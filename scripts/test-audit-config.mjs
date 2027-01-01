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

  // R9i（2026-12-23 查漏）：reference_fallbacks 同样下发 reference_effort，档位缺失必须点名 fallback
  cfg.provider.openllamas.options.moa.reference_effort = "no-such-effort";
  write();
  const refFallbackEffort = run();
  assert.equal(refFallbackEffort.status, 1, refFallbackEffort.stdout);
  assert.match(refFallbackEffort.stdout, /FAIL R9i .*moa\.reference: qwen3\.8-flash 无 no-such-effort 档/);
  cfg.provider.openllamas.options.moa.reference_effort = originalReferenceEffort;

  // R12（2026-12-23 查漏）：主链 timeout 等门禁字段漂移必须被零漂移检查捕获
  const originalTimeout = cfg.provider.openllamas.options.timeout;
  cfg.provider.openllamas.options.timeout = originalTimeout + 1;
  write();
  const timeoutDrift = run();
  assert.equal(timeoutDrift.status, 1, timeoutDrift.stdout);
  assert.match(timeoutDrift.stdout, /FAIL R12 .*\$\.timeout/);
  cfg.provider.openllamas.options.timeout = originalTimeout;

  const originalIdle = cfg.provider.openllamas.options.sseIdleTimeoutMs;
  assert.ok(typeof originalIdle === "number" && Number.isFinite(originalIdle) && originalIdle > 0 && originalIdle <= 2_147_483_647,
    "template must configure finite positive sseIdleTimeoutMs (not chunkTimeout)");
  assert.equal(cfg.provider.openllamas.options.chunkTimeout, undefined, "template must not set chunkTimeout");
  cfg.provider.openllamas.options.sseIdleTimeoutMs = originalIdle + 1;
  write();
  const idleDrift = run();
  assert.equal(idleDrift.status, 1, idleDrift.stdout);
  assert.match(idleDrift.stdout, /FAIL R12 .*\$\.sseIdleTimeoutMs/);
  cfg.provider.openllamas.options.sseIdleTimeoutMs = originalIdle;

  cfg.provider.openllamas.options.sseIdleTimeoutMs = true;
  write();
  const badIdleType = run();
  assert.equal(badIdleType.status, 1, badIdleType.stdout);
  assert.match(badIdleType.stdout, /FAIL R12c .*部署\.sseIdleTimeoutMs=true/);
  cfg.provider.openllamas.options.sseIdleTimeoutMs = originalIdle;

  // 数字字符串与运行时 positiveTimeoutMs/validWatchdogMs 同口径：R12c 不误报（R12 仍会因与模板
  // number 类型不同而报漂移，二者职责分离）。
  cfg.provider.openllamas.options.sseIdleTimeoutMs = String(originalIdle);
  write();
  const stringIdle = run();
  assert.equal(stringIdle.status, 1, stringIdle.stdout);
  assert.match(stringIdle.stdout, /PASS R12c /);
  assert.doesNotMatch(stringIdle.stdout, /FAIL R12c /);
  cfg.provider.openllamas.options.sseIdleTimeoutMs = "9999999999";
  write();
  const overflowStringIdle = run();
  assert.equal(overflowStringIdle.status, 1, overflowStringIdle.stdout);
  assert.match(overflowStringIdle.stdout, /FAIL R12c .*部署\.sseIdleTimeoutMs="9999999999"/);
  cfg.provider.openllamas.options.sseIdleTimeoutMs = originalIdle;

  // R12 三态（2026-12-31 查漏）：新键-only 为 clean 基线（上方已断言）；旧键-only 与双键并存
  // 都必须 FAIL——既触发 R12 漂移（chunkTimeout 残留 + 新键缺失），也被 R12b 点名危险键，
  // R12c 同时校验新键为有限正数且模板无 chunkTimeout 残留。
  delete cfg.provider.openllamas.options.sseIdleTimeoutMs;
  cfg.provider.openllamas.options.chunkTimeout = originalIdle;
  write();
  const legacyIdle = run();
  assert.equal(legacyIdle.status, 1, legacyIdle.stdout);
  assert.match(legacyIdle.stdout, /FAIL R12 .*\$\.chunkTimeout/);
  assert.match(legacyIdle.stdout, /FAIL R12b .*provider\.options\.chunkTimeout=\d+/);
  assert.match(legacyIdle.stdout, /FAIL R12c /);
  cfg.provider.openllamas.options.sseIdleTimeoutMs = originalIdle;
  write();
  const bothIdle = run();
  assert.equal(bothIdle.status, 1, bothIdle.stdout);
  assert.match(bothIdle.stdout, /FAIL R12 .*\$\.chunkTimeout/);
  assert.match(bothIdle.stdout, /FAIL R12b .*provider\.options\.chunkTimeout=\d+/);
  delete cfg.provider.openllamas.options.chunkTimeout;
  write();
  const restoredIdle = run();
  assert.equal(restoredIdle.status, 0, `restored clean idle baseline must pass:\n${restoredIdle.stdout}\n${restoredIdle.stderr}`);
  assert.match(restoredIdle.stdout, /PASS R12c /);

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

  // Desktop 运行态：KILO_CONFIG_DIR 指向仅含桩 .jsonc 的目录 → 审计回退默认 CLI 配置
  const desktopStub = path.join(tmp, "desktop-runtime");
  fs.mkdirSync(desktopStub, { recursive: true });
  fs.writeFileSync(path.join(desktopStub, "kilo.jsonc"), JSON.stringify({ permission: { suggest: "deny" } }));
  write();
  const desktopRun = run({ KILO_CONFIG_DIR: desktopStub, XDG_CONFIG_HOME: path.join(tmp, ".config") });
  assert.equal(desktopRun.status, 0, `${desktopRun.stdout}\n${desktopRun.stderr}`);

  // BOM 前缀（单 BOM）部署 kilo.json：候选选择与 R1 strict JSON 均须剥 BOM 后解析成功
  fs.writeFileSync(deployed, "\uFEFF" + JSON.stringify(cfg, null, 2));
  const bomRun = run();
  assert.equal(bomRun.status, 0, `${bomRun.stdout}\n${bomRun.stderr}`);
  assert.match(bomRun.stdout, /PASS R1/);
  write();

  // 独立配置目录仅含带 // 注释与尾随逗号的 kilo.jsonc（无 kilo.json）：须被选中并按 JSONC 宽容解析
  const jsoncDir = path.join(tmp, "jsonc-config");
  fs.mkdirSync(jsoncDir, { recursive: true });
  const jsoncText = "// jsonc fixture\n" + JSON.stringify(cfg, null, 2).replace(/\n}$/, ",\n}") + "\n";
  fs.writeFileSync(path.join(jsoncDir, "kilo.jsonc"), jsoncText);
  const jsoncRun = run({ KILO_CONFIG_DIR: jsoncDir, XDG_CONFIG_HOME: path.join(tmp, "jsonc-xdg") });
  assert.equal(jsoncRun.status, 0, `${jsoncRun.stdout}\n${jsoncRun.stderr}`);
  assert.match(jsoncRun.stdout, /PASS R1/);

  // 迁移窗口 legacy 形态：仅 provider.hx（无 provider.openllamas）不得崩溃，路由子树一致时仍全绿
  const hxCfg = JSON.parse(JSON.stringify(cfg));
  hxCfg.provider = { hx: hxCfg.provider.openllamas };
  const hxDir = path.join(tmp, "hx-only-config");
  fs.mkdirSync(hxDir, { recursive: true });
  fs.writeFileSync(path.join(hxDir, "kilo.json"), JSON.stringify(hxCfg, null, 2));
  const hxRun = run({ KILO_CONFIG_DIR: hxDir, XDG_CONFIG_HOME: path.join(tmp, "hx-xdg") });
  assert.equal(hxRun.status, 0, `${hxRun.stdout}\n${hxRun.stderr}`);
  assert.doesNotMatch(hxRun.stderr, /TypeError/);
  assert.match(hxRun.stdout, /\[audit-config\] \d+ passed, 0 failed/);

  // 无 provider 的桩配置：逐条报 FAIL 并正常汇总，不得在 rule 中途抛未捕获 TypeError
  const noProviderDir = path.join(tmp, "no-provider-config");
  fs.mkdirSync(noProviderDir, { recursive: true });
  fs.writeFileSync(path.join(noProviderDir, "kilo.json"), JSON.stringify({ agent: { code: { model: cfg.agent.code.model } } }));
  const noProviderRun = run({ KILO_CONFIG_DIR: noProviderDir, XDG_CONFIG_HOME: path.join(tmp, "no-provider-xdg") });
  assert.equal(noProviderRun.status, 1, `${noProviderRun.stdout}\n${noProviderRun.stderr}`);
  assert.doesNotMatch(noProviderRun.stderr, /TypeError/);
  assert.match(noProviderRun.stdout, /FAIL R4 provider\.npm/);
  assert.match(noProviderRun.stdout, /\[audit-config\] \d+ passed, \d+ failed/);

  // 2026-12-26 查漏补缺：禁用工具与提示词/插件提醒/文档的一致性护栏。
  // 背景：模板用顶层 tools.<name>=false 关闭 schedule_wakeup/goal/skill 后，INSTRUCTIONS、
  // QG Start-Sleep 提醒与 single-model 文案仍把禁用工具当可用推荐或宣称 goal 保持可用。
  {
    const readRepo = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
    const toolsCfg = cfg.tools && typeof cfg.tools === "object" ? cfg.tools : {};
    const instructionsMd = readRepo("INSTRUCTIONS.md");
    const qgSrc = readRepo("plugin/quality-gate.ts");
    if (toolsCfg.schedule_wakeup === false) {
      assert.doesNotMatch(instructionsMd, /或 `schedule_wakeup`|用 `schedule_wakeup`/);
      assert.doesNotMatch(qgSrc, /schedule_wakeup/);
    }
    if (toolsCfg.skill === false) {
      assert.match(instructionsMd, /\.agents\/skills\/.*SKILL\.md/, "skill 工具关闭时 INSTRUCTIONS 须给出直接 read SKILL.md 的路径");
    }
    if (toolsCfg.goal === false) {
      // 只禁「goal 保持可用/照常」的用户可见宣称，不误伤解释 permission 清理范围的注释。
      const goalClaimRe = /todo\/goal\/dual_review[ 与/]*(?:保持可用|remain available|与 quality-gate)|保留 todo\/goal\/|todo\/goal\/quality-gate 照常/;
      for (const rel of ["INSTRUCTIONS.md", "scripts/single-model.mjs", "docs/GUIDE.md", "docs/GUIDE-EN.md"]) {
        assert.doesNotMatch(readRepo(rel), goalClaimRe, `${rel} 不得宣称 goal 工具随闭环保持可用（tools.goal 已关）`);
      }
    }
    // 层 3 代码文件阈值口径：quality-gate 实现与中英文档一致（防改阈值漏改文档/注释）。
    const thMatch = qgSrc.match(/\(codeEdits\?\.length \?\? 0\) >= (\d+)/);
    assert.ok(thMatch, "isComplexDelivery 须保留 codeEdits 阈值表达式");
    const th = Number(thMatch[1]);
    assert.ok(readRepo("docs/GUIDE.md").includes(`≥${th} 个代码文件`), `GUIDE.md 阈值须与 QG ≥${th} 一致`);
    assert.ok(readRepo("docs/GUIDE-EN.md").includes(`${th}+ code files`), `GUIDE-EN.md 阈值须与 QG ${th}+ 一致`);
  }

  // 2026-12-31 审查回归：auto_decide 纳入 R12 零漂移、并存 hx 旧结构 chunkTimeout 被 R12b 点名、
  // R12c 拒绝非十进制/非整数伪装值、pickDeployedPath 与运行时选路（NO_CFG_FALLBACK 与 baseURL 白名单）一致。
  write();
  const origAutoDecide = cfg.provider.openllamas.options.auto_decide;
  const hadAutoDecide = Object.hasOwn(cfg.provider.openllamas.options, "auto_decide");
  cfg.provider.openllamas.options.auto_decide = { ...(origAutoDecide && typeof origAutoDecide === "object" ? origAutoDecide : {}), model: "audit-drift-probe-model" };
  write();
  const adDrift = run();
  assert.equal(adDrift.status, 1, adDrift.stdout);
  assert.match(adDrift.stdout, /FAIL R12 .*\$\.autoDecide/);
  if (hadAutoDecide) cfg.provider.openllamas.options.auto_decide = origAutoDecide; else delete cfg.provider.openllamas.options.auto_decide;
  write();

  // openllamas 与 hx 并存时 hx.options.chunkTimeout 也必须报 R12b（不能被 openllamas 存在掩盖）。
  cfg.provider.hx = { options: { baseURL: "https://stub.local/v1", chunkTimeout: 5000 } };
  write();
  const bothProvChunk = run();
  assert.equal(bothProvChunk.status, 1, bothProvChunk.stdout);
  assert.doesNotMatch(bothProvChunk.stderr, /TypeError/);
  assert.match(bothProvChunk.stdout, /FAIL R12b .*provider\.hx\.options\.chunkTimeout=5000/);
  delete cfg.provider.hx;
  write();
  const afterHxChunk = run();
  assert.equal(afterHxChunk.status, 0, `removing legacy hx chunkTimeout must restore clean pass:\n${afterHxChunk.stdout}\n${afterHxChunk.stderr}`);

  // R12c 严格整数口径：十六进制/二进制/八进制/指数/小数/0/负数一律 FAIL（运行时不会按预期毫秒生效）。
  for (const badVal of ["0x10", "0b10", "0o10", "1e5", "180.5", 180.5, 0, -5, "0"]) {
    cfg.provider.openllamas.options.sseIdleTimeoutMs = badVal;
    write();
    const rBad = run();
    assert.equal(rBad.status, 1, `sseIdleTimeoutMs=${JSON.stringify(badVal)} must fail:\n${rBad.stdout}`);
    assert.match(rBad.stdout, /FAIL R12c .*部署\.sseIdleTimeoutMs=/);
  }
  cfg.provider.openllamas.options.sseIdleTimeoutMs = originalIdle;
  write();

  // pickDeployedPath 选路：默认目录 kiloDir 放干净基线，KILO_CONFIG_DIR 指向 priDir 放对抗配置。
  const priDir = path.join(tmp, "pri-config");
  fs.mkdirSync(priDir, { recursive: true });
  const priFile = path.join(priDir, "kilo.json");
  write(); // 确保默认目录 deployed 为干净基线

  // ① pri 非 loopback http baseURL + 非法 sseIdleTimeoutMs：运行时跳过 pri 回退默认目录，审计也必须跳过 pri。
  const priNonLoopback = JSON.parse(JSON.stringify(cfg));
  priNonLoopback.provider.openllamas.options.baseURL = "http://remote.evil.example/v1";
  priNonLoopback.provider.openllamas.options.sseIdleTimeoutMs = true;
  fs.writeFileSync(priFile, JSON.stringify(priNonLoopback, null, 2));
  const nonLoopbackPicked = run({ KILO_CONFIG_DIR: priDir, KILO_HX_NO_CFG_FALLBACK: "" });
  assert.equal(nonLoopbackPicked.status, 0, `non-loopback http pri must be skipped for default config:\n${nonLoopbackPicked.stdout}\n${nonLoopbackPicked.stderr}`);
  assert.match(nonLoopbackPicked.stdout, /PASS R12c /);

  // ② pri loopback http baseURL（允许）+ 非法 sseIdleTimeoutMs：审计选中 pri 并报 R12c。
  const priLoopback = JSON.parse(JSON.stringify(priNonLoopback));
  priLoopback.provider.openllamas.options.baseURL = "http://127.0.0.1:9/v1";
  fs.writeFileSync(priFile, JSON.stringify(priLoopback, null, 2));
  const loopbackPicked = run({ KILO_CONFIG_DIR: priDir, KILO_HX_NO_CFG_FALLBACK: "" });
  assert.equal(loopbackPicked.status, 1, loopbackPicked.stdout);
  assert.match(loopbackPicked.stdout, /FAIL R12c .*部署\.sseIdleTimeoutMs=true/);

  // ③ pri 无 baseURL + 非法 sseIdleTimeoutMs：NO_CFG_FALLBACK=1 时运行时只查 pri 目录（候选全部不合规则用 firstExisting），
  //    审计同口径审 pri（R12c FAIL）；不设 NO_CFG_FALLBACK 时回退默认目录干净基线 PASS。
  const priNoBase = JSON.parse(JSON.stringify(priNonLoopback));
  delete priNoBase.provider.openllamas.options.baseURL;
  fs.writeFileSync(priFile, JSON.stringify(priNoBase, null, 2));
  const fbDefault = run({ KILO_CONFIG_DIR: priDir, KILO_HX_NO_CFG_FALLBACK: "" });
  assert.equal(fbDefault.status, 0, `default fallback to clean config must pass:\n${fbDefault.stdout}\n${fbDefault.stderr}`);
  const fbDisabled = run({ KILO_CONFIG_DIR: priDir, KILO_HX_NO_CFG_FALLBACK: "1" });
  assert.equal(fbDisabled.status, 1, fbDisabled.stdout);
  assert.match(fbDisabled.stdout, /FAIL R12c .*部署\.sseIdleTimeoutMs=true/);
  write();

  console.log("[test-audit-config] clean/self-review/pins/missing-subtree/config-dir/desktop-fallback/bom/jsonc/hx-only/no-provider/disabled-tools-threshold passed");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
