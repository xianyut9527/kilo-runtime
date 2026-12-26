# 多模型优化审计：查漏补缺与优先级（2026-12-15）

> 目标：用多模型审查既有「模型评分与动态择优报告 + 记录/择优机制」，找出遗漏、错误、风险与最值得做的优化，支撑后续任务执行效率和质量极高。  
> 审计对象：`docs/2026-12-15-model-evaluation.md`、`scripts/model-score.mjs`、`INSTRUCTIONS.md` 档 1 规则、`kilo.json.tmpl` 角色分工与 `plugin/quality-gate.ts` 质量信号。  
> 证据时间：2026-12-15 08:20 复跑 `model-score --days 14 --json`（63 会话 / 145 条 failover 事件）＋ 本轮 MoA 审查输出。

## 0. 审计参与与限制

- 用户指定的三个审查模型：
  - `minimax-m4`
  - `kimi-k3.1` → 注册表中实际 ID 为 `kimi-k3.1-pro`（`kimi-k3` 是另一个模型，不混同）
  - `deepseek-v4.1-flash-1214`
- 实际执行：MoA（3 个参考席 → `kimi-k3.1-pro` 聚合，总耗时 341.8s）。
  - 参与并产出：`kimi-k3.1-pro`（111.1s）、`deepseek-v4.1-flash-1214`（25.7s）。
  - 缺席：`minimax-m4` 在 MoA 内报 `HTTP 503 ALL_CHANNELS_DEGRADED`（all channels circuit-open，222.0s）；随后直连重试两次 `HTTP 429 UPSTREAM_RATE_LIMITED`、一次 `HTTP 200` 但正文为空、一次 `HTTP 524` Cloudflare 超时（127s）。
  - **因此本次不是三席完整独立意见**；`minimax-m4` 结论缺失，不能冒充共识。其连续失败本身是一条运行态风险证据（审查正向席上游通道不稳定）。
- 显式传入 `references` 时不套用 `moa.reference_fallbacks`（既定设计），故 `minimax-m4` 缺席不会由 `qwen3.8-flash` 顶替；生产默认参考席取自配置时才会走 fallback。

## 1. 共识与关键纠偏

1. **当前不应切换主执行模型，也不应把 spread 当质量置信差。**
   - 最新快照 `picks.执行`：best=`deepseek-v4.1-flash-1017`，runnerUp=`kimi-k3.1-pro`，spread 从 02:44 的 5 变为 08:20 的 19（随后随新步数变为 18），`noise=false`。
   - spread 不是置信区间；`noise=false` 只表示分差超过固定噪声带阈值，不代表质量差已被证明。`deepseek-v4.1-flash-1214` 质量无票（75 步零错但质量待观察），不得直升主路径；`kimi-k3.1-pro` 质量分最高（44）但仅 6 张有效票且速度分 34；`1017` 仍有 19 张有效票，质量分 25、mustFix 27.6，不能由速度/稳定推出“质量极高”。
2. **质量票数黑箱已修（本轮改动）。**
   - 原输出只给 `total=21`、`effective=19`、降级=2，未说明 2 张降级票的裁决类型，导致 `rate` 无法仅凭公开字段复核（审查席确实将其标为“账本异常”）。
   - 实测拆分：1017 原始 21 票（1 通过/7 有条件/13 不通过）= 有效 19（1/7/11）+ 降级 2（0/0/2，均为不通过）；kimi-k3.1-pro 原始 7（1/3/3）= 有效 6（1/3/2）+ 降级 1（fail）；glm-5.4 原始 5（0/3/2）= 有效 3（0/1/2）+ 降级 2（0/2/0，均为有条件）。原机制“有效票不计降级票”的口径正确，缺的是可审计拆分。
   - 本轮已新增 `quality.effectiveBreakdown`、`quality.degradedBreakdown`、`quality.rateEwma`，并加不变式单测：`total = effective + degraded`、`effective = effectiveBreakdown 合计`、`rate = weightedValueSum / weightSum`。
3. **质量真值仍缺失（P0 最大缺口）。**
   - 当前质量分只来自 `dual_review` 裁决，且复杂门禁任务存在“主工作模型首轮 cond/fail 偏高”的归因偏差与送审选择偏差；测试 exit、`verify-skipped`、`review-accepted`、返工次数、最终任务成功、任务类型均未进入 `model-score`。
   - 因此现在的综合分只能用于“候选排序参考”，不能作为自动按质量切换的唯一依据。
4. **效率口径混杂。**
   - `elapsed` 是步骤时延，不是任务总时延；缓存命中（1017 约 88.8%，minimax-m4 55.5%）、思考 token、重试/failover、角色（code/plan/general/explore/compaction）混在同一模型行；`minimax-m3.1-flash` 167 步全部来自 explore，不能跨角色横比。
   - 账本按模型名聚合；`deepseek-v4.1-flash-1017` 行混合了 `code@high`、`general@max`、`compaction@low` 等 variant/agent，`@high` 执行档是否等于账本最优项**不可判定**，需按 variant/role 分桶。
   - 成本价格未进入账本，成本收益**不可判定**；只能先看 tokens/缓存。
5. **报告是静态快照，会漂移。**
   - 02:44 → 08:20：1017 步数 3280→4234、p50 3.3s→2.25s、EWMA 9.8s→7.37s、综合 48→68（另一复跑 66）、spread 5→19；1214 45→75 步；glm-5.3-flash 83→144 步。
   - 报告已加注快照时点；后续需快照时间戳/过期告警或自动刷新，不能拿旧报告当实时结论。
6. **权限规则与工具说明冲突（成立，P0 决策项）。**
   - `INSTRUCTIONS.md` 档 1 要求派单前读 `model-score` 动态择优，但 `task` 工具说明要求 `model/provider/variant` 覆盖仅在用户显式要求时指定。
   - 落地边界应为：无明确授权时 `picks` 只作建议，不静默覆盖；用户本轮“不指定模型、基于实测动态择优”的指令可视为授权来源，但仍建议先限定低风险子任务白名单并保留回退，不自动改主会话/人工配置。
7. **视觉与基准的边界。**
   - 受控基准 11 个模型中 10 个 10/10、仅 glm-5.3 9/10，题目饱和，只能佐证短任务效率，不能代表复杂代理质量。
   - 纯红图只证明“能看见”：`glm-5.3` 无法看图、`glm-5.4` 误答“棕色”应排除视觉；其余 9 个 VISION-OK 不代表真实截图/表格/长图视觉质量，真实视觉质量**不可判定**。

## 2. 优先级改进清单

### P0（先做，否则自动择优不可信）

| 项 | 状态 | 具体动作 | 验证/收益 |
|---|---|---|---|
| 质量票数可复核 | **本轮已完成** | `model-score.mjs` 增加 `effectiveBreakdown`/`degradedBreakdown`/`rateEwma`；报告修正 3 个模型的有效/降级拆分 | `scripts/test-model-score.mjs` 通过；`total=effective+degraded`、`rate=weightedValueSum/weightSum` 可独立复算，消除“21 vs 19 异常”误判 |
| 质量真值入账 | 待办 | 定义事件 schema v2：`task_id, attempt, actual_model, role, task_type, reviewer, test_exit, verify_skipped, review_accepted, rework, final_success, tokens/cache, error_class`；由 `quality-gate` 去重写入，审查票与最终任务结果分列；超时/重试/failover 明确归因 | 历史回放 + `quality-gate` 单测；质量分不再只依赖 `dual_review`，可衡量“任务成功率/一次通过率/返工成本” |
| 账本 fail-closed | 待办 | `model-score` 对不变式破坏（拆分不自洽、分母异常、坏时间戳超阈值）将 `quality=null`、`selectable=false` 并告警；只冻结自动择优，不自动改人工配置 | 故障注入单测；避免损坏账本产出错误择优 |
| 权限/授权边界 | 待办（决策） | `picks` 默认只建议；自动使用 per-call 覆盖需用户显式授权 + 低风险任务白名单 + 回退；主会话模型保持 UI 配置 | 规则写清后消除 `INSTRUCTIONS` 与 `task` 工具说明冲突 |

### P1（让“效率和质量极高”可度量、可稳定复现）

- **角色×任务类型分桶**：`执行/子任务/规划/复核` × `编码/写作/视觉/分析/规划`；稀疏时回退全局并做样本收缩，`m3.1-flash(全 explore)` 不再跨角色横比。
- **variant 归因**：`model+variant`（如 1017@high / @max / @low）与 `model+role` 分开统计，证明 `@high` 就是账本 best 而不是聚合假象。
- **配对任务 + 盲评校准**：同一任务同输入配对、隐藏单测/已知答案，估计 `dual_review` 审查者的误放率/误杀率与同源偏差；用未饱和基准替换当前 10 题（当前饱和）。
- **任务级效率与成本**：记录任务总墙钟、成功所需 attempt 数、重试/返工、tokens/缓存、429/cooldown、上下文溢出，分开统计；成本价格补入前只报告 tokens，不作成本结论。
- **审查席健康与 fallback**：监控 `minimax-m4` 等审查席 503/429/超时；默认配置参考席保留 `reference_fallbacks`，显式 references 场景需人工/配置补齐 fallback；输出必须保留「降级/缺席」标注。
- **快照保鲜**：报告/择优读取带 `generatedAt` 的快照；过期或 spread/排名漂移超阈值时告警并重跑，不沿用旧表。
- **真实视觉/长上下文探针**：截图/表格/小字/多图/长文档任务集，替代纯红图；未测前视觉质量标注不可判定。

### P2（在质量、权限、回滚都通过后再自动化）

