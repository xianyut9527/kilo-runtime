#!/usr/bin/env node
// 429 共享冷却离线回归（不联网上游，仅本地 mock server）。
// 覆盖：
//   ① 单个 ask 内 429 + Retry-After:1 → 冷却后同模型重试成功（约 1s，非 400ms 普通退避）；
//   ② 共享窗口：首 ask 无重试预算抛 429 后，紧接的第二个 ask 等剩余冷却再发并成功；
//   ③ 连续 3 次 429 不触发 503 断路器 open（429 是限流不是网关过载）；
//   ④ 冷却等待支持 abort；⑤ 冷却超过本次 ask 剩余预算 → 明确错误快速失败。
// 用法：node scripts/test-rate-limit.mjs（秒级完成）
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");
const esbuildBin = path.join(ROOT, "provider/hx-failover/node_modules/esbuild/bin/esbuild");
if (!fs.existsSync(esbuildBin)) {
  console.error("[test] esbuild 未安装：先在 provider/hx-failover 跑 npm install");
  process.exit(2);
}

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "hx-rate-limit-"));
process.env.XDG_DATA_HOME = tmpData; // ask 遥测写临时目录

const bundles = [];
async function bundle(entry) {
  const out = path.join(os.tmpdir(), `hx-rate-limit-${process.pid}-${bundles.length}.mjs`);
  bundles.push(out);
  execFileSync(process.execPath, [esbuildBin, entry,
    "--bundle", "--platform=node", "--format=esm", "--external:node:*", `--outfile=${out}`], { stdio: "inherit" });
  return import(pathToFileURL(out).href);
}

let pass = 0, fail = 0;
const failed = [];
const t = (name, cond) => {
  try {
    const v = typeof cond === "function" ? cond() : cond;
    if (v instanceof Promise) throw new Error("t() 拒绝 Promise（恒 truthy = 假绿）——await 后传值");
    if (v) pass++;
    else { fail++; failed.push(name); console.error(`  FAIL: ${name}`); }
  } catch (e) {
    fail++; failed.push(name); console.error(`  FAIL(throw): ${name}（${String(e?.message ?? e)}）`);
  }
};

// mock 网关：可配 429 模式 / Retry-After / 响应延迟。
// mode: "one429"（首请求 429，之后 200）| "always429"（始终 429）| "ok"（始终 200）
let mode = "one429";
let requestCount = 0;
let retryAfterHeader = "1";
let responseDelayMs = 0;
const server = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    requestCount++;
    const respond = () => {
      if (mode !== "ok" && (mode === "always429" || requestCount === 1)) {
        const headers = { "content-type": "application/json" };
        if (retryAfterHeader != null) headers["retry-after"] = retryAfterHeader;
        res.writeHead(429, headers);
        res.end(JSON.stringify({ error: { message: "rate limited", code: "rate_limit_exceeded" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "hello" } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    };
    if (responseDelayMs > 0) setTimeout(respond, responseDelayMs);
    else respond();
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseURL = `http://127.0.0.1:${server.address().port}`;
const resetServer = (m, opts = {}) => {
  mode = m;
  requestCount = 0;
  retryAfterHeader = opts.retryAfter === undefined ? "1" : opts.retryAfter;
  responseDelayMs = opts.delayMs ?? 0;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, timeoutMs = 1000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await sleep(5);
  }
}
function readAskEvents(model, action) {
  const file = path.join(tmpData, "kilo", "failover-events.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8")
    .split(/\r?\n/).filter(Boolean)
    .flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } })
    .filter((x) => x.model === model && (!action || x.action === action));
}
const askArgs = (extra = {}) => ({
  baseURL, key: "test-key", model: "m1", prompt: "x", timeoutMs: 10000, idleMs: 5000, ...extra,
});

