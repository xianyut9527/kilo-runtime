# 多模型实测评估与动态择优报告（2026-12-15）

> 目标：在不预先写死执行模型的前提下，用可复核数据回答「多模型动态择优是否可行、各模型优缺点、后续如何让任务执行更快更高质量」。  
> 数据窗口：2026-12-01 ~ 2026-12-15（14 天会话账本）＋ 2026-12-15 实弹探针与同任务受控基准。  
> 快照时点：2026-12-15 02:44；同日 08:20 复跑的账本已漂移（1017 步数 3280→4234、spread 5→19、`noise=false`），审计与漂移对照见 `docs/2026-12-15-model-optimization-audit.md`。
> 纪律：只记录原始值与基线，不输出等级/总分式结论；小样本与归因偏差均显式标注。

## 1. 可行性结论

**可行，但当前是「档 1 半自动择优」，不是「全自动按质量排名」。**

- 已具备：
  - 每步真实耗时 / 错误 / failover 事件 / 审查裁决的自动落账；
  - `scripts/model-score.mjs` 只读聚合为「模型 × 角色」滚动分数（EWMA、样本门槛、picks、selectable）；
  - `INSTRUCTIONS.md` 已把「派子任务/审查席前先读 model-score」写成规则（档 1）。
- 尚不具备：
  - 质量样本覆盖不足：11 个模型中仅 3 个达到 `selectable=true`（其余质量 null 或样本不足）；
  - 质量信号只有 `dual_review` 裁决这一路代理，且复杂门禁任务存在「主工作模型首轮 cond/fail 偏高」的归因偏差；
  - 粒度只到「执行/子任务/规划/复核」，没有按任务类型（编码/写作/视觉/规划等）分桶；
  - 主会话模型仍由用户在 UI 选定，provider `chainOf()` 按分数自动排序的「档 2」未实现。

因此现在能做的：用「硬门槛 + 动态候选 + 粘滞阈值（分差≤5 不切换）+ 低风险探索 + 失败回退」逐步提高效率与质量，而不是靠一次性模型排名或换一个“最强模型”。

## 2. 实测证据

### 2.1 14 天真实会话账本（`model-score.mjs --days 14 --json`）

覆盖 58 个会话、139 条 failover 事件；无截断、无坏行、无未分类事件。  
`composite = 0.35×速度 + 0.25×稳定 + 0.4×质量`；三维不齐备时 `composite=null`（不跨维度比较）。质量 = EWMA 裁决率（通过=1 / 有条件=0.55 / 不通过=0），仅非降级有效票计入。

| 模型 | 步数（主要角色） | p50 | p90 | EWMA | 稳定分 | 质量有效票（通过/有条件/不通过） | 质量分 | 速度分 | composite | selectable |
|---|---|---:|---:|---:|---:|---|---:|---:|---:|---|
| deepseek-v4.1-flash-1017 | 3280（执行 3001 / 子任务 229 / compaction 50） | 3.3s | 22.0s | 9.8s | 98 | 19（有效 1/7/11；原始 21 含 2 张降级 fail） | 25 | 38 | 48 | true |
| kimi-k3.1-pro | 206（执行 206） | 9.9s | 54.3s | 20.9s | 78 | 6（有效 1/3/2；原始 7 含 1 张降级 fail） | 44 | 18 | 43 | true |
| glm-5.4 | 174（执行 172 / 子任务 2） | 7.3s | 35.5s | 15.7s | 95 | 3（有效 0/1/2；原始 5 含 2 张降级 cond） | 18 | 24 | 39 | true |
| deepseek-v4.1-flash-1214 | 45（执行） | 3.0s | 7.9s | 3.7s | 100 | 0 | null | 100 | null | false（质量待观察） |
| minimax-m4 | 19（执行 14 / 子任务 5） | 2.2s | 49.7s | 14.7s | 0（failWeight 60.5） | 0 | null | null | null | false（样本不足） |
| qwen3.8-flash | 80（执行 79 / 子任务 1） | 5.8s | 28.0s | 12.4s | 68 | 0 | null | 30 | null | false（质量待观察） |
| qwen4-max | 19（执行） | 5.9s | 14.2s | 8.6s | 100 | 0 | null | null | null | false（样本不足） |
| glm-5.3 | 152（执行） | 4.1s | 44.2s | 13.6s | 100 | 2（0/1/1） | null | 27 | null | false（质量待观察） |
| glm-5.3-flash | 83（执行） | 2.3s | 20.3s | 7.9s | 70 | 0 | null | 47 | null | false（质量待观察） |
| minimax-m3.1-flash | 167（全部 explore 子任务） | 3.0s | 17.8s | 7.2s | 98 | 0 | null | 51 | null | false（质量待观察） |

