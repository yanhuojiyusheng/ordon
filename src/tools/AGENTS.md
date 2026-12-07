# src/tools

定义前后台双侧模型工具的参数 Schema、提示词级描述、执行分发与 `codemode` 隔离边界。

## 职责与入口

- [boss/](boss/AGENTS.md)：装配前台 Boss 工具，参数校验后直调进程内 `StewardRuntime`。
- [member/](member/AGENTS.md)：装配 `rack` 子进程内员工工具，写状态与管理类工具经 `request.ts` 的 `member_rpc` 同步请求-响应通道交前台校验落盘并在当轮 `tool_result` 直接返回结果（`get_task`/`plan` 的只读本地读取由 `rack.ts` 注入回调提供）。
- [wait.ts](wait.ts)：前后台共用的 `wait` 原语（默认 `mode: "any"` 流水线模式，内置 1 小时兜底唤醒；Boss 与部长可显式传 `mode: "all"` 启用汇聚屏障），计时与取消由前后台各自宿主管控。

## 开发规范与硬约束

- **`exposure: "model-only"` 双侧对称**：除纯只读查询工具 `get_task` 对 `codemode` 脚本开放外，前后台其余全部写状态、控制流与管理工具（`wait`、`plan`、`hire`、`fire`、`dept`、`worktree`、`board`、`note`、`create_task`、`update_task`、`finish_task`、`rework_task`、`talk`、`report`、`pause`、`resume`）必须在 `boss/`、`member/`、`wait.ts` 中对称标为 `exposure: "model-only"`，禁止在 `codemode` 脚本内嵌套调用（受 `scripts/check-docs.mjs` 强校验）。
- **失败回执必须带 `isError`**：`get_task` 显式 `taskId` 查不到（含成员越权/不存在）时，必须与 `finish_task` / `worktree` / `dept` 对齐返回 `isError: true` 与 `details.ok: false`，严禁只回一句纯文本让模型把失败当成功；命中与列表态保持成功。
- **双侧参数与语义同构**：`boss/` 与 `member/` 中同名原语的参数契约、长度护栏（`TALK_MAX_CHARS`、`REWORK_MAX_CHARS`、`PLAN_MIN_STEPS..PLAN_MAX_STEPS`）与状态机边界（`talk` 不触发返工、`rework_task` 持久化 `lastReworkText` 且不重置 `plan`）必须保持严格一致；规则细则由 `src/prompts/*.md` 单一事实源承载，工具定义避免堆砌重复 `promptGuidelines`。