- **档 2 `chainOf()` 先只读 shadow**：以影子排序对比线上实际结果，不改路由；累积配对证据后再考虑授权低风险子任务灰度。
- **防抖与回滚**：现任粘性、连续窗口越过 margin、质量置信下界不劣、冷却期、自动回滚；不因一次性 spread 波动切主模型。
- **同源/异源硬约束不变**：复核异源、审查/moa 席不落主执行模型、视觉须实弹核应答；降级/同源票不计有效质量票。

## 3. 当前决策

- **主会话保持 UI 配置（`deepseek-v4.1-flash-1017@high`）；不自动切换。** 子任务 `picks.runnerUp=null`，无可自动切换备选。
- **1017 继续承担主执行**，但质量结论仅作“待补证”：质量分 25 来自 19 张有效票，不是“质量极高”的证据。
- **1214 不晋升**：质量 0 票；**kimi-k3.1-pro 不换主**：6 票且速度分 34；**glm-5.4/glm-5.3 排除视觉**。
- **下一步按 P0/P1 推进**：质量真值 ledger（schema v2）→ 角色/任务类型/variant 分桶与配对盲评 → shadow 自动择优；本轮已完成质量票数可复核改造、测试与文档修正。

## 4. 本轮修改与验证记录

- `scripts/model-score.mjs`：新增 `quality.effectiveBreakdown`、`quality.degradedBreakdown`、`quality.rateEwma`，输出说明同步更新。
- `scripts/test-model-score.mjs`：新增拆分自洽、`total=effective+degraded`、`rate` 可由 `rateEwma` 复算的断言。
- `scripts/test-model-score.mjs` 运行结果：`pure-fn + scoring passed`、`cli-smoke passed`。
- 2026-12-15 08:2x 真实账本复跑：1017 质量字段显示有效 19（1/7/11）+ 降级 2（0/0/2），`rate=0.2469`，`picks` spread 18~19、`noise=false`，与报告 02:44 快照的差异已记录。
- 审查运行记录：MoA 341.8s；`minimax-m4` 缺席（503 / 429×2 / 200 空正文 / 524 超时），未产生独立意见；仅 `kimi-k3.1-pro` 与 `deepseek-v4.1-flash-1214` 参与。
- 部署记录：仓库改动已通过 `./install.ps1` 同步到 `$HOME\.config\kilo`（仅 `scripts/model-score.mjs` 1 个差异，`-Check` 复核 0 漂移；自动备份 `kilo.backup-20261215-163734.zip`）。

## 5. 二轮审计（2026-12-15 09:0x，审查查漏补缺）

### 5.1 参与与限制

- `dual_review`：正向 `minimax-m4` × 反向 `glm-5.4` × 边界 `qwen3.8-flash` → 裁决 `kimi-k3.1-pro`；裁决「**有条件通过**，解析器修复与全量回归为合入门禁」。
- `moa`（384.4s，三席均出席：`minimax-m4` / `glm-5.4` / `qwen3.8-flash` → 聚合 `kimi-k3.1-pro`）：确认本轮新发现方向正确，并给出口径纠偏（见 5.5）。
- 限制：两轮审查均由 `kimi-k3.1-pro` 聚合；`time_updated` 预筛「不可判定」；审查席自身失败不计入执行稳定性（见 NEW-1）。

### 5.2 本轮新发现与处置

| 编号 | 发现 | 证据 | 处置 |
|---|---|---|---|
| NEW-1 | **审查席遥测污染执行稳定性** | `failover-events.jsonl` 中 `kind=hx-client`（moa/dual_review 直连网关，只有 `model` 无 `from`）14 天共 82 行，被 `parseFailoverLines` 按 `o.model` 归因进执行 `failEvents`；`minimax-m4` 4 条（3 `network_error` + 1 `http_503`，权重≈18.2，含本轮 MoA 的 503）、`kimi-k3.1-pro` 5 条（≈20.3）、`qwen3.8-flash` 3、`glm-5.3-flash` 3 | **已修**：`kind=hx-client` 单独收集为 `state.reviewSeat`，新增 `summarizeReviewSeats()` 与输出 `reviewSeats[]`（模型×动作×错误枚举、`@variant` 单列、`inLedger`）及 `coverage.reviewSeatEvents`；不进执行稳定性/择优 |
| NEW-2 | 缺归属失败事件被静默丢弃 | 3 条 provider 失败事件（如 `sse_error_frame`）无 `from`/`model`，此前归因到假模型 `unknown`（0 步被过滤＝静默丢弃） | **已修**：计入 `coverage.eventsWithoutModel`，不再生成假模型 |
| NEW-3 | 生产遥测含测试夹具与 `model@variant` | `nslow` 12 / `d-ndown` 24 / `d-fast404` 12 / `null` 13 条 `ask_fail`（12-11，`inLedger=false`）；`glm-5.4@high`、`minimax-m4@high`、`qwen3.8-flash@high`、`deepseek-v4.1-flash-1017@high` 共 5 条 `http_404`（12-14 08:09/08:35） | 夹具污染源于 12-11 `fc5b759` 之前测试未隔离 `XDG_DATA_HOME`，现已隔离，12-11 18:07 之后无新增；`model@variant` 形态 `hx-client` 不解析、会原样发网关并 404 → 记 P2（调用方参数校验/显式剥离 variant），**本轮不改生产客户端** |
| 复核-1 | 解析器误分类审查链路故障 | 4 条（3×「两路审查均失败 … NO_ROUTE_CANDIDATE」、1×「裁决失败 … 墙钟预算 147s 到期」含幸存席「有条件通过」）此前落 `unparsed` | **已修**：归 `unable`；实测 1017 `unparsed 3→0` / `unable 2→5`，kimi `1→0` / `0→1` |
| 复核-2 | authorSelf 独立性被高估 | kimi 有效 6 含 `authorSelf` 3（其中 1 同时降级） | **已修**：`quality.independent`（`!degraded && !authorSelf` 显式双守卫）+ `scores.qualityIndependent`（不入 composite/picks） |
| 复核-3 | 速度基线漂移 | 基线＝窗口内最快达标模型 `glm-5.3-flash`（`selectable=false`）；1017 自身 EWMA≈7.37→7.39s 基本不变，速度分 96→90→83→76 | **已修**：输出 `speedBaseline` 与每模型 `speed.baselineMs/baselineModel`；固定版本化参考仍待标定 |

### 5.3 修正后的实测快照（2026-12-15 09:0x，`--days 14`）

| 模型 | 步数 | 速度 | 稳定 | 质量 | qInd | composite | failWeight | 备注 |
|---|---|---|---|---|---|---|---|---|
| deepseek-v4.1-flash-1017 | 4256 | 76 | 96 | 25 | 26 | 61 | 82.71 | 有效 19 / 独立 18 / 降级 2 / unable 5 / unparsed 0 |
| kimi-k3.1-pro | 206 | 27 | 98 | 44 | 56 | 52 | 1.84 | 有效 6 / 独立 4 |
| glm-5.4 | 174 | 36 | 95 | 18 | 18 | 44 | 4.09 | 独立 3 |
| minimax-m4 | 59 | 49 | 0 | null | — | — | 46.79 | 见 5.4 |
| glm-5.3-flash | 279 | 100 | 100 | null | — | — | 0 | 当前速度基线（EWMA 5617ms） |
| deepseek-v4.1-flash-1214 | 103 | 69 | 100 | null | — | — | 0 | 质量 0 票 |
| qwen3.8-flash | 80 | 45 | 100 | null | — | — | 0 | |
| qwen4-max | 19 | — | 100 | null | — | — | 0 | 步数不足 |
| glm-5.3 | 152 | 41 | 100 | null | — | — | 0 | 有效 2 |
| minimax-m3.1-flash | 167 | 78 | 98 | null | — | — | 1.86 | 全 explore |

- `picks`：执行 best=`deepseek-v4.1-flash-1017`、runnerUp=`kimi-k3.1-pro`、spread=9、`noise=false`；子任务 best=1017、runnerUp=null。
- `coverage`：63 会话、`rowsCapped=false`、`eventRows=62`、`reviewSeatEvents=82`、`eventsWithoutModel=3`、`eventUnclassified=0`、`eventBadLines=0`、`badTsRows=0`。
- **修正影响（相对 08:47 快照）**：kimi 稳定 79→98（composite 48→52）；qwen3.8-flash 69→100；glm-5.3-flash 89→100；glm-5.3→100；执行 spread 15→9（仍 >5，但显著收窄）；1017 与 glm-5.4 稳定分不变。结论：此前「kimi 稳定性偏低」的判断主要来自**审查席失败**，而非执行链路。

### 5.4 minimax-m4 稳定分 0 根因（已定位）

- provider 侧事件：2026-12-14 12:12–12:16 的 4×`channel_fallback`（→`deepseek-v4.1-flash-1017`）+ 2×`retry` + 5×`skip_cooldown`，failWeight≈46.8；分母 `max(20, 59/2)=29.5` → 比率 >1 → 稳定 0。
- 审查席 4 条 `ask_fail`（≈18.2）按 NEW-1 剔除后仍为 0，说明主因是**上游通道路由退化**而非模型行为。
- 后续（P1）：稳定分须拆分 route/channel 类失败（`channel_fallback`/`skip_cooldown`）与模型类失败，并输出机会数（attempts）与置信；在此之前**不得据「稳定 0」判定模型不可用**。

### 5.5 审查意见处置

