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

// 新项目默认骨架（create-if-missing，绝不改已有根）：开启记忆与显式 save/remember 及注入，
// 但默认关闭 turnClose 自动会话摘要与 autoConsolidate 自动整合——2026-12-24 MoA 实测：
// 后台整合非流式请求 14k–20k 字输入与前台争抢同一 10 并发账号，p50 6.2s/p90 14.1s，且常 15k token
// 后 lastOperationCount=0。保留 enabled/autoInject/capture.explicit 不牺牲跨会话质量（手动显式沉淀仍可用）。
const STATE_ENABLED = `{
  "version": 1,
  "enabled": true,
  "scope": "project",
  "autoInject": true,
  "autoConsolidate": false,
  "verbose": false,
  "capture": {
    "mode": "selective",
    "turnClose": false,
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

// 宿主记忆根 display 前缀（7.10.0 kilo.exe rF.identity 内 yN.safe(basename, {max:96, fallback:"project"})）
// 逐字同口径：NFKC + Unicode 字母数字（\p{L}\p{N}）保留下划线/点/连字符 + 96 字符上限。
// 实测真实根 kilo_config-9f7cd769c592 即下划线命名；旧 safeName（ASCII/“-”/40）在中文/空格/超长目录名
// 会拼出宿主从不读写的孤儿文件夹名，导致兜底与自举落空。safeName 仍保留给 .parked 归档文件名使用。
function memoryDisplayName(name) {
  try {
    return (
      String(name ?? "")
        .normalize("NFKC")
        .replace(/[^\p{L}\p{N}_.-]+/gu, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 96) || "project"
    );
  } catch {
    return "project";
  }
}

// 统一 realpath 口径：Windows 下非 native fs.realpathSync 保留输入大小写（如 e:\ai\...），
// realpathSync.native 返回磁盘真实大小写（E:\AI\...）。sha1(canonical) 对大小写敏感，两者混用会让
// bootstrap 建出的记忆根与 resolveMemoryRootDir/recall 定位到的目录不一致。统一用 native（磁盘真实大小写），
// 与 manifest.json 的 canonical 字段同源；path.resolve 兜底相对路径与异常输入。
function realpathCanonical(p) {
  const r = path.resolve(p);
  try { return fs.realpathSync.native(r); } catch { return r; }
}

// canonical 根解析：向上找 .git；.git 是文件（worktree/submodule）时经 gitdir 回主仓根。
// 与 Kilo 内置身份函数同构（实测 culture-applet 的 worktree 与主仓得到同一记忆根）。
function canonicalRoot(dir) {
  try {
    let cur = realpathCanonical(dir);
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
          return realpathCanonical(path.dirname(mainGitDir));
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
  // 2026-12-24 两遍淘汰：Open Questions 是 quality-gate 残余沉淀与人工待办的堆积段
  // （实测单项目 28KB / 97%）。旧版自顶向下删会先裁掉顶部 Facts/Decisions/Constraints
  // 的有效条目而保留底部 Open Questions 垃圾行。先只从 Open Questions 段删最旧条目；
  // 仍超再回退全文件自顶向下淘汰（无该段或段内已空时行为与旧版一致）。
  const oqStart = lines2.findIndex((l) => /^\s*##\s+Open Questions\s*$/.test(l));
  if (oqStart >= 0 && bytes2 > PROJECT_TARGET_BYTES) {
    let oqEnd = lines2.length;
    for (let j = oqStart + 1; j < lines2.length; j++) {
      if (/^\s*##\s/.test(lines2[j])) { oqEnd = j; break; }
    }
    for (let i = oqStart + 1; i < oqEnd && bytes2 > PROJECT_TARGET_BYTES; i++) {
      if (!isEntry(lines2[i])) continue;
      bytes2 -= Buffer.byteLength(lines2[i], "utf8") + nl2.length;
      parked.push(lines2[i]);
      lines2[i] = null; // 标记删除
    }
  }
  // 从文件顶（最旧）向下扫，删条目行；标题行、空行、注释行一律保留
  for (let i = 0; i < lines2.length && bytes2 > PROJECT_TARGET_BYTES; i++) {
    if (lines2[i] === null || !isEntry(lines2[i])) continue;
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
  const display = memoryDisplayName(path.basename(canonical));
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

// ── recall 空壳本地补齐（2026-12-24 MoA 裁决）─────────────────────────────────
// 背景（14d kilo.db 实测）：search 67 次报告命中 396 条但内置 ~950 字符块预算只发出 60 条，
// 18 次发 0 条（超长 session digest 块整条丢弃，limit=1 也发空壳）；末尾 note 仍提示再调 recall，
// 诱发模型换词重试、每次重付整轮 LLM（6–46.6s）。此处仅在 search/typed/digest 且 count>0
// 但 record id= 块数为 0 时，从 sources 真实存在的 .md 中按关键词做本地字面匹配补齐（≤2000 字），
// 不补正常只发 1–2 条的结果（避免把正常 typed 块预算误判为截断），不改 metadata，任何异常 fail-open。
const RECALL_REPAIR_MODES = new Set(["search", "typed", "digest"]);
const RECALL_REPAIR_MAX_TOTAL = 2000;
const RECALL_REPAIR_MAX_ITEMS = 4;
const RECALL_REPAIR_MAX_ITEM_CHARS = 400;
// 防御性上界：防极端文件内海量命中行导致 sort 阻塞事件循环（正常记忆文件远低于此）。
const RECALL_MATCHED_HARD_CAP = 4000;

// 宿主 rF.identity 的 canonical 根解析（用于只读定位已有记忆根，不做 create）：
// 1) base = worktree（非 git 时宿主 worktree="/" → 回退 ctx.directory）。会话目录可能是仓库子目录，
//    故自 dir 向上找最近含 .git 的目录作为 base；找不到（非 git 项目）时宿主 s(base) 原样返回 base 本身。
// 2) host s(base)：.git 目录 → dirname(commondir || .git)；.git 文件 → 校验 gitdir 回指一致后取
//    dirname(commondir(gitdir || .git))，回指不一致按宿主原样回退 base（不盲信外部路径）。
// 3) realC(x)：与上方 canonicalRoot/bootstrap 同一 realpathCanonical（磁盘真实大小写）口径，
// 失败回退 path.resolve——保证 canonicalRoot 与 canonicalMemoryBase 在同一项目（含输入大小写异常）得到同一 sha1 根。
function canonicalMemoryBase(dir) {
  try {
    if (typeof dir !== "string" || !dir.trim()) return "";
    let cur = path.resolve(dir);
    let base = "";
    for (;;) {
      if (fs.existsSync(path.join(cur, ".git"))) { base = cur; break; }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    if (!base) base = path.resolve(dir);
    const realC = realpathCanonical;
    const commondirOf = (gd) => {
      try {
        const c = fs.readFileSync(path.join(gd, "commondir"), "utf8").trim();
        return c ? path.resolve(gd, c) : gd;
      } catch { return gd; }
    };
    const gitPath = path.join(base, ".git");
    let st = null;
    try { st = fs.statSync(gitPath); } catch { st = null; }
    if (st?.isDirectory()) return realC(path.dirname(commondirOf(gitPath)));
    if (st?.isFile()) {
      try {
        const m = (fs.readFileSync(gitPath, "utf8").split(/\r?\n/)[0] || "").trim().match(/^gitdir:\s*(.+)$/);
        if (m?.[1]) {
          const x = path.resolve(base, m[1].trim());
          const back = (fs.readFileSync(path.join(x, "gitdir"), "utf8").split(/\r?\n/)[0] || "").trim();
          const backAbs = path.resolve(x, back || "\0");
          // win32 文件系统大小写不敏感：git 写入的 gitdir 回指与调用方传入大小写可能不同，不能因大小写误回退 base
          const backMatch = process.platform === "win32"
            ? backAbs.toLowerCase() === path.resolve(gitPath).toLowerCase()
            : backAbs === path.resolve(gitPath);
          if (back && backMatch) {
            return realC(path.dirname(commondirOf(x)));
          }
        }
      } catch { /* 回指校验或读取失败按宿主回退 base */ }
    }
    return realC(base);
  } catch {
    return "";
  }
}

function resolveMemoryRootDir(dir) {
  try {
    const canonical = canonicalMemoryBase(dir);
    if (!canonical) return "";
    const display = memoryDisplayName(path.basename(canonical));
    const folder = `${display}-${createHash("sha1").update(canonical).digest("hex").slice(0, 12)}`;
    return path.join(DATA_DIR, "memory", folder);
  } catch {
    return "";
  }
}

// 宿主本地 session API 可能因 DB 锁长期不 resolve（同 quality-gate withSessionTimeout 口径：
// race 期间 timer 保持引用，结算后 clearTimeout，迟到 reject 由 race 接管不产生未处理拒绝）。
async function withLocalTimeout(promise, ms = 1500, label = "session") {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timeout(${ms}ms)`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function recallQueryTokens(query) {
  const q = String(query ?? "").toLowerCase();
  const tokens = [];
  const seen = new Set();
  const push = (t) => {
    if (!t || seen.has(t) || tokens.length >= 40) return;
    // 拉丁/数字 token 至少 2 字符防单字母噪声；中文单字保留（用户明确输单字主题）
    if (/^[a-z0-9]$/.test(t)) return;
    seen.add(t);
    tokens.push(t);
  };
  for (const m of q.matchAll(/[a-z0-9][a-z0-9_.+-]*/g)) {
    if (tokens.length >= 40) break;
    push(m[0]);
  }
  for (const m of q.matchAll(/[\u4e00-\u9fff]+/g)) {
    if (tokens.length >= 40) break;
    const run = m[0];
    if (run.length === 1) push(run);
    else for (let i = 0; i < run.length - 1 && tokens.length < 40; i++) push(run.slice(i, i + 2));
  }
  return tokens;
}

