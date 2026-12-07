# src

[index.ts](index.ts) 是 pi 加载入口，扩展注册位于 [extension/steward.ts](extension/steward.ts)。

| 目录 | 职责 |
| --- | --- |
| [extension/](extension/AGENTS.md) | 接入 pi，注册 `/steward`、boss 工具和会话钩子。 |
| [tools/](tools/AGENTS.md) | 定义 boss 和员工的工具参数、描述与执行逻辑。 |
| [prompts/](prompts/AGENTS.md) | 存放 boss 与各角色的统一内置提示词及按需建制指引，拼装运行时提示词。 |
| [workflow/](workflow/AGENTS.md) | 编排只读首建期护栏、分层看板、雇佣、派活、返工、回执、运行状态与嵌套部门/任务 worktree。 |
| [team/](team/AGENTS.md) | 管理成员名册、角色与部门数据、雇佣审批及操作权限。 |
| [rack/](rack/AGENTS.md) | 管理执行成员会话的子进程，以及与前台的通信协议。 |
| [tui/](tui/AGENTS.md) | 处理终端输入、确认弹窗、状态面板，以及 `/steward view` 和 `/steward cost` 全屏视图。 |
| [project/](project/AGENTS.md) | 定义用户项目的状态文件布局、跨进程锁、配置合并与临时目录清理。 |
