#!/usr/bin/env node
// model-score 单测:纯函数(裁决解析/事件分类/EWMA 聚合/评分择优)+ CLI 烟测(临时 SQLite 夹具)。
// 与 run-all-tests 同要求 Node ≥22.6(node:sqlite)。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  parseDualReviewOutput,
  classifyFailoverEvent,
  parseFailoverLines,
  aggregateModelStats,
  computeScores,
  capRowsToBudget,
  dedupeRotatedBatch,
} from "./model-score.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const day = 86400000;

// ── 纯函数 ────────────────────────────────────────────────────
const condOut =
  "## 双向审查裁决（minimax-m4 正向 × glm-5.4 反向 → kimi-k3.1-pro 裁决）\n\n> 边界席缺席：边界失败（已试 2 个模型）：边界(qwen3.8-flash) 墙钟预算 120s 到期\n\n## 裁决\n有条件通过\n\n## 必须修复项\n1. 第一条\n2. 第二条\n\n## 建议改进项\n- 忽略";
const p1 = parseDualReviewOutput(condOut);
assert.equal(p1.verdict, "cond");
assert.equal(p1.mustFixCount, 2);
assert.equal(p1.seats.positive, "minimax-m4");
assert.equal(p1.seats.negative, "glm-5.4");
assert.equal(p1.seats.aggregator, "kimi-k3.1-pro");
assert.equal(p1.seats.boundary, "qwen3.8-flash");
assert.equal(p1.degraded, false);

const p2 = parseDualReviewOutput("## 双向审查裁决（minimax-m4 正向 × glm-5.4 反向 → kimi-k3.1-pro 裁决）\n## 裁决\n不通过（存在高危漏检；修复后复审）\n## 必须修复项\n- x");
assert.equal(p2.verdict, "fail");
assert.equal(p2.mustFixCount, 1);

const p3 = parseDualReviewOutput("## 裁决\n通过（无必须修复项）");
assert.equal(p3.verdict, "pass");

const p4 = parseDualReviewOutput("dual_review: 一路审查失败，无法裁决。幸存方原始结论：\n反向失败（已试 1 个模型）：HTTP 404 NO_ROUTE_CANDIDATE");
assert.equal(p4.verdict, "unable");

const p5 = parseDualReviewOutput("> 同源复核：正/反/裁决均为 glm-5.2\n## 裁决\n通过");
assert.equal(p5.verdict, "pass");
assert.equal(p5.degraded, true);

// 裁决行优先:识别「通过」即定案,正文注记「一路审查失败」不推翻(真实失败输出不含裁决节)
const p6 = parseDualReviewOutput("## 裁决\n通过\n\n> 注:反向一路审查失败,无法裁决,仅幸存方结论");
assert.equal(p6.verdict, "pass");
// 未知/漂移裁决文本 → unable(不再静默按有条件计分)
const p7 = parseDualReviewOutput("## 裁决\n待定/unknown-format");
assert.equal(p7.verdict, "unable");
// 必须修复项计数:支持「1、」顿号与「2.x」形态
const p8 = parseDualReviewOutput("## 裁决\n有条件通过\n## 必须修复项\n1、顿号条\n2.x 点号条\n3. 空格条");
assert.equal(p8.mustFixCount, 3);
// 历史注记「曾无法裁决已重审通过」不推翻原判(防误伤收窄)
const p9 = parseDualReviewOutput("## 裁决\n通过\n\n> 注: 反向曾无法裁决,已重审通过");
assert.equal(p9.verdict, "pass");
// 边界席内联头部「反向 × 模型 边界 →」:席位必须完整解析(dual-review.ts 标题构造的真实形态)
const p10 = parseDualReviewOutput("## 双向审查裁决（minimax-m4 正向 × glm-5.4 反向 × qwen3.8-flash 边界 → kimi-k3.1-pro 裁决）\n## 裁决\n通过");
assert.equal(p10.seats.positive, "minimax-m4");
assert.equal(p10.seats.negative, "glm-5.4");
assert.equal(p10.seats.boundary, "qwen3.8-flash");
assert.equal(p10.seats.aggregator, "kimi-k3.1-pro");
assert.equal(p10.verdict, "pass");
// 作者自审标注:仅捕获计数,不触发 degraded
const p11 = parseDualReviewOutput("> 会话执行模型同模（作者自审）：正向 deepseek-x（与本次会话当前执行模型同模）\n## 裁决\n通过");
assert.equal(p11.authorSelf, true);
assert.equal(p11.degraded, false);
// 加粗裁决行:`**通过**` 剥离前导符号后应判 pass,不丢样本
const p12 = parseDualReviewOutput("## 裁决\n**通过**");
assert.equal(p12.verdict, "pass");
// mustFixCount 不误计正文数字:「2024 年」不是列表条目
const p13 = parseDualReviewOutput("## 裁决\n有条件通过\n## 必须修复项\n- 第一条\n2024 年正文不是条目");
assert.equal(p13.mustFixCount, 1);

