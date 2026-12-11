// 与 test-plugin-contract 的实际版本窗一致：TS 类型剥离默认开启自 22.18/23.6/24；
// 22.6–22.17 及 23.0–23.5 会在后续套件产生环境性假红，必须在统一入口提前拒绝。
export const MIN_TEST_NODE = "22.18.0";
export const TEST_RUNTIME_RANGE = "22.18+ / 23.6+ / 24+";

export function supportsTestRuntime(version = process.versions.node) {
  const match = /^(\d+)\.(\d+)(?:\.\d+)?$/.exec(String(version));
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major >= 24 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18);
}

export function testRuntimeError(version = process.versions.node) {
  return `[run-all-tests] 需要 Node ${TEST_RUNTIME_RANGE}（当前 ${version}）：node:sqlite / 默认 TS 类型剥离不可用。\n` +
    `  请用受支持版本重跑（如 hermes 内置 node22，或把 Node ${TEST_RUNTIME_RANGE} 前置到 PATH）。`;
}

export function assertTestRuntime(version = process.versions.node) {
  if (supportsTestRuntime(version)) return;
  console.error(testRuntimeError(version));
  process.exit(1);
}
