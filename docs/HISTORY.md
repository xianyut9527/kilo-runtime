# Kilo Runtime — 历史演变与维护者文档（HISTORY）

> 本文档面向维护者：架构演变、资产清单、性能/维护专题、隐私边界、完整约定与验收。使用者请看仓库首页 README（中文）或 [docs/GUIDE-EN.md](GUIDE-EN.md)（English）。

本仓库是配置的唯一真源（改这里、再下发），运行时读取的是 `~/.config/kilo/` 下的部署副本。只装**改变运行时行为**的东西，编排判断交给 agent（这套原则的由来见下文「架构演变」）。

## 快速开始

Windows（PowerShell 7+，本仓库主环境）：

```powershell
.\install.ps1 -DryRun   # 预览变更（含模板渲染 + JSON 合法性 + 占位符残留校验，不写盘）
.\install.ps1           # 下发（自动备份，幂等）
.\install.ps1 -Check    # 漂移检测（可挂预提交钩子）
```

macOS / Linux（bash）：

```bash
./install.sh --dry-run   # 预览变更
./install.sh             # 下发（自动备份，幂等）
./install.sh --check     # 漂移检测
```

平台口径：

- **目录一致**：配置下发到 `~/.config/kilo`（Windows 即 `C:\Users\<你>\.config\kilo`），数据在 `~/.local/share/kilo`；两个安装器行为一致。
- **维护脚本**：`cleanup.sh` / `db-maintain.sh` 是 bash 脚本——Windows 经 Git Bash 运行，日常走 PowerShell 包装 `scripts\kilo-maintenance.ps1`（见「磁盘垃圾与维护」）；依赖 GNU coreutils（`stat -c` / `find -printf` / `du`），macOS/BSD 语法不同未适配，勿直接跑。

## 架构演变

本仓库前身是一套完整的多智能体工作流编排系统，2026-09-14 起收敛为「配置 SSOT + 运行时增强」。
开头那句「编排判断交给 agent」正是这次换层的结论。三段演变如下（细节见 git 历史）：

### V1 · 多智能体工作流编排（2026-05 ~ 2026-09-13，已废弃）

- **ensemble 多模型并行**（2026-05）：AGENTS.md 角色表 + `agent/ensemble.md` 编排流程——单模型修复 ≥3 轮自动升级 @ensemble，executor-{dp,mm,kimi,cx} 多模型 worktree 并行编码 + synthesizer 融合 + 三角验证（对抗性检查专岗）。
- **生命周期状态机**（2026-07 ~ 08）：conductor 单编排者 + lifecycle v6 八阶段（intent→sizing→design→implementation→verification→review→repair→delivering）、委派协议 / 证据契约 / mount 定级挂载，配套 doctor S/H 系列语义校验、transition-check 等机械校验脚本群（lifecycle-doctor 单文件 2100+ 行）；期间还短暂上线过 Holographic / Hermes 记忆系统，上线数日即废弃。
- **MMO 多模型审计**（2026-09）：deep-analyzer 6 智能体编排并入 conductor，13 智能体拓扑 + 编排层断路器降级策略；knowledge-base（FX 条目）+ lessons 三件套做经验沉淀（fact_store 体系 8 月已先行废弃）。

**为什么废弃**（每条都是实证教训，不是口味问题）：
1. **prompt 纪律没有强制力**——编排文档写得再细，模型可以遗忘 / 绕过：「声称测试跑过」「声称审查通过」在运行时无从核实，质量门禁只是文档约定。
2. **机械校验器自己先失真**——doctor / transition-check 本用来防文档漂移，但校验器自身 2100+ 行、内部死引用 22 处，模型路由表比配置先过期，维护校验器成了新的主业。
3. **编排烧上下文与延迟**——每层委派都要裁剪 / 传递上下文包，MMO 一次审计多路模型串并行，简单任务也被套上状态机开销。
4. **建错了层**——断路器、熔断、证据契约全写在 prompt / 编排层，而 Kilo 真正的扩展点（plugin 钩子 / provider / 权限 / instructions 注入）一个都没用上。

### V2 · SSOT 收敛（2026-09-14）

单日三连提交完成换层：删 13 个编排 / 审查 agent 文档与校验脚本群 → 收敛为 SSOT 仓库 + install 双平台全量下发器（插件、`agent/verify.md`、INSTRUCTIONS.md、provider/hx-failover 收回仓库）→ 再删 knowledge-base / telemetry / AGENTS 模板等过程性组件（经验固化进 INSTRUCTIONS.md——每会话注入优于偶发检索）。原则收敛为一句话：**只装改变运行时行为的东西，编排判断交给 agent**；验收口径也随之从「文档齐全、校验全绿」变成「真实任务端到端跑通」。

### V3 · 认知中心 + 插件化运行时增强（2026-09-14 至今，现行）

旧体系的目标全部保留，实现整体下沉一层：

| 目标 | 旧实现（prompt / 编排层） | 现实现（运行时层） |
|------|---------------------------|---------------------|
| 质量门禁 | 三层门禁体系、双 checker、证据契约（文档约定） | `plugin/quality-gate.ts` 三层硬门禁——层 1 步骤符合性 / 层 2 验证实证（只认末次编辑后 exit 0，fail-closed 否决「全部完成」）/ 层 3 双向审查闭环（不过即阻断交付）；模型绕不过 |
| 多模型审查 | ensemble 交叉审查、三角验证、MMO 审计 | `plugin/dual-review.ts` 异源双向（正向查遗漏 × 反向红队）+ 裁决席终审（三席与回退以配置为准；任一席使用 fallback 须标注降级复核），交付节点自动触发 |
| 可靠性 | 编排层断路器 / 熔断阈值（prompt 约定） | `lib/hx-client.ts` + `provider/hx-failover`——三级超时、断路器、failover 降级链、reasoningEcho 协议兜底、reasoningGate 推理门控（推理吃光输出预算 → 空响应的客户端根治） |
| 经验沉淀 | knowledge-base FX / fact_store / lessons 三件套 | Kilo 原生记忆（memory-bootstrap 自举）+ `/evolve` 复盘 + GLOBAL-NOTES.md 跨项目经验层 |
| 模型路由 | agent frontmatter + plan.md 路由表（先过期失真） | `kilo.json.tmpl` 唯一真源，plugin / provider 代码零内置默认（2026-09-20 起） |

配套纪律（固化进 INSTRUCTIONS.md）：主 agent 持完整上下文自主决策，子代理是按需调用的工具；扇出 ≤3（2026-09-17 实测 6 子代理扇出 60s 内全 abort）；审查走 `dual_review`，不自组子代理面板；验证按风险触发；**不新建编排引擎、DAG 或阶段门禁**。

## 资产清单（全部有明确运行时职责）

