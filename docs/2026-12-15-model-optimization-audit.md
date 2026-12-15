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
