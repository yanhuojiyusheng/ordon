# pi-steward 任务模型与动态状态块定稿

本文记录 `Task`（跨主体交付契约）与 `Plan`（个人自驱步骤树）解耦及全员 `[STEWARD ACTIVE]` 动态状态块的核心契约。

## 1. 七个核心原语

| 工具 | 定位 | 权限（代码层 `authorize()` + 直属门禁硬拦） | 行为 |
| --- | --- | --- | --- |
| `create_task` | 正式立项与派活（`{ target, title?, goal, parentTaskId?, files?, context?, boundaries?, verify?, isolate?, readOnly?, overrideManager? }`，`model-only`） | **boss**：自身（`target: "boss"` 自建根任务）与直属梯队（部门有在任部长时 `checkBossDirectCommandGate` 默认硬拦越级直派，仅部长空缺自动放行或紧急止损显式传 `overrideManager: true`）；**部长（manager）**：本部门直属下属（含直接子部门部长）+ 同级成员（同父级直属员工与同父级兄弟部长，例如一级部长可直接派单给 Boss 直属员工，二级部长可直接派单给父部门直属员工）；普通与直属非部长成员无此工具 | `goal` 只写本次核心目标或核查点，选填项按需拼为紧凑 `- files / - context / - boundaries / - verify` 行（`files` 支持 `file:line` 并在重叠检测时自动剥离行号）；纯只读调研/设计分析单可显式传 `readOnly: true`（与 `isolate: true` 互斥），跳过子部门/并行 worktree 隔离与主写锁，执行期动态开启只读守卫（仅放行读仓与写入 `.pi/steward/tmp/`，误写仓库文件硬拦并提示只读任务）；Boss 自建根任务直接以 `active` 写入 `tasks.json`；成员任务写入目标活跃任务表并重锚 `[STEWARD ACTIVE]` 块。省略 `parentTaskId` 时按「活跃优先、其次排队」查找派活人名下的唯一候选并自动挂接；同层有多个活跃父单（无活跃但多个排队候选时同样）会直接拒绝且不落任务账本，必须显式指定编号。 |
| `update_task` | 未结单契约修订（`{ taskId, title?, goal?, files?, context?, boundaries?, verify? }`，`model-only`） | **原派活人（上级）或 boss** | 用户补充或调整需求时，局部修订先写入账本。即时 `[TASKS]` 推送和活动回合唤醒均尽力而为，成员可在下一轮、重连后或用 `get_task` 读取新契约。待验收单会自动触发返工并重新挂接原工作树。成员仍有其他回合时先落 `queued`，轮到并切回工作树后才为 `active`。工具短时观察返工并报告账本确认的状态或明确拒绝。超时或异常时回执说明契约已保存、返工结果未确认，请用 `get_task` 核对。进程关闭期直接拒绝，绝不走 `closing` 的不落账路径。 |
| `rework_task` | 显式验收打回返工（`{ taskId, text, overrideManager? }`，`model-only`，正文限 2400 字内） | **原派活人（上级）或 boss**（boss 侧遵循在任部长直属指挥门禁） | 验收未达标时在同一账本事务内将工单重激活回 `active`（同一成员还有回合在跑时先落 `queued` 排队，轮到并重挂原隔离 worktree 后才执行；排队与重启恢复都保持 `queued`，切目录完成、真正投递前才写 `active`）、将最新打回要求持久化写入 `lastReworkText`（在成员 `[TASKS] Current` 内联展示前 1200 字并在截断时指向 `get_task({ taskId })` 查看全文，防跨轮压缩遗忘）、保留成员既有 `plan`、重挂原隔离 worktree 并入队续跑。 已在正确目录执行时，先投递正文，再用投递前的旧正文、归属和回合身份比对账本并补写 `lastReworkText`，同文也在事务内核对。若遇到锁忙、并发补写、工单换轮或归属变更，回执说明正文已送达及本次未登记的原因，派活人可用 `get_task` 核对。 |
| `plan` | 个人自驱三态步骤树（boss / 成员统一支持 `{ note?, taskId?, steps }`，`worker` 单活跃时也可省略 `taskId`；`model-only`） | **全员拥有**（boss + `manager`/`worker`/`reviewer`/`planner`） | 琐碎或 1～2 步简单任务严禁调用（代码层硬拒单步 `steps.length === 1`），预计 ≥ 3 步时维护 2～8 步三态清单（传 `[]` 清空，同时最多 1 项 `in_progress`，全 `pending` 初建自动将首步置为 `in_progress`，兼容归一化 `completed → done`、自动剥离步骤序号并拒重）；工具回执仅返回零 Token 常量 `"Plan updated"` / `"Plan cleared"`。**零重锚保缓存**：更新仅写内存、`tasks.json`（内容未变自动幂等跳过写盘）与脱敏状态计数（`{ planDone, planTotal }`），绝不改变 `scope` 触发重锚；Boss 快照随会话分支 `PlanEntry` 回退。 |
| `talk` | 纯沟通纠偏与阻断性单点澄清（`{ target, text, taskId?, overrideManager? }`，`model-only`，正文限 400 字内） | **全员拥有**，按分形树同级与直属边界硬鉴权（空团队首建期、暂停态、越权或自发自收统一返回 `status: "blocked"`）：<br>• **boss** → 直属人员（部门有在任部长时默认硬拦越级直聊，仅紧急止损传 `overrideManager: true`；禁 `boss → boss`）<br>• **部长** → 直属上级 + 本部门直属下属（含直接子部门部长）+ 同级成员（同父级直属员工与同父级兄弟部长）<br>• **部门内普通成员** → 本部门部长 + 本部门同事 + 本部门直接子部门现任部长（**禁止 `talk` boss**）<br>• **直属 boss 成员** → `boss` + 其他 Boss 直属成员 + 所有一级现任部长 | **绝不改动工单状态、不重激活 `pending_review` 也不重挂 worktree**（若目标持有发送者派出的 `pending_review` 工单，回执自动附反误用提示引导改调 `rework_task`）。禁催进度（用 `get_task`）、禁发长背景（用 `board`/`note`）、禁贴代码与原始日志、禁发「收到/好的」礼貌回执；支持 `AbortSignal` 取消透传。 |
| `report` | 向上级汇报与交卷（`{ text, kind, taskId?, to?, severity?, reason? }`，`kind` 必填，`model-only`） | 所有非 boss 成员：<br>• 带 `taskId` 时路由给该任务的**派活人**；不带 `taskId` 时报给直属上级（本部门部长，无部门则 `boss`）。<br>• 显式 `taskId` 必须是账本中派给自己的未结单编号；编号不存在、已结单或属于他人时当场拒绝并列出可汇报工单，**绝不回退到自动绑定或其他工单**。<br>• 越级 `to: "boss"`：`reviewer`/`planner` 随时可越级；普通 `worker` 与子部门部长仅允许 `severity: "critical"` 且必填 `reason`，送达 boss 时醒目标注并抄送直属上级。 | `kind` 必填 `"progress" \| "blocker" \| "done"`（不再默认回退 `blocker`）：`kind: "progress"` 非打断同步里程碑；`kind: "blocker"` 高优告警并打破 `wait(all)`；`kind: "done"`（控制在 300 字内；名下仅 1 条活跃工单时自动绑定 `taskId`，多单并行须显式传 `taskId`）将任务置为 `pending_review`、归档并清空执行人 live `plan` 计数后唤醒派活人验收，**不因漏打勾阻断交卷，也不自行删除任务**。 |
| `finish_task` | 正式验收结单（单条传 `taskId` / 批量传 `taskIds`，仅处理 `tasks.json` 真实编号，`model-only`） | **派活人（上级）或 boss**（直属 boss 成员与普通成员无此工具） | 结算单条或多条成员工单或 Boss 自身根任务（`outcome: "done" \| "cancelled"`，常规验收 `summary` 直接留空；传 `taskIds` 批量结单时自动按「子单优先于父单/根单」拓扑排序，单条失败不阻断其余任务并逐项回报成败；若误对仍在 `active` 执行中的工单传 `done` 会拒绝并明确区分等待 `report(done)`、`rework_task` 返工与 `cancelled` 取消）：将最终 `Plan` 快照归档进 `reports/<taskId>.md`、记录 `task-history.jsonl`、沉淀共享事实、释放 worktree 绑定、从 `[TASKS]` 删除该任务并重锚状态块。Boss 根任务结单为 `done` 前要求所有下属工单均已结清。 |