assert.equal(parseDualReviewOutput(""), null);
assert.equal(parseDualReviewOutput(null), null);

assert.equal(classifyFailoverEvent("fallback"), "hard");
assert.equal(classifyFailoverEvent("channel_fallback"), "hard");
assert.equal(classifyFailoverEvent("exhausted"), "hard");
assert.equal(classifyFailoverEvent("reasoning_gate_retry", "raw_break"), "integrity");
assert.equal(classifyFailoverEvent("reasoning_gate_retry", "raw_hold_break"), "integrity");
assert.equal(classifyFailoverEvent("reasoning_gate_retry", "hold_release"), "retry");
assert.equal(classifyFailoverEvent("sse_error_frame"), "integrity");
assert.equal(classifyFailoverEvent("sse_guard_line_limit"), "integrity");
assert.equal(classifyFailoverEvent("stream_break_rewrap"), "integrity");
assert.equal(classifyFailoverEvent("reasoning_gate_toolhold_reject", "hold_break"), "integrity");
assert.equal(classifyFailoverEvent("gate_release", "reasoning_released"), null);
assert.equal(classifyFailoverEvent("notice_dedup"), null);
assert.equal(classifyFailoverEvent("ask_fail"), "askfail");
assert.equal(classifyFailoverEvent("skip_cooldown"), "cooldown");

const evText = [
  JSON.stringify({ ts: new Date(NOW - day).toISOString(), action: "fallback", from: "slow-b", reason: "timeout" }),
  JSON.stringify({ ts: new Date(NOW - 365 * day).toISOString(), action: "fallback", from: "ancient" }),
  JSON.stringify({ ts: new Date(NOW).toISOString(), action: "gate_release", from: "x" }),
  JSON.stringify({ ts: new Date(NOW).toISOString(), action: "future_new_action", from: "x" }),
  "{broken json",
  JSON.stringify({ ts: new Date(NOW - 2 * day).toISOString(), action: "reasoning_gate_retry", from: "slow-b", reason: "truncated_tool_args" }),
].join("\n");
const evState = { badLines: 0, unclassified: 0 };
const evs = parseFailoverLines(evText, NOW - 30 * day, evState);
assert.equal(evs.length, 2);
assert.deepEqual(evs.map((e) => e.cls).sort(), ["hard", "integrity"]);
assert.equal(evState.badLines, 1);
assert.equal(evState.unclassified, 1, "provider 新动作未登记时须留痕,不得静默忽略");
// 轮转重叠段跨文件多重集去重:重复只抵消一次,同文件合法同内容事件保留;不重叠不误删。
const dupLine = JSON.stringify({ ts: new Date(NOW - day).toISOString(), action: "fallback", from: "dup-model" });
const rotationState = { badLines: 0 };
const rotated = parseFailoverLines(`${dupLine}\n{broken\nnull\n${JSON.stringify({ ts: "bad-ts", action: "fallback" })}`, NOW - 30 * day, rotationState);
const primary = parseFailoverLines(`${dupLine}\n${dupLine}`, NOW - 30 * day, rotationState);
assert.equal(rotated.length, 1);
assert.equal(primary.length, 2, "同文件两条合法事件必须先保留");
const mergedRotation = dedupeRotatedBatch(rotated, primary);
assert.equal(mergedRotation.events.length, 1, "旧文件 1 条重复只抵消新文件 1 条");
assert.equal(mergedRotation.duplicates, 1);
assert.equal(rotationState.badLines, 3);
const noOverlap = dedupeRotatedBatch(
  [{ ts: NOW - 10 * day, line: "same" }],
  [{ ts: NOW - day, line: "same" }],
);
assert.equal(noOverlap.events.length, 1, "时间不重叠时同文本事件不得去重");
assert.equal(noOverlap.duplicates, 0);

