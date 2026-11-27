# src/rack

负责在指定工作目录（含任务 worktree）中运行成员会话。这里放子进程和会话管理，以及向成员传递任务、向前台回传执行事件的通信代码。

## 文件与约定

- [host.ts](host.ts) 的 `RackPool` 管理子进程、请求和成员会话归属。[rack.ts](rack.ts) 在子进程中运行成员 `AgentSession`，回传事件。
- [rack-protocol.ts](rack-protocol.ts) 定义 JSONL 协议。调整消息或角色工具集时，同步核对 `rack.ts` 的实现及两处 `ROLE_TOOLS`。
- `host.ts` 按同目录查找 `rack.ts` 或 `rack.js`。源码可由 Node 直接执行，`rack.ts` 不引入仓库内模块。
