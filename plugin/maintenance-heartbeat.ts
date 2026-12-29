// maintenance-heartbeat.ts —— 维护链路心跳（2026-11-05 v3，入仓库 SSOT）
//
// 背景：维护已全自动（计划任务 + 登录自启 + VACUUM 门槛 + 引导死锁自愈快捷方式），但链路
// 停摆时用户无从得知。本插件在维护异常时把告警注入对话，平时零输出。
//
// v4 修复（2026-12-10 查漏补缺，全部有离线回归钉死）：
//   ⑤ 一天多次维护（登录自启 + 每日任务）时 stats.prev 只隔几小时，旧「相邻 prev 且
//      days≥1」判定让日增/空闲页收敛告警永不触发；改为读 db-stats-history.jsonl 找
//      ≥24h 前基线，无历史时回退旧 prev 口径（兼容存量数据）。
//   ⑥ todowrite 注入通道契约修正：宿主是 `(input, output)`，结果挂在第二个参数的
//      output.output（与 quality-gate 一致）；旧版只读 input.output → 生产恒不注入。
//   ⑦ db-maintain.sh 失败状态（lastResult=failed）进入告警；POSIX 不再把「任务跑了但
//      失败」当健康。
//   ⑧ 引导死锁自愈按 vacuum-boot.log 区分「阻断」（sqlite3 缺失/磁盘不足/EFS）与
//      「排队重试」（有写者/互斥）——阻断时不再声称重启即可自愈。
//   ⑨ error.log 证据链覆盖轮转副本/唯一名错误文件（轮转后心跳信号不消失）。
//
// v5 修复（2026-12-29，维护停摆实证）：
//   win32 自启 lnk 与计划任务同时缺失时，旧文案虚假承诺「登录自启会补跑」，维护停摆
//   10 天（kilo.db 420MB→1.58GB）无人补跑。现由心跳在到期（state 缺失或超 24h）时直接后台
//   分离调用维护脚本 -AutoIfDue（自带 run.lock 单飞与 Test-Due 幂等），带 6h 冷却标记、
//   opt-out 哨兵与 KILO_MAINT_AUTOHEAL_DISABLE=1 一键禁用；文案只陈述真实接管状态。
//
// v3 修复（第四轮查漏补缺，全部有离线回归钉死）：
//   ① P0 死链：event 误用 ev.name/ev.sessionID，而 Kilo 实际分发 {type, properties} →
//      session.created 恒不触发、缓存恒空，插件整体静默失效；改为 type/properties（旧形态兜底）。
//   ② 告警时效：until 只写不读 → 陈旧告警可能数小时后照样注入；改为 recheckAt 到期必重估，
//      恢复健康即丢弃文案；每次工具调用刷新（负缓存保证廉价），创建后新出现的故障也能被告。
//   ③ 缓存无界：改为 24h 无活动 GC + 128 条硬上限淘汰，常驻 serve 进程不再随会话数增长。
//   ④ 通道覆盖：新增 session.idle 兜底（client.session.promptAsync，仅首条告警、fail-open），
//      从不用 todowrite 的会话也收得到；refresh/consume 分离，未注入绝不标记已投递。
//
// v2 重构动机（v1 误报实证）：旧版用「裸 DB 文件尺寸 ≥12GB」告警——DB 12.87GB 但维护
// 完全健康（当日 state、error.log 干净、空闲页已增量回收）时照样喊停摆，逼用户手动 -Status。
// 尺寸本身不是病，病是「证据链断了」。v2 只按证据告警：
//   1. state.json 缺失或 lastCleanup/lastDb > STALE_DAYS(7 天)     → 维护任务停摆
//   2. error.log 48h 内有报错，且未被后续「清理+DB 瘦身」双成功覆盖   → 执行在跑但有失败
//      （2026-11-12：已修复的历史错误不再刷 48h 告警；单侧成功/state 缺失仍告警，证据不删）
//   3. vacuum-needed.flag 存在（auto_vacuum≠2 引导死锁）：
//      - POSIX：无登录自愈机制，如实提示需手动引导
//      - win32 + 哨兵（vacuum-bootstrap.disabled）：用户主动 opt-out → 提示手动 -VacuumNow
//      - win32 + 自愈快捷方式缺失：RunOnce 未跑/装不上 → 告警（自愈排队断链）
//      - win32 + 自愈在排队 + unresolvedSince > 3 天：多次登录都没等到无写者窗口 → 升级提示
//      - win32 + 自愈在排队 + ≤3 天：健康，静默（已排队，无需打扰）
//   4. db-stats.txt（db-maintain.sh 每轮写入）速率/收敛判定，取代裸尺寸：
//      - prev→cur 日增长 > 2GB：写入速度超回收上限 → 告警 + 原子下发 reclaim-intent.json
//        （{issuedAt, rounds:40} 声明式白名单意图；db-maintain.sh 消费时夹 20..40、
//        24h 新鲜度、单次消费 rename——意图绝不携带路径/命令，伪造最坏效果=多耗 IO）
//      - prev/cur freeBytes 均 ≥2GB 且间隔 ≥1 天（连续两轮）：增量回收不收敛 → 告警
//      - stats 新鲜且 autoVacuum≠2 但无 flag：仅当确实需要引导（writers>0，或空闲占比达
//        默认阈值 25%）时告警——writers=0 且低占比的健康库不再误报（2026-12-10）
//   5. 维护状态目录体量 > 200MB → 告警（日志只增不删=新的泄漏面，MoA P0-3 证据）
//   注意：明确不按 DB 文件尺寸告警（回归钉死：大库 + 维护健康 = 不告）。
//
// 契约（repo 硬约束）：单导出工厂函数 + _export 命名空间（对象无 server 属性被加载器跳过）；
// 全路径 never-throw（心跳自身故障绝不打扰会话）；仅用 node: 内建模块与仓内无副作用纯函数。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promptPinOf } from "../lib/session-model";

const STALE_DAYS = 7;
const STALE_ERROR_HOURS = 48;
const BOOTSTRAP_STALE_DAYS = 3; // flag 未解决超 3 天（多次登录都没等到空窗）→ 升级
const GROW_WARN_BYTES_PER_DAY = 2 * 1024 ** 3; // 日增 >2GB 超出增量回收上限
const FREE_STALL_BYTES = 2 * 1024 ** 3; // 空闲页 ≥2GB 连续多轮不收敛
const VACUUM_MIN_PCT_DEFAULT = 25; // 与 db-maintain.sh VACUUM_MIN_PCT 默认值同口径
const STATS_FRESH_MS = 7 * 86400 * 1000;
const RECLAIM_BOOST_ROUNDS = 40; // reclaim-intent 的 ivac 趟数（db-maintain 消费时硬夹 20..40）
const STATE_DIR_MAX_BYTES = 200 * 1024 * 1024; // 状态目录体量证据上限（轮转/卫生失效）
const MEMORY_DIR_WARN_BYTES = 512 * 1024 * 1024; // 记忆无损归档只告警不删除，防长期无界膨胀无感
const WARN_TTL_MS = 30 * 60 * 1000;        // 同会话同类告警 30 分钟内不重复注入
const WARN_RECHECK_MS = 5 * 60 * 1000;     // 重估间隔（健康也负缓存：工具调用不每次都扫盘）
const WARN_CACHE_KEEP_MS = 24 * 3600 * 1000; // 会话条目 24h 无活动即回收（常驻进程防无界增长）
const WARN_CACHE_MAX = 128;                // 硬上限：超出淘汰最久未活动会话

// 判定核心（纯函数，经 _export 供离线回归断言；路径由调用方注入）
// 注意：除工厂函数外任何导出都会被 Kilo 加载器当插件工厂调（repo 契约）——常量/函数
// 一律只经 _export 命名空间暴露，不得直接 export。
export interface MaintPaths {
  stateFile: string;      // kilo-maintenance.ps1 写的 state.json（lastCleanup/lastDb）
  errorLog: string;       // 维护错误日志（48h 内有内容=有失败）
  flagFile: string;       // db-maintain.sh 写的 vacuum-needed.flag（引导死锁）
  bootstrapLnk: string;   // 登录自愈快捷方式（win32 Startup）
  disabledSentinel: string; // vacuum-bootstrap.disabled（用户 opt-out）
  statsFile: string;      // db-stats.txt（db-maintain.sh 每轮写的 key=value 快照）
  statsHistoryFile: string; // db-stats-history.jsonl（每轮追加的持久快照，用于找 ≥24h 基线）
  intentFile: string;     // reclaim-intent.json（心跳写、db-maintain.sh 单次消费）
  vacuumBootLog: string;  // vacuum-boot.log（离线 VACUUM 结果/阻断证据）
  memoryDir: string;      // 原生项目记忆根（只读体量巡检，绝不删除）
  repoRootFile: string;   // repo-root.txt（install.ps1 / kilo-maintenance.ps1 写入的仓库根路径）
  autoHealStateFile: string; // heartbeat-autoheal.json（心跳自动补跑冷却/上次结果状态）
  stateRoot?: string;      // 本次解析出的维护状态根（spawn 子进程时钉住 KILO_MAINT_STATE_HOME，防状态根分裂）
}

