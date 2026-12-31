#!/usr/bin/env node
// quality-gate 层 2 命令记账 / Temp-only 独立跟踪 / 白名单验证脚本 / tsc 诊断回归（2026-12-29 P0-1/P0-2）。
// 独立于 test-quality-gate.mjs，遵循「行数护栏优先拆测试文件」约定，不进 install.manifest。
// 运行：node scripts/test-quality-gate-verify.mjs
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");
const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), `qg-verify-data-${process.pid}-`));
process.env.XDG_DATA_HOME = dataHome;
process.env.KILO_GATE_STATS_FILE = path.join(dataHome, "gate-stats.json");

const esbuildBin = path.join(ROOT, "provider/hx-failover/node_modules/esbuild/bin/esbuild");
if (!fs.existsSync(esbuildBin)) {
  console.error("[test] esbuild 未安装：先在 provider/hx-failover 跑 npm install");
  process.exit(2);
}
const bundle = path.join(os.tmpdir(), `qg-verify-test-${process.pid}.mjs`);
execFileSync(process.execPath, [esbuildBin, path.join(ROOT, "plugin", "quality-gate.ts"),
  "--bundle", "--platform=node", "--format=esm", "--external:node:*", `--outfile=${bundle}`], { stdio: "inherit" });
let mod;
try {
  mod = await import(pathToFileURL(bundle).href);
} finally {
  fs.rmSync(bundle, { force: true });
}
const {
  rememberCommand, rememberEdit, hasVerified, hasRanVerify, verifyFailureOf, hasSkipMarker, hasAcceptMarker,
  verificationDue, codeEditsOf, isScratchFile, isDiagnosable, isVerifyTrackedFile, isTrustedScriptVerifyCmd, cmdIsVerify,
  cmdExitMasked, flushExitTelemetry, noteGateStats, exitMasked, isVerifyCmd, diagRunFailureOf,
  tsbuildInfoFor, tsDiagnoseBatch, runTscOnce, localTscScript, runDiags, flushDiags, tsConfigDirOf, diagCoversLastEdit, bucketOf, extractUserAsks,
} = mod._export;

let pass = 0, fail = 0;
const failed = [];
async function t(name, fn) {
  try {
    const v = await fn();
    if (!v) throw new Error("断言返回 falsy");
    pass++;
  } catch (e) {
    fail++;
    failed.push(`${name}（${String(e?.message ?? e).slice(0, 180)}）`);
    console.error(`  FAIL: ${name}\n    ${String(e?.message ?? e).split("\n")[0]}`);
  }
}

function mkSession(codeEditV = 1, rootDir = ROOT) {
  return { commands: [], reads: [], edited: new Set(), codeEditV, editVersion: codeEditV, rootDir,
    fileChecks: new Map(), diagNotes: new Map(), degradations: [], pendingDiags: new Set(), diagBusy: false };
}

