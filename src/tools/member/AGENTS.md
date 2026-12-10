# src/tools/member

[index.ts](index.ts) 在 `rack` 启动及重绑时按 `ROLE_TOOLS`、角色与部门层级动态装配员工工具（含共用 `../wait.ts`）。

## 职责与入口

- **全员工具**：[plan.ts](plan.ts)（2～8 步三态个人清单；成员统一开放可选 `taskId`，`worker` 单活跃时可省略、多活跃/恢复时显式指定，零重锚常量回执）、[get-task.ts](get-task.ts)（经 `rack.ts` 注入回调只读查看本人及部长派出未结工单）、[talk.ts](talk.ts)（纯沟通/询问，不触发返工）、[report.ts](report.ts)（`kind` 必填 `"done" | "progress" | "blocker"`，单活跃工单 `done` 自动绑单，按角色/层级动态生成描述与越级校验，`done` 约束 600 字内、reviewer 200 字内）。
- **部长专属工具**：[board.ts](board.ts)（读写本部门看板，传 `department` 只读查看直属子部门看板）、[create-task.ts](create-task.ts)（限本部门直属、直属子部长与同父级兄弟部长）、[update-task.ts](update-task.ts)、[finish-task.ts](finish-task.ts)、[rework-task.ts](rework-task.ts)、[worktree.ts](worktree.ts)（含本部门 `init` / `merge` / `sync` 及 `list`/`show`/`drop`/`prune`）、[dept.ts](dept.ts)（本部门下建子部门、调动非部长、换任子部长与 `dissolve` 解散空壳直属子部）、[hire.ts](hire.ts)（支持 `members` 招本部门直属及 `departments` 一次新建/扩编直属子部门，支持 `cloneFrom`/`cloneFocus` 克隆自己或管辖部门内成员）、[fire.ts](fire.ts)、[note.ts](note.ts)（仅追加，带署名）。
- **请求封装**：[request.ts](request.ts) 封装 `dispatchMemberRequest`（优先走 `callHost` 同步 `member_rpc`，单测无宿主时回退单向 `emit`）与请求失败返回值。

## 开发规范与硬约束

- **源码直跑红线**：本目录所有文件会被 Node `--experimental-strip-types` 下的 `rack.ts` 直接加载，**所有相对值导入必须保留 `.ts` 扩展名**，严禁引入前台运行时或 `TaskStore` 等重依赖。
- **同步鉴权落盘，严禁私自写盘**：`rack` 进程无直接改动花名册、公共账本或他人工作树的权限；所有写/管理工具必须经 `request.ts` 通过 `member_rpc` 交前台校验 `generation` 与 `authorize()` 落盘后在当轮 `tool_result` 同步回传真实结果。
- **角色/层级描述一致**：修改 `talk`、`report`、`plan` 等动态描述时，须覆盖根目录、一级部门与多级子部门三类位置，并保持与 `scripts/check-docs.mjs` 断言一致。