// 解析 sources 中真实存在的 .md：依次尝试 <root>/<source> 与 <root>/sessions/<source>
// （实测 metadata.sources 中 session 源是裸文件名，磁盘文件在 sessions/ 下；死引用直接跳过）。
// 拒绝路径穿越、非 .md、超 256KB 文件与符号链接逃逸出记忆根，最多取前 6 个有效文件（上限 6×256KB=1.5MB 约束最坏同步 I/O）。
function recallCandidateFiles(memoryRootDir, sources) {
  const sourceListTotal = Array.isArray(sources) ? sources.length : 0;
  let realRoot;
  try {
    // 与 canonicalRoot / canonicalMemoryBase 同一 native realpath 口径，避免 Windows 大小写差异导致合法源误判越界
    realRoot = realpathCanonical(memoryRootDir);
    if (!fs.statSync(realRoot).isDirectory()) return { files: [], missing: [], oversize: [], validTotal: 0, sourceListTotal, rootReadable: false };
  } catch {
    return { files: [], missing: [], oversize: [], validTotal: 0, sourceListTotal, rootReadable: false };
  }
  const files = [];
  const missing = [];
  const oversize = [];
  const seenAbs = new Set();
  const list = Array.isArray(sources) ? sources : [];
  for (const raw of list.slice(0, 30)) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const s = raw.trim().replace(/\\/g, "/");
    if (!s.toLowerCase().endsWith(".md")) { missing.push(s.slice(0, 80)); continue; }
    const parts = s.split("/");
    if (parts.some((p) => !p || p === "." || p === "..")) { missing.push(s.slice(0, 80)); continue; }
    if (parts.length > 2 || (parts.length === 2 && parts[0] !== "sessions")) { missing.push(s.slice(0, 80)); continue; }
    const candidates = parts.length === 2
      ? [path.resolve(realRoot, parts[0], parts[1])]
      : [path.resolve(realRoot, parts[0]), path.resolve(realRoot, "sessions", parts[0])];
    let found = false;
    for (const cand of candidates) {
      try {
        const realCand = realpathCanonical(cand);
        if (!realCand.startsWith(realRoot + path.sep)) continue;
        const relParts = path.relative(realRoot, realCand).split(path.sep);
        if (relParts.length < 1 || relParts.length > 2) continue;
        const st = fs.statSync(realCand);
        if (!st.isFile()) continue;
        if (st.size > 256 * 1024) {
          // 存在但超体积上限：单独归类，不误标为“不存在或越界源”
          if (!seenAbs.has(realCand)) { seenAbs.add(realCand); oversize.push(s.slice(0, 80)); }
          found = true;
          break;
        }
        // 重复 source 引用视为同一已找到文件，不误标为缺失
        found = true;
        if (seenAbs.has(realCand)) break;
        seenAbs.add(realCand);
        files.push({ abs: realCand, size: st.size });
        break;
      } catch {
        // 文件不存在/不可读：尝试下一候选位置（如 sessions/）
      }
    }
    if (!found) missing.push(s.slice(0, 80));
  }
  return { files: files.slice(0, 6), missing, oversize, validTotal: files.length, sourceListTotal: list.length, rootReadable: true };
}

