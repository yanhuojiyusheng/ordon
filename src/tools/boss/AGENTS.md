# src/tools/boss

[index.ts](index.ts) 将各个工具注册到 Pi。其余文件各定义一个工具，处理参数和返回结果，通过 `StewardRuntime` 执行操作。`propose-plan.ts` 调用计划确认对话框，由扩展入口记录会话分支状态；`worktree.ts` 供 boss 在本地验收查看、合并或丢弃隔离 worktree（不主动 `push`）。
