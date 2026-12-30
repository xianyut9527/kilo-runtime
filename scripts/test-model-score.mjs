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
  TASK_TYPES,
  classifyTaskType,
  resolveSessionTaskTypes,
  summarizeTaskTypes,
  canonicalModelKey,
  modelIdentity,
  normalizeCurrentModel,
  currentModelConfigInfo,
  currentModelFromConfig,
  resolveCurrentModel,
  isShellWriteCommand,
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
// ask_deadline_abort(审查席到点主动让位)属非失败遥测:不污染 unclassified/reviewSeat/askFail/failWeight
const abortState = { badLines: 0, unclassified: 0 };
const abortEvents = parseFailoverLines(
  [
    JSON.stringify({ ts: new Date(NOW).toISOString(), kind: "hx-client", action: "ask_deadline_abort", model: "glm-5.4@medium" }),
    JSON.stringify({ ts: new Date(NOW).toISOString(), action: "ask_deadline_abort", model: "deepseek-v4.1-flash-1214" }),
    JSON.stringify({ ts: new Date(NOW).toISOString(), kind: "hx-client", action: "ask_fail", model: "glm-5.4@medium", status: 503, error: "http_503" }),
  ].join("\n"),
  NOW - 30 * day,
  abortState,
);
assert.equal(abortEvents.length, 0);
assert.equal(abortState.unclassified ?? 0, 0, "ask_deadline_abort 已登记非失败遥测,不计未分类");
assert.equal(abortState.noModel ?? 0, 0);
assert.equal(abortState.reviewSeat.length, 1, "ask_deadline_abort 不进审查席失败聚合,ask_fail 正常进入");
const abortSeats = summarizeReviewSeats(abortState.reviewSeat, { nowMs: NOW, tauDays: 7 });
assert.equal(abortSeats.length, 1);
assert.equal(abortSeats[0].baseModel, "glm-5.4");
assert.equal(abortSeats[0].askFail, 1);
assert.equal(abortSeats[0].other, 0, "ask_deadline_abort 不计入 other");
assert.ok(abortSeats[0].failWeight > 5.9 && abortSeats[0].failWeight <= 6, `仅 ask_fail 权重≈6,实测 ${abortSeats[0].failWeight}`);
// 直接喂含 ask_deadline_abort 的原始记录同样被忽略(防御性同口径)
assert.equal(summarizeReviewSeats([{ model: "glm-5.4", action: "ask_deadline_abort", ts: NOW }], { nowMs: NOW }).length, 0);
// done_without_finish_reason(hx-client [DONE] 无 finish_reason 正常放行观测)同属非失败遥测：不计 unclassified/reviewSeat other
{
  const dwfrState = { badLines: 0, unclassified: 0 };
  const dwfrEvents = parseFailoverLines(
    [
      JSON.stringify({ ts: new Date(NOW).toISOString(), kind: "hx-client", action: "done_without_finish_reason", model: "glm-5.4@medium", doneWithoutFinishReason: true }),
      JSON.stringify({ ts: new Date(NOW).toISOString(), action: "done_without_finish_reason", model: "deepseek-v4.1-flash-1214" }),
      JSON.stringify({ ts: new Date(NOW).toISOString(), kind: "hx-client", action: "ask_fail", model: "glm-5.4@medium", status: 503, error: "http_503" }),
    ].join("\n"),
    NOW - 30 * day,
    dwfrState,
  );
  assert.equal(dwfrEvents.length, 0, "done_without_finish_reason 不作为执行稳定性事件返回");
  assert.equal(dwfrState.unclassified ?? 0, 0, "done_without_finish_reason 已登记非失败遥测,不计未分类");
  assert.equal((dwfrState.reviewSeat || []).length, 1, "同模型混合日志仅 ask_fail 进审查席聚合");
  assert.equal(dwfrState.reviewSeat[0].action, "ask_fail");
  assert.equal(dwfrState.reviewSeat[0].model, "glm-5.4@medium");
  const dwSeats = summarizeReviewSeats(dwfrState.reviewSeat, { nowMs: NOW, tauDays: 7 });
  assert.equal(dwSeats.length, 1);
  assert.equal(dwSeats[0].askFail, 1);
  assert.equal(dwSeats[0].other, 0, "done_without_finish_reason 不计入 other");
  assert.equal(summarizeReviewSeats([{ model: "glm-5.4", action: "done_without_finish_reason", ts: NOW }], { nowMs: NOW }).length, 0);
}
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

// ── 任务类型分类与继承(纯函数)────────────────────────────────
assert.deepEqual(TASK_TYPES, ["代码实现", "视觉/UI", "方案/规划", "审查/复核", "调研/分析", "其他"]);
assert.equal(classifyTaskType({ agent: "plan", edits: 5, images: 2 }), "方案/规划", "显式 plan 优先");
assert.equal(classifyTaskType({ agent: "verify", reviews: 2 }), "审查/复核", "显式 verify 优先");
assert.equal(classifyTaskType({ agent: "code", edits: 1, patches: 1, images: 10, browser: 4, reviews: 2 }), "代码实现", "混合任务代码编辑优先");
assert.equal(classifyTaskType({ agent: "code", shellEdits: 1 }), "代码实现", "shell 内写文件命令归代码实现");
assert.equal(classifyTaskType({ agent: "code", reads: 5, shellEdits: 1 }), "代码实现", "只走 shell 的编码任务不被调研信号抢类");
assert.equal(classifyTaskType({ agent: "code", images: 1 }), "视觉/UI");
assert.equal(classifyTaskType({ agent: "code", browser: 2 }), "视觉/UI");
assert.equal(classifyTaskType({ agent: "code", reviews: 1 }), "审查/复核");
assert.equal(classifyTaskType({ agent: "code", images: 2, reviews: 1 }), "审查/复核", "带图审查归审查/复核，不被视觉桶可产 picks 误收");
assert.equal(classifyTaskType({ agent: "code", browser: 2, reviews: 1 }), "审查/复核", "浏览器审查归审查/复核");
assert.equal(classifyTaskType({ agent: "code", reads: 3 }), "调研/分析");
assert.equal(classifyTaskType({ agent: "code", steps: 1 }), "调研/分析");
assert.equal(classifyTaskType({ agent: "code" }), "其他");
assert.equal(classifyTaskType({}), "其他");
assert.equal(classifyTaskType(null), "其他");
assert.equal(classifyTaskType({ edits: -1, images: "x", browser: NaN, reads: Infinity }), "其他", "非法数值按空特征处理");
assert.equal(classifyTaskType({ agent: "__proto__", edits: 0 }), "其他", "原型键不触发误分类");

