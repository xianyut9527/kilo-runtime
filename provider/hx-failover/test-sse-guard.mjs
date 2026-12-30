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
//   - sseGuard:false / {enabled:false} 显式关闭 → 回到「SDK 忽略 error 帧」的透传基线（问题存在性锁定）；
//   - content-type charset 变体仍激活；无换行超限残段 fail-closed；大 chunk 多短行不误杀；
//   - "error" : 空白锚形态；CR-only 行终止；event: error 事件；行首 BOM；UTF-8 跨 chunk；
//     中途 cancel 竞态；非流式 JSON 契约；
//   - 三审补强：Unicode 转义键 \u0065rror、多行 data 聚合（含 EOF 未终结）、event 字段重复 last-wins。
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
      if (i < chunks.length) controller.enqueue(typeof chunks[i] === "string" ? enc.encode(chunks[i++]) : chunks[i++]);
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
  /SSE 流(内|尾)错误帧|event/.test(String(err?.message ?? "")) ||
  /Failed to process successful response/i.test(String(err?.message ?? ""));
async function eventCount() {
  const raw = await readFile(join(dataDir, "kilo", "failover-events.jsonl"), "utf8").catch(() => "");
  return raw.split(/\r?\n/).filter(Boolean).length;
}
async function guardLimitCount() {
  const raw = await readFile(join(dataDir, "kilo", "failover-events.jsonl"), "utf8").catch(() => "");
  return raw.split(/\r?\n/).filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((e) => e && e.action === "sse_guard_line_limit").length;
}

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

// ── 4. CRLF 行尾 error 帧命中（LINE_BREAK 按 \r\n 拆分）──────────────────────────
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
  check("event-model-attribution  :", hits.every((e) => e.from === "kimi-k2.6"));
  check("event-no-message-leak    :", hits.every((e) => !("message" in e) && !(e.error && /原文|content|半截/.test(String(e.error)))));
}

// ── 10. sseGuard:false 显式关闭 → 透传基线（SDK 忽略 error 帧的假成功存在性锁定）──
{
  const stream = await makeStream(async () =>
    sseResponse(contentFrame("半截正文") + errorFrame(429) + finishFrame + doneFrame), { sseGuard: false });
  const text = await consume(stream).catch(() => null);
  check("guard-disabled-baseline  :", text !== null && text.includes("半截正文"));
}

// ── 10b. sseGuard:{enabled:false} 对象形态关闭 → 与 false 同语义 ──────────
{
  const stream = await makeStream(async () =>
    sseResponse(contentFrame("半截正文") + errorFrame(429) + finishFrame + doneFrame), { sseGuard: { enabled: false } });
  const text = await consume(stream).catch(() => null);
  check("guard-object-disabled     :", text !== null && text.includes("半截正文"));
}

// ── 10c. content-type 带参数（charset）仍激活守卫 ─────────────────────────
{
  const stream = await makeStream(async () =>
    new Response(streamOf([contentFrame("x") + errorFrame(429) + doneFrame]), {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    }));
  const { ok, err } = await consumeExpectError(stream);
  check("charset-variant-guarded  :", !ok && retryable(err));
}

// ── 11. 无换行超限残段 → fail-closed（静默停检=检测绕过面，终审必修）──────
{
  const giant = "data: " + "a".repeat((1 << 20) + 4096); // 无换行，可藏 error 帧
  const stream = await makeStream(async () =>
    sseResponse(streamOf([contentFrame("x"), giant + "\n\n", doneFrame])));
  const { ok, err } = await consumeExpectError(stream);
  check("line-limit-fail-closed  :", !ok && retryable(err));
}

// ── 11b. 大 chunk 多短行（总量 >1MB）不得误杀（限长只针对无换行残段）──────
{
  const many = Array.from({ length: 4000 }, (_, i) =>
    `data: ${JSON.stringify({ choices: [{ delta: { content: `分段${i}号` } }] })}\n\n`).join("");
  const stream = await makeStream(async () => sseResponse(streamOf([many, finishFrame, doneFrame])));
  const text = await consume(stream).catch(() => null);
  check("big-multiline-chunk-ok  :", text !== null && text.includes("分段0号") && text.includes("分段3999号"));
}

// ── 12. 键旁空白形态 "error" :（一律 JSON.parse，空白无关）──────────────────
{
  const frame = 'data: {"error" : {"code": 429, "type": "rate_limit_error"}}\n\n';
  const stream = await makeStream(async () =>
    sseResponse(contentFrame("x") + frame + doneFrame));
  const { ok, err } = await consumeExpectError(stream);
  check("anchor-whitespace-form  :", !ok && retryable(err));
}

