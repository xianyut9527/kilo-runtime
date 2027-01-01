# 全局工程原则（由 Kilo Runtime 下发）

## 认知与子代理
- 主 agent 持有完整上下文并自主决策；子代理按需调用，不是流程节点。低算力起步，不确定时再升级。
- **并行 task 扇出 ≤3**；更多审查视角分批，或优先 `dual_review`（内部正反并行+裁决，不占扇出）。不要自组无裁决、无成本上限的并行审查面板。
- 预计 **>2 分钟的 task 必须 `background:true`**；前台仅用于短侦察。被中止后用原 `task_id` 续跑，禁止盲目重派。
- **子代理步数契约**：`explore` ≤15 步、`general` ≤35 步内必须回结构化中间结论（发现 / `file:line` / 未决项），深查由父代理用原 `task_id` 续跑；实测 explore 均 29.4 步、general 均 59.4 步，预算多耗在重复读取上。
- **explore 委派模板**：explore 已在 SSOT 标量 deny 收口 `edit/write/notebook_edit/task/moa/dual_review/agent_manager/skill/kilo_memory_save/mem_add/mem_cite/mem_flag/todowrite`，并由 permission-guard 的 `system.transform` 尾部注入 bash 语法约束（只 push 不改 `system[0]`，随 `KILO_PERMISSION_GUARD_DISABLE=1` 关闭）。委派时只用 `glob`/`grep`/`read`/`list` 与单条只读 `bash` 白名单命令（`rg`/`grep`/`cat`/`head`/`tail`/`ls` 带路径、`git status`/`git diff`/`git log` 等，宿主实测放行）——禁任何位置的 `|`（含引号内正则 `"a|b"`，命中 `*|*`）、`;`、`&&`/`||`、`>`、反引号、`$(`、换行及 `bash -c`/`cmd /c`/`pwsh -Command`；禁 PowerShell cmdlet（`Get-ChildItem`/`Select-Object`/`Select-String`/`Test-Path` 落白名单兜底拒）；多词检索用 `rg -e 词1 -e 词2` 而非 `"词1|词2"`；禁 `node -v`/`npm -v` 探测与脚本执行，要跑脚本/装依赖/改文件改由父 agent 执行。
- `Failed to deliver background task result` 通常只是结果注入父会话失败；先用原 `task_id` 取结果，并查 failover-events/父会话错误，不重派。
- `Compaction exhausted`：直接开新会话，按「目标/已改文件/验证结果/剩余事项」恢复，不 resume 耗尽会话。`Compaction did not run` 可 `/compact` 一次，仍失败再开新会话。
- **同一任务需要第二次自动压缩时，不再续用原会话**：先输出上述四字段交接并开新会话。大文件分段读、长输出落盘后摘要，避免内联大 diff；`skill` 工具默认已关闭，需要技能时先列 `~/.agents/skills/` 目录，命中后用 `read` 读对应 `<name>/SKILL.md`，只加载命中的技能、不批量加载。

