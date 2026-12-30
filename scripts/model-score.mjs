#!/usr/bin/env node
// model-score:模型表现动态评定(只读)。把 kilo.db 的实测数据 + failover 事件 + dual_review 裁决
// 聚合为「模型 × 角色」滚动分数表,供主 agent 派子任务/审查席时按当前表现择优,替代固定表。
// 数据源(全部只读):
//   1. kilo.db part.step-finish → 每模型分步耗时/tokens/缓存(kilo-metrics 同口径,会话预筛选吃索引)
//   2. kilo.db message.error.name → abort/API/overflow 错误计数(稳定性)
//   3. failover-events.jsonl → fallback/fatal/exhausted/gate 完整性事件,按 from 模型归因
//   4. dual_review tool part 输出 → 裁决(通过/有条件/不通过)+ 席位模型,按触发审查的
//      assistant 消息 modelID 归因「被评工作」的执行模型(质量代理信号)
// 评分:EWMA(半衰期可配)速度分/稳定分/质量分 + 综合分;样本不足标「待观察」不参与择优。
// 隐私:不读用户/assistant 正文,只读 step-finish 统计、错误元信息与审查裁决摘要。
// 依赖 node:sqlite(Node ≥22.6;低版本 Node(如 14)跑不动——见 environment.test_runner_node22_cygpath)。
// 稳定性口径:用户主动 stop(MessageAbortedError)与 APIError 分列,abort 不计扣分(可能是用户取消而非模型病)。
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonTolerant } from "./lib/probe-config.mjs";

const TAG = "model-score";

// failover 事件按 action 的稳定扣分权重(hard=换模/耗尽,integrity=流完整性,retry=重试,cooldown=冷却跳过)
const FAIL_WEIGHTS = { hard: 10, integrity: 4, askfail: 6, cancelled: 2, retry: 3, cooldown: 1 };
// 已知非失败遥测动作:显式忽略,不计扣分/不报未分类;provider 新增动作未登记时会落入 eventUnclassified。
const NON_FAILURE_EVENT_ACTIONS = new Set([
  "gate_release",
  "notice_dedup",
  "reasoning_gate_applied",
  "compaction_effort_near_miss",
  "compaction_effort_clamped",
  "single_lock",
  "ask_deadline_abort",
  // [DONE] 无 finish_reason 但流正常放行属观测项，非模型失败：不进审查席 other/异常计数
  "done_without_finish_reason",
]);
// 每模型步耗时采样上限(环形覆盖,防病态大库把全量 elapsed 数组撑爆内存;无序覆盖≈分布近似采样)
const MAX_SAMPLES = 20000;
// 单次运行总行数上限(step/error 行驻留内存的硬界)
const MAX_TOTAL_ROWS = 200000;
// 裁决 → 质量分值;unable 不在表内:无法裁决属审查基础设施故障,仅计数不进质量均值(不惩罚/不稀释作者)
const VERDICT_VALUE = { pass: 1, cond: 0.55, fail: 0 };
// 择优噪声带:综合分差 ≤5 视为统计不可区分(INSTRUCTIONS 档 1 规则同口径)
const NOISE_SPREAD = 5;
// 角色映射:哪些 agent/mode 属于哪类岗位桶
const ROLE_OF_AGENT = {
  code: "执行",
  plan: "规划",
  general: "子任务",
  explore: "子任务",
  verify: "复核",
};
// 任务类型分桶:让“类似任务”的实测速度/质量分开统计,不拿全岗位均值掩盖类型差异。
// 确定性元数据口径(不读正文):显式 agent → 有 edit/write/patch 的代码任务 → 无代码编辑的图片/浏览器视觉任务
// → verify/纯审查 → 只读调研 → 其他。代码任务即使夹带截图/浏览器自检也归代码实现(混合任务不让单特征抢主类)。
export const TASK_TYPES = ["代码实现", "视觉/UI", "方案/规划", "审查/复核", "调研/分析", "其他"];
// 审查/复核与“其他”只做审计统计,绝不产出执行路由 picks(审查席受异源/作者自审硬约束,不由本表选模)。
const TASK_TYPE_NO_PICK = new Set(["审查/复核", "其他"]);
// 任务类型特征查询只覆盖前 N 个会话(默认窗口 800 远小于此);超限整表标记截断,picks 一律置 null。
const TASK_FEATURE_CAP = 4000;

// 模型身份解析(配置 --current 与账本 model 键两侧共用):
// trim/lower + 剥 provider 路径前缀(最后一个 / 之前),保留 @variant 供匹配消歧。
export function modelIdentity(v) {
  let s = String(v ?? "").trim().toLowerCase();
  if (!s) return null;
  const slash = s.lastIndexOf("/");
  if (slash >= 0) s = s.slice(slash + 1);
  const at = s.indexOf("@");
  let base = s;
  let variant = null;
  if (at >= 0) {
    base = s.slice(0, at);
    variant = s.slice(at + 1) || null;
  }
  return base ? { base, variant } : null;
}
export function canonicalModelKey(v) {
  return modelIdentity(v)?.base ?? null;
}

// 按 ; / 换行 / | / && 分段,但引号内的分隔符不算分段(避免 `rg "x|Set-Content"`、`echo "a; rm -rf b"` 误判为写命令)。
// 单个 & 不切分:保留 `2>&1` 这类 fd 重定向在同一段内,避免被当成文件写出。
function splitShellSegments(text) {
  const out = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && quote === '"' && i + 1 < text.length) {
        cur += text[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      cur += ch + text[++i];
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "|") {
      out.push(cur);
      cur = "";
      continue;
    }
    if (ch === "&" && text[i + 1] === "&") {
      out.push(cur);
      cur = "";
      i += 1;
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

// shell 写文件识别(命令位白名单,避免 LIKE 全命令导致 grep/echo/建目录误报):
// 仅把真正可能改文件的命令/重定向计为 shellEdits;只读命令与 echo 文本不触发。
export function isShellWriteCommand(command) {
  const text = String(command ?? "");
  if (!text.trim()) return false;
  const segments = splitShellSegments(text);
  for (let raw of segments) {
    let seg = raw.trim();
    if (!seg) continue;
    if (/^\$[A-Za-z_]\w*\s*=/.test(seg)) continue; // PowerShell 变量赋值段
    while (/^[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S+)\s+/.test(seg)) {
      seg = seg.replace(/^[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S+)\s+/, "").trim();
    }
    seg = seg.replace(/^&\s+/, "");
    if (!seg) continue;
    const unquoted = seg.replace(/"[^"]*"|'[^']*'/g, " ");
    const tokens = seg.split(/\s+/);
    const cmd = String(tokens[0] ?? "").replace(/^["']|["']$/g, "").toLowerCase();
    const lower = seg.toLowerCase();
    if (!cmd) continue;
    if (cmd === "apply_patch") return true;
    if (cmd === "git") {
      let sub = null;
      for (let k = 1; k < tokens.length; k++) {
        const t = tokens[k];
        if (["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"].includes(t)) {
          k += 1;
          continue;
        }
        if (t.startsWith("-")) continue;
        sub = t.toLowerCase();
        break;
      }
      if (sub === "apply") return true;
      continue;
    }
    if (cmd === "sed" || cmd === "perl") {
      if (tokens.slice(1).some((t) => /^-[a-z]*i/.test(t.toLowerCase()))) return true;
      continue;
    }
    if (["set-content", "out-file", "add-content", "move-item", "copy-item", "rename-item", "remove-item", "tee", "touch", "cp", "mv", "rm"].includes(cmd)) return true;
    if (cmd === "new-item") {
      if (!/-itemtype\s+directory\b/i.test(lower)) return true;
      continue;
    }
    if (cmd === "node" || cmd === "nodejs") {
      if (/writefilesync|writefile|appendfilesync|createwritestream|fs\.write/i.test(seg)) return true;
      continue;
    }
    if (/^python(?:\d+(?:\.\d+)?)?$/.test(cmd)) {
      if (/write_text|write_bytes|open\([^)]*['"]w|shutil\.(?:copy|move)|os\.(?:remove|rename)/i.test(seg)) return true;
      continue;
    }
    if (["echo", "printf", "cat"].includes(cmd) && /(?:^|\s|\d)>>?\s*(?![&])/.test(unquoted)) return true;
  }
  return false;
}

function usage() {
  return [
    "用法: node scripts/model-score.mjs [选项]",
    "  --days N       统计窗口天数(默认 14)",
    "  --db PATH      会话库(默认 <home>/.local/share/kilo/kilo.db)",
    "  --events PATH  failover 事件(默认 <home>/.local/share/kilo/failover-events.jsonl)",
    "  --tau N        EWMA 半衰期天数(默认 7)",
    "  --min-steps N  速度/稳定样本门槛(默认 30)",
    "  --min-verdicts N 质量裁决样本门槛(默认 3)",
    "  --sessions N   最多覆盖最近 N 个活跃会话(默认 800)",
    "  --current MODEL 当前执行模型(缺省读配置 agent[default_agent||code].model;用于 taskTypes picks.keepCurrent)",
    "  --json         输出单个 JSON 对象(供 agent 读取)",
    "  --compact      输出紧凑路由摘要 JSON(供 agent 按需路由;不含大段口径说明/逐模型明细)",
    "  --no-cache     禁用输入指纹磁盘缓存(默认 db/wal/events 指纹未变且 300s 内直接复用结果)",
    "  --help         显示本帮助",
  ].join("\n");
}

// ── 输入指纹磁盘缓存（2026-12-27 A4）────────────────────────────
// 冷跑瓶颈在 features/verdicts 必须读 3.24GB part.data 溢出页（~12-15s 磁盘 I/O，SQL 无法绕开）；
// steps/errors 已改 json_each 走会话索引。指纹缓存让窗口内重复评分在输入未变时毫秒级命中：
// key 含 kilo.db / -wal / failover-events 主文件与轮转文件(.1-.3，与 eventFilesToRead 读取范围一致)的 (size, mtimeMs)
// + 参数 + 当前模型配置解析结果 + UDF 模式 + 评分脚本与 probe-config 的内容 SHA-256（实现更新即换 key，
// 不会输出跨版本旧报告——终审必修③）；任一输入文件写入即换 key 立即失效，300s TTL 只作兜底（滑窗 nowMs 老化）。
// 命中直接输出缓存字符串（含当时的 nowMs/generatedAt，语义为「该报告生成时刻」），未命中重算后
// 原子替换写回。读取前校验文件大小 ≤ CACHE_MAX_BYTES；所有缓存读/写异常一律静默回退直算，不影响 stdout 与退出码。
const CACHE_TTL_MS = 300_000;
const CACHE_MAX_BYTES = 8 * 1024 * 1024;
const CACHE_VERSION = 3;
let cacheTmpSeq = 0;

function statSigOf(file) {
  try {
    const st = fs.statSync(file);
    return [st.size, st.mtimeMs];
  } catch {
    return null;
  }
}

// 实现文件（评分脚本自身 + 唯一本地静态依赖 lib/probe-config.mjs）按内容 SHA-256 绑定版本，
// 而非 size+mtime：即使同字节数且保留 mtime 替换脚本，key 也立即改变（终审必修⑦）。
// 两文件合计约百余 KB，哈希 <2ms 且进程内只算一次；DB/WAL/events 是 GB 级数据文件，按设计用 stat 指纹。
let implContentHashMemo = null;
function implContentHash() {
  if (implContentHashMemo) return implContentHashMemo;
  const selfPath = fileURLToPath(import.meta.url);
  const probePath = path.join(path.dirname(selfPath), "lib", "probe-config.mjs");
  try {
    const h = crypto.createHash("sha256");
    h.update(fs.readFileSync(selfPath));
    h.update("\0");
    h.update(fs.readFileSync(probePath));
    implContentHashMemo = h.digest("hex");
  } catch {
    implContentHashMemo = `stat-fallback:${statSigOf(selfPath)}:${statSigOf(probePath)}`;
  }
  return implContentHashMemo;
}

function cacheFingerprintOf(opts, currentInfo) {
  // 路径键材料用原始传入字符串而非 path.resolve：result.db/result.events 原样回显原始参数（--json 输出含该字段），
  // 若键里做 path.resolve 归一，则 `--db C:/a/kilo.db` 与 `--db C:/a/./kilo.db`（或正/反斜杠写法）会共享同一缓存键，
  // 后跑者命中前者的缓存从而回显错误的 result.db/events 字符串。原始字符串粒度严格不粗于 path.resolve，不会引入新碰撞。
  const material = JSON.stringify({
    v: CACHE_VERSION,
    impl: implContentHash(),
    dbPath: String(opts.dbPath ?? ""),
    db: statSigOf(opts.dbPath),
    wal: statSigOf(`${opts.dbPath}-wal`),
    events: [0, 1, 2, 3].map((n) => {
      const f = n === 0 ? opts.eventsPath : `${opts.eventsPath}.${n}`;
      return [String(f ?? ""), statSigOf(f)];
    }),
    args: {
      days: opts.days, tauDays: opts.tauDays, minSteps: opts.minSteps,
      minVerdicts: opts.minVerdicts, sessionsLimit: opts.sessionsLimit,
    },
    currentModelArg: opts.currentModelArg ?? null,
    currentResolved: { model: currentInfo?.model ?? null, status: currentInfo?.status ?? null },
    noUdf: !!opts.noUdf,
  });
  return crypto.createHash("sha256").update(material).digest("hex");
}

function readScoreCache(file, key, nowMs) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size <= 0 || st.size > CACHE_MAX_BYTES) return null;
    const entry = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!entry || entry.v !== CACHE_VERSION || entry.key !== key) return null;
    const age = nowMs - Number(entry.createdAt);
    if (!Number.isFinite(age) || age < -60_000 || age > CACHE_TTL_MS) return null;
    if (typeof entry.compactText !== "string" || typeof entry.jsonText !== "string" || typeof entry.tableText !== "string") return null;
    return entry;
  } catch {
    return null;
  }
}

function writeScoreCache(file, payload) {
  const tmp = `${file}.${process.pid}.${++cacheTmpSeq}.tmp`;
  try {
    const text = JSON.stringify(payload);
    if (Buffer.byteLength(text, "utf8") > CACHE_MAX_BYTES) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, text, "utf8");
    fs.renameSync(tmp, file);
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 忽略 */ }
  }
}

