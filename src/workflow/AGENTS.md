# src/workflow

负责任务编排。这里放 `Task + Plan` 生命周期、组队与派活、任务级 git worktree 隔离与合并清理，以及跟踪进度、按派活来源逐级路由回执的代码。

## 文件与约定

- [runtime.ts](runtime.ts) 的 `StewardRuntime` 作为总控壳组装项目配置、花名册、rack 池、状态跟踪、动态状态块与门禁查询，核心逻辑拆为三个领域控制器与共享类型：
  - [runtime-types.ts](runtime-types.ts)：共享运行态类型、`RuntimeHost` 宿主接口及 `messageFrom` / `replyRoute`。
  - [runtime-roster.ts](runtime-roster.ts)：`RosterController`，管部门建制、雇佣与审批（`hire()` / `approveHire()` / `rejectHire()`）、停活/压缩、暂离归档与召回、部长空缺交接。
  - [runtime-delivery.ts](runtime-delivery.ts)：`DeliveryController`，管等待屏障（`wait`）、卡死告警、回执与 `report` 逐级路由以及主管委派事件处理。
  - [runtime-tasks.ts](runtime-tasks.ts)：`TaskController`，管统一未结单任务账本（`tasks.json` v2）、建单（含 Boss 自建根单与非写并行激活）、`update_task` 就地修订、`plan` 零重锚更新、`talk` 隔离返工、取消中止、`finish_task` 结单及三阶段执行管道。
- [worktree.ts](worktree.ts) 管并行写任务与嵌套部门主分支（`kind: "department"`，`departmentWorktreeId` 生成无碰撞 ASCII 标识）的隔离、同步与验收。支持指定 `baseDir` 从父部门工作树切出子 worktree（记录 `parentPath` / `parentTaskId`），`mergeWorktree` 自动合回 `parentPath` 或根仓 `root`，`syncWorktree` 支持在部门工作树内拉齐上级最新基线并在冲突时保留现场供部门自解。预览和自动提交过滤 Steward 状态目录，合并前核对目标分支与工作区干净度，冲突保留现场。
- [handover.ts](handover.ts) 管部长空缺期间的收件箱：`vacate()` 记下谁离任、`push()` 按部门落盘（`handover.json`）、`readHandover()` 按到达顺序读出待交接消息，`acknowledgeHandover()` 在 rack 确认消息已写入成员会话后逐条清除。补任、召回及项目恢复会尝试投递积压。
- [suspend.ts](suspend.ts) 管暂离归档：`collectArchive()` 把「停下时手上的活」（running / 排队 / 已出报告 + 摘要）写成 `archive/<name>-<时间>.md`，解散部门时另写整部门清单；召回依据是同名快照 `team.recalls`（30 分钟按实际时间算，随项目保存，逾期 `expireRecalls()` 落进 `team.archived`）。
- [task-plan.ts](task-plan.ts) 校验与渲染全员共用的 2～8 步三态 `Plan` 模型（硬拒单步滥用、兼容 Codex 字段/状态归一化、返回 `"Plan updated"` 常量回执）。[plan-state.ts](plan-state.ts) 维护当前任务、自改计数与 Boss 状态块装配。[readonly.ts](readonly.ts) 提供空团队首建期只读命令严格白名单与 Linux `bwrap` 只读沙箱包装。[inject.ts](inject.ts) 组装注入 boss 与成员会话的 `[STEWARD ACTIVE]` 动态状态块及分层 `[BOARD]`（本级看板正文纳入强一致 `scope`，上一级看板经 `summarizeBoardOutline` 抽标题大纲纳入 `lazyScope`，改上级正文不动标题零重锚），`Plan` 与 `facts` 不纳入指纹。
- [task-store.ts](task-store.ts) 的 `TaskStore` 管理 `.pi/steward/tasks.json`（v2）统一任务账本与在途运行快照，跨进程加锁读写并兼容迁移旧账本。[task-journal.ts](task-journal.ts) 提供原前台会话未完成派活的恢复判断，关闭 Pi 时暂停任务，用户说「继续」后在原会话恢复。[task-history.ts](task-history.ts) 以独立短锁追加并自动压缩 `.pi/steward/logs/task-history.jsonl` 结单历史。
- [wait-barrier.ts](wait-barrier.ts) 管理 `wait({ mode: "all" })` 汇聚屏障与 1 小时兜底唤醒。[followup-batch.ts](followup-batch.ts) 的 `FollowUpBatcher` 暂存运行中上级的非紧急 `followUp`（满 5 条合并转 `steer`，否则在本轮结束时一次送达），`SteerBatcher` 暂存 `boss` 回合进行中的多路 `steer` 并在 `turn_end`（或兜底 `agent_settled`）合并为一条一次性注入。
- [report.ts](report.ts) 生成任务编号、控长写入交接笔记（`appendBoundedNote`）、抽取紧凑回执摘要并渲染任务报告（旧 XML 拼接函数仅作兼容导出）。[facts.ts](facts.ts) 在任务结算时抽取并持久化已完成事实（`facts.json`），新任务启动或 worktree 丢弃/合并时同步维护。
- [brief.ts](brief.ts) 组装与合并（`mergeTaskBrief`）任务紧凑键值契约，并在剥离 `file:line` 行号后做并行写文件边界重叠检测。[repo-map.ts](repo-map.ts) 生成本地免费仓库骨架（`map.md`）。
- [worktree-coordinator.ts](worktree-coordinator.ts) 协调并行写任务与嵌套部门主分支（`departmentWorktreeOf` / `ensureDepartmentWorktree` 按需懒建、`syncWorktree` 拉齐基线、`isolateFor` 自动绑定本部门主分支基线）的隔离锁、目录切换与逐级验收合并。
- [metrics.ts](metrics.ts) 记录每任务结算指标（`logs/metrics.jsonl`）并生成纯文本成本摘要。[task-usage.ts](task-usage.ts) 的 `TaskUsageTracker` 维护成员会话级的用量水位线与活跃任务桶，覆盖非写并行任务、提前交卷队列单与返工轮次，保证 Token 守恒且杜绝并发归零。[token-trace.ts](token-trace.ts) 持久化并聚合脱敏的回合级 Token 消耗、缓存失配与压缩税追踪（`logs/token-trace.jsonl`）。
- [status.ts](status.ts) 处理 rack 事件和成员状态（含跨重启/暂停累计活跃时长）。实时文本和工具详情留在内存，状态落盘经 `redactStatus`；进程重启 `hydrate()` 时从各成员 session 文件（`sessions/<name>.jsonl`；名字与代次同形时是 `sessions/<name>/<代次>.jsonl`）尾部仅往内存恢复最近输出与单行预览（工具调用只还原工具名，不回写 `status/*.json`）。