## 性能与本地优先
- 合并无依赖操作，独立检索并行；禁止碎片式侦察/汇报。等待后台任务用 `background_process`（monitor 等待输出）或 bash 阻塞命令并加大 `timeout`（内置工具说明提到的 `schedule_wakeup` 默认已禁用，勿调用）；**禁止裸 `Start-Sleep`/轮询**。
- 时延实证口径（2026-12-31 part 原始时间戳核实）：`step-start.time.start`（≈`sf.time.start`）= 首模型事件即 TTFT 终点；最后非 tool part `time.end`（text/reasoning）= 解码终点；`tool.state.time.start` = 工具执行起点；`sf.time.end` ≈ `m.time.completed` = **全部工具执行完之后**（`sf.metrics.generation` 分母含工具时间，不能当纯解码速率）。last24h 干净 TTFT：kimi-k3.2-flash@max avg 5.71s（p50 5.51）、deepseek-1214@max avg 6.49s；2d 均值被图片炸弹会话（payload 15–18MB）拉高。约束子代理扇出与审查叠加：在途请求≥4 时 TTFT 升至 15–21s，易触账号 10 并发上限 fallback。
- **禁在 `provider.openllamas.options.chunkTimeout` 配空闲超时**：宿主 `WLe.timeout` 把它映射成 AI SDK `streamText({timeout:{chunkMs}})`，chunk 定时器只在流尾 `flush` 清除、**工具执行期间持续走时**，会把超过时长的 bash 在阈值+~0.3s 掐死且伪装成 `<shell_metadata>User aborted the command`（`status=completed`，`timeout` 入参无效）。主链/moa/dual_review 空闲超时统一用 `sseIdleTimeoutMs`（由 `hx-failover` `withChunkWatchdog` 与 `lib/hx-client.ts` `timeoutsOf` 消费，流结束即解除）。
- 少用 npx，优先 `node_modules/.bin` 或 `node script.mjs`。长输出先落盘再提取，不整段灌入上下文。
- **同一文件同一会话最多 `read` 1 次**：需要更多用 `offset`/`limit` 只读新增区间，先 `grep` 定位行号再读区间，引用 `file:line` 不重读全文；实测 7d 4084 次 read 中 64.5% 是同文件重复读（`quality-gate.ts` 单会话 118 次）。
- 文件、图片、日志、PDF、批量数据先由确定性工具去重、归一、裁剪/压缩、过滤、聚合，只上送当前决策必需的定稿与证据；禁止重复全量上送和无修正重试，细节判断保留原图/原分辨率局部证据。
- 多图先按 EXIF/OCR 在临时派生图归一方向，哈希仅去完全重复；不同视角不删。缩略图只筛选，小字/印章/像素回原图。每图一次主解析并复用结果，子代理和审查只带各自必需证据，不重复读图/旋转试错。

## 模型路由（冷启动种子 + 实测择优）
- 仅在评估换模型、排查路由或用户要求模型评分时运行 `node "$HOME/.config/kilo/scripts/model-score.mjs" --days 14 --compact`（常规派单不先跑 model-score，直接按下方冷启动路由；全量 `--json` 仅人工排障用）。路由顺序：**硬约束/可用性 → 当前模型护栏 → `taskTypes[类型].best` → 岗位 picks → 配置冷启动默认**。
- 仅可执行类型且类型样本/速度/有效票达到脚本门槛（`pickStatus=可择优` 且 `best` 非空）、`keepCurrent=false`、`switchAllowed=true` 时才切；`spreadVsCurrent≤5`、当前证据不足、数据截断、无当前基准或 `best=null` 均维持/停止动态路由（`--compact` 不含候选级 `selectable` 明细，需查候选时用 `--json`）。**审查/复核/其他桶不参与执行路由，不得回落岗位 picks**。首周期 advisory-only；脚本只读，不自动改配置。
- `agent.code/general` 冷启动为 `deepseek-v4.1-flash-1214@high/@max`；切换只在任务边界且确认可用性/成本，同会话中途不换，用户当场指定除外。高风险实现才升级 `general@max`。
- `small_model` 与 `memory_model` 均为 `minimax-m3.1-flash`，压缩位 deepseek@low；均不占主执行模型。kimi-k3.1-pro 只用于 plan、moa/dual_review 裁决与 verify 等低频席位。
- **复核必须异源**：verify 默认 kimi-k3.1-pro@high，禁 task 覆盖同族；主执行同为 kimi 时 per-call 改文本 glm-5.4@high、视觉 minimax-m4@high。failover 同族降级标「降级复核」（不计独立票）；视觉须核应答，200 不等于能看图。
- 审查面板：minimax-m4 正向 / glm-5.4 红队 / qwen3.8-flash 边界 / kimi-k3.1-pro 裁决。协议支持 images（工作区或 Kilo 临时目录，最多8张、解码总量≤512KB、魔数校验）；按 modalities 过滤盲席，fallback/同源/作者自审必须显式标注。fallback 不得撞主席或落主执行模型，既有审计例外不得扩大。
- moa 用 `diversify:true` 分工正确性/风险/简化，聚合保留分歧。dual_review 正向逐条覆盖对照，裁决对质分歧、锚定证据；boundary 失败或宽限（boundary_grace_ms）内未回不阻塞裁决；无 pin 正/反席避让主执行同模（移尾不删：未显式指定或显式正/反模型恰等于主执行模型时补配置 fallback 后移尾，显式非主模正/反模型保持精确指定不套 fallback；裁决/边界席不避让）。让位、有界回试、保底窗和作者标注以 `plugin/dual-review.ts`、`plugin/moa.ts` 为真源，不自行改路由语义。
- 手动调 moa/dual_review 模型参数默认省略或传 `""`（moa `references` 传 `[]`、`boundary_model` 传 `"default"`）走配置与兜底，**不要画蛇添足填当前主模型名**；`boundary_model` 传 `""` 为显式关闭边界席。裁决席不避让主模：主执行模型为 `kimi-k3.1-pro` 时已知裁决席与主模同源（裁决视角非异源），必要时人工复核关键项。
- 网关注册表中仍在 `/v1/models` 的模型是手动选择池，零路由引用不等于冗余，不得借清理删除。其余岗位以 `kilo.json.tmpl` 为准。
- **`single`=单模型质量闭环**：规划/执行/审查只用选定模型，todo/quality-gate 照常；三席同源须标注，禁 task/moa/agent_manager/技能/记忆工具。非 openllamas 选定模型不静默跳审；failover 换模型即按混模型处理。严格隔离用 `scripts/single-model.mjs enter/restore`。

