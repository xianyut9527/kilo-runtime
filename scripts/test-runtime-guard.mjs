#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertTestRuntime, supportsTestRuntime, testRuntimeError,
  resolveTestNode, parseConcurrency, concurrencyWarning, filterJobs, formatDurationMs, nodeCandidatePaths,
} from "./runtime-guard.mjs";

for (const [version, expected] of [
  ["21.9.0", false],
  ["22.5.0", false],
  ["22.6.0", false],
  ["22.17.0", false],
  ["22.18.0", true],
  ["22.23.2", true],
  ["23.0.0", false],
  ["23.5.0", false],
  ["23.6.0", true],
  ["24.0.0", true],
  ["25.0.0", true],
  ["not-a-version", false],
]) {
  assert.equal(supportsTestRuntime(version), expected, `version ${version}`);
}
assert.match(testRuntimeError("22.17.0"), /22\.18\+ \/ 23\.6\+ \/ 24\+/);
assert.match(testRuntimeError("22.17.0"), /当前 22\.17\.0/);

// 实证拒绝/放行路径及 exit code，而不是只测一个比较表达式。
const helper = new URL("./runtime-guard.mjs", import.meta.url).href;
const probe = `import { assertTestRuntime } from ${JSON.stringify(helper)}; assertTestRuntime(process.argv[1]);`;
for (const [version, expected] of [["22.17.0", 1], ["22.18.0", 0], ["23.5.0", 1], ["23.6.0", 0]]) {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", probe, version], { encoding: "utf8" });
  assert.equal(r.status, expected, `${version}: ${r.stderr}`);
  if (expected === 1) assert.match(r.stderr, /22\.18\+ \/ 23\.6\+ \/ 24\+/);
}
assert.equal(assertTestRuntime("22.18.0"), undefined);

// ── 新增纯函数：resolveTestNode / parseConcurrency / concurrencyWarning / filterJobs / formatDurationMs ──
assert.deepEqual(resolveTestNode({}), { node: process.execPath, explicit: false });
assert.deepEqual(resolveTestNode({ KILO_TEST_NODE: "" }), { node: process.execPath, explicit: false });
assert.deepEqual(resolveTestNode({ KILO_TEST_NODE: "   " }), { node: process.execPath, explicit: false });
assert.throws(
  () => resolveTestNode({ KILO_TEST_NODE: "node.exe" }),
  (e) => /绝对路径/.test(e.message) && e.message.includes("node.exe"),
  "相对路径必须拒绝",
);
const missingNodePath = path.join(os.tmpdir(), "no-such-node-xyz-9999.exe");
assert.throws(
  () => resolveTestNode({ KILO_TEST_NODE: missingNodePath }),
  (e) => /不存在|不可访问/.test(e.message) && e.message.includes("no-such-node-xyz-9999.exe"),
  "不存在路径必须拒绝",
);
const nodeDirTmp = fs.mkdtempSync(path.join(os.tmpdir(), "rg-node-dir-"));
try {
  assert.throws(
    () => resolveTestNode({ KILO_TEST_NODE: nodeDirTmp }),
    (e) => /目录|常规文件/.test(e.message) && e.message.includes(nodeDirTmp),
    "目录不是文件必须拒绝",
  );
} finally {
  fs.rmSync(nodeDirTmp, { recursive: true, force: true });
}
{
  const realResolved = resolveTestNode({ KILO_TEST_NODE: process.execPath });
  assert.equal(realResolved.node, process.execPath);
  assert.equal(realResolved.explicit, true);
  assert.equal(realResolved.version, process.versions.node);
}
assert.throws(
  () => resolveTestNode(
    { KILO_TEST_NODE: process.execPath },
    { spawnSync: () => ({ status: 0, stdout: "20.0.0\n", stderr: "" }) },
  ),
  (e) => /20\.0\.0/.test(e.message) && /22\.18\+ \/ 23\.6\+ \/ 24\+/.test(e.message),
  "探测到不支持版本必须拒绝",
);
assert.deepEqual(
  resolveTestNode(
    { KILO_TEST_NODE: process.execPath },
    { spawnSync: () => ({ status: 0, stdout: "22.18.0\n", stderr: "" }) },
  ),
  { node: process.execPath, explicit: true, version: "22.18.0" },
);
assert.throws(
  () => resolveTestNode(
    { KILO_TEST_NODE: process.execPath },
    { spawnSync: () => ({ status: 0, error: new Error("probe boom") }) },
  ),
  /探测.*版本/,
);

assert.equal(parseConcurrency({}), 4);
assert.equal(parseConcurrency({ KILO_TEST_CONCURRENCY: "" }), 4);
assert.equal(parseConcurrency({ KILO_TEST_CONCURRENCY: "   " }), 4);
assert.equal(parseConcurrency({ KILO_TEST_CONCURRENCY: "1" }), 1);
assert.equal(parseConcurrency({ KILO_TEST_CONCURRENCY: "3" }), 3);
assert.equal(parseConcurrency({ KILO_TEST_CONCURRENCY: " 8 " }), 8);
for (const bad of ["0", "-1", "2.5", "abc", "+2", "3x"]) {
  assert.equal(parseConcurrency({ KILO_TEST_CONCURRENCY: bad }), 1, `concurrency=${bad}`);
}
assert.equal(parseConcurrency({ KILO_TEST_CONCURRENCY: "9" }), 8);
assert.equal(parseConcurrency({ KILO_TEST_CONCURRENCY: "100" }), 8);
assert.equal(concurrencyWarning({}), "");
assert.equal(concurrencyWarning({ KILO_TEST_CONCURRENCY: "3" }), "");
for (const bad of ["0", "-1", "2.5", "abc", "9"]) {
  assert.ok(concurrencyWarning({ KILO_TEST_CONCURRENCY: bad }).length > 0, `warning for ${bad}`);
}

