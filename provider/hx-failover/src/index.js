// W3.6 模型失败自动降级（移植 legacy Virtual Quota Fallback 的语义）
//
// 契约（7.6.2 实测）：
//   - provider 工厂被调用时收到 { name, baseURL, apiKey, headers, fetch }
//   - 工厂须返回 provider 对象：可调用 + languageModel/chatModel/embeddingModel/... 方法
//   - languageModel(id) 返回 LanguageModelV3：{ specificationVersion:"v3", provider, modelId, supportedUrls, doStream, doGenerate }
//   - kilo.json 的 `provider.openllamas.options.failover` 原样透传到 options（schema 未封死 additionalProperties）
//
// ⚠️ spec 版本必须是 v3（Kilo 7.6.2 运行时 spec）：
// 声明 v2 会让 Kilo 走兼容桥（日志 "Using v2 specification compatibility mode"），
// 该桥把 finishReason 归一化后整轮丢失，落库为 step-finish.reason="unknown"、
// tokens 全 0，UI 报「回合已结束，模型未提供结束原因」。2026-09-15 用受控实验确认：
// 同一包装声明 v3 时 reason=stop，声明 v2 时 reason=unknown。
// 因此依赖锁 @ai-sdk/openai-compatible ^2（其 specificationVersion 为 "v3"），
// 不可退回 ^1（"v2"）。
//
// legacy 五项语义：① 错误即触发（不限状态码，唯一例外见 isCancellation：调用方取消直通）
//                  ② 失败 profile 临时停用+冷却（2026-09-26 起：冷却对全链生效，含主模型）
//                  ③ 切换注入可见通知（同 from→to 在 noticeCooldownMs 窗口内去重）
//                  ④ 禁止嵌套 ⑤ 全链失败抛原始最后一个错误
// ⑥ 对外错误 message 一律不带 hx-failover 前缀/自有包裹（2026-10-19 用户指示，
//    正文=上游原文直传；自有诊断话术只进 stderr 与遥测，不进抛给用户的错误）
//
// thinking 协议兜底（2026-09-21 reasoning_content 400 专项）：
// DeepSeek V4 / Kimi K2.6 / GLM-5.x / MiniMax 在 thinking 模式下要求历史 assistant 消息
// 回传 reasoning_content（工具循环续跑必查）；Kilo 从存储重放历史不保留该字段，
// @ai-sdk/openai-compatible 只在 assistant 带 reasoning 块时才输出它 → 上游 400
// 「must be passed back」直达用户（kilo.db 实证全部命中 deepseek-v4.1-flash，variant=max）。
// 真实思考文本在更上层已丢失，本层唯一能做的是协议兜底：给缺失该字段的 assistant 消息
// 补空串（四家上游直连实测均接受）。开关 reasoningEcho，缺省关，kilo.json 显式开。
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { APICallError } from "@ai-sdk/provider";
import { appendFile, mkdir, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const DEFAULT_COOLDOWN_MS = 60_000;
const MAX_RETRIES_PER_HOP = 2;
const BACKOFF_MS = [500, 1500];
// 过载专用退避（2026-09-24 Tool execution aborted 专项）：网关 CPU 过载期对全模型回
// 503 system cpu overloaded，固定 500/1500ms 快退避 = 对 99% CPU 网关的连环补刀
// （17:01:43-50 实测：3 并发会话 × 4 模型链 × 每 hop 2 重试，每 ~2.3s 一轮全链冲击）。
// 口径对齐 lib/hx-client.ts OVERLOAD_BACKOFF_MS（2s/6s 给上游喘息窗口）。
const OVERLOAD_BACKOFF_MS = [2000, 6000];
// 超时类失败专用冷却（2026-11-18 频繁降级专项）：504/524/408 = 网关等上游等到放弃，
// 3 连失败（每轮 ~100s）已证明持续不可用；基础 60s 冷却在下一条消息到达前就到期，
// 每条消息都重撞同一堵墙 ~4-5min 再降级（2026-11-18 02:16-02:38 三轮实证，用户体感
// 「频繁降级」）。超时类耗尽冷却缺省 5min：窗口内后续消息经 skip_cooldown 零等待直走
// 健康备用，到期自动恢复探测主模型。其余失败类（429/502/过载）可能瞬时，保持基础冷却。
// 可配 failover.timeoutCooldownMs（正数毫秒；非法/缺省回落本默认）。
const DEFAULT_TIMEOUT_COOLDOWN_MS = 300_000;
// 切换通知去重窗口下限（同专项）：旧缺省 = cooldownMs（60s），主模型持续故障期每条
// 间隔 >60s 的消息都重复注入同一条 ⚠️ 横幅——连零等待的冷却跳过也注入，横幅刷屏即
// 用户看到的「频繁降级」。未显式配置时取 max(cooldownMs, 5min)；显式 noticeCooldownMs
// 仍优先（测试可注入短窗口）。
const DEFAULT_NOTICE_COOLDOWN_MS = 300_000;
const LOG_ROTATE_BYTES = 5 * 1024 * 1024;

// 降级链唯一真源 = kilo.json 的 provider.openllamas.options.failover.chain.models（改模型只改配置文件）。
// 代码不内置默认链：未配置时链 = 仅当前模型（等于无降级，与 Kilo 原生单模型行为一致），
// 工厂初始化时打一条 stderr 告警提示补配置。

// 降级记录：事件发生在 provider 内，Kilo 感知不到（不会触发 session.next.retried），
// 因此包自己写本地 JSONL 便于事后排查（纯追加，失败不影响模型调用）。
// 位置优先 XDG_DATA_HOME（与 auth.json 同根），保证跨项目汇总。
function failoverLogPath() {
  const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(dataHome, "kilo", "failover-events.jsonl");
}

let logDirReady = null;
// 遥测写队列：appendFile+轮转都是读-判-写多步异步，无锁并发会交错/重复轮转/
// 乱序（dual_review 正反两路并行审查 + moa 并行参考 = 天然并发调用方）。
// 链式 catch 保底：单条失败不阻断后续条目，也不让队列 Promise 永久 rejected。
let logQueue = Promise.resolve();
async function logFailover(record) {
  // then 回调体内整体 try/catch 已兜住所有 IO 异常（含 mkdir 重抛/appendFile/stat），
  // 回调必以 fulfilled 结束——但防御性再加链尾 .catch：即便未来改动在 try 外引入
  // 抛点（如 record 序列化前访问 undefined），队列仍恢复 fulfilled，绝不永久 rejected
  // 静默吞掉后续遥测（二轮审查必须项）。
  logQueue = logQueue
    .then(async () => {
      try {
        const p = failoverLogPath();
        if (!logDirReady) {
          // mkdir 失败时重置为 null：下次调用重试建目录，而不是永久复用 rejected Promise
          // 导致后续遥测全部静默丢弃（与 lib/hx-client 同日审查必须项，同步移植）
          logDirReady = mkdir(dirname(p), { recursive: true })
            .catch((e2) => { logDirReady = null; throw e2; });
        }
        await logDirReady;
        // 简单轮转：超 5MB 归档为 .1（只保一代；事件频率低，足够排查用）。
        // rename 原子覆盖（libuv Windows 走 MoveFileExW+REPLACE_EXISTING，本机实测；
        // 常规本地路径成立，SMB/持锁等异常由下方降级兜底）。
        const st = await stat(p).catch(() => null);
        if (st && st.size > LOG_ROTATE_BYTES) {
          try {
            await rename(p, `${p}.1`);
          } catch (e3) {
            // 轮转失败降级（Windows 归档被占用 rename 必败）：清空主文件阻断无限膨胀，
            // 保住「日志可继续追加」这条底线；归档丢了只丢一代历史（低频事件可接受）
            await writeFile(p, "", "utf8");
            console.error(`hx-failover: telemetry rotate failed（已清空主文件继续记录）: ${e3?.message ?? e3}`);
          }
        }
        await appendFile(p, JSON.stringify({ ts: new Date().toISOString(), kind: "failover", ...record }) + "\n", "utf8");
      } catch (e) {
        // 写日志失败绝不影响模型调用，但必留 stderr 诊断——静默丢弃会让排障无迹可循
        console.error(`hx-failover: telemetry write failed: ${e?.message ?? e}`);
      }
    })
    .catch((e) => { console.error(`hx-failover: telemetry queue guard: ${e?.message ?? e}`); });
  return logQueue;
}

// ── thinking 模式 reasoning_content 回传兜底（2026-09-21 400 专项）─────────────
// 只补缺失、绝不覆盖已有值（真实思考文本由 SDK 转换层写入时保持原样）；
// 解析失败/非聊天请求（无 messages）一律原样放行，兜底永不阻断请求。
function patchReasoningContent(bodyText) {
  let parsed;
  try { parsed = JSON.parse(bodyText); } catch { return bodyText; }
  const messages = parsed?.messages;
  if (!Array.isArray(messages)) return bodyText;
  let changed = false;
  for (const m of messages) {
    if (m && m.role === "assistant" && typeof m.reasoning_content !== "string") {
      m.reasoning_content = "";
      changed = true;
    }
  }
  return changed ? JSON.stringify(parsed) : bodyText;
}

// ── 网关排队回执拦截（2026-09-24 queued-ack 专项）────────────────────
// 生产形态：上游网关过载时对 chat/completions 返回 200 + JSON
// {"request_id":"...","seq":1,"position":0,"phase":"queued"} 而非 SSE 流。
// SDK 校验失败抛 AI_TypeValidationError（无 statusCode，body 是该回执），
// 它在建流/流消费期从 SDK 内部抛出，绕过 withFailover 的 catch，且
// Kilo 自动重试门不认 → 错误直达用户（07:05 实证，failover 遥测零记录）。
// 解法：fetch 层识别该形态，转成 503 + Retry-After 的 Response——
// status>=500 命中 isRetryable → 正常走 hop 内 retry + 降级链；
// 保留原始 request_id/phase 于 body，可诊断性不丢。
// 严格限定：仅拦 content-type 含 json 且 body 顶层含 "phase":"queued" 的
// 200 响应；正常 SSE（text/event-stream）与真实补全 JSON（有 choices）不受影响。
function looksLikeQueuedAck(response) {
  if (!response || response.status !== 200) return false;
  const ct = String(response.headers?.get?.("content-type") ?? "");
  if (!/json/i.test(ct)) return false;
  // 只读前 4097 码元判定：排队回执本身 <=4096，大 JSON（如非流式长补全）一旦超 4096 即可排除，
  // 之后停止累计（内存峰值 O(1)，clone().text() 为全文字符串）但继续 drain 到流自然终结：
  // 中途流错误照常 reject（由下方 .catch(() => null) 收口）——settle 路径与 HEAD clone().text()
  // 完全同构（HEAD 全读遇错同样 reject→null），错误传播绝无吞改。tee 分支不 cancel，原 body 不受影响。
  const readHeadText = async () => {
    const cloned = response.clone();
    const reader = cloned?.body?.getReader?.();
    if (!reader) return cloned.text();
    const dec = new TextDecoder();
    let text = "";
    let over = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) { if (!over) text += dec.decode(); break; }
        if (over) continue; // 已排除 queued ack：仅保持消费与错误传播，不再累计
        text += dec.decode(value, { stream: true });
        if (text.length > 4096) over = true; // UTF-16 码元口径（与 HEAD text().length 一致）
      }
    } finally {
      // 无需 cancel：drain 到 done 自然释放；错误路径 reader 已 errored，cancel 幂等冗余
    }
    return text;
  };
  return readHeadText()
    .then((text) => {
      if (text.length > 4096) return null;
      const trimmed = text.trim();
      if (!trimmed.startsWith("{")) return null;
      try {
        const parsed = JSON.parse(trimmed);
        // 只认网关排队回执的签名字段：choices/error 都不该有，phase 必须是 queued/pending 类
        if (parsed.choices !== undefined || parsed.error !== undefined) return null;
        const phase = String(parsed.phase ?? "");
        return phase === "queued" || phase === "pending" ? trimmed : null;
      } catch {
        return null;
      }
    })
    .catch(() => null);
}

function queuedAckResponse(receiptText, original) {
  const headers = new Headers();
  headers.set("content-type", "application/json");
  headers.set("retry-after", "2");
  return new Response(
    JSON.stringify({
      error: {
        // 错误正文 = 上游排队回执原文直传（2026-10-19 用户指示：不包装自有文案）；
        // 503 + retry-after 只是可重试语义的载体，正文不加自有话术。
        message: String(receiptText ?? "").trim().slice(0, 1024) || "上游网关返回排队回执（未开始推理）",
        type: "upstream_queued",
        cause_fields: { intercepted_from_status: 200, content_type: original.headers?.get?.("content-type") },
      },
    }),
    { status: 503, headers },
  );
}

function withQueuedAckGuard(baseFetch) {
  const call = baseFetch ?? globalThis.fetch;
  return async function queuedAckFetch(input, init) {
    const response = await call(input, init);
    try {
      const receiptText = await looksLikeQueuedAck(response);
      if (receiptText) return queuedAckResponse(receiptText, response);
    } catch { /* 拦截器永不阻断正常响应 */ }
    return response;
  };
}

// ── SSE 守卫（2026-12-11 流内 error 帧专项）────────────────────────────
// 背景：200 + SSE 流中途 data:{"error":{...}} 帧（网关限流/内容策略中断时发送）。
// OpenAI 兼容 chunk schema 无 error 键，@ai-sdk/openai-compatible 解析时忽略该帧
// 继续消费，最终半截内容 + 正常终止 = 假成功。lib/hx-client.ts（探测/审查链路）
// 同日已修（流内 error 帧显式失败）；provider 主链路此前零覆盖——本守卫补齐。
// 判定与 lib/hx-client.ts:784 对齐：事件块 data 载荷 JSON.parse 后顶层 error 真值
// （null/false/缺省不命中）；data 一律 parse（不设字面锚快筛——Unicode 转义键
// "\u0065rror" 可绕过字面锚，parse 才是真值口径）；content 内嵌转义 JSON 无顶层键不误报。
// 按 SSE 规范事件块解析（终审必修：多行 data 拼接可拆散 error JSON 逐行绕过）：
// field 于首个冒号分割、值去一个前导空格；注释行忽略；连续 data 行以 \n 拼接，
// 空行派发判定；event 字段重复时后值覆盖（last-wins），event:error 即失败；
// EOF 视为隐式事件边界（未终结残行按末行消费后派发，非规范上游不漏检）。
// 守卫包在 fetch 链最外层（queuedAckGuard→echo→gate→compactionEffort 之上）：
// 直通路径与 gate 替换流（gateStreamRelay 输出）的字节都流经此处，全覆盖。
// 字节保真：chunk 原样转发，行缓冲仅旁路检测，不重组输出。
// 终止链路：controller.error(APICallError{200,isRetryable}) —— SDK body 解析层
// 有两种消费形态：①包装为 200 APICallError（isStreamBreakError 已认）→
// rewrapStreamBreak → isRetryable=true；②原样传播（守卫的 APICallError 本就
// isRetryable=true，Kilo 重试门直认）——两条路都到达 Kilo 会话级重试，与断流
// 同语义（半截内容整条重跑；流未到 finish 工具未执行，无重复副作用）。
// code/type 只作分类记 failover-events（action:"sse_error_frame"），不落
// error.message 原文（上游可能回显请求体片段，与 hx-client 同口径）。
// 重试不按 code 分流（限流/内容策略一律可重试）：守卫层无法把 isRetryable
// 决策传过 SDK 的 200 包装层；内容策略 error 帧罕见且整条重跑无副作用，
// Kilo 会话级重试有限次兜底——链路约束下的最优解，分类字段供事后统计。
// SSE 注释行心跳（arch.abort_mitigation_plan ①）经核销不落地：进程内
// provider 的守卫注入点在 socket 之后，无下游字节层空闲判定器（undici
// bodyTimeout 作用于 socket 层、chunkTimeout 看门狗在 part 层且 SDK 忽略
// 注释行不产 part）——无真实防护对象；防隧道掐上游连接需 TCP keepalive/
// 端点轮换（arch.multi_endpoint_rotation_design 独立改造）。
const GUARD_LINE_LIMIT = 1 << 20; // 单行/事件块聚合封顶（JS 字符串口径）：超限=畸形流 fail-closed（静默停检=检测绕过面）
const GUARD_DATA_LINES_MAX = 10000; // 单事件块 data 行数封顶（防御空 data 行洪泛）
const LINE_BREAK = /\r\n|\r|\n/g; // SSE 规范三种行终止（CR-only 流不得退化为 EOF 兜底；同步循环内独占，无重入）

function guardErrorHitOfJson(json) {
  const err = json?.error;
  if (!err) return null; // 顶层 error 真值判定（对齐 hx-client:784）；null/false/缺省不命中
  const of = typeof err === "object" && err !== null ? err : {};
  return {
    code: typeof of.code === "string" || typeof of.code === "number" ? String(of.code) : undefined,
    type: typeof of.type === "string" ? of.type : undefined,
  };
}
function guardErrorOf(payload) {
  let json;
  try { json = JSON.parse(payload); } catch {
    // 拼接后不是单个 JSON（同一事件块多行 data，如 error JSON + [DONE] 混块）：逐行兜底检 error，
    // 与 lib/hx-client.ts createSseParser dispatch 的逐行兜底同规则；非多行或各行均非 error JSON 返回 null。
    if (typeof payload === "string" && payload.includes("\n")) {
      for (const line of payload.split("\n")) {
        try {
          const hit = guardErrorHitOfJson(JSON.parse(line));
          if (hit) return hit;
        } catch { /* 单行非合法 JSON（如 [DONE]）跳过 */ }
      }
    }
    return null;
  }
  return guardErrorHitOfJson(json);
}

