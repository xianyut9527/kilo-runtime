#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { assertTestRuntime, supportsTestRuntime, testRuntimeError } from "./runtime-guard.mjs";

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

// 防止 helper 单测全绿、实际统一入口却忘记接线。
const runner = fs.readFileSync(new URL("./run-all-tests.mjs", import.meta.url), "utf8");
assert.match(runner, /import \{ assertTestRuntime \} from "\.\/runtime-guard\.mjs"/);
assert.match(runner, /^assertTestRuntime\(\);$/m);

console.log("[test-runtime-guard] all assertions passed");