- dual_review must-fix 1–3（解析器顺序/覆盖风险）：核对为**片段截断导致的误报**——有效裁决受 `if (!verdict)` 守卫保护，不会被失败注记覆盖；已补回归用例（长前缀 + `147.5s`、有效裁决与失败注记并存）。
- dual_review must-fix 4（全量回归）：默认 Node 22.14 不满足 `run-all-tests` 要求；改用 `C:\Users\hzhb\AppData\Local\hermes\node\node.exe`（v22.23.2）执行，结果见 5.7。
- MoA 补充（已采纳）：独立票先 shadow、不改默认门槛；速度基线倾向固定版本化参考（无标定参考前冻结快照 + 展示绝对 EWMA）；视觉措辞软化为「配置纯文本 + 单张纯红图误答/拒答 → 当前排除视觉席位，真实视觉质量不可判定」；tau=7d 在 14 天窗边缘权重为 `0.5^2=25%`；结论措辞须证据化。

### 5.6 决策更新

- **默认口径不变**：`authorSelf` 仍计入有效票；`qualityIndependent` 与 `reviewSeats` 仅诊断，不入 composite/picks；`schemaVersion` 保持 1（新增字段 additive+nullable）。
- **1017 维持 incumbent**：修正后 spread=9（`noise=false`），属「暂保留现任，并非证明最优」；不自动切换主会话模型。
- **1214 不晋升**（质量 0 票）；**kimi 不换主**（206 步、执行侧 failWeight 1.84、速度分 27）；**glm-5.3 / glm-5.4 排除视觉席位**（措辞见 5.5）。
- **minimax-m4**：先按 5.4 拆分通道/模型失败并补机会数，再谈稳定门槛；本轮不因其稳定 0 调整审查席配置。

### 5.7 本轮修改与验证

- `scripts/model-score.mjs`：`parseFailoverLines` 分离 `kind=hx-client`、缺归属事件计数；新增 `summarizeReviewSeats()`；输出 `reviewSeats`、`coverage.reviewSeatEvents`、`coverage.eventsWithoutModel`；note 同步。
- `scripts/test-model-score.mjs`：新增 hx-client 分离、缺归属计数、`summarizeReviewSeats` 权重/variant/空输入断言；本轮运行 `pure-fn + scoring passed`、`cli-smoke passed`。
- 全量回归与部署：见本节末尾追加记录。

#### 5.7.1 全量回归与部署记录（追加）

- 全量回归：`scripts/run-all-tests.mjs`（Hermes Node **v22.23.2**，默认 PATH 的 22.14 不满足 22.18 门槛）→ **27 passed, 0 failed, 0 skipped / 27 total**；其中 `test-db-maintain` 136 passed、`test-dual-review-budget` 118 passed、`test-model-score` 通过。
- 部署：`./install.ps1` → 清单 34 条、写入 1 个差异（`scripts/model-score.mjs`），自动备份 `kilo.backup-20261215-172420.zip`；`./install.ps1 -Check` → **34 未变化 / 0 差异**。
- 部署副本复跑：`node "$HOME\.config\kilo\scripts\model-score.mjs" --days 14 --json` → `schemaVersion=1`、`reviewSeats=12`、`coverage.reviewSeatEvents=82`、`eventsWithoutModel=3`、`eventsWithoutLedger=[{"model":"m","count":6}]`、`picks.执行 spread=9 noise=false`、kimi `stability=98 / qualityIndependent=56 / independent.effective=4`，与仓库版本一致。

### 5.8 仍开放

- 质量真值（任务成功 / 测试 exit / 返工）、角色×任务类型×variant 分桶、成本、failover `to`/恢复记录、行上限对账（本轮 `rowsCapped=false`）、`model@variant` 参数校验、速度基线固定参考、快照 `asOf/TTL` 与漂移告警、稳定分通道/模型拆分与机会数。

## 6. 第三轮查漏补缺（2026-12-15 09:2x，量化复核 + 代码自审）

方法：本地量化复核，不新增审查模型调用（前两轮审查已覆盖方法论；本轮聚焦可测事实与自审）。

### 6.1 代码自审（第二轮改动的回归面）

- `inLedger` 与账本匹配：12 个 `reviewSeats` 逐一核对 `baseModel ∈ models`，**12/12 一致**（`@high` 后缀正确剥离）。
- 边界：`summarizeReviewSeats(null/[])` 返回空数组；缺 `model` 落 `(unknown)`；缺 `ts` 不计权重但计入计数；`eventsWithoutLedger` 对空 from 跳过。
- 已知缺口（已写入 note）：`reviewSeats` 未做跨轮转文件去重（轮转频率低，观测用可接受）。

### 6.2 速度基线漂移：量化与影响（P1，未改默认）

- 基线＝窗口内最快达标模型。实测 1017 速度分 96→90→83→76 的漂移**几乎全部来自基线变化**（1017 自身 EWMA 7.37→7.39s 基本不变）。
- 基线切换模拟（同一快照，仅换基线）：

| 基线模型（EWMA） | 1017 composite | kimi composite | spread | noise |
|---|---|---|---|---|
| glm-5.3-flash（5617ms，现状） | 61 | 52 | 9 | false |
| minimax-m3.1-flash（7221ms） | 68 | 54 | 14 | false |
| deepseek-1017 自身（7387ms） | 69 | 54 | 15 | false |

- 结论：`picks.noise` 与 spread 受基线选择直接影响，composite 绝对值跨窗口不可比。候选方案：①固定绝对参考（如 6000/8000ms）；②达标模型 EWMA 中位数（无需标定、抗单模型漂移）；③固定版本化参考快照。建议先做 ②，保留 `speedBaseline` 输出。

### 6.3 权重敏感性（P1，需用户决策，未改默认）

| 权重（速度/稳定/质量） | 1017 | kimi-k3.1-pro | glm-5.4 | spread | noise |
|---|---|---|---|---|---|
| 0.35/0.25/0.40（现状） | 60.6 | 51.6 | 43.6 | 9 | false |
| 0.25/0.25/0.50（质量优先） | 55.5 | 53.3 | 41.8 | 3 | **true** |
| 0.50/0.20/0.30（速度优先） | 64.7 | 46.3 | 42.4 | 19 | false |
| 0.34/0.33/0.33（均衡） | 65.8 | 56.0 | 49.5 | 10 | false |

- 现行排序由速度项主导（1017 速度贡献 26.6 vs 质量 10.0；kimi 速度 9.4 vs 质量 17.6）。若目标是「质量极高」，质量权重应 ≥0.5，此时 spread=3 → `noise=true`，按规则维持现状。**权重是政策选择，需用户确认。**

### 6.4 通道故障 vs 模型故障的量化（支撑 §5.4）

| 模型 | failWeight | 剔除 route 类后 | 分类计数（14d） |
|---|---|---|---|
| deepseek-v4.1-flash-1017 | 82.60 | 64.91 | retry 23 / hard 2 / cooldown 9 / cancelled 6 / integrity 1 |
| minimax-m4 | 46.73 | **5.50** | hard 4 / cooldown 5 / retry 2 |
| m（未入账，测试残留） | 19.33 | 19.33 | integrity 3 / retry 2 / hard 1 |

- minimax-m4 稳定分 0 中 **88% 扣分来自通道路由类事件**；剔除后 5.50 / 分母 29.5 ≈ 0.19 → 稳定分约 81。证实「稳定 0」不是模型不可用证据。
- 建议：`stability` 增 `routeWeight`/`modelWeight` 分列，稳定分默认取 modelWeight，route 类单列并触发可用性告警（不改排序）。

### 6.5 failover 接管盲区（P1）

- 14 天 `channel_fallback` 接管：`deepseek-v4.1-flash-1017` 4 次、`minimax-m3.1-flash` 2 次。
- 接管后的步由 `to` 模型实际执行并计入其步数/耗时，但**无「接管步」标记**：无法区分正常执行与替他人擦屁股；`from` 模型则承担 route 类扣分。
- 建议：failover 事件补 `to` + 接管结果（成功/失败/首个 finish），账本补 `takeover_from`（并入 schema v2）。

### 6.6 遥测污染面补齐（已修）

- provider 侧同样有历史夹具污染：`from="m"` 6 条（12-11 14:42–15:52；integrity 3 / retry 2 / hard 1，failWeight 19.33）。当前 provider 测试（test-failover / test-sse-guard / test-compaction-effort / test-reasoning-gate）均已隔离 `XDG_DATA_HOME`。
- 已新增 `coverage.eventsWithoutLedger`（列出「出现在失败事件但账本零步数」的模型名+次数）与文本模式提示行；实测输出 `m×6`。这类条目本就不参与评分，现在从「静默消失」变为「显式可见」。
- `同源复核/降级复核` 识别依赖审查输出标注；若调用方未标注，该票会按有效票计入（不可判定）——P2，后续可在事件侧强制标注。

### 6.7 本轮验证与部署

- `node scripts/test-model-score.mjs`（末次编辑后）：`pure-fn + scoring passed`、`cli-smoke passed`，**exit=0**。
- 全量回归（Hermes Node v22.23.2）：**27 passed, 0 failed, 0 skipped / 27 total**。
- 部署：`./install.ps1` 写入 1 个差异（`scripts/model-score.mjs`），备份 `kilo.backup-20261215-172647.zip`；`-Check` **0 漂移**；部署副本复跑确认 `reviewSeats=12 / reviewSeatEvents=82 / eventsWithoutModel=3 / eventsWithoutLedger=[m×6] / spread=9`。

### 6.8 第三轮仍开放