// 守卫流：pull 模式持有上游 reader。先检后转（裁决必修项：同 chunk 内
// error+[DONE] 共存时，必须先派发判定终止，不得先 enqueue 让 SDK 消费出终局）。
// EOF 冲刷（裁决必修项）：流结束时残行按末行消费、EOF 视为隐式事件边界派发——
// 无换行尾 error 帧不漏检。终态幂等：done/error/cancel 三路统一置 finished，
// 晚到 pull 不再读上游、晚到 enqueue 包 try/catch（controller 已终态时 enqueue
// 抛 TypeError 不得外泄崩进程）。
function sseGuardStream(body, meta) {
  const reader = body.getReader();
  const dec = new TextDecoder();
  // 当前未完成行按片段收集：正则只在当次解码片段 piece 上跑，绝不对累积行串反复 exec/拼接
  // （避免 V8 cons-string 每 chunk 被 RegExp.exec 整体扁平化造成 O(行长) 拷贝 × N chunk 的隐性 O(n²)）。
  let lineParts = [];
  let lineChars = 0;  // 当前未完成行字符数（UTF-16 码元口径，与原 lineBuf.length 一致；不含挂起的尾 \r）
  let hasTailCR = false; // 上一片段末尾有未消费的孤立 \r：概念行串恒为 lineParts.join("") + (hasTailCR ? "\r" : "")
  let finished = false;
  let dataLines = [];
  let aggLen = 0;
  let eventName = null;
  const release = () => {
    finished = true;
    Promise.resolve(reader.cancel?.()).catch(() => { /* 取消幂等：流可能已结束 */ });
  };
  // 单行/事件块聚合超限 fail-closed：畸形流可藏 error 帧，静默停检=检测绕过面
  const failClosedLimit = (controller) => {
    release();
    logFailover({ action: "sse_guard_line_limit", via: "guard", ...meta }).catch(() => {});
    const e = new APICallError({
      message: `SSE 守卫：单行/事件块超 ${GUARD_LINE_LIMIT} 字符（畸形流），fail-closed 终止`,
      url: meta?.url, statusCode: 200, isRetryable: true,
    });
    try { controller.error(e); } catch { /* 已终态 */ }
  };
  const terminate = (controller, hit, via) => {
    release();
    logFailover({ action: "sse_error_frame", via, code: hit.code, type: hit.type, ...meta }).catch(() => {});
    const e = new APICallError({
      message: `SSE 流内错误帧（${hit.code ?? hit.type ?? "unknown"}）——半截内容不作完整交付`,
      url: meta?.url, statusCode: 200, isRetryable: true,
    });
    try { controller.error(e); } catch { /* 已终态 */ }
  };
  // 派发事件块：多行 data 以 \n 拼接后 parse（多行 error JSON 不漏检）；
  // event:error 事件名即失败；event 重复后值覆盖（SSE last-wins）。
  const dispatch = () => {
    const isErrEvent = String(eventName ?? "").trim().toLowerCase() === "error"; // 事件名归一 trim+小写（对齐 hx-client）
    const hit = isErrEvent
      ? { code: undefined, type: "event:error" }
      : (dataLines.length ? guardErrorOf(dataLines.join("\n")) : null);
    const via = isErrEvent ? "guard_event" : "guard";
    dataLines = []; aggLen = 0; eventName = null;
    return hit ? { hit, via } : null;
  };
  // 处理一行原始字段行（不含行终止符）；返回 true 表示已终止/超限。
  const processLine = (controller, raw) => {
    if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1); // 行首 BOM（含流首）不是字段内容
    if (raw === "") { // 空行=事件边界
      const d = dispatch();
      if (d) { terminate(controller, d.hit, d.via); return true; }
      return false;
    }
    if (raw.startsWith(":")) return false; // 注释行（含 SSE 心跳）
    const ci = raw.indexOf(":");
    const field = ci < 0 ? raw : raw.slice(0, ci);
    let value = ci < 0 ? "" : raw.slice(ci + 1);
    if (value.startsWith(" ")) value = value.slice(1); // SSE 规范：值去一个前导空格
    if (field === "data") {
      dataLines.push(value);
      aggLen += value.length + 1;
      if (value.length > GUARD_LINE_LIMIT || aggLen > GUARD_LINE_LIMIT || dataLines.length > GUARD_DATA_LINES_MAX) {
        failClosedLimit(controller);
        return true;
      }
      return false;
    }
    if (field === "event") { eventName = value; return false; }
    return false; // id/retry/未知字段不参与判定
  };
  // 派发当前已完成行（lineParts/lineChars 恰为不含行终止符的正文）：每行最多 join 一次
  const emitBufferedLine = (controller) => {
    const len = lineChars;
    const raw = lineParts.length === 1 ? lineParts[0] : lineParts.join("");
    lineParts = []; lineChars = 0;
    if (len > GUARD_LINE_LIMIT) { failClosedLimit(controller); return true; }
    return processLine(controller, raw);
  };
  return new ReadableStream({
    async pull(controller) {
      if (finished) return;
      let r;
      try { r = await reader.read(); }
      catch (err) { if (finished) return; finished = true; try { controller.error(err); } catch { /* 已终态 */ } return; }
      if (finished) return; // cancel 竞态：await 期间下游取消，丢弃本 chunk 不再判定/转发
      if (r.done) {
        // EOF 冲刷：先冲刷解码器残留（截断的多字节序列）；尾 \r 未入 lineParts 天然剥离；EOF 视为隐式事件边界
        const tail = dec.decode();
        if (tail) { lineParts.push(tail); lineChars += tail.length; }
        hasTailCR = false;
        if (lineChars > GUARD_LINE_LIMIT) { failClosedLimit(controller); return; }
        if (lineChars > 0) {
          if (emitBufferedLine(controller)) return; // 已终止/超限（finished 已由 release 置位）
        }
        const d = dispatch();
        finished = true;
        if (d) return terminate(controller, d.hit, "guard_eof");
        try { controller.close(); } catch { /* 已终态 */ }
        return;
      }
      // 先检后转：旁路逐行解析，命中即终止本跳（含其后字节），不得先透传
      const piece = dec.decode(r.value, { stream: true });
      LINE_BREAK.lastIndex = 0;
      let segStart = 0;
      if (piece.length > 0 && hasTailCR) {
        // 把上一片段遗留的尾 \r 与 piece 首字符配对判定：
        // - 首字符是 \n：配成 \r\n（占虚拟 1 字符 + piece[0]），本行正文为 lineParts，下段从 piece[1] 起
        // - 首字符非 \n：孤立 \r 独立成行终止，下段从 piece[0] 起（piece[0] 本身仍需参与后续匹配）
        hasTailCR = false;
        if (piece[0] === "\n") {
          if (emitBufferedLine(controller)) return;
          LINE_BREAK.lastIndex = 1;
          segStart = 1;
        } else {
          if (emitBufferedLine(controller)) return;
        }
      }
      let m;
      while ((m = LINE_BREAK.exec(piece)) !== null) {
        // 四审必修：chunk 尾孤立 \r 可能是跨 chunk 的 \r\n 前件——留待下 chunk 判定，不得提前当行终止
        if (m[0] === "\r" && m.index + 1 === piece.length) {
          if (m.index > segStart) {
            lineParts.push(piece.slice(segStart, m.index));
            lineChars += m.index - segStart;
          }
          hasTailCR = true;
          segStart = piece.length;
          break;
        }
        if (m.index > segStart) {
          lineParts.push(piece.slice(segStart, m.index));
          lineChars += m.index - segStart;
        }
        segStart = m.index + m[0].length;
        if (emitBufferedLine(controller)) return; // 完整行超限或已终止
      }
      if (segStart < piece.length) {
        lineParts.push(piece.slice(segStart));
        lineChars += piece.length - segStart;
      }
      // 残段限长：尾 \r 由 hasTailCR 承载未计入 lineChars，合法 LIMIT 行 + 尾 \r 不误判超限
      if (lineChars > GUARD_LINE_LIMIT) { failClosedLimit(controller); return; }
      try { controller.enqueue(r.value); }
      catch { release(); } // 下游已 cancel：归还上游连接
    },
    cancel(reason) {
      release();
      return Promise.resolve(reader.cancel?.(reason)).catch(() => { /* 幂等 */ });
    },
  });
}

function withSseGuard(baseFetch, enabled) {
  const call = baseFetch ?? globalThis.fetch;
  return async function sseGuardFetch(input, init) {
    const res = await call(input, init);
    try {
      if (!enabled) return res;
      if (!res || typeof res !== "object" || !res.body) return res;
      const status = res.status;
      if (typeof status === "number" && (status < 200 || status >= 300)) return res;
      // content-type 匹配用 Headers.get（测试替身无实现时返回 undefined → 不激活，恒安全）
      const ct = String(res.headers?.get?.("content-type") ?? "");
      if (!/text\/event-stream/i.test(ct)) return res;
      // body 已替换，content-length 必然失配——复制 headers 时剔除
      const headers = new Headers(res.headers);
      try { headers.delete("content-length"); } catch { /* 无该头 */ }
      // url 落事件前脱敏（去掉 query，防密钥/令牌入 failover-events；兼容 Request/URL 入参）
      const rawUrl = typeof input === "string" ? input : (typeof input?.url === "string" ? input.url : undefined);
      const url = rawUrl && rawUrl.includes("?") ? rawUrl.slice(0, rawUrl.indexOf("?")) : rawUrl;
      // 事件归属当前请求模型（model-score 按 from/model 计入执行稳定性；缺归属会被当无模型事件）
      let model;
      try {
        if (typeof init?.body === "string" && init.body) {
          const parsed = JSON.parse(init.body);
          if (typeof parsed?.model === "string" && parsed.model.trim()) model = parsed.model.trim();
        }
      } catch { /* 非 JSON 请求原样放行，不强求归属 */ }
      const meta = model ? { url, from: model } : { url };
      return new Response(sseGuardStream(res.body, meta), {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    } catch {
      return res; // 守卫自身故障降级原样（绝不因包装失败破坏请求）
    }
  };
}

function withReasoningEcho(baseFetch) {
  const call = baseFetch ?? globalThis.fetch;
  return async function reasoningEchoFetch(input, init) {
    try {
      // SDK 的 postJsonToApi 固定 fetch(url, {method:"POST", body:<JSON 字符串>})
      if (init && typeof init.body === "string" && init.body.length > 0) {
        const patched = patchReasoningContent(init.body);
        if (patched !== init.body) init = { ...init, body: patched };
      }
    } catch { /* 兜底永不阻断请求 */ }
    return call(input, init);
  };
}

// ── 压缩请求 effort 保守 clamp（2026-11-17 P1-1；2026-12-10 识别口径重做）──
// 背景：Kilo 7.8.18 起 agent.compaction.variant 钉选不生效（kilo.db 滚动快照：
// agent="compaction" 消息实际 variant 为 max/high 绝大多数，配置 low 仅约 2%），
// 压缩位持续以高推理档跑摘要。运行时暂无 per-agent variant 修复入口，本层在
// fetch 出口做保守绕行：只改写「压缩形态」请求，其他请求零接触。
//
// 真实请求取证（2026-12-10，kilo.exe 7.8.40 + 本地 fetch 桩，临时 XDG 目录；
// 自动压缩路径实跑捕获，`kilo run --agent compaction` 交叉验证）：
//   - stream=true（opencode.log 同口径：message=stream ... agent=compaction mode=primary）；
//   - max_tokens 由 kilo.exe 预算公式 min(32000, max(1024, context − input − 2048))
//     决定：200k 上下文压缩位通常 ~32000，4k 夹具下实测 1024——不是固定小值；
//   - 无 tools（compaction agent 全部工具 false，`kilo debug agent compaction` 可复核）；
//   - system 消息 = 通用 agent 提示词 + 压缩 agent 提示词，后者稳定包含
//     "You are a context summarization agent." 与 "Only output the structured summary"；
//   - user 消息稳定包含 "Here is the conversation so far:"、<conversation> 与
//     "Create a new anchored summary from the conversation history"；
//   - reasoning_effort 在实测请求中缺省（variant=high 也未落到 body）——这正是需要
//     provider 侧补 low 的原因；clamp 会新增该字段。
// 旧判定要求 `stream !== true` 且 max_tokens<=8192，两条都与真实形态冲突：
// 真实压缩流式 + 32000 预算 → 永远匹配不到（上线后 failover-events.jsonl 零 clamp 事件）。
//
// 新判定（强信号优先，宁漏不误伤）：
//   1) system 消息命中压缩 agent 提示词 / 结构化摘要尾句 → 直接判定（与 tools/stream/
//      max_tokens 无关，未来 Kilo 加工具或改预算仍生效）；
//   2) user 消息命中 "conversation so far + anchored summary"（压缩用户模板）；
//   3) 无强标记的大段摘要请求只记 near-miss，不 clamp：普通用户的长文总结同样需要
//      高质量推理，不能因“无 tools + 含 conversation/summary”被静默降档。
//      提示词改版时通过 near-miss 发现，再按真实新模板补强信号。
// 遥测（仅形状，不含任何提示词正文，避免隐私与日志体积问题）：
//   - compaction_effort_clamped：from/to/model/signal/maxTokens/stream/tools/textChars；
//   - compaction_effort_near_miss：疑似压缩但未改写的原因（already_at_effort /
//     small_summary_no_marker / large_no_summary_keyword / large_summary_no_context /
//     large_summary_no_marker / max_tokens_out_of_range），同 model+reason 10 分钟节流。
const COMPACTION_SYSTEM_MARKER_RE = /context summarization agent|only output the structured summary/i;
// user 模板拆分两个锚点分别匹配：真实压缩的 <conversation> 负载可达数百 KB，
// 用「锚点 A 到锚点 B 距离 <= N 字符」的单正则会在长会话上失效。
const COMPACTION_USER_ANCHOR_RE = /here is the conversation so far:/i;
const COMPACTION_USER_INSTRUCTION_RE = /create a new anchored summary from the conversation history/i;
const COMPACTION_TEXT_RE = /compact|summari[sz]e|summary/i;
const COMPACTION_CONTEXT_RE = /conversation|session|transcript/i;
const COMPACTION_FALLBACK_TEXT_CHARS = 20_000;
const COMPACTION_MAX_OUTPUT_TOKENS = 65_536;
const COMPACTION_NEAR_MISS_COOLDOWN_MS = 10 * 60_000;
const compactionNearMissBudget = new Map();

// 按 part 逐个 test，不做全量 join：compactionEffort 开启时每个请求都会经过这里，
// 普通长 prompt join 一次就是数百 KB 的无谓分配（工具请求还会在更前面直接返回）。
function contentTextMatches(content, re) {
  if (typeof content === "string") return re.test(content);
  if (!Array.isArray(content)) return false;
  for (const part of content) {
    if (part && typeof part.text === "string" && re.test(part.text)) return true;
  }
  return false;
}

function messagesTextMatches(messages, roles, re) {
  for (const m of messages) {
    if (!m) continue;
    if (roles && !roles.includes(m.role)) continue;
    if (contentTextMatches(m.content, re)) return true;
  }
  return false;
}

function contentTextChars(content) {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const part of content) {
    if (part && typeof part.text === "string") chars += part.text.length;
  }
  return chars;
}

function messageTextChars(messages) {
  let chars = 0;
  for (const m of messages) chars += contentTextChars(m?.content);
  return chars;
}

function hasToolSurface(parsed) {
  const tools = parsed.tools;
  return Array.isArray(tools) ? tools.length > 0 : tools != null;
}

// 遥测形状只含计数/标志，绝不携带提示词正文：压缩负载是大段会话，原样落盘既有
// 隐私风险也会把 failover-events.jsonl 迅速撑大（5MB 轮转）。
function compactionShapeOf(parsed) {
  const maxTokens = Number(parsed.max_tokens ?? parsed.max_completion_tokens ?? Number.NaN);
  return {
    maxTokens: Number.isFinite(maxTokens) ? maxTokens : null,
    stream: parsed.stream === true,
    tools: Array.isArray(parsed.tools) ? parsed.tools.length : (parsed.tools == null ? 0 : 1),
    textChars: messageTextChars(parsed.messages),
    messages: parsed.messages.length,
  };
}

// 返回 null（非聊天体）或 { shape, model, match? , nearMiss? }：
//   match    = { parsed, signal } → 按压缩请求 clamp；
//   nearMiss = { reason } → 疑似压缩但未改写，只记节流遥测（不改请求）。
function classifyCompactionRequest(bodyText) {
  let parsed;
  try { parsed = JSON.parse(bodyText); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.messages)) return null;
  const model = typeof parsed.model === "string" ? parsed.model : null;
  // 强信号：只认 system/developer 角色——用户把压缩提示词粘进普通提问时不会误伤。
  // user 模板锚点是第二强信号（仅对无工具面请求检查，见下）。
  if (messagesTextMatches(parsed.messages, ["system", "developer"], COMPACTION_SYSTEM_MARKER_RE)) {
    return { shape: compactionShapeOf(parsed), model, match: { parsed, signal: "system_prompt" } };
  }
  // 带工具面 = 普通 agent 请求：在扫描 user 正文之前直接返回，避免每步都白扫长 prompt。
  // 压缩位 agent 全部工具 false；未来若给压缩位加工具，system 提示词强信号仍然兜底。
  if (hasToolSurface(parsed)) return null;
  if (
    messagesTextMatches(parsed.messages, ["user"], COMPACTION_USER_ANCHOR_RE)
    && messagesTextMatches(parsed.messages, ["user"], COMPACTION_USER_INSTRUCTION_RE)
  ) {
    return { shape: compactionShapeOf(parsed), model, match: { parsed, signal: "user_prompt" } };
  }
  const shape = compactionShapeOf(parsed);
  const result = { shape, model };
  if (!messagesTextMatches(parsed.messages, null, COMPACTION_TEXT_RE)) {
    // 大段无 summary 关键词文本：可能是提示词改版后的压缩请求——节流记近失配。
    return shape.textChars >= COMPACTION_FALLBACK_TEXT_CHARS
      ? { ...result, nearMiss: { reason: "large_no_summary_keyword" } }
      : result;
  }
  if (shape.textChars < COMPACTION_FALLBACK_TEXT_CHARS) {
    // 标题/摘要等后台短请求也含 summary 关键词——只记近失配（节流），绝不改写。
    return { ...result, nearMiss: { reason: "small_summary_no_marker" } };
  }
  if (!messagesTextMatches(parsed.messages, null, COMPACTION_CONTEXT_RE)) {
    return { ...result, nearMiss: { reason: "large_summary_no_context" } };
  }
  if (shape.maxTokens !== null && shape.maxTokens > COMPACTION_MAX_OUTPUT_TOKENS) {
    return { ...result, nearMiss: { reason: "max_tokens_out_of_range" } };
  }
  return { ...result, nearMiss: { reason: "large_summary_no_marker" } };
}

// 返回 { changed, from }：from 记录改写前的生效档位（顶层优先，其次 reasoning 对象）。
// reasoning 对象已存在时只改它已有的键（不新增未知子字段），顶层 reasoning_effort 始终补齐。
function clampCompactionEffort(parsed, effort) {
  const nested = parsed.reasoning && typeof parsed.reasoning === "object" ? parsed.reasoning : null;
  const nestedFrom = nested ? (nested.effort ?? nested.reasoning_effort) : null;
  const from = parsed.reasoning_effort ?? nestedFrom ?? null;
  const nestedChanged = nested
    ? (("effort" in nested && nested.effort !== effort)
      || ("reasoning_effort" in nested && nested.reasoning_effort !== effort))
    : false;
  if (from === effort && !nestedChanged) return { changed: false, from };
  parsed.reasoning_effort = effort;
  if (nested) {
    if ("effort" in nested) nested.effort = effort;
    if ("reasoning_effort" in nested) nested.reasoning_effort = effort;
  }
  return { changed: true, from };
}

