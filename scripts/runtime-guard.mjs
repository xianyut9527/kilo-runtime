// 与 test-plugin-contract 的实际版本窗一致：TS 类型剥离默认开启自 22.18/23.6/24；
// 22.6–22.17 及 23.0–23.5 会在后续套件产生环境性假红，必须在统一入口提前拒绝。
import { spawnSync as nodeSpawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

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

// ── run-all-tests 可测纯函数（2026-12-24：显式 node 选择、可选并发、套件过滤、耗时格式）──

// 解析测试运行用的 node：未设置 KILO_TEST_NODE（或全空白）→ 当前进程 node，explicit=false；
// 显式设置时必须是绝对路径且指向存在的常规文件，并以其真实版本校验 supportsTestRuntime。
// deps.spawnSync 仅用于单测注入版本探测（默认 node:child_process.spawnSync）。
// 失败一律抛带可读中文原因（含收到路径/版本）的 Error，由调用方决定 stderr + exitCode=1。
export function resolveTestNode(env = process.env, deps = {}) {
  const raw = String(env?.KILO_TEST_NODE ?? "").trim();
  if (!raw) return { node: process.execPath, explicit: false };
  if (!path.isAbsolute(raw)) {
    throw new Error(`[run-all-tests] KILO_TEST_NODE 必须是绝对路径：收到 "${raw}"`);
  }
  let st;
  try {
    st = fs.statSync(raw);
  } catch (e) {
    throw new Error(
      `[run-all-tests] KILO_TEST_NODE 指向的文件不存在或不可访问：收到 "${raw}"（${e?.code ?? e?.message ?? e}）`
    );
  }
  if (!st.isFile()) {
    throw new Error(`[run-all-tests] KILO_TEST_NODE 必须指向可执行文件（当前是目录或非常规文件）：收到 "${raw}"`);
  }
  const spawnSyncImpl = deps?.spawnSync ?? nodeSpawnSync;
  let probe;
  try {
    probe = spawnSyncImpl(raw, ["-p", "process.versions.node"], { encoding: "utf8", timeout: 5000, windowsHide: true });
  } catch (e) {
    throw new Error(`[run-all-tests] 无法探测 KILO_TEST_NODE 版本（${raw}）：${e?.message ?? e}`);
  }
  if (!probe || probe.error) {
    throw new Error(
      `[run-all-tests] 无法探测 KILO_TEST_NODE 版本（${raw}）：${probe?.error?.message ?? probe?.error ?? "spawn failed"}`
    );
  }
  if (probe.status !== 0) {
    throw new Error(
      `[run-all-tests] 探测 KILO_TEST_NODE 版本失败（${raw}，exit ${probe.status}${probe.signal ? `, signal ${probe.signal}` : ""}）：${String(probe.stderr ?? "").trim().slice(0, 200)}`
    );
  }
  const version = String(probe.stdout ?? "").trim();
  if (!supportsTestRuntime(version)) {
    throw new Error(
      `[run-all-tests] KILO_TEST_NODE 版本不受支持：${raw} 报告 ${version || "(空)"}，需要 Node ${TEST_RUNTIME_RANGE}（默认 TS 类型剥离等能力不可用）。`
    );
  }
  return { node: raw, explicit: true, version };
}

// 解析 KILO_TEST_CONCURRENCY：空/未设置 → 1；严格纯数字且 1..8 → 原值；
// 纯整数 >8 按上界钳到 8（仍视为越界并由 concurrencyWarning 提示）；其余非法值（0/-1/2.5/abc）
// 回退 1。为了让调用方只提示一次且不改变本函数纯数值签名，提示文案由配套导出
// concurrencyWarning(env) 提供：合法或空返回 ""，非法/越界返回一行可写 stderr 的提示。
export function parseConcurrency(env = process.env) {
  const raw = String(env?.KILO_TEST_CONCURRENCY ?? "").trim();
  if (!raw) return 1;
  if (!/^\d+$/.test(raw)) return 1;
  const n = Number(raw);
  if (n >= 1 && n <= 8) return n;
  if (n > 8) return 8;
  return 1;
}

export function concurrencyWarning(env = process.env) {
  const raw = String(env?.KILO_TEST_CONCURRENCY ?? "").trim();
  if (!raw) return "";
  if (!/^\d+$/.test(raw)) {
    return `[run-all-tests] 忽略非法 KILO_TEST_CONCURRENCY=${JSON.stringify(raw)}，改用并发 1（允许 1..8 整数）`;
  }
  const n = Number(raw);
  if (n >= 1 && n <= 8) return "";
  if (n > 8) return `[run-all-tests] KILO_TEST_CONCURRENCY=${raw} 超出范围 1..8，已钳到并发 8`;
  return `[run-all-tests] KILO_TEST_CONCURRENCY=${raw} 超出范围 1..8，改用并发 1`;
}

// 按 KILO_TEST_ONLY 过滤任务：空/全空白 → 原数组原样返回（无过滤，保留引用）；
// 否则逗号切分、trim、去空 token，保留 label 命中任一子串的任务。
export function filterJobs(jobs, onlyStr) {
  const raw = String(onlyStr ?? "").trim();
  if (!raw) return jobs;
  const patterns = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return jobs.filter((job) => patterns.some((p) => String(job?.label ?? "").includes(p)));
}

// 毫秒 → 秒（1 位小数，如 0.4s / 12.3s）。
export function formatDurationMs(ms) {
  const n = Number(ms);
  const safe = Number.isFinite(n) && n >= 0 ? n : 0;
  return `${(safe / 1000).toFixed(1)}s`;
}
