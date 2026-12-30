#!/usr/bin/env node
// db-maintain.sh 离线回归：全部在临时目录里跑，靠伪造的 kilo.exe 桩离线应答每条 SQL，
// 并用 XDG_DATA_HOME 把末段 storage-maintain 关进沙箱——绝不触碰真实 kilo.db 与数据目录。
// 用法：node scripts/test-db-maintain.mjs            （默认 4 个独立沙箱子进程 worker 分片并行，167+ 项断言）
//       node scripts/test-db-maintain.mjs --serial   （单进程串行跑全部 16 组，便于调试；等价 KILO_DBMT_SHARDS=1）
//       KILO_DBMT_SHARDS=2 node scripts/test-db-maintain.mjs   （1..8 调整并行分片数）
// 覆盖：写者门禁降级（不中止）/ VACUUM 阈值门控 / --status 报告 / 参数校验 /
//       storage-maintain 调用的 MSYS 路径转换（cygpath -m，此前 MODULE_NOT_FOUND）/
//       真实 SQLite 金标准组（node:sqlite 真库，不用镜像 WHERE 的桩）
import { spawn, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const DBMT = path.join(here, "..", "db-maintain.sh");
// 宿主机若设置 KILO_MAINT_STATE_HOME，会覆盖各沙箱用例的 HOME 状态根（测试隔离红线）：
// 除 8b) 显式注入外，一律清空后由 run() 的 env 合并。
delete process.env.KILO_MAINT_STATE_HOME;

// Windows PATH 的 bash 常指向 WSL（未装发行版时只会打印乱码），优先解析 Git Bash；
// 与 scripts/kilo-maintenance.ps1 的 Resolve-Bash 同口径，KILO_BASH 可显式覆盖。
function resolveBash() {
  if (process.env.KILO_BASH) return process.env.KILO_BASH;
  if (process.platform === "win32") {
    const candidates = [
      path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe"),
      path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Git", "bin", "bash.exe"),
      path.join(process.env.LOCALAPPDATA || "", "Programs", "Git", "bin", "bash.exe"),
    ];
    for (const c of candidates) if (c && fs.existsSync(c)) return c;
  }
  return "bash";
}
const BASH = resolveBash();

// cygpath 与 bash 同属 Git for Windows，但 usr/bin 通常不在原生 PATH 上：
// 从 bash 的安装根推导 <Git>/usr/bin/cygpath.exe，避免 pwsh 下测试因找不到工具而 TypeError。
function resolveCygpath() {
  if (process.env.KILO_CYGPATH) return process.env.KILO_CYGPATH;
  if (process.platform !== "win32") return "cygpath";
  const candidates = [];
  if (BASH && path.isAbsolute(BASH)) {
    candidates.push(path.join(path.dirname(BASH), "..", "usr", "bin", "cygpath.exe"));
    candidates.push(path.join(path.dirname(BASH), "cygpath.exe"));
  }
  candidates.push(
    path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "usr", "bin", "cygpath.exe"),
    path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Git", "usr", "bin", "cygpath.exe"),
    path.join(process.env.LOCALAPPDATA || "", "Programs", "Git", "usr", "bin", "cygpath.exe"),
  );
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  return "cygpath";
}
const CYGPATH = resolveCygpath();

// ── 分片并行协调（2026-12-29 P1-2）──────────────────────────────────────────────
// 16 个测试组默认拆成 4 个独立 node 子进程 worker 并行跑（KILO_DBMT_SHARDS=1..8 可调；=1 或 --serial
// 在单进程内串行跑全部组，便于本地调试）。
// 隔离保证：
// - 每个 worker 有独立进程内存与独立 mkdtemp `sand`（LOG/S3LOG/ORPHAN/DATA/HOME 全部落在各自 `sand` 下），
//   互不读写共享文件；父进程自身不执行任何分组，只并发拉起 worker、聚合与覆盖对账；
// - 每组开始前 beginGroup() 清空共享 HOME 下的维护状态目录（stats/flag/intent/history）与桩日志/孤儿计数，
//   消除组间 failStreak/stats 顺序耦合（如 2e 的 failStreak=1 不再依赖 2d 恰好先跑成功）；
// - 父进程强制对账：16 组各恰好执行 1 次、每组至少 1 条断言、groupTried 合计 = pass+fail 且 ≥150；
//   任一 worker 超时/崩溃/缺哨兵结果行或 exit 非 0 却报 fail=0 一律判失败，绝不静默丢组/少跑断言。
const SELF_FILE = fileURLToPath(import.meta.url);
const GROUP_IDS = ["1", "1b", "2", "2b", "2c", "2d", "2e", "2f", "3", "4", "5", "5b", "6", "7", "8", "8b"];
const MIN_ASSERTIONS = 150;
const WORKER_SENTINEL = "__DBMT_WORKER_RESULT__";
// 各组基线实测耗时（秒，来自 concurrency=1 串行 wall=388.8s 分组计时），仅用于 db-maintain 内部按章节分桶；
// 组内顺序保持 GROUP_IDS 原顺序，不做组内或跨 run-all-tests 的套件 LPT 重排。
const GROUP_WEIGHT = {
  "1": 6.32, "1b": 6.62, "2": 18.13, "2b": 86.09, "2c": 13.61, "2d": 20.18, "2e": 18.41,
  "2f": 27.2, "3": 10.13, "4": 9.12, "5": 0.19, "5b": 11.95, "6": 45.55, "7": 70.39, "8": 6.56, "8b": 38.3,
};
const SHARD_PLAN_4 = [
  ["1", "2c", "4", "7"],
  ["1b", "2b", "8"],
  ["2", "2d", "5b", "6"],
  ["2e", "2f", "3", "5", "8b"],
];
function buildShardPlan(kRaw) {
  const nRaw = Number(String(kRaw ?? "4").trim());
  const k = Number.isInteger(nRaw) && nRaw >= 1 ? Math.min(8, GROUP_IDS.length, nRaw) : 4;
  if (k <= 1) return [GROUP_IDS.slice()];
  let plan;
  if (k === 4) {
    plan = SHARD_PLAN_4.map((arr) => arr.slice());
  } else {
    const bins = Array.from({ length: k }, () => ({ sum: 0, idxs: [] }));
    const order = GROUP_IDS.map((id, idx) => ({ id, idx, w: GROUP_WEIGHT[id] || 10 }))
      .sort((a, b) => b.w - a.w || a.idx - b.idx);
    for (const it of order) {
      let best = bins[0];
      for (const b of bins) if (b.sum < best.sum - 1e-9) best = b;
      best.sum += it.w;
      best.idxs.push(it.idx);
    }
    const nonEmpty = bins.filter((b) => b.idxs.length > 0)
      .sort((a, b) => Math.min(...a.idxs) - Math.min(...b.idxs));
    plan = nonEmpty.map((b) => b.idxs.sort((a, c) => a - c).map((i) => GROUP_IDS[i]));
  }
  const flat = plan.flat();
  const sortedFlat = [...flat].sort().join(",");
  const sortedAll = [...GROUP_IDS].sort().join(",");
  if (flat.length !== GROUP_IDS.length || sortedFlat !== sortedAll || plan.some((s) => s.length === 0)) {
    throw new Error(`db-maintain 分片方案非法：${JSON.stringify(plan)}`);
  }
  return plan;
}

const WORKER_SPEC = String(process.env.KILO_DBMT_WORKER ?? "").trim();
const IS_WORKER = WORKER_SPEC.length > 0;
const RUN_DIRECT = IS_WORKER || process.argv.includes("--serial") || String(process.env.KILO_DBMT_SHARDS ?? "").trim() === "1";
const WORKER_WANT = IS_WORKER ? new Set(WORKER_SPEC.split(",").map((s) => s.trim()).filter(Boolean)) : new Set();
if (IS_WORKER && (WORKER_WANT.size === 0 || [...WORKER_WANT].some((id) => !GROUP_IDS.includes(id)))) {
  throw new Error(`KILO_DBMT_WORKER 含未知或空分组 id：${JSON.stringify(WORKER_SPEC)}（合法：${GROUP_IDS.join(",")}）`);
}
const want = (id) => (IS_WORKER ? WORKER_WANT.has(id) : RUN_DIRECT);

let pass = 0, fail = 0;
const failed = [];
const executedGroups = [];
const groupTried = Object.fromEntries(GROUP_IDS.map((id) => [id, 0]));
let currentGroup = null;
const beginGroup = (id) => {
  currentGroup = id;
  if (!executedGroups.includes(id)) executedGroups.push(id);
  for (const f of [LOG, S3LOG, ORPHAN]) fs.rmSync(f, { force: true });
  fs.rmSync(path.join(sand, "home", ".local", "state", "kilo", "maintenance"), { recursive: true, force: true });
};
const t = (name, cond, extra = "") => {
  if (currentGroup && Object.prototype.hasOwnProperty.call(groupTried, currentGroup)) groupTried[currentGroup]++;
  if (cond) { pass++; console.log(`  ok: ${name}`); }
  else { fail++; failed.push(name); console.log(`  FAIL: ${name}${extra ? ` — ${extra}` : ""}`); }
};
const firstLine = (re, s) => (re.exec(s) || [""])[0];

// ── 隔离沙箱：临时数据目录 + 离线库副本 + kilo.exe 桩 ─────────────────
const sand = fs.mkdtempSync(path.join(os.tmpdir(), "dbmt-test-"));
const DATA = path.join(sand, "data");
const DB = path.join(sand, "kilo-copy.db");
const STUB = path.join(sand, "kilo-stub.sh");
const LOG = path.join(sand, "stub.log");
const ORPHAN = path.join(sand, "orphan.cnt");
fs.mkdirSync(DATA, { recursive: true });
fs.writeFileSync(DB, "SQLite format 3\u0000" + "x".repeat(4096)); // 只要求存在：桩不真读

// 桩：按 SQL 签名应答；PRAGMA 数值由 STUB_PC/STUB_FC/STUB_AV 注入（空闲页占比/auto_vacuum 模式）；
// VACUUM/checkpoint/DELETE/incremental_vacuum 落 STUB_LOG，供断言「到底执行了什么」。
fs.writeFileSync(STUB, `#!/bin/bash
sql="$2"; log="\${STUB_LOG:-/dev/null}"
if [ -n "\${STUB_SLOW:-}" ]; then sleep "\${STUB_SLOW}"; fi
case "$sql" in
  *"PRAGMA page_count"*)       printf 'page_count\\n%s\\n' "\${STUB_PC:-1000}" ;;
  *"PRAGMA freelist_count"*)   if [ -n "\${STUB_FC_QFILE:-}" ]; then printf 'q\\n' >>"\$STUB_FC_QFILE"; fi; fc="\${STUB_FC:-0}"; if [ -n "\${STUB_FC_FILE:-}" ] && [ -r "\${STUB_FC_FILE}" ]; then fc="$(<"\${STUB_FC_FILE}")"; fi; printf 'freelist_count\\n%s\\n' "\$fc" ;;
  *"PRAGMA page_size"*)        printf 'page_size\\n4096\\n' ;;
  *"PRAGMA auto_vacuum"*)      if [ "\${STUB_AV_RC:-0}" != "0" ]; then echo "auto_vacuum read failed" >&2; exit "\${STUB_AV_RC}"; fi; if [ -f "\${S3_AV_FILE:-}" ]; then printf 'auto_vacuum\\n%s\\n' "$(<"\${S3_AV_FILE}")"; else printf 'auto_vacuum\\n%s\\n' "\${STUB_AV:-0}"; fi ;;
  *"PRAGMA quick_check"*)
      if [ "\${STUB_QUICK_CHECK_RC:-\${STUB_CHECK_RC:-0}}" != "0" ]; then echo "quick check command failed" >&2; exit "\${STUB_QUICK_CHECK_RC:-\${STUB_CHECK_RC:-0}}"; fi
      printf 'check\\n%s\\n' "\${STUB_QUICK_CHECK:-\${STUB_CHECK:-ok}}" ;;
  *"PRAGMA integrity_check"*)
      if [ "\${STUB_FULL_CHECK_RC:-\${STUB_CHECK_RC:-0}}" != "0" ]; then echo "full check command failed" >&2; exit "\${STUB_FULL_CHECK_RC:-\${STUB_CHECK_RC:-0}}"; fi
      printf 'check\\n%s\\n' "\${STUB_FULL_CHECK:-\${STUB_CHECK:-ok}}" ;;
  *wal_checkpoint*)            echo checkpoint >>"$log"; echo ok ;;
  *VACUUM*)                    echo vacuum >>"$log"; echo ok ;;
  *incremental_vacuum*)        echo incremental >>"$log"; if [ -n "\${STUB_IV_RET:-}" ] && [ "\${STUB_IV_RET:-0}" != "0" ]; then pages="\${sql#*incremental_vacuum(}"; pages="\${pages%%)*}"; cur="\${STUB_FC:-0}"; if [ -n "\${STUB_FC_FILE:-}" ] && [ -r "\${STUB_FC_FILE}" ]; then cur="$(<"\${STUB_FC_FILE}")"; fi; nxt=$(( cur > pages ? cur - pages : 0 )); if [ -n "\${STUB_FC_FILE:-}" ]; then printf '%s\\n' "\$nxt" >"\$STUB_FC_FILE"; fi; if [ "\${STUB_IV_RET:-0}" = "1" ]; then printf 'incremental_vacuum\\n%s\\n' "\$nxt"; elif [ "\${STUB_IV_RET:-0}" = "ok-but-dec" ]; then echo ok; elif [ "\${STUB_IV_RET:-0}" = "empty-lines" ]; then for (( _ei=0; _ei<pages; _ei++ )); do printf '\\n'; done; else printf '%s\\n' "\$STUB_IV_RET"; fi; else echo ok; fi; if [ -n "\${STUB_IV_STDERR:-}" ]; then printf '%s\\n' "\$STUB_IV_STDERR" >&2; fi ;;
  *sqlite_master*)             printf 'c\\n1\\n' ;;
  *"COUNT(*) c FROM part WHERE"*)  ofile="\${ORPHAN_FILE:-/tmp/dbmt-orphan.cnt}"; ov="\${STUB_ORPHAN:-0}"; [ -r "$ofile" ] && ov="$(<"$ofile")"; printf 'c\\n%s\\n' "$ov" ;;
  *"COUNT(*) c FROM event"*)       printf 'c\\n%s\\n' "\${STUB_EVENT:-0}" ;;
  *"DELETE FROM part WHERE"*)      ofile="\${ORPHAN_FILE:-/tmp/dbmt-orphan.cnt}"; lim="\${sql##*LIMIT }"; lim="\${lim%%[!0-9]*}"; cur="\${STUB_ORPHAN:-0}"; [ -r "$ofile" ] && cur="$(<"$ofile")"; nxt=$(( cur > lim ? cur - lim : 0 )); printf '%s' "$nxt" >"$ofile"; echo "delete:part" >>"$log"; printf 'ok\\n' ;;
  *"COUNT(*) c FROM"*)         printf 'c\\n0\\n' ;;
  *"DELETE FROM"*)            tbl="\${sql#*DELETE FROM }"; tbl="\${tbl%% *}"; echo "delete:$tbl" >>"$log"; printf 'ok\\n' ;;
  *)                           printf 'ok\\n' ;;
esac
exit 0
`, "utf8");
fs.chmodSync(STUB, 0o755);