| 路径 | 职责 | 为什么留 |
|------|------|----------|
| `kilo.json.tmpl` | 运行时配置模板 | 核心配置：模型路由 / 权限 / 压缩 / MCP / 实验开关。**必须叫 .tmpl**：模板若叫 kilo.json，在本仓库目录跑 Kilo 任务时会被当项目级配置加载，占位符未渲染 → provider 初始化失败（2026-09-15 实测事故） |
| `INSTRUCTIONS.md` | 每会话注入的质量策略 | 认知中心原则 + 风险分级验证——直接改变模型行为 |
| `agent/verify.md` | 异源验证子代理 | 高风险改动的独立复核视角 |
| `agent/single.md` | 单模型质量闭环（常驻 primary，2026-11-11 起；2026-10-30 起常驻） | 出现在模式选择器，模型与档位跟随模型选择器；所有任务链路模型调用（含 dual_review 正/反/裁决）只用选定模型，todo/goal/质量门禁/出口注入照常；仍禁用委派/MoA/Agent Manager/技能/记忆工具。严格隔离（failover 清空+注册表收敛+后台任务也钉死）走 scripts/single-model.mjs enter/restore。可正常交付，审查输出标注同源复核；选定模型不属于 openllamas 网关时自动审查按未审交付阻断、手动 dual_review 直接拒绝，需人工复核或显式 `review-accepted` |
| `plugin/permission-guard.ts` | 动态权限守护 | 拦截静态规则漏掉的不可逆命令 + 密钥路径；实测有效。模板型 .env 变体（`.example`/`.sample`/`.template`/`.tmpl`/`.dist`）精确豁免（2026-09-27：原规则把 `.env.example` 一并拦下，连 grep/read 都被拒——过度拦截同样破坏可用性；只豁免这五个后缀，真实机密 `.env.production.local` 等照拦）。**命令文本密钥提取器补漏（2026-09-27 二轮审查）**：双引号 token 内嵌单引号路径（`node -e "readFileSync('proj/.env')"`）与裸密钥名（无分隔符的 `.env`）两类形态实测漏过——pathsInCommand 对双引号 token 内部再挖一层单引号/无引号子串，裸密钥文件名（`.env` 系/`auth.json`/`id_rsa` 系/`.netrc`）直接算候选。**Windows 破坏性命令新增（2026-09-29 查漏补缺）**：`format`/`diskpart`/`Invoke-Expression`(iex) 三条 deny 规则——初版用 `\bxxx\b` 裸词匹配，实测把 `grep -n diskpart README.md`/`Get-Help diskpart`/`rg "iex " .`/`npm run format c:`/`Get-Help Format-Volume` 等只读检索与只读 Format-* cmdlet 一并误伤（与 .env.example 同类过度拦截问题）；经 **三轮 dual_review + 一轮自查扫描（r4）** 收敛为 `CMD_START` 命令位锚定 + `PATH_PREFIX`（可选盘符/路径前缀）+ `CMD_END`（结束前瞻）+ `["']?` 引号前缀构造（`winCmd()`）：命令位=行首或 `;&|` 反引号/换行/括号/花括号之后，可跳过一条**可重复**的 wrapper 链（sudo/env/nice/timeout/xargs/runas/time 等启动器 + **shell 解释器载体** cmd/sh/bash/pwsh/powershell——其 `-c`//`c`/`-Command` payload 落回命令位受检，含引号包裹形态 + **控制流关键字** then/do/else/elif；flag 兼容 `-x` 与 cmd.exe `/x` 风格，值位负向前瞻排除危险词且不接受引号开头的值）；扩展名只认可执行后缀 com/exe/cmd/bat（`\.\w+` 会把 `env -i node format.js` 误伤）。**r4 同修存量同类误伤**：shutdown 裸词规则改命令位锚定（原把 `npm run shutdown`/`grep -n shutdown`/`Get-Help shutdown`/`cat shutdown.log` 全拦）；**r5 横扫（2026-09-29 第四轮查漏补缺，探针实证 26 逃逸+1 误伤+1 ReDoS）**：① git 全局旗标链——`git -C repo push --force`/`git --git-dir=x reset --hard` 等 git 与子命令间穿插旗标的形态原锚不住，新增 GIT_FLAGS 原子化旗标链（`(?=(X))\1` 模拟原子组防指数回溯；值位负向前瞻防子命令被当值吞掉），并拦 `+refspec` 强推；② rm 拆分旗标（`rm -r -f`/`--recursive --force`，原只拦合并形）；③ `rd|rmdir /s /q`（cmd 版 rm -rf）；④ Start-Process 载体入 wrapper 链；⑤ 破坏面补 vssadmin delete shadows/wbadmin delete/Clear-Disk/Initialize-Disk/mke2fs（后两者入 DANGER_WORDS 防旗标值吞噬）；⑥ `npm publish --dry-run` 放行（干跑=打包验证）；⑦ 凭证面补 `.git-credentials`（credential store 明文令牌）与 `id_dsa`；⑧ **ReDoS 实修**：旗标值与赋值/纯数字/wrapper 名双重分解致 `env -i A=1 ×150` 指数回溯实测 >120s——值位互斥排除（危险词/wrapper 名/纯数字/含=）使每段唯一分解（同输入 0.34ms）；⑨ hook 单次解析（原 bash 分支对同一命令行重复 token 化两遍）。已知局限（后续迭代，根治需 shell token 化重构）：① 引号字面量内分隔符（`rg "a|b"` 的 `\|` 会让后段落命令位——本会话实测自咬）；② 反引号命令替换与变量间接；③ 复合短语规则（rm -rf/git push --force 等）保持裸词匹配的既有取舍——锚定会打开 `find -exec rm`/`docker exec rm` 真实逃逸面，短语作 grep 检索词的误伤率远低于单词规则。本层定位防误伤兜底非对抗性沙箱 |
| `plugin/compaction-anchor.ts` | 压缩锚点 | 长会话压缩后不丢任务连续性 |
| `plugin/quality-gate.ts` | 三层交付检查（层 1+2+层 3 调度与闭环） | 层 1：todo completed 时核对执行痕迹（防空口声明）；层 2（fail-closed，2026-09-22 结果实证）：编辑过代码但未跑验证命令否决「全部完成」，且**只认末次代码编辑后 exit 0 的验证命令**——跑了但失败（exit 非 0）同样拦下要求修复重跑；退出码三段契约采集（output 字段→metadata→文本解析，落空/`|| true` 等遮蔽形态降级旧口径放行不误杀，逃生门 verify-skipped）；**diff→test 关联断言（2026-09-25，fail-open 只警告）**：跑赢 ≠ 测到了——交付节点对编辑过的代码模块 basename 在 tests/test/__tests__/spec 目录做 git grep 存在性核对，查无引用回注「关键路径疑似未覆盖」（三态：无测试目录静默跳过、git 失败降级跳过不误杀）；编辑后静态检查**异步防抖**（5s 单飞后台跑 + tsc `--incremental`，tsbuildinfo 存 Kilo 数据目录按项目哈希隔离，编辑路径零阻塞），诊断积压由交付节点强制冲刷回注；**provider dist 新鲜度拦截**（会话编辑 `provider/*/src` 未重建 dist → 交付否决，2026-09-22 待办④落地：dist 缺失=从未构建也拦、mtime ≥ 口径、只比会话编辑文件——非会话变更归 install -Check）；交付节点（todo 全 completed + 高风险文件，或含代码改动且跨≥3 文件——纯文档不烧审查费；阈值 2026-09-22 两调：先 ≥3→≥5 省审查墙钟，同日回调 ≥3——人工复检多遍的返工成本高于 2~4min 自动审查，质量优先）直调 dual-review 自动执行层 3，审查素材范围限定本会话：编辑文件清单 + **验收清单意图锚点（2026-09-25：s.lastTodos 逐条 160 封顶并入素材，审查者按「改动是否达成验收」对照，降误报/漏报）** + `git diff HEAD -- <本会话编辑的代码文件>`（含已暂存，pathspec ≤100 防 Windows 命令行超长）+ diff 未覆盖的未跟踪新文件全文（≤8 个×4000 字）+ 无 git 降级为脱敏会话证据池，素材截断 24k——多会话共享工作区不再把别会话的累积改动/tmp 脚本审进来（2026-09-17 事故）——素材 sha1 与上次一致时**复用既有裁决**（hash 命中不重烧 2~4min），裁决未通过**阻断交付**，修复后自动再审直到通过（上限 2 轮，超限放行并回注残余项升级人工；逃生门 review-accepted）；**⑤⑥⑦⑧ 审计闭环（2026-09-24）**：⑤ 残余必须修复项（轮次上限放行 / review-accepted / 二轮起审查上游失败或执行异常时前轮未确认修复的残余）自动沉淀进项目记忆 `## Open Questions` 段（`review_residual_<date>_<sha8>` 行，与 kilo_memory_recall token 检索兼容，下次会话自动注入；记忆根按 memory-bootstrap 布局经 manifest canonical 精确匹配定位，fail-open 不串号）；⑥ **部署≠生效检测**——加载期记自身源码 sha1 指纹，交付节点节流（≥5min）复读磁盘内容比对，发现插件已更新但本进程仍执行旧逻辑 → stderr 告警 + 降级账本（fail-open 不拦截；指纹不可得静默关闭；install.ps1 下发 plugin 后同步打印重载提醒）；⑦ 会话内全部 fail-open/显式放行事件（verify-skipped / review-accepted / 审查上游失败 inconclusive / 轮次上限放行 / 退出码未知降级 / dist 探测异常 / 静态检查工具不可用或运行异常 / 后台诊断整轮异常 / 冲刷不新鲜 / 审查素材 git 降级 / 审查执行异常 / accept 先于审查）记 `s.degradations` 账本，交付节点一次性汇总回注；⑧ 二轮起审查不可解析（上游阵亡）或 runDualReview 抛错时，前轮 reviewPending.fixSection 先沉淀再放行——残余项不随 fail-open 交付路径丢失。**2026-11-12 手动补审判定收紧**：手动 dual_review 仅当输出以「## 双向审查裁决」开头且 parseReviewVerdict 判通过时才计补审/清 reviewPending（拒绝/缺参/两路失败/不通过/inconclusive 一律不计；FAIL 并撤销旧 dualReviewed，同一版本可自动重审）——防手动拒绝或失败审查被当成补审绕过交付阻断；single 会话的 session.get 兜底在缺 agent 字段时按已知 single 强制解析（与 dual-review 同口径，模型字段不丢、不误判不可路由）。以上全部零模型调用、纯本地 fs/字符串操作，不增加交付延迟 |
| `lib/session-model.ts` | 单模型会话模型提取（纯函数，非插件） | 从 `session.messages`/`session.get` 归一化选定模型：消息中的 `agent/mode=single` 判定单模型会话，`model.id/modelID` 与 provider 前缀归一；非 openllamas provider 返回不可路由标记，调用方显式阻断而不混用配置模型。无 import、无顶层副作用，供 quality-gate 与 dual-review 共用（不能放进 hx-client：其求值副作用会拖垮门禁插件加载） |
| `plugin/dual-review.ts` | 层 3 双向异源审查 | 正向（查遗漏）×反向（红队找错）异源模型并行 + 裁决席终审（三席与回退以配置为准；任一席使用 fallback 须标注降级复核）；被 quality-gate 在交付节点自动调用，也可经 `dual_review` 工具手动发起（permission=allow）。单路失败不做单路裁决（返回幸存方原文）；聚合输入截断（subject 24k / 单路结论 10k）；输出限长（正 ≤1200 / 反 ≤800 / 裁决 ≤900 字，2026-11-23 覆盖对照/对质段扩容；2026-09-22 墙钟 5~8min→2~4min）；模型读 kilo.json 零内置默认。插件工具无 UI 进度通道（ctx.metadata/preliminary/stderr 三次证伪，进度机制已于 2026-09-22 拆除）。2026-11-02 新增**同源复核标注**：三席同模型（单模型模式钉扎或配置同族）时显式标注「同源复核，不计为三族独立交叉验证」，避免同源自证被当成独立异源票。2026-11-11 单模型质量闭环：`runDualReview(subject, {single_model})` 将三席全钉到指定模型且禁用 fallback，手动工具在 agent=single 会话自动解析选定模型；指纹新增 `sm=` 段（版本 dr-2026-11-11.1，旧裁决缓存全失效）；成功输出首行「## 双向审查裁决」是 quality-gate 手动补审判定锚（跨插件契约，test-plugin-contract 断言 7 双向锁定）。2026-11-23 视角互补（dr-2026-11-23.1）：正向覆盖对照 + 裁决「对质与覆盖」段（证据锚定/缺席按不可判定）+ 可选 `boundary` 第三视角席（边界/安全/回归，缺省启用 glm-5.3-flash（与主执行 deepseek 不同模、避免作者自审；与 glm-5.4 红队同族，不宣称第四族独立）、置空=关、独立短死线、失败不短路正反、single 强制关），详见下文「多模型视角互补增强」 |
| `scripts/test-quality-gate.mjs` | 门禁离线回归（不联网、不起 Kilo） | `node scripts/test-quality-gate.mjs`：esbuild 打包后测 parseReviewVerdict（裁决段/必须修复项/三选一回显防误判/列表形态「- 无」不误判 fail）/manualReviewOutcome（手动补审：完整裁决头+通过才清 pending，FAIL 撤销豁免，拒绝/失败串/噪音前置不计）/VERIFY_CMD_RE/HIGH_RISK_RE/reviewSubject（含验收清单意图锚点）/exitCodeOf/exitMasked/hasVerified·verifyFailureOf/hasSkipMarker·hasAcceptMarker/isComplexDelivery/diagCoversLastEdit/providerEditsOf·distStaleOf/reviewerFingerprint/residualFixupLine·insertUnderHeading·degradationSummary/staleDeployOf/moduleBasenamesOf·hasTestRefFor（diff→test 关联断言三态：有引用不警/无引用警/无测试目录静默）+ C1 手动补审绑定 dualReviewedAtCodeEditV（2026-09-27）+ vE2 契约自检（唯一函数导出=工厂、_export 无 server、⑤⑥⑦⑧ 函数在位）——门禁正则、裁决解析、结果实证、层 3 触发阈值、dist 新鲜度判定、⑤⑥⑦⑧ 沉淀/检测/账本纯函数的任何回归（含 CJK 腐化）立即变红 |
| `scripts/test-plugin-contract.mjs` | 插件加载契约回归（不联网、不起 Kilo） | `bun scripts/test-plugin-contract.mjs`：vE2 真根因契约（2026-09-22 逆向 kilo.exe 确认）——① plugin/ 不含库文件；② 每模块恰好 1 个不同函数导出引用（工厂，用 (ctx,options) 调用不抛且返回对象）——多余函数导出会被 kilo vE2 当工厂调用（抛错→"failed to load plugin"，返回 undefined→"plugin config hook failed"→provider 全挂/模型选择器空）；③ 对象导出无 server 函数；④ 工具函数经 `_export` 命名空间暴露（本测试与 install 冒烟共同强制）；⑤ 工具 execute 契约（2026-09-22 三修实证终版）：execute 必须返回 `Promise<string>`——裸 generator 在提升层 `ET(...).then` 崩、`Promise<generator>` 在渲染层 `f.split` 崩；测试模拟两道消费（thenable 检查 + resolve 值 string/.split 检查） |
| `scripts/test-permission-guard.mjs` | 动态守护离线回归（不联网、不起 Kilo） | `node scripts/test-permission-guard.mjs`：esbuild 打包 plugin/permission-guard.ts，经公开工厂取 `tool.execute.before` 钩子直接调用（throw=拦截），231 例——模板型 .env 变体五后缀 read/write/bash 三通道放行、真实机密 `.env` 系列（含 `.env.production.local`/反斜杠路径）拦截、list/edit 通道、大小写与 `.env.example.bak` 后缀失配、中文路径、**命令文本提取器补漏（node -e/python -c 内嵌单引号路径、裸 .env 无分隔符形态）**、**Windows 破坏性命令双向回归（2026-09-29 三轮审查+r4 自查收敛：format 裸/重定向直连/管道直连/无空格参数/设备路径/绝对与相对路径命令名/shell 括号/wrapper 带参/嵌套 shell 载体（cmd /c、sh -c、pwsh -Command，含引号 payload）/控制流关键字/花括号块拦截 + 危险词作参数/检索词/只读 Format-* cmdlet/npm 脚本名/shutdown 作日志与文档名词放行，防过度拦截）**、shutdown 家族拦截面与误伤面双向回归（r4）、SECRET_PATH/PROTECTED_PATH/DENY_BASH 抽测；**r5 双向回归（2026-09-29）**：git 旗标链拦截（-C/--git-dir/-c 穿插、+refspec、--no-pager push）+检索词放行（git grep/grep 日志不误伤）、rm 拆分旗标双向、rd /s /q 双向、Start-Process 载体/磁盘 cmdlet/卷影副本双向、.git-credentials/id_dsa 凭证面（231 例）；改 SECRET_PATH/豁免逻辑/pathsInCommand/DENY_BASH 后必跑（防模板误伤回来、也防真实机密被放行或提取器漏形态） |
| `scripts/test-circuit-breaker.mjs` | 断路器离线回归（不联网、不起 Kilo） | `node --experimental-strip-types scripts/test-circuit-breaker.mjs`：动态 import lib/hx-client.ts（`?r=` 击穿 ESM 缓存取全新断路器状态），网络层打桩，15 场景 42 断言——trip/fail fast/probe 锁/跨代迟到回调隔离/冷却起点/401 与网络错不触发/410 Gone 确定性失败不重试且不 trip（2026-09-27）/503 渠道不可用单次失败即抛且不 trip（2026-09-27）/404 NO_ROUTE_CANDIDATE 单次即抛不 trip + 503「no active channel candidate」变体同语义（2026-09-28 口径对齐）；**必须 node 跑**（bun fetch 语义差异→假失败，内置守卫 exit 2）；**loadCfg 结构回归（2026-10-16 查漏补缺）**：hx→openllamas 改名后新旧结构优先级/混合形态独立兜底/错误文案点名 openllamas 共 5 断言（顺带修正夹具 auth.json 写入路径——原 TMP 根路径从不被 loadCfg 消费） |
| `lib/hx-client.ts` | openllamas 上游共享客户端（非插件） | moa 与 dual-review 的公共层：kilo.json options + auth.json openllamas.key 读取（60s 缓存，旧 hx 结构兜底）+ SSE 流式请求——三层超时（首字节 / chunk 空闲 / 总时长）、网络类失败重试 2 次指数退避、HTTP 400/401/403/404/410/422 确定性失败不重试（410 Gone 2026-09-27 补：退役端点重试纯属浪费）、503 渠道/模型不可用（model_not_found 类 + 2026-09-28 补「no active channel candidate」变体，正则与 provider 侧 CHANNEL_UNAVAILABLE_503_RE 对齐）确定性失败单次即抛不重试不 trip（2026-09-27）、网关过载断路器（open fail-fast / half-open 单 probe / 跨代迟到回调隔离）；最终失败写 failover-events.jsonl 遥测（`kind:"hx-client"`，只记模型/状态/错误摘要/耗时，不含内容——moa「N 轮失败」从此可回溯）（改凭证与 baseURL 规则只改这里）。2026-11-02 三模型审查修复：`askWithDeadline` 原用内部 controller.signal 直接覆盖调用方 signal，外层取消（用户中止/会话结束）被静默吞掉只剩墙钟生效，现组合两者；预算已尽直接失败不再发「1ms 后必然被取消」的请求；墙钟到期时附上原始错误（不再用墙钟文案掩盖底层真实错误） |
| `plugin/moa.ts` | 按需多模型分析 | 高风险判断时 N 参考 + 1 聚合交叉（默认取 kilo.json `provider.openllamas.options.moa`，单次上限 3 参考 + 1 聚合；SSE 流式 + 每路结论截断 12k + 分路耗时/字数进结果报告；agent 自主决定调用）。2026-11-23 视角分工：`diversify:true` 各参考席领不同视角（内置三条/`perspectives` 自定义），聚合保留分歧（共识/分歧/视角独有发现/最终结论），防多模型同问同答伪冗余；`diversify:false`/单席=旧行为 |
| `plugin/memory-bootstrap.ts` | 记忆自举 + 无损归档 | git 项目首个 session.created 自动启用原生记忆（scaffold 与官方 /memory/enable 产物逐字节一致；create-if-missing，绝不改已有状态）。活跃文件 32KB 触发、裁至 24KB；裁出内容写入 `.parked`，超 256KB 的旧段无损分片到 `archive/parked/`；超 90 天 sessions 移入 `sessions/archive/<年份>/`，不再删除。归档独占创建防并发覆盖，parked 写失败保留活跃原文件 |
| `scripts/memory-enable.mjs` | 记忆批量启用/体检 | 部署到 `~/.config/kilo/scripts/`：无参=全量状态体检（含孤儿根 ORPHANED 标记——canonical 目录不在盘上的搁浅根一眼可辨），`<dir>`=显式启用（含非 git 目录），`--db`=从 kilo.db 项目表批量启用；`/memory-setup` 命令的执行体 |
| `scripts/memory-sync.mjs` | 跨项目记忆定向同步（2026-09-26 记忆防丢专项） | 部署到 `~/.config/kilo/scripts/`：`node memory-sync.mjs <目标项目根> <kind> <key> <text...>` 把一条记忆镜像到目标项目记忆根——原生记忆按项目隔离，A 会话里讨论 B 项目的知识只落 A 的记忆，B 侧检索不到（随边界丢失）；kind ∈ facts/decisions/constraints/open-questions/corrections/commands/paths/tooling（对应 project.md 四段 + corrections.md 段 + environment.md 的 Commands/Paths/Tooling 三段，「B 的构建命令」类环境知识走 environment 类 kind）；同 key 原位更新、幂等零写盘、tmp+rename 原子写；目标根按 manifest canonical 精确匹配（子目录/worktree 先归并 git 根，防相似目录串号）；记忆未启用报错退出（不静默创建，报错附带免切项目启用命令）；无参=记忆根体检表（含孤儿根检测：canonical 目录不在盘上的根打 ORPHANED 标记 + WARN 处置提示，防项目改名后记忆搁浅丢失）。`--merge <源记忆根绝对路径> <目标项目目录>` 可显式保源合并改名/迁移后的孤立记忆：同 key 目标优先、源内重复单列、目标写前备份 + CAS/写后回读、读取与 session 失败非零返回；当前 `.parked` 与 `archive/parked/` 也参与去重，防止归档条目回灌。活跃合并且只改 project.md/corrections.md/environment.md（index.kmem 由 Kilo autoConsolidate 自动重建）；源 `.parked` 与 `archive/parked/` 另保源复制到目标 `archive/imported/<源根>/`，同名不同内容用唯一后缀保留双方，不再漏迁移被封顶的历史。源根不改，源 sessions 以 `COPYFILE_EXCL` 复制且绝不覆盖。离线回归 `node scripts/test-memory-sync.mjs`（kind 映射/幂等/嵌套 heading/parked 迁移与去重/并发冲突/读取与复制失败注入） |
| `scripts/single-model.mjs` | 单模型严格锁定（2026-10-30 起为严格档；日常 UI 选择路径见 agent/single.md） | `list/enter/status/restore` 管理部署配置：进入时备份并锁定全部模型路由（failover 清空+注册表收敛+instructions 清空），禁用委派/MoA/Agent Manager/技能/记忆工具，保留 todo/goal/dual_review/质量门禁与自动压缩（2026-11-11 单模型质量闭环）；恢复时校验手工改动防覆盖；活动期间 install 拒绝写入。离线回归 `node scripts/test-single-model.mjs` 覆盖配置变换、注册表收敛与恢复前校验。**2026-11-02 三模型审查修复**：skills 必须保持对象形状 `{paths:[...]}`（改数组破坏 Kilo 配置 schema 形状不变式，整份配置可能被判不合法而拒载=启动失败），只清空 paths 且保留其他键，校验同步按真实形状断言；建锁改为「先写完整临时文件再 link/copy 原子占位」（原 openSync(wx) 后写 pid 存在窗口，并发读到半截锁会被当陈旧锁接管→并发多写同一份 kilo.json），残留锁/坏锁默认拒绝接管须 `--force` 人工确认，释放前比对 token 不删他锁；`restore --force` 在备份缺失时改为「放弃恢复、保留当前配置并解除状态」（原路径会永久挡住 install 的单模型守卫与后续 enter=死锁）；备份保留最近 5 份（此前无限累积）、POSIX 上备份权限收紧失败即报错、原子写补父目录 fsync |
| `scripts/test-single-model.mjs` | 单模型锁定离线回归（不联网、不碰真实部署配置） | `node scripts/test-single-model.mjs`：配置变换（主模型/small/subagent/全部 agent 钉同一模型、failover 清空、instructions/skills 清空、compaction.auto=true、task_model_selection=false、reasoningGate=false、旧版 todo/审查 deny 清除）、内置与自定义 agent 隐藏（含未写入配置的内置 ask/debug/summary/title 与 verify）、注册表收敛与恢复前校验（进入后手工改动拒绝覆盖）+ e2e（dry-run 一致性、备份篡改拒绝、精确恢复）、UI single 静态权限断言（质量闭环工具不被 deny）；改 `scripts/single-model.mjs` 后必跑 |
| `scripts/test-vision-routing.mjs` | 视觉路由不变式回归（离线，不联网、不起 Kilo） | `node scripts/test-vision-routing.mjs`：读 `kilo.json.tmpl`（剥行注释/尾逗号）断言 18 项——实证事实组（qwen4-max / minimax-m4 声明 image modalities + attachment:true；glm-5.3 / glm-5.4 显式 text-only + attachment:false）+ 结构不变式组（全部注册模型显式声明 modalities，防未声明被当 text-only 剥图；可收图模型必 attachment:true；failover 链全注册且全视觉可用、不含纯文本 glm-5.3；全部 agent 路由无盲岗位；verify 座席视觉可用；路由引用无悬空；盲席去重后视觉 fallback ≥2 且首个不落主执行模型；引用合计 ≤6）。由 `run-all-tests.mjs` 自动发现；改路由/注册表 modalities 后必跑（2026-11-14 视觉修复的永久防线，repo-only 不下发） |
| `scripts/audit-config.mjs` | 配置规范审计（只读，不联网、不写盘） | `node scripts/audit-config.mjs`：对照 INSTRUCTIONS「Kilo 配置硬约束」审计**部署副本**并与 SSOT 模板对齐，33 项——strict JSON / 无 `//` 自定义键 / 无未展开 `~` 路径 / `provider.npm` 三斜杠 / 权限兜底 `*` 最前且 deny 不被后续 allow 遮蔽（纯 deny-list 覆盖层无 `*` 属合法形态）/ agent 模型与 variant 全解析 / failover 链全注册且全视觉 / modalities⇔attachment 一致 / 审查四席互异 + 引用 ≤6 + 单点 fallback 不撞其他主席或参考席 + 关键席显式 effort + moa 多视角与参考席一一对应 / 部署与模板路由逐字段一致 / provider spec `v3` / **运行时钉选（`~/.local/state/kilo/model.json`、`vscode-model.json`）未覆盖路由**。全绿 exit 0、任一 FAIL exit 1（可挂下发后核对）；2026-11-14 视觉修复后固化，repo-only 不下发 |
| `scripts/probe-models.mjs` | 路由健康 + 视觉能力实弹探针（联网、只读、不回显 key） | `node scripts/probe-models.mjs [--vision] <model[@effort]>...`：无参打印 `/v1/models` 在册清单；`model@effort` → 请求体 `reasoning_effort`（变体可路由性）；**`--vision`（2026-11-14 加）** 改发程序化生成的 16x16 纯红 PNG data URI 问颜色，判 `VISION-OK` / `VISION-UNCLEAR`（HTTP 200 但答不出颜色）/ `VISION-FAIL`，无模型参数则遍历注册表全部。**在册 ≠ 可路由、200 ≠ 能看图**：glm-5.3 文本探针 ALIVE 而视觉自述失明即此模式实证；网关图像最小边须 >10px（1x1 被尺寸校验拒）。路由/座席改动前后各跑一次对照；夹具零依赖生成、不入库二进制 |
| `command/memory-setup.md` | 全局命令 | 非 git 目录显式启用记忆 + 排查修复自举失效 |
| `command/evolve.md` | 全局命令 | 复盘进化：蒸馏近期会话入库 + 修正过期记忆 + 反哺 SSOT（改动需确认） |
| `provider/hx-failover/` | 模型故障自动降级 + 全链路 SSE 流式 + 三级超时 + thinking 协议兜底 | Kilo 原生只会同模型退避重试；这是可靠性的核心。**SSE 流式**（2026-09-19）：上游流式直通 + 进度可视，超时拆三级（首字节 / chunk 空闲 `chunkTimeout` / 总时长）。**流中断专项**（2026-09-15）：「200 OK + SSE 中途断开」错误重包装为 isRetryable:true → Kilo 会话级自动重试接管，无需手动重发。**reasoning_content 400 专项**（2026-09-21）：DeepSeek V4/K2.6/GLM-5.x/MiniMax thinking 模式要求历史 assistant 消息回传 reasoning_content，Kilo 重放丢失 → 工具循环续跑 400 直达用户（400 不重试不降级、降级日志无痕）；`reasoningEcho: true` 出站补空串兜底 + fatal 错误入 failover-events.jsonl 遥测（5MB 轮转）。**推理吃光预算专项**（2026-09-24）：thinking 模型推理与正文共享 max_tokens，推理打满 → 正文空 + finish=length（正常流结束，不触发降级/重试，每次都要人工重发；长会话百次调用 ≥1 死概率 ~40%）；`reasoningGate: true` 在 fetch 出口扣留 2xx 响应直到出现正文/tool_calls 才放行，判定死亡则扩预算（×2，clamp 32768~65536）+降推理档自动重发 1 次，仍死原样透传绝不劣化（非 toolHold 期 hold 超时/缓冲超 16MB 放弃门控转直通，字节零丢失）。**工具调用原子化 + 截断重试 v2**（2026-09-29 Tool-execution-aborted 专项，图纸经 dual_review 两轮审查后落地）：v1 里 tool_calls 一出现就放行，参数中途断流时半截 tool-call part 已推给调用方，重试必重复（DB 取证：流中途死亡是唯一真实 abort 源且不可容错）；v2 在 `"tool_calls":[` 签出现后进入 toolHold 原子化缓冲，扣留到流尾才回放——工具参数中途断流时失败点在 fetch 层（半截参数从未交付），withFailover/Kilo 整体重试零重复；toolHold 期超时用 inter-chunk deadline（每 chunk 重置 toolHoldMs，缺省 120s）+ toolHold 期超时/超字节上限一律 `rejectToolHold` 弃流抛可重试错（`statusCode=200` + `gateToolHoldReject` 标志，`isRetryable` 显式消费，`reasoning_gate_toolhold_reject` 遥测），不再转直通（直通=交付残缺件）；缺口 B：`tool_calls` 签名 + `finish=length` = 参数被输出预算截断 → 扩预算+降档重发（遥测 reason=truncated_tool_args），与缺口 A 共享同一 retryLeft 预算、天然有界。 **模型唯一真源**：降级链 / moa / dual_review 全部读 kilo.json `provider.openllamas.options`（2026-10-17 起，旧 `provider.hx` 为迁移窗口兼容读），代码零内置默认（未配链 = 仅当前模型直通 + stderr 告警）。**持续故障体验专项**（2026-09-26）：主模型持续 503 期每次调用都重走「3 连重试+退避 ~8s + 同一条 ⚠️ 降级提示」刷屏（用户实证）；修复三件套——冷却对全链生效（主模型上一轮刚降级过，本轮直接从首个未冷却备用起跑，省去对已知故障模型的空转）、切换通知去重（同一「主模型→备用」在 `noticeCooldownMs`（缺省 = cooldownMs）窗口内只注入一次）、全链冷却 fail-fast（跳过不是失败，报确定性 503 + isRetryable 交 Kilo 重试门，冷却到期自动恢复探测；冷却 Map 同步从模块级移入工厂级）。**渠道不可用快换专项**（2026-09-27 查漏补缺）：503 + model_not_found 类报文（上游 new-api 统一格式，渠道没配/下线）从可重试 503 中分离——isRetryable=false + 只标记本模型冷却（渠道按模型隔离，不连累健康渠道；同模型后续轮次直接跳过已知下线渠道不重走空转），每 hop 零重试立即换下一模型（旧行为每 hop 空转 ~8s 实证），全链渠道不可用快速失败抛最后原始错误。**404 渠道不可用变体**（2026-09-28 查漏补缺）：生产实证 07:29 glm-5.3-flash 渠道下线期网关回 404 `{"code":"NO_ROUTE_CANDIDATE","msg":"no active channel candidate for model (protocol=openai)"}`——旧 isChannelUnavailable 只认 503 → 404 走 fatal 直通放弃整条链，用户看到裸报错；修复后 404 NO_ROUTE_CANDIDATE 与 503 兄弟报文同语义（零重试 channel_fallback 换 hop，本模型入冷却、不连累链上其他模型），报文匹配抽离共享常量（503/404 两族正则）经 message/data.error.message/data.error.code/data.code/responseBody 五路并集提取（code 只在 body.code 的形态不漏判），普通 404 "Not Found" 仍 fatal。⚠️ 降级只覆盖模型级故障，baseURL（natapp 隧道）单点故障全链失效——多端点容灾待规划。⚠️ provider 随 kilo server  **基线稳定性审查轮**（2026-09-29 dual_review 正反两路 8 项必修逐条源码核实：6 误报——cancel 转发/watchdog 清理/遥测错误隔离/toolHold 超限弃流/Map 单线程语义/渠道冷却均已有防护，登记防复发；2 项属实已修）①退避 sleep 不感知 abortSignal → 用户取消睡满 500-6000ms 才返回且醒来继续撞链——sleep(ms, signal) 可中断化（abort 拒绝为 isCancellation 同构形态直通：不冷却不换模型不重包装），withFailover 第三参收 callOptions（doGenerate/doStream 透传），9o 用例实证 212ms 打断（旧 ~2018ms 跑满）；②全链冷却 fail-fast 503 无节奏信号 → 遥测实证冷却期 Kilo 会话级重试每 4-20s 重撞（exhausted_cooldown 一日 54 条）——503 附 responseHeaders.retry-after=剩余秒数（守约下游自动退避，不守约语义不变零回归），9n 用例断言 1≤值≤30；**取消不容错二轮查漏（同日）**：gateConsume 死亡重试的 catch 无差别吞错——用户取消（AbortError）被当网络错吞掉后回放原始死亡流（空正文响应），违反取消不容错不变式 → mkRetry 两处 catch 显式 isCancellation 直通（门控套件 T10），退避期取消补 cancelled+phase=backoff 遥测与 run() 路径对齐（9o 补 elapsed<400 立即性断言；四个错误分类器 isRetryable/isOverloadErr/isStreamBreakError/isNoFinishReasonError 均以 isCancellation 短路开头，核查无恙）。**推理死寂 v3（2026-10-08 初始化慢专项）**：146 会话归因证实「首次响应慢」主体是 reasoningGate toolHold 把整个工具回合原子化扣留到流尾（72% 首回合是工具回合，期间零流式反馈；B 段 p50=9.5s/p90=29.6s）；修法为首个 reasoning delta（仅 SSE）即转 `gateStreamRelay` 观察透传——Response 立即返回、逐 chunk 分类即达即转，tool_calls 起始帧起才整帧扣留（半截参数原子化不变），流尾统一死亡判定/续试；审计加固两条：①取消护栏——cancel 后泵在所有续试点先查 `consumerGone`（不发起新上游请求、换源响应体即时归还，修掉「cancel 后 pending read done 仍进死亡判定再 splice」缺口）；②正文粘滞——`contentDelivered` 跨跳粘滞，正文一经透传即禁用缺口 B 重试（防第二跳 content 拼接成可见重复，回退原样回放；reasoning 重复为设计已接受代价）；reject 终态（statusCode=200 + `gateToolHoldReject`）经 SDK `wrapResponseBodyStream` 包装为 2xx APICallError → `isStreamBreakError` 2xx 分支 → `rewrapStreamBreak` 显式 isRetryable:true，Kilo 会话级重试兜底（T25 锁定） **（2026-11-02 六轮）**：构建指纹改为**剥离 CR 后哈希**（跨平台稳定，见 `install.*` 行）——重建后 dist 首行指纹 = e395b997…（= git blob LF 口径），Windows CRLF 工作区与 macOS LF 检出判定一致，真失配（src 改了未重建）仍被闸门硬拦。 |
| `provider/hx-failover/test-failover.mjs` | provider 离线回归（85 例，不打真实网络） | `node provider/hx-failover/test-failover.mjs`：假 fetch 驱动真实 doStream——降级切换/通知注入/冷却不污染/看门狗触发/流中断 isRetryable/reasoningEcho 补写/fatal 透传+遥测落盘/扩展键剥除/排队回执拦截/过载退避/干净断连重包装/主模型冷却跳过+通知去重+全链 fail-fast/渠道不可用零重试快换 hop（9h/9i）+ 404 变体（9j 零重试换链/9k 普通 404 仍 fatal/9l code 仅在 body.code 五路提取命中/9m 只冷却本模型）/**全冷却 503 附 retry-after（9n，dual_review 必修项⑥：冷却期 Kilo 重试每 4-20s 重撞 fail-fast 的遥测实证）**/退避期 abortSignal 立即打断（9o，取消不再睡满 500-6000ms 退避）/请求体 413/500 缩减重试（body413 系列：L1-L3 逐级缩、不可缩直通、当前 user/tools 保护、12MB 用户正文、遥测落盘）/模型策略 400 与额度 402 换 hop（policy400/quota402，普通 400/402 仍 fatal 直通）/单模型钉链（singleModel 四例：off-chain 不读链、pin-chain 单跳、pin-served 强制服役模型、{model} 对象形式）/视觉双跳保图（13：三跳链两连败后末跳仍收到 image_url + base64 标记，2026-11-14 视觉修复）全覆盖；改 `src/index.js` 后先 `npm run build` 再必跑（测的是 dist 行为） |
| `provider/hx-failover/test-reasoning-gate.mjs` | 推理门控离线回归（40 例，不打真实网络） | `node provider/hx-failover/test-reasoning-gate.mjs`：假 fetch 注入死亡/成功响应驱动真实 dist 门控——SSE/非流式救活、扩预算+降档 body 断言、耗尽原样透传、门控关闭零接触、hold 超时直通、buffer-cap、tool_calls 判定、echo 组合、缺省字段注入；**v2 工具调用原子化（2026-09-29）**：toolHold 期慢滴超时弃流重试（T5 drip-retry，call===2）、跨 chunk 原子（T8：签名被切成两 chunk 中途断流→原子重试零重复）、toolHold 超字节上限弃流重试（T9 buffer-limit）；**v3 relay（2026-10-08）**：reasoning 即达即转时序（T21）、原体重试零重复（T22）、取消后零多余上游请求（T23：旧 dist 红 call===2→修复后 call===1）、正文粘滞零重复（T24：旧 dist 红 marker×2→修复后 ×1）、reject 终态可重试锁定（T25）；与 test-failover 同口径改 src 后必跑 |
| `provider/hx-failover/e2e-rescue.mjs` | 推理门控手动 E2E（打真实网关） | `node provider/hx-failover/e2e-rescue.mjs`：真实上游死亡 → 门控自动扩预算重试 → 救活断言；单发未死输出 E2E-SKIP（死亡是概率事件，不构成失败）。日常不跑，验证根治效果时手动执行 |
| `install.*` | 下发器 | 清单驱动 / 幂等 / 备份 / 漂移检测（含 provider dist 新鲜度检查）；备份只保留最近 2 个（`KILO_KEEP_BACKUPS` 可调，需 ≥1 整数；非法值告警后按默认 2，绝不中断下发）。`install.sh` 用 `--dry-run/--check`，`install.ps1` 用 `-DryRun/-Check`，**参数风格不同**。**备份移位（2026-09-27 二轮审查）**：此前备份在差异判定之前无条件执行——空跑 install（same-only）每次白烧一个 ~12MB tar/zip（实测「差异/写入: 0」仍产 [BACKUP]）；两端（ps1/sh 对齐）改为预检通过后、写入前、且**仅当确有差异**才 prune+打包，预检失败中止时未删任何东西。**install.ps1 自启自愈块（2026-09-27）**：Startup 里 kilo-maintenance.lnk 目标脚本不存在时自动按当前路径重建（仅已存在才修复，不替用户新增自启）；子进程调用带 PS 5.1 stderr 陷阱防护（临时降 EAP=Continue、只看 $LASTEXITCODE、失败 WARN 不中止 install——下发已完成后炸掉比半完成更糟）。**2026-10-08 补**：快捷方式完全未安装时显式 WARN 并给出一行安装命令（自愈分支只管「已存在但失效」）。**2026-11-02 BSD/macOS 兼容化**：指纹提取弃 GNU sed 专有写法（`\xNN`/`\r` 转义、`1{...;p}`，macOS 报 `bad flag in substitute command: '}'`）改 `head`/`tr`/`od` 判 BOM + `sed -E` 整行匹配；mktemp 模板以 `XXXXXX` 结尾（BSD 不随机化带后缀模板，二次调用 `File exists`）；备份 mtime 弃 `find -printf`（GNU 专有）改 stat 能力探测——先探 GNU `-c %Y` 再 BSD `-f %m`（GNU `stat -f` 是文件系统报告、污染 stdout，不能 `||` 串接）；`grep` BRE `\|` 改 `-E`（GNU 扩展，BSD 静默不匹配）；（同日二轮）provider.npm 弃「file:/// + `__KILO_CONFIG__`」路径叠加（POSIX 下叠成四斜杠）改 `__KILO_CONFIG_URL__` 基址占位符——sh/ps1/render-config.mjs 三渲染器同步 + `__KILO_[A-Z_]+__` 残留校验，Windows 与 POSIX 都恰好三斜杠；（同日三轮）TS 冒烟引擎 node 选择加版本窗（原生 strip-types 默认开启自 23.6+/22.18+；22.6–22.17 仅实验旗且与 hook 组合未证——窗外不选引擎走软门禁告警放行，假失败拦死下发比跳过危害大；hermes 兜底同窗校验）；loader hook 弃 load short-circuit 只留 resolve——短接后把原始源码直交解析器会**绕过类型剥离**，任何带注解的 .ts 必炸「Missing initializer」类语法错（node 22.23 实证注解探针必炸；现存 .ts 恰好全部免注解才一直未暴露，首个注解文件就会拦死无 bun 机器的安装——macOS 正是这种机器）；TS/vE2/provider 冒烟失败回显引擎原始输出前 15 行（此前 `>/dev/null 2>&1` 吞掉一切细节，失败只剩一行 FAIL 无从诊断），成功路径保持零噪音；ps1/sh 双端同口径（Test-NodeTsWindow ≡ ts_node_supported）——版本窗数字经官方 changelog 实证（23.6/22.18 默认开启，24.3+/22.18+ 去实验警告）；（同日四轮）sh 冒烟临时目录进 EXIT trap（冒烟失败中止不再泄漏 /tmp/kilo-ts-smoke-*）；ps1 TS 引擎选择按版本窗遍历 PATH node + hermes 兜底（PATH node 窗外时不再直接无引擎告警——与 sh 对齐）；ps1 冒烟临时文件启动期清扫 >24h 陈旧项（exit 1/强杀路径不经过末尾清理；旧注释「下次运行同 PID 覆盖」是错的——PID 每次不同）；kilo.json.tmpl 占位符说明注释 token-free 化（部署替换不再把注释主语改写成路径病句）；**（同日五轮·三模型审查必修项）provider dist 指纹不符由「只 WARN 仍下发」改为默认硬失败**——旧逻辑让完整性检查形同虚设（出问题时无法定位是哪份产物），现 `--force`/`-Force` 显式豁免、只出 WARN 不出 FAIL、--check 恒 exit 1（sh/ps1 对等，已用人为失配端到端验证）；file:// URL 路径段百分号编码（只保留 unreserved + `/` + 盘符 `:`，空格/&/|/#/?/%/非 ASCII 全编码——macOS 用户目录常含空格，裸空格会让 URL 非法导致 provider 初始化失败=Kilo 起不来；& 与 | 还会打穿 sed 替换），配套占位符替换串转义（& | \\），两端渲染逐字节一致（同一含空格+& 目录实测 sha 相同）；版本窗解析口径统一按「前两段数字」截取（`-nightly` 等后缀两端不再一接受一拒绝，sh 侧不能用整串字符白名单——"nightly" 含字母会被误判非法） **（2026-11-02 六轮·macOS 实机）**：①**指纹跨平台归一**——构建指纹原按工作区字节哈希，而仓库 blob 是 LF、Windows 工作区是 CRLF（core.autocrlf=true），同一份 src 在两端算出两个哈希（实证 CRLF=2a0ad8d7… / LF=e395b997…），dist 里嵌入的指纹只对构建机成立 → macOS 端安装闸门必判「src 已改未重建」并硬失败（macOS 实机首次踩中）。口径改为**哈希前剥离全部 CR 字节**，build.mjs / install.sh / install.ps1 / plugin/quality-gate.ts 四处同口径，dist 重建后指纹=e395b997…；回归用例见 scripts/test-quality-gate.mjs「CRLF 工作区」条（412 通过）。②新增 `.gitattributes`（`* text=auto eol=lf` + `*.sh eol=lf` + provider 目录）把工作区行尾固定 LF（实测 56/56 blob 本就无 CR，零重整代价），CRLF 的 install.sh 在 macOS 报 bad interpreter 的坑一并封死。③shell 脚本可执行位补进 git 索引（100644→100755；Windows core.fileMode=false，须用 `git update-index --chmod=+x`），clone 后可直接 `./install.sh`，不再 Permission denied。④install.ps1 指纹 FAIL 文案从 Write-Warning 改为 error 流（EAP 临时降 Continue，不吃掉 [check] 漂移行与退出码控制流），消除「WARNING: [INSTALL] FAIL」自相矛盾。 **（2026-11-02 七轮·双端实现对照查漏）**：①ps1 目标路径归一化——`-Target` 传 8.3 短名（`C:\Users\ADMINI~1\…`）、相对路径或尾分隔符时，孤儿扫描的 `$_.FullName.Substring($TargetDir.Length)` 会错位，把刚部署的 25 个文件全判「清单外多余文件」并 exit 1（实测复现）；新增 `Resolve-FullPath`（`[IO.Path]::GetFullPath` 展开短名+绝对化、TrimEnd 去尾分隔符、盘符根不退化成 ` C: `），`$ScriptDir` 同口径，两处 `Get-ChildItem -Path` 改 `-LiteralPath`（路径含 `[`/`*` 不再被当通配符）。②sh 尾分隔符归一化——`--target ~/.config/kilo/` 会把尾斜杠带进 provider.npm 的 file:// URL（`...//provider/hx-failover`），与不带斜杠的下发结果产生 1 处假漂移（kilo.json）且 `--check` 误报 exit 1（ps1 侧本就 TrimEnd）；两端统一为「保留根 `/` 与盘符根，其余循环去尾斜杠」。③`--target` 空串/缺参一律 exit 2——此前空串会把 `${TARGET_DIR}/rel` 拼成 `/rel`，存在写向文件系统根的风险。④验证：ps1 长名/8.3 短名/尾分隔符/短名部署+长名校验四种形态均 0 漂移；sh 尾斜杠与混合斜杠 0 漂移、空目标与缺参均 rc=2；LF 检出端到端（真实下发 25 文件 → `--check` 零漂移 → 产物全 LF → 二次下发幂等）。 |
| `.gitattributes` | 行尾策略（2026-11-02 六轮新增） | `* text=auto eol=lf` + `*.sh eol=lf` + provider 目录固定 LF：Windows 工作区不再被 autocrlf 转成 CRLF，下发到 `~/.config/kilo` 的字节与 macOS/Linux 完全一致；CRLF 的 shell 脚本在 macOS 报 `bad interpreter: /usr/bin/env bash\r` 的坑封死 |
| `.vscode/settings.json` | 仓库级编辑器体验 | 把 `kilo.json.tmpl` 关联为 `jsonc`——模板获得语法高亮 / 括号匹配 / 语法错误红线（VS Code 打开本仓库即生效）；非运行时资产，不进 `install.manifest` |
| `db-maintain.sh` | kilo.db 在线瘦身 | 清事件溯源/过期会话（实测 14.2GB→1.1GB），不碰记忆与凭证；分批短事务（统一 rowid 分批）+ 显式回收孤儿子表（part/todo/session_share/session_context_epoch/session_input/session_message/kilo_board_message/kilo_board，`--batch-part`；kbm→board 顺序且 kbm 失败跳过 board）+ VACUUM 阈值门控（空闲占比 ≥25% 且无写者，否则降级跳过）+ auto_vacuum=2 同连接转换 + incremental_vacuum 增量回收（`--ivac`）+ WAL checkpoint；体检含「可回收 X GB 空闲页」行（`--no-vacuum` 只 DELETE 不缩文件，2026-09-27 加；PRAGMA 读取失败静默跳过该行——体检信息不得反过来变成 --status 的单点故障） |
| `cleanup.sh` | 运行痕迹清理 | Kilo 托管临时目录内过期条目 + `%TEMP%` 下 `kilo*` 兄弟项 + `~/.config/kilo.backup-*` 保留上限；**默认 dry-run** |
| `scripts/kilo-maintenance.ps1` | 维护调度入口 | 组合上面两个脚本 + 到期判断 + 登录自启/计划任务（每日 12:30 `-CleanupOnly`、12:45 `-RunOnce`，`DbEveryDays=1`）；VACUUM 按阈值自动（无需人工）；**2026-11-04**：检测 `vacuum-needed.flag` 自动安装登录自愈快捷方式（哨兵 opt-out / sqlite3 绝对路径固化 / 回读校验），`-Status` 显示 flag+自愈状态，`-VacuumNow` 优先仓库内 `scripts/vacuum-boot.ps1` |
| `scripts/vacuum-boot.ps1` | 引导死锁登录自愈（2026-11-04 入库） | 登录时执行一次：双采样写者检查（>0 静默退出待下次登录，非常驻）→ 空间门禁 ≥2.5×库大小 → `busy_timeout=60000 + auto_vacuum=2 + VACUUM`（10 分钟硬超时）→ 实测回读 `auto_vacuum=2` 才算成功 → 删 flag、保留登录快捷方式作非提权兜底；日志 `maintenance/vacuum-boot.log` |
| `plugin/maintenance-heartbeat.ts` | 维护链路心跳（2026-11-04 入 SSOT） | 证据链告警替代裸 12GB 尺寸：state 过期/error.log 48h/flag 自愈三态/日增 >2GB/空闲页未收敛/flag 丢失；单工厂导出 + `_export`、never-throw、仅 `node:` 内建；离线回归 `test-maintenance-heartbeat.mjs` |

