#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { _export } from "./single-model.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const {
  applySingleModelConfig,
  validatePinnedConfig,
  normalizeModelId,
  singleModelOfOptions,
} = _export;

const base = {
  model: "openllamas/deepseek-v4.1-flash-1017",
  small_model: "openllamas/minimax-m3.1-flash",
  subagent_model: "openllamas/deepseek-v4.1-flash-1017",
  memory_model: "openllamas/minimax-m3.1-flash",
  default_agent: "code",
  enabled_providers: ["openllamas", "anthropic"],
  instructions: ["INSTRUCTIONS.md", "GLOBAL-NOTES.md"],
  skills: { paths: ["skills"] },
  permission: { bash: "allow", task: "allow", skill: "allow", kilo_memory_recall: "allow" },
  compaction: { auto: true, prune: true },
  experimental: { task_model_selection: true },
  agent: {
    code: { model: "openllamas/deepseek-v4.1-flash-1017", variant: "high" },
    plan: { model: "openllamas/kimi-k3.1-pro", variant: "max" },
    general: { model: "openllamas/deepseek-v4.1-flash-1017", variant: "max" },
    compaction: { model: "openllamas/deepseek-v4.1-flash-1017", variant: "max" },
  },
  provider: {
    openllamas: {
      options: {
        baseURL: "https://example.invalid/v1",
        failover: { chain: { models: ["minimax-m3.1-flash", "glm-5.3-flash"] } },
        moa: { references: ["minimax-m3.1-flash"], aggregator: "kimi-k3.1-pro", aggregator_fallbacks: ["glm-5.3-flash"] },
        dual_review: {
          positive: "minimax-m3.1-flash",
          negative: "glm-5.3-flash",
          aggregator: "kimi-k3.1-pro",
          positive_fallbacks: ["glm-5.3-flash"],
          negative_fallbacks: ["kimi-k3.1-pro"],
          aggregator_fallbacks: ["deepseek-v4.1-flash-1017"],
          boundary: "deepseek-v4.1-flash-1017",
          boundary_fallbacks: ["glm-5.3-flash"],
          boundary_effort: "high",
          boundary_timeout_ms: 60000,
        },
      },
      models: {
        "deepseek-v4.1-flash-1017": {
          reasoning: true,
          variants: { low: { reasoningEffort: "low" }, high: { reasoningEffort: "high" } },
        },
        "kimi-k3.1-pro": {
          reasoning: true,
          variants: { low: { reasoningEffort: "low" }, max: { reasoningEffort: "max" } },
        },
      },
    },
  },
};