const resolvedTypes = resolveSessionTaskTypes([
  { id: "root", parentId: null, agent: "code", edits: 2 },
  { id: "explore1", parentId: "root", agent: "explore", reads: 5 },
  { id: "general1", parentId: "root", agent: "general", edits: 1 },
  { id: "verify1", parentId: "root", agent: "verify", reads: 1 },
  { id: "visual-root", parentId: null, agent: "code", images: 2 },
  { id: "weak-child", parentId: "visual-root", agent: "general", reads: 2 },
  { id: "strong-child", parentId: "visual-root", agent: "general", edits: 1 },
  { id: "orphan", parentId: "missing", agent: "general", reads: 1 },
  { id: "self", parentId: "self", agent: "general", reads: 1 },
  { id: "cycle-a", parentId: "cycle-b", agent: "general", reads: 1 },
  { id: "cycle-b", parentId: "cycle-a", agent: "general", reads: 1 },
]);
assert.equal(resolvedTypes.types.get("root"), "代码实现");
assert.equal(resolvedTypes.types.get("explore1"), "代码实现", "explore 支撑子会话继承父任务类型");
assert.equal(resolvedTypes.types.get("general1"), "代码实现", "同类子会话同桶");
assert.equal(resolvedTypes.types.get("verify1"), "审查/复核", "显式 verify 子会话独立");
assert.equal(resolvedTypes.types.get("visual-root"), "视觉/UI");
assert.equal(resolvedTypes.types.get("weak-child"), "视觉/UI", "只读支撑子会话继承视觉父任务");
assert.equal(resolvedTypes.types.get("strong-child"), "代码实现", "强异类编辑信号独立");
assert.equal(resolvedTypes.types.get("orphan"), "调研/分析", "父出窗孤儿按自身类型归类");
assert.equal(resolvedTypes.types.get("self"), "调研/分析", "自环保留自身类型");
assert.equal(resolvedTypes.types.get("cycle-a"), "调研/分析");
assert.equal(resolvedTypes.types.get("cycle-b"), "调研/分析");
assert.equal(resolvedTypes.orphans, 1);
assert.ok(resolvedTypes.cycles >= 1, "环路/自环计数留痕");
assert.equal(resolvedTypes.inherited, 2, "explore1 与 weak-child 各继承一次");
assert.equal(resolveSessionTaskTypes(null).types.size, 0);
// 子会话先于父会话出现(乱序行):递归解析仍正确继承
const reversedTypes = resolveSessionTaskTypes([
  { id: "child-first", parentId: "parent-later", agent: "explore", reads: 1 },
  { id: "parent-later", parentId: null, agent: "code", edits: 1 },
]);
assert.equal(reversedTypes.types.get("child-first"), "代码实现", "继承不依赖会话行顺序");
assert.equal(canonicalModelKey("OpenLlamas/Fast-A@High"), "fast-a");
assert.equal(canonicalModelKey("  "), null);
assert.deepEqual(modelIdentity("OpenLlamas/Fast-A@High"), { base: "fast-a", variant: "high" });
assert.deepEqual(modelIdentity("foo"), { base: "foo", variant: null });
assert.equal(currentModelFromConfig({ default_agent: "code", agent: { code: { model: "openllamas/fast-a" } } }), "fast-a");
assert.equal(currentModelFromConfig({ default_agent: "plan", agent: { code: { model: "openllamas/fast-a" } } }), null, "default_agent 缺 model 不回退 code 模型");
assert.equal(currentModelFromConfig({ default_agent: "plan", agent: { plan: {}, code: { model: "fast-a" } } }), null);
assert.equal(currentModelFromConfig({ agent: { code: { model: "openllamas/fast-a" } } }), "fast-a", "无 default_agent 时沿用 code 默认");
assert.equal(currentModelFromConfig(null), null);
assert.equal(currentModelFromConfig({ default_agent: "code", agent: { code: { model: "openllamas/fast-a", variant: "high" } } }), "fast-a@high", "独立 variant 字段必须保留");
assert.equal(currentModelFromConfig({ default_agent: "code", agent: { code: { model: "openllamas/fast-a@max", variant: "high" } } }), "fast-a@max", "model 自带 @variant 优先于独立字段");
assert.equal(normalizeCurrentModel("OpenLlamas/Fast-A@High"), "fast-a@high");
assert.equal(normalizeCurrentModel("  "), null);
assert.deepEqual(currentModelConfigInfo({ default_agent: "plan", agent: { plan: {}, code: { model: "fast-a" } } }), { model: null, status: "agent-model-missing" });
assert.deepEqual(currentModelConfigInfo({ default_agent: "verify", agent: { code: { model: "fast-a" } } }), { model: null, status: "agent-missing" });
assert.deepEqual(resolveCurrentModel("openllamas/fast-a@high"), { model: "fast-a@high", source: "explicit", status: "ok" });
assert.deepEqual(resolveCurrentModel("  "), { model: null, source: "explicit", status: "explicit-empty" });

// shell 写命令判定:命令位白名单,只读/echo/建目录不误计
for (const cmd of [
  "apply_patch <<'PATCH'",
  "git apply fix.patch",
  "sed -i 's/a/b/' file.js",
  "perl -i -pe 's/a/b/' file.js",
  "Set-Content -Path a.js -Value 'x'",
  "New-Item -Path a.js -ItemType File",
  "Remove-Item temp.txt",
  "$x = 1; Set-Content a.js 'x'",
  "FOO=bar Out-File a.txt",
  "echo hi > a.txt",
  "node -e \"require('fs').writeFileSync('a.js','x')\"",
  "python -c \"open('a.txt','w').write('x')\"",
  "Get-Content a.js | Set-Content b.js",
  "git status --short && Set-Content a.js 'x'",
]) {
  assert.equal(isShellWriteCommand(cmd), true, `应判定为写命令: ${cmd}`);
}
for (const cmd of [
  "grep apply_patch scripts/model-score.mjs",
  "echo \"Set-Content a.js\"",
  "New-Item -ItemType Directory -Path tmpdir",
  "git log --grep apply",
  "cat a.txt",
  "git status --short",
  "node scripts/test-model-score.mjs",
  "echo 'a > b'",
  "rg \"x|Set-Content\" scripts/model-score.mjs",
  "echo \"a; rm -rf b\"",
  "echo \"a && rm -rf b\"",
  "grep \"apply_patch; Set-Content\" file",
  "echo hi 2>&1",
]) {
  assert.equal(isShellWriteCommand(cmd), false, `不应判定为写命令: ${cmd}`);
}

// ── summarizeTaskTypes(纯函数夹具)──────────────────────────
const typeStep = (sid, model, count, elapsed) => stepRows(model, "code", count, elapsed).map((r) => ({ ...r, sid }));
const typeVd = (sid, model, text) => ({ ts: NOW, sid, model, parsed: parseDualReviewOutput(text) });
const typeSessions = [
  { id: "s-code", agent: "code" },
  { id: "s-vis", agent: "code" },
  { id: "s-plan", agent: "plan" },
  { id: "s-review", agent: "verify" },
  { id: "s-other", agent: "code" },
];
const typeMap = new Map([
  ["s-code", "代码实现"],
  ["s-vis", "视觉/UI"],
  ["s-plan", "方案/规划"],
  ["s-review", "审查/复核"],
  ["s-other", "其他"],
]);
const typeStepRows = [
  ...typeStep("s-code", "fast-a", 40, 1200),
  ...typeStep("s-code", "slow-b", 40, 6000),
  ...typeStep("s-vis", "fast-a", 40, 1500),
  ...typeStep("s-plan", "slow-b", 40, 1200),
  ...typeStep("s-review", "fast-a", 40, 1200),
  ...typeStep("s-other", "fast-a", 40, 1200),
];
const typeVerdictRows = [
  ...Array.from({ length: 3 }, () => typeVd("s-code", "fast-a", "## 裁决\n通过")),
  ...Array.from({ length: 3 }, () => typeVd("s-code", "slow-b", "## 裁决\n不通过")),
  ...Array.from({ length: 3 }, () => typeVd("s-vis", "fast-a", "## 裁决\n通过")),
  ...Array.from({ length: 3 }, () => typeVd("s-plan", "slow-b", "## 裁决\n通过")),
  ...Array.from({ length: 3 }, () => typeVd("s-review", "fast-a", "## 裁决\n通过")),
  ...Array.from({ length: 3 }, () => typeVd("s-other", "fast-a", "## 裁决\n通过")),
];
const typeGlobal = [
  { model: "fast-a", selectable: true, scores: { stability: 90 } },
  { model: "slow-b", selectable: true, scores: { stability: 80 } },
];
const typeSummary = summarizeTaskTypes({
  sessions: typeSessions,
  sessionTypes: typeMap,
  stepRows: typeStepRows,
  errorRows: [],
  verdictRows: typeVerdictRows,
  globalModels: typeGlobal,
  nowMs: NOW,
  tauDays: 7,
  minSteps: 30,
  minVerdicts: 3,
  currentModel: "fast-a",
  truncated: false,
});
assert.equal(typeSummary["代码实现"].sessions, 1);
assert.equal(typeSummary["代码实现"].picks.best, "fast-a");
assert.equal(typeSummary["代码实现"].picks.noise, false, "分差远大于 5 非噪声");
assert.equal(typeSummary["代码实现"].picks.currentModel, "fast-a");
assert.equal(typeSummary["代码实现"].picks.currentEvidence, "present");
assert.equal(typeSummary["代码实现"].picks.keepCurrent, true, "当前即最优不切换");
assert.equal(typeSummary["代码实现"].picks.keepCurrentReason, "current-is-best");
assert.equal(typeSummary["代码实现"].picks.trialSuggested, false);
assert.equal(typeSummary["代码实现"].picks.spreadVsCurrent, 0);
assert.equal(typeSummary["代码实现"].models.find((x) => x.model === "fast-a").stability, null, "类型内 stability 不可用");
assert.equal(typeSummary["代码实现"].models.find((x) => x.model === "fast-a").globalStability, 90);
assert.equal(typeSummary["视觉/UI"].picks.best, "fast-a");
assert.equal(typeSummary["视觉/UI"].picks.currentComposite, typeSummary["视觉/UI"].models.find((x) => x.model === "fast-a").composite);
assert.equal(typeSummary["方案/规划"].picks.best, "slow-b");
assert.equal(typeSummary["方案/规划"].picks.currentComposite, null, "当前模型在该类型无数据");
assert.equal(typeSummary["方案/规划"].picks.spreadVsCurrent, null);
assert.equal(typeSummary["方案/规划"].picks.currentEvidence, "missing");
assert.equal(typeSummary["方案/规划"].picks.keepCurrentReason, "current-missing-in-type");
assert.equal(typeSummary["方案/规划"].picks.keepCurrent, true, "无同口径当前模型证据保守不切");
assert.equal(typeSummary["方案/规划"].picks.trialSuggested, true, "无类型证据时给可审计试用信号");
assert.equal(typeSummary["审查/复核"].picks, null, "审查/复核不参与执行择优");
assert.equal(typeSummary["审查/复核"].pickStatus, "不参与择优");
assert.equal(typeSummary["其他"].picks, null, "其他桶不参与择优");
assert.equal(typeSummary["其他"].pickStatus, "不参与择优");

