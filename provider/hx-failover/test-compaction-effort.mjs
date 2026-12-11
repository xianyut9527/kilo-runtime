#!/usr/bin/env node
// 压缩 effort clamp 独立回归（provider/hx-failover，裸 node；先 npm run build）。
// 与 test-failover.mjs 分离：本文件只覆盖 options.compactionEffort 的判定边界与遥测，
// 不改动巨型测试的 PASS 计数门槛。
//
// 2026-12-10 重做依据（真实请求取证，kilo.exe 7.8.40 + 本地 fetch 桩）：
//   真实压缩请求是 streaming（stream=true）、max_tokens 由预算公式可到 32000、
//   无 tools，system 消息含 "You are a context summarization agent."，user 消息含
//   "Here is the conversation so far:" + "Create a new anchored summary"。
// 旧守卫（stream!==true && max_tokens<=8192）对真实形态永不命中；本套件锁定新口径。
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.XDG_DATA_HOME = await mkdtemp(join(tmpdir(), "hx-compaction-effort-"));
const testDataHome = process.env.XDG_DATA_HOME;
const { createHxFailover } = await import(new URL("./dist/index.js", import.meta.url).href);

try {
const MODEL = "deepseek-v4.1-flash-1017";
const GENERIC_SYSTEM =
  "You are Kilo, a highly skilled software engineer with extensive knowledge in many programming languages, frameworks, design patterns, and best practices.\n\n# Code\n\n- When making changes to code, always consider the context in which the code is being used.";
const COMPACTION_SYSTEM =
  `${GENERIC_SYSTEM}\nYou are a context summarization agent. You are given a conversation between a user and an agent. Your goal is to produce a structured summary matching the format specified so another coding agent can continue the work.\n\nAlways follow the exact output structure requested by the user prompt. Keep every section, preserve exact file paths and identifiers when known, and prefer terse bullets over paragraphs.\n\nDo not continue the conversation. Do not respond to any questions in the conversation. Only output the structured summary in the exact format requested by the user prompt. Respond in the same language as the conversation.\n`;
const COMPACTION_USER =
  "Here is the conversation so far:\n\n<conversation>\n[User]: \"Summarize this session\"\n\n[Assistant]: probe summary ok\n</conversation>\n\nCreate a new anchored summary from the conversation history in the <conversation> tags above so another coding agent can continue the work.\n\nOutput exactly the Markdown structure shown inside <template> and keep the section order unchanged.\n<template>\n## Objective\n## Important Details\n## Work State\n## Next Move\n## Relevant Files\n</template>";
const TITLE_SYSTEM =
  "Summarize what was done in this conversation. Write like a pull request description.\nRules:\n- 2-3 sentences max\n- Do not mention running tests, builds, or other validation steps";

let pass = 0;
let fail = 0;
const t = (name, ok, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " :: " + detail : ""}`);
};

function completionResponse() {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: MODEL,
      choices: [
        { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function completionSse() {
  const base = { id: "chatcmpl-test", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: MODEL };
  const sse = [
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
}

// 返回 SDK 实际出站 body（JSON 解析后）。
// stream=true 走真实 doStream（Kilo 生产路径）；false 走 doGenerate（兼容旧形态）。
async function outbound({
  maxOutputTokens,
  text,
  system,
  tools,
  reasoningEffort = null,
  compactionEffort = "low",
  stream = true,
}) {
  const bodies = [];
  const options = {
    name: "hx",
    baseURL: "https://stub.local/v1",
    apiKey: "stub",
    failover: { chain: { models: [] } },
    fetch: async (_input, init) => {
      bodies.push(JSON.parse(init.body));
      return stream ? completionSse() : completionResponse();
    },
  };
  if (compactionEffort !== null) options.compactionEffort = compactionEffort;
  const provider = createHxFailover(options);
  const model = provider.languageModel(MODEL);
  const prompt = [];
  if (system !== undefined) prompt.push({ role: "system", content: [{ type: "text", text: system }] });
  prompt.push({ role: "user", content: [{ type: "text", text }] });
  const call = {
    prompt,
    maxOutputTokens,
    ...(tools ? { tools } : {}),
    ...(reasoningEffort == null ? {} : { providerOptions: { openaiCompatible: { reasoningEffort } } }),
  };
  if (stream) {
    const result = await model.doStream(call);
    for await (const _part of result.stream) { /* 消费完，确保请求已发出 */ }
  } else {
    await model.doGenerate(call);
  }
  if (bodies.length !== 1) throw new Error(`expected 1 outbound request, got ${bodies.length}`);
  return bodies[0];
}

const tools = [{
  type: "function",
  name: "read_file",
  description: "read a file",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
}];

// ── 1. 真实压缩形态：streaming + max_tokens=32000 + 无 tools + 无显式 effort ──
const realStream = await outbound({
  maxOutputTokens: 32000,
  system: COMPACTION_SYSTEM,
  text: COMPACTION_USER,
});
t("real streaming compaction (32000) → clamped low",
  realStream.reasoning_effort === "low" && realStream.stream === true && realStream.tools === undefined,
  JSON.stringify({ effort: realStream.reasoning_effort, stream: realStream.stream, max: realStream.max_tokens }));

// ── 2. 非流式旧形态（同一提示词）也要命中 ──────────────────────────────────
const realNonStream = await outbound({
  maxOutputTokens: 32000,
  system: COMPACTION_SYSTEM,
  text: COMPACTION_USER,
  stream: false,
});
t("real non-stream compaction (32000) → clamped low",
  realNonStream.reasoning_effort === "low" && realNonStream.stream === undefined,
  JSON.stringify({ effort: realNonStream.reasoning_effort, stream: realNonStream.stream }));

// ── 3. 小预算流式（4k 上下文夹具实测 1024）也要命中 ───────────────────────
const smallBudget = await outbound({
  maxOutputTokens: 1024,
  system: COMPACTION_SYSTEM,
  text: COMPACTION_USER,
});
t("streaming compaction with 1024 budget → clamped low",
  smallBudget.reasoning_effort === "low",
  JSON.stringify(smallBudget.reasoning_effort));

// ── 4. 强信号优先：即使带 tools 也命中（未来 Kilo 给压缩位加工具）─────────
const withTools = await outbound({
  maxOutputTokens: 32000,
  system: COMPACTION_SYSTEM,
  text: COMPACTION_USER,
  tools,
});
t("compaction prompt + tools → still clamped",
  withTools.reasoning_effort === "low" && Array.isArray(withTools.tools) && withTools.tools.length === 1,
  JSON.stringify({ effort: withTools.reasoning_effort, tools: withTools.tools?.length }));

// ── 5. 普通 code 请求（带 tools、大预算、generic system）零接触 ────────────
const normal = await outbound({
  maxOutputTokens: 32000,
  system: GENERIC_SYSTEM,
  text: "Fix the failing unit test in src/parser.js",
  tools,
});
t("normal tool request (32000) → untouched",
  normal.reasoning_effort === undefined && normal.stream === true,
  JSON.stringify(normal.reasoning_effort));

// ── 6. 提示词被用户粘进 user 消息：system 无标记 → 不命中 ─────────────────
const pastedInUser = await outbound({
  maxOutputTokens: 777,
  system: GENERIC_SYSTEM,
  text: COMPACTION_SYSTEM,
});
t("compaction prompt pasted in user message → untouched",
  pastedInUser.reasoning_effort === undefined && pastedInUser.max_tokens === 777,
  JSON.stringify(pastedInUser.reasoning_effort));

// ── 7. 标题/摘要后台短请求（含 summary 关键词、无 tools）不命中 ───────────
const title = await outbound({
  maxOutputTokens: 512,
  system: TITLE_SYSTEM,
  text: "Summarize what was done in this conversation.",
});
t("short title/summary request → untouched",
  title.reasoning_effort === undefined,
  JSON.stringify(title.reasoning_effort));

// ── 8. 普通长文摘要（无真实压缩模板）不降档，只记 near-miss ─────────────
const largeHeuristicText = `Please summarize this conversation.\n${"context filler ".repeat(1500)}`;
const largeHeuristic = await outbound({
  maxOutputTokens: 32000,
  text: largeHeuristicText,
});
t("large user summary without compaction marker → untouched (quality guard)",
  largeHeuristic.reasoning_effort === undefined,
  JSON.stringify({ effort: largeHeuristic.reasoning_effort, chars: largeHeuristicText.length }));

// ── 9. 大段但无 summary 关键词 → 不命中 ───────────────────────────────────
const largeNoKeywordText = "x".repeat(25000);
const largeNoKeyword = await outbound({ maxOutputTokens: 32000, text: largeNoKeywordText });
t("large no-keyword request → untouched",
  largeNoKeyword.reasoning_effort === undefined,
  JSON.stringify(largeNoKeyword.reasoning_effort));

// ── 10. 大段摘要但缺 conversation/session 语境 → 不命中 ───────────────────
const largeNoContextText = `Please summarize this.\n${"x".repeat(25000)}`;
const largeNoContext = await outbound({ maxOutputTokens: 32000, text: largeNoContextText });
t("large summary without conversation context → untouched",
  largeNoContext.reasoning_effort === undefined,
  JSON.stringify(largeNoContext.reasoning_effort));

// ── 11. 启发式预算上限：max_tokens > 65536 不命中（防误伤超长普通请求）────
const hugeBudget = await outbound({
  maxOutputTokens: 100000,
  text: largeHeuristicText,
});
t("heuristic rejects max_tokens > 65536 → untouched",
  hugeBudget.reasoning_effort === undefined,
  JSON.stringify({ effort: hugeBudget.reasoning_effort, max: hugeBudget.max_tokens }));

// ── 11b. user 模板锚点跨超长 conversation 仍命中（system 无强标记）─────────
const longUserCompaction = await outbound({
  maxOutputTokens: 32000,
  system: GENERIC_SYSTEM,
  text: `Here is the conversation so far:\n\n<conversation>\n${"x".repeat(30000)}\n</conversation>\n\nCreate a new anchored summary from the conversation history in the <conversation> tags above so another coding agent can continue the work.`,
});
t("user template anchor works across 30k-char conversation (system unmarked)",
  longUserCompaction.reasoning_effort === "low",
  JSON.stringify({ effort: longUserCompaction.reasoning_effort, chars: longUserCompaction.messages?.length }));

// ── 12. 缺省关闭：不配 options.compactionEffort 时零接触 ─────────────────
const off = await outbound({
  maxOutputTokens: 32000,
  system: COMPACTION_SYSTEM,
  text: COMPACTION_USER,
  compactionEffort: null,
});
t("option absent → untouched", off.reasoning_effort === undefined, JSON.stringify(off.reasoning_effort));

// ── 13. 可配置：非 low 档位原样执行 ──────────────────────────────────────
const medium = await outbound({
  maxOutputTokens: 32000,
  system: COMPACTION_SYSTEM,
  text: COMPACTION_USER,
  compactionEffort: "medium",
});
t("configurable effort=medium", medium.reasoning_effort === "medium", JSON.stringify(medium.reasoning_effort));

// ── 14. 已在目标档：不改写，但记 near-miss（already_at_effort）────────────
const alreadyLow = await outbound({
  maxOutputTokens: 32000,
  system: COMPACTION_SYSTEM,
  text: COMPACTION_USER,
  reasoningEffort: "low",
});
t("already low → body unchanged", alreadyLow.reasoning_effort === "low", JSON.stringify(alreadyLow.reasoning_effort));

// 近失配遥测是 fire-and-forget 队列；等一拍再读日志。
await new Promise((resolve) => setTimeout(resolve, 150));

const logText = await readFile(join(process.env.XDG_DATA_HOME, "kilo", "failover-events.jsonl"), "utf8");
const events = logText.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
const clamps = events.filter((e) => e.action === "compaction_effort_clamped");
const nearMisses = events.filter((e) => e.action === "compaction_effort_near_miss");

t("telemetry clamp events present", clamps.length >= 6, `${clamps.length} events`);
t("clamp telemetry carries signal/shape/model",
  clamps.every((e) => e.model === MODEL && typeof e.signal === "string" && typeof e.to === "string"
    && typeof e.textChars === "number" && typeof e.messages === "number"),
  JSON.stringify(clamps[0] ?? null));
t("real streaming clamp signal = system_prompt",
  clamps.some((e) => e.signal === "system_prompt" && e.stream === true && e.maxTokens === 32000 && e.from === null),
  JSON.stringify(clamps.find((e) => e.signal === "system_prompt" && e.stream === true) ?? null));
t("unmarked large summary is near-miss, never clamp signal",
  !clamps.some((e) => e.signal === "large_summary_heuristic") &&
  nearMisses.some((e) => e.reason === "large_summary_no_marker" && e.textChars === largeHeuristicText.length),
  JSON.stringify({ signals: clamps.map((e) => e.signal), nearMisses: nearMisses.map((e) => e.reason) }));
t("user template clamp signal recorded",
  clamps.some((e) => e.signal === "user_prompt"),
  JSON.stringify([...new Set(clamps.map((e) => e.signal))]));
t("near-miss reasons recorded",
  ["already_at_effort", "small_summary_no_marker", "large_no_summary_keyword", "large_summary_no_context", "large_summary_no_marker", "max_tokens_out_of_range"]
    .every((reason) => nearMisses.some((e) => e.reason === reason)),
  JSON.stringify([...new Set(nearMisses.map((e) => e.reason))]));

// 隐私：遥测只落形状，不落提示词正文（压缩负载是大段会话，原样落盘不可接受）
t("telemetry contains no prompt text",
  !logText.includes("context summarization agent")
    && !logText.includes("Here is the conversation so far")
    && !logText.includes("context filler"),
  "log length=" + logText.length);

// 近失配节流：同 model+reason 10 分钟内重复请求只记一条
const beforeTitle = nearMisses.filter((e) => e.reason === "small_summary_no_marker").length;
await outbound({ maxOutputTokens: 512, system: TITLE_SYSTEM, text: "Summarize what was done in this conversation." });
await new Promise((resolve) => setTimeout(resolve, 150));
const afterEvents = (await readFile(join(process.env.XDG_DATA_HOME, "kilo", "failover-events.jsonl"), "utf8"))
  .split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
const afterTitle = afterEvents.filter((e) => e.action === "compaction_effort_near_miss" && e.reason === "small_summary_no_marker").length;
t("near-miss throttled (same model+reason)", afterTitle === beforeTitle, `${beforeTitle} -> ${afterTitle}`);

console.log(`\n[test-compaction-effort] ${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
} finally {
  await rm(testDataHome, { recursive: true, force: true });
}