const out = applySingleModelConfig(base, { model: "kimi-k3.1-pro", variant: "max" });
assert.equal(out.model, "openllamas/kimi-k3.1-pro");
assert.equal(out.small_model, "openllamas/kimi-k3.1-pro");
assert.equal(out.subagent_model, "openllamas/kimi-k3.1-pro");
assert.equal(out.memory_model, "openllamas/kimi-k3.1-pro");
assert.equal(out.default_agent, "single");
assert.deepEqual(out.enabled_providers, ["openllamas"]);
assert.deepEqual(out.instructions, []);
// skills 形状不变式（2026-11-02 三模型审查必修项）：Kilo 的配置 schema 里 skills 是
// 对象 {paths:[...]}，改成数组会破坏形状不变式，可能导致整份配置被拒载（启动失败）。
assert.equal(Array.isArray(out.skills), false, "skills 不得被改成数组");
assert.deepEqual(out.skills.paths, [], "skills.paths 必须清空");
for (const name of ["task", "moa", "agent_manager", "skill", "kilo_memory_save", "kilo_memory_recall"]) {
  assert.equal(out.permission[name], "deny");
}
for (const name of ["mem_add", "mem_search", "mem_get", "mem_cite", "mem_flag"]) {
  assert.equal(out.permission[name], "deny");
}
for (const name of ["dual_review", "todowrite", "todoread", "goal", "goal_report"]) {
  assert.equal(out.permission[name], undefined, `质量闭环工具不得被全局禁用：${name}`);
}
assert.equal(out.compaction.auto, true);
assert.equal(out.compaction.prune, true);
assert.equal(out.experimental.task_model_selection, false);
for (const [name, agent] of Object.entries(out.agent)) {
  assert.equal(agent.model, "openllamas/kimi-k3.1-pro");
  assert.equal(agent.variant, name === "compaction" ? "low" : "max");
}
assert.equal(out.agent.plan.mode, "subagent");
assert.equal(out.agent.plan.hidden, true);
assert.equal(out.agent.general.mode, "subagent");
assert.equal(out.agent.general.hidden, true);
for (const name of ["ask", "code", "compaction", "debug", "explore", "general", "orchestrator", "plan", "summary", "title", "verify"]) {
  assert.equal(out.agent[name].mode, "subagent", `非 single agent 未降级：${name}`);
  assert.equal(out.agent[name].hidden, true, `非 single agent 未隐藏：${name}`);
}
assert.equal(out.agent.single.mode, "primary");
for (const name of ["task", "moa", "agent_manager", "skill", "kilo_memory_save", "kilo_memory_recall", "mem_add", "mem_search", "mem_get", "mem_cite", "mem_flag"]) {
  assert.equal(out.agent.single.permission[name], "deny");
}
for (const name of ["dual_review", "todowrite", "todoread", "goal", "goal_report"]) {
  assert.equal(out.agent.single.permission[name], undefined, `single 质量闭环工具不得被禁用：${name}`);
}
// 历史部署配置迁移：旧版 enter 写下的 deny 必须在再次 enter 时被清除，
// 否则升级后 single 仍会绕过 todo/质量门禁。
{
  const old = structuredClone(base);
  old.permission = { ...(old.permission ?? {}), todowrite: "deny", dual_review: "deny", goal: "deny" };
  old.agent = { ...old.agent, single: { mode: "primary", permission: { todowrite: "deny", dual_review: "deny" } } };
  const migrated = applySingleModelConfig(old, { model: "kimi-k3.1-pro", variant: "max" });
  for (const name of ["dual_review", "todowrite", "goal"]) {
    assert.equal(migrated.permission[name], undefined, `历史全局 deny 未清除：${name}`);
  }
  for (const name of ["dual_review", "todowrite"]) {
    assert.equal(migrated.agent.single.permission[name], undefined, `历史 single deny 未清除：${name}`);
  }
}
assert.equal(out.provider.openllamas.options.singleModel, "kimi-k3.1-pro");
assert.deepEqual(out.provider.openllamas.options.failover.chain.models, []);
assert.equal(out.provider.openllamas.options.reasoningGate, false);
assert.deepEqual(out.provider.openllamas.options.moa.references, ["kimi-k3.1-pro"]);
assert.equal(out.provider.openllamas.options.moa.aggregator, "kimi-k3.1-pro");
assert.deepEqual(out.provider.openllamas.options.moa.aggregator_fallbacks, []);
assert.equal(out.provider.openllamas.options.dual_review.positive, "kimi-k3.1-pro");
assert.equal(out.provider.openllamas.options.dual_review.negative, "kimi-k3.1-pro");
assert.equal(out.provider.openllamas.options.dual_review.aggregator, "kimi-k3.1-pro");
assert.deepEqual(out.provider.openllamas.options.dual_review.positive_fallbacks, []);
assert.deepEqual(out.provider.openllamas.options.dual_review.negative_fallbacks, []);
assert.deepEqual(out.provider.openllamas.options.dual_review.aggregator_fallbacks, []);
// 严格档必须关闭 boundary 席（保持 3 次调用），且注册表收敛后不得留下悬空模型引用。
{
  const drOut = out.provider.openllamas.options.dual_review;
  assert.equal(drOut.boundary, "", "boundary 必须清空");
  assert.deepEqual(drOut.boundary_fallbacks, [], "boundary_fallbacks 必须清空");
  const registered = new Set(Object.keys(out.provider.openllamas.models));
  const refs = [drOut.positive, drOut.negative, drOut.aggregator, drOut.boundary].filter(Boolean);
  for (const key of ["positive_fallbacks", "negative_fallbacks", "aggregator_fallbacks", "boundary_fallbacks"]) {
    if (Array.isArray(drOut[key])) refs.push(...drOut[key]);
  }
  for (const ref of refs) assert.ok(registered.has(ref), `dual_review 存在悬空模型引用：${ref}`);
  assert.doesNotMatch(JSON.stringify(drOut), /deepseek-v4\.1-flash-1017|glm-5\.3-flash|minimax/,
    "严格档 dual_review 不得残留非目标模型");
}
assert.deepEqual(Object.keys(out.provider.openllamas.models), ["kimi-k3.1-pro"]);
assert.deepEqual(Object.keys(out.provider.openllamas.models["kimi-k3.1-pro"].variants), ["max", "low"]);
assert.equal(base.model, "openllamas/deepseek-v4.1-flash-1017");
assert.equal(base.agent.code.variant, "high");
assert.equal(validatePinnedConfig(out, { model: "kimi-k3.1-pro", variant: "max" }), true);

