#!/usr/bin/env node
// 跨项目记忆定向同步（2026-09-26 记忆防丢专项）
//
// 问题：kilo_memory_save 只写当前项目记忆根（<data>/memory/<dir>/），在 A 项目会话里讨论
// B 项目产生的知识（B 的构建命令/环境怪癖/决策）沉淀进 A 的记忆——B 侧 kilo_memory_recall
// 永远检索不到，知识随 A 项目的记忆边界丢失。
//
// 本脚本把一条记忆定向写入目标项目的记忆根：
//   node memory-sync.mjs <目标项目根> <kind> <key> <text...>
//     kind ∈ facts|decisions|constraints|open-questions|corrections|commands|paths|tooling
//     写入对应记忆文件（project.md / corrections.md / environment.md 的段落），
//     同 key 行原位更新（追加日期戳标记，历史不删——与 /evolve「同 key 重复写入更新而非堆积」
//     口径一致），幂等（内容相同零改动）、原子写（tmp+rename，同 quality-gate 沉淀口径）。
//   node memory-sync.mjs --merge <源记忆根绝对路径> <目标项目目录>
//     显式保源合并：源根只读；合并三份记忆文件的 `- key :: value` 记录（同 key 目标优先、
//     源独有记录按 heading 追加、完全重复去重），目标写前留唯一 .mergebak-* 备份并原子写；
//     源 sessions/*.md 仅复制到目标 sessions/merged-<源folder>/，绝不覆盖；
//     源 .parked/archive/parked 另复制到 archive/imported/<源根>/，同名不同内容加唯一后缀。
//     输出 merged/backup/conflict/skippedFiles/sourceArchiveFiles 等计数；失败返回非零。
//   node memory-sync.mjs            # 无参：用法 + 全部记忆根体检（含孤儿根检测，不会自动合并）
//
// 同步规则（INSTRUCTIONS.md 记忆与复用段下发）：A 项目会话沉淀了 B 项目专属事实时，
// 立即用本脚本镜像到 B 的记忆根——「同步即沉淀的一部分」，不同步等于没记。
//
// 安全边界：
//   - 单条同步只动 project.md / corrections.md / environment.md 三个文件；
//     --merge 额外只做「目标三文件 + sessions/merged-<源folder>/ 复制」，同样不碰
//     manifest.json/state.json/index.kmem。index.kmem 由 Kilo autoConsolidate 自动重建，
//     手写格式错误的索引比过期索引更危险。
//   - --merge 的源记忆根全程只读（hash 回归保证），且必须显式给绝对路径；
//     源根与目标根相同直接拒绝，不做任何身份推断。
//   - 目标记忆根按 manifest.json canonical 字段精确匹配（realpath 后比对，与
//     quality-gate memoryRootFor 同口径——前缀兜底会让相似目录串号）。
//   - 记忆根不存在时中止退出（记忆未启用的项目先跑 /memory-setup，不在此静默创建——
//     创建归 memory-enable.mjs 管，职责不混）。
//
// 与 scripts/memory-enable.mjs 共用 canonical 解析口径（git 根向上找 + worktree 归并主仓）。
// 纯本地 fs 操作，零模型调用。

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const TAG = "[memory-sync]";

function dataDir() {
  return process.env.XDG_DATA_HOME ? path.join(process.env.XDG_DATA_HOME, "kilo") : path.join(os.homedir(), ".local", "share", "kilo");
}

// 与 memory-enable.mjs / plugin/memory-bootstrap.ts 同构：
// git 根向上查找 + worktree 经 .git gitdir 归并主仓（worktree 与主仓共享记忆根）
function canonicalRoot(dir) {
  try {
    let cur = fs.realpathSync.native(dir);
    for (;;) {
      const gitPath = path.join(cur, ".git");
      if (fs.existsSync(gitPath)) {
        if (fs.statSync(gitPath).isFile()) {
          const line = (fs.readFileSync(gitPath, "utf8").split(/\r?\n/)[0] || "").trim();
          const m = line.match(/^gitdir:\s*(.+)$/);
          if (!m) return cur;
          const gitdir = path.resolve(cur, m[1].trim());
          const mainGitDir = path.dirname(path.dirname(gitdir));
          return fs.realpathSync.native(path.dirname(mainGitDir));
        }
        return cur;
      }
      const parent = path.dirname(cur);
      if (parent === cur) return null; // 文件系统根兜底（盘符根/UNC 根），天然终止无层数上限
      cur = parent;
    }
  } catch {}
  return null;
}

