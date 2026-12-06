# src/extension

负责将 Steward 接入 Pi。这里放用户命令、Pi 会话钩子、空团队首建只读门禁，以及向 boss 会话提供任务上下文的代码。Boss 工具定义位于 [tools/boss/](../tools/boss/AGENTS.md)，提示词与人设由 `src/prompts/` 拼装。

## 文件与约定

- [steward.ts](steward.ts) 注册 `/steward`、boss 工具和 Pi 会话钩子（含 `codemode` 模式内自动激活、前台回合级 Token 追踪、`ViewFeed` 与 `CostOverlayController` 挂载），将操作交给 `StewardRuntime`。boss 的 `wait` 在本进程内计时，会话退出时取消。原会话中的用户输入「继续」触发任务恢复。
- [commands.ts](commands.ts) 实现 `/steward` 子命令处理与名单渲染。[plan-entry.ts](plan-entry.ts) 读写会话分支上的 Boss `Plan` 快照（随 `/tree` 分支回滚）。
- [retention.ts](retention.ts) 的 `LiveContext` 管理 boss 与成员会话中单块 `[STEWARD ACTIVE]` 动态状态块的尾部锚定、真 LRU 会话缓存与双层 `scope` / `lazyScope` 搭便车重锚：强一致 `scope` 与 `requestReanchor()`（外部 `/steward` 命令或「继续」恢复）立刻重锚；弱一致 `lazyScope` 变更待显式 `compress` / `📦 [ACP]` 压缩或首次漂移后满 33 轮请求（`DEFAULT_LAZY_REANCHOR_TURNS`）时统一重锚，Signal 3 静默折叠降级则走搭便车 + 8 轮短兜底（`SIGNAL3_REANCHOR_TURNS`）防二次击穿（`DEFAULT_CACHE_TTL_MS` 暂设为 `Infinity` 禁用按时间猜过期），且前缀校验仅限 `0 .. anchorIndex - 1`。会话压缩或切换分支时清空跟踪状态。
- 修改入口时核对两条调用路径。空团队未完成首批入册时门禁拦截 boss 写文件/非只读命令及对成员的 `create_task`/`talk`（允许自建根单、`plan` 与 `hire`），用户命令可直接操作。雇佣额度审批由运行时处理。
