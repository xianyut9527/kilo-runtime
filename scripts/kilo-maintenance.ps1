<#
  Kilo 周期性维护（Windows 计划任务入口）
  =====================================
  背景：Kilo 内置清理只管 tool-output（7 天）与 remote-attachments（会话关闭即删）。
  agent 在 Kilo 托管临时目录里写的脚本/测试库、install 产生的配置备份、以及
  kilo.db 的事件溯源流水，都没有回收者 —— 本脚本是这三者的统一维护入口。

  组成：
    1) cleanup.sh --run            临时目录 + 配置备份保留（无 DB 锁）
    2) storage-maintain.mjs --run  数据目录增长项回收：session_diff/log/snapshot 留 30 天（无 DB 锁）
    3) db-maintain.sh               kilo.db 事件/过期会话瘦身（分批短锁，Kilo 活着也安全）
       · VACUUM（回收文件空间）按阈值自动执行：空闲页占比 ≥ VACUUM_MIN_PCT（默认 25%）
         且无 kilo 写者时才跑（实测 7.34GB→1.49GB 约 150s）；否则自动跳过，绝不打断会话

  用法：
    .\kilo-maintenance.ps1 -RunOnce       立即执行一次（清理 + 数据目录回收 + DB 瘦身 + 孤儿收割）
    .\kilo-maintenance.ps1 -CleanupOnly   只清理，不碰 DB
    .\kilo-maintenance.ps1 -DbStatus      只打印 kilo.db 体检（只读）
    .\kilo-maintenance.ps1 -VacuumNow     关闭全部 Kilo 后立即离线 VACUUM（含 auto_vacuum=2 引导）
    .\kilo-maintenance.ps1 -AutoIfDue     按到期规则执行（登录自启用；清理 >1 天、DB >1 天）
    .\kilo-maintenance.ps1 -ReapOrphans   立即收割泄漏孤儿进程树（安全判定见 Invoke-OrphanReap）
    .\kilo-maintenance.ps1 -ListOrphans   只读干跑：列出会收割/只报告的孤儿（不杀任何进程）
    .\kilo-maintenance.ps1 -InstallStartup    安装登录自启（免管理员）
    .\kilo-maintenance.ps1 -UninstallStartup  移除登录自启
    .\kilo-maintenance.ps1 -Register      注册系统计划任务（登录时清理 / 登录时清理+DB，需管理员）
    .\kilo-maintenance.ps1 -Unregister    删除系统计划任务
    .\kilo-maintenance.ps1 -Status        查看计划任务/自启/自愈通道与最近日志

  日志：$HOME\.local\state\kilo\maintenance\*.log（只保留最近 14 份，自身不产生垃圾）
  状态：$HOME\.local\state\kilo\maintenance\state.json（记录上次清理/瘦身时间，供 -AutoIfDue 判定）
#>
[CmdletBinding()]
param(
    [switch]$RunOnce,
    [switch]$CleanupOnly,
    [switch]$DbStatus,
    [switch]$VacuumNow,
    [switch]$AutoIfDue,
    [switch]$ReapOrphans,
    [switch]$ListOrphans,
    [switch]$InstallStartup,
    [switch]$UninstallStartup,
    [switch]$Register,
    [switch]$Unregister,
    [switch]$Status,
    [int]$KeepLogs = 14,
    [int]$ReapMinAgeHours = 24
)

$ErrorActionPreference = 'Stop'

# -KeepLogs 非法值回退默认（Select-Object -Skip 负数会直接抛参数绑定异常）
if ($KeepLogs -lt 1) { Write-Warning "[MAINT] WARN: -KeepLogs $KeepLogs 非法（需 ≥1），按默认 14 处理"; $KeepLogs = 14 }

# 脚本自身路径：必须用 $PSCommandPath 在**脚本作用域**取。
# $MyInvocation.MyCommand.Path 在函数体内指向该函数的调用，取到空串 ——
# 曾导致自启快捷方式生成 `-File ""`（命令必然失败，却打印「已安装」）。
$SelfPath = $PSCommandPath
if (-not $SelfPath) { $SelfPath = $MyInvocation.MyCommand.Path }
if (-not $SelfPath) { throw 'FAIL: 无法确定脚本自身路径（请用 -File 方式调用本脚本）' }

$RepoDir  = Split-Path -Parent (Split-Path -Parent $SelfPath)   # <repo>/scripts -> <repo>
# 状态根覆盖必须与心跳 maintPathsFor 同口径（2026-12-29 复核；本脚本仅面向 Windows 宿主）：仅接受本地绝对路径
# （盘符根，^[A-Za-z]:[\\/]）。空白 / 相对路径 / UNC / 设备前缀一律回退 $HOME——否则两侧
# 解析出不同状态根 → 心跳读不到 state.json / repo-root.txt，恒报「尚未跑过」并空转补跑。
$StateHome = $HOME
if ($env:KILO_MAINT_STATE_HOME) {
    $stateHomeRaw = "$($env:KILO_MAINT_STATE_HOME)".Trim()
    if ($stateHomeRaw -match '^[A-Za-z]:[\\/]' -and $stateHomeRaw -notmatch '^[A-Za-z]:[\\/]*$') { $StateHome = $stateHomeRaw }
    else { Write-Warning "[MAINT] WARN: KILO_MAINT_STATE_HOME 需为本地绝对路径且非盘根（如 C:\...），实际 '$stateHomeRaw' → 回退 `$HOME" }
}
$StateRoot = Join-Path $StateHome '.local\state\kilo'
$LogDir   = Join-Path $StateRoot 'maintenance'
$StateFile = Join-Path $LogDir 'state.json'
$StartupDir = [Environment]::GetFolderPath('Startup')
$StartupLnk = Join-Path $StartupDir 'kilo-maintenance.lnk'
$TaskDaily   = 'kilo-maintenance-daily'
$TaskWeekly  = 'kilo-maintenance-weekly'
$TaskDesc    = 'Kilo 维护：临时文件/配置备份/数据目录(session_diff/log/snapshot)清理 + kilo.db 瘦身（VACUUM 按阈值自动）'
$CleanupEveryDays = 1
# 2026-10-18：event 表约 1.3GB/天（message.updated 单类 3.35GB/3 天），7 天间隔会让事件表
# 涨到 ~9GB。改为每日清事件（DELETE 分批短锁，Kilo 运行中也安全；VACUUM 仍按阈值+无写者门槛）。
$DbEveryDays      = 1

# 引导死锁自愈闭环（2026-11-04；2026-12-10 安全收敛为单通道）：db-maintain.sh 检测到
# auto_vacuum≠2 且有写者时写 vacuum-needed.flag；本脚本据此自动装**用户态登录通道**
# （Startup lnk，免管理员；flag 解决后保留作兜底，vacuum-boot.ps1 无 flag 秒退）。
# 历史 SYSTEM AtStartup 通道（kilo-vacuum-boot）已废止：SYSTEM 执行用户可写仓库脚本
#（scripts/vacuum-boot.ps1）并回落到 PATH 上的 sqlite3，等于给普通用户一条以 SYSTEM
# 运行任意代码的提权路径；且用户改仓库即改 SYSTEM 执行内容。现在只在管理员权限可用时
# 清理遗留任务，不再创建/更新它（见 Remove-LegacyBootTask）。
# 用户可放 vacuum-bootstrap.disabled 哨兵显式 opt-out：自动通道（登录 lnk）会被移除，
# 手动 -VacuumNow（-Trigger manual）仍允许并在日志中说明。重跑 -InstallStartup /
# -Register 成功会清除该哨兵、恢复完整自启语义（-UninstallStartup 仍会重新写入）。
$FlagFile          = Join-Path $LogDir 'vacuum-needed.flag'
$BootstrapLnk      = Join-Path $StartupDir 'kilo-vacuum-bootstrap.lnk'
$BootstrapDisabled = Join-Path $LogDir 'vacuum-bootstrap.disabled'
$VacuumBootScript  = Join-Path $RepoDir 'scripts\vacuum-boot.ps1'
# 遗留 SYSTEM 开机任务名：只用于检测/清理（管理员），绝不再注册。
$BootTaskName      = 'kilo-vacuum-boot'
# 状态目录卫生门限（MoA P0-3）：时间戳日志年龄上限；追加式长文件滚动阈值 256KB；总量告警 200MB。
$LogMaxAgeDays     = 30
$StateDirMaxBytes  = 200MB

# 2026-11-12 查漏补缺：error.log 是跨进程共享的追加文件，两个进程同时 trap 时
# Out-File -Append 仍会撞独占写（与 05:35 的清理日志同类，只是发生在最后一级证据上）。
# 重试 3 次通常足以跨过毫秒级占用；仍失败则落唯一名错误文件（匹配轮转正则，证据不丢）。
function Add-MaintErrorLog {
    param([string]$Text)
    $null = New-Item -ItemType Directory -Force -Path $LogDir -ErrorAction SilentlyContinue
    $errLog = Join-Path $LogDir 'error.log'
    for ($i = 0; $i -lt 3; $i++) {
        try {
            $Text | Out-File -LiteralPath $errLog -Append -Encoding utf8 -ErrorAction Stop
            return $true
        } catch { [System.Threading.Thread]::Sleep(150) }
    }
    try {
        $fallback = Join-Path $LogDir ("{0}-{1}-error.log" -f (Get-Date -Format 'yyyyMMdd-HHmmss'), $PID)
        $Text | Out-File -LiteralPath $fallback -Append -Encoding utf8 -ErrorAction Stop
        return $true
    } catch { return $false }
}

