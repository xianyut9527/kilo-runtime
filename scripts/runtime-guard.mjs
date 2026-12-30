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

// 未设置 KILO_TEST_NODE 时自动发现候选 node 路径（有序、去重、纯函数，不访问文件系统）：
// HERMES_HOME → LOCALAPPDATA/USERPROFILE/HOME 下 hermes 布局 → PATH 各目录；仅返回绝对路径。
export function nodeCandidatePaths(env = process.env) {
  const isWin = process.platform === "win32";
  const exe = isWin ? "node.exe" : "node";
  const out = [];
  const seen = new Set();
  const push = (p) => {
    if (!p || typeof p !== "string") return;
    const cleaned = p.trim().replace(/^"|"$/g, "");
    if (!cleaned || !path.isAbsolute(cleaned)) return;
    const key = isWin ? path.normalize(cleaned).toLowerCase() : path.normalize(cleaned);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(cleaned);
  };
  const hermesHome = String(env?.HERMES_HOME ?? "").trim();
  if (hermesHome) {
    push(path.join(hermesHome, "node", exe));
    if (!isWin) push(path.join(hermesHome, "node", "bin", "node"));
  }
  const localAppData = String(env?.LOCALAPPDATA ?? "").trim();
  if (localAppData) push(path.join(localAppData, "hermes", "node", exe));
  for (const base of [env?.USERPROFILE, env?.HOME]) {
    const b = String(base ?? "").trim();
    if (!b) continue;
    push(path.join(b, "AppData", "Local", "hermes", "node", "node.exe"));
    push(path.join(b, ".hermes", "node", exe));
  }
  const pathEnv = [env?.PATH, env?.Path].filter((v) => typeof v === "string" && v).join(path.delimiter);
  for (const dir of pathEnv.split(path.delimiter)) {
    const d = dir.trim().replace(/^"|"$/g, "");
    if (d && path.isAbsolute(d)) push(path.join(d, exe));
  }
  return out;
}

function probeCandidateVersion(candidate, spawnSyncImpl) {
  try {
    const probe = spawnSyncImpl(candidate, ["-p", "process.versions.node"], { encoding: "utf8", timeout: 5000, windowsHide: true });
    if (!probe || probe.error || probe.status !== 0) return "";
    return String(probe.stdout ?? "").trim();
  } catch {
    return "";
  }
}

// 解析测试运行用的 node：
// - 显式 KILO_TEST_NODE（非空白）：必须是绝对路径且指向存在的常规文件，并以其真实版本校验 supportsTestRuntime；
//   返回 { node, explicit: true, version }。
// - 未设置（或全空白）且当前进程 node 已受支持：返回 { node: process.execPath, explicit: false }（零探测开销）。
// - 未设置且当前进程 node 不受支持（如本机 PATH 默认 node 14）：自动发现 hermes / LOCALAPPDATA / PATH
//   下的候选 node，逐个真实探测版本，选中首个满足 supportsTestRuntime 者，返回
//   { node, explicit: false, version, autoDetected: true }（调用方 spawn 测试 job 时使用该 node）；
//   全部候选均不满足时抛带 testRuntimeError 原因与已探测候选数的 Error，绝不回退用不支持版本跑测试。
// deps.spawnSync / deps.currentVersion / deps.execPath / deps.candidates / deps.isFile 仅用于单测注入。
export function resolveTestNode(env = process.env, deps = {}) {
  const raw = String(env?.KILO_TEST_NODE ?? "").trim();
  if (!raw) {
    const execPath = deps?.execPath ?? process.execPath;
    const currentVersion = deps?.currentVersion ?? process.versions.node;
    if (supportsTestRuntime(currentVersion)) return { node: execPath, explicit: false };
    const spawnSyncImpl = deps?.spawnSync ?? nodeSpawnSync;
    const isFile = deps?.isFile ?? ((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
    const candidates = Array.isArray(deps?.candidates) ? deps.candidates : nodeCandidatePaths(env);
    const selfKey = process.platform === "win32"
      ? path.normalize(String(execPath)).toLowerCase()
      : path.normalize(String(execPath));
    const tried = new Set();
    let checked = 0;
    for (const cand of candidates) {
      const c = String(cand ?? "").trim();
      if (!c || !path.isAbsolute(c)) continue;
      const key = process.platform === "win32" ? path.normalize(c).toLowerCase() : path.normalize(c);
      if (tried.has(key) || key === selfKey) continue;
      tried.add(key);
      let fileOk = false;
      try { fileOk = !!isFile(c); } catch { fileOk = false; }
      if (!fileOk) continue;
      checked++;
      const version = probeCandidateVersion(c, spawnSyncImpl);
      if (version && supportsTestRuntime(version)) {
        return { node: c, explicit: false, version, autoDetected: true };
      }
    }
    throw new Error(
      `${testRuntimeError(currentVersion)}\n` +
      `  已自动探测 ${checked} 个本机候选 node 均未满足要求；请设置 KILO_TEST_NODE=<受支持 node 绝对路径> 后重跑。`
    );
  }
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

// 解析 KILO_TEST_CONCURRENCY：空/未设置 → 4（2026-12-29 P1-2 默认并发：concurrency=4 实测全绿
// 较串行 wall 快 ≥33%）；严格纯数字且 1..8 → 原值；
// 纯整数 >8 按上界钳到 8（仍视为越界并由 concurrencyWarning 提示）；其余非法值（0/-1/2.5/abc）
// 回退 1。为了让调用方只提示一次且不改变本函数纯数值签名，提示文案由配套导出
// concurrencyWarning(env) 提供：合法或空返回 ""，非法/越界返回一行可写 stderr 的提示。
export function parseConcurrency(env = process.env) {
  const raw = String(env?.KILO_TEST_CONCURRENCY ?? "").trim();
  if (!raw) return 4;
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