// kind → { file, heading }：project.md 的四段 + corrections.md 的段 + environment.md 的三段
// （与 memory-enable.mjs scaffold 布局逐段一致；「B 的构建命令」类环境知识走 environment.md）
const KINDS = {
  facts: { file: "project.md", heading: "## Facts" },
  decisions: { file: "project.md", heading: "## Decisions" },
  constraints: { file: "project.md", heading: "## Constraints" },
  "open-questions": { file: "project.md", heading: "## Open Questions" },
  corrections: { file: "corrections.md", heading: "## Corrections" },
  commands: { file: "environment.md", heading: "## Commands" },
  paths: { file: "environment.md", heading: "## Paths" },
  tooling: { file: "environment.md", heading: "## Tooling" },
};

// 记忆根定位：先把目标目录归并到 git 根（子目录/worktree 经 canonicalRoot 归并主仓，
// 非 git 目录退回 realpath 自身——memory-enable.mjs enableDir 同口径），
// 再与 manifest.canonical 精确比对（quality-gate memoryRootFor 同口径，防相似目录串号）
function memoryRootFor(targetDir) {
  const memDir = path.join(dataDir(), "memory");
  if (!fs.existsSync(memDir)) return null;
  const canonical = canonicalRoot(targetDir) ?? (() => {
    try {
      return fs.realpathSync.native(targetDir);
    } catch {
      return null;
    }
  })();
  if (!canonical) return null;
  for (const name of fs.readdirSync(memDir)) {
    let m;
    try {
      m = JSON.parse(fs.readFileSync(path.join(memDir, name, "manifest.json"), "utf8"));
    } catch {
      continue;
    }
    if (m?.canonical === canonical) return path.join(memDir, name);
  }
  return null;
}

// 段落维护：定位 ## heading 段，同 key 行原位更新（保留位置与顺序），否则段末追加。
// 返回 { next, changed }——内容完全一致时 changed=false（幂等零写盘）。
// key 匹配口径：`- <key> ::` 前缀（与 kilo_memory_recall 行格式及 quality-gate 沉淀行一致）。
function upsertRecord(md, heading, key, line) {
  const text = String(md ?? "");
  const h = String(heading ?? "").trim();
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === h);
  if (start < 0) return { next: `${text}\n\n${h}\n\n${line}\n`, changed: true };
  const level = (h.match(/^#+/)?.[0] ?? "##").length;
  const nextHeading = new RegExp(`^#{1,${level}}\\s`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (nextHeading.test(lines[i])) { end = i; break; }
  }
  const keyPat = new RegExp(`^-[ ]+${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ ]+::`);
  const idx = lines.findIndex((l, i) => i > start && i < end && keyPat.test(l));
  if (idx >= 0) {
    if (lines[idx].trim() === line.trim()) return { next: text, changed: false };
    lines[idx] = line;
  } else {
    lines.splice(end, 0, line);
  }
  return { next: lines.join("\n"), changed: true };
}

// 原子写（tmp+rename，Windows 走 MoveFileExW+REPLACE_EXISTING 直接覆盖——
// windows_rename_overwrite_rotation 教训：先 rm 反而引入丢档窗口）
function atomicWrite(file, content) {
  const tmp = `${file}.ms-tmp-${process.pid}-${Date.now() % 100000}`;
  try {
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 保留原始写入错误 */ }
    throw e;
  }
}

// 单行化 text：剥首尾空白，内部换行改「；」（记忆行是 `- key :: text` 一行一条，
// 嵌套换行会污染段落结构——quality-gate residualFixupLine 同款语义）
function oneline(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join("；");
}

// ── 显式保源合并（--merge <源记忆根> <目标项目目录>）──────────────────────────
// 语义：源记忆根只读；把三份记忆文件里的 `- key :: value` 记录并入目标记忆根。
//   · 同 key 冲突：目标新值优先，源值不覆盖目标（计入 conflict）；
//   · 完全相同的记录行：去重（计入 dedupe）；
//   · 源独有记录：按源所在 heading 追加到目标对应段（目标缺该段则新建）；
//   · 非标准行/无段归属记录：不静默丢——源根原样保留并在输出中报告；
//   · 目标写前逐文件留唯一 .mergebak-* 备份，再原子写；任一备份失败则不写任何目标文件；
//   · 源 sessions/*.md 复制到目标 sessions/merged-<源folder>/（COPYFILE_EXCL，绝不覆盖）。
// 不碰 manifest.json/state.json/index.kmem；status 路径也绝不自动合并。
const MERGE_FILES = ["project.md", "corrections.md", "environment.md"];

function readTextIfFile(file) {
  try {
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return null;
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    const err = new Error(`无法读取 ${file}: ${e?.message ?? e}`);
    err.code = e?.code;
    throw err; // 权限/IO 错误不能伪装成“文件不存在”后继续报成功
  }
}

