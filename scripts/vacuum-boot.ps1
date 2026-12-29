<#
  kilo 离线 VACUUM 自愈脚本（用户态登录通道）
  ================================================
  背景：auto_vacuum≠2 的引导死锁只能靠一次独占 VACUUM 转换；而 Kilo 常驻时
  （含后台进程 runner 自身就是 kilo.exe）永远检测到写者。db-maintain.sh 写下
  vacuum-needed.flag 后，kilo-maintenance.ps1 装用户态登录快捷方式（Startup lnk）
  在下次登录无写者时执行本脚本。
  历史 SYSTEM AtStartup 通道（kilo-vacuum-boot）已于 2026-12-10 安全废止：SYSTEM
  执行用户可写仓库脚本且 sqlite3 回落到 PATH，构成本地提权面。`-Trigger boot` 仅为
  兼容尚未清理的旧任务/人工诊断保留，kilo-maintenance.ps1 不再创建该任务。
  设计红线：绝不做常驻 watcher（历史教训：后台 kilo.exe 自计数，12h watcher 永远等不到
  空窗）；即查即走，写者>0 就静默退出，下次再试。

  裁决吸收的硬约束（2026-11-04 dual_review + MoA）：
    - 无 flag 秒退：lnk 永久保留作兜底通道（MoA 修正：不再成功后自删），健康态登录
      开销 <2s；-Trigger manual（-VacuumNow 手动路径）不受此门。
    - 用户 opt-out：vacuum-bootstrap.disabled 存在时自动 trigger（login/boot）直接安全
      退出；manual 显式手动仍允许，并在日志中注明豁免原因。
    - 全局互斥 Global\kilo-vacuum：-VacuumNow 与遗留 boot 任务/另一登录实例并发开跑时
      只放一个实例；AbandonedMutexException = 持有者已崩溃，按获得锁处理；
      创建/等待异常（unavailable）记日志并以 1 退出，不冒充 busy 排队或成功。
    - 无 flag 秒退先于互斥：健康登录不写 mutex 证据，避免后续 flag 出现时心跳误判。
    - 双采样写者检查（间隔 2s 均为 0 才继续），压窄 TOCTOU 窗口；VACUUM 期间恰有 Kilo
      启动写库仍会撞独占锁（Kilo busy_timeout=5s），残余风险：一次写失败——由
      busy_timeout=60000 + 10 分钟硬超时兜底。
    - 磁盘空间门禁：临时空间 ≥ 2.5×dbBytes（VACUUM 整库重写约需 2×），不足则留 flag
      静默退出，下次再试（不视为失败）。
    - EFS 检测：遗留 SYSTEM 账户读不了 EFS 加密文件——boot trigger 遇 EFS 直接让位
      （登录通道在用户上下文可读自己的 EFS 文件，照常执行；因此 EFS 按「排队」不按「阻断」）。
    - 成功标准 = 退出码 0 **且实测 auto_vacuum=2**（不信任盲跑）。
    - sqlite3 优先用 -SqlitePath 注入的安装期固化绝对路径（防 PATH 劫持/差异）。

  用法：powershell -File vacuum-boot.ps1 [-SqlitePath <绝对路径>] [-HomeDir <安装用户 home>] [-Trigger boot|login|manual]
  退出码：0=完成或安全跳过（下次重试）；1=不可自愈（sqlite3/db 缺失、互斥体不可用、VACUUM 失败/超时）
  日志：<HomeDir>\.local\state\kilo\maintenance\vacuum-boot.log（追加，>256KB 由维护入口滚动）

  -HomeDir（2026-12-10）：仅供遗留 SYSTEM 任务/手动诊断/离线测试指定安装用户 home；
  用户态登录 lnk 下 $env:USERPROFILE 已是正确用户，无需传入。
#>
[CmdletBinding()]
param(
    [string]$SqlitePath = '',
    [string]$HomeDir = '',
    [ValidateSet('boot', 'login', 'manual')]
    [string]$Trigger = 'login'
)

$ErrorActionPreference = 'Continue'