const DAY_MS = 86400000;
// db-maintain.sh 写整数；这里容忍小数形态（离线夹具/旧版脚本可能产生 "12.9GB 换算后的
// 13851269529.6" 这类值），否则 prev 基线会被误判为 NaN 而静默跳过收敛判定。
const num = (v: string | undefined): number => (v !== undefined && /^\d+(?:\.\d+)?$/.test(v) ? Number(v) : Number.NaN);
// 未来时间戳（时钟回拨 / 异机拷贝的 state/stats）：超出 5min 容忍即不可信——既不能当健康
// 活性证据（负龄会让 stale 永不触发），也不能当 growth/回收依据。调用方须给出告警或拒绝。
const isFutureTs = (t: number, nowMs: number): boolean =>
  Number.isFinite(t) && t > nowMs + AUTO_HEAL_FUTURE_TOLERANCE_MS;

// db-stats.txt 解析（key=value → map；供速率/收敛判定与意图下发复用）
function readStatsFile(statsFile: string): Record<string, string> | null {
  try {
    const stats: Record<string, string> = {};
    for (const line of fs.readFileSync(statsFile, "utf8").split(/\r?\n/)) {
      const m = /^(\w+)=(.*)$/.exec(line);
      if (m) stats[m[1]] = m[2];
    }
    return stats;
  } catch { return null; }
}

// 持久快照历史（db-maintain.sh 每轮追加一行 JSON）：解析失败的行静默跳过。
export interface StatsHistoryEntry { atMs: number; dbBytes: number; freeBytes: number; }

function parseStatsHistory(text: string | null): StatsHistoryEntry[] {
  const out: StatsHistoryEntry[] = [];
  if (!text) return out;
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    try {
      const o = JSON.parse(s) as Record<string, unknown>;
      const atMs = Date.parse(String(o.at ?? ""));
      const dbBytes = typeof o.dbBytes === "number" ? o.dbBytes : Number.NaN;
      const freeBytes = typeof o.freeBytes === "number" ? o.freeBytes : Number.NaN;
      if (!Number.isNaN(atMs) && !Number.isNaN(dbBytes)) out.push({ atMs, dbBytes, freeBytes });
    } catch { /* 跳过损坏行 */ }
  }
  return out;
}

function readStatsHistory(statsHistoryFile: string): StatsHistoryEntry[] {
  try { return parseStatsHistory(fs.readFileSync(statsHistoryFile, "utf8")); } catch { return []; }
}

// 日增长基线：优先持久历史里「至少 24h 前」的最近一条；无历史（旧数据/首次运行）时
// 回退到 stats.prev，但仍要求间隔 ≥1 天（保持旧口径，避免同日双跑算出不可比的速率）。
export interface GrowthBaseline { atMs: number; dbBytes: number; freeBytes: number; source: "history" | "prev"; }

function pickGrowthBaseline(
  stats: Record<string, string>, history: StatsHistoryEntry[],
): GrowthBaseline | null {
  const at = Date.parse(stats.updatedAt ?? "");
  if (Number.isNaN(at)) return null;
  let best: StatsHistoryEntry | null = null;
  for (const e of history) {
    // 基线必须早于当前快照至少 24h，且不过期（复用 stats 新鲜度窗口，避免用远古均值）
    if (e.atMs <= at - DAY_MS && at - e.atMs <= STATS_FRESH_MS) {
      if (!best || e.atMs > best.atMs) best = e;
    }
  }
  if (best) return { ...best, source: "history" };
  const prevAt = Date.parse(stats.prevUpdatedAt ?? "");
  const prevBytes = num(stats.prevBytes);
  if (!Number.isNaN(prevAt) && !Number.isNaN(prevBytes) && at - prevAt >= DAY_MS) {
    return { atMs: prevAt, dbBytes: prevBytes, freeBytes: num(stats.prevFreeBytes), source: "prev" };
  }
  return null;
}

// 日增字节数（按基线跨度归一化；跨度 <1 天视为不可判定）
function growthPerDay(stats: Record<string, string>, baseline: GrowthBaseline | null): number | null {
  if (!baseline) return null;
  const at = Date.parse(stats.updatedAt ?? "");
  const cur = num(stats.dbBytes);
  if (Number.isNaN(at) || Number.isNaN(cur)) return null;
  const days = (at - baseline.atMs) / DAY_MS;
  if (days < 1) return null;
  return (cur - baseline.dbBytes) / days;
}

// 意图判定（纯函数）：stats 新鲜且日增超回收上限 → 提升增量回收趟数；否则 null（不写文件）
function computeReclaimIntent(
  stats: Record<string, string> | null, nowMs: number, history: StatsHistoryEntry[] = [],
): { rounds: number } | null {
  if (!stats) return null;
  const at = Date.parse(stats.updatedAt ?? "");
  if (Number.isNaN(at) || isFutureTs(at, nowMs) || nowMs - at > STATS_FRESH_MS) return null;
  const perDay = growthPerDay(stats, pickGrowthBaseline(stats, history));
  if (perDay !== null && perDay > GROW_WARN_BYTES_PER_DAY) return { rounds: RECLAIM_BOOST_ROUNDS };
  return null;
}

// vacuum-boot.log 结果判读（最后一条有结论的记录）：区分「阻断」（修好环境才可能自愈）
// 与「排队重试」（有写者/互斥，下次登录/重启再试）——阻断时不能声称「重启即可修复」。
export type VacuumOutcomeKind = "none" | "queued" | "blocked" | "failed" | "done";
export interface VacuumOutcome { kind: VacuumOutcomeKind; detail: string; }

function readVacuumBootOutcome(logFile: string): VacuumOutcome {
  let text = "";
  try { text = fs.readFileSync(logFile, "utf8"); } catch { text = ""; }
  if (!text) {
    // 主日志被 256KB 卫生门轮转后（*-rotated-vacuum-boot.log），证据不能随之消失：
    // 回退到目录内最新的轮转副本（Move-Item 保留原 mtime，最新副本即最后一批记录）。
    try {
      const dir = path.dirname(logFile);
      const base = path.basename(logFile);
      const newest = fs.readdirSync(dir)
        .filter((n) => n !== base && /(^|-)vacuum-boot\.log$/i.test(n))
        .map((n) => { try { return { n, m: fs.statSync(path.join(dir, n)).mtimeMs }; } catch { return null; } })
        .filter((x): x is { n: string; m: number } => x !== null)
        .sort((a, b) => b.m - a.m)[0];
      if (newest) text = fs.readFileSync(path.join(dir, newest.n), "utf8");
    } catch { /* 无轮转副本 = 无证据 */ }
  }
  if (!text) return { kind: "none", detail: "" };
  const lines = text.split(/\r?\n/).filter(Boolean).slice(-200);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    // 最近一次运行「无 flag 秒退」是健康结论：继续向前找会把更早的 mutex/sqlite
    // 异常当成当前证据（flag 刚创建、下一次登录前尤其容易误报）。
    if (/SKIP no flag/.test(line)) return { kind: "none", detail: "" };
    if (/SKIP maintenance lock busy/.test(line)) return { kind: "queued", detail: "" };
    if (/ABORT sqlite3 not found/.test(line)) return { kind: "blocked", detail: "sqlite3 缺失" };
    if (/ABORT db not found/.test(line)) return { kind: "blocked", detail: "kilo.db 不存在" };
    if (/ABORT maintenance lock error/.test(line)) return { kind: "blocked", detail: "维护 run.lock 异常（目录/权限/磁盘错误，并非另一实例在跑）" };
    // EFS 只阻断遗留 SYSTEM 开机通道；登录 lnk 在用户上下文能读自己的 EFS 文件，仍属可自愈排队
    if (/ABORT_EFS/.test(line)) return { kind: "queued", detail: "EFS（遗留开机通道跳过，登录通道处理）" };
    if (/ABORT 无法读取盘符剩余空间/.test(line)) return { kind: "blocked", detail: "无法读取磁盘剩余空间（盘符/权限异常）" };
    if (/SKIP_SPACE/.test(line)) return { kind: "blocked", detail: "磁盘剩余空间不足（VACUUM 需约 2.5×DB 大小）" };
    if (/FAIL_START/.test(line)) return { kind: "failed", detail: "sqlite3 启动失败" };
    if (/FAILED_FLAG_REMOVE/.test(line)) return { kind: "blocked", detail: "auto_vacuum=2 已转换，但 vacuum-needed.flag 删除失败（权限/占用）" };
    if (/ABORT_BOOTSTRAP_SHORTCUT/.test(line)) return { kind: "blocked", detail: "登录自愈快捷方式安装失败（Startup 权限或 WScript.Shell 异常）" };
    if (/ABORT_BOOTSTRAP_SCRIPT/.test(line)) return { kind: "blocked", detail: "vacuum-boot.ps1 缺失，无法安装登录自愈" };
    if (/SKIP mutex unavailable/.test(line)) return { kind: "blocked", detail: "VACUUM 互斥体创建/等待异常（权限或命名空间问题，并非另一实例持锁）" };
    if (/FAIL_TIMEOUT|FAILED rc=/.test(line)) return { kind: "failed", detail: "上次离线 VACUUM 失败或超时" };
    if (/SKIP mutex busy|SKIP kilo writers/.test(line)) return { kind: "queued", detail: "" };
    if (/DONE vacuum boot|DONE flag removed/.test(line)) return { kind: "done", detail: "" };
  }
  return { kind: "none", detail: "" };
}

