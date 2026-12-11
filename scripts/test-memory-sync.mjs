#!/usr/bin/env node
// scripts/memory-sync.mjs 回归测试（零依赖、零联网，纯临时目录沙箱）
// 覆盖：kind→文件/段落映射（project/corrections/environment 三文件 8 kind）、子目录→git 根解析、
// worktree 归并主仓、同 key 原位更新、幂等零改动、追加路径、根缺失报错、kind 校验、
// 多行 text 单行化、孤儿根检测。
// 运行：node scripts/test-memory-sync.mjs
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { rmSync, mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, "memory-sync.mjs");

const results = [];
const assert = (name, cond, extra = "") => {
  results.push(`${cond ? "PASS" : "FAIL"} ${name}${!cond && extra ? ` — ${extra}` : ""}`);
  if (!cond) process.exitCode = 1;
};

// 沙箱：伪造 XDG_DATA_HOME，隔离本机真实记忆目录。
// 双保险：测试前快照真实记忆目录（若存在），结束后断言零变化——证明脚本只认 XDG_DATA_HOME，
// 未混用 os.homedir() 路径（反向审查要求的隔离充分性实证）。
const tmp = mkdtempSync(path.join(os.tmpdir(), "kilo-memsync-test-"));
const dataHome = path.join(tmp, "data");
mkdirSync(path.join(dataHome, "kilo", "memory"), { recursive: true });
const realMemDir = path.join(os.homedir(), ".local", "share", "kilo", "memory");
// 全树哈希而不是只数 project.md 行数：同数量替换、corrections/environment/sessions
// 或归档文件被测试误写都必须暴露；symlink 不跟随，避免读取记忆根之外的内容。
const fingerprintTree = (dir) => {
  const h = createHash("sha256");
  try {
    const walk = (d, rel = "") => {
      for (const n of fs.readdirSync(d).sort()) {
        const p = path.join(d, n);
        const r = `${rel}/${n}`;
        const st = fs.lstatSync(p);
        h.update(r);
        if (st.isDirectory()) walk(p, r);
        else if (st.isFile()) h.update(fs.readFileSync(p));
        else h.update(`<special:${st.mode}>`);
      }
    };
    walk(dir);
    return h.digest("hex");
  } catch { return null; }
};
const realMemSnapshot = fingerprintTree(realMemDir);
process.env.XDG_DATA_HOME = dataHome;

// 造两个「项目」：A（主仓）+ B（带 .git 的普通目录，无真实 git 也能命中——canonicalRoot 向上找 .git）
const projA = path.join(tmp, "projA");
const projAsub = path.join(projA, "src", "deep");
mkdirSync(projAsub, { recursive: true });
mkdirSync(path.join(projA, ".git"), { recursive: true }); // 目录形态 .git 即 git 根

// 只给 A 建记忆根（manifest canonical 指向 projA 的 realpath）
const realA = fs.realpathSync.native(projA);
const folderA = "projA-" + "0".repeat(12);
const rootA = path.join(dataHome, "kilo", "memory", folderA);
mkdirSync(path.join(rootA, "sessions"), { recursive: true });
writeFileSync(path.join(rootA, "manifest.json"), JSON.stringify({ kind: "kilo-memory", version: 1, display: "projA", canonical: realA, folder: folderA }, null, 2));
writeFileSync(path.join(rootA, "project.md"), "# Project Memory\n\n## Facts\n\n## Decisions\n\n## Constraints\n\n## Open Questions\n");
writeFileSync(path.join(rootA, "corrections.md"), "# Corrective Memory\n\n## Corrections\n");
writeFileSync(path.join(rootA, "environment.md"), "# Environment Memory\n\n## Commands\n\n## Paths\n\n## Tooling\n");

const run = (args, opts = {}) =>
  execFileSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: process.env, ...opts });
