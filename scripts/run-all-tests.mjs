#!/usr/bin/env node
// 统一离线测试入口（2026-10-08 补）。
// 背景：此前没有「一键跑全套」，且各测试调用口径不一致——scripts/test-circuit-breaker.mjs
// 直接 import lib/hx-client.ts，必须 `node --experimental-strip-types`；其余 scripts 测试用
// esbuild 打包 .ts 所以裸 node 可跑；provider 的两个测试又要以 provider/hx-failover 为 cwd。
// naive「裸 node 循环跑全套」会对 circuit-breaker 假失败 → 误判套件损坏，或跳过它导致
// 断路器（可靠性关键件）覆盖静默消失。本 runner 统一编排，按各测试所需 flag/cwd 正确调用。
//
// 用法：node scripts/run-all-tests.mjs    （全绿退出 0；任一失败退出 1 并打印失败尾部）
// 约束：只编排、绝不改任何被测脚本；联网 e2e（provider/hx-failover/e2e-rescue.mjs）刻意排除
//       （只收 test-*.mjs）。Windows 上 test-db-maintain 内部 spawn bash，需在 bash 可用的
//       环境（Git Bash）里跑本 runner——与被测脚本自身的既有依赖一致，非本 runner 新增。
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertTestRuntime } from "./runtime-guard.mjs";

// 版本守卫（2026-12-10）：与 test-plugin-contract 对齐到 22.18+/23.6+/24+。
// 本机 PATH 默认 node 14.17，直接跑会造成环境性假红；版本边界由 test-runtime-guard 覆盖。
assertTestRuntime();

const HERE = path.dirname(fileURLToPath(import.meta.url)); // .../scripts
const ROOT = path.dirname(HERE);                            // 仓库根
const NODE = process.execPath;                              // 用当前 node 二进制，避免 PATH 歧义

// ── 收集离线测试任务：{ label, cwd, args } ──────────────────────────────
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

// ── 逐个跑 + 聚合 ──────────────────────────────────────────────────────
const nonEmptyLines = (s) => String(s).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
// 摘要优先取「计数/结论」行（passed/通过/✅/PASS/N⁄M/false=N），避免误取到负向用例的
// 中途日志（如 test-memory-sync 会打印「FAIL: 未知 kind」这类**预期拒绝**行，测试实为通过）。
const summaryLine = (s) => {
  const lines = nonEmptyLines(s);
  const tally = [...lines].reverse().find((l) => /passed|通过|✅|\bPASS\b|\d+\s*\/\s*\d+|false=\d+/i.test(l));
  return tally ?? lines[lines.length - 1] ?? "";
};

let pass = 0;
const failed = [];
const skipped = [];
// 显式豁免（可审计）：KILO_TEST_SKIP=逗号分隔的 label 子串。用于本机环境性不可跑项，
// 必须在输出打印 SKIP 行，不得静默从 jobs 中删除。
const skipPatterns = String(process.env.KILO_TEST_SKIP ?? "").split(",").map((s) => s.trim()).filter(Boolean);
// 单套件硬上限：防某个测试挂死拖住整轮。2026-11-04 由 180s 上调至 600s——
// test-db-maintain 加入真实 SQLite 金标准组（真 VACUUM/转换）后单跑可达数分钟，
// 180s 会把「慢但正确」误判为挂死；上限是兜底不是期望时长，其余套件仍在秒级完成。
const TEST_TIMEOUT_MS = 600_000;
console.log(`== 统一离线测试：${jobs.length} 个（node ${process.versions.node}）==`);
for (const j of jobs) {
  const skipHit = skipPatterns.find((p) => j.label.includes(p));
  if (skipHit) {
    skipped.push(j.label);
    console.log(`  SKIP  ${j.label.padEnd(40)} (KILO_TEST_SKIP=${skipHit})`);
    continue;
  }
  const timeoutMs = j.timeoutMs ?? TEST_TIMEOUT_MS;
  const r = spawnSync(NODE, j.args, { cwd: j.cwd, encoding: "utf8", timeout: timeoutMs });
  const out = (r.stdout || "") + (r.stderr || "");
  const timedOut = r.error?.code === "ETIMEDOUT" || r.signal === "SIGTERM";
  if (r.status === 0) {
    pass++;
    console.log(`  PASS  ${j.label.padEnd(40)} ${summaryLine(out).slice(0, 56)}`);
  } else {
    failed.push(j.label);
    console.log(`  FAIL  ${j.label.padEnd(40)} (${timedOut ? `timeout ${timeoutMs}ms` : `exit ${r.status}`})`);
    nonEmptyLines(out).slice(-12).forEach((l) => console.log(`        ${l}`));
  }
}

console.log(`\n${pass} passed, ${failed.length} failed, ${skipped.length} skipped / ${jobs.length} total${failed.length ? `；失败：${failed.join(", ")}` : ""}`);
process.exit(failed.length ? 1 : 0);
