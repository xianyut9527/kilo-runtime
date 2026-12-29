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
import { execFileSync, spawnSync } from "node:child_process";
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

// 工厂测试安全闸：未注入 deps 的工厂调用（第 10/11 节）默认会用真实 spawn 拉起 pwsh，
// 子进程可能写进真实状态根甚至触碰真实 DB。统一注入假 spawn，保证测试绝不启动真实子进程。
const NOOP_DEPS = { spawnImpl: () => ({ pid: 1, on() { return this; }, unref() {} }) };
const { computeMaintReasons, maintPathsFor, readStatsFile, readStatsHistory, computeReclaimIntent,
  readVacuumBootOutcome, newestErrorEvidenceMs,
  gcWarnCache, refreshWarning, consumeWarning,
  resolveMaintenanceScript, canonicalLocalScript, normalizeStateHome,
  computeAutoHealDecision, runMaintenanceAutoHeal, createHeartbeatPlugin,
  AUTO_HEAL_DUE_MS, AUTO_HEAL_COOLDOWN_MS, AUTO_HEAL_DISABLE_ENV, MAINT_STATE_HOME_ENV,
  AUTO_HEAL_FAIL_RETRY_MS, AUTO_HEAL_FUTURE_TOLERANCE_MS, isLocalAbsolutePath,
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

// 异步断言必须真正 await：t() 是同步判定，直接传 async 函数时 !!Promise 恒真 → 断言从未执行
// （曾致 6 个工厂 E2E 形同虚设）。统一走 tAsync：先 await 结果再判定，抛错同样计失败。
const tAsync = async (name, fn) => {
  let res;
  try { res = await fn(); }
  catch (e) { failed.push(`${name}（抛错：${String(e?.message ?? e).slice(0, 120)}）`); console.error(`  FAIL(throw): ${name}`); fail++; return; }
  t(name, res);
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
t("源码与告警文案均无「下次登录自启会自动补跑」虚假承诺", !/下次登录自启会自动补跑/.test(SRC));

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
let savedStateHomeEnv;
const hookSandbox = (setup) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-hook-"));
  const p = maintPathsFor(dir);
  fs.mkdirSync(path.dirname(p.stateFile), { recursive: true });
  setup?.(p, dir);
  os.homedir = () => dir;
  // 状态根覆盖必须显式清空：宿主环境若设了 KILO_MAINT_STATE_HOME，生产工厂会读它而非 homedir，
  // 沙箱断言（读 dir 下的 state/flag）就会假红/假绿。
  savedStateHomeEnv = process.env[MAINT_STATE_HOME_ENV];
  delete process.env[MAINT_STATE_HOME_ENV];
  return { dir, p };
};
const endHook = (h) => {
  os.homedir = realHomedir; Date.now = realDateNow;
  if (savedStateHomeEnv === undefined) delete process.env[MAINT_STATE_HOME_ENV];
  else process.env[MAINT_STATE_HOME_ENV] = savedStateHomeEnv;
  fs.rmSync(h.dir, { recursive: true, force: true });
};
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
    const hooks = await mod.maintenanceHeartbeat({}, NOOP_DEPS);
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "s1" } } });
    const out = await afterTodo(hooks, "s1");
    return out.includes("[maintenance-heartbeat]") && out.includes("尚未跑过");
  } finally { endHook(h); }
})());
t("宿主两参契约 (input, output)：告警写入 output.output（生产通道）", await (async () => {
  const h = hookSandbox();
  try {
    const hooks = await mod.maintenanceHeartbeat({}, NOOP_DEPS);
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "s2arg" } } });
    const output = { output: "OUT" };
    await hooks["tool.execute.after"]({ tool: "todowrite", sessionID: "s2arg" }, output);
    return output.output.includes("[maintenance-heartbeat]");
  } finally { endHook(h); }
})());
t("单参旧形态兜底仍可注入（兼容旧宿主/旧测试）", await (async () => {
  const h = hookSandbox();
  try {
    const hooks = await mod.maintenanceHeartbeat({}, NOOP_DEPS);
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
    const hooks = await mod.maintenanceHeartbeat({}, NOOP_DEPS);
    // 不发 session.created：只走 tool.execute.after 的重估路径
    await hooks["tool.execute.after"]({ tool: "bash", sessionID: "s-intent" }, { output: "OK" });
    return fs.existsSync(h.p.intentFile);
  } finally { endHook(h); }
})());
t("同会话第二次 todowrite 不重复告警（TTL 节流）", await (async () => {
  const h = hookSandbox();
  try {
    const hooks = await mod.maintenanceHeartbeat({}, NOOP_DEPS);
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "s1" } } });
    await afterTodo(hooks, "s1");
    return (await afterTodo(hooks, "s1")) === "OUT";
  } finally { endHook(h); }
})());
t("维护恢复健康后，过期的陈旧告警不再注入", await (async () => {
  const h = hookSandbox();
  try {
    const hooks = await mod.maintenanceHeartbeat({}, NOOP_DEPS);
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
    const hooks = await mod.maintenanceHeartbeat({}, NOOP_DEPS);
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
    const hooks = await mod.maintenanceHeartbeat(ctx, NOOP_DEPS);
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
    const hooks = await mod.maintenanceHeartbeat(ctx, NOOP_DEPS);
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
    const hooks = await mod.maintenanceHeartbeat(ctx, NOOP_DEPS);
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
    const hooks = await mod.maintenanceHeartbeat(ctx, NOOP_DEPS);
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
    const hooks = await mod.maintenanceHeartbeat({ client: { session: { promptAsync: async (a) => { sent.push(a); } } } }, NOOP_DEPS);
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
    const hooks = await mod.maintenanceHeartbeat({}, NOOP_DEPS);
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
    const hooks = await mod.maintenanceHeartbeat({}, NOOP_DEPS);
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "s2" } } });
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "s2" } } });
    return (await afterTodo(hooks, "s2")).includes("[maintenance-heartbeat]");
  } finally { endHook(h); }
})());
t("promptAsync 发送失败回滚投递标记，todowrite 通道仍可补发", await (async () => {
  const h = hookSandbox();
  try {
    const hooks = await mod.maintenanceHeartbeat({ client: { session: { promptAsync: async () => { throw new Error("net down"); } } } }, NOOP_DEPS);
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "s7" } } });
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "s7" } } }); // 发送失败，不得吞告警
    return (await afterTodo(hooks, "s7")).includes("[maintenance-heartbeat]");
  } finally { endHook(h); }
})());
t("旧事件形态 {name, sessionID} 兜底兼容", await (async () => {
  const h = hookSandbox();
  try {
    const hooks = await mod.maintenanceHeartbeat({}, NOOP_DEPS);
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
    const hooks = await mod.maintenanceHeartbeat({ client: { session: { promptAsync: async (a) => { sent.push(a); } } } }, NOOP_DEPS);
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "ok" } } });
    await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ok" } } });
    const out = await afterTodo(hooks, "ok");
    return out === "OUT" && sent.length === 0;
  } finally { endHook(h); }
})());
t("事件缺 properties/sessionID、空 input、未知事件类型均不抛错", await (async () => {
  const h = hookSandbox();
  try {
    const hooks = await mod.maintenanceHeartbeat({}, NOOP_DEPS);
    await hooks.event({});
    await hooks.event({ event: { type: "session.created" } });
    await hooks.event({ event: { type: "session.status", properties: { sessionID: "x", status: { type: "busy" } } } });
    await hooks["tool.execute.after"]({});
    return true;
  } finally { endHook(h); }
})());