$Home_ = if ($HomeDir) { $HomeDir } elseif ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
# SYSTEM 下 USERPROFILE=systemprofile：没有 -HomeDir 时无法定位安装用户的状态目录（旧注册
# 的任务没有该参数），显式失败而不是在错误目录里「自愈成功」。旧任务本身已废止：提权后
# 跑 kilo-maintenance.ps1 -Register/-Unregister 会清理它，改由用户态登录 lnk 自愈。
if ($Trigger -eq 'boot' -and -not $HomeDir -and $Home_ -match '(?i)[\\/](system32|syswow64)[\\/]config[\\/]systemprofile$') {
    Write-Warning 'ABORT 遗留 SYSTEM 开机任务未传 -HomeDir，无法定位安装用户维护目录；该任务已废止，提权后 -Register/-Unregister 清理它'
    exit 1
}
# 维护状态根覆盖（2026-12-29 第 7 轮查漏）：与心跳 / kilo-maintenance.ps1 / install.ps1 /
# db-maintain.sh 同口径——KILO_MAINT_STATE_HOME 仅覆盖状态根（flag/日志/disabled 哨兵），
# 不覆盖 DbFile 与 -HomeDir 显式注入（测试/遗留 SYSTEM 诊断以 -HomeDir 为准）。空白 / 相对 /
# UNC / 设备前缀 / 纯盘根一律回退 $HOME。旧版忽略该变量：ps1/db-maintain 把 flag 写进状态根
# 而本脚本读真实 $HOME → 登录自愈永远找不到 flag/db-stats/哨兵，自动引导静默失效。
$StateHome = $Home_
if (-not $HomeDir -and $env:KILO_MAINT_STATE_HOME) {
    $stateHomeRaw = "$($env:KILO_MAINT_STATE_HOME)".Trim()
    if ($stateHomeRaw -match '^[A-Za-z]:[\\/]' -and $stateHomeRaw -notmatch '^[A-Za-z]:[\\/]*$') { $StateHome = $stateHomeRaw }
    else { Write-Warning "[BOOT] WARN: KILO_MAINT_STATE_HOME 需为本地绝对路径且非盘根（如 C:\...），实际 '$stateHomeRaw' → 回退 `$HOME" }
}
$MaintDir = Join-Path $StateHome '.local\state\kilo\maintenance'
$Log      = Join-Path $MaintDir 'vacuum-boot.log'
$FlagFile = Join-Path $MaintDir 'vacuum-needed.flag'
$DbFile   = Join-Path $Home_ '.local\share\kilo\kilo.db'

function Write-Log([string]$msg) {
    try {
        $null = New-Item -ItemType Directory -Force -Path $MaintDir
        "[{0}] {1}" -f (Get-Date).ToString('o'), $msg | Out-File -LiteralPath $Log -Append -Encoding utf8
    } catch { }
}

# 用户 opt-out：哨兵存在时自动通道（login/boot）必须安全退出——安装路径会移除 lnk，但
# 用户可能手工放哨兵，或旧 lnk/旧任务仍在触发，本脚本自身必须再兜一层。manual 是用户
# 显式动作，允许执行并在日志中注明豁免（opt-out 语义是“不要自动后台自愈”）。
$Disabled = Join-Path $MaintDir 'vacuum-bootstrap.disabled'
if (Test-Path -LiteralPath $Disabled) {
    if ($Trigger -eq 'manual') {
        Write-Log 'NOTE manual 显式手动执行，忽略 vacuum-bootstrap.disabled（opt-out 仅约束自动自愈）'
    } else {
        Write-Log "SKIP disabled（vacuum-bootstrap.disabled 存在：用户已 opt-out 自动自愈，Trigger=$Trigger；手动可用 -Trigger manual）"
        exit 0
    }
}