const typeSwitchSummary = summarizeTaskTypes({
  sessions: typeSessions,
  sessionTypes: typeMap,
  stepRows: typeStepRows,
  errorRows: [],
  verdictRows: typeVerdictRows,
  globalModels: typeGlobal,
  nowMs: NOW,
  tauDays: 7,
  minSteps: 30,
  minVerdicts: 3,
  currentModel: "slow-b",
  truncated: false,
});
assert.equal(typeSwitchSummary["代码实现"].picks.best, "fast-a");
assert.equal(typeSwitchSummary["代码实现"].picks.currentModel, "slow-b");
assert.equal(typeSwitchSummary["代码实现"].picks.currentEvidence, "present");
assert.equal(typeSwitchSummary["代码实现"].picks.keepCurrent, false, "更优候选分差>5 才建议切换");
assert.equal(typeSwitchSummary["代码实现"].picks.keepCurrentReason, "switch-candidate");
assert.equal(typeSwitchSummary["代码实现"].picks.trialSuggested, false);
assert.ok(typeSwitchSummary["代码实现"].picks.spreadVsCurrent > 5);

// 噪声带内维持当前模型(分差≤5:政策边际,非统计置信区间)
const nearStepRows = [
  ...typeStep("s-code", "fast-a", 40, 1200),
  ...typeStep("s-code", "near-c", 40, 1230),
];
const nearSummary = summarizeTaskTypes({
  sessions: [{ id: "s-code", agent: "code" }],
  sessionTypes: new Map([["s-code", "代码实现"]]),
  stepRows: nearStepRows,
  errorRows: [],
  verdictRows: [
    ...Array.from({ length: 3 }, () => typeVd("s-code", "fast-a", "## 裁决\n通过")),
    ...Array.from({ length: 3 }, () => typeVd("s-code", "near-c", "## 裁决\n通过")),
  ],
  globalModels: [
    { model: "fast-a", selectable: true, scores: { stability: 90 } },
    { model: "near-c", selectable: true, scores: { stability: 90 } },
  ],
  nowMs: NOW,
  tauDays: 7,
  minSteps: 30,
  minVerdicts: 3,
  currentModel: "near-c",
  truncated: false,
});
assert.equal(nearSummary["代码实现"].picks.noise, true, "分差≤5 标统计不可区分");
assert.equal(nearSummary["代码实现"].picks.keepCurrent, true, "分差≤5 维持当前模型");
assert.equal(nearSummary["代码实现"].picks.keepCurrentReason, "current-within-noise");
assert.ok(nearSummary["代码实现"].picks.spreadVsCurrent <= 5);

// 模型键带 provider 前缀/@variant:配置与账本两侧 canonical 匹配,不因身份格式失配恒保当前
const prefixedSummary = summarizeTaskTypes({
  sessions: [{ id: "s-prefixed", agent: "code" }],
  sessionTypes: new Map([["s-prefixed", "代码实现"]]),
  stepRows: typeStep("s-prefixed", "openllamas/wiz-a@high", 40, 1200),
  errorRows: [],
  verdictRows: Array.from({ length: 3 }, () => typeVd("s-prefixed", "openllamas/wiz-a@high", "## 裁决\n通过")),
  globalModels: [{ model: "openllamas/wiz-a@high", selectable: true, scores: { stability: 90 } }],
  nowMs: NOW,
  tauDays: 7,
  minSteps: 30,
  minVerdicts: 3,
  currentModel: "wiz-a@high",
  truncated: false,
});
assert.equal(prefixedSummary["代码实现"].picks.currentEvidence, "present");
assert.equal(prefixedSummary["代码实现"].picks.currentComposite != null, true);
assert.equal(prefixedSummary["代码实现"].picks.keepCurrent, true);
assert.equal(prefixedSummary["代码实现"].picks.keepCurrentReason, "current-is-best");
assert.equal(prefixedSummary["代码实现"].models[0].selectable, true, "全局门槛查找同样 canonical 归一");

// canonical 碰撞(foo@high / foo@low):显式 ambiguous,不任意挑一个当当前模型
const collisionSummary = summarizeTaskTypes({
  sessions: [{ id: "s-collide", agent: "code" }],
  sessionTypes: new Map([["s-collide", "代码实现"]]),
  stepRows: [...typeStep("s-collide", "foo@high", 40, 1200), ...typeStep("s-collide", "foo@low", 40, 1300)],
  errorRows: [],
  verdictRows: [
    ...Array.from({ length: 3 }, () => typeVd("s-collide", "foo@high", "## 裁决\n通过")),
    ...Array.from({ length: 3 }, () => typeVd("s-collide", "foo@low", "## 裁决\n通过")),
  ],
  globalModels: [
    { model: "foo@high", selectable: true, scores: { stability: 90 } },
    { model: "foo@low", selectable: true, scores: { stability: 90 } },
  ],
  nowMs: NOW,
  tauDays: 7,
  minSteps: 30,
  minVerdicts: 3,
  currentModel: "foo",
  truncated: false,
});
assert.equal(collisionSummary["代码实现"].picks.currentEvidence, "ambiguous");
assert.equal(collisionSummary["代码实现"].picks.currentAmbiguous, true);
assert.equal(collisionSummary["代码实现"].picks.currentComposite, null);
assert.equal(collisionSummary["代码实现"].picks.keepCurrent, true);
assert.equal(collisionSummary["代码实现"].picks.keepCurrentReason, "current-ambiguous");
assert.equal(collisionSummary["代码实现"].picks.trialSuggested, false);

// 单一账本键带 @variant 而当前无 variant:保守不误认 current,标记 ambiguous 维持当前
const singleVariantSummary = summarizeTaskTypes({
  sessions: [{ id: "s-var", agent: "code" }],
  sessionTypes: new Map([["s-var", "代码实现"]]),
  stepRows: typeStep("s-var", "foo@high", 40, 1200),
  errorRows: [],
  verdictRows: Array.from({ length: 3 }, () => typeVd("s-var", "foo@high", "## 裁决\n通过")),
  globalModels: [{ model: "foo@high", selectable: true, scores: { stability: 90 } }],
  nowMs: NOW,
  tauDays: 7,
  minSteps: 30,
  minVerdicts: 3,
  currentModel: "foo",
  truncated: false,
});
assert.equal(singleVariantSummary["代码实现"].picks.currentEvidence, "ambiguous");
assert.equal(singleVariantSummary["代码实现"].picks.currentAmbiguous, true);
assert.equal(singleVariantSummary["代码实现"].picks.keepCurrent, true);

// 当前显式 @variant 可精确命中同名变体;无匹配时不应误配其它 variant
const exactVariantSummary = summarizeTaskTypes({
  sessions: [{ id: "s-var2", agent: "code" }],
  sessionTypes: new Map([["s-var2", "代码实现"]]),
  stepRows: [...typeStep("s-var2", "foo@high", 40, 1100), ...typeStep("s-var2", "foo@low", 40, 1300)],
  errorRows: [],
  verdictRows: [
    ...Array.from({ length: 3 }, () => typeVd("s-var2", "foo@high", "## 裁决\n通过")),
    ...Array.from({ length: 3 }, () => typeVd("s-var2", "foo@low", "## 裁决\n通过")),
  ],
  globalModels: [
    { model: "foo@high", selectable: true, scores: { stability: 90 } },
    { model: "foo@low", selectable: true, scores: { stability: 90 } },
  ],
  nowMs: NOW,
  tauDays: 7,
  minSteps: 30,
  minVerdicts: 3,
  currentModel: "foo@high",
  truncated: false,
});
assert.equal(exactVariantSummary["代码实现"].picks.currentEvidence, "present");
assert.equal(exactVariantSummary["代码实现"].picks.currentAmbiguous, false);
assert.equal(exactVariantSummary["代码实现"].picks.currentComposite != null, true);

const wrongVariantSummary = summarizeTaskTypes({
  sessions: [{ id: "s-var3", agent: "code" }],
  sessionTypes: new Map([["s-var3", "代码实现"]]),
  stepRows: typeStep("s-var3", "foo@low", 40, 1200),
  errorRows: [],
  verdictRows: Array.from({ length: 3 }, () => typeVd("s-var3", "foo@low", "## 裁决\n通过")),
  globalModels: [{ model: "foo@low", selectable: true, scores: { stability: 90 } }],
  nowMs: NOW,
  tauDays: 7,
  minSteps: 30,
  minVerdicts: 3,
  currentModel: "foo@high",
  truncated: false,
});
assert.equal(wrongVariantSummary["代码实现"].picks.currentEvidence, "missing");
assert.equal(wrongVariantSummary["代码实现"].picks.keepCurrent, true);