const runFailure = (args, opts = {}) => {
  try {
    const stdout = run(args, opts);
    return { status: 0, out: stdout };
  } catch (e) {
    return { status: e.status ?? 1, out: `${e.stdout || ""}${e.stderr || ""}` };
  }
};
const withPreload = (file, target = "") => ({
  env: {
    ...process.env,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --require "${file.replace(/\\/g, "/")}"`.trim(),
    TEST_TARGET_PROJECT: target,
  },
});

// 1. 基本同步：facts kind 落 project.md ## Facts 段
let out = run([projAsub, "facts", "build_cmd", "npm run build", "（产物在 dist/）"]);
assert("同步成功输出", out.includes("synced"));
const md1 = fs.readFileSync(path.join(rootA, "project.md"), "utf8");
assert("facts 写入 ## Facts 段", /## Facts\n- build_cmd :: |## Facts\n\n- build_cmd :: /.test(md1));
assert("写入含原 text", md1.includes("npm run build （产物在 dist/）"));
assert("写入带 synced 日期戳", /（synced \d{4}-\d{2}-\d{2}）/.test(md1));
assert("其他段落未被破坏", /## Decisions\n\n/.test(md1) && /## Open Questions\n/.test(md1));

// 2. 幂等：同 key 同内容再同步 → 零改动
const before = fs.statSync(path.join(rootA, "project.md")).mtimeMs;
out = run([projA, "facts", "build_cmd", "npm run build", "（产物在 dist/）"]);
assert("幂等输出零改动", out.includes("已是最新"));
const after = fs.statSync(path.join(rootA, "project.md")).mtimeMs;
assert("幂等未写盘（mtime 不变）", before === after);

// 3. 同 key 更新：内容变化 → 原位替换，行数不涨
run([projA, "facts", "build_cmd", "npm run build:prod"]);
const md2 = fs.readFileSync(path.join(rootA, "project.md"), "utf8");
const factLines = md2.split(/\r?\n/).filter((l) => l.startsWith("- build_cmd"));
assert("同 key 原位更新（仅 1 行）", factLines.length === 1);
assert("更新后的内容生效", factLines[0].includes("build:prod"));
assert("更新后旧内容已替换", !factLines[0].includes("（产物在 dist/）"));

// 4. 5 个 kind 的段落映射
for (const [kind, file, heading] of [
  ["decisions", "project.md", "## Decisions"],
  ["constraints", "project.md", "## Constraints"],
  ["open-questions", "project.md", "## Open Questions"],
]) {
  run([projA, kind, `k_${kind}`, `v_${kind}`]);
  const md = fs.readFileSync(path.join(rootA, "project.md"), "utf8");
  assert(`${kind} 落 ${heading} 段`, new RegExp(`${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\n\n?)- k_${kind} :: `).test(md));
}
run([projA, "corrections", "k_corr", "v_corr"]);
const corr = fs.readFileSync(path.join(rootA, "corrections.md"), "utf8");
assert("corrections 落 corrections.md ## Corrections 段", /## Corrections(\n\n?)- k_corr :: /.test(corr));

// 5. 子目录解析：从 projA/src/deep 发起，命中 projA 记忆根（上面 1/4 已隐式验证，此处显式断言）
assert("子目录请求已写入主根 project.md", fs.readFileSync(path.join(rootA, "project.md"), "utf8").includes("k_decisions"));

// 6. 根缺失：无记忆根的项目报错退出（不静默创建）
const projB = path.join(tmp, "projB");
mkdirSync(projB, { recursive: true });
mkdirSync(path.join(projB, ".git"), { recursive: true });
let failed = false;
try {
  run([projB, "facts", "k", "v"]);
} catch (e) {
  failed = true;
  assert("根缺失退出码非 0", e.status !== 0);
  assert("根缺失报错信息指向 /memory-setup", String(e.stderr || e.message).includes("/memory-setup") || String(e.message).includes("/memory-setup"));
}
assert("根缺失确实抛错", failed);
assert("根缺失未创建任何目录", fs.readdirSync(path.join(dataHome, "kilo", "memory")).length === 1);

// 7. kind 校验：未知 kind 报错
failed = false;
try {
  run([projA, "nope", "k", "v"]);
} catch (e) {
  failed = true;
  assert("未知 kind 退出码非 0", e.status !== 0);
}
assert("未知 kind 确实抛错", failed);

// 8. 多行 text 单行化（多参数空格连接，语义同 oneline 的「；」合并）
run([projA, "facts", "multi_line", "第一行", "第二行", "第三行"]);
const md3 = fs.readFileSync(path.join(rootA, "project.md"), "utf8");
assert("多行参数单行化", /- multi_line :: 第一行 第二行 第三行/.test(md3));

// 9. environment.md 三类 kind：commands/paths/tooling 落对应段落（「B 的构建命令」旗舰场景）
for (const [kind, heading] of [
  ["commands", "## Commands"],
  ["paths", "## Paths"],
  ["tooling", "## Tooling"],
]) {
  run([projA, kind, `env_${kind}`, `值_${kind}`]);
  const env = fs.readFileSync(path.join(rootA, "environment.md"), "utf8");
  assert(`${kind} 落 environment.md ${heading} 段`, new RegExp(`${heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\n\n?)- env_${kind} :: `).test(env));
}
const envAll = fs.readFileSync(path.join(rootA, "environment.md"), "utf8");
assert("environment 三段结构未被破坏", /## Commands[\s\S]*## Paths[\s\S]*## Tooling/.test(envAll));
assert("environment 同 key 原位更新", (() => { run([projA, "commands", "env_commands", "新值"]); return (fs.readFileSync(path.join(rootA, "environment.md"), "utf8").match(/- env_commands :: /g) || []).length === 1; })());

// 10. worktree 归并：.git 文件（gitdir: 指向主仓）→ 命中主仓记忆根
const projW = path.join(tmp, "projW-tree");
mkdirSync(projW, { recursive: true });
writeFileSync(path.join(projW, ".git"), `gitdir: ${path.join(projA, ".git", "worktrees", "w1")}\n`);
mkdirSync(path.join(projA, ".git", "worktrees", "w1"), { recursive: true }); // 模拟主仓 gitdir 布局
out = run([projW, "facts", "wt_fact", "worktree 记录"]);
assert("worktree 同步归并主根", out.includes("synced") && fs.readFileSync(path.join(rootA, "project.md"), "utf8").includes("- wt_fact :: "));

// 11. 孤儿根检测：canonical 指向不存在路径 → status 报 ORPHANED
const folderO = "projOrphan-" + "1".repeat(12);
const rootO = path.join(dataHome, "kilo", "memory", folderO);
mkdirSync(rootO, { recursive: true });
writeFileSync(path.join(rootO, "manifest.json"), JSON.stringify({ kind: "kilo-memory", version: 1, display: "projOrphan", canonical: path.join(tmp, "projOrphan", "gone"), folder: folderO }, null, 2));
writeFileSync(path.join(rootO, "project.md"), "# Project Memory\n\n## Facts\n\n- orphan_fact :: 旧项目遗留\n");
out = run([]);
assert("体检表列出孤儿根", out.includes("projOrphan"));
assert("孤儿根打 ORPHANED 标记", out.includes("ORPHANED"));
assert("孤儿根触发 WARN 处置提示", out.includes("WARN") && out.includes("处置"));

// 12. 无参：体检表可运行（孤儿根测试已覆盖运行路径，此处断言正常根仍在列）
out = run([]);
assert("无参体检表列出正常记忆根", out.includes("projA"));
assert("usage 含 --merge 显式合并说明", out.includes("--merge") && out.includes("源记忆根绝对路径"));
assert("status 不自动合并（无 merged= 计数）", !/merged=\d+/.test(out));

// 13. --merge 显式保源合并（沙箱）
{
  // 目标项目 C（独立于 A，避免前面用例干扰计数）
  const projC = path.join(tmp, "projC");
  mkdirSync(projC, { recursive: true });
  mkdirSync(path.join(projC, ".git"), { recursive: true });
  const realC = fs.realpathSync.native(projC);
  const folderC = "projC-" + "2".repeat(12);
  const rootC = path.join(dataHome, "kilo", "memory", folderC);
  mkdirSync(path.join(rootC, "sessions"), { recursive: true });
  const manifestC = path.join(rootC, "manifest.json");
  const manifestCBefore = JSON.stringify({ kind: "kilo-memory", version: 1, display: "projC", canonical: realC, folder: folderC }, null, 2);
  writeFileSync(manifestC, manifestCBefore);
  const targetProjectBefore = "# Project Memory\n\n## Facts\n\n- shared_key :: target-value（synced 2026-01-01）\n- same_line :: 完全一致\n\n## Decisions\n\n- target_decision :: 目标决定\n\n## Constraints\n\n## Open Questions\n";
  writeFileSync(path.join(rootC, "project.md"), targetProjectBefore);
  writeFileSync(path.join(rootC, "corrections.md"), "# Corrective Memory\n\n## Corrections\n\n- target_corr :: 目标修正\n");
  writeFileSync(path.join(rootC, "environment.md"), "# Environment Memory\n\n## Commands\n\n## Paths\n\n## Tooling\n");
  const stateBefore = '{"version":1,"enabled":true}\n';
  writeFileSync(path.join(rootC, "state.json"), stateBefore);
  writeFileSync(path.join(rootC, "index.kmem"), "INDEX-SENTINEL\n");

  // 源记忆根（独立 folder；canonical 指向存在的目录，避免 status 报孤儿干扰）
  mkdirSync(path.join(tmp, "srcProj"), { recursive: true });
  const srcRoot = path.join(dataHome, "kilo", "memory", "srcProj-" + "3".repeat(12));
  mkdirSync(path.join(srcRoot, "sessions"), { recursive: true });
  writeFileSync(path.join(srcRoot, "manifest.json"), JSON.stringify({ kind: "kilo-memory", version: 1, display: "srcProj", canonical: path.join(tmp, "srcProj"), folder: path.basename(srcRoot) }, null, 2));
  writeFileSync(path.join(srcRoot, "project.md"), [
    "# Project Memory",
    "",
    "## Facts",
    "",
    "- shared_key :: source-old-value",
    "- same_line :: 完全一致",
    "- source_only :: 源独有事实",
    "- source_only :: 源独有事实",
    "",
    "## Decisions",
    "",
    "- source_decision :: 源决定",
    "",
    "## New Facts",
    "",
    "- new_section :: 新段记录",
    "- 非标准记录没有分隔符",
    "",
  ].join("\n"));
  writeFileSync(path.join(srcRoot, "corrections.md"), "# Corrective Memory\n\n## Corrections\n\n- source_corr :: 源修正\n");
  writeFileSync(path.join(srcRoot, "environment.md"), "# Environment Memory\n\n## Commands\n\n- source_cmd :: 源命令\n\n## Paths\n\n## Tooling\n");
  writeFileSync(path.join(srcRoot, "sessions", "sess-new.md"), "SOURCE-SESSION-NEW");
  writeFileSync(path.join(srcRoot, "sessions", "sess-collide.md"), "SOURCE-SESSION-COLLIDE");
  mkdirSync(path.join(srcRoot, "sessions", "archive", "2026"), { recursive: true });
  writeFileSync(path.join(srcRoot, "sessions", "archive", "2026", "sess-old.md"), "SOURCE-SESSION-ARCHIVED");
  writeFileSync(path.join(srcRoot, "project.md.parked"), "- archived_only :: 已归档旧事实\n", "utf8");
  const mergedDir = path.join(rootC, "sessions", `merged-${path.basename(srcRoot)}`);
  mkdirSync(mergedDir, { recursive: true });
  writeFileSync(path.join(mergedDir, "sess-collide.md"), "TARGET-KEEP"); // 预置同名：绝不覆盖

  const hashTree = (dir) => {
    const out2 = {};
    const walk = (d) => {
      for (const n of fs.readdirSync(d).sort()) {
        const p = path.join(d, n);
        const st = fs.lstatSync(p);
        if (st.isDirectory()) walk(p);
        else if (st.isFile()) out2[path.relative(dir, p).replace(/\\/g, "/")] = createHash("sha256").update(fs.readFileSync(p)).digest("hex");
      }
    };
    walk(dir);
    return out2;
  };
  const srcHashBefore = hashTree(srcRoot);

  out = run(["--merge", srcRoot, projC]);
  assert("merge 输出必备计数 merged/backup/conflict", /merged=\d+/.test(out) && /backup=\d+/.test(out) && /conflict=\d+/.test(out));
  assert("merge 计数：merged=5", /merged=5\b/.test(out), out.trim());
  assert("merge 计数：backup=3", /backup=3\b/.test(out), out.trim());
  assert("merge 计数：conflict=1", /conflict=1\b/.test(out), out.trim());
  assert("merge 计数：dedupe=2", /dedupe=2\b/.test(out), out.trim());
  assert("merge 计数：nonStandard=1", /nonStandard=1\b/.test(out), out.trim());

  const mergedProject = fs.readFileSync(path.join(rootC, "project.md"), "utf8");
  assert("源独有事实合并到 ## Facts", /## Facts[\s\S]*- source_only :: 源独有事实/.test(mergedProject));
  assert("源独有 decision 合并到 ## Decisions", /## Decisions[\s\S]*- source_decision :: 源决定/.test(mergedProject));
  assert("源独有 heading 自动新建并合并", /## New Facts[\s\S]*- new_section :: 新段记录/.test(mergedProject));
  assert("同 key 冲突目标值保留", /- shared_key :: target-value/.test(mergedProject) && !mergedProject.includes("source-old-value"));
  assert("完全重复去重（仅 1 行）", (mergedProject.match(/- same_line :: 完全一致/g) || []).length === 1);
  assert("源内重复记录去重（仅 1 行）", (mergedProject.match(/- source_only :: 源独有事实/g) || []).length === 1);
  assert("非标准行被报告而非静默丢", /nonStandard=1/.test(out) && out.includes("非标准"));
  assert("corrections 源记录合并", fs.readFileSync(path.join(rootC, "corrections.md"), "utf8").includes("- source_corr :: 源修正"));
  assert("environment 源记录合并", fs.readFileSync(path.join(rootC, "environment.md"), "utf8").includes("- source_cmd :: 源命令"));

  assert("源记忆根内容零改动（hash 不变）", JSON.stringify(hashTree(srcRoot)) === JSON.stringify(srcHashBefore));
  const backups = fs.readdirSync(rootC).filter((n) => n.includes(".mergebak-"));
  assert("目标三文件写前均留唯一备份", backups.length === 3, backups.join(","));
  const projBak = backups.find((n) => n.startsWith("project.md.mergebak-"));
  assert("备份内容为合并前原文", !!projBak && fs.readFileSync(path.join(rootC, projBak), "utf8") === targetProjectBefore);
  assert("目标 manifest/state/index 未被修改",
    fs.readFileSync(manifestC, "utf8") === manifestCBefore &&
    fs.readFileSync(path.join(rootC, "state.json"), "utf8") === stateBefore &&
    fs.readFileSync(path.join(rootC, "index.kmem"), "utf8") === "INDEX-SENTINEL\n");
  assert("源 session 复制到 merged-<源folder>", fs.readFileSync(path.join(mergedDir, "sess-new.md"), "utf8") === "SOURCE-SESSION-NEW");
  assert("同名 session 绝不覆盖", fs.readFileSync(path.join(mergedDir, "sess-collide.md"), "utf8") === "TARGET-KEEP");
  assert("源 session 保留（复制非移动）", fs.existsSync(path.join(srcRoot, "sessions", "sess-new.md")) && fs.existsSync(path.join(srcRoot, "sessions", "sess-collide.md")));
  assert("已归档 sessions/archive 也递归迁移", fs.readFileSync(path.join(mergedDir, "archive", "2026", "sess-old.md"), "utf8") === "SOURCE-SESSION-ARCHIVED");
  assert("sessions 计数 copied=2 skipped=1（含 1 个归档会话）", /sessionsCopied=2\b/.test(out) && /sessionsSkipped=1\b/.test(out), out.trim());
  assert("源 parked 完整复制且不误入活跃段", /sourceArchiveFiles=1\b/.test(out) && /archivesCopied=1\b/.test(out)
    && fs.readFileSync(path.join(rootC, "archive", "imported", path.basename(srcRoot), "project.md.parked"), "utf8").includes("archived_only")
    && !mergedProject.includes("archived_only"), out.trim());

  // 源后来重新出现同一条活跃记录时，目标 imported 归档必须阻止回灌。
  fs.appendFileSync(path.join(srcRoot, "project.md"), "- archived_only :: 已归档旧事实\n");
  const srcHashBeforeSecond = hashTree(srcRoot);

  // 二次合并前模拟生产封顶：一条已合并记录从活跃文件移入 .parked。
  // 合并器必须把 parked 当作目标已有记忆，不得重新灌回活跃文件形成归档循环。
  const activeBeforeSecond = fs.readFileSync(path.join(rootC, "project.md"), "utf8");
  fs.writeFileSync(path.join(rootC, "project.md"),
    activeBeforeSecond.split(/\r?\n/).filter((l) => !l.startsWith("- source_decision ::")).join("\n"));
  fs.writeFileSync(path.join(rootC, "project.md.parked"), "- source_decision :: 源决定\n", "utf8");
  out = run(["--merge", srcRoot, projC]);
  assert("二次 merge 幂等：merged=0 backup=0", /merged=0\b/.test(out) && /backup=0\b/.test(out), out.trim());
  assert("parked 记录参与去重且不回灌", /archived=2\b/.test(out) && !fs.readFileSync(path.join(rootC, "project.md"), "utf8").includes("- source_decision ::")
    && !fs.readFileSync(path.join(rootC, "project.md"), "utf8").includes("- archived_only ::"), out.trim());
  assert("源 parked 二次合并幂等跳过", /archivesCopied=0\b/.test(out) && /archivesSkipped=1\b/.test(out), out.trim());
  assert("parked 原文保持不变", fs.readFileSync(path.join(rootC, "project.md.parked"), "utf8") === "- source_decision :: 源决定\n");
  assert("二次 merge 不改源 hash", JSON.stringify(hashTree(srcRoot)) === JSON.stringify(srcHashBeforeSecond));

  // 非法源：缺 manifest.json/project.md
  const badSrc = path.join(tmp, "bad-src");
  mkdirSync(badSrc, { recursive: true });
  failed = false;
  try {
    run(["--merge", badSrc, projC]);
  } catch (e) {
    failed = true;
    assert("非法源退出码非 0", e.status !== 0);
    assert("非法源报错提及 manifest", /manifest/i.test(String(e.stderr || e.message)));
  }
  assert("非法源确实失败", failed);

  // 相对路径源：明确拒绝（要求绝对路径）
  failed = false;
  try {
    run(["--merge", path.relative(tmp, srcRoot), projC], { cwd: tmp });
  } catch (e) {
    failed = true;
    assert("相对路径源退出码非 0", e.status !== 0);
    assert("相对路径源报错提及绝对路径", String(e.stderr || e.message).includes("绝对路径"));
  }
  assert("相对路径源确实失败", failed);

  // 源与目标相同：拒绝且目标零改动
  const projectCBeforeSame = fs.readFileSync(path.join(rootC, "project.md"), "utf8");
  failed = false;
  try {
    run(["--merge", rootC, projC]);
  } catch (e) {
    failed = true;
    assert("源与目标相同退出码非 0", e.status !== 0);
    assert("源与目标相同报错", /相同/.test(String(e.stderr || e.message)));
  }
  assert("源与目标相同确实失败", failed);
  assert("拒绝同根后目标内容未变", fs.readFileSync(path.join(rootC, "project.md"), "utf8") === projectCBeforeSame);
}

// 14. 合并边界：源内重复/续行/heading、会话失败、并发修改与读错误
{
  const projD = path.join(tmp, "projD");
  mkdirSync(path.join(projD, ".git"), { recursive: true });
  const realD = fs.realpathSync.native(projD);
  const rootD = path.join(dataHome, "kilo", "memory", "projD-" + "4".repeat(12));
  mkdirSync(path.join(rootD, "sessions"), { recursive: true });
  writeFileSync(path.join(rootD, "manifest.json"), JSON.stringify({ kind: "kilo-memory", version: 1, display: "projD", canonical: realD, folder: path.basename(rootD) }, null, 2));
  writeFileSync(path.join(rootD, "project.md"), "# Project Memory\n\n## Facts\n\n### Sub A\n\n### Sub B\n\n## Decisions\n\n## Constraints\n\n## Open Questions\n");
  writeFileSync(path.join(rootD, "corrections.md"), "# Corrective Memory\n\n## Corrections\n");
  writeFileSync(path.join(rootD, "environment.md"), "# Environment Memory\n\n## Commands\n\n## Paths\n\n## Tooling\n");
  const srcD = path.join(dataHome, "kilo", "memory", "srcD-" + "5".repeat(12));
  mkdirSync(path.join(srcD, "sessions"), { recursive: true });
  writeFileSync(path.join(srcD, "manifest.json"), JSON.stringify({ kind: "kilo-memory", version: 1, display: "srcD", canonical: path.join(tmp, "srcD"), folder: path.basename(srcD) }, null, 2));
  writeFileSync(path.join(srcD, "corrections.md"), "# Corrective Memory\n\n## Corrections\n");
  writeFileSync(path.join(srcD, "environment.md"), "# Environment Memory\n\n## Commands\n\n## Paths\n\n## Tooling\n");
  const srcProjectD = path.join(srcD, "project.md");
  writeFileSync(srcProjectD, [
    "# Project Memory", "", "## Facts", "",
    "- dup_source :: first",
    "- dup_source :: second",
    "- continued :: first-line",
    "  continuation detail",
    "* star_record :: 非标准星号记录",
    "Build requires Node 22.",
    "", "### Build", "", "- nested_build :: 缺失子段归位", "",
    "", "### Sub A", "", "- sub_a_record :: 三级段记录", "",
  ].join("\n"));

  out = run(["--merge", srcD, projD]);
  assert("源内同 key 不同值单独计数", /sourceDuplicate=1\b/.test(out) && /conflict=0\b/.test(out), out);
  assert("续行、星号与普通说明文字均计入 nonStandard", /nonStandard=3\b/.test(out), out);
  const projectD = path.join(rootD, "project.md");
  const mergedD = fs.readFileSync(projectD, "utf8");
  assert("源内重复首条胜出", mergedD.includes("- dup_source :: first") && !mergedD.includes("- dup_source :: second"));
  assert("三级 heading 插入正确段尾", mergedD.indexOf("- sub_a_record ::") > mergedD.indexOf("### Sub A") && mergedD.indexOf("- sub_a_record ::") < mergedD.indexOf("### Sub B"));
  assert("缺失嵌套 heading 落在父段而非 Open Questions 后", mergedD.indexOf("### Build") > mergedD.indexOf("## Facts") && mergedD.indexOf("### Build") < mergedD.indexOf("## Decisions"));

  writeFileSync(path.join(srcD, "project.md.parked"), "SOURCE-PARKED-DIFFERENT");
  const importedD = path.join(rootD, "archive", "imported", path.basename(srcD), "project.md.parked");
  mkdirSync(path.dirname(importedD), { recursive: true });
  writeFileSync(importedD, "TARGET-PARKED-KEEP");
  out = run(["--merge", srcD, projD]);
  assert("源 parked 同名不同内容不覆盖", fs.readFileSync(importedD, "utf8") === "TARGET-PARKED-KEEP"
    && fs.readFileSync(`${importedD}.1`, "utf8") === "SOURCE-PARKED-DIFFERENT", out);
  assert("源 parked 冲突也完整迁移", /sourceArchiveFiles=1\b/.test(out) && /archivesCopied=1\b/.test(out), out);

  // 源根 archive/parked 分片（不只根目录 .parked）也必须迁移到目标 imported。
  mkdirSync(path.join(srcD, "archive", "parked"), { recursive: true });
  writeFileSync(path.join(srcD, "archive", "parked", "project.md.20260101.parked.md"), "- source_shard :: 分片记录\n");
  out = run(["--merge", srcD, projD]);
  assert("源 archive/parked 分片迁移到 imported",
    fs.existsSync(path.join(rootD, "archive", "imported", path.basename(srcD), "archive", "parked", "project.md.20260101.parked.md")),
    out);

  // imported 归档必须按当前文件过滤：corrections.md 的归档不能把 project.md 的同 key 记录误判为冲突。
  const foreignImported = path.join(rootD, "archive", "imported", "other", "corrections.md.parked");
  mkdirSync(path.dirname(foreignImported), { recursive: true });
  writeFileSync(foreignImported, "- cross_file :: 来自 corrections 归档\n");
  fs.appendFileSync(srcProjectD, "- cross_file :: 源项目事实\n");
  // 冲突副本（.1）也必须参与去重，否则已封顶记录会再次灌回活跃文件。
  writeFileSync(`${importedD}.2`, "- imported_dedupe :: 已归档冲突副本\n");
  fs.appendFileSync(srcProjectD, "- imported_dedupe :: 已归档冲突副本\n");
  out = run(["--merge", srcD, projD]);
  const mergedAfterImported = fs.readFileSync(projectD, "utf8");
  assert("imported 归档不跨文件串味", mergedAfterImported.includes("- cross_file :: 源项目事实"), out);
  assert("imported 的 .1/.2 冲突副本参与去重且不回灌",
    !mergedAfterImported.includes("- imported_dedupe ::") && /archived=1\b/.test(out), out);

  // 父段大小写不一致时，嵌套 heading 仍必须归位到父段（不能在文件尾新建）。
  {
    const projF = path.join(tmp, "projF");
    mkdirSync(path.join(projF, ".git"), { recursive: true });
    const rootF = path.join(dataHome, "kilo", "memory", "projF-" + "6".repeat(12));
    mkdirSync(path.join(rootF, "sessions"), { recursive: true });
    writeFileSync(path.join(rootF, "manifest.json"), JSON.stringify({ kind: "kilo-memory", version: 1, display: "projF", canonical: fs.realpathSync.native(projF), folder: path.basename(rootF) }, null, 2));
    writeFileSync(path.join(rootF, "project.md"), "# Project Memory\n\n## facts\n\n## Decisions\n\n## Open Questions\n");
    writeFileSync(path.join(rootF, "corrections.md"), "# Corrective Memory\n\n## Corrections\n");
    writeFileSync(path.join(rootF, "environment.md"), "# Environment Memory\n\n## Commands\n\n## Paths\n\n## Tooling\n");
    const srcF = path.join(dataHome, "kilo", "memory", "srcF-" + "7".repeat(12));
    mkdirSync(path.join(srcF, "sessions"), { recursive: true });
    writeFileSync(path.join(srcF, "manifest.json"), JSON.stringify({ kind: "kilo-memory", version: 1, display: "srcF", canonical: path.join(tmp, "srcF"), folder: path.basename(srcF) }, null, 2));
    writeFileSync(path.join(srcF, "project.md"), [
      "- order_key :: 无段首条", "", "# Project Memory", "", "## Facts", "",
      "- order_key :: 有段第二条", "", "### Build", "", "- nested_case :: 大小写父段", "",
    ].join("\n"));
    writeFileSync(path.join(srcF, "corrections.md"), "# Corrective Memory\n\n## Corrections\n");
    writeFileSync(path.join(srcF, "environment.md"), "# Environment Memory\n\n## Commands\n\n## Paths\n\n## Tooling\n");
    out = run(["--merge", srcF, projF]);
    const mergedF = fs.readFileSync(path.join(rootF, "project.md"), "utf8");
    assert("无段首条不占用 key，后续有段记录仍合并", mergedF.includes("- order_key :: 有段第二条") && !mergedF.includes("无段首条") && /sourceDuplicate=0\b/.test(out), out);
    assert("父段大小写不一致时嵌套 heading 归位", mergedF.indexOf("### Build") > mergedF.indexOf("## facts") && mergedF.indexOf("### Build") < mergedF.indexOf("## Decisions"));
  }

  const envD = path.join(rootD, "environment.md");
  fs.renameSync(envD, `${envD}.missing`);
  let r = runFailure(["--merge", srcD, projD]);
  assert("目标文件缺失计入摘要并非零返回", r.status === 2 && /skippedFiles=1\b/.test(r.out), `status=${r.status} ${r.out}`);
  fs.renameSync(`${envD}.missing`, envD);

  // 目标 merged-* 路径是普通文件：预检必须在写 markdown 前失败。
  writeFileSync(path.join(srcD, "sessions", "one.md"), "SOURCE-ONE");
  const mergedDirD = path.join(rootD, "sessions", `merged-${path.basename(srcD)}`);
  writeFileSync(mergedDirD, "NOT-A-DIRECTORY");
  r = runFailure(["--merge", srcD, projD]);
  assert("sessions 目录预检失败返回非零", r.status !== 0 && r.out.includes("未写入任何记忆文件"), r.out);
  assert("sessions 预检失败保留源", fs.existsSync(path.join(srcD, "sessions", "one.md")));
  rmSync(mergedDirD, { force: true });

  // 预检后复制失败：markdown 已提交时退出 2，输出备份和部分完成事实，不得假成功。
  fs.appendFileSync(srcProjectD, "\n- partial_commit :: 部分提交可见\n");
  const copyPreload = path.join(tmp, "copy-fail.cjs");
  writeFileSync(copyPreload, `const fs=require("fs"),orig=fs.copyFileSync;fs.copyFileSync=(s,d,f)=>{if(String(d).endsWith("one.md")){const e=new Error("simulated copy failure");e.code="EACCES";throw e;}return orig(s,d,f)};`);
  r = runFailure(["--merge", srcD, projD], withPreload(copyPreload));
  assert("session 复制失败退出 2", r.status === 2 && /sessionsFailed=1\b/.test(r.out), `status=${r.status} ${r.out}`);
  assert("部分完成报告含备份与 markdown 已写入", r.out.includes("backup:") && r.out.includes("markdown 已写入"), r.out);
  assert("部分完成不掩盖已合并 markdown", fs.readFileSync(projectD, "utf8").includes("- partial_commit ::"));
  assert("复制失败源 session 仍保留", fs.existsSync(path.join(srcD, "sessions", "one.md")));

  // 备份期间另一写者修改目标：逐文件写前 CAS 必须拒绝旧快照覆盖。
  fs.appendFileSync(srcProjectD, "\n- cas_record :: 不应覆盖并发行\n");
  const casPreload = path.join(tmp, "cas-conflict.cjs");
  writeFileSync(casPreload, `const fs=require("fs"),orig=fs.writeFileSync;let done=false;fs.writeFileSync=(p,...a)=>{if(!done&&String(p).includes("project.md.mergebak-")){done=true;fs.appendFileSync(process.env.TEST_TARGET_PROJECT,"\\n- external :: concurrent\\n");}return orig(p,...a)};`);
  r = runFailure(["--merge", srcD, projD], withPreload(casPreload, projectD));
  const afterCas = fs.readFileSync(projectD, "utf8");
  assert("并发修改退出 2", r.status === 2 && r.out.includes("目标并发修改"), `status=${r.status} ${r.out}`);
  assert("并发新行保留且旧快照未覆盖", afterCas.includes("- external :: concurrent") && !afterCas.includes("- cas_record ::"));

  // 读取权限/IO 错误不得伪装成文件缺失后继续成功。
  fs.appendFileSync(srcProjectD, "\n- read_error_record :: 不应落盘\n");
  const readPreload = path.join(tmp, "read-fail.cjs");
  writeFileSync(readPreload, `const fs=require("fs"),orig=fs.readFileSync;fs.readFileSync=(p,...a)=>{if(String(p)===process.env.TEST_READ_FAIL){const e=new Error("simulated read failure");e.code="EACCES";throw e;}return orig(p,...a)};`);
  const readOpts = withPreload(readPreload);
  readOpts.env.TEST_READ_FAIL = path.join(srcD, "corrections.md");
  r = runFailure(["--merge", srcD, projD], readOpts);
  assert("读取错误非零并明确报告", r.status !== 0 && r.out.includes("无法读取"), `status=${r.status} ${r.out}`);
  assert("读取错误前不写目标", !fs.readFileSync(projectD, "utf8").includes("- read_error_record ::"));
}

// 15. 沙箱隔离性：本机真实记忆目录零变化（防脚本混用 homedir 路径泄漏写盘）
const realMemAfter = fingerprintTree(realMemDir);
if (realMemSnapshot === null && realMemAfter === null) {
  assert("沙箱未创建真实记忆目录", true);
} else if (realMemSnapshot === null || realMemAfter === null) {
  assert("真实记忆目录读取异常不得假绿", false, `before=${realMemSnapshot} after=${realMemAfter}`);
} else if (realMemAfter === realMemSnapshot) {
  assert("沙箱未触碰本机真实记忆目录", true);
} else {
  // Kilo 正在运行时 state/index/记忆文件可能被其它会话合法更新；不能把外部写入
  // 误报成测试污染，也不能把这种不确定情况记成通过。
  results.push("SKIP 真实记忆目录在测试期间被外部进程修改，隔离结果不可判定");
}

console.log(results.join("\n"));
const failedCount = results.filter((r) => r.startsWith("FAIL")).length;
const passedCount = results.filter((r) => r.startsWith("PASS")).length;
const skippedCount = results.filter((r) => r.startsWith("SKIP")).length;
console.log(`\n${passedCount}/${results.length - skippedCount} 通过${failedCount ? `，${failedCount} 失败` : ""}${skippedCount ? `，${skippedCount} 跳过（外部并发不可判定）` : ""}`);
rmSync(tmp, { recursive: true, force: true });
process.exit(process.exitCode ?? 0);