// 解析记忆记录：跟踪当前 heading；只认 `- key :: value`。记录后的缩进续行、
// `* key`、`-key` 等近似记录都计入 nonStandard，绝不静默忽略。
function parseMemoryRecords(text) {
  const records = [];
  const nonStandard = [];
  let heading = "";
  let headingLevel = 0;
  const headingPath = [];
  let afterRecord = false;
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, "");
    const h = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (h) {
      heading = line.trim();
      const level = h[1].length;
      headingLevel = level;
      headingPath[level] = heading;
      for (let i = level + 1; i <= 6; i++) delete headingPath[i];
      afterRecord = false;
      continue;
    }
    if (!line.trim()) { afterRecord = false; continue; }
    if (/^\s*-\s+/.test(line)) {
      const m = line.match(/^\s*-\s+(.+?)\s+::\s*(.*)$/);
      if (!m || !m[1].trim()) {
        nonStandard.push(line.trim());
      } else {
        records.push({
          key: m[1].trim(), value: m[2].trim(), line: line.trim(), heading,
          path: headingPath.slice(2, headingLevel + 1).filter(Boolean),
        });
        afterRecord = true;
      }
      continue;
    }
    if ((afterRecord && /^\s+\S/.test(line)) || /^\s*(?:\*\s+|-\S)/.test(line)) {
      nonStandard.push(line.trim());
    } else if (!/^\s*<!--/.test(line)) {
      nonStandard.push(line.trim()); // heading 下普通说明文字同样不得静默漏报
    }
    afterRecord = false;
  }
  return { records, nonStandard };
}

