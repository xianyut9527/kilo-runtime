#!/usr/bin/env node
// memory-bootstrap 离线回归（项目记忆封顶 + .parked/sessions 无损归档；2026-10-11 起全局经验层已移交
// memory-store 插件编译管理，GLOBAL-NOTES 封顶用例随 enforceGlobalNotesCap 移除而删除，
// 其回归由 scripts/test-memory-store.mjs 承接）:
// 不联网、不起 Kilo、不碰真实配置目录(纯函数回归,esbuild bundle 模式同 test-quality-gate.mjs)。
// 用法:node scripts/test-memory-bootstrap.mjs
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
// XDG_DATA_HOME 指向一次性 tmp：bundle 导入不触发工厂调用（无 DATA_DIR 写入），这里防御性
// 隔离与 test-memory-store.mjs 同一红线——测试绝不触碰真实 DATA_DIR
process.env.XDG_DATA_HOME = fs.mkdtempSync(path.join(os.tmpdir(), `mb-xdg-${process.pid}-`));
const bundle = path.join(os.tmpdir(), `mb-test-${process.pid}.mjs`);
execFileSync(process.execPath, [esbuildBin, path.join(ROOT, "plugin", "memory-bootstrap.ts"),
  "--bundle", "--platform=node", "--format=esm", "--external:node:*", `--outfile=${bundle}`], { stdio: "inherit" });
let mod;
try {
  mod = await import(pathToFileURL(bundle).href);
} finally {
  fs.rmSync(bundle, { force: true });
}
const { capOneProjectFile, PROJECT_FILE_CAP_BYTES, PROJECT_TARGET_BYTES, PROJECT_FILES, pruneSessionArchive, PARKED_KEEP_BYTES, SESSION_ARCHIVE_DAYS } = mod._export ?? mod;

let pass = 0, fail = 0;
const failed = [];
const t = (name, cond) => {
  let ok = false;
  try { ok = typeof cond === "function" ? !!cond() : !!cond; }
  catch (e) { failed.push(`${name}（抛错：${String(e?.message ?? e).slice(0, 120)}）`); console.error(`  FAIL(throw): ${name}`); fail++; return; }
  if (ok) { pass++; console.log(`  ok: ${name}`); }
  else { failed.push(name); console.error(`  FAIL: ${name}`); fail++; }
};

