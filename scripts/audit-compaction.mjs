#!/usr/bin/env node
// 压缩档位审计（只读）：把两类指标分开看——
//   1) Kilo 运行时 variant：message.data.variant（agent="compaction" 的消息），
//      验证 agent.compaction.variant=low 是否真的被执行；
//   2) provider 侧 clamp：failover-events.jsonl 的 compaction_effort_clamped /
//      compaction_effort_near_miss 事件，验证 fetch 出口改写是否命中。
// 两者不可互相替代：variant 在请求发出前就写入 message，provider 改写
// reasoning_effort 不会回写它；旧版脚本用 variant low 占比衡量 clamp，指标永远不会动。
// 背景（2026-11-17 P1-1）：7.8.18 起运行时 variant 钉选失效——近 30 天快照
// max 1037 / high 991 / low 42；provider 保守 clamp 已上线，本脚本是落地监控
// （只读、不联网、不写库）。
// 口径警告：message 表随留存窗滚动、新增事件持续写入，计数是**滚动快照口径**，
// 不是永久精确值；对比趋势看量级与 low 占比，不要把某一天的计数当常量。
// 用法：node scripts/audit-compaction.mjs [--days N] [--db PATH] [--events PATH]
//        [--strict] [--expect-effort E]
//   --strict           要求窗口内存在合法 compaction_effort_clamped 事件（默认只报告、退出 0）
//   --expect-effort E  --strict 时额外要求所有 clamp 事件的 to 都等于 E（如 low）
// 退出码：0 正常 / 1 参数、DB、查询错误或 --strict 未达标。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TAG = "audit-compaction";

class CliError extends Error {}

function usage() {
  return [
    "用法: node scripts/audit-compaction.mjs [选项]",
    "  --days N           统计最近 N 天（默认 30）",
    "  --db PATH          会话库路径（默认 <XDG_DATA_HOME|~/.local/share>/kilo/kilo.db）",
    "  --events PATH      failover 事件日志（默认 <XDG_DATA_HOME|~/.local/share>/kilo/failover-events.jsonl，自动并读 .1）",
    "  --strict           要求窗口内存在合法 compaction_effort_clamped 事件，否则退出 1",
    "  --expect-effort E  --strict 时要求所有 clamp 的 to 都等于 E（如 low）",
    "  --help             显示本帮助",
  ].join("\n");
}

function fail(msg) {
  console.error(`${TAG}: ${msg}`);
  throw new CliError(msg);
}

function defaultDataDir() {
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "kilo");
}

// 解析单文件；只统计窗口内事件。malformedClamp 专门统计「看起来是 clamp 事件但
// JSON 解析失败」的行——比笼统 malformed 更能证明 telemetry 自身坏了。
function readEventFile(file, sinceMs, nowMs) {
  const stats = {
    file,
    readable: true,
    totalLines: 0,
    malformed: 0,
    malformedClamp: 0,
    invalidTimeClamp: 0,
    clamp: [],
    nearMiss: [],
  };
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    stats.readable = false;
    stats.error = e?.message ?? String(e);
    return stats;
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    stats.totalLines++;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      stats.malformed++;
      if (line.includes('"compaction_effort_clamped"')) stats.malformedClamp++;
      continue;
    }
    const ts = Date.parse(event?.ts);
    if (!Number.isFinite(ts)) {
      // clamp 事件缺/坏 ts 本身就是 telemetry 缺陷，单独计数供 --strict 拦截
      if (event?.action === "compaction_effort_clamped") stats.invalidTimeClamp++;
      continue;
    }
    // 未来 1 天容差只防时钟漂移；窗口外（含 .1 归档）不计数
    if (ts < sinceMs || ts > nowMs + 86400000) continue;
    if (event?.action === "compaction_effort_clamped") stats.clamp.push(event);
    else if (event?.action === "compaction_effort_near_miss") stats.nearMiss.push(event);
  }
  return stats;
}

function countBy(items, keyOf) {
  const map = new Map();
  for (const item of items) {
    const key = keyOf(item);
    map.set(key, (map.get(key) ?? 0) + 1);
  }
  return [...map.entries()].sort((a, b) => b[1] - a[1]);
}

