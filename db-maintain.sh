#!/usr/bin/env bash
# kilo.db 维护：清理事件溯源表 + 过期会话数据，保留记忆/凭证/近期会话
#
# 背景（2026-09-14 实测）：kilo.db 的构成 ——
#   event 表（message.part.updated / message.updated 等纯事件溯源流水，占大头）
#   part 表（消息内容） / message / session
#   真正有价值且极小：memory/（每项目几 KB）、credential、project
#
# 用法：
#   ./db-maintain.sh               清理（默认保留最近 30 天会话）
#   ./db-maintain.sh --days N      自定义保留天数
#   ./db-maintain.sh --status      只读体检，不动数据
#   ./db-maintain.sh --no-vacuum   只 DELETE 不做 VACUUM（短锁，适合 Kilo 仍在运行）
#   ./db-maintain.sh --force       检测到其它 kilo 写者时仍执行 VACUUM（默认拒绝）
#   ./db-maintain.sh --batch N     调整 event 每批删除行数（默认 20000）
#   ./db-maintain.sh --batch-msg N 调整 message 每批删除行数（默认 2000，级联 part 更重）
#   ./db-maintain.sh --batch-part N 调整所有孤儿子表每批删除行数（默认 2000，part 表达式索引最重）
#   ./db-maintain.sh --ivac N      调整 incremental_vacuum 每次回收页数（默认 20000=80MB）
#   ./db-maintain.sh --ivac-rounds N 调整回收趟数上限（缺省按 freelist 自动计算并夹到 20..100）
#
# 集成（2026-10-07，2026-10-08 补 session_share/snapshot）：DB 清理完成后自动跑
# storage-maintain（session_diff/log/tsc-cache 30 天窗 + session_share 60 天独立窗 +
# snapshot 目录级回收 + tool-output 失控看门狗 256MB/闲置 60min），失败不中断后续清理；
# exit 1/其它非零最终退出 1 并写 lastResult=failed（防止每日调度持续失败却被心跳判健康）；
# exit 2=storage-maintain 部分缓存删除失败（见其脚本头退出码契约），只告警 partial，
# 不把已成功的 DELETE/checkpoint/integrity 整轮标失败，也不阻止 lastDb 更新（可单独重跑）。
# 调度由 kilo-maintenance.ps1 承担：每日 12:30 -CleanupOnly、12:45 -RunOnce
# （DB 清理每天到期，state.json 到期判断保持幂等），无需人工每周跑。
#
# 安全性：只 DELETE 事件流/过期消息；不触碰 memory、credential、project。
#
# 2026-09-15 复查（为什么会出现「Failed to execute statement / UnknownError」）：
#   1. Kilo 的 sqlite 连接固定 `PRAGMA busy_timeout = 5000`（二进制内实测），
#      任何一条写语句拿不到锁超过 5s 就直接失败，Drizzle 把底层 SqliteError 包装成
#      固定文案 "Failed to execute statement"，UI 只显示 UnknownError —— 真实原因被吞。
#      即：维护期间正在跑的会话写库失败，就是这个报错（不是模型/provider 故障）。
#   2. VACUUM 需要独占锁且整体重写文件，在 Kilo 活着时执行 = 长时间占锁，
#      必然打断并发会话。因此默认在检测到 kilo 写者时拒绝 VACUUM。
#   3. DELETE 改为分批提交，缩短单次持锁时间；每条语句单独判定退出码，
#      旧版 `q "..." >/dev/null && echo ok` 会把失败静默当成成功（实测 VACUUM 被中止仍打印 ok）。
set -euo pipefail

EXT="${KILO_EXE:-}"
if [ -z "$EXT" ]; then
  # 仅未显式配置时自动发现最新扩展内嵌 CLI；显式 KILO_EXE 失效必须进入早失败记账，
  # 不得悄悄换成本机另一份二进制，否则故障注入与预定运行环境都会失真。
  # 平台差异（macOS 适配）：Windows Git Bash 内嵌 CLI 是 bin/kilo.exe，macOS/Linux 是 bin/kilo；
  # 写死 kilo.exe 在 POSIX 上会让 ls 失败、set -e 下在第一条 SQL 前就静默 exit 1。
  case "$(uname -s 2>/dev/null || echo unknown)" in
    MINGW*|MSYS*|CYGWIN*) KILO_BIN_NAME="kilo.exe" ;;
    *) KILO_BIN_NAME="kilo" ;;
  esac
  EXT="$(ls -d "$HOME"/.vscode/extensions/kilocode.kilo-code-*/bin/"$KILO_BIN_NAME" 2>/dev/null | sort -V | tail -1 || true)"
fi
# KILO_DB 覆盖时视为「离线/副本」目标：不套用 VACUUM 写者门禁（便于演练与迁移）
DB="${KILO_DB:-${XDG_DATA_HOME:-$HOME/.local/share}/kilo/kilo.db}"
IS_LIVE=1; [ -n "${KILO_DB:-}" ] && IS_LIVE=0
# 维护状态目录（与 scripts/kilo-maintenance.ps1、plugin/maintenance-heartbeat.ts、install.ps1
# 共用 KILO_MAINT_STATE_HOME 口径：仅接受本地绝对路径且非根目录，空白/相对/UNC/设备前缀一律
# 回退 $HOME——任一侧改口径必须同步其余几侧，否则状态根分裂：心跳读不到 stats/flag/intent，
# 自动补跑冷却标记与 ps1 state.json 错位。2026-12-29 第 7 轮查漏：此前仅 hb/ps1/install 支持）：
#   db-stats.txt         —— run 模式结束时写（key=value），心跳插件据此做增长/收敛判定（零依赖读文本）
#   db-stats-history.jsonl —— 每轮追加一行快照（有界保留），心跳据此找「≥24h 前」的基线：
#                          一天多次维护时 stats.prev 只隔几小时，仅凭相邻 prev 的日增长判定
#                          会因 days<1 永不触发（2026-12-10 查漏）
#   vacuum-needed.flag   —— auto_vacuum≠2 且有写者（引导死锁）时写，登录自愈脚本成功后删
MaintStateHome="$HOME"
if [ -n "${KILO_MAINT_STATE_HOME:-}" ]; then
    raw_state_home="$KILO_MAINT_STATE_HOME"
    raw_state_home="${raw_state_home#"${raw_state_home%%[![:space:]]*}"}"
    raw_state_home="${raw_state_home%"${raw_state_home##*[![:space:]]}"}"
    state_home_ok=0
    case "$(uname -s 2>/dev/null || echo unknown)" in
        MINGW*|MSYS*|CYGWIN*)
            # Windows 宿主：仅接受盘符绝对路径且非盘根（C:\ / C:/ / C:\\ 等价拒绝）
            case "$raw_state_home" in
                [A-Za-z]:[\\/]*)
                    rest_state_home="${raw_state_home#??}"
                    case "$rest_state_home" in
                        *[!\\/]*) state_home_ok=1 ;;
                    esac ;;
            esac ;;
        *)
            # POSIX 宿主：仅接受单斜杠根绝对路径，拒绝 / 与 UNC 形 //server/share
            case "$raw_state_home" in
                /*) case "$raw_state_home" in /|//*) ;; *) state_home_ok=1 ;; esac ;;
            esac ;;
    esac
    if [ "$state_home_ok" = "1" ]; then
        MaintStateHome="$raw_state_home"
    else
        printf 'WARN: KILO_MAINT_STATE_HOME 需为本地绝对路径且非盘根（如 C:\\...），实际 '\''%s'\'' → 回退 $HOME\n' "$raw_state_home" >&2
    fi
fi
MAINT_DIR="$MaintStateHome/.local/state/kilo/maintenance"
STATS_FILE="$MAINT_DIR/db-stats.txt"
STATS_HISTORY_FILE="$MAINT_DIR/db-stats-history.jsonl"
STATS_HISTORY_MAX=200   # 历史行数硬上限（每轮一行；按每天 2-4 轮可覆盖 1-3 个月）
FLAG_FILE="$MAINT_DIR/vacuum-needed.flag"
# reclaim-intent.json：心跳插件发现「日增 > 回收上限」时原子写的声明式意图（MoA P0-4）。
# 白名单 schema {issuedAt, rounds}——不携带路径/命令（红线）；这里单次消费（rename 防
# 并发重复），新鲜度 24h 防陈旧回放，rounds 硬夹 20..40（伪造文件最坏效果=多耗 IO）。
INTENT_FILE="$MAINT_DIR/reclaim-intent.json"
DAYS=30
MODE=run
DO_VACUUM=1
FORCE=0
BATCH_EVENT=20000  # 每批 DELETE 行数：控制单次写锁时长（Kilo busy_timeout 只有 5s；5 万行实测单批 8-15s，已超时）
BATCH_MSG=2000     # message 每行可能级联大量 part，批次要更小
BATCH_PART=2000    # 所有孤儿子表每批行数：recall_part_search_idx 是大表达式索引，part 批次仍是最重约束
IVAC_PAGES=20000   # incremental_vacuum 每次回收页数（4096B×20000≈80MB/趟）
IVAC_ROUNDS=20     # 显式/意图模式的回收趟数上限；默认自动模式按实际 freelist 计算（20..100）
IVAC_ROUNDS_AUTO=1 # 未显式传 --ivac-rounds / 未消费 reclaim-intent 时，避免固定 20 趟残留 GB 级空闲页

# 纯 bash 输出用法段（2026-12-24 提速）：旧实现 `sed | sed` 每次 --help 起 2 个进程。
# 语义同旧 sed：从 `# 用法：` 行起至 `#   ./db-maintain.sh --ivac-rounds` 行（含）止，去掉行首 `# ` 或 `#`。
# 兜底字面量与上方文件头用法段逐字节一致：供 `bash -s`（stdin 执行时 $0/BASH_SOURCE 指向 bash 本体）
# 或源文件不可读时输出，绝不允许 --help 静默 exit 0 却零输出。
USAGE_FALLBACK='用法：
  ./db-maintain.sh               清理（默认保留最近 30 天会话）
  ./db-maintain.sh --days N      自定义保留天数
  ./db-maintain.sh --status      只读体检，不动数据
  ./db-maintain.sh --no-vacuum   只 DELETE 不做 VACUUM（短锁，适合 Kilo 仍在运行）
  ./db-maintain.sh --force       检测到其它 kilo 写者时仍执行 VACUUM（默认拒绝）
  ./db-maintain.sh --batch N     调整 event 每批删除行数（默认 20000）
  ./db-maintain.sh --batch-msg N 调整 message 每批删除行数（默认 2000，级联 part 更重）
  ./db-maintain.sh --batch-part N 调整所有孤儿子表每批删除行数（默认 2000，part 表达式索引最重）
  ./db-maintain.sh --ivac N      调整 incremental_vacuum 每次回收页数（默认 20000=80MB）
  ./db-maintain.sh --ivac-rounds N 调整回收趟数上限（缺省按 freelist 自动计算并夹到 20..100）'
usage() {
  local src="${BASH_SOURCE[0]//\\//}" on=0 printed=0 line
  case "${src##*/}" in bash|bash.exe|sh) src="" ;; esac
  if [ -n "$src" ] && [ -f "$src" ] && [ -r "$src" ]; then
    while IFS= read -r line; do
      if [ "$on" = "0" ]; then
        case "$line" in '# 用法：'*) on=1 ;; *) continue ;; esac
      fi
      case "$line" in
        '# '*) printf '%s\n' "${line#"# "}" ;;
        '#'*)  printf '%s\n' "${line#"#"}" ;;
        *)     printf '%s\n' "$line" ;;
      esac
      printed=1
      case "$line" in '#   ./db-maintain.sh --ivac-rounds'*) break ;; esac
    done < "$src"
  fi
  [ "$printed" = "1" ] || printf '%s\n' "$USAGE_FALLBACK"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --days)      [ $# -ge 2 ] || { echo "FAIL: --days 需要参数（如 --days 14）" >&2; exit 2; }; shift; DAYS="$1" ;;
    --status) MODE=status ;;
    --no-vacuum) DO_VACUUM=0 ;;
    --force) FORCE=1 ;;
    --batch)     [ $# -ge 2 ] || { echo "FAIL: --batch 需要参数（如 --batch 20000）" >&2; exit 2; }; shift; BATCH_EVENT="$1" ;;
    --batch-msg) [ $# -ge 2 ] || { echo "FAIL: --batch-msg 需要参数（如 --batch-msg 1000）" >&2; exit 2; }; shift; BATCH_MSG="$1" ;;
    --batch-part) [ $# -ge 2 ] || { echo "FAIL: --batch-part 需要参数（如 --batch-part 1000）" >&2; exit 2; }; shift; BATCH_PART="$1" ;;
    --ivac)      [ $# -ge 2 ] || { echo "FAIL: --ivac 需要参数（如 --ivac 10000）" >&2; exit 2; }; shift; IVAC_PAGES="$1" ;;
    --ivac-rounds) [ $# -ge 2 ] || { echo "FAIL: --ivac-rounds 需要参数（如 --ivac-rounds 20）" >&2; exit 2; }; shift; IVAC_ROUNDS="$1"; IVAC_ROUNDS_AUTO=0 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
  shift
done

# 参数校验：--days 0 会把 cutoff=now 导致删光含当日的全部 message；
# --batch 0 会让 DELETE ... LIMIT 0 删零行却进入死循环（before>0, after==before）。
# 纯 bash 校验（旧写法每参数起一个 grep 进程；6 个参数 × ~50ms）：
validate_int() { case "$1" in ''|*[!0-9]*) return 1 ;; esac; [ "$1" -ge "$2" ]; }
validate_int "$DAYS" 1       || { echo "FAIL: --days 必须是 ≥1 的整数（0 会删光所有消息）" >&2; exit 2; }
validate_int "$BATCH_EVENT" 1 || { echo "FAIL: --batch 必须是 ≥1 的整数" >&2; exit 2; }
validate_int "$BATCH_MSG" 1   || { echo "FAIL: --batch-msg 必须是 ≥1 的整数" >&2; exit 2; }
validate_int "$BATCH_PART" 1 || { echo "FAIL: --batch-part 必须是 ≥1 的整数" >&2; exit 2; }
validate_int "$IVAC_PAGES" 1  || { echo "FAIL: --ivac 必须是 ≥1 的整数" >&2; exit 2; }
validate_int "$IVAC_ROUNDS" 1 || { echo "FAIL: --ivac-rounds 必须是 ≥1 的整数" >&2; exit 2; }