const sampleJobs = [
  { label: "scripts/test-a.mjs" },
  { label: "scripts/test-b.mjs" },
  { label: "provider/hx-failover/test-c.mjs" },
];
assert.strictEqual(filterJobs(sampleJobs, ""), sampleJobs);
assert.strictEqual(filterJobs(sampleJobs, "   "), sampleJobs);
assert.strictEqual(filterJobs(sampleJobs, undefined), sampleJobs);
assert.deepEqual(filterJobs(sampleJobs, " , , "), []);
assert.deepEqual(filterJobs(sampleJobs, "test-b"), [sampleJobs[1]]);
assert.deepEqual(filterJobs(sampleJobs, "  test-b  "), [sampleJobs[1]]);
assert.deepEqual(filterJobs(sampleJobs, "test-a, test-c"), [sampleJobs[0], sampleJobs[2]]);
assert.deepEqual(filterJobs(sampleJobs, "no-such"), []);

assert.equal(formatDurationMs(0), "0.0s");
assert.equal(formatDurationMs(400), "0.4s");
assert.equal(formatDurationMs(12345), "12.3s");
assert.equal(formatDurationMs(NaN), "0.0s");

// 防止 helper 单测全绿、实际统一入口却忘记接线。
const runnerPath = fileURLToPath(new URL("./run-all-tests.mjs", import.meta.url));
const runnerHref = new URL("./run-all-tests.mjs", import.meta.url).href;
const runner = fs.readFileSync(runnerPath, "utf8");
assert.match(runner, /import \{ assertTestRuntime \} from "\.\/runtime-guard\.mjs"/);
assert.match(runner, /^if \(!process\.env\.KILO_TEST_NODE\?\.trim\(\) && supportsTestRuntime\(\)\) assertTestRuntime\(\);$/m);
assert.match(runner, /import \{[^}]*resolveTestNode[^}]*\} from "\.\/runtime-guard\.mjs"/);
assert.match(runner, /export async function runJobs\(/);
assert.match(runner, /export async function main\(/);

// 行为测试：main 注入假版本探测 "20.0.0" 必须拒绝且 exitCode!=0（不会继续跑任何 job）。
const mainProbe = `
const { main } = await import(${JSON.stringify(runnerHref)});
const errors = [];
const fakeSpawnSync = () => ({ status: 0, stdout: "20.0.0\\n", stderr: "" });
const code = await main({ KILO_TEST_NODE: process.execPath }, {
  spawnSync: fakeSpawnSync,
  log: () => {},
  error: (...a) => errors.push(a.map(String).join(" ")),
});
console.log("MAIN_CODE=" + code);
console.log("MAIN_EXITCODE=" + process.exitCode);
console.log("MAIN_ERR=" + errors.join(" | "));
`;
const cleanEnv = { ...process.env };
delete cleanEnv.KILO_TEST_NODE;
delete cleanEnv.KILO_TEST_CONCURRENCY;
delete cleanEnv.KILO_TEST_ONLY;
delete cleanEnv.KILO_TEST_SKIP;
{
  const mp = spawnSync(process.execPath, ["--input-type=module", "-e", mainProbe], { encoding: "utf8", env: cleanEnv });
  // main 拒绝时设置 process.exitCode=1，所以探针进程本身也以 1 退出（正是 exitCode!=0 证据）。
  assert.equal(mp.status, 1, mp.stderr);
  assert.match(mp.stdout, /MAIN_CODE=1/);
  assert.match(mp.stdout, /MAIN_EXITCODE=1/);
  assert.match(mp.stdout, /MAIN_ERR=.*20\.0\.0/);
  assert.match(mp.stdout, /22\.18\+ \/ 23\.6\+ \/ 24\+/);
}

// M6（2026-12-24）：零套件可发现（collectJobs 返回 []）→ 拒绝「0 passed」exit 0 假绿
const zeroProbe = `
const { main } = await import(${JSON.stringify(runnerHref)});
const errors = [];
const fakeSpawnSync = () => ({ status: 0, stdout: ${JSON.stringify(process.versions.node + "\n")}, stderr: "" });
const code = await main({ KILO_TEST_NODE: process.execPath }, {
  collectJobs: () => [],
  spawnSync: fakeSpawnSync,
  log: () => {},
  error: (...a) => errors.push(a.map(String).join(" ")),
});
console.log("ZERO_CODE=" + code);
console.log("ZERO_EXITCODE=" + process.exitCode);
console.log("ZERO_ERR=" + errors.join(" | "));
`;
{
  const zp = spawnSync(process.execPath, ["--input-type=module", "-e", zeroProbe], { encoding: "utf8", env: cleanEnv });
  assert.equal(zp.status, 1, zp.stderr);
  assert.match(zp.stdout, /ZERO_CODE=1/);
  assert.match(zp.stdout, /ZERO_EXITCODE=1/);
  assert.match(zp.stdout, /未发现任何可执行的测试套件/);
  assert.match(zp.stdout, /拒绝以 exit 0 假绿/);
  assert.ok(!/0 passed/.test(zp.stdout), `不应输出 0 passed 假绿汇总：\n${zp.stdout}`);
}

// CLI 行为测试（必须用支持版本的 process.execPath，即 hermes node）。
{
  const cliOpts = { cwd: path.dirname(path.dirname(runnerPath)), encoding: "utf8", timeout: 60000 };

  // ① 不存在的 ONLY 标签 → exit!==0，不静默假绿
  const r1 = spawnSync(process.execPath, [runnerPath], {
    ...cliOpts,
    env: { ...cleanEnv, KILO_TEST_ONLY: "definitely-no-such-suite-xyz" },
  });
  assert.notEqual(r1.status, 0, `ONLY 无匹配应失败：\n${r1.stdout}\n${r1.stderr}`);
  assert.match(r1.stderr, /definitely-no-such-suite-xyz/);
  assert.match(r1.stdout, /^exit: 1$/m, "失败退出码须独占行回显，供后台工具钩子记账");

  // ② ONLY 真实轻量套件（显式并发 1）→ exit 0 且打印汇总行（证明主模块入口守卫在真实 CLI 下确实执行 job）
  const r2 = spawnSync(process.execPath, [runnerPath], {
    ...cliOpts,
    env: { ...cleanEnv, KILO_TEST_ONLY: "test-probe-config", KILO_TEST_CONCURRENCY: "1" },
  });
  assert.equal(r2.status, 0, `test-probe-config 应通过：\n${r2.stdout}\n${r2.stderr}`);
  assert.match(r2.stdout, /\d+ passed, \d+ failed, \d+ skipped \/ \d+ total/);
  assert.match(r2.stdout, /wall=\d+\.\ds executed=1 skipped=0 concurrency=1/);
  assert.match(r2.stdout, /^exit: 0$/m, "成功退出码须独占行回显（background_process 无退出码字段）");
  assert.equal(Number((r2.stdout.match(/^exit: (\d+)$/m) ?? [])[1]), r2.status, "回显退出码须与进程真实退出码一致");

  // ②b 未设置 KILO_TEST_CONCURRENCY 时默认并发为 4（表头与 wall 行均 concurrency=4）
  const r2DefaultConc = spawnSync(process.execPath, [runnerPath], {
    ...cliOpts,
    env: { ...cleanEnv, KILO_TEST_ONLY: "test-probe-config" },
  });
  assert.equal(r2DefaultConc.status, 0, `默认并发应通过：\n${r2DefaultConc.stdout}\n${r2DefaultConc.stderr}`);
  assert.match(r2DefaultConc.stdout, /concurrency=4/);
  assert.match(r2DefaultConc.stdout, /wall=\d+\.\ds executed=1 skipped=0 concurrency=4/);
  assert.match(r2DefaultConc.stdout, /1 passed, 0 failed, 0 skipped \/ 1 total/);

  // ③ KILO_TEST_NODE 指向目录 → exit!==0
  const nodeDir = path.dirname(process.execPath);
  const r3 = spawnSync(process.execPath, [runnerPath], {
    ...cliOpts,
    env: { ...cleanEnv, KILO_TEST_NODE: nodeDir, KILO_TEST_ONLY: "test-probe-config" },
  });
  assert.notEqual(r3.status, 0, `KILO_TEST_NODE 目录应失败：\n${r3.stdout}\n${r3.stderr}`);
  assert.ok(r3.stderr.includes(nodeDir), r3.stderr);

  // ④ ONLY 选 2 个 + SKIP 豁免 1 个 → 只执行剩余 1 个，SKIP 计入分母，exit 0
  const r4 = spawnSync(process.execPath, [runnerPath], {
    ...cliOpts,
    env: { ...cleanEnv, KILO_TEST_ONLY: "test-probe-config,test-runtime-guard", KILO_TEST_SKIP: "runtime-guard", KILO_TEST_CONCURRENCY: "1" },
  });
  assert.equal(r4.status, 0, `ONLY+SKIP 部分豁免应通过：\n${r4.stdout}\n${r4.stderr}`);
  assert.match(r4.stdout, /1 passed, 0 failed, 1 skipped \/ 2 total/);
  assert.match(r4.stdout, /SKIP\s+scripts\/test-runtime-guard\.mjs\s+\(KILO_TEST_SKIP=runtime-guard\)/);
  assert.match(r4.stdout, /wall=\d+\.\ds executed=1 skipped=1 concurrency=1/);

  // ⑤ SKIP 豁免了全部已选套件（0 个实际执行）→ 拒绝 exit 0 假绿（stderr 报错 + exit 1）
  const r5 = spawnSync(process.execPath, [runnerPath], {
    ...cliOpts,
    env: { ...cleanEnv, KILO_TEST_ONLY: "test-probe-config", KILO_TEST_SKIP: "test-probe-config" },
  });
  assert.equal(r5.status, 1, `SKIP 全部豁免应失败（禁止 0 passed 假绿）：\n${r5.stdout}\n${r5.stderr}`);
  assert.match(r5.stderr, /豁免了全部 1 个已选测试套件/);
  assert.match(r5.stderr, /KILO_TEST_SKIP/);
  assert.ok(!/0 passed/.test(r5.stdout), `不应输出 0 passed 假绿汇总：\n${r5.stdout}`);

  // ⑥ 合法 KILO_TEST_NODE（当前受支持 node）真实 CLI 成功路径
  const r6 = spawnSync(process.execPath, [runnerPath], {
    ...cliOpts,
    env: { ...cleanEnv, KILO_TEST_NODE: process.execPath, KILO_TEST_ONLY: "test-probe-config" },
  });
  assert.equal(r6.status, 0, `合法 KILO_TEST_NODE 应通过：\n${r6.stdout}\n${r6.stderr}`);
  assert.match(r6.stdout, /KILO_TEST_NODE=/);
  assert.match(r6.stdout, /1 passed, 0 failed, 0 skipped \/ 1 total/);

  // ⑦ 入口路径失配兜底：argv[1] 看似本入口脚本却非本模块 → 拒绝静默 exit 0（报错 exit 1）
  const r7 = spawnSync(process.execPath, [
    "--input-type=module", "-e", `await import(${JSON.stringify(runnerHref)});`, "run-all-tests.mjs",
  ], { ...cliOpts, env: cleanEnv });
  assert.equal(r7.status, 1, `入口失配应报错 exit 1（禁止静默 0）：\n${r7.stdout}\n${r7.stderr}`);
  assert.match(r7.stderr, /入口判定失败/);
}

// ── runJobs 执行器：并发、顺序、超时、spawn error 隔离 ────────────────────────────
const { runJobs } = await import("./run-all-tests.mjs");
const tmpJobsDir = fs.mkdtempSync(path.join(os.tmpdir(), "runtests-runjobs-"));
try {
  const script = path.join(tmpJobsDir, "job.mjs");
  fs.writeFileSync(script, `
import fs from "node:fs";
import path from "node:path";
const label = process.argv[2] || "job";
const ms = Number(process.argv[3] || 0);
const mode = process.argv[4] || "ok";
if (mode === "track") {
  // 确定性并发跟踪（2026-12-29：替代硬墙钟阈值防全量并发负载下假 flaky）：
  // mkdir 原子锁保护 active/maxActive 计数；两道起点屏障保证前两个并发 job 都已进入再计时。
  const trackDir = process.argv[5];
  const stateFile = path.join(trackDir, "state.json");
  const lockDir = path.join(trackDir, "lock");
  const sab = new Int32Array(new SharedArrayBuffer(4));
  const withLock = (fn) => {
    for (let i = 0; ; i++) {
      try { fs.mkdirSync(lockDir); break; } catch { if (i > 600) throw new Error("lock timeout"); Atomics.wait(sab, 0, 0, 5); }
    }
    try { fn(); } finally { fs.rmdirSync(lockDir); }
  };
  const bump = (delta) => withLock(() => {
    const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    st.active += delta;
    if (st.active > st.maxActive) st.maxActive = st.active;
    fs.writeFileSync(stateFile, JSON.stringify(st));
  });
  bump(1);
  for (let i = 0; ; i++) {
    try { if (JSON.parse(fs.readFileSync(stateFile, "utf8")).active >= 2) break; } catch {}
    if (i > 600) throw new Error("barrier timeout");
    Atomics.wait(sab, 0, 0, 10);
  }
  setTimeout(() => {
    bump(-1);
    console.log("RESULT " + label + " passed 1/1");
    process.exit(0);
  }, ms);
} else if (mode === "noisy-pass") {
  console.log("RESULT " + label + " passed 1/1");
  console.log("未通过检查项 0");
  if (ms > 0) setTimeout(() => {}, ms);
} else if (mode === "noisy-fail") {
  for (let i = 1; i <= 20; i++) console.log("line-" + i);
  process.exit(2);
} else if (mode === "exit-line-fail") {
  console.log("exit: 0");
  process.exit(2);
} else if (mode === "ignore-sigterm") {
  process.on("SIGTERM", () => {});
  console.log("RESULT " + label + " passed");
  setTimeout(() => process.exit(0), 5000);
} else {
  setTimeout(() => {
    if (mode === "fail") {
      console.error("FAIL " + label);
      process.exit(3);
    }
    console.log("RESULT " + label + " passed 1/1");
    process.exit(0);
  }, ms);
}
`, "utf8");

  // 并发度精确证明（maxActive===2）+ 完成即打印（首条 PASS 回调时仍有其他 job 在跑）+ 结果顺序与 jobs 一致。
  // 不用硬墙钟阈值：全量 4 路并发负载下 4 个 Node 子进程冷启动抖动可 >1.4s（2026-12-29 实测 1433ms 假红）。
  {
    const trackDir = path.join(tmpJobsDir, "track-c");
    fs.mkdirSync(trackDir, { recursive: true });
    fs.writeFileSync(path.join(trackDir, "state.json"), JSON.stringify({ active: 0, maxActive: 0 }), "utf8");
    const readTrack = () => JSON.parse(fs.readFileSync(path.join(trackDir, "state.json"), "utf8"));
    // c1 150ms 先完成（c2 900ms 仍在跑），c3/c4 随后入队接续
    const msOf = { c1: "150", c2: "900", c3: "200", c4: "200" };
    const jobs = ["c1", "c2", "c3", "c4"].map((tag) => ({
      label: `job-${tag}`,
      cwd: tmpJobsDir,
      args: [script, tag, msOf[tag], "track", trackDir],
      timeoutMs: 15000,
    }));
    const logs = [];
    let activeAtFirstPass = -1;
    const results = await runJobs(jobs, {
      node: process.execPath,
      concurrency: 2,
      env: process.env,
      log: (line) => {
        const s = String(line);
        if (activeAtFirstPass < 0 && s.includes("  PASS  ")) {
          try { activeAtFirstPass = readTrack().active; } catch { activeAtFirstPass = -1; }
        }
        logs.push(s);
      },
    });
    assert.equal(results.length, 4);
    assert.ok(results.every((r) => r.pass), JSON.stringify(results.map((r) => ({ l: r.label, p: r.pass, o: r.output }))));
    // results 数组顺序仍与 jobs 原顺序一致（只改打印时机，不改结果数组顺序）
    assert.deepEqual(results.map((r) => r.label), jobs.map((j) => j.label));
    // concurrency=2 严格生效：峰值并发恰为 2（非串行 1，也不超配成 4）
    assert.equal(readTrack().maxActive, 2, `并发峰值应为 2，实测 state=${JSON.stringify(readTrack())}`);
    // 完成即打印：首条 PASS 到达 log 回调时仍有其他 job 在运行（若整批缓冲后才输出，active 必为 0）
    assert.ok(activeAtFirstPass >= 1, `首条 PASS 打印时仍有其他 job 在跑（active>=1），实测 active=${activeAtFirstPass}`);
    const passEntries = logs.filter((l) => l.includes("  PASS  "));
    assert.equal(passEntries.length, 4, logs.join("\n"));
    const printedOrder = passEntries.map((x) => x.replace(/^  PASS  /, "").trim().split(/\s+/)[0]);
    assert.deepEqual([...printedOrder].sort(), [...jobs.map((j) => j.label)].sort());
    // 末尾 [完成序号/总数] 连续 1..4，行首前缀不变
    const tags = passEntries.map((x) => (x.match(/\s\[(\d+\/4)\]\s*$/) || [])[1]).sort();
    assert.deepEqual(tags, ["1/4", "2/4", "3/4", "4/4"]);
    for (const x of passEntries) assert.match(x, /^  PASS  job-c[1-4]\s/);
  }

  // 并发模式 FAIL：多行尾部合并为单次 log 原子输出且带 [seq/total]，不同失败 job 不交织
  {
    const logs = [];
    const jobs = [
      { label: "fail-a", cwd: tmpJobsDir, args: [script, "fail-a", "0", "noisy-fail"], timeoutMs: 10000 },
      { label: "fail-b", cwd: tmpJobsDir, args: [script, "fail-b", "0", "noisy-fail"], timeoutMs: 10000 },
    ];
    const results = await runJobs(jobs, {
      node: process.execPath, concurrency: 2, env: process.env, log: (line) => logs.push(String(line)),
    });
    assert.equal(results.length, 2);
    assert.ok(results.every((r) => !r.pass));
    const failEntries = logs.filter((l) => l.includes("  FAIL  "));
    assert.equal(failEntries.length, 2, `FAIL 应为每 job 单串一次 log：\n${logs.join("\n---\n")}`);
    for (const entry of failEntries) {
      assert.ok(entry.includes("(exit 2)"), entry);
      assert.ok(/\[\d+\/2\]/.test(entry), entry);
      assert.ok(entry.includes("省略前 8 行，共 20 行输出"), entry);
      assert.ok(entry.includes("        | line-20"), entry);
    }
  }

  // 失败尾部含子输出独占 `exit: 0` 行：必须加 `| ` 前缀，避免 QG exitCodeOf 误读子输出退出码
  {
    const logs = [];
    const results = await runJobs([
      { label: "exit-line-fail", cwd: tmpJobsDir, args: [script, "exit-line-fail", "0", "exit-line-fail"], timeoutMs: 10000 },
    ], { node: process.execPath, concurrency: 1, env: process.env, log: (line) => logs.push(String(line)) });
    assert.equal(results[0].pass, false);
    const entry = logs.find((l) => l.includes("  FAIL  ")) ?? "";
    assert.ok(entry.includes("        | exit: 0"), entry);
    assert.ok(!/^\s*exit: 0\s*$/m.test(entry), entry);
  }

  // 非零退出码 job 判 FAIL
  {
    const results = await runJobs([
      { label: "exit-fail", cwd: tmpJobsDir, args: [script, "exit-fail", "0", "fail"] },
    ], { node: process.execPath, concurrency: 1, env: process.env, log: () => {} });
    assert.equal(results.length, 1);
    assert.equal(results[0].pass, false);
    assert.equal(results[0].timedOut, false);
    assert.equal(results[0].code, 3);
  }

  // 超时：子进程忽略 SIGTERM 后 setTimeout 退出 0，仍必须判 FAIL（任何 timedOut 一律 FAIL）
  {
    const logs = [];
    const results = await runJobs([
      { label: "timeout-job", cwd: tmpJobsDir, args: [script, "timeout-job", "0", "ignore-sigterm"], timeoutMs: 150 },
    ], { node: process.execPath, concurrency: 1, env: process.env, log: (line) => logs.push(String(line)) });
    assert.equal(results.length, 1);
    assert.equal(results[0].timedOut, true);
    assert.equal(results[0].pass, false);
    assert.ok(logs.some((l) => l.includes("  FAIL  ") && l.includes("timeout 150ms")), logs.join("\n"));
  }

  // spawn 不存在可执行文件：error 立即结算为 FAIL，其余 job 正常完成不泄漏
  {
    const missingExe = path.join(tmpJobsDir, "definitely-missing-node-xyz.exe");
    const wrappedSpawn = (cmd, args, opts) => {
      if (args?.[0] === "ENOENT_SENTINEL") return spawn(missingExe, [], opts);
      return spawn(cmd, args, opts);
    };
    const jobs = [
      { label: "missing-exe", cwd: tmpJobsDir, args: ["ENOENT_SENTINEL"] },
      { label: "after-missing", cwd: tmpJobsDir, args: [script, "after-missing", "0", "ok"] },
    ];
    const results = await runJobs(jobs, {
      node: process.execPath,
      concurrency: 1,
      env: process.env,
      spawnImpl: wrappedSpawn,
      log: () => {},
    });
    assert.equal(results.length, 2);
    assert.equal(results[0].pass, false);
    assert.equal(results[0].spawnError, true);
    assert.equal(results[1].pass, true);
  }

  // 失败输出超过 12 行 → 打印省略提示（不再无声截断）
  {
    const logs = [];
    const results = await runJobs([
      { label: "noisy-fail", cwd: tmpJobsDir, args: [script, "noisy-fail", "0", "noisy-fail"], timeoutMs: 10000 },
    ], { node: process.execPath, concurrency: 1, env: process.env, log: (line) => logs.push(String(line)) });
    assert.equal(results[0].pass, false);
    assert.ok(logs.some((l) => l.includes("省略前 8 行，共 20 行输出")), logs.join("\n"));
    assert.ok(logs.some((l) => l.includes("line-20")), logs.join("\n"));
  }

  // PASS 摘要排除否定表述（「未通过检查项 0」不得冒充 PASS 摘要）
  {
    const logs = [];
    const results = await runJobs([
      { label: "noisy-pass", cwd: tmpJobsDir, args: [script, "noisy-pass", "0", "noisy-pass"], timeoutMs: 10000 },
    ], { node: process.execPath, concurrency: 1, env: process.env, log: (line) => logs.push(String(line)) });
    assert.equal(results[0].pass, true);
    const passLine = logs.find((l) => l.includes("  PASS  ")) ?? "";
    assert.ok(passLine.includes("RESULT noisy-pass passed 1/1"), logs.join("\n"));
    assert.ok(!passLine.includes("未通过"), logs.join("\n"));
  }

  // 注入 concurrency=99 时钳到 8 上界（不因越界放大 worker 数）
  {
    const jobs = ["k1", "k2"].map((tag) => ({ label: `job-${tag}`, cwd: tmpJobsDir, args: [script, tag, "0", "ok"], timeoutMs: 10000 }));
    const logs = [];
    const results = await runJobs(jobs, { node: process.execPath, concurrency: 99, env: process.env, log: (line) => logs.push(String(line)) });
    assert.equal(results.length, 2);
    assert.ok(results.every((r) => r.pass));
    assert.equal(logs.filter((l) => l.includes("  PASS  ")).length, 2);
  }

  // 事件契约（注入假 child，确定性复现）：exit 先到、尾部 data 后到、close 最后到 → 尾部输出不得丢
  {
    const { EventEmitter } = await import("node:events");
    const makeFakeChild = () => {
      const c = new EventEmitter();
      c.stdout = new EventEmitter(); c.stdout.destroy = () => {};
      c.stderr = new EventEmitter(); c.stderr.destroy = () => {};
      c.pid = 424242;
      c.kill = () => true;
      return c;
    };
    {
      const results = await runJobs([{ label: "late-tail", args: [] }], {
        node: process.execPath, concurrency: 1, env: process.env, log: () => {}, exitDrainGraceMs: 500,
        spawnImpl: () => {
          const c = makeFakeChild();
          setTimeout(() => {
            c.emit("exit", 0, null);
            setTimeout(() => {
              c.stdout.emit("data", "LATE_TAIL_MARKER 42/42\n");
              c.emit("close", 0, null);
            }, 20);
          }, 10);
          return c;
        },
      });
      assert.equal(results.length, 1);
      assert.equal(results[0].pass, true, JSON.stringify(results[0]));
      assert.match(results[0].output, /LATE_TAIL_MARKER 42\/42/);
      assert.equal(results[0].signal, null);
    }
    // 孙进程继承 stdio：exit 后 close 永不到 → 宽限到期兜底结算，不挂死
    {
      const t0 = Date.now();
      const results = await runJobs([{ label: "no-close", args: [] }], {
        node: process.execPath, concurrency: 1, env: process.env, log: () => {}, exitDrainGraceMs: 80,
        spawnImpl: () => {
          const c = makeFakeChild();
          setTimeout(() => {
            c.stdout.emit("data", "before-exit\n");
            c.emit("exit", 0, null); // 永不 emit close
          }, 10);
          return c;
        },
      });
      const elapsed = Date.now() - t0;
      assert.equal(results[0].pass, true, JSON.stringify(results[0]));
      assert.match(results[0].output, /before-exit/);
      assert.ok(elapsed < 1500, `exit 宽限兜底应有界结算，elapsed=${elapsed}ms`);
    }
    // 信号终止：保留 signal 并在 FAIL 原因显示（不再只显示 exit null）
    {
      const logs = [];
      const results = await runJobs([{ label: "sig-kill", args: [] }], {
        node: process.execPath, concurrency: 1, env: process.env, log: (line) => logs.push(String(line)),
        spawnImpl: () => {
          const c = makeFakeChild();
          setTimeout(() => { c.emit("exit", null, "SIGKILL"); c.emit("close", null, "SIGKILL"); }, 5);
          return c;
        },
      });
      assert.equal(results[0].pass, false);
      assert.equal(results[0].code, null);
      assert.equal(results[0].signal, "SIGKILL");
      assert.ok(logs.some((l) => l.includes("  FAIL  ") && l.includes("(signal SIGKILL)")), logs.join("\n"));
    }
  }
} finally {
  fs.rmSync(tmpJobsDir, { recursive: true, force: true });
}

// ── Node 22 自动发现（2026-12-29 P1-2）──────────────────────────────────────────
{
  const exe = process.platform === "win32" ? "node.exe" : "node";
  const cands = nodeCandidatePaths({ HERMES_HOME: path.join(os.tmpdir(), "hermes-x"), PATH: `${path.resolve("/pa")}${path.delimiter}${path.resolve("/pb")}` });
  assert.ok(cands.includes(path.join(os.tmpdir(), "hermes-x", "node", exe)), `HERMES_HOME 候选应在列：${JSON.stringify(cands)}`);
  assert.ok(cands.includes(path.join(path.resolve("/pa"), exe)), `PATH 候选应在列：${JSON.stringify(cands)}`);
  // 去重（同路径大小写/重复条目只出现一次）且全部是绝对路径
  const candsDup = nodeCandidatePaths({ HERMES_HOME: path.join(os.tmpdir(), "hermes-x"), PATH: `${path.join(os.tmpdir(), "hermes-x", "node")}${path.delimiter}${path.join(os.tmpdir(), "hermes-x", "node")}` });
  const firstHermes = path.join(os.tmpdir(), "hermes-x", "node", exe);
  assert.equal(candsDup.filter((c) => path.normalize(c).toLowerCase() === path.normalize(firstHermes).toLowerCase()).length, 1, "重复候选必须去重");
  // 第6轮：PATH 为空串 + Path 非空时自动发现不丢 Path 值（与环境归一合并口径一致）
  const candsPathKey = nodeCandidatePaths({ PATH: "", Path: path.resolve("/pc") });
  assert.ok(candsPathKey.includes(path.join(path.resolve("/pc"), exe)), `空 PATH 时 Path 候选仍应在列：${JSON.stringify(candsPathKey)}`);

  // 当前 node 已受支持：快路径直接返回 { node, explicit: false }（精确形状，无 autoDetected 字段）
  assert.deepEqual(
    resolveTestNode({}, { currentVersion: "22.18.0", execPath: process.execPath }),
    { node: process.execPath, explicit: false },
  );

  // 当前 node 不受支持（模拟 PATH node14）：跳过自身/非文件/探测失败/版本不足候选，选中首个满足版本窗的真实候选
  const probed = [];
  const fakeCandidates = ["/fake/node14", "/fake/missing", "/fake/broken", "/fake/node20", "/fake/node22", "/fake/node22-later"];
  const fakeSpawn = (bin) => {
    probed.push(bin);
    if (bin === "/fake/broken") return { status: 0, error: new Error("exec format error") };
    if (bin === "/fake/node20") return { status: 0, stdout: "20.19.0\n", stderr: "" };
    return { status: 0, stdout: "22.23.2\n", stderr: "" };
  };
  const autoPicked = resolveTestNode({}, {
    currentVersion: "14.17.0",
    execPath: "/fake/node14",
    candidates: fakeCandidates,
    isFile: (p) => p !== "/fake/missing",
    spawnSync: fakeSpawn,
  });
  assert.deepEqual(autoPicked, { node: "/fake/node22", explicit: false, version: "22.23.2", autoDetected: true });
  assert.ok(!probed.includes("/fake/node14"), "不得探测/回用当前不受支持的 execPath");
  assert.ok(!probed.includes("/fake/missing"), "非文件候选不应起进程探测");
  assert.ok(probed.includes("/fake/broken") && probed.includes("/fake/node20"), "探测失败或版本不足应继续尝试后续候选");

  // 显式 KILO_TEST_NODE 优先于自动发现（即便当前进程是 node14）
  assert.deepEqual(
    resolveTestNode({ KILO_TEST_NODE: process.execPath }, {
      currentVersion: "14.17.0",
      spawnSync: () => ({ status: 0, stdout: "22.18.0\n", stderr: "" }),
    }),
    { node: process.execPath, explicit: true, version: "22.18.0" },
  );

  // 全部候选均不满足 → fail-closed 抛错（含版本要求与 KILO_TEST_NODE 指引），绝不静默用 node14
  assert.throws(
    () => resolveTestNode({}, {
      currentVersion: "14.17.0",
      execPath: "/fake/node14",
      candidates: ["/fake/node20"],
      isFile: () => true,
      spawnSync: () => ({ status: 0, stdout: "20.0.0\n" }),
    }),
    (e) => /22\.18\+ \/ 23\.6\+ \/ 24\+/.test(e.message) && /14\.17\.0/.test(e.message) && /KILO_TEST_NODE/.test(e.message),
  );

  // 真实二进制硬链接探测（不 mock spawnSync）：hermes 布局 node.exe 硬链接到当前受支持 node
  {
    const realHome = fs.mkdtempSync(path.join(os.tmpdir(), "rg-hermes-real-"));
    try {
      const realNodeDir = path.join(realHome, "node");
      fs.mkdirSync(realNodeDir, { recursive: true });
      const linkedNode = path.join(realNodeDir, exe);
      try {
        fs.linkSync(process.execPath, linkedNode);
      } catch {
        fs.copyFileSync(process.execPath, linkedNode);
      }
      const got = resolveTestNode({ HERMES_HOME: realHome, PATH: "" }, {
        currentVersion: "14.17.0",
        execPath: path.join(os.tmpdir(), "nonexistent-node14", exe),
      });
      assert.equal(got.autoDetected, true);
      assert.equal(got.explicit, false);
      assert.equal(got.version, process.versions.node);
      assert.ok(fs.realpathSync(got.node) === fs.realpathSync(linkedNode) || path.resolve(got.node) === path.resolve(linkedNode), got.node);
    } finally {
      fs.rmSync(realHome, { recursive: true, force: true });
    }
  }

  // 真实 Node14 子进程端到端：裸跑 run-all-tests.mjs 自动发现并转发 hermes Node 22（若本机 PATH 存在不受支持 node）
  if (process.platform === "win32") {
    const w = spawnSync("where", ["node"], { encoding: "utf8" });
    const nodeBins = String(w.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter((s) => s && /^[A-Za-z]:[\\/]/.test(s) && fs.existsSync(s));
    let node14 = "";
    for (const b of nodeBins) {
      const pv = spawnSync(b, ["-p", "process.versions.node"], { encoding: "utf8", timeout: 5000 });
      const v = String(pv.stdout || "").trim();
      if (pv.status === 0 && v && !supportsTestRuntime(v)) { node14 = b; break; }
    }
    if (node14) {
      const r14 = spawnSync(node14, [runnerPath], {
        cwd: path.dirname(path.dirname(runnerPath)),
        encoding: "utf8",
        timeout: 60000,
        env: { ...cleanEnv, KILO_TEST_ONLY: "test-probe-config" },
      });
      assert.equal(r14.status, 0, `Node14 裸跑应自动转发到 Node22：\n${r14.stdout}\n${r14.stderr}`);
      assert.match(r14.stdout, /自动发现/);
      assert.match(r14.stdout, /1 passed, 0 failed, 0 skipped \/ 1 total/);
      assert.match(r14.stdout, /concurrency=4/);

      // 隔离空 PATH/HERMES_HOME/LOCALAPPDATA/HOME/USERPROFILE 使无任何候选 → exit 1 且拒绝用 node14 跑套件
      const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rg-empty-cands-"));
      try {
        const rNone = spawnSync(node14, [runnerPath], {
          cwd: path.dirname(path.dirname(runnerPath)),
          encoding: "utf8",
          timeout: 30000,
          env: {
            ...cleanEnv,
            PATH: emptyRoot,
            HERMES_HOME: emptyRoot,
            LOCALAPPDATA: emptyRoot,
            HOME: emptyRoot,
            USERPROFILE: emptyRoot,
            KILO_TEST_ONLY: "test-probe-config",
          },
        });
        assert.equal(rNone.status, 1, `无候选时必须 exit 1：\n${rNone.stdout}\n${rNone.stderr}`);
        assert.match(rNone.stderr, /需要 Node 22\.18\+/);
        assert.match(rNone.stderr, /KILO_TEST_NODE/);
        assert.ok(!/1 passed/.test(rNone.stdout), "不得以 node14 跑出 1 passed 假绿");
      } finally {
        fs.rmSync(emptyRoot, { recursive: true, force: true });
      }
    }
  }
}

// main 解析受支持 Node 后同步子任务 env：KILO_TEST_NODE 与 PATH 首段指向目标 node 目录，保留显式 KILO_NODE 且不污染源 env
{
  const { main } = await import(runnerHref);
  const { EventEmitter } = await import("node:events");
  let seenEnv = null, seenNode = null;
  const inputEnv = { KILO_TEST_NODE: process.execPath, Path: "C:\\old-node14", PATH: "C:\\also-old", KILO_NODE: "C:\\old-node14\\node.exe", KILO_TEST_CONCURRENCY: "1" };
  const snapshot = JSON.stringify(inputEnv);
  const code = await main(inputEnv, {
    collectJobs: () => [{ label: "fake-child-env", cwd: process.cwd(), args: [] }],
    log: () => {}, error: () => {},
    spawnImpl: (cmd, args, opts) => {
      seenNode = cmd; seenEnv = opts.env;
      const c = new EventEmitter();
      c.stdout = new EventEmitter(); c.stdout.destroy = () => {};
      c.stderr = new EventEmitter(); c.stderr.destroy = () => {};
      c.kill = () => true;
      setTimeout(() => { c.stdout.emit("data", "RESULT fake-child-env 1/1\n"); c.emit("close", 0, null); }, 5);
      return c;
    },
  });
  assert.equal(code, 0);
  assert.equal(seenNode, process.execPath);
  const pathKeys = Object.keys(seenEnv).filter((k) => k.toUpperCase() === "PATH");
  assert.equal(pathKeys.length, 1, `子 env 不应出现重复 PATH/Path 键：${pathKeys.join(",")}`);
  const childPath = seenEnv[pathKeys[0]];
  assert.equal(childPath.split(path.delimiter)[0], path.dirname(seenNode));
  assert.ok(childPath.includes("C:\\also-old"), childPath);
  assert.equal(seenEnv.KILO_NODE, "C:\\old-node14\\node.exe", "显式 KILO_NODE 不应被 runner 覆盖");
  assert.equal(seenEnv.KILO_TEST_NODE, seenNode);
  assert.equal(JSON.stringify(inputEnv), snapshot, "入参 env 不得被原地修改");
}

// jobEnv PATH/Path 大小写变体合并与去重（2026-12-29 第5轮查漏补缺：旧实现丢弃非选中键整段值，
// Git-Bash/MSYS 父进程双键并存时会让子套件丢系统目录 → where/tasklist/powershell ENOENT 假失败）
{
  const { main } = await import(runnerHref);
  const { EventEmitter } = await import("node:events");
  const captureEnv = async (inputEnv) => {
    let seenEnv = null;
    const code = await main(inputEnv, {
      collectJobs: () => [{ label: "fake-path-merge", cwd: process.cwd(), args: [] }],
      log: () => {}, error: () => {},
      spawnImpl: (cmd, args, opts) => {
        seenEnv = opts.env;
        const c = new EventEmitter();
        c.stdout = new EventEmitter(); c.stdout.destroy = () => {};
        c.stderr = new EventEmitter(); c.stderr.destroy = () => {};
        c.kill = () => true;
        setTimeout(() => { c.stdout.emit("data", "RESULT fake-path-merge 1/1\n"); c.emit("close", 0, null); }, 5);
        return c;
      },
    });
    return { code, env: seenEnv };
  };
  const nodeDir = path.dirname(process.execPath);
  const pd = path.delimiter;
  const pA = process.platform === "win32" ? "C:\\msys64\\usr\\bin" : "/opt/msys/bin";
  const pB = process.platform === "win32" ? "C:\\Windows\\system32" : "/opt/system/bin";
  const pC = process.platform === "win32" ? "C:\\b" : "/opt/b";

  { // ① 双键并存：两键值都保留并合并进单键，nodedir 前置
    const input = { KILO_TEST_NODE: process.execPath, PATH: pA, Path: pB, KILO_TEST_CONCURRENCY: "1" };
    const snap = JSON.stringify(input);
    const { code, env } = await captureEnv(input);
    const keys = Object.keys(env).filter((k) => k.toUpperCase() === "PATH");
    assert.equal(code, 0);
    assert.equal(keys.length, 1, `双键应合并为单键：${keys.join(",")}`);
    const segs = env[keys[0]].split(pd);
    assert.equal(segs[0], nodeDir, `首段应为目标 node 目录：${segs[0]}`);
    assert.ok(segs.includes(pA) && segs.includes(pB), env[keys[0]]);
    assert.equal(JSON.stringify(input), snap, "入参 env 不得被原地修改");
  }

  { // ② PATH 空串 + Path 非空：不丢 Path 值（旧实现 delete 掉 Path 使整段值丢失）
    const { env } = await captureEnv({ KILO_TEST_NODE: process.execPath, PATH: "", Path: [pA, pB].join(pd), KILO_TEST_CONCURRENCY: "1" });
    const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
    const segs = env[key].split(pd);
    assert.equal(segs[0], nodeDir, `首段应为目标 node 目录：${segs[0]}`);
    assert.ok(segs.includes(pA) && segs.includes(pB), env[key]);
  }

  { // ③ 空段丢弃、重复段（含引号包裹的 nodedir）去重并移到首位
    const input = { KILO_TEST_NODE: process.execPath, PATH: `"${nodeDir}"${pd}${pC}${pd}${pd}${pC}`, KILO_TEST_CONCURRENCY: "1" };
    const { env } = await captureEnv(input);
    const segs = env.PATH.split(pd);
    assert.equal(segs[0], nodeDir, `首段应为目标 node 目录：${segs[0]}`);
    assert.equal(segs.filter((s) => s === nodeDir).length, 1, `nodedir 应去重：${segs.join(pd)}`);
    assert.ok(!segs.includes(""), `空段应被丢弃：${segs.join(pd)}`);
    assert.equal(segs.filter((s) => s === pC).length, 1, `重复段应去重：${segs.join(pd)}`);
  }
}

console.log("[test-runtime-guard] all assertions passed");
