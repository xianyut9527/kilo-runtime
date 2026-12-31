#!/usr/bin/env node
// 统一离线测试入口（2026-10-08 补）。
// 背景：此前没有「一键跑全套」，且各测试调用口径不一致——scripts/test-circuit-breaker.mjs
// 直接 import lib/hx-client.ts，必须 `node --experimental-strip-types`；其余 scripts 测试用
// esbuild 打包 .ts 所以裸 node 可跑；provider 的两个测试又要以 provider/hx-failover 为 cwd。
// naive「裸 node 循环跑全套」会对 circuit-breaker 假失败 → 误判套件损坏，或跳过它导致
// 断路器（可靠性关键件）覆盖静默消失。本 runner 统一编排，按各测试所需 flag/cwd 正确调用。
//
// 用法：node scripts/run-all-tests.mjs    （全绿退出 0；任一失败退出 1 并打印失败尾部）
// 可选 env：
//   KILO_TEST_NODE        受支持的 node 绝对路径（默认先用当前进程 node；当前 node 不受支持时
//                         自动发现 hermes/LOCALAPPDATA/PATH 下 Node 22.18+ 并用它跑所有套件）
//   KILO_TEST_CONCURRENCY 并发套件数 1..8（默认 4 并发，完成一套立即打印进度 [已完成/总数]；
//                         设 1 回到串行；>8 纯整数钳到 8）
//   KILO_TEST_ONLY        逗号分隔 label 子串，只跑匹配套件（无匹配直接报错，不静默假绿）
//   KILO_TEST_SKIP        逗号分隔 label 子串，显式豁免（先 ONLY 过滤、后 SKIP 豁免；
//                         豁免后 0 个套件可执行时同样报错退出 1，不输出 0 通过假绿）
// 约束：只编排、绝不改任何被测脚本；联网 e2e（provider/hx-failover/e2e-rescue.mjs）刻意排除
//       （只收 test-*.mjs）。Windows 上 test-db-maintain 内部 spawn bash，需在 bash 可用的
//       环境（Git Bash）里跑本 runner——与被测脚本自身的既有依赖一致，非本 runner 新增。
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertTestRuntime } from "./runtime-guard.mjs";
import { resolveTestNode, parseConcurrency, concurrencyWarning, filterJobs, formatDurationMs, supportsTestRuntime } from "./runtime-guard.mjs";

// 版本守卫（2026-12-10）：与 test-plugin-contract 对齐到 22.18+/23.6+/24+。
// 2026-12-29 P1-2：当前进程 node 已受支持且未显式指定 KILO_TEST_NODE 时照旧直接 assertTestRuntime 放行；
// 当前进程 node 不受支持（如 PATH node14）且未设 KILO_TEST_NODE 时不再模块加载即 exit，交由 main →
// resolveTestNode 自动发现本机 Node 22（发现失败则清晰报错 exit 1）；显式 KILO_TEST_NODE 同样由 main 探测校验。
if (!process.env.KILO_TEST_NODE?.trim() && supportsTestRuntime()) assertTestRuntime();

const HERE = path.dirname(fileURLToPath(import.meta.url)); // .../scripts
const ROOT = path.dirname(HERE);                            // 仓库根
const TEST_TIMEOUT_MS = 600_000;
const EXIT_DRAIN_GRACE_MS = 1000; // exit 后等 close 排空管道尾部输出的宽限（孙进程继承 stdio 时兜底）

const nonEmptyLines = (s) => String(s).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
// 摘要优先取「计数/结论」行（passed/通过/✅/PASS/N⁄M/false=N），避免误取到负向用例的
// 中途日志（如 test-memory-sync 会打印「FAIL: 未知 kind」这类**预期拒绝**行，测试实为通过）。
// 显式排除否定表述（未通过/不通过/0 passed/not passed），防止「未通过检查项 0」这类行冒充 PASS 摘要。
const NEGATED_SUMMARY_RE = /未通过|不通过|\b0\s+passed\b|\bnot\s+passed\b/i;
const summaryLine = (s) => {
  const lines = nonEmptyLines(s);
  const tally = [...lines].reverse().find((l) => !NEGATED_SUMMARY_RE.test(l) && /passed|通过|✅|\bPASS\b|\d+\s*\/\s*\d+|false=\d+/i.test(l));
  return tally ?? lines[lines.length - 1] ?? "";
};