// 行数硬上限:remaining+1 探测;恰好装满且无后续行不属截断,后续 1 行即截断。
assert.deepEqual(capRowsToBudget([1, 2], 1, 3), { rows: [1, 2], capped: false });
assert.deepEqual(capRowsToBudget([], 3, 3), { rows: [], capped: false });
assert.deepEqual(capRowsToBudget([1, 2, 3], 1, 3), { rows: [1, 2], capped: true });
assert.deepEqual(capRowsToBudget([1], 3, 3), { rows: [], capped: true });

// ── 聚合 + 评分 ──────────────────────────────────────────────
function stepRows(model, agent, n, elapsedMs, ageDays = 0) {
  return Array.from({ length: n }, (_, k) => ({
    ts: NOW - ageDays * day - k * 1000,
    input: 1000,
    cacheRead: 8000,
    elapsed: elapsedMs + (k % 5) * 10,
    model,
    agent,
  }));
}
const vd = (model, text, ageDays = 0) => ({ ts: NOW - ageDays * day, model, parsed: parseDualReviewOutput(text) });

const byModel = aggregateModelStats(
  [
    ...stepRows("fast-a", "code", 100, 1200),
    ...stepRows("slow-b", "code", 60, 6000),
    ...stepRows("new-m", "code", 5, 1300),
    ...stepRows("no-verdict", "general", 50, 2000),
    ...stepRows("deg", "code", 50, 1500),
  ],
  [
    { model: "slow-b", name: "MessageAbortedError", ts: NOW },
    { model: "slow-b", name: "MessageAbortedError", ts: NOW },
  ],
  [
    { from: "slow-b", cls: "hard", ts: NOW - day },
    { from: "slow-b", cls: "integrity", ts: NOW - 2 * day },
  ],
  [
    vd("fast-a", "## 裁决\n通过"),
    vd("fast-a", "## 裁决\n通过"),
    vd("fast-a", "## 裁决\n通过"),
    vd("slow-b", "## 裁决\n不通过\n\n## 必须修复项\n1. x\n2. y"),
    vd("slow-b", "## 裁决\n不通过"),
    vd("slow-b", "## 裁决\n不通过"),
    vd("deg", "> 同源复核：正/反/裁决均为 glm-5.2\n## 裁决\n通过"),
    vd("deg", "> 同源复核：正/反/裁决均为 glm-5.2\n## 裁决\n通过"),
    vd("deg", "> 同源复核：正/反/裁决均为 glm-5.2\n## 裁决\n通过"),
    vd("deg", "> 会话执行模型同模（作者自审）：正向 deg\n## 裁决\n通过"),
    vd("deg", "dual_review: 一路审查失败，无法裁决。幸存方原始结论：反向失败（已试 1 个模型）"),
  ],
  { nowMs: NOW, tauDays: 7 },
);
const { models, picks } = computeScores(byModel, { minSteps: 30, minVerdicts: 3 });
const m = Object.fromEntries(models.map((x) => [x.model, x]));

