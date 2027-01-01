// 用注入的假 fetch 驱动真实降级代码路径（不打真实网络）。
// 目标：证明 doStream 在 hop0 失败时确实切到链上后继模型，并注入可见通知。
// 用 import.meta.url 定位 dist：仓库可克隆到任意路径，不得写死绝对路径。
// 引擎守卫：dist 内嵌 SDK 需要 TransformStream（node>=18）；本机 PATH 默认 node 若为
// v14（无 TransformStream）会在 import dist 时炸 ReferenceError——提前给出可行动提示
// 而不是裸堆栈（2026-09-28 实证：PATH node v14.17，套件必须用 nvm v22 跑）。
if (typeof TransformStream === "undefined") {
  console.error(
    `hx-failover test: node ${process.version} 缺少 TransformStream（dist 内嵌 SDK 需要 node>=18）。` +
      ` 请用 node>=18 运行本套件（本机可用 %APPDATA%\\nvm\\v22.14.0\\node.exe）。`,
  );
  process.exit(70); // EX_SOFTWARE：引擎不满足，非测试失败
}
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, readFile } from "node:fs/promises";

// 全部测试的 failover 遥测写入临时目录，不污染真实 failover-events.jsonl
// （failoverLogPath 在调用时读 env，import 后设置即生效）
process.env.XDG_DATA_HOME = await mkdtemp(join(tmpdir(), "hx-failover-test-"));

// 假绿防护（2026-10-01 查漏补缺 + 层3审查必修③）：本套件历史只打印 "PASS x :
// true/false"，退出码恒 0——quality-gate 层 2 以 exit 0 为验证通过，任何断言 false
// 都是真·假绿洞。拦截 console.log 收集结果行，末了任一 false 置 exitCode=1。
const __failedAssertions = [];
let __capturedCount = 0;
const __log = console.log.bind(console);
console.log = (...args) => {
  const m = /^PASS (.+?)\s*:\s+(true|false)$/.exec(args.map(String).join(" ").trim());
  if (m) {
    __capturedCount++;
    if (m[2] === "false") __failedAssertions.push(m[1].trim());
  }
  __log(...args);
};
// 覆盖度自检（层3复审必修②）：绝对阈值 40 会在套件合法精简时误杀——基线随用例数
// 手工同步（当前实测采集数打印在末行，改动断言形态/数量时同步下调本值即可）；
// 语义是「大面积漏判」警报（形态漂移时采集数会掉到 0），不是精确计数门禁。
const __CAPTURE_FLOOR = 45; // 基线：2026-10-01 实测采集 58 条 PASS 结果行（含回归 3c 新增 4 条），留 ~22% 精简余量
process.on("exit", () => {
  __log(`[test-failover] 假绿防护：采集 ${__capturedCount} 条 PASS 结果行，false=${__failedAssertions.length}`);
  if (__failedAssertions.length) {
    __log(`[test-failover] 假绿防护：${__failedAssertions.length} 条断言为 false → exit 1 —— ${__failedAssertions.join(", ")}`);
    if (!process.exitCode) process.exitCode = 1;
  } else if (__capturedCount < __CAPTURE_FLOOR) {
    __log(`[test-failover] 假绿防护：采集 ${__capturedCount} < 基线下限 ${__CAPTURE_FLOOR} → 判定拦截失配，exit 1`);
    if (!process.exitCode) process.exitCode = 1;
  }
});

const { createHxFailover } = await import(new URL("./dist/index.js", import.meta.url).href);

const calls = [];
// 假 fetch：对指定失败模型返回 500，其余返回合法 SSE
const failing = new Set(["glm-5.3-flash"]);
const fakeFetch = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  calls.push(model);
  if (failing.has(model)) {
    return new Response(JSON.stringify({ error: { message: "simulated upstream 500" } }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  }
  const sse = [
    `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: { role: "assistant", content: `[served-by ${model}]` }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
};

const provider = createHxFailover({
  name: "hx",
  baseURL: "https://stub.local/v1",
  apiKey: "stub",
  fetch: fakeFetch,
  // 显式传链：降级链唯一真源是配置（kilo.json failover.chain.models），代码已无内置默认链
  failover: { chain: { models: ["kimi-k2.6", "deepseek-v4.1-flash-1017", "glm-5.2"] } },
});

const model = provider.languageModel("glm-5.3-flash");
console.log("chain:", model.hxFailoverChain.join(" -> "));

const { stream } = await model.doStream({
  prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
  includeRawChunks: false,
});

let text = "";
for await (const part of stream) {
  if (part.type === "text-delta") text += part.delta ?? part.textDelta ?? "";
}

console.log("attempted models (in order):", calls.join(", "));
console.log("emitted text:", JSON.stringify(text));
console.log("");
console.log("PASS failover-switched      :", calls.length > 1 && calls[0] === "glm-5.3-flash");
console.log("PASS notice-injected        :", text.includes("[failover]"));
console.log("PASS served-by-fallback     :", /\[served-by (kimi-k2\.6|deepseek-v4\.1-flash|glm-5\.2)\]/.test(text));

// ── 回归 1b：未配置 failover → 链 = 仅当前模型（代码无内置默认链，缺配置不猜）────────
const bare = createHxFailover({ name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch });
console.log("");
console.log("PASS no-config-single-model :", bare.languageModel("glm-5.3-flash").hxFailoverChain.length === 1);

// ── 回归 2：调用方取消（AbortError）必须直通 ────────────────────────────────
// 缺陷复现：旧 isRetryable 把 AbortError 也当可重试 → 在已 aborted 的 signal 上把整条链各试 3 次
// （实测 8s 卡顿），并给每个模型打冷却标记 → 冷却期内备用被 skip_cooldown 跳过 → 真故障时无备用、直接停止。
const mode = new Map(); // model -> "abort" | "fail500" | "ok"
const calls2 = [];
const fakeFetch2 = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  calls2.push(model);
  const m = mode.get(model) ?? "ok";
  if (m === "abort") {
    // 与 Node undici 用户取消一致：DOMException AbortError，message "The operation was aborted."
    throw Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
  }
  if (m === "fail500") {
    return new Response(JSON.stringify({ error: { message: "simulated upstream 500" } }), {
      status: 500, headers: { "content-type": "application/json" },
    });
  }
  const sse = [
    `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: { role: "assistant", content: `[served-by ${model}]` }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
};

// cooldownMs 拉长到 20s：任何“被误标冷却”都会在下面的 B 步暴露（备用被跳过）
const p2 = createHxFailover({
  name: "hx",
  baseURL: "https://stub.local/v1",
  apiKey: "stub",
  fetch: fakeFetch2,
  failover: { chain: { models: ["minimax-m3", "deepseek-v4-flash"] }, cooldownMs: 20000 },
});
// 用 doStream（与真实主链路一致；doGenerate 走非流式 JSON schema，不能喂 SSE 假体）
const gen = async (model) => {
  const { stream } = await p2.languageModel(model).doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    includeRawChunks: false,
  });
  let out = "";
  for await (const part of stream) {
    if (part.type === "text-delta") out += part.delta ?? part.textDelta ?? "";
  }
  return out;
};

// A 步：hop0 被取消 → 必须立即抛 AbortError，且只尝试过 1 次（不重试、不换模型）
mode.set("deepseek-v4-flash", "abort");
let cancelName = null;
try { await gen("deepseek-v4-flash"); } catch (e) { cancelName = e?.name; }
const cancelCalls = calls2.slice();
console.log("");
console.log("cancel attempts (A):", cancelCalls.join(", "));
console.log("PASS cancel-no-retry        :", cancelCalls.length === 1 && cancelCalls[0] === "deepseek-v4-flash");
console.log("PASS cancel-passthrough     :", cancelName === "AbortError");

// B 步：上一步被取消的模型现在作为备用出现 → 若被误标冷却会被 skip_cooldown 跳过
mode.set("deepseek-v4-flash", "ok");
mode.set("minimax-m3", "fail500");
calls2.length = 0;
let bText = "";
try { bText = await gen("minimax-m3"); } catch (e) { bText = `ERROR: ${e?.message}`; }
console.log("attempts (B):", calls2.join(", "));
console.log("text (B):", JSON.stringify(bText));
console.log("PASS no-cooldown-pollution  :", calls2.includes("deepseek-v4-flash") && bText.includes("[served-by deepseek-v4-flash]"));

// ── 回归 3：chunkTimeout 看门狗 —— 流建立后长时间无数据必须被主动中断 ──────
// 背景：chunkTimeout 曾是「无消费者的无效配置」，注释承诺的防挂死并不存在（2026-09-15 补实现）。
const stalled = () => new ReadableStream({ start() { /* 永不 enqueue、永不 close */ } });
const fakeFetch3 = async () =>
  new Response(stalled(), { status: 200, headers: { "content-type": "text/event-stream" } });
const p3 = createHxFailover({
  name: "hx",
  baseURL: "https://stub.local/v1",
  apiKey: "stub",
  fetch: fakeFetch3,
  chunkTimeout: 300,
});
let wdError = null;
const wdT0 = Date.now();
// 看门狗 timer 是 unref 的（不阻止宿主进程退出），测试进程需保活防事件循环排空
const keepAlive = setInterval(() => {}, 100);
try {
  const { stream } = await p3.languageModel("glm-5.3-flash").doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    includeRawChunks: false,
  });
  for await (const _ of stream) { /* 不应收到任何数据 */ }
} catch (e) { wdError = e; }
clearInterval(keepAlive);
const wdElapsed = Date.now() - wdT0;
console.log("");
console.log("watchdog elapsed(ms):", wdElapsed);
console.log("PASS watchdog-fires         :", Boolean(wdError) && /chunkTimeout/.test(String(wdError?.message)) && wdElapsed < 5000);

// ── 回归 3a：sseIdleTimeoutMs 优先于旧键 chunkTimeout（2026-12-31 180.4s 误杀 bash 专项）──
// 模板改配 sseIdleTimeoutMs 以避开宿主 WLe.timeout 的 streamText timeout.chunkMs 工具期误杀；
// 包内看门狗必须读新键且优先于兼容旧键 chunkTimeout，同时继续产出可重试的看门狗错误。
// 注意：下方双键并写仅为测试「新键优先」组合，禁止抄入生产配置（生产写 chunkTimeout 会被
// 宿主 WLe.timeout 映射成 streamText timeout.chunkMs，工具执行期误杀长 bash）。
{
  const p3a = createHxFailover({
    name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub",
    fetch: fakeFetch3, sseIdleTimeoutMs: 200, chunkTimeout: 60000,
    failover: { chain: { models: [] } },
  });
  let wdErr3a = null;
  const t3a0 = Date.now();
  const keep3a = setInterval(() => {}, 100);
  try {
    const { stream } = await p3a.languageModel("sse-idle-key-model").doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
      includeRawChunks: false,
    });
    for await (const _ of stream) { /* 不应收到任何数据 */ }
  } catch (e) { wdErr3a = e; }
  clearInterval(keep3a);
  const el3a = Date.now() - t3a0;
  console.log("PASS watchdog-sseIdleTimeoutMs :", Boolean(wdErr3a) && /chunkTimeout 看门狗/.test(String(wdErr3a?.message)) && el3a >= 150 && el3a < 2000);
}

// ── 回归 3a2：boolean/数组等非 number/数字字符串不得经 Number(true)=1 强转成 1ms 看门狗（第五轮）──
// 非法新键应视为无效并回退旧键 chunkTimeout=200（而不是 1ms 立即误杀），同时保留可重试文案。
{
  const p3a2 = createHxFailover({
    name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub",
    fetch: fakeFetch3, sseIdleTimeoutMs: true, chunkTimeout: 200,
    failover: { chain: { models: [] } },
  });
  let wdErr3a2 = null;
  const t3a2_0 = Date.now();
  const keep3a2 = setInterval(() => {}, 100);
  try {
    const { stream } = await p3a2.languageModel("sse-idle-bad-type-model").doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
      includeRawChunks: false,
    });
    for await (const _ of stream) { /* 不应收到任何数据 */ }
  } catch (e) { wdErr3a2 = e; }
  clearInterval(keep3a2);
  const el3a2 = Date.now() - t3a2_0;
  console.log("PASS watchdog-invalid-type-fallback :", Boolean(wdErr3a2) && /chunkTimeout 看门狗/.test(String(wdErr3a2?.message)) && el3a2 >= 150 && el3a2 < 2000);
}

// ── 回归 3a3：hex/指数/小数字符串不属于十进制整数字符串（0x10 不得变 16ms 误杀），回退旧键 chunkTimeout=200 ──
{
  const p3a3 = createHxFailover({
    name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub",
    fetch: fakeFetch3, sseIdleTimeoutMs: "0x10", chunkTimeout: 200,
    failover: { chain: { models: [] } },
  });
  let wdErr3a3 = null;
  const t3a3_0 = Date.now();
  const keep3a3 = setInterval(() => {}, 100);
  try {
    const { stream } = await p3a3.languageModel("sse-idle-hex-str-model").doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
      includeRawChunks: false,
    });
    for await (const _ of stream) { /* 不应收到任何数据 */ }
  } catch (e) { wdErr3a3 = e; }
  clearInterval(keep3a3);
  const el3a3 = Date.now() - t3a3_0;
  console.log("PASS watchdog-hex-string-rejected :", Boolean(wdErr3a3) && /chunkTimeout 看门狗/.test(String(wdErr3a3?.message)) && el3a3 >= 150 && el3a3 < 2000);
}

