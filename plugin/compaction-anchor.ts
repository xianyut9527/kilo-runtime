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
  // 码点安全截断（层3 审查建议项）：UTF-16 slice 会把代理对（emoji）切碎成乱码
  const cp = Array.from(t);
  return cp.length > n ? cp.slice(0, n).join("") + "…" : t;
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
const JPEG_QUALITY_FIRST = 80;
const JPEG_QUALITY_RETRY = 68;
const JPEG_MAX_OUT_BYTES = 280 * 1024;
const THUMB_TIMEOUT_MS = 8000;
const HOOK_TOTAL_BUDGET_MS = 12000; // 单次 hook 总预算硬顶（多图并行后仍兜底，绝不叠加数分钟）
const MEM_CACHE_MAX = 64;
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
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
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

function parseDataImageUrl(url) {
  if (typeof url !== "string" || url.length < 32 || url.length > MAX_IMAGE_INPUT_BYTES * 2) return null;
  const m = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(url);
  if (!m) return null;
  let buf;
  try { buf = Buffer.from(m[2], "base64"); } catch { return null; }
  if (!buf || buf.length === 0 || buf.length > MAX_IMAGE_INPUT_BYTES) return null;
  return { mime: m[1].toLowerCase().replace("image/jpg", "image/jpeg"), buf };
}

function shouldCompressImage(buf, minBytes, maxEdge, mime = "") {
  const dim = readImageDimensions(buf);
  // 幂等铁律：已是 JPEG 且像素已满足长边上限时不再二次有损重编码（防画质逐次下降与冗余压缩/重复垃圾日志）
  if (/^image\/jpe?g$/i.test(mime) && dim && dim.width <= maxEdge && dim.height <= maxEdge) return false;
  if (buf.length > minBytes) return true;
  if (dim && (dim.width > maxEdge || dim.height > maxEdge)) return true;
  return false;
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
function buildThumbScript({ maxEdge, q1, q2, maxOutBytes }) {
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
  $maxEdge = ${maxEdge}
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
    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]${q1})
    try {
      $bmp.Save($outMs, $codec, $ep)
      if ($outMs.Length -gt ${maxOutBytes} -and ${q2} -lt ${q1}) {
        $outMs.SetLength(0)
        $ep2 = New-Object System.Drawing.Imaging.EncoderParameters(1)
        $ep2.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]${q2})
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
      // execFile timeout 杀进程在部分 Windows 句柄占用下偶发不触发回调，补独立硬定时器兜底
      timer = setTimeout(() => {
        try { child?.kill(); } catch {}
        done(null);
      }, timeoutMs + 500);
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

const thumbMemCache = new Map(); // sha256_edge -> Buffer（LRU 简易淘汰）
const thumbInflight = new Map(); // sha256_edge -> Promise<Buffer|null>（并发 single-flight）
const imageGuardStats = { compressed: 0, memHits: 0, diskHits: 0, failOpen: 0, skipped: 0 };

function memCachePut(key, buf) {
  if (thumbMemCache.has(key)) thumbMemCache.delete(key);
  thumbMemCache.set(key, buf);
  while (thumbMemCache.size > MEM_CACHE_MAX) {
    thumbMemCache.delete(thumbMemCache.keys().next().value);
  }
}

