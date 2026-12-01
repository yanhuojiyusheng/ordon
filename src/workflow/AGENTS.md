# src/workflow

负责任务编排。这里放计划确认、组队与派活、任务级 git worktree 隔离与合并清理，以及跟踪进度、按派活来源逐级路由回执的代码。

## 文件与约定

- [runtime.ts](runtime.ts) 的 `StewardRuntime` 按项目编排计划、雇佣、派活和回执，调用 `src/prompts/` 拼装成员提示词，负责写任务报告并通知 boss。`hire()` 在状态锁内置申请，释放锁后打开审批，`approveHire()` / `rejectHire()` 在锁内复核并保存决定。首批未入册时可发起雇佣，写文件、派活和 `finish` 继续受门禁约束。
- [worktree.ts](worktree.ts) 管并行写任务的隔离和验收。创建时保存任务编号、基线分支和提交，重启后按磁盘索引与 Git 工作树恢复。预览和自动提交过滤项目内的 Steward 状态目录，分支历史已含这些目录的改动时保留工作树。合并前核对主目录分支，发生冲突时保留现场。`runtime.ts` 对同一成员串行派活，等 rack 确认成员退出隔离目录后才允许合并或丢弃。
- [handover.ts](handover.ts) 管部长空缺期间的收件箱：`vacate()` 记下谁离任、`push()` 按部门落盘（`handover.json`）、`readHandover()` 按到达顺序读出待交接消息，`acknowledgeHandover()` 在 rack 确认消息已写入成员会话后逐条清除。补任、召回及项目恢复会尝试投递积压。
- [suspend.ts](suspend.ts) 管暂离归档：`collectArchive()` 把「停下时手上的活」（running / 排队 / 已出报告 + 摘要）写成 `archive/<name>-<时间>.md`，解散部门时另写整部门清单；召回依据是同名快照 `team.recalls`（30 分钟按实际时间算，随项目保存，逾期 `expireRecalls()` 落进 `team.archived`）。
- [plan.ts](plan.ts) 校验和渲染计划草案。[plan-state.ts](plan-state.ts) 维护草案阶段与状态注入。[inject.ts](inject.ts) 组装注入 boss 与成员会话的 `[STEWARD ACTIVE]` 动态状态块（成员块按角色裁剪 `[TEAM]` 并承载最新 `[BOARD]` 与 `[TASKS]`，不含 `[PLAN]`）。
- [report.ts](report.ts) 生成任务编号、拼接交接与黑板上下文（及 `<steward-facts>`）、抽取紧凑回执摘要，并渲染任务报告。
- [facts.ts](facts.ts) 在任务结算时抽取并持久化已完成事实（`facts.json`），供同任务并行或后续派活自动共享，新任务启动或 worktree 丢弃/合并时同步维护。
- [brief.ts](brief.ts) 组装 `talk` 的结构化派活契约与目标符号轮廓。[repo-map.ts](repo-map.ts) 生成本地免费仓库骨架（`map.md`）与目标文件符号轮廓。
- [worktree-coordinator.ts](worktree-coordinator.ts) 协调并行写任务的隔离锁、目录切换与验收合并。
- [task-journal.ts](task-journal.ts) 记录原前台会话的未完成任务、派活顺序和已分配目录。`runtime.ts` 在关闭 Pi 时暂停任务，用户说「继续」后在原会话恢复。
- [status.ts](status.ts) 处理 rack 事件和成员状态。实时文本和工具详情留在内存，状态落盘经 `redactStatus`；进程重启 `hydrate()` 时从各成员的 `sessions/<name>.jsonl` 尾部仅往内存恢复最近输出与单行预览（工具调用只还原工具名，不回写 `status/*.json`）。