`picks` 输出：执行 best=`deepseek-v4.1-flash-1017`，runnerUp=`kimi-k3.1-pro`，spread=5，`noise=true`（统计不可区分，按规则维持既有分工不切换）；子任务 best=`deepseek-v4.1-flash-1017`，runnerUp=null。

> 口径核查：MoA 参考席曾质疑「deepseek-1017 分类计数 1+7+13=21 但 effective=19」。核对 `scripts/model-score.mjs:245-254` 确认：`total`/分类计数包含降级票，`effectiveVerdicts` 只计非降级有效票（quality 的 min-verdicts 门槛用 effective），属既定口径而非统计错误；审计后已新增 `effectiveBreakdown`/`degradedBreakdown`/`rateEwma`，上表已补有效票拆分，`rate` 可由 `weightedValueSum/weightSum` 复算。缓存命中率差异（1017 约 87.7% vs minimax-m4 55.5%）会混杂原始延迟，延迟数字不能全归因于模型本身。

> **二轮审计修正（2026-12-15，详见 `docs/2026-12-15-model-optimization-audit.md` §5）**：本表稳定分把 moa/dual_review 直连网关的**审查席失败**（`failover-events.jsonl` 中 `kind=hx-client`，只有 `model` 无 `from`）计入了执行稳定性。修正后（`--days 14`）：`kimi-k3.1-pro` 稳定 78→98、`glm-5.3-flash` 70→100、`qwen3.8-flash` 68→100、`glm-5.3` 100、`minimax-m3.1-flash` 98；`deepseek-v4.1-flash-1017` 与 `glm-5.4` 不变；执行岗 spread 由 15 收窄到 9（仍 `noise=false`）。`minimax-m4` 稳定 0 的根因已定位为 2026-12-14 12:12–12:16 的 4 次 `channel_fallback`（→`deepseek-v4.1-flash-1017`）+ 2 `retry` + 5 `skip_cooldown`（上游通道路由退化，分母 `max(20, 步数/2)`），**不是模型行为证据**；其 4 次审查席 `ask_fail` 已剔除。表内历史数字保留原样以留痕，**不得再据其判断「kimi / glm-5.3-flash / qwen3.8-flash 执行不稳」**。

### 2.2 实弹探针（2026-12-15）

- 11 个在册模型文本路由全部 `ALIVE`（回复 “OK”）：minimax-m3.1-flash 1.1s、deepseek-1017 1.2s、glm-5.3-flash 1.8s、qwen3.8-flash 1.8s、qwen4-max 1.9s、deepseek-1214 1.9s、minimax-m4 2.1s、glm-5.3 3.4s、kimi-k3.1-pro 5.7s、kimi-k3 6.4s、glm-5.4 7.2s。
- 视觉探针（16×16 纯红 PNG 问颜色）：glm-5.3 明确无法读图（纯文本）；glm-5.4 回答「棕色」（配置声明 text-only，属误答/幻觉），视觉应排除这两个；其余 9 个回答「红色」（VISION-OK）。纯色图只证明“能看见”，不等于真实截图/文档视觉质量。

### 2.3 同任务受控基准（10 题，全部 `reasoning_effort=high`）

题型：4 道基础（算术/代码追踪/中文抽取/长文检索）＋ 4 道较难（逻辑推断/代码追踪/多步采购计算/长文多值计算）＋ 2 道带隐藏单测编码（合并区间、LRU 缓存，代码在 `node:vm` 限时执行判分）。每题单轮、温度默认、120s 超时、最多 4096 输出 tokens。
结果口径：11 个模型参加，其中 10 个 10/10，仅 glm-5.3 为 9/10（采购题答 3800，正确 3700）；「10 个满分」非指只测了 10 个模型。

