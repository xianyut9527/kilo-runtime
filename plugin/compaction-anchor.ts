// W3.2 compaction 锚点注入 + 上下文载荷护栏
// 契约（7.6.2 实测）：trigger("experimental.session.compacting", {sessionID}, {context: [], prompt: undefined})
//   -> 返回 { prompt: output.prompt ?? 默认摘要 }，故写 output.context 会被默认摘要生成器消费。
// 目标：压缩后仍保留「任务目标 / 关键文件 / 未决问题 / 工作区变更」四类锚点。
// 上下文载荷护栏（2026-12-30 实测根因）：
//   1. Desktop 运行态配置桩 kilo.jsonc 把 compaction.threshold_percent 覆盖为 80（加载序最后），
//      而会话上下文硬顶实测约 170K，80%（约 136K+ 才启动摘要且压后超硬顶）易连续压不动导致
//      「Compaction exhausted」。config 钩子收到合并后的最终 cfg 对象，原地收敛 >cap（默认 65）
//      到 cap（只降不抬，用户更低阈值保留；KILO_COMPACTION_CAP_DISABLE=1 一键禁用）。
//   2. read 图片的 base64 挂在 tool part 的 state.attachments（不受 tool_output.max_bytes 文本上限约束），
//      实测单张 PNG data URI 达 1.5–4MB，重复 read 同一张反复入库，把单轮请求推到 13–19.5MB，
//      模型单轮延迟从数秒涨到 60–130s+。tool.execute.after 就地替换 attachment.url/mime（必须原地改
//      已有元素属性、保留原数组/对象引用与 id/sessionID/messageID——替换整个数组会丢失 id 导致附件
//      不落库），本地 System.Drawing 白底缩略为长边 ≤1280 的 JPEG，按 sha256 内存+磁盘缓存去重，
//      原文件绝不改动；缩略失败/超时一律 fail-open 保留原图（KILO_IMAGE_COMPRESS_DISABLE=1 一键禁用）。

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_FILES = 12;
const MAX_DIRTY = 15;
const MAX_MARKS = 10;
// 用户原话锚定上限（2026-10-13 需求覆盖专项）：首 ASK_HEAD 条必留 + 新近优先，超限中段折叠为摘要行
const MAX_ASKS = 8;
const ASK_HEAD = 2; // 任务起源保留条数（魔数具名，层3 r2：与 MAX_ASKS 联动须一处定义）
// 锚点幂等标记（审查建议项：纯中文可被模型输出碰撞）：前缀唯一化，
// 正常对话/摘要不会出现该 token，幂等判定不误跳过
const ANCHOR_TAG = "压缩锚点（必须保留）";
const ANCHOR_ID = "__KILO_COMPACT_ANCHOR__";

function safeTrim(s, n) {
  if (typeof s !== "string") return "";
  const t = s.replace(/\s+/g, " ").trim();
  // 码点安全截断（层3 审查建议项）：UTF-16 slice 会把代理对（emoji）切碎成乱码；
  // 前 n 码点最多占 2n 码元，切 2n+1 码元即可覆盖第 n+1 码点首码元，免全文 Array.from。
  const cp = Array.from(t.slice(0, n * 2 + 1));
  return cp.length > n ? cp.slice(0, n).join("") + "…" : t;
}

// 压缩锚点外部读取有界收口：client.session.messages / git status 可能因 DB 锁或宿主阻塞永不 settle，
// 超时后 reject 进入调用点既有 catch 降级分支（不阻断压缩；race 已给源 promise 挂接拒绝处理，定时器不 unref）。
const ANCHOR_MSG_TIMEOUT_MS = 5000;
const ANCHOR_GIT_TIMEOUT_MS = 3000;
function anchorTimeoutMs(defaultMs, env = process.env) {
  return clampInt(env?.KILO_COMPACT_ANCHOR_TIMEOUT_MS, 20, 60000, defaultMs);
}
async function withAnchorTimeout(promise, defaultMs) {
  const ms = anchorTimeoutMs(defaultMs);
  let timer = null;
  // 迟到拒绝吸收：race 由 timeout 定局后源 promise 才 reject 时，必须有 handler 挂接，
  // 否则 unhandledRejection 告警/进程退出（race 语义不变——首个 settle 原样传播给调用方）。
  Promise.resolve(promise).catch(() => {});
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`compaction-anchor timeout(${ms}ms)`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function textOfParts(parts) {
  if (!Array.isArray(parts)) return [];
  const out = [];
  for (const p of parts) {
    if (p && p.type === "text" && typeof p.text === "string") out.push(p.text);
  }
  return out;
}

// 合成 user part 噪声判定（2026-12-24）：与 plugin/quality-gate.ts isNoiseTextPart 同规则
// 本地副本（跨插件 import 会耦合模块加载半径），改规则时两处必须同步。
// 结构化 metadata 优先（实证：后台子代理 background / 压缩续跑 compaction_continue /
// 定时唤醒 wakeup）；缺失时窄前缀兜底。真实用户输入也可带 synthetic:true 且 metadata 为空，
// 绝不按 synthetic 一刀切过滤。
const COMPACTION_CONTINUE_TEXT = "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.";
function isNoiseTextPart(p) {
  const meta = p?.metadata;
  if (meta && (meta.background === true || meta.compaction_continue === true || meta.wakeup === true)) return true;
  const raw = String(p?.text ?? "").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, " ").trim();
  return raw.startsWith("<task id=") || raw.startsWith("[scheduled wakeup]") || raw === COMPACTION_CONTINUE_TEXT;
}
function realTextParts(msg) {
  const parts = Array.isArray(msg?.parts) ? msg.parts : [];
  return textOfParts(parts.filter((p) => !isNoiseTextPart(p)));
}