- 速度基线改中位数（需改默认口径 + 单测）→ 待用户确认。
- composite 权重（质量权重 ≥0.5 会使执行岗进入 noise 带）→ 待用户决策。
- stability 拆分 route/model 权重、failover 记录 `to` 与接管结果、账本 `takeover_from` → 并入 schema v2。
- 质量真值、角色×任务类型×variant 分桶、成本、快照 `asOf/TTL` 与漂移告警 → 同前。

## 7. 第三轮审查修复（2026-12-15 10:5x，quality-gate 双向审查反馈）

### 7.1 审查裁决

quality-gate 自动触发 `dual_review`（minimax-m4 正向 × glm-5.4 反向 × qwen3.8-flash 边界 → kimi-k3.1-pro 裁决），裁决「不通过：核心择优闭环及三项验收缺失，回归、部署证据不足」。

**必须修复项中属本轮范围的（已修复）：**

| 项 | 问题 | 修复 |
|---|---|---|
| summarizeReviewSeats 权重错配 | `rate_limit_cooldown` 按 retry=3 而非 cooldown=1 | 按 action 映射：ask_fail→6, body_shrink_retry→3, rate_limit_cooldown→1, 其他→3 |
| inLedger 仅 baseModel 匹配 | 账本 key 可能含 `@variant`，baseModel 匹配不上 | exact/base 双命中：先按原始名查，再按 baseModel 查 |
| eventsWithoutLedger 未剥 `@variant` | 与 reviewSeats.baseModel 口径不一致 | 统一小写+剥 `@variant` 归一化 |
| 失败信号仅扫描前 1000 字符 | 长审查输出的失败注记在末尾时漏判 | 扩大为全文扫描（保留 `!v` 无裁决节锚定防误报） |
| `g.errors` 普通对象键 | `__proto__` 等异常值计数失真 | `Object.create(null)` + 错误枚举截断 64 字符 |

**必须修复项中不属本轮范围的（已记录）：**

- 原请求闭环（运行时路由、回退理由、效果反馈）→ 档 2 功能，前两轮已明确暂缓。
- failover `to` 模型接管质量 → §6.5 已识别，并入 schema v2。
- reviewSeats 跨轮转去重 → §6.1 已识别为已知缺口，观测用可接受。
- 基线漂移治理 → §6.2 已量化并提出候选方案，待用户决策。
- composite 权重调整 → §6.3 已做敏感性分析，待用户决策。

**建议改进项中已确认无需修复的：**

- `effectiveBreakdown` 动态加键：line 252 `Object.hasOwn(VERDICT_VALUE, p.verdict)` 守卫已存在，未知 verdict 被拦截计入 `unparsedVerdicts`，不会动态加键。
- schemaVersion 升版：前两轮已决定保持 1（additive+nullable），新增字段均为可选。

### 7.2 修复后验证

- `node scripts/test-model-score.mjs`：`pure-fn + scoring passed`、`cli-smoke passed`（exit=0）。
- 部署：`./install.ps1` 写入 1 个差异（`scripts/model-score.mjs`），备份 `kilo.backup-20261215-185832.zip`；`-Check` **0 漂移**。
- 部署副本复跑：`reviewSeats=12`、`reviewSeatEvents=82`、`eventsWithoutModel=3`、`inLedger` 全部正确匹配。

## 8. 第四轮查漏补缺（2026-12-15 11:1x，代码审计 + 实测复跑）

方法：针对前三轮「已记录但未落地」的观测缺口做代码级核对，修复不改变默认评分口径的遗漏（bugfix / additive），并对真实 14 天库复跑。

### 8.1 本轮新发现与修复

| 项 | 遗漏 | 修复 |
|---|---|---|
| reviewSeats 跨轮转去重 | 前三轮记为已知缺口未做，轮转重复会让审查席权重偏高 | 复用 `dedupeRotatedBatch`（`ts+line` 多重集，仅相邻文件重叠窗），按文件切片 `eventState.reviewSeat`；`coverage.reviewSeatDuplicates` 留痕。实测当前 0 重复 |
| failover `to` 被丢弃 | `parseFailoverLines` 只保留 `from`，接管目标丢失，接管统计此前只能靠外部脚本 | 事件保留 `to`（无则 `null`），新增 `failoverTakeovers`（from→to 计数，仅观测，失败仍按 `from` 归因） |
| stability 未分列 route/model | 只能看到 failWeight 总数，无法直接看出「模型问题 vs 通道问题」 | 新增 `stability.routeWeight`（hard+cooldown）与 `stability.modelWeight`（askfail/integrity/retry/cancelled），`routeWeight+modelWeight=failWeight`；默认稳定分仍取 failWeight+apiErrorWeight（不改择优） |
| reviewSeats 按 variant 拆行 | 同一模型 `minimax-m4` 与 `minimax-m4@high` 分两行，失败被拆散、逐个看起来更健康 | 新增 `reviewSeatsByBase` 按 baseModel 合并计数/权重/错误枚举并列出 `models`；exact 行保留 |
| 基线敏感性无参考 | §6.2 的基线漂移只能靠外部模拟 | `speedBaseline` 增 `eligibleModels` / `medianEwmaMs`（additive 参考，不改默认线性速度分）；文本模式增「速度基线」「failover 接管」行；`eventsWithoutLedger` 与 `reviewSeats.inLedger` 统一 exact/base 双命中 |

审查 must-fix #1（失败信号全文宽泛匹配可能误判 `unable`）已按结构锚点收口：

- 判 `unable` 只认两类插件真实形态：① 行首（可带 `>`/`-`）`dual_review:` 前缀注记中的「两路/一路审查失败、无法裁决、正/反/边/裁决失败」；② 聚合错误独有标记 `X失败（已试 N 个模型）`。删除了 `!v && /无法裁决/` 全文匹配与裸「边界失败/墙钟预算」宽泛匹配。
- 回归：无裁决节正文引用「边界失败场景」「正向失败与反向失败属常见」「无法裁决时应如何记录」→ 均判 `null`（unparsed），不再误判 `unable`；真实形态 `dual_review: 裁决失败（已试 1 个模型）：…墙钟预算 147.5s 到期 + 超长详情` → `unable`。

同批低风险加固（对应审查建议项，均已单测覆盖）：`from` 入事件前 `trim`；`summarizeTakeovers` 改嵌套 Map 结构化计数（模型名含 `→` 不被错拆）；`summarizeReviewSeats` 只按首个 `@` 拆 base/variant（多 `@` 变体整体保留）且权重做有限数守卫；事件文件读取异常时回滚本文件已累积的审查席记录；failover 事件行与审查席记录各设 200000 上限，超限以 `coverage.eventRowsCapped` / `coverage.reviewSeatDropped` 留痕。

实测 14d（2026-12-15 11:14）：
- `failoverTakeovers`：`minimax-m4→deepseek-v4.1-flash-1017×4`、`deepseek-v4.1-flash-1017→minimax-m3.1-flash×2`（与 §6.5 外部统计一致，现已在产物内）。
- `stability.routeWeight / modelWeight`：`deepseek-v4.1-flash-1017` 17.6 / 64.4；`minimax-m4` **40.9 / 5.5**（再次印证 §5.4：88% 扣分来自通道类）；`kimi-k3.1-pro` 0 / 1.8；`glm-5.4` 0 / 4.1；其余 0。
- `speedBaseline`：`glm-5.3-flash`（5617ms，selectable=false），`eligibleModels=9`，`medianEwmaMs=10546`（中位数基线约为最快基线的 1.88 倍——若切中位数基线，速度分整体上移，再次说明 §6.2 建议需用户决策后再改默认）。
- `reviewSeatsByBase` 合并后：`qwen3.8-flash` 23.76（原 18.41+5.37）、`minimax-m4` 23.35（原 18+5.37）、`glm-5.4` 16.1（来自 `glm-5.4@high`）。
- 审查席榜首仍是 12-11 污染条目（`d-ndown`/`d-fast404`/`nslow`/`null`，`inLedger=false`），约 12-25 移出 14d 窗；`coverage.eventsWithoutLedger=[m×6]` 仍为 12-11 夹具残留。

### 8.2 复跑快照与漂移归因

窗口内真实流量继续增长，快照数字相对 §5.3/§6.7 漂移属数据变化，非本轮改动：step 数 1017 4256→4263、kimi 206→249、1214 103→118、minimax-m4 59→79；速度分随之 1017 76→77、kimi 27→30、1214 69→78、minimax-m4 49→53（基线 `glm-5.3-flash` 5617ms 不变）。`picks` 不变：执行 `1017`（runnerUp `kimi-k3.1-pro`，spread 9→8，noise=false），子任务 `1017`。

### 8.3 验证与部署

- 单测（编辑后）：`node scripts/test-model-score.mjs` → `pure-fn + scoring passed`、`cli-smoke passed`（新增断言：reviewSeat 轮转去重、`to` 保留与接管汇总、route/model 分列自洽、`eventsWithoutLedger` exact/base、`reviewSeatsByBase` 合并、`medianEwmaMs`）。
- 影响面：`rg` 确认仅 `model-score.mjs` 与 `test-model-score.mjs` 引用本模块，无其他消费者；本轮改动均为 bugfix/additive，旧快照对照未见默认评分变化（漂移均由新数据解释）。
- 全量回归：本轮编辑前 27/27 通过（Hermes Node v22.23.2）；编辑后复跑被用户中止（前 3 项通过，未取得新全量退出码），后续可单独重跑 `run-all-tests.mjs`。
- 部署：`./install.ps1` 写入 1 个差异（`scripts/model-score.mjs`），备份 `kilo.backup-20261215-192157.zip`；`-Check` **34 未变化 / 0 差异**；部署副本哈希与仓库一致（`2A37030A3FDE…`），复跑确认 `picks` 与 `reviewSeatsByBase` 正常。

