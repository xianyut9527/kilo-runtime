#!/usr/bin/env node
// 配置规范审计（只读，不联网、不写盘；仓库工具，非下发资产）
// 用法：node scripts/audit-config.mjs
// 对照 INSTRUCTIONS「Kilo 配置硬约束」+ 本仓库路由不变式，审计**部署副本**并与 SSOT 模板对齐：
//   .json strict JSON / .jsonc 宽容 JSONC / 无 `//` 自定义键 / 无未展开 `~` 路径 / provider.npm 三斜杠 /
//   权限兜底 `*` 在最前且 deny 不被后续 allow 遮蔽（最后匹配生效）/ agent 模型与 variant 全解析 /
//   failover 链全注册且全视觉 / modalities⇔attachment 一致 / 审查四席互异 + 引用 ≤7 /
//   部署与模板路由逐字段一致 / provider spec v3 / 运行时钉选不覆盖路由。
// 背景：2026-11-14 视觉修复后固化——「配置看起来对」不算证据，规范符合性须可一键复跑。
// 退出码：全绿 0；任一 FAIL 1（可挂预提交/下发后核对）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonTolerant } from "./lib/probe-config.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOME = os.homedir();
// 部署副本候选同 loadCfg：KILO_CONFIG_DIR → 默认 CLI 配置目录，各试 kilo.json/.jsonc；
// Desktop 运行态 KILO_CONFIG_DIR 指向仅含桩 .jsonc 的 runtime 目录，跳过桩审计真实部署副本。
// 候选存在但 JSON/JSONC 损坏时立即交回它（由 R1 报解析失败），不静默改审另一份。
// 与 lib/hx-client.ts baseUrlRejectReason 白名单一致：https 任意主机，或 loopback（127.0.0.1/localhost/[::1]）http；
// 运行时拒绝非 loopback http 候选并继续回退，审计选路也须跳过，避免审计目标与运行时实际加载配置不一致。
function allowedBaseUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return false;
  let u;
  try { u = new URL(raw.trim()); } catch { return false; }
  if (u.protocol === "https:") return true;
  if (u.protocol !== "http:") return false;
  const host = String(u.hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}
function pickDeployedPath() {
  const defaultDir = path.join(process.env.XDG_CONFIG_HOME || path.join(HOME, ".config"), "kilo");
  const primaryDir = process.env.KILO_CONFIG_DIR || defaultDir;
  // KILO_HX_NO_CFG_FALLBACK=1 时运行时禁用跨目录回退，审计同样只审主目录候选（与 loadCfg configCandidates 对齐）。
  const noFallback = process.env.KILO_HX_NO_CFG_FALLBACK === "1";
  const dirs = (noFallback || path.resolve(primaryDir) === path.resolve(defaultDir)) ? [primaryDir] : [primaryDir, defaultDir];
  let firstExisting = "";
  for (const d of dirs) {
    for (const f of ["kilo.json", "kilo.jsonc"]) {
      const p = path.join(d, f);
      if (!fs.existsSync(p)) continue;
      if (!firstExisting) firstExisting = p;
      let j;
      try {
        const rawCand = fs.readFileSync(p, "utf8");
        j = f.endsWith(".jsonc") ? parseJsonTolerant(rawCand) : JSON.parse(rawCand.replace(/^\uFEFF+/, ""));
      } catch { return p; }
      const opts = j?.provider?.openllamas?.options ?? j?.provider?.hx?.options;
      if (allowedBaseUrl(opts?.baseURL)) return p;
    }
  }
  return firstExisting || path.join(primaryDir, "kilo.json");
}
const deployedPath = pickDeployedPath();
const configDir = path.dirname(deployedPath);
const tmplPath = path.join(ROOT, "kilo.json.tmpl");