## 记忆与进化架构（2026-09-15 专项）

原生记忆（7.6.2）规格完备但默认 `enabled:false`、工具按前缀 `kilo_memory_` 过滤隐藏——不启用等于零能力。现已全线打通：

- **存储布局**：`<data>/memory/<basename>-<sha1(realpath(canonical))[:12]>/`（state.json / index.kmem / project.md / environment.md / corrections.md / sessions/ / manifest.json）；worktree 经 `.git` gitdir 归并主仓，共享同一份记忆。
- **启用通道三层**：① `plugin/memory-bootstrap.ts` 自动（git 项目，session.created 触发）；② `/memory-setup` 命令（非 git 目录/排查，调部署副本 `scripts/memory-enable.mjs`）；③ 官方兜底（TUI `/memory` 或 `kilo serve` + `POST /memory/enable?directory=...`）。scaffold 产物已与官方 enable 逐字节比对。
- **生效语义**：工具表随会话启动定型——启用后**新会话**才有 `kilo_memory_*` 工具与注入（会话结束自动沉淀 turnClose、开场自动注入索引，上限 8KB）。
- **进化回路**：会话内主动沉淀（INSTRUCTIONS.md 策略）+ `/evolve` 周期复盘（蒸馏 → correct/forget 修正 → 通用教训反哺本仓库，改动需确认）。
- **全局经验层 `GLOBAL-NOTES.md`**（`~/.config/kilo/`，kilo.json instructions 第二入口；**2026-10-11 全局记忆 v3 重写**）：已从手工追加的状态文件改为**编译产物**——真源 `<data>/memory-store/notes.jsonl`，由 `plugin/memory-store.ts` 编译生成，**勿手工编辑**（直写会被下次编译收编/覆盖）。写入通道：会话内 `mem_add` 工具（反馈闭环 `mem_cite` 计分 / `mem_flag` 标记），脚本兜底追加同目录 `inbox.md`（node 单行脚本，bash `node *` allow，不用 edit 工具防 external_directory 询问），由 maintain 管线摄入。去重（hash 跳过 + Jaccard 强化）/投毒隔离/lint 闸门/项目亲和/token 预算封顶全部自动；/evolve 周期审阅 + 成熟条目升格 INSTRUCTIONS（需确认）、运维口径（stats.json / injection-log / backups 快照回滚 / flagged 复位）见 `command/evolve.md` 步骤 5。属运行时状态**不进下发清单**——install 不清理清单外文件，不会被覆盖；新机器由 memory-bootstrap 插件按模板自愈创建（已实测 instructions 引用缺失文件不报错）。
- **验证**：`node scripts/memory-enable.mjs`（全量状态表）；新会话调 `kilo_memory_recall mode=catalog` 应列出已入库条目。
- **跨项目定向同步**（2026-09-26 记忆防丢专项）：项目间有关联但记忆互相隔离——在 A 会话沉淀了 B 项目专属事实（B 的构建命令/环境怪癖/故障修复/决策）时，按 INSTRUCTIONS 规则立即用部署副本 `scripts/memory-sync.mjs` 镜像到 B 的记忆根（同 key 原位更新），B 侧下次会话即可检索；两项目共用的通用教训仍走 GLOBAL-NOTES.md 全局层。
- **全局命令目录**（二进制实证）：`~/.config/kilo/command/*.md`；`.kilo/command/` 是项目级，部署在 `~/.config/kilo/.kilo/` 下的旧资产不会被加载。
- **插件生效时机**：插件随 kilo server 进程启动加载——扩展长驻 server 需**重载 VS Code 窗口**一次才会加载 memory-bootstrap；CLI（kilo run/serve）每次新起，天然生效。
- **反馈闭环修复 + 检索降噪（2026-11-23，用户质询「记忆越用越不智能还臃肿」）**：审计实测根因是**反馈信号从未回流**——全局库 38 条全 `hits=0`、`aff` 全空、`usage.jsonl` 从未创建而 `usage-cursor.lastTs=0`；唯一计分信号是 `mem_get/mem_cite`，但检索预览已给 140 字正文，agent 没有动机再调 get/cite。同日修：①`applyUsage` 新增 `t:"search"` 弱反馈，只累加 `searchHits`/项目亲和、按 `(id,ws,UTC日)` 持久去重（`entry.searchLast`），即使 cursor 失效也幂等，且**不动 `hits`/`lastUsed`**（防热条目自证循环）；②`mem_search` 加状态白名单（archived/quarantine/flagged 不检索）、0.4 覆盖率阈值（长查询只撞一两个词视为噪声）、tags 入索引、命中回写 `usage.jsonl` 与 search-log `ids`；③生命周期重定标：trial→active 认 `searchHits≥1`、trial→archived 30d→**90d**、active→archived 改用「180d 时间窗内无检索」而非累计 `searchHits==0`（防早期被搜过即永不归档）；④`addWithPipeline` 撞上 archived 走**复活**（冻结旧文本 + 投毒先筛 + 重置 `created` 且不借 `hits+1` 绕过试用期）；⑤通用 `rotateLog`（injection/search/usage 共用 7 日窗，`.old` 一代先 unlink 再写 + tmp+rename 原子替换），`computeStats.compiles` 改滚动 7 日口径；⑥quality-gate 残余沉淀幂等从「整行比对」改**行首 key + sha8 锚定**（`review_residual_<date>_<sha8>` 的 date 保留作 firstSeen，跨日同正文不再重复追加），unreviewed 改每日一条。**实测**：真库探针「单模型 single 配置 恢复」38→0 命中、相关查询仍 1-5 条正确；search 弱反馈 3 事件→applied 2/deduped 1 且 `hits/lastUsed` 未动；19 条按旧 30d 规则误归档的通用经验已复位 trial（备份 `notes.jsonl.bak-trialreset-20261123`）。**同步纠正两条旧结论**：`failover-events.jsonl` 并非无界（5MB 单代轮转在位，实测 `.1`=5.24MB/10-30）；登录自启 lnk 与系统计划任务**当时都不存在**（heartbeat 里「下次登录自动补跑」是假前提），已重建 lnk 并注册 `kilo-maintenance-daily/weekly` + `kilo-vacuum-boot`。**单模型硬隔离的边界（实测而非推断）**：Kilo 7.8.32 无 `chat.params`/`chat.message` 钩子，provider 只拿配置级 options、拿不到会话身份，「按会话关降级链」在代码层做不到（「链外模型不降级」会顺带打断 plan 的 kimi 首跳）；硬隔离唯一可执行路径是 `scripts/single-model.mjs enter/restore`，入口封成 `/single-strict` 命令。

## 性能基线（2026-09-15 专项）

体感慢的主因排序：natapp 免费隧道 RTT（70-220ms/请求，根治需换链路）＞ kilo.db/日志膨胀 ＞ 每轮 prefill（MCP schema 常驻）＞ 编辑期固定开销。

**2026-12-10 真实指标复核**（只读 `kilo-metrics` / `audit-compaction`，窗口 7 天）：762 步，cache 命中 88.3%，p50 3.9s / p90 21.6s；deepseek code 726 步均值 8.7s，compaction 12 次均值 39.3s（cache 0.3%，variant 仍 max/high）。结论：缓存已不是瓶颈，压缩是主要长尾；已部署 provider 真实模板降档 + `memory_model=minimax`，不在无数据情况下调整 code 档位或压缩阈值。下发后 `audit-config` 29/29、`install.ps1 -Check` 零漂移；登录自启已安装，2026-12-10 19:41 已完成一次清理+DB 瘦身（3.67GB→1.97GB，event 清零，incremental 20 趟回收 1.53GB）；系统计划任务仍未注册（需管理员）。

**2026-12-11 记忆/维护查漏补缺**：自启与计划任务均改为先最小化/隐藏窗口，任务以当前用户 `Interactive / Limited` 运行（非 SYSTEM）；每日清理与全量维护均实跑 `LastTaskResult=0`，12:45 自动触发也成功。数据库从 1.97GB 回收至约 0.30GB，`quick_check=ok`；增量回收缺省按实际 freelist 自适应（20..100 趟），不再固定 20 趟。项目记忆改为 parked/分片无损归档，写入失败不裁活跃原文件，并发同名归档不覆盖；`memory-sync --merge` 增加目标 CAS、写后回读、读取/session 失败非零返回与 parked 去重，真实二次合并 `merged=0 / backup=0 / archived=19`，无归档回灌。离线回归覆盖并发冲突、权限/读取失败、会话复制失败和写失败保护。

**2026-12-11 二轮复核**：`memory-sync --merge` 补上源 `.parked/archive/parked` 的完整迁移（复制到 `archive/imported/`，同名不同内容保留双方）、嵌套 heading 父段归位、普通文本漏报与目标缺文件非零返回；sessions 归档增加同内容去重，删源失败不再反复复制。DB 参数统一十进制（`--ivac 09` 不再八进制中止），显式 `--ivac-rounds` 不被 reclaim-intent 覆盖；storage-maintain exit 2 仅记缓存部分失败，不再误报整轮 DB 维护失败。自愈健康早退也升级旧 lnk，重装清除 opt-out 哨兵；mutex unavailable 与普通 busy 分离并接入心跳阻断告警，SQLite 探测统一 PATH/标准安装目录/Git usr/bin。

**2026-12-11 四轮复核**：`--merge` 递归迁移 `sessions/archive/**`，imported 归档按当前文件过滤且冲突副本参与去重；记忆封顶 CAS 在写回前再次检测并回滚 parked，新增记忆目录 512MB 只读体量告警（不删除）。storage 遍历忽略瞬时 ENOENT、不可读优先于 partial exit 2；run.lock 仅在真实共享冲突时跳过，缺目录/ACL/同名目录均显式失败；自愈快捷方式安装失败落 `vacuum-boot.log` 证据且不改变成功维护结果，`startup-path.txt` 对齐重定向 Startup，缺 lnk 超期也告警，flag 删除失败不再记 DONE。reclaim-intent 使用同一 NODE_BIN，无法解析保留到下轮；--status 改 full integrity_check；清理前环境失败持久化 lastResult=failed；统一 runner 给 db-maintain 900s 独立预算。

**2026-12-11 三轮复核**：`--merge` 的 imported 归档按当前文件过滤（不再把 corrections/environment 归档当作 project 已有内容），并覆盖 `.1` 冲突副本；源 `archive/parked` 分片纳入迁移；父段大小写不一致时嵌套 heading 仍归位；无段归属首条不占用源 key。项目记忆封顶增加读改写 CAS（检测到并发追加即放弃本轮，不覆盖新行）与按根/文件错误日志；sessions 归档同内容去重。vacuum-boot 无 flag 早退前移到互斥之前、mutex unavailable 改 exit 1（不再假成功或污染健康日志）；storage-maintain 不可读计入 exit 1；db-maintain 自解析 Node ≥18（KILO_NODE/PATH/hermes 兜底），cutoff 改用 `date +%s` 不再依赖 node；PowerShell 清理入口把 storage exit 2 按部分成功处理，避免 lastCleanup 永不更新。

