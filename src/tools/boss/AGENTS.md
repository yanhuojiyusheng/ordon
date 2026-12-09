# src/tools/boss

[index.ts](index.ts) 注册前台 Boss 可调用的全部 Steward 工具（含共用 `../wait.ts`），其余文件各定义单一工具并直调 `StewardRuntime` 执行。

## 职责与入口

- **任务与执行计划**：[create-task.ts](create-task.ts)（含 `target: "boss"` 自建根单与直属梯队委派，受 `checkBossDirectCommandGate` 直属门禁与 `overrideManager` 保护）、[update-task.ts](update-task.ts)（就地修订契约）、[get-task.ts](get-task.ts)（只读忙闲/工单/计划查询，默认 `section: "assigned"`）、[plan.ts](plan.ts)（2～8 步三态清单，常量回执 `"Plan updated"`/`"Plan cleared"`，写 `PlanEntry` 随 `/tree` 回退）、[rework-task.ts](rework-task.ts)（显式打回返工，限 `REWORK_MAX_CHARS` 持久化进对方 `[TASKS]`、重挂 worktree 并保留原 `plan`）、[finish-task.ts](finish-task.ts)（校验无未结后代后验收结单）、[talk.ts](talk.ts)（纯沟通与在途纠偏，受直属指挥门禁保护）。
- **组织、看板、工作树与启停**：[hire.ts](hire.ts)（支持 `departments` 按常驻部门一次建部配齐部长与组员、`members` 招直属或混用，按门槛免审或挂无时限审批，支持 `cloneFrom`/`cloneFocus` 从 boss 或在岗成员继承严格清洗后的只读调研与近期结论；直属达 7 人附建部建议并由运行时以 `[from steward]` 系统身份主动提醒划分部门）、[fire.ts](fire.ts)（批量暂离归档与 30 分钟召回）、[dept.ts](dept.ts)（建部门/子部门、调动成员、任免部长、`dissolve` 安全解散空壳部门）、[board.ts](board.ts)（读写根看板，传 `department` 可只读查看直属一级或空缺代管部门看板）、[note.ts](note.ts)（`{ target, text, mode?: "append" | "replace" }`）、[worktree.ts](worktree.ts)（`list`/`show`/`merge`/`drop`/`prune`，根主分支 `merge` 默认 `squash` 线性单提交，支持 `message` 与显式 `strategy: "no-ff"`，仅本地合并）、[pause.ts](pause.ts) 与 [resume.ts](resume.ts)（整体暂停/恢复工作成员）。

## 开发规范与硬约束

- **账本先行与禁绕过运行时**：工单、花名册、看板与工作树变更必须经 `StewardRuntime` 事务入口落盘，严禁在工具实现中直接读写磁盘 JSON。
- **门禁与长度护栏**：`talk`、`rework_task`、`create_task` 等必须检查 `blockedByDraft()` 与 `TALK_MAX_CHARS` 等护栏；`talk` 绝不改动 `pending_review` 或触发返工状态机；`worktree` 严禁主动 `git push`。
- **文案与测试同步**：`hire`（常驻部门）、`fire`（代次隔离）、`get_task`（默认 `assigned`）、`talk`（`model-only` + 可选 `taskId`）的参数与描述受 `scripts/check-docs.mjs` 静态断言校验，修改后须同步验证。
