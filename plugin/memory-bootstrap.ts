// 记忆自举：git 项目首次使用时自动启用原生记忆（kilo_memory_* 工具族 + 自动注入）。
// 背景（7.6.2 二进制实证）：原生记忆默认 enabled:false，工具按前缀 kilo_memory_ 过滤隐藏；
// 官方启用通道是 TUI /memory 或 HTTP POST /memory/enable，但都没有自动化入口——
// 本插件在 session.created 时直接按官方布局落盘 scaffold（算法已与 /memory/enable 产物逐字节比对）。
// 存储布局：<dataDir>/memory/<basename>-<sha1(realpath(canonical))[:12]>/，worktree 归并主仓共享记忆。
// 安全边界：只在 state.json 不存在时创建（create-if-missing），绝不修改/覆盖已有记忆状态；
// 仅对 git 仓库根生效，非 git 目录留给 /memory-setup 显式启用。
// 职责边界（2026-10-11 记忆核心闭环改造）：全局经验层（GLOBAL-NOTES.md）移交 memory-store
// 插件编译管理（无界 store + 评分编译快照）——本插件只管项目记忆封顶与自举，
// 双方都写 GLOBAL-NOTES.md 会互相覆盖打架，故此处的模板自愈/4KB 封顶已整体移除。

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../lib/hx-client";

const TAG = "[memory-bootstrap]";

// 与官方 /memory/enable 写出的 state.json 逐字段一致（limits 缺省由 Kilo readState 补默认）
const STATE_ENABLED = `{
  "version": 1,
  "enabled": true,
  "scope": "project",
  "autoInject": true,
  "autoConsolidate": true,
  "verbose": false,
  "capture": {
    "mode": "selective",
    "turnClose": true,
    "explicit": true,
    "maxOpsPerRun": 16,
    "minIntervalMs": 300000,
    "timeoutMs": 30000
  },
  "stats": {
    "lastInjectedAt": null,
    "lastInjectedBytes": 0,
    "lastInjectedTokens": 0,
    "lastInjectedSessionID": null,
    "lastTypedConsolidationAt": null,
    "lastSessionSavedAt": null,
    "lastConsolidatedMessageID": null,
    "lastConsolidationCost": 0,
    "lastConsolidationTokens": 0,
    "lastOperationCount": 0,
    "lastRecallAt": null,
    "lastRecallCount": 0,
    "lastRecallSessionID": null
  }
}
`;

// 数据目录统一取 hx-client 共享常量 DATA_DIR（XDG_DATA_HOME 优先，与 kilo.db/auth.json 同根）

function safeName(name) {
  const s = name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return s || "project";
}

// canonical 根解析：向上找 .git；.git 是文件（worktree/submodule）时经 gitdir 回主仓根。
// 与 Kilo 内置身份函数同构（实测 culture-applet 的 worktree 与主仓得到同一记忆根）。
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
          // gitdir 形如 <mainRoot>/.git/worktrees/<name>
          const mainGitDir = path.dirname(path.dirname(gitdir));
          return fs.realpathSync.native(path.dirname(mainGitDir));
        }
        return cur;
      }
      const parent = path.dirname(cur);
      if (parent === cur) return null; // 文件系统根兜底（盘符根/UNC 根），天然终止无层数上限
      cur = parent;
    }
  } catch {
    // 路径不可达等异常：静默跳过，绝不影响宿主进程
  }
  return null;
}

function writeIfAbsent(file, content) {
  if (!fs.existsSync(file)) fs.writeFileSync(file, content, "utf8");
}

// 原子写（tmp+rename）：写临时文件成功后才替换目标，覆盖失败不会截断原文件。
// Windows 的 rename 覆盖已有文件是原子替换（MoveFileExW+REPLACE_EXISTING）。
function writeFileAtomic(file, content) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmp, content, "utf8");
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 临时文件清理失败不阻断 */ }
    throw e;
  }
}