// 全局门槛:类型内维度齐备但全局不可择优 → 不给 picks
const gatedSummary = summarizeTaskTypes({
  sessions: typeSessions,
  sessionTypes: typeMap,
  stepRows: typeStepRows,
  errorRows: [],
  verdictRows: typeVerdictRows,
  globalModels: [
    { model: "fast-a", selectable: false, scores: { stability: 40 } },
    { model: "slow-b", selectable: false, scores: { stability: 40 } },
  ],
  nowMs: NOW,
  tauDays: 7,
  minSteps: 30,
  minVerdicts: 3,
  currentModel: "fast-a",
  truncated: false,
});
assert.equal(gatedSummary["代码实现"].picks, null);
assert.equal(gatedSummary["代码实现"].pickStatus, "全局门槛未通过");
assert.equal(gatedSummary["代码实现"].models.find((x) => x.model === "fast-a").selectable, false);

// 截断窗口:即使有可择优池也不给 picks
const truncatedSummary = summarizeTaskTypes({
  sessions: typeSessions,
  sessionTypes: typeMap,
  stepRows: typeStepRows,
  errorRows: [],
  verdictRows: typeVerdictRows,
  globalModels: typeGlobal,
  nowMs: NOW,
  tauDays: 7,
  minSteps: 30,
  minVerdicts: 3,
  currentModel: "fast-a",
  truncated: true,
});
for (const type of TASK_TYPES) {
  assert.equal(truncatedSummary[type].picks, null, `截断时 ${type} 不产出 picks`);
}
assert.equal(truncatedSummary["代码实现"].pickStatus, "数据截断");
assert.equal(truncatedSummary["审查/复核"].pickStatus, "不参与择优");

// 无数据/样本不足/畸形输入安全
const emptySummary = summarizeTaskTypes({ sessions: [], sessionTypes: new Map() });
for (const type of TASK_TYPES) {
  assert.equal(emptySummary[type].picks, null);
  assert.equal(emptySummary[type].pickStatus, type === "审查/复核" || type === "其他" ? "不参与择优" : "无数据");
}
const sparseSummary = summarizeTaskTypes({
  sessions: [{ id: "s1", agent: "code" }],
  sessionTypes: new Map([["s1", "代码实现"]]),
  stepRows: typeStep("s1", "fast-a", 2, 1000),
  errorRows: [],
  verdictRows: [],
  globalModels: typeGlobal,
  nowMs: NOW,
  tauDays: 7,
  minSteps: 30,
  minVerdicts: 3,
  currentModel: "fast-a",
  truncated: false,
});
assert.equal(sparseSummary["代码实现"].picks, null);
assert.equal(sparseSummary["代码实现"].pickStatus, "样本不足");
// 无当前模型基准:不输出可切换建议,keepCurrent 保持 null 且显式标状态
const noBaselineSummary = summarizeTaskTypes({
  sessions: typeSessions.filter((s) => s.id === "s-code"),
  sessionTypes: new Map([["s-code", "代码实现"]]),
  stepRows: typeStep("s-code", "fast-a", 40, 1100),
  errorRows: [],
  verdictRows: Array.from({ length: 3 }, () => typeVd("s-code", "fast-a", "## 裁决\n通过")),
  globalModels: typeGlobal,
  nowMs: NOW,
  tauDays: 7,
  minSteps: 30,
  minVerdicts: 3,
  currentModel: null,
  truncated: false,
});
assert.equal(noBaselineSummary["代码实现"].pickStatus, "无当前基准");
assert.equal(noBaselineSummary["代码实现"].picks.keepCurrent, null);
assert.equal(noBaselineSummary["代码实现"].picks.keepCurrentReason, "no-current-baseline");
assert.equal(noBaselineSummary["代码实现"].picks.currentEvidence, "no-baseline");
assert.equal(noBaselineSummary["代码实现"].picks.switchAllowed, false);
assert.equal(noBaselineSummary["代码实现"].picks.trialSuggested, false);
// 有基准时 switchAllowed 与 keepCurrent 一致
assert.equal(typeSwitchSummary["代码实现"].picks.switchAllowed, true);
assert.equal(typeSummary["代码实现"].picks.switchAllowed, false);
assert.equal(typeSummary["代码实现"].badTsRows, 0, "类型内坏时间戳计数须输出");
console.log("[test-model-score] pure-fn + scoring passed");