// error.log 证据扫描：含轮转副本（*-rotated-error.log）与并发兜底唯一名（*-error.log）。
// 主 error.log 超过 256KB 被轮转后，旧版只 statSync(error.log) 会看到「文件不存在」→
// 近期真实错误从心跳消失。这里取目录内所有 *error.log 中最近的非空 mtime（48h 内）。
function newestErrorEvidenceMs(errorLog: string, nowMs: number): number | null {
  const dir = path.dirname(errorLog);
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { names = []; }
  let best: number | null = null;
  for (const name of names) {
    if (!/(^|-)error\.log$/i.test(name)) continue;
    try {
      const st = fs.statSync(path.join(dir, name));
      if (st.size <= 0) continue;
      if (nowMs - st.mtimeMs > STALE_ERROR_HOURS * 3600 * 1000) continue;
      if (best === null || st.mtimeMs > best) best = st.mtimeMs;
    } catch { }
  }
  return best;
}

// 只读目录体量巡检：不跟随 symlink，单文件异常跳过；仅用于告警，绝不删除记忆。
function directoryBytes(root: string): number {
  let total = 0;
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      try {
        if (entry.isDirectory()) walk(file);
        else if (entry.isFile()) total += fs.statSync(file).size;
      } catch { /* 单项不可读不影响其它证据 */ }
    }
  };
  walk(root);
  return total;
}

// ── 心跳自动补跑（win32，2026-12-29）────────────────────────────────────
// 实证背景：登录自启 lnk 与计划任务可能同时不存在（重装/权限拒绝/仓库改名后），旧文案却
// 承诺「下次登录会补跑」→ 维护停摆 10 天、kilo.db 从 420MB 涨到 1.58GB 仍不触发。
// 修复：心跳发现到期（state 缺失或 lastCleanup/lastDb 超 AUTO_HEAL_DUE_MS）时，直接后台分离
// 启动 `pwsh|powershell -File <repo>/scripts/kilo-maintenance.ps1 -AutoIfDue`——复用维护脚本
// 自带 run.lock 单飞锁、Test-Due 到期幂等与 Ensure-VacuumBootstrap，零新增调度器。
// 安全边界：尊重 vacuum-bootstrap.disabled（用户显式 opt-out）与 KILO_MAINT_AUTOHEAL_DISABLE=1；
// 冷却标记原子写入后才 spawn（防多会话并发拉起）；子进程挂 error 监听 + unref，不阻塞钩子。

const AUTO_HEAL_DUE_MS = DAY_MS; // 对齐 ps1 $CleanupEveryDays / $DbEveryDays = 1
const AUTO_HEAL_COOLDOWN_MS = 6 * 3600 * 1000; // 状态未刷新前的重试间隔（防失败风暴）
const AUTO_HEAL_DISABLE_ENV = "KILO_MAINT_AUTOHEAL_DISABLE";
// 状态根覆盖：kilo-maintenance.ps1 / install.ps1 用 $env:KILO_MAINT_STATE_HOME 定位
// <StateHome>\.local\state\kilo\maintenance（沙箱/多 profile），心跳必须同口径，否则读不到
// 对方写的 state.json / repo-root.txt → 恒报「尚未跑过」并按冷却周期空转补跑。
const MAINT_STATE_HOME_ENV = "KILO_MAINT_STATE_HOME";
// spawn 完全失败时的重试窗口：把冷却从 6h 缩短到 15min（lastAttemptAt 前移实现），避免
// 「解释器暂时不可用 / PATH 异常」这类瞬时故障白等 6 小时才自愈。
const AUTO_HEAL_FAIL_RETRY_MS = 15 * 60 * 1000;
// 未来时间戳容差：state 的 lastCleanup/lastDb 落在未来（时钟回拨 / 异机拷贝的 state）时
// nowMs - min 为负 → 永不判 stale → 静默停摆复现原故障类。超出容差即视为到期（跑一轮即被
// 本地时钟覆盖），与 ps1 Test-Due 的「负龄视为到期」同口径。
const AUTO_HEAL_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

// 本地绝对路径校验（锚点与状态根共用）：拒绝 UNC（\\server\share、//server/share）与设备前缀
// （\\?\、\\.\）；win32 额外要求盘符根。理由：repo-root.txt / KILO_MAINT_STATE_HOME 都是用户
// 可写输入，而心跳会据此在隐藏窗口以 -ExecutionPolicy Bypass 自动执行脚本——指向网络可写位置
// 等于把「同用户本地可写」信任模型扩成远程代码执行。
function isLocalAbsolutePath(p: string): boolean {
  if (typeof p !== "string" || !p) return false;
  if (!path.isAbsolute(p)) return false;
  if (/^[/\\]{2}/.test(p)) return false;
  if (path.sep === "\\") return /^[A-Za-z]:[\\/]/.test(p);
  return true;
}

// 状态根归一化（纯函数，stateHomeOf 与测试共用）：trim → 本地绝对路径（拒绝相对 / UNC / 设备前缀）
// → 拒绝纯盘根（C:\ / C:\\ / C:/ 等价盘根，会把 .local 直接写到盘根）；任一不满足即 undefined（回退真实 homedir）。
function normalizeStateHome(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim();
  if (!isLocalAbsolutePath(v)) return undefined;
  if (v === "/" || /^[A-Za-z]:[\\/]*$/.test(v)) return undefined;
  return v;
}

