#!/usr/bin/env node
// 流终局帧完整性离线回归（不联网上游，仅本地 mock server）。
// 背景（2026-12-11 查漏补缺）：attemptOnce 的 SSE 解析只取 delta.content，不校验终局帧——
// 连接干净断开（无 finish_reason / 无 [DONE]）时半截文本被当完整结论返回，审查/裁决缺尾即假结论。
// 覆盖：
//   ① 无终局帧的干净断开 → 抛可重试错误，同模型重试成功后只返回重试那次的结果；
//   ② 重试耗尽 → 抛「流提前结束」+ streamIncomplete 标记 + 遥测 error=stream_incomplete，
//      且不触发 503 断路器；
//   ③ 硬断流（socket 中途销毁）→ 既有重试语义不变；
//   ④ finish_reason=length → 快速失败（不占同模型重试预算）+ streamTruncated；
//   ⑤ 仅 finish_reason=stop（无 [DONE]）/ 仅 [DONE]（既有 mock 形态）/ 未知结束原因 → 正常返回；
//   ⑥ 尾包不带换行（终局帧在 flush 路径）→ 正常返回；
//   ⑦ 一行 SSE 被拆到两个 TCP chunk → 文本重组正确；
//   ⑧ 无内容且无终局帧 → 仍按「空响应」分类（既有遥测口径不变）。
// 用法：node scripts/test-stream-integrity.mjs（秒级完成）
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

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "hx-stream-integrity-"));
process.env.XDG_DATA_HOME = tmpData; // ask 遥测写临时目录

const bundles = [];
async function bundle(entry) {
  const out = path.join(os.tmpdir(), `hx-stream-integrity-${process.pid}-${bundles.length}.mjs`);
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

const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
const content = (text) => ({ choices: [{ delta: { content: text } }] });
const finish = (reason) => ({ choices: [{ delta: {}, finish_reason: reason }] });

// 响应脚本队列：按请求顺序消费，队列耗尽后恒返回 OK。
const okScript = (res) => {
  res.write(sse(content("FULL-ANSWER")));
  res.write(sse(finish("stop")));
  res.write("data: [DONE]\n\n");
  res.end();
};
const head = (res) => res.writeHead(200, { "content-type": "text/event-stream" });
let scripts = [];
let requestCount = 0;
const server = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    requestCount++;
    (scripts.shift() ?? okScript)(res);
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseURL = `http://127.0.0.1:${server.address().port}`;
const resetServer = (next = []) => {
  scripts = [...next];
  requestCount = 0;
};
const readAskFail = (model) => {
  const file = path.join(tmpData, "kilo", "failover-events.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8")
    .split(/\r?\n/).filter(Boolean)
    .flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } })
    .filter((x) => x.kind === "hx-client" && x.model === model && x.action === "ask_fail");
};
const askArgs = (extra = {}) => ({
  baseURL, key: "test-key", model: "m1", prompt: "x", timeoutMs: 10_000, idleMs: 5000, ...extra,
});