assert.equal(m["fast-a"].status, "可择优");
assert.equal(m["new-m"].status, "样本不足");
assert.equal(m["no-verdict"].status, "质量待观察");
assert.equal(m["fast-a"].scores.speed, 100);
assert.ok(m["fast-a"].scores.composite > m["slow-b"].scores.composite);
assert.equal(m["fast-a"].scores.quality, 100);
assert.equal(m["slow-b"].scores.quality, 0);
assert.equal(m["no-verdict"].scores.quality, null);
assert.ok(m["new-m"].scores.composite === null, "样本不足模型 composite 应为 null");
assert.ok(m["slow-b"].stability.failWeight >= 12 && m["slow-b"].stability.failWeight < 14, "failWeight 应随事件年龄 EWMA 衰减");
// abort(用户主动停)不扣稳定分:slow-b 仅按 failWeight(EWMA 衰减后 10*0.5^(1/7)+4*0.5^(2/7)≈12.34)计
assert.equal(m["slow-b"].stability.aborted, 2);
assert.ok(m["slow-b"].stability.failWeight >= 12 && m["slow-b"].stability.failWeight < 14, "failWeight 应随事件年龄 EWMA 衰减");
assert.equal(m["slow-b"].scores.stability, 59);
// 同源/降级复核不进质量均值与有效样本门槛:deg 共 5 条=3 degraded pass + 1 authorSelf pass + 1 unable。
// raw total=4 仅展示;effective=1(authorSelf 按上游设计仍有效),rate=1 但不足 minVerdicts=3 → quality=null。
// 旧口径会被 raw total=4 虚增门槛而错误给出 quality=100/composite。
assert.equal(m["deg"].quality.authorSelf, 1);
assert.equal(m["deg"].quality.degraded, 3);
assert.equal(m["deg"].quality.total, 4);
assert.equal(m["deg"].quality.effective, 1);
assert.equal(m["deg"].quality.rate, 1);
assert.equal(m["deg"].scores.quality, null);
assert.equal(m["deg"].scores.composite, null);
assert.equal(m["deg"].status, "质量待观察");
// unable 不进质量均值:只计数不稀释,total 也不含 unable
assert.equal(m["deg"].quality.unable, 1);
assert.equal(m["deg"].quality.total, 4);
// 择优噪声带:best 与 runnerUp 分差 >5 → noise=false
assert.equal(picks["执行"].best, "fast-a");
assert.equal(picks["执行"].noise, false);
assert.ok(!JSON.stringify(picks).includes("new-m"), "样本不足模型不得进入择优");
assert.ok(m["fast-a"].roles.some((r) => r.role === "执行"));
// 坏行防护:ts 非数值的 step/verdict/failEvent 行整行跳过并计数,不建模型条目、不污染 EWMA
const guardCounters = { badTsRows: 0 };
const guardBy = aggregateModelStats(
  [{ model: "bad-ts", ts: null, elapsed: 100, input: 0, cacheRead: 0, agent: "code" }],
  [{ model: "bad-ts", name: "APIError", ts: null }],
  [{ from: "bad-ts", cls: "hard", ts: undefined }],
  [{ ts: undefined, model: "bad-ts", parsed: parseDualReviewOutput("## 裁决\n通过") }],
  { nowMs: NOW, tauDays: 7, counters: guardCounters },
);
assert.equal(guardBy.size, 0, "ts 非数值的坏行应整行跳过");
assert.equal(guardCounters.badTsRows, 4, "step/error/failEvent/verdict 四处坏 ts 都应留痕计数");