function extractFiles(msg) {
  const hits = [];
  const files = msg?.info?.files;
  if (Array.isArray(files)) {
    for (const f of files) {
      const p = typeof f === "string" ? f : f?.path ?? f?.file;
      if (typeof p === "string" && p) hits.push(p);
    }
  }
  const text = realTextParts(msg).join("\n");
  // 文件名正则（层3 审查建议项）：字符集并入 CJK（\u4e00-\u9fff）——中文文件名此前整段不匹配。
  // 含空格路径仍不支持（无法与普通词组分隔，误报向），属已知残余（宁漏勿错方向）。
  const re = /(?:^|[\s"'(`])([\w./\\\-\u4e00-\u9fff]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|java|kt|go|rs|cs|cpp|c|h|json|jsonc|ya?ml|toml|sql|md|ps1|sh|vue|html|css|less))(?=[\s"'`),:;]|$)/gm;
  let m;
  while ((m = re.exec(text)) !== null) hits.push(m[1]);
  return hits;
}

function extractUserAsks(msg) {
  // 结构化过滤（2026-10-13 层3 r2 必修①）：system-reminder 按标签结构剥段（余文保留），
  // quality-gate 注入按 messageID 结构排除 + 窄前缀 `[quality-gate ` 兜底——不做宽泛
  // 文本前缀猜测（`<div>…`/`[P1]…` 类合法输入会误杀）。
  // 与 plugin/quality-gate.ts 的 extractUserAsks 同规则本地副本（跨插件 import 会耦合
  // 模块加载半径，vE2 爆炸半径纪律禁止）——改规则时两处必须同步改。
  const mid = String(msg?.info?.id ?? msg?.info?.messageID ?? msg?.messageID ?? "");
  if (mid.startsWith("msg_quality_gate_") || mid.startsWith("msg_maintenance_heartbeat_")) return [];
  const raw = realTextParts(msg).join(" ");
  const t = String(raw).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, " ").replace(/\s+/g, " ").trim();
  if (!t || t.startsWith("[quality-gate ") || t.startsWith("[maintenance-heartbeat]")) return [];
  // 文本级尾部兜底（metadata 缺失的兼容形态；窄前缀，与 quality-gate 同步）
  if (t.startsWith("<task id=") || t.startsWith("[scheduled wakeup]") || t === COMPACTION_CONTINUE_TEXT) return [];
  // 保留完整文本参与全局去重；只在最终锚点渲染时截断，否则长请求的不同修订会撞键。
  return [t];
}

// ── 载荷护栏配置解析与压缩阈值收敛 ──────────────────────────────────────────
const DEFAULT_COMPACTION_CAP = 65;
const DEFAULT_IMAGE_MIN_BYTES = 256 * 1024;
const DEFAULT_IMAGE_MAX_EDGE = 1280;
const MAX_IMAGE_INPUT_BYTES = 48 * 1024 * 1024; // 单附件解码字节上限，超此跳过防内存异常
const MAX_IMAGE_PIXELS = 128 * 1024 * 1024; // 像素积上限（解压炸弹保护）：GDI+ 按全尺寸解码，48MB 内的 30000×30000 PNG 展开可达 GB 级；108MP 级手机照片仍可处理，超限免压原样保留（fail-open）
const JPEG_QUALITY_FIRST = 80;
const JPEG_QUALITY_RETRY = 68;
const JPEG_MAX_OUT_BYTES = 280 * 1024;
// 缓存键 schema 版本：算法/参数变更（如 EXIF 方向烘焙、白底策略）必须递增，旧缓存自然失效。
const THUMB_CACHE_SCHEMA = "v2";
const MIN_PS_BUDGET_MS = 500; // 剩余预算低于此值不启动 PowerShell（冷启动+AMSI 通常 0.3~1s，强行 spawn 必超期且白耗 CPU）
const THUMB_TIMEOUT_MS = 8000;
const HOOK_TOTAL_BUDGET_MS = 12000; // 单次 hook 总预算上限：外层 race 到期立即收口、不再开新 PS/晚写附件（Node 同步段本身不可被 timer 抢占），杜绝多图叠加数分钟
const MEM_CACHE_MAX = 64;
const MEM_CACHE_MAX_BYTES = 64 * 1024 * 1024; // 内存缓存总字节硬顶（防高 maxEdge 大 JPEG 撑爆宿主内存）
const IMAGE_COMPRESS_CONCURRENCY = 3; // 单次 hook 内 PowerShell 并发上限（避免多图同时起 N 个进程挤占 CPU/内存）
const DISK_CACHE_MAX_FILES = 80;
const DISK_CACHE_KEEP_FILES = 50;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000; // 磁盘缓存清扫节流：每进程 5 分钟最多扫 1 次目录，杜绝高频扫盘
const TMP_STALE_MS = 10 * 60 * 1000;
const SLIM_MARK = "__KILO_IMG_SLIM__";

function clampInt(raw, min, max, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.floor(n);
  return i < min || i > max ? fallback : i;
}

function compactionCapFromEnv(env) {
  if (env?.KILO_COMPACTION_CAP_DISABLE === "1") return null;
  return clampInt(env?.KILO_COMPACTION_MAX_THRESHOLD, 10, 95, DEFAULT_COMPACTION_CAP);
}

// 原地收敛 cfg.compaction.threshold_percent（只降不抬；undefined/null/""/NaN 视为未设补 cap，显式 0 保留）。
// 返回被修改前的原始数值（NaN 表示原本未设/非数值），未改动返回 null。
function applyCompactionThresholdCap(cfg, env = process.env) {
  if (!cfg || typeof cfg !== "object") return null;
  const cap = compactionCapFromEnv(env);
  if (cap == null) return null;
  const comp = cfg.compaction && typeof cfg.compaction === "object" ? cfg.compaction : (cfg.compaction = {});
  const raw = comp.threshold_percent;
  const unset = raw === undefined || raw === null || raw === "" || (typeof raw === "number" && !Number.isFinite(raw));
  if (!unset) {
    const prev = Number(raw);
    if (Number.isFinite(prev) && prev <= cap) return null;
  }
  comp.threshold_percent = cap;
  return unset ? NaN : Number(raw);
}

function imageGuardOptions(env = process.env, platform = process.platform) {
  return {
    disabled: env?.KILO_IMAGE_COMPRESS_DISABLE === "1" || platform !== "win32",
    minBytes: clampInt(env?.KILO_IMAGE_COMPRESS_MIN_BYTES, 32 * 1024, 20 * 1024 * 1024, DEFAULT_IMAGE_MIN_BYTES),
    maxEdge: clampInt(env?.KILO_IMAGE_COMPRESS_MAX_EDGE, 320, 4096, DEFAULT_IMAGE_MAX_EDGE),
    cacheDir: typeof env?.KILO_IMAGE_CACHE_DIR === "string" && env.KILO_IMAGE_CACHE_DIR
      ? env.KILO_IMAGE_CACHE_DIR
      : path.join(os.tmpdir(), "kilo-read-image-cache"),
  };
}

// ── 图片头解析（纯内存零外部依赖，拿不到尺寸时仅按字节阈值决策） ──────────────
const JPEG_SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function readImageDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10) return null;
  // PNG: 8 字节魔数 + IHDR length/type(8) + width(4) + height(4)
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) {
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    return w > 0 && h > 0 && w <= 65535 && h <= 65535 ? { width: w, height: h } : null;
  }
  // JPEG: FF D8 起始，逐段扫描 SOF
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i += 1; continue; }
      while (i < buf.length && buf[i] === 0xff) i += 1;
      if (i >= buf.length) break;
      const marker = buf[i];
      i += 1;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS 后不再扫元数据段
      if (i + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(i);
      if (segLen < 2) break;
      if (JPEG_SOF_MARKERS.has(marker) && i + 7 <= buf.length) {
        const h = buf.readUInt16BE(i + 3);
        const w = buf.readUInt16BE(i + 5);
        return w > 0 && h > 0 ? { width: w, height: h } : null;
      }
      i += segLen;
    }
  }
  // WebP: RIFF....WEBP + VP8X / VP8 / VP8L 简化解析（VP8L 解析复杂返回 null 不猜）
  if (buf.length >= 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const fourcc = buf.toString("ascii", 12, 16);
    if (fourcc === "VP8X") {
      return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
    }
    if (fourcc === "VP8 " && buf.length >= 30) {
      return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
  }
  return null;
}

