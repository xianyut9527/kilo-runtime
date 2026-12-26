#!/usr/bin/env node
// maintenance-heartbeat 离线回归（纯函数注入路径，不触碰真实维护目录；esbuild bundle 模式
// 同 test-memory-bootstrap.mjs）。钉死 v2 行为：
//   - 证据链告警：state 过期 / error.log 48h / flag 三态（POSIX、禁用、自愈缺链、>3 天未解决）
//   - 速率/收敛判定：日增 >2GB、空闲页多轮不收敛、autoVacuum≠2 无 flag
//   - reclaim-intent 意图判定（MoA P0-4）：日增超限 → {rounds:40}；过期/缺链 → null
//   - 状态目录体量证据（MoA P0-3）：>200MB 告警（opts 注入上限可测）
//   - 回归钉死 v1 误报：大 DB 文件 + 维护健康 = 不告警（本测试从头到尾不存在 DB 文件——
//     证明判定根本不读 DB 尺寸）
// 用法：node scripts/test-maintenance-heartbeat.mjs
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");
const esbuildBin = path.join(ROOT, "provider/hx-failover/node_modules/esbuild/bin/esbuild");
if (!fs.existsSync(esbuildBin)) {
  console.error("[test] esbuild 未安装：先在 provider/hx-failover 跑 npm install");
  process.exit(2);
}
const bundle = path.join(os.tmpdir(), `mh-test-${process.pid}.mjs`);
execFileSync(process.execPath, [esbuildBin, path.join(ROOT, "plugin", "maintenance-heartbeat.ts"),
  "--bundle", "--platform=node", "--format=esm", "--external:node:*", `--outfile=${bundle}`], { stdio: "inherit" });
let mod;
try {
  mod = await import(pathToFileURL(bundle).href);
} finally {
  fs.rmSync(bundle, { force: true });
}
const { computeMaintReasons, maintPathsFor, readStatsFile, readStatsHistory, computeReclaimIntent,
  readVacuumBootOutcome, newestErrorEvidenceMs,
  gcWarnCache, refreshWarning, consumeWarning,
  WARN_TTL_MS, WARN_RECHECK_MS, WARN_CACHE_KEEP_MS, WARN_CACHE_MAX,
  STALE_DAYS, BOOTSTRAP_STALE_DAYS, RECLAIM_BOOST_ROUNDS, STATE_DIR_MAX_BYTES, MEMORY_DIR_WARN_BYTES,
  VACUUM_MIN_PCT_DEFAULT } = mod._export ?? mod;
// 文案红线（2026-11-05）：健康/可自愈路径不得要求用户执行命令（用户明确拒绝半自动）。
const SRC = fs.readFileSync(path.join(ROOT, "plugin", "maintenance-heartbeat.ts"), "utf8");

let pass = 0, fail = 0;
const failed = [];
const t = (name, cond) => {
  let ok = false;
  try { ok = typeof cond === "function" ? !!cond() : !!cond; }
  catch (e) { failed.push(`${name}（抛错：${String(e?.message ?? e).slice(0, 120)}）`); console.error(`  FAIL(throw): ${name}`); fail++; return; }
  if (ok) { pass++; console.log(`  ok: ${name}`); }
  else { failed.push(name); console.error(`  FAIL: ${name}`); fail++; }
};