// ── 项目记忆封顶（2026-10-08 根治：autoinject 静态内容无限膨胀）────────────────
// 背景：每会话 autoInject=true 把项目记忆 <root>/{project.md,corrections.md,environment.md,index.kmem}
// 全量塞进 system prompt。实测 14 天无封顶：project.md 涨到 277KB / corrections.md 47KB，
// 单会话静态注入总量 342KB（≈85k token），每步都全量重传上游网关，正反馈使越用越卡。
// 范本：旧 GLOBAL-NOTES 4KB 封顶 + parked 归档 + capbak-单次保留（2026-09-15 起；
// 该机制已于 2026-10-11 由 memory-store 编译取代，此处沿用其旁路裁剪策略）。
// 本节把同一套机制应用到项目记忆 4 个文件 —— 旁路访问路径（kilo 走 4 个文件本体，不是
// project.md 头部解析），故策略比 GLOBAL-NOTES 简单：按「文件大小」直接裁，超限全量进 parked。
// 2026-12-11 无损化：活跃注入量仍有上限（≤24KB），但历史内容不再删除——
//   · .parked 超 256KB 时，较旧的一段移入 <记忆根>/archive/parked/ 的唯一时间戳文件；
//   · 超 90 天的 sessions/*.md 移入 sessions/archive/<年份>/（独占创建，重名加后缀，绝不覆盖）；
//   · 归档顺序严格「先写归档成功、再动源」，失败只跳过归档，绝不产生丢数据窗口。
const PROJECT_FILE_CAP_BYTES = 32 * 1024;       // 32KB/文件：远超正常项目记忆承载量
const PROJECT_TARGET_BYTES = 24 * 1024;        // 封顶时裁到 ≤24KB，给接下来几轮留余量
const PARKED_KEEP_BYTES = 256 * 1024;          // .parked 活跃上限（超出的旧段无损归档）
const SESSION_ARCHIVE_DAYS = 90;               // sessions/<会话>.md 归档窗（移入 archive/）
const PROJECT_FILES = ["project.md", "corrections.md", "environment.md", "index.kmem"];

function projectRoot() {
  // 部署在 <configRoot>/plugin/ 下，配置根 = 上一级
  const configRoot = path.dirname(import.meta.dir);
  return path.join(configRoot);
}

function enforceProjectMemoryCap() {
  // 1) 列举所有项目记忆根（layout: <DATA_DIR>/memory/<basename>-<sha1[:12]>/）
  //    DATA_DIR 的同源取法：DATA_DIR 在文件顶部 const 定义（与 hx-client 同源）；
  //    此处只需"哪几个文件夹的 4 个 md/kn 文件超了"，遍历主工作目录的 4 个文件足够——
  //    每会话仅在 MemoryBootstrapImpl 初始化时被调用一次，开销可忽略。
  // 2) never-throw 约定：封顶失败绝不能影响宿主与记忆自举主流程；但失败必须可观测，
  //    且单个记忆根的权限/磁盘异常不能中止其余全部根的封顶（否则记忆持续膨胀无日志）。
  let folders: string[] = [];
  try {
    folders = fs.readdirSync(path.join(DATA_DIR, "memory"));
  } catch (e) {
    // 新机器首次启动时 memory/ 尚不存在（bootstrap 随后创建）：ENOENT 是正常空态，
    // 不能每会话刷一条错误日志；其它权限/IO 异常才可观测。
    if ((e as { code?: string })?.code !== "ENOENT") {
      console.error(`${TAG} 无法枚举记忆根，跳过本轮封顶：${e?.message ?? e}`);
    }
    return;
  }
  for (const folderName of folders) {
    const root = path.join(DATA_DIR, "memory", folderName);
    try {
      if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) continue;
      for (const fname of PROJECT_FILES) {
        const file = path.join(root, fname);
        let st;
        try { st = fs.statSync(file); } catch { continue; }
        if (st.size <= PROJECT_FILE_CAP_BYTES) continue;
        try {
          const { trimmed, parkedPath, bak } = capOneProjectFile(file, st.size);
          if (trimmed) {
            console.error(`${TAG} project-memory 超 ${PROJECT_FILE_CAP_BYTES}B 封顶：${file.replace(DATA_DIR + path.sep, "")} ${st.size}B→${fs.statSync(file).size}B，parked → ${parkedPath.replace(DATA_DIR + path.sep, "")}，备份 ${path.basename(bak)}`);
          }
        } catch (e) {
          console.error(`${TAG} 单文件封顶失败（保留原文件，继续其它文件）：${file}：${e?.message ?? e}`);
        }
      }
      // sessions/<时间戳>_<sessionID>_id_<hash>.md：每会话落一个（2026-10-08 二轮查漏：
      // 实测 92 文件/362KB 且只增不减）。按 mtime 把超龄文件无损移入 sessions/archive/<年份>/，
      // 不再删除——会话存档也是历史内容的一部分（2026-12-11 无损化）。
      pruneSessionArchive(root);
    } catch (e) {
      console.error(`${TAG} 单记忆根处理失败（继续其它根）：${root}：${e?.message ?? e}`);
    }
  }
}