// 近失配遥测节流：同 model+reason 10 分钟一条。标题/摘要等后台短请求可能高频出现，
// 不节流会把 failover-events.jsonl 刷成噪声；节流只影响诊断，不影响 clamp 行为。
function logCompactionNearMiss(decision, reason) {
  const key = `${decision.model ?? "unknown"}:${reason}`;
  const now = Date.now();
  if (now - (compactionNearMissBudget.get(key) ?? 0) < COMPACTION_NEAR_MISS_COOLDOWN_MS) return;
  compactionNearMissBudget.set(key, now);
  if (compactionNearMissBudget.size > 200) {
    for (const [k, ts] of compactionNearMissBudget) {
      if (now - ts >= COMPACTION_NEAR_MISS_COOLDOWN_MS) compactionNearMissBudget.delete(k);
    }
  }
  logFailover({
    action: "compaction_effort_near_miss",
    reason,
    model: decision.model,
    ...decision.shape,
  }).catch(() => { /* 遥测失败不影响请求 */ });
}

function withCompactionEffort(baseFetch, effort) {
  const call = baseFetch ?? globalThis.fetch;
  return async function compactionEffortFetch(input, init) {
    try {
      if (init && typeof init.body === "string" && init.body.length > 0) {
        const decision = classifyCompactionRequest(init.body);
        if (decision?.match) {
          const { parsed, signal } = decision.match;
          const { changed, from } = clampCompactionEffort(parsed, effort);
          if (changed) {
            init = { ...init, body: JSON.stringify(parsed) };
            await logFailover({
              action: "compaction_effort_clamped",
              from,
              to: effort,
              model: decision.model,
              signal,
              ...decision.shape,
            });
          } else {
            logCompactionNearMiss(decision, "already_at_effort");
          }
        } else if (decision?.nearMiss) {
          logCompactionNearMiss(decision, decision.nearMiss.reason);
        }
      }
    } catch { /* clamp 永不阻断请求 */ }
    return call(input, init);
  };
}

// ── 推理门控（2026-09-24「推理吃光输出预算」专项，2026-09-26 自 dangling blob 恢复）──
// 死因（kilo.db 全库 95 条 finish=length 地面真值 + 网关直连探针复现）：thinking
// 模型推理与正文共享输出预算（kilo.exe 发 max_tokens = min(32000, max(1024,
// 200000−input−2048))），推理 token ≥ 预算时正文为空、finish_reason=length——
// Kilo 报「The model hit its output limit while reasoning, produced no actionable
// output」。该失败是「正常流结束」：不抛错、不触发降级/重试（降级层只拦错误不检
// 流内容），每次都要人工重发；长会话按条件猝死率累计，百次调用 ≥1 死概率 ~40%。
// 线上 9527 网关是无源码的 new-api 二进制，改不了服务端 → 本层在 fetch 出口做客户端门控：
//   - 扣留 2xx 响应 body 直到出现「可行动输出」（非空 content / tool_calls）才回放直通；
//     正常响应唯一变化是思考段不再逐 chunk 实时到达（content 出现时一次性补放）；
//   - 流结束仍无任何可行动输出且 finish=length 或 stop → 判定死亡，用「扩预算 + 降推理档」
//     的 body 原地重发（默认 1 次）；重试响应走同一门控；
//     ① finish=length：推理吃光输出预算，正文为空（2026-09-24 专项）；
//     ② finish=stop：流「正常」结束但正文/tool_calls 全空——思考型模型把全部产出
//       写进 reasoning_content 后自行停止（2026-09-24 19:34 空摘要压缩事故实证：
//       配额 429 令压缩降级到 kimi，7219 字摘要全在 reasoning、content 空、
//       finish=stop，Kilo 报「Compaction did not run: empty summary」只能手动 /compact）；
//   - 重试仍死 / 重试失败（非 2xx/网络错）→ 原样回放死亡流，字节与不启用门控时一致，绝不劣化；
//   - 扣留超过 holdMs 仍未出现可行动输出 → 放弃门控转直通（不再重试），防超长思考被误杀；
//   - 非 POST / 非字符串 body / 非 JSON 聊天体 / URL 不含 /chat/completions → 零接触透传。
// 判定用文本特征而非 JSON.parse 整包（SSE 分帧边界鲁棒，且只扫增量累计文本）：
//   - "reasoning_content" 不命中 content 锚（content 前是 '_' 不是 '"'）；
//   - 空 content（""）不算可行动；正文 JSON 字符串内转义形态 \"content\" 不命中。
// 代价说明：死亡→重试使该请求最坏墙钟 ×2（思考期重跑），Kilo 侧整体超时/中止语义不变。
//
// v2（2026-09-29 工具调用原子化 + 截断死亡重试，图纸经 dual_review 审查后落地）：
//   - 工具调用原子化：流中出现 tool_calls 起始（[{）后不再提前放行，扣留到流尾才
//     回放（toolHold）。价值在断流形态：v1 里 tool_calls 一出现就放行，参数中途断开
//     时半截 tool-call part 已推给调用方，重试必重复（2026-09-29 DB 取证：流中途死亡
//     是唯一真实 abort 源且不可容错）；v2 把失败点提前到 fetch 层——半截参数从未
//     离开缓冲，fetch 整体 reject 交给 withFailover/Kilo 静默重试，零重复。代价是
//     工具流失去流式 UX，但工具参数本就不可渲染，无可感知损失。
//   - toolHold 超时用 inter-chunk deadline（每个新 chunk 重置 toolHoldMs）：只要
//     chunk 在流就不降级，长工具参数生成不受罚；超 toolHoldMs 无新 chunk 才弃流
//     抛可重试错误交 withFailover 整体重发（缓冲含半截参数未交付，直通=残缺件，
//     2026-09-29 dual-review 必修项①）。静默挂死的兜底仍是 undici bodyTimeout + abort
//     signal，本层绝不引入读超时 race（不变式，见 gateConsume 注释）。
//   - 缺口 B（finish=length 截断工具参数）：tool_calls 签名在 + finish=length =
//     参数被输出预算截断（半截 JSON 参数无法执行，重试是唯一生路）→ 扩预算+降档
//     重发，遥测 reason=truncated_tool_args；stop+tool_calls 是正常收尾，不重试。
//   - 审查必修三项落实：①截断重试有界——retryLeft 递减，天然无重试风暴；②超时/
//     超限直通语义保持——回放缓冲+接管剩余，字节零丢失、不劣化底线；③空数组正则
//     防御——GATE_TOOL 要求 [ 后跟 {，"tool_calls":[] 不误入 toolHold 锁死。
//
// v3（2026-10-08「初始化死寂」专项）：reasoning delta 流式透传。
//   病灶：v2 对工具回合整条流扣留到流尾（含 reasoning 段），48h 实测 67% 步骤首有
//   part 延迟 p50=19s/p90=103s，上游明明在生成，UI 死寂如卡死。
//   修法：probe 期首个 reasoning delta 即转「观察流式透传」（gateStreamRelay）——
//   - Response 立即返回，reasoning 帧即达即转，SDK 实时产出 reasoning-delta（思考可见）；
//   - tool_calls 起始字节仍原子化：命中帧整帧起缓冲，扣到源尾才回放（半截参数零透传，
//     断流/超时/超限→流内 mkRetryRaw 整体重试，与 fetch 层 reject 同语义、零重复）；
//   - 死亡重试（缺口 A/B）在流尾判定——已透传的 reasoning 与重试响应无缝续接在同一
//     Response 流（reasoning part id 固定 "reasoning-0" 且状态机幂等，SDK 自愈）；
//   - 非流式 application/json 一律不进透传（免两段 JSON 拼接炸 doGenerate 的 parse）；
//   - 已透传态唯一语义损失：toolHold 期错误从「fetch 层 reject（withFailover 同 hop
//     静默重试）」降为「流内续试 1 次 + Kilo 会话级重试兜底」——reasoning 已透传无法
//     整体重放，这是透传 UX 的固有代价（toolhold_reject 48h 实测 ~0 条，可接受）。
// v2 拆分判定（content / tool_calls 两分支的语义原样保留；扫描器内的增量等价实现）：
//   - 前导引号防误命中：锚点是带引号的键名 "content"/"tool_calls"——
//     reasoning_content 的 content 前是 '_' 不是 '"'，不命中（同口径）；
//   - 非空 content（"" 不算，text 探针）与 "content":…:[ 前导（actionable 的 content 分支）：
//     因 [^"]+ 值长无界不再对 carry 窗口直接跑正则，由 createGateScanner 的 O(1) 值区 DFA
//     跨轮等价承接（见文件头部注释第 3 点的漏报反例与状态转移）；
//   - GATE_TOOL：tool_calls 数组且 [ 后跟 {（审查必修项③：`"tool_calls": []`
//     空数组没有可截断的工具参数，误入 toolHold 只会白白扣留整条流到超时/流尾）。
const GATE_TOOL = /"tool_calls"\s*:\s*\[\s*\{/;
// v3 reasoning 探针（锚点口径与 GATE_TEXT 同构：前导引号防转义命中，只认 reasoning_content
// 一种键名——链上 glm/deepseek/kimi 全用该键；delta.reasoning 变体不入探针，宁漏不误）。
const GATE_REASONING = /"reasoning_content"\s*:\s*"/;
// v3 终局帧探针：命中即 pre-hold（终局帧收纳进 holdBag 扣到流尾）——死亡判定在流尾统一
// 处理，就地续试时整包丢弃，绝不「交付 [DONE] 后再续写」（SDK 的 [DONE] 终结 SSE 解析，
// 续写必丢失）。只认带引号的 finish_reason 值：OpenAI 兼容 SSE 每个 chunk 都带
// "finish_reason":null（若含它会把透传泵退化回整流扣留，专项成果自毁），null 不命中；
// 转义形态 \"finish_reason\" 的 content 内嵌 JSON 不会命（键名锚同上）。
const GATE_STREAM_TAIL = /"finish_reason"\s*:\s*"|data:\s*\[DONE\]/;
// 死亡 finish 形态：length=推理吃光预算（经典）；stop=正常收尾但正文全空（空摘要事故形态）。
// stop 必须与 !GATE_ACTIONABLE 联合判定（在 gateConsume 调用点保证）：出现正文时早已
// 提前放行，流尾仍无正文的 stop 才是死亡；不匹配 finish（缺字段/其他值）不重试，
// 原样回放——宁可不救也不误伤合法流。
const GATE_LENGTH_FINISH = /"finish_reason"\s*:\s*"(?:length|stop)"/;
const GATE_LENGTH_REASON = /"finish_reason"\s*:\s*"length"/;
const GATE_FINISH_REASON_RE = /"finish_reason"\s*:\s*"(\w+)"/;
const GATE_WS_COLLAPSE_RE = /\s+/g;
// 非空字符串值区 DFA 锚点/分支（GATE_TEXT 的 content 分支与 GATE_ACTIONABLE 的字符串分支等价增量实现，
// 二者不再对折叠窗口直接 .test——见 createGateScanner 注释的漏报反例）：
const GATE_STR_OPEN_RE = /"(content|tool_calls)"\s*:\s*"/g;
// actionable 的「数组开」分支：content 与 tool_calls 两键同权（原组合式 GATE_ACTIONABLE 的
// (?:content|tool_calls)×\[ 口径原样保留），全字面量 14 非空白，窗口正则安全。
const GATE_ACTIONABLE_OPEN_RE = /"(?:content|tool_calls)"\s*:\s*\[/;
const GATE_EFFORT_DOWN = { max: "high", high: "medium", medium: "low", low: "low" };

// 增量门控特征扫描器（O(1) 内存、O(n) 总扫描，替代每 chunk 对累积全文跑正则的 O(n²) 重扫）：
// 1) 先做 C(T) 空白折叠（每个 \s+ 游程归一为单个 ASCII 空格）再匹配（折叠按增量构造——carry 为
//    上轮折叠产物，每轮仅折叠 delta 并去重跨界双空格，与一次性折叠全文逐字符等价）。本组正则只由
//    「非空白字面量 + \s*（无 \s+）+ (\w+)」组成：折叠不改变非空白字符的序列与相邻性，\s* 只区分
//    (\w+) 捕获（词内无空白）也不受空白游程长度影响 → 折叠前后 .test 布尔及首个 (\w+) 捕获严格等价。
//    例外是 GATE_TEXT/GATE_ACTIONABLE 的 [^"]+ 值——值长无界：
//    反例（第二轮终审必修 A）：chunk1=`"content":"`+129a、chunk2=`"`。首片后 carry 只剩 128a（锚点被
//    淘汰），次片窗口内无锚点 → 漏报 text/actionable，长正文流被误判死亡流触发无谓救援重试。
// 2) 上界论证（对窗口正则探针）：折叠后任一最小命中见证的非空白码元数有界（各布尔探针 ≤23 个；
//    finishReason 的 (\w+) 词长 L 时为 18+L 个）。窗口只保留末尾 GATE_CARRY_NON_WS 个非空白字符
//    （连同其间的单空格，折叠后总长恒 ≤ 2*N+1 字符）。latch 一旦置位不再重测；未置位时若此前全文
//    无匹配，新出现的匹配必延伸入本次 delta，其最小见证整体落在当前 carry 内（N=128 覆盖 finish
//    词长 ≤110 字符，真实 finish 值 ≤14 字符有近 8 倍余量）。first-match 锁存同理。
// 3) text（content 分支）与 actionable（content/tool_calls 字符串值分支）改由 O(1) 值区 DFA 跨轮承接
//    （锚点 "content":…:" / "tool_calls":…:" 自身非空白数 ≤19 必完整落入某轮窗口；值非空与闭合引号
//    由状态机持有，值长无界不再依赖窗口）：
//      0=空闲；1=已见开引号、值区尚无非引号字符；2=值区已有 ≥1 个 [^"] 字符；qIsContent 记录本轮
//      值属于 content 还是 tool_calls（前者闭合置 text+actionable，后者仅置 actionable，不误开正文直通）。
//      遇 "：state2 → actionable latch，且 qIsContent 时 text latch（[^"]+ 非空+闭合引号齐备，与全文
//            正则命中同构）；state1 → 空值（""）回 0（[^"]+ 为空，正则不命中）；`\"` 转义引号按 [^"]+ 口径
//            同样停在 "（state1/2 遇引号同判，与原正则一致）。
//      锚点须保留重叠匹配（exec 默认 lastIndex 跳到 match 尾会漏掉共享开引号形态，如
//    `"tool_calls":"content":"x"` 的第二个锚点起点恰是前一锚点尾引号 → 每轮命中后 lastIndex 回退到
//    am.index+1）；DFA 仅取大于当前 p 的最小未消费锚点尾推进（while tailEnds[ti] <= p），不跳扫合法锚点。
//      每轮只扫 delta 新增区，起点 = carry.length（delta 折叠后拼于 carry 之后，其内容天然始于
//    carry.length；跨界折叠位归属 carry 尾空白，上轮已扫）。不可用 merged.length - delta.length：
//    delta 前导长空白折叠后该值会退入 carry 甚至 0——state2 重扫锚点首引号会误 latch（反例：
//    carry=`"content":"ab`、delta=100 空格+x：起点若为 0 则锚点开引号被当闭合）。state1 跨轮
//    ⟺ 上轮锚点尾引号（非空白）恰为 carry 尾 → 本轮起点紧随其后扫描值区，无重扫无漏扫；
//    空白字符按 [^"]+ 口径计为值字符（state1+空白 → state2）。
//    actionable 的数组开分支（"content"/"tool_calls" 两键同权 ×[，原组合式口径）全字面量有界
//    （15 非空白），窗口正则安全，照旧。
const GATE_CARRY_NON_WS = 128;
function gateCarryOf(collapsed) {
  let nonWs = 0;
  for (let i = collapsed.length - 1; i >= 0; i--) {
    // 折叠后串中的空白字符只有 0x20（ASCII 空格），非 0x20 即非空白码元
    if (collapsed.charCodeAt(i) !== 32) {
      nonWs += 1;
      if (nonWs > GATE_CARRY_NON_WS) return collapsed.slice(i + 1);
    }
  }
  return collapsed;
}
function createGateScanner() {
  let carry = "";
  // 字符串值区 DFA 状态（见文件头部注释第 3 点）：与 carry 独立、跨轮持久的 O(1) 状态。
  let contentQ = 0;
  let qIsContent = true;
  // st 单对象就地更新：调用方可长期持有 st 引用，reset()（relay 换源重置本跳状态）后引用仍有效。
  // finishReason 未命中为 null（对应原 exec(text)?.[1] ?? undefined），调用点以 ?? "unknown" 收口。
  const st = {
    tool: false, text: false, reasoning: false, tail: false,
    lengthFinish: false, truncFinish: false, actionable: false, finishReason: null,
  };
  const pushStrDfa = (merged, dfaStart) => {
    if (st.text) return; // text latch 即 content 分支 actionable latch，DFA 使命完成
    GATE_STR_OPEN_RE.lastIndex = 0;
    const tailEnds = [];
    const tailIsContent = [];
    for (let am; (am = GATE_STR_OPEN_RE.exec(merged)) !== null;) {
      tailEnds.push(am.index + am[0].length);
      tailIsContent.push(am[1] === "content");
      GATE_STR_OPEN_RE.lastIndex = am.index + 1; // 保留重叠锚点（共享开引号），不回退到已消费 tail
    }
    let ti = 0;
    for (let p = dfaStart; p < merged.length;) {
      if (contentQ === 0) {
        while (ti < tailEnds.length && tailEnds[ti] <= p) ti += 1; // 已消费或位于游标前的尾不重复
        if (ti >= tailEnds.length) break; // 空闲态对非锚点字符无操作
        p = tailEnds[ti]; qIsContent = tailIsContent[ti]; ti += 1; contentQ = 1;
        continue;
      }
      if (merged[p] === '"') {
        if (contentQ === 2) {
          st.actionable = true;
          if (qIsContent) st.text = true;
        }
        contentQ = 0;
      } else if (contentQ === 1) contentQ = 2;
      p += 1;
    }
  };
  return {
    st,
    push(delta) {
      if (!delta) return; // 空增量（含 UTF-8 跨 chunk 半截多字节解码为空）不改变任何判定，直接跳过
      // 增量折叠：carry 是上轮折叠产物（内部仅单空格），只需折叠 delta 并按需去重跨界双空格
      // （carry 尾空白 × delta 头空白）——与 collapse(carry + delta) 逐字符等价，但免重扫 carry。
      const deltaCollapsed = delta.replace(GATE_WS_COLLAPSE_RE, " ");
      const merged = (carry.charCodeAt(carry.length - 1) === 32 && deltaCollapsed.charCodeAt(0) === 32)
        ? carry + deltaCollapsed.slice(1)
        : carry + deltaCollapsed;
      const dfaStart = carry.length; // delta 内容在 merged 中的起点（跨界折叠位归 carry 侧，上轮已扫）
      if (!st.tool) st.tool = GATE_TOOL.test(merged);
      if (!st.reasoning) st.reasoning = GATE_REASONING.test(merged);
      if (!st.tail) st.tail = GATE_STREAM_TAIL.test(merged);
      if (!st.lengthFinish) st.lengthFinish = GATE_LENGTH_FINISH.test(merged);
      if (!st.truncFinish) st.truncFinish = GATE_LENGTH_REASON.test(merged);
      // text 与 actionable 的字符串值分支：值区 DFA（[^"]+ 值长无界，carry 窗口必丢锚点，见反例）；
      // actionable 的数组开分支（content/tool_calls 两键，字面量有界）窗口正则安全。
      pushStrDfa(merged, dfaStart);
      if (!st.actionable) st.actionable = GATE_ACTIONABLE_OPEN_RE.test(merged);
      if (st.finishReason === null) {
        const m = GATE_FINISH_REASON_RE.exec(merged);
        if (m) st.finishReason = m[1];
      }
      carry = gateCarryOf(merged);
    },
    reset() {
      carry = "";
      contentQ = 0;
      qIsContent = true;
      st.tool = false; st.text = false; st.reasoning = false; st.tail = false;
      st.lengthFinish = false; st.truncFinish = false; st.actionable = false; st.finishReason = null;
    },
  };
}

// 构造死亡重试 body（基于原请求字符串重新序列化的副本；非聊天体返回 null 不重试）：
// max_tokens/max_completion_tokens 扩至 clamp(原值×2, minTokens, maxTokens)
// （都缺省时注入 minTokens——上游默认小预算也是死因）；reasoning_effort 降一档，
// 未设置视为最高档起步降（部分上游对 effort 不敏感，如 kimi 实测降档不缩短推理，
// 此时仅靠扩预算起效；两者都不奏效则重试仍死，由调用方原样回放）。
function gatePatchRetryBody(bodyText, minTokens, maxTokens) {
  let parsed;
  try { parsed = JSON.parse(bodyText); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.messages)) return null;
  const cur = Number(parsed.max_tokens ?? parsed.max_completion_tokens ?? Number.NaN);
  const boosted = Math.max(
    minTokens,
    Math.min(maxTokens, Number.isFinite(cur) && cur > 0 ? cur * 2 : minTokens),
  );
  if (parsed.max_tokens !== undefined || parsed.max_completion_tokens !== undefined) {
    if (parsed.max_tokens !== undefined) parsed.max_tokens = boosted;
    if (parsed.max_completion_tokens !== undefined) parsed.max_completion_tokens = boosted;
  } else {
    parsed.max_tokens = boosted;
  }
  parsed.reasoning_effort = GATE_EFFORT_DOWN[String(parsed.reasoning_effort ?? "")] ?? "low";
  return JSON.stringify(parsed);
}

// 用已缓冲 chunk + 仍持有的 reader 构造回放流（release/hold 超时后的直通接管）。
// pull 内每次最多入队一块（先按游标吐已缓冲 chunks 再读 reader），避免 start 一次性 enqueue 数千块
// 把下游 ReadableStream 队列撑到 O(N)，触发 Node 内部 dequeueValue(Array.shift) O(N²) 出队退化。
function gateReplayStream(reader, chunks) {
  let idx = 0;
  return new ReadableStream({
    async pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(chunks[idx++]);
        return;
      }
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (e) { controller.error(e); }
    },
    cancel(reason) { return reader.cancel(reason).catch(() => {}); },
  });
}