// 读取 JPEG EXIF Orientation（1-8）；非 JPEG / 无 EXIF / 损坏一律回 1（不旋转，fail-safe）。
// System.Drawing 不自动应用 Orientation，缩略前须按此值 RotateFlip，否则手机照片方向错误。
function readExifOrientation(buf, tiffStart, tiffEnd) {
  try {
    if (tiffStart + 8 > tiffEnd) return 1;
    const le = buf[tiffStart] === 0x49 && buf[tiffStart + 1] === 0x49;
    const be = buf[tiffStart] === 0x4d && buf[tiffStart + 1] === 0x4d;
    if (!le && !be) return 1;
    const u16 = (off) => (le ? buf.readUInt16LE(off) : buf.readUInt16BE(off));
    const u32 = (off) => (le ? buf.readUInt32LE(off) : buf.readUInt32BE(off));
    if (u16(tiffStart + 2) !== 42) return 1;
    const ifdOff = tiffStart + u32(tiffStart + 4);
    if (ifdOff < tiffStart || ifdOff + 2 > tiffEnd) return 1;
    const count = u16(ifdOff);
    if (count > 256) return 1;
    let p = ifdOff + 2;
    for (let n = 0; n < count && p + 12 <= tiffEnd; n += 1, p += 12) {
      if (u16(p) !== 0x0112) continue;
      if (u16(p + 2) !== 3 || u32(p + 4) < 1) return 1;
      const v = u16(p + 8);
      return v >= 1 && v <= 8 ? v : 1;
    }
  } catch {}
  return 1;
}

function readJpegOrientation(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return 1;
  let i = 2;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xff) { i += 1; continue; }
    while (i < buf.length && buf[i] === 0xff) i += 1;
    if (i >= buf.length) break;
    const marker = buf[i];
    i += 1;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) break;
    if (i + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(i);
    if (segLen < 2 || i + segLen > buf.length) break;
    if (marker === 0xe1 && segLen >= 16 && buf.toString("ascii", i + 2, i + 8) === "Exif\0\0") {
      return readExifOrientation(buf, i + 8, i + segLen);
    }
    i += segLen;
  }
  return 1;
}

function parseDataImageUrl(url) {
  if (typeof url !== "string" || url.length < 32 || url.length > MAX_IMAGE_INPUT_BYTES * 2) return null;
  // 先只在短头部上匹配前缀，再按 base64 字符数上界（3/4）预判解码字节：连上界都超 48MB 时直接拒绝，
  // 避免 67MB+ 正文字符串捕获与 Buffer.from 全量同步解码（probe=null 回落路径也由此闸口兜底）。
  const hm = /^data:(image\/(?:png|jpeg|jpg|webp));base64,/i.exec(url.slice(0, 64));
  if (!hm) return null;
  const b64Start = hm[0].length;
  if (((url.length - b64Start) * 3) / 4 > MAX_IMAGE_INPUT_BYTES) return null;
  const m = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(url);
  if (!m) return null;
  let buf;
  try { buf = Buffer.from(m[2], "base64"); } catch { return null; }
  if (!buf || buf.length === 0 || buf.length > MAX_IMAGE_INPUT_BYTES) return null;
  return { mime: m[1].toLowerCase().replace("image/jpg", "image/jpeg"), buf };
}

function shouldCompressDims(bufLen, dim, minBytes, maxEdge, mime = "") {
  // System.Drawing（GDI+）不支持 WebP 解码，转 JPEG 必失败：直接保留原图，避免每次 read 白白 spawn PowerShell。
  if (/^image\/webp$/i.test(mime)) return false;
  // 像素积超限（解压炸弹）：解码前按尺寸直接免压保留原图，绝不把它交给 GDI+ 展开全尺寸位图。
  if (dim && dim.width * dim.height > MAX_IMAGE_PIXELS) return false;
  // 幂等铁律：已是 JPEG 且像素已满足长边上限时不再二次有损重编码（防画质逐次下降与冗余压缩/重复垃圾日志）
  if (/^image\/jpe?g$/i.test(mime) && dim && dim.width <= maxEdge && dim.height <= maxEdge) return false;
  if (bufLen > minBytes) return true;
  if (dim && (dim.width > maxEdge || dim.height > maxEdge)) return true;
  return false;
}

function shouldCompressImage(buf, minBytes, maxEdge, mime = "") {
  return shouldCompressDims(buf.length, readImageDimensions(buf), minBytes, maxEdge, mime);
}

// 跳过附件免全量 base64 解码的轻量预检：返回 { skip, dim } 时决策与「全量 parseDataImageUrl + shouldCompressImage」严格一致；
// 返回 null 表示非规范 base64 / 尺寸头超出前缀窗口等不确定形态，调用方回落原完整解析路径（绝不猜）。
const DATA_IMAGE_HEAD_Y_RE = /data:(image\/(?:png|jpeg|jpg|webp));base64,/iy;
const B64_ALPHABET_Y_RE = /[A-Za-z0-9+/]*/y;
const PROBE_HEAD_B64_CHARS = 64 * 1024;
function probeImageSkip(att, minBytes, maxEdge) {
  const url = att?.url;
  if (typeof url !== "string" || url.length < 32 || url.length > MAX_IMAGE_INPUT_BYTES * 2) return null;
  DATA_IMAGE_HEAD_Y_RE.lastIndex = 0;
  const m = DATA_IMAGE_HEAD_Y_RE.exec(url);
  if (!m) return null;
  const mime = m[1].toLowerCase().replace("image/jpg", "image/jpeg");
  // WebP 的判定恒为免压（GDI+ 不解码）：拿到头部 MIME 即可直接返回，不必做字母表校验 / 64K 头解码 / 全量 base64 解码
  //（VP8L 无损 WebP 读不出尺寸时，旧逻辑会回落完整解析做一次整串同步解码后才判 skip）。
  if (mime === "image/webp") return { skip: true, dim: null };
  const b64Start = DATA_IMAGE_HEAD_Y_RE.lastIndex;
  const b64Len = url.length - b64Start;
  // 仅处理 4 字节整倍数、padding 严格收尾的规范 base64：此时解码字节数与字符集均可精确先验算出，无需全量 Buffer.from。
  if (b64Len < 4 || b64Len % 4 !== 0) return null;
  const cLast = url.charCodeAt(url.length - 1), cPrev = url.charCodeAt(url.length - 2);
  const padding = cLast === 61 ? (cPrev === 61 ? 2 : 1) : 0;
  B64_ALPHABET_Y_RE.lastIndex = b64Start;
  B64_ALPHABET_Y_RE.exec(url);
  if (url.length - B64_ALPHABET_Y_RE.lastIndex !== padding) return null; // 含 \r\n、内嵌 = 或非法字符一律回落
  const estBytes = (b64Len / 4) * 3 - padding;
  if (estBytes <= 0) return null;
  // 64K 字符（4 的倍数，约 48KB 解码字节）覆盖 PNG/WebP 头及带大 EXIF/ICC APP 段的 JPEG SOF，
  // 避免手机照片因 344 字符窗口读不到 SOF 而回落全量 base64 解码；不足窗口时恰为全量载荷。
  const headChars = Math.min(PROBE_HEAD_B64_CHARS, b64Len);
  const headBuf = Buffer.from(url.slice(b64Start, b64Start + headChars), "base64");
  const dim = readImageDimensions(headBuf);
  // MIME 以 data URI 声明为准（字节即取自该 data URI）；att.mime 误标不得触发 JPEG 幂等跳过。
  if (estBytes > MAX_IMAGE_INPUT_BYTES) {
    // 超大输入（>48MB）：仅当能从头窗口确定「免压跳过」（已达 maxEdge 的 JPEG；WebP 已在上方短路）时直接跳过，避免白做 50MB+ 全量解码；
    // 否则返回 null 回落完整解析路径（parseDataImageUrl 对 >48MB 直接拒绝并 fail-open 保留原图，不冒内存异常风险）；读不出 dim 也回落。
    if (dim === null || shouldCompressDims(estBytes, dim, minBytes, maxEdge, mime)) return null;
    return { skip: true, dim };
  }
  // dim 非空时与全量字节解析结果一致（同一起点前缀扫描）；dim 为空但 headBuf 已覆盖全量字节时也等价；
  // 仅当 headBuf 截断且未读出 dim 时（如大 EXIF 段后置 SOF）回落全量路径。
  if (dim === null && estBytes > headBuf.length) return null;
  return { skip: !shouldCompressDims(estBytes, dim, minBytes, maxEdge, mime), dim };
}