// ── 1) 项目记忆封顶（防 system prompt 无限膨胀，正反馈循环根治）──
{
  console.log("== 1) project memory 封顶 ==");
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), `proj-cap-test-${process.pid}-`));
  const tmpFile = path.join(sandbox, "project.md");
  // 模拟 80KB 项目记忆（远超 32KB 阈值）：头 + 50 条事实
  const header = [
    "# Project Memory",
    "",
    "## Facts",
    "",
    "## Decisions",
    "",
    "## Constraints",
    "",
  ].join("\n");
  const facts = [];
  for (let i = 1; i <= 50; i++) facts.push(`- fact_${i}_2026_10 :: 事实 #${i} (凑字数到 1.5KB): ` + "x".repeat(1400));
  fs.writeFileSync(tmpFile, header + facts.join("\n") + "\n", "utf8");
  t("fixture 超过 32KB 阈值", fs.statSync(tmpFile).size > 32 * 1024);
  t("PROJECT_FILE_CAP_BYTES=32KB 常量", PROJECT_FILE_CAP_BYTES === 32 * 1024);
  t("PROJECT_TARGET_BYTES=24KB 常量", PROJECT_TARGET_BYTES === 24 * 1024);
  t("PROJECT_FILES 含 project.md/corrections/environment/index", PROJECT_FILES.length === 4 && PROJECT_FILES.includes("project.md"));
  // 执行裁剪（直接调 capOneProjectFile 不需要 DATA_DIR）
  const before = fs.statSync(tmpFile).size;
  const r = capOneProjectFile(tmpFile, before);
  const after = fs.statSync(tmpFile).size;
  t("裁剪成功", r.trimmed === true);
  t("裁后 ≤ 24KB（保留最新 16 条）", after <= PROJECT_TARGET_BYTES, `after=${after}`);
  t("保留 ## Facts 段头（结构不破坏）", /^##\s*Facts\s*$/m.test(fs.readFileSync(tmpFile, "utf8")));
  t("parked 归档存在", fs.existsSync(tmpFile + ".parked"));
  const parkedSize = fs.statSync(tmpFile + ".parked").size;
  t("parked 含裁掉行（>5KB）", parkedSize > 5 * 1024, `parked=${parkedSize}`);
  t("parked 含 park 标记", /parked \d{4}-\d{2}-\d{2}/.test(fs.readFileSync(tmpFile + ".parked", "utf8")));
  const dir = path.dirname(tmpFile);
  const capbak = fs.readdirSync(dir).find((f) => f.startsWith(path.basename(tmpFile) + ".capbak-"));
  t("capbak 备份存在", !!capbak, dir);
  t("未超 256KB 的 parked 不产生归档", !fs.existsSync(path.join(dir, "archive")));
  // 幂等：再调一次不变（不再超阈）
  const after2 = fs.statSync(tmpFile).size;
  const r2 = capOneProjectFile(tmpFile, after2);
  t("二次裁剪不变化（幂等）", r2.trimmed === false);
  // 清理
  fs.rmSync(sandbox, { recursive: true, force: true });
}
{
  console.log("== 2) 未超阈不动 ==");
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), `proj-cap-keep-${process.pid}-`));
  const tmpFile = path.join(sandbox, "project.md");
  fs.writeFileSync(tmpFile, "# Project Memory\n\n## Facts\n\n- x :: y\n", "utf8");
  const before = fs.statSync(tmpFile).size;
  const r = capOneProjectFile(tmpFile, before);
  t("未超阈 trimmed=false", r.trimmed === false);
  t("内容不变", fs.readFileSync(tmpFile, "utf8") === "# Project Memory\n\n## Facts\n\n- x :: y\n");
  fs.rmSync(sandbox, { recursive: true, force: true });
}
{
  console.log("== 3) 真实项目记忆根（端到端 smoke：所有超阈文件被 cap 一次）===");
  // 在临时 DATA_DIR 下造 2 个项目根，1 个超阈 1 个不超
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), `proj-data-${process.pid}-`));
  const root1 = path.join(tmpData, "memory", "foo-aaaaaaaaaaaa");
  const root2 = path.join(tmpData, "memory", "bar-bbbbbbbbbbbb");
  fs.mkdirSync(root1, { recursive: true });
  fs.mkdirSync(root2, { recursive: true });
  // root1/project.md 40KB（超阈）→ 期望 trimmed；旧 fixture 仅约 2KB，会让本用例假绿。
  fs.writeFileSync(path.join(root1, "project.md"), "# x\n\n## Facts\n\n" + Array.from({ length: 20 }, (_, i) => `- f_${i} :: ${"x".repeat(2000)}`).join("\n") + "\n", "utf8");
  t("root1 fixture 真实超过 32KB", fs.statSync(path.join(root1, "project.md")).size > PROJECT_FILE_CAP_BYTES);
  // root1/corrections.md 5KB（不超阈）→ 期望不动
  fs.writeFileSync(path.join(root1, "corrections.md"), "tiny", "utf8");
  // root2/project.md 5KB（不超阈）→ 期望不动
  fs.writeFileSync(path.join(root2, "project.md"), "tiny", "utf8");
  for (const f of ["project.md", "corrections.md"]) {
    capOneProjectFile(path.join(root1, f), fs.statSync(path.join(root1, f)).size);
  }
  t("root1 project.md 已被 cap（≤24KB）", fs.statSync(path.join(root1, "project.md")).size <= 24 * 1024);
  t("root1 裁出内容已进入 parked", fs.existsSync(path.join(root1, "project.md.parked")) && fs.statSync(path.join(root1, "project.md.parked")).size > 0);
  t("root1 corrections.md 不动（未超阈路径不变）", fs.readFileSync(path.join(root1, "corrections.md"), "utf8") === "tiny");
  t("root2 project.md 不动（< 阈值）", fs.readFileSync(path.join(root2, "project.md"), "utf8") === "tiny");
  // 清理
  fs.rmSync(tmpData, { recursive: true, force: true });
}

