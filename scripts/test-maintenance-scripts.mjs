#!/usr/bin/env node
// 维护 PowerShell 脚本离线回归（vacuum-boot.ps1 / kilo-maintenance.ps1）
// ============================================================
// 覆盖 2026-12-10 查漏修复：
//   1) vacuum-boot SQL 经 Start-Process 数组参数被按空格拆散 → 改为显式引号命令行 +
//      .NET Process 真退出码（旧版 -PassThru 在 PS 5.1 取不到 ExitCode，成功也判失败）；
//   2) SYSTEM 开机任务用 $env:USERPROFILE 会指向 systemprofile → -HomeDir 注入安装用户 home；
//   3) Mutex.WaitOne 返回值被丢弃 → 互斥失效；
//   7) error.log/vacuum-boot.log 轮转副本被 KeepLogs 当普通日志清掉；
//   10) -Status 对缺 unresolvedSince 的 flag 空索引崩溃；
//   11) Ensure-VacuumBootstrap 只按快捷方式存在判就绪 → 目标失效时重建；
//   12) mutex 创建/等待异常与真实 busy 分开（SKIP unavailable ≠ busy）；
//   13) -InstallStartup/-Register 成功清除 vacuum-bootstrap.disabled 哨兵；
//   14) sqlite3 探测补 Git usr/bin 标准路径（与 db-maintain.sh 同口径）。
// 只读/临时沙箱：不注册计划任务、不碰真实维护状态、不对真实 kilo.db 做 VACUUM。
// 用法：node scripts/test-maintenance-scripts.mjs
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");
const VB = path.join(ROOT, "scripts", "vacuum-boot.ps1");
const KM = path.join(ROOT, "scripts", "kilo-maintenance.ps1");
const PS = "powershell.exe";