// 最终本地性复核（异源复核必修）：词法校验挡不住 junction / 目录符号链接 / 映射网络盘
// （Z:\ 实际指向 \\server\share），必须解析到真实路径再复检；解析失败（不存在/无权限）按不可信处理。
// 返回去掉 \\?\ 设备前缀的归一真实路径（PowerShell -File 对前缀形态兼容性未证；同时缩小
// 「校验—执行」竞态：spawn 用的是已核验的那个路径）。
function canonicalLocalScript(candidate: string, realpathFn: (p: string) => string): string | null {
  let real: string;
  try { real = realpathFn(candidate); } catch { return null; }
  if (typeof real !== "string" || !real) return null;
  if (/^\\\\\?\\UNC\\/i.test(real) || /^\/\/\?\/UNC\//i.test(real)) return null; // 设备前缀 UNC
  if (/^\\\\\.\\/.test(real) || /^\/\/\.\//.test(real)) return null;             // 设备命名空间
  const stripped = /^\\\\\?\\/.test(real) || /^\/\/\?\//.test(real) ? real.slice(4) : real;
  if (/^[/\\]{2}/.test(stripped)) return null;                                          // UNC（\\server\share）
  if (!path.isAbsolute(stripped)) return null;
  if (path.sep === "\\") {
    if (!/^[A-Za-z]:[\\/]/.test(stripped)) return null;
    if (/^[A-Za-z]:[\\/]*$/.test(stripped)) return null;
  }
  return stripped;
}

const defaultRealpath = (p: string): string => fs.realpathSync.native(p);

interface SpawnedChildLike {
  on(event: "error", listener: (err: unknown) => void): unknown;
  on(event: "exit", listener: (code: number | null) => void): unknown;
  unref?: () => void;
  pid?: number;
}
type SpawnLike = (
  command: string,
  args: string[],
  options: { detached: boolean; stdio: "ignore"; windowsHide: boolean; env?: Record<string, string | undefined> },
) => SpawnedChildLike;

export interface AutoHealDeps {
  isWin32?: boolean;
  homedir?: string;
  spawnImpl?: SpawnLike;
  env?: Record<string, string | undefined>;
  moduleDir?: string;
  realpathFn?: (p: string) => string;
  nowFn?: () => number;
}

interface MaintOpts {
  stateDirMaxBytes?: number;
  memoryDirWarnBytes?: number;
  env?: Record<string, string | undefined>;
  moduleDir?: string;
  existsSync?: (p: string) => boolean;
  realpathFn?: (p: string) => string;
}

interface AutoHealDecision {
  shouldRun: boolean;
  dueTo: "state-missing" | "stale" | null;
  scriptPath: string | null;
  suppressedBy: "platform" | "opt-out" | "env" | "cooldown" | null;
}

export interface AutoHealResult {
  triggered: boolean;
  reason?: string;
  scriptPath?: string | null;
  pid?: number | null;
}

function defaultModuleDir(): string {
  try { return path.dirname(fileURLToPath(import.meta.url)); } catch { return ""; }
}

function safeExists(existsFn: (p: string) => boolean, target: string): boolean {
  try { return !!existsFn(target); } catch { return false; }
}

function envAutoHealDisabled(env: Record<string, string | undefined>): boolean {
  return env[AUTO_HEAL_DISABLE_ENV] === "1";
}

// 仓库路径定位：优先 repo-root.txt（install.ps1 / 维护脚本每次运行回写，仓库改名/重下发即刷新），
// 回退插件自身目录的兄弟 scripts/（仓库内直接加载插件时零配置可用）。
// 校验规则：必须本地绝对路径（拒绝相对路径 / UNC / \\?\ 设备前缀）、拼接固定
// scripts/kilo-maintenance.ps1、目标真实存在——repo-root.txt 不携带任何命令或参数（仅目录字符串，
// 且拒绝含换行内容）。
function resolveMaintenanceScript(
  repoRootFile: string, moduleDir: string,
  existsFn: (p: string) => boolean = fs.existsSync,
  realpathFn: (p: string) => string = defaultRealpath,
): string | null {
  const candidates: string[] = [];
  try {
    const raw = fs.readFileSync(repoRootFile, "utf8").trim();
    if (raw && isLocalAbsolutePath(raw) && !/[\r\n]/.test(raw)) {
      candidates.push(path.resolve(raw, "scripts", "kilo-maintenance.ps1"));
    }
  } catch { /* repo-root.txt 不存在/不可读则走下一候选 */ }
  if (moduleDir && isLocalAbsolutePath(moduleDir)) {
    candidates.push(path.resolve(moduleDir, "..", "scripts", "kilo-maintenance.ps1"));
  }
  const shapeOk = (f: string): boolean =>
    path.basename(f).toLowerCase() === "kilo-maintenance.ps1"
    && path.basename(path.dirname(f)).toLowerCase() === "scripts";
  for (const c of candidates) {
    if (!shapeOk(c)) continue;
    if (!safeExists(existsFn, c)) continue;
    const real = canonicalLocalScript(c, realpathFn);
    if (real && shapeOk(real)) return real;
  }
  return null;
}

function readAutoHealLastError(file: string): string | null {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    return typeof j?.lastError === "string" && j.lastError ? j.lastError : null;
  } catch { return null; }
}

function computeAutoHealDecision(
  p: MaintPaths, nowMs: number, isWin32: boolean, opts?: MaintOpts,
): AutoHealDecision {
  const env = opts?.env ?? process.env;
  const existsFn = opts?.existsSync ?? fs.existsSync;
  const base = { dueTo: null as "state-missing" | "stale" | null, scriptPath: null as string | null };
  if (!isWin32) return { shouldRun: false, ...base, suppressedBy: "platform" };
  if (safeExists(existsFn, p.disabledSentinel)) return { shouldRun: false, ...base, suppressedBy: "opt-out" };
  if (envAutoHealDisabled(env)) return { shouldRun: false, ...base, suppressedBy: "env" };

  try {
    const prev = JSON.parse(fs.readFileSync(p.autoHealStateFile, "utf8"));
    const last = Number(prev?.lastAttemptAt);
    const next = Number(prev?.nextRetryAt);
    // 未来时间戳（时钟回拨）不当冷却证据，防永久锁死
    if (Number.isFinite(last) && last <= nowMs + AUTO_HEAL_FUTURE_TOLERANCE_MS && nowMs - last < AUTO_HEAL_COOLDOWN_MS) {
      // 失败标记可带 nextRetryAt（15min 重试窗口）：窗口内仍冷却，窗口过后即使未满 6h 也允许重试；
      // lastAttemptAt 始终保留真实尝试时间（不再倒填），便于排障。
      const nextOk = Number.isFinite(next) && next > last && next - last <= AUTO_HEAL_COOLDOWN_MS;
      if (!nextOk || nowMs < next) return { shouldRun: false, ...base, suppressedBy: "cooldown" };
    }
  } catch { /* 无冷却标记/损坏按未尝试处理 */ }

  let dueTo: "state-missing" | "stale" | null = null;
  let stateRaw: string | null = null;
  try { stateRaw = fs.readFileSync(p.stateFile, "utf8"); } catch { stateRaw = null; }
  if (stateRaw === null) dueTo = "state-missing";
  else {
    const c = Date.parse((/"lastCleanup"\s*:\s*"([^"]+)"/.exec(stateRaw) || [""])[1]);
    const d = Date.parse((/"lastDb"\s*:\s*"([^"]+)"/.exec(stateRaw) || [""])[1]);
    const future = Math.max(c, d) > nowMs + AUTO_HEAL_FUTURE_TOLERANCE_MS;
    if (!Number.isFinite(c) || !Number.isFinite(d) || future || nowMs - Math.min(c, d) >= AUTO_HEAL_DUE_MS) dueTo = "stale";
  }
  if (dueTo === null) return { shouldRun: false, dueTo: null, scriptPath: null, suppressedBy: null };
  const scriptPath = resolveMaintenanceScript(p.repoRootFile, opts?.moduleDir ?? defaultModuleDir(), existsFn, opts?.realpathFn ?? defaultRealpath);
  return { shouldRun: scriptPath !== null, dueTo, scriptPath, suppressedBy: null };
}

function atomicWriteJson(file: string, value: unknown): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value) + "\n", "utf8");
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 忽略清理失败 */ }
    throw e;
  }
}

// 触发补跑：写冷却标记 → 分离 spawn（pwsh.exe 优先，启动失败回退 powershell.exe）→ unref。
// 全程不等待子进程退出（detached + stdio:"ignore" + unref），钩子零阻塞；spawn 失败留 lastError 供文案如实展示。
function runMaintenanceAutoHeal(p: MaintPaths, nowMs: number, deps?: AutoHealDeps): AutoHealResult {
  try {
    const opts: MaintOpts = { env: deps?.env, moduleDir: deps?.moduleDir, realpathFn: deps?.realpathFn };
    const decision = computeAutoHealDecision(p, nowMs, deps?.isWin32 ?? (os.platform() === "win32"), opts);
    if (!decision.shouldRun || !decision.scriptPath) {
      return { triggered: false, reason: decision.suppressedBy ?? (decision.dueTo ? "script-not-found" : "not-due") };
    }
    const scriptPath = decision.scriptPath;
    // pid 一律写 null / 子进程 pid：宿主 process.pid 写进标记会让失败记录冒充「补跑进程仍在跑」。
    const baseRec = { lastAttemptAt: nowMs, pid: null as number | null, reason: decision.dueTo };
    const clock = deps?.nowFn ?? (() => Date.now());
    try { atomicWriteJson(p.autoHealStateFile, baseRec); }
    catch { return { triggered: false, reason: "marker-write-failed" }; }

    const spawnImpl: SpawnLike = deps?.spawnImpl ?? (spawn as unknown as SpawnLike);
    const args = ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", scriptPath, "-AutoIfDue"];
    // 子进程必须与本次决策使用同一状态根：显式传 env（注入 env 优先于宿主 env）并钉住
    // KILO_MAINT_STATE_HOME。否则「插件按注入/归一化状态根决策、子进程按继承 env 落真实 $HOME」
    // 会让冷却标记与 ps1 状态错位（空转补跑），沙箱化测试也可能把锚点/状态写进真实用户目录。
    const baseEnv = (deps?.env ?? process.env) as Record<string, string | undefined>;
    const childEnv: Record<string, string | undefined> = { ...baseEnv };
    const pinned = p.stateRoot && isLocalAbsolutePath(p.stateRoot)
      ? p.stateRoot
      : normalizeStateHome(baseEnv[MAINT_STATE_HOME_ENV]);
    if (pinned) childEnv[MAINT_STATE_HOME_ENV] = pinned;
    const spawnOpts: { detached: boolean; stdio: "ignore"; windowsHide: boolean; env?: Record<string, string | undefined> } =
      { detached: true, stdio: "ignore", windowsHide: true, env: childEnv };
    const recordError = (err: unknown) => {
      try {
        const msg = String((err as Error)?.message ?? err).slice(0, 200);
        // 失败标记：pid 显式 null（不写宿主 pid 冒充子进程）；lastAttemptAt 保留真实尝试时间，
        // nextRetryAt 锚定「失败被观测到的时刻」+15min（长时间运行后才失败的场景不会把重试点倒填到过去）。
        // 文案据 lastError 如实说明失败而非「已接管」。
        atomicWriteJson(p.autoHealStateFile, {
          ...baseRec,
          lastError: msg,
          nextRetryAt: clock() + AUTO_HEAL_FAIL_RETRY_MS,
        });
      } catch { /* 状态回写失败不影响主流程 */ }
    };

    let lastSpawnError: unknown = null;
    const launch = (exe: string, allowFallback: boolean): SpawnedChildLike | null => {
      lastSpawnError = null; // 每次尝试独立：避免异步 error 分支记录上一轮的陈旧错误
      let child: SpawnedChildLike;
      try { child = spawnImpl(exe, args, spawnOpts); }
      catch (err) {
        lastSpawnError = err;
        if (allowFallback) return launch("powershell.exe", false);
        return null;
      }
      // settled 按单次 launch 隔离：error 与 exit 互斥只消费一次；首解释器回退后其迟到的 error/exit 不再覆盖回退子进程。
      let settled = false;
      try {
        child.on("error", (err) => {
          if (settled) return;
          settled = true;
          if (allowFallback) {
            // 首个解释器只回退一次；回退同步失败也必须落 lastError（否则文案谎称已接管）。
            if (!launch("powershell.exe", false)) recordError(lastSpawnError ?? err);
            return;
          }
          recordError(err);
        });
      } catch { /* 监听失败不影响主流程 */ }
      try {
        // 脚本本身跑起来但维护失败（ps1 exit 1）不会触发 spawn 的 error 事件，只会发 exit；
        // detached + unref + stdio:"ignore" 下挂 exit 监听不会 ref 子进程句柄、不阻塞宿主退出。
        child.on("exit", (code) => {
          if (settled) return;
          settled = true;
          if (code === 0) {
            try { atomicWriteJson(p.autoHealStateFile, { ...baseRec, pid: null, lastOkAt: clock() }); } catch { /* 回写失败忽略 */ }
            return;
          }
          recordError(new Error(`维护脚本退出码 ${code === null ? "null（信号终止）" : code}`));
        });
      } catch { /* 监听失败不影响主流程 */ }
      try { if (typeof child.unref === "function") child.unref(); } catch { /* 忽略 unref 异常 */ }
      // 成功拉起即刷新标记并清除旧的 lastError（含 pwsh 失败回退成功、上轮失败本轮成功的场景）
      try { atomicWriteJson(p.autoHealStateFile, { ...baseRec, pid: typeof child.pid === "number" ? child.pid : null }); } catch { /* 已写基础冷却标记 */ }
      return child;
    };

    const child = launch("pwsh.exe", true);
    if (!child) { recordError(lastSpawnError); return { triggered: false, reason: "spawn-failed", scriptPath }; }
    return { triggered: true, scriptPath, pid: typeof child.pid === "number" ? child.pid : null };
  } catch {
    return { triggered: false, reason: "error" };
  }
}