### 8.4 仍开放（未变）

- 速度基线默认切中位数 / composite 权重调整（政策选择，需用户确认，§6.2/§6.3）。
- 运行时路由闭环（picks 未驱动实际路由）、接管结果与账本 `takeover_from`（schema v2，§6.5）。
- 质量真值（测试 exit/返工/任务成功与任务类型）、角色×任务类型×variant 分桶、成本数据、快照 `asOf/TTL`。

### 8.5 三模型（minimax-m4 / kimi-k3.1-pro / deepseek-v4.1-flash-1214）证据映射

- 审查席：本轮 quality-gate 自动 `dual_review` 的席位为 minimax-m4（正向）× glm-5.4（反向）× qwen3.8-flash（边界）→ kimi-k3.1-pro（裁决），输出即审查证据；此前三轮 MoA/dual_review 裁决与两轮 MoA 耗时（341.8s / 384.4s）见 §5.1、§6.7。
- 评分证据（`--days 14` 实测产物）：minimax-m4 79 步、`routeWeight 40.9 / modelWeight 5.5`；kimi-k3.1-pro 249 步、质量 44；deepseek-v4.1-flash-1214 118 步、质量 0 票（不晋升）；`reviewSeats`/`reviewSeatsByBase` 给出三者审查链路可用性。
- 修复映射：minimax-m4 稳定分 0 → §5.4/§8.1 拆解为通道类扣分；kimi 稳定分被审查席遥测污染 → §5.2 隔离；1214 无有效裁决票 → 维持「质量待观察」。

### 8.6 交付边界与最终验证

- 边界（明确不属本轮交付）：运行时路由闭环（picks 仅建议、不由 model-score 改执行路径）、接管后成功率/时延与账本 `takeover_from`、质量真值（测试 exit/返工/任务成功）、成本与任务分层、基线/权重政策切换。以上需用户确认或 schema v2。
- 最终验证：末次代码编辑后 `node scripts/test-model-score.mjs` → `pure-fn + scoring passed`、`cli-smoke passed`（exit 0，含结构锚点误判回归与新增加固断言）。
- 部署：`./install.ps1` 写入 1 个差异（`scripts/model-score.mjs`），备份 `kilo.backup-20261215-192901.zip`；`./install.ps1 -Check` **34 未变化 / 0 差异**；部署副本复跑 `--days 14`：`picks` 不变（执行/子任务 1017，spread=8，noise=false），`eventRows=62 / eventRowsCapped=false / eventDuplicates=0 / reviewSeatEvents=83 / reviewSeatDuplicates=0 / reviewSeatDropped=0`，`speedBaseline.medianEwmaMs=10546`。

## 9. 第五轮查漏补缺（2026-12-15 11:4x，标注锚定与文本视图补齐）

### 9.1 修复项（均为 bugfix/补全，不改默认评分口径）

| # | 问题 | 修复 |
|---|---|---|
| 1 | `degraded` / `authorSelf` 用全文子串匹配（`/降级复核\|同源复核/`、`/作者自审/`）：裁决正文提及这些词会把有效异源票误标为 degraded，而 degraded 票**不进质量均值**（静默丢样本） | 改为行首标注行锚定：`(?:^|\n)[ \t>*+-]*(?:降级复核\|同源复核)[：:]` 与 `(?:^|\n)[ \t>*+-]*会话执行模型同模（作者自审）`，与 `plugin/dual-review.ts` 写入的 `> 降级复核：`/`> 同源复核：`/`> 会话执行模型同模（作者自审）：` 三处真实标记一致 |
| 2 | 断路器跳过输出 `dual_review: 上游网关断路器开启…本次审查跳过` 无结构锚点 → 被计为 `unparsed`（格式漂移） | `infraNote` 锚点补 `断路器开启` → 归 `unable`（审查基础设施故障，仅计数不进均值） |
| 3 | 文本模式只打印 exact 审查席行（同模型 `@variant` 被拆开），`reviewSeatsByBase` 仅在 JSON 中可见 | 文本输出补 `审查席失败(baseModel 合并,仅观测): …` 行；`note` 同步标注口径 |
| 4 | 测试 `routeWeight+modelWeight === failWeight` 用严格相等，浮点累加顺序不保证严格相等（夹具碰巧通过） | 改为 `< 1e-9` 容差断言；新增 p19–p22 解析回归（断路器/正文提及不误标/真实降级标记/真实作者自审标记）与文本模式 CLI 烟测（此前文本渲染路径零覆盖） |

### 9.2 验证与部署

- 单测（末次代码编辑后）：`node scripts/test-model-score.mjs` → `pure-fn + scoring passed`、`cli-smoke passed`（exit 0）。
- 部署：`./install.ps1` 写入 1 个差异（`scripts/model-score.mjs`），备份 `kilo.backup-20261215-194206.zip`；`./install.ps1 -Check` **34 未变化 / 0 差异**；仓库与部署副本哈希一致（`745AEAAE43A8…`）。

### 9.3 修复后 14d 实测快照（2026-12-15 11:42，对照 §8.6）

- `picks`：执行 `deepseek-v4.1-flash-1017`（runnerUp `kimi-k3.1-pro`，spread 8→**10**，noise=false）；子任务 `1017`（runnerUp null）。spread 变化来自窗口内新流量（1017 步数 4263→4288、1214 118→187；kimi 249 不变），非本轮改动。
- 质量/稳定：所有模型 `unparsed=0`（解析锚点调整未把任何既有样本改判为 unparsed）；1017 `quality=23`（21 票，unable 5）、kimi `quality=36`（7 票，unable 1）、glm-5.4 `quality=27`（5 票）；`minimax-m4` 本轮新增 1 张有效票但未达 min-verdicts=3，quality 仍 null；1214 仍 0 票（质量待观察）。`minimax-m4` 稳定 `routeWeight 40.85 / modelWeight 5.45`（通道类占 88%）。
- `speedBaseline`：`glm-5.3-flash` 5617ms steps=279 selectable=false，eligibleModels=9，medianEwmaMs=10546（不变）。
- `failoverTakeovers`：`minimax-m4→deepseek-v4.1-flash-1017×4`、`deepseek-v4.1-flash-1017→minimax-m3.1-flash×2`（不变）。
- `reviewSeatsByBase`：`qwen3.8-flash=23.74`、`minimax-m4=23.33`、`kimi-k3.1-pro=20.05`、`glm-5.4=16.08`、`glm-5.3-flash=11.88`、`deepseek-v4.1-flash-1017=5.37`；12-11 污染条目（`d-ndown`/`d-fast404`/`nslow`/`null`，inLedger=false）仍在 14d 窗内（约 12-25 移出）。
- `coverage`：`eventRows=62 / eventRowsCapped=false / eventDuplicates=0 / reviewSeatEvents=83 / reviewSeatDuplicates=0 / reviewSeatDropped=0 / eventsWithoutLedger=[m×6]`。

### 9.4 仍开放（政策/架构选择，未变）

- 速度基线默认切中位数 / composite 权重调整（§6.2/§6.3）；运行时路由闭环（picks 仅建议）与接管结果入账 `takeover_from`（schema v2，§6.5）；质量真值（测试 exit/返工/任务成功与任务类型）、角色×任务类型×variant 分桶、成本数据、固定版本化基线标定（§8.4）。

## 10. 第六轮查漏补缺（2026-12-15 11:5x，无归属失败溯源与原型安全）

### 10.1 审计发现与修复

| # | 发现 | 处理 |
|---|---|---|
| 1 | 真库 14d 有 **3 条** failover 失败事件无 `from` 模型，仅计入 `eventsWithoutModel` 计数（看不见是哪种动作/哪条链路）；抽样为 `sse_error_frame`——`provider/hx-failover/src/index.js:385` 的 `sseGuardStream(body,{url})` 只带 url，不带模型 | `coverage` 新增 additive 字段 `eventsWithoutModelByAction`（按动作拆分无归属计数），实测 `{ sse_error_frame: 3 }`（2 条 12-11 stub 夹具 + 1 条 12-15 真实 openllamas 流内 error 帧）；文本模式补 `未归属模型事件` 行。provider 侧给守卫补 `from` 需解析请求体模型字段，留作开放项 |
| 2 | `parseFailoverLines` 的 `fromRaw = o.from ?? o.model`：当 `from` 是空串/纯空白时不会回退到 `o.model`，带 model 的事件被误记无归属丢弃 | 改为 `from` trim 后非空才算有效，否则回退 `o.model`；空归属时同时累加 `state.noModelActions[action]` |
| 3 | `aggregateModelStats` 内部 `errors`/`failCounts` 用普通对象，错误名来自 DB 可含任意键（`__proto__` 会改原型而非计数）；与第三轮 reviewSeats 的 null 原型防护不一致 | 内部改 `Object.create(null)`，`computeScores` 输出时以 `{...}` 转为普通对象（JSON/测试形状不变）；新增 `__proto__` 错误名回归测试 |
| 4 | 解析器在真库上的误判/漏判复核 | 14d 共 42 条真实 `dual_review` 输出：`cond 15 / fail 19 / unable 6 / pass 2`，`null`/无裁决节 **0**；6 条 unable 均为真实基础设施失败（`404 NO_ROUTE_CANDIDATE` ×5、kimi 裁决墙钟到期 ×1），无格式漂移样本被计分 |

### 10.2 测试与部署