let pass = 0, fail = 0;
const t = (name, ok, detail = "") => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " :: " + detail : ""}`); };

const raw = fs.readFileSync(deployedPath, "utf8");
const isJsonc = deployedPath.endsWith(".jsonc");
let cfg;
try {
  cfg = isJsonc ? parseJsonTolerant(raw) : JSON.parse(raw.replace(/^\uFEFF+/, ""));
  t(isJsonc ? "R1 部署副本 JSONC（允许注释/尾随逗号）" : "R1 部署副本 strict JSON（无注释/自定义语法）", true, `${raw.length}B`);
} catch (e) {
  t(isJsonc ? "R1 部署副本 JSONC" : "R1 部署副本 strict JSON", false, e.message);
  process.exit(1);
}
if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) cfg = {};

const tmplRaw = fs.readFileSync(tmplPath, "utf8");
let tmpl;
try { tmpl = JSON.parse(tmplRaw.replace(/^\s*\/\/.*$/gm, "").replace(/,\s*([}\]])/g, "$1")); t("R1b 模板剥注释后可解析", true); }
catch (e) { t("R1b 模板剥注释后可解析", false, e.message); process.exit(1); }

const badKeys = [];
(function walk(o, p) {
  if (!o || typeof o !== "object") return;
  for (const k of Object.keys(o)) { if (k.startsWith("//")) badKeys.push(p + "." + k); walk(o[k], p + "." + k); }
})(cfg, "$");
t("R2 无 `//` 自定义键（会让整份配置 Unrecognized keys 失效）", badKeys.length === 0, badKeys.join(","));