function computeMaintReasons(
  p: MaintPaths, nowMs: number, isWin32: boolean,
  opts?: MaintOpts,
): string[] {
  const reasons: string[] = [];
  try {
    // stats 提前读：POSIX 的活性证据与后面的速率/收敛判定共用同一次磁盘读。
    const stats = readStatsFile(p.statsFile);
    const statsHistory = readStatsHistory(p.statsHistoryFile);
    // ── 维护活性主证据（按平台分流，2026-11-05 第五轮修）──
    // win32：state.json 由 kilo-maintenance.ps1（登录自启 + 每日计划任务）写，是最直接的活性证据。
    // POSIX：state.json 没有任何写入者（kilo-maintenance.ps1 不能跑），拿它当证据会**恒报
    // 「维护尚未跑过」**，且原文案承诺的「登录自启/每日任务自动补跑」在 POSIX 根本不存在——
    // 假告警 + 虚假承诺。POSIX 唯一由维护自身产出的证据是 db-maintain.sh 每轮写的 db-stats.txt。
    // error.log 的「已被后续成功维护覆盖」判定需要 state 时间戳，先在外层声明。
    let lastCleanupMs = NaN;
    let lastDbMs = NaN;
    const disabled = (() => { try { fs.accessSync(p.disabledSentinel); return true; } catch { return false; } })();
    if (isWin32) {
      const env = opts?.env ?? process.env;
      const autoHealOn = !envAutoHealDisabled(env) && !disabled;
      const existsFn = opts?.existsSync ?? fs.existsSync;
      // 仅在确有 state 告警时才解析脚本路径，健康路径零额外 IO
      let scriptFound = false;
      const autoHealDesc = (): string => {
        if (!autoHealOn) return envAutoHealDisabled(env)
          ? `心跳自动补跑已被 ${AUTO_HEAL_DISABLE_ENV} 禁用，不会自动补跑`
          : "opt-out 哨兵生效，心跳自动补跑已禁用";
        scriptFound = resolveMaintenanceScript(p.repoRootFile, opts?.moduleDir ?? defaultModuleDir(), existsFn, opts?.realpathFn ?? defaultRealpath) !== null;
        if (!scriptFound) return "未定位到维护脚本、自动补跑未能触发（重跑仓库 install.ps1 可刷新路径）";
        const lastErr = readAutoHealLastError(p.autoHealStateFile);
        return lastErr
          ? `上次自动补跑失败（${lastErr}），15min 后重试`
          : "心跳已接管后台自动补跑，不再依赖下次登录";
      };
      let stateRaw: string | null = null;
      try { stateRaw = fs.readFileSync(p.stateFile, "utf8"); } catch { stateRaw = null; }
      // 与 computeAutoHealDecision 同口径的「到期」判定（含未来时间戳/缺时间戳），用于补跑失败可见性：
      // 旧版只在 >7 天 stale 或 state 缺失/缺时间戳时带出 autoHealDesc，导致 24h–7d 窗口内自动补跑
      // 连续失败（lastError）或未定位到脚本完全静默——恰恰是自动补跑最该起作用的窗口。
      let stateDue = false;
      let stateWarned = false;
      if (stateRaw === null) {
        stateDue = true;
        stateWarned = true;
        reasons.push(`state.json 不存在——维护尚未跑过；自动补跑状态=${autoHealDesc()}（持续超 24 小时未恢复请查看 -Status）`);
      } else {
        const lastCleanup = Date.parse((/"lastCleanup"\s*:\s*"([^"]+)"/.exec(stateRaw) || [""])[1]);
        const lastDb = Date.parse((/"lastDb"\s*:\s*"([^"]+)"/.exec(stateRaw) || [""])[1]);
        lastCleanupMs = lastCleanup;
        lastDbMs = lastDb;
        const finiteBoth = !Number.isNaN(lastCleanup) && !Number.isNaN(lastDb);
        const futureAny = isFutureTs(lastCleanup, nowMs) || isFutureTs(lastDb, nowMs);
        stateDue = !finiteBoth || futureAny || nowMs - Math.min(lastCleanup, lastDb) >= AUTO_HEAL_DUE_MS;
        let futureReported = false;
        for (const [k, t] of [["清理", lastCleanup], ["DB 瘦身", lastDb]] as const) {
          if (Number.isNaN(t)) {
            stateWarned = true;
            reasons.push(`state.json 缺 ${k} 时间戳（维护注册后未完整跑过；${autoHealDesc()}）`);
            break;
          }
          if (isFutureTs(t, nowMs)) {
            stateWarned = true;
            if (!futureReported) {
              futureReported = true;
              reasons.push(`state.json 时间戳晚于当前时钟（时钟异常或异机拷贝），维护活性无法确认（${autoHealDesc()}；持续超 24 小时未恢复请查看 -Status）`);
            }
            continue;
          }
          if (nowMs - t > STALE_DAYS * 86400 * 1000) {
            stateWarned = true;
            reasons.push(`${k}已 ${Math.floor((nowMs - t) / 86400000)} 天没跑（${autoHealDesc()}；持续超 24 小时未恢复请查看 -Status）`);
          }
        }
      }
      if (stateDue && !stateWarned && autoHealOn) {
        scriptFound = resolveMaintenanceScript(p.repoRootFile, opts?.moduleDir ?? defaultModuleDir(), existsFn, opts?.realpathFn ?? defaultRealpath) !== null;
        if (!scriptFound) {
          reasons.push("维护已超 24 小时未完成（到期未补跑），且未定位到维护脚本、自动补跑未能触发（重跑仓库 install.ps1 可刷新路径）");
        } else {
          const lastErr = readAutoHealLastError(p.autoHealStateFile);
          if (lastErr) {
            reasons.push(`维护已超 24 小时未完成（到期未补跑），且上次自动补跑失败（${lastErr}），15min 后重试；持续失败请查看 -Status`);
          }
        }
      }
    } else {
      const at = Date.parse(stats?.updatedAt ?? "");
      if (stats === null) {
        reasons.push("db-maintain.sh 从未运行（无 db-stats.txt）——POSIX 无登录自启/计划任务，需用 cron 或 systemd timer 每日调度（一次性配置）");
      } else if (Number.isNaN(at)) {
        reasons.push("db-stats.txt 缺 updatedAt（db-maintain.sh 未完整跑过）");
      } else if (nowMs - at > STALE_DAYS * 86400 * 1000) {
        reasons.push(`db-maintain.sh 已 ${Math.floor((nowMs - at) / 86400000)} 天未运行——POSIX 需 cron 或 systemd timer 每日调度（一次性配置）`);
      }
    }

    // ── error.log：48h 内有失败 ──
    // 2026-11-12：已修复的历史错误不再反复告警。判据=「清理」与「DB 瘦身」**两边**的最后成功
    // 时间都晚于 error.log mtime（state.json 仅在 rc=0 后写入），说明该错误已被后续成功维护覆盖；
    // 取 min 而非 max：任一侧未成功（如 cleanup 失败但 db 成功）仍保留告警，防漏报。
    // state 缺失/时间戳非法时 resolvedMs=NaN → 不抑制，维持原有 48h 告警。
    const errEvidenceMs = newestErrorEvidenceMs(p.errorLog, nowMs);
    if (errEvidenceMs !== null) {
      // 未来时间戳（时钟回拨/格式异常）绝不能当覆盖证据——否则会永久静默真实新错。
      // 允许 5 分钟时钟抖动（NTP 校正），超出即按「无有效证据」处理。
      const known = (t: number) => !Number.isNaN(t) && t <= nowMs + 5 * 60 * 1000;
      const resolvedMs = (known(lastCleanupMs) && known(lastDbMs))
        ? Math.min(lastCleanupMs, lastDbMs) : NaN;
      if (!(resolvedMs > errEvidenceMs)) {
        reasons.push(`error.log ${STALE_ERROR_HOURS}h 内有报错（含轮转副本；看 ${p.errorLog} 尾部）`);
      }
    }

    // ── 引导死锁 flag 闭环状态 ──
    let flagContent: string | null = null;
    try { flagContent = fs.readFileSync(p.flagFile, "utf8"); } catch { flagContent = null; }
    const lnkExists = (() => { try { fs.accessSync(p.bootstrapLnk); return true; } catch { return false; } })();
    if (flagContent !== null) {
      if (!isWin32) {
        reasons.push("auto_vacuum≠2 引导死锁（vacuum-needed.flag）：POSIX 无登录自愈，需手动关闭 Kilo 后跑 db-maintain.sh 离线 VACUUM");
      } else if (disabled) {
        reasons.push("引导死锁但自愈被禁用（vacuum-bootstrap.disabled）——需手动 -VacuumNow 或删哨兵恢复自愈");
      } else {
        // vacuum-boot.log 是唯一区分「环境阻断」与「排队重试」的机器可读证据：
        // sqlite3 缺失/磁盘不足/EFS 时重启多少次都不会自愈，不能说「重启即可修复」。
        const outcome = readVacuumBootOutcome(p.vacuumBootLog);
        const sinceRaw = (/^unresolvedSince=(.+)$/m.exec(flagContent) || [])[1];
        const sinceMs = sinceRaw ? Date.parse(sinceRaw.trim()) : Number.NaN;
        const stale = !Number.isNaN(sinceMs) && nowMs - sinceMs > BOOTSTRAP_STALE_DAYS * 86400 * 1000;
        if (!lnkExists) {
          const canAutoHeal = isWin32 && !disabled && !envAutoHealDisabled(opts?.env ?? process.env)
            && resolveMaintenanceScript(p.repoRootFile, opts?.moduleDir ?? defaultModuleDir(), opts?.existsSync ?? fs.existsSync) !== null;
          reasons.push(canAutoHeal
            ? "引导死锁但登录自愈快捷方式缺失——心跳自动补跑触发维护时会自动补装"
            : "引导死锁但登录自愈快捷方式缺失且自动补跑不可用——无法保证自动补装");
        }
        if (outcome.kind === "blocked") {
          reasons.push(`引导死锁自愈被阻断：${outcome.detail}——需先修复该环境问题；修复后下次登录自动重试（不是重启能解决的）`);
        } else if (outcome.kind === "failed") {
          reasons.push(`引导死锁自愈上次执行失败/超时：${outcome.detail}（vacuum-boot.log）——下次登录自动重试，连续失败请查看该日志`);
        } else if (stale && !lnkExists) {
          reasons.push(`自愈补装已 ${Math.floor((nowMs - sinceMs) / 86400000)} 天仍未完成（快捷方式仍缺失）——检查 vacuum-boot.log 的 sqlite3/Startup 权限证据，不能只等下次登录`);
        } else if (stale) {
          reasons.push(`自愈排队 ${Math.floor((nowMs - sinceMs) / 86400000)} 天仍未完成——重启电脑即可自动修复（重启≠关机：Fast Startup 下关机不触发自愈）`);
        }
        // ≤3 天且已有 lnk：自愈已排队且会自己重试，静默
      }
    }

    // ── db-stats.txt 速率/收敛判定（取代裸尺寸告警；stats 已在活性证据处读过一次）──
    if (stats !== null) {
        const at = Date.parse(stats.updatedAt ?? "");
        const futureStats = isFutureTs(at, nowMs);
        // 未来时间戳不再被当 fresh（负龄 <= 7 天）：否则 POSIX 活性/失败状态/增长与回收判定全部
        // 静默失效（win32 auto-heal 被禁用或 POSIX 无补跑时永久无告警）。显式告警并跳过可信判定。
        if (futureStats) {
          reasons.push("db-stats.txt 时间戳晚于当前时钟（时钟异常或异机拷贝）——db-maintain.sh 活性与速率判定无法确认，请检查系统时间与维护状态目录");
        }
        const fresh = !Number.isNaN(at) && !futureStats && nowMs - at <= STATS_FRESH_MS;
        if (fresh) {
          // 基线优先取持久历史中 ≥24h 前的最近快照（v4）：一天多次维护时相邻 prev 只隔
          // 数小时，旧 days>=1 门槛会让告警永不触发；无历史时 pickGrowthBaseline 回退旧口径。
          const baseline = pickGrowthBaseline(stats, statsHistory);
          const perDay = growthPerDay(stats, baseline);
          if (perDay !== null && perDay > GROW_WARN_BYTES_PER_DAY) {
            reasons.push(`DB 日增 ${(perDay / 1024 ** 3).toFixed(1)}GB 超回收上限 2GB/天——需要 reclaim-intent 提升增量回收趟数（维护时校验 24h 新鲜度）；持续偏高请减小 --days 保留期`);
          }
          const curFree = num(stats.freeBytes);
          // null 表示该轮 PRAGMA 失败，不能拿它当空闲页基线；增长基线与空闲页基线分开选，
          // 否则最新 null 会掩盖更早「连续 ≥2GB 未收敛」的有效证据。
          const freeBaseline = pickGrowthBaseline(stats, statsHistory.filter((e) => Number.isFinite(e.freeBytes)));
          const baseFree = freeBaseline ? freeBaseline.freeBytes : Number.NaN;
          if (!Number.isNaN(curFree) && !Number.isNaN(baseFree) && curFree >= FREE_STALL_BYTES && baseFree >= FREE_STALL_BYTES) {
            reasons.push(`空闲页连续多轮 ≥2GB 未收敛——维护会自动重试增量回收；连续 3 天不收敛再查看 -DbStatus`);
          }
          // 失败状态（v4）：db-maintain.sh 失败时仍会刷新 updatedAt（活性证据），但
          // lastResult=failed 让 POSIX 心跳不再把「跑了但失败」当健康。
          if (String(stats.lastResult ?? "").toLowerCase() === "failed") {
            const streak = num(stats.failStreak);
            const failedAt = Date.parse(stats.failedAt ?? "");
            const when = Number.isNaN(failedAt) ? "" : `（最近 ${new Date(failedAt).toISOString().slice(0, 16).replace("T", " ")} UTC）`;
            reasons.push(`最近一次 db-maintain.sh 执行失败${streak > 0 ? `（连续 ${streak} 次）` : ""}${when}——本次维护未成功完成；查看维护日志定位（若为 integrity 校验失败，库可能已损坏），修复后重跑`);
          }
          // 仅在实际需要引导时告警（2026-12-10 防误报）：auto_vacuum≠2 本身不是病——
          // writers=0 且空闲占比未达阈值时，库处于健康的“暂不需要转换”状态，旧版会误报。
          const av = num(stats.autoVacuum);
          const writersActive = num(stats.writers) > 0;
          const freePct = num(stats.freePct);
          const conversionDue = !Number.isNaN(freePct) && freePct >= VACUUM_MIN_PCT_DEFAULT;
          if (!Number.isNaN(av) && av !== 2 && flagContent === null && (writersActive || conversionDue)) {
            const why = writersActive
              ? `有 ${num(stats.writers)} 个 kilo 写者`
              : `空闲页占比 ${freePct}% ≥ ${VACUUM_MIN_PCT_DEFAULT}%`;
            reasons.push(`stats 显示 auto_vacuum≠2 且仍需引导（${why}），但引导 flag 不在（db-maintain.sh 版本旧或 flag 写失败）——下次维护会自动写 flag/完成转换，无需手动`);
          }
        }
    }

    // ── 状态目录体量（MoA P0-3）：日志只增不删=新的泄漏面；正常 <10MB，超限=轮转/卫生失效 ──
    try {
      const dir = path.dirname(p.stateFile);
      let total = 0;
      for (const f of fs.readdirSync(dir)) {
        try { total += fs.statSync(path.join(dir, f)).size; } catch { }
      }
      const maxBytes = opts?.stateDirMaxBytes ?? STATE_DIR_MAX_BYTES;
      if (total > maxBytes) {
        reasons.push(`维护状态目录 ${(total / 1024 ** 2).toFixed(0)}MB 超上限（日志轮转/卫生失效？——kilo-maintenance.ps1 -Status 查看）`);
      }
    } catch { /* 目录不存在=零体量，健康 */ }
    // ── 无损记忆归档体量：只报告不回收（用户要求不丢记忆），防止长期增长失去可见性 ──
    const memoryBytes = directoryBytes(p.memoryDir);
    const memoryMax = opts?.memoryDirWarnBytes ?? MEMORY_DIR_WARN_BYTES;
    if (memoryBytes > memoryMax) {
      reasons.push(`项目记忆目录 ${(memoryBytes / 1024 ** 2).toFixed(0)}MB 超 ${Math.floor(memoryMax / 1024 ** 2)}MB——无损归档持续增长；不自动删除，请检查归档体量与检索性能`);
    }
  } catch {
    return []; // never-throw：心跳自身故障一律静默
  }
  return reasons;
}