| 模型 | 通过/总数 | p50 延迟 | 平均延迟 | 总输出 tokens | 未通过项 |
|---|---:|---:|---:|---:|---|
| deepseek-v4.1-flash-1017 | 10/10 | 3197ms | 3900ms | 4226 | — |
| deepseek-v4.1-flash-1214 | 10/10 | 1891ms | 2687ms | 2370 | — |
| glm-5.3 | 9/10 | 4531ms | 8065ms | 4975 | 采购计算答 3800（正确 3700） |
| glm-5.3-flash | 10/10 | 2462ms | 4484ms | 2871 | — |
| glm-5.4 | 10/10 | 2555ms | 4785ms | 2515 | — |
| kimi-k3 | 10/10 | 5016ms | 6809ms | 2251 | — |
| kimi-k3.1-pro | 10/10 | 5362ms | 6643ms | 2885 | — |
| minimax-m3.1-flash | 10/10 | 3299ms | 3296ms | 2370 | — |
| minimax-m4 | 10/10 | 4222ms | 4655ms | 1965 | — |
| qwen3.8-flash | 10/10 | 3460ms | 6500ms | 4736 | — |
| qwen4-max | 10/10 | 3873ms | 5997ms | 1505 | — |

**解读限制**：题目饱和（除 glm-5.3 一题外全对），只能作为短任务效率/小样本稳定性佐证，不能当作复杂代理任务的质量排序；真正拉开差距更依赖多步工具调用、长上下文与代码修改后的审查/返工数据（即 2.1 的账本信号，但该信号当前仍稀疏）。

### 2.4 多模型分析结论（MoA：glm-5.4 + minimax-m4 → kimi-k3.1-pro 聚合，耗时 222.6s）

- **共识**：方向成立，但当前不能仅凭综合分自动按质量择优；应走「门槛筛选 + 动态候选 + 受控探索 + 失败回退」。3/11 模型可择优，其余被质量缺失或样本不足挡住。1017 有 3280 步强运营证据、快且稳，但质量分受主工作/门禁归因影响且与 runnerUp 落入 noise 带；1214 基准最快、45 步零错但质量 null，不能直接晋升；kimi-k3.1-pro 质量分相对最高但仅 6 张有效票且慢；glm-5.3 账本零错但基准唯一错题且视觉诚实拒答；glm-5.4 账本稳、基准满分但低样本质量分 18 且红图误答，视觉应排除；glm-5.3-flash / qwen3.8-flash / qwen4-max 缺质量样本；minimax-m3.1-flash 仅支持低风险子任务；minimax-m4 19 步且稳定分 0 与基准满分冲突，根因不可判定，须先过稳定门槛。
- **分歧**：`glm-5.4` 视角主张立即落地 provider 动态 `chainOf()`；`minimax-m4` 视角认为直接按 composite 切换有回归风险，应先保留用户主模型、异源复核与回退。聚合裁决：**暂不自动切换主执行模型**，先实现带角色/最小样本/视觉/异源硬门槛的候选排序与回退，同时生产质量数据。
- **采纳的改进**：低风险探索任务 + 抽样 `dual_review` 质检；同家族复核回避（如 1214 审 1017）作为预防规则；成本缺价格数据时只能看 tokens，不能断言真实成本。

## 3. 各模型优缺点（证据强弱标注）