try {
  // ── ① + ② 单 ask 内部重试与跨 ask 共享窗口 ──
  const hx1 = await bundle(path.join(ROOT, "lib", "hx-client.ts"));
  const { ask, circuitState, _test } = hx1;

  resetServer("one429");
  const a0 = Date.now();
  let aOut = null, aErr = null;
  try { aOut = await ask(askArgs({ attempts: 2 })); } catch (e) { aErr = e; }
  const aMs = Date.now() - a0;
  t("ask 内 429 → 冷却 ~1s 后同模型重试成功（Retry-After 生效）",
    () => !aErr && aOut === "hello" && requestCount === 2 && aMs >= 600 && aMs < 3000);
  t("429 冷却遥测写入 failover-events.jsonl（status=429）", () => {
    const rows = fs.readFileSync(path.join(tmpData, "kilo", "failover-events.jsonl"), "utf8")
      .split(/\r?\n/).filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } })
      .filter((x) => x.action === "rate_limit_cooldown");
    return rows.length >= 1 && rows.every((x) => x.status === 429 && x.elapsedMs >= 800 && x.elapsedMs <= 1200);
  });
  t("429 不触发 503 断路器（保持 closed）", () => circuitState() === "closed");

  resetServer("one429");
  let bErr = null;
  try { await ask(askArgs({ attempts: 1 })); } catch (e) { bErr = e; }
  const sharedSet = _test.rateLimitUntil() > Date.now();
  const b1Count = requestCount;
  const b0 = Date.now();
  let bOut = null, bErr2 = null;
  try { bOut = await ask(askArgs({ attempts: 1 })); } catch (e) { bErr2 = e; }
  const bMs = Date.now() - b0;
  t("首个 ask 429 抛出并设置共享冷却窗口",
    () => bErr?.statusCode === 429 && sharedSet && b1Count === 1);
  t("第二个 ask 等剩余冷却后成功（跨 ask 共享，~1s）",
    () => !bErr2 && bOut === "hello" && requestCount === 2 && bMs >= 600 && bMs < 3000);

  // ── ③ + ④ + ⑤ 全新模块：429 不 trip / abort / 预算不足 ──
  const hx2 = await bundle(path.join(ROOT, "lib", "hx-client.ts"));
  resetServer("always429");
  const starts = Date.now();
  const results = await Promise.allSettled([
    hx2.ask(askArgs({ attempts: 1 })),
    hx2.ask(askArgs({ attempts: 1 })),
    hx2.ask(askArgs({ attempts: 1 })),
  ]);
  t("连续 3 次 429 全部拒绝且 statusCode=429",
    () => results.every((r) => r.status === "rejected" && r.reason?.statusCode === 429));
  t("3 次 429 不触发 503 断路器 open（closed）", () => hx2.circuitState() === "closed");
  t("3 次 429 并发快速失败（不在 429 上叠加 2s/6s 过载退避）", () => Date.now() - starts < 3000);
  t("429 设置共享冷却（窗口 > now）", () => hx2._test.rateLimitUntil() > Date.now());

  // ④ abort：冷却等待可中断
  const ctl = new AbortController();
  const abortStart = Date.now();
  const abortP = hx2.ask(askArgs({ attempts: 1, signal: ctl.signal })).catch((e) => e);
  setTimeout(() => ctl.abort(), 100);
  const abortErr = await abortP;
  t("冷却等待支持 abort（~100ms 返回，不等满窗口）",
    () => /aborted|取消|abort/i.test(String(abortErr?.message ?? "")) && Date.now() - abortStart < 800);

  // ⑤ 冷却超过本次剩余预算 → 明确错误、不发请求
  const budgetStart = Date.now();
  let budgetErr = null;
  try { await hx2.ask(askArgs({ attempts: 1, timeoutMs: 250 })); } catch (e) { budgetErr = e; }
  t("冷却超出本次 ask 剩余预算 → 明确错误快速失败",
    () => /冷却剩余/.test(String(budgetErr?.message ?? "")) && /超出本次请求剩余预算/.test(String(budgetErr?.message ?? "")) && Date.now() - budgetStart < 600);
  t("预算不足失败后断路器仍 closed", () => hx2.circuitState() === "closed");

  // ── ⑥ 2026-12-10 二轮审查：Retry-After 上限与共享窗口只延长不缩短 ──
  const hx3 = await bundle(path.join(ROOT, "lib", "hx-client.ts"));
  const MAX = hx3._test.rateLimitMaxMs;
  t("测试缝暴露硬上限（120s）", () => MAX === 120_000);

  // ⑥a 超大 Retry-After 秒数：capped 且快速失败，不真等 120s
  resetServer("always429", { retryAfter: "31536000" });
  const capSecStart = Date.now();
  let capSecErr = null;
  try { await hx3.ask(askArgs({ model: "cap-sec", attempts: 2, timeoutMs: 1500 })); } catch (e) { capSecErr = e; }
  const capSecRemain = hx3._test.rateLimitUntil() - Date.now();
  t("超大 Retry-After 秒数 → 冷却 capped ≤120s 且快速失败",
    () => capSecErr?.statusCode === 429 && capSecRemain > MAX * 0.75 && capSecRemain <= MAX + 100
      && Date.now() - capSecStart < 2000);
  t("cap 遥测保留原始 Retry-After 并标记截断", () => {
    const rows = readAskEvents("cap-sec", "rate_limit_cooldown");
    return rows.length >= 1
      && rows.every((r) => r.capped === true && r.capMs === MAX && r.retryAfterMs >= 31536000 * 1000)
      && rows.every((r) => r.elapsedMs <= MAX);
  });
  hx3._test.resetRateLimit();

  // ⑥b far-future HTTP-date 同样 capped
  resetServer("always429", { retryAfter: new Date(Date.now() + 365 * 86400000).toUTCString() });
  let capDateErr = null;
  try { await hx3.ask(askArgs({ model: "cap-date", attempts: 2, timeoutMs: 1500 })); } catch (e) { capDateErr = e; }
  const capDateRemain = hx3._test.rateLimitUntil() - Date.now();
  t("far-future HTTP-date → 冷却 capped ≤120s",
    () => capDateErr?.statusCode === 429 && capDateRemain > MAX * 0.75 && capDateRemain <= MAX + 100);
  t("far-future cap 遥测 capped=true 且原值 > 上限", () => {
    const rows = readAskEvents("cap-date", "rate_limit_cooldown");
    return rows.length >= 1 && rows.every((r) => r.capped === true && r.retryAfterMs > MAX && r.elapsedMs <= MAX);
  });
  hx3._test.resetRateLimit();

  // ⑥c 缺省仍 5s（±20% jitter），cap 不改变缺省语义
  resetServer("always429", { retryAfter: null });
  let defErr = null;
  try { await hx3.ask(askArgs({ model: "default-5s", attempts: 2, timeoutMs: 1500 })); } catch (e) { defErr = e; }
  const defRemain = hx3._test.rateLimitUntil() - Date.now();
  t("无 Retry-After → 缺省 5s 冷却（±20% jitter）",
    () => defErr?.statusCode === 429 && defRemain >= 3500 && defRemain <= 6500);
  hx3._test.resetRateLimit();

  // ⑥d 长后短不缩短：延迟返回的短 Retry-After 遇到并发长窗口，必须保留长窗口
  resetServer("always429", { retryAfter: "-1" });
  let negativeErr = null;
  try { await hx3.ask(askArgs({ model: "negative-retry-after", attempts: 2, timeoutMs: 1500 })); } catch (e) { negativeErr = e; }
  const negativeRemain = hx3._test.rateLimitUntil() - Date.now();
  t("负数 Retry-After 按非法值回退 5s，不得被 Date.parse 变成 0",
    () => negativeErr?.statusCode === 429 && negativeRemain >= 3500 && negativeRemain <= 6500);
  hx3._test.resetRateLimit();

  resetServer("always429", { retryAfter: "1", delayMs: 500 });
  const longUntil = Date.now() + 4000;
  let longShortErr = null;
  const longShortP = hx3.ask(askArgs({ model: "long-short", attempts: 1, timeoutMs: 6000 })).catch((e) => e);
  await waitFor(() => requestCount >= 1, 1000);
  hx3._test.setRateLimitUntil(longUntil);
  longShortErr = await longShortP;
  const afterLongShort = hx3._test.rateLimitUntil();
  t("并发长窗口后短 Retry-After 不缩短（Math.max）",
    () => longShortErr?.statusCode === 429 && afterLongShort >= longUntil - 5);
  hx3._test.resetRateLimit();

  // ⑥e 等待中窗口延长 → 醒来重查新 deadline，等满后仅发一次
  resetServer("ok");
  hx3._test.setRateLimitUntil(Date.now() + 250);
  const extendStart = Date.now();
  const extendP = hx3.ask(askArgs({ model: "wait-extend", attempts: 1, timeoutMs: 5000 }));
  await sleep(80);
  hx3._test.setRateLimitUntil(Date.now() + 700);
  let extendOut = null, extendErr = null;
  try { extendOut = await extendP; } catch (e) { extendErr = e; }
  const extendElapsed = Date.now() - extendStart;
  t("等待中窗口延长 → 循环重查并等满新 deadline",
    () => !extendErr && extendOut === "hello" && extendElapsed >= 600 && extendElapsed < 2000 && requestCount === 1);
  hx3._test.resetRateLimit();

  // ⑥f 等待中延长超出本次预算 → 快速失败，不发请求、不二次超预算等待
  resetServer("ok");
  hx3._test.setRateLimitUntil(Date.now() + 200);
  const overStart = Date.now();
  const overP = hx3.ask(askArgs({ model: "wait-budget", attempts: 1, timeoutMs: 600 })).catch((e) => e);
  await sleep(60);
  hx3._test.setRateLimitUntil(Date.now() + 2000);
  const overErr = await overP;
  const overElapsed = Date.now() - overStart;
  t("等待中延长超预算 → 快速失败且未发请求",
    () => /冷却剩余/.test(String(overErr?.message ?? ""))
      && /超出本次请求剩余预算/.test(String(overErr?.message ?? ""))
      && overElapsed < 800 && requestCount === 0);
  hx3._test.resetRateLimit();
} finally {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  for (const f of bundles) fs.rmSync(f, { force: true });
  fs.rmSync(tmpData, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
  console.error(`失败：${failed.join("\n")}`);
  process.exit(1);
}
