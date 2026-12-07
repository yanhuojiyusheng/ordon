# src/extension

负责将 Steward 接入 Pi 宿主：注册 Boss 前台工具、`/steward` 命令路由、会话与回合钩子、`/reload` 无缝状态交接、空团队首建只读门禁与 `LiveContext` 尾部保缓存注入。

## 职责与入口

- [steward.ts](steward.ts)：扩展主入口，挂载 Pi 生命周期钩子（`before_agent_start` / `context_with_system` / `tool_call` / `turn_start` / `turn_end` / `tool_result` / `agent_settled` / `session_start` / `session_shutdown`）、空团队门禁 `draftToolGate()`、Boss `codemode` 自动切换、前台回合级 Token 追踪与面板/全屏视图控制器。
- [commands.ts](commands.ts) & [command-help.ts](command-help.ts)：`/steward` 全量子命令解析、执行与名单渲染；`command-help.ts` 是 `-h`/`--help` 的单一事实源（编译期要求覆盖全部 `SUBCOMMANDS`）。
- [retention.ts](retention.ts)：`LiveContext` 管理 Boss 与成员会话的尾部唯一 `[STEWARD ACTIVE]` 块、真 LRU 会话缓存及双层重锚（强一致 `scope` 与 `requestReanchor()` 立刻重锚；弱一致 `lazyScope` 搭外部压缩便车或超轮次兜底；Signal 3 静默折叠走短兜底防二次击穿；前缀校验仅覆盖 `0 .. anchorIndex - 1`）。
- [plan-entry.ts](plan-entry.ts)：在会话树读写自定义条目 `steward-plan`，使 Boss 根任务与 `Plan` 随 `/tree` 分支自动回滚。
- [session-id.ts](session-id.ts)：`liveSessionId(ctx)` 解析当前会话唯一 ID（隔离 `/new` 与未持久化会话，与落盘路径解耦）。

## 开发规范与硬约束

- **双入口口径对齐**：模型侧受空团队 `draftToolGate` 约束（拦写文件/非只读命令与对成员 `create_task`/`talk`，放行自建根单、`plan`、`hire`），`/steward` 用户命令可直接操作；修改门禁或状态变更时必须核对两条路径。
- **`tool_call` 参数读取与事件类型**：统一经 `toolCallArgs()` 读取事件参数（`input` 优先、`args` 兜底），禁止在钩子里用 `as` 强转抹平 SDK 事件结构变更（受 `check-docs.mjs` 静态断言校验）。
- **`/reload` 与生命周期约束**：跨重载交接缓冲与中止态的关键判断窗口内**严禁跨 `await`**；`input` 拦截仅处理 `source === "interactive"`（避免把内部 `followUp` 回执误判为用户输入）；`session_shutdown` 必须取消 Boss `wait` 定时器并刷盘累计活跃时长。
- **缓存与 `turn_end` 冲刷约定**：禁止在 `agent_settled` 无条件调用 `live.clear()`（跨轮原地冻结保前缀缓存，仅在压缩/切分支时清理）；`turn_end` 钩子须跳过 `aborted` 回合，仅在正常回合结束时冲刷 Boss `steerBatcher`。
