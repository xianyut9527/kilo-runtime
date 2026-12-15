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
  summarizeReviewSeats,
  aggregateReviewSeatsByBase,
  summarizeTakeovers,
  eventsWithoutLedger,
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
// 审查链路故障(无裁决节)归 unable,不再误报为格式漂移(unparsed):两路均失败 / 裁决席失败 / 墙钟预算到期
const p14 = parseDualReviewOutput(
  'dual_review: 两路审查均失败 正向失败（已试 1 个模型）：null HTTP 404: {"error":{"code":"NO_ROUTE_CANDIDATE"}} 反向失败（已试 1 个模型）：null HTTP 404',
);
assert.equal(p14.verdict, "unable");
const p15 = parseDualReviewOutput(
  "dual_review: 裁决失败（已试 1 个模型）：裁决(kimi-k3.1-pro) 墙钟预算 147s 到期；原始错误：裁决(kimi-k3.1-pro) 墙钟预算 147s 到期 ### 正向审查（minimax-m4） ### 结论 **有条件通过。**",
);
assert.equal(p15.verdict, "unable", "裁决席失败时幸存席正文结论不得当作裁决");
// 真·未知格式(无失败信号、无裁决节、无席位头)仍留 null → unparsed,不进质量也不冒充基础设施故障
assert.equal(parseDualReviewOutput("dual_review: 输出格式已变更 v9 {json:true}"), null);
// 已识别裁决不被失败注记/「待定」字样推翻(审查曾疑心注记会覆盖有效裁决——实际由 !verdict 守卫保证)
const p16 = parseDualReviewOutput("## 裁决\n有条件通过，事项待定\n\n> 注：一路审查失败后已重试成功");
assert.equal(p16.verdict, "cond");
// 长前缀(>400 字符)里的失败信号仍应识别为链路故障;小数秒预算也要匹配
const p17 = parseDualReviewOutput(
  "dual_review: " + "背景说明。".repeat(120) + " 裁决失败（已试 1 个模型）：裁决(kimi-k3.1-pro) 墙钟预算 147.5s 到期",
);
assert.equal(p17.verdict, "unable");
// 四轮审查边界项:无裁决节的正文提及失败字样但非插件结构化标记 → 不得误判 unable(应为 null,计入 unparsed)
assert.equal(parseDualReviewOutput("审查建议：本方案在边界失败场景下的兜底逻辑需要补充说明。"), null);
assert.equal(parseDualReviewOutput("备注：正向失败与反向失败都属于常见情况，无需特别处理。"), null);
assert.equal(parseDualReviewOutput("文档提到无法裁决时应如何记录，此处给出通用建议。"), null);
// 真实形态:失败标记在前、长错误详情在后(而非长前缀在前的合成形态),超长详情仍识别为链路故障
const p18 = parseDualReviewOutput("dual_review: 裁决失败（已试 1 个模型）：裁决(kimi-k3.1-pro) 墙钟预算 147.5s 到期；原始错误：" + "网关原文。".repeat(200));
assert.equal(p18.verdict, "unable");
// 断路器跳过属审查基础设施故障,归 unable 而非 unparsed(格式漂移)
const p19 = parseDualReviewOutput("dual_review: 上游网关断路器开启（近期连续 503 过载）——请约 30s 后重试；本次审查跳过不阻塞交付，稍后可手动补审。");
assert.equal(p19.verdict, "unable");
// 降级/同源复核与作者自审只认行首标注行:正文提及这些词不得把有效异源票误标 degraded(会被排除出质量均值)
const p20 = parseDualReviewOutput("## 裁决\n通过\n\n## 依据\n- 本次不属于同源复核，也不存在作者自审情形；仅正文讨论「降级复核」概念。");
assert.equal(p20.verdict, "pass");
assert.equal(p20.degraded, false);
assert.equal(p20.authorSelf, false);
const p21 = parseDualReviewOutput("> 降级复核：正向 a（fallback）；裁决 b\n## 裁决\n通过");
assert.equal(p21.degraded, true);
assert.equal(p21.authorSelf, false);
const p22 = parseDualReviewOutput("> 会话执行模型同模（作者自审）：正向 deepseek-x\n## 裁决\n通过");
assert.equal(p22.authorSelf, true);
assert.equal(p22.degraded, false);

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
// hx-client(moa/dual_review 直连)遥测不得进执行稳定性;失败事件缺 from/model 单独计数,不塞 unknown 假模型
const hxState = { badLines: 0, unclassified: 0 };
const hxEvents = parseFailoverLines(
  [
    JSON.stringify({ ts: new Date(NOW).toISOString(), kind: "hx-client", action: "ask_fail", model: "minimax-m4", status: 503, error: "http_503" }),
    JSON.stringify({ ts: new Date(NOW).toISOString(), kind: "hx-client", action: "ask_fail", model: "glm-5.4@high", status: 404, error: "http_404" }),
    JSON.stringify({ ts: new Date(NOW).toISOString(), kind: "hx-client", action: "rate_limit_cooldown", model: "kimi-k3.1-pro", status: 429, error: "circuit_open" }),
    JSON.stringify({ ts: new Date(NOW).toISOString(), action: "sse_error_frame" }),
    JSON.stringify({ ts: new Date(NOW).toISOString(), action: "fallback", from: "slow-b" }),
  ].join("\n"),
  NOW - 30 * day,
  hxState,
);
assert.equal(hxEvents.length, 1, "仅 provider 执行事件进执行稳定性");
assert.equal(hxEvents[0].from, "slow-b");
assert.equal(hxState.reviewSeat.length, 3);
assert.equal(hxState.noModel, 1);
assert.deepEqual({ ...hxState.noModelActions }, { sse_error_frame: 1 }, "无归属事件按动作留痕(诊断 sse 守卫漏 from)");
// from 为空串/纯空白时回退 o.model;二者皆空才计入无归属
const fromState = { badLines: 0, unclassified: 0 };
const fromEvs = parseFailoverLines(
  [
    JSON.stringify({ ts: new Date(NOW).toISOString(), action: "fallback", from: "  ", model: " fallback-m " }),
    JSON.stringify({ ts: new Date(NOW).toISOString(), action: "fallback", from: "" }),
  ].join("\n"),
  NOW - 30 * day,
  fromState,
);
assert.equal(fromEvs.length, 1);
assert.equal(fromEvs[0].from, "fallback-m");
assert.equal(fromState.noModel, 1);
assert.deepEqual({ ...fromState.noModelActions }, { fallback: 1 });
const seats = summarizeReviewSeats(hxState.reviewSeat, { nowMs: NOW, tauDays: 7 });
assert.equal(seats.length, 3);
const seatM4 = seats.find((s) => s.baseModel === "minimax-m4");
assert.equal(seatM4.askFail, 1);
assert.equal(seatM4.errors.http_503, 1);
assert.ok(seatM4.failWeight > 5.9 && seatM4.failWeight <= 6, `审查席 ask_fail 权重应≈6,实测 ${seatM4.failWeight}`);
const seatG54 = seats.find((s) => s.model === "glm-5.4@high");
assert.equal(seatG54.baseModel, "glm-5.4");
assert.equal(seatG54.variant, "high");
const seatKimi = seats.find((s) => s.baseModel === "kimi-k3.1-pro");
assert.equal(seatKimi.rateLimitCooldown, 1);
assert.ok(seatKimi.failWeight > 0.9 && seatKimi.failWeight <= 1, `rate_limit_cooldown 按 cooldown 权重≈1,实测 ${seatKimi.failWeight}`);
assert.equal(summarizeReviewSeats([], { nowMs: NOW }).length, 0);
assert.equal(summarizeReviewSeats(null, { nowMs: NOW }).length, 0);
// 按 baseModel 聚合 variant 行:同一模型的失败不得因 @high 拆行而显得更健康
const baseAgg = aggregateReviewSeatsByBase([
  { model: "minimax-m4", baseModel: "minimax-m4", askFail: 4, bodyShrinkRetry: 0, rateLimitCooldown: 0, other: 0, failWeight: 18, errors: { network_error: 3, http_503: 1 }, lastTs: "2026-12-15T00:00:00Z", inLedger: true, steps: 79 },
  { model: "minimax-m4@high", baseModel: "minimax-m4", askFail: 1, bodyShrinkRetry: 0, rateLimitCooldown: 0, other: 0, failWeight: 5.37, errors: { http_404: 1 }, lastTs: "2026-12-15T01:00:00Z", inLedger: true, steps: 79 },
]);
assert.equal(baseAgg.length, 1);
assert.equal(baseAgg[0].baseModel, "minimax-m4");
assert.deepEqual(baseAgg[0].models.sort(), ["minimax-m4", "minimax-m4@high"]);
assert.equal(baseAgg[0].askFail, 5);
assert.equal(baseAgg[0].failWeight, 23.37);
assert.deepEqual(baseAgg[0].errors, { network_error: 3, http_503: 1, http_404: 1 });
assert.equal(baseAgg[0].lastTs, "2026-12-15T01:00:00Z");
assert.equal(aggregateReviewSeatsByBase(null).length, 0);
// 事件里出现但账本零步数的模型(测试夹具/历史残留)必须可见,不能静默消失
const phantom = eventsWithoutLedger(
  [
    { from: "m", cls: "integrity", ts: NOW },
    { from: " M ", cls: "retry", ts: NOW },
    { from: "real", cls: "hard", ts: NOW },
    { from: "", cls: "hard", ts: NOW },
  ],
  new Map([["real", { steps: 5 }], ["ghost", { steps: 0 }]]),
);
assert.deepEqual(phantom, [{ model: "m", count: 2 }]);
// exact/base 双命中(与 reviewSeats.inLedger 同口径):账本有精确 variant 键或有 base 键都算已入账
assert.deepEqual(
  eventsWithoutLedger(
    [
      { from: "glm-5.4@high", cls: "retry", ts: NOW },
      { from: "foo@high", cls: "retry", ts: NOW },
      { from: "bar@high", cls: "retry", ts: NOW },
    ],
    new Map([["glm-5.4", { steps: 5 }], ["foo@high", { steps: 2 }]]),
  ),
  [{ model: "bar", count: 1 }],
);
// failover 事件保留 to(接管目标),按 from→to 汇总;缺 to 的事件不凭空生成接管
const takeEvents = parseFailoverLines(
  [
    JSON.stringify({ ts: new Date(NOW).toISOString(), action: "channel_fallback", from: "minimax-m4", to: "deepseek-v4.1-flash-1017", reason: "channel" }),
    JSON.stringify({ ts: new Date(NOW).toISOString(), action: "channel_fallback", from: "minimax-m4", to: "deepseek-v4.1-flash-1017", reason: "channel" }),
    JSON.stringify({ ts: new Date(NOW).toISOString(), action: "fallback", from: "a" }),
  ].join("\n"),
  NOW - 30 * day,
  { badLines: 0, unclassified: 0 },
);
assert.equal(takeEvents.length, 3);
assert.equal(takeEvents[0].to, "deepseek-v4.1-flash-1017");
assert.equal(takeEvents[2].to, null, "无 to 字段时为 null,不得 undefined 泄漏");
assert.deepEqual(summarizeTakeovers(takeEvents), [{ from: "minimax-m4", to: "deepseek-v4.1-flash-1017", count: 2 }]);
assert.deepEqual(summarizeTakeovers(null), []);
// 结构化计数:模型名含任意字符(如箭头/分隔符)也不会被错误拆分
assert.deepEqual(summarizeTakeovers([{ from: "a→b", to: "c→d" }, { from: " a→b ", to: "c→d" }]), [{ from: "a→b", to: "c→d", count: 2 }]);
// 入事件前 trim:带空格的模型名与归一化口径一致,不拆桶
const trimState = { badLines: 0, unclassified: 0 };
const trimEvents = parseFailoverLines(JSON.stringify({ ts: new Date(NOW).toISOString(), action: "fallback", from: "  slow-b  " }), NOW - 30 * day, trimState);
assert.equal(trimEvents[0].from, "slow-b");
// 多 @ 变体名:只按第一个 @ 拆分,变体整体保留
const multiAt = summarizeReviewSeats([{ model: "x@high@v2", action: "ask_fail", ts: NOW }], { nowMs: NOW, tauDays: 7 });
assert.equal(multiAt[0].baseModel, "x");
assert.equal(multiAt[0].variant, "high@v2");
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
const { models, picks, speedBaseline } = computeScores(byModel, { minSteps: 30, minVerdicts: 3 });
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
// 稳定归因分列(additive):hard 归 routeWeight,integrity 归 modelWeight,两者之和=failWeight(浮点容差);默认稳定分仍按 failWeight
assert.ok(
  Math.abs(m["slow-b"].stability.routeWeight + m["slow-b"].stability.modelWeight - m["slow-b"].stability.failWeight) < 1e-9,
  "routeWeight+modelWeight 应等于 failWeight(浮点容差内)",
);
assert.ok(m["slow-b"].stability.routeWeight > 9, "hard 事件应计入 routeWeight");
assert.ok(m["slow-b"].stability.modelWeight > 3, "integrity 事件应计入 modelWeight");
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
// 票数可复核:total=effective+degraded,且 effective/degraded 各自给出票型拆分(不再只能看到 21 vs 19 的黑箱)
assert.deepEqual(m["deg"].quality.effectiveBreakdown, { pass: 1, cond: 0, fail: 0 });
assert.deepEqual(m["deg"].quality.degradedBreakdown, { pass: 3, cond: 0, fail: 0 });
assert.deepEqual(m["slow-b"].quality.effectiveBreakdown, { pass: 0, cond: 0, fail: 3 });
for (const x of models) {
  const q = x.quality;
  assert.equal(q.total, q.effective + q.degraded, `${x.model}: total 应等于 effective+degraded`);
  assert.equal(q.effective, q.effectiveBreakdown.pass + q.effectiveBreakdown.cond + q.effectiveBreakdown.fail, `${x.model}: effective 拆分应自洽`);
  assert.equal(q.degraded, q.degradedBreakdown.pass + q.degradedBreakdown.cond + q.degradedBreakdown.fail, `${x.model}: degraded 拆分应自洽`);
  if (q.rate != null) {
    assert.ok(q.rateEwma.weightSum > 0);
    assert.ok(Math.abs(q.rateEwma.weightedValueSum / q.rateEwma.weightSum - q.rate) < 1e-12, `${x.model}: rate 应可由 rateEwma 复算`);
  }
  // 独立票(非降级且非作者自审)自洽且不超过有效票
  const ind = q.independent;
  assert.equal(ind.effective, ind.breakdown.pass + ind.breakdown.cond + ind.breakdown.fail, `${x.model}: independent 拆分应自洽`);
  assert.ok(ind.effective <= q.effective, `${x.model}: 独立票不得超过有效票`);
  if (ind.rate != null) {
    assert.ok(Math.abs(ind.rateEwma.weightedValueSum / ind.rateEwma.weightSum - ind.rate) < 1e-12, `${x.model}: independent rate 应可复算`);
  }
}
// 作者自审票仍计入有效票(既定设计不降权),但独立票单列:deg 唯一有效票是作者自审 → independent=0
assert.equal(m["deg"].quality.independent.effective, 0);
assert.equal(m["deg"].quality.independent.rate, null);
assert.equal(m["deg"].scores.qualityIndependent, null);
assert.equal(m["fast-a"].quality.independent.effective, 3);
assert.equal(m["fast-a"].quality.independent.rate, 1);
assert.equal(m["fast-a"].scores.qualityIndependent, 100);
assert.equal(m["slow-b"].scores.qualityIndependent, 0);
// 速度基线显式化:最快且步数达标的模型为 100 基线,输出 speedBaseline / speed.baselineMs 供复核
assert.equal(speedBaseline.model, "fast-a");
assert.equal(speedBaseline.selectable, true);
assert.equal(speedBaseline.eligibleModels, 4, "达标有 EWMA 的模型:fast-a/slow-b/no-verdict/deg");
assert.ok(Number.isFinite(speedBaseline.medianEwmaMs) && speedBaseline.medianEwmaMs > speedBaseline.ewmaMs, "中位数基线参考应 ≥ 最快基线");
assert.equal(m["fast-a"].speed.baselineModel, "fast-a");
assert.ok(Math.abs(m["slow-b"].speed.baselineMs - m["fast-a"].speed.ewmaMs) < 1e-9);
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

