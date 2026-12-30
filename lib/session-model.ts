// 会话选定模型提取（单模型质量闭环共用，纯函数零依赖）。
// 不能放进 hx-client：quality-gate 刻意不在模块级引入 hx-client 的副作用链
//（模块求值抛错会让三层门禁陪葬 "failed to load plugin"）。本文件无 import、无顶层副作用，
// 可被 plugin/quality-gate.ts 与 plugin/dual-review.ts 安全静态复用。
//
// 字段来源（kilo.db 实证）：
// - user 消息 info：{ role, agent, model: { providerID, modelID, variant } }
// - assistant 消息 info：{ role, agent, mode, providerID, modelID, variant }
// - session 行：{ agent, model: { id, providerID, variant } }
// 统一经 modelIdOf 归一化，兼容 modelID/id 两种命名与 openllamas/ 前缀。

export function modelIdOf(info) {
  const model = info?.model && typeof info.model === "object" ? info.model : {};
  const providerID = String(model.providerID || info?.providerID || "").trim();
  let id = String(model.modelID || model.id || info?.modelID || "").trim();
  if (id.startsWith("openllamas/")) id = id.slice("openllamas/".length);
  return { providerID, id };
}

export function normalizeModelPin(value) {
  const raw = typeof value === "string" ? value : value?.model;
  let id = typeof raw === "string" ? raw.trim() : "";
  while (/^openllamas\//i.test(id)) id = id.slice("openllamas/".length).trim();
  // 工具参数/序列化可能把缺失值写成字符串 "null"/"undefined"（含 openllamas/ 前缀形态）：
  // 一律视为未指定，否则会真的向上游请求名为 null 的模型（404 NO_ROUTE_CANDIDATE）。
  if (/^(null|undefined|none)$/i.test(id)) id = "";
  return id;
}

// 会话级提取：以最近一条用户消息的 agent/mode 判定是否单模型会话（切换模式后旧消息
// 不再生效）；选定模型取最近一条带模型的 info（换模型后不钉旧模型）。
// 只有 openllamas（或 providerID 缺失的历史形态）可经网关路由；其他 provider 返回
// pin=""、routable=false、blocked=true，调用方必须显式拒绝/阻断，不能回退到配置里的多模型席位。
export function singleSessionInfoOf(list) {
  const arr = Array.isArray(list) ? list : Array.isArray(list?.data) ? list.data : [];
  const flagOf = (m) => {
    const info = m?.info ?? {};
    return String(info.agent || info.mode || "").trim();
  };
  // 以最近一条用户消息的 agent 为准（会话可中途切换模式）；用户消息缺 agent 时
  // 退回最近一条带 agent/mode 的消息。不能「任意一条是 single 就算」——切走模式后
  // 历史消息仍带 single，会把普通会话误钉到旧模型。
  let latest = "";
  let latestUserIdx = -1;
  for (let i = arr.length - 1; i >= 0; i--) {
    const m = arr[i];
    if (m?.info?.role === "user") {
      // 以最近一条用户消息为准：即使它缺 agent/mode 也不能继续翻更早用户消息，
      // 否则会拿切走 single 前的旧值误钉模型。
      latestUserIdx = i;
      latest = flagOf(m);
      break;
    }
  }
  if (!latest) {
    // 回退只扫描最近 user 之后的消息（无 user 时才扫全会话），不得翻回更早 user 的旧 single。
    for (let i = arr.length - 1; i > latestUserIdx; i--) {
      const flag = flagOf(arr[i]);
      if (flag) { latest = flag; break; }
    }
  }
  const isSingle = latest === "single";
  if (!isSingle) return { isSingle: false, pin: "", providerID: "", routable: false, blocked: false };
  // 选定模型取最近一条带 model 的消息（换模型后旧消息不能拿来钉扎）。
  let providerID = "";
  let id = "";
  for (let i = arr.length - 1; i >= 0; i--) {
    const p = modelIdOf(arr[i]?.info);
    if (p.id) {
      providerID = p.providerID;
      id = p.id;
      break;
    }
  }
  const routable = !!id && (!providerID || providerID === "openllamas");
  return { isSingle: true, pin: routable ? id : "", providerID, routable, blocked: !!id && !routable };
}

// 无回复/续跑注入（heartbeat noReply、QG 出口续跑）的宿主钉扎参数：{ agent?, model?, variant? }。
// 宿主 SessionPrompt.prepare 实证（7.10.0，离线探针复现）：不传 model 时取 agent 默认模型，
// 会把用户选定的会话模型覆盖掉；不传 variant 且会话模型恰为 agent 默认模型时，会回落到
// agent 默认 variant（如 code@high 把用户的 default 档翻成 high）。variant "default" 在
// provider options 查找中等同未指定，却在比较时按省略处理 → 有模型就必须显式带 variant，
// 缺失/"default" 统一归一为 "default"。字段来源兼容 session 行（model:{id,providerID,variant}）
// 与消息 info（providerID/modelID/variant 平铺）。
export function promptPinOf(source) {
  const src = source?.info && typeof source.info === "object" ? source.info : source;
  if (!src || typeof src !== "object") return {};
  const agent = String(src.agent || src.mode || "").trim();
  const { providerID, id } = modelIdOf(src);
  const modelVariant = src.model && typeof src.model === "object" ? src.model.variant : "";
  let variant = String(src.variant ?? modelVariant ?? "").trim();
  if (/^(null|undefined|none)$/i.test(variant)) variant = "";
  const out = {};
  if (agent) out.agent = agent;
  if (id && providerID) {
    out.model = { providerID, modelID: id };
    out.variant = variant || "default";
  }
  return out;
}

// 会话当前执行模型（作者模型口径，与 singleSessionInfoOf 同一取法）：最近一条 user/assistant
// 消息上的模型——换模型后旧消息不再代表当前模型。只认运行时来源，不回退配置默认 agent：
// 回退会把其他 agent 产出的代码算到默认模型头上。取不到返回空串，调用方不标注。
export function latestModelIdOf(list) {
  const arr = Array.isArray(list) ? list : Array.isArray(list?.data) ? list.data : [];
  for (let i = arr.length - 1; i >= 0; i--) {
    const info = arr[i]?.info;
    const role = String(info?.role ?? "");
    if (role !== "user" && role !== "assistant") continue;
    const id = modelIdOf(info).id;
    if (id) return id;
  }
  return "";
}