// ── 1) P0-1 完整命令预计算：>500 字符尾部的遮蔽/逃生标记不再被截断吞掉 ──
{
  const longPad = "x".repeat(720);
  {
    const s = mkSession(1);
    rememberCommand(s, `node scripts/test-quality-gate.mjs --pad=${longPad} || true`, 0, 1);
    await t("长命令 >700 字符尾部 || true 必判遮蔽，不算跑赢也不算降级跑过",
      () => s.commands[0].m === true && hasVerified(s) === false && hasRanVerify(s) === false && verificationDue(s) === true);
    await t("截断预览确实 <600 字符（原文未整段入池）", () => s.commands[0].cmd.length <= 500);
  }
  {
    const s = mkSession(1);
    rememberCommand(s, `node scripts/test-quality-gate.mjs --pad=${longPad}; echo done`, 0, 1);
    await t("长命令尾部 ; echo done 判遮蔽", () => s.commands[0].m === true && hasVerified(s) === false);
  }
  {
    const s = mkSession(1);
    rememberCommand(s, `node scripts/test-quality-gate.mjs --pad=${longPad} | Select-Object -First 5`, 0, 1);
    await t("长命令尾部管道截断判遮蔽", () => s.commands[0].m === true && hasVerified(s) === false);
  }
  {
    const s = mkSession(1);
    rememberCommand(s, `& "C:\\tools\\node.exe" scripts/test-quality-gate.mjs --grep "${longPad}"`, 0, 1);
    await t("长命令真实无遮蔽 exit 0 正常判跑赢", () => s.commands[0].v === true && s.commands[0].m === false && hasVerified(s) === true);
  }
  {
    const s = mkSession(1);
    rememberCommand(s, `echo --pad=${longPad} "verify-skipped: 长命令后显式登记"`, 0, 1);
    await t("第 500 字符之后的 verify-skipped 逃生标记仍被识别且绑定当前版本",
      () => hasSkipMarker(s) === true && verificationDue(s) === false);
    rememberEdit(s, path.join(ROOT, "plugin", "quality-gate.ts"));
    await t("代码再编辑后旧的 verify-skipped 不再豁免当前版本", () => hasSkipMarker(s) === false);
  }
  {
    const s = mkSession(1);
    rememberCommand(s, `echo --pad=${longPad} "review-accepted: 长命令验收"`, 0, 1);
    await t("第 500 字符之后的 review-accepted 标记同样按完整原文识别", () => hasAcceptMarker(s) === true);
  }
  {
    const negs = [
      `echo ok # echo "verify-skipped: 注释内"`,
      `git commit -m "fix; echo verify-skipped: 引号内"`,
      `node scripts/test-quality-gate.mjs <<'EOF'\necho "verify-skipped: heredoc 内"\nEOF`,
      `false && echo "verify-skipped: 未执行与"`,
      `true && echo "verify-skipped: 条件链式"`,
      `false || echo "review-accepted: 未执行或"`,
      `echo done || echo "review-accepted: 条件或"`,
      `if true; then echo "verify-skipped: 条件分支"; fi`,
      // 第5轮查漏补缺（2026-12-29）：跨行条件/heredoc 变体/转义括号——单行已拒的形态跨行不得放行
      `false &&\necho "verify-skipped: 悬挂与换行"`,
      `if false; then\necho "verify-skipped: 块体换行"`,
      `if false; then; echo "verify-skipped: 块体分号"; fi`,
      `if false; then :\nelse\necho "review-accepted: else 块体"`,
      `cat <<'EOF'\necho "verify-skipped: heredoc 未终止"`,
      `cat <<EOF\nbody\n  EOF\necho "verify-skipped: 缩进终止"`,
      `cat <<A <<B\nfoo\nA\necho "verify-skipped: 双heredoc"; B\nB`,
      `x=$(true \\) ; echo verify-skipped: 转义括号)`,
      `npm test \\\necho "verify-skipped: 反斜杠续行参数化"`,
      // 第7轮查漏补缺：括号仅在行首/;/换行后才是真命令位子壳；短路/条件/cmd if/转义括号后的 echo 实际未执行
      `true || (echo "verify-skipped: 或短路括号")`,
      `false && (echo "review-accepted: 与短路括号"); true`,
      `$false -and (echo "verify-skipped: ps and 短路")`,
      `$true -or (echo "review-accepted: ps or 短路")`,
      `$true ? $null : (echo "verify-skipped: ps 三元分支")`,
      `\\(echo "verify-skipped: 转义括号非子壳"; exit 0`,
      `\`(echo "verify-skipped: 反引号转义括号"`,
      `cmd /c if exist nope (echo "verify-skipped: cmd if 不存在分支")`,
      `echo start | (echo "verify-skipped: 管道右侧虽执行但非裸登记 fail-closed")`,
      // 第8轮查漏补缺（2026-12-30）：条件子壳/分组体内 `;`/换行引导的 echo 仍未执行；`'\''` 与 ANSI-C `\'` 使引号掩码错位伪造命令位；`\;`/`;;`/行首裸 `;` 是语法错误伪命令位
      `true || (true; echo "verify-skipped: 或短路子壳分号")`,
      `false && (true; echo "review-accepted: 与短路子壳分号")`,
      `true || {\necho "verify-skipped: 或短路分组换行"; }`,
      `(true; echo "verify-skipped: 行首子壳分号 fail-closed")`,
      `true 'it'\\' ; (echo "verify-skipped: 引号拼接伪造分号")'`,
      `true $'foo\\' ; (echo "verify-skipped: ANSI-C 转义伪造分号")'`,
      `echo x \\; (echo "verify-skipped: 转义分号伪命令位")`,
      `true;; (echo "verify-skipped: 双分号伪命令位")`,
      `; (echo "verify-skipped: 行首裸分号伪命令位")`,
      `{\necho "verify-skipped: 行首分组体不识别"`,
    ];
    await t("加固：注释/引号/heredoc/&&/||/then/条件括号内 echo 标记一律不误豁免（fail-closed）", () => negs.every((c) => {
      const s = mkSession(1);
      rememberCommand(s, c, 0, 1);
      return hasSkipMarker(s) === false && hasAcceptMarker(s) === false;
    }));
    await t("第5轮加固不误伤：换行后无条件 echo 与管道续行 echo 仍识别", () => [
      `npm test\necho "verify-skipped: 顺序后续"`,
      `false |\necho "verify-skipped: 管道续行执行"`,
      `git log --until=2025-01-01; echo "verify-skipped: 长选项参数"`,
      `echo if "x"; echo "verify-skipped: 参数位控制词"`,
      `cat <<< "hi"; echo "verify-skipped: here字符串"`,
      `(echo "verify-skipped: 行首独立子壳真执行")`,
      `echo done; (echo "verify-skipped: 分号后独立子壳真执行")`,
    ].every((c) => {
      const s = mkSession(1);
      rememberCommand(s, c, 0, 1);
      return hasSkipMarker(s) === true;
    }));
    await t("heredoc 兜底不误剥引号内 << 字面量（其后的合法 echo 标记保留）", () => {
      const s = mkSession(1);
      rememberCommand(s, `echo "a << b"\necho "verify-skipped: 引号内左移"`, 0, 1);
      return hasSkipMarker(s) === true;
    });
    await t("加固：echo 引号参数内含分号仍完整扫描 payload（masked 等长对齐不截断）", () => {
      const s1 = mkSession(1);
      rememberCommand(s1, `echo "x;verify-skipped: 引号内分号"`, 0, 1);
      const s2 = mkSession(1);
      rememberCommand(s2, `echo 'y;review-accepted: 单引号内分号'`, 0, 1);
      return hasSkipMarker(s1) === true && hasAcceptMarker(s2) === true;
    });
    await t("旧夹具回退 echoMarkerHit 同样拒绝引号内伪标记、接受真 echo 参数", () => {
      const mk = (cmd) => ({ commands: [{ cmd, exit: 0, editV: 1 }], codeEditV: 1 });
      return hasSkipMarker(mk(`git commit -m "x; echo verify-skipped: y"`)) === false
        && hasAcceptMarker(mk(`git commit -m "x; echo review-accepted: y"`)) === false
        && hasSkipMarker(mk(`echo "verify-skipped: ok"`)) === true
        && hasAcceptMarker(mk(`echo "review-accepted: ok"`)) === true;
    });
  }
  {
    const forged = [
      'echo hi > "verify-skipped: 重定向目标伪造"',
      'echo "verify-skipped: 写文件不可见" > out.txt',
      'echo "verify-skipped: 管道吞输出" | Out-Null',
      'true $(echo verify-skipped: 命令替换)',
      '$(echo verify-skipped: 命令替换首段)',
      'true $( echo "verify-skipped: 命令替换带空格" )',
      'echo "review-accepted: 写文件不可见" > out.txt',
      'true $(echo review-accepted: 命令替换)',
      '(echo "verify-skipped: 子壳后接管道被吞") | Out-Null',
      '(echo "verify-skipped: 子壳后接重定向写文件") > out.txt',
      '`true; echo verify-skipped: 反引号内分号后 echo 输出被吞`',
      '`echo verify-skipped: 反引号首段 echo 输出被吞`',
      '$(true; echo verify-skipped: 命令替换分号后 echo 输出被吞)',
    ];
    await t("加固2：重定向目标/吞输出管道/命令替换内 echo 标记一律不豁免", () => forged.every((c) => {
      const s = mkSession(1);
      rememberCommand(s, c, 0, 1);
      return hasSkipMarker(s) === false && hasAcceptMarker(s) === false;
    }));
    await t("加固2：保留真输出形态（引号内 >、子壳括号 echo、&& 后续段、管道送入 echo）", () => {
      const pos = [
        'echo "verify-skipped: 对比 a > b 无环境"',
        '(echo "verify-skipped: 子壳输出可见")',
        'echo "verify-skipped: 已输出" && git status',
        'cat log | echo verify-skipped: x',
        'echo $(echo verify-skipped: 命令替换结果被外层 echo 输出到终端)',
        '`true`; echo "verify-skipped: 闭合反引号命令后的真 echo"',
      ];
      return pos.every((c) => { const s = mkSession(1); rememberCommand(s, c, 0, 1); return hasSkipMarker(s) === true; });
    });
    await t("加固2：(echo 左界去 slice 后与 HEAD 正则逐分支等价（空白/换行/分号/反斜杠分号/非空白紧邻）", () => {
      const posL = [
        '(echo verify-skipped: p1)',
        'x;\t(echo verify-skipped: p4)',
        '\r\n(echo verify-skipped: p5)',
        'true; (echo verify-skipped: p6)',
        '\f(echo verify-skipped: p7)',
      ];
      const negL = [
        ';(echo verify-skipped: n0)',
        '; ;(echo verify-skipped: n1)',
        ';\\;(echo verify-skipped: n2)',
        ';;(echo verify-skipped: n3)',
        'a(echo verify-skipped: n4)',
        '&&(echo verify-skipped: n5)',
        '||(echo verify-skipped: n6)',
      ];
      return posL.every((c) => { const s = mkSession(1); rememberCommand(s, c, 0, 1); return hasSkipMarker(s) === true; })
        && negL.every((c) => { const s = mkSession(1); rememberCommand(s, c, 0, 1); return hasSkipMarker(s) === false; });
    });
    await t("性能回归：(echo 候选密集无命中时不呈 O(n²) 切串退化且尾部真标记仍命中", () => {
      const pad = '(echo x);'.repeat(20000);
      const t0 = Date.now();
      const sNeg = mkSession(1);
      rememberCommand(sNeg, pad, 0, 1);
      const sPos = mkSession(1);
      rememberCommand(sPos, `${pad}echo verify-skipped: tail`, 0, 1);
      return hasSkipMarker(sNeg) === false && hasSkipMarker(sPos) === true && Date.now() - t0 < 1500;
    });
    await t("加固2：非零退出（管道失败/非零退出码）的 marker 记录不豁免，exit 0 正常豁免", () => {
      const sFail = mkSession(1);
      rememberCommand(sFail, 'echo "verify-skipped: x" | findstr nomatch', 1, 1);
      const sZero = mkSession(1);
      rememberCommand(sZero, 'echo "verify-skipped: x"', 0, 1);
      return hasSkipMarker(sFail) === false && hasSkipMarker(sZero) === true
        && hasSkipMarker({ codeEditV: 1, commands: [{ cmd: 'echo "verify-skipped: x"', exit: 2, editV: 1 }] }) === false;
    });
    // 第8轮查漏补缺：exit 未知 + 失败输出（failedText）的 marker 记录与 verifyFailureOf 口径一致，不豁免
    await t("第8轮：exit 未知的失败输出（failedText）带 marker 不豁免，exit 0 同命令正常豁免", () => {
      const sFT = mkSession(1);
      rememberCommand(sFT, 'node scripts/test-x.mjs; echo "verify-skipped: 失败输出"', undefined, 1, true);
      const sRA = mkSession(1);
      rememberCommand(sRA, 'node scripts/test-x.mjs; echo "review-accepted: 失败输出"', undefined, 1, true);
      const sOK = mkSession(1);
      rememberCommand(sOK, 'node scripts/test-x.mjs; echo "verify-skipped: 正常"', 0, 1);
      return hasSkipMarker(sFT) === false && hasAcceptMarker(sRA) === false && hasSkipMarker(sOK) === true;
    });
    // 第6轮查漏补缺：注释/进程替换/函数定义体内的 echo 不实际执行输出，一律不误豁免
    const spoofs = [
      `(echo ok)# echo "verify-skipped: x"`,
      `(echo ok)# echo "review-accepted: x"`,
      `wc -c <(echo "verify-skipped: x")`,
      `true >(echo "verify-skipped: x")`,
      `f(){\necho "verify-skipped: x"; }`,
      `echo(){\necho "verify-skipped: x"; }`,
      `filter f {\necho "verify-skipped: x"; }`,
    ];
    await t("第6轮：注释/进程替换/函数定义体内 echo 标记一律不豁免（未实际执行）", () => spoofs.every((c) => {
      const s = mkSession(1);
      rememberCommand(s, c, 0, 1);
      return hasSkipMarker(s) === false && hasAcceptMarker(s) === false;
    }));
  }
  // 旧夹具兼容（无预计算字段的对象/字符串）
  {
    const s = mkSession(1);
    s.commands.push({ cmd: "npm test || true", exit: 0, editV: 1 });
    s.commands.push("node scripts/test-quality-gate.mjs");
    await t("旧形态夹具无预计算字段时回退纯函数判定（遮蔽不误放）",
      () => hasVerified(s) === false && hasRanVerify(s) === false);
  }
}