// ── 回归 3b：看门狗防幽灵 timer（2026-10-01 「Tool execution aborted」专项 P0）──
// 事故形态：流正常完成后 timer 未解除，一个 chunkTimeout 周期后对已终态的流
// 补刀（事故链中表现为 watchBill 双触发/会话树被 180s 掐死）。修复后 timer 幂等
// 解除并落遥测。断言：完整流正常消费后静置 2.5×chunkTimeout——
//   ① 无错误、内容完整；② 遥测有 watchdog_armed + watchdog_disarmed(flush)；
//   ③ 绝无 timeout_fired/timeout_retry_fired（幽灵触发的直接指纹）。
{
  const fullSse = [
    `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant", content: "[ghost-guard]" } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { completion_tokens: 4 } })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  const fakeFetch3b = async () =>
    new Response(fullSse, { status: 200, headers: { "content-type": "text/event-stream" } });
  const p3b = createHxFailover({
    name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub",
    // 显式注入短超时（层3审查④澄清：非默认 180s——本用例总耗时 300ms 窗口，秒级完成）
    fetch: fakeFetch3b, chunkTimeout: 120,
    failover: { chain: { models: [] } },
  });
  let ghostText = "";
  let ghostErr = null;
  const keep3b = setInterval(() => {}, 100); // 保活跨过 chunkTimeout 窗口，验证无幽灵触发
  try {
    const { stream } = await p3b.languageModel("ghost-guard-model").doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
      includeRawChunks: false,
    });
    for await (const part of stream) {
      if (part.type === "text-delta") ghostText += part.delta ?? part.textDelta ?? "";
    }
  } catch (e) { ghostErr = e; }
  await new Promise((r) => setTimeout(r, 300)); // 2.5× chunkTimeout：幽灵 timer 若未清除必已触发
  clearInterval(keep3b);
  const log3b = (await readFile(join(process.env.XDG_DATA_HOME, "kilo", "failover-events.jsonl"), "utf8"))
    .trim().split(/\r?\n/).map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((r) => r && (r.model === "ghost-guard-model" || r.to === "ghost-guard-model"));
  const wd3b = log3b.filter((r) => String(r.action ?? "").startsWith("watchdog_"));
  console.log("3b watchdog events:", wd3b.map((r) => `${r.action}${r.reason ? ":" + r.reason : ""}`).join(", ") || "(none)");
  console.log("PASS watchdog-ghost-guard      :", ghostErr === null && ghostText.includes("[ghost-guard]"));
  console.log("PASS watchdog-armed-logged     :", wd3b.some((r) => r.action === "watchdog_armed"));
  console.log("PASS watchdog-disarm-flush     :", wd3b.some((r) => r.action === "watchdog_disarmed" && r.reason === "flush"));
  console.log("PASS watchdog-no-ghost-fire    :", !wd3b.some((r) => r.reason === "timeout_fired" || r.reason === "timeout_retry_fired"));
}

// ── 回归 3c：看门狗在上游 error 终止路径解除（2026-10-01 二轮查漏审计）──
// 审计曾假设「上游 body 中途 error 时源流经 pipeThrough 不触发 cancel → timer
// 残留 → 一个 chunkTimeout 周期后对已终止的流补刀」。Node 22 实证（独立探针 +
// 本用例）：源流 error 时 TransformStream 的 cancel 回调**会**触发，timer 经
// terminate("cancel") 解除，遥测记 watchdog_disarmed:cancel，无假 timeout。
// 本用例把该实证固化为持久断言，防未来实现（如误删 cancel 分支）回归。
// 断言：① 消费方确收到错误；② 有 watchdog_armed；③ 有 watchdog_disarmed:cancel；
//       ④ 静置 2.5×chunkTimeout 后绝无 timeout_fired/timeout_retry_fired。
{
  const APICALL_MARKER_3C = Symbol.for("vercel.ai.error.AI_APICallError");
  const enc3c = new TextEncoder();
  const fakeFetch3c = async (url, init) => {
    let model = "?";
    try { model = JSON.parse(init.body).model; } catch {}
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(enc3c.encode(`data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: { role: "assistant", content: "[upstream-error]" }, finish_reason: null }] })}\n\n`));
        // 异步 error：同步 error 会按规范丢弃已入队 chunk，模拟不出「部分输出后源流报错」
        setTimeout(() => controller.error(new Error("simulated upstream body error")), 20);
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const p3c = createHxFailover({
    name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub",
    // 短超时窗口：源流 error 在 ~20ms 解除 timer；若 cancel 不触发，timer 会在 120ms 幽灵触发被断言捕获
    fetch: fakeFetch3c, chunkTimeout: 120,
    failover: { chain: { models: [] } },
  });
  let err3c = null, text3c = "";
  const keep3c = setInterval(() => {}, 100);
  try {
    const { stream } = await p3c.languageModel("watchdog-err-model").doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
      includeRawChunks: false,
    });
    for await (const part of stream) {
      if (part.type === "text-delta") text3c += part.delta ?? part.textDelta ?? "";
    }
  } catch (e) { err3c = e; }
  await new Promise((r) => setTimeout(r, 300)); // 2.5× chunkTimeout：幽灵 timer 若残留必已触发
  clearInterval(keep3c);
  const log3c = (await readFile(join(process.env.XDG_DATA_HOME, "kilo", "failover-events.jsonl"), "utf8"))
    .trim().split(/\r?\n/).map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((r) => r && (r.model === "watchdog-err-model" || r.to === "watchdog-err-model"));
  const wd3c = log3c.filter((r) => String(r.action ?? "").startsWith("watchdog_"));
  console.log("");
  console.log("3c error:", err3c?.name, "| partial:", JSON.stringify(text3c), "| retryable:", err3c?.[APICALL_MARKER_3C] === true && err3c?.isRetryable === true);
  console.log("3c watchdog events:", wd3c.map((r) => `${r.action}${r.reason ? ":" + r.reason : ""}`).join(", ") || "(none)");
  console.log("PASS watchdog-error-observed   :", err3c !== null);
  console.log("PASS watchdog-error-armed       :", wd3c.some((r) => r.action === "watchdog_armed"));
  console.log("PASS watchdog-error-disarm-cancel:", wd3c.some((r) => r.action === "watchdog_disarmed" && r.reason === "cancel"));
  console.log("PASS watchdog-error-no-ghost-fire:", !wd3c.some((r) => r.reason === "timeout_fired" || r.reason === "timeout_retry_fired"));
}

// ── 回归 4：流中断重包装（2026-09-15 断流专项）────────────────────────────
// 生产事故形态：200 OK + SSE 中途断开 → provider-utils 把 body 读取错误包成
// APICallError{statusCode:200, isRetryable:false}（消费期从流上抛，不进 withFailover
// 的 catch）→ Kilo 自动重试门只认 isRetryable:true → 错误直达用户。
// 修复后：消费期断流错误必须被重包装为 isRetryable:true，且不触发 provider 内部重试
// （流已交给调用方，重放会重复输出；重试由 Kilo 会话级整条消息重跑接管）。
const APICALL_MARKER = Symbol.for("vercel.ai.error.AI_APICallError");

// 4a：模拟 socket 断开 —— body 流产出 2 个 chunk 后以 undici「terminated」形态报错。
// 注意必须异步 error：start() 里同步 error 会按规范丢弃已入队 chunk，模拟不出「部分输出后断流」
let fetchCount4 = 0;
const fakeFetch4 = async (url, init) => {
  fetchCount4++;
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  const body = new ReadableStream({
    start(controller) {
      const enc = new TextEncoder();
      controller.enqueue(enc.encode(`data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: { role: "assistant", content: "Hel" }, finish_reason: null }] })}\n\n`));
      setTimeout(() => {
        controller.enqueue(enc.encode(`data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: { content: "lo" }, finish_reason: null }] })}\n\n`));
        // undici 断流形态：TypeError "terminated"（cause ECONNRESET）
        controller.error(Object.assign(new TypeError("terminated"), { cause: { code: "ECONNRESET" } }));
      }, 20);
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p4 = createHxFailover({
  name: "hx",
  baseURL: "https://stub.local/v1",
  apiKey: "stub",
  fetch: fakeFetch4,
  // 链上只有主模型（explicit 空链），确保任何内部重试/换模型都无处可去，fetch 计数才可信
  failover: { chain: { models: [] } },
});
let breakError = null, breakText = "";
const keepAlive4 = setInterval(() => {}, 100);
try {
  const { stream } = await p4.languageModel("glm-5.3-flash").doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    includeRawChunks: false,
  });
  for await (const part of stream) {
    if (part.type === "text-delta") breakText += part.delta ?? part.textDelta ?? "";
  }
} catch (e) { breakError = e; }
clearInterval(keepAlive4);
console.log("");
console.log("4a partial text before break:", JSON.stringify(breakText), "| fetch calls:", fetchCount4);
console.log("  error:", breakError?.name, "|", String(breakError?.message).slice(0, 90));
console.log("PASS break-marked-retryable :", Boolean(breakError) && breakError[APICALL_MARKER] === true && breakError.isRetryable === true);
console.log("PASS break-status-kept-200  :", breakError?.statusCode === 200);
console.log("PASS break-cause-preserved  :", String(breakError?.cause?.message ?? "").includes("Failed to process successful response") || String(breakError?.cause?.message ?? "").includes("terminated"));
console.log("PASS break-no-inner-retry   :", fetchCount4 === 1);
console.log("PASS break-after-partial    :", breakText === "Hello");

// 4b：消费期取消（用户停止）必须直通，绝不能被标记成可重试
let fetchCount4b = 0;
const fakeFetch4b = async (url, init) => {
  fetchCount4b++;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "x" }, finish_reason: null }] })}\n\n`));
      controller.error(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p4b = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch4b,
  failover: { chain: { models: [] } },
});
let cancelErr = null;
try {
  const { stream } = await p4b.languageModel("glm-5.3-flash").doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    includeRawChunks: false,
  });
  for await (const _ of stream) { /* 收到 1 chunk 后流报取消错 */ }
} catch (e) { cancelErr = e; }
console.log("");
console.log("PASS cancel-midstream-passthrough :", cancelErr?.name === "AbortError" && cancelErr?.isRetryable !== true);

// 4c：回归 3 的看门狗错误现在必须是可重试形态（挂死 → Kilo 自动重试接管，而非用户面前报错）
console.log("PASS watchdog-retryable     :", Boolean(wdError) && wdError[APICALL_MARKER] === true && wdError.isRetryable === true);

