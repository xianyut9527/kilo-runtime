#!/usr/bin/env node
// 多模态与 per-seat effort 离线回归（不联网上游，仅本地 mock SSE server）。
// 覆盖：
//   ① buildUserContent 纯函数：文本+图片顺序、空数组回退字符串、非法项过滤；
//   ② ask/askWithDeadline 请求体：reasoning_effort 配置生效/缺省不发送、images 形状；
//   ③ dual_review：配置 positive/negative/aggregator_effort、per-call 覆盖优先、
//      single 钉扎模型仍保留各席 effort、images 三路同发（data URI + 本地路径 + 512KB 限额）、
//      盲席视觉 fallback（首选跳过 / 首跳快速失败后接管 / 慢挂取舍）、
//      本地路径包含校验（仅工作区与 Kilo 临时目录，越界与链接逃逸拒绝）；
//   ④ moa：reference_effort / aggregator_effort 分别落到扇出与聚合请求。
// 用法：node scripts/test-hx-client-multimodal.mjs
// 原理：用 provider 既有 esbuild 打包 TS 后 import（直接 import 会死在无扩展名相对导入）。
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

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "hx-multimodal-"));
let outsideDir = ""; // 越界图片目录（工作区之外），在 finally 清理
process.env.XDG_DATA_HOME = tmpData; // 遥测写临时目录，不碰真实数据
fs.mkdirSync(path.join(tmpData, "kilo"), { recursive: true });
fs.writeFileSync(path.join(tmpData, "kilo", "auth.json"), JSON.stringify({ openllamas: { key: "test-key" } }));

const bundles = [];
const servers = [];
async function bundle(entry) {
  const out = path.join(os.tmpdir(), `hx-multimodal-${process.pid}-${bundles.length}.mjs`);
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

const sse = (res, text) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
};

async function startServer(onChat) {
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let parsed = {};
      try { parsed = JSON.parse(body); } catch { /* 忽略非 JSON */ }
      onChat(parsed, res);
    });
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  servers.push(srv);
  return `http://127.0.0.1:${srv.address().port}`;
}

const writeConfig = (dir, baseURL, options, models) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "kilo.json"), JSON.stringify({
    provider: {
      openllamas: {
        options: { baseURL, timeout: 20000, chunkTimeout: 5000, ...options },
        ...(models ? { models } : {}),
      },
    },
  }));
};