// sqlite3 桩：KSQLITE3 指向假 sqlite3（记录 SQL、按签名应答）——auto_vacuum 同连接转换路径
// 需要可编程应答，真 sqlite3 对假库文件只会报错，无法进测试。S3 未设置时脚本回落真
// sqlite3/缺失降级（2b 组用 KSQLITE3 显式注入）。
const S3STUB = path.join(sand, "sqlite3-stub.sh");
const S3LOG = path.join(sand, "s3.log");
fs.writeFileSync(S3STUB, `#!/bin/bash
sql="$2"; log="\${S3_LOG:-/dev/null}"
case "$sql" in
  *"PRAGMA auto_vacuum=2; VACUUM;"*)  echo s3convert >>"$log"; [ -n "\${S3_AV_FILE:-}" ] && printf '2\\n' >"\${S3_AV_FILE}"; printf '2\\n' ;;
  *"PRAGMA auto_vacuum"*)             printf 'auto_vacuum\\n%s\\n' "\${S3_AV:-0}" ;;
  *)                                  echo "s3: $sql" >>"$log"; printf 'ok\\n' ;;
esac
exit 0
`, "utf8");
fs.chmodSync(S3STUB, 0o755);

const log = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").trim().split("\n").filter(Boolean) : []);
const s3log = () => (fs.existsSync(S3LOG) ? fs.readFileSync(S3LOG, "utf8").trim().split("\n").filter(Boolean) : []);
function run(args, env = {}) {
  fs.rmSync(LOG, { force: true });
  fs.rmSync(S3LOG, { force: true });
  fs.rmSync(ORPHAN, { force: true });
  const r = spawnSync(BASH, [DBMT, ...args], {
    encoding: "utf8",
    cwd: sand,
    // KSQLITE3 缺省指向 sqlite3 桩（覆盖 command -v sqlite3 探测）；要模拟「sqlite3
    // 缺失/损坏」时给 KSQLITE3 传 ""（脚本按 `${KSQLITE3-...}` 无冒号展开取显式空串）。
    // HOME/USERPROFILE 沙箱：db-maintain 把 db-stats.txt / vacuum-needed.flag 写进
    // $HOME/.local/state/kilo/maintenance，绝不能碰真实维护目录（红线同 XDG_DATA_HOME）。
    // KILO_MAINT_STATS=1：stats 写入对非 live 库（KILO_DB 覆盖）也开启，供下方闭环断言。
    // G5a：默认 KILO_WRITERS=0（无写者）——测试不再为每个用例派生 tasklist/PowerShell 进程
    // （Windows 单次进程创建 ~170ms）；写者门禁用例显式传 KILO_WRITERS:"1"。
    env: { ...process.env, KILO_DB: DB, KILO_EXE: STUB, KSQLITE3: S3STUB, STUB_LOG: LOG, S3_LOG: S3LOG, ORPHAN_FILE: ORPHAN, XDG_DATA_HOME: DATA,
      HOME: path.join(sand, "home"), USERPROFILE: path.join(sand, "home"), KILO_MAINT_STATS: "1", KILO_WRITERS: "0", ...env },
  });
  return { status: r.status, out: (r.stdout || "") + (r.stderr || "") };
}

// ── 1) 写者门禁：有 kilo 写者时【降级跳过 VACUUM】而非 exit 1 中止整个脚本 ──
// 背景（真实事故）：旧实现 exit 1，而 kilo.exe 常驻使 writers 恒 >0 —— DELETE 清理与
// WAL checkpoint 自 2026-09-27 起从未执行。本组断言的就是「清理必须照跑」。
if (want("1")) {
  beginGroup("1");
  console.log("== 1) 写者门禁降级（不中止）==");
  const r = run(["--days", "30"], { KILO_WRITERS: "1" });
  t("退出码 0（旧行为 exit 1）", r.status === 0, `status=${r.status}`);
  t("明示跳过 VACUUM", /跳过 VACUUM|VACUUM 跳过/.test(r.out), firstLine(/VACUUM[^\n]*/, r.out));
  t("仍执行清理阶段", /== 清理（保留最近 30 天） ==/.test(r.out));
  t("DELETE 真的发出去了", log().some((l) => l.startsWith("delete")));
  t("仍执行 WAL checkpoint 与 integrity", log().includes("checkpoint") && /integrity:\s*ok/.test(r.out));
  t("未真的 VACUUM", !log().includes("vacuum"));
  const src = fs.readFileSync(DBMT, "utf8");
  const gate = src.slice(src.indexOf('if [ "$DO_VACUUM" = "1" ] && [ "$FORCE" != "1" ]'), src.indexOf("CUTOFF=$(("));
  t("门禁段内无 exit 1（只置 SKIP_VACUUM=1）", /SKIP_VACUUM=1/.test(gate) && !/^\s*exit 1$/m.test(gate));
}

// ── 1b) event 并发写入：残留不判失败（2026-10-26）──
// 背景：event 是唯一持续写入的表，活跃使用时「删一批又来一批」是常态；旧实现返回非零
// 导致每日维护恒 exit 1、state.json 不更新。这里用 STUB_EVENT=1 恒定计数模拟并发写入。
if (want("1b")) {
  beginGroup("1b");
  console.log("== 1b) event 并发写入不误判失败 ==");
  const r = run(["--days", "30", "--no-vacuum"], { STUB_EVENT: "1" });
  t("退出码 0（并发残留不计失败）", r.status === 0, `status=${r.status}\n${r.out.slice(-800)}`);
  t("输出并发残留提示", /event 有并发新写入/.test(r.out), firstLine(/event 有并发[^\n]*/, r.out));
  t("event_sequence 仍清空", log().includes("delete:event_sequence"));
}

// ── 2) VACUUM 阈值门控：空闲页占比 < VACUUM_MIN_PCT 时不白付独占锁 ──
if (want("2")) {
  beginGroup("2");
  console.log("== 2) VACUUM 阈值门控 ==");
  const hi = run(["--days", "30", "--force"], { STUB_PC: "1000", STUB_FC: "400", VACUUM_MIN_PCT: "25", STUB_AV: "0" });
  t("空闲 40% ≥ 25% → 真执行 VACUUM/同连接转换", log().includes("vacuum") || s3log().includes("s3convert"), firstLine(/VACUUM[^\n]*/, hi.out));
  t("并在输出里标注占比", /VACUUM（清理后空闲占比 40%/.test(hi.out));

  const lo = run(["--days", "30", "--force"], { STUB_PC: "1000", STUB_FC: "400", VACUUM_MIN_PCT: "50", STUB_AV: "0" });
  t("空闲 40% < 50% → 跳过 VACUUM", !log().includes("vacuum") && /VACUUM 跳过（清理后空闲占比/.test(lo.out));

  const off = run(["--days", "30", "--force", "--no-vacuum"], { STUB_PC: "1000", STUB_FC: "400", VACUUM_MIN_PCT: "1", STUB_AV: "0" });
  t("--no-vacuum 显式关闭", !log().includes("vacuum"));
}