console.log("== 12) 心跳自动补跑（repo 定位 / 决策门控 / spawn 回退 / 冷却 / 工厂 E2E）==");
const withSandbox = (fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-autoheal-"));
  try {
    const p = maintPathsFor(dir);
    fs.mkdirSync(path.dirname(p.stateFile), { recursive: true });
    return fn(dir, p);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};
const pluginDirIn = (repoDir) => path.join(repoDir, "plugin"); // resolveMaintenanceScript 按 <moduleDir>/../scripts/ 回退
const mkRepoScript = (rootDir) => {
  const s = path.join(rootDir, "scripts", "kilo-maintenance.ps1");
  fs.mkdirSync(path.dirname(s), { recursive: true });
  fs.writeFileSync(s, "# fake maintenance script\n");
  return s;
};
const writeAutoState = (p, cleanupDaysAgo, dbDaysAgo) => {
  fs.mkdirSync(path.dirname(p.stateFile), { recursive: true });
  fs.writeFileSync(p.stateFile, `{"lastCleanup":"${iso(cleanupDaysAgo)}","lastDb":"${iso(dbDaysAgo)}"}`);
};

// 假 spawn：记录调用并保存每个子进程的 error 处理器（绝不启动真实子进程）
const fakeSpawner = (behavior) => {
  const calls = [];
  const children = [];
  const spawnImpl = (cmd, args, opts) => {
    const rec = { cmd, args: [...args], opts };
    calls.push(rec);
    const handlers = {};
    const child = {
      pid: 41000 + children.length,
      handlers,
      on(ev, cb) { handlers[ev] = cb; return child; },
      unref() { child.unrefCalled = true; },
    };
    children.push(child);
    if (behavior) return behavior(cmd, rec, child, calls.length);
    return child;
  };
  return { calls, children, spawnImpl };
};

// 生产侧返回真实路径（realpathSync.native 可能改大小写 / 解 junction），断言按真实路径比较
const samePath = (a, b) => {
  if (a === b) return true;
  if (typeof a !== "string" || typeof b !== "string") return false;
  try { return fs.realpathSync.native(a) === fs.realpathSync.native(b); } catch { return false; }
};

t("路径解析：repo-root.txt 指向有效仓库（含改名后的新目录）→ 命中其 scripts/kilo-maintenance.ps1", () => withSandbox((dir, p) => {
  const repo = path.join(dir, "renamed repo");
  const script = mkRepoScript(repo);
  fs.mkdirSync(path.dirname(p.repoRootFile), { recursive: true });
  fs.writeFileSync(p.repoRootFile, `${repo}\n`, "utf8");
  return samePath(resolveMaintenanceScript(p.repoRootFile, path.join(dir, "no-plugin")), script);
}));
t("路径解析：repo-root.txt 指向已失效旧路径（kilo_config）→ 回退插件相对 scripts/", () => withSandbox((dir, p) => {
  const modDir = path.join(dir, "deployed", "plugin");
  const script = mkRepoScript(path.join(dir, "deployed"));
  fs.mkdirSync(modDir, { recursive: true });
  fs.mkdirSync(path.dirname(p.repoRootFile), { recursive: true });
  fs.writeFileSync(p.repoRootFile, path.join(dir, "old-kilo-config-missing") + "\n", "utf8");
  return samePath(resolveMaintenanceScript(p.repoRootFile, modDir), script);
}));
t("路径解析：拒绝相对路径/含换行注入/根目录非 scripts/ 同名文件", () => withSandbox((dir, p) => {
  fs.mkdirSync(path.dirname(p.repoRootFile), { recursive: true });
  const outside = path.join(dir, "evil");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "kilo-maintenance.ps1"), "x"); // 不在 scripts/ 子目录也不拼出 scripts/（脚本名固定）
  fs.writeFileSync(p.repoRootFile, "relative/path\n", "utf8");
  const r1 = resolveMaintenanceScript(p.repoRootFile, path.join(dir, "none"));
  fs.writeFileSync(p.repoRootFile, `${outside}\nextra\n`, "utf8");
  const r2 = resolveMaintenanceScript(p.repoRootFile, path.join(dir, "none"));
  return r1 === null && r2 === null;
}));

t("决策：win32 state 缺失且脚本可定位 → shouldRun + state-missing", () => withSandbox((dir, p) => {
  const script = mkRepoScript(path.join(dir, "repo"));
  fs.writeFileSync(p.repoRootFile, path.dirname(path.dirname(script)), "utf8");
  const d = computeAutoHealDecision(p, NOW, true, { moduleDir: path.join(dir, "none"), env: {} });
  return d.shouldRun === true && d.dueTo === "state-missing" && samePath(d.scriptPath, script) && d.suppressedBy === null;
}));
t("决策：任一子项超 AUTO_HEAL_DUE_MS(24h) 即补跑（不必等 7 天 STALE_DAYS；双侧新鲜不跑）", () => withSandbox((dir, p) => {
  mkRepoScript(path.join(dir, "repo"));
  const opts = { moduleDir: pluginDirIn(path.join(dir, "repo")), env: {} };
  writeAutoState(p, 0.5, 0.5); // 双侧 12h 前 → 未到期
  const halfDay = computeAutoHealDecision(p, NOW, true, opts);
  writeAutoState(p, 2, 0.5); // lastCleanup 2 天前、lastDb 12h 前（任一单侧到期即触发）
  const oneSide = computeAutoHealDecision(p, NOW, true, opts);
  writeAutoState(p, 1.5, 1.5); // 36h > 24h 但 < 7 天
  const stale36h = computeAutoHealDecision(p, NOW, true, opts);
  writeAutoState(p, 2 / 24, 2 / 24); // 双侧 2h 新鲜 → 不补跑
  const fresh = computeAutoHealDecision(p, NOW, true, opts);
  return !halfDay.shouldRun && oneSide.shouldRun && stale36h.shouldRun && stale36h.dueTo === "stale"
    && !fresh.shouldRun && fresh.dueTo === null;
}));
t(`常量口径：AUTO_HEAL_DUE_MS=24h、AUTO_HEAL_COOLDOWN_MS=6h`, AUTO_HEAL_DUE_MS === 86400000 && AUTO_HEAL_COOLDOWN_MS === 21600000);
t("门控：冷却期内不重跑；超冷却期/未来时间戳时钟回拨不误锁", () => withSandbox((dir, p) => {
  mkRepoScript(path.join(dir, "repo"));
  const opts = { moduleDir: pluginDirIn(path.join(dir, "repo")), env: {} };
  writeAutoState(p, 10, 10);
  fs.writeFileSync(p.autoHealStateFile, JSON.stringify({ lastAttemptAt: NOW - 3600 * 1000 }));
  const cooling = computeAutoHealDecision(p, NOW, true, opts);
  fs.writeFileSync(p.autoHealStateFile, JSON.stringify({ lastAttemptAt: NOW - AUTO_HEAL_COOLDOWN_MS - 1000 }));
  const expired = computeAutoHealDecision(p, NOW, true, opts);
  fs.writeFileSync(p.autoHealStateFile, JSON.stringify({ lastAttemptAt: NOW + 2 * 3600 * 1000 }));
  const future = computeAutoHealDecision(p, NOW, true, opts);
  return !cooling.shouldRun && cooling.suppressedBy === "cooldown" && expired.shouldRun && future.shouldRun;
}));
t("门控：opt-out 哨兵 / KILO_MAINT_AUTOHEAL_DISABLE 仅精确 '1' / POSIX 均不触发", () => withSandbox((dir, p) => {
  mkRepoScript(path.join(dir, "repo"));
  const opts = { moduleDir: pluginDirIn(path.join(dir, "repo")) };
  fs.writeFileSync(p.disabledSentinel, "opt out");
  const byOptOut = computeAutoHealDecision(p, NOW, true, { ...opts, env: {} });
  fs.rmSync(p.disabledSentinel);
  const byEnv = computeAutoHealDecision(p, NOW, true, { ...opts, env: { [AUTO_HEAL_DISABLE_ENV]: "1" } });
  const envZero = computeAutoHealDecision(p, NOW, true, { ...opts, env: { [AUTO_HEAL_DISABLE_ENV]: "0" } });
  const posix = computeAutoHealDecision(p, NOW, false, opts);
  return byOptOut.suppressedBy === "opt-out" && !byOptOut.shouldRun
    && byEnv.suppressedBy === "env" && !byEnv.shouldRun
    && envZero.shouldRun
    && posix.suppressedBy === "platform" && !posix.shouldRun;
}));
t("未定位脚本时不写冷却标记、不 spawn（修复路径后立即可补）", () => withSandbox((dir, p) => {
  const fake = fakeSpawner();
  const r = runMaintenanceAutoHeal(p, NOW, { isWin32: true, spawnImpl: fake.spawnImpl, env: {}, moduleDir: path.join(dir, "none") });
  return !r.triggered && r.reason === "script-not-found" && fake.calls.length === 0 && !fs.existsSync(p.autoHealStateFile);
}));