try {
  // ── ① + ② lib/hx-client：纯函数与请求体形状 ──
  const hxSeen = [];
  const hxURL = await startServer((parsed, res) => {
    hxSeen.push({
      effort: parsed.reasoning_effort,
      hasEffort: Object.prototype.hasOwnProperty.call(parsed, "reasoning_effort"),
      content: parsed.messages?.[0]?.content,
    });
    sse(res, "hello");
  });
  const hxMod = await bundle(path.join(ROOT, "lib", "hx-client.ts"));
  const { ask, askWithDeadline } = hxMod;
  const { buildUserContent } = hxMod._test;

  t("buildUserContent: 无 images → 原字符串", () => buildUserContent("hello") === "hello");
  t("buildUserContent: 空数组 → 回退字符串", () => buildUserContent("hello", []) === "hello");
  t("buildUserContent: 文本在前、images 顺序保持（string 与 {dataUrl} 两种形态）", () => {
    const out = buildUserContent("hello", [
      "data:image/png;base64,AAA",
      { dataUrl: "data:image/jpeg;base64,BBB" },
    ]);
    return Array.isArray(out) && out.length === 3
      && out[0].type === "text" && out[0].text === "hello"
      && out[1].type === "image_url" && out[1].image_url.url === "data:image/png;base64,AAA"
      && out[2].type === "image_url" && out[2].image_url.url === "data:image/jpeg;base64,BBB";
  });
  t("buildUserContent: 非法/非 data:image 项被过滤（混合时仅保留合法图）", () => {
    const out = buildUserContent("hello", [
      "http://example.com/a.png",
      "data:text/plain;base64,CCC",
      null,
      42,
      "data:image/webp;base64,DDD",
    ]);
    return Array.isArray(out) && out.length === 2 && out[1].image_url.url === "data:image/webp;base64,DDD";
  });
  t("buildUserContent: 全部非法 → 回退字符串（纯文本请求形状不变）",
    () => buildUserContent("hello", ["http://x/a.png", "data:text/plain;base64,AAA"]) === "hello");

  const askBase = { baseURL: hxURL, key: "test-key", model: "m1", prompt: "hi", timeoutMs: 5000, idleMs: 2000, attempts: 1 };
  const askOnce = async (extra) => {
    try { return { text: await ask({ ...askBase, ...extra }) }; } catch (e) { return { err: e }; }
  };

  // P0-4：带图请求 + CRLF/无空格 data/event 头 SSE + UTF-8 多字节跨 TCP chunk 切分
  const visionText = "印章识别🚀：清晰✅";
  let visionContent = null;
  const sseVisionURL = await startServer((parsed, res) => {
    visionContent = parsed.messages?.[0]?.content ?? null;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const wire = Buffer.from(
      ": ping\r\nevent: message\r\n"
      + `data:${JSON.stringify({ choices: [{ delta: { content: visionText } }] })}\r\n\r\n`
      + "data: [DONE]\r\n\r\n",
      "utf8",
    );
    const step = Math.max(7, Math.floor(wire.length / 7)); // 切在多字节汉字/emoji 中间
    const slices = [];
    for (let o = 0; o < wire.length; o += step) slices.push(wire.subarray(o, Math.min(wire.length, o + step)));
    let k = 0;
    const send = () => {
      if (k >= slices.length) { res.end(); return; }
      res.write(slices[k++]);
      setTimeout(send, 3);
    };
    send();
  });
  const vOut = await ask({
    baseURL: sseVisionURL, key: "test-key", model: "m1", prompt: "看图", images: ["data:image/png;base64,AAA"],
    timeoutMs: 5000, idleMs: 2000, attempts: 1,
  }).catch((e) => `ERR:${String(e?.message ?? e)}`);
  t("带图请求 + CRLF/无空格 data SSE + UTF-8 多字节跨 chunk → 图像请求与文本还原均正确",
    () => vOut === visionText && Array.isArray(visionContent) && visionContent.some((p) => p.type === "image_url"));

  // 超时归一单点（timeoutsOf/attemptOnce/ask 共用）：`Number(x) > 0` 会放行 Infinity 与 >2^31-1 的值，
  // setTimeout 溢出成 1ms → 请求必然被「总时长超过 Infinityms」立即中止。
  t("positiveTimeoutMs: 有限正数/数字串原样，boolean/数组/null/Infinity/超界/NaN/负数/0 回落兜底", () => {
    const { positiveTimeoutMs, timeoutsOf } = hxMod;
    if (typeof positiveTimeoutMs !== "function") return false;
    const bad = timeoutsOf({ timeout: Infinity, chunkTimeout: 2_147_483_648 });
    return positiveTimeoutMs(1000, 7) === 1000 && positiveTimeoutMs("1000", 7) === 1000 &&
      positiveTimeoutMs(2_147_483_647, 7) === 2_147_483_647 &&
      positiveTimeoutMs(true, 7) === 7 && positiveTimeoutMs(false, 7) === 7 &&
      positiveTimeoutMs([1000], 7) === 7 && positiveTimeoutMs(null, 7) === 7 &&
      positiveTimeoutMs(Infinity, 7) === 7 && positiveTimeoutMs(2_147_483_648, 7) === 7 &&
      positiveTimeoutMs(NaN, 7) === 7 && positiveTimeoutMs(-1, 7) === 7 && positiveTimeoutMs(0, 7) === 7 &&
      Number.isFinite(bad.timeoutMs) && bad.timeoutMs > 0 && Number.isFinite(bad.idleMs) && bad.idleMs > 0;
  });
  t("positiveTimeoutMs / timeoutsOf: 拒绝 0x/0b/0o/指数/小数字符串与小数 number，接受十进制整数字符串", () => {
    const { positiveTimeoutMs, timeoutsOf } = hxMod;
    const strictOk = positiveTimeoutMs(" 180000 ", 7) === 180000 && positiveTimeoutMs(180000, 7) === 180000;
    const strictReject = ["0x10", "0b10", "0o10", "1e3", "180.5", "", "   ", 180.5, "1_000"]
      .every((v) => positiveTimeoutMs(v, 7) === 7);
    const idleFallback = timeoutsOf({ sseIdleTimeoutMs: "0x10", chunkTimeout: 5000 }).idleMs === 5000 &&
      timeoutsOf({ sseIdleTimeoutMs: "1e5", chunkTimeout: 5000 }).idleMs === 5000 &&
      timeoutsOf({ sseIdleTimeoutMs: 180.5, chunkTimeout: 5000 }).idleMs === 5000;
    return strictOk && strictReject && idleFallback;
  });
  t("timeoutsOf: sseIdleTimeoutMs 优先于旧键 chunkTimeout，非法值（含 boolean/数组）回退旧键再回兜底", () => {
    const { timeoutsOf, FALLBACK_CHUNK_TIMEOUT_MS } = hxMod;
    return timeoutsOf({ sseIdleTimeoutMs: 180000, chunkTimeout: 5000 }).idleMs === 180000 &&
      timeoutsOf({ sseIdleTimeoutMs: Infinity, chunkTimeout: 5000 }).idleMs === 5000 &&
      timeoutsOf({ sseIdleTimeoutMs: 0, chunkTimeout: 5000 }).idleMs === 5000 &&
      timeoutsOf({ sseIdleTimeoutMs: true, chunkTimeout: 5000 }).idleMs === 5000 &&
      timeoutsOf({ sseIdleTimeoutMs: [180000] }).idleMs === FALLBACK_CHUNK_TIMEOUT_MS &&
      timeoutsOf({ chunkTimeout: 5000 }).idleMs === 5000 &&
      timeoutsOf({ sseIdleTimeoutMs: -1, chunkTimeout: NaN }).idleMs === FALLBACK_CHUNK_TIMEOUT_MS;
  });
  const aInfinity = await askOnce({ timeoutMs: Infinity, idleMs: Infinity });
  t("ask: timeoutMs/idleMs=Infinity 不再溢出成 1ms 立即超时（回落兜底后正常收流）",
    () => aInfinity.text === "hello");

  const aHigh = await askOnce({ reasoningEffort: "high" });
  t("ask: reasoningEffort 透传为请求体 reasoning_effort",
    () => aHigh.text === "hello" && hxSeen.at(-1)?.effort === "high" && hxSeen.at(-1)?.hasEffort === true);

  const aCustom = await askOnce({ reasoningEffort: "custom-x" });
  t("ask: 任意字符串原样透传", () => aCustom.text === "hello" && hxSeen.at(-1)?.effort === "custom-x");

  const aDefault = await askOnce({});
  t("ask: 缺省不发送 reasoning_effort", () => aDefault.text === "hello" && hxSeen.at(-1)?.hasEffort === false);

  const aBlank = await askOnce({ reasoningEffort: "   " });
  t("ask: 空白 effort 视同缺省（不发送）", () => aBlank.text === "hello" && hxSeen.at(-1)?.hasEffort === false);

  t("ask: 无 images 时 content 仍是字符串（旧形状逐字节兼容）",
    () => typeof hxSeen.at(-1)?.content === "string" && hxSeen.at(-1)?.hasEffort === false);

  let deadlineOut = "";
  let deadlineErr = null;
  try {
    deadlineOut = await askWithDeadline(
      { ...askBase, reasoningEffort: "low", images: ["data:image/png;base64,AAA"] },
      Date.now() + 5000,
      "multimodal",
    );
  } catch (e) { deadlineErr = e; }
  t("askWithDeadline: effort + images 经透传到请求体", () => {
    const last = hxSeen.at(-1);
    return !deadlineErr && deadlineOut === "hello" && last?.effort === "low" && Array.isArray(last?.content)
      && last.content[0]?.type === "text" && last.content[1]?.image_url?.url === "data:image/png;base64,AAA";
  });

  // NaN/非数值截止时间：Math.min 得 NaN、`NaN <= 0` 为假会放行，setTimeout(NaN)≈1ms 静默误杀真实请求；
  // 现在必须直接按耗尽失败且不发任何请求（零网络、不烧重试计数）。
  let nanErr = null;
  const seenBeforeNaN = hxSeen.length;
  try { await askWithDeadline({ ...askBase }, Number.NaN, "nan-deadline"); } catch (e) { nanErr = e; }
  let undefErr = null;
  try { await askWithDeadline({ ...askBase }, undefined, "undef-deadline"); } catch (e) { undefErr = e; }
  // 第三轮必修项：字符串/bigint 截止经减法会被隐式转换（"Infinity"→Infinity 当不设墙钟放行；
  // bigint/Symbol 直接 TypeError），必须先做 number 类型校验 → 一律按耗尽抛错且零请求。
  let strErr = null;
  try { await askWithDeadline({ ...askBase }, "Infinity", "str-deadline"); } catch (e) { strErr = e; }
  let bigErr = null;
  try { await askWithDeadline({ ...askBase }, BigInt(Date.now() + 5000), "bigint-deadline"); } catch (e) { bigErr = e; }
  let negInfErr = null;
  try { await askWithDeadline({ ...askBase }, Number.NEGATIVE_INFINITY, "neginf-deadline"); } catch (e) { negInfErr = e; }
  t("askWithDeadline: NaN/缺省/字符串/bigint/-Infinity 截止按预算耗尽失败且不发请求（不再 setTimeout(NaN)≈1ms 静默误杀）",
    () => /墙钟预算已耗尽/.test(String(nanErr?.message ?? "")) &&
      /墙钟预算已耗尽/.test(String(undefErr?.message ?? "")) &&
      /墙钟预算已耗尽/.test(String(strErr?.message ?? "")) &&
      /墙钟预算已耗尽/.test(String(bigErr?.message ?? "")) &&
      /墙钟预算已耗尽/.test(String(negInfErr?.message ?? "")) && hxSeen.length === seenBeforeNaN);

  // Infinity 截止 = 不设墙钟：必须夹到 MAX_TIMEOUT_MS 正常发请求（不得按「非有限→耗尽」误抛）
  let infErr = null;
  let infOut = "";
  const seenBeforeInf = hxSeen.length;
  try { infOut = await askWithDeadline({ ...askBase }, Number.POSITIVE_INFINITY, "inf-deadline"); } catch (e) { infErr = e; }
  t("askWithDeadline: Infinity 截止夹到上界正常收流（不得按非有限值误判预算耗尽）",
    () => !infErr && infOut === "hello" && hxSeen.length === seenBeforeInf + 1);

  const aBadImg = await askOnce({ images: ["http://x/a.png"] });
  t("ask: 仅非法 images → 仍发字符串 content",
    () => aBadImg.text === "hello" && typeof hxSeen.at(-1)?.content === "string");

  // ── ③ dual_review：per-seat effort + images ──
  const drSeen = [];
  const drURL = await startServer((parsed, res) => {
    drSeen.push({
      model: parsed.model,
      effort: parsed.reasoning_effort,
      hasEffort: Object.prototype.hasOwnProperty.call(parsed, "reasoning_effort"),
      content: parsed.messages?.[0]?.content,
    });
    const prompt = JSON.stringify(parsed.messages ?? "");
    const content = prompt.includes("你是审查裁决者") ? "## 裁决\n通过\n\n## 必须修复项\n无"
      : prompt.includes("「正向审查者」") ? "正向无遗漏"
        : prompt.includes("反向审查者") ? "反向无错误" : "结论";
    sse(res, content);
  });
  const drCfgDir = path.join(tmpData, "cfg-dr");
  writeConfig(drCfgDir, drURL, {
    dual_review: {
      positive: "p1", negative: "n1", aggregator: "agg",
      positive_effort: "low", negative_effort: "medium", aggregator_effort: "high",
    },
  });
  process.env.KILO_CONFIG_DIR = drCfgDir;
  const drMod = await bundle(path.join(ROOT, "plugin", "dual-review.ts"));
  const subject = "多模态与 effort 回归 subject：验证配置档位、per-call 覆盖与图片三路同发（含关键改动摘要与场景描述以满足最小长度）。";

  drSeen.length = 0;
  const drOut = await drMod._export.runDualReview(subject);
  t("dual_review: 配置 effort 分别落到正/反/裁决", () => {
    const byModel = Object.fromEntries(drSeen.map((x) => [x.model, x.effort]));
    return /## 裁决\n通过/.test(drOut) && byModel.p1 === "low" && byModel.n1 === "medium" && byModel.agg === "high";
  });
  t("dual_review: 无 images 时三路 content 均为字符串", () => drSeen.every((x) => typeof x.content === "string"));

  drSeen.length = 0;
  await drMod._export.runDualReview(subject, {
    positive_effort: "max", negative_effort: "minimal", aggregator_effort: "custom",
  });
  t("dual_review: per-call effort 覆盖优先于配置", () => {
    const byModel = Object.fromEntries(drSeen.map((x) => [x.model, x.effort]));
    return byModel.p1 === "max" && byModel.n1 === "minimal" && byModel.agg === "custom";
  });

  const imgUri = "data:image/png;base64,QUJD";
  drSeen.length = 0;
  const drImgOut = await drMod._export.runDualReview(subject, { images: [imgUri] });
  t("dual_review: 三路 prompt 均携带同一 images（text 在前 + image_url）", () => {
    if (!/## 裁决/.test(drImgOut) || drSeen.length !== 3) return false;
    return drSeen.every((x) => Array.isArray(x.content)
      && x.content[0]?.type === "text"
      && x.content[1]?.type === "image_url"
      && x.content[1]?.image_url?.url === imgUri);
  });

  // 带图审查的盲席过滤：注册表 text-only 的主席跳过，改用该席视觉 fallback，且输出可审计。
  const blindSeen = [];
  const blindURL = await startServer((parsed, res) => {
    blindSeen.push({ model: parsed.model, content: parsed.messages?.[0]?.content });
    const prompt = JSON.stringify(parsed.messages ?? "");
    const content = prompt.includes("你是审查裁决者") ? "## 裁决\n通过\n\n## 必须修复项\n无"
      : prompt.includes("「正向审查者」") ? "正向无遗漏" : "反向无错误";
    sse(res, content);
  });
  const blindCfgDir = path.join(tmpData, "cfg-dr-blind");
  writeConfig(blindCfgDir, blindURL, {
    dual_review: {
      positive: "p1", negative: "nblind", negative_fallbacks: ["nvis"], aggregator: "agg",
    },
  }, {
    p1: { attachment: true, modalities: { input: ["text", "image"], output: ["text"] } },
    nblind: { attachment: false, modalities: { input: ["text"], output: ["text"] } },
    nvis: { attachment: true, modalities: { input: ["text", "image"], output: ["text"] } },
    agg: { attachment: true, modalities: { input: ["text", "image"], output: ["text"] } },
  });
  process.env.KILO_CONFIG_DIR = blindCfgDir;
  const blindMod = await bundle(path.join(ROOT, "plugin", "dual-review.ts"));
  const blindOut = await blindMod._export.runDualReview(subject, { images: [imgUri] });
  t("dual_review: 带图审查跳过 text-only 主席并改走视觉 fallback", () => {
    const models = blindSeen.map((x) => x.model);
    return /## 裁决/.test(blindOut)
      && !models.includes("nblind")
      && models.includes("p1") && models.includes("nvis") && models.includes("agg")
      && /视觉路由/.test(blindOut) && /nblind/.test(blindOut);
  });

  // 盲席双跳故障注入：首选 text-only 被跳过 → 首个视觉 fallback 快速失败（404 NO_ROUTE_CANDIDATE）
  // → 末位候选接管；输出标注降级复核、路由兜底明细不重复席位前缀。
  const chainSeen = [];
  const chainURL = await startServer((parsed, res) => {
    chainSeen.push(parsed.model);
    if (parsed.model === "nvis-down") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "NO_ROUTE_CANDIDATE", message: "no active channel" } }));
      return;
    }
    const prompt = JSON.stringify(parsed.messages ?? "");
    const content = prompt.includes("你是审查裁决者") ? "## 裁决\n通过\n\n## 必须修复项\n无"
      : prompt.includes("「正向审查者」") ? "正向无遗漏" : "反向无错误";
    sse(res, content);
  });
  const chainCfgDir = path.join(tmpData, "cfg-dr-chain");
  const sees = { attachment: true, modalities: { input: ["text", "image"], output: ["text"] } };
  writeConfig(chainCfgDir, chainURL, {
    dual_review: {
      positive: "p1", negative: "nblind", negative_fallbacks: ["nvis-down", "nvis2"], aggregator: "agg",
    },
  }, { p1: sees, nblind: { attachment: false, modalities: { input: ["text"], output: ["text"] } }, "nvis-down": sees, nvis2: sees, agg: sees });
  process.env.KILO_CONFIG_DIR = chainCfgDir;
  const chainMod = await bundle(path.join(ROOT, "plugin", "dual-review.ts"));
  const chainOut = await chainMod._export.runDualReview(subject, { images: [imgUri] });
  t("dual_review: 盲席首个视觉 fallback 快速失败 → 末位候选接管并标注降级复核", () => {
    const order = chainSeen.filter((m) => m !== "p1" && m !== "agg");
    return /## 裁决\n通过/.test(chainOut)
      && !chainSeen.includes("nblind")
      && order[0] === "nvis-down" && order[1] === "nvis2"
      && /降级复核：反向 nblind→nvis2/.test(chainOut)
      && /视觉路由：反向 nblind: 注册表为纯文本，带图审查跳过/.test(chainOut)
      && /路由兜底：反向 nblind: 注册表为纯文本，带图审查跳过；反向 nvis-down: /.test(chainOut)
      && !/反向 反向/.test(chainOut);
  });

  // 非末位候选让位（2026-12-11 终审必修）：首个视觉候选慢挂不再吃满墙钟，让位点后由末位候选
  // 接管并出裁决（旧行为「末位零请求」已被修复，标语同步翻转）。总墙钟仍受 timeout 约束。
  const slowSeen = [];
  const slowURL = await startServer((parsed, res) => {
    slowSeen.push(parsed.model);
    if (parsed.model === "nvis-slow") return; // 挂死：不写任何响应，由让位点 abort 收口
    const prompt = JSON.stringify(parsed.messages ?? "");
    const content = prompt.includes("你是审查裁决者") ? "## 裁决\n通过\n\n## 必须修复项\n无"
      : prompt.includes("「正向审查者」") ? "正向无遗漏" : "反向无错误";
    sse(res, content);
  });
  const slowCfgDir = path.join(tmpData, "cfg-dr-slow");
  writeConfig(slowCfgDir, slowURL, {
    timeout: 2000,
    dual_review: {
      positive: "p1", negative: "nblind", negative_fallbacks: ["nvis-slow", "nvis2"], aggregator: "agg",
    },
  }, { p1: sees, nblind: { attachment: false, modalities: { input: ["text"], output: ["text"] } }, "nvis-slow": sees, nvis2: sees, agg: sees });
  process.env.KILO_CONFIG_DIR = slowCfgDir;
  const slowMod = await bundle(path.join(ROOT, "plugin", "dual-review.ts"));
  const slowStart = Date.now();
  const slowOut = await slowMod._export.runDualReview(subject, { images: [imgUri] });
  t("dual_review: 盲席首个视觉候选慢挂 → 让位点后末位候选接管并出裁决", () => {
    return /## 裁决\n通过/.test(slowOut)
      && [...new Set(slowSeen.filter((m) => m !== "p1" && m !== "agg"))].join(",") === "nvis-slow,nvis2"
      && !slowSeen.includes("nblind")
      && /降级复核：反向 nblind→nvis2/.test(slowOut)
      && Date.now() - slowStart < 10_000;
  });

  // 对照组：首选慢但未到让位点 → 仍用首选，末位零请求（让位不误杀仍在合理时限内的慢流）。
  const slowOkSeen = [];
  const slowOkURL = await startServer((parsed, res) => {
    slowOkSeen.push(parsed.model);
    const prompt = JSON.stringify(parsed.messages ?? "");
    const content = prompt.includes("你是审查裁决者") ? "## 裁决\n通过\n\n## 必须修复项\n无"
      : prompt.includes("「正向审查者」") ? "正向无遗漏" : "反向无错误";
    if (parsed.model === "nvis-slow") {
      setTimeout(() => { try { sse(res, content); } catch { /* 清理后晚到 */ } }, 300);
      return;
    }
    sse(res, content);
  });
  const slowOkCfgDir = path.join(tmpData, "cfg-dr-slow-ok");
  writeConfig(slowOkCfgDir, slowOkURL, {
    timeout: 2000,
    dual_review: {
      positive: "p1", negative: "nblind", negative_fallbacks: ["nvis-slow", "nvis2"], aggregator: "agg",
    },
  }, { p1: sees, nblind: { attachment: false, modalities: { input: ["text"], output: ["text"] } }, "nvis-slow": sees, nvis2: sees, agg: sees });
  process.env.KILO_CONFIG_DIR = slowOkCfgDir;
  const slowOkMod = await bundle(path.join(ROOT, "plugin", "dual-review.ts"));
  const slowOkOut = await slowOkMod._export.runDualReview(subject, { images: [imgUri] });
  t("dual_review: 首选慢但未到让位点 → 仍用首选、末位零请求（不误杀）", () => {
    return /## 裁决\n通过/.test(slowOkOut)
      && slowOkSeen.includes("nvis-slow") && !slowOkSeen.includes("nvis2")
      && !/降级复核：反向 nblind→nvis2/.test(slowOkOut);
  });

  // 会话执行模型同模标注与 B2 / P1-1 避让（2026-12-29 更新）：
  // - main_model 命中某一席实际模型（如显式席无 fallback 可避让而落回 main_model，或裁决/边界席命中）→ 输出显式标注「作者自审」；
  // - 显式 per-call negative_model 在无配置 fallback 时仍落 n1（main_model 不改变排席）；single pin 永不避让；
  // - 无 pin 且未显式指定该席、或显式正/反席恰等于 main_model（自审）且配置有 fallback 时，补 fallback 后「移尾不删除」避让（主动避让不算降级复核）；
  // - 显式指定非 main_model 的正/反席仍精确使用该模型（不套 fallback、不避让）。
  process.env.KILO_CONFIG_DIR = drCfgDir; // CONFIG_DIR 在 bundle import 期求值，须先设再 bundle
  const authorMod = await bundle(path.join(ROOT, "plugin", "dual-review.ts"));
  drSeen.length = 0;
  const withAuthor = await authorMod._export.runDualReview(subject, { main_model: "n1", negative_model: "n1" });
  drSeen.length = 0;
  const noAuthor = await authorMod._export.runDualReview(subject);
  t("dual_review: 显式指定席与 main_model 同模 → 输出作者自审标注；缺省不标注", () => {
    return /## 裁决\n通过/.test(withAuthor)
      && /会话执行模型同模（作者自审）：反向 n1（与本次会话当前执行模型同模，该席结论不构成独立异源意见）/.test(withAuthor)
      && !/会话执行模型同模/.test(noAuthor)
      && /## 裁决\n通过/.test(noAuthor);
  });
  drSeen.length = 0;
  await authorMod._export.runDualReview(subject, { main_model: "n1", negative_model: "n1" });
  const explicitNegSeesN1 = drSeen.some((x) => x.model === "n1");
  t("dual_review: 显式 negative_model 时 main_model 不改变该席排席（仍用 n1）", explicitNegSeesN1);
  {
    const avCfgDir = path.join(tmpData, "cfg-dr-avoid");
    writeConfig(avCfgDir, drURL, {
      dual_review: { positive: "p1", positive_fallbacks: ["p2"], negative: "n1", negative_fallbacks: ["n2", "n3"], aggregator: "agg" },
    });
    process.env.KILO_CONFIG_DIR = avCfgDir;
    const avMod = await bundle(path.join(ROOT, "plugin", "dual-review.ts"));
    drSeen.length = 0;
    const avOut = await avMod._export.runDualReview(subject, { main_model: "n1" });
    const avSeen = [...new Set(drSeen.map((x) => x.model))];
    t("dual_review B2：非显式反向席 main_model=n1 触发移尾避让 → 选 n2，不误标降级/自审，反向不请求 n1",
      () => /× n2 反向/.test(avOut) && !/降级复核/.test(avOut) && !/作者自审/.test(avOut) &&
        !avSeen.includes("n1") && avSeen.includes("n2") && /## 裁决\n通过/.test(avOut));
    drSeen.length = 0;
    const pinOut = await avMod._export.runDualReview(subject, { main_model: "n1", single_model: "n1" });
    t("dual_review B2：pin（single_model）优先级最高 → 全席钉扎 n1 不避让（同源复核标注）",
      () => pinOut.includes("同源复核：正/反/裁决均为 n1") && !drSeen.some((x) => x.model === "n2"));

    // P1-1（2026-12-29）：显式正/反席恰等于 main_model 时补配置 fallback 并移尾避让；
    // 显式非 main_model 的正/反席仍精确指定（不套 fallback、不避让）。
    const posOf = (rows) => rows.filter((x) => JSON.stringify(x.content ?? "").includes("正向审查者"));
    const negOf = (rows) => rows.filter((x) => JSON.stringify(x.content ?? "").includes("反向审查者"));
    drSeen.length = 0;
    const expSelfNeg = await avMod._export.runDualReview(subject, { main_model: "n1", negative_model: "n1" });
    const expSelfNegModels = [...new Set(negOf(drSeen).map((x) => x.model))];
    t("dual_review P1-1：显式 negative_model=n1 == main_model=n1 时补 negative_fallbacks 并移尾 → 首选 n2、不标自审/降级",
      () => expSelfNegModels.length === 1 && expSelfNegModels[0] === "n2" &&
        /n2 反向/.test(expSelfNeg) && !/作者自审/.test(expSelfNeg) && !/降级复核/.test(expSelfNeg) &&
        /## 裁决\n通过/.test(expSelfNeg));
    drSeen.length = 0;
    const expSelfPos = await avMod._export.runDualReview(subject, { main_model: "p1", positive_model: "p1" });
    const expSelfPosModels = [...new Set(posOf(drSeen).map((x) => x.model))];
    t("dual_review P1-1：显式 positive_model=p1 == main_model=p1 时补 positive_fallbacks 并移尾 → 首选 p2、不标自审/降级",
      () => expSelfPosModels.length === 1 && expSelfPosModels[0] === "p2" &&
        /p2 正向/.test(expSelfPos) && !/作者自审/.test(expSelfPos) && !/降级复核/.test(expSelfPos) &&
        /## 裁决\n通过/.test(expSelfPos));
    drSeen.length = 0;
    const expOther = await avMod._export.runDualReview(subject, { main_model: "n1", negative_model: "n-other" });
    const expOtherNegModels = [...new Set(negOf(drSeen).map((x) => x.model))];
    t("dual_review P1-1：显式 negative_model=n-other ≠ main_model=n1 → 精确用 n-other（不套 n2/n3 fallback、不避让）",
      () => expOtherNegModels.length === 1 && expOtherNegModels[0] === "n-other" &&
        !drSeen.some((x) => x.model === "n1" && JSON.stringify(x.content ?? "").includes("反向审查者")) &&
        /## 裁决\n通过/.test(expOther));
    const av = avMod._export.avoidMainModel;
    t("avoidMainModel 纯函数：移尾不删除、保持其余候选顺序、pin/空主模/单候选不动", () => {
      return JSON.stringify(av(["n1", "n2", "n1"], "n1", null)) === JSON.stringify(["n2", "n1", "n1"]) &&
        JSON.stringify(av(["a", "b", "c"], "b", "")) === JSON.stringify(["a", "c", "b"]) &&
        JSON.stringify(av(["n1", "n2"], "n1", "pin")) === JSON.stringify(["n1", "n2"]) &&
        JSON.stringify(av(["n1", "n2"], "", null)) === JSON.stringify(["n1", "n2"]) &&
        JSON.stringify(av(["n1"], "n1", null)) === JSON.stringify(["n1"]);
    });
  }

  // execute：本地文件路径 → base64 data URI（MIME 取扩展名）
  const pngPath = path.join(tmpData, "panel.png");
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
  fs.writeFileSync(pngPath, pngBytes);
  const drTool = (await drMod.DualReview({}))?.tool?.dual_review;
  // 每个独立用例使用独立模拟会话，避免同 subject/图片连续调用触发手动审查预算。
  let drSessionSeq = 0;
  const drExecute = (args, ctx = {}) => drTool.execute(args, { ...ctx, sessionID: `mm-session-${++drSessionSeq}` });
  drSeen.length = 0;
  const drFileOut = await drExecute({ subject, images: ["panel.png"] }, { directory: tmpData });
  const expectedUri = `data:image/png;base64,${pngBytes.toString("base64")}`;
  t("dual_review.execute: 本地 png 路径读成 data:image/png;base64 并随三路发送", () => {
    if (!/## 裁决/.test(drFileOut) || drSeen.length !== 3) return false;
    return drSeen.every((x) => Array.isArray(x.content) && x.content[1]?.image_url?.url === expectedUri);
  });

  const bigPath = path.join(tmpData, "big.png");
  fs.writeFileSync(bigPath, Buffer.alloc(512 * 1024 + 1));
  const beforeBig = drSeen.length;
  const bigOut = await drExecute({ subject, images: [bigPath] }, { directory: tmpData });
  t("dual_review.execute: 超 512KB 返回明确字符串错误且不发请求（网关 1MiB body 安全余量）",
    () => /0\.5MB/.test(bigOut) && drSeen.length === beforeBig);

  const badPath = path.join(tmpData, "note.gif");
  fs.writeFileSync(badPath, Buffer.from("GIF89a"));
  const badOut = await drExecute({ subject, images: [badPath] }, {});
  t("dual_review.execute: 不支持的扩展名返回明确错误（默认支持 png/jpg/jpeg/webp）",
    () => /不支持的图片类型/.test(badOut) && drSeen.length === beforeBig);

  const fakePng = path.join(tmpData, "fake.png");
  fs.writeFileSync(fakePng, Buffer.from("not an image"));
  const beforeFake = drSeen.length;
  const fakeOut = await drExecute({ subject, images: [fakePng] }, { directory: tmpData });
  t("dual_review.execute: 扩展名伪造但魔数不符时拒绝读取且不发请求",
    () => /魔数/.test(fakeOut) && drSeen.length === beforeFake);

  // 本地图片包含校验：只允许会话工作区与 Kilo 临时目录；越界、相对 ../ 逃逸、符号链接/目录联接
  // 逃逸一律拒绝且不发请求（本工具 permission=allow，不得成为工作区外图片的外发通道）。
  // 目录名以工作区目录名为前缀（<tmpData>-out）：前缀混淆型误判必须被这条用例抓住。
  outsideDir = `${tmpData}-out`;
  fs.mkdirSync(outsideDir);
  const outsidePng = path.join(outsideDir, "panel.png");
  fs.writeFileSync(outsidePng, pngBytes);
  const beforeContain = drSeen.length;
  const scopeErr = /图片路径超出允许范围/;
  const escExisting = await drExecute({ subject, images: [outsidePng] }, { directory: tmpData });
  // 不存在的越界路径：若实现先触碰文件系统，realpath 会报 ENOENT 而不是越界。
  const escGhost = await drExecute({ subject, images: [path.join(outsideDir, "ghost.png")] }, { directory: tmpData });
  const escRelative = await drExecute({ subject, images: [path.relative(tmpData, outsidePng)] }, { directory: tmpData });
  t("dual_review.execute: 越界路径（绝对/不存在的绝对/../ 相对）一律拒绝且不发请求，越界判定不触碰文件系统", () =>
    [escExisting, escGhost, escRelative].every((o) => scopeErr.test(o)) && drSeen.length === beforeContain);

  const kiloTmpRoot = path.join(os.tmpdir(), "kilo");
  fs.mkdirSync(kiloTmpRoot, { recursive: true });
  const kiloTmpDir = fs.mkdtempSync(path.join(kiloTmpRoot, "hx-multimodal-in-"));
  const tmpRootPng = path.join(kiloTmpDir, "ok.png");
  fs.writeFileSync(tmpRootPng, pngBytes);
  const tmpRootOut = await drExecute({ subject, images: [tmpRootPng] }, { directory: tmpData });
  const tmpRootSeen = drSeen.length - beforeContain;
  fs.rmSync(kiloTmpDir, { recursive: true, force: true });
  t("dual_review.execute: Kilo 临时目录内的绝对路径照常读取并三路同发", () =>
    /## 裁决/.test(tmpRootOut) && tmpRootSeen === 3
    && drSeen.slice(-3).every((x) => x.content[1]?.image_url?.url === expectedUri));

  const linkDir = path.join(tmpData, "ws-link");
  fs.symlinkSync(outsideDir, linkDir, "junction");
  const escLink = await drExecute({ subject, images: ["ws-link/panel.png"] }, { directory: tmpData });
  let leafErr = "";
  try { fs.symlinkSync(outsidePng, path.join(tmpData, "leaf.png"), "file"); } catch (e) { leafErr = e.code ?? String(e); }
  const escLeaf = leafErr ? "" : await drExecute({ subject, images: ["leaf.png"] }, { directory: tmpData });
  if (leafErr) console.log(`  SKIP: 叶子符号链接不可创建（${leafErr}），叶子分支按跳过计`);
  t("dual_review.execute: 工作区内指向外部的目录联接/叶子符号链接在 realpath 后越界 → 拒绝且不发请求", () =>
    scopeErr.test(escLink) && (leafErr !== "" || scopeErr.test(escLeaf))
    && drSeen.length === beforeContain + 3);
  try { fs.rmSync(linkDir, { force: true }); } catch { /* 留给 finally 的整目录清理 */ }

  fs.writeFileSync(path.join(tmpData, "..shot.png"), pngBytes);
  const dotdotOut = await drExecute({ subject, images: ["..shot.png"] }, { directory: tmpData });
  const caseDir = process.platform === "win32" ? tmpData.toUpperCase() : tmpData;
  const caseOut = await drExecute({ subject, images: [path.join(caseDir, "..shot.png")] }, { directory: caseDir });
  const mixedOut = await drExecute({ subject, images: ["..shot.png", outsidePng, imgUri] }, { directory: tmpData });
  t("dual_review.execute: 工作区内以 .. 开头命名的图片不被误拒（含大小写变体），与越界图片混传则整体拒绝且零请求", () =>
    /## 裁决/.test(dotdotOut) && /## 裁决/.test(caseOut)
    && scopeErr.test(mixedOut) && drSeen.length === beforeContain + 9);

  const beforeMany = drSeen.length;
  const manyOut = await drExecute({ subject, images: Array(9).fill(imgUri) }, {});
  t("dual_review.execute: 图片张数超过 8 张时明确拒绝",
    () => /最多 8 张/.test(manyOut) && drSeen.length === beforeMany);

  // ── ④ 缺省 effort + single 钉扎仍保留 effort ──
  const pinSeen = [];
  const pinURL = await startServer((parsed, res) => {
    pinSeen.push({
      model: parsed.model,
      effort: parsed.reasoning_effort,
      hasEffort: Object.prototype.hasOwnProperty.call(parsed, "reasoning_effort"),
    });
    const prompt = JSON.stringify(parsed.messages ?? "");
    const content = prompt.includes("你是审查裁决者") ? "## 裁决\n通过\n\n## 必须修复项\n无"
      : prompt.includes("「正向审查者」") ? "正向无遗漏" : "反向无错误";
    sse(res, content);
  });
  const pinCfgDir = path.join(tmpData, "cfg-dr-pin");
  writeConfig(pinCfgDir, pinURL, { dual_review: { positive: "p1", negative: "n1", aggregator: "agg" } });
  process.env.KILO_CONFIG_DIR = pinCfgDir;
  const drPinMod = await bundle(path.join(ROOT, "plugin", "dual-review.ts"));

  pinSeen.length = 0;
  await drPinMod._export.runDualReview(subject);
  t("dual_review: 配置缺省 → 三路均不发送 reasoning_effort", () => pinSeen.length === 3 && pinSeen.every((x) => x.hasEffort === false));

  pinSeen.length = 0;
  await drPinMod._export.runDualReview(subject, {
    single_model: "chosen-model",
    positive_effort: "high", negative_effort: "low", aggregator_effort: "max",
  });
  t("dual_review: single 钉扎只用选定模型，仍保留各席 effort", () => {
    const effs = pinSeen.map((x) => x.effort);
    return pinSeen.length === 3 && pinSeen.every((x) => x.model === "chosen-model")
      && effs.includes("high") && effs.includes("low") && effs.includes("max");
  });

  // ── ⑤ moa：reference_effort / aggregator_effort ──
  const moaSeen = [];
  const moaURL = await startServer((parsed, res) => {
    moaSeen.push({ model: parsed.model, effort: parsed.reasoning_effort });
    sse(res, parsed.model === "agg" ? "聚合结论" : "参考观点");
  });
  const moaCfgDir = path.join(tmpData, "cfg-moa");
  writeConfig(moaCfgDir, moaURL, {
    moa: {
      references: ["ref-a", "ref-b"], aggregator: "agg",
      reference_effort: "low", aggregator_effort: "max",
    },
  });
  process.env.KILO_CONFIG_DIR = moaCfgDir;
  const moaMod = await bundle(path.join(ROOT, "plugin", "moa.ts"));
  const moaTool = (await moaMod.Moa({}))?.tool?.moa;
  moaSeen.length = 0;
  const moaOut = await moaTool.execute({ task: "多模态 effort 回归：给一个结论" });
  t("moa: reference_effort 落扇出、aggregator_effort 落聚合", () => {
    const byModel = Object.fromEntries(moaSeen.map((x) => [x.model, x.effort]));
    return /## MoA 结论/.test(moaOut)
      && byModel["ref-a"] === "low" && byModel["ref-b"] === "low" && byModel.agg === "max";
  });
} finally {
  for (const s of servers) {
    s.closeAllConnections?.();
    await new Promise((resolve) => s.close(resolve));
  }
  for (const f of bundles) fs.rmSync(f, { force: true });
  if (outsideDir) fs.rmSync(outsideDir, { recursive: true, force: true });
  fs.rmSync(tmpData, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
  console.error(`失败：${failed.join("\n")}`);
  process.exit(1);
}