async function main() {
  let days = 30;
  let dbPath = null;
  let eventsPath = null;
  let strict = false;
  let expectEffort = null;
  const argv = process.argv.slice(2);
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i++];
    if (arg === "--days" || arg === "--db" || arg === "--events" || arg === "--expect-effort") {
      const val = argv[i++];
      if (val === undefined || val.startsWith("--")) fail(`${arg} 缺少参数值（--help 看用法）`);
      if (arg === "--days") {
        days = Number(val);
        if (!Number.isFinite(days) || days <= 0) fail(`--days 需为正数：${val}`);
      } else if (arg === "--db") {
        dbPath = val;
      } else if (arg === "--events") {
        eventsPath = val;
      } else {
        expectEffort = val.trim();
        if (!expectEffort) fail("--expect-effort 需为非空字符串");
      }
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(usage());
      return;
    } else {
      console.error(usage());
      fail(`未知参数：${arg}`);
    }
  }
  if (!dbPath) dbPath = path.join(defaultDataDir(), "kilo.db");
  if (!eventsPath) eventsPath = path.join(defaultDataDir(), "failover-events.jsonl");
  dbPath = dbPath.replace(/^~(?=$|[\\/])/, os.homedir());
  eventsPath = eventsPath.replace(/^~(?=$|[\\/])/, os.homedir());

  const nowMs = Date.now();
  const sinceMs = nowMs - days * 86400000;
  const sinceIso = new Date(sinceMs).toISOString();

  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch (e) {
    fail(`无法加载 node:sqlite（Node 22+ 实验特性，旧版需 --experimental-sqlite）：${e?.message ?? e}`);
  }
  if (!fs.existsSync(dbPath)) fail(`数据库不存在：${dbPath}`);

  // message.time_created 是 INTEGER 毫秒（schema 实证），必须绑毫秒数；绑 ISO 字符串
  // 会因 SQLite 亲和性规则恒为 0 行（与 kilo-metrics 同口径）。
  const SQL = `
SELECT coalesce(json_extract(data,'$.variant'),'(null)') AS variant,
       count(*) AS n
FROM message
WHERE time_created >= ?
  AND json_extract(data,'$.agent')='compaction'
GROUP BY variant
ORDER BY n DESC`;

  let rows;
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      rows = db.prepare(SQL).all(sinceMs);
    } finally {
      try { db.close(); } catch { /* 关闭失败不影响输出 */ }
    }
  } catch (e) {
    fail(`查询失败：${e?.message ?? e}`);
  }

  const total = rows.reduce((sum, r) => sum + Number(r.n), 0);
  const lowCount = Number(rows.find((r) => r.variant === "low")?.n ?? 0);
  const lowShare = total > 0 ? lowCount / total : null;

  // failover 日志按 5MB 轮转；窗口可能横跨 .1 与当前文件，两者都读。
  const eventFiles = [eventsPath, `${eventsPath}.1`].filter((file) => fs.existsSync(file));
  const eventStats = eventFiles.map((file) => readEventFile(file, sinceMs, nowMs));
  const clampEvents = eventStats.flatMap((s) => s.clamp);
  const nearMissEvents = eventStats.flatMap((s) => s.nearMiss);
  const malformed = eventStats.reduce((sum, s) => sum + s.malformed, 0);
  const malformedClamp = eventStats.reduce((sum, s) => sum + s.malformedClamp, 0);
  const invalidTimeClamp = eventStats.reduce((sum, s) => sum + s.invalidTimeClamp, 0);
  const invalidClamp = clampEvents.filter(
    (e) => typeof e.to !== "string" || !e.to.trim() || typeof e.model !== "string" || !e.model.trim(),
  );
  const invalidClampTotal = invalidClamp.length + invalidTimeClamp;
  const effortMismatch = expectEffort
    ? clampEvents.filter((e) => e.to !== expectEffort)
    : [];

  const fmtInt = (n) => (n == null ? "-" : Math.round(n).toLocaleString("en-US"));
  const fmtPct = (n) => (n == null ? "-" : `${(n * 100).toFixed(1)}%`);

  const out = [];
  out.push("Kilo 压缩档位审计（只读）");
  out.push(`  db     : ${dbPath}`);
  out.push(`  events : ${eventFiles.length ? eventFiles.join(" + ") : `${eventsPath} (missing)`}`);
  out.push(`  window : 最近 ${days} 天（${sinceIso} ~ ${new Date(nowMs).toISOString()}）`);
  out.push(`  口径   : 滚动快照口径（message 留存窗滚动 + 新增事件，计数会随时间变化）`);
  out.push("");
  out.push('[运行时 variant 分布]（message.data.variant，agent="compaction"）');
  out.push(`  rows   : ${fmtInt(total)} 条 agent="compaction" 消息`);
  const width = Math.max(7, ...rows.map((r) => String(r.variant).length));
  out.push(`${"variant".padEnd(width)}  count   share`);
  for (const r of rows) {
    const share = total > 0 ? Number(r.n) / total : null;
    out.push(`${String(r.variant).padEnd(width)}  ${fmtInt(Number(r.n)).padStart(6)}  ${fmtPct(share)}`);
  }
  out.push("");
  out.push(`low 占比: ${fmtPct(lowShare)}（${fmtInt(lowCount)}/${fmtInt(total)}）`);
  out.push("注意：这是 Kilo 在请求发出前写入 message 的 variant；provider 的 fetch 级");
  out.push("reasoning_effort 改写不会回写它。low 占比低 ≠ clamp 失效，反之亦然。");
  out.push("");
  out.push("[provider clamp 遥测]（failover-events.jsonl，action=compaction_effort_clamped）");
  if (eventFiles.length === 0) {
    out.push(`  事件文件不存在：${eventsPath}`);
  }
  for (const s of eventStats) {
    out.push(`  ${s.file} : ${s.readable ? `${s.totalLines} 行，malformed ${s.malformed}` : `不可读（${s.error}）`}`);
  }
  out.push(`  clamp events : ${fmtInt(clampEvents.length)}`);
  out.push(`  near-miss    : ${fmtInt(nearMissEvents.length)}`);
  out.push(`  malformed    : ${fmtInt(malformed)}（其中 clamp 行 ${fmtInt(malformedClamp)}）`);
  out.push(`  invalid clamp: ${fmtInt(invalidClampTotal)}（缺 to/model 字符串或缺/坏 ts）`);
  if (expectEffort) out.push(`  target 不符  : ${fmtInt(effortMismatch.length)}（期望 ${expectEffort}）`);
  if (clampEvents.length > 0) {
    out.push("");
    out.push("  按目标档位:");
    for (const [to, n] of countBy(clampEvents, (e) => String(e.to))) out.push(`    ${to}: ${fmtInt(n)}`);
    out.push("  按模型:");
    for (const [model, n] of countBy(clampEvents, (e) => String(e.model))) out.push(`    ${model}: ${fmtInt(n)}`);
    out.push("  按识别信号:");
    for (const [signal, n] of countBy(clampEvents, (e) => String(e.signal ?? "(legacy/unknown)"))) {
      out.push(`    ${signal}: ${fmtInt(n)}`);
    }
  }
  if (nearMissEvents.length > 0) {
    out.push("");
    out.push("  near-miss 原因（节流后）:");
    for (const [reason, n] of countBy(nearMissEvents, (e) => String(e.reason ?? "(unknown)"))) {
      out.push(`    ${reason}: ${fmtInt(n)}`);
    }
  }
  out.push("");
  out.push("判定：");
  out.push("- variant low 占比 <90% = 运行时 variant 钉选仍未生效（provider clamp 不能改变该指标）。");
  out.push("- 窗口内有压缩消息但 clamp events=0 = provider 识别未命中或 compactionEffort 未启用；");
  out.push("  请查 near-miss 原因（如 large_no_summary_keyword 持续出现 = 压缩提示词已改版）。");
  out.push("- --strict 只验证 provider clamp 可观测性（事件存在、字段合法、目标档位），");
  out.push("  不再用 variant low 占比做门禁。");
  out.push("");
  out.push("[可复现 SQL]");
  out.push(SQL.trim());
  out.push(`-- bind sinceMs = ${sinceMs}（${sinceIso}）`);

  console.log(out.join("\n"));

  if (strict) {
    const problems = [];
    if (eventFiles.length === 0) problems.push(`事件文件不存在：${eventsPath}`);
    if (clampEvents.length === 0) {
      problems.push("窗口内没有 compaction_effort_clamped 事件，无法证明 provider clamp 生效");
    }
    // 无 ts 的坏行无法归入 --days 窗口：上方报告保留计数，但不作为 strict 失败依据。
    // strict 只验证窗口内可归属的合法 clamp 事件与目标档位。
    if (expectEffort && effortMismatch.length > 0) {
      problems.push(`有 ${effortMismatch.length} 条 clamp 事件目标档位不是 ${expectEffort}`);
    }
    if (problems.length > 0) {
      console.error(`\n${TAG}: --strict 未通过：`);
      for (const p of problems) console.error(`  - ${p}`);
      process.exitCode = 1;
      return;
    }
    console.log(
      `\n--strict 通过：窗口内 ${clampEvents.length} 条合法 clamp 事件`
        + `${expectEffort ? `，目标档位均为 ${expectEffort}` : ""}。`,
    );
  }
}

main().catch((e) => {
  if (!(e instanceof CliError)) console.error(`${TAG}: ${e?.stack ?? e}`);
  process.exitCode = 1;
});