// sessions/ 存档归档（2026-10-08 二轮查漏；2026-12-11 无损化）：
// sessions/*.md 每会话一个、只增不减。超 SESSION_ARCHIVE_DAYS 的文件移入
// sessions/archive/<mtime 年份>/，文件名与内容原样保留；重名时追加 .1/.2 后缀，绝不覆盖。
// 窗口内文件与非 .md 文件不动；归档失败只保留原处，不删除、不阻断主流程。
function pruneSessionArchive(root) {
  try {
    const dir = path.join(root, "sessions");
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
    const cutoff = Date.now() - SESSION_ARCHIVE_DAYS * 86400_000;
    let moved = 0;
    let kept = 0;
    let deduped = 0;
    for (const name of fs.readdirSync(dir)) {
      if (name === "archive") continue;                     // 归档目录自身不参与
      const p = path.join(dir, name);
      let st;
      try { st = fs.lstatSync(p); } catch { continue; }
      if (!st.isFile()) continue;                           // symlink/目录跳过
      if (!/\.md$/.test(name)) continue;                     // 只归档 .md 存档
      if (st.mtimeMs >= cutoff) continue;                    // 窗口内不动
      const adir = path.join(dir, "archive", String(new Date(st.mtimeMs).getFullYear()));
      try {
        fs.mkdirSync(adir, { recursive: true });
        const { dest, duplicate } = sessionArchiveDestination(adir, name, p);
        if (duplicate) {
          // 上次 copy 成功但删源失败：同内容已在归档，直接清理重复源，不再制造 .1/.2。
          try { fs.rmSync(p, { force: true }); deduped++; } catch { kept++; }
          continue;
        }
        // COPYFILE_EXCL 是原子“不存在才创建”：即使另一个 Kilo 进程在选定路径后
        // 抢先写入同名归档，也只会失败并保留源文件，不会像 rename 那样覆盖对方内容。
        fs.copyFileSync(p, dest, fs.constants.COPYFILE_EXCL);
        try { fs.rmSync(p, { force: true }); moved++; }
        catch { kept++; } // copy 已成功但源仍在：下轮按同内容去重，不再复制新副本
      } catch {
        kept++;
      }
    }
    if (moved > 0 || kept > 0 || deduped > 0) {
      console.error(
        `${TAG} sessions/ 存档归档：${moved} 个超 ${SESSION_ARCHIVE_DAYS} 天文件已无损移至 sessions/archive/<年份>/` +
        (deduped > 0 ? `，${deduped} 个同内容重复源已去重` : "") +
        (kept > 0 ? `，${kept} 个归档/删源失败保留原处` : "") +
        `（${root.replace(DATA_DIR + path.sep, "")}）`
      );
    }
  } catch { /* 归档失败不影响主流程 */ }
}

// 同目录唯一归档路径：已有同内容文件时返回 duplicate=true，供调用方清理重复源；
// 否则追加 .1/.2…，配合 COPYFILE_EXCL 保证并发下也绝不覆盖。
function sessionArchiveDestination(dir, name, sourceFile) {
  const source = fs.readFileSync(sourceFile);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 0; n < 1000; n++) {
    const dest = path.join(dir, n === 0 ? name : `${stem}.${n}${ext}`);
    if (!fs.existsSync(dest)) return { dest, duplicate: false };
    try {
      if (fs.statSync(dest).isFile() && fs.readFileSync(dest).equals(source)) return { dest, duplicate: true };
    } catch { /* 无法比较的既有文件不覆盖，尝试下一个名字 */ }
  }
  throw new Error("session archive filename collision limit exceeded");
}

