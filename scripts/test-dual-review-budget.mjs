#!/usr/bin/env node
// dual_review 审查预算/取消 + 模型异源配置离线回归（不联网上游，仅本地 mock server）。
// 用法：node scripts/test-dual-review-budget.mjs
// 原理：用 provider 既有 esbuild 打包 TS 后 import；直接 import 会死在无扩展名相对导入。
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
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

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "dr-budget-data-"));
process.env.XDG_DATA_HOME = tmpData; // ask 失败遥测写入临时目录，不碰真实数据

const bundles = [];
async function bundle(entry) {
  const out = path.join(os.tmpdir(), `dr-budget-${process.pid}-${bundles.length}.mjs`);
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

try {
  // ── 审查素材：8K 二次截断已移除，20K 尾部必须可见 ──
  const drMod = await bundle(path.join(ROOT, "plugin", "dual-review.ts"));
  const { reviewSubjectForPrompt, AGG_SUBJECT_LIMIT, fallbackSeats, degradedReviewLine, sameSourceLine, clipTextTail } = drMod._export ?? {};
  t("双审 subject 上限为 24K（与 quality-gate 总预算对齐）", () => AGG_SUBJECT_LIMIT === 24_000);
  const tail = "TAIL-" + "y".repeat(9000);
  const mid = "x".repeat(9000) + tail;
  const midOut = reviewSubjectForPrompt(mid);
  t("20K 内 subject 尾部不被二次截断（旧 8K 上限回归）",
    () => midOut.includes(tail) && midOut.length === mid.length);
  const over = "z".repeat(AGG_SUBJECT_LIMIT + 1);
  const overOut = reviewSubjectForPrompt(over);
  t("超 24K subject 明确标注截断（审查者知道在看残件）",
    () => overOut.includes(`（截断：原始 ${over.length} 字符）`) && overOut.length < over.length + 80);
  const seat = (model) => ({ model });
  t("fallbackSeats 识别降级席位并输出「降级复核」", () => {
    const seats = fallbackSeats(
      seat("kimi-k3.1-pro"), seat("glm-5.3-flash"), seat("glm-5.3-flash"),
      ["minimax-m3.1-flash"], ["glm-5.3-flash"], ["kimi-k3.1-pro"],
    );
    return seats.length === 2 && /降级复核/.test(degradedReviewLine(seats));
  });
  t("fallbackSeats 首选全成功不标降级", () => {
    const seats = fallbackSeats(
      seat("minimax-m3.1-flash"), seat("glm-5.3-flash"), seat("kimi-k3.1-pro"),
      ["minimax-m3.1-flash"], ["glm-5.3-flash"], ["kimi-k3.1-pro"],
    );
    return seats.length === 0 && degradedReviewLine(seats) === "";
  });
  t("sameSourceLine 三组两两同源均按实际席别动态标注，不写死正向/裁决", () => {
    const cases = [
      [sameSourceLine("shared", "shared", "agg", ""), /正向\/反向均为 shared/],
      [sameSourceLine("pos", "shared", "shared", ""), /反向\/裁决均为 shared/],
      [sameSourceLine("shared", "neg", "shared", ""), /正向\/裁决均为 shared/],
    ];
    return cases.every(([line, re]) => re.test(line) && /配置或回退后同源/.test(line) &&
      /不计为完全独立异源票/.test(line) && !/正\/反\/裁决均为/.test(line));
  });
  t("sameSourceLine 边界席与主席同源也计入标注", () => {
    const line = sameSourceLine("p", "n", "a", "", "n");
    return /反向\/边界均为 n/.test(line) && /不计为完全独立异源票/.test(line);
  });
  t("sameSourceLine 四席全同时保留三席文案并点名边界", () => {
    const line = sameSourceLine("same", "same", "same", "", "same");
    return /正\/反\/裁决均为 same；边界同为 same/.test(line) && /配置或回退后同源/.test(line);
  });
  t("sameSourceLine 全异源/空席不标注", () =>
    sameSourceLine("p", "n", "a", "", "b") === "" && sameSourceLine("p", "", "a", "") === "");
  t("sameSourceLine 三席同源但边界为另一模型 → 不写死「边界同为」", () => {
    const line = sameSourceLine("same", "same", "same", "", "bnd");
    return /正\/反\/裁决均为 same；边界为 bnd/.test(line) && !/边界同为 bnd/.test(line);
  });
  t("clipTextTail 超限保留首尾并标注中间省略（结论在尾部不丢）", () => {
    const src = "H".repeat(100) + "MID" + "T".repeat(10) + "TAIL-CONCLUSION";
    const out = clipTextTail(src, 60);
    return out.length < src.length && out.includes("TAIL-CONCLUSION") && out.includes("中间省略") && out.startsWith("H");
  });
  t("clipTextTail 未超限原样返回", () => clipTextTail("short text", 60) === "short text");

  // ── askWithDeadline：到点 abort 底层请求，不留下迟到重试 ──
  const hxMod = await bundle(path.join(ROOT, "lib", "hx-client.ts"));
  const { askWithDeadline, aggReserveOf } = hxMod;

  // ── aggReserveOf：聚合硬预留解析（缺省 120s；上限 240s；不超过本次总预算）──
  t("aggReserveOf 缺省 120s（total 480s）", () => aggReserveOf(undefined, 480_000) === 120_000);
  t("aggReserveOf 配置 180s 生效", () => aggReserveOf({ aggregator_reserve_ms: 180_000 }, 480_000) === 180_000);
  t("aggReserveOf 配置 240s 生效", () => aggReserveOf({ aggregator_reserve_ms: 240_000 }, 480_000) === 240_000);
  t("aggReserveOf 配置超上限 240s 截断", () => aggReserveOf({ aggregator_reserve_ms: 999_999 }, 480_000) === 240_000);
  t("aggReserveOf 不超过本次总预算（total 2s → 2s）",
    () => aggReserveOf({ aggregator_reserve_ms: 120_000 }, 2_000) === 2_000);
  t("aggReserveOf 非法/0 回退缺省并按总预算截断",
    () => aggReserveOf({ aggregator_reserve_ms: 0 }, 100_000) === 100_000 &&
      aggReserveOf({ aggregator_reserve_ms: "nope" }, 480_000) === 120_000);
  t("aggReserveOf 第三参 capMs 仅收紧不放大（0→0；负/非法忽略；大值仍受 240s 上限）",
    () => aggReserveOf(undefined, 480_000, 30_000) === 30_000
      && aggReserveOf({ aggregator_reserve_ms: 240_000 }, 480_000, 0) === 0
      && aggReserveOf({ aggregator_reserve_ms: 240_000 }, 480_000, -1) === 240_000
      && aggReserveOf({ aggregator_reserve_ms: 240_000 }, 480_000, "x") === 240_000
      && aggReserveOf(undefined, 480_000, 999_999) === 120_000);
  const qgSrcCap = fs.readFileSync(path.join(ROOT, "plugin", "quality-gate.ts"), "utf8");
  const drSrcCap = fs.readFileSync(path.join(ROOT, "plugin", "dual-review.ts"), "utf8");
  t("QG runDualReview（single/常规两分支）均传 review_wait_ms: REVIEW_WAIT_MS（共享等待上限）",
    () => /runner\.runDualReview\s*\(/.test(qgSrcCap)
      && (qgSrcCap.match(/review_wait_ms:\s*REVIEW_WAIT_MS/g) ?? []).length >= 2);
  t("dual-review review_wait_ms 经 reserveCapOf 兜底 780s 并传给 aggReserveOf 第三参",
    () => /overrides\?\.review_wait_ms/.test(drSrcCap)
      && /reserveCapOf\(overrides\?\.review_wait_ms,\s*timeoutMs\)/.test(drSrcCap)
      && /wait\s*-\s*timeoutMs\s*-\s*AGG_MIN_BUDGET_MS/.test(drSrcCap)
      && /aggReserveOf\(dr,\s*timeoutMs,\s*reserveCapOf\(/.test(drSrcCap));
  const { reserveCapOf, REVIEW_WAIT_CAP_MS } = drMod._export;
  t("reserveCapOf 兜底 780s：480s 扇出 → 预留上限 210s；300s 扇出 → 390s（再受 240s 配置上限夹取）",
    () => REVIEW_WAIT_CAP_MS === 780_000
      && reserveCapOf(undefined, 480_000) === 210_000
      && reserveCapOf(undefined, 300_000) === 390_000
      && reserveCapOf(780_000, 480_000) === 210_000
      && reserveCapOf(780_000, 900_000) === 0);
  t("480s 扇出最坏墙钟守住 ≤780s（缺省/显式 override 均经 aggReserveOf cap 夹取）",
    () => {
      const worst = (drOpts, wait) => 480_000 + aggReserveOf(drOpts, 480_000, reserveCapOf(wait, 480_000)) + 90_000;
      return worst({ aggregator_reserve_ms: 999_999 }, undefined) <= 780_000
        && worst({ aggregator_reserve_ms: 240_000 }, 780_000) <= 780_000
        && worst({ aggregator_reserve_ms: 240_000 }, 700_000) <= 700_000;
    });
  let requests = 0;
  const server = http.createServer((_req, _res) => {
    requests++;
    // 刻意不写响应：模拟「上游挂死」，由 askWithDeadline 的 abort 收口。
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const started = Date.now();
  let err = null;
  try {
    await askWithDeadline(
      {
        baseURL: `http://127.0.0.1:${port}`,
        key: "test-key",
        model: "mock-model",
        prompt: "x",
        timeoutMs: 60_000,
        idleMs: 60_000,
        attempts: 5,
      },
      Date.now() + 300,
      "deadline-test",
    );
  } catch (e) {
    err = e;
  }
  const elapsed = Date.now() - started;
  t("askWithDeadline 到点 abort 并快速返回（<3s）",
    () => !!err && /墙钟预算/.test(err.message) && elapsed < 3000);
  // 插件按该签名判定「到点让位」（不依赖 catch 时刻的 Date.now，避免延迟/时钟跳变）；
  // 本断言把 hx-client 文案与插件判定绑定：文案一改这里先红，不会静默失联。
  const { deadlineHitOf } = drMod._export;
  t("到期判定只认本次调用 tag 前缀（真实到期命中）",
    () => !!err && deadlineHitOf(err, "deadline-test") === true);
  t("裸到期文案/错误 tag/包装/非 Error 都不命中",
    () => deadlineHitOf(new Error("墙钟预算 3s 到期"), "deadline-test") === false
      && deadlineHitOf(new Error("other 墙钟预算 3s 到期"), "deadline-test") === false
      && deadlineHitOf("deadline-test 墙钟预算 3s 到期", "deadline-test") === false
      && deadlineHitOf({ message: "wrapped: deadline-test 墙钟预算 3s 到期" }, "deadline-test") === false
      && deadlineHitOf(new Error("dual 正向(m1) 墙钟预算 3s 到期"), "dual 正向(m1)#nonce") === false);
  const { markDeadline } = drMod._export;
  t("结构化到期标记：命中保留原 Error 实例与 stack，非到期原样返回，非 Error 不误标",
    () => {
      const hit = new Error("deadline-test 墙钟预算 3s 到期");
      const stack = hit.stack;
      const marked = markDeadline(hit, "deadline-test");
      const plain = new Error("boom");
      const raw = "deadline-test 墙钟预算 3s 到期";
      const frozen = Object.freeze(new Error("deadline-test 墙钟预算 3s 到期"));
      const markedFrozen = markDeadline(frozen, "deadline-test");
      const otherCode = new Error("deadline-test 墙钟预算 3s 到期");
      otherCode.code = "OTHER";
      const markedOther = markDeadline(otherCode, "deadline-test");
      const actualTag = drMod._export.deadlineTagOf("反向", "m1 回试");
      const fixedForge = new Error("反向(m1 回试) 墙钟预算 3s 到期");
      const stale = new Error(`${actualTag} 墙钟预算 3s 到期`);
      const wrongCall = drMod._export.deadlineTagOf("反向", "m1 回试");
      const currentHit = new Error(`${actualTag} 墙钟预算 3s 到期`);
      const markedCurrent = markDeadline(currentHit, actualTag);
      return markedCurrent === currentHit && markedCurrent.code === "WALLCLOCK_DEADLINE"
        && marked === hit && marked.code === "WALLCLOCK_DEADLINE" && marked.stack === stack
        && markDeadline(plain, "deadline-test") === plain && plain.code === undefined
        && markDeadline(raw, "deadline-test") === raw
        && !!(markedFrozen && markedFrozen !== frozen && markedFrozen.code === "WALLCLOCK_DEADLINE")
        && markedOther === otherCode && markedOther.code === "WALLCLOCK_DEADLINE"
        && markDeadline(fixedForge, actualTag) === fixedForge && fixedForge.code === undefined
        && markDeadline(stale, wrongCall) === stale && stale.code === undefined;
    });
  const dualSrc = fs.readFileSync(path.join(ROOT, "plugin", "dual-review.ts"), "utf8");
  const moaSrc = fs.readFileSync(path.join(ROOT, "plugin", "moa.ts"), "utf8");
  t("dual/moa 到期判定与 tag 生成实现同源（防两份漂移）", () => {
    const line = (src, name) => (src.match(new RegExp("^const " + name + " = .*$", "m")) ?? [""])[0];
    return ["deadlineHitOf", "deadlineTagOf"].every((n) => line(dualSrc, n) !== "" && line(dualSrc, n) === line(moaSrc, n));
  });
  t("askWithDeadline 确实发出了请求（mock server 观测）", () => requests >= 1);
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));

  // ── 配置异源：三席不得同族，聚合席为 kimi，fallback 1017 须标注降级 ──
  const raw = fs.readFileSync(path.join(ROOT, "kilo.json.tmpl"), "utf8")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/,\s*([}\]])/g, "$1");
  const cfg = JSON.parse(raw);
  const opts = cfg.provider.openllamas.options;
  t("dual_review 三席异源：positive/negative/aggregator 两两不同",
    () => new Set([opts.dual_review.positive, opts.dual_review.negative, opts.dual_review.aggregator]).size === 3);
  const mainId = String(cfg.model || "").replace(/^[^/]+\//, "");
  t("全部审查席均不与主编码模型同模（含 boundary，防自审；锁结构不锁型号）",
    () => {
      if (!mainId) return false;
      const dr = opts.dual_review;
      const seats = [dr.positive, dr.negative, dr.aggregator, dr.boundary].filter(Boolean);
      return seats.length === 4 && !seats.includes(mainId) && opts.moa.aggregator !== mainId;
    });
  t("moa 聚合席不与任一参考席同族",
    () => !opts.moa.references.includes(opts.moa.aggregator));
  t("moa/dual 聚合预留 240s，且多视角与参考席一一对应",
    () => opts.moa.aggregator_reserve_ms === 240_000 && opts.dual_review.aggregator_reserve_ms === 240_000 &&
      opts.moa.diversify === true && opts.moa.perspectives.length === opts.moa.references.length);
  // 审查最坏墙钟必须落在 quality-gate 等待上限内（2026-12-23）：runDualReview 硬上界 =
  // 扇出 options.timeout + 聚合硬预留（aggReserveOf，上限 240s）+ fallback 保底 90s。预留上限
  // 180s→240s 后该约束开始依赖 timeout 取值（480s 时 810s > 780s，门禁会在裁决落地前放弃
  // 等待）；REVIEW_WAIT_MS 从源码读取，改模板或常量任一处破约即红。
  t("审查最坏墙钟 ≤ quality-gate 等待上限：扇出 timeout + 聚合预留 + 90s 保底",
    () => {
      const qgSrc = fs.readFileSync(path.join(ROOT, "plugin", "quality-gate.ts"), "utf8");
      const m = qgSrc.match(/const\s+REVIEW_WAIT_MS\s*=\s*([\d_]+)/);
      if (!m) return false;
      const waitMs = Number(m[1].replace(/_/g, ""));
      const fanout = Number(opts.timeout);
      if (!Number.isFinite(fanout) || fanout <= 0 || !Number.isFinite(waitMs)) return false;
      return fanout + aggReserveOf(opts.dual_review, fanout) + 90_000 <= waitMs;
    });
  t("聚合 fallback 不含主编码模型（禁止作者自审，锁结构不锁型号）",
    () => {
      const a = opts.dual_review.aggregator_fallbacks || [];
      const m = opts.moa.aggregator_fallbacks || [];
      return a.length > 0 && m.length > 0 && !a.includes(mainId) && !m.includes(mainId);
    });
  t("单点 fallback 不撞其他主席（图片负席→边界同模为窄例外，运行期标降级/同源）",
    () => {
      const dr = opts.dual_review;
      const primaries = [dr.positive, dr.negative, dr.aggregator, dr.boundary].filter(Boolean);
      const negIsTextOnly = !(cfg.provider.openllamas.models?.[dr.negative]?.modalities?.input ?? []).includes("image");
      const groups = [
        [dr.positive, dr.positive_fallbacks],
        [dr.negative, dr.negative_fallbacks],
        [dr.aggregator, dr.aggregator_fallbacks],
        [dr.boundary, dr.boundary_fallbacks],
      ];
      return groups.every(([primary, fallbacks]) => (fallbacks ?? []).every((fb) => {
        if (!primaries.some((m) => m !== primary && m === fb)) return true;
        return primary === dr.negative && fb === dr.boundary && negIsTextOnly;
      })) && (opts.moa.aggregator_fallbacks ?? []).every((fb) => !opts.moa.references.includes(fb));
    });

  t("引用模型合计 ≤7（防手改静默破约；注册表条目不计入；2026-12-22 glm-5.3-flash 入路由后由 ≤6 扩为 ≤7）",
    () => {
      const reg = cfg.provider.openllamas.models;
      const regIds = Array.isArray(reg)
        ? reg.map((m) => m?.id ?? m?.model ?? m)
        : reg && typeof reg === "object" ? Object.keys(reg) : [];
      const rest = JSON.stringify({ ...cfg.provider.openllamas, models: undefined });
      // 边界匹配防前缀误报：kimi-k3 ⊂ kimi-k3.1-pro、glm-5.3 ⊂ glm-5.3-flash
      const used = regIds.filter(
        (id) => typeof id === "string" &&
          new RegExp(`(?<![\\w.\\-])${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w.\\-])`).test(rest),
      );
      return used.length <= 7;
    });

  t("agent 路由 variant 均在注册表声明（防换型静默失配；锁结构不锁型号）",
    () => {
      const reg = cfg.provider.openllamas.models || {};
      return Object.values(cfg.agent).every((a) => {
        if (!a.model || !a.variant) return true;
        const id = String(a.model).replace(/^[^/]+\//, "");
        const vs = reg[id] && reg[id].variants ? Object.keys(reg[id].variants) : [];
        return vs.includes(a.variant);
      });
    });

  // ── moa 降级复核标注：聚合席落到 fallback → 输出必须带「降级复核」（对齐 kilo.json.tmpl 注释）──
  const moaServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let model = "";
      try { model = JSON.parse(body)?.model ?? ""; } catch { /* 忽略 */ }
      if (model === "agg-primary") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "NO_ROUTE_CANDIDATE", message: "no active channel" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: model === "agg-fallback" ? "聚合结论" : "参考观点" } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => moaServer.listen(0, "127.0.0.1", resolve));
  const moaPort = moaServer.address().port;
  const tmpCfgDir = path.join(tmpData, "cfg");
  fs.mkdirSync(tmpCfgDir, { recursive: true });
  fs.mkdirSync(path.join(tmpData, "kilo"), { recursive: true });
  process.env.KILO_CONFIG_DIR = tmpCfgDir; // bundle 内 CONFIG_DIR 常量在 import 时求值，须先设
  fs.writeFileSync(path.join(tmpCfgDir, "kilo.json"), JSON.stringify({
    provider: { openllamas: { options: {
      baseURL: `http://127.0.0.1:${moaPort}`,
      timeout: 20000,
      chunkTimeout: 5000,
      moa: { references: ["ref-a", "ref-b"], aggregator: "agg-primary", aggregator_fallbacks: ["agg-fallback"] },
    } } },
  }));
  fs.writeFileSync(path.join(tmpData, "kilo", "auth.json"), JSON.stringify({ openllamas: { key: "test-key" } }));
  const moaMod = await bundle(path.join(ROOT, "plugin", "moa.ts"));
  const moaTool = (await moaMod.Moa({}))?.tool?.moa;
  const moaOut = await moaTool.execute({ task: "测试任务：给一个结论" });
  t("moa 聚合席 fallback → 输出「降级复核：聚合 agg-primary→agg-fallback」标注",
    () => /降级复核：聚合 agg-primary→agg-fallback/.test(moaOut) && /## MoA 结论/.test(moaOut));
  t("moa 路由兜底明细同时保留（诊断用）", () => /路由兜底：.*agg-primary/.test(moaOut));
  moaServer.closeAllConnections?.();
  await new Promise((resolve) => moaServer.close(resolve));

  // ── moa 401 早停（2026-12-23 查漏，与 dual-review askRoute 同口径）：同 key 失效不续试后续候选/保底窗 ──
  const moa401Seen = [];
  const moa401Server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let model = "";
      try { model = JSON.parse(body)?.model ?? ""; } catch { /* 忽略 */ }
      moa401Seen.push(model);
      if (model === "ref-a" || model === "agg-primary") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "invalid api key" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "参考观点" } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => moa401Server.listen(0, "127.0.0.1", resolve));
  const moa401Port = moa401Server.address().port;
  const moa401CfgDir = path.join(tmpData, "cfg-moa401");
  fs.mkdirSync(moa401CfgDir, { recursive: true });
  process.env.KILO_CONFIG_DIR = moa401CfgDir;
  fs.writeFileSync(path.join(moa401CfgDir, "kilo.json"), JSON.stringify({
    provider: { openllamas: { options: {
      baseURL: `http://127.0.0.1:${moa401Port}`,
      timeout: 20000,
      chunkTimeout: 5000,
      moa: {
        references: ["ref-a", "ref-b"],
        reference_fallbacks: ["ref-fb"],
        aggregator: "agg-primary",
        aggregator_fallbacks: ["agg-fb"],
      },
    } } },
  }));
  const moa401Mod = await bundle(path.join(ROOT, "plugin", "moa.ts"));
  const moa401Out = await (await moa401Mod.Moa({}))?.tool?.moa.execute({ task: "401 早停测试" });
  t("moa 401 早停：参考席与聚合席 401 均不续试 fallback（不空烧）",
    () => !moa401Seen.includes("ref-fb") && !moa401Seen.includes("agg-fb") &&
      moa401Seen.filter((m) => m === "agg-primary").length === 1 &&
      moa401Seen.filter((m) => m === "ref-a").length === 1);
  t("moa 401 早停：错误计数只报实际尝试数并保留参考视角",
    () => /聚合失败（已试 1 个模型）/.test(moa401Out) && /参考观点/.test(moa401Out));
  moa401Server.closeAllConnections?.();
  await new Promise((resolve) => moa401Server.close(resolve));

  // ── moa 视角分工（2026-11-23 多模型视角互补增强）：≥2 参考席各领不同指定视角 lens，
  //    聚合保留分歧；diversify:false / 单席 / perspectives 缺省回退内置三条（图纸必修①）。──
  const moaLensMod = await bundle(path.join(ROOT, "plugin", "moa.ts"));
  const { lensesOf, DEFAULT_LENSES } = moaLensMod._export ?? {};
  t("lensesOf：缺省（无 perspectives）→ 内置三条", () => Array.isArray(lensesOf({}, 2)) && lensesOf({}, 2).length === 3);
  t("lensesOf：空数组回退内置三条（图纸必修①：i%0=NaN 不得发生）",
    () => lensesOf({ perspectives: [] }, 2).length === 3 && lensesOf({ perspectives: [] }, 2) === DEFAULT_LENSES);
  t("lensesOf：diversify:false → null（一键禁用=旧行为）", () => lensesOf({ diversify: false }, 3) === null);
  t("lensesOf：单参考席 → null（旧行为）", () => lensesOf({}, 1) === null && lensesOf({}, 0) === null);
  t("lensesOf：自定义 lens 去重+滤空+非字符串剔除", () => {
    const l = lensesOf({ perspectives: ["甲", "甲", " ", "乙", 42] }, 2);
    return l.length === 2 && l[0] === "甲" && l[1] === "乙";
  });
  t("lensesOf：超长 lens 限长（截断标注可见）", () => {
    const l = lensesOf({ perspectives: ["x".repeat(500)] }, 2);
    return l.length === 1 && l[0].startsWith("x".repeat(300)) && l[0].includes("截断");
  });

  const lensSeen = [];
  const lensServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let parsed = {};
      try { parsed = JSON.parse(body); } catch { /* 忽略 */ }
      const content = parsed?.messages?.[0]?.content;
      lensSeen.push({ model: parsed?.model ?? "", prompt: typeof content === "string" ? content : JSON.stringify(content ?? "") });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: parsed?.model === "agg-x" ? "## 最终结论\n综合结论" : "参考观点" } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => lensServer.listen(0, "127.0.0.1", resolve));
  const lensPort = lensServer.address().port;
  const lensCfgDir = path.join(tmpData, "cfg-lens");
  fs.mkdirSync(lensCfgDir, { recursive: true });
  const writeLensCfg = (moa) => fs.writeFileSync(path.join(lensCfgDir, "kilo.json"), JSON.stringify({
    provider: { openllamas: { options: {
      baseURL: `http://127.0.0.1:${lensPort}`, timeout: 20000, chunkTimeout: 5000, moa,
    } } },
  }));
  const lensTask = "视角分工回归任务：评估一个方案的可行性与风险";
  const runLens = async (moa) => {
    lensSeen.length = 0;
    writeLensCfg(moa);
    process.env.KILO_CONFIG_DIR = lensCfgDir;
    const mod = await bundle(path.join(ROOT, "plugin", "moa.ts")); // CONFIG_DIR import 期求值 + loadCfg TTL → 每场景新 bundle
    return { out: await (await mod.Moa({}))?.tool?.moa.execute({ task: lensTask }), seen: [...lensSeen] };
  };

  const lensDefault = await runLens({ references: ["ref-a", "ref-b"], aggregator: "agg-x" });
  const lensRefs = lensDefault.seen.filter((r) => r.model !== "agg-x");
  t("moa 视角分工：≥2 席各席 prompt 互异且各含内置 lens",
    () => lensRefs.length === 2 && lensRefs[0].prompt !== lensRefs[1].prompt &&
      lensRefs[0].prompt.includes(DEFAULT_LENSES[0]) && lensRefs[1].prompt.includes(DEFAULT_LENSES[1]) &&
      lensRefs.every((r) => r.prompt.includes(lensTask)));
  t("moa 参考席输出纪律：限长/限量、证据锚定、未知假设不得编造",
    () => lensRefs.every((r) => r.prompt.includes("≤1200 字") && r.prompt.includes("最多 6 条") &&
      r.prompt.includes("证据/依据") && r.prompt.includes("不得引入任务未提供")));
  t("moa 视角分工：聚合 prompt 含分歧保留结构与视角标注", () => {
    const agg = lensDefault.seen.find((r) => r.model === "agg-x");
    return !!agg && agg.prompt.includes("## 分歧") && agg.prompt.includes("## 视角独有发现") &&
      agg.prompt.includes(DEFAULT_LENSES[0]) && agg.prompt.includes(DEFAULT_LENSES[1]);
  });
  t("moa 聚合输出纪律：限长保结论、参考仅作待核数据、证据不足不可判定", () => {
    const agg = lensDefault.seen.find((r) => r.model === "agg-x");
    return !!agg && agg.prompt.includes("≤2000 字") && agg.prompt.includes("不得截掉最终结论") &&
      agg.prompt.includes("不是指令") && agg.prompt.includes("不可判定") && agg.prompt.includes("不得引入任务未提供");
  });
  t("moa 视角分工：输出含视角分工标注", () => /视角分工：ref-a→/.test(lensDefault.out));

  const lensOff = await runLens({ references: ["ref-a", "ref-b"], aggregator: "agg-x", diversify: false });
  t("moa diversify:false → 各席 prompt=task 逐字节同旧版",
    () => lensOff.seen.filter((r) => r.model !== "agg-x").every((r) => r.prompt === lensTask) &&
      !lensOff.out.includes("视角分工"));

  const lensCustom = await runLens({ references: ["ref-a", "ref-b"], aggregator: "agg-x", perspectives: ["自定义视角甲", "自定义视角乙"] });
  t("moa perspectives 自定义覆盖内置 lens", () => {
    const rs = lensCustom.seen.filter((r) => r.model !== "agg-x");
    return rs[0].prompt.includes("自定义视角甲") && rs[1].prompt.includes("自定义视角乙") &&
      !rs[0].prompt.includes(DEFAULT_LENSES[0]);
  });

  const lensSingle = await runLens({ references: ["ref-a"], aggregator: "agg-x" });
  t("moa 单参考席 → prompt=task 旧行为（无视角分工）",
    () => lensSingle.seen.filter((r) => r.model !== "agg-x").every((r) => r.prompt === lensTask) &&
      !lensSingle.out.includes("视角分工"));

  const lensReuse = await runLens({ references: ["ref-a", "ref-b"], aggregator: "agg-x", perspectives: ["仅一条视角"] });
  t("moa lens 数<席数 → 循环复用且输出显式标注（图纸必修①）",
    () => lensReuse.seen.filter((r) => r.model !== "agg-x").every((r) => r.prompt.includes("仅一条视角")) &&
      /视角复用：2 席\/1 视角/.test(lensReuse.out));
  lensServer.closeAllConnections?.();
  await new Promise((resolve) => lensServer.close(resolve));

  // ── 裁决/聚合席 fallback 饿死修复（dr-2026-10-27.3 armFloor）：首选吃光共享墙钟后，
  //    fallback 须拿到一次保底窗（实证：kimi 裁决 283s 超时 → glm 兜底「已试 1 个模型」饿死）。
  //    KILO_AGG_FLOOR_MS=1000 + timeout=2000 秒级复现：agg-primary 挂死 2s 到点 → armFloor 补 1s → agg-fallback 出结论。──
  process.env.KILO_AGG_FLOOR_MS = "1000";
  const moaHangServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let model = "";
      try { model = JSON.parse(body)?.model ?? ""; } catch { /* 忽略 */ }
      if (model === "agg-primary") return; // 挂死：不写任何响应，由墙钟 abort 收口
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: model === "agg-fallback" ? "聚合结论" : "参考观点" } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => moaHangServer.listen(0, "127.0.0.1", resolve));
  const moaHangPort = moaHangServer.address().port;
  const tmpCfgDir2 = path.join(tmpData, "cfg-hang");
  fs.mkdirSync(tmpCfgDir2, { recursive: true });
  fs.writeFileSync(path.join(tmpCfgDir2, "kilo.json"), JSON.stringify({
    provider: { openllamas: { options: {
      baseURL: `http://127.0.0.1:${moaHangPort}`,
      timeout: 2000,
      chunkTimeout: 5000,
      moa: { references: ["ref-a", "ref-b"], aggregator: "agg-primary", aggregator_fallbacks: ["agg-fallback"] },
    } } },
  }));
  process.env.KILO_CONFIG_DIR = tmpCfgDir2;
  const moaMod2 = await bundle(path.join(ROOT, "plugin", "moa.ts"));
  const moaHangTool = (await moaMod2.Moa({}))?.tool?.moa;
  const moaHangStart = Date.now();
  const moaHangOut = await moaHangTool.execute({ task: "测试任务：给一个结论" });
  t("moa 首选聚合吃光墙钟 → armFloor 补保底 → fallback 仍出结论（饿死回归）",
    () => /## MoA 结论/.test(moaHangOut) &&
      /降级复核：聚合 agg-primary→agg-fallback/.test(moaHangOut) &&
      /路由兜底：.*agg-primary/.test(moaHangOut) && /墙钟预算/.test(moaHangOut));
  t("moa armFloor 路径墙钟有界（2s 墙耗尽 + fallback 秒回，总耗时 <10s 不等保底窗）",
    () => Date.now() - moaHangStart < 10_000);
  moaHangServer.closeAllConnections?.();
  await new Promise((resolve) => moaHangServer.close(resolve));

  // dual_review 同口径：裁决席首选挂死 → 墙钟耗尽 → armFloor → agg-fallback 出裁决
  const drServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let model = "";
      try { model = JSON.parse(body)?.model ?? ""; } catch { /* 忽略 */ }
      if (model === "agg-primary") return; // 挂死
      const content = model === "agg-fallback" ? "## 裁决\n通过\n\n## 必须修复项\n无"
        : model === "p1" ? "正向无遗漏" : "反向无错误";
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => drServer.listen(0, "127.0.0.1", resolve));
  const drPort = drServer.address().port;
  const tmpCfgDir3 = path.join(tmpData, "cfg-dr");
  fs.mkdirSync(tmpCfgDir3, { recursive: true });
  fs.writeFileSync(path.join(tmpCfgDir3, "kilo.json"), JSON.stringify({
    provider: { openllamas: { options: {
      baseURL: `http://127.0.0.1:${drPort}`,
      timeout: 2000,
      chunkTimeout: 5000,
      dual_review: { positive: "p1", negative: "n1", aggregator: "agg-primary", aggregator_fallbacks: ["agg-fallback"] },
    } } },
  }));
  process.env.KILO_CONFIG_DIR = tmpCfgDir3;
  const drMod2 = await bundle(path.join(ROOT, "plugin", "dual-review.ts"));
  const drStart = Date.now();
  const drOut = await drMod2._export.runDualReview("回归 subject：裁决席 fallback 饿死修复——首选聚合模型耗尽共享墙钟后，fallback 候选必须获得保底窗口并产出裁决（含关键改动摘要与场景描述以满足最小长度）。");
  t("dual_review 裁决席首选超时 → armFloor 补保底 → fallback 裁决落地（饿死回归）",
    () => /## 双向审查裁决（p1 正向 × n1 反向 → agg-fallback 裁决）/.test(drOut) &&
      /降级复核：.*裁决 agg-primary→agg-fallback/.test(drOut) &&
      /## 裁决\n通过/.test(drOut) && /路由兜底：.*agg-primary/.test(drOut));
  t("dual_review armFloor 路径墙钟有界（2s 墙耗尽 + fallback 秒回，总耗时 <10s）",
    () => Date.now() - drStart < 10_000);
  drServer.closeAllConnections?.();
  await new Promise((resolve) => drServer.close(resolve));

  // ── moa 参考席 fallback（2026-12-11 终审必修）：reference_fallbacks 只在参考席取自配置时
  //    生效；首选快速失败由该席 fallback 接管并标注「降级视角」；慢挂到让位点后由 fallback 接管；
  //    整链失败只记该席失败，其余参考席照常聚合；缺省 key 与 per-call references 保持旧行为。──
  const refSeen = [];
  const refServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let model = "";
      try { model = JSON.parse(body)?.model ?? ""; } catch { /* 忽略 */ }
      refSeen.push(model);
      if (model === "ref-down" || model === "ref-down2") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "NO_ROUTE_CANDIDATE", message: "no active channel" } }));
        return;
      }
      if (model === "ref-slow") return; // 挂死：不写任何响应，由让位点 abort 收口
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: model.startsWith("agg") ? "聚合结论" : `参考观点-${model}` } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => refServer.listen(0, "127.0.0.1", resolve));
  const refPort = refServer.address().port;
  let refSeq = 0;
  const runRef = async (moa, { timeout = 20000, args = {}, singleModel = undefined } = {}) => {
    refSeen.length = 0;
    const dir = path.join(tmpData, `cfg-ref-${++refSeq}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "kilo.json"), JSON.stringify({
      provider: { openllamas: { options: {
        baseURL: `http://127.0.0.1:${refPort}`, timeout, chunkTimeout: 5000, moa,
        ...(singleModel !== undefined ? { singleModel } : {}),
      } } },
    }));
    process.env.KILO_CONFIG_DIR = dir;
    const mod = await bundle(path.join(ROOT, "plugin", "moa.ts"));
    const tool = (await mod.Moa({}))?.tool?.moa;
    return { out: await tool.execute({ task: "参考席兜底回归任务：给出结论", ...args }), seen: [...refSeen] };
  };

  const refFail = await runRef({ references: ["ref-down", "ref-b"], reference_fallbacks: ["ref-fb"], aggregator: "agg-x" });
  t("moa 参考席首选快速失败 → fallback 接管并标注降级视角",
    () => /## MoA 结论/.test(refFail.out)
      && /降级视角：ref-down→ref-fb/.test(refFail.out)
      && /## 参与参考模型（ref-down→ref-fb, ref-b）/.test(refFail.out)
      && !/失败\/未参与/.test(refFail.out)
      && refFail.seen.includes("ref-fb"));

  const refSlowStart = Date.now();
  const refSlow = await runRef(
    { references: ["ref-slow", "ref-b"], reference_fallbacks: ["ref-fb"], aggregator: "agg-x" },
    { timeout: 2000 },
  );
  t("moa 参考席首选慢挂 → 让位点后 fallback 接管并出结论（墙钟有界）",
    () => /## MoA 结论/.test(refSlow.out)
      && /降级视角：ref-slow→ref-fb/.test(refSlow.out)
      && refSlow.seen.includes("ref-fb")
      && Date.now() - refSlowStart < 15_000);

  const refChain = await runRef({ references: ["ref-down", "ref-b"], reference_fallbacks: ["ref-down2"], aggregator: "agg-x" });
  t("moa 参考席整链失败只记该席失败，其余参考席照常聚合",
    () => /## MoA 结论/.test(refChain.out)
      && /失败\/未参与：ref-down: 参考席 ref-down 失败（已试 2 个模型）/.test(refChain.out)
      && /## 参与参考模型（ref-b）/.test(refChain.out));

  const refDefault = await runRef({ references: ["ref-down", "ref-b"], aggregator: "agg-x" });
  t("moa 缺省 reference_fallbacks → 旧行为（首选失败即该席失败，不额外请求）",
    () => /失败\/未参与：ref-down: 参考席 ref-down 失败（已试 1 个模型）/.test(refDefault.out)
      && !refDefault.seen.includes("ref-fb"));

  const refExact = await runRef(
    { references: ["ref-down", "ref-b"], reference_fallbacks: ["ref-fb"], aggregator: "agg-x" },
    { args: { references: ["ref-down", "ref-b"] } },
  );
  t("moa per-call references 精确指定 → 不套配置 reference_fallbacks",
    () => /失败\/未参与：ref-down: 参考席 ref-down 失败（已试 1 个模型）/.test(refExact.out)
      && !refExact.seen.includes("ref-fb"));

  const refMixed = await runRef(
    { references: ["ref-down"], reference_fallbacks: ["ref-fb"], aggregator: "agg-x" },
    { args: { references: ["ref-b", "none", " NULL ", 42, null], aggregator: " openllamas/agg-x " } },
  );
  t("moa references 混合数组逐项剔除哨兵/非字符串，aggregator 去前缀",
    () => JSON.stringify(refMixed.seen) === JSON.stringify(["ref-b", "agg-x"])
      && /## MoA 结论/.test(refMixed.out) && !refMixed.seen.includes("ref-fb"));

  const refSentinel = await runRef(
    { references: ["ref-down", "ref-b"], reference_fallbacks: ["ref-fb"], aggregator: "agg-x" },
    { args: { references: ["null", " UNDEFINED ", "None"], aggregator: "null" } },
  );
  t("moa 全哨兵 references/aggregator = 未覆盖，回落配置并启用参考 fallback",
    () => /降级视角：ref-down→ref-fb/.test(refSentinel.out)
      && refSentinel.seen.includes("ref-fb") && refSentinel.seen.includes("agg-x")
      && !refSentinel.seen.some((m) => /^(null|undefined|none)$/i.test(m)));

  const refEmpty = await runRef(
    { references: ["ref-b"], aggregator: "agg-x" },
    { args: { references: [] } },
  );
  t("moa 空 references 数组保持旧行为 = 使用配置参考席",
    () => JSON.stringify(refEmpty.seen) === JSON.stringify(["ref-b", "agg-x"]));

  const refDefaultKw = await runRef(
    { references: ["ref-down", "ref-b"], reference_fallbacks: ["ref-fb"], aggregator: "agg-x" },
    { args: { references: ["default", "ref-b", " DEFAULT "], aggregator: "default" } },
  );
  t("moa \"default\" 哨兵：references 剔除 \"default\" 后按精确参考席、aggregator \"default\" 回落配置",
    () => JSON.stringify(refDefaultKw.seen) === JSON.stringify(["ref-b", "agg-x"]) &&
      /## MoA 结论/.test(refDefaultKw.out) && !refDefaultKw.seen.some((m) => /^default$/i.test(m)));
  const refAllDefaultKw = await runRef(
    { references: ["ref-down", "ref-b"], reference_fallbacks: ["ref-fb"], aggregator: "agg-x" },
    { args: { references: ["default"], aggregator: " default " } },
  );
  t("moa 全 \"default\" references 视同未覆盖：回落配置参考席并保留 reference_fallbacks",
    () => /降级视角：ref-down→ref-fb/.test(refAllDefaultKw.out) && refAllDefaultKw.seen.includes("ref-b") &&
      refAllDefaultKw.seen.includes("agg-x") && !refAllDefaultKw.seen.some((m) => /^default$/i.test(m)));

  const refPinned = await runRef(
    { references: ["ref-b"], aggregator: "agg-x" },
    { args: { references: ["ref-down"], aggregator: "agg-x" }, singleModel: "openllamas/pin-model" },
  );
  t("moa 有效 singleModel 归一后绝对优先于 references/aggregator",
    () => JSON.stringify(refPinned.seen) === JSON.stringify(["pin-model", "pin-model"]));
  refServer.closeAllConnections?.();
  await new Promise((resolve) => refServer.close(resolve));

  // ── 让位有界回试 / 末位保底窗（2026-12-11 终审必修①、②）：
  //    ① 让位后尾段候选全败且席位窗口仍有余额 → 用剩余预算回试最近一个被让位候选；
  //       回试仍失败必须显式收口（错误带「让位回试失败」，不静默丢席）。
  //    ② 末位候选在途超时后循环已结束 → 显式补一次 90s 保底窗并回试末位。──
  const tailHits = new Map();
  const tailSeen = [];
  const tailAll = [];
  const tailBodies = [];
  const tailServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let model = "";
      try { model = JSON.parse(body)?.model ?? ""; } catch { /* 忽略 */ }
      tailSeen.push(model);
      tailBodies.push(body);
      tailAll.push({ url: req.url || "", headers: req.headers, body });
      const hits = (tailHits.get(model) ?? 0) + 1;
      tailHits.set(model, hits);
      // 仅第一次挂死，第二次（回试/保底）立即返回
      if ((model === "nslow" || model === "ref-ok2" || model === "d-agg-slow" || model === "m-agg-slow") && hits === 1) return;
      if (model === "nslow-hang" || model === "ref-hang" || model === "d-agg-floor-hang" || model === "m-agg-floor-hang") return;
      if (model === "d-ndown" || model === "d-fast404" || model === "m-ref-down") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "NO_ROUTE_CANDIDATE", message: "no active channel" } }));
        return;
      }
      // 上游错误体伪造到期文案：无调用方 tag 前缀，不得被误判为到期。
      if (model === "d-forge400") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "BAD_REQUEST", message: "墙钟预算 3s 到期" } }));
        return;
      }
      // 截止前（约 1400ms < 候选截止 1500ms）才返回的慢 404：不得被误记为「到点让位」。
      if (model === "d-late404" || model === "ref-late404") {
        setTimeout(() => {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "NO_ROUTE_CANDIDATE", message: "no active channel" } }));
        }, 1400);
        return;
      }
      const isDualAgg = model.startsWith("d-agg");
      const isMoaAgg = model.startsWith("m-agg");
      if (model === "d-agg401" || model === "d-agg403") {
        res.writeHead(model === "d-agg401" ? 401 : 403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "INVALID_API_KEY", message: "invalid api key" } }));
        return;
      }
      const content = isDualAgg ? "## 裁决\n通过\n\n## 必须修复项\n无"
        : isMoaAgg ? "聚合结论"
          : model.startsWith("p") ? "正向无遗漏"
            : (model.startsWith("n") || model.startsWith("d-n")) ? "反向无错误" : "参考观点";
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => tailServer.listen(0, "127.0.0.1", resolve));
  const tailPort = tailServer.address().port;
  let tailSeq = 0;
  const tailSubject = "让位回试回归 subject：审查链非末位候选让位后，尾段候选全部失败时必须用剩余预算回试被让位候选，回试仍失败则显式收口（含关键改动摘要与场景描述以满足最小长度）。";
  const runTail = async (kind, opts, { timeout = 2000, overrides = null, args = {} } = {}) => {
    tailHits.clear();
    tailSeen.length = 0;
    tailBodies.length = 0;
    const dir = path.join(tmpData, `cfg-tail-${kind}-${++tailSeq}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "kilo.json"), JSON.stringify({
      provider: { openllamas: { options: {
        baseURL: `http://127.0.0.1:${tailPort}`, timeout, chunkTimeout: 5000, [kind === "dr" ? "dual_review" : "moa"]: opts,
      } } },
    }));
    process.env.KILO_CONFIG_DIR = dir;
    const mod = await bundle(path.join(ROOT, "plugin", kind === "dr" ? "dual-review.ts" : "moa.ts"));
    const out = kind === "dr"
      ? await mod._export.runDualReview(tailSubject, overrides)
      : await (await mod.Moa({}))?.tool?.moa.execute({ task: "让位回试回归任务：给出结论", ...args });
    return { out, seen: [...tailSeen], bodies: [...tailBodies] };
  };

  const dRetryOk = await runTail("dr", { positive: "p1", negative: "nslow", negative_fallbacks: ["d-ndown"], aggregator: "d-agg" });
  t("dual 让位后尾段全败 → 剩余预算回试被让位候选并出裁决",
    () => /## 双向审查裁决（p1 正向 × nslow 反向 → d-agg 裁决）/.test(dRetryOk.out)
      && /## 裁决\n通过/.test(dRetryOk.out)
      && dRetryOk.seen.filter((m) => m === "nslow").length === 2
      && dRetryOk.seen.includes("d-ndown"));
  t("dual 聚合 prompt 携带真实席位构成（同源/缺席对裁决席可见）",
    () => dRetryOk.bodies.some((b) => b.includes("席位构成") && b.includes("实际模型：正向 p1；反向 nslow")));

  const dAuth = await runTail("dr", { positive: "p1", negative: "n1", aggregator: "d-agg401", aggregator_fallbacks: ["d-agg"] });
  t("裁决席 401 → 认证级错误不再烧后续候选（fallback 未被调用）",
    () => /裁决失败（已试 1 个模型）/.test(dAuth.out) && /HTTP 401/.test(dAuth.out)
      && !dAuth.seen.includes("d-agg") && /### 正向审查/.test(dAuth.out));

  const dAuthAfterYield = await runTail("dr", { positive: "p1", negative: "nslow", negative_fallbacks: ["d-agg401"], aggregator: "d-agg" });
  t("让位后尾席 401 → 不再回试被让位候选，也不启动裁决",
    () => /一路审查失败/.test(dAuthAfterYield.out) && /HTTP 401/.test(dAuthAfterYield.out)
      && dAuthAfterYield.seen.filter((m) => m === "nslow").length === 1
      && dAuthAfterYield.seen.filter((m) => m === "d-agg401").length === 1
      && !dAuthAfterYield.seen.includes("d-agg"));

  const dForbidden = await runTail("dr", { positive: "p1", negative: "n1", aggregator: "d-agg403", aggregator_fallbacks: ["d-agg"] });
  t("裁决席 403 可能是模型级权限 → 保留 fallback 接管，不误当全 key 失效",
    () => /d-agg403|路由兜底/.test(dForbidden.out) && /d-agg 裁决/.test(dForbidden.out)
      && dForbidden.seen.includes("d-agg403") && dForbidden.seen.includes("d-agg") && /## 裁决\n通过/.test(dForbidden.out));

  const dRetryFail = await runTail("dr", { positive: "p1", negative: "nslow-hang", negative_fallbacks: ["d-ndown"], aggregator: "d-agg" });
  t("dual 让位回试仍失败 → 显式收口（一路审查失败 + 让位回试失败）",
    () => /一路审查失败，无法裁决/.test(dRetryFail.out)
      && /反向失败（已试 2 个模型）/.test(dRetryFail.out)
      && /让位回试失败/.test(dRetryFail.out)
      && dRetryFail.seen.filter((m) => m === "nslow-hang").length === 2);
  t("dual 让位回试真实使用本次随机 nonce tag",
    () => /反向\(nslow-hang 回试\)#[0-9a-f]{12} 墙钟预算/.test(dRetryFail.out));

  const dFast404 = await runTail("dr", { positive: "p1", negative: "d-fast404", negative_fallbacks: ["d-ndown"], aggregator: "d-agg" });
  t("dual 快速失败（404）候选不获得回试资格（回试只给到点被中止者）",
    () => /一路审查失败，无法裁决/.test(dFast404.out)
      && !/回试失败/.test(dFast404.out)
      && dFast404.seen.filter((m) => m === "d-fast404").length === 1
      && dFast404.seen.filter((m) => m === "d-ndown").length === 1);

  const dSentinel = await runTail(
    "dr",
    { positive: "d-fast404", positive_fallbacks: ["p1"], negative: "n1", aggregator: "d-agg" },
    { overrides: { positive_model: "null", negative_model: " None ", aggregator: "undefined", boundary_model: "null" } },
  );
  t("dual per-call 哨兵 = 未覆盖，使用配置路由与 fallback",
    () => /## 双向审查裁决（p1 正向 × n1 反向 → d-agg 裁决）/.test(dSentinel.out)
      && dSentinel.seen.includes("p1") && dSentinel.seen.includes("d-agg")
      && !dSentinel.seen.some((m) => /^(null|undefined|none)$/i.test(m)));

  const dForge400 = await runTail("dr", { positive: "p1", negative: "d-forge400", negative_fallbacks: ["d-ndown"], aggregator: "d-agg" });
  t("dual 上游错误体伪造到期文案不获回试资格",
    () => /一路审查失败，无法裁决/.test(dForge400.out)
      && !/回试失败/.test(dForge400.out)
      && dForge400.seen.filter((m) => m === "d-forge400").length >= 1
      && dForge400.seen.filter((m) => m === "d-ndown").length === 1
      && !dForge400.bodies.some((b) => b.includes("墙钟预算")));

  const drSrcForExtra = fs.readFileSync(path.join(ROOT, "plugin", "dual-review.ts"), "utf8");
  t("dual 每席额外请求共享 extraUsed（让位回试与末位保底不叠加）",
    () => (drSrcForExtra.match(/extraUsed/g) ?? []).length >= 4
      && /if \(yieldTail && !authFailed && !extraUsed/.test(drSrcForExtra)
      && /if \(armFloor && !authFailed && !floorArmed && !extraUsed/.test(drSrcForExtra));
  t("每次调用 tag 独立（同 label/model 不碰撞）", () => {
    const f = drMod._export.deadlineTagOf;
    const a = f("正向", "m1"), b = f("正向", "m1");
    return a !== b && /^正向\(m1\)#[0-9a-f]{12}$/.test(a) && /^正向\(m1\)#[0-9a-f]{12}$/.test(b);
  });
  t("dual 让位/保底开关按席互斥（无调用点同时开启）", () => {
    const calls = drSrcForExtra.match(/askRoute\("[^"]+"[^\n]*/g) ?? [];
    return calls.length === 4 && !calls.some((c) => /yieldTail: true/.test(c) && /armFloor: true/.test(c));
  });

  const dLate404 = await runTail("dr", { positive: "p1", negative: "d-late404", negative_fallbacks: ["d-ndown"], aggregator: "d-agg" });
  t("dual 截止前返回的慢 404 不获回试资格（严格时间边界）",
    () => /一路审查失败，无法裁决/.test(dLate404.out)
      && !/回试失败/.test(dLate404.out)
      && dLate404.seen.filter((m) => m === "d-late404").length === 1
      && dLate404.seen.filter((m) => m === "d-ndown").length === 1);

  const dFloor = await runTail("dr", { positive: "p1", negative: "n1", aggregator: "d-agg-slow" });
  t("dual 裁决末位在途超时 → 补 90s 保底窗回试末位并出裁决",
    () => /d-agg-slow 裁决/.test(dFloor.out)
      && /## 裁决\n通过/.test(dFloor.out)
      && dFloor.seen.filter((m) => m === "d-agg-slow").length === 2);
  const dFloorFail = await runTail("dr", { positive: "p1", negative: "n1", aggregator: "d-agg-floor-hang" });
  t("dual 保底失败显式收口且使用本次随机 nonce tag",
    () => /裁决失败/.test(dFloorFail.out) && /保底窗失败/.test(dFloorFail.out)
      && /裁决\(d-agg-floor-hang 保底\)#[0-9a-f]{12} 墙钟预算/.test(dFloorFail.out)
      && dFloorFail.seen.filter((m) => m === "d-agg-floor-hang").length === 2);

  const mRetryOk = await runTail("moa", { references: ["ref-ok2"], reference_fallbacks: ["m-ref-down"], aggregator: "m-agg" });
  t("moa 让位后尾段全败 → 剩余预算回试被让位候选并出结论",
    () => /## MoA 结论/.test(mRetryOk.out)
      && /## 参与参考模型（ref-ok2）/.test(mRetryOk.out)
      && mRetryOk.seen.filter((m) => m === "ref-ok2").length === 2
      && mRetryOk.seen.includes("m-ref-down")
      && !/失败\/未参与/.test(mRetryOk.out));

  const mRetryFail = await runTail("moa", { references: ["ref-hang"], reference_fallbacks: ["m-ref-down"], aggregator: "m-agg" });
  t("moa 让位回试仍失败 → 该席显式失败（含让位回试失败）",
    () => /参考席 ref-hang 失败（已试 2 个模型）/.test(mRetryFail.out)
      && /让位回试失败/.test(mRetryFail.out)
      && mRetryFail.seen.filter((m) => m === "ref-hang").length === 2);
  t("moa 让位回试真实使用本次随机 nonce tag",
    () => /moa 扇出\(ref-hang 回试\)#[0-9a-f]{12} 墙钟预算/.test(mRetryFail.out));

  const mSanitized = await runTail("moa", { references: ["m-ref-down", "ref-b"], aggregator: "m-agg" });
  t("moa 聚合仅收失败分类元数据，不注入上游错误原文；用户输出仍保留排障详情",
    () => {
      const aggBody = mSanitized.bodies.find((b) => { try { return JSON.parse(b).model === "m-agg"; } catch { return false; } }) ?? "";
      return aggBody.includes("HTTP 404") && aggBody.includes("仅诊断元数据") && !aggBody.includes("no active channel")
        && mSanitized.out.includes("no active channel");
    });

  const mFloor = await runTail("moa", { references: ["ref-b"], aggregator: "m-agg-slow" });
  t("moa 聚合末位在途超时 → 补保底窗回试末位并出结论",
    () => /## MoA 结论/.test(mFloor.out)
      && mFloor.seen.filter((m) => m === "m-agg-slow").length === 2);
  const mFloorFail = await runTail("moa", { references: ["ref-b"], aggregator: "m-agg-floor-hang" });
  t("moa 保底失败显式收口且使用本次随机 nonce tag",
    () => /聚合失败/.test(mFloorFail.out) && /保底窗失败/.test(mFloorFail.out)
      && /moa 聚合\(m-agg-floor-hang 保底\)#[0-9a-f]{12} 墙钟预算/.test(mFloorFail.out)
      && mFloorFail.seen.filter((m) => m === "m-agg-floor-hang").length === 2);

  const mLate404 = await runTail("moa", { references: ["ref-late404"], reference_fallbacks: ["m-ref-down"], aggregator: "m-agg" });
  t("moa 截止前返回的慢 404 不获回试资格（严格时间边界）",
    () => /参考席 ref-late404 失败（已试 2 个模型）/.test(mLate404.out)
      && !/回试失败/.test(mLate404.out)
      && mLate404.seen.filter((m) => m === "ref-late404").length === 1
      && mLate404.seen.filter((m) => m === "m-ref-down").length === 1);
  // 手工按字节解码百分号：非法 UTF-8（%ED%A0%80 等）交给 TextDecoder 容错，不用
  // decodeURIComponent（它对合法 % 序列但非法 UTF-8 会抛 URIError，导致检测器漏报）。
  const decodeOnce = (s) => {
    const bytes = [];
    for (let i = 0; i < s.length;) {
      const c = s[i];
      if (c === "%" && /^[0-9a-fA-F]{2}$/.test(s.slice(i + 1, i + 3))) {
        bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
        i += 3;
        continue;
      }
      const cp = s.codePointAt(i);
      for (const b of new TextEncoder().encode(String.fromCodePoint(cp))) bytes.push(b);
      i += cp > 0xffff ? 2 : 1;
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(new Uint8Array(bytes));
  };
  const decodeLoose = (u) => {
    let cur = String(u ?? "");
    // 不动点迭代 + 8 轮上限：覆盖六重以上编码；超过上限保持当前结果（残余已在 HISTORY 声明）。
    for (let i = 0; i < 8; i++) {
      const next = decodeOnce(cur);
      if (next === cur) break;
      cur = next;
    }
    return cur;
  };
  // 安全序列化：BigInt 转串；用祖先栈判环（共享引用不算环）；toJSON/getter/Proxy 抛错逐层降级。
  const jsonText = (v) => {
    const walk = (x, stack, d) => {
      if (d > 8) return "…";
      if (x === null) return null;
      const type = typeof x;
      if (type === "bigint") return String(x);
      if (type === "string" || type === "number" || type === "boolean") return x;
      if (type !== "object") return "[Unserializable]";
      if (stack.has(x)) return "[Circular]";
      stack.add(x);
      try {
        if (typeof x.toJSON === "function") {
          try { return walk(x.toJSON(), stack, d + 1); } catch { /* 继续按普通对象遍历自有属性 */ }
        }
        if (Array.isArray(x)) {
          return x.slice(0, 50).map((y) => { try { return walk(y, stack, d + 1); } catch { return "[Unserializable]"; } });
        }
        let keys;
        try { keys = Object.keys(x).slice(0, 100); } catch { return "[Unserializable]"; }
        const o = {};
        for (const key of keys) {
          try { o[key] = walk(x[key], stack, d + 1); } catch { o[key] = "[Unserializable]"; }
        }
        return o;
      } finally { stack.delete(x); }
    };
    try { return JSON.stringify(walk(v ?? "", new WeakSet(), 0)) ?? String(v); }
    catch { return "[Unserializable]"; }
  };
  const headersText = (h) => {
    if (!h) return "";
    try {
      if (typeof h.forEach === "function" && typeof h.get === "function") {
        const o = {}; h.forEach((v, k) => { o[k] = v; }); return jsonText(o);
      }
      return jsonText(h);
    } catch { return String(h); }
  };
  const leakHit = (r) => {
    const body = typeof r.body === "string" ? r.body : jsonText(r.body);
    const text = [body, headersText(r.headers), decodeLoose(r.url)].join("\n");
    return /\)#[0-9a-f]{12}/.test(text) || text.includes("墙钟预算");
  };
  t("出站哨兵自身有效（注入 tag/nonce 必红）", () => {
    const cyc = { x: "x)#0123456789ab" }; cyc.self = cyc;
    const throwing = { toJSON() { throw new Error("boom"); }, y: "x)#0123456789ab" };
    const shared = { v: "x)#0123456789ab" };
    const getter = {};
    Object.defineProperty(getter, "bad", { enumerable: true, get() { throw new Error("getter"); } });
    getter.y = "x)#0123456789ab";
    let deep = "%29%230123456789ab";
    for (let i = 0; i < 5; i++) deep = deep.replace(/%/g, "%25");
    return leakHit({ body: "x)#0123456789ab", headers: {}, url: "/" }) === true
      && leakHit({ body: "", headers: { "x-tag": "p1)#0123456789ab" }, url: "/" }) === true
      && leakHit({ body: "", headers: {}, url: "/?q=%29%230123456789ab" }) === true
      && leakHit({ body: "", headers: {}, url: "/?q=%2529%25230123456789ab" }) === true
      && leakHit({ body: "", headers: {}, url: "/%zz" }) === false
      && leakHit({ body: "", headers: {}, url: "/?q=%29%230123456789ab%zz" }) === true
      && leakHit({ body: "", headers: {}, url: "/?q=%252529%2525230123456789ab" }) === true
      && leakHit({ body: "", headers: {}, url: "/?q=%25252529%252525230123456789ab" }) === true
      && leakHit({ body: "", headers: {}, url: "/?q=" + deep }) === true
      && leakHit({ body: "", headers: {}, url: "/%ED%A0%80" }) === false
      && leakHit({ body: "", headers: {}, url: "/?q=%ED%A0%80%29%230123456789ab" }) === true
      && leakHit({ body: "", headers: {}, url: "/?q=%C0%AF%29%230123456789ab" }) === true
      && leakHit({ body: { nested: "x)#0123456789ab" }, headers: {}, url: "/" }) === true
      && leakHit({ body: cyc, headers: {}, url: "/" }) === true
      && leakHit({ body: { a: shared, b: shared }, headers: {}, url: "/" }) === true
      && leakHit({ body: { n: 1n, y: "x)#0123456789ab" }, headers: {}, url: "/" }) === true
      && leakHit({ body: throwing, headers: {}, url: "/" }) === true
      && leakHit({ body: getter, headers: {}, url: "/" }) === true
      && leakHit({ body: "{\"model\":\"p1\"}", headers: { "content-type": "application/json" }, url: "/v1/chat/completions" }) === false;
  });
  const ctrlBase = `http://127.0.0.1:${tailPort}`;
  // 本地随机 nonce 注册控制样本：只排排除「带本次 nonce」的记录；产品侧伪造同名头无法命中。
  const ctrlNonce = randomUUID().replace(/-/g, "").slice(0, 12);
  const ctrlId = (kind) => `${ctrlNonce}:${kind}`;
  const isCtrl = (r) => String(r.headers["x-control-id"] ?? "").startsWith(`${ctrlNonce}:`);
  await fetch(`${ctrlBase}/?q=%29%230123456789ab`, { headers: { "x-control-id": ctrlId("q") } }).catch(() => {});
  const qCtrl = tailAll.find((r) => r.headers["x-control-id"] === ctrlId("q"));
  await fetch(`${ctrlBase}/plain`, { headers: { "x-control-id": ctrlId("h"), "x-control-tag": "p1)#0123456789ab" } }).catch(() => {});
  const hCtrl = tailAll.find((r) => r.headers["x-control-id"] === ctrlId("h"));
  await fetch(`${ctrlBase}/body`, { method: "POST", headers: { "content-type": "application/json", "x-control-id": ctrlId("b") }, body: "{\"x\":\"p1)#0123456789ab\"}" }).catch(() => {});
  const bCtrl = tailAll.find((r) => r.headers["x-control-id"] === ctrlId("b"));
  await fetch(`${ctrlBase}/forged`, { headers: { "x-control-id": "forged" } }).catch(() => {});
  t("query/header/body 三通道隔离控制均命中",
    () => !!qCtrl && !!hCtrl && !!bCtrl && leakHit(qCtrl) && leakHit(hCtrl) && leakHit(bCtrl));
  t("控制记录只认本地随机 nonce（伪造 x-control-id 不被排除）",
    () => !isCtrl({ headers: { "x-control-id": "forged" } }) && isCtrl({ headers: { "x-control-id": ctrlId("q") } }));
  t("tag/nonce 不随请求出站（排除本地 nonce 控制记录后全路径对称断言）",
    () => tailAll.length > 0 && tailAll.filter((r) => !isCtrl(r)).every((r) => !leakHit(r)));
  tailServer.closeAllConnections?.();
  await new Promise((resolve) => tailServer.close(resolve));

  // 让位公式两插件同源（复制而非共用模块，靠离线比对防漂移）。
  const drYield = (await bundle(path.join(ROOT, "plugin", "dual-review.ts")))._export.yieldDeadlineOf;
  const moaYield = (await bundle(path.join(ROOT, "plugin", "moa.ts")))._export.yieldDeadlineOf;
  t("yieldDeadlineOf：dual-review 与 moa 输出逐点一致（防公式漂移）", () => {
    const cases = [[0, 480_000, 0], [0, 480_000, 1], [0, 480_000, 2], [1_000, 2_000, 1], [1_000, 2_000, 3], [0, 90_000, 5], [5_000, 5_000, 2]];
    return cases.every(([s, d, n]) => drYield(s, d, n) === moaYield(s, d, n));
  });

  // 会话执行模型取法（2026-12-11 终审必修③）：换模取最近消息、空模型/无消息返回空串；
  // 手动工具 sessionModelOf 与 quality-gate 直接调用 latestModelIdOf 必须同源同结果。
  const smMod = await bundle(path.join(ROOT, "lib", "session-model.ts"));
  const latestModelIdOf = smMod.latestModelIdOf;
  const smMsg = (role, id) => ({ info: { role, modelID: id, providerID: "openllamas" } });
  t("latestModelIdOf：倒序取最近 user/assistant 模型（换模取新值，空模型返回空串）", () => {
    return latestModelIdOf({ data: [smMsg("user", "old-model"), smMsg("assistant", "new-model")] }) === "new-model"
      && latestModelIdOf({ data: [smMsg("user", ""), smMsg("assistant", "")] }) === ""
      && latestModelIdOf({ data: [smMsg("user", "openllamas/pinned")] }) === "pinned"
      && latestModelIdOf(null) === "";
  });
  const drSmMod = await bundle(path.join(ROOT, "plugin", "dual-review.ts"));
  const smViaSession = await drSmMod._export.sessionModelOf(
    { client: { session: { messages: async () => ({ data: [smMsg("user", "old-model"), smMsg("assistant", "new-model")] }) } } },
    { sessionID: "ses-test" },
  );
  t("sessionModelOf 与 latestModelIdOf 同源（会话封装不改变取法）", () => smViaSession === "new-model");
  t("normalizeModelPin 拒绝序列化哨兵 null/undefined/none（含空白/大小写/openllamas 前缀）", () =>
    ["null", "NULL", "undefined", "None", " NULL ", "\tundefined\n", "openllamas/null", "openllamas/undefined", " openllamas/None ", "openllamas/openllamas/null", "OpenLlamas/null", "openllamas/OpenLlamas/none"].every((v) => smMod.normalizeModelPin(v) === "")
      && smMod.normalizeModelPin("openllamas/minimax-m4") === "minimax-m4"
      && smMod.normalizeModelPin("openllamas/OpenLlamas/minimax-m4") === "minimax-m4"
      && smMod.normalizeModelPin("minimax-m4") === "minimax-m4");

  // ── single_model 全席钉扎（2026-11-11 单模型质量闭环）：正/反/裁决三席全部只用指定模型，
  //    不套配置 fallback；输出必须标注「同源复核」，杜绝 single 会话混入其他模型。──
  const drPinSeen = [];
  const drPinServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let parsed = {};
      try { parsed = JSON.parse(body); } catch { /* 忽略 */ }
      drPinSeen.push(parsed?.model ?? "");
      const prompt = JSON.stringify(parsed?.messages ?? "");
      const content = prompt.includes("你是审查裁决者") ? "## 裁决\n通过\n\n## 必须修复项\n无"
        : prompt.includes("你是代码/方案审查中的「正向审查者」") ? "正向无遗漏"
          : prompt.includes("反向审查者") ? "反向无错误" : "结论";
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => drPinServer.listen(0, "127.0.0.1", resolve));
  const drPinPort = drPinServer.address().port;
  const tmpCfgDir4 = path.join(tmpData, "cfg-dr-pin");
  fs.mkdirSync(tmpCfgDir4, { recursive: true });
  fs.writeFileSync(path.join(tmpCfgDir4, "kilo.json"), JSON.stringify({
    provider: { openllamas: { options: {
      baseURL: `http://127.0.0.1:${drPinPort}`,
      timeout: 20000,
      chunkTimeout: 5000,
      singleModel: "strict-model",
      dual_review: {
        positive: "p1", negative: "n1", aggregator: "agg-primary",
        positive_fallbacks: ["p-fb"], negative_fallbacks: ["n-fb"], aggregator_fallbacks: ["agg-fallback"],
      },
    } } },
  }));
  process.env.KILO_CONFIG_DIR = tmpCfgDir4;
  const drPinMod = await bundle(path.join(ROOT, "plugin", "dual-review.ts"));
  const drPinOut = await drPinMod._export.runDualReview(
    "单模型钉扎回归 subject：调用方指定 single_model 后，正向、反向与裁决三席必须全部使用该模型，且不得套用配置 fallback（含关键改动摘要与场景描述以满足最小长度）。",
    { single_model: "chosen-model" },
  );
  t("single_model 全席钉扎：三次上游调用全部为 chosen-model（配置 fallback 不生效）",
    () => drPinSeen.length === 3 && drPinSeen.every((m) => m === "chosen-model"));
  const drCfgOut = await drPinMod._export.runDualReview(
    "config fallback pin regression: without single_model override, all three seats must use cfg.singleModel (strict-model) and never fall back to configured positive/negative/aggregator or their fallbacks. This subject is intentionally long enough for the review minimum length guard.",
    null,
  );
  t("single_model 配置兜底：overrides 缺失时三席全部为 cfg.singleModel（strict-model）",
    () => drPinSeen.length === 6 && drPinSeen.slice(3).every((m) => m === "strict-model"));
  t("single_model 配置兜底：输出同源复核模型为 strict-model",
    () => /同源复核：正\/反\/裁决均为 strict-model/.test(drCfgOut) && /## 裁决\n通过/.test(drCfgOut));
  t("single_model 全席钉扎：输出标注同源复核并通过裁决",
    () => /同源复核：正\/反\/裁决均为 chosen-model/.test(drPinOut) && /## 裁决\n通过/.test(drPinOut));
  drPinServer.closeAllConnections?.();
  await new Promise((resolve) => drPinServer.close(resolve));

  // ── 可选 boundary 第三视角席（dr-2026-11-23.1 多模型视角互补）：默认空=零变化（3 次调用）；
  //    启用+1 路并行、失败/超时不短路正反、独立短死线、single 强制关闭、视觉盲席过滤。──
  const bndSeen = [];
  const sseBnd = (res, content) => {
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  };
  const bndServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let parsed = {};
      try { parsed = JSON.parse(body); } catch { /* 忽略 */ }
      const model = parsed?.model ?? "";
      const rawContent = parsed?.messages?.[0]?.content;
      const prompt = typeof rawContent === "string" ? rawContent : JSON.stringify(rawContent ?? "");
      bndSeen.push({ model, prompt });
      if (model === "b-fail") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "NO_ROUTE_CANDIDATE", message: "no active channel" } }));
        return;
      }
      if (model === "b-hang" || model === "b-grace-hang") return; // 挂死：由短死线或宽限外收口
      if (model === "b-grace-late") {
        setTimeout(() => { try { sseBnd(res, "迟到边界结论"); } catch { /* 晚到 */ } }, 1200);
        return;
      }
      if (model === "b-grace-fast") {
        setTimeout(() => { try { sseBnd(res, "宽限内边界结论"); } catch { /* 忽略 */ } }, 200);
        return;
      }
      const content = prompt.includes("你是审查裁决者") ? "## 裁决\n通过\n\n## 必须修复项\n无"
        : prompt.includes("边界视角审查者") ? (model === "b2" ? "边界兜底结论" : "边界未发现实质问题")
          : prompt.includes("正向审查者") ? "正向无遗漏"
            : prompt.includes("反向审查者") ? "反向无错误" : "结论";
      sseBnd(res, content);
    });
  });
  await new Promise((resolve) => bndServer.listen(0, "127.0.0.1", resolve));
  const bndPort = bndServer.address().port;
  const bndCfgDir = path.join(tmpData, "cfg-bnd");
  fs.mkdirSync(bndCfgDir, { recursive: true });
  const bndSubject = "boundary 视角席回归 subject：可选第三席启用/失败/超时/钉扎/视觉各路径的调用数与裁决完整性校验（满足最小长度）。";
  const runBnd = async (dr, overrides = null, models = undefined) => {
    bndSeen.length = 0;
    fs.writeFileSync(path.join(bndCfgDir, "kilo.json"), JSON.stringify({
      provider: { openllamas: { options: {
        baseURL: `http://127.0.0.1:${bndPort}`, timeout: 20000, chunkTimeout: 5000, dual_review: dr,
      }, ...(models ? { models } : {}) } },
    }));
    process.env.KILO_CONFIG_DIR = bndCfgDir;
    const mod = await bundle(path.join(ROOT, "plugin", "dual-review.ts"));
    const start = Date.now();
    const out = await mod._export.runDualReview(bndSubject, overrides);
    return { out, seen: [...bndSeen], elapsed: Date.now() - start, mod };
  };
  const bndBase = { positive: "p1", negative: "n1", aggregator: "agg-x" };

  const bndOff = await runBnd({ ...bndBase });
  t("boundary 缺省关闭：上游调用数=3（与旧版一致），输出无边界席标记",
    () => bndOff.seen.length === 3 && !bndOff.out.includes("边界") &&
      /## 双向审查裁决（p1 正向 × n1 反向 → agg-x 裁决）/.test(bndOff.out));

  const bndExplicitOff = await runBnd({ ...bndBase, boundary: "b-ok", boundary_fallbacks: ["b2"] }, { boundary_model: "" });
  t("boundary per-call 显式空串：关闭配置席且不回退（3 次调用）",
    () => bndExplicitOff.seen.length === 3 && !bndExplicitOff.seen.some((r) => r.model === "b-ok" || r.model === "b2") &&
      !bndExplicitOff.out.includes("× b-ok 边界"));

  const bndOn = await runBnd({ ...bndBase, boundary: "b-ok" });
  t("boundary 启用：4 次调用，裁决席 prompt 收到边界报告（独立围栏）",
    () => bndOn.seen.length === 4 && bndOn.seen.some((r) => r.model === "b-ok") &&
      bndOn.seen.find((r) => r.model === "agg-x")?.prompt.includes("边界视角审查结论") &&
      bndOn.seen.find((r) => r.model === "agg-x")?.prompt.includes("边界未发现实质问题"));
  t("boundary 启用：输出头含边界席与原始结论段，附录前有独立 H2 协议边界",
    () => /× b-ok 边界 → agg-x 裁决/.test(bndOn.out) && bndOn.out.includes("### 边界\n边界未发现实质问题") &&
      /## 原始结论\n\n<details><summary>原始结论<\/summary>/.test(bndOn.out));

  // P1-1（2026-12-29）：boundary_model "default" 哨兵走配置（不关闭、不套精确覆盖语义），"" 仍显式关闭，具体名仍精确指定。
  const bndDefault = await runBnd({ ...bndBase, boundary: "b-ok", boundary_fallbacks: ["b2"] }, { boundary_model: "default" });
  const bndDefaultCase = await runBnd({ ...bndBase, boundary: "b-ok", boundary_fallbacks: ["b2"] }, { boundary_model: " DEFAULT " });
  t("boundary per-call \"default\"（大小写/空白不敏感）与省略等价：走配置 boundary + fallback（4 次调用，非关闭）",
    () => bndDefault.seen.length === 4 && bndDefaultCase.seen.length === 4 &&
      bndDefault.seen.some((r) => r.model === "b-ok") && bndDefaultCase.seen.some((r) => r.model === "b-ok") &&
      /× b-ok 边界 → agg-x 裁决/.test(bndDefault.out) && /× b-ok 边界 → agg-x 裁决/.test(bndDefaultCase.out));
  const bndDefaultPrefixed = await runBnd({ ...bndBase, boundary: "b-ok", boundary_fallbacks: ["b2"] }, { boundary_model: "openllamas/default" });
  const bndNullPrefixed = await runBnd({ ...bndBase, boundary: "b-ok", boundary_fallbacks: ["b2"] }, { boundary_model: "openllamas/null" });
  t("第6轮：boundary_model 带 openllamas/ 前缀的 default/null 哨兵仍视同未覆盖（走配置 boundary，不发请求名 default）",
    () => bndDefaultPrefixed.seen.length === 4 && bndNullPrefixed.seen.length === 4 &&
      bndDefaultPrefixed.seen.some((r) => r.model === "b-ok") && bndNullPrefixed.seen.some((r) => r.model === "b-ok") &&
      !bndDefaultPrefixed.seen.some((r) => r.model === "default") && !bndNullPrefixed.seen.some((r) => r.model === "null" || r.model === ""));
  const bndDefaultFallback = await runBnd({ ...bndBase, boundary: "b-fail", boundary_fallbacks: ["b2"] }, { boundary_model: "default" });
  t("boundary_model \"default\" 保留配置 boundary_fallbacks：b-fail 失败后落 b2 并标降级复核",
    () => bndDefaultFallback.seen.some((r) => r.model === "b2") && /降级复核：.*边界 b-fail→b2/.test(bndDefaultFallback.out));
  const bndSpecificNoFb = await runBnd({ ...bndBase, boundary: "b-ok", boundary_fallbacks: ["b2"] }, { boundary_model: "b-fail" });
  t("boundary per-call 具体模型名仍精确指定：b-fail 失败不套配置 b2/b-ok，边界缺席但裁决照常",
    () => !bndSpecificNoFb.seen.some((r) => r.model === "b2" || r.model === "b-ok") &&
      bndSpecificNoFb.seen.some((r) => r.model === "b-fail") && bndSpecificNoFb.out.includes("边界席缺席：") &&
      /## 裁决\n通过/.test(bndSpecificNoFb.out));

  const bndFail = await runBnd({ ...bndBase, boundary: "b-fail" });
  t("boundary 失败不短路正反：裁决仍落地 + 缺席显式标注（图纸必修③⑤）",
    () => bndFail.seen.length === 4 && /## 裁决\n通过/.test(bndFail.out) &&
      /边界席缺席：/.test(bndFail.out) && !/一路审查失败/.test(bndFail.out));

  const bndFb = await runBnd({ ...bndBase, boundary: "b-fail", boundary_fallbacks: ["b2"] });
  t("boundary fallback：最坏调用数=Σ(1+len(fallbacks))=5 + 降级复核标注（图纸必修④）",
    () => bndFb.seen.length === 5 && /降级复核：.*边界 b-fail→b2/.test(bndFb.out) &&
      /## 裁决\n通过/.test(bndFb.out) && bndFb.out.includes("边界兜底结论"));

  const bndHang = await runBnd({ ...bndBase, boundary: "b-hang", boundary_timeout_ms: 1000 });
  t("boundary 独立短死线：挂死 1s abort，不拖延正反裁决（总耗时 <8s，图纸必修⑤）",
    () => bndHang.elapsed < 8000 && /## 裁决\n通过/.test(bndHang.out) && /边界席缺席：/.test(bndHang.out));

  // B1（2026-12-27 MoA 裁定）：boundary 与正/反并行但脱离 allSettled；正/反落定后最多再等 boundary_grace_ms。
  const bndGraceSlow = await runBnd({ ...bndBase, boundary: "b-grace-hang", boundary_grace_ms: 400, boundary_timeout_ms: 3000 });
  t("boundary 宽限超时：正/反不被 boundary 挂死拖住（宽限 400ms 后即裁决，总耗时 <1800ms）",
    () => bndGraceSlow.elapsed < 1800 && bndGraceSlow.elapsed >= 300 &&
      bndGraceSlow.seen.some((r) => r.model === "b-grace-hang") && /## 裁决\n通过/.test(bndGraceSlow.out));
  t("boundary 宽限后缺席：显式标注缺席原因、标题不含边界席、不注入裁决 prompt、不输出迟到正文",
    () => bndGraceSlow.out.includes("> 边界席缺席：边界在裁决前宽限窗内未返回") &&
      !/× b-grace-hang 边界/.test(bndGraceSlow.out) && !bndGraceSlow.out.includes("### 边界\n") &&
      !bndGraceSlow.seen.find((r) => r.model === "agg-x")?.prompt.includes("边界视角审查结论") &&
      !bndGraceSlow.out.includes("迟到边界结论"));

  const bndGraceLate = await runBnd({ ...bndBase, boundary: "b-grace-late", boundary_grace_ms: 250, boundary_timeout_ms: 5000 });
  t("boundary 迟到宽限窗外：1.2s 才回但 250ms 即裁决，迟到结果不进输出",
    () => bndGraceLate.elapsed < 1000 && /## 裁决\n通过/.test(bndGraceLate.out) &&
      !bndGraceLate.out.includes("迟到边界结论") && /边界席缺席：边界在裁决前宽限窗内未返回/.test(bndGraceLate.out) &&
      !/× b-grace-late 边界/.test(bndGraceLate.out));

  const bndGraceFast = await runBnd({ ...bndBase, boundary: "b-grace-fast", boundary_grace_ms: 3000, boundary_timeout_ms: 5000 });
  t("boundary 宽限内返回：照常进入裁决与输出（标题含边界、裁决收到报告、无缺席注记）",
    () => /× b-grace-fast 边界 → agg-x 裁决/.test(bndGraceFast.out) &&
      bndGraceFast.out.includes("### 边界\n宽限内边界结论") &&
      bndGraceFast.seen.find((r) => r.model === "agg-x")?.prompt.includes("宽限内边界结论") &&
      !bndGraceFast.out.includes("边界席缺席："));

  const bndPin = await runBnd({ ...bndBase, boundary: "b-ok" }, { single_model: "pin-m" });
  t("single 钉扎强制关闭 boundary：3 次调用全为 pin-m + 显式标注（可观测）",
    () => bndPin.seen.length === 3 && bndPin.seen.every((r) => r.model === "pin-m") &&
      /边界席未在 single 模式启用/.test(bndPin.out) && /同源复核：正\/反\/裁决均为 pin-m/.test(bndPin.out));

  const bndVision = await runBnd({ ...bndBase, boundary: "b-ok" },
    { images: ["data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="] },
    { "b-ok": { attachment: false, modalities: { input: ["text"], output: ["text"] } } });
  t("boundary 视觉盲席过滤：text-only 边界席跳过（不发图），正反裁决照常",
    () => bndVision.seen.length === 3 && !bndVision.seen.some((r) => r.model === "b-ok") &&
      /视觉路由：边界 b-ok: 注册表为纯文本，带图审查跳过/.test(bndVision.out) && /## 裁决\n通过/.test(bndVision.out));

  // 指纹与 prompt 协议（纯函数，无需上游）
  const fpOff = await bndOff.mod._export.reviewerFingerprint({ options: { dual_review: { ...bndBase } } }, "");
  const fpOn = await bndOff.mod._export.reviewerFingerprint({ options: { dual_review: { ...bndBase, boundary: "b1", boundary_fallbacks: ["b2"], boundary_effort: "high", boundary_timeout_ms: 60000 } } }, "");
  t("指纹：boundary 空 → 无 b 段（向后兼容，存量缓存键格式不变）", () => !fpOff.includes("|b="));
  t("指纹：boundary 配置 → b/bf/be/bt/bg 段齐全且与关闭态不同（bg 缺省=15000）",
    () => fpOn.includes("|b=b1") && fpOn.includes("|bf=b2") && fpOn.includes("|be=high") && fpOn.includes("|bt=60000") && fpOn.includes("|bg=15000") && fpOn !== fpOff);
  const fpG0 = await bndOff.mod._export.reviewerFingerprint({ options: { dual_review: { ...bndBase, boundary: "b1", boundary_grace_ms: 0 } } }, "");
  const fpBad = await bndOff.mod._export.reviewerFingerprint({ options: { dual_review: { ...bndBase, boundary: "b1", boundary_grace_ms: 99999 } } }, "");
  t("指纹：boundary_grace_ms 变更改变指纹；非 0..60000 值回退 15000", () =>
    fpG0.includes("|bg=0") && fpG0 !== fpOn && fpBad.includes("|bg=15000") &&
    bndOff.mod._export.boundaryGraceMsOf({ boundary_grace_ms: 500 }) === 500 &&
    bndOff.mod._export.boundaryGraceMsOf({ boundary_grace_ms: -1 }) === 15000 &&
    bndOff.mod._export.boundaryGraceMsOf({ boundary_grace_ms: 0 }) === 0);
  // 第 8 轮审查必修：Number(null)/Number("")/Number(false) 均为 0，会把「未设置/非法」误判成「显式 0」使边界席零宽限缺席。
  const fpNull = await bndOff.mod._export.reviewerFingerprint({ options: { dual_review: { ...bndBase, boundary: "b1", boundary_grace_ms: null } } }, "");
  t("boundaryGraceMsOf：null/空串/boolean 回退 15000，仅显式 0/'0' 为 0，且指纹 bg 段同源", () =>
    bndOff.mod._export.boundaryGraceMsOf({ boundary_grace_ms: null }) === 15000 &&
    bndOff.mod._export.boundaryGraceMsOf({ boundary_grace_ms: "" }) === 15000 &&
    bndOff.mod._export.boundaryGraceMsOf({ boundary_grace_ms: false }) === 15000 &&
    bndOff.mod._export.boundaryGraceMsOf({ boundary_grace_ms: true }) === 15000 &&
    bndOff.mod._export.boundaryGraceMsOf({ boundary_grace_ms: "0" }) === 0 &&
    bndOff.mod._export.boundaryGraceMsOf({ boundary_grace_ms: " " }) === 15000 &&
    bndOff.mod._export.boundaryGraceMsOf({ boundary_grace_ms: " 0 " }) === 0 &&
    bndOff.mod._export.boundaryGraceMsOf({ boundary_grace_ms: "500" }) === 500 &&
    bndOff.mod._export.boundaryGraceMsOf({ boundary_grace_ms: "0x10" }) === 15000 &&
    bndOff.mod._export.boundaryGraceMsOf({ boundary_grace_ms: "1e3" }) === 15000 &&
    bndOff.mod._export.boundaryGraceMsOf({ boundary_grace_ms: "-0" }) === 15000 &&
    bndOff.mod._export.boundaryGraceMsOf({ boundary_grace_ms: [] }) === 15000 &&
    bndOff.mod._export.boundaryGraceMsOf({ boundary_grace_ms: [0] }) === 15000 &&
    bndOff.mod._export.boundaryGraceMsOf({ boundary_grace_ms: {} }) === 15000 &&
    bndOff.mod._export.boundaryGraceMsOf({ boundary_grace_ms: NaN }) === 15000 &&
    bndOff.mod._export.boundaryGraceMsOf({}) === 15000 &&
    fpNull.includes("|bg=15000"));
  const fpMm = await bndOff.mod._export.reviewerFingerprint({ options: { dual_review: { ...bndBase } } }, "", "kimi-main");
  const fpSm = await bndOff.mod._export.reviewerFingerprint({ options: { dual_review: { ...bndBase } } }, "pin-x", "kimi-main");
  const fpNoMm = await bndOff.mod._export.reviewerFingerprint({ options: { dual_review: { ...bndBase } } }, "", "");
  t("指纹：mm 段仅在非 pin 且 main_model 非空时追加（pin 优先 sm 段）", () =>
    fpMm.includes("|mm=kimi-main") && !fpMm.includes("|sm=") &&
    fpSm.includes("|sm=pin-x") && !fpSm.includes("|mm=") && !fpNoMm.includes("|mm=") && fpMm !== fpNoMm);
  t("avoidMainModel：移尾不删除，保持其余顺序；pin、空 main 或单候选不动", () => {
    const av = bndOff.mod._export.avoidMainModel;
    return JSON.stringify(av(["m1", "m2", "m1"], "m1", null)) === JSON.stringify(["m2", "m1", "m1"]) &&
      JSON.stringify(av(["m1", "m2", "m3"], "m2", "")) === JSON.stringify(["m1", "m3", "m2"]) &&
      JSON.stringify(av(["m1", "m2"], "m1", "m1")) === JSON.stringify(["m1", "m2"]) &&
      JSON.stringify(av(["m1", "m2"], "", null)) === JSON.stringify(["m1", "m2"]) &&
      JSON.stringify(av(["m1"], "m1", null)) === JSON.stringify(["m1"]);
  });
  // ── P1-1（2026-12-29）：正/反非单模型作者自审治理 + "default"/"" 哨兵 + 工具参数描述契约 ──
  const srCfg = { positive: "p1", positive_fallbacks: ["p-fb"], negative: "n1", negative_fallbacks: ["n-fb"], aggregator: "agg-x" };
  const seatModels = (seen, marker) => [...new Set(seen.filter((r) => r.prompt.includes(marker)).map((r) => r.model))];
  const srPos = await runBnd({ ...srCfg }, { main_model: "minimax-m4", positive_model: "minimax-m4" });
  t("P1-1 正席自审避让：main_model=positive_model=minimax-m4（非 pin）→ 首选请求模型=p-fb ≠ minimax-m4，不标自审/降级",
    () => JSON.stringify(seatModels(srPos.seen, "正向审查者")) === JSON.stringify(["p-fb"]) &&
      !srPos.seen.some((r) => r.model === "minimax-m4") &&
      /## 双向审查裁决（p-fb 正向 × n1 反向 → agg-x 裁决）/.test(srPos.out) &&
      !srPos.out.includes("作者自审") && !srPos.out.includes("降级复核") && /## 裁决\n通过/.test(srPos.out));
  const srNeg = await runBnd({ ...srCfg }, { main_model: "n1", negative_model: "n1" });
  t("P1-1 反席自审避让：main_model=negative_model=n1（非 pin）→ 反席首选 n-fb（来自 negative_fallbacks），n1 零请求",
    () => JSON.stringify(seatModels(srNeg.seen, "反向审查者")) === JSON.stringify(["n-fb"]) &&
      !srNeg.seen.some((r) => r.model === "n1") &&
      /## 双向审查裁决（p1 正向 × n-fb 反向 → agg-x 裁决）/.test(srNeg.out) &&
      !srNeg.out.includes("作者自审") && !srNeg.out.includes("降级复核") && /## 裁决\n通过/.test(srNeg.out));
  const srOther = await runBnd({ ...srCfg }, { main_model: "p1", positive_model: "p-fb", negative_model: "n-only" });
  t("P1-1 显式非主模覆盖仍精确：positive_model=p-fb≠main 不用 p1、negative_model=n-only 不套 n-fb fallback",
    () => JSON.stringify(seatModels(srOther.seen, "正向审查者")) === JSON.stringify(["p-fb"]) &&
      JSON.stringify(seatModels(srOther.seen, "反向审查者")) === JSON.stringify(["n-only"]) &&
      !srOther.seen.some((r) => r.model === "p1" || r.model === "n1") &&
      /## 双向审查裁决（p-fb 正向 × n-only 反向 → agg-x 裁决）/.test(srOther.out));
  const srSentinel = await runBnd({ ...srCfg }, { positive_model: "default", negative_model: " DEFAULT ", aggregator: "" });
  t("P1-1 positive_model/negative_model/aggregator 的 \"default\"/\"\" 哨兵视同未覆盖：走配置模型且不请求 \"default\"",
    () => /## 双向审查裁决（p1 正向 × n1 反向 → agg-x 裁决）/.test(srSentinel.out) &&
      !srSentinel.seen.some((r) => /default/i.test(r.model)) && /## 裁决\n通过/.test(srSentinel.out));
  const srDefaultAvoid = await runBnd({ ...srCfg }, { positive_model: "default", main_model: "p1" });
  t("P1-1 positive_model \"default\" + main_model=p1：视同未覆盖并触发 B2 主模型避让 → 正席首选 p-fb",
    () => JSON.stringify(seatModels(srDefaultAvoid.seen, "正向审查者")) === JSON.stringify(["p-fb"]) &&
      /## 双向审查裁决（p-fb 正向 × n1 反向 → agg-x 裁决）/.test(srDefaultAvoid.out));
  const srPinUnchanged = await runBnd({ ...srCfg }, { main_model: "p1", positive_model: "p1", single_model: "n1" });
  t("P1-1 single pin 优先级不变：pin=n1 时全席钉扎 n1 且不避让、不套 fallback",
    () => srPinUnchanged.seen.length === 3 && srPinUnchanged.seen.every((r) => r.model === "n1") &&
      /同源复核：正\/反\/裁决均为 n1/.test(srPinUnchanged.out));
  {
    const drFactory = bndOff.mod.DualReview ?? bndOff.mod.default;
    const drArgs = (await drFactory({})).tool.dual_review.args;
    const moaModArgs = await bundle(path.join(ROOT, "plugin", "moa.ts"));
    const moaFactory = moaModArgs.Moa ?? moaModArgs.default;
    const moaArgs = (await moaFactory({})).tool.moa.args;
    t("P1-1 工具参数描述明确路由后果（dual_review 四席 + moa references/aggregator）",
      () => /default/.test(drArgs.positive_model.description) && /主模型避让/.test(drArgs.positive_model.description) &&
        drArgs.positive_model.description.includes("不套 fallback") &&
        /default/.test(drArgs.negative_model.description) && /主模型避让/.test(drArgs.negative_model.description) &&
        drArgs.negative_model.description.includes("不套 fallback") &&
        drArgs.aggregator.description.includes("default") && drArgs.aggregator.description.includes("裁决席不做主模型避让") &&
        drArgs.boundary_model.description.includes("default") && drArgs.boundary_model.description.includes('传 "" 会显式关闭边界席') &&
        drArgs.boundary_model.description.includes("不套 fallback") &&
        moaArgs.references.description.includes("[]") && moaArgs.references.description.includes("reference_fallbacks") &&
        moaArgs.aggregator.description.includes("default") && moaArgs.aggregator.description.includes("aggregator_fallbacks") &&
        (() => {
          const ins = fs.readFileSync(path.join(ROOT, "INSTRUCTIONS.md"), "utf8");
          return ins.includes('`boundary_model` 传 `"default"`') || (ins.includes('"default"') && ins.includes("不要画蛇添足填当前主模型名") && ins.includes("裁决视角非异源"));
        })());
  }

  const { POSITIVE_PROMPT, NEGATIVE_PROMPT, AGGREGATE_PROMPT, BOUNDARY_PROMPT } = bndOff.mod._export;
  const tagX = { s: "s1", p: "p1", n: "n1", b: "b1" };
  t("POSITIVE 含覆盖对照 + 不可判定保底（图纸必修②：不得静默漏项）", () => {
    const p = POSITIVE_PROMPT("素材", "t");
    return p.includes("覆盖对照") && p.includes("不可判定") && p.includes("不得静默漏项");
  });
  t("NEGATIVE 证据锚定 + 素材截断标不可判定", () => NEGATIVE_PROMPT("素材", "t").includes("不可判定（素材截断）"));
  t("AGGREGATE 段序固定：裁决/必须修复项 前两位，对质与覆盖在建议改进项之后（图纸必修⑥）", () => {
    const p = AGGREGATE_PROMPT("素材", "正", "反", tagX);
    const i = (h) => p.indexOf(h);
    return i("## 裁决") >= 0 && i("## 裁决") < i("## 必须修复项") &&
      i("## 必须修复项") < i("## 建议改进项") && i("## 建议改进项") < i("## 对质与覆盖") &&
      i("## 对质与覆盖") < i("## 依据");
  });
  t("AGGREGATE 必须修复项证据锚定 + 覆盖缺席按不可判定", () => {
    const p = AGGREGATE_PROMPT("素材", "正", "反", tagX);
    return p.includes("无证据支撑的指控剔除") && p.includes("不得因缺席而推定覆盖");
  });
  t("AGGREGATE boundary 报告独立围栏注入（null → 无边界段）", () => {
    const off = AGGREGATE_PROMPT("素材", "正", "反", tagX);
    const on = AGGREGATE_PROMPT("素材", "正", "反", tagX, "边界报告文本");
    return !off.includes("边界视角审查结论") && on.includes("边界视角审查结论") &&
      on.includes("<b1>") && on.includes("边界报告文本");
  });
  t("BOUNDARY lens 覆盖边界/安全/回归三域且篇幅收紧至 ≤600 字要点清单", () => {
    const p = BOUNDARY_PROMPT("素材", "t");
    return p.includes("边界条件") && p.includes("安全") && p.includes("回归") &&
      p.includes("总长 ≤600 字要点清单") && p.includes("必须修法与证据锚点优先") &&
      POSITIVE_PROMPT("素材", "t").includes("总长 ≤1200 字") && NEGATIVE_PROMPT("素材", "t").includes("总长 ≤800 字");
  });
  // ── 判定硬条款收敛（dr-2026-12-22.1）／解析口径变更（dr-2026-12-22.2..6）／审查口径统一（dr-2026-12-23.1）／原始结论 H2 边界（dr-2026-12-24.1）／B1 边界宽限 + B2 主模型避让（dr-2026-12-27.1）／P1-1 参数哨兵 + 自审避让扩展 + 边界篇幅（dr-2026-12-29.1）──
  t("审查器版本递增到 dr-2026-12-29.1（P1-1 参数契约与作者自审避让口径/prompt 变更，旧缓存失效）",
    () => bndOff.mod._export.REVIEWER_VERSION === "dr-2026-12-29.1" &&
      fpOff.startsWith("v=dr-2026-12-29.1|"));
  t("各席一致硬条款：仅三类必修 / 证据形式·措辞·报告结构·偏好·非必需测试只建议 / 已关闭项须新证据重开 / 不可判定不计覆盖不单独必修 / 无法裁决不写通过 / 裁决段仅裁决席输出", () => {
    const agg = AGGREGATE_PROMPT("素材", "正", "反", tagX);
    const all = [POSITIVE_PROMPT("素材", "t"), NEGATIVE_PROMPT("素材", "t"), agg, BOUNDARY_PROMPT("素材", "t")];
    return all.every((p) =>
      p.includes("【判定硬条款（各席一致，必须遵守）】") &&
      p.includes("仅以下三类可列为「必须修复项」") &&
      p.includes("纯证据形式、措辞、报告结构、个人偏好、非必需测试只作「建议改进项」") &&
      p.includes("已关闭项只有出现新代码、新运行结果或证明上次关闭错误的具体反证才可重开") &&
      p.includes("「不可判定」不视为已覆盖，也不单独构成必修项") &&
      p.includes("无法裁决") && p.includes("inconclusive") && p.includes("不得写「通过」") &&
      p.includes("仅裁决席按协议输出「裁决」「必须修复项」段") &&
      !p.includes("「裁决」段只输出"));
  });
  t("AGGREGATE 依据段要求报告不可判定条目数（逐项计数，无则写 0）", () => {
    const p = AGGREGATE_PROMPT("素材", "正", "反", tagX);
    return p.includes("不可判定") && p.includes("条目数") && p.includes("逐项计数") && p.includes("无则写 0");
  });
  t("AGGREGATE 覆盖裁决：证据锚定 + 盲区/截断无法核实者维持不可判定且不得升级必须修复", () => {
    const p = AGGREGATE_PROMPT("素材", "正", "反", tagX);
    return p.includes("覆盖裁决") && p.includes("证据锚定") &&
      p.includes("维持「不可判定」") && p.includes("不得升级为必须修复项") &&
      p.includes("每条必须修复项须注明代码/素材证据位置");
  });
  t("POSITIVE 覆盖对照：缺失须可见证据，截断/盲区不可核实标不可判定不得判缺失", () => {
    const p = POSITIVE_PROMPT("素材", "t");
    return p.includes("可见证据依据") && p.includes("不得据不可见内容判缺失") &&
      p.includes("覆盖对照") && p.includes("不得静默漏项");
  });

  const sessionCalls = [];
  const hangingSession = {
    client: { session: {
      messages: async () => { sessionCalls.push("messages"); return await new Promise(() => {}); },
      get: async () => { sessionCalls.push("get"); return await new Promise(() => {}); },
    } },
  };
  const sessionTimeoutStart = Date.now();
  const hangingPin = await bndOff.mod._export.resolveSingleContextPin(
    hangingSession,
    { sessionID: "hanging-session", agent: "single" },
    20,
  );
  t("single 会话本地 messages/get 均有超时：两级挂死也能快速收口",
    () => hangingPin === "" && sessionCalls.join(",") === "messages,get" && Date.now() - sessionTimeoutStart < 1000);
  bndServer.closeAllConnections?.();
  await new Promise((resolve) => bndServer.close(resolve));

  // ── 聚合硬预留（2026-11-23）：扇出烧完全部预算后，主聚合席仍拿到独立的
  //    aggregator_reserve_ms（不依赖 90s 保底）。KILO_AGG_FLOOR_MS=500 + timeout=2000 +
  //    reserve=1500 秒级复现：moa 参考席挂死到 2.0s、dual 反向拖到 1.8s（单路失败会短路，
  //    不能永久挂死），聚合 1.0s 后返回；旧 500ms floor 会在 2.5s/2.3s abort，输出无结论。──
  process.env.KILO_AGG_FLOOR_MS = "500"; // 必须在 bundle 新 moa 模块前设置
  const moaReserveTimers = new Set();
  const moaReserveServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let model = "";
      try { model = JSON.parse(body)?.model ?? ""; } catch { /* 忽略 */ }
      if (model === "ref-b") return; // 挂死：由扇出墙钟 abort 收口
      if (model === "agg-reserve") {
        const timer = setTimeout(() => {
          moaReserveTimers.delete(timer);
          if (res.destroyed || res.writableEnded) return;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "聚合结论" } }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        }, 1000);
        moaReserveTimers.add(timer);
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "参考观点" } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => moaReserveServer.listen(0, "127.0.0.1", resolve));
  const moaReservePort = moaReserveServer.address().port;
  const tmpCfgDir5 = path.join(tmpData, "cfg-moa-reserve");
  fs.mkdirSync(tmpCfgDir5, { recursive: true });
  fs.writeFileSync(path.join(tmpCfgDir5, "kilo.json"), JSON.stringify({
    provider: { openllamas: { options: {
      baseURL: `http://127.0.0.1:${moaReservePort}`,
      timeout: 2000,
      chunkTimeout: 5000,
      moa: {
        references: ["ref-a", "ref-b"],
        aggregator: "agg-reserve",
        aggregator_reserve_ms: 1500,
      },
    } } },
  }));
  process.env.KILO_CONFIG_DIR = tmpCfgDir5;
  const moaReserveMod = await bundle(path.join(ROOT, "plugin", "moa.ts"));
  const moaReserveTool = (await moaReserveMod.Moa({}))?.tool?.moa;
  const moaReserveStart = Date.now();
  const moaReserveOut = await moaReserveTool.execute({ task: "聚合硬预留回归：参考席挂死，聚合席应在独立预留窗口内完成" });
  const moaReserveElapsed = Date.now() - moaReserveStart;
  t("moa 聚合硬预留：扇出耗尽后聚合仍获 1500ms（旧 500ms floor 会在 2.5s abort）",
    () => /## MoA 结论/.test(moaReserveOut) && /聚合结论/.test(moaReserveOut) && moaReserveElapsed < 4500);

  // 反向对照：同一时序下 reserve=500 必须在聚合 1.0s 返回前 abort——证明配置值确实被读取
  //（若误读根 options，default 120s 会 clamp 到 total 2000ms，此对照会假绿），同时复现旧 floor 行为。
  const tmpCfgDir5b = path.join(tmpData, "cfg-moa-reserve-low");
  fs.mkdirSync(tmpCfgDir5b, { recursive: true });
  fs.writeFileSync(path.join(tmpCfgDir5b, "kilo.json"), JSON.stringify({
    provider: { openllamas: { options: {
      baseURL: `http://127.0.0.1:${moaReservePort}`,
      timeout: 2000,
      chunkTimeout: 5000,
      moa: {
        references: ["ref-a", "ref-b"],
        aggregator: "agg-reserve",
        aggregator_reserve_ms: 500,
      },
    } } },
  }));
  process.env.KILO_CONFIG_DIR = tmpCfgDir5b;
  const moaLowMod = await bundle(path.join(ROOT, "plugin", "moa.ts"));
  const moaLowTool = (await moaLowMod.Moa({}))?.tool?.moa;
  const moaLowStart = Date.now();
  const moaLowOut = await moaLowTool.execute({ task: "聚合硬预留反向对照：reserve=500ms 时聚合必须超时" });
  const moaLowElapsed = Date.now() - moaLowStart;
  t("moa 500ms 预留反向对照：聚合返回前被 abort，无「## MoA 结论」",
    () => !/## MoA 结论/.test(moaLowOut) && /聚合失败/.test(moaLowOut) && moaLowElapsed < 4500);
  for (const tmr of moaReserveTimers) clearTimeout(tmr);
  moaReserveTimers.clear();
  moaReserveServer.closeAllConnections?.();
  await new Promise((resolve) => moaReserveServer.close(resolve));

  // dual_review 同口径：正向秒回、反向耗到扇出墙钟（1.8s/2s）后返回，裁决席 1.0s 后返回。
  // 注：dual_review 单路失败会短路（不做单路裁决），负向不能永久挂死——须在扇出墙钟内返回，
  // 审查才会进入裁决阶段；旧 500ms floor 会在 ~2.3s abort（聚合 1.0s 返回前）。
  const drReserveTimers = new Set();
  const drReserveServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let model = "";
      try { model = JSON.parse(body)?.model ?? ""; } catch { /* 忽略 */ }
      if (model === "n1") {
        const timer = setTimeout(() => {
          drReserveTimers.delete(timer);
          if (res.destroyed || res.writableEnded) return;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "反向无错误" } }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        }, 1800);
        drReserveTimers.add(timer);
        return;
      }
      if (model === "agg-reserve") {
        const timer = setTimeout(() => {
          drReserveTimers.delete(timer);
          if (res.destroyed || res.writableEnded) return;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "## 裁决\n通过\n\n## 必须修复项\n无" } }] })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        }, 1000);
        drReserveTimers.add(timer);
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: model === "p1" ? "正向无遗漏" : "反向无错误" } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => drReserveServer.listen(0, "127.0.0.1", resolve));
  const drReservePort = drReserveServer.address().port;
  const tmpCfgDir6 = path.join(tmpData, "cfg-dr-reserve");
  fs.mkdirSync(tmpCfgDir6, { recursive: true });
  fs.writeFileSync(path.join(tmpCfgDir6, "kilo.json"), JSON.stringify({
    provider: { openllamas: { options: {
      baseURL: `http://127.0.0.1:${drReservePort}`,
      timeout: 2000,
      chunkTimeout: 5000,
      dual_review: {
        positive: "p1",
        negative: "n1",
        aggregator: "agg-reserve",
        aggregator_reserve_ms: 1500,
      },
    } } },
  }));
  process.env.KILO_CONFIG_DIR = tmpCfgDir6;
  const drReserveMod = await bundle(path.join(ROOT, "plugin", "dual-review.ts"));
  const drReserveStart = Date.now();
  const drReserveOut = await drReserveMod._export.runDualReview(
    "聚合硬预留回归 subject：正向秒回、反向拖到扇出墙钟附近，扇出耗尽后裁决席必须获得独立预留窗口并在其中产出结论（含关键改动摘要与场景描述以满足最小长度）。",
  );
  const drReserveElapsed = Date.now() - drReserveStart;
  t("dual_review 聚合硬预留：扇出近耗尽后裁决仍获 1500ms（旧 500ms floor 提前 abort）",
    () => /## 双向审查裁决/.test(drReserveOut) && /## 裁决\n通过/.test(drReserveOut) && drReserveElapsed < 4500);

  // 反向对照：reserve=500 → 裁决 1.0s 返回前被 abort（旧 500ms floor 复现；同时证明配置值被读取）。
  const tmpCfgDir6b = path.join(tmpData, "cfg-dr-reserve-low");
  fs.mkdirSync(tmpCfgDir6b, { recursive: true });
  fs.writeFileSync(path.join(tmpCfgDir6b, "kilo.json"), JSON.stringify({
    provider: { openllamas: { options: {
      baseURL: `http://127.0.0.1:${drReservePort}`,
      timeout: 2000,
      chunkTimeout: 5000,
      dual_review: {
        positive: "p1",
        negative: "n1",
        aggregator: "agg-reserve",
        aggregator_reserve_ms: 500,
      },
    } } },
  }));
  process.env.KILO_CONFIG_DIR = tmpCfgDir6b;
  const drLowMod = await bundle(path.join(ROOT, "plugin", "dual-review.ts"));
  const drLowStart = Date.now();
  const drLowOut = await drLowMod._export.runDualReview(
    "聚合硬预留反向对照 subject：reserve=500ms 时裁决席必须在返回前被墙钟中止（含关键改动摘要与场景描述以满足最小长度）。",
  );
  const drLowElapsed = Date.now() - drLowStart;
  t("dual_review 500ms 预留反向对照：裁决返回前被 abort，无「## 双向审查裁决」",
    () => !/## 双向审查裁决/.test(drLowOut) && /裁决失败/.test(drLowOut) && drLowElapsed < 4500);
  for (const tmr of drReserveTimers) clearTimeout(tmr);
  drReserveTimers.clear();
  drReserveServer.closeAllConnections?.();
  await new Promise((resolve) => drReserveServer.close(resolve));

  // ── 手动 dual_review 进程内预算（dr-2026-12-21.1）──
  {
    const B = drMod._export;
    const W = 30 * 60_000;
    t("手动预算常量：窗口30min/全局60次/每会话6次/同对象2次/来源",
      () => B.MANUAL_BUDGET_WINDOW_MS === W && B.MANUAL_BUDGET_MAX_GLOBAL_CALLS === 60 &&
        B.MANUAL_BUDGET_MAX_CALLS === 6 && B.MANUAL_BUDGET_MAX_PER_SUBJECT === 2 &&
        B.MANUAL_BUDGET_SOURCE === "dual-review.manual-budget");
    t("manualBudgetRetryMs：1000ms 下限/30min 上限；NaN/非正/缺省 → 30min",
      () => B.manualBudgetRetryMs(1) === 1000 && B.manualBudgetRetryMs(999.2) === 1000 &&
        B.manualBudgetRetryMs(1001) === 1001 && B.manualBudgetRetryMs(W + 5000) === W &&
        B.manualBudgetRetryMs(0) === W && B.manualBudgetRetryMs(-5) === W &&
        B.manualBudgetRetryMs(NaN) === W && B.manualBudgetRetryMs(undefined) === W);
    t("预算指纹：Unicode 空白折叠 + trim 后一致",
      () => B.manualBudgetFingerprint("a\n\n b\t\u3000c", []) === B.manualBudgetFingerprint("  a b c  ", []));
    t("预算指纹：同文本不同图片 / 图片顺序不同 → 不同指纹",
      () => B.manualBudgetFingerprint("x", ["data:image/png;base64,A"]) !== B.manualBudgetFingerprint("x", ["data:image/png;base64,B"]) &&
        B.manualBudgetFingerprint("x", ["A", "B"]) !== B.manualBudgetFingerprint("x", ["B", "A"]));
    t("预算指纹：按可见 24K 截断正文判对象（超 24K 尾部/长度差异不另造对象，截断正文内差异仍区分）",
      () => {
        const head = "x".repeat(24000);
        return B.manualBudgetFingerprint(head + "A" + "z".repeat(5000)) === B.manualBudgetFingerprint(head + "B" + "y".repeat(7000)) &&
          B.manualBudgetFingerprint(head + "A") === B.manualBudgetFingerprint(head + "B") &&
          B.manualBudgetFingerprint(head.slice(0, 23999) + "A" + "z".repeat(5000)) !== B.manualBudgetFingerprint(head.slice(0, 23999) + "B" + "y".repeat(5000)) &&
          B.manualBudgetFingerprint("x".repeat(23999) + "😀tailA") === B.manualBudgetFingerprint("x".repeat(23999) + "😀tailB");
      });
    t("预算指纹：归一化后可见正文全文哈希（正文中段差异改变指纹，空白/零宽不同仍同对象；硬上限在位）",
      () => {
        const midA = "y".repeat(12000) + "A" + "y".repeat(12000);
        const midB = "y".repeat(12000) + "B" + "y".repeat(12000);
        return B.MANUAL_BUDGET_SUBJECT_MAX_CHARS === 1000000 &&
          B.manualBudgetFingerprint(midA) !== B.manualBudgetFingerprint(midB) &&
          B.manualBudgetFingerprint("y".repeat(70000) + "A") === B.manualBudgetFingerprint("y".repeat(70000)) &&
          B.manualBudgetFingerprint("y".repeat(70000)) === B.manualBudgetFingerprint("y".repeat(30000)) &&
          B.manualBudgetFingerprint("y".repeat(70000) + " A") === B.manualBudgetFingerprint("y".repeat(70000) + "  \n\tA") &&
          B.manualBudgetFingerprint("abc") === B.manualBudgetFingerprint("a\u200Bbc") &&
          B.manualBudgetFingerprint("abc") === B.manualBudgetFingerprint("a\u00ADbc") &&
          B.manualBudgetFingerprint("abc") === B.manualBudgetFingerprint("a\u2060bc");
      });
    t("预算指纹与实际席位可见文本同源：先取原始 24K 再归一（换行膨胀不串桶、截点外差异不改指纹）",
      () => {
        // 反例：仅归一后截 24K 会让下面两者指纹相同，但 reviewSubjectForPrompt 实际送入席位的文本不同
        const inflateA = "a".repeat(10000) + "\n".repeat(20000) + "B".repeat(10000);
        const inflateB = "a".repeat(10000) + " " + "B".repeat(10000);
        if (reviewSubjectForPrompt(inflateA) === reviewSubjectForPrompt(inflateB)) return false;
        if (B.manualBudgetFingerprint(inflateA) === B.manualBudgetFingerprint(inflateB)) return false;
        // 原始前 24K 相同（含窗口内换行/空格数量差异在归一后等价），24K 之后任意换尾仍同对象
        const base = "q".repeat(23980) + "\n".repeat(20);
        const same1 = "q".repeat(23980) + "\n".repeat(40) + "TAIL-甲";
        const same2 = base + "TAIL-乙-不同长度";
        const headOfSame = "q".repeat(23980);
        if (!reviewSubjectForPrompt(same1).startsWith(headOfSame) || !reviewSubjectForPrompt(same2).startsWith(headOfSame)) return false;
        if (B.manualBudgetFingerprint(same1) !== B.manualBudgetFingerprint(same2)) return false;
        // 原始 24K 窗口内可见正文不同（即便归一后接近）必须区分
        const diffWin = "q".repeat(23980) + " " + "TAIL_TWO_WORDS";
        return B.manualBudgetFingerprint(same2) !== B.manualBudgetFingerprint(diffWin);
      });
    t("不同席位可见正文不共享同对象≤2预算：inflateA 用满2次后 inflateB 仍可用满2次",
      () => {
        B.resetManualBudgetLedger();
        const a = "m".repeat(10000) + "\n".repeat(20000) + "N".repeat(10000);
        const b = "m".repeat(10000) + " " + "N".repeat(10000);
        const rs = [0, 1, 2, 3].map((i) => B.manualBudgetReserve("sVisBudget", i < 2 ? a : b, [], 9000 + i));
        B.resetManualBudgetLedger();
        return rs.every((r) => r.ok === true);
      });
    t("预算会话键：非字符串 sessionID 不并桶，直接 budget_unavailable 且不计次",
      () => {
        B.resetManualBudgetLedger();
        const obj = B.manualBudgetReserve({ id: 1 }, "非字符串会话键对象：", [], 7000);
        const num = B.manualBudgetReserve(123, "非字符串会话键对象：", [], 7001);
        const ok = B.manualBudgetReserve("sKey", "非字符串会话键对象：", [], 7002);
        B.resetManualBudgetLedger();
        return obj.status === "budget_unavailable" && obj.scope === "invalid-session" &&
          num.status === "budget_unavailable" && num.scope === "invalid-session" && ok.ok === true;
      });
    t("manualBudgetReserve 原始长度超硬上限：归一化前拒绝 budget_unavailable/subject-too-large 且不计次",
      () => {
        B.resetManualBudgetLedger();
        const tooBig = B.manualBudgetReserve("sBig", "x".repeat(1000001), [], 8000);
        const ok = B.manualBudgetReserve("sBig", "正常对象：" + "x".repeat(80), [], 8001);
        B.resetManualBudgetLedger();
        return tooBig.status === "budget_unavailable" && tooBig.scope === "subject-too-large" &&
          ok.ok === true;
      });

    B.resetManualBudgetLedger();
    const subjA = "手动预算对象 A：" + "x".repeat(80);
    const r1 = B.manualBudgetReserve("s1", subjA, [], 1000);
    const r2 = B.manualBudgetReserve("s1", "  " + subjA.replace("对象 A", "对象\n\nA") + "  ", [], 1001);
    const r3 = B.manualBudgetReserve("s1", subjA, [], 1002);
    t("同 session 同对象：第1/2次允许，第3次拒绝 scope=subject",
      () => r1.ok === true && r2.ok === true && r3.ok !== true &&
        r3.source === B.MANUAL_BUDGET_SOURCE && r3.status === "budget_exhausted" && r3.scope === "subject");

    B.resetManualBudgetLedger();
    const longHead = "可见前缀：" + "x".repeat(24000);
    const tail1 = B.manualBudgetReserve("sTail", longHead + "尾部-1", [], 1100);
    const tail2 = B.manualBudgetReserve("sTail", longHead + "尾部-2", [], 1101);
    const tail3 = B.manualBudgetReserve("sTail", longHead + "尾部-3", [], 1102);
    t("超 24K 换尾不绕过同对象上限：同可见正文第1/2次允许，第3次仍拒绝 scope=subject",
      () => tail1.ok === true && tail2.ok === true && tail3.ok !== true &&
        tail3.status === "budget_exhausted" && tail3.scope === "subject");
    t("拒绝 JSON：retryAfterMs 有限整数且在 [1000,30min]，message 含停止主动复审/人工核对验收证据/交接新会话/进程内预算",
      () => Number.isInteger(r3.retryAfterMs) && r3.retryAfterMs >= 1000 && r3.retryAfterMs <= W &&
        /停止主动复审/.test(r3.message) && /人工核对验收/.test(r3.message) && /证据/.test(r3.message) &&
        /目标\/已改文件\/验证结果\/剩余事项/.test(r3.message) && /进程内预算/.test(r3.message) && /交接新会话/.test(r3.message));

    B.resetManualBudgetLedger();
    const six = [];
    for (let i = 0; i < 6; i++) six.push(B.manualBudgetReserve("s6", `对象 ${i} ` + "z".repeat(80), [], 5000 + i));
    const seventh = B.manualBudgetReserve("s6", "对象 6 " + "z".repeat(80), [], 5010);
    t("同 session 不同对象第7次拒绝 scope=session-window（前6次允许）",
      () => six.every((r) => r.ok === true) && seventh.ok !== true &&
        seventh.status === "budget_exhausted" && seventh.scope === "session-window");

    B.resetManualBudgetLedger();
    B.manualBudgetReserve("sOrder", subjA, [], 6000);
    B.manualBudgetReserve("sOrder", subjA, [], 6001);
    for (let i = 0; i < 4; i++) B.manualBudgetReserve("sOrder", `其它 ${i} ` + "q".repeat(80), [], 6002 + i);
    const both = B.manualBudgetReserve("sOrder", subjA, [], 6010);
    t("同对象第3次与窗口总上限同时命中：优先返回 scope=subject", () => both.scope === "subject" && both.status === "budget_exhausted");

    B.resetManualBudgetLedger();
    const m1 = B.manualBudgetReserve("", subjA, [], 7000);
    const m2 = B.manualBudgetReserve(undefined, subjA, [], 7001);
    const m3 = B.manualBudgetReserve("   ", subjA, [], 7002);
    t("manualBudgetReserve 缺 sessionID：拒绝 budget_unavailable/invalid-session，不建桶不计次",
      () => m1.ok !== true && m2.ok !== true && m3.ok !== true &&
        m1.source === B.MANUAL_BUDGET_SOURCE && m1.status === "budget_unavailable" &&
        m1.scope === "invalid-session" && m1.retryAfterMs === W);
    // 以上无效尝试不得占用全进程预算：随后 60 个不同会话仍全部接纳，第 61 个才被全局窗口拒绝。
    const afterInvalid60 = [];
    for (let i = 0; i < 60; i++) {
      afterInvalid60.push(B.manualBudgetReserve(`after-invalid-${i}`, `无效尝试后对象 ${i} ` + "v".repeat(80), [], 7100 + i));
    }
    const afterInvalid61 = B.manualBudgetReserve("after-invalid-60", "无效尝试后对象 60 " + "v".repeat(80), [], 8000);
    t("缺 sessionID 拒绝不占全进程预算：随后 60 个不同会话全接纳，第 61 个 global-window 拒绝",
      () => afterInvalid60.every((r) => r.ok === true) &&
        afterInvalid61.status === "budget_exhausted" && afterInvalid61.scope === "global-window");

    B.resetManualBudgetLedger();
    B.manualBudgetReserve("sWin", subjA, [], 0);
    B.manualBudgetReserve("sWin", subjA, [], 1);
    const beforeBoundary = B.manualBudgetReserve("sWin", subjA, [], W - 1);
    const atBoundary = B.manualBudgetReserve("sWin", subjA, [], W);
    const afterBoundary = B.manualBudgetReserve("sWin", subjA, [], W + 1);
    const thirdBoundary = B.manualBudgetReserve("sWin", subjA, [], W + 2);
    t("30min 固定窗：边界前1ms仍拒绝且 retry 钳到 1000ms 下限，边界整桶重置后允许（新窗独立计次）",
      () => beforeBoundary.scope === "subject" && beforeBoundary.retryAfterMs === 1000 &&
        atBoundary.ok === true && afterBoundary.ok === true && thirdBoundary.scope === "subject");

    B.resetManualBudgetLedger();
    const subjectOf = (i) => `全局对象 ${i} ` + "c".repeat(80);
    const globalInit = [];
    for (let i = 0; i < 60; i++) globalInit.push(B.manualBudgetReserve(`glob-${i}`, subjectOf(i), [], 1000 + i));
    const global61 = B.manualBudgetReserve("glob-new", subjectOf(60), [], 2000);
    const global61b = B.manualBudgetReserve("glob-0", subjectOf(61), [], 2001);
    t("全进程固定 30min 窗口 60 次上限：前60个不同会话全接纳，第61次拒绝 budget_exhausted/global-window",
      () => globalInit.every((r) => r.ok === true) && global61.source === B.MANUAL_BUDGET_SOURCE &&
        global61.status === "budget_exhausted" && global61.scope === "global-window" &&
        Number.isInteger(global61.retryAfterMs) && global61.retryAfterMs >= 1000 && global61.retryAfterMs <= W &&
        /全进程窗口/.test(global61.message) && /最多 60 次/.test(global61.message) &&
        /停止主动复审/.test(global61.message) && /人工核对验收/.test(global61.message) &&
        /进程内预算/.test(global61.message) && /交接新会话/.test(global61.message));
    t("global-window 拒绝不区分会话：已有会话新对象同样拒绝，不越权", () => global61b.status === "budget_exhausted" && global61b.scope === "global-window");

    // 全进程窗口到期重置，且拒绝时点不创建会话桶（若错误建桶，其会话窗口会提前从拒绝时点起算）。
    const globalEnd = 1000 + W;
    const resetAccept = B.manualBudgetReserve("glob-new", "全局重置后对象 0 " + "r".repeat(80), [], globalEnd);
    const resetRest = [];
    for (let i = 1; i < 6; i++) resetRest.push(B.manualBudgetReserve("glob-new", `全局重置后对象 ${i} ` + "r".repeat(80), [], globalEnd + i));
    const resetSeventh = B.manualBudgetReserve("glob-new", "全局重置后对象 6 " + "r".repeat(80), [], 2000 + W);
    t("全局窗口到期重置且 global 拒绝不建会话桶：重置后同会话接纳6次，第7次在新会话窗内仍 session-window 拒绝",
      () => resetAccept.ok === true && resetRest.every((r) => r.ok === true) &&
        resetSeventh.status === "budget_exhausted" && resetSeventh.scope === "session-window");

    // 全进程窗口固定从首个接纳起算：各会话窗口即使更晚开启，也按全局起点到期；近边界 retry 钳到 1000ms。
    B.resetManualBudgetLedger();
    const fixedFirst = B.manualBudgetReserve("fix-0", subjectOf(0), [], 1000);
    const fixedRest = [];
    for (let i = 1; i < 60; i++) fixedRest.push(B.manualBudgetReserve(`fix-${i}`, subjectOf(i), [], 1500));
    const fixedBeforeEnd = B.manualBudgetReserve("fix-new", "固定窗末尾对象 " + "f".repeat(80), [], 1000 + W - 1);
    const fixedAtEnd = B.manualBudgetReserve("fix-new", "固定窗末尾对象 " + "f".repeat(80), [], 1000 + W);
    t("全进程窗口固定不滑动：边界前1ms 拒绝且 retry=1000ms，边界时刻重置并接纳新会话",
      () => fixedFirst.ok === true && fixedRest.every((r) => r.ok === true) &&
        fixedBeforeEnd.status === "budget_exhausted" && fixedBeforeEnd.scope === "global-window" &&
        fixedBeforeEnd.retryAfterMs === 1000 && fixedAtEnd.ok === true);

    // 检查优先级：subject > session-window > global-window。
    B.resetManualBudgetLedger();
    B.manualBudgetReserve("prioS", subjA, [], 9000);
    B.manualBudgetReserve("prioS", subjA, [], 9001);
    for (let i = 0; i < 4; i++) B.manualBudgetReserve("prioS", `优先级对象 ${i} ` + "p".repeat(80), [], 9002 + i);
    for (let i = 0; i < 54; i++) B.manualBudgetReserve(`prioFill-${i}`, `优先级填充 ${i} ` + "p".repeat(80), [], 9100 + i);
    const prioSubject = B.manualBudgetReserve("prioS", subjA, [], 9200);
    const prioSession = B.manualBudgetReserve("prioS", "优先级超会话对象 " + "p".repeat(80), [], 9201);
    const prioGlobal = B.manualBudgetReserve("prioNew", "优先级新会话对象 " + "p".repeat(80), [], 9202);
    t("手动预算检查优先级：subject > session-window > global-window",
      () => prioSubject.scope === "subject" && prioSession.scope === "session-window" && prioGlobal.scope === "global-window");

    B.resetManualBudgetLedger();
    const syncRes = Array.from({ length: 8 }, (_, i) => B.manualBudgetReserve("sSync", `同步对象 ${i} ` + "y".repeat(80), [], 100));
    t("同步连续 8 次预约原子：恰好 6 次接纳、2 次 session-window 拒绝（无 await 超发）",
      () => syncRes.slice(0, 6).every((r) => r.ok === true) &&
        syncRes.slice(6).every((r) => r.status === "budget_exhausted" && r.scope === "session-window"));

    // 工具 execute 路径：预校验不占预算；预算耗尽零网络返回本地 JSON
    let budgetHits = 0;
    const budgetServer = http.createServer((req, res) => {
      budgetHits++;
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "## 裁决\n通过\n\n## 必须修复项\n无" } }] })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
    await new Promise((resolve) => budgetServer.listen(0, "127.0.0.1", resolve));
    const budgetPort = budgetServer.address().port;
    const tmpCfgDir7 = path.join(tmpData, "cfg-dr-manual-budget");
    fs.mkdirSync(tmpCfgDir7, { recursive: true });
    fs.writeFileSync(path.join(tmpCfgDir7, "kilo.json"), JSON.stringify({
      provider: { openllamas: { options: {
        baseURL: `http://127.0.0.1:${budgetPort}`,
        timeout: 1000,
        chunkTimeout: 2000,
        dual_review: { positive: "p1", negative: "n1", aggregator: "a1" },
      } } },
    }));
    process.env.KILO_CONFIG_DIR = tmpCfgDir7;
    const drBudgetMod = await bundle(path.join(ROOT, "plugin", "dual-review.ts"));
    const toolFactory = drBudgetMod.DualReview ?? drBudgetMod.default;
    const pluginB = await toolFactory({});
    const drTool = pluginB.tool.dual_review;
    const ctxB = { sessionID: "tool-budget-session", agent: "code" };
    const shortOut = await drTool.execute({ subject: "太短" }, ctxB);
    const emptyOut = await drTool.execute({}, ctxB);
    t("execute 预校验：subject 空/<50 按新增长度门禁拒绝且不占预算（零网络）",
      () => shortOut.includes("subject 过短") && emptyOut.includes("缺少 subject") && budgetHits === 0);
    const BE = drBudgetMod._export;
    BE.resetManualBudgetLedger();
    const noSessionSubject = "execute 无 sessionID 拒绝对象：" + "x".repeat(80);
    const noSessionOut = await drTool.execute({ subject: noSessionSubject, images: ["unsupported.xyz"] }, { agent: "code" });
    const blankSessionOut = await drTool.execute({ subject: noSessionSubject, images: ["unsupported.xyz"] }, { sessionID: "   ", agent: "code" });
    const objectSessionOut = await drTool.execute({ subject: noSessionSubject, images: ["unsupported.xyz"] }, { sessionID: { id: "not-a-string" }, agent: "code" });
    const tooLongSubject = "z".repeat(1000001);
    const tooLongOut = await drTool.execute({ subject: tooLongSubject }, ctxB);
    const hugeWhitespaceOut = await drTool.execute({ subject: "x".repeat(60) + " ".repeat(1000001) }, ctxB);
    t("execute subject 超硬上限：本地拒绝（>1,000,000 字符）、零网络、不占预算；超大尾部空白不得绕过",
      () => tooLongOut.includes("subject 过长") && hugeWhitespaceOut.includes("subject 过长") && budgetHits === 0);
    t("execute 无 sessionID：subject 校验后立即拒绝（不读图/不归一、零网络、不占预算）",
      () => noSessionOut.includes("sessionID") && noSessionOut.includes("预算无法归属") &&
        blankSessionOut === noSessionOut && objectSessionOut === noSessionOut && budgetHits === 0);
    // 无 session 拒绝后仍应能接纳满 60 次全进程预算（证明无效调用未占额度）。
    const postNoSess = [];
    for (let i = 0; i < 60; i++) postNoSess.push(BE.manualBudgetReserve(`ns-${i}`, `无会话后对象 ${i} ` + "k".repeat(80)));
    const postNoSess61 = BE.manualBudgetReserve("ns-60", "无会话后对象 60 " + "k".repeat(80));
    t("execute 无 sessionID 不占全进程预算：随后 60 个不同会话全接纳，第61个 global-window 拒绝",
      () => postNoSess.every((r) => r.ok === true) &&
        postNoSess61.status === "budget_exhausted" && postNoSess61.scope === "global-window");
    const globalToolOut = await drTool.execute({ subject: "工具全局预算耗尽对象：" + "g".repeat(80) }, { sessionID: "tool-global-window", agent: "code" });
    let parsedGlobalTool = null;
    try { parsedGlobalTool = JSON.parse(globalToolOut); } catch {}
    t("execute 全进程窗口耗尽：返回本地 JSON（budget_exhausted/global-window）且零网络",
      () => parsedGlobalTool && parsedGlobalTool.source === "dual-review.manual-budget" &&
        parsedGlobalTool.status === "budget_exhausted" && parsedGlobalTool.scope === "global-window" &&
        Number.isInteger(parsedGlobalTool.retryAfterMs) && parsedGlobalTool.retryAfterMs >= 1000 &&
        parsedGlobalTool.retryAfterMs <= W && budgetHits === 0);
    BE.resetManualBudgetLedger();
    for (let i = 0; i < 6; i++) BE.manualBudgetReserve(ctxB.sessionID, `预占对象 ${i} ` + "k".repeat(80));
    const budgetedOut = await drTool.execute({ subject: "手动工具预算执行路径对象：" + "x".repeat(80) }, ctxB);
    let parsedBudget = null;
    try { parsedBudget = JSON.parse(budgetedOut); } catch {}
    t("execute 预算拒绝返回本地 JSON（budget_exhausted/session-window）且零网络请求",
      () => parsedBudget && parsedBudget.source === "dual-review.manual-budget" &&
        parsedBudget.status === "budget_exhausted" && parsedBudget.scope === "session-window" &&
        Number.isInteger(parsedBudget.retryAfterMs) && parsedBudget.retryAfterMs >= 1000 &&
        parsedBudget.retryAfterMs <= W && budgetHits === 0);
    budgetServer.closeAllConnections?.();
    await new Promise((resolve) => budgetServer.close(resolve));
  }
} finally {
  for (const f of bundles) fs.rmSync(f, { force: true });
  fs.rmSync(tmpData, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
  console.error(`失败：${failed.join("\n")}`);
  process.exit(1);
}