// ── 2) P0-1 Temp-only 独立跟踪：临时探针不触发层 2，也不作废仓库代码验证 ──
{
  const prevCfg = process.env.KILO_CONFIG_DIR;
  process.env.KILO_CONFIG_DIR = path.join(ROOT, "qg-cfg-isolation-test");
  try {
    const s = mkSession(0);
    const probe1 = path.join(os.tmpdir(), "kilo-qg-p01-probes", "probe-a.ts");
    const probe2 = path.join(os.tmpdir(), "kilo-qg-p01-probes", "probe-b.mjs");
    rememberEdit(s, probe1);
    rememberEdit(s, probe2);
    await t("Temp-only 代码探针独立记 scratchEditCount/scratchEdited，不进 codeEditV/codeEdits",
      () => s.codeEditV === 0 && s.scratchEditCount === 2 && s.scratchEdited.size === 2 && codeEditsOf(s).length === 0);
    await t("Temp-only 会话 verificationDue=false（出口不催验证）", () => verificationDue(s) === false);
    await t("Temp-only 会话仍满足 isScratchFile 且 isCodeFile 后缀未改",
      () => isScratchFile(probe1) === true && isVerifyTrackedFile(probe1) === false);
    await t("Temp 探针不入诊断队列（isDiagnosable=false，pendingDiags 为空），仓库代码正常入队",
      () => isDiagnosable(probe1) === false && s.pendingDiags.size === 0
        && isDiagnosable(path.join(ROOT, "plugin", "quality-gate.ts")) === true);

    rememberEdit(s, path.join(ROOT, "plugin", "quality-gate.ts"));
    await t("仓库代码编辑后 codeEditV=1 且 codeEditsOf 仅含仓库代码文件",
      () => s.codeEditV === 1 && codeEditsOf(s).length === 1 && codeEditsOf(s)[0].endsWith("quality-gate.ts"));
    rememberCommand(s, "node scripts/test-quality-gate.mjs", 0, s.codeEditV);
    await t("末次仓库代码编辑后裸跑验证 → 跑赢", () => hasVerified(s) === true && verificationDue(s) === false);
    rememberEdit(s, path.join(os.tmpdir(), "kilo-qg-p01-probes", "probe-c.ts"));
    await t("跑赢后再写 Temp 探针不作废验证（codeEditV 不变、codeEdits 不变）",
      () => hasVerified(s) === true && s.codeEditV === 1 && codeEditsOf(s).length === 1);
    await t("白名单脚本会话记录 s.rootDir 后验证判定不串根", () => s.rootDir === ROOT);
  } finally {
    if (prevCfg === undefined) delete process.env.KILO_CONFIG_DIR;
    else process.env.KILO_CONFIG_DIR = prevCfg;
  }
}

// 第6轮查漏补缺：Temp 下 junction/symlink 指向仓库文件不得绕过 scratch 判定（codeEditV 漏记）
{
  const linkBase = fs.mkdtempSync(path.join(os.tmpdir(), "qg-junction-"));
  const link = path.join(linkBase, "repo-link");
  try {
    fs.symlinkSync(ROOT, link, process.platform === "win32" ? "junction" : "dir");
    const alias = path.join(link, "plugin", "quality-gate.ts");
    await t("第6轮：经 Temp junction 指向的仓库文件 realpath 仍非 scratch 且计入 codeEditV",
      () => {
        const s = mkSession(0);
        rememberEdit(s, alias);
        return isScratchFile(alias) === false && isVerifyTrackedFile(alias) === true && s.codeEditV === 1 && codeEditsOf(s).length === 1;
      });
  } catch (e) {
    // 仅平台不支持/权限不足（EPERM/EACCES/ENOTSUP/ENOSYS/EINVAL）时显式 SKIP（不记 PASS）；其他异常原样抛出防假绿
    if (!["EPERM", "EACCES", "ENOTSUP", "ENOSYS", "EINVAL"].includes(e?.code)) throw e;
    console.log(`  SKIP 第6轮 junction 测试（平台不支持/无权限建链接：${e?.code}）`);
  } finally {
    try { fs.rmdirSync(link); } catch { }
    fs.rmSync(linkBase, { recursive: true, force: true });
  }
}