- 单测（末次代码编辑后）：`node scripts/test-model-score.mjs` → `pure-fn + scoring passed`、`cli-smoke passed`（新增断言：`from` 空白回退 `o.model`、`noModelActions`、`__proto__` 错误名防护、CLI 无归属事件 coverage 与文本行）。
- 部署：`./install.ps1` 写入 1 个差异（`scripts/model-score.mjs`），备份 `kilo.backup-20261215-195123.zip`；`./install.ps1 -Check` **34 未变化 / 0 差异**；仓库与部署副本哈希一致（`F8B4593A109A…`）。

### 10.3 修复后 14d 实测快照（2026-12-15 11:51，对照 §9.3）

- `picks`：执行 `deepseek-v4.1-flash-1017`（runnerUp `kimi-k3.1-pro`，spread 10，noise=false）；子任务 `1017`。`speedBaseline`/`failoverTakeovers` 不变。
- 数据漂移：1214 步数 187→230，其余头部模型步数不变；`minimax-m4` 稳定 `routeWeight 40.85 / modelWeight 5.45` 不变。
- `coverage`：`eventsWithoutModel=3`，`eventsWithoutModelByAction={sse_error_frame:3}`；`eventRows=62 / eventUnclassified=0 / eventBadLines=0 / eventReadErrors=0 / badTsRows=0 / outputAnomalies=0 / eventsWithoutLedger=[m×6]`。

### 10.4 仍开放（新增一项）

- `provider/hx-failover` SSE 守卫（`sse_error_frame`/`sse_guard_line_limit`）未带 `from` 模型：真实 1 条流内 error 帧因此未归因到模型稳定性；需在 provider 守卫 meta 注入模型（请求体解析或上游上下文传递），改动在 provider 层，未在本轮脚本范围内实施。
- 其余同 §9.4（基线/权重政策、运行时路由闭环、`takeover_from` schema v2、质量真值等）。

## 11. 第七轮：任务类型分桶与动态选模（2026-12-15 13:0x）

### 11.1 实现（schemaVersion 1 additive，不自动改配置/执行路径）

| 文件 | 改动 |
|---|---|
| `scripts/model-score.mjs` | 新增 `TASK_TYPES`（`代码实现/视觉/UI/方案/规划/审查/复核/调研/分析/其他`）、`classifyTaskType`、`resolveSessionTaskTypes`、`summarizeTaskTypes`、`canonicalModelKey`；SQL 仅按工具名/part 类型/mime 元数据聚合每会话特征（只返回计数列，不输出/不落盘正文；特征按选中会话全量 part 聚合避免跨窗漏计）；特征会话硬顶 `TASK_FEATURE_CAP=4000`，超限整表截断并禁 picks；`--current MODEL` 或配置 `agent[default_agent||code].model` 统一归一化当前基准；顶层新增 `currentModel/taskTypes/taskTypeNote/routeOrder`，coverage 新增 `taskTypesTruncated/taskTypeFeatureCapped/taskTypeOrphans/taskTypeCycles/taskTypeInherited/taskTypeUnknownAgent`；旧 `hardConstraints` 内容保持兼容；文本视图补 `当前模型基准` 与 `任务类型择优` 段 |
| 分类口径 | 显式 `plan`/`verify` 优先；其次有 `edit/write/apply_patch/multiedit` 等写工具、`patch` 或 `bash/shell` 内写文件命令（`shellEdits`）归代码实现（混合任务不被截图/浏览器自检抢主类）；无代码编辑且含图片/浏览器工具归视觉/UI；纯 `dual_review/moa` 归审查/复核；只读检索归调研/分析；无信号或未知归其他；agent 缺失不猜测 plan、计入 unknownAgent |
| 子会话归属 | 仅窗口内父会话可继承；同类型同桶；`explore/general/无 agent` 的弱自身类型（调研/其他）继承非其他父类型；显式 plan/verify 或强异类信号独立；孤儿/自环/环路回退自身类型并计数，不静默丢样本 |
| 类型内评分 | 只切该类型会话的 step/error/verdict 行；类型内 `stability=null`（failover 无会话归属，不重复摊入各类型）；仅以全局模型 `selectable` 为门槛（`globalSelectable/globalStability` 留痕）；类型内 `composite=(0.35*速度分+0.4*质量分)/0.75`，仍需步数≥min-steps 与有效票≥min-verdicts |
| picks 护栏 | 审查/复核与其他桶 `picks=null` 仅审计，不参与执行路由且不回落岗位 picks；截断时 `picks=null`/`pickStatus=数据截断`；`keepCurrent` 以同类型综合分对比当前模型：当前无同口径数据/维度不足/best=当前/分差≤5（noise 为政策边际非统计置信区间）均为 true，仅更优候选高于当前 >5 才为 false；新增 `currentEvidence`（present/missing/insufficient/ambiguous）、`keepCurrentReason`、`currentAmbiguous`、`trialSuggested`（当前无同口径证据时给可审计试用信号，不自动切）；`modelIdentity/canonicalModelKey` 统一剥 provider 前缀/大小写并保留 `@variant` 做匹配消歧（当前无 variant 而账本只有 `@variant` 键时不误认 current，标 ambiguous 保守不切）；配置 `default_agent` 存在但该 agent 缺 model 时不回退 code 模型；保留旧 `hardConstraints` 兼容并新增 `routeOrder` 字段；路由顺序与首周期 advisory-only 写入输出与 `INSTRUCTIONS.md` |
| `INSTRUCTIONS.md` | 动态模型策略改为「硬约束/可用性 → 当前模型护栏 → taskTypes[类型].picks.best → 岗位 picks → 配置冷启动默认」，删去“日常执行只用固定模型”；新增「任务入口：复用门、轻方案与反膨胀」：先查现有 skill/command/agent/script/记忆并优先扩展，资产默认 0 新增/单任务≤1 且须用户确认、trial→active ≥2 成功、90 天未用/重复/高失败归档（删除须用户确认）、不新建 workflow/DAG 引擎；中等+任务先内联 ≤5 行方案与 3-5 条可验证验收，仅高风险或≥3 代码文件才图纸先审 |
| `scripts/test-model-score.mjs` | 新增纯函数与 CLI 回归：分类优先级/混合任务/原型安全、继承/显式 verify/孤儿/环路、类型内评分/噪声/keepCurrent/全局门槛/截断/审查与其他不参与；夹具扩展 `session(parent_id,agent)`、s1 增 edit 工具（混合任务归代码）、s2 增 image part 且无 agent（视觉+unknownAgent）；`KILO_CONFIG_DIR` 配置夹具、`--current` 归一化、文本视图新行、`--sessions 1` 截断 picks=null |

### 11.2 方案审查与修复

> 历史记录（2026-12-15）：文中「≥3 代码文件」「写码前/交付前强制 `dual_review`」为当时口径；2026-12-25 起已改为 ≥8 个代码文件或高风险文件才触发层 3 自动审查，常规功能修复不做写码前强制 `dual_review`，现行口径以 `INSTRUCTIONS.md` 与 `kilo.json.tmpl` 为准。

- 写码前 `dual_review`（minimax-m4 × glm-5.4 + qwen3.8-flash → kimi-k3.1-pro）裁决 **不通过**，必须修复项已全部吸收：分类优先级改为编辑优先、plan 缺失不猜；继承限定同任务/弱支撑并处理孤儿环路；failover 不重复摊入类型且类型 stability=null；审查/复核与其他不参与 picks；picks 增 `keepCurrent` 同口径比较并以 >5 为切换门槛；截断时 picks=null；路由优先级/缓存保护与主执行模型声明写入文档。
- 交付前仍须再跑一次最终 diff `dual_review`，处理残余必须项。

### 11.3 真实 14d 快照（2026-12-15 13:0x，`model-score --days 14 --json`）

- `coverage`：65 会话，`taskTypesTruncated=false`，`taskTypeOrphans=0`、`taskTypeCycles=0`、`taskTypeInherited=0`、`taskTypeUnknownAgent=1`；事件 64 行、`eventsWithoutModel=3`（`sse_error_frame:3`）。
- `代码实现`：50 会话 / 5618 步，`pickStatus=可择优`；best `deepseek-v4.1-flash-1017`（composite 50，4056 步，速度分 81，质量分 23，有效票 20），runnerUp `kimi-k3.1-pro`（34），spread 16，noise=false；当前 `deepseek-v4.1-flash-1214` 类型内维度不足/有效票 1（质量待观察、composite null）→ `currentComposite=null`, `spreadVsCurrent=null`, `currentEvidence=insufficient`, `keepCurrent=true`（`keepCurrentReason=current-insufficient-evidence`，保守不自动切），`trialSuggested=true`（可审计试用信号，仅人工/任务边界确认后试用，不自动改配置/路由）。`shellEdits` 修正后 11 个只走 shell 的编码会话中 1 个从「调研/分析」归回「代码实现」（49→50，调研 12→11）。
- `视觉/UI`：2 会话 / 38 步，`pickStatus=待观察`（无模型同时满足步数+有效票）；`方案/规划`：0 会话，`无数据`；`审查/复核`：1 会话 / 2 步，`不参与择优`；`调研/分析`：11 会话 / 245 步，`待观察`；`其他`：1 会话，`不参与择优`。
- top-level `currentModel=deepseek-v4.1-flash-1214`，全局 `picks` 与 §10.3 快照一致（旧字段未移除，schemaVersion=1）。

### 11.4 交付前多模型审查与复核修复（2026-12-15 13:0x）