const tilde = [];
(function walk(o, p) {
  if (typeof o === "string") { if (/(^|[\s"'=(])~[\\/]/.test(o)) tilde.push(`${p}=${o.slice(0, 60)}`); return; }
  if (o && typeof o === "object") for (const k of Object.keys(o)) walk(o[k], p + "." + k);
})(cfg, "$");
t("R3 无未展开 `~` 路径（Kilo 不展开 ~）", tilde.length === 0, tilde.join(" | "));

const openProv = cfg.provider?.openllamas;
const legacyProv = cfg.provider?.hx;
const pv = openProv ?? legacyProv ?? {};
const opts = openProv?.options ?? legacyProv?.options ?? {};
const reg = openProv?.models ?? legacyProv?.models ?? {};
const ids = Object.keys(reg);
t("R4 provider.npm 为 file:///（三斜杠）", String(pv.npm).startsWith("file:///"), pv.npm);

// 权限：兜底 `*` 若存在必须最前；后续 allow 不得遮蔽先前 deny（最后匹配生效）。
// 纯 deny-list 覆盖层（无 `*`）是合法形态：未命中项继承全局默认。
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const toRe = (pat) => new RegExp("^" + pat.split("*").map(esc).join(".*") + "$", "i");
const permIssues = [];
const checkMap = (label, pval) => {
  if (!pval || typeof pval !== "object" || Array.isArray(pval)) return;
  const rules = Object.entries(pval).map(([pattern, action]) => ({ pattern, action }));
  const starIdx = rules.findIndex((r) => r.pattern === "*");
  if (starIdx > 0) permIssues.push(`${label} 兜底 * 在 index ${starIdx}（须最前）`);
  for (let i = 0; i < rules.length; i++) {
    if (rules[i].action !== "deny") continue;
    const core = rules[i].pattern.replace(/\*/g, "");
    for (let k = i + 1; k < rules.length; k++) {
      if (rules[k].action === "allow" && toRe(rules[k].pattern).test(core)) permIssues.push(`${label} deny "${rules[i].pattern}" 被后续 allow "${rules[k].pattern}" 遮蔽`);
    }
  }
};
for (const [aname, a] of Object.entries(cfg.agent ?? {})) {
  for (const [pname, pval] of Object.entries(a.permission ?? {})) checkMap(`${aname}.${pname}`, pval);
}
for (const [pname, pval] of Object.entries(cfg.permission ?? {})) checkMap(`top.${pname}`, pval);
t("R5 权限顺序（兜底最前 / deny 不被遮蔽）", permIssues.length === 0, permIssues.join(" | "));

const agentIssues = [];
for (const [name, a] of Object.entries(cfg.agent ?? {})) {
  if (!a.model) continue;
  const mid = String(a.model).split("/").pop();
  if (!reg[mid]) { agentIssues.push(`${name}: ${mid} 不在注册表`); continue; }
  if (a.variant && !reg[mid].variants?.[a.variant]) agentIssues.push(`${name}: variant ${a.variant} 未在 ${mid} 声明`);
}
t("R6 agent 模型/variant 全解析", agentIssues.length === 0, agentIssues.join(" | "));

const chain = opts.failover?.chain?.models ?? [];
t("R7 failover 链全注册", chain.every((m) => reg[m]), chain.filter((m) => !reg[m]).join(","));
t("R7b failover 链全视觉可用（末跳不得为盲模型）", chain.every((m) => (reg[m]?.modalities?.input ?? []).includes("image")), chain.filter((m) => !(reg[m]?.modalities?.input ?? []).includes("image")).join(","));
t("R7c 链互异且 ≥2 跳", new Set(chain).size === chain.length && chain.length >= 2, chain.join(" -> "));

const modIssues = [];
for (const id of ids) {
  const m = reg[id];
  const img = (m.modalities?.input ?? []).includes("image");
  if (!m.modalities) modIssues.push(`${id}: modalities 未声明`);
  if (img && m.attachment !== true) modIssues.push(`${id}: 可收图但 attachment!=true`);
  if (!img && m.attachment === true) modIssues.push(`${id}: 纯文本但 attachment=true`);
}
t("R8 modalities⇔attachment 一致（docs 要求同设）", modIssues.length === 0, modIssues.join(" | "));

const dr = opts.dual_review ?? {}, moa = opts.moa ?? {};
const seats = [dr.positive, dr.negative, dr.aggregator];
t("R9 审查三席全注册", seats.every((m) => reg[m]), seats.filter((m) => !reg[m]).join(","));
t("R9b 审查三席互异（防自审）", new Set(seats).size === 3, seats.join("/"));
const refs = [...(dr.positive_fallbacks ?? []), ...(dr.negative_fallbacks ?? []), ...(dr.aggregator_fallbacks ?? []), ...(dr.boundary_fallbacks ?? []), ...(moa.aggregator_fallbacks ?? []), ...(moa.reference_fallbacks ?? []), ...(moa.references ?? []), ...(moa.aggregator ? [moa.aggregator] : [])];
t("R9c fallback/参考席全注册", [...new Set(refs)].every((m) => reg[m]), [...new Set(refs)].filter((m) => !reg[m]).join(","));
// 可选 boundary 第三视角席（2026-11-23）：非空时须注册且计入 ≤7 引用约束；空=关闭不计。
const boundary = String(dr.boundary ?? "").trim();
const primarySeats = [...seats, ...(boundary ? [boundary] : [])];
const mainModel = String(cfg.agent?.[cfg.default_agent ?? "code"]?.model ?? cfg.model ?? "").split("/").pop();
if (boundary) {
  t("R9e boundary 席已注册", Boolean(reg[boundary]), boundary);
  t("R9e2 审查四席互异（boundary 不得兼任正/反/裁决）", new Set(primarySeats).size === primarySeats.length, primarySeats.join("/"));
  t("R9f boundary 席不与主执行模型同模（防作者模型自审）", boundary !== mainModel, `${boundary} / main=${mainModel}`);
  // 带图审查按 modalities 过滤盲席；纯文本边界席在图片任务中会静默缺席。
  t("R9l boundary 席视觉可用（带图审查不缺席）", (reg[boundary]?.modalities?.input ?? []).includes("image"), `${boundary} / main=${mainModel}`);
}
const union = new Set([...seats, ...(boundary ? [boundary] : []), ...refs, ...chain, ...Object.values(cfg.agent ?? {}).map((a) => String(a.model ?? "").split("/").pop()).filter(Boolean)]);
t("R9d 路由引用合计 ≤7", union.size <= 7, `${union.size}: ${[...union].join(",")}`);
t(
  "R9g moa 参考席/聚合席配置完整",
  Array.isArray(moa.references) && moa.references.length >= 2 && new Set(moa.references).size === moa.references.length &&
    !moa.references.includes(moa.aggregator) && typeof moa.aggregator === "string" && Boolean(reg[moa.aggregator]),
  `${moa.references?.length ?? 0} references / aggregator=${moa.aggregator ?? "(缺)"}`,
);

// 单点故障下，每个审查席的首选/后备候选不得等于其他主席，否则一路失败就会
// 让两席同源、削弱交叉验证（运行期虽有降级标注，也不应把可避免的碰撞写进默认配置）。
// 多席同时故障仍可能共用应急席，由运行期降级标注兜底。
// 窄例外（2026-12-11）：反向首选为纯文本时，带图任务恒跳过它，视觉 fallback 允许
// 指向 boundary 席——碰撞只发生在带图任务（运行期标同源复核），换取核心正/反异源。
const fallbackCollisions = [];
const fallbackGroups = [
  ["正向", dr.positive, dr.positive_fallbacks],
  ["反向", dr.negative, dr.negative_fallbacks],
  ["裁决", dr.aggregator, dr.aggregator_fallbacks],
  ...(boundary ? [["边界", boundary, dr.boundary_fallbacks]] : []),
];
for (const [label, primary, fallbacks] of fallbackGroups) {
  for (const fb of Array.isArray(fallbacks) ? fallbacks : []) {
    if (!primarySeats.some((m) => m !== primary && m === fb)) continue;
    const negativeVisionFallback = label === "反向" && fb === boundary &&
      !(reg[primary]?.modalities?.input ?? []).includes("image");
    if (!negativeVisionFallback) fallbackCollisions.push(`${label} fallback ${fb} 兼任其他主席`);
  }
}
for (const fb of Array.isArray(moa.aggregator_fallbacks) ? moa.aggregator_fallbacks : []) {
  if ((moa.references ?? []).includes(fb)) fallbackCollisions.push(`moa 聚合 fallback ${fb} 兼任参考席`);
}
// 参考席 fallback 同样不得撞参考席/聚合席首选：落地即造成两视角同源（运行期有降级视角
// 标注，但默认配置不应把可避免的同源写死）。
for (const fb of Array.isArray(moa.reference_fallbacks) ? moa.reference_fallbacks : []) {
  if ((moa.references ?? []).includes(fb)) fallbackCollisions.push(`moa 参考 fallback ${fb} 兼任其他参考席`);
  if (fb === moa.aggregator) fallbackCollisions.push(`moa 参考 fallback ${fb} 兼任聚合席`);
}
t("R9h 单点 fallback 不撞其他主席/参考席", fallbackCollisions.length === 0, fallbackCollisions.join(" | "));

// 作者自审不变量（2026-12-11 多模型审查 P0）：审查/参考席的首选与 fallback 都不得落到
// 默认执行模型——fallback 是正常故障路径，落到作者族会把「多模型复核」静默变成自审。
const authorRoutes = [];
const authorGroups = [
  ["正向", [dr.positive, ...(dr.positive_fallbacks ?? [])]],
  ["反向", [dr.negative, ...(dr.negative_fallbacks ?? [])]],
  ["裁决", [dr.aggregator, ...(dr.aggregator_fallbacks ?? [])]],
  ...(boundary ? [["边界", [boundary, ...(dr.boundary_fallbacks ?? [])]]] : []),
  ["moa 参考", [...(moa.references ?? []), ...(moa.reference_fallbacks ?? [])]],
  ["moa 聚合", [moa.aggregator, ...(moa.aggregator_fallbacks ?? [])]],
];
for (const [label, models] of authorGroups) {
  for (const m of models) if (m === mainModel) authorRoutes.push(`${label} ${m}`);
}
t("R9k 审查/参考席不含主执行模型（防作者自审）", authorRoutes.length === 0, authorRoutes.join(" | "));

// 质量关键席必须显式档位，且档位在目标模型注册表中真实存在；空串=把审查强度
// 外包给网关默认值，换网关默认档会静默改变裁决质量。
const effortIssues = [];
const checkEffort = (label, models, effort) => {
  const list = (Array.isArray(models) ? models : [models]).filter(Boolean);
  if (!effort) { effortIssues.push(`${label}: 未显式配置`); return; }
  for (const m of list) {
    if (reg[m] && !reg[m].variants?.[effort]) effortIssues.push(`${label}: ${m} 无 ${effort} 档`);
  }
};
checkEffort("moa.reference", [...(moa.references ?? []), ...(moa.reference_fallbacks ?? [])], moa.reference_effort);
checkEffort("moa.aggregator", [moa.aggregator, ...(moa.aggregator_fallbacks ?? [])], moa.aggregator_effort);
checkEffort("dual.positive", [dr.positive, ...(dr.positive_fallbacks ?? [])], dr.positive_effort);
checkEffort("dual.negative", [dr.negative, ...(dr.negative_fallbacks ?? [])], dr.negative_effort);
checkEffort("dual.aggregator", [dr.aggregator, ...(dr.aggregator_fallbacks ?? [])], dr.aggregator_effort);
if (boundary) checkEffort("dual.boundary", [boundary, ...(dr.boundary_fallbacks ?? [])], dr.boundary_effort);
t("R9i moa/dual 关键席显式 effort 且已注册", effortIssues.length === 0, effortIssues.join(" | "));
t(
  "R9j moa 多视角与参考席一一对应",
  !moa.diversify || (Array.isArray(moa.references) && Array.isArray(moa.perspectives) && moa.perspectives.length === moa.references.length && moa.perspectives.every((p) => typeof p === "string" && p.trim())),
  `diversify=${moa.diversify} / refs=${moa.references?.length ?? 0} / perspectives=${moa.perspectives?.length ?? 0}`,
);

for (const k of ["small_model", "subagent_model", "memory_model"]) {
  const v = cfg[k];
  t(`R10 ${k} 已配且在注册表`, Boolean(v) && Boolean(reg[String(v).split("/").pop()]), String(v ?? "(缺)"));
}

t(
  "R11 无单模型钉扎残留（singleModel/single_model）",
  !("singleModel" in cfg) && !("singleModel" in opts) && !("single_model" in opts),
  `provider.openllamas.options.singleModel=${JSON.stringify(opts.singleModel ?? null)}`,
);
t("R11b 无单模型备份残留", fs.readdirSync(configDir).filter((f) => f.startsWith("kilo.json.bak-single")).length === 0);

// 部署 vs 模板：安装器会替换路径占位符，故只比对路由/门禁相关子树（逐字段）。
// 2026-12-23 查漏：原 pick 漏掉主链超时（780s 预算关键）、门禁阈值/编辑权限/subagent 深度，
// 这些字段在部署侧陈旧时 R12 仍报零漂移。
const pick = (c) => {
  const open = c?.provider?.openllamas;
  const legacy = c?.provider?.hx;
  const p = open?.options ?? legacy?.options ?? {};
  const m = open?.models ?? legacy?.models ?? {};
  return JSON.stringify({
    agents: Object.fromEntries(Object.entries(c?.agent ?? {}).map(([k, v]) => [k, { model: v.model, variant: v.variant }])),
    failover: p.failover,
    moa: p.moa,
    dual_review: p.dual_review,
    autoDecide: p.auto_decide,
    models: Object.fromEntries(Object.entries(m).map(([k, v]) => [k, { modalities: v.modalities, attachment: v.attachment, variants: v.variants, limit: v.limit }])),
    small: c?.small_model, subagent: c?.subagent_model, memory: c?.memory_model,
    timeout: p.timeout,
    chunkTimeout: p.chunkTimeout,
    sseIdleTimeoutMs: p.sseIdleTimeoutMs,
    subagent_depth: c?.subagent_depth,
    compaction: c?.compaction,
    tool_output: c?.tool_output,
    permission_edit: c?.permission?.edit,
  });
};
const routeDiff = (a, b, p = "$") => {
  if (JSON.stringify(a) === JSON.stringify(b)) return "";
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return `${p}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`;
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const d = routeDiff(a[k], b[k], `${p}.${k}`);
    if (d) return d;
  }
  return "";
};
const drift = routeDiff(JSON.parse(pick(cfg)), JSON.parse(pick(tmpl)));
t("R12 部署副本与模板路由逐字段一致（零漂移）", !drift, drift);
// 2026-12-31 查漏：宿主 WLe.timeout 会把 options.chunkTimeout 映射成 streamText timeout.chunkMs，
// 该定时器在工具执行期不解除，会把超时 bash 掐成假「User aborted」；部署副本必须已迁移到 sseIdleTimeoutMs。
const openOpts = openProv?.options ?? {};
const legacyOpts = legacyProv?.options ?? {};
const chunkHits = [];
if ("chunkTimeout" in openOpts) chunkHits.push(`provider.options.chunkTimeout=${JSON.stringify(openOpts.chunkTimeout)}`);
if ("chunkTimeout" in legacyOpts) chunkHits.push(`${openProv ? "provider.hx.options" : "provider.options"}.chunkTimeout=${JSON.stringify(legacyOpts.chunkTimeout)}`);
t(
  "R12b 部署副本未残留危险键 provider.options.chunkTimeout（含并存 hx 旧结构，须用 sseIdleTimeoutMs）",
  chunkHits.length === 0,
  chunkHits.join("; "),
);
// 2026-12-31 第五轮查漏：不只查危险键缺位，还须校验模板与部署副本的新键均为有限正整数毫秒且在
// setTimeout 上限内（boolean/数组/对象/空串/0x 进制/指数/小数/超界都会在看门狗或 hx-client 里失真），并拦截模板本身残留
// chunkTimeout。口径与 hx-client positiveTimeoutMs、hx-failover validWatchdogMs 对齐：接受整数 number 或十进制整数字符串
// （"180000" 运行时可正常生效，审计不能误报 FAIL）。
const tmplOpts = tmpl?.provider?.openllamas?.options ?? tmpl?.provider?.hx?.options ?? {};
const validIdleMs = (v) => {
  if (typeof v === "number") return Number.isInteger(v) && v > 0 && v <= 2_147_483_647;
  if (typeof v !== "string") return false;
  const s = v.trim();
  if (!/^\d+$/.test(s)) return false;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647;
};
t(
  "R12c 模板与部署副本 sseIdleTimeoutMs 为正整数毫秒（≤2^31-1，number 或十进制整数字符串）且模板无 chunkTimeout 残留",
  validIdleMs(opts.sseIdleTimeoutMs) && validIdleMs(tmplOpts.sseIdleTimeoutMs) && !("chunkTimeout" in tmplOpts),
  `模板.sseIdleTimeoutMs=${JSON.stringify(tmplOpts.sseIdleTimeoutMs)} 部署.sseIdleTimeoutMs=${JSON.stringify(opts.sseIdleTimeoutMs)} 模板.chunkTimeout=${JSON.stringify(tmplOpts.chunkTimeout)}`,
);

const v = cfg.agent?.verify ?? {};
t("R13 verify 座席视觉可用", (reg[String(v.model).split("/").pop()]?.modalities?.input ?? []).includes("image"), `${v.model}@${v.variant}`);
const verifyDesc = String(v.description ?? "");
t(
  "R13b verify description 含同族(kimi)异源守卫",
  /同族（kimi）/.test(verifyDesc) && /glm-5\.4@high/.test(verifyDesc) && /minimax-m4@high/.test(verifyDesc) && /降级复核/.test(verifyDesc),
);

// R13c：verify 只读契约的写通道静态补全（2026-11-17 P2-6）。断言 SSOT 模板而非部署
// 副本——本次整改明确不改 ~/.config/kilo，部署侧由 install 下发后继承；detail 会点名
// 部署副本仍缺的键，便于下发后复核。
const VERIFY_WRITE_CHANNELS = ["kilo_memory_save", "mem_add", "mem_cite", "mem_flag", "todowrite"];
const tmplVerifyPerm = tmpl.agent?.verify?.permission ?? {};
const deployedVerifyPerm = cfg.agent?.verify?.permission ?? {};
const missingVerifyDeny = VERIFY_WRITE_CHANNELS.filter((k) => tmplVerifyPerm[k] !== "deny");
const deployedMissingDeny = VERIFY_WRITE_CHANNELS.filter((k) => deployedVerifyPerm[k] !== "deny");
// verify 的 bash 仅用于只读验证命令：兜底 ask 放首位（Kilo 最后匹配生效），下方 deny 规则仍优先。
const verifyBashMissingAsk = tmplVerifyPerm.bash?.["*"] !== "ask";
const verifyPermIssues = [
  ...missingVerifyDeny,
  ...(verifyBashMissingAsk ? ["bash.*=ask"] : []),
];
t(
  "R13c verify 写通道全禁 + bash 兜底 ask（模板 SSOT）",
  verifyPermIssues.length === 0,
  verifyPermIssues.length
    ? verifyPermIssues.join(",")
    : (deployedMissingDeny.length ? `部署副本待下发: ${deployedMissingDeny.join(",")}` : ""),
);

let distPath = "";
let distOk = false;
try {
  const base = String(pv.npm).endsWith("/") ? String(pv.npm) : `${pv.npm}/`;
  distPath = fileURLToPath(new URL("dist/index.js", base));
  distOk = fs.existsSync(distPath) && /specificationVersion\s*=\s*"v3"/.test(fs.readFileSync(distPath, "utf8"));
} catch { distOk = false; }
t("R14 实际部署 provider 声明 LanguageModel spec v3", distOk, distOk ? distPath : `无效或非 v3: ${distPath || pv.npm}`);

// 运行时钉选优先于 agent.*.model（HISTORY 实证教训）：确认没有静默覆盖本次路由
const stateDir = path.join(HOME, ".local", "state", "kilo");
const pinIssues = [];
for (const f of ["model.json", "vscode-model.json"]) {
  const p = path.join(stateDir, f);
  if (!fs.existsSync(p)) continue;
  try {
    const j = JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
    for (const [slot, val] of Object.entries(j.model ?? {})) {
      const raw = String(val?.modelID ?? val ?? "");
      const mid = raw.split("/").pop();
      const configured = String(cfg.agent?.[slot]?.model ?? "");
      if (!configured) {
        pinIssues.push(`${f}:${slot}=${mid || "(空)"} 不在 agent 配置中（未知槽位钉选）`);
        continue;
      }
      const want = configured.split("/").pop();
      const wantProvider = configured.includes("/") ? configured.split("/")[0] : "";
      const gotProvider = String(val?.providerID ?? "");
      if (gotProvider && wantProvider && gotProvider !== wantProvider) {
        pinIssues.push(`${f}:${slot}=${gotProvider}/${mid} provider 覆盖配置 ${wantProvider}/${want}`);
      }
      if (mid && mid !== want) pinIssues.push(`${f}:${slot}=${mid} 覆盖配置 ${want}`);
    }
    const pref = j.preferred?.modelID;
    if (pref && !reg[pref]) pinIssues.push(`${f}:preferred=${pref} 不在注册表`);
  } catch (e) { pinIssues.push(`${f} 解析失败: ${e.message}`); }
}
t("R15 运行时钉选未覆盖路由（model.json/vscode-model.json）", pinIssues.length === 0, pinIssues.join(" | "));

console.log(`\n[audit-config] ${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
