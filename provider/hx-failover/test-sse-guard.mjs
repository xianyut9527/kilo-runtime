// SSE 守卫（sseGuard）回归：假 fetch 注入 200 + SSE 流内 error 帧等形态，
// 驱动真实 dist 代码路径（含 SDK 解析层）。覆盖（对照 2026-12-11 图纸裁决修订）：
//   - 流内 error 帧 → 守卫终止 + 可重试错误直达 Kilo 会话级重试语义；
//   - 同 chunk 内 error+[DONE] 先检后转（不先透传让 SDK 消费出终局）；
//   - EOF 无换行尾 error 帧冲刷检测（残流不漏检）；
//   - CRLF 行尾、跨 chunk 分帧 error 均命中；
//   - content 内嵌 error JSON 文本零误报（转义形态无顶层 error 键）；
//   - 正常流字节保真（复杂帧+CRLF+注释行）完整消费；
//   - 守卫 × reasoningGate relay 泵组合（gate 替换流也流经守卫）；
//   - failover-events 落 sse_error_frame（code/type 分类，无 message 原文）；
//   - sseGuard:false 显式关闭 → 回到「SDK 忽略 error 帧」的透传基线（问题存在性锁定）。
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, readFile } from "node:fs/promises";

const dataDir = await mkdtemp(join(tmpdir(), "hx-sseguard-test-"));
process.env.XDG_DATA_HOME = dataDir;

const { createHxFailover } = await import(new URL("./dist/index.js", import.meta.url).href);

const results = [];
function check(name, ok) {
  results.push([name, ok]);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
}

const enc = new TextEncoder();
function streamOf(chunks) {
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(enc.encode(chunks[i++]));
      else controller.close();
    },
  });
}
function sseResponse(body) {
  return new Response(typeof body === "string" ? streamOf([body]) : body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}
const contentFrame = (text) => `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant", content: text } }] })}\n\n`;
const finishFrame = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { completion_tokens: 9 } })}\n\n`;
const doneFrame = "data: [DONE]\n\n";
const errorFrame = (code) => `data: ${JSON.stringify({ error: { code, type: "rate_limit_error" } })}\n\n`;

async function consume(stream) {
  let text = "";
  for await (const part of stream) {
    if (part.type === "text-delta") text += part.delta ?? part.textDelta ?? "";
  }
  return text;
}
async function consumeExpectError(stream) {
  try { await consume(stream); return { ok: true }; }
  catch (err) { return { ok: false, err }; }
}
const retryable = (err) =>
  err?.isRetryable === true ||
  /SSE 流(内|尾)错误帧/.test(String(err?.message ?? "")) ||
  /Failed to process successful response/i.test(String(err?.message ?? ""));

async function makeStream(fetchFn, extra = {}) {
  const provider = createHxFailover({
    name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fetchFn,
    failover: { chain: { models: [] } }, ...extra,
  });
  return provider.languageModel("kimi-k2.6").doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    includeRawChunks: false,
  }).then((r) => r.stream);
}

// ── 1. 流内 error 帧 → 终止 + 可重试错误（守卫核心职责）────────────────────
{
  const stream = await makeStream(async () =>
    sseResponse(contentFrame("半截正文") + errorFrame(429) + doneFrame));
  const { ok, err } = await consumeExpectError(stream);
  check("error-frame-terminated :", !ok && retryable(err));
}

// ── 2. 同 chunk 内 error + [DONE] 先检后转（不得让 SDK 先消费出终局）───────
{
  const stream = await makeStream(async () =>
    sseResponse(contentFrame("x") + errorFrame(429) + doneFrame));
  const { ok, err } = await consumeExpectError(stream);
  check("error-with-done-rejected :", !ok && retryable(err));
}

// ── 3. EOF 无换行尾 error 帧 → 冲刷检测（残流不漏检→不假成功）────────────
{
  const stream = await makeStream(async () =>
    sseResponse(contentFrame("x") + `data: ${JSON.stringify({ error: { code: 503 } })}`));
  const { ok, err } = await consumeExpectError(stream);
  check("eof-flush-detected       :", !ok && retryable(err));
}

// ── 4. CRLF 行尾 error 帧命中（\r 由 trim 处理）──────────────────────────
{
  const crlf = `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant", content: "x" } }] })}\r\n\r\n` +
    `data: ${JSON.stringify({ error: { code: 429 } })}\r\n\r\ndata: [DONE]\r\n\r\n`;
  const stream = await makeStream(async () => sseResponse(crlf));
  const { ok, err } = await consumeExpectError(stream);
  check("crlf-error-detected      :", !ok && retryable(err));
}