// ── 收集离线测试任务：{ label, cwd, args } ──────────────────────────────
function collectJobs() {
  const jobs = [];
  // scripts/test-*.mjs：裸 node 从仓库根跑；唯 circuit-breaker 需原生类型剥离 flag。
  for (const f of fs.readdirSync(HERE).filter((n) => /^test-.*\.mjs$/.test(n)).sort()) {
    const needsStrip = /circuit-breaker/.test(f);
    jobs.push({
      label: `scripts/${f}`,
      cwd: ROOT,
      args: [...(needsStrip ? ["--experimental-strip-types"] : []), path.join(HERE, f)],
      // 真实 SQLite/多次完整维护套件在本机实测约 664s；600s 会把正确结果误判为超时。
      timeoutMs: f === "test-db-maintain.mjs" ? 900_000 : 600_000,
    });
  }
  // provider/hx-failover/test-*.mjs：以该目录为 cwd（相对 import dist/src）。
  const PROV = path.join(ROOT, "provider", "hx-failover");
  if (fs.existsSync(PROV)) {
    for (const f of fs.readdirSync(PROV).filter((n) => /^test-.*\.mjs$/.test(n)).sort()) {
      jobs.push({ label: `provider/hx-failover/${f}`, cwd: PROV, args: [path.join(PROV, f)] });
    }
  }
  return jobs;
}

// 执行单个 job：以 close 事件结算（stdio 已排空，尾部输出不会丢）；
// exit 后若孙进程继承 stdio 导致 close 迟迟不来，由 EXIT_DRAIN_GRACE_MS 有界兜底结算（不挂死）。
// stdout/stderr 按到达顺序拼接到同一输出串（诊断尾部与摘要只关心文本顺序）。
// 任何路径（exit 兜底 / close / error / 超时兜底）都必须且只能 settle 一次。
function runOneJob(job, { node, env, timeoutDefaultMs, exitDrainGraceMs, spawnImpl }) {
  return new Promise((resolve) => {
    const label = job.label;
    const timeoutMs = job.timeoutMs ?? timeoutDefaultMs ?? TEST_TIMEOUT_MS;
    const drainGraceMs = exitDrainGraceMs ?? EXIT_DRAIN_GRACE_MS;
    const startedAt = Date.now();
    let child;
    try {
      child = spawnImpl(node, job.args ?? [], {
        cwd: job.cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (e) {
      resolve({
        job,
        label,
        pass: false,
        code: null,
        signal: null,
        timedOut: false,
        spawnError: true,
        forceSettled: false,
        output: `spawn error: ${e?.message ?? e}`,
        durationMs: Date.now() - startedAt,
        timeoutMs,
      });
      return;
    }

    let output = "";
    let settled = false;
    let timedOut = false;
    let spawnError = false;
    let forceSettled = false;
    let timeoutTimer = null;
    let forceTimer = null;
    let exitGraceTimer = null;

    const finish = ({ code = null, signal = null, error = null, force = false } = {}) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (forceTimer) clearTimeout(forceTimer);
      if (exitGraceTimer) clearTimeout(exitGraceTimer);
      if (force) forceSettled = true;
      if (error) {
        spawnError = true;
        const msg = `spawn error: ${error?.message ?? error}`;
        output += `${output && !output.endsWith("\n") ? "\n" : ""}${msg}`;
      }
      try { child.stdout?.destroy(); } catch { /* 清理失败不影响结算 */ }
      try { child.stderr?.destroy(); } catch { /* 清理失败不影响结算 */ }
      // 任何 timedOut 一律 FAIL（即使子进程忽略信号后以 0 退出）。
      const pass = code === 0 && !timedOut && !spawnError && !forceSettled;
      resolve({
        job,
        label,
        pass,
        code,
        signal,
        timedOut,
        spawnError,
        forceSettled,
        output,
        durationMs: Date.now() - startedAt,
        timeoutMs,
      });
    };

    try {
      child.stdout?.on("data", (d) => { output += String(d); });
      child.stderr?.on("data", (d) => { output += String(d); });
    } catch { /* 自定义 spawnImpl 可能不带可读流 */ }

    child.on("error", (error) => {
      finish({ code: null, error });
    });
    child.on("close", (code, signal) => {
      finish({ code, signal });
    });
    child.on("exit", (code, signal) => {
      // 不再在 exit 立即 destroy 流（管道里可能还有未读尾部输出）：等 close，宽限兜底。
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
      if (settled) return;
      exitGraceTimer = setTimeout(() => {
        if (!settled) finish({ code, signal });
      }, drainGraceMs);
    });

    timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      try {
        if (process.platform === "win32") {
          // 最佳努力整树终止；taskkill 失败/不存在时回退直接 kill（3000ms 兜底结算）。
          const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
          const fallbackKill = () => { try { child.kill("SIGKILL"); } catch { /* 忽略 */ } };
          killer.on?.("error", fallbackKill);
          killer.on?.("exit", (kcode) => { if (kcode !== 0) fallbackKill(); });
        } else {
          // POSIX 无进程组：先尽力杀直接子代（bash 包装层的孙进程），再 SIGKILL 直接子进程。
          try {
            const killer = spawn("pkill", ["-KILL", "-P", String(child.pid)], { stdio: "ignore" });
            killer.on?.("error", () => {});
          } catch { /* pkill 不可用忽略 */ }
          child.kill("SIGKILL");
        }
      } catch { /* 忽略 kill 失败，走兜底定时器 */ }
      forceTimer = setTimeout(() => {
        if (!settled) finish({ code: null, force: true });
      }, 3000);
    }, timeoutMs);
  });
}