// ── CLI 烟测(临时夹具库)────────────────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-model-score-"));
try {
  const dbPath = path.join(tmp, "kilo.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE session(id TEXT PRIMARY KEY, time_updated INTEGER, parent_id TEXT, agent TEXT);
           CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
           CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);`);
  const now = Date.now();
  db.prepare("INSERT INTO session VALUES (?,?,?,?)").run("s1", now, null, "code");
  db.prepare("INSERT INTO session VALUES (?,?,?,?)").run("s2", now - 1000, null, null); // 第二会话(agent 缺失):测 sessionsCapped 精度与 taskTypeUnknownAgent
  const cfgDir = path.join(tmp, "config");
  fs.mkdirSync(cfgDir);
  fs.writeFileSync(path.join(cfgDir, "kilo.json"), JSON.stringify({ default_agent: "code", agent: { code: { model: "openllamas/fast-a@high" } }, provider: { openllamas: { options: { baseURL: "https://score.example/v1" } } } }));
  const baseEnv = { ...process.env, KILO_CONFIG_DIR: cfgDir, KILO_MODEL_SCORE_NO_CACHE: "1" };
  const scriptPath = path.join(HERE, "model-score.mjs");
  const runCli = (args) => spawnSync(process.execPath, [scriptPath, ...args], { encoding: "utf8", env: baseEnv });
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
  n++;
  // 混合任务:同一会话同时有 dual_review 与 edit 工具 → 代码编辑优先,归「代码实现」
  insPart.run(`p-${n}`, msgFast, "s1", now, JSON.stringify({ type: "tool", tool: "edit", state: { status: "completed" } }));
  // s2 无 agent 且含图片 → 视觉/UI,并计入 unknownAgent 留痕
  n++;
  insPart.run(`p-${n}`, "m-s2", "s2", now - 1000, JSON.stringify({ type: "file", mime: "image/png" }));
  db.close();

  const evPath = path.join(tmp, "failover-events.jsonl");
  const slowEvent = JSON.stringify({ ts: new Date(now).toISOString(), action: "fallback", from: "slow-b" });
  const takeoverEvent = JSON.stringify({ ts: new Date(now).toISOString(), action: "channel_fallback", from: "slow-b", to: "fast-a" });
  const seatEvent = JSON.stringify({ ts: new Date(now).toISOString(), kind: "hx-client", action: "ask_fail", model: "minimax-m4", status: 503, error: "http_503" });
  fs.writeFileSync(evPath, [slowEvent, takeoverEvent, seatEvent, JSON.stringify({ ts: new Date(now).toISOString(), action: "gate_release", from: "fast-a" }), JSON.stringify({ ts: new Date(now).toISOString(), action: "future_new_action", from: "fast-a" }), JSON.stringify({ ts: new Date(now).toISOString(), action: "sse_error_frame", via: "guard" })].join("\n"));
  // 轮转副本含同一事件(含 hx-client 遥测)与坏行:跨文件去重且坏行留痕,不重复扣 slow-b 稳定分。
  fs.writeFileSync(`${evPath}.1`, `${slowEvent}\n${seatEvent}\n{broken`);

  const run = runCli(["--db", dbPath, "--events", evPath, "--days", "2", "--json"]);
  assert.equal(run.status, 0, `CLI 退出码异常: ${run.stderr}`);
  const j = JSON.parse(run.stdout);
  assert.ok(j.models.length >= 2);
  assert.equal(j.picks["执行"].best, "fast-a");
  assert.equal(j.schemaVersion, 1, "JSON 输出须带 schemaVersion");
  assert.equal(j.currentModel, "fast-a", "缺省从 KILO_CONFIG_DIR 配置归一化读取当前模型");
  assert.equal(j.currentModelRef, "fast-a@high", "保留配置中的 @variant 供同口径匹配");
  assert.equal(j.currentModelSource, "config");
  assert.equal(j.currentModelStatus, "ok");
  assert.equal(j.coverage.taskTypesTruncated, false);
  assert.equal(j.coverage.taskTypeOrphans, 0);
  assert.equal(j.coverage.taskTypeCycles, 0);
  assert.equal(j.coverage.taskTypeInherited, 0);
  assert.equal(j.coverage.taskTypeUnknownAgent, 1, "s2 agent 缺失不猜测 plan,仅计数");
  assert.equal(j.taskTypes["代码实现"].sessions, 1, "s1 混合 edit/dual_review 归代码实现");
  assert.equal(j.taskTypes["代码实现"].picks.best, "fast-a");
  assert.equal(j.taskTypes["代码实现"].picks.currentModel, "fast-a");
  assert.equal(j.taskTypes["代码实现"].picks.currentEvidence, "present");
  assert.equal(j.taskTypes["代码实现"].picks.currentModelRef, "fast-a@high");
  assert.equal(j.taskTypes["代码实现"].picks.switchAllowed, false);
  assert.equal(j.taskTypes["代码实现"].picks.keepCurrent, true);
  assert.equal(j.coverage.taskTypeFeatureCapped, false);
  assert.equal(j.routeOrder.includes("审查/复核"), true, "新增路由顺序字段(保留旧 hardConstraints 兼容)");
  assert.equal(j.taskTypes["视觉/UI"].sessions, 1, "s2 图片无 agent 归视觉/UI");
  assert.equal(j.taskTypes["审查/复核"].picks, null, "审查/复核不产出执行 picks");
  assert.equal(j.taskTypes["其他"].picks, null);
  assert.match(j.taskTypeNote, /taskTypes/);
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

  // --current 覆盖配置:slow-b 低于 fast-a >5 → keepCurrent=false
  const switched = runCli(["--db", dbPath, "--events", evPath, "--days", "2", "--current", "openllamas/slow-b@high", "--json"]);
  assert.equal(switched.status, 0, `--current 退出码异常: ${switched.stderr}`);
  const js = JSON.parse(switched.stdout);
  assert.equal(js.currentModel, "slow-b", "--current 归一化剥 provider/@variant");
  assert.equal(js.taskTypes["代码实现"].picks.currentModel, "slow-b");
  assert.equal(js.taskTypes["代码实现"].picks.currentEvidence, "present");
  assert.equal(js.taskTypes["代码实现"].picks.keepCurrent, false, "更优候选分差>5 才建议切");
  assert.equal(js.taskTypes["代码实现"].picks.keepCurrentReason, "switch-candidate");
  assert.equal(js.currentModelRef, "slow-b@high", "显式 --current 的 variant 归一化保留");
  assert.equal(js.taskTypes["代码实现"].picks.currentModelRef, "slow-b@high");
  assert.equal(js.taskTypes["代码实现"].picks.switchAllowed, true);

  // 无配置/配置缺失:currentModel=null,明确标无当前基准且禁止切换建议
  const noCfg = spawnSync(process.execPath, [scriptPath, "--db", dbPath, "--events", evPath, "--days", "2", "--json"], {
    encoding: "utf8",
    env: { ...process.env, HOME: tmp, USERPROFILE: tmp, KILO_CONFIG_DIR: path.join(tmp, "missing-config"), XDG_CONFIG_HOME: path.join(tmp, "missing-xdg") },
  });
  assert.equal(noCfg.status, 0, `无配置夹具退出码异常: ${noCfg.stderr}`);
  const jn = JSON.parse(noCfg.stdout);
  assert.equal(jn.currentModel, null);
  assert.equal(jn.currentModelRef, null);
  assert.equal(jn.currentModelSource, "config");
  assert.equal(jn.currentModelStatus, "config-missing");
  assert.equal(jn.taskTypes["代码实现"].pickStatus, "无当前基准");
  assert.equal(jn.taskTypes["代码实现"].picks.keepCurrent, null);
  assert.equal(jn.taskTypes["代码实现"].picks.keepCurrentReason, "no-current-baseline");
  assert.equal(jn.taskTypes["代码实现"].picks.currentEvidence, "no-baseline");
  assert.equal(jn.taskTypes["代码实现"].picks.switchAllowed, false);
  assert.equal(jn.taskTypes["代码实现"].picks.trialSuggested, false);

  // Desktop 运行态：KILO_CONFIG_DIR 指向仅含桩 .jsonc 的目录 → 回退默认 CLI 配置读当前模型
  const desktopDir = path.join(tmp, "desktop-runtime");
  const xdgAlt = path.join(tmp, "xdg-alt");
  fs.mkdirSync(desktopDir, { recursive: true });
  fs.mkdirSync(path.join(xdgAlt, "kilo"), { recursive: true });
  fs.writeFileSync(path.join(desktopDir, "kilo.jsonc"), JSON.stringify({ permission: { suggest: "deny" } }));
  fs.writeFileSync(path.join(xdgAlt, "kilo", "kilo.json"), JSON.stringify({ default_agent: "code", agent: { code: { model: "openllamas/fast-a@high" } }, provider: { openllamas: { options: { baseURL: "https://score.example/v1" } } } }));
  const fbRun = spawnSync(process.execPath, [scriptPath, "--db", dbPath, "--events", evPath, "--days", "2", "--json"], {
    encoding: "utf8",
    env: { ...process.env, HOME: tmp, USERPROFILE: tmp, KILO_CONFIG_DIR: desktopDir, XDG_CONFIG_HOME: xdgAlt },
  });
  assert.equal(fbRun.status, 0, `Desktop 回退夹具退出码异常: ${fbRun.stderr}`);
  const jf = JSON.parse(fbRun.stdout);
  assert.equal(jf.currentModel, "fast-a", "回退默认 CLI 配置读当前模型");
  assert.equal(jf.currentModelRef, "fast-a@high");
  assert.equal(jf.currentModelSource, "config");
  assert.equal(jf.currentModelStatus, "ok");

  // JSONC 注释 + 双 BOM：合法 kilo.jsonc 不得被判 config-unreadable 导致动态路由静默停摆
  const jsoncDir = path.join(tmp, "jsonc-runtime");
  const xdgEmpty = path.join(tmp, "xdg-empty");
  fs.mkdirSync(jsoncDir, { recursive: true });
  fs.mkdirSync(xdgEmpty, { recursive: true });
  fs.writeFileSync(
    path.join(jsoncDir, "kilo.jsonc"),
    "\uFEFF\uFEFF{\n" +
      "  // 行注释\n" +
      "  /* 块注释 */\n" +
      "  \"note\": \"https://example.invalid/x//y /* keep */\",\n" +
      "  \"default_agent\": \"code\",\n" +
      "  \"provider\": { \"openllamas\": { \"options\": { \"baseURL\": \"https://score.example/v1\", }, }, },\n" +
      "  \"agent\": { \"code\": { \"model\": \"openllamas/jsonc-model@high\", }, },\n" +
      "}\n",
    "utf8",
  );
  const jsoncRun = spawnSync(process.execPath, [scriptPath, "--db", dbPath, "--events", evPath, "--days", "2", "--json"], {
    encoding: "utf8",
    env: { ...process.env, HOME: tmp, USERPROFILE: tmp, KILO_CONFIG_DIR: jsoncDir, XDG_CONFIG_HOME: xdgEmpty },
  });
  assert.equal(jsoncRun.status, 0, `JSONC 配置夹具退出码异常: ${jsoncRun.stderr}`);
  const jj = JSON.parse(jsoncRun.stdout);
  assert.equal(jj.currentModel, "jsonc-model");
  assert.equal(jj.currentModelRef, "jsonc-model@high");
  assert.equal(jj.currentModelStatus, "ok");

  // 空 agent:{} 桩（kilo.json）+ 后续完整配置（kilo.jsonc）：跳过桩继续尝试后续候选
  const stubDir = path.join(tmp, "agent-stub-runtime");
  fs.mkdirSync(stubDir, { recursive: true });
  fs.writeFileSync(path.join(stubDir, "kilo.json"), JSON.stringify({ agent: {} }), "utf8");
  fs.writeFileSync(
    path.join(stubDir, "kilo.jsonc"),
    "{\n  // 完整配置\n  \"default_agent\": \"code\",\n  \"provider\": { \"openllamas\": { \"options\": { \"baseURL\": \"https://score.example/v1\", }, }, },\n  \"agent\": { \"code\": { \"model\": \"openllamas/stub-fallback\", }, },\n}\n",
    "utf8",
  );
  const stubRun = spawnSync(process.execPath, [scriptPath, "--db", dbPath, "--events", evPath, "--days", "2", "--json"], {
    encoding: "utf8",
    env: { ...process.env, HOME: tmp, USERPROFILE: tmp, KILO_CONFIG_DIR: stubDir, XDG_CONFIG_HOME: xdgEmpty },
  });
  assert.equal(stubRun.status, 0, `空 agent 桩夹具退出码异常: ${stubRun.stderr}`);
  const jsb = JSON.parse(stubRun.stdout);
  assert.equal(jsb.currentModel, "stub-fallback", "空 agent:{} 桩应被跳过并回退后续完整配置");
  assert.equal(jsb.currentModelStatus, "ok");

  // 所有候选都无可用 agent：回退 firstParsed 报原状态（agent-missing）
  const onlyStubDir = path.join(tmp, "only-agent-stub");
  fs.mkdirSync(onlyStubDir, { recursive: true });
  fs.writeFileSync(path.join(onlyStubDir, "kilo.json"), JSON.stringify({ agent: {} }), "utf8");
  const onlyStubRun = spawnSync(process.execPath, [scriptPath, "--db", dbPath, "--events", evPath, "--days", "2", "--json"], {
    encoding: "utf8",
    env: { ...process.env, HOME: tmp, USERPROFILE: tmp, KILO_CONFIG_DIR: onlyStubDir, XDG_CONFIG_HOME: xdgEmpty },
  });
  assert.equal(onlyStubRun.status, 0, `仅空 agent 桩夹具退出码异常: ${onlyStubRun.stderr}`);
  const jos = JSON.parse(onlyStubRun.stdout);
  assert.equal(jos.currentModel, null);
  assert.equal(jos.currentModelSource, "config");
  assert.equal(jos.currentModelStatus, "agent-missing");

  // 主候选有 agent.model 但无 provider.baseURL（loadCfg 不可用）→ 跳过回退默认 CLI 配置，不拿 runtime 忽略的文件作基准
  const partialDir = path.join(tmp, "partial-runtime");
  const partialXdg = path.join(tmp, "partial-xdg");
  fs.mkdirSync(partialDir, { recursive: true });
  fs.mkdirSync(path.join(partialXdg, "kilo"), { recursive: true });
  fs.writeFileSync(path.join(partialDir, "kilo.json"), JSON.stringify({ default_agent: "code", agent: { code: { model: "openllamas/partial-model@high" } } }));
  fs.writeFileSync(
    path.join(partialXdg, "kilo", "kilo.json"),
    JSON.stringify({ default_agent: "code", agent: { code: { model: "openllamas/fast-a@high" } }, provider: { openllamas: { options: { baseURL: "https://partial-fallback.example/v1" } } } }),
  );
  const partialRun = spawnSync(process.execPath, [scriptPath, "--db", dbPath, "--events", evPath, "--days", "2", "--json"], {
    encoding: "utf8",
    env: { ...process.env, HOME: tmp, USERPROFILE: tmp, KILO_CONFIG_DIR: partialDir, XDG_CONFIG_HOME: partialXdg },
  });
  assert.equal(partialRun.status, 0, `无 provider 主候选夹具退出码异常: ${partialRun.stderr}`);
  const jp = JSON.parse(partialRun.stdout);
  assert.equal(jp.currentModel, "fast-a", "与 loadCfg 同口径跳过无 provider.baseURL 的主候选并回退默认配置");
  assert.equal(jp.currentModelRef, "fast-a@high");
  assert.equal(jp.currentModelStatus, "ok");

  // 全部候选均有 agent.model 但无 provider.baseURL → 无当前基准并明确 provider-missing，不误报配置可用
  const onlyPartialRun = spawnSync(process.execPath, [scriptPath, "--db", dbPath, "--events", evPath, "--days", "2", "--json"], {
    encoding: "utf8",
    env: { ...process.env, HOME: tmp, USERPROFILE: tmp, KILO_CONFIG_DIR: partialDir, XDG_CONFIG_HOME: xdgEmpty },
  });
  assert.equal(onlyPartialRun.status, 0, `仅无 provider 夹具退出码异常: ${onlyPartialRun.stderr}`);
  const jop = JSON.parse(onlyPartialRun.stdout);
  assert.equal(jop.currentModel, null);
  assert.equal(jop.currentModelSource, "config");
  assert.equal(jop.currentModelStatus, "provider-missing");
  assert.equal(jop.taskTypes["代码实现"].pickStatus, "无当前基准");

  // 文本模式烟测(此前仅测 --json,文本渲染路径零覆盖):基线/接管/审查席(base 合并)/任务类型行均须出现
  const textRun = runCli(["--db", dbPath, "--events", evPath, "--days", "2"]);
  assert.equal(textRun.status, 0, `文本模式退出码异常: ${textRun.stderr}`);
  assert.match(textRun.stdout, /速度基线: /);
  assert.match(textRun.stdout, /当前模型基准: fast-a/);
  assert.match(textRun.stdout, /任务类型择优\(只读建议,首周期 advisory-only\):/);
  assert.match(textRun.stdout, /代码实现 \[可择优\] sessions=1/);
  assert.match(textRun.stdout, /failover 接管\(from→to,仅观测\): slow-b→fast-a×1/);
  assert.match(textRun.stdout, /审查席失败\(baseModel 合并,仅观测\): minimax-m4=/);
  assert.match(textRun.stdout, /未归属模型事件\(缺 from\/model,不计入模型稳定性\): 1 \(sse_error_frame×1\)/);

  // --compact:单行紧凑路由摘要(供 agent 按需路由;不含 note/routeOrder/hardConstraints/coverage/models/reviewSeats 等大字段)
  const compactRun = runCli(["--db", dbPath, "--events", evPath, "--days", "2", "--compact"]);
  assert.equal(compactRun.status, 0, `--compact 退出码异常: ${compactRun.stderr}`);
  const compactText = compactRun.stdout.trim();
  assert.equal(compactText.includes("\n"), false, "--compact 仅输出单行 JSON");
  assert.ok(compactText.length < 4000, `--compact 体积应 <4KB,实测 ${compactText.length}`);
  const jc = JSON.parse(compactText);
  assert.equal(jc.schemaVersion, 1);
  assert.equal(jc.windowDays, 2);
  assert.equal(jc.currentModel, "fast-a");
  assert.equal(jc.currentModelRef, "fast-a@high");
  assert.equal(jc.currentModelStatus, "ok");
  assert.equal(jc.truncated, false);
  for (const key of ["note", "routeOrder", "hardConstraints", "coverage", "models", "reviewSeats", "reviewSeatsByBase", "taskTypeNote", "failoverTakeovers", "speedBaseline"]) {
    assert.equal(Object.hasOwn(jc, key), false, `--compact 不得含 ${key}`);
  }
  assert.deepEqual(Object.keys(jc.taskTypes), TASK_TYPES);
  assert.equal(jc.taskTypes["代码实现"].pickStatus, "可择优");
  assert.equal(jc.taskTypes["代码实现"].best, "fast-a");
  assert.equal(jc.taskTypes["代码实现"].spreadVsCurrent, 0);
  assert.equal(jc.taskTypes["代码实现"].noise, false);
  assert.equal(jc.taskTypes["代码实现"].keepCurrent, true);
  assert.equal(jc.taskTypes["代码实现"].switchAllowed, false);
  assert.equal(jc.taskTypes["代码实现"].trialSuggested, false);
  assert.equal(jc.taskTypes["代码实现"].sessions, 1);
  assert.equal(jc.taskTypes["审查/复核"].pickStatus, "不参与择优");
  assert.equal(jc.taskTypes["审查/复核"].best, null);
  assert.equal(jc.picks["执行"].best, "fast-a");
  assert.equal(jc.picks["执行"].noise, false);
  // --compact 与 --json 同传优先输出紧凑摘要
  const compactOverride = runCli(["--db", dbPath, "--events", evPath, "--days", "2", "--json", "--compact"]);
  assert.equal(compactOverride.status, 0, `--json --compact 退出码异常: ${compactOverride.stderr}`);
  const jco = JSON.parse(compactOverride.stdout);
  assert.equal(Object.hasOwn(jco, "taskTypes"), true);
  assert.equal(Object.hasOwn(jco, "coverage"), false, "--compact 优先于 --json");

  // ask_deadline_abort(审查席到点主动让位)属非失败遥测:不计未分类/不污染审查席失败聚合;对照 ask_fail 正常计数
  const abortTs = new Date(now).toISOString();
  const abortHx = JSON.stringify({ ts: abortTs, kind: "hx-client", action: "ask_deadline_abort", model: "kimi-k3.1-pro@high" });
  const abortPlain = JSON.stringify({ ts: abortTs, action: "ask_deadline_abort", model: "deepseek-v4.1-flash-1214" });
  const controlAskFail = JSON.stringify({ ts: abortTs, kind: "hx-client", action: "ask_fail", model: "minimax-m4", status: 503, error: "http_503" });
  const abortEvPath = path.join(tmp, "abort-events.jsonl");
  fs.writeFileSync(abortEvPath, [abortHx, abortHx, abortPlain, controlAskFail].join("\n"));
  const abortRun = runCli(["--db", dbPath, "--events", abortEvPath, "--days", "2", "--json"]);
  assert.equal(abortRun.status, 0, `ask_deadline_abort 夹具退出码异常: ${abortRun.stderr}`);
  const ja = JSON.parse(abortRun.stdout);
  assert.equal(ja.coverage.eventUnclassified, 0, "ask_deadline_abort 属已登记非失败遥测,不计未分类");
  assert.equal(ja.coverage.eventRows, 0, "ask_deadline_abort 不进执行 failover 事件");
  assert.equal(ja.coverage.eventsWithoutModel, 0, "ask_deadline_abort 缺 from 不报未归属模型事件");
  assert.equal(ja.coverage.reviewSeatEvents, 1, "仅对照 ask_fail 进入审查席记录,ask_deadline_abort 被忽略");
  assert.equal(ja.coverage.reviewSeatDuplicates, 0);
  assert.equal(ja.reviewSeats.length, 1);
  assert.equal(ja.reviewSeats[0].baseModel, "minimax-m4");
  assert.equal(ja.reviewSeats[0].askFail, 1, "对照 ask_fail 仍正常计数(证明事件文件确实被读取)");
  assert.equal(ja.reviewSeats[0].other, 0);
  assert.ok(ja.reviewSeats[0].failWeight > 5.9 && ja.reviewSeats[0].failWeight <= 6);
  assert.equal(ja.reviewSeats.some((s) => s.baseModel === "kimi-k3.1-pro"), false, "ask_deadline_abort 不得生成审查席失败行");
  assert.equal(ja.reviewSeats.some((s) => s.baseModel === "deepseek-v4.1-flash-1214"), false);

  // sessionsCapped 精度:LIMIT+1 探测——上限 1、窗口内 2 个会话 → 标截断且只取最近 1 个
  const one = runCli(["--db", dbPath, "--events", evPath, "--days", "2", "--sessions", "1", "--json"]);
  assert.equal(one.status, 0, `--sessions 1 退出码异常: ${one.stderr}`);
  const jo = JSON.parse(one.stdout);
  assert.equal(jo.coverage.sessions, 1);
  assert.equal(jo.coverage.sessionsCapped, true, "窗口内会话数超过上限才标截断");
  assert.equal(jo.coverage.taskTypesTruncated, true);
  assert.equal(jo.taskTypes["代码实现"].picks, null, "截断窗口不产出任务类型 picks");
  assert.equal(jo.taskTypes["代码实现"].pickStatus, "数据截断");

  // 极小窗口(无活跃会话)→ 显式非零退出,不崩栈
  const tiny = runCli(["--db", dbPath, "--events", evPath, "--days", "0.000000001", "--json"]);
  assert.equal(tiny.status, 1);
  assert.match(tiny.stderr, /model-score/);

  // 参数越界 → 显式拒绝(非静默)
  const badDays = runCli(["--db", dbPath, "--days", "0", "--json"]);
  assert.equal(badDays.status, 1);
  assert.match(badDays.stderr, /--days/);
  // days 上限(防超大窗口全表扫)
  const hugeDays = runCli(["--db", dbPath, "--days", "4000", "--json"]);
  assert.equal(hugeDays.status, 1);
  assert.match(hugeDays.stderr, /--days/);
  // 非整数门槛参数 → 显式拒绝
  const badSteps = runCli(["--db", dbPath, "--min-steps", "30.5", "--json"]);
  assert.equal(badSteps.status, 1);
  assert.match(badSteps.stderr, /--min-steps 必须为 ≥1 的整数/);

  // 特征会话硬顶(4000):超过后标记 taskTypesTruncated / taskTypeFeatureCapped 且 picks 全禁
  const capDbPath = path.join(tmp, "cap.db");
  const capDb = new DatabaseSync(capDbPath);
  capDb.exec(`CREATE TABLE session(id TEXT PRIMARY KEY, time_updated INTEGER, parent_id TEXT, agent TEXT);
              CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
              CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);`);
  const insCapSession = capDb.prepare("INSERT INTO session VALUES (?,?,?,?)");
  const insCapPart = capDb.prepare("INSERT INTO part VALUES (?,?,?,?,?)");
  const editData = JSON.stringify({ type: "tool", tool: "edit", state: { status: "completed" } });
  capDb.exec("BEGIN");
  for (let k = 0; k < 4001; k++) {
    insCapSession.run(`cs-${k}`, now, null, "code");
    insCapPart.run(`cp-${k}`, `cm-${k}`, `cs-${k}`, now, editData);
  }
  capDb.exec("COMMIT");
  capDb.close();
  const cappedTasks = runCli(["--db", capDbPath, "--events", evPath, "--days", "2", "--sessions", "5000", "--json"]);
  assert.equal(cappedTasks.status, 0, `特征硬顶夹具退出码异常: ${cappedTasks.stderr}`);
  const jtc = JSON.parse(cappedTasks.stdout);
  assert.equal(jtc.coverage.sessions, 4001);
  assert.equal(jtc.coverage.sessionsCapped, false);
  assert.equal(jtc.coverage.taskTypeFeatureCapped, true);
  assert.equal(jtc.coverage.taskTypesTruncated, true);
  assert.equal(jtc.taskTypes["代码实现"].sessions, 4000, "超顶溢出会话不进入任务类型分桶");
  assert.equal(jtc.taskTypes["其他"].sessions, 0, "溢出会话不得污染其他桶");
  assert.equal(jtc.taskTypes["代码实现"].picks, null);
  assert.equal(jtc.taskTypes["代码实现"].pickStatus, "数据截断");

  // shell 写命令 SQL 端到端:UDF 路径与 Node<22.13 的 JS 降级路径必须同口径(只读/建目录/echo 文本不误计)
  const shellDbPath = path.join(tmp, "shell.db");
  const shellDb = new DatabaseSync(shellDbPath);
  shellDb.exec(`CREATE TABLE session(id TEXT PRIMARY KEY, time_updated INTEGER, parent_id TEXT, agent TEXT);
                CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
                CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);`);
  const insShellSession = shellDb.prepare("INSERT INTO session VALUES (?,?,?,?)");
  const insShellMsg = shellDb.prepare("INSERT INTO message VALUES (?,?,?,?)");
  const insShellPart = shellDb.prepare("INSERT INTO part VALUES (?,?,?,?,?)");
  insShellSession.run("sw", now, null, "code");
  insShellSession.run("sr", now - 1, null, "code");
  insShellMsg.run("mw", "sw", now, JSON.stringify({ modelID: "fast-a", agent: "code" }));
  insShellMsg.run("mr", "sr", now, JSON.stringify({ modelID: "fast-a", agent: "code" }));
  const bashPart = (id, sid, mid, status, command) =>
    insShellPart.run(id, mid, sid, now, JSON.stringify({ type: "tool", tool: "bash", state: { status, input: { command } } }));
  bashPart("sp1", "sw", "mw", "completed", "Set-Content -Path a.js -Value 'x'");
  bashPart("sp2", "sw", "mw", "error", "Set-Content -Path b.js -Value 'y'"); // 未完成态不计
  bashPart("sp3", "sr", "mr", "completed", "grep apply_patch scripts/model-score.mjs");
  bashPart("sp4", "sr", "mr", "completed", "New-Item -ItemType Directory -Path tmpdir");
  bashPart("sp5", "sr", "mr", "completed", "echo \"Set-Content a.js\"");
  shellDb.close();
  for (const noUdf of ["0", "1"]) {
    const shellRun = spawnSync(process.execPath, [scriptPath, "--db", shellDbPath, "--events", evPath, "--days", "2", "--json"], {
      encoding: "utf8",
      env: { ...baseEnv, KILO_MODEL_SCORE_NO_UDF: noUdf },
    });
    assert.equal(shellRun.status, 0, `shell 夹具退出码异常(NO_UDF=${noUdf}): ${shellRun.stderr}`);
    const jsh = JSON.parse(shellRun.stdout);
    assert.equal(jsh.taskTypes["代码实现"].sessions, 1, `真实写命令会话归代码实现(NO_UDF=${noUdf})`);
    assert.equal(jsh.taskTypes["其他"].sessions, 1, `只读/建目录/echo 文本会话不误计(NO_UDF=${noUdf})`);
    assert.equal(jsh.coverage.shellWriteMode, noUdf === "1" ? "js-fallback" : "sqlite-udf", `shell 判定路径须可观测(NO_UDF=${noUdf})`);
  }
  // failover 事件读取失败（目录冒充事件文件）→ eventReadErrors>0 且 truncated=true、picks 全禁
  const errEvPath = path.join(tmp, "ev-read-error.jsonl");
  fs.mkdirSync(errEvPath, { recursive: true });
  const errRun = runCli(["--db", dbPath, "--events", errEvPath, "--days", "2", "--json"]);
  assert.equal(errRun.status, 0, `事件读失败夹具退出码异常: ${errRun.stderr}`);
  const jev = JSON.parse(errRun.stdout);
  assert.equal(jev.coverage.eventReadErrors, 1, "目录冒充事件文件应计入 eventReadErrors");
  assert.equal(jev.taskTypes["代码实现"].picks, null, "事件读失败截断窗口不产出任务类型 picks");
  assert.equal(jev.taskTypes["代码实现"].pickStatus, "数据截断");
  const errCompact = runCli(["--db", dbPath, "--events", errEvPath, "--days", "2", "--compact"]);
  assert.equal(errCompact.status, 0, `事件读失败 compact 退出码异常: ${errCompact.stderr}`);
  assert.equal(JSON.parse(errCompact.stdout).truncated, true, "事件读失败必须标 truncated");

  // ── A4（2026-12-27）：输入指纹磁盘缓存（命中逐字节一致 / 跨格式复用 / 绕过开关 / 输入变化失效）──
  assert.ok(runCli(["--help"]).stdout.includes("--no-cache"), "--help 须列出 --no-cache");
  {
    const cacheFile = path.join(tmp, "cache-nested", "score-cache.json"); // 父目录尚不存在，验证自动建目录
    const cacheEnv = { ...baseEnv, KILO_MODEL_SCORE_CACHE_FILE: cacheFile };
    delete cacheEnv.KILO_MODEL_SCORE_NO_CACHE;
    const baseArgs = ["--db", dbPath, "--events", evPath, "--days", "2"];
    const runCached = (args, env = cacheEnv) => spawnSync(process.execPath, [scriptPath, ...args], { encoding: "utf8", env });

    const r1 = runCached([...baseArgs, "--json"]);
    assert.equal(r1.status, 0, `首次缓存写异常: ${r1.stderr}`);
    assert.ok(fs.existsSync(cacheFile), "首次运行应生成缓存文件");
    const r2 = runCached([...baseArgs, "--json"]);
    assert.equal(r2.status, 0, `第二次读取异常: ${r2.stderr}`);
    assert.equal(r2.stdout, r1.stdout, "缓存命中时 --json stdout 应与首次逐字节一致（含 generatedAt）");

    // 同一缓存条目跨 --compact / 默认表格 / --json --compact 复用（无需重算）
    const rCompact = runCached([...baseArgs, "--compact"]);
    assert.equal(rCompact.status, 0, `compact 读取异常: ${rCompact.stderr}`);
    assert.equal(JSON.parse(rCompact.stdout).windowDays, 2);
    const rBoth = runCached([...baseArgs, "--json", "--compact"]);
    assert.equal(rBoth.stdout, rCompact.stdout, "同时传 --json --compact 时 compact 胜出（缓存命中同样成立）");
    const rTable = runCached(baseArgs);
    assert.equal(rTable.status, 0);
    assert.ok(rTable.stdout.startsWith("模型表现评定("), "默认表格模式命中缓存也输出表格");

    // 投毒缓存以区分「命中缓存」与「重算」：命中输出毒串，--no-cache / env 开关既不读也不写缓存
    const poisoned = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    poisoned.jsonText = "POISONED_JSON_CACHE";
    poisoned.compactText = "POISONED_COMPACT_CACHE";
    fs.writeFileSync(cacheFile, JSON.stringify(poisoned), "utf8");
    const hitPoison = runCached([...baseArgs, "--json"]);
    assert.equal(hitPoison.stdout.trim(), "POISONED_JSON_CACHE", "未变输入须命中磁盘缓存而非重算");
    const flagBypass = runCached([...baseArgs, "--json", "--no-cache"]);
    assert.equal(flagBypass.status, 0, `--no-cache 退出码异常: ${flagBypass.stderr}`);
    assert.notEqual(flagBypass.stdout.trim(), "POISONED_JSON_CACHE", "--no-cache 必须绕过缓存读取");
    assert.equal(JSON.parse(flagBypass.stdout).schemaVersion, 1);
    assert.equal(JSON.parse(fs.readFileSync(cacheFile, "utf8")).jsonText, "POISONED_JSON_CACHE", "--no-cache 不得回写缓存");
    const envBypass = runCached([...baseArgs, "--compact"], { ...cacheEnv, KILO_MODEL_SCORE_NO_CACHE: "1" });
    assert.equal(envBypass.status, 0);
    assert.notEqual(envBypass.stdout.trim(), "POISONED_COMPACT_CACHE", "KILO_MODEL_SCORE_NO_CACHE=1 必须绕过缓存读取");

    // 损坏 JSON / 跨版本 entry.v 不符：静默回退重算并覆盖为当前版本有效缓存（不崩溃、不吐毒串）
    fs.writeFileSync(cacheFile, "{corrupted-json", "utf8");
    const afterCorrupt = runCached([...baseArgs, "--json"]);
    assert.equal(afterCorrupt.status, 0, `损坏缓存回退重算退出码异常: ${afterCorrupt.stderr}`);
    assert.equal(JSON.parse(afterCorrupt.stdout).schemaVersion, 1);
    const vOld = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    assert.notEqual(vOld.v, 1, "当前缓存版本须已升级（非旧 v1）");
    fs.writeFileSync(cacheFile, JSON.stringify({ ...vOld, v: 1, jsonText: "STALE_VERSION_CACHE" }), "utf8");
    const afterOldVer = runCached([...baseArgs, "--json"]);
    assert.equal(afterOldVer.status, 0);
    assert.notEqual(afterOldVer.stdout.trim(), "STALE_VERSION_CACHE", "旧版本 v 缓存不得命中");

    // DB 文件变动 → stat 指纹变化 → 缓存立即失效；且 json_each 查询结果与无缓存基线一致（除 generatedAt）
    fs.rmSync(cacheFile, { force: true });
    const a1 = runCached([...baseArgs, "--json"]);
    assert.equal(a1.status, 0);
    assert.ok(fs.existsSync(cacheFile));
    const dbw = new DatabaseSync(dbPath);
    dbw.prepare("INSERT INTO part VALUES (?,?,?,?,?)").run(`p-cache-${Date.now()}`, msgFast, "s1", now + 50, JSON.stringify({ type: "step-finish", tokens: { input: 10, cache: { read: 0 } }, time: { elapsed: 1000 } }));
    dbw.close();
    const a2 = runCached([...baseArgs, "--json"]);
    assert.equal(a2.status, 0);
    assert.notEqual(a2.stdout, a1.stdout, "DB 内容变化必须使旧缓存失效");
    const baseline = runCli([...baseArgs, "--json"]);
    assert.equal(baseline.status, 0);
    // EWMA 衰减权重随各自 Date.now() 的 nowMs 毫秒级漂移（跨两次独立进程不可按浮点恒等比），
    // 改为比对不受时间衰减影响的离散行数/计数/覆盖/状态字段——json_each 须取回完全相同的行集合。
    const discreteOf = (o) => ({
      coverage: o.coverage,
      picksBest: Object.fromEntries(Object.entries(o.picks).map(([k, p]) => [k, p.best])),
      models: o.models.map((m) => ({
        model: m.model, steps: m.steps, p50: m.speed.p50Ms, p90: m.speed.p90Ms,
        status: m.status, qTotal: m.quality.total, qPass: m.quality.pass, qCond: m.quality.cond, qFail: m.quality.fail,
      })),
      taskTypes: Object.fromEntries(Object.entries(o.taskTypes).map(([k, v]) => [k, { sessions: v.sessions, steps: v.steps, status: v.pickStatus }])),
    });
    assert.deepEqual(discreteOf(JSON.parse(a2.stdout)), discreteOf(JSON.parse(baseline.stdout)), "json_each 查询取回的行/计数须与无缓存基线完全一致");

    // 路径写法缓存键回归（2026-12-27 查漏补缺）：result.db/result.events 原样回显 --db/--events 原始字符串；
    // 两个 path.resolve 相同（同一文件）但原始字符串不同的写法不得共享缓存键（否则后跑者回显前者的路径字符串）。
    fs.rmSync(cacheFile, { force: true });
    const absRun = runCached([...baseArgs, "--json"]);
    assert.equal(absRun.status, 0, `绝对路径缓存写入异常: ${absRun.stderr}`);
    assert.equal(JSON.parse(absRun.stdout).db, dbPath);
    const absEntry = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    absEntry.jsonText = "POISON_PATH_SPELLING_CACHE";
    fs.writeFileSync(cacheFile, JSON.stringify(absEntry), "utf8");
    const altDb = `${tmp}${path.sep}.${path.sep}${path.basename(dbPath)}`;
    const altEv = `${tmp}${path.sep}.${path.sep}${path.basename(evPath)}`;
    assert.ok(altDb !== dbPath && path.resolve(altDb) === path.resolve(dbPath), "回归夹具须满足原始字符串不同但 path.resolve 相同");
    const altRun = runCached(["--db", altDb, "--events", altEv, "--days", "2", "--json"]);
    assert.equal(altRun.status, 0, `等价路径异写法运行异常: ${altRun.stderr}`);
    assert.notEqual(altRun.stdout.trim(), "POISON_PATH_SPELLING_CACHE", "path.resolve 相同但原始路径字符串不同不得命中旧缓存");
    const jAlt = JSON.parse(altRun.stdout);
    assert.equal(jAlt.db, altDb, "缓存/输出回显的 db 字段必须是本次调用的原始 --db 字符串");
    assert.equal(jAlt.events, altEv, "缓存/输出回显的 events 字段必须是本次调用的原始 --events 字符串");
    // 原始字符串完全相同的再次调用仍应命中缓存（不误伤正常缓存复用）
    jAlt.db = "SENTINEL_SAME_RAW";
    const sameEntry = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    sameEntry.jsonText = JSON.stringify(jAlt);
    fs.writeFileSync(cacheFile, JSON.stringify(sameEntry), "utf8");
    const hitSame = runCached(["--db", altDb, "--events", altEv, "--days", "2", "--json"]);
    assert.equal(JSON.parse(hitSame.stdout).db, "SENTINEL_SAME_RAW", "原始路径字符串相同时缓存命中复用正常生效");
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log("[test-model-score] cli-smoke passed");