// 按机器环境解析真实路径（db-maintain.sh / kilo-maintenance.ps1 共用的同一口径）
// stateHome 仅覆盖**维护状态根**（与 ps1 的 $StateHome 同义）；memoryDir 始终按真实 homedir。
function maintPathsFor(homedir: string, stateHome?: string): MaintPaths {
  const base = typeof stateHome === "string" && stateHome.trim() ? stateHome : homedir;
  const dir = path.join(base, ".local", "state", "kilo", "maintenance");
  // kilo-maintenance.ps1 用 [Environment]::GetFolderPath('Startup') 安装并回写真实路径。
  // roaming/重定向环境下不能再从 homedir 机械拼 AppData/Roaming，否则永远误报缺链。
  let bootstrapLnk = path.join(homedir, "AppData", "Roaming", "Microsoft", "Windows",
    "Start Menu", "Programs", "Startup", "kilo-vacuum-bootstrap.lnk");
  try {
    const startup = fs.readFileSync(path.join(dir, "startup-path.txt"), "utf8").trim();
    if (startup && path.isAbsolute(startup)) bootstrapLnk = path.join(startup, "kilo-vacuum-bootstrap.lnk");
  } catch { /* 旧安装/无证据时使用兼容默认路径 */ }
  return {
    stateFile: path.join(dir, "state.json"),
    errorLog: path.join(dir, "error.log"),
    flagFile: path.join(dir, "vacuum-needed.flag"),
    bootstrapLnk,
    disabledSentinel: path.join(dir, "vacuum-bootstrap.disabled"),
    statsFile: path.join(dir, "db-stats.txt"),
    statsHistoryFile: path.join(dir, "db-stats-history.jsonl"),
    intentFile: path.join(dir, "reclaim-intent.json"),
    vacuumBootLog: path.join(dir, "vacuum-boot.log"),
    memoryDir: path.join(homedir, ".local", "share", "kilo", "memory"),
    repoRootFile: path.join(dir, "repo-root.txt"),
    autoHealStateFile: path.join(dir, "heartbeat-autoheal.json"),
    stateRoot: base,
  };
}