// ── 回归 5：thinking 模式 reasoning_content 回传兜底（2026-09-21 400 专项）───
// 背景：DeepSeek V4/Kimi K2.6/GLM-5.x/MiniMax thinking 模式要求历史 assistant 消息
// 回传 reasoning_content；Kilo 历史重放丢失该字段 → 工具循环续跑 400 直达用户
//（实证：kilo.db message.error 全部命中 deepseek-v4.1-flash，400 不重试不降级）。
// 修复：出站请求体给缺失该字段的 assistant 消息补空串；已有真实值不覆盖。
const capturedBodies = [];
const fakeFetch5 = async (url, init) => {
  capturedBodies.push(JSON.parse(init.body));
  const sse = [
    `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
  return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
};

// 模拟 Kilo 历史重放形状：assistant 只有 tool-call（无 reasoning 块）→ 转换层不输出该字段
const replayPrompt = (withReasoning) => [
  { role: "user", content: [{ type: "text", text: "读文件" }] },
  { role: "assistant", content: withReasoning
    ? [{ type: "reasoning", text: "真实思考" }, { type: "tool-call", toolCallId: "c1", toolName: "t", input: {} }]
    : [{ type: "tool-call", toolCallId: "c1", toolName: "t", input: {} }] },
  { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "t", output: { type: "text", value: "ok" } }] },
  { role: "user", content: [{ type: "text", text: "继续" }] },
];
const runCapture = async (provider, prompt) => {
  capturedBodies.length = 0;
  const { stream } = await provider.languageModel("glm-5.3-flash").doStream({
    prompt,
    includeRawChunks: false,
  });
  for await (const _ of stream) { /* 消费即弃 */ }
  return capturedBodies[0]?.messages ?? [];
};

// 5a：开启 → 缺失字段补空串（含 content:null + tool_calls 的真实故障形状）
const p5a = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch5,
  reasoningEcho: true, failover: { chain: { models: [] } },
});
const msgs5a = await runCapture(p5a, replayPrompt(false));
const asst5a = msgs5a.find((m) => m.role === "assistant");
console.log("");
console.log("PASS echo-on-fills-empty    :", asst5a?.reasoning_content === "");

// 5b：缺省（未配置）→ 不注入，行为零变化
const p5b = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch5,
  failover: { chain: { models: [] } },
});
const msgs5b = await runCapture(p5b, replayPrompt(false));
console.log("PASS echo-off-by-default    :", msgs5b.every((m) => !("reasoning_content" in m)));

// 5c：已有真实思考值不被覆盖（reasoning 块 → SDK 转换已有 reasoning_content）
const p5c = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch5,
  reasoningEcho: true, failover: { chain: { models: [] } },
});
const msgs5c = await runCapture(p5c, replayPrompt(true));
const asst5c = msgs5c.find((m) => m.role === "assistant");
console.log("PASS echo-preserves-real    :", asst5c?.reasoning_content === "真实思考");

// 5d：不可重试错误（reasoning_content 400 形态）原样直通但入遥测（此前完全无痕）
const fakeFetch5d = async () => new Response(
  JSON.stringify({ error: { message: "The `reasoning_content` in the thinking mode must be passed back to the API.", type: "invalid_request_error" } }),
  { status: 400, headers: { "content-type": "application/json" } },
);
const p5d = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch5d,
  failover: { chain: { models: [] } },
});
let err5d = null;
try {
  await p5d.languageModel("glm-5.3-flash").doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    includeRawChunks: false,
  });
} catch (e) { err5d = e; }
console.log("PASS fatal-passthrough      :", err5d?.statusCode === 400 && err5d?.isRetryable === false);
let fatalLine = null;
try {
  const log5d = await readFile(join(process.env.XDG_DATA_HOME, "kilo", "failover-events.jsonl"), "utf8");
  fatalLine = log5d.trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.action === "fatal");
} catch { /* 无日志文件视为未写入 */ }
console.log("PASS fatal-logged           :", Boolean(fatalLine) && fatalLine.status === 400 && String(fatalLine.error ?? "").includes("reasoning_content"));

// 5e：扩展键剥除完整性（timeout/dual_review 不得流入 SDK settings —— createOpenAICompatible 只读已知键，
// 但留在 settings 里易被误当 SDK 能力排查；SDK 源码实证 createOpenAICompatible 仅解构已知键）
const p5e = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch5,
  timeout: 120000, dual_review: { positive: "x", negative: "y", aggregator: "z" },
  auto_decide: { timeoutMs: 1000 }, sseIdleTimeoutMs: 180000, singleModel: "pin-model",
  reasoningEcho: true, failover: { chain: { models: [] } },
});
console.log("PASS strip-ext-keys         :", p5e !== null && typeof p5e.chatModel === "function");
// 5e+（2026-12-31 查漏）：EXTENSION_KEYS 必须含 auto_decide 等扩展键，且 src 与构建产物 dist 同步
// （防改 src 漏跑 build.mjs 导致部署态 dist 仍带旧 EXTENSION_KEYS 漂移），且 p5e 在携带这些扩展键时仍正常请求。
const extKeysExpected = ["failover", "moa", "chunkTimeout", "sseIdleTimeoutMs", "reasoningEcho", "reasoningGate", "compactionEffort", "timeout", "dual_review", "auto_decide", "singleModel", "sseGuard"];
const extractExtKeys = async (rel) => {
  const code = await readFile(new URL(rel, import.meta.url), "utf8");
  const m = code.match(/const EXTENSION_KEYS\s*=\s*(\[[^\]]*\])/);
  return { keys: m ? JSON.parse(m[1]) : [], hasDeleteLoop: /for \(const k of EXTENSION_KEYS\) delete sdkOptions\[k\]/.test(code) };
};
const extSrc = await extractExtKeys("./src/index.js");
const extDist = await extractExtKeys("./dist/index.js");
console.log("PASS ext-keys-auto-decide-sync:", JSON.stringify(extSrc.keys) === JSON.stringify(extKeysExpected)
  && JSON.stringify(extDist.keys) === JSON.stringify(extKeysExpected) && extSrc.hasDeleteLoop && extDist.hasDeleteLoop);
let err5e = null;
const beforeBodies5e = capturedBodies.length;
try {
  const { stream } = await p5e.languageModel("glm-5.3-flash").doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    includeRawChunks: false,
  });
  for await (const _part of stream) { /* drain */ }
} catch (e) { err5e = e; }
const lastBody5e = capturedBodies[capturedBodies.length - 1] || {};
console.log("PASS ext-keys-req-clean     :", err5e === null && capturedBodies.length === beforeBodies5e + 1
  && !("auto_decide" in lastBody5e) && !("sseIdleTimeoutMs" in lastBody5e) && !("singleModel" in lastBody5e) && !("dual_review" in lastBody5e));

// ── 回归 6：网关排队回执拦截（2026-09-24 queued-ack 专项）────────────────
// 生产形态（07:05 实证 ses_f2dc6e20affe）：上游过载时返回 200 + JSON
// {"request_id":"...","seq":1,"position":0,"phase":"queued"} 而非 SSE 流 →
// AI_TypeValidationError 绕过 withFailover catch 且 Kilo 重试门不认 → 直达用户。
// 修复：fetch 层拦截转 503（isRetryable → hop 内 retry + 降级链）。
const QUEUED_ACK = JSON.stringify({ request_id: "req-queued-1", seq: 1, position: 0, phase: "queued" });
const sseOk = (model) => [
  `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: { role: "assistant", content: `[ok ${model}]` }, finish_reason: null }] })}\n\n`,
  `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
  "data: [DONE]\n\n",
].join("");

// 6a：主模型连续排队 → 拦截转 503 → hop 内重试后仍排队 → 降级链切换到备用模型成功
let queuedCalls6a = [];
const queuedModels = new Set(["glm-5.3-flash", "glm-5.2"]);
const fakeFetch6a = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  queuedCalls6a.push(model);
  if (queuedModels.has(model)) {
    return new Response(QUEUED_ACK, { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p6a = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch6a,
  // 排队回执转 503 后走过载退避档（生产 2s/6s），注入小值保测试速度
  failover: { chain: { models: ["kimi-k2.6"] }, overloadBackoffMs: [50, 60] },
});
let out6a = "", err6a = null;
try {
  const { stream } = await p6a.languageModel("glm-5.3-flash").doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    includeRawChunks: false,
  });
  for await (const part of stream) {
    if (part.type === "text-delta") out6a += part.delta ?? part.textDelta ?? "";
  }
} catch (e) { err6a = e; }
console.log("");
console.log("6a output:", JSON.stringify(out6a), "| fetch calls:", JSON.stringify(queuedCalls6a));
console.log("  error:", err6a?.name ?? "(none)");
console.log("PASS queued-ack-fallback    :", err6a === null && out6a.includes("[ok kimi-k2.6]"));
console.log("PASS queued-ack-retried     :", queuedCalls6a.filter((m) => m === "glm-5.3-flash").length === 3 && queuedCalls6a.includes("kimi-k2.6"));

// 6b：全链排队 → 耗尽后抛 APICallError{isRetryable:true}（Kilo 会话级重试兜底）
const p6b = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub",
  fetch: async () => new Response(QUEUED_ACK, { status: 200, headers: { "content-type": "application/json" } }),
  failover: { chain: { models: [] }, overloadBackoffMs: [50, 60] },
});
let err6b = null;
try {
  await p6b.languageModel("glm-5.3-flash").doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    includeRawChunks: false,
  });
} catch (e) { err6b = e; }
console.log("PASS queued-ack-exhausted   :", err6b?.statusCode === 503 && err6b?.isRetryable === true);

// 6c：正常补全 JSON（有 choices）与 SSE 不被误伤——只有 queued/pending 空回执才拦
let fetchCount6c = 0;
const fakeFetch6c = async (url, init) => {
  fetchCount6c++;
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p6c = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch6c,
  failover: { chain: { models: [] } },
});
let out6c = "", err6c = null;
try {
  const { stream } = await p6c.languageModel("glm-5.3-flash").doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    includeRawChunks: false,
  });
  for await (const part of stream) {
    if (part.type === "text-delta") out6c += part.delta ?? part.textDelta ?? "";
  }
} catch (e) { err6c = e; }
console.log("PASS sse-unaffected         :", err6c === null && out6c.includes("[ok glm-5.3-flash]") && fetchCount6c === 1);

// 6d：拦截器对「choices 齐全的正常 JSON 响应」（doGenerate 路径）不误伤
const p6d = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub",
  fetch: async () => new Response(JSON.stringify({ id: "1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } }),
  failover: { chain: { models: [] } },
});
let gen6d = null, err6d = null;
try {
  gen6d = await p6d.languageModel("glm-5.3-flash").doGenerate({
    prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
  });
} catch (e) { err6d = e; }
console.log("PASS completion-json-unaffected :", err6d === null && String(gen6d?.content?.[0]?.text ?? gen6d?.text ?? "").includes("hi"));

// 6e：>4096B 的非流式正常补全 JSON（含位于 4096B 之后的 "phase":"queued" 文本、分块 body）不被排队回执误判截断，字节完整透传
{
  const bigText = "x".repeat(20000) + "END-MARKER";
  const bigJson = JSON.stringify({
    id: "big-1", object: "chat.completion", created: 1,
    choices: [{ index: 0, message: { role: "assistant", content: bigText }, finish_reason: "stop" }],
    note: `{"phase":"queued"}${"n".repeat(5000)}`,
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
  const enc6e = new TextEncoder().encode(bigJson);
  const parts6e = [];
  for (let i = 0; i < enc6e.length; i += 4096) parts6e.push(enc6e.subarray(i, i + 4096));
  let idx6e = 0;
  const p6e = createHxFailover({
    name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub",
    fetch: async () => new Response(new ReadableStream({
      pull(c) { if (idx6e < parts6e.length) c.enqueue(parts6e[idx6e++]); else c.close(); },
    }), { status: 200, headers: { "content-type": "application/json" } }),
    failover: { chain: { models: [] } },
  });
  let gen6e = null, err6e = null;
  try { gen6e = await p6e.languageModel("glm-5.3-flash").doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }] }); }
  catch (e) { err6e = e; }
  console.log("PASS big-json-beyond-4k-ok  :", err6e === null && gen6e?.content?.[0]?.text === bigText);
}

// 6f：填充后长度 ~3500B（phase 在前 4096 字符内）的排队回执仍被识别拦截并降级到备用模型
{
  const bigAck = JSON.stringify({ request_id: "req-" + "a".repeat(3200), seq: 1, position: 0, phase: "queued" });
  const models6f = [];
  const p6f = createHxFailover({
    name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub",
    fetch: async (url, init) => {
      const model = JSON.parse(init.body).model;
      models6f.push(model);
      return model === "glm-5.3-flash"
        ? new Response(bigAck, { status: 200, headers: { "content-type": "application/json" } })
        : new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
    },
    failover: { chain: { models: ["kimi-k2.6"] }, overloadBackoffMs: [50, 60] },
  });
  let out6f = "", err6f = null;
  try {
    const { stream } = await p6f.languageModel("glm-5.3-flash").doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
      includeRawChunks: false,
    });
    for await (const part of stream) if (part.type === "text-delta") out6f += part.delta ?? part.textDelta ?? "";
  } catch (e) { err6f = e; }
  console.log("PASS big-queued-ack-still-caught :", err6f === null && out6f.includes("[ok kimi-k2.6]") && models6f.includes("kimi-k2.6") && bigAck.length > 3200 && bigAck.length < 4096);
}

