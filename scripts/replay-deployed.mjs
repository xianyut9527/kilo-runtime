#!/usr/bin/env node
// 部署副本回放（离线）：直接打包 ~/.config/kilo/plugin/dual-review.ts，验证「让位回试」与
// 「快速 404 不获回试资格」两条关键路径在新版部署产物中真实生效。只读部署副本，不联网。
// 用法：node scripts/replay-deployed.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEPLOY_PLUGIN = path.join(os.homedir(), ".config", "kilo", "plugin", "dual-review.ts");
const ESBUILD = path.join(REPO, "provider", "hx-failover", "node_modules", "esbuild", "bin", "esbuild");
if (!fs.existsSync(DEPLOY_PLUGIN)) { console.error(`部署副本不存在：${DEPLOY_PLUGIN}`); process.exit(2); }
if (!fs.existsSync(ESBUILD)) { console.error(`esbuild 不存在：${ESBUILD}`); process.exit(2); }

const cfgRoot = fs.mkdtempSync(path.join(os.tmpdir(), "deployed-replay-"));
// 在动态打包/导入部署插件前隔离数据目录：hx-client 的 DATA_DIR 在模块求值时固定。
// 否则本地 mock 的失败遥测会写入真实 failover-events.jsonl，污染生产故障画像。
const dataRoot = path.join(cfgRoot, "data");
process.env.XDG_DATA_HOME = dataRoot;
fs.mkdirSync(path.join(dataRoot, "kilo"), { recursive: true });
fs.writeFileSync(path.join(dataRoot, "kilo", "auth.json"), JSON.stringify({ openllamas: { key: "offline-replay" } }));
const seen = [];
const hits = new Map();

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    let model = "";
    try { model = JSON.parse(body)?.model ?? ""; } catch { /* 忽略非 JSON */ }
    seen.push(model);
    const n = (hits.get(model) ?? 0) + 1;
    hits.set(model, n);
    if (model === "nslow" && n === 1) return;
    if (model === "d-fast404" || model === "d-ndown") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "NO_ROUTE_CANDIDATE", message: "no active channel" } }));
      return;
    }
    const content = model === "d-agg" ? "## 裁决\n通过\n\n## 必须修复项\n无"
      : model.startsWith("p") ? "正向无遗漏" : "反向无错误";
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

async function run(dual, subject) {
  seen.length = 0;
  hits.clear();
  const dir = path.join(cfgRoot, `cfg-${Math.random().toString(16).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "kilo.json"), JSON.stringify({
    provider: { openllamas: { options: { baseURL: `http://127.0.0.1:${port}`, timeout: 2000, chunkTimeout: 5000, dual_review: dual } } },
  }));
  process.env.KILO_CONFIG_DIR = dir;
  const out = path.join(cfgRoot, `bundle-${Math.random().toString(16).slice(2)}.mjs`);
  execFileSync(process.execPath, [ESBUILD, DEPLOY_PLUGIN, "--bundle", "--platform=node", "--format=esm", "--external:node:*", `--outfile=${out}`], { stdio: "inherit" });
  const mod = await import(pathToFileURL(out).href);
  const text = await mod._export.runDualReview(subject);
  return { text, seen: [...seen] };
}

const subject = "部署副本回放 subject：严格时间边界与让位回试必须在新版插件中生效（含关键改动摘要与场景描述以满足最小长度）。";
let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`PASS ${name}`); } else { fail++; console.log(`FAIL ${name}`); } };

const retry = await run({ positive: "p1", negative: "nslow", negative_fallbacks: ["d-ndown"], aggregator: "d-agg" }, subject);
ok("deployed: 让位后回试被让位候选并出裁决", /## 双向审查裁决（p1 正向 × nslow 反向 → d-agg 裁决）/.test(retry.text)
  && /## 裁决\n通过/.test(retry.text) && retry.seen.filter((m) => m === "nslow").length === 2);

const fast = await run({ positive: "p1", negative: "d-fast404", negative_fallbacks: ["d-ndown"], aggregator: "d-agg" }, subject);
ok("deployed: 快速 404 不获回试资格", /一路审查失败，无法裁决/.test(fast.text)
  && !/回试失败/.test(fast.text)
  && fast.seen.filter((m) => m === "d-fast404").length === 1
  && fast.seen.filter((m) => m === "d-ndown").length === 1);

server.closeAllConnections?.();
await new Promise((r) => server.close(r));
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);