### 兜底规则与成员同步 RPC
- 成员跑完一轮自然停下，若未调用 `wait` 且未对当前 `active` 任务调用 `report(kind="done")`，系统自动把其最后回复转给派活人并提示「任务尚未结单，确认无误请调 `finish_task` 或用 `rework_task` 打回」，避免静默丢消息。
- 成员侧管理、看板与工作树工具（`board` / `note` / `create_task` / `update_task` / `rework_task` / `finish_task` / `talk` / `worktree` / `dept` / `hire` / `fire`）统一经 `rack ↔ host` 的 `member_rpc` 同步请求-响应帧在当轮 `tool_result` 直接返回宿主执行结果，避免异步 `[from steward]` 回执二次唤醒打断回合。

## 2. 全员 `[STEWARD ACTIVE]` 动态状态块

boss 与所有成员共用 `LiveContext`（[retention.ts](../src/extension/retention.ts)）在 `context_with_system` 动态注入，**不落盘到 `.jsonl`，上下文里永远只保留 1 份**：

- **boss**：包含 `[GOAL]`（未建根单时）、稳定编制 `[TEAM]`（一级直属与在任部长列出明细，在任部长下辖二级普通员工折叠为 `worker×N · reviewer×M` 角色统计，不含实时忙闲/工具名/在途工单）、`[TASKS]`（自身根任务游标；重锚时顺带展示未完结 `Plan`）、`[BOARD]`，以及**事件驱动**的 `[NOW]`（仅在空团队、待批/拒批、缺根任务、暂停或成员卡死告警时按需注入，常态平稳期自动隐去）；实时忙闲、在途工单与成员 `k/N` 步骤进度按需调 `get_task({ taskId?, section? })`（默认 `section: "assigned"`；查全队活跃步骤树传 `section: "plan"`）。
- **非 boss 成员**：包含 `[CWD]`（由 rack 注入的当前真实工作目录，即主目录或隔离 worktree 路径）、`[TEAM]`（统一分形三层坐标：`上级:` / `同级 · <父>直属` + `同级 · <父>子部门` / `下级 · <本>直属` + `下级 · <本>子部门`，不含 boss 与同事实时态）、`[BOARD]`、`[NOTES]`/`[FACTS]`（有则显示）、`[TASKS]`（仅展开 `Current` 与 `Next`，重锚时顺带附当前 `Plan`，超长正文落盘至当前团队的 `tasks/<taskId>.md`，全员可调 `get_task({ taskId? })` 查看完整列表或全文）。
  - **截断指路一律指向当前团队的真实路径**：`[BOARD]` / `[NOTES]` / 长工单正文被截断时，提示里的 `read` 路径由 `stewardPaths` 派生（默认团队为 `.pi/steward/board.md`，命名团队为 `.pi/steward/teams/<name>/board.md`），账本 `taskFile` 同样写绝对路径；成员在隔离 checkout 里也能直接打开。长工单正文（含 `get_task` 的直属父任务 `任务文件` 指路）只在**本团队目录下那份文件真的存在且与账本正文逐字节一致**时才给 `read` 指路，缺失或内容不匹配就只保留 `get_task({ taskId })`——账本是契约权威，崩溃/补偿留下的旧正文文件不得再被当成现行契约；账本里遗留的默认团队相对路径一概不再作为回退候选（旧三处写盘始终用本团队 `paths.root`，旧相对值本身就是指路 bug，照它读会串到另一个团队的同序 ID 正文）。不重写历史数据。
  - `[TEAM]` 分形可见范围（同一上级作用域下的直属员工与直接子部门部长互为同级，递归适用于任意深度）：
    - **Boss**：`Boss直属` + `一级部门` + 一级部门下级折叠统计（部长空缺时展开）；
    - **直属 boss 成员**：`上级: boss` + `同级 · Boss直属` + `同级 · 一级部门`；
    - **各级部长**：`上级`（直线上级链至 `boss`）+ `同级 · <父>直属` + `同级 · <父>子部门` + `下级 · <本>直属` + `下级 · <本>子部门` + 直接子部门折叠统计；
    - **各级部门普通成员**：`上级`（本部门部长 → … → `boss`）+ `同级 · <本>直属` + `同级 · <本>子部门`（若无下属子部门则仅见上层部长与本部门同事）。
  - **双层 `scope` / `lazyScope` 搭便车重锚与 33 轮漂移上限**（全员统一，[retention.ts](../src/extension/retention.ts)）：
    - **单块约束**：上下文里始终严格只保留 1 份 `[STEWARD ACTIVE]` 块（绝不追加多块污染无压缩场景的历史），仅在需要刷新时删除旧位置老块并在最新消息之后插入新块。
    - **为何分层**：在 GPT/OpenAI 等严格整段前缀缓存后端上，修改或删除历史中已锚定的状态块会击穿整段对话缓存（退回仅命中系统提示词 + 工具定义）。而 Boss 自身发起的工具变更（`create_task` / `finish_task` / `hire` / `board` / `pause` 等）已天然位于对话尾部的 `tool_call` / `tool_result` 中；成员在执行工具链中途也不应因 Boss 招新人或改全局黑板而被广播击穿缓存。
    - **全员双层字段划分**：

      | 角色 | `scope`（强一致：立刻重锚） | `lazyScope`（弱一致：搭便车 + 33 轮兜底） | 永不触发重锚（顺带渲染） |
      | --- | --- | --- | --- |
      | **Boss** | 空团队首建切换（`empty ↔ has-team`）、卡死告警（`stall`）、雇佣审批态（`approval`），以及用户外部 `/steward` 命令变更（经 `live.requestReanchor()`） | Boss 自身工具可感知的慢变字段：暂停态（`paused`）、结单收尾态（`finished`）、已有团队后的编制变更（`roster`）、`board.md`、任务标题与自身根单（`bossTasks`） | `plan`、`facts`、成员实时忙闲 |
      | **非 boss 成员** | 自身工作目录（`[CWD]`，切 worktree 立刻重锚）、自身角色/部门（`role`/`dept`）、个人交接笔记（`notes`）、本级看板正文（`board`）、新增/修订/返工/取消类任务变更（`create_task`/`update_task`/`rework_task`/`finish_task(cancelled)`） | 同事列表（`[TEAM]`）、上级任务标题与上一级看板标题大纲（`parentOutline`，改上级正文不动标题零重锚）、自身纯任务收敛（`report(done)` 进 `pending_review` 与 `finish_task(done)` 结单移除，原地保缓存不击穿收尾轮前缀） | `plan`、`facts`、同事与 boss 实时态 |

    - **搭便车窗口（`lazyDirty` 时零成本顺带刷新）**：一旦出现显式 `compress` 工具回执（Signal 1）、`📦 [ACP]` 压缩标记（Signal 2）、Pi 原生 `session_compact` / 切分支 `session_tree`、任意强一致 `scope` 变更、显式 `reanchor: true` / `requestReanchor()`，立刻借势重锚并清零漂移计数。*（注：`DEFAULT_CACHE_TTL_MS` 暂时设为 `Infinity` 禁用按时间猜过期，避免提前打穿 Gemini 10～15m / DeepSeek 28m+ 的真实活缓存，统一由压缩便车与 33 轮兜底接管。）*
    - **指纹只取「块里真看得见的字节」**（[inject.ts](../src/workflow/inject.ts)）：截断块按「可见正文 + 是否被截断」取指纹——提示里带「共 N 字」的（`[BOARD]` / Current 正文）把字数也计入；只写「已截断」的（`[GOAL]` / `[NOTES]`）记截断布尔，跨过截断线多出一行提示即失效，两边都已截断时忽略截断线之后的总字数；最新返工要求块不渲染任何截断提示，只签裁剪后的正文。`plan` / `FACTS` 永不进入任一指纹，只随既有重锚顺带渲染。
    - **33 轮漂移兜底（`DEFAULT_LAZY_REANCHOR_TURNS = 33`）**：从**首次出现 `lazyScope` 漂移的回合**开始计请求次数（`dirtyTurns`）；若连续 33 次 LLM 请求都未搭上任何便车窗口，第 33 轮主动重锚一次，确保长对话不滞留过期状态块。若重锚前 `lazyScope` 改回与已锚定值一致（且非折叠脏标），自动清除脏标、零重锚。
    - **静默折叠防二次击穿（Signal 3 降级）**：第三方透明折叠（如 `bili_auto_fold`）发生在上一次请求内部、下一轮才经 `promptTokens` 骤降观测到；若当轮立刻重锚会刚重建完折叠缓存就再击穿一次。因此 Signal 3 不再当轮硬重锚，而是同步刷新 `maxPromptTokens` 基线并挂 `lazyDirty`（`dropDirty = true`），并入搭便车 + 33 轮兜底路径（显式 `compress` 与 `📦 [ACP]` 仍当轮搭便车重锚）。
    - **成员系统提示词去 `<cwd>` 与全角色 `<preamble>` 首段对齐**（[member-cwd.ts](../src/rack/member-cwd.ts)）：Pi 默认会把当前 `cwd` 与 `<project_instructions path=".../AGENTS.md">` 写进顶部系统提示词，并在首段放通用编码助手人设；跨工单切换 `.pi/steward/worktrees/<taskId>` 时路径变动会触发 `role: "system"` 补丁击穿整段历史前缀缓存。扩展在 `before_agent_start` 中将成员 `cwd` 固定为空串、归一化当前目录内的 `AGENTS.md` / 本地 `skills` 为相对路径，并在 `context_with_system` 中剔除成员 `sections.cwd`、将全角色默认 `sections.preamble` 对齐为角色专属人设（`ROLE_PREAMBLES`，不改写用户显式 `customPrompt`），再把权威的真实 `ctx.cwd` 注入尾部 `[STEWARD ACTIVE]` 的 `[CWD]` 段并纳入强一致 `scope`——目录一变立刻重锚尾部块，同时顶部系统提示词跨轮、跨主目录与所有 worktree 保持 100% 字节一致。
  - **账本读坏时的状态块契约**（[inject.ts](../src/workflow/inject.ts)）：`tasks.json` 存在但读不出来（0 字节 / 坏 JSON / 权限）时，boss 与成员状态块头部标注 `ledger=corrupt`，任务区绝不宣称「空闲/零任务」——内存仍有上一次成功快照 → 标「旧快照（可能已过期）」；此前成功读到过空账本 → 标「上一次成功读取时尚无任务，但这之后可能有新任务」（不误报冷启动）；本进程从未成功读过 → 「无法读取任何任务」。故障态省略不可靠的 `tasks=` / `active=` 计数；`ledger:corrupt` 进强一致 `scope`，同一条坏文件连续多轮零重锚、修复后立刻退回正常块（缓存兜底照常）；正常 `finish` 后的收尾早退只在无故障时生效，不遮蔽告警；`get_task` 继续单独回「账本损坏」正文。账本原文件与内存快照都不改写，调度保持 fail-closed。
  - 派活时不再向正文重复拼接 `board`、`notes` 或 `facts`，由状态块直接读取最新状态。