// ── 沙箱：每个场景独立 tmp 目录 + 全套路径注入 ──────────────────────────
const DAY = 86400 * 1000;
// 2026-11-12 修：曾硬编码 2026-11-04 作 NOW，而工厂钩子端到端路径读真实 Date.now()——
// 僵死时间随真实时间流逝必然过期（跑一次多 8 天，E2E「健康会话零输出」必红、error.log
// 3 天前 fixture 落到 NOW 之后）。这里取真实时钟，沙箱 fixture 与插件同源。
const NOW = Date.now();
function sandbox(setup, opts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-sandbox-"));
  const p = maintPathsFor(dir);
  fs.mkdirSync(path.dirname(p.stateFile), { recursive: true });
  fs.mkdirSync(path.dirname(p.bootstrapLnk), { recursive: true });
  setup(p, dir);
  const reasons = computeMaintReasons(p, NOW, true, opts);
  fs.rmSync(dir, { recursive: true, force: true });
  return reasons;
}
const iso = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();
const writeStats = (p, o) => fs.writeFileSync(p.statsFile,
  Object.entries(o).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
const freshState = (p) => fs.writeFileSync(p.stateFile,
  `{"lastCleanup":"${iso(0.1)}","lastDb":"${iso(0.1)}"}`);
const touch = (f, hoursAgo) => {
  fs.writeFileSync(f, "x");
  const t = new Date(Date.now() - hoursAgo * 3600 * 1000);
  fs.utimesSync(f, t, t);
};
// db-stats-history.jsonl（db-maintain.sh 每轮追加的持久快照）——用于一天多次维护的基线
const writeHistory = (p, entries) => fs.writeFileSync(p.statsHistoryFile,
  entries.map((e) => JSON.stringify(e)).join("\n") + "\n");

console.log("== 1) 健康基线（全程无 DB 文件 → 判定不读 DB 尺寸，v1 误报回归钉死）==");
t("维护健康（新 state、无 error/flag、stats 正常）零告警", sandbox((p) => {
  freshState(p);
  writeStats(p, { updatedAt: iso(0.1), dbBytes: 13 * 1024 ** 3, prevBytes: 13 * 1024 ** 3,
    prevUpdatedAt: iso(1.1), freeBytes: 10 ** 6, prevFreeBytes: 10 ** 6, autoVacuum: 2 });
}).length === 0);

console.log("== 2) state.json 证据链 ==");
t("state 缺失告警「尚未跑过」", sandbox((p) => {}).some((r) => /尚未跑过/.test(r)));
t("lastDb 超 7 天告警停摆（天数按毫秒换算，8 天不得显示成 8000 天）", sandbox((p) => {
  fs.writeFileSync(p.stateFile, `{"lastCleanup":"${iso(0.1)}","lastDb":"${iso(8)}"}`);
}).some((r) => /DB 瘦身已 8 天没跑/.test(r)));
t(`STALE_DAYS=${STALE_DAYS} 常量`, STALE_DAYS === 7);

console.log("== 3) error.log 证据链 ==");
t("error.log 1 小时前告警", sandbox((p) => { freshState(p); touch(p.errorLog, 1); }).some((r) => /error\.log/.test(r)));
t("error.log 3 天前不告警", sandbox((p) => { freshState(p); touch(p.errorLog, 72); }).length === 0);
t("error.log 48h 内但已被后续清理+DB 双成功覆盖 → 不告警（修复后历史证据）", sandbox((p) => {
  fs.writeFileSync(p.stateFile, `{"lastCleanup":"${iso(0.02)}","lastDb":"${iso(0.02)}"}`);
  touch(p.errorLog, 6);
}).length === 0);
t("error.log 只被单侧成功覆盖（DB 仍旧）→ 仍告警（防漏报）", sandbox((p) => {
  fs.writeFileSync(p.stateFile, `{"lastCleanup":"${iso(0.02)}","lastDb":"${iso(2)}"}`);
  touch(p.errorLog, 6);
}).some((r) => /error\.log/.test(r)));
t("error.log 48h 内但 state 缺失 → 仍告警（无覆盖证据，不抑制）", sandbox((p) => {
  touch(p.errorLog, 6);
}).some((r) => /error\.log/.test(r)));
t("state 时间戳在未来（时钟回拨/格式异常）→ 不抑制，仍告警", sandbox((p) => {
  fs.writeFileSync(p.stateFile, `{"lastCleanup":"${iso(-0.1)}","lastDb":"${iso(-0.1)}"}`);
  touch(p.errorLog, 6);
}).some((r) => /error\.log/.test(r)));
t("error.log 被轮转（主文件不在，*rotated-error.log 新鲜）→ 仍告警（证据不消失）", sandbox((p) => {
  freshState(p);
  fs.writeFileSync(path.join(path.dirname(p.errorLog), "20261210-010203-rotated-error.log"), "x");
}).some((r) => /error\.log/.test(r)));
t("轮转副本超 48h 不再告警", sandbox((p) => {
  freshState(p);
  touch(path.join(path.dirname(p.errorLog), "20261210-010203-rotated-error.log"), 72);
}).length === 0);
t("并发兜底唯一名错误文件（*-PID-error.log）新鲜 → 告警", sandbox((p) => {
  freshState(p);
  fs.writeFileSync(path.join(path.dirname(p.errorLog), "20261210-010203-4242-error.log"), "x");
}).some((r) => /error\.log/.test(r)));
t("newestErrorEvidenceMs 无错误证据目录 → null", newestErrorEvidenceMs(
  path.join(os.tmpdir(), `mh-none-${process.pid}-${Date.now()}`, "error.log"), NOW) === null);

console.log("== 4) 引导死锁 flag 三态 ==");
const flagWith = (p, sinceDays) => fs.writeFileSync(p.flagFile,
  `unresolvedSince=${iso(sinceDays)}\nreason=auto_vacuum=0\n`);
t("flag + 自愈 lnk 在 + ≤3 天：静默（已排队）", sandbox((p) => {
  freshState(p); flagWith(p, 1); fs.writeFileSync(p.bootstrapLnk, "lnk");
}).length === 0);
t("flag + 自愈 lnk 在 + 4 天：升级告警（天数按毫秒换算，不得显示成 4000 天）", sandbox((p) => {
  freshState(p); flagWith(p, 4); fs.writeFileSync(p.bootstrapLnk, "lnk");
}).some((r) => /自愈排队 4 天仍未完成/.test(r)));
t("4 天文案含「重启≠关机」（Fast Startup 口径）", sandbox((p) => {
  freshState(p); flagWith(p, 4); fs.writeFileSync(p.bootstrapLnk, "lnk");
}).some((r) => /重启≠关机/.test(r)));
t("flag + 无 lnk：告警自愈缺链（RunOnce 未跑）", sandbox((p) => {
  freshState(p); flagWith(p, 1);
}).some((r) => /快捷方式缺失/.test(r)));
t("flag + opt-out 哨兵：告警被禁用", sandbox((p) => {
  freshState(p); flagWith(p, 1); fs.writeFileSync(p.bootstrapLnk, "lnk");
  fs.writeFileSync(p.disabledSentinel, "");
}).some((r) => /被禁用/.test(r)));
t("flag + 非 win32：告警需手动引导", (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-sandbox-"));
  const p = maintPathsFor(dir);
  fs.mkdirSync(path.dirname(p.stateFile), { recursive: true });
  freshState(p); flagWith(p, 1);
  const reasons = computeMaintReasons(p, NOW, false);
  fs.rmSync(dir, { recursive: true, force: true });
  return reasons.some((r) => /POSIX/.test(r));
})());
t("flag + 自愈 lnk + 日志报 sqlite3 缺失 → 阻断告警，不声称重启可修", sandbox((p) => {
  freshState(p); flagWith(p, 1); fs.writeFileSync(p.bootstrapLnk, "lnk");
  fs.writeFileSync(p.vacuumBootLog, "[2026-12-10T00:00:00Z] ABORT sqlite3 not found（留 flag；安装 sqlite3 或 PATH 后下次重试）\n");
}).some((r) => /自愈被阻断：sqlite3 缺失/.test(r) && !/重启电脑即可自动修复/.test(r)));
t("flag + lnk + 日志报磁盘空间不足 → 阻断告警", sandbox((p) => {
  freshState(p); flagWith(p, 1); fs.writeFileSync(p.bootstrapLnk, "lnk");
  fs.writeFileSync(p.vacuumBootLog, "[2026-12-10T00:00:00Z] SKIP_SPACE 剩余 1.0GB < 需要 20.0GB\n");
}).some((r) => /自愈被阻断：磁盘剩余空间不足/.test(r)));
t("flag + lnk + 日志报 EFS → 不判环境阻断（登录通道可读 EFS，按排队静默）", sandbox((p) => {
  freshState(p); flagWith(p, 1); fs.writeFileSync(p.bootstrapLnk, "lnk");
  fs.writeFileSync(p.vacuumBootLog, "[2026-12-10T00:00:00Z] ABORT_EFS db 被 EFS 加密\n");
}).length === 0);
t("flag + lnk + 日志报上次 VACUUM 失败 → 失败告警（不冒充排队中）", sandbox((p) => {
  freshState(p); flagWith(p, 1); fs.writeFileSync(p.bootstrapLnk, "lnk");
  fs.writeFileSync(p.vacuumBootLog, "[2026-12-10T00:00:00Z] FAILED rc=1 auto_vacuum=0（留 flag，下次登录重试）\n");
}).some((r) => /上次执行失败\/超时/.test(r) && !/重启电脑即可自动修复/.test(r)));
t("flag + lnk + 日志报 sqlite3 启动失败（FAIL_START）→ 失败告警", sandbox((p) => {
  freshState(p); flagWith(p, 1); fs.writeFileSync(p.bootstrapLnk, "lnk");
  fs.writeFileSync(p.vacuumBootLog, "[2026-12-10T00:00:00Z] FAIL_START sqlite3 启动失败: Access denied\n");
}).some((r) => /上次执行失败\/超时/.test(r) && /sqlite3 启动失败/.test(r)));
t("日志最后一条结论=SKIP no flag（健康秒退）→ 不把更早 mutex/sqlite 异常当当前阻断", (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-nof-"));
  const f = path.join(dir, "vacuum-boot.log");
  fs.writeFileSync(f, "[2026-12-10T00:00:00Z] SKIP mutex unavailable（旧异常）\n[2026-12-11T00:00:00Z] SKIP no flag（健康态快速退出，Trigger=login）\n");
  const r = readVacuumBootOutcome(f);
  fs.rmSync(dir, { recursive: true, force: true });
  return r.kind === "none";
})());
t("日志最后一条=维护锁占用 → 按排队，不报阻断", (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-lock-"));
  const f = path.join(dir, "vacuum-boot.log");
  fs.writeFileSync(f, "[2026-12-11T00:00:00Z] SKIP maintenance lock busy（日常维护正在运行，留 flag 下次重试）\n");
  const r = readVacuumBootOutcome(f);
  fs.rmSync(dir, { recursive: true, force: true });
  return r.kind === "queued";
})());
t("flag + lnk + mutex unavailable → 阻断告警（不误判普通 busy 排队）", sandbox((p) => {
  freshState(p); flagWith(p, 1); fs.writeFileSync(p.bootstrapLnk, "lnk");
  fs.writeFileSync(p.vacuumBootLog, "[2026-12-10T00:00:00Z] SKIP mutex unavailable（互斥创建/等待异常：UnauthorizedAccessException，Trigger=login）\n");
}).some((r) => /自愈被阻断：VACUUM 互斥体创建\/等待异常/.test(r) && !/重启电脑即可自动修复/.test(r)));
t("flag + 缺 lnk + sqlite3 安装阶段证据 → 直接报真实阻断，不再只承诺自动补装", sandbox((p) => {
  freshState(p); flagWith(p, 4);
  fs.writeFileSync(p.vacuumBootLog, "[2026-12-11T00:00:00Z] ABORT sqlite3 not found（自动安装登录自愈阶段）\n");
}).some((r) => /自愈被阻断：sqlite3 缺失/.test(r)));
t("flag + 缺 lnk 超 3 天且无其它证据 → 报补装超时", sandbox((p) => {
  freshState(p); flagWith(p, 4);
}).some((r) => /自愈补装已 4 天/.test(r)));
t("VACUUM 成功但 flag 删除失败 → 阻断告警，不记 DONE", sandbox((p) => {
  freshState(p); flagWith(p, 1); fs.writeFileSync(p.bootstrapLnk, "lnk");
  fs.writeFileSync(p.vacuumBootLog, "[2026-12-11T00:00:00Z] FAILED_FLAG_REMOVE auto_vacuum=2 已转换，但 flag 删除失败\n");
}).some((r) => /flag 删除失败/.test(r) && !/重启电脑即可自动修复/.test(r)));
t("startup-path.txt 指向重定向 Startup → 不误报快捷方式缺失", (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-startup-"));
  fs.mkdirSync(path.join(dir, ".local", "state", "kilo", "maintenance"), { recursive: true });
  const startup = path.join(dir, "redirected-startup");
  fs.mkdirSync(startup, { recursive: true });
  fs.writeFileSync(path.join(dir, ".local", "state", "kilo", "maintenance", "startup-path.txt"), startup + "\n");
  const p = maintPathsFor(dir);
  const expected = path.join(startup, "kilo-vacuum-bootstrap.lnk");
  const ok = p.bootstrapLnk === expected;
  fs.rmSync(dir, { recursive: true, force: true });
  return ok;
})());
t("run.lock 环境错误 → 阻断告警（不误判正常维护并发）", sandbox((p) => {
  freshState(p); flagWith(p, 1); fs.writeFileSync(p.bootstrapLnk, "lnk");
  fs.writeFileSync(p.vacuumBootLog, "[2026-12-11T00:00:00Z] ABORT maintenance lock error（UnauthorizedAccessException）\n");
}).some((r) => /维护 run\.lock 异常/.test(r) && !/重启电脑即可自动修复/.test(r)));
t("flag + lnk + 日志报无法读取盘符剩余空间 → 阻断告警", sandbox((p) => {
  freshState(p); flagWith(p, 1); fs.writeFileSync(p.bootstrapLnk, "lnk");
  fs.writeFileSync(p.vacuumBootLog, "[2026-12-10T00:00:00Z] ABORT 无法读取盘符剩余空间: C:\\kilo.db\n");
}).some((r) => /自愈被阻断：无法读取磁盘剩余空间/.test(r)));
t("flag + lnk + 最新日志=有写者排队（≤3 天）→ 静默", sandbox((p) => {
  freshState(p); flagWith(p, 1); fs.writeFileSync(p.bootstrapLnk, "lnk");
  fs.writeFileSync(p.vacuumBootLog, "[2026-12-10T00:00:00Z] SKIP kilo writers=2（留 flag 与快捷方式，下次登录重试）\n");
}).length === 0);
t("日志最后一条结论优先（旧 sqlite3 缺失后已进入排队 → 不再报阻断）", sandbox((p) => {
  freshState(p); flagWith(p, 1); fs.writeFileSync(p.bootstrapLnk, "lnk");
  fs.writeFileSync(p.vacuumBootLog,
    "[2026-12-10T00:00:00Z] ABORT sqlite3 not found\n[2026-12-10T01:00:00Z] SKIP kilo writers=1\n");
}).length === 0);
t("flag 缺 unresolvedSince：不抛错，且 state/error 告警不被吞掉", (() => {
  const reasons = sandbox((p) => {
    fs.writeFileSync(p.flagFile, "reason=legacy flag without unresolvedSince\n");
    fs.writeFileSync(p.bootstrapLnk, "lnk");
    touch(p.errorLog, 1); // 无 state.json → state 缺失 + error.log 两条告警
  });
  return reasons.some((r) => /state\.json 不存在/.test(r)) && reasons.some((r) => /error\.log/.test(r));
})());
t("vacuum-boot.log 被轮转（主文件不在，*rotated-vacuum-boot.log 报 sqlite3 缺失）→ 阻断仍可见", sandbox((p) => {
  freshState(p); flagWith(p, 1); fs.writeFileSync(p.bootstrapLnk, "lnk");
  fs.writeFileSync(path.join(path.dirname(p.vacuumBootLog), "20261210-020304-rotated-vacuum-boot.log"),
    "[2026-12-10T00:00:00Z] ABORT sqlite3 not found（留 flag）\n");
}).some((r) => /自愈被阻断：sqlite3 缺失/.test(r)));
t("vacuum-boot.log 缺失 → 判 none（不影响既有排队/超时逻辑）", readVacuumBootOutcome(
  path.join(os.tmpdir(), `mh-nolog-${process.pid}-${Date.now()}`)).kind === "none");
