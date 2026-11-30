# src/extension

负责将 Steward 接入 Pi。这里放用户命令、Pi 会话钩子、计划确认门禁，以及向 boss 会话提供任务上下文的代码。Boss 工具定义位于 [tools/boss/](../tools/boss/AGENTS.md)，提示词与人设由 `src/prompts/` 拼装。

## 文件与约定

- [steward.ts](steward.ts) 注册 `/steward`、boss 工具和 Pi 会话钩子，将操作交给 `StewardRuntime`。boss 的 `wait` 在本进程内计时，会话退出时取消。原会话中的用户输入「继续」触发任务恢复。
- [commands.ts](commands.ts) 实现 `/steward` 子命令处理与名单渲染。[plan-entry.ts](plan-entry.ts) 读写会话分支上的草案记录。
- [retention.ts](retention.ts) 管理 boss 会话中动态上下文的保留和去重。会话压缩或切换分支时清空跟踪状态。
- 修改入口时核对两条调用路径。boss 工具 `hire`、`talk` 检查计划阶段，用户命令可直接操作。雇佣额度审批由运行时处理。