class CliError extends Error {}
function fail(msg) {
  console.error(`${TAG}: ${msg}`);
  throw new CliError(msg);
}

// ── 纯函数(供 test-model-score 直接断言)────────────────────

// 单个会话的确定性任务类型主标签。未知/非法输入按空特征处理,不抛错、不猜测。
export function classifyTaskType(features) {
  const f = features && typeof features === "object" ? features : {};
  const agent = String(f.agent ?? "").trim().toLowerCase();
  const n = (v) => {
    const x = Number(v);
    return Number.isFinite(x) && x > 0 ? x : 0;
  };
  // 仅显式 agent=plan 才归方案/规划:agent 字段缺失时按行为信号保守归类,不臆测 plan。
  if (agent === "plan") return "方案/规划";
  if (agent === "verify") return "审查/复核";
  // 编辑信号优先于视觉/审查标记:混合任务(改代码+截图/浏览器自检/顺带审查)归代码实现,
  // 避免读一张截图或用浏览器自检的编码任务被单特征误分到视觉/UI。
  // shellEdits 覆盖 bash/shell 内 apply_patch/写文件命令,避免只走 shell 的编码任务误入调研/其他。
  if (n(f.edits) + n(f.patches) + n(f.shellEdits) > 0) return "代码实现";
  // 审查信号优先于视觉标签:读截图/查页面的纯审查不得归入可产 picks 的视觉/UI,审查席不由本表选模。
  if (n(f.reviews) > 0) return "审查/复核";
  if (n(f.images) > 0 || n(f.browser) > 0) return "视觉/UI";
  if (n(f.reads) > 0 || n(f.steps) > 0) return "调研/分析";
  return "其他";
}

// 会话级任务类型归属:子会话仅在同任务支撑场景继承父类型;显式 plan/verify 或强异类信号独立记账。
// 每个会话只记一次(session 唯一归属),父链出窗/孤儿与环路回退自身类型并计数,不静默丢样本。
export function resolveSessionTaskTypes(sessions) {
  const list = Array.isArray(sessions) ? sessions : [];
  const byId = new Map();
  for (const s of list) {
    if (!s || s.id == null) continue;
    const id = String(s.id);
    if (id) byId.set(id, s);
  }
  const own = new Map();
  for (const [id, s] of byId) own.set(id, classifyTaskType(s));
  const types = new Map();
  const visiting = new Set();
  let orphans = 0;
  let cycles = 0;
  let inherited = 0;
  const resolveOne = (id) => {
    if (types.has(id)) return types.get(id);
    if (visiting.has(id)) {
      cycles += 1;
      return own.get(id) ?? "其他";
    }
    visiting.add(id);
    const s = byId.get(id);
    const ownType = own.get(id) ?? "其他";
    const agent = String(s?.agent ?? "").trim().toLowerCase();
    const rawParent = s?.parentId;
    const parentId = rawParent == null || String(rawParent).trim() === "" ? null : String(rawParent);
    let type = ownType;
    if (parentId) {
      if (!byId.has(parentId)) {
        orphans += 1; // 父会话出窗/孤儿:按自身信号归类,不猜测继承
      } else if (parentId === id) {
        cycles += 1; // 自环:保留自身类型
      } else if (agent === "plan" || agent === "verify") {
        // 显式规划/复核子会话独立归类,不被父会话任务类型吞并
      } else {
        const parentType = resolveOne(parentId);
        // 同类型直接同桶;explore/general/无显式 agent 的只读或弱信号子会话视为同一任务的支撑子任务而继承;
        // 子会话出现强异类信号(编辑→代码、图片→视觉、纯审查)时按自身类型独立记账。
        const weakOwn = ownType === "调研/分析" || ownType === "其他";
        const supportAgent = agent === "explore" || agent === "general" || agent === "";
        if (ownType === parentType) {
          type = ownType;
        } else if (weakOwn && supportAgent && parentType !== "其他") {
          type = parentType;
          inherited += 1;
        }
      }
    }
    visiting.delete(id);
    types.set(id, type);
    return type;
  };
  for (const id of byId.keys()) resolveOne(id);
  return { types, orphans, cycles, inherited };
}

export function parseDualReviewOutput(text) {
  if (typeof text !== "string" || !text) return null;
  const out = { verdict: null, mustFixCount: 0, seats: {}, degraded: false, authorSelf: false };
  // 头部席位(与 dual-review.ts 标题构造一致;边界席内联形态「反向 × 模型 边界 →」必须可选匹配,
  // 否则凡带边界席的真实裁决头部整体失配、席位全丢——2026-12-14 查漏补缺)
  const head = text.match(/([^\s（(×）]+)\s*正向[^\n]*?×\s*([^\s（(×）]+)\s*反向(?:\s*×\s*([^\s（(×）]+)\s*边界)?\s*→\s*([^\s（(）]+)\s*裁决/);
  if (head) {
    out.seats.positive = head[1].trim();
    out.seats.negative = head[2].trim();
    if (head[3]) out.seats.boundary = head[3].trim();
    out.seats.aggregator = head[4].replace(/[）)]+$/, "").trim();
  }
  const b = text.match(/边界\(([^)\s]+)\)/);
  if (b && !out.seats.boundary) out.seats.boundary = b[1].trim();
  // 降级/同源复核与作者自审均按插件写在行首的标注行识别(可带引用符/列表符),不全文子串匹配:
  // 正文里提到「同源复核」等词不得把有效异源票误降级为 degraded(会被排除出质量均值)。
  if (/(?:^|\n)[ \t>*+-]*(?:降级复核|同源复核)[：:]/.test(text)) out.degraded = true;
  // 作者自审=席位落到会话执行模型:dual-review 既定设计为「仅提示、不降权」,这里只计数供观察
  if (/(?:^|\n)[ \t>*+-]*会话执行模型同模（作者自审）/.test(text)) out.authorSelf = true;
  const v = text.match(/##\s*裁决\s*\n+([^\n]+)/);
  // 剥离前导非汉字(如 **、emoji、空格):`**通过**` 这类加粗裁决行不应被判 unable 丢样本
  const line = v ? v[1].trim().replace(/^[^一-鿿]+/, "") : "";
  // 裁决行优先:识别出 pass/cond/fail 即定案(真实失败输出不含裁决节,两类信号不共存);
  // 历史注记「曾一路审查失败/无法裁决,已重审」不推翻已识别的裁决(2026-12-14 查漏补缺第 2 轮)。
  let verdict = null;
  if (v) {
    if (line.startsWith("不通过")) verdict = "fail";
    else if (line.startsWith("有条件") || line.startsWith("部分")) verdict = "cond";
    else if (line.startsWith("通过")) verdict = "pass";
  }
  if (!verdict) {
    // 无有效裁决行:按「插件真实失败输出形态」做结构锚点,不再对正文全文做宽泛词匹配
    // (第四轮审查:无裁决节正文引用「边界失败/正向失败/无法裁决」等词会被误判 unable,影响质量分)。
    // ① 行首(可带引用符/列表符)的 `dual_review:` 前缀注记——插件所有失败/跳过出口都以此开头;
    // ② 插件生成的 `X失败（已试 N 个模型）` 标记——`（已试 N 个模型）` 是 askRoute 聚合错误独有措辞;
    // ③ 裁决行明示「无法裁决/待定」。
    // 注意:本块只在「未识别出 pass/cond/fail」时执行,已识别的裁决不会被失败注记推翻(p6/p9 回归覆盖)。
    const infraNote = /(?:^|\n)[ \t>*+-]*dual_review:[^\n]*(?:两路审查均失败|一路审查失败|无法裁决|(?:正向|反向|边界|裁决)失败|断路器开启)/.test(text);
    const seatFailure = /(?:正向|反向|边界|裁决)失败（已试\s*\d+\s*个模型）/.test(text);
    if (infraNote || (v && /无法裁决|待定/.test(line)) || (!v && seatFailure)) verdict = "unable";
    else if (v) verdict = "unable"; // 有裁决节但行文本漂移 → 未知归 unable(不静默按有条件计分)
  }
  out.verdict = verdict;
  const mf = text.match(/##\s*必须修复项\s*\n([\s\S]*?)(?=\n##\s|$)/);
  // 只认行首列表符(-/*/+ 或 1./1、/1));不带 \d+\s+\S 分支——它会把「2024 年」这类正文数字误计为条目
  if (mf) out.mustFixCount = (mf[1].match(/^\s*(?:[-*+]\s+|\d+[.)、]\s*\S)/gm) || []).length;
  return out.verdict || Object.keys(out.seats).length ? out : null;
}

export function aggregateModelStats(stepRows, errorRows, failEvents, verdictRows, opts) {
  const nowMs = opts.nowMs;
  const tau = opts.tauDays;
  // 坏行/schema 漂移计数器(由调用方提供,main 传入以写入 coverage;缺省本地创建不丢)
  const counters = opts.counters ?? { badTsRows: 0 };
  const byModel = new Map();
  // 模型键归一:大小写/空白差异不应分裂样本(模型 id 本来全小写)
  const norm = (v) => {
    const s = String(v ?? "unknown").trim().toLowerCase();
    return s || "unknown";
  };
  const ensure = (model) => {
    let g = byModel.get(model);
    if (!g) {
      g = {
        model,
        steps: 0,
        elapsedVals: [],
        sampleCursor: 0,
        wSum: 0,
        wElapsed: 0,
        wElapsedSum: 0,
        input: 0,
        cacheRead: 0,
        byAgent: new Map(),
        errors: Object.create(null),
        failWeight: 0,
        routeWeight: 0,
        modelWeight: 0,
        failCounts: Object.create(null),
        apiErrorWeight: 0,
        verdicts: { pass: 0, cond: 0, fail: 0, unable: 0 },
        effectiveVerdicts: 0,
        effectiveBreakdown: { pass: 0, cond: 0, fail: 0 },
        degradedBreakdown: { pass: 0, cond: 0, fail: 0 },
        independentVerdicts: 0,
        independentBreakdown: { pass: 0, cond: 0, fail: 0 },
        wIndepVal: 0,
        wIndepSum: 0,
        wVerdictVal: 0,
        wVerdictSum: 0,
        mustFixWeighted: 0,
        degradedVerdicts: 0,
        authorSelfVerdicts: 0,
        unparsedVerdicts: 0,
      };
      byModel.set(model, g);
    }
    return g;
  };
  const numOrNull = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
  const num0 = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };

  for (const r of stepRows) {
    // ts 缺失/非数值(坏行)跳过并留痕:Number(null)=0 会伪装成有限数,须显式拒 null;NaN 权重会污染整模型 EWMA
    const tsMs = Number(r.ts);
    if (r.ts == null || !Number.isFinite(tsMs)) {
      counters.badTsRows += 1;
      continue;
    }
    const g = ensure(norm(r.model));
    const elapsed = numOrNull(r.elapsed);
    const w = Math.pow(0.5, Math.max(0, (nowMs - tsMs) / 86400000) / tau);
    g.steps += 1;
    g.wSum += w;
    if (elapsed != null) {
      // 环形缓冲:超过 MAX_SAMPLES 后覆盖既有采样位,内存有界(无序覆盖≈近似采样,非「最近优先」)。
      if (g.elapsedVals.length < MAX_SAMPLES) g.elapsedVals.push(elapsed);
      else g.elapsedVals[g.sampleCursor++ % MAX_SAMPLES] = elapsed;
      g.wElapsed += w * elapsed;
      g.wElapsedSum += w; // 分母只累加有效 elapsed 行的权重:wSum 含缺 elapsed 行,用它会把缺失多的模型算快
    }
    g.input += num0(r.input);
    g.cacheRead += num0(r.cacheRead);
    const agent = String(r.agent ?? "unknown");
    g.byAgent.set(agent, (g.byAgent.get(agent) ?? 0) + 1);
  }

  for (const r of errorRows) {
    const tsMs = Number(r.ts);
    if (r.ts == null || !Number.isFinite(tsMs)) {
      counters.badTsRows += 1;
      continue;
    }
    const g = ensure(norm(r.model));
    const name = String(r.name ?? "UnknownError");
    g.errors[name] = (g.errors[name] ?? 0) + 1;
    // 与其他扣分维度同口径:APIError 按事件年龄 EWMA 衰减(x4 权重),旧错误不长期压分。
    if (name === "APIError") {
      const w = Math.pow(0.5, Math.max(0, (nowMs - tsMs) / 86400000) / tau);
      g.apiErrorWeight += w * 4;
    }
  }

  for (const r of failEvents) {
    // 与 step/verdict 同口径的 ts 守卫(parseFailoverLines 已校验,纯函数 API 调用仍可传坏 ts)
    const tsMs = Number(r.ts);
    if (r.ts == null || !Number.isFinite(tsMs)) {
      counters.badTsRows += 1;
      continue;
    }
    const g = ensure(norm(r.from));
    const cls = r.cls;
    // 与步/裁决同口径做 EWMA 时间衰减(近期事件权重大),避免窗口边缘的旧故障长期压分
    const ageDays = Math.max(0, (nowMs - tsMs) / 86400000);
    const w = Math.pow(0.5, ageDays / tau);
    const clsWeight = FAIL_WEIGHTS[cls] ?? 0;
    g.failWeight += w * clsWeight;
    // 归因分列(additive,不改变默认稳定分):hard/cooldown 多来自通道路由/冷却退化,单列 routeWeight;
    // 其余(askfail/integrity/retry/cancelled)归 modelWeight。供复核「模型问题 vs 链路问题」占比。
    if (cls === "hard" || cls === "cooldown") g.routeWeight += w * clsWeight;
    else g.modelWeight += w * clsWeight;
    g.failCounts[cls] = (g.failCounts[cls] ?? 0) + 1;
  }

  for (const r of verdictRows) {
    const tsMs = Number(r.ts);
    if (r.ts == null || !Number.isFinite(tsMs)) {
      counters.badTsRows += 1;
      continue;
    }
    const g = ensure(norm(r.model));
    const p = r.parsed;
    if (!p) {
      // 输出非空但完全解析失败(无裁决节也无席位头):schema 漂移,留痕不静默
      g.unparsedVerdicts += 1;
      continue;
    }
    if (!p.verdict) {
      // 有席位头但无裁决节(格式漂移):不计入质量均值,只留痕
      g.unparsedVerdicts += 1;
      continue;
    }
    if (p.verdict === "unable") {
      g.verdicts.unable += 1;
      continue; // 无法裁决=基础设施故障:仅计数,不进质量均值(不稀释作者)
    }
    // verdict 可能来自外部纯函数调用;不能直接用普通对象属性查值(constructor/toString 会命中原型),
    // 未知票按解析失败留痕,不进入原始/有效票或 EWMA,杜绝 NaN 与默认 0.5 的静默加分。
    if (!Object.hasOwn(VERDICT_VALUE, p.verdict)) {
      g.unparsedVerdicts += 1;
      continue;
    }
    g.verdicts[p.verdict] += 1;
    if (p.authorSelf) g.authorSelfVerdicts += 1;
    if (p.degraded) {
      // 同源/降级复核不是独立异源票:只计数不进质量均值与有效样本门槛——向中性收缩会让
      // 同源 fail(0→0.25)反而加分;raw total 保留展示,effectiveVerdicts 才代表可评分票数。
      g.degradedVerdicts += 1;
      g.degradedBreakdown[p.verdict] += 1;
      continue;
    }
    const w = Math.pow(0.5, Math.max(0, (nowMs - tsMs) / 86400000) / tau);
    g.effectiveVerdicts += 1;
    g.effectiveBreakdown[p.verdict] += 1;
    g.wVerdictSum += w;
    g.wVerdictVal += w * VERDICT_VALUE[p.verdict];
    // 独立票=非降级且非作者自审:作者自审按 dual-review 既定设计仍计入有效票(不降权),
    // 但它不构成独立异源意见,单列供跨模型比较与择优复核(2026-12-15 二轮审计)。
    // 双守卫显式写出(降级票已在上方 continue,这里再断言一次),避免后续重构把降级票漏进独立票。
    if (!p.degraded && !p.authorSelf) {
      g.independentVerdicts += 1;
      g.independentBreakdown[p.verdict] += 1;
      g.wIndepSum += w;
      g.wIndepVal += w * VERDICT_VALUE[p.verdict];
    }
    const mustFix = Number(p.mustFixCount);
    g.mustFixWeighted += w * (Number.isFinite(mustFix) && mustFix > 0 ? mustFix : 0);
  }
  return byModel;
}

export function percentile(sortedAsc, q) {
  if (sortedAsc.length === 0) return null;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.floor((sortedAsc.length - 1) * q)));
  return sortedAsc[idx];
}

