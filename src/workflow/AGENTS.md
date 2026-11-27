# src/workflow

负责任务编排。这里放计划确认、组队与派活、任务级 git worktree 隔离与合并清理，以及跟踪进度、按派活来源逐级路由回执的代码。

## 文件与约定

- [runtime.ts](runtime.ts) 的 `StewardRuntime` 按项目编排计划、雇佣、派活和回执，调用 `src/prompts/` 拼装成员提示词，负责写任务报告并通知 boss。雇佣审批分两步：`hire()` 只立申请（`raiseRequest()` 写盘、立刻返回），`approveHire()` / `rejectHire()` 才是用户的决定；首批未入册时 `hireBlock()` 放行 hire，`blockedByDraft()` / `blockedFromEditing()` 继续拦 talk、写文件与 `finish`。
- [worktree.ts](worktree.ts) 管并行写任务的隔离：`needsIsolation()` 判要不要开（非 git 或单人写回退主目录），`createWorktree()` / `mergeWorktree()` / `removeWorktree()` 走建、合并、清理；手工建时主目录有未提交改动就拒绝，并行派活传 `allowDirty` 放行（前一个写者可能已改脏主目录），合并冲突不 abort 就地留现场。
- [handover.ts](handover.ts) 管部长空缺期间的收件箱：`vacate()` 记下谁离任、`push()` 按部门落盘（`handover.json`）、`drain()` 在补任或**召回原部长**时按到达顺序取走并清空、`renderHandover()` 渲染成交接消息。为什么不塞进 `team.json`：那套「磁盘优先 + 内存补」的合并写已经为部门索引出过一次错，为一个纯追加收件箱再动它风险更大。
- [suspend.ts](suspend.ts) 管暂离归档：`collectArchive()` 把「停下时手上的活」（running / 排队 / 已出报告 + 摘要）写成 `archive/<name>-<时间>.md`，解散部门时另写整部门清单；召回依据是同名快照 `team.recalls`（30 分钟按实际时间算，随项目保存，逾期 `expireRecalls()` 落进 `team.archived`）。
- [plan.ts](plan.ts) 校验和渲染计划草案。[inject.ts](inject.ts) 组装注入 boss 会话的运行状态。
- [status.ts](status.ts) 处理 rack 事件和成员状态。实时文本和工具详情留在内存，状态落盘经 `redactStatus`。