# 全局兜底：登录自启是 -WindowStyle Hidden 的隐藏进程，任何未捕获异常都会**静默消失**。
# trap 把错误落盘到 error.log，保证自动化可观测（下次 -Status / 人工都能看到失败原因）。
trap {
    $msg = "[ERROR] $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  $($_.Exception.GetType().Name): $($_.Exception.Message)"
    if ($_.ScriptStackTrace) { $msg += "`n" + (($_.ScriptStackTrace -split "`n") | Select-Object -First 3) }
    if (-not (Add-MaintErrorLog $msg)) { $msg += "`n[ERROR] (error.log 写入也失败：已重试并降级唯一名文件)" }
    Write-Host $msg
    exit 1
}

# 当前 PowerShell 宿主可执行文件：优先本进程真实路径（pwsh.exe / powershell.exe），避免在 PowerShell 7
# 会话里生成硬编码 powershell.exe（Windows PowerShell 5.1）的快捷方式/计划任务导致解释器漂移。
function Resolve-PsHostExe {
    try {
        $selfExe = (Get-Process -Id $PID -ErrorAction Stop).Path
        if ($selfExe -and (Test-Path -LiteralPath $selfExe) -and (Split-Path -Leaf $selfExe) -match '^(pwsh|powershell)\.exe$') {
            return $selfExe
        }
    } catch { }
    foreach ($name in @('pwsh.exe', 'powershell.exe')) {
        $cmd = Get-Command $name -ErrorAction SilentlyContinue
        if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source)) { return $cmd.Source }
    }
    return 'powershell.exe'
}

function Resolve-Bash {
    foreach ($p in @('C:\Program Files\Git\bin\bash.exe', 'C:\Program Files (x86)\Git\bin\bash.exe')) {
        if (Test-Path $p) { return $p }
    }
    $cmd = Get-Command bash.exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    throw 'FAIL: 找不到 bash.exe（清理/维护脚本需要 Git Bash）'
}

function Resolve-Node {
    # 2026-11-23：本机 PATH node=v14（缺 node: ESM 内置模块），storage-maintain.mjs 在
    # storage 环节必挂 → 维护失败、state.json 不更新（清理停摆 13 天的根因之一）。
    # 与 install.ps1 冒烟同口径：PATH node → hermes node22 兜底，取第一个 ≥18 的候选；
    # 全部 <18 时保留旧行为并显式告警，不静默换失败。
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    $cands = @()
    if ($cmd) { $cands += $cmd.Source }
    $cands += (Join-Path $env:LOCALAPPDATA 'hermes\node\node.exe')
    foreach ($p in $cands) {
        if (-not $p -or -not (Test-Path -LiteralPath $p)) { continue }
        try {
            $ver = (& $p -v 2>$null) -replace '^v', ''
            $major = [int]($ver.Split('.')[0])
            if ($major -ge 18) { return $p }
        } catch { }
    }
    if ($cmd) {
        Write-Warning "[MAINT] node 版本 <18，storage-maintain.mjs 可能失败（ERR_UNKNOWN_BUILTIN_MODULE）：$($cmd.Source)"
        return $cmd.Source
    }
    throw 'FAIL: 找不到 node.exe（storage-maintain.mjs 数据目录回收需要 Node ≥18）'
}