// 6g：4096/4097 精确长度、emoji 跨块多字节边界、超/未超 4096 后流报错——与 HEAD 语义严格一致
// 判别口径：排队回执被拦截时转成 503（body 含 request_id 原文，statusCode=503 重试 3 次）；
// 未拦截时原 200 响应直达 SDK（statusCode=200、不含拦截体 request_id）。期望值已在 HEAD dist 实测一致。
{
  const enc6g = new TextEncoder();
  const emojiBytes6g = enc6g.encode("\u{1F600}");
  const ackOfLen6g = (n, emoji = false) => {
    const tail = emoji ? "\u{1F600}" : "";
    const fixed = JSON.stringify({ request_id: "req-", pad: tail, phase: "queued" });
    return JSON.stringify({ request_id: "req-" + "a".repeat(n - fixed.length), pad: tail, phase: "queued" });
  };
  const run6g = async (chunks, failAtEnd) => {
    let calls = 0;
    const p6g = createHxFailover({
      name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub",
      fetch: async () => {
        calls++;
        let i = 0;
        return new Response(new ReadableStream({
          pull(c) {
            if (i < chunks.length) { c.enqueue(chunks[i++]); return; }
            if (failAtEnd) c.error(new Error("boom-mid-stream")); else c.close();
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      },
      failover: { chain: { models: [] }, overloadBackoffMs: [10, 20] },
    });
    let err = null;
    try { await p6g.languageModel("glm-5.3-flash").doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }] }); }
    catch (e) { err = e; }
    return { status: err?.statusCode ?? null, hasReceipt: String(err?.message || "").includes("request_id"), calls };
  };
  const a4096 = enc6g.encode(ackOfLen6g(4096)), a4097 = enc6g.encode(ackOfLen6g(4097));
  const r4096 = await run6g([a4096], false), r4097 = await run6g([a4097], false);
  console.log("PASS ack-exact-4096-caught :", r4096.status === 503 && r4096.hasReceipt === true && r4096.calls === 3);
  console.log("PASS ack-exact-4097-skipped :", r4097.status === 200 && r4097.hasReceipt === false && r4097.calls === 3);
  const e4096b = enc6g.encode(ackOfLen6g(4096, true)), e4097b = enc6g.encode(ackOfLen6g(4097, true));
  const ep6 = e4096b.indexOf(emojiBytes6g), ep7 = e4097b.indexOf(emojiBytes6g);
  const re4096 = await run6g([e4096b.subarray(0, ep6 + 2), e4096b.subarray(ep6 + 2)], false);
  const re4097 = await run6g([e4097b.subarray(0, ep7 + 1), e4097b.subarray(ep7 + 1)], false);
  console.log("PASS ack-emoji-straddle-4096-caught :", re4096.status === 503 && re4096.hasReceipt === true);
  console.log("PASS ack-emoji-straddle-4097-skipped :", re4097.status === 200 && re4097.hasReceipt === false);
  const errBig = await run6g([enc6g.encode(ackOfLen6g(4300)).subarray(0, 4200)], true);
  const errSm = await run6g([enc6g.encode(ackOfLen6g(300)).subarray(0, 200)], true);
  console.log("PASS ack-err-after-4200-not-intercepted :", errBig.status === 200 && errBig.hasReceipt === false);
  console.log("PASS ack-err-before-200-not-intercepted :", errSm.status === 200 && errSm.hasReceipt === false);
}

// ── 回归 7：过载感知退避（2026-09-24 Tool execution aborted 专项）────────────
// 生产形态（17:01:45 实证）：网关 CPU 99%+ 对所有模型回 503 system cpu overloaded；
// 旧固定 500/1500ms 快退避 = 对过载网关连环补刀（3 会话 × 4 模型 × 2 重试，~2.3s/轮）。
// 修复：过载类错误（503 / cpu overloaded / Retry-After）换长退避（生产 2000/6000，
// 对齐 lib/hx-client OVERLOAD_BACKOFF_MS），普通可重试错误维持快退避不变。
// 验证：注入 overloadBackoffMs [300,700] —— ① 950ms ≤ elapsed < 5000ms（过载档生效
// 且注入生效：回落生产值会 ~8000ms，未走慢档则遥测无标记）；② retry 遥测带 overload:true；
// ③ 调用次数仍为 3（1+2 重试，档位不改重试次数）。
let calls7 = [];
const fakeFetch7 = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  calls7.push(model);
  return new Response(
    JSON.stringify({ error: { message: "system cpu overloaded (current: 99.9%, threshold: 90%)" } }),
    { status: 503, headers: { "content-type": "application/json" } },
  );
};
const p7 = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch7,
  failover: { chain: { models: [] }, overloadBackoffMs: [300, 700] },
});
let err7 = null;
const t7 = Date.now();
try {
  await p7.languageModel("overload-probe").doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    includeRawChunks: false,
  });
} catch (e) { err7 = e; }
const elapsed7 = Date.now() - t7;
let retry7Overload = [];
try {
  const log7 = await readFile(join(process.env.XDG_DATA_HOME, "kilo", "failover-events.jsonl"), "utf8");
  retry7Overload = log7.trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.action === "retry" && e.at === "overload-probe");
} catch { /* 无日志文件视为未写入 */ }
console.log("");
console.log("7 overload elapsed(ms):", elapsed7, "| calls:", calls7.join(", "), "| flagged retries:", retry7Overload.filter((e) => e.overload === true).length);
console.log("PASS overload-backoff-used  :", calls7.length === 3 && err7?.statusCode === 503 && elapsed7 >= 950 && elapsed7 < 5000);
console.log("PASS overload-flag-logged    :", retry7Overload.length === 2 && retry7Overload.every((e) => e.overload === true));

// 7b：普通 500 错误不走慢档——退避仍为 BACKOFF_MS（500/1500），遥测无 overload 标记。
// 用 500 而非 503：同链同重试次数，唯一差异就是档位与标记；耗时下界 500+1500=2000ms
// 不作断言（过慢），只断言遥测干净 + 重试次数不变。
let calls7b = [];
const fakeFetch7b = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  calls7b.push(model);
  return new Response(
    JSON.stringify({ error: { message: "simulated upstream 500" } }),
    { status: 500, headers: { "content-type": "application/json" } },
  );
};
const p7b = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch7b,
  failover: { chain: { models: [] } },
});
let err7b = null;
try {
  await p7b.languageModel("nonoverload-probe").doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    includeRawChunks: false,
  });
} catch (e) { err7b = e; }
let retry7bLines = [];
try {
  const log7b = await readFile(join(process.env.XDG_DATA_HOME, "kilo", "failover-events.jsonl"), "utf8");
  retry7bLines = log7b.trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.action === "retry" && e.at === "nonoverload-probe");
} catch { /* 无日志文件视为未写入 */ }
console.log("PASS normal-backoff-kept     :", calls7b.length === 3 && err7b?.statusCode === 500 && retry7bLines.length === 2 && retry7bLines.every((e) => e.overload !== true));

// ── 回归 8：干净断连「无 finish_reason」形态（2026-09-26 专项）────────────────
// 生产形态（failover-events.jsonl 2026-09-25 16:30-18:32 实证）：429 限额风暴期
// 隧道/上游优雅关闭 SSE（FIN 非 RST）→ body 流正常 EOF，SDK flush 判定
// finishReason 未赋值 → 以 error part 入队 InvalidResponseDataError
// "Response stream ended without a finish reason."——不经 reader.read() 拒绝路径、
// 无 statusCode → 旧重包装拦不到、Kilo 重试门不认 → 直达用户。
// 修复：最外层重包装拦截该 error part → 重包装 isRetryable:true（Kilo 会话级重试接管）。
const NO_FINISH_MSG = "Response stream ended without a finish reason.";
// 8a：error part 形态 —— SSE 产出 1 个正文 chunk 后直接 EOF（无 finish_reason、无 [DONE]）
const fakeFetch8a = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  const sse = `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta: { role: "assistant", content: "partial" }, finish_reason: null }] })}\n\n`;
  return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p8a = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch8a,
  failover: { chain: { models: [] } },
});
let err8a = null, text8a = "";
const keepAlive8 = setInterval(() => {}, 100);
try {
  const { stream } = await p8a.languageModel("glm-5.3-flash").doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    includeRawChunks: false,
  });
  for await (const part of stream) {
    if (part.type === "text-delta") text8a += part.delta ?? part.textDelta ?? "";
  }
} catch (e) { err8a = e; }
clearInterval(keepAlive8);
console.log("");
console.log("8a partial text:", JSON.stringify(text8a), "| error:", err8a?.name, "|", String(err8a?.message ?? "").slice(0, 90));
console.log("PASS nofinish-errorpart-retryable :", Boolean(err8a) && err8a[APICALL_MARKER] === true && err8a.isRetryable === true);
console.log("PASS nofinish-cause-preserved     :", String(err8a?.cause?.message ?? "").includes(NO_FINISH_MSG));
console.log("PASS nofinish-after-partial       :", text8a === "partial");

