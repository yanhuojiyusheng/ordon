# src/tools

按工具拆分模型可调用的参数、描述和执行函数。

- [boss/](boss/AGENTS.md) 装配前台 boss 工具。
- [member/](member/AGENTS.md) 装配 rack 内的员工工具。
- [wait.ts](wait.ts) 定义共用的 `wait`（默认 `mode: "any"` 流水线模式，内置 1 小时兜底唤醒；boss 与部长可显式传 `mode: "all"` 开启汇聚屏障）。前台和 rack 各自管理计时和取消。
- 控制流、弹窗与交互状态工具（`wait`、`plan`、`hire`、`update_task`、`get_task`、`finish_task`、`talk`、`pause`、`resume` 及部长侧 `worktree`、`dept`）声明 `exposure: "model-only"`，禁止在 `codemode` 脚本内嵌套调用。
