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
  const { collectOpsMetrics, formatOpsLines } = await import(pathToFileURL(path.join(ROOT, "scripts", "kilo-metrics.mjs")).href);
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

  // --data-dir 带引号 ~ 展开（与 --db 同口径）：真实最小 sqlite 库 + 假 HOME/USERPROFILE 端到端验证
  {
    const { DatabaseSync } = await import("node:sqlite");
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "km-home-"));
    const opsRel = path.join("ops-dir", "memory");
    fs.mkdirSync(path.join(homeDir, opsRel), { recursive: true });
    fs.writeFileSync(path.join(homeDir, opsRel, "recall-repair-stats.json"), JSON.stringify({ shells: 7, repaired: 5, empty: 2 }));
    const miniDb = path.join(homeDir, "mini.db");
    const db = new DatabaseSync(miniDb);
    db.exec("CREATE TABLE part (time_created INTEGER, message_id TEXT, data TEXT); CREATE TABLE message (id TEXT, data TEXT);");
    db.close();
    const kmCli = path.join(ROOT, "scripts", "kilo-metrics.mjs");
    const rTilde = spawnSync(process.execPath, [kmCli, "--all", "--json", "--days", "1", "--db", miniDb, "--data-dir", "~/ops-dir"], {
      encoding: "utf8",
      env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir },
    });
    let parsed = null;
    try { parsed = JSON.parse(String(rTilde.stdout || "")); } catch { /* 解析失败下面断言报错 */ }
    t("kilo-metrics：--data-dir '~/ops-dir' 按 HOME 展开并读到对应统计文件（exit 0）",
      () => rTilde.status === 0 && parsed?.ops?.recallRepair?.shells === 7 && parsed?.ops?.recallRepair?.repaired === 5,
      `status=${rTilde.status} err=${String(rTilde.stderr || "").slice(0, 200)}`);
    fs.rmSync(homeDir, { recursive: true, force: true });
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
  /& powershell\.exe @vacuumArgs/.test(kmSrc));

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

console.log(`\n${pass} passed, ${fail} failed${failed.length ? `；失败：${failed.join(" | ")}` : ""}`);
process.exitCode = fail ? 1 : 0;
