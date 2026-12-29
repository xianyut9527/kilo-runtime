#!/usr/bin/env node
// 类型检查基线门禁（2026-12-29 新增）——用法：node scripts/test-typecheck.mjs
// 背景：plugin/*.ts + lib/*.ts（约 693KB TS）此前无任何 typecheck；QG 静态诊断因仓库根缺
//       tsconfig.json 恒空跑（tsconfigMtimeOf=null → staticDiagnose 直接返回 []）。本套件补上
//       「全量 tsc --noEmit + 错误数只减不增」的最小门禁。
// 口径：错误数 ≤ scripts/typecheck-baseline.json 的 maxErrors 即通过；清零后应把 maxErrors 改 0 强制零错误。
// 依赖：仓库根 node_modules/typescript + @types/node。根 package.json 与 node_modules 均被 .gitignore
//       忽略（仓库既有约定：install 脚本不依赖它们），故依赖不入库；**版本由 typecheck-baseline.json
//       钉扎**，本脚本校验实际解析到的 tsc 版本一致，不一致即失败（版本漂移会让基线失真）。
//       未安装 → 退出 1 并给出安装命令（拒绝假绿）。
// 可选 env：KILO_TSC_PATH 指定 tsc 入口；KILO_TSC_ALLOW_UNPINNED=1 允许版本不一致（仅排障用）。
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE_FILE = path.join(ROOT, "scripts", "typecheck-baseline.json");
const fail = (msg) => { console.error(`❌ typecheck：${msg}`); process.exit(1); };

let baseline;
try { baseline = JSON.parse(fs.readFileSync(BASELINE_FILE, "utf8")); }
catch (e) { fail(`读不到基线文件 scripts/typecheck-baseline.json（${e?.message ?? e}）`); }

const tsc = process.env.KILO_TSC_PATH?.trim() || path.join(ROOT, "node_modules", "typescript", "bin", "tsc");
if (!fs.existsSync(tsc)) {
  fail(`未找到 typescript（${path.relative(ROOT, tsc)}）。先装依赖（不入库）：`
    + `npm install --no-save --no-package-lock typescript@${baseline.typescript} @types/node@${baseline.typesNode}`);
}

const ver = spawnSync(process.execPath, [tsc, "--version"], { cwd: ROOT, encoding: "utf8", windowsHide: true });
const actual = String(ver.stdout ?? "").match(/Version\s+(\S+)/)?.[1] ?? "";
if (actual !== baseline.typescript && process.env.KILO_TSC_ALLOW_UNPINNED !== "1") {
  fail(`tsc 版本 ${actual || "未知"} ≠ 钉扎版本 ${baseline.typescript}（基线只在同版本下可比；排障可设 KILO_TSC_ALLOW_UNPINNED=1）`);
}

const run = spawnSync(process.execPath, [tsc, "--noEmit", "--pretty", "false", "-p", path.join(ROOT, "tsconfig.json")],
  { cwd: ROOT, encoding: "utf8", windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 600_000 });
if (run.error) fail(`tsc 启动失败：${run.error.message}`);
if (run.status === null) fail(`tsc 未正常结束（signal=${run.signal ?? "未知"}，可能超时/被杀）`);

const out = `${run.stdout ?? ""}${run.stderr ?? ""}`;
if (process.env.KILO_TSC_DUMP?.trim()) {
  try { fs.writeFileSync(process.env.KILO_TSC_DUMP.trim(), out); } catch { /* 落盘失败不影响门禁判定 */ }
}
const errorLines = out.split(/\r?\n/).filter((l) => /error TS\d+:/.test(l));
const errors = (out.match(/error TS\d+:/g) ?? []).length;
const max = Number(baseline.maxErrors ?? 0);
// 错误分布（“只减不增”的抓手）：按文件聚合计数，降序取前 8 个，便于定位该从哪个文件开始清
const byFile = new Map();
for (const l of errorLines) {
  const f = l.split("(")[0].trim() || "(未知)";
  byFile.set(f, (byFile.get(f) ?? 0) + 1);
}
const spread = [...byFile].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([f, n]) => `${f}=${n}`).join(" ");
if (errors === 0 && run.status !== 0) {
  fail(`tsc 退出码 ${run.status} 但无 error TS 行（配置/内部错误）：\n${out.slice(0, 2000)}`);
}
if (errors > max) {
  console.error(errorLines.slice(0, 20).join("\n"));
  fail(`${errors} 个类型错误 > 基线 ${max}（只减不增；确需放宽须人工改 scripts/typecheck-baseline.json 并写明理由）`);
}
console.log(`✅ typecheck：${errors} 个类型错误（基线 ${max}，tsc ${actual}）`);
if (spread) console.log(`错误分布：${spread}`);
