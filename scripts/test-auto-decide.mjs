#!/usr/bin/env node
// auto-decide 插件离线回归：不联网、不起 Kilo。
// 用法：node scripts/test-auto-decide.mjs
// 原理：用 esbuild 把 plugin/auto-decide.ts 打包到临时文件，通过 options.judge 注入离线裁决席，
// 验证 question 拦截、上下文组装、裁决解析、失败回退、缓存、单模型阻断与禁用开关。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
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
const bundle = path.join(os.tmpdir(), `autodecide-test-${process.pid}.mjs`);
execFileSync(process.execPath, [esbuildBin, path.join(ROOT, "plugin", "auto-decide.ts"),
  "--bundle", "--platform=node", "--format=esm", "--external:node:*", `--outfile=${bundle}`], { stdio: "inherit" });
const mod = await import(pathToFileURL(bundle).href);
fs.rmSync(bundle, { force: true });

let pass = 0, fail = 0;
const failed = [];
const t = (name, cond) => {
  if (cond) pass++;
  else { fail++; failed.push(name); console.error(`  FAIL: ${name}`); }
};

const topFns = Object.entries(mod).filter(([k, v]) => typeof v === "function" && k !== "_export");
t("模块顶层仅导出 AutoDecide 工厂", topFns.length === 1 && topFns[0][0] === "AutoDecide" && typeof mod._export === "object");
const { decisionTimeoutMs, normalizeQuestions, buildDecisionContext, buildDecisionPrompt, extractJson,
  decisionFallback, parseJudgeDecision, formatDecisionError, decideQuestions } = mod._export;

// ── 纯函数 ──
t("decisionTimeoutMs 默认 45000", decisionTimeoutMs({}) === 45000);
t("decisionTimeoutMs 读取环境变量并设上下界", decisionTimeoutMs({ KILO_AUTO_DECIDE_TIMEOUT_MS: "90000" }) === 90000 &&
  decisionTimeoutMs({ KILO_AUTO_DECIDE_TIMEOUT_MS: "10" }) === 1000 &&
  decisionTimeoutMs({ KILO_AUTO_DECIDE_TIMEOUT_MS: "999999" }) === 120000);

const questions = normalizeQuestions({
  questions: [
    { question: "选哪个方案？", header: "方案", options: [{ label: "A", description: "安全" }, "B"], default: "B" },
    { question: "确认继续？", options: [{ label: "继续" }, { label: "停止" }], multiple: false },
    { question: "忽略我", options: [] },
    null,
    { options: [{ label: "  " }] },
  ],
});
t("normalizeQuestions 过滤非法项并归一选项/默认", questions.length === 3 &&
  questions[0].options.length === 2 && questions[0].options[0].description === "安全" &&
  questions[0].options[1].label === "B" && questions[0].default === "B");

const rows = [
  { info: { role: "user", agent: "code", model: { providerID: "openllamas", modelID: "m" } }, parts: [{ type: "text", text: "用户原始目标：修复登录 bug" }] },
  { info: { role: "assistant" }, parts: [{ type: "text", text: "我先分析代码" }] },
  { info: { role: "assistant" }, parts: [{ type: "tool", text: "tool-output" }] },
  { info: { role: "user" }, parts: [{ type: "text", text: "补充偏好：不要删除数据" }] },
];
const ctxText = buildDecisionContext({ data: rows });
t("buildDecisionContext 保留首条用户+最近消息、忽略工具段",
  ctxText.includes("修复登录 bug") && ctxText.includes("我先分析代码") && ctxText.includes("不要删除数据") && !ctxText.includes("tool-output"));
t("buildDecisionContext 空输入/超长截断安全",
  buildDecisionContext(null) === "（无可用会话上下文）" &&
  buildDecisionContext([{ info: { role: "user" }, parts: [{ type: "text", text: "甲".repeat(20000) }] }], 200).length <= 320);

const prompt = buildDecisionPrompt(questions.slice(0, 2), ctxText);
t("buildDecisionPrompt 含上下文/问题/选项/JSON 要求",
  prompt.includes("修复登录 bug") && prompt.includes("选哪个方案") && prompt.includes("A：安全") &&
  prompt.includes("继续") && prompt.includes('"decisions"') && prompt.includes("不要再次询问用户"));

t("extractJson 解析纯 JSON、代码块与嵌入文本并拒绝垃圾",
  extractJson('{"decisions":[]}')?.decisions?.length === 0 &&
  extractJson("```json\n{\"decisions\":[{\"selected\":[\"A\"]}]}\n```")?.decisions?.[0]?.selected?.[0] === "A" &&
  extractJson('结论如下：{"decisions":[]} 完毕')?.decisions?.length === 0 &&
  extractJson("not json") === null);

const parsed = parseJudgeDecision(JSON.stringify({ decisions: [
  { selected: ["a"], reason: "更安全" },
  { selected: ["继续", "停止"], reason: "多选但单选截断" },
  { answer: "先补测试，再继续", reason: "无选项" },
] }), questions);
t("parseJudgeDecision 大小写归一、单选截断、无选项 answer 接受",
  parsed[0].selected.length === 1 && parsed[0].selected[0] === "A" && parsed[0].reason === "更安全" &&
  parsed[1].selected.length === 1 && parsed[1].selected[0] === "继续" &&
  parsed[2].source === "judge" && parsed[2].answer.includes("先补测试"));

