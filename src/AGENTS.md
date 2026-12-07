# src

[index.ts](index.ts) 是 Pi 加载入口（仅重导出扩展注册函数与命令工具），扩展主注册位于 [extension/steward.ts](extension/steward.ts)。

## 目录索引

| 目录 | 职责 |
| --- | --- |
| [extension/](extension/AGENTS.md) | 接入 Pi：`/steward` 子命令、会话钩子、空团队首建只读门禁、`LiveContext` 尾部保缓存与 `/reload` 交接。 |
| [tools/](tools/AGENTS.md) | 定义 Boss 与成员双侧模型工具参数、描述、校验与 `model-only` 隔离边界。 |
| [prompts/](prompts/AGENTS.md) | 存放 5 角色统一内置模板与按需建制指引，拼装静态角色提示词。 |
| [workflow/](workflow/AGENTS.md) | 编排 `StewardRuntime`、统一任务账本、分层看板、雇佣/派活/返工/结单、回执合并与嵌套 worktree。 |
| [team/](team/AGENTS.md) | 管理花名册并发合并、多级树形常驻部门、雇佣审批额度、统一鉴权 `authorize()` 与 30 分钟召回。 |
| [rack/](rack/AGENTS.md) | 池化运行成员 `AgentSession` 子进程、JSONL 协议、模型解析、目录剥离与 worktree/只读护栏。 |
| [tui/](tui/AGENTS.md) | 终端编辑面板、雇佣审批弹窗，以及 `/steward view` 与 `/steward cost` 全屏只读视图。 |
| [project/](project/AGENTS.md) | 管理多团队文件布局、SQLite 跨进程锁、三层配置合并、崩溃日志与托管临时目录清理。 |

## 开发规范与硬约束

- **单向分层依赖**：按 `extension/` → `tools/` → `workflow/` → `team/` + `rack/` + `tui/` → `project/` 向下依赖，禁止反向引用或绕过领域控制器直改磁盘状态。
- **源码直跑链规范**：`rack.ts` 直接导入的模块（`tools/member/*.ts`、`rack/*.ts`、`project/crash-log.ts`、`project/lock.ts`、`workflow/{report,task-plan,readonly}.ts`）在 `--experimental-strip-types` 下直跑，相对值导入必须保留 `.ts` 扩展名（`tsc` 编译时自动改写为 `.js`）。
- **鉴权与同步锁边界**：所有组织、任务、看板与 worktree 变更必须经 `team/authz.ts:authorize()` 校验；写入 `team.json` / `tasks.json` / `approval.json` / `handover.json` 必须在同步 `withStateLock` 内完成，禁止传异步回调。
