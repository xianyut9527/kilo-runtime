#!/usr/bin/env node
// audit-config 的隔离端到端回归：部署副本放临时 HOME，不读/写真实 Kilo 配置。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AUDIT = path.join(ROOT, "scripts", "audit-config.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-audit-config-"));
const kiloDir = path.join(tmp, ".config", "kilo");
const deployed = path.join(kiloDir, "kilo.json");
fs.mkdirSync(kiloDir, { recursive: true });

const raw = fs.readFileSync(path.join(ROOT, "kilo.json.tmpl"), "utf8")
  .replace(/__KILO_CONFIG_URL__/g, pathToFileURL(ROOT).href)
  .replace(/__KILO_CONFIG__/g, "C:/tmp/kilo-test")
  .replace(/__KILO_HOME__/g, "C:/tmp")
  .replace(/^\s*\/\/.*$/gm, "")
  .replace(/,\s*([}\]])/g, "$1");
const cfg = JSON.parse(raw);
const write = () => fs.writeFileSync(deployed, JSON.stringify(cfg, null, 2));
const run = (extraEnv = {}) => spawnSync(process.execPath, [AUDIT], {
  cwd: ROOT,
  encoding: "utf8",
  env: {
    ...process.env,
    HOME: tmp,
    USERPROFILE: tmp,
    KILO_CONFIG_DIR: kiloDir,
    XDG_CONFIG_HOME: path.join(tmp, ".config"),
    XDG_DATA_HOME: path.join(tmp, ".local", "share"),
    ...extraEnv,
  },
});

