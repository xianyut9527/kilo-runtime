#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertTestRuntime, supportsTestRuntime, testRuntimeError,
  resolveTestNode, parseConcurrency, concurrencyWarning, filterJobs, formatDurationMs,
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

assert.equal(parseConcurrency({}), 1);
assert.equal(parseConcurrency({ KILO_TEST_CONCURRENCY: "" }), 1);
assert.equal(parseConcurrency({ KILO_TEST_CONCURRENCY: "   " }), 1);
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
assert.match(runner, /^if \(!process\.env\.KILO_TEST_NODE\?\.trim\(\)\) assertTestRuntime\(\);$/m);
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

  // ② ONLY 真实轻量套件 → exit 0 且打印汇总行（证明主模块入口守卫在真实 CLI 下确实执行 job）
  const r2 = spawnSync(process.execPath, [runnerPath], {
    ...cliOpts,
    env: { ...cleanEnv, KILO_TEST_ONLY: "test-probe-config" },
  });
  assert.equal(r2.status, 0, `test-probe-config 应通过：\n${r2.stdout}\n${r2.stderr}`);
  assert.match(r2.stdout, /\d+ passed, \d+ failed, \d+ skipped \/ \d+ total/);
  assert.match(r2.stdout, /wall=\d+\.\ds executed=1 skipped=0 concurrency=1/);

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
    env: { ...cleanEnv, KILO_TEST_ONLY: "test-probe-config,test-runtime-guard", KILO_TEST_SKIP: "runtime-guard" },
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
const label = process.argv[2] || "job";
const ms = Number(process.argv[3] || 0);
const mode = process.argv[4] || "ok";
if (mode === "noisy-pass") {
  console.log("RESULT " + label + " passed 1/1");
  console.log("未通过检查项 0");
  if (ms > 0) setTimeout(() => {}, ms);
} else if (mode === "noisy-fail") {
  for (let i = 1; i <= 20; i++) console.log("line-" + i);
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

  // 并发墙钟 + 结果顺序与 jobs 一致 + PASS 计数正确（宽松阈值防 flaky）
  {
    const jobs = ["c1", "c2", "c3", "c4"].map((tag) => ({
      label: `job-${tag}`,
      cwd: tmpJobsDir,
      args: [script, tag, "400", "ok"],
      timeoutMs: 10000,
    }));
    const logs = [];
    const startedAt = Date.now();
    const results = await runJobs(jobs, {
      node: process.execPath,
      concurrency: 2,
      env: process.env,
      log: (line) => logs.push(String(line)),
    });
    const elapsed = Date.now() - startedAt;
    assert.equal(results.length, 4);
    assert.ok(results.every((r) => r.pass), JSON.stringify(results.map((r) => ({ l: r.label, p: r.pass, o: r.output }))));
    assert.deepEqual(results.map((r) => r.label), jobs.map((j) => j.label));
    assert.ok(elapsed < 4 * 400 * 0.85, `concurrency=2 elapsed=${elapsed}ms 应 <1360ms`);
    const passLines = logs.filter((l) => l.includes("  PASS  "));
    assert.equal(passLines.length, 4, logs.join("\n"));
    const printedOrder = passLines.map((l) => l.replace(/^  PASS  /, "").trim().split(/\s+/)[0]);
    assert.deepEqual(printedOrder, jobs.map((j) => j.label));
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

console.log("[test-runtime-guard] all assertions passed");