try {
  const hx = await bundle(path.join(ROOT, "lib", "hx-client.ts"));
  const { ask, circuitState } = hx;

  // ── ① 无终局帧的干净断开 → 同模型重试成功 ──
  resetServer([
    (res) => { head(res); res.write(sse(content("HALF-ANSWER"))); res.end(); },
  ]);
  let out = null, err = null;
  try { out = await ask(askArgs({ model: "eof-once", attempts: 3 })); } catch (e) { err = e; }
  t("无终局帧断开 → 同模型重试后成功", () => !err && out === "FULL-ANSWER" && requestCount === 2);
  t("重试成功只返回重试那次的结果（不拼接半截文本）", () => out === "FULL-ANSWER");

  // ── ② 重试耗尽 ──
  resetServer([
    (res) => { head(res); res.write(sse(content("A1"))); res.end(); },
    (res) => { head(res); res.write(sse(content("A2"))); res.end(); },
    (res) => { head(res); res.write(sse(content("A3"))); res.end(); },
  ]);
  let eofErr = null;
  try { await ask(askArgs({ model: "eof-always", attempts: 3 })); } catch (e) { eofErr = e; }
  t("重试耗尽 → 抛「流提前结束」且带 streamIncomplete 标记",
    () => /流提前结束/.test(String(eofErr?.message ?? "")) && eofErr?.streamIncomplete === true
      && eofErr?.streamTruncated === undefined && requestCount === 3);
  t("流提前结束遥测 error=stream_incomplete（终局失败一条）", () => {
    const rows = readAskFail("eof-always");
    return rows.length === 1 && rows[0].error === "stream_incomplete" && rows[0].status == null;
  });
  t("流提前结束不触发 503 断路器（保持 closed）", () => circuitState() === "closed");

  // ── ③ 硬断流：既有重试语义不变 ──
  resetServer([
    (res) => {
      head(res);
      res.write(sse(content("PART")));
      setTimeout(() => res.destroy(), 20);
    },
  ]);
  let hardOut = null, hardErr = null;
  try { hardOut = await ask(askArgs({ model: "hard-cut", attempts: 3 })); } catch (e) { hardErr = e; }
  t("socket 中途销毁 → 报错重试后成功", () => !hardErr && hardOut === "FULL-ANSWER" && requestCount === 2);

  // ── ④ finish_reason=length：正常收尾但内容被截断 ──
  resetServer([
    (res) => {
      head(res);
      res.write(sse(content("TRUNCATED-AT-BUDGET")));
      res.write(sse(finish("length")));
      res.write("data: [DONE]\n\n");
      res.end();
    },
  ]);
  let lenErr = null;
  try { await ask(askArgs({ model: "finish-length", attempts: 3 })); } catch (e) { lenErr = e; }
  t("finish_reason=length → 抛「输出被截断」且不占同模型重试预算（只发 1 次请求）",
    () => /输出被截断/.test(String(lenErr?.message ?? "")) && /finish_reason=length/.test(String(lenErr?.message ?? ""))
      && lenErr?.streamIncomplete === true && lenErr?.streamTruncated === true && requestCount === 1);
  t("输出截断遥测 error=stream_incomplete", () => {
    const rows = readAskFail("finish-length");
    return rows.length === 1 && rows[0].error === "stream_incomplete";
  });

  resetServer([
    (res) => { head(res); res.write(sse(finish("length"))); res.write("data: [DONE]\n\n"); res.end(); },
  ]);
  let emptyLenErr = null;
  try { await ask(askArgs({ model: "empty-finish-length", attempts: 3 })); } catch (e) { emptyLenErr = e; }
  t("空内容 + finish=length → 仍按截断快速失败（不消耗同模型重试）", () =>
    /输出被截断/.test(String(emptyLenErr?.message ?? "")) && emptyLenErr?.streamTruncated === true && requestCount === 1);

  // ── ⑤ 终局帧单侧存在 / 未知结束原因 → 正常返回 ──
  resetServer([
    (res) => { head(res); res.write(sse(content("STOP-ONLY"))); res.write(sse(finish("stop"))); res.end(); },
    (res) => { head(res); res.write(sse(content("DONE-ONLY"))); res.write("data: [DONE]\n\n"); res.end(); },
    (res) => { head(res); res.write(sse(content("UNKNOWN-FINISH"))); res.write(sse(finish("tool_calls"))); res.write("data: [DONE]\n\n"); res.end(); },
  ]);
  const outs = [];
  for (const m of ["stop-only", "done-only", "unknown-finish"]) {
    try { outs.push(await ask(askArgs({ model: m, attempts: 1 }))); } catch (e) { outs.push(`ERR:${String(e?.message ?? e)}`); }
  }
  t("仅 finish_reason=stop（无 [DONE]）→ 正常返回", () => outs[0] === "STOP-ONLY");
  t("仅 [DONE]（既有 mock 形态）→ 正常返回", () => outs[1] === "DONE-ONLY");
  t("未知结束原因（tool_calls）→ 不误判为截断", () => outs[2] === "UNKNOWN-FINISH");

  // ── ⑥ 尾包不带换行：终局帧走 flush 路径 ──
  resetServer([
    (res) => { head(res); res.write(`${sse(content("TAIL-FINISH"))}data: ${JSON.stringify(finish("stop"))}`); res.end(); },
    (res) => { head(res); res.write(`${sse(content("TAIL-DONE"))}data: [DONE]`); res.end(); },
  ]);
  const tails = [];
  for (const m of ["tail-finish", "tail-done"]) {
    try { tails.push(await ask(askArgs({ model: m, attempts: 1 }))); } catch (e) { tails.push(`ERR:${String(e?.message ?? e)}`); }
  }
  t("尾包 finish_reason 不带换行 → 正常返回", () => tails[0] === "TAIL-FINISH");
  t("尾包 [DONE] 不带换行 → 正常返回", () => tails[1] === "TAIL-DONE");

  // ── ⑦ 一行 SSE 被拆到两个 TCP chunk ──
  resetServer([
    (res) => {
      head(res);
      const line = sse(content("SPLIT-LINE"));
      res.write(line.slice(0, 20));
      setTimeout(() => { res.write(line.slice(20)); res.write(sse(finish("stop"))); res.write("data: [DONE]\n\n"); res.end(); }, 15);
    },
  ]);
  let splitOut = null;
  try { splitOut = await ask(askArgs({ model: "split-line", attempts: 1 })); } catch (e) { splitOut = `ERR:${String(e?.message ?? e)}`; }
  t("跨 chunk 拆行的 SSE → 文本重组正确", () => splitOut === "SPLIT-LINE");

  // ── ⑨ [DONE] 后连接保持（keep-alive）→ 立即返回，不空等到 idle/total 超时 ──
  resetServer([
    (res) => {
      head(res);
      res.write(sse(content("KEEPALIVE-OK")));
      res.write(sse(finish("stop")));
      res.write("data: [DONE]\n\n");
      // 故意不 end：模拟发完终局帧仍挂住连接的网关
      setTimeout(() => { try { res.end(); } catch { /* 已关闭 */ } }, 1500);
    },
  ]);
  const keepT0 = Date.now();
  let keepOut = null, keepErr = null;
  try { keepOut = await ask(askArgs({ model: "keep-alive", attempts: 1, idleMs: 4000 })); } catch (e) { keepErr = e; }
  const keepElapsed = Date.now() - keepT0;
  t("[DONE] 后连接不关闭 → 立即返回（不等 idle 超时）", () =>
    !keepErr && keepOut === "KEEPALIVE-OK" && keepElapsed < 1200 && requestCount === 1);

  // ── ⑩ 流内 error 帧 → 显式失败（不把半截内容当成功），重试后成功 ──
  resetServer([
    (res) => {
      head(res);
      res.write(sse(content("PARTIAL-BEFORE-ERROR")));
      res.write(sse({ error: { code: "rate_limit_exceeded" } }));
      res.write("data: [DONE]\n\n");
      res.end();
    },
  ]);
  let errFrameOut = null, errFrameErr = null;
  try { errFrameOut = await ask(askArgs({ model: "error-frame", attempts: 2 })); } catch (e) { errFrameErr = e; }
  t("流内 error 帧 → 抛错并按可重试路径换成功（不返回半截内容）", () =>
    !errFrameErr && errFrameOut === "FULL-ANSWER" && requestCount === 2);
  // 中间重试不落失败遥测（既有口径：只有终局失败记账）——单独造终局用例验证分类
  resetServer([
    (res) => {
      head(res);
      res.write(sse(content("ONLY-PARTIAL")));
      res.write(sse({ error: { code: "content_filter" } }));
      res.write("data: [DONE]\n\n");
      res.end();
    },
  ]);
  let errTerminal = null;
  try { await ask(askArgs({ model: "error-frame-terminal", attempts: 1 })); } catch (e) { errTerminal = e; }
  t("流内 error 帧终局失败 → 遥测归入 stream_incomplete", () => {
    const rows = readAskFail("error-frame-terminal");
    return errTerminal?.streamIncomplete === true && rows.length === 1 && rows[0].error === "stream_incomplete";
  });
  resetServer([
    (res) => { head(res); res.write(`${sse(content("TAIL-PARTIAL"))}data: ${JSON.stringify({ error: { code: "tail_error" } })}`); res.end(); },
  ]);
  let tailErr = null;
  try { await ask(askArgs({ model: "tail-error", attempts: 1 })); } catch (e) { tailErr = e; }
  t("EOF 尾缓冲的 error 帧（无换行）→ 显式失败，不返回半截内容", () =>
    tailErr?.streamIncomplete === true && /tail_error/.test(String(tailErr?.message ?? "")) && requestCount === 1);

  // ── ⑪ 审查修复回归：JSON 误标 SSE / timeoutMs=0 兜底 / 超长 SSE 单行中止 ──
  resetServer([
    (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(`${sse(content("JSON-LABELED-SSE"))}${sse(finish("stop"))}data: [DONE]\n\n`);
    },
  ]);
  let jsonSseOut = null, jsonSseErr = null;
  try { jsonSseOut = await ask(askArgs({ model: "json-labeled-sse", attempts: 1 })); } catch (e) { jsonSseErr = e; }
  t("application/json 承载 data: SSE → 复用已读文本正常解析（不触流锁错误）",
    () => !jsonSseErr && jsonSseOut === "JSON-LABELED-SSE", String(jsonSseErr?.message ?? ""));

  resetServer([]);
  let zeroOut = null, zeroErr = null;
  try { zeroOut = await ask(askArgs({ model: "timeout-zero", attempts: 1, timeoutMs: 0, idleMs: 0 })); }
  catch (e) { zeroErr = e; }
  t("timeoutMs=0 / idleMs=0 → 回退兜底超时而非瞬时失败",
    () => !zeroErr && zeroOut === "FULL-ANSWER", String(zeroErr?.message ?? ""));

  resetServer([
    (res) => {
      head(res);
      res.write(`data: ${"x".repeat(1_100_000)}`);
      res.end();
    },
  ]);
  let hugeLineErr = null;
  try { await ask(askArgs({ model: "huge-sse-line", attempts: 1 })); } catch (e) { hugeLineErr = e; }
  t("超长无换行 SSE 单行 → 限额内中止并报明确错误",
    () => /SSE 单行超过/.test(String(hugeLineErr?.message ?? "")), String(hugeLineErr?.message ?? ""));

  // ── ⑧ 无内容且无终局帧 → 仍按「空响应」分类 ──
  resetServer([
    (res) => { head(res); res.write(": keep-alive\n\n"); res.end(); },
  ]);
  let emptyErr = null;
  try { await ask(askArgs({ model: "empty-stream", attempts: 1 })); } catch (e) { emptyErr = e; }
  t("无内容且无终局帧 → 仍按「空响应」分类", () => /空响应/.test(String(emptyErr?.message ?? "")));
  t("空响应遥测口径不变（error=empty_response）", () => {
    const rows = readAskFail("empty-stream");
    return rows.length === 1 && rows[0].error === "empty_response";
  });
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