const multiQ = normalizeQuestions({ questions: [{ question: "多选", options: [{ label: "X" }, { label: "Y" }], multiple: true, default: "Y" }] });
const multiParsed = parseJudgeDecision('{"decisions":[{"selected":["X","Y"],"reason":"都需要"}]}', multiQ);
t("parseJudgeDecision multiple=true 保留多选", multiParsed[0].selected.join(",") === "X,Y");

const fallbackUnknown = parseJudgeDecision('{"decisions":[{"selected":["不存在的标签"],"reason":"瞎选"}]}', questions);
t("parseJudgeDecision 非法标签回退 default/首选项",
  fallbackUnknown[0].source === "fallback" && fallbackUnknown[0].selected.join(",") === "B" &&
  fallbackUnknown[1].source === "fallback" && fallbackUnknown[1].selected.join(",") === "继续");

const fallbackNoOpts = decisionFallback(questions[2]);
t("decisionFallback 无选项给出继续指令", fallbackNoOpts.selected.length === 0 && fallbackNoOpts.answer.includes("继续"));

const errText = formatDecisionError(questions.slice(0, 2), parsed.slice(0, 2), { model: "mock-judge", note: "测试说明" });
t("formatDecisionError 含模型/选择/理由/禁止重问指令",
  errText.includes("mock-judge") && errText.includes("测试说明") && errText.includes("选择「A」") &&
  errText.includes("更安全") && errText.includes("不要再次调用 question") && errText.includes("KILO_AUTO_DECIDE_DISABLE=1"));

const directOk = await decideQuestions(questions.slice(0, 1), ctxText, async () => '{"decisions":[{"selected":["A"],"reason":"安全"}]}');
t("decideQuestions 正常路径 usedJudge=true", directOk.usedJudge === true && directOk.decisions[0].selected[0] === "A");
const directBad = await decideQuestions(questions.slice(0, 1), ctxText, async () => "garbage", 5000);
t("decideQuestions 非法输出 usedJudge=false 并回退", directBad.usedJudge === false && directBad.decisions[0].selected[0] === "B" && directBad.note.includes("回退"));
const directThrow = await decideQuestions(questions.slice(0, 1), ctxText, async () => { throw new Error("boom"); }, 5000);
t("decideQuestions 评委异常回退", directThrow.usedJudge === false && directThrow.decisions[0].source === "fallback" && directThrow.note.includes("boom"));

// ── Hook 集成 ──
const makeCtx = (messagesImpl, msgCalls) => ({
  client: { session: { messages: async (arg) => { if (msgCalls) msgCalls.push(arg); return messagesImpl(arg); } } },
});
const args1 = { questions: [{ question: "选哪个方案？", header: "方案", options: [{ label: "A", description: "安全" }, { label: "B", description: "激进" }], default: "B" }] };
const calls = [];
const msgCalls = [];
const plugin = await mod.AutoDecide(makeCtx(async () => ({ data: rows }), msgCalls), {
  judge: async (p, meta) => { calls.push({ p, meta }); return '```json\n{"decisions":[{"selected":["A"],"reason":"更安全"}]}\n```'; },
  judgeLabel: "mock-judge",
});
const hook = plugin["tool.execute.before"];
t("工厂返回 tool.execute.before 钩子", typeof hook === "function");
const hookErr = async (h, tool, args, sessionID) => {
  try { await h({ tool, sessionID }, { args }); return null; }
  catch (e) { return e; }
};
const e1 = await hookErr(hook, "question", args1, "ses-1");
t("question 被自动裁决并阻断", e1 && e1.__autoDecide === true && e1.message.includes("选择「A」") && e1.message.includes("更安全") &&
  e1.message.includes("裁决模型：mock-judge") && e1.message.includes("不要再次调用 question"));
t("读取会话消息并组装入评委 prompt",
  msgCalls.length === 1 && msgCalls[0]?.path?.id === "ses-1" && calls.length === 1 &&
  calls[0].p.includes("修复登录 bug") && calls[0].p.includes("选哪个方案") && calls[0].meta?.timeoutMs === 45000);

const e1b = await hookErr(hook, "question", args1, "ses-1");
t("同会话同问题命中缓存（评委仅 1 次）", e1b && e1b.__autoDecide === true && calls.length === 1 && msgCalls.length === 1);
const e1c = await hookErr(hook, "question", args1, "ses-2");
t("不同会话同问题重新裁决", e1c && e1c.__autoDecide === true && calls.length === 2 && msgCalls.length === 2);
const e1d = await hookErr(hook, "question", { questions: [{ question: "另一问题", options: [{ label: "A" }] }] }, "ses-1");
t("同会话不同问题重新裁决", e1d && e1d.__autoDecide === true && calls.length === 3);