// 单次查询只取 remaining+1 行;超出一行即证明还有数据,截断并置 rowsCapped。
// 抽出纯函数便于小数组回归,不必为测试构造 20 万行 SQLite 夹具。
export function capRowsToBudget(rows, totalRows, maxRows = MAX_TOTAL_ROWS) {
  const remaining = Math.max(0, maxRows - totalRows);
  return rows.length > remaining ? { rows: rows.slice(0, remaining), capped: true } : { rows, capped: false };
}

export function computeScores(byModel, opts) {
  let models = [...byModel.values()].map((g) => {
    const sorted = g.elapsedVals.slice().sort((a, b) => a - b);
    // 分母用 wElapsedSum(仅有效 elapsed 行权重),不是 wSum(含缺 elapsed 行):缺失多的模型不再被算快
    const ewmaElapsed = g.wElapsed > 0 && g.wElapsedSum > 0 ? g.wElapsed / g.wElapsedSum : null;
    const totalVerdicts = g.verdicts.pass + g.verdicts.cond + g.verdicts.fail;
    const qualityRate = g.wVerdictSum > 0 ? g.wVerdictVal / g.wVerdictSum : null;
    const prompt = g.input + g.cacheRead;
    return {
      model: g.model,
      steps: g.steps,
      roles: [...g.byAgent.entries()].map(([agent, n]) => ({ agent, role: Object.hasOwn(ROLE_OF_AGENT, agent) ? ROLE_OF_AGENT[agent] : agent, steps: n })),
      speed: { p50Ms: percentile(sorted, 0.5), p90Ms: percentile(sorted, 0.9), ewmaMs: ewmaElapsed },
      stability: {
        errors: { ...g.errors },
        failCounts: { ...g.failCounts },
        failWeight: g.failWeight,
        routeWeight: g.routeWeight,
        modelWeight: g.modelWeight,
        apiErrorWeight: g.apiErrorWeight,
        aborted: g.errors.MessageAbortedError ?? 0,
        apiErrors: g.errors.APIError ?? 0,
      },
      quality: {
        ...g.verdicts,
        total: totalVerdicts,
        effective: g.effectiveVerdicts,
        effectiveBreakdown: { ...g.effectiveBreakdown },
        degradedBreakdown: { ...g.degradedBreakdown },
        unable: g.verdicts.unable,
        rate: qualityRate,
        rateEwma: { weightSum: g.wVerdictSum, weightedValueSum: g.wVerdictVal },
        independent: {
          effective: g.independentVerdicts,
          breakdown: { ...g.independentBreakdown },
          rate: g.wIndepSum > 0 ? g.wIndepVal / g.wIndepSum : null,
          rateEwma: { weightSum: g.wIndepSum, weightedValueSum: g.wIndepVal },
        },
        mustFixWeighted: g.mustFixWeighted,
        degraded: g.degradedVerdicts,
        authorSelf: g.authorSelfVerdicts,
        unparsed: g.unparsedVerdicts,
      },
      cacheHitRate: prompt > 0 ? g.cacheRead / prompt : null,
    };
  });

  const eligibleSpeed = models.filter((m) => m.steps >= opts.minSteps && m.speed.ewmaMs != null);
  const bestEwma = eligibleSpeed.length ? Math.min(...eligibleSpeed.map((m) => m.speed.ewmaMs)) : null;
  // 速度基线模型:窗口内「步数达标且有 EWMA」的最快者——可能是质量缺失模型(如纯后台/探索模型),
  // 故速度分随窗口成分漂移,跨窗口不可直接比较;显式输出基线供复核(2026-12-15 二轮审计)。
  const baselineModel = eligibleSpeed.length ? eligibleSpeed.reduce((a, b) => (b.speed.ewmaMs < a.speed.ewmaMs ? b : a)) : null;

  for (const m of models) {
    const speedOk = m.steps >= opts.minSteps && m.speed.ewmaMs != null && bestEwma != null;
    m.scores = {};
    m.speed.baselineMs = bestEwma;
    m.speed.baselineModel = baselineModel?.model ?? null;
    // 速度:最快模型的 EWMA 为 100,线性劣化
    m.scores.speed = speedOk ? Math.round((Math.min(1, bestEwma / m.speed.ewmaMs) * 100)) : null;
    // 稳定:failWeight 与 APIError 加权扣分(均按事件年龄 EWMA)按步均摊;MessageAbortedError
    // 多为用户主动 stop,不算模型不稳定,仅在 aborted 字段留痕(不扣分)。
    if (m.steps > 0) {
      const failRatio = Math.min(1, (m.stability.failWeight + m.stability.apiErrorWeight) / Math.max(20, m.steps * 0.5));
      m.scores.stability = Math.round(100 * (1 - failRatio));
    } else m.scores.stability = null;
    // 质量:EWMA 裁决率×100
    m.scores.quality = m.quality.rate != null && m.quality.effective >= opts.minVerdicts ? Math.round(m.quality.rate * 100) : null;
    // 独立质量分:仅非降级且非作者自审票,同门槛;不参与 composite/择优(默认口径不变),仅供跨模型比较复核
    m.scores.qualityIndependent =
      m.quality.independent.rate != null && m.quality.independent.effective >= opts.minVerdicts ? Math.round(m.quality.independent.rate * 100) : null;

    const dims = [];
    if (m.scores.speed != null) dims.push([0.35, m.scores.speed]);
    if (m.scores.stability != null) dims.push([0.25, m.scores.stability]);
    if (m.scores.quality != null) dims.push([0.4, m.scores.quality]);
    // 综合分只在三维齐备(可择优)时给出:缺任一维度即跨维度不可比,不做剩余维度归一
    // (避免「0 裁决的后台模型按速度+稳定刷出 100」压过真实执行模型)。
    m.scores.composite = m.steps >= opts.minSteps && dims.length === 3
      ? Math.round(dims.reduce((s, [w, v]) => s + w * v, 0))
      : null;

    // 可择优=三维齐备(composite 非空)。只看 steps+quality 会让 speed=null 的模型以 composite=null 混入 pool
    m.status = m.steps < opts.minSteps ? "样本不足" : m.scores.composite != null ? "可择优" : m.scores.quality == null ? "质量待观察" : "速度待观察";
    m.selectable = m.status === "可择优";
  }

  // 0 步模型(仅出现在 failover 事件/错误行,含测试污染或跨窗口残留)不进排名,避免噪声
  models = models.filter((m) => m.steps > 0);
  models.sort((a, b) => (b.scores.composite ?? -1) - (a.scores.composite ?? -1));

  // 速度基线(需在 status/selectable 赋值后构造):窗口内步数达标且有 EWMA 的最快模型
  // 基线敏感性参考(additive,不改变默认线性速度分):达标池 EWMA 中位数与池大小,供判断基线漂移幅度
  const eligibleEwmas = eligibleSpeed.map((m) => m.speed.ewmaMs).sort((a, b) => a - b);
  const medianEwmaMs = eligibleEwmas.length
    ? eligibleEwmas.length % 2
      ? eligibleEwmas[(eligibleEwmas.length - 1) / 2]
      : (eligibleEwmas[eligibleEwmas.length / 2 - 1] + eligibleEwmas[eligibleEwmas.length / 2]) / 2
    : null;
  const speedBaseline = baselineModel
    ? {
        model: baselineModel.model,
        ewmaMs: baselineModel.speed.ewmaMs,
        steps: baselineModel.steps,
        selectable: baselineModel.selectable === true,
        eligibleModels: eligibleSpeed.length,
        medianEwmaMs,
      }
    : null;

  const picks = {};
  // 仅对执行类岗位择优；复核/审查席由「异源」与「作者自审」硬约束管辖(R9k)，model-score 绝不覆盖。
  const SELECTABLE_ROLES = ["执行", "子任务", "规划"];
  for (const role of SELECTABLE_ROLES) {
    // 岗位门槛看该岗位自身步数:防止「1 步执行 + 大量其他岗位」的模型凭总步数混入执行池。
    const pool = models.filter(
      (m) => m.selectable && (m.roles.find((r) => r.role === role)?.steps ?? 0) >= opts.minSteps,
    );
    if (pool.length) {
      const spread = pool.length > 1 ? pool[0].scores.composite - pool[1].scores.composite : null;
      // noise=true 表示 best 与 runnerUp 统计不可区分:应维持既有分工,不得据此切换模型。
      picks[role] = { best: pool[0].model, runnerUp: pool[1]?.model ?? null, spread, noise: spread != null && spread <= NOISE_SPREAD };
    }
  }
  return { models, picks, speedBaseline };
}