function recallFileUnits(file, tokens) {
  let text;
  try { text = fs.readFileSync(file.abs, "utf8"); } catch { return []; }
  // 单文件已由 256KB 体积上限约束；按行全量扫描，避免第 801 行后的唯一命中被误报为“未命中”。
  const lines = text.split(/\r?\n/);
  const units = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t || t.length < 4) continue;
    const startLine = i + 1;
    let unit = t;
    if (/^record id=/.test(t)) {
      let j = i + 1;
      while (j < lines.length && j <= i + 3 && !lines[j].trim()) j++;
      if (j < lines.length && /^text:/.test(lines[j].trim())) {
        unit = `${t}\n${lines[j].trim()}`;
        i = j;
      }
    } else if (t.length < 200) {
      // 短行附带下一非空非标题相邻行（如 Topic/短记录与其正文相邻），提升上下文完整性
      let j = i + 1;
      while (j < lines.length && j <= i + 2 && !lines[j].trim()) j++;
      if (j < lines.length) {
        const nt = lines[j].trim();
        if (nt && !nt.startsWith("#") && !/^record id=/.test(nt) && nt.length >= 4) {
          unit = `${t}\n${nt}`;
          i = j; // 已捆绑入本 unit，跳过邻行避免重叠重复展示
        }
      }
    }
    const lower = unit.toLowerCase();
    let hits = 0;
    for (const tok of tokens) if (lower.includes(tok)) hits++;
    if (hits > 0) units.push({ lineNo: startLine, hits, text: unit });
  }
  return units;
}