t(`BOOTSTRAP_STALE_DAYS=${BOOTSTRAP_STALE_DAYS} 常量`, BOOTSTRAP_STALE_DAYS === 3);

console.log("== 4b) POSIX 活性证据（state.json 在 POSIX 无写入者，改用 db-stats.txt）==");
const posixSandbox = (setup) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-posix-"));
  const p = maintPathsFor(dir);
  fs.mkdirSync(path.dirname(p.stateFile), { recursive: true });
  setup?.(p, dir);
  const reasons = computeMaintReasons(p, NOW, false); // isWin32=false
  fs.rmSync(dir, { recursive: true, force: true });
  return reasons;
};
const healthyStats = (p, daysAgo = 0.1) => writeStats(p, {
  updatedAt: iso(daysAgo), dbBytes: 10 * 1024 ** 3, prevBytes: 10 * 1024 ** 3,
  prevUpdatedAt: iso(daysAgo + 1), freeBytes: 0, prevFreeBytes: 0, autoVacuum: 2 });
t("POSIX + 新鲜 stats + 无 state.json → 零告警（修前恒报「尚未跑过」）", posixSandbox((p) => {
  healthyStats(p);
}).length === 0);
t("POSIX + state.json 陈旧但 stats 新鲜 → 零告警（state.json 不作 POSIX 证据）", posixSandbox((p) => {
  fs.writeFileSync(p.stateFile, `{"lastCleanup":"${iso(30)}","lastDb":"${iso(30)}"}`);
  healthyStats(p);
}).length === 0);
t("POSIX + 无 stats → 如实提示从未运行，且不承诺「自动补跑」", (() => {
  const r = posixSandbox();
  return r.length === 1 && /从未运行/.test(r[0]) && /cron|systemd/.test(r[0])
    && !/自动补跑/.test(r[0]) && !/state\.json 不存在/.test(r[0]);
})());
t("POSIX + stats 8 天未更新 → 告警天数 + 调度提示", posixSandbox((p) => {
  healthyStats(p, 8);
}).some((r) => /已 8 天未运行/.test(r) && /cron|systemd/.test(r)));
t("POSIX + stats 缺 updatedAt → 提示未完整跑过", posixSandbox((p) => {
  writeStats(p, { dbBytes: 1, autoVacuum: 2 });
}).some((r) => /未完整跑过/.test(r)));
t("win32 仍以 state.json 为活性证据（不读 stats 顶替）", sandbox((p) => {
  healthyStats(p); // stats 新鲜但 state.json 缺失 → win32 必须仍告警
}).some((r) => /state\.json 不存在/.test(r)));