// ── v3（2026-10-08「初始化死寂」专项）：reasoning delta 流式透传泵 ────────────
// Response 立即返回（按需 pull 逐 chunk 分类、即达即转，尊重下游背压、队列深度有界）。
// 入口约定：gateConsume probe 期命中 GATE_REASONING（首个 reasoning delta）且
// content-type 为 SSE 时调用本函数；reader 的 seedChunks（probe 缓冲，含首个
// reasoning 帧的先行字节）由泵先行回放，再接管剩余。
// 逐帧语义（正则/预算与 v2 probe 同源，唯一差异是「reasoning 不再扣留」）：
//   - 观察态 → chunk 原样转发（SDK 实时产出 reasoning-delta，思考可见——专项收益）；
//   - tool_calls 起始（跨 chunk 累积命中）→ holdKind="tool"：该帧起收 holdBag 扣到
//     源尾——半截参数零透传（原子化核心）；inter-chunk 超时/字节超限 → mkRetryRaw
//     原体重试成功则整包丢弃换源续读（v2 rejectToolHold 在「fetch 已返回、reasoning
//     已透传」下的等价形态：fetch 层 reject 不可达，只退到流内重试+会话级兜底）；
//   - 终局帧（带值 finish_reason / data:[DONE]）→ holdKind="tail"：扣到流尾，死亡
//     判定在流尾统一做——[DONE] 一旦交付，SDK 的 SSE 解析终结，续写必丢；
//     tail 扣留期超时（极端挂尾）→ 放行扣留帧转观察（劣化但有界，挂死由外层
//     chunkTimeout 看门狗兜底），不无限悬置；
//   - 流尾死亡判定复用 v2 正则：缺口 A（finish=length|stop 且 !GATE_ACTIONABLE）/
//     缺口 B（GATE_TOOL+finish=length）→ mkRetry 补丁体重试，成功 → 丢弃本跳 holdBag
//     换源续读（SDK reasoning part id 固定 "reasoning-0" 且状态机幂等，跨跳拼接安全）；
//     失败/耗尽 → holdBag 原样回放（=v2 「原样回放死亡流」底线）。
//   - 正文粘滞护栏（2026-10-08 审计）：观察态一旦透传过非空 content（contentDelivered
//     粘滞、换源不清零），一切续试（缺口 B / 观察断流 / hold 断流 / tool 超时超限）都会
//     使第二跳正文拼接成调用方可见重复 → 一律放弃续试、按各路径终局底线处置（缺口 B →
//     原样回放；观察断流 → 原样上抛；tool hold → reject 可重试错；tail hold → 回放收尾）。
//     reasoning 拼接重复是 relay 设计已接受代价，正文重复不可接受；缺口 A 在正文已透传
//     时被同跳 GATE_ACTIONABLE 挡住（正文已在 text 里），无需额外护栏。
// 取消直通不变式：isCancellation 一律 fail(err) 原样上抛/reader.cancel 级联，不吞；
// 取消护栏（审计必修）：任何续试点先查 consumerGone——已取消则不再发起新请求/换源
// （取消后的多余上游请求 + 换源后无人 cancel 的连接泄漏），在途续试响应体即时归还。
// hold 期续试失败的错误形态对齐 rejectToolHold（gateToolHoldReject 标志，isRetryable
// 消费后走 Kilo 会话级重试）——半截参数仍未透传，重试零重复。
// 遥测：入口 reasoning_released（在 gateConsume 记）、终局 stream_end_release
// （含 relayed 字节数）；节流复用 gateTelemetry（模块级 gateTelemetryBudget）。
function gateStreamRelay(res, reader, seedChunks, model, opts) {
  const { mkRetry, mkRetryRaw, retryLeft: retryBudget, toolHoldMs, bufferLimitBytes, holdMs, telemetry } = opts;

  // 泵与 cancel() 共享的状态（cancel 需触达 upstream，故提升到函数作用域）
  let upstream = reader;
  let consumerGone = false; // 消费方已 cancel 输出流：stop 泵+级联取消上游
  let dec = new TextDecoder();
  const gateScan = createGateScanner(); // 本跳增量特征扫描（替代原 text 累积全量重扫；换源重置）
  const gst = gateScan.st;
  let holdBag = [];         // 扣留帧（tool 半截参数 / 终局帧）
  let holdBytes = 0;
  let holdKind = null;      // null=观察态 | "tool" | "tail"
  let holdDeadline = 0;     // inter-chunk 窗口（chunk 到达时评估，无读超时 race）
  let delivered = 0;        // 已透传字节（跨跳累计，遥测/诊断用）
  // 观察态已透传正文（content）——跨跳粘滞、换源不清零（正文一经交付无法收回）：
  // 缺口 B（tool_calls+finish=length）重试会追加第二跳 content → 调用方看到重复正文；
  // 已交付正文时禁用缺口 B（回退 publishHoldBag 原样回放 = v2 口径，reasoning 拼接
  // 重复为 relay 设计已接受，正文重复不可接受）。
  let contentDelivered = false;
  let retryLeft = retryBudget;

  // 按需 pull 驱动（替代 start() 自由泵）：WHATWG Streams 保证上一次 pull promise settle 前不会重入 pull。
  // 每次 pull 最多向 controller.enqueue 一块就返回（观察态直接读一块转一块；扣留袋经 replay 逐块吐出），
  // 使下游内部队列深度恒 ≤ highWaterMark(1)，彻底消除 Node dequeueValue 对超长数组 Array.shift 的 O(N²) 退化，
  // 同时让慢消费端背压自然传导回上游 reader（不无限囤块）。分支判定、续试、回放顺序与原自由泵完全一致。
  let preq = seedChunks.slice();
  let preqIdx = 0;
  let replay = [];        // 待按序吐出的扣留帧回放队列（每次 pull 最多出队一块）
  let replayIdx = 0;
  let replayClose = false; // 回放队列排空后立即 close（终局/挂尾释放路径）
  let finished = false;    // close/error/cancel 后幂等，晚到 pull 直接返回

  async function doPull(controller) {
    const close = () => { finished = true; try { controller.close(); } catch { /* 已终态 */ } };
    const fail = (err) => { finished = true; try { controller.error(err); } catch { /* 已终态 */ } };
    const emit = (chunk) => {
      if (consumerGone) return false;
      try { controller.enqueue(chunk); return true; } catch { consumerGone = true; return false; }
    };
    const resetStreamState = () => {
      gateScan.reset(); dec = new TextDecoder();
      holdBag = []; holdBytes = 0; holdKind = null; holdDeadline = 0;
    };
    const stashHoldBag = () => {
      const bag = holdBag;
      holdBag = []; holdBytes = 0; holdKind = null;
      for (const c of bag) replay.push(c);
    };
    // 就地续试：patched=true → mkRetry（补丁体，缺口 A/B）；false → mkRetryRaw（原体，
    // hold 断流/超时/超限）。与 v2 同源预算 retryLeft 递减，防重试风暴。
    // 返回："cancelled" | null（无预算/失败）| Response（成功）。
    const splice = async (reason, patched) => {
      if (retryLeft <= 0) return null;
      if (consumerGone) return null; // 取消护栏：已取消不再发起新上游请求
      let next = null;
      try {
        next = patched ? await mkRetry(reason) : await mkRetryRaw(reason);
      } catch (err) {
        if (isCancellation(err)) fail(err); // 取消直通：isCancellation 不容错不变式
        return null;
      }
      // 取消护栏：续试请求在途期间消费者已 cancel → 新响应体立即取消归还，不换源
      if (consumerGone) {
        try { next?.body?.cancel?.()?.catch?.(() => {}); } catch { /* 忽略 */ }
        return null;
      }
      if (next && next.ok && next.body) { retryLeft--; return next; }
      try { next?.body?.cancel?.()?.catch?.(() => {}); } catch { /* 忽略 */ }
      return null;
    };

    try {
      for (;;) {
        // 取消护栏（2026-10-08 审计）：cancel() 后 pending read 可能以 done/失败返回，
        // 泵不得继续 splice（会在已取消的流上发起多余上游请求、且换源后新 upstream
        // 无人 cancel 泄漏连接）——所有续试点统一先过此门。
        if (consumerGone) { finished = true; cancelCurrent(); return; }
        // ① 优先吐回放队列（每次 pull 最多一块，保序且有背压）
        if (replayIdx < replay.length) {
          const c = replay[replayIdx++];
          const last = replayIdx >= replay.length;
          if (last) { replay = []; replayIdx = 0; }
          if (!emit(c)) { finished = true; cancelCurrent(); return; }
          if (last && replayClose) { replayClose = false; close(); }
          return;
        }
        if (replayClose) { replayClose = false; close(); return; }
        // ② 取下一块（先回放 probe 缓冲再读上游）
        let chunk;
        let isDone = false;
        if (preqIdx < preq.length) {
          chunk = preq[preqIdx++];
          if (preqIdx >= preq.length) { preq = []; preqIdx = 0; }
        } else {
          let r;
          try { r = await upstream.read(); }
          catch (err) {
            if (finished || consumerGone) return;
            if (isCancellation(err)) { fail(err); return; } // 取消直通（v1 同不变式）
            // 观察态断流：正文已透传 → 不可整流重放（重试必致正文重复），直接原样上抛；
            // 仅纯 reasoning 已透传（正文未交付）时原体重试
            if (holdKind === null) {
              if (!contentDelivered) {
                const out = await splice("break", false);
                if (out) { cancelCurrent(); resetStreamState(); upstream = out.body.getReader(); continue; }
              }
              telemetry("relay_break_release", { relayed: delivered, contentDelivered }, model);
              fail(err); // 断流原样上抛（withStreamBreakRewrap 重包装 → Kilo 会话级重试）
              return;
            }
            // hold 期断流：半截参数在 holdBag → 原体重试，成功丢弃整包换源（零重复）；
            // 正文已透传（tool 起始前已观察放行过 content）时同观察态口径不上抛重试包
            const out = contentDelivered ? null : await splice(holdKind === "tool" ? "hold_break" : "tail_break", false);
            if (out) { cancelCurrent(); resetStreamState(); upstream = out.body.getReader(); continue; }
            telemetry("relay_hold_break_release", { holdKind, relayed: delivered, contentDelivered }, model);
            if (holdKind === "tool") {
              // 半截参数不可交付 → 可重试错误（对齐 rejectToolHold 形态，会话级重试）
              const e = new Error(`reasoning-gate relay toolHold 断流且${contentDelivered ? "正文已透传不可整流重试" : "续试失败"}，半截工具参数未透传`);
              e.statusCode = 200; e.gateToolHoldReject = "hold_break";
              fail(e);
              return;
            }
            stashHoldBag(); replayClose = true; // 排空 replay 后 close（loop 顶部处理）
            continue;
          }
          chunk = r.value;
          isDone = r.done;
        }

        if (isDone) {
          // 取消护栏：cancel() 后 pending read 以 done 返回 → 不再做死亡判定/续试
          if (consumerGone) { finished = true; cancelCurrent(); return; }
          // ── 流尾：死亡判定 + 终局处置（v2 gateConsume 尾部语义的接续形态）──
          const finish = gst.finishReason ?? "unknown";
          const wasHolding = holdKind === "tool" || holdKind === "tail";
          // 缺口 A：推理吃光预算/正文全空（正文已透传时本不可能成立，护栏双保险）
          if (retryLeft > 0 && !contentDelivered && gst.lengthFinish && !gst.actionable) {
            const out = await splice(undefined, true);
            if (out) {
              cancelCurrent(); resetStreamState();
              upstream = out.body.getReader();
              telemetry("relay_gap_retry", { via: "relay_gap_a", relayed: delivered }, model);
              continue;
            }
          }
          // 缺口 B：tool_calls + finish=length（参数被截断，与缺口 A 互斥）；
          // 正文已透传 → 禁用（重试第二跳 content 会拼接成可见重复），回退原样回放
          if (retryLeft > 0 && !contentDelivered && gst.tool && gst.truncFinish) {
            const out = await splice("truncated_tool_args", true);
            if (out) {
              cancelCurrent(); resetStreamState();
              upstream = out.body.getReader();
              telemetry("relay_gap_retry", { via: "relay_gap_b", relayed: delivered }, model);
              continue;
            }
          }
          // 终局出口：扣留帧原样回放（死亡流/合法终局的 v2 底线——不劣化）
          stashHoldBag();
          replayClose = true;
          telemetry("stream_end_release", { finishReason: finish, toolHolding: wasHolding, retryLeft, relayed: delivered }, model);
          continue;
        }

        // ── 每 chunk 分类（与 v2 probe ①②③④ 一致 + ⑤观察放行）──
        gateScan.push(dec.decode(chunk, { stream: true }));
        const size = chunk.byteLength ?? chunk.length ?? 0;
        // ② tool_calls 起始：扣留起点（半截参数零透传，原子化核心）
        if (holdKind === null && gst.tool) {
          holdKind = "tool";
          holdDeadline = Date.now() + toolHoldMs;
          holdBag.push(chunk); holdBytes += size;
          continue;
        }
        // ④ 终局帧 pre-hold：[DONE] 交付即终结 SDK SSE 解析，扣到死亡判定之后
        if (holdKind === null && gst.tail) {
          holdKind = "tail";
          holdDeadline = Date.now() + holdMs;
          holdBag.push(chunk); holdBytes += size;
          continue;
        }
        if (holdKind === "tool") {
          holdBag.push(chunk); holdBytes += size;
          // ③ toolHold inter-chunk 超时/字节超限：原体重试（必修项①——直通=交付残缺件）；
          // 正文已透传 → 跳过续试（重试必致正文重复），直接按可重试错误上抛
          if (Date.now() > holdDeadline || holdBytes > bufferLimitBytes) {
            const lim = holdBytes > bufferLimitBytes ? "buffer_limit" : "inter_chunk_timeout";
            const out = contentDelivered ? null : await splice(lim, false);
            if (out) { cancelCurrent(); resetStreamState(); upstream = out.body.getReader(); telemetry("reasoning_gate_retry", { via: `relay_${lim}`, relayed: delivered }, model); continue; }
            telemetry("stream_break_release", { via: `relay_${lim}`, relayed: delivered, contentDelivered }, model);
            // 续试失败 → 可重试错误上抛（retryLeft 共享递减已耗尽；会话级重试兜底）
            const e = new Error(`reasoning-gate relay toolHold ${lim}，续试失败，半截工具参数未透传`);
            e.statusCode = 200; e.gateToolHoldReject = lim;
            fail(e);
            return;
          }
          holdDeadline = Date.now() + toolHoldMs;
          continue;
        }
        if (holdKind === "tail") {
          holdBag.push(chunk); holdBytes += size;
          // tail 扣留期超时（极端挂尾）：放行扣留帧转观察，有界劣化不做无限悬置
          if (Date.now() > holdDeadline || holdBytes > bufferLimitBytes) {
            telemetry("stream_tail_timeout_release", { relayed: delivered }, model);
            stashHoldBag(); // holdKind 归 null，回放队列排空后回到观察态逐块放行
            // 扣留帧里若夹带正文（畸形流在终局帧后还有 content），已交付即粘滞
            if (gst.text) contentDelivered = true;
            continue;
          }
          continue;
        }
        // ⑤ 观察态：reasoning/正文/角色帧即达即转（入队一块立即返回，严格尊重背压）
        if (emit(chunk)) {
          // 正文粘滞标记：非空 content 一旦透传（本跳或此前跳），一切续试禁用
          if (gst.text) contentDelivered = true;
          delivered += size;
          return;
        }
        finished = true;
        cancelCurrent();
        return;
      }
    } catch (fatal) {
      // 泵内意外：兜底原样上抛（不吞任何非预期异常）
      telemetry("relay_pump_error", { error: String(fatal?.message ?? fatal).slice(0, 200) }, model);
      fail(fatal);
    }
  }
  function cancelCurrent() {
    Promise.resolve(upstream?.cancel?.()).catch(() => { /* 取消幂等：流可能已结束 */ });
  }

  return new Response(
    new ReadableStream({
      pull(controller) {
        if (finished) return;
        return doPull(controller);
      },
      cancel(reason) {
        consumerGone = true;
        finished = true;
        return Promise.resolve(upstream?.cancel?.(reason)).catch(() => { /* 幂等 */ });
      },
    }),
    { status: res.status, statusText: res.statusText, headers: res.headers },
  );
}