let pass = 0, fail = 0;
const failed = [];
const t = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  ok: ${name}`); }
  else { fail++; failed.push(name); console.log(`  FAIL: ${name}${extra ? ` — ${extra}` : ""}`); }
};
const skip = (name, why) => console.log(`  skip: ${name}（${why}）`);

// ── 0) kilo-metrics 运维计数（纯文件口径，跨平台；先于 Windows-only 分支）─────────
{
  const kmMod = await import(pathToFileURL(path.join(ROOT, "scripts", "kilo-metrics.mjs")).href);
  const { collectOpsMetrics, formatOpsLines } = kmMod;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "km-data-"));
  const mem = path.join(dataDir, "memory");
  fs.mkdirSync(path.join(mem, "proj-a"), { recursive: true });
  fs.mkdirSync(path.join(mem, "proj-b"), { recursive: true });
  fs.writeFileSync(path.join(mem, "recall-repair-stats.json"), JSON.stringify({ shells: 4, repaired: 3, empty: 1 }));
  fs.writeFileSync(path.join(mem, "gate-stats.json"), JSON.stringify({ degradations: 2, verifySkips: 1, reviewAccepts: 1, reviewRoundsTotal: 2, reviewRoundMax: 2 }));
  fs.writeFileSync(path.join(mem, "proj-a", "project.md"), "- review_residual_a :: 待人工补审\n- review_unreviewed_b :: 未审交付\n普通行不算\n");
  fs.writeFileSync(path.join(mem, "proj-a", "corrections.md"), "- review_residual_c :: 修正 2026-12-24\n");
  fs.writeFileSync(path.join(mem, "proj-b", "project.md"), "无标记内容\n");
  const ops = collectOpsMetrics({ dataDir });
  t("kilo-metrics：recall 统计读出（shells/repaired/empty）",
    () => ops.recallRepair && ops.recallRepair.shells === 4 && ops.recallRepair.empty === 1);
  t("kilo-metrics：门禁计数读出（degradations/verifySkips/reviewAccepts/reviewRounds）",
    () => ops.gateStats && ops.gateStats.degradations === 2 && ops.gateStats.verifySkips === 1
      && ops.gateStats.reviewAccepts === 1 && ops.gateStats.reviewRoundsTotal === 2 && ops.gateStats.reviewRoundMax === 2);
  t("kilo-metrics：残余/未审沉淀条目按行统计（project.md + corrections.md）",
    () => ops.residual.residualCount === 2 && ops.residual.unreviewedCount === 1 && ops.residual.filesScanned === 3);

  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "km-empty-"));
  const opsEmpty = collectOpsMetrics({ dataDir: emptyDir });
  t("kilo-metrics：无统计文件 → null 字段 + 零计数 + 不抛错",
    () => opsEmpty.recallRepair === null && opsEmpty.gateStats === null
      && opsEmpty.residual.residualCount === 0 && opsEmpty.residual.filesScanned === 0);

  fs.writeFileSync(path.join(mem, "gate-stats.json"), "{ broken");
  t("kilo-metrics：坏 JSON → null（不抛错、不吞掉其它字段）",
    () => collectOpsMetrics({ dataDir }).gateStats === null && collectOpsMetrics({ dataDir }).recallRepair !== null);

  // 符号链接逃逸防护：memory 下的链接不得把数据目录外的文件读进来
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "km-outside-"));
  fs.writeFileSync(path.join(outside, "project.md"), "- review_residual_outside :: 越界\n");
  let linked = true;
  try {
    fs.symlinkSync(outside, path.join(mem, "linked-dir"), "junction");
  } catch {
    linked = false;
  }
  if (linked) {
    t("kilo-metrics：符号链接目录不被扫描（防越界读取）",
      () => collectOpsMetrics({ dataDir }).residual.residualCount === 2);
  } else {
    skip("kilo-metrics：符号链接目录不被扫描", "当前环境无创建链接权限");
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(emptyDir, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });

  // 行为兜底：主模块守卫不得把 CLI 变成静默 exit 0 假绿
  const cli = spawnSync(process.execPath, [path.join(ROOT, "scripts", "kilo-metrics.mjs"), "--help"], { encoding: "utf8" });
  t("kilo-metrics：CLI 真跑 --help → exit 0 且输出用法（主模块守卫未误关）",
    () => cli.status === 0 && String(cli.stdout ?? "").includes("用法"));

  // 口径文案：empty/shells 是「未补出率」而非宿主原始空壳率（shells 只统计本地实际替换次数）
  const fmtLines = formatOpsLines(ops).join("\n");
  t("kilo-metrics：recall 展示文案标注本地替换与补出率（75.0%），不误标为宿主空壳率",
    () => fmtLines.includes("本地替换 4 次") && fmtLines.includes("补出片段 3") && fmtLines.includes("补出率 75.0%") &&
      !/空壳率\s*\d/.test(fmtLines) && formatOpsLines(opsEmpty).some((l) => l.includes("recall 本地补齐") && l.includes("无记录")));

  // ── 交付结果指标（2026-12-30）：裁决/验证识别 + 纯汇总 + 文本段（跨平台离线）──
  const {
    summarizeDeliveryOutcomes, formatDeliveryLines, classifyReviewVerdict,
    isDegradedReview, isVerifyCommand, isMaskedVerifyCommand,
  } = kmMod;
  t("kilo-metrics：dual_review 裁决分类（通过/不通过/有条件通过/无法裁决/缺段）",
    () => classifyReviewVerdict("## 裁决\n通过") === "pass"
      && classifyReviewVerdict("## 裁决\n不通过") === "fail"
      && classifyReviewVerdict("## 裁决\n有条件通过：修完五项后通过。") === "fail"
      && classifyReviewVerdict("## 裁决\n无法裁决") === "inconclusive"
      && classifyReviewVerdict("正文通过但没有裁决段") === "unknown"
      && isDegradedReview("> 降级复核：正向 fallback\n## 裁决\n通过")
      && isDegradedReview("> 同源复核：single 模式")
      && !isDegradedReview("## 裁决\n通过"));
  t("kilo-metrics：验证命令识别与遮蔽近似（|| true/; echo 遮蔽，&& 不遮蔽）",
    () => isVerifyCommand("node scripts/test-quality-gate.mjs") && isVerifyCommand("npm test")
      && isVerifyCommand("node scripts/run-all-tests.mjs") && !isVerifyCommand("echo hi")
      && !isVerifyCommand("node scripts/test-x.mjs --help")
      && isMaskedVerifyCommand("node scripts/test-x.mjs || true")
      && isMaskedVerifyCommand("node scripts/test-x.mjs; echo done")
      && !isMaskedVerifyCommand("node scripts/test-x.mjs && echo done"));
  const dSessions = [
    { id: "s1", editTimes: [0], verifications: [{ ts: 120000, exit: 0 }] },
    { id: "s2", editTimes: [0, 60000], verifications: [{ ts: 30000, exit: 1 }, { ts: 180000, exit: 0 }] },
    { id: "s3", editTimes: [0], verifications: [{ ts: 1500, exit: 0, masked: true }] },
    { id: "s4", editTimes: [], verifications: [] },
  ];
  const dReviews = [
    { text: "## 裁决\n通过" }, { text: "## 裁决\n不通过" },
    { text: "## 裁决\n无法裁决" }, { text: "> 降级复核：x\n## 裁决\n通过" },
  ];
  const dGate = { degradations: 4, verifySkips: 1, reviewAccepts: 1, reviewRoundsTotal: 2, reviewPasses: 3, reviewRoundMax: 2 };
  const del = summarizeDeliveryOutcomes({ sessions: dSessions, reviews: dReviews, gateStats: dGate });
  t("kilo-metrics：交付结果纯汇总（一次通过率/返工/周期/审查必修率/逃生门占比）",
    () => del.codeSessions === 3 && del.verifySessions === 2 && del.unverifiedCodeSessions === 1
      && del.firstPassSessions === 1 && del.firstPassRate === 0.5 && del.failedVerifications === 1
      && del.reworkSessions === 1 && del.cycleMs.samples === 2 && del.cycleMs.p50 === 120000 && del.cycleMs.avg === 150000
      && del.reviews.total === 4 && del.reviews.pass === 2 && del.reviews.fail === 1 && del.reviews.inconclusive === 1
      && Math.abs(del.reviews.fixRate - 1 / 3) < 1e-9 && del.reviews.degraded === 1
      && del.gate.escapeShare === 0.5 && Math.abs(del.gate.cumulativeReviewFixRate - 0.4) < 1e-9);
  const delFmt = formatDeliveryLines(del).join("\n");
  t("kilo-metrics：交付结果文本段包含一次通过率/返工/周期/审查必修率/累计必修率/逃生门占比",
    () => delFmt.includes("[交付结果]") && delFmt.includes("代码会话 3") && delFmt.includes("未观察到验证 1")
      && delFmt.includes("50.0%（1/2") && delFmt.includes("返工会话         : 1")
      && delFmt.includes("p50 2.0 min / 平均 2.5 min") && delFmt.includes("审查必修率 33.3%")
      && delFmt.includes("累计必修率 40.0%") && delFmt.includes("占降级 4 的 50.0%"));

  // --data-dir 带引号 ~ 展开（与 --db 同口径）：真实最小 sqlite 库 + 假 HOME/USERPROFILE 端到端验证
  {
    const { DatabaseSync } = await import("node:sqlite");
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "km-home-"));
    const opsRel = path.join("ops-dir", "memory");
    fs.mkdirSync(path.join(homeDir, opsRel), { recursive: true });
    fs.writeFileSync(path.join(homeDir, opsRel, "recall-repair-stats.json"), JSON.stringify({ shells: 7, repaired: 5, empty: 2 }));
    const miniDb = path.join(homeDir, "mini.db");
    const db = new DatabaseSync(miniDb);
    db.exec("CREATE TABLE part (session_id TEXT, time_created INTEGER, message_id TEXT, data TEXT); CREATE TABLE message (id TEXT, data TEXT);");
    db.close();
    const kmCli = path.join(ROOT, "scripts", "kilo-metrics.mjs");
    const rTilde = spawnSync(process.execPath, [kmCli, "--all", "--json", "--days", "1", "--db", miniDb, "--data-dir", "~/ops-dir"], {
      encoding: "utf8",
      env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir },
    });
    let parsed = null;
    try { parsed = JSON.parse(String(rTilde.stdout || "")); } catch { /* 解析失败下面断言报错 */ }
    t("kilo-metrics：--data-dir '~/ops-dir' 按 HOME 展开并读到对应统计文件（exit 0）",
      () => rTilde.status === 0 && parsed?.ops?.recallRepair?.shells === 7 && parsed?.ops?.recallRepair?.repaired === 5
        && parsed?.delivery?.codeSessions === 0,
      `status=${rTilde.status} err=${String(rTilde.stderr || "").slice(0, 200)}`);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }

  // 交付结果端到端：tool part（edit/bash exit/dual_review）+ 默认会话路径 + gate-stats
  {
    const { DatabaseSync } = await import("node:sqlite");
    const e2eDir = fs.mkdtempSync(path.join(os.tmpdir(), "km-delivery-"));
    fs.mkdirSync(path.join(e2eDir, "memory"), { recursive: true });
    fs.writeFileSync(path.join(e2eDir, "memory", "gate-stats.json"), JSON.stringify(dGate));
    const e2eDb = path.join(e2eDir, "e2e.db");
    const db = new DatabaseSync(e2eDb);
    db.exec("CREATE TABLE session (id TEXT, time_updated INTEGER); CREATE TABLE part (session_id TEXT, time_created INTEGER, message_id TEXT, data TEXT); CREATE TABLE message (id TEXT, data TEXT);");
    const now = Date.now();
    const insS = db.prepare("INSERT INTO session (id, time_updated) VALUES (?, ?)");
    const insP = db.prepare("INSERT INTO part (session_id, time_created, message_id, data) VALUES (?, ?, ?, ?)");
    insS.run("s1", now);
    const part = (sid, ts, obj) => insP.run(sid, ts, "m1", JSON.stringify(obj));
    part("s1", now - 400000, { type: "tool", tool: "edit", state: { status: "completed", input: { filePath: "E:/repo/src/a.ts" } } });
    part("s1", now - 300000, { type: "tool", tool: "bash", state: { status: "completed", input: { command: "node scripts/test-a.mjs" }, metadata: { exit: 1 } } });
    part("s1", now - 200000, { type: "tool", tool: "edit", state: { status: "completed", input: { filePath: "E:/repo/src/a.ts" } } });
    part("s1", now - 100000, { type: "tool", tool: "bash", state: { status: "completed", input: { command: "node scripts/test-a.mjs" }, metadata: { exit: 0 } } });
    part("s1", now - 90000, { type: "tool", tool: "dual_review", state: { status: "completed", output: "## 裁决\n不通过\n## 必须修复项\n1. x" } });
    db.close();
    const kmCli = path.join(ROOT, "scripts", "kilo-metrics.mjs");
    const r = spawnSync(process.execPath, [kmCli, "--json", "--days", "1", "--sessions", "10", "--db", e2eDb, "--data-dir", e2eDir], { encoding: "utf8" });
    let parsed = null;
    try { parsed = JSON.parse(String(r.stdout || "")); } catch { /* 下面断言报错 */ }
    t("kilo-metrics：端到端 DB 汇总代码会话/验证一次通过率/返工/审查裁决/逃生门占比（exit 0）",
      () => r.status === 0 && parsed?.delivery?.codeSessions === 1 && parsed.delivery.verifySessions === 1
        && parsed.delivery.firstPassRate === 0 && parsed.delivery.failedVerifications === 1 && parsed.delivery.reworkSessions === 1
        && parsed.delivery.reviews.total === 1 && parsed.delivery.reviews.fail === 1 && parsed.delivery.gate.escapeShare === 0.5,
      `status=${r.status} err=${String(r.stderr || "").slice(0, 200)}`);
    fs.rmSync(e2eDir, { recursive: true, force: true });
  }
}

if (process.platform !== "win32") {
  console.log("非 Windows：维护脚本为 PowerShell/计划任务实现，整套跳过");
  process.exit(0);
}

const vbSrc = fs.readFileSync(VB, "utf8");
const kmSrc = fs.readFileSync(KM, "utf8");
const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;
const psPath = (p) => p.replace(/\//g, "\\");

function rm(dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { } }
function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

// ── 1) 静态契约（不依赖 sqlite3/PowerShell 的回归钉死）────────────────────
console.log("== 1) vacuum-boot 静态契约 ==");
t("SQL 与 DB 路径作为带引号的单个 argv 传入（不再用数组自动拆分）",
  /\$argLine = '"?\{0\}"? "\{1\}"' -f \$DbFile, \$vacuumSql/.test(vbSrc) &&
  /\$psi\.Arguments = \$argLine/.test(vbSrc) &&
  !/-ArgumentList @\(\$DbFile/.test(vbSrc));
t("使用 .NET Process 取真实退出码（PS 5.1 -PassThru ExitCode 恒空）",
  /\$psi\.UseShellExecute = \$false/.test(vbSrc) && /\$rc = \$proc\.ExitCode/.test(vbSrc));
t("-HomeDir 参数保留用于遗留任务/手动/离线测试（用户态登录通道无需）",
  /\[string\]\$HomeDir/.test(vbSrc) && /\$DbFile\s*=\s*Join-Path \$Home_/.test(vbSrc) &&
  /systemprofile/.test(vbSrc));
t("vacuum-boot 自身检查 opt-out 哨兵；manual 显式豁免并在日志说明",
  /vacuum-bootstrap\.disabled/.test(vbSrc) && /Trigger -eq 'manual'/.test(vbSrc) &&
  /SKIP disabled/.test(vbSrc) && /NOTE manual/.test(vbSrc));
t("Mutex.WaitOne 返回值参与判定（旧版无条件 true）",
  /\$HaveMutex = \[bool\]\$Mutex\.WaitOne/.test(vbSrc));
t("mutex 创建/等待异常与真实 busy 使用不同 SKIP 文案（unavailable ≠ busy）",
  /SKIP mutex busy/.test(vbSrc) && /SKIP mutex unavailable/.test(vbSrc) &&
  /if \(\$MutexUnavailable\)/.test(vbSrc) && /\$MutexError/.test(vbSrc));
t("无 flag 早退先于互斥创建（健康登录不写 mutex 证据）",
  vbSrc.indexOf("Test-Path -LiteralPath $FlagFile") > 0 &&
  vbSrc.indexOf("New-Object System.Threading.Mutex") > vbSrc.indexOf("Test-Path -LiteralPath $FlagFile"));
t("mutex unavailable 以 1 退出，真实 busy 仍 0（手动 -VacuumNow 不再假成功）",
  /SKIP mutex unavailable[\s\S]{0,200}exit 1/.test(vbSrc) &&
  /SKIP mutex busy[\s\S]{0,120}exit 0/.test(vbSrc));

t("与日常维护共用 run.lock（登录 VACUUM 不与 DELETE/PRAGMA 并发）",
  /Join-Path \$MaintDir 'run\.lock'/.test(vbSrc) && /SKIP maintenance lock busy/.test(vbSrc) &&
  /New-Item -ItemType Directory -Force -Path \$MaintDir/.test(vbSrc) &&
  /ABORT maintenance lock error/.test(vbSrc));

console.log("== 2) kilo-maintenance 静态契约 ==");
// 安全硬约束（2026-12-10）：SYSTEM 执行用户可写仓库脚本 = 提权面，禁止再创建/更新。
t("已废止 SYSTEM 开机任务创建：无 SYSTEM principal / 无该任务注册 / 无 -Trigger boot",
  !/New-ScheduledTaskPrincipal[^\n]*SYSTEM/.test(kmSrc) &&
  !/Register-ScheduledTask -TaskName \$BootTaskName/.test(kmSrc) &&
  !/-Trigger boot/.test(kmSrc));
const bootFn = kmSrc.slice(kmSrc.indexOf("function Remove-LegacyBootTask"), kmSrc.indexOf("function Ensure-VacuumBootstrap"));
t("管理员可用时清理遗留 kilo-vacuum-boot（非提权只提示；不做 ProgramData ACL 方案）",
  /Unregister-ScheduledTask -TaskName \$BootTaskName/.test(bootFn) &&
  /IsInRole/.test(bootFn) && /已废止/.test(bootFn) &&
  !/Copy-Item[^\n]*ProgramData/.test(kmSrc));
t("KeepLogs 轮转排除 rotated/错误证据文件",
  /-notmatch '-rotated-'/.test(kmSrc) && /-notmatch '-error\\\.log\$'/.test(kmSrc));
t("-Status 对缺 unresolvedSince 的 flag 空索引安全",
  /\$sinceMatch\.Matches\[0\]\.Groups\[1\]\.Value/.test(kmSrc) &&
  !/\(Select-String -LiteralPath \$FlagFile -Pattern '\^unresolvedSince=\(\.\+\)\$' \| Select-Object -Last 1\)\.Matches/.test(kmSrc));
const bootstrapFn = kmSrc.slice(kmSrc.indexOf("function Ensure-VacuumBootstrap"), kmSrc.indexOf("function Get-MaintenanceTask"));
t("Ensure-VacuumBootstrap 回读快捷方式目标并重建失效项",
  /-File\\s\+"\(\[\^"\]\+\)"/.test(bootstrapFn) && /Test-Path -LiteralPath \$lnkTarget/.test(bootstrapFn) &&
  /Remove-Item -LiteralPath \$BootstrapLnk/.test(bootstrapFn));
t("已存在的旧自愈快捷方式也升级为最小化启动",
  /\$checkLnk\.WindowStyle -ne 7/.test(bootstrapFn) && /\$checkLnk\.WindowStyle = 7; \$checkLnk\.Save\(\)/.test(bootstrapFn));
t("opt-out 哨兵会移除已有登录 lnk（不只阻止新装；检查先于 flag 早退）",
  /BootstrapDisabled/.test(bootstrapFn) && /Remove-Item -LiteralPath \$BootstrapLnk/.test(bootstrapFn) &&
  /已移除登录自愈快捷方式/.test(bootstrapFn) &&
  bootstrapFn.indexOf("$BootstrapDisabled") < bootstrapFn.indexOf("$FlagFile"));

// 2026-12-11：健康早退分支也必须升级老 lnk 的窗口样式（旧版只修 flag 存在分支）。
const noFlagBranch = bootstrapFn.slice(
  bootstrapFn.indexOf("if (-not (Test-Path -LiteralPath $FlagFile))"),
  bootstrapFn.indexOf("# 快捷方式「存在」不等于"));
t("无 flag 健康早退分支也升级既有 lnk WindowStyle=7",
  noFlagBranch.length > 0 && /WindowStyle -ne 7/.test(noFlagBranch) &&
  /WindowStyle = 7; \$lnkHealthy\.Save\(\)/.test(noFlagBranch) && /return/.test(noFlagBranch));

// 2026-12-11：-InstallStartup / -Register 成功要清除 opt-out 哨兵（恢复完整自启语义）。
const startupFn = kmSrc.slice(kmSrc.indexOf("function Install-StartupShortcut"), kmSrc.indexOf("if ($Status)"));
t("-InstallStartup 成功后清除 vacuum-bootstrap.disabled 哨兵",
  /Remove-Item -LiteralPath \$BootstrapDisabled/.test(startupFn) &&
  /已清除 vacuum-bootstrap\.disabled/.test(startupFn));
const registerBranch = kmSrc.slice(kmSrc.indexOf("if ($Register)"), kmSrc.indexOf("if ($DbStatus)"));
t("-Register 成功后清除 vacuum-bootstrap.disabled 哨兵（回读校验之后）",
  /Remove-Item -LiteralPath \$BootstrapDisabled/.test(registerBranch) &&
  /已清除 vacuum-bootstrap\.disabled/.test(registerBranch) &&
  registerBranch.indexOf("$missingTasks") < registerBranch.indexOf("$BootstrapDisabled"));

// 2026-12-11：sqlite3 探测补 Git for Windows usr/bin（与 db-maintain.sh 同口径）。
const resolveSqliteKm = kmSrc.slice(kmSrc.indexOf("function Resolve-Sqlite3"), kmSrc.indexOf("function Invoke-StateDirHygiene"));
t("kilo-maintenance sqlite3 探测含 Git usr/bin 标准路径",
  /Git\\usr\\bin\\sqlite3\.exe/.test(resolveSqliteKm) && /SQLite\\sqlite3\.exe/.test(resolveSqliteKm));
const resolveSqliteVb = vbSrc.slice(vbSrc.indexOf("function Resolve-Sqlite3"), vbSrc.indexOf("$sqlite = Resolve-Sqlite3 $SqlitePath"));
t("vacuum-boot sqlite3 探测含 Git usr/bin 标准路径",
  /Git\\usr\\bin\\sqlite3\.exe/.test(resolveSqliteVb) && /SQLite\\sqlite3\.exe/.test(resolveSqliteVb));

t("-VacuumNow 未找到 sqlite3 时省略可选参数（保留 ABORT 证据，不在 binder 阶段崩）",
  /if \(\$sqlite\) \{ \$vacuumArgs \+= @\('-SqlitePath', \$sqlite\) \}/.test(kmSrc) &&
  /\$psExe = Resolve-PsHostExe\s*\n\s*& \$psExe @vacuumArgs/.test(kmSrc));

// 2026-12-29：宿主解释器统一解析（pwsh 7 下不再回退 5.1）+ repo-root.txt 跨改名定位锚点。
const kmNorm = kmSrc.replace(/\r\n/g, "\n");
t("快捷方式/计划任务/-VacuumNow 全部使用 Resolve-PsHostExe，不再硬编码 powershell.exe 调用",
  /function Install-StartupShortcut \{\s*\$ps = Resolve-PsHostExe/.test(kmNorm) &&
  /\$ps = Resolve-PsHostExe/.test(bootstrapFn) &&
  !/\(Get-Command powershell\.exe\)/.test(kmSrc) &&
  (registerBranch.match(/New-ScheduledTaskAction -Execute \$psExe/g) || []).length === 2 &&
  !/New-ScheduledTaskAction -Execute 'powershell\.exe'/.test(kmSrc));
t("Save-RepoRootEvidence 定义后立即在所有入口分支前调用（覆盖 -Status/-InstallStartup 等早退）",
  /function Save-RepoRootEvidence \{[\s\S]*?\n\}\nSave-RepoRootEvidence/.test(kmNorm) &&
  kmNorm.indexOf("Save-RepoRootEvidence\n") > 0 &&
  kmNorm.indexOf("Save-RepoRootEvidence\n") < kmNorm.indexOf("if ($Status)"));
{
  const instNorm = fs.readFileSync(path.join(ROOT, "install.ps1"), "utf8").replace(/\r\n/g, "\n");
  const anchorIdx = instNorm.indexOf("# ---------- 心跳自动补跑定位锚点");
  const anchorBlockStart = instNorm.indexOf("if (-not $DryRun -and -not $Check) {", anchorIdx);
  const healIdx = instNorm.indexOf("# ---------- 登录自启快捷方式自愈");
  const blockStart = instNorm.indexOf("if (-not $DryRun -and -not $Check) {", healIdx);
  const healBlock = instNorm.slice(blockStart, instNorm.indexOf("if ($Check -and", blockStart));
  const anchorBlock = instNorm.slice(anchorBlockStart, healIdx);
  t("install.ps1 在真实下发分支（-not $DryRun -and -not $Check）内写 repo-root.txt（锚点块独立于自启自愈块）",
    anchorIdx > 0 && anchorBlockStart > anchorIdx && healIdx > anchorBlockStart &&
    anchorBlock.indexOf("repo-root.txt") > 0 && !anchorBlock.includes("$startupDir =") &&
    !healBlock.includes("repo-root.txt"));
  t("install.ps1 自启修复用 $psExe 且绝不调用 Register-ScheduledTask / -Register",
    /& \$psExe -NoLogo -NoProfile -ExecutionPolicy Bypass -File \$maintScript -InstallStartup/.test(healBlock) &&
    !/Register-ScheduledTask|-Register/.test(healBlock) &&
    healBlock.indexOf("$psExe") < healBlock.indexOf("kilo-maintenance.lnk"));
}

t("登录自启/自愈快捷方式先最小化再 Hidden（不再以 Normal 窗口启动）",
  (kmSrc.match(/\$lnk\.WindowStyle = 7/g) || []).length === 2 &&
  (kmSrc.match(/-WindowStyle Hidden/g) || []).length >= 4);
t("计划任务同样显式隐藏 PowerShell 窗口",
  /New-ScheduledTaskAction[\s\S]*?-WindowStyle Hidden[^\n]*-CleanupOnly/.test(kmSrc) &&
  /New-ScheduledTaskAction[\s\S]*?-WindowStyle Hidden[^\n]*-RunOnce/.test(kmSrc));

{
  const cleanupFn = kmSrc.slice(kmSrc.indexOf("function Invoke-Cleanup"), kmSrc.indexOf("function Invoke-DbMaintain"));
  t("storage-maintain exit 2 在清理入口按部分成功处理（与 db-maintain 同口径）",
    /\$rc2 -eq 2/.test(cleanupFn) && /\$rc2 = 0/.test(cleanupFn) && /部分删除失败/.test(cleanupFn));
}
t("自愈安装失败只记录证据，不将已成功维护改成失败",
  /ABORT_BOOTSTRAP_SHORTCUT/.test(bootstrapFn) && /本轮维护结果不变/.test(bootstrapFn) &&
  /Add-BootstrapEvidence 'ABORT sqlite3 not found/.test(kmSrc));
t("WMI 缺 CreationDate 时保护性跳过（不让整轮维护 trap）",
  /\$null -eq \$p\.CreationDate/.test(kmSrc) && /\$protected\+\+; continue/.test(kmSrc));

t("WMI 不可用时孤儿收割 best-effort 跳过（不让成功维护 trap 失败）",
  /Get-CimInstance Win32_Process -ErrorAction Stop/.test(kmSrc) && /WMI 进程枚举不可用/.test(kmSrc));
t("-UninstallStartup 同时移除 bootstrap 并写禁用哨兵",
  /Remove-Item -LiteralPath \$BootstrapLnk/.test(kmSrc) && /disabled by -UninstallStartup/.test(kmSrc));

// ── 3) 真实 sqlite3 端到端（有 sqlite3 才跑；临时库只在本测试目录）────────
console.log("== 3) vacuum-boot 端到端（SQL quoting + HomeDir + 退出码）==");
const sqlite = (() => {
  const r = spawnSync("where.exe", ["sqlite3.exe"], { encoding: "utf8" });
  return (r.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || "";
})();
if (!sqlite) {
  skip("SQL quoting/HomeDir 端到端", "未找到 sqlite3.exe");
} else {
  const home = tmp("kilo-maint test "); // 故意带空格：验证路径也作为单个 argv
  const dbDir = path.join(home, ".local", "share", "kilo");
  const maint = path.join(home, ".local", "state", "kilo", "maintenance");
  const db = path.join(dbDir, "kilo.db");
  const flag = path.join(maint, "vacuum-needed.flag");
  try {
    fs.mkdirSync(dbDir, { recursive: true });
    fs.mkdirSync(maint, { recursive: true });
    fs.writeFileSync(flag, "unresolvedSince=2020-01-01T00:00:00Z\n");
    spawnSync(sqlite, [db, "PRAGMA auto_vacuum=0; CREATE TABLE t(x); INSERT INTO t VALUES(1);"], { encoding: "utf8" });
    const harness = path.join(home, "run.ps1");
    // Get-Process 桩：测试机可能常驻 kilo.exe，写者门禁会让脚本在 VACUUM 前退出；
    // 本节只验证 SQL/参数/退出码链路，写者门禁由 db-maintain 测试与静态契约覆盖。
    // 注意参数名必须与调用侧一致（-SqlitePath）：简单脚本里未声明的命名参数会被吞进
    // $args，旧写法 $Sqlite 会让注入路径落空、静默回落 PATH 上的 sqlite3，端到端变成假绿。
    fs.writeFileSync(harness, `param([string]$HomeDir,[string]$SqlitePath)
