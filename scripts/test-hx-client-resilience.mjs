#!/usr/bin/env node
// hx-client 韧性回归（2026-12-23，包 A）：
//   ① MAX_AGG_RESERVE_MS 180s→240s 与 aggReserveOf 边界；
//   ② loadCfg 多候选回退（Kilo Desktop 插件 runtime 配置目录只有 kilo.jsonc 桩 / 无 kilo.json）：
//      KILO_CONFIG_DIR 优先 → 同名 .jsonc → 默认 CLI 配置目录（XDG_CONFIG_HOME/kilo），
//      支持 JSONC 注释与尾随逗号，全部无 baseURL 时抛带候选路径的诊断错误。
//      所有场景经独立子进程与临时目录隔离（XDG_CONFIG_HOME/XDG_DATA_HOME/HOME/USERPROFILE），
//      不读真实 ~/.config/kilo 与 ~/.local/share/kilo。
//   ③ 外部 abort / 墙钟到期不再写 ask_fail，改记 ask_deadline_abort；真实空闲/总超时仍写 ask_fail。
// 用法：node scripts/test-hx-client-resilience.mjs（裸 node 22.18+ 直接跑，离线秒级）
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const MOD_URL = pathToFileURL(path.join(ROOT, "lib", "hx-client.ts")).href;

let pass = 0, fail = 0;
const failed = [];
const t = (name, cond) => {
  try {
    const v = typeof cond === "function" ? cond() : cond;
    if (v instanceof Promise) throw new Error("t() 拒绝 Promise（恒 truthy = 假绿）——await 后传值");
    if (v) pass++;
    else { fail++; failed.push(name); console.error(`  FAIL: ${name}`); }
  } catch (e) {
    fail++; failed.push(name); console.error(`  FAIL(throw): ${name}（${String(e?.message ?? e)}）`);
  }
};

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hx-resilience-"));
const writeText = (p, text) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, "utf8");
};
const writeJson = (p, obj) => writeText(p, JSON.stringify(obj));

const isolatedEnv = ({ kiloConfigDir, xdgConfigHome, xdgDataHome, home }) => ({
  ...process.env,
  KILO_CONFIG_DIR: kiloConfigDir ?? "",
  XDG_CONFIG_HOME: xdgConfigHome,
  XDG_DATA_HOME: xdgDataHome,
  HOME: home,
  USERPROFILE: home,
});

const runChild = (script, env) => {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env,
    encoding: "utf8",
    cwd: ROOT,
    timeout: 20_000,
  });
  const lines = String(r.stdout ?? "").trim().split(/\r?\n/).filter(Boolean);
  let parsed = null;
  try { parsed = JSON.parse(lines[lines.length - 1] ?? ""); } catch { /* 保留 null */ }
  return { status: r.status, error: r.error, stderr: r.stderr, parsed };
};

const loadCfgScript = `
import { loadCfg } from ${JSON.stringify(MOD_URL)};
try {
  const cfg = await loadCfg();
  const again = await loadCfg();
  console.log(JSON.stringify({
    ok: true,
    baseURL: cfg.baseURL,
    key: cfg.key,
    options: cfg.options,
    singleModel: cfg.singleModel,
    cachedSame: cfg === again,
  }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, name: e?.name ?? "", message: String(e?.message ?? e) }));
}
`;

const runLoadCfg = (env) => runChild(loadCfgScript, env);

const readEvents = (dataRoot) => {
  const f = path.join(dataRoot, "kilo", "failover-events.jsonl");
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, "utf8").split(/\r?\n/).filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
};

const servers = [];
const startHangServer = async () => {
  const srv = http.createServer((req, res) => {
    const url = String(req.url ?? "");
    req.on("data", () => {});
    req.on("end", () => {});
    if (url.includes("/idle/")) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.flushHeaders?.();
    }
    const timer = setTimeout(() => {
      try {
        if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": hang\n\n");
      } catch { /* 连接已断则忽略 */ }
    }, 2000);
    timer.unref?.();
    const done = () => clearTimeout(timer);
    req.on("close", done);
    res.on("close", done);
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  servers.push(srv);
  return srv.address().port;
};