// 第7轮查漏补缺：background_process 与 bash 同口径在 before 预建桶并设 rootDir（防首命令走后建桶 createdAt 晚于 mtime 基线失真）
{
  const hooks = await mod.QualityGate({ directory: ROOT });
  const sid = `r7-bg-bucket-${Date.now()}`;
  await hooks["tool.execute.before"]?.({ tool: "background_process", sessionID: sid, args: { action: "start", command: "node scripts/verify-x.mjs" } }, {});
  const b = bucketOf({ sessionID: sid });
  await t("第7轮：background_process before 预建会话桶并写入 rootDir/createdAt 基线",
    () => !!b && b.sid === sid && b.rootDir === ROOT && Number.isFinite(b.createdAt) && b.createdAt <= Date.now());
  await hooks["tool.execute.after"]?.({ tool: "background_process", sessionID: sid, args: { action: "logs", id: "bg-none-r7" } }, { metadata: { processID: "bg-none-r7", status: "running" } });
  await t("第7轮：background_process after 未 exited 时不冒充验证且桶 rootDir 保持",
    () => b.rootDir === ROOT && b.commands.length === 0);
}

// ── 3) P0-1 白名单验证脚本：git 跟踪 + 仓库内 realpath + 本会话未编辑 ──
{
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "qg-trust-repo-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "qg-trust-outside-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo, stdio: "pipe", timeout: 10_000 });
    fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(repo, "scripts", "verify-demo.mjs"), "process.exit(0);\n");
    fs.writeFileSync(path.join(repo, "scripts", "verify-ps1.ps1"), "exit 0\n");
    fs.writeFileSync(path.join(repo, "scripts", "business.mjs"), "process.exit(0);\n");
    fs.writeFileSync(path.join(repo, "scripts", "verify-untracked.mjs"), "process.exit(0);\n");
    fs.writeFileSync(path.join(repo, "install.ps1"), "exit 0\n");
    fs.writeFileSync(path.join(repo, "scripts", "vacuum-boot.ps1"), "exit 0\n");
    execFileSync("git", ["add", "scripts/verify-demo.mjs", "scripts/verify-ps1.ps1", "scripts/business.mjs", "install.ps1", "scripts/vacuum-boot.ps1"], { cwd: repo, stdio: "pipe", timeout: 10_000 });
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "--no-verify", "-q", "-m", "init"], { cwd: repo, stdio: "pipe", timeout: 10_000 });
    fs.writeFileSync(path.join(outside, "verify-evil.mjs"), "process.exit(0);\n");
    try {
      fs.symlinkSync(outside, path.join(repo, "linked-out"), process.platform === "win32" ? "junction" : "dir");
    } catch { /* 无权限建 symlink 时负测单独跳过链接项 */ }

    await t("git 跟踪且未本会话编辑的 verify-*.mjs 算验证（exit 0 跑赢）", () => {
      const s = mkSession(1, repo);
      s.rootDir = repo;
      rememberCommand(s, "node scripts/verify-demo.mjs", 0, 1);
      return isTrustedScriptVerifyCmd("node scripts/verify-demo.mjs", s) === true && s.commands[0].v === true && hasVerified(s) === true;
    });
    await t("git 跟踪的 pwsh -File scripts/verify-*.ps1 算验证", () => {
      const s = mkSession(1, repo);
      rememberCommand(s, "pwsh -NoProfile -File scripts/verify-ps1.ps1", 0, 1);
      return s.commands[0].v === true && hasVerified(s) === true;
    });
    await t("ps1 白名单同样限 verify*/audit-* 命名：install.ps1 / vacuum-boot.ps1 不算验证", () => {
      const s1 = mkSession(1, repo), s2 = mkSession(1, repo);
      rememberCommand(s1, "pwsh -NoProfile -File install.ps1", 0, 1);
      rememberCommand(s2, "pwsh -NoProfile -File scripts/vacuum-boot.ps1", 0, 1);
      return s1.commands[0].v === false && hasVerified(s1) === false
        && s2.commands[0].v === false && hasVerified(s2) === false
        && !isTrustedScriptVerifyCmd("pwsh -NoProfile -File install.ps1", s1)
        && !isTrustedScriptVerifyCmd("pwsh -NoProfile -File scripts/vacuum-boot.ps1", s2);
    });
    await t("引号包裹 ps1 路径去引号后算验证；接 ; git status 判遮蔽不跑赢", () => {
      const s1 = mkSession(1, repo), s2 = mkSession(1, repo);
      rememberCommand(s1, 'pwsh -NoProfile -File "scripts/verify-ps1.ps1"', 0, 1);
      rememberCommand(s2, 'pwsh -NoProfile -File "scripts/verify-ps1.ps1"; git status', 0, 1);
      return s1.commands[0].v === true && s1.commands[0].m === false && hasVerified(s1) === true
        && s2.commands[0].v === false && s2.commands[0].m === true && hasVerified(s2) === false
        && isTrustedScriptVerifyCmd('pwsh -NoProfile -File "scripts/verify-ps1.ps1"', s1) === true
        && isTrustedScriptVerifyCmd('pwsh -NoProfile -File "scripts/verify-ps1.ps1"; git status', s2) === false;
    });
    await t("多段 && 拼接脚本路径：v 与 isTrustedScriptVerifyCmd 一致 fail-closed（不假定 cd 后路径不变）", () => {
      const s = mkSession(1, repo);
      rememberCommand(s, "cd .. && node scripts/verify-demo.mjs", 0, 1);
      return s.commands[0].v === false && isTrustedScriptVerifyCmd("cd .. && node scripts/verify-demo.mjs", s) === false && hasVerified(s) === false;
    });
    await t("已跟踪脚本工作区脏改或暂存脏改（不经 edit 工具改写 + git add）均不作可信验证，恢复干净后恢复", () => {
      const target = path.join(repo, "scripts", "verify-ps1.ps1");
      const cleanCheck = () => isTrustedScriptVerifyCmd("pwsh -NoProfile -File scripts/verify-ps1.ps1", mkSession(1, repo));
      const cleanBefore = cleanCheck(); // 先填充 ok:true 缓存，验证 mtime/size 缓存键失效
      fs.writeFileSync(target, "exit 0\n# unstaged tamper payload\n");
      const unstagedBlocked = !cleanCheck();
      execFileSync("git", ["add", "scripts/verify-ps1.ps1"], { cwd: repo, stdio: "pipe", timeout: 10_000 });
      const stagedBlocked = !cleanCheck(); // 暂存后工作区 vs 索引 diff 为空，仍须检出相对 HEAD 脏改
      fs.writeFileSync(target, "exit 0\n");
      execFileSync("git", ["add", "scripts/verify-ps1.ps1"], { cwd: repo, stdio: "pipe", timeout: 10_000 });
      const cleanAfter = cleanCheck();
      return cleanBefore && unstagedBlocked && stagedBlocked && cleanAfter;
    });
    await t("索引 skip-worktree/assume-unchanged 隐藏篡改与同尺寸+mtime 复原缓存绕过均拒绝，清除后恢复", () => {
      const rel = "scripts/verify-ps1.ps1", target = path.join(repo, rel);
      const orig = fs.readFileSync(target), st0 = fs.statSync(target);
      const mkTamper = (n) => { const b = Buffer.from(orig); for (let i = 0; i < n; i++) b[i] = b[i] ^ 0x20; return b; };
      const cleanCheck = () => isTrustedScriptVerifyCmd("pwsh -NoProfile -File scripts/verify-ps1.ps1", mkSession(1, repo));
      const gitIdx = (args) => execFileSync("git", args, { cwd: repo, stdio: "pipe", timeout: 10_000 });
      const writeSameMtime = (buf) => { fs.writeFileSync(target, buf); fs.utimesSync(target, st0.atimeMs / 1000, st0.mtimeMs / 1000); };
      try {
        const baseOk = cleanCheck(); // 先缓存干净内容 ok:true（以 sha1 为键，等长+mtime 复原不应命中）
        writeSameMtime(mkTamper(1));
        const sameStatBlocked = !cleanCheck();
        gitIdx(["update-index", "--assume-unchanged", "--", rel]);
        writeSameMtime(mkTamper(2)); // 新 sha1 不命中缓存 + status 被 assume-unchanged 隐藏，只靠 H 索引标志识别
        const auBlocked = !cleanCheck();
        gitIdx(["update-index", "--no-assume-unchanged", "--", rel]);
        gitIdx(["update-index", "--skip-worktree", "--", rel]);
        writeSameMtime(mkTamper(3));
        const swBlocked = !cleanCheck();
        gitIdx(["update-index", "--no-skip-worktree", "--", rel]);
        writeSameMtime(orig);
        return baseOk && sameStatBlocked && auBlocked && swBlocked && cleanCheck();
      } finally {
        try { gitIdx(["update-index", "--no-assume-unchanged", "--", rel]); } catch {}
        try { gitIdx(["update-index", "--no-skip-worktree", "--", rel]); } catch {}
        fs.writeFileSync(target, orig);
        gitIdx(["add", "--", rel]);
      }
    });
    await t("白名单脚本接 || true / ; git status 仍判遮蔽", () => {
      const s1 = mkSession(1, repo);
      rememberCommand(s1, "node scripts/verify-demo.mjs || true", 0, 1);
      const s2 = mkSession(1, repo);
      rememberCommand(s2, "node scripts/verify-demo.mjs; git status", 0, 1);
      return s1.commands[0].m === true && hasVerified(s1) === false && s2.commands[0].m === true && hasVerified(s2) === false;
    });
    await t("本会话编辑过该脚本后立即失效（记住会话编辑即作废）", () => {
      const s = mkSession(1, repo);
      rememberEdit(s, path.join(repo, "scripts", "verify-demo.mjs"));
      rememberCommand(s, "node scripts/verify-demo.mjs", 0, s.codeEditV);
      return s.commands[0].v === false && hasVerified(s) === false && isTrustedScriptVerifyCmd("node scripts/verify-demo.mjs", s) === false;
    });
    await t("未跟踪脚本 / 非 verify 命名脚本 / node -e / Temp 脚本 一律不算验证", () => {
      const s = mkSession(1, repo);
      return !isTrustedScriptVerifyCmd("node scripts/verify-untracked.mjs", s)
        && !isTrustedScriptVerifyCmd("node scripts/business.mjs", s)
        && !isTrustedScriptVerifyCmd('node -e "console.log(1)"', s)
        && !isTrustedScriptVerifyCmd("node scripts/verify-demo.mjs --collect-only", s)
        && !isTrustedScriptVerifyCmd(`node ${path.join(outside, "verify-evil.mjs")}`, s);
    });
    await t("白名单加固：危险 node flag/重定向/命令替换/子壳/非法 ExecutionPolicy 全拒，安全形态仍放行", () => {
      const s = mkSession(1, repo);
      const bad = [
        "node --import=./evil.mjs scripts/verify-demo.mjs",
        "node --require=./evil.cjs scripts/verify-demo.mjs",
        "node --loader=./evil.mjs scripts/verify-demo.mjs",
        "node --eval=x scripts/verify-demo.mjs",
        "node scripts/verify-demo.mjs $(evil)",
        "node scripts/verify-demo.mjs `evil`",
        "node scripts/verify-demo.mjs > out.txt",
        "node scripts/verify-demo.mjs < in.txt",
        "pwsh -NoProfile -ExecutionPolicy Hax -File scripts/verify-ps1.ps1",
        "pwsh -NoProfile -File scripts/verify-ps1.ps1 $(evil)",
        "pwsh -NoProfile -File scripts/verify-ps1.ps1 > out.txt",
        "pwsh -NoProfile -File scripts/verify-ps1.ps1 `evil`",
        "pwsh -NoProfile -File scripts/verify-ps1.ps1 < in.txt",
      ];
      return bad.every((c) => !isTrustedScriptVerifyCmd(c, s))
        && isTrustedScriptVerifyCmd("node --experimental-strip-types scripts/verify-demo.mjs --foo=bar", s)
        && isTrustedScriptVerifyCmd("pwsh -NoProfile -ExecutionPolicy Bypass -File scripts/verify-ps1.ps1", s);
    });
    await t("符号链接/junction 逃逸仓库根指向外部脚本被拒绝", () => {
      if (!fs.existsSync(path.join(repo, "linked-out"))) return true; // 平台不支持建链接时无逃逸面
      const s = mkSession(1, repo);
      return !isTrustedScriptVerifyCmd("node linked-out/verify-evil.mjs", s);
    });
    await t("显式无 exit（undefined）且无失败标记仍不误判为「跑赢」，只走 hasRanVerify 降级",
      () => {
        const s = mkSession(1, repo);
        rememberCommand(s, "node scripts/verify-demo.mjs", undefined, 1);
        return hasVerified(s) === false && hasRanVerify(s) === true;
      });
    await t("第6轮：脚本 mtime 晚于会话起始（会话期经 shell 改写/自恢复）不作可信，早于会话起始仍可信", () => {
      const target = path.join(repo, "scripts", "verify-demo.mjs");
      const mt = fs.statSync(target).mtimeMs;
      const sOld = mkSession(1, repo); sOld.createdAt = mt - 1000;
      const sNew = mkSession(1, repo); sNew.createdAt = mt + 1000;
      return isTrustedScriptVerifyCmd("node scripts/verify-demo.mjs", sOld) === false
        && isTrustedScriptVerifyCmd("node scripts/verify-demo.mjs", sNew) === true;
    });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
}