- 最终 diff 再跑 `dual_review`（minimax-m4 × glm-5.4 + qwen3.8-flash → kimi-k3.1-pro）：裁决 **不通过**，必须修复项已全部处理：
  1. **无类型证据/择优失效**：`keepCurrent` 不再只有布尔，新增 `currentEvidence`（present/missing/insufficient/ambiguous）、`keepCurrentReason`、`trialSuggested`；当前无同口径数据/维度不足时保守不自动切但给出可审计试用信号；真实库代码类型当前模型为 `insufficient` + `trialSuggested=true`。
  2. **模型身份失配**：`canonicalModelKey` 在配置 `--current`/`agent.code.model` 与账本 model 键两侧统一剥 provider 前缀/`@variant`/大小写；全局门槛查询同样按 canonical 匹配；多个账本键碰撞时标记 `currentAmbiguous`（`currentEvidence=ambiguous`）不任意选一个；新增带前缀键与碰撞回归测试。
  3. **审查硬约束/截断终止动态路由**：文档与 `routeOrder` 明确审查/复核、其他、截断、`picks=null` 时终止动态路由且不得回落岗位 picks；审查席沿用异源/作者自审硬约束与专席路由；保留旧 `hardConstraints` 字符串兼容；明确动态建议不自动写 `kilo.json`/provider 配置、不改脚本执行路径；审查/复核与其他仅审计。
  4. **SQL 扫描上限/窗口口径**：新增特征会话硬顶 `TASK_FEATURE_CAP=4000`（超限 `taskTypeFeatureCapped=true` → `taskTypesTruncated=true` → picks 全禁，CLI 夹具 4001 会话回归）；特征聚合改为选中会话全量 part（不按 `time_created` 截断，避免跨窗会话早期编辑漏计误归）；措辞改为“仅聚合元数据、不输出/不落盘正文（SQLite json_extract 仍解析 data 列）”，不再声称不读 JSON 列；保留会话上限 1..100000 与行数上限 200000。
- 交付层 3 自动审查再次不通过（minimax-m4 × glm-5.4 → kimi-k3.1-pro；边界席 120s 超时缺席），必须修复项已处理：
  1. **shell/apply_patch 写任务错桶**：编辑工具名单扩为 `edit/write/apply_patch/multiedit/multi_edit/patch/str_replace_editor/create_file`，并对 `bash/shell` 完成态命令增加 `apply_patch/git apply/Set-Content/Out-File/Add-Content/New-Item/Remove-Item/Move-Item/Copy-Item/Rename-Item/sed -i/perl -i/writeFile` 等强写信号 `shellEdits`；真实 14d 快照 1 个 shell 编码会话从调研归回代码实现（49→50）。
  2. **default_agent 缺 model 错锚**：`currentModelFromConfig` 只读 `agent[default_agent||code].model`，`default_agent` 存在但该 agent 缺 model 时返回 null（提示显式 `--current`），不再静默回退 `agent.code.model`；新增纯函数回归。
  3. **变体误认 current**：新增 `modelIdentity` 保留 `@variant`；当前无 variant 而账本只有 `@variant` 键时标 `ambiguous` 保守维持，当前显式 `@variant` 精确匹配同名变体，多个键碰撞仍 ambiguous；补单一变体/精确变体/错 variant 回归与带前缀夹具调整。
  4. **原始需求闭环证据**：`INSTRUCTIONS.md`「任务入口：复用门、轻方案与反膨胀」已落地先查现有资产/优先扩展、资产默认 0 新增/单任务≤1 须确认/trial→active≥2/90 天归档（删除须确认）、不按模型拆 agent/skill、不建 workflow/DAG 引擎，以及中等+内联 ≤5 行方案 + 3-5 条可验证验收；动态模型路由/审查硬约束/不自动写配置见 `INSTRUCTIONS.md` 模型使用口径与 `routeOrder/taskTypeNote`。多模型分析/方案审查/交付审查/复核记录见 §11.2、§11.4、§11.5；临时调查脚本 `inspect-db.mjs/inspect-sessions.mjs/inspect-verdicts.mjs` 只读打开 DB 且已从临时目录清理，不进入仓库。
- 同步新增测试：`canonicalModelKey`、`modelIdentity`、`currentModelFromConfig`、shellEdits 分类、带 provider 前缀模型键匹配、canonical 碰撞/单一变体/精确变体、乱序父子继承、`currentEvidence/keepCurrentReason/trialSuggested`、4001 会话特征硬顶、`routeOrder` 字段。

### 11.5 验证与部署