// gate_release 遥测节流 Map（module 级，2026-10-08「巨卡」专项）：
// 跨 gateConsume 调用共享，同 model 同 reason 10s 只记一条——原在 gateConsume 内新建，
// gateConsume 每响应调一次 → 节流退化为 per-call 永不命中 → 实证遥测里几乎每个成功流
// 都有一条 gate_release:text_released（4.85MB/36.6k 行）。引用规则：gateTelemetry
// 闭包引用模块顶层 const（与 GATE_* 常量同层，esbuild 顶层提升安全；TDZ 教训见 gateConsume
// 内注释：只在「闭包引用函数内 const」时踩）。
const gateTelemetryBudget = new Map();

// 纯缓冲回放流（流已结束：死亡/非死亡整包原样透传）。
function gateBufferedStream(chunks) {
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(chunks[i++]);
      else controller.close();
    },
  });
}

// 扣留观察一个 2xx 响应 body 并裁决（递归有界：每 hop retryLeft-1、独立 holdDeadline）。
// 返回 Response：
//   - 出现非空 content（未进入 toolHold）→ 回放缓冲 + 剩余直通（流式 UX 原样）；
//   - 出现 tool_calls 起始（[{）→ 进入 toolHold 原子化缓冲：扣留到流尾才回放——
//     工具参数中途断流时失败点在 fetch 层（半截参数从未交付调用方），
//     withFailover/Kilo 重试零重复，这是原子化的核心价值；
//   - hold 超时（在 chunk 到达时评估）/ 缓冲超字节上限：非 toolHold 期 → 放弃门控
//     转直通（回放缓冲 + 接管剩余，字节零丢失；缓冲内仅 reasoning 无半截参数）；
//     toolHold 期 → 弃流抛可重试错误（缓冲含半截工具参数，直通=交付残缺件，
//     2026-09-29 dual-review 必修项①）。完全静默的流由外层兜底：Kilo 的
//     chunkTimeout 看门狗/abort signal 会让 reader.read() 以 AbortError 拒绝并
//     原样上抛——不在本层用读超时竞争：race 输掉的一方仍占着 read 队列，
//     会把后续 chunk 吞给已被放弃的读取（实测数据丢失）。
//   - 流结束：死亡且可重试 → mkRetry() 下一跳同样门控；其余 → 原始字节原样回放。
// v3（2026-10-08 死寂专项）新增 ②.5：首个 reasoning delta（GATE_REASONING）且
// content-type 为 SSE → 转 gateStreamRelay 观察透传（Response 立即返回，reasoning
// 即达即转，「工具回合整流扣留」的死寂主要 phenotype 就在这条路径上）；非 SSE
// （application/json 整流响应）不进 relay——doGenerate 需要「一段完整 JSON」，
// 重试后两段拼接必炸句法解析，继续走 v2 原路（整流缓冲/死亡判定/原样回放）。
async function gateConsume(res, mkRetry, mkRetryRaw, retryLeft, holdMs, bufferLimitBytes, toolHoldMs, model) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  const chunks = [];
  const gateScan = createGateScanner(); // 增量特征扫描（替代累积 text 全量重扫；chunks 原字节缓冲不动，回放零丢失）
  const gst = gateScan.st;
  let bufferedBytes = 0;
  const deadline = Date.now() + holdMs;
  let toolHolding = false; // toolHold 原子化缓冲中（tool_calls 起始已出现，扣留到流尾）
  let toolDeadline = 0;    // inter-chunk deadline：从上一 chunk 起算的 toolHoldMs 窗口
  // v3：仅 SSE 可透传（headers.get 兼容无 Headers 实现的测试替身）
  const isRelayableSse = () => /event-stream/i.test(String(res?.headers?.get?.("content-type") ?? ""));

  // 放弃门控：回放已缓冲 + 接管剩余（真正的直通，不丢后续字节）。
  // 仅用于「缓冲内无半截工具参数」的路径（文本放行 / 非 toolHold 期超时与超限）。
  // 2026-10-01：出口遥测——此前 passthrough（文本放行/超时直通）完全无痕，
  // 事故取证只能靠时序反推；现在与 reject 一样有迹可查。
  const passthrough = (reason) => {
    gateTelemetry(reason ?? "passthrough", { toolHolding }, model);
    return new Response(gateReplayStream(reader, chunks), {
      status: res.status, statusText: res.statusText, headers: res.headers,
    });
  };

  // 弃流重试（2026-09-29 dual-review 必修项①）：toolHold 期的超时/超限，缓冲里是
  // 半截工具参数——回放直通会把残缺 tool-call part 交付调用方，正是本专项要消灭的
  // abort 形态。改为取消上游读取后抛可重试错误：缓冲从未交付，withFailover 整体重发
  // 零重复（与 T1 中途断流同机制）。
    // 零交付不变式（r2 复审必修项①核实结论——结构保证，无需运行时标志）：
    //   gateConsume 的唯一交付物是 return 的 Response，每个 return/throw 都是终端路径——
    //   passthrough() return 后本帧销毁，不存在「直通后继续读 chunk 再入 hold」的路径；
    //   rejectToolHold 仅在 toolHold 期可达，该期全部 chunk 尚在 chunks 缓冲、
    //   未创建过任何 Response。故 reject 时已交付字节恒为 0。
    // err.gateToolHoldReject：显式可重试标志（r2 必修项②——isRetryable 优先消费，
    //   不依赖 2xx 分支语义，防其日后调整时静默破坏弃流重试）；statusCode=200 同时
    //   保留（该失败本质是 2xx 响应 body 处理期弃流，供按状态分类的下游遥测取用）。
    // AbortError 不经此路径（read() 取消类拒绝在上方原样上抛，取消不容错不变式不受影响）。
    // 2026-10-01 专项：三出口的遥测补齐——passthrough/reject/dead-end 此前全部
    // 只有 reasoning_gate_applied/retry 记录，没有「放行/弃流/流结束原样回放」的
    // 终局遥测；本次事故（父流 180s 后中止子代理）在遥测里完全无痕就是因为
    // passthrough 没有留痕。节流语义与 watchdog 一致（同 model 同 reason 10s 一条）。
    // 2026-10-08「巨卡」专项：节流 Map 原先在这里（gateConsume 内）新建——gateConsume
    // 每响应调用一次 → per-call 节流永不命中 → gate_release 遥测刷屏（遥测实证）。
    // 已提升到模块级（gateConsume 之前的顶层定义），此处只留引用。
    // 2026-10-01 专项修正：gateConsume 是纯函数（不接收 model 参数），model 必须从调用方
    // 传入（gateConsume 的调用方 reasoningGateFetch已持有 model）。原实现从外层闭包
    // 引用 model 在 dist 构建后会因变量提升失败（model 在 gateConsume 作用域之外）——
    // 教训：闭包引用外层 const 在 build.mjs（esbuild 打包）后可能出现 TDZ 问题。
    // 节流 key 同步补 model 维度（原 key 无 model，与「同 model 同 reason」宣称不符）。
    const gateTelemetry = (reason, extra, fromModel) => {
      const key = `${fromModel ?? "unknown"}:${reason}`;
      const now = Date.now();
      if (now - (gateTelemetryBudget.get(key) ?? 0) < 10_000) return;
      gateTelemetryBudget.set(key, now);
      logFailover({ action: "gate_release", from: fromModel ?? "unknown", reason, ...extra }).catch(() => {});
    };
    // 2026-10-01 反向审查必修项：cancel 幂等化——上游流可能已正常结束（[DONE] 已消费
    // 但仍在 toolHold 期），此时 cancel 会抛 InvalidStateError；且必须等待 cancel 落地
    // 再 throw/return，否则残留的 read 队列会吞掉本 hop 之后的 chunk。
    const cancelReader = () =>
      Promise.resolve(reader.cancel()).catch((e) => {
        if (e?.name !== "InvalidStateError") throw e;
        // 流已正常关闭是预期路径，吞掉
      });
  const rejectToolHold = (reason) => {
    gateTelemetry(`toolhold_reject_${reason}`, (toolHolding ? { toolHolding: true } : {}), model);
    cancelReader().catch(() => {}); // 幂等，无效时静默（异常已在 cancelReader 内处理）
    const err = new Error(`reasoning-gate toolHold ${reason}，半截工具参数未交付`);
    err.statusCode = 200;
    err.gateToolHoldReject = reason; // isRetryable 显式消费；withReasoningGate 调用点据此记遥测
    throw err;
  };

  const relayableSse = isRelayableSse(); // 循环不变量：本响应 content-type 在消费期间不变，提循环外一次求值
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    bufferedBytes += value.byteLength ?? value.length ?? 0;
    gateScan.push(dec.decode(value, { stream: true }));
    // ① 文本优先：非空 content 即放行（等价原行为，保流式 UX）。已进入 toolHold 则
    //    不再解除——工具调用混排的前置文本同样扣留到流尾，原子性优先于流式。
    if (!toolHolding && gst.text) {
      return passthrough("text_released"); // 文本出现即放行（流式 UX 原样）
    }
    // ② 进入 toolHold：tool_calls 起始（[{）即原子化缓冲起点
    if (!toolHolding && gst.tool) {
      toolHolding = true;
      toolDeadline = Date.now() + toolHoldMs;
    }
    // ②.5（v3 死寂专项）：首个 reasoning delta + SSE → 观察透传。放在 ③④ 之前——
    // 死寂问题高发于「上游慢滴 reasoning」长尾（B 段 p99=176s），probe 的 holdMs/
    // 缓冲上限不该先扣留它；② 已命中的流（toolHolding）不转——toolHold 原子化优先。
    if (!toolHolding && relayableSse && gst.reasoning) {
      gateTelemetry("reasoning_released", { bufferedBytes }, model);
      return gateStreamRelay(res, reader, chunks, model, {
        mkRetry, mkRetryRaw, retryLeft, toolHoldMs, bufferLimitBytes, holdMs,
        telemetry: gateTelemetry,
      });
    }
    // ③ deadline 族（都在 chunk 到达时评估，绝不引入读超时 race）：
    //    toolHold 期 = inter-chunk 语义——上一 chunk 距今超 toolHoldMs → 弃流重试
    //    （必修项①：缓冲含半截参数，直通=交付残缺件）；chunk 在流则重置窗口
    //    （长工具参数生成不受罚）。非 toolHold 期维持原固定 holdMs deadline
    //    （从入口起算，缓冲内仅 reasoning 无工具参数，直通字节零丢失，v1 语义原样）。
    if (toolHolding) {
      if (Date.now() > toolDeadline) return rejectToolHold("inter_chunk_timeout"); // 慢滴超时：弃流重试
      toolDeadline = Date.now() + toolHoldMs;
    } else if (Date.now() > deadline) {
      return passthrough("hold_timeout_release"); // 扣留超时：放弃门控转直通
    }
    // ④ 缓冲字节上限：快速上游可在时限内灌爆内存（并发放大）。非 toolHold 期超限
    //    直通（仅 reasoning，零丢失）；toolHold 期超限同必修项①弃流重试（直通=半截件）。
    if (bufferedBytes > bufferLimitBytes) {
      if (toolHolding) return rejectToolHold("buffer_limit");
      return passthrough("buffer_limit_release");
    }
  }
  // 流结束仍无可行动输出 → 死亡判定（缺口 A：推理吃光预算/正文全空，v1 语义原样保留）
  // 2026-10-01：出口遥测补全——流结束原样回放（未触发 A/B 重试）此前完全无痕，
  // 本批事故的取证断点就是「父流 180s 超时被掐后遥测里看不到任何 gate 终局记录」。
  // 只记真实死亡流（finish=length|stop 且无可行动输出），避免正常流刷量。
  if (retryLeft > 0 && gst.lengthFinish && !gst.actionable) {
    let next = null;
    // 取消不容错（2026-09-29 查漏补缺）：mkRetry 的 fetch 被用户取消时 AbortError
    // 必须直通——旧 catch 无差别吞掉后会回放原始死亡流，用户已取消却交付空正文响应
    try { next = await mkRetry(); } catch (e) { if (isCancellation(e)) throw e; next = null; } // 其余网络错 → 回退原样回放
    if (next && next.ok && next.body) {
      cancelReader().catch(() => {});
      return gateConsume(next, mkRetry, mkRetryRaw, retryLeft - 1, holdMs, bufferLimitBytes, toolHoldMs, model);
    }
    try { next?.body?.cancel?.()?.catch?.(() => {}); } catch { /* 忽略 */ }
  }
  // 缺口 B（v2）：tool_calls 签名在 + finish=length = 工具参数被输出预算截断——
  // 半截 JSON 参数无法执行，重试是唯一生路；stop+tool_calls 是正常收尾，不重试。
  // 与缺口 A 互斥（A 要求 !GATE_ACTIONABLE，B 要求 GATE_TOOL 命中，不可能同时成立）；
  // A/B 共享同一 retryLeft 预算（递归时统一 -1，总重试次数不翻倍）；
  // mkRetry 失败/非 ok → 落到函数尾原样回放（不劣化底线）；retryLeft 递减天然有界，
  // 无重试风暴（审查必修项①）。
  if (retryLeft > 0 && gst.tool && gst.truncFinish) {
    let next = null;
    try { next = await mkRetry("truncated_tool_args"); } catch (e) { if (isCancellation(e)) throw e; next = null; } // 取消直通；网络错 → 回退原样回放
    if (next && next.ok && next.body) {
      cancelReader().catch(() => {}); // 幂等：上游已结束则静默
      return gateConsume(next, mkRetry, mkRetryRaw, retryLeft - 1, holdMs, bufferLimitBytes, toolHoldMs, model);
    }
    try { next?.body?.cancel?.()?.catch?.(() => {}); } catch { /* 忽略 */ }
  }
  // 终局出口（流尾原样回放）：A/B 均未命中或 retryLeft=0——留死亡/合法终局遥测，
  // 让「上游已返回但 Kilo 把它晾着」的事故至少有一条可追溯的 gate 记录。
  if (!gst.actionable) {
    gateTelemetry("stream_end_release", { finishReason: gst.finishReason ?? "unknown", toolHolding, retryLeft }, model);
  }
  return new Response(gateBufferedStream(chunks), {
    status: res.status, statusText: res.statusText, headers: res.headers,
  });
}

// 推理门控 fetch 包装：options.reasoningGate = true | {holdMs, retries, minTokens, maxTokens, toolHoldMs}
function withReasoningGate(baseFetch, cfg) {
  const call = baseFetch ?? globalThis.fetch;
  const retries = Math.max(0, Math.floor(Number(cfg?.retries ?? 1)));
  const minTokens = Number(cfg?.minTokens) > 0 ? Number(cfg.minTokens) : 32_768;
  const maxTokens = Math.max(minTokens, Number(cfg?.maxTokens) > 0 ? Number(cfg.maxTokens) : 65_536);
  const holdMs = Number(cfg?.holdMs) > 0 ? Number(cfg.holdMs) : 180_000;
  // toolHold 原子化缓冲的 inter-chunk deadline（默认 120s，审查建议从 300s 收敛）：
  // 只要 chunk 在流就不降级，该值只决定「toolHold 期多长时间无新 chunk 后弃流重试」；
  // inter-chunk 语义下 120s 对任何真实工具参数生成都已充裕（慢的真实上游表现为
  // chunk 间隔长，而不是单 chunk 间无进展超 2 分钟）。真正的静默挂死兜底仍是
  // undici bodyTimeout + abort signal，与本值无关。
  // 注意：toolHold 期超时是「弃流抛可重试错」（rejectToolHold），不是转直通——
  // 缓冲内是半截工具参数，直通=交付残缺件（2026-09-29 dual-review 必修项①）。
  const toolHoldMs = Number(cfg?.toolHoldMs) > 0 ? Number(cfg.toolHoldMs) : 120_000;
  // 扣留缓冲字节上限（默认 16MB，超限放弃门控转直通）：思考段常态 ~百 KB 量级，
  // 上限只防「快速异常上游在时限内灌爆内存」的资源风险，正常流量永远达不到。
  const bufferLimitBytes = Number(cfg?.bufferLimitBytes) > 0 ? Number(cfg.bufferLimitBytes) : 16 * 1024 * 1024;

  return async function reasoningGateFetch(input, init) {
    const method = init?.method ?? "POST";
    const url = String(typeof input === "object" && input !== null && "url" in input ? input.url : input);
    const bodyText = typeof init?.body === "string" ? init.body : null;
    if (method !== "POST" || bodyText === null || !/\/(chat\/)?completions(\?|$)/.test(url)) {
      return call(input, init);
    }
    let model = null;
    try { model = JSON.parse(bodyText)?.model ?? null; } catch { return call(input, init); }

    let attempt = 0;
    // reason（可选，v2）：缺口 B 传 "truncated_tool_args" 区分截断重试与缺口 A 死亡
    // 重试；无 reason 时遥测与日志行为与 v1 完全一致。
    const mkRetry = async (reason) => {
      const patched = gatePatchRetryBody(bodyText, minTokens, maxTokens);
      if (patched === null) throw new Error("reasoning-gate retry body patch failed");
      attempt++;
      await logFailover({ action: "reasoning_gate_retry", from: model, attempt, ...(reason ? { reason } : {}) });
      if (reason) {
        console.error(`hx-failover: reasoning-gate ${model} 工具调用参数被输出预算截断（tool_calls + finish=length，reason=${reason}），第 ${attempt} 次重试（扩预算+降推理档）`);
      } else {
        console.error(`hx-failover: reasoning-gate ${model} 推理吃光输出预算/正文为空（finish=length|stop 无可行动输出），第 ${attempt} 次重试（扩预算+降推理档）`);
      }
      return call(input, { ...init, body: patched });
    };
    // v3（relay 泵专用）：原体重发（不补丁、不换模型）——reasoning 已透传给调用方时，
    // 断流/超时/超限的重试只能复用原请求体（补丁体改变 max_tokens/effort，两跳输出
    // 无法对齐续接；原体重发保 reasoning 拼接连续）。遥测记 reasoning_gate_retry
    // reason=raw_*，attempt 与 mkRetry 共享口径。
    const mkRetryRaw = async (reason) => {
      attempt++;
      await logFailover({ action: "reasoning_gate_retry", from: model, attempt, reason: `raw_${reason ?? "unknown"}` });
      console.error(`hx-failover: reasoning-gate ${model} relay 流内续试（${reason ?? "unknown"}），第 ${attempt} 次（原体重发）`);
      return call(input, init);
    };

    const res = await call(input, init);
    if (!res.ok || !res.body) return res;
    // 扣留期读断/取消会从 gateConsume 原样上抛：取消直通、断流按可重试错误走降级链
    // ——与无门控时 body 读取断裂的错误语义一致，只是发生点从流消费期提前到 fetch 期。
    // v2 起工具参数尚在 toolHold 缓冲内（从未交付调用方），断流重试零重复（原子化）；
    // toolHold 期超时/超限走 rejectToolHold 弃流重试（必修项①），同样零交付。
    // v3 relay 泵在流内续试（mkRetryRaw）与流尾死亡重试（mkRetry）：budget 同源（retryLeft）。
    let gated;
    try {
      gated = await gateConsume(res, mkRetry, mkRetryRaw, retries, holdMs, bufferLimitBytes, toolHoldMs, model);
    } catch (e) {
      // 弃流重试的遥测（缓冲内半截参数从未交付）：可回溯 gate 弃流事件。
      // 遥测自身失败不得吞掉/覆盖原始弃流错误（r2 建议项防护）。
      if (e?.gateToolHoldReject) {
        try { await logFailover({ action: "reasoning_gate_toolhold_reject", from: model, reason: e.gateToolHoldReject }); } catch { /* 遥测失败不吞原错 */ }
      }
      throw e;
    }
    if (attempt > 0) {
      await logFailover({ action: "reasoning_gate_applied", from: model, attempt });
    }
    return gated;
  };
}