// 速度基线可来自质量缺失模型:窗口成分一变,所有模型速度分随之漂移 → 必须输出 speedBaseline(跨窗口不可直接比较)
const baseBy = aggregateModelStats(
  [...stepRows("qual-null", "code", 40, 500), ...stepRows("qual-ok", "code", 40, 1000)],
  [],
  [],
  [vd("qual-ok", "## 裁决\n通过"), vd("qual-ok", "## 裁决\n通过"), vd("qual-ok", "## 裁决\n通过")],
  { nowMs: NOW, tauDays: 7 },
);
const baseScored = computeScores(baseBy, { minSteps: 30, minVerdicts: 3 });
assert.equal(baseScored.speedBaseline.model, "qual-null");
assert.equal(baseScored.speedBaseline.selectable, false, "基线模型可能不可择优——这正是速度分漂移来源");
const qualOk = baseScored.models.find((x) => x.model === "qual-ok");
assert.ok(qualOk.scores.speed >= 49 && qualOk.scores.speed <= 51, `基线为最快模型时 qual-ok 速度分应≈50,实测 ${qualOk.scores.speed}`);
assert.equal(qualOk.speed.baselineModel, "qual-null");

// 降级×作者自审交叉票:既不进有效票也不进独立票,但 degraded/authorSelf 计数仍留痕(不可用 effective-authorSelf 推算独立票)
const crossBy = aggregateModelStats(
  stepRows("cross", "code", 40, 1000),
  [],
  [],
  [
    vd("cross", "> 同源复核：正/反/裁决均为 cross\n> 会话执行模型同模（作者自审）：正向 cross\n## 裁决\n不通过"),
    vd("cross", "## 裁决\n通过"),
    vd("cross", "## 裁决\n通过"),
    vd("cross", "## 裁决\n通过"),
  ],
  { nowMs: NOW, tauDays: 7 },
);
const cross = computeScores(crossBy, { minSteps: 30, minVerdicts: 3 }).models[0];
assert.equal(cross.quality.degraded, 1);
assert.equal(cross.quality.authorSelf, 1);
assert.equal(cross.quality.effective, 3);
assert.equal(cross.quality.independent.effective, 3);
assert.deepEqual(cross.quality.effectiveBreakdown, { pass: 3, cond: 0, fail: 0 });
assert.deepEqual(cross.quality.degradedBreakdown, { pass: 0, cond: 0, fail: 1 });