t("spawn 执行：pwsh.exe -AutoIfDue detached + windowsHide + stdio ignore + unref + 原子冷却标记", () => withSandbox((dir, p) => {
  const repo = path.join(dir, "repo");
  const script = mkRepoScript(repo);
  fs.writeFileSync(p.repoRootFile, repo, "utf8");
  const fake = fakeSpawner();
  const r = runMaintenanceAutoHeal(p, NOW, { isWin32: true, spawnImpl: fake.spawnImpl, env: {}, moduleDir: path.join(dir, "none") });
  const c = fake.calls[0];
  const marker = JSON.parse(fs.readFileSync(p.autoHealStateFile, "utf8"));
  return r.triggered === true && fake.calls.length === 1 && c.cmd === "pwsh.exe"
    && c.args.includes("-File") && c.args.some((x) => samePath(x, script)) && c.args.includes("-AutoIfDue")
    && !c.args.includes("-RunOnce") && !c.args.includes("-VacuumNow")
    && c.opts.detached === true && c.opts.windowsHide === true && c.opts.stdio === "ignore"
    && fake.children[0].unrefCalled === true
    && marker.lastAttemptAt === NOW && marker.pid === fake.children[0].pid && !marker.lastError
    && !fs.readdirSync(path.dirname(p.autoHealStateFile)).some((n) => n.includes(".tmp-"));
}));

t("spawn 显式传 env 并钉住 KILO_MAINT_STATE_HOME=决策状态根（防状态根分裂 / 沙箱泄漏）", () => withSandbox((dir, p) => {
  const repo = path.join(dir, "repo");
  const script = mkRepoScript(repo);
  fs.writeFileSync(p.repoRootFile, repo, "utf8");
  const fake = fakeSpawner();
  const r = runMaintenanceAutoHeal(p, NOW, {
    isWin32: true, spawnImpl: fake.spawnImpl, env: { KEEP_ME: "1" }, moduleDir: path.join(dir, "none"),
  });
  const c = fake.calls[0];
  const env = (c && c.opts && c.opts.env) || {};
  return r.triggered === true && fake.calls.length === 1
    && typeof env[MAINT_STATE_HOME_ENV] === "string" && samePath(env[MAINT_STATE_HOME_ENV], p.stateRoot || "")
    && env.KEEP_ME === "1"
    && c.args.some((x) => samePath(x, script));
}));
t("冷却防重入：上次补跑后 state 仍未刷新时 6h 内不重复拉起，超 6h 才重试", () => withSandbox((dir, p) => {
  mkRepoScript(path.join(dir, "repo"));
  const fake = fakeSpawner();
  const deps = { isWin32: true, spawnImpl: fake.spawnImpl, env: {}, moduleDir: pluginDirIn(path.join(dir, "repo")) };
  runMaintenanceAutoHeal(p, NOW, deps);
  const r2 = runMaintenanceAutoHeal(p, NOW + 10 * 60 * 1000, deps); // 10 分钟后仍未刷新 state
  const r3 = runMaintenanceAutoHeal(p, NOW + AUTO_HEAL_COOLDOWN_MS + 1000, deps); // 6h 后
  return r2.triggered === false && r2.reason === "cooldown" && r3.triggered === true && fake.calls.length === 2;
}));
t("子进程 error 异步回退：pwsh.exe ENOENT → 自动改启 powershell.exe；再次失败落 lastError 且不再无限重试", () => withSandbox((dir, p) => {
  mkRepoScript(path.join(dir, "repo"));
  const fake = fakeSpawner();
  const deps = { isWin32: true, spawnImpl: fake.spawnImpl, env: {}, moduleDir: pluginDirIn(path.join(dir, "repo")) };
  runMaintenanceAutoHeal(p, NOW, deps);
  fake.children[0].handlers.error(new Error("spawn pwsh.exe ENOENT"));
  const afterFallback = fake.calls.length === 2 && fake.calls[1].cmd === "powershell.exe" && fake.calls[1].args.includes("-AutoIfDue");
  fake.children[1].handlers.error(new Error("spawn powershell.exe ENOENT"));
  const marker = JSON.parse(fs.readFileSync(p.autoHealStateFile, "utf8"));
  return afterFallback && /powershell\.exe ENOENT/.test(marker.lastError || "") && fake.calls.length === 2;
}));
t("子进程同步抛错回退：pwsh.exe 抛错 → powershell.exe 成功 → triggered=true 且 marker 无残留 lastError", () => withSandbox((dir, p) => {
  mkRepoScript(path.join(dir, "repo"));
  const fake = fakeSpawner((cmd) => {
    if (cmd === "pwsh.exe") throw new Error("ENOENT sync pwsh");
    return { pid: 43210, on() { return this; }, unref() {} };
  });
  const r = runMaintenanceAutoHeal(p, NOW, { isWin32: true, spawnImpl: fake.spawnImpl, env: {}, moduleDir: pluginDirIn(path.join(dir, "repo")) });
  const marker = JSON.parse(fs.readFileSync(p.autoHealStateFile, "utf8"));
  return r.triggered === true && fake.calls.map((c) => c.cmd).join(",") === "pwsh.exe,powershell.exe"
    && marker.pid === 43210 && !marker.lastError;
}));
t("两个解释器同步抛错均失败：不向外抛异常、reason=spawn-failed、记录 lastError", () => withSandbox((dir, p) => {
  mkRepoScript(path.join(dir, "repo"));
  const fake = fakeSpawner(() => { throw new Error("both missing"); });
  const r = runMaintenanceAutoHeal(p, NOW, { isWin32: true, spawnImpl: fake.spawnImpl, env: {}, moduleDir: pluginDirIn(path.join(dir, "repo")) });
  const marker = JSON.parse(fs.readFileSync(p.autoHealStateFile, "utf8"));
  return r.triggered === false && r.reason === "spawn-failed" && /both missing/.test(marker.lastError || "");
}));
t("文案诚实性：脚本缺失 / opt-out / env 禁用时绝不声称已接管自动补跑或下次登录补跑", () => withSandbox((dir, p) => {
  writeAutoState(p, 10, 10);
  const missingScript = computeMaintReasons(p, NOW, true, { moduleDir: path.join(dir, "none"), env: {} });
  mkRepoScript(path.join(dir, "repo"));
  const md = { moduleDir: pluginDirIn(path.join(dir, "repo")) };
  const hasScript = computeMaintReasons(p, NOW, true, { ...md, env: {} });
  const envOff = computeMaintReasons(p, NOW, true, { ...md, env: { [AUTO_HEAL_DISABLE_ENV]: "1" } });
  fs.writeFileSync(p.disabledSentinel, "");
  const optedOut = computeMaintReasons(p, NOW, true, { ...md, env: {} });
  const textOf = (a) => a.join(" | ");
  return !/下次登录|已接管/.test(textOf(missingScript)) && /未定位到维护脚本/.test(textOf(missingScript))
    && /心跳已接管后台自动补跑/.test(textOf(hasScript)) && !/下次登录自启/.test(textOf(hasScript))
    && new RegExp(AUTO_HEAL_DISABLE_ENV).test(textOf(envOff)) && !/已接管/.test(textOf(envOff))
    && /天没跑/.test(textOf(optedOut)) && /opt-out 哨兵生效，心跳自动补跑已禁用/.test(textOf(optedOut)) && !/已接管|下次登录/.test(textOf(optedOut));
}));