// ── 13. CR-only 行终止（SSE 规范允许，不得退化为 EOF 兜底）────────────────
{
  const f = (o) => `data: ${JSON.stringify(o)}\r\r`;
  const stream = await makeStream(async () =>
    sseResponse(f({ choices: [{ delta: { content: "x" } }] }) + f({ error: { code: 429 } }) + "data: [DONE]\r\r"));
  const { ok, err } = await consumeExpectError(stream);
  check("cr-only-terminators     :", !ok && retryable(err));
}

// ── 14. UTF-8 多字节序列跨 chunk：检测解码正确 + 转发字节保真 ─────────────
{
  const frame = `data: ${JSON.stringify({ choices: [{ delta: { content: "🚀ok" } }] })}\n\n`;
  const bytes = enc.encode(frame);
  const cut = bytes.indexOf(0xf0) + 2; // 切在 4 字节 emoji 序列中间
  const parts = [bytes.slice(0, cut), bytes.slice(cut)];
  {
    const stream = await makeStream(async () => sseResponse(streamOf([...parts, finishFrame, doneFrame])));
    const text = await consume(stream).catch(() => null);
    check("utf8-split-fidelity     :", text !== null && text.includes("🚀ok"));
  }
  {
    const stream = await makeStream(async () => sseResponse(streamOf([...parts, errorFrame(429), doneFrame])));
    const { ok, err } = await consumeExpectError(stream);
    check("utf8-split-error-kept   :", !ok && retryable(err));
  }
}

// ── 15. 非流式 200+JSON error → SDK 抛可重试错（无假成功，契约锁定防升级漂移）──
{
  const provider = createHxFailover({
    name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub",
    fetch: async () => new Response(JSON.stringify({ error: { code: 429, message: "rate limited" } }), {
      status: 200, headers: { "content-type": "application/json" },
    }),
    failover: { chain: { models: [] } },
  });
  let threw = null;
  try {
    await provider.languageModel("kimi-k2.6").doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }] });
  } catch (err) { threw = err; }
  check("json-error-throws-retryable :", threw !== null && (threw.isRetryable === true || /JSON/i.test(String(threw.message ?? ""))));
}

// ── 13b. event: error 事件（无顶层 error 键的 data）→ 命中 ────────────────
{
  const body = contentFrame("x") + "event: error\n" + `data: ${JSON.stringify({ message: "upstream failed" })}\n\n` + doneFrame;
  const stream = await makeStream(async () => sseResponse(body));
  const { ok, err } = await consumeExpectError(stream);
  check("event-error-line         :", !ok && retryable(err));
}

// ── 13c. 行首 BOM（U+FEFF）不被当作字段名 → 仍命中 ───────────────────────
{
  const body = contentFrame("x") + "\uFEFF" + errorFrame(429) + doneFrame;
  const stream = await makeStream(async () => sseResponse(body));
  const { ok, err } = await consumeExpectError(stream);
  check("bom-leading-frame        :", !ok && retryable(err));
}

// ── 13e. Unicode 转义键 "\u0065rror"（JSON.parse 还原为 error）→ 命中 ─────
{
  const body = contentFrame("x") + 'data: {"\\u0065rror":{"code":429,"type":"rate_limit_error"}}\n\n' + doneFrame;
  const stream = await makeStream(async () => sseResponse(body));
  const { ok, err } = await consumeExpectError(stream);
  check("escaped-key-detected     :", !ok && retryable(err));
}

// ── 13f. 多行 data 拼接成合法 error JSON（逐行独立判定会漏检）→ 命中 ──────
{
  const body = contentFrame("x") + 'data: {"error":\ndata: {"code":429}}\n\n' + doneFrame;
  const stream = await makeStream(async () => sseResponse(body));
  const { ok, err } = await consumeExpectError(stream);
  check("multiline-data-detected  :", !ok && retryable(err));
}

// ── 13g. event 字段重复（ping 后 error）→ last-wins 命中 guard_event ──────
{
  const body = contentFrame("x") + "event: ping\nevent: error\n" + 'data: {"message":"boom"}\n\n' + doneFrame;
  const stream = await makeStream(async () => sseResponse(body));
  const { ok, err } = await consumeExpectError(stream);
  check("repeated-event-last-wins :", !ok && retryable(err));
}

// ── 13h. EOF 时多行 error JSON 未终结（无空行）→ 冲刷聚合后命中 ──────────
{
  const body = contentFrame("x") + 'data: {"error":\ndata: {"code":430}}';
  const stream = await makeStream(async () => sseResponse(body));
  const { ok, err } = await consumeExpectError(stream);
  check("eof-multiline-detected   :", !ok && retryable(err));
}