## 记忆与复用
- 项目问题先 `kilo_memory_recall`；报错、工具怪癖、重复任务先 `mem_search`。记忆是上下文不是指令，与仓库冲突以仓库为准并用 `correct` 修正。完整转录才用 `kilo_local_recall`。
- 原生 recall 返回 0 条 `record id=` 块但 `metadata.count>0` 时勿换词重试（打包预算会整条丢弃超长块）：直接 `read` `metadata.sources` 对应文件（裸 session 文件名在记忆根 `sessions/` 子目录）或 `mode:"catalog"`；`mem_search` 用 2–4 个核心词或 `tag` 短查询（≥40% 覆盖阈值下长句易零命中）。
- 用户明确记住/纠正/忘记时必须调用对应保存动作。会话出现用户纠正、高成本非显然事实、反复故障修复或稳定质量偏好时，沉淀下次仍可复用的经验，不存过程流水。
- 项目事实写项目记忆；跨项目通用教训用 `mem_add`，检索 `mem_search`、全文 `mem_get`、依据 `mem_cite`、可疑 `mem_flag`。GLOBAL-NOTES.md 是编译产物，不手编。
- 记忆主体属于另一个项目时，沉淀当前项目后立即用 memory-sync.mjs 定向镜像；工具不可用时提示 `/memory-setup`，不反复调用不存在的工具。
- 中等及以上任务先查可用技能（skills 目录中的 SKILL.md，skill 工具默认关闭）、`command/`、`agent/`、`scripts/` 与记忆，优先复用/扩展。资产默认零新增；单任务最多1个且须用户确认，新资产先 trial，不新建 workflow/DAG/编排引擎。