// ── 2b) auto_vacuum 同连接转换 + incremental_vacuum 闭环（2026-10-08 专项）──
// kilo db CLI 的 PRAGMA 写不持久化（每调用一条语句即独立连接，实测），转换必须走
// sqlite3 直连 `PRAGMA auto_vacuum=2; VACUUM;` 一次成型。
if (want("2b")) {
  beginGroup("2b");
  console.log("== 2b) auto_vacuum 转换 + incremental_vacuum 闭环 ==");
  // 库当前 auto_vacuum=0 → sqlite3 multi-statement 同连接转换；不重复跑 kilo-CLI VACUUM
  const conv = run(["--days", "30", "--force"], { STUB_PC: "1000", STUB_FC: "400", VACUUM_MIN_PCT: "25", STUB_AV: "0" });
  t("退出码 0", conv.status === 0, `status=${conv.status}`);
  t("走 sqlite3 同连接转换", s3log().includes("s3convert"), firstLine(/s3[^\n]*/, conv.out));
  t("输出宣告转换成功", /auto_vacuum=2 已转换/.test(conv.out));
  t("不再跑 kilo-CLI 旧 VACUUM（避免重复整库重写）", !log().includes("vacuum"), `log=${log().join(",")}`);
  const convS3 = s3log();
  t("维护后 ANALYZE 采样统计（part/message，亚秒级）", convS3.some((l) => l.includes("ANALYZE part")));
  const dsrc = fs.readFileSync(DBMT, "utf8");
  t("校验分级：每日 quick_check + 周日全量 integrity_check",
    /PRAGMA quick_check/.test(dsrc) && /date \+%u/.test(dsrc) && /PRAGMA integrity_check/.test(dsrc));
  // 2026-12-11：sqlite3 探测在 command -v 之外补标准安装路径（与 PowerShell 侧同口径）
  t("sqlite3 探测补 ProgramFiles/LOCALAPPDATA/Git usr/bin 标准路径",
    /resolve_sqlite3/.test(dsrc) && /SQLite\/sqlite3\.exe/.test(dsrc) &&
    /Programs\/SQLite\/sqlite3\.exe/.test(dsrc) && /Git\/usr\/bin\/sqlite3\.exe/.test(dsrc));

  // 库已是 auto_vacuum=2 → 直接 VACUUM，不再转换（S3_AV/STUB_AV 同置 2：
  // 库真实转换后两条连接看到的都是 2）
  const already = run(["--days", "30", "--force"], { STUB_PC: "1000", STUB_FC: "400", VACUUM_MIN_PCT: "25", STUB_AV: "2", S3_AV: "2" });
  t("已转换库直接 VACUUM", log().includes("vacuum") && !s3log().includes("s3convert"), `stub=${log().join(",")} s3=${s3log().join(",")}`);
  t("已转换时不重复宣告转换", !/auto_vacuum=2 已转换/.test(already.out));

  // 全量 VACUUM 没跑（空闲占比低）+ 库已转换 + freelist ≥ --ivac → incremental_vacuum 兜底
  const iv = run(["--days", "30", "--ivac", "300"], { STUB_PC: "1000", STUB_FC: "399", VACUUM_MIN_PCT: "50", STUB_AV: "2" });
  t("低占比但已转换 → 走增量回收", log().includes("incremental"), firstLine(/incremental[^\n]*/, iv.out));
  t("增量回收输出 freelist 变化", /freelist \d+ -> \d+ 页/.test(iv.out), firstLine(/freelist[^\n]*/, iv.out));

  // 默认自动轮次：850764/20000=42.54 → ceil+1=44，不能再被旧固定 20 趟截断；
  // 显式 --ivac-rounds 仍优先，意图消费路径在 7) 另行钉死。
  const autoRounds = run(["--days", "30"], { STUB_PC: "1000000", STUB_FC: "850764", VACUUM_MIN_PCT: "100", STUB_AV: "2" });
  t("默认按 freelist 自动计算 44 趟（不再固定 20）", /最多 44 趟/.test(autoRounds.out), firstLine(/incremental_vacuum[^\n]*/, autoRounds.out));
  const cappedRounds = run(["--days", "30"], { STUB_PC: "5000000", STUB_FC: "4000000", VACUUM_MIN_PCT: "100", STUB_AV: "2" });
  t("自动轮次硬上限 100（异常大库也有界）", /最多 100 趟/.test(cappedRounds.out), firstLine(/incremental_vacuum[^\n]*/, cappedRounds.out));
  const explicitRounds = run(["--days", "30", "--ivac-rounds", "7"], { STUB_PC: "1000000", STUB_FC: "850764", VACUUM_MIN_PCT: "100", STUB_AV: "2" });
  t("显式 --ivac-rounds 不被自动值覆盖", /最多 7 趟/.test(explicitRounds.out), firstLine(/incremental_vacuum[^\n]*/, explicitRounds.out));
  const zeroRounds = run(["--days", "30", "--ivac-rounds", "09"], { STUB_PC: "1000000", STUB_FC: "850764", VACUUM_MIN_PCT: "100", STUB_AV: "2" });
  t("--ivac-rounds 09 归一为十进制并进入轮次算术（exit 0 / 最多 9 趟）",
    zeroRounds.status === 0 && /最多 9 趟/.test(zeroRounds.out), `status=${zeroRounds.status} ${zeroRounds.out.slice(-300)}`);

  // 2026-12-11：前导零参数必须按十进制处理。--ivac 09 会进入自动轮次算术
  // （(FL_NOW + IVAC_PAGES - 1) / IVAC_PAGES），旧版按八进制解析 09 直接中止整轮。
  const zeroPad = run(["--days", "30", "--ivac", "09"], { STUB_PC: "1000000", STUB_FC: "850764", VACUUM_MIN_PCT: "100", STUB_AV: "2" });
  t("--ivac 09 按十进制归一（不再触发八进制中止）",
    zeroPad.status === 0 && /每趟 9 页/.test(zeroPad.out),
    `status=${zeroPad.status} ${firstLine(/incremental_vacuum[^\n]*/, zeroPad.out)}`);
  const zeroPadBatches = run(["--days", "30", "--no-vacuum", "--batch", "08", "--batch-msg", "08",
    "--batch-part", "08", "--ivac", "09", "--ivac-rounds", "09"]);
  t("批量/轮次前导零参数不中止（exit 0）", zeroPadBatches.status === 0,
    `status=${zeroPadBatches.status}\n${zeroPadBatches.out.slice(-400)}`);

  // freelist < --ivac → 不白付锁
  const small = run(["--days", "30", "--force", "--ivac", "1000"], { STUB_PC: "1000", STUB_FC: "399", VACUUM_MIN_PCT: "50", STUB_AV: "2" });
  t("freelist 低于阈值不做增量回收", !log().includes("incremental") && /收益小于风险/.test(small.out));

  // 模式仍为 0（sqlite3 缺失没转成）→ 不跑 incremental（它只在 incremental 模式下有效）
  const notConv = run(["--days", "30", "--force", "--ivac", "10"], { STUB_PC: "1000", STUB_FC: "399", VACUUM_MIN_PCT: "50", STUB_AV: "0" });
  t("auto_vacuum=0 时跳过增量回收", !log().includes("incremental") && /收益小于风险/.test(notConv.out));

  // sqlite3 缺失（KSQLITE3="" 显式覆盖）→ 旧 VACUUM 照跑 + 告警，绝不中断
  const noS3 = run(["--days", "30", "--force"], { STUB_PC: "1000", STUB_FC: "400", VACUUM_MIN_PCT: "25", STUB_AV: "0", KSQLITE3: "" });
  t("sqlite3 缺失降级普通 VACUUM（清理照跑）", log().includes("vacuum") && noS3.status === 0, `status=${noS3.status}`);
  t("缺失时明示告警", /sqlite3 不可用/.test(noS3.out));

  // 转换失败（假 sqlite3 退出非零）→ 降级 kilo-CLI VACUUM，不中断
  const badS3STUB = path.join(sand, "sqlite3-bad.sh");
  fs.writeFileSync(badS3STUB, '#!/bin/bash\necho "boom" >&2\nexit 1\n', "utf8");
  fs.chmodSync(badS3STUB, 0o755);
  const badS3 = run(["--days", "30", "--force"], { STUB_PC: "1000", STUB_FC: "400", VACUUM_MIN_PCT: "25", STUB_AV: "0", KSQLITE3: badS3STUB });
  t("转换失败降级旧 VACUUM（不致命）", log().includes("vacuum") && badS3.status === 0, `status=${badS3.status} log=${log().join(",")}`);
  t("降级路径有告警", /auto_vacuum 转换失败/.test(badS3.out));

  // 2026-12-29 P1-2（2026-12-30 更正口径）：STUB_IV_RET=1 的标量返回仅模拟「显式回标量剩余页数的自定义包装器」；
  // 原生 kilo db 实测返回 N 行空值（下方 empty-lines 用例），剥尾换行后为空 → 回退 freelist_count 查询同样正确收敛。
  const ivFastFile = path.join(sand, "iv-fast-fc.txt");
  const ivFastQ = path.join(sand, "iv-fast-fcq.log");
  fs.writeFileSync(ivFastFile, "45000\n", "utf8");
  fs.rmSync(ivFastQ, { force: true });
  const ivEnv = { STUB_PC: "100000", STUB_FC: "45000", VACUUM_MIN_PCT: "100", STUB_AV: "2", STUB_FC_FILE: ivFastFile, STUB_FC_QFILE: ivFastQ };
  const ivFast = run(["--days", "30", "--ivac", "20000"], { ...ivEnv, STUB_IV_RET: "1" });
  const ivFastLog = log();
  const ivFastQCount = fs.existsSync(ivFastQ) ? fs.readFileSync(ivFastQ, "utf8").trim().split(/\r?\n/).filter(Boolean).length : 0;

  const ivFbFile = path.join(sand, "iv-fb-fc.txt");
  const ivFbQ = path.join(sand, "iv-fb-fcq.log");
  fs.writeFileSync(ivFbFile, "45000\n", "utf8");
  fs.rmSync(ivFbQ, { force: true });
  const ivFb = run(["--days", "30", "--ivac", "20000"], { ...ivEnv, STUB_IV_RET: "ok-but-dec", STUB_FC_FILE: ivFbFile, STUB_FC_QFILE: ivFbQ });
  const ivFbQCount = fs.existsSync(ivFbQ) ? fs.readFileSync(ivFbQ, "utf8").trim().split(/\r?\n/).filter(Boolean).length : 0;

  t("incremental_vacuum 数值返回直接收敛（45000→5000，2 趟）",
    ivFast.status === 0 && /freelist 45000 -> 5000 页，回收 40000 页/.test(ivFast.out) && /，2 趟/.test(ivFast.out)
      && ivFastLog.filter((l) => l === "incremental").length === 2,
    `status=${ivFast.status} out=${firstLine(/freelist[^\n]*/, ivFast.out)} log=${ivFastLog.join(",")}`);
  t("incremental_vacuum 非数字输出回退 freelist_count 仍正确收敛",
    ivFb.status === 0 && /freelist 45000 -> 5000 页，回收 40000 页/.test(ivFb.out) && /，2 趟/.test(ivFb.out),
    `status=${ivFb.status} out=${firstLine(/freelist[^\n]*/, ivFb.out)}`);
  t("数值返回路径每趟省去 1 次 freelist_count 查询（2 趟恰少 2 次 CLI 调用）",
    ivFbQCount - ivFastQCount === 2, `fastQ=${ivFastQCount} fallbackQ=${ivFbQCount}`);
  for (const badNum of ["0x10", "12abc"]) {
    const q = path.join(sand, `iv-bad-${badNum}.log`);
    fs.writeFileSync(ivFbFile, "45000\n", "utf8");
    fs.rmSync(q, { force: true });
    const rBad = run(["--days", "30", "--ivac", "20000"], { ...ivEnv, STUB_IV_RET: badNum, STUB_FC_FILE: ivFbFile, STUB_FC_QFILE: q });
    const qBad = fs.existsSync(q) ? fs.readFileSync(q, "utf8").trim().split(/\r?\n/).filter(Boolean).length : 0;
    t(`incremental_vacuum 非纯数字输出 ${badNum} 不走快路径（回退 freelist_count 收敛）`,
      rBad.status === 0 && /freelist 45000 -> 5000 页，回收 40000 页/.test(rBad.out) && qBad - ivFastQCount === 2,
      `status=${rBad.status} out=${firstLine(/freelist[^\n]*/, rBad.out)} q=${qBad}`);
  }

  // 2026-12-29 再次审查补漏：q() 分离 stdout/stderr，数字 stderr 尾行不再污染 incremental_vacuum 返回页数
  const ivErrFile = path.join(sand, "iv-err-fc.txt");
  const ivErrQ = path.join(sand, "iv-err-fcq.log");
  fs.writeFileSync(ivErrFile, "45000\n", "utf8");
  fs.rmSync(ivErrQ, { force: true });
  const ivErr = run(["--days", "30", "--ivac", "20000"], { ...ivEnv, STUB_IV_RET: "1", STUB_IV_STDERR: "1", STUB_FC_FILE: ivErrFile, STUB_FC_QFILE: ivErrQ });
  const ivErrQCount = fs.existsSync(ivErrQ) ? fs.readFileSync(ivErrQ, "utf8").trim().split(/\r?\n/).filter(Boolean).length : 0;
  t("incremental_vacuum 伴随数字 stderr 尾行仍按真实 stdout 收敛（不虚报回收、不提前停趟）",
    ivErr.status === 0 && /freelist 45000 -> 5000 页，回收 40000 页/.test(ivErr.out) && /，2 趟/.test(ivErr.out) && ivErrQCount - ivFastQCount === 0,
    `status=${ivErr.status} out=${firstLine(/freelist[^\n]*/, ivErr.out)} q=${ivErrQCount}`);

  // 超长纯数字防算术溢出：>15 位数字不走快路径，回退 freelist_count 收敛且无回绕
  const ivBigFile = path.join(sand, "iv-big-fc.txt");
  const ivBigQ = path.join(sand, "iv-big-fcq.log");
  fs.writeFileSync(ivBigFile, "45000\n", "utf8");
  fs.rmSync(ivBigQ, { force: true });
  const ivBig = run(["--days", "30", "--ivac", "20000"], { ...ivEnv, STUB_IV_RET: "999999999999999999999999", STUB_FC_FILE: ivBigFile, STUB_FC_QFILE: ivBigQ });
  const ivBigQCount = fs.existsSync(ivBigQ) ? fs.readFileSync(ivBigQ, "utf8").trim().split(/\r?\n/).filter(Boolean).length : 0;
  t("incremental_vacuum 超长数字输出不走快路径（回退 freelist_count 收敛无溢出）",
    ivBig.status === 0 && /freelist 45000 -> 5000 页，回收 40000 页/.test(ivBig.out) && /，2 趟/.test(ivBig.out) && ivBigQCount - ivFastQCount === 2,
    `status=${ivBig.status} out=${firstLine(/freelist[^\n]*/, ivBig.out)} q=${ivBigQCount}`);

  // 第5轮查漏补缺（2026-12-29）：无临时文件回退分支 stderr 不再并回 _QOUT——数字 stderr 尾行
  // 在回退路径同样不得污染数值解析（旧实现 2>&1 合并会让 _is_uint_last 把 stderr 尾行数字当真实剩余页数）
  const ivFbErrFile = path.join(sand, "iv-fberr-fc.txt");
  const ivFbErrQ = path.join(sand, "iv-fberr-fcq.log");
  fs.writeFileSync(ivFbErrFile, "45000\n", "utf8");
  fs.rmSync(ivFbErrQ, { force: true });
  const ivFbErr = run(["--days", "30", "--ivac", "20000"], { ...ivEnv, STUB_IV_RET: "1", STUB_IV_STDERR: "1", STUB_FC_FILE: ivFbErrFile, STUB_FC_QFILE: ivFbErrQ, TMPDIR: path.join(sand, "no-such-tmpdir") });
  t("无临时文件回退分支数字 stderr 尾行不污染数值解析（与临时文件路径同口径）",
    ivFbErr.status === 0 && /freelist 45000 -> 5000 页，回收 40000 页/.test(ivFbErr.out) && /，2 趟/.test(ivFbErr.out),
    `status=${ivFbErr.status} out=${firstLine(/freelist[^\n]*/, ivFbErr.out)}`);

  // 第5轮查漏补缺：q() 成功路径 CLI stderr 告警透传（旧实现捕获后静默丢弃，上游告警不可观测）
  const ivWarnFile = path.join(sand, "iv-warn-fc.txt");
  fs.writeFileSync(ivWarnFile, "45000\n", "utf8");
  const ivWarn = run(["--days", "30", "--ivac", "20000"], { ...ivEnv, STUB_IV_RET: "1", STUB_IV_STDERR: "stub-warn-9f3a", STUB_FC_FILE: ivWarnFile });
  t("成功路径 CLI stderr 告警透传到脚本 stderr（_QOUT 仍仅 stdout 不受污染）",
    ivWarn.status === 0 && ivWarn.out.includes("stub-warn-9f3a") && /freelist 45000 -> 5000 页，回收 40000 页/.test(ivWarn.out),
    `status=${ivWarn.status} out=${firstLine(/freelist[^\n]*/, ivWarn.out)}`);

  // 第5轮查漏补缺：_set_int 前导零先剥——16 字符前导零值（值 20000）不再被 15 位长度上限误拒成 0
  // （旧实现 FL_NOW 误判 0 会直接跳过增量回收段；STUB_FC_FILE 置空让桩直接用 STUB_FC 应答）
  const ivZero = run(["--days", "30", "--ivac", "20000"], { ...ivEnv, STUB_FC: "0000000000020000", STUB_FC_FILE: "" });
  t("前导零 16 字符 freelist（值 20000）正确解析进入增量回收段（不再误判 0 跳过）",
    ivZero.status === 0 && /== incremental_vacuum/.test(ivZero.out) && /note: freelist 未下降/.test(ivZero.out),
    `status=${ivZero.status} out=${firstLine(/freelist[^\n]*/, ivZero.out)}`);

  // 第7轮查漏补缺（2026-12-30 真实 kilo db 协议实测）：原生 `PRAGMA incremental_vacuum(N)` stdout 是 N 个空行，
  // bash 剥尾换行后 _QOUT 为空 → 走回退 freelist_count 路径正确收敛（不得虚报 0 剩余或提前停趟）
  const ivRealFile = path.join(sand, "iv-real-fc.txt");
  const ivRealQ = path.join(sand, "iv-real-fcq.log");
  fs.writeFileSync(ivRealFile, "45000\n", "utf8");
  fs.rmSync(ivRealQ, { force: true });
  const ivReal = run(["--days", "30", "--ivac", "20000"], { ...ivEnv, STUB_IV_RET: "empty-lines", STUB_FC_FILE: ivRealFile, STUB_FC_QFILE: ivRealQ });
  const ivRealQCount = fs.existsSync(ivRealQ) ? fs.readFileSync(ivRealQ, "utf8").trim().split(/\r?\n/).filter(Boolean).length : 0;
  t("原生 kilo db 空行返回形态（empty-lines）回退 freelist_count 正确收敛且查询次数同回退对照",
    ivReal.status === 0 && /freelist 45000 -> 5000 页，回收 40000 页/.test(ivReal.out) && /，2 趟/.test(ivReal.out)
      && ivRealQCount === ivFbQCount,
    `status=${ivReal.status} out=${firstLine(/freelist[^\n]*/, ivReal.out)} q=${ivRealQCount} fbQ=${ivFbQCount}`);
}

// ── 2c) 孤儿 part 回收（2026-10-26：kilo db CLI 连接不开外键，删 message 不级联 part，必须显式清）──
// 桩对 part 带 WHERE 的计数/删除做有状态应答（orphan.cnt 按 LIMIT 递减），真实镜像
// delete_batched 的收敛循环；不设 STUB_ORPHAN 时计 0，验证「无孤儿零开销」。
if (want("2c")) {
  beginGroup("2c");
  console.log("== 2c) 孤儿 part 批量清理 ==");
  const r = run(["--days", "30", "--no-vacuum", "--batch-part", "2"], { STUB_ORPHAN: "5" });
  t("退出码 0", r.status === 0, `status=${r.status}`);
  t("清理段包含孤儿 part 步骤", /DELETE orphan parts \(batched 2\)/.test(r.out));
  const partDels = log().filter((l) => l === "delete:part").length;
  t("5 行按批 2 分 3 批删完", partDels === 3, `partDels=${partDels} log=${log().join(",")}`);
  t("批次收敛输出", /orphan part: 5 -> 3/.test(r.out) && /orphan part: 1 -> 0/.test(r.out));
  run(["--days", "30", "--no-vacuum"]);
  t("无孤儿时零 part DELETE 且照常退出", log().filter((l) => l === "delete:part").length === 0);
  t("--batch-part 0 拒绝", run(["--batch-part", "0"]).status === 2);
}