// 8b：裸抛形态 —— 同一文案错误直接从流上抛（不经 error part 的变体路径）
const fakeFetch8b = async () => {
  const err = new Error(NO_FINISH_MSG);
  err.name = "AI_InvalidResponseDataError";
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })}\n\n`));
      setTimeout(() => controller.error(err), 20);
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p8b = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch8b,
  failover: { chain: { models: [] } },
});
let err8b = null;
const keepAlive8b = setInterval(() => {}, 100);
try {
  const { stream } = await p8b.languageModel("glm-5.3-flash").doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    includeRawChunks: false,
  });
  for await (const _ of stream) { /* 收到首 chunk 后流报错 */ }
} catch (e) { err8b = e; }
clearInterval(keepAlive8b);
console.log("");
console.log("8b error:", err8b?.name, "|", String(err8b?.message ?? "").slice(0, 90));
console.log("PASS nofinish-thrown-retryable    :", Boolean(err8b) && err8b[APICALL_MARKER] === true && err8b.isRetryable === true);

// 8c：遥测留痕（stream_break_rewrap + noFinishReason 标记，事后可从 jsonl 区分形态）
// 8a（error part）必须带 noFinishReason:true + viaErrorPart:true；
// 8b 的裸抛错误经 SDK wrapResponseBodyStream 先包成「Failed to process successful
// response」2xx APICallError（cause 才是原错误）——isStreamBreakError 主路径接管，
// noFinishReason:false 属预期（文案在 cause 层，不重复标记）。
let rewrap8 = [];
try {
  const log8 = await readFile(join(process.env.XDG_DATA_HOME, "kilo", "failover-events.jsonl"), "utf8");
  const parsed8 = log8.trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.action === "stream_break_rewrap");
  rewrap8 = parsed8;
} catch { /* 无日志文件视为未写入 */ }
console.log("PASS nofinish-logged              :", rewrap8.some((e) => e.viaErrorPart === true && e.noFinishReason === true));

// 8d：误伤面检查——带 finish_reason 的正常流绝不被拦截（对照：同文案但不带该签名的错误不重包装）
const fakeFetch8d = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p8d = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch8d,
  failover: { chain: { models: [] } },
});
let out8d = "", err8d = null;
try {
  const { stream } = await p8d.languageModel("glm-5.3-flash").doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    includeRawChunks: false,
  });
  for await (const part of stream) {
    if (part.type === "text-delta") out8d += part.delta ?? part.textDelta ?? "";
  }
} catch (e) { err8d = e; }
console.log("PASS nofinish-normal-untouched    :", err8d === null && out8d.includes("[ok glm-5.3-flash]"));

// ── 回归 9：主模型冷却跳过（2026-09-26 体验专项）──────────────────────────
// 生产形态（failover-events.jsonl 21:51-21:53 实证）：主模型 glm-5.2 持续 503 期间，
// 每次调用都对已知故障主模型走 3 连重试+退避（~8s）才切到备用，且每条回复流首
// 重复同一条 ⚠️ [failover] 提示——体验差（用户原话「一直输出模型失败」）。
// 修复：① 冷却对全链生效——主模型上一轮刚降级过，本轮直接从首个未冷却备用起跑；
//      ② 切换通知去重——同一「主模型→备用」在 noticeCooldownMs 窗口内只注入一次；
//      ③ 全链冷却 → fail-fast 确定性 503（isRetryable，Kilo 重试门接管，冷却到期恢复）。
const gen9 = async (provider, model) => {
  const { stream } = await provider.languageModel(model).doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    includeRawChunks: false,
  });
  let out = "";
  for await (const part of stream) {
    if (part.type === "text-delta") out += part.delta ?? part.textDelta ?? "";
  }
  return out;
};

// 9a：主模型持续故障 → 第 1 轮全链重试后降级成功；第 2 轮直接跳过主模型（零 fetch）走备用
let calls9a = [];
const fakeFetch9a = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  calls9a.push(model);
  if (model === "glm-5.3-flash") {
    return new Response(JSON.stringify({ error: { message: "simulated upstream 500" } }), {
      status: 500, headers: { "content-type": "application/json" },
    });
  }
  return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p9a = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch9a,
  failover: { chain: { models: ["kimi-k2.6"] }, cooldownMs: 2000, noticeCooldownMs: 2000 },
});
const out9a1 = await gen9(p9a, "glm-5.3-flash"); // 第 1 轮：主模型 3 连失败 → 降级 kimi 成功
const c1 = calls9a.length; // 预期 4（glm×3 + kimi×1）
const out9a2 = await gen9(p9a, "glm-5.3-flash"); // 第 2 轮（冷却窗口内）：主模型被跳过
const c2 = calls9a.length; // 预期 5（只多了 kimi×1）
console.log("");
console.log("9a round1:", c1, "calls | round2:", c2, "calls");
console.log("PASS cooldown-skip-main       :", c1 === 4 && c2 === 5 && out9a2.includes("[ok kimi-k2.6]"));

// 9b：通知去重——第 1 轮切换有提示，冷却窗口内第 2 轮切换静默（无重复提示）
console.log("PASS notice-first-only        :", out9a1.includes("[failover]") && !out9a2.includes("[failover]"));

// 9c：冷却到期后主模型恢复探测（非永久跳过）
await new Promise((r) => setTimeout(r, 2100));
calls9a.length = 0;
const out9a3 = await gen9(p9a, "glm-5.3-flash");
console.log("9c after cooldown:", calls9a.join(", "));
console.log("PASS cooldown-expiry-retry    :", calls9a[0] === "glm-5.3-flash" && out9a3.includes("[ok kimi-k2.6]"));

// 9d：全链冷却 → fail-fast 确定性 503（不空转，fetch 零调用）
const fakeFetch9d = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  return new Response(JSON.stringify({ error: { message: "simulated upstream 500" } }), {
    status: 500, headers: { "content-type": "application/json" },
  });
};
const p9d2 = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch9d,
  failover: { chain: { models: ["kimi-k2.6"] }, cooldownMs: 30000 },
});
let err9dWarm = null;
try { await gen9(p9d2, "glm-5.3-flash"); } catch (e) { err9dWarm = e; }
let err9d = null;
const t9d = Date.now();
try { await gen9(p9d2, "glm-5.3-flash"); } catch (e) { err9d = e; }
const elapsed9d = Date.now() - t9d;
console.log("");
console.log("9d warm-up error:", err9dWarm?.statusCode, "| fail-fast error:", err9d?.statusCode, "| elapsed:", elapsed9d, "ms");
console.log("PASS all-cooling-fail-fast    :", err9dWarm?.statusCode === 500 && err9d?.statusCode === 503 && err9d?.isRetryable === true && elapsed9d < 100);

// 9e：备用冷却跳过仍照常工作（既有语义），链上还有未冷却模型可达
const fakeFetch9e = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  if (model === "kimi-k2.6" || model === "glm-5.3-flash") {
    return new Response(JSON.stringify({ error: { message: "simulated upstream 500" } }), {
      status: 500, headers: { "content-type": "application/json" },
    });
  }
  return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p9e = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch9e,
  failover: { chain: { models: ["glm-5.3-flash", "deepseek-v4.1-flash-1017"] }, cooldownMs: 30000 },
});
await gen9(p9e, "kimi-k2.6"); // 第 1 轮：kimi×3 失败冷却 → glm×3 失败冷却 → deepseek 成功（此时 glm 未冷却所以被真试了 3 次）
const out9e = await gen9(p9e, "kimi-k2.6"); // 第 2 轮：kimi 失败×3 → glm 冷却被跳过 → deepseek 成功
console.log("");
console.log("9e output:", JSON.stringify(out9e));
console.log("PASS standby-cooldown-skip    :", out9e.includes("[ok deepseek-v4.1-flash-1017]") && !out9e.includes("[failover]"));

// 9f：去重命中留遥测痕迹（notice_dedup）——静默切换不丢诊断
let dedup9f = [];
try {
  const log9f = await readFile(join(process.env.XDG_DATA_HOME, "kilo", "failover-events.jsonl"), "utf8");
  dedup9f = log9f.trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.action === "notice_dedup" && e.from === "glm-5.3-flash" && e.to === "kimi-k2.6");
} catch { /* 无日志文件视为未写入 */ }
console.log("PASS notice-dedup-logged      :", dedup9f.length >= 1);

// 9g：单元素链豁免——主模型冷却时空链仍照常直连重试（唯一模型没有可跳去处，
// 跳过 = 零执行 = 误抛全冷却 503），与 Kilo 原生单模型行为一致
let calls9g = [];
const fakeFetch9g = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  calls9g.push(model);
  return new Response(JSON.stringify({ error: { message: "simulated upstream 500" } }), {
    status: 500, headers: { "content-type": "application/json" },
  });
};
const p9g = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch9g,
  failover: { chain: { models: [] }, cooldownMs: 30000 },
});
await gen9(p9g, "solo-model").catch(() => {}); // 第 1 轮：3 连失败 → 冷却
calls9g.length = 0;
let err9g = null;
try { await gen9(p9g, "solo-model"); } catch (e) { err9g = e; }
console.log("");
console.log("9g attempts:", calls9g.join(", "), "| error:", err9g?.statusCode);
console.log("PASS single-model-exempt      :", calls9g.length === 3 && err9g?.statusCode === 500);

// ── 回归 9h：503 渠道/模型不可用（2026-09-27 查漏补缺）───────────────────────
// 生产实证（2026-09-27）：glm-5.2 渠道下线期上游统一报 503 model_not_found——
// 旧行为按可重试处理：每 hop 3 连重试空转 ~8s 才换链（且 trip 冷却 60s 连累健康渠道）。
// 新行为：isRetryable=false + isChannelUnavailable → 不重试立即换下一 hop（channel_fallback）；
// 全链渠道不可用 → 抛最后一个原始错误（不伪造全冷却 503）。
let calls9h = [];
const fakeFetch9h = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  calls9h.push(model);
  if (model === "glm-5.2") {
    return new Response(JSON.stringify({ error: { code: "model_not_found", message: "No available channel for model glm-5.2 under group svip (distributor)" } }), {
      status: 503, headers: { "content-type": "application/json" },
    });
  }
  return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p9h = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch9h,
  failover: { chain: { models: ["glm-5.3-flash", "deepseek-v4.1-flash-1017"] }, cooldownMs: 30000 },
});
const t9h = Date.now();
const out9h = await gen9(p9h, "glm-5.2"); // 主模型渠道不可用 → 零重试直接换链（链 = 请求模型 + chain.models）
const elapsed9h = Date.now() - t9h;
console.log("");
console.log("9h attempts:", calls9h.join(", "), "| elapsed:", elapsed9h, "ms");
console.log("PASS channel-unavail-no-retry:", JSON.stringify(calls9h) === JSON.stringify(["glm-5.2", "glm-5.3-flash"]) && out9h.includes("[ok glm-5.3-flash]") && elapsed9h < 500);

// 9i：全链渠道不可用 → 快速失败抛最后原始错误（不空转、不触发全冷却 503 分支）
let calls9i = [];
const fakeFetch9i = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  calls9h.push(model); calls9i.push(model);
  return new Response(JSON.stringify({ error: { code: "model_not_found", message: `No available channel for model ${model} under group svip (distributor)` } }), {
    status: 503, headers: { "content-type": "application/json" },
  });
};
const p9i = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch9i,
  failover: { chain: { models: ["kimi-k2.6", "deepseek-v4.1-flash-1017"] }, cooldownMs: 30000 },
});
const t9i = Date.now();
let err9i = null;
try { await gen9(p9i, "glm-5.3-flash"); } catch (e) { err9i = e; }
const elapsed9i = Date.now() - t9i;
console.log("9i attempts:", calls9i.join(", "), "| elapsed:", elapsed9i, "ms | err:", err9i?.statusCode);
console.log("PASS all-channel-unavail-fast :", calls9i.length === 3 && err9i?.statusCode === 503 && /No available channel/.test(String(err9i?.message ?? err9i)) && elapsed9i < 500);

// ── 回归 9j：404 NO_ROUTE_CANDIDATE 渠道不可用（2026-09-28 查漏补缺）──────────
// 生产实证（2026-09-28 07:29）：glm-5.3-flash 渠道下线期网关回
// 404 {"code":"NO_ROUTE_CANDIDATE","msg":"no active channel candidate for model (protocol=openai)"}
// ——旧行为：isChannelUnavailable 只认 503 → 404 走 fatal 直通，用户看到裸报错且
// 放弃整条链（本会话 07:29 实证 action=fatal 直接抛出）。
// 新行为：与 503 兄弟报文同语义——不重试立即换下一 hop（channel_fallback），全链不可用快速失败。
let calls9j = [];
const fakeFetch9j = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  calls9j.push(model);
  if (model === "glm-5.3-flash") {
    return new Response(JSON.stringify({ error: { code: "NO_ROUTE_CANDIDATE", message: "no active channel candidate for model (protocol=openai)" } }), {
      status: 404, headers: { "content-type": "application/json" },
    });
  }
  return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p9j = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch9j,
  failover: { chain: { models: ["kimi-k2.6", "deepseek-v4.1-flash-1017"] }, cooldownMs: 30000 },
});
const t9j = Date.now();
const out9j = await gen9(p9j, "glm-5.3-flash"); // 主模型 404 渠道不可用 → 零重试直接换链
const elapsed9j = Date.now() - t9j;
console.log("");
console.log("9j attempts:", calls9j.join(", "), "| elapsed:", elapsed9j, "ms");
console.log("PASS route404-fallback-no-retry:", JSON.stringify(calls9j) === JSON.stringify(["glm-5.3-flash", "kimi-k2.6"]) && out9j.includes("[ok kimi-k2.6]") && elapsed9j < 500);

// 9k：404 但非渠道类报文（普通 Not Found）仍 fatal 直通——渠道不可用判定不得扩大化
let calls9k = [];
const fakeFetch9k = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  calls9k.push(model);
  return new Response(JSON.stringify({ error: { message: "Not Found" } }), {
    status: 404, headers: { "content-type": "application/json" },
  });
};
const p9k = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch9k,
  failover: { chain: { models: ["kimi-k2.6", "deepseek-v4.1-flash-1017"] }, cooldownMs: 30000 },
});
let err9k = null;
const t9k = Date.now();
try { await gen9(p9k, "glm-5.3"); } catch (e) { err9k = e; }
const elapsed9k = Date.now() - t9k;
console.log("9k attempts:", calls9k.join(", "), "| elapsed:", elapsed9k, "ms | err:", err9k?.statusCode);
console.log("PASS plain404-still-fatal      :", calls9k.length === 1 && err9k?.statusCode === 404 && elapsed9k < 500);

// 9l：404 渠道不可用但 code 只在 body.code（message 为空）——共享提取必须从 data.code 命中
// （dual-review 必修项：code 不进 message 的形态不能漏判 → 仍应零重试换链）
let calls9l = [];
const fakeFetch9l = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  calls9l.push(model);
  if (model === "glm-5.3-flash") {
    return new Response(JSON.stringify({ code: "NO_ROUTE_CANDIDATE", msg: "no active channel candidate for model (protocol=openai)", data: null }), {
      status: 404, headers: { "content-type": "application/json" },
    });
  }
  return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p9l = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch9l,
  failover: { chain: { models: ["kimi-k2.6", "deepseek-v4.1-flash-1017"] }, cooldownMs: 30000 },
});
const out9l = await gen9(p9l, "glm-5.3-flash");
console.log("9l attempts:", calls9l.join(", "));
console.log("PASS bodycode404-fallback     :", JSON.stringify(calls9l) === JSON.stringify(["glm-5.3-flash", "kimi-k2.6"]) && out9l.includes("[ok kimi-k2.6]"));

// 9m：404 渠道不可用会标记当前模型冷却（避免反复请求已知下线渠道），但只影响本模型、
// 不污染链上其他模型——第 2 轮应直接跳过冷却的主模型走备用（cooldown-skip 行为正确）。
let calls9m = [];
const fakeFetch9m = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  calls9m.push(model);
  if (model === "glm-5.3-flash") {
    return new Response(JSON.stringify({ code: "NO_ROUTE_CANDIDATE", message: "no active channel candidate for model (protocol=openai)" }), {
      status: 404, headers: { "content-type": "application/json" },
    });
  }
  return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p9m = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch9m,
  failover: { chain: { models: ["kimi-k2.6"] }, cooldownMs: 30000, noticeCooldownMs: 30000 },
});
await gen9(p9m, "glm-5.3-flash"); // 第 1 轮：404 → 标记冷却 → 换 kimi 成功
const callsAfterRound1 = calls9m.length;
const out9m = await gen9(p9m, "glm-5.3-flash"); // 第 2 轮：主模型冷却中 → skip_cooldown 直跳备用
console.log("9m round1 calls:", callsAfterRound1, "| round2:", calls9m.slice(callsAfterRound1).join(", "));
console.log("PASS route404-cools-self-only  :", callsAfterRound1 === 2 && out9m.includes("[ok kimi-k2.6]") && calls9m.slice(callsAfterRound1)[0] === "kimi-k2.6");

// 9n：全链冷却 fail-fast 503 附 retry-after（2026-09-29 dual_review 必修项⑥）——
// 生产遥测实证：冷却期 Kilo 会话级重试每 4-20s 重撞 fail-fast（exhausted_cooldown
// 一日 54 条）。修法：503 带 responseHeaders.retry-after=剩余秒数，守约下游按节奏退避。
// 断言：APICallError.responseHeaders 是 Record 且值 = 剩余冷却秒（1..30，fail-fast 立即返回远早于 30s 冷却到期）。
// 2026-10-04 用户指示：错误正文必须全部是上游返回的错误原文，不得包装自有文案——
// 断言正文逐字节等于最近一次失败的上游 message（2026-10-19 再次确认直接透传，
// 不带「hx-failover: 全链…」计数前缀），且不残留任何自有话术（「均在冷却中」等）。
const fakeFetch9n = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  const message = model === "glm-5.3-flash" ? "primary channel exploded" : "backup tunnel down";
  return new Response(JSON.stringify({ error: { message } }), {
    status: 500, headers: { "content-type": "application/json" },
  });
};
const p9n = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch9n,
  failover: { chain: { models: ["kimi-k2.6"] }, cooldownMs: 30000 },
});
await gen9(p9n, "glm-5.3-flash").catch(() => {}); // 预热：3 连失败 → 全链冷却
let err9n = null;
try { await gen9(p9n, "glm-5.3-flash"); } catch (e) { err9n = e; }
const raVal = err9n?.responseHeaders?.["retry-after"]; // SDK 契约：responseHeaders 是 Record（Object.fromEntries），非 Headers 实例
console.log("");
console.log("9n fail-fast:", err9n?.statusCode, "| retry-after:", raVal, "| message:", JSON.stringify(String(err9n?.message ?? "")));
console.log("PASS cooldown503-retry-after  :", err9n?.statusCode === 503 && Number(raVal) >= 1 && Number(raVal) <= 30 && err9n?.isRetryable === true);
console.log("PASS cooldown503-upstream-only:", err9n?.message === "backup tunnel down"); // 2026-10-19：错误正文只透传上游原文，无自有前缀

// 9o：退避期可被 abortSignal 立即打断（2026-09-29 dual_review 必修项⑤）——
// 旧行为：sleep(500/1500ms) 不感知 signal，用户取消后仍睡满全程才返回（迟滞+浪费）。
// 断言：失败模型每次调用后进入退避，主流程中途 abort；elapsed < 400ms（远小于
// 完整 500+1500 退避），错误为取消类（AbortError 直通不换模型）。
let calls9o = [];
const ctl9o = new AbortController();
const fakeFetch9o = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  calls9o.push(model);
  // 确定性触发（dual_review r2 必修项：固定 200ms setTimeout 依赖事件循环时序，
  // 首 fetch 未在窗内完成会 flaky）：abort 定时器在 fetch 已 resolve 后才注册——
  // 「第 1 次调用已失败 + 已进入 500ms 退避」必然成立，50ms << 退避 500ms。
  if (calls9o.length === 1) setTimeout(() => ctl9o.abort(), 50);
  return new Response(JSON.stringify({ error: { message: "simulated upstream 500" } }), {
    status: 500, headers: { "content-type": "application/json" },
  });
};
const p9o = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch9o,
  failover: { chain: { models: [] }, cooldownMs: 30000 },
});
const t9o = Date.now();
let err9o = null;
try {
  await p9o.languageModel("solo-model").doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
    includeRawChunks: false,
    abortSignal: ctl9o.signal,
  });
} catch (e) { err9o = e; }
const elapsed9o = Date.now() - t9o;
console.log("9o attempts:", calls9o.join(", "), "| elapsed:", elapsed9o, "ms | err:", err9o?.name ?? err9o?.message);
// 期望：1 次调用后进入 500ms 退避，50ms（自 fetch resolve 起）时 abort 打断；
// 取消类错误直通（isCancellation），不再重试/换模型 → attempts 恒 1、
// elapsed < 400ms 证立即性（无修复时睡满 500+1500 退避 ≥2s）。
console.log("PASS backoff-abort-immediate   :", calls9o.length === 1 && elapsed9o < 400 && (err9o?.name === "AbortError" || err9o?.code === "ABORT_ERR"));

// ── 回归 9p-9s：渠道不可用签名与状态码家族解耦（2026-10-01 21:50 根治）──────
// 生产实证（2026-10-01 21:50:37Z 遥测 action=fatal status=404）：9527 网关对
// glm-5.3-flash 间歇回 404 {"error":{"message":"Model not exist.","code":"model_not_found"}}。
// 旧行为：404 家族正则只认 NO_ROUTE_CANDIDATE → isChannelUnavailable 判否 → fatal
// 直通，整条健康降级链被放弃（1 分钟后同模型成功，21:41/21:51 gate_release 实证）。
// 根治：CHANNEL_UNAVAILABLE_RE 统一签名，404/503 同口径命中 → channel_fallback。

// 9p：404 + model_not_found + "Model not exist."（本次生产事故原样报文）→ 零重试换链
let calls9p = [];
const fakeFetch9p = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  calls9p.push(model);
  if (model === "glm-5.3-flash") {
    return new Response(JSON.stringify({ error: { message: "Model not exist.", type: "invalid_request_error", param: "", code: "model_not_found" } }), {
      status: 404, headers: { "content-type": "application/json" },
    });
  }
  return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p9p = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch9p,
  failover: { chain: { models: ["kimi-k2.6", "deepseek-v4.1-flash-1017"] }, cooldownMs: 30000 },
});
const t9p = Date.now();
const out9p = await gen9(p9p, "glm-5.3-flash"); // 事故原样形态：主模型 404 → 必须零重试换链
const elapsed9p = Date.now() - t9p;
console.log("");
console.log("9p attempts:", calls9p.join(", "), "| elapsed:", elapsed9p, "ms");
console.log("PASS notexist404-fallback   :", JSON.stringify(calls9p) === JSON.stringify(["glm-5.3-flash", "kimi-k2.6"]) && out9p.includes("[ok kimi-k2.6]") && elapsed9p < 500);

// 9q：503 + 同报文变体（model_not_found 只在 body.code，message 是 "Model not exist."）
// ——统一签名下 503 入口同口径，不因措辞换状态码再漏（防回归：hx-client 侧正则同源）
let calls9q = [];
const fakeFetch9q = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  calls9q.push(model);
  if (model === "glm-5.3-flash") {
    return new Response(JSON.stringify({ error: { message: "Model not exist.", code: "model_not_found" } }), {
      status: 503, headers: { "content-type": "application/json" },
    });
  }
  return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p9q = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch9q,
  failover: { chain: { models: ["kimi-k2.6"] }, cooldownMs: 30000 },
});
const t9q = Date.now();
const out9q = await gen9(p9q, "glm-5.3-flash");
const elapsed9q = Date.now() - t9q;
console.log("9q attempts:", calls9q.join(", "), "| elapsed:", elapsed9q, "ms");
console.log("PASS notexist503-fallback   :", JSON.stringify(calls9q) === JSON.stringify(["glm-5.3-flash", "kimi-k2.6"]) && out9q.includes("[ok kimi-k2.6]") && elapsed9q < 500);

// 9s：网关「全链熔断」两套新措辞（2026-10-07 实测：glm-5.3 渠道下线，网关回
//   503 {"code":"ALL_CHANNELS_DEGRADED","message":"all channels circuit-open, nearest cooldown in Ns"}
//   502 {"code":"UPSTREAM_UNAVAILABLE","message":"all candidates失败"}
// 语义同「无可用渠道」：必须**零重试**快速换链，绝不能当 503 过载走 2s/6s 退避 + trip 断路器
// （旧行为：每步白付 ~8s 退避，用户体感「小慢」）。
for (const [tag, mkResp, wantFallback] of [
  ["9s1-degraded-503", () => new Response(JSON.stringify({ error: { code: "ALL_CHANNELS_DEGRADED", message: "all channels circuit-open, nearest cooldown in 27s" } }), { status: 503, headers: { "content-type": "application/json" } }), true],
  ["9s2-candidates-502", () => new Response(JSON.stringify({ error: { code: "UPSTREAM_UNAVAILABLE", message: "all candidates failed" } }), { status: 502, headers: { "content-type": "application/json" } }), true],
]) {
  let calls = [];
  const fakeFetch = async (url, init) => {
    let model = "?";
    try { model = JSON.parse(init.body).model; } catch {}
    calls.push(model);
    if (model === "glm-5.3") return mkResp();
    return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const provider = createHxFailover({
    name: "hx", baseURL: "https://stub.local/v1", apiKey: "k", fetch: fakeFetch,
    failover: { chain: { models: ["glm-5.3-flash", "kimi-k2.6"] }, cooldownMs: 30000 },
  });
  const t0 = Date.now();
  const out = await gen9(provider, "glm-5.3");
  const elapsed = Date.now() - t0;
  // 期望：glm-5.3 一次即换链到 glm-5.3-flash 成功；零重试 => 无 2s/6s 退避
  console.log(`${tag} attempts:`, calls.join(","), "| elapsed:", elapsed, "ms");
  console.log(`PASS ${tag} :`,
    JSON.stringify(calls) === JSON.stringify(["glm-5.3", "glm-5.3-flash"]) &&
    out.includes("[ok glm-5.3-flash]") && elapsed < 500);
}

// 9r：全链同签名 404 model_not_found → channel_exhausted 抛**原始 404**（真 404 不得
// 被伪造的 503 兜底掩盖——保留可诊断性；markFailed 已按模型短 TTL 负缓存）
let calls9r = [];
const fakeFetch9r = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  calls9r.push(model);
  return new Response(JSON.stringify({ error: { message: "Model not exist.", code: "model_not_found" } }), {
    status: 404, headers: { "content-type": "application/json" },
  });
};
const p9r = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch9r,
  failover: { chain: { models: ["kimi-k2.6", "deepseek-v4.1-flash-1017"] }, cooldownMs: 30000 },
});
const t9r = Date.now();
let err9r = null;
try { await gen9(p9r, "glm-5.3-flash"); } catch (e) { err9r = e; }
const elapsed9r = Date.now() - t9r;
console.log("9r attempts:", calls9r.join(", "), "| elapsed:", elapsed9r, "ms | err status:", err9r?.statusCode);
console.log("PASS notexist-allchain-original404 :", calls9r.length === 3 && err9r?.statusCode === 404 && /Model not exist/.test(String(err9r?.responseBody ?? err9r?.message ?? "")) && elapsed9r < 500);

// 9s：404 + 描述性 not available 文本但无渠道签名 → 仍 fatal 直通（误伤面不扩大）
let calls9s = 0;
const fakeFetch9s = async () => {
  calls9s++;
  return new Response(JSON.stringify({ error: { message: "This endpoint is deprecated and no longer in service.", type: "invalid_request_error" } }), {
    status: 404, headers: { "content-type": "application/json" },
  });
};
const p9s = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch9s,
  failover: { chain: { models: ["kimi-k2.6"] }, cooldownMs: 30000 },
});
let err9s = null;
const t9s = Date.now();
try { await gen9(p9s, "glm-5.3-flash"); } catch (e) { err9s = e; }
const elapsed9s = Date.now() - t9s;
console.log("9s attempts:", calls9s, "| elapsed:", elapsed9s, "ms | err:", err9s?.statusCode);
console.log("PASS descript404-still-fatal :", calls9s === 1 && err9s?.statusCode === 404 && elapsed9s < 500);

// ── 回归 10：413 request body too large 自救（2026-10-24 专项）─────────────
// 生产形态：会话累积大附件/超长工具输出后，每个回合 body 都超过网关体积上限 →
// 413 fatal 直死（3 天 37 次，跨三条不同上游同文案）。修复=按级别裁剪 prompt
// 副本后原地重试**同一模型**（体积与模型无关，换 hop 只会再撞一次）。
const shrinkRun = async (provider, model, prompt) => {
  const { stream } = await provider.languageModel(model).doStream({ prompt, includeRawChunks: false });
  let out = "";
  for await (const part of stream) {
    if (part.type === "text-delta") out += part.delta ?? part.textDelta ?? "";
  }
  return out;
};
const BODY_LIMIT = 40000;
const bodySizes = [];
const fakeFetch10a = async (url, init) => {
  const bytes = Buffer.byteLength(String(init.body ?? ""));
  bodySizes.push(bytes);
  if (bytes > BODY_LIMIT) {
    return new Response(JSON.stringify({ error: { message: "Request body is too large" } }), {
      status: 413, headers: { "content-type": "application/json" },
    });
  }
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p10a = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch10a,
  failover: { chain: { models: ["glm-5.3-flash", "kimi-k2.6"] }, cooldownMs: 30000 },
});
// 80KB 工具输出 + 一个附件 → 首包必然超限；level 1 裁剪工具输出后应降到限内
const bigPrompt = [
  { role: "system", content: "你是助手" },
  { role: "user", content: [{ type: "text", text: "读一下这个大文件" }] },
  { role: "assistant", content: [{ type: "tool-call", toolCallId: "t1", toolName: "read", input: { path: "big.txt" } }] },
  { role: "tool", content: [{ type: "tool-result", toolCallId: "t1", toolName: "read", output: { type: "text", value: "x".repeat(80000) } }] },
  { role: "user", content: [{ type: "text", text: "继续" }, { type: "file", mediaType: "image/png", data: "A".repeat(3000) }] },
];
const err10a = { value: null };
let out10a = "";
try { out10a = await shrinkRun(p10a, "glm-5.3-flash", bigPrompt); } catch (e) { err10a.value = e; }
console.log("10a body sizes:", bodySizes.join(" -> "), "| served:", JSON.stringify(out10a.slice(0, 30)));
console.log("PASS body413-shrink-retry :",
  err10a.value === null && bodySizes.length === 2 && bodySizes[0] > BODY_LIMIT &&
  bodySizes[1] <= BODY_LIMIT && out10a.includes("[ok glm-5.3-flash]"));

// 10b：同一模型不换 hop —— calls 记录模型名，两次必须是同一模型（不是链上后继）
const models10b = [];
const fakeFetch10b = async (url, init) => {
  const bytes = Buffer.byteLength(String(init.body ?? ""));
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  models10b.push(model);
  bodySizes.push(bytes);
  if (bytes > BODY_LIMIT) {
    return new Response(JSON.stringify({ error: { message: "request body too large" } }), {
      status: 413, headers: { "content-type": "application/json" },
    });
  }
  return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p10b = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch10b,
  failover: { chain: { models: ["glm-5.3-flash", "kimi-k2.6"] }, cooldownMs: 30000 },
});
let err10b = null;
try { await shrinkRun(p10b, "glm-5.3-flash", bigPrompt); } catch (e) { err10b = e; }
console.log("10b models:", models10b.join(" -> "));
console.log("PASS body413-no-hop-switch:", err10b === null && models10b.length === 2 && models10b[0] === models10b[1] && models10b[0] === "glm-5.3-flash");

// 10c：无可裁剪内容（小请求）→ 不空转，原样 fatal 抛出 413
let calls10c = 0;
const fakeFetch10c = async () => {
  calls10c++;
  return new Response(JSON.stringify({ error: { message: "Request body is too large" } }), {
    status: 413, headers: { "content-type": "application/json" },
  });
};
const p10c = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch10c,
  failover: { chain: { models: ["glm-5.3-flash", "kimi-k2.6"] }, cooldownMs: 30000 },
});
let err10c = null;
try { await shrinkRun(p10c, "glm-5.3-flash", [{ role: "user", content: [{ type: "text", text: "hi" }] }]); } catch (e) { err10c = e; }
console.log("10c calls:", calls10c, "| err status:", err10c?.statusCode);
console.log("PASS body413-no-shrinkable :", calls10c === 1 && err10c?.statusCode === 413);

// 10d：纯长文本入参只能靠 level 3（丢弃早期历史）救——证明逐级升级逻辑生效
const bodySizes10d = [];
const fakeFetch10d = async (url, init) => {
  const bytes = Buffer.byteLength(String(init.body ?? ""));
  bodySizes10d.push(bytes);
  if (bytes > BODY_LIMIT) {
    return new Response(JSON.stringify({ error: { message: "Request body is too large" } }), {
      status: 413, headers: { "content-type": "application/json" },
    });
  }
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p10d = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch10d,
  failover: { chain: { models: ["glm-5.3-flash"] }, cooldownMs: 30000 },
});
const longTextPrompt = [
  { role: "system", content: "你是助手" },
  { role: "user", content: [{ type: "text", text: "y".repeat(90000) }] },
  { role: "assistant", content: [{ type: "text", text: "收到" }] },
  { role: "user", content: [{ type: "text", text: "现在做别的" }] },
];
let err10d = null;
try { await shrinkRun(p10d, "glm-5.3-flash", longTextPrompt); } catch (e) { err10d = e; }
console.log("10d body sizes:", bodySizes10d.join(" -> "));
console.log("PASS body413-escalate-l3  :",
  err10d === null && bodySizes10d.length === 2 && bodySizes10d[0] > BODY_LIMIT && bodySizes10d[1] <= BODY_LIMIT);

// 10e：遥测写入 body_shrink_retry（可观测性：事后能从 failover-events.jsonl 复盘）
const log10e = (await readFile(join(process.env.XDG_DATA_HOME, "kilo", "failover-events.jsonl"), "utf8"))
  .trim().split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const shrinkEvents = log10e.filter((e) => e.action === "body_shrink_retry");
console.log("10e shrink events:", shrinkEvents.length, JSON.stringify(shrinkEvents[0] ?? null));
console.log("PASS body413-telemetry    :",
  shrinkEvents.length >= 2 && shrinkEvents.every((e) => e.bytesAfter < e.bytesBefore) && typeof shrinkEvents[0]?.level === "number");

// 10f：单条当前 user 长文本也必须可救。此前 level 3 只丢早期历史，
// system + 单条当前 user 的形态三次都无可裁剪项，直接 fatal（生产 413 零自救的对应形态）。
const raw10f = [];
const bodySizes10f = [];
const fakeFetch10f = async (url, init) => {
  const raw = String(init.body ?? "");
  raw10f.push(raw);
  bodySizes10f.push(Buffer.byteLength(raw));
  if (Buffer.byteLength(raw) > BODY_LIMIT) {
    return new Response(JSON.stringify({ error: { message: "request body too large" } }), {
      status: 413, headers: { "content-type": "application/json" },
    });
  }
  return new Response(sseOk("glm-5.3-flash"), { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p10f = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch10f,
  failover: { chain: { models: ["glm-5.3-flash"] }, cooldownMs: 30000 },
});
const prompt10f = [
  { role: "system", content: "你是助手" },
  { role: "user", content: [{ type: "text", text: "u".repeat(90000) }] },
];
let err10f = null;
try { await shrinkRun(p10f, "glm-5.3-flash", prompt10f); } catch (e) { err10f = e; }
const final10f = JSON.parse(raw10f.at(-1) ?? "{}");
console.log("10f body sizes:", bodySizes10f.join(" -> "), "| err:", err10f?.statusCode);
console.log("PASS body413-current-user  :",
  err10f === null && bodySizes10f.length === 2 && bodySizes10f[1] <= BODY_LIMIT &&
  String(final10f.messages?.at(-1)?.content ?? "").includes("已截断") &&
  prompt10f[1].content[0].text.length === 90000); // 原 prompt 不得被原地改写

// 10g：最后一条 user 之后的当前回合也可能携带超大推理、助手文本和工具参数。
// 最终级必须截断这些部分，同时保留 tool-call/tool-result 配对与原始 prompt。
const raw10g = [];
const bodySizes10g = [];
const fakeFetch10g = async (url, init) => {
  const raw = String(init.body ?? "");
  raw10g.push(raw);
  bodySizes10g.push(Buffer.byteLength(raw));
  if (Buffer.byteLength(raw) > BODY_LIMIT) {
    return new Response(JSON.stringify({ error: { message: "request body too large" } }), {
      status: 413, headers: { "content-type": "application/json" },
    });
  }
  return new Response(sseOk("glm-5.3-flash"), { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p10g = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch10g,
  failover: { chain: { models: ["glm-5.3-flash"] }, cooldownMs: 30000 },
});
const prompt10g = [
  { role: "system", content: "你是助手" },
  { role: "user", content: [{ type: "text", text: "写入文件后继续" }] },
  { role: "assistant", content: [
    { type: "reasoning", text: "r".repeat(50000) },
    { type: "text", text: "a".repeat(50000) },
    { type: "tool-call", toolCallId: "t10g", toolName: "write", input: { path: "a.txt", content: "z".repeat(90000) } },
  ] },
  { role: "tool", content: [{ type: "tool-result", toolCallId: "t10g", toolName: "write", output: { type: "text", value: "done" } }] },
];
let err10g = null;
try { await shrinkRun(p10g, "glm-5.3-flash", prompt10g); } catch (e) { err10g = e; }
const final10g = JSON.parse(raw10g.at(-1) ?? "{}");
const assistant10g = final10g.messages?.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
let args10g = null;
try { args10g = JSON.parse(assistant10g?.tool_calls?.[0]?.function?.arguments ?? "null"); } catch {}
console.log("10g body sizes:", bodySizes10g.join(" -> "), "| err:", err10g?.statusCode);
console.log("PASS body413-current-tools :",
  err10g === null && bodySizes10g.length === 4 && bodySizes10g.at(-1) <= BODY_LIMIT &&
  args10g?._kilo_truncated === true && typeof args10g?.preview === "string" &&
  final10g.messages?.some((m) => m.role === "tool" && m.tool_call_id === "t10g") &&
  prompt10g[2].content[2].input.content.length === 90000);

// 10h：状态码被包装成 500、报文仍是 body too large 时，也必须先裁剪自救；
// 不得按普通 500 原体重试/换 hop（注释承诺的签名兜底此前实际进不了该分支）。
const models10h = [];
const bodySizes10h = [];
const fakeFetch10h = async (url, init) => {
  const raw = String(init.body ?? "");
  bodySizes10h.push(Buffer.byteLength(raw));
  let model = "?";
  try { model = JSON.parse(raw).model; } catch {}
  models10h.push(model);
  if (Buffer.byteLength(raw) > BODY_LIMIT) {
    return new Response(JSON.stringify({ error: { message: "request body too large" } }), {
      status: 500, headers: { "content-type": "application/json" },
    });
  }
  return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p10h = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch10h,
  failover: { chain: { models: ["glm-5.3-flash", "kimi-k2.6"] }, cooldownMs: 30000 },
});
let err10h = null;
try { await shrinkRun(p10h, "glm-5.3-flash", bigPrompt); } catch (e) { err10h = e; }
console.log("10h models:", models10h.join(" -> "), "| body sizes:", bodySizes10h.join(" -> "));
console.log("PASS body500-shrink-retry :",
  err10h === null && models10h.length === 2 && models10h.every((m) => m === "glm-5.3-flash") &&
  bodySizes10h.at(-1) <= BODY_LIMIT);

// 10i：持续 413 时裁剪级别有上限（3 级 + 首次原包 = 4 次），不得因 attempt -= 1 无限循环。
const bodySizes10i = [];
const fakeFetch10i = async (url, init) => {
  bodySizes10i.push(Buffer.byteLength(String(init.body ?? "")));
  return new Response(JSON.stringify({ error: { message: "request body too large" } }), {
    status: 413, headers: { "content-type": "application/json" },
  });
};
const p10i = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch10i,
  failover: { chain: { models: ["glm-5.3-flash"] }, cooldownMs: 30000 },
});
let err10i = null;
try { await shrinkRun(p10i, "glm-5.3-flash", bigPrompt); } catch (e) { err10i = e; }
console.log("10i body sizes:", bodySizes10i.join(" -> "), "| err:", err10i?.statusCode);
console.log("PASS body413-shrink-cap :",
  err10i?.statusCode === 413 && bodySizes10i.length === 4);

// 10j：生产实况尺寸（约 12MB）单条当前 user 文本——最终级必须降到网关限内并成功重试。
// 对应 2026-10-24 06:05 实证：kimi-k3.1-pro 11,961,639 字节 body 413。
const bodySizes10j = [];
const fakeFetch10j = async (url, init) => {
  const bytes = Buffer.byteLength(String(init.body ?? ""));
  bodySizes10j.push(bytes);
  if (bytes > BODY_LIMIT) {
    return new Response(JSON.stringify({ error: { message: "request body too large" } }), {
      status: 413, headers: { "content-type": "application/json" },
    });
  }
  return new Response(sseOk("glm-5.3-flash"), { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p10j = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch10j,
  failover: { chain: { models: ["glm-5.3-flash"] }, cooldownMs: 30000 },
});
let err10j = null;
try {
  await shrinkRun(p10j, "glm-5.3-flash", [
    { role: "system", content: "你是助手" },
    { role: "user", content: [{ type: "text", text: "x".repeat(12 * 1024 * 1024) }] },
  ]);
} catch (e) { err10j = e; }
console.log("10j body sizes:", bodySizes10j.join(" -> "), "| err:", err10j?.statusCode);
console.log("PASS body413-12mb-user :",
  err10j === null && bodySizes10j.length === 2 &&
  bodySizes10j[0] > 11 * 1024 * 1024 && bodySizes10j[1] <= BODY_LIMIT);

// ── 回归 11：400 模型级区域策略错误按渠道不可用换 hop（2026-10-24 查漏补缺）──
// 生产实证：2026-10-22 06:57-08:20 deepseek-v4.1-flash-1017 连续 169 次 400
// "This Go model requires Global regions..." 全部 fatal 直通（占同期 fatal 79%），
// 而链上其他模型健康——本应立即换 hop，而不是每轮打死回合。
const POLICY_400 = "Upstream request failed: This Go model requires Global regions. Select Global in your workspace's Privacy settings to use it.";
const calls11a = [];
const fakeFetch11a = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  calls11a.push(model);
  if (model === "deepseek-v4.1-flash-1017") {
    return new Response(JSON.stringify({ error: { message: POLICY_400 } }), {
      status: 400, headers: { "content-type": "application/json" },
    });
  }
  return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p11a = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch11a,
  failover: { chain: { models: ["deepseek-v4.1-flash-1017", "glm-5.3-flash"] }, cooldownMs: 30000 },
});
const t11a = Date.now();
let out11a = "";
let err11a = null;
try { out11a = await gen9(p11a, "deepseek-v4.1-flash-1017"); } catch (e) { err11a = e; }
console.log("11a attempts:", calls11a.join(", "), "| elapsed:", Date.now() - t11a, "ms");
console.log("PASS policy400-hop-fallback :",
  err11a === null && JSON.stringify(calls11a) === JSON.stringify(["deepseek-v4.1-flash-1017", "glm-5.3-flash"]) &&
  out11a.includes("[ok glm-5.3-flash]") && Date.now() - t11a < 500);

// 11b：普通 400（参数/协议错误）不得被误纳入换 hop——仍 fatal 直通且只请求一次
const calls11b = [];
const fakeFetch11b = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  calls11b.push(model);
  return new Response(JSON.stringify({ error: { message: "Invalid request: temperature must be between 0 and 2" } }), {
    status: 400, headers: { "content-type": "application/json" },
  });
};
const p11b = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch11b,
  failover: { chain: { models: ["deepseek-v4.1-flash-1017", "glm-5.3-flash"] }, cooldownMs: 30000 },
});
let err11b = null;
try { await gen9(p11b, "deepseek-v4.1-flash-1017"); } catch (e) { err11b = e; }
console.log("11b attempts:", calls11b.join(", "), "| err status:", err11b?.statusCode);
console.log("PASS plain400-still-fatal   :", calls11b.length === 1 && err11b?.statusCode === 400);

// 11c/11d：402 只放行已实证的模型级余额签名；普通 402 不得泛化换 hop。
// 生产证据：2026-10-24 04:12 kimi-k3.1-pro "insufficient personal balance" fatal。
for (const [tag, message, shouldFallback] of [
  ["quota402-hop-fallback", "insufficient personal balance", true],
  ["plain402-still-fatal", "Payment required", false],
]) {
  const calls = [];
  const fakeFetch = async (url, init) => {
    let model = "?";
    try { model = JSON.parse(init.body).model; } catch {}
    calls.push(model);
    if (model === "kimi-k3.1-pro") {
      return new Response(JSON.stringify({ error: { message } }), {
        status: 402, headers: { "content-type": "application/json" },
      });
    }
    return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const provider = createHxFailover({
    name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch,
    failover: { chain: { models: ["kimi-k3.1-pro", "glm-5.3-flash"] }, cooldownMs: 30000 },
  });
  let out = "";
  let err = null;
  try { out = await gen9(provider, "kimi-k3.1-pro"); } catch (e) { err = e; }
  const passed = shouldFallback
    ? err === null && JSON.stringify(calls) === JSON.stringify(["kimi-k3.1-pro", "glm-5.3-flash"]) && out.includes("[ok glm-5.3-flash]")
    : calls.length === 1 && err?.statusCode === 402;
  console.log(`${tag} attempts:`, calls.join(", "), "| err:", err?.statusCode);
  console.log(`PASS ${tag} :`, passed);
}

// ── 回归 12：singleModel 硬锁（单模型能力测试模式）──────────────────────
// 无论调用方请求哪个模型、配置里还有什么 fallback，provider 都必须只请求 pinned 模型，
// 且 hxFailoverChain 只暴露一个候选。未设置 singleModel 时必须保持原链语义。
const p12off = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: async () => new Response(sseOk("off")),
  failover: { chain: { models: ["glm-5.3-flash"] } },
});
console.log("PASS single-model-off-chain   :", JSON.stringify(p12off.languageModel("deepseek-v4.1-flash-1017").hxFailoverChain) === JSON.stringify(["deepseek-v4.1-flash-1017", "glm-5.3-flash"]));

let calls12 = [];
const p12 = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub",
  fetch: async (url, init) => {
    let model = "?";
    try { model = JSON.parse(init.body).model; } catch {}
    calls12.push(model);
    return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
  },
  failover: { chain: { models: ["glm-5.3-flash"] } },
  singleModel: "kimi-k2.6",
});
const chain12 = p12.languageModel("deepseek-v4.1-flash-1017").hxFailoverChain;
const out12 = await gen9(p12, "deepseek-v4.1-flash-1017");
console.log("PASS single-model-pin-chain   :", JSON.stringify(chain12) === JSON.stringify(["kimi-k2.6"]));
console.log("PASS single-model-pin-served  :", JSON.stringify(calls12) === JSON.stringify(["kimi-k2.6"]) && out12.includes("[ok kimi-k2.6]"));

let calls12b = [];
const p12b = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub",
  fetch: async (url, init) => {
    let model = "?";
    try { model = JSON.parse(init.body).model; } catch {}
    calls12b.push(model);
    return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
  },
  failover: { chain: { models: ["glm-5.3-flash"] } },
  singleModel: { model: "openllamas/kimi-k2.6" },
});
const out12b = await gen9(p12b, "glm-5.3-flash");
console.log("PASS single-model-object-form :", JSON.stringify(calls12b) === JSON.stringify(["kimi-k2.6"]) && out12b.includes("[ok kimi-k2.6]"));

// ── 回归 13：视觉任务双跳降级后图像 part 必须保留（2026-11-14 视觉修复必修②）──
// 背景：failover 链末跳若为纯文本模型，带图任务双跳降级后图像 part 触发网关 400
//（glm-5.3 实弹 code 1210 content.type 非法）或被 Kilo 剥离；修复=链全视觉可用
//（kilo.json.tmpl 由 test-vision-routing.mjs 断言）。provider 层不变式=跨 hop 透传
// 请求体、绝不剥离图像。本用例用假 fetch 强制前两跳渠道不可用（零重试快切），
// 断言第三跳请求体仍含 image_url 与原始 base64 标记。型号用夹具，不锁真实链。
const IMG_MARKER = Buffer.from("RED-IMAGE-FIXTURE-13").toString("base64");
const calls13 = [];
const bodies13 = [];
const fakeFetch13 = async (url, init) => {
  let model = "?";
  try { model = JSON.parse(init.body).model; } catch {}
  calls13.push(model);
  bodies13.push(String(init.body ?? ""));
  if (model === "vision-hop-a" || model === "vision-hop-b") {
    return new Response(JSON.stringify({ error: { code: "model_not_found", message: `No available channel for model ${model}` } }), {
      status: 503, headers: { "content-type": "application/json" },
    });
  }
  return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
};
const p13 = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub", fetch: fakeFetch13,
  failover: { chain: { models: ["vision-hop-b", "vision-hop-c"] }, cooldownMs: 30000 },
});
let out13 = "", err13 = null;
try {
  const { stream } = await p13.languageModel("vision-hop-a").doStream({
    prompt: [{ role: "user", content: [
      { type: "text", text: "这张图片是什么颜色？" },
      // AI SDK v5/LanguageModelV3 的图像 content 是 file part（mediaType=image/*），
      // 由 openai-compatible 转换层映射为 image_url；v4 的 image part 在 v5 会序列化为 null。
      { type: "file", mediaType: "image/png", data: IMG_MARKER },
    ] }],
    includeRawChunks: false,
  });
  for await (const part of stream) {
    if (part.type === "text-delta") out13 += part.delta ?? part.textDelta ?? "";
  }
} catch (e) { err13 = e; }
const lastBody13 = bodies13.at(-1) ?? "";
console.log("");
console.log("13 attempts:", calls13.join(", "), "| served:", JSON.stringify(out13.slice(0, 40)));
console.log("PASS vision-double-hop-switch :",
  err13 === null && calls13[0] === "vision-hop-a" && calls13.includes("vision-hop-b") &&
  calls13.at(-1) === "vision-hop-c" && out13.includes("[ok vision-hop-c]"));
console.log("PASS vision-image-preserved   :",
  lastBody13.includes("image_url") && lastBody13.includes(IMG_MARKER));

// ── 回归 14：超时类（504）耗尽拉长冷却 + 横幅去重窗口下限（2026-11-18 频繁降级专项）──
// 背景：主模型持续 504 时基础 60s 冷却在下一条消息前就到期，每条消息重撞 3 连 ~100s
// 再降级（用户体感「频繁降级」）。修复＝超时类（408/504/524）耗尽按 timeoutCooldownMs
//（缺省 5min）冷却，窗口内后续消息零等待直走备用；横幅去重窗口未配置时取 5min 下限。
// 本用例注入短基础冷却 + 长超时冷却证明两档区分；夹具型号，不锁真实链。504 带 retry-after
// 复现生产过载形态（isOverloadErr），注入 overloadBackoffMs=[0,0] 免真等。
const readEvents14 = async () => {
  try {
    const log = await readFile(join(process.env.XDG_DATA_HOME, "kilo", "failover-events.jsonl"), "utf8");
    return log.trim().split("\n").map((l) => JSON.parse(l));
  } catch { return []; }
};
const timeoutResp = () => new Response(JSON.stringify({ error: { message: "Gateway Timeout" } }), {
  status: 504, headers: { "content-type": "application/json", "retry-after": "2" },
});

// 14a：504 主模型 → fallback 遥测 cooldownMs=timeoutCooldownMs（非基础）；窗口内第 2 轮零等待跳过
let calls14a = [];
const p14a = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub",
  fetch: async (url, init) => {
    let model = "?"; try { model = JSON.parse(init.body).model; } catch {}
    calls14a.push(model);
    if (model === "tmo14-primary") return timeoutResp();
    return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
  },
  failover: { chain: { models: ["tmo14-backup"] }, cooldownMs: 1500, timeoutCooldownMs: 60000, overloadBackoffMs: [0, 0] },
});
const out14a1 = await gen9(p14a, "tmo14-primary"); // 3 连 504 → 降级
const c14a1 = calls14a.length; // 预期 4（primary×3 + backup×1）
const out14a2 = await gen9(p14a, "tmo14-primary"); // 冷却窗口内：primary 被跳过，只多 backup×1
const c14a2 = calls14a.length;
const fb14a = (await readEvents14()).filter((e) => e.action === "fallback" && e.at === "tmo14-primary");
console.log("");
console.log("14a round1:", c14a1, "calls | round2:", c14a2, "calls | fallback cooldownMs:", fb14a.map((e) => e.cooldownMs).join(","));
console.log("PASS timeout-cooldown-telemetry :", fb14a.length >= 1 && fb14a.every((e) => e.cooldownMs === 60000 && e.status === 504));
console.log("PASS timeout-skip-within-window :", c14a1 === 4 && c14a2 === 5 && out14a2.includes("[ok tmo14-backup]") && !out14a2.includes("[failover]"));

// 14b：非超时 500（带 retry-after 过载形态）→ fallback 遥测 cooldownMs=基础 cooldownMs（区分两档）
let calls14b = [];
const p14b = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub",
  fetch: async (url, init) => {
    let model = "?"; try { model = JSON.parse(init.body).model; } catch {}
    calls14b.push(model);
    if (model === "base14-primary") {
      return new Response(JSON.stringify({ error: { message: "simulated upstream 500" } }), {
        status: 500, headers: { "content-type": "application/json", "retry-after": "2" },
      });
    }
    return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
  },
  failover: { chain: { models: ["base14-backup"] }, cooldownMs: 1500, timeoutCooldownMs: 60000, overloadBackoffMs: [0, 0] },
});
await gen9(p14b, "base14-primary"); // 3 连 500 → 降级
const fb14b = (await readEvents14()).filter((e) => e.action === "fallback" && e.at === "base14-primary");
console.log("14b fallback cooldownMs:", fb14b.map((e) => e.cooldownMs).join(","));
console.log("PASS nontimeout-base-cooldown   :", fb14b.length >= 1 && fb14b.every((e) => e.cooldownMs === 1500 && e.status === 500));

// 14c：基础冷却到期但超时冷却未到期 → 504 主模型仍被跳过，500 主模型已恢复探测（时域区分）
await new Promise((r) => setTimeout(r, 1700)); // > 基础 1500，< 超时 60000
calls14a.length = 0;
const out14a3 = await gen9(p14a, "tmo14-primary");
const primary14a3 = calls14a.filter((m) => m === "tmo14-primary").length;
calls14b.length = 0;
await gen9(p14b, "base14-primary");
const primary14b3 = calls14b.filter((m) => m === "base14-primary").length;
console.log("14c after base expiry: 504 primary attempts =", primary14a3, "| 500 primary attempts =", primary14b3);
console.log("PASS timeout-still-cooling      :", primary14a3 === 0 && out14a3.includes("[ok tmo14-backup]"));
console.log("PASS nontimeout-expiry-retry    :", primary14b3 === 3);

// 14d：横幅去重窗口下限——未配置 noticeCooldownMs，基础冷却到期后再次降级仍静默（旧缺省=cooldownMs 会重复横幅）
let calls14d = [];
const p14d = createHxFailover({
  name: "hx", baseURL: "https://stub.local/v1", apiKey: "stub",
  fetch: async (url, init) => {
    let model = "?"; try { model = JSON.parse(init.body).model; } catch {}
    calls14d.push(model);
    if (model === "ntc14-primary") return timeoutResp();
    return new Response(sseOk(model), { status: 200, headers: { "content-type": "text/event-stream" } });
  },
  failover: { chain: { models: ["ntc14-backup"] }, cooldownMs: 1500, timeoutCooldownMs: 1500, overloadBackoffMs: [0, 0] },
});
const out14d1 = await gen9(p14d, "ntc14-primary"); // 第 1 次降级：横幅
await new Promise((r) => setTimeout(r, 1700)); // 冷却到期（1500），但横幅窗口下限 5min 仍生效
const out14d2 = await gen9(p14d, "ntc14-primary"); // 第 2 次降级：应静默
const dedup14d = (await readEvents14()).filter((e) => e.action === "notice_dedup" && e.from === "ntc14-primary" && e.to === "ntc14-backup");
console.log("14d banner1:", out14d1.includes("[failover]"), "| banner2:", out14d2.includes("[failover]"), "| dedup:", dedup14d.length);
console.log("PASS notice-floor-first-only    :", out14d1.includes("[failover]") && !out14d2.includes("[failover]") && dedup14d.length >= 1);