- `node scripts/test-model-score.mjs`（Node 22.23.2 hermes）：`pure-fn + scoring passed`、`cli-smoke passed`（末次代码编辑后重跑通过）。
- `node scripts/audit-config.mjs`：35 passed, 0 failed。
- 层 3 复核修复后最终部署：`./install.ps1 -DryRun` 33 未变化 / 1 差异（`scripts/model-score.mjs`）；`./install.ps1` 部署并生成备份 `kilo.backup-20261215-214625.zip`（旧备份按保留 2 个策略清理）；`./install.ps1 -Check`：34 未变化 / 0 差异。
- 全量离线测试（Node 22.23.2，`scripts/run-all-tests.mjs`）：层 3 复核修复后末次重跑 **27 passed, 0 failed, 0 skipped / 27 total**（含 `test-db-maintain` 136 passed、`test-model-score` 全绿、`provider/hx-failover` 四套件全绿）；首轮同样 27/27 EXIT=0。
- 临时调查脚本 `inspect-db.mjs/inspect-sessions.mjs/inspect-verdicts.mjs`（只读打开 DB）及临时快照 `ms*.json` 已从 `C:\Users\hzhb\AppData\Local\Temp\kilo\` 删除，未写入仓库。

### 11.6 二次审查查漏补缺（2026-12-16）

对照层 3 残余建议与真实库复核，确认并修复 5 个遗漏；另 2 项经实证无需改：

1. **variant 在归一化阶段被剥掉**：原 `normalizeCurrentModel` 复用 `canonicalModelKey`，导致 `--current slow-b@high` 与配置 `variant` 字段的 variant 消歧分支不可达。现保留 `@variant`（`normalizeCurrentModel`、`currentModelConfigInfo` 合并配置 `model` + 独立 `variant` 字段），顶层 `currentModel` 仍输出 base 兼容，新增 `currentModelRef/currentModelSource/currentModelStatus`（状态：`ok/agent-missing/agent-model-missing/model-invalid/explicit-empty/config-missing/config-unreadable`）；`picks` 同步输出 `currentModelRef`。
2. **无当前基准仍可能被误读为可切换**：`currentId=null` 时现显式输出 `pickStatus=无当前基准`、`currentEvidence=no-baseline`、`keepCurrentReason=no-current-baseline`、`keepCurrent=null`、`switchAllowed=false`、`trialSuggested=false`；所有 picks 新增 `switchAllowed`（仅 `keepCurrent===false` 为 true）。`routeOrder`/`taskTypeNote`/`INSTRUCTIONS.md` 已同步要求 `pickStatus=可择优 && keepCurrent=false && switchAllowed=true`。
3. **`shellEdits` 文本 LIKE 误报**：新增纯函数 `isShellWriteCommand`（按 `;`/`&&`/`||`/`|`/换行分段，命令位白名单识别 `apply_patch/git apply/sed -i/perl -i/PowerShell 写文件命令/tee/touch/cp/mv/rm/node·python 写文件/echo·printf·cat 重定向`，跳过 `grep apply_patch`、`echo "Set-Content"`、`git log --grep apply`、`New-Item -ItemType Directory` 等），并注册为只读 SQLite UDF `shell_write` 替换 LIKE 判断；新增正反例回归。
4. **特征硬顶溢出会话污染「其他」桶**：`sessionMeta` 仅包含已取得特征的前 `TASK_FEATURE_CAP=4000` 个会话，超顶会话不再进入分桶（`sessions` 总数与截断标记仍保留）；CLI 4001 会话夹具回归断言 `代码实现.sessions=4000`、`其他.sessions=0`。
5. **类型内 `badTsRows` 计数被丢弃**：`summarizeTaskTypes` 每个类型输出自身 `badTsRows` 留痕（真实快照全 0）。
6. **`verdictRows` 归桶复核（无需改）**：真实库查询 `dual_review` 工具 part 分布在 14 个会话，全部 `agent=code`、`parent_id=null`，无 verify 子会话承载；按原会话 `sid` 归桶符合实际执行归属。另确认真实库模型键均无 `/` 前缀；`--days/tau/min-steps/min-verdicts/sessions` 越界校验与既有回归均已在位。

- **二次审查后真实 14d 快照**：`currentModel=deepseek-v4.1-flash-1214`、`currentModelRef=deepseek-v4.1-flash-1214@high`、`currentModelSource=config`、`currentModelStatus=ok`；`coverage.sessions=66`、`badTsRows=0`、`taskTypeFeatureCapped=false`、`taskTypesTruncated=false`；`代码实现` 50 会话/5675 步，best `deepseek-v4.1-flash-1017`，`currentEvidence=insufficient`、`keepCurrent=true`、`keepCurrentReason=current-insufficient-evidence`、`switchAllowed=false`、`trialSuggested=true`；`视觉/UI` 2/38 `待观察`；`方案/规划` 0 `无数据`；`审查/复核` 1/2 `不参与择优`；`调研/分析` 12/276 `待观察`；`其他` 1 `不参与择优`；各类型 `badTsRows=0`。
- **验证与部署**：`test-model-score.mjs` 纯函数+CLI 全绿（含新增 variant/无基准/shell 正反例/截断分桶断言）；`audit-config.mjs` `35 passed, 0 failed`；`git diff --check` 无输出。二次审查后的全量 `run-all-tests.mjs`（含 664s 级 `test-db-maintain`）被用户中止后，改以 `KILO_TEST_SKIP=test-db-maintain` 重跑其余 **26 passed, 0 failed, 1 skipped / 27 total（EXIT=0）**；`test-db-maintain` 本轮未重跑（上一版本全量 27/27 已通过，本轮未改其相关文件）。`install.ps1 -DryRun` 差异 2（`scripts/model-score.mjs`、`INSTRUCTIONS.md`）；`install.ps1` 部署并生成/保留备份 `kilo.backup-20261216-094326.zip`（清理旧备份 `kilo.backup-20261215-211256.zip`）；`install.ps1 -Check` 34 未变化 / 0 差异。

### 11.7 三次审查查漏补缺（2026-12-16）

对二次审查后的实现再做一轮独立复核：确认并修复 3 个遗漏（其中 1 个为真实崩溃风险），另 3 项经实证无需改、2 项登记为已知保守局限。

1. **Node 22.6–22.12 崩溃风险（真实缺口）**：`DatabaseSync.function()` 官方文档标注 *Added in: v23.5.0, v22.13.0*，而脚本版本守卫是 Node ≥22.6；在 22.6–22.12 上 `db.function` 为 undefined，二次审查引入的 `shell_write` UDF 会直接 `TypeError` 崩栈。修复：能力探测 `typeof db.function === "function"`，无 UDF 时降级为 **JS 侧同口径命令位聚合**（按会话拉取完成态 bash/shell 命令后复用 `isShellWriteCommand`，SQL 侧 `shellEdits` 恒 0），**不回退 LIKE**（避免把误报带回来）；`KILO_MODEL_SCORE_NO_UDF=1` 作为回归缝可在支持的 Node 上强制走降级路径；新增 `coverage.shellWriteMode=sqlite-udf|js-fallback` 可观测。真实库双路径输出（各类型 sessions/steps/pickStatus/picks 与岗位 picks）逐字段比对 `identical: true`。
2. **引号内分隔符仍会误判写命令**：二次审查的分段用 `text.split(/;|&&|\|\||\||\n/)`，`rg "x|Set-Content" file`、`echo "a; rm -rf b"`、`grep "apply_patch; Set-Content" file` 会被切成多段，段首 `Set-Content`/`rm` 命中白名单 → 只读命令被误计 `shellEdits`。修复：新增 `splitShellSegments` 引号感知分段（引号内 `;`/`|`/`&&`/换行不切分；单个 `&` 不切分，保留 `2>&1` 不被当成文件写出）；补 5 条反例 + 2 条正例（`Get-Content a.js | Set-Content b.js`、`git status --short && Set-Content a.js 'x'`）回归。
3. **shell 判定 SQL 端到端零覆盖**：既有 CLI 夹具（主夹具 + 4001 会话硬顶夹具）均无 `bash/shell` part，UDF 注册与 SQL 语义实际未被执行验证。修复：新增 `shell.db` 夹具（完成态 `Set-Content` / 未完成态写命令 / `grep apply_patch` / `New-Item -ItemType Directory` / `echo "Set-Content a.js"`），对 UDF 与 JS 降级两条路径各跑一次，断言分类结果与 `coverage.shellWriteMode`。
4. **无需改动（复核确认）**：① 多斜杠模型 ID 不会串号——`aggregateModelStats` 以原始小写键聚合（不剥 provider），canonical 折叠只出现在 `findGlobal` 且多命中返回 `null`（保守），`openrouter/anthropic/claude` 与 `openrouter/openai/claude` 不会合并计分；真实库模型键均无 `/`。② `verdictRows` 归桶：真实库 `dual_review` part 分布在 14 个会话（54 次调用），全部 `agent=code`、`parent_id=null`，无 verify 子会话承载，按原会话 `sid` 归桶符合实际执行归属。③ 参数越界校验、`schemaVersion:1` additive 兼容、截断分桶、类型内 `badTsRows` 均已在位并有回归。
5. **已知保守局限（登记不改）**：heredoc 正文仍按换行分段（`cat <<EOF` 正文含 `rm ...` 会被计为写信号）；PowerShell here-string `@'...'@` 未解析。两者只会**多计**写信号、不会漏计真实写命令（`apply_patch <<'PATCH'`、`cat > file` 等段首/重定向仍命中），为避免引入脆弱解析本轮不改。

- **三次审查后真实 14d 快照**（`shellWriteMode=sqlite-udf`）：`currentModel=deepseek-v4.1-flash-1214`、`currentModelRef=deepseek-v4.1-flash-1214@high`、`currentModelSource=config`、`currentModelStatus=ok`；`coverage.sessions=68`、`badTsRows=0`、`taskTypeFeatureCapped=false`、`taskTypesTruncated=false`、`taskTypeUnknownAgent=1`、orphans/cycles/inherited=0；`代码实现` 52 会话/6015 步 `可择优`，best `deepseek-v4.1-flash-1017`（composite 50，4056 步，qualityEffective 20），当前 `deepseek-v4.1-flash-1214` composite 44（700 步，qualityEffective 3＝恰好达 min-verdicts 门槛），`spreadVsCurrent=6>5` → `keepCurrent=false`、`keepCurrentReason=switch-candidate`、`switchAllowed=true`、`trialSuggested=false`；`视觉/UI` 2/38 `待观察`；`方案/规划` 0 `无数据`；`审查/复核` 1/2 `不参与择优`；`调研/分析` 12/250 `待观察`；`其他` 1/0 `不参与择优`；各类型 `badTsRows=0`。
  - **切换建议须谨慎解读**：该 `switch-candidate` 是**只读建议**（首周期 advisory-only，不自动改 `kilo.json`/执行路径）；证据偏薄——当前模型质量有效票仅 3（恰达门槛）、分差 6 仅略高于噪声带 5、任务类型切片样本稀疏且多重比较未校正；按 `INSTRUCTIONS.md` 口径只在任务边界、确认可用性/成本与 prompt 缓存损失后才考虑切换，同一会话中途不换模型。

- **验证与部署（三次审查）**：末次代码编辑后 `node scripts/test-model-score.mjs` 全绿（`pure-fn + scoring passed`、`cli-smoke passed`，含引号感知分段正反例与 UDF/JS 双路径夹具）；`node scripts/audit-config.mjs` `35 passed, 0 failed`；真实库 UDF 与 `KILO_MODEL_SCORE_NO_UDF=1` 降级路径输出逐字段一致（`identical: true`）；`git diff --check` exit 0。全量 `run-all-tests.mjs`：完整 27 项运行在 `test-db-maintain`（664s 级）阶段被用户两次中止等待后停止，改以 `KILO_TEST_SKIP=test-db-maintain` 重跑其余 **26 passed, 0 failed, 1 skipped / 27 total**；`test-db-maintain` 本轮未重跑（上一版本全量 27/27 已通过，本轮未改其相关文件）。`install.ps1 -DryRun` 33 未变化 / 1 差异（`scripts/model-score.mjs`）；`install.ps1` 部署并生成备份 `kilo.backup-20261216-114544.zip`（按保留 2 个策略清理 `kilo.backup-20261215-214625.zip`）；`install.ps1 -Check` 34 未变化 / 0 差异；部署副本实跑 `C:\Users\hzhb\.config\kilo\scripts\model-score.mjs --days 14 --json` exit 0（`shellWriteMode=sqlite-udf`）。临时快照 `ms3*/ms4/ms-deployed.json` 与历史轮次遗留 `ms-r*.json/ms-review.json` 已从 `C:\Users\hzhb\AppData\Local\Temp\kilo\` 删除，未写入仓库。

### 11.8 交付自动审查后的分类加固（2026-12-16）

quality-gate 层 3 自动审查（minimax-m4 正向 / glm-5.4 反向 / kimi-k3.1-pro 裁决，边界席超时缺席）给出「不通过」，其中采纳 1 条可立即修复的口径缺陷，其余多为审查素材被截断导致的「不可判定」（`INSTRUCTIONS.md` 复用门/轻方案/反膨胀与本文档未进入 diff 素材）或已登记权衡：

1. **带图审查被视觉桶误收（已修）**：`classifyTaskType` 原顺序 `images/browser > reviews`，纯审查会话读取截图或浏览器页面会落入可产 picks 的 `视觉/UI`，违反「审查席不由本表选模」。修复：`reviews` 判定提前到 `images/browser` 之前（编辑信号仍最优先，混合编码任务仍归 `代码实现`）；新增 `{images:2,reviews:1}`、`{browser:2,reviews:1}` 两条回归断言。
2. **保留的保守口径（登记不改）**：`cp/mv/rm/touch/tee` 计为 `shellEdits`——临时清理/搬运型调研可能被归入代码实现，但它们确实写文件系统，且 `shellEdits` 只是编辑信号之一；收窄会漏计真实的脚本级源码改写。任意重定向（如 `node x.js > log.txt`）仅对 `echo/printf/cat` 判定——避免把 `2>/dev/null`、`2>&1` 等高频只读重定向误计为编辑；shell 文本解析仅作工具事件（edit/write/patch）之外的兜底，规则冻结不再扩张。
3. **验证与部署（分类加固后）**：末次代码编辑后 `node scripts/test-model-score.mjs` 全绿、`node scripts/audit-config.mjs` `35 passed, 0 failed`、`git diff --check` 无输出、`KILO_TEST_SKIP=test-db-maintain node scripts/run-all-tests.mjs` **26 passed, 0 failed, 1 skipped / 27 total**；`install.ps1 -DryRun` 33 未变化 / 1 差异（`scripts/model-score.mjs`），`install.ps1` 部署生成备份 `kilo.backup-20261216-115809.zip`（保留最近 2 个），`install.ps1 -Check` 34 未变化 / 0 差异。