// ── PowerShell System.Drawing 白底 JPEG 缩略（异步 execFile，绝不 spawnSync 卡宿主循环） ──
function resolvePowerShellPath() {
  const root = process.env.SystemRoot || "C:\\Windows";
  const abs = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try { if (fs.existsSync(abs)) return abs; } catch {}
  return "powershell.exe";
}

// 纯内存管道脚本：源图经 stdin(base64 ASCII) 传入，缩略 JPEG 经 stdout 回传，全程不写源临时文件、
// 不留 dst 临时文件（进程被强杀也不产生任何孤儿 .tmp 垃圾），磁盘上只保留最终的 <hash>.jpg 缓存。
function buildThumbScript({ maxEdge, q1, q2, maxOutBytes, orientation = 1 }) {
  // 模板插值前全部夹取整数范围（纵深防御，杜绝非整数/字符串注入脚本模板）。
  const safeInt = (v, min, max, dflt) => (Number.isInteger(v) && v >= min && v <= max ? v : dflt);
  const mEdge = safeInt(maxEdge, 64, 16384, DEFAULT_IMAGE_MAX_EDGE);
  const qFirst = safeInt(q1, 1, 100, JPEG_QUALITY_FIRST);
  const qRetry = safeInt(q2, 1, 100, JPEG_QUALITY_RETRY);
  const maxBytes = safeInt(maxOutBytes, 1024, 50 * 1024 * 1024, JPEG_MAX_OUT_BYTES);
  const orient = safeInt(orientation, 1, 8, 1);
  return `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
$inB64 = [Console]::In.ReadToEnd()
$srcBytes = [Convert]::FromBase64String($inB64)
$ms = New-Object System.IO.MemoryStream(,$srcBytes)
$img = [System.Drawing.Image]::FromStream($ms)
$outMs = $null
try {
  $orientation = ${orient}
  if ($orientation -ge 2 -and $orientation -le 8) {
    $rf = switch ($orientation) {
      2 { [System.Drawing.RotateFlipType]::RotateNoneFlipX }
      3 { [System.Drawing.RotateFlipType]::Rotate180FlipNone }
      4 { [System.Drawing.RotateFlipType]::RotateNoneFlipY }
      5 { [System.Drawing.RotateFlipType]::Rotate90FlipX }
      6 { [System.Drawing.RotateFlipType]::Rotate90FlipNone }
      7 { [System.Drawing.RotateFlipType]::Rotate270FlipX }
      8 { [System.Drawing.RotateFlipType]::Rotate270FlipNone }
    }
    $img.RotateFlip($rf)
  }
  $maxEdge = ${mEdge}
  $scale = [Math]::Min(1.0, $maxEdge / [double][Math]::Max($img.Width, $img.Height))
  $w = [Math]::Max(1, [int][Math]::Round($img.Width * $scale))
  $h = [Math]::Max(1, [int][Math]::Round($img.Height * $scale))
  $bmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
  try {
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
      $g.Clear([System.Drawing.Color]::White)
      $g.DrawImage($img, 0, 0, $w, $h)
    } finally { $g.Dispose() }
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    $outMs = New-Object System.IO.MemoryStream
    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]${qFirst})
    try {
      $bmp.Save($outMs, $codec, $ep)
      if ($outMs.Length -gt ${maxBytes} -and ${qRetry} -lt ${qFirst}) {
        $outMs.SetLength(0)
        $ep2 = New-Object System.Drawing.Imaging.EncoderParameters(1)
        $ep2.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]${qRetry})
        try { $bmp.Save($outMs, $codec, $ep2) } finally { $ep2.Dispose() }
      }
    } finally { $ep.Dispose() }
    [Console]::Out.Write('OK ' + $w + ' ' + $h + [char]10 + [Convert]::ToBase64String($outMs.ToArray()))
  } finally { $bmp.Dispose() }
} finally {
  if ($outMs -ne $null) { $outMs.Dispose() }
  $img.Dispose()
  $ms.Dispose()
}
`;
}

function defaultRunPs(encodedCommand, timeoutMs, inputBase64) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let child = null;
    const done = (val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(val);
    };
    try {
      child = execFile(
        resolvePowerShellPath(),
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodedCommand],
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" },
        (err, stdout) => {
          if (err) return done(null);
          done(typeof stdout === "string" ? stdout : "");
        },
      );
      // execFile timeout 杀进程在部分 Windows 句柄占用下偶发不触发回调，补独立硬定时器在 timeoutMs 准点强杀（不留 +ms 超期窗口）
      timer = setTimeout(() => {
        try { child?.kill(); } catch {}
        done(null);
      }, Math.max(1, timeoutMs));
      if (typeof timer.unref === "function") timer.unref();
      child.on("error", () => done(null));
      if (child.stdin) {
        child.stdin.on("error", () => {}); // 子进程早退导致 EPIPE 不冒泡成未捕获异常
        child.stdin.end(inputBase64, "utf8");
      }
    } catch {
      done(null);
    }
  });
}

function looksLikeJpeg(buf) {
  return Buffer.isBuffer(buf) && buf.length > 16 && buf[0] === 0xff && buf[1] === 0xd8 && readImageDimensions(buf) !== null;
}

const thumbMemCache = new Map(); // thumbCacheKey -> Buffer（真 LRU：访问/写入移到末尾，条数+总字节双上限淘汰）
const thumbInflight = new Map(); // thumbCacheKey -> Promise（并发 single-flight）
const imageGuardStats = { compressed: 0, memHits: 0, diskHits: 0, failOpen: 0, skipped: 0 };

function memCacheGet(key) {
  const buf = thumbMemCache.get(key);
  if (buf === undefined) return undefined;
  thumbMemCache.delete(key);
  thumbMemCache.set(key, buf);
  return buf;
}