# 无 flag 秒退（MoA：lnk 永久保留作兜底通道，本脚本不再「一次性」）：引导死锁不存在时
# 常备开销 <2s；-Trigger manual（-VacuumNow 手动路径）不受此门——手动兜底可能要在无
# flag 时主动做全量 VACUUM。必须在互斥之前：健康登录不应把 mutex 异常写成日志结论，
# 否则之后出现 flag 时心跳会把旧异常误当成当前阻断证据。
if ($Trigger -ne 'manual' -and -not (Test-Path -LiteralPath $FlagFile)) {
    Write-Log "SKIP no flag（健康态快速退出，Trigger=$Trigger）"
    exit 0
}

# 全局互斥（MoA P0-2）：-VacuumNow 与遗留 boot 任务/另一登录实例可能并发开跑同库 VACUUM；
# Global\ 跨会话命名空间保证同一时刻只有一个实例。等不到锁 = 另一实例在跑 = 本次直接退出。
# AbandonedMutexException = 持有者崩溃后内核已回收、本实例获得所有权——按获得处理。
# 创建/等待异常（权限/命名空间）不是「另一实例在跑」：记 unavailable 并以 1 退出，
# 让 -VacuumNow 与心跳都把它当环境问题，而不是静默成功或普通排队。
$Mutex = $null
$HaveMutex = $false
$MutexUnavailable = $false
$MutexError = ''
try {
    $Mutex = New-Object System.Threading.Mutex($false, 'Global\kilo-vacuum')
    # WaitOne 返回 false = 另一实例持有，必须按失败处理（旧版丢弃返回值无条件 true，
    # 互斥形同虚设：用户态 -VacuumNow 与 SYSTEM 开机任务仍可并发 VACUUM 同一库）。
    $HaveMutex = [bool]$Mutex.WaitOne([timespan]::Zero)
} catch [System.Threading.AbandonedMutexException] {
    $HaveMutex = $true   # 持有者已崩溃，内核回收后本实例获得所有权
} catch {
    # 创建/等待异常 ≠ 另一实例持锁：证据必须区分，否则排障时会把互斥故障误判为并发。
    $HaveMutex = $false
    $MutexUnavailable = $true
    $MutexError = "$($_.Exception.GetType().Name): $($_.Exception.Message)"
}
if (-not $HaveMutex) {
    # Write-Log 依赖的目录可能还没建——尽力落盘后退出
    if ($MutexUnavailable) {
        Write-Log "SKIP mutex unavailable（互斥创建/等待异常：$MutexError，Trigger=$Trigger）"
        exit 1
    } else {
        Write-Log "SKIP mutex busy（另一 vacuum 实例在跑，Trigger=$Trigger）"
        exit 0
    }
}