// ── 4) exit 缺失遥测计数：持久化累加不重复入账 ──
{
  const f = path.join(dataHome, "telemetry-test-stats.json");
  noteGateStats({ bashCommands: 3, exitUnknown: 2 }, f);
  noteGateStats({ bashCommands: 4, exitUnknown: 0 }, f);
  const a = JSON.parse(fs.readFileSync(f, "utf8"));
  await t("noteGateStats 支持 bashCommands/exitUnknown 累加", () => a.bashCommands === 7 && a.exitUnknown === 2);
  noteGateStats({ reviewPasses: 2 }, f);
  noteGateStats({ reviewPasses: 1, reviewRoundsTotal: 1 }, f);
  const rp = JSON.parse(fs.readFileSync(f, "utf8"));
  await t("noteGateStats 支持 reviewPasses 累加（审查必修率分母）", () => rp.reviewPasses === 3 && rp.reviewRoundsTotal === 1);
  const prevFile = process.env.KILO_GATE_STATS_FILE;
  try {
    process.env.KILO_GATE_STATS_FILE = f;
    const s = { cmdCount: 10, exitUnknownCount: 3 };
    flushExitTelemetry(s);
    flushExitTelemetry(s); // 无新增不得重复累加
    const b = JSON.parse(fs.readFileSync(f, "utf8"));
    await t("flushExitTelemetry 幂等推进游标、不重复累加", () => b.bashCommands === 17 && b.exitUnknown === 5);
  } finally {
    process.env.KILO_GATE_STATS_FILE = prevFile;
  }
}