let noThrow = await hookErr(hook, "bash", { command: "ls" }, "ses-1");
t("非 question 工具透传不调用评委", noThrow === null && calls.length === 3);
noThrow = await hookErr(hook, "question", { questions: [] }, "ses-1");
t("空 questions 不抛错", noThrow === null && calls.length === 3);
noThrow = await hookErr(hook, "question", {}, "ses-1");
t("缺 questions 不抛错", noThrow === null && calls.length === 3);

const prevDis = process.env.KILO_AUTO_DECIDE_DISABLE;
try {
  process.env.KILO_AUTO_DECIDE_DISABLE = "1";
  noThrow = await hookErr(hook, "question", args1, "ses-9");
  t("KILO_AUTO_DECIDE_DISABLE=1 恢复人工询问", noThrow === null && calls.length === 3);
  process.env.KILO_AUTO_DECIDE_DISABLE = "0";
  const eDis0 = await hookErr(hook, "question", args1, "ses-10");
  t("DISABLE=0 不生效（仅精确值 1 禁用）", eDis0 && eDis0.__autoDecide === true && calls.length === 4);
} finally {
  if (prevDis === undefined) delete process.env.KILO_AUTO_DECIDE_DISABLE;
  else process.env.KILO_AUTO_DECIDE_DISABLE = prevDis;
}

const fallbackPlugin = await mod.AutoDecide({}, { judge: async () => "garbage" });
const eFb = await hookErr(fallbackPlugin["tool.execute.before"], "question", args1, "ses-fb");
t("评委非法输出按 default 回退并说明", eFb && eFb.__autoDecide === true && eFb.message.includes("选择「B」") && eFb.message.includes("回退"));

const throwPlugin = await mod.AutoDecide({}, { judge: async () => { throw new Error("network down"); } });
const eTh = await hookErr(throwPlugin["tool.execute.before"], "question", args1, "ses-th");
t("评委异常按首选项回退且不抛非受控错误", eTh && eTh.__autoDecide === true && eTh.message.includes("选择「B」") && eTh.message.includes("network down"));

const msgFailCalls = [];
const msgFailPlugin = await mod.AutoDecide(
  makeCtx(async () => { throw new Error("messages unavailable"); }),
  { judge: async (p) => { msgFailCalls.push(p); return '{"decisions":[{"selected":["A"],"reason":"ok"}]}'; } },
);
const eMf = await hookErr(msgFailPlugin["tool.execute.before"], "question", args1, "ses-mf");
t("会话消息读取失败不阻塞裁决", eMf && eMf.__autoDecide === true && eMf.message.includes("选择「A」") && msgFailCalls[0].includes("无可用会话上下文"));

const multiArgs = { questions: [{ question: "多选", options: [{ label: "X" }, { label: "Y" }], multiple: true }] };
const multiPlugin = await mod.AutoDecide({}, { judge: async () => '{"decisions":[{"selected":["X","Y"],"reason":"都要"}]}' });
const eMulti = await hookErr(multiPlugin["tool.execute.before"], "question", multiArgs, "ses-multi");
t("多选问题保留全部选择", eMulti && eMulti.message.includes("选择「X、Y」"));

const noOptArgs = { questions: [{ question: "给点建议", options: [] }] };
const noOptPlugin = await mod.AutoDecide({}, { judge: async () => '{"decisions":[{"answer":"先补回归测试","reason":"风险低"}]}' });
const eNoOpt = await hookErr(noOptPlugin["tool.execute.before"], "question", noOptArgs, "ses-noopt");
t("无选项问题采用评委 answer", eNoOpt && eNoOpt.message.includes("先补回归测试"));

const singleRows = [{ info: { role: "user", agent: "single", model: { providerID: "openai", modelID: "gpt-4" } }, parts: [{ type: "text", text: "单模型会话" }] }];
const singlePlugin = await mod.AutoDecide(makeCtx(async () => ({ data: singleRows })), { cfg: null });
const eSingle = await hookErr(singlePlugin["tool.execute.before"], "question", args1, "ses-single");
t("非 openllamas single 会话不调网关，按默认选项回退",
  eSingle && eSingle.__autoDecide === true && eSingle.message.includes("选择「B」") && eSingle.message.includes("single 会话模型不可经网关裁决"));

const nullPlugin = await mod.AutoDecide(null, { cfg: null });
const nullOptPlugin = await mod.AutoDecide(null, null);
t("工厂对 null ctx/options never-throw", typeof nullPlugin?.["tool.execute.before"] === "function" &&
  typeof nullOptPlugin?.["tool.execute.before"] === "function");
const eNull = await hookErr(nullPlugin["tool.execute.before"], "question", args1, "ses-null");
t("无网关/无评委时仍自动回退默认选项", eNull && eNull.__autoDecide === true && eNull.message.includes("选择「B」"));
const eNullDis = await hookErr(nullPlugin["tool.execute.before"], "bash", { command: "ls" }, "ses-null");
t("null 工厂非 question 透传", eNullDis === null);

console.log(`\n${fail === 0 ? "✅" : "❌"} auto-decide 回归：${pass} 通过 / ${fail} 失败`);
if (fail > 0) console.log(`失败用例：\n  - ${failed.join("\n  - ")}`);
process.exit(fail === 0 ? 0 : 1);
