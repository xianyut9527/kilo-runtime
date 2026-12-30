#!/usr/bin/env node
// quality-gate 纯函数离线回归：不联网、不起 Kilo。
// 用法：node scripts/test-quality-gate.mjs
// 原理：用 esbuild（provider 的既有依赖）把 plugin/quality-gate.ts 打包到临时文件再 import——
// 直接 import 会死在「./dual-review 无扩展名」的 Node ESM 解析上。
// 覆盖：parseReviewVerdict 裁决解析 / VERIFY_CMD_RE 验证命令识别 / HIGH_RISK_RE 高风险路径
// / reviewSubject 无 git 降级 / exitCodeOf 退出码三段契约 / exitMasked 遮蔽形态
// / hasVerified·verifyFailureOf 结果实证判定 / reviewerFingerprint 审查缓存指纹
// / providerEditsOf·distStaleOf 层 2 dist 新鲜度（内容指纹口径：mismatch 必拦、
// match 免疫 mtime 抖动、无指纹回落 mtime；src 改未重建 → 交付拦截）。
// 正则、门禁逻辑与进度通道的任何回归（含 CJK 腐化）都会让本测试变红。
// 注意：本文件必须在 scripts/ 下（不进 install.manifest）——放 plugin/ 会随整目录部署进生产配置。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");
const testDataHome = fs.mkdtempSync(path.join(os.tmpdir(), `qg-data-${process.pid}-`));
process.env.XDG_DATA_HOME = testDataHome;
// 门禁统计默认路径也锁进临时目录（双保险；默认 DATA_DIR 已由上一行指向临时目录）——绝不写真实 DATA_DIR
process.env.KILO_GATE_STATS_FILE = path.join(testDataHome, "gate-stats.json");
const esbuildBin = path.join(ROOT, "provider/hx-failover/node_modules/esbuild/bin/esbuild");
if (!fs.existsSync(esbuildBin)) {
  console.error("[test] esbuild 未安装：先在 provider/hx-failover 跑 npm install");
  process.exit(2);
}
const bundle = path.join(os.tmpdir(), `qg-test-${process.pid}.mjs`);
execFileSync(process.execPath, [esbuildBin, path.join(ROOT, "plugin", "quality-gate.ts"),
  "--bundle", "--platform=node", "--format=esm", "--external:node:*", `--outfile=${bundle}`], { stdio: "inherit" });
// try…finally 兜底（层 3 必修项①）：import 抛错时临时 bundle 不得残留
let mod;
try {
  mod = await import(pathToFileURL(bundle).href);
} finally {
  fs.rmSync(bundle, { force: true });
}

// 工具函数经 _export 命名空间暴露（非顶层导出——Kilo vE2 会把每个导出函数当工厂调用）
const { parseReviewVerdict, VERIFY_CMD_RE, VERIFY_NOOP_RE, isVerifyCmd, HIGH_RISK_RE, SELF_CRITICAL_RE, isHighRiskFile, riskTierOf, reviewSubject, exitCodeOf, exitMasked, hasVerified, verifyFailureOf, hasSkipMarker, hasAcceptMarker, verificationDue, isComplexDelivery, diagCoversLastEdit, providerEditsOf, distStaleOf, residualFixupLine, insertUnderHeading, degradationSummary, staleDeployOf, moduleBasenamesOf, hasTestRefFor, eslintConfigIn, reviewRetryAllowed, reviewEntryDue, reviewPendingBlocks, todoAnchorLines, unreviewedMarkerLine, driftCheckDue, diagRunFailureOf, isDelegateCall, reviewFailPrefix, todosIncomplete, asksUser, errorSettleDue, exitNudgeFingerprint, exitGateVerdict, exitNudgeText, extractUserAsks, mergeFixEntries, isPlaceholderFix,
    pendingChildrenOf, childUnsettledText, registerChildUnsettled, removeChildUnsettled, childAgeLabel,
    setFileCheck, addHighRisk, rememberCommand, MAX_FILE_CHECKS, MAX_HIGH_RISK, SLEEP_CMD_RE,
    outputShowsFailure, backgroundVerifyUpdate, hasRanVerify, npxInvocation,
    singleModelOf, strictSinglePin, singleSessionInfoOf, manualReviewOutcome, hasRealFixPending,
    packDiffBudget, reviewCacheKeyOf, consumeDegradationSummary, todosSettledDone,
    builderMismatchOf, noteGateStats, gateStatsPath, recordDegradation, auditTodos, isVerifyTrackedFile } = mod._export ?? mod;
let pass = 0, fail = 0;
const failed = [];
// t 双模（层 3 必修项②）：cond 传函数则在其内部捕获异常记为 fail（含错误信息），
// 单个用例抛错不再中断后续全部断言；传值则维持旧语义（存量调用不强制改造）。
// 新增断言一律传 () => 表达式 获得韧性保护。
// 假绿防线（层 3 r2 必修项②）：Promise/async 函数返回值恒 truthy，!! 判定会静默通过——
// 检出即抛错计 fail，强制调用点 await 后传值（本套件为同步回归，无合法异步用例）。
const t = (name, cond) => {
  let ok = false;
  try {
    const v = typeof cond === "function" ? cond() : cond;
    if (v instanceof Promise) throw new Error("t() 拒绝 Promise（恒 truthy = 假绿）——await 后传值，或改为同步断言");
    ok = !!v;
  } catch (e) {
    failed.push(`${name}（抛错：${String(e?.message ?? e).slice(0, 120)}）`);
    console.error(`  FAIL(throw): ${name}\n    ${String(e?.message ?? e).split("\n")[0]}`);
    fail++;
    return;
  }
  if (ok) { pass++; }
  else { fail++; failed.push(name); console.error(`  FAIL: ${name}`); }
};

// ── INSTRUCTIONS 硬约束护栏（防常驻指令精简时误删关键条款）──
{
  const ins = fs.readFileSync(path.join(ROOT, "INSTRUCTIONS.md"), "utf8");
  const required = [
    "层2", "末次代码版本", "verify-skipped", "review-accepted",
    "30分钟固定窗口", "同一对象最多2轮", "同会话所有对象合计6轮",
    "自该会话首个接纳起算", "全进程合计60轮", "自进程首个接纳起算",
    "手动预算账本仅窗口到期重置", "复核必须异源", "不新建编排引擎",
  ];
  t("INSTRUCTIONS 精简后仍保留关键硬约束",
    () => required.every((s) => ins.includes(s)));
}

// ── singleModel 配置判定（与 provider 同源）──
t("singleModel 字符串形态", singleModelOf({ singleModel: "kimi-k3.1-pro" }) === "kimi-k3.1-pro");
t("singleModel provider 前缀形态", singleModelOf({ singleModel: "openllamas/kimi-k3.1-pro" }) === "kimi-k3.1-pro");
t("singleModel 对象形态", singleModelOf({ singleModel: { model: "kimi-k3.1-pro" } }) === "kimi-k3.1-pro");
t("singleModel 缺省为空", singleModelOf({}) === "");

// ── strictSinglePin：配置候选回退（Desktop 运行态 KILO_CONFIG_DIR 指向仅含桩 .jsonc 的 runtime 目录）──
{
  const pinTmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-pin-"));
  const oldPinEnv = { KILO_CONFIG_DIR: process.env.KILO_CONFIG_DIR, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  const writePinCfg = (p, o) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(o)); };
  try {
    const desktopDir = path.join(pinTmp, "desktop-runtime");
    const cliConfigDir = path.join(pinTmp, "xdg", "kilo");
    process.env.KILO_CONFIG_DIR = desktopDir;
    process.env.XDG_CONFIG_HOME = path.join(pinTmp, "xdg");
    writePinCfg(path.join(desktopDir, "kilo.jsonc"), { permission: { suggest: "deny" } });
    writePinCfg(path.join(cliConfigDir, "kilo.json"), { provider: { openllamas: { options: { baseURL: "https://x.example/v1", singleModel: "openllamas/minimax-m3.1-flash" } } } });
    t("strictSinglePin Desktop 桩目录回退默认 CLI 配置读到 pin", () => strictSinglePin() === "minimax-m3.1-flash");
    writePinCfg(path.join(desktopDir, "kilo.jsonc"), { provider: { openllamas: { options: { baseURL: "https://desktop.example/v1" } } } });
    t("strictSinglePin 主候选可用时不读回退（无 pin 即空，不继承陈旧 pin）", () => strictSinglePin() === "");
    process.env.KILO_CONFIG_DIR = path.join(pinTmp, "nowhere");
    writePinCfg(path.join(cliConfigDir, "kilo.jsonc"), { provider: { openllamas: { options: { baseURL: "https://y.example/v1", singleModel: { model: "kimi-k3.1-pro" } } } } });
    fs.rmSync(path.join(cliConfigDir, "kilo.json"));
    t("strictSinglePin 回退 .jsonc 与对象形态归一化", () => strictSinglePin() === "kimi-k3.1-pro");
    // 2026-12-23 查漏：主候选 kilo.jsonc 带注释/尾逗号（合法 JSONC）不得被 JSON.parse 抛错跳过
    const jsoncDir = path.join(pinTmp, "jsonc-direct");
    fs.mkdirSync(jsoncDir, { recursive: true });
    process.env.KILO_CONFIG_DIR = jsoncDir;
    fs.writeFileSync(path.join(jsoncDir, "kilo.jsonc"),
      `{\n  // 行注释\n  "provider": { "openllamas": { "options": { "baseURL": "https://z.example/v1", /* 块注释 */ "singleModel": "openllamas/glm-5.4", }, }, },\n}\n`, "utf8");
    t("strictSinglePin 主候选 kilo.jsonc 带注释/尾逗号可用", () => strictSinglePin() === "glm-5.4");
    // 2026-12-23 十九轮查漏：仅 CR 换行（旧 Mac 风格）时 // 注释必须吞到 \r 为止，否则尾随正文被吞 JSON 损坏
    fs.writeFileSync(path.join(jsoncDir, "kilo.jsonc"),
      `{\r  // 行注释\r  "provider": { "openllamas": { "options": { "baseURL": "https://cr.example/v1", "singleModel": "openllamas/minimax-m3" } } }\r}\r`, "utf8");
    t("strictSinglePin 主候选 kilo.jsonc 仅 CR 换行注释可用", () => strictSinglePin() === "minimax-m3");
  } finally {
    for (const [k, v] of Object.entries(oldPinEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(pinTmp, { recursive: true, force: true });
  }
}

// ── singleSessionInfoOf：UI single 会话从消息提取选定模型（层 3 同模型钉扎依据）──
t("single 消息 + openllamas 模型 → 可路由 pin（user 消息 model 对象）", (() => {
  const r = singleSessionInfoOf([
    { info: { role: "user", agent: "single", model: { providerID: "openllamas", modelID: "kimi-k3.1-pro" } }, parts: [] },
  ]);
  return r.isSingle === true && r.pin === "kimi-k3.1-pro" && r.routable === true && r.blocked === false;
})());
t("single 消息 + assistant 扁平字段 + 前缀归一化", (() => {
  const r = singleSessionInfoOf([
    { info: { role: "user", agent: "single" }, parts: [] },
    { info: { role: "assistant", mode: "single", providerID: "openllamas", modelID: "openllamas/glm-5.3-flash" } },
  ]);
  return r.isSingle === true && r.pin === "glm-5.3-flash";
})());
t("single 空 agent + mode 字段 → 仍识别为单模型会话", (() => {
  const r = singleSessionInfoOf([
    { info: { role: "user", agent: "", mode: "single", model: { providerID: "openllamas", modelID: "glm-5.3-flash" } }, parts: [] },
  ]);
  return r.isSingle === true && r.pin === "glm-5.3-flash";
})());
t("session.get 行缺 agent、调用方已知 single → 强制注入 agent 后模型可提取", (() => {
  const data = { model: { providerID: "openllamas", id: "glm-5.3-flash" } };
  const r = singleSessionInfoOf([{ info: { ...data, agent: "single" } }]);
  return r.isSingle === true && r.pin === "glm-5.3-flash";
})());
t("普通会话 → 不钉扎", (() => {
  const r = singleSessionInfoOf([{ info: { role: "user", agent: "code", model: { providerID: "openllamas", modelID: "a" } } }]);
  return r.isSingle === false && r.pin === "" && r.routable === false;
})());
t("中途切走 single → 以最近用户消息为准，不误钉旧模型", (() => {
  const r = singleSessionInfoOf([
    { info: { role: "user", agent: "single", model: { providerID: "openllamas", modelID: "old" } } },
    { info: { role: "user", agent: "code", model: { providerID: "openllamas", modelID: "new" } } },
  ]);
  return r.isSingle === false && r.pin === "";
})());
t("最近用户消息缺 agent → 不翻更早 user 的 single 旧值", (() => {
  const withAssistant = singleSessionInfoOf([
    { info: { role: "user", agent: "single", model: { providerID: "openllamas", modelID: "old" } } },
    { info: { role: "user", model: { providerID: "openllamas", modelID: "new" } } },
    { info: { role: "assistant", agent: "code" } },
  ]);
  const withoutAssistant = singleSessionInfoOf([
    { info: { role: "user", agent: "single", model: { providerID: "openllamas", modelID: "old" } } },
    { info: { role: "user", model: { providerID: "openllamas", modelID: "new" } } },
  ]);
  const assistantAfterLatest = singleSessionInfoOf([
    { info: { role: "user", agent: "single", model: { providerID: "openllamas", modelID: "old" } } },
    { info: { role: "user", model: { providerID: "openllamas", modelID: "new" } } },
    { info: { role: "assistant", agent: "single", model: { providerID: "openllamas", modelID: "new" } } },
  ]);
  return withAssistant.isSingle === false && withAssistant.pin === "" &&
    withoutAssistant.isSingle === false && withoutAssistant.pin === "" &&
    assistantAfterLatest.isSingle === true && assistantAfterLatest.pin === "new" &&
    assistantAfterLatest.routable === true;
})());
t("非 openllamas provider → isSingle 但 pin 空（调用方须显式阻断，不混用配置模型）", (() => {
  const r = singleSessionInfoOf([
    { info: { role: "user", agent: "single", model: { providerID: "anthropic", modelID: "claude-x" } } },
  ]);
  return r.isSingle === true && r.pin === "" && r.routable === false && r.blocked === true;
})());
t("跨插件预算 source 常量一致（dual-review 产生方 === quality-gate 消费方）", (() => {
  const re = /const MANUAL_BUDGET_SOURCE\s*=\s*"([^"]+)"/;
  const a = fs.readFileSync(path.join(ROOT, "plugin", "dual-review.ts"), "utf8").match(re)?.[1];
  const b = fs.readFileSync(path.join(ROOT, "plugin", "quality-gate.ts"), "utf8").match(re)?.[1];
  return a === "dual-review.manual-budget" && b === a;
})());
t("manualReviewOutcome：完整审查头 + 通过才计补审；拒绝/失败/不通过均不计", (() => {
  const ok = { output: "## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n通过\n\n## 必须修复项\n无" };
  const failed = { output: "## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n不通过\n## 必须修复项\n- 修 X" };
  const inconclusive = { output: "## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n聚合输出无裁决段" };
  const refused = { output: "dual_review: 单模型会话的选定模型无法解析或不在 openllamas 网关，已拒绝本次审查。" };
  const oneWay = { output: "dual_review: 一路审查失败，无法裁决。幸存方原始结论：" };
  const noisy = { output: "前置噪音文本\n## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n通过\n\n## 必须修复项\n无" };
  const budgetExhausted = { output: JSON.stringify({ source: "dual-review.manual-budget", status: "budget_exhausted", scope: "subject", retryAfterMs: 1000, message: "停止主动复审" }) };
  const budgetPrefixed = { output: `tool result:\n${JSON.stringify({ source: "dual-review.manual-budget", status: "budget_exhausted", scope: "session-window", retryAfterMs: 2000, message: "停止主动复审" })}\n` };
  const budgetSuffix = { output: `prefix {noise}\n${JSON.stringify({ source: "dual-review.manual-budget", status: "budget_exhausted", scope: "global-window", retryAfterMs: 3000, message: "停止主动复审" })}\nend` };
  const budgetUnavailable = { output: JSON.stringify({ source: "dual-review.manual-budget", status: "budget_unavailable", scope: "invalid-session", retryAfterMs: 1000, message: "缺少会话标识" }) };
  const unknownJson = { output: JSON.stringify({ ok: true, status: "budget_exhausted" }) };
  const reviewQuotingBudget = { output: "## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n通过\n\n## 必须修复项\n无\n\n## 依据\n" + JSON.stringify({ source: "dual-review.manual-budget", status: "budget_exhausted", scope: "subject", retryAfterMs: 1000, message: "示例" }) };
  const reviewQuotingBudgetFail = { output: "## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n不通过\n\n## 必须修复项\n- 修 X\n\n" + JSON.stringify({ source: "dual-review.manual-budget", status: "budget_exhausted", scope: "subject", retryAfterMs: 1000, message: "示例" }) };
  const reviewQuotingBudgetPrefixed = { output: "tool result:\n## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n通过\n\n## 必须修复项\n无\n\n" + JSON.stringify({ source: "dual-review.manual-budget", status: "budget_exhausted", scope: "subject", retryAfterMs: 1000, message: "示例" }) };
  return manualReviewOutcome(ok) === "pass" && manualReviewOutcome(failed) === "fail" &&
    manualReviewOutcome(inconclusive) === "inconclusive" &&
    manualReviewOutcome(refused) === "invalid" && manualReviewOutcome(oneWay) === "invalid" &&
    manualReviewOutcome(noisy) === "invalid" &&
    manualReviewOutcome({ output: "" }) === "invalid" &&
    manualReviewOutcome(budgetExhausted) === "budget" &&
    manualReviewOutcome(budgetPrefixed) === "budget" &&
    manualReviewOutcome(budgetSuffix) === "budget" &&
    manualReviewOutcome(budgetUnavailable) === "invalid" &&
    manualReviewOutcome(unknownJson) === "invalid" &&
    manualReviewOutcome(reviewQuotingBudget) === "pass" &&
    manualReviewOutcome(reviewQuotingBudgetFail) === "fail" &&
    manualReviewOutcome(reviewQuotingBudgetPrefixed) === "invalid";
})());

// ── parseReviewVerdict ──
t("通过+必须修复项为空 → fail=false", (() => {
  const v = parseReviewVerdict("## 裁决\n通过 ✅\n\n## 必须修复项\n无");
  return v.fail === false && v.inconclusive === false;
})());
t("必须修复项为列表形态「- 无 / * none.」→ 空段不误判 fail", (() => {
  const a = parseReviewVerdict("## 裁决\n通过\n\n## 必须修复项\n- 无");
  const b = parseReviewVerdict("## 裁决\n通过\n\n## 必须修复项\n* none.");
  return a.fail === false && b.fail === false;
})());
t("必须修复项「无（理由）」带括号说明 → 空段不误判 fail", (() => {
  const v = parseReviewVerdict("## 裁决\n通过\n\n## 必须修复项\n无（本次无必修项）");
  return v.fail === false && v.inconclusive === false;
})());
t("必须修复项占位变体（无必须修复项/暂无/（无）/N/A/无需修改）→ 通过不被误判 FAIL", (() => {
  const variants = ["无必须修复项", "暂无必须修复项", "（无）", "N/A", "无需修改", "无新增必须修复项"];
  return variants.every((body) => {
    const v = parseReviewVerdict(`## 裁决\n通过\n\n## 必须修复项\n${body}`);
    return v.fail === false && v.inconclusive === false;
  });
})());
t("模板三选项整行回显 → 未作结论（inconclusive），不得默认 PASS", (() => {
  const v = parseReviewVerdict("## 裁决\n通过 / 有条件通过 / 不通过（三选一）\n\n## 必须修复项\n无");
  return v.fail === false && v.inconclusive === true;
})());
t("明确写出「不通过」（即使带三选一字样）→ fail=true", (() => {
  const v = parseReviewVerdict("## 裁决\n不通过（三选一）\n\n## 必须修复项\n无");
  return v.fail === true && v.inconclusive === false;
})());
t("裁决段未作结论（无通过/不通过）→ inconclusive 而非静默通过", (() => {
  const v = parseReviewVerdict("## 裁决\n模型认为基本可接受，细节见下。\n\n## 必须修复项\n无");
  return v.inconclusive === true && v.undecided === true && v.fail === false;
})());
t("硬条款字面量「无法裁决」+ 必须修复项无 → inconclusive 且 fail=false", (() => {
  const v = parseReviewVerdict("## 裁决\n无法裁决\n\n## 必须修复项\n无");
  return v.inconclusive === true && v.fail === false;
})());
t("否定式通过（未/不能/不予/无法/条件不满足）均不得误判 PASS", () =>
  ["未通过", "不能通过", "不予通过", "无法通过", "通过条件不满足"].every((word) => {
    const v = parseReviewVerdict(`## 裁决\n${word}\n\n## 必须修复项\n无`);
    return v.fail === true && v.inconclusive === false;
  }));
t("纯三选一模板（单行/多行）即使必修段为空也不可判，不得默认 PASS", () => {
  const one = parseReviewVerdict("## 裁决\n通过 / 有条件通过 / 不通过（三选一）\n\n## 必须修复项\n无");
  const many = parseReviewVerdict("## 裁决\n三选一\n通过\n不通过\n\n## 必须修复项\n无");
  return one.inconclusive === true && one.fail === false && many.inconclusive === true && many.fail === false;
});
t("通过但缺「必须修复项」段 → inconclusive（无法确认无残余）", (() => {
  const v = parseReviewVerdict("## 裁决\n通过");
  return v.inconclusive === true && v.missingFixSection === true && v.fail === false;
})());
t("回显选项且缺必修段 → inconclusive（无任何可信证据判通过）", (() => {
  const v = parseReviewVerdict("## 裁决\n三选一：① 通过 ② 不通过");
  return v.inconclusive === true && v.fail === false;
})());
t("裁决不通过 → fail=true", parseReviewVerdict("## 裁决\n不通过 ❌\n\n## 必须修复项\n无").fail === true);
t("裁决含糊但必修项非空 → fail 优先，不走 inconclusive 放行", (() => {
  const v = parseReviewVerdict("## 裁决\n尚无明确结论\n\n## 必须修复项\n- 修复鉴权绕过");
  return v.fail === true && v.inconclusive === false;
})());
t("必须修复项非空 → fail=true（即便裁决写通过）", parseReviewVerdict("## 裁决\n通过\n\n## 必须修复项\n- 修复空指针").fail === true);
t("无裁决段 → inconclusive（上游失败 fail-open）", parseReviewVerdict("dual_review: 正向模型失败").inconclusive === true);
t("裁决回显选项（三选一）时只看必须修复项段", parseReviewVerdict("## 裁决\n三选一：① 通过 ② 不通过\n\n## 必须修复项\n无").fail === false);
t("必须修复项段在 <details> 前截止", parseReviewVerdict("## 裁决\n通过\n\n## 必须修复项\n- 修 A\n<details><summary>细节</summary>").fixSection.includes("修 A"));
// dr-2026-11-23.1 新增段序兼容：裁决/必须修复项/建议改进项/对质与覆盖/依据。
// parseReviewVerdict 只认前两段，新增「对质与覆盖」「依据」不得污染 fixSection 或误判。
t("新段序：必须修复项段在「建议改进项」前截止（不吞后续段）", (() => {
  const v = parseReviewVerdict("## 裁决\n通过\n\n## 必须修复项\n- 修 A\n\n## 建议改进项\n- 改进 B\n\n## 对质与覆盖\n分歧裁决\n\n## 依据\n取舍");
  return v.fail === true && v.fixSection.includes("修 A") && !v.fixSection.includes("改进 B") && !v.fixSection.includes("分歧裁决");
})());
t("新段序：必须修复项为「无」+ 后续段非空 → fail=false", (() => {
  const v = parseReviewVerdict("## 裁决\n通过\n\n## 必须修复项\n无\n\n## 建议改进项\n- 改进 B\n\n## 对质与覆盖\n无分歧\n\n## 依据\n共识");
  return v.fail === false && v.inconclusive === false;
})());
t("新段序：裁决不通过仍 fail=true（新增段不影响裁决判定）",
  parseReviewVerdict("## 裁决\n不通过\n\n## 必须修复项\n- 修 A\n\n## 对质与覆盖\n分歧\n\n## 依据\n理由").fail === true);
// 2026-12-11 终审必修：审查输出新增「会话执行模型同模」「降级视角」等标记行，不得改变裁决解析；
// 单路失败的输出（无裁决段）必须仍判 inconclusive，由 quality-gate 失败阶梯收口。
t("裁决头/标注行（会话执行模型同模、降级复核）不污染解析", (() => {
  const text = [
    "## 双向审查裁决（p1 正向 × n1 反向 → agg 裁决）",
    "> 降级复核：反向 nblind→nvis2（至少一席使用 fallback，不计为完整三族独立交叉验证）",
    "> 会话执行模型同模（作者自审）：反向 deepseek-v4.1-flash-1017（与本次会话当前执行模型同模，该席结论不构成独立异源意见）",
    "> 同源复核：正向/反向均为 x（配置或回退后同源，不计为完全独立异源票）",
    "",
    "## 裁决",
    "通过",
    "",
    "## 必须修复项",
    "无",
  ].join("\n");
  const v = parseReviewVerdict(text);
  return v.fail === false && v.inconclusive === false;
})());
t("单路失败输出（一路审查失败，无法裁决）→ inconclusive", (() => {
  const text = [
    "dual_review: 一路审查失败，无法裁决。幸存方原始结论：",
    "反向失败（已试 3 个模型）：墙钟预算 480s 到期",
    "> 会话执行模型同模（作者自审）：反向 deepseek-v4.1-flash-1017（与本次会话当前执行模型同模，该席结论不构成独立异源意见）",
    "",
    "幸存方原始结论：正向无遗漏",
  ].join("\n");
  const v = parseReviewVerdict(text);
  return v.inconclusive === true && v.fail === false;
})());

// ── VERIFY_CMD_RE ──
t("npm test 命中", VERIFY_CMD_RE.test("npm test"));
t("npm run build 命中", VERIFY_CMD_RE.test("npm run build"));
t("npx tsc --noEmit 命中", VERIFY_CMD_RE.test("npx tsc --noEmit"));
  t("node scripts/test-x.mjs 命中", VERIFY_CMD_RE.test("node scripts/test-x.mjs"));
  t("node --experimental-strip-types scripts/test-x.mjs 命中（本仓 .ts 插件既定跑法）",
    VERIFY_CMD_RE.test("node --experimental-strip-types scripts/test-quality-gate.mjs"));
  t("node --import=./l.mjs scripts/test-x.mjs 命中（路径形 flag）",
    VERIFY_CMD_RE.test("node --import=./l.mjs scripts/test-x.mjs"));
  t("node --test 命中（无脚本路径的全目录跑法）", VERIFY_CMD_RE.test("node --test"));
  t("node flag 串不误放行非 test 脚本", !VERIFY_CMD_RE.test("node --experimental-strip-types scripts/deploy.mjs"));
t("git tag v1.0-test 不命中", !VERIFY_CMD_RE.test("git tag v1.0-test"));
t("echo verify-skipped 不算验证", !VERIFY_CMD_RE.test('echo "verify-skipped: 理由"'));
t("管道后半段 pytest 命中", VERIFY_CMD_RE.test("cd x && pytest tests/"));
t("多行命令换行后的 npm test 命中", VERIFY_CMD_RE.test("cd repo\nnpm test"));
t("多行命令 CRLF 后的 pytest 命中", VERIFY_CMD_RE.test("cd repo\r\npytest tests/"));

// ── HIGH_RISK_RE ──
t("文件名开头命中 auth.ts", HIGH_RISK_RE.test("auth.ts"));
t("目录段命中 src/auth/utils.ts", HIGH_RISK_RE.test("src/auth/utils.ts"));
t("目录段命中 src/order/query.ts", HIGH_RISK_RE.test("src/order/query.ts"));
t("仅前缀相似目录不命中 reorder", !HIGH_RISK_RE.test("src/reorder/utils.ts"));
t("仅前缀相似目录不命中 order-system", !HIGH_RISK_RE.test("src/order-system/utils.ts"));
t("普通文件不命中", !HIGH_RISK_RE.test("src/components/button.vue"));
t("README.md 不命中", !HIGH_RISK_RE.test("README.md"));
// 2026-10-16 收窄回归（kimi-k3 审查采纳项）
t("纯文档目录不命中 docs/auth/README.md（旧版误触发付费审查）", !HIGH_RISK_RE.test("docs/auth/README.md"));
t("纯文档目录不命中 docs/public/x.md", !HIGH_RISK_RE.test("docs/public/x.md"));
t("前缀延续文件名不命中 payload.ts（pay+load）", !HIGH_RISK_RE.test("src/utils/payload.ts"));
t("前缀延续文件名不命中 tokenizer.ts（token+izer）", !HIGH_RISK_RE.test("token" + "" + "izer.ts"));
t("完整复合词仍命中 authentication.ts（多关键词交替覆盖）", HIGH_RISK_RE.test("authentication.ts"));
t("分隔符复合文件名仍命中 order-query.py", HIGH_RISK_RE.test("order-query.py"));
t("分隔符复合文件名仍命中 auth.service.js", HIGH_RISK_RE.test("auth.service.js"));
t("已知取舍：camelCase 复合不再命中 authMiddleware.ts", !HIGH_RISK_RE.test("authMiddleware.ts"));
// 2026-10-16 dual_review 必修项③：复数词干 + 分隔符前缀复合（漏报面回收）
t("复数词干命中 tokens.ts", HIGH_RISK_RE.test("src/auth/tokens.ts") || HIGH_RISK_RE.test("tokens.ts"));
t("复数词干命中 sessions.ts", HIGH_RISK_RE.test("sessions.ts"));
t("复数词干命中 payments.ts", HIGH_RISK_RE.test("payments.ts"));
t("复数目录命中 migrations/x.ts（旧版收窄后漏报）", HIGH_RISK_RE.test("db/migrations/x.ts"));
t("分隔符前缀复合命中 my-authentication.ts（business 前缀）", HIGH_RISK_RE.test("src/core/my-authentication.ts"));
t("分隔符前缀复合命中 api_v2-payments.js", HIGH_RISK_RE.test("lib/api_v2-payments.js"));
t("字母前接复合不命中 border.ts（前接字母非分隔符）", !HIGH_RISK_RE.test("border.ts"));
t("字母前接复合不命中 borderline.ts", !HIGH_RISK_RE.test("borderline.ts"));
t("auth-utils.ts 混合分隔符复合仍命中", HIGH_RISK_RE.test("auth-utils.ts"));
t("multi-seg 复合仍命中 auth-service-impl.ts", HIGH_RISK_RE.test("auth-service-impl.ts"));

// ── 自身关键路径高风险（2026-12-30）：门禁/双审/安装器本身改动不得绕过自动审查 ──
const criticalHits = ["plugin/quality-gate.ts", "E:\\AI\\agent\\kilo-runtime\\plugin\\dual-review.ts", "lib/hx-client.ts", "scripts/runtime-guard.mjs", "install.ps1", "install.manifest", "db-maintain.sh", "kilo.json.tmpl", "provider/hx-failover/src/index.js"];
t("isHighRiskFile：自身关键路径/Windows 绝对路径/根级安装器全部命中", () => criticalHits.every((f) => isHighRiskFile(f)));
t("isHighRiskFile：其它项目泛 plugin/普通文件/相似后缀不误命中", () => ["other-project/plugin/foo.ts", "src/utils/helper.ts", "README.md", "plugin/quality-gate.ts.bak", "my-install.ps1", "scripts/random.mjs"].every((f) => !isHighRiskFile(f)));
t("SELF_CRITICAL_RE：仓库内任意层级路径段命中", () => SELF_CRITICAL_RE.test("E:/AI/agent/kilo-runtime/scripts/kilo-maintenance.ps1"));
// ── exitCodeOf：退出码三段契约防御 ──
t("exitCodeOf：output.exitCode 显式字段", exitCodeOf({ exitCode: 1 }) === 1);
t("exitCodeOf：output.exit 显式字段", exitCodeOf({ exit: 0 }) === 0);
t("exitCodeOf：metadata 降级", exitCodeOf({ metadata: { exit: 2 } }) === 2);
t("exitCodeOf：结果文本解析（失败形态，独占一行）", exitCodeOf({ output: "oops\nExit code: 1" }) === 1);
t("exitCodeOf：描述性文本不误采（Expected exit code: 0）", exitCodeOf({ output: "Expected exit code: 0\n" }) === undefined);
t("exitCodeOf：纯字符串 output 也解析", exitCodeOf("Exit code: 2") === 2);
t("exitCodeOf：成功无退出信息 → undefined（降级旧口径）", exitCodeOf({ output: "all tests passed" }) === undefined);
t("exitCodeOf：output 缺失 → undefined", exitCodeOf(null) === undefined);

// ── exitMasked：退出码遮蔽形态 ──
t("exitMasked：|| true 遮蔽", exitMasked("npm test || true") === true);
t("exitMasked：|| exit 0 遮蔽", exitMasked("npm test || exit 0") === true);
t("exitMasked：|| exit 1 传播失败不遮蔽", exitMasked("npm test || exit 1") === false);
t("exitMasked：|| echo ok 遮蔽", exitMasked('npm test || echo "ok"') === true);
t("exitMasked：|| false 不遮蔽（false 保留失败退出码）", exitMasked("npm test || false") === false);
t("exitMasked：; echo ok 遮蔽（分号尾段以成功命令开头）", exitMasked("npm test; echo done") === true);
t("exitMasked：; true && deploy 遮蔽（验证后接可能成功退出尾段，失败被吞）", exitMasked("npm test; true && deploy") === true);
t("exitMasked：; true && echo ok 遮蔽（尾段 && 接成功命令）", exitMasked("npm test; true && echo ok") === true);
t("exitMasked：中间分号段成功但尾段非成功不遮蔽", exitMasked("echo start; true; npm test") === false);
t("exitMasked：非透传管道遮蔽（cat/tee 类已豁免）", exitMasked("npm test | node check.js") === true);
t("exitMasked：grep 会改写退出码（匹配与否）→ 不豁免", exitMasked("npm test | grep pattern") === true);
t("exitMasked：pipefail 字样出现在 echo 文本不豁免", exitMasked('echo "no pipefail"; npm test | node x.js') === true);
t("exitMasked：tee 无 pipefail 不豁免（后段退出码不代表前段成功）", exitMasked("npm test | tee out.log") === true);
t("exitMasked：head 无 pipefail 不豁免", exitMasked("npm test 2>&1 | head -50") === true);
t("exitMasked：多段透传管道无 pipefail 不豁免", exitMasked("npm test | head -50 | sort") === true);
t("exitMasked：显式 pipefail 下 tee/head 不遮蔽", exitMasked("set -o pipefail && npm test | tee out.log | head -50") === false);
t("exitMasked：非透传后段仍遮蔽", exitMasked("npm test | weird-cmd") === true);
t("exitMasked：透传后跟非透传段仍遮蔽", exitMasked("npm test | tee a.log | weird-cmd") === true);
t("exitMasked：pipefail 管道不遮蔽", exitMasked("set -o pipefail && npm test | cat") === false);
t("exitMasked：&& 不吞码（不得误标）", exitMasked("cd x && npm test && echo done") === false);
t("exitMasked：普通验证命令不遮蔽", exitMasked("npm test") === false);
t("exitMasked：行尾悬挂 ||", exitMasked("npm test ||") === true);
// 2026-12-23 查漏：换行分隔尾段、set +o pipefail（关闭）、引号内 pipefail 文本、管道之后 set
t("exitMasked：换行尾段 echo ok 遮蔽", exitMasked("npm test\necho ok") === true);
t("exitMasked：换行尾段 npm test 不遮蔽", exitMasked("echo start\nnpm test") === false);
t("exitMasked：&& 续行非成功尾段不遮蔽", exitMasked("npm test &&\necho ok") === false);
t("exitMasked：分号+换行尾段 echo 遮蔽", exitMasked("npm test;\necho ok") === true);
t("exitMasked：set +o pipefail 关闭 pipefail 仍遮蔽", exitMasked("set +o pipefail; npm test | tee out.log") === true);
t("exitMasked：引号内 set -o pipefail 不豁免", exitMasked('echo "set -o pipefail"; npm test | tee out.log') === true);
t("exitMasked：set -euo pipefail 合并旗标豁免", exitMasked("set -euo pipefail; npm test | tee out.log") === false);
t("exitMasked：pipefail 在管道之后设置不豁免", exitMasked("npm test | tee out.log; set -o pipefail") === true);
t("exitMasked：管道后关闭 pipefail 的后续管道仍遮蔽", exitMasked("set -o pipefail; false | true; set +o pipefail; false | true") === true);
t("exitMasked：单引号内无反斜杠转义（'x\\' 闭合后管道必须可识别）", exitMasked("printf 'x\\'; false | true; printf 'ok'") === true);

// ── 2026-12-25 查漏（glm A1/B5）：Windows 包装命令识别 + Select-Object -Last 白名单 ──
t("isVerifyCmd：run-all-tests.mjs（含反斜杠路径）识别为验证", () => {
  return isVerifyCmd("node scripts/run-all-tests.mjs") === true
    && isVerifyCmd("node scripts\\run-all-tests.mjs") === true;
});
t("isVerifyCmd：run_all_tests / foo-test 命名识别，contest/latest 不误识别", () => {
  return isVerifyCmd("node scripts/run_all_tests.mjs") === true
    && isVerifyCmd("node scripts/foo-test.mjs") === true
    && isVerifyCmd("node scripts/contest.mjs") === false
    && isVerifyCmd("node scripts/latest.mjs") === false;
});
t("isVerifyCmd：PowerShell & 引号可执行路径识别（node.exe）", () => {
  return isVerifyCmd('& "C:\\Users\\hzhb\\AppData\\Local\\hermes\\node\\node.exe" --experimental-strip-types scripts/test-quality-gate.mjs') === true
    && isVerifyCmd('& "C:\\Users\\hzhb\\AppData\\Local\\hermes\\node\\node.exe" --version') === false;
});
t("isVerifyCmd：嵌套 bash -c 单/双引号内验证命令识别", () => {
  return isVerifyCmd('& "C:\\Program Files\\Git\\bin\\bash.exe" -c "cd /e/AI/agent/kilo-runtime && node scripts/test-x.mjs"') === true
    && isVerifyCmd("& 'C:\\Program Files\\Git\\bin\\bash.exe' -c 'cd /e/AI/agent/kilo-runtime && node scripts/run-all-tests.mjs'") === true
    && isVerifyCmd('bash -c "node scripts/test-x.mjs"') === true
    && isVerifyCmd('bash -c "echo npm test"') === false;
});
t("isVerifyCmd：引号内 commit 文本/echo 文本不误放行（包装归一限引号外命令位）", () => {
  return isVerifyCmd('git commit -m "docs; node scripts/test-x.mjs"') === false
    && isVerifyCmd("git commit -m 'fix; bash -c \"node scripts/test-x.mjs\"'") === false
    && isVerifyCmd("echo \"bash -c 'node scripts/test-x.mjs'\"") === false;
});
t("exitMasked：包装命令内 || true 遮蔽仍识别", () => {
  return exitMasked('& "C:\\Program Files\\Git\\bin\\bash.exe" -c "node scripts/test-x.mjs || true"') === true
    && exitMasked('& "C:\\Program Files\\Git\\bin\\bash.exe" -c "cd x && node scripts/test-x.mjs"') === false;
});
t("exitMasked：PowerShell & 调用验证命令不被误判为后台 & 遮蔽", () => {
  return exitMasked('& "C:\\Users\\hzhb\\AppData\\Local\\hermes\\node\\node.exe" scripts/test-x.mjs') === false
    && exitMasked('& "C:\\Program Files\\Git\\bin\\bash.exe" -c "node scripts/run-all-tests.mjs"') === false;
});
t("exitMasked：Select-Object -Last 透传尾段豁免（实测保留 $LASTEXITCODE）", () => {
  return exitMasked("node scripts/test-x.mjs | Select-Object -Last 5; exit $LASTEXITCODE") === false
    && exitMasked("node scripts/test-x.mjs 2>&1 | Select-Object -Last 5; exit $LASTEXITCODE") === false
    && exitMasked('& "C:\\node\\node.exe" scripts/test-x.mjs | Select-Object -Last 5; exit $LASTEXITCODE') === false;
});
t("exitMasked：Select-Object -First 仍遮蔽（提前截断丢 $LASTEXITCODE）", () => {
  return exitMasked("node scripts/test-x.mjs | Select-Object -First 5; exit $LASTEXITCODE") === true
    && exitMasked("node scripts/test-x.mjs | Select-Object -Last 5 -First 1; exit $LASTEXITCODE") === true;
});
t("outputShowsFailure：零失败/普通文本不误报，真实失败摘要命中", () => {
  return outputShowsFailure("28 passed, 0 failed, 0 skipped / 28 total") === false
    && outputShowsFailure("144 passed, 0 failed\n(node) ExperimentalWarning") === false
    && outputShowsFailure("0 failing") === false
    && outputShowsFailure("exit 1 且无 FAIL") === false
    && outputShowsFailure("ℹ fail 1\nℹ pass 2") === true
    && outputShowsFailure("# fail 2") === true
    && outputShowsFailure("not ok 1 - x") === true
    && outputShowsFailure("26 passed, 1 failed") === true
    && outputShowsFailure("1 failing") === true
    && outputShowsFailure("FAIL\n") === true
    && outputShowsFailure("FAIL provider/x.test.mjs") === true
    && outputShowsFailure("FAIL: bad") === true;
});
t("npxInvocation：本地 typescript/eslint 入口优先 process.execPath，缺失回退 npx（Windows 经 cmd）", (() => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-npx-"));
  try {
    const tsc = path.join(tmp, "node_modules", "typescript", "bin", "tsc");
    const eslint = path.join(tmp, "node_modules", "eslint", "bin", "eslint.js");
    fs.mkdirSync(path.dirname(tsc), { recursive: true });
    fs.mkdirSync(path.dirname(eslint), { recursive: true });
    fs.writeFileSync(tsc, "console.log('tsc')");
    fs.writeFileSync(eslint, "console.log('eslint')");
    const a = npxInvocation(["tsc", "--noEmit", "--pretty", "false"], tmp);
    const b = npxInvocation(["eslint", "--version"], tmp);
    const empty = path.join(tmp, "empty");
    fs.mkdirSync(empty);
    const c = npxInvocation(["tsc", "--version"], empty);
    const localOk = a.cmd === process.execPath && a.local === true
      && a.args[0] === tsc && a.args.includes("--noEmit")
      && b.cmd === process.execPath && b.local === true && b.args[0] === eslint;
    const fallbackOk = process.platform === "win32"
      ? c.local === false && /cmd/i.test(c.cmd) && c.args.join(" ").includes("npx tsc --version")
      : c.local === false && c.cmd === "npx" && c.args.join(" ") === "tsc --version";
    return localOk && fallbackOk;
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { }
  }
})());

// ── hasVerified / verifyFailureOf：结果实证判定 ──
const mk = (commands, codeEditV) => ({ commands, codeEditV });
{
  const s = mk([], 4);
  s.reviewPending = { editVersion: 4, codeEditV: 4, verdictLine: "不通过", fixSection: "- 修复 X/Y 回归" };
  await mod._export.requireUnreviewedAcceptance(s, () => {}, 4, "单模型选定模型无法路由");
  t("requireUnreviewedAcceptance：覆盖旧 FAIL 前保留具体残余项",
    s.reviewPending?.kind === "unreviewed" &&
    (s.degradations ?? []).some((d) => String(d).includes("覆盖前轮 FAIL")) &&
    (s.degradations ?? []).some((d) => String(d).includes("修复 X/Y 回归")));

  const started = Date.now();
  let timeoutMessage = "";
  try { await mod._export.withSessionTimeout(new Promise(() => {}), 20, "session.get"); }
  catch (e) { timeoutMessage = String(e?.message ?? e); }
  t("withSessionTimeout：本地 session Promise 挂死时按时拒绝",
    timeoutMessage.includes("session.get timeout(20ms)") && Date.now() - started < 1000);

  const { settleReviewOutcome, settleReviewError } = mod._export;
  const sStale = mk([], 1);
  Object.assign(sStale, { reviewGen: 8, dualReviewed: false, reviewPending: null, reviewCache: null, reviewFailedCount: 0 });
  await settleReviewOutcome(sStale, "## 裁决\n通过\n\n## 必须修复项\n无", "stale-pass", null, 1, 7);
  t("过期审查结算（generation 不匹配）不得写入 PASS 状态",
    sStale.dualReviewed === false && sStale.reviewCache === null && sStale.reviewPending === null);
  const eStale = mk([], 1);
  Object.assign(eStale, { reviewGen: 8, dualReviewed: false, reviewPending: null, reviewFailedCount: 0 });
  await settleReviewError(eStale, new Error("stale"), null, 1, 7);
  t("过期执行异常结算不得写入失败/阻断状态",
    eStale.dualReviewed === false && eStale.reviewFailedCount === 0 && eStale.reviewPending === null);
}
t("跑赢：末次代码编辑后 exit 0", hasVerified(mk([{ cmd: "npm test", exit: 0, editV: 1 }], 1)) === true);
t("未验证：验证命令 exit 非 0", hasVerified(mk([{ cmd: "npm test", exit: 1, editV: 1 }], 1)) === false);
t("失败可查：exit 非 0 → verifyFailureOf 命中", (() => {
  const f = verifyFailureOf(mk([{ cmd: "npm test", exit: 1, editV: 1 }], 1));
  return f && f.exit === 1 && f.cmd === "npm test";
})());
t("旧版本失败不回注：失败后又改代码（未重跑）→ verifyFailureOf 为 null", verifyFailureOf(mk([{ cmd: "npm test", exit: 1, editV: 1 }], 2)) === null);
t("过时验证：测试通过后又改代码 → 不算跑赢", hasVerified(mk([{ cmd: "npm test", exit: 0, editV: 1 }], 2)) === false);
t("先失败后修好：最后一次是 exit 0 → 跑赢", hasVerified(mk([{ cmd: "npm test", exit: 1, editV: 1 }, { cmd: "npm test", exit: 0, editV: 2 }], 2)) === true);
t("先通过后修坏（可信失败在通过之后）→ 不算跑赢", hasVerified(mk([{ cmd: "npm test", exit: 0, editV: 1 }, { cmd: "npm test", exit: 1, editV: 1 }], 1)) === false);
t("成功验证在后、遮蔽命令更后 → 仍算跑赢（遮蔽非可信负证据）", hasVerified(mk([{ cmd: "npm test", exit: 0, editV: 1 }, { cmd: "npm test || true", exit: 0, editV: 1 }], 1)) === true);
t("遮蔽成功不算跑赢：npm test || true", hasVerified(mk([{ cmd: "npm test || true", exit: 0, editV: 1 }], 1)) === false);
t("exit 未知：不算跑赢（降级旧口径由 hasRanVerify 兜底）", hasVerified(mk([{ cmd: "npm test", exit: undefined, editV: 1 }], 1)) === false);
t("exit 未知：不算失败（不误杀）", verifyFailureOf(mk([{ cmd: "npm test", exit: undefined, editV: 1 }], 1)) === null);
// 2026-10-16 层 2 绕过修复：遮蔽形态的 exit 0 不得作为降级放行依据（失败套件沿
// fail-open 分支交付的真漏洞）——hasRanVerify 现在跳过「exit 已知且遮蔽」的验证命令
t("hasRanVerify 对象形态导出存在并可调（API 契约）", typeof mod._export.hasRanVerify === "function");
t("遮蔽验证（exit 0 已知）不再降级放行：hasRanVerify=false", (() => {
  const { hasRanVerify } = mod._export;
  return hasRanVerify(mk([{ cmd: "npm test || true", exit: 0, editV: 1 }], 1)) === false;
})());
t("exit 未知且未遮蔽：仍降级放行（hasRanVerify=true，不误杀）", (() => {
  const { hasRanVerify } = mod._export;
  return hasRanVerify(mk([{ cmd: "npm test", exit: undefined, editV: 1 }], 1)) === true;
})());
t("旧版本验证不再降级放行新代码（unknown/字符串均不算当前版本）", (() => {
  const { hasRanVerify } = mod._export;
  return hasRanVerify(mk([{ cmd: "npm test", exit: undefined, editV: 1 }], 2)) === false
    && hasRanVerify(mk(["npm test"], 1)) === false;
})());
t("遮蔽在前、正常验证在后：以正常验证为准放行", (() => {
  const { hasRanVerify } = mod._export;
  return hasRanVerify(mk([{ cmd: "npm test || true", exit: 0, editV: 1 }, { cmd: "npm test", exit: 0, editV: 1 }], 1)) === true;
})());
// 查漏补缺二轮（2026-10-16）：遮蔽判定不问记录形态/exit——原实现只挡「对象+exit 已知+遮蔽」，
// 遮蔽命令以 exit 未知（契约落空）或旧字符串形态记录时仍作为降级放行依据
t("遮蔽+exit 未知（契约落空）不再降级放行", (() => {
  const { hasRanVerify } = mod._export;
  return hasRanVerify(mk([{ cmd: "npm test || true", exit: undefined, editV: 1 }], 1)) === false;
})());
t("遮蔽+旧字符串形态不再降级放行", (() => {
  const { hasRanVerify } = mod._export;
  return hasRanVerify(mk(["npm test || true"], 1)) === false;
})());
t("旧形态纯字符串（升级前记录）：不算跑赢不算失败", (() => {
  const s = mk(["npm test"], 1);
  return hasVerified(s) === false && verifyFailureOf(s) === null;
})());
// 2026-12-25 查漏 B4：exit 未知且输出命中失败标记 → 判明确失败，不得走 hasRanVerify 降级放行
t("exit 未知 + 失败输出标记：不算跑赢也不算跑过，verifyFailureOf 回注 exit=unknown", (() => {
  const s = mk([{ cmd: "node scripts/test-x.mjs", exit: undefined, editV: 1, failedText: true }], 1);
  const f = verifyFailureOf(s);
  return hasVerified(s) === false && hasRanVerify(s) === false && f && f.exit === "unknown" && f.cmd.includes("test-x");
})());
t("exit 未知失败标记：旧版本不改写当前结果，且新鲜通过后出现仍推翻跑赢", (() => {
  const stale = mk([{ cmd: "npm test", exit: undefined, editV: 1, failedText: true }], 2);
  const afterPass = mk([
    { cmd: "npm test", exit: 0, editV: 1 },
    { cmd: "npm test", exit: undefined, editV: 1, failedText: true },
  ], 1);
  return verifyFailureOf(stale) === null && hasRanVerify(stale) === false && hasVerified(afterPass) === false;
})());
t("rememberCommand：failedText 仅在 true 时落库，并参与 hasRanVerify 拒绝", (() => {
  const s = { commands: [], exitContractWarned: true };
  rememberCommand(s, "node scripts/test-x.mjs", undefined, 2, true);
  rememberCommand(s, "node scripts/test-x.mjs", 0, 2);
  const st = { commands: s.commands, codeEditV: 2 };
  return s.commands[0].failedText === true && !("failedText" in s.commands[1])
    && hasRanVerify(st) === true && hasVerified(st) === true;
})());
// 2026-12-25 查漏 A1：background_process 验证记账（exit 未知降级，失败标记拦截，启动版本绑定）
t("background_process：start/status running 不记账，logs exited 才入池且绑定启动时 editV", (() => {
  const s = { commands: [], codeEditV: 2, exitContractWarned: true };
  backgroundVerifyUpdate(s, { action: "start", command: "node scripts/test-x.mjs" }, {
    output: "id: bgp_1\nstatus: running\ncommand: node scripts/test-x.mjs", metadata: { processID: "bgp_1", status: "running" },
  });
  const running = s.commands.length === 0 && s.bgProcesses.get("bgp_1")?.editV === 2;
  backgroundVerifyUpdate(s, { action: "status", id: "bgp_1" }, {
    output: "id: bgp_1\nstatus: exited", metadata: { processID: "bgp_1", status: "exited" },
  });
  const statusOnly = s.commands.length === 0;
  backgroundVerifyUpdate(s, { action: "logs", id: "bgp_1" }, {
    output: "28 passed, 0 failed, 0 skipped / 28 total", metadata: { processID: "bgp_1", status: "exited" },
  });
  const logs = s.commands.length === 1 && s.commands[0].cmd === "node scripts/test-x.mjs"
    && s.commands[0].exit === undefined && s.commands[0].editV === 2 && !s.commands[0].failedText;
  backgroundVerifyUpdate(s, { action: "logs", id: "bgp_1" }, {
    output: "28 passed, 0 failed, 0 skipped / 28 total", metadata: { processID: "bgp_1", status: "exited" },
  });
  const dedup = s.commands.length === 1;
  const ranAt2 = hasRanVerify({ commands: s.commands, codeEditV: 2 }) === true;
  const staleAfterEdit = hasRanVerify({ commands: s.commands, codeEditV: 3 }) === false;
  return running && statusOnly && logs && dedup && ranAt2 && staleAfterEdit;
})());
t("background_process：logs exited 输出命中失败标记 → failedText 拦截并回注 exit=unknown", (() => {
  const s = { commands: [], codeEditV: 1, exitContractWarned: true };
  backgroundVerifyUpdate(s, { action: "start", command: "node scripts/run-all-tests.mjs" }, {
    output: "id: bgp_2\nstatus: running", metadata: { processID: "bgp_2", status: "running" },
  });
  backgroundVerifyUpdate(s, { action: "logs", id: "bgp_2" }, {
    output: "27 passed, 1 failed, 0 skipped / 28 total", metadata: { processID: "bgp_2", status: "exited" },
  });
  const st = { commands: s.commands, codeEditV: 1 };
  const f = verifyFailureOf(st);
  return s.commands.length === 1 && s.commands[0].failedText === true
    && hasRanVerify(st) === false && f && f.exit === "unknown";
})());
t("background_process：monitor exited 记账，未 exited/非验证命令/无追踪 id 不记账", (() => {
  const s = { commands: [], codeEditV: 4, exitContractWarned: true };
  backgroundVerifyUpdate(s, { action: "monitor", command: "node scripts/test-x.mjs" }, {
    output: "28 passed, 0 failed", metadata: { processID: "bgp_3", status: "running" },
  });
  const runningSkip = s.commands.length === 0;
  backgroundVerifyUpdate(s, { action: "monitor", command: "node scripts/test-x.mjs" }, {
    output: "28 passed, 0 failed", metadata: { processID: "bgp_3", status: "exited" },
  });
  const mon = s.commands.length === 1 && s.commands[0].editV === 4;
  backgroundVerifyUpdate(s, { action: "logs", id: "bgp_unknown" }, {
    output: "28 passed, 0 failed", metadata: { processID: "bgp_unknown", status: "exited" },
  });
  backgroundVerifyUpdate(s, { action: "logs", id: "bgp_4" }, {
    output: "id: bgp_4\ncommand: echo hi\nstatus: exited", metadata: { processID: "bgp_4", status: "exited" },
  });
  backgroundVerifyUpdate(s, { action: "stop", id: "bgp_1" }, {
    output: "stopped", metadata: { processID: "bgp_1", status: "exited" },
  });
  return runningSkip && mon && s.commands.length === 1;
})());
t("无代码编辑（codeEditV=0）：验证不判跑赢", hasVerified(mk([{ cmd: "npm test", exit: 0, editV: 0 }], 0)) === false);
t("编辑后只改文档不作废验证", (() => {
  // editV 只数代码文件：验证后 model 改了 README（editVersion+1 但 codeEditV 不变）
  return hasVerified(mk([{ cmd: "npm test", exit: 0, editV: 1 }], 1)) === true;
})());

// ── 逃生门标记（commands 已对象化，标记必须从 cmd 文本里找——曾整体失效的真 bug） ──
t("hasSkipMarker：对象形态命令命中 verify-skipped", hasSkipMarker(mk([{ cmd: 'echo "verify-skipped: 无测试环境"' }])) === true);
t("hasSkipMarker：旧形态纯字符串仍兼容", hasSkipMarker(mk(["echo verify-skipped: x"])) === true);
t("hasSkipMarker：无关命令不误报", hasSkipMarker(mk([{ cmd: "npm test" }])) === false);
t("hasSkipMarker：2026-10-16 收紧——非 echo 动词位查字面量不获跳过", hasSkipMarker(mk([{ cmd: "grep verify-skipped: plugin/" }])) === false);
t("hasSkipMarker：管道后段 echo 标记仍命中", hasSkipMarker(mk([{ cmd: 'cat log | echo verify-skipped: x' }])) === true);
t("hasAcceptMarker：对象形态命令命中 review-accepted", hasAcceptMarker(mk([{ cmd: 'echo "review-accepted: 残余风险可接受"' }])) === true);
t("hasAcceptMarker：旧形态纯字符串仍兼容", hasAcceptMarker(mk(["echo review-accepted: x"])) === true);
t("hasAcceptMarker：无关命令不误报", hasAcceptMarker(mk([{ cmd: "npm test" }])) === false);
t("hasAcceptMarker：2026-10-16 收紧——rg 查字面量不获接受语义", hasAcceptMarker(mk([{ cmd: "rg review-accepted" }])) === false);
// 逃生门按代码版本生效（2026-12-11）：一次 echo 不得豁免后续任意改动。
t("逃生标记：skip/accept 同版本有效，新代码版本失效", () => {
  const skip = { cmd: "echo verify-skipped: 当前无环境", editV: 2 };
  const accept = { cmd: "echo review-accepted: 当前残余", editV: 2 };
  return hasSkipMarker(mk([skip], 2)) === true && hasAcceptMarker(mk([accept], 2)) === true
    && hasSkipMarker(mk([skip], 3)) === false && hasAcceptMarker(mk([accept], 3)) === false;
});
t("逃生标记：代码编辑后无版本记录不获豁免；纯文档编辑不推进 codeEditV 仍可沿用", () => {
  const legacySkip = mk(["echo verify-skipped: old"], 2);
  const legacyAccept = mk([{ cmd: "echo review-accepted: old" }], 2);
  return hasSkipMarker(legacySkip) === false && hasAcceptMarker(legacyAccept) === false
    && hasSkipMarker(mk([{ cmd: "echo verify-skipped: same", editV: 2 }], 2)) === true;
});
t("verificationDue：无清单/全 cancelled 场景只看当前验证，不信旧测试或旧 skip", () => {
  const cases = [
    [mk([], 1), true], // 从未验证
    [mk([{ cmd: "npm test", exit: 0, editV: 1 }], 2), true], // 旧通过
    [mk([{ cmd: "npm test", exit: 1, editV: 2 }], 2), true], // 当前失败
    [mk([{ cmd: "npm test || true", exit: 0, editV: 2 }], 2), true], // 遮蔽
    [mk([{ cmd: "echo verify-skipped: old", editV: 1 }], 2), true], // 旧跳过
    [mk([{ cmd: "npm test", exit: 0, editV: 2 }], 2), false], // 当前通过
    [mk([{ cmd: "npm test", exit: undefined, editV: 2 }], 2), false], // 当前 unknown 保持降级
    [mk([{ cmd: "echo verify-skipped: current", editV: 2 }], 2), false], // 当前显式跳过
    [mk([], 0), false], // 无代码编辑
  ];
  return cases.every(([s, want]) => verificationDue(s) === want);
});

// ── 层 3 异步化结算（2026-10-16）：settleReviewOutcome / settleReviewError ──
// 后台结算路径（output=null）必须不抛（console.error 兜底）；状态迁移与同步路径同构。
{
  const { settleReviewOutcome, settleReviewError } = mod._export;
  const sfail = mk([], 1);
  sfail.reviewPending = null; sfail.reviewCache = null; sfail.reviewRounds = 0;
  await settleReviewOutcome(sfail, "## 裁决\n不通过\n\n## 必须修复项\n- X 缺测试", "key-fail", null);
  t("settleReviewOutcome：fail 裁决 → reviewPending+轮次+1（缓存不写入：防失败固化+阶梯计数被吞）",
    sfail.reviewPending?.fixSection === "- X 缺测试" && sfail.reviewRounds === 1 && sfail.reviewCache === null);
  const spass = mk([], 2);
  spass.reviewPending = { editVersion: 1, verdictLine: "x", fixSection: "y" };
  spass.dualReviewed = false; spass.reviewFailedCount = 3; spass.reviewRounds = 1;
  await settleReviewOutcome(spass, "## 裁决\n通过\n\n## 必须修复项\n无", "key-pass", null);
  t("settleReviewOutcome：pass 裁决 → dualReviewed+计数清零+缓存写入（仅 pass 写）",
    spass.dualReviewed === true && spass.dualReviewedAtCodeEditV === 2 && spass.reviewPending === null && spass.reviewFailedCount === 0 && spass.reviewCache?.key === "key-pass");
  t("settleReviewOutcome：pass 清零轮次（失败链计数不跨闭环累积，防早撞上限放行）",
    spass.reviewRounds === 0);
  t("settleReviewOutcome：pass 终态同点清 failedAt + 写 outcome=pass（终审必修①）",
    spass.reviewFailedAtCodeEditV === 0 && spass.reviewLastOutcome === "pass");
  const sdeg = mk([], 1);
  sdeg.reviewPending = null; sdeg.reviewRounds = 0; sdeg.reviewCache = null;
  await settleReviewOutcome(sdeg, "## 裁决\n通过\n\n> 降级复核：正向 minimax-m3.1-flash→kimi-k3.1-pro", "key-deg", null);
  t("settleReviewOutcome：降级复核结论入账（不计完整异源）",
    (sdeg.degradations ?? []).some((d) => d.includes("降级复核")));
  const sinc = mk([], 1);
  sinc.reviewPending = null; sinc.reviewRounds = 0; sinc.reviewCache = null;
  await settleReviewOutcome(sinc, "裁决不可解析", "key-inc", null);
  t("settleReviewOutcome：inconclusive → fail-open 放行+失败记账（缓存不写入）",
    sinc.dualReviewed === true && sinc.reviewPending === null && sinc.reviewFailedCount === 1 && sinc.reviewCache === null);
  t("settleReviewOutcome：inconclusive 终态 outcome=fail（终审必修①）", sinc.reviewLastOutcome === "fail");
  const serr = mk([], 1);
  serr.reviewPending = null; serr.reviewFailedCount = 0;
  await settleReviewError(serr, new Error("boom"), null);
  t("settleReviewError：无前轮残余 → 记账放行不抛",
    serr.dualReviewed === true && serr.reviewFailedCount === 1);
  t("settleReviewError：执行异常终态 outcome=fail（与 inconclusive 同点原子共写）", serr.reviewLastOutcome === "fail");
  t("hasRealFixPending：仅普通 FAIL pending 的具体条目计残余；占位/unreviewed/review-budget/空不计",
    hasRealFixPending({ reviewPending: { fixSection: "- 修 X" } }) === true &&
    hasRealFixPending({ reviewPending: { kind: "fail", fixSection: "- 修 X" } }) === true &&
    hasRealFixPending({ reviewPending: { kind: "unreviewed", fixSection: "- 修 X" } }) === false &&
    hasRealFixPending({ reviewPending: { kind: "review-budget", fixSection: "- 预算耗尽" } }) === false &&
    hasRealFixPending({ reviewPending: { fixIsPlaceholder: true, fixSection: "未提取到具体必须修复项" } }) === false &&
    hasRealFixPending({ reviewPending: { fixSection: "", fixSectionFull: "- 完整清单" } }) === true &&
    hasRealFixPending({ reviewPending: { fixSection: "  " } }) === false &&
    hasRealFixPending({}) === false);
  const sBudgetInc = mk([], 2);
  sBudgetInc.reviewRounds = 1;
  sBudgetInc.reviewPending = { kind: "review-budget", editVersion: 0, codeEditV: 2, fixSection: "预算耗尽" };
  await settleReviewOutcome(sBudgetInc, "裁决不可解析", "key-budget-inc", null);
  t("inconclusive 不把 review-budget 状态说明沉淀为前轮残余",
    !(sBudgetInc.degradations ?? []).some((d) => String(d).includes("前轮残余未确认修复")));
  const sBudgetErr = mk([], 3);
  sBudgetErr.reviewRounds = 1;
  sBudgetErr.reviewPending = { kind: "review-budget", editVersion: 0, codeEditV: 3, fixSection: "预算耗尽" };
  await settleReviewError(sBudgetErr, new Error("boom"), null);
  t("执行异常不把 review-budget 状态说明沉淀为前轮残余",
    !(sBudgetErr.degradations ?? []).some((d) => String(d).includes("前轮残余必须修复项未确认修复")));
  const sBudgetReq = mk([], 4);
  sBudgetReq.reviewPending = { kind: "review-budget", editVersion: 0, codeEditV: 4, fixSection: "预算耗尽" };
  const reqFb = [];
  await mod._export.requireUnreviewedAcceptance(sBudgetReq, (t) => reqFb.push(t), 4, "测试未审");
  t("requireUnreviewedAcceptance 覆盖 review-budget 时不计作覆盖前轮 FAIL",
    !(sBudgetReq.degradations ?? []).some((d) => String(d).includes("覆盖前轮 FAIL")) &&
    sBudgetReq.reviewPending?.kind === "unreviewed");
}
{
  // 2026-10-27 fail-open 收口：连续第 2 次不可解析/执行异常不再静默放行，
  // 必须留下 reviewPending 让 before 钩子阻断到 review-accepted/人工补审。
  const { settleReviewOutcome, settleReviewError } = mod._export;
  const sinc2 = mk([], 7);
  sinc2.editVersion = 7; sinc2.reviewPending = null; sinc2.reviewRounds = 0;
  sinc2.reviewCache = null; sinc2.reviewFailedCount = 1;
  await settleReviewOutcome(sinc2, "裁决不可解析", "key-inc2", null);
  t("连续第 2 次 inconclusive → 阻断性 reviewPending（要求显式接受）",
    sinc2.reviewFailedCount === 2 && sinc2.dualReviewed === true &&
    sinc2.reviewPending?.kind === "unreviewed" && sinc2.reviewPending?.codeEditV === 7 &&
    /review-accepted/.test(sinc2.reviewPending?.fixSection ?? ""));
  const serr2 = mk([], 8);
  serr2.editVersion = 8; serr2.reviewPending = null; serr2.reviewFailedCount = 1;
  await settleReviewError(serr2, new Error("boom"), null);
  t("连续第 2 次执行异常 → 同样阻断到显式接受",
    serr2.reviewFailedCount === 2 && serr2.dualReviewed === true &&
    serr2.reviewPending?.kind === "unreviewed" && serr2.reviewPending?.codeEditV === 8 &&
    /review-accepted/.test(serr2.reviewPending?.fixSection ?? ""));
  const pend = { kind: "unreviewed", editVersion: 3, codeEditV: 5 };
  t("reviewPendingBlocks：unreviewed 绑定 codeEditV（文档编辑不解除阻断）",
    reviewPendingBlocks({ editVersion: 4, codeEditV: 5, reviewPending: pend }) === true);
  t("reviewPendingBlocks：unreviewed 新代码编辑也不解除（count 达上限后无自动重审，须 review-accepted/人工补审）",
    reviewPendingBlocks({ editVersion: 4, codeEditV: 6, reviewPending: pend }) === true);
  t("reviewPendingBlocks：普通 FAIL 同样绑定 codeEditV（文档编辑不解除）",
    reviewPendingBlocks({ editVersion: 4, codeEditV: 5, reviewPending: { editVersion: 3, codeEditV: 5 } }) === true);
  t("reviewPendingBlocks：新代码编辑允许 FAIL 修复后重审",
    reviewPendingBlocks({ editVersion: 4, codeEditV: 6, reviewPending: { editVersion: 3, codeEditV: 5 } }) === false);
  t("reviewPendingBlocks：旧/畸形 pending 缺 codeEditV → fail-closed",
    reviewPendingBlocks({ editVersion: 3, codeEditV: 5, reviewPending: { editVersion: 3 } }) === true);
}

// ── 查漏补缺二轮（2026-10-16）：settle 版本绑定启动时刻 + 上限放行清阻断 + FAIL 消费重启判定 ──
// 离线环境 projectRoot 未初始化 → memoryRootFor 返回空 → persist 系列走「记忆根定位失败」
// 跳过分支，max 路径测试不会写真实项目记忆（此前因该顾虑跳过的路径现已安全覆盖）。
{
  const { settleReviewOutcome, settleReviewError, consumedFailNeedsRerun } = mod._export;
  const vPass = "## 裁决\n通过\n\n## 必须修复项\n无";
  const vFail = "## 裁决\n不通过\n\n## 必须修复项\n- X 缺测试";
  const sbind = mk([], 5);
  await settleReviewOutcome(sbind, vPass, "kb", null, 3);
  t("settle 绑定启动版本：pass 豁免绑 bindCodeEditV 而非结算时刻（审查期间新编辑不豁免）",
    sbind.dualReviewedAtCodeEditV === 3);
  const sbind2 = mk([], 5);
  await settleReviewError(sbind2, new Error("x"), null, 3);
  t("settle 绑定启动版本：error 失败记账绑 bindCodeEditV（审查期间新编辑保留重试窗口）",
    sbind2.reviewFailedAtCodeEditV === 3);
  const smax = mk([], 2);
  smax.reviewRounds = 1; smax.reviewPending = { editVersion: 1, verdictLine: "旧", fixSection: "旧" }; smax.reviewCache = null;
  await settleReviewOutcome(smax, vFail, "kmax", null, 2);
  t("上限放行清 reviewPending：放行后 before 不再按旧裁决阻断（残余已沉淀路径）",
    smax.reviewPending === null && smax.dualReviewed === true && smax.reviewRounds === 2);
  t("上限放行终态 outcome=fail（新编辑后可再试，count 闸接管）", smax.reviewLastOutcome === "fail");
  // 终审必修②：FAIL 轮次达限放行 vs unreviewed 阻断的优先级——达限放行即终态出口，
  // 即使 count 同时达上限也不置 unreviewed pending（不与阻断语义冲突，无零出口）。
  const smax2 = mk([], 3);
  smax2.reviewRounds = 1; smax2.reviewPending = null; smax2.reviewCache = null; smax2.reviewFailedCount = 1;
  await settleReviewOutcome(smax2, vFail, "kmax2", null, 3);
  t("FAIL 轮次达限且 count 同达上限 → 仍放行（不置 unreviewed pending，残余留痕出口）",
    smax2.reviewPending === null && smax2.dualReviewed === true &&
    smax2.reviewFailedCount === 2 && smax2.reviewLastOutcome === "fail");
  t("FAIL 轮次达限放行三副作用齐备：残余沉淀 + 账本留痕（recordDegradation）",
    (smax2.degradations ?? []).some((d) => String(d).includes("按上限放行")) &&
    (smax2.degradations ?? []).some((d) => String(d).includes("残余")));
  // 自动 FAIL 覆盖 pending 前保留旧真实残余（人工列出的必修项不得在下一轮自动审查后无痕丢失）
  const sMergeAuto = mk([], 2);
  sMergeAuto.reviewPending = { editVersion: 0, codeEditV: 2, verdictLine: "手动 FAIL", fixSection: "- 旧人工 A", fixSectionFull: "- 旧人工 A" };
  await settleReviewOutcome(sMergeAuto, "## 裁决\n不通过\n\n## 必须修复项\n- 新自动 B", "kmerge", null, 2);
  const mergedAutoNext = String(sMergeAuto.reviewPending?.fixSectionFull ?? "");
  const mergedAutoResidual = String(sMergeAuto.reviewPending?.prevFixFull ?? "");
  t("自动普通 FAIL 分离注入清单与残余并集：旧人工必修项不入下轮注入但留在残余，新项仍阻断",
    mergedAutoNext.includes("新自动 B") && !mergedAutoNext.includes("旧人工 A") &&
    mergedAutoResidual.includes("旧人工 A") && mergedAutoResidual.includes("新自动 B") &&
    hasRealFixPending(sMergeAuto) === true && reviewPendingBlocks(sMergeAuto) === true);
  // F1：多轮 FAIL 拆分——本轮 fixSectionFull 只放本轮新项（不复活已修项、不嵌套既有未闭环项），
  // 多轮残余并集单独存 prevFixFull（供上限放行/inconclusive/异常/review-accepted 沉淀）。
  const sSplit = mk([], 1);
  sSplit.editVersion = 1; sSplit.reviewPending = null; sSplit.reviewRounds = 0; sSplit.reviewFailCache = null;
  await settleReviewOutcome(sSplit, "## 裁决\n不通过\n\n## 必须修复项\n- 缺陷A：空指针\n- 缺陷B：越权", "k-split-1", null, 1);
  const p1 = sSplit.reviewPending;
  t("FAIL 拆分第1轮：pending.fixSectionFull 含 A/B 并写入负缓存",
    () => p1?.fixSectionFull?.includes("缺陷A") && p1?.fixSectionFull?.includes("缺陷B") &&
      sSplit.reviewFailCache?.key === "k-split-1" && sSplit.reviewFailCache?.codeEditV === 1);
  sSplit.editVersion++; sSplit.codeEditV++;
  sSplit.reviewRounds = 0; // 手动 FAIL/新失败链重置轮次，保持普通 FAIL 分支（避免第 2 次即撞上限放行）
  await settleReviewOutcome(sSplit, "## 裁决\n不通过\n\n## 必须修复项\n- 缺陷B：越权（仍未修）", "k-split-2", null, 2);
  const p2 = sSplit.reviewPending;
  t("FAIL 拆分第2轮：已修项 A 不复活（fixSectionFull 仅本轮新项、无【既有未闭环项】），残余 prevFixFull 仍含 A/B",
    () => p2?.fixSectionFull?.includes("缺陷B") && p2?.fixSectionFull?.includes("仍未修") &&
      !p2?.fixSectionFull?.includes("缺陷A") && !p2?.fixSectionFull?.includes("【既有未闭环项】") &&
      p2?.prevFixFull?.includes("缺陷A") && p2?.prevFixFull?.includes("缺陷B"));
  sSplit.reviewFailCache = { key: "k-split-2", codeEditV: 2 };
  await settleReviewOutcome(sSplit, "## 裁决\n通过\n\n## 必须修复项\n无", "k-split-pass", null, 2);
  t("PASS 结算清除 FAIL 负缓存", () => sSplit.reviewFailCache === null);
  t("invalidateReviewWork 清除 FAIL 负缓存", () => {
    const sI = { reviewFailCache: { key: "x", codeEditV: 1 }, reviewCache: { key: "y" }, reviewInFlight: {} };
    mod._export.invalidateReviewWork(sI);
    return sI.reviewFailCache === null && sI.reviewCache === null && sI.reviewInFlight === null;
  });
  t("reviewCacheKeyOf：仅由 reviewerFp/editVersion/codeEditV 决定（todo/pending 变化不改键）",
    () => {
      const a = reviewCacheKeyOf("fp-1", { editVersion: 3, codeEditV: 2, lastTodos: [{ content: "x", status: "pending" }], reviewPending: null });
      const b = reviewCacheKeyOf("fp-1", { editVersion: 3, codeEditV: 2, lastTodos: [{ content: "y", status: "completed" }], reviewPending: { fixSectionFull: "- z" } });
      return a === b && a !== reviewCacheKeyOf("fp-1", { editVersion: 4, codeEditV: 2 }) &&
        a !== reviewCacheKeyOf("fp-1", { editVersion: 3, codeEditV: 3 }) &&
        a !== reviewCacheKeyOf("fp-2", { editVersion: 3, codeEditV: 2 });
    });
  t("reviewCacheKeyOf：代码素材摘要变化 → 缓存键失效（不跨异构素材复用）", () => {
    const a = reviewCacheKeyOf("fp-1", { editVersion: 3, codeEditV: 2, materialDigest: "d1" });
    const b = reviewCacheKeyOf("fp-1", { editVersion: 3, codeEditV: 2, materialDigest: "d2" });
    const c = reviewCacheKeyOf("fp-1", { editVersion: 3, codeEditV: 2, materialDigest: "" });
    return a !== b && a !== c && b !== c;
  });
  const qgSourceNeg = fs.readFileSync(path.join(ROOT, "plugin", "quality-gate.ts"), "utf8");
  t("交付启动负缓存守卫：同素材同代码 FAIL 不重复烧审",
    () => qgSourceNeg.includes("reviewFailCache && s.reviewFailCache.key === subjectKey") &&
      qgSourceNeg.includes("同一代码版本已审查未通过（未检测到新代码编辑），不重复烧审"));
  // 达限放行：回注与残余沉淀使用 fixSectionFull 全文，不用 600 字截断稿；并保留旧 pending
  const sLongMax = mk([], 2);
  sLongMax.reviewRounds = 1;
  sLongMax.reviewPending = { editVersion: 0, codeEditV: 2, verdictLine: "旧", fixSection: "- 旧残余 A", fixSectionFull: "- 旧残余 A" };
  const longMaxOut = { output: "" };
  await settleReviewOutcome(sLongMax, `## 裁决\n不通过\n\n## 必须修复项\n- ${"长".repeat(800)}尾部Z`, "klongmax", longMaxOut, 2);
  t("上限放行回注保留超长清单全文尾部（fixSectionFull），并合并既有残余",
    longMaxOut.output.includes("尾部Z") && longMaxOut.output.includes("旧残余 A") &&
    longMaxOut.output.includes("长".repeat(800)));
  const sMaxPlaceholder = mk([], 2);
  sMaxPlaceholder.reviewRounds = 1;
  sMaxPlaceholder.reviewPending = null;
  sMaxPlaceholder.reviewCache = null;
  const maxPlaceholderOut = { output: "" };
  await settleReviewOutcome(sMaxPlaceholder, "## 裁决\n不通过\n\n## 必须修复项\n无", "kmaxplaceholder", maxPlaceholderOut, 2);
  t("上限放行且必须修复项为占位：不以「无」冒充残余，回注人工复核提示",
    maxPlaceholderOut.output.includes("未提供具体的「必须修复项」") &&
    !/残余必须修复项[^\n]*\n无\s*$/.test(maxPlaceholderOut.output) &&
    (sMaxPlaceholder.degradations ?? []).some((d) => String(d).includes("未提供具体的「必须修复项」")));
  t("consumedFailNeedsRerun：已结算 FAIL 裁决需重启下一轮", consumedFailNeedsRerun({ ok: true, v: vFail }) === true);
  t("consumedFailNeedsRerun：PASS 裁决不重启", consumedFailNeedsRerun({ ok: true, v: vPass }) === false);
  t("consumedFailNeedsRerun：执行异常不重启（fail-open 一次为限）", consumedFailNeedsRerun({ ok: false, e: new Error("x") }) === false);
  t("consumedFailNeedsRerun：inconclusive 不重启", consumedFailNeedsRerun({ ok: true, v: "裁决不可解析" }) === false);
  t("consumedFailNeedsRerun：空输入防御性 false", consumedFailNeedsRerun(null) === false && consumedFailNeedsRerun(undefined) === false);
}
{
  // 必修①②（2026-10-16 二轮审查裁决）：重启显式轮次守卫 + 在途硬死线看门狗
  const { shouldRestartAfterConsume, reapStaleInflight } = mod._export;
  const vFail = "## 裁决\n不通过\n\n## 必须修复项\n- X 缺测试";
  const s1 = mk([], 1); s1.reviewRounds = 0;
  t("shouldRestartAfterConsume：同 key FAIL 且轮次未达上限 + 审查启动后又有新代码编辑 → 重启",
    shouldRestartAfterConsume(s1, "k1", "k1", { ok: true, v: vFail }, true) === true);
  t("shouldRestartAfterConsume：同素材未改代码 FAIL 不重烧（缺省/false）",
    shouldRestartAfterConsume(s1, "k1", "k1", { ok: true, v: vFail }) === false &&
    shouldRestartAfterConsume(s1, "k1", "k1", { ok: true, v: vFail }, false) === false);
  const s2 = mk([], 1); s2.reviewRounds = 2;
  t("shouldRestartAfterConsume：轮次已达 MAX_REVIEW_ROUNDS → 不重启（显式守卫，杜绝绕上限循环）",
    shouldRestartAfterConsume(s2, "k1", "k1", { ok: true, v: vFail }, true) === false);
  t("shouldRestartAfterConsume：key 不匹配 → 不重启",
    shouldRestartAfterConsume(s1, "k1", "k2", { ok: true, v: vFail }, true) === false);
  t("shouldRestartAfterConsume：PASS 裁决 → 不重启",
    shouldRestartAfterConsume(s1, "k1", "k1", { ok: true, v: "## 裁决\n通过\n\n## 必须修复项\n无" }, true) === false);
  const sNaN = mk([], 1); sNaN.reviewRounds = NaN;
  t("shouldRestartAfterConsume：reviewRounds 非有限数（NaN）→ 保守不重启",
    shouldRestartAfterConsume(sNaN, "k1", "k1", { ok: true, v: vFail }, true) === false);
  const sStale = mk([], 1); sStale.reviewGen = 4;
  sStale.reviewInFlight = { key: "kx", gen: 4, promise: Promise.resolve({ ok: true, v: "x" }), startedAt: Date.now() - 1000000 };
  t("reapStaleInflight：超硬死线在途 → 强收指针+世代作废+账本留痕",
    reapStaleInflight(sStale) === true && sStale.reviewInFlight === null && sStale.reviewGen === 5 && sStale.degradations.length > 0);
  const sFresh = mk([], 1); sFresh.reviewGen = 4;
  sFresh.reviewInFlight = { key: "kx", gen: 4, promise: new Promise(() => {}), startedAt: Date.now() - 1000 };
  t("reapStaleInflight：死线内在途 → 不收割",
    reapStaleInflight(sFresh) === false && sFresh.reviewInFlight !== null && sFresh.reviewGen === 4);
  const sNone = mk([], 1);
  t("reapStaleInflight：无在途 → false 防御", reapStaleInflight(sNone) === false);
  const sCorrupt = mk([], 1); sCorrupt.reviewGen = 2;
  sCorrupt.reviewInFlight = { key: "kx", gen: 2, promise: new Promise(() => {}) };
  t("reapStaleInflight：startedAt 缺失（损坏指针）→ 立即强收（二轮复审必修③）",
    reapStaleInflight(sCorrupt) === true && sCorrupt.reviewInFlight === null && sCorrupt.reviewGen === 3);
}

// ── 在途审查共享截止与有界等待（2026-12-11 出口闭环简化）──
{
  const { reviewWaitRemainingMs, waitForReview } = mod._export;
  t("reviewWaitRemainingMs：before/after 共用同一绝对截止，不各自重置 780s", () =>
    reviewWaitRemainingMs({ startedAt: 1000 }, 5000) === 776000
      && reviewWaitRemainingMs({ startedAt: 1000, deadlineAt: 5000 }, 4500) === 500
      && reviewWaitRemainingMs({ startedAt: 1000, deadlineAt: 4000 }, 4500) === 0
      && reviewWaitRemainingMs({ startedAt: 1000, deadlineAt: 9999999 }, 1000) === 780000
      && reviewWaitRemainingMs(null, 1000) === 0);
  const okRef = { startedAt: Date.now(), deadlineAt: Date.now() + 1000, promise: Promise.resolve({ ok: true, v: "PASS" }) };
  const ok = await waitForReview(okRef);
  t("waitForReview：已落地裁决立即返回完整结果", ok.settled === true && ok.result?.v === "PASS");
  const rejectRef = { startedAt: Date.now(), promise: Promise.reject(new Error("runner failed")) };
  const rejected = await waitForReview(rejectRef);
  t("waitForReview：runner reject 转为失败结果，不甩未处理异常", rejected.settled === true && rejected.result?.ok === false);
  const pendingRef = { startedAt: Date.now() - 1000, deadlineAt: Date.now() - 1, promise: new Promise(() => {}) };
  const start = Date.now();
  const pending = await waitForReview(pendingRef);
  t("waitForReview：共享预算耗尽立即报未决，不再等第二段 780s", pending.settled === false && Date.now() - start < 500);
  const qgSource = fs.readFileSync(path.join(ROOT, "plugin", "quality-gate.ts"), "utf8");
  t("交付启动路径有界等待并回显，不再包含「未审先放行」",
    /const waited = await waitForReview\(ref\)/.test(qgSource) && !qgSource.includes("本次交付按未审先放行"));
}

// ── reviewSubject（无 git 目录 → 降级路径） ──
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-rsj-"));
  const f = path.join(tmp, "a.ts");
  fs.writeFileSync(f, "const a = 1;\n");
  const s = { commands: ["npm test"], edited: new Set([f]) };
  const subject = await reviewSubject(tmp, s, f);
  t("审查素材包含编辑文件清单", subject.includes("编辑了以下文件"));
  t("无 git 时未跟踪新文件全文仍入素材", subject.includes("const a = 1;"));
  // 非 git 目录下 git diff 以非零退出并输出 ~68 字符 fatal stderr（>50 阈值）：runCmd 的 err 非空，
  // 必须丢弃 out 而非把 fatal 文本冠以「对应 git diff」注入素材。
  t("git diff 非零退出时 stderr 不得冒充「对应 git diff」入素材", !subject.includes("对应 git diff") && !subject.includes("fatal:"));
  // 多项目共享宿主进程：reviewSubject 调用点须取本工厂闭包 directory，不得取会被后初始化项目覆盖的模块级 projectRoot
  const qgSrcRoot = fs.readFileSync(path.join(ROOT, "plugin", "quality-gate.ts"), "utf8");
  t("reviewSubject 在 QualityGateImpl 内使用闭包 directory || projectRoot（防跨项目覆盖降级）",
    qgSrcRoot.includes("reviewSubject(directory || projectRoot, s, editedList") && !qgSrcRoot.includes("reviewSubject(projectRoot,"));
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── reviewSubject：验收清单意图锚点（2026-09-25 多模型审查采纳项） ──
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-rsj-todo-"));
  const f = path.join(tmp, "a.ts");
  fs.writeFileSync(f, "const a = 1;\n");
  const s = {
    commands: ["npm test"], edited: new Set([f]),
    lastTodos: [
      { content: "验收清单：①npm test exit 0 ②failover 链序为 flash→glm-5.2→kimi→deepseek", status: "completed" },
      { content: "部署后 install.ps1 -Check 渲染一致", status: "in_progress" },
    ],
  };
  const subject = await reviewSubject(tmp, s, f);
  t("验收清单并入审查素材（含清单标题与条目）", subject.includes("验收清单") && subject.includes("failover 链序"));
  t("验收清单逐条保留（多 todo 均出现）", subject.includes("部署后 install.ps1 -Check 渲染一致"));
  const plain = await reviewSubject(tmp, { commands: [], edited: new Set([f]) }, f);
  t("无验收清单会话（lastTodos 空）→ 无清单段（不误增噪音）", !plain.includes("验收清单"));
  const longSubject = await reviewSubject(tmp, { commands: [], edited: new Set([f]), lastTodos: [{ content: "x".repeat(500), status: "completed" }] }, f);
  t("超长清单条目截断 160 封顶（素材预算保护）", longSubject.includes("x".repeat(160) + "…") && !longSubject.includes("x".repeat(200)));
  const statusSubject = await reviewSubject(tmp, { commands: [], edited: new Set([f]), lastTodos: [
    { content: "已完成项", status: "completed" },
    { content: "进行中项", status: "in_progress" },
  ] }, f);
  t("未完成项带待办标记（不误导审查者当成应达成）", statusSubject.includes("[待办 in_progress]") && statusSubject.includes("- 已完成项"));
  const emojiSubject = await reviewSubject(tmp, { commands: [], edited: new Set([f]), lastTodos: [{ content: "🎉".repeat(200), status: "completed" }] }, f);
  t("代理对安全截断（截断点不劈 emoji）", !emojiSubject.includes("🎉".repeat(200)) && !/[�]/.test(emojiSubject));
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── reviewSubject：层0 需求真源锚点（2026-10-13 需求覆盖专项 P1a） ──
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-rsj-ask-"));
  const f = path.join(tmp, "a.ts");
  fs.writeFileSync(f, "const a = 1;\n");
  const s = { commands: [], edited: new Set([f]), lastTodos: [{ content: "实现甲", status: "completed" }] };
  const withAsk = await reviewSubject(tmp, s, f, ["用户要求实现甲和乙"]);
  t("用户原始请求并入审查素材（需求真源段 + 遗漏按必须修复口径）",
    withAsk.includes("用户原始请求") && withAsk.includes("实现甲和乙") && withAsk.includes("必须修复"));
  t("需求真源审查口径：遗漏须可见证据，截断/盲区不可核实标不可判定不得列必须修复",
    () => withAsk.includes("有可见证据证实") && withAsk.includes("不得据此列为必须修复项"));
  t("需求真源段先于验收清单（审查者先读需求再对照清单）",
    withAsk.indexOf("用户原始请求") < withAsk.indexOf("验收清单"));
  const noAsk = await reviewSubject(tmp, s, f);
  t("无原话入参（拉取失败 fail-open）→ 无需求真源段，清单锚点不受影响",
    !noAsk.includes("用户原始请求") && noAsk.includes("验收清单"));
  // F2（2026-12-24）：长会话跨任务原话——尾 8 为当前核查基线，更早条目降为背景参考
  const manyAsks = ["旧任务X", "旧任务Y", ...Array.from({ length: 8 }, (_, i) => `近期需求${i}`)];
  const withMany = await reviewSubject(tmp, s, f, manyAsks);
  const iRecent = withMany.indexOf("近期用户原始请求");
  const iOld = withMany.indexOf("更早会话背景参考");
  t("F2：>8 条原话只把尾 8 条列为当前核查基线，更早条目降为背景参考（无关旧任务不得判 FAIL）",
    () => iRecent >= 0 && iOld > iRecent &&
      withMany.slice(iRecent, iOld).includes("近期需求0") && withMany.slice(iRecent, iOld).includes("近期需求7") &&
      !withMany.slice(iRecent, iOld).includes("旧任务X") &&
      withMany.slice(iOld).includes("旧任务X") && withMany.slice(iOld).includes("旧任务Y") &&
      withMany.includes("无关旧任务或已结束事项不得据此判 FAIL") &&
      withMany.includes("不可判定") && iOld < withMany.indexOf("本次任务的验收清单"));
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── reviewSubject（git 仓库 → diff 范围限定本会话编辑文件） ──
// 多会话共享工作区场景：HEAD 不动，工作区堆着多个会话的改动 + tmp 脚本。
// reviewSubject 必须只取本会话编辑过的文件，不能把别会话的改动/tmp 脚本算进审查素材。
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-rsj-git-"));
  const git = (args) => execFileSync("git", args, { cwd: tmp, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }, stdio: ["ignore", "pipe", "pipe"] }).toString();
  git(["init", "-q"]);
  // 基线：两个已提交文件
  const mine = path.join(tmp, "mine.ts");
  const other = path.join(tmp, "other.ts");
  fs.writeFileSync(mine, "export const m = 0;\n");
  fs.writeFileSync(other, "export const o = 0;\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "base"]);
  // 本会话只改 mine.ts；别会话改 other.ts + 加一个 tmp 脚本
  fs.writeFileSync(mine, "export const m = 1;\n");
  fs.writeFileSync(other, "export const o = 99;\n");
  fs.writeFileSync(path.join(tmp, "tmp-debug.cjs"), "debug\n");
  const s = { commands: [], edited: new Set([mine]) };
  const subject = await reviewSubject(tmp, s, "mine.ts");
  t("git 仓库：本会话编辑文件的 diff 入素材", subject.includes("export const m = 1;"));
  t("git 仓库：别会话改动不进审查素材（other.ts 的改动不出现）", !subject.includes("const o = 99"));
  t("git 仓库：未编辑的 tmp 脚本不进审查素材", !subject.includes("tmp-debug.cjs"));
  // r3（层3 r2 复审必修①）：仓库外 edited 路径（Temp 调试脚本）必须被过滤——
  // 混进 pathspec 会让 git diff 整体 fatal（outside repository），diff 段全缺。
  const outside = path.join(os.tmpdir(), `qg-outside-${process.pid}.mjs`);
  fs.writeFileSync(outside, "debug\n");
  const sOut = { commands: [], edited: new Set([mine, outside]) };
  const subjectOut = await reviewSubject(tmp, sOut, [mine, outside].join("\n"));
  t("r3：仓库外 edited 路径不进 diff/unseen，diff 段仍产出不 fatal",
    subjectOut.includes("export const m = 1;") && !subjectOut.includes("debug"));
  // r2② diff 段独立预算：超大 diff 截断到 12K 并显式标注——防单文件吃光素材总预算
  fs.writeFileSync(path.join(tmp, "big.ts"), Array.from({ length: 400 },
    (_, i) => `export const big${i} = "${"x".repeat(40)}"; // ${"pad".repeat(10)}\n`).join(""));
  git(["add", "big.ts"]); // untracked 文件不进 `git diff HEAD`，先 stage
  const sBig = { commands: [], edited: new Set([mine, path.join(tmp, "big.ts")]) };
  const subjectBig = await reviewSubject(tmp, sBig, "mine.ts\nbig.ts");
  t("r2②：超 20K diff 截断标注可见（其余段落不被吃光）", subjectBig.includes("超 20000 字符已截断"));
  const subjectHuge = await reviewSubject(tmp, { commands: ["x".repeat(30000)], edited: new Set() }, "");
  t("r2②：总预算 24K 截断标注可见（标记不被二次砍掉）",
    subjectHuge.length <= 24000 && subjectHuge.includes("审查素材超 24000 字符"));
  // 盲区清单（dr-2026-11-23.1）：diff 截断处之后的文件改动未入素材 → 显式列出，
  // 审查者只能标「不可判定」，不得因素材缺席推定覆盖。git diff 按路径字母序输出：
  // big.ts(~40K) 排最前，shownDiff(20K) 只含 big 头部 → mine/tail 的 diff 都在截断处之后 → 入盲区。
  const tail = path.join(tmp, "tail.ts");
  fs.writeFileSync(tail, "export const tail = 7;\n");
  git(["add", "tail.ts"]);
  const sBlind = { commands: [], edited: new Set([mine, path.join(tmp, "big.ts"), tail]) };
  const subjectBlind = await reviewSubject(tmp, sBlind, "mine.ts\nbig.ts\ntail.ts");
  t("盲区清单（公平打包）：小文件 tail.ts diff 完整入素材、不再列为盲区，且标注 20K 截断",
    () => subjectBlind.includes("盲区清单") && subjectBlind.includes("export const tail = 7;") &&
      !subjectBlind.includes(`- ${tail}（diff 未完整入素材`) &&
      subjectBlind.includes("超 20000 字符已截断") && subjectBlind.length <= 24000 &&
      subjectBlind.includes("不可判定"));
  t("盲区清单：只有 diff 头但 hunk 被截断的 big.ts 仍必须列出",
    /^- .*big\.ts（diff 未完整入素材/m.test(subjectBlind));
  t("盲区清单：无盲区时不插入该段（单小文件 diff 全可见，输出与旧版一致）", !subject.includes("盲区清单"));
  t("F5：diff 段头标注累计差异口径（含前序未提交改动提示）",
    subject.includes("工作区相对 HEAD 的累计差异") && subject.includes("可能包含本任务之前尚未提交的改动"));
  fs.writeFileSync(path.join(tmp, "new-unseen.ts"), "export const nu = 1;\n");
  const subjectNu = await reviewSubject(tmp, { commands: [], edited: new Set(["new-unseen.ts"]) }, "new-unseen.ts");
  t("F5：未见 diff 的新文件按仓库根解析读取（不依赖进程 cwd）", subjectNu.includes("export const nu = 1;"));
  fs.rmSync(outside, { force: true });
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── 代码素材摘要：同 diff 稳定、diff 变化即变（缓存键不跨异构素材复用） ──
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-rsj-md5-"));
  const git = (args) => execFileSync("git", args, { cwd: tmp, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }, stdio: ["ignore", "pipe", "pipe"] }).toString();
  git(["init", "-q"]);
  const a = path.join(tmp, "a.ts");
  fs.writeFileSync(a, "export const a = 0;\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "base"]);
  fs.writeFileSync(a, "export const a = 1;\n");
  const out1 = {};
  const out2 = {};
  await reviewSubject(tmp, { commands: [], edited: new Set([a]) }, "a.ts", [], out1);
  await reviewSubject(tmp, { commands: [], edited: new Set([a]) }, "a.ts", [], out2);
  fs.writeFileSync(a, "export const a = 2;\n");
  const out3 = {};
  await reviewSubject(tmp, { commands: [], edited: new Set([a]) }, "a.ts", [], out3);
  t("reviewSubject 代码素材摘要：同 diff 稳定，diff 变化即变",
    () => typeof out1.materialDigest === "string" && out1.materialDigest.length > 0 &&
      out1.materialDigest === out2.materialDigest && out1.materialDigest !== out3.materialDigest);
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── F3 公平 diff 打包（纯函数）+ 大文件不再饿死后续小文件 ──
{
  t("packDiffBudget：小输入原样返回 clipped=false", () => {
    const small = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n+const a = 1;\n";
    const r = packDiffBudget(small, 20000);
    return r.clipped === false && r.text === small;
  });
  t("packDiffBudget：大+小文件公平打包，两者内容均在素材、总量≤上限、有中段省略标注", () => {
    const big = "diff --git a/big.ts b/big.ts\n--- a/big.ts\n+++ b/big.ts\n@@ -1 +1 @@\n+" + "B".repeat(40000) + "\n";
    const small = "diff --git a/small.ts b/small.ts\n--- a/small.ts\n+++ b/small.ts\n@@ -1 +1 @@\n+export const smallMarker = 9;\n";
    const r = packDiffBudget(big + small, 20000);
    return r.clipped === true && r.text.length <= 20000 &&
      r.text.includes("export const smallMarker = 9;") &&
      r.text.includes("本文件 diff 中段省略") &&
      r.text.includes("B".repeat(100));
  });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-rsj-fair-"));
  const git = (args) => execFileSync("git", args, { cwd: tmp, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }, stdio: ["ignore", "pipe", "pipe"] }).toString();
  git(["init", "-q"]);
  const bigA = path.join(tmp, "a-big.ts");
  const smallZ = path.join(tmp, "z-small.ts");
  fs.writeFileSync(bigA, "export const base = 0;\n");
  fs.writeFileSync(smallZ, "export const z = 0;\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "base"]);
  fs.writeFileSync(bigA, `export const A_BIG_HEAD_MARKER = "head";\n` + Array.from({ length: 400 },
    (_, i) => `export const big${i} = "${"x".repeat(40)}"; // ${"pad".repeat(10)}\n`).join(""));
  fs.writeFileSync(smallZ, "export const zSmallMarker = 42;\n");
  git(["add", "."]);
  const subjectFair = await reviewSubject(tmp, { commands: [], edited: new Set([bigA, smallZ]) }, "a-big.ts\nz-small.ts");
  t("公平打包：a-big.ts 之后的 z-small.ts 仍完整入素材且不被列为盲区",
    () => subjectFair.includes("zSmallMarker = 42") &&
      subjectFair.includes("A_BIG_HEAD_MARKER") &&
      subjectFair.length <= 24000 &&
      subjectFair.includes("超 20000 字符已截断") &&
      !subjectFair.includes(`- ${smallZ}（diff 未完整入素材`) &&
      subjectFair.includes(`- ${bigA}（diff 未完整入素材`));
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── reviewSubject：不同目录同名文件不得共享覆盖结论 ──
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-rsj-same-basename-"));
  const git = (args) => execFileSync("git", args, { cwd: tmp, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }, stdio: ["ignore", "pipe", "pipe"] }).toString();
  git(["init", "-q"]);
  const tracked = path.join(tmp, "lib", "util", "index.ts");
  const fresh = path.join(tmp, "plugin", "util", "index.ts");
  fs.mkdirSync(path.dirname(tracked), { recursive: true });
  fs.mkdirSync(path.dirname(fresh), { recursive: true });
  fs.writeFileSync(tracked, "export const tracked = 0;\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "base"]);
  fs.writeFileSync(tracked, "export const tracked = 1;\n");
  fs.writeFileSync(fresh, "export const freshPanelMustBeReviewed = 1;\n");
  const subject = await reviewSubject(tmp, { commands: [], edited: new Set([tracked, fresh]) }, "lib/util/index.ts\nplugin/util/index.ts");
  t("同名 index.ts：另一文件 diff 中出现 basename 也不能吞掉新文件全文",
    subject.includes("freshPanelMustBeReviewed") && subject.includes("完整内容——未出现在 diff 中"));
  t("同名 index.ts：已补全文的新文件不再误报为 diff 盲区",
    !subject.includes("index.ts（未入 diff/新文件素材"));
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── reviewSubject：未入 diff 新文件 >4000 字符时标题不得标「完整内容」──
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-rsj-longnew-"));
  const git = (args) => execFileSync("git", args, { cwd: tmp, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }, stdio: ["ignore", "pipe", "pipe"] }).toString();
  git(["init", "-q"]);
  const base = path.join(tmp, "base.ts");
  fs.writeFileSync(base, "export const base = 1;\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "base"]);
  const bigNew = path.join(tmp, "big-new.ts");
  fs.writeFileSync(bigNew, "export const bigNewMarker = 1;\n" + "// pad line\n".repeat(600));
  const subject = await reviewSubject(tmp, { commands: [], edited: new Set([bigNew]) }, "big-new.ts");
  t("新文件 >4000 字符：标题明确标截断且不冒称完整内容",
    !subject.includes("完整内容——未出现在 diff 中") && subject.includes("字符已截断——未出现在 diff 中"));
  t("新文件 >4000 字符：盲区清单如实登记 4000 字符截断",
    subject.includes("新文件全文超 4000 字符已截断"));
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── reviewSubject：文本交付物入 diff 与盲区记账 + 验证证据锚点（2026-12-26 查漏补缺）──
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-rsj-noncode-"));
  const git = (args) => execFileSync("git", args, { cwd: tmp, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }, stdio: ["ignore", "pipe", "pipe"] }).toString();
  git(["init", "-q"]);
  const instr = path.join(tmp, "INSTRUCTIONS.md");
  const tmpl = path.join(tmp, "kilo.json.tmpl");
  const lock = path.join(tmp, "package-lock.json");
  const aTs = path.join(tmp, "a.ts");
  const hugeMd = path.join(tmp, "huge.md");
  fs.writeFileSync(instr, "old prompt line\n");
  fs.writeFileSync(tmpl, "old tmpl value\n");
  fs.writeFileSync(lock, '{"lock":1}\n');
  fs.writeFileSync(aTs, "export const a = 0;\n");
  fs.writeFileSync(hugeMd, "old doc\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "base"]);
  fs.writeFileSync(instr, "old prompt line\nnew prompt rule PROMPT_DIFF_MARKER\n");
  fs.writeFileSync(tmpl, "old tmpl value\nTMPL_DIFF_MARKER=true\n");
  fs.writeFileSync(lock, '{"lock":2,"LOCK_NOISE_MARKER":123456}\n');
  fs.writeFileSync(aTs, "export const a = 1;\n");
  fs.writeFileSync(hugeMd, "new doc\n" + "// huge-doc-pad\n".repeat(3000) + "\nHUGE_DOC_TAIL_MARKER\n");
  const newMd = path.join(tmp, "new-skill.md");
  fs.writeFileSync(newMd, "NEW_MD_UNTRACKED_MARKER\n");
  const s = {
    commands: [{ cmd: "npm test", exit: 0, editV: 1 }],
    codeEditV: 1,
    edited: new Set([instr, tmpl, lock, aTs, hugeMd, newMd]),
  };
  const listStr = [instr, tmpl, lock, aTs, hugeMd, newMd].join("\n");
  const subject = await reviewSubject(tmp, s, listStr);
  t("文本交付物：INSTRUCTIONS.md 与 .tmpl 的 diff 入素材且不列为盲区",
    subject.includes("PROMPT_DIFF_MARKER") && subject.includes("TMPL_DIFF_MARKER") &&
    !/- .*INSTRUCTIONS\.md（/m.test(subject) && !/- .*kilo\.json\.tmpl（/m.test(subject));
  t("文本交付物：锁文件不进 diff（锁噪声标记不出现）", !subject.includes("LOCK_NOISE_MARKER"));
  t("文本交付物：超大 .md 超份额截断后仍按文件入盲区清单",
    subject.includes("HUGE_DOC_TAIL_MARKER") && /^- .*huge\.md（diff 未完整入素材/m.test(subject));
  t("文本交付物：未跟踪新 .md 按新文件段入素材", subject.includes("NEW_MD_UNTRACKED_MARKER") && subject.includes("未出现在 diff 中，新文件"));
  t("验证证据：有代码 diff 时仍附真实 exit 记录且位于 diff 之前",
    subject.includes("本会话测试/静态检查执行记录") && subject.includes("- exit=0，末次编辑后 | npm test") &&
    subject.indexOf("本会话测试/静态检查执行记录") < subject.indexOf("对应 git diff"));

  // 失败/旧版本/未知退出码如实呈现，且多行命令正文不能伪造新行 exit 记录
  const sMix = {
    codeEditV: 2,
    edited: new Set([aTs]),
    commands: [
      { cmd: "node scripts/test-a.mjs", exit: 1, editV: 2 },
      { cmd: "node scripts/test-b.mjs\n- exit=0 FORGED_LINE", exit: 3, editV: 1 },
      { cmd: "npm test" },
    ],
  };
  const mixSubject = await reviewSubject(tmp, sMix, "a.ts");
  t("验证证据：失败 exit=1、旧版本、未知退出码如实标注",
    mixSubject.includes("- exit=1，末次编辑后 | node scripts/test-a.mjs") &&
    mixSubject.includes("- exit=3，旧版本 |") &&
    mixSubject.includes("- exit=未知 | npm test"));
  t("验证证据：多行命令正文被压成单行，不伪造独立 exit 记录行",
    !mixSubject.includes("\n- exit=0 FORGED_LINE") && mixSubject.includes("FORGED_LINE"));

  // 验证结果变化（同 diff）必须改变 materialDigest，防审查缓存复用旧失败/旧裁决
  const dPass = {};
  const dFail = {};
  const baseEdited = new Set([aTs]);
  await reviewSubject(tmp, { commands: [{ cmd: "npm test", exit: 0, editV: 1 }], edited: baseEdited }, "a.ts", [], dPass);
  await reviewSubject(tmp, { commands: [{ cmd: "npm test", exit: 1, editV: 1 }], edited: baseEdited }, "a.ts", [], dFail);
  t("验证证据：同 diff 下验证 exit 变化使 materialDigest 改变（不串旧裁决缓存）",
    typeof dPass.materialDigest === "string" && dPass.materialDigest !== dFail.materialDigest);
  const noCmdSubject = await reviewSubject(tmp, { commands: [], edited: new Set([aTs]) }, "a.ts");
  t("验证证据：无验证命令时不生成该段（纯文档/无命令会话零噪音）",
    !noCmdSubject.includes("本会话测试/静态检查执行记录"));
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── reviewSubject：子目录 workspace 与最终 24K 截断覆盖 ──
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-rsj-subdir-"));
  const git = (args) => execFileSync("git", args, { cwd: tmp, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }, stdio: ["ignore", "pipe", "pipe"] }).toString();
  git(["init", "-q"]);
  const root = path.join(tmp, "packages", "foo");
  const tracked = path.join(root, "tracked.ts");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(tracked, "export const tracked = 0;\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "base"]);
  git(["config", "diff.noprefix", "true"]);
  git(["config", "diff.mnemonicPrefix", "true"]);
  fs.writeFileSync(tracked, "export const tracked = 1;\n");
  const subject = await reviewSubject(root, { commands: [], edited: new Set([tracked]) }, "tracked.ts");
  t("子目录 workspace：repo-root diff 与 workspace 相对路径归一，不误报新文件/盲区",
    subject.includes("export const tracked = 1;") && !subject.includes("完整内容——未出现在 diff 中") && !subject.includes("盲区清单"));
  fs.rmSync(tmp, { recursive: true, force: true });
}
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-rsj-total-cut-"));
  const git = (args) => execFileSync("git", args, { cwd: tmp, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }, stdio: ["ignore", "pipe", "pipe"] }).toString();
  git(["init", "-q"]);
  const tracked = path.join(tmp, "tracked.ts");
  fs.writeFileSync(tracked, "export const base = 0;\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "base"]);
  fs.writeFileSync(tracked, Array.from({ length: 240 }, (_, i) => `export const line${i} = "${"x".repeat(55)}";\n`).join(""));
  const freshFiles = Array.from({ length: 8 }, (_, i) => path.join(tmp, `fresh-${i}.ts`));
  const markers = freshFiles.map((f, i) => {
    const marker = `FRESH_END_MARKER_${i}`;
    fs.writeFileSync(f, `${"y".repeat(3000)}\n// ${marker}\n`);
    return marker;
  });
  const subject = await reviewSubject(tmp, { commands: [], edited: new Set([tracked, ...freshFiles]) }, "tracked.ts\nfresh files");
  const omitted = freshFiles.filter((f, i) => !subject.includes(markers[i]));
  t("24K 总截断：正文长度受限且至少有新文件确实未完整入素材",
    subject.length <= 24000 && omitted.length > 0 && subject.includes("盲区清单"));
  t("24K 总截断：每个未完整入素材的新文件都在盲区中具名，不因 unseenShown 假阳性消失",
    omitted.every((f) => subject.includes(`${f}（新文件段未完整进入 24K 总素材）`)));
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── reviewSubject 盲区清单：>100 文件 diff 上限之外的文件 ──
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-rsj-cap-"));
  const git = (args) => execFileSync("git", args, { cwd: tmp, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }, stdio: ["ignore", "pipe", "pipe"] }).toString();
  git(["init", "-q"]);
  const files = [];
  for (let i = 0; i < 105; i++) {
    const f = path.join(tmp, `f${i}.ts`);
    fs.writeFileSync(f, `export const v${i} = 0;\n`);
    files.push(f);
  }
  git(["add", "."]);
  git(["commit", "-q", "-m", "base"]);
  for (let i = 0; i < 105; i++) fs.writeFileSync(files[i], `export const v${i} = 1;\n`);
  const s = { commands: [], edited: new Set(files) };
  const subject = await reviewSubject(tmp, s, files.map((f) => path.basename(f)).join("\n"));
  t("盲区清单：超出 100 文件 diff 上限的文件被列出（f100+）",
    subject.includes("超出 100 文件 diff 上限") && subject.includes("f104.ts"));
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── reviewSubject：二轮复审注入上一轮必须修复项（2026-12-11 查漏补缺）──
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-rsj-prevfix-"));
  const f = path.join(tmp, "a.ts");
  fs.writeFileSync(f, "export const a = 1;\n");
  const base = { commands: [], edited: new Set([f]) };
  const first = await reviewSubject(tmp, { ...base, reviewRounds: 0 }, "a.ts");
  const second = await reviewSubject(tmp, { ...base, reviewRounds: 1, reviewPending: { fixSection: "- 修 A 的空指针" } }, "a.ts");
  const manualFirst = await reviewSubject(tmp, { ...base, reviewRounds: 0, reviewPending: { fixSection: "- 手动 FAIL 必修项" } }, "a.ts");
  const longPending = await reviewSubject(tmp, { ...base, reviewPending: { fixSection: "- 短摘要", fixSectionFull: `- ${"长".repeat(700)}\n- 完整尾部 Z` } }, "a.ts");
  const unreviewed = await reviewSubject(tmp, { ...base, reviewRounds: 1, reviewPending: { kind: "unreviewed", fixSection: "- 修 A" } }, "a.ts");
  const budgetPending = await reviewSubject(tmp, { ...base, reviewRounds: 1, reviewPending: { kind: "review-budget", fixSection: "预算耗尽" } }, "a.ts");
  const placeholderPending = await reviewSubject(tmp, { ...base, reviewRounds: 1, reviewPending: { fixIsPlaceholder: true, fixSection: "未提取到具体必须修复项" } }, "a.ts");
  t("具体 FAIL pending 注入（含手动 FAIL 重置轮次后与 full 长清单）；首轮与 unreviewed/review-budget/占位标记不注入", () =>
    !first.includes("上一轮审查的必须修复项") &&
    second.includes("上一轮审查的必须修复项") && second.includes("- 修 A 的空指针") &&
    manualFirst.includes("上一轮审查的必须修复项") && manualFirst.includes("- 手动 FAIL 必修项") &&
    longPending.includes("完整尾部 Z") &&
    !unreviewed.includes("上一轮审查的必须修复项") &&
    !budgetPending.includes("上一轮审查的必须修复项") &&
    !placeholderPending.includes("上一轮审查的必须修复项"));
  fs.rmSync(tmp, { recursive: true, force: true });
}
{
  // prevFix 注入上限 3000：超长上轮清单不得挤占 diff 预算
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-rsj-prevcap-"));
  const git = (args) => execFileSync("git", args, { cwd: tmp, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }, stdio: ["ignore", "pipe", "pipe"] }).toString();
  git(["init", "-q"]);
  const a = path.join(tmp, "a.ts");
  fs.writeFileSync(a, "export const a = 0;\n");
  git(["add", "."]);
  git(["commit", "-q", "-m", "base"]);
  fs.writeFileSync(a, "export const a = 2;\n");
  const subject = await reviewSubject(tmp, {
    commands: [], edited: new Set([a]),
    reviewPending: { fixSectionFull: "- " + "H".repeat(15000) + "\nEND_TAIL" },
  }, "a.ts");
  t("prevFix 注入上限 3000：超长上轮清单被截断并标注，diff 仍完整可见且总长≤24000",
    () => subject.includes("export const a = 2;") &&
      subject.length <= 24000 &&
      !subject.includes("H".repeat(15000)) &&
      subject.includes("上轮必须修复项超 3000 字符已截断"));
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── isComplexDelivery：层 3 触发口径 ──
// 高风险命中与文件数无关；普通改动须 ≥8 个代码文件
// （口径沿革：≥3 全文件 →≥5 全文件 →回调 ≥3 全文件 →2026-10-07 改 codeEdits 计数 →2026-12-25 ≥8 codeEdits）
t("isComplexDelivery：高风险文件命中（1 个编辑也触发）", (() => {
  const s = { highRisk: new Set(["src/auth/x.ts"]), edited: new Set(["src/auth/x.ts"]) };
  return isComplexDelivery(s, ["src/auth/x.ts"]) === true;
})());
t("isComplexDelivery：2 个代码文件不触发（阈值以下）", (() => {
  const edited = new Set(["a.ts", "b.ts"]);
  return isComplexDelivery({ highRisk: new Set(), edited }, ["a.ts", "b.ts"]) === false;
})());
t("isComplexDelivery：7 个代码文件不触发（<8 阈值以下）", () => {
  const files = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts"];
  return isComplexDelivery({ highRisk: new Set(), edited: new Set(files) }, files) === false;
});
t("isComplexDelivery：8 个代码文件触发（≥8 阈值）", () => {
  const files = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts", "h.ts"];
  return isComplexDelivery({ highRisk: new Set(), edited: new Set(files) }, files) === true;
});
t("isComplexDelivery：1 代码 + 2 文档不触发（2026-10-07 codeEdits 口径，文档不计数）", (() => {
  const edited = new Set(["a.ts", "docs/a.md", "docs/b.md"]);
  return isComplexDelivery({ highRisk: new Set(), edited }, ["a.ts"]) === false;
})());
t("isComplexDelivery：2 代码 + 5 文档不触发（代码未满 8，编辑再多文档也不触发）", (() => {
  const edited = new Set(["a.ts", "b.ts", "d1.md", "d2.md", "d3.md", "d4.md", "d5.md"]);
  return isComplexDelivery({ highRisk: new Set(), edited }, ["a.ts", "b.ts"]) === false;
})());
t("isComplexDelivery：无代码编辑不触发（纯文档 ≥3 文件压边界）", (() => {
  const edited = new Set(["README.md", "docs/a.md", "docs/b.md"]);
  return isComplexDelivery({ highRisk: new Set(), edited }, []) === false;
})());
t("isComplexDelivery：高风险命中 + codeEdits 为空 → 仍触发（与代码编辑解耦）", (() => {
  const s = { highRisk: new Set(["src/auth/x.md"]), edited: new Set(["src/auth/x.md"]) };
  return isComplexDelivery(s, []) === true;
})());
t("isComplexDelivery：0 文件编辑 + 高风险空 → false", isComplexDelivery({ highRisk: new Set(), edited: new Set() }, []) === false);

// ── riskTierOf：三档风险分类（explore / routine / critical）──
const sevenFiles = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts"];
t("riskTierOf：无代码编辑→explore，1~7 普通文件→routine，≥8 或高风险→critical", () =>
  riskTierOf({ highRisk: new Set() }, []) === "explore" && riskTierOf({ highRisk: new Set() }, ["a.ts"]) === "routine"
  && riskTierOf({ highRisk: new Set() }, sevenFiles) === "routine" && riskTierOf({ highRisk: new Set() }, [...sevenFiles, "h.ts"]) === "critical"
  && riskTierOf({ highRisk: new Set(["plugin/quality-gate.ts"]) }, []) === "critical" && riskTierOf({ highRisk: new Set(["plugin/quality-gate.ts"]) }, ["plugin/quality-gate.ts"]) === "critical");
t("isComplexDelivery：与 riskTierOf=critical 同口径", () => { const s = { highRisk: new Set(["plugin/quality-gate.ts"]) }; return isComplexDelivery(s, ["plugin/quality-gate.ts"]) === (riskTierOf(s, ["plugin/quality-gate.ts"]) === "critical"); });
// ── diagCoversLastEdit：交付冲刷新鲜度判定（2026-09-22 三模型裁决必须项）──
// 与层 2 hasVerified「末次编辑后」语义同构：冲刷等待期间又编辑 → 诊断不覆盖末次编辑
const dcls = (over) => diagCoversLastEdit({ codeEditV: 2, pendingDiags: new Set(), diagBusy: false, ...over }, 2);
t("diagCovers：无新编辑无积压后台空闲 → 覆盖", dcls({}) === true);
t("diagCovers：冲刷期间又编辑代码（codeEditV 前进）→ 不覆盖（触发补跑轮）", dcls({ codeEditV: 3 }) === false);
t("diagCovers：新积压未跑 → 不覆盖", dcls({ pendingDiags: new Set(["a.ts"]) }) === false);
t("diagCovers：后台仍在跑 → 不覆盖", dcls({ diagBusy: true }) === false);
t("diagCovers：文档编辑不数（editVersion 变但 codeEditV 不变）→ 仍覆盖",
  diagCoversLastEdit({ codeEditV: 2, editVersion: 9, pendingDiags: new Set(), diagBusy: false }, 2) === true);

// ── reviewerFingerprint（plugin/dual-review.ts）：审查缓存键成分 ──
{
  const drBundle = path.join(os.tmpdir(), `dr-test-${process.pid}.mjs`);
  execFileSync(process.execPath, [esbuildBin, path.join(ROOT, "plugin", "dual-review.ts"),
    "--bundle", "--platform=node", "--format=esm", "--external:node:*", `--outfile=${drBundle}`], { stdio: "inherit" });
  const dr = await import(pathToFileURL(drBundle).href);
  fs.rmSync(drBundle, { force: true });
  const drT = dr._export ?? dr;

  // 缓存键 = 指纹 + 素材 sha1：改 prompt（版本变）或换模型/兜底路由 → 指纹变 →
  // 缓存失效，绝不复用异构模型旧裁决。cfg 注入，不依赖真实配置。
  const fpCfg = (dual_review) => ({ options: { dual_review } });
  const fpA = await drT.reviewerFingerprint(fpCfg({ positive: "m-a", negative: "m-b", aggregator: "m-c" }));
  t("指纹含版本与模型路由（含 fallback 空位）", /^v=\S+\|p=m-a\|pf=\|n=m-b\|nf=\|a=m-c\|af=$/.test(fpA));
  t("提示词协议修订已递增审查器版本（旧协议缓存失效）",
    fpA.startsWith("v=dr-2026-12-29.1|"));
  t("换任一模型 → 指纹变（缓存即失效）",
    fpA !== (await drT.reviewerFingerprint(fpCfg({ positive: "m-x", negative: "m-b", aggregator: "m-c" }))));
  t("换 fallback → 指纹变（兜底路由同样参与缓存键）",
    fpA !== (await drT.reviewerFingerprint(fpCfg({ positive: "m-a", positive_fallbacks: ["m-f"], negative: "m-b", aggregator: "m-c" }))));
  t("配置缺 dual_review → 指纹稳定（空路由，不抛错）",
    /^v=\S+\|p=\|pf=\|n=\|nf=\|a=\|af=$/.test(await drT.reviewerFingerprint(fpCfg(undefined))));
  const fpNoPin = await drT.reviewerFingerprint(fpCfg({ positive: "m-a", negative: "m-b", aggregator: "m-c" }));
  const fpPinned = await drT.reviewerFingerprint(fpCfg({ positive: "m-a", negative: "m-b", aggregator: "m-c" }), "chosen-model");
  t("单模型钉扎进入指纹：sm= 段 + 与未钉扎指纹不同（换选定模型即失效）",
    /\|sm=chosen-model$/.test(fpPinned) && fpPinned !== fpNoPin);
  t("modelRoutes：去空/trim/去重/保留顺序",
    JSON.stringify(drT.modelRoutes(" m-a ", ["m-b", "m-a", "", null, " m-c "])) === JSON.stringify(["m-a", "m-b", "m-c"]));
}

// ── providerEditsOf / distStaleOf（层 2 dist 新鲜度）──
{
  const m1 = providerEditsOf(["provider/hx-failover/src/index.js", "plugin\\moa.ts",
    "provider\\hx-failover\\src\\util.js", "provider/../src/escape.js", "lib/hx-client.ts"]);
  t("providerEditsOf：正反斜杠提取 + 点段逃逸防护 + 非 src 忽略",
    m1.size === 1 && m1.get("hx-failover").length === 2 && m1.get("hx-failover").includes("index.js") && m1.get("hx-failover").includes("util.js"));
  const m2 = providerEditsOf(["a/Provider/Pkg/Src/x.js"]);
  t("providerEditsOf：大小写不敏感（Windows 形态）命中", m2.size === 1 && m2.get("Pkg")?.[0] === "x.js");
  const m3 = providerEditsOf(["provider/pkg/dist/index.js", "src/a.ts", null]);
  t("providerEditsOf：dist 路径与普通文件不误报", m3.size === 0);
}
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-dist-"));
  try {
    const mkPkg = (name) => {
      const pkgDir = path.join(tmp, "provider", name);
      fs.mkdirSync(path.join(pkgDir, "src"), { recursive: true });
      fs.mkdirSync(path.join(pkgDir, "dist"), { recursive: true });
      return pkgDir;
    };
    // 指纹口径与生产代码一致（2026-11-02）：哈希前剥离 CR —— 仓库 blob 是 LF、
    // Windows 工作区是 CRLF，不归一化会把行尾差异误判成「src 已改未重建」
    const sha = (t) => createHash("sha256").update(Buffer.from(String(t).replace(/\r/g, ""), "utf8")).digest("hex");
    const past = new Date(Date.now() - 60_000);
    const future = new Date(Date.now() + 60_000);
    // 指纹 MATCH：src mtime 事后变新（git checkout/还原同步）不得误报过期
    const fpFresh = mkPkg("fpfresh");
    fs.writeFileSync(path.join(fpFresh, "src", "index.js"), "src");
    fs.writeFileSync(path.join(fpFresh, "dist", "index.js"), `// kilo-build: src-sha256=${sha("src")}\ndist`);
    fs.utimesSync(path.join(fpFresh, "src", "index.js"), future, future);
    const r1 = distStaleOf(tmp, "fpfresh", ["index.js"]);
    t("distStaleOf：指纹 MATCH + src mtime 更新（模拟 git 同步）→ 不过期（mtime 抖动免疫）",
      () => r1.stale === false && r1.fingerprint === "match");
    // 指纹 MISMATCH：src 已改未重建——即使 src mtime 比 dist 旧（dab55da 漏拦形态）也必须拦
    const fpStale = mkPkg("fpstale");
    fs.writeFileSync(path.join(fpStale, "dist", "index.js"), `// kilo-build: src-sha256=${sha("old-src")}\ndist`);
    fs.writeFileSync(path.join(fpStale, "src", "index.js"), "new-src");
    fs.utimesSync(path.join(fpStale, "src", "index.js"), past, past);
    fs.utimesSync(path.join(fpStale, "dist", "index.js"), future, future);
    const r2 = distStaleOf(tmp, "fpstale", ["index.js"]);
    t("distStaleOf：指纹 MISMATCH + src mtime 比 dist 旧（dab55da 漏拦形态）→ 过期（指纹口径拦截）",
      () => r2.stale === true && r2.fingerprint === "mismatch");
    // 指纹 MATCH 但非 index.js 的 src 编辑比 dist 新 → mtime 兜底拦
    const fpExtra = mkPkg("fpextra");
    fs.writeFileSync(path.join(fpExtra, "src", "index.js"), "src");
    fs.writeFileSync(path.join(fpExtra, "dist", "index.js"), `// kilo-build: src-sha256=${sha("src")}\ndist`);
    fs.writeFileSync(path.join(fpExtra, "src", "util.js"), "u");
    fs.utimesSync(path.join(fpExtra, "src", "util.js"), future, future);
    t("distStaleOf：指纹 MATCH + 非 index src 编辑比 dist 新 → mtime 兜底拦截",
      () => distStaleOf(tmp, "fpextra", ["index.js", "util.js"]).stale === true);
    // 跨平台行尾（2026-11-02 macOS 实机踩中）：src 工作区是 CRLF（Windows autocrlf）、
    // dist 指纹按 LF 口径嵌入（git blob）→ 行尾差异不是「src 已改」，必须判 MATCH
    const fpCrlf = mkPkg("fpcrlf");
    fs.writeFileSync(path.join(fpCrlf, "src", "index.js"), "line1\r\nline2\r\n");
    fs.writeFileSync(path.join(fpCrlf, "dist", "index.js"), `// kilo-build: src-sha256=${sha("line1\nline2\n")}\ndist`);
    const rCrlf = distStaleOf(tmp, "fpcrlf", ["index.js"]);
    t("distStaleOf：src 工作区 CRLF + 指纹按 LF 口径嵌入 → MATCH（行尾差异不算 src 已改）",
      () => rCrlf.stale === false && rCrlf.fingerprint === "match");
    // 无指纹（旧版产物）→ 整体回落 mtime 口径（与旧行为一致）
    const fresh = mkPkg("fresh");
    fs.writeFileSync(path.join(fresh, "src", "index.js"), "src");
    fs.writeFileSync(path.join(fresh, "dist", "index.js"), "dist");
    fs.utimesSync(path.join(fresh, "dist", "index.js"), new Date(), new Date(Date.now() + 60_000));
    const r4 = distStaleOf(tmp, "fresh", ["index.js"]);
    t("distStaleOf：无指纹 + dist 比编辑文件新 → 回落 mtime 口径不过期",
      () => r4.stale === false && r4.fingerprint === "absent");
    const stale = mkPkg("stale");
    fs.writeFileSync(path.join(stale, "dist", "index.js"), "dist");
    fs.writeFileSync(path.join(stale, "src", "late.js"), "newer");
    fs.utimesSync(path.join(stale, "src", "late.js"), new Date(), new Date(Date.now() + 60_000));
    t("distStaleOf：无指纹 + 会话编辑文件比 dist 新 → 过期（>= 口径）",
      () => distStaleOf(tmp, "stale", ["late.js"]).stale === true);
    const noDist = mkPkg("nodist");
    fs.writeFileSync(path.join(noDist, "src", "index.js"), "src");
    fs.rmSync(path.join(noDist, "dist"), { recursive: true, force: true });
    const r5 = distStaleOf(tmp, "nodist", ["index.js"]);
    t("distStaleOf：编辑过 src 但 dist 缺失（从未构建）→ 拦截", () => r5.stale === true && r5.missing === true);
    t("distStaleOf：编辑文件已删除 → 跳过不抛", () => distStaleOf(tmp, "stale", ["gone.js"]).stale === false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ── ⑤ residualFixupLine / insertUnderHeading：残余必须修复项沉淀（纯函数）──
t("residualFixupLine：格式 = review_residual_<date>_<sha8> :: 摘要（列表符号剥除）", (() => {
  const line = residualFixupLine("- 修复 A\n- 修复 B", "salt");
  return line !== null && /^- review_residual_\d{4}-\d{2}-\d{2}_[0-9a-f]{8} :: .+修复 A；修复 B/.test(line);
})());
t("residualFixupLine：空残余项 → null（不沉淀）", residualFixupLine("", "salt") === null);
t("residualFixupLine：纯空白残余项 → null", residualFixupLine("  \n \t ", "salt") === null);
t("residualFixupLine：内容相同盐不同 → key 不同（不同轮次各留一行）",
  residualFixupLine("修 A", "s1") !== residualFixupLine("修 A", "s2"));
t("residualFixupLine：超长残余正文含截断标注 ≤600 码点并显式标注（与 reviewPending 同口径）", (() => {
  const line = residualFixupLine("😀".repeat(2000), "salt");
  const marker = "）:: ";
  const body = line.slice(line.lastIndexOf(marker) + marker.length);
  return Array.from(body).length <= 600 && line.includes("已截断") && line.includes("原文共 2000 字符");
})());
t("F3.1：残余指纹取截断前完整原文（超600尾部变化换 key，不撞幂等跳过）", (() => {
  const key = (l) => l.match(/review_residual_\d{4}-\d{2}-\d{2}_([0-9a-f]{8})/)?.[1];
  const a = residualFixupLine("A".repeat(650) + "尾部甲", "salt");
  const b = residualFixupLine("A".repeat(650) + "尾部乙", "salt");
  const c = residualFixupLine("A".repeat(650) + "尾部甲", "salt");
  return key(a) && key(a) !== key(b) && key(a) === key(c);
})());
t("F3.1：剥离自有段头行（【既有未闭环项】/【本次复审清单】不进正文与指纹）", (() => {
  const wrapped = residualFixupLine("【既有未闭环项】\n- 修复 A\n\n【本次复审清单】\n- 修复 B", "salt");
  const plain = residualFixupLine("- 修复 A\n- 修复 B", "salt");
  return wrapped === plain && !wrapped.includes("【既有未闭环项】") && !wrapped.includes("【本次复审清单】");
})());
t("insertUnderHeading：Open Questions 段末追加（不进下一段）", (() => {
  const md = "# Project Memory\n\n## Facts\n\n## Open Questions\n\n## Constraints\n";
  const next = insertUnderHeading(md, "## Open Questions", "- review_residual_x :: 待跟进");
  const qi = next.indexOf("## Open Questions");
  const ci = next.indexOf("## Constraints");
  return qi >= 0 && ci > qi && next.indexOf("- review_residual_x :: 待跟进") > qi && next.indexOf("- review_residual_x :: 待跟进") < ci;
})());
t("insertUnderHeading：段在文件尾（无下一段）→ 追加不丢内容", (() => {
  const md = "## Open Questions\n";
  const next = insertUnderHeading(md, "## Open Questions", "- r :: x");
  return next.includes("## Open Questions") && next.includes("- r :: x");
})());
t("insertUnderHeading：幂等（同 key 已存在 → 原文不变）", (() => {
  const md = "## Open Questions\n- review_residual_2026-09-24_deadbeef :: 待跟进\n";
  return insertUnderHeading(md, "## Open Questions", "- review_residual_2026-09-24_deadbeef :: 待跟进") === md;
})());
t("insertUnderHeading：段缺失 → 补段落（防御性兜底）", (() => {
  const next = insertUnderHeading("# Project Memory\n", "## Open Questions", "- r :: x");
  return next.includes("## Open Questions") && next.includes("- r :: x");
})());
t("insertUnderHeading：CRLF 文件 → 追加不破坏结构（\\r\\n 归一化处理）", (() => {
  const md = "# P\r\n\r\n## Open Questions\r\n\r\n## Constraints\r\n";
  const next = insertUnderHeading(md, "## Open Questions", "- r :: x");
  return next.includes("## Open Questions") && next.includes("- r :: x") && next.includes("## Constraints");
})());

// ── ⑤-b 残余去重增强（Phase 1 智能自动化）：sha8 锚定跨日去重 / unreviewed 每日一条 / 前缀锚定 ──
t("insertUnderHeading：同 body 不同 date 的残余 → sha8 命中不重复追加（跨日去重）", (() => {
  const today = residualFixupLine("修复 A", "salt");
  const old = today.replace(/review_residual_\d{4}-\d{2}-\d{2}_/, "review_residual_2020-01-01_");
  const md = `## Open Questions\n${old}\n`;
  return insertUnderHeading(md, "## Open Questions", today) === md;
})());
t("insertUnderHeading：旧行无 date（review_residual_<sha8>）同样按 sha8 去重", (() => {
  const today = residualFixupLine("修复 B", "salt");
  const old = today.replace(/review_residual_\d{4}-\d{2}-\d{2}_/, "review_residual_");
  const md = `## Open Questions\n${old}\n`;
  return insertUnderHeading(md, "## Open Questions", today) === md;
})());
t("insertUnderHeading：同 sha8 不同正文（碰撞 fallback 全文比对）→ 追加", (() => {
  const h = "deadbeef";
  const md = `## Open Questions\n- review_residual_2020-01-01_${h} :: 前缀 :: 体甲\n`;
  const next = insertUnderHeading(md, "## Open Questions", `- review_residual_2026-11-23_${h} :: 前缀 :: 体乙`);
  return next !== md && next.includes("体甲") && next.includes("体乙");
})());
t("insertUnderHeading：key 前缀锚定——正文提及同 sha8 不误判已沉淀", (() => {
  const today = residualFixupLine("修复 C", "salt");
  const sha = today.match(/review_residual_\d{4}-\d{2}-\d{2}_([0-9a-f]{8})/)[1];
  const md = `## Open Questions\n- 备注：见 review_residual_2020-01-01_${sha} 历史线索\n`;
  const next = insertUnderHeading(md, "## Open Questions", today);
  return next !== md && next.includes(today);
})());
t("insertUnderHeading：10 位 hex 不作 sha8 命中（\\b 边界）", (() => {
  const today = residualFixupLine("修复 D", "salt");
  const sha = today.match(/review_residual_\d{4}-\d{2}-\d{2}_([0-9a-f]{8})/)[1];
  const md = `## Open Questions\n- review_residual_2020-01-01_${sha}ff :: 前缀 :: 别的正文\n`;
  const next = insertUnderHeading(md, "## Open Questions", today);
  return next !== md;
})());
t("insertUnderHeading：unreviewed 同日不同 reason → 每日一条不重复追加", (() => {
  const a = unreviewedMarkerLine("原因甲");
  const b = unreviewedMarkerLine("原因乙");
  const md = `## Open Questions\n${a}\n`;
  return insertUnderHeading(md, "## Open Questions", b) === md;
})());
t("insertUnderHeading：unreviewed 跨日 → 追加新日一条", (() => {
  const today = unreviewedMarkerLine();
  const old = today.replace(/review_unreviewed_\d{4}-\d{2}-\d{2}/, "review_unreviewed_2020-01-01");
  const md = `## Open Questions\n${old}\n`;
  const next = insertUnderHeading(md, "## Open Questions", today);
  return next !== md && next.includes(old) && next.includes(today);
})());
t("insertUnderHeading：unreviewed 正文提及日期不误判（行首锚定）", (() => {
  const today = unreviewedMarkerLine();
  const date = today.match(/review_unreviewed_(\d{4}-\d{2}-\d{2})/)[1];
  const md = `## Open Questions\n- 备注：见 review_unreviewed_${date} 历史\n`;
  const next = insertUnderHeading(md, "## Open Questions", today);
  return next !== md;
})());

// ── ⑦ degradationSummary：降级/放行审计账本汇总（纯函数）──
t("degradationSummary：无降级 → null（零噪音）", degradationSummary({ degradations: [] }) === null);
t("degradationSummary：无账本字段 → null", degradationSummary({}) === null);
t("degradationSummary：有降级 → 汇总成清单文本", (() => {
  const out = degradationSummary({ degradations: ["a: x", "b: y"] });
  return out !== null && out.includes("a: x") && out.includes("b: y") && out.includes("降级/放行");
})());
t("degradationSummary：重复事件去重", (() => {
  const out = degradationSummary({ degradations: ["a: x", "a: x"] });
  return out !== null && out.indexOf("a: x") === out.lastIndexOf("a: x");
})());
t("degradationSummary：溢出裁剪保留最新（splice 批量）", (() => {
  // recordDegradation 是桶内函数，此处经打包产物间接验证行为不现实；
  // 直接验证账本上限语义：summary 不因长账本崩溃且保序输出
  const many = Array.from({ length: 60 }, (_, i) => `k${i}: d`);
  const out = degradationSummary({ degradations: many });
  return out !== null && out.includes("k59: d") && out.includes("k0: d");
})());
t("consumeDegradationSummary：首次返回汇总并清空账本，二次返回 null，新增只报新增", () => {
  const s = { degradations: ["a: x", "b: y"] };
  const first = consumeDegradationSummary(s);
  const second = consumeDegradationSummary(s);
  s.degradations.push("c: z");
  const third = consumeDegradationSummary(s);
  return first !== null && first.includes("a: x") && first.includes("b: y") &&
    Array.isArray(s.degradations) && s.degradations.length === 0 && second === null &&
    third !== null && third.includes("c: z") && !third.includes("a: x");
});

// ── ⑥ staleDeployOf：部署≠生效检测（纯函数）──
t("staleDeployOf：磁盘指纹与加载期一致 → 不过期", staleDeployOf("abc123", "abc123") === false);
t("staleDeployOf：磁盘指纹变化（部署新版）→ 过期", staleDeployOf("abc123", "def456") === true);
t("staleDeployOf：任一侧指纹不可得 → 恒 false（fail-open，检测关闭）",
  staleDeployOf(null, "abc123") === false && staleDeployOf("abc123", null) === false && staleDeployOf(null, null) === false);

// ── diff→test 关联断言（2026-09-25 多模型审查采纳项 + 层 3 审查修复回归）──
{
  // moduleBasenamesOf：basename 提取（测试中段/尾部后缀剥离、去重、限 8 个、dropped 可见）
  t("moduleBasenamesOf：路径取 basename 去后缀",
    (() => {
      const r = moduleBasenamesOf(["src/auth/login.ts", "plugin\\quality-gate.ts"]);
      return r.names.includes("login") && r.names.includes("quality-gate") && r.dropped === 0;
    })());
  t("moduleBasenamesOf：测试中段剥离 login.test.ts → login（自测试文件反查不 miss）",
    moduleBasenamesOf(["src/login.test.ts"]).names[0] === "login");
  t("moduleBasenamesOf：多段后缀 foo.spec.ts → foo", moduleBasenamesOf(["x/foo.spec.ts"]).names[0] === "foo");
  t("moduleBasenamesOf：声明文件 foo.d.ts → foo（不残留 foo.d 误报）", moduleBasenamesOf(["x/foo.d.ts"]).names[0] === "foo");
  t("moduleBasenamesOf：去重 + 超 limit 计入 dropped（层 3 必须修复项：截断可见）", (() => {
    const r = moduleBasenamesOf(["a.ts", "a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts", "h.ts", "i.ts", "j.ts", "k.ts"]);
    return r.names.length === 8 && r.dropped === 3; // 11 个唯一模块，前 8 入核对，3 个计入 dropped
  })());
  t("moduleBasenamesOf：空输入 → 空数组零 dropped", (() => {
    const r = moduleBasenamesOf([]);
    return r.names.length === 0 && r.dropped === 0;
  })());

  // hasTestRefFor 三态（git repo 环境；git grep -e + pathspec 限定测试目录）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-tref-"));
  const git = (args) => execFileSync("git", args, { cwd: tmp, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }, stdio: ["ignore", "pipe", "pipe"] }).toString();
  git(["init", "-q"]);
  fs.writeFileSync(path.join(tmp, "login.ts"), "export const login = 1;\n");
  fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "tests", "login.test.ts"), 'import { login } from "../login";\n');
  git(["add", "."]);
  git(["commit", "-q", "-m", "base"]);
  // 态1：有 tests 目录 + login 有引用 → missing 为空
  {
    const r = await hasTestRefFor(tmp, ["login"]);
    t("hasTestRefFor：有测试目录且被引用 → missing 空（不警告）", r.skip === false && r.missing.length === 0);
  }
  // 态2：新增无引用模块 → missing 命中
  {
    fs.writeFileSync(path.join(tmp, "wallet.ts"), "export const wallet = 1;\n");
    git(["add", "wallet.ts"]);
    git(["commit", "-q", "-m", "add wallet"]);
    const r = await hasTestRefFor(tmp, ["login", "wallet"]);
    t("hasTestRefFor：编辑模块在测试目录无引用 → missing 命中（警告）", r.skip === false && r.missing.length === 1 && r.missing[0] === "wallet");
  }
  // 假阳性收窄回归（第 2 轮审查必须项）：词边界匹配——util 不被 utility 前缀命中
  {
    fs.writeFileSync(path.join(tmp, "util.ts"), "export const util = 1;\n");
    git(["add", "util.ts"]);
    git(["commit", "-q", "-m", "add util"]);
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "tests", "utility.test.ts"), "import { utility } from 'x'; // utility helper\n");
    git(["add", "tests/utility.test.ts"]);
    git(["commit", "-q", "-m", "utility word"]);
    const r = await hasTestRefFor(tmp, ["util"]);
    t("hasTestRefFor：词边界防前缀假阳性（util ≠ utility）", r.skip === false && r.missing.length === 1 && r.missing[0] === "util");
  }
  // colocate 形态（第 2 轮审查必须项）：无独立测试目录但 src/foo.test.ts 紧邻源码 → 不静默跳过
  {
    const tmp3 = fs.mkdtempSync(path.join(os.tmpdir(), "qg-tref-col-"));
    const g3 = (args) => execFileSync("git", args, { cwd: tmp3, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }, stdio: ["ignore", "pipe", "pipe"] }).toString();
    g3(["init", "-q"]);
    fs.mkdirSync(path.join(tmp3, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmp3, "src", "login.ts"), "export const login = 1;\n");
    fs.writeFileSync(path.join(tmp3, "src", "wallet.ts"), "export const wallet = 1;\n");
    fs.writeFileSync(path.join(tmp3, "src", "login.test.ts"), 'import { login } from "./login";\n');
    g3(["add", "."]);
    g3(["commit", "-q", "-m", "colocate"]);
    const r = await hasTestRefFor(tmp3, ["login", "wallet"]);
    t("hasTestRefFor：colocate 仓库不静默跳过（有 src/*.test.ts 即触发核对）", r.skip === false);
    t("hasTestRefFor：colocate 无引用模块仍命中 missing", r.missing.length === 1 && r.missing[0] === "wallet");
    fs.rmSync(tmp3, { recursive: true, force: true });
  }
  // 态3：无测试目录 → skip 静默
  {
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), "qg-tref-nt-"));
    const g2 = (args) => execFileSync("git", args, { cwd: tmp2, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" }, stdio: ["ignore", "pipe", "pipe"] }).toString();
    g2(["init", "-q"]);
    fs.writeFileSync(path.join(tmp2, "x.ts"), "export const x = 1;\n");
    g2(["add", "."]);
    g2(["commit", "-q", "-m", "b"]);
    const r = await hasTestRefFor(tmp2, ["x"]);
    t("hasTestRefFor：无测试目录 → skip（无测试仓库不产生义务）", r.skip === true);
    t("hasTestRefFor：空名单 → skip（无可核对项）", (await hasTestRefFor(tmp2, [])).skip === true);
    fs.rmSync(tmp2, { recursive: true, force: true });
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── ⑧ persistResidualFixup 触达路径的纯函数前提（fixSection 形态不变，回归保护）──
t("parseReviewVerdict：fixSection 摘要截断 600，fixSectionFull 保留完整清单", (() => {
  const v = parseReviewVerdict(`## 裁决\n不通过\n\n## 必须修复项\n- ${"x".repeat(2000)}`);
  return v.fixSection.length <= 600 && v.fixSectionFull.length > 2000;
})());
t("mergeFixEntries：仅在判空用 trim，首尾空白原文保留且不误判相同", (() => {
  const merged = mergeFixEntries("A", " A ");
  const equal = mergeFixEntries("A", "A");
  const onlyOld = mergeFixEntries("  B  ", "   ");
  return merged.startsWith("【既有未闭环项】\nA\n") && merged.endsWith(" A ") &&
    equal === "A" && onlyOld === "  B  ";
})());
t("F3.2：多轮嵌套扁平化（至多一旧段一本次段），重复报同项幂等去重", (() => {
  const r1 = mergeFixEntries("项A", "项B");
  const r2 = mergeFixEntries(r1, "项C");
  const r3 = mergeFixEntries(r2, "项B");
  return (r2.split("【既有未闭环项】").length - 1) === 1 &&
    (r2.split("【本次复审清单】").length - 1) === 1 &&
    r2.startsWith("【既有未闭环项】\n项A\n\n【本次复审清单】\n项B\n项C") &&
    r3 === r2;
})());
t("F3.2：非自有包装正文恰含同名标签行不误拆（整段逐字保留）", (() => {
  const oldBody = "【既有未闭环项】\n说明\n【本次复审清单】\n细节"; // 单换行，非自有包装
  const r = mergeFixEntries(oldBody, "新项");
  return r.startsWith(`【既有未闭环项】\n${oldBody}\n\n【本次复审清单】\n新项`);
})());
t("F3.2：自有包装旧段 + 普通新项跨侧去重并保持新旧桶", (() => {
  const r = mergeFixEntries(mergeFixEntries("旧1", "旧2"), "旧1");
  return r === "【既有未闭环项】\n旧1\n\n【本次复审清单】\n旧2";
})());
t("isPlaceholderFix：编号/多行/复合否定占位识别，具体条目不被误判", (() => {
  return isPlaceholderFix("1. 无需修复") &&
    isPlaceholderFix("没有必须修复项") &&
    isPlaceholderFix("无需任何修复") &&
    isPlaceholderFix("无需修复\n无需修复") &&
    isPlaceholderFix("无具体必修项") &&
    isPlaceholderFix("无必须修复项") &&
    isPlaceholderFix("暂无必须修复项") &&
    isPlaceholderFix("（无）") &&
    isPlaceholderFix("N/A") &&
    isPlaceholderFix("无需修改") &&
    isPlaceholderFix("无新增必须修复项") &&
    isPlaceholderFix("无（本次无必修项）") &&
    isPlaceholderFix("无（本次审查无必须修复项）") &&
    isPlaceholderFix("无问题") &&
    isPlaceholderFix("暂无问题") &&
    isPlaceholderFix("没有需要修改") &&
    isPlaceholderFix("无遗漏") &&
    isPlaceholderFix("不适用") &&
    isPlaceholderFix("无（审查通过）") &&
    isPlaceholderFix("暂不需要修复") &&
    isPlaceholderFix("暂无需要修改的项") &&
    isPlaceholderFix("未发现必须修复项") &&
    isPlaceholderFix("无待修复项") &&
    !isPlaceholderFix("需要修复") &&
    !isPlaceholderFix("须修改") &&
    !isPlaceholderFix("暂无修复") &&
    !isPlaceholderFix("没有修复") &&
    !isPlaceholderFix("未发现修复方案") &&
    !isPlaceholderFix("暂无需要修改的权限校验") &&
    !isPlaceholderFix("无待修复方案") &&
    !isPlaceholderFix("无（没通过）") &&
    !isPlaceholderFix("修复 Parse 空指针") &&
    !isPlaceholderFix("无需修复，但需补充权限校验") &&
    !isPlaceholderFix("（修复 Parse 空指针）") &&
    !isPlaceholderFix("无（但必须修复权限绕过）") &&
    !isPlaceholderFix("无（无需修改X模块）") &&
    !isPlaceholderFix("无（需补充权限校验）");
})());
t("isPlaceholderFix：常见说明型无必修/括号尾注占位不误判为真实必修",
  () => [
    "无必须修复的项", "没有必须修复的项", "暂无必须修复的项", "无待修复的项",
    "没有发现问题", "本次审查未发现必须修复的问题", "经审查无必须修复项", "无问题。",
    "审查通过", "本次审查通过", "无\n（审查通过）",
    "无（详见建议改进项）", "无（见建议改进项）", "无（仅有非阻断建议）",
    "无（非阻断项，可后续优化）", "无（本次无阻断性问题）", "无（建议后续补充测试）",
    "无（具体见上述分析）", "无（详见上述分析）",
  ].every((s) => isPlaceholderFix(s)));
t("isPlaceholderFix：括号尾注与省略表达不得吞掉真实缺陷/要求修复/安全词",
  () => [
    "无权限控制", "无超时保护", "无鉴权校验", "无输入校验", "无（详见权限绕过位置）",
    "无（详见必须修改清单）", "无（建议修复权限绕过）", "无（虽无高危但需修复权限绕过）",
    "无（无高危，仍需修复 XSS）", "本次修复 a.ts", "无（未通过）",
  ].every((s) => !isPlaceholderFix(s)));
t("parseReviewVerdict：说明型无必修占位不把 PASS 误判 FAIL，「无法裁决」不被括号尾注翻成硬 FAIL",
  () => {
    const passFixes = ["无必须修复的项", "本次审查未发现必须修复的问题", "审查通过", "无（详见建议改进项）", "无（仅有非阻断建议）"];
    for (const f of passFixes) {
      const v = parseReviewVerdict(`## 裁决\n通过\n## 必须修复项\n${f}`);
      if (v.fail || v.inconclusive) return false;
    }
    const inc = parseReviewVerdict("## 裁决\n无法裁决\n## 必须修复项\n无（详见说明）");
    const explicitFail = parseReviewVerdict("## 裁决\n不通过\n## 必须修复项\n无必须修复的项");
    return inc.inconclusive === true && inc.fail === false && explicitFail.fail === true && explicitFail.inconclusive === false;
  });
t("mergeFixEntries：合并标题不特指手动（自动 FAIL 合并复用同函数）",
  () => {
    const m = mergeFixEntries("旧 A", "新 B");
    return m.includes("【既有未闭环项】") && m.includes("【本次复审清单】") && !m.includes("手动");
  });
// ── 查漏补缺六轮（2026-12-22）：新旧实现差分探针确认的现实措辞（五轮白名单仍把 PASS 误翻 FAIL）──
t("isPlaceholderFix：裸否定/范围副词/Markdown·引号包裹/段落标签回显/通过家族/复审前缀占位",
  () => [
    "没有", "没有。", "均无", "都无", "皆无", "审查无", "核对无必须修复项",
    "**无**", "**无必须修复项**", "`无`", "「无」", "“无”", "\"无\"", "【无】",
    "无内容", "没有内容", "空", "（空）",
    "必须修复项：无", "必须修复项: 无", "必修项：无", "**必须修复项**：无",
    "通过", "✅ 通过", "审查结论：通过", "结论：通过", "裁决：通过", "✅ 审查通过", "经审查，通过。",
    "通过（无必须修复项）",
    "本轮复审未发现必须修复项", "本次复审未发现必须修复项",
    "未发现需要修复的问题", "未发现需修复项", "没有必须修复的问题", "- ✅ 均无必须修复项", "1. **无必须修复项**",
  ].every((s) => isPlaceholderFix(s)));
t("isPlaceholderFix：建议/非阻断说明型括号尾注、引号与分节词、零计数尾注、整行括注与分隔线不误判",
  () => [
    "无（详见“建议改进项”）", "无（详见「建议改进项」）", "无（详见建议改进项一节）", "无（详见下方建议改进项）",
    "无（但建议优化错误提示）", "无（但建议补充单元测试）", "无（建议补单测）", "无（建议补充测试用例）",
    "无（建议完善注释）", "无（可后续优化）", "无（可后续改进）", "无（仅建议优化）", "无（仅有建议项）",
    "无（只有非阻断性建议）", "无（仅含非阻断性建议）", "无（存在若干非阻断建议）", "无（其余为建议项）",
    "无（其余均为建议）", "无（0 项）", "无（0条）", "无（共 0 条）", "无（0 个必须修复项）",
    "无（详见建议改进项，不影响交付）", "无（但存在改进空间）",
    "无。\n\n（详见建议改进项）", "---", "无。\n---",
  ].every((s) => isPlaceholderFix(s)));
t("isPlaceholderFix：建议型尾注含修复动词/风险对象/无软宾语的补充动词、回显标签后接真实条目仍为真实项",
  () => [
    "无（建议修复 XSS）", "无（可修复）", "无（后续修复越权）", "无（可选修复）", "无（可行性待定）",
    "无（但建议先修复再交付）", "无（建议优化，但仍需补充权限校验）", "无（建议补充）", "无（建议完善权限校验）",
    "无（建议补充权限校验）", "无（详见建议改进项：权限绕过）", "无（详见建议改进项，但必须修复越权）",
    "（权限绕过）", "必须修复项：越权", "必须修复项：1. XSS 2. CSRF", "核对无误", "审查无法通过",
    "空指针", "没有内容校验", "通过率不足", "无（待修复）", "无（必须修复）",
    "无（0 项已修复，1 项待修复）", "无（建议加固权限校验）", "无（建议增加鉴权）", "无（建议处理空指针）",
    "无（仍有风险）", "无（只是描述：越权可利用）", "可选：越权必须修复", "审查无法通过审核",
    "无（建议优化权限模型）", "无（建议增加鉴权）", "无（可选：权限加固）", "无（建议优化错误提示但涉及敏感信息）",
  ].every((s) => !isPlaceholderFix(s)));
t("parseReviewVerdict：Markdown 包裹/标签回显/建议型尾注不把 PASS 误翻 FAIL；显式不通过遇建议型尾注仍阻断",
  () => {
    for (const f of ["**无**", "必须修复项：无", "无（但建议优化错误提示）", "均无", "通过"]) {
      const v = parseReviewVerdict(`## 裁决\n通过\n## 必须修复项\n${f}`);
      if (v.fail || v.inconclusive) return false;
    }
    const blocked = parseReviewVerdict("## 裁决\n不通过\n## 必须修复项\n无（但建议优化错误提示）");
    return blocked.fail === true && blocked.inconclusive === false;
  });
// ── 查漏补缺七轮（2026-12-22）：裁决行排版修饰误判 inconclusive + 现实「无必修」措辞漏收 ──
t("parseReviewVerdict：加粗/代码符/状态符号/列表标记/标签与审查结论前缀的明确通过判 PASS",
  () => [
    "通过", "**通过**", "`通过`", "✅ 通过", "✅ **通过**", "✔ 通过", "**结论：通过**", "结论：**通过**",
    "审查结论：通过", "最终结论：通过", "裁决：通过", "- 通过", "* 通过", "1. 通过", "### 通过",
    "有条件通过", "**有条件通过**", "通过。", "**通过**。",
  ].every((line) => {
    const v = parseReviewVerdict(`## 双向审查裁决\n## 裁决\n${line}\n## 必须修复项\n无`);
    return v.fail === false && v.inconclusive === false && v.undecided === false;
  }));
t("parseReviewVerdict：排版清洗不放宽否定/疑问/未决/通*过拆字/模板回显裁决（绝不错误 PASS）",
  () => [
    "不通过", "**不通过**", "❌ 不通过", "结论：不通过", "未通过", "无法通过", "不能通过", "不予通过",
    "通过条件不成立", "通过条件不满足", "有条件不通过", "通过？", "可能通过", "通*过", "不*通过", "拟通过",
    "通过 / 有条件通过 / 不通过（三选一）", "三选一：通过 / 有条件通过 / 不通过",
    "## 通过", // 跨段 H2 标题截断后裁决段为空：保持不可判，不跨段猜结论
  ].every((line) => {
    const v = parseReviewVerdict(`## 双向审查裁决\n## 裁决\n${line}\n## 必须修复项\n无`);
    return v.fail || v.inconclusive;
  }));
{
  const { settleReviewOutcome } = mod._export;
  const autoOk = [];
  for (const line of ["**通过**", "✅ 通过", "**结论：通过**"]) {
    const s = { reviewRounds: 0, reviewFailedCount: 0, codeEditV: 2, editVersion: 2 };
    await settleReviewOutcome(s, `## 双向审查裁决\n## 裁决\n${line}\n## 必须修复项\n无`, `k7-${line}`, null, 2);
    autoOk.push(s.dualReviewed === true && s.reviewFailedCount === 0 && s.reviewLastOutcome === "pass" && !s.reviewPending);
  }
  t("带排版修饰的明确 PASS：自动结算记 pass 不记失败计数，手动路径计补审 PASS", autoOk.every(Boolean) &&
    ["**通过**", "✅ 通过"].every((line) =>
      manualReviewOutcome(`## 双向审查裁决\n## 裁决\n${line}\n## 必须修复项\n无`) === "pass"));
}
t("isPlaceholderFix：事项/遗留剩余/非括号尾注/注·说明标签/标题·编号前缀/上方/英文 None found 占位",
  () => [
    "无必须修复事项", "没有必须修复的事项", "无待修复事项", "无修复事项", "无需修复事项", "未发现必须修复事项",
    "无遗留问题", "暂无遗留缺陷", "无剩余问题", "无剩余必须修复项", "无遗留必须修复项", "无遗留事项",
    "无，详见建议改进项", "无，仅有非阻断建议", "无，但建议后续优化", "无，建议补充单元测试", "无：详见建议改进项",
    "无（注：非阻断建议详见下文）", "无（说明：仅建议项）", "（注：详见建议改进项）", "无（备注：建议后续优化）",
    "### 无", "### 无必须修复项", "#### 无", "无（见上方分析）", "（一）无", "（1）无", "① 无",
    "None found", "None identified",
  ].every((s) => isPlaceholderFix(s)));
t("isPlaceholderFix：七轮扩展 fail-closed 护栏（遗留修复裸词/非括号真实要求/注标签后接真实项）不放宽",
  () => [
    "无遗留修复", "无剩余修复", "无剩余风险需确认", "无遗留高危漏洞未修复", "无遗留修复项未处理",
    "无（详见下文）", "无：需修复越权", "无，必须修复权限问题", "无，修复 XSS", "无，越权未修复",
    "无（注：详见权限绕过位置）", "无（注：仍需修复越权）", "无，注：需补充权限校验", "无（说明：必须修复越权）",
    "### 必须修复：越权", "（1）越权读取", "① 越权", "无必须修复事项需跟进", "None of them fixed",
  ].every((s) => !isPlaceholderFix(s)));
t("parseReviewVerdict：段提取只认行首二级标题——H3 标题下真实必修项绝不因截断残余#而静默 PASS，行内##不截段",
  () => {
    const h3Item = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n### 越权读取\n- plugin/a.ts:1 未鉴权");
    const h3Sub = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n### 1. 权限绕过\n### 2. 越权读取");
    const inlineHash = parseReviewVerdict("## 裁决\n不通过\n## 必须修复项\n- a.ts 注释含 ## 字面量仍须修复越权");
    const h3Pass = parseReviewVerdict("## 裁决\n### 通过\n## 必须修复项\n无");
    return h3Item.fail === true && h3Item.inconclusive === false && h3Item.fixSection.includes("越权读取") &&
      h3Sub.fail === true && h3Sub.inconclusive === false &&
      inlineHash.fail === true && inlineHash.fixSection.includes("越权") &&
      h3Pass.fail === false && h3Pass.inconclusive === false;
  });
// ── 查漏补缺八轮（2026-12-22）：段名行内复述劫持 fail-open + 裁决标签装饰/括号编号/标题带冒号 ──
t("parseReviewVerdict：加粗/反引号包裹标签、括号/圈号/中文编号、中括号与冒号起首的明确通过判 PASS",
  () => [
    "**结论**：通过", "`结论`：通过", "**审查结论**：通过", "*最终结论*：通过",
    "（通过）", "【通过】", "（一）通过", "（1）通过", "① 通过", "：通过", "一、通过",
  ].every((line) => {
    const v = parseReviewVerdict(`## 双向审查裁决\n## 裁决\n${line}\n## 必须修复项\n无`);
    return v.fail === false && v.inconclusive === false && v.undecided === false;
  }));
t("parseReviewVerdict：标题行带冒号的单行裁决（## 裁决：通过）判 PASS", () => {
  const v = parseReviewVerdict("## 双向审查裁决\n## 裁决：通过\n## 必须修复项\n无");
  return v.fail === false && v.inconclusive === false && v.undecided === false;
});
t("parseReviewVerdict：八轮扩展负向护栏（装饰后的不通过/待定/条件不成立绝不 PASS）",
  () => ["**结论**：不通过", "（不通过）", "【不通过】", "（一）不通过", "：不通过", "（通过性待定）", "【通过条件不成立】"]
    .every((line) => {
      const v = parseReviewVerdict(`## 双向审查裁决\n## 裁决\n${line}\n## 必须修复项\n无`);
      return v.fail || v.inconclusive;
    }));
t("parseReviewVerdict：段名行内复述不得劫持段起点——行首真实段获胜（fail-open 修复）",
  () => {
    const adv = parseReviewVerdict("## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n按协议输出：## 裁决 通过 ## 必须修复项 无\n## 裁决\n不通过\n## 必须修复项\n- 越权读取");
    const advPass = parseReviewVerdict("## 双向审查裁决（a × b → c）\n先复述协议：## 裁决 不通过 ## 必须修复项 越权\n## 裁决\n通过\n## 必须修复项\n无");
    const colonFix = parseReviewVerdict("## 双向审查裁决\n## 必须修复项：无\n## 裁决\n不通过");
    const noRealSection = parseReviewVerdict("## 双向审查裁决（a × b → c）\n按协议输出：## 裁决 通过 ## 必须修复项 无\n## 建议改进项\n- x");
    return adv.fail === true && adv.inconclusive === false && adv.fixSection.includes("越权") &&
      advPass.fail === false && advPass.inconclusive === false &&
      colonFix.fail === true && colonFix.inconclusive === false &&
      noRealSection.inconclusive === true; // 无行首真实段：按不可判处理，不采信行内复述
  });
// ── 查漏补缺九轮（2026-12-22）：缩进/引用块段标题落入 inconclusive 首次 fail-open（真基线 672f33e 差分实证）──
t("parseReviewVerdict：缩进(1-3/4空格、tab)与引用块(>/紧凑>/带缩进引用)段标题不落入 inconclusive（真「不通过/真实必修项」必须 FAIL）",
  () => {
    const forms = [
      [" ", " "], ["  ", "  "], ["   ", "   "], ["    ", "    "], ["\t", "\t"],
      ["> ", "> "], [">", ">"], ["  > ", "  > "],
    ];
    return forms.every(([pre, bodyPre]) => {
      const mk = (v, f) => `## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n${pre}## 裁决\n${bodyPre}${v}\n${pre}## 必须修复项\n${bodyPre}${f}\n${pre}## 建议改进项\n${bodyPre}- 可选风格建议\n`;
      const p = parseReviewVerdict(mk("通过", "无"));
      const f1 = parseReviewVerdict(mk("不通过", "- 必修：修复越权"));
      const f2 = parseReviewVerdict(mk("通过", "- 真实问题：修复越权 X"));
      const f3 = parseReviewVerdict(mk("不通过", "无"));
      const decFail = parseReviewVerdict(mk("**结论**：不通过", "（无）"));
      return p.fail === false && p.inconclusive === false &&
        f1.fail === true && f1.inconclusive === false && f1.fixSection.includes("越权") &&
        f2.fail === true && f2.inconclusive === false && f2.fixSection.includes("真实问题") &&
        f3.fail === true && f3.inconclusive === false &&
        decFail.fail === true && decFail.inconclusive === false;
    });
  });
t("parseReviewVerdict：九轮截段安全边界——未知缩进 ## 不截段（防假 PASS），段名边界不串段，行内复述仍不采信",
  () => {
    // 未知缩进标题（代码/示例注释）出现在两条真实必修项之间：不得截断 fixSection
    const mid = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n- 必修项 A\n  ## 示例配置说明\n- 必修项 B\n## 建议改进项\n- 可选");
    // 标题名前缀相近（## 裁决说明）不得冒名 ## 裁决
    const nearName = parseReviewVerdict("## 双向审查裁决\n## 裁决说明\n仅说明格式\n## 裁决\n不通过\n## 必须修复项\n无");
    // 引用块形态的行内散文复述（> 按协议…）同样不得劫持段起点
    const quoteProse = parseReviewVerdict("## 双向审查裁决\n> 按协议输出：## 裁决 通过 ## 必须修复项 无\n## 裁决\n不通过\n## 必须修复项\n- 越权读取");
    return mid.fail === true && mid.inconclusive === false &&
      mid.fixSectionFull.includes("必修项 A") && mid.fixSectionFull.includes("必修项 B") && !mid.fixSectionFull.includes("可选") &&
      nearName.fail === true && nearName.inconclusive === false && nearName.verdictLine.startsWith("不通过") &&
      quoteProse.fail === true && quoteProse.inconclusive === false && quoteProse.fixSection.includes("越权读取");
  });
// ── 查漏补缺十轮（2026-12-22）：围栏示例模板/装饰示例劫持、空必修段静默 PASS ──
t("parseReviewVerdict：围栏代码块内示例模板不得劫持真实段（真实不通过与必修项必须 FAIL）", () => {
  const templ = "## 双向审查裁决\n输出格式示例：\n```markdown\n## 裁决\n通过\n## 必须修复项\n无\n```\n";
  const fail = parseReviewVerdict(templ + "## 裁决\n不通过\n## 必须修复项\n- 越权读取");
  const pass = parseReviewVerdict(templ + "## 裁决\n通过\n## 必须修复项\n无");
  const fencedOnlyPass = parseReviewVerdict("```markdown\n## 裁决\n通过\n## 必须修复项\n无\n```");
  const mid = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n无\n```\n## 示例\n```\n- 真实越权\n## 建议改进项\n- y");
  const inlineTick = parseReviewVerdict("## 裁决\n通过\n```code```\n## 必须修复项\n- 越权");
  return fail.fail === true && fail.inconclusive === false && fail.fixSection.includes("越权读取") &&
    pass.fail === false && pass.inconclusive === false &&
    fencedOnlyPass.fail === false && fencedOnlyPass.inconclusive === false &&
    mid.fail === true && mid.inconclusive === false && mid.fixSectionFull.includes("真实越权") &&
    inlineTick.fail === true && inlineTick.inconclusive === false;
});
t("parseReviewVerdict：引用/缩进示例标题不压列首真实裁决；多层引用与标题尾随闭 # 均可解析", () => {
  const quoteTempl = parseReviewVerdict("## 双向审查裁决\n> ## 裁决\n> 通过\n> ## 必须修复项\n> 无\n## 裁决\n不通过\n## 必须修复项\n- 越权");
  const indentTempl = parseReviewVerdict("## 双向审查裁决\n    ## 裁决\n    通过\n    ## 必须修复项\n    无\n## 裁决\n不通过\n## 必须修复项\n- 越权");
  const nestedQuote = parseReviewVerdict("## 双向审查裁决\n>> ## 裁决\n>> 不通过\n>> ## 必须修复项\n>> - 越权读取");
  const hashFail = parseReviewVerdict("## 裁决 ##\n不通过\n## 必须修复项\n无");
  const hashPass = parseReviewVerdict("## 裁决 ##\n通过\n## 必须修复项\n无");
  const quotedEnd = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n> ## 建议改进项\n> - x\n- 真实越权\n## 建议改进项\n- y");
  const detailsPass = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n无\n<details>\n## 裁决\n不通过\n## 必须修复项\n- 假\n</details>");
  const detailsFail = parseReviewVerdict("## 裁决\n不通过\n## 必须修复项\n- 越权\n<details>\n## 裁决\n通过\n## 必须修复项\n无\n</details>");
  return quoteTempl.fail === true && quoteTempl.fixSection.includes("越权") &&
    indentTempl.fail === true && indentTempl.fixSection.includes("越权") &&
    nestedQuote.fail === true && nestedQuote.inconclusive === false && nestedQuote.fixSection.includes("越权读取") &&
    hashFail.fail === true && hashFail.inconclusive === false && hashPass.fail === false && hashPass.inconclusive === false &&
    quotedEnd.fail === true && quotedEnd.fixSectionFull.includes("真实越权") &&
    detailsPass.fail === false && detailsPass.inconclusive === false &&
    detailsFail.fail === true && detailsFail.inconclusive === false && detailsFail.fixSection.includes("越权");
});
t("parseReviewVerdict：H3 标题与括注后缀不再落入 inconclusive fail-open；纯（三选一）回显行不占首行", () => {
  const h3Fail = parseReviewVerdict("### 裁决\n不通过\n### 必须修复项\n- 越权");
  const h3Pass = parseReviewVerdict("### 裁决\n通过\n### 必须修复项\n无");
  const h3SuffixFail = parseReviewVerdict("### 裁决（三选一）\n不通过\n### 必须修复项（无）");
  const h3SuffixPass = parseReviewVerdict("### 裁决（三选一）\n通过\n### 必须修复项（无）");
  const h2SuffixFail = parseReviewVerdict("## 裁决（三选一）\n不通过\n## 必须修复项\n无");
  const h2SuffixPass = parseReviewVerdict("## 裁决（三选一）\n通过\n## 必须修复项（无）");
  const inlineFail = parseReviewVerdict("## 裁决（不通过）\n## 必须修复项\n无");
  const inlinePass = parseReviewVerdict("## 裁决（通过）\n## 必须修复项\n无");
  const fixSuffixItem = parseReviewVerdict("## 裁决\n通过\n## 必须修复项（越权）\n");
  const labelEcho = parseReviewVerdict("## 裁决\n（三选一）\n不通过\n## 必须修复项\n无");
  const boldFail = parseReviewVerdict("**## 裁决**\n不通过\n**## 必须修复项**\n- 越权");
  const boldPass = parseReviewVerdict("**## 裁决**\n通过\n**## 必须修复项**\n无");
  const dupFailThenPass = parseReviewVerdict("## 裁决\n不通过\n## 必须修复项\n- 越权\n## 裁决\n通过\n## 必须修复项\n无");
  const dupPassThenFail = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n无\n## 裁决\n不通过\n## 必须修复项\n- 越权");
  const dupPassPass = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n无\n## 裁决\n通过\n## 必须修复项\n无");
  return h3Fail.fail === true && h3Fail.inconclusive === false && h3Fail.fixSection.includes("越权") &&
    h3Pass.fail === false && h3Pass.inconclusive === false &&
    h3SuffixFail.fail === true && h3SuffixFail.inconclusive === false &&
    h3SuffixPass.fail === false && h3SuffixPass.inconclusive === false &&
    h2SuffixFail.fail === true && h2SuffixFail.inconclusive === false &&
    h2SuffixPass.fail === false && h2SuffixPass.inconclusive === false &&
    inlineFail.fail === true && inlineFail.inconclusive === false &&
    inlinePass.fail === false && inlinePass.inconclusive === false &&
    fixSuffixItem.fail === true && fixSuffixItem.inconclusive === false &&
    labelEcho.fail === true && labelEcho.inconclusive === false &&
    boldFail.fail === true && boldFail.inconclusive === false && boldFail.fixSection.includes("越权") &&
    boldPass.fail === false && boldPass.inconclusive === false &&
    dupFailThenPass.fail === true && dupFailThenPass.inconclusive === false &&
    dupFailThenPass.verdictLine.includes("不通过") && dupFailThenPass.fixSectionFull.includes("越权") &&
    dupPassThenFail.fail === true && dupPassThenFail.inconclusive === false &&
    dupPassThenFail.fixSectionFull.includes("越权") &&
    dupPassPass.fail === false && dupPassPass.inconclusive === false;
});
t("parseReviewVerdict：H4/加粗段名/emoji/BOM/全角空格/围栏必修/详情必修/不同意通过均 fail-closed", () => {
  const h4Fail = parseReviewVerdict("#### 裁决\n不通过\n## 必须修复项\n- 越权");
  const h4Pass = parseReviewVerdict("#### 裁决\n通过\n## 必须修复项\n无");
  const h2BoldFail = parseReviewVerdict("## **裁决**\n不通过\n## **必须修复项**\n- 越权");
  const h2BoldPass = parseReviewVerdict("## **裁决**\n通过\n## **必须修复项**\n无");
  const emojiFail = parseReviewVerdict("## 🔴 裁决\n不通过\n## 🔴 必须修复项\n- 越权");
  const fullwidthFail = parseReviewVerdict("## 裁决\u3000\n不通过\n## 必须修复项\n- 越权");
  const bomPass = parseReviewVerdict("\uFEFF## 裁决\n通过\n## 必须修复项\n无");
  const fencedFix = parseReviewVerdict("```\n## 必须修复项\n- 越权读取\n```\n## 裁决\n通过");
  const fencedPlaceholder = parseReviewVerdict("```\n## 必须修复项\n无\n```\n## 裁决\n通过");
  const detailsInFix = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details>\n- 越权\n</details>");
  const disagree = parseReviewVerdict("## 裁决\n不同意通过\n## 必须修复项\n- 越权");
  const disagreePass = parseReviewVerdict("## 裁决\n不同意通过\n## 必须修复项\n无");
  return h4Fail.fail === true && h4Fail.inconclusive === false && h4Fail.fixSection.includes("越权") &&
    h4Pass.fail === false && h4Pass.inconclusive === false &&
    h2BoldFail.fail === true && h2BoldFail.inconclusive === false && h2BoldFail.fixSection.includes("越权") &&
    h2BoldPass.fail === false && h2BoldPass.inconclusive === false &&
    emojiFail.fail === true && emojiFail.inconclusive === false && emojiFail.fixSection.includes("越权") &&
    fullwidthFail.fail === true && fullwidthFail.inconclusive === false && fullwidthFail.fixSection.includes("越权") &&
    bomPass.fail === false && bomPass.inconclusive === false &&
    fencedFix.fail === true && fencedFix.inconclusive === false && fencedFix.fixSection.includes("越权读取") &&
    fencedPlaceholder.fail === false && fencedPlaceholder.inconclusive === false &&
    detailsInFix.fail === true && detailsInFix.inconclusive === false && detailsInFix.fixSection.includes("越权") &&
    disagree.fail === true && disagree.inconclusive === false && disagree.undecided === false &&
    disagreePass.fail === true && disagreePass.inconclusive === false && disagreePass.undecided === false;
});
t("parseReviewVerdict：超长空白/长注前缀/海量尾注不 ReDoS、不爆栈（性能回归）", () => {
  const t0 = Date.now();
  const spaced = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n无（均" + " ".repeat(4000) + "X）");
  const elapsedSpaced = Date.now() - t0;
  const t1 = Date.now();
  const labels = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n无（" + "注：".repeat(3000) + "无）");
  const elapsedLabels = Date.now() - t1;
  const t2 = Date.now();
  const manyNotes = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n无" + "（详见建议改进项）".repeat(500));
  const elapsedNotes = Date.now() - t2;
  return spaced.fail === true && elapsedSpaced < 1000 &&
    labels.fail === false && labels.inconclusive === false && elapsedLabels < 1000 &&
    manyNotes.fail === true && elapsedNotes < 1000;
});
t("parseReviewVerdict：必须修复项标题存在但段体全空 → inconclusive（不得与「无」同判 PASS）", () => {
  const emptyPass = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n\n## 建议改进项\n- x");
  const emptyFail = parseReviewVerdict("## 裁决\n不通过\n## 必须修复项\n\n## 建议改进项\n- x");
  const twoFix = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n\n## 建议改进项\n- y\n## 必须修复项\n- 越权");
  return emptyPass.fail === false && emptyPass.inconclusive === true && emptyPass.missingFixSection === false &&
    emptyFail.fail === true && emptyFail.inconclusive === false &&
    twoFix.fail === true && twoFix.fixSection.includes("越权");
});
t("parseReviewVerdict：纯排版行/空折叠块必修段 → 空段 inconclusive（不得静默 PASS，也不得误判 FAIL）", () => {
  const sep = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n---");
  const stars = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n***");
  const bullet = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n-");
  const emptyDetails = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details>\n</details>");
  const emptySummary = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details>\n<summary>\n</summary>\n</details>");
  const emptyComment = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<!--\n\n-->");
  return sep.fail === false && sep.inconclusive === true && sep.missingFixSection === false &&
    stars.fail === false && stars.inconclusive === true &&
    bullet.fail === false && bullet.inconclusive === true &&
    emptyDetails.fail === false && emptyDetails.inconclusive === true &&
    emptySummary.fail === false && emptySummary.inconclusive === true &&
    emptyComment.fail === false && emptyComment.inconclusive === true &&
    isPlaceholderFix("---\n***\n-") && isPlaceholderFix("<details>\n</details>") &&
    isPlaceholderFix("<!--\n\n-->");
});
t("parseReviewVerdict：紧凑/跨行包裹壳按整段剥壳判空（异源复审必修项：紧凑空折叠块不得被标签行当条目误判 FAIL）", () => {
  const compactDetails = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details></details>");
  const compactSummary = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details><summary></summary></details>");
  const attrEmpty = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details open><summary></summary>\n</details>");
  const quotedGt = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details title=\"a > b\"></details>");
  const quotedGtSingle = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details data-x='a>b'><summary></summary></details>");
  const upperTag = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<DETAILS><SUMMARY></SUMMARY></DETAILS>");
  // summary 内若确有正文（哪怕只是「明细」标签词）按真实条目 fail-closed 判 FAIL：宁多复审一轮，不静默放行
  const attrLabel = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details open><summary>明细</summary>\n</details>");
  // 第三轮必修项：引号值跨行会把后续正文吞进「标签」删除（fail-open）；标签名边界不精确会误删
  // `<details-foo>`；未闭合引号一律不匹配。三者都必须保留正文 → fail-closed 判 FAIL。
  const quoteOverStrip = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details title=\">\n- 越权读取\n</details>\n\">");
  const tagNameBoundary = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details-foo></details-foo>");
  const tagNamePrefix = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<detailsfoo></detailsfoo>");
  const unclosedQuote = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details title=\"a > b>");
  // 第四轮必修项：未引号属性区与引号值都不得跨行（含 \r），超长引号值不得匹配；属性区不得跨过另一个
  // 标签起点。四类都必须保留正文 → fail-closed 判 FAIL（否则真实必修项被吞成 inconclusive）。
  const unquotedCrossLine = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details open\n- 越权读取\n>");
  const openTagCrossLine = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details\n- 越权读取\n</details>");
  const closeTagCrossLine = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n</details\n- 越权读取\n>");
  const crInQuoted = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details title=\"\r- 越权读取\r</details>\r\">");
  const overlongQuoted = parseReviewVerdict(`## 裁决\n通过\n## 必须修复项\n<details title="${"a".repeat(201)}"></details>`);
  const crossTagStart = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details open - 越权读取 </details>");
  // 第五轮必修项：未引号属性区只认受控记号（裸值限 ASCII 安全集），引号值禁 `<`，整标签总长上限 2000。
  const singleLineSwallow = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details open - 越权读取>");
  const slashSwallow = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details/foo - 越权读取>");
  const quotedWithLt = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details title=\"<summary>x</summary>\">");
  const overlongTag = parseReviewVerdict(`## 裁决\n通过\n## 必须修复项\n<details ${Array.from({ length: 64 }, (_, i) => `data-x${i}="${"a".repeat(200)}"`).join(" ")}></details>`);
  // 合法但较长的单值（199 字符）仍在限内 → 空折叠块仍判空段 inconclusive；制表符分隔属性同属合法
  const longButLegal = parseReviewVerdict(`## 裁决\n通过\n## 必须修复项\n<details data-x="${"a".repeat(199)}"><summary></summary></details>`);
  const tabAttr = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details\topen><summary></summary></details>");
  // 第六轮必修项：属性名首字符不得为 `:`；闭合标签不得带属性；属性值若含列表标记或非 ASCII 字符
  // （承载正文）整个标签不剥 → 字面量保留判 FAIL。`<!-->`/`<!--->` 按 HTML 规范是完整空注释。
  const colonAttrName = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details :x></details>");
  const closeTagAttr = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n</details x=1>");
  const attrListMarker = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details open data-x=\"- 越权读取\"></details>");
  const attrNonAscii = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details title=\"明细\"></details>");
  const abruptEmptyComment = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<!-->");
  const abruptEmptyComment2 = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<!--->");
  // 已知残余（第六轮 review-accepted）：ASCII 裸值与合法属性不可区分，仍按壳剥除 → 空段 inconclusive
  // （inconclusive 不写通过缓存、交付说明标注「按未审查交付」，不是静默 PASS）
  const asciiBareValue = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details data-x=fix-parse-null></details>");
  return compactDetails.fail === false && compactDetails.inconclusive === true &&
    compactSummary.fail === false && compactSummary.inconclusive === true &&
    attrEmpty.fail === false && attrEmpty.inconclusive === true &&
    quotedGt.fail === false && quotedGt.inconclusive === true &&
    quotedGtSingle.fail === false && quotedGtSingle.inconclusive === true &&
    upperTag.fail === false && upperTag.inconclusive === true &&
    attrLabel.fail === true && attrLabel.inconclusive === false &&
    quoteOverStrip.fail === true && quoteOverStrip.inconclusive === false &&
    tagNameBoundary.fail === true && tagNameBoundary.inconclusive === false &&
    tagNamePrefix.fail === true && tagNamePrefix.inconclusive === false &&
    unclosedQuote.fail === true && unclosedQuote.inconclusive === false &&
    unquotedCrossLine.fail === true && unquotedCrossLine.inconclusive === false &&
    openTagCrossLine.fail === true && openTagCrossLine.inconclusive === false &&
    closeTagCrossLine.fail === true && closeTagCrossLine.inconclusive === false &&
    crInQuoted.fail === true && crInQuoted.inconclusive === false &&
    overlongQuoted.fail === true && overlongQuoted.inconclusive === false &&
    crossTagStart.fail === true && crossTagStart.inconclusive === false &&
    singleLineSwallow.fail === true && singleLineSwallow.inconclusive === false &&
    slashSwallow.fail === true && slashSwallow.inconclusive === false &&
    quotedWithLt.fail === true && quotedWithLt.inconclusive === false &&
    overlongTag.fail === true && overlongTag.inconclusive === false &&
    longButLegal.fail === false && longButLegal.inconclusive === true &&
    tabAttr.fail === false && tabAttr.inconclusive === true &&
    colonAttrName.fail === true && colonAttrName.inconclusive === false &&
    closeTagAttr.fail === true && closeTagAttr.inconclusive === false &&
    attrListMarker.fail === true && attrListMarker.inconclusive === false &&
    attrNonAscii.fail === true && attrNonAscii.inconclusive === false &&
    abruptEmptyComment.fail === false && abruptEmptyComment.inconclusive === true &&
    abruptEmptyComment2.fail === false && abruptEmptyComment2.inconclusive === true &&
    asciiBareValue.fail === false && asciiBareValue.inconclusive === true &&
    isPlaceholderFix("<details></details>") &&
    isPlaceholderFix("<details><summary></summary></details>") &&
    isPlaceholderFix("<details open><summary></summary>\n</details>") &&
    isPlaceholderFix("<details title=\"a > b\"></details>") &&
    isPlaceholderFix("<details data-x='a>b'><summary></summary></details>") &&
    isPlaceholderFix("<DETAILS><SUMMARY></SUMMARY></DETAILS>") &&
    !isPlaceholderFix("<details open><summary>明细</summary>\n</details>") &&
    !isPlaceholderFix("<details title=\">\n- 越权读取\n</details>\n\">") &&
    !isPlaceholderFix("<details-foo></details-foo>") &&
    !isPlaceholderFix("<detailsfoo></detailsfoo>") &&
    !isPlaceholderFix("<details title=\"a > b>") &&
    !isPlaceholderFix("<details open\n- 越权读取\n>") &&
    !isPlaceholderFix("<details\n- 越权读取\n</details>") &&
    !isPlaceholderFix("</details\n- 越权读取\n>") &&
    !isPlaceholderFix("<details title=\"\r- 越权读取\r</details>\r\">") &&
    !isPlaceholderFix(`<details title="${"a".repeat(201)}"></details>`) &&
    !isPlaceholderFix("<details open - 越权读取 </details>") &&
    !isPlaceholderFix("<details open - 越权读取>") &&
    !isPlaceholderFix("<details/foo - 越权读取>") &&
    !isPlaceholderFix("<details title=\"<summary>x</summary>\">") &&
    !isPlaceholderFix(`<details ${Array.from({ length: 64 }, (_, i) => `data-x${i}="${"a".repeat(200)}"`).join(" ")}></details>`) &&
    isPlaceholderFix(`<details data-x="${"a".repeat(199)}"><summary></summary></details>`) &&
    isPlaceholderFix("<details\topen><summary></summary></details>") &&
    !isPlaceholderFix("<details :x></details>") &&
    !isPlaceholderFix("</details x=1>") &&
    !isPlaceholderFix("<details open data-x=\"- 越权读取\"></details>") &&
    !isPlaceholderFix("<details title=\"明细\"></details>") &&
    isPlaceholderFix("<!-->") &&
    isPlaceholderFix("<!--->") &&
    isPlaceholderFix("<details data-x=fix-parse-null></details>");
});
t("parseReviewVerdict：注释内占位剥壳后按占位 PASS；注释内真实条目/标签字面量剥壳后仍判 FAIL（不得降级 inconclusive）", () => {
  const commentPlaceholder = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<!-- 无 -->");
  const commentPlaceholderMulti = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<!--\n无\n-->");
  const commentItem = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<!-- - 越权读取 -->");
  const commentTagLiteral = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<!-- <details> -->");
  const compactItem = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details><summary>- 越权读取</summary></details>");
  const detailsItem = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n<details>\n- 越权读取\n</details>");
  const itemWithTagLiteral = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n- 修复 <details> 标签解析");
  return commentPlaceholder.fail === false && commentPlaceholder.inconclusive === false &&
    commentPlaceholderMulti.fail === false && commentPlaceholderMulti.inconclusive === false &&
    commentItem.fail === true && commentItem.inconclusive === false &&
    commentTagLiteral.fail === true && commentTagLiteral.inconclusive === false &&
    compactItem.fail === true && compactItem.inconclusive === false &&
    detailsItem.fail === true && detailsItem.inconclusive === false && detailsItem.fixSection.includes("越权读取") &&
    itemWithTagLiteral.fail === true && itemWithTagLiteral.inconclusive === false &&
    isPlaceholderFix("<!-- 无 -->") && isPlaceholderFix("<!--\n无\n-->") &&
    !isPlaceholderFix("<!-- - 越权读取 -->") && !isPlaceholderFix("<!-- <details> -->") &&
    !isPlaceholderFix("<details><summary>- 越权读取</summary></details>") &&
    !isPlaceholderFix("<details>\n- 越权读取\n</details>") &&
    !isPlaceholderFix("- 修复 <details> 标签解析");
});
t("insertUnderHeading：段前无空行（文件头紧贴）→ 追加不劈段", (() => {
  const md = "# P\n## Open Questions\n";
  const next = insertUnderHeading(md, "## Open Questions", "- r :: x");
  return next.includes("- r :: x") && next.includes("# P");
})());

// ── 修复 G：eslintConfigIn（目录配置探测，进程级只缓存 true）──
{
  t("eslintConfigIn：空/null 目录 → false（不跑诊断）", eslintConfigIn("") === false && eslintConfigIn(null) === false);
  for (const cfg of ["eslint.config.mjs", ".eslintrc.json", "eslint.config.js", ".eslintrc"]) {
    // 进程级缓存 → 每个配置形态必须用独立目录（同目录首探测结果永久复用）
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-esl-"));
    t(`eslintConfigIn：有 ${cfg} → true`, (() => { fs.writeFileSync(path.join(tmp, cfg), "x\n"); return eslintConfigIn(tmp) === true; })());
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-esl-"));
    t("eslintConfigIn：无配置目录 → false", eslintConfigIn(tmp) === false);
    // 审查建议项修复：false 不缓存——中途新增 eslint 配置本会话即生效（装依赖带配置进来是常见流）
    fs.writeFileSync(path.join(tmp, "eslint.config.mjs"), "x\n");
    t("eslintConfigIn：false 后中途加配置 → true（false 不缓存，热生效）", eslintConfigIn(tmp) === true);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-esl-"));
    fs.writeFileSync(path.join(tmp, "eslint.config.mjs"), "x\n");
    t("eslintConfigIn：true 后删配置仍 true（true 缓存命中）", eslintConfigIn(tmp) === true);
    fs.rmSync(path.join(tmp, "eslint.config.mjs"), { force: true });
    t("eslintConfigIn：同目录第二次调用走缓存", eslintConfigIn(tmp) === true);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ── 修复 F：reviewRetryAllowed（失败后重审判定，纯函数）──
const rrs = (over) => ({ dualReviewed: true, codeEditV: 5, reviewFailedAtCodeEditV: 4, reviewFailedCount: 1, ...over });
t("reviewRetryAllowed：从未失败（起点 0）→ false（常规口径覆盖）", reviewRetryAllowed({ dualReviewed: false, codeEditV: 3, reviewFailedAtCodeEditV: 0, reviewFailedCount: 0 }) === false);
t("reviewRetryAllowed：失败后有新代码编辑 → true（交付节点重审一次）", reviewRetryAllowed(rrs({})) === true);
t("reviewRetryAllowed：失败后无新编辑（同一素材）→ false（不重烧）", reviewRetryAllowed(rrs({ codeEditV: 4, reviewFailedAtCodeEditV: 4 })) === false);
t("reviewRetryAllowed：连续两败（count≥2）→ false（停止自动重审，交付需显式接受）", reviewRetryAllowed(rrs({ reviewFailedCount: 2 })) === false);
t("reviewRetryAllowed：count 超上限更不重审", reviewRetryAllowed(rrs({ reviewFailedCount: 5 })) === false);
t("reviewRetryAllowed：桶字段缺失 → false（fail-open 不误触发）", reviewRetryAllowed(null) === false && reviewRetryAllowed({}) === false);

// ── 查漏补缺三轮（2026-10-27）：reviewEntryDue（交付节点自动审查启动资格，堵 OR 旁路）──
const red = (over) => ({ dualReviewed: true, codeEditV: 6, dualReviewedAtCodeEditV: 5, reviewFailedAtCodeEditV: 5, reviewFailedCount: 1, ...over });
t("reviewEntryDue：从未审查 → true", reviewEntryDue({ dualReviewed: false, codeEditV: 3 }) === true);
t("reviewEntryDue：当前版本已审通过（fresh PASS）→ false",
  reviewEntryDue({ dualReviewed: true, codeEditV: 5, dualReviewedAtCodeEditV: 5, reviewFailedAtCodeEditV: 0, reviewFailedCount: 0 }) === false);
t("reviewEntryDue：上次失败(count=1)后新代码编辑 → true（重审一次）", reviewEntryDue(red({})) === true);
t("reviewEntryDue：上次失败(count=1)后无新编辑 → false（同素材不重烧）", reviewEntryDue(red({ codeEditV: 5 })) === false);
t("reviewEntryDue：连续失败达上限(count≥2)后新代码编辑 → false（停止自动重烧，OR 旁路回归）",
  reviewEntryDue(red({ reviewFailedCount: 2 })) === false);
t("reviewEntryDue：PASS 后新代码编辑 → true（C1：新改动绝不静默跳审）",
  reviewEntryDue({ dualReviewed: true, codeEditV: 6, dualReviewedAtCodeEditV: 5, reviewFailedAtCodeEditV: 0, reviewFailedCount: 0 }) === true);
t("reviewEntryDue：FAIL 轮次上限放行(count<2)后新代码编辑 → true（F 修复：可再试）",
  reviewEntryDue(red({})) === true);
t("reviewEntryDue：FAIL 轮次上限放行且 count≥2 → false（升级人工）",
  reviewEntryDue(red({ reviewFailedCount: 2 })) === false);
t("reviewEntryDue：显式 outcome=fail + count≥2 + 新编辑 → false（单点标记优先于等值回退）",
  reviewEntryDue(red({ reviewLastOutcome: "fail", reviewFailedCount: 2 })) === false);
t("reviewEntryDue：显式 outcome=fail + count=1 + 新编辑 → true（重审一次）",
  reviewEntryDue(red({ reviewLastOutcome: "fail" })) === true);
t("reviewEntryDue：显式 outcome=pass 且 failedAt 与豁免版本同值（半写态/不变量违例）→ 保守按失败收口（count<2+新编辑 → 重审）",
  reviewEntryDue(red({ reviewLastOutcome: "pass" })) === true);
t("reviewEntryDue：outcome=pass 半写态 + count≥2 → false（违例不静默放行，升级人工）",
  reviewEntryDue(red({ reviewLastOutcome: "pass", reviewFailedCount: 2 })) === false);
t("reviewEntryDue：缺标记回退等值启发（red 未带 outcome → failedAt==dualReviewedAt 判失败收口）",
  reviewEntryDue(red({})) === true && reviewEntryDue(red({ reviewFailedCount: 2 })) === false);
t("reviewEntryDue：普通 FAIL 轮1 pending（未终态、未写 outcome）修复后新编辑 → true（C1 分流无条件重审）",
  reviewEntryDue({ codeEditV: 6, dualReviewed: false, dualReviewedAtCodeEditV: 3, reviewFailedAtCodeEditV: 0, reviewLastOutcome: null, reviewFailedCount: 0 }) === true);

// ── 手动 dual_review 进程内预算终态（dr-2026-12-21.1）：纯函数矩阵 ──
const budgetUntil = Date.now() + 60_000;
const budgetState = (over) => ({ codeEditV: 2, reviewBudgetUntil: budgetUntil, reviewBudgetCodeEditV: 2, ...over });
const reviewBudgetActiveFn = mod._export.reviewBudgetActive;
t("reviewBudgetActive：until>now 且版本对齐 → true", reviewBudgetActiveFn(budgetState({})) === true);
t("reviewBudgetActive：到期（until<=now）→ false", reviewBudgetActiveFn(budgetState({}), budgetUntil) === false);
t("reviewBudgetActive：新代码编辑（codeEditV 前进）→ false", reviewBudgetActiveFn(budgetState({ codeEditV: 3 })) === false);
t("reviewBudgetActive：null/缺字段/非法 until → false",
  reviewBudgetActiveFn(null) === false && reviewBudgetActiveFn({}) === false &&
  reviewBudgetActiveFn({ codeEditV: 1, reviewBudgetCodeEditV: 1, reviewBudgetUntil: "bad" }) === false);
t("reviewEntryDue：预算 active → false（停止模型自动入口）",
  reviewEntryDue({ dualReviewed: false, codeEditV: 2, reviewBudgetUntil: budgetUntil, reviewBudgetCodeEditV: 2 }) === false);
t("reviewEntryDue：预算到期恢复原规则（未审 → true）",
  reviewEntryDue({ dualReviewed: false, codeEditV: 2, reviewBudgetUntil: Date.now() - 1, reviewBudgetCodeEditV: 2 }) === true);
t("reviewEntryDue：新代码编辑后预算失效恢复原规则（未审 → true）",
  reviewEntryDue({ dualReviewed: false, codeEditV: 3, reviewBudgetUntil: budgetUntil, reviewBudgetCodeEditV: 2 }) === true);
const bpState = (over) => ({ codeEditV: 2, reviewBudgetUntil: budgetUntil, reviewBudgetCodeEditV: 2, reviewPending: { kind: "review-budget", editVersion: 0, codeEditV: 2, verdictLine: "x", fixSection: "x" }, ...over });
t("reviewPendingBlocks：review-budget active → true", reviewPendingBlocks(bpState({})) === true);
t("reviewPendingBlocks：review-budget 到期 / 新代码编辑 → false（不误伤其它 pending 语义）",
  reviewPendingBlocks(bpState({ reviewBudgetUntil: Date.now() - 1 })) === false &&
  reviewPendingBlocks(bpState({ codeEditV: 3 })) === false &&
  reviewPendingBlocks({ codeEditV: 2, reviewPending: { kind: "fail", editVersion: 0, codeEditV: 2 } }) === true);

// ── 修复 F：unreviewedMarkerLine（连续失败达上限的持久留痕格式）──
t("unreviewedMarkerLine：review_unreviewed_<date> 前缀 + 补审指引", (() => {
  const line = unreviewedMarkerLine();
  return /^- review_unreviewed_\d{4}-\d{2}-\d{2} :: .+层 3 待显式接受\/人工补审/.test(line) &&
    /dual_review/.test(line);
})());
t("unreviewedMarkerLine：同毫秒内两次调用相同（幂等沉淀前提）", unreviewedMarkerLine() === unreviewedMarkerLine());
t("unreviewedMarkerLine：自定义原因进入留痕（非路由模型阻断可读）", (() => {
  const line = unreviewedMarkerLine("单模型选定模型无法经 openllamas 网关路由");
  return line.includes("单模型选定模型无法经 openllamas 网关路由") && /review_unreviewed_/.test(line);
})());

// ── 修复 B：todoAnchorLines（验收清单压缩锚点，纯函数）──
{
  const todos = [
    { content: "验收清单：①test 全绿 ②插件契约", status: "completed" },
    { content: "实现 F 修复", status: "in_progress" },
    { content: "实现 B 修复", status: "pending" },
    { content: "跑全量回归", status: "in_progress" },
  ];
  const lines = todoAnchorLines(todos);
  t("todoAnchorLines：含注入标记与进度（1/4）", lines[0].includes("验收清单（quality-gate 注入）") && lines[0].includes("1/4"));
  t("todoAnchorLines：未完成项以 [ ] 列出", lines.some((l) => l.includes("- [ ] 实现 F 修复")) && lines.some((l) => l.includes("- [ ] 实现 B 修复")));
  t("todoAnchorLines：已完成项不进清单", !lines.join("\n").includes("①test 全绿"));
  t("todoAnchorLines：全完成 → []（零噪音）", todoAnchorLines([{ content: "x", status: "completed" }]).length === 0);
  t("todoAnchorLines：空/非数组 → []", todoAnchorLines([]).length === 0 && todoAnchorLines(null).length === 0 && todoAnchorLines(undefined).length === 0);
  t("todoAnchorLines：单条目超 120 按码点截断", (() => {
    const out = todoAnchorLines([{ content: "x".repeat(300), status: "in_progress" }]);
    return out.some((l) => l.includes("x".repeat(120) + "…") && !l.includes("x".repeat(121)));
  })());
  t("todoAnchorLines：代理对安全截断（不劈 emoji）", (() => {
    const out = todoAnchorLines([{ content: "🎉".repeat(100), status: "in_progress" }]);
    return !out.join("\n").includes("\uFFFD");
  })());
  t("todoAnchorLines：超 15 条未完成 → 溢出行可见", (() => {
    const many = Array.from({ length: 20 }, (_, i) => ({ content: `task-${i}`, status: "pending" }));
    const out = todoAnchorLines(many);
    return out.some((l) => l.includes("另有 5 条未完成项"));
  })());
}

// ── 修复 C：driftCheckDue（过半漂移自检判定，纯函数）──
const dcs = (over) => ({ driftChecked: false, lastTodos: [
  { content: "验收清单", status: "completed" }, { content: "a", status: "completed" },
  { content: "b", status: "in_progress" }, { content: "c", status: "pending" },
], ...over });
t("driftCheckDue：完成过半（2/4）→ true", driftCheckDue(dcs({})) === true);
t("driftCheckDue：未过半（1/4）→ false（太早，纯噪音）", driftCheckDue(dcs({ lastTodos: [
  { content: "验收清单", status: "completed" }, { content: "a", status: "in_progress" },
  { content: "b", status: "pending" }, { content: "c", status: "pending" },
] })) === false);
t("driftCheckDue：已提醒过（driftChecked）→ false（一次性）", driftCheckDue(dcs({ driftChecked: true })) === false);
t("driftCheckDue：单条清单 → false（无从漂移）", driftCheckDue(dcs({ lastTodos: [{ content: "x", status: "completed" }] })) === false);
t("driftCheckDue：空 todos / null 桶 → false", driftCheckDue({ driftChecked: false, lastTodos: [] }) === false && driftCheckDue(null) === false);
t("driftCheckDue：无 completed → false", driftCheckDue(dcs({ lastTodos: [
  { content: "a", status: "in_progress" }, { content: "b", status: "pending" },
] })) === false);
t("driftCheckDue：全完成（done==total）→ false（内聚 guard，不依赖调用点）", driftCheckDue(dcs({ lastTodos: [
  { content: "a", status: "completed" }, { content: "b", status: "completed" },
], driftChecked: false })) === false);

// ── 查漏补缺（2026-09-26 复审）：诊断退出码语义（tsc/ruff 与 eslint 同口径）──
// 审查必须修复项只点了 eslint，tsc/ruff 同类假降级（检出诊断 = exit 1 被误记为「运行失败」）
// 一并修掉：exit 1 = 正常诊断产出；exit≥2 / 非数字 code（超时被杀/ENOENT）= 真失败。
t("diagRunFailureOf：null（无 err）→ false", diagRunFailureOf(null) === false && diagRunFailureOf(undefined) === false);
t("diagRunFailureOf：exit 0 → false", diagRunFailureOf({ code: 0 }) === false);
t("diagRunFailureOf：exit 1（tsc 类型错误 / ruff·eslint 违规 = 正常产出）→ false", diagRunFailureOf({ code: 1 }) === false);
t("diagRunFailureOf：exit 2（配置/内部错误）→ true", diagRunFailureOf({ code: 2 }) === true);
t("diagRunFailureOf：非数字 code（超时被杀/ENOENT/信号）→ true",
  diagRunFailureOf({ code: null }) === true && diagRunFailureOf({ code: "ENOENT" }) === true && diagRunFailureOf({ killed: true }) === true);
t("diagRunFailureOf：信号终止（code=null 且 signal 非空）→ true（勿优化成 code>1，null>1 为 false 会漏判）",
  diagRunFailureOf({ code: null, signal: "SIGTERM" }) === true);
// 策略锚定断言（审查必须修复项）：exit 1 一律视为诊断产出——含 eslint --max-warnings 超阈值
// 触发的 exit 1。此断言防「语义漂移」（有人日后改成 warn 计数则本测试变红）。
t("策略锚定：exit 1 恒为诊断产出（含 --max-warnings 超阈值）→ 不记降级", diagRunFailureOf({ code: 1 }) === false);
t("策略锚定：只有 exit≥2 与非退出码形态才判工具失败（反例：exit 3 亦失败）", diagRunFailureOf({ code: 3 }) === true);

// ── 查漏补缺：委派调用识别（白名单 + 大小写归一；复审必须修复项：不得以参数存在判委派）──
t("isDelegateCall：task → true", isDelegateCall("task") === true);
t("isDelegateCall：大小写变体 Task/AGENT_MANAGER → true", isDelegateCall("Task") === true && isDelegateCall("AGENT_MANAGER") === true);
t("isDelegateCall：agent_manager → true", isDelegateCall("agent_manager") === true);
t("isDelegateCall：未知工具名即使带 subagent_type → false（参数存在不得判委派，误判会吞提醒）",
  isDelegateCall("spawn_subagent") === false && isDelegateCall("edit") === false);
t("isDelegateCall：空/空白/非字符串 tool → false", isDelegateCall("") === false && isDelegateCall(undefined) === false && isDelegateCall(null) === false);
t("isDelegateCall：首尾空白 trim 归一（' task ' → true）", isDelegateCall(" task ") === true && isDelegateCall("\tAGENT_MANAGER\n") === true);
t("isDelegateCall：非字符串对象/数字 → false（不抛异常）", isDelegateCall({}) === false && isDelegateCall(5) === false);

// ── 查漏补缺：reviewFailPrefix 显式判空（复审建议项：不得把『无记录』强转为『第 0 轮』）──
t("reviewFailPrefix：round=undefined → 不输出轮次括号（显式判空）",
  reviewFailPrefix({ reviewFailedCount: 4 }) === "连续 4 次失败；");
t("reviewFailPrefix：round=0 → 1-based 显示第 1 轮", reviewFailPrefix({ reviewFailedCount: 2, reviewFailedAtRound: 0 }) === "连续 2 次失败（最近一次在第 1 轮）；");
t("reviewFailPrefix：round=1 → 第 2 轮；count 非法 → 0 防御", reviewFailPrefix({ reviewFailedCount: 2, reviewFailedAtRound: 1 }) === "连续 2 次失败（最近一次在第 2 轮）；" && reviewFailPrefix({}) === "连续 0 次失败；");
t("reviewFailPrefix：字符串数字容忍（'2'/'1' → 正常输出，复审建议项）", reviewFailPrefix({ reviewFailedCount: "2", reviewFailedAtRound: "1" }) === "连续 2 次失败（最近一次在第 2 轮）；");
t("reviewFailPrefix：负数/NaN 非法值走判空分支", reviewFailPrefix({ reviewFailedCount: -1, reviewFailedAtRound: -1 }) === "连续 0 次失败；" && reviewFailPrefix({ reviewFailedCount: NaN, reviewFailedAtRound: NaN }) === "连续 0 次失败；");

// ── 修复 B：双插件 compacting 钩子合并语义（compaction-anchor + quality-gate 共存）──
// 层 3 审查必须修复项 B：两插件同注册 experimental.session.compacting，钩子顺序不可知——
// 无论谁先跑，两份锚点都必须存活（追加合并、按各自标记幂等、绝不互相覆盖）。
{
  const caBundle = path.join(os.tmpdir(), `ca-test-${process.pid}.mjs`);
  execFileSync(process.execPath, [esbuildBin, path.join(ROOT, "plugin", "compaction-anchor.ts"),
    "--bundle", "--platform=node", "--format=esm", "--external:node:*", `--outfile=${caBundle}`], { stdio: "inherit" });
  const ca = await import(pathToFileURL(caBundle).href);
  fs.rmSync(caBundle, { force: true });
  const caFactory = Object.values(ca).find((v) => typeof v === "function");
  const qgFactory = mod.QualityGate ?? mod.default;

  // 双插件钩子实例化（最小桩 ctx：client.messages 抛错 → compaction-anchor 走退化路径仍注入锚点）
  const stubCtx = { directory: ROOT, client: { session: { messages: async () => { throw new Error("stub"); } } }, $: null };
  const caHooks = await caFactory(stubCtx);
  const qgHooks = await qgFactory({ directory: ROOT });
  const runHook = async (hooks, out, sessionID) => {
    await hooks["experimental.session.compacting"]({ sessionID }, out);
  };

  // 场景 1：quality-gate 先注入（有未完成 todo）→ compaction-anchor 后跑 → 追加共存
  {
    const out = { context: [] };
    // 先喂 quality-gate 桶（经 todowrite after 钩子记录 lastTodos——直接调 compacting 前置状态）
    // compacting 钩子读 bucketOf(sessionID)，此处经 qgHooks["tool.execute.after"] 注入 todo 痕迹
    await qgHooks["tool.execute.after"](
      { tool: "todowrite", sessionID: "t-merge", args: { todos: [{ content: "验收清单：①npm test 全绿", status: "completed" }, { content: "实现 B 修复", status: "in_progress" }] } },
      {},
    );
    await runHook(qgHooks, out, "t-merge"); // quality-gate 先
    await runHook(caHooks, out, "t-merge"); // compaction-anchor 后（client 抛错 → 退化注入锚点行）
    const joined = out.context.join("\n");
    t("合并：quality-gate 先注入清单锚点存活", joined.includes("验收清单（quality-gate 注入）"));
    t("合并：compaction-anchor 后跑锚点共存（追加不覆盖）", joined.includes("压缩锚点（必须保留）"));
    t("合并：两份锚点都在（顺序无关共存）", out.context.some((l) => String(l).includes("验收清单（quality-gate 注入）")) && out.context.some((l) => String(l).includes("压缩锚点（必须保留）")));
  }
  // 场景 2：compaction-anchor 先注入 → quality-gate 后跑 → 追加共存
  {
    const out = { context: [] };
    await qgHooks["tool.execute.after"](
      { tool: "todowrite", sessionID: "t-merge2", args: { todos: [{ content: "验收清单：①npm test 全绿", status: "completed" }, { content: "实现 B 修复", status: "in_progress" }] } },
      {},
    );
    await runHook(caHooks, out, "t-merge2"); // compaction-anchor 先
    await runHook(qgHooks, out, "t-merge2"); // quality-gate 后
    const joined = out.context.join("\n");
    t("合并：compaction-anchor 先注入锚点存活", joined.includes("压缩锚点（必须保留）"));
    t("合并：quality-gate 后跑清单共存（追加不覆盖）", joined.includes("验收清单（quality-gate 注入）"));
  }
  // 场景 3：重复调用幂等（各插件第二次跑不重复注入）
  {
    const out = { context: [] };
    await qgHooks["tool.execute.after"](
      { tool: "todowrite", sessionID: "t-merge3", args: { todos: [{ content: "验收清单：①x", status: "completed" }, { content: "实现 B 修复", status: "in_progress" }] } },
      {},
    );
    await runHook(caHooks, out, "t-merge3");
    await runHook(qgHooks, out, "t-merge3");
    await runHook(caHooks, out, "t-merge3"); // 第二次
    await runHook(qgHooks, out, "t-merge3"); // 第二次
    const tagCount = out.context.filter((l) => String(l).includes("验收清单（quality-gate 注入）")).length;
    const anchorCount = out.context.filter((l) => String(l).includes("压缩锚点（必须保留）")).length;
    t("合并：quality-gate 钩子重复调用只注入一次（标记幂等）", tagCount === 1);
    t("合并：compaction-anchor 重复调用只注入一次（标记幂等）", anchorCount === 1);
  }
  // 场景 5（F1）：合成 user part 过滤——后台/压缩续跑/唤醒噪声不进原话锚点与文件计数
  {
    const msgs = [
      { info: { role: "user" }, parts: [{ type: "text", text: "真实需求：修 A" }] },
      { info: { role: "user" }, parts: [{ type: "text", text: "<task id=\"t1\">子代理完成 noise.ts</task>", metadata: { background: true } }] },
      { info: { role: "user" }, parts: [{ type: "text", text: "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.", metadata: { compaction_continue: true } }] },
      { info: { role: "user" }, parts: [{ type: "text", text: "[scheduled wakeup] 检查 scheduled.ts", metadata: { background: true, wakeup: true, wakeupID: "w" } }] },
    ];
    const caHooks2 = await caFactory({ ...stubCtx, client: { session: { messages: async () => ({ data: msgs }) } } });
    const out = { context: [] };
    await runHook(caHooks2, out, "t-filter");
    const joined = out.context.join("\n");
    t("F1：compaction-anchor 过滤合成 user part（原话/文件均不被噪声挤出）",
      () => joined.includes("真实需求：修 A") && joined.includes("用户原话 1 条") &&
        !joined.includes("scheduled") && !joined.includes("noise.ts"));
  }
  // 场景 4：全完成 todo → quality-gate 零注入（compaction-anchor 独占正常）
  {
    const out = { context: [] };
    await qgHooks["tool.execute.after"](
      { tool: "todowrite", sessionID: "t-merge4", args: { todos: [{ content: "验收清单：全绿", status: "completed" }] } },
      {},
    );
    await runHook(qgHooks, out, "t-merge4");
    await runHook(caHooks, out, "t-merge4");
    t("合并：全完成清单零注入（不产生噪音锚点）", !out.context.some((l) => String(l).includes("验收清单（quality-gate 注入）")));
  }
  // 场景 5（P3 + 层3 r2 必修①，2026-10-13 需求覆盖专项）：用户原话全量锚定——结构化过滤 + 首条必留 + 折叠摘要
  {
    const mkMsg = (role, text, id) => ({ info: { role, id }, parts: [{ type: "text", text }] });
    const fakeMsgs = {
      "t-asks": [
        mkMsg("user", "初始需求：实现甲、乙、丙"),
        mkMsg("user", "<system-reminder>噪音块</system-reminder>"),
        mkMsg("user", "[quality-gate 回合出口门禁 #1/2] 注入", "msg_quality_gate_exit_t_1"),
        mkMsg("user", "[maintenance-heartbeat] 维护告警不是需求", "msg_maintenance_heartbeat_t_1"),
        ...Array.from({ length: 10 }, (_, i) => mkMsg("user", `追加${i}`)),
        mkMsg("user", "<div>最后一条：还要丁</div>"),
        mkMsg("user", "a".repeat(159) + "😀😀"), // 代理对边界：159+emoji → 160 码点截断不碎代理对
        mkMsg("user", "再看一下 src/测试文件.ts 的处理"), // CJK 文件名入关键文件锚点
      ],
    };
    const caHooks2 = await caFactory({
      directory: ROOT,
      client: { session: { messages: async ({ path }) => ({ data: fakeMsgs[path.id] ?? [] }) } },
      $: null,
    });
    const out = { context: [] };
    await runHook(caHooks2, out, "t-asks");
    const joined = out.context.join("\n");
    t("P3：首条原话必留（任务起源不因超限折叠丢失）", joined.includes("实现甲、乙、丙"));
    t("P3：最近原话保留（<div> 输入不误杀）+ 中段折叠摘要可见", joined.includes("还要丁") && joined.includes("中段") && joined.includes("追加0"));
    t("P3：注入块（reminder / quality-gate / maintenance-heartbeat）不入原话锚点",
      !joined.includes("噪音块") && !joined.includes("回合出口门禁") && !joined.includes("维护告警不是需求"));
    t("P3：折叠时标题标注节选（总数 > 实列行数）", joined.includes("节选"));
    t("P3：截断不碎代理对（emoji 未被切半）",
      !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(joined));
    t("P3：中文文件名入关键文件锚点（extractFiles 并入 CJK 字符集）", joined.includes("测试文件.ts"));

    const revOut = { context: [] };
    const revMsgs = ["AAA", "BBB"].map((tail) => mkMsg("user", "Q".repeat(160) + tail));
    const caRev = await caFactory({
      directory: ROOT,
      client: { session: { messages: async () => ({ data: revMsgs }) } },
      $: null,
    });
    await runHook(caRev, revOut, "t-ask-revisions");
    const revJoined = revOut.context.join("\n");
    t("P3：压缩锚点按完整原话去重（同前缀、不同修订尾部均保留）",
      revJoined.includes("用户原话 2 条") && revJoined.includes("AAA") && revJoined.includes("BBB"));

    const longMsgs = Array.from({ length: 15 }, (_, i) => mkMsg("user", `需求${i}：${"长".repeat(50)}`));
    const caLong = await caFactory({
      directory: ROOT,
      client: { session: { messages: async () => ({ data: longMsgs }) } },
      $: null,
    });
    const longOut = { context: [] };
    await runHook(caLong, longOut, "t-ask-long-summary");
    const folded = longOut.context.join("\n").split("\n").find((line) => line.includes("中段 8 条省略")) ?? "";
    t("P3：中段折叠摘要完整落入 200 码点行预算（含溢出标记和闭合括号）",
      Array.from(folded).length <= 200 && folded.endsWith("）") && folded.includes("…）"));
  }
}

// ── 查漏补缺（2026-09-26 复审）：钩子副作用回归 ──
// ① 高风险登记（曾误删 s.highRisk.add → isComplexDelivery 高风险分支死掉）；
// ② C 修复提醒的委派痕迹：task/agent_manager 调用必须入池，否则「已委派」不可见，
//    提醒对已委派会话误报（提醒失灵即噪音）。
{
  const qgFactory2 = mod.QualityGate ?? mod.default;
  const hooks = await qgFactory2({ directory: ROOT });

  await hooks["tool.execute.after"](
    { tool: "edit", sessionID: "t-hr", args: { filePath: "src/auth/login.ts" } }, { output: "" });
  const sHr = mod._export.bucketOf({ sessionID: "t-hr" });
  t("高风险编辑 → s.highRisk 登记（isComplexDelivery 高风险命中即触发不失效）",
    (sHr?.highRisk?.size ?? 0) > 0 && isComplexDelivery(sHr, ["src/auth/login.ts"]) === true);

  const out1 = { output: "" };
  await hooks["tool.execute.after"](
    { tool: "edit", sessionID: "t-remind", args: { filePath: "src/payment/pay.ts" } }, out1);
  t("高风险直接编辑（无委派痕迹）→ 越级提醒出现", String(out1.output).includes("高风险文件提醒"));
  const out2 = { output: "" };
  await hooks["tool.execute.after"](
    { tool: "edit", sessionID: "t-remind", args: { filePath: "src/payment/refund.ts" } }, out2);
  t("越级提醒一次封顶：同会话第二次高风险编辑不重复提醒", !String(out2.output).includes("高风险文件提醒"));

  const out3 = { output: "" };
  await hooks["tool.execute.after"](
    { tool: "task", sessionID: "t-deleg", args: { subagent_type: "general", description: "实现支付高风险改动" } }, { output: "" });
  await hooks["tool.execute.after"](
    { tool: "edit", sessionID: "t-deleg", args: { filePath: "src/payment/pay.ts" } }, out3);
  t("已委派（task general 痕迹入池）→ 高风险编辑不误提醒",
    !String(out3.output).includes("高风险文件提醒") &&
    (mod._export.bucketOf({ sessionID: "t-deleg" })?.delegated ?? []).some((r) => String(r).startsWith("task ")));

  // 大小写变体（审查必须修复项）：Task 工具名归一后同样登记
  const out3b = { output: "" };
  await hooks["tool.execute.after"](
    { tool: "Task", sessionID: "t-deleg2", args: { subagent_type: "general" } }, { output: "" });
  t("大小写变体：Task 登记进 s.delegated（归一化小写）",
    (mod._export.bucketOf({ sessionID: "t-deleg2" })?.delegated ?? []).some((r) => String(r).startsWith("task ")));

  // 委派登记不早退（审查必须修复项）：task 调用后同会话 edit 仍正常入 edited
  const out3c = { output: "" };
  await hooks["tool.execute.after"](
    { tool: "task", sessionID: "t-deleg3", args: { subagent_type: "general" } }, { output: "" });
  await hooks["tool.execute.after"](
    { tool: "edit", sessionID: "t-deleg3", args: { filePath: "src/util/helper.ts" } }, out3c);
  const sD3 = mod._export.bucketOf({ sessionID: "t-deleg3" });
  t("委派登记不阻断通用路径：后续 edit 正常入 edited（无 early-return）",
    (sD3?.edited?.size ?? 0) > 0 && (sD3?.delegated ?? []).length > 0);

  // 委派工具本身不产生 edited/highRisk 副作用（审查建议项）：task 调用只登记 delegated
  const sD4 = mod._export.bucketOf({ sessionID: "t-deleg4" });
  await hooks["tool.execute.after"](
    { tool: "task", sessionID: "t-deleg4", args: { subagent_type: "general", description: "auth 高风险实现" } }, { output: "" });
  t("委派工具自身不误记 edited/highRisk（只入 delegated）",
    (sD4?.delegated ?? []).length === 1 && (sD4?.edited?.size ?? 0) === 0 && (sD4?.highRisk?.size ?? 0) === 0);

  await hooks["tool.execute.after"](
    { tool: "edit", sessionID: "t-manual-fail-cache", args: { filePath: "src/util/review-cache.ts" } }, { output: "" });
  const sManualFail = mod._export.bucketOf({ sessionID: "t-manual-fail-cache" });
  sManualFail.dualReviewed = true;
  sManualFail.dualReviewedAtCodeEditV = sManualFail.codeEditV;
  sManualFail.reviewLastOutcome = "pass";
  sManualFail.reviewFailedCount = 2;
  sManualFail.reviewFailedAtCodeEditV = sManualFail.codeEditV;
  sManualFail.reviewFailedAtRound = 1;
  sManualFail.reviewCache = { key: "same-subject", verdict: "## 裁决\n通过\n\n## 必须修复项\n无" };
  sManualFail.reviewGen = 7;
  sManualFail.reviewInFlight = { key: "old", gen: 7, promise: Promise.resolve({ ok: true }), startedAt: Date.now() };
  await hooks["tool.execute.after"](
    { tool: "dual_review", sessionID: "t-manual-fail-cache", args: { subject: "same diff" } },
    { output: "## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n不通过\n## 必须修复项\n- 修复真实回归" },
  );
  t("人工 FAIL 撤销旧自动 PASS/失败计数：清缓存/在途并递增世代，允许同素材自动重审",
    sManualFail.reviewCache === null && sManualFail.reviewInFlight === null && sManualFail.reviewGen === 8 &&
    sManualFail.dualReviewed === false && sManualFail.reviewFailedCount === 0 &&
    sManualFail.reviewFailedAtCodeEditV === 0 && sManualFail.reviewLastOutcome === null &&
    sManualFail.reviewPending?.fixSection?.includes("修复真实回归") &&
    reviewEntryDue(sManualFail) === true);

  const unknownSid = "t-unknown-single-isolation";
  await hooks["tool.execute.after"](
    { tool: "edit", sessionID: unknownSid, args: { filePath: "src/auth/unknown-single.ts" } }, { output: "" });
  await hooks["tool.execute.after"](
    { tool: "bash", sessionID: unknownSid, args: { command: "npm test" } }, { output: "", exitCode: 0 });
  const unknownOut = { output: "" };
  await hooks["tool.execute.after"](
    { tool: "todowrite", sessionID: unknownSid, args: { todos: [{ content: "完成复杂交付", status: "completed" }] } }, unknownOut);
  const sUnknown = mod._export.bucketOf({ sessionID: unknownSid });
  t("session API 不可用且无法判定 single：按未审阻断，不回落配置多模型",
    sUnknown.reviewPending?.kind === "unreviewed" &&
    /模型隔离状态不可判定/.test(sUnknown.reviewPending?.verdictLine ?? "") &&
    !sUnknown.reviewInFlight);
}

// ── vE2 插件契约（quality-gate.ts 自身）：唯一函数导出 = 工厂 ──
t("vE2 契约：quality-gate 恰好 1 个函数导出（QualityGate/default 同引用）+ _export 无 server", (() => {
  const fnByRef = new Map();
  let hasServerInExport = false;
  for (const [k, v] of Object.entries(mod)) {
    if (typeof v !== "function") {
      if (v && typeof v === "object" && typeof v.server === "function") hasServerInExport = true;
      continue;
    }
    if (!fnByRef.has(v)) fnByRef.set(v, k);
  }
  return fnByRef.size === 1 && !hasServerInExport;
})());
t("vE2 契约：_export 含 staleDeployOf / degradationSummary / residualFixupLine（⑤⑥⑦⑧ 全在位）",
  typeof mod._export?.staleDeployOf === "function" &&
  typeof mod._export?.degradationSummary === "function" &&
  typeof mod._export?.residualFixupLine === "function" &&
  typeof mod._export?.insertUnderHeading === "function");
t("vE2 契约：_export 含 F/B/C/G 修复新纯函数（reviewRetryAllowed/reviewEntryDue/todoAnchorLines/unreviewedMarkerLine/driftCheckDue/eslintConfigIn）",
  typeof mod._export?.reviewRetryAllowed === "function" &&
  typeof mod._export?.reviewEntryDue === "function" &&
  typeof mod._export?.todoAnchorLines === "function" &&
  typeof mod._export?.unreviewedMarkerLine === "function" &&
  typeof mod._export?.driftCheckDue === "function" &&
  typeof mod._export?.eslintConfigIn === "function");
t("vE2 契约：_export 含手动预算终态判定 reviewBudgetActive",
  typeof mod._export?.reviewBudgetActive === "function");

// ── C1 修复回归（2026-09-27 查漏补缺）：手动 dual_review 豁免绑定 dualReviewedAtCodeEditV ──
// 漏洞：手动补审置 dualReviewed=true 后继续编辑代码，交付节点 !s.dualReviewed 已为 false →
// 新改动永久跳审（旧裁决 subject 窄于全量 diff，不覆盖新编辑）。修复后豁免要求版本对齐。
{
  const qgFactory3 = mod.QualityGate ?? mod.default;
  const hooks3 = await qgFactory3({ directory: ROOT });
  const sessC1 = "t-c1";
  // 前置：一次代码编辑（codeEditV: 0 → 1）
  await hooks3["tool.execute.after"](
    { tool: "edit", sessionID: sessC1, args: { filePath: "src/auth/login.ts" } }, { output: "" });
  const sC1a = mod._export.bucketOf({ sessionID: sessC1 });
  t("C1 前置：代码编辑推进 codeEditV（=1）",
    (sC1a?.codeEditV ?? 0) === 1);
  // 手动补审（codeEditV>0 → 置 dualReviewed + 绑定版本）
  await hooks3["tool.execute.after"](
    { tool: "dual_review", sessionID: sessC1, args: { subject: "交付审查" } },
    { output: "## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n通过\n\n## 必须修复项\n无" });
  const sC1b = mod._export.bucketOf({ sessionID: sessC1 });
  t("C1：手动补审置 dualReviewed 并绑定 dualReviewedAtCodeEditV（=1）",
    sC1a?.dualReviewed === true && (sC1b?.dualReviewedAtCodeEditV ?? 0) === 1);
  // 补审后再编辑代码（codeEditV: 1 → 2）→ 版本不对齐 → 豁免失效
  await hooks3["tool.execute.after"](
    { tool: "edit", sessionID: sessC1, args: { filePath: "src/auth/session.ts" } }, { output: "" });
  const sC1d = mod._export.bucketOf({ sessionID: sessC1 });
  const staleC1 = (sC1d?.codeEditV ?? 0) !== (sC1d?.dualReviewedAtCodeEditV ?? 0);
  t("C1：补审后新代码编辑 → 版本不对齐（豁免失效，交付节点须重审）",
    (sC1d?.codeEditV ?? 0) === 2 && staleC1 === true);
  // 补审后仅编辑文档（codeEditV 不推进）→ 版本仍对齐 → 豁免维持
  const sessC1b = "t-c1-doc";
  await hooks3["tool.execute.after"](
    { tool: "edit", sessionID: sessC1b, args: { filePath: "src/auth/login.ts" } }, { output: "" });
  await hooks3["tool.execute.after"](
    { tool: "dual_review", sessionID: sessC1b, args: { subject: "交付审查" } },
    { output: "## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n通过\n\n## 必须修复项\n无" });
  await hooks3["tool.execute.after"](
    { tool: "edit", sessionID: sessC1b, args: { filePath: "README.md" } }, { output: "" });
  const sC1c = mod._export.bucketOf({ sessionID: sessC1b });
  t("C1：补审后纯文档编辑不触发重审（codeEditV 不前进，豁免维持）",
    (sC1c?.codeEditV ?? 0) === 1 && (sC1c?.dualReviewedAtCodeEditV ?? 0) === 1);
  // 拒绝/失败的手动审查不得被当成补审（单模型非网关模型的拒绝串不能清 pending）
  const sessRefused = "t-c1-refused";
  await hooks3["tool.execute.after"](
    { tool: "edit", sessionID: sessRefused, args: { filePath: "src/auth/login.ts" } }, { output: "" });
  await hooks3["tool.execute.after"](
    { tool: "dual_review", sessionID: sessRefused, args: { subject: "交付审查" } },
    { output: "dual_review: 单模型会话的选定模型无法解析或不在 openllamas 网关，已拒绝本次审查。" });
  const sRefused = mod._export.bucketOf({ sessionID: sessRefused });
  t("C1：拒绝/失败的手动 dual_review 不计为补审（不清 pending、不置 dualReviewed）",
    sRefused?.dualReviewed !== true);
  // 已通过的手动补审若后续被 FAIL 裁决否定，必须撤销旧豁免以便自动重审
  await hooks3["tool.execute.after"](
    { tool: "dual_review", sessionID: sessC1, args: { subject: "交付复审" } },
    { output: "## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n不通过\n## 必须修复项\n- 修 X" });
  const sAfterFail = mod._export.bucketOf({ sessionID: sessC1 });
  t("C1：手动 FAIL 裁决撤销旧 dualReviewed，交付节点可重新自动审查",
    sAfterFail?.dualReviewed === false);
  t("C1：手动 FAIL 写入当前版本 FAIL pending（具体必修项可被阻断文案展示）",
    sAfterFail?.reviewPending?.codeEditV === sAfterFail?.codeEditV &&
    String(sAfterFail?.reviewPending?.fixSection ?? "").includes("修 X") &&
    reviewPendingBlocks(sAfterFail) === true);
}

// ── 手动 dual_review 进程内预算终态：钩子集成（dr-2026-12-21.1） ──
{
  const qgFactoryB = mod.QualityGate ?? mod.default;
  const hooksB = await qgFactoryB({ directory: ROOT });
  const budgetOut = (over = {}) => JSON.stringify({
    source: "dual-review.manual-budget",
    status: "budget_exhausted",
    scope: "subject",
    retryAfterMs: 60_000,
    message: "停止主动复审",
    ...over,
  });

  // fresh PASS 不被 budget 输出撤销（但记账）
  const sidFresh = "t-budget-fresh-pass";
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidFresh, args: { filePath: "src/auth/fresh.ts" } }, { output: "" });
  const sFreshBudget = mod._export.bucketOf({ sessionID: sidFresh });
  sFreshBudget.dualReviewed = true;
  sFreshBudget.dualReviewedAtCodeEditV = sFreshBudget.codeEditV;
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidFresh, args: { subject: "budget" } }, { output: budgetOut() });
  t("预算耗尽 fresh PASS 不撤销：dualReviewed/版本保持、无 budget pending、预算未激活",
    sFreshBudget.dualReviewed === true && sFreshBudget.dualReviewedAtCodeEditV === sFreshBudget.codeEditV &&
    !sFreshBudget.reviewPending && sFreshBudget.reviewBudgetUntil === 0 &&
    reviewBudgetActiveFn(sFreshBudget) === false);
  t("预算耗尽入降级账本（记账但不当 pass）",
    (sFreshBudget.degradations ?? []).some((d) => String(d).includes("预算耗尽")));

  // 非 fresh PASS：写终态 + budget pending
  const sidTerm = "t-budget-terminal";
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidTerm, args: { filePath: "src/auth/terminal.ts" } }, { output: "" });
  const sTerm0 = mod._export.bucketOf({ sessionID: sidTerm });
  sTerm0.reviewInFlight = { stale: true };
  sTerm0.reviewCache = { key: "old", verdict: "old" };
  const genBeforeTerm = sTerm0.reviewGen ?? 0;
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidTerm, args: { subject: "budget" } }, { output: budgetOut() });
  const sTerm = mod._export.bucketOf({ sessionID: sidTerm });
  const nowTerm = Date.now();
  t("非 fresh PASS 收到 budget_exhausted：绑定版本写 reviewBudgetUntil + review-budget pending",
    sTerm.reviewBudgetCodeEditV === sTerm.codeEditV && sTerm.reviewBudgetUntil > nowTerm &&
    sTerm.reviewBudgetUntil <= nowTerm + 60_000 + 1000 &&
    sTerm.reviewPending?.kind === "review-budget" && sTerm.reviewPending?.codeEditV === sTerm.codeEditV &&
    /停止模型复审/.test(sTerm.reviewPending?.fixSection ?? "") &&
    /review-accepted/.test(sTerm.reviewPending?.fixSection ?? ""));
  t("预算终态取代在途自动审查：失效在途指针/缓存并递增世代",
    sTerm.reviewInFlight === null && sTerm.reviewCache === null && (sTerm.reviewGen ?? 0) === genBeforeTerm + 1);
  t("非 fresh budget 终态：reviewBudgetActive/reviewPendingBlocks=true、reviewEntryDue=false、不置 dualReviewed",
    reviewBudgetActiveFn(sTerm) === true && reviewPendingBlocks(sTerm) === true &&
    reviewEntryDue(sTerm) === false && sTerm.dualReviewed !== true);

  // global-window 终态复用同一路径：记账 scope、阻断，retryAfterMs=1 钳到 1000ms 下限。
  const sidGlobal = "t-budget-global-window";
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidGlobal, args: { filePath: "src/auth/global-window.ts" } }, { output: "" });
  const beforeGlobal = Date.now();
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidGlobal, args: { subject: "budget" } },
    { output: budgetOut({ scope: "global-window", retryAfterMs: 1 }) });
  const afterGlobal = Date.now();
  const sGlobal = mod._export.bucketOf({ sessionID: sidGlobal });
  t("global-window budget 终态：review-budget pending/阻断生效、记账 scope=global-window、retryAfterMs=1 钳到 1000ms 下限",
    reviewBudgetActiveFn(sGlobal) === true && reviewPendingBlocks(sGlobal) === true &&
    sGlobal.reviewPending?.kind === "review-budget" && sGlobal.dualReviewed !== true &&
    sGlobal.reviewBudgetUntil >= beforeGlobal + 1000 && sGlobal.reviewBudgetUntil <= afterGlobal + 1000 &&
    (sGlobal.degradations ?? []).some((d) => String(d).includes("scope=global-window")));

  // retryAfterMs 钳位：超大 → 30min；1ms → 1000ms 下限；非正/非法/缺省 → 30min
  const sidClampBig = "t-budget-clamp-big";
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidClampBig, args: { filePath: "src/auth/clamp-big.ts" } }, { output: "" });
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidClampBig, args: { subject: "budget" } }, { output: budgetOut({ retryAfterMs: 24 * 60 * 60 * 1000 }) });
  const sClampBig = mod._export.bucketOf({ sessionID: sidClampBig });
  t("retryAfterMs 超大钳到 30min 上限",
    sClampBig.reviewBudgetUntil <= Date.now() + 30 * 60_000 + 1000 && sClampBig.reviewBudgetUntil > Date.now() + 29 * 60_000);
  const sidClampBad = "t-budget-clamp-bad";
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidClampBad, args: { filePath: "src/auth/clamp-bad.ts" } }, { output: "" });
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidClampBad, args: { subject: "budget" } }, { output: budgetOut({ retryAfterMs: "bad" }) });
  const sClampBad = mod._export.bucketOf({ sessionID: sidClampBad });
  t("retryAfterMs 缺省/非法 → 最多 30min 兜底",
    sClampBad.reviewBudgetUntil <= Date.now() + 30 * 60_000 + 1000 && sClampBad.reviewBudgetUntil > Date.now() + 29 * 60_000);
  // 非正/缺省 retryAfterMs 一律走 30min 兜底（0、负数、字段缺失）。
  let clampFallbackOk = true;
  for (const [label, retry] of [["zero", 0], ["neg", -5], ["missing", undefined]]) {
    const sid = `t-budget-clamp-fallback-${label}`;
    await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sid, args: { filePath: `src/auth/clamp-${label}.ts` } }, { output: "" });
    const before = Date.now();
    await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sid, args: { subject: "budget" } }, { output: budgetOut({ retryAfterMs: retry }) });
    const after = Date.now();
    const s = mod._export.bucketOf({ sessionID: sid });
    if (!(s.reviewBudgetUntil >= before + 30 * 60_000 && s.reviewBudgetUntil <= after + 30 * 60_000)) clampFallbackOk = false;
  }
  t("retryAfterMs 非正/缺省 → 30min 兜底（0/-5/缺失字段）", clampFallbackOk);

  // 已有其它 pending 保留，预算终态独立置位；before 保持原 pending 文案
  const sidKeep = "t-budget-keep-pending";
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidKeep, args: { filePath: "src/auth/keep-pending.ts" } }, { output: "" });
  const sKeep = mod._export.bucketOf({ sessionID: sidKeep });
  sKeep.reviewPending = { kind: "unreviewed", editVersion: 0, codeEditV: 0, verdictLine: "旧未审", fixSection: "旧的未审处置" };
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidKeep, args: { subject: "budget" } }, { output: budgetOut() });
  t("已有其它 reviewPending 保留原语义（不被 budget pending 覆盖），预算终态独立置位",
    sKeep.reviewPending.kind === "unreviewed" && sKeep.reviewPending.fixSection === "旧的未审处置" &&
    reviewBudgetActiveFn(sKeep) === true && reviewEntryDue(sKeep) === false);
  let keepErr = "";
  try {
    await hooksB["tool.execute.before"]({ tool: "todowrite", sessionID: sidKeep, args: { todos: [{ content: "done", status: "completed" }] } }, {});
  } catch (e) { keepErr = String(e?.message ?? e); }
  t("before 预算与其它 pending 并存：保留原 pending 阻断语义（非预算终态文案）",
    keepErr.includes("层 3 闭环") && !keepErr.includes("审查预算终态"));

  // 到期恢复
  const sidExpire = "t-budget-expire";
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidExpire, args: { filePath: "src/auth/expire.ts" } }, { output: "" });
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidExpire, args: { subject: "budget" } }, { output: budgetOut() });
  const sExpire = mod._export.bucketOf({ sessionID: sidExpire });
  const expireWasActive = reviewBudgetActiveFn(sExpire);
  sExpire.reviewBudgetUntil = Date.now() - 1;
  t("预算窗口到期：终态失效，reviewEntryDue/reviewPendingBlocks 按原规则恢复",
    expireWasActive === true && reviewBudgetActiveFn(sExpire) === false &&
    reviewPendingBlocks(sExpire) === false && reviewEntryDue(sExpire) === true);

  // 新代码编辑恢复
  const sidNewEdit = "t-budget-new-edit";
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidNewEdit, args: { filePath: "src/auth/new-edit.ts" } }, { output: "" });
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidNewEdit, args: { subject: "budget" } }, { output: budgetOut() });
  const sNewEdit = mod._export.bucketOf({ sessionID: sidNewEdit });
  const prevV = sNewEdit.codeEditV;
  const activeBeforeEdit = reviewBudgetActiveFn(sNewEdit);
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidNewEdit, args: { filePath: "src/auth/new-edit2.ts" } }, { output: "" });
  t("新代码编辑后预算终态失效：reviewBudgetActive/reviewPendingBlocks=false、reviewEntryDue 恢复 true",
    activeBeforeEdit === true && sNewEdit.codeEditV === prevV + 1 &&
    reviewBudgetActiveFn(sNewEdit) === false && reviewPendingBlocks(sNewEdit) === false && reviewEntryDue(sNewEdit) === true);

  // before 复杂交付阻断 + 文案 + 当前版本 review-accepted 出口
  const sidBefore = "t-budget-before";
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidBefore, args: { filePath: "src/auth/before.ts" } }, { output: "" });
  await hooksB["tool.execute.after"]({ tool: "bash", sessionID: sidBefore, args: { command: "npm test" } }, { output: "", exitCode: 0 });
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidBefore, args: { subject: "budget" } }, { output: budgetOut() });
  const sBefore = mod._export.bucketOf({ sessionID: sidBefore });
  t("before 前置：预算终态 active", reviewBudgetActiveFn(sBefore) === true);
  const beforeInput = { tool: "todowrite", sessionID: sidBefore, args: { todos: [{ content: "完成复杂交付", status: "completed" }] } };
  let beforeErr = "";
  try { await hooksB["tool.execute.before"](beforeInput, {}); } catch (e) { beforeErr = String(e?.message ?? e); }
  t("before 复杂交付遇 active budget pending 且无当前版本 review-accepted → 阻断；文案给人工复核/review-accepted 且不误导自动重审",
    beforeErr.includes("[quality-gate]") && beforeErr.includes("预算") && beforeErr.includes("人工复核") &&
    beforeErr.includes("review-accepted") && !/将自动触发第/.test(beforeErr) && !/立即自动/.test(beforeErr));
  await hooksB["tool.execute.after"]({ tool: "bash", sessionID: sidBefore, args: { command: 'echo "review-accepted: 接受残余风险"' } }, { output: "", exitCode: 0 });
  let afterAcceptErr = "";
  try { await hooksB["tool.execute.before"](beforeInput, {}); } catch (e) { afterAcceptErr = String(e?.message ?? e); }
  t("before 预算阻断：当前代码版本 echo review-accepted 后放行（hasAcceptMarker 出口不变）",
    afterAcceptErr === "");

  // 手动有效 PASS 清预算终态
  const sidPassClear = "t-budget-pass-clear";
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidPassClear, args: { filePath: "src/auth/pass-clear.ts" } }, { output: "" });
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidPassClear, args: { subject: "budget" } }, { output: budgetOut() });
  const sPassClear = mod._export.bucketOf({ sessionID: sidPassClear });
  sPassClear.reviewRounds = 1;
  const budgetWasActive = reviewBudgetActiveFn(sPassClear);
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidPassClear, args: { subject: "pass" } },
    { output: "## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n通过\n\n## 必须修复项\n无" });
  t("手动有效 PASS 清 reviewBudgetUntil=0、预算终态解除、reviewRounds 复位",
    budgetWasActive === true && sPassClear.reviewBudgetUntil === 0 &&
    reviewBudgetActiveFn(sPassClear) === false && sPassClear.reviewPending === null &&
    sPassClear.reviewRounds === 0 && sPassClear.reviewBudgetCodeEditV === 0);

  // 预算终态后手动 FAIL：必须落具体 FAIL pending 并解除预算终态，不能只给「预算耗尽」提示
  const sidBudgetFail = "t-budget-manual-fail";
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidBudgetFail, args: { filePath: "src/auth/manual-fail.ts" } }, { output: "" });
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidBudgetFail, args: { subject: "budget" } }, { output: budgetOut() });
  const sBudgetFail0 = mod._export.bucketOf({ sessionID: sidBudgetFail });
  const wasBudgetActive = reviewBudgetActiveFn(sBudgetFail0);
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidBudgetFail, args: { subject: "manual fail" } },
    { output: "## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n不通过\n## 必须修复项\n- 修具体 X" });
  const sBudgetFail = mod._export.bucketOf({ sessionID: sidBudgetFail });
  t("预算终态后手动 FAIL：写入含具体必修项的普通 FAIL pending，清除预算终态",
    wasBudgetActive === true && sBudgetFail.reviewBudgetUntil === 0 &&
    reviewBudgetActiveFn(sBudgetFail) === false &&
    sBudgetFail.reviewPending?.kind !== "review-budget" &&
    String(sBudgetFail.reviewPending?.fixSection ?? "").includes("修具体 X") &&
    sBudgetFail.reviewPending?.codeEditV === sBudgetFail.codeEditV &&
    sBudgetFail.dualReviewed === false);
  let budgetFailErr = "";
  try {
    await hooksB["tool.execute.before"](
      { tool: "todowrite", sessionID: sidBudgetFail, args: { todos: [{ content: "完成复杂交付", status: "completed" }] } }, {});
  } catch (e) { budgetFailErr = String(e?.message ?? e); }
  t("手动 FAIL pending 阻断文案给出具体必修项，而非预算耗尽提示",
    budgetFailErr.includes("层 3 闭环") && budgetFailErr.includes("修具体 X") && !budgetFailErr.includes("审查预算终态"));
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidBudgetFail, args: { filePath: "src/auth/manual-fail2.ts" } }, { output: "" });
  t("手动 FAIL 后修复新代码版本：pending 与预算均失效，恢复自动重审资格",
    reviewPendingBlocks(sBudgetFail) === false && reviewBudgetActiveFn(sBudgetFail) === false &&
    reviewEntryDue(sBudgetFail) === true);

  // 手动 FAIL 但「必须修复项」为无/缺段：仍阻断当前版本，但占位不冒充真实残余
  const sidFailPlaceholder = "t-manual-fail-placeholder";
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidFailPlaceholder, args: { filePath: "src/auth/manual-fail-placeholder.ts" } }, { output: "" });
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidFailPlaceholder, args: { subject: "manual fail no fix" } },
    { output: "## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n不通过\n## 必须修复项\n无" });
  const sFailPlaceholder = mod._export.bucketOf({ sessionID: sidFailPlaceholder });
  t("手动 FAIL 缺具体必修项：pending 阻断当前版本但标占位，不计真实残余",
    reviewPendingBlocks(sFailPlaceholder) === true &&
    sFailPlaceholder.reviewPending?.fixIsPlaceholder === true &&
    hasRealFixPending(sFailPlaceholder) === false);

  // 已有真实 FAIL pending：新手动 FAIL 占位不得覆盖旧项；新具体清单与旧项合并
  const sidPreserve = "t-manual-fail-preserve";
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidPreserve, args: { filePath: "src/auth/preserve.ts" } }, { output: "" });
  const sPreserve = mod._export.bucketOf({ sessionID: sidPreserve });
  sPreserve.reviewPending = { editVersion: 0, codeEditV: sPreserve.codeEditV, verdictLine: "旧 FAIL", fixSection: "- 旧必修 A", fixSectionFull: "- 旧必修 A" };
  sPreserve.reviewRounds = 1;
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidPreserve, args: { subject: "manual fail no fix" } },
    { output: "## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n不通过\n## 必须修复项\n无" });
  t("手动 FAIL 占位保留既有真实 pending，不把旧必修项清零或标占位",
    sPreserve.reviewPending?.fixIsPlaceholder !== true &&
    String(sPreserve.reviewPending?.fixSectionFull ?? "").includes("旧必修 A") &&
    hasRealFixPending(sPreserve) === true);

  // 同一代码版本：手动 FAIL 真实项后紧跟手动 PASS，不得清掉未修的真实 FAIL
  const sidPassPreserve = "t-manual-pass-preserve-real-fail";
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidPassPreserve, args: { filePath: "src/auth/pass-preserve.ts" } }, { output: "" });
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidPassPreserve, args: { subject: "manual fail real" } },
    { output: "## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n不通过\n## 必须修复项\n- 修具体 X" });
  const sPassPreserve = mod._export.bucketOf({ sessionID: sidPassPreserve });
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidPassPreserve, args: { subject: "manual pass same version" } },
    { output: "## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n通过\n## 必须修复项\n无" });
  t("同代码版本手动 FAIL 真实项后手动 PASS：保留 pending 阻断，不静默清掉未修残余",
    sPassPreserve.reviewPending !== null && reviewPendingBlocks(sPassPreserve) === true &&
    hasRealFixPending(sPassPreserve) === true &&
    String(sPassPreserve.reviewPending?.fixSectionFull ?? "").includes("修具体 X"));
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidPassPreserve, args: { filePath: "src/auth/pass-preserve-fixed.ts" } }, { output: "" });
  t("保留 pending 后修改代码：pending 失效并恢复自动重审资格",
    reviewPendingBlocks(sPassPreserve) === false && reviewEntryDue(sPassPreserve) === true);

  // 手动 FAIL 真实项（reviewRounds 清零）后自动审查不可判：仍须沉淀前轮真实残余
  const sidManualInc = "t-manual-fail-then-inconclusive";
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidManualInc, args: { filePath: "src/auth/manual-inc.ts" } }, { output: "" });
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidManualInc, args: { subject: "manual fail then inconclusive" } },
    { output: "## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n不通过\n## 必须修复项\n- 修具体 X" });
  const sManualInc = mod._export.bucketOf({ sessionID: sidManualInc });
  await mod._export.settleReviewOutcome(sManualInc, "## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n聚合输出无裁决段", "key-manual-inc", null, sManualInc.codeEditV);
  t("手动 FAIL 真实项（reviewRounds=0）后自动审查不可判：前轮真实残余不静默丢失",
    sManualInc.degradations.some((d) => String(d).includes("前轮残余未确认修复") && String(d).includes("修具体 X")));

  const sidMerge = "t-manual-fail-merge";
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidMerge, args: { filePath: "src/auth/merge.ts" } }, { output: "" });
  const sMerge = mod._export.bucketOf({ sessionID: sidMerge });
  sMerge.reviewPending = { editVersion: 0, codeEditV: sMerge.codeEditV, verdictLine: "旧 FAIL", fixSection: "- 旧必修 A", fixSectionFull: "- 旧必修 A" };
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidMerge, args: { subject: "manual fail new fix" } },
    { output: "## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n不通过\n## 必须修复项\n- 新必修 B" });
  const mergedFix = String(sMerge.reviewPending?.fixSectionFull ?? "");
  t("手动 FAIL 新具体清单与既有真实 pending 合并，旧项不丢失",
    mergedFix.includes("旧必修 A") && mergedFix.includes("新必修 B") && hasRealFixPending(sMerge) === true);

  const sidNegCtx = "t-manual-fail-negation";
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidNegCtx, args: { filePath: "src/auth/negation.ts" } }, { output: "" });
  const sNegCtx = mod._export.bucketOf({ sessionID: sidNegCtx });
  sNegCtx.reviewPending = { editVersion: 0, codeEditV: sNegCtx.codeEditV, verdictLine: "旧 FAIL", fixSection: "补充权限校验", fixSectionFull: "补充权限校验" };
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidNegCtx, args: { subject: "manual fail negation context" } },
    { output: "## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n不通过\n## 必须修复项\n- 不要补充权限校验，改为记录告警" });
  const negFix = String(sNegCtx.reviewPending?.fixSectionFull ?? "");
  t("手动 FAIL 否定语境子串包含旧项时仍保留旧项与新项（不按子串去重）",
    negFix.includes("补充权限校验") && negFix.includes("不要补充权限校验") && negFix.includes("改为记录告警"));

  // 无损合并：跨行语境重复行、内部空白、大小写标识符、小数编号均不得被规范化误并
  const sidLossless = "t-manual-fail-lossless-merge";
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidLossless, args: { filePath: "src/auth/lossless.ts" } }, { output: "" });
  const sLossless = mod._export.bucketOf({ sessionID: sidLossless });
  const losslessOld = "禁止：\n删除日志\n必须：\n删除日志";
  sLossless.reviewPending = { editVersion: 0, codeEditV: sLossless.codeEditV, verdictLine: "旧 FAIL", fixSection: losslessOld, fixSectionFull: losslessOld };
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidLossless, args: { subject: "manual fail lossless cross-line" } },
    { output: "## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n不通过\n## 必须修复项\n- 记录告警" });
  const losslessFix = String(sLossless.reviewPending?.fixSectionFull ?? "");
  t("手动 FAIL 无损合并：跨行语境同名行不丢（删除日志保留两次，禁止/必须/记录告警齐全）",
    (losslessFix.match(/删除日志/g) ?? []).length === 2 &&
    losslessFix.includes("禁止：") && losslessFix.includes("必须：") && losslessFix.includes("记录告警"));

  const sidLossless2 = "t-manual-fail-lossless-literals";
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidLossless2, args: { filePath: "src/auth/lossless2.ts" } }, { output: "" });
  const sLossless2 = mod._export.bucketOf({ sessionID: sidLossless2 });
  const literalOld = '保留 "A B"\n修复 `Parse` 空指针\n3.5 秒超时需调大';
  sLossless2.reviewPending = { editVersion: 0, codeEditV: sLossless2.codeEditV, verdictLine: "旧 FAIL", fixSection: literalOld, fixSectionFull: literalOld };
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidLossless2, args: { subject: "manual fail lossless literals" } },
    { output: '## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n不通过\n## 必须修复项\n保留 "A  B"\n修复 `parse` 空指针\n5 秒超时需调大' });
  const literalFix = String(sLossless2.reviewPending?.fixSectionFull ?? "");
  t("手动 FAIL 无损合并：内部空白/大小写标识符/3.5 秒数字前缀碰撞均完整保留",
    literalFix.includes('保留 "A B"') && literalFix.includes('保留 "A  B"') &&
    literalFix.includes("修复 `Parse` 空指针") && literalFix.includes("修复 `parse` 空指针") &&
    literalFix.includes("3.5 秒超时需调大") && literalFix.includes("5 秒超时需调大"));

  const sidNoFixVariants = "t-manual-fail-no-fix-variants";
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidNoFixVariants, args: { filePath: "src/auth/no-fix-variants.ts" } }, { output: "" });
  const sNoFixVariants = mod._export.bucketOf({ sessionID: sidNoFixVariants });
  let allNoFixPlaceholder = true;
  for (const label of ["无需修复", "无须修复", "不用修复", "不需要修复", "无需修复项", "暂不需要修复", "暂无需要修改的项", "未发现必须修复项", "无待修复项"]) {
    sNoFixVariants.reviewPending = null;
    await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidNoFixVariants, args: { subject: `manual fail ${label}` } },
      { output: `## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n不通过\n## 必须修复项\n${label}` });
    if (sNoFixVariants.reviewPending?.fixIsPlaceholder !== true) allNoFixPlaceholder = false;
  }
  t("手动 FAIL 否定占位变体（无需/无须/不用/不需要修复）均按占位处理", allNoFixPlaceholder === true);

  const sidDedupe = "t-manual-fail-dedupe";
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidDedupe, args: { filePath: "src/auth/dedupe.ts" } }, { output: "" });
  const sDedupe = mod._export.bucketOf({ sessionID: sidDedupe });
  sDedupe.reviewPending = { editVersion: 0, codeEditV: sDedupe.codeEditV, verdictLine: "旧 FAIL", fixSection: "- 修复 A", fixSectionFull: "- 修复 A" };
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidDedupe, args: { subject: "manual fail dedupe exact entry" } },
    { output: "## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n不通过\n## 必须修复项\n- 修复 A" });
  const dedupeLines = String(sDedupe.reviewPending?.fixSectionFull ?? "").split("\n").filter((x) => x.trim() === "- 修复 A");
  t("手动 FAIL 完全相同条目按规范化条目去重，不重复注入", dedupeLines.length === 1);

  const sidLongFix = "t-manual-fail-long-fix";
  await hooksB["tool.execute.after"]({ tool: "edit", sessionID: sidLongFix, args: { filePath: "src/auth/long-fix.ts" } }, { output: "" });
  const longFixText = `- ${"长".repeat(800)}尾部Z`;
  await hooksB["tool.execute.after"]({ tool: "dual_review", sessionID: sidLongFix, args: { subject: "manual fail long" } },
    { output: `## 双向审查裁决（a 正向 × b 反向 → c 裁决）\n## 裁决\n不通过\n## 必须修复项\n${longFixText}` });
  const sLongFix = mod._export.bucketOf({ sessionID: sidLongFix });
  t("手动 FAIL 长清单：摘要 ≤600、full 完整保留（含尾部 Z），不静默丢项",
    sLongFix.reviewPending?.fixSection?.length <= 600 &&
    String(sLongFix.reviewPending?.fixSectionFull ?? "").includes("尾部Z") &&
    hasRealFixPending(sLongFix) === true);
}

// ── 回合出口门禁（2026-10-03 收口审计专项）：纯函数矩阵 + 假 client 集成 ──
{
  t("todosIncomplete：空/全完成/全cancel → null",
    todosIncomplete([]) === null && todosIncomplete([{ status: "completed" }, { status: "cancelled" }]) === null && todosIncomplete(null) === null);
  t("todosIncomplete：单 pending → null（纯问答噪音防护）", todosIncomplete([{ status: "pending", content: "答" }]) === null);
  t("todosIncomplete：单 in_progress → 纳入（干到一半最典型）", (todosIncomplete([{ status: "in_progress", content: "改" }]) ?? []).length === 1);
  t("todosIncomplete：≥2 混未完成 → 未落定项数组", (todosIncomplete([{ status: "completed", content: "a" }, { status: "pending", content: "b" }]) ?? []).length === 1);
  t("asksUser：行尾问号命中", asksUser("需要我先 commit 吗？") === true);
  t("asksUser：请示短语命中", asksUser("请选 A 或 B。") === true);
  t("asksUser：报告收尾不命中（中段问号不误豁免）", asksUser("是否达标见上。\n全部验证通过，交付完成。") === false);
  t("asksUser：代码块尾巴剥离后行尾问号仍命中", asksUser("跑 `npm test` 吗？\n```") === true);
  t("asksUser：等待用户显式停点命中（INSTRUCTIONS 规定标记，可无问号）", asksUser("等待用户：是否保留双币种文档。") === true);
  t("asksUser：英文请示命中", asksUser("I'll wait for your decision. Let me know.") === true);
  t("errorSettleDue：busy/retry 放弃复检，idle/未知放行", errorSettleDue("busy") === false && errorSettleDue("retry") === false && errorSettleDue("idle") === true && errorSettleDue("") === true);
  t("fingerprint：状态变 → 指纹变", exitNudgeFingerprint([{ status: "pending", content: "a" }]) !== exitNudgeFingerprint([{ status: "in_progress", content: "a" }]));
  const base = { now: 10 ** 12, hasWork: true, isChild: false, aborted: false, errored: false, askingUser: false, undone: [{ status: "pending", content: "a" }], fingerprint: "fp-new" };
  const mkS = (o) => ({ exitNudges: 0, exitNudgeAt: 0, exitNudgeFp: "", ...o });
  const sReset = mkS({ exitNudges: 2, exitNudgeFp: "fp-old" });
  t("verdict：快照变更 → 计数先重置再放行（cap 不再拦死长会话）", exitGateVerdict(sReset, base).act === true && sReset.exitNudges === 0 && sReset.exitNudgeFp === "fp-new");
  t("verdict：快照变更 → capped 标记同步复位（修复 A：第二份清单可再升级人工）", (() => {
    const y = mkS({ exitNudges: 2, exitNudgeFp: "fp-old", exitGateCapped: true });
    return exitGateVerdict(y, base).act === true && y.exitGateCapped === false;
  })());
  t("verdict：agentSingle 不再豁免（单模型同样走出口门禁）",
    exitGateVerdict(mkS({}), { ...base, agentSingle: true }).act === true);
  t("verdict：undone=null → all-settled", exitGateVerdict(mkS({}), { ...base, undone: null }).reason === "all-settled");
  t("verdict：同快照 cap=2 → nudge-cap", exitGateVerdict(mkS({ exitNudges: 2, exitNudgeFp: base.fingerprint }), base).reason === "nudge-cap");
  t("verdict：15s 内 → cooldown", exitGateVerdict(mkS({ exitNudgeAt: 10 ** 12 - 1, exitNudgeFp: base.fingerprint }), base).reason === "cooldown");
  t("verdict：无工作痕迹 → no-work", exitGateVerdict(mkS({ exitNudgeFp: base.fingerprint }), { ...base, hasWork: false }).reason === "no-work");
  t("verdict：子代理 → child-session", exitGateVerdict(mkS({ exitNudgeFp: base.fingerprint }), { ...base, isChild: true }).reason === "child-session");
  t("verdict：中止 → user-aborted", exitGateVerdict(mkS({ exitNudgeFp: base.fingerprint }), { ...base, aborted: true }).reason === "user-aborted");
  t("verdict：请示 → awaiting-user", exitGateVerdict(mkS({ exitNudgeFp: base.fingerprint }), { ...base, askingUser: true }).reason === "awaiting-user");
  t("verdict：APIError → auto-resume-error", exitGateVerdict(mkS({ exitNudgeFp: base.fingerprint }), { ...base, errored: true }).reason === "auto-resume-error");
  t("verdict：常规提前收口 → todos-pending", exitGateVerdict(mkS({ exitNudgeFp: base.fingerprint }), base).reason === "todos-pending");
  t("nudgeText：常规变体含计数/条目/等待用户收口", (() => {
    const x = exitNudgeText([{ status: "pending", content: "验证" }], 1, "todos-pending", 3);
    return /#1\/2/.test(x) && x.includes("验证") && x.includes("等待用户") && !x.includes("API 错误");
  })());
  t("nudgeText：error 变体走 auto-resume 文案", exitNudgeText([{ status: "pending", content: "x" }], 2, "auto-resume-error", 2).includes("API 错误"));
  t("verdict v2：自身落定+子聚合项 → child-unsettled", (() => {
    const y = mkS({ exitNudgeFp: "fp-k" });
    const r = exitGateVerdict(y, { ...base, undone: null, fingerprint: "fp-k", children: [{ id: "ses_k", items: ["pending:x"] }] });
    return r.act === true && r.reason === "child-unsettled";
  })());
  t("verdict v2：undone 与 children 均空 → all-settled", exitGateVerdict(mkS({}), { ...base, undone: null, children: [] }).reason === "all-settled");
  t("fingerprint v2：子聚合项内容变 → 指纹变（新子终局重新计额度）",
    exitNudgeFingerprint([], [{ id: "a", items: ["p:1"] }]) !== exitNudgeFingerprint([], [{ id: "a", items: ["p:2"] }]));
  t("nudgeText v2：child-unsettled 变体含子会话与续派指引", (() => {
    const x = exitNudgeText(null, 1, "child-unsettled", 0, [{ id: "ses_kid", items: ["in_progress:接线"], at: 1 }]);
    return x.includes("ses_kid") && x.includes("报告=完成") && x.includes("同会话续跑") && !x.includes("API 错误");
  })());
  t("nudgeText v2：自身+子聚合混合场景两段都在", (() => {
    const x = exitNudgeText([{ status: "pending", content: "验证" }], 1, "todos-pending", 3, [{ id: "ses_k", items: ["pending:x"], at: 1 }]);
    return x.includes("验证") && x.includes("ses_k");
  })());
  t("nudgeText v2：>5 子会话时含补报提示", exitNudgeText(null, 1, "child-unsettled", 0,
    Array.from({ length: 7 }, (_, i) => ({ id: "k" + i, items: ["x"], at: 1 }))).includes("另有 2 个子会话未列出"));
  // ── 层0 需求覆盖（2026-10-13 专项）：extractUserAsks 纯函数 + verdict v3 + nudgeText v3 ──
  t("extractUserAsks：结构化过滤（reminder 剥段/注入 messageID），不误杀 <div>/[P1] 输入", (() => {
    const list = [
      { info: { role: "assistant" }, parts: [{ type: "text", text: "答复" }] },
      { info: { role: "user", id: "msg_quality_gate_exit_x_1" }, parts: [{ type: "text", text: "续跑指令" }] },
      { info: { role: "user", id: "msg_maintenance_heartbeat_x_1" }, parts: [{ type: "text", text: "[maintenance-heartbeat] 维护告警" }] },
      { info: { role: "user", id: "msg_other_prefix" }, parts: [{ type: "text", text: "[maintenance-heartbeat] 契约漂移兜底" }] },
      { info: { role: "user" }, parts: [{ type: "text", text: "先看 <system-reminder>x</system-reminder> 然后改 A" }] },
      { info: { role: "user" }, parts: [{ type: "text", text: "<system-reminder>整条注入</system-reminder>" }] },
      { info: { role: "user" }, parts: [{ type: "text", text: "<div>登录页有问题</div>" }] },
      { info: { role: "user" }, parts: [{ type: "text", text: "[P1] 再加导出" }] },
      { info: { role: "user" }, parts: [{ type: "text", text: "[P1] 再加导出" }] },
      { info: { role: "user", id: "msg_other" }, parts: [{ type: "text", text: "正常需求" }] },
    ];
    const r = extractUserAsks(list);
    // 空白归一化比较：reminder 剥段后的空格折叠不做字面量锚定（CJK 空格歧义）
    const n = (x) => String(x).replace(/\s+/g, "");
    return r.length === 4 && n(r[0]) === "先看然后改A" && r[1] === "<div>登录页有问题</div>"
      && r[2] === "[P1] 再加导出" && r[3] === "正常需求";
  })());
  t("extractUserAsks：跨段重复全局去重（占额只一次）", (() => {
    const list = ["a", "b", "a", "c"].map((x) => ({ info: { role: "user" }, parts: [{ type: "text", text: x }] }));
    const r = extractUserAsks(list);
    return r.length === 3 && r.join("") === "abc";
  })());
  t("extractUserAsks：展示截断前按完整原话去重（不同修订尾部不可合并）", (() => {
    const list = ["AAA", "BBB"].map((tail) => ({
      info: { role: "user" }, parts: [{ type: "text", text: "Q".repeat(250) + tail }],
    }));
    const r = extractUserAsks(list);
    return r.length === 2 && r.every((x) => x.length === 241 && x.endsWith("…"));
  })());
  t("extractUserAsks：{data:[...]} 包裹形态 + 12 条窗口（首 4+尾 8 保最新追加）+ 240 字截断", (() => {
    const many = Array.from({ length: 20 }, (_, i) => ({ info: { role: "user" }, parts: [{ type: "text", text: `需求${i}` }] }));
    const r = extractUserAsks({ data: many });
    // 窗口语义（层0 查漏补缺）：最早 4 条（任务起源）+ 最新 8 条（追加需求不丢）
    if (r.length !== 12 || r[0] !== "需求0" || r[3] !== "需求3" || r[4] !== "需求12" || r[11] !== "需求19") return false;
    const long = extractUserAsks([{ info: { role: "user" }, parts: [{ type: "text", text: "长".repeat(300) }] }]);
    return long[0].length === 241 && long[0].endsWith("…");
  })());
  t("F1：合成 user part 结构化过滤（background/compaction_continue/wakeup + 窄前缀），真用户 synthetic 保留", (() => {
    const list = [
      { info: { role: "user" }, parts: [{ type: "text", text: "<task id=\"t1\">子代理完成</task>", metadata: { background: true } }] },
      { info: { role: "user" }, parts: [{ type: "text", text: "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.", metadata: { compaction_continue: true } }] },
      { info: { role: "user" }, parts: [{ type: "text", text: "[scheduled wakeup] 看部署", metadata: { background: true, wakeup: true, wakeupID: "w1" } }] },
      { info: { role: "user" }, parts: [{ type: "text", text: "<task id=\"t2\">无 metadata 契约兜底</task>" }] },
      { info: { role: "user" }, parts: [{ type: "text", text: "[scheduled wakeup] 无 metadata 兜底" }] },
      { info: { role: "user" }, parts: [{ type: "text", text: "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed." }] },
      { info: { role: "user" }, parts: [{ type: "text", text: "继续改 A", synthetic: true }] },
      { info: { role: "user" }, parts: [{ type: "text", text: "真实请求", metadata: {} }] },
      { info: { role: "user" }, parts: [{ type: "text", text: "混合消息真部分", metadata: {} }, { type: "text", text: "<task id=\"t3\">子代理</task>", metadata: { background: true } }] },
    ];
    const r = extractUserAsks(list);
    return r.length === 3 && r[0] === "继续改 A" && r[1] === "真实请求" && r[2] === "混合消息真部分";
  })());
  t("verdict v3：无清单+有工作痕迹 → no-checklist；烧过 noListNudged → all-settled", (() => {
    const a = exitGateVerdict(mkS({}), { ...base, undone: null, children: [], noList: true });
    const b = exitGateVerdict(mkS({ noListNudged: true }), { ...base, undone: null, children: [], noList: true });
    return a.act === true && a.reason === "no-checklist" && b.reason === "all-settled";
  })());
  t("verdict v3：有清单会话不触发兜底（noList 仅限从未立清单）",
    exitGateVerdict(mkS({ exitNudgeFp: base.fingerprint }), { ...base, noList: true }).reason === "todos-pending");
  t("verdict v3：无清单兜底不占常规 cap 额度（烧满 2 次后仍可注入）", (() => {
    const y = mkS({ exitNudges: 2, exitNudgeFp: "fp-x", exitNudgeAt: 0 });
    const r = exitGateVerdict(y, { ...base, undone: null, children: [], fingerprint: "fp-x", noList: true });
    return r.act === true && r.reason === "no-checklist";
  })());
  t("verdict v3：无清单兜底照常让位中止/请示豁免", (() => {
    const x1 = exitGateVerdict(mkS({}), { ...base, undone: null, children: [], noList: true, aborted: true }).reason === "user-aborted";
    const x2 = exitGateVerdict(mkS({}), { ...base, undone: null, children: [], noList: true, askingUser: true }).reason === "awaiting-user";
    return x1 && x2;
  })());
  t("nudgeText v3：no-checklist 分支含原话与补立清单指引", (() => {
    const x = exitNudgeText(null, 1, "no-checklist", 0, [], Date.now(), ["修 A", "加 B"]);
    return x.includes("层0兜底") && x.includes("修 A") && x.includes("验收清单") && x.includes("仅一次");
  })());
  t("verdict v4：无清单/全 cancelled 的验证缺口按 codeEditV 独立提醒，不占共享 cap", (() => {
    const input = { ...base, undone: null, children: [], noList: false, verificationNeeded: true };
    const first = exitGateVerdict(mkS({ codeEditV: 3, exitNudges: 2 }), input);
    const same = exitGateVerdict(mkS({ codeEditV: 3, verifyNudgeV: 3, exitNudges: 2 }), input);
    const next = exitGateVerdict(mkS({ codeEditV: 4, verifyNudgeV: 3, exitNudges: 2 }), input);
    return first.act === true && first.reason === "verification-missing"
      && same.act === false && same.reason === "all-settled"
      && next.act === true && next.reason === "verification-missing";
  })());
  t("verdict v4：验证提醒保留无工作/中止/请示豁免", (() => {
    const input = { ...base, undone: null, children: [], verificationNeeded: true };
    return exitGateVerdict(mkS({ codeEditV: 1 }), { ...input, hasWork: false }).reason === "no-work"
      && exitGateVerdict(mkS({ codeEditV: 1 }), { ...input, aborted: true }).reason === "user-aborted"
      && exitGateVerdict(mkS({ codeEditV: 1 }), { ...input, askingUser: true }).reason === "awaiting-user";
  })());
  t("nudgeText v4：明确 cancelled/无清单不豁免、真实 exit 0 与当前版本 skip 逃生", (() => {
    const x = exitNudgeText(null, 1, "verification-missing", 0);
    return x.includes("cancelled") && x.includes("exit 0") && x.includes("verify-skipped") && x.includes("每个代码版本仅一次");
  })());
  t("nudgeText v3：todos-pending 附原话对照段（P1b），无原话时不增段", (() => {
    const x = exitNudgeText([{ status: "pending", content: "验证" }], 1, "todos-pending", 3, [], Date.now(), ["原始请求甲"]);
    const y = exitNudgeText([{ status: "pending", content: "验证" }], 1, "todos-pending", 3);
    return x.includes("原始请求甲") && x.includes("层0 需求覆盖") && !y.includes("层0 需求覆盖");
  })());
  t("v2 修复：容量满优先淘汰已上报项腾位", (() => {
    const p = mod._export.bucketOf({ sessionID: "t-v2-cap" });
    p.childUnsettled.clear();
    for (let i = 0; i < 10; i++) p.childUnsettled.set("c" + i, { items: ["x"], at: 1, reported: i === 0 });
    const ok = registerChildUnsettled("c-new", "t-v2-cap", [{ status: "pending", content: "任务" }]);
    return ok === true && p.childUnsettled.has("c-new") && !p.childUnsettled.has("c0") && p.childUnsettled.size === 10;
  })());
  t("v2 修复：容量满且全未上报 → 拒登记并入降级账本", (() => {
    const p = mod._export.bucketOf({ sessionID: "t-v2-cap2" });
    p.childUnsettled.clear();
    for (let i = 0; i < 10; i++) p.childUnsettled.set("d" + i, { items: ["x"], at: 1, reported: false });
    const ok = registerChildUnsettled("d-new", "t-v2-cap2", [{ status: "pending", content: "任务" }]);
    return ok === false && !p.childUnsettled.has("d-new") && p.degradations.some((d) => d.includes("聚合上限"));
  })());
  t("v2 修复：items 截断可见 + 换行折叠", (() => {
    const p = mod._export.bucketOf({ sessionID: "t-v2-items" });
    p.childUnsettled.clear();
    const many = Array.from({ length: 7 }, (_, i) => ({ status: "pending", content: `任\n务${i}` }));
    registerChildUnsettled("e1", "t-v2-items", many);
    const e = p.childUnsettled.get("e1");
    return e.items.length === 6 && e.items[5].includes("+2 项未列出") && !e.items.some((i) => i.includes("\n"));
  })());
  t("v2 修复：childUnsettledText 含补报条数", childUnsettledText(Array.from({ length: 7 }, (_, i) => ({ id: "c" + i, items: ["x"] }))).includes("另有 2 条"));
  t("v2：childAgeLabel 四档时效 + 未来 at 归零", (() => {
    const M = 60000, H = 3600000, D = 86400000;
    return childAgeLabel(0, 30 * 1000) === "刚刚" && childAgeLabel(0, 5 * M) === "5 分钟前"
      && childAgeLabel(0, 3 * H) === "3 小时前" && childAgeLabel(0, 2 * D) === "2 天前"
      && childAgeLabel(1000, 100) === "刚刚";
  })());
  t("v2：removeChildUnsettled 撤销往返（父桶缺失/未知子安全）", (() => {
    if (!registerChildUnsettled("r1", "t-v2-rm", [{ status: "in_progress", content: "接线" }])) return false;
    const p = mod._export.bucketOf({ sessionID: "t-v2-rm" });
    if (p.childUnsettled.size !== 1 || pendingChildrenOf(p).length !== 1) return false;
    removeChildUnsettled("t-v2-rm", "r1");
    removeChildUnsettled("no-such-parent", "x");
    removeChildUnsettled("t-v2-rm", "ghost");
    return p.childUnsettled.size === 0 && pendingChildrenOf(p).length === 0;
  })());
  t("v2：聚合文本两通道均含终局时效", (() => {
    const kids = [{ id: "k1", items: ["pending:x"], at: 0 }];
    return childUnsettledText(kids, 2 * 3600000).includes("2 小时前") && exitNudgeText(null, 1, "child-unsettled", 0, kids, 370000).includes("6 分钟前");
  })());
}
{
  // 假 client 集成：messages/get/promptAsync 三方法即门禁全部依赖面（{path:{id}} 嵌套参数为插件侧生产形状）
  const injected = [];
  const msgs = new Map();
  const parents = new Map();
  const fakeClient = {
    session: {
      messages: async ({ path }) => ({ data: msgs.get(path.id) ?? [] }),
      get: async ({ path }) => ({ data: { parentID: parents.get(path.id) ?? null } }),
      promptAsync: async (H) => { injected.push(H); },
    },
  };
  const qgExit = mod.QualityGate ?? mod.default;
  const hooksX = await qgExit({ directory: ROOT, client: fakeClient });
  const idle = (id) => hooksX.event({ event: { type: "session.idle", properties: { sessionID: id } } });
  const plainAssistant = (text) => [{ info: { role: "user" }, parts: [] }, { info: { role: "assistant" }, parts: [{ type: "text", text }] }];

  const sidA = "t-exit-a";
  const sA = mod._export.bucketOf({ sessionID: sidA });
  sA.lastTodos = [
    { content: "模块甲实现", status: "completed" },
    { content: "模块乙接线", status: "in_progress" },
    { content: "交付验证", status: "pending" },
  ];
  sA.edited.add("src/b.ts");
  msgs.set(sidA, plainAssistant("先做到这里"));
  await idle(sidA);
  t("出口门禁：idle+未落定+有工作痕迹 → 注入 #1（含未完成项与来源标注）",
    injected.length === 1 && sA.exitNudges === 1 && /回合出口门禁 #1\/2/.test(injected[0].body.parts[0].text) && injected[0].body.parts[0].text.includes("模块乙接线"));
  await idle(sidA);
  t("出口门禁：15s 冷却拒注入", injected.length === 1);
  sA.exitNudgeAt = Date.now() - 20_000;
  await idle(sidA);
  t("出口门禁：冷却后同快照注入 #2", injected.length === 2 && sA.exitNudges === 2);
  await idle(sidA);
  t("出口门禁：同快照达上限不再注入并入降级账本", injected.length === 2 && sA.degradations.some((d) => d.includes("上限")));
  sA.lastTodos[1].status = "completed";
  sA.lastTodos[2].status = "in_progress";
  sA.exitNudgeAt = Date.now() - 20_000;
  await idle(sidA);
  t("出口门禁：清单变更（指纹变）→ 计数重置重新注入 #1/2", injected.length === 3 && /#1\/2/.test(injected[2].body.parts[0].text) && injected[2].body.parts[0].text.includes("交付验证"));
  sA.lastTodos = sA.lastTodos.map((x) => ({ ...x, status: "completed" }));
  sA.exitNudgeAt = Date.now() - 20_000;
  await idle(sidA);
  t("出口门禁：全落定不注入", injected.length === 3);
  await hooksX.event({ event: { type: "session.status", properties: { sessionID: sidA, status: { type: "busy" } } } });
  t("出口门禁：session.status 记录 lastStatus（error 延迟复检依据）", sA.lastStatus === "busy");

  const mkSkip = (id, messages, parent) => {
    const s = mod._export.bucketOf({ sessionID: id });
    s.lastTodos = [{ content: "甲", status: "completed" }, { content: "乙", status: "pending" }];
    s.edited.add("src/x.ts");
    msgs.set(id, messages);
    if (parent) parents.set(id, parent);
    return s;
  };
  const sidB = mkSkip("t-exit-abort", [{ info: { role: "assistant", error: { name: "MessageAbortedError", message: "aborted" } }, parts: [] }]);
  await idle(sidB ? "t-exit-abort" : "");
  t("出口门禁：用户中止豁免", injected.length === 3 && sidB.exitNudges === 0);
  const sidC = mkSkip("t-exit-question", plainAssistant("两条路线：A 保测试，B 快落地。请选 A 或 B。"));
  await idle("t-exit-question");
  t("出口门禁：请示收尾豁免（等待用户是合法停点）", injected.length === 3 && sidC.exitNudges === 0);
  const sidD = mkSkip("t-exit-child", plainAssistant("报告如上"), "ses_parent-x");
  await idle("t-exit-child");
  t("出口门禁：子代理豁免（防与父会话文件竞争）", injected.length === 3 && sidD.exitNudges === 0);
  const sidE = mkSkip("t-exit-nowork", plainAssistant("状态同步"));
  sidE.edited.clear();
  await idle("t-exit-nowork");
  t("出口门禁：无工作痕迹豁免（纯问答不炸）", injected.length === 3 && sidE.exitNudges === 0);
  mkSkip("t-exit-err", [{ info: { role: "assistant", error: { name: "APIError", message: "503 overloaded" } }, parts: [] }]);
  await idle("t-exit-err");
  t("出口门禁：APIError 终止 → auto-resume 注入（断流病自动续）", injected.length === 4 && injected[3].body.parts[0].text.includes("API 错误"));

  const sidG = mkSkip("t-exit-getthrow", plainAssistant("报告"));
  const origGet = fakeClient.session.get;
  fakeClient.session.get = async (H) => { if (H?.path?.id === "t-exit-getthrow") throw new Error("boom"); return origGet(H); };
  await idle("t-exit-getthrow");
  fakeClient.session.get = origGet;
  t("出口门禁：session.get 失败 → 保守按子代理豁免（宁漏提醒不误注入）", sidG.exitNudges === 0 && injected.length === 4);

  const sidH = mkSkip("t-exit-sendfail", plainAssistant("半截报告"));
  const origPrompt = fakeClient.session.promptAsync;
  fakeClient.session.promptAsync = async () => { throw new Error("network down"); };
  await idle("t-exit-sendfail");
  fakeClient.session.promptAsync = origPrompt;
  t("出口门禁：注入发送失败不抛错且不烧额度（成功才计数）", sidH.exitNudges === 0 && injected.length === 4);

  const sidI = mkSkip("t-exit-errtimer", plainAssistant("中断"));
  await hooksX.event({ event: { type: "session.error", properties: { sessionID: "t-exit-errtimer" } } });
  t("出口门禁：session.error 挂延迟复检定时器（busy/retry 时放弃）", !!sidI.exitCheckTimer);
  clearTimeout(sidI.exitCheckTimer); sidI.exitCheckTimer = null;

  // 查漏修复 A（2026-10-03 二轮）：capped 标记随快照复位——第二份清单烧 cap 仍能升级人工
  const sidK = mkSkip("t-exit-recap", plainAssistant("第一轮"));
  for (let i = 0; i < 2; i++) { sidK.exitNudgeAt = Date.now() - 20_000; await idle("t-exit-recap"); }
  await idle("t-exit-recap");
  const caps1 = sidK.degradations.filter((d) => d.includes("上限")).length;
  sidK.lastTodos = [{ content: "丙", status: "in_progress" }]; // 快照变更 → 计数与 capped 一并重置（detail 与前轮区分，防去重）
  for (let i = 0; i < 2; i++) { sidK.exitNudgeAt = Date.now() - 20_000; await idle("t-exit-recap"); }
  await idle("t-exit-recap");
  t("出口门禁（修复 A）：快照变更后二次烧 cap 仍入账升级人工",
    caps1 === 1 && sidK.degradations.filter((d) => d.includes("上限")).length === 2 &&
    sidK.exitNudges === 2 && injected.length === 8 && sidK.exitGateCapped === true);

  // 查漏修复 B：同窗并发事件去重——in-flight 期间第二路直接跳过（error 复检与 idle 可同窗）
  const sidJ = mkSkip("t-exit-race", plainAssistant("并发"));
  let release;
  const gateP = new Promise((r) => { release = r; });
  const origMsgs = fakeClient.session.messages;
  fakeClient.session.messages = async (H) => { const res = await origMsgs(H); await gateP; return res; };
  const p1 = idle("t-exit-race");
  const p2 = idle("t-exit-race");
  await new Promise((r) => setTimeout(r, 0));
  release();
  await Promise.all([p1, p2]);
  fakeClient.session.messages = origMsgs;
  t("出口门禁（修复 B）：并发第二路不注入且锁释放",
    injected.length === 9 && sidJ.exitNudges === 1 && sidJ.exitGateInFlight === false);
  await idle("t-exit-race");
  t("出口门禁（修复 B）：锁释放后后续事件判定照常（冷却豁免不回归）", injected.length === 9);

  // v2 子代理终局聚合：登记 → 父 todowrite 回注 → 子补完撤销 → 父出口聚合 → 中止不登记
  const sidKid1 = mkSkip("t-exit-kid1", plainAssistant("半截"), "ses-agg-parent");
  await idle("t-exit-kid1");
  const par = mod._export.bucketOf({ sessionID: "ses-agg-parent" });
  t("v2：子代理终局登记父桶（子本身不注入）",
    injected.length === 9 && par.childUnsettled.has("t-exit-kid1"));
  msgs.set("ses-agg-parent", plainAssistant("派发完成"));
  par.edited.add("src/p.ts");
  const outP = { output: "ok" };
  await hooksX["tool.execute.after"](
    { tool: "todowrite", sessionID: "ses-agg-parent", args: { todos: [{ content: "父任务", status: "completed" }] } },
    outP);
  t("v2：父 todowrite 回注聚合项并标 reported",
    /报告=完成/.test(outP.output) && [...par.childUnsettled.values()].every((e) => e.reported));
  par.exitNudgeAt = 0;
  await idle("ses-agg-parent");
  t("v2：已 reported 子项出口不重复注入", injected.length === 9);
  sidKid1.lastTodos = sidKid1.lastTodos.map((x) => ({ ...x, status: "completed" }));
  await idle("t-exit-kid1");
  t("v2：子代理补完终局 → 父侧登记撤销", !par.childUnsettled.has("t-exit-kid1") && sidKid1.childReg === "");
  mkSkip("t-exit-kid2", plainAssistant("半截"), "ses-agg-parent");
  await idle("t-exit-kid2");
  await idle("ses-agg-parent");
  t("v2：父 idle 出口聚合注入（child-unsettled 文本含子会话）",
    injected.length === 10 && injected[9].path.id === "ses-agg-parent" && /子会话 t-exit-kid2/.test(injected[9].body.parts[0].text));
  par.exitNudges = 2;
  par.exitNudgeFp = mod._export.exitNudgeFingerprint(par.lastTodos, mod._export.pendingChildrenOf(par));
  par.exitNudgeAt = 0;
  let aggFetchCnt = 0;
  const wrapMsgs2 = fakeClient.session.messages;
  const wrapGet2 = fakeClient.session.get;
  fakeClient.session.messages = async (H) => { aggFetchCnt++; return wrapMsgs2(H); };
  fakeClient.session.get = async (H) => { aggFetchCnt++; return wrapGet2(H); };
  await idle("ses-agg-parent");
  fakeClient.session.messages = wrapMsgs2;
  fakeClient.session.get = wrapGet2;
  t("v2 优化：已知父会话本地定案（cap）→ 零 HTTP 取数", aggFetchCnt === 0 && injected.length === 10);
  par.exitNudges = 0;
  mkSkip("t-exit-kid3", [{ info: { role: "assistant", error: { name: "MessageAbortedError", message: "aborted" } }, parts: [] }], "ses-agg-parent");
  await idle("t-exit-kid3");
  t("v2：中止的子代理不登记（父侧已有 runtime 中止通知）", !par.childUnsettled.has("t-exit-kid3"));
  const sidKid4 = mkSkip("t-exit-kid4", plainAssistant("半截"), "ses-agg-parent");
  await idle("t-exit-kid4");
  msgs.set("t-exit-kid4", [{ info: { role: "assistant", error: { name: "MessageAbortedError", message: "aborted" } }, parts: [] }]);
  await idle("t-exit-kid4");
  t("v2 修复：先登记后中止 → 撤销父侧登记", !par.childUnsettled.has("t-exit-kid4") && sidKid4.childReg === "");
  mkSkip("t-exit-kid5", plainAssistant("半截"), "ses-agg-parent");
  await idle("t-exit-kid5");
  const kid5 = mod._export.bucketOf({ sessionID: "t-exit-kid5" });
  par.exitNudgeAt = 0; // 排除冷却干扰：竞态测试必须走到发送前重查路径
  const gateMsgs = fakeClient.session.messages;
  let release2;
  const gate2 = new Promise((r) => { release2 = r; });
  fakeClient.session.messages = async (H) => { const res = await gateMsgs(H); if (H?.path?.id === "ses-agg-parent") await gate2; return res; };
  const pIdle = idle("ses-agg-parent");
  await new Promise((r) => setTimeout(r, 0));
  kid5.lastTodos = kid5.lastTodos.map((x) => ({ ...x, status: "completed" }));
  await idle("t-exit-kid5");
  release2();
  await pIdle;
  fakeClient.session.messages = gateMsgs;
  t("v2 修复：等待窗内子补完撤销 → 父不注入陈旧清单", injected.length === 10);

  // 层0 兜底（P2，2026-10-13 需求覆盖专项）：有工作痕迹但从未立清单 → 一次性注入
  const sidN = "t-exit-nolist";
  const sN = mod._export.bucketOf({ sessionID: sidN });
  sN.edited.add("src/n.ts");
  msgs.set(sidN, [
    { info: { role: "user" }, parts: [{ type: "text", text: "改 A 并补文档" }] },
    { info: { role: "assistant" }, parts: [{ type: "text", text: "已改完" }] },
  ]);
  await idle(sidN);
  t("层0 兜底：无清单+有编辑痕迹 → 注入一次性自查（含用户原话）",
    injected.length === 11 && /层0兜底/.test(injected[10].body.parts[0].text)
      && injected[10].body.parts[0].text.includes("改 A 并补文档") && sN.noListNudged === true);
  await idle(sidN);
  t("层0 兜底：一次性（noListNudged 烧过不再注入）", injected.length === 11);
  const sidQ = "t-exit-nolist-qa";
  const sQ = mod._export.bucketOf({ sessionID: sidQ });
  sQ.commands.push({ cmd: "Get-ChildItem", exit: 0, editV: 0 }); // 只跑命令：纯调研不触发兜底
  msgs.set(sidQ, plainAssistant("调研结论如上"));
  await idle(sidQ);
  t("层0 兜底：纯调研（无编辑无委派）不触发（低风险口径改完即交付）",
    injected.length === 11 && sQ.noListNudged !== true);
  // B3（2026-12-27）：层0 未建清单仅对代码编辑触发，纯文档编辑与仅委派不触发
  const sidDoc = "t-exit-nolist-doc";
  const sDoc = mod._export.bucketOf({ sessionID: sidDoc });
  sDoc.edited.add("README.md");
  msgs.set(sidDoc, plainAssistant("文档已更新"));
  await idle(sidDoc);
  const sidDel = "t-exit-nolist-delegated";
  const sDel = mod._export.bucketOf({ sessionID: sidDel });
  sDel.delegated.push("explore: 检索仓库说明文档");
  msgs.set(sidDel, plainAssistant("检索完成"));
  await idle(sidDel);
  t("层0 兜底 B3：纯 .md 编辑与仅委派（只读子代理）均不触发 no-checklist 注入",
    injected.length === 11 && sDoc.noListNudged !== true && sDel.noListNudged !== true);
  t("noListEligibleOf 纯函数：仅「有代码编辑+无清单+未催过」为真", (() => {
    const f = mod._export.noListEligibleOf;
    return typeof f === "function" &&
      f({ edited: new Set(["a.ts"]), lastTodos: [] }) === true &&
      f({ edited: new Set(["README.md"]), delegated: ["x"], lastTodos: [] }) === false &&
      f({ delegated: ["x"], lastTodos: [] }) === false &&
      f({ edited: new Set(["a.ts"]), lastTodos: [{ status: "completed" }] }) === false &&
      f({ edited: new Set(["a.ts"]), lastTodos: [], noListNudged: true }) === false;
  })());
  // 查漏补缺 B3 残余收口（2026-12-27）：原层0收窄为「仅代码编辑触发」，而 CODE_EXT 不含脚本后缀，
  // 导致只改 install.ps1 / deploy.sh 不触发层0。补脚本后缀进 CODE_EXT（含 ps1/psm1/sh/bash/zsh/bat/cmd，大小写不敏感），
  // 但单脚本编辑（非高风险、<8 代码文件）不单独触发层3双审查；html/css/json/md 仍豁免层0。
  t("B3 脚本后缀纳入代码编辑口径：ps1/psm1/sh/bash/zsh/bat/cmd 触发层0资格，文档/样式/配置不触发，单脚本不单独触发双审查", (() => {
    const f = mod._export.noListEligibleOf;
    const complex = mod._export.isComplexDelivery;
    const exts = ["ps1", "psm1", "sh", "bash", "zsh", "bat", "cmd"];
    const allHit = exts.every((ext) => f({ edited: new Set([`dir/deploy.${ext}`]), lastTodos: [] }) === true);
    const upperHit = f({ edited: new Set(["Install.PS1"]), lastTodos: [] }) === true;
    const nonCodeMiss = ["README.md", "app.html", "style.css", "cfg.json", "notes.txt"]
      .every((name) => f({ edited: new Set([name]), lastTodos: [] }) === false);
    const oneScriptNoReview = exts.every((ext) => complex({ highRisk: new Set() }, [`deploy.${ext}`]) === false);
    return allHit && upperHit && nonCodeMiss && oneScriptNoReview;
  })());

  // 单模型质量闭环（2026-11-11 用户裁定）：agent=single 不再豁免出口门禁——
  // 未落定清单与层0兜底两条注入路径都必须生效，否则 Single 会绕过收口纪律。
  const sidSgl = "t-exit-single";
  const sSgl = mod._export.bucketOf({ sessionID: sidSgl });
  sSgl.lastTodos = [{ content: "甲", status: "completed" }, { content: "乙", status: "pending" }];
  sSgl.edited.add("src/s.ts");
  msgs.set(sidSgl, plainAssistant("测试执行到一半"));
  const origGetSgl = fakeClient.session.get;
  fakeClient.session.get = async (H) => {
    const r = await origGetSgl(H);
    if (H?.path?.id === sidSgl) r.data.agent = "single";
    return r;
  };
  await idle(sidSgl);
  fakeClient.session.get = origGetSgl;
  t("出口门禁：agent=single（单模型质量闭环）→ 未落定清单照常注入",
    injected.length === 12 && sSgl.exitNudges === 1 && sSgl.noListNudged !== true);

  const sidSgl2 = "t-exit-single2";
  const sSgl2 = mod._export.bucketOf({ sessionID: sidSgl2 });
  sSgl2.edited.add("src/s2.ts");
  msgs.set(sidSgl2, plainAssistant("改完收工"));
  const origGetSgl2 = fakeClient.session.get;
  fakeClient.session.get = async (H) => {
    const r = await origGetSgl2(H);
    if (H?.path?.id === sidSgl2) r.data.agent = "single";
    return r;
  };
  await idle(sidSgl2);
  fakeClient.session.get = origGetSgl2;
  t("出口门禁：agent=single 层0兜底路径同样生效（无清单+有编辑 → 注入）",
    injected.length === 13 && sSgl2.noListNudged === true);

  // 层2出口（2026-12-11）：cancelled 不是未验证代码的交付豁免；同版本幂等，新版本重新提醒。
  const sidV = "t-exit-verify-version";
  const sV = mod._export.bucketOf({ sessionID: sidV });
  sV.lastTodos = [{ content: "改代码", status: "cancelled" }, { content: "验证", status: "cancelled" }];
  sV.edited.add("src/v.ts");
  sV.codeEditV = 1;
  msgs.set(sidV, plainAssistant("已取消清单并收口"));
  await idle(sidV);
  await idle(sidV);
  t("层2出口：全 cancelled 且未验证 → 注入一次（不占共享 exitNudges）",
    injected.length === 14 && /层2出口/.test(injected[13].body.parts[0].text)
      && sV.verifyNudgeV === 1 && (sV.exitNudges ?? 0) === 0);
  sV.codeEditV = 2;
  await idle(sidV);
  t("层2出口：新代码版本重新提醒", injected.length === 15 && sV.verifyNudgeV === 2);
  sV.commands.push({ cmd: "echo verify-skipped: 当前版本无测试环境", editV: 2 });
  await idle(sidV);
  t("层2出口：当前版本显式 skip 后不再提醒", injected.length === 15);

  const hooksY = await qgExit({ directory: ROOT });
  let threw = false;
  try { await hooksY.event({ event: { type: "session.idle", properties: { sessionID: "t-exit-no-client" } } }); } catch { threw = true; }
  t("出口门禁：ctx 无 client → event 静默降级不抛错（never-throw 契约）", threw === false);
}

// ── 层0 脚本文件兜底端到端（2026-12-27）：独立块自带 injected，不改动上方硬编码序号 ──
{
  const msgsS = new Map();
  const injectedS = [];
  const fakeClientS = {
    session: {
      messages: async ({ path: p }) => ({ data: msgsS.get(p.id) ?? [] }),
      get: async ({ path: p }) => ({ data: { id: p.id, parentID: null } }),
      promptAsync: async (arg) => { injectedS.push(arg); },
    },
  };
  const qgScriptFactory = mod.QualityGate ?? mod.default;
  const hooksS = await qgScriptFactory({ directory: ROOT, client: fakeClientS });
  for (const [idx, file] of ["scripts/install.ps1", "scripts/deploy.sh"].entries()) {
    const sid = `t-exit-nolist-script-${idx}`;
    const s = mod._export.bucketOf({ sessionID: sid });
    s.edited.add(file);
    msgsS.set(sid, [
      { info: { role: "user" }, parts: [{ type: "text", text: "调整部署脚本参数并验证" }] },
      { info: { role: "assistant" }, parts: [{ type: "text", text: "脚本已改完" }] },
    ]);
    await hooksS.event({ event: { type: "session.idle", properties: { sessionID: sid } } });
    const last = injectedS[injectedS.length - 1];
    t(`层0 端到端：仅改 ${file} 触发 no-checklist 注入（代码文件文案+用户原话）且无 highRisk 标记`,
      injectedS.length === idx + 1 && last?.path?.id === sid
        && /层0兜底/.test(last.body.parts[0].text)
        && last.body.parts[0].text.includes("有代码文件改动")
        && !last.body.parts[0].text.includes("委派执行痕迹")
        && last.body.parts[0].text.includes("调整部署脚本参数并验证")
        && s.noListNudged === true && s.highRisk.size === 0);
  }
}

// ── 出口门禁续跑模型钉扎（2026-12-25；2026-12-26 改以 session 行为准 + 过滤辅助消息）──
// 独立块自带 injected/msgs，不改动上方出口块硬编码的注入计数序号。
{
  const msgsP = new Map();
  const rowsP = new Map();
  const injectedP = [];
  const fakeClientP = {
    session: {
      messages: async ({ path: p }) => ({ data: msgsP.get(p.id) ?? [] }),
      get: async ({ path: p }) => rowsP.get(p.id) ?? { data: { parentID: null } },
      promptAsync: async (arg) => { injectedP.push(arg); },
    },
  };
  const qgPinFactory = mod.QualityGate ?? mod.default;
  const hooksP = await qgPinFactory({ directory: ROOT, client: fakeClientP });
  const mkMsgsP = (info) => [
    { info: { role: "user" }, parts: [{ type: "text", text: "继续完成当前模块接线" }] },
    { info: { role: "assistant", ...info }, parts: [{ type: "text", text: "先完成一部分" }] },
  ];
  const runIdleP = async (sid, info, extraMsgs) => {
    const s = mod._export.bucketOf({ sessionID: sid });
    s.lastTodos = [{ content: "完成剩余模块接线", status: "in_progress" }];
    s.edited.add("src/pin-check.ts");
    msgsP.set(sid, [...mkMsgsP(info), ...(extraMsgs ?? [])]);
    await hooksP.event({ event: { type: "session.idle", properties: { sessionID: sid } } });
  };

  await runIdleP("t-exit-pin-full", { providerID: "openllamas", modelID: "kimi-k3.2-flash", variant: "max", agent: "code" });
  t("出口门禁钉扎：完整模型信息时 body 钉住 model/variant/agent", () =>
    injectedP.length === 1
      && injectedP[0].path.id === "t-exit-pin-full"
      && JSON.stringify(injectedP[0].body.model) === JSON.stringify({ providerID: "openllamas", modelID: "kimi-k3.2-flash" })
      && injectedP[0].body.variant === "max"
      && injectedP[0].body.agent === "code");

  await runIdleP("t-exit-pin-none", {});
  t("出口门禁钉扎：lastAssistant 与 session 行均无模型信息时不强塞空 model/variant/agent", () =>
    injectedP.length === 2
      && injectedP[1].body.model === undefined
      && injectedP[1].body.variant === undefined
      && injectedP[1].body.agent === undefined);

  await runIdleP("t-exit-pin-partial", { providerID: "openllamas", modelID: "kimi-k3.2-flash" });
  t("出口门禁钉扎：仅有 model 无 variant/agent 时钉 model 且 variant 显式 default（防 agent 默认档覆盖），agent 省略", () =>
    injectedP.length === 3
      && JSON.stringify(injectedP[2].body.model) === JSON.stringify({ providerID: "openllamas", modelID: "kimi-k3.2-flash" })
      && injectedP[2].body.variant === "default"
      && injectedP[2].body.agent === undefined);

  // session 行优先于末条 assistant（切换模型/模式后旧消息不再代表当前选择）
  rowsP.set("t-exit-pin-row", { data: { parentID: null, agent: "plan", model: { id: "minimax-m3.1-flash", providerID: "openllamas", variant: "low" } } });
  await runIdleP("t-exit-pin-row", { providerID: "openllamas", modelID: "kimi-k3.2-flash", variant: "max", agent: "code" });
  t("出口门禁钉扎：session 行的 agent/model/variant 覆盖旧 assistant 消息", () =>
    injectedP.length === 4
      && injectedP[3].body.agent === "plan"
      && JSON.stringify(injectedP[3].body.model) === JSON.stringify({ providerID: "openllamas", modelID: "minimax-m3.1-flash" })
      && injectedP[3].body.variant === "low");

  // 压缩 worker 的 assistant 消息（agent=compaction）不得充当末条回复：跳过它后按真实回复判定
  rowsP.delete("t-exit-pin-aux");
  await runIdleP("t-exit-pin-aux", { providerID: "openllamas", modelID: "deepseek-v4.1-flash-1214", variant: "high", agent: "code" }, [
    { info: { role: "assistant", agent: "compaction", providerID: "openllamas", modelID: "deepseek-v4.1-flash-1214", variant: "max" }, parts: [{ type: "text", text: "摘要" }] },
  ]);
  t("出口门禁钉扎：compaction 辅助 assistant 被跳过（按真实回复钉 high 而非 max）", () =>
    injectedP.length === 5
      && injectedP[4].body.variant === "high"
      && injectedP[4].body.parts[0].text.includes("回合出口门禁"));

  t("isAuxAssistantInfo：compaction/summary/title/summary:true 识别，真实回复不误判",
    () => mod._export.isAuxAssistantInfo({ agent: "compaction" }) === true
      && mod._export.isAuxAssistantInfo({ agent: "summary" }) === true
      && mod._export.isAuxAssistantInfo({ mode: "title" }) === true
      && mod._export.isAuxAssistantInfo({ summary: true }) === true
      && mod._export.isAuxAssistantInfo({ agent: "code" }) === false
      && mod._export.isAuxAssistantInfo(null) === false);
  t("promptPinOf：session 行（model:{id,providerID,variant}）与消息平铺字段同口径归一",
    () => {
      const a = mod._export.promptPinOf({ agent: "plan", model: { id: "minimax-m3.1-flash", providerID: "openllamas", variant: "default" } });
      const b = mod._export.promptPinOf({ providerID: "openllamas", modelID: "kimi-k3.2-flash", agent: "code" });
      return a.agent === "plan" && a.model.modelID === "minimax-m3.1-flash" && a.variant === "default"
        && b.agent === "code" && b.variant === "default";
    });
}

// ── 体检 2026-10-07 闭环：次级有界化 + Start-Sleep 行为纪律记账 ──
{
  console.log("== 有界化（fileChecks/highRisk 上限驱逐）==");
  const sb = mod._export.bucketOf({ sessionID: "t-bounded" });
  for (let i = 0; i < MAX_FILE_CHECKS + 5; i++) setFileCheck(sb, `f${i}.ts`, { kind: "ts", mtimeMs: i, diags: [] });
  t("fileChecks 封顶 MAX_FILE_CHECKS", sb.fileChecks.size === MAX_FILE_CHECKS);
  t("fileChecks 最早键被驱逐、最新保留", !sb.fileChecks.has("f0.ts") && sb.fileChecks.has(`f${MAX_FILE_CHECKS + 4}.ts`));
  const sLru = mod._export.bucketOf({ sessionID: "t-bounded-lru" });
  setFileCheck(sLru, "A.ts", { kind: "ts", mtimeMs: 1, diags: [] });
  setFileCheck(sLru, "B.ts", { kind: "ts", mtimeMs: 2, diags: [] });
  setFileCheck(sLru, "A.ts", { kind: "ts", mtimeMs: 3, diags: [] }); // 重复 set → delete+set 提升为新近项
  for (let i = 0; i < MAX_FILE_CHECKS - 1; i++) setFileCheck(sLru, `x${i}.ts`, { kind: "ts", mtimeMs: i, diags: [] });
  t("LRU 提升：热文件 A 保留、最早的 B 被驱逐", sLru.fileChecks.has("A.ts") && !sLru.fileChecks.has("B.ts") && sLru.fileChecks.size === MAX_FILE_CHECKS);
  const sRisk = mod._export.bucketOf({ sessionID: "t-bounded-risk" });
  for (let i = 0; i < MAX_HIGH_RISK + 3; i++) addHighRisk(sRisk, `r${i}.ts`);
  t("highRisk 封顶 MAX_HIGH_RISK", sRisk.highRisk.size === MAX_HIGH_RISK);
  t("highRisk 最早项被驱逐、最新保留", !sRisk.highRisk.has("r0.ts") && sRisk.highRisk.has(`r${MAX_HIGH_RISK + 2}.ts`));

  console.log("== Start-Sleep 行为纪律记账（命令动词位锚定）==");
  t("命中：行首", SLEEP_CMD_RE.test("Start-Sleep -Seconds 5"));
  t("命中：分号后命令位", SLEEP_CMD_RE.test("Write-Host x; Start-Sleep -Seconds 180"));
  t("命中：&& 后命令位", SLEEP_CMD_RE.test("npm test && Start-Sleep -s 30"));
  t("命中：位置参数秒数", SLEEP_CMD_RE.test("Start-Sleep 180"));
  t("不误报：引号内文本", !SLEEP_CMD_RE.test('echo "Start-Sleep -Seconds 5"'));
  t("不误报：行中裸词无分隔符", !SLEEP_CMD_RE.test("Write-Host Start-Sleep -Seconds"));
  t("不误报：Start-Sleeping 词边界外", !SLEEP_CMD_RE.test("Start-Sleeping 5"));
  const sSlp = mod._export.bucketOf({ sessionID: "t-sleep-ledger" });
  rememberCommand(sSlp, "Start-Sleep -Seconds 180", 0, 1);
  t("记账触发：sleepWarned 置位 + 降级账本入账", sSlp.sleepWarned === true && (sSlp.degradations ?? []).some((d) => d.includes("Start-Sleep")));
  const cnt = (sSlp.degradations ?? []).length;
  rememberCommand(sSlp, "Start-Sleep -Seconds 60", 0, 2);
  rememberCommand(sSlp, 'echo "Start-Sleep -Seconds 5"', 0, 3);
  t("幂等：重复与文本形态不再追加账本", sSlp.degradations.length === cnt);
  t("命令本体仍入证据池", sSlp.commands.length === 3);
}

// ── 一键禁用开关：KILO_QG_DISABLE（仅精确值 "1" 生效；动态读取可逆恢复） ──
{
  console.log("== 一键禁用开关 KILO_QG_DISABLE ==");
  const qgFactoryD = mod.QualityGate ?? mod.default;
  const hooksD = await qgFactoryD({ directory: ROOT });
  const hookKeys = ["tool.execute.before", "tool.execute.after", "event", "experimental.session.compacting"];
  const prevVal = process.env.KILO_QG_DISABLE;
  const todoDone = (sessionID) => ({
    tool: "todowrite", sessionID, args: { todos: [{ content: "完成", status: "completed" }] },
  });
  const editInput = (sessionID, filePath) => ({ tool: "edit", sessionID, args: { filePath } });
  const beforeErrOf = async (sessionID) => {
    try { await hooksD["tool.execute.before"](todoDone(sessionID), {}); return ""; }
    catch (e) { return String(e?.message ?? e); }
  };
  try {
    delete process.env.KILO_QG_DISABLE;
    t("禁用前基线：工厂返回 4 个顶层钩子键且均为函数",
      () => hookKeys.every((k) => typeof hooksD[k] === "function") &&
        Object.keys(hooksD).length === hookKeys.length &&
        Object.keys(hooksD).every((k) => hookKeys.includes(k)));

    // 基线：编辑代码文件后 todowrite 全部 completed 被层 2 硬门禁拦截
    const sidBase = "t-disable-baseline";
    await hooksD["tool.execute.after"](editInput(sidBase, "src/util/disable-probe.ts"), { output: "" });
    const baseErr = await beforeErrOf(sidBase);
    t("基线（未设 env）：编辑代码后 todowrite 全部完成被层 2 拦截",
      () => baseErr.includes("[quality-gate]") && baseErr.includes("层 2") &&
        mod._export.bucketOf({ sessionID: sidBase }).edited.size > 0);

    // KILO_QG_DISABLE=1：工厂返回的钩子形状与键集合完全不变
    process.env.KILO_QG_DISABLE = "1";
    const hooksDisabledFactory = await qgFactoryD({ directory: ROOT });
    t("KILO_QG_DISABLE=1：工厂仍返回相同 4 个顶层钩子键且均为函数",
      () => JSON.stringify(Object.keys(hooksDisabledFactory).sort()) === JSON.stringify(Object.keys(hooksD).sort()) &&
        hookKeys.every((k) => typeof hooksDisabledFactory[k] === "function"));

    // 同一批输入调 4 个钩子：全部正常 resolve、不抛错、不改 output、不写状态
    const sidDis = "t-disable-1";
    const afterOut = { output: "" };
    const compactOut = { context: [] };
    let threwAll = "";
    // 禁用态可观测：stderr 告警（静默放行须与「正常通过」可区分）且每进程只告警一次
    const disabledWarns = [];
    const warnOrig = console.warn;
    console.warn = (...a) => { disabledWarns.push(a.map(String).join(" ")); };
    try {
      await hooksD["tool.execute.before"](todoDone(sidDis), {});
      await hooksD["tool.execute.after"](editInput(sidDis, "src/util/disable-probe2.ts"), afterOut);
      await hooksD.event({ event: { type: "session.status", properties: { sessionID: sidDis, status: { type: "busy" } } } });
      await hooksD.event({ event: { type: "session.idle", properties: { sessionID: sidDis } } });
      await hooksD["experimental.session.compacting"]({ sessionID: sidDis }, compactOut);
    } catch (e) { threwAll = String(e?.message ?? e); }
    finally { console.warn = warnOrig; }
    t("KILO_QG_DISABLE=1：4 个钩子全部正常 resolve 不抛错", () => threwAll === "");
    t("KILO_QG_DISABLE=1：禁用态 stderr 告警且每进程仅一次",
      () => disabledWarns.filter((w) => w.includes("KILO_QG_DISABLE")).length === 1);
    t("KILO_QG_DISABLE=1：after/compacting 不修改 output",
      () => afterOut.output === "" && JSON.stringify(compactOut) === JSON.stringify({ context: [] }));

    // after 传伪造代码编辑：禁用下不注入/不记命令，但轻量记录编辑版本（防恢复后漏审禁用期改动）
    const sDis = mod._export.bucketOf({ sessionID: sidDis });
    t("KILO_QG_DISABLE=1：after 仅轻量记录 codeEdits/edited，不记命令",
      () => sDis.edited.size === 1 && sDis.codeEditV === 1 && sDis.commands.length === 0);
    t("KILO_QG_DISABLE=1：event 未写入会话状态（lastStatus 保持空）",
      () => sDis.lastStatus === "" && sDis.exitNudges === 0);

    // 审查修复：禁用期编辑高风险文件也必须登记 highRisk——否则只改 1~2 个高风险文件时
    // 恢复后 codeEdits<8 不满足复杂交付，层 3 自动审查会被跳过（与正常分支漏同口径）
    const sidDisHigh = "t-disable-highrisk";
    await hooksD["tool.execute.after"](editInput(sidDisHigh, "src/auth/login.ts"), { output: "" });
    const sDisHigh = mod._export.bucketOf({ sessionID: sidDisHigh });
    t("KILO_QG_DISABLE=1：高风险文件编辑仍登记 highRisk（恢复后层 3 不漏审）",
      () => sDisHigh.highRisk.size === 1 && sDisHigh.codeEditV === 1 && sDisHigh.edited.size === 1);

    // compacting 禁用旁路：桶内已有未完成清单也不注入锚点
    const sidCompact = "t-disable-compact";
    mod._export.bucketOf({ sessionID: sidCompact }).lastTodos = [{ content: "未完成项", status: "in_progress" }];
    const compactOut2 = { context: [] };
    await hooksD["experimental.session.compacting"]({ sessionID: sidCompact }, compactOut2);
    t("KILO_QG_DISABLE=1：compacting 未注入验收清单锚点", () => compactOut2.context.length === 0);

    // 竞态守卫：event 进入时未禁用，messages await 窗内被设 KILO_QG_DISABLE=1 → 不得再调 promptAsync
    {
      delete process.env.KILO_QG_DISABLE;
      let racePrompts = 0;
      const raceClient = { session: {
        messages: async () => {
          process.env.KILO_QG_DISABLE = "1";
          return { data: [{ info: { role: "assistant" }, parts: [{ type: "text", text: "中途" }] }] };
        },
        get: async () => ({ data: { parentID: null, agent: "code", model: { id: "m", providerID: "openllamas", variant: "high" } } }),
        promptAsync: async () => { racePrompts++; },
      } };
      const hooksRace = await qgFactoryD({ directory: ROOT, client: raceClient });
      const sidRace = "t-disable-race";
      const sRace = mod._export.bucketOf({ sessionID: sidRace });
      sRace.lastTodos = [{ content: "未完成项", status: "in_progress" }];
      sRace.edited.add("src/race.ts");
      await hooksRace.event({ event: { type: "session.idle", properties: { sessionID: sidRace } } });
      t("KILO_QG_DISABLE=1：event 在 await 窗内被禁用 → promptAsync 不被调用、不记注入", () =>
        racePrompts === 0 && sRace.exitNudges === 0 && process.env.KILO_QG_DISABLE === "1");
    }

    // 去 env 后紧接调 todowrite：禁用期间编辑仍已记 codeEditV → 必须被层 2 拦住（防假干净旁路）
    delete process.env.KILO_QG_DISABLE;
    const warnsBefore = disabledWarns.length;
    console.warn = (...a) => { disabledWarns.push(a.map(String).join(" ")); };
    let bypassErr = "";
    try { bypassErr = await beforeErrOf(sidDis); }
    finally { console.warn = warnOrig; }
    t("去 env 后不再出现禁用告警",
      () => disabledWarns.slice(warnsBefore).every((w) => !w.includes("KILO_QG_DISABLE")));
    t("禁用期间 edit 已被轻量记账：去 env 后同会话 todowrite 被层 2 拦截",
      () => bypassErr.includes("[quality-gate]") && bypassErr.includes("层 2") &&
        mod._export.bucketOf({ sessionID: sidDis }).edited.size === 1 &&
        mod._export.bucketOf({ sessionID: sidDis }).codeEditV === 1);

    // 去 env 后 compacting 记录/注入行为恢复
    const compactOut3 = { context: [] };
    await hooksD["experimental.session.compacting"]({ sessionID: sidCompact }, compactOut3);
    t("删除 env 后 compacting 恢复注入锚点",
      () => compactOut3.context.some((l) => String(l).includes("验收清单（quality-gate 注入）")));

    // 非精确值（"0"/"true"/空串）不视为禁用：门禁照常执行
    for (const [label, val] of [["zero", "0"], ["true", "true"], ["empty", ""]]) {
      process.env.KILO_QG_DISABLE = val;
      const sid = `t-disable-nonmatch-${label}`;
      await hooksD["tool.execute.after"](editInput(sid, "src/util/disable-probe3.ts"), { output: "" });
      const err = await beforeErrOf(sid);
      t(`KILO_QG_DISABLE=${JSON.stringify(val)} 不视为禁用：层 2 照常拦截`,
        () => err.includes("[quality-gate]") && err.includes("层 2"));
    }

    // 删除 env 后基线场景恢复原有拦截/记录行为（同进程动态可逆）
    delete process.env.KILO_QG_DISABLE;
    const sidRecover = "t-disable-recover";
    await hooksD["tool.execute.after"](editInput(sidRecover, "src/util/disable-probe4.ts"), { output: "" });
    const recErr = await beforeErrOf(sidRecover);
    t("删除 env 后同进程恢复原有拦截行为",
      () => recErr.includes("[quality-gate]") && recErr.includes("层 2") &&
        mod._export.bucketOf({ sessionID: sidRecover }).edited.size > 0);
  } finally {
    if (prevVal === undefined) delete process.env.KILO_QG_DISABLE;
    else process.env.KILO_QG_DISABLE = prevVal;
  }
}

// ── 2026-12-23 十四轮查漏：details 属性/大小写、多段重复判定、零宽字符、二次方回溯性能 ──
{
  console.log("== 2026-12-23 十四轮查漏回归 ==");
  const vOpen = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n无\n<details open>\n## 必须修复项\n- 伪造旧项\n</details>");
  const vUpper = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n无\n<DETAILS>\n## 必须修复项\n- 伪造旧项\n</DETAILS>");
  const vAttr = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n无\n<details data-x=\"1\">\n## 裁决\n不通过\n## 必须修复项\n- 旧模板\n</details>");
  t("details 附录识别兼容 <details open>/<DETAILS>/带属性（附录内旧裁决不劫持）",
    () => vOpen.fail === false && vOpen.inconclusive === false &&
      vUpper.fail === false && vUpper.inconclusive === false &&
      vAttr.fail === false && vAttr.inconclusive === false);

  const dupQuote = parseReviewVerdict("> ## 裁决\n> 通过\n> ## 必须修复项\n> 无\n\n> ## 裁决\n> 不通过\n> ## 必须修复项\n> - 越权");
  const dupIndent = parseReviewVerdict("    ## 裁决\n    通过\n    ## 必须修复项\n    无\n\n    ## 裁决\n    不通过\n    ## 必须修复项\n    - 越权");
  t("纯引用/4 空格缩进重复段：先通过后不通过判 FAIL（不再假 PASS）",
    () => dupQuote.fail === true && dupQuote.inconclusive === false && dupQuote.fixSectionFull.includes("越权") &&
      dupIndent.fail === true && dupIndent.inconclusive === false && dupIndent.fixSectionFull.includes("越权"));

  const badVerdicts = ["不\u200B通过", "不\u200D通过", "不\u00AD通过", "不\u00A0通过"];
  t("零宽字符/软连字符/NBSP 不吞「不通过」（均判 FAIL 非 inconclusive）",
    () => badVerdicts.every((w) => {
      const v = parseReviewVerdict(`## 裁决\n${w}\n## 必须修复项\n无`);
      return v.fail === true && v.inconclusive === false;
    }));

  const timeIt = (fn) => { const s = Date.now(); fn(); return Date.now() - s; };
  const long = " ".repeat(50_000);
  const msPlaceholder = timeIt(() => isPlaceholderFix(".".repeat(50_000) + "x"));
  const msVerdict = timeIt(() => parseReviewVerdict(`## 裁决\n通过\n## 必须修复项\n${"经审查后" + long + "，x"}\n`));
  const msAsks = timeIt(() => asksUser(`正文\n${"-".repeat(50_000)}x\n请确认是否继续`));
  t("占位/裁决/asksUser 超长单行线性上界（50k 各 <1000ms，防二次方回溯）",
    () => msPlaceholder < 1000 && msVerdict < 1000 && msAsks < 1000);
}

// ── 2026-12-23 十八轮：裁决标点/措辞误判、验证命令假绿与空跑、遮蔽漏拦/误拦 ──
{
  console.log("== 2026-12-23 十八轮查漏回归 ==");
  const passLines = [
    "通过：两路审查均未发现阻断问题", "通过——正向与红队均无阻断项", "通过！",
    "无。上轮 2 项均已修复并补了回归测试。", "- 无（上轮 3 项已全部修复并验证）",
    "无，建议后续优化", "无。建议后续优化",
  ];
  t("parseReviewVerdict：明确通过带冒号/破折号/叹号与「无」类措辞判 PASS 非 inconclusive",
    () => passLines.every((line) => {
      const v = parseReviewVerdict(`## 双向审查裁决\n## 裁决\n${line}\n## 必须修复项\n无`);
      return v.fail === false && v.inconclusive === false && v.undecided === false;
    }));
  t("parseReviewVerdict：「暂不建议通过」「退回修改」判 FAIL 非 inconclusive",
    () => ["暂不建议通过", "退回修改"].every((line) => {
      const v = parseReviewVerdict(`## 双向审查裁决\n## 裁决\n${line}\n## 必须修复项\n无`);
      return v.fail === true && v.inconclusive === false;
    }));

  const goodVerify = [
    "pnpm vitest run", "pytest", "node_modules/.bin/tsc --noEmit",
    "npx playwright test", "deno test", "node scripts/test-quality-gate.mjs",
  ];
  t("isVerifyCmd：识别 pnpm vitest / 裸 pytest / node_modules/.bin / npx playwright / deno test",
    () => goodVerify.every((c) => isVerifyCmd(c) === true));
  const noopVerify = [
    "pytest --collect-only -q", "mvn -Dmaven.test.skip=true package",
    "cargo test --no-run", "jest --listTests",
    "git commit -m 'x\n\nnpm test'", "cat <<EOF\nnpm test\nEOF",
  ];
  t("isVerifyCmd：空跑标志/无实际执行标志/引号与 heredoc 文本不算验证命令（防假绿）",
    () => noopVerify.every((c) => isVerifyCmd(c) === false));
  t("VERIFY_NOOP_RE 与 isVerifyCmd 均经 _export 暴露",
    () => VERIFY_NOOP_RE instanceof RegExp && typeof isVerifyCmd === "function");

  t("exitMasked：|| 后接 brace/printf/Write-Host 与 try-catch 判遮蔽（漏拦修复）",
    () => ["npm test || { echo ok; }", "npm test || printf 'ok\\n'", "npm test || Write-Host \"tests failed\"",
      "try { npm test } catch { Write-Host \"ignored\" }"].every((c) => exitMasked(c) === true));
  t("exitMasked：PowerShell 管道 + exit $LASTEXITCODE 保码写法不误判遮蔽",
    () => ["npm test 2>&1 | Out-Host; exit $LASTEXITCODE",
      "npm test 2>&1 | Tee-Object -FilePath t.log; exit $LASTEXITCODE"].every((c) => exitMasked(c) === false));
}

// ── 2026-12-23 十九轮：锚点前置/动态预算、碎片回退、空跑与裁决措辞、引号 diff、版本快照、降级账本 ──
{
  console.log("== 2026-12-23 十九轮查漏回归 ==");

  // reviewSubject：超大 diff 下四锚点先入素材 + 锚点超大盲区
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-rsj-anchor19-"));
  try {
    const git = (args) => execFileSync("git", args, {
      cwd: tmp,
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
      stdio: ["ignore", "pipe", "pipe"],
    }).toString();
    git(["init", "-q"]);
    const bigFile = path.join(tmp, "big.ts");
    fs.writeFileSync(bigFile, "export const base = 0;\n");
    git(["add", "."]);
    git(["commit", "-q", "-m", "base"]);
    const bigBody = "export const BIG_HEAD_ANCHOR = 1;\n" +
      Array.from({ length: 1600 }, (_, i) => `export const big${i} = "${"x".repeat(28)}";`).join("\n") +
      "\nexport const BIG_TAIL_ANCHOR = 2;\n";
    fs.writeFileSync(bigFile, bigBody);

    const anchorSubject = await reviewSubject(tmp, {
      commands: [],
      edited: new Set([bigFile]),
      reviewPending: { fixSection: "- PREV_FIX_ANCHOR：复核上轮必修项" },
      lastTodos: [{ content: "TODO_ANCHOR：验收标准", status: "completed" }],
      planReviewed: true,
    }, "big.ts", ["ASK_ANCHOR：用户原始请求"]);
    t("reviewSubject：超大 diff 下四锚点完整入素材且位于 diff 之前", () =>
      anchorSubject.includes("PREV_FIX_ANCHOR") &&
      anchorSubject.includes("ASK_ANCHOR") &&
      anchorSubject.includes("TODO_ANCHOR") &&
      anchorSubject.includes("图纸审查") &&
      anchorSubject.indexOf("ASK_ANCHOR") < anchorSubject.indexOf("diff --git") &&
      anchorSubject.length <= 24000 &&
      anchorSubject.includes("超 20000 字符已截断"));
    t("reviewSubject：锚点前置后 diff 仍公平打包（头尾可见）且 big.ts 列入盲区清单",
      () => anchorSubject.includes("BIG_HEAD_ANCHOR") &&
        anchorSubject.includes("BIG_TAIL_ANCHOR") &&
        anchorSubject.includes("盲区清单") &&
        anchorSubject.includes("不可判定") &&
        anchorSubject.includes("big.ts（diff 未完整入素材"));

    const hugeAsk = "HUGE_ASK_START " + "A".repeat(30000) + " HUGE_ASK_END";
    const anchorOverflow = await reviewSubject(tmp, {
      commands: [],
      edited: new Set([bigFile]),
      lastTodos: [{ content: "TODO_OVERFLOW", status: "completed" }],
    }, "big.ts", [hugeAsk]);
    t("reviewSubject：锚点段超正文预算时盲区清单标注「审查锚点未完整入素材」",
      () => anchorOverflow.includes("盲区清单") &&
        anchorOverflow.includes("审查锚点未完整入素材：用户原始请求") &&
        anchorOverflow.includes("审查锚点未完整入素材：验收清单") &&
        anchorOverflow.includes("不可判定") &&
        anchorOverflow.length <= 24000);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // packDiffBudget/diffSectionsOf：引号路径分段 + 多段碎片回退
  {
    const quotedBig = `diff --git "a/big file.ts" "b/big file.ts"\n--- "a/big file.ts"\n+++ "b/big file.ts"\n@@ -1 +1 @@\n+${"Q".repeat(40000)}\n`;
    const quotedSmall = `diff --git "a/small file.ts" "b/small file.ts"\n--- "a/small file.ts"\n+++ "b/small file.ts"\n@@ -1 +1 @@\n+export const quotedSmallMarker = 17;\n`;
    const rq = packDiffBudget(quotedBig + quotedSmall, 20000);
    t("packDiffBudget：双引号包裹路径可分段公平打包，小文件 marker 不丢",
      () => rq.clipped === true && rq.text.length <= 20000 &&
        rq.text.includes("quotedSmallMarker = 17") &&
        rq.text.includes("本文件 diff 中段省略") &&
        rq.text.includes("Q".repeat(100)));
  }
  {
    const many = Array.from({ length: 60 }, (_, i) =>
      `diff --git a/f${i}.ts b/f${i}.ts\n--- a/f${i}.ts\n+++ b/f${i}.ts\n@@ -1 +1 @@\n+FILE_${i}_${"z".repeat(930)}`).join("\n");
    const rm = packDiffBudget(many, 5000);
    t("packDiffBudget：60×~1000 字符 maxChars=5000 回退整段打包，不产出几十个碎片", () => {
      const headers = (rm.text.match(/^diff --git /gm) || []).length;
      return rm.clipped === true && rm.text.length <= 5000 &&
        headers >= 1 && headers <= 6 &&
        !rm.text.includes("本文件 diff 中段省略") &&
        rm.text.includes("FILE_0_");
    });
  }

  // isVerifyCmd / VERIFY_NOOP_RE 扩展
  const noopMore = [
    "npx tsc --version", "npx tsc -v", "tsc -v", "pytest -h", "pytest --help",
    "pytest --co", "pytest -co", "pytest --fixtures", "vitest list", "npx vitest list",
    "jest --showConfig", "jest --clearCache", "npx tsc --listFiles", "pytest --list-tests",
    "npx tsc --showConfig", "mvn test -DskipTests=true", "mvn test -DskipTests=1", "mvn test -DskipTests",
  ];
  t("isVerifyCmd：tsc -v/--version、pytest -h/--co/--fixtures、vitest list、显示配置/清缓存/只列文件、skipTests=true/1/裸均不算验证",
    () => noopMore.every((c) => isVerifyCmd(c) === false));
  const realMore = [
    "mvn test -DskipTests=false", "mvn test -DskipTests=0", "pytest -v",
    "npx tsc --noEmit", "npx vitest run",
  ];
  t("isVerifyCmd：-DskipTests=false/0 与 pytest -v 不算空跑（真实验证仍识别）",
    () => realMore.every((c) => isVerifyCmd(c) === true));
  t("isVerifyCmd：分段判定——空跑段不污染后段真实验证；只有空跑段+非验证段不算验证",
    () => isVerifyCmd("pytest --collect-only -q; pytest tests/ -q") === true &&
      isVerifyCmd("npx tsc --version && npm test") === true &&
      isVerifyCmd("pytest --collect-only -q && echo done") === false &&
      isVerifyCmd("npx tsc --version; echo skipped") === false);

  // exitMasked：exit $LASTEXITCODE 尾段/管道判定
  t("exitMasked：exit $LASTEXITCODE 前最后一段非验证命令（前面有验证）判遮蔽",
    () => exitMasked("npm test; git status; exit $LASTEXITCODE") === true &&
      exitMasked("npm test; echo done; exit $LASTEXITCODE") === true);
  t("exitMasked：exit $LASTEXITCODE 管道尾为原生命令/非白名单判遮蔽；白名单与 pipefail 不误判",
    () => exitMasked("npm test | node report.js; exit $LASTEXITCODE") === true &&
      exitMasked("npm test 2>&1 | Out-Host; exit $LASTEXITCODE") === false &&
      exitMasked("npm test 2>&1 | Tee-Object -FilePath t.log; exit $LASTEXITCODE") === false &&
      exitMasked("set -o pipefail; npm test | node report.js; exit $LASTEXITCODE") === false);

  // parseReviewVerdict：否定/通过措辞补全
  const failPhrases = [
    "不予以通过", "未予通过", "未能通过", "未获得通过", "不获通过",
    "不予以批准", "不予批准", "未予批准", "不予认可", "未予验收", "不予以验收",
    "不同意", "不同意通过", "反对通过", "不赞同通过",
    "未达到通过条件", "未满足通过条件", "不满足通过标准", "未达到通过的标准", "未具备通过条件",
  ];
  t("parseReviewVerdict：不予以/未予/未能通过、不予批准/认可/验收、不同意/反对/不赞同、未达到/未满足通过条件判 FAIL",
    () => failPhrases.every((line) => {
      const v = parseReviewVerdict(`## 裁决\n${line}\n## 必须修复项\n无`);
      return v.fail === true && v.inconclusive === false;
    }));
  const noReturnPass = [
    "通过，无需退回修改", "通过，不需要退回修改", "通过，不必退回修改",
    "通过，不要退回修改", "通过（无需退回修改）", "通过；不用退回重审",
  ];
  t("parseReviewVerdict：「无需/不需要/不必/不要退回修改」中和后通过判 PASS 不误判 FAIL",
    () => noReturnPass.every((line) => {
      const v = parseReviewVerdict(`## 裁决\n${line}\n## 必须修复项\n无`);
      return v.fail === false && v.inconclusive === false;
    }));
  const noFixPass = [
    "无必须修复项", "没有必须修复项", "无必须修复的项", "无必修项",
    "没有必须修复的事项", "无必须修复内容", "无必修内容",
  ];
  t("parseReviewVerdict：「无/没有必须修复项」等完整通过措辞判 PASS",
    () => noFixPass.every((line) => {
      const v = parseReviewVerdict(`## 裁决\n${line}\n## 必须修复项\n无`);
      return v.fail === false && v.inconclusive === false;
    }));
  t("parseReviewVerdict：「无需退回修改」单句不误判 FAIL",
    () => parseReviewVerdict("## 裁决\n无需退回修改\n## 必须修复项\n无").fail === false);

  // subjectP 版本快照静态回归
  const qgSrc = fs.readFileSync(path.join(ROOT, "plugin", "quality-gate.ts"), "utf8");
  t("subjectP：reviewSubject 前捕获版本快照，startedV 取 prefetched.codeEditV",
    () => {
      const snapIdx = qgSrc.indexOf("const snapCodeEditV = s.codeEditV ?? 0;");
      const callIdx = qgSrc.indexOf("const subj = await reviewSubject(", snapIdx);
      return snapIdx > 0 && callIdx > snapIdx &&
        qgSrc.includes("editVersion: snapEditV,") &&
        qgSrc.includes("codeEditV: snapCodeEditV,") &&
        /const startAttemptV = prefetched && typeof prefetched === "object" && typeof prefetched\.codeEditV === "number"/.test(qgSrc) &&
        qgSrc.includes("? prefetched.codeEditV") &&
        !/const startAttemptV = s\.codeEditV \?\? 0;/.test(qgSrc) &&
        /const startedV = startAttemptV;/.test(qgSrc) &&
        !/const startedV = s\.codeEditV \?\? 0;/.test(qgSrc);
    });

  // 降级汇总：输出通道不可用时保留账本，恢复后再消费
  {
    const qgFactory = mod.QualityGate ?? mod.default;
    const hooks = await qgFactory({ directory: ROOT });
    const sid = "t-degr-retain-19";
    const sDeg = mod._export.bucketOf({ sessionID: sid });
    sDeg.lastTodos = [{ content: "done", status: "completed" }];
    sDeg.degradations.push("降级保留测试：输出通道不可用");
    const outDown = {};
    const prevErr = console.error;
    let errLog = "";
    console.error = (...a) => { errLog += a.map(String).join(" "); };
    try {
      await hooks["tool.execute.after"](
        { tool: "todowrite", sessionID: sid, args: { todos: [{ content: "done", status: "completed" }] } },
        outDown,
      );
    } finally {
      console.error = prevErr;
    }
    const retained = (sDeg.degradations || []).some((x) => String(x).includes("降级保留测试"));
    const outDownEchoed = typeof outDown.output === "string" && outDown.output.includes("降级保留测试");
    const outOk = { output: "" };
    await hooks["tool.execute.after"](
      { tool: "todowrite", sessionID: sid, args: { todos: [{ content: "done", status: "completed" }] } },
      outOk,
    );
    t("降级汇总：output.output 非字符串时只读汇总保留账本，通道恢复后消费回注并清空账本",
      () => retained && !outDownEchoed && errLog.includes("降级保留测试") &&
        outOk.output.includes("降级保留测试") &&
        !(sDeg.degradations || []).some((x) => String(x).includes("降级保留测试")));
  }
}

// ── 2026-12-24 二十轮：(Select-Object 截断管道丢码 / <<- 制表符 heredoc / 裁决裸「无」误判 PASS) ──
{
  console.log("== 2026-12-24 二十轮查漏回归 ==");
  const truncCmds = [
    "npm test | Select-Object -First 1; exit $LASTEXITCODE",
    "npm test | select-object -TotalCount 5; exit $LASTEXITCODE",
  ];
  t("exitMasked：PowerShell Select-Object -First/-TotalCount 截断上游丢码判遮蔽",
    () => truncCmds.every((c) => exitMasked(c) === true));
  t("exitMasked：Select-Object 截断 + exit $LASTEXITCODE 不算跑赢且触发验证缺口",
    () => truncCmds.every((c) => {
      const s = mk([{ cmd: c, exit: 0, editV: 1 }], 1);
      return hasVerified(s) === false && verificationDue(s) === true;
    }));
  t("isVerifyCmd：<<- 制表符缩进终止符 heredoc 主体不算验证命令",
    () => isVerifyCmd("cat > run.sh <<-EOF\n\tnpm test\n\tEOF") === false &&
      isVerifyCmd("cat > run.sh <<-'EOF'\n\tnpm run build\n\tEOF") === false &&
      isVerifyCmd("cat > run.sh <<-EOF\n\tnpm test\n\tEOF\ncd repo\nnpm test") === true &&
      isVerifyCmd("cd repo\nnpm test") === true);
  t("isVerifyCmd：PowerShell @(...) 会执行内部语句（不按惰性文本剥离），引号内字面量仍不算",
    () => isVerifyCmd("Set-Content -Path run.ps1 -Value @(\n  npm test\n  npm run build\n)") === true &&
      isVerifyCmd("Set-Content -Path run.ps1 -Value @(\n  'npm test'\n  'npm run build'\n)") === false);
  t("parseReviewVerdict：裁决裸「无」「没有」或仅括注「无（详见…）」不冒充 PASS",
    () => ["无", "没有", "无（详见对质与覆盖）"].every((line) => {
      const v = parseReviewVerdict(`## 裁决\n${line}\n## 必须修复项\n无`);
      return v.fail === false && v.inconclusive === true && v.undecided === true;
    }));
  t("parseReviewVerdict：带明确修复上下文或「无必须修复项」仍判 PASS",
    () => ["无。上轮 2 项均已修复并补了回归测试。", "- 无（上轮 3 项已全部修复并验证）",
      "无，建议后续优化", "无。建议后续优化", "没有必须修复项", "无必修项"].every((line) => {
      const v = parseReviewVerdict(`## 裁决\n${line}\n## 必须修复项\n无`);
      return v.fail === false && v.inconclusive === false && v.undecided === false;
    }));
}

// ── 2026-12-24 二十轮红队查漏：混合清单交付、串联/后台尾段、CR、文本载体、details 真实条目 ──
{
  console.log("== 2026-12-24 二十轮红队回归 ==");
  const item = "- **越权退款**：`src/a.go:42` 退款接口未校验调用方归属";
  const detailCases = [
    "无\n<details>\n<summary>合并前须处理（证据）</summary>\n\n" + item + "\n</details>",
    "无\n\n<details open>\n<summary>合并前须处理（证据）</summary>\n\n" + item + "\n</details>",
    "（无）\n<details>\n<summary>明细</summary>\n\n" + item + "\n</details>",
    "无。\n<details>\n<summary>明细</summary>\n\n" + item + "\n</details>",
    "- 无\n<details>\n<summary>明细</summary>\n\n" + item + "\n</details>",
  ];
  t("parseReviewVerdict：必修段占位行 + details 内真实条目判 FAIL（不再当附录丢弃）",
    () => detailCases.every((fix) => {
      const v = parseReviewVerdict(`## 裁决\n通过\n## 必须修复项\n${fix}`);
      return v.fail === true && v.inconclusive === false;
    }));
  const detailEmpty = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n无\n<details></details>");
  const detailEmptyOpen = parseReviewVerdict("## 裁决\n通过\n## 必须修复项\n无\n<details open>\n<summary></summary>\n</details>");
  t("parseReviewVerdict：占位行 + 空 details 壳仍判 PASS（不误杀空附录）",
    () => detailEmpty.fail === false && detailEmpty.inconclusive === false &&
      detailEmptyOpen.fail === false && detailEmptyOpen.inconclusive === false);
  const h2Appendix = parseReviewVerdict(
    "## 双向审查裁决\n## 裁决\n通过\n## 必须修复项\n无\n\n## 原始结论\n\n" +
    `<details><summary>原始结论</summary>\n### 正向\n${item}\n</details>`);
  t("parseReviewVerdict：双审原始结论 H2 附录边界不计入必修段（真实 PASS 不被误判 FAIL）",
    () => h2Appendix.fail === false && h2Appendix.inconclusive === false);

  t("todosSettledDone：completed+cancelled 混合视为交付落定，全 cancelled 仍不视为交付",
    () => todosSettledDone([{ status: "completed" }, { status: "cancelled" }]) === true &&
      todosSettledDone([{ status: "completed" }]) === true &&
      todosSettledDone([{ status: "cancelled" }, { status: "cancelled" }]) === false &&
      todosSettledDone([{ status: "completed" }, { status: "pending" }]) === false &&
      todosSettledDone([]) === false);

  {
    const qgFactoryR = mod.QualityGate ?? mod.default;
    const hooksR = await qgFactoryR({ directory: ROOT });
    const mkMixedBucket = async (sid, statuses) => {
      await hooksR["tool.execute.after"]({ tool: "edit", sessionID: sid, args: { filePath: `src/mixed-${sid}.ts` } }, { output: "" });
      await hooksR["tool.execute.after"](
        { tool: "bash", sessionID: sid, args: { command: "npm test" } }, { output: "", exitCode: 1 });
      return mod._export.bucketOf({ sessionID: sid });
    };
    const sidMixed = "t-red20-mixed-before";
    await mkMixedBucket(sidMixed, 3);
    let mixedErr = "";
    try {
      await hooksR["tool.execute.before"]({
        tool: "todowrite", sessionID: sidMixed,
        args: { todos: [{ content: "A", status: "completed" }, { content: "B", status: "cancelled" }] },
      }, {});
    } catch (e) { mixedErr = String(e?.message ?? e); }
    const sidAllCancel = "t-red20-cancel-before";
    await mkMixedBucket(sidAllCancel, 3);
    let cancelErr = "";
    try {
      await hooksR["tool.execute.before"]({
        tool: "todowrite", sessionID: sidAllCancel,
        args: { todos: [{ content: "A", status: "cancelled" }, { content: "B", status: "cancelled" }] },
      }, {});
    } catch (e) { cancelErr = String(e?.message ?? e); }
    t("before 钩子：completed+cancelled 混合交付触发层 2 验证失败拦截，全 cancelled 维持已接受残余",
      () => mixedErr.includes("层 2") && mixedErr.includes("exit=1") && cancelErr === "");

    const sidMixAfter = "t-red20-mixed-after";
    const sMixAfter = mod._export.bucketOf({ sessionID: sidMixAfter });
    sMixAfter.degradations.push("红队混合态降级汇总测试");
    const outMix = { output: "" };
    await hooksR["tool.execute.after"]({
      tool: "todowrite", sessionID: sidMixAfter,
      args: { todos: [{ content: "A", status: "completed" }, { content: "B", status: "cancelled" }] },
    }, outMix);
    const sidCanAfter = "t-red20-cancel-after";
    const sCanAfter = mod._export.bucketOf({ sessionID: sidCanAfter });
    sCanAfter.degradations.push("红队全取消降级保留测试");
    const outCan = { output: "" };
    await hooksR["tool.execute.after"]({
      tool: "todowrite", sessionID: sidCanAfter,
      args: { todos: [{ content: "A", status: "cancelled" }, { content: "B", status: "cancelled" }] },
    }, outCan);
    t("after 钩子：混合态走交付节点消费降级汇总，全 cancelled 不消费账本",
      () => outMix.output.includes("红队混合态降级汇总测试") &&
        !(sMixAfter.degradations || []).some((x) => String(x).includes("红队混合态降级汇总测试")) &&
        !outCan.output.includes("红队全取消降级保留测试") &&
        (sCanAfter.degradations || []).some((x) => String(x).includes("红队全取消降级保留测试")));
  }

  const chainMasked = [
    "npm test; npm run lint",
    "npm test\nnpm run lint",
    "npm test; git status",
    "npm test; echo done",
    "npm test; cd ..",
    "npm test; Get-ChildItem",
    "npm test; Write-Host done",
    "npm test; $LASTEXITCODE",
    "npm test; if ($LASTEXITCODE -ne 0) { Write-Host failed }",
    "npm test &",
    "npm test & echo done",
    "echo hi & npm test",
    "npm test\recho done",
    "npm test\rWrite-Host done",
  ];
  t("exitMasked：分号/换行串联尾段非验证（含 PowerShell 尾段）判遮蔽",
    () => chainMasked.every((c) => exitMasked(c) === true));
  t("exitMasked：前置准备/短路/保码尾段不误判（含 exit $? / if 条件保码）",
    () => exitMasked("npm test && npm run lint") === false &&
      exitMasked("cd repo; npm test") === false &&
      exitMasked("npm install; npm test") === false &&
      exitMasked("echo start; npm test") === false &&
      exitMasked("echo start; true; npm test") === false &&
      exitMasked("npm test || exit 1") === false &&
      exitMasked("npm test || false") === false &&
      exitMasked("cd repo; npm test; exit $LASTEXITCODE") === false &&
      exitMasked("npm test; if ($LASTEXITCODE -ne 0) { exit 1 }") === false &&
      exitMasked("npm test | Out-Host; exit $LASTEXITCODE") === false);
  t("exitMasked：多验证串联 + 保码尾段仍遮蔽（前一条失败被后一条成功吞掉）",
    () => exitMasked("npm test; npm run lint; exit $LASTEXITCODE") === true &&
      exitMasked("npm test; npm run lint; exit $?") === true &&
      exitMasked("npm test; npm run lint; if ($LASTEXITCODE -ne 0) { exit 1 }") === true);

  const carrierFalse = [
    "cat <<'E-O-F' > README.md\nnpm test\nE-O-F",
    "cat <<'END.MSG' > NOTES.md\nnpm test\nEND.MSG",
    "<#\nnpm test\n#>\nWrite-Host docs written",
  ];
  t("isVerifyCmd：连字符/点号 heredoc 定界符与 PowerShell 块注释内验证动词不算验证",
    () => carrierFalse.every((c) => isVerifyCmd(c) === false));
  t("isVerifyCmd：块注释后真实验证命令仍识别",
    () => isVerifyCmd("<# docs #>\nnpm run build") === true);
}

// ── 构建器版本一致性（层 2 dist 新鲜度第二道锚点，2026-12-24）──────────────────
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-builder-"));
  try {
    const mkPkg = (name) => {
      const pkgDir = path.join(tmp, "provider", name);
      fs.mkdirSync(path.join(pkgDir, "src"), { recursive: true });
      fs.mkdirSync(path.join(pkgDir, "dist"), { recursive: true });
      fs.writeFileSync(path.join(pkgDir, "package.json"), "{}");
      return pkgDir;
    };
    const writeLocalEsbuild = (dir, version) => {
      const dirPath = path.join(dir, "esbuild");
      fs.mkdirSync(dirPath, { recursive: true });
      fs.writeFileSync(path.join(dirPath, "package.json"), JSON.stringify({ name: "esbuild", version }));
    };
    // hoist 布局：esbuild 不在 provider/<pkg>/node_modules，而在仓库根 tmp/node_modules——必须也能解析
    writeLocalEsbuild(path.join(tmp, "node_modules"), "0.25.12");
    const sha = (s) => createHash("sha256").update(Buffer.from(String(s), "utf8")).digest("hex");

    const pMatch = mkPkg("bmatch");
    fs.writeFileSync(path.join(pMatch, "src", "index.js"), "src");
    fs.writeFileSync(path.join(pMatch, "dist", "index.js"), `// kilo-build: src-sha256=${sha("src")}\n// kilo-build: esbuild=0.25.12\ndist`);
    const rMatch = distStaleOf(tmp, "bmatch", ["index.js"]);
    t("builder：dist 构建器版本与本地（hoist 布局）一致 → fresh", () => rMatch.stale === false && rMatch.fingerprint === "match");

    const pDiff = mkPkg("bdiff");
    fs.writeFileSync(path.join(pDiff, "src", "index.js"), "src");
    fs.writeFileSync(path.join(pDiff, "dist", "index.js"), `// kilo-build: src-sha256=${sha("src")}\n// kilo-build: esbuild=0.19.0\r\ndist`);
    const rDiff = distStaleOf(tmp, "bdiff", ["index.js"]);
    t("builder：dist 构建器版本与本地不同（含 CRLF 行尾）→ stale（fingerprint=builder）",
      () => rDiff.stale === true && rDiff.fingerprint === "builder" && rDiff.builder.recorded === "0.19.0" && rDiff.builder.local === "0.25.12");

    const pLegacy = mkPkg("blegacy");
    fs.writeFileSync(path.join(pLegacy, "src", "index.js"), "src");
    fs.writeFileSync(path.join(pLegacy, "dist", "index.js"), `// kilo-build: src-sha256=${sha("src")}\ndist`);
    t("builder：旧版产物缺第 2 行 → 维持 src 指纹原判（不误报）", () => distStaleOf(tmp, "blegacy", ["index.js"]).stale === false);

    const pUnk = mkPkg("bunknown");
    fs.writeFileSync(path.join(pUnk, "src", "index.js"), "src");
    fs.writeFileSync(path.join(pUnk, "dist", "index.js"), `// kilo-build: src-sha256=${sha("src")}\n// kilo-build: esbuild=unknown\ndist`);
    t("builder：esbuild=unknown → 不误报", () => distStaleOf(tmp, "bunknown", ["index.js"]).stale === false);

    // 本地 esbuild 不可解析：独立临时根（不在 tmp 下，向上也找不到 node_modules）→ fail-open 不判 stale
    const isoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qg-iso-"));
    try {
      const isoPkg = path.join(isoRoot, "provider", "iso");
      fs.mkdirSync(path.join(isoPkg, "src"), { recursive: true });
      fs.mkdirSync(path.join(isoPkg, "dist"), { recursive: true });
      fs.writeFileSync(path.join(isoPkg, "src", "index.js"), "src");
      fs.writeFileSync(path.join(isoPkg, "dist", "index.js"), `// kilo-build: src-sha256=${sha("src")}\n// kilo-build: esbuild=0.19.0\ndist`);
      t("builder：本地 esbuild 不可解析 → fail-open 不误报", () => distStaleOf(isoRoot, "iso", ["index.js"]).stale === false);
    } finally {
      fs.rmSync(isoRoot, { recursive: true, force: true });
    }

    t("builderMismatchOf 纯函数：非对象/空数组不抛错", () => builderMismatchOf(null, pDiff) === null && builderMismatchOf([], pDiff) === null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ── 门禁持久化计数（noteGateStats / recordDegradation 分类与去重，2026-12-24）─────
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qg-stats-"));
  const prevEnv = process.env.KILO_GATE_STATS_FILE;
  try {
    const statsFile = path.join(tmp, "nested", "gate-stats.json");
    process.env.KILO_GATE_STATS_FILE = statsFile;
    t("gateStatsPath 读取注入的 KILO_GATE_STATS_FILE", () => gateStatsPath() === statsFile);
    t("gateStatsPath：无覆盖且 DATA_DIR 为空返回空串（不写相对 cwd 路径）", () => gateStatsPath({}, "") === "");
    t("gateStatsPath：KILO_GATE_STATS_FILE 优先于 dataDir", () => gateStatsPath({ KILO_GATE_STATS_FILE: "X" }, "") === "X");
    noteGateStats({ reviewRoundsTotal: 1, reviewRoundMax: 1 }, statsFile);
    noteGateStats({ reviewRoundsTotal: 1, reviewRoundMax: 2 }, statsFile);
    const g1 = JSON.parse(fs.readFileSync(statsFile, "utf8"));
    t("noteGateStats：rounds 累加且 reviewRoundMax 取最大（不取和）",
      () => g1.reviewRoundsTotal === 2 && g1.reviewRoundMax === 2 && typeof g1.updatedAt === "string");

    // 坏 JSON 不抛错且恢复为合法 JSON，数值字段被污染时归零重算
    fs.writeFileSync(statsFile, "{ broken json");
    noteGateStats({ degradations: 2 }, statsFile);
    const g2 = JSON.parse(fs.readFileSync(statsFile, "utf8"));
    t("noteGateStats：坏 JSON 自恢复，已有 rounds 归零但本次增量保留", () => g2.degradations === 2 && g2.reviewRoundsTotal === 0);

    // recordDegradation 已按 entry 去重 → 同会话同一事件只计一次
    const s = { degradations: [] };
    recordDegradation(s, "验证显式跳过（verify-skipped）", "原因见命令记录");
    recordDegradation(s, "验证显式跳过（verify-skipped）", "原因见命令记录");
    recordDegradation(s, "残余风险显式接受（review-accepted）（残余项已沉淀项目记忆 Open Questions）", "fix");
    const g3 = JSON.parse(fs.readFileSync(statsFile, "utf8"));
    t("recordDegradation：重复降级不重复计数；verifySkips=1、reviewAccepts=1、degradations 增量=2",
      () => g3.verifySkips === 1 && g3.reviewAccepts === 1 && g3.degradations === 4); // 2(上方) + 2(新入账)

    // 不可写路径不抛错（指向已存在目录 → writeFileSync/rename 必失败，fail-open）
    const dirTarget = path.join(tmp, "target-dir");
    fs.mkdirSync(dirTarget, { recursive: true });
    let threw = false;
    try { noteGateStats({ degradations: 1 }, dirTarget); } catch { threw = true; }
    t("noteGateStats：目标为目录（写失败）不抛错（fail-open）", () => threw === false);
  } finally {
    if (prevEnv === undefined) delete process.env.KILO_GATE_STATS_FILE;
    else process.env.KILO_GATE_STATS_FILE = prevEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ── D3：KILO_QG_DISABLE 在 12s error 复检 timer 回调内同样生效（源码契约）──
{
  const src = fs.readFileSync(path.join(ROOT, "plugin", "quality-gate.ts"), "utf8");
  const m = src.match(/const t = setTimeout\(\(\) => \{[\s\S]{0,260}?EXIT_ERROR_SETTLE_MS\);/);
  t("D3：error 延迟复检回调先判 qgDisabled()（禁用后不补跑出口检查）",
    () => !!m && /s1\.exitCheckTimer = null;\s*if \(qgDisabled\(\)\) return;/.test(m[0]));
  const guards = src.match(/if \(qgDisabled\(\)\) return;/g) ?? [];
  t("D3：更多禁用守卫（diagTimer/出口入口/promptAsync 前/after 等待窗）均先判 qgDisabled()",
    () => /s\.diagTimer = null;\s*if \(qgDisabled\(\)\) return;/.test(src)
      && /async function exitGateCheck\(sid\)[\s\S]{0,120}?if \(qgDisabled\(\)\) return;/.test(src)
      && /if \(qgDisabled\(\)\) return;[^\n]*\n[\s\S]{0,400}?await client\.session\.promptAsync/.test(src)
      && guards.length >= 8);
  t("D3：层 3 自动审查阈值源码为 ≥8 代码文件（isComplexDelivery→riskTierOf）",
    () => /function riskTierOf\(s, codeEdits\) \{[^\n]*>= 8 \? "critical" : "routine"/.test(src)
      && /function isComplexDelivery\(s, codeEdits\) \{ return riskTierOf\(s, codeEdits\) === "critical"; \}/.test(src)
      && !/>=\s*3\b/.test(src.slice(src.indexOf("function riskTierOf("), src.indexOf("function riskTierOf(") + 260)));
}

// ── 第 10 轮查漏补缺（2026-12-28）：跨项目根路径状态隔离（进程级缓存按根分桶）──
{
  const src10 = fs.readFileSync(path.join(ROOT, "plugin", "quality-gate.ts"), "utf8");
  const { stateKeyOf } = mod._export ?? {};
  t("第10轮：stateKeyOf 经 _export 暴露", () => typeof stateKeyOf === "function");
  if (typeof stateKeyOf === "function") {
    const rA = path.join(ROOT, "a"), rB = path.join(ROOT, "b");
    t("第10轮：stateKeyOf 同根归一（尾部分隔符/. 等价）", () => stateKeyOf("probe:tsc", rA) === stateKeyOf("probe:tsc", rA + path.sep + "."));
    t("第10轮：stateKeyOf 不同根隔离", () => stateKeyOf("probe:tsc", rA) !== stateKeyOf("probe:tsc", rB));
    t("第10轮：stateKeyOf 不同状态名隔离", () => stateKeyOf("probe:tsc", rA) !== stateKeyOf("tsbuildinfo", rA));
  }
  t("第10轮：进程级缓存按根分桶（4 个 Map 声明）", () => ["probeByRoot", "tscInFlightByRoot", "tscIncrementalOkByRoot", "tsbuildInfoPathByRoot"].every((n) => src10.includes(`const ${n} = new Map();`)));
  t("第10轮：分桶读写一律经 stateKeyOf 键", () => ["probeByRoot.has(key)", "probeByRoot.set(key, ok)", "tsbuildInfoPathByRoot.set(key, p)", "tscInFlightByRoot.set(flightKey, p)", "tscIncrementalOkByRoot.set(incKey, false)"].every((s) => src10.includes(s)));
  t("第10轮：hook 调用点用工厂闭包 directory || projectRoot", () => src10.includes("scheduleDiags(s, directory || projectRoot)") && src10.includes("flushDiags(s, directory || projectRoot)") && src10.includes("reviewSubject(directory || projectRoot, s, editedList, userAsks, subjectOut)") && (src10.match(/directory \|\| projectRoot/g) ?? []).length >= 8);
  t("第10轮：记忆/诊断不再回落模块级 projectRoot", () => !src10.includes("memoryRootFor(projectRoot)") && !src10.includes("staticDiagnose(files[i], projectRoot"));
}

// ── 巨石行数护栏（2026-12-24）────────────────────────────────────────────────
// 口径：按 "\n" 切分后的长度（CRLF 的 \r 随上一行保留、末行换行符额外产生末尾空段，规则固定即可复现）；
// 基线为落地当日实测行数，硬顶 = 基线 +15% 取整。超限处理流程：优先抽出独立模块/拆测试文件，
// 确属必要增长时在人工确认后上调 CEILING 常量并在本注释记录理由。禁止运行时动态改基线（基线漂移失效）。
// 2026-12-30 人工确认上调 quality-gate.ts max 4939→5000（base 不变）：O(n) pipefail/echo 状态预计算净增 ~25 行核心逻辑。
const LINE_CEILINGS = [
  { file: path.join(ROOT, "plugin", "quality-gate.ts"), base: 4294, max: 5000 },
  { file: path.join(ROOT, "scripts", "test-quality-gate.mjs"), base: 3996, max: 4596 },
];
for (const { file, base, max } of LINE_CEILINGS) {
  const lines = fs.readFileSync(file, "utf8").split("\n").length;
  t(`行数护栏：${path.basename(file)} ${lines} 行 ≤ ${max}（基线 ${base}）`, () => lines <= max);
}

// ── 第 11 轮查漏补缺（2026-12-29）：todo 锚点剥离 + 系统临时目录豁免 ──
{
  const prevCfgDir = process.env.KILO_CONFIG_DIR;
  process.env.KILO_CONFIG_DIR = path.join(ROOT, "qg-cfg-test"); // 非临时目录：隔离宿主 env 对临时探针用例的干扰
  try {
    const poolHit = "bash: node scripts/test-quality-gate.mjs\nedit plugin/quality-gate.ts";
    t("第11轮：带 QG 锚点的纯中文 todo 不再误报无痕迹",
      () => auditTodos([], [{ content: "__KILO_QG_TODO_ANCHOR__ 修复门禁误报", status: "completed" }], poolHit).length === 0);
    t("第11轮：剥离锚点后含 ASCII 的 todo 仍审计（不放大漏报）",
      () => auditTodos([], [{ content: "__KILO_COMPACT_ANCHOR__ 修复 quality-gate.ts 误报", status: "completed" }], "无关证据").length === 1);
    t("第11轮：未知 __KILO_X__ 锚点不被剥离（白名单防伪造 fail-open）",
      () => auditTodos([], [{ content: "__KILO_FAKE__ 修复门禁误报", status: "completed" }], "无关证据").length === 1);
    t("第11轮：系统临时目录探针不触发层2 验证新鲜度记账",
      () => isVerifyTrackedFile(path.join(os.tmpdir(), "kilo", "perm-sim.cjs")) === false);
    t("第11轮：仓库内代码文件仍触发层2 记账",
      () => isVerifyTrackedFile(path.join(ROOT, "plugin", "quality-gate.ts")) === true);
    t("第11轮：部署目录（非临时）代码文件仍触发层2 记账",
      () => isVerifyTrackedFile(path.join(os.homedir(), ".config", "kilo", "plugin", "x.ts")) === true);
    t("第11轮：非代码后缀不受临时目录规则影响",
      () => isVerifyTrackedFile(path.join(os.tmpdir(), "kilo", "note.md")) === false && isVerifyTrackedFile(path.join(ROOT, "README.md")) === false);
    process.env.KILO_CONFIG_DIR = path.join(os.tmpdir(), "kilo-deploy");
    t("第11轮：部署目录位于临时目录内仍记账（层3 必修负测）",
      () => isVerifyTrackedFile(path.join(os.tmpdir(), "kilo-deploy", "plugin", "x.ts")) === true);
  } finally {
    if (prevCfgDir === undefined) delete process.env.KILO_CONFIG_DIR;
    else process.env.KILO_CONFIG_DIR = prevCfgDir;
  }
}

fs.rmSync(testDataHome, { recursive: true, force: true });
console.log(`\n${fail === 0 ? "✅" : "❌"} quality-gate 回归：${pass} 通过 / ${fail} 失败`);
if (fail > 0) console.log(`失败用例：\n  - ${failed.join("\n  - ")}`);
process.exitCode = fail === 0 ? 0 : 1;
