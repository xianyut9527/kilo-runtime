// 探针共享配置加载（probe-models / probe-cache 共用；只读、不联网、不回显 key）。
// 口径与 lib/hx-client 一致：kilo.json 读部署副本，key 不在 kilo.json（provider 只有
// name/npm/options/models），按 openllamas.key（fallback hx.key）从 auth.json 取；
// 数据目录与 kilo.db / failover-events.jsonl 同根（XDG_DATA_HOME 优先）。
// 配置候选同 loadCfg：KILO_CONFIG_DIR/kilo.json|.jsonc → 默认 CLI 配置目录同名两份，
// 取首个 baseURL 非空者（Desktop 运行态 KILO_CONFIG_DIR 指向仅含桩 .jsonc 的 runtime 目录）。
// 调用方负责在 key/baseURL 缺失时给出自己的诊断输出并退出。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function stripTrailingCommas(text) {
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
  return out;
}

// JSONC 注释剥离（与 lib/hx-client.ts parseJsonc 同口径）：// 行注释与 /* */ 块注释替换为空格，
// 保留换行；字符串内的 //、/* 与 \"、\\ 转义受保护，不被误删。
function stripJsonComments(text) {
  let out = "", inStr = false, esc = false, inLine = false, inBlock = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];
    if (inLine) {
      if (c === "\n" || c === "\r") { inLine = false; out += c; }
      else out += " ";
      continue;
    }
    if (inBlock) {
      if (c === "*" && next === "/") { inBlock = false; out += "  "; i++; continue; }
      out += (c === "\n" || c === "\r") ? c : " ";
      continue;
    }
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === "/" && next === "/") { inLine = true; out += "  "; i++; continue; }
    if (c === "/" && next === "*") { inBlock = true; out += "  "; i++; continue; }
    out += c;
  }
  return out;
}

export function parseJsonTolerant(text) {
  const src = String(text ?? "").replace(/^\uFEFF+/, "");
  try { return JSON.parse(src); } catch { /* 尝试剥字符串外的尾随逗号 */ }
  try { return JSON.parse(stripTrailingCommas(src)); } catch { /* 尝试剥离 JSONC 注释后再剥尾逗号 */ }
  return JSON.parse(stripTrailingCommas(stripJsonComments(src)));
}

export function loadProbeConfig() {
  const defaultDir = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "kilo");
  const configDir = process.env.KILO_CONFIG_DIR || defaultDir;
  const dirs = path.resolve(configDir) === path.resolve(defaultDir) ? [configDir] : [configDir, defaultDir];
  const candidates = dirs.flatMap((d) => [path.join(d, "kilo.json"), path.join(d, "kilo.jsonc")]);
  let cfgPath = "";
  let cfg = null;
  let firstParsed = null;
  for (const p of candidates) {
    try {
      const parsed = parseJsonTolerant(fs.readFileSync(p, "utf8"));
      if (!firstParsed) firstParsed = { path: p, cfg: parsed };
      const open = parsed?.provider?.openllamas;
      const legacy = parsed?.provider?.hx;
      const opts = open?.options ?? legacy?.options ?? {};
      if (typeof opts.baseURL === "string" && opts.baseURL.trim().length > 0) { cfgPath = p; cfg = parsed; break; }
    } catch { /* 下一候选 */ }
  }
  if (!cfg && firstParsed) { cfgPath = firstParsed.path; cfg = firstParsed.cfg; }
  if (!cfg) throw new Error(`未找到可用 Kilo 配置（已尝试：${candidates.join(", ")}）`);
  const open = cfg?.provider?.openllamas;
  const legacy = cfg?.provider?.hx;
  const opts = open?.options ?? legacy?.options ?? {};
  const prov = open?.options ? open : (legacy ?? open ?? null);
  const baseURL = (typeof opts.baseURL === "string" ? opts.baseURL.trim() : "").replace(/\/+$/, "");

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
      const auth = parseJsonTolerant(fs.readFileSync(p, "utf8"));
      key = (auth && ((auth.openllamas && auth.openllamas.key) || (auth.hx && auth.hx.key))) || "";
      if (key) { authPath = p; break; }
    } catch { /* 下一个候选 */ }
  }

  return { cfgPath, cfg, prov, opts, baseURL, key, authPath };
}

export function probeHeaders(key) {
  return { Authorization: "Bearer " + key, "Content-Type": "application/json" };
}