| 模型 | 优点（证据） | 局限/风险（证据） |
|---|---|---|
| deepseek-v4.1-flash-1017 | 主执行首选；3280 步运营证据、稳定分 98、p50 3.3s、缓存命中 87.7%、受控基准 10/10（强运营 + 中基准） | 质量分 25 仅 19 张有效票且首轮 cond/fail 受门禁归因偏差；p90 22s 长尾；与 kimi 分差 5 落入 noise（质量证据中） |
| deepseek-v4.1-flash-1214 | 受控基准最快（p50 1.9s、均 2.7s）、45 步零错、tokens 低于 1017（中基准 + 中账本） | 质量无有效票，不能晋升；同家族不宜互审 1017（证据弱） |
| kimi-k3.1-pro | 质量分相对最高（44，6 张有效票）、视觉 OK、受控 10/10（中） | 慢（p50 9.9s、p90 54.3s、基准 p50 5.4s）、稳定分 78（5 次 askfail）；有效质量票少（中） |
| glm-5.3 | 152 步零错、稳定分 100、视觉诚实拒答（强稳定 + 中能力） | 受控基准唯一错题（采购 3800）；p90 44.2s；质量有效票仅 2（弱质量） |
| glm-5.3-flash | 快（p50 2.3s）、受控 10/10（中） | 稳定分 70（3 次 askfail）、无质量票、样本 83 步（弱质量） |
| glm-5.4 | 稳定分 95、受控 10/10、视觉误答应排除（中稳定 + 中基准） | 质量分 18（仅 3 张有效票）、p90 35.5s、纯文本（中） |
| minimax-m3.1-flash | 快稳（p50 3.0s、稳定 98、基准 10/10）、167 步 explore 证据（强子任务） | 只跑过 explore、无质量裁决；不能当执行主力（中） |
| minimax-m4 | 受控基准 10/10、输出 tokens 少、视觉 OK（中基准） | 仅 19 步且稳定分 0（hard 4/askfail 3/cooldown 5）、缓存命中 55.5%、质量 null，根因不可判定（弱） |
| qwen3.8-flash | 受控 10/10、视觉 OK、80 步（中） | 稳定分 68（askfail 3）、输出 tokens 高（4736）、p50 5.8s、无质量票（弱） |
| qwen4-max | 稳定分 100、基准 10/10、输出 tokens 最低（1505）、视觉 OK（中基准） | 仅 19 步、无质量票、p90 14.2s、样本不足（弱） |
| kimi-k3 | 视觉 OK、基准 10/10（中基准） | 账本几乎无数据（仅探针/基准），慢（基准 p50 5.0s）；证据最弱 |

## 4. 后续动态择优建议（规则而非固定模型）

1. **执行岗位**：继续以 `model-score` 的 `picks.执行` 为准，只考虑 `selectable=true`；`noise=true`（分差≤5）维持现状，不因一次基准最快就换主执行。当前结果：保持 `deepseek-v4.1-flash-1017` 主执行，`kimi-k3.1-pro` 备选；`deepseek-v4.1-flash-1214` 作为低风险探索候选（先补质量票）。
2. **子任务 / 探索**：`minimax-m3.1-flash`（已有 167 步 explore 证据）承担低风险探查；`deepseek-1017` 仍是当前唯一满足门槛的子任务 picks；1214/qwen4-max 可用于非关键、可回退任务以积累样本。
3. **规划 / 审查**：不按速度分覆盖硬约束——审查必须异源且不得落主执行模型；当前审查配置（正向 minimax-m4 / 红队 glm-5.4 / 边界 qwen3.8-flash / 裁决 kimi-k3.1-pro）继续生效；带图任务按视觉探针结果排除 glm-5.3、glm-5.4（后者会误答）。
4. **视觉**：只用实测 `VISION-OK` 模型（1017、1214、glm-5.3-flash、kimi-k3、kimi-k3.1-pro、minimax-m3.1-flash、minimax-m4、qwen3.8-flash、qwen4-max）；真实截图/文档视觉质量需另用业务样本盲测。
5. **后台轻任务**：保持 `minimax-m3.1-flash` 作为 small/memory 模型（不占执行模型）；其账本快且稳。
6. **补质量样本（P0）**：给 `quality=null` 的模型分配少量低风险、可回退任务并强制 `dual_review` 抽样，优先补 `deepseek-1214`（最快）、`qwen4-max`（省 tokens）、`minimax-m4`（稳定分异常需定位）；禁止为了刷分把关键任务交给未过质量门槛的模型。
7. **细化分桶**：`model-score` 增加任务类型标签（编码/调试/写作/抽取/视觉/长上下文）与复杂度记录，避免用全局分覆盖不同岗位；同时记录路由结果（是否回退/重试/审查者），让归因可追溯。
8. **档 2 暂缓自动切主模型**：provider `chainOf()` 若实现，只能先输出候选与回退、带最小样本和粘滞阈值，不改用户主会话选择；等分层配对样本足够后再评估自动切换。

## 5. 对「现在会记录不同模型的效率和质量吗？」的直接回答

