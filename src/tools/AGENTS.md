# src/tools

按工具拆分模型可调用的参数、描述和执行函数。

- [boss/](boss/AGENTS.md) 装配前台 boss 工具。
- [member/](member/AGENTS.md) 装配 rack 内的员工工具。
- [wait.ts](wait.ts) 定义共用的 `wait`（默认 `mode: "any"` 流水线模式，内置 1 小时兜底唤醒；boss 与部长可显式传 `mode: "all"` 开启汇聚屏障）。前台和 rack 各自管理计时和取消。
- 控制流、弹窗、交互状态与破坏性管理工具有双侧对称的 `exposure: "model-only"`（`wait`、`plan`、`hire`、`fire`、`dept`、`worktree`、`update_task`、`finish_task`、`rework_task`、`talk`、`report`、`pause`、`resume`），禁止在 `codemode` 脚本内嵌套调用；纯只读 `get_task` 对脚本开放以便批量查询。
