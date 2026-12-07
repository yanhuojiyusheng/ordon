# pi-steward 任务模型与动态状态块定稿

本文记录 `Task`（跨主体交付契约）与 `Plan`（个人自驱步骤树）解耦及全员 `[STEWARD ACTIVE]` 动态状态块的核心契约。

## 1. 六个核心原语

| 工具 | 定位 | 权限（代码层 `authorize()` 硬拦） | 行为 |
| --- | --- | --- | --- |
| `create_task` | 正式立项与派活（`{ target, goal, files?, context?, boundaries?, verify?, isolate? }`：建 `taskId`、落盘 `tasks.json`、挂进目标 `[TASKS]`、写任务可隔离 worktree） | **boss**：所有人及自身（`target: "boss"` 自建根任务）；**部长（manager）**：本部门成员 + 其他现任部长；直属 boss 成员与普通成员无此工具 | `goal` 只写本次核心目标或核查点，选填项按需拼为紧凑 `- files / - context / - boundaries / - verify` 行（不注入 `<steward-map>`，`files` 支持 `file:line` 并在重叠检测时自动剥离行号）；Boss 自建根任务直接以 `active` 写入 `tasks.json`；成员任务写入目标活跃任务表并重锚 `[STEWARD ACTIVE]` 块。 |
| `update_task` | 未结单契约修订（`{ taskId, goal?, files?, context?, boundaries?, verify? }`，`model-only`） | **原派活人（上级）或 boss** | 用户补充或调整需求时就地局部合并未结单任务的契约字段、同步 `[TASKS]` 重锚；若目标成员工单处于 `pending_review`，自动重激活回 `active`、重挂原隔离 worktree 并唤醒成员按新要求续跑。 |
| `plan` | 个人自驱三态步骤树（boss / `worker` 极简双参 `{ note?, steps }`；并行角色 `manager`/`reviewer`/`planner` 额外支持可选 `taskId?`；`model-only`） | **全员拥有**（boss + `manager`/`worker`/`reviewer`/`planner`） | 琐碎或 1～2 步简单任务严禁调用（代码层硬拒单步 `steps.length === 1`），预计 ≥ 3 步时维护 2～8 步三态清单（传 `[]` 清空，同时最多 1 项 `in_progress`，全 `pending` 初建自动将首步置为 `in_progress`，兼容归一化 `completed → done`、自动剥离步骤序号并拒重）；工具回执仅返回零 Token 常量 `"Plan updated"` / `"Plan cleared"`。**零重锚保缓存**：更新仅写内存、`tasks.json`（内容未变自动幂等跳过写盘）与脱敏状态计数（`{ planDone, planTotal }`），绝不改变 `scope` 触发重锚；Boss 快照随会话分支 `PlanEntry` 回退。 |
| `talk` | 在途纠偏 / 阻断性单点澄清 / 打回返工（`{ target, text, taskId? }`，`model-only`，正文限 400 字内） | **全员拥有**，按角色与直属身份硬鉴权（空团队首建期、暂停态、越权或自发自收统一返回 `status: "blocked"`）：<br>• **boss** → 所有团队成员（禁 `boss → boss`）<br>• **部长** → `boss` + 本部门所有成员 + 其他所有现任部长<br>• **部门内普通成员** → 本部门同事 + 本部门部长（**禁止 `talk` boss**）<br>• **直属 boss 成员** → `boss` + 其他直属成员 + 所有现任部长 | 禁催进度（用 `get_task` 查实时状态与 `k/N` 步骤进度）、禁发长背景（用 `board`/`note`）、禁贴代码与原始日志、禁发「收到/好的」礼貌回执；支持 `AbortSignal` 取消透传，纯消息投递失败显式返回 `status: "error"`。打回 `pending_review` 工单时在同一账本事务内重激活回 `active`、重挂隔离 worktree 并入队（多任务含隔离 worktree 时必须指定单条 `taskId`）。 |
| `report` | 向上级汇报（阶段进展 / 发现问题 / 完成待验收） | 所有非 boss 成员：<br>• 带 `taskId` 时路由给该任务的**派活人**；不带 `taskId` 时报给直属上级（本部门部长，无部门则 `boss`）。<br>• 越级 `to: "boss"`：`reviewer`/`planner` 随时可越级；普通 `worker` 仅允许 `severity: "critical"` 且必填 `reason`，送达 boss 时醒目标注并抄送在岗部长。 | `kind: "progress"` 同步进展；`kind: "blocker"` 告警/打破 `wait(all)`；`kind: "done"`（带 `taskId`，按角色模板精炼控制在 300 字内）将任务置为 `pending_review`、归档并清空执行人 live `plan` 计数后唤醒派活人验收，**不因漏打勾阻断交卷，也不自行删除任务**。 |
| `finish_task` | 正式验收结单（仅处理 `tasks.json` 真实 `taskId`） | **派活人（上级）或 boss**（直属 boss 成员与普通成员无此工具） | 结算成员工单或 Boss 自身根任务（`outcome: "done" \| "cancelled"`，常规验收 `summary` 直接留空）：将最终 `Plan` 快照归档进 `reports/<taskId>.md`、记录 `task-history.jsonl`、沉淀共享事实、释放 worktree 绑定、从 `[TASKS]` 删除该任务并重锚状态块。Boss 根任务结单为 `done` 前要求所有下属工单均已结清。 |