**2026-12-11 provider 主链路 SSE 守卫（上批评估遗漏补缺）**：上批完成 lib/hx-client（探测/审查链路）流完整性分类后，评估确认遗漏：200 + SSE 流中途 `data:{"error":{...}}` 帧（网关限流/内容策略中断）在 provider 主链路零覆盖——OpenAI 兼容 chunk schema 无 error 键，SDK 解析器忽略该帧继续，半截内容 + 正常终止 = 假成功。补齐：`withSseGuard` 包在 fetch 链最外层（queuedAckGuard→echo→gate→compactionEffort 之上，恒开，`options.sseGuard:false` 或 `{enabled:false}` 显式关闭，`kilo.json.tmpl` 声明 `"sseGuard": true` 缺省开），直通路径与 gate 替换流（relay 泵输出）全覆盖；判定口径与 lib/hx-client.ts:784 对齐（data 载荷 JSON.parse 后顶层 error 真值；content 内嵌转义 JSON 无顶层键不误报；`"error":null` 不命中），但按 SSE 规范事件块解析：field 于首个冒号分割、值去一个前导空格、注释行忽略、连续 data 行以 \n 拼接后 parse（三审必修：多行 error JSON 拆散可绕过逐行判定）、空行派发、event 字段重复后值覆盖、event:error 即失败、chunk 尾孤立 \r 留缓冲待 \r\n 合体（跨 chunk 拆分不提前派发清块）、EOF 残行尾 \r 按行终止剥离；data 一律 parse 不设字面锚快筛（三审必修：Unicode 转义键 `\u0065rror` 可绕过字面锚 `"error":`，parse 才是真值口径；行首 BOM 逐行剥离）；字节保真（chunk 原样转发，行缓冲仅旁路）；图纸裁决四必修项落地——EOF 冲刷（无换行尾 error 帧不漏检）、先检后转（同 chunk error+[DONE] 不先透传让 SDK 消费出终局）、终态幂等（done/error/cancel 三路统一，晚到 enqueue 包裹不崩进程）、单行封顶 1M 字符 fail-closed（二轮终审后定型：拆行后对完整行与无换行残段同限——大 chunk 多短行不误杀，超限=畸形流可藏 error 帧，静默停检=检测绕过面；超限即 release + 记 `action:"sse_guard_line_limit"` + 可重试错终止；拆行覆盖 CR/LF/CRLF 三种 SSE 行终止，CR-only 流不退化为 EOF 兜底；另补 event: error 事件判定、cancel 竞态 await 后复查 finished、EOF 解码器冲刷、url 落事件去 query 脱敏）；命中即 controller.error(APICallError{200,isRetryable:true})——SDK 包装路径实测 `AI_APICallError statusCode:200 isRetryable:true`（isStreamBreakError→rewrap 链路接管），Kilo 会话级重试与断流同语义；code/type 只作分类记 failover-events（`action:"sse_error_frame"`，无 message 原文防回显泄漏）。**重试不按 code 分流**（限流/内容策略一律可重试）：守卫层无法把 isRetryable 决策传过 SDK 的 200 包装层，内容策略 error 帧罕见且整条重跑无副作用——链路约束下的取舍，分类字段供事后统计。**SSE 注释行心跳核销不落地**（arch.abort_mitigation_plan ①：进程内 provider 的守卫注入点在 socket 之后，无下游字节层空闲判定器——undici bodyTimeout 作用于 socket 层、chunkTimeout 看门狗在 part 层且 SDK 忽略注释行不产 part，无真实防护对象；防隧道掐上游连接需 TCP keepalive/端点轮换，属 arch.multi_endpoint_rotation_design 独立改造）。**门禁三项不翻硬**（上批评估「可补齐」项，本批明确取舍）：「completed 无执行痕迹」保持警告回注（硬拦误报面 = 关键词启发式 + 委派场景 bash 落在子会话不落本会话痕迹）；「全部 cancelled / 无清单」保持出口一次性注入（quality-gate 无阻断会话结束能力）；「exit 契约失效」保持 fail-open（Kilo 版本行为不受控）——三者共同遵从 quality-gate 头注释「宁可漏报不误报」哲学，翻硬的误杀面大于收益。测试：`provider/hx-failover/test-sse-guard.mjs` 37 用例全 PASS（三审补强：转义键、多行 data 聚合、事件字段重复 last-wins、EOF 未终结多行；四~六审补强：CRLF 恰跨 chunk 拆分不截断事件块、尾 \r 接非 \n 按 CR 单独终止、EOF 剥尾 \r、挂起 \r 取消、残段限长对尾 \r 容忍、共享正则跨流隔离、LIMIT/LIMIT+1 边界）（error 帧终止、同 chunk 先检后转、EOF 冲刷、CRLF、跨 chunk 分帧、内嵌零误报、字节保真、守卫×gate 组合、事件落账与脱敏、false/`{enabled:false}` 关闭回透传基线、charset 变体仍激活、无换行超限残段 fail-closed、大 chunk 多短行不误杀、`"error" :` 空白锚形态、CR-only 行终止、event: error 事件、行首 BOM、UTF-8 多字节跨 chunk 检测+保真、中途 cancel 竞态、非流式 200+JSON error 抛可重试契约锁定〔SDK zod 校验失败路径，防升级漂移，无假成功〕）；既有回归 test-failover 91 / test-reasoning-gate 40 / test-compaction-effort 23 全绿；构建指纹嵌入（`node build.mjs` 需 Node≥22，本机 PATH node 14 会报 path undefined）。**残余**：①普通回合 `finish_reason=length` 内容截断在主链路按正常流透传（SDK 透传 finishReason 给上层，与 hx-client 探测链路的截断分类不同口径——探测结果不能是半截、会话流截断是产品决策，reasoningGate 缺口 A 只救「正文为空」的病态 length）；②data 载荷 parse 失败忽略（非法 JSON 跳过，对齐 hx-client；error JSON 本身畸形时与 hx-client 同口径不可识别）。

已固化的口径：
- **MCP 默认全关**（playwright/context7/gitnexus）：用时 `/mcps` 现开；未索引项目 gitnexus 无用，别为"改代码查 impact"常开。INSTRUCTIONS.md 已配套改为条件表述。
- **remote_control 默认关闭**（2026-09-20）：常驻云端中继连接是会话事件转发通道，属「快→慢」同期嫌疑项；不用手机端盯任务就关，需要时 `/remote` 临时开。
- **安全网不省**：snapshot / formatter 保持 true（曾关，撤回只剩"撤对话不撤文件"、代码风格漂移——质量换速度不值）。
- **超时**：`options.timeout` 480s 仅作 MoA/dual_review 分析调用总上限（主模型循环**不消费**该键——DB 实证 27 例 >120s step-finish 正常完成，2026-09-21；300s→480s 2026-09-29：kimi-k2.6 聚合器 ask_fail timeout_total elapsedMs=300044 整段审查丢失，420~480s 裁决区间取上限）；主链路靠 chunkTimeout 空闲看门狗（60s→90s→180s，2026-09-23 误杀专项：thinking 模型静默思考期不发 SSE，180s 覆盖 p95+ 合法思考）。
- **DB 膨胀**：event 表是流式 delta 逐行事件溯源，现由每日自动维护跑 `./db-maintain.sh`（登录自启 + 12:30/12:45 计划任务，`DbEveryDays=1`；event 每日无条件清空，`message`/`session` 保留 30 天），不必再手工每两周跑（2026-09-14→15 一天即回涨 3GB）。
- **「Failed to execute statement / UnknownError」根因**：Kilo 的 sqlite 连接固定 `PRAGMA busy_timeout = 5000`（二进制内实测），写语句 5s 拿不到锁即失败；Drizzle 把底层 `SqliteError` 包装成这句固定文案，真实 cause 被吞、UI 只显示 UnknownError。触发场景主要是**维护期间并发写**（旧版 db-maintain 在 Kilo 活着时跑单条大 DELETE + VACUUM）。当前脚本对策：删除分批（`--batch` / `--batch-msg` / `--batch-part`，统一 rowid 分批）+ 相关 NOT EXISTS 回收孤儿子表 + 有写者时拒绝 VACUUM（`--force` 可越权）或 `--no-vacuum`。
   代价口径：`kilo db` 每次调用约 2s 冷启动开销，故批次行数要按「锁时长 × 调用次数」权衡（3GB 事件量按默认 2 万行/批约 38 批；5 万行/批实测单批 8-15s 已超 Kilo 5s busy_timeout，故 2026-10-26 下调为 2 万）。
- **log 膨胀根因**：CLI 默认 INFO 级把每条 bash 权限评估写进 opencode.log（单日 291MB）。治本：启动 Kilo 的环境里设 `KILO_LOG_LEVEL=WARN`（7.6.2 实测识别；WARN 保住告警信号、滤掉 INFO 噪声）。⚠️ 两个坑：
  - 只认环境变量，`kilo.json` 的 `logLevel` 键实测**无效**（1/3~2/3 概率仍写 INFO），别改成配置方案；
  - 环境变量对**已在运行的 VS Code 进程不生效**（进程继承的是启动时的旧 env），设置后必须重启 VS Code 才看到日志降级——主机已设用户级 `KILO_LOG_LEVEL=WARN`，旧 VS Code 进程的活日志仍是 INFO 属预期。
- **「未完成前已达到响应限制」根因**（2026-09-15 DB 实证 80 例）：上游网关返回 `finish_reason=length` → Kilo 记 `finishReason="length"` → UI 显示该提示。两类：真撞输出上限（output 恰好 32000，网关真实上限**是 32000 而非 catalog 声明的 32768**，已全部对齐为 32000）；早截断（output <5k，网关侧零星问题——各模型常规处理 180-200k+ 总量时正常 stop，证明 context 200k 没有高估，**勿因早截断下调 context**，否则无谓增加压缩频率）。早截断无法配置侧根治，发生后需手动继续轮次。
- **思考档位**：agent 级 variant 保持默认（不设），需要深推理时在模型选择器手动切——high/max 每轮工具调用先深度思考，多轮累积延迟明显。

## 磁盘垃圾与维护（2026-09-15 专项）

**内置清理只管两处**（7.6.2 二进制内实测）：
- `tool-output-cleanup`：只删 `~/.local/share/kilo/tool-output/tool_*`，保留 7 天、每小时一次（`KILO_DISABLE_PRUNE` 可关）；
- `remote-attachments`：会话关闭时删该会话的抓取暂存目录。

**除此之外没有任何回收**：Kilo 把子进程的 `TMP/TMPDIR` 指向 `$TEMP/kilo`（`kilo debug paths` 的 `tmp`），agent 在里面写的脚本/测试库、`install` 每次下发产生的配置备份、`kilo.db` 事件流水，都无人清理。实测 `%TEMP%` 下 `kilo*` 累计 **2.5GB**（含一份 1.33GB 的 `kilo.db` 沙箱副本）。`storage`(200MB)/`snapshot`/`cache` 也未见保留策略。

手动入口（都不需要管理员；bash 块在 Git Bash 运行，Windows 日常建议直接用下面 PowerShell 包装）:

```bash
./cleanup.sh              # 预览：临时目录 + 配置备份的可删清单与体积
./cleanup.sh --run        # 实删（临时兄弟项留 3 天、$TEMP/kilo 内部留 7 天、配置备份留最近 2 个）
./cleanup.sh --status     # 只打印各处占用
./db-maintain.sh --status # DB 体检（只读）
```

自动入口（二选一）：

```powershell
# A. 免管理员：登录自启 + 到期判断（清理 >1 天、DB 瘦身 >1 天）
.\scripts\kilo-maintenance.ps1 -InstallStartup
#   ⚠️ 快捷方式用绝对路径指向本仓库，脚本靠固定路径生效 —— 仓库被移动/重命名/删除后自启失效，需重新 -InstallStartup
#   （2026-09-27 事故：仓库由 kilo_config 改名 kilo-runtime 后快捷方式仍指旧路径，自启静默失败 11 天；
#    现 -InstallStartup 会回读校验目标存在，-Status 也会把「文件在但目标不存在」显式标为失效，install.ps1 下发后自动自愈）

# B. 需管理员：系统计划任务（触发器=登录时 + 每日 12:30/12:45；12:30 -CleanupOnly、12:45 -RunOnce，StartWhenAvailable 补跑）
.\scripts\kilo-maintenance.ps1 -Register

.\scripts\kilo-maintenance.ps1 -Status      # 看到期时间/任务状态/最近日志
.\scripts\kilo-maintenance.ps1 -RunOnce     # 立即执行一次
.\scripts\kilo-maintenance.ps1 -AutoIfDue   # 按到期规则执行（自启调用的就是它）
```

**event 表是无条件清空的**：`db-maintain.sh` 对 `event`（纯事件溯源流水，`--days` 对它无效）一律 `DELETE` 全表并顺带清空 `event_sequence`；`--days` 只作用于 `message`/`session` 的时间窗，`part`/`todo`/`kilo_board*`/`session_*` 子表按「父记录已不存在」的孤儿判定无条件回收（它们没有独立时间语义）。这符合设计——已结束会话的内容不依赖 event 重放。2026-10-26 补：`kilo db` CLI 连接不开外键，删 `message`/`session` 不级联子表，孤儿必须显式清理；event 是唯一持续高并发写入的表，活跃使用时「删一批又来一批」属常态——待删行数不再下降时只停止本表并留待下轮，不判整轮失败（否则每日维护在活跃使用时恒 exit 1、`state.json` 不更新），查询/删除真出错仍判失败。

**snapshot 目录级回收（2026-10-07 三次体检）**：`snapshot/<project-sha>/<snapshot-sha>/` 是 Kilo 为每个项目维护的影子 git 对象库，**永不自回收**（实测 423MB / 14 个项目）。`storage-maintain.mjs` 新增 `PRUNE_DIRS`：按**顶层目录 mtime** 整份删除（只删「≤2 层内出现 `objects/`/`.git/`」且目录 mtime 超保留窗的目录，不跟随 symlink、不碰活跃库）——逐文件删会在一个 git 库里制造半残对象，故必须目录级。`--keep-snapshots` 仍可整体跳过。

**storage-maintain 集成（2026-10-07 二次体检，2026-10-08 补 session_share）**：`db-maintain.sh` 在 WAL checkpoint 后自动调 `node scripts/storage-maintain.mjs --run --days 30`（不带 `--keep-snapshots`——snapshot 目录级回收随此调用生效），覆盖 DB 之外的增长项——`storage/session_diff`（已删会话的孤儿 diff，实测 2,685 个/192MB）、`log`、`tsc-cache`、`storage/session_share`（60 天独立窗），外加 **tool-output 失控看门狗**（单文件 >256MB 且 mtime 闲置 >60min 才删；正被写入的文件 mtime 持续更新天然落在宽限内；删除写 `storage-maintain-audit.log` 审计；`--bigfile-bytes 0` 可禁用）。背景：2026-10-03 事故——`node -e` 死循环把单条工具输出灌到 1.35GB，内置 hourly 清理只删 7 天外文件对活跃失控文件无防线；单文件大小上限属二进制行为无法配置，看门狗是配置层唯一防线。storage-maintain 失败不中断已完成的 DB 清理，但会写 `lastResult=failed` 并使本轮最终退出 1，避免持续失败被心跳判健康。

安全边界：`cleanup.sh` 绝不删 `$TEMP/kilo` 本身（Kilo 运行时还在往里写），也绝不碰 `~/.local/share/kilo`（会话/记忆/凭证）与 `~/.config/kilo`（配置本体）；判定只看 mtime 且逐条打印。
**VACUUM 已按阈值自动化（2026-10-07 改）**：`db-maintain.sh` 自带门槛——「空闲页占比 ≥ `VACUUM_MIN_PCT`（默认 25%）且当前无 kilo 写者」才执行 VACUUM，否则自动跳过；`--no-vacuum` 可显式关闭，`--force` 可强制。背景：此前自动化无条件只跑 `--no-vacuum`，**文件永不缩**——实测 7.34GB 文件里 5.4GB（74%）是历史 DELETE 留下的 freelist 空洞（扫描变慢 + 白占盘），一次阈值触发即回收为 1.49GB（约 150s）。更早还有第二层停摆：原实现在检测到写者时 `exit 1` **中止整个脚本**，而 `kilo.exe` 常驻（后台进程 runner）使 writers 恒 >0 —— DELETE 清理与 WAL checkpoint **自 2026-09-27 起从未执行过**（`state.json` 的 `lastDb` 为证）。现改为**降级跳过 VACUUM、继续做完 DELETE + checkpoint**。自动化入口：登录自启 `-AutoIfDue`（清理 >1 天、DB >1 天）已装；系统计划任务已由管理员 `-Register` 注册（每日 12:30 清理、12:45 清理+DB，`StartWhenAvailable` 补跑）。**`--status` 会显示「可回收: X GB 空闲页 / Y GB 有效页（空闲占比 Z%）」并给出「维护建议」行**（2026-09-27 加：`--no-vacuum` 只 DELETE 不缩文件，不显示这一行会让人误以为瘦身没生效；2026-10-07 阈值化后改为有效页+占比+当前是否值得 VACUUM 的建议）。
维护日志落在 `~/.local/state/kilo/maintenance/*.log`，自身保留最近 14 份；到期状态记在 `state.json`（`cleanup.sh` 无状态，到期判断由包装脚本负责）。