// APIError 与 failWeight 同口径 EWMA 衰减:近端 4 分,14 天前(2 个半衰期)仅 1 分,合计 5。
// 步数 40 → 分母 max(20, 20)=20 → stability=round(100*(1-5/20))=75(旧未衰减口径为 60)。
// 坏 ts 的 APIError 整行跳过:raw apiErrors 只计有效 2 条,badTsRows=1。
const apiCounters = { badTsRows: 0 };
const apiBy = aggregateModelStats(
  stepRows("api-a", "code", 40, 1000),
  [
    { model: "api-a", name: "APIError", ts: NOW },
    { model: "api-a", name: "APIError", ts: NOW - 14 * day },
    { model: "api-a", name: "APIError", ts: null },
  ],
  [],
  [],
  { nowMs: NOW, tauDays: 7, counters: apiCounters },
);
const apiScore = computeScores(apiBy, { minSteps: 30, minVerdicts: 3 }).models[0];
assert.equal(apiScore.stability.apiErrors, 2);
assert.ok(apiScore.stability.apiErrorWeight > 4.99 && apiScore.stability.apiErrorWeight < 5.01, `APIError 应按年龄衰减,实测 ${apiScore.stability.apiErrorWeight}`);
assert.equal(apiScore.scores.stability, 75);
assert.equal(apiCounters.badTsRows, 1);

// 速度分母修复:mix-c 一半行缺 elapsed,EWMA 应≈有效行的 2000ms,而非被 null 稀释成≈1000
const mixRows = stepRows("mix-c", "code", 40, 2000).map((r, k) => (k % 2 ? { ...r, elapsed: null } : r));
// no-speed:全部行缺 elapsed 但裁决足够 → speed=null、composite=null,不得进择优
const noSpeedRows = stepRows("no-speed", "code", 40, 2000).map((r) => ({ ...r, elapsed: null }));
const byModel2 = aggregateModelStats(
  [...mixRows, ...noSpeedRows],
  [],
  [],
  [vd("no-speed", "## 裁决\n通过"), vd("no-speed", "## 裁决\n通过"), vd("no-speed", "## 裁决\n通过")],
  { nowMs: NOW, tauDays: 7 },
);
const scored2 = computeScores(byModel2, { minSteps: 30, minVerdicts: 3 });
const m2 = Object.fromEntries(scored2.models.map((x) => [x.model, x]));
assert.ok(m2["mix-c"].speed.ewmaMs > 1900 && m2["mix-c"].speed.ewmaMs < 2110, `缺 elapsed 不应加速(旧口径会稀释成≈1010),实测 ${m2["mix-c"].speed.ewmaMs}`);
assert.equal(m2["no-speed"].scores.speed, null);
assert.equal(m2["no-speed"].scores.composite, null);
assert.equal(m2["no-speed"].selectable, false, "速度缺失模型不得标可择优");
assert.equal(m2["no-speed"].status, "速度待观察");
assert.ok(!JSON.stringify(scored2.picks).includes("no-speed"), "composite=null 不得进入 picks");

// 异常裁决输入:constructor/toString 等原型键不得产生 NaN,未知串不得按 0.5 计分。
const unknownBy = aggregateModelStats(
  stepRows("unknown-v", "code", 40, 1000),
  [],
  [],
  [
    { ts: NOW, model: "unknown-v", parsed: { verdict: "constructor", mustFixCount: 0 } },
    { ts: NOW, model: "unknown-v", parsed: { verdict: "unknown-format", mustFixCount: 0 } },
    { ts: NOW, model: "unknown-v", parsed: { verdict: "pass", mustFixCount: "constructor" } },
  ],
  { nowMs: NOW, tauDays: 7 },
);
const unknownScore = computeScores(unknownBy, { minSteps: 30, minVerdicts: 3 }).models[0];
assert.equal(unknownScore.quality.total, 1);
assert.equal(unknownScore.quality.effective, 1);
assert.equal(unknownScore.quality.unparsed, 2);
assert.equal(unknownScore.quality.rate, 1);
assert.equal(unknownScore.quality.mustFixWeighted, 0);
assert.equal(unknownScore.scores.quality, null, "有效票不足时不得出质量分");
assert.ok(Number.isFinite(unknownScore.speed.ewmaMs));