function isCoolingFactory(cooldown) {
  return function isCooling(id, cooldownMs) {
    const until = cooldown.get(id);
    if (until === undefined) return false;
    if (Date.now() >= until) {
      cooldown.delete(id);
      return false;
    }
    return true;
  };
}

function markFailedFactory(cooldown, lastFailure) {
  return function markFailed(id, cooldownMs, err) {
    cooldown.set(id, Date.now() + cooldownMs);
    // 冷却原因留存（2026-10-04 用户指示）：原样记下触发冷却的上游失败；
    // 全链冷却快速失败时逐字节透传最近一次的上游原文（2026-10-19：不加载任何
    // 自有前缀/包裹文案）。
    if (lastFailure && err !== undefined) {
      lastFailure.set(id, {
        at: Date.now(),
        status: err?.statusCode ?? err?.status,
        message: String(err?.message ?? err),
      });
    }
  };
}

// 可中断 sleep（2026-09-29 dual_review 必修项⑤核实属实，最小修复）：退避期传入
// 调用方 abortSignal，用户取消后立即唤醒——旧实现睡满全程（500~6000ms）才返回，
// 且醒来继续撞下一 hop/下一模型，取消响应迟滞+浪费请求。abort 拒绝用 isCancellation
// 可识别的形态（name="AbortError" 或 code="ABORT_ERR"），上抛路径与取消类错误同一语义：
// 不冷却、不换模型、不进重包装。timer/listener 双路径清理，不泄漏。
function backoffAbortError() {
  const e = new Error("The operation was aborted.");
  e.name = "AbortError";
  e.code = "ABORT_ERR";
  return e;
}
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(backoffAbortError()); return; }
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    const onAbort = () => { cleanup(); reject(backoffAbortError()); };
    signal?.addEventListener("abort", onAbort, { once: true });
    function cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  });
}

// 从 failover 配置提取模型名列表（供 chainOf 与「缺配置告警」共用）
function configuredModelsOf(options) {
  const raw = options?.failover;
  let list = [];
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    if (Array.isArray(raw.profiles)) list = raw.profiles;
    else if (typeof raw.chain === "object" && Array.isArray(raw.chain?.models)) list = raw.chain.models;
    else if (Array.isArray(raw.models)) list = raw.models;
  } else if (Array.isArray(raw)) {
    list = raw;
  }
  return list
    .map((p) => (typeof p === "string" ? p : p?.model ?? p?.id))
    .filter((m) => typeof m === "string" && m);
}

function singleModelOf(options) {
  const raw = options?.singleModel;
  const id = typeof raw === "string" ? raw : raw?.model;
  if (typeof id !== "string") return "";
  const value = id.trim();
  if (!value) return "";
  return value.startsWith("openllamas/") ? value.slice("openllamas/".length) : value;
}

function chainOf(options, currentModelId) {
  const pinned = singleModelOf(options);
  if (pinned) return [pinned];

  const models = configuredModelsOf(options);

  // 主模型永远排第一；去掉重复与嵌套（禁止嵌套：链内不得再含 failover 配置）
  const seen = new Set();
  const ordered = [currentModelId, ...models].filter((m) => {
    if (!m || seen.has(m)) return false;
    seen.add(m);
    return true;
  });

  return ordered;
}

// 调用方主动取消（用户按停止 / 会话被取消 / 客户端断连）绝不是上游故障：
// 必须原样直通抛出，否则会在已 aborted 的 signal 上把整条降级链各试 3 次（实测 4 模型 × 3 次 ≈ 8s），
// 并给每个模型打上冷却标记，导致冷却期内的备用模型被 skip_cooldown 跳过 → 真故障时无备用可用、直接停止。
// 判据优先用 name：跨包/跨 realm 的 AbortError 实例 instanceof Error 不成立；旧运行时无 Error.isError。
// 注意：TimeoutError/ResponseAborted 是 AI SDK 归一化后的真实超时/上游断流，仍按下文重试+降级处理。
function isCancellation(err) {
  const name = err?.name;
  if (name === "AbortError") return true;
  const code = err?.code ?? err?.cause?.code;
  return code === "ABORT_ERR";
}

// 渠道/模型不可用报文匹配（2026-09-28 dual-review 必修项：原 isRetryable 与
// isChannelUnavailable 各自硬编码同一组正则，口径漂移风险高——抽离共享常量统一引用）。
// 2026-10-01 根治（第四次措辞变体漏拦，21:50:37 生产事故实证）：原实现按状态码分
// 家族穷举——503 家族认 model_not_found 等，404 家族只认 NO_ROUTE_CANDIDATE；
// 网关（new-api）同一根因（渠道未配/下线）报文状态码与措辞自由组合（09-27 503
// "No available channel"、09-28 404 NO_ROUTE_CANDIDATE、10-01 404 model_not_found
// "Model not exist."），分家族穷举每换一张面孔就漏拦一次→fatal 直通用户，
// 健康降级链被整链放弃。根治=签名匹配与状态码家族解耦：同一正则覆盖 404/503
// 两家族（i 标志下大小写等价，含下划线/连字符变体 no_route_candidate）。
const CHANNEL_UNAVAILABLE_RE = /model_not_found|no[_-]?route[_-]?candidate|no available channel|model.?not.?available|no active channel candidate|model not exist|all channels? circuit[- ]open|ALL_CHANNELS_DEGRADED|all candidates failed/i;
// 报文来源拼接（dual-review 必修项：code 可能只在 body.code（不进 message）——
// message、data.error.message、data.error.code、顶层 data.code、responseBody 五路并集匹配，
// 任一携带渠道不可用签名即命中，避免单一字段缺失漏判。responseBody 兜底覆盖
// SDK 未将 body 解析进 data 的形态（顶层 code/msg 而非嵌套 error——2026-09-28 9l 实证）。
function channelUnavailableText(err) {
  const parts = [
    err?.message,
    err?.data?.error?.message,
    err?.data?.error?.code,
    err?.data?.code,
    err?.responseBody,
  ];
  return parts.filter((p) => p != null).map(String).join(" | ");
}

function isRetryable(err) {
  if (isCancellation(err)) return false;
  // reasoningGate toolHold 弃流（2026-09-29 r2 必修项②）：2xx body 处理期主动弃流、
  // 零内容已交付——显式可重试，不依赖下方 2xx 分支语义（防该分支日后调整时
  // 静默破坏弃流重试路径；statusCode=200 仅作下游遥测分类用）。
  if (err?.gateToolHoldReject) return true;
  const status = err?.statusCode ?? err?.status ?? err?.response?.status;
  if (typeof status === "number") {
    // 2026-09-27 查漏补缺 + 2026-10-01 根治：404/503 + 渠道/模型不可用签名 = 确定性
    // 故障（渠道没配/下线），3 连重试纯空转 ~8s（2026-09-27 生产实测）。签名与状态码
    // 家族解耦（见 CHANNEL_UNAVAILABLE_RE 注释）：404+model_not_found 与 503+同签名
    // 同等处理。不重试直接换链上下一模型（报文由上游 new-api 网关统一格式）。
    if ((status === 503 || status === 404 || status === 502) && CHANNEL_UNAVAILABLE_RE.test(channelUnavailableText(err))) {
      return false;
    }
    // 2xx 状态的 API 错误只可能是「成功响应 body 处理失败」（真实 API 错误必带 4xx/5xx），
    // 此错误从 doStream() 调用内抛出时尚无内容交付给调用方 → 可安全走内部重试/降级
    if (status >= 200 && status < 300) return true;
    return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
  }
  // 无状态码（网络中断/无效 key 导致的解析失败）也触发降级——legacy 的「API 错误即触发」
  return true;
}

// 过载判定（退避档位选择用，与 isRetryable 正交）：503 / cpu overloaded 报文 / 响应带
// Retry-After（含排队回执拦截器转出的 503+retry-after）任一命中即走 OVERLOAD_BACKOFF_MS。
// 已知取舍：503 也覆盖「无可用渠道」类确定性错误（hx-client 同口径）——慢退避只是
// 让死配置的失败暴露慢 ~6s，而把真过载期的快重试误放过的代价是全链连环冲击。
function isOverloadErr(err) {
  const status = err?.statusCode ?? err?.status;
  // 渠道/模型不可用（404/503+签名，见 isChannelUnavailable）：确定性故障——不 trip
  // 冷却标记（网关本身健康，别的模型照常可用），不进慢退避；isRetryable 已判 false
  // 走快速换 hop（markFailed 只冷却本模型，短 TTL 负缓存语义）。
  if (isChannelUnavailable(err)) return false;
  if (status === 503) return true;
  const h = err?.responseHeaders;
  const ra = typeof h?.get === "function" ? h.get("retry-after") : h?.["retry-after"];
  if (ra !== undefined && ra !== null) return true;
  return /cpu overloaded|system overloaded/i.test(String(err?.message ?? ""));
}

// 超时类失败判定（冷却档位选择用，与 isRetryable/isOverloadErr 正交）：408 请求超时 /
// 504 网关超时 / 524 Cloudflare 超时。这些状态本就 retryable（408 显式、5xx 家族），
// hop 内重试语义不变——只在重试耗尽后把冷却拉长（见 DEFAULT_TIMEOUT_COOLDOWN_MS），
// 避免持续超时的模型在每条消息上重撞 3 连 ~100s。状态访问器与 isRetryable 同源。
function isTimeoutErr(err) {
  const status = err?.statusCode ?? err?.status ?? err?.response?.status;
  return status === 408 || status === 504 || status === 524;
}

// 渠道/模型不可用判定（2026-09-27 查漏补缺）：new-api 网关对未配渠道/渠道下线的统一
// 报文（生产实证 2026-09-27：glm-5.2 渠道下线期持续 "No available channel for model
// glm-5.2 under group svip"；2026-09-28 07:29：404 NO_ROUTE_CANDIDATE；2026-10-01
// 21:50：404 model_not_found "Model not exist."——glm-5.3-flash 间歇 404，链上其他
// 模型全健康却整链 fatal 放弃）。渠道按模型隔离：只该跳过本 hop 换下一模型，
// 绝不 trip 全链冷却（渠道不会因 60s 等待恢复，也不会连累健康渠道）。
// 2026-10-01 根治：签名匹配与状态码家族解耦——404/503 共用 CHANNEL_UNAVAILABLE_RE，
// 杜绝「同一根因换状态码/措辞组合就漏拦」的分家族穷举模式性缺口。
// 正则经共享常量与 isRetryable 统一口径（dual-review 必修项）。
//
// 2026-10-07 三次补漏（实测代价：每步 2s+6s 退避 + 60s 冷却，用户体感「小慢」）：
// 网关对「全链熔断」另有两套措辞，此前**未进签名集**，被当 502/503 过载处理——
//   · 503 {"code":"ALL_CHANNELS_DEGRADED","message":"all channels circuit-open, nearest cooldown in Ns"}
//   · 502 {"code":"UPSTREAM_UNAVAILABLE","message":"all candidates failed"}
// 二者与「无可用渠道」同语义（渠道侧故障，非网关节流过载），且都会自报冷却窗口。
// 另：502 此前直接落在状态码家族之外 —— 它同样由网关主动发出，纳入。
// ⚠️ 本正则与 lib/hx-client.ts 的 isOverloadErr 签名集必须同源维护，改一处必改另一处。
//
// 2026-10-24 查漏补缺：400 + 「模型级区域/工作区策略不满足」同样按渠道不可用换 hop。
// 生产实证（failover-events.jsonl）：2026-10-22 06:57-08:20 deepseek-v4.1-flash-1017
// 连续 169 次 400 fatal——"Upstream request failed: This Go model requires Global
// regions. Select Global in your workspace's Privacy settings to use it."，占同期
// fatal 总量 79%。该类错误是**单模型渠道侧策略**问题（链上其他模型健康），此前
// 400 不在状态码家族内 → 每轮 fatal 直通打死回合，用户被反复阻断 83 分钟。
// 签名严格限定已实证的措辞，不泛化到普通 400 参数错误（那些必须 fatal 直通）。
const MODEL_POLICY_UNAVAILABLE_RE = /requires global regions/i;
// 402 同样只放行已实证的模型级余额签名（2026-10-24 04:12 kimi-k3.1-pro
// "insufficient personal balance" fatal）；普通 Payment required 仍原样 fatal。
const MODEL_QUOTA_UNAVAILABLE_RE = /insufficient personal balance/i;

function isChannelUnavailable(err) {
  const status = err?.statusCode ?? err?.status;
  if (status === 400) return MODEL_POLICY_UNAVAILABLE_RE.test(channelUnavailableText(err));
  if (status === 402) return MODEL_QUOTA_UNAVAILABLE_RE.test(channelUnavailableText(err));
  if (status !== 503 && status !== 404 && status !== 502) return false;
  return CHANNEL_UNAVAILABLE_RE.test(channelUnavailableText(err));
}

// ── 请求体积超限（413）自救（2026-10-24 专项）──────────────────────────
// 现象：会话累积大附件（图片/PDF）或超长工具输出后，单次请求 body 超过网关体积
// 上限（openllamas 侧 NestJS+Fastify，Fastify 默认 bodyLimit=1MiB），此后该会话
// **每个回合**都 413 fatal 直死——用户体感「执行任务老是 request body too large」。
// 生产实证：~/.local/share/kilo/failover-events.jsonl 3 天 37 次 413，跨
// deepseek/gpt-6-luna/glm 三条不同上游同文案 → 网关层体积上限，与模型上下文无关
// （token 溢出是 400 context length exceeded）。
//
// 对策：413 且本轮尚未交付任何内容时，按级别裁减 prompt 体积后**原地重试同一模型**
// （体积与模型无关，换 hop 只是把同样大的 body 换个上游再撞一次）。裁减只作用于
// 本请求的 prompt 副本：Kilo 会话状态与可见历史不变；代价是模型看到的是裁剪后的
// 旧上下文（附件省略、旧工具输出截断），远优于整轮 fatal。三级逐级加码，仍失败
// 才按原逻辑 fatal 直通（错误原文不改写，遵循「上游原文可见」约束）。
const BODY_TOO_LARGE_RE = /request body (?:is )?too large|payload too large|request entity too large|entity too large|body exceeds/i;
const MAX_BODY_SHRINK_LEVEL = 3;

function isBodyTooLarge(err) {
  const status = err?.statusCode ?? err?.status ?? err?.response?.status;
  if (status === 413) return true;
  // 状态码可能被网关包成 400/500，报文签名兜底（同 channelUnavailableText 五路并集口径）
  return BODY_TOO_LARGE_RE.test(channelUnavailableText(err));
}

// prompt 体积估算：Uint8Array 按字节数计（JSON.stringify 会展开成数字键对象，
// 几十 MB 的图片会因此被严重高估），其余按 JSON 文本长度近似。
function promptBytes(prompt) {
  try {
    const s = JSON.stringify(prompt, (_k, v) => (v instanceof Uint8Array ? `<bin:${v.byteLength}>` : v));
    return typeof s === "string" ? Buffer.byteLength(s) : 0;
  } catch {
    return 0;
  }
}

function truncateText(text, cap, label) {
  if (typeof text !== "string" || text.length <= cap) return text;
  return `${text.slice(0, cap)}\n…[已截断 ${text.length - cap} 字符：请求体积超限${label ? ` · ${label}` : ""}]`;
}

function shrinkToolResultOutput(output, cap) {
  if (!output || typeof output !== "object") return null;
  if (output.type === "text" || output.type === "error-text") {
    const next = truncateText(output.value, cap);
    return next === output.value ? null : { ...output, value: next };
  }
  if (output.type === "json" || output.type === "error-json") {
    let s;
    try {
      s = JSON.stringify(output.value);
    } catch {
      return null;
    }
    if (typeof s !== "string" || s.length <= cap) return null;
    return { type: "text", value: truncateText(s, cap) };
  }
  if (output.type === "content") {
    // content 型结果可能内嵌图片/文件块：整块降级为纯文本说明
    return { type: "text", value: "[工具结果中的附件/富内容已省略：请求体积超限]" };
  }
  return null;
}

// 工具调用参数也可能占主体（write/edit 的大段 content/newString）。必须保留
// tool-call 节点与 toolCallId，只把 arguments 换成带截断标记的小型 JSON 预览；
// 再次升级裁减已截断参数时只缩短 preview，避免层层套娃。
function shrinkToolCallInput(input, cap) {
  if (input?._kilo_truncated === true && typeof input.preview === "string") {
    const preview = truncateText(input.preview, cap, "tool-call input");
    return preview === input.preview ? null : { ...input, preview };
  }
  let s;
  try {
    s = JSON.stringify(input);
  } catch {
    return null;
  }
  if (typeof s !== "string" || s.length <= cap) return null;
  if (typeof input === "string") {
    const next = truncateText(input, cap, "tool-call input");
    return next === input ? null : next;
  }
  return { _kilo_truncated: true, preview: truncateText(s, cap, "tool-call input") };
}