**多模型审查席换型与约束加固（2026-12-11，用户点名 glm-5.4 / minimax-m4 审查并补齐）**：实弹探测（`probe-models.mjs` / `--vision` / `probe-vision-text.mjs`）：minimax-m4@high ALIVE 3.6s、四档可路由、VISION-OK 且真实文本 OCR 读出 `KILO-7391`（5.9s）；glm-5.4@high ALIVE 4.7s、四档可路由，但纯红图误答「粉色」→ 显式登记 text-only、`attachment:false`，不得进任何收图岗位；kimi-k2.6 已不在网关，注册表条目移除。**换型（全部改 SSOT 再下发）**：①moa `references=[minimax-m4, glm-5.4]`、`reference_effort=high`、`aggregator=kimi-k3.1-pro@high`、`aggregator_fallbacks=[deepseek-1017]`，`perspectives` 显式两条（正确性与可行性 / 风险边界与替代简化）与两参考席一一对应；②dual_review positive=minimax-m4 / negative=glm-5.4 / aggregator=kimi-k3.1-pro / boundary=glm-5.3-flash，各席 `effort=high`，fallback 均为 `[deepseek-1017]`，唯负席为 `[minimax-m3.1-flash, deepseek-1017]`——负席首选为纯文本、带图时恒被跳过，首个视觉候选即事实上的主席，故不落作者模型（与正席同为 minimax 族但非同一模型，带图审查仍标「降级复核」，不宣称完全独立异源）；末位候选的接管范围见下方 2026-12-11 终审条目（让位规则，含慢挂场景）；③两次实测聚合超时（moa 120s、dual 147s）→ `aggregator_reserve_ms` 120s→180s（取上限；最坏 480s 扇出 + 180s 预留 + 90s 保底 = 750s；改前为 480s+120s+90s=690s，本次 +60s——原记「不变」有误，已在此更正）；④路由引用约束 ≤5→≤6（集合 6：deepseek-1017 / kimi-k3.1-pro / minimax-m3.1-flash / glm-5.3-flash / minimax-m4 / glm-5.4）。**约束加固**：`audit-config` 新增 R9e2（四席互异）/ R9h（单点 fallback 不撞其他主席或参考席）/ R9i（关键席显式 effort 且已注册）/ R9j（多视角与参考席一一对应），R9d 改 ≤6，共 33 项；`test-vision-routing` 新增「盲席去重后视觉 fallback ≥2 且首个不落主执行模型」；`test-hx-client-multimodal` 新增盲席双跳故障注入（首个视觉候选 404 → 末位候选接管；首跳慢挂吃满墙钟 → 末位候选无预算，钉死既定取舍）；`dual-review.ts` `sameSourceLine` 支持任意两席（含 boundary）同源标注，视觉跳过明细不再重复席位前缀。**图片包含校验**（层 3 自动审查必修项「工作区外图片可被读取并外发」；图纸先审裁决有条件通过，必修的 TOCTOU 表述已按裁决改为声明残余）：`dual_review` 为 permission=allow，此前任意绝对路径的图片都会被读入并随审查发往网关；现只允许会话工作区与 Kilo 临时目录（宿主在工作区外唯一预批的位置），两步校验——①词法包含：越界路径不触碰文件系统即拒绝（不成为工作区外文件的存在性探针；`..shot.png` 类文件名不误拒）；②`realpath` 规范包含：符号链接/目录联接逃逸拒绝，与根的 realpath 逐字符比较不折叠大小写。`test-hx-client-multimodal` 新增越界（绝对 / 不存在 / `../` 相对）、Kilo 临时目录放行、链接逃逸、`..` 前缀与混传 4 项。**验证**：`audit-config` 33/33、`test-dual-review-budget` 69/69、`test-vision-routing` 18/18、`test-hx-client-multimodal` 31/31（含 6 个变异体全部被对应用例抓住）、`test-quality-gate` 451/451；部署副本（`~/.config/kilo/plugin/dual-review.ts` 打包）离线证明：越界 / 不存在 / 联接逃逸 3 例在发请求前被拒，临时目录与工作区内 2 例通过校验；全量 `run-all-tests` 23/24，`test-db-maintain` 在本机超时（600s，与本次改动无关，未重试）；`install.ps1` 下发内容差异 0；`kilo.exe debug config` exit 0；端到端 `kilo run -m openllamas/minimax-m4` 读 red.png →「红色」（20s）；minimax-m3.1-flash 真实 OCR `KILO-7391`（14.4s）；实弹 moa（m4 + glm-5.4 → kimi）67.3s 无 fallback；实弹带图 dual 四席到位（反向由 minimax-m3.1-flash 收图并标注「视觉路由」「降级复核」）。**残余**：①盲席末位候选只覆盖首跳快速失败（连接错误或确定性 4xx/5xx 即抛）路径；首跳挂死或慢流会经重试吃满 480s 墙钟（空闲看门狗 180s 属可重试超时），末位候选无预算——正/反席不启用聚合保底窗是 2026-10-27 的既定取舍（离线测试钉死），是否为盲席预留待定；②M4 复杂任务质量缺 p50/p95 基准；③多席同时故障仍可能共用应急席（运行期标「降级复核」）；④图片包含校验的已知不覆盖：realpath 与读取之间祖先目录被本地并发替换（TOCTOU，不承诺阻断已具备本机写权限者）；硬链接无法识别；调用方自行经 bash/node 读文件再拼 data URI 属 bash 权限面；大小写不一致的路径写法（macOS）与 `\\?\` 设备路径写法会被拒（fail-closed）；叶子符号链接用例在无创建权限的机器（本机 EPERM）显式跳过。**回滚**：单变量改模板对应席 + 下发；阈值：minimax-m4 / glm-5.4 连续 2 日 404/400 或降级率 >30% 回退该席。

**多模型视角互补增强（2026-11-23，用户「充分利用不同模型视角互相补齐，输出质量极高、无死角」）**：在既有「异源三席 + 聚合硬预留」之上补三块视角盲区，全部缺省零行为变化、可一键关。①**moa 视角分工**（`plugin/moa.ts`）：`diversify:true`（模板缺省）时各参考席领不同分析视角——内置三条 `DEFAULT_LENSES`（正确性与可行性 / 风险与边界 / 替代与简化），`perspectives:[]` 非空时替代（过滤空串 / trim / 去重 / 单条 `LENS_CHAR_LIMIT=300` 截断）；视角数 < 席数循环复用并在输出标「视角复用：N 席/M 视角」；`diversify:false` 或单参考席 → 各席同题（旧行为逐字节一致，single 钉扎天然单席）。聚合 prompt 升级「## 共识 / ## 分歧（保留双方立场与依据）/ ## 视角独有发现 / ## 最终结论」，参考节带「（视角：…）」——防多模型同问同答的伪冗余，分歧不被强行抹平。②**dual_review 覆盖矩阵 + 证据锚定 + 可选 boundary 第三席**（`plugin/dual-review.ts`，`REVIEWER_VERSION` dr-2026-11-17.2→dr-2026-11-23.1）：正向席对「用户原话 / 验收清单」锚点逐条「覆盖对照」（已覆盖/部分/缺失/不可判定 + 一句依据，篇幅不足把剩余条目标不可判定、禁止静默漏项）；反向席每条须【严重度】【位置或依据】【修复建议】、依据指到 diff/原句、截断处标「不可判定（素材截断）」不臆造；裁决席新增「## 对质与覆盖」段（分歧据证据裁决、必须修复项须证据锚定否则剔除、覆盖对照未列项按不可判定不得因缺席推定覆盖）。**可选第三视角席** `dual_review.boundary`（边界/极端输入、安全/不可逆、回归/兼容 lens）：缺省启用 `glm-5.3-flash`（与主执行 deepseek 不同模、避免作者自审；与 glm-5.3 红队同族，不宣称第四族独立；已属 ≤5 引用集）；置空串=关闭（回退 3 次调用）；非空=并行附加席，尽力而为——独立短死线 `boundary_timeout_ms`（缺省 120000，钳制 [1s, 扇出预算]）、失败/超时不短路正反裁决、缺席显式标注；single 钉扎强制关闭并标注；带图时按 modalities 过滤盲席；`boundary_fallbacks`/`boundary_effort` 可配，per-call `boundary_model` 覆盖。③**quality-gate 盲区清单**（`plugin/quality-gate.ts` `reviewSubject`）：改动未（完整）入素材的文件显式列出（diff 20K 截断处之后 / 超 100 文件上限 / 新文件全文超 4000 截断），插在素材头部（parts[1]）保证不被 24K 总截断吃掉，审查者对缺席文件只能标「不可判定」；无盲区时不插入（默认输出逐字节一致）。**配置**：`kilo.json.tmpl` moa 增 `diversify:true`/`perspectives:[]`，dual_review 增 `boundary:"glm-5.3-flash"`/`boundary_fallbacks:["minimax-m3.1-flash"]`/`boundary_effort:"high"`/`boundary_timeout_ms:120000`；`audit-config.mjs` refs/union 纳入 boundary、新增 R9e（非空须注册），引用 ≤5 约束把 boundary 计入。**预算口径**：缺省 3 次调用不变；boundary 启用首选全成功=4，最坏=四席各自 Σ(1+len(fallbacks))；boundary 受独立短死线且失败不短路，总墙钟上界不变（480s 扇出+180s 预留+90s 保底=750s，quality-gate 等 780s）。**图纸先审裁决（dual_review：deepseek-1017 正向 × glm-5.3 红队 × kimi-k3.1-pro 裁决，三族均非主执行 qwen）「有条件通过」+6 必修项 → 解决映射**：①空 lens 回退/去重/复用/席数 → `lensesOf` 空数组===DEFAULT_LENSES、过滤去重截断、视角<席数循环复用+标注、diversify:false/单席→null；②覆盖逐项保底/不足标不可判定/禁漏项 → POSITIVE 覆盖对照+AGGREGATE 未列项按不可判定+quality-gate 盲区清单；③boundary 对质/证据/采纳/降级 → AGGREGATE 独立围栏(tag.b)与正反同权对质、独有发现须证据锚定、缺失仅据正反、失败缺席标注/fallback 降级复核；④重算最坏调用数与 750s 上界+预算断言 → 上述预算口径+test-dual-review-budget 调用数断言(off=3/on=4/fallback=5)；⑤boundary 独立短超时不拖延正反 → boundary_timeout_ms 子死线 min(wallDeadline,now+bt)、askWithDeadline 到点 abort、挂死 1s 收口测试<8s；⑥新段固定位置不插解析段之间+边界用例 → AGGREGATE 段序 裁决/必须修复项/建议改进项/对质与覆盖/依据（新段只在必须修复项后，parseReviewVerdict 只认前两段）+test-quality-gate 新段序兼容 3 例。**验证**：test-dual-review-budget 62/0（+16 boundary/指纹/prompt 协议断言）、test-quality-gate 440/0（+盲区清单/新段序）、moa 视角分工 19 断言含于 62；运行环境须 Node 22（`C:\Users\hzhb\AppData\Local\hermes\node\node.exe`，PATH 默认 node v14 缺全局 AbortController/fetch 会致上游 mock 全失败，非改动引入）。

**聚合席预算隔离（2026-11-23，P0 事故修复）**：2026-11-23 一次 moa 实测：参考席烧满 480s 配置墙钟后，kimi-k3.1-pro 聚合席只剩既有 90s 保底窗（`AGG_MIN_BUDGET_MS`，fallback-only），超时后 deepseek-1017 兜底、总挂钟 615.5s 且聚合质量受损；同日发现部署副本路由仍停在 2026-10-30 旧档（minimax/glm-5.3-flash，verify=glm-5.3-flash）。修复（diff +262/−38，6 文件）：①`lib/hx-client.ts` 新增 `DEFAULT_AGG_RESERVE_MS=120s` / `MAX_AGG_RESERVE_MS=180s` / `aggReserveOf(options,totalMs)`（非法/0 回退 120s，clamp `[0, min(180s, total)]`；显式 0 视为未配置、不提供「关闭预留」语义，防止静默回退事故行为）；②`plugin/moa.ts`/`plugin/dual-review.ts` 聚合 deadline 改 `max(wallDeadline, now+reserveMs)`，配置真源各自在 `provider.openllamas.options.moa|dual_review.aggregator_reserve_ms`（模板缺省 120000；实现初期曾误读根 cfg.options——moa 集成反向对照证明该错误会假绿后修正，故该对照是配置层级测试非可省项）；③`plugin/quality-gate.ts` 两处在途审查等待 600s→780s；④`scripts/test-dual-review-budget.mjs` +9 例（`aggReserveOf` 纯函数 5 例 + moa/dual 各一对正反对照：reserve=1500 出结论 / reserve=500 abort 且「聚合失败」，同时复现旧 90s 行为）。**预算口径**：最坏 = 480s 扇出 + 180s 预留 + 90s fallback 保底 = 750s；外层盘点：仓库内 `runDualReview` 调用方仅 quality-gate（before 780s / 交付节点 780s / `REVIEW_INFLIGHT_TTL_MS` 900s 看门狗，全部 ≥750s+余量），无 CI，run-all-tests 600s 为测试器上限，模型工具调用层实证容忍 ≥615.5s（事故全程跑完）——615–750s 区间无已知仓库侧截断（残余：扩展侧若引入硬超时需复核此清单）。已声明边界：dual 任一扇出路彻底失败仍按既有语义短路「一路审查失败，无法裁决」（裁决需要双方视角），预留只在两路均成功但近耗尽时生效，单路失败由失败阶梯收口；`KILO_AGG_FLOOR_MS` 保留 isFinite&>0 守卫（红队提出 NaN 击穿夹取，复核代码已有守卫）。**审计裁决（dual_review：qwen4-max 正向 × glm-5.3 红队 × kimi-k3.1-pro 裁决）有条件通过**：必修①「moa 集成正反对照」经核实已存在（裁决依据摘要文本误判，测试文件实证 4 处用例）；必修②「外层截断盘点」以上述清单入档收口。**验证**：test-dual-review-budget 33/0、test-quality-gate 425/0、test-plugin-contract 56/56；run-all-tests 18/19（唯一失败 test-db-maintain 为环境性——spawnSync `cygpath` 不在 pwsh PATH，该脚本属 Git Bash coreutils 口径，`C:\Program Files\Git\usr\bin\cygpath.exe` 在位、与本次改动无关）；下发链：部署副本经 `kilo.backup-20261123-102935.zip` 自动备份后同步至当前 SSOT（渲染语义 diff 0 处、部署 5 文件字节与仓库一致、复跑 install 幂等 0 写入），`audit-config.mjs` 25/25 全绿（R8/R12/R13/R13b/R15 漂移项全部清零）；运行时钉选 `~/.local/state/kilo/model.json` / `vscode-model.json` 重置为模板路由（code/plan/general/compaction=deepseek-1017、explore/orchestrator=minimax、verify=qwen4-max、preferred=deepseek@high，audit R15 断言覆盖）。**回滚**：模板删两处 `aggregator_reserve_ms` + 代码聚合 deadline 回 `AGG_MIN_BUDGET_MS` + quality-gate 780s 回 600s 同批下发；或临时把模板值设小（下限同 90s 保底行为，无显式关闭项）。

**审查链让位与会话执行模型同模标注（2026-12-11 终审，用户「再次检查查漏补缺」）**：终审证据包（dual_review）「有条件通过」三项必修落地。①双审正/反席与 moa 参考席新增非末位候选让位：`yieldDeadlineOf`（两插件同公式、离线逐点比对防漂移）片长 `min(90s, 窗口/4)`，非末位候选截止 `min(席位截止, max(起点+窗口/2, 席位截止−身后可用候选数×片长))`，≤0 直接记「让位」；快速失败立即续试、健康路径零额外请求、总墙钟上界不变；已接受取舍：超让位点才返回的慢候选被中止、其部分流弃用，由后续候选重做（多付一次调用）。裁决席不用让位（armFloor 一次 90s 保底窗），边界席独立短死线。②moa `reference_fallbacks`：仅参考席取自配置时生效（显式 `references`/single 钉扎为精确指定，不套 fallback），缺省=空列表旧行为；每席独立链、共享扇出墙钟；整链失败只记该席失败，其余席照常聚合；输出标「降级视角」「同源视角」。③会话执行模型同模标注（原称作者模型自审）：quality-gate 从会话最近一条 user/assistant 消息取 `modelID`（`lib/session-model.latestModelIdOf`，取不到不标注、不回退配置），经 `main_model` 传入手动/自动审查；任一席位实际落到该模型时输出「会话执行模型同模（作者自审）：…（该席结论不构成独立异源意见）」，不降权、不改裁决段与门禁计数；moa 不做同模标注。**单路失败语义保留**：全链失败输出「一路审查失败，无法裁决」且无裁决段 → quality-gate 判 inconclusive 走失败阶梯，不做单路裁决。**证据包 v2 复审（同配置四席）「有条件通过」+3 必修，已关闭**：①让位后尾段候选全败会静默丢席 → 尾段全败且席位窗口仍有余额时，用剩余预算对被让位候选回试一次（不新增墙钟），回试仍失败在错误里标「让位回试失败」显式收口；资格只给「到点被中止者」——以「本次调用 tag 前缀」判定到期（`deadlineHitOf(e, tag)=Error.message.startsWith(tag+" 墙钟预算")`，出处 lib/hx-client.ts 1030/1052；tag 每次调用生成 CSPRNG 12 位 nonce，仅本地计时/错误文案、不进入请求体/请求头/query（全路径对称断言+query/header/body 三通道本地 nonce 控制），上游回显模型名也构造不出完整 tag，并发同 model 不碰撞；不取 catch 时刻墙钟，规避 catch 延迟/时钟跳变竞态；dual/moa 实现同源断言）；②`armFloor` 末位在途超时后循环已结束、保底窗未用 → 循环后对「末位确实到点超时」显式补一次 90s 保底窗回试末位（dual 与 moa 聚合同口径）；回试与保底共享 `extraUsed`，每席额外请求硬上限 +1，两开关按席互斥（调用点静态断言）；③标注来源/命名 → 改称「会话执行模型同模（作者自审）」，明确与 `lib/session-model.latestModelIdOf` 同源、`main_model` 只影响标注不参与排席，single 仅当运行时模型与钉扎模型归一化后非空且相等才带 `main_model`（不一致/取不到/归一化为空都不猜），新增换模/空模型/会话封装同源/排席不变/慢 404 边界/到期标识固定测试。**验证**：test-hx-client-multimodal 34/34、test-dual-review-budget 99/99、test-quality-gate 453/453、test-plugin-contract 56/56、test-vision-routing 18/18、test-audit-config 与 audit-config 33/33、`run-all-tests` 23 passed / 0 failed / 1 skipped（`KILO_TEST_SKIP=test-db-maintain` 显式打印 SKIP 并计入分母，环境性挂死不静默删除）；`install.ps1` 下发、`-Check` 内容漂移 0（多余项仅他会话 `.bak-*`）、`kilo.exe debug config` exit 0；**部署副本字节回放 2/2**（直接 bundle `~/.config/kilo/plugin/dual-review.ts` 回放「让位回试成功」「快速 404 不获资格」）。**v12/v13 复审补充加固**：`decodeLoose` 改手工按字节解码 + `TextDecoder{fatal:false}`（合法 `%` 序列但非法 UTF-8 如 `%ED%A0%80`/`%C0%AF` 不漏检不抛错），不动点迭代上限 8 轮（测试覆盖六重编码）；`jsonText` 用祖先栈判环（共享引用不误判）+ BigInt 转串 + 逐属性 try/catch；控制样本改为本地随机 nonce 注册、按 nonce 排除（伪造 `x-control-id` 不被排除）；`markDeadline` 对 Error 实例原位打 `code` 保留原 stack、冻结实例转包装不抛 TypeError、非 Error 不误标；`normalizeModelPin` 拒绝序列化哨兵 `"null"/"undefined"/"none"`（trim+大小写不敏感），双审 per-call 覆盖同口径，避免向上游请求名为 null 的模型（实测 `NO_ROUTE_CANDIDATE`）。**证据工具入仓**：`scripts/audit-deploy-hashes.mjs`（摘要规范=对「源相对路径 空格 小写SHA256」行字典序排序后以 `\n` 连接再 SHA256；`--strict` 非预期差异退出 1）、`scripts/replay-deployed.mjs`；实测 `mismatches=0 rendered=1`、`combined-digest=aa73e8cfd7055d8ec0187e7106b500cd34dd27ae8b6380bce6b3f5604508869b`、回放 2/2；install「差异/写入 2」经安装前备份 zip 对账为 `plugin/dual-review.ts` + `lib/session-model.ts`，安装后清单唯一字节差异仅模板渲染。`test-db-maintain` 本机两次实跑被用户中止，按 SKIP 显式豁免，未计为通过。**回滚**：模板删 `moa.reference_fallbacks` + 两插件让位/回试/保底补偿分支回退顺序重试 + 去掉 `main_model` 传递与标注行；审计规则同步回退。**残余（已声明）**：回试只覆盖最近一个到点候选（更早者不回溯）；保底只认末位是否到点（末位快败即不补，属有界取舍）；运行时需重载窗口后新插件才生效（唯一剩余生效项：重载后线上冒烟核对加载版本、截止前 404、截止后超时、回试/保底各触发一次且不叠加、抽查 main_model）。

**审查链第二轮查漏补缺（2026-12-11，用户再次要求复核遗漏）**：四席图纸复审「有条件通过」定位三项实质遗漏并最小修复。①moa 工具入参此前只做非空字符串过滤，`"null"/"undefined"/"none"` 会成为真实模型名；现复用 `normalizeModelPin` 逐项归一、去空并去重——混合数组仅保留有效模型，空数组/全哨兵与未指定同义并回落配置及 `reference_fallbacks`，有效显式 `references`/`aggregator` 仍是精确覆盖、不套配置 fallback，`openllamas/` 前缀归一，有效 singleModel 绝对优先。②首次调用的 CSPRNG nonce tag 未覆盖四个回试/保底调用点，固定文案无法被 `markDeadline` 识别；现 dual 回试/保底、moa 参考回试/聚合保底全部经 `deadlineTagOf` 生成当次独立 tag，仍只作本地截止判定，不进请求体/头/query，每席共享 `extraUsed`、额外请求上限不变。③让位/回试/同模标注已改变审查语义但 `REVIEWER_VERSION` 未升，可能复用旧裁决；现升为 `dr-2026-12-11.1`，quality-gate 指纹测试锁定新版前缀。moa 无结果缓存，不需另增版本。**行为回归**：预算套件由 99 增至 **108/108**，新增 moa 混合/全哨兵/空数组、aggregator 前缀、singleModel 优先级、dual per-call 哨兵配置回落与 fallback、两插件回试/保底失败随机 nonce，以及「当前完整 nonce 必须标 `WALLCLOCK_DEADLINE`、固定伪造与旧/错误 nonce 不标」正反例；全路径请求泄漏断言同步覆盖新增场景。quality-gate **454/454**、插件契约 **56/56**；全量离线 **23 passed / 0 failed / 1 skipped / 24 total**（`test-db-maintain` 因本机挂死且用户两次中止，继续显式 `KILO_TEST_SKIP`，不计通过）。`install.ps1` 仅写入 dual-review/moa 两插件，配置审计 **33/33**；部署哈希 **33 compared / 0 missing / 0 mismatches / 1 rendered**，combined-digest `621c78d2de3ee0624dd68d72d997cbcc504a5e098bd7d3cbc70cae3828c7536e`；直接 bundle 部署副本回放 **2/2**。最终 dual_review（minimax-m4 × glm-5.4 × glm-5.3-flash → kimi-k3.1-pro）裁决**通过、必须修复项无**。未改 hx-client 或其他会话文件；运行中的扩展仍需重载 VS Code 窗口才会加载新插件，部署回放不代表热加载。

**审查链第三轮：取消作者 fallback、换掉慢席与图片负席异源（2026-12-11，用户要求 glm-5.4 / minimax-m4 多模型查漏补缺）**：双模型审查（glm-5.4 红队 × minimax-m4 正向；聚合席超时，按落盘原文自裁决）定位 P0：审查/moa 的 fallback 坍缩到主执行模型 deepseek-1017（故障路径静默变作者自审）、glm-5.3-flash 慢席兼边界（带图恒缺席）、图片负席与正席同族。实弹探测 qwen3.8-flash@high 文本 ALIVE 3.9s、视觉 VISION-OK 3.1s，kimi-k3.1-pro@high ALIVE 6.8s，glm-5.4@high 3.5s，minimax-m4@high 2.3s；qwen4-max 仍 404 不可用。**配置（全部改 SSOT 后下发）**：①failover 链 `[deepseek-1017, minimax-m3.1-flash, glm-5.3-flash]` → `[deepseek-1017, minimax-m3.1-flash, qwen3.8-flash]`（glm-5.3-flash 用户实测慢，撤出全部路由，注册表保留手选）；②moa `reference_fallbacks`/`aggregator_fallbacks` deepseek-1017 → `[qwen3.8-flash]`；③dual_review 正/反/裁决 fallback 全部撤出 deepseek-1017（正/裁 `[minimax-m3.1-flash]`，反 `[qwen3.8-flash]`），boundary `glm-5.3-flash` → `qwen3.8-flash`，boundary fallback `[minimax-m3.1-flash]`；文本任务为正/反/边界/裁决四族（minimax-m4 / glm-5.4 / qwen3.8-flash / kimi-k3.1-pro），带图任务 glm-5.4 恒跳过、负席自动改走 qwen3.8-flash——与边界席同模但核心正/反恢复 minimax vs qwen 异源，输出标「同源复核」，不宣称独立异源。**不变量**：audit-config 新增 R9k（审查/参考席首选与 fallback 均不得落主执行模型）、R9l（boundary 视觉可用）；R9h 增窄例外——仅当反向首选为纯文本时，允许其视觉 fallback 指向 boundary（只发生在带图路径且标同源），其他 fallback 撞席仍红。**测试**：`test-dual-review-budget` 的「聚合 fallback 末位锚定主模型」改为「不含主执行模型」（108/108），`test-vision-routing` 的盲席视觉 fallback ≥2 改为 ≥1 且不含主模型（18/18）；`test-audit-config` 补三类反例夹具——R9k 作者 fallback（正向/moa 聚合落 deepseek 必红）、R9h 例外边界（负席可看图时 fallback 撞 boundary 例外不适用必红）、R9l 纯文本 boundary 必红；`test-quality-gate` 454/454、`test-hx-client-multimodal` 34/34、`test-single-model` 通过、`audit-config` 35/35（R9k/R9l 在列、部署零漂移）；全量离线套件 23 passed / 0 failed / 1 skipped（`test-db-maintain` 环境性显式 SKIP）。**残余**：带图时负席与边界同模（已标注同源）；kimi-k3.1-pro 仍兼 plan/verify/双聚合单点；moa 聚合 180s 预留对 kimi 大输入仍偏紧；审阅素材 12k/50k 截断可能漏审，覆盖缺席由审查席标「不可判定」。本条取代前文 2026-12-11 条目中「boundary=glm-5.3-flash、fallback 含 deepseek-1017」的旧口径。部署经 `install.ps1` 多轮补发（kilo.json、INSTRUCTIONS.md 与上一会话待下发的插件；配置下发完成时 `audit-deploy-hashes --strict` 33 compared / 0 missing / 0 mismatches / 1 rendered，combined-digest `ebcc1b4b9845a1bdf0ca8152f22da622fd2f1c3750da3d6cff0f74247fcd3fb0`）。随后工作区 `plugin/maintenance-heartbeat.ts` 被并发编辑（memoryDir 体量巡检，截至 19:57 仍在迭代，当前源码随全量套件 112/112 绿），部署副本暂落后——该文件属本轮配置工作之外的并行改动，待其编辑落定后由该工作流下发，不追移动目标，不影响本轮的审查/路由配置。运行中的 VS Code 窗口需重载后才执行新路由。

**审查链查漏补缺与预算终态修复（2026-12-22，用户要求再次复核遗漏）**：综合两份只读审计报告，修复确认缺陷并补回归：①硬条款末条改为席位中性措辞（仅裁决席按协议输出「裁决」「必须修复项」段），标题改「各席一致」，消除正/反/边界席串扰；`REVIEWER_VERSION` 升 `dr-2026-12-22.1`，旧协议缓存失效。②新增 `hasRealFixPending`（仅普通 FAIL pending 的具体条目计残余；`fixSectionFull` 保存完整清单，`fixSection` 保留 ≤600 摘要，下轮注入/阻断文案/沉淀读全文），替换 `requireUnreviewedAcceptance`、`settleReviewOutcome`、`settleReviewError`、`reviewSubject`、`review-accepted` 五处把 `review-budget` 状态说明误当必修残余的逻辑；`residualFixupLine` 超长截断显式标注「已截断，原文共 N 字符」。③手动 FAIL 在预算终态下不再只留「预算耗尽」提示：写入当前代码版本的具体 FAIL pending，清除预算终态与旧失败计数，修复后新版本恢复自动重审；未提取到具体条目（缺段/空/「无」「暂无」「N/A」/无具体必修项）时标 `fixIsPlaceholder` 仅阻断当前版本，不注入上轮必修项、不沉淀为真实残余；已有真实 FAIL pending 时保留并合并旧条目（占位新结果不覆盖旧项；新旧清单无法可靠识别多行语境/字符串空白/标识符大小写/小数编号边界时保守完整保留，仅整段完全一致去重，判空才用 trim，比较/合并/存储均保留原文首尾空白，避免跨行否定语境、`"A B"`/`"A  B"`、`Parse`/`parse`、`3.5`/`5` 被误并丢项），降级文案区分占位/具体；占位识别覆盖无需/无须/不用/不需要/没有必须修复项/无需任何修复、编号前缀与多行纯占位等变体；fixSection 摘要截断统一按码点并带「…（已截断）」标记。④`manualBudgetPayloadOf` 不再要求整段以 `{` 开头，支持宿主输出前后缀，但只接受精确 `source:"dual-review.manual-budget"` 对象。⑤文档口径补齐：`INSTRUCTIONS.md` 明确会话/全进程窗口起算点，以及自动复审与手动预算账本恢复边界（手动账本不随代码编辑重置）；`scripts/memory-sync.mjs` 悬空章节引用改为「记忆与复用」；`test-quality-gate` 新增 INSTRUCTIONS 硬约束护栏。**验证**：Hermes Node `22.23.2` 下 `test-quality-gate` 527/527、`test-dual-review-budget` 144/144、`test-hx-client-multimodal` 34/34、`test-plugin-contract` 57/57；全量离线 `26 passed / 0 failed / 1 skipped / 27`（`test-db-maintain` 本次显式跳过：未改维护/存储脚本，单套件耗时约 664s；上一基线 `test-db-maintain` 136/136、全量 27/27 通过）。**非阻断保留**：用户新增 `kimi-k3.2-flash` 手选池声明保持不动、不纳入路由；`scripts/model-score.mjs` 审查指标扩展、外部 skill 描述按需化与宿主续跑提示属既有未实施边界。

**审查链查漏补缺二轮（2026-12-22，双审复核与遗留审计收口）**：①`isPlaceholderFix` 收紧括号尾注为占位白名单（仅允许「本次无必修项」等否定说明，拒绝 `无（但必须修复权限绕过）`/`无（无需修改X模块）` 等真实内容被吞）；`parseReviewVerdict` 空段判定统一复用该函数。②自动审查正常 FAIL 合并既有真实 pending；达上限放行先捕获旧残余再用 `fixSectionFull` 全文（`residualFull`）沉淀/降级账本/反馈，禁用 600 字截断稿。③`settleReviewOutcome` inconclusive 路径在 persist 前与状态写入前补 `reviewStale` 检查，并去掉 `reviewRounds>0` 前置条件：手动 FAIL 已清零轮次时仍沉淀真实前轮残余。④手动预算耗尽终态前调用 `invalidateReviewWork` 防在途结果覆盖；手动 PASS 对同代码版本保留未清真实 FAIL pending（改码/显式接受才解除），手动 FAIL/PASS 均清预算终态与 `reviewBudgetCodeEditV`，PASS 另清 `reviewRounds`。⑤`manualReviewOutcome` 先识别裁决头再解析预算 JSON，`manualBudgetPayloadOf` 拒收裁决头文本，避免裁决正文引用 budget JSON 误触预算终态；新增跨插件 `MANUAL_BUDGET_SOURCE` 常量一致性与裁决引用 JSON 回归。⑥手动工具说明/INSTRUCTIONS/HISTORY 补齐 subject ≥50 字符门禁、窗口数字护栏、预算耗尽作废在途自动审查口径；用例名改「新增长度门禁」。**验证**：Hermes Node `22.23.2` 下 `test-quality-gate` 535/535、`test-dual-review-budget` 144/144、`test-hx-client-multimodal` 34/34、`test-plugin-contract` 57/57、`audit-config` 35/35；全量离线 `26 passed / 0 failed / 1 skipped / 27`，`test-db-maintain` 单独补跑 `136/136`（全量日志跳过理由为显式 `KILO_TEST_SKIP`，同一代码版本已由独立套件覆盖）；`git diff HEAD --check` 无输出；`tsc` 不可用（PATH 与 `node_modules/.bin` 均无），静态类型检查缺位。**复核留痕**：手动 `dual_review` 首轮因仅提供摘要无法裁决（无必修）；补充关键实现后次轮判不通过，报 2 项必修（括号尾注误吞真实项、inconclusive stale 防护位置），均已修复并回归；最终自动交付审查按 quality-gate 节点执行。

**审查链查漏补缺三轮（2026-12-22，预算指纹与占位隔离复核收口）**：①手动预算会话键仅接受字符串 `sessionID`（对象/数字不再 `String()` 并桶，直接 `budget_unavailable` 且不计次）；②预算指纹先全文归一化（空白折叠 + 移除 `\p{Cf}` 不可见格式符），再全文哈希（不采样，避免等长首尾相同而中段不同的对象串桶）；`execute` 入口与 `manualBudgetReserve` 均按**原始入参长度**先拒绝超大 subject（归一化/哈希之前，防「短正文 + 超大尾部空白」绕过），使 O(n) 开销有界，修复「仅空白/零宽字符不同即绕过同对象≤2」及中段采样碰撞；③`manualBudgetPayloadOf` 对任意行首裁决头拒收预算 JSON（含宿主前缀），裁决正文引用预算 JSON 不误触终态；④`PLACEHOLDER_LINE_RE` 补「无问题/暂无问题/没有需要修改/无遗漏/不适用」等否定占位，移除「需要修复/须修改」被可选前缀误判；收紧「暂无/没有 + 修复/修改」须带「必须/新增/具体/任何」限定，`无（没通过）` 判真实项、`无（审查通过）` 仍判占位。**验证**：Hermes Node `22.23.2` 下 `test-quality-gate` 535/535、`test-dual-review-budget` 148/148、`test-hx-client-multimodal` 34/34、`test-plugin-contract` 57/57、`audit-config` 35/35；全量离线 `26 passed / 0 failed / 1 skipped / 27`；`test-db-maintain` 单独补跑 `136/136`；`git diff HEAD --check` 无输出；`tsc` 不可用（PATH 与 `node_modules/.bin` 均无），静态类型检查缺位。**复核留痕**：第三轮手动 `dual_review` 判不通过（2 必修：指纹空白绕过、占位漏判/误判），已修复；定向确认轮再判不通过（2 必修：零宽字符未归一、`暂无修复/没有修复/无（没通过）` 被吞），已修复并回归；交付自动审查再报中段采样碰撞必修，已改为全文哈希+硬上限并回归；各轮均标注反向席与主执行同模（作者自审）、边界席超时缺席，不计完整三族独立交叉验证。**非阻断**：`manualReviewOutcome` 仍只认完整裁决头（前缀日志判 invalid，防伪补审）；`tsc` 缺位；`test-db-maintain` 单独跑。

**审查链查漏补缺四轮（2026-12-22，再次复核遗漏）**：①手动预算指纹从「原始完整 subject」改为「先归一化，再按实际送入席位的 24K 可见正文截断（代理对边界回退）」哈希：24K 之后尾部与截断长度标注不另造对象，堵住同一可见正文换尾第 3 次仍绕过同对象 ≤2 上限；24K 内差异仍区分，仅空白/零宽不同仍判同对象；超大原始入参硬上限仍在归一化/哈希前拒绝。②`residualFixupLine` 改为正文含截断标注总计 ≤600 码点（`clipFixText` 同口径），修复旧实现截 600 再追加标注导致超限。③自动审查达轮次上限放行且必须修复项为空/占位时，不再把「无」当残余回注与沉淀，改为「未提供具体必须修复项，请人工复核裁决输出」明确提示。④占位识别补「暂不需要修复 / 暂无需要修改的项 / 未发现必须修复项 / 无待修复项」，同时保持 `未发现修复方案 / 暂无需要修改的权限校验 / 无待修复方案` 为真实项。`INSTRUCTIONS.md` 同步指纹口径。**验证**：Hermes Node `22.23.2` 下 `test-dual-review-budget` 149/149、`test-quality-gate` 536/536、`test-hx-client-multimodal` 34/34、`test-plugin-contract` 57/57、`audit-config` 35/35；全量离线 `26 passed / 0 failed / 1 skipped / 27`（`test-db-maintain` 显式跳过：本轮未改维护/存储脚本，前轮同仓 136/136）；`git diff HEAD --check` 无输出；`tsc` 不可用（PATH 与 `node_modules/.bin` 均无），静态类型检查缺位。**复核留痕**：沿用前轮手动审查预算与自动审查 2 轮上限，本轮未再发起上游模型审查；缺陷来自静态审计与离线回归，未宣称完整三族独立复审通过。

**多模型路由强化（2026-11-13，用户点名 kimi-k3.1/glm-5.3/qwen4）**：实弹探测推翻 2026-11-12「死跳默认链」结论——网关渠道整体恢复（10 模型在册，kimi-k3.1-pro 2.7s / glm-5.3 3.6s / glm-5.3-flash 2.8s / qwen4-max 3.3s / minimax-m3.1-flash 16.6s / 1017 1.2s 全 ALIVE；kimi-k3.1 非 pro 精确 ID 404 不存在），前记「死跳」为暂时性渠道故障。生效引用模型 4→5（=≤5 上限满额）：glm 族归并单旗舰——verify glm-5.3-flash→glm-5.3@high、failover 链末跳→glm-5.3、dual_review 反席→glm-5.3、moa 参考→[qwen4-max, glm-5.3]、dual_review 正席 minimax→qwen4-max（qwen 不入链：链路高频自动路径与低频按需审查分开，降低同族并发争用）；kimi-k3.1-pro 聚合席续任（plan+双聚合）；minimax-flash 保留轻岗位+链第 2 跳+红队降级首选；glm-5.3-flash 退出路由、注册保留手动选择池。fallback 阵列满足「三席首选互异且均非 1017」回归断言（test-dual-review-budget 22 项全绿）；**降级期双岗复用是 ≤5+断言约束下鸽笼必然（任一阵列最少 2 处，已证无法归零）**，已在模板注释显式登记：单族故障时 kimi-pro 兼正席降级、glm-5.3 兼聚合降级，独立性弱化、动用 fallback 均标「降级复核」，正常路径三席三族完全独立。qwen4-max 注册表条目清除 K3 系复制粘贴错误注释（提交 590e6a9 引入），variants 保守三档（medium 未探，缺档时 reasoningGate 降档链落 high）、modalities 撤销 text+image 声明（图像能力未实测）、limit 200k/32k 保守登记。验证：变体实弹（glm-5.3 四档 ALIVE、qwen4-max 三档 ALIVE、kimi-pro@max/minimax@low/@high ALIVE）；引用枚举审计恰 5 模型、glm-5.3-flash 值级引用清零；测试 19/20 文件 exit 0（test-maintenance-heartbeat 4 项失败为预先存在：零耦合 grep 证明不读 kilo.json/INSTRUCTIONS + 干净提交态 5d9291c + 确定性重跑复现，另立任务处理）；渲染 8 处语义差异全符合设计；install 下发 2 文件（kilo.json+INSTRUCTIONS.md 口径同步）、`debug config` exit 0、`debug agent verify` 正常、`kilo run` 冒烟「就绪」exit 0。图纸审查 dual_review（qwen4-max 正向×glm-5.3 红队×kimi-pro 裁决，顺带实测新席可用）有条件通过，3 必修项全部关闭（变体实弹/引用枚举/双岗复用文档化）。回滚阈值登记：任一新席模型连续 2 日 404 或降级率 >30%，单变量回退该席。**同日查漏补缺**：①「恰 5 引用」从一次性审计固化为 test-dual-review-budget 永久断言（注册表条目不计入，防手改静默破约）；②扩展已自动升至 7.8.27（7.8.18 旧路径失效），INSTRUCTIONS 版本口径改为免维护表述；③网关 `/v1/models` 仅回 id/object/owned_by、无限额元数据——qwen4-max 200k/32k 保守值不可在线核实，只能靠真实长上下文任务事后实证；④debug agent verify 实证 verify 已绑定 modelID=glm-5.3@high；⑤测试断言去型号化（用户硬编码原则）：审查席断言全部改为结构不变式——三席互异/三席与聚合席均≠主模型（防自审）/fallback 末位锚定主模型（终极保底策略）/fallback 首选互异且均≠主模型/引用合计 ≤5，换型只改模板一处、测试自动跟随（具体型号只允许出现在单测夹具）；⑥路由健康探针入库 `scripts/probe-models.mjs`（原 %TEMP% 临时脚本会被清理；只读、运行时取 auth.json key、`model@effort` 变体语法、顺序探测防压网关，路由改动前后各跑一次对照）；⑦第三轮查漏：路由 variant 与注册表声明一致性固化为 test-dual-review-budget 结构断言（7 agent 无 MISSING-VARIANT，kimi-k3.1-pro/qwen4-max 无 medium 档与注释一致，防换型静默失配）、agent.single 无模型钉选正确跟随选择器且保留 dual_review、部署 0 差异；INSTRUCTIONS「审查面板三族」补 single 模式例外说明防误读。⑧第四轮查漏：GATE_EFFORT_DOWN 硬编码降档链（max→high→medium→low）不感知注册表缺档——qwen4-max / kimi-k3.1-pro / kimi-k3 未声明 medium，@high 死亡降档重发会带 medium 打到网关——三模型 @medium 实弹探针全 ALIVE 证伪风险（网关容忍未声明档位，救活链安全；重试仍死原样透传不劣化），qwen4-max 据此补登 medium 档（四档齐）、K3 系「无 medium」注释按实证更正；provider 源码注释与行为微偏差登记（gatePatchRetryBody 未设置 effort 实际直落 low，注释 prose 读作「最高档起步降」——test-reasoning-gate 40 例锁的是行为，注释待下轮 provider 改动时顺带修正，不为此单独走 build+deploy 周期）。

**视觉路由修复（2026-11-14，用户质疑「检查/规划模型看不到图」）**：实弹视觉探测（16x16 纯红 PNG data URI → `/chat/completions` 问颜色）推翻「在册 + 文本 ALIVE = 可用」的隐含假设——8 个注册模型里 **glm-5.3 网关渠道纯文本**（首探 HTTP 400 `code 1210`「messages.content.type 参数非法，取值范围 ['text']」；同日复探改为 HTTP 200 + 自述「无法看到图片…当前模型不支持图片识别」，**200 ≠ 能看图**），其余 7 个 VISION-OK（1.9–3.5s）。而它当时正占着 **verify 复核位 + failover 链末跳**两个可能收图的岗位：视觉复核结构性失明、视觉任务双跳降级到末跳即剥图/400。同时 **qwen4-max 实弹 VISION-OK 却未声明 modalities**——Kilo 对自定义模型省略 modalities 即按 text-only 处理并经 `unsupportedParts()` 把图像替换成「Cannot read … (this model does not support image input)」文本（官方 custom-models 文档 + kilocode#10102），`attachment` 未设则 UI 附件按钮不可用。修复（全部改 SSOT 再下发）：①qwen4-max 补 `modalities{input:[text,image]}` + `attachment:true`；②glm-5.3 显式 `input:[text]` + `attachment:false`（防 catalog 漂移误挂图）；③其余 6 个视觉模型补 `attachment:true`（注册表 8 模型全保留，手选池不动）；④**verify glm-5.3@high → qwen4-max@high**（异族旗舰，@high 带图实弹 200/5.1s；不钉 max——max 档大输入 length 猝死实证在位），description 补反向守卫「主执行是 qwen 时 per-call 切异源（文本 glm-5.3@high / 视觉 kimi-k3.1-pro@high），否则标降级复核」；⑤**failover 链末跳 glm-5.3 → qwen4-max**，链 `[deepseek-1017, minimax-m3.1-flash, qwen4-max]` 三跳全视觉；⑥orchestrator 补注释标上游 deprecated（官方 using-agents：真实编排由 code/plan + 原生子代理承担；Kilo Auto Model 只服务 Kilo 网关，本机仅 openllamas 故不可用），不改行为。引用集仍 **5**（glm-5.3 改后仍被 moa 参考席 + dual_review 红队 + 聚合 fallback 引用，不是 4），≤5 断言不破。**验证**：`probe-models.mjs --vision` 8 模型复探（7 OK / glm 自述失明）；qwen4-max 深探 1600x1200 JPEG@high 200/3.9s、双图 200/5.2s、1024x1024 PNG 200/2.5s（网关图像最小边须 >10px，1x1 被尺寸校验拒）；新增 `scripts/test-vision-routing.mjs` 12 项 + `test-failover` 回归 13（三跳链两连败后末跳仍收 `image_url` + base64，钉死跨 hop 保图）；`install.ps1` exit 0 下发 2 文件、`-Check` 28/28 零漂移、部署副本 strict JSON 16,038B 逐字段核对；`debug config` exit 0、`debug agent verify` → `modelID=qwen4-max, variant=high`；**端到端** `kilo run -m openllamas/qwen4-max` 读 red.png → 「红色」，对照组 `-m openllamas/glm-5.3` → 优雅降级「无法直接查看图片」并改用像素脚本，无 400/1210；运行时钉选文件 `~/.local/state/kilo/model.json`（`{"model":{}}`）与 `vscode-model.json`（preferred=deepseek@high）**无 verify 槽钉选**，故配置改动真实生效（前文「运行时钉选覆盖配置」教训的复查项）。**配置规范审计 24 项全绿（固化为只读工具 `scripts/audit-config.mjs`，可一键复跑）**：strict JSON / 无 `//` 自定义键 / 无未展开 `~` 路径 / `provider.npm` 三斜杠 / 权限兜底 `*` 在最前且无 deny 被后续 allow 遮蔽（verify 解析后 215 条 bash 规则中 `node *` allow[107] 在 `node -e*` deny[138] 之前 → deny 生效；纯 deny-list 覆盖层无 `*` 属合法形态）/ agent 模型与 variant 全解析 / 链全视觉 / 三席互异 / 引用 ≤5 / 部署与模板路由逐字段一致 / provider spec `v3` / 运行时钉选未覆盖路由。**全套离线回归 `run-all-tests.mjs` 16/16 全绿**（test-maintenance-heartbeat 66/66——2026-11-13 记录的 4 项预存失败已不复现）。**残余（未做，路线图）**：审查协议只传文本 subject，插图像素不进审查席（席位视觉能力对像素无用），多模态 dual_review 需改 plugin 建模 image parts；记忆层仍是关键词 BM25-lite（无向量/重排）；账号级 429（`concurrency limit 10/10`）换跳无效，需客户端并发闸。**回滚**：单变量改 `kilo.json.tmpl` + `INSTRUCTIONS.md` + 项目记忆三处同批 → `install.ps1` 下发 + `-Check` 核对，禁只改部署副本；阈值：qwen4-max 连续 2 日 404/400 或降级率 >30% 回退该席（verify 回 glm-5.3 须同时接受视觉失明并标注；末跳回退须另选视觉模型，不得回盲模型）。

**维护全自动闭环（2026-11-04，消灭最后的半自动步骤）**：此前仍有三处需要人工——① VACUUM 只按阈值「碰运气」执行（Kilo 常驻 ⇒ 写者恒 >0 ⇒ 引导死锁永不自解，只能人工关全部 Kilo 跑 `-VacuumNow`）；② 引导死锁的离线脚本只存在于机器本地 `state` 目录、未入仓库（新机器直接 FAIL）；③ 心跳插件只存在于部署副本并用「裸 12GB 文件尺寸」告警，维护完全健康时也误报，逼用户手动 `-Status`。现闭环为：

- **db-maintain.sh**：增量回收改为最多 `--ivac-rounds`（默认 20）趟有界循环（每趟 2 万页，实测一轮可回收 ≈1.6GB，Kilo 运行中安全）；run 模式结束写 `db-stats.txt`（key=value：更新时间/库大小/空闲页字节与占比/auto_vacuum/写者数，内嵌上一轮快照 `prevBytes`/`prevUpdatedAt`）；引导死锁（`auto_vacuum≠2` 且有写者）写 `vacuum-needed.flag` —— **`unresolvedSince` 只记首次未解决时间、绝不刷新**（否则「多日未自愈」判定永不触发），重复运行只追加 `lastAttempt`；库为 `auto_vacuum=2` 时幂等清除 flag。所有辅助文件均为原子写且失败静默，不影响清理主流程；`--status` 严格只读。
- **kilo-maintenance.ps1**：每次 RunOnce/AutoIfDue 结束检测 flag，存在则**自动安装登录自愈快捷方式**（目标 `scripts/vacuum-boot.ps1`，安装前校验脚本存在 + 探测并固化 sqlite3 绝对路径；用户可放 `vacuum-bootstrap.disabled` 哨兵显式 opt-out）。**2026-12-10 安全收敛（当前口径）**：SYSTEM AtStartup 通道已废止——用户可写仓库脚本与 PATH sqlite3 不得以 SYSTEM 执行；不再创建/更新 `kilo-vacuum-boot`，仅由管理员清理遗留任务，保留用户态登录 lnk。**历史设计（2026-11-04）**：flag 存在时机会升格 SYSTEM 开机任务（`kilo-vacuum-boot`，AtStartup，管理员流程 `-Register` 时无 flag 也注册；未提权失败属预期、登录通道兜底；EFS 加密库自动让位登录通道）；登录 `lnk` **永久保留**作非提权兜底（flag 解决后只清 flag，不再自删快捷方式——`vacuum-boot.ps1` 无 flag 秒退）。`-Status` 增加 flag/自愈状态、开机通道任务状态、最近收割记录、状态目录体量四组行；`-VacuumNow` 走 `-Trigger manual`（无 flag 也可手动兜底）且优先使用仓库内脚本（state 目录遗留副本仅作兼容兜底，>30 天自动清理）。
- **scripts/vacuum-boot.ps1（新，入库）**：双通道常备（`-Trigger boot|login|manual`）——`Global\kilo-vacuum` 全局互斥（WaitOne 零等待 + AbandonedMutexException 按获得处理，`-VacuumNow` 与 SYSTEM 任务并发同库时后到者秒退）；无 flag 且非 manual 秒退（<2s）；`-Trigger boot` 且库被 EFS 加密 → 明确 ABORT 让位登录通道；双采样写者检查（间隔 2s 均为 0 才继续，写者 >0 静默退出待下次触发，**不做常驻 watcher**：后台 kilo.exe 自计数会永远等不到空窗）；磁盘空间门禁（临时空间 ≥2.5×库大小，不足留 flag 下次重试）；`PRAGMA busy_timeout=60000; PRAGMA auto_vacuum=2; VACUUM;` 单连接执行 + 10 分钟硬超时；**成功标准 = 退出码 0 且实测回读 `auto_vacuum=2`**，随后只删 flag（快捷方式保留兜底）。残余风险：写者检查与 VACUUM 拿锁之间仍有毫秒级窗口，恰在此刻启动的 Kilo 写入会撞独占锁（其 `busy_timeout=5s`）；缓解为登录路径兜底 + 维护窗口优先，彻底消除需 Kilo 侧配合延长超时。
- **plugin/maintenance-heartbeat.ts（入仓库 SSOT）**：删除裸文件尺寸告警（回归钉死：大库 + 维护健康 = 不告警），改按证据链告警——`state.json` 缺失或清理/瘦身 >7 天；`error.log` 48h 内有报错；flag 三态（POSIX 无自愈需手动 / 自愈被 opt-out / 自愈快捷方式缺失 / 自愈排队 >3 天未成功，≤3 天静默，文案明示「重启≠关机：Fast Startup 下关机不触发自愈」）；`db-stats.txt` 日增 >2GB（写入超回收上限）与空闲页连续多日 ≥2GB 未收敛；`auto_vacuum≠2` 但 flag 丢失；维护状态目录 >200MB（轮转/卫生失效证据）。日增超限时另**原子下发 `reclaim-intent.json`**（`{issuedAt, rounds:40}` 白名单 schema，tmp+rename，已有未消费意图不覆盖；绝不携带路径/命令）。插件保持单工厂导出 + `_export` 命名空间、never-throw、仅 `node:` 内建。
- **db-maintain.sh 意图消费（2026-11-04）**：run 模式开始增量回收前消费 `reclaim-intent.json`——24h 新鲜度（过期/非法忽略）、`rounds` 硬夹 20..40（伪造文件最坏效果=多耗 IO）、单次消费（`rename` 成 `.consumed-<stamp>` 审计副本，并发下只一方拿到）；`--status` 严格只读不消费。
- **离线回归**：`test-db-maintain.mjs` 92 项（新增节 7 意图消费 12 项：无意图静默/新鲜消费/过期忽略/单次 rename/0→20 与 99→40 clamp/`--status` 只读）；`test-maintenance-heartbeat.mjs` 31 项（新增 intent 纯函数判定 7 项 + 状态目录体量 3 项 + Fast Startup 文案 1 项）；新增 `test-orphan-reap.mjs` 17 项（10 项静态护栏钉死 + win32 只读干跑/`-Status` 可见性）；均由 `run-all-tests.mjs` 自动发现。
**失败可观测**：登录自启是隐藏进程，任何未捕获异常都会写入 `maintenance/error.log`（`-Status` 会带出最近 3 条）——自启「看起来没跑」时先看这里，常见原因：仓库被移动（快捷方式指向绝对路径）或 Git Bash 缺失。

**孤儿进程收割 + 状态目录卫生（2026-11-04，第二处「结束后不释放」根因）**：Windows 不级联收割被中止命令的子进程树——实测残留 2× `kilo.exe __background-process-runner` 整树（powershell→npm→vite dev）、`npm run dev`×2、`start:test`、`npx jest`，父进程早已退出、node 累计烧 117 CPU 小时（「越用越卡」的直接来源之一；浏览器自动化测试的 chrome 进程父进程仍活，**不是**孤儿）。`kilo-maintenance.ps1` 新增 `Invoke-OrphanReap`（RunOnce/AutoIfDue/CleanupOnly 自动执行，`-ListOrphans` 只读干跑、`-ReapOrphans` 立即执行）：

- **安全模型（deny 优先 + 三条件 AND）**：候选只收 `node.exe`/`kilo.exe`；命令行含 chrome/msedge 一律跳过；父 PID 仍在存活集 = 活跃会话/用户自启，天然豁免；父死 **且** 年龄 >24h **且** 命中泄漏签名（runner / npm run dev / start:test / npx / npx 缓存 MCP / jest / **Playwright / Puppeteer / vitest / mocha**，2026-11-05 扩面）才杀；未命中签名只报告；`pm2` 只报告绝不杀（可能托管用户业务）。
- **杀前复验（PID 复用防线）**：`taskkill` 前重查该 PID 的 `CreationDate` 与快照一致才动手，变化即跳过；树杀只对「父死的最上层根」执行 `taskkill /PID <id> /T /F`；杀后 `WaitForExit(5s)` 等真实退出再记结果（否则「终止中」的进程被误报 KILL-FAILED——2026-11-04 首跑 5/7 实测）。
- **日志惰性落盘**：有孤儿根才写 `yyyyMMdd-HHmmss-reap.log`（匹配既有轮转模式，随 KeepLogs/年龄门回收）；健康态零文件。`-Status` 显示最近一次收割摘要。
- **状态目录卫生**：实测 3 天堆 12 个日志 + 10-25 旧脚本副本 + 10-26 `vacuum-at-logon` 遗留 + 10-27 `vacuum-boot.done` 哨兵——日志只增不删本身就是新的泄漏面。现时间戳日志年龄 >30 天强制删；`vacuum-boot.log`/`error.log` 追加式长文件 >256KB 滚动成时间戳名；遗留物与 `reclaim-intent.json.consumed-*` 幂等清理；总量 >200MB 告警（心跳独立复查）。
- **静默验证**：`-ListOrphans` 干跑首日命中 7 个孤儿根（6 WOULD-KILL + 1 REPORT-PM2），与实测泄漏清单逐条吻合；`test-orphan-reap.mjs` 钉死 10 条静态护栏 + 干跑/`-Status` 只读断言。

**2026-11-05 性能复查（多模型分析；kimi 缺席，glm+deepseek 2/3）**：实测「到阈值要手动执行命令」根因是**插件热加载缺口**——4 个 `kilo serve`（48.6h/48.2h/25.1h/5.6h）全部启动于 v2 下发（16:11）之前，运行中仍执行 v1 的裸 12GB 告警；DB 实际健康（10.29GB、freelist 0%、AV=2、WAL 11MB、integrity ok）。「后台很多浏览器」被证伪：无 Kilo 派生的 headless/Playwright/Puppeteer；chrome/msedge/msedgewebview2 属用户浏览器、微信与 VS Code/Copilot 助手。本轮补强：① 心跳可自愈路径文案去命令化（state/快捷方式缺失只提示「下次自动补跑/补装」，不再要求 `-RunOnce`/`-Register`/`-VacuumNow`；`test-maintenance-heartbeat` 35 项含 4 条文案红线）；② `db-maintain.sh` 校验分级——每日 `quick_check`（10GB 实测 11.6s）+ 每周日全量 `integrity_check`（26.8s），异常即升级全量；维护后 `analysis_limit=400` 采样 `ANALYZE part/message` + `PRAGMA optimize`（实测亚秒级，失败只告警）；③ 孤儿签名扩面 Playwright/Puppeteer/vitest/mocha（浏览器子进程随 `taskkill /T` 树杀释放；chrome/msedge 仍绝对 deny）。`test-db-maintain` 94 项、`test-orphan-reap` 18 项全绿。

**2026-11-05 查漏补缺（第三轮复查）**：① 修复「空闲页不收敛」检测**死链**——`write_stats` 此前只内嵌 `prevBytes/prevUpdatedAt`、从不写 `prevFreeBytes`（心跳空闲页收敛判定读该键，生产环境恒缺 → 检测永不触发；测试手工喂该键所以全绿，属测试/生产口径脱节），且插件要求 prev 间隔 ≥2 天（stats 只内嵌上一轮快照、日维护间隔恒 ≈1 天，条件永不满足）；现 `db-maintain.sh` 同链内嵌 `prevFreeBytes`，心跳阈值对齐日节拍（连续两轮 ≥2GB 即告警，间隔 <1 天的同日双跑不误报）；② `scripts/kilo-metrics.mjs`（2026-10-18 会话语料画像工具，node:sqlite 只读）此前只存在于部署目录、仓库无副本——`install.ps1 -Check` 恒报多余文件 exit 1 的根因；现入库并进 `install.manifest`（install.sh/install.ps1 共用清单，POSIX 侧同步覆盖）。`test-maintenance-heartbeat` 37 项、`test-db-maintain` 95 项。

**2026-11-05 查漏补缺（第四轮：告警链本身）**：换角度审「维护异常时人怎么知道」，发现心跳插件 v2 整条链在生产中**从未工作过**，四处缺陷全部修复并由 56 项回归钉死（含 19 项新增）：
1. **P0 事件形态死链**：心跳 `event` 钩子读 `ev.name`/`ev.sessionID`，而 Kilo 实际分发 `{ event: { id, type, properties } }`（`memory-bootstrap.ts`、`memory-store.ts`、`quality-gate.ts` 三处一致，会话 id 在 `properties.sessionID`/`properties.info.id`）→ `session.created` 分支恒不触发、告警缓存恒空，插件对维护链断裂完全无感知。已改为 `type`/`properties` 为准、旧形态兜底兼容；新增**工厂钩子端到端**回归（此前只测纯函数 + 源码红线，所以死链测不出来）：真实事件形态驱动 `session.created` → `todowrite` 输出必须出现告警。
2. **告警时效（`until` 是死字段）**：v2 只在 `session.created` 算一次文案，`until` 写入后从不读取 → 陈旧告警可能数小时后照注，创建之后才出现的故障本会话永不告警。v3 改为 `recheckAt`（5 分钟）到期必重估、恢复健康即丢弃文案；每次 `tool.execute.after` 都刷新缓存，健康也写负缓存，重估窗口内零磁盘 IO。
3. **缓存无界增长（常驻进程内存面）**：v2 `warned` Map 只在 `todowrite` 后 `delete`，不调用 todowrite 的会话条目永久驻留。v3 改为 24h 无活动 GC + 128 条硬上限淘汰最久未活动（插入后即收，上限即时成立）。
4. **注入通道覆盖 + 吞告警防护**：新增 `session.idle` 兜底（`client.session.promptAsync`，仅该会话首条告警，无 `client` 时 fail-open 不影响 todowrite 通道），纯问答会话也收得到；`refresh`/`consume` 分离——只有真正把文案注入对话才标记 `delivered` 并推进 TTL，`promptAsync` 发送失败回滚标记与节流锚点供补发，输出载体非字符串时不消费。TTL 到期后同一故障可再次提醒（不再是每会话永久沉默）。

**2026-11-05 查漏补缺（第五轮：跨平台证据链 + 生产实证）**：
1. **POSIX 活性证据错配（假告警 + 虚假承诺）**：`state.json` 唯一的写入者是 Windows 的 `kilo-maintenance.ps1`，`install.sh` 也没有任何 cron/launchd/systemd 调度——心跳在 POSIX 上拿 `state.json` 当活性证据会**恒报「维护尚未跑过」**，且文案承诺的「登录自启/每日任务自动补跑」在 POSIX 根本不存在。现按平台分流：win32 仍读 `state.json`，POSIX 改读 `db-maintain.sh` 每轮自产的 `db-stats.txt` 新鲜度（从未运行/超过 7 天未运行才告，文案如实指向 cron 或 systemd timer 的一次性调度配置，不再承诺自动补跑）。`db-stats.txt` 读取前移，与速率/收敛判定共用同一次磁盘读。**已知边界**：POSIX 的自动维护调度本身仍未实现（本机无法验证 cron，不臆造未验证能力）。
2. **告警天数放大 1000 倍（单位 bug）**：三处文案用 `Math.floor((nowMs - t) / 86400)`，而 `nowMs` 是毫秒、`86400` 是秒——维护 8 天没跑会显示「已 8000 天没跑」、自愈排队 4 天显示「自愈排队 4000 天」。全部改 `/ 86400000`，并把原先只匹配 `\d+` 的弱断言改成精确天数（8 天/4 天）钉死。该 bug 由新增 POSIX 用例暴露。
3. **生产实证（不再只靠沙箱）**：esbuild 打包真实插件后对**本机真实维护目录**跑 `computeMaintReasons`，结果 `WIN32_PROD_REASONS=[]`——修复后的判定在真实环境零误报（state/stats 均在窗口内、无 error.log、无 flag、目录体量正常）。同期复核两个疑似缺口并证伪：收割日志的 `DRY-RUN` 来自人工 `-ListOrphans` 只读干跑（代码默认 EXECUTE）；`db-maintain.sh`/`kilo-maintenance.ps1` 不在 `install.manifest` 属正确设计（按 `$RepoDir` 从仓库路径直接运行，不经 `~/.config/kilo` 下发）。
`test-maintenance-heartbeat` 62 项全绿（新增 POSIX 6 项 + 精确天数断言）。

**本次清理实测**：删除 195 项、释放约 **2.7GB**（其中 `%TEMP%\kilo\fktest\kilo.db` 单文件 1.33GB，是一次 DB 演练留下的副本沙箱），`kilo.db` 事件表 2.3 万行 → 71 行。

**两个已知坑（都已修，改了别再踩）**：
1. **备份裁剪必须「先裁剪、后创建」**。若先创建再裁剪，新备份会参与排序，而同秒产生的备份 `LastWriteTime` 并列，靠排序排除会把自己删掉（实测 `install.ps1` 把刚建的 zip 删了）。`install.sh` / `install.ps1` 现均为先裁剪后创建，且裁剪只在真实写盘模式（`--dry-run` / `-Check` 不删任何文件）。
2. **PowerShell 5.1 的静默陷阱**：`Compress-Archive` 在目标目录为空时**既不报错也不产出文件**（必须回查产物再打印路径，否则会报一个并不存在的「成功」备份）；`Compare-Object -DifferenceObject $null` 直接抛异常（空目录漂移检测需显式 `@()` 包住管道结果）；`$MyInvocation.MyCommand.Path` 在函数体内是空串，脚本自身路径要用 `$PSCommandPath`（曾导致自启快捷方式生成 `-File ""` 却打印「已安装」）。
3. **原生进程 stderr 在 `$ErrorActionPreference='Stop'` 下会变成终止异常**（2026-09-27 专项，维护停摆另一半根因）：`kilo-maintenance.ps1` 全局 `Stop`，而 `db-maintain.sh` 的「单批耗时 >6s」诊断告警走 stderr——PS 5.1 把它当 `RemoteException`/`NativeCommandError` 抛出，`RunOnce` 在第一批 DELETE 提交后即 abort，**DB 瘦身从未跑完**（error.log 有据）。修法：native 调用期间临时把偏好降为 `Continue`，只用 `$LASTEXITCODE` 判成败（退出码才是真相，stderr 只是诊断文本），调用后 `finally` 还原。凡是包装外部进程的 PS 脚本都要按此处理。

**事件流之外的增长项（2026-10-07 三次体检，性能专项）**——「越用越卡」实测根因与处置：

- **上下文负载（真正的根因）**：实测每步真实 prompt ≈ **p50 100k / p90 146k token**（`input + cache.read + cache.write`，近 3 天 22.5k 步；**口径更正 2026-11-17**：`cache.write` 恒 0 是 OpenAI 兼容协议常态，不等于缓存未命中——`scripts/probe-cache.mjs` 同前缀（3121 token）双请求曾见第二轮 `prompt_tokens_details.cached_tokens=3072`（98.4%）或延迟 3264ms→1669ms，复跑亦有字段全 0 且延迟无显著下降的轮次；缓存会生效但不保证每轮上报/命中，长期命中率看 `kilo-metrics` 的 cache.read 口径。每步仍上传完整上下文，命中部分由上游 KV cache 复用，**历史工具输出的常驻体积仍是成本大头**）。单步墙钟 p50 6.4s / p90 32s / p99 184s。上下文大头是历史里堆积的工具输出：`part` 表按 tool 分桶，`read` 一类累计 **406MB**、`bash` 147MB，今日单条最大 `read` 输出 373KB。**处置：`tool_output` 20480B → 8192B / 2000 行 → 800 行**（超限全文落盘、可重读，无损），把常驻输出的边际成本从 ≈5k token/条降到 ≈2k token/条。实测负载-耗时对照：125k token ≈7s、150k ≈16s、300k ≈28s。
  - 反面证据（**不要再走的路**）：同日两次下调 `compaction.threshold_percent`（85→80→70）与放宽 `kimi-k3` 的 `limit.context` 到 600k 都无效——doom 事件规模是 **1.25-18MB（≈31-450 万 token）** 的跃迁，任何 70/80/85 阈值都拦不住；把 `code.variant` max→high 同样无效（分档实测：`glm-5.3-flash` 简单任务 low 7-8s / high 5-12s / max 9-51s，档位不是主因）。三处已各自回滚/还原，并在模板注释里留下「复核后再改」的条件。
- **压缩位模型必须能收敛**：`agent.compaction.model` 当日被改成 `kimi-k3`，但该模型在压缩尺寸负载下实测**空响应**（`Compaction worker returned an empty response`，content_len=0、reasoning 打满 max_tokens）；同一 400KB 压缩负载对照跑：`deepseek-v4.1-flash` 195 字 / 9.9s、`glm-5.3-flash` 16.1s、`kimi-k3` 21.9s 且空输出。压缩位空响应 = 会话不收敛 = 每步重传全量负载，故已回滚为 `deepseek-v4.1-flash@low`（也是全库最大分母的零空响应模型）。
- **kilo.db 未做 VACUUM 的膨胀**：文件 **7.34GB**，有效页仅 ≈1.65GB、**空闲页 5.4GB（74%）**——历史 DELETE 只把页放进 freelist，文件不缩，扫描变慢且占盘。回收需**独占锁**：此前需关掉全部 Kilo 人工跑；现按阈值自动（空闲占比 ≥25% 且无写者时执行，见上文「VACUUM 已按阈值自动化」段），且 2026-10-08 起首次 VACUUM 同连接转 auto_vacuum=2，此后常态由 incremental_vacuum 短锁增量回收。
- **数据目录回收**：`storage-maintain.mjs` 已接进 `db-maintain.sh`（session_diff/log/tsc-cache 30 天窗 + tool-output 失控大文件看门狗）；当前待回收约 `snapshot` 423MB + `storage` 179MB + `tool-output` 28MB + `log` 6MB。

**Compaction 失败取证与处置口径（2026-11-05 三模型审查；截至 2026-11-06 六轮本机复核；计数均为滚动快照）**：

- `Compaction exhausted` = 自动压缩 3 次仍超窗，在轮次前的压缩阶段中止主回合。kilo.db message 层 `error.name="ContextOverflowError"` 可统计：`$.error.data.message` 前缀为 `Compaction exhausted:`（不是 `$.error.message`）；2026-11-05 UTC 四轮快照 66 行/47 会话、10-07 起，code 51/general 12/verify 2/explore 1，压缩行无 COE；66 条 COE → exhausted 前缀、66 条前缀 → COE，双向闭合。首轮 811k part 与当前日志保留范围内未见该错误直录，故只说**本机查询快照未见**，不作永久全称断言；part 对话视图不可见不等于 message 无记录。日志 `payload still large after pruning` WARN（当时 25k 行/92 会话）与 exhausted 会话交集仅 14/47，另 78 个 WARN 会话从未 exhausted——**非可靠前兆**。单条超大内容与固有开销近上限是风险来源，未逐例统计成因占比。
- `Compaction did not run`（空摘要）按库与日志并集共 6 次：库 5（10-08×2、10-19、10-26、10-28）∩ 日志 4（10-19、10-26、10-27、10-28）交集 3；10-27 有日志无失败库行，10-08×2 有库无 `compaction failed` 日志。当前日志实际覆盖 10-08（32 行），但旧版措辞、采集路径或保留差异均未被证明，**原因未证**，不再断言「旧版无该措辞」。两存储各不完备，取证须并查；part 检索用 `{"type":"text","text":"...` 前缀排除研究会话污染。库内空摘要签名全局恰 5 行：`$.error.data.message` 前缀 `Compaction did not run: the model returned an empty summary`。**五例 part 级机制已分清**：① 10-08×2 有 9.5 万/6.0 万字符 reasoning part，`step-finish=length`，可见输出几乎全在 reasoning，归为**推理长度截断**（区别于 `Compaction exhausted` 的压缩次数耗尽）；② 10-26/10-28 `step-finish=stop`，摘要形态文本落在 reasoning part，唯一 text part 是错误文案而非摘要，**高度符合通道错位**（下游读取机制未单独审码），不是预算烧干；③ 10-19 为 9ms `content-filter`、output=0；10-27 仅日志，机制未证。故 `output=0` 不是签名；五例 `tokens.reasoning` 字段全为 0，但四例实际存在 reasoning part，**该字段不能用于否定推理**，须看 part。另有 20 行其他压缩调用错误（流中断/502/连接重置/invalid key/内容过滤/用户中止等），`finish=null` 且无 `compaction failed` 日志；**未逐例证明恢复**，尤其 invalid key、内容过滤、用户中止不得称为「run 内重试消化」，只不得混入上述 6 次空摘要。
- 压缩 model/variant 钉选（2292 条 `agent="compaction"` 消息快照，随留存窗漂移）：**model 钉选生效**（modelID 全 deepseek 系：旧名 1193、新名 1099）；配置虽为 low，实际 variant 为 max 1382 / high 842 / low 40 / null 23 / default 4 / medium 1，故**压缩位 variant 未按钉选执行**。explore 位 low 3513 仅作旁证，不用来证明压缩位因果。空摘要库 5 行直证 @max×2/@high×3；10-27 只有日志失败行，10.9 秒后同会话 @high 成功重试行（out=4370）只能支持**推定**，所以口径是「5 例直证 high/max + 1 例推断」，不是「6 次全闭合」。后续同会话压缩成功至少有三例直证：10-19 失败消息后 3.4 秒 @high `finish=stop`、out=3732；10-27 日志失败后 10.9 秒 @high `finish=stop`、out=4370；10-28 失败消息后 112.1 秒 @high `finish=stop`、out=3141（第六轮补记；只证明这些后续调用成功，不全称其他失败均已恢复）。保留 model+variant 现值；日常避免 max 跑 code 主要为延迟/成本，low 样本少，不据此比较各档失败率。
- 7.8.18 扩展 dist 字符串与 did-not-run 错误文案可证实 `/compact` 命令入口及「Retry with /compact」建议存在，**未单独实测其对两类故障的疗效**；自动压缩开关为 kilo.json `compaction.auto` / `threshold_percent`（85——调低阈值已证伪，勿再动）。
- 窗口面审计：failover 链三模型注册窗口一致（200k/32k），链内无小窗口降级面；`kilo models openllamas` 实探网关仅返回注册表 7 模型在册、无窗口元数据——`limit.context` 维持 200k（上游不透窗口元数据，改数字须先有实测依据，2026-10-07 教训在案）。
- 处置已分流并同步进 INSTRUCTIONS/GUIDE：`exhausted` 已自动重试 3 次仍超窗，**直接开新会话**，按「目标/已改文件/验证结果/剩余事项」恢复，勿 resume；`did-not-run` 可 `/compact` 重试一次，成功续用原会话，仍失败再开新会话。预防为大文件分段读、长输出落盘再摘要、避免内联大 diff。取证先认 `$.error.data.message` 前缀；`compaction failed` 日志并查主要服务 did-not-run，exhausted 当前日志无直录。
- 2026-11-06 第六轮复核：COE 当前为 67 行/48 会话（code 52/general 12/verify 2/explore 1），67 条双向闭合；较上轮新增的一行是 11-05 18:57:20Z 的 code 主回合，不改变机制或处置。did-not-run 仍为库 5 + 日志 4、并集 6；其他压缩调用错误当前 19 行（APIError 11/MessageAbortedError 5/UnknownError 3，`finish` 均 null），较 11-05 少 1。compaction 消息当前 2280 条，model 旧名 1141/新名 1139，variant 为 max 1338/high 874/low 40/其余 28；总数较上轮少 12。下降数字只按滚动快照记录，不归因新机制，也不改写 11-05 历史快照值。

复核 SQL（`message` 实际列名为 `session_id`，不是 ORM 风格 `sessionID`；配合日志 `compaction failed` 行并查）：

```sql
-- COE -> exhausted 前缀，同时取当前行数/会话数
SELECT COUNT(*) AS rows, COUNT(DISTINCT session_id) AS sessions,
       SUM(CASE WHEN json_extract(data, '$.error.data.message') LIKE 'Compaction exhausted:%'
                THEN 1 ELSE 0 END) AS with_prefix
FROM message
WHERE json_extract(data, '$.error.name') = 'ContextOverflowError';

-- exhausted 前缀 -> COE，完成反向闭合
SELECT COUNT(*) AS rows, COUNT(DISTINCT session_id) AS sessions,
       SUM(CASE WHEN json_extract(data, '$.error.name') = 'ContextOverflowError'
                THEN 1 ELSE 0 END) AS with_coe
FROM message
WHERE json_extract(data, '$.error.data.message') LIKE 'Compaction exhausted:%';

-- did-not-run 库内签名（不能用 output=0 代替）
SELECT id, session_id, time_created, json_extract(data, '$.variant') AS variant
FROM message
WHERE json_extract(data, '$.error.data.message') LIKE 'Compaction did not run:%';

-- compaction model/variant 当前快照
SELECT COALESCE(json_extract(data, '$.variant'), '<null>') AS variant, COUNT(*) AS rows
FROM message
WHERE json_extract(data, '$.agent') = 'compaction'
GROUP BY variant;

-- 其他压缩调用错误及 finish 分布
SELECT json_extract(data, '$.error.name') AS error_name,
       json_extract(data, '$.finish') AS finish, COUNT(*) AS rows
FROM message
WHERE json_extract(data, '$.agent') = 'compaction'
  AND json_extract(data, '$.error.name') IS NOT NULL
  AND COALESCE(json_extract(data, '$.error.data.message'), '') NOT LIKE 'Compaction did not run:%'
GROUP BY error_name, finish;
```

**维护链自身的两个缺口（2026-10-07 二次查漏）**：

1. **计划任务触发器选错了时段**：原注册为「每日 04:00 / 周日 04:30」，但本机并非常开——实测开机 10-07 01:14、连续运行最久 23h，04:00 常落在关机时段。
   证据：维护日志只有 2026-09-27 / 10-01 / 10-07 三天有记录，而 kilo 会话每天都有（`session` 表按天分组可查）。
   已改为与自启同语义的 **`-AtLogOn` 触发器**（配合 `StartWhenAvailable` 错过补跑）；两者会各跑一次，靠 `state.json` 的到期判断（清理 >1 天 / DB >1 天）天然幂等。
   注意：`-Register` 需管理员；本机现已注册 `kilo-maintenance-daily`（12:30 `-CleanupOnly`）与 `kilo-maintenance-weekly`（12:45 `-RunOnce`），与登录自启三条并存、靠到期判断幂等。2026-10-26 复核：daily 上次 Result=1 是 pyright `dist` 被占用导致 `cleanup.sh` 退出 1，同日 12:45 `-RunOnce` 已 exit 0 完成清理与 DB 维护。
2. **日志文件是「活跃单文件」，mtime 修剪抓不到**：`log/opencode.log` 首行自述峰值曾达 **291MB**（permission-eval INFO 刷屏），实测当前 6MB。
   已加 `capBigLogs()`：单日志 > 32MB 时**截尾部保留 8MB**（读尾 + 临时文件 + rename 原子替换，写入 `storage-maintain-audit.log`），绝不整删——日志是排障唯一线索。

**2026-10-07 四查：用户体感「还是有点小慢」的实测根因（两个，都已修）**：

1. **网关「全链熔断」报文未进签名集 → 每步白付 2s+6s 退避**。实测 `glm-5.3` 渠道已下线（502 `UPSTREAM_UNAVAILABLE` / 503 `ALL_CHANNELS_DEGRADED` `all channels circuit-open, nearest cooldown in Ns`），
   而这两个措辞都不在 `CHANNEL_UNAVAILABLE_RE` 里，被当作「网关节流过载」：走 `OVERLOAD_BACKOFF_MS` 2s/6s、连撞 3 次、再降级。
   遥测实证：近 20 分钟 14 次 `retry` / 7 次 `fallback` / 25 次 `skip_cooldown`。已补签名（provider 与 `lib/hx-client.ts` 同源）+ 纳入 502 家族；
   回归用例 9s1/9s2 断言「零重试、毫秒级换链」（修复前 ~8s）。
2. **运行时模型钉选覆盖了配置**：`~/.local/state/kilo/model.json` 与 `vscode-model.json` 里 `code` 槽被 VS Code 模型选择器钉成 `glm-5.3`（已下线）、`conductor` 钉成 `deepseek-v4-flash`（已退役 410）。
   这两个文件**优先于 `agent.code.model`**，所以此前改配置里的 `agent.code` 对主链路无效。已切到 `glm-5.3-flash` / `deepseek-v4.1-flash`（备份 `.bak-*` 留在同目录）。

**顺带修掉 install.sh 的两处自身缺陷**（都属「工具静默失效」类）：
- `to_file_url` 之外还缺 `to_native`：`mktemp /tmp/...` 产出的 MSYS 路径直接交给原生 node 会被解析到当前盘符下（`D:\tmp\...`）→ TS 冒烟脚本恒加载失败，
  **把每一次含 .ts 的下发都误判成「插件加载即崩」并中止**（install.sh 的 .ts 下发实际处于瘫痪态；install.ps1 用原生临时路径不受影响）。
- `if ! smoke_ts "$src"; then rc=$?; fi` 取到的是 `!` 取反后的状态（成功=1、失败=0），rc 恒错 —— 于是「无 TS 引擎」的 rc=2 被读成 1，同样误报。已改为 `rc=0; smoke_ts ... || rc=$?`。

**模板编辑与下发（2026-10-07 补）**：改 `kilo.json.tmpl` 后，可用 `node scripts/render-config.mjs [--dry]` 直接在仓库内渲染+校验+语义 diff+备份下发（与 `install.sh` 同管线，省去整包下发），随后仍应跑一次 `./install.sh --check` 确认零漂移。


**2026-10-08 五查（「越用越卡」收尾审计与固化）**：

- **auto_vacuum=2 转换 + incremental_vacuum 闭环**：阈值门控只解决「何时缩」，缩完仍会只增不缩。现 `db-maintain.sh` 在 VACUUM 时经 sqlite3 同连接执行 `PRAGMA auto_vacuum=2; VACUUM;` 一次成型（kilo CLI 每条语句独立连接、PRAGMA 写不持久化——实测证实），此后 DELETE 释放的页由 `PRAGMA incremental_vacuum(N)`（`--ivac`，默认 20000 页≈80MB，短锁）增量归还磁盘；sqlite3 缺失或转换失败自动降级旧 VACUUM，不中断。
- **storage-maintain 新增 session_share 60 天回收窗**：`storage/session_share/**` 是每会话一份的纯缓存 JSON（实测 5128 个孤儿文件），保留窗 60 天、独立于 `--days`——防「暂停超过 DB 保留窗的会话恢复时断链」。
- **离线回归补齐**：`test-db-maintain.mjs` 69 项（伪造 kilo.exe 桩离线应答每条 SQL、XDG_DATA_HOME 沙箱隔离；2026-10-26 增加真实 SQLite 金标准组、kbm 失败注入、event 并发残留不判失败；`--status` 的 IS_LIVE 分支改用沙箱 HOME，不再每次扫真实 20GB 库做 integrity_check；覆盖写者门禁降级/阈值门控/auto_vacuum 转换与降级/incremental 闭环/孤儿 part 与子表回收/board 删序/`--status`/参数校验/cygpath 路径转换），`test-storage-maintain.mjs` 52 项（含 session_share）。三处静默缺陷由此锁定（写者门禁 exit 1 从未清理、VACUUM 从未自动执行、路径转换失败静默不回收）。
- **manifest 修正**：`scripts/test-db-maintain.mjs` 从下发清单移除——它依赖仓库根 `db-maintain.sh`（不在清单），部署副本必然以 127 失败；测试脚本统一 repo-only 口径（与 test-storage-maintain 等同）。
- **install.ps1 自启缺失提示**：登录自启完全未安装时显式 WARN + 一行安装命令（此前只在「已存在但失效」时警告，从未安装过则整个维护链静默缺失）。

**已删**（评估过，非运行时资产）：
- knowledge-base（知识已固化进 INSTRUCTIONS.md）、telemetry/metrics 脚本（被动诊断）、AGENTS 模板（未接线）。
- `plan.md` 架构决策记录（2026-09-15）：硬约束已固化进本文档 + INSTRUCTIONS.md，模型路由表反而先过期失真；不再保留会漂移的副本。

## 模板编辑体验（kilo.json.tmpl）

模板是带「行首 `//`」注释的 JSONC，`.tmpl` 后缀默认无高亮——本仓库内置 `.vscode/settings.json` 已把它关联为 `jsonc`，VS Code 打开仓库即获得语法高亮、括号匹配与语法错误红线。

维护回路（改模板的固定三步）：

1. 改模板。注释纪律：**只写「行首 `//`」整行**——jsonc 语法允许 `/* */` 与行尾 `//`，但 install 只剥行首 `//`（行内 `//` 不动，防误伤 URL），其余形式会让部署产物变成非法 JSON；
2. `.\install.ps1 -DryRun`（bash：`./install.sh --dry-run`）——渲染 + JSON 合法性 + 占位符残留三项校验一步完成，不写盘，即改即验；
3. 绿了再真实下发，并跑「验收」命令。

## 隐私与安全边界

- **本仓库按私有资产管理**：`kilo.json.tmpl` 含真实上游网关域名（内网穿透入口，且已存在于 git 提交历史）。外发/开源前必须 ① 替换域名、② 重写历史（如 `git filter-repo`）——只改当前文件不等于删历史。文档不写历史内网穿透入口的完整域名；当前 OpenLlamas 服务地址可在使用文档中说明。
- **凭证零入库**（2026-09-22 全仓扫描确认）：API key 只存 `~/.local/share/kilo/auth.json` 运行时读取；代码/配置无硬编码凭证；git 历史无凭证文件；`.gitignore` 已兜底运行时产物。
- **出网链路明示**（敏感代码仓库先评估再触发）：
  - 模型主链路 + failover：对话内容发往上游网关；
  - `dual_review` / `moa`：审查素材（diff 片段、任务描述）额外发往上游参考/裁决模型（moa：参考席 + 聚合席；dual_review：正/反/裁决 + 可选 boundary 并行，带图时同发图片；各席 fallback 仅在首选失败时续试）；
  - `web_search` / `webfetch` 已放行；Kilo 自身遥测由 `experimental.openTelemetry: false` 关闭；`privacy_mode: true` 仅控制 TUI 内 PII 打码。
- **failover 遥测口径**：`~/.local/share/kilo/failover-events.jsonl` 只记模型名/动作/HTTP 状态/错误摘要（≤200 字），**不含对话与 prompt 内容**；5MB 轮转只保一代。
- **破坏性操作默认安全**：`cleanup.sh` 默认 dry-run 逐条打印；`db-maintain.sh` 分批短事务、VACUUM 按阈值自动（空闲占比 ≥25% 且无写者，否则降级跳过）；install 写盘前自动备份（保留 2 份）；agent 权限三道防线（permission-guard 动态拦截 → 静态规则 → deny 兜底）。

## 关键约定（改配置前必读）

1. **模板文件名必须是 `kilo.json.tmpl`**。Kilo 会自动加载工作目录的 `kilo.json` 作为项目级配置——模板含占位符，一旦被加载，provider 路径是占位符原串 `__KILO_CONFIG_URL__/provider/...`（不存在）→ `Failed to initialize provider: openllamas`。installer 渲染后部署为 `kilo.json`。
2. **权限规则「最后一条匹配者生效」**。兜底 `*` 放最前，例外/`deny` 放后面。
3. **Kilo 不展开 `~`**。模板用 `__KILO_HOME__` / `__KILO_CONFIG__` 占位符，installer 替换为原生正斜杠路径；URL 场景（provider.npm）用 `__KILO_CONFIG_URL__`——installer 计算的 file:// 基址，POSIX/Windows 都恰好三斜杠（2026-11-02 起；勿再手拼 `file:///` + 路径占位符，POSIX 绝对路径会叠成四斜杠）。
4. **`kilo.json` 不允许任何自定义键**（含 `"//"` 注释）→ 整份配置失效。字段说明写文档。
5. **`provider.npm` 必须 `file:///`（三斜杠）**：模板写 `__KILO_CONFIG_URL__/provider/hx-failover`，三个渲染器（install.sh / install.ps1 / scripts/render-config.mjs）都替换该占位符，残留即 FAIL（校验模式 `__KILO_[A-Z_]+__`，防新增占位符漏渲染）。
6. **本地 `plugin/*.ts` 自动加载**，不必登记进 `plugin` 数组。
7. **自研 provider 必须声明 LanguageModel spec `v3`**（依赖 `@ai-sdk/openai-compatible` ^2）。声明 `v2` 会走 Kilo 兼容桥，整轮丢失 finishReason + usage → 落库 `step-finish.reason="unknown"`、tokens 全 0、UI 报「回合已结束，模型未提供结束原因」（2026-09-15 实测，见 `provider/hx-failover/src/index.js` 头部说明）。
8. **不要在内置 agent 名下放同名 `.md`**（整体覆盖内置提示词）。内置（`kilo agent list` 实测）：`ask / code / compaction / debug / explore / general / orchestrator / plan / summary / title`。自定义 agent（`verify` 等）才用 `.md`。
   ⚠️ 别照抄 `kilo.json` schema 注解里的 agent 键名 —— 那里含已过期的 `build` / `scout`，实测不存在；判定内置与否只认 `kilo agent list`。
9. **改配置后必须真跑一次任务**（`kilo run --dir <d> --auto "..."`）——`debug config` 通过 ≠ 能执行任务（踩过：provider 路径错导致所有任务失败，debug 不报错）。
10. **模型唯一真源 = `kilo.json.tmpl`**（2026-09-20 起）：agent 路由、failover 降级链、moa、dual_review 的模型全部只在该模板配置（`agent` 段 + `provider.openllamas.options.{failover,moa,dual_review}`，2026-10-17 前为 `provider.hx.options.*`）；plugin 与 provider 代码零内置默认——换模型只改模板再下发，别改代码。

## 验收

```bash
./install.sh --check
# 扩展目录随版本变化，用通配符取最新，勿写死版本号
# （本块为 Windows Git Bash 形态；macOS 无 sort -V / cygpath、扩展二进制名 kilo：EXT 行去掉 sort -V 单版本直接 tail -1，--dir 直写 /tmp/smoke）
EXT="$(ls -d "$HOME"/.vscode/extensions/kilocode.kilo-code-*/ 2>/dev/null | sort -V | tail -1)"
"${EXT}bin/kilo.exe" debug config          # 无 Configuration is invalid
"${EXT}bin/kilo.exe" debug agent verify
mkdir -p /tmp/smoke && "${EXT}bin/kilo.exe" run --dir "$(cygpath -m /tmp/smoke)" --auto "回答：就绪"
```

PowerShell 原生等价（**Windows 主环境用这个**）：

```powershell
# 前提：下列 node 命令需 node ≥22（PATH 为老版本时改用 "$env:LOCALAPPDATA\hermes\node\node.exe" 替代 node；
# 本机 PATH node=v14 直接跑会报 ERR_UNKNOWN_BUILTIN_MODULE，与 install.ps1 冒烟的 hermes 回退同一环境口径）
.\install.ps1 -Check
$EXT = (Get-ChildItem "$HOME\.vscode\extensions" -Directory -Filter 'kilocode.kilo-code-*' |
    Sort-Object Name -Descending | Select-Object -First 1).FullName
& "$EXT\bin\kilo.exe" debug config         # 无 Configuration is invalid
& "$EXT\bin\kilo.exe" debug agent verify
New-Item -ItemType Directory -Force "$env:TEMP\kilo-smoke" | Out-Null
& "$EXT\bin\kilo.exe" run --dir "$env:TEMP\kilo-smoke" --auto "回答：就绪"

# 维护链路（只读：到期时间/任务状态 + DB 体检，不写盘、不锁库）
.\scripts\kilo-maintenance.ps1 -Status
.\scripts\kilo-maintenance.ps1 -DbStatus

# 记忆链路（全量状态体检；本仓库应 enabled=true 且 records>0；孤儿根会打 ORPHANED 标记）
node scripts\memory-enable.mjs

# 跨项目记忆同步回归（改 scripts/memory-sync.mjs 或 memory-enable.mjs 后必跑）
node scripts\test-memory-sync.mjs

# memory-bootstrap 离线回归（改 plugin/memory-bootstrap.ts 的 GLOBAL-NOTES 修剪逻辑后必跑）
node scripts\test-memory-bootstrap.mjs

# memory-store 全局记忆 v3 离线回归（不联网、不碰真实配置目录/DATA_DIR；改 plugin/memory-store.ts 或 lib/memory-store.ts 后必跑）
node scripts\test-memory-store.mjs

# 插件加载契约回归（离线；改 plugin/*.ts 导出面或 lib/ 后必跑）
node scripts\test-plugin-contract.mjs

# quality-gate 纯函数回归（离线，不联网；改 quality-gate.ts/正则后必跑）
node scripts\test-quality-gate.mjs

# 单模型锁定回归（离线，不联网、不碰真实部署配置；改 scripts/single-model.mjs 后必跑）
node scripts\test-single-model.mjs

# permission-guard 动态守护回归（离线，不联网；改 permission-guard.ts/SECRET_PATH 后必跑）
node scripts\test-permission-guard.mjs

# db-maintain 离线回归（不联网、不碰真实 kilo.db；改 db-maintain.sh 后必跑）
node scripts\test-db-maintain.mjs
# storage-maintain 离线回归（不联网、不碰真实数据目录；改 storage-maintain.mjs 后必跑）
node scripts\test-storage-maintain.mjs
# 断路器回归（离线，不联网；改 lib/hx-client.ts 后必跑；必须 node，见脚本内 bun 守卫）
node --experimental-strip-types scripts\test-circuit-breaker.mjs

# provider 离线回归（改 provider/hx-failover/src 后先 npm run build 再跑；测的是 dist 行为）
node provider\hx-failover\test-failover.mjs

# 推理门控回归（同上，改 src 或门控逻辑后必跑）
node provider\hx-failover\test-reasoning-gate.mjs

# 视觉路由不变式回归（离线；改路由/注册表 modalities/attachment 后必跑）
node scripts\test-vision-routing.mjs

# 配置规范审计（只读，不联网；下发后核对部署副本是否符合硬约束 + 与模板零漂移）
node scripts\audit-config.mjs

# 一键全套离线回归（Node ≥22.6；自动发现 scripts/test-*.mjs + provider 两个测试；联网 e2e 刻意排除）
node scripts\run-all-tests.mjs

# 路由健康 + 视觉能力实弹探针（联网、只读、不回显 key；路由改动前后各跑一次对照）
node scripts\probe-models.mjs --vision               # 全部注册模型视觉判定（200 ≠ 能看图，须核应答内容）
node scripts\probe-models.mjs kimi-k3.1-pro@high    # 文本/变体可路由性（@effort → reasoning_effort）

# 视觉端到端（联网；夹具程序化生成，不入库二进制。PowerShell 形态）
# Add-Type -AssemblyName System.Drawing; $b=New-Object System.Drawing.Bitmap 32,32
# $g=[System.Drawing.Graphics]::FromImage($b); $g.Clear([System.Drawing.Color]::Red)
# New-Item -ItemType Directory -Force "$env:TEMP\kilo-smoke" | Out-Null
# $b.Save("$env:TEMP\kilo-smoke\red.png",[System.Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $b.Dispose()
# $EXT=(Get-ChildItem "$HOME\.vscode\extensions" -Directory -Filter 'kilocode.kilo-code-*' |
#     Sort-Object Name -Descending | Select-Object -First 1).FullName
# & "$EXT\bin\kilo.exe" run --dir "$env:TEMP\kilo-smoke" --auto -m openllamas/kimi-k3.1-pro "读取当前目录下的 red.png 图片，只回答它的主色调是什么颜色"
#   ↑ 期望「红色」（证明 Kilo 真把图像交给模型）；对照组换 -m openllamas/glm-5.3 期望自述无法读图、不得 400
```

`cleanup.sh` / `db-maintain.sh` 是 bash 脚本，Windows 在 Git Bash 里直接跑（`bash cleanup.sh --status`），或经上面的 PowerShell 包装调用。
依赖 GNU coreutils/findutils（`stat -c` / `find -printf` / `du`），Git Bash 自带；macOS/BSD 的 find/stat 语法不同，未经适配勿直接跑。

## 变更流程

1. 改仓库（新文件加进 `install.manifest`；改 `provider/hx-failover/src` 后先 `npm run build`——install 的 dist 新鲜度检查会拦旧 dist）
2. `.\install.ps1 -DryRun`（bash：`./install.sh --dry-run`）看差异 → `.\install.ps1` 下发
3. 跑验收三条
4. 提交