try {
  // ── ① 聚合预留上限 240s ──
  const hxMod = await import(MOD_URL);
  const { MAX_AGG_RESERVE_MS, DEFAULT_AGG_RESERVE_MS, aggReserveOf, _test } = hxMod;
  t("MAX_AGG_RESERVE_MS === 240_000", () => MAX_AGG_RESERVE_MS === 240_000);
  t("DEFAULT_AGG_RESERVE_MS 保持 120_000", () => DEFAULT_AGG_RESERVE_MS === 120_000);
  t("aggReserveOf 999_999 截断到上限 240_000", () => aggReserveOf({ aggregator_reserve_ms: 999_999 }, 480_000) === 240_000);
  t("aggReserveOf 配置 240_000 原样生效", () => aggReserveOf({ aggregator_reserve_ms: 240_000 }, 480_000) === 240_000);
  t("aggReserveOf 缺省仍为 120_000", () => aggReserveOf(undefined, 480_000) === 120_000);
  t("aggReserveOf 第三参 capMs 仅收紧：120s 预留按 30s 上限裁短", () => aggReserveOf(undefined, 480_000, 30_000) === 30_000);
  t("aggReserveOf 第三参 capMs=0 → 0；非法/负值不放大（回退 240s 上限）",
    () => aggReserveOf({ aggregator_reserve_ms: 240_000 }, 480_000, 0) === 0
      && aggReserveOf({ aggregator_reserve_ms: 240_000 }, 480_000, -5) === 240_000
      && aggReserveOf({ aggregator_reserve_ms: 240_000 }, 480_000, "nope") === 240_000
      && aggReserveOf(undefined, 480_000, 999_999) === 120_000);
  const { baseUrlRejectReason } = hxMod;
  t("baseURL 白名单：https 通过，loopback http 通过（127.0.0.1/localhost/[::1]）",
    () => baseUrlRejectReason("https://openllamas.com/v1") === ""
      && baseUrlRejectReason("http://127.0.0.1:8080/v1") === ""
      && baseUrlRejectReason("http://localhost:3000/v1") === ""
      && baseUrlRejectReason("http://[::1]:9000/v1") === "");
  t("baseURL 白名单：明文远程 http / file / 非法 URL / 空串拒绝",
    () => /loopback/.test(baseUrlRejectReason("http://a.local/v1"))
      && /loopback/.test(baseUrlRejectReason("http://203.0.113.10/v1"))
      && /协议/.test(baseUrlRejectReason("file:///C:/kilo.json"))
      && /合法 URL/.test(baseUrlRejectReason("not a url"))
      && /为空/.test(baseUrlRejectReason("  ")));
  t("_test.resetCfgCache 已暴露", () => typeof _test?.resetCfgCache === "function");

  // ── ② loadCfg 候选回退（子进程隔离环境）──
  const home = path.join(tmpRoot, "home");
  fs.mkdirSync(home, { recursive: true });
  const dataDir = (name) => {
    const d = path.join(tmpRoot, `data-${name}`);
    writeJson(path.join(d, "kilo", "auth.json"), { openllamas: { key: "test-key" } });
    return d;
  };

  // a. KILO_CONFIG_DIR 下完整 kilo.json 优先于默认 CLI 配置
  {
    const cfgDir = path.join(tmpRoot, "cfg-a");
    const xdg = path.join(tmpRoot, "xdg-a");
    writeJson(path.join(cfgDir, "kilo.json"), {
      provider: { openllamas: { options: { baseURL: "  https://a.local/v1/  ", timeout: 1234 } } },
    });
    writeJson(path.join(xdg, "kilo", "kilo.json"), {
      provider: { openllamas: { options: { baseURL: "https://fallback.local/v1" } } },
    });
    const data = dataDir("a");
    const res = runLoadCfg(isolatedEnv({ kiloConfigDir: cfgDir, xdgConfigHome: xdg, xdgDataHome: data, home }));
    t("loadCfg 场景 a：KILO_CONFIG_DIR/kilo.json 优先且成功", () =>
      res.status === 0 && res.parsed?.ok === true && res.parsed?.baseURL === "https://a.local/v1" && res.parsed?.options?.timeout === 1234);
    t("loadCfg 场景 a：命中 60s TTL 缓存（两次调用同一对象）", () =>
      res.parsed?.cachedSame === true && res.parsed?.key === "test-key");
  }

  // b. Desktop 风格：仅 kilo.jsonc 桩（无 provider.openllamas/baseURL）→ 回退默认 CLI 配置
  {
    const cfgDir = path.join(tmpRoot, "cfg-b-desktop");
    const xdg = path.join(tmpRoot, "xdg-b");
    writeText(
      path.join(cfgDir, "kilo.jsonc"),
      JSON.stringify({ provider: { hx: { options: { timeout: 300000, chunkTimeout: 60000 } } } }, null, 2) + "\n",
    );
    writeJson(path.join(xdg, "kilo", "kilo.json"), {
      provider: { openllamas: { options: { baseURL: "https://xdg-b.local/v1/", timeout: 4321 } } },
    });
    const data = dataDir("b");
    writeJson(path.join(data, "kilo", "auth.json"), { openllamas: { key: "key-b" } });
    const res = runLoadCfg(isolatedEnv({ kiloConfigDir: cfgDir, xdgConfigHome: xdg, xdgDataHome: data, home }));
    t("loadCfg 场景 b：Desktop 桩 kilo.jsonc 跳过并回退 xdg/kilo/kilo.json", () =>
      res.status === 0 && res.parsed?.ok === true
      && res.parsed?.baseURL === "https://xdg-b.local/v1"
      && res.parsed?.key === "key-b"
      && res.parsed?.options?.timeout === 4321
      && /跨目录回退配置/.test(res.stderr ?? "") && res.stderr.includes("https://xdg-b.local/v1")
      && /auth\.json/.test(res.stderr ?? "") && /KILO_HX_NO_CFG_FALLBACK=1/.test(res.stderr ?? ""));
  }
  // b2. KILO_HX_NO_CFG_FALLBACK=1 禁用跨目录回退：仅回退树有配置 → 报错不采用
  {
    const cfgDir = path.join(tmpRoot, "cfg-b2-desktop");
    const xdg = path.join(tmpRoot, "xdg-b2");
    writeJson(path.join(cfgDir, "kilo.jsonc"), { provider: { hx: { options: { timeout: 1000 } } } });
    writeJson(path.join(xdg, "kilo", "kilo.json"), {
      provider: { openllamas: { options: { baseURL: "https://xdg-b2.local/v1" } } },
    });
    const data = dataDir("b2");
    const res = runLoadCfg({ ...isolatedEnv({ kiloConfigDir: cfgDir, xdgConfigHome: xdg, xdgDataHome: data, home }), KILO_HX_NO_CFG_FALLBACK: "1" });
    t("loadCfg 场景 b2：KILO_HX_NO_CFG_FALLBACK=1 禁用回退树（不采用 xdg 配置）", () =>
      res.status === 0 && res.parsed?.ok === false
      && !(res.parsed?.message ?? "").includes("https://xdg-b2.local/v1")
      && !(res.parsed?.message ?? "").includes(path.join(xdg, "kilo", "kilo.json")));
  }

  // c. KILO_CONFIG_DIR 目录完全不存在（ENOENT）→ 回退默认 CLI 配置
  {
    const missingDir = path.join(tmpRoot, "cfg-c-missing");
    const xdg = path.join(tmpRoot, "xdg-c");
    writeJson(path.join(xdg, "kilo", "kilo.json"), {
      provider: { openllamas: { options: { baseURL: "https://xdg-c.local/v1" } } },
    });
    const data = dataDir("c");
    writeJson(path.join(data, "kilo", "auth.json"), { openllamas: { key: "key-c" } });
    const res = runLoadCfg(isolatedEnv({ kiloConfigDir: missingDir, xdgConfigHome: xdg, xdgDataHome: data, home }));
    t("loadCfg 场景 c：主配置目录不存在（ENOENT）回退 xdg 成功", () =>
      res.status === 0 && res.parsed?.ok === true && res.parsed?.baseURL === "https://xdg-c.local/v1" && res.parsed?.key === "key-c");
  }

  // d1. 主候选 kilo.json 带 // 注释、/* */ 块注释与尾随逗号
  {
    const cfgDir = path.join(tmpRoot, "cfg-d1");
    const xdg = path.join(tmpRoot, "xdg-d1");
    writeText(path.join(cfgDir, "kilo.json"), [
      "// JSONC fixture: line comment",
      "{",
      "  \"provider\": {",
      "    \"openllamas\": {",
      "      \"options\": {",
      "        \"baseURL\": \"https://d1.local/v1\", // inline comment",
      "        /* block",
      "           comment */",
      "        \"timeout\": 1234,",
      "      },",
      "    },",
      "  },",
      "}",
    ].join("\n"));
    const data = dataDir("d1");
    const res = runLoadCfg(isolatedEnv({ kiloConfigDir: cfgDir, xdgConfigHome: xdg, xdgDataHome: data, home }));
    t("loadCfg 场景 d1：kilo.json 含行/块注释与尾随逗号可解析", () =>
      res.status === 0 && res.parsed?.ok === true && res.parsed?.baseURL === "https://d1.local/v1" && res.parsed?.options?.timeout === 1234);
  }

  // d2. 候选 kilo.jsonc 含行内 // 注释与字符串内 "https://example.com/x"、转义引号
  {
    const cfgDir = path.join(tmpRoot, "cfg-d2");
    const xdg = path.join(tmpRoot, "xdg-d2");
    writeText(path.join(cfgDir, "kilo.jsonc"), [
      "{",
      "  // desktop stub header",
      "  \"provider\": {",
      "    \"openllamas\": {",
      "      \"options\": {",
      "        \"baseURL\": \"https://d2.local/v1\", // trailing line comment",
      "        \"note\": \"https://example.com/x\", /* inline block comment */",
      "        \"escaped\": \"a \\\" // still string\",",
      "      },",
      "    },",
      "  },",
      "}",
    ].join("\n"));
    const data = dataDir("d2");
    const res = runLoadCfg(isolatedEnv({ kiloConfigDir: cfgDir, xdgConfigHome: xdg, xdgDataHome: data, home }));
    t("loadCfg 场景 d2：kilo.jsonc 行内注释 + 字符串内 URL/转义引号不被误剥", () =>
      res.status === 0 && res.parsed?.ok === true
      && res.parsed?.baseURL === "https://d2.local/v1"
      && res.parsed?.options?.note === "https://example.com/x"
      && res.parsed?.options?.escaped === "a \" // still string");
  }

  // d3. UTF-8 BOM 前缀 kilo.json 不得被静默跳过（2026-12-23 查漏）
  {
    const cfgDir = path.join(tmpRoot, "cfg-d3");
    const xdg = path.join(tmpRoot, "xdg-d3");
    writeText(path.join(cfgDir, "kilo.json"), "\uFEFF" + JSON.stringify({
      provider: { openllamas: { options: { baseURL: "https://d3.local/v1", timeout: 4321 } } },
    }));
    const data = dataDir("d3");
    const res = runLoadCfg(isolatedEnv({ kiloConfigDir: cfgDir, xdgConfigHome: xdg, xdgDataHome: data, home }));
    t("loadCfg 场景 d3：UTF-8 BOM 前缀 kilo.json 不被静默跳过", () =>
      res.status === 0 && res.parsed?.ok === true
      && res.parsed?.baseURL === "https://d3.local/v1"
      && res.parsed?.options?.timeout === 4321);
  }

  // d4. auth.json 带 UTF-8 BOM 不得让 loadCfg 抛 SyntaxError（2026-12-23 查漏）
  {
    const cfgDir = path.join(tmpRoot, "cfg-d4");
    const xdg = path.join(tmpRoot, "xdg-d4");
    writeJson(path.join(cfgDir, "kilo.json"), {
      provider: { openllamas: { options: { baseURL: "https://d4.local/v1", singleModel: "openllamas/pin-d4" } } },
    });
    const data = path.join(tmpRoot, "data-d4");
    writeText(path.join(data, "kilo", "auth.json"), "\uFEFF" + JSON.stringify({ openllamas: { key: "key-d4" } }));
    const res = runLoadCfg(isolatedEnv({ kiloConfigDir: cfgDir, xdgConfigHome: xdg, xdgDataHome: data, home }));
    t("loadCfg 场景 d4：auth.json UTF-8 BOM 可解析且 singleModel 生效", () =>
      res.status === 0 && res.parsed?.ok === true
      && res.parsed?.baseURL === "https://d4.local/v1"
      && res.parsed?.key === "key-d4"
      && res.parsed?.singleModel === "pin-d4");
    const resetScript = `
import { loadCfg, _test } from ${JSON.stringify(MOD_URL)};
await loadCfg();
const before = _test.singleModel();
_test.resetCfgCache();
console.log(JSON.stringify({ ok: true, before, after: _test.singleModel() }));
`;
    const r2 = runChild(resetScript, isolatedEnv({ kiloConfigDir: cfgDir, xdgConfigHome: xdg, xdgDataHome: data, home }));
    t("resetCfgCache 同步清空 singleModelCache", () =>
      r2.status === 0 && r2.parsed?.before === "pin-d4" && r2.parsed?.after === "");
  }

  // e. 所有候选均无可用 baseURL（含坏 JSON 候选）→ 抛带诊断与候选路径列表的 Error
  {
    const cfgDir = path.join(tmpRoot, "cfg-e-desktop");
    const xdg = path.join(tmpRoot, "xdg-e");
    writeText(path.join(cfgDir, "kilo.json"), "{ not valid json");
    writeJson(path.join(cfgDir, "kilo.jsonc"), { provider: { hx: { options: { timeout: 1000 } } } });
    writeJson(path.join(xdg, "kilo", "kilo.json"), {});
    writeJson(path.join(xdg, "kilo", "kilo.jsonc"), { provider: { hx: { options: {} } } });
    const data = dataDir("e");
    const res = runLoadCfg(isolatedEnv({ kiloConfigDir: cfgDir, xdgConfigHome: xdg, xdgDataHome: data, home }));
    const expectedPaths = [
      path.join(cfgDir, "kilo.json"),
      path.join(cfgDir, "kilo.jsonc"),
      path.join(xdg, "kilo", "kilo.json"),
      path.join(xdg, "kilo", "kilo.jsonc"),
    ];
    t("loadCfg 场景 e：全部候选无 baseURL 抛诊断错误（非 SyntaxError）", () =>
      res.status === 0 && res.parsed?.ok === false
      && res.parsed?.name !== "SyntaxError"
      && /provider\.openllamas\.options\.baseURL 未配置/.test(res.parsed?.message ?? "")
      && expectedPaths.every((p) => (res.parsed?.message ?? "").includes(p)));
  }

  // f. D4（2026-12-24）：坏 JSON 候选不再静默吞——stderr 留痕，且回退到可用候选仍成功
  {
    const cfgDir = path.join(tmpRoot, "cfg-f-badfirst");
    const xdg = path.join(tmpRoot, "xdg-f");
    writeText(path.join(cfgDir, "kilo.json"), "{ not valid json");
    writeJson(path.join(cfgDir, "kilo.jsonc"), { provider: { hx: { options: { baseURL: "https://cfg-f-fallback/v1" } } } });
    writeJson(path.join(xdg, "kilo", "kilo.json"), {});
    const data = dataDir("f");
    const res = runLoadCfg(isolatedEnv({ kiloConfigDir: cfgDir, xdgConfigHome: xdg, xdgDataHome: data, home }));
    t("loadCfg 场景 f：坏 JSON 候选留可观测痕迹（stderr 解析失败）且回退下一候选成功", () =>
      res.status === 0 && res.parsed?.ok === true && res.parsed?.baseURL === "https://cfg-f-fallback/v1"
      && /读取\/解析失败/.test(res.stderr ?? "") && res.stderr.includes(path.join(cfgDir, "kilo.json")));
  }
  // g. D4：全部候选失败时，最终诊断错误额外列出失败候选与原因（不再只像缺字段）
  {
    const cfgDir = path.join(tmpRoot, "cfg-g-allbad");
    const xdg = path.join(tmpRoot, "xdg-g");
    writeText(path.join(cfgDir, "kilo.json"), "{ not valid json");
    writeJson(path.join(cfgDir, "kilo.jsonc"), { provider: { hx: { options: { timeout: 1000 } } } });
    writeJson(path.join(xdg, "kilo", "kilo.json"), {});
    const data = dataDir("g");
    const res = runLoadCfg(isolatedEnv({ kiloConfigDir: cfgDir, xdgConfigHome: xdg, xdgDataHome: data, home }));
    t("loadCfg 场景 g：全失败错误含失败候选诊断段", () =>
      res.status === 0 && res.parsed?.ok === false && /失败候选：/.test(res.parsed?.message ?? "")
      && (res.parsed?.message ?? "").includes(path.join(cfgDir, "kilo.json")));
  }

  // h. 非法协议候选（明文远程 http）不采用：留痕并回退到合法候选
  {
    const cfgDir = path.join(tmpRoot, "cfg-h-http");
    const xdg = path.join(tmpRoot, "xdg-h");
    writeJson(path.join(cfgDir, "kilo.json"), {
      provider: { openllamas: { options: { baseURL: "http://remote.example/v1" } } },
    });
    writeJson(path.join(xdg, "kilo", "kilo.json"), {
      provider: { openllamas: { options: { baseURL: "https://good.example/v1" } } },
    });
    const data = dataDir("h");
    const res = runLoadCfg(isolatedEnv({ kiloConfigDir: cfgDir, xdgConfigHome: xdg, xdgDataHome: data, home }));
    t("loadCfg 场景 h：远程 http 候选被拒（stderr 留痕）并回退 https 候选", () =>
      res.status === 0 && res.parsed?.ok === true && res.parsed?.baseURL === "https://good.example/v1"
      && /baseURL/.test(res.stderr ?? "") && res.stderr.includes(path.join(cfgDir, "kilo.json")));
  }
  // i. 唯一候选为远程 http → 诊断错误列出失败原因（baseURL 被拒绝）
  {
    const cfgDir = path.join(tmpRoot, "cfg-i-http");
    const xdg = path.join(tmpRoot, "xdg-i");
    writeJson(path.join(cfgDir, "kilo.json"), {
      provider: { openllamas: { options: { baseURL: "http://remote.example/v1" } } },
    });
    const data = dataDir("i");
    const res = runLoadCfg(isolatedEnv({ kiloConfigDir: cfgDir, xdgConfigHome: xdg, xdgDataHome: data, home }));
    t("loadCfg 场景 i：仅远程 http 候选 → 报错含失败候选与 loopback 原因", () =>
      res.status === 0 && res.parsed?.ok === false && /失败候选：/.test(res.parsed?.message ?? "")
      && /loopback/.test(res.parsed?.message ?? ""));
  }
  // j. ask 直接传远程 http：调用前拒绝，不发 fetch、不记 ask_fail/不 trip
  {
    const data = dataDir("j");
    const script = `
import { ask } from ${JSON.stringify(MOD_URL)};
let fetchCalls = 0, rejected = false, msg = "";
globalThis.fetch = async () => { fetchCalls++; return { ok: true, status: 200, body: { getReader: () => ({ read: async () => ({ done: true }) }) } }; };
try {
  await ask({ baseURL: "http://remote.example/v1", key: "k", model: "m", prompt: "x", timeoutMs: 1000, idleMs: 500, attempts: 3 });
} catch (e) { rejected = true; msg = String(e?.message ?? e); }
console.log(JSON.stringify({ rejected, msg, fetchCalls }));
`;
    const res = runChild(script, isolatedEnv({
      kiloConfigDir: path.join(tmpRoot, "cfg-unused-j"),
      xdgConfigHome: path.join(tmpRoot, "xdg-unused-j"),
      xdgDataHome: data,
      home,
    }));
    const events = readEvents(data);
    t("ask 拒绝明文远程 http baseURL：不 fetch、不重试、不写失败遥测", () =>
      res.status === 0 && res.parsed?.rejected === true && res.parsed?.fetchCalls === 0
      && /baseURL 被拒绝/.test(res.parsed?.msg ?? "") && events.length === 0);
  }

  // ── ③ 外部 abort / 墙钟到期不记 ask_fail ──
  const port = await startHangServer();

  const abortScript = `
import { askWithDeadline } from ${JSON.stringify(MOD_URL)};
let rejected = false, errMsg = "", elapsed = 0;
const t0 = Date.now();
try {
  await askWithDeadline(
    { baseURL: "http://127.0.0.1:${port}/v1", key: "test", model: "m-abort-test", prompt: "hi", timeoutMs: 1500, idleMs: 1000, attempts: 1 },
    Date.now() + 150,
    "测试席",
  );
} catch (e) { rejected = true; errMsg = String(e?.message ?? e); elapsed = Date.now() - t0; }
console.log(JSON.stringify({ rejected, errMsg, elapsed }));
`;
  {
    const data = path.join(tmpRoot, "data-abort");
    const res = runChild(abortScript, isolatedEnv({
      kiloConfigDir: path.join(tmpRoot, "cfg-unused"),
      xdgConfigHome: path.join(tmpRoot, "xdg-unused"),
      xdgDataHome: data,
      home,
    }));
    const events = readEvents(data);
    const failEvents = events.filter((e) => e.action === "ask_fail");
    const abortEvents = events.filter((e) => e.action === "ask_deadline_abort" && e.model === "m-abort-test");
    t("墙钟到期 askWithDeadline 拒绝且快速返回（<2s）", () =>
      res.status === 0 && res.parsed?.rejected === true && res.parsed?.elapsed < 2000
      && /测试席 墙钟预算/.test(res.parsed?.errMsg ?? ""));
    t("外部 abort 不产生任何 ask_fail 记录", () => failEvents.length === 0);
    t("外部 abort 写出 ask_deadline_abort（含 ts/kind/model/elapsedMs，无 error 字段）", () =>
      abortEvents.length >= 1 && abortEvents.every((e) =>
        e.kind === "hx-client"
        && typeof e.ts === "string" && !Number.isNaN(Date.parse(e.ts))
        && e.model === "m-abort-test"
        && typeof e.elapsedMs === "number" && e.elapsedMs >= 0
        && e.error === undefined));
  }

  // ④ half-open probe 被外部取消/墙钟到期：不得误关断断路器（旧实现走 cbOnProbeNeutral → closed）
  const probeAbandonScript = `
import { askWithDeadline, circuitState, _test } from ${JSON.stringify(MOD_URL)};
_test.forceHalfOpenReady(1);
let err1 = "", err2 = "", elapsed2 = 0;
try {
  await askWithDeadline(
    { baseURL: "http://127.0.0.1:${port}/v1", key: "test", model: "m-probe-abandon", prompt: "hi", timeoutMs: 1500, idleMs: 1000, attempts: 1 },
    Date.now() + 150,
    "测试席",
  );
} catch (e) { err1 = String(e?.message ?? e); }
const stateAfterAbort = circuitState();
const t0 = Date.now();
try {
  await askWithDeadline(
    { baseURL: "http://127.0.0.1:${port}/v1", key: "test", model: "m-probe-next", prompt: "hi", timeoutMs: 1500, idleMs: 1000, attempts: 1 },
    Date.now() + 150,
    "测试席",
  );
} catch (e) { err2 = String(e?.message ?? e); elapsed2 = Date.now() - t0; }
console.log(JSON.stringify({ err1, stateAfterAbort, err2, elapsed2, stateAfterSecond: circuitState() }));
`;
  {
    const data = path.join(tmpRoot, "data-probe-abandon");
    const res = runChild(probeAbandonScript, isolatedEnv({
      kiloConfigDir: path.join(tmpRoot, "cfg-unused"),
      xdgConfigHome: path.join(tmpRoot, "xdg-unused"),
      xdgDataHome: data,
      home,
    }));
    t("half-open probe 外部取消/墙钟到期后保持 half-open 不误关断", () =>
      res.status === 0
      && /测试席 墙钟预算/.test(res.parsed?.err1 ?? "")
      && res.parsed?.stateAfterAbort === "half-open");
    t("probe 取消释放 probe 锁：下一请求可再次探测（非 circuitOpen 快速失败）", () =>
      res.status === 0
      && res.parsed?.elapsed2 < 2000
      && /测试席 墙钟预算/.test(res.parsed?.err2 ?? "")
      && !/断路器 open/.test(res.parsed?.err2 ?? "")
      && res.parsed?.stateAfterSecond === "half-open");
  }

  const statusDeadlineScript = `
import http from "node:http";
import { askWithDeadline } from ${JSON.stringify(MOD_URL)};
// 子进程自建 server：runChild 用 spawnSync 会阻塞父进程事件循环，父进程里的 server 无法应答
const srv = http.createServer((req, res) => {
  req.on("data", () => {});
  req.on("end", () => {});
  res.writeHead(401, { "content-type": "application/json" });
  res.write("{\\"error\\":");
  res.flushHeaders?.();
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const port401 = srv.address().port;
let out = { rejected: false };
const t0 = Date.now();
try {
  await askWithDeadline(
    { baseURL: "http://127.0.0.1:" + port401 + "/v1", key: "test", model: "m-401-deadline", prompt: "hi", timeoutMs: 3000, idleMs: 3000, attempts: 1 },
    Date.now() + 150,
    "测试席",
  );
} catch (e) {
  out = {
    rejected: true,
    msg: String(e?.message ?? e),
    statusCode: e?.statusCode,
    status: e?.status,
    causeStatusCode: e?.cause?.statusCode,
    elapsed: Date.now() - t0,
  };
}
srv.closeAllConnections?.();
await new Promise((r) => srv.close(r));
console.log(JSON.stringify(out));
`;
  {
    const data = path.join(tmpRoot, "data-status-deadline");
    const res = runChild(statusDeadlineScript, isolatedEnv({
      kiloConfigDir: path.join(tmpRoot, "cfg-unused"),
      xdgConfigHome: path.join(tmpRoot, "xdg-unused"),
      xdgDataHome: data,
      home,
    }));
    const events = readEvents(data);
    const failEvents = events.filter((e) => e.action === "ask_fail" && e.model === "m-401-deadline");
    const abortEvents = events.filter((e) => e.action === "ask_deadline_abort" && e.model === "m-401-deadline");
    t("墙钟包装保留 401 statusCode/status 与 cause（早停判型不丢）", () =>
      res.status === 0 && res.parsed?.rejected === true
      && res.parsed?.elapsed < 2500
      && /测试席 墙钟预算/.test(res.parsed?.msg ?? "")
      && res.parsed?.statusCode === 401
      && res.parsed?.causeStatusCode === 401);
    t("墙钟到期时已收到的 401 定义性失败仍记 ask_fail（http_401/status 401）", () =>
      res.status === 0 && res.parsed?.rejected === true
      && failEvents.some((e) => e.error === "http_401" && e.status === 401));
    t("401+墙钟到期同时记 ask_deadline_abort", () =>
      res.status === 0 && abortEvents.length >= 1);
  }

  const backoffAbortScript = `
import http from "node:http";
import { askWithDeadline } from ${JSON.stringify(MOD_URL)};
const srv = http.createServer((req, res) => {
  req.on("data", () => {});
  req.on("end", () => {});
  res.writeHead(503, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message: "overloaded" } }));
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const port503 = srv.address().port;
let out = { rejected: false };
const t0 = Date.now();
try {
  await askWithDeadline(
    { baseURL: "http://127.0.0.1:" + port503 + "/v1", key: "test", model: "m-backoff-abort", prompt: "hi", timeoutMs: 3000, idleMs: 3000, attempts: 3 },
    Date.now() + 500,
    "测试席",
  );
} catch (e) {
  out = { rejected: true, msg: String(e?.message ?? e), elapsed: Date.now() - t0 };
}
srv.closeAllConnections?.();
await new Promise((r) => srv.close(r));
console.log(JSON.stringify(out));
`;
  {
    const data = path.join(tmpRoot, "data-backoff-abort");
    const res = runChild(backoffAbortScript, isolatedEnv({
      kiloConfigDir: path.join(tmpRoot, "cfg-unused"),
      xdgConfigHome: path.join(tmpRoot, "xdg-unused"),
      xdgDataHome: data,
      home,
    }));
    const events = readEvents(data);
    const abortEvents = events.filter((e) => e.action === "ask_deadline_abort" && e.model === "m-backoff-abort");
    const failEvents = events.filter((e) => e.action === "ask_fail" && e.model === "m-backoff-abort");
    t("503 退避期墙钟到期仍写出 ask_deadline_abort（补记，不静默）", () =>
      res.status === 0 && res.parsed?.rejected === true
      && /测试席 墙钟预算/.test(res.parsed?.msg ?? "")
      && abortEvents.length === 1 && failEvents.length === 0);
  }

  const idleScript = `
import { ask } from ${JSON.stringify(MOD_URL)};
let rejected = false, errMsg = "", elapsed = 0;
const t0 = Date.now();
try {
  await ask(
    { baseURL: "http://127.0.0.1:${port}/idle/v1", key: "test", model: "m-idle-test", prompt: "hi", timeoutMs: 2000, idleMs: 60, attempts: 1 },
  );
} catch (e) { rejected = true; errMsg = String(e?.message ?? e); elapsed = Date.now() - t0; }
console.log(JSON.stringify({ rejected, errMsg, elapsed }));
`;
  {
    const data = path.join(tmpRoot, "data-idle");
    const res = runChild(idleScript, isolatedEnv({
      kiloConfigDir: path.join(tmpRoot, "cfg-unused"),
      xdgConfigHome: path.join(tmpRoot, "xdg-unused"),
      xdgDataHome: data,
      home,
    }));
    const events = readEvents(data);
    const failEvents = events.filter((e) => e.action === "ask_fail" && e.model === "m-idle-test");
    const idleFail = failEvents.find((e) => e.error === "timeout_idle" || e.error === "timeout_total");
    t("对照：真实空闲/总超时仍写 ask_fail（timeout_idle 或 timeout_total）", () =>
      res.status === 0 && res.parsed?.rejected === true
      && failEvents.length >= 1 && !!idleFail
      && idleFail.kind === "hx-client");
  }

  // 响应头等待也受 idleMs 看门狗约束（服务端 2s 后才发头；idleMs=150ms 应提前中止并记 timeout_idle，而非等满 1500ms 总超时）。
  const preHeaderStallScript = `
import { ask } from ${JSON.stringify(MOD_URL)};
let rejected = false, errMsg = "", elapsed = 0;
const t0 = Date.now();
try {
  await ask(
    { baseURL: "http://127.0.0.1:${servers[0].address().port}/preheader/v1", key: "test", model: "m-preheader-idle", prompt: "hi", timeoutMs: 1500, idleMs: 150, attempts: 1 },
  );
} catch (e) { rejected = true; errMsg = String(e?.message ?? e); elapsed = Date.now() - t0; }
console.log(JSON.stringify({ rejected, errMsg, elapsed }));
`;
  {
    const data = path.join(tmpRoot, "data-preheader-idle");
    const res = runChild(preHeaderStallScript, isolatedEnv({
      kiloConfigDir: path.join(tmpRoot, "cfg-unused"),
      xdgConfigHome: path.join(tmpRoot, "xdg-unused"),
      xdgDataHome: data,
      home,
    }));
    const failEvents = readEvents(data).filter((e) => e.action === "ask_fail" && e.model === "m-preheader-idle");
    t("响应头迟迟不发时按 idleMs 空闲超时中止并写 timeout_idle（不等总超时）", () =>
      res.status === 0 && res.parsed?.rejected === true
      && /流式响应空闲超过 150ms/.test(res.parsed?.errMsg ?? "")
      && res.parsed?.elapsed < 1200
      && failEvents.some((e) => e.error === "timeout_idle"));
  }

  // ── 第7轮查漏补缺：JSON / !res.ok 预读 res.text() 不得吞掉内部总超时或外部 abort（防误报「非 SSE 响应」并白烧重试预算）──
  const jsonHangScript = `
import http from "node:http";
import { ask } from ${JSON.stringify(MOD_URL)};
const counts = { jsonHang: 0, errHang: 0, extAbort: 0 };
const srv = http.createServer((req, res) => {
  req.on("data", () => {});
  req.on("end", () => {
    const u = String(req.url ?? "");
    if (u.includes("/json-hang/")) {
      counts.jsonHang++;
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"phase":"wor'); // 发半截 JSON 后挂起，不 end
    } else if (u.includes("/err-hang/")) {
      counts.errHang++;
      res.writeHead(500, { "content-type": "application/json" });
      res.write('{"error":"part'); // 非 ok 错误体挂起
    } else {
      counts.extAbort++;
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"queued":');
    }
  });
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const root = "http://127.0.0.1:" + srv.address().port;
const out = { counts };
try { await ask({ baseURL: root + "/json-hang/v1", key: "test", model: "m-json-hang", prompt: "hi", timeoutMs: 500, idleMs: 5000, attempts: 3 }); }
catch (e) { out.aMsg = String(e?.message ?? e); }
try { await ask({ baseURL: root + "/err-hang/v1", key: "test", model: "m-err-hang", prompt: "hi", timeoutMs: 500, idleMs: 5000, attempts: 3 }); }
catch (e) { out.bMsg = String(e?.message ?? e); out.bStatus = e?.statusCode ?? null; }
try { await ask({ baseURL: root + "/ext-abort/v1", key: "test", model: "m-ext-abort", prompt: "hi", timeoutMs: 5000, idleMs: 5000, attempts: 3, signal: AbortSignal.timeout(100) }); }
catch (e) { out.cMsg = String(e?.message ?? e); }
srv.closeAllConnections?.();
await new Promise((r) => srv.close(r));
console.log(JSON.stringify(out));
`;
  {
    const data = path.join(tmpRoot, "data-json-hang");
    const res = runChild(jsonHangScript, isolatedEnv({
      kiloConfigDir: path.join(tmpRoot, "cfg-unused"),
      xdgConfigHome: path.join(tmpRoot, "xdg-unused"),
      xdgDataHome: data,
      home,
    }));
    const events = readEvents(data);
    const aFail = events.filter((e) => e.action === "ask_fail" && e.model === "m-json-hang");
    const bFail = events.filter((e) => e.action === "ask_fail" && e.model === "m-err-hang");
    const cFail = events.filter((e) => e.action === "ask_fail" && e.model === "m-ext-abort");
    const cAbort = events.filter((e) => e.action === "ask_deadline_abort" && e.model === "m-ext-abort");
    t("200 JSON body 挂死触发总超时：报「总时长超过」、attempts=3 也不重试（请求仅 1 次）且记 timeout_total",
      () => res.status === 0 && res.parsed?.counts?.jsonHang === 1
        && /总时长超过/.test(res.parsed?.aMsg ?? "") && !/非 SSE 响应/.test(res.parsed?.aMsg ?? "")
        && aFail.some((e) => e.error === "timeout_total"));
    t("500 错误体挂死触发总超时：透出超时原因（非空 HTTP 500 伪装）且不白烧重试（请求仅 1 次）",
      () => res.status === 0 && res.parsed?.counts?.errHang === 1
        && /总时长超过/.test(res.parsed?.bMsg ?? "")
        && bFail.some((e) => e.error === "timeout_total"));
    t("JSON body 挂死期间外部 signal 取消：不吞 abort、不记 ask_fail、记 ask_deadline_abort",
      () => res.status === 0 && res.parsed?.counts?.extAbort === 1
        && !/非 SSE 响应/.test(res.parsed?.cMsg ?? "")
        && cFail.length === 0 && cAbort.length >= 1);
  }

  // ── P0-4：SSE event:error 帧反复失败 → 同模型重试受 attempts 与墙钟预算双重约束 ──
  const sseErrBudgetScript = `
import http from "node:http";
import { ask } from ${JSON.stringify(MOD_URL)};
const counts = Object.create(null);
const srv = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    let m = "";
    try { m = JSON.parse(body).model; } catch {}
    counts[m] = (counts[m] || 0) + 1;
    setTimeout(() => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"PARTIAL"}}]}\\n\\n');
      res.write('event: error\\ndata: {"error":{"code":"rate_limit_exceeded","message":"RES_LEAK_SECRET"}}\\n\\n');
      res.write('data: [DONE]\\n\\n');
      res.end();
    }, 450);
  });
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const baseURL = "http://127.0.0.1:" + srv.address().port + "/v1";
const out = { counts };
const b1T0 = Date.now();
try {
  await ask({ baseURL, key: "test", model: "m-sse-err-budget", prompt: "hi", timeoutMs: 2000, idleMs: 1000, attempts: 10 });
  out.b1Returned = true;
} catch (e) { out.b1StreamIncomplete = e?.streamIncomplete === true; out.b1Msg = String(e?.message ?? e); }
out.b1Elapsed = Date.now() - b1T0;
try {
  await ask({ baseURL, key: "test", model: "m-sse-err-a1", prompt: "hi", timeoutMs: 10000, idleMs: 2000, attempts: 1 });
  out.a1Returned = true;
} catch (e) { out.a1StreamIncomplete = e?.streamIncomplete === true; }
srv.closeAllConnections?.();
await new Promise((r) => srv.close(r));
console.log(JSON.stringify(out));
`;
  {
    const data = path.join(tmpRoot, "data-sse-err-budget");
    const res = runChild(sseErrBudgetScript, isolatedEnv({
      kiloConfigDir: path.join(tmpRoot, "cfg-unused"),
      xdgConfigHome: path.join(tmpRoot, "xdg-unused"),
      xdgDataHome: data,
      home,
    }));
    const o = res.parsed ?? {};
    const b1Count = o.counts?.["m-sse-err-budget"] ?? 0;
    const b1Bounded = res.status === 0 && !o.b1Returned && o.b1StreamIncomplete === true
      && b1Count >= 2 && b1Count <= 3
      && typeof o.b1Elapsed === "number" && o.b1Elapsed < 5000;
    if (!b1Bounded) {
      console.error("  详情:", JSON.stringify(o));
    }
    t("event:error 反复失败 + attempts=10：受墙钟预算封顶（timeout=2000 时重试 2-3 次而非 10，耗时有界 <5s），抛 streamIncomplete 且不返回半截",
      () => b1Bounded);
    t("event:error 失败 + attempts=1：零重试恰好请求 1 次并抛 streamIncomplete",
      () => !o.a1Returned && o.a1StreamIncomplete === true && o.counts?.["m-sse-err-a1"] === 1);
    const eventsRaw = (() => {
      const f = path.join(data, "kilo", "failover-events.jsonl");
      return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
    })();
    const failEvents = readEvents(data).filter((e) => e.model === "m-sse-err-budget" && e.action === "ask_fail");
    t("event:error 终局遥测仅 1 条 stream_incomplete，且上游 error.message 原文不泄漏",
      () => failEvents.length === 1 && failEvents[0].error === "stream_incomplete"
        && !eventsRaw.includes("RES_LEAK_SECRET") && !String(o.b1Msg ?? "").includes("RES_LEAK_SECRET"));
  }
} finally {
  for (const srv of servers) {
    try { srv.closeAllConnections?.(); } catch { /* 忽略 */ }
    await new Promise((resolve) => srv.close(resolve));
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`hx-client resilience: ${pass} passed, ${fail} failed / ${pass + fail} total`);
if (fail) console.error(`失败：${failed.join(", ")}`);
process.exitCode = fail ? 1 : 0;