// 任务类型分流评分(纯函数,便于夹具回归):
// - 类型内只切该类型会话的 step/error/verdict 行;failover 事件无会话归属,绝不重复摊入各类型。
// - 类型内 stability=null(不可用);全局模型的 selectable 作为门槛,globalStability 仅留痕,不进类型 composite。
// - 类型内 composite = 0.35*速度分 + 0.4*质量分(按 0.75 归一化),速度/质量仍用完整门槛。
// - 截断/审查复核/其他 不给 picks;picks.keepCurrent 以同类型综合分对比当前模型,仅 >NOISE_SPREAD 才建议切换。
export function summarizeTaskTypes(params) {
  const p = params && typeof params === "object" ? params : {};
  const sessions = Array.isArray(p.sessions) ? p.sessions : [];
  const sessionTypes = p.sessionTypes instanceof Map ? p.sessionTypes : new Map();
  const stepRows = Array.isArray(p.stepRows) ? p.stepRows : [];
  const errorRows = Array.isArray(p.errorRows) ? p.errorRows : [];
  const verdictRows = Array.isArray(p.verdictRows) ? p.verdictRows : [];
  const globalList = (Array.isArray(p.globalModels) ? p.globalModels : []).filter((m) => m && m.model);
  const globalByExact = new Map(globalList.map((m) => [String(m.model).trim().toLowerCase(), m]));
  const globalByCanonical = new Map();
  for (const m of globalList) {
    const k = canonicalModelKey(m.model);
    if (!k) continue;
    if (!globalByCanonical.has(k)) globalByCanonical.set(k, []);
    globalByCanonical.get(k).push(m);
  }
  const findGlobal = (model) => {
    const exact = globalByExact.get(String(model ?? "").trim().toLowerCase());
    if (exact) return exact;
    const k = canonicalModelKey(model);
    const list = k ? globalByCanonical.get(k) : null;
    return list && list.length === 1 ? list[0] : null;
  };
  const currentId = modelIdentity(p.currentModel);
  const currentKey = currentId?.base ?? null;
  const currentRef = currentId ? (currentId.variant ? `${currentId.base}@${currentId.variant}` : currentId.base) : null;
  const truncated = p.truncated === true;
  const typeBuckets = new Map(TASK_TYPES.map((t) => [t, { ids: new Set(), steps: [], errors: [], verdicts: [] }]));
  for (const s of sessions) {
    if (!s || s.id == null) continue;
    const sid = String(s.id);
    const t = sessionTypes.get(sid);
    const b = t ? typeBuckets.get(t) : null;
    if (b) b.ids.add(sid);
  }
  const bucketRows = (rows, field) => {
    for (const r of rows) {
      if (!r || r.sid == null) continue;
      const t = sessionTypes.get(String(r.sid));
      const b = t ? typeBuckets.get(t) : null;
      if (b) b[field].push(r);
    }
  };
  bucketRows(stepRows, "steps");
  bucketRows(errorRows, "errors");
  bucketRows(verdictRows, "verdicts");

  const out = {};
  for (const type of TASK_TYPES) {
    const b = typeBuckets.get(type);
    const badTsCounters = { badTsRows: 0 };
    // failEvents 传空数组:类型内稳定性不可用,避免把全局 failover 重复扣进每种任务类型
    const byModel = aggregateModelStats(b.steps, b.errors, [], b.verdicts, {
      nowMs: p.nowMs,
      tauDays: p.tauDays,
      counters: badTsCounters,
    });
    const scored = computeScores(byModel, { minSteps: p.minSteps, minVerdicts: p.minVerdicts });
    const models = scored.models
      .map((m) => {
        const dimsOk =
          m.steps >= p.minSteps &&
          m.speed.ewmaMs != null &&
          m.scores.speed != null &&
          m.scores.quality != null &&
          m.quality.effective >= p.minVerdicts;
        const composite = dimsOk ? Math.round((0.35 * m.scores.speed + 0.4 * m.scores.quality) / 0.75) : null;
        const global = findGlobal(m.model);
        const globalSelectable = global?.selectable === true;
        const selectable = dimsOk && globalSelectable;
        let status;
        if (m.steps < p.minSteps) status = "样本不足";
        else if (!dimsOk) status = m.scores.quality == null ? "质量待观察" : "速度待观察";
        else if (!globalSelectable) status = "全局门槛未通过";
        else status = "可择优";
        return {
          model: m.model,
          steps: m.steps,
          speed: { p50Ms: m.speed.p50Ms, p90Ms: m.speed.p90Ms, ewmaMs: m.speed.ewmaMs },
          speedScore: m.scores.speed,
          qualityScore: m.scores.quality,
          qualityEffective: m.quality.effective,
          stability: null, // 类型内不可用(failover 无会话归属)
          globalStability: global?.scores?.stability ?? null,
          globalSelectable,
          composite,
          selectable,
          status,
        };
      })
      .sort((a, b2) => (b2.composite ?? -1) - (a.composite ?? -1) || b2.steps - a.steps || a.model.localeCompare(b2.model));

    let pick = null;
    let pickStatus;
    if (TASK_TYPE_NO_PICK.has(type)) pickStatus = "不参与择优";
    else if (truncated) pickStatus = "数据截断";
    else if (!b.steps.length || !models.length) pickStatus = "无数据";
    else {
      const pool = models.filter((m) => m.selectable);
      if (!pool.length) {
        if (models.every((m) => m.steps < p.minSteps)) pickStatus = "样本不足";
        else if (models.some((m) => m.composite != null) && models.every((m) => m.composite == null || !m.globalSelectable)) {
          pickStatus = "全局门槛未通过";
        } else pickStatus = "待观察";
      } else {
        const best = pool[0];
        const second = pool[1] ?? null;
        const spread = second ? best.composite - second.composite : null;
        // 当前模型身份:先按 (base, variant) 精确匹配(provider 前缀/大小写归一),再保守处理变体：
        // - 当前显式 @variant 时，允许回落到账本中唯一的无 variant 聚合键；
        // - 当前无 variant 而账本只有 @variant 键时，不把同名变体误认 current，标记 ambiguous 保守维持；
        // - 多个键仍命中同一身份时同样标记 ambiguous，不任意选一个。
        const currentMatches = currentId ? models.filter((m) => {
          const id = modelIdentity(m.model);
          return id && id.base === currentId.base && id.variant === currentId.variant;
        }) : [];
        let current = null;
        let currentAmbiguous = false;
        if (currentId) {
          if (currentMatches.length === 1) current = currentMatches[0];
          else if (currentMatches.length > 1) currentAmbiguous = true;
          else {
            const sameBase = models.filter((m) => modelIdentity(m.model)?.base === currentId.base);
            const variantless = sameBase.filter((m) => modelIdentity(m.model)?.variant == null);
            if (currentId.variant != null) {
              if (variantless.length === 1) current = variantless[0];
              else if (variantless.length > 1) currentAmbiguous = true;
            } else if (sameBase.length > 1) {
              currentAmbiguous = true;
            } else if (sameBase.length === 1) {
              currentAmbiguous = true;
            }
          }
        }
        const spreadVsCurrent = current && current.composite != null ? best.composite - current.composite : null;
        let currentEvidence;
        if (!currentId) currentEvidence = "no-baseline";
        else if (currentAmbiguous) currentEvidence = "ambiguous";
        else if (!current) currentEvidence = "missing";
        else if (current.composite == null) currentEvidence = "insufficient";
        else currentEvidence = "present";
        let keepCurrent = null;
        let keepCurrentReason = null;
        let trialSuggested = false;
        if (!currentId) {
          keepCurrent = null;
          keepCurrentReason = "no-current-baseline";
        } else {
          if (currentAmbiguous) {
            keepCurrent = true;
            keepCurrentReason = "current-ambiguous";
          } else if (!current) {
            keepCurrent = true; // 当前模型在该类型无数据:无同口径证据,保守不自动切
            keepCurrentReason = "current-missing-in-type";
            trialSuggested = true; // 可审计试用信号:仅人工/任务边界确认后试用,不自动切
          } else if (best.model === current.model) {
            keepCurrent = true;
            keepCurrentReason = "current-is-best";
          } else if (spreadVsCurrent == null) {
            keepCurrent = true; // 当前模型维度不足/质量待观察,不自动切
            keepCurrentReason = "current-insufficient-evidence";
            trialSuggested = true;
          } else if (spreadVsCurrent <= NOISE_SPREAD) {
            keepCurrent = true;
            keepCurrentReason = "current-within-noise";
          } else {
            keepCurrent = false;
            keepCurrentReason = "switch-candidate";
          }
        }
        pick = {
          best: best.model,
          runnerUp: second?.model ?? null,
          spread,
          // noise 为分差≤5 的择优政策边际(非统计置信区间);keepCurrent 才是运行时的切换护栏
          noise: spread != null && spread <= NOISE_SPREAD,
          currentModel: currentKey,
          currentModelRef: currentRef,
          currentComposite: current?.composite ?? null,
          spreadVsCurrent,
          currentEvidence,
          currentAmbiguous,
          keepCurrent,
          keepCurrentReason,
          switchAllowed: keepCurrent === false,
          trialSuggested,
        };
        pickStatus = !currentId ? "无当前基准" : pick.noise ? "统计不可区分" : "可择优";
      }
    }
    out[type] = {
      sessions: b.ids.size,
      steps: b.steps.length,
      truncated,
      badTsRows: badTsCounters.badTsRows,
      pickStatus,
      picks: pick,
      models,
    };
  }
  return out;
}

export function classifyFailoverEvent(action, reason) {
  const a = String(action ?? "");
  const r = String(reason ?? "");
  if (["fallback", "channel_fallback", "fatal", "exhausted", "exhausted_cooldown", "channel_exhausted"].includes(a)) return "hard";
  if (a === "ask_fail") return "askfail";
  if (a === "cancelled") return "cancelled";
  if (a === "skip_cooldown") return "cooldown";
  // 已观测的流/工具参数完整性失败(均由 provider 转为可重试错误):此前漏分类会静默不计稳定性。
  if (["sse_error_frame", "sse_guard_line_limit", "stream_break_rewrap", "reasoning_gate_toolhold_reject"].includes(a)) return "integrity";
  if (a === "reasoning_gate_retry" && /raw_break|raw_hold_break|truncated/.test(r)) return "integrity";
  if (a === "retry" || a === "body_shrink_retry" || a === "reasoning_gate_retry") return "retry";
  return null;
}