function Get-Process { [CmdletBinding()] param([string]$Name) }
& ${psQuote(psPath(VB))} -Trigger manual -HomeDir $HomeDir -SqlitePath $SqlitePath
exit $LASTEXITCODE
`);
    const r = spawnSync(PS, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", harness,
      "-HomeDir", home, "-SqlitePath", sqlite], { encoding: "utf8", timeout: 120000 });
    const av = spawnSync(sqlite, [db, "PRAGMA auto_vacuum;"], { encoding: "utf8" }).stdout.trim();
    const log = fs.existsSync(path.join(maint, "vacuum-boot.log"))
      ? fs.readFileSync(path.join(maint, "vacuum-boot.log"), "utf8") : "";
    t("脚本退出码 0", r.status === 0, `status=${r.status} stderr=${(r.stderr || "").slice(-300)}`);
    t("多语句 SQL 全部执行：auto_vacuum 0→2", av === "2", `auto_vacuum=${av}`);
    t("退出码解析成功（日志 rc=0，非旧版空值 FAILED）", /rc=0/.test(log) && !/FAILED rc=/.test(log),
      log.split(/\r?\n/).slice(-3).join(" | "));
    t("成功后删除 flag", !fs.existsSync(flag));
    t("-HomeDir 生效：日志/flag 都在注入的 home 下", /DONE vacuum boot/.test(log));
  } finally { rm(home); }
}

// ── 4) opt-out 哨兵：自动 trigger 安全退出，manual 显式豁免 ────────────────
console.log("== 4) vacuum-bootstrap.disabled 哨兵 ==");
{
  const home = tmp("kilo-maint disabled ");
  const maint = path.join(home, ".local", "state", "kilo", "maintenance");
  fs.mkdirSync(maint, { recursive: true });
  fs.writeFileSync(path.join(maint, "vacuum-bootstrap.disabled"), "");
  fs.writeFileSync(path.join(maint, "vacuum-needed.flag"), "unresolvedSince=2020-01-01T00:00:00Z\n");
  try {
    let r = spawnSync(PS, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", VB,
      "-Trigger", "login", "-HomeDir", home, "-SqlitePath", sqlite || "sqlite3.exe"],
    { encoding: "utf8", timeout: 60000 });
    let log = fs.existsSync(path.join(maint, "vacuum-boot.log"))
      ? fs.readFileSync(path.join(maint, "vacuum-boot.log"), "utf8") : "";
    t("自动 trigger 遇哨兵 exit 0 且日志 SKIP disabled", r.status === 0 && /SKIP disabled/.test(log),
      `status=${r.status} log=${log.trim().split(/\r?\n/).slice(-1)[0] || ""}`);
    r = spawnSync(PS, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", VB,
      "-Trigger", "manual", "-HomeDir", home, "-SqlitePath", sqlite || "sqlite3.exe"],
    { encoding: "utf8", timeout: 60000 });
    log = fs.existsSync(path.join(maint, "vacuum-boot.log"))
      ? fs.readFileSync(path.join(maint, "vacuum-boot.log"), "utf8") : "";
    t("manual 显式豁免哨兵并继续执行（日志 NOTE manual + START）",
      /NOTE manual/.test(log) && /START vacuum-boot \(Trigger=manual\)/.test(log),
      log.trim().split(/\r?\n/).slice(-2).join(" | "));
  } finally { rm(home); }
}

// ── 5) Mutex 互斥（真实并发，独立持有者进程）─────────────────────────────
console.log("== 5) vacuum-boot 全局互斥 ==");
{
  const home = tmp("kilo-maint mutex ");
  const maint = path.join(home, ".local", "state", "kilo", "maintenance");
  fs.mkdirSync(maint, { recursive: true });
  const ready = path.join(home, "ready.txt");
  const release = path.join(home, "release.txt");
  const done = path.join(home, "done.txt");
  const holder = path.join(home, "hold.ps1");
  // 持锁窗口用 ready/release 文件控制，不再固定 sleep 8s：慢机上测试进程启动稍慢
  // 不会被误判为「锁未占用」，测试结束也能立即通知释放（避免强杀留下 AbandonedMutex）。
  // done 文件只用于同步等待（Atomics.wait 阻塞事件循环，不能依赖 child.exitCode）。
  fs.writeFileSync(holder, `$m = New-Object System.Threading.Mutex($false,'Global\\kilo-vacuum')