await t("预计算读取辅助对纯函数一致（无回归偏移）",
  () => cmdIsVerify({ cmd: "npm test" }) === isVerifyCmd("npm test")
    && cmdExitMasked({ cmd: "npm test | tee x" }) === exitMasked("npm test | tee x"));

// ── 5) P0-2 tsc 静态诊断：直跑本地 tsc、单批单 flight、exit 2 有诊断不算运行失败、diagNotes 清理 ──
{
  await t("diagRunFailureOf：tsc exit 2 带行列 error TS 诊断不算运行失败，配置错/无 out 仍算失败",
    () => diagRunFailureOf({ code: 2 }, "a.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.") === false
      && diagRunFailureOf({ code: 2 }, "error TS5023: Unknown compiler option 'foo'.") === true
      && diagRunFailureOf({ code: 2 }, "") === true
      && diagRunFailureOf({ code: 2 }) === true);

  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "qg-tsc-proj-"));
  const realTsc = path.join(ROOT, "node_modules", "typescript", "bin", "tsc");
  const realTsLib = path.join(ROOT, "node_modules", "typescript", "lib", "tsc.js");
  try {
    await t("本机存在仓库本地 typescript 可供真实 tsc 实测", () => fs.existsSync(realTsc) && fs.existsSync(realTsLib));
    fs.writeFileSync(path.join(proj, "tsconfig.json"), JSON.stringify({
      compilerOptions: { strict: true, noEmit: true, target: "ES2022", module: "commonjs", types: [] },
      include: ["*.ts"],
    }));
    const aFile = path.join(proj, "a.ts");
    const bFile = path.join(proj, "b.ts");
    const cFile = path.join(proj, "c.ts");
    fs.writeFileSync(aFile, 'const x: number = "bad";\nexport { x };\n');
    fs.writeFileSync(bFile, "export const y: string = 123;\n");
    fs.writeFileSync(cFile, "export const z: number = 1;\n");
    const spawnLog = path.join(proj, "tsc-spawns.log");
    const fakeTscDir = path.join(proj, "node_modules", "typescript", "bin");
    fs.mkdirSync(fakeTscDir, { recursive: true });
    fs.writeFileSync(path.join(fakeTscDir, "tsc"),
      `const fs=require("node:fs");fs.appendFileSync(${JSON.stringify(spawnLog)},"run\\n");process.argv[1]=${JSON.stringify(realTsc)};require(${JSON.stringify(realTsLib)});\n`);
    const countSpawns = () => (fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, "utf8").trim().split("\n").filter(Boolean).length : 0);

    await t("localTscScript 优先命中本地入口；无本地 tsc 目录不回落 npx（返回 null）",
      () => localTscScript(proj) === path.join(fakeTscDir, "tsc") && localTscScript(os.tmpdir()) === null);
    await t("tsConfigDirOf 从子目录向上定位 tsconfig 目录", () => {
      fs.mkdirSync(path.join(proj, "sub"), { recursive: true });
      const subF = path.join(proj, "sub", "d.ts");
      fs.writeFileSync(subF, "export const d = 1;\n");
      return tsConfigDirOf(subF, proj) === proj;
    });
    await t("tsbuildInfoFor 按 sessionID 与 root 双重隔离且同参幂等", () => {
      const p1 = tsbuildInfoFor(proj, "sess-1");
      const p2 = tsbuildInfoFor(proj, "sess-2");
      const p1b = tsbuildInfoFor(proj, "sess-1");
      return !!p1 && !!p2 && p1 !== p2 && p1 === p1b && !p1.startsWith(proj);
    });

    const s = mkSession(1, proj);
    s.sid = "sess-tsc-main";
    const m1 = await tsDiagnoseBatch([aFile, bFile, cFile], proj, s);
    await t("单批 3 个 TS 文件只 spawn 1 次 tsc", () => m1 !== null && countSpawns() === 1);
    await t("a/b 检出 TS2322 诊断、c 无诊断；exit 2 未误记「tsc 运行失败」降级", () =>
      m1.get(aFile).some((l) => l.includes("TS2322")) && m1.get(bFile).some((l) => l.includes("TS2322"))
      && m1.get(cFile).length === 0 && !s.degradations.some((d) => JSON.stringify(d).includes("tsc 运行失败")));

    // 并发 3 路调用 runTscOnce 共享同一 flight → 只多 spawn 1 次
    const before = countSpawns();
    await Promise.all([runTscOnce(proj, mkSession(1, proj)), runTscOnce(proj, mkSession(1, proj)), runTscOnce(proj, mkSession(1, proj))]);
    await t("并发 3 路 runTscOnce 共享同一单飞 Promise（仅新增 1 次 spawn）", () => countSpawns() === before + 1);

    // 修复 a.ts 后重跑：diagNotes 清除 a，保留未修的 b
    fs.writeFileSync(aFile, "const x: number = 1;\nexport { x };\n");
    s.codeEditV = 2;
    s.pendingDiags.add(aFile);
    await runDiags(s, undefined, proj);
    await t("修复文件后 diagNotes 删除旧诊断、未修文件诊断仍保留、completedForDiagV 推进到当前 codeEditV",
      () => !s.diagNotes.has(aFile) && s.diagNotes.has(bFile) && s.completedForDiagV === 2 && diagCoversLastEdit(s, 2) === true);
    await t("completedForDiagV 落后于 codeEditV 时 diagCoversLastEdit 判不新鲜",
      () => diagCoversLastEdit({ ...s, codeEditV: 3 }, 3) === false);

    // flushDiags 端到端：把 b 修好只剩 c 无错 → 全部清净返回 null（旧 diagNotes 不残留）
    fs.writeFileSync(bFile, "export const y: string = 'ok';\n");
    s.codeEditV = 3;
    s.pendingDiags.add(bFile);
    const fl = await flushDiags(s, proj);
    await t("flushDiags 修复后返回 null（无残留诊断）且批量多文件仅一次 tsc 调用", () =>
      fl === null && s.diagNotes.size === 0 && s.pendingDiags.size === 0);

    // 第6轮查漏补缺：预算耗尽时后台仍忙（pending 已被 runDiags 取空、diagNotes 暂空）不得静默返回 null
    await t("第6轮：flushDiags 超预算且后台仍在跑时记录降级并返回非空告警（不伪装干净）", async () => {
      const sStale = mkSession(1, proj);
      sStale.diagBusy = true;
      const realNow = Date.now; let tick = 0;
      Date.now = () => (tick += 15000);
      try {
        const r = await flushDiags(sStale, proj);
        return typeof r === "string" && r.includes("后台诊断未在预算内覆盖末次编辑")
          && sStale.degradations.some((d) => JSON.stringify(d).includes("交付冲刷诊断不新鲜"))
          && sStale.diagBusy === true;
      } finally { Date.now = realNow; }
    });

    // 预算耗尽（首组即耗尽）：文件退回 pendingDiags，不推进 completedForDiagV
    const sB = mkSession(5, proj);
    sB.completedForDiagV = 0;
    sB.pendingDiags.add(aFile);
    sB.pendingDiags.add(cFile);
    const beforeB = countSpawns();
    const rb = await runDiags(sB, () => false, proj);
    await t("交付冲刷预算耗尽时未跑文件退回 pendingDiags 且不推进 completedForDiagV",
      () => sB.pendingDiags.size === 2 && sB.completedForDiagV === 0 && rb.pending === 2 && countSpawns() === beforeB);

    // 预算在首组成功后耗尽：当前组剩余 + 后续 ts 组 + others 全部退回 pendingDiags
    fs.mkdirSync(path.join(proj, "sub2"), { recursive: true });
    fs.writeFileSync(path.join(proj, "sub2", "tsconfig.json"), JSON.stringify({
      compilerOptions: { strict: true, noEmit: true, target: "ES2022", module: "commonjs", types: [] },
      include: ["*.ts"],
    }));
    const dFile = path.join(proj, "sub2", "d.ts");
    const eFile = path.join(proj, "sub2", "e.ts");
    const otherJs = path.join(proj, "other.js");
    fs.writeFileSync(dFile, "export const d = 1;\n");
    fs.writeFileSync(eFile, "export const e = 2;\n");
    fs.writeFileSync(otherJs, "export const j = 3;\n");
    const sB2 = mkSession(6, proj);
    sB2.completedForDiagV = 0;
    sB2.pendingDiags.add(dFile); sB2.pendingDiags.add(aFile); sB2.pendingDiags.add(eFile); sB2.pendingDiags.add(otherJs);
    const beforeB2 = countSpawns();
    let budgetCalls = 0;
    const rb2 = await runDiags(sB2, () => (++budgetCalls) === 1, proj);
    await t("预算在首组成功后耗尽：首组完成，后续 ts 组与 others 全部退回且不推进覆盖",
      () => budgetCalls === 2 && countSpawns() === beforeB2 + 1
        && !sB2.pendingDiags.has(dFile) && !sB2.pendingDiags.has(eFile) && sB2.pendingDiags.has(aFile) && sB2.pendingDiags.has(otherJs)
        && sB2.pendingDiags.size === 2 && sB2.completedForDiagV === 0 && rb2.processed === 2 && rb2.pending === 2);

    // 再次审查补漏：相对路径按传入 root（而非宿主 cwd）解析 tsconfig 与诊断归属
    await t("tsConfigDirOf / runDiags 对相对 file 按 root 解析并命中对应诊断", async () => {
      const relFile = path.join(proj, "rel.ts");
      fs.writeFileSync(relFile, 'const r: number = "bad";\nexport { r };\n');
      if (path.resolve(tsConfigDirOf("rel.ts", proj)) !== path.resolve(proj)) return false;
      const sRel = mkSession(7, proj);
      sRel.pendingDiags.add("rel.ts");
      const rr = await runDiags(sRel, undefined, proj);
      return rr.pending === 0 && (sRel.diagNotes.get("rel.ts") || []).some((l) => l.includes("TS2322"));
    });

    // 再次审查补漏：runDiags 异常路径把已 clear 的未处理文件退回 pendingDiags，不静默丢失
    await t("runDiags 中途异常进入 catch 时文件退回 pendingDiags 且不推进覆盖", async () => {
      const crashDir = path.join(proj, "crash-no-tsconfig");
      fs.mkdirSync(crashDir, { recursive: true });
      const sCrash = mkSession(9, crashDir);
      sCrash.completedForDiagV = 0;
      sCrash.diagNotes = { delete() { throw new Error("simulated diag crash"); }, set() {}, get size() { return 0; } };
      sCrash.pendingDiags.add(path.join(crashDir, "c1.ts"));
      sCrash.pendingDiags.add(path.join(crashDir, "c2.ts"));
      const rc = await runDiags(sCrash, undefined, crashDir);
      return rc.pending === 2 && sCrash.pendingDiags.size === 2 && sCrash.diagBusy === false && sCrash.completedForDiagV === 0;
    });
  } finally {
    fs.rmSync(proj, { recursive: true, force: true });
  }

  // 无本地 typescript 目录：快速跳过且不联网 npx
  {
    const emptyProj = fs.mkdtempSync(path.join(os.tmpdir(), "qg-tsc-empty-"));
    try {
      fs.writeFileSync(path.join(emptyProj, "tsconfig.json"), '{"compilerOptions":{"noEmit":true},"files":["x.ts"]}');
      const xFile = path.join(emptyProj, "x.ts");
      fs.writeFileSync(xFile, "export const x = 1;\n");
      const sE = mkSession(1, emptyProj);
      sE.pendingDiags.add(xFile);
      const t0 = Date.now();
      await runDiags(sE, undefined, emptyProj);
      const dt = Date.now() - t0;
      await t("本地无 typescript 时直接跳过 tsc（<3s、零联网、不记运行失败降级、不留残余诊断）",
        () => dt < 3000 && sE.diagNotes.size === 0
          && sE.degradations.some((d) => JSON.stringify(d).includes("tsc 不可用"))
          && !sE.degradations.some((d) => JSON.stringify(d).includes("tsc 运行失败")));
      await t("tsc 失败不推进 completedForDiagV：文件退回 pendingDiags 且交付冲刷显式告警未完成",
        async () => {
          const flE = await flushDiags(sE, emptyProj);
          return sE.pendingDiags.has(xFile) && sE.pendingDiags.size === 1 && (sE.completedForDiagV ?? 0) === 0
            && diagCoversLastEdit(sE, 1) === false
            && typeof flE === "string" && flE.includes("静态诊断未完成：1 个文件未诊断")
            && sE.degradations.some((d) => JSON.stringify(d).includes("交付冲刷未完成静态诊断"));
        });
      await t("tsc 工具可用性不缓存负结果：同 root 后补本地 tsc 后下一轮诊断立即恢复", async () => {
        fs.mkdirSync(path.join(emptyProj, "node_modules", "typescript", "bin"), { recursive: true });
        fs.writeFileSync(path.join(emptyProj, "node_modules", "typescript", "bin", "tsc"),
          `process.argv[1]=${JSON.stringify(realTsc)};require(${JSON.stringify(realTsLib)});\n`);
        fs.writeFileSync(path.join(emptyProj, "x.ts"), 'const x: number = "bad";\nexport { x };\n');
        const sE2 = mkSession(2, emptyProj);
        sE2.pendingDiags.add(xFile);
        await runDiags(sE2, undefined, emptyProj);
        return (sE2.diagNotes.get(xFile) || []).some((l) => l.includes("TS2322")) && sE2.pendingDiags.size === 0;
      });
    } finally {
      fs.rmSync(emptyProj, { recursive: true, force: true });
    }
  }
}

