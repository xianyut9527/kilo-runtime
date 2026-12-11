// 探针共享配置加载（probe-models / probe-cache 共用；只读、不联网、不回显 key）。
// 口径与 lib/hx-client 一致：kilo.json 读部署副本，key 不在 kilo.json（provider 只有
// name/npm/options/models），按 openllamas.key（fallback hx.key）从 auth.json 取；
// 数据目录与 kilo.db / failover-events.jsonl 同根（XDG_DATA_HOME 优先）。
// 调用方负责在 key/baseURL 缺失时给出自己的诊断输出并退出。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function parseJsonTolerant(text) {
  try { return JSON.parse(text); } catch { /* \u5C1D\u8BD5\u53EA\u5265\u5B57\u7B26\u4E32\u5916\u7684\u5C3E\u968F\u9017\u53F7 */ }
  let out = "", inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (j < text.length && (text[j] === "}" || text[j] === "]")) continue;
    }
    out += c;
  }
  return JSON.parse(out);
}

export function loadProbeConfig() {
  const configDir = process.env.KILO_CONFIG_DIR
    || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "kilo");
  const cfgPath = path.join(configDir, "kilo.json");
  const raw = fs.readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, "");
  const cfg = parseJsonTolerant(raw);
  const prov = (cfg.provider && (cfg.provider.openllamas || cfg.provider.hx)) || null;
  const opts = prov?.options || {};
  const baseURL = String(opts.baseURL || "").replace(/\/+$/, "");

  const dataDirs = [
    process.env.XDG_DATA_HOME && path.join(process.env.XDG_DATA_HOME, "kilo"),
    path.join(os.homedir(), ".local", "share", "kilo"),
    configDir,
  ].filter(Boolean);
  let key = "";
  let authPath = "";
  for (const d of dataDirs) {
    const p = path.join(d, "auth.json");
    if (!fs.existsSync(p)) continue;
    try {
      const auth = JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
      key = (auth && ((auth.openllamas && auth.openllamas.key) || (auth.hx && auth.hx.key))) || "";
      if (key) { authPath = p; break; }
    } catch { /* 下一个候选 */ }
  }

  return { cfgPath, cfg, prov, opts, baseURL, key, authPath };
}

export function probeHeaders(key) {
  return { Authorization: "Bearer " + key, "Content-Type": "application/json" };
}