// ── 告警缓存（2026-11-05 v3 重写）──────────────────────────────────────
// v2 两个生产级缺陷：① `until` 只写不读 → TTL 名存实亡，session.created 时算的文案可能数小时后
// 才注入（早已修复也照告），且创建后才出现的故障本会话永不告警；② `warned` Map 只在 todowrite
// 后 delete，无 todowrite 的会话条目永久驻留 → 常驻 serve 进程里随会话数无界增长。
// v3 语义：refresh 只负责「到期重估 + GC」，consume 才负责「TTL 节流 + 标记已投递」——
// 分离后任意工具调用都能安全刷新缓存，不会把未注入的告警标记成已投递（吞告警）。
export interface WarnEntry {
  text: string | null;   // 当前告警文案；null=健康（负缓存）
  recheckAt: number;     // 到期必须重估（陈旧文案绝不复用）
  notifyAfter: number;   // 同会话重复告警节流锚点
  seen: number;          // 最近活动时间（GC/淘汰依据）
  delivered: boolean;    // 本会话是否已通过任一通道展示过告警（idle 兜底只看这个）
}
export type WarnCache = Map<string, WarnEntry>;

// GC：24h 无活动删除；超容量淘汰最久未活动。每次 refresh 顺带执行，O(n) 且 n≤128。
function gcWarnCache(cache: WarnCache, now: number): void {
  for (const [k, e] of cache) if (now - e.seen > WARN_CACHE_KEEP_MS) cache.delete(k);
  while (cache.size > WARN_CACHE_MAX) {
    let oldestKey: string | null = null;
    let oldest = Infinity;
    for (const [k, e] of cache) if (e.seen < oldest) { oldest = e.seen; oldestKey = k; }
    if (oldestKey === null) break;
    cache.delete(oldestKey);
  }
}

// 重估（不消费）：recheckAt 到期才真的扫盘，健康同样写负缓存——每次工具调用调本函数是廉价的。
function refreshWarning(cache: WarnCache, sid: string, now: number, recompute: () => string | null): void {
  gcWarnCache(cache, now);
  const prev = cache.get(sid);
  if (prev && now < prev.recheckAt) { prev.seen = now; return; }
  const text = recompute(); // 已恢复健康 → text=null，陈旧告警随之丢弃
  // 文案变化 = 故障集合变化（旧故障修复/出现新故障）。若沿用旧 notifyAfter/delivered，
  // 新故障会在旧告警的 30min TTL 内被静默（idle 兜底尤其明显）。变化时重置节流与投递
  // 标记，让新故障立即可见；文案不变仍按 TTL 抑制重复提醒。
  const changed = text !== (prev?.text ?? null);
  cache.set(sid, {
    text,
    recheckAt: now + WARN_RECHECK_MS,
    notifyAfter: changed ? 0 : (prev?.notifyAfter ?? 0),
    seen: now,
    delivered: changed ? false : (prev?.delivered ?? false),
  });
  gcWarnCache(cache, now); // 插入后再收一次：容量上限即时成立，不留「等到下次 refresh 才淘汰」窗口
}

// 消费（仅在真正把文案注入对话时调用）：TTL 内返回 null；成功取出即推进节流并标记已投递。
function consumeWarning(cache: WarnCache, sid: string, now: number): string | null {
  const e = cache.get(sid);
  if (!e || !e.text || now < e.notifyAfter) return null;
  e.notifyAfter = now + WARN_TTL_MS;
  e.delivered = true;
  e.seen = now;
  return e.text;
}

type HeartbeatCtx = { session?: { id?: string }; log?: unknown } & Record<string, unknown>;

