# src/workflow

负责 Steward 核心多智能体工作流编排：`StewardRuntime` 三控制器、统一任务账本（`tasks.json` v2）、嵌套部门与任务隔离 worktree、回执路由与合并、并发 Token 守恒分摊及暂停恢复。

## 职责与入口

- **运行时总控与三控制器**：
  - [runtime.ts](runtime.ts) 的 `StewardRuntime` 持有全部可变运行态并组装 `RuntimeHost`（含 `pauseWork`/`resumeWork` 串行队列、生命周期与 `shellGate`），核心逻辑拆为：
    - [runtime-types.ts](runtime-types.ts)：共享类型、`RuntimeHost`、`messageFrom` / `replyRoute`。
    - [runtime-roster.ts](runtime-roster.ts)：`RosterController`（雇佣审批、部门建制/调动/任免、两段停活、暂离归档与 30 分钟召回、空缺交接）。
    - [runtime-delivery.ts](runtime-delivery.ts)：`DeliveryController`（Boss 与部长缓冲合并、等待屏障、死锁/孤儿唤醒、回执与 `report` 逐级路由及成员管理事件派发）。
    - [runtime-tasks.ts](runtime-tasks.ts)：`TaskController`（建单、搭车并行、`update_task`、`plan`、`talk`、`rework_task`、`finish_task` 及三阶段执行管道）。
- **任务账本、契约与历史**：[task-store.ts](task-store.ts)（`tasks.json` v2 跨进程事务存储）、[task-journal.ts](task-journal.ts)（运行态投影、`isTaskReportSettled` 与按 `sessionId` 会话锁）、[task-history.ts](task-history.ts)（独立短锁追加与保留在途祖先链压缩）、[brief.ts](brief.ts)（紧凑键值契约与并行写重叠检测）、[facts.ts](facts.ts)（已完成事实抽取持久化）、[repo-map.ts](repo-map.ts)（仓库骨架 `map.md`）。
- **计划、注入与只读沙箱**：[task-plan.ts](task-plan.ts)（2～8 步三态校验与常量回执）、[plan-state.ts](plan-state.ts)（Boss 根任务与自改计数）、[inject.ts](inject.ts)（装配尾部 `[STEWARD ACTIVE]` 与分层 `[BOARD]`：本级正文入 `scope`，上一级经 `summarizeBoardOutline` 抽标题大纲入 `lazyScope`）、[readonly.ts](readonly.ts)（首建期只读白名单与 `bwrap` 沙箱）。
- **等待、合并、交接与归档**：[wait-barrier.ts](wait-barrier.ts)（`wait(all)` 汇聚屏障与 `detectWaitStalls` 死锁/孤儿检测）、[followup-batch.ts](followup-batch.ts)（`FollowUpBatcher` 暂存非紧急 `followUp` 满 5 条转 `steer`；`SteerBatcher` 暂存 Boss 回合中多路 `steer` 于 `turn_end`/兜底 `agent_settled` 合并注入）、[clone-seed.ts](clone-seed.ts)（`hire(..., { cloneFrom })` 的严格只读知识蒸馏与 `steward-clone-seed` 生成：剔除全部用户消息、思考、注入块及非只读/管理/bili 工具，≤50k 直落盘、>50k 记 `steward-clone-pending` 交 `rack.ts` 用新员工自身模型调 Pi 原生压缩；零非 `node:*` 运行时依赖，strip-types 安全）、[handover.ts](handover.ts)（部长空缺收件箱，补任、召回与恢复时重试交接并在 rack 确认写入后摘除）、[suspend.ts](suspend.ts)（暂离归档与部门看板快照）。
- **Worktree 隔离与协调**：[worktree.ts](worktree.ts)（并行写任务与嵌套部门主分支的切出、`node_modules` 共享投影、`mergeWorktree`、`syncWorktree`、`reviewBaseOf` 与保守清理）、[worktree-coordinator.ts](worktree-coordinator.ts)（按需懒建部门主分支、部长常驻绑定、部门下属基线继承与逐级验收合并）。
- **状态、报告与度量**：[status.ts](status.ts)（rack 事件处理、卡死判定、M13 脱敏落盘与启动 `hydrate()`）、[report.ts](report.ts)（任务号、脱敏、笔记 `appendBoundedNote` 与报告渲染）、[metrics.ts](metrics.ts)（结算指标与活跃墙钟并集）、[task-usage.ts](task-usage.ts)（会话级水位线精确分摊 Token，覆盖并发与提前交卷）、[token-trace.ts](token-trace.ts)（回合级脱敏轨迹持久化）。

## 开发规范与硬约束

- **事务、锁序与 Fail-Closed**：`TaskStore.mutate`、花名册、交接与归档必须遵循同步短锁与固定锁序（`task-history.sqlite → state.sqlite(timeoutMs: 0)`）；`finish_task` 校验未结后代时若历史损毁一律 fail-closed 阻断结单（兄弟部长互派免死锁）。
- **锁内工作量**：任务历史的压缩判定必须保持 O(行数) 的字节扫描（`countHistoryNewlines`），严禁在 `task-history.sqlite` 锁内整本 UTF-8 解码/切分历史：追加是热路径，锁内 ~3MB 解码会让锁饱和，多进程结单时 500ms 重试预算整轮落空并放弃写入（有告警但不静默）。
- **缓存与状态机边界**：`Plan` 与 `facts` 严禁纳入 `LiveContext` 的 `scope`/`lazyScope` 指纹；`rework_task` 不重置成员既有 `plan`；`talk` 绝不触发返工状态机；停机 `stopScheduling` 须在置 `stopped`/`closing` 前先执行 `preserveFollowUps()` 与 `flushActiveDurations()`。
- **Worktree 与 M13 安全**：合并/丢弃/清理 worktree 前必须确认目标不在运行中、无他进程或 rack 共享锁且无未合并子 worktree；合并始终仅在本地执行（内部部门主分支与 `syncWorktree` 走三路 `--no-ff` 保基线，根主分支默认走 `--squash` 线性单提交，同时识别 `MERGE_HEAD` 与 `.git/SQUASH_MSG` 冲突现场）且过滤 Steward 状态目录；状态落盘严禁含未脱敏工具参数，`hydrate()` 只写内存不回写 `status/*.json`。