function memCachePut(key, buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > MEM_CACHE_MAX_BYTES) return;
  if (thumbMemCache.has(key)) thumbMemCache.delete(key);
  thumbMemCache.set(key, buf);
  let totalBytes = 0;
  for (const b of thumbMemCache.values()) totalBytes += b.length; // size≤MEM_CACHE_MAX，O(64) 有界；兼容外部 clear()
  while (thumbMemCache.size > 1 && (thumbMemCache.size > MEM_CACHE_MAX || totalBytes > MEM_CACHE_MAX_BYTES)) {
    const oldestKey = thumbMemCache.keys().next().value;
    totalBytes -= thumbMemCache.get(oldestKey)?.length ?? 0;
    thumbMemCache.delete(oldestKey);
  }
}

// 本插件自有缓存文件命名（严格匹配，防止自定义 KILO_IMAGE_CACHE_DIR 指向共享目录时误删用户/他工具文件）：
// 现行 schema 取自 THUMB_CACHE_SCHEMA（升级后正则自动跟进，不会漏扫新命名导致无控增长），并兼容历史 v1 命名
//（<hash>_e<maxEdge>.jpg 及其 .tmp），确保升级后旧缓存纳入同一 LRU/孤儿清扫。
// 仅认「24 位内容哈希前缀」的插件所有权命名；src-/dst- 等无所有权前缀的未知 .tmp 宁可不扫也绝不误删。
const CACHE_JPG_NAME_RE = new RegExp(`^(?:[0-9a-f]{24}_${THUMB_CACHE_SCHEMA}_[A-Za-z0-9_-]+|[0-9a-f]{24}_e\\d+)\\.jpg$`, "i");
const OWNED_TMP_NAME_RE = new RegExp(`^(?:[0-9a-f]{24}_${THUMB_CACHE_SCHEMA}_[A-Za-z0-9_-]+\\.jpg\\.\\d+\\.[a-z0-9]+\\.tmp|[0-9a-f]{24}_e\\d+\\.jpg\\.\\d+\\.[a-z0-9]+\\.tmp)$`, "i");

let lastSweepAt = 0;
async function sweepDiskCacheAsync(cacheDir, force = false) {
  const now = Date.now();
  if (!force && now - lastSweepAt < SWEEP_INTERVAL_MS) return; // 节流：5 分钟内不重复扫目录
  lastSweepAt = now;
  try {
    const all = await fs.promises.readdir(cacheDir);
    const jpgItems = [];
    for (const n of all) {
      const p = path.join(cacheDir, n);
      if (CACHE_JPG_NAME_RE.test(n)) {
        try { jpgItems.push({ p, m: (await fs.promises.stat(p)).mtimeMs }); } catch {}
      } else if (OWNED_TMP_NAME_RE.test(n)) {
        // 仅清理本插件哈希所有权命名的超龄孤儿 .tmp（当前 <key>.jpg.<pid>.<rand>.tmp 与历史 v1 命名）；
        // 无所有权前缀的未知 .tmp（含旧版 src-*/dst-*）即使超龄也不删；超龄 10 分钟才清理，不碰正在写入的新文件。
        try {
          const st = await fs.promises.stat(p);
          if (now - st.mtimeMs > TMP_STALE_MS) await fs.promises.unlink(p).catch(() => {});
        } catch {}
      }
    }
    if (jpgItems.length <= DISK_CACHE_MAX_FILES) return;
    jpgItems.sort((a, b) => b.m - a.m);
    for (const it of jpgItems.slice(DISK_CACHE_KEEP_FILES)) {
      await fs.promises.unlink(it.p).catch(() => {});
    }
  } catch {}
}

// 原子落盘最终 JPEG 缓存：同目录写唯一 .tmp 后单次 rename（Windows MoveFileEx(REPLACE_EXISTING) 原子替换）。
// 不预删 dstFinal：rename 失败时保留既有有效缓存、绝不留「先删后改名」空窗；任何失败仅清理本次 .tmp。
async function writeFinalCacheAtomic(dstFinal, thumbBuf) {
  const tmp = `${dstFinal}.${process.pid}.${Math.random().toString(36).slice(2, 7)}.tmp`;
  try {
    await fs.promises.writeFile(tmp, thumbBuf, { mode: 0o600 });
    await fs.promises.rename(tmp, dstFinal);
  } catch {
    await fs.promises.unlink(tmp).catch(() => {});
  }
}

// 缓存键：内容 sha256 前 24 位 + schema 版本 + 全部影响输出的参数（输出格式固定 JPEG/白底/方向已烘焙）。
function thumbCacheKey(buf, maxEdge) {
  const hash = createHash("sha256").update(buf).digest("hex").slice(0, 24);
  return `${hash}_${THUMB_CACHE_SCHEMA}_e${maxEdge}_q${JPEG_QUALITY_FIRST}-${JPEG_QUALITY_RETRY}-${JPEG_MAX_OUT_BYTES}`;
}

// 磁盘缓存条目校验：必须是完整 JPEG（SOI+可解析尺寸+EOI FF D9）、像素不超过 maxEdge、且小于源图（防截断/损坏/旧参数/放大产物被复用）。
function isValidDiskThumb(diskBuf, maxEdge, srcLen) {
  if (!looksLikeJpeg(diskBuf) || diskBuf.length >= srcLen) return false;
  if (diskBuf[diskBuf.length - 2] !== 0xff || diskBuf[diskBuf.length - 1] !== 0xd9) return false;
  const dim = readImageDimensions(diskBuf);
  return !!dim && dim.width <= maxEdge && dim.height <= maxEdge;
}

// 返回 { thumbBuf, width, height, cache } 或 null（任何失败都返回 null，由调用方保留原图）。
/**
 * @param {Buffer} buf
 * @param {number} maxEdge
 * @param {any} [opts] 可选 cacheDir/runPs/timeoutMs/bypassMemoryCache/persistDisk
 */