# 与 kilo-maintenance 的 Enter-MaintRunLock 共用同一文件锁：登录维护与登录自愈不得并发
# 执行 DELETE/PRAGMA 与独占 VACUUM。锁由 OS 在进程退出时释放，无需常驻 watcher。
$MaintRunLock = $null
$null = New-Item -ItemType Directory -Force -Path $MaintDir -ErrorAction SilentlyContinue
try {
    $runLockPath = Join-Path $MaintDir 'run.lock'
    $MaintRunLock = [System.IO.File]::Open($runLockPath, [System.IO.FileMode]::OpenOrCreate,
        [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
} catch [System.IO.IOException] {
    $hr = $_.Exception.HResult -band 0xFFFF
    if ($hr -eq 32 -or $hr -eq 33) {
        Write-Log 'SKIP maintenance lock busy（日常维护正在运行，留 flag 下次重试）'
        exit 0
    }
    Write-Log "ABORT maintenance lock error（$($_.Exception.GetType().Name): $($_.Exception.Message)）"
    exit 1
} catch {
    Write-Log "ABORT maintenance lock error（$($_.Exception.GetType().Name): $($_.Exception.Message)）"
    exit 1
}

Write-Log "START vacuum-boot (Trigger=$Trigger)"

function Resolve-Sqlite3 {
    param([string]$Injected)
    foreach ($p in @($Injected)) {
        if ($p -and (Test-Path -LiteralPath $p)) { return $p }
    }
    $c = Get-Command sqlite3.exe -ErrorAction SilentlyContinue
    if ($c) { return $c.Source }
    # 与 kilo-maintenance.ps1 / db-maintain.sh 同口径：SQLite 标准安装目录 + Git usr/bin
    #（Git Bash 的 sqlite3 常在这里，而 Windows 原生 PowerShell 的 PATH 通常不含它）。
    foreach ($p in @("$env:ProgramFiles\SQLite\sqlite3.exe",
                     "${env:ProgramFiles(x86)}\SQLite\sqlite3.exe",
                     "$env:LOCALAPPDATA\Programs\SQLite\sqlite3.exe",
                     "$env:ProgramFiles\Git\usr\bin\sqlite3.exe",
                     "${env:ProgramFiles(x86)}\Git\usr\bin\sqlite3.exe",
                     "$env:LOCALAPPDATA\Programs\Git\usr\bin\sqlite3.exe")) {
        if ($p -and (Test-Path -LiteralPath $p)) { return $p }
    }
    return $null
}

$sqlite = Resolve-Sqlite3 $SqlitePath
if (-not $sqlite) {
    Write-Log 'ABORT sqlite3 not found（PATH / 标准安装路径 / Git usr/bin 均未命中；留 flag，修复后下次重试）'
    exit 1
}

if (-not (Test-Path -LiteralPath $DbFile)) {
    Write-Log "ABORT db not found: $DbFile"
    exit 1
}

# EFS 检测（MoA P0-2）：SYSTEM 账户读不了 EFS 加密文件——遗留 boot trigger 对 EFS 库
# 必然失败，直接让位（登录通道在用户上下文可读自己的 EFS 文件；boot 任务已废止）。
if ($Trigger -eq 'boot') {
    try {
        if ((Get-Item -LiteralPath $DbFile).Attributes -band [IO.FileAttributes]::Encrypted) {
            Write-Log 'ABORT_EFS db 被 EFS 加密，SYSTEM boot 通道不可用（登录通道会自动处理；或解除加密后重试）'
            exit 1
        }
    } catch { }
}

# 双采样写者检查：登录瞬间 Kilo/VS Code 可能并行启动，单次采样误判率高
$kilo1 = @(Get-Process -Name kilo -ErrorAction SilentlyContinue).Count
if ($kilo1 -gt 0) {
    Write-Log "SKIP kilo writers=$kilo1（留 flag 与快捷方式，下次登录重试）"
    exit 0
}
Start-Sleep -Seconds 2
$kilo2 = @(Get-Process -Name kilo -ErrorAction SilentlyContinue).Count
if ($kilo2 -gt 0) {
    Write-Log "SKIP kilo writers=$kilo2（二次采样，留 flag 与快捷方式，下次登录重试）"
    exit 0
}

# 磁盘空间门禁：VACUUM 整库重写约需 2×dbBytes 临时空间，保守取 2.5×
$dbBytes   = (Get-Item -LiteralPath $DbFile).Length
$dbDrive    = (Get-PSDrive -Name ($DbFile.Substring(0, 1)) -ErrorAction SilentlyContinue)
if (-not $dbDrive) { Write-Log "ABORT 无法读取盘符剩余空间: $DbFile"; exit 1 }
$needBytes  = [int64]($dbBytes * 2.5)
if ($dbDrive.Free -lt $needBytes) {
    Write-Log ("SKIP_SPACE 剩余 {0:N1}GB < 需要 {1:N1}GB（2.5×{2:N1}GB，留 flag 下次登录重试）" -f `
        ($dbDrive.Free / 1GB), ($needBytes / 1GB), ($dbBytes / 1GB))
    exit 0
}

# 离线 VACUUM + auto_vacuum=2 同连接转换（auto_vacuum 仅在 VACUUM 重写时落地）
# 10 分钟硬超时：超时杀进程留 flag，绝不让登录路径无限占用磁盘
$before = $dbBytes
Write-Log ("SIZE before={0} bytes (drive free {1:N1}GB)" -f $before, ($dbDrive.Free / 1GB))
$vacuumSql = 'PRAGMA busy_timeout=60000; PRAGMA auto_vacuum=2; VACUUM; PRAGMA auto_vacuum;'
# Start-Process 的 -ArgumentList 传数组时只按空格拼接、不自动加引号（Windows PowerShell 5.1）：
# SQL 会被拆成多个 argv，sqlite3 只把第一个 token 当 SQL（语法错误）→ auto_vacuum 转换失败；
# DB 路径含空格同样会被拆断。这里显式拼一条带引号的命令行，路径与整条多语句 SQL 各占一个 argv。
$argLine = '"{0}" "{1}"' -f $DbFile, $vacuumSql
# 不用 Start-Process -PassThru：Windows PowerShell 5.1 下（重定向/UseShellExecute 模式）返回的
# Process 取不到 ExitCode（实测恒为空），旧版即使 VACUUM 成功也判 FAILED、flag 永不清。直接用
# .NET Process（UseShellExecute=false）拿真实退出码，异步读输出并保留 10 分钟硬超时。
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $sqlite
$psi.Arguments = $argLine
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$proc = New-Object System.Diagnostics.Process
$proc.StartInfo = $psi
try {
    $null = $proc.Start()
} catch {
    Write-Log ("FAIL_START sqlite3 启动失败: {0}" -f $_.Exception.Message)
    exit 1
}
$outTask = $proc.StandardOutput.ReadToEndAsync()
$errTask = $proc.StandardError.ReadToEndAsync()
if (-not $proc.WaitForExit(600000)) {
    try { $proc.Kill() } catch { }
    Write-Log 'FAIL_TIMEOUT VACUUM 超 10 分钟被终止（留 flag，下次登录重试）'
    exit 1
}
$rc = $proc.ExitCode
# WaitForExit(int) 不保证异步读完成：限时等一小段，避免超时场景把已产出的诊断输出丢掉。
try { $null = $outTask.Wait(5000) } catch { }
try { $null = $errTask.Wait(5000) } catch { }
$outText = ''
$errText = ''
if ($outTask.IsCompleted) { try { $outText = [string]$outTask.Result } catch { } }
if ($errTask.IsCompleted) { try { $errText = [string]$errTask.Result } catch { } }
$out = @(@($outText -split "`r?`n") + @($errText -split "`r?`n")) | Where-Object { $_ -ne '' }
$out | ForEach-Object { Write-Log ([string]$_) }

# 成功标准（裁决硬约束）：退出码 0 且实测 auto_vacuum=2
$av = ($out | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ -eq '2' } | Select-Object -Last 1)
$after = (Get-Item -LiteralPath $DbFile).Length
Write-Log ("SIZE after={0} bytes, rc={1}, auto_vacuum={2}" -f $after, $rc, $av)
if ($rc -eq 0 -and $av -eq '2') {
    if (Test-Path -LiteralPath $FlagFile) {
        try { Remove-Item -LiteralPath $FlagFile -Force -ErrorAction Stop }
        catch { Write-Log "FAILED_FLAG_REMOVE auto_vacuum=2 已转换，但 flag 删除失败：$($_.Exception.Message)"; exit 1 }
    }
    if (Test-Path -LiteralPath $FlagFile) {
        Write-Log 'FAILED_FLAG_REMOVE auto_vacuum=2 已转换，但 flag 仍存在（占用/ACL），不得记 DONE 或反复全量 VACUUM'
        exit 1
    }
    Write-Log 'DONE flag removed'
    # 不再自删快捷方式——用户态登录 lnk 是唯一自动通道，永久保留作兜底（被组策略/安全
    # 软件拦截时可人工 -VacuumNow）；无 flag 时下次登录秒退（<2s），常备开销可忽略。
    Write-Log 'DONE vacuum boot 完成（auto_vacuum=2，此后增量回收自动维持；自愈通道保留兜底）'
    exit 0
}
Write-Log "FAILED rc=$rc auto_vacuum=$av（留 flag，下次登录重试；多次失败请人工 -VacuumNow）"
exit 1