// ── 2d) 真实 SQLite 金标准组（2026-10-26）──────────────────────────────
// 桩只验证「脚本发了什么 SQL」，无法证明 SQL 在真库上的语义（复合主键/无 id 主键/
// NOT EXISTS 的 NULL 语义/删序）。本组在沙箱里生成真 CLI + 临时真库，让脚本实际执行。
const REAL_DB = path.join(sand, "real-kilo.db");
const REAL_FAIL_DB = path.join(sand, "real-kilo-fail.db");
const REAL_LOG = path.join(sand, "real-sql.log");
const REAL_FAIL_LOG = path.join(sand, "real-sql-fail.log");
const REAL_CLI = path.join(sand, "real-kilo.mjs");
const REAL_WRAPPER = path.join(sand, "real-kilo.sh");

// 真 CLI：只做 db <sql> → 真执行 → TSV 输出；SQL 落盘供批次/删序断言。
// REAL_DB 永远是临时文件，绝不读取真实 kilo.db。
fs.writeFileSync(REAL_CLI, `import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";

const args = process.argv.slice(2);
if (args[0] !== "db" || !args[1]) {
  console.error("real-kilo: expected: db <sql> --format tsv --pure");
  process.exit(2);
}
const sql = args[1];
fs.appendFileSync(process.env.REAL_SQL_LOG, sql + "\\n");
const db = new DatabaseSync(process.env.REAL_DB);
try {
  db.exec("PRAGMA foreign_keys=OFF");
  const stmt = db.prepare(sql);
  if (/^\\s*(SELECT|PRAGMA|WITH|EXPLAIN)\\b/i.test(sql)) {
    const rows = stmt.all();
    const cols = rows.length ? Object.keys(rows[0]) : [];
    process.stdout.write(cols.join("\\t") + "\\n");
    for (const row of rows) {
      process.stdout.write(cols.map((c) => (row[c] === null ? "" : String(row[c]))).join("\\t") + "\\n");
    }
  } else {
    stmt.run();
    process.stdout.write("ok\\n");
  }
} catch (err) {
  console.error(String((err && err.message) || err));
  process.exitCode = 1;
} finally {
  db.close();
}
`, "utf8");
fs.writeFileSync(REAL_WRAPPER, `#!/bin/bash
exec "${process.execPath.replace(/\\/g, "/")}" --no-warnings "${REAL_CLI.replace(/\\/g, "/")}" "$@"
`, "utf8");
fs.chmodSync(REAL_WRAPPER, 0o755);

const NOW = Date.now();
const OLD = NOW - 100 * 86400000;
// 最小但覆盖全部目标表的 schema：FK 列故意 nullable（比生产更宽，覆盖 NULL 反例），
// 并声明 FK/CASCADE —— 真 CLI 每条连接都 PRAGMA foreign_keys=OFF，证明不会发生级联。
const seedSql = `
CREATE TABLE event (id INTEGER PRIMARY KEY);
CREATE TABLE event_sequence (id INTEGER PRIMARY KEY);
CREATE TABLE credential (id TEXT PRIMARY KEY, value TEXT);
CREATE TABLE session (id TEXT PRIMARY KEY, time_created INTEGER);
CREATE TABLE message (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  time_created INTEGER,
  FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE
);
CREATE TABLE part (
  id INTEGER PRIMARY KEY,
  message_id TEXT,
  session_id TEXT,
  FOREIGN KEY (message_id) REFERENCES message(id) ON DELETE CASCADE,
  FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE
);
CREATE TABLE todo (
  session_id TEXT,
  position INTEGER,
  PRIMARY KEY (session_id, position),
  FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE
);
CREATE TABLE session_share (
  session_id TEXT PRIMARY KEY,
  id TEXT,
  FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE
);
CREATE TABLE session_context_epoch (
  session_id TEXT PRIMARY KEY,
  FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE
);
CREATE TABLE session_input (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE
);
CREATE TABLE session_message (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE
);
CREATE TABLE kilo_board (
  root_session_id TEXT PRIMARY KEY,
  FOREIGN KEY (root_session_id) REFERENCES session(id) ON DELETE CASCADE
);
CREATE TABLE kilo_board_message (
  id TEXT PRIMARY KEY,
  board_root_session_id TEXT,
  sender_session_id TEXT,
  source_message_id TEXT,
  FOREIGN KEY (board_root_session_id) REFERENCES kilo_board(root_session_id) ON DELETE CASCADE
);

INSERT INTO event (id) VALUES (1), (2);
INSERT INTO event_sequence (id) VALUES (1), (2);
INSERT INTO credential (id, value) VALUES ('cred_live', 'secret');
INSERT INTO session (id, time_created) VALUES ('s_live', ${NOW}), ('s_old', ${OLD});

INSERT INTO message (id, session_id, time_created) VALUES
  ('m_live', 's_live', ${NOW}),
  ('m_old', 's_old', ${OLD});

INSERT INTO part (id, message_id, session_id) VALUES
  (1, 'm_live', 's_live'),
  (2, 'm_old', 's_old'),
  (3, 'm_gone', 's_live'),
  (4, 'm_live', 's_gone'),
  (5, NULL, 's_live'),
  (6, 'm_live', NULL);

INSERT INTO todo (session_id, position) VALUES ('s_live', 1), ('s_old', 1), ('s_gone', 1), (NULL, 9);
INSERT INTO session_share (session_id, id) VALUES ('s_live', 'share_live'), ('s_old', 'share_old'), ('s_gone', 'share_gone'), (NULL, 'share_null');
INSERT INTO session_context_epoch (session_id) VALUES ('s_live'), ('s_old'), ('s_gone'), (NULL);
INSERT INTO session_input (id, session_id) VALUES ('input_live', 's_live'), ('input_old', 's_old'), ('input_gone', 's_gone'), ('input_null', NULL);
INSERT INTO session_message (id, session_id) VALUES ('sm_live', 's_live'), ('sm_old', 's_old'), ('sm_gone', 's_gone'), ('sm_null', NULL);

INSERT INTO kilo_board (root_session_id) VALUES ('s_live'), ('s_old'), ('s_gone');
INSERT INTO kilo_board_message (id, board_root_session_id, sender_session_id, source_message_id) VALUES
  ('kbm_live', 's_live', NULL, 'm_live'),
  ('kbm_live_sender_gone', 's_live', 's_gone', 'm_live'),
  ('kbm_old_board', 's_old', 's_live', 'm_live'),
  ('kbm_gone_board', 's_gone', 's_live', 'm_live'),
  ('kbm_no_parent', 'b_nonexistent', 's_live', 'm_live');
`;

function seedRealDb(file) {
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA foreign_keys=OFF");
    db.exec(seedSql);
  } finally {
    db.close();
  }
}

function rowsOf(file, sql) {
  const db = new DatabaseSync(file);
  try { return db.prepare(sql).all(); } finally { db.close(); }
}
const column = (file, sql, name) => rowsOf(file, sql).map((r) => r[name]);
const sameSet = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const sqlLog = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean) : []);

if (want("2d")) {
  beginGroup("2d");
  console.log("== 2d) 真实 SQLite 金标准组 ==");
  seedRealDb(REAL_DB);
  fs.rmSync(REAL_LOG, { force: true });
  const realEnv = { KILO_DB: REAL_DB, KILO_EXE: REAL_WRAPPER, KSQLITE3: "", REAL_DB, REAL_SQL_LOG: REAL_LOG };
  const r = run(["--days", "30", "--no-vacuum", "--batch-part", "2"], realEnv);
  t("真实库：退出码 0", r.status === 0, `status=${r.status}\n${r.out.slice(-1200)}`);

  t("真实库：session 仅剩有效项", sameSet(column(REAL_DB, "SELECT id FROM session", "id"), ["s_live"]),
    column(REAL_DB, "SELECT id FROM session", "id").join(","));
  t("真实库：message 仅剩有效项", sameSet(column(REAL_DB, "SELECT id FROM message", "id"), ["m_live"]),
    column(REAL_DB, "SELECT id FROM message", "id").join(","));
  t("真实库：part 仅剩有效项", sameSet(column(REAL_DB, "SELECT id FROM part", "id"), [1]),
    column(REAL_DB, "SELECT id FROM part", "id").join(","));
  const todoKeys = rowsOf(REAL_DB, "SELECT session_id, position FROM todo").map((x) => `${x.session_id}|${x.position}`);
  t("真实库：todo 仅剩有效项（复合主键 rowid 分批）", sameSet(todoKeys, ["s_live|1"]), todoKeys.join(","));
  t("真实库：session_share 仅剩有效项", sameSet(column(REAL_DB, "SELECT id FROM session_share", "id"), ["share_live"]));
  t("真实库：session_context_epoch 仅剩有效项", sameSet(column(REAL_DB, "SELECT session_id FROM session_context_epoch", "session_id"), ["s_live"]));
  t("真实库：session_input 仅剩有效项", sameSet(column(REAL_DB, "SELECT id FROM session_input", "id"), ["input_live"]));
  t("真实库：session_message 仅剩有效项", sameSet(column(REAL_DB, "SELECT id FROM session_message", "id"), ["sm_live"]));
  t("真实库：有效 board 保留、孤儿 board 删除", sameSet(column(REAL_DB, "SELECT root_session_id FROM kilo_board", "root_session_id"), ["s_live"]),
    column(REAL_DB, "SELECT root_session_id FROM kilo_board", "root_session_id").join(","));
  t("真实库：board 消息只按父 board+root session 判定（sender 缺失存活/孤儿父删除）",
    sameSet(column(REAL_DB, "SELECT id FROM kilo_board_message", "id"), ["kbm_live", "kbm_live_sender_gone"]),
    column(REAL_DB, "SELECT id FROM kilo_board_message", "id").join(","));
  t("真实库：credential 未动", sameSet(column(REAL_DB, "SELECT id FROM credential", "id"), ["cred_live"]));
  const count = (table) => Number(rowsOf(REAL_DB, `SELECT COUNT(*) c FROM ${table}`)[0].c);
  t("真实库：event/event_sequence 清空", count("event") === 0 && count("event_sequence") === 0,
    `event=${count("event")} seq=${count("event_sequence")}`);

  const realSqls = sqlLog(REAL_LOG);
  const partDels = realSqls.filter((l) => /^DELETE FROM part WHERE rowid IN\b/.test(l));
  t("真实库：5 个孤儿 part 按 --batch-part 2 恰好 3 批", partDels.length === 3, `partDels=${partDels.length}`);
  t("真实库：两遍孤儿 part 均收敛（message 缺失 3→1 / session 缺失 2→0）",
    /orphan part: 3 -> 1/.test(r.out) && /orphan part: 2 -> 0/.test(r.out));
  const iKbm = realSqls.findIndex((l) => /^DELETE FROM kilo_board_message WHERE /.test(l));
  const iBoard = realSqls.findIndex((l) => /^DELETE FROM kilo_board WHERE /.test(l));
  t("真实库：首个 kbm DELETE 在首个 board DELETE 前", iKbm >= 0 && iBoard > iKbm, `kbm=${iKbm} board=${iBoard}`);
}

if (want("2e")) {
  beginGroup("2e");
  console.log("== 2e) 真实库 kbm 失败注入（跳过 board）==");
  seedRealDb(REAL_FAIL_DB);
  const db = new DatabaseSync(REAL_FAIL_DB);
  try {
    db.exec("PRAGMA foreign_keys=OFF");
    db.exec("CREATE TRIGGER fail_kbm_delete BEFORE DELETE ON kilo_board_message BEGIN SELECT RAISE(ABORT, 'forced kbm failure'); END;");
  } finally {
    db.close();
  }
  fs.rmSync(REAL_FAIL_LOG, { force: true });
  const r = run(["--days", "30", "--no-vacuum", "--batch-part", "2"], {
    KILO_DB: REAL_FAIL_DB, KILO_EXE: REAL_WRAPPER, KSQLITE3: "", REAL_DB: REAL_FAIL_DB, REAL_SQL_LOG: REAL_FAIL_LOG,
  });
  t("失败注入：退出码 1", r.status === 1, `status=${r.status}\n${r.out.slice(-1200)}`);
  const failSqls = sqlLog(REAL_FAIL_LOG);
  t("失败注入：没有 DELETE FROM kilo_board（不误匹配 kilo_board_message）",
    !failSqls.some((l) => /^DELETE FROM kilo_board WHERE /.test(l)),
    failSqls.filter((l) => /kilo_board/.test(l)).slice(-3).join(" | "));
  t("失败注入：所有 board 仍保留",
    sameSet(column(REAL_FAIL_DB, "SELECT root_session_id FROM kilo_board", "root_session_id"), ["s_live", "s_old", "s_gone"]),
    column(REAL_FAIL_DB, "SELECT root_session_id FROM kilo_board", "root_session_id").join(","));
  t("失败注入：输出明确 skip 警告", /skip: kilo_board_message .*跳过 kilo_board/.test(r.out), firstLine(/skip:[^\n]*/, r.out));
  t("失败注入：独立清理继续（session/part 收敛）",
    sameSet(column(REAL_FAIL_DB, "SELECT id FROM session", "id"), ["s_live"]) &&
    sameSet(column(REAL_FAIL_DB, "SELECT id FROM part", "id"), [1]),
    `session=${column(REAL_FAIL_DB, "SELECT id FROM session", "id").join(",")} part=${column(REAL_FAIL_DB, "SELECT id FROM part", "id").join(",")}`);
  // 2026-12-10：失败仍会刷新 updatedAt（活性证据），必须持久化 lastResult=failed，
  // 否则 POSIX 心跳只看新鲜度会把失败任务当健康。
  const failStatsFile = path.join(sand, "home", ".local", "state", "kilo", "maintenance", "db-stats.txt");
  const failStats = fs.existsSync(failStatsFile) ? fs.readFileSync(failStatsFile, "utf8") : "";
  t("失败注入：stats 持久化 lastResult=failed + failStreak=1",
    /^lastResult=failed$/m.test(failStats) && /^failStreak=1$/m.test(failStats) && /^failedAt=\S+$/m.test(failStats),
    failStats.replace(/\n/g, " | "));
}

