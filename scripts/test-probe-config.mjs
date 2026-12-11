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
      "options": { "baseURL": "https://legacy.example/v1/", "compactionEffort": "low", },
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
  console.log("[test-probe-config] config-dir/tolerant-json/provider-hx/auth passed");
} finally {
  for (const [k, v] of Object.entries(old)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}