- **效率：会记录，且是自动的。** 每个模型每次 step 的 elapsed、tokens、缓存命中、错误类型写入 `kilo.db`，failover 事件写入 `failover-events.jsonl`；`scripts/model-score.mjs` 按模型×角色输出 p50/p90/EWMA、稳定分、缓存命中率（每 14 天窗口、EWMA 半衰期 7 天）。
- **质量：只记录了代理信号，覆盖不完整。** 质量分来自 `dual_review` 裁决（通过/有条件/不通过），仅复杂门禁任务产生；14 天窗口里 11 个模型中只有 3 个有足够有效票（1017 19 票、kimi 6 票、glm-5.4 3 票），其余 quality 为 null（标「质量待观察」或「样本不足」）。测试单测、任务成功/返工等尚未接入质量账本；本次受控基准结果也没有进入自动账本，只在本报告留档。
- **是否让后续更快更高质量：部分已生效，仍未闭环。** `INSTRUCTIONS.md` 已要求派子任务/审查席前先读 `model-score` 并按 `selectable`/`noise`/硬约束择优（档 1）；主会话模型仍由用户在界面选择，provider 自动动态换模（档 2）未实现。当前最有效的提速点不是换主模型，而是：保持 1017 主执行 + 补质量票 + 控制长尾（1017 p90 22s）与避免慢模型进入高频执行位。

## 6. 局限声明

- 样本量失衡：1017 有 3280 步，其他模型 19~206 步；小样本排名无统计意义。
- 归因偏差：主执行模型是自动审查对象，首轮 cond/fail 偏高属正常；审查者与被审模型同源/降级票已剔除有效票，但仍可能有残余偏差。
- 基准饱和：10 题受控基准只有 glm-5.3 一题失分，不能区分复杂代理能力；只能佐证短任务效率。
- 延迟口径：缓存命中率、思考 token、上游并发都会影响实测延迟；无价格数据不能换算真实成本。
- 视觉探针仅纯色图，不代表真实截图/OCR/文档理解质量。
- 速度分与 `spread` 依赖「窗口内最快达标模型」作基线：基线切换会把执行岗 spread 从 9 推到 14~15、composite 变化 ±7（详见审计 §6.2）；`speedBaseline.medianEwmaMs`/`eligibleModels` 已作敏感性参考输出，但默认仍用最快基线，跨窗口不可直接比较。
- `composite` 权重是政策选择：改质量权重 0.25/0.25/0.50 时执行岗 spread=3（`noise=true`）；现行排序由速度项主导（详见审计 §6.3）。
- failover 接管无「接管步」标记：`to` 模型替他人执行的工作混入自身步数；`failoverTakeovers` 已输出 from→to 接管计数，`stability.routeWeight`/`modelWeight` 已分列通道类与模型类扣分（默认稳定分仍取 failWeight 合计，未改择优），详见审计 §6.4/§6.5/§8。
- 本报告不构成对个人的绩效或等级评价，也不建议在缺少分层配对样本时自动切换主执行模型。

## 6.1 证据指纹（SHA256）

- `model-score-out.json`：`B155CA66D51237979C09155AB57FD33BEF4F71F0646CC642B642D6A0241BC0E5`
- `kilo-bench-full.json`：`DAACD3E1CEEA32126F50C649F2078BAC0351CD068140F4E79201809CCAC642E9`
- `kilo-bench-hard.json`：`9F9F8612D6E97E74953598E8F9EE7D41F78D7E72E27E089FA2FE718CE587FFDF`
- `kilo-bench-code.json`：`A52F0E9911D7FF9E6794E3BB338D4DEF14D798263480AA645973FF515CA3F8A3`

## 7. 复现命令

```powershell
node "$HOME/.config/kilo/scripts/model-score.mjs" --days 14 --json
node scripts/probe-models.mjs deepseek-v4.1-flash-1017 deepseek-v4.1-flash-1214 glm-5.3 glm-5.3-flash glm-5.4 kimi-k3 kimi-k3.1-pro minimax-m3.1-flash minimax-m4 qwen3.8-flash qwen4-max
node scripts/probe-models.mjs --vision deepseek-v4.1-flash-1017 deepseek-v4.1-flash-1214 glm-5.3 glm-5.3-flash glm-5.4 kimi-k3 kimi-k3.1-pro minimax-m3.1-flash minimax-m4 qwen3.8-flash qwen4-max
```

受控基准脚本与原始 JSON 为本次会话临时产物（`%TEMP%\kilo\bench-*.mjs` / `%TEMP%\kilo-bench-*.json`），未写入仓库；上表数据为 2026-12-15 实跑结果，`reasoning_effort=high`、并发 3、单请求超时 90~120s。