// ── 4) O(n) 预计算等价回归（pipefail 游标 / echoMarker 缓存 / extractUserAsks 有界切片）──
{
  const cases = [
    ["echo \"verify-skipped: 已人工核对\"", [false, true, true, false]],
    ["echo \"review-accepted: 接受残余\"", [false, true, false, true]],
    ["echo `review-accepted: x`", [false, true, false, true]],
    ["echo (verify-skipped: a)", [false, true, true, false]],
    ["echo ((verify-skipped: b))", [false, true, true, false]],
    ["foo (echo verify-skipped: c)", [false, false, false, false]],
    ["echo verify-skipped: d && ls", [false, false, true, false]],
    ["echo verify-skipped: e; ls", [false, false, true, false]],
    ["\\( echo verify-skipped: f", [false, false, false, false]],
    ["{ echo review-accepted: g; }", [false, false, false, false]],
    ["x{ echo review-accepted: h; }", [false, false, false, false]],
    ["set -o pipefail; false | cat", [false, false, false, false]],
    ["set -o pipefail; false | cat | grep x", [false, false, false, false]],
    ["set -o pipefail; false | set +o pipefail | cat", [false, true, false, false]],
    ["set +o pipefail; false | set -o pipefail | cat", [false, true, false, false]],
    ["set -euo pipefail; false | cat", [false, false, false, false]],
    ["set -o pipefail; set +o pipefail; false | cat", [false, true, false, false]],
    ["set -o pipefail; false | cat; set +o pipefail; false | cat", [false, true, false, false]],
    ["false | cat", [false, true, false, false]],
    ["npm test | cat", [true, true, false, false]],
  ];
  await t("pipefail/echoMarker 20 例对抗输入 v/m/sk/ra 与 HEAD 基线逐值一致（含跨管道 set 边界）",
    () => cases.every(([cmd, exp]) => {
      const s = mkSession(1);
      rememberCommand(s, cmd, 0, 1);
      const c = s.commands[0];
      return JSON.stringify([c.v, c.m, c.sk, c.ra]) === JSON.stringify(exp);
    }));
  await t("echoMarker 单条缓存跨不同命令交替调用无串扰、正/负标记查询一致", () => {
    const sa = mkSession(1), sb = mkSession(1);
    for (let i = 0; i < 50; i++) {
      rememberCommand(sa, `echo "verify-skipped: round ${i}"`, 0, 1);
      rememberCommand(sb, `echo "review-accepted: round ${i}"`, 0, 1);
      if (sa.commands.at(-1).sk !== true || sa.commands.at(-1).ra !== false) return false;
      if (sb.commands.at(-1).sk !== false || sb.commands.at(-1).ra !== true) return false;
    }
    return hasSkipMarker(sa) === true && hasAcceptMarker(sa) === false
      && hasSkipMarker(sb) === false && hasAcceptMarker(sb) === true;
  });
  await t("echoMarkerHit 的 \\' 检查基于剥离 heredoc 与续行折叠后的 rawSrc（heredoc 体内 \\\\' 不误拒后续 echo 标记）", () => {
    const hd = [
      ["cat <<'EOF'\na\\'b\nEOF\necho \"verify-skipped: hd1\"", [false, true, true, false]],
      ["cat <<EOF\na\\'b\nEOF\necho \"verify-skipped: hd2\"; ls", [false, false, true, false]],
      ["cat <<'EOF'\nok body\nEOF\necho \"review-accepted: hd3\"", [false, true, false, true]],
      ["echo \\' && echo \"verify-skipped: outside\"", [false, true, false, false]],
      ["cat <<EOF\nx\nEOF\necho \\\n'no\n", [false, true, false, false]],
    ];
    return hd.every(([cmd, exp]) => {
      const s = mkSession(1);
      rememberCommand(s, cmd, 0, 1);
      const c = s.commands[0];
      return JSON.stringify([c.v, c.m, c.sk, c.ra]) === JSON.stringify(exp);
    });
  });
  await t("长多管道前缀（5000 段）exitMasked 有界完成且 pipefail 判定精确（pipefail 开=false、关=true）", () => {
    const head = "set -o pipefail; ";
    const pipes = "false | cat; ".repeat(5000);
    const onT0 = Date.now();
    const onRes = exitMasked(head + pipes);
    const onMs = Date.now() - onT0;
    const offRes = exitMasked("set -o pipefail; false | cat; set +o pipefail; " + pipes);
    return onRes === false && offRes === true && onMs < 2000;
  });

  const userMsg = (text, id) => ({ info: { role: "user", id: id || "m" }, parts: [{ type: "text", text }] });
  await t("extractUserAsks emoji 码点边界（240 不折、241 切 240+… 且无半代理对、超长串一致）", () => {
    const exact = extractUserAsks([userMsg("😀".repeat(240))]);
    const over = extractUserAsks([userMsg("😀".repeat(241))]);
    const huge = extractUserAsks([userMsg("😀".repeat(5000))]);
    return exact.length === 1 && exact[0] === "😀".repeat(240) && !exact[0].endsWith("…")
      && over.length === 1 && over[0] === "😀".repeat(240) + "…" && Array.from(over[0]).length === 241
      && huge.length === 1 && huge[0] === "😀".repeat(240) + "…";
  });
  await t("extractUserAsks 去重在截断前（仅 240 码点后不同的两条修订原话均保留，完全重复合并）", () => {
    const p = "同".repeat(300);
    const a = p + "版本甲", b = p + "版本乙";
    const r = extractUserAsks([userMsg(a), userMsg(b), userMsg(a)]);
    return r.length === 2 && r[0] === r[1] && Array.from(r[0]).length === 241 && r[0].endsWith("…");
  });
}