// 工厂端到端：完全注入 homedir/spawnImpl/moduleDir，不碰 os.homedir 全局，也不启动真实子进程
await tAsync("工厂 E2E：注入 homedir+repo-root.txt+假 spawn → session.created 真实调用 -AutoIfDue，注入文案无虚假承诺", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-factory-auto-"));
  try {
    const home = path.join(dir, "home");
    const p = maintPathsFor(home);
    fs.mkdirSync(path.dirname(p.repoRootFile), { recursive: true });
    const script = mkRepoScript(path.join(dir, "relocated-repo"));
    fs.writeFileSync(p.repoRootFile, path.join(dir, "relocated-repo"), "utf8");
    const fake = fakeSpawner();
    const hooks = await createHeartbeatPlugin({}, {
      homedir: home, isWin32: true, spawnImpl: fake.spawnImpl, env: {}, moduleDir: path.join(dir, "none"),
    });
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "s-auto" } } });
    const output = { output: "OUT" };
    await hooks["tool.execute.after"]({ tool: "todowrite", sessionID: "s-auto" }, output);
    return fake.calls.length === 1 && fake.calls[0].args.some((x) => samePath(x, script))
      && fs.existsSync(p.autoHealStateFile)
      && output.output.includes("心跳已接管后台自动补跑")
      && !output.output.includes("下次登录自启会自动补跑")
      && !/-RunOnce|跑 scripts\//.test(output.output);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
await tAsync("工厂 E2E：opt-out / KILO_MAINT_AUTOHEAL_DISABLE=1 / POSIX 均零 spawn（POSIX 保持零 PowerShell）", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-factory-guard-"));
  try {
    const fake = fakeSpawner();
    // 1) opt-out
    const h1 = path.join(dir, "h1");
    fs.mkdirSync(maintPathsFor(h1).disabledSentinel.replace(/[^/\\]+$/, ""), { recursive: true });
    fs.writeFileSync(maintPathsFor(h1).disabledSentinel, "");
    const hooks1 = await createHeartbeatPlugin({}, { homedir: h1, isWin32: true, spawnImpl: fake.spawnImpl, env: {} });
    await hooks1.event({ event: { type: "session.created", properties: { sessionID: "g1" } } });
    // 2) env=1
    const h2 = path.join(dir, "h2");
    const hooks2 = await createHeartbeatPlugin({}, {
      homedir: h2, isWin32: true, spawnImpl: fake.spawnImpl, env: { [AUTO_HEAL_DISABLE_ENV]: "1" },
    });
    await hooks2.event({ event: { type: "session.created", properties: { sessionID: "g2" } } });
    const out2 = { output: "OUT" };
    await hooks2["tool.execute.after"]({ tool: "todowrite", sessionID: "g2" }, out2);
    // 3) POSIX
    const h3 = path.join(dir, "h3");
    fs.mkdirSync(path.dirname(maintPathsFor(h3).statsFile), { recursive: true });
    writeStats(maintPathsFor(h3), { updatedAt: iso(0.1), dbBytes: 1024, prevBytes: 1024, prevUpdatedAt: iso(1), freeBytes: 0, prevFreeBytes: 0, autoVacuum: 2 });
    const hooks3 = await createHeartbeatPlugin({}, { homedir: h3, isWin32: false, spawnImpl: fake.spawnImpl, env: {} });
    await hooks3.event({ event: { type: "session.created", properties: { sessionID: "g3" } } });
    return fake.calls.length === 0 && out2.output.includes(AUTO_HEAL_DISABLE_ENV);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

console.log("== 13) 状态根口径（KILO_MAINT_STATE_HOME 与 kilo-maintenance.ps1 / install.ps1 对齐）==");
t("maintPathsFor(home, stateHome)：状态文件落 stateHome、memoryDir 仍落真实 homedir；空白/未传回退 homedir", () => withSandbox((dir) => {
  const home = path.join(dir, "home");
  const stateHome = path.join(dir, "state-home");
  const withState = maintPathsFor(home, stateHome);
  const blank = maintPathsFor(home, "   ");
  const plain = maintPathsFor(home);
  const under = (f, base) => f.startsWith(path.join(base, ".local", "state", "kilo", "maintenance"));
  return under(withState.stateFile, stateHome) && under(withState.repoRootFile, stateHome)
    && under(withState.autoHealStateFile, stateHome) && under(withState.disabledSentinel, stateHome)
    && under(withState.statsFile, stateHome) && under(withState.flagFile, stateHome)
    && withState.memoryDir === path.join(home, ".local", "share", "kilo", "memory")
    && under(blank.stateFile, home) && under(plain.stateFile, home) && plain.memoryDir === withState.memoryDir;
}));
await tAsync("工厂 E2E：KILO_MAINT_STATE_HOME=X → 读 X 的锚点并在 X 写冷却标记，homedir=Y 零写入", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-statehome-"));
  try {
    const home = path.join(dir, "home");
    const stateHome = path.join(dir, "state-home");
    const px = maintPathsFor(home, stateHome);
    const py = maintPathsFor(home);
    fs.mkdirSync(path.dirname(px.repoRootFile), { recursive: true });
    const script = mkRepoScript(path.join(dir, "relocated-repo"));
    fs.writeFileSync(px.repoRootFile, path.join(dir, "relocated-repo"), "utf8");
    const fake = fakeSpawner();
    const hooks = await createHeartbeatPlugin({}, {
      homedir: home, isWin32: true, spawnImpl: fake.spawnImpl,
      env: { [MAINT_STATE_HOME_ENV]: stateHome }, moduleDir: path.join(dir, "none"),
    });
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "sh1" } } });
    const output = { output: "OUT" };
    await hooks["tool.execute.after"]({ tool: "todowrite", sessionID: "sh1" }, output);
    return fake.calls.length === 1 && fake.calls[0].args.some((x) => samePath(x, script))
      && fs.existsSync(px.autoHealStateFile) && !fs.existsSync(py.autoHealStateFile)
      && !fs.existsSync(py.stateFile) && !fs.existsSync(py.intentFile)
      && output.output.includes("心跳已接管后台自动补跑")
      && !output.output.includes("下次登录自启会自动补跑");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