function capOneProjectFile(file, currentSize) {
  // ① 备份原文件（.capbak-<yyyymmdd> 只留最近 1 份，独立于 .bak-<yyyymmdd> 命名，不覆盖）
  const dir = path.dirname(file);
  const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const bak = path.join(dir, `${path.basename(file)}.capbak-${ymd}`);
  fs.copyFileSync(file, bak);
  for (const b of fs.readdirSync(dir).filter((f) => f.startsWith(path.basename(file) + ".capbak-")).sort().slice(0, -1)) {
    try { fs.rmSync(path.join(dir, b), { force: true }); } catch { /* 旧备份清理失败不阻断 */ }
  }
  // ② 裁到 ≤ PROJECT_TARGET_BYTES
  //    ⚠️ 2026-10-08 修正（本轮自查发现的自身缺陷）：初版按「第一个段头之前的算 header、
  //    其余整段 pop」实现——结果把 ## Decisions/## Constraints/## Open Questions 三个段
  //    **连同标题整段裁走**（实测 project.md 只剩 ## Facts；而 ## Open Questions 是
  //    quality-gate persistResidualFixup 的写入锚点，段没了会破坏后续写入）。
  //    正确语义：**段标题是结构、永不删**；只从「最旧」开始删条目行（'- ' 开头）。
  //    条目按追加序 = 时间序，故从文件顶部向下删 = 删最旧、保最新。
  let text2 = fs.readFileSync(file, "utf8");
  const nl2 = text2.includes("\r\n") ? "\r\n" : "\n";
  const lines2 = text2.split(/\r?\n/);
  const isEntry = (l) => /^\s*-\s/.test(l);                 // 条目行
  let bytes2 = Buffer.byteLength(text2, "utf8");
  const parked = [];
  // 从文件顶（最旧）向下扫，删条目行；标题行、空行、注释行一律保留
  for (let i = 0; i < lines2.length && bytes2 > PROJECT_TARGET_BYTES; i++) {
    if (!isEntry(lines2[i])) continue;
    const lb = Buffer.byteLength(lines2[i], "utf8") + nl2.length;
    bytes2 -= lb;
    parked.push(lines2[i]);
    lines2[i] = null; // 标记删除
  }
  const trimmedText = lines2.filter((l) => l !== null).join(nl2);
  // ③ 无 parked 视为不动（结构异常/无可删条目）—— 但有 capbak，原始内容已留底
  if (parked.length === 0) {
    if (currentSize > PROJECT_FILE_CAP_BYTES) {
      console.error(`${TAG} project-memory 超 ${PROJECT_FILE_CAP_BYTES}B 但无可裁剪条目，保留原文件：${file}`);
    }
    return { trimmed: false, parkedPath: "", bak };
  }
  // ④ parked 归档（按 `<!-- parked ... -->` 块，与 GLOBAL-NOTES 风格一致）
  //    parked 自身仍封顶，防止它成为下一个无限增长源；但 2026-12-11 起不再「旧项丢弃」：
  //    超出 PARKED_KEEP_BYTES 时，把较旧的一段整体移入 <记忆根>/archive/parked/ 的唯一
  //    时间戳文件，当前 .parked 只保留最新一块。顺序严格「归档写成功 → 才覆盖 .parked」，
  //    归档失败则整体保留 combined（宁可暂时变大，也绝不丢内容）。capbak 仍是完整兜底。
  const parkedPath = file + ".parked";
  const note = `<!-- parked ${new Date().toISOString().slice(0, 10)} —— 超 ${PROJECT_FILE_CAP_BYTES}B 封顶裁出（2026-10-08 根治：autoinject 静态膨胀），内容无损仅不再注入 -->`;
  const parkedBlock = nl2 + note + nl2 + parked.join(nl2) + nl2;
  let archived = "";
  let parkedSettled = true;
  let previousParked: string | null = null;
  // 并发写者（另一 Kilo 进程/会话原生沉淀）可能在读取后追加记录。封顶是读-改-写，
  // 写回前必须确认活跃文件仍是快照：否则旧快照会覆盖并发新增行。CAS 失败就放弃本轮。
  const activeUnchanged = () => {
    try { return fs.readFileSync(file, "utf8") === text2; } catch { return false; }
  };
  if (!activeUnchanged()) {
    console.error(`${TAG} 活跃记忆在封顶期间被并发修改，放弃本轮裁剪：${file}`);
    return { trimmed: false, parkedPath: "", bak };
  }
  try {
    previousParked = fs.existsSync(parkedPath) ? fs.readFileSync(parkedPath, "utf8") : "";
    const combined = previousParked + parkedBlock;
    const combinedBuf = Buffer.from(combined, "utf8");
    if (combinedBuf.length > PARKED_KEEP_BYTES) {
      // 只保留最新一块：从尾部按「字节」回退，并对齐到行边界，避免切碎多字节字符/单行。
      const nlBuf = Buffer.from(nl2, "utf8");
      let cutBytes = combinedBuf.length - PARKED_KEEP_BYTES;
      let idx = combinedBuf.indexOf(nlBuf, cutBytes);
      if (idx >= 0 && idx + nlBuf.length >= combinedBuf.length) idx = -1; // 尾部单行：改为向前找
      if (idx < 0) idx = combinedBuf.lastIndexOf(nlBuf, cutBytes);         // 宁可多留，不切行
      cutBytes = idx >= 0 ? idx + nlBuf.length : -1;
      if (cutBytes > 0 && cutBytes < combinedBuf.length) {
        const tail = combinedBuf.subarray(cutBytes).toString("utf8");
        try {
          const older = combinedBuf.subarray(0, cutBytes).toString("utf8");
          archived = archiveParkedChunk(dir, path.basename(file), older);
          // 只有归档文件完整写成功后才覆盖 .parked —— 不存在「先删源再写归档」窗口；
          // 覆盖本身走原子写，即使 rename 前失败也保留原 .parked 不变。
          const header = `<!-- 已保留最新 ${PARKED_KEEP_BYTES}B；更早内容已无损归档 archive/parked/${path.basename(archived)} -->${nl2}`;
          writeFileAtomic(parkedPath, header + tail);
        } catch (e) {
          // 归档写失败：整体保留 combined（.parked 暂时变大），裁出内容绝不只留在会被
          // 下一次封顶覆盖的 .capbak 里；同时必须可观测，不能静默无限增长。
          console.error(`${TAG} parked 分片归档失败，完整 parked 保留（活跃注入仍封顶）：${file}：${e?.message ?? e}`);
          archived = "";
          writeFileAtomic(parkedPath, combined);
        }
      } else {
        // 找不到可用行边界（如整块单行）：保持原样，不截断、不丢弃
        writeFileAtomic(parkedPath, combined);
      }
    } else {
      writeFileAtomic(parkedPath, combined);
    }
  } catch (e) {
    // .parked 本身都没写成功：此时裁剪活跃文件会把裁出内容只留在 .capbak（下次封顶即被
    // 覆盖）——放弃本轮裁剪，宁可活跃文件暂时偏大，也绝不丢内容；日志暴露持续膨胀原因。
    console.error(`${TAG} parked 写入失败，本轮放弃裁剪并保留活跃原文件：${file}：${e?.message ?? e}`);
    parkedSettled = false;
  }
  // ⑤ 原子写回裁剪版：capbak + parked 已先落盘，再替换活跃文件，任何失败都保留原文件。
  if (!parkedSettled) return { trimmed: false, parkedPath: "", bak };
  if (!activeUnchanged()) {
    // parked 已追加本次裁出块，但活跃文件仍完整；回滚 parked 防止下次封顶重复追加。
    // 若回滚也失败只记录日志——内容仍在，不会为保性能而覆盖并发新行。
    if (previousParked !== null) {
      try { writeFileAtomic(parkedPath, previousParked); }
      catch (e) { console.error(`${TAG} 并发中止后 parked 回滚失败（可能重复但不丢内容）：${file}：${e?.message ?? e}`); }
    }
    console.error(`${TAG} 活跃记忆在写回前被并发修改，放弃本轮裁剪（已尝试回滚 parked）：${file}`);
    return { trimmed: false, parkedPath, bak, archived };
  }
  writeFileAtomic(file, trimmedText.endsWith(nl2) ? trimmedText : trimmedText + nl2);
  return { trimmed: true, parkedPath, bak, archived };
}

