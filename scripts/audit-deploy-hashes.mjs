#!/usr/bin/env node
// 部署面哈希对账（只读）：按 install.manifest 展开目录，逐文件 SHA256 比较仓库与部署副本。
// 摘要规范：对 `源相对路径 + 空格 + 小写 SHA256(hex)` 行按字典序排序，用 "\n" 连接（UTF-8、无尾随换行），
// 再取 SHA256；唯一允许的字节差异是 kilo.json.tmpl -> kilo.json（占位符渲染，由 install.ps1 -Check 核对）。
// 用法：node scripts/audit-deploy-hashes.mjs [--strict]
//   --strict：存在非预期差异时退出 1（默认仅报告）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// 部署目录与 install.ps1 目标保持一致（默认 ~/.config/kilo）；KILO_CONFIG_DIR 仅在含
// kilo.json 时采用，否则回退默认目录（Desktop 运行态该变量指向仅含桩 .jsonc 的 runtime 目录）。
function pickDeployDir() {
  const defaultDir = path.join(os.homedir(), ".config", "kilo");
  const primary = process.env.KILO_CONFIG_DIR || defaultDir;
  if (path.resolve(primary) === path.resolve(defaultDir)) return primary;
  if (fs.existsSync(path.join(primary, "kilo.json"))) return primary;
  if (fs.existsSync(path.join(defaultDir, "kilo.json"))) return defaultDir;
  return primary;
}
const DEP = pickDeployDir();
const strict = process.argv.includes("--strict");
const manifestPath = path.join(ROOT, "install.manifest");
if (!fs.existsSync(manifestPath)) { console.error(`缺少 ${manifestPath}`); process.exit(2); }

const isBak = (name) => /\.bak(-|$)/.test(name);
const entries = fs.readFileSync(manifestPath, "utf8")
  .split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith("#"));

const files = [];
for (const line of entries) {
  const [srcSpec, dstSpec = ""] = line.split("->").map((s) => s.trim());
  if (srcSpec.endsWith("/")) {
    const walk = (rel) => {
      const abs = path.join(ROOT, rel);
      for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
        const r = `${rel}/${e.name}`;
        if (e.isDirectory()) walk(r);
        else if (!isBak(e.name)) files.push({ src: r, dst: dstSpec ? dstSpec + r.slice(srcSpec.length) : r });
      }
    };
    walk(srcSpec.slice(0, -1));
  } else {
    files.push({ src: srcSpec, dst: dstSpec || srcSpec });
  }
}

const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const lines = [];
const mism = [];
const missing = [];
const rendered = [];
for (const f of files) {
  const a = path.join(ROOT, f.src);
  const b = path.join(DEP, f.dst);
  if (!fs.existsSync(b)) { missing.push(f.src); continue; }
  const ha = sha(a);
  const hb = sha(b);
  if (ha !== hb) {
    if (f.src === "kilo.json.tmpl") rendered.push(f.src);
    else mism.push(`${f.src} ${ha} != ${hb}`);
  }
  // 摘要始终取仓库侧哈希（部署副本的渲染差异由 -Check 单独核对，不混入摘要）。
  lines.push(`${f.src} ${ha}`);
}
lines.sort();
const digest = crypto.createHash("sha256").update(lines.join("\n")).digest("hex");
console.log(`deploy-dir=${DEP}`);
console.log(`manifest files=${files.length} compared=${lines.length} missing=${missing.length} mismatches=${mism.length} rendered=${rendered.length}`);
if (missing.length) console.log(`MISSING:\n${missing.join("\n")}`);
if (mism.length) console.log(`MISMATCH:\n${mism.join("\n")}`);
if (rendered.length) console.log(`RENDERED(预期):\n${rendered.join("\n")}`);
console.log(`digest-spec=sha256(sorted("srcRelPath SPACE sha256hex").join("\\n"))`);
console.log(`combined-digest=${digest}`);
process.exit(strict && (missing.length || mism.length) ? 1 : 0);