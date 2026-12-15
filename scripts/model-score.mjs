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
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
    "  --json         输出单个 JSON 对象(供 agent 读取)",
    "  --help         显示本帮助",
  ].join("\n");
}

class CliError extends Error {}
function fail(msg) {
  console.error(`${TAG}: ${msg}`);
  throw new CliError(msg);
}

// ── 纯函数(供 test-model-score 直接断言)────────────────────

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
  if (/降级复核|同源复核/.test(text)) out.degraded = true;
  // 作者自审=席位落到会话执行模型:dual-review 既定设计为「仅提示、不降权」,这里只计数供观察
  if (/作者自审/.test(text)) out.authorSelf = true;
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
    // 无有效裁决行:强信号兜底——一路审查失败(任意位置)/裁决行明示无法裁决待定/无裁决节的开头注记
    if (/一路审查失败/.test(text) || (v && /无法裁决|待定/.test(line)) || (!v && /无法裁决/.test(text.slice(0, 400)))) verdict = "unable";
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
        errors: {},
        failWeight: 0,
        failCounts: {},
        apiErrorWeight: 0,
        verdicts: { pass: 0, cond: 0, fail: 0, unable: 0 },
        effectiveVerdicts: 0,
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
    g.failWeight += w * (FAIL_WEIGHTS[cls] ?? 0);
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
      continue;
    }
    const w = Math.pow(0.5, Math.max(0, (nowMs - tsMs) / 86400000) / tau);
    g.effectiveVerdicts += 1;
    g.wVerdictSum += w;
    g.wVerdictVal += w * VERDICT_VALUE[p.verdict];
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
      roles: [...g.byAgent.entries()].map(([agent, n]) => ({ agent, role: ROLE_OF_AGENT[agent] ?? agent, steps: n })),
      speed: { p50Ms: percentile(sorted, 0.5), p90Ms: percentile(sorted, 0.9), ewmaMs: ewmaElapsed },
      stability: { errors: g.errors, failCounts: g.failCounts, failWeight: g.failWeight, apiErrorWeight: g.apiErrorWeight, aborted: g.errors.MessageAbortedError ?? 0, apiErrors: g.errors.APIError ?? 0 },
      quality: { ...g.verdicts, total: totalVerdicts, effective: g.effectiveVerdicts, unable: g.verdicts.unable, rate: qualityRate, mustFixWeighted: g.mustFixWeighted, degraded: g.degradedVerdicts, authorSelf: g.authorSelfVerdicts, unparsed: g.unparsedVerdicts },
      cacheHitRate: prompt > 0 ? g.cacheRead / prompt : null,
    };
  });

  const eligibleSpeed = models.filter((m) => m.steps >= opts.minSteps && m.speed.ewmaMs != null);
  const bestEwma = eligibleSpeed.length ? Math.min(...eligibleSpeed.map((m) => m.speed.ewmaMs)) : null;

  for (const m of models) {
    const speedOk = m.steps >= opts.minSteps && m.speed.ewmaMs != null && bestEwma != null;
    m.scores = {};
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
  return { models, picks };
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
    const cls = classifyFailoverEvent(o.action, o.reason);
    if (!cls) {
      const action = String(o.action ?? "");
      if (!NON_FAILURE_EVENT_ACTIONS.has(action)) state.unclassified = (state.unclassified ?? 0) + 1;
      continue;
    }
    events.push({ from: o.from ?? o.model ?? "unknown", cls, ts, line: line.trim() });
  }
  return events;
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