// 执行一批 job。options: { node, concurrency, timeoutDefaultMs, env, spawnImpl, log }
// - concurrency <= 1：串行，每个 job 完成立即打印结果（格式与历史逐字节一致）。
// - concurrency > 1：受限 worker 池（最多 concurrency 个在飞），每个 job 完成立即打印进度
//   （行尾追加 [完成序号/总数]，保留行首 "  PASS  "/"  FAIL  " 与 label 位置便于外部解析）；
//   单条结果（含 FAIL 尾部多行）拼成单个字符串一次 log 调用，避免并发完成时不同套件尾部交织。
//   返回的 results 数组始终按 jobs 原顺序填充（不受完成先后影响）。
export async function runJobs(jobs = [], options = {}) {
  const node = options.node ?? process.execPath;
  const env = options.env ?? process.env;
  const rawConcurrency = options.concurrency ?? parseConcurrency(env);
  const concurrency = Math.min(8, Math.max(1, Math.floor(Number(rawConcurrency) || 1)));
  const timeoutDefaultMs = options.timeoutDefaultMs ?? TEST_TIMEOUT_MS;
  const exitDrainGraceMs = options.exitDrainGraceMs ?? EXIT_DRAIN_GRACE_MS;
  const spawnImpl = options.spawnImpl ?? spawn;
  const log = options.log ?? console.log;

  const printResult = (r, tag = "") => {
    const dur = formatDurationMs(r.durationMs).padStart(7);
    const suffix = tag ? `  ${tag}` : "";
    if (r.pass) {
      log(`  PASS  ${r.label.padEnd(40)} ${dur} ${summaryLine(r.output).slice(0, 56)}${suffix}`);
      return;
    }
    const why = r.timedOut
      ? `timeout ${r.timeoutMs}ms`
      : r.spawnError ? "spawn error" : r.signal ? `signal ${r.signal}` : `exit ${r.code}`;
    const lines = [`  FAIL  ${r.label.padEnd(40)} ${dur} (${why})${suffix}`];
    const all = nonEmptyLines(r.output);
    const tail = all.slice(-12);
    if (all.length > tail.length) lines.push(`        …（省略前 ${all.length - tail.length} 行，共 ${all.length} 行输出）`);
    // 失败尾部加 `| ` 前缀：子套件输出里的独占 `exit: N` 行不会再被 QG exitCodeOf 当成
    // 本 runner 的退出码（main 收尾打印的 `exit: N` 才是唯一可匹配行）。
    tail.forEach((l) => lines.push(`        | ${l}`));
    log(lines.join("\n"));
  };

  const runCtx = { node, env, timeoutDefaultMs, exitDrainGraceMs, spawnImpl };
  const results = new Array(jobs.length);

  if (concurrency <= 1) {
    for (let i = 0; i < jobs.length; i++) {
      const r = await runOneJob(jobs[i], runCtx);
      results[i] = r;
      printResult(r);
    }
    return results;
  }

  let nextIndex = 0;
  let completed = 0;
  const workerCount = Math.min(concurrency, Math.max(1, jobs.length));
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const idx = nextIndex++;
      if (idx >= jobs.length) return;
      const r = await runOneJob(jobs[idx], runCtx);
      results[idx] = r;
      // JS 单线程：自增 completed 与 printResult 之间无 await，序号即完成顺序 1..N 连续无重号。
      printResult(r, `[${++completed}/${jobs.length}]`);
    }
  });
  await Promise.all(workers);
  return results;
}