const noVariant = applySingleModelConfig(base, { model: "kimi-k3.1-pro" });
assert.equal(noVariant.agent.code.variant, undefined);
assert.equal(noVariant.agent.single.variant, undefined);
assert.deepEqual(Object.keys(noVariant.provider.openllamas.models["kimi-k3.1-pro"].variants), ["low"]);

const minimal = {
  provider: { openllamas: { options: {}, models: { "kimi-k3.1-pro": { variants: { max: { reasoningEffort: "max" }, low: { reasoningEffort: "low" } } } } } },
};
const minimalOut = applySingleModelConfig(minimal, { model: "kimi-k3.1-pro", variant: "max" });
assert.equal(minimalOut.agent.single.model, "openllamas/kimi-k3.1-pro");
assert.equal(minimalOut.agent.single.variant, "max");
assert.equal(minimalOut.agent.verify.mode, "subagent");
assert.equal(minimalOut.agent.verify.hidden, true);

const normalWithHiddenSingle = structuredClone(base);
normalWithHiddenSingle.agent.single = {
  mode: "subagent",
  hidden: true,
  description: "单模型质量闭环入口",
  permission: { task: "deny" },
};
const promoted = applySingleModelConfig(normalWithHiddenSingle, { model: "kimi-k3.1-pro", variant: "max" });
assert.equal(promoted.agent.single.mode, "primary");
assert.equal(promoted.agent.single.hidden, undefined);
assert.equal(promoted.agent.single.permission.todowrite, undefined);

assert.throws(() => applySingleModelConfig(base, { model: "missing" }), /未注册/);
assert.throws(() => applySingleModelConfig(base, { model: "kimi-k3.1-pro", variant: "high" }), /不存在 variant/);
assert.throws(() => normalizeModelId("anthropic/claude"), /只支持/);
assert.equal(normalizeModelId("openllamas/kimi-k3.1-pro"), "kimi-k3.1-pro");
assert.equal(singleModelOfOptions({ singleModel: "openllamas/kimi-k3.1-pro" }), "kimi-k3.1-pro");
assert.equal(singleModelOfOptions({ singleModel: { model: "kimi-k3.1-pro" } }), "kimi-k3.1-pro");
assert.equal(singleModelOfOptions({}), "");

const tampered = structuredClone(out);
tampered.provider.openllamas.options.failover.chain.models = ["glm-5.3-flash"];
assert.throws(() => validatePinnedConfig(tampered, { model: "kimi-k3.1-pro", variant: "max" }), /failover/);

const hiddenSingle = structuredClone(out);
hiddenSingle.agent.single.hidden = true;
assert.throws(() => validatePinnedConfig(hiddenSingle, { model: "kimi-k3.1-pro", variant: "max" }), /agent\.single\.hidden/);