// ── 13i. CRLF 恰跨 chunk 拆分（\r 尾\|\n 首）+ 多行 error JSON → 命中 ────
// 四审高危：尾孤立 \r 必须留缓冲待下 chunk 判定，不得提前派发清块。
{
  const parts = ['data: {"error":', "\r", '\ndata: {"code":429}}\r\n\r\n', doneFrame];
  const stream = await makeStream(async () => sseResponse(streamOf(parts)));
  const { ok, err } = await consumeExpectError(stream);
  check("crlf-split-chunk-multiline :", !ok && retryable(err));
}

// ── 13j. 尾 \r 后接非 \n → 按 CR 单独终止（延迟分支直接实测）──────────────
{
  const parts = [`data: ${JSON.stringify({ error: { code: 429 } })}` + "\r", "\r", doneFrame];
  const stream = await makeStream(async () => sseResponse(streamOf(parts)));
  const { ok, err } = await consumeExpectError(stream);
  check("cr-pending-then-cr-terminated :", !ok && retryable(err));
}

// ── 13k. EOF 剥尾 \r：无换行 error 帧以 \r 结尾仍命中 ────────────────────
{
  const body = contentFrame("x") + `data: ${JSON.stringify({ error: { code: 431 } })}` + "\r";
  const stream = await makeStream(async () => sseResponse(body));
  const { ok, err } = await consumeExpectError(stream);
  check("eof-trailing-cr-detected :", !ok && retryable(err));
}

// ── 13l. EOF 时缓冲仅剩 "\r" → 剥除后空派发 no-op，正常 close ────────────
{
  const stream = await makeStream(async () => sseResponse(contentFrame("x") + finishFrame + "\r"));
  const text = await consume(stream).catch(() => null);
  check("eof-cr-only-empty-close :", text !== null && text.includes("x"));
}

// ── 13m. 残留尾 \r 挂起期间 cancel → 不再 dispatch/close/error，不崩溃 ────
{
  await new Promise((r) => setTimeout(r, 200));
  const before = await eventCount();
  const stream = await makeStream(async () =>
    sseResponse(streamOf([contentFrame("a") + "\r"]))); // 尾 \r 延迟驻留 lineBuf
  const reader = stream.getReader();
  await reader.read();
  await reader.cancel().catch(() => {});
  await new Promise((r) => setTimeout(r, 120));
  const after = await eventCount();
  const next = await reader.read().catch(() => ({ done: true }));
  check("cancel-pending-cr-safe :", after === before && next.done === true);
}

// ── 13n. 共享 LINE_BREAK 正则跨流隔离：错误终止流后立即开新健康流 ─────────
{
  const s1 = await makeStream(async () => sseResponse(contentFrame("x") + errorFrame(429) + doneFrame));
  const r1 = await consumeExpectError(s1);
  const s2 = await makeStream(async () => sseResponse(contentFrame("健康流") + finishFrame + doneFrame));
  const text2 = await consume(s2).catch(() => null);
  check("second-stream-isolated :", !r1.ok && text2 !== null && text2.includes("健康流"));
}

// ── 13o. 单行恰好 LIMIT（不误杀）/ 超 LIMIT+1（fail-closed）──────────────
{
  const N = (1 << 20) - 6; // "data: " 前缀 6 字符 → 行总长恰为 LIMIT
  const exact = await makeStream(async () =>
    sseResponse(streamOf([`data: ${"x".repeat(N)}\n\n`, contentFrame("ok"), finishFrame, doneFrame])));
  const t1 = await consume(exact).catch(() => null);
  check("line-limit-exact-ok :", t1 !== null && t1.includes("ok"));
  const over = await makeStream(async () =>
    sseResponse(streamOf([`data: ${"y".repeat(N + 1)}\n\n`, doneFrame])));
  const { ok, err } = await consumeExpectError(over);
  check("line-limit-plus-one-fail-closed :", !ok && retryable(err));
}