/**
 * 按级别裁剪 prompt 副本；无可裁剪内容或体积未下降时返回 null（调用方据此继续升级）。
 * level 1：略去较早消息的附件、截断工具输出/调用参数与旧推理
 * level 2：略去全部附件、工具输出/调用参数进一步截断、旧推理丢弃、旧助手长文截断
 * level 3：只保留 system + 最后一条 user 起的消息窗口，并截断窗口内的长文本/推理/参数
 */
function shrinkPrompt(prompt, level) {
  if (!Array.isArray(prompt) || prompt.length === 0) return null;
  const before = promptBytes(prompt);
  const lastUserIdx = (() => {
    for (let i = prompt.length - 1; i >= 0; i--) if (prompt[i]?.role === "user") return i;
    return 0;
  })();
  const keepRecentCount = level >= 3 ? Math.max(1, prompt.length - lastUserIdx) : level === 2 ? 12 : 16;
  const recentFrom = Math.max(0, prompt.length - keepRecentCount);
  const toolCap = level >= 3 ? 600 : level === 2 ? 1200 : 4000;
  let changed = false;
  const out = [];

  for (let i = 0; i < prompt.length; i++) {
    const msg = prompt[i];
    if (!msg || typeof msg !== "object") {
      out.push(msg);
      continue;
    }
    // level 3：丢弃早期非 system 消息（以最后一条 user 为界，保证不会切断
    // assistant tool-call 与 tool-result 的配对——user 消息是回合天然边界）
    if (level >= 3 && i < lastUserIdx && msg.role !== "system") {
      changed = true;
      continue;
    }
    if (typeof msg.content === "string") {
      if (level >= 3) {
        const next = truncateText(msg.content, 20000, msg.role);
        if (next !== msg.content) {
          changed = true;
          out.push({ ...msg, content: next });
          continue;
        }
      }
      out.push(msg);
      continue;
    }
    if (!Array.isArray(msg.content)) {
      out.push(msg);
      continue;
    }
    const isRecent = i >= recentFrom;
    const parts = [];
    for (const part of msg.content) {
      if (!part || typeof part !== "object") {
        parts.push(part);
        continue;
      }
      if (part.type === "file") {
        // level 1 仅保留最近两条消息的附件；level >= 2 全部省略
        const keep = level === 1 ? isRecent && i >= prompt.length - 2 : false;
        if (keep) {
          parts.push(part);
        } else {
          changed = true;
          parts.push({ type: "text", text: "[附件已省略：请求体积超限]" });
        }
        continue;
      }
      if (part.type === "tool-call") {
        const next = shrinkToolCallInput(part.input, toolCap);
        if (next !== null) {
          changed = true;
          parts.push({ ...part, input: next });
        } else {
          parts.push(part);
        }
        continue;
      }
      if (part.type === "tool-result") {
        const next = shrinkToolResultOutput(part.output, toolCap);
        if (next) {
          changed = true;
          parts.push({ ...part, output: next });
        } else {
          parts.push(part);
        }
        continue;
      }
      if (part.type === "reasoning") {
        if (level >= 3) {
          // 当前回合的 reasoning 也在最终级限长；providerOptions/签名原样保留。
          const next = truncateText(part.text, 2000, "reasoning");
          if (next !== part.text) {
            changed = true;
            parts.push({ ...part, text: next });
            continue;
          }
        } else if (!isRecent) {
          if (level >= 2) {
            changed = true; // 旧推理整段丢弃
            continue;
          }
          const next = truncateText(part.text, 400);
          if (next !== part.text) {
            changed = true;
            parts.push({ ...part, text: next });
            continue;
          }
        }
        parts.push(part);
        continue;
      }
      if (part.type === "text" && (level >= 3 || (msg.role === "assistant" && level >= 2 && !isRecent))) {
        // 最终级包含当前 user/assistant：单条长消息不能再成为无解死角。
        const next = truncateText(part.text, level >= 3 ? 20000 : 2000, msg.role);
        if (next !== part.text) {
          changed = true;
          parts.push({ ...part, text: next });
          continue;
        }
      }
      if (part.type === "tool-approval-response" && level >= 3 && typeof part.reason === "string") {
        const next = truncateText(part.reason, 600, "tool-approval reason");
        if (next !== part.reason) {
          changed = true;
          parts.push({ ...part, reason: next });
          continue;
        }
      }
      parts.push(part);
    }
    // 协议约束：非 system 消息 content 不能为空（assistant/tool 消息留空会炸 SDK）
    if (parts.length === 0) {
      changed = true;
      parts.push({ type: "text", text: "[内容已省略：请求体积超限]" });
    }
    out.push({ ...msg, content: parts });
  }

  const after = promptBytes(out);
  if (!changed || after >= before) return null;
  return { prompt: out, before, after };
}