try { $got = $m.WaitOne([timespan]::Zero) } catch [System.Threading.AbandonedMutexException] { $got = $true }
if (-not $got) { exit 1 }
Set-Content -LiteralPath ${psQuote(psPath(ready))} -Value 'ok'
$deadline = (Get-Date).AddSeconds(120)
while (-not (Test-Path -LiteralPath ${psQuote(psPath(release))}) -and (Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 50
}
try { $m.ReleaseMutex() } catch {}
Set-Content -LiteralPath ${psQuote(psPath(done))} -Value 'ok'
`);
  const child = spawn(PS, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", holder], { stdio: "ignore" });
  try {
    const deadline = Date.now() + 20000;
    while (!fs.existsSync(ready) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    if (!fs.existsSync(ready)) {
      skip("互斥争用", "持有者进程未在 20s 内就绪");
    } else {
      const r = spawnSync(PS, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", VB,
        "-Trigger", "manual", "-HomeDir", home, "-SqlitePath", sqlite || "sqlite3.exe"],
      { encoding: "utf8", timeout: 60000 });
      const log = fs.existsSync(path.join(maint, "vacuum-boot.log"))
        ? fs.readFileSync(path.join(maint, "vacuum-boot.log"), "utf8") : "";
      t("锁被占用时安全跳过并退出 0（真实 busy）", r.status === 0 && /SKIP mutex busy/.test(log),
        `status=${r.status} log=${log.trim().split(/\r?\n/).slice(-1)[0] || ""}`);
      t("真实 busy 不误写 unavailable 文案", !/SKIP mutex unavailable/.test(log));
    }
  } finally {
    try { fs.writeFileSync(release, ""); } catch { }
    // 通知持有者释放后等待 done 标记；强杀只作兜底（AbandonedMutex 会影响后续运行）。
    if (fs.existsSync(ready)) {
      const exitDeadline = Date.now() + 10000;
      while (!fs.existsSync(done) && Date.now() < exitDeadline) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
    try { child.kill(); } catch { }
    rm(home);
  }
}

// ── 6) -Status 对缺 unresolvedSince 的 flag 不崩溃（只读）──────────────────
console.log("== 6) -Status null-safe（缺 unresolvedSince）==");
{
  const home = tmp("kilo-maint status ");
  const maint = path.join(home, ".local", "state", "kilo", "maintenance");
  fs.mkdirSync(maint, { recursive: true });
  fs.writeFileSync(path.join(maint, "vacuum-needed.flag"), "reason=legacy flag without unresolvedSince\n");
  fs.writeFileSync(path.join(maint, "heartbeat-autoheal.json"), JSON.stringify({
    lastAttemptAt: 1767000000000, pid: null, lastError: "boom-marker", nextRetryAt: 1767000900000,
  }) + "\n");
  const harness = path.join(home, "status.ps1");
  fs.writeFileSync(harness, `param([string]$FakeHome)
Remove-Variable HOME -Force -ErrorAction SilentlyContinue
$HOME = $FakeHome
& ${psQuote(psPath(KM))} -Status
exit $LASTEXITCODE
`);
  try {
    const r = spawnSync(PS, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", harness,
      "-FakeHome", home], { encoding: "utf8", timeout: 60000 });
    const out = (r.stdout || "") + (r.stderr || "");
    // 只断言 ASCII 锚点，避免控制台编码差异造成假红
    t("-Status 正常退出（旧版空链索引抛 'Cannot index into a null array'）",
      r.status === 0 && !/Cannot index into a null array/.test(out) && /\[BOOT\]/.test(out),
      `status=${r.status} out=${out.slice(-300)}`);
    t("缺 unresolvedSince 时显示 '?' 占位", /\[\s*BOOT\s*\][^\n]*\?/.test(out));
    const rootFile = path.join(maint, "repo-root.txt");
    t("-Status 沙箱内写入 repo-root.txt 且指向当前仓库根（不碰真实 $HOME）",
      fs.existsSync(rootFile) && fs.readFileSync(rootFile, "utf8").trim() === ROOT);
    t("-Status 展示仓库锚点（含当前仓库根）与心跳自动补跑标记（含 lastError），[AUTO] 行覆盖新增两项",
      out.includes(ROOT) && out.includes("boom-marker")
      && (out.match(/\[AUTO\]/g) || []).length >= 5,
      `out=${out.slice(-500)}`);
  } finally { rm(home); }
}

// ── 7) 全新维护目录与异常 run.lock：不得把环境错误冒充“另一实例在跑” ──
console.log("== 7) run.lock 环境错误 ==");
{
  const home = tmp("kilo-maint lockdir ");
  const maint = path.join(home, ".local", "state", "kilo", "maintenance");
  fs.mkdirSync(path.join(maint, "run.lock"), { recursive: true }); // 目录占用同名锁文件
  try {
    const r = spawnSync(PS, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", VB,
      "-Trigger", "manual", "-HomeDir", home, "-SqlitePath", sqlite || "sqlite3.exe"],
    { encoding: "utf8", timeout: 60000 });
    const log = fs.existsSync(path.join(maint, "vacuum-boot.log"))
      ? fs.readFileSync(path.join(maint, "vacuum-boot.log"), "utf8") : "";
    t("run.lock 为目录时 ABORT + exit 1（不是 SKIP busy/exit 0）",
      r.status === 1 && /ABORT maintenance lock error/.test(log) && !/SKIP maintenance lock busy/.test(log),
      `status=${r.status} log=${log.trim().split(/\r?\n/).slice(-1)[0] || ""}`);
  } finally { rm(home); }
}

// ── 8) PS AST 语法解析 + Resolve-PsHostExe / Save-RepoRootEvidence 行为沙箱 ──
console.log("== 8) 维护宿主解释器解析与 repo-root 写入行为 ==");
{
  const files = [KM, VB, path.join(ROOT, "install.ps1")];
  const parseCheck = spawnSync(PS, ["-NoLogo", "-NoProfile", "-Command",
    `$files = @(${files.map(psQuote).join(",")}); $bad = 0; foreach ($f in $files) { $errs = $null; [void][System.Management.Automation.Language.Parser]::ParseFile($f, [ref]$null, [ref]$errs); if ($errs.Count -gt 0) { $bad++; $errs | ForEach-Object { Write-Error $_.Message } } }; exit $bad`],
    { encoding: "utf8", timeout: 60000 });
  t("kilo-maintenance.ps1 / vacuum-boot.ps1 / install.ps1 语法解析零错误",
    parseCheck.status === 0, (parseCheck.stdout || "") + (parseCheck.stderr || ""));

  const km8 = kmSrc.replace(/\r\n/g, "\n");
  const inst8 = fs.readFileSync(path.join(ROOT, "install.ps1"), "utf8").replace(/\r\n/g, "\n");
  t("状态根口径：ps1 仅接受本地盘符绝对路径，空白/相对/UNC 回退 $HOME（与心跳 isLocalAbsolutePath 同口径）",
    km8.includes("$StateHome = $HOME") && /\$stateHomeRaw -match '\^\[A-Za-z\]:/.test(km8)
    && !km8.includes("$StateHome = if ($env:KILO_MAINT_STATE_HOME)"));
  t("状态根口径：install.ps1 同样只在本地盘符绝对路径时采用，否则回退 $HOME",
    inst8.includes("$stateHome = $HOME") && /\$stateHomeRaw -match '\^\[A-Za-z\]:/.test(inst8)
    && !inst8.includes("$stateHome = if ($env:KILO_MAINT_STATE_HOME)"));
  t("Test-Due：未来时间戳超出 5 分钟容差即视为到期（与心跳 AUTO_HEAL_FUTURE_TOLERANCE_MS 同口径），避免 -AutoIfDue 永不执行",
    /function Test-Due \{[\s\S]{0,600}?\$age\.TotalMinutes -lt -5\) \{ return \$true \}/.test(km8));
  t("状态根口径：ps1 / install.ps1 拒绝纯盘根（含 C:\\ / C:// 等连续斜杠等价形态，不把 .local 写到盘根）",
    /-notmatch '\^\[A-Za-z\]:\[\\\\\/\]\*\$'/.test(km8) && /-notmatch '\^\[A-Za-z\]:\[\\\\\/\]\*\$'/.test(inst8));
  t("Save-RepoRootEvidence：值相同不重写（只读入口不无谓改 mtime）",
    /function Save-RepoRootEvidence \{[\s\S]{0,900}?\$cur\.Trim\(\) -eq \$want\) \{ return \}/.test(km8));

  const extractFn = (src, name) => {
    const norm = src.replace(/\r\n/g, "\n");
    const start = norm.indexOf(`function ${name} {`);
    if (start < 0) return "";
    const end = norm.indexOf("\n}\n", start);
    return end > start ? norm.slice(start, end + 3) : "";
  };
  const dir = tmp("kilo-ps-host-");
  try {
    const fakeRepo = path.join(dir, "renamed repo root");
    const logDir = path.join(dir, "state", "maintenance"); // 故意不存在：验证自动建目录 + 原子写入
    const harness = path.join(dir, "probe.ps1");
    fs.writeFileSync(harness, `${extractFn(kmSrc, "Resolve-PsHostExe")}\n${extractFn(kmSrc, "Save-RepoRootEvidence")}\n
$RepoDir = ${psQuote(fakeRepo)}
$LogDir = ${psQuote(logDir)}
Save-RepoRootEvidence
$exe = Resolve-PsHostExe
Write-Output ("EXE=" + $exe)
Write-Output ("LEAF=" + (Split-Path -Leaf $exe))
`);
    const r = spawnSync(PS, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", harness],
      { encoding: "utf8", timeout: 60000 });
    const rootFile = path.join(logDir, "repo-root.txt");
    const markerOk = fs.existsSync(rootFile) && fs.readFileSync(rootFile, "utf8").trim() === fakeRepo
      && !fs.readdirSync(logDir).some((n) => n.includes(".tmp-"));
    const out = String(r.stdout || "");
    const exe = (out.match(/^EXE=(.+)$/m) || [])[1]?.trim() || "";
    t("Resolve-PsHostExe 返回真实存在的 pwsh.exe / powershell.exe 路径",
      r.status === 0 && exe.length > 0 && fs.existsSync(exe) && /^(pwsh|powershell)\.exe$/i.test(path.basename(exe)),
      `out=${out.slice(-200)}`);
    t("Save-RepoRootEvidence 自动建目录、原子写入且不留 .tmp 文件",
      r.status === 0 && markerOk);

    // 值相同不重写：把 mtime 拨到 5 天前，第二次调用若重写 mtime 必然前移（与时钟粒度无关）
    const past = new Date(Date.now() - 5 * 86400 * 1000);
    fs.utimesSync(rootFile, past, past);
    const mtime1 = fs.statSync(rootFile).mtimeMs;
    const harness2 = path.join(dir, "probe2.ps1");
    fs.writeFileSync(harness2, `${extractFn(kmSrc, "Save-RepoRootEvidence")}\n
$RepoDir = ${psQuote(fakeRepo)}
$LogDir = ${psQuote(logDir)}
Save-RepoRootEvidence
`);
    const r2 = spawnSync(PS, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", harness2],
      { encoding: "utf8", timeout: 60000 });
    const mtime2 = fs.statSync(rootFile).mtimeMs;
    t("Save-RepoRootEvidence 值相同不重写（mtime 保持不变、无 .tmp 残留）",
      r2.status === 0 && mtime2 === mtime1
      && fs.readFileSync(rootFile, "utf8").trim() === fakeRepo
      && !fs.readdirSync(logDir).some((n) => n.includes(".tmp-")),
      `mtime1=${mtime1} mtime2=${mtime2}`);
    const fakeRepo2 = path.join(dir, "moved repo root");
    const harness3 = path.join(dir, "probe3.ps1");
    fs.writeFileSync(harness3, `${extractFn(kmSrc, "Save-RepoRootEvidence")}\n
$RepoDir = ${psQuote(fakeRepo2)}
$LogDir = ${psQuote(logDir)}
Save-RepoRootEvidence
`);
    const r3 = spawnSync(PS, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", harness3],
      { encoding: "utf8", timeout: 60000 });
    t("仓库路径变化时照常原子覆盖（改名自愈不失效）",
      r3.status === 0 && fs.readFileSync(rootFile, "utf8").trim() === fakeRepo2
      && fs.statSync(rootFile).mtimeMs > mtime1);
  } finally { rm(dir); }
}

// ── 8b) 锚点写入前的本地性守卫 + 失实提示修复（2026-12-29 交付门禁复审）──
console.log("== 8b) 锚点本地性守卫与失实提示修复 ==");
{
  const kmB = fs.readFileSync(KM, "utf8").replace(/\r\n/g, "\n");
  const instB = fs.readFileSync(path.join(ROOT, "install.ps1"), "utf8").replace(/\r\n/g, "\n");
  const fnStart = kmB.indexOf("function Save-RepoRootEvidence {");
  const fnEnd = fnStart >= 0 ? kmB.indexOf("\n}\n", fnStart) : -1;
  const fnB = fnStart >= 0 && fnEnd > fnStart ? kmB.slice(fnStart, fnEnd + 3) : "";
  t("ps1 Save-RepoRootEvidence：非本地绝对路径（UNC/设备前缀/相对）跳过写入并如实告警",
    fnB.includes("-match '^[/\\\\]{2}'") && fnB.includes("不是本地绝对路径") && fnB.includes("自动补跑可能失效"));
  t("install.ps1：非本地仓库路径跳过写锚点并如实告警（不写心跳必然拒绝的锚点）",
    instB.includes("$repoRootForAnchor = $ScriptDir.TrimEnd") && instB.includes("$anchorOk")
    && instB.includes("不是本地绝对路径") && instB.includes("自动补跑可能失效"));
  t("install.ps1：锚点写失败提示不再声称「心跳可回退模块相对路径定位」（生产部署目录无该脚本）",
    !instB.includes("心跳可回退模块相对路径定位") && instB.includes("模块相对路径」回退在生产不成立"));
  t("install.ps1：锚点守卫与心跳 win32 口径一致（POSIX 单斜杠根仅非 Windows 宿主接受；宿主判定不依赖 $env:OS）",
    instB.includes("$isWinHost") && instB.includes("(-not $isWinHost)") && /StartsWith\('\/'\)/.test(instB)
    && instB.includes("$IsWindows") && instB.includes("DirectorySeparatorChar")
    && !instB.includes("$isWinHost = ($env:OS"));
  t("install.ps1：锚点写入已拆为独立顶层块（与登录自启自愈块解耦，各自 -not $DryRun -and -not $Check 守卫）",
    instB.split("if (-not $DryRun -and -not $Check) {").length - 1 === 2
    && instB.includes("心跳自动补跑定位锚点（独立顶层块"));

  const dir = tmp("kilo-anchor-guard-");
  try {
    const logDir = path.join(dir, "state", "maintenance");
    const harness = path.join(dir, "unc.ps1");
    fs.writeFileSync(harness, `${fnB}\n
$RepoDir = '\\\\server\\share\\repo'
$LogDir = ${psQuote(logDir)}
Save-RepoRootEvidence
Write-Output ("ANCHOR_EXISTS=" + (Test-Path -LiteralPath (Join-Path $LogDir 'repo-root.txt')))
`);
    const r = spawnSync(PS, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", harness],
      { encoding: "utf8", timeout: 60000 });
    const out = String(r.stdout || "") + String(r.stderr || "");
    t("ps1 行为：UNC 仓库路径 → 不写锚点、无 .tmp 残留、输出告警（rc=0 不抛错）",
      r.status === 0 && /ANCHOR_EXISTS=False/.test(out) && /不是本地绝对路径/.test(out)
      && !(fs.existsSync(logDir) && fs.readdirSync(logDir).some((n) => n.includes(".tmp-"))),
      `status=${r.status} out=${out.slice(-300)}`);
  } finally { rm(dir); }

  // 宿主判定回归（异源复核必修）：PowerShell Core 下 $env:OS 可能缺失/被清空 → 不得因此把 Windows 宿主
  // 误判成 POSIX 宿主而写入心跳必然拒绝的 /foo 形锚点；本地盘符仓库路径仍须照常写入。
  const dirW = tmp("kilo-anchor-winhost-");
  try {
    const stateHome = path.join(dirW, "state-home");
    const anchorFile = path.join(stateHome, ".local", "state", "kilo", "maintenance", "repo-root.txt");
    const anchorIdx = instB.indexOf("# ---------- 心跳自动补跑定位锚点");
    const healIdx = instB.indexOf("# ---------- 登录自启快捷方式自愈");
    const anchorSrc = anchorIdx > 0 && healIdx > anchorIdx ? instB.slice(anchorIdx, healIdx) : "";
    const build = () => "param([string]$ScriptDir)\n$DryRun = $false\n$Check = $false\n"
      + "$env:KILO_MAINT_STATE_HOME = " + psQuote(stateHome) + "\n"
      + "Remove-Item Env:OS -ErrorAction SilentlyContinue\n"
      + anchorSrc + "\n"
      + "Write-Output (\"ANCHOR_EXISTS=\" + (Test-Path -LiteralPath " + psQuote(anchorFile) + "))\n";
    const hPosix = path.join(dirW, "posix.ps1");
    fs.writeFileSync(hPosix, build());
    const rPosix = spawnSync(PS, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", hPosix, "-ScriptDir", "/foo/bar"],
      { encoding: "utf8", timeout: 60000 });
    const outPosix = String(rPosix.stdout || "") + String(rPosix.stderr || "");
    t("install.ps1 行为：清空 Env:OS 的 Windows 宿主 + POSIX 形仓库路径 → 不写锚点并如实告警（不写心跳必拒锚点）",
      rPosix.status === 0 && /ANCHOR_EXISTS=False/.test(outPosix) && /不是本地绝对路径/.test(outPosix)
      && !fs.existsSync(anchorFile),
      `status=${rPosix.status} out=${outPosix.slice(-300)}`);
    const hLocal = path.join(dirW, "local.ps1");
    fs.writeFileSync(hLocal, build());
    const localRepo = path.join(dirW, "repo");
    const rLocal = spawnSync(PS, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", hLocal, "-ScriptDir", localRepo],
      { encoding: "utf8", timeout: 60000 });
    t("install.ps1 行为：清空 Env:OS 的 Windows 宿主 + 本地盘符仓库路径 → 照常写锚点（守卫不过度拦截）",
      rLocal.status === 0 && fs.existsSync(anchorFile) && fs.readFileSync(anchorFile, "utf8").trim() === localRepo,
      `status=${rLocal.status}`);
  } finally { rm(dirW); }
}

// ── 8c) 查漏补缺：非零维护失败落 error.log + Save-RepoRootEvidence win32 POSIX 根守卫（2026-12-29）──
console.log("== 8c) 维护失败 error.log 留痕与 ps1 锚点宿主口径 ==");
{
  const kmC = fs.readFileSync(KM, "utf8").replace(/\r\n/g, "\n");
  t("静态：CleanupOnly / RunOnce / AutoIfDue 三处非零失败分支均调用 Add-MaintErrorLog（exit 1 不走 trap）",
    kmC.includes("CleanupOnly 维护失败（rc=$rc）") && kmC.includes("RunOnce 维护失败") && kmC.includes("AutoIfDue 维护失败")
    && /if \(\$failed\.Count -gt 0\) \{[\s\S]*?Add-MaintErrorLog[\s\S]*?\n    \}/.test(kmC));

  const sliceFn = (name) => {
    const s = kmC.indexOf(`function ${name} {`);
    const e = s >= 0 ? kmC.indexOf("\n}\n", s) : -1;
    return s >= 0 && e > s ? kmC.slice(s, e + 3) : "";
  };
  const saveFn = sliceFn("Save-RepoRootEvidence");
  const addErrFn = sliceFn("Add-MaintErrorLog");
  const autoS = kmC.indexOf("if ($AutoIfDue) {");
  const autoE = autoS >= 0 ? kmC.indexOf("\n}\n", autoS) : -1;
  const autoBlock = autoS >= 0 && autoE > autoS ? kmC.slice(autoS, autoE + 3) : "";
  t("切片完整：Save-RepoRootEvidence / Add-MaintErrorLog / -AutoIfDue 分支均非空",
    saveFn.length > 100 && addErrFn.length > 100 && autoBlock.includes("Test-Due") && autoBlock.includes("exit 1"));

  const dir = tmp("kilo-errlog-anchor-");
  try {
    // 1) Save-RepoRootEvidence 行为：Desktop PS 5.1（无 $IsWindows，PSEdition=Desktop）且清空 Env:OS
    const mkAnchorHarness = (name) => {
      const logDir = path.join(dir, `${name}-logs`);
      const file = path.join(dir, `${name}.ps1`);
      fs.writeFileSync(file, `param([string]$RepoRoot)\n${saveFn}\nRemove-Item Env:OS -ErrorAction SilentlyContinue\n$RepoDir = $RepoRoot\n$LogDir = ${psQuote(logDir)}\nSave-RepoRootEvidence\nWrite-Output ("ANCHOR_EXISTS=" + (Test-Path -LiteralPath (Join-Path $LogDir 'repo-root.txt')))\n`);
      return { file, logDir };
    };
    const hPosix = mkAnchorHarness("posix");
    const rPosix = spawnSync(PS, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", hPosix.file, "-RepoRoot", "/foo/bar"], { encoding: "utf8", timeout: 60000 });
    const outPosix = String(rPosix.stdout || "") + String(rPosix.stderr || "");
    t("ps1 行为：PS 5.1 + 清空 Env:OS + /foo 形仓库路径 → 不写锚点并告警（不写心跳必拒锚点）",
      rPosix.status === 0 && /ANCHOR_EXISTS=False/.test(outPosix) && /不是本地绝对路径/.test(outPosix)
      && /自动补跑可能失效/.test(outPosix) && !/运行维护|手动.{0,4}维护|跑\s*(scripts|pwsh|powershell)/.test(outPosix)
      && !fs.existsSync(path.join(hPosix.logDir, "repo-root.txt")), `status=${rPosix.status} out=${outPosix.slice(-300)}`);
    const hLocal = mkAnchorHarness("local");
    const localRepo = path.join(dir, "local repo");
    const rLocal = spawnSync(PS, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", hLocal.file, "-RepoRoot", localRepo], { encoding: "utf8", timeout: 60000 });
    t("ps1 行为：本地盘符仓库路径 → 照常原子写锚点（守卫不过度拦截）",
      rLocal.status === 0 && fs.existsSync(path.join(hLocal.logDir, "repo-root.txt"))
      && fs.readFileSync(path.join(hLocal.logDir, "repo-root.txt"), "utf8").trim() === localRepo,
      `status=${rLocal.status}`);

    // 2) -AutoIfDue 失败/成功行为：桩替换真实清理与 DB 函数（绝不触碰真实磁盘/DB），只验证退出码与 error.log 留痕
    const runAuto = (name, cleanRc, dbRc) => {
      const logDir = path.join(dir, `${name}-logs`);
      const file = path.join(dir, `${name}.ps1`);
      const harness = [
        `$AutoIfDue = $true`, `$LogDir = ${psQuote(logDir)}`,
        addErrFn,
        `function Test-Due { param($Last, [int]$EveryDays) return $true }`,
        `function Invoke-Cleanup { return ${cleanRc} }`,
        `function Invoke-DbMaintain { return ${dbRc} }`,
        `function Read-MaintState { return [pscustomobject]@{ lastCleanup = (Get-Date).AddDays(-3); lastDb = (Get-Date).AddDays(-3) } }`,
        `function Write-MaintState { param($State) }`,
        `function Invoke-StateDirHygiene { }`,
        `function Invoke-OrphanReap { }`,
        `function Ensure-VacuumBootstrap { }`,
        autoBlock,
        "exit 99",
      ].join("\n");
      fs.writeFileSync(file, harness, "utf8");
      const r = spawnSync(PS, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file], { encoding: "utf8", timeout: 60000 });
      const errFile = path.join(logDir, "error.log");
      return { status: r.status, errExists: fs.existsSync(errFile), errText: fs.existsSync(errFile) ? fs.readFileSync(errFile, "utf8") : "" };
    };
    const failOne = runAuto("auto-fail-clean", 1, 0);
    const passBoth = runAuto("auto-pass", 0, 0);
    const failBoth = runAuto("auto-fail-both", 1, 1);
    t("-AutoIfDue 单侧失败 → exit 1 + error.log 写入失败项且成功项不误记；两侧均失败 → exit 1 + 两项都入 error.log",
      failOne.status === 1 && failOne.errExists && /AutoIfDue 维护失败：cleanup/.test(failOne.errText) && !/失败：cleanup \+ db/.test(failOne.errText)
      && failBoth.status === 1 && /失败：cleanup \+ db/.test(failBoth.errText),
      `failOne=${failOne.status}/${failOne.errText.slice(0, 120)} failBoth=${failBoth.status}/${failBoth.errText.slice(0, 120)}`);
    t("-AutoIfDue 双侧成功 → exit 0 且不写 error.log（无误报）",
      passBoth.status === 0 && !passBoth.errExists, `status=${passBoth.status} err=${passBoth.errText.slice(0, 120)}`);
  } finally { rm(dir); }
}

// ── 9) 状态根口径行为：空白 / 相对路径回退 $HOME，不按 cwd 解析（2026-12-29 异源复核修复）──
console.log("== 9) KILO_MAINT_STATE_HOME 空白/相对路径回退 $HOME ==");
{
  const cwdDir = tmp("kilo-maint statehome-cwd ");
  const home = tmp("kilo-maint statehome-home ");
  const harness = path.join(cwdDir, "status.ps1");
  fs.writeFileSync(harness, `param([string]$FakeHome)
Remove-Variable HOME -Force -ErrorAction SilentlyContinue
$HOME = $FakeHome
& ${psQuote(psPath(KM))} -Status
exit $LASTEXITCODE
`);
  try {
    for (const [label, raw] of [["空白", "   "], ["相对路径", "relative-state-home"]]) {
      const r = spawnSync(PS, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", harness, "-FakeHome", home],
        { encoding: "utf8", timeout: 60000, cwd: cwdDir, env: { ...process.env, KILO_MAINT_STATE_HOME: raw } });
      const anchor = path.join(home, ".local", "state", "kilo", "maintenance", "repo-root.txt");
      const stray = path.join(cwdDir, raw, ".local", "state", "kilo", "maintenance", "repo-root.txt");
      t(`KILO_MAINT_STATE_HOME=${label} → 锚点落 $HOME、cwd 无相对解析产物（rc=${r.status}）`,
        r.status === 0 && fs.existsSync(anchor) && fs.readFileSync(anchor, "utf8").trim() === ROOT
        && !fs.existsSync(stray) && !fs.existsSync(path.join(cwdDir, ".local")),
        `out=${((r.stdout || "") + (r.stderr || "")).slice(-200)}`);
      fs.rmSync(anchor, { force: true });
    }
  } finally { rm(cwdDir); rm(home); }
}

// ── 10) 第 7 轮查漏：Write-MaintState 原子无 BOM；vacuum-boot 状态根口径 ──
console.log("== 10) Write-MaintState 原子无 BOM 与 vacuum-boot KILO_MAINT_STATE_HOME ==");
{
  const km10 = fs.readFileSync(KM, "utf8").replace(/\r\n/g, "\n");
  const vb10 = fs.readFileSync(VB, "utf8").replace(/\r\n/g, "\n");
  const sliceFn = (src, name) => {
    const s = src.indexOf(`function ${name} {`);
    const e = s >= 0 ? src.indexOf("\n}\n", s) : -1;
    return s >= 0 && e > s ? src.slice(s, e + 3) : "";
  };
  const writeFn = sliceFn(km10, "Write-MaintState");
  t("静态：Write-MaintState 用 tmp+Move-Item 原子写、UTF8Encoding(false) 无 BOM、失败清理 tmp",
    writeFn.includes("$tmp = \"$StateFile.tmp-$PID\"")
    && writeFn.includes("[System.Text.UTF8Encoding]::new($false)")
    && writeFn.includes("Move-Item -LiteralPath $tmp -Destination $StateFile -Force")
    && writeFn.includes("Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue")
    && !/Set-Content[^\n]*\$StateFile/.test(writeFn));
  t("静态：vacuum-boot.ps1 尊重 KILO_MAINT_STATE_HOME（同口径校验/回退，状态根不含 DbFile）",
    vb10.includes("$StateHome = $Home_") && vb10.includes("$env:KILO_MAINT_STATE_HOME")
    && vb10.includes("$stateHomeRaw -match '^[A-Za-z]:[\\\\/]'")
    && vb10.includes("$MaintDir = Join-Path $StateHome '.local\\state\\kilo\\maintenance'")
    && vb10.includes("$DbFile   = Join-Path $Home_ '.local\\share\\kilo\\kilo.db'"));

  // 行为（PS 5.1 真实执行）：无 BOM、可被 Node JSON.parse、无 tmp 残留、覆盖写入
  if (!writeFn) {
    t("Write-MaintState 切片非空", false);
  } else {
    const home = tmp("kilo-writestate ");
    const logDir = path.join(home, ".local", "state", "kilo", "maintenance");
    const stateFile = path.join(logDir, "state.json");
    const harness = path.join(home, "write-state.ps1");
    fs.writeFileSync(harness, `$LogDir = ${psQuote(logDir)}
$StateFile = ${psQuote(stateFile)}
${writeFn}
Write-MaintState ([pscustomobject]@{ lastCleanup = [datetime]'2026-12-29T01:02:03.1234567+08:00'; lastDb = $null })
Write-MaintState ([pscustomobject]@{ lastCleanup = [datetime]'2026-12-29T01:02:03.1234567+08:00'; lastDb = [datetime]'2026-12-29T02:03:04.7654321+08:00' })
`);
    try {
      const r = spawnSync(PS, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", harness],
        { encoding: "utf8", timeout: 60000 });
      const buf = fs.existsSync(stateFile) ? fs.readFileSync(stateFile) : Buffer.alloc(0);
      const hasBom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
      let parsed = null;
      try { parsed = JSON.parse(buf.toString("utf8")); } catch { parsed = null; }
      const leftovers = fs.existsSync(logDir) ? fs.readdirSync(logDir).filter((n) => n.includes(".tmp-")) : [];
      t("Write-MaintState 行为（PS 5.1）：无 BOM + 合法 JSON + 覆盖后 lastDb 生效 + 无 .tmp 残留",
        r.status === 0 && buf.length > 0 && !hasBom && parsed !== null
        && parsed.lastDb === "2026-12-29T02:03:04.7654321+08:00"
        && /^2026-12-29T01:02:03\.1234567\+08:00$/.test(parsed.lastCleanup)
        && typeof parsed.updatedAt === "string" && leftovers.length === 0,
        `status=${r.status} bom=${hasBom} parsed=${buf.toString("utf8").slice(0, 200)} leftovers=${leftovers.join(",")}`);
    } finally { rm(home); }
  }

  // 行为：vacuum-boot 无 -HomeDir 时用 KILO_MAINT_STATE_HOME 状态根（无 flag 秒退写日志）
  const stateHome = tmp("kilo-vb-statehome ");
  const fakeHome = tmp("kilo-vb-fakehome ");
  try {
    const r = spawnSync(PS, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", VB, "-Trigger", "login"],
      { encoding: "utf8", timeout: 60000,
        env: { ...process.env, USERPROFILE: fakeHome, KILO_MAINT_STATE_HOME: stateHome } });
    const stateLog = path.join(stateHome, ".local", "state", "kilo", "maintenance", "vacuum-boot.log");
    const homeLog = path.join(fakeHome, ".local", "state", "kilo", "maintenance", "vacuum-boot.log");
    t("vacuum-boot 行为：KILO_MAINT_STATE_HOME 有效 → 日志落状态根、不落 USERPROFILE（无 flag 秒退）",
      r.status === 0 && fs.existsSync(stateLog) && /SKIP no flag/.test(fs.readFileSync(stateLog, "utf8"))
      && !fs.existsSync(homeLog),
      `status=${r.status} stateLog=${fs.existsSync(stateLog)} homeLog=${fs.existsSync(homeLog)}`);
  } finally { rm(stateHome); rm(fakeHome); }

  const stateHome2 = tmp("kilo-vb-statehome2 ");
  const fakeHome2 = tmp("kilo-vb-fakehome2 ");
  const cwd2 = tmp("kilo-vb-cwd2 ");
  try {
    const r = spawnSync(PS, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", VB, "-Trigger", "login"],
      { encoding: "utf8", timeout: 60000, cwd: cwd2,
        env: { ...process.env, USERPROFILE: fakeHome2, KILO_MAINT_STATE_HOME: "relative-state-home" } });
    const homeLog = path.join(fakeHome2, ".local", "state", "kilo", "maintenance", "vacuum-boot.log");
    const stateLog = path.join(stateHome2, ".local", "state", "kilo", "maintenance", "vacuum-boot.log");
    t("vacuum-boot 行为：KILO_MAINT_STATE_HOME 相对路径 → 回退 USERPROFILE，不按 cwd 解析",
      r.status === 0 && fs.existsSync(homeLog) && !fs.existsSync(stateLog)
      && !fs.existsSync(path.join(cwd2, "relative-state-home")),
      `status=${r.status} homeLog=${fs.existsSync(homeLog)} cwdStray=${fs.existsSync(path.join(cwd2, "relative-state-home"))}`);
  } finally { rm(stateHome2); rm(fakeHome2); rm(cwd2); }
}

console.log(`\n${pass} passed, ${fail} failed${failed.length ? `；失败：${failed.join(" | ")}` : ""}`);
process.exitCode = fail ? 1 : 0;