// ── 4) .parked 超限无损归档（活跃有上限，历史不删除）──
{
  console.log("== 4) .parked 超限无损归档 ==");
  t("PARKED_KEEP_BYTES=256KB 常量", PARKED_KEEP_BYTES === 256 * 1024);
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), `parked-cap-${process.pid}-`));
  const fx = path.join(sandbox, "project.md");
  const oldLines = [];
  for (let i = 0; i < 1400; i++) oldLines.push(`- item_${i} :: ` + "y".repeat(200));
  const oldParked = oldLines.join("\n") + "\n";          // ≈300KB 历史堆积
  const freshLines = [];
  for (let i = 0; i < 20; i++) freshLines.push(`- fresh_${i} :: ` + "z".repeat(2000));
  fs.writeFileSync(fx, "## Facts\n\n" + freshLines.join("\n") + "\n", "utf8"); // 40KB 主文件
  fs.writeFileSync(fx + ".parked", oldParked, "utf8");
  const beforeParked = fs.statSync(fx + ".parked").size;
  t("预置 parked 超 256KB", beforeParked > 256 * 1024, `before=${beforeParked}`);
  const r = capOneProjectFile(fx, fs.statSync(fx).size);
  t("cap 触发", r.trimmed === true);
  const afterParked = fs.statSync(fx + ".parked").size;
  t("当前 parked ≤ 256KB + 一行余量", afterParked <= 256 * 1024 + 1024, `after=${afterParked}`);
  const archiveDir = path.join(sandbox, "archive", "parked");
  const archiveFiles = fs.existsSync(archiveDir) ? fs.readdirSync(archiveDir) : [];
  t("archive/parked 生成唯一时间戳归档", archiveFiles.length === 1, archiveFiles.join(","));
  // 核心断言：所有原始 parked 内容仍能在「当前 parked + archive」中找到（不删除历史）
  const currentParked = fs.readFileSync(fx + ".parked", "utf8");
  const archivedText = archiveFiles.map((f) => fs.readFileSync(path.join(archiveDir, f), "utf8")).join("\n");
  const recoverable = currentParked + "\n" + archivedText;
  const missing = oldLines.filter((l) => !recoverable.includes(l));
  t("1400 条原始 parked 内容零丢失", missing.length === 0, `missing=${missing.length}${missing[0] ? ` first=${missing[0]}` : ""}`);
  t("本次裁出条目已写入当前 parked", /- fresh_\d+ :: /.test(currentParked));
  t("不再出现丢弃性截断标注", !/旧项丢弃/.test(currentParked));
  t("归档路径记录在 parked 头部", /archive\/parked\//.test(currentParked));
  fs.rmSync(sandbox, { recursive: true, force: true });
}
{
  console.log("== 5) sessions/ 存档无损归档 ==");
  t("SESSION_ARCHIVE_DAYS=90", SESSION_ARCHIVE_DAYS === 90);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `sess-prune-${process.pid}-`));
  const sessDir = path.join(root, "sessions");
  fs.mkdirSync(sessDir, { recursive: true });
  const old = new Date(Date.now() - 100 * 86400_000);   // 100 天前
  const fresh = new Date();
  const mk = (name, when, content) => { const f = path.join(sessDir, name); fs.writeFileSync(f, content, "utf8"); fs.utimesSync(f, when, when); };
  mk("old1.md", old, "OLD-ONE-CONTENT");
  mk("old2.md", old, "OLD-TWO-CONTENT");
  mk("new1.md", fresh, "NEW-CONTENT");
  mk("notes.txt", old, "TXT-CONTENT");                   // 非 .md 不动
  pruneSessionArchive(root);
  t("超 90 天的 .md 已移出 sessions 根", !fs.existsSync(path.join(sessDir, "old1.md")) && !fs.existsSync(path.join(sessDir, "old2.md")));
  const archivedFiles = [];
  const walk = (d) => {
    for (const n of fs.readdirSync(d)) {
      const p = path.join(d, n);
      if (fs.statSync(p).isDirectory()) walk(p);
      else archivedFiles.push(p);
    }
  };
  const archiveRoot = path.join(sessDir, "archive");
  if (fs.existsSync(archiveRoot)) walk(archiveRoot);
  const archivedText = archivedFiles.map((f) => fs.readFileSync(f, "utf8")).join("\n");
  t("旧 session 内容归档后仍存在", archivedText.includes("OLD-ONE-CONTENT") && archivedText.includes("OLD-TWO-CONTENT"));
  t("按年份子目录归档", archivedFiles.some((f) => path.basename(path.dirname(f)) === String(old.getFullYear())));
  t("窗口内 .md 保留原位", fs.existsSync(path.join(sessDir, "new1.md")) && fs.readFileSync(path.join(sessDir, "new1.md"), "utf8") === "NEW-CONTENT");
  t("非 .md 不动", fs.existsSync(path.join(sessDir, "notes.txt")) && fs.readFileSync(path.join(sessDir, "notes.txt"), "utf8") === "TXT-CONTENT");
  // 重名不覆盖：预置同名归档后，再归档一个 mtime 相同的旧文件
  const ydir = path.join(archiveRoot, String(old.getFullYear()));
  fs.writeFileSync(path.join(ydir, "dup.md"), "PRE-EXISTING", "utf8");
  mk("dup.md", old, "DUP-SOURCE");
  pruneSessionArchive(root);
  t("归档重名绝不覆盖", fs.readFileSync(path.join(ydir, "dup.md"), "utf8") === "PRE-EXISTING");
  const afterDup = [];
  const walk2 = (d) => {
    for (const n of fs.readdirSync(d)) {
      const p = path.join(d, n);
      if (fs.statSync(p).isDirectory()) walk2(p);
      else afterDup.push(fs.readFileSync(p, "utf8"));
    }
  };
  walk2(archiveRoot);
  t("重名源内容仍可在归档中找回", afterDup.some((s) => s.includes("DUP-SOURCE")));
  // 并发窗口：uniquePathIn 选定目标后，另一进程抢先创建同名文件；COPYFILE_EXCL
  // 必须失败并保留源，不能用 rename 覆盖抢先写入的内容。
  const raceSrc = path.join(sessDir, "race.md");
  const raceDest = path.join(ydir, "race.md");
  mk("race.md", old, "RACE-SOURCE");
  const originalCopy = fs.copyFileSync;
  try {
    fs.copyFileSync = (src, dst, flags) => {
      if (src === raceSrc && dst === raceDest && !fs.existsSync(raceDest)) fs.writeFileSync(raceDest, "COMPETITOR-WINS", "utf8");
      return originalCopy(src, dst, flags);
    };
    pruneSessionArchive(root);
  } finally { fs.copyFileSync = originalCopy; }
  t("并发同名归档不覆盖对方", fs.readFileSync(raceDest, "utf8") === "COMPETITOR-WINS");
  t("并发冲突时源文件保留待下轮", fs.existsSync(raceSrc) && fs.readFileSync(raceSrc, "utf8") === "RACE-SOURCE");

  // copy 成功但删源失败：下轮必须识别同内容已归档，不能再生成 .1/.2 无界副本。
  const rootDedup = fs.mkdtempSync(path.join(os.tmpdir(), `sess-dedup-${process.pid}-`));
  const dedupSource = path.join(rootDedup, "sessions", "locked.md");
  fs.mkdirSync(path.dirname(dedupSource), { recursive: true });
  fs.writeFileSync(dedupSource, "LOCKED-SOURCE");
  fs.utimesSync(dedupSource, old, old);
  const originalRm = fs.rmSync;
  try {
    fs.rmSync = (p, opts) => {
      if (p === dedupSource) { const e = new Error("simulated source delete failure"); e.code = "EBUSY"; throw e; }
      return originalRm(p, opts);
    };
    pruneSessionArchive(rootDedup);
  } finally { fs.rmSync = originalRm; }
  const dedupArchive = path.join(rootDedup, "sessions", "archive", String(old.getFullYear()), "locked.md");
  t("删源失败时归档与源都保留", fs.existsSync(dedupArchive) && fs.existsSync(dedupSource));
  pruneSessionArchive(rootDedup);
  t("下轮同内容去重并清理重复源", !fs.existsSync(dedupSource) && fs.existsSync(dedupArchive));
  t("下轮不生成 name.1 重复副本", !fs.existsSync(path.join(rootDedup, "sessions", "archive", String(old.getFullYear()), "locked.1.md")));
  fs.rmSync(rootDedup, { recursive: true, force: true });
  pruneSessionArchive(path.join(root, "nonexistent"));   // 无 sessions 目录不炸
  t("无 sessions 目录不抛错", true);
  fs.rmSync(root, { recursive: true, force: true });
}