console.log("== 5) db-stats 速率/收敛判定（取代裸尺寸）==");
t("日增 3GB > 2GB 上限告警", sandbox((p) => {
  freshState(p);
  writeStats(p, { updatedAt: iso(1), dbBytes: 13 * 1024 ** 3, prevBytes: 10 * 1024 ** 3,
    prevUpdatedAt: iso(2), freeBytes: 10 ** 6, prevFreeBytes: 10 ** 6, autoVacuum: 2 });
}).some((r) => /日增 3\.0GB/.test(r)));
t("日增 0.5GB 不告警", sandbox((p) => {
  freshState(p);
  writeStats(p, { updatedAt: iso(1), dbBytes: 10.5 * 1024 ** 3, prevBytes: 10 * 1024 ** 3,
    prevUpdatedAt: iso(2), freeBytes: 10 ** 6, prevFreeBytes: 10 ** 6, autoVacuum: 2 });
}).length === 0);
t("空闲页连续 ≥2GB 多轮不收敛告警", sandbox((p) => {
  freshState(p);
  writeStats(p, { updatedAt: iso(3), dbBytes: 13 * 1024 ** 3, prevBytes: 12.9 * 1024 ** 3,
    prevUpdatedAt: iso(6), freeBytes: 3 * 1024 ** 3, prevFreeBytes: 3 * 1024 ** 3, autoVacuum: 2 });
}).some((r) => /空闲页连续多轮/.test(r)));
t("生产节拍回归：prev 快照 1.05 天前（日维护间隔）空闲页双高也告警", sandbox((p) => {
  freshState(p);
  writeStats(p, { updatedAt: iso(0), dbBytes: 13 * 1024 ** 3, prevBytes: 12.9 * 1024 ** 3,
    prevUpdatedAt: iso(1.05), freeBytes: 3 * 1024 ** 3, prevFreeBytes: 3 * 1024 ** 3, autoVacuum: 2 });
}).some((r) => /空闲页连续多轮/.test(r)));
t("同日双跑（间隔 <1 天）不误报空闲页不收敛", sandbox((p) => {
  freshState(p);
  writeStats(p, { updatedAt: iso(0), dbBytes: 13 * 1024 ** 3, prevBytes: 13 * 1024 ** 3,
    prevUpdatedAt: iso(0.2), freeBytes: 3 * 1024 ** 3, prevFreeBytes: 3 * 1024 ** 3, autoVacuum: 2 });
}).length === 0);
t("一天两次维护（相邻 prev 仅 12h）+ 历史 1.5 天基线：日增 3GB 仍告警", sandbox((p) => {
  freshState(p);
  writeStats(p, { updatedAt: iso(0), dbBytes: 13 * 1024 ** 3, prevBytes: 12.95 * 1024 ** 3,
    prevUpdatedAt: iso(0.5), freeBytes: 10 ** 6, prevFreeBytes: 10 ** 6, autoVacuum: 2 });
  writeHistory(p, [{ at: iso(1.5), dbBytes: 8.5 * 1024 ** 3, freeBytes: 10 ** 6 }]);
}).some((r) => /日增 3\.0GB/.test(r)));
t("一天两次维护 + 历史基线：空闲页连续 1.5 天 ≥2GB 未收敛告警", sandbox((p) => {
  freshState(p);
  writeStats(p, { updatedAt: iso(0), dbBytes: 13 * 1024 ** 3, prevBytes: 13 * 1024 ** 3,
    prevUpdatedAt: iso(0.5), freeBytes: 3 * 1024 ** 3, prevFreeBytes: 3 * 1024 ** 3, autoVacuum: 2 });
  writeHistory(p, [{ at: iso(1.5), dbBytes: 13 * 1024 ** 3, freeBytes: 3 * 1024 ** 3 }]);
}).some((r) => /空闲页连续多轮/.test(r)));
t("最新历史 freeBytes=null 时回退更早有效空闲页基线（不掩盖连续不收敛）", sandbox((p) => {
  freshState(p);
  writeStats(p, { updatedAt: iso(0), dbBytes: 13 * 1024 ** 3, prevBytes: 13 * 1024 ** 3,
    prevUpdatedAt: iso(0.5), freeBytes: 3 * 1024 ** 3, prevFreeBytes: 0, autoVacuum: 2 });
  writeHistory(p, [
    { at: iso(2), dbBytes: 13 * 1024 ** 3, freeBytes: 3 * 1024 ** 3 },
    { at: iso(1), dbBytes: 13 * 1024 ** 3, freeBytes: null },
  ]);
}).some((r) => /空闲页连续多轮/.test(r)));
t("无历史且相邻 prev 仅 12h：不可判定，不误报（兼容存量数据）", sandbox((p) => {
  freshState(p);
  writeStats(p, { updatedAt: iso(0), dbBytes: 13 * 1024 ** 3, prevBytes: 10 * 1024 ** 3,
    prevUpdatedAt: iso(0.5), freeBytes: 3 * 1024 ** 3, prevFreeBytes: 0, autoVacuum: 2 });
}).length === 0);
t("历史基线过旧（>7 天）不用于速率判定（避免远古均值误报）", sandbox((p) => {
  freshState(p);
  writeStats(p, { updatedAt: iso(0), dbBytes: 13 * 1024 ** 3, prevBytes: 12.99 * 1024 ** 3,
    prevUpdatedAt: iso(0.5), freeBytes: 10 ** 6, prevFreeBytes: 10 ** 6, autoVacuum: 2 });
  writeHistory(p, [{ at: iso(9), dbBytes: 1 * 1024 ** 3, freeBytes: 10 ** 6 }]);
}).length === 0);
t("stats lastResult=failed → 失败告警（失败任务不再被当健康）", sandbox((p) => {
  freshState(p);
  writeStats(p, { updatedAt: iso(0.1), dbBytes: 10 * 1024 ** 3, prevBytes: 10 * 1024 ** 3,
    prevUpdatedAt: iso(1.1), freeBytes: 10 ** 6, prevFreeBytes: 10 ** 6, autoVacuum: 2,
    lastResult: "failed", failStreak: 2, failedAt: iso(0.1) });
}).some((r) => /执行失败（连续 2 次）/.test(r)));
t("stats lastResult=ok → 不因失败状态告警", sandbox((p) => {
  freshState(p);
  writeStats(p, { updatedAt: iso(0.1), dbBytes: 10 * 1024 ** 3, prevBytes: 10 * 1024 ** 3,
    prevUpdatedAt: iso(1.1), freeBytes: 10 ** 6, prevFreeBytes: 10 ** 6, autoVacuum: 2,
    lastResult: "ok", failStreak: 0, failedAt: "" });
}).length === 0);
t("历史文件损坏行不影响有效快照解析", (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-hist-"));
  const p = maintPathsFor(dir);
  fs.mkdirSync(path.dirname(p.statsHistoryFile), { recursive: true });
  fs.writeFileSync(p.statsHistoryFile, "not-json\n" + JSON.stringify({ at: iso(1.5), dbBytes: 1, freeBytes: 2 }) + "\n{}\n");
  const h = readStatsHistory(p.statsHistoryFile);
  fs.rmSync(dir, { recursive: true, force: true });
  return h.length === 1 && h[0].dbBytes === 1 && h[0].freeBytes === 2;
})());
t("stats AV≠2 + 有写者 + 无 flag → 告警（确实需要引导）", sandbox((p) => {
  freshState(p);
  writeStats(p, { updatedAt: iso(0.1), dbBytes: 10 * 1024 ** 3, prevBytes: 10 * 1024 ** 3,
    prevUpdatedAt: iso(1.1), autoVacuum: 0, freeBytes: 10 ** 6, writers: 3, freePct: 5 });
}).some((r) => /flag 不在/.test(r) && /有 3 个 kilo 写者/.test(r)));
t("stats AV≠2 + 无写者 + freePct≥阈值 + 无 flag → 告警（转换到期）", sandbox((p) => {
  freshState(p);
  writeStats(p, { updatedAt: iso(0.1), dbBytes: 10 * 1024 ** 3, prevBytes: 10 * 1024 ** 3,
    prevUpdatedAt: iso(1.1), autoVacuum: 0, freeBytes: 3 * 1024 ** 3, writers: 0, freePct: 30 });
}).some((r) => /flag 不在/.test(r) && /空闲页占比 30%/.test(r)));
t("stats AV≠2 + 无写者 + freePct<阈值 → 不误报（健康库不需要引导）", sandbox((p) => {
  freshState(p);
  writeStats(p, { updatedAt: iso(0.1), dbBytes: 10 * 1024 ** 3, prevBytes: 10 * 1024 ** 3,
    prevUpdatedAt: iso(1.1), autoVacuum: 0, freeBytes: 10 ** 6, writers: 0, freePct: 10 });
}).length === 0);
t("stats AV≠2 但缺 writers/freePct（旧 stats）→ 无证据不告警", sandbox((p) => {
  freshState(p);
  writeStats(p, { updatedAt: iso(0.1), dbBytes: 10 * 1024 ** 3, prevBytes: 10 * 1024 ** 3,
    prevUpdatedAt: iso(1.1), autoVacuum: 0, freeBytes: 0 });
}).length === 0);
t(`VACUUM_MIN_PCT_DEFAULT=${VACUUM_MIN_PCT_DEFAULT}（与 db-maintain 默认同口径）`, VACUUM_MIN_PCT_DEFAULT === 25);
t("stats 缺失/过期不告警（state 新鲜=任务在跑）", sandbox((p) => {
  freshState(p);
  writeStats(p, { updatedAt: iso(8), dbBytes: 10 * 1024 ** 3, autoVacuum: 2 });
}).length === 0);