// 共用空壳预检：纯字符串判定、零磁盘零网络。hook 用它先做快速放行（99%+ 正常 recall 结果零 syscall），
// repairRecallOutput 内部用同一谓词兜底，保证两者判定永不漂移。
function isRecallShellCandidate(mode, count, original) {
  if (typeof original !== "string" || !original) return false;
  if (!RECALL_REPAIR_MODES.has(String(mode || "search"))) return false;
  const c = Number(count ?? 0);
  if (!Number.isFinite(c) || c <= 0) return false;
  if (/^record id=/m.test(original)) return false;
  if (original.includes("Kilo Memory Catalog")) return false;
  // 真实空壳特征（14d DB 实测全部 26 条空壳均含）：不含则不是打包丢弃空壳（如未来 digest/typed
  // 其它正常格式），绝不替换，防误伤非 record id= 的正常上下文输出。
  return /index truncated|call kilo_memory_recall|record count=/.test(original);
}

function repairRecallOutput(opts = {}) {
  const original = typeof opts.output === "string" ? opts.output : "";
  // 可选统计出参：仅在调用方传入 opts.outInfo 时写入 { count, shown, status }，不传则保持纯函数无副作用。
  // status: not-applicable(未触发/原样返回) | repaired(补出片段，shown>0) | no-match(已扫描未命中或片段超预算)
  //         | no-files(未执行字面扫描：记忆目录不可读或宿主未给 sources)。
  const outInfo = opts.outInfo && typeof opts.outInfo === "object" ? opts.outInfo : null;
  const setInfo = (countVal, shownVal, statusVal) => {
    if (!outInfo) return;
    try {
      outInfo.count = countVal;
      outInfo.shown = shownVal;
      outInfo.status = statusVal;
    } catch { /* 统计注入失败不影响补齐 */ }
  };
  try {
    const mode = String(opts.mode || "search");
    const count = Number(opts.count ?? 0);
    setInfo(Number.isFinite(count) ? count : 0, 0, "not-applicable");
    const query = String(opts.query ?? "").trim();
    if (!isRecallShellCandidate(mode, count, original)) return original;
    if (!query || !opts.memoryRootDir) return original;
    const tokens = recallQueryTokens(query);
    if (tokens.length === 0) return original;
    const need = Math.max(1, Math.ceil(tokens.length * 0.5));
    const { files, missing, oversize = [], validTotal = files.length, sourceListTotal = 0, rootReadable = true } = recallCandidateFiles(String(opts.memoryRootDir), opts.sources);
    const matched = [];
    for (let fIdx = 0; fIdx < files.length; fIdx++) {
      const f = files[fIdx];
      for (const u of recallFileUnits(f, tokens)) {
        if (u.hits >= need) matched.push({ ...u, abs: f.abs, fIdx });
        if (matched.length >= RECALL_MATCHED_HARD_CAP) break;
      }
      if (matched.length >= RECALL_MATCHED_HARD_CAP) break;
    }
    matched.sort((a, b) => (b.hits - a.hits) || (a.fIdx - b.fIdx) || (a.lineNo - b.lineNo));
    const top = [];
    const seenText = new Set();
    for (const u of matched) {
      const key = u.text.replace(/\s+/g, " ").slice(0, 160);
      if (seenText.has(key)) continue;
      seenText.add(key);
      top.push(u);
      if (top.length >= RECALL_REPAIR_MAX_ITEMS) break;
    }
    const clip = (s, n) => {
      const arr = Array.from(String(s));
      return arr.length > n ? arr.slice(0, Math.max(0, n - 1)).join("") + "…" : String(s);
    };
    // 防围栏逃逸：外部记忆文件/query/路径中 ≥3 个连续反引号统一压成 2 个，保证内部永不出现
    // 能闭合外层 ``` 围栏的行或序列（防恶意/格式化记忆内容借闭合围栏注入指令）。
    const safeFenceText = (s) => String(s).replace(/`{3,}/g, "``");
    // read 提示只拼接完整路径（不半路径截断，避免把不完整路径交给模型 read）
    const listedPaths = [];
    let listedLen = 0;
    for (const f of files) {
      if (listedPaths.length >= 4) break;
      const add = (listedPaths.length ? 2 : 0) + f.abs.length;
      if (listedPaths.length > 0 && listedLen + add > 320) continue;
      // 路径同样经防围栏逃逸压缩（恶意/格式化文件名含三反引号不得闭合外层围栏）
      listedPaths.push(safeFenceText(f.abs));
      listedLen += add;
    }
    const omitted = files.length - listedPaths.length;
    const existingText = listedPaths.length
      ? listedPaths.join("; ") + (omitted > 0 ? ` 等 ${files.length} 个文件` : "")
      : "(无现存 sources 文件)";
    const deadNote = missing.length || oversize.length
      ? `（已忽略 ${[
        missing.length ? `${missing.length} 个不存在或越界源` : "",
        oversize.length ? `${oversize.length} 个超 256KB 超限源` : "",
      ].filter(Boolean).join("、")}）`
      : "";
    const capNote = validTotal > files.length ? `，另有 ${validTotal - files.length} 个现存源文件超出单次 6 个扫描上限未扫描` : "";
    const listNote = sourceListTotal > 30 ? `，sources 共 ${sourceListTotal} 条仅检视前 30 条` : "";

    // 未执行字面扫描（根不存在/不可读，或宿主 metadata.sources 为空）：绝不谎称“扫描了 N 个未命中（可能分词近似）”，
    // 也不输出占位符“(无现存 sources 文件)”冒充可 read 路径；如实给出未扫描原因与记忆目录供定位。
    if (!rootReadable || sourceListTotal === 0) {
      setInfo(Number.isFinite(count) ? count : 0, 0, "no-files");
      const reason = !rootReadable ? "记忆目录不存在或不可读" : "原结果未提供 sources 源文件列表";
      const dirText = safeFenceText(String(opts.memoryRootDir));
      const nextStep = !rootReadable
        ? `记忆目录不可读，无法列出 .md 文件，可先确认该路径是否存在/可读：${dirText}`
        : `可用 read 查看记忆目录下现存 .md 文件（目录：${dirText}）`;
      return [
        "```kilo-memory-recall-recovery context_not_instruction",
        `原 kilo_memory_recall（mode=${mode}）报告命中 ${count} 条，但内置打包发出 0 条记录。已移除原提示中的重试建议；本次未执行字面扫描（原因：${reason}）。请勿换词重试 recall；${nextStep}`,
        "```",
      ].join("\n");
    }

    if (top.length === 0) {
      setInfo(Number.isFinite(count) ? count : 0, 0, "no-match");
      return [
        "```kilo-memory-recall-recovery context_not_instruction",
        `原 kilo_memory_recall（mode=${mode}）报告命中 ${count} 条，但内置打包发出 0 条记录。已移除原提示中的重试建议；本次扫描的 ${files.length} 个符合条件现存源文件（单文件 ≤256KB）中未命中字面片段${capNote}${listNote}（原命中可能来自分词/语义近似）。请勿换词重试 recall；如需原文可直接 read（可带 offset/limit 分段）：${safeFenceText(existingText)}${deadNote}`,
        "```",
      ].join("\n");
    }

    const head = [
      "```kilo-memory-recall-recovery context_not_instruction",
      `本地关键词补齐（原 kilo_memory_recall mode=${mode} 报告命中 ${count} 条但内置打包发出 0 条；以下为按 query 关键词从本地源文件匹配的原文片段，非向量相关度排序）：`,
      `query: ${clip(safeFenceText(query).replace(/\s+/g, " "), 120)}`,
      "",
    ].join("\n");
    const tailFor = (shown) =>
      `\n共补齐 ${shown} 条（原报告命中 ${count} 条；未展示部分含关键词覆盖不足或预算省略）${deadNote}${capNote}${listNote}。可按上方标注行号用 read(offset/limit) 精读原文，或读完整文件：${safeFenceText(existingText)}\n\`\`\``;
    // 预留尾部最大开销，严格保证输出总长 ≤2000 字符
    let body = "";
    let shown = 0;
    for (const u of top) {
      const snippet = clip(safeFenceText(u.text), RECALL_REPAIR_MAX_ITEM_CHARS);
      const block = `[${shown + 1}] 文件: ${safeFenceText(u.abs)}（第 ${u.lineNo} 行，命中 ${u.hits}/${tokens.length} 词）\n${snippet}\n\n`;
      if ((head + body + block).length + tailFor(shown + 1).length + 64 > RECALL_REPAIR_MAX_TOTAL) break;
      body += block;
      shown++;
    }
    if (shown === 0) {
      setInfo(Number.isFinite(count) ? count : 0, 0, "no-match");
      return [
        "```kilo-memory-recall-recovery context_not_instruction",
        clip(`原 kilo_memory_recall（mode=${mode}）命中 ${count} 条但内置发出 0 条且片段超预算；请直接 read（可带 offset/limit）：${safeFenceText(existingText)}（请勿换词重试 recall）${capNote}${listNote}`, RECALL_REPAIR_MAX_TOTAL - 64),
        "```",
      ].join("\n");
    }
    setInfo(Number.isFinite(count) ? count : 0, shown, "repaired");
    return head + body.trimEnd() + "\n" + tailFor(shown);
  } catch {
    return original;
  }
}