async function compressImageToThumb(buf, maxEdge, opts) {
  opts = opts || {};
  const cacheDir = opts.cacheDir || path.join(os.tmpdir(), "kilo-read-image-cache");
  const runPs = typeof opts.runPs === "function" ? opts.runPs : defaultRunPs;
  const timeoutMs = opts.timeoutMs || THUMB_TIMEOUT_MS;
  const persistDisk = opts.persistDisk !== false;
  // 纵深防御：即使绕过 shouldCompressDims 直接调用本函数，也不为像素炸弹 spawn PowerShell（仅扫头部，零解码成本）。
  const srcDim = readImageDimensions(buf);
  if (srcDim && srcDim.width * srcDim.height > MAX_IMAGE_PIXELS) return null;
  const key = thumbCacheKey(buf, maxEdge);
  if (!opts.bypassMemoryCache) {
    const cached = memCacheGet(key);
    if (cached !== undefined) {
      imageGuardStats.memHits += 1;
      const dim = readImageDimensions(cached);
      return { thumbBuf: cached, width: dim?.width ?? maxEdge, height: dim?.height ?? maxEdge, cache: "mem" };
    }
  }
  if (thumbInflight.has(key)) return thumbInflight.get(key);

  const task = (async () => {
    try {
      if (persistDisk) {
        await fs.promises.mkdir(cacheDir, { recursive: true, mode: 0o700 }).catch(() => {});
        const dstFinal = path.join(cacheDir, `${key}.jpg`);
        try {
          const diskBuf = await fs.promises.readFile(dstFinal);
          if (isValidDiskThumb(diskBuf, maxEdge, buf.length)) {
            // 命中尽力刷新 mtime（sweep 按 mtime 淘汰）：让磁盘淘汰保持真 LRU，避免热缓存被冷条目挤掉；失败不影响本次命中。
            await fs.promises.utimes(dstFinal, new Date(), new Date()).catch(() => {});
            memCachePut(key, diskBuf);
            imageGuardStats.diskHits += 1;
            const dim = readImageDimensions(diskBuf);
            return { thumbBuf: diskBuf, width: dim.width, height: dim.height, cache: "disk" };
          }
        } catch {}
      }

      const script = buildThumbScript({
        maxEdge,
        q1: JPEG_QUALITY_FIRST,
        q2: JPEG_QUALITY_RETRY,
        maxOutBytes: JPEG_MAX_OUT_BYTES,
        orientation: readJpegOrientation(buf),
      });
      const encoded = Buffer.from(script, "utf16le").toString("base64");
      const stdout = await runPs(encoded, timeoutMs, buf.toString("base64"));
      if (typeof stdout !== "string") return null;
      const nl = stdout.indexOf("\n");
      if (nl <= 0) return null;
      const hm = /^OK\s+(\d+)\s+(\d+)\s*$/.exec(stdout.slice(0, nl));
      if (!hm) return null;
      const thumbBuf = Buffer.from(stdout.slice(nl + 1).replace(/\s+/g, ""), "base64");
      // 落盘/入内存缓存与磁盘读缓存共用同一有效性判定，杜绝「写进缓存但下次读又判无效」反复重算。
      if (!isValidDiskThumb(thumbBuf, maxEdge, buf.length)) return null;
      const dimOut = readImageDimensions(thumbBuf);
      const w = dimOut.width;
      const h = dimOut.height;
      if (persistDisk) {
        await writeFinalCacheAtomic(path.join(cacheDir, `${key}.jpg`), thumbBuf);
        sweepDiskCacheAsync(cacheDir).catch(() => {});
      }
      memCachePut(key, thumbBuf);
      imageGuardStats.compressed += 1;
      return { thumbBuf, width: w, height: h, cache: "none" };
    } catch {
      return null;
    }
  })();
  thumbInflight.set(key, task);
  try {
    return await task;
  } finally {
    thumbInflight.delete(key);
  }
}

// 有界并发映射：保持结果与输入同序，限制同时在途的异步任务数（避免一次 read 多图同时 spawn 大量 PowerShell）。
async function mapWithConcurrency(items, limit, worker) {
  const list = Array.isArray(items) ? items : [];
  const results = new Array(list.length);
  const nWorkers = Math.max(1, Math.min(Number.isInteger(limit) && limit > 0 ? limit : 1, list.length));
  let cursor = 0;
  await Promise.all(Array.from({ length: nWorkers }, async () => {
    while (cursor < list.length) {
      const idx = cursor;
      cursor += 1; // 单次 JS 事件循环内同步递增，无竞态
      try {
        results[idx] = await worker(list[idx], idx);
      } catch {
        results[idx] = undefined;
      }
    }
  }));
  return results;
}