console.log("== 6) reclaim-intent 意图判定（MoA P0-4 声明式意图，纯函数）==");
const intentStats = (o) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-intent-"));
  const p = maintPathsFor(dir);
  fs.mkdirSync(path.dirname(p.stateFile), { recursive: true });
  writeStats(p, o);
  const s = readStatsFile(p.statsFile);
  fs.rmSync(dir, { recursive: true, force: true });
  return s;
};
const GROW = { updatedAt: iso(1), dbBytes: 13 * 1024 ** 3, prevBytes: 10 * 1024 ** 3,
  prevUpdatedAt: iso(2), freeBytes: 10 ** 6, prevFreeBytes: 10 ** 6, autoVacuum: 2 };
t("日增 3GB → 下发 {rounds:40}", (() => {
  const r = computeReclaimIntent(intentStats(GROW), NOW);
  return r !== null && r.rounds === RECLAIM_BOOST_ROUNDS && r.rounds === 40;
})());
t("日增 0.5GB → 不下发", computeReclaimIntent(intentStats({ ...GROW, dbBytes: 10.5 * 1024 ** 3 }), NOW) === null);
t("stats 过期 8 天 → 不下发", computeReclaimIntent(intentStats({ ...GROW, updatedAt: iso(8) }), NOW) === null);
t("缺 prev 链 → 不下发", computeReclaimIntent(intentStats({ updatedAt: iso(1), dbBytes: 13 * 1024 ** 3, autoVacuum: 2 }), NOW) === null);
t("一天两次维护 + 历史 1.5 天基线：日增 3GB 仍下发 {rounds:40}", (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-intent-h-"));
  const p = maintPathsFor(dir);
  fs.mkdirSync(path.dirname(p.stateFile), { recursive: true });
  writeStats(p, { updatedAt: iso(0), dbBytes: 13 * 1024 ** 3, prevBytes: 12.95 * 1024 ** 3,
    prevUpdatedAt: iso(0.5), freeBytes: 10 ** 6, prevFreeBytes: 10 ** 6, autoVacuum: 2 });
  writeHistory(p, [{ at: iso(1.5), dbBytes: 8.5 * 1024 ** 3, freeBytes: 10 ** 6 }]);
  const r = computeReclaimIntent(readStatsFile(p.statsFile), NOW, readStatsHistory(p.statsHistoryFile));
  fs.rmSync(dir, { recursive: true, force: true });
  return r !== null && r.rounds === RECLAIM_BOOST_ROUNDS;
})());
t("一天两次维护但无历史：相邻 prev 12h 不足以判定 → 不下发", (() => {
  const s = intentStats({ updatedAt: iso(0), dbBytes: 13 * 1024 ** 3, prevBytes: 10 * 1024 ** 3,
    prevUpdatedAt: iso(0.5), autoVacuum: 2 });
  return computeReclaimIntent(s, NOW) === null;
})());
t("readStatsFile 缺失/不可读 → null", readStatsFile(path.join(os.tmpdir(), "mh-nonexistent-stats.txt")) === null);
t("readStatsFile 解析 key=value、跳过乱行", (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-parse-"));
  const f = path.join(dir, "db-stats.txt");
  fs.writeFileSync(f, "updatedAt=2026-11-04T00:00:00Z\ndbBytes=42\ngarbage line\n");
  const s = readStatsFile(f);
  fs.rmSync(dir, { recursive: true, force: true });
  return s !== null && s.dbBytes === "42" && s.updatedAt === "2026-11-04T00:00:00Z" && Object.keys(s).length === 2;
})());
t("maintPathsFor 含 intentFile（reclaim-intent.json）", /reclaim-intent\.json$/.test(maintPathsFor("/h").intentFile));