// 无损归档 .parked 旧段：<记忆根>/archive/parked/<文件名>.<ISO时间戳>[-n].parked.md。
// 用 wx 独占创建，天然不覆盖任何已有归档；写入失败会清理半成品并把异常抛给调用方，
// 后者据此放弃覆盖 .parked（源内容因此始终完好）。
function archiveParkedChunk(rootDir, baseName, text) {
  const archiveDir = path.join(rootDir, "archive", "parked");
  fs.mkdirSync(archiveDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const safeBase = safeName(baseName) || "parked";
  for (let n = 0; n < 1000; n++) {
    const dest = path.join(archiveDir, `${safeBase}.${stamp}${n > 0 ? `-${n}` : ""}.parked.md`);
    try {
      fs.writeFileSync(dest, text, { encoding: "utf8", flag: "wx" });
      return dest;
    } catch (e) {
      if (e?.code === "EEXIST") continue; // 同一毫秒并发：换后缀重试
      try { fs.rmSync(dest, { force: true }); } catch { /* 半成品清理失败不阻断 */ }
      throw e;
    }
  }
  throw new Error("parked archive filename collision limit exceeded");
}

function bootstrap(dir) {
  const canonical = canonicalRoot(dir);
  if (!canonical) return false;
  const display = safeName(path.basename(canonical));
  const folder = `${display}-${createHash("sha1").update(canonical).digest("hex").slice(0, 12)}`;
  const root = path.join(DATA_DIR, "memory", folder);
  if (fs.existsSync(path.join(root, "state.json"))) return false;
  fs.mkdirSync(path.join(root, "sessions"), { recursive: true });
  writeIfAbsent(path.join(root, ".gitignore"), "*\n!.gitignore\n");
  writeIfAbsent(
    path.join(root, "manifest.json"),
    JSON.stringify(
      { kind: "kilo-memory", version: 1, display, canonical, folder, createdAt: new Date().toISOString() },
      null,
      2
    ) + "\n"
  );
  writeIfAbsent(
    path.join(root, "project.md"),
    "# Project Memory\n\n## Facts\n\n## Decisions\n\n## Constraints\n\n## Open Questions\n"
  );
  writeIfAbsent(path.join(root, "environment.md"), "# Environment Memory\n\n## Commands\n\n## Paths\n\n## Tooling\n");
  writeIfAbsent(path.join(root, "corrections.md"), "# Corrective Memory\n\n## Corrections\n");
  writeIfAbsent(path.join(root, "index.kmem"), "");
  fs.writeFileSync(path.join(root, "state.json"), STATE_ENABLED, "utf8");
  console.error(`${TAG} native memory enabled: ${canonical} -> ${root}`);
  return true;
}

const MemoryBootstrapImpl = async ({ directory }) => {
  // 进程启动时覆盖主工作区；其余目录（Agent Manager worktree 等）由 session.created 事件覆盖
  try {
    enforceProjectMemoryCap(); // 项目记忆封顶（防 system prompt 无限膨胀）
    if (directory) bootstrap(directory);
  } catch (e) {
    console.error(TAG, "init failed:", e);
  }
  return {
    event: async (input) => {
      try {
        const ev = input?.event;
        if (!ev || ev.type !== "session.created") return;
        enforceProjectMemoryCap(); // 复检（项目记忆封顶与上面同管 line）
        const dir = ev.properties?.info?.directory;
        if (dir) bootstrap(dir);
      } catch {
        // 自举失败不影响会话；下次 session.created 会重试（幂等）
      }
    },
  };
};

// never-throw 包装（爆炸半径收口，2026-09-22）：工厂抛错 → Kilo 插件注册表留洞 →
// config hook 级联 → provider 列表全挂 → 模型选择器空。工厂期异常只禁用本插件。
export const MemoryBootstrap = async (ctx = {}) => {
  try {
    return await MemoryBootstrapImpl(ctx);
  } catch (e) {
    console.error(TAG, "init failed (插件已降级禁用，provider 不受影响):", e?.message ?? e);
    return {};
  }
};

// Kilo vE2 契约同 quality-gate/dual-review：工具函数经 _export 命名空间暴露给离线测试
// （scripts/test-memory-bootstrap.mjs）——对象无 server 属性，kE2 跳过，绝不会被当工厂调用。
export const _export = {
  // 2026-10-08 增：项目记忆封顶（离线测试要断言）
  capOneProjectFile, PROJECT_FILE_CAP_BYTES, PROJECT_TARGET_BYTES, PROJECT_FILES,
  // 2026-10-08 二轮查漏：.parked 自身封顶 + sessions/ 存档回收
  pruneSessionArchive, PARKED_KEEP_BYTES, SESSION_ARCHIVE_DAYS,
};