export function parseFailoverLines(text, sinceMs, state = { badLines: 0 }) {
  const events = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      state.badLines += 1;
      continue;
    }
    if (!o || typeof o !== "object") {
      state.badLines += 1;
      continue;
    }
    const ts = Date.parse(o.ts);
    if (!Number.isFinite(ts)) {
      state.badLines += 1;
      continue;
    }
    if (ts < sinceMs) continue;
    // hx-client 遥测(moa/dual_review 直连网关,kind:"hx-client",只有 model 没有 from):
    // 属审查席链路,不是主执行链路——此前按 o.model 归因进执行稳定性,会把「审查席 404/503/网络错误」
    // 记成模型执行不稳(minimax-m4/kimi 实测被污染)。单独收集,绝不进执行 failEvents(2026-12-15 二轮审计)。
    if (o.kind === "hx-client") {
      // 非失败遥测(如 ask_deadline_abort:审查席到点主动让位,非模型失败)不进审查席失败聚合
      if (NON_FAILURE_EVENT_ACTIONS.has(String(o.action ?? ""))) continue;
      if (!Array.isArray(state.reviewSeat)) state.reviewSeat = [];
      // 记录数硬上限:超大轮转日志/高频审查调用不得把内存撑爆;超限只计数留痕
      if (state.reviewSeat.length >= MAX_TOTAL_ROWS) {
        state.reviewSeatDropped = (state.reviewSeatDropped ?? 0) + 1;
        continue;
      }
      state.reviewSeat.push({
        ts,
        model: typeof o.model === "string" && o.model.trim() ? o.model.trim() : null,
        action: String(o.action ?? ""),
        error: typeof o.error === "string" ? o.error : null,
        status: Number.isFinite(o.status) ? o.status : null,
        line: line.trim(),
      });
      continue;
    }
    const cls = classifyFailoverEvent(o.action, o.reason);
    if (!cls) {
      const action = String(o.action ?? "");
      if (!NON_FAILURE_EVENT_ACTIONS.has(action)) state.unclassified = (state.unclassified ?? 0) + 1;
      continue;
    }
    // 入事件前统一 trim(第四轮审查):下游 norm/接管/未入账统计虽也归一,但源头带空格会拆桶
    // from 为空串时回退 o.model(仅 trim 后非空才算有归属),避免 `from:""` 把带 model 的事件误判成无归属丢弃
    const fromRaw = typeof o.from === "string" && o.from.trim() ? o.from : o.model;
    const from = typeof fromRaw === "string" ? fromRaw.trim() : "";
    if (!from) {
      // 失败事件缺模型归属:不塞进 "unknown" 假模型(0 步会被过滤=静默丢弃),单独计数留痕
      state.noModel = (state.noModel ?? 0) + 1;
      if (!state.noModelActions) state.noModelActions = Object.create(null);
      const act = String(o.action ?? "");
      state.noModelActions[act] = (state.noModelActions[act] ?? 0) + 1;
      continue;
    }
    // 保留接管目标 to(此前丢弃):channel_fallback 等事件已带 to 模型,是接管统计与「from 归因」复核的唯一线索
    const to = typeof o.to === "string" && o.to.trim() ? o.to.trim() : null;
    events.push({ from, cls, ts, line: line.trim(), to });
  }
  return events;
}

// 执行侧 failover 事件里出现、但账本里没有任何步数的模型:多为测试夹具/历史遥测残留。
// 这些条目本就会被 0 步过滤(不污染排序),但会静默消失——单独列出以便发现数据污染。
// 归一化:小写+剥 @variant 后缀,与 reviewSeats.baseModel 口径一致。
export function eventsWithoutLedger(events, byModel) {
  const counts = new Map();
  for (const e of Array.isArray(events) ? events : []) {
    const raw = String(e?.from ?? "").trim().toLowerCase();
    if (!raw) continue;
    const base = raw.split("@")[0]; // 剥 @variant,与 reviewSeats.inLedger 归一化口径一致
    if (!base) continue;
    // exact/base 双命中(与 inLedger 同口径):账本若有精确 variant 键或 base 键,都算已入账
    const hit = (byModel?.get?.(raw)?.steps ?? 0) > 0 || (byModel?.get?.(base)?.steps ?? 0) > 0;
    if (hit) continue;
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([model, count]) => ({ model, count }));
}

// 审查席(moa/dual_review 直连)失败汇总:按模型×动作×错误枚举计数,权重与执行侧同口径 EWMA 衰减,
// 但只用于观测审查席可用性,不参与任何执行评分/择优。variant 后缀(@high)单列,便于对回注册表模型。
// 权重映射:ask_fail→askfail(6),body_shrink_retry→retry(3),rate_limit_cooldown→cooldown(1),其他→0(仅计数)。
export function summarizeReviewSeats(records, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const tau = opts.tauDays ?? 7;
  const by = new Map();
  for (const r of Array.isArray(records) ? records : []) {
    const a = String(r?.action ?? "");
    if (NON_FAILURE_EVENT_ACTIONS.has(a)) continue; // 已知非失败遥测不计入审查席失败
    const raw = typeof r?.model === "string" && r.model.trim() ? r.model.trim() : "(unknown)";
    const key = raw.toLowerCase();
    let g = by.get(key);
    if (!g) {
      // 只按第一个 @ 拆 base/variant:多 @ 的变体名整体保留,不再被截成两段(第四轮审查)
      const at = key.indexOf("@");
      const base = at === -1 ? key : key.slice(0, at);
      const variant = at === -1 ? null : key.slice(at + 1);
      g = { model: raw, baseModel: base, variant, askFail: 0, bodyShrinkRetry: 0, rateLimitCooldown: 0, other: 0, errors: Object.create(null), failWeight: 0, lastTs: null };
      by.set(key, g);
    }
    if (a === "ask_fail") g.askFail += 1;
    else if (a === "body_shrink_retry") g.bodyShrinkRetry += 1;
    else if (a === "rate_limit_cooldown") g.rateLimitCooldown += 1;
    else g.other += 1;
    // errors 用 null 原型防 __proto__ 等异常键;截断错误枚举长度防内存膨胀
    if (typeof r?.error === "string" && r.error) {
      const errKey = r.error.slice(0, 64);
      g.errors[errKey] = (g.errors[errKey] ?? 0) + 1;
    }
    const ts = Number(r?.ts);
    if (Number.isFinite(ts)) {
      const w = Math.pow(0.5, Math.max(0, (nowMs - ts) / 86400000) / tau);
      // 白名单映射:已知动作按对应权重,未知动作(other)计 0 权(仅计数留痕,不惩罚);
      // 权重做有限数守卫,配置/常量异常时不得写入 NaN 破坏排序与 JSON
      const weight = a === "ask_fail" ? (FAIL_WEIGHTS.askfail ?? 0) : a === "body_shrink_retry" ? (FAIL_WEIGHTS.retry ?? 0) : a === "rate_limit_cooldown" ? (FAIL_WEIGHTS.cooldown ?? 0) : 0;
      if (Number.isFinite(weight) && weight > 0) g.failWeight += w * weight;
      if (g.lastTs == null || ts > g.lastTs) g.lastTs = ts;
    }
  }
  return [...by.values()]
    .map((g) => ({ ...g, errors: { ...g.errors }, failWeight: Math.round(g.failWeight * 100) / 100, lastTs: g.lastTs != null ? new Date(g.lastTs).toISOString() : null }))
    .sort((a, b) => b.failWeight - a.failWeight || a.model.localeCompare(b.model));
}

// 审查席按 baseModel 聚合(@high 等 variant 视为同一模型):exact 行按 model 拆开会让同一模型的失败
// 分散到多行、逐个看起来更健康。仅诊断输出,不参与任何评分。
export function aggregateReviewSeatsByBase(rows) {
  const by = new Map();
  for (const r of Array.isArray(rows) ? rows : []) {
    const base = String(r?.baseModel ?? r?.model ?? "(unknown)").toLowerCase();
    let g = by.get(base);
    if (!g) {
      g = { baseModel: base, models: [], askFail: 0, bodyShrinkRetry: 0, rateLimitCooldown: 0, other: 0, errors: Object.create(null), failWeight: 0, lastTs: null, inLedger: false, steps: 0 };
      by.set(base, g);
    }
    if (typeof r?.model === "string" && !g.models.includes(r.model)) g.models.push(r.model);
    g.askFail += Number(r?.askFail) || 0;
    g.bodyShrinkRetry += Number(r?.bodyShrinkRetry) || 0;
    g.rateLimitCooldown += Number(r?.rateLimitCooldown) || 0;
    g.other += Number(r?.other) || 0;
    g.failWeight += Number(r?.failWeight) || 0;
    g.inLedger = g.inLedger || r?.inLedger === true;
    g.steps = Math.max(g.steps, Number(r?.steps) || 0);
    if (r?.lastTs && (!g.lastTs || String(r.lastTs) > String(g.lastTs))) g.lastTs = r.lastTs;
    if (r?.errors && typeof r.errors === "object") {
      for (const [k, v] of Object.entries(r.errors)) g.errors[k] = (g.errors[k] ?? 0) + (Number(v) || 0);
    }
  }
  return [...by.values()]
    .map((g) => ({ ...g, errors: { ...g.errors }, failWeight: Math.round(g.failWeight * 100) / 100 }))
    .sort((a, b) => b.failWeight - a.failWeight || a.baseModel.localeCompare(b.baseModel));
}

// 接管统计:按 from→to 汇总带 to 的 failover 事件(如 channel_fallback),补上「谁接管、接管多少次」的观测盲区。
// 仅观测输出,不改任何执行稳定性归因(事件仍按 from 计给失败方)。
export function summarizeTakeovers(events) {
  // 嵌套 Map 结构化计数(不用拼接分隔符):模型名含任意字符都不会被错误拆分
  const counts = new Map();
  for (const e of Array.isArray(events) ? events : []) {
    const from = typeof e?.from === "string" ? e.from.trim().toLowerCase() : "";
    const to = typeof e?.to === "string" ? e.to.trim().toLowerCase() : "";
    if (!from || !to) continue;
    let inner = counts.get(from);
    if (!inner) {
      inner = new Map();
      counts.set(from, inner);
    }
    inner.set(to, (inner.get(to) ?? 0) + 1);
  }
  const out = [];
  for (const [from, inner] of counts) for (const [to, count] of inner) out.push({ from, to, count });
  return out.sort((a, b) => b.count - a.count || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}

// 只对相邻轮转文件的时间重叠段做跨文件多重集去重:rename 轮转无重叠不受影响;
// copytruncate/读取间隙轮转产生重复时,每个旧文件同键行只抵消一次,同文件合法重复保留。
export function dedupeRotatedBatch(previous, current) {
  if (!previous.length || !current.length) return { events: current, duplicates: 0 };
  let pMin = Infinity;
  let pMax = -Infinity;
  let cMin = Infinity;
  let cMax = -Infinity;
  for (const e of previous) {
    pMin = Math.min(pMin, e.ts);
    pMax = Math.max(pMax, e.ts);
  }
  for (const e of current) {
    cMin = Math.min(cMin, e.ts);
    cMax = Math.max(cMax, e.ts);
  }
  const start = Math.max(pMin, cMin);
  const end = Math.min(pMax, cMax);
  if (start > end) return { events: current, duplicates: 0 };
  const counts = new Map();
  for (const e of previous) {
    if (e.line && e.ts >= start && e.ts <= end) counts.set(e.line, (counts.get(e.line) ?? 0) + 1);
  }
  const events = [];
  let duplicates = 0;
  for (const e of current) {
    if (e.line && e.ts >= start && e.ts <= end) {
      const n = counts.get(e.line) ?? 0;
      if (n > 0) {
        counts.set(e.line, n - 1);
        duplicates += 1;
        continue;
      }
    }
    events.push(e);
  }
  return { events, duplicates };
}

// ── CLI 装配(查询只读库)────────────────────────────────────

function defaultDbPath() {
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "kilo", "kilo.db");
}

// 当前模型基准:显式 --current 优先;否则只读配置 agent[default_agent||code].model(冷启动默认)。
// 保留 @variant(配置 variant 独立字段也拼接),避免 --current/配置显式 variant 在归一化时被剥掉而使消歧分支不可达。
// default_agent 存在但该 agent 缺 model 时返回 null,不回退 code 模型;读不到配置/字段缺失返回 null 且给状态,不猜测当前模型。
export function normalizeCurrentModel(v) {
  const id = modelIdentity(v);
  if (!id) return null;
  return id.variant ? `${id.base}@${id.variant}` : id.base;
}
export function currentModelConfigInfo(raw) {
  const agentName = raw?.default_agent || "code";
  const agent = raw?.agent?.[agentName];
  if (!agent || typeof agent !== "object") return { model: null, status: "agent-missing" };
  if (typeof agent.model !== "string" || !agent.model.trim()) return { model: null, status: "agent-model-missing" };
  const variant = typeof agent.variant === "string" ? agent.variant.trim() : "";
  const combined = variant && !agent.model.includes("@") ? `${agent.model}@${variant}` : agent.model;
  const model = normalizeCurrentModel(combined);
  return { model, status: model ? "ok" : "model-invalid" };
}
export function currentModelFromConfig(raw) {
  return currentModelConfigInfo(raw).model;
}
function hasProviderBaseURL(raw) {
  const opts = raw?.provider?.openllamas?.options ?? raw?.provider?.hx?.options ?? {};
  return typeof opts.baseURL === "string" && opts.baseURL.trim().length > 0;
}
// 配置候选与 lib/hx-client.ts 的 loadCfg 同口径：KILO_CONFIG_DIR → 默认 CLI 配置目录，
// 各试 kilo.json / kilo.jsonc（容错 JSONC：注释/尾逗号/多 BOM）；跳过无可用 agent 模型或无
// provider baseURL 的桩（Desktop runtime 只含权限/MCP、空 agent:{} 或半写配置），首个可用配置
// 为准；全部不可用才回退 firstParsed 按缺失/不可读报状态。
export function resolveCurrentModel(explicit) {
  if (explicit != null) {
    const model = normalizeCurrentModel(explicit);
    return { model, source: "explicit", status: model ? "ok" : "explicit-empty" };
  }
  const defaultDir = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "kilo");
  const primaryDir = process.env.KILO_CONFIG_DIR || defaultDir;
  const dirs = path.resolve(primaryDir) === path.resolve(defaultDir) ? [primaryDir] : [primaryDir, defaultDir];
  let firstParsed = null;
  let readFailed = false;
  for (const dir of dirs) {
    for (const name of ["kilo.json", "kilo.jsonc"]) {
      let raw;
      try {
        raw = parseJsonTolerant(fs.readFileSync(path.join(dir, name), "utf8"));
      } catch (e) {
        if (e?.code !== "ENOENT") readFailed = true;
        continue;
      }
      if (!firstParsed) firstParsed = raw;
      const info = currentModelConfigInfo(raw);
      if (info.status === "ok" && hasProviderBaseURL(raw)) return { model: info.model, source: "config", status: info.status };
    }
  }
  if (firstParsed) {
    const info = currentModelConfigInfo(firstParsed);
    if (info.status === "ok") return { model: null, source: "config", status: "provider-missing" };
    return { model: info.model, source: "config", status: info.status };
  }
  return { model: null, source: "config", status: readFailed ? "config-unreadable" : "config-missing" };
}

