// W3.7 质量门禁（三层交付检查的层 1 + 层 2）
//
// 层 1 步骤符合性：模型把 todo 标记 completed 时，交叉核对执行痕迹
//   （bash 命令 / 编辑文件 / 检索记录），「声称完成但无痕迹」即时回注警告。
//   启发式 fail-open：纯中文 todo、无可提取关键词的条目跳过审计（宁可漏报不误报）。
//   证据池含检索工具（read/grep/glob）——纯调研任务的痕迹此前不入池，必然误报。
// 层 2 测试缺口（W3.10 硬门禁）：编辑过代码文件 × 未跑过任何验证命令时，
//   todowrite「全部标记完成」在 before 钩子被直接否决（工具报错，比附注警告更难无视）。
//   逃生门：确认无法验证时显式登记 `echo "verify-skipped: 原因"`，跳过行为可审计，
//   不允许静默。仅代码后缀触发；文档/配置编辑不受限。
//   验证命令按「命令动词位」锚定识别——子串匹配会把 `git tag v0.1-test` 这类
//   含 test 字样的普通命令误判成「已验证」，方向是吞掉警告。
// 附加：edit/write 后按后缀跑静态检查（ruff / tsc --noEmit）——2026-09-22 改异步防抖：
//   编辑不再阻塞工具返回（5s 防抖 + 单飞后台跑，stderr 可观测），诊断积压在交付节点
//   强制冲刷回注（质量兜底不丢，成本集中支付一次）；冲刷有总预算上限（30s）+ 编辑计数
//   比对（复用层 2「末次编辑后」语义：等待期间又编辑 → 诊断不覆盖末次编辑，补跑一轮，
//   仍不覆盖则带陈旧标注返回，防防抖单飞下死等或分钟级阻塞）；tsc 加 --incremental
//   （tsbuildinfo 存 Kilo 数据目录按项目哈希隔离，不污染用户项目；老 TS/写失败自动降级
//   全量，损坏自动删除重建）。工具可用性一次性探测、并发单飞共享一次 tsc、同文件 mtime
//   缓存复用语义不变。
// 层 3 全自动闭环（W3.9/W3.11）：交付节点（todo 全 completed + 高风险文件，或 ≥8 个代码文件
//   ——纯文档会话不烧审查费）由插件直调 dual-review 的 runDualReview。
//   审查对象自动构建：编辑文件清单 + git diff HEAD -- <本会话编辑的代码文件>（范围对齐本会话改动，
//   不审别会话的累积改动/tmp 脚本；含已暂存，截断防 prompt 爆炸）+ 未入 diff 新文件片段（≤8 个×4000 字，
//   审查者原本看不见），降级为会话证据池（脱敏命令）。
//   闭环硬约束（W3.11）：裁决存在「必须修复项」→ 阻断交付（before 钩子，修复须有新编辑，
//   重标记即自动复审，直到裁决通过）；自动审查上限 2 轮，超限放行并回注残余项升级人工确认；
//   接受残余风险须显式 echo "review-accepted: 原因"（可审计），防死循环烧钱。
// 层 0 需求覆盖（2026-10-13 一次性完成率专项）：门禁链此前全在「清单→执行→交付→出口」
//   四段，对「需求→清单」段零校验——清单立项时漏解析一项 = 全链绿灯 + 交付缺项。
//   三补丁：①层 3 审查素材并入用户原始请求（需求真源锚点，「请求有清单无」按遗漏审）；
//   ②出口注入附用户原话摘录 + 无清单会话一次性兜底自查（no-checklist，cap 1/会话，
//   此类会话对既有门禁全盲）；③compaction-anchor 用户原话全量封顶锚定（防压缩丢中途
//   追加需求，见该插件）。extractUserAsks 为共享提取纯函数。
// ⑤⑥⑦⑧ 审计闭环（2026-09-24）：⑤ 残余必须修复项自动沉淀进项目记忆 Open Questions
//   （review_residual_<date>_<sha8> 行，与 kilo_memory_recall token 检索兼容）；
//   ⑥ 部署≠生效检测——插件代码部署更新后，运行中的旧进程仍执行内存里的旧逻辑
//   （plugin_deploy_no_hot_reload 实证），交付节点以内容指纹节流比对磁盘，发现自身
//   过期即告警升级人工（fail-open 不拦截，部署动作本身合法）；
//   ⑦ 会话内全部 fail-open/显式放行事件记 s.degradations 账本，交付节点一次性汇总回注——
//   覆盖所有静默降级分支（诊断工具异常/审查链路异常/证据降级），「查了也看不见」变可见；
//   ⑧ 二轮起审查不可解析（上游阵亡）或 runDualReview 抛错时，前轮未确认修复的
//   必须修复项不再丢失——沉淀项目记忆 + 入账本后按未审查交付。
//   以上全部零模型调用、纯本地 fs/字符串操作，不增加交付延迟（⑥ 内容比对 <1ms、节流限频）。
//
// 设计红线：
//   - fail-closed 仅两处：层 2 测试缺口门禁与层 3 审查闭环（均带显式逃生门），
//     其余检查静默降级（try-catch 全包），只警告不拦截。
//   - 状态按 sessionID 分桶：Kilo 长驻进程服务多会话/子代理，进程级单例会让
//     「跑过验证」与「todo 快照」跨会话污染判定。桶上限 64 个（2026-10-16 注释口径同步：kimi-k3 审查 catch 漂移），LRU 淘汰。
//     工具探测结果进程级共享（环境属性与会话无关）。
//   - bash 命令原文入桶前做凭证脱敏（authorization/token/key/password、URL 内嵌密码），
//     原文只用于关键词匹配，不回显。
// 2026-09-22 结果实证（P0-3）+ 审查素材缓存（P0-2）：
//   - bash 采集 exit code：证据池升级为 {cmd, exit, editV}，层 2 从「跑过验证命令」收紧为
//     「末次编辑后 exit===0 且退出形态可靠」（堵 compaction 丢失失败输出/合理化跳过/
//     跨会话盲区/撒谎四类尾巴）。退出码三段契约防御：output 显式字段 → metadata →
//     结果文本解析；全部落空 = 未知 → 降级旧口径放行（fail-open 不误杀）。遮蔽形态
//     （|| true / || echo / ; exit 0 / 无 pipefail 管道）只算「跑过」，不参与「跑赢」判定。
//   - 层 3 审查素材缓存：缓存键 = 审查器指纹（审查器版本 + 配置模型三元组，由
//     dual-review.reviewerFingerprint 提供）+ 素材编辑版本 + 代码编辑版本 + 代码素材摘要 sha1
//     （diff/文件清单/新文件内容，不含 todo/上轮清单等易变锚点），代码素材或版本/指纹
//     任一变化立即失效，绝不复用异构模型的旧裁决（2026-09-22 三模型裁决必须项）；
//     同代码版本下 todo/pending 措辞变化不重烧（F2 反重烧），代码素材变化仍必然换键。
// 一键禁用：KILO_QG_DISABLE=1（精确值 1）临时停用全部 quality-gate 钩子；宿主删除变量并重启后恢复；禁用态每进程 stderr 告警一次。

import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { singleSessionInfoOf, latestModelIdOf, normalizeModelPin, promptPinOf } from "../lib/session-model";
// runDualReview 走 hook 内动态 import——模块级爆炸半径隔离（非注册表原因：
// vE2 只迭代各插件文件自身的导出，import 链不参与注册，静态 import 不会"污染"什么）。
// 真实价值：静态 import 会把 dual-review 及其依赖链（lib/hx-client）的模块求值提前到
// quality-gate 加载期，且发生在 never-throw 工厂包装之前（import 提升，try/catch 罩不住）——
// 依赖链上任一模块级抛错都会让层1/2 宿主 quality-gate 陪葬 "failed to load plugin"，
// 三层门禁全灭。动态 import 把故障压缩到层 3 执行期：层1/2 照常强制，层3 降级报错。

// 内联 DATA_DIR（不从 hx-client 导入——避免插件模块缓存交互导致 Kilo 7.7.6 config hook 级联崩溃）
// 防御包裹：任何模块级抛错都会让 Kilo 报 "failed to load plugin" 并触发 config hook 级联崩溃
let DATA_DIR;
try {
  DATA_DIR = path.join(process.env.XDG_DATA_HOME || path.join(homedir(), ".local", "share"), "kilo");
} catch {
  // 兜底改 tmpdir（层 3 r2 必修项①）：原 "." 兜底会在 homedir() 异常时把
  // tsc-cache/memory 探测路径落进当前工作目录（= 用户项目仓库），污染工作区。
  // tmpdir() 同异常（双重病态）→ null：两个消费点（memoryRootFor/tscbuildInfoFor）
  // 各自 try 包裹，null 时自然降级（探测返回 null / tsc 走全量无缓存），不会崩
  try {
    DATA_DIR = path.join(tmpdir(), "kilo");
  } catch {
    DATA_DIR = null;
  }
}

// 单模型模式（2026-11-11 用户裁定「Single 也要走编排优化循环，只是都用选择的模型」）：
// 不再旁路 quality-gate。single 会话照常走三层门禁与出口注入；层 3 自动审查从会话消息
// 提取选定模型，经 runDualReview overrides.single_model 把正/反/裁决全席钉到该模型
//（同一模型三席，输出标注「同源复核」）。严格锁定模式（scripts/single-model.mjs enter）
// 已在配置层把所有模型路由钉死，本插件仍以会话消息读到的 pin 为准；读不到时按未审阻断。
// 选定模型不属于 openllamas 网关时无法路由：自动路径要求显式接受未审风险（不静默跳过），
// 手动 dual_review 直接拒绝，绝不混用配置里的多模型席位。
// 纯函数：归一化配置/session 的 singleModel 形态（离线回归用；运行时 pin 由 session-model 提取）。
function singleModelOf(options) {
  const raw = options?.singleModel;
  const id = typeof raw === "string" ? raw : raw?.model;
  if (typeof id !== "string") return "";
  const value = id.trim();
  if (!value) return "";
  return value.startsWith("openllamas/") ? value.slice("openllamas/".length) : value;
}

// 配置文本解析（与 lib/hx-client.ts parseJsonc 同口径）：容忍 BOM、// 与 /* */ 注释、尾逗号。
// 裸 JSON.parse 会把合法带注释/尾逗号的 kilo.jsonc 抛错跳过候选 → 读到回退配置或空 pin，
// 单模型隔离判定随之失真（2026-12-23 查漏）。
function parseCfgText(text) {
  let s = String(text ?? "").replace(/^\uFEFF+/, "");
  let noComments = "";
  let inStr = false, esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      noComments += ch;
      if (esc) { esc = false; continue; }
      if (ch === "\\") { esc = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; noComments += ch; continue; }
    if (ch === "/" && s[i + 1] === "/") {
      while (i < s.length && s[i] !== "\n" && s[i] !== "\r") i++;
      if (i < s.length) noComments += s[i];
      continue;
    }
    if (ch === "/" && s[i + 1] === "*") {
      i += 2;
      while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) i++;
      i++;
      continue;
    }
    noComments += ch;
  }
  let out = "";
  inStr = false; esc = false;
  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; continue; }
    if (ch === ",") {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j])) j++;
      if (noComments[j] === "}" || noComments[j] === "]") continue;
    }
    out += ch;
  }
  return JSON.parse(out);
}

// 配置候选与 lib/hx-client.ts 的 loadCfg 同口径：KILO_CONFIG_DIR → 默认 CLI 配置目录，
// 各试 kilo.json / kilo.jsonc；Desktop 运行态 KILO_CONFIG_DIR 指向仅含桩 .jsonc 的 runtime 目录，
// 跳过无 baseURL 的桩回退真实配置（首个可用配置为准，不继承次级的陈旧 pin）。
function strictSinglePin() {
  try {
    const defaultDir = path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "kilo");
    const primaryDir = process.env.KILO_CONFIG_DIR || defaultDir;
    const dirs = path.resolve(primaryDir) === path.resolve(defaultDir) ? [primaryDir] : [primaryDir, defaultDir];
    for (const dir of dirs) {
      for (const name of ["kilo.json", "kilo.jsonc"]) {
        let cfg;
        try {
          cfg = parseCfgText(fs.readFileSync(path.join(dir, name), "utf8"));
        } catch { continue; }
        const opts = cfg?.provider?.openllamas?.options ?? cfg?.provider?.hx?.options;
        if (typeof opts?.baseURL !== "string" || !opts.baseURL.trim()) continue;
        return singleModelOf(opts);
      }
    }
    return "";
  } catch { return ""; }
}

// ⑥ 部署≠生效检测（2026-09-24 查漏补缺）：Kilo 不热加载插件——install.ps1 下发新版后，
// 运中的旧进程仍执行旧逻辑（plugin_deploy_no_hot_reload 实证：⑤⑦ 落地当轮残余项未沉淀即此因）。
// 加载期记自身指纹（源码 sha1，经 fileURLToPath 定位——URL 对象直读在部分平台有边缘兼容问题，
// 2026-09-24 层 3 终审反向审查捕获：new URL(x, "url") 非法 base 必抛 → 指纹恒 null → 检测成死代码）；
// 交付节点按会话节流复读磁盘比对——内容指纹而非 mtime，幂等重装（内容不变）不会误报；
// 发现过期告警 stderr + 降级账本，fail-open 不拦截。指纹不可得（打包/内联场景）→ 检测静默关闭。
let selfFingerprint = null;
try {
  selfFingerprint = createHash("sha1").update(fs.readFileSync(fileURLToPath(import.meta.url), "utf8")).digest("hex");
} catch {
  selfFingerprint = null; // 读不到自身（打包/内联场景）→ 检测静默关闭
}
const STALE_DEPLOY_CHECK_INTERVAL_MS = 5 * 60_000; // 每会话至少 5min 才复检一次（节流为防极端高频 todowrite）

const TAG = "[quality-gate]";
// 一键禁用（全局工程原则「自动化必须可观测、可一键禁用」）：仅精确字符串 "1" 生效；
// 每次钩子调用动态读取 process.env，去变量无需重启进程即刻恢复。禁用态每进程 stderr
// 告警一次：静默放行必须与「门禁正常通过」可区分（防变量被环境继承后长期失效无人知晓）。
let qgDisabledWarned = false;
const qgDisabled = () => {
  if (process.env.KILO_QG_DISABLE !== "1") return false;
  if (!qgDisabledWarned) {
    qgDisabledWarned = true;
    console.warn(`${TAG} ⚠️ 已被 KILO_QG_DISABLE=1 一键禁用：本进程门禁提醒/审查/诊断不再执行（编辑版本仍轻量记账，防恢复后漏审禁用期代码改动；仅限临时排障，删除该变量并重启宿主后恢复）`);
  }
  return true;
};

// ── 进程级（环境属性，跨会话共享）────────────────────────────
let projectRoot;
try { projectRoot = process.cwd(); } catch { projectRoot = "."; }
// 进程级缓存一律按「状态名@规范化根」分桶：多项目/多窗口共享同一 Kilo 宿主进程时，
// A 项目的探测结果/单飞 Promise/增量缓存不得套用到 B 项目（否则 B 会静默复用 A 的 tsc 输出与 tsbuildinfo）。
const probeByRoot = new Map(); // stateKeyOf("probe:<tool>", root) -> boolean（缺项=未探测）
const eslintConfigCache = new Map(); // dir(canonical) -> boolean，进程级缓存
const tscInFlightByRoot = new Map(); // stateKeyOf("tsc-inflight", dir) -> Promise（并发编辑单飞，按根隔离）
const DIAG_DEBOUNCE_MS = 5_000; // 编辑后防抖：5s 无新动作才真正跑诊断（编辑路径零阻塞）
const FLUSH_BUDGET_MS = 30_000; // 交付冲刷总预算：超时带陈旧标注返回，防交付节点分钟级阻塞
const tscIncrementalOkByRoot = new Map(); // stateKeyOf("tsc-incremental", dir) -> null|true|false
const tsbuildInfoPathByRoot = new Map(); // stateKeyOf("tsbuildinfo", dir) -> string

// 进程级状态分桶键（纯函数，经 _export 暴露给离线测试）：状态名 + path.resolve 规范化根
function stateKeyOf(name, root) {
  let r = String(root ?? "");
  try { r = path.resolve(r); } catch { /* 保持原值 */ }
  return `${String(name ?? "")}@${r}`;
}

// ── 会话级状态（sessionID 分桶）──────────────────────────────
const sessions = new Map(); // sessionID -> { commands, reads, lastTodos, edited, fileChecks }
// 层 3 r4 必修②：原 20 桶 + Map 创建序驱逐（keys().next() 恒取最老「创建」的桶，
// 活跃与否无关）——Agent Manager 扇出下父会话最早创建、每轮都在用，第 21 个新会话
// 出现即被踢，层 2 门禁状态（验证账本/todo 快照）静默丢失 = 硬门禁绕过。
// 修复：touch 提升实现真 LRU + 容量 64（桶内 commands/reads/edited 已有各自上限，
// 64 桶最坏 MB 级，常驻宿主安全余量充足）。
const MAX_SESSIONS = 64;
const MAX_COMMANDS = 200;
const MAX_READS = 100;
const MAX_EDITED = 500;
// 体检 2026-10-07 次级有界化：fileChecks（mtime 键控诊断缓存）/highRisk（高风险文件
// 登记）此前是桶内唯二无上限结构，随触过的不同文件数单调增长（长会话大仓可达数千项）。
// 封顶不改变门禁语义：fileChecks 命中失效最多退化为重跑一次诊断；highRisk 只看 >0，
// 驱逐最早登记项不改变「本会话触碰过高风险文件」的事实判定。
const MAX_FILE_CHECKS = 200;
const MAX_HIGH_RISK = 100;

// setFileCheck：重复诊断 delete+set 提升（近似 LRU，防首个热文件被误驱逐）+ 超限删最早键
function setFileCheck(s, file, entry) {
  if (s.fileChecks?.has(file)) s.fileChecks.delete(file);
  s.fileChecks.set(file, entry);
  if (s.fileChecks.size > MAX_FILE_CHECKS) s.fileChecks.delete(s.fileChecks.keys().next().value);
}

function addHighRisk(s, file) {
  s.highRisk.add(file);
  if (s.highRisk.size > MAX_HIGH_RISK) s.highRisk.delete(s.highRisk.values().next().value);
}

function bucketOf(input) {
  const id = String(input?.sessionID ?? "__global__");
  let s = sessions.get(id);
  if (s) {
    // 真 LRU：任何一次访问都提升到队尾，驱逐对象恒为「最久未被使用」而非「最久未创建」
    sessions.delete(id);
    sessions.set(id, s);
    return s;
  }
  s = { commands: [], reads: [], lastTodos: [], edited: new Set(), scratchEdited: new Set(), scratchEditCount: 0, cmdCount: 0, exitUnknownCount: 0, cmdStatsFlushed: 0, exitStatsFlushed: 0, fileChecks: new Map(), highRisk: new Set(), dualReviewed: false, dualReviewedAtCodeEditV: 0, planReviewed: false, reviewPending: null, reviewRounds: 0, editVersion: 0, codeEditV: 0, reviewBudgetUntil: 0, reviewBudgetCodeEditV: 0, exitContractWarned: false, sleepWarned: false, pendingDiags: new Set(), diagTimer: null, diagBusy: false, diagNotes: new Map(), completedForDiagV: 0, sid: id, createdAt: Date.now(), reviewCache: null, reviewInFlight: null, reviewStarting: false, reviewGen: 0, reviewFailedAtCodeEditV: 0, reviewFailedAtRound: 0, reviewFailedCount: 0, reviewLastOutcome: null, driftChecked: false, highRiskDelegated: false, delegated: [], degradations: [], lastStaleCheck: 0, exitNudges: 0, exitNudgeAt: 0, exitNudgeFp: "", exitGateCapped: false, exitGateInFlight: false, noListNudged: false, lastStatus: "", exitCheckTimer: null, childUnsettled: new Map(), childReg: "", parentIDCache: undefined };
  sessions.set(id, s);
  if (sessions.size > MAX_SESSIONS) {
    // LRU 驱逐前清理挂起的定时器：否则回调会在已脱离 Map 的会话对象上空跑 tsc / 空注入门禁
    const oldestKey = sessions.keys().next().value;
    const evicted = sessions.get(oldestKey);
    if (evicted?.diagTimer) { clearTimeout(evicted.diagTimer); evicted.diagTimer = null; }
    if (evicted?.exitCheckTimer) { clearTimeout(evicted.exitCheckTimer); evicted.exitCheckTimer = null; }
    sessions.delete(oldestKey);
  }
  return s;
}

// 凭证脱敏：保留命令结构供关键词匹配，抹掉敏感值
function scrubCommand(cmd) {
  return String(cmd ?? "")
    .slice(0, 500)
    // Bearer/Basic 后随令牌（含 "Authorization: Bearer xxx" 形态的真实令牌）
    .replace(/((?:authorization\s*:?\s*)?bearer\s+)\S+/gi, "$1***")
    .replace(/((?:authorization|basic)\s*:\s+)\S+/gi, "$1***")
    // flag 空格传值形态：--password xxx / --token xxx
    .replace(/(--(?:password|passwd|token|secret|api-key)\s+)\S+/gi, "$1***")
    // key=value / key: value 形态
    .replace(/((?:authorization|bearer|token|secret|password|passwd|api[_-]?key)\s*[=:]\s*)\S+/gi, "$1***")
    // URL 内嵌凭证 user:pass@host
    .replace(/(https?:\/\/[^\s:/@]+:)[^\s@]+@/gi, "$1***@");
}

// 证据池条目统一取文本：新版为 {cmd, exit, editV}，旧版/测试夹具可能是纯字符串
function cmdText(c) {
  return typeof c === "string" ? c : String(c?.cmd ?? "");
}

// Kilo 本地 session API 可能因 DB 锁/宿主阻塞一直不 resolve。所有交付与出口路径统一限制
// 等待时间；超时竞速会清 timer，迟到的 Promise 仍由 race 挂接 rejection，避免未处理拒绝。
async function withSessionTimeout(promise, ms = 5000, label = "session") {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    // 保持 timer 存活直到 race 结算：若 Promise 无底层句柄且 timer unref，Node 会以
    // unsettled top-level await 提前退出，5s 超时反而永远等不到。
    timer = setTimeout(() => reject(new Error(`${label} timeout(${ms}ms)`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// 退出码三段契约防御：output 显式字段 → metadata → 结果文本解析。
// 文本解析只认**独占一行的退出码声明**（多行模式行首锚定）——测试日志中的
// `Expected exit code: 0` 这类描述性文本不会被误采；成功时常无此行 → undefined=未知。
// 不得 export function：Kilo vE2 加载器把模块里每个导出函数都当插件工厂用
// (ctx, options) 调一遍——本函数签名 (output) 收到 (ctx对象, undefined) 时虽不抛，
// 但返回 undefined 进钩子数组 → "plugin config hook failed"(N.config on undefined)。
// 工具函数一律模块私有，经文件末尾的 _export 命名空间对象暴露给离线测试。
function exitCodeOf(output) {
  const o = output ?? {};
  for (const k of ["exitCode", "exit", "code"]) {
    const v = o?.[k] ?? o?.metadata?.[k];
    if (typeof v === "number") return v;
  }
  const text = typeof o === "string" ? o : String(o?.output ?? o?.stdout ?? o?.stderr ?? "");
  const m = text.match(/^\s*exit(?:\s+code)?\s*[:=]\s*(\d{1,4})\s*$/im);
  return m ? Number(m[1]) : undefined;
}

// 输出失败标记（2026-12-25 查漏 B4）：退出码契约落空（如后台命令/中断形态无 exit 字段）时
// 不能仅凭「跑过」放行；命中测试框架失败摘要即判明确失败。零失败（0 failed）与普通叙述不命中。
const OUTPUT_FAILURE_RE =
  /(?:^\s*(?:not ok\s+[1-9]\d*\b|FAIL\b(?:\s|:|$)|#\s*fail\s+[1-9]\d*\s*$|ℹ\s*fail\s+[1-9]\d*\s*$))|\b[1-9]\d*\s+(?:failed|failing)\b/im;
function outputShowsFailure(text) {
  return OUTPUT_FAILURE_RE.test(String(text ?? ""));
}

// 验证/遮蔽/逃生标志判定（P0-1）：优先读 rememberCommand 在完整原文上预计算的布尔字段
// （v/m/sk/ra，防 500 字符预览截断尾部）；旧字符串夹具回退 cmdText 纯函数判定（兼容存量测试）。
function cmdIsVerify(c) {
  if (c && typeof c === "object" && typeof c.v === "boolean") return c.v;
  return isVerifyCmd(cmdText(c));
}
function cmdExitMasked(c) {
  if (c && typeof c === "object" && typeof c.m === "boolean") return c.m;
  return exitMasked(cmdText(c));
}

function rememberCommand(s, cmd, exit, editV, failedText = false) {
  const rawCmd = String(cmd ?? "");
  if (exit === undefined && !s.exitContractWarned) {
    // 防御日志（每会话一次）：钩子契约未采集到退出码，该命令走「未知 → 降级旧口径」路径
    s.exitContractWarned = true;
    console.error(`${TAG} exit code unavailable from hook contract（${failedText ? "输出命中失败标记，按失败拦截" : "层 2 降级旧口径放行"}）: ${scrubCommand(rawCmd).slice(0, 80)}`);
  }
  // 预计算只认完整未脱敏原文（脱敏仅影响入桶展示文本，不影响结构判定；原文本身不落 s.commands）。
  const sForTrust = s && typeof s === "object" ? s : undefined;
  const verifyFn = (seg) => isVerifyCmd(seg) || isTrustedScriptSegment(seg, sForTrust);
  const v = verifyFn(rawCmd);
  const m = exitMaskedWith(rawCmd, verifyFn);
  const sk = echoMarkerHit(rawCmd, VERIFY_SKIP_PAYLOAD_RE), ra = echoMarkerHit(rawCmd, REVIEW_ACCEPT_PAYLOAD_RE);
  const entry: Record<string, any> = { cmd: scrubCommand(rawCmd), exit, editV, v, m, sk, ra };
  if (s && typeof s === "object") {
    s.cmdCount = (s.cmdCount ?? 0) + 1;
    if (exit === undefined) s.exitUnknownCount = (s.exitUnknownCount ?? 0) + 1;
    // exit 缺失遥测落盘节流：每满 32 条命令增量写一次，只统计分布，不改变 exit===undefined 判定语义。
    if (s.cmdCount - (s.cmdStatsFlushed ?? 0) >= 32) flushExitTelemetry(s);
  }
  if (failedText === true) entry.failedText = true; s.commands.push(entry);
  if (s.commands.length > MAX_COMMANDS) s.commands.shift();
  // 行为纪律记账（体检 2026-10-07 闭环，纯提醒不拦截、不进任何门禁）：裸 Start-Sleep
  // 轮询是 7 天实测 700 次/288min 的最大单类墙钟浪费（kilo.db 分期实测；2026-10-06
  // GLOBAL-NOTES 教训已禁但此前无机械防线）。命令动词位锚定，echo/文本字样不误报；
  // 会话一次幂等（sleepWarned），重复出现不再刷账本。
  if (!s.sleepWarned && SLEEP_CMD_RE.test(cmd)) {
    s.sleepWarned = true;
    recordDegradation(s, "行为纪律（裸 Start-Sleep 等待）",
      `${scrubCommand(cmd).slice(0, 100)}——等后台进程用 background_process monitor，固定等待/短等用单条 bash 自带 timeout`);
  }
}

// 验证命令识别：只认命令动词位（命令开头或 ; | || && 之后），自由子串会误放行
// （`git tag v0.1-test` 这类含 test 字样的普通命令不能算已验证）。
// 口径与 INSTRUCTIONS「测试或构建」对齐：build/type-check 计入；make/dotnet/phpunit
// 与直跑 test 前缀脚本（bun test-x.mjs——本仓离线测试的既定形态）也计入。
// node/bun/deno 动词后容忍 --flag 串（2026-10-13 层0 专项顺带修复）：本仓既定跑法
// `node --experimental-strip-types scripts/test-x.mjs`（.ts 插件导入必需）此前不被识别，
// 真跑过的测试被层 2 误判「未验证」——flag 串只放宽动词位与脚本路径之间的间隙
// （含 --import=./x.mjs 类路径形 flag 与 --test 全目录跑法），仍要求路径段命中
// test 前缀脚本，无误放行面。
const VERIFY_CMD_RE =
  /(?:^|[;|]|&&|\|\||\r?\n|(?<![&<>])&(?![&>]))\s*(?:(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+(?:test|lint|check|typecheck|type-check|build|vitest|jest)\b|(?:npx|bunx)\s+(?:jest|vitest|tsc|eslint|ruff|playwright)\b|(?:[\w\/\\.-]*[\/\\])?node_modules[\/\\]\.bin[\/\\](?:jest|vitest|tsc|eslint|ruff)\b|(?:jest|vitest|mypy|pytest|eslint|ruff|tsc)(?:\s|$)|go\s+(?:test|vet)\b|cargo\s+(?:test|check|clippy)\b|python[0-9.]*\s+-m\s+(?:pytest|unittest)\b|(?:mvn|gradlew?)\b[^;&|\n]*\btest\b|make\s+(?:test|check|lint)\b|dotnet\s+test\b|deno\s+test\b|phpunit\b|(?:node|bun|deno|python[0-9.]*)\s+(?:--[\w=./-]+\s+)*(?:(?:[\w\/\\.-]*[\/\\])?(?:[\w.-]*[-_])?tests?[\w\/\\.-]*\.(?:mjs|cjs|js|ts|tsx|py)\b|--test\b))/i;
// 空跑/只列清单类标志不产生真实验证结果：exit 0 不代表测试通过（2026-12-23 查漏）。
// -DskipTests=false/0 是真实执行（仅裸/=true/=1 算空跑）；-v 仅 tsc 视为版本输出（不误杀 pytest -v）。
const VERIFY_NOOP_RE =
  /(?:^|\s)(?:--collect-only|--listTests|--list-tests|--no-run|--showConfig|--clearCache|--listFiles|--fixtures|--help|--version|-h|-co|--co|-DskipTests(?:=(?:true|1))?|-Dmaven\.test\.skip=true|-Dskip\.tests=true)(?=\s|$)|(?:^|[\s;&|(\/\\])tsc\s+(?:[^\n]*\s)?-v(?=\s|$)|(?:^|[\s;&|(\/\\])vitest\s+list(?=\s|$)/i;

// 裸 Start-Sleep 识别（行为纪律记账用，非门禁）：命令动词位锚定——行首或 ; | & 分隔符
// 之后才算命令位；`echo "Start-Sleep -Seconds 5"` 类文本字样不误报（引号非分隔符）。
const SLEEP_CMD_RE = /(?:^|[;|&]|\r?\n)\s*Start-Sleep\s+(?:[-\d])/i;

// ── 退出码遮蔽识别（P0-3 误报治理）──────────────────────────
// 这些形态下命令自身的 exit 不可信（失败会被吞成 0）：只算「跑过」，不参与「跑赢」判定。
// 注意：&& 不吞码（短路，左侧失败整体即失败）；|| false 不吞码（false 退出码为 1，
// 忠实保留前段失败）；|| exit N（N≠0）传播失败也不吞码——三者都不得标记为遮蔽。
const SUCCESS_TAIL = /^(?:true|:|exit\s+0\b|echo)\b/i; // 以成功命令开头的分号尾段
// 剥离引号字面量：引号内的 ||/|/set -o pipefail 只是文本，不是 shell 语法。
function stripShellQuotes(c) {
  // 单引号内无反斜杠转义（shell 语义：'x\' 在第二个 ' 处已闭合）——旧 `\\'` 分支
  // 会把闭合后的管道/分号吞进「引号」，导致遮蔽漏判（层 3 审查实证反例）。
  return String(c ?? "").replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, "''");
}
// Windows/PowerShell 包装形态归一（2026-12-25 查漏）：`& "C:\...\node.exe" scripts/run-all-tests.mjs`
// 与 `& "...bash.exe" -c "cd x && node scripts/test-a.mjs"` 在旧 stripShellQuotes 后只剩空引号，
// 真跑过的验证被层 2 误判「未运行」。只在引号外命令位识别调用运算符/包装 shell（commit 消息、
// echo 文本里的测试命令仍是普通文本），并把内层脚本内联后递归归一；`node 'scripts\test-x.mjs'`
// 这类引号脚本路径在剥引号前去掉引号，避免路径被清空。
const PS_EXE_VERB_RE = /^(node|bun|deno|python[0-9.]*|bash|sh|zsh|pwsh|powershell|cmd)(?:\.exe)?$/i;
const PS_CALL_OPERATOR_RE =
  /(^|[;(\r\n]|\|\||&&|\|(?!\|))\s*&\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;|&]+))(\s|$)/g;
const QUOTED_EXE_AT_CMD_RE =
  /(^|[;(\r\n]|\|\||&&|\|(?!\|))\s*(["'])([^"'\r\n]+)\2(\s|$)/g;
const SHELL_WRAPPER_RE =
  /(^|[;(\r\n]|\|\||&&|\|(?!\|))\s*(?:bash|sh|zsh|pwsh|powershell|cmd)(?:\.exe)?\s+(?:-c|-lc|-Command|\/c)\s+(?:"((?:\\.|[^"\\])*)"|'([^'\r\n]*)'|([^\r\n]+))/gi;
function quoteStateOutside(text, idx) {
  let q = "";
  for (let i = 0; i < idx; i++) {
    const ch = text[i];
    if (q === "'") {
      if (ch === "'") q = "";
    } else if (q === '"') {
      if (ch === "\\" && i + 1 < idx) i++;
      else if (ch === '"') q = "";
    } else if (ch === "'" || ch === '"') {
      q = ch;
    }
  }
  return q === "";
}
function replaceOutsideQuotes(text, re, replacer) {
  let out = "";
  let last = 0;
  let changed = false;
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (!m[0].length) { re.lastIndex++; continue; }
    if (!quoteStateOutside(text, m.index)) continue;
    const rep = replacer(m);
    if (rep == null || rep === m[0]) continue;
    out += text.slice(last, m.index) + rep;
    last = m.index + m[0].length;
    changed = true;
  }
  return changed ? out + text.slice(last) : text;
}
function normalizeShellWrappers(raw) {
  let text = String(raw ?? "");
  for (let pass = 0; pass < 4; pass++) {
    const before = text;
    text = replaceOutsideQuotes(text, PS_CALL_OPERATOR_RE, (m) => {
      const pre = m[1] ?? "";
      const exe = m[2] ?? m[3] ?? m[4] ?? "";
      const tail = m[5] ?? "";
      const base = exe.replace(/\\/g, "/").split("/").pop() ?? "";
      const vm = PS_EXE_VERB_RE.exec(base);
      return `${pre} ${vm ? vm[1] : base}${tail}`;
    });
    text = replaceOutsideQuotes(text, QUOTED_EXE_AT_CMD_RE, (m) => {
      const pre = m[1] ?? "";
      const exe = m[3] ?? "";
      const tail = m[4] ?? "";
      const base = exe.replace(/\\/g, "/").split("/").pop() ?? "";
      const vm = PS_EXE_VERB_RE.exec(base);
      return vm ? `${pre} ${vm[1]}${tail}` : m[0];
    });
    text = replaceOutsideQuotes(text, SHELL_WRAPPER_RE, (m) => {
      const pre = m[1] ?? "";
      const dq = m[2];
      const sq = m[3];
      const bare = m[4];
      const payload = (dq !== undefined ? dq.replace(/\\(["\\])/g, "$1") : sq !== undefined ? sq : bare ?? "").trim();
      return payload ? `${pre} ${payload}` : null;
    });
    if (text === before) break;
  }
  return text.replace(
    /((?:node|bun|deno|python[0-9.]*)(?:\.exe)?\s+(?:--[\w=./-]+\s+)*|(?:pwsh|powershell)(?:\.exe)?\s+(?:-NoProfile\s+|-NonInteractive\s+|-ExecutionPolicy\s+\w+\s+)*-File\s+)(["'])([^"'\s]+\.(?:mjs|cjs|js|ts|tsx|py|ps1))\2/gi,
    "$1$3",
  );
}
// 逻辑命令段：; 与换行（含 CR/CRLF）都是命令分隔符（`npm test\necho ok` 尾段是 echo）；
// 反斜杠续行归一成空格；悬挂在 &&/||/| 尾部的续段属于同一逻辑命令，须拼回再判。
function commandSegments(c) {
  const joined = String(c ?? "").replace(/\\\r?\n/g, " ");
  const segs = joined.split(/;|\r\n|\r|\n/).map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const seg of segs) {
    if (out.length && /(?:&&|\|\||\|)\s*$/.test(out[out.length - 1])) out[out.length - 1] += ` ${seg}`;
    else out.push(seg);
  }
  return out;
}
function lastCommandSegment(c) {
  const segs = commandSegments(c);
  return segs.length ? segs[segs.length - 1] : "";
}
// 显式 pipefail 启用判定：只认命令位 `set` 的 -o pipefail（含 `set -euo pipefail`
// 合并旗标形态）与 `-o pipefail` 链式写法；`set +o pipefail`（关闭）与引号内文本不算，
// 多个 set 按出现顺序求最终状态。
function pipefailFoldArgs(args, enabled) {
  let lastOpt = "";
  for (const w of args.trim().split(/\s+/).filter(Boolean)) {
    if (w === "-o" || w === "+o") { lastOpt = w; continue; }
    const dm = /^([+-])([A-Za-z]+)$/.exec(w);
    if (dm) { if (dm[2].includes("o")) lastOpt = `${dm[1]}o`; continue; }
    if (w === "pipefail" && (lastOpt === "-o" || lastOpt === "+o")) enabled = lastOpt === "-o";
    lastOpt = "";
  }
  return enabled;
}
function pipefailEnabled(prefix) {
  let enabled = false;
  const cmdRe = /(?:^|[;|&()\r\n])\s*set(?![\w-])\s+([^;|&\r\n]*)/gi;
  for (let m; (m = cmdRe.exec(String(prefix ?? ""))) !== null;) enabled = pipefailFoldArgs(m[1], enabled);
  return enabled;
}
function exitMasked(cmd) {
  return exitMaskedWith(cmd, isVerifyCmd);
}
// 与 exitMasked 同一状态机，允许注入 verifyFn（rememberCommand 预计算时把白名单脚本一并
// 视为验证命令，避免 `node scripts/verify-x.mjs; git status` 因后段非 verify 而漏判串联遮蔽）。
function exitMaskedWith(cmd, verifyFn) {
  let c = stripShellQuotes(normalizeShellWrappers(cmd));
  // 尾随 `exit $?`（分号/换行分隔）忠实保留紧邻前句退出码：等价于分析前句本身。
  const qTail = /(?:;|\r\n|\r|\n)\s*exit\s+\$\?\s*$/i.exec(c);
  if (qTail) c = c.slice(0, qTail.index);
  // 独立后台 &（排除 &&、>&、<&、&>、2>&1 等重定向）会把验证命令放后台，
  // 进程整体退出码不反映验证结果，存在验证命令时一律判遮蔽。
  if (/(?<![&<>])&(?![&>])/.test(c) && verifyFn(c)) return true;
  // || 失败侧续接：仅 false / exit $? / exit N（N≠0）忠实传播失败；
  // 其余形态（|| true / || : / || echo / || exit 0 / Write-Host / 代码块 / 行尾悬挂 ||）
  // 都可能把失败吞成 0，默认判遮蔽（不再只认白名单尾段）。
  const orCount = (c.match(/\|\|/g) || []).length;
  const orSafe = (c.match(/\|\|\s*(?:false(?=$|[\s;&|])|exit\s+\$\?(?=$|[\s;&|])|exit\s+[1-9]\d*(?=$|[\s;&|]))/gi) || []).length;
  if (orCount > 0 && orSafe < orCount) return true;
  // PowerShell try/catch 吞掉失败：复杂控制流不按可信退出码计
  if (/\btry\s*\{[\s\S]*?\}\s*catch\b/i.test(c)) return true;
  // 分号/换行链最终退出码由最后一个逻辑命令决定：该段以成功命令开头，且所有 && 接续段
  // 都是成功命令（true && echo ok 整链退出码 0 吞掉前段失败）——遮蔽。
  const allSegs = commandSegments(c);
  const tail = allSegs.length ? allSegs[allSegs.length - 1] : "";
  const segs = tail.split(/&&/i);
  if (SUCCESS_TAIL.test(tail) && segs.every((seg) => SUCCESS_TAIL.test(seg.trim()))) return true;
  // 显式保码尾段：exit $LASTEXITCODE / PowerShell `if ($LASTEXITCODE -ne 0) { exit N }`。
  // $LASTEXITCODE 保留紧邻前句原生命令退出码，但管道尾段必须全是透传/展示 cmdlet 白名单；
  // 且该前句必须是验证命令、更早的分号/换行段里不得再有验证命令（否则前一条失败已被吞掉）。
  const tailExit = /(?:^|[;\r\n])\s*(?:exit\s+\$LASTEXITCODE|if\s*\(\s*\$LASTEXITCODE\s*-(?:ne|gt)\s*0\s*\)\s*\{\s*exit\s+[1-9]\d*\s*\})\s*$/i.exec(c);
  if (tailExit) {
    const beforeExit = c.slice(0, tailExit.index);
    const beforeSegs = commandSegments(beforeExit);
    const source = beforeSegs[beforeSegs.length - 1] ?? "";
    const earlierVerify = beforeSegs.slice(0, -1).some((seg) => verifyFn(seg));
    const pipeParts = source.split(/(?<!\|)\|(?!\|)/);
    // 注意：Select-Object 仅在 -Last 形态豁免——实测 -Last 读取完整管道并保留原生命令
    // $LASTEXITCODE；-First/-TotalCount 会提前截断管道导致子进程 exit 3 被吞成空/0。
    const psTailRe = /^(?:out-host|tee-object|out-string|format-table|format-list)\b/i;
    const psSelectLastRe = /^select-object\b(?![^|]*-first\b)(?=[^|]*-last\b)[^|]*$/i;
    const tailAllPs = pipeParts.length > 1
      ? pipeParts.slice(1).every((p) => {
        const x = p.trim();
        return psTailRe.test(x) || psSelectLastRe.test(x);
      })
      : true;
    if (verifyFn(source)) {
      if (earlierVerify) return true;
      if (tailAllPs) return false;
      // 尾段含原生命令/非白名单但 pipefail 已启用：管道失败仍由 exit $LASTEXITCODE 传播。
      if (pipeParts.length > 1 && pipefailEnabled(beforeExit)) return false;
      // 其余情况继续走下方串联/管道检查判遮蔽。
    } else if (verifyFn(beforeExit)) {
      // $LASTEXITCODE 来自非验证尾段：前面即使跑过验证，失败也会被尾段退出码吞掉
      // （如 `npm test; git status; exit $LASTEXITCODE`）。
      return true;
    }
  }
  // 多条逻辑命令（; 或换行）串联：前一条验证失败会被后一条的退出码覆盖。
  // 仅当尾段本身是验证命令且之前没有验证命令（如 `cd pkg; npm test`）时不遮蔽；
  // 其他任何尾段（git status / npm run lint / cd .. / Write-Host / 变量语句…）默认遮蔽。
  if (allSegs.length > 1) {
    const verifyFlags = allSegs.map((seg) => verifyFn(seg));
    if (verifyFlags.some(Boolean)) {
      const lastVerify = verifyFlags[verifyFlags.length - 1];
      const earlierVerify = verifyFlags.slice(0, -1).some(Boolean);
      if (!lastVerify || earlierVerify) return true;
    }
  }
  // 无 pipefail 的管道：前段失败被后段吞掉；tee/head/cat 等透传后段的退出码同样不代表
  // 前段成功，不再按意图豁免。逐条单 | 分别求该管道建立时刻的 pipefail 状态——
  // 只看首个管道会漏判 `set -o pipefail; ...; set +o pipefail; cmd | tee` 的后续管道。
  const pipeRe = /(?<!\|)\|(?!\|)/g;
  // 单遍游标维护各管道建立时刻的 pipefail 状态，替代逐管道 slice(0, pm.index) 全前缀重扫（O(P·n)）。
  // 等价依据：m[1] 不含 |，起点 < pm.index 的 set 匹配必完整结束于 <= pm.index，且在 [0, pm.index) 内左起匹配一致；
  // 以当前 | 为前导分隔符的后续 set（m.index === pm.index）不在 slice(0, pm.index) 内，不提前生效。
  const setRe = /(?:^|[;|&()\r\n])\s*set(?![\w-])\s+([^;|&\r\n]*)/gi;
  let setM = setRe.exec(c), pipefailOn = false;
  for (let pm; (pm = pipeRe.exec(c)) !== null;) {
    while (setM !== null && setM.index + setM[0].length <= pm.index) { pipefailOn = pipefailFoldArgs(setM[1], pipefailOn); setM = setRe.exec(c); }
    if (!pipefailOn) return true;
  }
  return false;
}

// 验证命令文本归一：先剥 heredoc 再剥引号——commit 消息/多行字符串里的 `npm test` 字样不算已验证（2026-12-23 查漏假绿）。
function stripHeredocs(raw) {
  // 剥 PS 块注释 <#...#>/here-string 与 bash heredoc（<<- 容前导制表符；定界符可含连字符/点号）；第5轮：
  // 起始行不吃同行后续 <<（多 heredoc 逐个消解）；未闭合/缩进错位终止的 heredoc 其后全剥（body 不可执行，fail-closed）。
  const t = String(raw ?? "").replace(/<#[\s\S]*?#>/g, "\n").replace(/@(['"])[^\n]*\n[\s\S]*?\n\1@(?=\s*(?:\r?\n|$))/g, "\n")
    .replace(/<<-\s*(['"]?)([A-Za-z_][\w.-]*)\1(?:(?!<<)[^\n])*\n[\s\S]*?\n\t*\2(?=\s*(?:\n|$))/g, "\n").replace(/<<\s*(['"]?)([A-Za-z_][\w.-]*)\1(?:(?!<<)[^\n])*\n[\s\S]*?\n\2(?=\s*(?:\n|$))/g, "\n");
  const i = maskShellText(t).search(/(?<!<)<<(?!<)/); return i < 0 ? t : t.slice(0, i) + "\n";
}
function verifyCommandText(c) {
  return stripShellQuotes(normalizeShellWrappers(stripHeredocs(c)));
}
function isVerifyCmd(c) {
  const s = verifyCommandText(c);
  // 分段逐段判定：前段空跑（--collect-only 等）不得污染后段真实验证；分隔符与 VERIFY_CMD_RE 动词位口径一致。
  return s.split(/\r?\n|\r|&&|\|\||;|(?<![&<>])&(?![&>])/).some((seg) => {
    const x = seg.trim();
    return !!x && VERIFY_CMD_RE.test(x) && !VERIFY_NOOP_RE.test(x);
  });
}

// 层 2 判定（结果实证版）：
//   hasRanVerify —— 旧口径「跑过」：当前代码版本存在未遮蔽验证命令；真实 exit 未知时降级兜底用
//   hasVerified  —— 新口径「跑赢」：存在任一验证命令满足 exit===0、无遮蔽形态、发生在
//                   末次代码编辑之后（editV 为命令执行时的代码编辑计数）。exit 未知
//                   （钩子契约落空）不算跑赢，由 hasRanVerify 降级放行（fail-open 不误杀）
//   verifyFailureOf —— 最近一次验证「明确失败」（exit 非 0）：交付节点回注 + 层 2 拦截
function verifyScan(s) {
  const cmds = s.commands ?? [];
  for (let i = cmds.length - 1; i >= 0; i--) {
    const c = cmds[i];
    if (!cmdIsVerify(c)) continue;
    return { idx: i, entry: c };
  }
  return null;
}

// 旧口径「跑过」的降级兜底判定。2026-10-16 收紧：遮蔽形态（|| true / ; echo 等）的验证
// 命令 exit 恒为 0 但不可信，不得作为降级放行依据——否则 `npm test || true` 这类失败套件
// 会沿 fail-open 分支直接交付。只有 exit 未知（钩子契约落空）且未遮蔽的验证才算降级可放行。
function hasRanVerify(s) {
  const cmds = s.commands ?? [];
  const curV = s.codeEditV ?? 0;
  for (let i = cmds.length - 1; i >= 0; i--) {
    const c = cmds[i];
    if (!cmdIsVerify(c)) continue;
    // 降级放行同样必须绑定当前代码版本：旧测试/旧失败不能给后续编辑背书。
    // 生产记录均由 rememberCommand 写入数值 editV；旧字符串/缺版本只作历史证据，不作豁免。
    if (typeof c !== "object" || c.editV !== curV) continue;
    // 查漏补缺二轮（2026-10-16）：遮蔽判定不问记录形态/exit——`npm test || true` 的
    // 遮蔽文本本身就意味着 exit 恒 0 不可信；exit 未知（契约落空）或旧字符串形态
    // 不能让遮蔽借「未知」通道重新变成降级放行依据（原实现只挡「对象+exit 已知+遮蔽」）
    if (cmdExitMasked(c)) continue;
    if (c.failedText === true) continue; // 输出失败标记（exit 未知）不得走降级放行
    return true;
  }
  return false;
}

function hasVerified(s) {
  const curV = s.codeEditV ?? 0;
  if (curV <= 0) return false;
  // 新鲜可信通过：exit 0 + 无遮蔽 + 末次代码编辑之后（只看最近一条会漏掉
  // 「成功验证在前、遮蔽命令在后」的合法情形——遮蔽命令不构成可信负证据）
  let lastFreshPassIdx = -1;
  (s.commands ?? []).forEach((c, i) => {
    if (typeof c !== "object" || !cmdIsVerify(c)) return;
    if (c.exit !== 0 || c.failedText === true || cmdExitMasked(c)) return;
    if (c.editV !== undefined && c.editV >= curV) lastFreshPassIdx = i;
  });
  if (lastFreshPassIdx < 0) return false;
  // 但新鲜通过之后不得再出现明确失败（exit 非 0 或 exit 未知命中失败标记，且无遮蔽）
  return !(s.commands ?? []).slice(lastFreshPassIdx + 1).some((c) => {
    if (typeof c !== "object" || !cmdIsVerify(c)) return false;
    if (cmdExitMasked(c)) return false;
    return (typeof c.exit === "number" && c.exit !== 0) || (c.exit === undefined && c.failedText === true);
  });
}

function verifyFailureOf(s) {
  // 当前代码版本内的最近一次「明确失败」：editV 低于 codeEditV 的失败属于旧版本，
  // 回注会误导（代码已改、失败已不存在）。新鲜 exit 0 存在时 hasVerified 已先行放行。
  const curV = s.codeEditV ?? 0;
  let last = null;
  for (const c of s.commands ?? []) {
    if (typeof c !== "object" || !cmdIsVerify(c)) continue;
    if (c.editV === undefined || c.editV < curV) continue;
    const exitFail = typeof c.exit === "number" && c.exit !== 0;
    const textFail = c.exit === undefined && c.failedText === true;
    if (exitFail || textFail) last = { cmd: cmdText(c), exit: exitFail ? c.exit : "unknown" };
  }
  return last;
}

// background_process 验证记账（2026-12-25 查漏 A1）：该工具结果不含 exit 字段，
// 旧实现只登记 bash/shell，后台跑完 28 个测试仍被判「未验证」。start/status 只登记
// 进程 id→命令+启动时 editV（运行中/日志查询不冒充跑赢）；logs/monitor 见 exited 才按
// exit 未知降级口径记账，输出命中失败标记则判失败（B4）。用启动时 editV 防旧进程给新改动背书。
function backgroundVerifyUpdate(s, args, output) {
  const action = String(args?.action ?? "").trim().toLowerCase();
  if (!action) return;
  const meta = output?.metadata && typeof output.metadata === "object" ? output.metadata : {};
  const text = toolOutputText(output);
  const id = String(meta.processID ?? args?.id ?? /^\s*id:\s*(\S+)/m.exec(text)?.[1] ?? "").trim();
  const cmdArg = String(args?.command ?? "").trim();
  const map = s.bgProcesses instanceof Map ? s.bgProcesses : (s.bgProcesses = new Map());
  const track = (pid, command, editV) => {
    if (!pid || !command) return;
    map.set(pid, { command, editV });
    if (map.size > 20) map.delete(map.keys().next().value);
  };
  if (action === "start" || action === "monitor") {
    if (id && cmdArg) track(id, cmdArg, s.codeEditV ?? 0);
    if (action === "start") return;
  }
  if (action === "status") {
    const statusCmd = /^\s*command:\s*(.+?)\s*$/m.exec(text)?.[1] ?? "";
    if (id && statusCmd && !map.has(id)) track(id, statusCmd, s.codeEditV ?? 0);
    return;
  }
  if (action !== "logs" && action !== "monitor") return;
  const status = String(meta.status ?? /^\s*status:\s*(\w+)/m.exec(text)?.[1] ?? "").toLowerCase();
  if (status !== "exited") return;
  const statusCmd = /^\s*command:\s*(.+?)\s*$/m.exec(text)?.[1] ?? "";
  const tracked = id ? map.get(id) : null;
  const command = action === "monitor" ? (cmdArg || statusCmd) : (tracked?.command || cmdArg || statusCmd);
  if (!command || (!isVerifyCmd(command) && !isTrustedScriptVerifyCmd(command, s))) return;
  const exit = exitCodeOf(output);
  const failMark = exit === undefined && outputShowsFailure(text);
  const editV = action === "monitor" ? (s.codeEditV ?? 0) : (tracked?.editV ?? (s.codeEditV ?? 0));
  const key = `${id}|${editV}|${exit ?? "unknown"}|${failMark ? 1 : 0}`;
  const seen = s.bgRecorded instanceof Set ? s.bgRecorded : (s.bgRecorded = new Set());
  if (id && seen.has(key)) return;
  if (id) {
    seen.add(key);
    if (seen.size > 40) seen.delete(seen.values().next().value);
  }
  rememberCommand(s, command, exit, editV, failMark);
}

function rememberEdit(s, p) {
  if (typeof p !== "string" || !p) return;
  s.edited.add(p);
  s.editVersion = (s.editVersion ?? 0) + 1; // 层 3 闭环：编辑计数（所有文件），审查后有无修复靠它判定
  if (isVerifyTrackedFile(p)) {
    s.codeEditV = (s.codeEditV ?? 0) + 1; // 层 2 验证新鲜度：只数代码文件（系统临时目录探针除外），验证后改文档不作废
  } else if (isCodeFile(p)) {
    // Temp-only 独立跟踪（2026-12-29 P0-1）：临时探针不进 codeEditV，也不混同普通文档编辑——
    // 单独累计 scratchEdited/scratchEditCount 供审计观测「本会话只写了临时探针」。
    if (!s.scratchEdited) s.scratchEdited = new Set();
    s.scratchEdited.add(p);
    if (s.scratchEdited.size > MAX_EDITED) s.scratchEdited.delete(s.scratchEdited.values().next().value);
    s.scratchEditCount = (s.scratchEditCount ?? 0) + 1;
  }
  if (s.edited.size > MAX_EDITED) s.edited.delete(s.edited.values().next().value);
}

// 检索工具痕迹入池（层 1 证据）：纯调研任务的 read/grep/glob 若不入池，
// 「已完成调研 X」必然因无痕迹被误报——检索本身就是执行痕迹。
function rememberRead(s, tool, args) {
  const parts = [];
  const push = (v) => {
    if (typeof v === "string" && v) parts.push(v);
    else if (Array.isArray(v)) v.forEach(push);
  };
  push(args?.filePath);
  push(args?.path);
  push(args?.paths);
  push(args?.pattern);
  if (parts.length === 0) return;
  s.reads.push(`${tool}: ${parts.join(" ")}`.slice(0, 200));
  if (s.reads.length > MAX_READS) s.reads.shift();
}

// ── 层 2 硬门禁判定素材 ─────────────────────────────────────
// 只对代码后缀生效：文档/配置/样式编辑没有「跑测试」的自然义务，硬拦即误报。
// 脚本后缀（ps1/psm1/sh/bash/zsh/bat/cmd）是可执行代码（改错可致部署/构建失败），同样纳入层 2 新鲜度
// 与层 0 代码编辑口径（修复 2026-12-27 复核缺口：原层 0 已收窄为「仅代码编辑触发」，而 CODE_EXT 漏脚本后缀，
// 导致只改 install.ps1/deploy.sh 的会话既不触发层 0 验收清单提醒也不触发层 2 验证提醒）。
const CODE_EXT = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "cts", "mts", "py", "java", "kt", "kts",
  "go", "rs", "cs", "cpp", "cc", "c", "h", "hpp", "vue", "svelte", "rb", "php", "swift", "scala", "sql",
  "ps1", "psm1", "sh", "bash", "zsh", "bat", "cmd",
]);

// 系统临时目录（os.tmpdir()/TEMP/TMP/TMPDIR）下的临时探针不是仓库代码：计入 codeEditV 会作废
// 刚跑过的验证并触发层 2/出口门禁催办（2026-12-29 实证：写 Temp 探针即 codeEditV=1、hasVerified=false）。
// 永不豁免：仓库根（projectRoot）与部署配置目录（KILO_CONFIG_DIR / XDG_CONFIG_HOME/kilo / ~/.config/kilo）
// ——部署目录位于临时目录内时也照计（层 3 必修项 2026-12-29）；projectRoot 不可得时一律不豁免（fail-closed）。
const TMP_ROOTS = (() => {
  const roots = [];
  try { roots.push(tmpdir()); } catch { /* 取不到系统临时目录 → 仅用环境变量兜底 */ }
  for (const v of [process.env.TEMP, process.env.TMP, process.env.TMPDIR]) if (v) roots.push(v);
  // 过滤空串与盘符/文件系统根：TEMP=C: 这类值会让整盘被判为临时目录 → 层 2 记账被整体绕过（层 3 边界项）
  return roots.map((r) => String(r ?? "").trim().replace(/[\\/]+$/, "")).filter((r) => r.length > 1 && !/^[A-Za-z]:$/.test(r));
})();
// 部署目录惰性求值（env 可在运行期变化；离线回归需临时改 KILO_CONFIG_DIR 做「部署目录在临时目录内」负测）
function deployRoots() {
  const dirs = [];
  if (process.env.KILO_CONFIG_DIR) dirs.push(process.env.KILO_CONFIG_DIR);
  if (process.env.XDG_CONFIG_HOME) dirs.push(path.join(process.env.XDG_CONFIG_HOME, "kilo"));
  try { dirs.push(path.join(homedir(), ".config", "kilo")); } catch { /* 拿不到家目录 → 仅用环境变量 */ }
  return dirs.map((d) => String(d ?? "").trim()).filter(Boolean);
}
function underDir(file, dir) {
  // 大小写归一只在 Windows 生效：Linux/macOS 大小写敏感，统一小写会把仅大小写不同的目录判成同一目录（层 3 红队项）
  const norm = (p) => {
    const s = String(p ?? "").replace(/[\\/]+/g, "/").replace(/\/+$/, "");
    return process.platform === "win32" ? s.toLowerCase() : s;
  };
  const f = norm(file);
  const d = norm(dir);
  return !!f && !!d && (f === d || f.startsWith(`${d}/`));
}
function isScratchFile(f) {
  if (!projectRoot) return false; // 仓库根不可得 → 一律不豁免（fail-closed：宁可多催办，不可漏记账）
  let rf = String(f ?? ""); try { rf = fs.realpathSync.native(rf); } catch { try { rf = path.join(fs.realpathSync.native(path.dirname(rf)), path.basename(rf)); } catch { } }
  if ([projectRoot, ...deployRoots()].some((r) => underDir(f, r) || underDir(rf, r))) return false; // 仓库/部署目录永不豁免（含经 Temp junction/symlink 别名访问）
  return TMP_ROOTS.some((r) => underDir(f, r) || underDir(rf, r));
}

function isCodeFile(f) {
  const m = String(f ?? "").match(/\.(\w+)$/);
  return !!m && CODE_EXT.has(m[1].toLowerCase());
}

// 层 2 验证新鲜度专用：代码文件且不在系统临时目录（临时探针不该作废刚跑过的验证）。
// 同样用于层 2 交付门禁的 codeEditsOf（Temp-only 探针不应触发层 2 催办，2026-12-29 P0-1）；
// **不改 isCodeFile 本身**——reviewSubject/审查素材仍走纯后缀 isCodeFile + inRepo 过滤，
// 既有审查素材口径不变（2026-12-29 回归实证：改 isCodeFile 会打红审查素材用例）。
function isVerifyTrackedFile(f) {
  return isCodeFile(f) && !isScratchFile(f);
}

// ── 白名单验证脚本（2026-12-29 P0-1）────────────────────────────
// 补齐真实验证入口（仓库内 verify-*.mjs / audit-*.mjs / pwsh -File verify-*.ps1|audit-*.ps1），严格 fail-closed：
// 单段 node|pwsh 动词位（node flag 仅安全白名单，禁 -e/-c/--import/--require/--loader/管道/重定向/命令替换）；
// 脚本名 verify*/audit-*、realpath 在仓库根内、git 索引标志普通 H 且工作区/暂存区无脏改、内容 sha1 缓存且不在本会话 s.edited。
const TRUSTED_GIT_CACHE = new Map(); // key -> { ok, exp }（按内容 sha1 失效，上限 256 条）
function normPathKey(p) {
  const s = String(p ?? "").replace(/[\\/]+/g, "/");
  return process.platform === "win32" ? s.toLowerCase() : s;
}
function resolveScriptPath(rawPath, root) {
  let p = String(rawPath ?? "").trim();
  if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) p = p.slice(1, -1);
  if (!p) return null;
  if (process.platform === "win32" && /^\/[a-zA-Z]\//.test(p)) p = `${p[1]}:${p.slice(2)}`;
  return path.resolve(root, p);
}
function isGitTrackedFile(realRoot, absPath) {
  let hash = ""; try { hash = createHash("sha1").update(fs.readFileSync(absPath)).digest("hex"); } catch { return false; }
  const ck = `${realRoot}\0${absPath}\0${hash}`, hit = TRUSTED_GIT_CACHE.get(ck);
  if (hit && hit.exp > Date.now()) return hit.ok;
  let ok = false; // 第5轮：GIT_LITERAL_PATHSPECS + 输出精确等值——父目录含 [?* 等 glob 元字符时不得借同名跟踪文件蒙混
  try {
    const rel = path.relative(realRoot, absPath).split(path.sep).join("/"), opts: any = { cwd: realRoot, stdio: ["ignore", "pipe", "ignore"], timeout: 2000, windowsHide: true, encoding: "utf8", env: { ...process.env, GIT_LITERAL_PATHSPECS: "1" } };
    const lv = String(execFileSync("git", ["ls-files", "-v", "-z", "--", rel], opts) ?? "");
    ok = lv === `H ${rel}\0` && String(execFileSync("git", ["status", "--porcelain", "--untracked-files=no", "--", rel], opts) ?? "").trim() === "";
  } catch { ok = false; }
  if (TRUSTED_GIT_CACHE.size >= 256) TRUSTED_GIT_CACHE.delete(TRUSTED_GIT_CACHE.keys().next().value);
  TRUSTED_GIT_CACHE.set(ck, { ok, exp: Date.now() + 30_000 });
  return ok;
}
const SAFE_NODE_FLAG_RE = /^--(?:experimental-strip-types|no-warnings|enable-source-maps|test|max-old-space-size=\d+)$/i;
function extractWhitelistedScriptPath(seg) {
  const x = String(seg ?? "").trim();
  if (!x || x.includes("|") || /\$\(|`/.test(x)) return null;
  if (/[<>()]/.test(maskShellText(stripHeredocs(x)))) return null; // 引号外重定向/进程替换/子壳
  // node 脚本：flag 仅安全白名单；脚本后允许普通参数（禁 shell 控制符/重定向/命令替换）。
  const mNode = /^(?:node|bun)(?:\.exe)?\s+((?:--[\w=./-]+\s+)*)("[^"]+\.(?:mjs|cjs|js)"|'[^']+\.(?:mjs|cjs|js)'|[^\s;&|]+\.(?:mjs|cjs|js))(?:\s+[^;&|]*)?$/i.exec(x);
  if (mNode) {
    const flags = mNode[1].trim();
    if (flags && !flags.split(/\s+/).every((f) => SAFE_NODE_FLAG_RE.test(f))) return null;
    const base = path.basename(mNode[2].replace(/^["']|["']$/g, ""));
    return /^(?:verify(?:[-_][\w.-]+)?|audit[-_][\w.-]+)\.(?:mjs|cjs|js)$/i.test(base) ? mNode[2] : null;
  }
  const mPs = /^(?:pwsh|powershell)(?:\.exe)?\s+(?:-NoProfile\s+|-NonInteractive\s+|-ExecutionPolicy\s+(?:Bypass|Restricted|AllSigned|RemoteSigned|Undefined|Default)\s+)*-File\s+("[^"]+\.ps1"|'[^']+\.ps1'|[^\s;&|]+\.ps1)(?:\s+[^;&|]*)?$/i.exec(x);
  if (!mPs) return null;
  const psBase = path.basename(mPs[1].replace(/^["']|["']$/g, ""));
  return /^(?:verify(?:[-_][\w.-]+)?|audit[-_][\w.-]+)\.ps1$/i.test(psBase) ? mPs[1] : null;
}
// s 可传会话桶（读 s.rootDir/s.edited）或直接 { root, edited }（测试/无会话纯判定）；校验失败一律 null。
function trustedScriptPath(seg, s) {
  try {
    const root = String(s?.rootDir || s?.root || projectRoot || "").trim();
    if (!root) return null;
    const noHeredoc = normalizeShellWrappers(stripHeredocs(String(seg ?? ""))).trim();
    // 单段白名单动词：extractWhitelistedScriptPath 已拒引号外控制符与参数内 ;&|，保留引号内路径不被 stripShellQuotes 置空
    if (commandSegments(noHeredoc).length !== 1 || VERIFY_NOOP_RE.test(noHeredoc)) return null;
    const scriptArg = extractWhitelistedScriptPath(noHeredoc);
    if (!scriptArg) return null;
    const resolved = resolveScriptPath(scriptArg, root);
    if (!resolved) return null;
    const realRoot = fs.realpathSync(root), realScript = fs.realpathSync(resolved);
    if (!underDir(realScript, realRoot)) return null;
    const st = fs.statSync(realScript);
    if (!st.isFile() || (Number.isFinite(s?.createdAt) && st.mtimeMs > s.createdAt)) return null; // 会话期经 shell 改写/自恢复的脚本（mtime 晚于会话起始）不作可信
    const editedSet = s?.edited instanceof Set ? s.edited : (s?.editedSet instanceof Set ? s.editedSet : null);
    if (editedSet?.size > 0) {
      const k1 = normPathKey(realScript), k2 = normPathKey(resolved);
      for (const e of editedSet) {
        const ep = String(e ?? "");
        if (normPathKey(ep) === k1 || normPathKey(path.resolve(root, ep)) === k2 || normPathKey(ep) === k2) return null;
        try { if (normPathKey(fs.realpathSync(ep)) === k1) return null; } catch { }
      }
    }
    return isGitTrackedFile(realRoot, realScript) ? realScript : null;
  } catch { return null; }
}
const isTrustedScriptSegment = (seg, s) => !!trustedScriptPath(seg, s), isTrustedScriptVerifyCmd = (cmd, s) => isTrustedScriptSegment(cmd, s);

// 显式跳过登记：`echo "verify-skipped: 原因"`（逃生门——跳过必须显式且可审计，不许静默）。
// 只认动词位 echo 参数段 payload：注释/引号/heredoc 内文本与 &&/||/then 等条件链式均不算（防未执行分支伪造）。
const VERIFY_SKIP_PAYLOAD_RE = /verify-skipped\s*:/i;
const ECHO_CMD_AT_RE = /(?:^|[;(\r\n]|(?<!\|)\|(?!\|)|(?<![&<>])&(?![&>]))\s*echo\b/gi;
function maskShellText(raw, keepQuotes) { // 长度保持掩码：注释词首扩展至 shell 元字符（# 换 ";" 作段边界）；keepQuotes 保留引号内容仅掩注释
  return String(raw ?? "").replace(/"(?:\\.|`.|[^"\\])*"|'(?:''|[^'])*'|(^|[\s;|&()<>])(#[^\r\n]*)/g, (m, pre) => pre !== undefined ? pre + (keepQuotes ? " " : ";") + " ".repeat(m.length - pre.length - 1) : (keepQuotes ? m : " ".repeat(m.length)));
}
const BRACE_OPEN_PREV_RE = /[\s;|&(\r\n]/;
// rememberCommand 用两个 payloadRe 连调 echoMarkerHit，单条缓存复用掩码与括号状态表（<=256KB 防驻留巨串）。
// stateAt[k]=(depth<<1)|bt：原 stk.pop 空栈不动 ⟺ depth>0 才减；stateAt[m.index]===0 ⟺ 原 bt===false && stk.length===0。
const ECHO_PREP_CACHE_MAX = 262144;
let echoPrepKey = "", echoPrepVal = null;
function echoPrepOf(rawKey) {
  if (echoPrepVal !== null && rawKey.length <= ECHO_PREP_CACHE_MAX && rawKey === echoPrepKey) return echoPrepVal;
  const rawSrc = stripHeredocs(rawKey).replace(/\\[ \t]*(?:\r?\n)+[ \t]*/g, " ").replace(/(\|\||&&|\|)[ \t]*(?:\r?\n)+[ \t]*/g, "$1 ");
  if (/\\'/.test(rawSrc)) return null; // 与 HEAD 同对象同顺序：剥离 heredoc+折叠续行后的 rawSrc（体内 \' 不误拒）
  const src = maskShellText(rawSrc, true), masked = maskShellText(rawSrc), n = masked.length;
  const stateAt = new Int32Array(n + 1), nextDelim = new Int32Array(n + 1).fill(n);
  let depth = 0, bt = 0;
  for (let k = 0; k < n; k++) {
    stateAt[k] = (depth << 1) | bt;
    const ch = masked[k], prev = masked[k - 1];
    if (ch === "`") bt ^= 1; else if (ch === "(" && prev !== "\\") depth += 1; else if (ch === "{" && (k === 0 || BRACE_OPEN_PREV_RE.test(prev))) depth += 1;
    else if ((ch === ")" || ch === "}") && prev !== "\\" && prev !== "`" && depth > 0) depth -= 1;
  }
  for (let k = n - 1; k >= 0; k--) { const c = masked[k]; if (c === ";" || c === "\r" || c === "\n" || c === "|" || c === "&" || c === "<" || c === ">") nextDelim[k] = k; else nextDelim[k] = nextDelim[k + 1]; }
  const prep = { src, masked, stateAt, nextDelim };
  if (rawKey.length <= ECHO_PREP_CACHE_MAX) { echoPrepKey = rawKey; echoPrepVal = prep; }
  return prep;
}
// `(echo` 左界判定（等价 /^\s*$|[\r\n]$|(?<=[^\s\\;]);$/.test(masked.slice(0,k).replace(/[ \t]+$/,""))）：
// 去空白后末位为换行 / 非 `\`/`;`/空白字符后的 `;` / 全空白前缀即真命令位；零 slice 常数级查位，消除多 `(echo` 候选的 O(n²) 切串。
const ECHO_LEFT_WS_RE = /\s/;
function echoParenLeftOk(masked, k) {
  let j = k - 1;
  while (j >= 0 && (masked.charCodeAt(j) === 32 || masked.charCodeAt(j) === 9)) j -= 1;
  if (j < 0) return true;
  const c = masked[j];
  if (c === "\r" || c === "\n") return true;
  if (c === ";") {
    if (j === 0) return false;
    const p = masked[j - 1];
    return p !== "\\" && p !== ";" && !ECHO_LEFT_WS_RE.test(p);
  }
  if (ECHO_LEFT_WS_RE.test(c)) {
    for (let i = 0; i <= j; i += 1) if (!ECHO_LEFT_WS_RE.test(masked[i])) return false;
    return true;
  }
  return false;
}
function echoMarkerHit(raw, payloadRe) {
  // 第5/7/8轮加固：悬挂续行拼回同一逻辑行；控制流关键字/函数定义体一律拒；转义括号不弹栈；`(` 仅真命令位视为独立子壳；`'\''`/ANSI-C `\'` 掩码错位整拒；子壳/分组体内 echo 一律拒；`\;`/`;;`/行首裸 `;` 伪命令位拒。
  const prep = echoPrepOf(String(raw ?? ""));
  if (prep === null) return false;
  const { src, masked, stateAt, nextDelim } = prep, re = new RegExp(ECHO_CMD_AT_RE.source, "gi");
  if (/(?:^|[;&|(\r\n])\s*(?:if|then|elif|else|fi|while|until|for|do|done|foreach|case|esac|switch|try|catch|function|filter)\b(?![\w-])|(?:^|[;&|(\r\n])\s*[A-Za-z_][\w.-]*\s*\(\s*\)\s*[\{(]/i.test(masked)) return false;
  for (let m; (m = re.exec(masked)) !== null;) {
    if (masked[m.index] === "(" && !echoParenLeftOk(masked, m.index)) continue; // 拒 `&& (`/`|| (`/参数位后的 `(echo` 与 `\;`/`;;`/行首裸 `;` 伪命令位（echo 实际未执行/语法错误）
    if (stateAt[m.index] !== 0) continue;
    const end = nextDelim[m.index + m[0].length], tail = masked.slice(end).trim();
    if (payloadRe.test(src.slice(m.index + m[0].length, end)) && (!tail || /^(?:[;\r\n]|&&)/.test(tail))) return true;
  }
  return false;
}

function markerCommandHit(re, flagKey, c) {
  if (c && typeof c === "object" && typeof c[flagKey] === "boolean") return c[flagKey];
  return echoMarkerHit(cmdText(c), re);
}

// 逃生标记只豁免登记时的代码版本；后续代码编辑必须重新验证/登记。
// 会话桶由 rememberCommand 写入 editV，不跨会话持久化。无版本旧形态仅在 codeEditV=0
// 的兼容测试中保留语义；一旦已有代码编辑，缺失/旧版本标记一律不作生产豁免。
function hasCurrentMarker(s, re, flagKey) {
  const curV = s?.codeEditV ?? 0;
  return (s?.commands ?? []).some((c) => {
    if (!markerCommandHit(re, flagKey, c) || (c && typeof c === "object" && ((c.exit !== undefined && c.exit !== null && c.exit !== 0) || (c.exit === undefined && c.failedText === true)))) return false;
    if (typeof c !== "object" || c.editV === undefined) return curV === 0;
    return c.editV === curV;
  });
}

function hasSkipMarker(s) {
  return hasCurrentMarker(s, VERIFY_SKIP_PAYLOAD_RE, "sk");
}

// 代码已有改动时，出口是否仍缺验证结论。显式 skip 是当前版本的合法豁免；
// 已知当前失败、完全未跑、遮蔽命令和旧版本记录都需要出口提醒；仅 exit 未知的
// 当前版本记录沿用既有 hasRanVerify 降级，不因宿主契约缺退出码反复打扰。
function verificationDue(s) {
  if ((s?.codeEditV ?? 0) <= 0 || hasVerified(s) || hasSkipMarker(s)) return false;
  return !!verifyFailureOf(s) || !hasRanVerify(s);
}

// ── diff→test 关联断言（2026-09-25 多模型审查采纳项 + 两轮层 3 审查修复）──
// 层 2 的「跑赢」只证明「命令 exit 0」，不证明「测到了」：改了 foo() 但全仓测试
// 无一引用 foo → 关键路径未覆盖，绿灯也是侥幸。本断言在交付节点做本地 grep 级
// 核对（零模型调用）：编辑过的代码模块名在测试文件中出现即视为有关联测试。
// 查无引用 → 回注警告（fail-open 只警告不拦截——存在性断言天然有误报面，硬拦会误杀）。
// 三态：无测试形态（独立目录或 colocate 任一存在）→ 静默跳过（无测试仓库不产生义务）；
// 有关联 → 通过；无关联 → 警告。git 真错误（非 exit 1）→ 降级跳过不误报。
// 核对墙钟有界：总预算 10s，超时未完成的部分静默放弃（并行发起 + 总墙钟截断，
// 绝不串行 8×8s 阻塞交付节点——第 2 轮审查必须项）。
// 纯函数核心经 _export 暴露离线回归。
const TEST_DIR_CANDIDATES = ["tests", "test", "__tests__", "spec"];
const COLOCATE_TEST_RE = /\.(?:test|spec)\.\w+$/; // colocate 形态：src/foo.test.ts 紧邻源码
const TEST_REF_LIMIT = 8;       // 核对上限（超出部分 dropped 可见，不产生虚假安全感）
const TEST_REF_TOTAL_MS = 10_000; // 总墙钟预算：并行执行 + 超时截断

function moduleBasenamesOf(codeEdits, limit = TEST_REF_LIMIT) {
  const names = new Set();
  let dropped = 0;
  for (const f of codeEdits ?? []) {
    const base = path.basename(String(f ?? ""))
      .replace(/\.(?:d|test|spec)\.\w+$/, "") // 声明/测试中段剥离：foo.d.ts → foo、login.test.ts → login
      .replace(/\.\w+$/, "");               // 尾部后缀剥离：quality-gate.ts → quality-gate
    if (!base || names.has(base)) continue;
    if (names.size >= limit) { dropped++; continue; }
    names.add(base);
  }
  return { names: [...names], dropped };
}

// 测试形态探测：独立测试目录或仓库中存在任何 colocate 测试文件。
// colocate 形态（第 2 轮审查必须项）：src/foo.test.ts 紧邻源码的仓库无独立测试目录，
// 旧口径会静默 skip → 系统性漏报。git ls-files 快速扫描 tracked 文件名即可判断。
// 仓库里一个 colocate 测试都没有 = 「无测试形态」，跳过不产生义务（与独立目录口径对称）。
async function detectTestShape(root) {
  for (const d of TEST_DIR_CANDIDATES) {
    try {
      if (fs.existsSync(path.join(root, d))) return { kind: "dir", dirs: [d] };
    } catch { return null; }
  }
  // colocate 探测：git ls-files 足够（测试文件必然 tracked 才会被 grep 命中，口径一致）
  const { err, out } = await runCmd("git", ["ls-files", "*.test.*", "*.spec.*"], 5_000, root);
  if (!err && /(?:\.test|\.spec)\./.test(String(out ?? ""))) {
    // colocate 搜索面 = 测试文件 glob 本身：源文件内容里的自引用不算测试覆盖
    // （第 2 轮审查建议项「排除被编辑文件自身命中」的根治版——只搜测试文件，
    // 源码任何内容天然出局；也把搜索面收窄回大仓可接受范围）
    return { kind: "colocate", dirs: null, globs: ["*.test.*", "*.spec.*"] };
  }
  return null;
}

// hasTestRefFor(root, names)：返回 {skip: true} 或 {skip: false, missing}。
// 匹配语义（第 2 轮审查必须项）：词边界正则替代 -F 子串匹配——util/index/a 这类
// 短名不会被 utility/indexing 前缀假阳性命中；basename 经 re.escape 免注入。
// dir 形态只搜独立测试目录（非测试目录的字符串提及天然出局）；
// colocate 形态用 glob pathspec 只搜测试文件（源文件自身内容不算自证）。
// git grep 退出码：0=有匹配，1=无匹配（合法终态 → missing），其他=真错误 → skip。
// 并行发起 + 总墙钟截断（Promise + setTimeout race）：单模块结果不阻塞其他路，
// 最坏墙钟 TEST_REF_TOTAL_MS 而非 8×8s 串行——不阻塞交付节点。
async function hasTestRefFor(root, names) {
  if (!names || names.length === 0) return { skip: true };
  const shape = await detectTestShape(root);
  if (!shape) return { skip: true };
  const pathspec = shape.kind === "dir" ? ["--", shape.dirs] : ["--", ...shape.globs];
  const deadline = Date.now() + TEST_REF_TOTAL_MS;
  const results = await Promise.all(names.map(async (n) => {
    const esc = String(n).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const p = new Promise((resolve) => {
      runCmd("git", ["grep", "-l", "--full-name", "-I", "-E", "-e", `\\b${esc}\\b`, ...pathspec], 8_000, root)
        .then(({ err, out }) => {
          if (err) resolve(err.code === 1 ? "miss" : "err");
          else resolve(String(out ?? "").split(/\r?\n/).some((l) => l.trim()) ? "hit" : "miss");
        });
    });
    const timer = new Promise((resolve) => {
      const t = setTimeout(resolve, Math.max(0, deadline - Date.now()), "timeout");
      if (typeof t?.unref === "function") t.unref(); // race 输赢都可能挂到 10s：不托住事件循环关停
    });
    return Promise.race([p, timer]);
  }));
  if (results.some((r) => r === "err")) return { skip: true }; // git 真错误 → 降级
  const missing = names.filter((_, i) => results[i] !== "hit");
  return { skip: false, missing };
}

// ── ⑤ 残余必须修复项沉淀（2026-09-24 审计闭环）────────────────
// 轮次上限放行 / review-accepted 带残余项交付时，fixSection 已随 todowrite 回注，
// 但回注是会话内瞬态信号——关窗即忘。此处把残余项落进项目记忆 project.md 的
// ## Open Questions 段（kilo_memory_recall 可检索的持久层），下次会话自动注入，
// 由用户/后续会话决定处理；插件不主动回滚记忆文件（写入与 Kilo 记忆归档格式同构：
// 段落下一行一条 `- key :: text`，kilo_memory_recall 按 token 检索天然兼容）。
// 记忆根定位复用 memory-bootstrap 的 canonicalRoot 布局：<dataDir>/memory/<dir>/
// manifest.json 的 canonical 字段 == projectRoot 时视为本项目记忆根（worktree 归并主仓）。
// 全程 try-catch fail-open：沉淀失败只打 stderr 日志，绝不影响交付主流程。
// 纯函数（前 3 个）经 _export 暴露给离线测试。

function memoryRootFor(root) {
  try {
    const memDir = path.join(DATA_DIR, "memory");
    if (!fs.existsSync(memDir)) return null;
    // 仅 canonical realpath 精确匹配（2026-09-24 层 3 审查必须修复项）：
    // basename 前缀兜底会让 proj / proj-v2 相似目录误命中 → 残余项串号写进
    // 错误项目的记忆。匹配失败即返回 null 放弃沉淀（宁可不沉淀，不串号）。
    let canonical = null;
    try { canonical = fs.realpathSync.native(root); } catch { return null; }
    for (const name of fs.readdirSync(memDir)) {
      const mf = path.join(memDir, name, "manifest.json");
      let m;
      try { m = JSON.parse(fs.readFileSync(mf, "utf8")); } catch { continue; }
      if (m?.canonical === canonical) return path.join(memDir, name);
    }
    return null;
  } catch {
    return null;
  }
}

// 生成沉淀行：- review_residual_2026-09-24_a1b2c3d4 :: <fixSection 单行化>（截 600 与 reviewPending 同口径）
// key 带日期+素材指纹（date 保留作 firstSeen 审计）：幂等由 insertUnderHeading 按 sha8 锚定——
// 同内容跨日重触发不再追加，不同轮次内容变化 → 指纹变 → 追加新行，历史不覆盖（审计线索保留）。
function residualFixupLine(fixSection, salt) {
  const raw = String(fixSection ?? "")
    // 每行剥列表符号：沉淀行自身是「- key :: text」形态，嵌套列表符号会污染记忆行；
    // mergeFixEntries 自有段头行也剥离（避免标签泄入记忆行与指纹）。
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim())
    .filter((l) => l && l !== "【既有未闭环项】" && l !== "【本次复审清单】")
    .join("；");
  // 按码点截断（UTF-16 slice 会劈裂 surrogate pair → 记忆文件乱码）；正文含截断标注
  // 总量 ≤600 码点（与 reviewPending 的 clipFixText 同口径）。
  const cp = Array.from(raw);
  if (cp.length === 0) return null;
  const clipped = cp.length > 600;
  const note = clipped ? `…（已截断，原文共 ${cp.length} 字符）` : "";
  const keep = Math.max(1, 600 - Array.from(note).length);
  const body = (clipped ? cp.slice(0, keep).join("") + note : cp.join(""));
  const date = new Date().toISOString().slice(0, 10);
  // 指纹取完整归一化原文（截断前）：只哈希 600 码点会让超长清单尾部变化撞同键，
  // 被 insertUnderHeading 幂等跳过 → 新轮残余静默丢失。
  const h = createHash("sha1").update(`${salt}\n${raw}`).digest("hex").slice(0, 8);
  return `- review_residual_${date}_${h} :: 审查残余必须修复项（层 3 轮次上限放行/显式接受，待跟进）:: ${body}`;
}

// 残余行 key 解析：锚定行首 key 前缀（非正文子串），捕获 sha8；旧行无 date 也兼容。
// 跨日同正文的 key date 不同，但 sha8 相同——幂等按 sha8 锚定，不靠全文相等。
const RESIDUAL_KEY_RE = /^-\s*review_residual_(?:\d{4}-\d{2}-\d{2}_)?([0-9a-f]{8})\b/;
const UNREVIEWED_KEY_RE = /^-\s*review_unreviewed_(\d{4}-\d{2}-\d{2})\b/;

// 沉淀正文（最后一个 ` :: ` 之后）：sha8 相同但正文不同 = 碰撞（罕见），回退正文/全文比对
function markerBody(line) {
  const s = String(line ?? "").trim();
  const i = s.lastIndexOf(" :: ");
  return i >= 0 ? s.slice(i + 3) : s;
}

// 段内幂等判定：residual 按 sha8 锚定（跨日去重），unreviewed 按日期前缀（每日一条），
// 其余行保持全文比对（兼容测试/人工插入的非标准行）
function markerAlreadySettled(seg, line) {
  const s = String(line ?? "");
  const rm = s.trim().match(RESIDUAL_KEY_RE);
  if (rm) {
    for (const row of String(seg).split(/\r?\n/)) {
      const r = row.trim().match(RESIDUAL_KEY_RE);
      if (!r || r[1] !== rm[1]) continue;
      if (markerBody(row) === markerBody(s) || row.trim() === s.trim()) return true;
    }
    return false;
  }
  const um = s.trim().match(UNREVIEWED_KEY_RE);
  if (um) return new RegExp(`^-\\s*review_unreviewed_${um[1]}\\b`, "m").test(String(seg));
  return String(seg).includes(s);
}

// 在 markdown 的 ## <heading> 段末尾追加一行（保持段落结构：插在下一个 ## 或文件尾之前）
function insertUnderHeading(md, heading, line) {
  const text = String(md ?? "");
  const h = String(heading ?? "");
  if (!h.startsWith("##")) return text + `\n${line}\n`;
  // 段定位兼容文件头（段前无换行）与段前有内容两种形态
  let i = text.indexOf(`\n${h}`);
  if (i < 0 && text.startsWith(h)) i = 0;
  if (i < 0) return `${text}\n\n${h}\n\n${line}\n`; // 段缺失 → 补段落（writeIfAbsent 脚手架已含，防御性兜底）
  const after = i + h.length + (i === 0 ? 0 : 1);
  const end = text.indexOf("\n## ", after);
  const seg = end < 0 ? text.slice(after) : text.slice(after, end);
  if (markerAlreadySettled(seg, line)) return text; // 幂等：同 key（残余 sha8 / unreviewed 日期）已存在不重复追加
  const insertAt = end < 0 ? text.length : end;
  return `${text.slice(0, insertAt)}\n${line}${text.slice(insertAt)}`;
}

// 同文件写链（进程内串行）：persistResidualFixup 与 persistLineSafe 共用，防同进程并发
// 读-改-写互相覆盖（旧版各自为战，主插件与子代理同时结算时仍会丢行）。按文件路径登记，
// 仅在同进程有在途写时存在，finally 清尾防 Map 无界增长。
// 并发 lost update 防护（2026-09-24 层 3 二轮审查必须项处置）：tmp+rename 只保证
// 单次写原子，多进程并发读-改-写仍可能互相覆盖。采用「写后回读验证 + 有界重试」：
// rename 后立即回读确认自己的行存活，丢失（被并发写者覆盖）→ 基于最新内容重合再写，
// 3 次封顶放弃（fail-open，残余内容另有 ⑦ 账本与工具回注双通道兜底，不丢可见性）。
// 不上文件锁：审计侧通道的复杂度/收益不成立（gate_scope_narrowing 教训）。
const PROJECT_LINE_WRITE_CHAINS = new Map();
let projectLineTmpSeq = 0;
function persistProjectMarker(file, line, okLog) {
  const work = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const md = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
      const next = insertUnderHeading(md, "## Open Questions", line);
      if (next === md) return true; // 已沉淀过（幂等）
      // 原子写：Node 在 Windows 走 MoveFileExW+REPLACE_EXISTING，rename 直接覆盖
      // （windows_rename_overwrite_rotation 教训：先 rm 反而引入丢档窗口）
      // 失败轮必须回收 tmp：rename 被并发读者/杀软短暂锁住时，本轮 tmp 变
      // <dataDir>/memory 根的永久孤儿（再体检 2026-10-07：重试每轮新开 tmp，无人清即垃圾）
      const tmp = `${file}.qg-tmp-${process.pid}-${++projectLineTmpSeq}-${attempt}`;
      try {
        fs.writeFileSync(tmp, next, "utf8");
        fs.renameSync(tmp, file);
      } catch (e) {
        try { fs.rmSync(tmp, { force: true }); } catch { /* 回收失败只能留日志，不二次抛 */ }
        throw e; // 外抛走既有 fail-open 降级（外层 catch 记账），语义不变
      }
      const after = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
      if (after.includes(line)) {
        if (okLog) console.error(`${TAG} ${okLog}`);
        return true;
      } // 行丢失 = 并发写者以旧内容覆盖 → 重试（下次循环从最新内容重合）
    }
    return false;
  };
  const prev = PROJECT_LINE_WRITE_CHAINS.get(file);
  const run = prev ? prev.catch(() => {}).then(work) : work();
  const tail = run.catch(() => {});
  PROJECT_LINE_WRITE_CHAINS.set(file, tail);
  return run.finally(() => {
    if (PROJECT_LINE_WRITE_CHAINS.get(file) === tail) PROJECT_LINE_WRITE_CHAINS.delete(file);
  });
}

async function persistResidualFixup(fixSection, root = projectRoot) {
  try {
    const memRoot = memoryRootFor(root);
    if (!memRoot) {
      // ⑤ 排查线索（此前静默）：记忆根定位失败 ≠ 正常情况——原生记忆未启用/manifest 缺失
      console.error(`${TAG} 残余项沉淀跳过：未定位到本项目记忆根（原生记忆未启用或 manifest 不含本路径）`);
      return false;
    }
    const file = path.join(memRoot, "project.md");
    const line = residualFixupLine(fixSection, root);
    if (!line) {
      console.error(`${TAG} 残余项沉淀跳过：fixSection 单行化后为空`);
      return false;
    }
    const ok = await persistProjectMarker(file, line, "残余必须修复项已沉淀进项目记忆 Open Questions（review_residual）");
    if (!ok) console.error(`${TAG} 残余项沉淀连续 3 次遇并发覆盖放弃（fail-open，内容仍见降级账本与交付回注）`);
    return ok;
  } catch (e) {
    console.error(TAG, "残余项沉淀失败（fail-open，不影响交付）:", e?.message ?? e);
    return false;
  }
}

// 沉淀安全包装（终审必须修复项）：persistResidualFixup 内部虽全 try-catch，防御性隔离
// await 点——任何意外抛错都不得跳过调用方的降级入账与 reviewPending 清理（false=未沉淀）
async function persistResidualSafe(fixSection, root = projectRoot) {
  try {
    return await persistResidualFixup(fixSection, root);
  } catch (e) {
    console.error(TAG, "persistResidualFixup 意外抛错（已隔离）:", e?.message ?? e);
    return false;
  }
}

// 沉淀入口薄包装（F 修复）：固定写进 Open Questions 段的一行式留痕（unreviewedMarkerLine）。
// 与 persistResidualSafe 同隔离语义——沉淀失败绝不影响交付主流程（false=未沉淀）。
async function persistLineSafe(line, root = projectRoot) {
  try {
    const memRoot = memoryRootFor(root);
    if (!memRoot) return false;
    const file = path.join(memRoot, "project.md");
    const ok = await persistProjectMarker(file, line, null);
    if (!ok) console.error(`${TAG} unreviewed 留痕连续 3 次遇并发覆盖放弃（fail-open）`);
    return ok;
  } catch (e) {
    console.error(TAG, "unreviewed 留痕沉淀失败（fail-open，不影响交付）:", e?.message ?? e);
    return false;
  }
}

// 用更新的人工/单模型裁决取代旧自动审查：缓存与在途指针一起失效，并递增世代，
// 让迟到的后台 PASS/FAIL 在结算前被丢弃，不能清除新的 pending 阻断。
function invalidateReviewWork(s) {
  s.reviewGen = (s.reviewGen ?? 0) + 1;
  s.reviewInFlight = null;
  s.reviewCache = null;
  s.reviewFailCache = null;
}

// 待处理必修项全文：fixSectionFull 保存完整清单（fixSection 保留 ≤600 的兼容摘要/展示），
// 下轮注入与残余沉淀读全文，避免较长清单被静默截断丢项。
function pendingFixText(s) {
  const p = s?.reviewPending;
  const full = p?.fixSectionFull;
  if (typeof full === "string" && full.trim()) return full;
  return String(p?.fixSection ?? "");
}

// 残余必修项并集（上限放行/inconclusive/执行异常/review-accepted 沉淀口径）：
// 普通 FAIL 的 fixSectionFull 只放本轮新项（避免已修项/旧残余在下轮注入素材里复活
// 导致模型反复报旧项→同素材重烧）；多轮残余并集单独存 prevFixFull。
// 旧状态无 prevFixFull 时退回 pendingFixText 兼容。
function pendingResidualText(s) {
  const p = s?.reviewPending;
  const residual = p?.prevFixFull;
  if (typeof residual === "string" && residual.trim()) return residual;
  return pendingFixText(s);
}

// 审查缓存/负缓存键（纯函数）：仅由审查器指纹 + 素材编辑版本 + 代码编辑版本决定，
// 不再把整份动态素材（todo/pending 文案）混进哈希——避免 todo 措辞/状态变化就变 key
// 导致同代码版本无限重烧；旧 key=sha1(fp\\nsubject) 会让同代码审查结果永远不命中。
function reviewCacheKeyOf(reviewerFp, s) {
  const editVersion = s?.editVersion ?? 0;
  const codeEditV = s?.codeEditV ?? 0;
  // materialDigest = 代码素材（diff/文件清单/新文件内容）摘要：覆盖「外部进程改了同一批
  // 文件但本会话版本计数未变」的异构素材，防止旧裁决被错误复用；todo/pending 等易变
  // 锚点不参与消化（见缓存契约头注）。
  const materialDigest = s?.materialDigest ?? "";
  return createHash("sha1")
    .update(`${String(reviewerFp ?? "")}\n${editVersion}\n${codeEditV}\n${materialDigest}`)
    .digest("hex");
}

function clipCodePoints(text, max) {
  return Array.from(String(text ?? "")).slice(0, max).join("");
}

function clipFixText(text, max = 600) {
  const cp = Array.from(String(text ?? ""));
  if (cp.length <= max) return cp.join("");
  const note = "…（已截断）";
  const keep = Math.max(1, max - Array.from(note).length);
  return cp.slice(0, keep).join("") + note;
}

// 占位核心短语：只匹配「明确否定存在必修项」的形态，刻意保留 fail-closed 边界：
// - 「暂无修复」「没有修复」（无否定限定词修饰“修复”，意为“尚未修复”）不匹配；
// - 「未发现修复方案」「无待修复方案」「暂无需要修改的权限校验」（非“项/内容”宾语或带具体对象）不匹配；
// - 「无权限控制」「无鉴权校验」（“无”后直接接具体防护机制名）不匹配。
// 查漏补缺六轮（2026-12-22）：新旧实现差分探针确认五轮白名单仍把一批现实
// 「无必修」措辞误判为真实项（PASS→FAIL）——裸「没有/均无」、Markdown·引号包裹、段落标签回显、
// 「通过」家族、复审前缀、建议型括号尾注、零计数尾注、整行括注与分隔线。行级先剥离排版噪声
// （强调符/行内代码/引号/状态符号/列表标记/标签冒号）再判定；尾注按「否定说明 / 零计数 /
// 显式建议标记且余文无修复动词·风险对象 / 收窄说明白名单」判定。显式「不通过」遇占位仍阻断
// （fail=saysFail），放行只发生在裁决为通过且必修段仅含说明的场合。
// 查漏补缺七轮（2026-12-22）：探针补证「事项/遗留·剩余/无括号尾注/尾注内注·说明标签/标题·编号前缀/
// 上方/None found」仍误报真实项；最小补收，其中「遗留·剩余+修复」要求显式「项/事项/内容」宾语（裸「无遗留修复」
// 语义歧义保持真实项），无括号尾注同样要求前置核心为否定核心且每段尾注过 isSafeParenNote。
// 否定前缀（可空）：审查动作说明（经审查/本次复审后…）或范围副词（本次/本轮/均/都/皆）。
const NEG_LEAD_SRC = String.raw`(?:(?:经|经过)?(?:本次|当前|本轮|此次)?(?:审查|复核|复审|评审|检查|核对|走查)(?:后|中)?\s*[，,：:]?\s*|(?:本次|当前|本轮|此次)(?:均|都|皆)?\s*|(?:均|都|皆)\s*)?`;
const PLACEHOLDER_CORE_BODY_SRC = String.raw`(?:` +
  String.raw`(?:无|暂无|没有|空|none(?:\s+(?:found|identified))?|n\/a|不适用|no\s+(?:must[- ]?fix|required|necessary|blocking)\s*(?:items?|issues?|fixes?)?)|` +
  String.raw`(?:无|没有)(?:必须修复|必修)?(?:的)?内容|` +
  String.raw`(?:无|暂无|没有)(?:新增|遗留|剩余|任何|阻断|阻断性)*(?:问题|缺陷|遗漏|风险|隐患|事项)|` +
  String.raw`(?:无|暂无|没有)(?:遗留|剩余)(?:必须)?(?:的)?(?:修复|必修)(?:项|事项|内容)|` +
  String.raw`(?:未|没|没有)发现(?:新增|必须|具体|任何|需要|需|须|应|\s)*(?:(?:问题|缺陷|遗漏|风险|隐患|漏洞)|(?:修复|必修|修改)(?:项|事项|内容)?)|` +
  String.raw`(?:未|没|没有)发现(?:新增|必须|具体|任何|需要|需|须|应)+(?:修复|必修|修改)(?:的)?(?:问题|缺陷|项|事项|内容)?|` +
  String.raw`(?:无|暂无|没有)(?:新增|必须|具体|任何)+(?:修复|必修|修改)(?:的)?(?:项|事项|内容|问题|缺陷)?|` +
  String.raw`(?:无|暂无|没有)(?:修复|必修|修改)(?:项|事项|内容)|` +
  String.raw`(?:暂?无|没(?:有)?)(?:需|须|用)(?:要|任何)?(?:修复|修改)(?:任何)?(?:的)?(?:项|事项|内容)?|` +
  String.raw`暂?不(?:需要?|要|用|必)(?:修复|修改)(?:任何)?(?:的)?(?:项|事项|内容)?|` +
  String.raw`(?:无待|暂无待|没有待)(?:修复|修改|必修)(?:的)?(?:项|事项|内容)?|` +
  String.raw`(?:(?:结论|结果|判定|裁决)(?:(?:\s*[:：])|为|是)?\s*)?(?:已)?通过` +
  String.raw`)`;
const PLACEHOLDER_CORE_RE = new RegExp(`^${PLACEHOLDER_CORE_BODY_SRC}$`, "i");
// 否定前缀仅在串首贪心匹配一次，不再内嵌于 12 个核心分支：NEG_LEAD_SRC 尾部 `\s*[，,：:]?\s*`
// 在长空白串上与 12 个分支组合成 O(n²) 回溯（实测 8k 空白 383ms、16k+逗号 2.14s）。
// 等价性：NEG_LEAD_SRC 字符集与所有核心分支起始字符集不相交（经/过/本/次/当/前/轮/此/审/查/复/评/检/
// 核/对/走/后/中/均/都/皆 均不能作为核心分支首字符），故贪心前缀后切片测核心体与原始多分支逐字等价。
const NEG_LEAD_PREFIX_RE = new RegExp(`^${NEG_LEAD_SRC}`, "i");
function isPlaceholderCore(s) {
  const m = NEG_LEAD_PREFIX_RE.exec(s);
  return PLACEHOLDER_CORE_RE.test(m ? s.slice(m[0].length) : s);
}
// 括号尾注含肯定性修复要求/追加（需补充…/但必须修复…/仍有…）一律不当占位。
const PAREN_DEMAND_RE = /(?<![无未不非])(?:需要|需|须|必须|务必|应该|应当|应|请)\s*(?:修复|修改|处理|补齐|补充|调整|重构|解决|改进|增加|添加)|(?:但|然而|不过|仍有|仍存在|还有|另有|除了)/;
// 显式建议/非阻断标记开头的说明型尾注（建议优化…/可后续改进…/仅有非阻断建议…/其余为建议…）：
// 「可」只接受后接软动词的形态（可修复/可行性待定不算）；标记之后的余文一旦出现修复动词、
// 风险/防护对象（含权限·安全·数据类词汇，即使措辞为建议也保守判真实项），或补充/完善类
// 动词缺少测试·注释·文档类宾语，仍按真实项（fail-closed）。
// 空白只跟随实际命中的可选词组消费（每词后至多一个 \s*），避免多个相邻可选组的 \s* 切分长空白导致回溯爆炸。
const PAREN_ADVISORY_HEAD_RE = /^(?:但|然而|不过|只是)?\s*(?:(?:均|都|仅|只)\s*)?(?:(?:是|为|系|属于|含|包含|有|存在)\s*)?(?:其余(?:均|都|皆)?(?:为|是|仅)?\s*)?(?:(?:若干|一些|少量|个别|部分)\s*)?(?:建议|推荐|宜|不妨|可选|非必须|非必需|非阻断|非关键|轻微|次要|低优先级|优化项|改进项|改进空间|提升空间|锦上添花|后续|可(?:以)?(?:\s*(?:后续|之后|再|择机|酌情|进一步))?\s*(?:优化|改进|完善|跟进|参考|忽略|考虑|评估|梳理|补充|补|增加|添加))/;
const PAREN_RISK_RE = /(?:修复|修正|改正|纠正|补齐|补救|解决|处理|消除|拦截|校验|鉴权|验证|重试|回滚|越权|绕过|注入|泄露|丢失|损坏|崩溃|死锁|竞态|漏洞|权限|认证|授权|安全|敏感|隐私|密码|密钥|令牌|凭据|加密|脱敏)/;
const PAREN_ADD_RE = /(?:补充|补|增加|添加|完善|新增)/;
const PAREN_SOFT_OBJ_RE = /(?:测试|单测|单元测试|用例|注释|文档|说明|日志|提示|报错|错误信息|命名|类型)/;
// 收窄说明型尾注白名单：指向建议/分析段（详见建议改进项）、仅建议项、不影响交付；
// 防「无（详见权限绕过位置）」「详见建议改进项：权限绕过」等带具体目标/追加内容的尾注被吞。
const PAREN_SAFE_NOTE_RE = new RegExp(
  "^(?:" +
    String.raw`(?:详见|参见|具体见|见)(?:\s*(?:下方|下面|下文|下述|上述|以上|上文|上方|下|上))?(?:\s*的)?\s*(?:非阻断(?:性)?建议|改进建议|优化建议|建议改进项|建议改进|建议部分|建议清单|建议列表|建议项|建议|分析|说明)(?:一节|一节内容|部分|段落|段|章节|小节|列表|清单)?` +
    "|" +
    String.raw`(?:仅|只)?(?:有)?(?:少量|个别|若干|轻微|非阻断|非必需|可选|低优先级)*(?:的)?(?:建议|优化|改进|提示)(?:项|点|类)?(?:\s*[，,、；;]?\s*(?:可|可供)?(?:后续|之后)?(?:再)?(?:优化|改进|跟进|参考|补充测试|补测|忽略|确认))*(?:\s*[，,、；;]\s*不影响(?:本次)?(?:交付|通过|合入|合并))?` +
    "|" +
    String.raw`(?:非阻断|非必需|可选)(?:项|问题)?(?:\s*[，,、；;]?\s*可?(?:后续)?(?:优化|改进|跟进|忽略))?` +
    "|" +
    String.raw`不影响(?:本次)?(?:交付|通过|合入|合并|上线|发布)` +
    ")$",
  "i",
);
// Markdown 强调/行内代码与引号是排版噪声，判定前剥离；首部状态符号（✅/✔ 等）同理。
const PLACEHOLDER_NOISE_RE = /[*`"“”‘’「」『』]/g;
const PLACEHOLDER_LEAD_NOISE_RE = /^[\s\u200D\uFE0F✅☑☐✔√✓➤►➡→•▪◦·]+/;
const PLACEHOLDER_LIST_MARKER_RE = /^(?:(?:[-*•]|#{1,6}\s+(?=\S)|\d{1,3}[.)、]|（[0-9一二三四五六七八九十]{1,3}）|\([0-9一二三四五六七八九十]{1,3}\)|[①②③④⑤⑥⑦⑧⑨⑩]|[一二三四五六七八九十]{1,3}[、.])\s*)+/;
// 段落标签回显（必须修复项：无 / 注：无 / 说明：无）：只剥离「标签+冒号」，其后正文照常判定。
const PLACEHOLDER_LABEL_ECHO_RE = /^(?:必须修复项|必须修复|必修项|必修内容|必须修改项|注|备注|说明)\s*[:：]\s*/;
// 零计数尾注（0 项/共 0 条/0 个必须修复项）：先于需求规则判定，避免「必须修复」字样被当成修复要求。
const PAREN_ZERO_COUNT_RE = /^(?:共|合计|总计)?\s*(?:0|零)\s*(?:项|条|个|处)?(?:必须修复项|必修项|必须修复|必修)?(?:问题|缺陷)?$/;
// 尾部噪声类剥离：与 `/CLASS+$/` 替换逐字等价，改为反向单字符扫描。`$` 不锚定正则起点，
// 原写法对「长噪声串 + 非噪声尾字符」的行退化为 O(n²)（实测 16k 空白：isNoiseOnlyLine 120ms、
// asksUser 153ms；16k 点号：cleanPlaceholderText 215ms），会阻塞插件事件循环。
function stripTrailingCharClass(s, charRe) {
  let end = s.length;
  while (end > 0 && charRe.test(s[end - 1])) end--;
  return end === s.length ? s : s.slice(0, end);
}
const PLACEHOLDER_TAIL_PUNCT_RE = /[.。!！~～]/;
const PLACEHOLDER_TAIL_NOISE_RE = /[.。!！~～\-\s]/;
const VERDICT_HEAD_TAIL_RE = /[\s`*"“”‘’「」*。）】：:]/u;
const ASKS_USER_TAIL_RE = /[\s`#*>-]/;
// 列表标记/状态符号/标签回显可交替出现（- ✅ 均无…），循环剥离到不变为止。
function stripPlaceholderLead(s) {
  for (;;) {
    const next = s.replace(PLACEHOLDER_LEAD_NOISE_RE, "").replace(PLACEHOLDER_LIST_MARKER_RE, "").replace(PLACEHOLDER_LABEL_ECHO_RE, "").trim();
    if (next === s) return s;
    s = next;
  }
}
function cleanPlaceholderText(raw) {
  return stripTrailingCharClass(String(raw ?? "").trim().replace(PLACEHOLDER_NOISE_RE, ""), PLACEHOLDER_TAIL_PUNCT_RE).trim();
}
function isAdvisoryParenNote(s) {
  const m = PAREN_ADVISORY_HEAD_RE.exec(s);
  if (!m) return false;
  const rest = s.slice(m[0].length);
  if (PAREN_DEMAND_RE.test(rest) || PAREN_RISK_RE.test(rest)) return false;
  if (PAREN_ADD_RE.test(rest) && !PAREN_SOFT_OBJ_RE.test(rest)) return false;
  return true;
}
function isSafeParenNote(rawNote) {
  let s = cleanPlaceholderText(rawNote);
  // 尾注内的「注：/说明：/备注：」标签同样只剥前缀，余文仍走全套尾注规则；迭代剥离避免长前缀递归爆栈。
  for (;;) {
    if (!s) return true;
    const label = s.match(/^(?:注|备注|说明)\s*[:：]\s*(.+)$/);
    if (!label) break;
    s = cleanPlaceholderText(label[1]);
  }
  if (isPlaceholderCore(s)) return true;
  if (/[（）()]/.test(s)) return false;
  if (PAREN_ZERO_COUNT_RE.test(s)) return true;
  if (isAdvisoryParenNote(s)) return true;
  if (PAREN_DEMAND_RE.test(s)) return false;
  if (PAREN_SAFE_NOTE_RE.test(s)) return true;
  // 逗号/分号分段：每段各自是安全说明才放行（「详见建议改进项，不影响交付」）。
  const segs = s.split(/[，,；;]\s*/).filter(Boolean);
  return segs.length > 1 && segs.every((seg) => isSafeParenNote(seg));
}
const MAX_PLACEHOLDER_TAIL_NOTES = 64;
function isPlaceholderLine(rawLine) {
  let s = String(rawLine ?? "").trim().replace(PLACEHOLDER_NOISE_RE, "");
  const bracketed = s.match(/^[【\[](.*)[】\]]$/);
  if (bracketed) s = bracketed[1];
  s = stripPlaceholderLead(s.trim());
  const notes = [];
  for (;;) {
    s = cleanPlaceholderText(s);
    // 整行括注（（详见建议改进项））同样落为「空正文 + 尾注」，由尾注判定决定。
    // 用下标定位替代 (.*?)\s*[(]…：原正则两个量词在长空白串上相邻扫描退化为 O(n²) 回溯。
    // 等价不变式：闭合括号必在串尾，开括号必为串内最后一个 ( 或 （（内层 [^（）()]* 不允许跨任何括号），
    // 且前一个闭合括号必须不在开括号之后；含孤立 \r 时回退原正则以保证逐字等价。
    const closeIdx = s.length - 1;
    let bodyText = null, noteText = null;
    if (closeIdx >= 0 && (s[closeIdx] === ")" || s[closeIdx] === "）")) {
      if (s.includes("\r")) {
        const m = s.match(/^(.*?)\s*[（(]([^（）()]*)[）)]$/);
        if (m) { bodyText = m[1]; noteText = m[2]; }
      } else {
        const cand = Math.max(s.lastIndexOf("("), s.lastIndexOf("（"));
        const prefix = s.slice(0, closeIdx);
        const prevClose = Math.max(prefix.lastIndexOf(")"), prefix.lastIndexOf("）"));
        if (cand >= 0 && prevClose <= cand) {
          bodyText = stripTrailingCharClass(s.slice(0, cand), /\s/);
          noteText = s.slice(cand + 1, closeIdx);
        }
      }
    }
    if (bodyText === null) break;
    // 尾注数量超限按真实项 fail-closed，避免超长行反复从头匹配退化为二次方。
    if (notes.length >= MAX_PLACEHOLDER_TAIL_NOTES) return false;
    s = bodyText;
    notes.push(noteText);
  }
  if (!s) return notes.length > 0 && notes.every(isSafeParenNote);
  if (isPlaceholderCore(s)) return notes.every(isSafeParenNote);
  // 无括号说明尾注（无，但建议后续优化 / 无：详见建议改进项）：逗号/冒号前正文仍须是否定核心，
  // 尾注逐段走同一套 isSafeParenNote（含修复动词/风险对象/需求规则即判真实项）。
  // 同样用首个分隔符下标替代 [^，,：:；;]+\s* 正则（后者在长空白段无分隔符时二次方回溯）。
  const sepIdx = s.search(/[，,：:；;]/);
  if (sepIdx >= 0 && sepIdx + 1 < s.length && isPlaceholderCore(s.slice(0, sepIdx).trim()) && notes.every(isSafeParenNote)) {
    const segs = s.slice(sepIdx + 1).split(/[，,；;]/).map((x) => x.trim()).filter(Boolean);
    if (segs.length > 0 && segs.every((seg) => isSafeParenNote(seg))) return true;
  }
  return false;
}
// 纯排版行（分隔线/加粗星号）不承载条目：剥离噪声后为空即跳过，全部为空视同空段。
function isNoiseOnlyLine(line) {
  const s = stripTrailingCharClass(
    stripPlaceholderLead(String(line ?? "").trim().replace(PLACEHOLDER_NOISE_RE, "")),
    PLACEHOLDER_TAIL_NOISE_RE,
  );
  return s === "";
}
// 折叠块包裹壳（<details>/<summary> 标签、<!-- --> 注释定界符）本身不承载必修条目：先剥壳再按剩余
// 正文判定，避免两类误判——①只有包裹壳的段体是空段，既不能判占位 PASS（模型省略了条目），也不能把
// 标签行当条目误判 FAIL（空折叠块白烧一轮复审）；②注释内若确有条目文本，剥壳后照常按真实条目判 FAIL
// （不因「写在注释里」就降级为 inconclusive）。按整段剥壳（而非逐行整行匹配）才能覆盖紧凑写法
// `<details></details>`、`<details><summary></summary></details>` 与跨行注释 `<!--\n无\n-->`。
// 标签只剥「受控属性语法」，非规范形态一律保留字面量（→ fail-closed 判 FAIL），逐条对应异源复审必修项：
//   · 引号感知：属性值里的 `>`（`<details title="a > b">`）不截断标签（第二轮：剥壳残留 ` b"` 误判 FAIL）；
//   · 限单行：属性区与引号值都不含 CR/LF，否则 `<details open\n- 越权读取\n>` 会吞掉跨行正文（第三/四轮）；
//   · 引号值禁 `<`、限 200 字符（真实字符限长）：`<details title="<summary>x</summary>">` 不得跨标签起点，
//     超长/未闭合引号一律不匹配（第四/五轮）；
//   · 属性区只认 `name` / `name=value` 记号（name 必须以 ASCII 字母或下划线开头，裸值限 ASCII 安全字符集）：
//     `<details open - 越权读取>`、`<details/foo - 越权读取>`、`<details-foo>`、`<detailsfoo>`、`<details=1>`、
//     `<details :x>` 全部不匹配，正文不会被当成属性吞掉（第三/五/六轮）；
//   · 属性组只挂开标签：闭合标签带属性（`</details x=1>`）属非规范形态，不剥（第六轮）；
//   · 属性区若含列表标记（`- `/`* `/`1. ` 等）或任何非 ASCII 字符（如 `data-x="- 越权读取"`、`title="明细"`），
//     说明属性值在承载正文 → 整个标签不剥，字面量保留判 FAIL（第六轮：属性值吞正文 fail-open）；
//   · 整标签总长上限 2000 字符：超长不剥（第五轮建议，防单行超长属性区吞噬）。
// 已知残余（第六轮异源复审后仍无法判定）：ASCII 裸值/引号值与合法属性不可区分（`<details data-x=fix-parse-null>`
// 仍被当壳剥除 → 判空段 inconclusive）。inconclusive 不是静默 PASS（不写通过缓存、交付说明标注「按未审查交付，
// 请人工留意」），且第六轮手动审查预算已耗尽，故按 review-accepted 登记。
// 注释正文不当壳删：注释内 `<details>` 字面量保留为正文，fail-closed 判 FAIL（只删注释定界符）。
const FIX_ATTR = "[A-Za-z_][A-Za-z0-9_.:-]*(?:=(?:\"[^\\r\\n\"<]{0,200}\"|'[^\\r\\n'<]{0,200}'|[A-Za-z0-9_.:%#/?=&+@~,-]+))?";
const FIX_WRAPPER_TAG_RE = new RegExp(
  `<(?:details|summary)(?:[ \\t]+${FIX_ATTR}){0,64}[ \\t]*\\/?>|<\\/(?:details|summary)[ \\t]*>`,
  "gi",
);
const FIX_TAG_MAX_LEN = 2000;
const FIX_ATTR_ITEM_LIKE_RE = /(?:^|[ \t])(?:[-*+]|\d+[.)])[ \t]|[^\x00-\x7F]/;
const FIX_COMMENT_RE = /<!--(?:>|->|[\s\S]*?(?:--!?>|$))/g;
function stripTagsOutsideComments(segment) {
  return segment.replace(FIX_WRAPPER_TAG_RE, (tag) =>
    (tag.length <= FIX_TAG_MAX_LEN && !FIX_ATTR_ITEM_LIKE_RE.test(tag) ? "" : tag),
  );
}
function stripFixWrappers(text) {
  const src = String(text ?? "");
  let out = "";
  let last = 0;
  for (const m of src.matchAll(FIX_COMMENT_RE)) {
    out += stripTagsOutsideComments(src.slice(last, m.index));
    // 注释：只去定界符，正文原样保留（`--!>` 也是 HTML 合法闭合；`<!-->`/`<!--->` 是完整空注释）
    out += m[0] === "<!-->" || m[0] === "<!--->" ? "" : m[0].replace(/^<!--/, "").replace(/--!?>$/, "");
    last = m.index + m[0].length;
  }
  return out + stripTagsOutsideComments(src.slice(last));
}
// 段体是否含真实条目行（剥壳后仍有非排版噪声行）：空段/纯排版/空折叠块统一为「无条目」。
function hasFixSubstance(text) {
  return stripFixWrappers(text).split(/\r?\n/).some((line) => !isNoiseOnlyLine(line));
}
function isPlaceholderFix(text) {
  const lines = stripFixWrappers(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return true;
  const judged = lines.filter((line) => !isNoiseOnlyLine(line));
  if (judged.length === 0) return true;
  return judged.every(isPlaceholderLine);
}

// 合并旧/新必修清单：无法可靠识别多行语境/代码字面量/标识符大小写/小数前缀的条目边界时
// 保守完整保留双方原文，仅整段完全一致时去重；不做逐行、大小写、空白或编号规范化，
// 避免跨行否定语境、字符串空白、标识符大小写、3.5 秒等被误并丢项。判空才用 trim，
// 比较/合并/存储均保留原始首尾空白。
// 2026-12-24（多轮嵌套膨胀修复）：仅当某侧是 mergeFixEntries 自身生成的完整包装
// （首行精确【既有未闭环项】段头 + 含 \n\n 分隔的本次段头）时递归解包扁平化——
// 旧版每轮再套一层，3 轮后段头占 5 行×重复 2^k 且超长截断丢最新项。非自有包装
// （普通文本，即使正文恰含同名标签行）走原逐字分支，行为逐字节不变。
const FIX_OLD_HEAD = "【既有未闭环项】";
const FIX_NEW_HEAD = "【本次复审清单】";
const FIX_NEW_SEP = `\n\n${FIX_NEW_HEAD}\n`;
function parseOwnFixWrapper(text) {
  const s = String(text ?? "").replace(/\r\n/g, "\n");
  if (!s.startsWith(`${FIX_OLD_HEAD}\n`)) return null;
  const k = s.indexOf(FIX_NEW_SEP, FIX_OLD_HEAD.length + 1);
  if (k < 0) return null;
  return { oldRaw: s.slice(FIX_OLD_HEAD.length + 1, k), newRaw: s.slice(k + FIX_NEW_SEP.length) };
}
// 自有段切成条目：顶格非空行起新项，缩进续行归上一项（保留多行条目语境与原始空白），
// 空行在扁平路径作项边界（自有渲染此前每项一行，无空行）。
function splitFlatItems(text) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  const items = [];
  let cur = [];
  const flush = () => { if (cur.length > 0) { items.push(cur.join("\n")); cur = []; } };
  for (const line of lines) {
    if (!line.trim()) { flush(); continue; }
    if (/^[ \t]/.test(line) && cur.length > 0) { cur.push(line); continue; }
    flush();
    cur.push(line);
  }
  flush();
  return items;
}
// 递归拆开自有包装为有序条目（旧段在前、本次段在后）；非包装文本按顶格行切成条目。
function collectFixLeaves(text) {
  const w = parseOwnFixWrapper(text);
  if (!w) return splitFlatItems(text);
  return [...collectFixLeaves(w.oldRaw), ...collectFixLeaves(w.newRaw)];
}
// 按侧收集叶项：包装的旧/新段各自归桶（嵌套包装的旧段并入旧桶、本次段并入本次桶）；
// 普通文本整段进各自侧桶（不拆行，保留原始空白）。
function splitFixSide(text, isRawSide) {
  const w = parseOwnFixWrapper(text);
  if (!w) return isRawSide ? { old: [], fresh: splitFlatItems(text) } : { old: splitFlatItems(text), fresh: [] };
  return { old: collectFixLeaves(w.oldRaw), fresh: collectFixLeaves(w.newRaw) };
}
function mergeFixEntries(oldFix, rawFix) {
  const oldText = String(oldFix ?? "");
  const newText = String(rawFix ?? "");
  if (!oldText.trim()) return newText;
  if (!newText.trim()) return oldText;
  if (oldText === newText) return oldText;
  const oldWrapped = parseOwnFixWrapper(oldText) !== null;
  const newWrapped = parseOwnFixWrapper(newText) !== null;
  if (!oldWrapped && !newWrapped) {
    return `${FIX_OLD_HEAD}\n${oldText}${FIX_NEW_SEP}${newText}`;
  }
  const a = splitFixSide(oldText, false);
  const b = splitFixSide(newText, true);
  const seen = new Set();
  const pick = (leaves) => {
    const out = [];
    for (const leaf of leaves) {
      const item = String(leaf ?? "").replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");
      if (!item.trim() || seen.has(item)) continue;
      seen.add(item);
      out.push(item);
    }
    return out;
  };
  const oldItems = pick([...a.old, ...b.old]);
  const newItems = pick([...a.fresh, ...b.fresh]);
  if (newItems.length === 0) return oldItems.join("\n") || newText;
  if (oldItems.length === 0) return newItems.join("\n");
  return `${FIX_OLD_HEAD}\n${oldItems.join("\n")}${FIX_NEW_SEP}${newItems.join("\n")}`;
}

// reviewPending 中的 fixSection 只有普通 FAIL 裁决的具体条目才是可核验残余；
// unreviewed / review-budget / 占位提示不是可执行必修项，不得注入或沉淀为残余。
function hasRealFixPending(s) {
  const p = s?.reviewPending;
  if (!p || p.kind === "unreviewed" || p.kind === "review-budget") return false;
  if (p.fixIsPlaceholder === true) return false;
  const text = pendingFixText(s);
  return text.trim().length > 0 && !isPlaceholderFix(text);
}

// 连续审查失败（不可解析/执行异常）达到上限后的收口：不再静默放行。
// 置 reviewPending 让 before 钩子阻断交付，直到用户显式 review-accepted 或人工补审；
// dualReviewed 仍置位，避免同一素材继续自动重烧。
async function requireUnreviewedAcceptance(s, fb, bv, why = "审查连续失败，未能获得可解析裁决", root = projectRoot) {
  // 单模型不可路由等分支会由 FAIL pending 转为 unreviewed pending。覆盖前先持久化旧的
  // 具体必修项，避免通用“未审”文案抹掉真正需要跟进的 X/Y 残余。
  const previousFix = hasRealFixPending(s) ? pendingFixText(s) : "";
  if (previousFix) {
    const persisted = await persistResidualSafe(previousFix, root);
    recordDegradation(
      s,
      `未审收口覆盖前轮 FAIL，原必须修复项已保留${persisted ? "（已沉淀项目记忆 Open Questions）" : "（沉淀失败，人工须记录）"}`,
      previousFix,
    );
  }
  const fixSection =
    `${why}；本次改动未经审查。\n` +
    "请人工复核本次 diff，或执行 echo \"review-accepted: <原因>\" 显式接受未审风险后重试交付。";
  s.dualReviewed = true;
  s.dualReviewedAtCodeEditV = bv;
  // kind=unreviewed：连续失败达上限的阻断不随新代码编辑解除（重审资格已被 reviewEntryDue
  // 的 count 闸停止，随版本放行=每次编辑静默未审交付）——解除只有 review-accepted 或
  // 人工 dual_review 补审（清 pending + 重置失败计数）。
  s.reviewPending = { kind: "unreviewed", editVersion: s.editVersion, codeEditV: bv, verdictLine: why, fixSection };
  const marker = unreviewedMarkerLine(why);
  const marked = await persistLineSafe(marker, root);
  const prefix = Number(s?.reviewFailedCount) > 0 ? reviewFailPrefix(s) : "";
  recordDegradation(
    s,
    `${why}，交付需显式接受未审风险`,
    `${prefix}review-accepted 或人工补审；unreviewed 留痕${marked ? "已沉淀项目记忆 Open Questions" : "沉淀失败（人工须记录）"}`,
  );
  fb(`\n${TAG} ⛔ ${why}。本次交付需人工复核 diff，或执行 echo "review-accepted: <原因>" 显式接受未审风险。`);
  if (!marked) fb(`\n${TAG} 📌 ${marker}`);
}

// ── 层 3 裁决结算（2026-10-16 异步化抽取）────────────────────
// verdict 处理块抽为模块级共享函数：后台结算路径（runDualReview 落地后的 .then 链）
// 与启动失败同步兜底（catch 内 settleReviewError）共用同一状态迁移，防两处漂移。
// output 为 null = 后台结算（appendToResult 不可用）：反馈降级为 stderr 日志 +
// 降级账本，用户可见性由 before 钩子的阻断报错与出口门禁补报兜底（无 UI 进度通道终裁）。
// 2026-10-16 dual_review 必修项①：reviewCache 只在「通过」裁决写入——失败/inconclusive/
// 执行异常也写缓存会让后续同素材交付「复用既有裁决」固化瞬态失败，并绕过
// MAX_REVIEW_FAILURES 阶梯计数（重试机会被缓存吞掉）。失败重审由素材键（含 diff sha1）
// 变化自然触发：新编辑→新素材→新键→照常重审，无需缓存失败态。
// 查漏补缺二轮（2026-10-16）bindCodeEditV：版本豁免绑定**审查启动时**的 codeEditV
// 而非结算时刻——异步审查窗口（典型 2~4min）内发生的新代码编辑不得被旧裁决豁免
// （PASS 绑到新版本会让新素材永不送审；失败重试窗口同理被吞）。后台路径由调用方
// 传入启动时捕获值；缺省回退结算时刻（同步兜底路径/离线测试兼容）。
function reviewFeedback(TAG_, output, text) {
  if (output) appendToResult(output, text);
  else console.error(TAG_, text.replace(/^\n/, "").slice(0, 300));
}

function reviewStale(s, expectedGen) {
  if (expectedGen === null || expectedGen === undefined || (s.reviewGen ?? 0) === expectedGen) return false;
  console.error(TAG, "过期审查结算作废（await 期间世代已变化）");
  return true;
}

async function settleReviewOutcome(s, verdict, subjectKey, output, bindCodeEditV, expectedGen = null, root = projectRoot) {
  if (reviewStale(s, expectedGen)) return;
  const v = parseReviewVerdict(verdict);
  const fb = (t) => reviewFeedback(TAG, output, t);
  const bv = typeof bindCodeEditV === "number" ? bindCodeEditV : (s.codeEditV ?? 0);
  if (/^> 降级复核：/m.test(String(verdict ?? ""))) {
    recordDegradation(s, "双审使用 fallback，按降级复核处理", "至少一席非首选模型；结论不计为完整三族独立交叉验证");
  }
  if (v.inconclusive) {
    if (reviewStale(s, expectedGen)) return;
    // 上游失败/一路阵亡：首次不阻断（fail-open），连续达上限则阻断到显式接受。
    // ⑧：第 2 轮起 inconclusive 意味着前轮必须修复项未被确认修复——
    // 随放行丢失前先沉淀（轮次上限放行路径同构，只是触发者不同）
    if (hasRealFixPending(s)) {
      const prevFix = pendingResidualText(s);
      if (reviewStale(s, expectedGen)) return;
      const persisted = await persistResidualSafe(prevFix);
      if (reviewStale(s, expectedGen)) return;
      recordDegradation(s, `审查第 ${s.reviewRounds + 1} 轮结论不可判或失败，前轮残余未确认修复${persisted ? "（已沉淀项目记忆 Open Questions）" : "（沉淀失败，人工须记录）"}`, prevFix);
    }
    if (reviewStale(s, expectedGen)) return;
    s.reviewPending = null; // 无条件清（空 fixSection 防御性清理，防 before 钩子按旧裁决误拦）
    s.dualReviewed = true;
    s.dualReviewedAtCodeEditV = bv; // C1 修复：inconclusive 放行绑定审查启动时版本
    // F 修复：inconclusive 放行同执行异常记账——新编辑后重审一次，连续两败阻断到显式接受
    s.reviewFailedAtCodeEditV = bv;
    s.reviewFailedAtRound = s.reviewRounds;
    s.reviewFailedCount = (s.reviewFailedCount ?? 0) + 1;
    s.reviewLastOutcome = "fail"; // 终审必修①：终态显式标记（reviewEntryDue 消费），与 failedAt 同点写
    const blocked = s.reviewFailedCount >= MAX_REVIEW_FAILURES;
    if (blocked && !reviewStale(s, expectedGen)) await requireUnreviewedAcceptance(s, fb, bv, undefined, root);
    if (reviewStale(s, expectedGen)) return;
    // 不可判的具体成因分开记账：连续不可判达上限后人工须看到是「模型没下结论」还是「输出了半截」
    const why = v.undecided
      ? "裁决段未作出明确结论（既无「通过」也无「不通过」）"
      : v.missingFixSection
        ? "审查输出缺少「必须修复项」段（无法确认无残余）"
        : "审查上游失败（未获可解析裁决）";
    recordDegradation(s, `审查结论不可判：${why}`, (v.verdictLine || "裁决不可解析").slice(0, 120));
    if (!blocked) fb(`\n${TAG} ⚠️ 审查结论不可判（${why}），本次按未审查交付，请人工留意。`);
  } else if (v.fail) {
    s.reviewRounds += 1;
    noteGateStats({ reviewRoundsTotal: 1, reviewRoundMax: s.reviewRounds });
    if (s.reviewRounds >= MAX_REVIEW_ROUNDS) {
      s.dualReviewed = true;
      s.dualReviewedAtCodeEditV = bv; // C1 修复：上限放行绑定审查启动时版本
      // 查漏补缺二轮（2026-10-16）：放行即解除 before 阻断——reviewPending 残留会让
      // 「已放行」交付仍被旧裁决挡住（todo 未变时只能靠 review-accepted 逃生，与放行
      // 语义矛盾）；残余项已沉淀 Open Questions，可见性由账本回注保证
      const prevFull = hasRealFixPending(s) ? pendingResidualText(s) : "";
      s.reviewPending = null;
      const newFull = String(v.fixSectionFull ?? v.fixSection ?? "");
      const concreteNew = newFull.trim().length > 0 && !isPlaceholderFix(newFull);
      const residualFull = concreteNew
        ? (prevFull ? mergeFixEntries(prevFull, newFull) : newFull)
        : (prevFull || "审查未通过，但未提供具体的「必须修复项」；请人工复核裁决输出。");
      // ⑤ 残余项沉淀进项目记忆 Open Questions（fail-open，关闭即忘 → 持久可见）
      const persisted = await persistResidualSafe(residualFull, root);
      if (reviewStale(s, expectedGen)) return;
      recordDegradation(s, `审查 ${s.reviewRounds} 轮未过按上限放行${persisted ? "（残余项已沉淀项目记忆 Open Questions）" : "（残余项沉淀失败，人工须记录）"}`, residualFull);
      // F 修复：轮次上限放行也是「有未闭环残余的放行」——记失败版本，新编辑后可再试；
      // 连续 MAX_REVIEW_FAILURES 次 → 达上限放行 + unreviewed 留痕持久可见
      s.reviewFailedAtCodeEditV = bv;
      s.reviewFailedAtRound = s.reviewRounds;
      s.reviewFailedCount = (s.reviewFailedCount ?? 0) + 1;
      s.reviewLastOutcome = "fail"; // 终审必修①：达限放行也是失败收口（新编辑后可再试，count 闸接管）
      if (s.reviewFailedCount >= MAX_REVIEW_FAILURES) {
        const marker = unreviewedMarkerLine();
        const marked = await persistLineSafe(marker, root);
        if (reviewStale(s, expectedGen)) return;
        recordDegradation(s, "审查重试连续失败，已达上限放行（残余项留痕）", `${reviewFailPrefix(s)}unreviewed 留痕${marked ? "已沉淀项目记忆 Open Questions" : "沉淀失败（人工须记录）"}`);
        if (!marked) fb(`\n${TAG} 📌 ${marker}`);
      }
      fb(
        `\n${TAG} ⚠️ 已连续 ${s.reviewRounds} 轮审查未通过，达到自动审查上限，放行交付。\n` +
          `残余必须修复项（交付前请人工确认${persisted ? "，已沉淀进项目记忆 Open Questions 待后续会话跟进" : ""}）：\n${residualFull}`
      );
    } else {
      // 普通 FAIL 裁决（未达轮次上限）：pending 阻断交付，**非终态**——不写 reviewLastOutcome
      // （写了会把「修复→重审」闭环错误路由到 count 闸：outcome="fail" 时 reviewEntryDue
      // 走 reviewRetryAllowed，旧失败计数误伤本该无条件重审的修复闭环）；修复后由
      // reviewEntryDue 的 C1/未审分支送审（其时 dualReviewed 为 false 或豁免版本过期）。
      const prevFull = hasRealFixPending(s) ? pendingResidualText(s) : "";
      const newFull = String(v.fixSectionFull ?? v.fixSection ?? "");
      const concreteNew = newFull.trim().length > 0 && !isPlaceholderFix(newFull);
      const nextFix = concreteNew
        ? newFull
        : (prevFull || newFull);
      const mergedResidual = concreteNew
        ? (prevFull ? mergeFixEntries(prevFull, newFull) : newFull)
        : (prevFull || newFull);
      const failPlaceholder = !concreteNew && !prevFull;
      s.reviewPending = {
        editVersion: s.editVersion,
        codeEditV: bv,
        verdictLine: v.verdictLine,
        fixSection: clipFixText(nextFix, 600),
        fixSectionFull: nextFix,
        ...(mergedResidual !== nextFix ? { prevFixFull: mergedResidual } : {}),
        ...(failPlaceholder ? { fixIsPlaceholder: true } : {}),
      };
      s.reviewFailCache = { key: subjectKey, codeEditV: bv };
      fb(
        `\n${TAG} ❌ 审查未通过，交付已阻断：必须修复项未处理。修改代码后重新标记全部完成将自动再审（第 ${s.reviewRounds + 1}/${MAX_REVIEW_ROUNDS} 轮）；` +
          `只改文档/配置不会解除阻断；确认接受残余风险则 echo "review-accepted: <原因>"。`
      );
    }
  } else {
    s.dualReviewed = true;
    s.dualReviewedAtCodeEditV = bv; // C1 修复：通过裁决绑定审查启动时版本，审查期间新编辑后重审
    s.reviewPending = null; noteGateStats({ reviewPasses: 1 }); // 审查通过结算计数（与 reviewRoundsTotal 配对算必修率）
    // 轮次按「连续失败链」计数：通过即闭环，后续交付重新从第 1 轮起算——
    // 不重置会让「历史上失败过 1 轮 + 本轮失败」直接撞 MAX_REVIEW_ROUNDS 上限放行。
    s.reviewRounds = 0;
    // F 修复：重审通过 → 失败计数清零（闭环完成，后续复杂交付重新起算）
    s.reviewFailedAtCodeEditV = 0;
    s.reviewFailedAtRound = 0;
    s.reviewFailedCount = 0;
    s.reviewLastOutcome = "pass"; // 终审必修①：PASS 终态与 failedAt 同点清（防陈旧等值误判「上次失败」）
    s.reviewFailCache = null;
    // 必修项①：仅 pass 写缓存（同素材复交付命中后只回显不重烧，防 reviewRounds 自增）
    s.reviewCache = { key: subjectKey, verdict };
    fb(`\n${TAG} ✅ 审查通过，闭环结束。`);
  }
}

async function settleReviewError(s, e, output, bindCodeEditV, expectedGen = null, root = projectRoot) {
  if (reviewStale(s, expectedGen)) return;
  const fb = (t) => reviewFeedback(TAG, output, t);
  const bv = typeof bindCodeEditV === "number" ? bindCodeEditV : (s.codeEditV ?? 0);
  console.error(TAG, "auto dual review failed:", e?.message ?? e);
  // ⑧：runDualReview 抛错且前轮有未确认修复的残余项 → 不能随 throw 丢失
  if (hasRealFixPending(s)) {
    const prevFix = pendingResidualText(s);
    const persisted = await persistResidualSafe(prevFix);
    if (reviewStale(s, expectedGen)) return;
    recordDegradation(s, `审查执行异常，前轮残余必须修复项未确认修复${persisted ? "（已沉淀项目记忆 Open Questions）" : "（沉淀失败，人工须记录）"}`, prevFix);
    s.reviewPending = null; // 已沉淀持久层，会话内状态清掉防二次入账
  } else {
    recordDegradation(s, "审查执行异常（本次按未审查交付）", String(e?.message ?? e).slice(0, 120));
  }
  // 终审建议项：与 inconclusive 路径同构「一次为限」——执行异常也置 dualReviewed，
  // 防同会话后续交付节点对同一素材反复重烧审查（隧道抖动重试的期望收益低于重复成本）。
  // F 修复：置位同时记失败版本，失败后有新代码编辑时交付节点可重审一次；
  // 连续 MAX_REVIEW_FAILURES 次 → 阻断到显式接受/人工补审（与 inconclusive 同口径）。
  s.dualReviewed = true;
  s.dualReviewedAtCodeEditV = bv; // C1 修复：fail-open 放行绑定审查启动时版本（语义一致）
  s.reviewFailedAtCodeEditV = bv;
  s.reviewFailedAtRound = s.reviewRounds;
  s.reviewFailedCount = (s.reviewFailedCount ?? 0) + 1;
  s.reviewLastOutcome = "fail"; // 终审必修①：执行异常终态与 inconclusive 同口径（两字段同点原子共写）
  if (s.reviewFailedCount >= MAX_REVIEW_FAILURES) {
    // 连续执行异常同样停止静默放行：阻断到显式接受或人工补审。
    if (!reviewStale(s, expectedGen)) await requireUnreviewedAcceptance(s, fb, bv, undefined, root);
    if (reviewStale(s, expectedGen)) return;
  }
}

// ── ⑦ 降级/放行审计账本（2026-09-24 审计闭环）──────────────────
// 会话内所有 fail-open / 显式放行事件记账（s.degradations），交付节点一次性回注。
// 动机：各通道放行时的回注散落在不同 todowrite 结果里，模型容易只见单条；
// 交付节点汇总一条「本次交付带了哪些降级」的完整清单，把「查了也看不见」变可见。
// 记账零成本（push 一行字符串），回注纯本地拼接，无任何模型调用——不拖慢交付。
const MAX_DEGRADATIONS = 40;
function recordDegradation(s, kind, detail) {
  try {
    if (!Array.isArray(s.degradations)) s.degradations = [];
    const entry = `${kind}: ${String(detail ?? "").slice(0, 200)}`;
    if (s.degradations.includes(entry)) return; // 同事件不重复记（幂等）
    s.degradations.push(entry);
    // 突发大超限时一次裁到位（splice），shift 逐个淘汰在批量记账场景会反复越界
    if (s.degradations.length > MAX_DEGRADATIONS) s.degradations.splice(0, s.degradations.length - MAX_DEGRADATIONS);
    // 持久计数挂在真实入账点之后（已去重）：verify-skipped / review-accepted 逃生门使用频次可观测
    noteGateStats({
      degradations: 1,
      verifySkips: kind.startsWith("验证显式跳过") ? 1 : 0,
      reviewAccepts: kind.startsWith("残余风险显式接受") || kind.startsWith("review-accepted") ? 1 : 0,
    });
  } catch { /* 记账失败静默 */ }
}

// 汇总（纯函数）：账本 → 交付回注文本；无降级返回 null（零噪音）
function degradationSummary(s) {
  const list = s?.degradations;
  if (!Array.isArray(list) || list.length === 0) return null;
  const uniq = [...new Set(list)];
  return `本次交付包含以下降级/放行（逐条已显式留痕，交付说明须如实引用）：\n${uniq.map((x) => `  - ${x}`).join("\n")}`;
}

// 回注并消费（一次性）：旧行为每次 todowrite 审计都重复回注同一批降级，
// 同一事件反复灌入上下文；改为首次交付汇总后清空账本，后续只报告新增降级。
function consumeDegradationSummary(s) {
  const summary = degradationSummary(s);
  if (!summary) return null;
  if (Array.isArray(s?.degradations)) s.degradations.length = 0;
  return summary;
}

// ── ⑥ 部署≠生效检测（2026-09-24 查漏补缺）──────────────────────
// 纯函数（经 _export 暴露离线回归）：磁盘当前插件源码指纹 vs 加载期指纹。
// 内容指纹而非 mtime：幂等重装（install 幂等跳过/touch）不误报；指纹不可得（任一侧
// 读失败/打包内联场景）→ 恒 false 静默关闭（fail-open，绝不因检测自身故障拦截交付）。
function staleDeployOf(diskFingerprint, loadedFingerprint) {
  if (!diskFingerprint || !loadedFingerprint) return false;
  return diskFingerprint !== loadedFingerprint;
}

// 交付节点入口（按会话节流——进程级单变量会让并发会话互相静默，终审建议项）：
// 过期 → stderr 告警 + 降级账本（升级人工重载），fail-open。
function probeStaleDeploy(s) {
  try {
    const now = Date.now();
    if (now - (s.lastStaleCheck ?? 0) < STALE_DEPLOY_CHECK_INTERVAL_MS) return; // 会话内节流
    s.lastStaleCheck = now;
    if (!selfFingerprint) return; // 自身指纹不可得 → 检测关闭
    let disk = null;
    try { disk = createHash("sha1").update(fs.readFileSync(fileURLToPath(import.meta.url), "utf8")).digest("hex"); } catch { return; }
    if (staleDeployOf(disk, selfFingerprint)) {
      console.error(`${TAG} 部署≠生效：磁盘插件代码已更新，但本进程仍执行旧逻辑——本次交付的检查口径可能过期，请重载 Kilo/VS Code 窗口后复核关键交付`);
      recordDegradation(s, "插件部署后未重载（⑥ 部署≠生效）", "运行中进程执行旧检查逻辑，交付口径可能过期——建议重载后复核");
    }
  } catch { /* 检测失败静默（fail-open） */ }
}

// ── 层 3 闭环（审查未通过 → 阻断交付，修复后自动再审，直到通过或升级人工）──
const MAX_REVIEW_ROUNDS = 2; // 自动审查轮次上限：超限放行并回注残余项（升级人工），防死循环烧钱
const MAX_REVIEW_FAILURES = 2; // inconclusive/执行异常连续失败上限：停止自动重审并阻断到显式接受/人工补审
// 2026-10-16 收紧：同 verify-skipped，只认 echo 动词位（防 rg/grep 字面量误获接受语义）
const REVIEW_ACCEPT_PAYLOAD_RE = /review-accepted\s*:/i;

function hasAcceptMarker(s) {
  return hasCurrentMarker(s, REVIEW_ACCEPT_PAYLOAD_RE, "ra");
}

// F 修复（2026-09-26 层 3 fail-open 永久免审闭环缺口）：
// inconclusive/执行异常路径直接置 dualReviewed=true → 同会话后续交付节点永远不再重审——
// 「失败一次 = 永久免审」违背「失败后修复重试」的闭环语义。正确口径：
//   失败时记下当时的 codeEditV（reviewFailedAtCodeEditV）与轮次，首次失败本次交付照常放行；
//   其后若有**新的代码编辑**，交付节点允许重审一次；连续 MAX_REVIEW_FAILURES 次失败
//   （每次都在新编辑后重试仍失败）→ 停止自动重审并阻断到 review-accepted/人工补审。
// 纯函数（经 _export 暴露离线回归）：true = 交付节点应重审。
function reviewRetryAllowed(s) {
  try {
    const s0 = s ?? {};
    // 起点从未失败过 → 不适用（由常规 !dualReviewed 触发口径覆盖）
    if (!s0.reviewFailedAtCodeEditV) return false;
    // 连续失败次数已达上限 → 停止自动重审；交付由 reviewPending 阻断，需 review-accepted/人工补审
    if ((s0.reviewFailedCount ?? 0) >= MAX_REVIEW_FAILURES) return false;
    // 失败后无新代码编辑 → 不重审（同一素材重烧期望收益为负，防抖）
    if ((s0.codeEditV ?? 0) <= (s0.reviewFailedAtCodeEditV ?? 0)) return false;
    return true;
  } catch {
    return false;
  }
}

// 手动 dual_review 进程内预算终态（dr-2026-12-21.1）：dual-review 手动工具返回
// budget_exhausted 后进入「停止模型自动复审」状态——仅当前代码版本有效（新代码编辑后
// 恢复原自动重审规则），窗口到期自动失效；解除出口仅人工复核或当前代码版本
// echo review-accepted（沿用 hasAcceptMarker）。状态只在该会话内存桶，不新增持久化。
function reviewBudgetActive(s, now = Date.now()) {
  try {
    const until = Number(s?.reviewBudgetUntil);
    if (!Number.isFinite(until) || until <= now) return false;
    return (s?.reviewBudgetCodeEditV ?? -1) === (s?.codeEditV ?? 0);
  } catch {
    return false;
  }
}

// 查漏补缺三轮（2026-10-27）：reviewEntryDue——交付节点自动审查的启动资格。
// 原 `(!dualReviewedFresh || reviewRetryAllowed(s))` 的 OR 存在旁路：连续失败达上限后
// 任何新代码编辑都会让 dualReviewedFresh 变 false，OR 左支直接放行重烧，
// reviewRetryAllowed 的 count 闸在该分支永远不被消费（对同一素材只有 fresh 短路防重烧），
// 「停止自动重审」在自动路径上从未生效。正确口径按「上一次审查如何收口」分流（纯函数）：
//   从未审查 / 上次 PASS 或 FAIL 轮次放行后又有新编辑 → 送审（C1：审查时点之后的新改动绝不静默跳审）；
//   上次以失败收口 → 重审资格全权交给 reviewRetryAllowed：count 达上限后连新编辑也不再
//     自动重烧，解锁只有 review-accepted（重置计数）或人工 dual_review 补审。
// 终审必修①（三轮复审）：终态判据用显式 reviewLastOutcome（"pass"/"fail"，settle 系列
// 单点原子写，与 dualReviewed/failedAt 同点）——不再依赖「failedAt 与豁免版本等值」的
// 隐式契约（任何只写其一的未来改动都会静默破坏 count 闸）。
// 缺标记时按等值回退（兼容手工构造的桶/离线测试），行为与显式标记一致；
// 「pass 且等值成立」在生产桶不可能出现（PASS 同点清 failedAt）——视为半写态/不变量
// 违例，保守按失败收口处理（走 count 闸：宁可多重审，不静默放行；反向审查裁定采纳）。
// FAIL 轮次上限放行与 inconclusive/异常收口都写 "fail"（放行≠通过）；普通 FAIL 裁决
// 未收口（pending 阻断交付）**不写** outcome——修复后由本函数 C1/未审分支送审重审，
// 若误写 "fail" 反而会把「修复→重审」闭环错误路由到 count 闸（旧失败计数误伤新闭环）。
function reviewEntryDue(s) {
  try {
    const s0 = s ?? {};
    if (reviewBudgetActive(s0)) return false;
    const fresh = !!s0.dualReviewed && (s0.codeEditV ?? 0) === (s0.dualReviewedAtCodeEditV ?? 0);
    if (!fresh) {
      const fV = s0.reviewFailedAtCodeEditV ?? 0;
      const eqFailed = fV > 0 && fV === (s0.dualReviewedAtCodeEditV ?? 0);
      const lastReviewFailed = s0.reviewLastOutcome === "fail" || eqFailed;
      if (!lastReviewFailed) return true;
    }
    return reviewRetryAllowed(s0);
  } catch {
    return false;
  }
}

// reviewPending 是否仍应阻断当前交付：普通 FAIL 裁决绑定 codeEditV——
// 只改文档/配置不会解除阻断，必须改代码触发新一轮审查，或显式 review-accepted。
// kind=unreviewed（连续失败达上限）例外：阻断**不随新代码编辑解除**——其重审资格已被
// reviewEntryDue 的 count 闸停止，若随版本放行会退化为「每次编辑静默未审交付」。
// 终审必修②（优先级与终态出口，与 FAIL 轮次达限放行不冲突）：
//   FAIL 轮次达 MAX_REVIEW_ROUNDS 放行 = 放行即终态（清 pending + 残余沉淀 + 账本留痕，
//   即使 reviewFailedCount 同时达上限也不置 unreviewed pending——出口就是放行本身）；
//   unreviewed pending 仅由 inconclusive/执行异常连续达 MAX_REVIEW_FAILURES 置位，
//   出口恰两条：echo review-accepted（bypass + 残余沉淀留痕）或人工 dual_review
//   （清 pending + 重置计数）；桶为会话内内存态（LRU 驱逐，不跨会话持久）——活跃会话
//   每次钩子访问都会刷新 LRU 位，驱逐只发生在长期非活跃会话上（其 pending 随会话
//   一并失效，不构成第三出口）；最坏情形 = 用户放弃本会话后续复杂交付，无零出口死锁。
// 旧/畸形记录缺 codeEditV 时 fail-closed（阻断），避免升级后静默放行。
function reviewPendingBlocks(s) {
  const p = s?.reviewPending;
  if (!p) return false;
  if (p.kind === "unreviewed") return true;
  if (p.kind === "review-budget") return reviewBudgetActive(s);
  if (typeof p.codeEditV !== "number") return true;
  return (s.codeEditV ?? 0) === p.codeEditV;
}

// F 修复：连续失败达上限时的持久层留痕（写法与 residualFixupLine 同构，走同一沉淀通道）。
// 幂等性由 insertUnderHeading 按 review_unreviewed_<date> 前缀提供——每日一条，reason 差异不重复追加。
function unreviewedMarkerLine(reason = "审查连续失败") {
  const date = new Date().toISOString().slice(0, 10);
  return `- review_unreviewed_${date} :: 本会话复杂交付${reason}未复审（层 3 待显式接受/人工补审）:: 建议对当日 diff 跑一次 dual_review 确认，或 review-accepted 留痕后交付`;
}

// F 修复：失败放行/阻断明细的概况前缀——显式判空（不用 `?? 0`：无记录与「第 0 轮」语义
// 不同，强转会篡改审计文本）；轮次显示为 1-based（reviewRounds 内部 0-based，复审审查项）。
// 类型强制（Number(...)）：容忍外部/序列化输入的字符串数字（如 "2"），非法值走判空分支。
function reviewFailPrefix(s) {
  const nRaw = Number(s?.reviewFailedCount);
  const rRaw = Number(s?.reviewFailedAtRound);
  const n = Number.isFinite(nRaw) && nRaw > 0 ? nRaw : 0;
  const round = Number.isFinite(rRaw) && rRaw >= 0 ? rRaw + 1 : null;
  return round === null ? `连续 ${n} 次失败；` : `连续 ${n} 次失败（最近一次在第 ${round} 轮）；`;
}

// ── B 修复：验收清单压缩锚点（2026-09-26）────────────────────────
// 痛点：验收清单只活在 s.lastTodos（内存）+ 首条 todo 文本里，上下文压缩后丢失——
// 模型继续干活却忘了「干到什么程度算完」，交付质量随压缩劣化。
// 方案：quality-gate 也注册 experimental.session.compacting 钩子，把未完成 todo
// 追加进 out.context（与 compaction-anchor 插件共存：对方已注入时**追加**而非覆盖，
// 双方都按自己的标记幂等，钩子顺序不可知也不互踩——2026-09-26 层 3 审查必须修复项 B）。
// 纯函数（经 _export 暴露离线回归）：todos → 锚点行数组；全完成/空 → []（零噪音）。
const TODO_ANCHOR_TAG = "验收清单（quality-gate 注入）";
// 幂等判定用唯一 ID（审查建议项：纯中文标记可被模型输出碰撞 → 误判已注入而跳过）
const TODO_ANCHOR_ID = "__KILO_QG_TODO_ANCHOR__";
function todoAnchorLines(todos) {
  try {
    const list = Array.isArray(todos) ? todos : [];
    if (list.length === 0) return [];
    const done = list.filter((t) => String(t?.status ?? "") === "completed").length;
    const undone = list
      .map((t) => String(t?.content ?? "").replace(/\s+/g, " ").trim())
      .filter((c, i) => c && String(list[i]?.status ?? "") !== "completed");
    if (undone.length === 0) return [];
    // 按码点截断 120（surrogate pair 劈裂 → 记忆/锚点乱码，Array.from 与 residualFixupLine 同口径）
    const clip = (s) => {
      const a = Array.from(s);
      return a.length > 120 ? a.slice(0, 120).join("") + "…" : s;
    };
    const lines = [
      `- ${TODO_ANCHOR_TAG} ${TODO_ANCHOR_ID}：任务进度 ${done}/${list.length}（压缩恢复后先对照自查再继续）：`,
      ...undone.slice(0, 15).map((c) => `  - [ ] ${clip(c)}`),
    ];
    if (undone.length > 15) lines.push(`  - （另有 ${undone.length - 15} 条未完成项未列出，见最近 todowrite）`);
    return lines;
  } catch {
    return [];
  }
}

// ── C 修复：漂移自检（2026-09-26）────────────────────────────────
// 痛点：验收清单立完，执行到后半段模型注意力已从清单滑走（方向漂移/镀金/漏项），
// 直到交付审查才发现 → 返工面∝全部工作量。中段低成本自检把漂移拦在半程。
// 纯函数（经 _export 暴露离线回归）：返回 true = 该提醒一次（桶内 driftChecked 保证只提醒一次）。
// 内聚 guard：done < total（全完成时不提醒——不依赖调用点的 !allDone，函数自洽可复用）。
function driftCheckDue(s) {
  try {
    const s0 = s ?? {};
    if (s0.driftChecked) return false;
    const todos = Array.isArray(s0.lastTodos) ? s0.lastTodos : [];
    if (todos.length < 2) return false; // 单条清单无「漂移」可言，不空提醒
    const done = todos.filter((t) => String(t?.status ?? "") === "completed").length;
    if (done >= todos.length) return false; // 全完成：交付节点接管，不重复提醒
    // 门槛：完成过半才提醒——太早=清单刚立还没执行方向无从漂移，纯噪音
    return done > 0 && done / todos.length >= 0.5;
  } catch {
    return false;
  }
}

// 裁决行排版清洗：只剥行首/行尾的 Markdown 修饰与状态符（标题/列表/引用标记、✅ 等、加粗星号、反引号、引号、句号），
// 绝不删正文内部字符——防止把「通*过」拼成「通过」。循环每个分支至少消费 1 字符保证收敛。
// 查漏补缺八轮（2026-12-22）扩展：①标签后允许加粗/反引号包裹（**结论**：通过）；②括号/圈号/中文
// 编号起首（（一）/（1）/①/一、）；③全角中括号/圆括号与冒号起首（【通过】/（通过）/：通过）；
// ④行尾补剥闭括号/闭中括号/冒号。负向同构（（不通过）【不通过】**结论**：不通过 等）仍经 failRe
// 原文+清洗双轨命中，不新增误 PASS 面。
function cleanVerdictHead(line) {
  let s = String(line ?? "").trim();
  for (;;) {
    const next = s
      .replace(/^(?:审查结论|最终结论|结论|判定|结果|裁决)(?:[*`]+)?\s*[:：]\s*/u, "")
      .replace(/^(?:#{1,6}\s*|\d{1,3}[.)、]\s+|[-•]\s*|（[0-9一二三四五六七八九十]{1,3}）|\([0-9一二三四五六七八九十]{1,3}\)|[①-⑩]|[一二三四五六七八九十]{1,3}[、.][ \t]*|[\s✅☑☐✔√✓\uFE0F`*"“”‘’「」>【】（）『』:：]|\*+)/u, "");
    if (next === s) break;
    s = next;
  }
  return stripTrailingCharClass(s, VERDICT_HEAD_TAIL_RE);
}

// 围栏代码块遮蔽：把 ```/~~~ 围栏块（含围栏行）替换为等长空白，保留换行与字符下标。
// 仅用于段标题/截段定位——模型在示例代码块里复述协议段名（## 裁决 / 通过 / 无）时不得劫持
// 真实段起点或截断真实必修项。全文被单个围栏包住（无围栏外协议段）时由调用方回退原文照旧解析。
function maskFencedCode(text) {
  const src = String(text ?? "");
  const lines = src.split("\n");
  let fence = null;
  const out = lines.map((line) => {
    const probe = line.replace(/\r$/, "").replace(/^[ \t]*(?:>[ \t]?)*/, "");
    const open = probe.match(/^(`{3,}|~{3,})/);
    if (fence) {
      if (open && open[1][0] === fence.ch && open[1].length >= fence.len
        && probe.slice(open[1].length).trim() === "") fence = null;
      return " ".repeat(line.length);
    }
    if (open && !(open[1][0] === "`" && probe.slice(open[1].length).includes("`"))) {
      fence = { ch: open[1][0], len: open[1].length };
      return " ".repeat(line.length);
    }
    return line;
  });
  return out.join("\n");
}

// 从裁决文本解析结论。fail = 裁决「不通过」或「必须修复项」段非空；
// inconclusive = 无「## 裁决」段 / 裁决未给出明确结论 / 通过时缺「必须修复项」段或段体全空，不阻断（fail-open）。
// 2026-12-11 查漏补缺：裁决段存在却既无「通过」也无「不通过」（且非选项回显）＝模型没给出
// 结论；或缺「## 必须修复项」段＝无法确认无残余——两者都不得静默判 PASS 并写通过缓存。
function parseReviewVerdict(text) {
  // 2026-12-23 查漏：先移除不可见格式符（\p{Cf}：零宽空格/连接符、软连字符、BOM 等），
  // 避免「不\u200B通过」类裁决被零宽字符拆开而落到未裁决 inconclusive（不得静默放过）。
  const t = String(text ?? "").replace(/\p{Cf}+/gu, "").replace(/[\u00A0\u3000]/g, " ");
  // 段落提取：以行首标题定位，截到下一段（H2 或已知协议 H3/H4）或附加 <details> 明细为止。
  // 必须锚定行首，防止 H3/H4 子标题或行内字面量截段/劫持起点。
  // 查漏补缺八轮（2026-12-22）：序言行内复述段名不再劫持起点；标题冒号后单行内容折算段首。
  // 查漏补缺九轮（2026-12-22）：支持缩进/引用标题（> ## 裁决），段体剥引用前缀；
  // 终点仅对已知协议段名放宽装饰前缀，未知缩进标题不截段。
  // 查漏补缺十轮（2026-12-22）：围栏代码块内模板不劫持真实段；纯列首真实标题优先于引用/缩进示例；
  // 支持多层引用、ATX 尾随闭 #；空必修段不再与「无」同判 PASS。
  // 查漏补缺十一轮（2026-12-22）：支持 H3 与括注后缀；H2 优先；纯（三选一）回显不占首行。
  // 查漏补缺十二轮（2026-12-22，终审残余修复）：支持 H4、段名内加粗（## **裁决**）与 emoji 前缀，
  // 归一 BOM/全角空格；围栏内必修段与围栏外裁决可同时解析（逐段回退原文，不再全局 masked 丢项）；
  // <details> 包裹必修项且段内无其他正文时保留明细，避免空段 inconclusive fail-open。
  // 查漏补缺十三轮（2026-12-23）：空段判定改「剥包裹壳后仍有真实条目行」口径——纯排版行（分隔线/
  // 星号/空列表标记）与空 <details>/<summary> 折叠块（含紧凑与跨行写法）一律视同空段 inconclusive
  // （此前 `---` 段体被当成已确认无残余静默 PASS，空折叠块则被当成真实必修项误判 FAIL）；注释内确有条目
  // 文本时剥壳后照常判 FAIL，不因「写在注释里」降级为 inconclusive（异源复审必修项闭环）。
  const masked = maskFencedCode(t);
  const H = "(?:(?:\\*\\*|__)[ \\t]*)?";
  const DECOR = "(?:[\\p{Extended_Pictographic}\\u2600-\\u27BF\\u2B00-\\u2BFF]\\uFE0F?[ \\t]*)*";
  const PROTOCOL = "(?:建议改进项|对质与覆盖|必须修复项|裁决)";
  const headingRe = (heading) => {
    const name = String(heading ?? "").replace(/^##\s*/, "");
    const escName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`^([ \\t]*)((?:>[ \\t]?)*)[ \\t]*${H}(#{2,4})[ \\t]*${H}${DECOR}${escName}(?:[ \\t]*(?:\\*\\*|__))?(?=[ \\t：:（(]|$)([^\\n]*)`, "gmu");
  };
  // <details> 附录起点统一口径：行首 <details 后随空白/换行/'/'/'>'，大小写不敏感（兼容 <details open>、<DETAILS>），
  // 不匹配 <details-foo>/<detailsfoo>；截段、附录前定位与多段统计三处共用，避免正则漂移。
  const detailsAppendixIndex = (source) => {
    const dm = /(?:^|\n)[ \t]*<details(?=[ \t\n/>])/i.exec(source);
    return dm ? dm.index + (dm[0].startsWith("\n") ? 1 : 0) : -1;
  };
  const bodyOfHeading = (m, source, includeDetailsWhenEmpty = false) => {
    const start = m.index + m[0].length;
    const plain = m[1] === "" && m[2] === "";
    const level = m[3].length;
    const knownPlain = (lvl) => `^${H}#{${lvl}}[ \\t]*${H}${DECOR}${PROTOCOL}(?=[ \\t：:（(]|$)`;
    const knownDeco = (lvl) => `^[ \\t]*(?:>[ \\t]?)*[ \\t]*${H}#{${lvl}}[ \\t]*${H}${DECOR}${PROTOCOL}(?=[ \\t：:（(]|$)`;
    const anyH2Plain = `^${H}##(?!#)`;
    const anyH2Deco = `^[ \\t]*(?:>[ \\t]?)*[ \\t]*${H}##(?!#)`;
    // 无缩进/无引用的真实段只认列首同/更高层 H2（H3/H4 模式另认列首已知协议同/更高层）为下一段，
    // 引用/缩进示例标题不截断真实段体；引用/缩进形态的整块输出才放宽已知协议段名的装饰形态作终点。
    const endSrc = !plain
      ? `${knownDeco(2)}|${knownDeco(3)}|${knownDeco(4)}|${anyH2Deco}`
      : level === 2
        ? anyH2Plain
        : level === 3
          ? `${knownPlain(3)}|${anyH2Plain}`
          : `${knownPlain(4)}|${knownPlain(3)}|${anyH2Plain}`;
    const end = source.slice(start).search(new RegExp(endSrc, "mu"));
    let after = t.slice(start, end < 0 ? t.length : start + end);
    if (m[2]) after = after.replace(/^[ \t]*(?:>[ \t]?)+/gm, "");
    const idx = detailsAppendixIndex(after);
    if (idx >= 0) {
      const before = after.slice(0, idx);
      // 必修段占位行（无/没有/- 无等）之后的 <details> 不能整块当旧模板丢弃：
      // 剥壳后 before 无真实条目时保留明细，由后续 isPlaceholderFix 统一判定；
      // 明细则真实条目（如越权退款）必须 fail-closed 判 FAIL。
      // 双审自带的「原始结论」附录由 dual-review 在 <details> 前加 H2 边界隔离，不依赖内容白名单。
      const hasSubstance = !isPlaceholderFix(before);
      if (hasSubstance || !includeDetailsWhenEmpty) after = before;
    }
    const inline = m[4].replace(/^[ \t]*[：:][ \t]*/, "").replace(/[ \t]+#+[ \t]*$/, "").trim();
    return ((inline ? inline + "\n" : "") + after).trim();
  };
  const sectionAfter = (heading, source, includeDetailsWhenEmpty = false) => {
    const re = headingRe(heading);
    const pick = (src) => {
      let plain2 = null;
      let plain3 = null;
      let plain4 = null;
      let deco2 = null;
      let deco3 = null;
      let deco4 = null;
      for (const m of src.matchAll(re)) {
        const level = m[3].length;
        if (m[1] === "" && m[2] === "") {
          if (level === 2) plain2 = m;
          else if (level === 3) plain3 = m;
          else plain4 = m;
        } else if (level === 2) {
          if (!deco2) deco2 = m;
        } else if (level === 3) {
          if (!deco3) deco3 = m;
        } else if (!deco4) {
          deco4 = m;
        }
      }
      return plain2 ?? plain3 ?? plain4 ?? deco2 ?? deco3 ?? deco4;
    };
    // <details> 之后是附加明细（可能引用旧裁决/模板）：段标题优先在其前定位，仅在前部无段时回退全文
    const detailsAt = detailsAppendixIndex(source);
    const m = pick(detailsAt >= 0 ? source.slice(0, detailsAt) : source) ?? (detailsAt >= 0 ? pick(source) : null);
    if (!m) return null;
    return bodyOfHeading(m, source, includeDetailsWhenEmpty);
  };
  const sectionsBeforeDetails = (heading, source, deco) => {
    const re = headingRe(heading);
    const detailsAt = detailsAppendixIndex(source);
    const src = detailsAt >= 0 ? source.slice(0, detailsAt) : source;
    const out = [];
    for (const m of src.matchAll(re)) {
      if ((m[1] !== "" || m[2] !== "") === deco) out.push(bodyOfHeading(m, source));
    }
    return out;
  };
  const sectionsFrom = (heading) => {
    const outside = sectionsBeforeDetails(heading, masked, false);
    const plain = outside.length > 0 ? outside : sectionsBeforeDetails(heading, t, false);
    if (plain.length > 0) return plain;
    // 无列首段、回退装饰段（deco2..4）时同样做重复段否决：避免纯引用块里先 > ## 裁决 通过 再
    // > ## 裁决 不通过 时因只统计列首段而漏判 FAIL、静默写通过缓存。
    const decoOutside = sectionsBeforeDetails(heading, masked, true);
    return decoOutside.length > 0 ? decoOutside : sectionsBeforeDetails(heading, t, true);
  };
  // 逐段回退：围栏内必修段 + 围栏外裁决时，masked 找不到必修段必须回退原文，不能全局改用 masked 丢项。
  const sectionFrom = (heading, includeDetailsWhenEmpty = false) =>
    sectionAfter(heading, masked, includeDetailsWhenEmpty) ?? sectionAfter(heading, t, includeDetailsWhenEmpty);
  const verdictSection = sectionFrom("## 裁决");
  const fixSectionRaw = sectionFrom("## 必须修复项", true);
  const fixSection = fixSectionRaw ?? "";
  // 空段判定与手动 FAIL 的占位判定统一走 isPlaceholderFix：避免「无必须修复项」「（无）」
  // 「N/A」「无需修改」等占位在自动路径被当成真实残余误判 FAIL。
  const mustFixEmpty = isPlaceholderFix(fixSection);
  // 只剥离真正同时含正/反选项的模板行；明确「不通过（三选一）」仍是有效否决。
  // 多行回显在剥离标题后若仍同时含正/反选项，同样按未裁决；只信首个非空行。
  // 否定/通过措辞补全（十八轮查漏）：不予以/不予/未予/未能通过、不/未同意、不赞同、
  // 未达到/未满足通过条件、不予/未予/不批准/认可/验收；「无需退回修改」等无否定词须先中和。
  const failRe = /(?:不|未|无法|不能|未能|未予|不予|不可)\s*(?:以\s*)?(?:予\s*|给予\s*)?(?:获得?\s*)?通过|(?:不|未)同意(?:通过)?|反对(?:通过)?|不赞同(?:通过)?|暂不(?:建议|予)?通过|不建议通过|(?:未|不)(?:能|可)?\s*(?:达到|达成|满足|符合|具备|达)\s*通过(?:的)?(?:条件|标准)|通过(?:的)?(?:条件|标准)?(?:不成立|不满足|未满足|不具备)|(?:不予|未予|不|未)\s*以?\s*(?:认可|验收|批准)|驳回|否决|退回(?:修改|重审)/;
  // 裸「无/没有」或仅「无（详见…）」不构成明确通过（裁决段未作结论须回落 undecided），
  // 只接受：明确通过；「无/没有+必须修复项」；或带已修复/无阻断/建议后续等上下文的「无/没有」。
  const passRe = /^(?:有条件\s*)?通过(?:\s|[。.;；，,：:!！（(—–-]|$)|^(?:无|没有)(?:必须修复(?:的)?(?:项|事项|内容|问题)|必修(?:项|内容))(?=$|[。.;；，,：:!！（(—–-])|^(?:无|没有)(?=$|[。.;；，,：:!！（(—–-])[\s\S]*(?:均已?修复|已(?:全部)?修复|全部修复|无阻断|没有问题|无问题|未发现[^\n]{0,20}问题|建议后续(?:优化|改进))/;
  const noReturnRe = /(?:无需(?:要)?|不需(?:要)?|不必|不要|不用)\s*退回(?:修改|重审)/g;
  const neutralizeNoReturn = (line) => String(line ?? "").replace(noReturnRe, "");
  const failGlobalRe = new RegExp(failRe.source, "g");
  const hasPassChoice = (line) => /通过/.test(line.replace(failGlobalRe, ""));
  const classifyVerdict = (section) => {
    const rawLines = (section ?? "").split(/\r?\n/).map(neutralizeNoReturn);
    const echoOptions = rawLines.some((line) => /三选一/.test(line));
    const residualLines = rawLines.filter((line) => {
      if (/^\s*三选一\s*[:：]?\s*$/.test(line)) return false;
      if (/^\s*[（(][^（）()]*三选一[^（）()]*[）)]\s*[。.:：]?\s*$/.test(line) && !failRe.test(line) && !hasPassChoice(line)) return false;
      return !(/三选一/.test(line) && failRe.test(line) && hasPassChoice(line));
    });
    const firstLine = residualLines.map((x) => x.trim()).find(Boolean) ?? "";
    const head = cleanVerdictHead(firstLine);
    const echoOnly = echoOptions && residualLines.some((line) => failRe.test(line)) && residualLines.some(hasPassChoice);
    const saysFail = !echoOnly && (failRe.test(firstLine) || failRe.test(head));
    const saysPass = !echoOnly && !saysFail && passRe.test(head);
    return { saysFail, saysPass, echoOnly, undecided: !saysPass && !saysFail };
  };
  const mainVerdict = classifyVerdict(verdictSection);
  const saysFail = mainVerdict.saysFail;
  const saysPass = mainVerdict.saysPass;
  // 裁决段存在但未给出明确通过/失败（包括纯模板回显）＝不可判，绝不能默认 PASS。
  const undecided = verdictSection !== null && mainVerdict.undecided;
  // 多份裁决/必修段（聚合结论后又复述旧裁决）时任一真实 FAIL 即 FAIL，避免后置 PASS 回显覆盖真裁决。
  const allVerdictSections = sectionsFrom("## 裁决");
  const failVerdictSec = allVerdictSections.find((sec) => classifyVerdict(sec).saysFail);
  const dupVerdictFail = allVerdictSections.length > 1 && failVerdictSec !== undefined;
  const allFixSections = sectionsFrom("## 必须修复项");
  const failFixSec = allFixSections.find((sec) => !isPlaceholderFix(sec));
  const dupFixFail = allFixSections.length > 1 && failFixSec !== undefined;
  const shownVerdict = dupVerdictFail && !saysFail && failVerdictSec !== undefined ? failVerdictSec : (verdictSection ?? "");
  const shownFix = dupFixFail && mustFixEmpty && failFixSec !== undefined ? failFixSec : fixSection;
  // 协议固定段序要求「必须修复项」段；缺段/标题下段体全空无法区分「无残余」与「模型省略」→ 按不可判处理
  const missingFixSection = fixSectionRaw === null;
  // 空段判定用「剥包裹壳后仍有真实条目行」口径（与 isPlaceholderFix 同源）：纯排版行（分隔线/星号/
  // 空列表标记）与空 <details>/<summary> 折叠块（含紧凑/跨行写法）都视同空段——否则只写分隔线的段体
  // 会被当成已确认无残余而静默 PASS，而空折叠块会被当成真实条目误判 FAIL。
  const blankFixSection = !missingFixSection && !hasFixSubstance(fixSection);
  return {
    fail: saysFail || !mustFixEmpty || dupVerdictFail || dupFixFail,
    inconclusive: mustFixEmpty && !dupVerdictFail && !dupFixFail && (verdictSection === null || undecided || (!saysFail && (missingFixSection || blankFixSection))),
    undecided,
    missingFixSection,
    verdictLine: clipCodePoints(shownVerdict, 100),
    fixSection: clipFixText(shownFix, 600),
    fixSectionFull: shownFix,
  };
}

// 查漏补缺二轮（2026-10-16）——同素材在途裁决消费后是否需要立刻重启下一轮：
// 已结算 FAIL 的裁决必须推进轮次闭环——todo 变更穿透 before 阻断的交付节点要像
// 旧同步流一样立即重审进位，而不是闲置一周期等下一次交付才补审。
// 只认裁决级 FAIL（runDualReview 成功返回但裁决不通过）；执行异常/inconclusive
// 维持 fail-open「一次为限」语义不重启。纯函数（经 _export 暴露离线回归）。
function consumedFailNeedsRerun(r) {
  try {
    if (!r?.ok) return false;
    const v = parseReviewVerdict(r.v);
    return !!v.fail && !v.inconclusive;
  } catch {
    return false;
  }
}

// 必修①（2026-10-16 二轮审查裁决）：已结算 FAIL 的重启进位加 MAX_REVIEW_ROUNDS 显式守卫——
// 「上界本地可审计」而非依赖链路涌现（每次重启的 settle 会使 reviewRounds+1，达上限走放行）。
// 轮次已达上限的消费不重启（落 idle 分支），杜绝任何绕上限重审循环的口径空间。
// 纯函数（经 _export 暴露离线回归）。
function shouldRestartAfterConsume(s, inflightKey, subjectKey, r, codeEditedSinceStart = false) {
  try {
    if (inflightKey == null || inflightKey !== subjectKey) return false;
    // 同素材未改代码 FAIL 不重烧：否则同一 FAIL 裁决在 todo 变更穿透时立即重启→
    // 新一轮又 FAIL→模型被同一旧项反复烧审（确定性不收敛）。只有审查启动后
    // 又出现新的代码编辑（codeEditV 前进）才值得立即重审。
    if (codeEditedSinceStart !== true) return false;
    // 二轮复审建议项：rounds 非有限数（NaN 等）→ 保守不重启（NaN>=MAX 恒假会绕守卫）
    const rounds = Number(s?.reviewRounds);
    if (!Number.isFinite(rounds) || rounds >= MAX_REVIEW_ROUNDS) return false;
    return consumedFailNeedsRerun(r);
  } catch {
    return false;
  }
}

// 必修②（2026-10-16 二轮审查裁决）：在途审查硬死线看门狗——reviewPromise 理论上可能永不结算
// （上游挂死超出内部超时/settle 自身异常路径外的空隙），指针永久非空会让后续所有交付动作
// 780s 等待超时后跳过 → 审查全量停摆且无自愈。超硬死线：强制清指针 + 递增 gen（晚到结算
// 被世代校验作废）+ 账本留痕，恢复重启资格（代价是病理场景下有界双烧，优于永久停摆）。
// 纯副作用函数（经 _export 暴露离线回归）：true = 本次收割了一个超期在途。
const REVIEW_INFLIGHT_TTL_MS = 900000; // 15min：最坏审查 = 扇出 timeoutMs + 聚合预留（≤240s）+ 90s 保底（现配置 630s）+ 结算带宽之上的宽裕余量
function reapStaleInflight(s) {
  try {
    const ref = s?.reviewInFlight;
    if (!ref) return false;
    // 二轮复审必修③：startedAt 缺失/非法 = 指针损坏，按异常立即强收（原 ?? Date.now()
    // 会得 age=0 永不收割——看门狗对「指针损坏」这一目标病理失效）
    const st = ref.startedAt;
    const age = typeof st === "number" && Number.isFinite(st) && st > 0 ? Date.now() - st : Infinity;
    if (age <= REVIEW_INFLIGHT_TTL_MS) return false;
    // 已知取舍：runDualReview 内部已由 askWithDeadline 对每次上游请求 abort；本函数仍
    // 不取消整个 runDualReview promise——晚到结算被下方世代校验作废、不污染状态；
    // 病理挂死场景按 TTL 节奏有界重试（15min/次），属自愈语义的代价而非资源泄漏。
    s.reviewGen = (s.reviewGen ?? 0) + 1; // 晚到结算作废（世代先于旧结算生效）
    s.reviewInFlight = null;
    recordDegradation(s, "在途审查超硬死线（15min）强收指针并恢复重启资格", `在途 ${Number.isFinite(age) ? `${Math.round(age / 1000)}s` : "指针无有效时间戳"}未结算——按上游挂死处置，晚到结算被世代作废`);
    return true;
  } catch {
    return false;
  }
}

// 同一审查的 before/after/启动入口共享一个 780s 绝对截止，不各自重算一段完整等待。
const REVIEW_WAIT_MS = 780000;
function reviewWaitRemainingMs(ref, now = Date.now()) {
  const started = Number(ref?.startedAt);
  const explicit = Number(ref?.deadlineAt);
  const fallback = Number.isFinite(started) && started > 0 ? started + REVIEW_WAIT_MS : now;
  const deadline = Number.isFinite(explicit) && explicit > 0 ? explicit : fallback;
  return Math.max(0, Math.min(REVIEW_WAIT_MS, deadline - now));
}

// 永不 reject：结果对象同时覆盖正常裁决、执行异常与共享墙钟超时；到底层 promise 只等待一次。
async function waitForReview(ref) {
  const left = reviewWaitRemainingMs(ref);
  let timer = null;
  try {
    return await Promise.race([
      Promise.resolve(ref?.promise).then(
        (r) => ({ settled: true, result: r ?? null }),
        (e) => ({ settled: true, result: { ok: false, e } }),
      ),
      new Promise((resolve) => {
        // 不 unref：CLI/离线宿主若只剩这一个等待句柄，unref 会让进程以 unsettled await 退出，
        // 把“超时未决”误变成进程提前结束；正常裁决会 clearTimeout，不增加常驻句柄。
        timer = setTimeout(() => resolve({ settled: false, result: null }), left);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function codeEditsOf(s) {
  // 层 2/层 3 交付口径只数 verify-tracked 代码文件（排除系统临时目录探针）：
  // 否则 Temp-only 会话 codeEditV=0 但 codeEdits.length>0，todowrite 全完成时被层 2 误拦
  // （P0-1 实测根因之一）。审查 diff 素材本身走 s.edited + inRepo，不受影响。
  return [...(s?.edited ?? [])].filter(isVerifyTrackedFile);
}

// 层0 未建验收清单提醒触发条件（2026-12-27 B3 收窄）：仅在主会话有代码文件编辑时触发。
// 纯文档/非代码文件编辑（README/.md 等 isCodeFile=false）与仅委派（含只读 explore 子代理）
// 不触发；有代码编辑仍每会话最多催一次（noListNudged 语义不变）。
// 已知残余（MoA 2026-12-27 裁定接受）：代码改动全部由子代理完成且主会话 s.edited 无代码
// 文件时不触发——s.delegated 只记委派文本无文件证据，且按契约不作门禁依据。
function noListEligibleOf(s, ownLen) {
  const ownCount = typeof ownLen === "number" ? ownLen : (Array.isArray(s?.lastTodos) ? s.lastTodos.length : 0);
  return ownCount === 0 && codeEditsOf(s).length > 0 && !s?.noListNudged;
}

// ── 层 2 dist 新鲜度（待办④：推广 install.ps1 的检查到交付节点）────────────
// 会话编辑过 provider/<pkg>/src × dist/index.js 不比 src 新 → 测试跑的是旧行为
// （即使 exit 0 也是假信心），install -Check 还会拦下发。交付节点先行拦下要求重建。
// 只比「会话编辑过的文件」：git checkout/touch 等非会话变更属 install -Check 职责，不归层 2。
function providerEditsOf(editedPaths) {
  const m = new Map(); // pkg → 该包 src 下被编辑文件的相对路径列表
  for (const p of editedPaths ?? []) {
    const hit = String(p).match(/(?:^|[\\/])provider[\\/]([^\\/]+)[\\/]src[\\/](.+)/i);
    const pkg = hit?.[1];
    if (!pkg || pkg === "." || pkg === "..") continue; // 点段逃逸防护
    if (!m.has(pkg)) m.set(pkg, []);
    m.get(pkg).push(hit[2]);
  }
  return m;
}

// 产物入口硬编码 dist/index.js：本仓唯一自研 provider（hx-failover）的 build 产物即此，
// 从 package.json main/exports 动态解析属过度工程——出现第二个 provider 时再泛化。
// 口径 = 内容指纹优先（2026-10-01 改造，与 install.ps1 0e5beb0 同源；替代原纯 mtime）：
// git checkout/还原会把 src 与 dist 的 mtime 同步（install.ps1 当年换口径的实证根因），
// 原 mtime 比对在「编辑过 src 后经 git 操作」的交付上会假报新鲜——dab55da 实证：src 改了
// 未重建 dist，交付节点层 2 未拦，运行旧 dist 四天后才由 install -Check 指纹比对捕获。
// build.mjs 在 dist 首行嵌入 src/index.js 的 sha256，指纹比对不依赖文件系统时间。
// src 内非 index.js 的编辑：多入口会被 build.mjs 断言 fail-fast 拦截，未重建窗口期
// 用 mtime 兜底（>= 原口径）；无有效指纹的 dist 整体回落 mtime 口径（与旧行为一致）。
function distStaleOf(root, pkg, srcFiles) {
  try {
    const pkgDir = path.join(root, "provider", pkg);
    const dist = path.join(pkgDir, "dist", "index.js");
    if (!fs.existsSync(dist)) {
      // 编辑过 src 而 dist 不存在 = 从未构建，恰是要拦的假信心场景（非 fail-open）
      return { stale: true, missing: true, fingerprint: "absent" };
    }
    const distMtime = fs.statSync(dist).mtimeMs;
    let newestEdit = -Infinity;
    let nonIndexEdit = -Infinity; // index.js 的变更由指纹锚定，mtime 兜底只看其余 src 编辑
    for (const rel of srcFiles ?? []) {
      const full = path.join(pkgDir, "src", rel);
      if (!fs.existsSync(full)) continue; // 编辑后被删除/重命名：跳过，无 mtime 可比
      const mt = fs.statSync(full).mtimeMs;
      newestEdit = Math.max(newestEdit, mt);
      if (String(rel).replace(/\\/g, "/") !== "index.js") nonIndexEdit = Math.max(nonIndexEdit, mt);
    }
    const srcIndex = path.join(pkgDir, "src", "index.js");
    if (fs.existsSync(srcIndex)) {
      // 严格整行匹配（与 install.ps1 同口径）：BOM/CR/旧版无指纹产物归入 absent 类
      const lines = fs.readFileSync(dist, "utf8").replace(/^\uFEFF/, "").split("\n");
      const banner = lines[0].replace(/\r$/, "");
      const m = banner.match(/^\/\/\s*kilo-build:\s*src-sha256=([0-9a-f]{64})$/);
      if (m) {
        // 指纹口径必须与 build.mjs / install.sh / install.ps1 一致：剥离 CR 后再哈希
        // （仓库 blob 是 LF，Windows 工作区因 core.autocrlf=true 是 CRLF——不归一化
        // 就会在 macOS/Linux 上把「行尾差异」误判成「src 已改未重建」，误拦交付）。
        const srcHash = createHash("sha256")
          .update(fs.readFileSync(srcIndex).filter((b) => b !== 0x0d))
          .digest("hex");
        if (m[1] !== srcHash) return { stale: true, missing: false, fingerprint: "mismatch" };
        // src 指纹只证明「源没变」；第 2 行构建器版本证明「用的同一 esbuild」（build.mjs 追加）。
        // 缺第 2 行 / unknown / 本地版本不可读一律返回 null 维持原判（fail-open），兼容旧产物。
        const builder = builderMismatchOf(lines, pkgDir);
        if (builder) return { stale: true, missing: false, fingerprint: "builder", builder };
        return { stale: nonIndexEdit >= distMtime, missing: false, fingerprint: "match" };
      }
    }
    // 无指纹/无 src/index.js：回落 mtime 全量口径（>= 防亚秒精度漏拦；病态时间戳由 verify-skipped 兜底）
    return { stale: newestEdit >= distMtime, missing: false, fingerprint: "absent" };
  } catch (e) {
    console.error(TAG, "distStaleOf 探测失败（fail-open 放行）：", e?.message ?? e);
    return { stale: false, missing: false, fingerprint: "error", error: String(e?.message ?? e).slice(0, 120) }; // fs 异常 fail-open 但必留日志，不静默
  }
}

// 构建器版本一致性（纯函数，离线可测）：dist 第 2 行 `// kilo-build: esbuild=<ver>` vs 本地
// 按模块解析（createRequire，兼容 hoist 到仓库根 node_modules）的 esbuild 版本。
// 返回 null = 无差异或无法判定（不拦）；返回 { recorded, local } = 明确不一致（判 stale）。
function builderMismatchOf(distLines, pkgDir) {
  try {
    const second = String(distLines?.[1] ?? "").replace(/\r$/, "");
    const m = second.match(/^\/\/\s*kilo-build:\s*esbuild=([^\s]+)\s*$/);
    if (!m) return null;
    const recorded = m[1];
    if (!recorded || recorded === "unknown") return null;
    const local = localEsbuildVersionOf(pkgDir);
    if (!local || local === "unknown") return null;
    return recorded === local ? null : { recorded, local };
  } catch {
    return null; // 探测自身异常绝不拦交付（fail-open）
  }
}

function localEsbuildVersionOf(pkgDir) {
  try {
    const req = createRequire(path.join(String(pkgDir), "package.json"));
    const pkgJson = req.resolve("esbuild/package.json");
    const v = JSON.parse(fs.readFileSync(pkgJson, "utf8"))?.version;
    return typeof v === "string" && v ? v : null;
  } catch {
    return null;
  }
}

// ── 门禁指标持久化计数（2026-12-24，供 scripts/kilo-metrics.mjs 只读聚合）──────────────
// 之前审查轮次、降级/逃生门事件只在会话内存桶 s 内（进程退出即丢），效率调参无数据。
// 仅挂在「已有副作用点」（recordDegradation 真实入账后、settleReviewOutcome 轮次自增后），
// 不给 hasSkipMarker/hasAcceptMarker 等纯谓词加副作用；单次写一个小 JSON（tmp+rename 原子替换），
// 全程 fail-open 绝不抛错、绝不阻断门禁。测试隔离：KILO_GATE_STATS_FILE 注入临时路径
// （test-quality-gate.mjs 顶部已统一指向临时目录，绝不写真实 DATA_DIR）。
const GATE_STATS_VERSION = 1;
function gateStatsPath(env = process.env, dataDir = DATA_DIR) {
  // 无 env 覆盖且 dataDir 为空时返回 ""（绝不拼出相对 cwd 的 "memory/gate-stats.json"），
  // 由调用方用 !file 判定跳过；fileOverride 注入路径不受 DATA_DIR 影响。
  return env.KILO_GATE_STATS_FILE || (dataDir ? path.join(dataDir, "memory", "gate-stats.json") : "");
}
// 增量落盘 exit 缺失遥测：只累加尚未落盘的增量，s 侧游标先推进（noteGateStats 内部全 fail-open，
// 写失败只丢本次观测样本，绝不抛错也不重复刷写）。
function flushExitTelemetry(s) {
  if (!s || typeof s !== "object") return;
  const cmdDelta = Math.max(0, (s.cmdCount ?? 0) - (s.cmdStatsFlushed ?? 0));
  const exitDelta = Math.max(0, (s.exitUnknownCount ?? 0) - (s.exitStatsFlushed ?? 0));
  if (cmdDelta <= 0 && exitDelta <= 0) return;
  s.cmdStatsFlushed = s.cmdCount ?? 0;
  s.exitStatsFlushed = s.exitUnknownCount ?? 0;
  noteGateStats({ bashCommands: cmdDelta, exitUnknown: exitDelta });
}

function noteGateStats(delta, fileOverride) {
  try {
    const file = fileOverride || gateStatsPath();
    if (!file) return;
    let prev: Record<string, any> = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) prev = parsed;
    } catch { /* 不存在或坏 JSON → 视为空 */ }
    const num = (v) => (Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
    const next = {
      version: GATE_STATS_VERSION,
      degradations: num(prev.degradations) + num(delta?.degradations),
      verifySkips: num(prev.verifySkips) + num(delta?.verifySkips),
      reviewAccepts: num(prev.reviewAccepts) + num(delta?.reviewAccepts), reviewPasses: num(prev.reviewPasses) + num(delta?.reviewPasses),
      reviewRoundsTotal: num(prev.reviewRoundsTotal) + num(delta?.reviewRoundsTotal),
      reviewRoundMax: Math.max(num(prev.reviewRoundMax), num(delta?.reviewRoundMax)),
      bashCommands: num(prev.bashCommands) + num(delta?.bashCommands),
      exitUnknown: num(prev.exitUnknown) + num(delta?.exitUnknown),
      updatedAt: new Date().toISOString(),
    };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(next), "utf8");
      fs.renameSync(tmp, file);
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch { /* 临时文件清理失败不阻断 */ }
    }
  } catch { /* 统计失败静默（fail-open） */ }
}

// 层 3 触发口径（before/after 钩子共用，防两处漂移）：
// 高风险文件命中即触发（文件数无关）；普通改动须 ≥8 个**代码文件**（≥3 已上调至 ≥8，避免中型多文件修复反复同步多模型审查拖慢交付）。
// 2026-10-07 口径切换（用户预授权）：计数从 s.edited（全部编辑文件，含文档）改为 codeEdits
// （仅代码文件）——「1 代码 + 2 文档」不再触发，文档不计入触发面。
// 阈值沿革：≥3（全文件）→≥5（全文件，48h 遥测 22 次审查累计墙钟 35min，2026-09-22）
// →回调 ≥3（全文件，同日用户决策：人工复检返工成本高于单次自动审查，质量优先）
// →≥3（codeEdits，2026-10-07 用户指示嫌频时改按代码文件计数而非再调数字）。
// →≥8（codeEdits，2026-12-25：3~7 文件中型修复的四模型同步审查墙钟与直连 token 成本高于收益；highRisk 仍必审）。
// 纯文档会话不烧审查费（层 2 同样豁免文档，口径对齐）；三档风险分类（2026-12-30）：explore=无代码编辑/高风险，routine=1..7 普通代码文件（层 2 定向验证），critical=高风险（含本仓门禁自身关键路径）或 ≥8 代码文件（层 2 + 自动异源审查）。
function riskTierOf(s, codeEdits) { const hr = s?.highRisk?.size ?? 0; return hr > 0 ? "critical" : !(codeEdits?.length ?? 0) ? "explore" : (codeEdits?.length ?? 0) >= 8 ? "critical" : "routine"; }
function isComplexDelivery(s, codeEdits) { return riskTierOf(s, codeEdits) === "critical"; }

// ── todo 证据核对（层 1）──────────────────────────────────────
// 停用词：todo 文本里的动词虚词，提取实义 token 用于与证据串匹配
const STOPWORDS = new Set(
  ("实现 完成 添加 编写 更新 修复 运行 执行 集成 创建 新建 增加 删除 移除 支持 处理 优化 重构 " +
    "检查 确认 验证 确保 生成 输出 补充 修改 调整 发布 部署 配置 注册 登记 " +
    "the a an of for and or to in on with by is are be done all some").split(/\s+/)
);

// QG/压缩插件注入的锚点标记（__KILO_QG_TODO_ANCHOR__ / __KILO_COMPACT_ANCHOR__ 等）不是用户语义：
// 锚点自带 ASCII 字母会让下方「纯中文 todo 跳过审计」的 fail-open 失效，锚点 token 又永远不在证据池，
// 于是每条带锚点的中文 todo 一标完成就误报「未发现执行痕迹」（2026-12-29 真实钩子实证）。
// 核对前先剥离：ASCII 判定与关键词提取都用剥离后的文本（suspicious 仍回显原文，便于人工定位）。
// 白名单只含本仓实际注入的两个锚点 ID（TODO_ANCHOR_ID / compaction-anchor 的 ANCHOR_ID）：
// 通配会让 agent 自写 `__KILO_X__` 包裹 ASCII 关键词把 todo 伪装成「纯中文」以扩大 fail-open（层 3 红队项）。
const QG_ANCHOR_IDS = ["__KILO_QG_TODO_ANCHOR__", "__KILO_COMPACT_ANCHOR__"];
const QG_ANCHOR_RE = new RegExp(QG_ANCHOR_IDS.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
function stripAnchors(text) {
  return String(text ?? "").replace(QG_ANCHOR_RE, " ");
}

function keywordsOf(text) {
  return String(text ?? "")
    .toLowerCase()
    .split(/[^\w\u4e00-\u9fff.-]+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t) && !/^\d+$/.test(t));
}

function evidencePool(s) {
  return [...(s?.commands ?? []).map(cmdText), ...(s?.reads ?? []), ...(s?.edited ?? [])].join("\n").toLowerCase();
}

function auditTodos(prev, next, pool) {
  const prevDone = new Set(
    (Array.isArray(prev) ? prev : []).filter((t) => t?.status === "completed").map((t) => t?.content ?? "")
  );
  const suspicious = [];
  const nowDone = (Array.isArray(next) ? next : []).filter((t) => t?.status === "completed");
  for (const t of nowDone) {
    const content = String(t?.content ?? "");
    if (!content || prevDone.has(content)) continue; // 之前就完成的，不在本次核对范围
    const bare = stripAnchors(content); // 锚点不算语义：ASCII 判定与抽词都用剥离后的文本
    // 纯中文 todo：连续 CJK 无法可靠拆词，整串几乎不可能命中证据池，
    // 逐条审计只会系统性误报——跳过（fail-open，与设计意图一致）
    if (!/[A-Za-z0-9]/.test(bare)) continue;
    const kws = keywordsOf(bare);
    if (kws.length === 0) continue;
    const hit = kws.some((k) => pool.includes(k));
    if (!hit) suspicious.push(content.slice(0, 120));
  }
  return suspicious;
}

// ── 编辑后静态检查（附加层）───────────────────────────────────
function runCmd(cmd, args, timeoutMs, cwd) {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: timeoutMs, cwd, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout, stderr) => resolve({ err, out: `${stdout ?? ""}${stderr ?? ""}` }));
    } catch (e) {
      resolve({ err: e, out: "" });
    }
  });
}

// 诊断工具「真失败」判定（纯函数，经 _export 离线回归）：tsc/eslint/ruff 的 exit 1 =
// 检出问题（正常诊断产出，绝非工具异常）；exit 2 = 配置/内部错误；非数字 code
// （超时被杀/ENOENT/信号）= 真失败。只有真失败才记降级账本——否则每个有真实
// lint/类型错误的文件都记一条「工具运行失败」，污染审计账本（狼来了效应，
// 2026-09-26 层 3 审查对 eslint 的必须修复项，此处统一三工具口径）。
// ⚠️ 策略锚定：本插件约定「exit 1 一律视为诊断产出」——含 eslint --max-warnings=N 触发
// 的 exit 1（warn 超阈值在门禁语义里仍是「有诊断待处理」，不属工具异常）。改此约定需
// 同步改 test-quality-gate.mjs 的策略断言（防漂移）。
// ⚠️ 信号场景：Node 子进程被信号终止时 err.code === null（signal 非空），typeof !== "number"
// 走 true 判失败——正确，勿"优化"成 code > 1（null > 1 为 false 会漏判）。
// tsc 5.x 语义类型错误实测返回 exit 2 且输出 `(行,列): error TSxxxx`（TS 5.9.3 实证）；未传 out 时保持 exit 2 判失败兼容；
// 传 out 时 exit 2 有真实行列诊断即算产出，纯配置/未知选项报错（如 TS5023）或空输出崩溃仍判运行失败。
function diagRunFailureOf(err, out) {
  if (!err) return false;
  if (typeof err.code !== "number") return true;
  if (err.code === 0 || err.code === 1) return false;
  if (err.code === 2 && out !== undefined) return !/\(\d+,\d+\):\s*error TS\d+/.test(String(out));
  return true;
}

// 委派痕迹登记（C 修复支撑）：task/agent_manager 的调用参数不落入 commands/reads/edited，
// 需独立登记。用专用 s.delegated 数组（不复用 reads）——避免用户文件路径 `delegate: ...`
// 伪造痕迹；tool 名统一小写归一，覆盖 Task/Agent_Manager 等大小写变体。
// ⚠️ s.delegated 仅供「高风险越级提醒」判定使用，**严禁作为阻断/门禁决策依据**——它是
// 基于工具名的启发式痕迹，漏报已按 fail-safe 方向取舍（见 isDelegateCall）。
// ⚠️ 只认显式委派工具名白名单（DELEGATE_TOOLS），**绝不以 `subagent_type` 参数存在即判委派**——
// 普通/自定义工具恰带同名参数会被误判为委派，从而错误抑制高风险提醒（2026-09-26 层 3 复审
// 必须修复项）。白名单外的工具（含未来别名）一律不登记：漏登记只多一条咨询性提醒（fail-safe
// 方向），误登记则静默吞掉提醒（fail-open 反方向），两害相权取漏报。
// 维护：新增委派类工具须同步此白名单（fail-safe 取舍的前提是全量登记已知委派名）。
const DELEGATE_TOOLS = new Set(["task", "agent_manager"]);
function isDelegateCall(tool) {
  return DELEGATE_TOOLS.has(String(tool ?? "").trim().toLowerCase());
}

// npx 工具调用解析（2026-12-25 查漏 B2）：Windows 下 execFile("npx") ENOENT/EINVAL
// （npx 是 .cmd，Node 不允许无 shell 直启 .cmd）导致 tsc/eslint 静态检查恒零覆盖。
// 优先用项目 node_modules 的 JS 入口 + process.execPath 直跑（无 shell、无网络）；
// 找不到才回退 npx（Windows 经 cmd.exe /d /s /c）。
const NPX_LOCAL_ENTRY = { tsc: ["typescript", "bin/tsc"], eslint: ["eslint", "bin/eslint.js"] };
function npxInvocation(args, cwd, fallbackRoot = cwd) {
  const list = Array.isArray(args) ? args : [];
  const tool = String(list[0] ?? "");
  const entry = NPX_LOCAL_ENTRY[tool];
  if (entry) {
    for (const base of [cwd, fallbackRoot]) {
      if (!base) continue;
      const script = path.join(base, "node_modules", entry[0], entry[1]);
      try {
        if (fs.existsSync(script)) return { cmd: process.execPath, args: [script, ...list.slice(1)], local: true };
      } catch { /* 继续下一候选 */ }
    }
  }
  if (process.platform === "win32") {
    const line = ["npx", ...list].map((a) => (/[\s"]/.test(String(a)) ? `"${String(a).replace(/"/g, '""')}"` : String(a))).join(" ");
    return { cmd: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", line], local: false };
  }
  return { cmd: "npx", args: [...list], local: false };
}
function runNpx(args, timeoutMs, cwd, fallbackRoot = cwd) {
  const inv = npxInvocation(args, cwd, fallbackRoot);
  return runCmd(inv.cmd, inv.args, timeoutMs, cwd);
}

// 工具可用性一次性探测：缺失/离线环境永久跳过，不再每轮编辑烧满超时
async function probeTool(name, root = projectRoot) {
  const key = stateKeyOf(`probe:${name}`, root);
  if (name !== "tsc" && probeByRoot.has(key)) return probeByRoot.get(key); // tsc 纯本地 fs 探测零开销不缓存，后补依赖立即恢复
  // tsc 只用项目本地 node_modules 入口直跑（不回落 npx，杜绝离线探测触发联网安装）；
  // 先按 tsDir 向上 8 级找本地 tsc，找不到立即判不可用。
  const { err } = name === "tsc"
    ? (localTscScript(root) ? { err: null } : { err: { code: "NO_LOCAL_TSC" } })
    : name === "eslint" ? await runNpx([name, "--version"], 8_000, root, root) : await runCmd(name, ["--version"], 8_000, root);
  const ok = !err;
  if (name !== "tsc") probeByRoot.set(key, ok);
  if (!ok) console.error(`${TAG} ${name} 不可用（本地入口探测失败），静态检查跳过该工具`);
  return ok;
}

function tsconfigMtimeOf(dir) {
  try {
    const p = path.join(dir, "tsconfig.json");
    if (!fs.existsSync(p)) return null;
    return fs.statSync(p).mtimeMs;
  } catch {
    return null;
  }
}

// eslint 配置探测（修复 G）：检测目录是否存在 eslint 配置文件。
// 进程级缓存（按 canonical dir，与 probe 同构）——**只缓存 true**（审查建议项）：
// false 不缓存——JS 项目中途新增 eslint 配置是常见流（装依赖带配置进来），
// 缓存 false 会让本会话后续 JS 编辑永远无诊断；true 后删配置是罕见误操作，
// 缓存 true 只导致多跑一次 eslint（无配置目录跑 eslint 会自身报错入降级账本，可见）。
// 全 try-catch fail-open，拿不到即返回 false（不跑诊断）。
const ESLINT_CONFIG_FILES = [
  ".eslintrc.js", ".eslintrc.cjs", ".eslintrc.json", ".eslintrc.yml", ".eslintrc",
  "eslint.config.js", "eslint.config.mjs", "eslint.config.cjs",
];
function eslintConfigIn(dir) {
  try {
    const d = String(dir ?? "");
    if (!d) return false;
    let key = d;
    try { key = fs.realpathSync.native(d); } catch { /* 保留原路径作 key */ }
    if (eslintConfigCache.get(key) === true) return true; // 只缓存 true（false 每次重探）
    let found = false;
    for (const name of ESLINT_CONFIG_FILES) {
      try {
        if (fs.existsSync(path.join(d, name))) { found = true; break; }
      } catch { /* 单文件探测失败继续下一个 */ }
    }
    if (found) eslintConfigCache.set(key, true);
    return found;
  } catch {
    return false;
  }
}

function fileMtime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

// 本地 tsc 直跑（Node ≥22 二进制优先）+ 单飞共享 + 会话级增量隔离：
// 只找项目本地 node_modules/typescript/bin/tsc（向上最多 8 级），绝不回落 npx（防联网下载）。
function localTscScript(fromDir) {
  let d = path.resolve(String(fromDir || projectRoot));
  for (let i = 0; i < 8; i++) {
    try {
      const p = path.join(d, "node_modules", "typescript", "bin", "tsc");
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch { }
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return null;
}
let node22BinCache = "";
function node22Bin() {
  if (node22BinCache) return node22BinCache;
  if (Number(String(process.versions.node).split(".")[0]) >= 22) return (node22BinCache = process.execPath);
  const cands = [process.env.KILO_TEST_NODE, path.join(process.env.LOCALAPPDATA || path.join(homedir(), "AppData", "Local"), "hermes", "node", process.platform === "win32" ? "node.exe" : "node")];
  for (const c of cands) { try { if (c && path.isAbsolute(c) && fs.existsSync(c)) return (node22BinCache = c); } catch { } }
  return (node22BinCache = process.execPath);
}
const tscCacheFiles = []; // 本会话进程创建的 tsbuildinfo FIFO，上限 32 个防数据目录无控增长
function tsbuildInfoFor(dir, sid = "") {
  const key = `${stateKeyOf("tsbuildinfo", dir)}@${String(sid || "default")}`;
  if (tsbuildInfoPathByRoot.has(key)) return tsbuildInfoPathByRoot.get(key);
  let p = "";
  try {
    const h = createHash("sha1").update(`${fs.realpathSync(dir)}\0${sid}`).digest("hex").slice(0, 12);
    fs.mkdirSync(path.join(DATA_DIR, "tsc-cache"), { recursive: true });
    p = path.join(DATA_DIR, "tsc-cache", `${h}.tsbuildinfo`);
    while (tscCacheFiles.length >= 32) { const old = tscCacheFiles.shift(); if (old && old !== p) try { fs.rmSync(old, { force: true }); } catch { } }
    tscCacheFiles.push(p);
  } catch { p = ""; }
  tsbuildInfoPathByRoot.set(key, p);
  return p;
}

function runTscOnce(tsDir, s, root = tsDir) {
  const flightKey = stateKeyOf("tsc-inflight", tsDir);
  const incKey = stateKeyOf("tsc-incremental", tsDir);
  if (!tscInFlightByRoot.has(flightKey)) {
    const script = localTscScript(tsDir) || localTscScript(root);
    if (!script) return Promise.resolve({ err: { code: "NO_LOCAL_TSC", message: "本地无 typescript" }, out: "" });
    const incOk = tscIncrementalOkByRoot.has(incKey) ? tscIncrementalOkByRoot.get(incKey) : null;
    const tsb = incOk !== false ? tsbuildInfoFor(tsDir, s?.sid || s?.sessionID) : "";
    const base = [script, "--noEmit", "--pretty", "false", "-p", tsDir];
    const p = runCmd(node22Bin(), tsb ? [...base, "--incremental", "--tsBuildInfoFile", tsb] : base, 20_000, tsDir)
      .then((r) => {
        if (tsb && incOk === null && /unknown option|TS5023|TS6046/i.test(r.out)) {
          tscIncrementalOkByRoot.set(incKey, false);
          try { fs.rmSync(tsb, { force: true }); } catch { }
          return runCmd(node22Bin(), base, 20_000, tsDir);
        }
        if (tsb && incOk === null) tscIncrementalOkByRoot.set(incKey, true);
        return r;
      })
      .finally(() => { tscInFlightByRoot.delete(flightKey); });
    tscInFlightByRoot.set(flightKey, p);
  }
  return tscInFlightByRoot.get(flightKey);
}
function tsConfigDirOf(file, root) {
  let d;
  try { d = path.dirname(path.resolve(root || projectRoot, file)); } catch { return null; }
  for (let i = 0; i < 10; i++) {
    if (tsconfigMtimeOf(d) !== null) return d;
    if (root && path.resolve(d) === path.resolve(root)) break;
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return null;
}
const normFileKey = (p) => { const r = path.resolve(p); return process.platform === "win32" ? r.toLowerCase() : r; };

// 单批次整组 TS 文件只跑一次 tsc（不再逐文件 spawn）；返回 Map<file, diags>|null（null=未得到有效诊断）。
async function tsDiagnoseBatch(files, tsDir, s) {
  if (!tsDir || tsconfigMtimeOf(tsDir) === null) return new Map(files.map((f) => [f, []]));
  if (!(await probeTool("tsc", tsDir))) {
    recordDegradation(s, "静态检查缺位（tsc 不可用）", "本地 node_modules 无 typescript，跳过 tsc 诊断（不走 npx 联网）");
    return null;
  }
  const { err, out } = await runTscOnce(tsDir, s, s?.rootDir || tsDir);
  if (diagRunFailureOf(err, out)) {
    recordDegradation(s, "静态检查异常（tsc 运行失败）", String(err?.message ?? err).slice(0, 80));
    return null;
  }
  const byFile = new Map();
  for (const raw of String(out ?? "").split(/\r?\n/)) {
    const m = raw.replace(/\\/g, "/").match(/^(.+?)\((\d+),(\d+)\):\s+(error TS\d+:[\s\S]+)$/);
    if (!m) continue;
    const k = normFileKey(path.resolve(tsDir, m[1]));
    if (!byFile.has(k)) byFile.set(k, []);
    byFile.get(k).push(raw.trim());
  }
  const result = new Map();
  for (const f of files) {
    const absF = path.resolve(s?.rootDir || tsDir, f), diags = byFile.get(normFileKey(absF)) || byFile.get(normFileKey(path.resolve(tsDir, f))) || [];
    setFileCheck(s, f, { kind: "ts", mtimeMs: fileMtime(absF), diags });
    if (diags.length) s.diagNotes.set(f, diags); else s.diagNotes.delete(f);
    result.set(f, diags);
  }
  return result;
}
function tsDiagnose(file, dir, s) { return tsDiagnoseBatch([file], tsConfigDirOf(file, dir), s).then((m) => (m ? (m.get(file) ?? []) : null)); }

async function ruffDiagnose(file, dir, s) {
  if (!(await probeTool("ruff", dir))) {
    recordDegradation(s, "静态检查缺位（ruff 不可用）", "工具探测失败，Python 诊断静默跳过——交付前建议人工 ruff check 复核");
    return null;
  }
  const mtimeMs = fileMtime(file);
  const cached = s.fileChecks.get(file);
  if (cached && cached.kind === "py" && cached.mtimeMs === mtimeMs) return cached.diags;
  const { err, out } = await runCmd("ruff", ["check", "--no-cache", "--output-format=concise", file], 10_000, dir);
  // 退出码语义（与 eslint/tsc 同口径，见 diagRunFailureOf）：ruff exit 1 是正常诊断产出，只有真失败才记降级。
  if (diagRunFailureOf(err)) {
    recordDegradation(s, "静态检查异常（ruff 运行失败）", `${file.split(/[\\/]/).pop()}：${String(err?.message ?? err).slice(0, 80)}——诊断可能缺失`);
    return null;
  }
  const diags = String(out ?? "").split(/\r?\n/).filter((l) => l.trim());
  setFileCheck(s, file, { kind: "py", mtimeMs, diags });
  return diags;
}

// 修复 G：JS/JSX/MJS/CJS eslint 诊断（仅目录有 eslint 配置时真跑；0/1 为有效诊断产出，2/崩溃/工具缺失为真失败）。
async function eslintDiagnose(file, dir, s) {
  if (!eslintConfigIn(dir)) return []; // 无 eslint 配置 → 不跑（JS 无配置是常态，不算降级）
  if (!(await probeTool("eslint", dir))) {
    recordDegradation(s, "静态检查缺位（eslint 不可用）", "工具探测失败，JS 诊断静默跳过——交付前建议人工 eslint 复核");
    return null;
  }
  const mtimeMs = fileMtime(file);
  const cached = s.fileChecks.get(file);
  if (cached && cached.kind === "eslint" && cached.mtimeMs === mtimeMs) return cached.diags;
  const { err, out } = await runNpx(
    ["eslint", "--no-error-on-unmatched-pattern", file],
    15_000, // Windows npx 冷启动 3-8s + 规则集加载，10s 余量不足（审查建议项）
    dir,
  );
  if (diagRunFailureOf(err)) { // 退出码分流见 diagRunFailureOf：0/1 有效，只有真失败才记降级
    recordDegradation(s, "静态检查异常（eslint 运行失败）", `${file.split(/[\\/]/).pop()}：${String(err?.message ?? err).slice(0, 80)}——诊断可能缺失`);
    return null;
  }
  const diags = String(out ?? "").split(/\r?\n/).filter((l) => l.trim());
  setFileCheck(s, file, { kind: "eslint", mtimeMs, diags });
  return diags;
}

async function staticDiagnose(file, dir, s) {
  const ext = (file.match(/\.(\w+)$/) ?? [])[1]?.toLowerCase();
  // 分流顺序：py → ts 系（ts/tsx/mts/cts，tsc 只在有 tsconfig 时跑）→ eslint 系（js/jsx/mjs/cjs）
  if (ext === "py") return ruffDiagnose(file, dir, s);
  if (["ts", "tsx", "mts", "cts"].includes(ext)) return tsDiagnose(file, dir, s);
  if (["js", "jsx", "mjs", "cjs"].includes(ext)) return eslintDiagnose(file, dir, s);
  return null; // 其他后缀暂不做
}

// 可诊断后缀（staticDiagnose 实际处理集）：文档/其他后缀不进 pendingDiags 空转；Temp 探针文件也不入队。
const DIAGNOSABLE_EXT = new Set(["ts", "tsx", "mts", "cts", "py", "js", "jsx", "mjs", "cjs"]);
function isDiagnosable(f) {
  const m = String(f ?? "").match(/\.(\w+)$/);
  return !!m && DIAGNOSABLE_EXT.has(m[1].toLowerCase()) && !isScratchFile(f);
}

// ── 异步诊断调度（P0-1：编辑路径零阻塞）：防抖 5s → 后台单飞 → 交付节点 flushDiags 强制冲刷回注。
function scheduleDiags(s, root = projectRoot) {
  if (s.pendingDiags.size === 0) return;
  if (s.diagTimer) clearTimeout(s.diagTimer);
  s.diagTimer = setTimeout(() => {
    s.diagTimer = null;
    if (qgDisabled()) return; // 防抖窗内 KILO_QG_DISABLE=1：禁用的诊断不得在定时器里补跑
    void runDiags(s, undefined, root);
  }, DIAG_DEBOUNCE_MS);
  // 定时器只需让事件循环等到它触发：unref 防止 Kilo 关闭时被挂起进程拖住
  try { s.diagTimer.unref?.(); } catch { }
}

// hasBudget：可选墙钟预算判定（交付冲刷传入；后台不传 = 不限）；耗尽/失败文件退回 pendingDiags 重试，不丢诊断。
async function runDiags(s, hasBudget, root = projectRoot) {
  if (s.diagBusy) return null;
  s.diagBusy = true;
  const files = [...s.pendingDiags], vStart = s.codeEditV ?? 0; s.pendingDiags.clear();
  let budgetHit = false, failed = false, doneCount = 0;
  try {
    const tsGroups = new Map(), others = [];
    for (const f of files) {
      if (!/\.(?:ts|tsx|mts|cts)$/i.test(f)) { others.push(f); continue; }
      const td = tsConfigDirOf(f, root); if (!td) { s.diagNotes.delete(f); continue; }
      if (!tsGroups.has(td)) tsGroups.set(td, []); tsGroups.get(td).push(f);
    }
    const groups = [...tsGroups];
    for (let gi = 0; gi < groups.length; gi++) {
      const [td, group] = groups[gi];
      if (hasBudget && !hasBudget()) {
        for (let k = gi; k < groups.length; k++) for (const f of groups[k][1]) s.pendingDiags.add(f);
        for (const f of others) s.pendingDiags.add(f);
        budgetHit = true; break;
      }
      const res = await tsDiagnoseBatch(group, td, s);
      if (res === null) { failed = true; for (const f of group) s.pendingDiags.add(f); continue; }
      doneCount += group.length;
    }
    if (!budgetHit) {
      for (let i = 0; i < others.length; i++) {
        if (hasBudget && !hasBudget()) { for (let j = i; j < others.length; j++) s.pendingDiags.add(others[j]); budgetHit = true; break; }
        const diags = await staticDiagnose(others[i], root, s);
        if (Array.isArray(diags)) { if (diags.length) s.diagNotes.set(others[i], diags); else s.diagNotes.delete(others[i]); doneCount++; }
        else if (diags === null) { failed = true; s.pendingDiags.add(others[i]); }
      }
    }
    if (!budgetHit && !failed) { s.completedForDiagV = Math.max(s.completedForDiagV ?? 0, vStart); s.diagNotes.delete("<async-diagnose-failed>"); }
    if (doneCount > 0) console.error(`${TAG} 后台静态检查完成：${doneCount} 个文件，${s.diagNotes.size} 个有诊断待交付冲刷`);
  } catch (e) {
    console.error(TAG, "async diagnose failed:", e?.message ?? e); for (const f of files) s.pendingDiags.add(f); // 未处理/在途文件退回不静默丢失
    try {
      s.diagNotes.set("<async-diagnose-failed>", [String(e?.message ?? e).slice(0, 200)]);
      recordDegradation(s, "后台静态检查异常（诊断可能缺失）", String(e?.message ?? e).slice(0, 120));
    } catch { }
  } finally {
    s.diagBusy = false;
  }
  return { processed: doneCount, pending: s.pendingDiags.size };
}

// 冲刷新鲜度判定：除 codeEditV 等于起始 v0、无积压、后台空闲外，还要求本轮实际完成
// 诊断覆盖到该 codeEditV（completedForDiagV；旧夹具无该字段时回退 codeV 保持兼容）。
function diagCoversLastEdit(s, v0) {
  const codeV = s?.codeEditV ?? 0;
  return codeV === (v0 ?? 0) && (s?.completedForDiagV ?? codeV) >= codeV && (s?.pendingDiags?.size ?? 0) === 0 && !s?.diagBusy;
}

// 冲刷异常/不新鲜入账本（⑦：交付时诊断缺口必须可见，不许只留 stderr）
function recordFlushGap(s, kind, detail) {
  recordDegradation(s, kind, detail);
}

// 交付节点冲刷（三模型裁决必须项——预算上限 + 编辑计数比对）：
//   - 总预算 FLUSH_BUDGET_MS：含 runDiags + 等后台轮，超时不再死等，带陈旧标注返回
//     （防防抖单飞下交付节点分钟级阻塞）；
//   - 最多两轮：等待期间又发生代码编辑 → 诊断不覆盖末次编辑 → 补跑一轮兜新鲜度；
//     两轮后仍不覆盖（持续编辑中）→ 陈旧标注返回，不无限追。
async function flushDiags(s, root = projectRoot) {
  const t0 = Date.now();
  const hasBudget = () => Date.now() - t0 < FLUSH_BUDGET_MS;
  let stale = false;
  for (let pass = 0; pass < 2 && hasBudget(); pass++) {
    const v0 = s.codeEditV ?? 0;
    if (s.diagTimer) { clearTimeout(s.diagTimer); s.diagTimer = null; }
    if (s.pendingDiags.size > 0 && !s.diagBusy && hasBudget()) await runDiags(s, hasBudget, root);
    // 正在后台跑的轮次：等它落地（预算内）
    while (s.diagBusy && hasBudget()) await new Promise((r) => setTimeout(r, 200));
    if (s.diagBusy) { stale = true; break; } // 预算耗尽而后台仍在跑：不再死等
    if (diagCoversLastEdit(s, v0)) { stale = false; break; } // 诊断覆盖末次编辑，干净
    stale = true; // 等待期间有新编辑/新积压 → 补跑一轮
  }
  if (!stale && s.diagNotes.size === 0 && s.pendingDiags.size === 0) return null;
  const parts = [...s.diagNotes.entries()].map(([f, diags]) =>
    `${f}（共 ${diags.length} 条）：\n  ${diags.slice(0, 20).join("\n  ")}`);
  s.diagNotes.clear();
  // 预算耗尽或工具缺失/失败时剩余积压文件显式留痕，不静默截断（否则产生「部分诊断」假象）
  if (s.pendingDiags.size > 0) {
    const remaining = [...s.pendingDiags].map((f) => f.split(/[\\/]/).pop()).slice(0, 5).join(", ");
    recordDegradation(s, "交付冲刷未完成静态诊断", `${s.pendingDiags.size} 个文件未诊断（工具不可用/运行失败或预算耗尽：${remaining}${s.pendingDiags.size > 5 ? " 等" : ""}）——下次编辑防抖/冲刷会重试，交付前建议人工复核`);
    parts.push(`⚠️ 静态诊断未完成：${s.pendingDiags.size} 个文件未诊断（${remaining}${s.pendingDiags.size > 5 ? " 等" : ""}）`);
  }
  const staleNote = stale ? "（注意：部分诊断未覆盖末次编辑——冲刷期间仍有编辑或超等待预算，修复后建议重新交付验证）" : "";
  if (stale) { recordDegradation(s, "交付冲刷诊断不新鲜", "部分诊断未覆盖末次编辑（冲刷期间仍有编辑/超预算），结果可能过期"); if (parts.length === 0) parts.push("⚠️ 后台诊断未在预算内覆盖末次编辑（可能仍在运行），结果可能过期"); }
  return `静态检查诊断（后台汇总${staleNote}，需修复后再交付）：\n${parts.join("\n")}`;
}

// ── 回注通道 ─────────────────────────────────────────────────
// 契约防御：tool.execute.after 的结果文本挂在 output.output（字符串）。
// 拿不到就静默放弃回注（检查白做也不伤主流程），并打 stderr 日志供排查。
function appendToResult(output, text) {
  try {
    if (output && typeof output === "object" && typeof output.output === "string") {
      output.output = output.output + "\n" + text;
      return;
    }
  } catch { /* 回注失败不影响工具本身 */ }
  console.error(`${TAG} result channel unavailable, note dropped: ${text.slice(0, 120)}`);
}

// ── 高风险路径识别（层 3 自动执行的依据）──────────────────────
// 命中即视为复杂/高风险改动：交付节点若本会话未做过双向审查，插件直调 runDualReview 自动执行。
// 范围参照 INSTRUCTIONS「高风险」口径：认证/权限/支付/数据迁移/公共契约/核心配置。
// 三种命中形态：① 文件名以关键词开头且以分隔符接代码后缀（auth.ts / order-query.ts / auth.service.js）；
// ② 关键词是完整路径段（目录名——src/auth/utils.ts 这类文件名不含关键词的同样命中；
//    正因目录语义，order-system/ 这类仅前缀相似的目录不会误命中）；
// ③ 目录段命中且后续路径存在代码后缀（src/auth/x.ts）。
// 2026-10-16 收窄（kimi-k3 审查采纳项）：旧版目录段不限后缀——docs/auth/README.md 这类
// 纯文档也触发付费审查；旧版文件名段 `[-_.\w]*` 允许任意前缀延续——payload.ts（pay+load）、
// tokenizer.ts（token+izer）误命中。现文件名段要求关键词后接分隔符边界（复合词如
// authentication.ts 由多关键词交替覆盖），目录段要求后续路径含代码后缀。
// 2026-10-16 dual_review 必修项③（漏报面回收）：① 关键词组补复数词干 `s?`
// （旧版裸子串可命中 tokens.ts/sessions.ts/payments.ts/migrations/ 等，收窄后全漏）；
// ② 前锚放宽为「段首/分隔符后」lookbehind（my-authentication.ts、api_v2-payments.js
// 这类业务前缀复合词命中，旧版裸子串也命中）——「后接分隔符边界」屏障保持不变，
// payload.ts（pay|load 无分隔）/tokenizer.ts（token|izer）/border.ts（前接字母）
// 仍然不命中，误报面不回升。
// 已知取舍：camelCase 复合文件名（authMiddleware.ts/publicApi.ts）不命中（无分隔符）
// ——宁可少触发不误烧审查费，仍有 ≥8 代码文件阈值与层 2/出口门禁兜底。
const HIGH_RISK_EXT = "(?:ts|tsx|js|jsx|mjs|cjs|py|java|kt|go|rs|cs|sql)";
const HIGH_RISK_RE = new RegExp(
  "(?:(?:^|[/\\\\])|(?<=[-_.]))" +
  "(?:auth|authentication|login|session|token|jwt|permission|acl|rbac|payment|pay|billing|charge|wallet|order|transaction|migration|migrate|ddl|schema|contract|api[-_]?design|public)s?" +
  "(?:" +
    "(?:[-_.](?:\\w+[-_.])*\\w+\\." + HIGH_RISK_EXT + "$)" +
    "|\\." + HIGH_RISK_EXT + "$" +
    "|[/\\\\](?=.*\\." + HIGH_RISK_EXT + "$)" +
  ")",
  "i"
);
const SELF_CRITICAL_RE = /(?:^|\/)(?:plugin\/(?:quality-gate|dual-review|moa|permission-guard|memory-store|memory-bootstrap|compaction-anchor|maintenance-heartbeat)\.ts|lib\/(?:hx-client|session-model|memory-store)\.ts|provider\/hx-failover\/src\/index\.js|scripts\/(?:runtime-guard|run-all-tests|model-score|single-model|audit-config|storage-maintain|kilo-maintenance|vacuum-boot|typecheck-baseline)(?:\.(?:mjs|ps1|sh|json))?|install\.ps1|install\.sh|install\.manifest|db-maintain\.sh|kilo\.json\.tmpl|typecheck-baseline\.json)$/i; // 自身关键路径高风险（2026-12-30）：本仓门禁/双审/路由/安装器改动会系统性放松所有项目门禁；只锚定固定路径（不用泛 plugin/**），分隔符归一后匹配
function isHighRiskFile(file) { const raw = String(file ?? ""); return HIGH_RISK_RE.test(raw) || SELF_CRITICAL_RE.test(raw.replace(/\\/g, "/")); }

function extractArgs(input, output) {
  return input?.args ?? output?.args ?? input?.call?.args ?? {};
}

function extractTool(input) {
  return String(input?.tool ?? input?.toolName ?? "");
}

const MANUAL_BUDGET_SOURCE = "dual-review.manual-budget";
const MANUAL_BUDGET_RETRY_FLOOR_MS = 1000;
const MANUAL_BUDGET_RETRY_CAP_MS = 30 * 60_000;

function toolOutputText(output) {
  return typeof output === "string"
    ? output
    : typeof output?.output === "string" ? output.output : "";
}

// 手动预算拒绝是本地 JSON 文本（非裁决输出）：仅接受精确 source 的对象。
// 宿主可能给 output 加前后缀，所以除整段外再尝试首个 { 到末个 } 与逐行对象候选。
function manualBudgetPayloadOf(output) {
  const text = toolOutputText(output);
  if (!text.includes(MANUAL_BUDGET_SOURCE)) return null;
  const raw = text.trim();
  if (/^##\s*双向审查裁决/m.test(raw)) return null; // 裁决正文引用预算 JSON 不得误判为预算输出（含宿主前缀场景）
  const candidates = [raw];
  const first = raw.indexOf("{");
  const last = raw.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(raw.slice(first, last + 1));
  for (const line of raw.split(/\r?\n/)) {
    const l = line.trim();
    if (l.startsWith("{") && l.endsWith("}")) candidates.push(l);
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.source === MANUAL_BUDGET_SOURCE) {
        return parsed;
      }
    } catch { /* 继续尝试下一个候选 */ }
  }
  return null;
}

// 手动 dual_review 只有“完整审查头 + 可解析且通过”的结果才计入补审；拒绝/缺参/
// 两路失败/裁决不通过都不得清除 reviewPending（否则单模型非网关模型的拒绝可被当成补审）。
// 手动预算 JSON（dr-2026-12-21.1）：仅精确 source=dual-review.manual-budget 且
// status=budget_exhausted 归类为 "budget"（终态处理）；budget_unavailable 与其它未知 JSON
// 仍为 "invalid"（不得当补审，也不得误触预算终态）。
function manualReviewOutcome(output) {
  const text = toolOutputText(output);
  // 成功输出首行即裁决头；先按裁决解析，避免裁决正文引用预算 JSON 被误当成预算拒绝。
  if (text.trimStart().startsWith("## 双向审查裁决")) {
    const v = parseReviewVerdict(text);
    if (v.inconclusive) return "inconclusive";
    return v.fail ? "fail" : "pass";
  }
  const payload = manualBudgetPayloadOf(output);
  if (payload) {
    return payload.source === MANUAL_BUDGET_SOURCE && payload.status === "budget_exhausted"
      ? "budget"
      : "invalid";
  }
  // 错误串（拒绝/失败）以 `dual_review:` 开头，正文即使回显标题也不得误判。
  return "invalid";
}

// ── 层 3 全自动：审查对象自动构建 ─────────────────────────────
// 范围对齐「本会话改动」而非「整个工作区未提交改动」：git diff 只取本会话编辑过的代码文件
// （git diff HEAD -- <pathspec>）。多会话共享工作区且 HEAD 不动时，git diff HEAD 会把所有
// 会话的累积改动 + tmp 脚本都算进来，审错范围（2026-09-17 事故：正向模型审了旧 diff）。
// 已暂存改动仍可见（git diff HEAD 含 staged）；未跟踪新文件不在 diff 里——按「diff 中未出现」
// 逐个补读全文（有界：最多 8 个 × 4000 字符）；无 git（非 repo / 命令失败）则降级为会话证据池。
// 已提交的改动不在任何 diff 里（会话中途 commit 的场景）——由文件名清单兜底可见性。
// 2026-09-22 真根因修复：此处曾 export——Kilo vE2 加载器把每个导出函数都当插件工厂
// 调 (ctx, options)，本函数 (root, s, ...) 收到 (ctx对象, undefined) 时第 566 行
// [...s.edited] 以 s=undefined 求值 → "failed to load plugin"(s.edited) →
// 钩子数组污染 → "plugin config hook failed"(N.config) → provider 全挂（模型选择器空）。
// 绝不得恢复 export；测试经文件末尾 _export 命名空间访问。
// 用 diff 段头的仓库相对路径判定覆盖，不能用 basename 包含匹配：同名 index.ts/util.ts
// 出现在另一文件的 diff 中，不代表本文件已进入审查素材。
function repoRelativePath(root, file) {
  return path.relative(root, path.resolve(root, file)).replace(/\\/g, "/");
}

function diffSectionsOf(diffText) {
  const out = new Map();
  let current = null;
  const flush = () => {
    if (!current) return;
    const text = current.lines.join("\n");
    out.set(current.oldPath, text);
    out.set(current.newPath, text);
    current = null;
  };
  for (const line of String(diffText ?? "").split(/\r?\n/)) {
    // 兼容可选双引号包裹路径（git 对含空格/特殊字符路径输出 `diff --git "a/foo bar.ts" "b/foo bar.ts"`）；
    // 无引号路径维持非贪婪到 " b/" 的既有提取口径。
    const m = /^diff --git (?:"a\/(.+?)"|a\/(.+?)) (?:"b\/(.+?)"|b\/(.+))$/.exec(line);
    if (m) {
      flush();
      current = { oldPath: m[1] ?? m[2], newPath: m[3] ?? m[4], lines: [line] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  flush();
  return out;
}

// 公平 diff 打包（纯函数，经 _export 暴露离线回归）：
// 旧行为 slice(0, 20000) 让排在前面的超大 diff 吃掉全部预算，后面的小文件整段不可见→
// 被标盲区/不可判定并触发重审。改为按 diff 段水位分配（短文件先保底，超长文件均分剩余），
// 超长单文件保留头尾 + 显式中段省略标注；预算含段间 "\n" 分隔符，总长 ≤ maxChars。
function packDiffBudget(diffText, maxChars = 20000) {
  const text = String(diffText ?? "");
  const limit = Number.isFinite(Number(maxChars)) ? Math.max(0, Number(maxChars)) : 20000;
  if (text.length <= limit) return { text, clipped: false };
  const sections = [...new Set(diffSectionsOf(text).values())];
  if (sections.length === 0) return { text: text.slice(0, limit), clipped: true };
  const n = sections.length;
  const seps = Math.max(0, n - 1);
  if (limit <= seps) return { text: text.slice(0, limit), clipped: true };
  const left0 = limit - seps;
  // 段数过多导致均分份额不足 600 字符：公平打包只会产出几十个无意义碎片，
  // 回退旧整段打包策略（前部完整段优先），避免审查素材不可读。
  if (Math.floor(left0 / n) < 600) return { text: text.slice(0, limit), clipped: true };
  const allocs = new Array(n).fill(0);
  let left = left0;
  const order = sections.map((sec, i) => ({ i, len: sec.length })).sort((a, b) => a.len - b.len);
  let remaining = n;
  for (const { i, len } of order) {
    const share = Math.floor(left / remaining);
    const take = len <= share ? len : share;
    allocs[i] = take;
    left -= take;
    remaining--;
  }
  const clipSection = (sec, alloc) => {
    if (sec.length <= alloc) return sec;
    if (alloc <= 0) return "";
    let head = Math.floor(alloc * 0.75);
    let marker = "";
    for (let k = 0; k < 8; k++) {
      marker = `\n…（本文件 diff 中段省略：仅显示前 ${head}/共 ${sec.length} 字符）\n`;
      const over = head + marker.length - alloc;
      if (over <= 0) break;
      head = Math.max(0, head - over);
    }
    if (head + marker.length > alloc) return sec.slice(0, alloc);
    const tail = alloc - head - marker.length;
    return sec.slice(0, head) + marker + (tail > 0 ? sec.slice(sec.length - tail) : "");
  };
  const packed = sections.map((sec, i) => clipSection(sec, allocs[i])).join("\n");
  return { text: packed.slice(0, limit), clipped: true };
}

// 层 3 diff 纳入范围（2026-12-26 查漏补缺）：除代码文件外，提示词(.md)、配置模板(.tmpl/.json/.yaml)
// 与脚本(.sh/.ps1)等文本交付物同样承载需求（实证：INSTRUCTIONS.md / kilo.json.tmpl 改动只出现在
// 文件清单却不在 diff、也不进盲区清单，审查席误判「部分覆盖→无法裁决」）。锁文件等噪声排除。
const NON_CODE_REVIEW_EXTS = new Set([
  "md", "mdx", "json", "jsonc", "tmpl", "yaml", "yml", "toml", "ini", "txt", "sh", "ps1", "bash",
]);
const LOCK_FILE_RE = /(?:^|[/\\])(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|uv\.lock|composer\.lock|Gemfile\.lock|bun\.lockb?)$/i;
function isReviewDiffFile(f) {
  const s = String(f ?? "");
  if (!s || LOCK_FILE_RE.test(s)) return false;
  if (isCodeFile(s)) return true;
  const m = s.match(/\.(\w+)$/);
  return !!m && NON_CODE_REVIEW_EXTS.has(m[1].toLowerCase());
}

async function reviewSubject(root, s, editedList, userAsks = [], out = null) {
  const parts = [`本次会话编辑了以下文件：\n${editedList}`];
  const MAX_REVIEW_SUBJECT = 24000;
  const MAX_BLIND_SECTION = 3000;
  const bodyLimit = MAX_REVIEW_SUBJECT - MAX_BLIND_SECTION;
  // 层0 需求真源锚点（2026-10-13 需求覆盖专项 P1a；2026-12-24 基线收窄）：先给用户原始请求、
  // 再给验收清单——原话才是需求真源，清单是模型对需求的解析（可能漏项）。
  // 长会话实证（kilo.db）：extractUserAsks 超 12 条只留首 4+尾 8，首簇是任务起源；跨任务
  // 会话里更早条目可能是已结束旧任务，逐个要求本次 diff 覆盖会把无关改动误判 FAIL。
  // 故近期 8 条=当前任务需求核查基线；更早条目仅作背景参考，不逐条要求覆盖。
  // 拉取失败 fail-open 退回纯清单锚点（与既有意图锚点同构，不阻断审查）。
  const asks = (Array.isArray(userAsks) ? userAsks : []).filter(Boolean).slice(0, 12);
  const RECENT_ASK_BASELINE = 8;
  const recentAsks = asks.length > RECENT_ASK_BASELINE ? asks.slice(-RECENT_ASK_BASELINE) : asks;
  const earlierAsks = asks.length > RECENT_ASK_BASELINE ? asks.slice(0, asks.length - RECENT_ASK_BASELINE) : [];
  const askSection = asks.length > 0
    ? `近期用户原始请求（按时间序，当前任务需求核查范围与基线）：\n${recentAsks.map((a) => `- ${a}`).join("\n")}\n` +
      `（审查口径：除对照下方验收清单外，必须逐条核对上述近期用户原始请求是否被本次改动覆盖——` +
      `「请求中有、清单/改动未覆盖」须有可见证据证实（文件/diff 片段或素材原句）；` +
      `因盲区/素材截断无法核实者标「不可判定」，不得据此列为必须修复项；` +
      `外部产物、历史后台结果、定时唤醒状态等本次 diff 无法核实者同样标「不可判定」；` +
      `背景参考中的无关旧任务或已结束事项不得据此判 FAIL；` +
      `与近期请求或本次改动文件直接相关的背景硬约束仍须核查。）` +
      (earlierAsks.length > 0
        ? `\n更早会话背景参考（非本次交付核查基线，仅用于理解任务由来与上下文，不逐条要求覆盖）：\n${earlierAsks.map((a) => `- ${a}`).join("\n")}`
        : "")
    : "";
  // 意图锚点（2026-09-25 多模型审查采纳项）：验收清单并入审查素材——审查者从
  // 「只见 diff」升级为「diff + 任务目标/验收标准」，按「改动是否达成验收」审，
  // 降误报（把既有策略当缺陷）与漏报（改动偏离验收却无人对照）。s.lastTodos 由
  // todowrite 钩子维护（content+status 快照），非 todowrite 会话为空数组自然跳过。
  // 压缩有界：逐条 160 封顶（Array.from 代理对安全截断——层 3 审查项）+ 总条数
  // 20 上限（防长清单挤占 diff 预算，素材整体另有 24000 截断兜底）；status 随行
  // 标注（未完成项呈现为「待办」而非「应达成」，不误导审查者——层 3 正向审查项）。
  const todoLines = (Array.isArray(s?.lastTodos) ? s.lastTodos : [])
    .map((t) => {
      const c = String(t?.content ?? "").trim();
      if (!c) return "";
      const clipped = Array.from(c).length > 160 ? Array.from(c).slice(0, 160).join("") + "…" : c;
      return t?.status === "completed" ? `- ${clipped}` : `- [待办 ${String(t?.status ?? "pending")}] ${clipped}`;
    })
    .filter(Boolean)
    .slice(0, 20); // 先滤空再限 20：空项不占配额（第 2 轮审查建议项）
  const todoSection = todoLines.length > 0
    ? `本次任务的验收清单（交付时应逐条达成，审查时对照）：\n${todoLines.join("\n")}`
    : "";
  // 验证证据锚点（2026-12-26 查漏补缺）：旧版只要存在代码 diff 就完全不带验证命令记录
  // （commandsSection 仅在无 diff 兜底时出现且不含退出码），审查席只能以「无测试输出/退出码」
  // 判无法裁决。此处把最近 ≤8 条验证命令的真实 exit 与新旧版本压成摘要随锚点前置（约 ≤1.2K），
  // 命令正文剥换行防伪造多行 exit 记录。无验证命令时不生成该段（避免纯文档/无命令场景增噪）。
  const verifyEntries = (Array.isArray(s?.commands) ? s.commands : []).filter((c) => cmdIsVerify(c));
  const curVForVerify = typeof s?.codeEditV === "number" ? s.codeEditV : null;
  const verifyLines = verifyEntries.slice(-8).map((c) => {
    const obj = c && typeof c === "object" ? c : null;
    const ex = obj && typeof obj.exit === "number" ? String(obj.exit) : "未知";
    const fresh = obj && curVForVerify !== null && typeof obj.editV === "number"
      ? (obj.editV >= curVForVerify ? "，末次编辑后" : "，旧版本") : "";
    return `- exit=${ex}${fresh} | ${scrubCommand(cmdText(c)).replace(/\s+/g, " ").trim().slice(0, 110)}`;
  });
  const verifySection = verifyLines.length > 0
    ? `本会话测试/静态检查执行记录（钩子记账最近 ${verifyLines.length}/${verifyEntries.length} 条，exit 为真实退出码，「未知」为宿主未回传退出码）：\n${verifyLines.join("\n")}`
    : "";
  // planReviewed 消费点（审查建议项「死状态」）：图纸期（写码前）已跑过 dual_review 的会话
  // 在素材中声明——交付期审查者可参考图纸裁决基线，重点核对「实现是否兑现已审图纸」。
  const planSection = s?.planReviewed
    ? "（注：本会话写码前已做过图纸审查（planReviewed），交付审查请重点核对实现与已审方案的一致性）"
    : "";
  // 二轮复审带上前一轮必须修复项（2026-12-11 查漏补缺）：旧行为二轮素材与首轮同构，
  // 审查者无从判断「上轮必修项是否真修好」，措辞/注释级应付可蒙混通过。
  // unreviewed/review-budget 是门禁状态标记而非上轮裁决，不注入；具体 FAIL pending 即注入，
  // 不依赖 reviewRounds（手动 FAIL 重置轮次后，下一轮自动审查仍需核验手动指出的必修项）。
  // 上限 3000：超长上轮清单不得挤占 diff 预算（旧行为全量注入导致 24K 素材中 diff 被挤掉）。
  const MAX_PREV_FIX = 3000;
  const prevFixRaw = hasRealFixPending(s) ? pendingFixText(s) : "";
  const prevFix = prevFixRaw.length > MAX_PREV_FIX
    ? `${prevFixRaw.slice(0, MAX_PREV_FIX)}\n（上轮必须修复项超 3000 字符已截断）`
    : prevFixRaw;
  const prevFixSection = prevFix
    ? `上一轮审查的必须修复项（本轮请逐条核验是否已实质修复——已修复/未修复/部分修复 + 依据；` +
      `仅措辞/注释级改动、未触及问题实质的按未修复处理）：\n${prevFix}`
    : "";
  // pathspec 数量设上限：edited 可达 MAX_EDITED(500)，全列进命令行会超 Windows 32767 字符上限
  // 导致 git 进程启动失败（ENAMETOOLONG）。审查素材本就截断到 24000 字符，前 100 个文本改动文件的
  // diff 已足够覆盖视野，其余靠文件名清单与盲区清单可见。超出 100 个的情况 = 超大改动，单轮审查也看不完。
  // r3（层3 r2 复审必修①）：仓库外路径（Temp 调试脚本等）混入 edited 会让
  // `git diff HEAD -- <pathspec>` 整体 fatal（outside repository），diff 段全缺——
  // 审查者「素材不可审即验收不可判」。先按 root 包含关系过滤；单文件异常不拖垮整段。
  const inRepo = (f) => {
    try {
      const rel = path.relative(root, path.resolve(root, f));
      return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
    } catch { return false; }
  };
  const allReviewFiles = [...s.edited].filter((f) => isReviewDiffFile(f) && inRepo(f));
  const reviewFiles = allReviewFiles.slice(0, 100);
  // diff 段独立预算（层3 r2 必修②）：超大文件（如本插件自身）diff 会吃光素材总预算，
  // 排在其后的段落（测试用例/命令证据）整段不可见——审查者「素材不可审即验收不可判」。
  // 子预算 + 显式截断标注：截断处之后的改动不入素材，复审可本地 git diff 对照。
  // 20K 与 dual-review 的 24K subject 上限配合：旧 12K + 8K 两道截断会把 diff 尾部砍掉。
  const MAX_REVIEW_DIFF = 20000;
  let diffText = "";
  if (reviewFiles.length > 0) {
    try {
      // git diff HEAD -- <path...> 只输出给定路径的改动；路径不存在/已删除 git 静默跳过
      const { err, out } = await runCmd(
        "git",
        ["-c", "core.quotepath=false", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "diff", "HEAD", "--relative", "--src-prefix=a/", "--dst-prefix=b/", "--no-ext-diff", "--unified=3", "--no-color", "--", ...reviewFiles],
        10_000,
        root,
      );
      // runCmd 非零退出/超时不 reject（err 非空、stderr 拼在 out）：失败时的 out 是 fatal/stderr 文本或部分输出，
      // 绝不能当作 diff 注入素材（>50 字符的 fatal 会触发 diffIncluded=true，冠以「对应 git diff」标题误导审查席）。
      diffText = err ? "" : String(out ?? "").replace(/\r\n/g, "\n");
    } catch { /* 非 git 环境：走降级 */ }
  }
  // 锚点先于 diff 组装（十八轮查漏）：diff 在旧顺序中排最前，超大 diff 会吃光 21K 正文
  // 预算，把用户原话/验收清单/上轮必修项/图纸注记整段挤掉；现改为 文件清单 → 锚点段 →
  // diff（动态预算：总正文预算扣除锚点实占长度，保留 220 字符段头与分隔符开销）→ 新文件 → 命令。
  const anchorParts = [prevFixSection, askSection, todoSection, verifySection, planSection].filter(Boolean);
  for (const sec of anchorParts) parts.push(sec);
  const baseAndAnchors = parts.join("\n\n");
  const diffBudget = Math.min(MAX_REVIEW_DIFF, Math.max(4000, bodyLimit - baseAndAnchors.length - 220));
  const diffIncluded = diffText.trim().length > 50;
  const packedDiff = diffIncluded ? packDiffBudget(diffText, diffBudget) : { text: "", clipped: false };
  const diffSection = diffIncluded
    ? `对应 git diff（工作区相对 HEAD 的累计差异，可能包含本任务之前尚未提交的改动；核查覆盖以近期请求与验收清单为准${packedDiff.clipped ? `；超 ${diffBudget} 字符已截断——按公平打包保留各文件头尾并标注中段省略，完整内容请本地 git diff HEAD -- <文件> 对照` : ""}）：\n${packedDiff.text}`
    : "";
  const diffSections = diffSectionsOf(diffText);
  const relByFile = new Map(reviewFiles.map((f) => [f, repoRelativePath(root, f)]));
  const unseen = reviewFiles.filter((f) => !diffSections.has(relByFile.get(f))).slice(0, 8);
  const unseenSections = new Map();
  const unseenTruncated = new Set();
  const materialParts = [];
  for (const f of unseen) {
    try {
      // 相对路径按仓库根解析（进程 cwd 与项目根不一致时避免错读 cwd 下同名文件）
      const content = fs.readFileSync(path.resolve(root, f), "utf8");
      if (content.trim()) {
        const label = content.length > 4000 ? `前 4000/${content.length} 字符已截断` : "完整内容";
        const section = `### ${f}（${label}——未出现在 diff 中，新文件）\n${content.slice(0, 4000)}`;
        unseenSections.set(f, section);
        materialParts.push(`${f}\n${content}`);
        if (content.length > 4000) unseenTruncated.add(f);
      }
    } catch { /* 文件已移走则跳过 */ }
  }
  const commandsSection = !diffIncluded && unseen.length === 0
    ? `会话内执行过的命令（已脱敏）：\n${(Array.isArray(s?.commands) ? s.commands : []).slice(-30).map(cmdText).join("\n") || "（无）"}`
    : "";
  // 组装顺序：edited 清单 → 锚点段（上轮必修/用户原话/验收清单/验证记录/图纸注记）→ diff →
  // 新文件片段 → 命令兜底。锚点先于 diff 确保需求真源与验证证据永不被超大 diff 挤掉。
  if (diffSection) parts.push(diffSection);
  for (const section of unseenSections.values()) parts.push(section);
  if (commandsSection) parts.push(commandsSection);
  // 代码素材摘要（缓存键用）：与审查素材中的易变锚点（todo/上轮清单/用户原话）解耦，
  // 覆盖 diff/文件清单/新文件片段/验证结果——外部改动同一批文件或验证结果变化时即使版本计数未变也会换键。
  if (out && typeof out === "object") {
    out.materialDigest = createHash("sha1")
      .update(`${String(root ?? "")}\n${String(editedList ?? "")}\n${allReviewFiles.join("\n")}\n${diffText}\n${materialParts.join("\n")}\n${verifySection}`)
      .digest("hex");
  }

  // 先形成正文，再按**最终正文中真实存活的完整段**计算盲区。diff 头或新文件标题出现
  // 不等于内容已覆盖：20K diff 截断和 24K 总截断都可能只留下半段。
  const rawText = parts.join("\n\n");
  const clipBody = (text, limit) => {
    if (text.length <= limit) return text;
    const marker = limit === MAX_REVIEW_SUBJECT
      ? `\n（截断：审查素材超 ${MAX_REVIEW_SUBJECT} 字符）`
      : `\n（截断：审查素材正文超 ${limit} 字符；未完整入素材的文件见盲区清单）`;
    return text.slice(0, limit - marker.length) + marker;
  };
  const body = clipBody(rawText, bodyLimit);
  const blind = [];
  for (const [sec, name] of [
    [prevFixSection, "上轮必须修复项"],
    [askSection, "用户原始请求"],
    [todoSection, "验收清单"],
    [verifySection, "验证命令记录"],
    [planSection, "图纸审查注记"],
  ]) {
    if (sec && !body.includes(sec)) {
      blind.push(`审查锚点未完整入素材：${name}（${sec.length} 字符，受正文预算截断——相关结论不可判定）`);
    }
  }
  for (const f of reviewFiles) {
    const diffSection = diffSections.get(relByFile.get(f));
    if (diffSection) {
      if (!body.includes(diffSection)) blind.push(`${f}（diff 未完整入素材：20K/24K 截断）`);
      continue;
    }
    const newSection = unseenSections.get(f);
    if (newSection && !body.includes(newSection)) {
      blind.push(`${f}（新文件段未完整进入 24K 总素材）`);
    } else if (newSection && unseenTruncated.has(f)) {
      blind.push(`${f}（新文件全文超 4000 字符已截断）`);
    } else if (!newSection) {
      blind.push(`${f}（未入 diff/新文件素材：截断处之后、空文件或非 git 环境）`);
    }
  }
  // 100 个 pathspec 之外的文件全部明确记账；不能再 slice(100,130) 让 130+ 文件消失。
  for (const f of allReviewFiles.slice(100)) blind.push(`${f}（超出 100 文件 diff 上限）`);

  if (blind.length === 0) return clipBody(rawText, MAX_REVIEW_SUBJECT);
  const clipLine = (x) => (Array.from(x).length > 160 ? Array.from(x).slice(0, 160).join("") + "…" : x);
  const header = "以下文件的改动未（完整）进入审查素材（盲区清单——相关结论请标「不可判定」，不得因素材缺席推定覆盖）：";
  const lines = [];
  let used = header.length;
  for (const f of blind) {
    const line = `- ${clipLine(f)}`;
    if (used + line.length + 1 > MAX_BLIND_SECTION - 180) break;
    lines.push(line);
    used += line.length + 1;
  }
  const hiddenCount = blind.length - lines.length;
  const more = hiddenCount > 0 ? `\n（另有 ${hiddenCount} 个未完整入素材文件未列出）` : "";
  const blindText = `${header}\n${lines.join("\n")}${more}`;
  // 盲区固定预留 3K，插入头部后总长仍 ≤24K；不会因插入盲区再次把尾部文件挤出去。
  return `${parts[0]}\n\n${blindText}${body.slice(parts[0].length)}`;
}

// ── 回合出口门禁（2026-10-03 收口审计专项）────────────────────
// 实证缺口：kilo.db 近 7 天审计，14 个带 todo 会话终止时清单未落定（9 模型提前收口 /
// 3 APIError 杀循环 / 1 length 烧尽 / 1 用户中止）。既有门禁只挂「todo 全 completed」
// 交付节点，对「带着 pending/in_progress 结束回合」零拦截——本门禁补上出口这条边。
// 机制：session.idle（及 session.error 落定后的延迟复检）时，未落定清单 → 经插件 client
// 注入一条续跑/表态指令（promptAsync）。防误伤六豁免 + 同快照封顶 2 次 + 快照变更重置，
// 全部 fail-open：门禁自身故障绝不影响宿主（钩子抛错会污染插件注册表，2026-09-22 教训）。
// v2 子代理终局聚合（同日按建议优化）：子会话豁免不注入，但未落定清单登记进父桶
// （childUnsettled）→ 父侧 todowrite 回注 / 父出口聚合注入（reason=child-unsettled），
// 补上「父会话续派前核对子代理未完成项」的机制通道；子补完终局则登记撤销。
const MAX_EXIT_NUDGES = 2;
const EXIT_NUDGE_COOLDOWN_MS = 15_000;
const EXIT_ERROR_SETTLE_MS = 12_000; // error 事件延迟复检窗：给 failover/重试想循环落定时间，防 busy 期注入
// 一次性诊断：ctx.client 缺失/形状不符时门禁会静默停用——必须留一条可查日志，
// 否则升级 Kilo 后契约漂移表现为「门禁从不触发」而无人察觉（7.8.x 版本漂移风险实证）。
let exitGateClientWarned = false;

// 纯函数（经 _export 离线回归）：未落定项数组；空清单/全落定 → null。
// 单条清单仅在 in_progress（明确干到一半）时纳入——pending 单条多为纯问答记账，噪音大于收益。
function todosIncomplete(list) {
  const arr = Array.isArray(list) ? list : [];
  if (arr.length === 0) return null;
  const undone = arr.filter((t) => {
    const st = String(t?.status ?? "");
    return st !== "completed" && st !== "cancelled";
  });
  if (undone.length === 0) return null;
  if (arr.length === 1) return String(arr[0]?.status ?? "") === "in_progress" ? undone : null;
  return undone;
}

// 交付节点落定口径：completed + cancelled 混合态也算交付（至少有 completed，
// 且无 pending/in_progress）；全 cancelled 是已接受残余，不当作交付节点触发审查。
function todosSettledDone(list) {
  const arr = Array.isArray(list) ? list : [];
  if (arr.length === 0) return false;
  const st = (t) => String(t?.status ?? "");
  return arr.some((t) => st(t) === "completed") &&
    arr.every((t) => { const x = st(t); return x === "completed" || x === "cancelled"; });
}

// 合法停点识别：末条文本以问题/请示收尾 → 等待用户是正确行为，不注入。
// 只宽认尾部窗口（防中段无关问号误豁免）；短语表宁多勿漏——误豁免方向安全（少注入不错注入）。
// 「等待用户：」是 INSTRUCTIONS 规定的显式停点标记（门禁注入文本亦要求模型回这句），
// 必须被识别，否则遵从纪律的模型反被二次注入（2026-10-03 查漏修复）；英文项目同理。
function asksUser(text) {
  const t = stripTrailingCharClass(String(text ?? ""), ASKS_USER_TAIL_RE);
  if (!t) return false;
  const tail = Array.from(t).slice(-160).join("");
  return (
    /[?？]\s*$/.test(tail) ||
    /等待用户|请指示|请确认|请选|请回复|等你|等您|需要你|是否继续|要不要|waiting for you|awaiting your|let me know/i.test(tail)
  );
}

// 出口门禁「正在向用户提问」判据（2026-12-31 查漏补缺）：仅精确 question 工具且处于 pending/running
// 未完成态时才算正在等待用户回答——已完成（结果已回，模型可能接着停笔）/报错/带 error 字段的不算；
// 工具名精确匹配，防 questionnaire / my_question 等无关工具误豁免出口门禁。
function isPendingQuestionToolPart(part) {
  if (!part || part.type !== "tool" || String(part.tool ?? "") !== "question") return false;
  const st = part.state?.status;
  return (st === "pending" || st === "running") && !part.state?.error;
}

// error 落定复检判据（纯函数，经 _export 离线回归）：busy/retry = failover/重试想循环尚未
// 落定 → 放弃本次复检（真 idle 时另有即时路径接管）；状态未知（""）偏向检查。
function errorSettleDue(lastStatus) {
  return !(lastStatus === "busy" || lastStatus === "retry");
}

// 层0 需求覆盖专项（2026-10-13）：从会话消息提取用户原话（需求真源）。纯函数，经 _export 离线回归。
// 用途：①层3 审查素材意图锚点升级——此前意图锚点=验收清单本身，清单漏项则审查者同盲
// （「清单没收录的需求」是全链路绿灯 + 交付缺项的最大残余源）；②出口注入文本附原话摘录，
// 续跑方不依赖（可能已压缩的）上下文即可对照原始请求。
// 过滤口径（层3 r2 必修①：文本前缀猜测会误杀 <div>…/[P1]… 类合法输入，改为结构优先）：
//   ①system-reminder 段按标签结构剥除——剥后有余文则保留余文，整条皆注入才丢弃；
//   ②quality-gate promptAsync 注入按 messageID（msg_quality_gate_*）结构性排除，
//     叠加高精度窄前缀 `[quality-gate ` 兜底（messageID 契约漂移时仍可排障，
//     用户逐字输入该前缀属病态场景，接受）；③全局精确去重保首现（跨段重复不占额）。
//   240 字/条 + 12 条封顶窗口（首 4 + 尾 8，见下）。
//   ④合成 user part 结构化过滤（2026-12-24 根因修复，与 plugin/compaction-anchor.ts 同步）：
//     kilo.db 实证后台子代理通知带 metadata.background=true、压缩续跑带
//     compaction_continue=true、定时唤醒带 background+wakeup=true，它们以 role=user 入池
//     会挤占窗口把用户原话顶掉。结构化 metadata 优先；缺失时窄前缀兜底。真实用户输入
//     也可能 synthetic:true 且 metadata 为空（实测 217 条如「继续」），绝不按 synthetic 一刀切。
const COMPACTION_CONTINUE_TEXT = "Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.";
function isNoiseTextPart(p) {
  const meta = p?.metadata;
  if (meta && (meta.background === true || meta.compaction_continue === true || meta.wakeup === true)) return true;
  const raw = String(p?.text ?? "").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, " ").trim();
  return raw.startsWith("<task id=") || raw.startsWith("[scheduled wakeup]") || raw === COMPACTION_CONTINUE_TEXT;
}
// 辅助/压缩 worker 的 assistant 消息（持久化 agent="compaction"/"summary"/"title" 或 summary:true）
// 不是真实交付回复：不得充当「末条回复」判定 aborted/errored/askingUser，也不得作为出口续跑的
// 模型钉扎来源（compaction 消息常为高算力档，会把续跑钉错档）。
function isAuxAssistantInfo(info) {
  if (!info || typeof info !== "object") return false;
  if (info.summary === true) return true;
  const a = String(info.agent || info.mode || "").trim().toLowerCase();
  return a === "compaction" || a === "summary" || a === "title";
}
function extractUserAsks(list) {
  const arr = Array.isArray(list) ? list : Array.isArray(list?.data) ? list.data : [];
  const asks = [];
  const seen = new Set();
  for (const m of arr) {
    if (String(m?.info?.role ?? "") !== "user") continue;
    const mid = String(m?.info?.id ?? m?.info?.messageID ?? m?.messageID ?? "");
    if (mid.startsWith("msg_quality_gate_") || mid.startsWith("msg_maintenance_heartbeat_")) continue; // 插件注入（结构标记，非文本猜测）
    const parts = Array.isArray(m?.parts) ? m.parts : [];
    const text = parts
      .filter((p) => p?.type === "text" && typeof p.text === "string" && !isNoiseTextPart(p))
      .map((p) => p.text)
      .join(" ");
    const t = String(text).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, " ").replace(/\s+/g, " ").trim();
    if (!t || t.startsWith("[quality-gate ") || t.startsWith("[maintenance-heartbeat]")) continue;
    // 文本级尾部兜底（metadata 缺失的历史/兼容形态；窄前缀，不误杀 <div>/[P1] 合法输入）
    if (t.startsWith("<task id=") || t.startsWith("[scheduled wakeup]") || t === COMPACTION_CONTINUE_TEXT) continue;
    // 去重必须基于完整归一化原话；先展示截断再去重会把仅尾部不同的修订请求合并。
    if (seen.has(t)) continue;
    seen.add(t);
    // 只需判 >240 码点并取前 240 码点：前 240 码点最多占 480 个 UTF-16 码元，切 481 码元即可覆盖第 241 码点首码元，免全文 Array.from。
    const cp = Array.from(t.slice(0, 240 * 2 + 1));
    asks.push(cp.length > 240 ? cp.slice(0, 240).join("") + "…" : t);
  }
  // 封顶窗口（层0 查漏补缺 2026-10-13）：超 12 条时保 首 4（任务起源簇）+ 尾 8（新近追加簇）。
  // 此前 slice(0,12) 只保最早 12 条——「中途追加需求」恰在最新消息里，与 P1b askLines 取尾 3
  // 的语义相悖（摘到的是陈旧条目）。首簇保证任务本体可考，尾簇保证最新请求不丢。
  if (asks.length > 12) return [...asks.slice(0, 4), ...asks.slice(-8)];
  return asks;
}

// ── v2 子代理终局聚合（2026-10-03 按建议优化）───────────────────
// 痛点：子代理带半截清单终局时，既有设计对子会话豁免注入（防与父会话文件竞争），
// 但父侧只收到 runtime 的完成通知——「报告=完成」的默认信任没有清单证据，
// INSTRUCTIONS 出口纪律「父会话续派前核对未完成项」缺机制支撑。
// 方案：子会话未落定清单登记进父桶 s.childUnsettled（childID → {items,at,reported}），
// 双通道上报父侧：① 父任意 todowrite 的结果回注（工具结果直达模型视野，标记 reported
// 防出口重复烧额度）；② 父出口门禁聚合注入（与父自身未落定清单共用 cap/冷却指纹矩阵，
// reason=child-unsettled）。子会话补完后终局 → 登记撤销，防陈旧提醒。
// 已知边界：孙代（子-子代理）聚合只到直接父一层；子代理自身不再收到注入（豁免不变）。
const CHILD_UNSETTLED_MAX = 10; // 扇出上限保护：超限的新子不登记（父侧 runtime 通知仍在）

// 未上报的子聚合项（纯投影，经 _export 供离线回归断言 reported 状态）
function pendingChildrenOf(s) {
  const out = [];
  if (s?.childUnsettled instanceof Map) {
    for (const [id, e] of s.childUnsettled) {
      if (e && !e.reported) out.push({ id, items: (e.items ?? []).slice(), at: e.at ?? 0 });
    }
  }
  return out;
}

// 子终局时效标签：聚合项登记时间（at）→ 父侧判断「多新/多陈旧」的依据
//（刚登记的先核对产物，几天前的多半已在其他回合处理——at 若无人读取即死状态，
// 2026-10-03 审查要求「引入未使用」清零而接入展示）
function childAgeLabel(at, now) {
  const sec = Math.max(0, Math.floor(((Number(now) || 0) - (Number(at) || 0)) / 1000));
  if (sec < 60) return "刚刚";
  if (sec < 3600) return `${Math.floor(sec / 60)} 分钟前`;
  if (sec < 86400) return `${Math.floor(sec / 3600)} 小时前`;
  return `${Math.floor(sec / 86400)} 天前`;
}

function childUnsettledText(kids, now = Date.now()) {
  const list = kids ?? [];
  const shown = list.slice(0, 5).map((k) => `${String(k.id ?? "").slice(0, 28)}（${childAgeLabel(k.at, now)}登记，${(k.items ?? []).length} 项：${(k.items ?? []).slice(0, 3).map((i) => `[${String(i).slice(0, 70)}]`).join(" ")}）`);
  if (list.length > shown.length) shown.push(`另有 ${list.length - shown.length} 条（出口门禁将随后续事件补报）`);
  return shown.join("；");
}

// 子侧登记（父桶可能不存在——bucketOf 建桶是合理副作用，父会话本就活着）。
// 返回值 = 是否真登记（调用方据此决定 childReg 标记；审查修复：静默丢弃会让父侧
// 永久漏提醒且不可见——容量满优先淘汰已上报项，全未上报则记降级账本升级人工）。
function registerChildUnsettled(childID, parentID, undone) {
  try {
    const p = bucketOf({ sessionID: parentID });
    if (!(p.childUnsettled instanceof Map)) p.childUnsettled = new Map();
    if (!p.childUnsettled.has(childID) && p.childUnsettled.size >= CHILD_UNSETTLED_MAX) {
      let evict = null;
      for (const [id, e] of p.childUnsettled) if (e?.reported) { evict = id; break; }
      if (evict) p.childUnsettled.delete(evict);
      else {
        recordDegradation(p, "子代理终局聚合上限（未上报子项满 10）", `${childID} 的未落定清单未登记（父侧 runtime 完成通知仍在，建议手动核对子任务）`);
        return false;
      }
    }
    // items 存前归一：换行折叠为空格（多行内容会破坏注入口/回注的列表结构）
    const src = (undone ?? []).slice(0, 5).map((t) => `${String(t?.status ?? "pending")}:${String(t?.content ?? "").replace(/\s+/g, " ").trim().slice(0, 60)}`);
    if ((undone ?? []).length > 5) src.push(`+${(undone ?? []).length - 5} 项未列出`); // 截断可见（审查修复：父不知清单被截）
    p.childUnsettled.set(childID, { items: src, at: Date.now(), reported: false });
    return true;
  } catch { return false; /* 登记失败静默：子侧豁免照常 */ }
}

function removeChildUnsettled(parentID, childID) {
  try {
    const p = sessions.get(String(parentID)); // 只读：父桶不在了说明聚合项已随 LRU 蒸发
    if (p?.childUnsettled instanceof Map) p.childUnsettled.delete(childID);
  } catch { /* 静默 */ }
}

// cap 降级登记（本地预检与完整路径共用，幂等：已登记不重复）
function recordExitCap(s, undone, kids) {
  if (s.exitGateCapped) return;
  s.exitGateCapped = true;
  const detail = (undone ?? []).slice(0, 3).map((t) => String(t?.content ?? "").slice(0, 40)).join(" / ")
    || (kids ?? []).map((k) => String(k?.id ?? "")).join(" / ");
  recordDegradation(s, "回合出口门禁提醒已达上限而清单仍未落定（升级人工）", detail);
}

// 未落定快照指纹：todowrite 清单内容/状态变化、或子聚合项集合变化 → 指纹变化 → 封顶计数重置。
// 动机（审查 r1#7）：多轮长会话累计 cap=2 会让前段白烧、后段真提前收口反而没人管。
// v2：children 并入指纹——新子代理终局 = 新快照，父侧重新获得 2 次提醒额度。
function exitNudgeFingerprint(todos, children) {
  const base = (Array.isArray(todos) ? todos : [])
    .map((t) => `${String(t?.status ?? "")}:${String(t?.content ?? "").slice(0, 60)}`)
    .join("|");
  const kids = (Array.isArray(children) ? children : [])
    .map((c) => `${c?.id ?? ""}:${(c?.items ?? []).join(",")}`)
    .join(";");
  return (kids ? `${base}|c:${kids}` : base).slice(0, 2000);
}

// 判定矩阵（纯函数，经 _export 离线回归）。对 s 的唯一副作用是「快照变更→计数重置」登记
// （exitNudges/exitNudgeFp），语义属门禁账本而非决策逻辑，测试可直接断言桶状态。
// v2：undone（父自身未落定项）与 children（子聚合项）任一存在即可能注入；
// 自身落定但 children 非空 → reason=child-unsettled。isChild 分支在接线层已提前返回，
// 此处保留作纵深防御（豁免优先级不变）。
// v3 层0 兜底（2026-10-13 需求覆盖专项 P2；2026-12-27 B3 收窄为仅代码文件改动含脚本后缀）：noList（有代码文件改动但从未立清单）
// → reason=no-checklist 一次性注入。此类会话对既有门禁全盲（层1/2/出口全挂在 todowrite 上），
// 是「小任务随手做完但漏一项」的最大入口。独立 cap（noListNudged，1 次/会话），
// 不占 hasOwn/kids 的指纹/封顶矩阵（互不烧额度）；豁免链（no-work/child/aborted/askingUser）
// 照常生效——顺序上置于 cap/cooldown 之后、与 child-unsettled 同级的末端分派。
function exitGateVerdict(s, { now, hasWork, isChild, aborted, errored, askingUser, undone, children, fingerprint, noList, verificationNeeded }) {
  const hasOwn = !!undone && undone.length > 0;
  const hasKids = Array.isArray(children) && children.length > 0;
  // 验证提醒按 codeEditV 独立一次，不占 todo/子任务共享额度；新代码版本重新获得一次。
  const needsVerification = !!verificationNeeded && s.verifyNudgeV !== (s.codeEditV ?? 0);
  const p2 = !!noList && !s.noListNudged && !hasOwn && !hasKids;
  if (!hasOwn && !hasKids && !p2 && !needsVerification) return { act: false, reason: "all-settled" };
  if (hasOwn || hasKids) {
    if (s.exitNudgeFp !== fingerprint) {
      s.exitNudges = 0;
      s.exitNudgeFp = fingerprint;
      // 查漏修复 A（2026-10-03 二轮）：capped 标记同样跟快照走——否则旧清单烧过 cap 后，
      // 新清单再烧 cap 的升级人工事件被永久拦截、账本静默缺失（recordDegradation 去重
      // 按 detail 文本区分，事件本身必须能再入一次）。
      s.exitGateCapped = false;
    }
    if ((s.exitNudges ?? 0) >= MAX_EXIT_NUDGES) return { act: false, reason: "nudge-cap" };
    if (now - (s.exitNudgeAt ?? 0) < EXIT_NUDGE_COOLDOWN_MS) return { act: false, reason: "cooldown" };
  }
  if (!hasWork) return { act: false, reason: "no-work" };
  if (isChild) return { act: false, reason: "child-session" };
  if (aborted) return { act: false, reason: "user-aborted" };
  if (askingUser) return { act: false, reason: "awaiting-user" };
  if (!hasOwn) {
    if (hasKids) return { act: true, reason: "child-unsettled" };
    if (needsVerification) return { act: true, reason: "verification-missing" };
    return { act: true, reason: "no-checklist" };
  }
  return { act: true, reason: errored ? "auto-resume-error" : "todos-pending" };
}

// 注入文本：自解释（来源/计数/收口三选一/上限语义），三种正确行为对应三种病
// （继续干 / 全部落定并注明 / 显式声明等待），杜绝「无声半收口」形态。
// v2：children 子聚合块并入文本；undone 与 children 都可能有（混合场景两段都给）。
// v3 层0（2026-10-13 需求覆盖专项）：①no-checklist 分支（P2 兜底文案）；②todos-pending /
// auto-resume-error 附用户原话摘录（P1b）——清单可能未覆盖全部需求，续跑方对照原话查缺项，
// 不依赖可能已压缩的上下文。asks 为第 7 参（now 之后），既有调用点位置兼容。
function exitNudgeText(undone, n, reason, total, children, now = Date.now(), asks = []) {
  const und = Array.isArray(undone) ? undone : [];
  const kids = Array.isArray(children) ? children : [];
  const askLines = (Array.isArray(asks) ? asks : []).filter(Boolean).slice(-3).map((a) => {
    const cp = Array.from(String(a)); // 码点安全截断：UTF-16 slice 会把代理对（emoji）切碎
    return `  - ${cp.length > 160 ? cp.slice(0, 160).join("") + "…" : cp.join("")}`;
  });
  if (reason === "verification-missing") {
    return (
      `[quality-gate 层2出口] 本会话有代码改动，但当前代码版本尚无已通过的验证，且没有当前版本的 verify-skipped 登记。\n` +
      `不建 todo 或把 todo 全部 cancelled 都不豁免验证。请补立/更新验收清单，并补跑末次代码编辑后的测试/构建/静态检查，取得真实 exit 0；` +
      `若已有失败或遮蔽命令（如 || true），先修复或去掉遮蔽后重跑。确无法验证时，在当前代码版本重新执行 ` +
      `echo "verify-skipped: <原因>" 显式登记，并在交付说明引用原因。\n` +
      `（本提醒每个代码版本仅一次；这是出口续跑提醒，不替代既有 todowrite 硬门禁。）`
    );
  }
  if (reason === "no-checklist") {
    return (
      `[quality-gate 层0兜底] 本回合有代码文件改动，但从未建立验收清单——遗漏最常见的入口就是「没立清单直接干」。\n` +
      `请立即重读本回合用户的原始请求，逐项核对每项是否已交付：\n` +
      (askLines.length > 0 ? `用户原话（最近 ${askLines.length} 条）：\n${askLines.join("\n")}\n` : "") +
      `有漏项 → 补做并在收口前补立验收清单；确认全覆盖 → 在交付说明中逐条列出「请求项 → 交付证据」对照；确在等用户决策 → 明确回「等待用户：<所问事项>」，不得无声收口。\n` +
      `（本提醒每会话仅一次，不重复注入。）`
    );
  }
  const head = und.length > 0
    ? `[quality-gate 回合出口门禁 #${n}/${MAX_EXIT_NUDGES}] 本回合已结束，但验收清单未落定（${(Number(total) || 0) - und.length}/${total} 完成）：\n${und.slice(0, 5).map((t) => `  - [${String(t?.status ?? "pending")}] ${String(t?.content ?? "").slice(0, 80)}`).join("\n")}\n\n`
    : `[quality-gate 回合出口门禁 #${n}/${MAX_EXIT_NUDGES}] 本回合已结束，但子任务侧仍有未落定事项：\n`;
  const kidShown = kids.slice(0, 5).map((k) => `  - 子会话 ${String(k.id ?? "").slice(0, 28)}（${childAgeLabel(k.at, now)}登记，${(k.items ?? []).length} 项）：${(k.items ?? []).slice(0, 3).map((i) => `[${String(i).slice(0, 70)}]`).join(" ")}`);
  if (kids.length > kidShown.length) kidShown.push(`  - （另有 ${kids.length - kidShown.length} 个子会话未列出，将随后续事件补报）`);
  const kidBlock = kids.length > 0
    ? `以下子代理终局时清单未落定，续派或收口前逐条核对（不得默认「报告=完成」）：\n${kidShown.join("\n")}\n\n`
    : "";
  const ownBody =
    reason === "auto-resume-error"
      ? "上一回合因 API 错误终止，请从首个未落定项继续执行（先核对文件与 todo 实际状态，勿重复已完成工作）。\n"
      : "任务确实未完 → 立即从未落定项继续，todo 随做随更新；交付确已完成 → 把剩余条目全部置 completed 或 cancelled（cancel 在交付说明给理由）；确在等用户决策 → 明确回一句「等待用户：<所问事项>」，不得无声收口。\n";
  const kidBody = "子任务确已完成 → 核对其实际产物后在交付说明注明；未完成 → 重新派发补完（有 task_id 的同会话续跑，勿盲目重派）；确在等用户决策 → 明确回一句「等待用户：<所问事项>」，不得无声收口。\n";
  const askBlock = (reason === "todos-pending" || reason === "auto-resume-error") && askLines.length > 0
    ? `\n另（层0 需求覆盖）：续跑前重读用户原始请求，逐项核对清单是否覆盖全部需求——清单未收录的缺项先补 todo 再继续：\n${askLines.join("\n")}\n`
    : "";
  return `${head}${kidBlock}${und.length > 0 ? ownBody : ""}${kids.length > 0 ? kidBody : ""}${askBlock}（同一清单状态下提醒达 ${MAX_EXIT_NUDGES} 次后门禁不再注入，记入降级账本升级人工。）`;
}

const QualityGateImpl = async ({ directory, client } = {}) => {
  // 工作区根由 Kilo 注入（同 compaction-anchor/memory-bootstrap 契约）；
  // 用它而非 process.cwd()，否则 worktree/monorepo 场景下 tsconfig 探测必败、检查静默关闭
  if (directory) projectRoot = directory;

  // 并发互斥（查漏修复 B，2026-10-03 二轮）：idle 即时路径与 error 延迟复检可同窗进入，
  // 而冷却/计数判定要等消息读取+发送完成才更新——无锁时两路会先后通过判定双重注入，
  // 一次烧光两条额度。加锁后第二路直接跳过（真需要提醒时后续 idle 仍会接管）。
  async function exitGateCheck(sid) {
    if (qgDisabled()) return;
    const s = sessions.get(sid);
    if (!s) return; // 无桶会话在主体内同样早退，这里不为其加锁
    if (s.exitGateInFlight) return;
    s.exitGateInFlight = true;
    try {
      await exitGateCheckInner(sid);
    } finally {
      s.exitGateInFlight = false;
    }
  }

  // 门禁检查主体（idle 即时 / error 延迟复检共用）。全程 fail-open：
  // 任何一步取不到可信信息（读消息失败/parentID 不可得）都偏向「不注入」——
  // 错误方向只会漏一次提醒，反向（误注入子代理/中止会话）会引发文件竞争与用户冒犯。
  async function exitGateCheckInner(sid) {
    try {
      if (!client || typeof client.session?.promptAsync !== "function") {
        if (!exitGateClientWarned) {
          exitGateClientWarned = true;
          console.error(TAG, "出口门禁：ctx.client 不可用（无 promptAsync），门禁停用——核对该 Kilo 版本的插件 ctx 契约");
        }
        return;
      }
      const s = sessions.get(sid); // 只读：从未 todowrite 过的会话无桶，自然跳过（绝不 bucketOf 建桶）
      if (!s) return;
      const own = Array.isArray(s.lastTodos) ? s.lastTodos : [];
      const undone = todosIncomplete(own);
      if (!undone && s.childReg) {
        // v2 撤销：子代理后续补完（清单全落定）→ 从父侧聚合登记移除，防陈旧提醒
        removeChildUnsettled(s.childReg, sid);
        s.childReg = "";
      }
      const kids = pendingChildrenOf(s);
      // 层0 兜底触发条件（2026-12-27 B3 收窄）：从未立清单（own 为空）+ 主会话有代码文件
      // 编辑 + 未注入过。纯文档编辑/仅委派/纯调研问答不触发——低风险口径改完即交付。
      const noList = noListEligibleOf(s, own.length);
      // 不建清单/全 cancelled 也不能绕过层2：验证缺口按 codeEditV 独立提醒一次。
      const verificationNeeded = verificationDue(s);
      const verificationPending = verificationNeeded && s.verifyNudgeV !== (s.codeEditV ?? 0);
      if (!undone && kids.length === 0 && !noList && !verificationPending) return; // 自身落定且当前版本无需补验
      const hasWork = (s.edited?.size ?? 0) > 0 || (s.commands?.length ?? 0) > 0 || (s.delegated?.length ?? 0) > 0;
      // 本地预检早退（按建议优化②）：已知父会话（parentIDCache === ""，首次检查时定案缓存）
      // 的判定矩阵前段（cap/冷却/no-work；all-settled 已在上方早退）纯本地可定案——命中即
      // 返回，跳过两次 HTTP（消息/session.get）。远端相关豁免（child-session/user-aborted/
      // awaiting-user）在矩阵中均位于这些检查之后，不会改变本地结论；子会话（cache 非空）
      // 与未知会话照走完整路径（aborted 判定必须取远端）。
      if (s.parentIDCache === "") {
        const vLocal = exitGateVerdict(s, { now: Date.now(), hasWork, isChild: false, aborted: false, errored: false, askingUser: false, undone, children: kids, fingerprint: exitNudgeFingerprint(own, kids), noList, verificationNeeded: verificationPending });
        if (!vLocal.act) {
          if (vLocal.reason === "nudge-cap") recordExitCap(s, undone, kids);
          return;
        }
      }
      let aborted = false;
      let errored = false;
      let askingUser = false;
      let asks = [];
      let pinInfo = null;
      try {
        const res = await withSessionTimeout(client.session.messages({ path: { id: sid } }), 5000, "session.messages");
        const list = Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : [];
        const lastAssistant = list.slice().reverse().find((m) => m?.info?.role === "assistant" && !isAuxAssistantInfo(m?.info));
        if (!lastAssistant) return; // 无（真实）assistant 回复可依据：不注入
        // 续跑注入必须继承当前会话模型/推理档/agent：缺省时 Kilo 会回落到 agent.code 默认模型
        //（如 deepseek@high），导致用户选定的 kimi/plan/single 会话在催促后被静默切换。
        // 先取末条真实 assistant 作兜底，随后以 session 行为准覆盖（见下方 session.get）。
        pinInfo = promptPinOf(lastAssistant);
        const errName = String(lastAssistant?.info?.error?.name ?? "");
        aborted = errName === "MessageAbortedError";
        errored = !!lastAssistant?.info?.error && !aborted;
        const parts = Array.isArray(lastAssistant.parts) ? lastAssistant.parts : [];
        askingUser =
          parts.some((p) => isPendingQuestionToolPart(p)) ||
          asksUser(parts.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n"));
        // 层0（P1b）：同一次消息读取顺带提取用户原话——注入文本附摘录，续跑方不依赖
        // 已压缩的上下文即可对照原始请求查缺项。零额外 HTTP。
        asks = extractUserAsks(list);
      } catch (e) {
        // 末条消息不可得：保守不注入，但必须可见——契约漂移时这里会持续报错而非静默停摆
        console.error(TAG, "出口门禁：读取会话消息失败，跳过：", e?.message ?? e);
        return;
      }
      let isChild = false;
      let parentID = "";
      try {
        const sg = await withSessionTimeout(client.session.get({ path: { id: sid } }), 5000, "session.get");
        const sgRow = (sg as { data?: Record<string, unknown> } | null)?.data ?? sg;
        parentID = String((sgRow as { parentID?: unknown } | null)?.parentID ?? "");
        isChild = !!parentID;
        s.parentIDCache = parentID; // 定案缓存：parentID 会话生命周期内不变，供本地预检早退
        // session 行是当前会话选定的权威来源（插件 SDK 返回 {data,request,response}，旧形态裸行兜底）。
        const rowPin = promptPinOf(sgRow);
        if (rowPin.model || rowPin.agent) pinInfo = { ...(pinInfo ?? {}), ...rowPin };
      } catch (e) {
        isChild = true; // parentID 不可得 → 保守当子代理（子代理收口归父会话衔接，注入会引发文件竞争）
        console.error(TAG, "出口门禁：parentID 不可得，按子代理保守跳过：", e?.message ?? e);
      }
      if (isChild) {
        // v2 子代理终局聚合：子会话不注入（原豁免不变），未落定清单登记进父桶，
        // 由父侧 todowrite 回注 / 出口注入统一核对。aborted 子代理跳过登记：
        // 用户手停子任务的语义父侧已收到 runtime 通知，再聚合是重复噪音。
        // 已知边界：孙代聚合只到直接父一层（子-子代理罕见，不递归上报）。
        if (parentID && undone && !aborted) {
          if (registerChildUnsettled(sid, parentID, undone)) s.childReg = parentID; // 登记成功才记撤销锚点
        } else if (parentID && aborted && s.childReg) {
          // 审查修复：先登记后被中止的子代理 → 撤销父侧陈旧项（不撤销则父收到过期未落定提醒）
          removeChildUnsettled(parentID, sid);
          s.childReg = "";
        }
        return;
      }
      // 本地预检以实际输入即可定案的路径不变（isChild 已在上方提前返回，此处恒 false 为纵深防御）
      const fingerprint = exitNudgeFingerprint(own, kids);
      const v = exitGateVerdict(s, { now: Date.now(), hasWork, isChild: false, aborted, errored, askingUser, undone, children: kids, fingerprint, noList, verificationNeeded: verificationPending });
      if (!v.act) {
        if (v.reason === "nudge-cap") recordExitCap(s, undone, kids);
        return;
      }
      // 陈旧撤销竞态防护（审查修复）：kids 快照取自两次 await 之前，等待窗内子代理可能
      // 已补完并撤销父侧登记——发送前重查 pending，全撤且父自身也落定则放弃本次注入
      // （宁漏一次提醒，不拿陈旧清单烧额度）。no-checklist（P2 兜底）无 kids 快照问题，
      // 不受此早退影响。
      const pendingNow = pendingChildrenOf(s);
      const kidsSend = kids.filter((k) => pendingNow.some((n) => n.id === k.id));
      if (!undone && kidsSend.length === 0 && v.reason !== "no-checklist" && v.reason !== "verification-missing") return;
      if (qgDisabled()) return; // 读取消息/会话等 await 窗内被 KILO_QG_DISABLE=1：不得再注入
      const promptText = exitNudgeText(undone, (s.exitNudges ?? 0) + 1, v.reason, own.length, kidsSend, Date.now(), asks);
      // 发送成功才记账：失败不烧上限额度/版本提醒（审查 r1#8）
      await client.session.promptAsync({
        path: { id: sid },
        body: {
          ...(pinInfo?.model ? { model: pinInfo.model } : {}),
          ...(pinInfo?.variant ? { variant: pinInfo.variant } : {}),
          ...(pinInfo?.agent ? { agent: pinInfo.agent } : {}),
          parts: [{ type: "text", text: promptText }],
          messageID: `msg_quality_gate_exit_${sid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        },
      });
      if (v.reason === "verification-missing") {
        s.verifyNudgeV = s.codeEditV ?? 0;
        s.verifyNudgeAt = Date.now();
        if (noList) s.noListNudged = true; // 验证文案已要求补清单，避免同一 idle 再发第二条
      } else {
        s.exitNudges = (s.exitNudges ?? 0) + 1;
        s.exitNudgeAt = Date.now();
      }
      if (v.reason === "no-checklist") s.noListNudged = true; // 层0 兜底独立 cap：1 次/会话，烧过不再来
      // v2：仅标记本次注入文本实际覆盖（前 5 条）的子聚合项 reported——审查修复：
      // 标记范围大于送达范围会让未列出的子项被静默抑制（指纹变化 → 后续事件补报）；
      // 发送失败路径不到达此处，保持 unreported 等待下次事件重试
      for (const k of kidsSend.slice(0, 5)) {
        const e = s.childUnsettled instanceof Map ? s.childUnsettled.get(k.id) : null;
        if (e) e.reported = true;
      }
      console.error(`${TAG} 出口门禁注入(${v.reason}) session=${sid} ${v.reason === "verification-missing" ? `codeEditV=${s.verifyNudgeV}` : `nudge=${s.exitNudges}/${MAX_EXIT_NUDGES}`}`);
    } catch (e) {
      console.error(TAG, "exit gate check failed:", e?.message ?? e); // fail-open
    }
  }

  return {
    // 层 2 硬门禁（fail-closed 点之一，另一处是层 3 审查闭环）：编辑过代码文件 × 未验证/未登记跳过
    // → 否决 todowrite 的「全部标记完成」。报错即行动指引（跑验证或显式登记跳过）。
    "tool.execute.before": async (input, output) => {
      if (qgDisabled()) return;
      try {
        const tool0 = extractTool(input);
        if (tool0 === "bash" || tool0 === "shell" || tool0 === "background_process") { const sb = bucketOf(input); if (!sb.rootDir && directory) sb.rootDir = directory; } // 信任脚本 mtime 基线：命令类工具执行前建桶记 createdAt/rootDir
        if (tool0 !== "todowrite") return;
        const args = extractArgs(input, output);
        const todos = Array.isArray(args?.todos) ? args.todos : null;
        if (!todos || todos.length === 0) return;
        if (!todosSettledDone(todos)) return; // 只拦落定交付节点（completed，或 completed+cancelled 混合；全 cancelled 维持已接受残余）
        const s = bucketOf(input);
        const codeEdits = codeEditsOf(s);
        // 层 3 闭环硬阻断（交付前）：上轮审查未通过且其后没有任何新编辑（= 未尝试修复）→ 否决。
        // 修复过文件则放行本次 todowrite，由 after 钩子在交付节点重新审查（修复→再审循环）。
        // 触发口径与 after 钩子一致：高风险文件，或 ≥8 个代码文件（codeEdits 口径，2026-12-25 起 ≥8）——
        // 纯文档会话不送付费审查（层 2 同样豁免文档，口径对齐）。
        const complexEarly = isComplexDelivery(s, codeEdits);
        // 层 3 异步化闭环（2026-10-16）：审查在后台跑时，任何交付动作先等在途裁决落地
        // ——「裁决必达」由此保证；settleReviewOutcome 已在其 .then 完成状态迁移，落地后走下方 reviewPending 校验。
        // dual_review 建议项（2026-10-16）：加独立等待上限 780s（2026-11-23 聚合硬预留后重校：
        // runDualReview 硬上界 = 扇出窗口 options.timeout + 聚合硬预留（aggDeadline=max(wall,
        // now+reserve)，上限 240s，到点 askWithDeadline abort）+ fallback 保底 90s，
        // + 结算带宽（fs 级沉淀）；2026-12-23 配置 300s+240s+90s=630s → 780s 余量 150s
        //（上界须 ≤ 780s，由 test-dual-review-budget 锁定：timeout 回调到 >450s 即破约）；
        // 旧 600s 会在裁决落地前提前放弃）
        // ——审查若内部挂死，before 钩子不被一个永不结算的 promise 永久拦住；超时 fail-open 放行 + 账本留痕。
        // 必修②接入：等待前先收割超硬死线的在途（挂死指针不托住后续所有交付动作）
        if (complexEarly && (reapStaleInflight(s), s.reviewInFlight)) {
          const ref = s.reviewInFlight;
          const { settled } = await waitForReview(ref);
          // 超时不清指针：after 若仍在消费同一审查，不得再启动一轮造成双烧。
          if (settled) {
            if (s.reviewInFlight === ref) s.reviewInFlight = null;
          } else {
            recordDegradation(s, "层 3 在途审查等待达到共享截止（before）", "本轮按未审处理；保留指针防双烧，建议人工核对 diff");
          }
        }
        if (complexEarly && s.reviewPending && !hasAcceptMarker(s) && reviewPendingBlocks(s)) {
          const p = s.reviewPending;
          if (p.kind === "review-budget") {
            throw new Error(
              `[quality-gate] 层 3 审查预算终态：手动 dual_review 进程内预算已耗尽，已停止模型自动复审，不会自动开启下一轮审查。\n${pendingFixText(s)}\n\n` +
                `请人工复核验收标准与证据；确认接受残余风险则执行 echo "review-accepted: <原因>"（仅当前代码版本有效）后重试交付。`
            );
          }
          throw new Error(
            `[quality-gate] 层 3 闭环：双向审查未通过（${p.verdictLine || "有条件通过"}），存在未处理的必须修复项：\n${pendingFixText(s)}\n\n` +
              `二选一：① 修改代码逐条修复后重新标记全部完成——将自动触发第 ${s.reviewRounds + 1}/${MAX_REVIEW_ROUNDS} 轮审查（只改文档/配置不解除阻断）；` +
              `② 确认接受残余风险则执行 echo "review-accepted: <原因>"（可审计）后重试。`
          );
        }
        // 独立兜底：即使 pending 被其它记录占用/未命中阻断，预算终态在 active 期间仍禁止
        // 模型自动进入审查（reviewEntryDue 同时为 false），只留人工复核/当前版本 review-accepted。
        if (complexEarly && !hasAcceptMarker(s) && reviewBudgetActive(s)) {
          const budgetFix = s.reviewPending?.kind === "review-budget" && pendingFixText(s)
            ? pendingFixText(s)
            : "手动 dual_review 预算已耗尽：停止模型复审，由人工核对验收标准与证据；解除仅限人工复核或当前代码版本 echo \"review-accepted: <原因>\"。";
          throw new Error(
            `[quality-gate] 层 3 审查预算终态：手动 dual_review 进程内预算已耗尽，已停止模型自动复审，不会自动开启下一轮审查。\n${budgetFix}\n\n` +
              `请人工复核验收标准与证据；确认接受残余风险则执行 echo "review-accepted: <原因>"（仅当前代码版本有效）后重试交付。`
          );
        }
        if (codeEdits.length === 0) return; // 非代码编辑不受限
        if (hasSkipMarker(s)) return;
        // dist 新鲜度（内容指纹口径）：provider src 改了未重建 dist → 即使下面的验证 exit 0 也是旧行为
        // （fail-closed：先于 hasVerified 判定，防止「测试通过」掩盖过期产物）
        const provEdits = providerEditsOf(codeEdits);
        const stalePkgs = [];
        for (const pkg of provEdits.keys()) {
          const st = distStaleOf(directory || projectRoot, pkg, provEdits.get(pkg));
          if (st.error) recordDegradation(s, "dist 新鲜度探测异常（按新鲜放行）", `provider/${pkg}：${st.error}`);
          if (st.stale) stalePkgs.push(pkg);
        }
        if (stalePkgs.length > 0) {
          throw new Error(
            `[quality-gate] 层 2 dist 新鲜度：本会话编辑过 ${stalePkgs.map((p) => `provider/${p}/src`).join("、")}，` +
            `但对应 dist/index.js 未锚定当前 src 内容（构建指纹失配/过期）——验证跑的是旧行为，install -Check 也会拦截下发。` +
            `在 ${stalePkgs.map((p) => `provider/${p}`).join("、")} 跑 npm run build 重建后再标记全部完成；` +
            `确无法构建则执行 echo "verify-skipped: <原因>" 显式登记。`
          );
        }
        // 结果实证（P0-3）：只认末次代码编辑后 exit 0 的验证命令；
        // 跑过但失败 → 拦下要求修复重跑；exit 未知（契约落空/遮蔽形态）→ 降级旧口径放行
        if (hasVerified(s)) return;
        const failure = verifyFailureOf(s);
        if (failure) {
          throw new Error(
            `[quality-gate] 层 2 结果实证：验证命令已运行但失败（exit=${failure.exit}）：\n  ${failure.cmd.slice(0, 160)}\n` +
              `「跑过」不算数，要「跑赢」——修复后重跑该验证拿到 exit 0 再标记全部完成；` +
              `确无法验证则执行 echo "verify-skipped: <原因>" 显式登记。`
          );
        }
        if (hasRanVerify(s)) return; // 降级：有验证痕迹但退出码未知（fail-open，与旧口径一致）
        // 查漏补缺（2026-10-16）：区分「完全没跑」与「跑了但带遮蔽（exit 恒 0 不可信）」——
        // 后者的行动指引是去掉遮蔽重跑，不是「去跑一次」（文案失准会误导模型重复原命令）
        const maskedOnly = (s.commands ?? []).some((c) => cmdIsVerify(c));
        const names = codeEdits.slice(0, 3).map((f) => f.split(/[\\/]/).pop()).join(", ");
        throw new Error(
          maskedOnly
            ? `[quality-gate] 层 2 硬门禁：检测到验证命令但带遮蔽形态（如 || true / 非透传管道，退出码恒 0 不可信，不算「跑赢」）。` +
              `去掉遮蔽直接跑（如 npm test），或确认无法验证时执行 echo "verify-skipped: <原因>" 显式登记后重试。`
            : `[quality-gate] 层 2 硬门禁：本次会话编辑过 ${codeEdits.length} 个代码文件（${names}${codeEdits.length > 3 ? " 等" : ""}），` +
              `但未运行任何测试/静态检查命令，todo 不允许标记为全部完成。二选一：` +
              `① 真跑验证（npm test / npx tsc --noEmit / ruff check 等，贴出命令与结果，「应该能过」不算）；` +
              `② 确认无法验证时显式登记跳过原因——执行 echo "verify-skipped: <原因>" 后重试标记（跳过会被审计）。`
        );
      } catch (e) {
        // 门禁报错本身就是否决信号，必须重抛；其余异常 fail-open 不拦
        if (String(e?.message ?? e).includes("[quality-gate]")) throw e;
        console.error(TAG, "before-gate failed:", e?.message ?? e);
      }
    },

    "tool.execute.after": async (input, output) => {
      if (qgDisabled()) {
        // 2026-12-23 查漏：禁用只抑制提醒/审查/诊断，仍做轻量编辑记账——否则禁用期代码编辑
        // 不推进 codeEditV/edited，去环境变量后 dualReviewedAtCodeEditV===codeEditV 假成立，
        // 禁用期间的未审改动会被当成已审免审放行（fail-open）。记账不注入任何输出/提醒。
        try {
          const tool = extractTool(input);
          if (tool === "edit" || tool === "write") {
            const args = extractArgs(input, output);
            const file = String(args?.filePath ?? args?.path ?? "");
            if (file) {
              const s = bucketOf(input);
              rememberEdit(s, file);
              // 高风险登记同样不能省：禁用期只改 1~2 个高风险文件时，恢复后 codeEdits<8
              // 无法靠文件数触发层 3，缺此登记会漏审（与正常分支同口径）
              if (isHighRiskFile(file)) addHighRisk(s, file);
            }
          }
        } catch {}
        return;
      }
      try {
        const tool = extractTool(input);
        const args = extractArgs(input, output);
        const s = bucketOf(input);
        if (!s.rootDir && directory) s.rootDir = directory;

        // ① 记录 bash 命令（脱敏后入证据池 + 验证判定）；P0-3 同时采集退出码
        //    （三段契约防御，拿不到=undefined，层 2 降级旧口径）
        if (tool === "bash" || tool === "shell") {
          const cmd = typeof args === "string" ? args : String(args?.command ?? "");
          const exit = exitCodeOf(output);
          rememberCommand(s, cmd, exit, s.codeEditV ?? 0, exit === undefined && outputShowsFailure(toolOutputText(output)));
          return;
        }

        // ①'  background_process 验证记账（2026-12-25 查漏 A1）：后台跑完的测试/验证同口径入池
        if (tool === "background_process") {
          backgroundVerifyUpdate(s, args, output);
          return;
        }

        // ①' 检索工具痕迹入证据池（层 1：纯调研任务的执行痕迹）
        if (["read", "grep", "glob", "list"].includes(tool)) {
          rememberRead(s, tool, args);
          return;
        }

        // ①''' 委派痕迹入证据（C 修复「高风险越级提醒」的探测依据）：
        // 该提醒判定「本会话是否已有 general/task 委派痕迹」——但 task/agent_manager 调用的
        // 子代理名只在工具参数里，不落到 commands/reads/edited 任一处。此处显式登记到专用
        // s.delegated（不复用 reads——防用户路径伪造），且**不 return**（不阻断本工具其它
        // 通用登记路径，2026-09-26 层 3 审查必须修复项：after 早退会漏记副作用）。
        if (isDelegateCall(tool)) {
          const hint = String(args?.subagent_type ?? args?.description ?? args?.name ?? tool).slice(0, 120);
          s.delegated.push(`${String(tool).toLowerCase()} ${hint}`);
          if (s.delegated.length > 50) s.delegated.shift(); // 有界：防长会话无限累积
        }

        // ①'' dual_review 调用登记（层 3 自动闭环：完成节点查此标志）
        // 手动补审同时清 reviewPending：显式复审过的会话不应再被 before 钩子按旧裁决误拦。
        // 图纸/交付分流（2026-09-26）：写码前调 dual_review 审的是「验收清单+方案」（图纸），
        // 不得豁免写码后的交付自动审查（INSTRUCTIONS「图纸审查不计入交付审查豁免」的代码支撑）——
        // 只有发生过代码编辑（codeEditV>0）的审查才视为交付期审查置 dualReviewed。
        // 手动补审通过 = 显式复审闭环（审查建议项）：同步清零失败计数，否则两败阻断后
        // 手动补审通过，后续 codeEditV 前进仍被 reviewRetryAllowed 的 count 闸抑制——
        // 「人工已确认通过」却永远失去自动重审，语义矛盾。
        // C1 修复（2026-09-27 层 3 补审漏洞）：豁免绑定审查时的代码版本 dualReviewedAtCodeEditV——
        // 手动补审后继续编辑代码（codeEditV 前进）→ 交付节点版本不对齐 → 自动审查照常触发，
        // 「审查时点之后的新改动」绝不静默跳审（subject 可能窄于全量 diff，旧裁决不覆盖新 diff）。
        if (tool === "dual_review") {
          const outcome = manualReviewOutcome(output);
          if (outcome === "budget") {
            // 手动预算耗尽（仅进程内预算 JSON 精确命中）：记账但绝不当 pass；fresh PASS 不撤销。
            const payload = manualBudgetPayloadOf(output);
            const cev = s.codeEditV ?? 0;
            const freshPass = !!s.dualReviewed && (s.dualReviewedAtCodeEditV ?? -1) === cev;
            recordDegradation(s, "手动 dual_review 进程内预算耗尽（budget_exhausted）",
              `scope=${String(payload?.scope ?? "unknown")}；停止模型自动复审，需人工复核或当前代码版本 review-accepted`);
            if (cev > 0 && !freshPass) {
              const rawRetry = Number(payload?.retryAfterMs);
              const retryMs = Number.isFinite(rawRetry) && rawRetry > 0
                ? Math.max(MANUAL_BUDGET_RETRY_FLOOR_MS, Math.min(Math.ceil(rawRetry), MANUAL_BUDGET_RETRY_CAP_MS))
                : MANUAL_BUDGET_RETRY_CAP_MS;
              invalidateReviewWork(s);
              s.reviewBudgetUntil = Date.now() + retryMs;
              s.reviewBudgetCodeEditV = cev;
              // 已有其它 pending 保留原语义；否则挂 budget 专用 pending 供 before 阻断与审计。
              if (!s.reviewPending) {
                s.reviewPending = {
                  kind: "review-budget",
                  editVersion: s.editVersion ?? 0,
                  codeEditV: cev,
                  verdictLine: "手动审查预算耗尽",
                  fixSection: "手动 dual_review 预算已耗尽：停止模型复审，只能人工核对验收标准与证据，或针对当前代码版本执行 echo \"review-accepted: <原因>\" 显式接受风险。",
                };
              }
            }
            return;
          }
          if (outcome !== "pass") {
            // 失败裁决要撤销旧豁免：否则同一代码版本的 FAIL 会挡住下一次自动重审。
            if (outcome === "fail" && (s.codeEditV ?? 0) > 0) {
              const text = toolOutputText(output);
              const v = parseReviewVerdict(text);
              // 先取旧真实 pending 再失效在途审查，确保合并旧必修项不受清理影响。
              const oldReal = hasRealFixPending(s);
              const oldFix = oldReal ? pendingFixText(s) : "";
              const oldVerdict = oldReal ? String(s.reviewPending?.verdictLine ?? "").trim() : "";
              s.dualReviewed = false;
              s.dualReviewedAtCodeEditV = -1;
              // 人工 FAIL 是对同一 diff 的更新裁决：旧自动 PASS 与在途审查必须同时撤销，
              // 否则下一次交付只回显旧 PASS，或迟到的后台结算清除新的失败状态。
              invalidateReviewWork(s);
              // 手动 FAIL 给出具体必须修复项时，以普通 FAIL pending 阻断当前版本并清除预算终态；
              // 否则 before 只剩「预算耗尽」提示，模型拿不到具体残余项，且新版本重审资格被旧计数压制。
              // 未提取到具体条目（缺段/空白/「无」）时只留阻断占位，标 fixIsPlaceholder 防其被注入/沉淀为真实残余。
              // 若已有真实 FAIL pending，保留并合并旧条目，避免新的占位/短清单覆盖仍有效残余。
              const rawFix = String(v.fixSectionFull ?? v.fixSection ?? "");
              const concreteFix = rawFix.trim().length > 0 && !isPlaceholderFix(rawFix);
              const combinedFix = concreteFix
                ? (oldReal ? mergeFixEntries(oldFix, rawFix) : rawFix)
                : (oldReal ? oldFix : "手动 dual_review 裁决未通过，但未提取到具体的「必须修复项」；请查看审查输出并人工核对修复。");
              const placeholder = !concreteFix && !oldReal;
              s.reviewPending = {
                editVersion: s.editVersion ?? 0,
                codeEditV: s.codeEditV ?? 0,
                verdictLine: clipCodePoints(v.verdictLine || oldVerdict || "手动审查未通过", 100),
                fixSection: clipFixText(combinedFix, 600),
                fixSectionFull: combinedFix,
                ...(placeholder ? { fixIsPlaceholder: true } : {}),
              };
              s.reviewRounds = 0;
              s.reviewFailedAtCodeEditV = 0;
              s.reviewFailedAtRound = 0;
              s.reviewFailedCount = 0;
              s.reviewLastOutcome = null;
              s.reviewBudgetUntil = 0;
              s.reviewBudgetCodeEditV = 0;
            }
            recordDegradation(
              s,
              `手动 dual_review 未计入补审（${outcome}）`,
              outcome === "fail" && (s.codeEditV ?? 0) > 0
                ? (s.reviewPending?.fixIsPlaceholder ? "当前版本已置占位阻断 pending（未提取到具体必修项）；预算终态清除" : "已写入当前代码版本 FAIL pending（含具体必须修复项），预算终态清除；修复后自动重审")
                : "reviewPending/失败计数保持原状，交付门禁继续生效",
            );
            return;
          }
          if ((s.codeEditV ?? 0) > 0) {
            invalidateReviewWork(s); // 人工 PASS 同样取代旧在途审查，防迟到 FAIL 反向覆盖
            s.dualReviewed = true;
            s.dualReviewedAtCodeEditV = s.codeEditV;
            // 同一代码版本下的真实 FAIL 未修完时，人工 PASS 不能清掉它；必须改代码重审或显式接受。
            const keepRealPending = hasRealFixPending(s) && (s.reviewPending?.codeEditV ?? -1) === (s.codeEditV ?? 0);
            if (!keepRealPending) s.reviewPending = null;
            s.reviewRounds = 0;
            s.reviewFailedAtCodeEditV = 0;
            s.reviewFailedAtRound = 0;
            s.reviewFailedCount = 0;
            s.reviewLastOutcome = null; // 人工补审重置终态标记：后续按「从未失败」口径起算
            s.reviewBudgetUntil = 0; // 人工有效 PASS 解除预算终态
            s.reviewBudgetCodeEditV = 0;
          } else {
            s.planReviewed = true;
          }
          return;
        }

        // ② 记录编辑 + 异步防抖静态检查（P0-1：编辑路径零阻塞，诊断由交付节点冲刷回注）
        if (tool === "edit" || tool === "write") {
          const file = String(args?.filePath ?? args?.path ?? "");
          if (file) {
            rememberEdit(s, file);
            // 层 3 高风险触发登记（isComplexDelivery 依赖 s.highRisk.size>0）：高风险文件命中
            // 即触发交付审查，文件数无关——此登记与下方提醒是两件事，绝不可互相替代（曾误删）。
            if (isHighRiskFile(file)) addHighRisk(s, file);
            // C 修复（高风险越级提醒，一次性）：高风险文件由主 agent 直接编辑，但会话里
            // 没有任何委派痕迹（task/general）→ 与 INSTRUCTIONS「高风险实现委派 general@max」
            // 路由冲突，提醒一次由模型自行决断（提醒不拦截，宁漏报不误报——
            // 委派痕迹探测基于命令文本，无法覆盖所有委派形态）。
            if (isHighRiskFile(file) && !s.highRiskDelegated) {
              s.highRiskDelegated = true; // 一次性封顶，重复编辑不重复提醒
              // 只认显式委派登记（①''' 落池的 s.delegated）——独立数组 + 前缀标记，
              // 不复用 reads 松散匹配（edited 里的路径 src/task-runner.ts 会假性抑制提醒）。
              const delegated = (s.delegated ?? []).length > 0;
              if (!delegated) {
                appendToResult(
                  output,
                  `\n${TAG} ⚠️ 高风险文件提醒：正在直接编辑高风险路径（${file.split(/[\\/]/).pop()}）。` +
                    `INSTRUCTIONS 约定高风险实现应委派 general（高执行档）执行——若是小幅机械修补可直接继续，` +
                    `若是高风险实现主体请停下委派；忽略本提醒继续即可（只提醒这一次）。`
                );
              }
            }
            if (isDiagnosable(file)) { // 只有可诊断后缀入队：文档/其他后缀不空转防抖队列
              s.pendingDiags.add(file); // 刚写过 mtime 必变，mtime 缓存必失效 → 一律入队防抖
              scheduleDiags(s, directory || projectRoot);
            }
          }
          return;
        }

        // ③ todowrite：步骤符合性核对 + 测试缺口检测 + 层 3 双向审查自动执行
        if (tool === "todowrite") {
          const todos = Array.isArray(args?.todos) ? args.todos : null;
          if (!todos) return;
          const pool = evidencePool(s);
          const suspicious = auditTodos(s.lastTodos, todos, pool);
          s.lastTodos = todos.map((t) => ({ content: t?.content ?? "", status: t?.status ?? "" }));

          const notes = [];
          if (suspicious.length > 0) {
            notes.push(
              `⚠️ 步骤符合性核对：以下条目标记 completed 但未发现对应执行痕迹（bash/编辑/检索），` +
                `请补做或明确说明，不要留空口声明：\n` +
                suspicious.map((x) => `  - ${x}`).join("\n")
            );
          }
          // v2 子代理终局聚合（todowrite 回注通道）：工具结果直达模型视野，标注后记
          // reported——同集合不再走出口注入重复烧额度；无后续 todowrite 的子项仍由出口路径兜底
          const kidsView = pendingChildrenOf(s);
          if (kidsView.length > 0) {
            notes.push(
              `ℹ️ 子代理终局未落定清单（续派/收口前逐条核对，不得默认「报告=完成」）：${childUnsettledText(kidsView)}——` +
                `已完成请核对其实际产物后在交付说明注明；未完成重新派发补完（有 task_id 的同会话续跑）。`
            );
            // 只标记回注文本实际展示的前 5 条（childUnsettledText 同界）——未展示的
            // 保持 unreported，由出口注入补报（审查修复：标记范围不得大于送达范围）
            for (const k of kidsView.slice(0, 5)) {
              const e = s.childUnsettled instanceof Map ? s.childUnsettled.get(k.id) : null;
              if (e) e.reported = true;
            }
          }
          const codeEdits = codeEditsOf(s);
          const allDone = todosSettledDone(todos);
          // 2026-10-16 交付节点并行化：flushDiags / diff→test 核对 / messages→reviewSubject
          // 三个互不依赖的慢操作（最坏 30s + 15s + diff 5~10s 串行）改为一次发起、取最大墙钟；
          // 消费点保持原位（回注顺序不变）。进入条件（complex/reviewEntry）均为纯本地可算状态，
          // 提前计算值与原位置计算一致（中途无相关状态变更）。
          const complex = isComplexDelivery(s, codeEdits);
          // 查漏补缺三轮（2026-10-27）：启动资格收敛为 reviewEntryDue 单点——
          // 原 `(!dualReviewedFresh || reviewRetryAllowed)` 的 OR 会让连续失败达上限后的
          // 新代码编辑绕过 count 闸继续自动重烧（详见函数注释）。
          const reviewEntry = allDone && complex && !hasAcceptMarker(s) && reviewEntryDue(s);
          let flushP = null, testRefP = null, testRefDropped = 0, subjectP = null, subjectTookMs = 0;
          if (allDone) {
            // ⑥ 部署≠生效检测（节流，fail-open）：运行中进程可能还在执行旧插件逻辑
            probeStaleDeploy(s);
            flushP = (async () => {
              try {
                return await flushDiags(s, directory || projectRoot);
              } catch (e) {
                console.error(TAG, "flush diags failed:", e?.message ?? e);
                recordDegradation(s, "交付冲刷异常（诊断可能缺失）", String(e?.message ?? e).slice(0, 120));
                return null;
              }
            })();
          }
          if (allDone && codeEdits.length > 0 && (hasVerified(s) || hasSkipMarker(s))) {
            const { names, dropped } = moduleBasenamesOf(codeEdits);
            testRefDropped = dropped;
            testRefP = hasTestRefFor(directory || projectRoot, names).catch((e) => {
              console.error(TAG, "test-ref check failed:", e?.message ?? e); // fail-open：断言异常不拦交付
              return null;
            });
          }
          if (reviewEntry) {
            const editedList = [...s.edited].slice(0, 30).join("\n");
            const subjectT0 = Date.now(); // 查漏补缺二轮：素材预取计时起点（启动消息的预取耗时口径）
            subjectP = (async () => {
              // 层0 需求真源（P1a，2026-10-13）：审查素材并入用户原始请求。拉取失败 fail-open 退回纯清单锚点。
              // 2026-10-16 补 5s 超时（原无界 HTTP 阻塞可挂在交付节点，kimi-k3 审查 catch）。
              let userAsks = [];
              // 会话执行模型（原「作者模型」口径，2026-12-11 终审）：只认运行时最近一条
              // user/assistant 消息的 modelID（与 dual-review.sessionModelOf 同一函数），
              // 取不到留空 → 审查标注不落、不回退配置；仅用于标注，不参与路由。
              let mainModel = "";
              const configPin = strictSinglePin();
              const agentHintSingle = String(input?.agent ?? "").toLowerCase() === "single" || !!configPin;
              let singleInfo = { isSingle: agentHintSingle, pin: configPin, providerID: configPin ? "openllamas" : "", routable: !!configPin, blocked: false };
              const unknownSingle = () => {
                // 会话类型不可判定时不能冒险把 diff 发至多模型；严格配置钉扎可继续同源审查，
                // 其余按未审交付要求显式接受/人工复核。
                singleInfo = { isSingle: true, pin: configPin, providerID: configPin ? "openllamas" : "", routable: !!configPin, blocked: !configPin, unknown: true };
              };
              try {
                if (client && typeof client.session?.messages === "function" && input?.sessionID) {
                  const res = await withSessionTimeout(
                    client.session.messages({ path: { id: String(input.sessionID) } }),
                    5000,
                    "session.messages",
                  );
                  userAsks = extractUserAsks(res);
                  mainModel = latestModelIdOf(res);
                  const info = singleSessionInfoOf(res);
                  singleInfo = { ...info, pin: info.pin || configPin, isSingle: info.isSingle || agentHintSingle };
                  if (singleInfo.isSingle && !singleInfo.pin && !singleInfo.providerID &&
                    typeof client.session?.get === "function") {
                    try {
                      const sg = await withSessionTimeout(client.session.get({ path: { id: String(input.sessionID) } }), 5000, "session.get");
                      // 消息已判定 single：session.get 缺 agent 字段也按 single 解析，
                      // 否则其中的模型字段会丢（pin 空 → 被误判不可路由）。
                      const sgData = sg?.data ?? sg ?? {};
                      const info2 = singleSessionInfoOf([{ info: { ...sgData, agent: "single" } }]);
                      if (info2.pin || info2.providerID) {
                        singleInfo = { ...singleInfo, pin: info2.pin, providerID: info2.providerID, routable: info2.routable };
                      }
                    } catch { /* 消息已给出 single 但缺模型；session.get 失败 → 后续按不可路由处理 */ }
                  }
                } else if (client && typeof client.session?.get === "function" && input?.sessionID) {
                  // 消息接口不可用：用 session.get 的 agent/model 兜底判定 single，避免混模型。
                  try {
                    const sg = await withSessionTimeout(client.session.get({ path: { id: String(input.sessionID) } }), 5000, "session.get");
                    // 与 dual-review 同口径：agent 提示已知 single 时，session.get 缺 agent
                    // 字段也强制按 single 解析，防模型字段丢失被误判不可路由。
                    const sgData = sg?.data ?? sg ?? {};
                    const info = singleSessionInfoOf([{ info: agentHintSingle ? { ...sgData, agent: "single" } : sgData }]);
                    if (info.isSingle || agentHintSingle) singleInfo = { ...info, pin: info.pin || configPin, isSingle: true };
                  } catch { unknownSingle(); }
                }
              } catch {
                /* fail-open：退回纯清单锚点；但 single 判定不能丢——消息接口失败时用
                   session.get 的 agent/model 兜底，避免把单模型会话误当普通会话混用其他模型。 */
                try {
                  if (client && typeof client.session?.get === "function" && input?.sessionID) {
                    const sg = await withSessionTimeout(client.session.get({ path: { id: String(input.sessionID) } }), 5000, "session.get");
                    const sgData = sg?.data ?? sg ?? {};
                    const info = singleSessionInfoOf([{ info: agentHintSingle ? { ...sgData, agent: "single" } : sgData }]);
                    if (info.isSingle || agentHintSingle) singleInfo = { ...info, pin: info.pin || configPin, isSingle: true };
                  }
                } catch { unknownSingle(); }
              }
              if (!client || !input?.sessionID ||
                (typeof client.session?.messages !== "function" && typeof client.session?.get !== "function")) {
                unknownSingle();
              }
              // 版本快照在 reviewSubject 调用前本地捕获：素材生成期间并发编辑钩子可能推进
              // editVersion/codeEditV，不能用等待结束后的 s 当前值给旧素材背书新版本。
              const snapEditV = s.editVersion ?? 0;
              const snapCodeEditV = s.codeEditV ?? 0;
              const subjectOut = {};
              // 根路径必须用本工厂闭包参数 directory 而非模块级 projectRoot：多项目/多窗口共享同一 Kilo 宿主进程时，
              // 后初始化项目的工厂会覆盖模块级 projectRoot，导致跨项目过滤光 s.edited 而误走「git diff 不可得」降级。
              const subj = await reviewSubject(directory || projectRoot, s, editedList, userAsks, subjectOut);
              subjectTookMs = Date.now() - subjectT0;
              return {
                subject: subj,
                singleInfo,
                mainModel,
                editVersion: snapEditV,
                codeEditV: snapCodeEditV,
                materialDigest: subjectOut.materialDigest ?? "",
              };
            })();
          }
          // C 修复：完成过半的漂移自检（一次性）——对照验收清单自查方向，
          // 把镀金/漏项/漂移拦在半程而非交付审查（s.driftChecked 保证零重复提醒）
          if (!allDone && driftCheckDue(s)) {
            s.driftChecked = true;
            notes.push(
              `🧭 进度过半自查：对照验收清单（首条 todo）逐条核对——当前改动是否仍指向原验收标准？` +
                `有无镀金/漏项/方向漂移？发现偏离立即纠正，不要拖到交付审查。`
            );
          }
          if (allDone) flushExitTelemetry(s);
          // P0-1b：交付节点强制冲刷积压诊断（编辑已零阻塞，成本集中在此付一次）
          if (flushP) {
            const flushText = await flushP;
            if (flushText) {
              notes.push(`⚠️ ${flushText}`);
              console.error(`${TAG} 交付冲刷：后台静态检查有未修复诊断，已回注`);
            }
          }
          if (codeEdits.length > 0 && !hasRanVerify(s)) {
            if (hasSkipMarker(s)) {
              recordDegradation(s, "验证显式跳过（verify-skipped）", "原因见命令记录");
              notes.push(
                `ℹ️ 已登记跳过验证（verify-skipped，原因在命令记录中可审计）——交付说明必须引用该原因。`
              );
            } else {
              // 兜底：正常情况下 before 硬门禁已否决此状态；若 before 契约失效仍在此警告
              // 查漏补缺：遮蔽形态（exit 恒 0 不可信）与「完全没跑」区分提示
              const maskedOnly = (s.commands ?? []).some((c) => cmdIsVerify(c));
              notes.push(
                maskedOnly
                  ? `⚠️ 测试缺口：验证命令均带遮蔽形态（如 || true / 非透传管道，退出码恒 0 不可信，不算跑赢）。` +
                    `去掉遮蔽直接重跑，或 echo "verify-skipped: 原因" 显式登记。`
                  : `⚠️ 测试缺口：本次会话已编辑 ${codeEdits.length} 个代码文件，但未跑过任何测试/静态检查命令。` +
                    `交付前必须真跑（贴出命令与结果，「应该能过」不算）；确无法验证则 echo "verify-skipped: 原因" 显式登记。`
              );
            }
          } else if (codeEdits.length > 0 && !hasVerified(s) && !hasSkipMarker(s)) {
            // 「跑过」但没「跑赢」且未被 before 拦下（= 退出码未知降级放行）→ 提示性回注
            const failure = verifyFailureOf(s);
            if (failure) {
              notes.push(
                `⚠️ 结果实证：验证命令运行失败（exit=${failure.exit}）：${failure.cmd.slice(0, 160)}。` +
                  `修复后重跑拿到 exit 0 再交付，「跑过」不算数。`
              );
            } else {
              recordDegradation(s, "验证退出码未知（降级旧口径放行）", "钩子契约未采集到退出码");
              notes.push(
                `ℹ️ 验证命令退出码未知（钩子契约未采集到），本次按旧口径放行——建议贴出验证输出佐证。`
              );
            }
          }
          // diff→test 关联断言（只警告不拦截，fail-open）：跑赢 ≠ 测到了——
          // 编辑过的代码模块在测试目录无任何引用 → 关键路径疑似未覆盖，绿灯也是侥幸。
          // 仅在已跑赢（或显式跳过）时核对：没跑测试的场景层 2 已拦，此处不重复噪音。
          if (testRefP) {
            const res = await testRefP;
            if (res) {
              const dropped = testRefDropped;
              if (!res.skip && res.missing.length > 0) {
                notes.push(
                  `⚠️ diff→test 关联断言：以下编辑过的代码模块在测试文件中无任何引用：` +
                    `${res.missing.join(", ")}——测试绿灯可能未覆盖这些改动路径。` +
                    `确认已有测试覆盖（改名/间接调用请在交付说明说明），或补一条对应测试再交付。` +
                    (dropped > 0 ? `（核对上限 ${TEST_REF_LIMIT}，另有 ${dropped} 个模块未核对）` : "")
                );
              } else if (!res.skip && dropped > 0) {
                notes.push(
                  `ℹ️ diff→test 关联断言：核对上限 ${TEST_REF_LIMIT}，另有 ${dropped} 个编辑模块未核对（前 ${TEST_REF_LIMIT} 个均有关联测试）。`
                );
              }
            }
          }
          if (allDone && hasAcceptMarker(s) && hasRealFixPending(s)) {
            // ⑤：review-accepted 带残余项交付 → 同样沉淀（显式接受 ≠ 残余项消失）
            const prevFix = pendingResidualText(s);
            const persisted = await persistResidualSafe(prevFix);
            recordDegradation(s, `残余风险显式接受（review-accepted）${persisted ? "（残余项已沉淀项目记忆 Open Questions）" : "（残余项沉淀失败）"}`, prevFix);
          }
          if (allDone && hasAcceptMarker(s) && !s.reviewPending && !s.dualReviewed && isComplexDelivery(s, codeEdits)) {
            // ⑦ 补口：accept 早于任何审查（无 reviewPending、无裁决）——「接受了不存在的残余」
            // 或纯规避审查，必须留痕可见
            recordDegradation(s, "review-accepted 但从未生成审查裁决", "显式接受先于审查执行，接受对象不明——建议交付后人工补审");
          }

          // 层 3 全自动执行 + 闭环：todo 全部 completed（交付节点）+ 高风险/复杂改动
          // + 本会话审查未通过/未做过 → 插件直调 runDualReview（正反审查+裁决）。
          // 闭环语义：裁决未通过 → 记录 must-fix 并阻断交付（before 钩子），
          // 修复后重新标记完成 → 自动再审；通过才置 dualReviewed。
          // 轮次上限（MAX_REVIEW_ROUNDS）后仍不过 → 放行并回注残余项（升级人工，防死循环）。
          // 无法解析的裁决（上游失败等）→ fail-open 不阻断（质量降质但不卡交付）。
          // P0-2 素材缓存（缓存键完整版，2026-09-22 三模型裁决必须项）：
          // 键 = 审查器指纹（审查器版本 + 配置模型三元组，reviewerFingerprint 提供）
          //   + 素材 sha1。改 prompt/换模型后指纹即变，缓存失效——绝不为同一份 diff
          // 复用异构模型的旧裁决；指纹不可得（配置读失败）→ 键掺时变值保证不命中，
          // 宁可重烧一次审查也不冒陈旧裁决风险。
          // 2026-10-16：complex/dualReviewedFresh/reviewEntry 已上移并行预取段（与本处口径一致）；
          // 素材（messages→reviewSubject）已在前面随慢操作组并行预取，这里只取结果。
          // 层 3 有界交付闭环（2026-12-11 终审简化）：审查执行后在当前完成节点等待并直接回显，
          // 不再依赖「下一次交付动作」才能看到 PASS。等待使用 startedAt+780s 的共享绝对截止；
          // 超时作废世代并要求人工复核/显式接受，晚到结果不得覆盖新状态。无 idle 投递状态机。
          if (reviewEntry && !s.reviewStarting) {
            // dual_review 必修项②（2026-10-16）：首启在 await subjectP 预取期间无「审查已启动」
            // 标记，同会话并发交付动作可复入本块双烧审查/互相覆盖指针——reviewStarting 互斥
            // 挡住并行复入（try/finally 保证任何退出路径都释放，防标记残留卡死后续审查）。
            s.reviewStarting = true;
            try {
            const prefetched = await subjectP;
            if (qgDisabled()) return; // 素材预取 await 期间被禁用：不启动审查也不回注
            // 二轮审查建议项：启动失败同步兜底的版本绑定用预取快照的 codeEditV——subjectP
            // await 期间并发编辑钩子可能推进 s.codeEditV，若用结算时刻当前值会重引
            // 「审查期间新编辑被旧裁决豁免」的缺陷；无快照（异常/旧路径）才退回当前值。
            const startAttemptV = prefetched && typeof prefetched === "object" && typeof prefetched.codeEditV === "number"
              ? prefetched.codeEditV
              : (s.codeEditV ?? 0);
            const subject = String(
              prefetched && typeof prefetched === "object" ? prefetched.subject ?? "" : prefetched ?? "",
            );
            const singleInfo = prefetched && typeof prefetched === "object" && prefetched.singleInfo
              ? prefetched.singleInfo
              : { isSingle: false, pin: "", providerID: "", routable: false, blocked: false };
            // 会话执行模型（2026-12-11 终审）：取不到为空串 → 不标注；single 路径把钉扎模型
            // 同时作为 main_model 传入（全席即该模型，标注不缺席）。
            const mainModel = prefetched && typeof prefetched === "object" ? String(prefetched.mainModel ?? "") : "";
    const mainNormalized = normalizeModelPin(mainModel);
            // ⑦ 补口：git 失败降级为会话证据池——审查视野缩水必须可见
            if (subject.includes("会话内执行过的命令")) {
              recordDegradation(s, "审查素材降级（git diff 不可得）", "退化为会话证据池，审查视野受限——建议人工核对 diff");
            }
            let drExport = null;
            let reviewerFp = "";
            try {
              drExport = (await import("./dual-review"))._export;
              reviewerFp = await drExport.reviewerFingerprint(undefined, singleInfo.pin, singleInfo.pin ? "" : mainNormalized);
            } catch (e) {
              reviewerFp = `fp-unavailable-${Date.now()}`;
              console.error(TAG, "审查器指纹不可得（缓存本次不复用）:", e?.message ?? e);
            }
            const subjectKey = reviewCacheKeyOf(reviewerFp, {
              editVersion: (prefetched && typeof prefetched === "object" ? prefetched.editVersion : undefined) ?? s.editVersion,
              codeEditV: (prefetched && typeof prefetched === "object" ? prefetched.codeEditV : undefined) ?? s.codeEditV,
              materialDigest: prefetched && typeof prefetched === "object" ? prefetched.materialDigest : "",
            });
            const singleUnroutable = !!singleInfo.isSingle && !singleInfo.pin;
            if (singleUnroutable) {
              // 切换模型供应商后，旧模型在途审查对新状态已经无效；先作废世代与指针，
              // 再写 unreviewed pending，防迟到 PASS 清掉阻断。
              invalidateReviewWork(s);
              await requireUnreviewedAcceptance(
                s,
                (t) => appendToResult(output, t),
                startAttemptV,
                singleInfo.unknown ? "会话模型隔离状态不可判定（本地 session API 不可用）" : "单模型选定模型无法经 openllamas 网关路由",
                directory || projectRoot,
              );
            } else {
            // 单模型可路由或普通会话：照常消费/启动审查（下方保持原有缩进以减少 diff）。
            // 在途审查消费（查漏补缺 2026-10-16）：等待上限 780s 与 before 钩子同口径——
            // 覆盖 runDualReview 最坏墙钟（扇出 timeoutMs + 聚合预留 ≤240s + 90s 保底 + 结算带宽；现配置 630s）；
            // 超时不清指针、不重启（防与未落地审查双烧）；下次交付动作继续等待/闭环。
            let inflightKey = null;
            let inflightSkip = false;
            let inflightRes = null;
            let inflightRef = null;
            reapStaleInflight(s); // 必修②接入：消费前先收割超硬死线的在途
            if (s.reviewInFlight) {
              const ref = s.reviewInFlight;
              inflightRef = ref;
              if (qgDisabled()) return; // 在途等待前被禁用：不阻塞交付、不回注
              const waited = await waitForReview(ref);
              if (qgDisabled()) return; // 等待窗内被禁用：放弃本轮回注（审查 promise 后台照常结算）
              const settled = waited.settled;
              if (!settled) {
                inflightSkip = true;
                recordDegradation(s, "层 3 在途审查等待达到共享截止（交付节点）", "本轮不重复启动防双烧；审查尚未完成，需人工核对或显式接受");
              } else {
                if (s.reviewInFlight === ref) s.reviewInFlight = null;
                inflightKey = ref.key;
                inflightRes = waited.result;
                const r = inflightRes;
                if (ref.key === subjectKey && r?.ok) {
                  appendToResult(output, `\n${TAG} 层 3 双向审查（异步完成）\n${r.v}`);
                } else if (ref.key === subjectKey) {
                  // 失败不再静默：fail-open 路径（错误/inconclusive）也即时一句话回显，
                  // 细节走降级账本汇总与 stderr 日志
                  appendToResult(output, `\n${TAG} ⚠️ 在途审查落地为未通过/失败结果（见下方账本汇总与阻断提示）。`);
                } else if (r?.ok) {
                  appendToResult(output, `\n${TAG} ℹ️ 在途审查（针对变更前素材）已完成；当前素材按新轮继续。`);
                }
              }
            }
            if (inflightSkip) {
              // 防双烧：在途审查未在等待上限内落地时，本轮不启动新审查
            } else if (inflightKey === subjectKey && !shouldRestartAfterConsume(
              s, inflightKey, subjectKey, inflightRes,
              (s.codeEditV ?? 0) > (inflightRef?.codeEditV ?? 0),
            )) {
              // 同一素材的在途裁决已消费（pass→缓存已由 settle 写入；fail→reviewPending 由 before 阻断），
              // 本轮不重放缓存显示、也不重启审查。已结算 FAIL 且轮次未达上限不落此分支——
              // 落到下方启动分支立刻重审进位（todo 变更穿透 before 阻断的交付与旧同步流一致，
              // 不闲置一周期）；轮次已达上限同样落此分支（必修①显式守卫，杜绝绕上限循环）
            } else if (s.reviewCache && s.reviewCache.key === subjectKey) {
              console.error(`${TAG} 层 3 审查素材+审查器指纹一致（hash 命中），复用既有裁决，不重复烧审查`);
              appendToResult(output, `\n${TAG} 层 3 审查素材与审查器配置均未变化（hash 命中），复用既有裁决，不重复烧审查。`);
              // 只回显既有裁决文本，不重放状态迁移（防 fail 分支 reviewRounds 二次自增；
              // 必修项①后缓存仅存 pass 裁决，命中即「已闭环通过」，无阶梯语义可破坏）
              appendToResult(output, `\n${s.reviewCache.verdict}`);
            } else if (s.reviewFailCache && s.reviewFailCache.key === subjectKey) {
              // 同素材同代码版本已 FAIL：不重复烧审（todo 变更穿透不改变代码版本，
              // 再跑一次只会得到同一份 FAIL + 重复扣轮次）。修复必须修复项推进 codeEditV
              // 后 key 变化自然解除；或显式 review-accepted 结束阻断。
              console.error(`${TAG} 层 3 同一代码版本已审查未通过，不重复烧审`);
              appendToResult(output, `\n${TAG} 层 3 同一代码版本已审查未通过（未检测到新代码编辑），不重复烧审；请修复必须修复项后重试，或 echo "review-accepted: <原因>" 显式接受。`);
            } else {
              const reviewT0 = Date.now();
              let startGen = null;
              try {
                const runner = (drExport ?? (await import("./dual-review"))._export);
                // 后台执行裁决：落地时经 settleReviewOutcome(null)
                // 完成状态迁移与账本/持久层沉淀；无 UI 进度通道（终裁），用户可见性由
                // before 钩子阻断报错 + 降级账本汇总 + stderr 兜底。
                // 外层 .catch 再兜一层（build 指纹/settleReviewError 自身抛错也归一为
                // 结果对象）：promise 永不 reject，裁决/状态迁移不随异常丢失。
                // 查漏补缺二轮（世代防覆盖）：启动时递增 reviewGen——旧审查若晚于新一轮落地
                // （before/交付节点超时清理后用户重交付触发本轮），其结算被世代校验作废，
                // 防过期 PASS 覆盖新一轮 FAIL（或反之）；仅清理指针未启动新轮的场景
                // （gen 未变）旧裁决照常结算，不丢裁决。
                // startedV：绑定预取快照的 codeEditV（优先 prefetched，缺失才退回当前值），
                // 防止 await 预取/素材生成期间并发编辑推进 s.codeEditV 后给旧素材背书新版本。
                const startedV = startAttemptV;
                const gen = (s.reviewGen = (s.reviewGen ?? 0) + 1);
                startGen = gen;
                const reviewPromise = (async () => {
                  let r;
                  try {
                    r = {
                      ok: true,
                      v: await runner.runDualReview(
                        subject,
                        singleInfo.pin
                          // 只有运行时模型与钉扎模型一致时才标注「同模」；不一致/取不到不猜。
                          ? {
                            single_model: singleInfo.pin,
                            review_wait_ms: REVIEW_WAIT_MS,
                            ...(mainNormalized && mainNormalized === normalizeModelPin(singleInfo.pin)
                              ? { main_model: singleInfo.pin }
                              : {}),
                          }
                          : {
                            ...(mainModel ? { main_model: mainModel } : {}),
                            review_wait_ms: REVIEW_WAIT_MS, // 自动审查受出口共享等待上限约束：聚合预留按其裁短
                          },
                      ),
                    };
                  } catch (e2) {
                    r = { ok: false, e: e2 };
                  }
                  if ((s.reviewGen ?? 0) !== gen) {
                    recordDegradation(s, "过期审查结算作废（已被更新一轮审查取代）", "旧裁决晚到，丢弃防覆盖新状态——以最新一轮为准");
                    return r;
                  }
                  // 二轮复审核验（必修②）：settle 的后台调用点仅此一处（另一处为同步启动失败
                  // catch——无 review 启动、无 gen 语义），上方校验即 settle 写入前的世代 CAS；
                  // 单线程 JS 下「校验→结算」间唯一让渡点是 settle 内 await（persist 系），与
                  // 收割/新轮的竞态写入只产生收敛态（新轮结算随后覆写），无双烧路径。
                  try {
                    if (r.ok) await settleReviewOutcome(s, r.v, subjectKey, null, startedV, gen, directory || projectRoot);
                    else await settleReviewError(s, r.e, null, startedV, gen, directory || projectRoot);
                  } catch (e3) {
                    recordDegradation(s, "审查结算异常（降级账本仍已入账）", String(e3?.message ?? e3).slice(0, 120));
                  }
                  return r;
                })().catch(async (e4) => {
                  // 非预期异常也必须落定失败状态，不能只有 promise 结果而没有门禁账本。
                  await settleReviewError(s, e4, null, startedV, gen, directory || projectRoot).catch((e5) => {
                    recordDegradation(s, "审查异常结算失败", String(e5?.message ?? e5).slice(0, 120));
                  });
                  return { ok: false, e: e4 };
                });
                const ref = {
                  key: subjectKey,
                  gen,
                  promise: reviewPromise,
                  startedAt: reviewT0,
                  deadlineAt: reviewT0 + REVIEW_WAIT_MS,
                  codeEditV: startedV,
                };
                s.reviewInFlight = ref;
                if (qgDisabled()) return; // 审查启动后被禁用：不等待不回注（promise 后台照常结算）
                // 复杂交付在完成节点有界等待并直接回显：不再让首轮未审结果随回合结束而丢失。
                const waited = await waitForReview(ref);
                if (qgDisabled()) return; // 等待窗内被禁用：放弃本轮回注
                if (!waited.settled) {
                  if (s.reviewInFlight === ref) {
                    // 超时作废旧世代，晚到结果不得覆盖人工后续判断；交付需人工复核或显式接受。
                    invalidateReviewWork(s);
                    await requireUnreviewedAcceptance(
                      s,
                      (t) => appendToResult(output, t),
                      startedV,
                      "层 3 审查超过共享 780s 等待预算，未获得裁决",
                      directory || projectRoot,
                    );
                  }
                } else {
                  if (s.reviewInFlight === ref) s.reviewInFlight = null;
                  const r = waited.result;
                  if ((s.reviewGen ?? 0) !== gen) {
                    appendToResult(output, `\n${TAG} ⚠️ 旧世代审查结果已丢弃（已由更新裁决/人工操作取代）。`);
                  } else if (r?.ok) {
                    appendToResult(output, `\n${TAG} 层 3 双向审查（已完成）\n${r.v}`);
                    if ((s.codeEditV ?? 0) !== startedV) {
                      appendToResult(output, `\n${TAG} ⚠️ 审查期间代码版本已变化：以上裁决只覆盖 codeEditV=${startedV}，后续编辑仍需重新审查。`);
                    }
                  } else {
                    appendToResult(output, `\n${TAG} ⚠️ 审查执行失败：${String(r?.e?.message ?? r?.e ?? "未知错误")}；按未审降级处理，详见账本。`);
                  }
                }
              } catch (e) {
                console.error(TAG, "auto dual review start failed:", e?.message ?? e);
                await settleReviewError(s, e, output, startAttemptV, startGen, directory || projectRoot);
              }
            }
            }
            } finally {
              s.reviewStarting = false;
            }
          } else if (reviewEntry && s.reviewStarting) {
            // 查漏补缺：并发复入被互斥挡住时留痕（不静默跳过）；在启审查照常收敛。
            // subjectP 在本分支无人 await——补挂 catch 标记 handled：reviewSubject 抛错时
            // 悬空 rejection 会击穿插件宿主（Node 15+ 默认 unhandled rejection = 进程终止）。
            // 二轮审查建议项：catch 内留 stderr 痕迹（审查未启动、无状态可结算，账本不记）
            subjectP?.catch((e) => {
              console.error(TAG, "并发复入分支的素材预取被放弃（审查未启动，无状态迁移）:", e?.message ?? e);
            });
            recordDegradation(s, "层 3 审查启动互斥命中（并发复入被挡）", "同素材重复启动请求已忽略；在启审查照常结算");
          }
          // ⑦ 交付节点降级/放行汇总回注（账本非空才出声，零降级零噪音）。
          // 仅当输出通道可用（output.output 为字符串）才消费清空账本；通道不可用时
          // 用只读汇总提示保留账本，待下次可用再回注（appendToResult 仍会打 console.error）。
          if (allDone) {
            const outputReady = !!(output && typeof output === "object" && typeof output.output === "string");
            const degr = outputReady ? consumeDegradationSummary(s) : degradationSummary(s);
            if (degr) notes.push(`⚠️ ${degr}`);
          }
          if (notes.length > 0) {
            appendToResult(output, `\n${TAG} 交付检查\n${notes.join("\n\n")}`);
          }
        }
      } catch (e) {
        console.error(TAG, "audit failed:", e?.message ?? e);
      }
    },

    // 回合出口门禁事件面。契约（2026-10-03 对运行中 7.8.3 二进制反编译实证）：
    // 插件 event 钩子分发为 `hooks.event?.({ event: { id, type, properties } })`（properties=事件 data）；
    // session.idle properties={sessionID}、session.error={sessionID?, error}、session.status={sessionID, status}。
    // session.error 不直接注入：延迟 EXIT_ERROR_SETTLE_MS 复检，且复检时 lastStatus 仍 busy/retry
    // （failover/重试想循环未落定）就放弃——真 idle 时另有即时路径接管。
    event: async (input) => {
      if (qgDisabled()) return;
      try {
        const ev = input?.event;
        if (!ev) return;
        const sid = ev.properties?.sessionID ?? ev.properties?.info?.id;
        if (!sid) return;
        const key = String(sid);
        if (ev.type === "session.status") {
          const s0 = sessions.get(key);
          if (s0) s0.lastStatus = String(ev.properties?.status?.type ?? "");
          return;
        }
        if (ev.type === "session.idle") {
          await exitGateCheck(key);
          return;
        }
        if (ev.type === "session.error") {
          const s1 = sessions.get(key);
          if (!s1) return;
          if (s1.exitCheckTimer) clearTimeout(s1.exitCheckTimer);
          const t = setTimeout(() => {
            s1.exitCheckTimer = null;
            if (qgDisabled()) return; // 12s 复检窗内禁用门禁（KILO_QG_DISABLE=1）后不再补跑出口检查
            if (!errorSettleDue(s1.lastStatus)) return;
            exitGateCheck(key);
          }, EXIT_ERROR_SETTLE_MS);
          if (typeof t?.unref === "function") t.unref(); // 最长 12s 挂起：不托住事件循环关停
          s1.exitCheckTimer = t;
        }
      } catch (e) {
        console.error(TAG, "event hook failed:", e?.message ?? e); // fail-open：事件面故障不得上抛
      }
    },

    // B 修复：验收清单压缩锚点——与 compaction-anchor 插件共用
    // experimental.session.compacting 钩子（Kilo 对多插件同钩子为顺序聚合，顺序不可知）。
    // 双方契约：一律**追加合并**（out.context = [...existing, ...lines]），按各自标记幂等——
    // 无论谁先跑，两份锚点都存活，绝不互相覆盖（2026-09-26 层 3 审查必须修复项 B）。
    // 兜底（审查建议项）：锚点同时记降级账本——若 Kilo 未来改为 last-writer-wins 聚合
    // （output 副本隔离），压缩上下文丢失清单锚点时，交付节点的账本汇总仍可见未完成项。
    "experimental.session.compacting": async (input, output) => {
      if (qgDisabled()) return;
      try {
        const out = output ?? {};
        const existing = Array.isArray(out.context) ? out.context : [];
        const s = bucketOf(input);
        const lines = todoAnchorLines(s.lastTodos);
        if (lines.length === 0) return;
        recordDegradation(s, "压缩时验收清单未完成（锚点已注入，恢复后对照自查）", lines.join(" | ").slice(0, 200));
        if (existing.some((l) => String(l ?? "").includes(TODO_ANCHOR_ID))) return; // 幂等：钩子被调两次只注入一次（唯一 ID 防碰撞）
        out.context = [...existing, ...lines];
      } catch (e) {
        console.error(TAG, "compacting hook failed:", e?.message ?? e); // fail-open：锚点失败不阻断压缩
      }
    },
  };
};

// never-throw 包装（爆炸半径收口，2026-09-22）：Kilo 启动时逐个求值插件工厂，
// 任一工厂抛错会记 "failed to load plugin" 并在插件注册表留洞 →
// "plugin config hook failed"（N.config）→ provider 列表/鉴权全挂 → 模型选择器空。
// 工厂期异常只应禁用本插件，绝不能污染 provider 面：这里兜住并返回空钩子对象。
export const QualityGate = async (ctx = {}) => {
  try {
    return await QualityGateImpl(ctx);
  } catch (e) {
    console.error(TAG, "init failed (插件已降级禁用，provider 不受影响):", e?.message ?? e);
    return {};
  }
};

// Kilo vE2 契约：模块唯一函数导出 = 工厂（QualityGate/default 同引用被 Set 去重）。
// 工具函数经此命名空间对象暴露给离线测试（scripts/test-quality-gate.mjs）——
// 对象无 server 属性，kE2 的 a5M 检查直接跳过，绝不会被当工厂调 (ctx, options)。
// 这是 "failed to load plugin"(s.edited) / "plugin config hook failed"(N.config)
// 真根因修复的核心机制——2026-09-22 启动崩溃复盘（逆向 kilo.exe vE2/iE2/kE2 确认）。
export const _export = {
  exitCodeOf, exitMasked, parseReviewVerdict, reviewSubject, isComplexDelivery,
  hasVerified, verifyFailureOf, hasSkipMarker, hasAcceptMarker, verificationDue, diagCoversLastEdit,
  hasRanVerify, // 层 2 绕过修复（2026-10-16）回归面
  settleReviewOutcome, settleReviewError, consumedFailNeedsRerun, // 层 3 异步化结算（2026-10-16）回归面
  stateKeyOf, // 进程级状态按根分桶键（跨项目串扰修复回归面）
  shouldRestartAfterConsume, reapStaleInflight, reviewWaitRemainingMs, waitForReview, // 在途审查共享截止与等待回归面
  providerEditsOf, distStaleOf, residualFixupLine, insertUnderHeading, degradationSummary, consumeDegradationSummary,
  packDiffBudget, reviewCacheKeyOf,
  staleDeployOf, moduleBasenamesOf, hasTestRefFor,
  eslintConfigIn, reviewRetryAllowed, reviewEntryDue, reviewPendingBlocks, reviewBudgetActive, todoAnchorLines, unreviewedMarkerLine, driftCheckDue,
  diagRunFailureOf, isDelegateCall, reviewFailPrefix,
  tsbuildInfoFor, tsDiagnoseBatch, runTscOnce, localTscScript, runDiags, flushDiags, tsConfigDirOf,
  todosIncomplete, todosSettledDone, asksUser, isPendingQuestionToolPart, errorSettleDue, exitNudgeFingerprint, exitGateVerdict, exitNudgeText, extractUserAsks,
  promptPinOf, isAuxAssistantInfo, // 续跑/无回复钉扎与辅助消息过滤回归面

  singleModelOf, strictSinglePin, singleSessionInfoOf, manualReviewOutcome, hasRealFixPending, requireUnreviewedAcceptance, withSessionTimeout, invalidateReviewWork, mergeFixEntries, isPlaceholderFix,
  builderMismatchOf, noteGateStats, gateStatsPath, recordDegradation,
  pendingChildrenOf, childUnsettledText, registerChildUnsettled, removeChildUnsettled, childAgeLabel,
  bucketOf, // 离线回归测试缝：断言钩子对会话桶的登记副作用（如 s.highRisk/s.delegated），只读使用
  setFileCheck, addHighRisk, // 有界化辅助（体检 2026-10-07）：上限驱逐语义离线回归
  rememberCommand, MAX_FILE_CHECKS, MAX_HIGH_RISK, // Start-Sleep 记账接线 + 上限常量断言
  outputShowsFailure, backgroundVerifyUpdate, npxInvocation, // 2026-12-25 查漏：exit 未知失败标记 + background_process 记账 + Windows npx 回归面
  noListEligibleOf, // B3（2026-12-27）：层0 未建清单提醒仅代码编辑触发判定
  VERIFY_CMD_RE, VERIFY_NOOP_RE, isVerifyCmd, HIGH_RISK_RE, SLEEP_CMD_RE, SELF_CRITICAL_RE, isHighRiskFile, riskTierOf, // 2026-12-30：自身关键路径高风险 + 三档风险分类
  auditTodos, isVerifyTrackedFile, // 2026-12-29：todo 锚点剥离 + 层 2 临时目录豁免回归面
  rememberEdit, codeEditsOf, isScratchFile, isDiagnosable, isTrustedScriptVerifyCmd, cmdIsVerify, cmdExitMasked, flushExitTelemetry, // 2026-12-29 P0-1：完整命令预计算 + Temp-only 独立跟踪 + 白名单验证脚本 + Temp 不入队诊断
};

export default QualityGate;
