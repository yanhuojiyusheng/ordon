# src/tools/boss

[index.ts](index.ts) 将各个工具注册到 Pi。其余文件各定义一个工具，处理参数和返回结果，通过 `StewardRuntime` 执行操作：`create-task.ts` 正式建任务、`finish-task.ts` 验收结单、`talk.ts` 发送非阻塞对话、`board.ts` 维护全员共享黑板、`propose-plan.ts` 调用计划确认对话框（由扩展入口记录会话分支状态）、`worktree.ts` 供 boss 在本地验收查看、合并或丢弃隔离 worktree（不主动 `push`）。
