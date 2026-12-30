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
//   P0-4 / P1-3 扩展：
//   ⑫ CR-only / CRLF 跨 TCP 写边界 / 多行 data 拼 JSON / 注释与字段规则；
//   ⑬ event:error、Unicode 转义 error 键、多行拆散 error JSON、[DONE] 紧邻等故障注入全部抛
//      streamIncomplete（0 次半截成功，error.message 原文不外泄，嵌套 content 不误报）；
//   ⑭ error 帧重试严格受 attempts 与墙钟预算约束（半截文本不跨次拼接）；
//   ⑮ done_without_finish_reason 遥测（仅 [DONE] 放行时记录，正常/error 不记录）；
//   ⑯ 1MB 单行/事件块聚合/data 行数上限与临界行长（尾 \r 不计行长）；
//   ⑰ 1,000 组随机 chunk 切分 + 全切点 \r 边界切分与整串解析 100% 一致；
//   ⑱ P1-3 单行 600KB / 12,000×50B chunks 耗时 ≤120ms、150KB <15ms（打印实测值）；
//   ⑲ 多模型查漏补缺：chunk 尾 \r 立即派发 [DONE]/error、流首 BOM、[DONE] 精确匹配、
//      event 重复 last-wins / error 大小写空白、聚合与 data 行数边界、空响应不误记观测。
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
const readEventsFile = () => {
  const file = path.join(tmpData, "kilo", "failover-events.jsonl");
  if (!fs.existsSync(file)) return { raw: "", rows: [] };
  const raw = fs.readFileSync(file, "utf8");
  return {
    raw,
    rows: raw.split(/\r?\n/).filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }),
  };
};
const readAskFail = (model) => readEventsFile().rows
  .filter((x) => x.kind === "hx-client" && x.model === model && x.action === "ask_fail");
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

  // ══ P0-4 / P1-3 扩展测试 ═══════════════════════════════════════════
  const { createSseParser, sseLimits } = hx._test;
  const runParser = (chunks) => {
    const p = createSseParser("m-parser");
    try {
      for (const c of chunks) p.push(c);
      p.finish();
      return { ok: true, text: p.getText(), sawDone: p.sawDone, finishReason: p.finishReason };
    } catch (e) {
      return {
        ok: false, msg: String(e?.message ?? e),
        streamIncomplete: e?.streamIncomplete === true,
        streamTruncated: e?.streamTruncated === true,
      };
    }
  };

  // ── ⑫ CR-only / 跨 TCP \r|\n 切分 / 多行 data 拼接 / 字段规则 ──
  resetServer([
    (res) => {
      head(res);
      const s = ": heartbeat\r\r"
        + "event: message\rdata: {\"choices\":[{\"delta\":{\"content\":\"中🚀CR\"}}]}\r\r"
        + "data:{\"choices\":[{\"delta\":{\"content\":\"-OK\"}}]}\r\r"
        + "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\r\r"
        + "data: [DONE]\r\r";
      const buf = Buffer.from(s, "utf8");
      // 在每个 CR 行首前插入 \r\n 段以制造「\r 恰在 chunk 末尾 + 次 chunk 首 \n」的 CRLF 边界
      const mixed = s.replace("data:{", "\r\ndata:{");
      const mbuf = Buffer.from(mixed, "utf8");
      const crlfIdx = mixed.indexOf("\r\n");
      res.write(mbuf.subarray(0, crlfIdx + 1));
      setTimeout(() => { res.write(mbuf.subarray(crlfIdx + 1)); res.end(); }, 15);
    },
  ]);
  let crOut = null, crErr = null;
  try { crOut = await ask(askArgs({ model: "cr-only", attempts: 1 })); } catch (e) { crErr = e; }
  t("CR-only 行终止 + 跨 chunk 尾 \\r 与次 chunk 首 \\n 合成 CRLF → 正确解析（不误发空行）",
    () => !crErr && crOut === "中🚀CR-OK" && requestCount === 1, String(crErr?.message ?? ""));

  resetServer([
    (res) => {
      head(res);
      res.write("id: 42\r\nretry: 500\r\n: comment ignored\r\nevent: message\r\n");
      // 3 个 data 行单独都不是合法 JSON，以 \n 拼接后才是合法 JSON
      res.write("data: {\"choices\":[\r\ndata: {\"delta\":{\"content\":\"ML-OK\"}}\r\ndata: ]}\r\n\r\n");
      res.write(sse(finish("stop")));
      res.write("data: [DONE]\n\n");
      res.end();
    },
  ]);
  let mlOut = null, mlErr = null;
  try { mlOut = await ask(askArgs({ model: "ml-data", attempts: 1 })); } catch (e) { mlErr = e; }
  t("多行 data 以 \\n 拼接后解析 JSON（逐行解析均失败的多行 JSON 不漏字）",
    () => !mlErr && mlOut === "ML-OK" && requestCount === 1, String(mlErr?.message ?? ""));

  resetServer([
    (res) => {
      head(res);
      res.write(sse(content("NONJSON-SKIP")));
      res.write("data: ping\ndata: not-json\n\n");
      res.write(sse(finish("stop")));
      res.write("data: [DONE]\n\n");
      res.end();
    },
  ]);
  let njOut = null;
  try { njOut = await ask(askArgs({ model: "non-json-data", attempts: 1 })); } catch { njOut = null; }
  t("非 JSON data 负载（ping 等）与 [DONE] 混排 → 兼容跳过，正文完整", () => njOut === "NONJSON-SKIP");

  // ── ⑬ 故障注入：error 形态家族全部抛 streamIncomplete，绝不返回半截成功 ──
  const failCases = [
    {
      model: "p04-evt-err-json", attempts: 1,
      wire: (res) => {
        res.write(sse(content("HALF-1")) + sse(finish("stop")));
        res.write("event: error\ndata: {\"detail\":\"overloaded\"}\n\ndata: [DONE]\n\n");
      },
      expectInMsg: "event:error",
    },
    {
      model: "p04-evt-err-done-same-block", attempts: 1,
      wire: (res) => {
        res.write(sse(content("HALF-2")));
        // event:error 与 [DONE] 同一事件块（中间无空行）：先检 error 事件名，不得被 [DONE] 短路
        res.write("event: error\ndata: [DONE]\n\n");
      },
      expectInMsg: "event:error",
    },
    {
      model: "p04-evt-err-eof", attempts: 1,
      wire: (res) => {
        res.write(sse(content("HALF-3")) + "event: error\ndata: eof_tail");
      },
      expectInMsg: "event:error",
    },
    {
      model: "p04-ml-error-bypass", attempts: 1,
      wire: (res) => {
        res.write(sse(content("HALF-4")));
        res.write(`data: {"error":{\ndata: "code":"ml_bypass_err","message":"${"LEAK".repeat(2)}"}}\n\ndata: [DONE]\n\n`);
      },
      expectInMsg: "ml_bypass_err",
    },
    {
      model: "p04-unicode-error-key", attempts: 1,
      wire: (res) => {
        res.write(sse(content("HALF-5")) + 'data: {"\\u0065rror":{"code":"uni_key_err"}}\n\ndata: [DONE]\n\n');
      },
      expectInMsg: "uni_key_err",
    },
    {
      model: "p04-error-then-done-no-blank", attempts: 1,
      wire: (res) => {
        // 真实无空行：error JSON 与 [DONE] 同一事件块（多行 data 拼接后非单个 JSON，须逐行兜底检 error）
        res.write(sse(content("HALF-6")) + 'data: {"error":{"code":"policy_block","message":"SECRET_SHOULD_NOT_LEAK_987"}}\ndata: [DONE]\n\n');
      },
      expectInMsg: "policy_block",
    },
  ];
  const failResults = [];
  for (const fc of failCases) {
    resetServer([(res) => { head(res); fc.wire(res); res.end(); }]);
    try { await ask(askArgs({ model: fc.model, attempts: fc.attempts })); failResults.push({ returned: true }); }
    catch (e) { failResults.push({ err: e, reqs: requestCount }); }
  }
  t("event:error / Unicode 转义键 / 多行拆散 error / [DONE] 同块或紧邻 → 6/6 抛 streamIncomplete（0 次半截返回）",
    () => failResults.every((r, i) => !r.returned && r.err?.streamIncomplete === true
      && r.err?.streamTruncated !== true && r.reqs === failCases[i].attempts
      && String(r.err.message).includes(failCases[i].expectInMsg)));
  t("error.message 上游原文不外泄到抛错 message 或遥测日志（全部故障用例 + 全部密钥标记）",
    () => {
      const secrets = ["SECRET_SHOULD_NOT_LEAK_987", "LEAKLEAK"];
      const raw = readEventsFile().raw;
      return secrets.every((s) => !raw.includes(s)
        && failResults.every((r) => !String(r.err?.message ?? "").includes(s)));
    });

  // 对照：error:null / error:false 与 content 内嵌 "error" 字面 JSON 不误报
  resetServer([
    (res) => {
      head(res);
      res.write('data: {"error":null,"choices":[{"delta":{"content":"{"}}]}\n\n');
      res.write('data: {"error":false,"choices":[{"delta":{"content":"\\"error\\":{\\"code\\":1}}"}}]}\n\n');
      res.write(sse(finish("stop")) + "data: [DONE]\n\n");
      res.end();
    },
  ]);
  let nestedOut = null, nestedErr = null;
  try { nestedOut = await ask(askArgs({ model: "nested-error-text", attempts: 1 })); } catch (e) { nestedErr = e; }
  t("对照：error:null / error:false / delta.content 内嵌转义 JSON 不误报",
    () => !nestedErr && nestedOut === '{"error":{"code":1}}');

  // ── ⑭ error 帧重试预算：受 attempts 封顶，重试成功不拼接前次半截文本 ──
  resetServer([
    (res) => { head(res); res.write(sse(content("ATTEMPT1-HALF")) + 'data: {"error":{"code":"busy"}}\n\n'); res.end(); },
    (res) => { head(res); res.write("event: error\ndata: x\n\n"); res.end(); },
    okScript,
  ]);
  let retryOk = null, retryErr = null;
  try { retryOk = await ask(askArgs({ model: "err-retry-clean", attempts: 3 })); } catch (e) { retryErr = e; }
  t("前两次 error 帧失败、第三次成功 → 只返回第三次完整文本（不拼接半截）",
    () => !retryErr && retryOk === "FULL-ANSWER" && requestCount === 3);

  resetServer([]);
  // 队列耗尽后恒返回 okScript，因此单独注册常驻失败脚本：用自定义 server 脚本循环补满
  scripts = Array.from({ length: 10 }, () => (res) => {
    head(res);
    res.write(sse(content("ENDLESS-HALF")) + sse({ error: { code: "rate_limit_exceeded" } }) + "data: [DONE]\n\n");
    res.end();
  });
  requestCount = 0;
  let budgetErr = null, budgetOut = null;
  const bT0 = Date.now();
  try { budgetOut = await ask(askArgs({ model: "err-budget-3", attempts: 3 })); } catch (e) { budgetErr = e; }
  const budgetElapsed = Date.now() - bT0;
  t("持续 error 帧 + attempts=3 → 恰好发 3 次请求（烧不穿预算成无限重试）并抛 streamIncomplete",
    () => budgetOut === null && budgetErr?.streamIncomplete === true && requestCount === 3 && budgetElapsed < 8000);
  t("持续 error 帧终局遥测仅 1 条 stream_incomplete，且不触发 503 断路器",
    () => {
      const rows = readAskFail("err-budget-3");
      return rows.length === 1 && rows[0].error === "stream_incomplete" && circuitState() === "closed";
    });

  // ── ⑮ doneWithoutFinishReason 遥测 ──
  resetServer([
    (res) => { head(res); res.write(sse(content("DONLY-OK")) + "data: [DONE]\n\n"); res.end(); },
    okScript,
  ]);
  let dnOut = null, dwOut = null;
  try { dnOut = await ask(askArgs({ model: "done-no-fr", attempts: 1 })); } catch { dnOut = null; }
  try { dwOut = await ask(askArgs({ model: "done-with-fr", attempts: 1 })); } catch { dwOut = null; }
  t("仅 [DONE] 无 finish_reason 仍正常返回文本（保留 sawDone||finishReason 合同）", () => dnOut === "DONLY-OK");
  t("done_without_finish_reason 遥测：仅 [DONE] 放行时记录且 doneWithoutFinishReason=true",
    () => {
      const all = readEventsFile().rows.filter((x) => x.action === "done_without_finish_reason");
      const forThis = all.filter((x) => x.model === "done-no-fr");
      const fromPrevDoneOnly = all.filter((x) => x.model === "done-only"); // ⑤ 的 done-only 也是仅 [DONE]
      return forThis.length === 1 && forThis[0].doneWithoutFinishReason === true
        && fromPrevDoneOnly.length === 1 && dwOut === "FULL-ANSWER";
    });
  t("正常收尾（含 finish_reason）不写 done_without_finish_reason；error 帧失败也不写",
    () => {
      const all = readEventsFile().rows.filter((x) => x.action === "done_without_finish_reason");
      return !all.some((x) => x.model === "done-with-fr") && !all.some((x) => x.model.startsWith("p04-"));
    });
  resetServer([(res) => { head(res); res.write("data: [DONE]\n\n"); res.end(); }]);
  let doneEmptyErr = null;
  try { await ask(askArgs({ model: "done-empty-only", attempts: 1 })); } catch (e) { doneEmptyErr = e; }
  t("仅 [DONE] 无正文 → 只记 ask_fail(empty_response)，不误写 done_without_finish_reason",
    () => {
      const rows = readAskFail("done-empty-only");
      const dw = readEventsFile().rows.filter((x) => x.action === "done_without_finish_reason" && x.model === "done-empty-only");
      return /空响应/.test(String(doneEmptyErr?.message ?? "")) && rows.length === 1 && rows[0].error === "empty_response" && dw.length === 0;
    });

  // ── ⑯ 1MB 单行/事件块聚合/data 行数上限 + 临界行长（尾 \r 不计入）──
  const MAXC = sseLimits.maxChars;
  const dataPrefix = 'data: {"choices":[{"delta":{"content":"';
  const dataSuffix = '"}}]}';
  const lineForLen = (totalLen) => dataPrefix + "x".repeat(totalLen - dataPrefix.length - dataSuffix.length) + dataSuffix;
  t("单行正好 maxChars（1,000,000）+ 跨 chunk 尾 \\r\\n → 不超限且完整解析",
    () => {
      const line = lineForLen(MAXC);
      return line.length === MAXC && runParser([line + "\r", "\n\r\n"]).ok === true
        && runParser([line + "\r", "\n\r\n"]).text.length === MAXC - dataPrefix.length - dataSuffix.length;
    });
  t("无换行单行超过 maxChars → 当次 push 立即抛错（不静默吞）",
    () => {
      const r = runParser(["data: " + "x".repeat(MAXC + 1), "\n\n"]);
      return !r.ok && /SSE 单行超过/.test(r.msg);
    });
  t("事件块聚合超 1MB（单行各自 <1MB）→ push 阶段即抛错（未等空行，错误文案区分聚合限额）",
    () => {
      const p = createSseParser("m-agg");
      let err = null;
      try {
        for (let k = 0; k < 6; k++) p.push("data: " + "y".repeat(200_000) + "\n"); // 每行 20 万，6 行共 120 万
      } catch (e) { err = e; }
      return !!err && /SSE 事件块聚合超过/.test(String(err.message));
    });
  t("事件块聚合恰 1,000,000 允许、1,000,001 拒绝（多行 join 分隔符计 1 字符）",
    () => {
      const okAgg = runParser(["data: " + "z".repeat(500_000) + "\n", "data: " + "z".repeat(499_999) + "\n", "\n"]);
      const badAgg = runParser(["data: " + "z".repeat(500_000) + "\n", "data: " + "z".repeat(500_000) + "\n", "\n"]);
      return okAgg.ok === true && !badAgg.ok && /SSE 事件块聚合超过/.test(badAgg.msg);
    });
  t("单事件块 data 行数上限：10,000 行允许、10,001 行 fail-closed 抛错",
    () => {
      const okRows = runParser(["data: x\n".repeat(sseLimits.maxDataLines), "\n"]);
      const bad = runParser(["data: x\n".repeat(sseLimits.maxDataLines + 1), "\n"]);
      return okRows.ok === true && !bad.ok && /data 行数超过/.test(bad.msg);
    });

  // ── ⑲ SSE 协议硬化回归（多模型查漏补缺）──
  t("chunk 尾 \\r 立即派发事件：[DONE] 同 chunk \\r\\r 与跨 chunk \\r|\\r 均在 push 后即 sawDone",
    () => {
      const p1 = createSseParser("m-cr-done-1");
      p1.push("data: [DONE]\r\r");
      const p2 = createSseParser("m-cr-done-2");
      p2.push("data: [DONE]\r");
      const mid = p2.sawDone;
      p2.push("\r");
      return p1.sawDone === true && mid === false && p2.sawDone === true;
    });
  resetServer([
    (res) => {
      head(res);
      res.write(sse(content("CR-DONE-OK")));
      res.write("data: [DONE]\r\r");
      setTimeout(() => { try { res.end(); } catch { /* 已关闭 */ } }, 1500);
    },
  ]);
  const crDoneT0 = Date.now();
  let crDoneOut = null, crDoneErr = null;
  try { crDoneOut = await ask(askArgs({ model: "cr-done-keepalive", attempts: 1, idleMs: 4000 })); } catch (e) { crDoneErr = e; }
  const crDoneElapsed = Date.now() - crDoneT0;
  t("chunk 尾 \\r 结束的 [DONE] + 连接保持 → 立即返回（不挂到 idle 超时）",
    () => !crDoneErr && crDoneOut === "CR-DONE-OK" && crDoneElapsed < 1200 && requestCount === 1,
    String(crDoneErr?.message ?? ""));
  t("[DONE] 精确等值：尾随空格或附加 data 行不误判终局",
    () => {
      const p1 = createSseParser("m-done-sp");
      p1.push("data: [DONE] \n\n");
      const r2 = runParser(["data: [DONE]\ndata: \n\n"]);
      const r3 = runParser(["data: [DONE]\n\n"]);
      return p1.sawDone === false && r2.ok && r2.sawDone === false && r3.ok && r3.sawDone === true;
    });
  t("流首 BOM 在首个 data 行前（含 BOM 独立成首 chunk）→ 正常解析",
    () => {
      const r1 = runParser(["\uFEFFdata: " + JSON.stringify(content("BOM-OK")) + "\n\n", sse(finish("stop")) + "data: [DONE]\n\n"]);
      const r2 = runParser(["\uFEFF", "data: " + JSON.stringify(content("BOM-SPLIT")) + "\n\n", sse(finish("stop")) + "data: [DONE]\n\n"]);
      return r1.ok && r1.text === "BOM-OK" && r2.ok && r2.text === "BOM-SPLIT";
    });
  t("流首 BOM 在首个 event: error 前 → 仍识别 error 并 fail-closed",
    () => {
      const r = runParser(["\uFEFFevent: error\ndata: x\n\n"]);
      return !r.ok && r.streamIncomplete === true && /event:error/.test(r.msg);
    });
  t("仅流首剥 BOM：第二行行首 BOM 不剥离（字段 \\uFEFFdata 按未知字段忽略）",
    () => {
      const r = runParser([sse(content("A")) + "\uFEFFdata: " + JSON.stringify(content("B")) + "\n\n", sse(finish("stop"))]);
      return r.ok && r.text === "A";
    });
  t("重复 event 字段 last-wins：error 后 message 不误抛，message 后 error 必抛",
    () => {
      const r1 = runParser(["event: error\nevent: message\ndata: " + JSON.stringify(content("LW")) + "\n\n", sse(finish("stop"))]);
      const r2 = runParser(["event: message\nevent: error\ndata: x\n\n"]);
      return r1.ok && r1.text === "LW" && !r2.ok && r2.streamIncomplete === true && /event:error/.test(r2.msg);
    });
  t("event 名 error 尾随空格/大小写（trim+小写）→ 仍 fail-closed",
    () => {
      const r1 = runParser(["event: error \ndata: x\n\n"]);
      const r2 = runParser(["event: ERROR\ndata: x\n\n"]);
      return !r1.ok && r1.streamIncomplete === true && /event:error/.test(r1.msg)
        && !r2.ok && r2.streamIncomplete === true && /event:error/.test(r2.msg);
    });

  // ── ⑰ 1,000 组随机 chunk 切分 + 全切点 \r 边界切分一致性 ──
  const corpus = [
    sse(content("LF-正常")) + sse(finish("stop")) + "data: [DONE]\n\n",
    sse(content("CRLF-测试")).replace(/\n/g, "\r\n") + sse(finish("stop")).replace(/\n/g, "\r\n") + "data: [DONE]\r\n\r\n",
    sse(content("CR-only🚀")).replace(/\n/g, "\r") + sse(finish("stop")).replace(/\n/g, "\r") + "data: [DONE]\r\r",
    "\uFEFF: comment\r\nid: 1\r\nevent: message\r\ndata: {\"choices\":[\r\ndata: {\"delta\":{\"content\":\"多行A🎉B\"}}\r\ndata: ]}\r\n\r\n" + sse(finish("stop")) + "data: [DONE]\n\n",
    "event: message\rdata:{\"choices\":[{\"delta\":{\"content\":\"X\"}}]}\r\rdata: [DONE]\r",
    "data: [DONE]",
    `${sse(content("TAIL-NO-NL"))}data: ${JSON.stringify(finish("stop"))}`,
    `${sse(content("TAIL-CR"))}data: [DONE]\r`,
    sse(content("A")) + "data: {\"error\":{\ndata: \"code\":\"ml\"}}\n\ndata: [DONE]\n\n",
    sse(content("A")) + "event: error\ndata: {\"x\":1}\n\ndata: [DONE]\n\n",
    sse(content("A")) + "event: error\ndata: [DONE]\n\n",
    sse(content("A")) + "event: error",
    sse(content("A")) + "event: error\r",
    sse(content("A")) + "event: error\ndata: [DONE]\n\n",
    "data: ping\n\n: hb\n\ndata: not-json\n\n" + sse(content("ping-ok")) + "data: [DONE]\n\n",
    'data: {"error":null,"choices":[{"delta":{"content":"e1"}}]}\n\ndata: {"error":false,"choices":[{"delta":{"content":"e2"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    'data: {"\\u0065rror":{"code":"uni"}}\n\ndata: [DONE]\n\n',
    sse(content("中文🚀🎉😀边界")) + sse(finish("tool_calls")) + "data: [DONE]\n\n",
    sse(content("NO-TERMINAL-EOF")),
    "event: error\n\ndata: {\"error\":{\"code\":\"after-error\"}}\n\n",
  ];
  // 追加 80 条随机行终止符混合流（每条行随机选 \n / \r\n / \r）
  {
    let s0 = 123456789;
    const rnd = () => { s0 = (Math.imul(s0, 1664525) + 1013904223) >>> 0; return s0 / 4294967296; };
    const terms = ["\n", "\r\n", "\r"];
    for (let g = 0; g < 80; g++) {
      const pickT = () => terms[Math.floor(rnd() * 3)];
      const parts = [];
      const nChunks = 1 + Math.floor(rnd() * 4);
      for (let k = 0; k < nChunks; k++) {
        if (rnd() < 0.3) parts.push(": hb" + pickT());
        if (rnd() < 0.3) parts.push("event: message" + pickT());
        parts.push(`data: ${JSON.stringify(content(`g${g}-${k}-文🚀`))}` + pickT());
      }
      if (rnd() < 0.7) parts.push(JSON.stringify(finish("stop")).replace(/^/, "data: ") + pickT());
      const useDone = rnd() < 0.8;
      if (useDone) parts.push("data: [DONE]" + (rnd() < 0.7 ? pickT() : ""));
      if (rnd() < 0.15) parts.splice(Math.floor(rnd() * parts.length), 0, "event: error" + pickT());
      parts.push(pickT());
      corpus.push(parts.join(""));
    }
  }

  let seed = 0x9e3779b9;
  const rand = () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t0 = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t0 = (t0 + Math.imul(t0 ^ (t0 >>> 7), 61 | t0)) ^ t0;
    return ((t0 ^ (t0 >>> 14)) >>> 0) / 4294967296;
  };
  const mismatches = [];
  for (let iter = 0; iter < 1000; iter++) {
    const text = corpus[iter % corpus.length];
    const chunks = [];
    let pos = 0;
    while (pos < text.length) {
      const step = Math.floor(rand() * 5) + 1 + (rand() < 0.15 ? Math.floor(rand() * 40) : 0);
      chunks.push(text.slice(pos, pos + step));
      pos += step;
    }
    const whole = JSON.stringify(runParser([text]));
    const split = JSON.stringify(runParser(chunks));
    if (whole !== split) mismatches.push({ iter, text, whole, split });
  }
  let boundaryChecks = 0, boundaryBad = 0;
  for (const text of corpus.slice(0, 20)) {
    const whole = JSON.stringify(runParser([text]));
    for (let cut = 0; cut <= text.length; cut++) {
      boundaryChecks++;
      if (JSON.stringify(runParser([text.slice(0, cut), text.slice(cut)])) !== whole) {
        boundaryBad++;
        if (mismatches.length < 5) mismatches.push({ cut, text });
      }
    }
  }
  if (mismatches.length) console.error("  切分不一致样本:", JSON.stringify(mismatches.slice(0, 3)));
  t("1,000 组随机 chunk 切分（含多字节代理对/\\r 尾）与整串解析 100% 一致", () => mismatches.length === 0);
  t(`全切点单断点穷举 ${boundaryChecks} 组（覆盖每个 \\r 恰在 chunk 末尾）与整串一致`,
    () => boundaryChecks > 1500 && boundaryBad === 0);

  // ── ⑱ P1-3 性能基准：600KB / 12,000×50B chunks ≤120ms；150KB <15ms ──
  const makeLongLine = (targetLen) => {
    const pfx = 'data: {"choices":[{"delta":{"content":"';
    const sfx = '"}}]}';
    const bodyLen = targetLen - pfx.length - sfx.length;
    return { line: pfx + "x".repeat(bodyLen) + sfx, bodyLen };
  };
  const benchParser = (targetLen) => {
    const { line, bodyLen } = makeLongLine(targetLen);
    const withEnd = line + "\n\ndata: [DONE]\n\n";
    const parts = [];
    for (let p = 0; p < withEnd.length; p += 50) parts.push(withEnd.slice(p, p + 50));
    const parser = createSseParser("m-bench");
    const t0 = performance.now();
    for (const part of parts) parser.push(part);
    parser.finish();
    const ms = performance.now() - t0;
    return { ms, ok: parser.getText().length === bodyLen && parser.sawDone, parts: parts.length };
  };
  benchParser(100_000); // JIT 预热（排除冷编译噪声）
  benchParser(600_000);
  const r600 = benchParser(600_000);
  const r600b = benchParser(600_000);
  const r150 = benchParser(150_000);
  console.log(`  📊 P1-3 实测：600KB/${r600.parts}×50B chunks = ${r600.ms.toFixed(2)}ms / ${r600b.ms.toFixed(2)}ms（阈值 ≤120ms）；150KB = ${r150.ms.toFixed(2)}ms（阈值 <15ms）`);
  t("P1-3：600KB 单行 12,000 次 50B chunk 解析 ≤120ms 且内容完整",
    () => r600.ok && r600b.ok && Math.max(r600.ms, r600b.ms) <= 120);
  t("P1-3：150KB 单行 50B chunk 解析 <15ms 且内容完整", () => r150.ok && r150.ms < 15);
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