let lastSweepAt = 0;
async function sweepDiskCacheAsync(cacheDir) {
  const now = Date.now();
  if (now - lastSweepAt < SWEEP_INTERVAL_MS) return; // 节流：5 分钟内不重复扫目录
  lastSweepAt = now;
  try {
    const all = await fs.promises.readdir(cacheDir);
    const jpgItems = [];
    for (const n of all) {
      const p = path.join(cacheDir, n);
      if (n.endsWith(".jpg")) {
        try { jpgItems.push({ p, m: (await fs.promises.stat(p)).mtimeMs }); } catch {}
      } else if (n.startsWith("src-") || n.startsWith("dst-")) {
        // 历史版本或强杀遗留的 .tmp 孤儿：超过 10 分钟才清理（不碰正在写入的新文件）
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

// 原子落盘最终 JPEG 缓存（写同目录唯一 .tmp 立即 rename，任何失败尽力 unlink，不留垃圾）。
async function writeFinalCacheAtomic(dstFinal, thumbBuf) {
  const tmp = `${dstFinal}.${process.pid}.${Math.random().toString(36).slice(2, 7)}.tmp`;
  try {
    await fs.promises.writeFile(tmp, thumbBuf, { mode: 0o600 });
    try { await fs.promises.rename(tmp, dstFinal); } catch {
      await fs.promises.unlink(dstFinal).catch(() => {});
      await fs.promises.rename(tmp, dstFinal);
    }
  } catch {
    await fs.promises.unlink(tmp).catch(() => {});
  }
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
  const hash = createHash("sha256").update(buf).digest("hex").slice(0, 24);
  const key = `${hash}_e${maxEdge}`;
  if (!opts.bypassMemoryCache && thumbMemCache.has(key)) {
    imageGuardStats.memHits += 1;
    const cached = thumbMemCache.get(key);
    const dim = readImageDimensions(cached);
    return { thumbBuf: cached, width: dim?.width ?? maxEdge, height: dim?.height ?? maxEdge, cache: "mem" };
  }
  if (thumbInflight.has(key)) return thumbInflight.get(key);

  const task = (async () => {
    try {
      if (persistDisk) {
        await fs.promises.mkdir(cacheDir, { recursive: true, mode: 0o700 }).catch(() => {});
        const dstFinal = path.join(cacheDir, `${key}.jpg`);
        try {
          const diskBuf = await fs.promises.readFile(dstFinal);
          if (looksLikeJpeg(diskBuf) && diskBuf.length < buf.length) {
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
      });
      const encoded = Buffer.from(script, "utf16le").toString("base64");
      const stdout = await runPs(encoded, timeoutMs, buf.toString("base64"));
      if (typeof stdout !== "string") return null;
      const nl = stdout.indexOf("\n");
      if (nl <= 0) return null;
      const hm = /^OK\s+(\d+)\s+(\d+)\s*$/.exec(stdout.slice(0, nl));
      if (!hm) return null;
      const thumbBuf = Buffer.from(stdout.slice(nl + 1).replace(/\s+/g, ""), "base64");
      if (!looksLikeJpeg(thumbBuf) || thumbBuf.length >= buf.length) return null;
      const w = Number(hm[1]);
      const h = Number(hm[2]);
      if (!(w > 0 && h > 0)) return null;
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

async function slimReadImageAttachments(input, output, env = process.env) {
  const opts = imageGuardOptions(env);
  if (opts.disabled) return;
  if (String(input?.tool ?? "").toLowerCase() !== "read") return;
  if (!output || typeof output !== "object" || !Array.isArray(output.attachments) || output.attachments.length === 0) return;

  // 1) 单次遍历收集候选附件（不重复解析非图片/小图）
  const candidates = [];
  for (let i = 0; i < output.attachments.length; i += 1) {
    const att = output.attachments[i];
    if (!att || typeof att !== "object" || att.type !== "file" || typeof att.url !== "string") continue;
    const parsed = parseDataImageUrl(att.url);
    if (!parsed) continue;
    if (!shouldCompressImage(parsed.buf, opts.minBytes, opts.maxEdge, att.mime || parsed.mime)) {
      imageGuardStats.skipped += 1;
      continue;
    }
    candidates.push({ index: i, att, parsed, dim: readImageDimensions(parsed.buf) });
  }
  if (candidates.length === 0) return;

  // 2) 多图并行压缩（不串行等待叠加），共享单次 hook 总预算硬顶，超预算自动 fail-open 保留原图
  const deadline = Date.now() + HOOK_TOTAL_BUDGET_MS;
  const results = await Promise.all(candidates.map(async (c) => {
    const budgetMs = Math.max(300, Math.min(THUMB_TIMEOUT_MS, deadline - Date.now()));
    let timer = null;
    try {
      const p = compressImageToThumb(c.parsed.buf, opts.maxEdge, { cacheDir: opts.cacheDir, timeoutMs: budgetMs });
      const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), budgetMs); });
      const res = await Promise.race([p, timeout]);
      return { c, res };
    } catch {
      return { c, res: null };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }));

  const notes = [];
  let beforeChars = 0;
  let afterChars = 0;
  let reused = 0;
  for (const { c, res } of results) {
    if (!res || !looksLikeJpeg(res.thumbBuf)) {
      imageGuardStats.failOpen += 1;
      continue;
    }
    const { att, parsed, dim, index } = c;
    // 原地改属性，保留数组/对象引用与 id/sessionID/messageID（否则宿主落库丢附件）；
    // 若宿主版本自带 filename/size 字段则同步更新（只改已存在字段，不新增字段避免破坏 schema）
    const prevLen = att.url.length;
    att.url = "data:image/jpeg;base64," + res.thumbBuf.toString("base64");
    att.mime = "image/jpeg";
    if ("filename" in att && typeof att.filename === "string") {
      att.filename = att.filename.replace(/\.(?:png|webp|jpe?g)$/i, "") + ".jpg";
    }
    if ("size" in att && typeof att.size === "number") att.size = res.thumbBuf.length;
    beforeChars += prevLen;
    afterChars += att.url.length;
    if (res.cache === "mem" || res.cache === "disk") reused += 1;
    const dimLabel = dim ? `${dim.width}×${dim.height}` : "未知尺寸";
    const newKb = (res.thumbBuf.length / 1024).toFixed(0);
    notes.push(`#${index + 1} ${(parsed.buf.length / 1048576).toFixed(2)}MB/${dimLabel}→${newKb}KB${res.cache !== "none" ? "(缓存)" : ""}`);
  }
  if (notes.length > 0) {
    // 提示幂等去重：同一 output 再次经过本钩子不重复堆叠长文本，防护栏本身反向膨胀载荷
    const prevText = typeof output.output === "string" ? output.output : "";
    if (!prevText.includes(SLIM_MARK)) {
      output.output = prevText + `\n${SLIM_MARK} [上下文载荷护栏：已白底缩略 ${notes.length} 张预览附件（原图文件未改动，重复 read 自动复用缓存）。缩略图够用请直接用；确需核对小字/印章细节时，用脚本从原图裁剪局部小块(<300KB)另存后再 read，勿整页反复重读。] ${notes.join("；")}`;
    }
    if (output.metadata && typeof output.metadata === "object" && !Array.isArray(output.metadata)) {
      output.metadata.imagePayloadGuard = { compressed: notes.length, beforeBase64Chars: beforeChars, afterBase64Chars: afterChars };
    }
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
        const res = await client.session.messages({ path: { id: _input?.sessionID } });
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
          const raw = await $`git -C ${directory} status --short`.text();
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
  readImageDimensions,
  parseDataImageUrl,
  shouldCompressImage,
  slimReadImageAttachments,
  compressImageToThumb,
  looksLikeJpeg,
  imageGuardStats,
  thumbMemCache,
};