// ── 6) 段标题永不删（本条正是自查发现的自身缺陷的回归）──
{
  console.log("== 6) 段标题永久保留（初版把整段裁走的缺陷回归）==");
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), `sect-keep-${process.pid}-`));
  const fx = path.join(sandbox, "project.md");
  const entry = (tag) => `- ${tag} :: ` + "z".repeat(2500) + "\n";   // 每条约 2.5KB
  // 四个段（含 quality-gate 写入锚点 ## Open Questions），每段若干条目，总量超阈
  const raw =
    "# Project Memory\n\n## Facts\n" + entry("f1") + entry("f2") + entry("f3") + entry("f4") + entry("f5") +
    "\n## Decisions\n" + entry("d1") + entry("d2") + entry("d3") +
    "\n## Constraints\n" + entry("c1") + entry("c2") + entry("c3") +
    "\n## Open Questions\n" + entry("q1") + entry("q2") + entry("q3");
  fs.writeFileSync(fx, raw, "utf8");
  t("fixture 超 32KB", fs.statSync(fx).size > 32 * 1024, `size=${fs.statSync(fx).size}`);
  const r = capOneProjectFile(fx, fs.statSync(fx).size);
  const after = fs.readFileSync(fx, "utf8");
  t("cap 触发", r.trimmed === true);
  t("裁后 ≤ 24KB", fs.statSync(fx).size <= 24 * 1024);
  t("## Facts 保留", /^##\s+Facts\s*$/m.test(after));
  t("## Decisions 保留", /^##\s+Decisions\s*$/m.test(after));
  t("## Constraints 保留", /^##\s+Constraints\s*$/m.test(after));
  t("## Open Questions 保留（quality-gate 写入锚点）", /^##\s+Open Questions\s*$/m.test(after));
  t("# Project Memory 保留", /^#\s+Project Memory\s*$/m.test(after));
  fs.rmSync(sandbox, { recursive: true, force: true });
}

// ── 7) 写入失败不得裁掉活跃原文件（parkedSettled 保护）──
{
  console.log("== 7) parked 写失败保留活跃原文件 ==");
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), `parked-fail-${process.pid}-`));
  const fx = path.join(sandbox, "project.md");
  const original = "## Facts\n\n" + Array.from({ length: 20 }, (_, i) => `- fresh_${i} :: ${"z".repeat(2000)}`).join("\n") + "\n";
  fs.writeFileSync(fx, original, "utf8");
  fs.writeFileSync(fx + ".parked", "- old :: 既有归档\n", "utf8");
  const originalWrite = fs.writeFileSync;
  let r;
  try {
    fs.writeFileSync = (file, ...args) => {
      if (String(file).startsWith(fx + ".parked")) {
        const e = new Error("simulated parked write failure");
        e.code = "EACCES";
        throw e;
      }
      return originalWrite(file, ...args);
    };
    r = capOneProjectFile(fx, fs.statSync(fx).size);
  } finally { fs.writeFileSync = originalWrite; }
  t("parked 写失败时 trimmed=false", r.trimmed === false);
  t("活跃原文件逐字不变", fs.readFileSync(fx, "utf8") === original);
  fs.rmSync(sandbox, { recursive: true, force: true });
}

// ── 8) 并发写者在封顶窗口追加记录：CAS 必须放弃，不覆盖新行 ──
{
  console.log("== 8) 并发写者时放弃封顶 ==");
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), `cap-cas-${process.pid}-`));
  const fx = path.join(sandbox, "project.md");
  const original = "## Facts\n\n" + Array.from({ length: 20 }, (_, i) => `- cas_${i} :: ${"z".repeat(2000)}`).join("\n") + "\n";
  fs.writeFileSync(fx, original, "utf8");
  const originalRead = fs.readFileSync;
  let reads = 0;
  let r;
  try {
    fs.readFileSync = (p, ...args) => {
      const text = originalRead(p, ...args);
      if (String(p) === fx && ++reads >= 2) return String(text) + "- concurrent :: 新记录\n";
      return text;
    };
    r = capOneProjectFile(fx, fs.statSync(fx).size);
  } finally { fs.readFileSync = originalRead; }
  t("检测到并发写入时 trimmed=false", r.trimmed === false);
  t("并发新行未被旧快照覆盖（磁盘原文件逐字不变）", originalRead(fx, "utf8") === original);
  fs.rmSync(sandbox, { recursive: true, force: true });

  // 第二次 CAS（parked 写完后、活跃写回前）才发生变化：必须中止且回滚 parked，避免重复追加。
  const late = fs.mkdtempSync(path.join(os.tmpdir(), `cap-cas-late-${process.pid}-`));
  const lf = path.join(late, "project.md");
  fs.writeFileSync(lf, original, "utf8");
  const oldParked = "- old :: 既有归档\n";
  fs.writeFileSync(lf + ".parked", oldParked, "utf8");
  reads = 0;
  let lateResult;
  try {
    fs.readFileSync = (p, ...args) => {
      const text = originalRead(p, ...args);
      if (String(p) === lf && ++reads >= 3) return String(text) + "- concurrent :: 写回前新行\n";
      return text;
    };
    lateResult = capOneProjectFile(lf, fs.statSync(lf).size);
  } finally { fs.readFileSync = originalRead; }
  t("写回前并发变化仍 trimmed=false", lateResult.trimmed === false);
  t("写回前并发变化后 parked 回滚无重复", originalRead(lf + ".parked", "utf8") === oldParked);
  t("写回前并发变化后活跃原文件不变", originalRead(lf, "utf8") === original);
  fs.rmSync(late, { recursive: true, force: true });
}

// 清理防御性 XDG tmp
fs.rmSync(process.env.XDG_DATA_HOME, { recursive: true, force: true });

console.log(`\n${fail === 0 ? "✅" : "❌"} memory-bootstrap 回归：${pass} 通过 / ${fail} 失败`);
if (fail > 0) console.log(`失败用例：\n  - ${failed.join("\n  - ")}`);
process.exit(fail === 0 ? 0 : 1);