# 变更类入口跨进程单飞（2026-11-12 维护并发专项，error.log 05:35:06 实锤）：
# 计划任务（AtLogOn 触发 + 12:30/12:45 定时，StartWhenAvailable 负责错过补跑）与登录
# 自启 lnk（-AutoIfDue）是**三个独立进程**，MultipleInstances=IgnoreNew 只防同名任务
# 自叠——补跑窗口会让「任务 + lnk」同秒并发清理：撞同名日志中止 + 并发写 state.json。
# 实现用独占锁文件（FileShare.None 跨进程/跨会话生效），进程结束由 OS 自动释放，
# 无需 try/finally 兜底（异常/被杀也不留死锁）。拿不到锁 → 静默跳过（另一实例正在维护）。
function Enter-MaintRunLock {
    $lockPath = Join-Path $LogDir 'run.lock'
    $null = New-Item -ItemType Directory -Force -Path $LogDir
    try {
        return [System.IO.File]::Open($lockPath, [System.IO.FileMode]::OpenOrCreate,
            [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
    } catch [System.IO.IOException] {
        $hr = $_.Exception.HResult -band 0xFFFF
        if ($hr -eq 32 -or $hr -eq 33) {
            Write-Host '[SKIP] 另一维护实例正在运行（单飞锁占用），本次跳过'
            return $null
        }
        throw # 目录被同名目录/ACL/磁盘错误占用不是「另一实例在跑」，必须显式失败
    }
}

# 跑一个仓库内脚本：传原生正斜杠路径，避免 Git Bash 对反斜杠/盘符的歧义。
# -Node 开关：用 node 跑 .mjs（storage-maintain）；默认走 Git Bash（.sh）。
function Invoke-RepoScript {
    param([string]$Script, [string[]]$ScriptArgs = @(), [string]$Label, [switch]$Node)
    $exe = if ($Node) { Resolve-Node } else { Resolve-Bash }
    $scriptPath = Join-Path $RepoDir $Script
    if (-not (Test-Path $scriptPath)) { throw "FAIL: 仓库脚本缺失 $Script" }
    $scriptNative = $scriptPath -replace '\\', '/'

    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $null = New-Item -ItemType Directory -Force -Path $LogDir
    # 日志名带 PID 唯一化（2026-11-12）：并发入口同秒启动时同秒时间戳会撞同名日志，
    # Out-File -Append 撞上对方独占写 → IOException 直接中止整轮维护（error.log 有据）。
    # 格式仍匹配轮转/卫生正则 ^\d{8}-\d{6}-.+\.log$。
    $log = Join-Path $LogDir "$stamp-$PID-$Label.log"

    $header = "== $stamp  pid=$PID  $Script $($ScriptArgs -join ' ') =="
    Write-Host $header
    $header | Out-File -LiteralPath $log -Append -Encoding utf8

    # 不用 Tee-Object：PowerShell 5.1 下 -LiteralPath 与 -Append 属不同参数集，会报
    # 「Parameter set cannot be resolved」。改为先收集再落盘。
    #
    # ⚠ 2026-09-27 维护中断专项（真实事故）：PS 5.1 在本脚本全局 $ErrorActionPreference='Stop'
    # 下，原生进程往 stderr 写一行就会构造 ErrorRecord 并**抛终止异常**——db-maintain.sh 的
    # 单批耗时告警（>6000ms，仅诊断用）走 stderr，被当成致命错误，整个 RunOnce 在第一批
    # 删除提交后立刻 abort（实测 RemoteException，error.log 有据），DB 瘦身从未跑完。
    # 修法：native 调用期间临时把偏好降为 Continue，只用 $LASTEXITCODE 判成败——
    # 退出码才是真相，stderr 只是诊断文本；调用后立即还原，不影响后续 cmdlet。
    $prevEap = $ErrorActionPreference
    $prevEnc = $null
    $ErrorActionPreference = 'Continue'
    try {
        # Git Bash / Node 输出 UTF-8；PS 5.1 默认按控制台代码页解码，中文日志会变 mojibake。
        try { $prevEnc = [Console]::OutputEncoding; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
        # 原生 stderr 在 PS 5.1 会变成 ErrorRecord；直接 Out-File 会写入
        # "bash.exe : ... NativeCommandError" 包装，既脏又容易被误判为失败。
        # 只取真实消息文本，退出码仍以 $LASTEXITCODE 为准。
        $output = & $exe $scriptNative @ScriptArgs 2>&1 | ForEach-Object {
            if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message } else { $_ }
        }
        $rc = $LASTEXITCODE
    } finally {
        if ($prevEnc) { try { [Console]::OutputEncoding = $prevEnc } catch { } }
        $ErrorActionPreference = $prevEap
    }
    $output | ForEach-Object { Write-Host $_ }
    $output | Out-File -LiteralPath $log -Append -Encoding utf8
    "exit=$rc" | Out-File -LiteralPath $log -Append -Encoding utf8
    Write-Host "  -> exit=$rc  log=$log"

    # 日志自身也要封顶：只留最近 N 份。
    # 只轮转 Invoke-RepoScript 生成的 yyyyMMdd-HHmmss-*.log；error.log / vacuum-boot.log
    # 是长期故障/离线 VACUUM 证据，不能被日常轮转误删。
    # 2026-12-10 查漏：Invoke-StateDirHygiene 把 >256KB 的 error.log/vacuum-boot.log 滚成
    # yyyyMMdd-HHmmss-rotated-*.log（匹配普通轮转正则），会被这里的 KeepLogs 当普通日志
    # 很快清掉——故障/离线 VACUUM 证据存活不到卫生年龄门。轮转/唯一名错误文件改由
    # Invoke-StateDirHygiene 的 30 天年龄门单独管理，不计入 KeepLogs 份数。
    # 2026-11-12 并发专项补漏：只读入口（-DbStatus）按设计不拿单飞锁、却也走本函数，
    # 可能与本轮维护同时轮转——两个进程同时 Remove-Item 同一份超期日志时，后到者会因
    # 「文件不存在」抛错，在全局 EAP=Stop 下 trap 直接中止整轮维护。轮转是幂等清理，
    # 目标消失即视为已完成，一律 SilentlyContinue（不让删除竞态升级为维护失败）。
    Get-ChildItem -LiteralPath $LogDir -File -Filter '*.log' -ErrorAction SilentlyContinue |
        Where-Object {
            $_.Name -match '^\d{8}-\d{6}-.+\.log$' -and
            $_.Name -notmatch '-rotated-' -and
            $_.Name -notmatch '-error\.log$'
        } |
        Sort-Object LastWriteTime -Descending | Select-Object -Skip $KeepLogs |
        ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
    return $rc
}

function Invoke-Cleanup {
    # 临时目录兄弟项留 3 天；Kilo 托管临时目录内部留 7 天；配置备份留最近 2 个；
    # 数据目录增长项（session_diff/log/tsc-cache 30 天；session_share 60 天独立窗；
    # snapshot 按顶层目录 mtime 整份删除，2026-10-07/10-08 体检闭环）。
    # 两者失败都不互相阻断：返回首个非零退出码（后续步骤照跑）。
    $rc1 = Invoke-RepoScript -Script 'cleanup.sh' -ScriptArgs @('--run', '--days', '3', '--tmp-days', '7', '--keep-backups', '2') -Label 'cleanup'
    # 2026-10-07：不再带 --keep-snapshots。snapshot 是每个项目一份的影子 git 对象库（实测 423MB）
    # 且永不回收——storage-maintain 现按「顶层目录 mtime 超期」整份删除（只删含 .git/objects 的目录，
    # 不碰活跃库），这是「越用越臃肿」的最后一个无回收增长项。
    $rc2 = Invoke-RepoScript -Script 'scripts/storage-maintain.mjs' -ScriptArgs @('--run', '--days', '30') -Label 'storage' -Node
    # storage-maintain 退出码契约：0=正常 / 1=参数或目录不可读 / 2=部分缓存删除失败。
    # 与 db-maintain.sh 同口径：exit 2 只说明个别被占用文件删不掉，不能把已完成的清理/DB
    # 整体判失败——否则 lastCleanup 永不更新、每日任务反复重跑并误报停摆。保留警告。
    if ($rc2 -eq 2) {
        Write-Warning '[MAINT] storage-maintain 部分删除失败（exit 2）——按部分成功处理，可单独重跑'
        $rc2 = 0
    }
    if ($rc1 -ne 0) { return $rc1 }
    return $rc2
}

function Invoke-DbMaintain {
    param([switch]$StatusOnly)
    # 2026-10-07：不再无条件 --no-vacuum。db-maintain.sh 现自带 VACUUM 门槛——
    # 「空闲页占比 ≥ VACUUM_MIN_PCT（默认 25%）且当前无 kilo 写者」才执行，否则自动跳过。
    # 因此自动维护可以在无人值守时安全回收文件空间（此前只 DELETE，文件永不缩：
    # 实测 7.34GB 文件里 5.4GB 是 freelist 空洞）。Kilo 开着时该步自然跳过，不打断会话。
    $a = @('--days', '30')
    if ($StatusOnly) { $a = @('--status') }
    return Invoke-RepoScript -Script 'db-maintain.sh' -ScriptArgs $a -Label 'db'
}

# sqlite3 探测（安装期固化绝对路径进快捷方式，防登录时 PATH 差异/劫持）。
# 候选口径与 db-maintain.sh 的 resolve_sqlite3、scripts/vacuum-boot.ps1 保持一致：
# PATH → SQLite 标准安装目录（ProgramFiles/x86/LOCALAPPDATA）→ Git for Windows usr/bin
#（Git Bash 的 sqlite3 常在这里，而 Windows 原生 PowerShell 的 PATH 通常不含 usr/bin）。
function Resolve-Sqlite3 {
    $c = Get-Command sqlite3.exe -ErrorAction SilentlyContinue
    if ($c) { return $c.Source }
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

# ── 状态目录卫生（MoA P0-3，2026-11-04 实证：3 天堆 12 个日志、10-25 旧脚本副本、──
# ── 10-26 vacuum-at-logon 遗留、10-27 done 哨兵——只增不删就是新的泄漏面）────────
# 规则：时间戳日志年龄 >30 天强制删（数量门仍在 Invoke-RepoScript 既有轮转）；
# vacuum-boot.log / error.log 追加式长文件 >256KB 滚动成时间戳名，**不进** KeepLogs 数量轮转
# （否则证据很快被普通日志挤掉），只由本函数 30 天年龄门回收；
# 遗留物幂等清理；reclaim-intent 消费副本 >30 天删；总量 >200MB 告警（心跳侧独立复查）。
function Invoke-StateDirHygiene {
    if (-not (Test-Path -LiteralPath $LogDir)) { return }
    $now = Get-Date
    Get-ChildItem -LiteralPath $LogDir -File -Filter '*.log' -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^\d{8}-\d{6}-.+\.log$' -and $now.Subtract($_.LastWriteTime).TotalDays -gt $LogMaxAgeDays } |
        ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
    foreach ($n in @('vacuum-boot.log', 'error.log')) {
        $f = Join-Path $LogDir $n
        if (Test-Path -LiteralPath $f) {
            $item = Get-Item -LiteralPath $f
            if ($item.Length -gt 256KB) {
                $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
                try { Move-Item -LiteralPath $f -Destination (Join-Path $LogDir "$stamp-rotated-$n") -Force } catch { }
            }
        }
    }
    # 遗留物：vacuum-at-logon.*（10-25 起被 vacuum-boot.ps1 取代）、vacuum-boot.done（旧一次性哨兵）
    foreach ($n in @('vacuum-at-logon.ps1', 'vacuum-at-logon.log', 'vacuum-boot.done')) {
        Remove-Item -LiteralPath (Join-Path $LogDir $n) -Force -ErrorAction SilentlyContinue
    }
    # 状态目录里的旧脚本副本（-VacuumNow 过渡兼容兜底）：仓库 SSOT 存在且副本 >30 天即清
    $stateCopy = Join-Path $LogDir 'vacuum-boot.ps1'
    if (Test-Path -LiteralPath $stateCopy) {
        $item = Get-Item -LiteralPath $stateCopy
        if ($now.Subtract($item.LastWriteTime).TotalDays -gt $LogMaxAgeDays -and (Test-Path -LiteralPath $VacuumBootScript)) {
            Remove-Item -LiteralPath $stateCopy -Force -ErrorAction SilentlyContinue
            Write-Host '[MAINT] 已清理状态目录陈旧脚本副本（>30 天，仓库 SSOT 优先）'
        }
    }
    # reclaim-intent 消费副本（db-maintain.sh 单次消费 rename 产物）>30 天清理
    Get-ChildItem -LiteralPath $LogDir -File -Filter 'reclaim-intent.json.consumed-*' -ErrorAction SilentlyContinue |
        Where-Object { $now.Subtract($_.LastWriteTime).TotalDays -gt $LogMaxAgeDays } |
        ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
    # 总量观测（>200MB 说明轮转/卫生链路本身失效，交给心跳告警闭环）
    $files = @(Get-ChildItem -LiteralPath $LogDir -File -ErrorAction SilentlyContinue)
    $bytes = ($files | Measure-Object -Property Length -Sum).Sum
    if ($bytes -gt $StateDirMaxBytes) {
        Write-Warning ("[MAINT] 状态目录 {0:N1}MB 超 200MB 上限（{1} 个文件）——轮转/卫生是否停摆？" -f ($bytes / 1MB), $files.Count)
    }
}

# ── 孤儿进程收割（MoA P0-1：deny 优先 + 签名 allowlist + 父死 + 年龄 + 杀前复验）──
# 根因：Windows 不级联收割被中止命令的子进程树。实证泄漏：2× kilo.exe __background-process-runner
# 整树 powershell→npm→vite dev（10-29/11-03）、npm run dev ×2、start:test、npx jest、npx MCP——
# node 累计烧 117 CPU 小时。2026-11-05 扩面：Playwright/Puppeteer/vitest/mocha 驱动也收割
# （浏览器子进程随 taskkill /T 树杀；chrome/msedge 自身仍绝对 deny，永不按名字碰）。安全模型：
#   deny 优先   —— 候选只收 node.exe/kilo.exe（chrome/用户 shell 不在列）；命令行含 chrome/edge
#                  一律跳过；父进程仍活 = 活跃会话/用户自启，天然豁免。
#   三条件 AND  —— 父 PID 不在存活集 + 年龄 > $ReapMinAgeHours + 命中泄漏签名才杀；
#                  未命中签名只报告（含 pm2：可能托管用户业务，默认绝不杀）。
#   杀前复验   —— PID 复用防线：taskkill 前重查该 PID 的 CreationDate 与快照一致才动手。
#   树杀根层   —— 只对父死的最上层根 taskkill /T /F（内部父仍活的整树随根收割）。
# 日志：yyyyMMdd-HHmmss-reap.log（匹配既有轮转模式，随 KeepLogs/年龄门自动回收）。
function Invoke-OrphanReap {
    param([switch]$ListOnly)

    $null = New-Item -ItemType Directory -Force -Path $LogDir
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $reapLog = Join-Path $LogDir "$stamp-reap.log"
    # 惰性落盘：无孤儿时只输出控制台摘要、不写文件（否则每日两趟干跑会把日志堆爆，
    # KeepLogs=14 的轮转窗口被无信息量记录挤占）。有孤儿根才留下完整记录。
    $lines = New-Object 'System.Collections.Generic.List[string]'
    $say = { param($m) Write-Host $m; $lines.Add($m) }

    $killSigs = @(
        '__background-process-runner',                  # kilo 后台 runner 泄漏（实证）
        'npm-cli\.js.*\srun\s+dev',                     # npm run dev（vite dev server 实证）
        'npm-cli\.js.*\srun\s+start:test',              # llamas-api start:test 实证
        'npx-cli\.js',                                  # npx 拉起的 MCP/jest（实证 10-28/11-01）
        'node_modules[\\/].*(mcp|modelcontextprotocol)',# npx 缓存里的 MCP server
        '[\\/]jest([\\/]|\.js)',                        # jest 残留
        'playwright[\\/]',                              # Playwright 驱动残留（其浏览器子进程随树杀）
        'puppeteer[\\/]',                               # Puppeteer 驱动残留
        'node_modules[\\/].*(vitest|mocha)[\\/]'        # 测试 runner 残留
    )
    $reportOnlySigs = @('pm2')                          # pm2 daemon：只报告（P1 再条件化）

    try {
        $all = @(Get-CimInstance Win32_Process -ErrorAction Stop)
    } catch {
        # WMI/CIM 在加固主机上可能不可用；孤儿收割是 best-effort 附加项，不能让已成功的
        # 清理/DB 维护在 trap 中变失败，更不能阻断后续自愈装配。
        Write-Warning "[REAP] WMI 进程枚举不可用（$($_.Exception.GetType().Name)），本次跳过收割"
        return 0
    }
    $live = New-Object 'System.Collections.Generic.HashSet[uint32]'
    foreach ($p in $all) { [void]$live.Add([uint32]$p.ProcessId) }
    $cut = (Get-Date).AddHours(-1 * $ReapMinAgeHours)

    $considered = 0; $killed = 0; $reported = 0; $protected = 0
    foreach ($p in $all) {
        if ($p.Name -ne 'node.exe' -and $p.Name -ne 'kilo.exe') { continue }
        $cl = [string]$p.CommandLine
        if ($cl -match 'chrome|msedge') { continue }                     # deny：浏览器绝不碰
        if ($live.Contains([uint32]$p.ParentProcessId)) { continue }    # 父活=非孤儿（活跃会话/用户自启）
        # 加固主机/WMI 异常可能不给 CreationDate；null 参与日期比较不会命中年龄门，
        # 后续 TotalDays 直接抛异常并让整轮维护 trap。缺时间戳只复验保护，不进入收割。
        if ($null -eq $p.CreationDate) { $protected++; continue }
        if ($p.CreationDate -ge $cut) { continue }                       # 留 24h 观察窗
        $considered++
        $isPm2 = $false
        foreach ($s in $reportOnlySigs) { if ($cl -match $s) { $isPm2 = $true; break } }
        $clShort = if ($cl.Length -gt 140) { $cl.Substring(0, 140) } else { $cl }
        $age = [int]((Get-Date) - $p.CreationDate).TotalDays
        if ($isPm2) {
            & $say ("[REAP][REPORT-PM2] pid={0} ppid={1} age={2}d {3}" -f $p.ProcessId, $p.ParentProcessId, $age, $clShort)
            $reported++
            continue
        }
        $isKill = $false
        foreach ($s in $killSigs) { if ($cl -match $s) { $isKill = $true; break } }
        if (-not $isKill) {
            & $say ("[REAP][REPORT] pid={0} ppid={1} age={2}d {3}" -f $p.ProcessId, $p.ParentProcessId, $age, $clShort)
            $reported++
            continue
        }
        if ($ListOnly) {
            & $say ("[REAP][WOULD-KILL] pid={0} ppid={1} age={2}d {3}" -f $p.ProcessId, $p.ParentProcessId, $age, $clShort)
            continue
        }
        # 杀前复验（PID 复用防线）：PID 仍在且 CreationDate 与快照一致才动手
        $again = Get-CimInstance Win32_Process -Filter "ProcessId=$($p.ProcessId)" -ErrorAction SilentlyContinue
        if (-not $again -or $again.CreationDate -ne $p.CreationDate) {
            & $say ("[REAP][SKIP-REVALIDATE] pid={0}（PID 已变化/退出，跳过防误杀）" -f $p.ProcessId)
            $protected++
            continue
        }
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            $null = & taskkill.exe /PID $p.ProcessId /T /F 2>&1
            $rc = $LASTEXITCODE
        } finally { $ErrorActionPreference = $prevEap }
        # 退出判定必须等：taskkill /F 返回 0 后进程可能仍在「终止中」，立刻 Get-Process
        # 会误报 KILL-FAILED（2026-11-04 实测 5/7 误报）。等进程真正退出（上限 5s）。
        $gone = $true
        $proc = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
        if ($proc) {
            try { $gone = $proc.WaitForExit(5000) } catch { $gone = $false }
        }
        if ($rc -eq 0 -and $gone) {
            & $say ("[REAP][KILLED] pid={0} ppid={1} age={2}d {3}" -f $p.ProcessId, $p.ParentProcessId, $age, $clShort)
            $killed++
        } else {
            & $say ("[REAP][KILL-FAILED] pid={0} rc={1} gone={2}（权限不足/仍在退出，下轮复扫）" -f $p.ProcessId, $rc, $gone)
        }
    }
    $mode = if ($ListOnly) { 'DRY-RUN' } else { 'EXECUTE' }
    & $say ("[REAP] {0} 完成：孤儿根 {1} 个（收割成功 {2}），只报告 {3}，复验保护 {4}（minAge={5}h）" -f `
        $mode, $considered, $killed, $reported, $protected, $ReapMinAgeHours)
    if ($considered -gt 0) {
        try { $lines | Out-File -LiteralPath $reapLog -Append -Encoding utf8 } catch { }
    }
    return 0
}

# 安全废止 SYSTEM 开机通道（2026-12-10）：历史实现把 SYSTEM AtStartup 指向用户可写的
# scripts/vacuum-boot.ps1，且脚本内 sqlite3 回落到 PATH 查找——普通用户改仓库脚本或
# 劫持 PATH 即可让 SYSTEM 执行任意代码，是明确的本地提权面。安全模型无法靠“只读参数”
# 弥补（SYSTEM 必须读取用户 home 的 DB/flag），因此彻底不再创建/更新该任务。
# 保留此函数仅做遗留清理：有管理员权限时删除既有 kilo-vacuum-boot；非提权只提示。
# 不做 ProgramData 复制 + ACL 的复杂方案（脚本/DB 仍需跨用户边界，收益不抵复杂度）。
function Remove-LegacyBootTask {
    $existing = Get-ScheduledTask -TaskName $BootTaskName -ErrorAction SilentlyContinue
    if (-not $existing) { return }
    $isAdmin = $false
    try {
        $id = [Security.Principal.WindowsIdentity]::GetCurrent()
        $isAdmin = (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole(
            [Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch { $isAdmin = $false }
    if (-not $isAdmin) {
        Write-Host "[BOOT] 发现遗留 SYSTEM 开机任务 $BootTaskName（已废止：SYSTEM 执行用户可写脚本构成提权面）；提权后重跑 -Register 或 -Unregister 清理"
        return
    }
    try {
        Unregister-ScheduledTask -TaskName $BootTaskName -Confirm:$false -ErrorAction Stop | Out-Null
        Write-Host "[BOOT] 已清理遗留 SYSTEM 开机任务：$BootTaskName（自愈改由用户态登录 lnk 承担）"
    } catch {
        Write-Warning "[BOOT] 遗留 SYSTEM 开机任务清理失败（$($_.Exception.GetType().Name)）：$($_.Exception.Message)"
    }
}

# 自愈安装证据：隐藏控制台里的 Write-Warning 不能被心跳读取，必须把阻断原因落到
# vacuum-boot.log（心跳已有解析）与 startup-path.txt（ roaming/重定向 Startup 的真实路径）。
function Add-BootstrapEvidence {
    param([string]$Text)
    try { $Text | Out-File -LiteralPath (Join-Path $LogDir 'vacuum-boot.log') -Append -Encoding utf8 -ErrorAction Stop } catch { }
}
function Save-StartupPathEvidence {
    try { $StartupDir | Set-Content -LiteralPath (Join-Path $LogDir 'startup-path.txt') -Encoding utf8 -ErrorAction Stop } catch { }
}

# 仓库根锚点：心跳据此定位 <repo>/scripts/kilo-maintenance.ps1 自动补跑到期维护。
# 各入口（含 -Status / -InstallStartup 等早退分支）都在首次读状态时原子回写；仓库改名/移动后
# 任意一次维护或下发都会刷新该文件。只写目录字符串，不含命令参数。
function Save-RepoRootEvidence {
    try {
        $null = New-Item -ItemType Directory -Force -Path $LogDir -ErrorAction Stop
        $dst = Join-Path $LogDir 'repo-root.txt'
        $want = $RepoDir.TrimEnd('\', '/')
        # 值相同则不重写：-Status / -ListOrphans 等只读入口每次调用都回写会无谓改动 mtime，
        # 并放大并发读写窗口（心跳读锚点与本次写入交错）。仓库路径变化时照常原子覆盖。
        if (Test-Path -LiteralPath $dst) {
            $cur = Get-Content -LiteralPath $dst -Raw -ErrorAction SilentlyContinue
            if ($null -ne $cur -and $cur.Trim() -eq $want) { return }
        }
        # 与心跳 isLocalAbsolutePath 同口径（同 install.ps1）：win32 宿主只接受本地盘符绝对路径，非 Windows
        # 宿主才接受 POSIX 单斜杠根路径；UNC / 设备前缀 / 相对路径写了也会被心跳拒绝 → 不写并如实告警。
        $isWinHost = if ($null -ne $IsWindows) { [bool]$IsWindows } elseif ($PSVersionTable.PSEdition -eq 'Desktop') { $true } else { [System.IO.Path]::DirectorySeparatorChar -eq '\' }
        if (($want -match '^[/\\]{2}') -or -not (($want -match '^[A-Za-z]:[\\/]') -or ((-not $isWinHost) -and $want.StartsWith('/')))) {
            Write-Warning "[MAINT] WARN: 仓库路径 '$want' 不是本地绝对路径（UNC / 设备前缀 / 相对路径 / win32 下的 POSIX 根），心跳会拒绝该锚点 → 跳过写入；自动补跑可能失效，心跳仅自动执行本地盘绝对路径下的维护脚本，需将仓库置于本地盘路径后刷新锚点"
            return
        }
        $tmp = "$dst.tmp-$PID"
        try {
            [System.IO.File]::WriteAllText($tmp, ($want + "`n"), [System.Text.UTF8Encoding]::new($false))
            Move-Item -LiteralPath $tmp -Destination $dst -Force -ErrorAction Stop
        } catch {
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
            throw
        }
    } catch { }
}
Save-RepoRootEvidence

# 引导死锁自愈：flag 存在 → 装用户态登录快捷方式；flag 已解决 → 保留 lnk 作兜底。
# 装配前校验目标脚本/sqlite3 真实存在（回读校验），避免「装了但静默失败」的假自愈。
# 每次入口先清理遗留 SYSTEM 开机任务（安全废止，见 Remove-LegacyBootTask）。
function Ensure-VacuumBootstrap {
    Remove-LegacyBootTask
    Save-StartupPathEvidence
    # opt-out 优先于 flag 状态：哨兵存在即移除已有自动通道（无论当前是否有死锁 flag）。
    if (Test-Path -LiteralPath $BootstrapDisabled) {
        if (Test-Path -LiteralPath $BootstrapLnk) {
            Remove-Item -LiteralPath $BootstrapLnk -Force -ErrorAction SilentlyContinue
            Write-Warning "[BOOT] 自愈被用户禁用（$BootstrapDisabled 存在）——已移除登录自愈快捷方式（自动通道停止；-VacuumNow 手动仍可用，日志会说明 manual 豁免）"
        } else {
            Write-Warning "[BOOT] 自愈被用户禁用（$BootstrapDisabled 存在）——自动自愈不再安装；-VacuumNow 手动仍可用"
        }
        return
    }
    if (-not (Test-Path -LiteralPath $FlagFile)) {
        # 引导已解决后【保留】lnk 作永久兜底（用户态、无提权面）；vacuum-boot.ps1 无 flag
        # 秒退（<2s），常备开销可忽略。健康态早退分支也必须升级老 lnk 的窗口样式——
        # 旧版只在 flag 存在分支修，健康机上的旧快捷方式会一直以 Normal 窗口闪现。
        if (Test-Path -LiteralPath $BootstrapLnk) {
            try {
                $shHealthy = New-Object -ComObject WScript.Shell
                $lnkHealthy = $shHealthy.CreateShortcut($BootstrapLnk)
                if ($lnkHealthy.WindowStyle -ne 7) { $lnkHealthy.WindowStyle = 7; $lnkHealthy.Save() }
            } catch { }
            Write-Host '[BOOT] 引导已解决；自愈快捷方式保留作兜底（无 flag 时秒退）'
        }
        return
    }
    # 快捷方式「存在」不等于「可用」（2026-12-10 查漏）：仓库目录改名/迁移后 lnk 仍在但目标
    # 脚本已不存在，旧逻辑照报就绪，自愈永远不执行。回读 -File 目标（及注入的 sqlite 路径），
    # 失效则删除并重建。
    if (Test-Path -LiteralPath $BootstrapLnk) {
        $lnkValid = $false
        $lnkTarget = ''
        try {
            $shCheck = New-Object -ComObject WScript.Shell
            $checkLnk = $shCheck.CreateShortcut($BootstrapLnk)
            $mTarget = [regex]::Match([string]$checkLnk.Arguments, '-File\s+"([^"]+)"')
            if ($mTarget.Success) {
                $lnkTarget = $mTarget.Groups[1].Value
                $lnkValid = Test-Path -LiteralPath $lnkTarget
                $mSqlite = [regex]::Match([string]$checkLnk.Arguments, '-SqlitePath\s+"([^"]+)"')
                if ($lnkValid -and $mSqlite.Success -and -not (Test-Path -LiteralPath $mSqlite.Groups[1].Value)) {
                    $lnkValid = $false
                    $lnkTarget = "$lnkTarget；sqlite3=$($mSqlite.Groups[1].Value)"
                }
            }
        } catch { $lnkValid = $false }
        if ($lnkValid) {
            # 老版本已安装的有效快捷方式也要升级到最小化启动，不能只修新建项。
            if ($checkLnk.WindowStyle -ne 7) {
                try { $checkLnk.WindowStyle = 7; $checkLnk.Save() }
                catch {
                    Write-Warning "[BOOT] 旧快捷方式窗口样式升级失败（不影响本轮维护）：$($_.Exception.Message)"
                    Add-BootstrapEvidence "NOTE_BOOTSTRAP_SHORTCUT_STYLE 旧快捷方式窗口样式升级失败（不影响自愈功能）: $($_.Exception.Message)"
                }
            }
            Write-Host '[BOOT] 登录自愈快捷方式已就绪（下次登录无写者时自动离线 VACUUM）'
            return
        }
        Write-Warning "[BOOT] 登录自愈快捷方式目标失效（$lnkTarget），重建：$BootstrapLnk"
        Remove-Item -LiteralPath $BootstrapLnk -Force -ErrorAction SilentlyContinue
    }
    if (-not (Test-Path -LiteralPath $VacuumBootScript)) {
        Write-Warning "[BOOT] 缺 $VacuumBootScript —— 无法自动安装自愈（仓库不完整？）"
        Add-BootstrapEvidence "ABORT_BOOTSTRAP_SCRIPT vacuum-boot.ps1 不存在，无法安装登录自愈"
        return
    }
    $sqlite = Resolve-Sqlite3
    if (-not $sqlite) {
        Write-Warning '[BOOT] 找不到 sqlite3.exe（PATH / 标准安装路径 / Git usr/bin 均未命中）——无法自动安装自愈；安装 sqlite3 或加入 PATH 后，下次维护自动补装（详见 -Status）'
        Add-BootstrapEvidence 'ABORT sqlite3 not found（自动安装登录自愈阶段；PATH / 标准安装路径 / Git usr/bin 均未命中）'
        return
    }
    try {
        $ps = Resolve-PsHostExe
        $args = '-NoLogo -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -SqlitePath "{1}"' -f $VacuumBootScript, $sqlite
        $shell = New-Object -ComObject WScript.Shell
        $lnk = $shell.CreateShortcut($BootstrapLnk)
        $lnk.TargetPath = $ps
        $lnk.Arguments = $args
        # -WindowStyle Hidden 只在 PowerShell 接管后生效；快捷方式先最小化，消除登录时的控制台闪现。
        $lnk.WindowStyle = 7
        $lnk.WorkingDirectory = $RepoDir
        $lnk.Description = 'Kilo 引导死锁自愈（登录时无 kilo 写者则离线 VACUUM 转 auto_vacuum=2；常备兜底，无 flag 秒退）'
        $lnk.Save()
        $check = $shell.CreateShortcut($BootstrapLnk)
        if (-not (Test-Path -LiteralPath $BootstrapLnk) -or $check.Arguments -notmatch [regex]::Escape($VacuumBootScript)) {
            throw "自愈快捷方式回读校验失败（Arguments=$($check.Arguments)）"
        }
        Write-Host "[BOOT] 已自动安装登录自愈：$BootstrapLnk（下次登录无写者时离线 VACUUM，无需人工）"
    } catch {
        # 清理/DB 已成功时，Startup 权限或 WScript.Shell 被拦截不能把整轮维护改成失败；
        # 但必须留下机器可读证据，不能继续承诺「下次一定自动补装」。
        Write-Warning "[BOOT] 自愈快捷方式安装失败（$($_.Exception.GetType().Name)：$($_.Exception.Message)）；本轮维护结果不变"
        Add-BootstrapEvidence "ABORT_BOOTSTRAP_SHORTCUT $($_.Exception.GetType().Name): $($_.Exception.Message)"
    }
}

function Get-MaintenanceTask {
    param([string]$Name)
    Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
}

function Read-MaintState {
    $st = [pscustomobject]@{ lastCleanup = $null; lastDb = $null }
    if (Test-Path $StateFile) {
        try {
            $j = Get-Content -LiteralPath $StateFile -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($j.lastCleanup) { $st.lastCleanup = [datetime]$j.lastCleanup }
            if ($j.lastDb) { $st.lastDb = [datetime]$j.lastDb }
        } catch { Write-Warning "state.json 解析失败，按「从未执行」处理：$($_.Exception.Message)" }
    }
    return $st
}

function Write-MaintState {
    param($State)
    $null = New-Item -ItemType Directory -Force -Path $LogDir
    $json = [pscustomobject]@{
        lastCleanup = if ($State.lastCleanup) { $State.lastCleanup.ToString('o') } else { $null }
        lastDb      = if ($State.lastDb) { $State.lastDb.ToString('o') } else { $null }
        updatedAt   = (Get-Date).ToString('o')
    } | ConvertTo-Json
    # 原子写 + 无 BOM（2026-12-29 第 7 轮查漏）：旧版 Set-Content -Encoding UTF8 在 PS 5.1 写 BOM
    # 且非原子——心跳/只读入口并发读到半写文件会误判 state 损坏/缺失。tmp + Move-Item，失败清理 tmp。
    $tmp = "$StateFile.tmp-$PID"
    try {
        [System.IO.File]::WriteAllText($tmp, ($json + "`n"), [System.Text.UTF8Encoding]::new($false))
        Move-Item -LiteralPath $tmp -Destination $StateFile -Force -ErrorAction Stop
    } catch {
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        throw
    }
}

function Test-Due {
    param($Last, [int]$EveryDays)
    if (-not $Last) { return $true }
    $age = (Get-Date) - $Last
    # 未来时间戳（时钟回拨 / 异机拷贝的 state）超出 5 分钟容差即视为到期（与心跳
    # AUTO_HEAL_FUTURE_TOLERANCE_MS 同口径）：否则负龄会让 -AutoIfDue 永不执行，心跳只能按冷却
    # 周期空转、维护静默停摆（成功跑一轮后时间戳即被本地时钟覆盖）。
    if ($age.TotalMinutes -lt -5) { return $true }
    return $age.TotalDays -ge $EveryDays
}

# 登录自启：免管理员（写用户 Startup 目录）。带 -AutoIfDue，所以每次登录只补做真正过期的部分。
function Install-StartupShortcut {
    $ps = Resolve-PsHostExe
    $args = '-NoLogo -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -AutoIfDue' -f $SelfPath
    $shell = New-Object -ComObject WScript.Shell
    $lnk = $shell.CreateShortcut($StartupLnk)
    $lnk.TargetPath = $ps
    $lnk.Arguments = $args
    # 快捷方式窗口样式必须先于 PowerShell 生效：7=Minimized，随后脚本参数再切 Hidden。
    # 旧值 1=Normal 会在登录时先弹出普通控制台，DB 越大、维护越久越明显。
    $lnk.WindowStyle = 7
    $lnk.WorkingDirectory = $RepoDir
    $lnk.Description = 'Kilo 维护（登录时补做：临时文件清理 + kilo.db 瘦身）'
    $lnk.Save()

    # 立即回读校验：避免快捷方式指向不存在的路径却报「已安装」
    $check = $shell.CreateShortcut($StartupLnk)
    if (-not (Test-Path $StartupLnk) -or $check.Arguments -notmatch [regex]::Escape($SelfPath)) {
        throw "FAIL: 自启快捷方式校验失败（Arguments=$($check.Arguments)）"
    }
    # 安装成功即恢复完整自启语义：清除 -UninstallStartup 写入的 opt-out 哨兵，
    # 否则 Ensure-VacuumBootstrap 会继续移除登录自愈 lnk。
    Save-StartupPathEvidence
    if (Test-Path -LiteralPath $BootstrapDisabled) {
        Remove-Item -LiteralPath $BootstrapDisabled -Force -ErrorAction SilentlyContinue
        if (Test-Path -LiteralPath $BootstrapDisabled) {
            Write-Warning "[STARTUP] 自启已安装，但 vacuum-bootstrap.disabled 清除失败（VACUUM 自动自愈仍禁用，请检查文件权限）"
        } else {
            Write-Host '[STARTUP] 已清除 vacuum-bootstrap.disabled 哨兵：VACUUM 登录自愈恢复自动通道'
        }
    }
    Write-Host "[STARTUP] 已安装登录自启：$StartupLnk"
    Write-Host "[STARTUP] 目标脚本：$SelfPath"
    Write-Host "[STARTUP] 触发条件：清理间隔 > $CleanupEveryDays 天、DB 瘦身间隔 > $DbEveryDays 天（VACUUM 按阈值自动，无需人工）"
}

if ($Status) {
    foreach ($t in @($TaskDaily, $TaskWeekly)) {
        $task = Get-MaintenanceTask $t
        if ($task) {
            $info = $task | Get-ScheduledTaskInfo
            Write-Host "[TASK] $t  状态=$($task.State)  上次=$($info.LastRunTime)  结果=$($info.LastTaskResult)  下次=$($info.NextRunTime)"
            # 2026-11-12：非 0 结果可见化（12:45 周任务曾被外部终止 0xC000013A，只因后一次清理
            # 刷新了 state.json 就被心跳判「健康」——计划任务层面的失败不能再靠人翻结果码发现）。
            # 0x41301=运行中 / 0x41303=从未运行，其余非 0 都点名；下个触发点会自动重跑，无需人工。
            $res = [int64]$info.LastTaskResult
            if ($res -ne 0 -and $res -ne 267009 -and $res -ne 267011) {
                Write-Host ("[WARN] {0} 上次运行未成功（0x{1:X8}）——外部终止/失败；下个触发点会自动重跑，连续出现再看维护日志" -f $t, $res)
            }
        } else {
            Write-Host "[TASK] $t  未注册"
        }
    }
    # ⚠ 2026-09-27 事故：仓库目录改名（kilo_config → kilo-runtime）后，登录自启快捷方式仍
    # 指向旧路径，快捷方式**文件存在但目标脚本已不存在**——-Status 只看文件在不在，照报
    # 「已安装」，实际自 9/19 起每次登录都静默失败，维护停了 11 天。故此处必须回读快捷方式
    # 的 -File 目标并验证其真实存在，失效则显式报警（可观测性缺口，不是口味问题）。
    $startupState = '未安装'
    if (Test-Path $StartupLnk) {
        $startupState = '已安装'
        try {
            $sh = New-Object -ComObject WScript.Shell
            $m = [regex]::Match($sh.CreateShortcut($StartupLnk).Arguments, '-File\s+"([^"]+)"')
            if (-not $m.Success) {
                $startupState = '已安装·失效（无法解析目标脚本）'
            } elseif (-not (Test-Path -LiteralPath $m.Groups[1].Value)) {
                $startupState = "已安装·失效（目标不存在：$($m.Groups[1].Value)）—— 重跑 -InstallStartup 修复"
            }
        } catch {
            $startupState = "已安装·校验异常（$($_.Exception.Message)）"
        }
    }
    Write-Host ("[AUTO] 登录自启：{0}  {1}" -f $startupState, $StartupLnk)
    $st = Read-MaintState
    Write-Host ("[AUTO] 上次清理：{0}（{1}）  上次 DB 瘦身：{2}（{3}）" -f `
        $(if ($st.lastCleanup) { $st.lastCleanup } else { '从未' }), $(if (Test-Due $st.lastCleanup $CleanupEveryDays) { '已到期' } else { '未到期' }), `
        $(if ($st.lastDb) { $st.lastDb } else { '从未' }), $(if (Test-Due $st.lastDb $DbEveryDays) { '已到期' } else { '未到期' }))
    Write-Host "[AUTO] DB 瘦身：VACUUM 按阈值自动（空闲占比 ≥25% 且无写者才执行，无需人工；详见 -DbStatus）"
    # 心跳自动补跑标记与仓库锚点（2026-12-29 第 7 轮查漏）：心跳告警把 -Status 作为排障入口，
    # 旧版 -Status 只列 LogDir 文件不解析这两者——自动补跑失败 lastError/重试时间、锚点失效都看不到。
    $anchorFile = Join-Path $LogDir 'repo-root.txt'
    $anchorNote = '缺失（心跳无法定位仓库脚本自动补跑）'
    if (Test-Path -LiteralPath $anchorFile) {
        $anchorRaw = Get-Content -LiteralPath $anchorFile -Raw -ErrorAction SilentlyContinue
        $anchorVal = if ($null -ne $anchorRaw) { $anchorRaw.Trim() } else { '' }
        $isWinHost = if ($null -ne $IsWindows) { [bool]$IsWindows } elseif ($PSVersionTable.PSEdition -eq 'Desktop') { $true } else { [System.IO.Path]::DirectorySeparatorChar -eq '\' }
        $anchorLocal = $anchorVal -and -not ($anchorVal -match '^[/\\]{2}') -and (($anchorVal -match '^[A-Za-z]:[\\/]') -or ((-not $isWinHost) -and $anchorVal.StartsWith('/')))
        if (-not $anchorVal) { $anchorNote = '空（无效）' }
        elseif (-not $anchorLocal) { $anchorNote = "无效（不是本地绝对路径，心跳会拒绝）：$anchorVal" }
        else {
            $anchorScript = Join-Path $anchorVal 'scripts\kilo-maintenance.ps1'
            if (Test-Path -LiteralPath $anchorScript) { $anchorNote = "有效：$anchorVal" }
            else { $anchorNote = "失效（脚本不存在：$anchorScript）" }
        }
    }
    Write-Host "[AUTO] 仓库锚点：$anchorNote"
    $healFile = Join-Path $LogDir 'heartbeat-autoheal.json'
    if (Test-Path -LiteralPath $healFile) {
        try {
            $ha = Get-Content -LiteralPath $healFile -Raw -Encoding UTF8 | ConvertFrom-Json
            $fmtMs = {
                param($v)
                if ($null -eq $v -or "$v" -eq '') { return '-' }
                try { return [DateTimeOffset]::FromUnixTimeMilliseconds([int64]$v).LocalDateTime.ToString('yyyy-MM-dd HH:mm:ss') } catch { return "$v" }
            }
            $haState = if ($ha.lastError) { "上次失败：$($ha.lastError)" } else { '无失败记录' }
            Write-Host ("[AUTO] 自动补跑标记：上次尝试={0}  上次成功={1}  下次重试={2}  {3}" -f (& $fmtMs $ha.lastAttemptAt), (& $fmtMs $ha.lastOkAt), (& $fmtMs $ha.nextRetryAt), $haState)
        } catch { Write-Host "[AUTO] 自动补跑标记：解析失败（$($_.Exception.Message)）" }
    } else {
        Write-Host '[AUTO] 自动补跑标记：无记录（尚未触发）'
    }
    # 引导死锁自愈状态（2026-11-04 全自动闭环）
    if (Test-Path -LiteralPath $FlagFile) {
        # null-safe（2026-12-10）：flag 可能由旧版/手工创建而缺 unresolvedSince。原链式
        # `.Matches.Groups[1].Value` 在无匹配时对 $null 继续索引，严格模式下直接崩掉 -Status。
        $since = $null
        $sinceMatch = Select-String -LiteralPath $FlagFile -Pattern '^unresolvedSince=(.+)$' -ErrorAction SilentlyContinue |
            Select-Object -Last 1
        if ($sinceMatch -and $sinceMatch.Matches.Count -gt 0 -and $sinceMatch.Matches[0].Groups.Count -gt 1) {
            $since = $sinceMatch.Matches[0].Groups[1].Value
        }
        $bootState = '未安装（下次维护 RunOnce 自动补装）'
        if (Test-Path -LiteralPath $BootstrapDisabled) { $bootState = '被用户禁用（vacuum-bootstrap.disabled）' }
        elseif (Test-Path -LiteralPath $BootstrapLnk) {
            $bootState = '已安装（下次登录无写者时自动离线 VACUUM）'
            try {
                $sh = New-Object -ComObject WScript.Shell
                $m = [regex]::Match($sh.CreateShortcut($BootstrapLnk).Arguments, '-File\s+"([^"]+)"')
                if (-not $m.Success -or -not (Test-Path -LiteralPath $m.Groups[1].Value)) { $bootState = '已安装·失效（目标脚本不存在）' }
            } catch { $bootState = "已安装·校验异常（$($_.Exception.Message)）" }
        }
        elseif (-not (Test-Path -LiteralPath $VacuumBootScript)) { $bootState = "无法安装（缺 $VacuumBootScript）" }
        elseif (-not (Resolve-Sqlite3)) { $bootState = '无法安装（PATH / 标准安装路径 / Git usr/bin 均未找到 sqlite3.exe，安装后下次维护自动补装）' }
        Write-Host ("[BOOT] 引导死锁 flag：存在（{0} 起）  登录自愈：{1}" -f $(if ($since) { $since } else { '?' }), $bootState)
    } else {
        Write-Host '[BOOT] 引导死锁 flag：无（库健康或自愈已完成）'
    }
    # 遗留 SYSTEM 开机任务可见性（2026-12-10 起已废止，不再创建；只提示清理）
    $bt = Get-ScheduledTask -TaskName $BootTaskName -ErrorAction SilentlyContinue
    if ($bt) {
        $bi = $bt | Get-ScheduledTaskInfo
        Write-Host ("[BOOT] 开机通道：遗留 SYSTEM 任务 {0} 仍存在（已废止：SYSTEM 执行用户可写脚本有提权风险；提权后 -Register/-Unregister 清理）状态={1} 上次={2} 结果={3}" -f $BootTaskName, $bt.State, $bi.LastRunTime, $bi.LastTaskResult)
    } else {
        Write-Host '[BOOT] 开机通道：已废止（不再创建 SYSTEM 任务；用户态登录 lnk 兜底）'
    }
    # 最近一次孤儿收割记录（无记录=无孤儿，健康态不落盘）
    $lastReap = @(Get-ChildItem -LiteralPath $LogDir -File -Filter '*-reap.log' -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1)
    if ($lastReap.Count) {
        Write-Host "[REAP] 最近收割（$($lastReap[0].Name)）："
        Get-Content -LiteralPath $lastReap[0].FullName -Encoding UTF8 -ErrorAction SilentlyContinue | Select-Object -Last 3 | ForEach-Object { Write-Host "       $_" }
    } else {
        Write-Host '[REAP] 孤儿收割：尚无记录（健康；-ListOrphans 可只读干跑）'
    }
    if (Test-Path $LogDir) {
        $dirFiles = @(Get-ChildItem -LiteralPath $LogDir -File)
        $dirBytes = ($dirFiles | Measure-Object -Property Length -Sum).Sum
        Write-Host ("[DIR ] {0}  {1} 个文件  {2:N1} MB（卫生上限 200MB）" -f $LogDir, $dirFiles.Count, ($dirBytes / 1MB))
    }
    Write-Host "[LOG ] $LogDir"
    if (Test-Path $LogDir) {
        Get-ChildItem -LiteralPath $LogDir -File | Sort-Object LastWriteTime -Descending |
            Select-Object -First 5 | ForEach-Object { Write-Host ("       {0}  {1:N1} KB  {2}" -f $_.LastWriteTime, ($_.Length / 1KB), $_.Name) }
    }
    # 失败留痕：自启是隐藏进程，出错只能靠 error.log 发现
    $errLog = Join-Path $LogDir 'error.log'
    if (Test-Path $errLog) {
        Write-Host "[ERR ] $errLog（最近 3 条）："
        Get-Content -LiteralPath $errLog -Encoding UTF8 -ErrorAction SilentlyContinue | Select-Object -Last 3 | ForEach-Object { Write-Host "       $_" }
    }
    exit 0
}

if ($UninstallStartup) {
    if (Test-Path $StartupLnk) { Remove-Item -LiteralPath $StartupLnk -Force; Write-Host "[STARTUP] 已移除 $StartupLnk" }
    else { Write-Host "[STARTUP] 未安装（跳过）" }
    if (Test-Path $BootstrapLnk) { Remove-Item -LiteralPath $BootstrapLnk -Force; Write-Host "[STARTUP] 已移除 $BootstrapLnk" }
    # 防止每日计划任务/下次维护重新安装 VACUUM 登录项；手动 -VacuumNow 仍可显式使用。
    $null = New-Item -ItemType Directory -Force -Path $LogDir
    "disabled by -UninstallStartup $(Get-Date -Format 'o')" | Set-Content -LiteralPath $BootstrapDisabled -Encoding utf8
    Write-Host '[STARTUP] VACUUM 自愈已禁用（哨兵已写入；删除哨兵可恢复）'
    exit 0
}

if ($InstallStartup) { Install-StartupShortcut; exit 0 }

if ($ListOrphans) { Invoke-OrphanReap -ListOnly | Out-Null; exit 0 }
if ($ReapOrphans) { Invoke-OrphanReap | Out-Null; exit 0 }

if ($Unregister) {
    foreach ($t in @($TaskDaily, $TaskWeekly)) {
        if (Get-MaintenanceTask $t) { Unregister-ScheduledTask -TaskName $t -Confirm:$false; Write-Host "[TASK] 已删除 $t" }
        else { Write-Host "[TASK] 未注册 $t（跳过）" }
    }
    # 遗留开机通道一并移除（SYSTEM 任务删除需管理员；失败不阻断其余清理）
    try {
        if (Get-ScheduledTask -TaskName $BootTaskName -ErrorAction SilentlyContinue) {
            Unregister-ScheduledTask -TaskName $BootTaskName -Confirm:$false
            Write-Host "[TASK] 已删除 $BootTaskName"
        }
    } catch { Write-Warning "[TASK] $BootTaskName 删除失败（需管理员）：$($_.Exception.Message)" }
    exit 0
}

if ($Register) {
    $bash = Resolve-Bash
    # 注册前置校验：storage-maintain.mjs 走 node——缺 Node 在注册时就报，
    # 而不是每天 04:00 任务静默失败（error.log 才能发现）
    $node = Resolve-Node
    $self = $SelfPath
    $psExe = Resolve-PsHostExe
    $actionClean = New-ScheduledTaskAction -Execute $psExe `
        -Argument ('-NoLogo -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -CleanupOnly' -f $self) `
        -WorkingDirectory $RepoDir
    $actionFull = New-ScheduledTaskAction -Execute $psExe `
        -Argument ('-NoLogo -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -RunOnce' -f $self) `
        -WorkingDirectory $RepoDir

    # 只在用户会话内运行（无需存储密码）；未登录/关机时 StartWhenAvailable 决定补跑
    $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 30) -MultipleInstances IgnoreNew

    # 触发器（2026-10-18 修正）：仅 AtLogOn 在常开机上会漏跑——10-15 05:04 开机后连续运行
    # 3 天未登录，DB 从 4.46GB 涨到 7.29GB。改为 AtLogOn + 每日 12:30/12:45 双触发：
    # 12:30 清理文件、12:45 清理 + DB 瘦身；StartWhenAvailable 负责关机/休眠错过补跑，
    # 两者靠 state.json 的到期判断保持幂等。12:30 选在常用工作时段，避开 04:00 关机窗口。
    $tDaily  = @((New-ScheduledTaskTrigger -AtLogOn), (New-ScheduledTaskTrigger -Daily -At '12:30'))
    $tWeekly = @((New-ScheduledTaskTrigger -AtLogOn), (New-ScheduledTaskTrigger -Daily -At '12:45'))

    try {
        # -ErrorAction Stop：非提权时 Access denied 属**非终止**错误，此前会继续打印「已注册」
        # （2026-12-01 实测：三条 Register 全被拒，输出却声称注册成功，-Status 仍是未注册）。
        Register-ScheduledTask -TaskName $TaskDaily -Action $actionClean -Trigger $tDaily -Principal $principal -Settings $settings -Description $TaskDesc -Force -ErrorAction Stop | Out-Null
        Register-ScheduledTask -TaskName $TaskWeekly -Action $actionFull -Trigger $tWeekly -Principal $principal -Settings $settings -Description $TaskDesc -Force -ErrorAction Stop | Out-Null
    }
    catch {
        # 常见失败：非管理员（Access denied / 0x80070005）。放宽 catch —— 只捕 RuntimeException
        # 会漏掉 UnauthorizedAccessException 等原生异常，导致输出裸堆栈而非友好提示。
        Write-Warning "[TASK] 系统计划任务注册失败（$($_.Exception.GetType().Name)）：$($_.Exception.Message)"
        Write-Warning "[TASK] 免管理员替代方案：以管理员身份重开 PowerShell 后重跑本命令，或改用 -InstallStartup（登录自启 + 到期判断）。"
        exit 2
    }
    # 安全废止（2026-12-10）：不再创建/更新 SYSTEM AtStartup 任务（SYSTEM 执行用户可写
    # 仓库脚本 = 提权面）。管理员流程只负责清理历史遗留 kilo-vacuum-boot。
    Remove-LegacyBootTask
    # 回读校验（2026-12-01）：注册调用可能「成功返回但任务不存在」（权限策略/服务异常）。
    # 只有 Get-ScheduledTask 能读回两条任务才打印成功——杜绝假成功误导用户以为已恢复定时通道。
    $missingTasks = @($TaskDaily, $TaskWeekly) | Where-Object {
        -not (Get-ScheduledTask -TaskName $_ -ErrorAction SilentlyContinue)
    }
    if (@($missingTasks).Count -gt 0) {
        Write-Warning "[TASK] 注册后回读校验失败：$($missingTasks -join '、') 不存在（非管理员/任务计划服务异常）"
        Write-Warning "[TASK] 免管理员替代方案：-InstallStartup（登录自启 + 到期判断）；提权后可重跑 -Register。"
        exit 2
    }
    # 注册成功（回读确认两条任务都在）即恢复完整自启语义：清除 -UninstallStartup
    # 写入的 opt-out 哨兵，否则 Ensure-VacuumBootstrap 会继续移除登录自愈 lnk。
    if (Test-Path -LiteralPath $BootstrapDisabled) {
        Remove-Item -LiteralPath $BootstrapDisabled -Force -ErrorAction SilentlyContinue
        if (Test-Path -LiteralPath $BootstrapDisabled) {
            Write-Warning "[TASK] 任务已注册，但 vacuum-bootstrap.disabled 清除失败（VACUUM 自动自愈仍禁用，请检查文件权限）"
        } else {
            Write-Host '[TASK] 已清除 vacuum-bootstrap.disabled 哨兵：VACUUM 登录自愈恢复自动通道'
        }
    }
    Write-Host "[TASK] 已注册：$TaskDaily（登录时 + 每日 12:30 清理）、$TaskWeekly（登录时 + 每日 12:45 清理 + DB 瘦身）"
    Write-Host "[TASK] 触发器=登录时 + 每日 12:30/12:45；StartWhenAvailable 补跑；state.json 到期判断保持幂等"
    Write-Host "[TASK] bash: $bash  node: $node"
    Write-Host "[TASK] VACUUM 已按阈值自动化（空闲页 ≥25% 且无 kilo 写者才跑；否则跳过）"
    exit 0
}

if ($DbStatus) { exit (Invoke-DbMaintain -StatusOnly) }

if ($VacuumNow) {
    # 手动兜底：不依赖受保护的 kilo-vacuum-once 计划任务。关闭全部 Kilo 后执行，
    # vacuum-boot.ps1 自身会拒绝在有 kilo 写者时启动，避免独占锁打断会话。
    # 优先仓库内脚本（SSOT；随仓库更新）；state 目录遗留副本仅作过渡兼容兜底。
    $vacuumScript = $VacuumBootScript
    if (-not (Test-Path -LiteralPath $vacuumScript)) { $vacuumScript = Join-Path $LogDir 'vacuum-boot.ps1' }
    if (-not (Test-Path -LiteralPath $vacuumScript)) { throw "FAIL: 缺少离线 VACUUM 脚本 $vacuumScript" }
    $vacuumArgs = @('-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $vacuumScript)
    $sqlite = Resolve-Sqlite3
    # 找不到 sqlite3 时省略可选参数，让 vacuum-boot 自己落 ABORT 日志；直接传 $null 会在
    # PowerShell 参数绑定阶段失败，心跳反而拿不到机器可读证据。
    if ($sqlite) { $vacuumArgs += @('-SqlitePath', $sqlite) }
    $vacuumArgs += @('-Trigger', 'manual')
    $psExe = Resolve-PsHostExe
    & $psExe @vacuumArgs
    exit $LASTEXITCODE
}

# 变更类入口（-CleanupOnly / -RunOnce / -AutoIfDue）单飞互斥：只读入口（-Status /
# -DbStatus / -ListOrphans）不加锁，维护运行中仍可诊断。锁随进程存活（OS 释放）。
$script:MaintRunLock = Enter-MaintRunLock
if ($null -eq $script:MaintRunLock) { exit 0 }

if ($CleanupOnly) {
    $rc = Invoke-Cleanup
    $st = Read-MaintState
    if ($rc -eq 0) { $st.lastCleanup = Get-Date; Write-MaintState $st }
    else { Add-MaintErrorLog "[ERROR] $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') CleanupOnly 维护失败（rc=$rc），日志目录 $LogDir" | Out-Null }
    Invoke-StateDirHygiene
    Invoke-OrphanReap | Out-Null
    Ensure-VacuumBootstrap
    exit $rc
}

if ($RunOnce) {
    $rc1 = Invoke-Cleanup
    $rc2 = Invoke-DbMaintain
    $st = Read-MaintState
    if ($rc1 -eq 0) { $st.lastCleanup = Get-Date }
    if ($rc2 -eq 0) { $st.lastDb = Get-Date }
    Write-MaintState $st
    Invoke-StateDirHygiene
    Invoke-OrphanReap | Out-Null
    Ensure-VacuumBootstrap
    if ($rc1 -ne 0 -or $rc2 -ne 0) {
        # 显式 exit 1 不走 trap：非零退出也必须落 error.log（心跳 48h 证据与 -Status [ERR] 都读它）
        Add-MaintErrorLog "[ERROR] $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') RunOnce 维护失败（cleanup rc=$rc1，db rc=$rc2），日志目录 $LogDir" | Out-Null
        exit 1
    } else { exit 0 }
}

# 登录自启入口：只执行真正过期的部分，避免每次登录都动 DB
if ($AutoIfDue) {
    $st = Read-MaintState
    $did = @()
    $failed = @()
    if (Test-Due $st.lastCleanup $CleanupEveryDays) {
        if ((Invoke-Cleanup) -eq 0) { $st.lastCleanup = Get-Date; $did += 'cleanup' } else { $failed += 'cleanup' }
    }
    if (Test-Due $st.lastDb $DbEveryDays) {
        if ((Invoke-DbMaintain) -eq 0) { $st.lastDb = Get-Date; $did += 'db' } else { $failed += 'db' }
    }
    Write-MaintState $st
    Invoke-StateDirHygiene
    Invoke-OrphanReap | Out-Null
    Ensure-VacuumBootstrap
    if ($failed.Count -gt 0) {
        Write-Host "[AUTO] 失败：$($failed -join ' + ')（成功：$($did -join ' + ')）"
        # 隐藏窗口/分离 spawn 的 stdout 不可见且 exit 1 不触发 trap：落 error.log 供心跳与 -Status 消费
        Add-MaintErrorLog "[ERROR] $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') AutoIfDue 维护失败：$($failed -join ' + ')（成功：$($did -join ' + ')），日志目录 $LogDir" | Out-Null
    }
    elseif ($did.Count -eq 0) { Write-Host '[AUTO] 均未到期，跳过（-Status 可看到期时间）' }
    else { Write-Host "[AUTO] 已执行：$($did -join ' + ')" }
    if ($failed.Count -gt 0) { exit 1 }
    exit 0
}

Write-Host "未指定动作。用 -RunOnce / -CleanupOnly / -DbStatus / -VacuumNow / -AutoIfDue / -InstallStartup / -Register / -Status。"
exit 0