// ── 查漏补缺（2026-12-31）：出口门禁 question 工具段精确状态判定（防误吞其它工具名/已完成或报错态）──
// 放在本拆出测试文件而非 test-quality-gate.mjs，遵循该套件「行数护栏优先拆测试文件」约定。
{
  const fn = mod._export?.isPendingQuestionToolPart;
  await t("isPendingQuestionToolPart 识别 pending/running 的 question 工具段", () =>
    typeof fn === "function" &&
    fn({ type: "tool", tool: "question", state: { status: "pending" } }) === true &&
    fn({ type: "tool", tool: "question", state: { status: "running" } }) === true);
  await t("isPendingQuestionToolPart 排除 completed/error/带 error 字段", () =>
    typeof fn === "function" &&
    fn({ type: "tool", tool: "question", state: { status: "completed" } }) === false &&
    fn({ type: "tool", tool: "question", state: { status: "error" } }) === false &&
    fn({ type: "tool", tool: "question", state: { status: "pending", error: "aborted" } }) === false);
  await t("isPendingQuestionToolPart 精确匹配 question 工具名且忽略非 tool 段/空值", () =>
    typeof fn === "function" &&
    fn({ type: "tool", tool: "questionnaire", state: { status: "pending" } }) === false &&
    fn({ type: "tool", tool: "my_question_tool", state: { status: "running" } }) === false &&
    fn({ type: "text", text: "question" }) === false &&
    fn(null) === false &&
    fn({}) === false);
}

fs.rmSync(dataHome, { recursive: true, force: true });
console.log(`\n${fail === 0 ? "✅" : "❌"} quality-gate-verify 回归：${pass} 通过 / ${fail} 失败`);
if (fail > 0) console.log(`失败用例：\n  - ${failed.join("\n  - ")}`);
process.exitCode = fail === 0 ? 0 : 1;