async function main() {
  let days = 14;
  let dbPath = null;
  let eventsPath = null;
  let tauDays = 7;
  let minSteps = 30;
  let minVerdicts = 3;
  let sessionsLimit = 800;
  let jsonOut = false;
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
    else if (arg === "--json") jsonOut = true;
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
  const sinceMs = nowMs - days * 86400000;
  const stepRows = [];
  const errorRows = [];
  const verdictRows = [];
  let db;
  let sessionCount = 0;
  let sessionsCapped = false;
  let rowsCapped = false;
  let outputAnomalies = 0;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    // LIMIT+1 探测:恰等于上限不算截断(消除 sessionsCapped 恰等误报),多取一行仅用于判定
    const sessRows = db
      .prepare("SELECT id FROM session WHERE time_updated >= ? ORDER BY time_updated DESC LIMIT ?")
      .all(sinceMs, sessionsLimit + 1);
    sessionsCapped = sessRows.length > sessionsLimit;
    const sessions = sessRows.slice(0, sessionsLimit).map((r) => r.id);
    sessionCount = sessions.length;
    if (!sessions.length) fail(`窗口内无活跃会话(days=${days})——扩大 --days`);
    // 分批 IN,避免参数上限;会话预筛选与 kilo-metrics 同策略(吃索引、不 SCAN 大表)
    const chunk = (arr, n) => {
      const out = [];
      for (let k = 0; k < arr.length; k += n) out.push(arr.slice(k, k + n));
      return out;
    };
    const totalRowCount = () => stepRows.length + errorRows.length + verdictRows.length;
    sessionLoop: for (const ids of chunk(sessions, 400)) {
      // 每个查询都限制为 remaining+1:即使首个 400 会话块也不能突破总行数硬上限。
      // 不在 chunk 首直接判截断:恰好等于上限且后续无数据时不应误报 rowsCapped。
      const ph = ids.map(() => "?").join(",");
      const steps = db
        .prepare(
          `SELECT p.time_created AS ts,
                  json_extract(p.data,'$.tokens.input') AS input,
                  json_extract(p.data,'$.tokens.cache.read') AS cacheRead,
                  json_extract(p.data,'$.time.elapsed') AS elapsed,
                  json_extract(m.data,'$.modelID') AS model,
                  json_extract(m.data,'$.agent') AS agent
           FROM part p LEFT JOIN message m ON m.id = p.message_id
           WHERE p.session_id IN (${ph}) AND json_valid(p.data)
              AND json_extract(p.data,'$.type')='step-finish' AND p.time_created >= ?
           ORDER BY p.time_created DESC LIMIT ?`,
        )
        .all(...ids, sinceMs, Math.max(1, MAX_TOTAL_ROWS - totalRowCount() + 1));
      const cappedSteps = capRowsToBudget(steps, totalRowCount(), MAX_TOTAL_ROWS);
      for (const r of cappedSteps.rows) stepRows.push(r);
      if (cappedSteps.capped) {
        rowsCapped = true;
        break sessionLoop;
      }
      const errs = db
        .prepare(
          `SELECT time_created AS ts,
                  json_extract(data,'$.modelID') AS model,
                  json_extract(data,'$.error.name') AS name
           FROM message WHERE session_id IN (${ph}) AND json_valid(data)
              AND json_extract(data,'$.error') IS NOT NULL AND time_created >= ?
           ORDER BY time_created DESC LIMIT ?`,
        )
        .all(...ids, sinceMs, Math.max(1, MAX_TOTAL_ROWS - totalRowCount() + 1));
      const cappedErrors = capRowsToBudget(errs, totalRowCount(), MAX_TOTAL_ROWS);
      for (const r of cappedErrors.rows) errorRows.push(r);
      if (cappedErrors.capped) {
        rowsCapped = true;
        break sessionLoop;
      }
      const vds = db
        .prepare(
          `SELECT p.time_created AS ts,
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
        verdictRows.push({ ts: r.ts, model: r.model, parsed: parseDualReviewOutput(typeof out === "string" ? out : "") });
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
  const eventState = { badLines: 0, unclassified: 0 };
  // 单代轮转可能仍含窗口较早事件;按 .3→.2→.1→主文件顺序读取,行内 ts 决定最终窗口。
  // 只对相邻文件的重叠时间窗去重(见 dedupeRotatedBatch),不跨全文件误删合法同内容事件。
  // 每个文件独立 try/catch:existsSync→readFileSync 的删除竞态或单文件损坏不应丢弃其他文件。
  const eventFilesToRead = [3, 2, 1].map((n) => `${eventsPath}.${n}`).concat(eventsPath);
  let previousBatch = [];
  for (const file of eventFilesToRead) {
    try {
      if (!fs.existsSync(file)) continue;
      const text = fs.readFileSync(file, "utf8");
      eventFiles += 1;
      const batch = parseFailoverLines(text, sinceMs, eventState);
      const merged = dedupeRotatedBatch(previousBatch, batch);
      eventDuplicates += merged.duplicates;
      for (const e of merged.events) failEvents.push({ from: e.from, cls: e.cls, ts: e.ts });
      previousBatch = batch;
    } catch (e) {
      eventReadErrors += 1;
      console.error(`${TAG}: 读 failover 事件失败(跳过该文件):${file}:${e?.message ?? e}`);
    }
  }

  const counters = { badTsRows: 0 };
  const byModel = aggregateModelStats(stepRows, errorRows, failEvents, verdictRows, { nowMs, tauDays, counters });
  const { models, picks } = computeScores(byModel, { minSteps, minVerdicts });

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
      eventDuplicates,
      eventBadLines: eventState.badLines,
      eventUnclassified: eventState.unclassified,
      eventReadErrors,
    },
    models,
    picks,
    hardConstraints: "picks 仅覆盖执行/子任务/规划三类岗位。复核必须异源、审查/moa 席不得落主执行模型(R9k)、视觉席位须核应答——这些硬约束优先于本表,不得用 composite 覆盖。",
    note: "composite=0.35速度+0.25稳定+0.4质量;仅三维齐备(可择优)才给 composite 与择优资格,缺维标「质量/速度待观察」,composite=null(跨维度不可比)。稳定扣分权重:hard=10/askfail=6/integrity=4/retry=3/cancelled=2/cooldown=1,按 EWMA(tau)随事件年龄衰减,APIError 另计×4并按 EWMA(tau) 随事件年龄衰减,MessageAbortedError(用户主动停)不扣分仅留痕;分母 max(20,步数/2)。速度 EWMA 分母仅含有效 elapsed 行(缺 elapsed 不再被算快);EWMA 高于 p50=中位快长尾慢;每模型步耗时采样上限 20000(环形)、三类行合计上限 200000(逐查询 LIMIT remaining+1,超限截断)。质量=EWMA裁决率(通过1/有条件0.55/不通过0),min-verdicts 只认 quality.effective(非降级有效票),total 含降级仅展示;unable(审查基础设施故障)、同源/降级复核(非独立异源票)与解析失败均只计数不进均值;裁决行剥离前导符号后识别、优先于正文注记;作者自审遵 dual-review 设计仅计数不降权(仍计入有效票)。模型键小写归一。归因偏差:承担主工作且是自动门禁审查对象的模型,首轮 cond/fail 偏高属正常;样本稀疏时排序无统计意义。picks.noise=true(分差≤5)表示统计不可区分,维持既有分工不切换;岗位择优要求该岗位步数≥min-steps;coverage.sessionsCapped/rowsCapped=true 表示窗口数据被上限截断,outputAnomalies=输出非字符串计数,badTsRows=坏时间戳行计数,quality.unparsed=解析失败/未知票计数;failover 按 .3→.1→主文件读取,仅相邻文件重叠时间窗做多重集去重,eventFiles/eventRows/eventDuplicates/eventBadLines/eventUnclassified/eventReadErrors 分别记录文件数/有效事件/跨文件重复/坏行/未识别且非白名单忽略的动作/读取失败。",
  };

  if (jsonOut) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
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
  console.log([`模型表现评定(最近 ${days} 天,tau=${tauDays}d)`, line(header), ...rows.map(line), "", "择优:", JSON.stringify(picks)].join("\n"));
}

// 入口守卫:被 test-model-score import 时不得执行 main();仅直接 `node model-score.mjs` 时运行。
const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((e) => {
    if (!(e instanceof CliError)) console.error(`${TAG}: ${e?.stack ?? e}`);
    process.exitCode = 1;
  });
}