### 兜底规则
- 成员跑完一轮自然停下，若未调用 `wait` 且未对当前 `active` 任务调用 `report(kind="done")`，系统自动把其最后回复转给派活人并提示「任务尚未结单，确认无误请调 `finish_task` 或用 `talk` 打回」，避免静默丢消息。

## 2. 全员 `[STEWARD ACTIVE]` 动态状态块

boss 与所有成员共用 `LiveContext`（[retention.ts](../src/extension/retention.ts)）在 `context_with_system` 动态注入，**不落盘到 `.jsonl`，上下文里永远只保留 1 份**：

- **boss**：包含 `[GOAL]`、稳定编制 `[TEAM]`（全员，不含实时忙闲/工具名/在途工单）、`[TASKS]`（自身根任务游标；重锚时顺带展示未完结 `Plan`）、`[BOARD]`、`[NOW]`；实时忙闲、在途工单与成员 `k/N` 步骤进度按需调 `get_task({ taskId?, section? })`（默认 `section: "assigned"`；查全队活跃步骤树传 `section: "plan"`）。
- **非 boss 成员**：包含 `[CWD]`（由 rack 注入的当前真实工作目录，即主目录或隔离 worktree 路径）、`[TEAM]`（首行固定 `总协调: boss`，其余按角色裁剪且不含 boss 与同事实时态）、`[BOARD]`、`[NOTES]`/`[FACTS]`（有则显示）、`[TASKS]`（仅展开 `Current` 与 `Next`，重锚时顺带附当前 `Plan`，超长正文落盘至当前团队的 `tasks/<taskId>.md`，全员可调 `get_task({ taskId? })` 查看完整列表或全文）。
  - **截断指路一律指向当前团队的真实路径**：`[BOARD]` / `[NOTES]` / 长工单正文被截断时，提示里的 `read` 路径由 `stewardPaths` 派生（默认团队为 `.pi/steward/board.md`，命名团队为 `.pi/steward/teams/<name>/board.md`），账本 `taskFile` 同样写绝对路径；成员在隔离 checkout 里也能直接打开。长工单正文只在**本团队目录下那份文件真的存在**时才给 `read` 指路，缺失就只保留 `get_task({ taskId })`——账本里遗留的默认团队相对路径一概不再作为回退候选（旧三处写盘始终用本团队 `paths.root`，旧相对值本身就是指路 bug，照它读会串到另一个团队的同序 ID 正文）。不重写历史数据。
  - `[TEAM]` 可见范围：
    - **部长**：`boss` + 本部门全员 + 其他所有部门的部长；
    - **部门内普通成员**：`boss` + 本部门全员；
    - **直属 boss 成员**：`boss` + 其他直属成员 + 所有部门的部长。
  - **双层 `scope` / `lazyScope` 搭便车重锚与 33 轮漂移上限**（全员统一，[retention.ts](../src/extension/retention.ts)）：
    - **单块约束**：上下文里始终严格只保留 1 份 `[STEWARD ACTIVE]` 块（绝不追加多块污染无压缩场景的历史），仅在需要刷新时删除旧位置老块并在最新消息之后插入新块。
    - **为何分层**：在 GPT/OpenAI 等严格整段前缀缓存后端上，修改或删除历史中已锚定的状态块会击穿整段对话缓存（退回仅命中系统提示词 + 工具定义）。而 Boss 自身发起的工具变更（`create_task` / `finish_task` / `hire` / `board` / `pause` 等）已天然位于对话尾部的 `tool_call` / `tool_result` 中；成员在执行工具链中途也不应因 Boss 招新人或改全局黑板而被广播击穿缓存。
    - **全员双层字段划分**：

      | 角色 | `scope`（强一致：立刻重锚） | `lazyScope`（弱一致：搭便车 + 33 轮兜底） | 永不触发重锚（顺带渲染） |
      | --- | --- | --- | --- |
      | **Boss** | 空团队首建切换（`empty ↔ has-team`）、卡死告警（`stall`）、雇佣审批态（`approval`），以及用户外部 `/steward` 命令变更（经 `live.requestReanchor()`） | Boss 自身工具可感知的慢变字段：暂停态（`paused`）、结单收尾态（`finished`）、已有团队后的编制变更（`roster`）、`board.md`、任务标题与自身根单（`bossTasks`） | `plan`、`facts`、成员实时忙闲 |
      | **非 boss 成员** | 自身工作目录（`[CWD]`，切 worktree 立刻重锚）、自身角色/部门（`role`/`dept`）、个人交接笔记（`notes`）、本级看板正文（`board`）、自身任务表（`tasks`：派活、`update_task`、状态变更、`finish_task`） | 同事列表（`[TEAM]`）、上级任务标题与上一级看板标题大纲（`parentOutline`，改上级正文不动标题零重锚） | `plan`、`facts`、同事与 boss 实时态 |

    - **搭便车窗口（`lazyDirty` 时零成本顺带刷新）**：一旦出现显式 `compress` 工具回执（Signal 1）、`📦 [ACP]` 压缩标记（Signal 2）、Pi 原生 `session_compact` / 切分支 `session_tree`、任意强一致 `scope` 变更、显式 `reanchor: true` / `requestReanchor()`，立刻借势重锚并清零漂移计数。*（注：`DEFAULT_CACHE_TTL_MS` 暂时设为 `Infinity` 禁用按时间猜过期，避免提前打穿 Gemini 10～15m / DeepSeek 28m+ 的真实活缓存，统一由压缩便车与 33 轮兜底接管。）*
    - **33 轮漂移兜底（`DEFAULT_LAZY_REANCHOR_TURNS = 33`）**：从**首次出现 `lazyScope` 漂移的回合**开始计请求次数（`dirtyTurns`）；若连续 33 次 LLM 请求都未搭上任何便车窗口，第 33 轮主动重锚一次，确保长对话不滞留过期状态块。若重锚前 `lazyScope` 改回与已锚定值一致（且非折叠脏标），自动清除脏标、零重锚。
    - **静默折叠防二次击穿（Signal 3 降级）**：第三方透明折叠（如 `bili_auto_fold`）发生在上一次请求内部、下一轮才经 `promptTokens` 骤降观测到；若当轮立刻重锚会刚重建完折叠缓存就再击穿一次。因此 Signal 3 不再当轮硬重锚，而是同步刷新 `maxPromptTokens` 基线并挂 `lazyDirty`（`dropDirty = true`），并入搭便车 + 33 轮兜底路径（显式 `compress` 与 `📦 [ACP]` 仍当轮搭便车重锚）。
    - **成员系统提示词去 `<cwd>` 防切 worktree 缓存雪崩**（[member-cwd.ts](../src/rack/member-cwd.ts)）：Pi 默认会把当前 `cwd` 与 `<project_instructions path=".../AGENTS.md">` 写进顶部系统提示词；跨工单切换 `.pi/steward/worktrees/<taskId>` 时这两处路径变动会触发 `role: "system"` 补丁，把整段历史前缀缓存击穿回 ~2,048 tokens。成员扩展在 `before_agent_start` 中将 `cwd` 固定为空串、将位于当前目录内的 `AGENTS.md` / 项目本地 `skills` 路径归一为相对路径（全局路径不变），并在 `context_with_system` 中剔除 `sections.cwd`，再把权威的真实 `ctx.cwd` 注入尾部 `[STEWARD ACTIVE]` 的 `[CWD]` 段并纳入强一致 `scope`——目录一变立刻重锚尾部块，同时顶部系统提示词跨主目录与所有 worktree 保持 100% 字节一致。
  - 派活时不再向正文重复拼接 `board`、`notes` 或 `facts`，由状态块直接读取最新状态。