console.log("== 7) 状态目录体量证据（MoA P0-3，opts 注入可测）==");
t("目录体量超注入上限（3MB > 1MB）告警", sandbox((p) => {
  freshState(p);
  fs.writeFileSync(path.join(path.dirname(p.stateFile), "big.bin"), Buffer.alloc(3 * 1024 * 1024));
}, { stateDirMaxBytes: 1024 * 1024 }).some((r) => /状态目录 \d+MB 超上限/.test(r)));
t("健康小目录不因体量告警", sandbox((p) => {
  freshState(p);
  writeStats(p, { updatedAt: iso(0.1), dbBytes: 10 * 1024 ** 3, prevBytes: 10 * 1024 ** 3,
    prevUpdatedAt: iso(1.1), freeBytes: 0, prevFreeBytes: 0, autoVacuum: 2 });
  fs.writeFileSync(path.join(path.dirname(p.stateFile), "tiny.log"), "x");
}).length === 0);
t("记忆目录超阈值只告警不删除（无损归档体量可见）", sandbox((p) => {
  freshState(p);
  fs.mkdirSync(p.memoryDir, { recursive: true });
  fs.writeFileSync(path.join(p.memoryDir, "archive.md"), "memory-content");
}, { memoryDirWarnBytes: 1 }).some((r) => /项目记忆目录/.test(r)));
t("STATE_DIR_MAX_BYTES=200MB 常量", STATE_DIR_MAX_BYTES === 200 * 1024 * 1024);
t("MEMORY_DIR_WARN_BYTES=512MB 常量", MEMORY_DIR_WARN_BYTES === 512 * 1024 * 1024);

console.log("== 8) never-throw / 契约 ==");
t("损坏 stats（乱码行）不抛错、不告警", sandbox((p) => {
  freshState(p);
  fs.writeFileSync(p.statsFile, "}}garbage\nupdated\x01At=zzz\n");
}).length === 0);
t("目录全空（新机器）只报 state 缺失一条", (() => {
  const reasons = sandbox(() => {});
  return reasons.length === 1 && /尚未跑过/.test(reasons[0]);
})());
t("插件契约：默认导出工厂为函数 + _export 命名空间", typeof mod.maintenanceHeartbeat === "function"
  && typeof mod._export?.computeMaintReasons === "function" && Object.keys(mod).every((k) => k === "maintenanceHeartbeat" || k === "_export"));

