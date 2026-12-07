# src/tools

定义前后台双侧模型工具的参数 Schema、提示词级描述、执行分发与 `codemode` 隔离边界。

## 职责与入口

- [boss/](boss/AGENTS.md)：装配前台 Boss 工具，参数校验后直调进程内 `StewardRuntime`。
- [member/](member/AGENTS.md)：装配 `rack` 子进程内员工工具，经 `request.ts` 发 JSONL 事件提交前台校验执行（`get_task`/`plan` 的只读本地读取由 `rack.ts` 注入回调提供）。
- [wait.ts](wait.ts)：前后台共用的 `wait` 原语（默认 `mode: "any"` 流水线模式，内置 1 小时兜底唤醒；Boss 与部长可显式传 `mode: "all"` 启用汇聚屏障），计时与取消由前后台各自宿主管控。

## 开发规范与硬约束

- **`exposure: "model-only"` 双侧对称**：控制流、弹窗、交互状态与破坏性管理工具（`wait`、`plan`、`hire`、`fire`、`dept`、`worktree`、`update_task`、`finish_task`、`rework_task`、`talk`、`report`、`pause`、`resume`）必须在 `boss/`、`member/`、`wait.ts` 中对称标为 `exposure: "model-only"`，禁止在 `codemode` 脚本内嵌套调用（受 `scripts/check-docs.mjs` 强校验）；`get_task`、`create_task`、`board`、`note` 对脚本开放。
- **双侧参数与语义同构**：`boss/` 与 `member/` 中同名原语的参数契约、长度护栏（`TALK_MAX_CHARS`、`PLAN_MIN_STEPS..PLAN_MAX_STEPS`）与状态机边界（`talk` 不触发返工、`rework_task` 不重置 `plan`）必须保持严格一致。