async function slimReadImageAttachments(input, output, env = process.env) {
  // 入口即建立绝对 deadline：预检/解码/排队/spawn 前均检查同一期限，到期由外层 race 收口且回写只在 await 后同步执行一次。
  const guardStartAt = Date.now();
  const budgetTotalMs = clampInt(env?.KILO_IMAGE_GUARD_BUDGET_MS, 50, HOOK_TOTAL_BUDGET_MS, HOOK_TOTAL_BUDGET_MS);
  const deadline = guardStartAt + budgetTotalMs;
  const opts = imageGuardOptions(env);
  if (opts.disabled) return;
  if (String(input?.tool ?? "").toLowerCase() !== "read") return;
  if (!output || typeof output !== "object" || !Array.isArray(output.attachments) || output.attachments.length === 0) return;

  // 1) 入口只做零成本形态筛选（不 regex、不解码 base64）；预检/解析/压缩全部放进带 deadline 检查的 worker 内。
  const candidates = [];
  for (let i = 0; i < output.attachments.length; i += 1) {
    const att = output.attachments[i];
    if (!att || typeof att !== "object" || att.type !== "file" || typeof att.url !== "string") continue;
    candidates.push({ index: i, att, dim: null, parsed: null });
  }
  if (candidates.length === 0) return;
  // 入口节流清扫：即使本次全部命中缓存/跳过（无新压缩），也能回收超龄孤儿 .tmp 与超限旧缓存（含历史 v1 命名）。
  sweepDiskCacheAsync(opts.cacheDir).catch(() => {});

  // 2) 多图有界并发 + 绝对 deadline 硬收口：
  //    超期后不再探测/解码/开新任务；timer 预算在预检与解码之后紧贴启动前重算，杜绝同步前处理把完成时间推出 deadline。
  //    外层 race 到期以空结果收口，且 worker 自身绝不改 output（回写只在 await 之后同步执行一次）→ 后台迟到任务永远不会晚写附件。
  const runWorkers = mapWithConcurrency(candidates, IMAGE_COMPRESS_CONCURRENCY, async (c) => {
    // 剩余预算不足一次 PS 最低预算时，probe 命中与 probe=null 回落两条路径都在任何预检/全量解码之前直接 fail-open。
    if (deadline - Date.now() < MIN_PS_BUDGET_MS) return { c, res: null, touched: false };
    const probe = probeImageSkip(c.att, opts.minBytes, opts.maxEdge);
    if (probe !== null) {
      if (probe.skip) {
        imageGuardStats.skipped += 1;
        return { c, res: null, touched: false };
      }
      c.dim = probe.dim;
    } else {
      const parsed = parseDataImageUrl(c.att.url);
      if (!parsed) return { c, res: null, touched: false };
      const dim = readImageDimensions(parsed.buf);
      if (!shouldCompressDims(parsed.buf.length, dim, opts.minBytes, opts.maxEdge, parsed.mime)) {
        imageGuardStats.skipped += 1;
        return { c, res: null, touched: false };
      }
      c.parsed = parsed;
      c.dim = dim;
    }

    let timer = null;
    try {
      const parsed = c.parsed || parseDataImageUrl(c.att.url);
      if (!parsed) return { c, res: null, touched: false };
      c.parsed = parsed;
      const remainingMs = deadline - Date.now();
      // 剩余预算连 PowerShell 冷启动（含 AMSI 扫描）都不够时不做无意义 spawn：既不浪费 CPU，也避免 spawn 阻塞事件循环干扰准点收口。
      if (remainingMs < MIN_PS_BUDGET_MS) return { c, res: null, touched: false };
      const budgetMs = Math.max(1, Math.min(THUMB_TIMEOUT_MS, remainingMs));
      const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), budgetMs); });
      const p = compressImageToThumb(parsed.buf, opts.maxEdge, { cacheDir: opts.cacheDir, timeoutMs: budgetMs });
      const res = await Promise.race([p, timeout]);
      return { c, res, touched: true };
    } catch {
      return { c, res: null, touched: true };
    } finally {
      if (timer) clearTimeout(timer);
    }
  });
  let outerTimer = null;
  const outerRemainingMs = Math.max(1, deadline - Date.now());
  const rawResults = await Promise.race([
    runWorkers,
    new Promise((resolve) => { outerTimer = setTimeout(() => resolve([]), outerRemainingMs); }),
  ]).finally(() => { if (outerTimer) clearTimeout(outerTimer); });
  const results = Array.isArray(rawResults) ? rawResults.filter(Boolean) : [];

  // 3) 事务化回写：先纯计算全部新值（零副作用），再在单个 try 内一次性提交；任一附件或 output/metadata 字段只读/冻结抛错，
  //    立即回滚本次已改的全部字段与已写备注/metadata，不留「部分已改、部分未改」中间态，且绝不向调用方抛出。
  //    原地改属性保留附件对象引用与 id/sessionID/messageID；filename/size 只改已存在字段，不新增避免破坏宿主 schema。
  const notes = [];
  const okPlans = [];
  let failedAttemptCount = 0;
  let beforeChars = 0;
  let afterChars = 0;
  let reused = 0;
  for (const { c, res, touched } of results) {
    if (!res || !looksLikeJpeg(res.thumbBuf)) {
      if (touched) failedAttemptCount += 1;
      continue;
    }
    const { att, dim, index } = c;
    const nextUrl = "data:image/jpeg;base64," + res.thumbBuf.toString("base64");
    const hasFilename = "filename" in att && typeof att.filename === "string";
    const hasSize = "size" in att && typeof att.size === "number";
    beforeChars += att.url.length;
    afterChars += nextUrl.length;
    if (res.cache === "mem" || res.cache === "disk") reused += 1;
    const srcMb = c.parsed ? (c.parsed.buf.length / 1048576).toFixed(2) : "0.00";
    const dimLabel = dim ? `${dim.width}×${dim.height}` : "未知尺寸";
    const newKb = (res.thumbBuf.length / 1024).toFixed(0);
    notes.push(`#${index + 1} ${srcMb}MB/${dimLabel}→${newKb}KB${res.cache !== "none" ? "(缓存)" : ""}`);
    okPlans.push({
      att,
      nextUrl,
      nextFilename: hasFilename ? att.filename.replace(/\.(?:png|webp|jpe?g)$/i, "") + ".jpg" : null,
      nextSize: hasSize ? res.thumbBuf.length : null,
      hasFilename,
      hasSize,
      prevUrl: att.url,
      prevMime: att.mime,
      prevFilename: hasFilename ? att.filename : undefined,
      prevSize: hasSize ? att.size : undefined,
    });
  }

  const committed = [];
  let outputTextTouched = false;
  let prevOutputText;
  // 观测元数据：有压缩成功或有真实 fail-open 尝试失败时写入；纯跳过/预算前置放弃不改 metadata，避免对未干预 read 附加噪音字段。
  const metaObj = (notes.length > 0 || failedAttemptCount > 0) && output.metadata && typeof output.metadata === "object" && !Array.isArray(output.metadata)
    ? output.metadata
    : null;
  let metaTouched = false;
  let hadPrevMetaGuard = false;
  let prevMetaGuard;
  if (metaObj) {
    hadPrevMetaGuard = Object.prototype.hasOwnProperty.call(metaObj, "imagePayloadGuard");
    prevMetaGuard = metaObj.imagePayloadGuard;
  }

  const rollbackCommit = () => {
    for (let k = committed.length - 1; k >= 0; k -= 1) {
      const r = committed[k];
      try { r.att.url = r.prevUrl; } catch {}
      try { r.att.mime = r.prevMime; } catch {}
      if (r.hasFilename) { try { r.att.filename = r.prevFilename; } catch {} }
      if (r.hasSize) { try { r.att.size = r.prevSize; } catch {} }
    }
    if (outputTextTouched) { try { output.output = prevOutputText; } catch {} }
    if (metaTouched && metaObj) {
      try {
        if (hadPrevMetaGuard) metaObj.imagePayloadGuard = prevMetaGuard;
        else delete metaObj.imagePayloadGuard;
      } catch {}
    }
  };

  try {
    for (const p of okPlans) {
      committed.push(p); // 先入回滚清单再赋值：即便 setter 写一半抛错也纳入尽力恢复范围
      p.att.url = p.nextUrl;
      p.att.mime = "image/jpeg";
      if (p.hasFilename) p.att.filename = p.nextFilename;
      if (p.hasSize) p.att.size = p.nextSize;
    }
    // 提示幂等去重：同一 output 再次经过本钩子不重复堆叠长文本；仅当 output 已是字符串才追加，绝不覆盖非字符串正文。
    if (notes.length > 0 && typeof output.output === "string" && !output.output.includes(SLIM_MARK)) {
      prevOutputText = output.output;
      outputTextTouched = true;
      output.output = prevOutputText + `\n${SLIM_MARK} [上下文载荷护栏：已白底缩略 ${notes.length} 张预览附件（原图文件未改动，重复 read 自动复用缓存）。缩略图够用请直接用；确需核对小字/印章细节时，用脚本从原图裁剪局部小块(<300KB)另存后再 read，勿整页反复重读。] ${notes.join("；")}`;
    }
    if (metaObj) {
      metaTouched = true;
      metaObj.imagePayloadGuard = {
        compressed: notes.length,
        reused,
        failedOpen: failedAttemptCount, // 本次 hook 局部计数，并发 read 互不串扰
        beforeBase64Chars: beforeChars,
        afterBase64Chars: afterChars,
        elapsedMs: Date.now() - guardStartAt,
      };
    }
  } catch {
    rollbackCommit();
    return;
  }

  // 统计与日志仅在整笔提交成功后入账：回滚的事务不污染全局 failOpen 计数。
  if (failedAttemptCount > 0) imageGuardStats.failOpen += failedAttemptCount;
  if (notes.length > 0) {
    console.error(`[compaction-anchor] read 图片附件瘦身：${notes.length} 张（缓存复用 ${reused} 张），base64 ${beforeChars} → ${afterChars} 字符`);
  }
}

