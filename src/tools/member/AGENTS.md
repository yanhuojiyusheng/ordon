# src/tools/member

[index.ts](index.ts) 为 rack 按 `ROLE_TOOLS`、角色与部门归属装配员工工具（含共用 `../wait.ts`）：

- 全员工具：`get-task.ts` 读取本成员（及部长名下已派出）未结单任务纯 `goal` 列表与完整正文；`talk.ts`（支持可选 `taskId` 精准绑定返工目标）与 `report.ts` 根据成员角色及部门归属生成差异化工具描述与越级校验，通过回调把事件送到前台处理。
- 部长专属工具：`create-task.ts`（`{ target, goal, ... }`，限本部门成员与其他现任部长）、`finish-task.ts`、`worktree.ts`（限本部门 `list`/`show`/`drop`/`prune`，不含 `merge`）、`hire.ts`、`fire.ts`、`note.ts`（`{ target, text }`）。
- [request.ts](request.ts) 生成管理请求编号并构造提交失败的返回值。

Node 可直接加载本目录源码，值导入使用 `.ts` 扩展名。