await tAsync("工厂 E2E：X 内 state 新鲜而 homedir=Y 无 state → 零 spawn、零告警（证明读状态根而非 homedir）", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-statehome-fresh-"));
  try {
    const home = path.join(dir, "home");
    const stateHome = path.join(dir, "state-home");
    const px = maintPathsFor(home, stateHome);
    fs.mkdirSync(path.dirname(px.repoRootFile), { recursive: true });
    mkRepoScript(path.join(dir, "relocated-repo"));
    fs.writeFileSync(px.repoRootFile, path.join(dir, "relocated-repo"), "utf8");
    writeAutoState(px, 0.1, 0.1);
    const fake = fakeSpawner();
    const hooks = await createHeartbeatPlugin({}, {
      homedir: home, isWin32: true, spawnImpl: fake.spawnImpl,
      env: { [MAINT_STATE_HOME_ENV]: stateHome }, moduleDir: path.join(dir, "none"),
    });
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "sh2" } } });
    const output = { output: "OUT" };
    await hooks["tool.execute.after"]({ tool: "todowrite", sessionID: "sh2" }, output);
    return fake.calls.length === 0 && !fs.existsSync(px.autoHealStateFile) && output.output === "OUT";
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
await tAsync("工厂 E2E：KILO_MAINT_STATE_HOME 空白/未设 → 回退 homedir，锚点在 homedir 时照常补跑", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-statehome-fallback-"));
  try {
    const home = path.join(dir, "home");
    const p = maintPathsFor(home);
    fs.mkdirSync(path.dirname(p.repoRootFile), { recursive: true });
    const script = mkRepoScript(path.join(dir, "relocated-repo"));
    fs.writeFileSync(p.repoRootFile, path.join(dir, "relocated-repo"), "utf8");
    const fake = fakeSpawner();
    const hooks = await createHeartbeatPlugin({}, {
      homedir: home, isWin32: true, spawnImpl: fake.spawnImpl,
      env: { [MAINT_STATE_HOME_ENV]: "   " }, moduleDir: path.join(dir, "none"),
    });
    await hooks.event({ event: { type: "session.created", properties: { sessionID: "sh3" } } });
    const hooks2 = await createHeartbeatPlugin({}, {
      homedir: home, isWin32: true, spawnImpl: fake.spawnImpl, env: {}, moduleDir: path.join(dir, "none"),
    });
    await hooks2.event({ event: { type: "session.created", properties: { sessionID: "sh4" } } });
    // 第二次已过 6h 冷却？未过 → 只允许 1 次 spawn（冷却标记由第一次写入）
    return fake.calls.length === 1 && fake.calls[0].args.some((x) => samePath(x, script)) && fs.existsSync(p.autoHealStateFile);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

console.log("== 14) 异源复核修复回归（UNC 拒绝 / 状态根口径 / 未来时间戳 / 失败标记）==");
t("本地绝对路径校验：拒绝 UNC / \\\\?\\ 设备前缀 / 相对 / 盘符相对，保留本地盘符绝对路径", () => {
  const abs = path.join(os.tmpdir(), "probe");
  return isLocalAbsolutePath(abs) === true
    && isLocalAbsolutePath("\\\\evil-server\\share\\repo") === false
    && isLocalAbsolutePath("\\\\?\\C:\\repo") === false
    && isLocalAbsolutePath("//evil-server/share/repo") === false
    && isLocalAbsolutePath("relative/path") === false
    && isLocalAbsolutePath("C:relative") === false
    && isLocalAbsolutePath("") === false;
});
t("路径解析：拒绝 UNC / 设备前缀锚点（隐藏窗口 Bypass 自动执行不得指向网络可写脚本），本地仓库照常命中", () => withSandbox((dir, p) => {
  fs.mkdirSync(path.dirname(p.repoRootFile), { recursive: true });
  const none = path.join(dir, "none");
  const rejected = ["\\\\evil-server\\share\\repo", "\\\\?\\C:\\repo", "//evil-server/share/repo"]
    .map((raw) => { fs.writeFileSync(p.repoRootFile, `${raw}\n`, "utf8"); return resolveMaintenanceScript(p.repoRootFile, none); });
  const repo = path.join(dir, "repo");
  const script = mkRepoScript(repo);
  fs.writeFileSync(p.repoRootFile, `${repo}\n`, "utf8");
  return rejected.every((r) => r === null) && samePath(resolveMaintenanceScript(p.repoRootFile, none), script);
}));
t("决策：state 时间戳落在未来（时钟回拨 / 异机拷贝）→ 视为 stale 补跑，不再永久静默", () => withSandbox((dir, p) => {
  mkRepoScript(path.join(dir, "repo"));
  const opts = { moduleDir: pluginDirIn(path.join(dir, "repo")), env: {} };
  writeAutoState(p, -3, -3);
  const bothFuture = computeAutoHealDecision(p, NOW, true, opts);
  writeAutoState(p, -3, 0.1);
  const oneFuture = computeAutoHealDecision(p, NOW, true, opts);
  writeAutoState(p, 0.1, 0.1);
  const fresh = computeAutoHealDecision(p, NOW, true, opts);
  return bothFuture.shouldRun && bothFuture.dueTo === "stale"
    && oneFuture.shouldRun && oneFuture.dueTo === "stale" && !fresh.shouldRun && fresh.dueTo === null;
}));
t("失败标记：两解释器同步失败 → pid=null + lastError + 真实 lastAttemptAt + nextRetryAt(15min)（10min 内仍冷却、16min 后可重试）", () => withSandbox((dir, p) => {
  mkRepoScript(path.join(dir, "repo"));
  const fake = fakeSpawner(() => { throw new Error("both missing"); });
  const moduleDir = pluginDirIn(path.join(dir, "repo"));
  const r = runMaintenanceAutoHeal(p, NOW, { isWin32: true, spawnImpl: fake.spawnImpl, env: {}, moduleDir, nowFn: () => NOW });
  const marker = JSON.parse(fs.readFileSync(p.autoHealStateFile, "utf8"));
  const soon = computeAutoHealDecision(p, NOW + 10 * 60 * 1000, true, { moduleDir, env: {} });
  const later = computeAutoHealDecision(p, NOW + AUTO_HEAL_FAIL_RETRY_MS + 60 * 1000, true, { moduleDir, env: {} });
  return r.reason === "spawn-failed" && marker.pid === null && /both missing/.test(marker.lastError || "")
    && marker.lastAttemptAt === NOW && marker.nextRetryAt === NOW + AUTO_HEAL_FAIL_RETRY_MS
    && !soon.shouldRun && soon.suppressedBy === "cooldown" && later.shouldRun;
}));
t("异步 error 回退：pwsh 异步失败且回退同步抛错 → 仍落 lastError（不得让文案谎称已接管）", () => withSandbox((dir, p) => {
  mkRepoScript(path.join(dir, "repo"));
  const fake = fakeSpawner((cmd, rec, child) => {
    if (cmd === "powershell.exe") throw new Error("fallback powershell missing");
    return child;
  });
  runMaintenanceAutoHeal(p, NOW, { isWin32: true, spawnImpl: fake.spawnImpl, env: {}, moduleDir: pluginDirIn(path.join(dir, "repo")) });
  fake.children[0].handlers.error(new Error("spawn pwsh.exe ENOENT"));
  const marker = JSON.parse(fs.readFileSync(p.autoHealStateFile, "utf8"));
  return fake.calls.length === 2 && fake.calls[1].cmd === "powershell.exe"
    && /fallback powershell missing/.test(marker.lastError || "") && marker.pid === null;
}));
t("回退成功后首个解释器的后续 error 事件不覆盖回退子进程标记（pid 保留、无 lastError）", () => withSandbox((dir, p) => {
  mkRepoScript(path.join(dir, "repo"));
  const fake = fakeSpawner();
  runMaintenanceAutoHeal(p, NOW, { isWin32: true, spawnImpl: fake.spawnImpl, env: {}, moduleDir: pluginDirIn(path.join(dir, "repo")) });
  fake.children[0].handlers.error(new Error("pwsh late ENOENT"));
  fake.children[0].handlers.error(new Error("pwsh second error"));
  const marker = JSON.parse(fs.readFileSync(p.autoHealStateFile, "utf8"));
  return fake.calls.length === 2 && marker.pid === fake.children[1].pid && !marker.lastError;
}));
t("常量口径：失败重试窗口 15min、未来时间戳容差 5min",
  AUTO_HEAL_FAIL_RETRY_MS === 15 * 60 * 1000 && AUTO_HEAL_FUTURE_TOLERANCE_MS === 5 * 60 * 1000);
await tAsync("工厂 E2E：KILO_MAINT_STATE_HOME 带前后空格 → 用 trim 后绝对路径；相对路径 / UNC → 回退 homedir", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-statehome-norm-"));
  try {
    const home = path.join(dir, "home");
    const stateHome = path.join(dir, "state-home");
    const px = maintPathsFor(home, stateHome);
    const py = maintPathsFor(home);
    const repo = path.join(dir, "relocated-repo");
    mkRepoScript(repo);
    for (const p of [px, py]) {
      fs.mkdirSync(path.dirname(p.repoRootFile), { recursive: true });
      fs.writeFileSync(p.repoRootFile, `${repo}\n`, "utf8");
    }
    const run = async (envVal, sid) => {
      const fake = fakeSpawner();
      const hooks = await createHeartbeatPlugin({}, {
        homedir: home, isWin32: true, spawnImpl: fake.spawnImpl,
        env: { [MAINT_STATE_HOME_ENV]: envVal }, moduleDir: path.join(dir, "none"),
      });
      await hooks.event({ event: { type: "session.created", properties: { sessionID: sid } } });
      await hooks["tool.execute.after"]({ tool: "todowrite", sessionID: sid }, { output: "OUT" });
      return fake.calls.length;
    };
    const padded = await run(`  ${stateHome}  `, "n1");
    const paddedOk = padded === 1 && fs.existsSync(px.autoHealStateFile) && !fs.existsSync(py.autoHealStateFile);
    fs.rmSync(px.autoHealStateFile, { force: true });
    const relative = await run("relative-state-home", "n2");
    const relativeOk = relative === 1 && fs.existsSync(py.autoHealStateFile) && !fs.existsSync(px.autoHealStateFile);
    fs.rmSync(py.autoHealStateFile, { force: true });
    const unc = await run("\\\\evil-server\\share", "n3");
    const uncOk = unc === 1 && fs.existsSync(py.autoHealStateFile) && !fs.existsSync(px.autoHealStateFile);
    return paddedOk && relativeOk && uncOk;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

console.log("== 15) 最终本地性复核（realpath：junction / 映射网络盘 / 设备前缀）与 nextRetryAt ==");
t("canonicalLocalScript：解析到 UNC / \\\\?\\UNC\\ / \\\\.\ 设备路径或解析失败一律拒绝，本地盘返回真实路径", () => {
  const local = path.join(os.tmpdir(), "probe-local", "scripts", "kilo-maintenance.ps1");
  return canonicalLocalScript(local, () => local) === local
    && canonicalLocalScript(local, () => `\\\\?\\${local}`) === local
    && canonicalLocalScript(local, () => "\\\\evil-server\\share\\repo\\scripts\\kilo-maintenance.ps1") === null
    && canonicalLocalScript(local, () => "\\\\?\\UNC\\evil-server\\share\\repo\\scripts\\kilo-maintenance.ps1") === null
    && canonicalLocalScript(local, () => "\\\\.\\Z:\\repo\\scripts\\kilo-maintenance.ps1") === null
    && canonicalLocalScript(local, () => "relative\\scripts\\kilo-maintenance.ps1") === null
    && canonicalLocalScript(local, () => "") === null
    && canonicalLocalScript(local, () => { throw new Error("ENOENT"); }) === null;
});
t("路径解析：锚点经 junction / 映射网络盘解析到 UNC → 拒绝，不执行网络脚本；本地候选照常命中", () => withSandbox((dir, p) => {
  fs.mkdirSync(path.dirname(p.repoRootFile), { recursive: true });
  const none = path.join(dir, "none");
  const remote = "\\\\evil-server\\share\\repo\\scripts\\kilo-maintenance.ps1";
  const repo = path.join(dir, "repo");
  mkRepoScript(repo);
  fs.writeFileSync(p.repoRootFile, `${repo}\n`, "utf8");
  const viaRemote = resolveMaintenanceScript(p.repoRootFile, none, fs.existsSync, () => remote);
  const deployed = path.join(dir, "deployed");
  const script = mkRepoScript(deployed);
  const viaFallback = resolveMaintenanceScript(p.repoRootFile, pluginDirIn(deployed), fs.existsSync,
    (c) => (c.startsWith(deployed) ? fs.realpathSync.native(c) : remote));
  return viaRemote === null && samePath(viaFallback, script);
}));
t("决策：失败标记 nextRetryAt 窗口内冷却、窗口过后（未满 6h）可重试；成功标记仍按 6h 冷却", () => withSandbox((dir, p) => {
  mkRepoScript(path.join(dir, "repo"));
  const opts = { moduleDir: pluginDirIn(path.join(dir, "repo")), env: {} };
  writeAutoState(p, 10, 10);
  fs.writeFileSync(p.autoHealStateFile, JSON.stringify({
    lastAttemptAt: NOW, pid: null, lastError: "boom", nextRetryAt: NOW + AUTO_HEAL_FAIL_RETRY_MS,
  }));
  const inWindow = computeAutoHealDecision(p, NOW + 10 * 60 * 1000, true, opts);
  const afterWindow = computeAutoHealDecision(p, NOW + AUTO_HEAL_FAIL_RETRY_MS + 60 * 1000, true, opts);
  fs.writeFileSync(p.autoHealStateFile, JSON.stringify({ lastAttemptAt: NOW, pid: 4242 }));
  const success6h = computeAutoHealDecision(p, NOW + AUTO_HEAL_FAIL_RETRY_MS + 60 * 1000, true, opts);
  return !inWindow.shouldRun && inWindow.suppressedBy === "cooldown"
    && afterWindow.shouldRun && afterWindow.suppressedBy === null
    && !success6h.shouldRun && success6h.suppressedBy === "cooldown";
}));
t("状态根归一化：trim + 本地绝对路径；纯盘根 / 空白 / 相对 / UNC / 设备前缀 → undefined", () => {
  const abs = path.join(os.tmpdir(), "state-home");
  return normalizeStateHome(`  ${abs}  `) === abs
    && normalizeStateHome(abs) === abs
    && normalizeStateHome("C:\\") === undefined
    && normalizeStateHome("C:/") === undefined
    && normalizeStateHome("C:\\\\") === undefined
    && normalizeStateHome("C://") === undefined
    && normalizeStateHome("/") === undefined
    && normalizeStateHome("   ") === undefined
    && normalizeStateHome("relative-state-home") === undefined
    && normalizeStateHome("\\\\evil-server\\share") === undefined
    && normalizeStateHome("\\\\?\\C:\\state") === undefined
    && normalizeStateHome(undefined) === undefined;
});

// ── 16) 查漏补缺：补跑子进程退出码观测、15min 失败重试闭环与 error.log 证据链（2026-12-29）──
// 根因：此前只监听 spawn 的 error 事件（解释器找不到才触发），脚本启动成功但维护失败（ps1 exit 1）
// 只发 exit、不发 error，且不写 error.log → 无 lastError、6h 冷却而非承诺的 15min，文案却称「已接管」。
console.log("== 16) 补跑子进程 exit 观测 / 15min 重试 / 真实 unref 非阻塞 ==");
t("子进程 exit(1)：落退出码 lastError + pid:null，nextRetryAt 锚定失败时刻（长任务跑 20min 失败后 15min 重试，不白等 6h）", () => withSandbox((dir, p) => {
  const repo = path.join(dir, "repo");
  mkRepoScript(repo);
  writeAutoState(p, 10, 10);
  const moduleDir = pluginDirIn(repo);
  let fakeNow = NOW;
  const fake = fakeSpawner();
  const deps = { isWin32: true, spawnImpl: fake.spawnImpl, env: {}, moduleDir, nowFn: () => fakeNow };
  runMaintenanceAutoHeal(p, NOW, deps);
  fakeNow = NOW + 20 * 60 * 1000; // 补跑跑了 20 分钟才失败退出
  fake.children[0].handlers.exit(1);
  const m = JSON.parse(fs.readFileSync(p.autoHealStateFile, "utf8"));
  const inWin = computeAutoHealDecision(p, fakeNow + 10 * 60 * 1000, true, { moduleDir, env: {} });
  const after = computeAutoHealDecision(p, m.nextRetryAt + 1000, true, { moduleDir, env: {} });
  const warns = computeMaintReasons(p, fakeNow, true, { moduleDir, env: {} });
  const warnText = warns.join("；");
  return /维护脚本退出码 1/.test(m.lastError || "") && m.pid === null && m.lastAttemptAt === NOW
    && m.nextRetryAt === fakeNow + AUTO_HEAL_FAIL_RETRY_MS
    && !inWin.shouldRun && inWin.suppressedBy === "cooldown" && after.shouldRun
    && /上次自动补跑失败/.test(warnText) && /维护脚本退出码 1/.test(warnText) && !/启动失败/.test(warnText);
}));
t("子进程 exit(0)：清除旧 lastError/nextRetryAt 与死 pid、写 lastOkAt；settled 后迟到的 exit/error 不改写标记", () => withSandbox((dir, p) => {
  mkRepoScript(path.join(dir, "repo"));
  const moduleDir = pluginDirIn(path.join(dir, "repo"));
  let fakeNow = NOW;
  const fake = fakeSpawner();
  // 先制造一次失败留下 lastError，再模拟下一轮成功
  runMaintenanceAutoHeal(p, NOW, { isWin32: true, spawnImpl: fake.spawnImpl, env: {}, moduleDir, nowFn: () => fakeNow });
  fake.children[0].handlers.exit(2);
  const hadErr = /退出码 2/.test(JSON.parse(fs.readFileSync(p.autoHealStateFile, "utf8")).lastError || "");
  fakeNow = NOW + 20 * 60 * 1000;
  runMaintenanceAutoHeal(p, fakeNow, { isWin32: true, spawnImpl: fake.spawnImpl, env: {}, moduleDir, nowFn: () => fakeNow });
  fakeNow += 30 * 1000;
  fake.children[1].handlers.exit(0);
  const afterOk = JSON.parse(fs.readFileSync(p.autoHealStateFile, "utf8"));
  // settled 后再来非零 exit / error 均不得把成功标记改回失败
  fake.children[1].handlers.exit(1);
  fake.children[1].handlers.error(new Error("late error after exit0"));
  const afterLate = JSON.parse(fs.readFileSync(p.autoHealStateFile, "utf8"));
  const stillCooling = computeAutoHealDecision(p, fakeNow + 30 * 60 * 1000, true, { moduleDir, env: {} });
  return hadErr && afterOk.lastAttemptAt === fakeNow - 30 * 1000 && afterOk.lastOkAt === fakeNow
    && afterOk.pid === null && !("lastError" in afterOk) && !("nextRetryAt" in afterOk)
    && JSON.stringify(afterLate) === JSON.stringify(afterOk)
    && !stillCooling.shouldRun && stillCooling.suppressedBy === "cooldown";
}));
t("信号终止 exit(null) 视为失败；首解释器 error 回退后其迟到 exit 不覆盖回退子进程，回退 exit 正常收尾", () => withSandbox((dir, p) => {
  mkRepoScript(path.join(dir, "repo"));
  const moduleDir = pluginDirIn(path.join(dir, "repo"));
  const fake = fakeSpawner();
  runMaintenanceAutoHeal(p, NOW, { isWin32: true, spawnImpl: fake.spawnImpl, env: {}, moduleDir, nowFn: () => NOW });
  fake.children[0].handlers.error(new Error("pwsh ENOENT"));
  fake.children[0].handlers.exit(1); // 迟到 exit 被 settled 拦截
  const mid = JSON.parse(fs.readFileSync(p.autoHealStateFile, "utf8"));
  const midOk = fake.calls.length === 2 && mid.pid === fake.children[1].pid && !mid.lastError;
  fake.children[1].handlers.exit(null);
  const m = JSON.parse(fs.readFileSync(p.autoHealStateFile, "utf8"));
  return midOk && m.pid === null && /null（信号终止）/.test(m.lastError || "")
    && m.nextRetryAt === NOW + AUTO_HEAL_FAIL_RETRY_MS;
}));
t("真实子进程（非 mock）：detached+unref+exit 监听不阻塞宿主退出（<2.5s 退出的宿主不被 4s 子进程拖住）", () => withSandbox((dir, p) => {
  const repo = path.join(dir, "repo");
  mkRepoScript(repo);
  writeAutoState(p, 10, 10);
  const bundleCode = execFileSync(process.execPath, [esbuildBin, path.join(ROOT, "plugin", "maintenance-heartbeat.ts"),
    "--bundle", "--platform=node", "--format=esm", "--external:node:*"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const bPath = path.join(dir, "mh-bundle.mjs");
  fs.writeFileSync(bPath, bundleCode, "utf8");
  const inner = [
    'import { spawn } from "node:child_process";',
    `import { _export as ex } from ${JSON.stringify(pathToFileURL(bPath).href)};`,
    `const r = ex.runMaintenanceAutoHeal(${JSON.stringify(p)}, Date.now(), {`,
    `  isWin32: true, moduleDir: ${JSON.stringify(pluginDirIn(repo))}, env: {},`,
    '  spawnImpl: (_c, _a, opts) => spawn(process.execPath, ["-e", "setTimeout(() => process.exit(1), 4000)"], opts),',
    '});',
    'if (!r.triggered) { console.error("NOT_TRIGGERED"); process.exit(2); }',
    'console.log("PARENT_DONE");',
  ].join("\n");
  const t0 = Date.now();
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", inner], { encoding: "utf8", timeout: 10000 });
  const elapsed = Date.now() - t0;
  return r.status === 0 && /PARENT_DONE/.test(String(r.stdout || "")) && elapsed < 2500;
}));
t("真实子进程（非 mock）：子进程 exit 7 触发 exit 回调并落盘退出码 7（真实事件链闭环）", () => withSandbox((dir, p) => {
  const repo = path.join(dir, "repo");
  mkRepoScript(repo);
  writeAutoState(p, 10, 10);
  const bundleCode = execFileSync(process.execPath, [esbuildBin, path.join(ROOT, "plugin", "maintenance-heartbeat.ts"),
    "--bundle", "--platform=node", "--format=esm", "--external:node:*"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const bPath = path.join(dir, "mh-bundle2.mjs");
  fs.writeFileSync(bPath, bundleCode, "utf8");
  const inner = [
    'import { spawn } from "node:child_process";',
    'import fs from "node:fs";',
    `import { _export as ex } from ${JSON.stringify(pathToFileURL(bPath).href)};`,
    `const p = ${JSON.stringify(p)};`,
    'const r = ex.runMaintenanceAutoHeal(p, Date.now(), {',
    `  isWin32: true, moduleDir: ${JSON.stringify(pluginDirIn(repo))}, env: {},`,
    '  spawnImpl: (_c, _a, opts) => spawn(process.execPath, ["-e", "process.exit(7)"], opts),',
    '});',
    'if (!r.triggered) process.exit(2);',
    'setTimeout(() => {',
    '  const m = JSON.parse(fs.readFileSync(p.autoHealStateFile, "utf8"));',
    '  const ok = typeof m.lastError === "string" && m.lastError.includes("退出码 7") && m.pid === null && typeof m.nextRetryAt === "number";',
    '  process.exit(ok ? 0 : 3);',
    '}, 800);',
  ].join("\n");
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", inner], { encoding: "utf8", timeout: 10000 });
  return r.status === 0;
}));

// ── 17) 第 7 轮查漏：未来时间戳可见性 + 24h–7d 自动补跑失败/不可用不静默 ──
console.log("== 17) 第 7 轮查漏：未来时间戳告警与自动补跑失败可见性 ==");
t("state.json 时间戳在未来且自动补跑被禁用 → 仍显式告警（不再负龄静默），文案含禁用状态", () => {
  const rs = sandbox((p) => { writeAutoState(p, -3, -3); }, { env: { [AUTO_HEAL_DISABLE_ENV]: "1" } });
  return rs.some((r) => /state\.json 时间戳晚于当前时钟/.test(r) && /禁用/.test(r))
    && !rs.some((r) => /天没跑/.test(r));
});
t("state.json 时间戳在未来（win32 自动补跑开启、脚本缺失）→ 显式告警并如实带上自动补跑不可用", () => {
  const rs = sandbox((p) => { writeAutoState(p, -3, 0.1); });
  return rs.some((r) => /state\.json 时间戳晚于当前时钟/.test(r) && /未定位到维护脚本/.test(r));
});
t("POSIX + db-stats 时间戳在未来 2 天 → 显式告警（不再当 fresh 静默）且不报负天数", () => {
  const rs = posixSandbox((p) => { healthyStats(p, -2); });
  return rs.some((r) => /db-stats\.txt 时间戳晚于当前时钟/.test(r))
    && !rs.some((r) => /已 -\d+ 天|日增|空闲页连续/.test(r));
});
t("win32 新鲜 state + 未来 stats → 只报时间戳异常，不据未来 stats 判日增/失败/引导", () => {
  const rs = sandbox((p) => {
    freshState(p);
    writeStats(p, { updatedAt: iso(-1), dbBytes: 13 * 1024 ** 3, prevBytes: 1,
      prevUpdatedAt: iso(3), freeBytes: 0, prevFreeBytes: 0, autoVacuum: 0,
      writers: 3, freePct: 99, lastResult: "failed", failStreak: 5, failedAt: iso(-1) });
  });
  return rs.some((r) => /db-stats\.txt 时间戳晚于当前时钟/.test(r))
    && !rs.some((r) => /日增|空闲页连续|最近一次 db-maintain\.sh 执行失败|仍需引导/.test(r));
});
t("computeReclaimIntent：未来 stats 不下发回收意图（哪怕增长巨大）", () => {
  const future = intentStats({ ...GROW, updatedAt: iso(-1) });
  return computeReclaimIntent(future, NOW) === null && computeReclaimIntent(intentStats(GROW), NOW)?.rounds === 40;
});
t("到期 24h–7d 窗口（state 2 天）+ 上次自动补跑失败 → 告警带 lastError，不等 7 天", () => withSandbox((dir, p) => {
  const repo = path.join(dir, "repo");
  mkRepoScript(repo);
  writeAutoState(p, 2, 2);
  fs.writeFileSync(p.autoHealStateFile, JSON.stringify({
    lastAttemptAt: NOW - 10 * 60 * 1000, pid: null, lastError: "spawn pwsh.exe ENOENT",
    nextRetryAt: NOW + 5 * 60 * 1000,
  }));
  const rs = computeMaintReasons(p, NOW, true, { moduleDir: pluginDirIn(repo), env: {} });
  return rs.some((r) => /到期未补跑/.test(r) && /spawn pwsh\.exe ENOENT/.test(r) && !/天没跑/.test(r));
}));
t("到期 24h–7d 窗口（state 36h）+ 未定位到维护脚本 → 告警自动补跑未能触发，不等 7 天", () => withSandbox((dir, p) => {
  writeAutoState(p, 1.5, 1.5);
  const rs = computeMaintReasons(p, NOW, true, { moduleDir: path.join(dir, "none"), env: {} });
  return rs.some((r) => /到期未补跑/.test(r) && /未定位到维护脚本/.test(r) && !/天没跑/.test(r));
}));
t("到期 24h–7d 窗口 + 脚本可定位 + 无失败记录 → 仍静默（不打扰正在自动补跑的正常链路）", () => withSandbox((dir, p) => {
  const repo = path.join(dir, "repo");
  mkRepoScript(repo);
  writeAutoState(p, 2, 2);
  const rs = computeMaintReasons(p, NOW, true, { moduleDir: pluginDirIn(repo), env: {} });
  return rs.length === 0;
}));
t("到期 24h–7d 窗口 + 自动补跑被 env 禁用 → 不新增补跑失败告警（仅在 7 天 stale 时按旧口径）", () => withSandbox((dir, p) => {
  writeAutoState(p, 2, 2);
  const rs = computeMaintReasons(p, NOW, true, { moduleDir: path.join(dir, "none"), env: { [AUTO_HEAL_DISABLE_ENV]: "1" } });
  return rs.length === 0;
}));

console.log(`\n${pass} passed, ${fail} failed${failed.length ? `；失败：${failed.join(" | ")}` : ""}`);
process.exit(fail ? 1 : 0);