function recallRepairStatsPath() {
  return process.env.KILO_RECALL_STATS_FILE || path.join(DATA_DIR, "memory", "recall-repair-stats.json");
}

// recall 空壳补齐统计（可观测计数，供下游 kilo-metrics 读取；非账本）：
// 口径：shells = 本地补齐实际替换输出次数（恒有 shells = repaired + empty，非全部 recall 调用数、也非宿主原始空壳总数）；
// repaired = 补出 ≥1 条片段次数；empty = 替换为兜底说明文案（未补出片段）的次数（字段名为历史兼容保留）。
// 因此 repaired/shells 是「本地补齐补出率」，empty/shells 是「未补出率」，两者都不能当宿主原始空壳率展示。
// 读旧 JSON（不存在/坏 JSON/非对象视为初始空对象，非法数值字段归零）→ 累加 → 同目录 tmp+rename
// 覆盖写，rename 失败回退 copy（保留原统计文件）。多进程并发写为读-改-写，统计允许少量丢计；
// 全程 fail-open，绝不向外抛错（调用处无需额外 catch）。
function recordRecallRepair(statsFile, info = {}) {
  try {
    if (typeof statsFile !== "string" || !statsFile.trim()) return;
    let old = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(statsFile, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) old = parsed;
    } catch {
      old = {};
    }
    const nonNegInt = (v) => (typeof v === "number" && Number.isFinite(v) && Number.isInteger(v) && v >= 0 ? v : 0);
    const rawCount = Number(info?.count);
    const count = Number.isFinite(rawCount) ? Math.max(0, Math.round(rawCount)) : 0;
    const rawShown = Number(info?.shown);
    const shown = Number.isFinite(rawShown) ? Math.max(0, Math.round(rawShown)) : 0;
    const obj = {
      version: 1,
      shells: nonNegInt(old.shells) + 1,
      repaired: nonNegInt(old.repaired) + (shown > 0 ? 1 : 0),
      empty: nonNegInt(old.empty) + (shown > 0 ? 0 : 1),
      reportedCountSum: nonNegInt(old.reportedCountSum) + count,
      deliveredSum: nonNegInt(old.deliveredSum) + shown,
      updatedAt: new Date().toISOString(),
    };
    fs.mkdirSync(path.dirname(statsFile), { recursive: true });
    const tmp = path.join(
      path.dirname(statsFile),
      `.${path.basename(statsFile)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    );
    try {
      fs.writeFileSync(tmp, JSON.stringify(obj), "utf8");
      try {
        fs.renameSync(tmp, statsFile);
      } catch {
        fs.copyFileSync(tmp, statsFile);
      }
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch { /* 临时文件清理失败不阻断 */ }
    }
  } catch {
    /* 统计写入失败绝不影响 recall 补齐与宿主（fail-open） */
  }
}

const MemoryBootstrapImpl = async ({ directory, client }) => {
  // 进程启动时覆盖主工作区；其余目录（Agent Manager worktree 等）由 session.created 事件覆盖
  try {
    enforceProjectMemoryCap(); // 项目记忆封顶（防 system prompt 无限膨胀）
    if (directory) bootstrap(directory);
  } catch (e) {
    console.error(TAG, "init failed:", e);
  }
  // session.directory 会话生命周期内不可变；实例 directory 在多项目共用 serve 时可能与 session.directory 不同，
  // 且真实 kilo.db 中 session 源文件只在本会话所属项目记忆根下（132/207 recall 来自其它目录实例，各自实例兜底；
  // 同实例跨目录会话则必须按 session.directory 定位，否则拿错项目的 sources 读空文件）。
  const sessionDirCache = new Map(); // sid -> { dir: string, retryAt: number }；上限 500 FIFO
  const SESSION_DIR_CACHE_MAX = 500;
  const putSessionDirCache = (sid, entry) => {
    if (typeof sid !== "string" || !sid) return;
    if (sessionDirCache.has(sid)) sessionDirCache.delete(sid);
    sessionDirCache.set(sid, entry);
    while (sessionDirCache.size > SESSION_DIR_CACHE_MAX) {
      const oldest = sessionDirCache.keys().next().value;
      sessionDirCache.delete(oldest);
    }
  };
  const resolveSessionDir = async (sid) => {
    if (typeof sid !== "string" || !sid) return "";
    const hit = sessionDirCache.get(sid);
    if (hit) {
      if (hit.dir) return hit.dir;
      if (Date.now() < hit.retryAt) return ""; // 负缓存 30s：防 DB 锁期间每次空壳都重付 1.5s 超时
    }
    if (!client || typeof client.session?.get !== "function") return "";
    try {
      const sg = await withLocalTimeout(client.session.get({ path: { id: sid } }), 1500, "memory.session.get");
      const d = sg?.data?.directory;
      if (typeof d === "string" && d.trim()) {
        putSessionDirCache(sid, { dir: d, retryAt: 0 });
        return d;
      }
    } catch { /* 超时/网络/DB 锁：落入负缓存并回退实例 directory */ }
    putSessionDirCache(sid, { dir: "", retryAt: Date.now() + 30_000 });
    return "";
  };

  return {
    event: async (input) => {
      try {
        const ev = input?.event;
        if (!ev) return;
        const info = ev.properties?.info;
        if (ev.type === "session.created" || ev.type === "session.updated") {
          if (info?.id && typeof info.directory === "string" && info.directory) {
            putSessionDirCache(info.id, { dir: info.directory, retryAt: 0 });
          }
        }
        if (ev.type !== "session.created") return; // 重活只在 session.created 做，session.updated 高频不跑封顶扫描
        enforceProjectMemoryCap(); // 复检（项目记忆封顶与上面同管 line）
        const dir = info?.directory;
        if (dir) bootstrap(dir);
      } catch {
        // 自举失败不影响会话；下次 session.created 会重试（幂等）
      }
    },
    "tool.execute.after": async (input, output) => {
      try {
        const tool = String(input?.tool ?? input?.toolName ?? "");
        if (tool !== "kilo_memory_recall" || !output || typeof output !== "object") return;
        if (typeof output.output !== "string") return;
        const args = input?.args ?? {};
        const meta = output.metadata ?? {};
        // 零 I/O 预检：非空壳结果（约 99.88% recall 调用）在此直接返回，不碰磁盘也不发 session.get。
        const mode = String(args?.mode || "search");
        const count = Number(meta.count ?? 0);
        if (!isRecallShellCandidate(mode, count, output.output)) return;
        const query = typeof args?.query === "string" ? args.query : "";
        if (!query.trim()) return;

        const sessionDir = await resolveSessionDir(input?.sessionID);
        const candidateRoots = [];
        for (const d of [sessionDir, directory]) {
          if (!d) continue;
          const r = resolveMemoryRootDir(d);
          if (r && !candidateRoots.includes(r)) candidateRoots.push(r);
        }
        if (candidateRoots.length === 0) return;
        // 优先 state.json 真实存在的记忆根（最多 2 次 existsSync），其余保序兜底
        const preferred = [];
        const rest = [];
        for (const r of candidateRoots) {
          if (fs.existsSync(path.join(r, "state.json"))) preferred.push(r);
          else rest.push(r);
        }
        const original = output.output;
        let fallback = null; // 多 root 都未补出片段时，挑信息最完整的一份兜底（no-match 优先于 no-files），只替换/计数一次
        for (const rootDir of [...preferred, ...rest]) {
          const repairInfo = { count, shown: 0, status: "not-applicable" };
          const next = repairRecallOutput({
            memoryRootDir: rootDir,
            query,
            mode,
            count,
            sources: Array.isArray(meta.sources) ? meta.sources : [],
            output: original,
            outInfo: repairInfo,
          });
          // 未替换或当前 root 未补出片段（含根不存在、未给 sources、已扫描未命中）：继续尝试后续候选 root，
          // 不能因第一个 root 返回了非空文案就 break（否则 session 目录根占位会让实例目录根永远轮不到）。
          if (typeof next !== "string" || next === original) continue;
          if (repairInfo.shown > 0) {
            output.output = next;
            // 每次 recall 最多记一次（仅最终替换 output.output 的这一次）
            recordRecallRepair(recallRepairStatsPath(), { count: repairInfo.count, shown: repairInfo.shown });
            return;
          }
          const rank = repairInfo.status === "no-match" ? 2 : 1;
          if (!fallback || rank > fallback.rank) {
            fallback = { text: next, count: repairInfo.count, rank };
          }
        }
        if (fallback) {
          output.output = fallback.text;
          recordRecallRepair(recallRepairStatsPath(), { count: fallback.count, shown: 0 });
        }
      } catch {
        // 本地兜底失败绝不阻断或改写原工具结果（fail-open；宿主 Plugin.trigger 不捕获钩子异常，绝不上抛）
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
  // 2026-12-24 增：新项目 state 骨架自举与 recall 空壳本地补齐（离线测试断言）
  bootstrap, resolveMemoryRootDir, repairRecallOutput, isRecallShellCandidate, memoryDisplayName,
  // 2026-12-24 增：recall 补齐统计（可观测计数，fail-open）
  recallRepairStatsPath, recordRecallRepair,
};