// 岗位门槛:总步数 41 够 minSteps=30,但执行岗只有 1 步 → 只能进子任务池,不得进执行池。
const roleMixBy = aggregateModelStats(
  [
    ...stepRows("role-mix", "general", 40, 1000),
    { ts: NOW, model: "role-mix", elapsed: 1000, input: 0, cacheRead: 0, agent: "code" },
  ],
  [],
  [],
  [vd("role-mix", "## 裁决\n通过"), vd("role-mix", "## 裁决\n通过"), vd("role-mix", "## 裁决\n通过")],
  { nowMs: NOW, tauDays: 7 },
);
const roleScored = computeScores(roleMixBy, { minSteps: 30, minVerdicts: 3 });
const roleMix = roleScored.models[0];
assert.equal(roleMix.selectable, true);
assert.equal(roleScored.picks["子任务"].best, "role-mix");
assert.equal(roleScored.picks["执行"], undefined, "岗位自身步数不足不得进入该岗位择优池");
console.log("[test-model-score] pure-fn + scoring passed");

// ── CLI 烟测(临时夹具库)────────────────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-model-score-"));
try {
  const dbPath = path.join(tmp, "kilo.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE session(id TEXT PRIMARY KEY, time_updated INTEGER);
           CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
           CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);`);
  const now = Date.now();
  db.prepare("INSERT INTO session VALUES (?,?)").run("s1", now);
  db.prepare("INSERT INTO session VALUES (?,?)").run("s2", now - 1000); // 第二会话(无 parts):测 sessionsCapped 精度
  const insMsg = db.prepare("INSERT INTO message VALUES (?,?,?,?)");
  const insPart = db.prepare("INSERT INTO part VALUES (?,?,?,?,?)");
  let n = 0;
  const addModel = (model, agent, steps, elapsed) => {
    insMsg.run(`m-${model}`, "s1", now, JSON.stringify({ modelID: model, agent }));
    for (let k = 0; k < steps; k++) {
      n++;
      insPart.run(`p-${n}`, `m-${model}`, "s1", now - k * 100, JSON.stringify({ type: "step-finish", tokens: { input: 900, cache: { read: 7000 } }, time: { elapsed } }));
    }
    return `m-${model}`;
  };
  const msgFast = addModel("fast-a", "code", 40, 1100);
  const msgSlow = addModel("slow-b", "code", 40, 5200);
  const verdictText = "## 双向审查裁决（minimax-m4 正向 × glm-5.4 反向 → kimi-k3.1-pro 裁决）\n## 裁决\n通过";
  for (let k = 0; k < 3; k++) {
    n++;
    insPart.run(`p-${n}`, msgFast, "s1", now - k * 60000, JSON.stringify({ type: "tool", tool: "dual_review", state: { status: "completed", output: verdictText } }));
    n++;
    insPart.run(`p-${n}`, msgSlow, "s1", now - k * 60000 - 100, JSON.stringify({ type: "tool", tool: "dual_review", state: { status: "completed", output: "## 裁决\n不通过" } }));
  }
  n++;
  insPart.run(`p-${n}`, msgFast, "s1", now, JSON.stringify({ type: "text", text: "非 tool 噪声行" }));
  n++;
  // 非字符串 output(schema 漂移)→ coverage.outputAnomalies 计数,不进质量均值
  insPart.run(`p-${n}`, msgFast, "s1", now, JSON.stringify({ type: "tool", tool: "dual_review", state: { status: "completed", output: 42 } }));
  db.close();

  const evPath = path.join(tmp, "failover-events.jsonl");
  const slowEvent = JSON.stringify({ ts: new Date(now).toISOString(), action: "fallback", from: "slow-b" });
  fs.writeFileSync(evPath, [slowEvent, JSON.stringify({ ts: new Date(now).toISOString(), action: "gate_release", from: "fast-a" }), JSON.stringify({ ts: new Date(now).toISOString(), action: "future_new_action", from: "fast-a" })].join("\n"));
  // 轮转副本含同一事件与坏行:跨文件去重且坏行留痕,不重复扣 slow-b 稳定分。
  fs.writeFileSync(`${evPath}.1`, `${slowEvent}\n{broken`);

  const run = spawnSync(process.execPath, [path.join(HERE, "model-score.mjs"), "--db", dbPath, "--events", evPath, "--days", "2", "--json"], { encoding: "utf8" });
  assert.equal(run.status, 0, `CLI 退出码异常: ${run.stderr}`);
  const j = JSON.parse(run.stdout);
  assert.ok(j.models.length >= 2);
  assert.equal(j.picks["执行"].best, "fast-a");
  assert.equal(j.schemaVersion, 1, "JSON 输出须带 schemaVersion");
  assert.equal(j.coverage.sessionsCapped, false, "夹具 2 个会话、上限 800 不应触发截断标记");
  assert.equal(j.coverage.sessions, 2);
  assert.equal(j.coverage.outputAnomalies, 1, "非字符串 dual_review 输出应计数留痕");
  assert.equal(j.coverage.eventFiles, 2);
  assert.equal(j.coverage.eventRows, 1);
  assert.equal(j.coverage.eventDuplicates, 1);
  assert.equal(j.coverage.eventBadLines, 1);
  assert.equal(j.coverage.eventUnclassified, 1);
  assert.equal(j.coverage.eventReadErrors, 0);
  const jm = Object.fromEntries(j.models.map((x) => [x.model, x]));
  assert.equal(jm["fast-a"].steps, 40);
  assert.ok(jm["fast-a"].scores.composite > jm["slow-b"].scores.composite);
  assert.equal(j.picks["执行"].noise, false, "夹具分差 100 不属噪声带");

  // sessionsCapped 精度:LIMIT+1 探测——上限 1、窗口内 2 个会话 → 标截断且只取最近 1 个
  const one = spawnSync(process.execPath, [path.join(HERE, "model-score.mjs"), "--db", dbPath, "--events", evPath, "--days", "2", "--sessions", "1", "--json"], { encoding: "utf8" });
  assert.equal(one.status, 0, `--sessions 1 退出码异常: ${one.stderr}`);
  const jo = JSON.parse(one.stdout);
  assert.equal(jo.coverage.sessions, 1);
  assert.equal(jo.coverage.sessionsCapped, true, "窗口内会话数超过上限才标截断");

  // 极小窗口(无活跃会话)→ 显式非零退出,不崩栈
  const tiny = spawnSync(process.execPath, [path.join(HERE, "model-score.mjs"), "--db", dbPath, "--events", evPath, "--days", "0.000000001", "--json"], { encoding: "utf8" });
  assert.equal(tiny.status, 1);
  assert.match(tiny.stderr, /model-score/);

  // 参数越界 → 显式拒绝(非静默)
  const badDays = spawnSync(process.execPath, [path.join(HERE, "model-score.mjs"), "--db", dbPath, "--days", "0", "--json"], { encoding: "utf8" });
  assert.equal(badDays.status, 1);
  assert.match(badDays.stderr, /--days/);
  // days 上限(防超大窗口全表扫)
  const hugeDays = spawnSync(process.execPath, [path.join(HERE, "model-score.mjs"), "--db", dbPath, "--days", "4000", "--json"], { encoding: "utf8" });
  assert.equal(hugeDays.status, 1);
  assert.match(hugeDays.stderr, /--days/);
  // 非整数门槛参数 → 显式拒绝
  const badSteps = spawnSync(process.execPath, [path.join(HERE, "model-score.mjs"), "--db", dbPath, "--min-steps", "30.5", "--json"], { encoding: "utf8" });
  assert.equal(badSteps.status, 1);
  assert.match(badSteps.stderr, /--min-steps 必须为 ≥1 的整数/);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log("[test-model-score] cli-smoke passed");