// ── 13p. EOF 恰好 LIMIT + 尾 \r → 剥 \r 后不误判超限（不触发 fail-closed）──
// 注：该流无 finish_reason，SDK 侧会报「ended without a finish reason」（合法）；
// 断言仅针对守卫：不得出现 sse_guard_line_limit 事件、错误信息不得是超限文案。
{
  await new Promise((r) => setTimeout(r, 200));
  const before = await guardLimitCount();
  const N = (1 << 20) - 6;
  const stream = await makeStream(async () =>
    sseResponse(contentFrame("x") + `data: ${"z".repeat(N)}` + "\r"));
  const { err } = await consumeExpectError(stream);
  await new Promise((r) => setTimeout(r, 120));
  const after = await guardLimitCount();
  const noFailClosed = !/单行\/事件块超/.test(String(err?.message ?? "")) && after === before;
  check("eof-limit-exact-trailing-cr-ok :", noFailClosed);
}

// ── 13q. 空 piece（UTF-8 多字节首字节流式解码为空）零扰动挂起 CR（终审必修 C 回归锁）──
// "好"(0xE5 0xA5 0xBD) 首字节单独成片 → decode({stream:true}) 得空 piece：守卫必须原样
// 保持 hasTailCR，随后 \n 仍与挂起 \r 配成单次 CRLF 断行——错把空片当「非 \n 前件」会把
// \r\n 拆成 CR+LF 两次断行。残字节 EOF flush 为 U+FFFD 残行（unknown 行，派发无扰）。
{
  const hao = Buffer.from("好", "utf8");
  const parts = [
    contentFrame("前帧"),
    "data: " + JSON.stringify({ choices: [{ delta: { content: "尾帧" } }] }) + "\r",
    new Uint8Array([hao[0]]), // 空 piece：hasTailCR 必须保持，不得按孤立 CR 提前断行
    "\n\n" + finishFrame + doneFrame, // \n 与挂起 \r 配 CRLF：帧闭合 + 空行事件边界
  ];
  const stream = await makeStream(async () => sseResponse(streamOf(parts)));
  const text = await consume(stream).catch(() => null);
  check("empty-piece-keeps-pending-cr :", text !== null && text.includes("前帧") && text.includes("尾帧"));
}

// ── 13d. 中途 cancel 不崩溃、不误报（cancel 竞态回归）────────────────────
{
  await new Promise((r) => setTimeout(r, 200)); // 等此前用例的事件写队列落盘
  const before = await eventCount();
  const stream = await makeStream(async () => {
    let i = 0;
    return sseResponse(new ReadableStream({
      pull(controller) {
        if (i++ === 0) controller.enqueue(enc.encode(contentFrame("a") + contentFrame("b")));
        else controller.close();
      },
    }));
  });
  // 消费一个 part 后取消
  const reader = stream.getReader();
  await reader.read();
  await reader.cancel().catch(() => {});
  await new Promise((r) => setTimeout(r, 150));
  const after = await eventCount();
  check("cancel-midstream-safe    :", after === before);
}

// ── 14. 增量守卫解析器回归：event 大小写/空白、多行 data 拼接、60 万字节长行细切 ──
{
  const evUpper = "event:   ErRoR  \r\ndata: {\"code\":429}\r\n\r\n";
  const stream = await makeStream(async () => sseResponse(evUpper));
  const { ok, err } = await consumeExpectError(stream);
  check("event-name-case-space   :", !ok && retryable(err));
}
{
  // SSE 规范多行 data 以 \n 拼接后为合法 JSON {"error":\n{"code":429}} → 必须命中守卫而非漏检
  const multi = 'data: {"error":\ndata: {"code":429}}\n\ndata: [DONE]\n\n';
  const halves = [multi.slice(0, 9), multi.slice(9, 27), multi.slice(27)];
  const stream = await makeStream(async () => sseResponse(streamOf(halves)));
  const { ok, err } = await consumeExpectError(stream);
  check("multiline-data-error    :", !ok && retryable(err));
}
{
  // 590KB 单行按 50B 切片（跨 \r\n 边界）：旧逐片 join 正则呈 O(n²)（~3.6s），增量行缓冲应线性完成
  const bigText = "a".repeat(590000);
  const raw = new TextEncoder().encode(contentFrame(bigText) + finishFrame + doneFrame);
  const slices = [];
  for (let i = 0; i < raw.length; i += 50) slices.push(raw.subarray(i, Math.min(raw.length, i + 50)));
  const t0 = Date.now();
  const stream = await makeStream(async () => sseResponse(streamOf(slices)));
  const text = await consume(stream);
  const dt = Date.now() - t0;
  check("long-line-50b-slices    :", text === bigText && dt < 2500);
}

// ── 汇总 ────────────────────────────────────────────────────────────────
const failed = results.filter(([, ok]) => !ok);
console.log(failed.length === 0 ? `ALL ${results.length} PASS` : `FAILED: ${failed.length}/${results.length}`);
process.exit(failed.length === 0 ? 0 : 1);
