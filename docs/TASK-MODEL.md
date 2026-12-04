# pi-steward 任务模型与动态状态块定稿

本文记录任务生命周期与全员 `[STEWARD ACTIVE]` 动态状态块重构后的核心契约。

## 1. 四个核心原语

| 工具 | 定位 | 权限（代码层 `authorize()` 硬拦） | 行为 |
| --- | --- | --- | --- |
| `create_task` | 正式派活（`{ target, goal, files?, context?, boundaries?, verify?, isolate? }`：建 `taskId`、落盘任务、紧凑挂进目标 `[TASKS]`、写任务可隔离 worktree） | **boss**：所有人；**部长（manager）**：本部门成员 + 其他现任部长；直属 boss 成员与普通成员无此工具 | `goal` 只写本次核心目标或核查点，选填项按需拼为紧凑 `- files / - context / - boundaries / - verify` 行（不注入 `<steward-map>`，`files` 支持 `file:line` 并在重叠检测时自动剥离行号）；将任务写入目标活跃任务表（非写角色直接 `active` 不堵队列；worker 若有在跑写任务则标 `queued`），向目标会话发极简触发消息 `[from <发活人>] 新增任务 <taskId>`，并在最新位置重锚 `[STEWARD ACTIVE]` 块。 |
| `talk` | 在途纠偏 / 阻断性单点澄清 / 打回返工（`{ target, text, taskId? }`，`model-only`，正文限 400 字内） | **全员拥有**，按角色与直属身份硬鉴权（草案期、暂停态、越权或自发自收统一返回 `status: "blocked"`）：<br>• **boss** → 所有团队成员（禁 `boss → boss`）<br>• **部长** → `boss` + 本部门所有成员 + 其他所有现任部长<br>• **部门内普通成员** → 本部门同事 + 本部门部长（**禁止 `talk` boss**）<br>• **直属 boss 成员** → `boss` + 其他直属成员 + 所有现任部长 | 禁催进度（用 `get_task`）、禁发长背景（用 `board`/`note`）、禁贴代码与原始日志、禁发「收到/好的」礼貌回执；支持 `AbortSignal` 取消透传，纯消息投递失败显式返回 `status: "error"`。若发送方是目标任务的派活人且任务处于 `pending_review`（或失败孤儿），会通过显式 `taskId`（或正文提及 `taskId`）在同一账本事务内重激活回 `active`、重挂隔离 worktree 并入队（多任务含隔离 worktree 时必须指定单条 `taskId`）。 |
| `report` | 向上级汇报（阶段进展 / 发现问题 / 完成待验收） | 所有非 boss 成员：<br>• 带 `taskId` 时路由给该任务的**派活人**；不带 `taskId` 时报给直属上级（本部门部长，无部门则 `boss`）。<br>• 越级 `to: "boss"`：`reviewer`/`planner` 随时可越级；普通 `worker` 仅允许 `severity: "critical"` 且必填 `reason`，送达 boss 时醒目标注并抄送在岗部长。 | `kind: "progress"` 同步进展；`kind: "blocker"` 告警/打破 `wait(all)`；`kind: "done"`（带 `taskId`，按角色模板精炼控制在 300 字内）将任务置为 `pending_review` 并唤醒派活人验收，**不自行删除任务**。 |
| `finish_task` | 正式验收结单（**单条与多条任务统一走它**） | **派活人（上级）或 boss**（直属 boss 成员与普通成员无此工具） | 支持成员工单（`t-xxx`，`outcome: "done" \| "cancelled"`，常规验收 `summary` 直接留空：写任务报告、记录 `task-history.jsonl`、沉淀共享事实、释放 worktree 绑定、从执行者 `[TASKS]` 删除该任务并重锚状态块，若关联 worktree 已空/已合入/已作废则提示调 `worktree` `drop`/`prune` 清理）以及 boss 自己的计划步骤（`step-N`，推进计划游标）。清空后成员 `[TASKS]` 写明「暂时无任务，可保持空闲（idle）」。 |

### 兜底规则
- 成员跑完一轮自然停下，若未调用 `wait` 且未对当前 `active` 任务调用 `report(kind="done")`，系统自动把其最后回复转给派活人并提示「任务尚未结单，确认无误请调 `finish_task` 或用 `talk` 打回」，避免静默丢消息。

## 2. 全员 `[STEWARD ACTIVE]` 动态状态块

boss 与所有成员共用 `LiveContext`（[retention.ts](../src/extension/retention.ts)）在 `context_with_system` 动态注入，**不落盘到 `.jsonl`，上下文里永远只保留 1 份**：

- **boss**：包含 `[GOAL]`、稳定编制 `[TEAM]`（全员，不含实时忙闲/工具名/在途工单）、`[TASKS]`（计划游标）、`[BOARD]`、`[NOW]`；实时忙闲与在途/待验收工单按需调 `get_task({ taskId?, section? })`（已出计划后默认返回 `section: "assigned"`，列表单行仅展示纯 `goal` 摘要；查完整计划传 `section: "plan"` 或 `"all"`）。
- **非 boss 成员**：包含 `[TEAM]`（首行固定 `总协调: boss`，其余按角色裁剪且不含 boss 与同事实时态）、`[BOARD]`、`[NOTES]`/`[FACTS]`（有则显示）、`[TASKS]`（仅展开 `Current` 与 `Next`，超长正文落盘至 `.pi/steward/tasks/<taskId>.md`，全员可调 `get_task({ taskId? })` 查看完整列表或全文）。
  - `[TEAM]` 可见范围：
    - **部长**：`boss` + 本部门全员 + 其他所有部门的部长；
    - **部门内普通成员**：`boss` + 本部门全员；
    - **直属 boss 成员**：`boss` + 其他直属成员 + 所有部门的部长。
  - **重锚时机**：`LiveContext` 在慢变 scope 未变时跨轮原地冻结（`agent_settled` 不再无条件清锚），仅在新增/结单本成员任务、计划步骤推进、`board.md` 或个人笔记变更、团队编制增删、卡死告警、压缩或切换分支时，删除旧位置老块并在最新消息之后插入新块，避免后台成员忙闲翻转或工具切换击穿 GPT/OpenAI 前缀缓存。
  - 派活时不再向正文重复拼接 `board`、`notes` 或 `facts`，由状态块直接读取最新状态。