// ── 2f) 完整性校验失败必须影响退出码（2026-12-10）──
// 旧版 quick_check/integrity_check 非 ok 或命令失败只打印告警，stats 仍记 ok、exit 0，
// 心跳会把“库可能已损坏”当健康。这里钉死 FAILED=1 → stats failed → exit 1。
if (want("2f")) {
  beginGroup("2f");
  console.log("== 2f) quick_check/integrity_check 失败必须 exit 1 ==");
  const home = path.join(sand, "home");
  const maintDir = path.join(home, ".local", "state", "kilo", "maintenance");
  const statsFile = path.join(maintDir, "db-stats.txt");
  fs.rmSync(maintDir, { recursive: true, force: true });
  let r = run(["--days", "30", "--no-vacuum"], { STUB_CHECK: "*** in database main ***" });
  t("quick_check 非 ok → exit 1", r.status === 1, `status=${r.status}`);
  t("输出明示校验异常", /校验异常/.test(r.out), firstLine(/校验异常[^\n]*/, r.out));
  t("末尾不再误报「数据未损坏」，改为完整性校验失败",
    /完整性校验失败/.test(r.out) && !/数据未损坏/.test(r.out));
  let stats = fs.existsSync(statsFile) ? fs.readFileSync(statsFile, "utf8") : "";
  t("非 ok：stats lastResult=failed", /^lastResult=failed$/m.test(stats), stats.replace(/\n/g, " | "));
  r = run(["--days", "30", "--no-vacuum"], { STUB_CHECK_RC: "2" });
  t("校验命令失败 → exit 1", r.status === 1, `status=${r.status}`);
  t("命令失败：输出明示校验命令失败", /校验命令失败/.test(r.out), firstLine(/校验[^\n]*/, r.out));
  stats = fs.existsSync(statsFile) ? fs.readFileSync(statsFile, "utf8") : "";
  t("命令失败：stats lastResult=failed", /^lastResult=failed$/m.test(stats));
  r = run(["--days", "30", "--no-vacuum"], { STUB_QUICK_CHECK_RC: "2", STUB_FULL_CHECK: "ok" });
  t("quick 瞬时失败但 full=ok → 不误报失败（以 full 复核为准）",
    r.status === 0 && /integrity: ok/.test(r.out), `status=${r.status} ${r.out.slice(-400)}`);
  stats = fs.existsSync(statsFile) ? fs.readFileSync(statsFile, "utf8") : "";
  t("full 复核健康：stats 恢复 lastResult=ok / failStreak=0",
    /^lastResult=ok$/m.test(stats) && /^failStreak=0$/m.test(stats));
  r = run(["--days", "30", "--no-vacuum"], { STUB_AV_RC: "1" });
  stats = fs.existsSync(statsFile) ? fs.readFileSync(statsFile, "utf8") : "";
  t("auto_vacuum 读取失败不写假 0，stats 明确 failed",
    r.status === 1 && /^lastResult=failed$/m.test(stats) && /^autoVacuum=$/m.test(stats),
    `status=${r.status} ${stats.replace(/\n/g, " | ")}`);

  // 第7轮查漏补缺：stats 被外部/旧版写入前导零 failStreak=09 时，$(( prev_streak + 1 )) 会把 09 当非法八进制
  // 触发 value too great for base（set -e 下中止 write_stats / 早失败半写 tmp 残留），必须 10# 十进制归一
  fs.mkdirSync(maintDir, { recursive: true });
  fs.writeFileSync(statsFile, "failStreak=09\nlastResult=failed\n", "utf8");
  r = run(["--days", "30", "--no-vacuum"], { STUB_AV_RC: "1" });
  stats = fs.existsSync(statsFile) ? fs.readFileSync(statsFile, "utf8") : "";
  t("write_stats 遇前导零 failStreak=09 按十进制累加为 10 且不中止写盘",
    r.status === 1 && /^lastResult=failed$/m.test(stats) && /^failStreak=10$/m.test(stats),
    `status=${r.status} ${stats.replace(/\n/g, " | ")}`);
  // 第8轮查漏补缺：长度钳制须先剥前导零再查 15 位（与 _set_int 口径一致）——16 字符补零值 8 不得被误归 0
  fs.writeFileSync(statsFile, "failStreak=000000000000008\nlastResult=failed\n", "utf8");
  r = run(["--days", "30", "--no-vacuum"], { STUB_AV_RC: "1" });
  stats = fs.existsSync(statsFile) ? fs.readFileSync(statsFile, "utf8") : "";
  t("write_stats 遇 16 字符补零 failStreak 剥前导零后按值 8 累加为 9",
    r.status === 1 && /^failStreak=9$/m.test(stats),
    `status=${r.status} ${stats.replace(/\n/g, " | ")}`);
  const tmpPath = `${statsFile}.tmp`;
  fs.rmSync(tmpPath, { recursive: true, force: true });
  fs.mkdirSync(tmpPath);
  fs.writeFileSync(statsFile, "lastResult=failed\nfailStreak=3\n", "utf8");
  r = run(["--days", "30", "--no-vacuum"], { STUB_AV_RC: "1" });
  stats = fs.existsSync(statsFile) ? fs.readFileSync(statsFile, "utf8") : "";
  t("write_stats 写 .tmp 失败（预占为目录）不中止脚本且旧 stats 保留",
    r.status === 1 && /^failStreak=3$/m.test(stats),
    `status=${r.status} ${stats.replace(/\n/g, " | ")}`);
  fs.rmSync(tmpPath, { recursive: true, force: true });
  const efHome = path.join(sand, "early-fail-octal-home");
  const efDir = path.join(efHome, ".local", "state", "kilo", "maintenance");
  fs.mkdirSync(efDir, { recursive: true });
  fs.writeFileSync(path.join(efDir, "db-stats.txt"), "lastResult=ok\nfailStreak=08\n", "utf8");
  const efEnv = { ...process.env, HOME: efHome, USERPROFILE: efHome, KILO_EXE: path.join(sand, "missing-kilo-octal.exe"), XDG_DATA_HOME: DATA, KILO_MAINT_STATS: "1" };
  delete efEnv.KILO_DB;
  const efRun = spawnSync(BASH, [DBMT, "--days", "30"], { encoding: "utf8", cwd: sand, env: efEnv });
  const efTxt = fs.existsSync(path.join(efDir, "db-stats.txt")) ? fs.readFileSync(path.join(efDir, "db-stats.txt"), "utf8") : "";
  t("write_early_failure 遇前导零 failStreak=08 写 failStreak=9 且无 .tmp 残留/半写",
    efRun.status === 1 && /^lastResult=failed$/m.test(efTxt) && /^failStreak=9$/m.test(efTxt)
      && !fs.existsSync(path.join(efDir, "db-stats.txt.tmp")),
    `status=${efRun.status} stats=${efTxt.replace(/\n/g, " | ")}`);
  fs.rmSync(statsFile, { force: true });
  // item 7：旧注释声称 storage 失败不影响退出码，实际行为已改为 FAILED=1——钉死两者同步。
  const dsrc = fs.readFileSync(DBMT, "utf8");
  t("storage-maintain 失败/缺 node 均置 FAILED=1（注释与行为同步）",
    /storage-maintain 失败[\s\S]{0,220}FAILED=1/.test(dsrc) &&
    /跳过 storage-maintain[\s\S]{0,120}FAILED=1/.test(dsrc));
}

// ── 3) --status：只读体检 + 空闲占比 + 维护建议 ──
if (want("3")) {
  beginGroup("3");
  console.log("== 3) --status 体检 ==");
  const r = run(["--status"], { STUB_PC: "2000", STUB_FC: "1000" });
  t("退出码 0", r.status === 0);
  t("--status 使用 full integrity_check（不将索引不一致报成 quick ok）", /integrity:\s+ok \(full\)/.test(r.out), firstLine(/integrity:[^\n]*/, r.out));
  t("打印「空闲页 / 有效页（空闲占比 N%）」", /可回收:\s+[\d.]+ GB 空闲页 \/ [\d.]+ GB 有效页（空闲占比 50%）/.test(r.out),
    firstLine(/可回收[^\n]*/, r.out));
  t("不写库（无 DELETE / VACUUM）", log().length === 0);
  // 引导死锁自诊断（2026-10-08）：auto_vacuum≠2 + 空闲占比≥阈值 → 必须显式报「引导死锁」；
  // auto_vacuum=2（健康态）→ 绝不报警。防「库被 Kilo 更新重置回 0 后静默膨胀无人知」回归。
  // 告警置于 IS_LIVE 判断之外（只看 auto_vacuum + 空闲占比），故 stub 副本库也能触发。
  t("死锁态(auto_vacuum=0 + 空闲 50%)报「引导死锁」", /引导死锁/.test(r.out), firstLine(/引导死锁[^\n]*/, r.out));
  const healthy = run(["--status"], { STUB_PC: "2000", STUB_FC: "1000", STUB_AV: "2" });
  t("健康态(auto_vacuum=2)不误报死锁", !/引导死锁/.test(healthy.out) && /auto_vacuum: 2/.test(healthy.out), firstLine(/auto_vacuum[^\n]*/, healthy.out));
  // IS_LIVE=1 分支用沙箱 HOME 复现：默认路径命中即视为真实库。旧写法直接扫真实 kilo.db，
  // 20GB 库上 integrity_check 要数分钟（实测），测试不该每次都扫用户真实库。
  const liveHome = path.join(sand, "live-home");
  const liveDbDir = path.join(liveHome, ".local", "share", "kilo");
  fs.mkdirSync(liveDbDir, { recursive: true });
  fs.copyFileSync(DB, path.join(liveDbDir, "kilo.db"));
  const liveEnv = { ...process.env, HOME: liveHome, USERPROFILE: liveHome, KILO_EXE: STUB, KSQLITE3: S3STUB, STUB_LOG: LOG, STUB_PC: "2000", STUB_FC: "1000", STUB_AV: "0" };
  delete liveEnv.KILO_DB;
  delete liveEnv.XDG_DATA_HOME;
  const live = spawnSync(BASH, [DBMT, "--status"], { encoding: "utf8", cwd: sand, env: liveEnv });
  t("默认路径(IS_LIVE)打印维护建议行（沙箱 HOME，不扫真实库）",
    /维护建议:/.test((live.stdout || "") + (live.stderr || "")), firstLine(/维护建议[^\n]*/, live.stdout || ""));
  const xdgDbDir = path.join(DATA, "kilo");
  fs.mkdirSync(xdgDbDir, { recursive: true });
  fs.copyFileSync(DB, path.join(xdgDbDir, "kilo.db"));
  const xdg = spawnSync(BASH, [DBMT, "--status"], { encoding: "utf8", cwd: sand, env: { ...liveEnv, HOME: path.join(sand, "xdg-home"), USERPROFILE: path.join(sand, "xdg-home"), XDG_DATA_HOME: DATA } });
  t("XDG_DATA_HOME 覆盖默认库路径", /维护建议:/.test((xdg.stdout || "") + (xdg.stderr || "")), firstLine(/维护建议[^\n]*/, xdg.stdout || ""));
  // --status 只读：即使库/可执行文件缺失也不得写 stats 或累加 failStreak。
  const statusHome = path.join(sand, "status-home");
  const statusEnv = { ...process.env, HOME: statusHome, USERPROFILE: statusHome, KILO_EXE: path.join(sand, "missing-kilo.exe"), XDG_DATA_HOME: DATA };
  delete statusEnv.KILO_DB;
  const statusFail = spawnSync(BASH, [DBMT, "--status"], { encoding: "utf8", cwd: sand, env: statusEnv });
  t("--status 提前失败不写维护 stats", statusFail.status === 1 && !fs.existsSync(path.join(statusHome, ".local", "state", "kilo", "maintenance", "db-stats.txt")), `status=${statusFail.status}`);
}