// ── 流中断错误重包装（2026-09-15 断流专项）────────────────────────────
// 背景：natapp 隧道偶发「200 OK + SSE 流中途断开」。AI SDK 在成功响应 body
// 读取阶段出错时（provider-utils wrapResponseBodyStream.pull，消费期抛出，
// 不经过 withFailover 的 catch）包装为 APICallError{statusCode:200,
// isRetryable:false, message:"Failed to process successful response"}；
// Kilo 的自动重试门（exe 反编译实证）只放行 APIError.isInstance &&
// (data.isRetryable || statusCode>=500)，于是错误直达用户，只能手动重发。
//
// 解法：doStream 返回的流外层再包一层，消费期读到流中断类错误时重包装为
// APICallError{isRetryable:true} 上抛，让 Kilo 会话级重试接管（整条消息重跑）。
// provider 侧绝不在流中途重放——流已交给调用方，重放必然重复输出（与
// chunkTimeout 看门狗注释同理）；chunkTimeout 主动中断也走同一重包装，
// 「挂死 30s」从用户面前报错变为自动重试。
//
// 取消类（用户停止/客户端断连）绝不重包装：原样上抛，避免已中止 signal 上空转。
function isStreamBreakError(err) {
  if (isCancellation(err)) return false;
  // 2xx 状态的 APICallError 即「成功响应 body 处理失败」的规范形态（版本鲁棒，
  // 不依赖 message 文案）；message 兜底覆盖老版本包装文案
  if (APICallError.isInstance(err)) {
    const s = err.statusCode;
    if (typeof s === "number" && s >= 200 && s < 300) return true;
    if (String(err.message ?? "").includes("Failed to process successful response")) return true;
  }
  // chunkTimeout 看门狗主动中断（流静默挂死）
  if (String(err?.message ?? "").includes("chunkTimeout 看门狗")) return true;
  // 网关排队回执穿透形态（2026-09-24）：AI_TypeValidationError 的 body 是
  // {"phase":"queued"} 排队回执而非补全/错误——fetch 层拦截是主防线，此为
  // 兜底（拦截器被绕过/新变体时仍标记可重试，让 Kilo 会话级重试接管）
  const qMsg = `${String(err?.name ?? "")} ${String(err?.message ?? "")}`;
  if (err?.name === "AI_TypeValidationError" && /phase[":\s]+(?:queued|pending)/.test(qMsg)) return true;
  // 裸 body 读取断裂（socket 层错误直接从底层流抛出的变体）
  const msg = `${String(err?.message ?? err)} ${String(err?.cause?.message ?? err?.cause?.code ?? "")}`;
  return /terminated|socket hang up|ECONNRESET|ECONNABORTED|ERR_STREAM_PREMATURE_CLOSE|premature close|underlying socket/i.test(msg);
}

// 干净断连形态（2026-09-26「Response stream ended without a finish reason」专项）：
// 隧道/上游把 SSE 连接半途掐断但 TCP 侧走优雅关闭（FIN 而非 RST）时，body 流
// 正常 EOF，SDK 兼容层 flush 判定 finishReason 未赋值 → 以「error part」入队
// InvalidResponseDataError("Response stream ended without a finish reason.")，
// 不经 reader.read() 拒绝路径（withStreamBreakRewrap 的 catch 拦不到），
// 也无 statusCode（Kilo 重试门不认）→ 错误直达用户。
// 识别两路：① error part 携带的 InvalidResponseDataError 且带该文案；
// ② 该形态从流上抛时的兜底（错误名 AI_InvalidResponseDataError，跨 bundle marker 不可靠，
//   以 message 文案为准——SDK 固定文案，无用户数据注入，无误伤面）。
function isNoFinishReasonError(err) {
  if (isCancellation(err)) return false;
  const name = String(err?.name ?? "");
  if (name !== "AI_InvalidResponseDataError" && name !== "InvalidResponseDataError") return false;
  return String(err?.message ?? "").includes("Response stream ended without a finish reason");
}

function rewrapStreamBreak(err) {
  if (APICallError.isInstance(err) && err.isRetryable === true) return err;
  // 错误正文 = 上游原文直传（2026-10-19 用户指示：不加载 hx-failover 前缀与自有
  // 包裹文案）；上游 message 缺失时才回退简短说明。
  const upstreamMessage = String(err?.message ?? err).trim();
  return new APICallError({
    message: upstreamMessage.slice(0, 300) || "上游流中断，已标记可自动重试",
    url: err?.url,
    requestBodyValues: err?.requestBodyValues,
    statusCode: err?.statusCode,
    responseHeaders: err?.responseHeaders,
    cause: err,
    // 关键：statusCode 可能是 200（「成功响应处理失败」），必须显式覆盖默认判定
    isRetryable: true,
  });
}

export function createHxFailover(options) {
  const { name = "hx", apiKey, headers, fetch: customFetch, failover: failoverOpts, ...rest } = options ?? {};

  // 降级链缺失告警（每工厂一次）：真源在 kilo.json provider.openllamas.options.failover.chain.models。
  // 显式配置空链（failover:{chain:{models:[]}}，测试隔离用）是刻意行为，不告警。
  const rawF = options?.failover;
  const explicitF = rawF !== undefined && rawF !== null && !(typeof rawF === "object" && Object.keys(rawF).length === 0);
  if (!explicitF) {
    console.error("hx-failover: 未配置降级链（kilo.json provider.openllamas.options.failover.chain.models）——仅用当前模型，无自动降级");
  }

  if (failoverOpts?.nested === true || Array.isArray(failoverOpts?.nested)) {
    throw new Error("禁止嵌套 failover 配置（legacy 语义，防循环依赖）");
  }

  // Kilo/自研扩展键不可透传给 @ai-sdk/openai-compatible（SDK 只读已知键，未知键静默丢弃——
  // 但留在 settings 里易被误当 SDK 能力排查，统一剥除；timeout/dual_review 由 plugin 侧直读 kilo.json）
  const EXTENSION_KEYS = ["failover", "moa", "chunkTimeout", "sseIdleTimeoutMs", "reasoningEcho", "reasoningGate", "compactionEffort", "timeout", "dual_review", "auto_decide", "singleModel", "sseGuard"];
  // thinking 模式 reasoning_content 回传兜底（kilo.json options.reasoningEcho；缺省 = 关闭）
  const reasoningEcho = options?.reasoningEcho === true;
  // 压缩请求 effort clamp（kilo.json options.compactionEffort；缺省 = 关闭）。
  // 运行时 agent.compaction.variant 钉选失效（7.8.18+）的保守绕行，判定见 classifyCompactionRequest。
  const compactionEffort = typeof options?.compactionEffort === "string" && options.compactionEffort.trim()
    ? options.compactionEffort.trim()
    : null;
  // 推理门控（kilo.json options.reasoningGate = true | {holdMs,retries,minTokens,maxTokens,toolHoldMs,bufferLimitBytes}；缺省 = 关闭）。
  // 组装顺序（内→外）：queuedAckGuard 恒开 → echo → gate → compactionEffort——压缩 clamp
  // 必须在最外层先改写请求体，再进入 gate 的重发体构造与 echo 补丁（否则 gate 重发可能
  // 从旧 body 重建并丢掉 clamp）；排队回执仍先在源头被拦。
  const gateCfg = options?.reasoningGate === true ? {} : (options?.reasoningGate && typeof options.reasoningGate === "object" ? options.reasoningGate : null);
  let fetchFn = withQueuedAckGuard(customFetch);
  if (reasoningEcho) fetchFn = withReasoningEcho(fetchFn);
  if (gateCfg !== null) fetchFn = withReasoningGate(fetchFn, gateCfg);
  if (compactionEffort) fetchFn = withCompactionEffort(fetchFn, compactionEffort);
  // SSE 守卫（恒开防线，options.sseGuard === false 或 {enabled:false} 显式关闭）：包在最外层——
  // 所有内层（echo/gate/compactionEffort）处理后的字节必经此处，流内 error 帧
  // 检测两条路径（直通与 relay 泵输出）全覆盖。包装在 queuedAckGuard 之上：
  // 排队回执是 JSON（content-type 不匹配 text/event-stream），守卫不激活。
  fetchFn = withSseGuard(fetchFn, options?.sseGuard !== false && options?.sseGuard?.enabled !== false);
  const sdkOptions = {
    ...rest,
    name,
    apiKey,
    headers,
    // 未启用任何包装时仅 queuedAckGuard 生效（恒开防线），行为与既往一致
    fetch: fetchFn,
  };
  for (const k of EXTENSION_KEYS) delete sdkOptions[k];

  const cooldownMs = Number(failoverOpts?.cooldownMs) > 0 ? Number(failoverOpts.cooldownMs) : DEFAULT_COOLDOWN_MS;
  // 超时类（408/504/524）耗尽专用冷却（见 DEFAULT_TIMEOUT_COOLDOWN_MS）：独立于基础
  // cooldownMs，非法/缺省回落默认 5min。仅作用于重试耗尽的 markFailed，不影响渠道不可用快切。
  const timeoutCooldownMs = Number(failoverOpts?.timeoutCooldownMs) > 0 ? Number(failoverOpts.timeoutCooldownMs) : DEFAULT_TIMEOUT_COOLDOWN_MS;
  // 冷却状态（modelId -> 失效截止时间戳）：工厂级实例（生产 Kilo 单进程单工厂无差异，
  // 测试多实例天然隔离互不污染——模块级 Map 曾让同进程多实例共享冷却状态）
  const cooldown = new Map();
  // 最近一次失败摘要（modelId -> { at, status, message }）：仅随冷却窗口有效，
  // 全链冷却 fail-fast 时把上游原文带给用户（过期记录靠冷却截止时间过滤）
  const lastFailure = new Map();
  const isCooling = isCoolingFactory(cooldown);
  const markFailed = markFailedFactory(cooldown, lastFailure);
  // 切换通知去重窗口（failover.noticeCooldownMs，正数；缺省 = max(cooldownMs, 5min)）：同一
  // 「主模型→备用」的切换提示在该窗口内只注入一次——主模型持续故障期每次调用都
  // 会切换到同一备用，不去重则每条回复流首重复同一条提示（2026-09-26 用户实证刷屏）。
  // 未显式配置时取 max(cooldownMs, 5min) 下限（见 DEFAULT_NOTICE_COOLDOWN_MS）：旧缺省
  // = cooldownMs（60s）导致持续故障期每条消息重复横幅。显式 noticeCooldownMs 仍优先。
  const noticeCooldownMs = Number(failoverOpts?.noticeCooldownMs) > 0 ? Number(failoverOpts.noticeCooldownMs) : Math.max(cooldownMs, DEFAULT_NOTICE_COOLDOWN_MS);
  // 工厂级（非模块级）：Kilo 单进程单工厂实例；测试多实例天然隔离互不污染
  const noticeDedup = new Map(); // "from->to" -> 提示过期时间戳
  // 过载退避可注入（failover.overloadBackoffMs，正数组）：生产用默认 2s/6s，测试注入小值
  // 验证路径命中而不真等 8s；非法值（非数组/含非有限正数）静默回落默认，不炸调用链。
  const overloadBackoffMs = Array.isArray(failoverOpts?.overloadBackoffMs)
    && failoverOpts.overloadBackoffMs.every((n) => Number.isFinite(n) && n >= 0)
    ? failoverOpts.overloadBackoffMs
    : OVERLOAD_BACKOFF_MS;
  // 流式空闲看门狗（kilo.json options.sseIdleTimeoutMs 优先，兼容旧键 chunkTimeout；仅接受整数 number 或十进制整数
  // 字符串，拒绝 0x/指数/小数/boolean/数组；非法或非正值回退旧键；两者都无有效值时不启用本包看门狗——模板恒配
  // sseIdleTimeoutMs=180000 且 audit-config R12c 强制校验，故生产主链始终开启；hx-client 的 60s 兜底只用于插件侧 ask）。
  // 模板禁用 options.chunkTimeout：Kilo 宿主 WLe.timeout 会把它映射成 AI SDK streamText 的
  // timeout.chunkMs，该定时器在工具执行期不解除，会把超时的 bash 等工具强行 abort 成「User aborted」。
  // 本包看门狗只包 doStream 返回的模型分片流，流正常 flush/取消即解除，绝不延伸到工具执行期。
  const validWatchdogMs = (v) => {
    if (typeof v === "number") return Number.isInteger(v) && v > 0 && v <= 2147483647 ? v : 0;
    if (typeof v !== "string") return 0;
    const s = v.trim();
    if (!/^\d+$/.test(s)) return 0;
    const n = Number(s);
    return Number.isSafeInteger(n) && n > 0 && n <= 2147483647 ? n : 0;
  };
  const chunkTimeoutMs = validWatchdogMs(options?.sseIdleTimeoutMs) || validWatchdogMs(options?.chunkTimeout);

  const provider = createOpenAICompatible(sdkOptions);

  // callOptions（可选，LanguageModelV3 doStream/doGenerate 的调用参数）：仅消费
  // abortSignal——退避 sleep 可被用户取消立即打断（见 sleep 注释）。
  async function withFailover(modelId, run, callOptions) {
    const chain = chainOf(options, modelId);
    let lastError;
    // 413 自救状态（跨 hop 共享：请求体积与模型无关，裁减级别只进不退）
    let currentOptions = callOptions;
    let shrinkLevel = 0;

    // 冷却判定对全链生效（含主模型）：主模型上一轮刚降级过 → 本轮直接跳到首个
    // 未冷却的备用，省去对已知故障模型的 3 连重试+退避（~8s 延迟与重复告警）。
    // 主模型冷却但备用也全在冷却 → 循环零执行，走下方 fail-fast 503（不空转不
    // 冲击刚失败过的上游，冷却到期自然恢复探测）；备用冷却与主模型语义一致。
    let startHop = 0;
    if (chain.length > 1 && isCooling(modelId, cooldownMs)) {
      await logFailover({ from: modelId, action: "skip_cooldown", hop: 0 });
      startHop = 1;
    }

    for (let hop = startHop; hop < chain.length; hop++) {
      const id = chain[hop];
      if (hop > 0 && isCooling(id, cooldownMs)) {
        await logFailover({ from: modelId, to: id, action: "skip_cooldown", hop });
        continue;
      }

      const model = provider.chatModel(id);

      for (let attempt = 0; attempt <= MAX_RETRIES_PER_HOP; attempt++) {
        try {
          return await run(model, id, hop, currentOptions);
        } catch (err) {
          lastError = err;
          // 取消类错误：只记一条诊断日志，立即原样抛出（不进冷却，不换模型）
          if (isCancellation(err)) {
            await logFailover({ from: modelId, at: id, action: "cancelled" });
            throw err;
          }
          // 413 请求体积超限自救必须先于普通 retryable 分类：网关也可能把体积错误
          // 包装成 500；若放在 !isRetryable 分支内，该形态会原体重试/换 hop，永远进不了自救。
          // 原地重试同一模型，不占 hop 重试预算（attempt -= 1 抵消循环自增）。
          if (
            isBodyTooLarge(err) &&
            shrinkLevel < MAX_BODY_SHRINK_LEVEL &&
            currentOptions &&
            Array.isArray(currentOptions.prompt)
          ) {
            // 逐级尝试：某一级无可裁剪内容或体积未下降时直接跳下一级；
            // 全部级别都无有效裁减才按原错误分类处理。
            let usedLevel = shrinkLevel;
            let shrunk = null;
            while (!shrunk && usedLevel < MAX_BODY_SHRINK_LEVEL) {
              usedLevel += 1;
              shrunk = shrinkPrompt(currentOptions.prompt, usedLevel);
            }
            if (shrunk) {
              shrinkLevel = usedLevel;
              await logFailover({
                from: modelId,
                at: id,
                action: "body_shrink_retry",
                level: shrinkLevel,
                bytesBefore: shrunk.before,
                bytesAfter: shrunk.after,
                status: err?.statusCode ?? err?.status ?? err?.response?.status,
              });
              currentOptions = { ...currentOptions, prompt: shrunk.prompt };
              attempt -= 1;
              continue;
            }
          }
          if (!isRetryable(err)) {
            // 2026-09-27 查漏补缺：503 渠道/模型不可用（model_not_found 类）虽然确定性失败，
            // 但渠道按模型隔离——只是本 hop 渠道没了，链上其他模型可能照常可用。
            // 不重试（空转），也不 fatal 直通（会放弃整条链）：立即换下一 hop（同 fallback 语义）。
            if (isChannelUnavailable(err)) {
              markFailed(id, cooldownMs, err);
              await logFailover({
                from: modelId,
                at: id,
                action: hop + 1 < chain.length ? "channel_fallback" : "channel_exhausted",
                to: chain[hop + 1],
                status: err?.statusCode ?? err?.status,
                error: String(err?.message ?? err).slice(0, 200),
              });
              break; // 换链上下一模型（不重试、不 fatal 直通）
            }
            // 不可重试错误（400 类协议/参数错误）原样直通，但必须入遥测：
            // 此前这类错误完全绕过降级链与日志（reasoning_content 400 排查时无迹可循）
            await logFailover({
              from: modelId,
              at: id,
              action: "fatal",
              status: err?.statusCode ?? err?.status,
              error: String(err?.message ?? err).slice(0, 200),
            });
            throw err;
          }

          if (attempt < MAX_RETRIES_PER_HOP) {
            // 过载感知退避（2026-09-24）：503/过载类换 2s/6s 慢退避给上游喘息，其余维持快退避；
            // 遥测带 overload 标记，事后可从 failover-events.jsonl 区分两档路径
            const overload = isOverloadErr(err);
            await logFailover({ from: modelId, at: id, action: "retry", attempt: attempt + 1, ...(overload ? { overload: true } : {}) });
            const backoff = (overload ? overloadBackoffMs : BACKOFF_MS)[attempt] ?? (overload ? 6000 : 1500);
            try {
              await sleep(backoff, callOptions?.abortSignal);
            } catch (abortErr) {
              // 退避期取消（2026-09-29 查漏补缺）：与 run() 路径的 cancelled 遥测
              // 对齐（phase=backoff 区分取消位置），然后原样上抛——不冷却不换模型
              if (isCancellation(abortErr)) {
                await logFailover({ from: modelId, at: id, action: "cancelled", phase: "backoff", attempt: attempt + 1 });
              }
              throw abortErr;
            }
            continue;
          }
          // 超时类（408/504/524）耗尽 → 拉长冷却（timeoutCooldownMs，缺省 5min），
          // 避免持续超时模型在每条消息上重撞 3 连重试；其余失败类保持基础 cooldownMs。
          const effCooldownMs = isTimeoutErr(err) ? timeoutCooldownMs : cooldownMs;
          markFailed(id, effCooldownMs, err);
          await logFailover({
            from: modelId,
            at: id,
            action: hop + 1 < chain.length ? "fallback" : "exhausted",
            to: chain[hop + 1],
            status: err?.statusCode ?? err?.status,
            cooldownMs: effCooldownMs,
            error: String(err?.message ?? err).slice(0, 200),
          });
          break; // 换链上下一模型
        }
      }
    }

    // R8：全链失败必须抛原始最后一个错误（保留可诊断性），不得静默吞错。
    // 例外：若最后一个错误是流中断类（含「无 finish_reason」干净断连形态），
    // 重包装为 isRetryable=true —— 内部重试/降级已尽力，Kilo 会话级重试是
    // 最后兜底；cause 保留原始错误，可诊断性不丢。
    // 特例：冷却跳过主模型后循环零执行（备用全冷却）→ 快速失败确定性 503：
    // 跳过不是失败，报原始错误会误导成上游故障；isRetryable 交给 Kilo 重试门，
    // 冷却到期后 Kilo 重试即恢复探测。
    // retry-after（2026-09-29 dual_review 必修项⑥核实属实）：不带节奏信号时 Kilo
    // 会话级重试立即回撞 fail-fast——遥测实证冷却期每 4-20s 重复 exhausted_cooldown
    // 一条（2026-09-29 10:41/14:16 两簇共 54 条）。附剩余冷却秒数：守约的下游
    // 自动按节奏退避；不守约的保持原语义（isRetryable 驱动），无行为回归。
    if (lastError === undefined && startHop > 0) {
      // 剩余冷却取全链最晚到期时间（含主模型），报真实等待而非上限值
      let maxUntil = cooldown.get(modelId) ?? 0;
      for (const m of chain.slice(1)) maxUntil = Math.max(maxUntil, cooldown.get(m) ?? 0);
      const remainS = Math.max(1, Math.ceil((maxUntil - Date.now()) / 1000));
      // 错误正文 = 上游原文，不包装自有文案（2026-10-04 用户指示；2026-10-19
      // 撤回 2026-10-18 的「计数前缀」改动：用户明确要求直接显示上游错误信息）。
      // 取最近一次失败（at 最大）的网关原始 message，逐字节透传；多模型明细
      // 留在遥测 lastFails 里。无留存记录时回退通用文案（上游原文缺失，无法透传）。
      // 503+retry-after 快速失败语义不变。
      const lastFails = [];
      let recentFail = null;
      for (const m of chain) {
        if ((cooldown.get(m) ?? 0) <= Date.now()) continue;
        const f = lastFailure.get(m);
        if (f) {
          lastFails.push({ model: m, status: f.status, message: f.message });
          if (!recentFail || f.at > recentFail.at) recentFail = f;
        }
      }
      await logFailover({
        from: modelId,
        action: "exhausted_cooldown",
        remainMs: maxUntil - Date.now(),
        ...(lastFails.length ? { lastFails } : {}),
      });
      // responseHeaders 必须是 Record：SDK extractResponseHeaders 返回
      // Object.fromEntries（dist:24130），传 Headers 实例时守约下游按
      // headers["retry-after"] 属性访问会静默取到 undefined（r2 红队实证）。
      const retryHeaders = { "retry-after": String(remainS) };
      const upstreamMessage = recentFail ? String(recentFail.message ?? "").trim() : "";
      throw new APICallError({
        message: upstreamMessage
          || `主模型与全部备用均在冷却中，约 ${remainS}s 后自动恢复`,
        url: undefined,
        statusCode: 503,
        responseHeaders: retryHeaders,
        isRetryable: true,
      });
    }
    if (isStreamBreakError(lastError) || isNoFinishReasonError(lastError)) {
      await logFailover({ from: modelId, action: "stream_break_rewrap", error: String(lastError?.message ?? lastError).slice(0, 200) });
      throw rewrapStreamBreak(lastError);
    }
    throw lastError ?? new Error("降级链全部失败");
  }

  // 流消费期错误重包装：doStream 建流成功后，body 读取/解析阶段的错误由读取方
  // 在 pull 时收到（不经过 withFailover 的 catch）——这正是生产断流（200 OK +
  // SSE 中途断开）的路径。此层在最外拦截：流中断类 → 重包装 isRetryable=true
  // 交给 Kilo 自动重试；取消类与其他错误原样直通。
  function withStreamBreakRewrap(stream, modelId) {
    const reader = stream.getReader();
    let emittedAny = false; // 断流前是否已产出内容（诊断用：Kilo 重试整条消息重跑）
    // 断流阶段诊断（2026-09-22）：elapsed/chunks 区分「流早期断」（建流即断，疑似隧道
    // 连接老化）与「流晚期断」（长思考/长生成中断，疑似隧道空闲回收或上游重启），
    // 下次断流时遥测直接给出流的存活时长与吞吐量
    const streamT0 = Date.now();
    let chunks = 0;
    return new ReadableStream({
      async pull(controller) {
        let next;
        try {
          next = await reader.read();
        } catch (error) {
          if (isStreamBreakError(error) || isNoFinishReasonError(error)) {
            const wrapped = rewrapStreamBreak(error);
            logFailover({
              from: modelId,
              action: "stream_break_rewrap",
              noFinishReason: isNoFinishReasonError(error),
              emittedAny,
              chunks,
              elapsedMs: Date.now() - streamT0,
              status: wrapped.statusCode,
              error: String(error?.message ?? error).slice(0, 200),
            });
            controller.error(wrapped);
          } else {
            controller.error(error);
          }
          return;
        }
        if (next.done) {
          controller.close();
          return;
        }
        // 干净断连的 error part 形态（2026-09-26 专项）：SDK flush 层把
        // 「流结束仍无 finish_reason」以 {type:"error", error:<InvalidResponseDataError>}
        // 入队而非从流上抛——catch 拦不到。转发给消费方前拦截：
        // 转为可重试 APICallError 经 controller.error 上抛（流终止语义不变，
        // 但 Kilo 重试门此时能认），与 RST 断流路径殊途同归。
        const part = next.value;
        const errPart = part && typeof part === "object" && part.type === "error" ? part.error : null;
        if (errPart && isNoFinishReasonError(errPart)) {
          const wrapped = rewrapStreamBreak(errPart);
          logFailover({
            from: modelId,
            action: "stream_break_rewrap",
            noFinishReason: true,
            viaErrorPart: true,
            emittedAny,
            chunks,
            elapsedMs: Date.now() - streamT0,
            status: wrapped.statusCode,
            error: String(errPart?.message ?? errPart).slice(0, 200),
          });
          controller.error(wrapped);
          return;
        }
        emittedAny = true;
        chunks++;
        controller.enqueue(next.value);
      },
      cancel(reason) {
        return reader.cancel(reason).catch(() => {});
      },
    });
  }

  // 流式空闲看门狗：chunkTimeout 期内没有任何新 chunk 则主动 error 流。
  // 背景：fetch timeout 只覆盖到响应头，body 阶段挂死会无限等待且上层无感知
  // （chunkTimeout 曾是「无消费者的无效配置」，2026-09-15 补实现）。
  // 看门狗把「静默挂死」转成「显式报错」，由上层（Kilo 重试/用户重发）接管；
  // 不触发本包的模型降级 —— 流已交给调用方，重放语义不安全。
  // 2026-10-01 专项（#12706 幽灵中止）：timer 在 flush/cancel 之外的生命周期不清理，
  // 会导致流已正常结束后 180s 再炸一次 controller.error（已关闭则静默，但偶发竞争
  // 会向上抛到已完成的 fiber，引发「父会话 model 流正常返回后整 180s 中止子代理」
  // 的事故形态）。本实现改为幂等状态机：
  //   - terminate 记录一次（flush/cancel/timeout 三条终止路径唯一入口）；
  //   - 任何重复终止调用静默忽略；timer 只在未终止时武装；
  //   - 遥测 `watchdog_armed`（武装一次）与 `watchdog_disarmed:reason`（解除一次），
  //     按 disarmed_by 区分用户取消（cancel）/ 正常结束（flush）/ 看门狗触发（timeout_fired）
  //     / timeout 二次触发（timeout_retry_fired——此形态此前完全无痕），供事后取证。
  //   - controller.error 只在 timeout 路径调用，且仅当流尚未终止；流已关闭时
  //     controller.error 会抛 InvalidStateError，被精确捕获（非特定错误继续上抛，
  //     不吞流生命周期错误）。
  function withChunkWatchdog(stream, ms, modelId) {
    let timer = null;
    // terminated: null | "flush" | "cancel" | "timeout_fired"——流终止原因（一次性写）
    let terminated = null;
    const clear = () => { if (timer) { clearTimeout(timer); timer = null; } };
    // 遥测节流：同一原因 10s 内只写一次（高频 chunk 流会反复触发 cancel/flush）
    const telemetryBudget = new Map();
    const telemetry = (action, reason) => {
      const key = reason ? `${action}:${reason}` : action;
      const now = Date.now();
      const last = telemetryBudget.get(key) ?? 0;
      if (now - last < 10_000) return;
      telemetryBudget.set(key, now);
      logFailover({ action, model: modelId, ...(reason ? { reason } : {}) }).catch(() => {});
    };
    const terminate = (reason) => {
      if (terminated) return false; // 幂等：已终止则静默
      terminated = reason;
      clear();
      telemetry("watchdog_disarmed", reason);
      return true;
    };
    const arm = (controller) => {
      if (terminated) return; // 已终止不再武装（flush/cancel 后 transform 不应再炸）
      clear();
      timer = setTimeout(() => {
        timer = null;
        if (!terminate("timeout_fired")) {
          // 双重触发（此前完全无观测）——留痕供取证
          telemetry("watchdog_disarmed", "timeout_retry_fired");
          return;
        }
        try {
          controller.error(new Error(`${modelId} 流式响应超过 ${ms}ms 无新数据（chunkTimeout 看门狗），已中断`));
        } catch (e) {
          // 流已关闭时 controller.error 抛 InvalidStateError——预期路径，吞掉
          if (e?.name !== "InvalidStateError") throw e;
        }
      }, ms);
      timer.unref?.(); // 看门狗不阻止进程退出
      telemetry("watchdog_armed");
    };
    const watch = new TransformStream({
      start(controller) { arm(controller); },
      transform(chunk, controller) { arm(controller); controller.enqueue(chunk); },
      flush() { terminate("flush"); },
      cancel() { terminate("cancel"); },
    });
    return stream.pipeThrough(watch);
  }

  function wrap(requestedModelId) {
    const modelId = singleModelOf(options) || requestedModelId;
    const inner = provider.chatModel(modelId);
    return {
      specificationVersion: "v3",
      provider: inner.provider ?? name,
      modelId,
      supportedUrls: inner.supportedUrls ?? {},
      async doGenerate(callOptions) {
        return withFailover(modelId, (m, _id, _hop, opts) => m.doGenerate(opts), callOptions);
      },
      async doStream(callOptions) {
        return withFailover(modelId, async (m, id, hop, opts) => {
          const result = await m.doStream(opts);
          let stream = result.stream;
          // 通知去重：同一「主模型→备用」在窗口内只注入一次提示。
          // 判定必须在注入前：流首已入队无法撤回。
          if (hop > 0) {
            const key = `${modelId}->${id}`;
            const until = noticeDedup.get(key) ?? 0;
            if (Date.now() < until) {
              // 窗口内重复切换：静默切换，不重复提示；留遥测痕迹供事后统计真实切换频次
              await logFailover({ from: modelId, to: id, action: "notice_dedup" });
              hop = 0;
            } else {
              noticeDedup.set(key, Date.now() + noticeCooldownMs);
            }
          }
          if (hop > 0) {
            // 切换通知（legacy 语义③）：在流首插入一行可见提示。
            // 必须保持 ReadableStream 语义（Kilo 会对 stream 调 pipeThrough），
            // 且 text-delta 必须配套 text-start/text-end（否则 Kilo 报 "text part ... not found"）。
            //
            // 注意：此处的 hop>0 意味着「切换在 doStream 建流之前完成」（上游在返回 stream 前就失败了），
            // 因此插入通知不会与已输出内容冲突。若失败发生在流读取过程中，异常由读取方抛出，
            // 不会回到本函数的重试逻辑 —— 即不存在「流中途换模型导致重复输出」的路径。
            const noticeId = "hx-failover-notice";
            const prepend = new TransformStream({
              start(controller) {
                controller.enqueue({ type: "text-start", id: noticeId });
                controller.enqueue({
                  type: "text-delta",
                  id: noticeId,
                  delta: `⚠️ [failover] ${modelId} 失败，已自动降级到 ${id}\n\n`,
                });
                controller.enqueue({ type: "text-end", id: noticeId });
              },
              transform(chunk, controller) {
                controller.enqueue(chunk);
              },
            });
            stream = stream.pipeThrough(prepend);
          }
          if (chunkTimeoutMs > 0) stream = withChunkWatchdog(stream, chunkTimeoutMs, id);
          // 最外层：消费期流中断 → 重包装 isRetryable=true，Kilo 会话级重试接管
          stream = withStreamBreakRewrap(stream, modelId);
          return { ...result, stream };
        }, callOptions);
      },
      // 供诊断读取（非官方字段，Kilo 忽略）
      hxFailoverChain: chainOf(options, modelId),
    };
  }

  const wrapped = (id) => wrap(id);
  wrapped.provider = name;
  wrapped.specificationVersion = "v3";
  wrapped.languageModel = (id) => wrap(id);
  wrapped.chatModel = (id) => wrap(id);
  wrapped.embeddingModel = (id) => provider.embeddingModel(id);
  wrapped.textEmbeddingModel = (id) => provider.textEmbeddingModel(id);
  wrapped.imageModel = (id) => provider.imageModel(id);
  return wrapped;
}

export default createHxFailover;