// 内部可注入工厂（仅经 _export 暴露给离线测试）；默认导出的 maintenanceHeartbeat 传空依赖走生产路径。
const createHeartbeatPlugin = async (ctx: HeartbeatCtx, deps?: AutoHealDeps) => {
  const cache: WarnCache = new Map();
  const TAG = "[maintenance-heartbeat]";
  const platformWin32 = os.platform() === "win32";
  const isWin32 = deps?.isWin32 ?? platformWin32;
  const homeDir = () => deps?.homedir ?? os.homedir();
  const stateHomeOf = (): string | undefined =>
    normalizeStateHome((deps?.env ?? process.env)[MAINT_STATE_HOME_ENV]);
  const paths = () => maintPathsFor(homeDir(), stateHomeOf());
  // idle 兜底通道（同 quality-gate 出口门禁的 client.session.promptAsync）；无 client 时该通道
  // 静默关闭（fail-open），todowrite 通道不受影响。
  const client = (ctx as { client?: { session?: { promptAsync?: unknown; get?: unknown } } })?.client;

  const currentWarning = (now: number): string | null => {
    try {
      const reasons = computeMaintReasons(paths(), now, isWin32, { env: deps?.env, moduleDir: deps?.moduleDir, realpathFn: deps?.realpathFn });
      if (reasons.length === 0) return null;
      return `${TAG} ⚠️ 维护链路需要关注：${reasons.join("；")}。详情：${isWin32 ? "scripts/kilo-maintenance.ps1 -Status" : "scripts/db-maintain.sh --status"}`;
    } catch (e) {
      // 扫描失败≠健康：留一条可观测日志（refresh 有 recheckAt 节流，不会刷屏），仍 fail-open 不阻断会话
      try { console.error(`${TAG} 维护证据扫描失败，本次按健康处理（fail-open）：${String((e as Error)?.message ?? e)}`); } catch { /* 日志失败不影响主流程 */ }
      return null;
    }
  };

  // 意图下发（MoA P0-4）：证据=「日增超回收上限」。声明式白名单 {issuedAt, rounds}，原子
  // tmp+rename；已有未消费意图不覆盖（db-maintain.sh 单次消费，防多会话并发重写）。
  // 绝不携带路径/命令；消费侧硬夹 20..40 + 24h 新鲜度——伪造文件最坏效果=多耗 IO。
  // v4：growth 判定改用持久历史基线（与 computeMaintReasons 同口径）。
  const maybeWriteReclaimIntent = (now: number) => {
    try {
      const p = paths();
      const intent = computeReclaimIntent(
        readStatsFile(p.statsFile), now, readStatsHistory(p.statsHistoryFile));
      if (!intent) return;
      try {
        const old = JSON.parse(fs.readFileSync(p.intentFile, "utf8"));
        const issued = Date.parse(String(old?.issuedAt ?? ""));
        if (Number.isFinite(issued) && now - issued <= 86400000 && now - issued >= 0) return;
      } catch { /* 缺失/过期/损坏则刷新 */ }
      const tmp = `${p.intentFile}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
      try {
        fs.writeFileSync(tmp, JSON.stringify({ issuedAt: new Date(now).toISOString(), rounds: intent.rounds }) + "\n");
        fs.renameSync(tmp, p.intentFile);
      } catch (e) {
        try { fs.unlinkSync(tmp); } catch { /* 清理失败不覆盖原错误 */ }
        throw e;
      }
    } catch { /* never-throw */ }
  };

  // 所有重估路径统一入口（v4，查漏 #12）：告警文案声称「已下发 reclaim-intent」，
  // 旧版只在 session.created 真正写文件——tool/idle 路径先出现增长告警时是空头承诺。
  // 现在任何一次重估都先尝试下发意图；失败静默（never-throw）。
  // 自动补跑下发：与 evaluateShared 同窗口节流（5 分钟）+ 落盘冷却标记（6 小时）双保险，
  // 多窗口/多会话并发不会叠加拉起子进程（ps1 侧另有 run.lock 与 Test-Due 幂等）。
  const maybeTriggerAutoHeal = (now: number) => {
    try {
      const r = runMaintenanceAutoHeal(paths(), now, deps);
      if (r.triggered) {
        try { console.error(`${TAG} 已触发后台自动补跑（kilo-maintenance.ps1 -AutoIfDue，pid=${r.pid ?? "?"}）`); } catch { /* 忽略 */ }
      }
    } catch { /* never-throw */ }
  };

  const evaluate = (now: number): string | null => {
    maybeWriteReclaimIntent(now);
    maybeTriggerAutoHeal(now);
    return currentWarning(now);
  };
  // 2026-12-24 进程级共享重估：磁盘状态是机器级的，旧版每会话各自扫盘（后台子代理/批量
  // 会话创建时重复读日志、readdir、递归 stat）。同进程共享 WARN_RECHECK_MS 窗口内的重估
  // 结果；各会话条目只保留文案变化判定与投递/节流状态。
  let sharedEval: { recheckAt: number; text: string | null } = { recheckAt: 0, text: null };
  const evaluateShared = (now: number): string | null => {
    if (now < sharedEval.recheckAt) return sharedEval.text;
    const text = evaluate(now);
    sharedEval = { recheckAt: now + WARN_RECHECK_MS, text };
    return text;
  };

  // 事件形态（2026-11-05 v3 修的 P0 死链）：Kilo 分发的是 `{ event: { id, type, properties } }`，
  // properties.sessionID / properties.info.id 携带会话 id（memory-bootstrap、memory-store、
  // quality-gate 三处一致）。v2 误用 `ev.name` + `ev.sessionID` → session.created 分支恒不触发、
  // 缓存永远为空，整个插件在生产中静默失效。这里以 type/properties 为准，旧形态仅作兜底兼容。
  const parseEvent = (input: unknown): { type: string; sid: string } | null => {
    const ev = (input as { event?: Record<string, unknown> })?.event;
    if (!ev) return null;
    const props = ev.properties as Record<string, unknown> | undefined;
    const info = props?.info as Record<string, unknown> | undefined;
    const type = String(ev.type ?? ev.name ?? "");
    const sidRaw = props?.sessionID ?? info?.id ?? ev.sessionID;
    if (!type || !sidRaw) return null;
    return { type, sid: String(sidRaw) };
  };

  return {
    event: async (input: unknown) => {
      try {
        const ev = parseEvent(input);
        if (!ev) return;
        if (ev.type === "session.created") {
          refreshWarning(cache, ev.sid, Date.now(), () => evaluateShared(Date.now()));
          return;
        }
        if (ev.type === "session.idle") {
          // 维护告警只进主会话；task 子会话收到合成 user 消息会额外起模型回合并污染结果。
          // 同一次 session.get 顺带取会话行作为 noReply 钉扎源（agent/model/variant）。
          const getSession = client?.session?.get;
          let sgRow: Record<string, unknown> | null = null;
          if (typeof getSession === "function") {
            let timer: ReturnType<typeof setTimeout> | null = null;
            try {
              const timeout = new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error("session.get timeout(5s)")), 5000);
              });
              const sg = await Promise.race([
                (getSession as (a: unknown) => Promise<unknown>).call(client.session, { path: { id: ev.sid } }),
                timeout,
              ]);
              const raw = (sg as { data?: Record<string, unknown> } | null)?.data ?? sg;
              sgRow = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
              const parentID = String((sg as { data?: { parentID?: string }; parentID?: string })?.data?.parentID
                ?? (sg as { parentID?: string })?.parentID ?? "");
              if (parentID) return;
            } catch { return; /* 无法排除子会话时不注入 */ }
            finally { if (timer) clearTimeout(timer); }
          }
          // 兜底通道：从不用 todowrite 的会话（纯问答/闲聊）也要能看到告警。
          // 必须先 refresh 再判断 delivered：文案变化（新故障）会在 refresh 里重置投递标记；
          // 旧顺序“delivered 就先 return”会让新故障在旧告警 TTL 内永远看不到。
          const promptAsync = client?.session?.promptAsync;
          // 无注入通道就直接返回，绝不 consume——否则告警被标记成已投递却没人看到（吞告警）。
          if (typeof promptAsync !== "function") return;
          refreshWarning(cache, ev.sid, Date.now(), () => evaluateShared(Date.now()));
          const entry = cache.get(ev.sid);
          if (!entry?.text || entry.delivered) return;
          const text = consumeWarning(cache, ev.sid, Date.now());
          if (!text) return;
          try {
            // 会话钉扎：noReply 仍会走 SessionPrompt.prepare 的 setAgentModel——不传 agent/model
            // 会把非默认模型的会话覆盖成 agent.code 默认模型；不传 variant（会话模型==agent
            // 默认模型时）会把 default 档翻成 agent 默认档。两者均已用 7.10.0 探针实测复现。
            const pin = promptPinOf(sgRow);
            await (promptAsync as (a: unknown) => Promise<unknown>).call(client.session, {
              path: { id: ev.sid },
              body: {
                // noReply：告警仅落库供下一轮模型阅读，不在 idle 白跑一次模型回合
                noReply: true,
                ...pin,
                parts: [{ type: "text", text: `${text}\n（为维护链路自动巡检结果，无需回复；如已知晓可忽略）` }],
                messageID: `msg_maintenance_heartbeat_${ev.sid}_${Date.now().toString(36)}`,
              },
            });
          } catch {
            // 发送失败回滚投递标记与节流锚点：todowrite 通道/下次 idle 仍可补发，不丢告警。
            const e = cache.get(ev.sid);
            if (e) { e.delivered = false; e.notifyAfter = 0; }
          }
        }
      } catch { /* never-throw */ }
    },
    // 宿主契约（与 quality-gate 一致）：tool.execute.after(input, output)，结果文本挂在
    // 第二个参数的 output.output；旧版只读 input.output.output → 生产环境恒不注入（死通道）。
    // 仍兼容单参数旧调用形态（测试/旧宿主），避免一次升级把注入通道完全关死。
    "tool.execute.after": async (
      input: { tool?: string; sessionID?: string; output?: { output?: string } },
      output?: { output?: string },
    ) => {
      try {
        if (!input?.sessionID) return;
        const sid = String(input.sessionID);
        // 每次工具调用都刷新（负缓存保证 5 分钟内零 IO）：创建之后才出现的故障也能被发现，
        // 且缓存文案永远新鲜。注意 refresh 不消费——只有真正注入时才 consume。
        refreshWarning(cache, sid, Date.now(), () => evaluateShared(Date.now()));
        if (input.tool !== "todowrite") return;
        const carrier = (output && typeof output === "object" && typeof output.output === "string")
          ? output
          : (input.output && typeof input.output === "object" && typeof input.output.output === "string"
            ? input.output : null);
        if (!carrier) return; // 无可注入载体：不消费，留给下一次
        const text = consumeWarning(cache, sid, Date.now());
        if (!text) return;
        carrier.output = `${carrier.output}\n\n${text}`;
      } catch { /* never-throw */ }
    },
  };
};

// 插件工厂（Kilo 加载器调用；单导出函数契约）
export const maintenanceHeartbeat = async (ctx: HeartbeatCtx) => createHeartbeatPlugin(ctx);

// ── 测试出口（命名空间对象无 server 属性，加载器会跳过；仅供 scripts/test-maintenance-heartbeat.mjs）──
export const _export = {
  computeMaintReasons, maintPathsFor, readStatsFile, computeReclaimIntent,
  parseStatsHistory, readStatsHistory, pickGrowthBaseline, growthPerDay,
  readVacuumBootOutcome, newestErrorEvidenceMs,
  gcWarnCache, refreshWarning, consumeWarning,
  resolveMaintenanceScript, canonicalLocalScript, normalizeStateHome, computeAutoHealDecision, runMaintenanceAutoHeal,
  createHeartbeatPlugin,
  STALE_DAYS, STALE_ERROR_HOURS, BOOTSTRAP_STALE_DAYS,
  GROW_WARN_BYTES_PER_DAY, FREE_STALL_BYTES, VACUUM_MIN_PCT_DEFAULT, STATS_FRESH_MS,
  RECLAIM_BOOST_ROUNDS, STATE_DIR_MAX_BYTES, MEMORY_DIR_WARN_BYTES,
  AUTO_HEAL_DUE_MS, AUTO_HEAL_COOLDOWN_MS, AUTO_HEAL_DISABLE_ENV, MAINT_STATE_HOME_ENV,
  AUTO_HEAL_FAIL_RETRY_MS, AUTO_HEAL_FUTURE_TOLERANCE_MS, isLocalAbsolutePath,
  WARN_TTL_MS, WARN_RECHECK_MS, WARN_CACHE_KEEP_MS, WARN_CACHE_MAX,
};