const missingBuiltIn = structuredClone(out);
delete missingBuiltIn.agent.ask;
assert.throws(() => validatePinnedConfig(missingBuiltIn, { model: "kimi-k3.1-pro", variant: "max" }), /agent\.ask 必须显式存在/);

const boundaryTampered = structuredClone(out);
boundaryTampered.provider.openllamas.options.dual_review.boundary = "deepseek-v4.1-flash-1017";
assert.throws(() => validatePinnedConfig(boundaryTampered, { model: "kimi-k3.1-pro", variant: "max" }), /dual_review\.boundary/);

const boundaryFbTampered = structuredClone(out);
boundaryFbTampered.provider.openllamas.options.dual_review.boundary_fallbacks = ["glm-5.3-flash"];
assert.throws(() => validatePinnedConfig(boundaryFbTampered, { model: "kimi-k3.1-pro", variant: "max" }), /dual_review\.boundary_fallbacks/);

// 指纹不得有 phantom boundary：严格档 boundary 为空后，reviewerFingerprint 不能追加 b/bf 段，
// 也不能残留已收敛掉的模型名（否则审查缓存键与真实三席路由不一致）。
{
  const esbuildBin = path.join(ROOT, "provider/hx-failover/node_modules/esbuild/bin/esbuild");
  assert.equal(fs.existsSync(esbuildBin), true, "esbuild 未安装：先在 provider/hx-failover 跑 npm install");
  const drBundle = path.join(os.tmpdir(), `dr-single-model-test-${process.pid}.mjs`);
  execFileSync(process.execPath, [esbuildBin, path.join(ROOT, "plugin", "dual-review.ts"),
    "--bundle", "--platform=node", "--format=esm", "--external:node:*", `--outfile=${drBundle}`], { stdio: "inherit" });
  let drMod;
  try { drMod = await import(pathToFileURL(drBundle).href); } finally { fs.rmSync(drBundle, { force: true }); }
  const dr = drMod._export ?? drMod;
  const fpStrict = await dr.reviewerFingerprint({ options: out.provider.openllamas.options }, "kimi-k3.1-pro");
  assert.doesNotMatch(fpStrict, /\|b=|\|bf=/, "严格档指纹不得含 phantom boundary 段");
  assert.doesNotMatch(fpStrict, /deepseek-v4\.1-flash-1017|glm-5\.3-flash|minimax/, "严格档指纹不得引用已收敛模型");
  const phantomOptions = structuredClone(out.provider.openllamas.options);
  phantomOptions.dual_review.boundary = "deepseek-v4.1-flash-1017";
  phantomOptions.dual_review.boundary_fallbacks = ["glm-5.3-flash"];
  const fpPhantom = await dr.reviewerFingerprint({ options: phantomOptions }, "kimi-k3.1-pro");
  assert.match(fpPhantom, /\|b=deepseek-v4\.1-flash-1017\|bf=glm-5\.3-flash/);
  assert.notEqual(fpStrict, fpPhantom);
}

// skills 的其他键必须保留（只清 paths，不重建整个对象）
const skillsWithExtra = structuredClone(base);
skillsWithExtra.skills = { paths: ["skills"], extra: { keep: true } };
const skillsOut = applySingleModelConfig(skillsWithExtra, { model: "kimi-k3.1-pro", variant: "max" });
assert.deepEqual(skillsOut.skills.paths, []);
assert.deepEqual(skillsOut.skills.extra, { keep: true }, "skills 的其他键必须保留");

// 校验必须挡住数组形状的 skills（回归护栏：防止再次写回破坏性不变式）
const arraySkills = structuredClone(out);
arraySkills.skills = [];
assert.throws(() => validatePinnedConfig(arraySkills, { model: "kimi-k3.1-pro", variant: "max" }), /skills/);

console.log("PASS single-model-config: 配置变换、内置 agent 隐藏、注册表收敛、恢复前校验");