// 不得 export：Kilo vE2 加载器会把模块里每个导出的函数都当插件工厂调用一遍
// （与包装函数不同引用 → 钩子被重复注册两份）。实现保持模块私有，只导出包装后的工厂与 _export 测试命名空间。
/** @param {any} ctx */
const CompactionAnchorImpl = async (ctx) => {
  const { client, directory, $ } = ctx || {};
  return {
    config: async (cfg) => {
      try {
        const prev = applyCompactionThresholdCap(cfg, process.env);
        if (prev !== null) {
          const prevLabel = Number.isFinite(prev) ? `${prev}%` : "默认/未设置";
          console.error(`[compaction-anchor] 压缩阈值收敛：${prevLabel} → ${cfg.compaction.threshold_percent}%（避免晚于硬顶触发 Compaction exhausted；KILO_COMPACTION_CAP_DISABLE=1 可关闭）`);
        }
      } catch (e) {
        console.error("[compaction-anchor] config hook skipped:", e?.message ?? e);
      }
    },
    "tool.execute.after": async (input, output) => {
      try {
        await slimReadImageAttachments(input, output, process.env);
      } catch (e) {
        // fail-open 铁律：瘦身链路任何异常绝不影响 read 工具返回
        try { console.error("[compaction-anchor] image guard skipped:", e?.message ?? e); } catch {}
      }
    },
    "experimental.session.compacting": async (_input, output) => {
      const out = output ?? {};
      const existing = Array.isArray(out.context) ? out.context : [];
      // 幂等合并（2026-09-26 层 3 审查必须修复项 B）：quality-gate 也注册了本钩子注入
      // 验收清单锚点，多插件钩子顺序不可知——任何一方都不得独占 context：
      // 已注入过自己锚点 → 静默返回；否则**追加**到既有行之后（绝不覆盖他插件内容）。
      if (existing.some((l) => String(l ?? "").includes(ANCHOR_ID))) return;

      const lines = [
        `## ${ANCHOR_TAG} ${ANCHOR_ID}`,
        "以下内容由 compaction-anchor 插件注入，用于在上下文压缩后保持任务连续性。",
      ];

      // 任务目标：用户原话全量锚定（2026-10-13 需求覆盖专项 P3）
      // 痛点：原 slice(-2) 只保最近 2 条——任务中途追加的需求（「还要 X」）在压缩后
      // 丢失，配合 quality-gate 层0 需求覆盖门禁时「缺项无迹可查」。
      // 修复：首 ASK_HEAD 条（任务起源）必留 + 其余新近优先；超限中段折叠为
      // 「40 字摘要行」（层3 r2：折号新增，见最近对话」在压缩后即空头承诺——
      // 摘要进锚点才是可追溯兜底）。全局精确去重保首现（跨段重复不占额）。
      let asks = [];
      let askTotal = 0;
      let files = [];
      const marks = [];
      try {
        const res = await withAnchorTimeout(client.session.messages({ path: { id: _input?.sessionID } }), ANCHOR_MSG_TIMEOUT_MS);
        const msgs = Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : [];
        const users = msgs.filter((m) => m?.info?.role === "user");
        const assistants = msgs.filter((m) => m?.info?.role === "assistant");

        const allAsks = users.flatMap(extractUserAsks);
        const seenAsk = new Set();
        const dedupAsks = [];
        for (const a of allAsks) {
          if (!seenAsk.has(a)) { seenAsk.add(a); dedupAsks.push(a); }
        }
        askTotal = dedupAsks.length;
        // tailKeep 下界 1：MAX_ASKS 调小到 ≤ASK_HEAD+1 时防御 slice(-0) 退化（层3 r2）
        const tailKeep = Math.max(1, MAX_ASKS - ASK_HEAD - 1);
        if (askTotal > ASK_HEAD + tailKeep) {
          const head = dedupAsks.slice(0, ASK_HEAD); // 任务起源必留（首条请求定义任务本体）
          const tail = dedupAsks.slice(-tailKeep); // 其余名额新近优先
          const omitted = dedupAsks.slice(ASK_HEAD, askTotal - tailKeep);
          // 为摘要行的计数、括号和溢出标记留预算，避免后续 200 码点行上限切掉收尾。
          const omitBrief = omitted.slice(0, 6).map((x) => safeTrim(x, 24)).join("｜");
          asks = [...head, `…（中段 ${omitted.length} 条省略，摘要：${omitBrief}${omitted.length > 6 ? "…" : ""}）`, ...tail];
          console.error(`[compaction-anchor] 原话锚定：${askTotal} 条，折叠中段 ${omitted.length} 条（摘要入锚点）`);
        } else {
          asks = dedupAsks;
        }

        const fileCount = new Map();
        for (const m of msgs) {
          for (const f of extractFiles(m)) {
            fileCount.set(f, (fileCount.get(f) ?? 0) + 1);
          }
        }
        files = [...fileCount.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, MAX_FILES)
          .map(([f]) => f);

        // 未决问题：最后一条 assistant 文本中的疑问句 / TODO 标记
        const lastAssistant = assistants.at(-1);
        const lastText = textOfParts(lastAssistant?.parts).join("\n");
        const qRe = /^.*(?:\?|？|待确认|TODO|未决|待定).*$/gm;
        let q;
        while ((q = qRe.exec(lastText)) !== null && marks.length < MAX_MARKS) {
          const line = safeTrim(q[0], 140);
          if (line) marks.push(line);
        }
      } catch {
        // 读取失败不阻断压缩，退化为仅注入 diff 锚点
      }

      lines.push(
        "",
        askTotal > 0
          ? `- 任务目标（用户原话 ${askTotal} 条${asks.length < askTotal ? `，节选 ${asks.length} 行` : ""}，按时间序，需求真源）：\n${asks.map((a) => `  - ${safeTrim(a, 200)}`).join("\n")}`
          : "- 任务目标：（未捕获到用户原话，见最近对话）"
      );
      lines.push(
        `- 已读/已改关键文件（按访问次数）：${files.length ? files.join(", ") : "（未捕获）"}`
      );
      lines.push(
        `- 未决问题：${marks.length ? marks.map((m) => `「${m}」`).join("；") : "（未捕获到显式未决项）"}`
      );

      // 工作区变更（git status --short）
      let dirty = [];
      try {
        if ($) {
          const raw = await withAnchorTimeout($`git -C ${directory} status --short`.text(), ANCHOR_GIT_TIMEOUT_MS);
          dirty = String(raw)
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(0, MAX_DIRTY);
        }
      } catch {
        // 非 git 仓库或 Bun shell 不可用，跳过
      }
      lines.push(
        `- 工作区变更（git status --short）：\n${dirty.length ? dirty.map((d) => `  ${d}`).join("\n") : "  （干净或不可用）"}`
      );

      // 追加合并（同上）：他插件（如 quality-gate 验收清单锚点）已写入的行原样保留
      out.context = [...existing, ...lines];
    },
  };
};

// never-throw 包装（爆炸半径收口，2026-09-22）：工厂抛错 → Kilo 插件注册表留洞 →
// config hook 级联 → provider 列表全挂 → 模型选择器空。工厂期异常只禁用本插件。
export const CompactionAnchor = async (ctx = {}) => {
  try {
    return await CompactionAnchorImpl(ctx);
  } catch (e) {
    console.error("[compaction-anchor] init failed (插件已降级禁用，provider 不受影响):", e?.message ?? e);
    return {};
  }
};

// 非函数命名空间对象（vE2 不当作插件工厂调用；内部不含 server 键，符合插件加载契约）
export const _export = {
  applyCompactionThresholdCap,
  compactionCapFromEnv,
  safeTrim,
  readImageDimensions,
  readJpegOrientation,
  parseDataImageUrl,
  shouldCompressImage,
  shouldCompressDims,
  probeImageSkip,
  slimReadImageAttachments,
  compressImageToThumb,
  thumbCacheKey,
  isValidDiskThumb,
  looksLikeJpeg,
  buildThumbScript,
  memCachePut,
  memCacheGet,
  sweepDiskCacheAsync,
  mapWithConcurrency,
  imageGuardStats,
  thumbMemCache,
};