try {
  write();
  const clean = run();
  assert.equal(clean.status, 0, `clean fixture must pass:\n${clean.stdout}\n${clean.stderr}`);

  const originalBoundary = cfg.provider.openllamas.options.dual_review.boundary;
  cfg.provider.openllamas.options.dual_review.boundary = String(cfg.model).split("/").pop();
  write();
  const selfReview = run();
  assert.equal(selfReview.status, 1, selfReview.stdout);
  assert.match(selfReview.stdout, /FAIL R9f boundary 席不与主执行模型同模/);
  cfg.provider.openllamas.options.dual_review.boundary = originalBoundary;

  // R12 有意只比较路由子树；钉扎必须由 R11 单独拦截，不能被“路由零漂移”掩盖。
  cfg.provider.openllamas.options.singleModel = "minimax-m3.1-flash";
  write();
  const pinned = run();
  assert.equal(pinned.status, 1, pinned.stdout);
  assert.match(pinned.stdout, /FAIL R11 无单模型钉扎残留/);
  assert.match(pinned.stdout, /PASS R12 部署副本与模板路由逐字段一致/);
  delete cfg.provider.openllamas.options.singleModel;

  cfg.provider.openllamas.options.single_model = "minimax-m3.1-flash";
  write();
  const legacyPinned = run();
  assert.equal(legacyPinned.status, 1, legacyPinned.stdout);
  assert.match(legacyPinned.stdout, /FAIL R11 无单模型钉扎残留/);
  delete cfg.provider.openllamas.options.single_model;

  const originalMoa = cfg.provider.openllamas.options.moa;
  delete cfg.provider.openllamas.options.moa;
  write();
  const missingMoa = run();
  assert.equal(missingMoa.status, 1, missingMoa.stdout);
  assert.match(missingMoa.stdout, /FAIL R9g moa 参考席\/聚合席配置完整/);
  assert.doesNotMatch(missingMoa.stderr, /TypeError/);
  cfg.provider.openllamas.options.moa = originalMoa;

  const dr = cfg.provider.openllamas.options.dual_review;
  dr.boundary = dr.positive;
  write();
  const duplicateSeat = run();
  assert.equal(duplicateSeat.status, 1, duplicateSeat.stdout);
  assert.match(duplicateSeat.stdout, /FAIL R9e2 审查四席互异/);
  dr.boundary = originalBoundary;

  const originalNegativeFallbacks = dr.negative_fallbacks;
  dr.negative_fallbacks = [dr.positive];
  write();
  const crossingFallback = run();
  assert.equal(crossingFallback.status, 1, crossingFallback.stdout);
  assert.match(crossingFallback.stdout, /FAIL R9h 单点 fallback 不撞其他主席/);
  dr.negative_fallbacks = originalNegativeFallbacks;

  // R9h 窄例外的边界（2026-12-11 第三轮）：例外只覆盖「纯文本负席的视觉 fallback」。
  // 负席本身可看图时，fallback 撞 boundary 仍是可避免的同源碰撞，必须红。
  const originalNegative = dr.negative;
  dr.negative = "minimax-m3.1-flash";
  dr.negative_fallbacks = [originalBoundary];
  write();
  const visionNegClash = run();
  assert.equal(visionNegClash.status, 1, visionNegClash.stdout);
  assert.match(visionNegClash.stdout, /FAIL R9h .*反向 fallback qwen3\.8-flash 兼任其他主席/);
  dr.negative = originalNegative;
  dr.negative_fallbacks = originalNegativeFallbacks;

  // R9k（2026-12-11 作者自审）：审查/moa 的 fallback 落到主执行模型必须红。
  const mainId = String(cfg.model).split("/").pop();
  const originalPositiveFallbacks = dr.positive_fallbacks;
  const originalMoaAggFallbacks = cfg.provider.openllamas.options.moa.aggregator_fallbacks;
  dr.positive_fallbacks = [mainId];
  cfg.provider.openllamas.options.moa.aggregator_fallbacks = [mainId];
  write();
  const authorFallback = run();
  assert.equal(authorFallback.status, 1, authorFallback.stdout);
  assert.match(authorFallback.stdout, /FAIL R9k 审查\/参考席不含主执行模型/);
  const mainIdRe = mainId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  assert.match(authorFallback.stdout, new RegExp(`正向 ${mainIdRe} \\| moa 聚合 ${mainIdRe}`));
  dr.positive_fallbacks = originalPositiveFallbacks;
  cfg.provider.openllamas.options.moa.aggregator_fallbacks = originalMoaAggFallbacks;

  // R9l（2026-12-11）：boundary 纯文本 → 带图审查静默缺席，必须红。
  dr.boundary = "glm-5.3";
  write();
  const blindBoundary = run();
  assert.equal(blindBoundary.status, 1, blindBoundary.stdout);
  assert.match(blindBoundary.stdout, /FAIL R9l boundary 席视觉可用/);
  dr.boundary = originalBoundary;

  // moa 参考席 fallback（2026-12-11）：落点必须已注册，且不得兼任其他参考席/聚合席首选。
  const originalReferenceFallbacks = cfg.provider.openllamas.options.moa.reference_fallbacks;
  cfg.provider.openllamas.options.moa.reference_fallbacks = ["not-registered"];
  write();
  const unregisteredRefFallback = run();
  assert.equal(unregisteredRefFallback.status, 1, unregisteredRefFallback.stdout);
  assert.match(unregisteredRefFallback.stdout, /FAIL R9c fallback\/参考席全注册/);
  cfg.provider.openllamas.options.moa.reference_fallbacks = [cfg.provider.openllamas.options.moa.references[0]];
  write();
  const refFallbackSameSeat = run();
  assert.equal(refFallbackSameSeat.status, 1, refFallbackSameSeat.stdout);
  assert.match(refFallbackSameSeat.stdout, /FAIL R9h .*moa 参考 fallback .* 兼任其他参考席/);
  cfg.provider.openllamas.options.moa.reference_fallbacks = [cfg.provider.openllamas.options.moa.aggregator];
  write();
  const refFallbackSameAgg = run();
  assert.equal(refFallbackSameAgg.status, 1, refFallbackSameAgg.stdout);
  assert.match(refFallbackSameAgg.stdout, /FAIL R9h .*moa 参考 fallback .* 兼任聚合席/);
  cfg.provider.openllamas.options.moa.reference_fallbacks = originalReferenceFallbacks;

  const originalReferenceEffort = cfg.provider.openllamas.options.moa.reference_effort;
  cfg.provider.openllamas.options.moa.reference_effort = "";
  write();
  const implicitEffort = run();
  assert.equal(implicitEffort.status, 1, implicitEffort.stdout);
  assert.match(implicitEffort.stdout, /FAIL R9i moa\/dual 关键席显式 effort/);
  cfg.provider.openllamas.options.moa.reference_effort = originalReferenceEffort;

  const originalPerspectives = cfg.provider.openllamas.options.moa.perspectives;
  cfg.provider.openllamas.options.moa.perspectives = [];
  write();
  const unreachableLens = run();
  assert.equal(unreachableLens.status, 1, unreachableLens.stdout);
  assert.match(unreachableLens.stdout, /FAIL R9j moa 多视角与参考席一一对应/);
  cfg.provider.openllamas.options.moa.perspectives = originalPerspectives;

  const stalePkg = path.join(tmp, "stale-provider");
  fs.mkdirSync(path.join(stalePkg, "dist"), { recursive: true });
  fs.writeFileSync(path.join(stalePkg, "dist", "index.js"), 'specificationVersion = "v2";\n');
  const originalNpm = cfg.provider.openllamas.npm;
  cfg.provider.openllamas.npm = pathToFileURL(stalePkg).href;
  write();
  const staleDist = run();
  assert.equal(staleDist.status, 1, staleDist.stdout);
  assert.match(staleDist.stdout, /FAIL R14 实际部署 provider/);
  cfg.provider.openllamas.npm = originalNpm;

  const originalCodeModel = cfg.agent.code.model;
  cfg.agent.code.model = "openllamas/glm-5.3-flash";
  cfg.provider.openllamas.options.dual_review.boundary = "glm-5.3-flash";
  write();
  const authorSelf = run();
  assert.equal(authorSelf.status, 1, authorSelf.stdout);
  assert.match(authorSelf.stdout, /FAIL R9f boundary 席不与主执行模型同模/);
  cfg.agent.code.model = originalCodeModel;
  cfg.provider.openllamas.options.dual_review.boundary = originalBoundary;

  const originalVerify = cfg.agent.verify;
  delete cfg.agent.verify;
  write();
  const missingVerify = run();
  assert.equal(missingVerify.status, 1, missingVerify.stdout);
  assert.match(missingVerify.stdout, /FAIL R13 verify 座席视觉可用/);
  assert.doesNotMatch(missingVerify.stderr, /TypeError/);
  cfg.agent.verify = originalVerify;

  // R15：运行时钉选不仅比对已知槽位，未知槽位与 providerID 覆盖同样必须拦截。
  const stateDir = path.join(tmp, ".local", "state", "kilo");
  fs.mkdirSync(stateDir, { recursive: true });
  const pinFile = path.join(stateDir, "model.json");
  const codeModelId = String(cfg.agent.code.model).split("/").pop();
  fs.writeFileSync(pinFile, JSON.stringify({ model: { ask: { providerID: "deepseek", modelID: "deepseek-v4-flash" } } }));
  const unknownSlotPin = run();
  assert.equal(unknownSlotPin.status, 1, unknownSlotPin.stdout);
  assert.match(unknownSlotPin.stdout, /FAIL R15 .*ask=deepseek-v4-flash 不在 agent 配置中/);
  fs.writeFileSync(pinFile, JSON.stringify({ model: { code: { providerID: "hx", modelID: codeModelId } } }));
  const providerPin = run();
  assert.equal(providerPin.status, 1, providerPin.stdout);
  assert.match(providerPin.stdout, /FAIL R15 .*code=hx\/.* provider 覆盖配置 openllamas\//);
  fs.rmSync(pinFile);

  // XDG/KILO_CONFIG_DIR 必须与运行时一致，不能审计到 HOME 下的另一份配置。
  const xdgRoot = path.join(tmp, "xdg");
  const xdgKilo = path.join(xdgRoot, "kilo");
  fs.mkdirSync(xdgKilo, { recursive: true });
  write();
  fs.copyFileSync(deployed, path.join(xdgKilo, "kilo.json"));
  const xdg = run({ XDG_CONFIG_HOME: xdgRoot, KILO_CONFIG_DIR: xdgKilo });
  assert.equal(xdg.status, 0, `${xdg.stdout}\n${xdg.stderr}`);

  console.log("[test-audit-config] clean/self-review/pins/missing-subtree/config-dir passed");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
