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
- **非 boss 成员**：包含 `[TEAM]`（首行固定 `总协调: boss`，其余按角色裁剪且不含 boss 与同事实时态）、`[BOARD]`、`[NOTES]`/`[FACTS]`（有则显示）、`[TASKS]`（仅展开 `Current` 与 `Next`，重锚时顺带附当前 `Plan`，超长正文落盘至 `.pi/steward/tasks/<taskId>.md`，全员可调 `get_task({ taskId? })` 查看完整列表或全文）。
  - `[TEAM]` 可见范围：
    - **部长**：`boss` + 本部门全员 + 其他所有部门的部长；
    - **部门内普通成员**：`boss` + 本部门全员；
    - **直属 boss 成员**：`boss` + 其他直属成员 + 所有部门的部长。
  - **重锚时机**：`LiveContext` 在慢变 scope 未变时跨轮原地冻结（`agent_settled` 与日常 `plan` 更新均不触发重锚），仅在新增/修订/结单任务、`board.md` 或个人笔记变更、团队编制增删、卡死告警、压缩或切换分支时，删除旧位置老块并在最新消息之后插入新块，死守 GPT/OpenAI 前缀缓存。
  - 派活时不再向正文重复拼接 `board`、`notes` 或 `facts`，由状态块直接读取最新状态。
