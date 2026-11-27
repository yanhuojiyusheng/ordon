# src/workflow

负责任务编排。这里放计划确认、组队与派活、任务级 git worktree 隔离与合并清理，以及跟踪进度、按派活来源逐级路由回执的代码。

## 文件与约定

- [runtime.ts](runtime.ts) 的 `StewardRuntime` 按项目编排计划、雇佣、派活和回执，调用 `src/prompts/` 拼装成员提示词，负责写任务报告并通知 boss。
- [plan.ts](plan.ts) 校验和渲染计划草案。[inject.ts](inject.ts) 组装注入 boss 会话的运行状态。
- [status.ts](status.ts) 处理 rack 事件和成员状态。实时文本和工具详情留在内存，状态落盘经 `redactStatus`。
