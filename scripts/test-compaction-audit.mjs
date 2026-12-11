#!/usr/bin/env node
// audit-compaction / kilo-metrics 离线回归（临时 SQLite 夹具，不碰真实 Kilo DB）：
//   1) audit-compaction 必须把「运行时 variant」与「provider clamp 遥测」分开，
//      --strict 只验证后者（事件存在/字段合法/目标档位），不再拿 variant low 占比做门禁；
//   2) 两个脚本都不得在大 console.log 后 process.exit —— 通过「大 JSON 输出完整可解析」
//      与「表格最后一行仍在」验证 stdout 排空（2026-12-10 修复）。
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const NODE = process.execPath;

let pass = 0;
let fail = 0;
const t = (name, ok, detail = "") => {
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " :: " + detail : ""}`);
};

let DatabaseSync;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch (e) {
  console.error(`test-compaction-audit: 无法加载 node:sqlite（需 Node 22.5+）：${e?.message ?? e}`);
  process.exit(70);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-compaction-audit-"));
const now = Date.now();

function run(script, args) {
  const r = spawnSync(NODE, [path.join(HERE, script), ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 120_000,
  });
  return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}

// ── 夹具 1：audit-compaction（message 表，agent=compaction 三行）─────────
const auditDb = path.join(tmp, "audit-kilo.db");
{
  const db = new DatabaseSync(auditDb);
  db.exec("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)");
  const ins = db.prepare("INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)");
  ins.run("m1", "s1", now - 1000, JSON.stringify({ agent: "compaction", variant: "high" }));
  ins.run("m2", "s1", now - 2000, JSON.stringify({ agent: "compaction", variant: "max" }));
  ins.run("m3", "s1", now - 3000, JSON.stringify({ agent: "compaction", variant: "low" }));
  ins.run("m4", "s1", now - 4000, JSON.stringify({ agent: "code", variant: "high" }));
  db.close();
}

const goodEvents = path.join(tmp, "good-events.jsonl");
fs.writeFileSync(goodEvents, [
  JSON.stringify({ ts: new Date(now - 1000).toISOString(), action: "compaction_effort_clamped", from: "high", to: "low", model: "deepseek-v4.1-flash-1017", signal: "system_prompt", maxTokens: 32000, stream: true, tools: 0, textChars: 1358, messages: 2 }),
  JSON.stringify({ ts: new Date(now - 2000).toISOString(), action: "compaction_effort_clamped", from: null, to: "low", model: "deepseek-v4.1-flash-1017", signal: "user_prompt", maxTokens: 1024, stream: true, tools: 0, textChars: 900, messages: 2 }),
  JSON.stringify({ ts: new Date(now - 3000).toISOString(), action: "compaction_effort_near_miss", reason: "already_at_effort", model: "deepseek-v4.1-flash-1017", maxTokens: 32000, stream: true, tools: 0, textChars: 1358, messages: 2 }),
  JSON.stringify({ ts: new Date(now - 4000).toISOString(), action: "gate_release", from: "deepseek-v4.1-flash-1017", reason: "text_released" }),
  // 窗口外事件（40 天前）不应计数
  JSON.stringify({ ts: new Date(now - 40 * 86400000).toISOString(), action: "compaction_effort_clamped", from: "high", to: "low", model: "old-model" }),
].join("\n") + "\n");

const badTargetEvents = path.join(tmp, "bad-target-events.jsonl");
fs.writeFileSync(badTargetEvents, JSON.stringify({
  ts: new Date(now - 1000).toISOString(), action: "compaction_effort_clamped",
  from: "high", to: "high", model: "deepseek-v4.1-flash-1017", signal: "system_prompt",
}) + "\n");

const malformedEvents = path.join(tmp, "malformed-events.jsonl");
fs.writeFileSync(malformedEvents, [
  '{"action":"compaction_effort_clamped", broken',
  "null",
  JSON.stringify({ ts: new Date(now - 1000).toISOString(), action: "compaction_effort_clamped", from: "high", to: "low", model: "deepseek-v4.1-flash-1017" }),
].join("\n") + "\n");

const badTsEvents = path.join(tmp, "bad-ts-events.jsonl");
fs.writeFileSync(badTsEvents, [
  JSON.stringify({ action: "compaction_effort_clamped", from: "high", to: "low", model: "deepseek-v4.1-flash-1017" }),
  JSON.stringify({ ts: new Date(now - 1000).toISOString(), action: "compaction_effort_clamped", from: "high", to: "low", model: "deepseek-v4.1-flash-1017" }),
].join("\n") + "\n");

const emptyEvents = path.join(tmp, "empty-events.jsonl");
fs.writeFileSync(emptyEvents, "");

const baseArgs = ["--db", auditDb, "--events", goodEvents, "--days", "30"];
const normal = run("audit-compaction.mjs", baseArgs);
t("audit normal exit 0", normal.status === 0, `exit ${normal.status}`);
t("audit reports runtime variant section", normal.stdout.includes("[运行时 variant 分布]"));
t("audit reports provider clamp section", normal.stdout.includes("[provider clamp 遥测]"));
t("audit counts clamp events (window only)", /clamp events\s*:\s*2/.test(normal.stdout), normal.stdout.match(/clamp events.*/)?.[0] ?? "");
t("audit counts near-miss events", /near-miss\s*:\s*1/.test(normal.stdout));
t("audit prints runtime low share", /low 占比:\s*33\.3%/.test(normal.stdout), normal.stdout.match(/low 占比.*/)?.[0] ?? "");
t("audit separates runtime vs provider metrics", normal.stdout.includes("不会回写它"));
t("audit prints final SQL section (no truncation)", normal.stdout.includes("[可复现 SQL]"), `stdout bytes=${normal.stdout.length}`);

const strictOk = run("audit-compaction.mjs", [...baseArgs, "--strict"]);
t("strict passes with valid clamp events", strictOk.status === 0 && strictOk.stdout.includes("--strict 通过"), `exit ${strictOk.status}`);

const strictExpectOk = run("audit-compaction.mjs", [...baseArgs, "--strict", "--expect-effort", "low"]);
t("strict --expect-effort low passes", strictExpectOk.status === 0, `exit ${strictExpectOk.status}`);

const strictExpectBad = run("audit-compaction.mjs", [...baseArgs, "--strict", "--expect-effort", "high"]);
t("strict --expect-effort mismatch fails", strictExpectBad.status === 1 && /目标档位不是 high/.test(strictExpectBad.stderr), `exit ${strictExpectBad.status}`);

const strictBadTarget = run("audit-compaction.mjs", ["--db", auditDb, "--events", badTargetEvents, "--days", "30", "--strict", "--expect-effort", "low"]);
t("strict rejects wrong clamp target", strictBadTarget.status === 1, `exit ${strictBadTarget.status}`);

const strictEmpty = run("audit-compaction.mjs", ["--db", auditDb, "--events", emptyEvents, "--days", "30", "--strict"]);
t("strict fails without clamp evidence", strictEmpty.status === 1 && /没有 compaction_effort_clamped/.test(strictEmpty.stderr), `exit ${strictEmpty.status}`);

const strictMalformed = run("audit-compaction.mjs", ["--db", auditDb, "--events", malformedEvents, "--days", "30", "--strict"]);
t("strict ignores unwindowable historic malformed/null lines when valid evidence exists",
  strictMalformed.status === 0 && /malformed\s+1/.test(strictMalformed.stdout) && /strict 通过/.test(strictMalformed.stdout), `exit ${strictMalformed.status}`);

const strictBadTs = run("audit-compaction.mjs", ["--db", auditDb, "--events", badTsEvents, "--days", "30", "--strict"]);
t("strict ignores unwindowable bad-ts line but reports it when valid evidence exists",
  strictBadTs.status === 0 && /invalid clamp:\s*1/.test(strictBadTs.stdout) && /strict 通过/.test(strictBadTs.stdout), `exit ${strictBadTs.status}`);

const auditHelp = run("audit-compaction.mjs", ["--help"]);
t("audit --help exit 0 and prints usage", auditHelp.status === 0 && auditHelp.stdout.includes("--expect-effort"));

// ── 夹具 2：kilo-metrics（session/message/part，1500 个模型）─────────────
const metricsDb = path.join(tmp, "metrics-kilo.db");
{
  const db = new DatabaseSync(metricsDb);
  db.exec("CREATE TABLE session (id TEXT PRIMARY KEY, time_updated INTEGER)");
  db.exec("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)");
  db.exec("CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT)");
  const insSession = db.prepare("INSERT INTO session (id, time_updated) VALUES (?,?)");
  const insMessage = db.prepare("INSERT INTO message (id, session_id, time_created, data) VALUES (?,?,?,?)");
  const insPart = db.prepare("INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?,?,?,?,?)");
  db.exec("BEGIN");
  insSession.run("s1", now);
  for (let i = 0; i < 1500; i++) {
    const mid = `m${i}`;
    insMessage.run(mid, "s1", now - 1000, JSON.stringify({ modelID: `model-${String(i).padStart(4, "0")}`, agent: "code" }));
    insPart.run(`p${i}`, mid, "s1", now - 1000, JSON.stringify({
      type: "step-finish",
      tokens: { input: 100, cache: { read: 50, write: 0 }, output: 10, reasoning: 5 },
      time: { elapsed: 1000 },
      reason: "stop",
    }));
  }
  db.exec("COMMIT");
  db.close();
}

const metricsJson = run("kilo-metrics.mjs", ["--db", metricsDb, "--days", "30", "--json", "--top", "2000"]);
let parsedJson = null;
try { parsedJson = JSON.parse(metricsJson.stdout); } catch { /* 截断会在这里暴露 */ }
t("metrics --json exit 0", metricsJson.status === 0, `exit ${metricsJson.status}`);
t("metrics --json output fully parseable (no truncation)", parsedJson !== null, `stdout bytes=${metricsJson.stdout.length}`);
t("metrics --json rows=1500", parsedJson?.rows === 1500, String(parsedJson?.rows));
t("metrics --json keeps all 1500 models", parsedJson?.models?.length === 1500, String(parsedJson?.models?.length));
t("metrics --json last model present", parsedJson?.models?.some((m) => m.model === "model-1499"));

const metricsTable = run("kilo-metrics.mjs", ["--db", metricsDb, "--days", "30", "--top", "1500"]);
const lastLine = metricsTable.stdout.trim().split(/\r?\n/).pop() ?? "";
t("metrics table exit 0", metricsTable.status === 0, `exit ${metricsTable.status}`);
t("metrics table final note not truncated", lastLine.includes("cache.write=0"), lastLine.slice(0, 80));
t("metrics table includes last model", metricsTable.stdout.includes("model-1499"));

const metricsHelp = run("kilo-metrics.mjs", ["--help"]);
t("metrics --help exit 0 and prints usage", metricsHelp.status === 0 && metricsHelp.stdout.includes("--json"));

// 清理临时夹具（失败时保留也无害；这里主动删，避免临时目录堆积）
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 忽略 */ }

console.log(`\n[test-compaction-audit] ${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