async function main() {
  let days = 14;
  let dbPath = null;
  let eventsPath = null;
  let tauDays = 7;
  let minSteps = 30;
  let minVerdicts = 3;
  let sessionsLimit = 800;
  let currentModelArg = null;
  let jsonOut = false;
  let compactOut = false;
  let noCache = false;
  const argv = process.argv.slice(2);
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i++];
    const val = () => {
      const v = argv[i++];
      if (v === undefined || v.startsWith("--")) fail(`${arg} 缺少参数值`);
      return v;
    };
    if (arg === "--days") days = Number(val());
    else if (arg === "--db") dbPath = val();
    else if (arg === "--events") eventsPath = val();
    else if (arg === "--tau") tauDays = Number(val());
    else if (arg === "--min-steps") minSteps = Number(val());
    else if (arg === "--min-verdicts") minVerdicts = Number(val());
    else if (arg === "--sessions") sessionsLimit = Number(val());
    else if (arg === "--current") currentModelArg = val();
    else if (arg === "--json") jsonOut = true;
    else if (arg === "--compact") compactOut = true;
    else if (arg === "--no-cache") noCache = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(usage());
      return;
    } else fail(`未知参数:${arg}`);
  }
  if (![days, tauDays, minSteps, minVerdicts, sessionsLimit].every(Number.isFinite)) fail("数值参数非法(需为有限数字)");
  if (days <= 0 || days > 3650) fail("--days 必须在 (0, 3650]");
  if (tauDays <= 0) fail("--tau 必须 > 0");
  if (!Number.isInteger(minSteps) || minSteps < 1) fail("--min-steps 必须为 ≥1 的整数");
  if (!Number.isInteger(minVerdicts) || minVerdicts < 0) fail("--min-verdicts 必须为 ≥0 的整数");
  if (!Number.isInteger(sessionsLimit) || sessionsLimit < 1 || sessionsLimit > 100000) fail("--sessions 必须为 1..100000 的整数");
  // Node 版本守卫(置于参数解析后:--help/--days 校验错误在低版本也可用):低版本给可操作错误,
  // 而不是在 import("node:sqlite") 处崩栈。
  const [nvMaj, nvMin] = String(process.versions.node).split(".").map(Number);
  if (!Number.isFinite(nvMaj) || !Number.isFinite(nvMin) || nvMaj < 22 || (nvMaj === 22 && nvMin < 6)) {
    fail(`需要 Node ≥22.6(当前 ${process.versions.node},${process.execPath})。请用 Node ≥22.6 可执行文件直接运行本脚本。`);
  }
  dbPath = (dbPath || defaultDbPath()).replace(/^~(?=$|[\\/])/, os.homedir());
  eventsPath = (eventsPath || path.join(path.dirname(dbPath), "failover-events.jsonl")).replace(/^~(?=$|[\\/])/, os.homedir());

  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch (e) {
    fail(`无法加载 node:sqlite(需 Node ≥22.6):${e?.message ?? e}`);
  }
  if (!fs.existsSync(dbPath)) fail(`数据库不存在:${dbPath}`);

  const nowMs = Date.now();
  const cacheEnabled = !noCache && process.env.KILO_MODEL_SCORE_NO_CACHE !== "1";
  const cacheFile = process.env.KILO_MODEL_SCORE_CACHE_FILE || path.join(os.tmpdir(), "kilo-model-score-cache-v1.json");
  const cacheKey = cacheEnabled
    ? cacheFingerprintOf(
        { dbPath, eventsPath, days, tauDays, minSteps, minVerdicts, sessionsLimit, currentModelArg, noUdf: process.env.KILO_MODEL_SCORE_NO_UDF === "1" },
        resolveCurrentModel(currentModelArg),
      )
    : "";
  if (cacheEnabled) {
    const hit = readScoreCache(cacheFile, cacheKey, nowMs);
    if (hit) {
      console.log(compactOut ? hit.compactText : jsonOut ? hit.jsonText : hit.tableText);
      return;
    }
  }
  const sinceMs = nowMs - days * 86400000;
  const stepRows = [];
  const errorRows = [];
  const verdictRows = [];
  let sessionMeta = [];
  let sessionTypes = new Map();
  let resolvedTaskTypes = { types: sessionTypes, orphans: 0, cycles: 0, inherited: 0 };
  let taskTypeUnknownAgent = 0;
  let taskTypeFeatureCapped = false;
  let shellWriteMode = "unknown";
  let db;
  let sessionCount = 0;
  let sessionsCapped = false;
  let rowsCapped = false;
  let outputAnomalies = 0;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    // shell 写文件判定下推为 SQLite 纯函数:按命令位白名单解析,避免 grep/echo/建目录等文本误计 shellEdits。
    // DatabaseSync.function 自 Node 22.13/23.5 起提供;22.6-22.12 无此 API,降级为 JS 侧同口径聚合(不回退 LIKE)。
    // KILO_MODEL_SCORE_NO_UDF=1 仅用于在支持的 Node 上强制走降级路径做回归。
    const shellUdf = typeof db.function === "function" && process.env.KILO_MODEL_SCORE_NO_UDF !== "1";
    shellWriteMode = shellUdf ? "sqlite-udf" : "js-fallback";
    if (shellUdf) db.function("shell_write", (command) => (isShellWriteCommand(command) ? 1 : 0));
    const shellWriteSql = shellUdf
      ? "shell_write(COALESCE(json_extract(p.data,'$.state.input.command'),''))=1"
      : "0";
    // LIMIT+1 探测:恰等于上限不算截断(消除 sessionsCapped 恰等误报),多取一行仅用于判定
    const sessRows = db
      .prepare("SELECT id, parent_id AS parentId, agent FROM session WHERE time_updated >= ? ORDER BY time_updated DESC LIMIT ?")
      .all(sinceMs, sessionsLimit + 1);
    sessionsCapped = sessRows.length > sessionsLimit;
    const rawSessions = sessRows.slice(0, sessionsLimit);
    const sessions = rawSessions.map((r) => r.id);
    sessionCount = sessions.length;
    if (!sessions.length) fail(`窗口内无活跃会话(days=${days})——扩大 --days`);
    // 分批 IN,避免参数上限;会话预筛选与 kilo-metrics 同策略(吃索引、不 SCAN 大表)
    const chunk = (arr, n) => {
      const out = [];
      for (let k = 0; k < arr.length; k += n) out.push(arr.slice(k, k + n));
      return out;
    };
    // 任务类型信号:仅用工具名/part 类型/mime 元数据聚合(不输出/不落盘正文,json_valid 仅防坏 JSON);
    // 特征按会话全量 part 聚合(不按 time_created 截断),避免跨窗活跃会话的早期编辑被漏计而误归调研/其他。
    // SQLite json_extract 仍需读取 data 列解析 JSON,但该查询只返回计数列且每个会话一行。
    const featureSessions = sessions.slice(0, TASK_FEATURE_CAP);
    taskTypeFeatureCapped = sessions.length > TASK_FEATURE_CAP;
    const featureBySession = new Map();
    for (const ids of chunk(featureSessions, 400)) {
      const ph = ids.map(() => "?").join(",");
      const feats = db
        .prepare(
          `SELECT p.session_id AS sid,
                  SUM(CASE WHEN json_extract(p.data,'$.type')='tool' AND lower(COALESCE(json_extract(p.data,'$.tool'),'')) IN ('edit','write','apply_patch','multiedit','multi_edit','patch','str_replace_editor','create_file') THEN 1 ELSE 0 END) AS edits,
                  SUM(CASE WHEN json_extract(p.data,'$.type')='patch' THEN 1 ELSE 0 END) AS patches,
                  SUM(CASE WHEN json_extract(p.data,'$.type')='tool'
                            AND lower(COALESCE(json_extract(p.data,'$.tool'),'')) IN ('bash','shell')
                            AND json_extract(p.data,'$.state.status')='completed'
                            AND ${shellWriteSql}
                            THEN 1 ELSE 0 END) AS shellEdits,
                  SUM(CASE WHEN json_extract(p.data,'$.type')='file' AND lower(COALESCE(json_extract(p.data,'$.mime'),'')) LIKE 'image/%' THEN 1 ELSE 0 END) AS images,
                  SUM(CASE WHEN json_extract(p.data,'$.type')='tool' AND (lower(COALESCE(json_extract(p.data,'$.tool'),'')) LIKE '%playwright%' OR lower(COALESCE(json_extract(p.data,'$.tool'),'')) LIKE '%browser%') THEN 1 ELSE 0 END) AS browser,
                  SUM(CASE WHEN json_extract(p.data,'$.type')='tool' AND json_extract(p.data,'$.tool') IN ('dual_review','moa') THEN 1 ELSE 0 END) AS reviews,
                  SUM(CASE WHEN json_extract(p.data,'$.type')='tool' AND json_extract(p.data,'$.tool') IN ('read','grep','glob','webfetch','websearch') THEN 1 ELSE 0 END) AS reads,
                  SUM(CASE WHEN json_extract(p.data,'$.type')='step-finish' THEN 1 ELSE 0 END) AS steps
           FROM part p
           WHERE p.session_id IN (${ph}) AND json_valid(p.data)
           GROUP BY p.session_id`,
        )
        .all(...ids);
      for (const r of feats) featureBySession.set(String(r.sid), r);
    }
    if (!shellUdf) {
      // Node 22.6-22.12 无 DatabaseSync.function:同口径命令位判定改在 JS 侧按会话聚合,SQL 侧 shellEdits 恒 0
      for (const ids of chunk(featureSessions, 400)) {
        const ph = ids.map(() => "?").join(",");
        const cmds = db
          .prepare(
            `SELECT p.session_id AS sid, json_extract(p.data,'$.state.input.command') AS cmd
             FROM part p
             WHERE p.session_id IN (${ph}) AND json_valid(p.data)
               AND json_extract(p.data,'$.type')='tool'
               AND lower(COALESCE(json_extract(p.data,'$.tool'),'')) IN ('bash','shell')
               AND json_extract(p.data,'$.state.status')='completed'`,
          )
          .all(...ids);
        for (const r of cmds) {
          if (!isShellWriteCommand(r.cmd)) continue;
          const sid = String(r.sid);
          const f = featureBySession.get(sid) ?? { sid };
          f.shellEdits = (Number(f.shellEdits) || 0) + 1;
          featureBySession.set(sid, f);
        }
      }
    }
    // 特征会话超上限时,未取到特征的溢出会话不进入分桶(避免无特征被误归「其他」污染统计),truncated 已置真且 picks=null
    sessionMeta = rawSessions.slice(0, featureSessions.length).map((r) => ({
      id: r.id,
      parentId: r.parentId ?? null,
      agent: r.agent ?? null,
      ...(featureBySession.get(String(r.id)) ?? {}),
    }));
    resolvedTaskTypes = resolveSessionTaskTypes(sessionMeta);
    sessionTypes = resolvedTaskTypes.types;
    taskTypeUnknownAgent = sessionMeta.filter((s) => !String(s.agent ?? "").trim()).length;
    const totalRowCount = () => stepRows.length + errorRows.length + verdictRows.length;
    sessionLoop: for (const ids of chunk(sessions, 400)) {
      if (!ids.length) continue; // 空块防护（正常 chunk 不产生空块；防御性保留）
      // 每个查询都限制为 remaining+1:即使首个 400 会话块也不能突破总行数硬上限。
      // 不在 chunk 首直接判截断:恰好等于上限且后续无数据时不应误报 rowsCapped。
      // steps/errors 用 IN (SELECT value FROM json_each(?)) 替代 400 个位置参数 IN (?,?,...)：
      // 实测后者使 SQLite 放弃会话索引全扫 part（6.3GB 库秒级~十秒级），json_each 驱动走
      // part_session_step_finish_idx / message_session_time_created_id_idx（约 1s/0.5s），
      // 结果集、per-chunk ORDER BY/LIMIT 与截断语义完全不变。
      const ph = ids.map(() => "?").join(",");
      const steps = db
        .prepare(
          `SELECT p.time_created AS ts,
                  p.session_id AS sid,
                  json_extract(p.data,'$.tokens.input') AS input,
                  json_extract(p.data,'$.tokens.cache.read') AS cacheRead,
                  json_extract(p.data,'$.time.elapsed') AS elapsed,
                  json_extract(m.data,'$.modelID') AS model,
                  json_extract(m.data,'$.agent') AS agent
           FROM part p LEFT JOIN message m ON m.id = p.message_id
           WHERE p.session_id IN (SELECT value FROM json_each(?)) AND json_valid(p.data)
              AND json_extract(p.data,'$.type')='step-finish' AND p.time_created >= ?
           ORDER BY p.time_created DESC LIMIT ?`,
        )
        .all(JSON.stringify(ids), sinceMs, Math.max(1, MAX_TOTAL_ROWS - totalRowCount() + 1));
      const cappedSteps = capRowsToBudget(steps, totalRowCount(), MAX_TOTAL_ROWS);
      for (const r of cappedSteps.rows) stepRows.push(r);
      if (cappedSteps.capped) {
        rowsCapped = true;
        break sessionLoop;
      }
      const errs = db
        .prepare(
          `SELECT time_created AS ts,
                  session_id AS sid,
                  json_extract(data,'$.modelID') AS model,
                  json_extract(data,'$.error.name') AS name
           FROM message WHERE session_id IN (SELECT value FROM json_each(?)) AND json_valid(data)
              AND json_extract(data,'$.error') IS NOT NULL AND time_created >= ?
           ORDER BY time_created DESC LIMIT ?`,
        )
        .all(JSON.stringify(ids), sinceMs, Math.max(1, MAX_TOTAL_ROWS - totalRowCount() + 1));
      const cappedErrors = capRowsToBudget(errs, totalRowCount(), MAX_TOTAL_ROWS);
      for (const r of cappedErrors.rows) errorRows.push(r);
      if (cappedErrors.capped) {
        rowsCapped = true;
        break sessionLoop;
      }
      const vds = db
        .prepare(
          `SELECT p.time_created AS ts,
                  p.session_id AS sid,
                  json_extract(m.data,'$.modelID') AS model,
                  json_extract(p.data,'$.state.output') AS output
           FROM part p LEFT JOIN message m ON m.id = p.message_id
           WHERE p.session_id IN (${ph}) AND json_valid(p.data)
             AND json_extract(p.data,'$.type')='tool'
              AND json_extract(p.data,'$.tool')='dual_review' AND p.time_created >= ?
           ORDER BY p.time_created DESC LIMIT ?`,
        )
        .all(...ids, sinceMs, Math.max(1, MAX_TOTAL_ROWS - totalRowCount() + 1));
      const cappedVerdicts = capRowsToBudget(vds, totalRowCount(), MAX_TOTAL_ROWS);
      for (const r of cappedVerdicts.rows) {
        let out = r.output;
        if (typeof out === "string") {
          try {
            const j = JSON.parse(out);
            if (j && typeof j === "object") out = j.output ?? out;
          } catch {
            /* 原文即字符串 */
          }
        }
        if (typeof out !== "string") outputAnomalies += 1; // schema 漂移:输出非字符串,计数留痕不静默丢弃
        verdictRows.push({ ts: r.ts, sid: r.sid, model: r.model, parsed: parseDualReviewOutput(typeof out === "string" ? out : "") });
      }
      if (cappedVerdicts.capped) {
        rowsCapped = true;
        break sessionLoop;
      }
    }
  } catch (e) {
    if (e instanceof CliError) throw e;
    fail(`查询失败:${e?.message ?? e}`);
  } finally {
    try {
      db?.close();
    } catch {
      /* 忽略 */
    }
  }

  let failEvents = [];
  let eventFiles = 0;
  let eventDuplicates = 0;
  let eventReadErrors = 0;
  let eventRowsCapped = false;
  const eventState = { badLines: 0, unclassified: 0 };
  let reviewSeatRecords = [];
  let reviewSeatDuplicates = 0;
  // 单代轮转可能仍含窗口较早事件;按 .3→.2→.1→主文件顺序读取,行内 ts 决定最终窗口。
  // 只对相邻文件的重叠时间窗去重(见 dedupeRotatedBatch),不跨全文件误删合法同内容事件。
  // 每个文件独立 try/catch:existsSync→readFileSync 的删除竞态或单文件损坏不应丢弃其他文件。
  const eventFilesToRead = [3, 2, 1].map((n) => `${eventsPath}.${n}`).concat(eventsPath);
  let previousBatch = [];
  let previousSeats = [];
  for (const file of eventFilesToRead) {
    const seatStart = Array.isArray(eventState.reviewSeat) ? eventState.reviewSeat.length : 0;
    try {
      if (!fs.existsSync(file)) continue;
      const text = fs.readFileSync(file, "utf8");
      eventFiles += 1;
      const batch = parseFailoverLines(text, sinceMs, eventState);
      // reviewSeat(hx-client 遥测)同样跨轮转去重:行结构与 failover 事件一致(ts+line),复用同一多重集去重
      const rawSeats = Array.isArray(eventState.reviewSeat) ? eventState.reviewSeat.slice(seatStart) : [];
      const mergedSeats = dedupeRotatedBatch(previousSeats, rawSeats);
      reviewSeatDuplicates += mergedSeats.duplicates;
      reviewSeatRecords.push(...mergedSeats.events);
      previousSeats = rawSeats;
      const merged = dedupeRotatedBatch(previousBatch, batch);
      eventDuplicates += merged.duplicates;
      for (const e of merged.events) {
        if (failEvents.length >= MAX_TOTAL_ROWS) {
          eventRowsCapped = true;
          break;
        }
        failEvents.push({ from: e.from, cls: e.cls, ts: e.ts, to: e.to ?? null });
      }
      previousBatch = batch;
    } catch (e) {
      // 解析中途异常:回滚该文件已累积的审查席记录,避免孤儿半文件行混入下一轮切片
      if (Array.isArray(eventState.reviewSeat) && eventState.reviewSeat.length > seatStart) eventState.reviewSeat.length = seatStart;
      eventReadErrors += 1;
      console.error(`${TAG}: 读 failover 事件失败(跳过该文件):${file}:${e?.message ?? e}`);
    }
  }

  const counters = { badTsRows: 0 };
  const byModel = aggregateModelStats(stepRows, errorRows, failEvents, verdictRows, { nowMs, tauDays, counters });
  const { models, picks, speedBaseline } = computeScores(byModel, { minSteps, minVerdicts });
  const currentInfo = resolveCurrentModel(currentModelArg);
  const currentModelRef = currentInfo.model;
  const currentModel = canonicalModelKey(currentModelRef);
  // failover 事件读失败/触顶同样属于数据截断：否则覆盖率已报 eventReadErrors/eventRowsCapped，
  // truncated 仍为 false 且 picks 照常给「可择优/switchAllowed」（2026-12-23 查漏）。
  const datasetTruncated = sessionsCapped || rowsCapped || taskTypeFeatureCapped || eventRowsCapped || eventReadErrors > 0;
  const taskTypes = summarizeTaskTypes({
    sessions: sessionMeta,
    sessionTypes,
    stepRows,
    errorRows,
    verdictRows,
    globalModels: models,
    nowMs,
    tauDays,
    minSteps,
    minVerdicts,
    currentModel: currentModelRef,
    truncated: datasetTruncated,
  });
  // 审查席(moa/dual_review 直连)失败单独汇总:不进执行稳定性,仅供审查席可用性观测与择优复核
  const reviewSeats = summarizeReviewSeats(reviewSeatRecords, { nowMs, tauDays }).map((r) => {
    // exact/base 双命中:先按原始名(含 @variant)查账本,再按剥离 variant 的 baseModel 查
    const exactSteps = byModel.get(r.model.toLowerCase())?.steps ?? 0;
    const baseSteps = byModel.get(r.baseModel)?.steps ?? 0;
    return {
      ...r,
      steps: Math.max(exactSteps, baseSteps),
      inLedger: exactSteps > 0 || baseSteps > 0,
    };
  });
  const reviewSeatsByBase = aggregateReviewSeatsByBase(reviewSeats);
  const eventsWithoutLedgerList = eventsWithoutLedger(failEvents, byModel);
  const failoverTakeovers = summarizeTakeovers(failEvents);

  const result = {
    schemaVersion: 1,
    generatedAt: new Date(nowMs).toISOString(),
    windowDays: days,
    tauDays,
    db: dbPath,
    events: eventsPath,
    coverage: {
      sessions: sessionCount,
      sessionsCapped,
      rowsCapped,
      outputAnomalies,
      badTsRows: counters.badTsRows,
      eventFiles,
      eventRows: failEvents.length,
      eventRowsCapped,
      eventDuplicates,
      eventBadLines: eventState.badLines,
      eventUnclassified: eventState.unclassified,
      eventReadErrors,
      reviewSeatEvents: reviewSeatRecords.length,
      reviewSeatDuplicates,
      reviewSeatDropped: eventState.reviewSeatDropped ?? 0,
      eventsWithoutModel: eventState.noModel ?? 0,
      eventsWithoutModelByAction: { ...(eventState.noModelActions ?? {}) },
      eventsWithoutLedger: eventsWithoutLedgerList,
      taskTypesTruncated: datasetTruncated,
      taskTypeFeatureCapped,
      taskTypeOrphans: resolvedTaskTypes.orphans,
      taskTypeCycles: resolvedTaskTypes.cycles,
      taskTypeInherited: resolvedTaskTypes.inherited,
      taskTypeUnknownAgent,
      shellWriteMode,
    },
    currentModel,
    currentModelRef,
    currentModelSource: currentInfo.source,
    currentModelStatus: currentInfo.status,
    models,
    picks,
    taskTypes,
    speedBaseline,
    failoverTakeovers,
    reviewSeats,
    reviewSeatsByBase,
    taskTypeNote:
      "taskTypes 按确定性元数据分桶(仅聚合工具名/part 类型/mime 计数,不输出/不落盘正文;SQLite json_extract 仍需解析 JSON data 列): 代码实现=有 edit/write/apply_patch/multiedit 等写工具、patch 或 bash/shell 内写文件命令(命令位白名单判定,只读 grep/echo 文本/建目录等不误计;混合任务优先代码,不被截图/浏览器自检抢类); 视觉/UI=无代码编辑且含图片/浏览器工具; 方案/规划=显式 plan agent; 审查/复核=verify/纯审查; 调研/分析=只读检索; 其他=无信号或未知。含 dual_review 的实现任务按主工作归代码,但审查席仍走硬约束面板,不由任务类型 picks 选择。explore/只读 general 等支撑子会话按同任务继承父类型,显式 plan/verify 或强异类信号(编辑/图片/纯审查)独立归类; 父出窗孤儿/环路按自身归类并计入 coverage.taskTypeOrphans/Cycles,继承次数计入 taskTypeInherited; agent 缺失不猜测 plan,计入 taskTypeUnknownAgent。类型内只用该类型会话的 step/error/verdict 行计算速度/质量,composite=(0.35*速度分+0.4*质量分)/0.75; 类型内 stability=null(不可用),failover 事件无会话归属不重复摊入各类型,仅以全局模型 selectable 作为门槛(globalSelectable/globalStability 留痕)。类型内仍需步数≥min-steps 且有效票≥min-verdicts; 「审查/复核」与「其他」picks=null 仅审计不参与执行路由且不得回落岗位 picks; 窗口会话/行数/特征会话(上限 4000;超顶溢出会话不进入分桶,避免污染「其他」)截断时 picks=null 且 pickStatus=数据截断。picks.keepCurrent 使用同类型综合分对比当前模型(--current 或配置 agent[default_agent||code].model; default_agent 存在但缺 model 时不回退 code; 配置 model 与独立 variant 字段合并并保留 @variant,顶层 currentModel 仍输出 base 兼容且另给 currentModelRef/currentModelSource/currentModelStatus,状态含 ok/agent-missing/agent-model-missing/model-invalid/provider-missing/explicit-empty/config-missing/config-unreadable; 两侧按 base+variant 精确归一化,provider 前缀/大小写容忍,当前无 variant 且账本只有 @variant 键时不误认 current,保守标 ambiguous): currentEvidence=present/missing/insufficient/ambiguous/no-baseline, keepCurrentReason 记录 no-current-baseline/current-is-best/current-within-noise/switch-candidate/current-missing-in-type/current-insufficient-evidence/current-ambiguous; 无当前基准时 pickStatus=无当前基准、keepCurrent=null、switchAllowed=false、trialSuggested=false; 当前无同口径数据或维度不足时保守 keepCurrent=true 并给 trialSuggested=true(仅人工/任务边界试用信号,不自动切), 多个账本键身份碰撞时标记 currentAmbiguous 不任意选; picks.switchAllowed 仅在 keepCurrent=false 时为 true,仅其他候选高于当前 >5 才 keepCurrent=false。类型内输出 badTsRows 留痕。是否切换还需任务边界且 prompt 缓存损失可接受,同一会话中途不切。任务类型切片样本更稀疏、多重比较未校正,仅作只读建议(首周期 advisory-only),不自动改配置或脚本/审查执行路径。",
    routeOrder:
      "硬约束/可用性 → 当前模型护栏 → taskTypes[任务类型].picks.best(仅可执行类型且 pickStatus=可择优且 keepCurrent=false、switchAllowed=true;无当前基准/数据截断终止) → 岗位 picks → 配置冷启动默认。任务类型为审查/复核、其他、数据截断或 picks=null 时终止动态路由(不回落岗位 picks),审查/复核沿用既有异源/作者自审硬约束与专席路由；任何建议不自动写 kilo.json 或改执行路径。",
    hardConstraints:
      "picks 仅覆盖执行/子任务/规划三类岗位。复核必须异源、审查/moa 席不得落主执行模型(R9k)、视觉席位须核应答——这些硬约束优先于本表,不得用 composite 覆盖。",
    note: "composite=0.35速度+0.25稳定+0.4质量;仅三维齐备(可择优)才给 composite 与择优资格,缺维标「质量/速度待观察」,composite=null(跨维度不可比)。稳定扣分权重:hard=10/askfail=6/integrity=4/retry=3/cancelled=2/cooldown=1,按 EWMA(tau)随事件年龄衰减,APIError 另计×4并按 EWMA(tau) 随事件年龄衰减,MessageAbortedError(用户主动停)不扣分仅留痕;分母 max(20,步数/2);stability.routeWeight(hard+cooldown,通道路由/冷却类)与 stability.modelWeight(askfail/integrity/retry/cancelled)按归因分列且 routeWeight+modelWeight=failWeight,默认稳定分仍取 failWeight+apiErrorWeight(分列仅供复核,不改择优)。速度 EWMA 分母仅含有效 elapsed 行(缺 elapsed 不再被算快);EWMA 高于 p50=中位快长尾慢;速度分以窗口内「步数达标且有 EWMA」的最快模型为 100 基线(该基线可能是质量缺失模型),故速度分随窗口成分漂移、跨窗口不可直接比较,输出 speedBaseline 与每模型 speed.baselineMs/baselineModel 供复核(speedBaseline 另含 eligibleModels/medianEwmaMs 作基线敏感性参考,不改变默认线性速度分);每模型步耗时采样上限 20000(环形)、三类行合计上限 200000(逐查询 LIMIT remaining+1,超限截断)。质量=EWMA裁决率(通过1/有条件0.55/不通过0),min-verdicts 只认 quality.effective(非降级有效票),total 含降级仅展示;effectiveBreakdown/degradedBreakdown 分列有效票与降级票的通过/有条件/不通过计数(满足 total=effective+degraded 且 effective=effectiveBreakdown 之和),rateEwma={weightSum,weightedValueSum} 使 rate=weightedValueSum/weightSum 可复核;quality.independent={effective,breakdown,rate,rateEwma} 只统计非降级且非作者自审的独立票,scores.qualityIndependent 同门槛但不入 composite/择优(默认口径不变),供跨模型比较复核;无裁决节的链路故障判定用结构锚点(`dual_review:` 行首注记中的两路/单路失败、无法裁决、席位失败、断路器跳过,或插件独有的 `X失败（已试 N 个模型）` 标记)归 unable(审查基础设施故障)而非 unparsed(格式漂移)——正文引用「边界失败/正向失败」等词不会误判;同源/降级复核与作者自审同样只认行首标注行(`> 降级复核：`/`> 同源复核：`、`> 会话执行模型同模（作者自审）`),正文提及不触发;unable(审查基础设施故障)、同源/降级复核(非独立异源票)与解析失败均只计数不进均值;裁决行剥离前导符号后识别、优先于正文注记;作者自审遵 dual-review 设计仅计数不降权(仍计入有效票)。模型键小写归一。归因偏差:承担主工作且是自动门禁审查对象的模型,首轮 cond/fail 偏高属正常;样本稀疏时排序无统计意义。picks.noise=true(分差≤5)表示统计不可区分,维持既有分工不切换;岗位择优要求该岗位步数≥min-steps;coverage.sessionsCapped/rowsCapped=true 表示窗口数据被上限截断,outputAnomalies=输出非字符串计数,badTsRows=坏时间戳行计数,quality.unparsed=解析失败/未知票计数;failover 按 .3→.1→主文件读取,仅相邻文件重叠时间窗做多重集去重,eventFiles/eventRows/eventDuplicates/eventBadLines/eventUnclassified/eventReadErrors 分别记录文件数/有效事件/跨文件重复/坏行/未识别且非白名单忽略的动作/读取失败,eventRowsCapped/reviewSeatDropped 表示事件行/审查席记录达到 200000 上限后的截断与丢弃计数;kind=hx-client 的 moa/dual_review 直连遥测(只有 model 无 from)不计入执行稳定性,单独汇总为 reviewSeats(按模型×动作×错误枚举,@variant 后缀单列,inLedger=false 表示该名字不在执行账本里,多为测试夹具污染)、reviewSeatsByBase(把同一 baseModel 的 variant 行合并聚合,避免同模型失败被拆散显得更健康);失败事件缺 from/model 时计入 coverage.eventsWithoutModel,不塞进 unknown 假模型,eventsWithoutModelByAction 按动作拆分该计数(诊断无归属失败来源);from 为空串时回退 o.model;coverage.eventsWithoutLedger 列出「出现在 failover 事件但账本零步数」的模型名(测试夹具/历史残留,不参与评分,列出以便发现污染);reviewSeats 与 failover 事件同样按相邻轮转文件重叠窗去重,coverage.reviewSeatDuplicates 记录其重复行数;failoverTakeovers 按 from→to 汇总带 to 的接管事件(如 channel_fallback;仅观测,失败仍按 from 归因),接管后的执行步已计入 to 账本;coverage.eventsWithoutLedger 对账本做 exact/base(@variant) 双命中匹配。新增字段均为 additive+nullable,schemaVersion 保持 1,严格消费者应忽略未知键并容忍 null。",
  };

  // 三种输出字符串一次构造（纯字符串拼装开销 <5ms），按 CLI 模式输出其一并写入缓存；
  // 同时传 --json --compact 时 compact 胜出（与历史分支顺序一致）。缓存不含 --json/--compact 开关，
  // 同一缓存条目可服务后续任意输出模式；jsonText 内 generatedAt 为该报告实际生成时刻。
  const compactTaskTypes = {};
  for (const type of TASK_TYPES) {
    const t = taskTypes[type] ?? {};
    const tp = t.picks;
    compactTaskTypes[type] = {
      pickStatus: t.pickStatus ?? null,
      sessions: t.sessions ?? 0,
      steps: t.steps ?? 0,
      best: tp?.best ?? null,
      spreadVsCurrent: tp?.spreadVsCurrent ?? null,
      noise: tp?.noise ?? null,
      currentEvidence: tp?.currentEvidence ?? null,
      keepCurrent: tp?.keepCurrent ?? null,
      keepCurrentReason: tp?.keepCurrentReason ?? null,
      switchAllowed: tp?.switchAllowed ?? false,
      trialSuggested: tp?.trialSuggested ?? false,
    };
  }
  const compactPicks = {};
  for (const [role, p] of Object.entries(picks ?? {})) {
    compactPicks[role] = {
      best: p.best,
      runnerUp: p.runnerUp ?? null,
      spread: p.spread ?? null,
      noise: p.noise === true,
    };
  }
  const compact = {
    schemaVersion: 1,
    windowDays: days,
    currentModel,
    currentModelRef,
    currentModelStatus: currentInfo.status,
    truncated: datasetTruncated,
    picks: compactPicks,
    taskTypes: compactTaskTypes,
  };
  const compactText = JSON.stringify(compact);
  const jsonText = JSON.stringify(result, null, 2);
  const fmtMs = (n) => (n == null ? "-" : `${Math.round(n)}ms`);
  const rows = models.map((m) => [
    m.model,
    String(m.steps),
    fmtMs(m.speed.ewmaMs),
    fmtMs(m.speed.p50Ms),
    fmtMs(m.speed.p90Ms),
    m.scores.speed ?? "-",
    m.scores.stability ?? "-",
    String(m.quality.total),
    m.scores.quality ?? "-",
    m.scores.composite ?? "-",
    m.status,
  ]);
  const header = ["model", "steps", "ewma", "p50", "p90", "speed", "stability", "verdicts", "quality", "composite", "status"];
  const widths = header.map((h, ci) => Math.max(h.length, ...rows.map((r) => String(r[ci]).length)));
  const line = (cells) => cells.map((c, ci) => String(c).padEnd(widths[ci])).join("  ");
  const seatLines = reviewSeats.length
    ? [
        "",
        "审查席失败(moa/dual_review 直连,不计入执行稳定性):",
        ...reviewSeats.map((s) => `  ${s.model}  ask_fail=${s.askFail} cooldown=${s.rateLimitCooldown} shrink=${s.bodyShrinkRetry} weight=${s.failWeight} inLedger=${s.inLedger} last=${s.lastTs ?? "-"} errors=${JSON.stringify(s.errors)}`),
      ]
    : [];
  const seatBaseLines = reviewSeatsByBase.length
    ? [`审查席失败(baseModel 合并,仅观测): ${reviewSeatsByBase.map((s) => `${s.baseModel}=${s.failWeight}${s.inLedger ? "" : "(未入账)"}`).join(", ")}`]
    : [];
  const phantomNote = eventsWithoutLedgerList.length
    ? ["", `未入账事件模型(疑似测试/历史残留,不参与评分): ${eventsWithoutLedgerList.map((x) => `${x.model}×${x.count}`).join(", ")}`]
    : [];
  const noModelActions = eventState.noModelActions ?? {};
  const noModelLine = (eventState.noModel ?? 0) > 0
    ? ["", `未归属模型事件(缺 from/model,不计入模型稳定性): ${eventState.noModel} (${Object.entries(noModelActions).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([a, c]) => `${a}×${c}`).join(", ")})`]
    : [];
  const baselineLine = speedBaseline
    ? `速度基线: ${speedBaseline.model} ewma=${fmtMs(speedBaseline.ewmaMs)} steps=${speedBaseline.steps} selectable=${speedBaseline.selectable} eligible=${speedBaseline.eligibleModels ?? "-"} medianEwma=${fmtMs(speedBaseline.medianEwmaMs)}`
    : "速度基线: -";
  const taskTypeLines = TASK_TYPES.map((type) => {
    const t = taskTypes[type];
    return `  ${type} [${t.pickStatus}] sessions=${t.sessions} steps=${t.steps} picks=${JSON.stringify(t.picks)}`;
  });
  const takeoverLine = failoverTakeovers.length ? ["", `failover 接管(from→to,仅观测): ${failoverTakeovers.map((t) => `${t.from}→${t.to}×${t.count}`).join(", ")}`] : [];
  const tableText = [
    `模型表现评定(最近 ${days} 天,tau=${tauDays}d)`,
    line(header),
    ...rows.map(line),
    "",
    baselineLine,
    `当前模型基准: ${currentModel ?? "-"}`,
    "择优:",
    JSON.stringify(picks),
    "任务类型择优(只读建议,首周期 advisory-only):",
    ...taskTypeLines,
    ...takeoverLine,
    ...seatLines,
    ...seatBaseLines,
    ...phantomNote,
    ...noModelLine,
  ].join("\n");
  console.log(compactOut ? compactText : jsonOut ? jsonText : tableText);
  if (cacheEnabled) writeScoreCache(cacheFile, { v: CACHE_VERSION, key: cacheKey, createdAt: nowMs, compactText, jsonText, tableText });
}

// 入口守卫:被 test-model-score import 时不得执行 main();仅直接 `node model-score.mjs` 时运行。
const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((e) => {
    if (!(e instanceof CliError)) console.error(`${TAG}: ${e?.stack ?? e}`);
    process.exitCode = 1;
  });
}
