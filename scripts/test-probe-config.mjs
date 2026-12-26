#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadProbeConfig } from "./lib/probe-config.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kilo-probe-config-"));
const old = {
  KILO_CONFIG_DIR: process.env.KILO_CONFIG_DIR,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  XDG_DATA_HOME: process.env.XDG_DATA_HOME,
};
try {
  const configDir = path.join(tmp, "isolated-config");
  const dataDir = path.join(tmp, "isolated-data");
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, "kilo"), { recursive: true });
  fs.writeFileSync(path.join(configDir, "kilo.json"), `{
    "note": "字符串里的 ,} 不得被尾随逗号清理破坏",
    "provider": { "hx": {
      "baseURL": "https://provider-level-must-not-win.example/v1/",
      "options": { "baseURL": "  https://legacy.example/v1/  ", "compactionEffort": "low", },
    }, },
  }`);
  fs.writeFileSync(path.join(dataDir, "kilo", "auth.json"), JSON.stringify({ hx: { key: "test-key" } }));
  process.env.KILO_CONFIG_DIR = configDir;
  process.env.XDG_DATA_HOME = dataDir;
  delete process.env.XDG_CONFIG_HOME;

  const loaded = loadProbeConfig();
  assert.equal(loaded.cfgPath, path.join(configDir, "kilo.json"));
  assert.equal(loaded.baseURL, "https://legacy.example/v1");
  assert.equal(loaded.opts.compactionEffort, "low");
  assert.equal(loaded.key, "test-key");
  assert.equal(loaded.authPath, path.join(dataDir, "kilo", "auth.json"));
  assert.equal(loaded.cfg.note, "字符串里的 ,} 不得被尾随逗号清理破坏");

  // auth.json 与 hx-client 同口径走 parseJsonTolerant：多 BOM/尾逗号不得误报缺 key
  const tolerantAuthData = path.join(tmp, "tolerant-auth-data");
  fs.mkdirSync(path.join(tolerantAuthData, "kilo"), { recursive: true });
  fs.writeFileSync(
    path.join(tolerantAuthData, "kilo", "auth.json"),
    "\uFEFF\uFEFF{\"openllamas\":{\"key\":\"tolerant-auth-key\"},}",
    "utf8",
  );
  process.env.XDG_DATA_HOME = tolerantAuthData;
  const tolerantAuth = loadProbeConfig();
  assert.equal(tolerantAuth.key, "tolerant-auth-key");
  assert.equal(tolerantAuth.authPath, path.join(tolerantAuthData, "kilo", "auth.json"));
  process.env.XDG_DATA_HOME = dataDir;

  // JSONC + 多 BOM：合法 kilo.jsonc 不得因注释/块注释/尾逗号/多 BOM 解析失败而回退到同目录空桩 kilo.json
  const jsoncDir = path.join(tmp, "jsonc-config");
  fs.mkdirSync(jsoncDir, { recursive: true });
  fs.writeFileSync(path.join(jsoncDir, "kilo.json"), "{}");
  const jsoncText =
    "\uFEFF\uFEFF{\n" +
    "  // 行注释：字符串内的 // 与 /* 不得被当注释\n" +
    "  \"note\": \"https://example.invalid/docs//x /* not-comment */ \\\"quoted\\\" path\\\\to\",\n" +
    "  /* 块注释\n" +
    "     跨行 * / 不结束 */\n" +
    "  \"provider\": {\n" +
    "    \"openllamas\": {\n" +
    "      \"options\": {\n" +
    "        \"baseURL\": \"https://jsonc.example/v1/\", // 尾注释\n" +
    "      },\n" +
    "    },\n" +
    "  },\n" +
    "}\n";
  fs.writeFileSync(path.join(jsoncDir, "kilo.jsonc"), jsoncText, "utf8");
  process.env.KILO_CONFIG_DIR = jsoncDir;
  process.env.XDG_CONFIG_HOME = path.join(tmp, "xdg-isolated");
  process.env.XDG_DATA_HOME = dataDir;
  const jsoncLoaded = loadProbeConfig();
  assert.equal(jsoncLoaded.cfgPath, path.join(jsoncDir, "kilo.jsonc"));
  assert.equal(jsoncLoaded.baseURL, "https://jsonc.example/v1");
  assert.equal(jsoncLoaded.cfg.note, 'https://example.invalid/docs//x /* not-comment */ "quoted" path\\to');

  // Desktop 运行态回退：KILO_CONFIG_DIR 指向仅含桩 .jsonc 的目录 → 读默认 CLI 配置
  const fallbackXdg = path.join(tmp, "xdg-fallback");
  const fallbackKilo = path.join(fallbackXdg, "kilo");
  const stubDir = path.join(tmp, "desktop-stub");
  fs.mkdirSync(fallbackKilo, { recursive: true });
  fs.mkdirSync(stubDir, { recursive: true });
  fs.writeFileSync(path.join(fallbackKilo, "kilo.json"), JSON.stringify({ provider: { openllamas: { options: { baseURL: "https://fallback.example/v1" } } } }));
  fs.writeFileSync(path.join(stubDir, "kilo.jsonc"), JSON.stringify({ permission: { suggest: "deny" } }));
  process.env.KILO_CONFIG_DIR = stubDir;
  process.env.XDG_CONFIG_HOME = fallbackXdg;
  process.env.XDG_DATA_HOME = dataDir;
  const fallbackLoaded = loadProbeConfig();
  assert.equal(fallbackLoaded.cfgPath, path.join(fallbackKilo, "kilo.json"));
  assert.equal(fallbackLoaded.baseURL, "https://fallback.example/v1");
  assert.equal(fallbackLoaded.key, "test-key");
  assert.equal(fallbackLoaded.authPath, path.join(dataDir, "kilo", "auth.json"));

  // baseURL 非字符串（boolean/number）不得被 String() 强转成可用候选 → 跳过并回退下一候选
  const badTypeDir = path.join(tmp, "bad-type-config");
  const badTypeXdg = path.join(tmp, "bad-type-xdg");
  fs.mkdirSync(badTypeDir, { recursive: true });
  fs.mkdirSync(path.join(badTypeXdg, "kilo"), { recursive: true });
  fs.writeFileSync(path.join(badTypeDir, "kilo.json"), JSON.stringify({ provider: { openllamas: { options: { baseURL: true } } } }));
  fs.writeFileSync(path.join(badTypeDir, "kilo.jsonc"), JSON.stringify({ provider: { openllamas: { options: { baseURL: 123 } } } }));
  fs.writeFileSync(path.join(badTypeXdg, "kilo", "kilo.json"), JSON.stringify({ provider: { openllamas: { options: { baseURL: "https://typed-fallback.example/v1/" } } } }));
  process.env.KILO_CONFIG_DIR = badTypeDir;
  process.env.XDG_CONFIG_HOME = badTypeXdg;
  process.env.XDG_DATA_HOME = dataDir;
  const typedLoaded = loadProbeConfig();
  assert.equal(typedLoaded.cfgPath, path.join(badTypeXdg, "kilo", "kilo.json"));
  assert.equal(typedLoaded.baseURL, "https://typed-fallback.example/v1");

  // 迁移窗口：provider.openllamas 存在但无 options → 回退读取 provider.hx.options
  const windowDir = path.join(tmp, "migration-window-config");
  fs.mkdirSync(windowDir, { recursive: true });
  fs.writeFileSync(path.join(windowDir, "kilo.json"), JSON.stringify({
    provider: {
      openllamas: { models: {} },
      hx: { options: { baseURL: "https://hx-window.example/v1/", timeout: 321 } },
    },
  }));
  process.env.KILO_CONFIG_DIR = windowDir;
  process.env.XDG_CONFIG_HOME = path.join(tmp, "xdg-window-isolated");
  process.env.XDG_DATA_HOME = dataDir;
  const windowLoaded = loadProbeConfig();
  assert.equal(windowLoaded.cfgPath, path.join(windowDir, "kilo.json"));
  assert.equal(windowLoaded.baseURL, "https://hx-window.example/v1");
  assert.equal(windowLoaded.opts.baseURL, "https://hx-window.example/v1/");
  assert.equal(windowLoaded.opts.timeout, 321);
  assert.equal(windowLoaded.prov, windowLoaded.cfg.provider.hx);
  console.log("[test-probe-config] config-dir/tolerant-json/provider-hx/auth/auth-tolerant/desktop-fallback/typed-baseurl/migration-window passed");
} finally {
  for (const [k, v] of Object.entries(old)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}
