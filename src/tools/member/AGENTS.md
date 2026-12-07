# src/tools/member

[index.ts](index.ts) 为 rack 按 `ROLE_TOOLS`、角色与部门归属装配员工工具（含共用 `../wait.ts`）：

- 全员工具：`plan.ts` 维护本成员激活任务的 2～8 步三态个人执行清单（`worker` 仅暴露 `{ note?, steps }` 极简双参，并行角色额外开放可选 `taskId`；通过 IPC 同步主进程内存与脱敏计数，零重锚保缓存）；`get-task.ts` 读取本成员（及部长名下已派出）未结单任务纯 `goal` 列表与完整正文（对脚本开放）；`talk.ts`（纯沟通/询问，不触发返工状态机）与 `report.ts`（`kind` 必填：`"done" | "progress" | "blocker"`）根据成员角色及部门归属生成差异化工具描述与越级校验，通过回调把事件送到前台处理。
- 部长专属工具：`board.ts`（读写本部门看板并自动分层同步，传 `department` 可只读查看直属子部门看板）、`create-task.ts`（`{ target, goal, ... }`，限本部门直属成员、直属子部门部长与同父级兄弟部长）、`update-task.ts`（就地修订自己派出的未结单工单）、`finish-task.ts`、`rework-task.ts`（显式打回自己派出的 `pending_review` 或在途工单返工）、`worktree.ts`（按需 `init` 本部门主分支、将本部门/直属子部门分支 `merge` 入本部门主分支、`sync` 拉齐上级基线，以及 `list`/`show`/`drop`/`prune`）、`dept.ts`（未达层级上限时在本部门下建直属子部门、调动非部长成员或任免直属子部长）、`hire.ts`、`fire.ts`、`note.ts`（统一 `{ target, text }` 契约，带署名追加）。
- [request.ts](request.ts) 生成管理请求编号并构造提交失败的返回值。

Node 可直接加载本目录源码，值导入使用 `.ts` 扩展名。