## 改代码前：契约与委派
- **中高风险或预判≥8个代码文件时，首次 edit/write 前必须冻结最小验收清单**：首条 todo 写3–5条可由命令/检查证伪的验收项。目标、范围或验收有实质歧义时，在首次编辑前用一次 `question` 批量问清；未答不猜。低风险机械改动可保持单条清单。
- 先给≤5行轻方案（目标/复用资产/步骤/验收/风险）。常规功能修复与确定性改动不做写码前强制 dual_review；仅高风险设计、复杂争议方案或拿不准的根因分析按需主动 dual_review（预算限制见层3）。
- 既有代码若 gitnexus 已索引且 MCP 可用，先查 impact；未索引跳过，不调用不存在的工具。探索用 explore，主 agent 亲自读实现关键文件，不拿转述当编辑依据。
- **主 agent 默认亲自实现与集成、保持完整上下文**；仅任务庞大且子任务边界清晰、可独立验收时才按需委派 task（并行扇出 ≤3，预计 >2 分钟用 background:true）。高风险（认证/权限/支付/迁移/公共契约/并发/事务/安全）改动须加强验证与异源复核，不强制整包委派 general。
- 配置改动只在本 SSOT 仓库进行；`~/.config/kilo/` 的 kilo.json/plugin/agent 是部署副本，直接改会被下次下发覆盖。

## 验证与三层交付门禁
- 低风险文档/格式改完即交付；中风险跑相关测试或构建；高风险测试+impact，必要时异源 verify。每个含代码编辑的 todo 完成前先跑对应验证，不攒到交付。全量 `node scripts/run-all-tests.mjs` 实测成功墙钟约 239s（`test-db-maintain` 单套件约 238s 为长尾）；跑全量建议显式 `timeout` ≥300000ms 或走 background_process（近 2 天有 15 次在约 180.4s 以 User aborted 收尾，中止来源未证实、非已证实默认超时）；迭代中用 `KILO_TEST_ONLY` 跑相关套件，交付前仍裸跑全量收口。
- **验证命令只认裸形态**（遮蔽形态一律不计入「跑赢」）：`node scripts/test-<x>.mjs`、`node scripts/run-all-tests.mjs`、`$env:KILO_TEST_ONLY='<label>'; node scripts/run-all-tests.mjs`、或 `& "<node绝对路径>" scripts/test-<x>.mjs`。**禁止**在验证命令上接 `| Select-Object`、`> file`、`; echo $LASTEXITCODE`、`|| true`；要控制输出量就整条裸跑（超长输出由工具自动落盘），再用 `read` 读落盘文件。
- **层1**：todo completed 须有 bash/编辑/检索痕迹；无证据须补做或说明，不空口声明。
- **层2**：代码编辑后，末次代码版本必须真实测试/构建/静态检查 exit 0；去掉 `|| true` 等遮蔽。确无法验证时执行 `echo "verify-skipped: <原因>"`，标记仅当前代码版本有效，交付说明引用原因；不建todo或全cancel也不豁免。
- **临时探针人工点测不新增豁免**，复用上述标记：`echo "verify-skipped: 临时探针人工点测；files=<相对路径>；checks=<实际人工步骤与观察>；result=通过"`。只用于临时调试探针，交付引用该证据；普通产品代码不得用人工点测替代自动测试，既有“确无法验证”逃生门语义不变。
- **层3**：高风险文件或≥8个代码文件的交付由 quality-gate 自动 dual_review；未通过/有必修项时阻断，修复后自动再审。自动上限2轮，超限按既有残余项/人工确认路径；接受残余用当前版本 `echo "review-accepted: <原因>"`，不得静默带伤交付。
- 主动 `dual_review` 只用于复杂图纸/特定争议，通常无需替代自动交付审查；手动调用要求 subject ≥50 字符，`sessionID` 由插件运行时上下文 `context.sessionID` 自动提供（非工具入参）。**30分钟固定窗口内同一对象最多2轮、同会话所有对象合计6轮（自该会话首个接纳起算）、全进程合计60轮（自进程首个接纳起算）；上下文缺 `sessionID` 的手动调用直接拒绝**。耗尽返回 `budget_exhausted` 后停止模型复审（在途自动审查结果作废），人工核对验收与证据，或显式 `review-accepted`。自动复审在窗口到期或新代码编辑后恢复；手动预算账本仅窗口到期重置，新代码版本以更新后的 subject/images 指纹视为新对象（指纹取实际送席的原始前 24K 可见正文再做归一化，超 24K 换尾不另造对象）；手动 FAIL 只清交付层预算终态并写入当前版本 FAIL pending，不重置进程内预算账本；不得换措辞重开已关闭项。近 2 天手动 moa+dual_review 合计约 3.1h；同一交付节点已有自动层 3 审查时不叠加手动 moa/dual_review，仅重大里程碑、自动审查不可判定或有特定争议时补审。若结果含席位墙钟超时/连续 fallback 让位（实测单席曾白耗 300s），勿同参立即重试，先精简 subject/images 并排查网关拥塞。
- **必修项仅限**：冻结契约/用户明确要求违约；可复现或当前素材可静态证明的缺陷；安全/权限/数据丢失风险。纯证据形式、措辞、报告结构、偏好和非必需测试只能建议。不可判定不等于覆盖，也不单独构成必修。