console.log("== 9) 零手动文案红线（用户明确拒绝半自动）==");
t("可自愈路径不要求用户执行维护命令", !/(跑 scripts\/kilo-maintenance\.ps1|跑 -RunOnce|重跑 -RunOnce|关闭全部 Kilo 后 -VacuumNow)/.test(SRC));
t("state 缺失文案指向自动补跑", /state\.json 不存在[^"]*自动补跑/.test(SRC));
t("快捷方式缺失文案指向自动补装", /快捷方式缺失[^"]*自动补装/.test(SRC));
t("自愈排队文案不再附带手动命令", !/自愈排队[\s\S]{0,200}?-VacuumNow/.test(SRC));

console.log("== 10) 告警缓存纯函数（v3：时效/负缓存/GC/容量上限）==");
t("refresh 后 consume 取出文案并标记 delivered", (() => {
  const c = new Map();
  refreshWarning(c, "s", 1000, () => "W");
  const text = consumeWarning(c, "s", 1001);
  return text === "W" && c.get("s").delivered === true && c.get("s").notifyAfter === 1001 + WARN_TTL_MS;
})());
t("TTL 内重复 consume 被节流（不刷屏）", (() => {
  const c = new Map();
  refreshWarning(c, "s", 1000, () => "W");
  consumeWarning(c, "s", 1001);
  return consumeWarning(c, "s", 1002) === null;
})());
t("refresh 文案变化：新故障重置 delivered/notifyAfter（不被旧告警 30min TTL 抑制）", (() => {
  const c = new Map();
  const T2 = 1000 + WARN_RECHECK_MS;
  refreshWarning(c, "s", 1000, () => "OLD");
  consumeWarning(c, "s", 1001); // 已投递，notifyAfter=1001+TTL
  refreshWarning(c, "s", T2, () => "NEW");
  const e = c.get("s");
  return e.text === "NEW" && e.delivered === false && e.notifyAfter === 0
    && consumeWarning(c, "s", T2 + 1) === "NEW";
})());
t("refresh 文案不变：仍按 TTL 抑制重复提醒", (() => {
  const c = new Map();
  const T2 = 1000 + WARN_RECHECK_MS;
  refreshWarning(c, "s", 1000, () => "SAME");
  consumeWarning(c, "s", 1001);
  refreshWarning(c, "s", T2, () => "SAME");
  return consumeWarning(c, "s", T2 + 1) === null;
})());
t("TTL 到期后同一告警可再次提醒（不是每会话永久沉默）", (() => {
  const c = new Map();
  refreshWarning(c, "s", 1000, () => "W");
  consumeWarning(c, "s", 1001);
  const later = 1001 + WARN_TTL_MS + 1;
  refreshWarning(c, "s", later, () => "W"); // 重估保留 notifyAfter/delivered
  return consumeWarning(c, "s", later) === "W";
})());
t("负缓存：recheckAt 内重复 refresh 不重复扫盘", (() => {
  const c = new Map();
  let calls = 0;
  const recompute = () => { calls++; return null; };
  refreshWarning(c, "s", 1000, recompute);
  refreshWarning(c, "s", 1001, recompute);
  refreshWarning(c, "s", 1000 + WARN_RECHECK_MS - 1, recompute);
  return calls === 1 && c.get("s").text === null && consumeWarning(c, "s", 1002) === null;
})());
t("recheckAt 到期必重估：恢复健康后陈旧告警被丢弃", (() => {
  const c = new Map();
  refreshWarning(c, "s", 1000, () => "STALE");
  const later = 1000 + WARN_RECHECK_MS + 1;
  refreshWarning(c, "s", later, () => null); // 维护已恢复健康
  return c.get("s").text === null && consumeWarning(c, "s", later) === null;
})());
t("refresh 不消费：只刷新不注入时不推进 notifyAfter、不标 delivered", (() => {
  const c = new Map();
  refreshWarning(c, "s", 1000, () => "W");
  const later = 1000 + WARN_RECHECK_MS + 1;
  refreshWarning(c, "s", later, () => "W");
  return c.get("s").delivered === false && c.get("s").notifyAfter === 0
    && consumeWarning(c, "s", later) === "W";
})());
t("GC：24h 无活动条目被回收", (() => {
  const c = new Map();
  refreshWarning(c, "old", 1000, () => "W");
  refreshWarning(c, "new", 1000 + WARN_CACHE_KEEP_MS + 1, () => null);
  return !c.has("old") && c.has("new");
})());
t("容量上限：超过 WARN_CACHE_MAX 淘汰最久未活动会话", (() => {
  const c = new Map();
  for (let i = 0; i <= WARN_CACHE_MAX; i++) refreshWarning(c, `s${i}`, 1000 + i, () => null);
  return c.size === WARN_CACHE_MAX && !c.has("s0") && c.has(`s${WARN_CACHE_MAX}`);
})());
t("gcWarnCache 空表/单条不抛错", (() => {
  const c = new Map();
  gcWarnCache(c, 1000);
  refreshWarning(c, "s", 1000, () => null);
  gcWarnCache(c, 1001);
  return c.size === 1;
})());

console.log("== 11) 工厂钩子端到端（真实事件形态 {type, properties}——P0 死链回归钉死）==");
// 工厂内部用 os.homedir() 定位维护目录：这里把 homedir 指到沙箱（node:os 默认导出对象可写，
// bundle 与测试共享同一模块实例），全程不触碰真实维护目录。
const realHomedir = os.homedir;
const realDateNow = Date.now;
const hookSandbox = (setup) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-hook-"));
  const p = maintPathsFor(dir);
  fs.mkdirSync(path.dirname(p.stateFile), { recursive: true });
  setup?.(p, dir);
  os.homedir = () => dir;
  return { dir, p };
};
const endHook = (h) => { os.homedir = realHomedir; Date.now = realDateNow; fs.rmSync(h.dir, { recursive: true, force: true }); };
// 宿主真实契约（与 quality-gate 一致）：tool.execute.after(input, output)，结果在第二参
// output.output。旧测试用单参 input.output.output，掩盖了生产恒不注入的死通道。
const afterTodo = async (hooks, sid) => {
  const output = { output: "OUT" };
  await hooks["tool.execute.after"]({ tool: "todowrite", sessionID: sid }, output);
  return output.output;
};
const afterTodoLegacy = async (hooks, sid) => {
  const input = { tool: "todowrite", sessionID: sid, output: { output: "LEGACY" } };
  await hooks["tool.execute.after"](input);
  return input.output.output;
};

t("session.created({type,properties}) 后 todowrite 输出被追加告警（v2 恒不触发的死链）", await (async () => {
  const h = hookSandbox(); // 无 state.json → 有告警
  try {
    const hooks = await mod.maintenanceHeartbeat({});
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "s1" } } });
    const out = await afterTodo(hooks, "s1");
    return out.includes("[maintenance-heartbeat]") && out.includes("尚未跑过");
  } finally { endHook(h); }
})());
t("宿主两参契约 (input, output)：告警写入 output.output（生产通道）", await (async () => {
  const h = hookSandbox();
  try {
    const hooks = await mod.maintenanceHeartbeat({});
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "s2arg" } } });
    const output = { output: "OUT" };
    await hooks["tool.execute.after"]({ tool: "todowrite", sessionID: "s2arg" }, output);
    return output.output.includes("[maintenance-heartbeat]");
  } finally { endHook(h); }
})());
t("单参旧形态兜底仍可注入（兼容旧宿主/旧测试）", await (async () => {
  const h = hookSandbox();
  try {
    const hooks = await mod.maintenanceHeartbeat({});
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "s-legacy-out" } } });
    return (await afterTodoLegacy(hooks, "s-legacy-out")).includes("[maintenance-heartbeat]");
  } finally { endHook(h); }
})());
t("增长告警经工具调用路径实际下发 reclaim-intent（旧版仅 session.created 写）", await (async () => {
  const h = hookSandbox((p) => {
    freshState(p);
    writeStats(p, { updatedAt: iso(0), dbBytes: 13 * 1024 ** 3, prevBytes: 12.95 * 1024 ** 3,
      prevUpdatedAt: iso(0.5), freeBytes: 10 ** 6, prevFreeBytes: 10 ** 6, autoVacuum: 2 });
    writeHistory(p, [{ at: iso(1.5), dbBytes: 8.5 * 1024 ** 3, freeBytes: 10 ** 6 }]);
  });
  try {
    const hooks = await mod.maintenanceHeartbeat({});
    // 不发 session.created：只走 tool.execute.after 的重估路径
    await hooks["tool.execute.after"]({ tool: "bash", sessionID: "s-intent" }, { output: "OK" });
    return fs.existsSync(h.p.intentFile);
  } finally { endHook(h); }
})());
t("同会话第二次 todowrite 不重复告警（TTL 节流）", await (async () => {
  const h = hookSandbox();
  try {
    const hooks = await mod.maintenanceHeartbeat({});
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "s1" } } });
    await afterTodo(hooks, "s1");
    return (await afterTodo(hooks, "s1")) === "OUT";
  } finally { endHook(h); }
})());
t("维护恢复健康后，过期的陈旧告警不再注入", await (async () => {
  const h = hookSandbox();
  try {
    const hooks = await mod.maintenanceHeartbeat({});
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "s1" } } });
    freshState(h.p); // 用户侧维护已跑通
    writeStats(h.p, { updatedAt: iso(0.1), dbBytes: 10 * 1024 ** 3, prevBytes: 10 * 1024 ** 3,
      prevUpdatedAt: iso(1.1), freeBytes: 0, prevFreeBytes: 0, autoVacuum: 2 });
    const later = realDateNow() + WARN_RECHECK_MS + 1000; // 越过重估窗口
    Date.now = () => later;
    return (await afterTodo(hooks, "s1")) === "OUT";
  } finally { endHook(h); }
})());
t("创建之后才出现的故障，后续工具调用能发现并告警", await (async () => {
  const h = hookSandbox((p) => { freshState(p); }); // 创建时健康
  try {
    const hooks = await mod.maintenanceHeartbeat({});
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "s1" } } });
    if ((await afterTodo(hooks, "s1")) !== "OUT") return false; // 健康不注入
    fs.rmSync(h.p.stateFile, { force: true }); // 之后维护链断裂
    Date.now = () => realDateNow() + WARN_RECHECK_MS + 1000;
    return (await afterTodo(hooks, "s1")).includes("[maintenance-heartbeat]");
  } finally { endHook(h); }
})());
t("session.idle 兜底：无 todowrite 的会话经 promptAsync 收到首条告警，且不重复", await (async () => {
  const h = hookSandbox();
  try {
    const sent = [];
    const ctx = { client: { session: { promptAsync: async (a) => { sent.push(a); } } } };
    const hooks = await mod.maintenanceHeartbeat(ctx);
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "s9" } } });
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "s9" } } });
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "s9" } } });
    return sent.length === 1 && sent[0].path.id === "s9"
      && sent[0].body.parts[0].text.includes("[maintenance-heartbeat]");
  } finally { endHook(h); }
})());
t("session.idle 维护告警带 noReply:true（只落库不触发模型回合），messageID 前缀与文案保持不变", await (async () => {
  const h = hookSandbox();
  try {
    const sent = [];
    const ctx = { client: { session: { promptAsync: async (a) => { sent.push(a); } } } };
    const hooks = await mod.maintenanceHeartbeat(ctx);
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "s-noreply" } } });
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "s-noreply" } } });
    return sent.length === 1 && sent[0].body.noReply === true
      && sent[0].body.messageID.startsWith("msg_maintenance_heartbeat_")
      && sent[0].body.parts[0].text.includes("[maintenance-heartbeat]");
  } finally { endHook(h); }
})());
t("session.idle：task 子会话不注入维护告警（避免额外模型回合污染）", await (async () => {
  const h = hookSandbox();
  try {
    const sent = [];
    const ctx = { client: { session: {
      get: async () => ({ data: { parentID: "parent-1" } }),
      promptAsync: async (a) => { sent.push(a); },
    } } };
    const hooks = await mod.maintenanceHeartbeat(ctx);
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "child-1" } } });
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "child-1" } } });
    return sent.length === 0;
  } finally { endHook(h); }
})());
t("session.idle noReply 钉扎会话 agent/model/variant（防宿主 prepare 覆盖会话模型选择）", await (async () => {
  const h = hookSandbox();
  try {
    const sent = [];
    const rows = {
      "s-pin-1": { data: { parentID: null, agent: "plan", model: { id: "kimi-k3.1-pro", providerID: "openllamas", variant: "low" } } },
      "s-pin-2": { parentID: null, agent: "code", model: { id: "deepseek-v4.1-flash-1214", providerID: "openllamas", variant: "default" } },
    };
    const ctx = { client: { session: {
      get: async (a) => rows[a.path.id],
      promptAsync: async (a) => { sent.push(a); },
    } } };
    const hooks = await mod.maintenanceHeartbeat(ctx);
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "s-pin-1" } } });
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "s-pin-2" } } });
    const b1 = sent.find((x) => x.path.id === "s-pin-1")?.body;
    const b2 = sent.find((x) => x.path.id === "s-pin-2")?.body;
    return sent.length === 2
      && b1?.agent === "plan" && b1?.model?.providerID === "openllamas" && b1?.model?.modelID === "kimi-k3.1-pro" && b1?.variant === "low"
      && b2?.agent === "code" && b2?.model?.modelID === "deepseek-v4.1-flash-1214" && b2?.variant === "default";
  } finally { endHook(h); }
})());
t("idle：旧告警已投递后出现新故障（文案变化）→ 30min TTL 内仍注入新告警", await (async () => {
  const h = hookSandbox(); // 无 state → 告警 A：state.json 不存在
  try {
    const sent = [];
    const hooks = await mod.maintenanceHeartbeat({ client: { session: { promptAsync: async (a) => { sent.push(a); } } } });
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "s-newfault" } } });
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "s-newfault" } } });
    if (sent.length !== 1) return false; // A 已投递，delivered=true
    // 故障集合变化：state 修复（A 消失）+ error.log 新故障（B 出现）；文案不同
    freshState(h.p);
    touch(h.p.errorLog, 0); // mtime 晚于 state 成功时间 → 不被“已覆盖”抑制
    Date.now = () => realDateNow() + WARN_RECHECK_MS + 1000; // 越过重估窗口，仍在 A 的 30min TTL 内
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "s-newfault" } } });
    return sent.length === 2 && sent[1].body.parts[0].text.includes("error.log");
  } finally { endHook(h); }
})());
t("G4：多会话 session.created 共享进程级重估（同窗口只扫盘一次，各会话仍可各自收警）", await (async () => {
  const h = hookSandbox(); // 无 state.json → 有告警
  try {
    const hooks = await mod.maintenanceHeartbeat({});
    const realFs = { existsSync: fs.existsSync, readFileSync: fs.readFileSync, readdirSync: fs.readdirSync, statSync: fs.statSync, lstatSync: fs.lstatSync };
    let probes = 0;
    const dirPrefix = h.dir;
    const wrap = (name) => {
      const orig = realFs[name];
      fs[name] = function (p, ...rest) {
        try { if (String(p).startsWith(dirPrefix)) probes++; } catch { /* 计数失败不影响调用 */ }
        return orig.call(this, p, ...rest);
      };
    };
    for (const name of Object.keys(realFs)) wrap(name);
    try {
      await hooks.event({ event: { type: "session.created", properties: { sessionID: "g4-1" } } });
      const afterFirst = probes;
      await hooks.event({ event: { type: "session.created", properties: { sessionID: "g4-2" } } });
      await hooks.event({ event: { type: "session.created", properties: { sessionID: "g4-3" } } });
      const afterThree = probes;
      const out = await afterTodo(hooks, "g4-2");
      return afterFirst > 0 && afterThree === afterFirst && probes === afterFirst
        && out.includes("[maintenance-heartbeat]") && out.includes("尚未跑过");
    } finally {
      for (const name of Object.keys(realFs)) fs[name] = realFs[name];
    }
  } finally { endHook(h); }
})());
t("无 client 时 idle 兜底 fail-open（不抛错、不影响 todowrite 通道）", await (async () => {
  const h = hookSandbox();
  try {
    const hooks = await mod.maintenanceHeartbeat({});
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "s2" } } });
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "s2" } } });
    return (await afterTodo(hooks, "s2")).includes("[maintenance-heartbeat]");
  } finally { endHook(h); }
})());
t("promptAsync 发送失败回滚投递标记，todowrite 通道仍可补发", await (async () => {
  const h = hookSandbox();
  try {
    const hooks = await mod.maintenanceHeartbeat({ client: { session: { promptAsync: async () => { throw new Error("net down"); } } } });
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "s7" } } });
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "s7" } } }); // 发送失败，不得吞告警
    return (await afterTodo(hooks, "s7")).includes("[maintenance-heartbeat]");
  } finally { endHook(h); }
})());
t("旧事件形态 {name, sessionID} 兜底兼容", await (async () => {
  const h = hookSandbox();
  try {
    const hooks = await mod.maintenanceHeartbeat({});
    await hooks.event({ event: { name: "session.created", sessionID: "legacy" } });
    return (await afterTodo(hooks, "legacy")).includes("[maintenance-heartbeat]");
  } finally { endHook(h); }
})());
t("健康会话 created/idle/todowrite 全链路零输出、零 prompt", await (async () => {
  const h = hookSandbox((p) => {
    freshState(p);
    writeStats(p, { updatedAt: iso(0.1), dbBytes: 10 * 1024 ** 3, prevBytes: 10 * 1024 ** 3,
      prevUpdatedAt: iso(1.1), freeBytes: 0, prevFreeBytes: 0, autoVacuum: 2 });
  });
  try {
    const sent = [];
    const hooks = await mod.maintenanceHeartbeat({ client: { session: { promptAsync: async (a) => { sent.push(a); } } } });
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "ok" } } });
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ok" } } });
    const out = await afterTodo(hooks, "ok");
    return out === "OUT" && sent.length === 0;
  } finally { endHook(h); }
})());
t("事件缺 properties/sessionID、空 input、未知事件类型均不抛错", await (async () => {
  const h = hookSandbox();
  try {
    const hooks = await mod.maintenanceHeartbeat({});
    await hooks.event({});
    await hooks.event({ event: { type: "session.created" } });
    await hooks.event({ event: { type: "session.status", properties: { sessionID: "x", status: { type: "busy" } } } });
    await hooks["tool.execute.after"]({});
    return true;
  } finally { endHook(h); }
})());

console.log(`\n${pass} passed, ${fail} failed${failed.length ? `；失败：${failed.join(" | ")}` : ""}`);
process.exit(fail ? 1 : 0);