# 前导零归一化（2026-12-11）：--ivac 09 这类"纯数字但带前导零"的参数在 bash 算术
# （$((...))）里会被当八进制，09 非法 → set -e 下整轮维护中止。校验已保证纯数字，
# 这里用 10# 强制十进制；也避免 SQL LIMIT/页数与打印值不一致。
DAYS=$((10#$DAYS))
BATCH_EVENT=$((10#$BATCH_EVENT))
BATCH_MSG=$((10#$BATCH_MSG))
BATCH_PART=$((10#$BATCH_PART))
IVAC_PAGES=$((10#$IVAC_PAGES))
IVAC_ROUNDS=$((10#$IVAC_ROUNDS))

# 超时包装（macOS 适配）：GNU timeout 与 Homebrew coreutils 的 gtimeout 都可能缺失（macOS 默认
# 两者皆无）；此前直接写 `timeout 600 ...`，缺命令时 rc=127、整轮维护在第一条 SQL 就失败。
# 兜底用 perl alarm（macOS 自带）：exec 替换为本进程后由 alarm 发 SIGALRM，语义等价。
TIMEOUT_BIN=""
if command -v timeout >/dev/null 2>&1; then TIMEOUT_BIN="timeout"
elif command -v gtimeout >/dev/null 2>&1; then TIMEOUT_BIN="gtimeout"
fi
run_timeout() {
  local secs="$1"; shift
  if [ -n "$TIMEOUT_BIN" ]; then command "$TIMEOUT_BIN" "$secs" "$@"
  elif command -v perl >/dev/null 2>&1; then perl -e 'alarm shift; exec @ARGV' "$secs" "$@"
  else "$@"; fi
}

# 文件字节数（macOS 适配）：GNU stat 用 -c %s，BSD/macOS stat 用 -f %z；二者不通用。
# 2026-12-24 提速：不存在的文件直接 0（旧写法缺失文件要起两次失败的 stat）；GNU/BSD 风格在父 shell
# 启动时预探测一次（size_bytes 调用点多为 $(size_bytes ...) 子 shell，内部赋值不会回传父 shell，
# 故必须在顶层预填 STAT_STYLE 缓存才会生效）。
STAT_STYLE=""
if stat -c %s /dev/null >/dev/null 2>&1; then STAT_STYLE=c
elif stat -f %z /dev/null >/dev/null 2>&1; then STAT_STYLE=f; fi
size_bytes() {
  local n
  [ -n "$1" ] && [ -e "$1" ] || { echo 0; return 0; }
  if [ -z "$STAT_STYLE" ]; then
    if n="$(stat -c %s "$1" 2>/dev/null)"; then STAT_STYLE=c; else STAT_STYLE=f; fi
  fi
  if [ "$STAT_STYLE" = "c" ]; then
    n="$(stat -c %s "$1" 2>/dev/null)" && { printf '%s' "$n"; return 0; }
  else
    n="$(stat -f %z "$1" 2>/dev/null)" && { printf '%s' "$n"; return 0; }
  fi
  echo 0
}

# 清理前的运行环境失败也要留下新鲜失败证据（缺 kilo 二进制 / 缺 DB / 无法读 sqlite_master）。
# 否则每日任务持续 exit 1，stats 却保留 lastResult=ok，心跳要等 7 天 stale 才发现。
write_early_failure() {
  if [ "$MODE" != "run" ]; then return 0; fi
  if [ "${KILO_MAINT_STATS:-0}" != "1" ] && [ "$IS_LIVE" != "1" ]; then return 0; fi
  mkdir -p "$MAINT_DIR" 2>/dev/null || return 0
  local prev_streak="" at bytes line
  # 纯 bash 取最后一次出现的 failStreak（2026-12-29 P1-2 降 fork；旧写法 sed|tail|tr 每次早失败起 3 个进程）
  if [ -r "$STATS_FILE" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      line="${line//$'\r'/}"
      case "$line" in failStreak=*) prev_streak="${line#failStreak=}" ;; esac
    done < "$STATS_FILE" 2>/dev/null || true
  fi
  case "$prev_streak" in ''|*[!0-9]*) prev_streak=0 ;; esac; while [ "${#prev_streak}" -gt 1 ] && [ "${prev_streak:0:1}" = "0" ]; do prev_streak="${prev_streak:1}"; done; [ "${#prev_streak}" -le 15 ] || prev_streak=0
  at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  bytes=$(size_bytes "$DB")
  {
    printf 'updatedAt=%s\ndbBytes=%s\nfreeBytes=0\nfreePct=0\nautoVacuum=\nwriters=0\n' "$at" "$bytes"
    printf 'lastResult=failed\nfailStreak=%s\nfailedAt=%s\n' "$(( 10#$prev_streak + 1 ))" "$at"
  } > "$STATS_FILE.tmp" 2>/dev/null && mv "$STATS_FILE.tmp" "$STATS_FILE" 2>/dev/null || { rm -f "$STATS_FILE.tmp" 2>/dev/null || true; }
}

write_early_failure_if_missing() {
  if [ ! -x "$EXT" ] || [ ! -f "$DB" ]; then write_early_failure; fi
}
write_early_failure_if_missing

[ -x "$EXT" ] || { echo "FAIL: kilo 可执行文件未找到（${EXT}）" >&2; exit 1; }
[ -f "$DB" ] || { echo "FAIL: $DB not found" >&2; exit 1; }

# 预检：能打开且结构完好才继续（否则每条语句都会各报一次同样的底层错误）
if ! run_timeout 600 "$EXT" db "SELECT COUNT(*) FROM sqlite_master" --format tsv --pure >/dev/null 2>&1; then
  echo "FAIL: 无法读取 ${DB}（文件损坏/非 sqlite/被占用）。" >&2
  run_timeout 600 "$EXT" db "SELECT COUNT(*) FROM sqlite_master" --format tsv --pure 2>&1 \
    | grep -iE 'sqlite|not a database|locked|unable|Error' | sed 's/\x1b\[[0-9;]*m//g' | head -2 >&2
  write_early_failure
  exit 1
fi

# 2026-12-24 提速：q/qs 的 CLI 输出改落临时文件再用 bash 内建 `$(<file)` 读回（与命令替换同样剥尾换行）。
# 旧写法 `out="$(run_timeout ...)"` 每次调用多 fork 一个子 shell（MSYS fork 实测 ~30-40ms × 30+ 次/轮）；
# 结果写全局 _QOUT（q 不再打印 stdout），调用方直接用 _QOUT，省掉调用点的 $(...) 子 shell。
# 临时文件用 mktemp 原子独占创建（不可预测名，防共享 /tmp 预创建抢占/符号链接竞态），每次运行仅起一次
# 进程（相对一轮 30+ 次 q 调用可忽略）；mktemp 缺失或 TMPDIR 不可写时回退 ""（走下方命令替换分支）。
# trap 先于 mktemp 安装：消除「mktemp 成功到 trap 安装之间」的残留窗口；INT/TERM/HUP 显式 trap
# （bash 对未 trap 的信号直接终止、不执行 EXIT trap）——维护计划任务停止/用户 Ctrl-C 中断也必须
# 清理含 SQL 输出的 qout/qerr 临时文件，信号 trap 内 exit 让 EXIT trap 复用同一段清理。
trap 'if [ -n "${_Q_TMP:-}" ]; then rm -f "$_Q_TMP" 2>/dev/null || true; fi; if [ -n "${_Q_ERR:-}" ]; then rm -f "$_Q_ERR" 2>/dev/null || true; fi' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
_Q_TMP="$(umask 077; mktemp "${TMPDIR:-/tmp}/kilo-db-maintain.qout.XXXXXX" 2>/dev/null || true)"
_Q_ERR="$(umask 077; mktemp "${TMPDIR:-/tmp}/kilo-db-maintain.qerr.XXXXXX" 2>/dev/null || true)"
if [ -z "$_Q_TMP" ] || [ -L "$_Q_TMP" ] || [ ! -f "$_Q_TMP" ]; then _Q_TMP=""; fi
if [ -z "$_Q_ERR" ] || [ -L "$_Q_ERR" ] || [ ! -f "$_Q_ERR" ]; then _Q_ERR=""; fi

# 单条语句：退出码即真相（失败时把 CLI 的真实错误写到 stderr，去掉 ANSI 与 Bun 栈帧噪声）
# 成功时 stdout 在全局 _QOUT（与 stderr 分离，防 stderr 尾行污染数值解析；stderr 不吞：
# 临时文件路径成功时透传 _qerr，回退路径 stderr 直通脚本 stderr）。
q() {
  local rc=0 out _qerr=""
  if [ -n "$_Q_TMP" ] && [ -n "$_Q_ERR" ] && : >"$_Q_TMP" 2>/dev/null && : >"$_Q_ERR" 2>/dev/null; then
    run_timeout 600 "$EXT" db "$1" --format tsv --pure >"$_Q_TMP" 2>"$_Q_ERR" || rc=$?
    _QOUT="$(<"$_Q_TMP")"; _qerr="$(<"$_Q_ERR")"
  else
    # 回退（无临时文件）：命令替换只收 stdout（与临时文件路径同口径，数字 stderr 尾行不污染
    # 数值解析——旧写法 2>&1 并回会让 _is_uint_last 把 stderr 尾行数字当真实剩余页数）；
    # stderr 不重定向即直通脚本 stderr：上游告警/错误文本不吞，失败诊断仍可见。
    out="$(run_timeout 600 "$EXT" db "$1" --format tsv --pure)" || rc=$?
    _QOUT="$out"
  fi
  if [ "$rc" -ne 0 ]; then
    echo "  FAIL: $1" >&2
    { printf '%s\n' "$_QOUT"; [ -z "$_qerr" ] || printf '%s\n' "$_qerr"; } \
      | sed 's/\x1b\[[0-9;]*m//g' \
      | grep -v '^[[:space:]]*at ' \
      | grep -v '^[[:space:]]*[0-9]*[[:space:]]*|' \
      | grep -v '^[[:space:]]*[|^]' \
      | grep -v '^[[:space:]]*$' \
      | head -3 >&2 || true
    return "$rc"
  fi
  # 成功但 CLI stderr 有内容（上游告警）：透传脚本 stderr，不静默吞（与回退分支直通口径一致）
  [ -z "$_qerr" ] || printf '%s\n' "$_qerr" >&2 || true
}

# 纯 bash 数值解析助手（2026-12-24 提速）：旧写法 `printf | tail -n1 | tr -d '\r' | awk '{print $1+0}'`
# 每处每次调用起 3 个进程；Windows/MSYS 实测单次进程创建 ~50-60ms，一轮维护的计数/PRAGMA 解析累计数秒。
# 等价语义（结果写全局 _INT，不建子 shell）：取输出最后一行 → 去掉所有 \r → 取首个空白分隔字段 →
# 以数字开头的取十进制前缀（等价 awk `$1+0`，去前导零），否则 0。
# 前导零先剥再查长度上限（"0000000000020000" 值为 20000；不剥会被 15 位上限误拒成 0，read_pragma
# 同口径）。非法或超 15 位一律置 _INT=0 且**恒返回 0**：调用方多为 set -e 下未守卫的独立语句，
# 函数返回非零会中止整个脚本（2026-12-29 曾因 return 1 连炸转换降级 / auto_vacuum 读取 / stats
# 三条路径）；需要区分「真实 0」与「不可解析」的调用方用 _is_uint_last / read_pragma。
# COUNT(*)/PRAGMA page_count/freelist_count/page_size/auto_vacuum 恒为非负整数。
_set_int() {
  local s="$1" d
  s="${s%$'\n'}"
  s="${s##*$'\n'}"
  s="${s//$'\r'/}"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%%[[:space:]]*}"
  case "$s" in
    [0-9]*) d="${s%%[!0-9]*}" ;;
    *) d="" ;;
  esac
  while [ "${#d}" -gt 1 ] && [ "${d:0:1}" = "0" ]; do d="${d:1}"; done
  if [ -n "$d" ] && [ "${#d}" -le 15 ]; then _INT=$((10#$d)); else _INT=0; fi
}

# 判定 TSV 输出「最后一行首字段」是否为非负整数（返回码 0/1，纯 bash 零进程）。
# 注（2026-12-30 实测）：原生 kilo db 的 incremental_vacuum 返回 N 行空值、bash 剥尾换行后为空，
# 实际走 freelist_count 回退；本函数仅兼容自定义包装器显式回标量数字的场景（_set_int 会抹平非数字）。
_is_uint_last() {
  local s="$1"
  s="${s%$'\n'}"
  s="${s##*$'\n'}"
  s="${s//$'\r'/}"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%%[[:space:]]*}"
  case "$s" in
    ''|*[!0-9]*) return 1 ;;
  esac
  while [ "${#s}" -gt 1 ] && [ "${s:0:1}" = "0" ]; do s="${s:1}"; done
  [ "${#s}" -le 15 ]
}

# 标量计数（--format tsv 的第一行是列名，取最后一行为值）
# q 失败必须向上传播：delete_batched 依赖它，绝不能把「查询失败」当成「0 行」。
# 结果写全局 _CNT（不再打印，调用方零子 shell 读取；旧写法 $(cnt ...) 每次多 fork 一个子 shell）。
cnt() {
  q "SELECT COUNT(*) c FROM $1" || return 1
  _set_int "$_QOUT"
  _CNT=$_INT
}
cnt_where() {
  q "SELECT COUNT(*) c FROM $1 WHERE $2" || return 1
  _set_int "$_QOUT"
  _CNT=$_INT
}

# sqlite3 直连（2026-10-08 专项）：kilo db CLI 每次调用是独立连接，且实测不持久化
# PRAGMA 写入——`kilo db "PRAGMA auto_vacuum=2"` 后再查仍为 0。而 auto_vacuum 转换
# 必须与 VACUUM 在**同一连接**才生效（auto_vacuum 仅在 VACUUM 重写文件时落地）。
# sqlite3.exe 直连单进程单连接，multi-statement 一次成型。缺失时功能降级（见使用点）。
# 探测顺序（2026-12-11）：KSQLITE3 显式注入 → PATH → 标准安装路径。标准路径与
# scripts/kilo-maintenance.ps1、scripts/vacuum-boot.ps1 的 Resolve-Sqlite3 同口径：
# ProgramFiles / ProgramFiles(x86) / LOCALAPPDATA 下的 SQLite 目录，以及 Git for
# Windows 的 usr/bin（Git Bash 的 PATH 自带 usr/bin，但计划任务/原生环境不保证）。
# ⚠ `${KSQLITE3+x}`：显式传空串 = 「强制无 sqlite3」测试注入（unset 才走探测）。
resolve_sqlite3() {
  local p pf pf86 lad
  if [ -n "${KSQLITE3+x}" ]; then printf '%s' "$KSQLITE3"; return 0; fi
  p="$(command -v sqlite3 2>/dev/null || true)"
  if [ -n "$p" ]; then printf '%s' "$p"; return 0; fi
  # MSYS/Cygwin 可能把 ProgramFiles 导出为 PROGRAMFILES；未设置时取空串（跳过该候选）。
  # 反斜杠统一转正斜杠：Cygwin 的 stat 对 C:\... 混合分隔符不可靠，C:/... 稳定。
  pf="${PROGRAMFILES:-${ProgramFiles:-}}"; pf="${pf//\\//}"
  pf86="$(printenv 'ProgramFiles(x86)' 2>/dev/null || true)"; pf86="${pf86//\\//}"
  lad="${LOCALAPPDATA:-}"; lad="${lad//\\//}"
  for p in \
    "${pf:+$pf/SQLite/sqlite3.exe}" \
    "${pf86:+$pf86/SQLite/sqlite3.exe}" \
    "${lad:+$lad/Programs/SQLite/sqlite3.exe}" \
    "${pf:+$pf/Git/usr/bin/sqlite3.exe}" \
    "${pf86:+$pf86/Git/usr/bin/sqlite3.exe}" \
    "${lad:+$lad/Programs/Git/usr/bin/sqlite3.exe}"; do
    [ -n "$p" ] && [ -f "$p" ] && [ -x "$p" ] && { printf '%s' "$p"; return 0; }
  done
  return 0
}
SQLITE3_BIN="$(resolve_sqlite3)"

# Node 解析（2026-12-11 三审）：storage-maintain 需要 node ≥18（node: 内建 ESM）。
# 计划任务/原生环境 PATH 首位可能是 v14（本机历史实测），而 kilo-maintenance.ps1
# 只给「它自己调用 storage」解析 Node，db-maintain 内部这次调用会绕过——此前 v14 直接
# 失败。这里与 ps1 同口径：KILO_NODE 注入 → PATH → hermes node22 兜底。
NODE_BIN="${KILO_NODE:-}"
node_ok() { [ -n "${1:-}" ] && "$1" -e 'process.exit(+process.versions.node.split(".")[0]>=18?0:1)' >/dev/null 2>&1; }
if ! node_ok "$NODE_BIN"; then NODE_BIN=""; fi
if [ -z "$NODE_BIN" ]; then
  p="$(command -v node 2>/dev/null || true)"
  if node_ok "$p"; then NODE_BIN="$p"; fi
fi
if [ -z "$NODE_BIN" ]; then
  for cand in "${LOCALAPPDATA:+$LOCALAPPDATA/hermes/node/node.exe}" "${HOME:-}/AppData/Local/hermes/node/node.exe"; do
    if node_ok "$cand"; then NODE_BIN="$cand"; break; fi
  done
fi
[ -z "$SQLITE3_BIN" ] || [ -x "$SQLITE3_BIN" ] || SQLITE3_BIN=""
qs() {
  if [ -z "$SQLITE3_BIN" ]; then
    echo "  FAIL: sqlite3 不可用: $1" >&2
    return 3
  fi
  local rc=0 out
  if [ -n "$_Q_TMP" ] && : >"$_Q_TMP" 2>/dev/null; then
    run_timeout 600 "$SQLITE3_BIN" "$DB" "$1" >"$_Q_TMP" 2>&1 || rc=$?
    out="$(<"$_Q_TMP")"
  else
    out="$(run_timeout 600 "$SQLITE3_BIN" "$DB" "$1" 2>&1)" || rc=$?
  fi
  if [ "$rc" -ne 0 ]; then
    echo "  FAIL(sqlite3): $1" >&2
    printf '%s\n' "$out" | head -3 >&2
    return "$rc"
  fi
  printf '%s\n' "$out"
}

# 纯 bash GB 格式化（2026-12-24 提速；旧写法每次起一个 awk 进程 ~50ms，一轮 5 次 ≈0.25s）：
# 按字节四舍五入到 0.01 GB，精确半分位取偶（round-half-even，与 awk printf "%.2f" 实测一致：
# 0.125→0.12 / 0.375→0.38 / 0.625→0.62），非数字输入按 0。
# 结果写全局 _GB（不打印）：调用方零子 shell 读取（旧写法 $(gb ...) 每次多 fork 一个子 shell）。
gb() {
  local b="${1:-0}" cents r
  case "$b" in ''|*[!0-9]*) b=0 ;; esac
  cents=$(( (b * 100) / 1073741824 ))
  r=$(( (b * 100) % 1073741824 ))
  if [ "$r" -gt 536870912 ] || { [ "$r" -eq 536870912 ] && [ $(( cents % 2 )) -ne 0 ]; }; then
    cents=$(( cents + 1 ))
  fi
  _GB="$(( cents / 100 )).$(printf '%02d' $(( cents % 100 )))"
}

# memory 目录文件计数（2026-12-24 提速）：旧写法 find|wc|tr 每次 3 个进程。
# 支持 globstar 的 bash（4.0+：Git Bash 5.x / Linux）直接用 `**/*` 计数；bash 3.2（macOS 自带）
# 无 globstar → 回退 find。两者都不递归跟随符号链接目录（同 find -P）。
_mem_files_count() {
  local n=0 f
  if shopt -s globstar 2>/dev/null; then
    shopt -s dotglob nullglob
    for f in "$HOME/.local/share/kilo/memory"/**/*; do
      if [ -f "$f" ] && [ ! -L "$f" ]; then n=$(( n + 1 )); fi
    done
    shopt -u globstar dotglob nullglob
    printf '%s' "$n"
  else
    find "$HOME/.local/share/kilo/memory" -type f 2>/dev/null | wc -l | tr -d ' '
  fi
}

# 写者检测：VACUUM 在 Kilo 存活时执行会长时间占锁、打断并发会话
# KILO_WRITERS 显式注入：仅供离线回归桩使用（测试机可能没有 kilo 进程，无法稳定触发门禁）
# 2026-12-24 提速：pgrep 输出行数用 bash 计数（省 wc|tr）；tasklist 加 /FI 只查 kilo.exe 并用
# bash 计数（旧版全量 tasklist + grep -ic 实测 ~410ms/次，/FI 过滤 ~170ms；MSYS/Cygwin 下 /FI
# 会被路径转换，必须写 //FI）。过滤后的行只可能是 kilo.exe 行，与旧 grep -ic 'kilo\.exe' 等价。
# 注意：调用方均以 $(writers) 子 shell 调用，函数内缓存变量不会回传父 shell（死缓存已移除）；
# 复用由调用处在同一检查点取一次赋给变量实现，VACUUM 前后各查一次仍是刻意设计（清理期间可能启动 Kilo）。
writers() {
  if [ -n "${KILO_WRITERS:-}" ]; then echo "$KILO_WRITERS"; return; fi
  if command -v pgrep >/dev/null 2>&1; then
    local out n=0 _l
    out=$(pgrep -x kilo 2>/dev/null || true)
    if [ -n "$out" ]; then
      while IFS= read -r _l; do n=$(( n + 1 )); done <<< "$out"
    fi
    if [ "$n" -gt 0 ]; then echo "$n"; return; fi
  fi
  if command -v tasklist >/dev/null 2>&1; then
    local _l _c=0 tl
    local -a _tl_args
    case "${OSTYPE:-}" in
      msys*|cygwin*) _tl_args=(//FI "IMAGENAME eq kilo.exe" //NH) ;;
      *)             _tl_args=(/FI "IMAGENAME eq kilo.exe" /NH) ;;
    esac
    tl=$(tasklist "${_tl_args[@]}" 2>/dev/null || true)
    if [ -n "$tl" ]; then
      while IFS= read -r _l; do
        case "$_l" in *[kK][iI][lL][oO].[eE][xX][eE]*) _c=$(( _c + 1 )) ;; esac
      done <<< "$tl"
    fi
    echo "$_c"
  else
    echo 0
  fi
}

echo "== kilo.db 体检 =="
_b=$(size_bytes "$DB"); _w=$(size_bytes "$DB-wal")
gb "$_b"; _gb_db=$_GB; gb "$_w"; _gb_wal=$_GB
echo "  文件: $DB  ($_gb_db GB, WAL $_gb_wal GB)"
cnt event || _CNT=""; echo "  event:      $_CNT rows"
cnt part || _CNT=""; echo "  part:       $_CNT rows"
cnt message || _CNT=""; echo "  message:    $_CNT rows"
cnt session || _CNT=""; echo "  session:    $_CNT rows"
cnt credential || _CNT=""; echo "  credential: $_CNT rows (protected)"
echo "  kilo 写者:  $(writers) 个进程"

# 可回收空间：--no-vacuum 只 DELETE 不缩文件，删除后的空闲页留在库里（freelist）。
# 不显示这一行，用户会以为「瘦身没生效」（文件还是 4.76GB）而漏掉 VACUUM 的触发时机（正常重跑即按阈值自动执行）。
# page_count*free 只读计算，无锁；VACUUM 才是需要独占锁的那一步（按阈值自动，见下方门控）。
# 注意 `|| true`：q() 失败 rc 非零，本脚本 set -euo pipefail —— 纯赋值语句的退出码就是
# 命令替换（管道）的退出码，q 挂会让整个 --status 半途死掉、run 模式在清理前 abort
# （体检是增强信息，不能反过来变成新的单点故障）。失败时 $(...) 产出**空串**而非 0：
# 空串进 `[ -gt 0 ]` 会打 integer expression expected 噪声，故 awk 前先兜底空输入，
# 保证 PAGE_COUNT 恒为数字（失败=0 → 整块静默跳过）。
# 读 PRAGMA 标量（纯 bash 零进程，2026-12-24）：取最后一行首字段，必须纯数字（否则返回 1、无输出）；
# 前导零先剥再查长度上限（与 _set_int 同口径，16 字符前导零值不再被误拒成 0）；
# q 失败同样返回 1、无输出——等价旧管道 `q | tail -n1 | tr -d '\r' | awk '$1 ~ /^[0-9]+$/ {print $1+0; found=1} END{if(!found)exit 1}'`。
# 结果写全局 _PRAGMA（不打印；调用方零子 shell 读取，旧写法 $(read_pragma ...) 每次多 fork 一个子 shell）。
read_pragma() {
  local s f
  _PRAGMA=""
  q "$1" || return 1
  s="$_QOUT"
  s="${s%$'\n'}"
  s="${s##*$'\n'}"
  s="${s//$'\r'/}"
  f="${s#"${s%%[![:space:]]*}"}"
  f="${f%%[[:space:]]*}"
  case "$f" in ''|*[!0-9]*) return 1 ;; esac
  while [ "${#f}" -gt 1 ] && [ "${f:0:1}" = "0" ]; do f="${f:1}"; done
  [ "${#f}" -le 15 ] || return 1
  _PRAGMA="$((10#$f))"
}
read_pragma 'PRAGMA page_count' || _PRAGMA=0; PAGE_COUNT=$_PRAGMA
read_pragma 'PRAGMA freelist_count' || _PRAGMA=0; FREE_COUNT=$_PRAGMA
read_pragma 'PRAGMA page_size' || _PRAGMA=0; PAGE_SIZE=$_PRAGMA
# auto_vacuum 模式（2026-10-08 引导死锁自诊断）：0=none（空闲页进 freelist 后永不自动归还，
# 库只增不缩）/ 2=incremental（空闲页可被 incremental_vacuum 短锁增量回收，Kilo 在跑也安全）。
# 体检即读出，供下方 --status 与 run 模式 SKIP_VACUUM 段判断是否处于「引导死锁」态。
read_pragma 'PRAGMA auto_vacuum' || _PRAGMA=0; AV_MODE=$_PRAGMA
if [ "$PAGE_COUNT" -gt 0 ] && [ "$PAGE_SIZE" -gt 0 ]; then
  gb $(( FREE_COUNT * PAGE_SIZE )); FREE_GB=$_GB
  gb $(( (PAGE_COUNT - FREE_COUNT) * PAGE_SIZE )); USED_GB=$_GB
  FREE_PCT=$(( PAGE_COUNT > 0 ? 100 * FREE_COUNT / PAGE_COUNT : 0 ))
  echo "  可回收:     ${FREE_GB} GB 空闲页 / ${USED_GB} GB 有效页（空闲占比 ${FREE_PCT}%）"
fi
echo "  auto_vacuum: ${AV_MODE:-?}  $([ "${AV_MODE:-0}" = "2" ] && echo '(incremental：空闲页可短锁增量回收)' || echo '(none：空闲页永不自动归还，需一次性 VACUUM 引导为 2)')"

# ── 引导死锁 flag / 维护 stats（2026-11-04 全自动化闭环）──────────────────────
# 写 flag：只在不存在时创建（unresolvedSince 固定为首次未解决时间，绝不刷新——
# 心跳按它判「自愈多日未成功」；每日重写 mtime 会让超时判定永不触发）；已存在时仅追加
# lastAttempt 供人工诊断。全部失败静默（|| true / return 0）：辅助文件写失败绝不影响清理主流程。
write_bootstrap_flag() {
  mkdir -p "$MAINT_DIR" 2>/dev/null || return 0
  if [ -f "$FLAG_FILE" ]; then
    printf 'lastAttempt=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$FLAG_FILE" 2>/dev/null || true
  else
    { printf 'unresolvedSince=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
      printf 'reason=auto_vacuum=%s 空闲占比%s%%(%s GB)，有 kilo 写者，需离线 VACUUM 引导\n' \
        "${AV_MODE:-0}" "${FREE_PCT:-?}" "${FREE_GB:-?}"; } > "$FLAG_FILE.tmp" 2>/dev/null \
      && mv "$FLAG_FILE.tmp" "$FLAG_FILE" 2>/dev/null || true
  fi
  return 0
}
clear_bootstrap_flag() { rm -f "$FLAG_FILE" 2>/dev/null || true; }

# 写 stats：key=value 文本（避免 bash 拼 JSON 的转义脆性），原子写（tmp+mv）。
# prevBytes/prevUpdatedAt/prevFreeBytes 内嵌上一轮快照，心跳据此算「日增长速率」与
# 「空闲页连续多轮未收敛」（2026-11-05 查漏：prevFreeBytes 此前从未写入，且旧 stats
# 文件里也没有它，空闲页收敛判定在生产是死代码）——
# 裸文件尺寸告警（旧版心跳 12GB 阈值）在维护健康时也误报，已由速率/收敛指标取代。
# 2026-12-10：
#   - lastResult/failStreak/failedAt 持久化本轮成败（旧版失败仍刷新 updatedAt，POSIX
#     心跳只看新鲜度 → 失败任务被当健康）；
#   - 每轮追加 db-stats-history.jsonl（有界 200 行），供心跳找「≥24h 前」基线——一天
#     多次维护时 stats.prev 只隔几小时，days<1 会让日增长/空闲页收敛告警永不触发。
# 只在真实库（IS_LIVE=1）写；离线演练（KILO_DB 指副本）不污染真实 stats。
# KILO_MAINT_STATS=1 显式开启（离线回归注入用）。
write_stats() {
  mkdir -p "$MAINT_DIR" 2>/dev/null || return 0
  local prev_bytes="" prev_at="" prev_free="" prev_streak="" line
  # 纯 bash 读上一轮快照（2026-12-24 提速；旧写法 4 条 sed|tail|tr 管道 = 12 个进程/轮）：同 key 取最后一次出现。
  if [ -r "$STATS_FILE" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      line="${line//$'\r'/}"
      case "$line" in
        dbBytes=*)    prev_bytes="${line#dbBytes=}" ;;
        updatedAt=*)  prev_at="${line#updatedAt=}" ;;
        freeBytes=*)  prev_free="${line#freeBytes=}" ;;
        failStreak=*) prev_streak="${line#failStreak=}" ;;
      esac
    done < "$STATS_FILE"
  fi
  case "$prev_bytes" in ''|*[!0-9]*) prev_bytes=""; prev_at="" ;; esac
  case "$prev_free"   in ''|*[!0-9]*) prev_free="" ;; esac
  case "$prev_streak" in ''|*[!0-9]*) prev_streak=0 ;; esac; while [ "${#prev_streak}" -gt 1 ] && [ "${prev_streak:0:1}" = "0" ]; do prev_streak="${prev_streak:1}"; done; [ "${#prev_streak}" -le 15 ] || prev_streak=0
  local bytes pc fc ps av w at free last_result fail_streak failed_at stats_ok=0 stats_read_failed=0
  bytes=$(size_bytes "$DB")
  if read_pragma 'PRAGMA page_count'; then pc=$_PRAGMA; else pc=0; stats_read_failed=1; fi
  if read_pragma 'PRAGMA freelist_count'; then fc=$_PRAGMA; else fc=0; stats_read_failed=1; fi
  if read_pragma 'PRAGMA page_size'; then ps=$_PRAGMA; else ps=0; stats_read_failed=1; fi
  if read_pragma 'PRAGMA auto_vacuum'; then av=$_PRAGMA; else av=""; stats_read_failed=1; fi
  w=$(writers)
  at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  free=$(( fc * ps ))
  if [ "$stats_read_failed" != "0" ]; then FAILED=1; fi
  if [ "${FAILED:-0}" = "0" ]; then
    last_result=ok; fail_streak=0; failed_at=""
  else
    last_result=failed; fail_streak=$(( 10#$prev_streak + 1 )); failed_at="$at"
  fi
  { [ -n "$prev_bytes" ] && printf 'prevBytes=%s\nprevUpdatedAt=%s\n' "$prev_bytes" "$prev_at"
    [ -n "$prev_free" ] && printf 'prevFreeBytes=%s\n' "$prev_free"
    printf 'updatedAt=%s\ndbBytes=%s\n' "$at" "$bytes"
    printf 'freeBytes=%s\nfreePct=%s\nautoVacuum=%s\nwriters=%s\n' \
      "$free" \
      "$(( pc > 0 ? 100 * fc / pc : 0 ))" \
      "$av" "$w"
    printf 'lastResult=%s\nfailStreak=%s\nfailedAt=%s\n' "$last_result" "$fail_streak" "$failed_at"
  } > "$STATS_FILE.tmp" 2>/dev/null && mv "$STATS_FILE.tmp" "$STATS_FILE" 2>/dev/null && stats_ok=1 \
    || { rm -f "$STATS_FILE.tmp" 2>/dev/null || true; echo "  ⚠ db-stats.txt 写失败（不影响清理结果）" >&2; }
  if [ "$stats_ok" = "1" ]; then
    # PRAGMA 读取失败时 free=0 是占位值，不能作为「≥24h 前基线」喂给心跳（会让空闲页
    # 收敛判定永久跳过）；写 null 让消费侧 typeof number 检查自然跳过该基线。
    local hist_free="null"
    if [ "$stats_read_failed" = "0" ]; then hist_free="$free"; fi
    printf '{"at":"%s","dbBytes":%s,"freeBytes":%s}\n' "$at" "$bytes" "$hist_free" >> "$STATS_HISTORY_FILE" 2>/dev/null || true
    # 有界保留（纯 bash，2026-12-24 提速；旧写法 wc|tr + tail = 3 个进程/轮）：读入后仅保留末 STATS_HISTORY_MAX 行
    local -a hist
    hist=()
    local hi=0
    if [ -f "$STATS_HISTORY_FILE" ]; then
      while IFS= read -r line || [ -n "$line" ]; do hist[$hi]="$line"; hi=$(( hi + 1 )); done < "$STATS_HISTORY_FILE"
    fi
    if [ "$hi" -gt "$STATS_HISTORY_MAX" ]; then
      local hs=$(( hi - STATS_HISTORY_MAX ))
      if { for (( ; hs < hi; hs++ )); do printf '%s\n' "${hist[$hs]}"; done; } > "$STATS_HISTORY_FILE.tmp" 2>/dev/null; then
        mv "$STATS_HISTORY_FILE.tmp" "$STATS_HISTORY_FILE" 2>/dev/null || rm -f "$STATS_HISTORY_FILE.tmp" 2>/dev/null || true
      else
        rm -f "$STATS_HISTORY_FILE.tmp" 2>/dev/null || true
      fi
    fi
  fi
  return 0
}

# 消费 reclaim-intent：心跳证据链判定「日增超回收上限」时下发；本轮临时提升 IVAC_ROUNDS
# 让增量回收追上写入速度。失败/过期一律忽略并消费掉（不留原地重复消费，不污染主流程）。
# 与 write_stats 同门（IS_LIVE=1 才真消费；KILO_MAINT_STATS=1 离线回归注入）。
consume_reclaim_intent() {
  [ -f "$INTENT_FILE" ] || return 0
  local rounds="" issued="" fresh=0 iss now iline got_issued=0 got_rounds=0
  # 纯 bash 读取 intent 字段（2026-12-29 P1-2 降 fork；旧写法 2 条 sed|head 管道每次消费起 4 个进程）：
  # 同旧 sed `head -1` 语义取首个命中行；即使该值匹配为空串也视为已命中（不回退去读后续行的伪造字段）。
  while IFS= read -r iline || [ -n "$iline" ]; do
    iline="${iline//$'\r'/}"
    if [ "$got_issued" = "0" ] && [[ "$iline" =~ \"issuedAt\"[[:space:]]*:[[:space:]]*\"([^\"]*)\" ]]; then
      issued="${BASH_REMATCH[1]}"; got_issued=1
    fi
    if [ "$got_rounds" = "0" ] && [[ "$iline" =~ \"rounds\"[[:space:]]*:[[:space:]]*([0-9][0-9]*) ]]; then
      rounds="${BASH_REMATCH[1]}"; got_rounds=1
    fi
    if [ "$got_issued" = "1" ] && [ "$got_rounds" = "1" ]; then break; fi
  done < "$INTENT_FILE" 2>/dev/null || true
  if [ -n "$issued" ]; then
    # 无法解析时保留意图到下一轮，不能在「node 不存在」的机器上把新鲜意图误记为已消费。
    if ! node_ok "$NODE_BIN"; then
      echo "  intent: node ≥18 不可用，无法校验 issuedAt，保留 reclaim-intent 到下一轮"
      return 0
    fi
    # 环境变量传值：不能把 forgeable issuedAt 放进 node argv（--require 会被当选项执行）。
    iss=$(ISSUED_AT="$issued" "$NODE_BIN" -e 'console.log(Math.floor((Date.parse(process.env.ISSUED_AT)||0)/1000))' 2>/dev/null || echo 0)
    now=$(date +%s)
    if [ "${iss:-0}" -gt 0 ] && [ $(( now - iss )) -lt 86400 ]; then fresh=1; fi
  fi
  if [ "$fresh" = "1" ] && [ -n "$rounds" ]; then
    rounds=$((10#$rounds))
    if [ "$rounds" -lt 20 ]; then rounds=20; fi
    if [ "$rounds" -gt 40 ]; then rounds=40; fi
    if [ "$IVAC_ROUNDS_AUTO" = "1" ]; then
      # 自动模式：intent 只抬高下限（ROUND_LIMIT 后续再与按 freelist 算出的需求取 max），
      # 不得把更大的自动需求反向压低。
      if [ "$rounds" -gt "$IVAC_ROUNDS" ]; then IVAC_ROUNDS="$rounds"; fi
      echo "  intent: 消费 reclaim-intent（rounds=${IVAC_ROUNDS}，issuedAt=${issued}）"
    else
      # 显式 --ivac-rounds 严格优先：intent 仍单次消费（不留原地），但绝不覆盖显式值。
      echo "  intent: 消费 reclaim-intent（rounds=${rounds}，保留显式 --ivac-rounds=${IVAC_ROUNDS}）"
    fi
  else
    echo "  intent: reclaim-intent 过期/非法已忽略（issuedAt=${issued:-?}）"
  fi
  # 单次消费：同卷 rename；失败退化为删除，绝不留在原地
  mv -f "$INTENT_FILE" "${INTENT_FILE}.consumed-$(date +%Y%m%d%H%M%S)" 2>/dev/null \
    || rm -f "$INTENT_FILE" 2>/dev/null || true
  return 0
}

# VACUUM 门槛（2026-10-07）：维护自动化此前只跑 --no-vacuum，是「文件永不缩」的根因——
# 实测 7.34GB 文件里 5.4GB（74%）是历史 DELETE 留下的 freelist 空洞：扫描变慢且占盘。
# 空闲占比达阈值（默认 25%）且无 Kilo 写者时才值得付一次独占锁（实测 7.34GB→1.49GB
# 约 150s；期间并发 Kilo 写库会失败）；占比低时 VACUUM 收益小于风险，跳过。
# VACUUM_MIN_PCT=0 表示永不自动 VACUUM。
VACUUM_MIN_PCT="${VACUUM_MIN_PCT:-25}"

if [ "$MODE" = "status" ]; then
  # --status 是人工体检入口，必须覆盖 quick_check 不验证的索引内容/UNIQUE 一致性；
  # 大库虽比 quick_check 慢，但不能把损坏索引报成 ok。运行期仍按「每日 quick、周日 full」。
  q 'PRAGMA integrity_check' && QC_OUT="$_QOUT" || QC_OUT=''
  QC_OUT="${QC_OUT%$'\n'}"; QC_OUT="${QC_OUT##*$'\n'}"; QC_OUT="${QC_OUT//$'\r'/}"
  if [ "$QC_OUT" = "ok" ]; then
    echo "  integrity:  ok (full)"
  else
    echo "  integrity:  ${QC_OUT:-FAILED}"
  fi
  # 引导死锁自诊断（2026-10-08，附加告警，不替换下方维护建议）：auto_vacuum≠2 + 空闲占比达阈值
  # = 空闲页永远收不回。机理：增量回收(incremental_vacuum)需 auto_vacuum=2；0→2 转换只能靠
  # 一次独占 VACUUM；而 VACUUM 被「有 kilo 写者就跳过」门禁挡住，Kilo 常驻 → 引导永不发生
  # → 库单调膨胀、越用越慢。唯一出路是一次性离线 VACUUM（关闭全部 Kilo 后跑本脚本，无写者
  # 时自动回收 + 转 auto_vacuum=2，此后增量回收自动维持，无需再离线）。
  if [ "${AV_MODE:-0}" != "2" ] && [ "${FREE_PCT:-0}" -ge "$VACUUM_MIN_PCT" ]; then
    echo "  ⚠ 引导死锁:  auto_vacuum=${AV_MODE:-0}(none) 且空闲占比 ${FREE_PCT}%（${FREE_GB:-0} GB 空洞）——空闲页永不自动归还，库越用越大越慢。"
    if [ -z "$SQLITE3_BIN" ]; then
      echo "               阻断：未找到 sqlite3（PATH 与标准安装路径均未命中）；安装后才能离线 VACUUM 转换 auto_vacuum=2（不是重启可解决）。"
    else
      echo "               自动修复：维护 RunOnce 会写 flag 并安装登录自愈，下次登录无写者时离线 VACUUM 引导（无需人工）；急用可关闭全部 Kilo 后手动跑。"
    fi
  fi
  # 只读显示自愈排队状态（--status 不写任何文件）
  if [ -f "$FLAG_FILE" ]; then
    echo "  自愈 flag:   vacuum-needed.flag 存在（$(sed -n 's/^unresolvedSince=//p' "$FLAG_FILE" | tail -1) 起）——登录自愈将自动离线引导"
  fi
  if [ "$DO_VACUUM" = "1" ] && [ "$IS_LIVE" = "1" ]; then
    w_st=$(writers)
    if [ "$w_st" -gt 0 ] && [ "${AV_MODE:-0}" = "2" ]; then
      echo "  维护建议:   Kilo 有写者 → 全量 VACUUM 跳过；auto_vacuum=2 已启用，每日维护会在线增量回收（无需关闭 Kilo）"
    elif [ "$w_st" -gt 0 ]; then
      echo "  维护建议:   Kilo 有写者 → VACUUM 自动跳过；auto_vacuum≠2，引导死锁将由登录自愈自动处理（无需人工）"
    elif [ "${FREE_PCT:-0}" -ge "$VACUUM_MIN_PCT" ]; then
      echo "  维护建议:   空闲占比 ${FREE_PCT}% ≥ ${VACUUM_MIN_PCT}% 且无写者 → 现在跑 ./db-maintain.sh 可回收 ${FREE_GB} GB"
    else
      echo "  维护建议:   空闲占比 ${FREE_PCT}% < ${VACUUM_MIN_PCT}%，无需 VACUUM"
    fi
  fi
  exit 0
fi

# VACUUM 前门禁（2026-10-07 修正）：有 kilo 写者时不 *中止* 整个脚本，而是**降级跳过**
# VACUUM 继续做完 DELETE 清理 + WAL checkpoint。旧行为 exit 1 的后果是：只要 kilo.exe 常驻
# （后台进程 runner 会一直活着=writers 恒 >0），DELETE 清理与 WAL 回收**从未执行过**
# （实测 state.json lastDb 停在 2026-09-27，DB 从那时起只增不减）。
# 独占锁只有 VACUUM 需要；分批 DELETE 用短事务，Kilo 活着是安全的。
# --force：显式要求即使有写者也要 VACUUM。
SKIP_VACUUM=0
W_BEFORE=""
if [ "$DO_VACUUM" = "1" ] && [ "$FORCE" != "1" ] && [ "$IS_LIVE" = "1" ]; then
  W_BEFORE=$(writers)
fi
if [ "$DO_VACUUM" = "1" ] && [ "$FORCE" != "1" ] && [ "$IS_LIVE" = "1" ] && [ "${W_BEFORE:-0}" -gt 0 ] 2>/dev/null; then
  echo "  跳过 VACUUM：检测到 ${W_BEFORE} 个 kilo 进程在跑（独占锁会让在跑的会话写库失败）——"
  echo "  本轮只做 DELETE 清理 + WAL checkpoint；空闲页留在库里，等无写者时再回收。" >&2
  # 引导死锁告警（2026-10-08）：auto_vacuum≠2 时 incremental_vacuum 是 no-op，本轮 DELETE 释放的
  # 空闲页没有任何自动回收者 → 库单调膨胀。必须一次性离线 VACUUM 引导 auto_vacuum=2；已是 2
  # 则下方 incremental_vacuum 短锁增量回收，Kilo 开着也安全，无需离线。
  if [ "${AV_MODE:-0}" != "2" ]; then
    echo "  ⚠ 引导死锁：auto_vacuum=${AV_MODE:-0}(none) → 增量回收不生效，这些空闲页永远不会被自动归还，库会越用越大越慢。" >&2
    if [ -z "$SQLITE3_BIN" ]; then
      echo "     已写 vacuum-needed.flag，但 sqlite3 缺失（PATH/标准安装路径均未命中）会阻断转换；请先安装 sqlite3 或加入 PATH，再触发登录自愈。" >&2
    else
      echo "     已写 vacuum-needed.flag：kilo-maintenance.ps1 将自动安装登录自愈（下次登录无写者时离线 VACUUM 转 auto_vacuum=2），无需人工。" >&2
    fi
    write_bootstrap_flag
  else
    echo "  auto_vacuum=2：空闲页将由下方 incremental_vacuum 短锁循环回收，Kilo 开着也安全，无需离线。" >&2
  fi
  SKIP_VACUUM=1
fi

# 注意：run 模式的 flag 清理已移到 VACUUM/转换之后（见「引导死锁闭环」段）。旧版在这里
# 按**清理前**读到的 AV_MODE 清 flag：离线副本（KILO_DB 覆盖）也会删掉 live flag；而
# live 库从 0 成功转换到 2 的路径反而不会清（此处 AV_MODE 仍是 0），留下 stale flag。

# 不依赖 node 计算 cutoff（旧写法在 node 缺失时会被 set -e 直接中止，后续 storage 分支
# 永远到不了）：Git Bash/POSIX 的 date +%s 足够，且前导零已在上面归一化为十进制。
CUTOFF=$(( ($(date +%s) - DAYS * 86400) * 1000 ))
FAILED=0
INTEGRITY_FAILED=0   # 区分“清理语句失败”与“库完整性异常”，避免末尾误报“数据未损坏”

# 单批耗时观测：Kilo 侧 busy_timeout 只有 5s，任一批次超过该值就会打断并发会话。
# 注意：`kilo db` 每次调用约 2s 是 CLI 冷启动开销（Bun + 迁移检查），不是持锁时间，
# 因此这里只统计「本批剩余待删行数」的收敛情况，阈值放宽以吸收启动开销。
# 超阈值只告警不中断（已提交的批次是有效进展，可重跑收敛）。
now_ms() {
  local ns
  # bash 5+ 自带 EPOCHREALTIME（秒.微秒）：零进程（2026-12-24）；bash 3.2（macOS 自带）回退 date。
  if [ -n "${EPOCHREALTIME:-}" ]; then
    case "$EPOCHREALTIME" in
      *.[0-9][0-9][0-9][0-9][0-9][0-9])
        ns="${EPOCHREALTIME/./}"
        echo $(( 10#$ns / 1000 ))
        return 0
        ;;
    esac
  fi
  ns=$(date +%s%N 2>/dev/null || true)
  case "$ns" in
    ''|*[!0-9]*) echo $(( $(date +%s) * 1000 )) ;;
    *) echo $(( 10#$ns / 1000000 )) ;;
  esac
}
elapsed_ms() { echo $(( $(now_ms) - $1 )); }
report_batch() {
  local before="$1" after="$2" t0="$3" what="$4"
  local ms; ms=$(elapsed_ms "$t0")
  printf '    %s: %s -> %s (%sms)\n' "$what" "$before" "$after" "$ms"
  [ "$ms" -gt "${BATCH_WARN_MS:-6000}" ] && echo "    ⚠ 单批 ${ms}ms 偏长，建议减小批次行数" >&2
  return 0
}

# 分批删除：把长事务拆成短事务，避免长时间独占写锁
# $1=目标表 $2=WHERE 子句 $3=每批行数 $4=标签
# 统一按 rowid 分批（2026-10-26）：不能按 id —— todo 是复合主键，session_share /
# session_context_epoch / kilo_board 没有 id 列；rowid 对所有普通表都成立。
# 终止条件用「待删行数」而非全表计数 —— 过滤条件（如 age < cutoff）本身匹配 0 行时
# 全表计数不为 0，旧写法会误判为「未下降」而报假失败。
delete_batched() {
  local table="$1" where="$2" size="$3" label="$4" before after t0
  while :; do
    if cnt_where "$table" "$where"; then before=$_CNT; else echo "    FAIL: 待删行计数失败（${table}）" >&2; return 1; fi
    case "$before" in ''|*[!0-9]*) echo "    FAIL: 待删行计数无效（${table}）: '$before'" >&2; return 1 ;; esac
    [ "$before" -eq 0 ] && return 0
    t0=$(now_ms)
    q "DELETE FROM $table WHERE rowid IN (SELECT rowid FROM $table WHERE $where LIMIT $size)" >/dev/null \
      || { echo "    FAIL: 分批删除失败（${table}）" >&2; return 1; }
    if cnt_where "$table" "$where"; then after=$_CNT; else echo "    FAIL: 剩余行计数失败（${table}）" >&2; return 1; fi
    case "$after" in ''|*[!0-9]*) echo "    FAIL: 剩余行计数无效（${table}）: '$after'" >&2; return 1 ;; esac
    report_batch "$before" "$after" "$t0" "$label"
    # 并发写入可能抵消删除；待删行数不降即退出，避免死循环。
    # 返回 1=硬失败（查询/删除出错），2=仅并发未收敛（调用方可区分是否算失败）。
    [ "$after" -ge "$before" ] && { echo "    stop: 待删行数未下降（并发写入中）" >&2; return 2; }
  done
}

echo ""
echo "== 清理（保留最近 $DAYS 天） =="
# 1) 事件溯源日志（纯审计流水，无业务价值，占大头）
# event 是唯一持续高并发写入的表：清理途中新事件会抵消删除，待删行数不再下降是常态。
# 该情况只停止本表并留待下轮，不算整轮失败（否则每天维护在活跃使用时恒报 exit 1，
# state.json 不更新 → 反复重试）；真正的查询/删除错误（rc=1）仍算失败。
echo "  DELETE event (batched $BATCH_EVENT) ..."
EVENT_RC=0
delete_batched event "1=1" "$BATCH_EVENT" "event" || EVENT_RC=$?
if [ "$EVENT_RC" -eq 1 ]; then
  FAILED=1
elif [ "$EVENT_RC" -eq 2 ]; then
  echo "    note: event 有并发新写入，残留行下轮继续清（不计失败）" >&2
fi
if [ "$EVENT_RC" -ne 1 ]; then
  q "DELETE FROM event_sequence" >/dev/null || FAILED=1
  [ "$FAILED" = "0" ] && echo "    ok (event_sequence)"
fi

# 2) 过期消息：按 rowid 分批，避免「一条 DELETE 级联清空几十万 part」的长事务
echo "  DELETE messages older than $DAYS days (batched $BATCH_MSG) ..."
delete_batched message "time_created < $CUTOFF" "$BATCH_MSG" "message" || FAILED=1
# 过期空 session：相关 NOT EXISTS（message.session_id 为 NULL 时 NOT IN 会整批不删）
q "DELETE FROM session WHERE time_created < $CUTOFF AND NOT EXISTS (SELECT 1 FROM message m WHERE m.session_id = session.id)" >/dev/null || FAILED=1
echo "    done ($([ "$FAILED" = "0" ] && echo ok || echo '有失败，见上'))"

# 2b) 孤儿子表（2026-10-26 查漏）：kilo db CLI 的连接不开外键（实测删 message 不级联
# part），过期 message/session 会留下永不回收的孤儿子表行（实测 part 43468、kilo_board 57，
# 其余表当前为 0，但都要防未来泄漏）。全部用相关 NOT EXISTS（避免 NOT IN 遇 NULL 整批不删）。
# 顺序硬约束：先 kilo_board_message 再 kilo_board —— 先删父 board 会让消息失去父引用，
# 且无法区分「父 board 已删」与「父 board 从未存在」；kbm 未完整收敛时不得删 board。
echo "  DELETE orphan kilo_board_message (batched $BATCH_PART) ..."
KBM_CLEAN=1
delete_batched kilo_board_message "NOT EXISTS (SELECT 1 FROM kilo_board b JOIN session s ON s.id = b.root_session_id WHERE b.root_session_id = kilo_board_message.board_root_session_id)" "$BATCH_PART" "orphan kilo_board_message" || KBM_CLEAN=0
if [ "$KBM_CLEAN" = "1" ]; then
  echo "  DELETE orphan kilo_board (batched $BATCH_PART) ..."
  delete_batched kilo_board "NOT EXISTS (SELECT 1 FROM session s WHERE s.id = kilo_board.root_session_id)" "$BATCH_PART" "orphan kilo_board" || FAILED=1
else
  FAILED=1
  echo "    skip: kilo_board_message 未完整清理（失败/计数异常/未收敛），本轮跳过 kilo_board 删除（可重跑收敛）" >&2
fi

# 其余 session 子表只依赖 session 存在性（todo 复合主键/无 id 主键的表统一走 rowid 分批）
for table in todo session_share session_context_epoch session_input session_message; do
  echo "  DELETE orphan $table (batched $BATCH_PART) ..."
  delete_batched "$table" "NOT EXISTS (SELECT 1 FROM session s WHERE s.id = $table.session_id)" "$BATCH_PART" "orphan $table" || FAILED=1
done

# part 拆成两遍单条件：实测 822,597 行下 `OR NOT EXISTS` 单次约 1.4s，拆开后
# 两遍各约 0.3s / 0.2s，且都能走 covering index（part_message_id_id_idx / part_session_idx）。
echo "  DELETE orphan parts (batched $BATCH_PART) ..."
delete_batched part "NOT EXISTS (SELECT 1 FROM message m WHERE m.id = part.message_id)" "$BATCH_PART" "orphan part" || FAILED=1
delete_batched part "NOT EXISTS (SELECT 1 FROM session s WHERE s.id = part.session_id)" "$BATCH_PART" "orphan part" || FAILED=1

# 清理后重新采样（2026-10-25 查漏）：DELETE 释放的页只有在清理后才体现在 freelist；
# 旧逻辑用清理前的 FREE_PCT 决定是否 VACUUM，导致「刚删掉 12.7GB 但清理前空闲 0%」
# 的场景永远不触发 VACUUM。这里必须在 DELETE 之后重新计算，才符合阈值语义。
PAGE_COUNT_AFTER=""; read_pragma 'PRAGMA page_count' && PAGE_COUNT_AFTER=$_PRAGMA || true
FREE_COUNT_AFTER=""; read_pragma 'PRAGMA freelist_count' && FREE_COUNT_AFTER=$_PRAGMA || true
PAGE_SIZE_AFTER=""; read_pragma 'PRAGMA page_size' && PAGE_SIZE_AFTER=$_PRAGMA || true
FREE_PCT_AFTER=${FREE_PCT:-0}
FREE_GB_AFTER=${FREE_GB:-0}
USED_GB_AFTER=${USED_GB:-0}
if [ "${PAGE_COUNT_AFTER:-0}" -gt 0 ] && [ "${PAGE_SIZE_AFTER:-0}" -gt 0 ]; then
  gb $(( FREE_COUNT_AFTER * PAGE_SIZE_AFTER )); FREE_GB_AFTER=$_GB
  gb $(( (PAGE_COUNT_AFTER - FREE_COUNT_AFTER) * PAGE_SIZE_AFTER )); USED_GB_AFTER=$_GB
  FREE_PCT_AFTER=$(( PAGE_COUNT_AFTER > 0 ? 100 * FREE_COUNT_AFTER / PAGE_COUNT_AFTER : 0 ))
  echo "  清理后:      ${FREE_GB_AFTER} GB 空闲页 / ${USED_GB_AFTER} GB 有效页（空闲占比 ${FREE_PCT_AFTER}%）"
fi

# VACUUM 前二次写者检查：清理期间用户可能刚启动 Kilo；独占锁会打断会话。
# 初始检查只覆盖清理前，不能代替这里的最终门禁。
W_AFTER=""
if [ "$DO_VACUUM" = "1" ] && [ "$FORCE" != "1" ] && [ "$IS_LIVE" = "1" ] && [ "$SKIP_VACUUM" = "0" ]; then
  W_AFTER=$(writers)
fi
if [ "$DO_VACUUM" = "1" ] && [ "$FORCE" != "1" ] && [ "$IS_LIVE" = "1" ] && [ "$SKIP_VACUUM" = "0" ] && [ "${W_AFTER:-0}" -gt 0 ] 2>/dev/null; then
  echo "  跳过 VACUUM：清理期间检测到 ${W_AFTER} 个 kilo 进程在跑（VACUUM 需独占锁）" >&2
  SKIP_VACUUM=1
fi

VACUUM_DONE=0
if [ "$DO_VACUUM" = "1" ] && [ "$SKIP_VACUUM" = "0" ] && [ "${FREE_PCT_AFTER:-0}" -ge "$VACUUM_MIN_PCT" ]; then
  echo ""
  echo "== VACUUM（清理后空闲占比 ${FREE_PCT_AFTER}% ≥ ${VACUUM_MIN_PCT}%，回收磁盘空间，可能需要几分钟）=="
  # 同连接原子转换（2026-10-08）：`PRAGMA auto_vacuum=2; VACUUM;` 一次成型 —— auto_vacuum
  # 只在 VACUUM 重写文件时落地，kilo db CLI 每调用一条语句即独立连接且 PRAGMA 写不持久化
  # （实测），故必须走 sqlite3 直连；转换一次性生效后，后续 DELETE 的空闲页可被
  # incremental_vacuum 增量回收，无需再等下一次全量 VACUUM（根治「文件只增不缩」）。
  # 逆转回滚：sqlite3 "$DB" "PRAGMA auto_vacuum=0; VACUUM;"（同样需同连接）。
  # av_now 读取失败按 0 处理（set -o pipefail 下命令替换内失败会冒泡，需 || true 兜底）。
  if [ -n "$SQLITE3_BIN" ]; then
    _qo="$(qs 'PRAGMA auto_vacuum;')" || _qo=''
    _set_int "$_qo"; av_now="$_INT"
    if [ "${av_now:-0}" = "2" ]; then
      q "VACUUM" >/dev/null || FAILED=1
      VACUUM_DONE=1
    elif qs "PRAGMA auto_vacuum=2; VACUUM; PRAGMA auto_vacuum;" >/dev/null 2>&1; then
      VACUUM_DONE=1
      echo "  auto_vacuum=2 已转换（此后空闲页走 incremental_vacuum 增量回收）"
    else
      # 转换失败不致命：退回 kilo-CLI VACUUM，维持旧回收能力
      echo "  ⚠ auto_vacuum 转换失败，降级为普通 VACUUM" >&2
      q "VACUUM" >/dev/null || FAILED=1
    fi
  else
    # sqlite3 缺失：旧行为照跑（kilo db 单条 VACUUM 仍可回收，只是 freelist 会再累积）
    echo "  ⚠ sqlite3 不可用（PATH/标准安装路径均未命中），跳过 auto_vacuum 转换（普通 VACUUM 照常）" >&2
    q "VACUUM" >/dev/null || FAILED=1
  fi
  echo "  $([ "$VACUUM_DONE" = "1" ] && [ "$FAILED" = "0" ] && echo ok || echo 'FAILED')"
elif [ "$DO_VACUUM" = "1" ]; then
  echo ""
  if [ "$SKIP_VACUUM" = "1" ]; then
    echo "== VACUUM 跳过（有 kilo 写者）=="
  else
    echo "== VACUUM 跳过（清理后空闲占比 ${FREE_PCT_AFTER:-0}% < ${VACUUM_MIN_PCT}%，收益小于风险）=="
  fi
fi

# 增量回收闭环（2026-10-08，2026-11-03 改为有界循环）：DELETE 释放的页在 auto_vacuum=2
# 下靠 incremental_vacuum 归还磁盘——无独占锁（整库重写），Kilo 在跑也安全。
# 旧版每轮只回收 IVAC_PAGES 一趟（默认 20k 页≈80MB），而每日清理可能释放 GB 级空闲页，
# 回收速度永远追不上，导致「必须关掉 Kilo 手动 VACUUM」的错觉。现按 ROUND_LIMIT 循环，
# 缺省依据实际 freelist 自动计算（20..100 趟）；每趟仍是短锁。
# free modes: 0=none 1=full(=VACUUM 语义) 2=incremental。仅在本轮没做全量 VACUUM
# （freelist 已被重写清零）时才值得跑。
# 意图每轮都消费：full VACUUM 已完成空间回收时也要清除旧意图，避免陈旧文件阻断后续下发。
if [ "${KILO_MAINT_STATS:-0}" = "1" ] || { [ "$IS_LIVE" = "1" ] && [ "$MODE" = "run" ]; }; then
  consume_reclaim_intent
fi
if [ "$VACUUM_DONE" = "0" ]; then
  q 'PRAGMA auto_vacuum' && _qo="$_QOUT" || _qo=''
  _set_int "$_qo"; AV_MODE="$_INT"
  q 'PRAGMA freelist_count' && _qo="$_QOUT" || _qo=''
  _set_int "$_qo"; FL_NOW="$_INT"
  if [ "${AV_MODE:-0}" = "2" ] && [ "${FL_NOW:-0}" -ge "$IVAC_PAGES" ]; then
    FL_START="$FL_NOW"
    TOTAL_PAGES=0
    ROUND=0
    # 固定 20 趟只能回收约 1.6GB；真实维护曾释放 3.25GB，20 趟后仍残留 1.7GB。
    # 缺省按当前 freelist 估算「清到低于一趟阈值」所需次数，额外 +1 吸收取整/并发变化；
    # 20..100 硬夹保证小事快完、大事有界。显式参数严格优先；reclaim-intent 在自动模式
    # 只抬高下限，不会把按实际 freelist 算出的较大需求反向压低。
    ROUND_LIMIT="$IVAC_ROUNDS"
    if [ "$IVAC_ROUNDS_AUTO" = "1" ]; then
      NEEDED_ROUNDS=$(( (FL_NOW + IVAC_PAGES - 1) / IVAC_PAGES + 1 ))
      [ "$NEEDED_ROUNDS" -gt "$ROUND_LIMIT" ] && ROUND_LIMIT="$NEEDED_ROUNDS"
      [ "$ROUND_LIMIT" -lt 20 ] && ROUND_LIMIT=20
      [ "$ROUND_LIMIT" -gt 100 ] && ROUND_LIMIT=100
    fi
    echo ""
    echo "== incremental_vacuum（auto_vacuum=2，每趟 ${IVAC_PAGES} 页，最多 ${ROUND_LIMIT} 趟，短锁）=="
    while [ "$ROUND" -lt "$ROUND_LIMIT" ] && [ "${FL_NOW:-0}" -ge "$IVAC_PAGES" ]; do
      ROUND=$((ROUND + 1))
      BEFORE="$FL_NOW"
      # 结果解析（2026-12-30 实测更正）：原生 kilo db 的 `PRAGMA incremental_vacuum(N)` 每回收 1 页返回 1 行空值
      # （实测 50 行全为 "\n"，无数字），bash 剥尾换行后 _QOUT 恒为空 → 走回退再查一次 freelist_count 拿真实剩余页；
      # 仅当自定义包装器显式输出标量数字时（_is_uint_last）才省去该次 freelist_count（失败沿用 BEFORE 终止本轮）。
      if ! q "PRAGMA incremental_vacuum($IVAC_PAGES)" >/dev/null; then
        echo "  ⚠ 第 $ROUND 趟 incremental_vacuum 失败（下轮重试，不影响清理结果）" >&2
        break
      fi
      if _is_uint_last "$_QOUT"; then
        _set_int "$_QOUT"; FL_NOW="$_INT"
      else
        q 'PRAGMA freelist_count' && _qo="$_QOUT" || _qo="$BEFORE"
        _set_int "$_qo"; FL_NOW="$_INT"
      fi
      RECLAIMED=$((BEFORE - FL_NOW))
      if [ "$RECLAIMED" -le 0 ]; then
        echo "  note: freelist 未下降（并发写入中），停止本轮增量回收" >&2
        break
      fi
      TOTAL_PAGES=$((TOTAL_PAGES + RECLAIMED))
    done
    gb $(( TOTAL_PAGES * ${PAGE_SIZE:-4096} )); _rec_gb=$_GB
    echo "  ok（freelist $FL_START -> $FL_NOW 页，回收 $TOTAL_PAGES 页 / 约 ${_rec_gb} GB，$ROUND 趟）"
  fi
fi

# 引导死锁闭环（2026-12-10 修顺序与门禁）：只有在真实库、run 模式、且**实测** auto_vacuum=2
# 时才清 flag。放在 VACUUM/转换之后是硬要求：
#   · 转换成功前清 → 若本轮转换失败，flag 已丢，自愈链断；
#   · 成功转换后不清 → live 库已是 2，但 stale flag 会一直挂到心跳 3 天超时；
#   · 离线副本（KILO_DB 覆盖，IS_LIVE=0）绝不能删 live 状态的 flag（演练不污染生产）。
if [ "$MODE" = "run" ] && [ "$IS_LIVE" = "1" ]; then
  read_pragma 'PRAGMA auto_vacuum' || _PRAGMA=0; AV_FINAL=$_PRAGMA
  if [ "${AV_FINAL:-0}" = "2" ]; then
    clear_bootstrap_flag
  fi
fi

# 3) 回收 WAL + 校验（旧版只写注释未实现 checkpoint，WAL 会一直挂在数据目录）
echo ""
echo "== WAL checkpoint + 校验 =="
q "PRAGMA wal_checkpoint(TRUNCATE)" >/dev/null && echo "  checkpoint ok" || FAILED=1
# 校验分级（2026-11-05）：10GB 库实测 quick_check 11.6s / integrity_check 26.8s。
# 每日全量扫描是纯 IO 浪费（大库冷缓存可达分钟级），改为每日 quick_check + 每周日全量；
# quick_check 异常时立即升级全量，避免真实损坏被「快检」掩盖。
if [ "$(date +%u 2>/dev/null || echo 1)" = "7" ]; then
  CHECK_SQL='PRAGMA integrity_check'; CHECK_TAG='full'
else
  CHECK_SQL='PRAGMA quick_check'; CHECK_TAG='quick'
fi
# 2026-12-10：校验结果必须影响退出码。旧版只打印告警，损坏库/校验命令失败仍 exit 0，
# stats 记 lastResult=ok，心跳会把“库可能已损坏”的维护当健康。现在：
#   · quick/full 命令失败 → FAILED=1；· 输出非 ok（含升级后的 integrity_check）→ FAILED=1。
# FAILED 会在本轮末尾持久化 lastResult=failed 并以 exit 1 结束。
# 纯 bash 等价旧 awk（2026-12-24 提速）：去 \r；任一行恰为 ok → 输出 ok；否则输出最后一个非空行；
# 全空/无内容 → 返回 1（无输出）。q 失败同样返回 1。
run_integrity_check() {
  local raw line healthy=0 last=""
  q "$1" || return 1
  raw="$_QOUT"
  raw="${raw//$'\r'/}"
  while IFS= read -r line; do
    if [ "$line" = "ok" ]; then healthy=1; fi
    case "$line" in *[![:space:]]*) last="$line" ;; esac
  done <<< "$raw"
  if [ "$healthy" = "1" ]; then printf 'ok\n'
  elif [ -n "$last" ]; then printf '%s\n' "$last"
  else return 1; fi
}
CHECK_FAILED=0
CHECK_OUT="$(run_integrity_check "$CHECK_SQL")" || { CHECK_OUT=''; CHECK_FAILED=1; }
if [ "$CHECK_FAILED" = "0" ] && [ "$CHECK_OUT" = "ok" ]; then
  echo "  integrity: ok ($CHECK_TAG)"
else
  if [ "$CHECK_FAILED" = "1" ]; then
    echo "  ⚠ 校验命令失败（${CHECK_TAG}），升级全量 integrity_check ..." >&2
  else
    echo "  ⚠ 校验异常（${CHECK_OUT:-?}），升级全量 integrity_check ..." >&2
  fi
  FULL_RC=0
  FULL_OUT="$(run_integrity_check 'PRAGMA integrity_check')" || { FULL_OUT=''; FULL_RC=1; }
  echo "  integrity: ${FULL_OUT:-FAILED}"
  # quick 失败/非 ok 后由 full 独立复核：full=ok 即健康；quick 的瞬时错误不残留为失败。
  if [ "$FULL_RC" != "0" ] || [ "$FULL_OUT" != "ok" ]; then
    FAILED=1
    INTEGRITY_FAILED=1
  fi
fi

# 查询统计（2026-11-05）：kilo serve 连接长存 + 表达式索引，sqlite_stat1 容易陈旧；
# analysis_limit 采样把 10GB 库的 ANALYZE 压到亚秒级（实测 ~0.3s），失败只告警不改变清理结果。
if [ -n "$SQLITE3_BIN" ] && [ "$MODE" = "run" ]; then
  echo ""
  echo "== 查询统计（ANALYZE 采样 + optimize）=="
  if qs "PRAGMA busy_timeout=5000; PRAGMA analysis_limit=400; ANALYZE part; ANALYZE message; PRAGMA optimize;" >/dev/null 2>&1; then
    echo "  ok"
  else
    echo "  ⚠ 统计信息更新失败（不影响清理结果；sqlite_stat1 陈旧只影响查询计划）" >&2
  fi
fi

# 4) 存储垃圾回收（session_diff/log/tsc-cache 30 天窗 + tool-output 失控看门狗）
#    独立工具：exit 1/其它非零置 FAILED=1（stats 随后持久化 lastResult=failed，本轮
#    exit 1）；exit 2=部分缓存删除失败（删除失败但目录可读），只告警 partial，不否定
#    已成功的 DB 清理/checkpoint/integrity，也不阻止外部更新 lastDb。失败项可单独重跑。
echo ""
echo "== storage-maintain（存储垃圾回收）=="
# 纯 bash 取脚本目录（2026-12-24 提速；旧写法 dirname 每次起一个外部进程）：
_bsrc="${BASH_SOURCE[0]//\\//}"
case "$_bsrc" in
  */*) SCRIPT_DIR="${_bsrc%/*}"; [ -n "$SCRIPT_DIR" ] || SCRIPT_DIR="/" ;;
  *)   SCRIPT_DIR="." ;;
esac
SCRIPT_DIR="$(cd "$SCRIPT_DIR" && pwd)"
# MSYS 路径转换：git-bash 下 node 是原生 Windows 程序，收到 /d/work/... 会解析成
# D:\d\work\... → MODULE_NOT_FOUND（2026-10-07 实测：db-maintain 的自动回收步骤一直
# 静默失败，session_diff/log/snapshot 因而从未被回收）。cygpath -m 转成 D:/... 形式；
# 非 MSYS 环境（Linux/macOS）没有 cygpath，原样使用。
if command -v cygpath >/dev/null 2>&1; then
  STORAGE_SCRIPT="$(cygpath -m "$SCRIPT_DIR/scripts/storage-maintain.mjs")"
else
  STORAGE_SCRIPT="$SCRIPT_DIR/scripts/storage-maintain.mjs"
fi
if [ -n "$NODE_BIN" ]; then
  STORAGE_RC=0
  "$NODE_BIN" "$STORAGE_SCRIPT" --run --days 30 || STORAGE_RC=$?
  if [ "$STORAGE_RC" -eq 0 ]; then
    echo "  storage-maintain ok"
  elif [ "$STORAGE_RC" -eq 2 ]; then
    # storage-maintain 退出码契约：0=正常 / 1=参数或目录不可读 / 2=部分删除失败。
    # exit 2 时 DB 的 DELETE/checkpoint/integrity 均已成功，整轮不能记 failed（否则
    # lastDb 不更新、每日重试却始终报失败）；保留 partial 警告供单独重跑。
    echo "  ⚠ storage-maintain partial（部分缓存删除失败，exit 2；DB 清理已完成，本轮不计失败，可单独重跑）" >&2
  else
    echo "  ⚠ storage-maintain 失败（exit ${STORAGE_RC}；DB 清理已完成；本轮按失败上报，stats 将记 lastResult=failed，可单独重跑）" >&2
    FAILED=1
  fi
else
  echo "  ⚠ node ≥18 不可用（PATH / hermes node22 均未命中），跳过 storage-maintain（按本轮维护失败上报；KILO_NODE 可显式指定）" >&2
  FAILED=1
fi

echo ""

# 维护 stats：心跳插件的速率/收敛判定数据源（真实库才写；KILO_MAINT_STATS=1 供离线回归注入）
if [ "${KILO_MAINT_STATS:-0}" = "1" ] || { [ "$IS_LIVE" = "1" ] && [ "$MODE" = "run" ]; }; then
  write_stats
fi

echo "== 完成 =="
_b=$(size_bytes "$DB"); _w=$(size_bytes "$DB-wal")
gb "$_b"; _gb_db=$_GB; gb "$_w"; _gb_wal=$_GB
echo "  文件: $_gb_db GB (WAL $_gb_wal GB)"
cnt event || _CNT=""; echo "  event:      $_CNT rows"
cnt part || _CNT=""; echo "  part:       $_CNT rows"
echo "  memory 目录未动: $(_mem_files_count) files"

if [ "$FAILED" != "0" ]; then
  if [ "${INTEGRITY_FAILED:-0}" = "1" ]; then
    echo "完整性校验失败，退出码 1（查看上方 integrity 输出；库可能已损坏，勿当作普通清理失败重跑）" >&2
  else
    echo "有语句失败，退出码 1（数据未损坏，可重跑）" >&2
  fi
  exit 1
fi