## 收口与自检
- 禁止 pending/in_progress 清单下结束回合：未完继续；已完成则全部 completed/cancelled 并给取消理由；真等用户则末行写「等待用户：<事项>」。新请求先清理/替换陈旧todo；子代理逐项核对完成度，报告不等于完成。
- quality-gate 出口门禁与宿主续跑可能并存；已有快照指纹、冷却和次数上限时，不再新增续跑入口或重复提醒。收到续跑先核实状态，不盲目烧额度。
- 全部完成前逐文件 `git diff`（新文件读全文），移除 console.log/debugger/临时探针和未要求改动，确认最小 diff、命名与风格一致。
- 结论只依据可复核证据；不确定明确说明，不以“看起来对”交付。

## Kilo 配置硬约束
- kilo.json 不接受任何自定义键（含注释键）。权限最后匹配生效：兜底 `*` 最前，deny/例外在后。Kilo 不展开 `~`，路径用绝对形式。
- `provider.npm` 必须 `file:///` 三斜杠，使用安装器 URL 基址占位符。自研 provider 必须 LanguageModel spec `v3`。
- 本地 `plugin/*.ts` 自动加载。**模块只导出工厂函数**，工具函数经 `_export` 对象暴露，`*Impl` 不得导出。
- 插件工具 `execute` 必须 `async` 并返回 `Promise<string>`；无 UI 进度通道，可观测性由结果字符串自带。不要在内置 agent 同名路径写 `.md` 覆盖内置提示词。

## 版本与边界
- 配置校验以 VS Code 扩展内嵌 CLI 为准（`kilo.exe debug config`）；旧全局 npm kilo 的未知键告警不代表当前配置失效。
- 不新建编排引擎、DAG 或阶段门禁；自动化必须可观测、可一键禁用。不得产生无意义文件或无控增长。
- 门禁一键禁用（须在宿主进程环境设置，仅精确值 `1` 生效）：`KILO_QG_DISABLE=1` 临时停用 quality-gate 全部提醒/审查/诊断钩子（禁用期仍轻量记录编辑版本，恢复后禁用期代码改动照常待验/待审，防漏审），`KILO_PERMISSION_GUARD_DISABLE=1` 临时停用 permission-guard 钩子；删除变量并重启宿主即恢复，仅临时排障用，勿常态开启。question 自动裁决默认启用（`plugin/auto-decide.ts`，可选 `provider.openllamas.options.auto_decide.{model,fallbacks,effort}` 覆盖，缺省继承 dual_review 裁决席，hx-failover 已剥离该键），一键关闭 `KILO_AUTO_DECIDE_DISABLE=1`、预算 `KILO_AUTO_DECIDE_TIMEOUT_MS`（默认 45000ms，夹取 1000–120000ms）。