// 原型污染防护:异常错误名/计数键不得改写原型,输出仍为普通对象
const protoBy = aggregateModelStats(
  stepRows("proto-x", "code", 5, 1000),
  [{ ts: NOW, model: "proto-x", name: "__proto__" }],
  [],
  [],
  { nowMs: NOW, tauDays: 7 },
);
const protoG = protoBy.get("proto-x");
assert.equal(Object.getPrototypeOf(protoG.errors), null);
assert.equal(protoG.errors["__proto__"], 1);
const protoScored = computeScores(protoBy, { minSteps: 30, minVerdicts: 3 }).models.find((x) => x.model === "proto-x");
assert.equal(Object.hasOwn(protoScored.stability.errors, "__proto__"), true);
assert.equal(protoScored.stability.errors["__proto__"], 1);
assert.equal({}.polluted, undefined);

// 无合格基线(全部模型步数不足)时 baseline 字段必须显式 null,不得 undefined/NaN 泄漏进 JSON
const noBaseBy = aggregateModelStats(stepRows("tiny", "code", 5, 1000), [], [], [], { nowMs: NOW, tauDays: 7 });
const noBase = computeScores(noBaseBy, { minSteps: 30, minVerdicts: 3 });
assert.equal(noBase.speedBaseline, null);
assert.equal(noBase.models[0].speed.baselineMs, null);
assert.equal(noBase.models[0].speed.baselineModel, null);
assert.ok(!JSON.stringify(noBase.models).includes("NaN"));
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
  const takeoverEvent = JSON.stringify({ ts: new Date(now).toISOString(), action: "channel_fallback", from: "slow-b", to: "fast-a" });
  const seatEvent = JSON.stringify({ ts: new Date(now).toISOString(), kind: "hx-client", action: "ask_fail", model: "minimax-m4", status: 503, error: "http_503" });
  fs.writeFileSync(evPath, [slowEvent, takeoverEvent, seatEvent, JSON.stringify({ ts: new Date(now).toISOString(), action: "gate_release", from: "fast-a" }), JSON.stringify({ ts: new Date(now).toISOString(), action: "future_new_action", from: "fast-a" }), JSON.stringify({ ts: new Date(now).toISOString(), action: "sse_error_frame", via: "guard" })].join("\n"));
  // 轮转副本含同一事件(含 hx-client 遥测)与坏行:跨文件去重且坏行留痕,不重复扣 slow-b 稳定分。
  fs.writeFileSync(`${evPath}.1`, `${slowEvent}\n${seatEvent}\n{broken`);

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
  assert.equal(j.coverage.eventRows, 2);
  assert.equal(j.coverage.eventDuplicates, 1);
  assert.equal(j.coverage.eventBadLines, 1);
  assert.equal(j.coverage.eventUnclassified, 1);
  assert.equal(j.coverage.eventReadErrors, 0);
  assert.equal(j.coverage.eventRowsCapped, false);
  assert.equal(j.coverage.reviewSeatDropped, 0);
  assert.equal(j.coverage.eventsWithoutModel, 1);
  assert.deepEqual(j.coverage.eventsWithoutModelByAction, { sse_error_frame: 1 });
  // hx-client 审查席遥测不进 eventRows,且同样做跨轮转去重
  assert.equal(j.coverage.reviewSeatEvents, 1);
  assert.equal(j.coverage.reviewSeatDuplicates, 1);
  assert.equal(j.reviewSeats.length, 1);
  assert.equal(j.reviewSeats[0].inLedger, false, "夹具账本无 minimax-m4 步数");
  assert.equal(j.reviewSeatsByBase.length, 1);
  assert.equal(j.reviewSeatsByBase[0].baseModel, "minimax-m4");
  assert.equal(j.reviewSeatsByBase[0].failWeight, j.reviewSeats[0].failWeight);
  // failover 接管目标 to 保留并汇总(仅观测,不改 from 归因)
  assert.deepEqual(j.failoverTakeovers, [{ from: "slow-b", to: "fast-a", count: 1 }]);
  const jm = Object.fromEntries(j.models.map((x) => [x.model, x]));
  assert.equal(jm["fast-a"].steps, 40);
  assert.ok(jm["fast-a"].scores.composite > jm["slow-b"].scores.composite);
  assert.equal(j.picks["执行"].noise, false, "夹具分差 100 不属噪声带");

  // 文本模式烟测(此前仅测 --json,文本渲染路径零覆盖):基线/接管/审查席(base 合并)行均须出现
  const textRun = spawnSync(process.execPath, [path.join(HERE, "model-score.mjs"), "--db", dbPath, "--events", evPath, "--days", "2"], { encoding: "utf8" });
  assert.equal(textRun.status, 0, `文本模式退出码异常: ${textRun.stderr}`);
  assert.match(textRun.stdout, /速度基线: /);
  assert.match(textRun.stdout, /failover 接管\(from→to,仅观测\): slow-b→fast-a×1/);
  assert.match(textRun.stdout, /审查席失败\(baseModel 合并,仅观测\): minimax-m4=/);
  assert.match(textRun.stdout, /未归属模型事件\(缺 from\/model,不计入模型稳定性\): 1 \(sse_error_frame×1\)/);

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