// ── 5. 跨 chunk 分帧 error（键名拆两半，行缓冲拼回后命中）──────────────────
{
  const whole = errorFrame(429);
  const stream = await makeStream(async () =>
    sseResponse(streamOf([contentFrame("x"), whole.slice(0, 9), whole.slice(9), doneFrame])));
  const { ok, err } = await consumeExpectError(stream);
  check("split-chunk-detected     :", !ok && retryable(err));
}

// ── 6. content 内嵌 error JSON 文本零误报（模型正文输出含 error 字样）──────
{
  const embedded = JSON.stringify({
    choices: [{ delta: { role: "assistant", content: `工具返回 {"error": "未找到资源"} 请处理` } }],
  });
  const stream = await makeStream(async () =>
    sseResponse(contentFrame("前文") + `data: ${embedded}\n\n` + finishFrame + doneFrame));
  const text = await consume(stream).catch(() => null);
  check("embedded-error-no-false-positive :", text !== null && text.includes("前文") && text.includes("未找到资源"));
}

// ── 7. 正常流字节保真：复杂帧（CRLF+注释行+空行）完整消费──────────────────
{
  const body = `: keep-alive 注释行\n\n` +
    `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant", content: "第一段" } }] })}\r\n\r\n` +
    `\n` +
    `data: ${JSON.stringify({ choices: [{ delta: { content: "第二段" } }] })}\n\n` +
    finishFrame + doneFrame;
  const stream = await makeStream(async () => sseResponse(streamOf([body.slice(0, 20), body.slice(20)])));
  const text = await consume(stream).catch(() => null);
  check("passthrough-fidelity     :", text !== null && text.includes("第一段") && text.includes("第二段"));
}

// ── 8. 守卫 × reasoningGate relay 泵组合（gate 替换流也流经守卫）───────────
{
  const reasoning = `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "思考中" } }] })}\n\n`;
  const stream = await makeStream(async () =>
    sseResponse(streamOf([reasoning, contentFrame("半截"), errorFrame(500), doneFrame])), { reasoningGate: true });
  const { ok, err } = await consumeExpectError(stream);
  check("gate-relay-guarded       :", !ok && retryable(err));
}

// ── 9. failover-events 落 sse_error_frame：code 分类 + 无 message 原文──────
// logFailover 是异步写队列（fire-and-forget），落盘在事件循环内滞后于用例完成——轮询等待。
{
  const eventsPath = join(dataDir, "kilo", "failover-events.jsonl");
  let raw = null;
  for (let i = 0; i < 60 && raw === null; i++) {
    raw = await readFile(eventsPath, "utf8").catch(() => null);
    if (raw === null) await new Promise((r) => setTimeout(r, 50));
  }
  check("event-file-flushed       :", raw !== null);
  const events = (raw ?? "").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const hits = events.filter((e) => e.action === "sse_error_frame");
  check("event-sse-error-frame    :", hits.length >= 5 && hits.some((e) => e.code === "429") && hits.some((e) => e.via === "guard_eof"));
  check("event-no-message-leak    :", hits.every((e) => !("message" in e) && !(e.error && /原文|content|半截/.test(String(e.error)))));
}

// ── 10. sseGuard:false 显式关闭 → 透传基线（SDK 忽略 error 帧的假成功存在性锁定）──
{
  const stream = await makeStream(async () =>
    sseResponse(contentFrame("半截正文") + errorFrame(429) + finishFrame + doneFrame), { sseGuard: false });
  const text = await consume(stream).catch(() => null);
  check("guard-disabled-baseline  :", text !== null && text.includes("半截正文"));
}

// ── 汇总 ────────────────────────────────────────────────────────────────
const failed = results.filter(([, ok]) => !ok);
console.log(failed.length === 0 ? `ALL ${results.length} PASS` : `FAILED: ${failed.length}/${results.length}`);
process.exit(failed.length === 0 ? 0 : 1);
