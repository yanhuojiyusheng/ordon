# src/workflow

负责任务编排。这里放计划确认、组队与派活、任务级 git worktree 隔离与合并清理，以及跟踪进度、按派活来源逐级路由回执的代码。

## 文件与约定

- [runtime.ts](runtime.ts) 的 `StewardRuntime` 按项目编排计划、雇佣、派活和回执，调用 `src/prompts/` 拼装成员提示词，负责写任务报告并通知 boss。
- [worktree.ts](worktree.ts) 管并行写任务的隔离：`needsIsolation()` 判要不要开（非 git 或单人写回退主目录），`createWorktree()` / `mergeWorktree()` / `removeWorktree()` 走建、合并、清理；手工建时主目录有未提交改动就拒绝，并行派活传 `allowDirty` 放行（前一个写者可能已改脏主目录），合并冲突不 abort 就地留现场。
- [plan.ts](plan.ts) 校验和渲染计划草案。[inject.ts](inject.ts) 组装注入 boss 会话的运行状态。
- [status.ts](status.ts) 处理 rack 事件和成员状态。实时文本和工具详情留在内存，状态落盘经 `redactStatus`。