const scriptPath = fileURLToPath(new URL("./single-model.mjs", import.meta.url));
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-single-model-test-"));
const configDir = path.join(tempRoot, "config");
const dataHome = path.join(tempRoot, "data");
const configPath = path.join(configDir, "kilo.json");
const statePath = path.join(dataHome, "kilo", "single-model.json");
const originalText = `${JSON.stringify(base, null, 2)}\n`;
fs.mkdirSync(configDir, { recursive: true });
fs.writeFileSync(configPath, originalText, "utf8");
const env = { ...process.env, KILO_CONFIG_DIR: configDir, XDG_DATA_HOME: dataHome };
const runSingle = (args) => {
  const result = spawnSync(process.execPath, [scriptPath, ...args], { env, encoding: "utf8" });
  if (result.error) throw result.error;
  return { ...result, output: `${result.stdout}${result.stderr}` };
};
const lockPath = path.join(dataHome, "kilo", "single-model.lock");
const lockTemps = () => {
  try { return fs.readdirSync(path.dirname(lockPath)).filter((n) => n.startsWith("single-model.lock.tmp-")); }
  catch { return []; }
};

try {
  let result = runSingle(["enter", "--model", "kimi-k3.1-pro", "--variant", "max", "--dry-run"]);
  assert.equal(result.status, 0, result.output);
  assert.equal(fs.readFileSync(configPath, "utf8"), originalText);
  assert.equal(fs.existsSync(statePath), false);

  result = runSingle(["enter", "--model", "kimi-k3.1-pro", "--variant", "max"]);
  assert.equal(result.status, 0, result.output);
  const appliedText = fs.readFileSync(configPath, "utf8");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const backupText = fs.readFileSync(state.backupPath, "utf8");
  assert.equal(backupText, originalText);
  assert.deepEqual(lockTemps(), [], "enter 成功后不得遗留 lock.tmp-*");
  assert.equal(fs.existsSync(lockPath), false, "enter 成功后必须释放锁");

  result = runSingle(["status"]);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /判定：ACTIVE/);
  assert.deepEqual(lockTemps(), [], "status 不得创建锁临时文件");

  result = runSingle(["enter", "--model", "kimi-k3.1-pro", "--dry-run"]);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /状态已存在/);

  result = runSingle(["restore", "--dry-run"]);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /校验通过，未写盘/);
  assert.equal(fs.readFileSync(configPath, "utf8"), appliedText);

  fs.writeFileSync(configPath, `${appliedText}\n`, "utf8");
  result = runSingle(["restore", "--dry-run"]);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /配置在 enter 之后被修改/);
  result = runSingle(["restore", "--dry-run", "--force"]);
  assert.equal(result.status, 0, result.output);

  fs.writeFileSync(configPath, appliedText, "utf8");
  fs.appendFileSync(state.backupPath, "tamper", "utf8");
  result = runSingle(["restore", "--dry-run", "--force"]);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /备份文件哈希与状态不一致/);

  fs.writeFileSync(state.backupPath, backupText, "utf8");
  result = runSingle(["restore", "--force"]);
  assert.equal(result.status, 0, result.output);
  assert.equal(fs.readFileSync(configPath, "utf8"), originalText);
  assert.equal(fs.existsSync(statePath), false);
  assert.deepEqual(lockTemps(), [], "restore 成功后不得遗留 lock.tmp-*");
  assert.equal(fs.existsSync(lockPath), false, "restore 成功后必须释放锁");

  const orphaned = JSON.parse(originalText);
  orphaned.provider.openllamas.options.singleModel = "kimi-k3.1-pro";
  fs.writeFileSync(configPath, JSON.stringify(orphaned), "utf8");
  result = runSingle(["enter", "--model", "kimi-k3.1-pro", "--dry-run"]);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /配置已存在 singleModel/);

  // ── 锁语义（2026-11-02 三模型审查必修项）──
  // 建锁与写 pid 必须原子：读到半截/空锁的并发进程不得直接接管（否则并发多写 kilo.json）；
  // 属主进程已退出或锁损坏时，默认拒绝接管，必须 --force 人工确认。
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(configPath, originalText, "utf8");
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: 999999, token: "stale", action: "enter", at: new Date().toISOString() }),
    "utf8",
  );
  result = runSingle(["enter", "--model", "kimi-k3.1-pro"]);
  assert.notEqual(result.status, 0, "残留锁必须拒绝接管");
  assert.match(result.output, /残留锁/);
  result = runSingle(["enter", "--model", "kimi-k3.1-pro", "--force"]);
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(lockTemps(), [], "残留锁 --force 接管成功后不得遗留 lock.tmp-*");
  result = runSingle(["restore", "--force"]);
  assert.equal(result.status, 0, result.output);
  assert.equal(fs.readFileSync(configPath, "utf8"), originalText);
  assert.deepEqual(lockTemps(), [], "锁竞争路径 restore 成功后不得遗留 lock.tmp-*");
  assert.equal(fs.existsSync(lockPath), false);

  fs.writeFileSync(lockPath, "{", "utf8");
  result = runSingle(["restore"]);
  assert.notEqual(result.status, 0, "坏锁必须拒绝接管");
  assert.match(result.output, /锁内容损坏/);
  fs.rmSync(lockPath, { force: true });

  // ── 备份丢失 + --force：放弃恢复、保留当前配置并解除状态 ──
  // 否则状态文件会永久挡住 install 的单模型守卫与后续 enter（死锁）。
  result = runSingle(["enter", "--model", "kimi-k3.1-pro"]);
  assert.equal(result.status, 0, result.output);
  const enterState = JSON.parse(fs.readFileSync(statePath, "utf8"));
  fs.rmSync(enterState.backupPath, { force: true });
  result = runSingle(["restore"]);
  assert.notEqual(result.status, 0, "备份缺失且无 --force 必须拒绝");
  result = runSingle(["restore", "--force"]);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /放弃恢复/);
  assert.equal(fs.existsSync(statePath), false, "状态必须被解除");
  assert.deepEqual(lockTemps(), [], "放弃恢复路径不得遗留 lock.tmp-*");
  fs.writeFileSync(configPath, originalText, "utf8");

  // Desktop 运行态：KILO_CONFIG_DIR 仅含桩 .jsonc（无 kilo.json）→ 回退默认 CLI 配置目录
  const desktopStub = path.join(tempRoot, "desktop-runtime");
  const xdgRoot = path.join(tempRoot, "xdg");
  fs.mkdirSync(desktopStub, { recursive: true });
  fs.mkdirSync(path.join(xdgRoot, "kilo"), { recursive: true });
  fs.writeFileSync(path.join(desktopStub, "kilo.jsonc"), JSON.stringify({ permission: { suggest: "deny" } }));
  const fallbackConfig = path.join(xdgRoot, "kilo", "kilo.json");
  fs.writeFileSync(fallbackConfig, originalText, "utf8");
  const fallbackEnv = { ...env, KILO_CONFIG_DIR: desktopStub, XDG_CONFIG_HOME: xdgRoot, HOME: tempRoot, USERPROFILE: tempRoot };
  const fbRun = spawnSync(process.execPath, [scriptPath, "enter", "--model", "kimi-k3.1-pro", "--dry-run"], { env: fallbackEnv, encoding: "utf8" });
  assert.equal(fbRun.status, 0, `${fbRun.stdout}${fbRun.stderr}`);
  assert.ok(fbRun.stdout.includes(`将写入 ${fallbackConfig}`), `应回退默认 CLI 配置：${fbRun.stdout}`);
  assert.equal(fs.readFileSync(fallbackConfig, "utf8"), originalText, "dry-run 不得改配置");

  // 主候选为带注释/尾逗号的 kilo.jsonc（无 kilo.json）：应按 loadCfg 同口径选中它，
  // 不误回退默认 CLI 配置，且备份/恢复对 JSONC 原样无损（2026-12-23 查漏）
  const jsoncDir = path.join(tempRoot, "jsonc-config");
  const jsoncData = path.join(tempRoot, "jsonc-data");
  fs.mkdirSync(jsoncDir, { recursive: true });
  const jsoncPath = path.join(jsoncDir, "kilo.jsonc");
  const jsoncBody = JSON.stringify(base, null, 2).split("\n").slice(1, -1).join("\n");
  const jsoncText = `{\n  // 主候选 kilo.jsonc 注释\n${jsoncBody},\n}\n`;
  fs.writeFileSync(jsoncPath, jsoncText, "utf8");
  const jsoncEnv = { ...env, KILO_CONFIG_DIR: jsoncDir, XDG_DATA_HOME: jsoncData, XDG_CONFIG_HOME: path.join(tempRoot, "jsonc-xdg") };
  const jsoncRun = (args) => spawnSync(process.execPath, [scriptPath, ...args], { env: jsoncEnv, encoding: "utf8" });
  let jr = jsoncRun(["enter", "--model", "kimi-k3.1-pro", "--variant", "max", "--dry-run"]);
  assert.equal(jr.status, 0, `${jr.stdout}${jr.stderr}`);
  assert.ok(`${jr.stdout}${jr.stderr}`.includes(`将写入 ${jsoncPath}`), `应选中主候选 kilo.jsonc：${jr.stdout}${jr.stderr}`);
  assert.equal(fs.readFileSync(jsoncPath, "utf8"), jsoncText, "dry-run 不得改 JSONC");
  jr = jsoncRun(["enter", "--model", "kimi-k3.1-pro", "--variant", "max"]);
  assert.equal(jr.status, 0, `${jr.stdout}${jr.stderr}`);
  assert.equal(fs.existsSync(path.join(jsoncDir, "kilo.json")), false, "不得在 kilo.jsonc 旁另建 kilo.json");
  assert.equal(fs.existsSync(path.join(jsoncData, "kilo", "kilo.json")), false, "不得误写到默认目录");
  const jsoncState = JSON.parse(fs.readFileSync(path.join(jsoncData, "kilo", "single-model.json"), "utf8"));
  assert.equal(path.resolve(jsoncState.configPath), path.resolve(jsoncPath));
  assert.equal(path.dirname(path.resolve(jsoncState.backupPath)), path.resolve(jsoncDir), "备份应位于 JSONC 同目录");
  assert.ok(path.basename(jsoncState.backupPath).startsWith("kilo.json.bak-single-"), "备份命名保持约定前缀");
  jr = jsoncRun(["restore"]);
  assert.equal(jr.status, 0, `${jr.stdout}${jr.stderr}`);
  assert.equal(fs.readFileSync(jsoncPath, "utf8"), jsoncText, "JSONC 恢复须原样无损（含注释/尾逗号）");

  // 主候选 kilo.json 为 {} 空桩、kilo.jsonc 为完整配置：不得无条件选桩（否则 enter 报缺少 provider.openllamas），
  // 应继续尝试后续候选并选中 kilo.jsonc（与 hx-client loadCfg 口径对齐）
  const stubCfgDir = path.join(tempRoot, "stub-primary-config");
  const stubCfgData = path.join(tempRoot, "stub-primary-data");
  fs.mkdirSync(stubCfgDir, { recursive: true });
  fs.writeFileSync(path.join(stubCfgDir, "kilo.json"), "{}", "utf8");
  const stubJsoncPath = path.join(stubCfgDir, "kilo.jsonc");
  fs.writeFileSync(stubJsoncPath, originalText, "utf8");
  const stubCfgEnv = {
    ...env,
    KILO_CONFIG_DIR: stubCfgDir,
    XDG_DATA_HOME: stubCfgData,
    XDG_CONFIG_HOME: path.join(tempRoot, "stub-primary-xdg"),
  };
  const stubCfgRun = spawnSync(process.execPath, [scriptPath, "enter", "--model", "kimi-k3.1-pro", "--variant", "max", "--dry-run"], { env: stubCfgEnv, encoding: "utf8" });
  assert.equal(stubCfgRun.status, 0, `${stubCfgRun.stdout}${stubCfgRun.stderr}`);
  assert.ok(`${stubCfgRun.stdout}${stubCfgRun.stderr}`.includes(`将写入 ${stubJsoncPath}`), `空桩 kilo.json 应跳过并选中 kilo.jsonc：${stubCfgRun.stdout}${stubCfgRun.stderr}`);
  assert.equal(fs.readFileSync(stubJsoncPath, "utf8"), originalText, "dry-run 不得改 kilo.jsonc");

  // 主候选 kilo.json 不可解析（坏 JSON）、kilo.jsonc 完整可用 → 继续尝试后续候选选中 kilo.jsonc
  const badPrimaryDir = path.join(tempRoot, "bad-primary-config");
  fs.mkdirSync(badPrimaryDir, { recursive: true });
  fs.writeFileSync(path.join(badPrimaryDir, "kilo.json"), "{ not json", "utf8");
  const badPrimaryJsonc = path.join(badPrimaryDir, "kilo.jsonc");
  fs.writeFileSync(badPrimaryJsonc, originalText, "utf8");
  const badPrimaryEnv = {
    ...env,
    KILO_CONFIG_DIR: badPrimaryDir,
    XDG_DATA_HOME: path.join(tempRoot, "bad-primary-data"),
    XDG_CONFIG_HOME: path.join(tempRoot, "bad-primary-xdg"),
  };
  const badPrimaryRun = spawnSync(process.execPath, [scriptPath, "enter", "--model", "kimi-k3.1-pro", "--variant", "max", "--dry-run"], { env: badPrimaryEnv, encoding: "utf8" });
  assert.equal(badPrimaryRun.status, 0, `${badPrimaryRun.stdout}${badPrimaryRun.stderr}`);
  assert.ok(`${badPrimaryRun.stdout}${badPrimaryRun.stderr}`.includes(`将写入 ${badPrimaryJsonc}`), `坏 kilo.json 应继续尝试 kilo.jsonc：${badPrimaryRun.stdout}${badPrimaryRun.stderr}`);

  // UI single 入口文件必须保留质量闭环工具；只读静态断言，防止提示词/权限回退到旧“纯测试”口径。
  const md = fs.readFileSync(path.join(ROOT, "agent", "single.md"), "utf8");
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md)?.[1] ?? "";
  assert.match(fm, /description:\s*.*单模型质量闭环/);
  for (const name of ["task", "moa", "agent_manager", "skill", "kilo_memory_save", "kilo_memory_recall"]) {
    assert.match(fm, new RegExp(`${name}:\\s*deny`), `UI single 应禁用 ${name}`);
  }
  for (const name of ["dual_review", "todowrite", "todoread", "goal", "goal_report"]) {
    assert.doesNotMatch(fm, new RegExp(`${name}:\\s*deny`), `UI single 不得禁用质量闭环工具 ${name}`);
  }
  assert.match(md, /quality-gate/);

  // /single-strict 命令文档必须与 CLI 契约和 GUIDE 5.2 一致：
  // 子命令是 status（没有 --status），判定名与脚本输出 ACTIVE/INCONSISTENT/ORPHANED/OFF 对齐。
  const cmdMd = fs.readFileSync(path.join(ROOT, "command", "single-strict.md"), "utf8");
  assert.doesNotMatch(cmdMd, /single-model\.mjs"\s+--status\b/, "命令文档不得把 --status 当子命令调用");
  assert.match(cmdMd, /single-model\.mjs"\s+status/, "命令文档必须使用 status 子命令");
  assert.match(cmdMd, /ACTIVE \/ INCONSISTENT \/ ORPHANED \/ OFF/);
  assert.doesNotMatch(cmdMd, /\bLOCKED\b|\bCLEAN\b/, "状态名必须与脚本输出一致");
  assert.match(cmdMd, /node "\$HOME\/\.config\/kilo\/scripts\/single-model\.mjs"/, "命令文档须使用部署路径（同 GUIDE 5.2）");
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

console.log("PASS single-model-e2e: dry-run 一致性、备份篡改拒绝、精确恢复");