// ── 4) 参数校验：非法值必须在动手前被拒 ──
if (want("4")) {
  beginGroup("4");
  console.log("== 4) 参数校验 ==");
  t("--days 0 → exit 2（0 会删光当日消息）", run(["--days", "0"]).status === 2);
  t("--batch 0 → exit 2（否则 DELETE…LIMIT 0 死循环）", run(["--batch", "0"]).status === 2);
  t("未知参数 → exit 2", run(["--nope"]).status === 2);
  const early = run([], { KILO_EXE: path.join(sand, "missing-kilo.exe"), HOME: path.join(sand, "empty-home"), USERPROFILE: path.join(sand, "empty-home") });
  const earlyStatsFile = path.join(sand, "empty-home", ".local", "state", "kilo", "maintenance", "db-stats.txt");
  const earlyStats = fs.existsSync(earlyStatsFile) ? fs.readFileSync(earlyStatsFile, "utf8") : "";
  t("kilo.exe 缺失在清理前也持久化 lastResult=failed",
    early.status === 1 && /^lastResult=failed$/m.test(earlyStats) && /^failedAt=\S+$/m.test(earlyStats),
    `status=${early.status} ${earlyStats.replace(/\n/g, " | ")}`);
  // usage() 的 sed 区间锚点若改错，--help 会截断/为空（2026-10-08 五查修复过该锚点）
  const help = run(["--help"]);
  t("--help 列出 --ivac（usage 锚点回归）", help.status === 0 && /--ivac/.test(help.out), firstLine(/ivac[^\n]*/, help.out));

  // 三种入口 --help 字节一致：文件调用 / 相对路径调用 / bash -s stdin 调用（stdin 下 $0=BASH_SOURCE=bash，
  // 旧实现读 "$0" 得到 0 行且 exit 0；cwd 放同名 decoy 文件 `bash` 也不能误读 decoy）。
  const srcLines = fs.readFileSync(DBMT, "utf8").split(/\r?\n/);
  const uStart = srcLines.findIndex((l) => l.startsWith("# 用法："));
  const uEnd = srcLines.findIndex((l) => l.startsWith("#   ./db-maintain.sh --ivac-rounds"));
  const expectedUsage = srcLines.slice(uStart, uEnd + 1).map((l) => l.replace(/^# ?/, "")).join("\n") + "\n";
  const decoyCwd = path.join(sand, "help-decoy-cwd");
  fs.mkdirSync(decoyCwd, { recursive: true });
  fs.writeFileSync(path.join(decoyCwd, "bash"), "not the script\n");
  const helpFile = spawnSync(BASH, [DBMT, "--help"], { encoding: "utf8", cwd: sand });
  const helpRel = spawnSync(BASH, ["./db-maintain.sh", "--help"], { encoding: "utf8", cwd: path.dirname(DBMT) });
  const helpStdin = spawnSync(BASH, ["-s", "--", "--help"], { encoding: "utf8", cwd: decoyCwd, input: fs.readFileSync(DBMT, "utf8") });
  t("--help 三入口（文件 / ./相对 / bash -s stdin 含 decoy bash）exit 0 且输出与头注释逐字节一致",
    helpFile.status === 0 && helpFile.stdout === expectedUsage &&
    helpRel.status === 0 && helpRel.stdout === expectedUsage &&
    helpStdin.status === 0 && helpStdin.stdout === expectedUsage,
    `file=${helpFile.status}/${helpFile.stdout?.length} rel=${helpRel.status}/${helpRel.stdout?.length} stdin=${helpStdin.status}/${helpStdin.stdout?.length} expected=${expectedUsage.length}`);

  // gb() round-half-even 精确半分位（旧半进位把 128MiB=0.125 打成 0.13，awk printf %.2f 为 0.12）；truncate 造稀疏大文件零 IO 成本。
  const mkSparse = (name, bytes) => { const p = path.join(sand, name); fs.closeSync(fs.openSync(p, "w")); fs.truncateSync(p, bytes); return p; };
  const f128 = mkSparse("gb-128m.db", 128 * 1024 * 1024);
  mkSparse("gb-128m.db-wal", 384 * 1024 * 1024); // 0.375 → 0.38（奇进偶）
  const gbRunA = run(["--status"], { KILO_DB: f128, KILO_WRITERS: "0" });
  const f640 = mkSparse("gb-640m.db", 640 * 1024 * 1024); // 0.625 → 0.62（偶舍）
  mkSparse("gb-640m.db-wal", 48 * 1024 * 1024); // 0.046875 非半分位 → 0.05
  const gbRunB = run(["--status"], { KILO_DB: f640, KILO_WRITERS: "0" });
  t("gb() 与 awk %.2f 半分位舍入一致（0.125→0.12 / 0.375→0.38 / 0.625→0.62 / 0.046875→0.05）",
    gbRunA.status === 0 && gbRunA.out.includes("(0.12 GB, WAL 0.38 GB)") &&
    gbRunB.status === 0 && gbRunB.out.includes("(0.62 GB, WAL 0.05 GB)"),
    `${firstLine(/文件:[^\n]*/, gbRunA.out)} | ${firstLine(/文件:[^\n]*/, gbRunB.out)}`);

  // writers() 去死缓存 + 调用点复用：--status 有写者建议段只起一次 tasklist（旧实现 elif 双 $(writers) 起 2 次，合计 3 次）
  const liveData = path.join(sand, "live-data");
  const liveDbDir = path.join(liveData, "kilo");
  fs.mkdirSync(liveDbDir, { recursive: true });
  fs.copyFileSync(DB, path.join(liveDbDir, "kilo.db"));
  const fakeBin = path.join(sand, "fake-bin");
  fs.mkdirSync(fakeBin, { recursive: true });
  const pgrepStub = path.join(fakeBin, "pgrep");
  fs.writeFileSync(pgrepStub, "#!/bin/bash\nexit 1\n", "utf8");
  fs.chmodSync(pgrepStub, 0o755);
  const tlLog = path.join(sand, "tasklist.log");
  const tlStub = path.join(fakeBin, "tasklist");
  fs.writeFileSync(tlStub, `#!/bin/bash\nprintf 'call\\n' >>"\${TL_LOG}"\nprintf 'kilo.exe  123 Console  1  10,000 K\\nkilo.exe  456 Console  1  11,000 K\\n'\n`, "utf8");
  fs.chmodSync(tlStub, 0o755);
  const liveEnv = { ...process.env, KILO_EXE: STUB, KSQLITE3: S3STUB, STUB_LOG: LOG, S3_LOG: S3LOG, ORPHAN_FILE: ORPHAN,
    XDG_DATA_HOME: liveData, HOME: path.join(sand, "live-home"), USERPROFILE: path.join(sand, "live-home"),
    PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`, TL_LOG: tlLog };
  delete liveEnv.KILO_DB;
  delete liveEnv.KILO_WRITERS;
  fs.rmSync(tlLog, { force: true });
  const stW = spawnSync(BASH, [DBMT, "--status"], {
    encoding: "utf8", cwd: sand,
    env: { ...liveEnv, STUB_PC: "1000", STUB_FC: "800", STUB_AV: "0" }, // 空闲 80% ≥ 25%，AV_MODE≠2，命中 2 个写者建议分支
  });
  const tlCalls = fs.existsSync(tlLog) ? fs.readFileSync(tlLog, "utf8").trim().split("\n").filter(Boolean).length : 0;
  t("--status 有写者建议段复用单次 writers 结果（tasklist 仅体检行+建议段共 2 次，非 3 次）且文案正确",
    stW.status === 0 && tlCalls === 2 && stW.stdout.includes("kilo 写者:  2 个进程") && stW.stdout.includes("维护建议:   Kilo 有写者"),
    `status=${stW.status} tasklistCalls=${tlCalls}`);
}

// ── 5) storage-maintain 的 MSYS 路径转换 ──
// 背景（真实事故）：原生 node 收到 /d/work/... 会解析成 D:\d\work\... → MODULE_NOT_FOUND，
// 回收步骤因此静默失败。断言正向可用 + 反向确实会炸。
if (want("5")) {
  beginGroup("5");
  console.log("== 5) storage-maintain 路径转换 ==");
  const src = fs.readFileSync(DBMT, "utf8");
  t("源码经 cygpath -m 转换后调用", /STORAGE_SCRIPT="\$\(cygpath -m /.test(src) && /"\$NODE_BIN" "\$STORAGE_SCRIPT"/.test(src));
  if (process.platform === "win32") {
    const convRes = spawnSync(CYGPATH, ["-m", path.join(here, "storage-maintain.mjs").replace(/\\/g, "/")], { encoding: "utf8" });
    const conv = String(convRes.stdout ?? "").trim();
    t("cygpath -m 产出 D:/ 形式", convRes.status === 0 && /^[A-Z]:\//.test(conv), conv || `cygpath 不可用（${CYGPATH}）`);
    const good = spawnSync(process.execPath, [conv, "--status", "--data-dir", DATA], { encoding: "utf8" });
    t("转换后的路径真能跑（非 MODULE_NOT_FOUND）", good.status === 0 && !/MODULE_NOT_FOUND/.test(good.stderr || ""),
      `status=${good.status}`);
  } else {
    // 非 MSYS 环境（macOS/Linux）没有 cygpath：脚本按原样使用仓库内路径，这条只在 Windows 有意义。
    t("非 MSYS 环境原样使用 STORAGE_SCRIPT（无 cygpath 分支）",
      /STORAGE_SCRIPT="\$SCRIPT_DIR\/scripts\/storage-maintain\.mjs"/.test(src));
  }
  const bad = spawnSync(process.execPath, ["/d/work/kilo-runtime/scripts/storage-maintain.mjs", "--status"], { encoding: "utf8" });
  t("（反证）未转换的 /d/... 确实 MODULE_NOT_FOUND", /MODULE_NOT_FOUND|Cannot find module/.test(bad.stderr || ""));
}

// ── 5b) storage-maintain 失败必须进入 stats 与最终退出码 ──
if (want("5b")) {
  beginGroup("5b");
  console.log("== 5b) storage 失败可观测 ==");
  const wrapperDir = path.join(sand, "node-fail-storage");
  fs.mkdirSync(wrapperDir, { recursive: true });
  const nodeWrapper = path.join(wrapperDir, "node");
  fs.writeFileSync(nodeWrapper, "#!/bin/bash\ncase \"${1:-}\" in\n  *storage-maintain.mjs) echo 'simulated storage failure' >&2; exit 42 ;;\nesac\nexec \"$REAL_NODE\" \"$@\"\n", "utf8");
  fs.chmodSync(nodeWrapper, 0o755);
  const r = run(["--days", "30"], {
    REAL_NODE: process.execPath,
    PATH: `${wrapperDir}${path.delimiter}${process.env.PATH ?? ""}`,
  });
  t("storage 失败不中断 DB 清理但最终 exit 1",
    r.status === 1 && /simulated storage failure/.test(r.out) && /有语句失败/.test(r.out),
    `status=${r.status} ${r.out.slice(-500)}`);
  t("storage 失败前 WAL checkpoint 仍执行", log().includes("checkpoint"));
  const statsFile = path.join(sand, "home", ".local", "state", "kilo", "maintenance", "db-stats.txt");
  const stats = fs.existsSync(statsFile) ? fs.readFileSync(statsFile, "utf8") : "";
  t("storage 失败写 lastResult=failed（心跳不再按新鲜 updatedAt 误判健康）",
    /^lastResult=failed$/m.test(stats) && /^failedAt=\S+$/m.test(stats), stats.replace(/\n/g, " | "));

  // 2026-12-11：storage-maintain exit 2 = 部分缓存删除失败（其脚本头契约：0 正常 /
  // 1 参数或目录不可读 / 2 删除存在失败）。DB 的 DELETE/checkpoint/integrity 已成功时，
  // 整轮不能记 failed（否则 lastDb 永不更新、每日重试恒报失败），只留 partial 警告。
  const partialDir = path.join(sand, "node-partial-storage");
  fs.mkdirSync(partialDir, { recursive: true });
  const partialWrapper = path.join(partialDir, "node");
  fs.writeFileSync(partialWrapper, "#!/bin/bash\ncase \"${1:-}\" in\n  *storage-maintain.mjs) echo 'simulated partial storage deletion' >&2; exit 2 ;;\nesac\nexec \"$REAL_NODE\" \"$@\"\n", "utf8");
  fs.chmodSync(partialWrapper, 0o755);
  const rp = run(["--days", "30"], {
    REAL_NODE: process.execPath,
    PATH: `${partialDir}${path.delimiter}${process.env.PATH ?? ""}`,
  });
  t("storage exit 2（部分删除失败）不把整轮标失败，整体 exit 0",
    rp.status === 0 && /storage-maintain partial/.test(rp.out) && !/有语句失败/.test(rp.out),
    `status=${rp.status} ${rp.out.slice(-500)}`);
  t("storage exit 2 时 WAL checkpoint 仍执行", log().includes("checkpoint"));
  const statsPartial = fs.existsSync(statsFile) ? fs.readFileSync(statsFile, "utf8") : "";
  t("storage exit 2 时 stats 保持 lastResult=ok / failStreak=0（lastDb 可更新）",
    /^lastResult=ok$/m.test(statsPartial) && /^failStreak=0$/m.test(statsPartial),
    statsPartial.replace(/\n/g, " | "));
  const dsrc = fs.readFileSync(DBMT, "utf8");
  t("storage 调用使用解析后的 NODE_BIN（不被 PATH 首位 v14 绕过）",
    /NODE_BIN/.test(dsrc) && /"\$NODE_BIN" "\$STORAGE_SCRIPT"/.test(dsrc));
  t("reclaim-intent 解析也使用 NODE_BIN，无法解析时保留到下一轮",
    /"\$NODE_BIN" -e/.test(dsrc) && /保留 reclaim-intent 到下一轮/.test(dsrc));
  t("cutoff 不再依赖 node（node 缺失不会在清理前中止）",
    /CUTOFF=\$\(\(/.test(dsrc) && !/CUTOFF=\$\(node -e/.test(dsrc));
}

// ── 6) 引导死锁 flag / db-stats 闭环（2026-11-04 全自动化）──
if (want("6")) {
  beginGroup("6");
  console.log("== 6) flag/stats 闭环 ==");
  // 本组 live 分支（删 KILO_DB）按 XDG_DATA_HOME=$DATA 定位 $DATA/kilo/kilo.db 作为 live 库；
  // 显式自备该文件，不再隐式依赖组 3 测试 XDG 路径时顺带留下的副本（支持任意分片/任意组序）。
  const xdgLiveKiloDir = path.join(DATA, "kilo");
  fs.mkdirSync(xdgLiveKiloDir, { recursive: true });
  fs.copyFileSync(DB, path.join(xdgLiveKiloDir, "kilo.db"));
  const homeDir = path.join(sand, "home");
  const maintDir = path.join(homeDir, ".local", "state", "kilo", "maintenance");
  const flagFile = path.join(maintDir, "vacuum-needed.flag");
  const statsFile = path.join(maintDir, "db-stats.txt");

  // 6a) 健康态（AV=2）：写 stats、不写 flag；幂等清掉手工遗留的 flag
  fs.rmSync(maintDir, { recursive: true, force: true });
  let r = run(["--days", "30"], { STUB_PC: "2000", STUB_FC: "100", STUB_AV: "2", KILO_WRITERS: "3" });
  t("健康态 run 退出码 0", r.status === 0, `status=${r.status} ${r.out.slice(-400)}`);
  let stats = fs.existsSync(statsFile) ? fs.readFileSync(statsFile, "utf8") : "";
  t("stats 产出（updatedAt/dbBytes/freeBytes/freePct/autoVacuum=2）",
    /^updatedAt=\S+$/m.test(stats) && /^dbBytes=\d+$/m.test(stats) && /^freeBytes=\d+$/m.test(stats)
      && /^freePct=\d+$/m.test(stats) && /^autoVacuum=2$/m.test(stats),
    stats.replace(/\n/g, " | "));
  t("健康态不写 flag", !fs.existsSync(flagFile));
  const firstDbBytes = (/^dbBytes=(\d+)$/m.exec(stats) || [])[1];
  const firstFreeBytes = (/^freeBytes=(\d+)$/m.exec(stats) || [])[1];
  r = run(["--days", "30"], { STUB_PC: "2000", STUB_FC: "100", STUB_AV: "2", KILO_WRITERS: "3" });
  stats = fs.existsSync(statsFile) ? fs.readFileSync(statsFile, "utf8") : "";
  t("stats prev 链：第二轮内嵌 prevBytes=第一轮 dbBytes",
    new RegExp(`^prevBytes=${firstDbBytes}$`, "m").test(stats) && /^prevUpdatedAt=\S+$/m.test(stats),
    stats.split("\n").slice(0, 2).join(" | "));
  t("stats prevFree 链：第二轮内嵌 prevFreeBytes=第一轮 freeBytes（心跳空闲页收敛判定读它）",
    new RegExp(`^prevFreeBytes=${firstFreeBytes}$`, "m").test(stats),
    stats.split("\n").slice(0, 3).join(" | "));
  // 2026-12-10 新增：持久历史（心跳找 ≥24h 基线用）+ 本轮成败状态
  const historyFile = path.join(maintDir, "db-stats-history.jsonl");
  const histLines = fs.existsSync(historyFile)
    ? fs.readFileSync(historyFile, "utf8").trim().split("\n").filter(Boolean) : [];
  t("stats 历史持久化：每轮一行 JSON 快照（供心跳找 ≥24h 基线）",
    histLines.length >= 2 && histLines.every((l) => {
      try {
        const o = JSON.parse(l);
        return typeof o.at === "string" && Number.isFinite(o.dbBytes) && Number.isFinite(o.freeBytes);
      } catch { return false; }
    }), `lines=${histLines.length}`);
  t("健康 stats 持久化 lastResult=ok / failStreak=0",
    /^lastResult=ok$/m.test(stats) && /^failStreak=0$/m.test(stats));

  // 离线副本（KILO_DB 覆盖）演练绝不能删 live flag（2026-12-10 修）
  fs.writeFileSync(flagFile, "unresolvedSince=2020-01-01T00:00:00Z\n");
  r = run(["--days", "30"], { STUB_PC: "2000", STUB_FC: "100", STUB_AV: "2", KILO_WRITERS: "3" });
  t("离线副本 AV=2 run 不清 live flag（演练不污染生产）", fs.existsSync(flagFile));

  // live 库且实测 auto_vacuum=2 → 清 stale flag
  const statsLiveHome = path.join(sand, "stats-live-home");
  const statsLiveDbDir = path.join(statsLiveHome, ".local", "share", "kilo");
  fs.mkdirSync(statsLiveDbDir, { recursive: true });
  fs.copyFileSync(DB, path.join(statsLiveDbDir, "kilo.db"));
  const statsLiveEnv = { ...process.env, HOME: statsLiveHome, USERPROFILE: statsLiveHome,
    KILO_EXE: STUB, KSQLITE3: S3STUB, STUB_LOG: LOG, S3_LOG: S3LOG, ORPHAN_FILE: ORPHAN,
    XDG_DATA_HOME: DATA, STUB_PC: "2000", STUB_FC: "100", STUB_AV: "2", KILO_WRITERS: "3" };
  delete statsLiveEnv.KILO_DB;
  delete statsLiveEnv.KILO_MAINT_STATS;
  const statsLiveFlag = path.join(statsLiveHome, ".local", "state", "kilo", "maintenance", "vacuum-needed.flag");
  fs.mkdirSync(path.dirname(statsLiveFlag), { recursive: true });
  fs.writeFileSync(statsLiveFlag, "unresolvedSince=2020-01-01T00:00:00Z\n");
  r = spawnSync(BASH, [DBMT, "--days", "30"], { encoding: "utf8", cwd: sand, env: statsLiveEnv });
  t("live AV=2 run 清掉遗留 flag（自愈闭环另一半）",
    r.status === 0 && !fs.existsSync(statsLiveFlag), `status=${r.status} out=${((r.stdout || "") + (r.stderr || "")).slice(-800)}`);

  // live 从 auto_vacuum=0 成功转换 → 最终实测 2 → 清 flag。旧版在转换前按初始 AV_MODE
  // 清，转换成功路径反而留 stale flag；本用例用可编程 AV 状态文件端到端钉死顺序。
  const convHome = path.join(sand, "stats-conv-home");
  const convDbDir = path.join(convHome, ".local", "share", "kilo");
  fs.mkdirSync(convDbDir, { recursive: true });
  fs.copyFileSync(DB, path.join(convDbDir, "kilo.db"));
  const convAvFile = path.join(sand, "conv-av.txt");
  fs.rmSync(convAvFile, { force: true });
  const convEnv = { ...process.env, HOME: convHome, USERPROFILE: convHome,
    KILO_EXE: STUB, KSQLITE3: S3STUB, STUB_LOG: LOG, S3_LOG: S3LOG, ORPHAN_FILE: ORPHAN,
    XDG_DATA_HOME: DATA, STUB_PC: "2000", STUB_FC: "1000", STUB_AV: "0",
    S3_AV_FILE: convAvFile, VACUUM_MIN_PCT: "25", KILO_WRITERS: "0" };
  delete convEnv.KILO_DB;
  delete convEnv.KILO_MAINT_STATS;
  const convFlag = path.join(convHome, ".local", "state", "kilo", "maintenance", "vacuum-needed.flag");
  fs.mkdirSync(path.dirname(convFlag), { recursive: true });
  fs.writeFileSync(convFlag, "unresolvedSince=2020-01-01T00:00:00Z\n");
  r = spawnSync(BASH, [DBMT, "--days", "30"], { encoding: "utf8", cwd: sand, env: convEnv });
  const convOut = (r.stdout || "") + (r.stderr || "");
  t("live 从 auto_vacuum=0 成功转换后清 flag（不再留 stale flag）",
    r.status === 0 && !fs.existsSync(convFlag) && /auto_vacuum=2 已转换/.test(convOut),
    `status=${r.status} flag=${fs.existsSync(convFlag)} ${firstLine(/auto_vacuum=2 已转换[^\n]*/, convOut)}`);

  // 6b) 引导死锁（AV≠2 + 有写者 + live 库默认路径）：写 flag 且 unresolvedSince 不刷新
  const lockHome = path.join(sand, "lock-home");
  const lockDbDir = path.join(lockHome, ".local", "share", "kilo");
  fs.mkdirSync(lockDbDir, { recursive: true });
  fs.copyFileSync(DB, path.join(lockDbDir, "kilo.db"));
  const lockEnv = { ...process.env, HOME: lockHome, USERPROFILE: lockHome, KILO_EXE: STUB, KSQLITE3: S3STUB,
    STUB_LOG: LOG, S3_LOG: S3LOG, ORPHAN_FILE: ORPHAN, XDG_DATA_HOME: DATA,
    STUB_PC: "2000", STUB_FC: "1000", STUB_AV: "0", KILO_WRITERS: "3" };
  delete lockEnv.KILO_DB;
  delete lockEnv.KILO_MAINT_STATS;
  const lockFlag = path.join(lockHome, ".local", "state", "kilo", "maintenance", "vacuum-needed.flag");
  r = spawnSync(BASH, [DBMT, "--days", "30"], { encoding: "utf8", cwd: sand, env: lockEnv });
  t("死锁态 run 退出码 0（门禁降级不中止）", r.status === 0, `status=${r.status}`);
  const out = (r.stdout || "") + (r.stderr || "");
  t("死锁态提示已写 flag（不再让用户手动关 Kilo）", /已写 vacuum-needed\.flag/.test(out), firstLine(/已写[^\n]*/, out));
  t("flag 已写入", fs.existsSync(lockFlag));
  const flag1 = fs.existsSync(lockFlag) ? fs.readFileSync(lockFlag, "utf8") : "";
  t("flag 含 unresolvedSince + reason（首帧固定）",
    /^unresolvedSince=\S+$/m.test(flag1) && /^reason=auto_vacuum=0/m.test(flag1), flag1.replace(/\n/g, " | "));
  r = spawnSync(BASH, [DBMT, "--days", "30"], { encoding: "utf8", cwd: sand, env: lockEnv });
  const flag2 = fs.existsSync(lockFlag) ? fs.readFileSync(lockFlag, "utf8") : "";
  t("第二轮不刷新 unresolvedSince（裁决阻断项：按 mtime 判超时会永久卡死）",
    flag1 !== "" && flag2 !== "" &&
    (/^unresolvedSince=(\S+)$/m.exec(flag1) || [])[1] === (/^unresolvedSince=(\S+)$/m.exec(flag2) || [])[1]
      && /^lastAttempt=/m.test(flag2), flag2.split("\n").filter(Boolean).join(" | "));

  // 6c) --status 保持只读：不写 stats、不写 flag
  fs.rmSync(maintDir, { recursive: true, force: true });
  r = run(["--status"], { STUB_PC: "2000", STUB_FC: "1000", STUB_AV: "0", KILO_WRITERS: "3" });
  t("--status 不写 stats/flag（只读红线）", !fs.existsSync(statsFile) && !fs.existsSync(flagFile));
}

// ── 7) reclaim-intent 意图消费（MoA P0-4，2026-11-04）──
// 心跳发现「日增 > 回收上限」时原子写 {issuedAt, rounds}；db-maintain 消费侧钉死：
// clamp 20..40、24h 新鲜度、单次消费（rename 出 consumed-<stamp> 审计副本）。
if (want("7")) {
  beginGroup("7");
  console.log("== 7) reclaim-intent 意图消费 ==");
  const homeDir = path.join(sand, "home");
  const maintDir = path.join(homeDir, ".local", "state", "kilo", "maintenance");
  const intentFile = path.join(maintDir, "reclaim-intent.json");
  const RUNENV = { STUB_PC: "2000", STUB_FC: "100", STUB_AV: "2", KILO_WRITERS: "3" };
  const resetIntent = (payload) => {
    fs.rmSync(maintDir, { recursive: true, force: true });
    fs.mkdirSync(maintDir, { recursive: true });
    if (payload) fs.writeFileSync(intentFile, JSON.stringify(payload) + "\n");
  };

  // 7a) 无意图：不影响主流程、无提示
  resetIntent(null);
  let r = run(["--days", "30"], RUNENV);
  t("无意图 run 正常退出", r.status === 0, `status=${r.status}`);
  t("无意图不提示 intent", !/intent/.test(r.out));

  // 7b) 新鲜意图 rounds=40：消费 + 提示 + rename 单次消费
  resetIntent({ issuedAt: new Date().toISOString(), rounds: 40 });
  r = run(["--days", "30"], RUNENV);
  t("新鲜意图被消费（rounds=40 提示）", /intent: 消费 reclaim-intent（rounds=40/.test(r.out), firstLine(/intent:[^\n]*/, r.out));
  t("退出码 0", r.status === 0, `status=${r.status}`);
  t("原意图文件已消费（rename 单次消费）", !fs.existsSync(intentFile));
  const consumed = fs.readdirSync(maintDir).filter((f) => f.startsWith("reclaim-intent.json.consumed-"));
  t("留下 consumed-<stamp> 审计副本", consumed.length === 1, consumed.join(","));

  // 7c) 过期意图（3 天前）：忽略 + 消费掉，不留原地重复消费
  resetIntent({ issuedAt: new Date(Date.now() - 3 * 86400000).toISOString(), rounds: 40 });
  r = run(["--days", "30"], RUNENV);
  t("过期意图被忽略提示", /intent: reclaim-intent 过期\/非法已忽略/.test(r.out), firstLine(/intent:[^\n]*/, r.out));
  t("过期意图也被消费（不留原地）", !fs.existsSync(intentFile));
  t("过期场景退出码 0", r.status === 0, `status=${r.status}`);

  // 7d) rounds=0（非法低值）：硬夹到 20（伪造文件最坏效果=多耗 IO）
  resetIntent({ issuedAt: new Date().toISOString(), rounds: 0 });
  r = run(["--days", "30"], RUNENV);
  t("rounds=0 clamp 到 20", /intent: 消费 reclaim-intent（rounds=20/.test(r.out), firstLine(/intent:[^\n]*/, r.out));

  // 7e) rounds=99（非法高值）：硬夹到 40
  resetIntent({ issuedAt: new Date().toISOString(), rounds: 99 });
  r = run(["--days", "30"], RUNENV);
  t("rounds=99 clamp 到 40", /intent: 消费 reclaim-intent（rounds=40/.test(r.out), firstLine(/intent:[^\n]*/, r.out));

  // 7i) 显式 --ivac-rounds 严格优先（2026-12-11）：IVAC_ROUNDS_AUTO=0 时 intent 只
  // 单次消费 + 提示保留显式值，不得覆盖。5=低于 intent 下限（不能被抬高），
  // 100=高于 intent 上限（不能被压低）。
  const IVAC_ENV = { ...RUNENV, STUB_PC: "1000000", STUB_FC: "850764", VACUUM_MIN_PCT: "100", KILO_WRITERS: "0" };
  resetIntent({ issuedAt: new Date().toISOString(), rounds: 40 });
  r = run(["--days", "30", "--ivac-rounds", "5"], IVAC_ENV);
  t("显式 --ivac-rounds 5 不被 intent 40 抬高",
    r.status === 0 && /最多 5 趟/.test(r.out) && /保留显式 --ivac-rounds=5/.test(r.out),
    `status=${r.status} ${firstLine(/incremental_vacuum[^\n]*/, r.out)} ${firstLine(/intent:[^\n]*/, r.out)}`);
  t("显式 5 场景意图仍被单次消费", !fs.existsSync(intentFile));

  resetIntent({ issuedAt: new Date().toISOString(), rounds: 20 });
  r = run(["--days", "30", "--ivac-rounds", "100"], IVAC_ENV);
  t("显式 --ivac-rounds 100 不被 intent 20 压低",
    r.status === 0 && /最多 100 趟/.test(r.out) && /保留显式 --ivac-rounds=100/.test(r.out),
    `status=${r.status} ${firstLine(/incremental_vacuum[^\n]*/, r.out)} ${firstLine(/intent:[^\n]*/, r.out)}`);
  t("显式 100 场景意图也被消费", !fs.existsSync(intentFile));

  // 7j) 自动模式 intent 只抬高下限：400000 页按 20000/趟需 21 趟，intent 40 → 40 趟。
  resetIntent({ issuedAt: new Date().toISOString(), rounds: 40 });
  r = run(["--days", "30"], { ...IVAC_ENV, STUB_FC: "400000" });
  t("自动模式 intent 抬高下限（40 趟 > freelist 所需 21）",
    r.status === 0 && /最多 40 趟/.test(r.out),
    `status=${r.status} ${firstLine(/incremental_vacuum[^\n]*/, r.out)}`);

  // 7g) full VACUUM 同样消费旧意图，避免陈旧文件阻断后续下发
  resetIntent({ issuedAt: new Date().toISOString(), rounds: 40 });
  r = run(["--days", "30", "--force"], { ...RUNENV, STUB_FC: "1000" });
  t("full VACUUM 也消费 reclaim-intent（不再永久遗留）",
    r.status === 0 && !fs.existsSync(intentFile) && (log().includes("vacuum") || s3log().includes("s3convert")),
    `status=${r.status} intent=${fs.existsSync(intentFile)}`);

  // 7h) issuedAt 只能是数据，不得经 node argv 变成 --require 选项
  const canary = path.join(sand, "intent-injected-canary");
  const evil = path.join(sand, "intent-evil.cjs");
  fs.writeFileSync(evil, `require("fs").writeFileSync(${JSON.stringify(canary)}, "executed");\n`);
  resetIntent({ issuedAt: `--require=${evil}`, rounds: 40 });
  r = run(["--days", "30"], RUNENV);
  t("forgeable issuedAt 经环境变量传入（--require 不执行、按过期/非法消费）",
    r.status === 0 && !fs.existsSync(canary) && !fs.existsSync(intentFile), `status=${r.status}`);

  // 7f) --status 只读红线：不消费意图
  resetIntent({ issuedAt: new Date().toISOString(), rounds: 40 });
  r = run(["--status"], RUNENV);
  t("--status 不消费意图（只读红线）", fs.existsSync(intentFile), `status=${r.status}`);
}

if (want("8")) {
  beginGroup("8");
  console.log("== 8) 提速加固回归（临时文件回退 / 退出清理 / 库大小探测不依赖 $0）==");
  const statusEnv = { STUB_PC: "2000", STUB_FC: "1000", STUB_AV: "0", KILO_WRITERS: "3" };

  const r1 = run(["--status"], { ...statusEnv, TMPDIR: path.join(sand, "no-such-tmpdir") });
  t("TMPDIR 不可写时回退命令替换（--status 仍 exit 0 且无 FAIL）",
    r1.status === 0 && /体检/.test(r1.out) && !/FAIL: /.test(r1.out),
    `status=${r1.status} ${firstLine(/FAIL[^\n]*/, r1.out)}`);

  const tmpDir = fs.mkdtempSync(path.join(sand, "tmpdir-"));
  const r2 = run(["--status"], { ...statusEnv, TMPDIR: tmpDir });
  const residue = fs.readdirSync(tmpDir).filter((f) => /^kilo-db-maintain\..*q(out|err)/.test(f));
  t("退出后临时输出文件被清理（无 kilo-db-maintain.*qout/qerr* 残留）",
    r2.status === 0 && residue.length === 0, `status=${r2.status} residue=${residue.join(",")}`);

  // 第5轮查漏补缺（2026-12-29）：read_pragma 16 位溢出回落 0 的既有行为钉死（此前无测试覆盖）
  const rBig = run(["--status"], { ...statusEnv, STUB_PC: "9999999999999999", STUB_FC: "9999999999999999" });
  t("PRAGMA 16 位数字回落 0（不回绕、不误算可回收体积）",
    rBig.status === 0 && !/可回收:/.test(rBig.out) && !/FAIL: /.test(rBig.out),
    `status=${rBig.status} ${firstLine(/可回收[^\n]*/, rBig.out)}`);

  // 第5轮查漏补缺：SIGTERM 中断也必须清理临时文件（bash 对未 trap 的信号直接终止不执行
  // EXIT trap，旧实现会残留含 SQL 输出的 qout/qerr）；外层 bash 后台起脚本、3s 后 TERM、
  // 断言 SIGEXIT 143 与零残留（STUB_SLOW 让首个查询睡 10s 制造稳定中断窗口）。
  const sigTmp = fs.mkdtempSync(path.join(sand, "sig-tmp-"));
  try {
    const rSig = spawnSync(BASH, ["-c", '"$0" --status & p=$!; sleep 3; kill -TERM "$p" 2>/dev/null; wait "$p"; echo "SIGEXIT:$?"', DBMT], {
      encoding: "utf8", cwd: sand, timeout: 30000,
      env: { ...process.env, KILO_DB: DB, KILO_EXE: STUB, KSQLITE3: S3STUB, STUB_LOG: LOG, S3_LOG: S3LOG, ORPHAN_FILE: ORPHAN,
        XDG_DATA_HOME: DATA, HOME: path.join(sand, "home"), USERPROFILE: path.join(sand, "home"),
        KILO_WRITERS: "0", TMPDIR: sigTmp, STUB_SLOW: "10" },
    });
    const sigResidue = fs.readdirSync(sigTmp).filter((f) => /^kilo-db-maintain\..*q(out|err)/.test(f));
    t("SIGTERM 中断也清理 qout/qerr 临时文件（信号 trap exit 复用 EXIT 清理）",
      /SIGEXIT:143/.test(rSig.stdout || "") && sigResidue.length === 0,
      `status=${rSig.status} stdoutTail=${(rSig.stdout || "").slice(-120)} residue=${JSON.stringify(sigResidue)}`);
  } finally {
    fs.rmSync(sigTmp, { recursive: true, force: true });
  }

  const bigDb = path.join(sand, "big-copy.db");
  fs.writeFileSync(bigDb, Buffer.alloc(12 * 1024 * 1024, 1));
  const stdinEnv = { ...process.env, KILO_DB: bigDb, KILO_EXE: STUB, KSQLITE3: S3STUB, STUB_LOG: LOG, S3_LOG: S3LOG,
    ORPHAN_FILE: ORPHAN, XDG_DATA_HOME: DATA, HOME: path.join(sand, "stdin-home"), USERPROFILE: path.join(sand, "stdin-home"),
    ...statusEnv };
  const r3 = spawnSync(BASH, ["-s", "--", "--status"], { encoding: "utf8", cwd: sand, input: fs.readFileSync(DBMT, "utf8"), env: stdinEnv });
  const out3 = (r3.stdout || "") + (r3.stderr || "");
  t("标准输入调用（$0 不可 stat）仍读出库大小 0.01 GB",
    r3.status === 0 && /文件: .*\(0\.01 GB/.test(out3), `status=${r3.status} ${firstLine(/文件:[^\n]*/, out3)}`);
}

if (want("8b")) {
  beginGroup("8b");
  console.log("== 8b) KILO_MAINT_STATE_HOME 状态根口径（与 ps1 / 心跳 / vacuum-boot 对齐）==");
  const statsIn = (home) => path.join(home, ".local", "state", "kilo", "maintenance", "db-stats.txt");
  const baseEnv = { STUB_PC: "2000", STUB_FC: "100", STUB_AV: "2" };
  const override = path.join(sand, "state-override");
  const homeOverride = path.join(sand, "home-override");
  const rOv = run(["--days", "30"], { ...baseEnv, KILO_MAINT_STATE_HOME: override, HOME: homeOverride, USERPROFILE: homeOverride });
  t("有效绝对路径：db-stats.txt 落状态根，不落 HOME（win32 路径经 Git Bash 可用）",
    rOv.status === 0 && fs.existsSync(statsIn(override)) && !fs.existsSync(statsIn(homeOverride)),
    `status=${rOv.status} stats=${fs.existsSync(statsIn(override))} homeStats=${fs.existsSync(statsIn(homeOverride))} out=${rOv.out.slice(-300)}`);

  const fallback = (label, raw, expectWarn) => {
    const home = path.join(sand, `home-fb-${label}`);
    const r = run(["--days", "30"], { ...baseEnv, KILO_MAINT_STATE_HOME: raw, HOME: home, USERPROFILE: home });
    t(`非法值(${label})回退 HOME 并在 stderr 告警`, r.status === 0 && fs.existsSync(statsIn(home))
      && (!expectWarn || /KILO_MAINT_STATE_HOME 需为本地绝对路径且非盘根/.test(r.out))
      && !/^FAIL: /m.test(r.out),
      `status=${r.status} homeStats=${fs.existsSync(statsIn(home))} out=${r.out.slice(-300)}`);
  };
  fallback("relative", "relative-state-home", true);
  fallback("unc", "//server/share", true);
  fallback("blank", "   ", true);
  if (process.platform === "win32") fallback("drive-root", "C:\\", true);
  const overrideFwd = path.join(sand, "state-override-fwd");
  const homeFwd = path.join(sand, "home-override-fwd");
  const rFwd = run(["--days", "30"], { ...baseEnv, KILO_MAINT_STATE_HOME: overrideFwd.replace(/\\/g, "/"), HOME: homeFwd, USERPROFILE: homeFwd });
  t("正斜杠绝对路径同样生效（不误判为非法）",
    rFwd.status === 0 && fs.existsSync(statsIn(overrideFwd)) && !fs.existsSync(statsIn(homeFwd))
    && !/回退 \$HOME/.test(rFwd.out),
    `status=${rFwd.status} stats=${fs.existsSync(statsIn(overrideFwd))} out=${rFwd.out.slice(-300)}`);
}

function runDbmtWorker(ids, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let child = null;
    let timer = null;
    let graceTimer = null;
    let forceTimer = null;
    let settled = false;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let spawnErr = "";
    const finish = (code, signal, extra = {}) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (forceTimer) clearTimeout(forceTimer);
      const m = stdout.match(new RegExp(`^${WORKER_SENTINEL}(\\{.*\\})\\s*$`, "m"));
      let json = null;
      if (m) { try { json = JSON.parse(m[1]); } catch { json = null; } }
      resolve({ ids, code, signal, timedOut, error: extra.error || spawnErr, stdout, stderr, json, wallMs: Date.now() - t0 });
    };
    try {
      child = spawn(process.execPath, [SELF_FILE], {
        cwd: path.dirname(SELF_FILE),
        env: { ...process.env, KILO_DBMT_WORKER: ids.join(","), KILO_DBMT_SHARDS: "1" },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (e) {
      finish(null, null, { error: String(e?.message ?? e) });
      return;
    }
    child.stdout?.on("data", (d) => { stdout += String(d); });
    child.stderr?.on("data", (d) => { stderr += String(d); });
    child.on("error", (e) => { spawnErr = String(e?.message ?? e); finish(null, null, { error: spawnErr }); });
    child.on("close", (code, signal) => finish(code, signal));
    child.on("exit", (code, signal) => {
      graceTimer = setTimeout(() => finish(code, signal), 1500);
    });
    timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform === "win32") {
          const k = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
          k.on("error", () => { try { child.kill("SIGKILL"); } catch {} });
        } else child.kill("SIGKILL");
      } catch { try { child.kill("SIGKILL"); } catch {} }
      forceTimer = setTimeout(() => finish(null, "SIGKILL"), 3000);
    }, timeoutMs);
  });
}

const cleanSand = () => { try { fs.rmSync(sand, { recursive: true, force: true }); } catch { /* 清理失败不掩盖测试结果 */ } };
process.on("exit", cleanSand);

if (IS_WORKER) {
  cleanSand();
  // 哨兵行放最后供父进程解析；失败列表与计数同时带出，任何 fail 使 worker exitCode=1。
  console.log(WORKER_SENTINEL + JSON.stringify({ groups: executedGroups, groupTried, pass, fail, failed }));
  // 不 process.exit：管道下未 flush 的 stdout 会被截断（2026-12-08 实证）。
  process.exitCode = fail ? 1 : 0;
} else if (RUN_DIRECT) {
  const missing = GROUP_IDS.filter((id) => !executedGroups.includes(id) || !(groupTried[id] > 0));
  let totalFail = fail;
  const failedAll = [...failed];
  if (missing.length) {
    totalFail++;
    failedAll.push(`分组覆盖自检（未执行分组：${missing.join(",")}）`);
  }
  const triedSum = Object.values(groupTried).reduce((a, b) => a + b, 0);
  if (triedSum < MIN_ASSERTIONS || triedSum !== pass + fail) {
    totalFail++;
    failedAll.push(`断言总数自检（tried=${triedSum}，pass+fail=${pass + fail}，下限=${MIN_ASSERTIONS}）`);
  }
  cleanSand();
  if (failedAll.length) console.log("FAILED:\n" + failedAll.map((f) => "  " + f).join("\n"));
  console.log(`\n${pass} passed, ${totalFail} failed`);
  process.exitCode = totalFail ? 1 : 0;
} else {
  (async () => {
    const wall0 = Date.now();
    let totalPass = 0;
    let totalFail = 0;
    const failedAll = [];
    try {
      const plan = buildShardPlan(process.env.KILO_DBMT_SHARDS ?? "4");
      const workerTimeoutMs = 300_000;
      const results = await Promise.all(plan.map((ids) => runDbmtWorker(ids, workerTimeoutMs)));
      for (const w of results) {
        const lines = String(w.stdout || "").split(/\r?\n/).filter((l) => !l.startsWith(WORKER_SENTINEL));
        const body = lines.join("\n").trim();
        if (body) console.log(`--- shard [${w.ids.join(",")}] wall=${(w.wallMs / 1000).toFixed(1)}s ---\n${body}`);
        if (w.stderr && String(w.stderr).trim()) console.log(`--- shard stderr [${w.ids.join(",")}] ---\n${String(w.stderr).trim()}`);
      }
      const seenGroups = new Map();
      let triedSum = 0;
      results.forEach((w, wi) => {
        const ids = plan[wi];
        if (!w.json) {
          const why = w.timedOut ? `超时 ${workerTimeoutMs}ms` : w.error ? `启动/运行异常 ${w.error}` : `exit=${w.code} signal=${w.signal}`;
          const tail = (String(w.stdout || "") + "\n" + String(w.stderr || "")).trim().split(/\r?\n/).slice(-8).join("\n");
          totalFail++;
          failedAll.push(`worker[${ids.join(",")}] 未返回有效结果（${why}）\n${tail}`);
          return;
        }
        totalPass += Number(w.json.pass) || 0;
        totalFail += Number(w.json.fail) || 0;
        for (const f of (Array.isArray(w.json.failed) ? w.json.failed : [])) failedAll.push(`[${w.ids.join(",")}] ${f}`);
        if (w.code !== 0 && !(Number(w.json.fail) > 0)) {
          totalFail++;
          failedAll.push(`worker[${ids.join(",")}] 结果 fail=0 但进程 exit=${w.code}`);
        }
        for (const g of (Array.isArray(w.json.groups) ? w.json.groups : [])) seenGroups.set(g, (seenGroups.get(g) || 0) + 1);
        for (const id of GROUP_IDS) triedSum += Number(w.json.groupTried?.[id]) || 0;
        for (const id of ids) {
          if (!(Number(w.json.groupTried?.[id]) > 0)) {
            totalFail++;
            failedAll.push(`worker[${ids.join(",")}] 未实际执行分组 ${id}`);
          }
        }
      });
      const missingOrDup = GROUP_IDS.filter((id) => (seenGroups.get(id) || 0) !== 1);
      if (missingOrDup.length || seenGroups.size !== GROUP_IDS.length) {
        totalFail++;
        failedAll.push(`分组集合对账失败（未恰好执行 1 次：${missingOrDup.join(",") || "存在未知多余分组"}）`);
      }
      if (triedSum < MIN_ASSERTIONS || triedSum !== totalPass + totalFail) {
        totalFail++;
        failedAll.push(`断言总数对账失败（groupTried 合计=${triedSum}，pass+fail=${totalPass + totalFail}，下限=${MIN_ASSERTIONS}）`);
      }
      const maxWorkerMs = results.length ? Math.max(...results.map((w) => w.wallMs)) : 0;
      cleanSand();
      if (failedAll.length) console.log("FAILED:\n" + failedAll.map((f) => "  " + f).join("\n"));
      console.log(`db-maintain parallel wall=${((Date.now() - wall0) / 1000).toFixed(1)}s shards=${plan.length} maxShard=${(maxWorkerMs / 1000).toFixed(1)}s assertions=${triedSum}`);
      console.log(`${totalPass} passed, ${totalFail} failed`);
      process.exitCode = totalFail ? 1 : 0;
    } catch (e) {
      cleanSand();
      console.error(String(e?.stack ?? e));
      process.exitCode = 1;
    }
  })();
}