// 统一入口（env/deps 可注入便于离线测试）：resolveTestNode → ONLY 过滤 → SKIP 豁免 → runJobs → 汇总。
export async function main(env = process.env, deps = {}) {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;

  let testNode;
  try {
    testNode = resolveTestNode(env, { spawnSync: deps.spawnSync });
  } catch (e) {
    error(String(e?.message ?? e));
    process.exitCode = 1;
    return 1;
  }

  const concurrency = parseConcurrency(env);
  const warn = concurrencyWarning(env);
  if (warn) error(warn);

  const allJobs = (deps.collectJobs ?? collectJobs)();
  const onlyStr = String(env?.KILO_TEST_ONLY ?? "");
  const jobs = filterJobs(allJobs, onlyStr);
  if (onlyStr.trim() && jobs.length === 0) {
    error(`[run-all-tests] KILO_TEST_ONLY=${JSON.stringify(onlyStr)} 未匹配任何测试套件；可用 label：`);
    for (const j of allJobs) error(`  - ${j.label}`);
    process.exitCode = 1;
    return 1;
  }

  const skipPatterns = String(env?.KILO_TEST_SKIP ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const skipped = [];
  const activeJobs = [];
  const nodeNote = testNode.explicit
    ? `，KILO_TEST_NODE=${testNode.node}`
    : testNode.autoDetected ? `，自动发现 ${testNode.node}` : "";
  log(`== 统一离线测试：${jobs.length} 个（node ${testNode.version ?? process.versions.node}${nodeNote}，concurrency=${concurrency}）==`);
  for (const j of jobs) {
    const skipHit = skipPatterns.find((p) => j.label.includes(p));
    if (skipHit) {
      skipped.push(j.label);
      log(`  SKIP  ${j.label.padEnd(40)} (KILO_TEST_SKIP=${skipHit})`);
    } else {
      activeJobs.push(j);
    }
  }
  if (activeJobs.length === 0) {
    // 任何 0 实际执行路径（零套件可发现 / 全部被 SKIP 豁免）都不能输出「0 passed」并 exit 0 假绿。
    if (jobs.length === 0) {
      error(`[run-all-tests] 未发现任何可执行的测试套件（已选 0 个）——拒绝以 exit 0 假绿；请检查测试文件或 KILO_TEST_ONLY。`);
    } else {
      error(`[run-all-tests] KILO_TEST_SKIP=${JSON.stringify(String(env?.KILO_TEST_SKIP ?? ""))} 豁免了全部 ${jobs.length} 个已选测试套件，无任何实际执行——拒绝以 exit 0 假绿；请调整 KILO_TEST_SKIP 或 KILO_TEST_ONLY。`);
    }
    process.exitCode = 1;
    return 1;
  }

  const startedAt = Date.now();
  // 子任务 env 同步受支持 node：前置其目录到 PATH（Windows 尊重既有 Path 键名避免双 PATH 键）
  // 并注入 KILO_TEST_NODE（runtime-guard / QG node22Bin），不改入参 env；显式 KILO_NODE 不覆盖。
  const jobEnv = { ...env };
  // 大小写变体 PATH/Path 的值不丢弃而是去重合并（Git-Bash/MSYS 父进程可能同时存在两键，旧实现
  // delete 掉非选中键会整段丢失其值，子套件 spawnSync 的 where/tasklist/powershell 等系统依赖
  // ENOENT 假失败）；合并逐段剥引号/空白、丢空段（防空段把子进程 bin 解析扩到 cwd）、
  // win32 大小写不敏感去重；目标 node 目录前置且不重复（已在 PATH 中则移到首位）。
  const pathKeys = Object.keys(jobEnv).filter((k) => k.toUpperCase() === "PATH");
  const pathKey = "PATH" in jobEnv ? "PATH" : (pathKeys[0] ?? (process.platform === "win32" ? "Path" : "PATH"));
  const normSeg = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  const segSeen = new Set();
  const segs = [];
  const pushSeg = (raw) => {
    const seg = String(raw ?? "").trim().replace(/^"|"$/g, "");
    const key = normSeg(seg);
    if (!seg || segSeen.has(key)) return;
    segSeen.add(key);
    segs.push(seg);
  };
  for (const seg of String(jobEnv[pathKey] ?? "").split(path.delimiter)) pushSeg(seg);
  for (const k of pathKeys) {
    if (k === pathKey) continue;
    for (const seg of String(jobEnv[k] ?? "").split(path.delimiter)) pushSeg(seg);
    delete jobEnv[k];
  }
  const nodeDir = path.dirname(testNode.node);
  const nodeIdx = segs.findIndex((s) => normSeg(s) === normSeg(nodeDir));
  if (nodeIdx >= 0) segs.splice(nodeIdx, 1);
  else segSeen.add(normSeg(nodeDir));
  segs.unshift(nodeDir);
  jobEnv[pathKey] = segs.join(path.delimiter);
  jobEnv.KILO_TEST_NODE = testNode.node;
  const results = await runJobs(activeJobs, {
    node: testNode.node,
    concurrency,
    timeoutDefaultMs: TEST_TIMEOUT_MS,
    env: jobEnv,
    spawnImpl: deps.spawnImpl,
    log,
  });
  const wallMs = Date.now() - startedAt;
  const pass = results.filter((r) => r.pass).length;
  const failed = results.filter((r) => !r.pass).map((r) => r.label);

  log(`\n${pass} passed, ${failed.length} failed, ${skipped.length} skipped / ${jobs.length} total${failed.length ? `；失败：${failed.join(", ")}` : ""}`);
  log(`wall=${formatDurationMs(wallMs)} executed=${results.length} skipped=${skipped.length} concurrency=${concurrency}`);
  const code = failed.length ? 1 : 0;
  process.exitCode = code;
  return code;
}

// 主模块判定要抗 symlink / Windows 盘符大小写 / 相对路径 / 8.3 短路径：
// resolve 相等 或 realpath 相等任一成立即视为直接执行（realpath 失败时 resolve 兜底仍可命中）。
function isMainModule() {
  const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  const selfPath = fileURLToPath(import.meta.url);
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  try {
    if (norm(path.resolve(entryArg)) === norm(path.resolve(selfPath))) return true;
  } catch { /* 回退 realpath 口径 */ }
  try {
    return norm(fs.realpathSync(entryArg)) === norm(fs.realpathSync(selfPath));
  } catch {
    return false;
  }
}
// 入口失配兜底：argv[1] 看似本入口脚本却未被 isMainModule 认领时，拒绝静默 exit 0（整轮套件静默不跑=假绿）。
function entryLooksLikeSelf() {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  try {
    return norm(path.basename(entryArg)) === norm(path.basename(fileURLToPath(import.meta.url)));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  let exitCode = 1;
  try {
    exitCode = await main();
    // 非法返回（非整数/负数/>255）一律按失败 1 处理，不信任 process.exitCode，保证打印值与真实退出码一致。
    if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) exitCode = 1;
  } catch (e) {
    console.error(String(e?.stack ?? e));
    exitCode = 1;
  }
  // 2026-12-31：background_process 等异步工具钩子不向质量门禁回传数值退出码，长套件只能后台跑时
  // QG 账本无法证明「跑赢」。此处打印独占行真实退出码（与 main 失败计数/进程退出码一致，非遮蔽），
  // 供 QG exitCodeOf 文本契约记账。
  console.log(`exit: ${exitCode}`);
  process.exitCode = exitCode;
} else if (entryLooksLikeSelf()) {
  console.error(`[run-all-tests] 入口判定失败：argv[1]=${JSON.stringify(process.argv[1])} 指向本入口脚本却无法与模块路径对齐，拒绝静默 exit 0（未执行任何测试）。请直接运行 \`node scripts/run-all-tests.mjs\`。`);
  console.log("exit: 1");
  process.exitCode = 1;
}