// 源 heading → 目标实际 heading（精确优先，其次忽略大小写；目标没有则沿用源 heading 新建）
function resolveHeading(targetText, sourceHeading) {
  const want = String(sourceHeading ?? "").trim();
  if (!want) return "";
  const headings = String(targetText ?? "").match(/^#{1,6}\s+.+$/gm) || [];
  const exact = headings.find((h) => h.trim() === want);
  if (exact) return exact.trim();
  const ci = headings.find((h) => h.trim().toLowerCase() === want.toLowerCase());
  return ci ? ci.trim() : want;
}

// 目标缺嵌套 heading 时按源父链补建，不能把 ### Build 直接追加到 Open Questions 之后。
function ensureHeadingPath(text, pathHeadings) {
  const lines = String(text ?? "").split(/\r?\n/);
  const sameHeading = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
  for (const heading of pathHeadings ?? []) {
    if (lines.some((l) => sameHeading(l, heading))) continue;
    const level = (heading.match(/^#+/)?.[0] ?? "##").length;
    let insertAt = lines.length;
    if (lines.length && lines[lines.length - 1] !== "") lines.push("");
    lines.push(heading, "");
    // 若父段已存在，把新子段移到父段末尾（下一个同级/更高级 heading 前），而非 EOF。
    // 父/子定位都忽略大小写：目标已有 `## facts` 时不得把 `### Build` 甩到文件尾。
    if (level > 2) {
      const parent = pathHeadings[pathHeadings.indexOf(heading) - 1];
      const parentStart = parent ? lines.findIndex((l) => sameHeading(l, parent)) : -1;
      if (parentStart >= 0) {
        const childAt = lines.findIndex((l, i) => i > parentStart && sameHeading(l, heading));
        if (childAt >= 0) lines.splice(childAt, 2);
        const parentLevel = (parent.match(/^#+/)?.[0] ?? "##").length;
        const nextParent = new RegExp(`^#{1,${parentLevel}}\\s`);
        insertAt = lines.length;
        for (let i = parentStart + 1; i < lines.length; i++) {
          if (nextParent.test(lines[i])) { insertAt = i; break; }
        }
        lines.splice(insertAt, 0, heading, "");
      }
    }
  }
  return lines.join("\n");
}

// 计算单个文件的合并结果（纯内存，不写盘）
function mergeFileRecords(srcText, dstText, archivedText = "") {
  const src = parseMemoryRecords(srcText);
  const dst = parseMemoryRecords(dstText);
  const archived = parseMemoryRecords(archivedText);
  const activeKeys = new Set(dst.records.map((r) => r.key));
  const activeLines = new Set(dst.records.map((r) => r.line));
  const archivedKeys = new Set(archived.records.map((r) => r.key));
  const archivedLines = new Set(archived.records.map((r) => r.line));
  const dstKeys = new Set([...activeKeys, ...archivedKeys]);
  const dstLines = new Set([...activeLines, ...archivedLines]);
  const sourceKeys = new Set();
  let next = String(dstText ?? "");
  let merged = 0;
  let conflict = 0;
  let dedupe = 0;
  let sourceDuplicate = 0;
  let archivedMatches = 0;
  let nonStandard = src.nonStandard.length;
  const nonStandardSamples = src.nonStandard.slice(0, 3);
  for (const rec of src.records) {
    if (dstLines.has(rec.line)) {
      dedupe++; // 完全重复（含源内逐字重复）
      if (!activeLines.has(rec.line) && archivedLines.has(rec.line)) archivedMatches++;
      continue;
    }
    if (!rec.heading) {
      nonStandard++; // 无段归属：不猜段落，报告并保留在源根
      if (nonStandardSamples.length < 3) nonStandardSamples.push(rec.line);
      continue;
    }
    // 源内重复只对「可合并记录」计时：首条无段归属时不占用 key，后续有段记录仍应合并。
    const repeatedSourceKey = sourceKeys.has(rec.key);
    sourceKeys.add(rec.key);
    if (repeatedSourceKey) {
      sourceDuplicate++; // 源内同 key 不同值：首条胜出，不能误记成目标冲突
      if (nonStandardSamples.length < 3) nonStandardSamples.push(`源内重复 key: ${rec.line}`);
      continue;
    }
    if (dstKeys.has(rec.key)) {
      conflict++; // 同 key 不同值：目标（含已归档内容）优先
      if (!activeKeys.has(rec.key) && archivedKeys.has(rec.key)) archivedMatches++;
      continue;
    }
    const heading = resolveHeading(next, rec.heading);
    next = ensureHeadingPath(next, rec.path);
    const r = upsertRecord(next, heading, rec.key, rec.line);
    if (!r.changed) {
      nonStandard++;
      if (nonStandardSamples.length < 3) nonStandardSamples.push(rec.line);
      continue;
    }
    next = r.next;
    dstKeys.add(rec.key);
    dstLines.add(rec.line);
    merged++;
  }
  return { next, merged, conflict, dedupe, sourceDuplicate, archivedMatches, nonStandard, nonStandardSamples };
}

// 活跃文件之外，既有 .parked 与 archive/parked 分片也是目标记忆的一部分。
// 合并只读这些归档用于去重，绝不把已封顶条目重新灌回活跃文件。
function readTargetArchive(dstRoot, dstFile) {
  const chunks = [];
  const current = readTextIfFile(`${dstFile}.parked`);
  if (current !== null) chunks.push(current);
  const archiveDir = path.join(dstRoot, "archive", "parked");
  let names = [];
  try { names = fs.readdirSync(archiveDir); }
  catch (e) { if (e?.code !== "ENOENT") throw e; }
  const prefix = `${path.basename(dstFile)}.`;
  for (const name of names.sort()) {
    if (!name.startsWith(prefix) || !name.endsWith(".parked.md")) continue;
    const file = path.join(archiveDir, name);
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    const text = readTextIfFile(file);
    if (text !== null) chunks.push(text);
  }
  // 先前 merge 从其它源根保源复制的归档同样参与去重；不跟随 symlink。
  // 必须只取当前文件（project.md/corrections.md/environment.md）自己的归档：
  // 把 corrections.md 的记录当成 project.md 已有内容会造成跨文件静默漏合并。
  // 同时覆盖冲突副本 project.md.parked.1 与分片 project.md.<stamp>.parked.md。
  const base = path.basename(dstFile);
  const belongsToCurrent = (name) =>
    name === `${base}.parked` ||
    name.startsWith(`${base}.parked.`) ||
    (name.startsWith(`${base}.`) && name.endsWith(".parked.md"));
  const importedRoot = path.join(dstRoot, "archive", "imported");
  const readImported = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (e) { if (e?.code !== "ENOENT") throw e; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) readImported(file);
      else if (entry.isFile() && belongsToCurrent(entry.name)) {
        const text = readTextIfFile(file);
        if (text !== null) chunks.push(text);
      }
    }
  };
  readImported(importedRoot);
  return chunks.join("\n");
}

// 源根的 parked/分片归档也必须迁移。它们丢失了原 heading 信息时不能擅自归入 Facts；
// 采用保源复制到目标 archive/imported/<源根>/ 的方式完整迁移，后续合并据此去重。
function readSourceArchives(srcRoot) {
  const files = [];
  const add = (from, relative) => {
    if (!fs.statSync(from, { throwIfNoEntry: false })?.isFile()) return;
    const text = readTextIfFile(from);
    if (text === null) return;
    files.push({ from, relative, records: parseMemoryRecords(text).records.length });
  };
  for (const name of MERGE_FILES) add(path.join(srcRoot, `${name}.parked`), `${name}.parked`);
  const archiveDir = path.join(srcRoot, "archive", "parked");
  let names = [];
  try { names = fs.readdirSync(archiveDir); }
  catch (e) { if (e?.code !== "ENOENT") throw e; }
  for (const name of names.sort()) {
    if (!name.endsWith(".md")) continue;
    add(path.join(archiveDir, name), path.join("archive", "parked", name));
  }
  return files;
}

// 目标文件写入前的唯一备份：同目录 .mergebak-<时间戳>-<pid>（已存在则加序号，绝不覆盖）
function uniqueBackupPath(file, stamp, pid) {
  const base = `${file}.mergebak-${stamp}-${pid}`;
  let bak = base;
  for (let n = 1; fs.existsSync(bak); n++) bak = `${base}-${n}`;
  return bak;
}

function mergeMemoryRoots(srcArg, targetDir) {
  try {
    // 1) 源根校验：必须是绝对路径，且含 manifest.json + project.md
    if (!path.isAbsolute(String(srcArg ?? ""))) {
      console.error(`${TAG} FAIL: --merge 的源记忆根必须是绝对路径: ${srcArg}`);
      return 1;
    }
    const srcRoot = path.resolve(srcArg);
    let srcManifest;
    try {
      srcManifest = JSON.parse(fs.readFileSync(path.join(srcRoot, "manifest.json"), "utf8"));
    } catch {
      console.error(`${TAG} FAIL: 源根不是有效记忆根（缺少/损坏 manifest.json）: ${srcRoot}`);
      return 1;
    }
    if (!srcManifest || typeof srcManifest !== "object" || Array.isArray(srcManifest)) {
      console.error(`${TAG} FAIL: 源根 manifest.json 格式无效: ${srcRoot}`);
      return 1;
    }
    if (!fs.statSync(path.join(srcRoot, "project.md"), { throwIfNoEntry: false })?.isFile()) {
      console.error(`${TAG} FAIL: 源根缺少 project.md: ${srcRoot}`);
      return 1;
    }
    // 2) 目标仍按 canonical 精确定位
    const dstRoot = memoryRootFor(targetDir);
    if (!dstRoot) {
      console.error(`${TAG} FAIL: 未定位到 "${targetDir}" 的记忆根（原生记忆未启用，或 manifest 不含该路径）。`);
      return 1;
    }
    // 3) 源/目标不得相同（Windows 下大小写不敏感）
    const srcReal = fs.realpathSync.native(srcRoot);
    const dstReal = fs.realpathSync.native(dstRoot);
    const same = process.platform === "win32"
      ? srcReal.toLowerCase() === dstReal.toLowerCase()
      : srcReal === dstReal;
    if (same) {
      console.error(`${TAG} FAIL: 源记忆根与目标记忆根相同，拒绝合并: ${srcReal}`);
      return 1;
    }

    // sessions 也在写 markdown 前完成预检：源目录读错误、目标目录创建失败都必须先中止，
    // 避免出现“markdown 已合并、session 却失败但进程仍报成功”的部分提交。
    const srcSessions = path.join(srcRoot, "sessions");
    const dstSessions = path.join(dstRoot, "sessions", `merged-${path.basename(srcRoot)}`);
    const sessionFiles = [];
    const collectSessions = (dir, relative = "") => {
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (e) { if (e?.code !== "ENOENT") throw e; return; }
      for (const entry of entries) {
        const rel = relative ? path.join(relative, entry.name) : entry.name;
        const from = path.join(dir, entry.name);
        if (entry.isDirectory()) collectSessions(from, rel);
        else if (entry.isFile() && /\.md$/i.test(entry.name)) {
          sessionFiles.push({ from, to: path.join(dstSessions, rel) });
        }
      }
    };
    // 90 天前的会话已被 memory-bootstrap 移入 sessions/archive/<年份>/；必须递归迁移，
    // 不能只复制顶层活跃文件后让用户误以为全部会话都已转移。
    collectSessions(srcSessions);
    if (sessionFiles.length > 0) {
      try {
        for (const dir of new Set(sessionFiles.map((f) => path.dirname(f.to)))) {
          fs.mkdirSync(dir, { recursive: true });
        }
      } catch (e) {
        console.error(`${TAG} FAIL: 无法创建目标 sessions 目录 ${dstSessions}，未写入任何记忆文件：${e?.message ?? e}`);
        return 1;
      }
    }
    const sourceArchives = readSourceArchives(srcRoot).map((f) => ({
      ...f,
      to: path.join(dstRoot, "archive", "imported", path.basename(srcRoot), f.relative),
    }));
    try {
      for (const dir of new Set(sourceArchives.map((f) => path.dirname(f.to)))) {
        fs.mkdirSync(dir, { recursive: true });
      }
    } catch (e) {
      console.error(`${TAG} FAIL: 无法创建目标归档目录，未写入任何记忆文件：${e?.message ?? e}`);
      return 1;
    }

    // 4) 先在内存算出所有 next；任何文件计算失败都不写盘
    const plans = [];
    const stats = { merged: 0, conflict: 0, dedupe: 0, sourceDuplicate: 0, archivedMatches: 0, nonStandard: 0, nonStandardSamples: [] };
    let skippedFiles = 0;
    for (const name of MERGE_FILES) {
      const srcText = readTextIfFile(path.join(srcRoot, name));
      if (srcText === null) continue;
      const dstFile = path.join(dstRoot, name);
      const dstText = readTextIfFile(dstFile);
      if (dstText === null) {
        skippedFiles++;
        console.error(`${TAG} WARN: 目标缺少 ${name}，跳过该文件的记录合并（源内容保持不动）`);
        continue;
      }
      const r = mergeFileRecords(srcText, dstText, readTargetArchive(dstRoot, dstFile));
      stats.merged += r.merged;
      stats.conflict += r.conflict;
      stats.dedupe += r.dedupe;
      stats.sourceDuplicate += r.sourceDuplicate;
      stats.archivedMatches += r.archivedMatches;
      stats.nonStandard += r.nonStandard;
      for (const s of r.nonStandardSamples) {
        if (stats.nonStandardSamples.length < 5) stats.nonStandardSamples.push(`${name}: ${s}`);
      }
      if (r.next !== dstText) {
        // 与单条同步同口径：EOL 规范化 + 保证尾换行
        const next = r.next.replace(/\r?\n/g, "\n").replace(/\n+$/, "\n");
        plans.push({ file: dstFile, before: dstText, next });
      }
    }

    // 5) 写备份前先做全量 CAS 预检：目标在读取后被其它写者改过则整体中止，不用旧快照覆盖。
    for (const plan of plans) {
      if (readTextIfFile(plan.file) !== plan.before) {
        console.error(`${TAG} FAIL: 目标在合并期间已被其它写者修改，未写入任何文件：${plan.file}`);
        return 2;
      }
    }
    // 先写所有唯一备份；任一失败则清理已写备份、放弃全部目标写入
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backups = [];
    try {
      for (const plan of plans) {
        const bak = uniqueBackupPath(plan.file, stamp, process.pid);
        fs.writeFileSync(bak, plan.before, { encoding: "utf8", flag: "wx" });
        backups.push(bak);
      }
    } catch (e) {
      for (const b of backups) {
        try { fs.rmSync(b, { force: true }); } catch { /* 备份清理失败不阻断 */ }
      }
      console.error(`${TAG} FAIL: 目标备份失败，未写入任何记忆文件：${e?.message ?? e}`);
      return 1;
    }
    // 备份路径在写入及 session 阶段之前就输出：后续任何失败都能据此恢复。
    for (const b of backups) console.log(`${TAG} backup: ${b}`);

    // 6) 每个文件写前再检、写后回读。冲突时不盲目回滚（回滚同样可能覆盖别人的新写入），
    //    保留现场与全部备份并非零返回；普通 IO 失败只回滚仍等于本次写入内容的文件。
    const written = [];
    try {
      for (let i = 0; i < plans.length; i++) {
        const plan = plans[i];
        if (readTextIfFile(plan.file) !== plan.before) {
          const err = new Error(`目标并发修改：${plan.file}`);
          err.code = "ECONFLICT";
          throw err;
        }
        atomicWrite(plan.file, plan.next);
        written.push(i);
        if (readTextIfFile(plan.file) !== plan.next) {
          const err = new Error(`写后回读不一致（可能有并发写者）：${plan.file}`);
          err.code = "ECONFLICT";
          throw err;
        }
      }
    } catch (e) {
      if (e?.code === "ECONFLICT") {
        console.error(`${TAG} FAIL: ${e.message}；保留当前文件与全部备份，未盲目回滚（已写入 ${written.length}/${plans.length} 个文件）`);
        return 2;
      }
      for (const i of written) {
        try {
          if (readTextIfFile(plans[i].file) === plans[i].next) fs.copyFileSync(backups[i], plans[i].file);
        } catch { /* 当前内容已变化或回滚失败：保留备份，不覆盖并发修改 */ }
      }
      console.error(`${TAG} FAIL: 写入目标失败，仅在无并发变化时回滚；全部备份已保留：${e?.message ?? e}`);
      return 1;
    }

    // 7) 源 sessions/*.md → 目标 sessions/merged-<源folder>/，已存在则跳过（绝不覆盖）
    let sessionsCopied = 0;
    let sessionsSkipped = 0;
    let sessionsFailed = 0;
    for (const { from, to } of sessionFiles) {
      if (fs.existsSync(to)) { sessionsSkipped++; continue; }
      try {
        fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL); // 独占创建，杜绝覆盖
        sessionsCopied++;
      } catch (e) {
        if (e?.code === "EEXIST") sessionsSkipped++;
        else sessionsFailed++;
      }
    }

    // 源 parked/分片归档保源复制。目标同名同内容幂等跳过；同名不同内容使用 .1/.2
    // 保留双方，绝不覆盖，也不把丢失 heading 的记录误塞进活跃段落。
    let archivesCopied = 0;
    let archivesSkipped = 0;
    let archivesFailed = 0;
    for (const f of sourceArchives) {
      let dest = f.to;
      let done = false;
      for (let n = 0; n < 1000 && !done; n++) {
        if (n > 0) dest = `${f.to}.${n}`;
        if (fs.existsSync(dest)) {
          try {
            if (fs.readFileSync(dest).equals(fs.readFileSync(f.from))) {
              archivesSkipped++;
              done = true;
              continue;
            }
          } catch { /* 比较失败时按冲突处理，换唯一名保留双方 */ }
          continue;
        }
        try {
          fs.copyFileSync(f.from, dest, fs.constants.COPYFILE_EXCL);
          archivesCopied++;
          done = true;
        } catch (e) {
          if (e?.code !== "EEXIST") { archivesFailed++; done = true; }
        }
      }
      if (!done) archivesFailed++;
    }

    // 8) 计数输出（merged/backup/conflict 为必备字段）
    console.log(
      `${TAG} merged=${stats.merged} backup=${backups.length} conflict=${stats.conflict} ` +
      `dedupe=${stats.dedupe} sourceDuplicate=${stats.sourceDuplicate} archived=${stats.archivedMatches} nonStandard=${stats.nonStandard} ` +
      `skippedFiles=${skippedFiles} sourceArchiveFiles=${sourceArchives.length} ` +
      `archivesCopied=${archivesCopied} archivesSkipped=${archivesSkipped}` +
      (archivesFailed > 0 ? ` archivesFailed=${archivesFailed}` : "") +
      ` sessionsCopied=${sessionsCopied} sessionsSkipped=${sessionsSkipped}` +
      (sessionsFailed > 0 ? ` sessionsFailed=${sessionsFailed}` : "")
    );
    console.log(`${TAG} source=${srcRoot} (只读未改) -> target=${dstRoot}`);
    if (stats.sourceDuplicate > 0) {
      console.log(`${TAG} WARN: ${stats.sourceDuplicate} 条源内同 key 不同值记录未合并（首条优先，源根保留，不与目标冲突混计）`);
    }
    if (stats.nonStandard > 0) {
      console.log(`${TAG} WARN: ${stats.nonStandard} 条非标准/无段归属记录未合并（源根原样保留，未静默丢弃）`);
      for (const s of stats.nonStandardSamples) console.log(`${TAG}   非标准行示例: ${s.slice(0, 160)}`);
    }
    if (sessionsFailed > 0 || archivesFailed > 0 || skippedFiles > 0) {
      const parts = [];
      if (skippedFiles > 0) parts.push(`${skippedFiles} 个目标记忆文件缺失`);
      if (sessionsFailed > 0) parts.push(`${sessionsFailed} 个 session 复制失败`);
      if (archivesFailed > 0) parts.push(`${archivesFailed} 个 parked 归档复制失败`);
      console.error(`${TAG} FAIL: 合并未完整完成（${parts.join("；")}）；markdown 已写入（若有变更），备份与已完成部分见上，源根保持原样`);
      return 2;
    }
    if (plans.length === 0 && skippedFiles === 0) {
      console.log(`${TAG} 目标三份记忆文件均无需变更`);
    }
    return 0;
  } catch (e) {
    console.error(`${TAG} FAIL: merge 异常：${e?.message ?? e}`);
    return 1;
  }
}

function status() {
  const memRoot = path.join(dataDir(), "memory");
  if (!fs.existsSync(memRoot)) {
    console.log(`${TAG} no memory root at ${memRoot}（尚未启用任何项目）`);
    return;
  }
  const rows = fs
    .readdirSync(memRoot)
    .filter((d) => fs.statSync(path.join(memRoot, d)).isDirectory())
    .map((d) => {
      const root = path.join(memRoot, d);
      let canonical = "";
      try {
        canonical = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8")).canonical;
      } catch {}
      // 孤儿根检测：canonical 指向的目录已不在盘上（项目目录改名/移动/删除），
      // 该根沉淀的记录检索不到——改名搁浅根会持续吞记忆（2026-09-26 实证）
      const onDisk = canonical ? fs.existsSync(canonical) : false;
      let records = 0;
      try {
        const md = fs.readFileSync(path.join(root, "project.md"), "utf8");
        records = (md.match(/^- /gm) || []).length;
      } catch {}
      // 最近写入时间：三份记忆文件 mtime 的最大值（无文件为空——空根/损坏根一眼可辨）
      let lastWrite = "";
      try {
        lastWrite = new Date(
          Math.max(
            ...["project.md", "corrections.md", "environment.md"].map((f) => {
              try {
                return fs.statSync(path.join(root, f)).mtimeMs;
              } catch {
                return 0;
              }
            })
          )
        )
          .toISOString()
          .slice(0, 16)
          .replace("T", " ");
      } catch {}
      return { folder: d, onDisk, records, lastWrite, canonical: onDisk ? canonical : `${canonical}  <- ORPHANED` };
    })
    .sort((a, b) => Number(a.onDisk) - Number(b.onDisk)); // 孤儿根排最前，体检时第一眼可见
  console.table(rows);
  const orphans = rows.filter((r) => !r.onDisk);
  if (orphans.length) {
    console.log(`${TAG} WARN: ${orphans.length} 个孤儿记忆根（canonical 目录不在盘上，其记录已不可检索）:`);
    for (const o of orphans) console.log(`  - ${o.folder} -> ${o.canonical.replace("  <- ORPHANED", "")}`);
    console.log(`  处置：项目改名/移动后，用 --merge 保源合并进新目录的记忆根（同 key 目标优先），旧根保留作备份。`);
    console.log(`  示例：node memory-sync.mjs --merge <源记忆根绝对路径> <新目标项目目录>`);
  }
}

const args = process.argv.slice(2);
if (args[0] === "--merge") {
  const mergeArgs = args.slice(1);
  if (mergeArgs.length !== 2) {
    console.error(`${TAG} FAIL: --merge 需要且仅需两个参数：<源记忆根绝对路径> <目标项目目录>`);
    process.exit(1);
  }
  process.exit(mergeMemoryRoots(mergeArgs[0], mergeArgs[1]));
}
if (args.length < 4) {
  console.log(`用法: node memory-sync.mjs <目标项目根> <kind> <key> <text...>
  kind: ${Object.keys(KINDS).join(" | ")}
  把一条记忆定向同步到目标项目的记忆根（同 key 原位更新，幂等，原子写）。
  目标项目记忆未启用时报错退出（先跑 /memory-setup 启用）。

  node memory-sync.mjs --merge <源记忆根绝对路径> <目标项目目录>
  显式保源合并（源根只读不改）：合并 project.md/corrections.md/environment.md 的
  「- key :: value」记录；同 key 冲突以目标为准，源独有记录追加到对应 heading，
  完全重复去重；目标写前在同目录留唯一 .mergebak-* 备份并原子写；
  源 sessions/*.md 复制到目标 sessions/merged-<源folder>/（绝不覆盖）；
  源 .parked 与 archive/parked/ 复制到目标 archive/imported/<源根>/（同名不同内容加后缀）。
  输出 merged/backup/conflict/skippedFiles/sourceArchiveFiles 等计数；
  目标文件缺失、读取或复制失败返回非零，非标准行只报告、不静默丢。
无参: 列出全部记忆根体检表（只读，不会自动合并）`);
  if (args.length === 0) status();
  process.exit(args.length === 0 ? 0 : 1);
}

const [targetDir, kind, key, ...rest] = args;
const spec = KINDS[kind];
if (!spec) {
  console.error(`${TAG} FAIL: 未知 kind "${kind}"（可选: ${Object.keys(KINDS).join(" | ")}）`);
  process.exit(1);
}
const body = oneline(rest.join(" "));
if (!key || !body) {
  console.error(`${TAG} FAIL: key 与 text 均不能为空`);
  process.exit(1);
}

const root = memoryRootFor(targetDir);
if (!root) {
  console.error(`${TAG} FAIL: 未定位到 "${targetDir}" 的记忆根（原生记忆未启用，或 manifest 不含该路径）。
  启用方式（二选一）：
  ① 在目标项目会话里跑 /memory-setup；
  ② 免切项目，直接在本会话执行: node ~/.config/kilo/scripts/memory-enable.mjs <目标项目根>`);
  process.exit(1);
}

const file = path.join(root, spec.file);
if (!fs.existsSync(file)) {
  console.error(`${TAG} FAIL: 记忆文件缺失 ${file}（布局不完整，先跑 /memory-setup 修复）`);
  process.exit(1);
}

const date = new Date().toISOString().slice(0, 10);
const stamp = `（synced ${date}）`;
const line = `- ${key} :: ${body}${body.includes(stamp) ? "" : stamp}`;
const md = fs.readFileSync(file, "utf8");
const { next, changed } = upsertRecord(md, spec.heading, key, line);
if (!changed) {
  console.log(`${TAG} 已是最新，零改动: ${key} -> ${spec.file} 的 ${spec.heading}`);
  process.exit(0);
}
// EOL/尾换行规范化：防目标文件无尾换行或连续空行导致重组后格式破坏（反向审查低危项加固）
const out = `${next.replace(/\r?\n/g, "\n").replace(/\n+$/, "\n")}`;
// 单条同步与 --merge 同口径 CAS：读取后被其它写者改过则中止，避免用旧快照覆盖
if (fs.readFileSync(file, "utf8") !== md) {
  console.error(`${TAG} FAIL: 目标在同步期间已被其它写者修改，未写入：${file}`);
  process.exit(2);
}
atomicWrite(file, out);
if (fs.readFileSync(file, "utf8") !== out) {
  console.error(`${TAG} FAIL: 写后回读不一致（可能有并发写者）：${file}`);
  process.exit(2);
}
console.log(`${TAG} synced: ${key} -> ${root} 的 ${spec.file} ${spec.heading}`);