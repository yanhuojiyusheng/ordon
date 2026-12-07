# src/tools/boss

[index.ts](index.ts) 将各个前台工具（含共用 `../wait.ts`）注册到 Pi。其余文件各定义一个工具，处理参数校验和结果渲染，通过 `StewardRuntime` 执行操作：

- 计划与编制：`plan.ts` 维护自身根任务的 2～8 步三态个人执行清单（`{ note?, taskId?, steps }`、零弹窗、零 Token 回执 `"Plan updated"`、随会话树分支 `PlanEntry` 回退）、`hire.ts` 批量招人（空团队首批与满 10 人达 30% 增幅走无时限审批，其余免审入册；直属超 5 人附建部建议）、`fire.ts` 批量暂离归档、`dept.ts` 组织架构调整（建部门/子部门、调动成员归属、换任/补任部长，自动重绑并静默通知）。
- 任务与对话：`create-task.ts` 正式建任务（含 `target: "boss"` 自建根任务与下属委派）、`update-task.ts` 就地修订未结单任务契约、`get-task.ts` 拉取实时忙闲与在途工单/执行计划（默认 `assigned`，附成员 `k/N` 步骤进度；可传 `section: "plan" | "all"` 或 `taskId`，对脚本开放）、`finish-task.ts` 验收结单下属工单及自身根单、`rework-task.ts` 显式打回返工（`{ taskId, text }`，重激活账本/重挂 worktree/重置 plan 并入队执行）、`talk.ts` 纯沟通与在途纠偏（`{ target, text, taskId? }`，不触发工单返工状态机）。
- 上下文与运行控制：`board.ts` 读写根看板（分层同步直属与一级部门，传 `department` 可只读查看直属一级部门或空缺代管子部门看板）、`note.ts` 写成员交接笔记（统一契约 `{ target, text, mode?: "append" | "replace" }`，默认追加）、`worktree.ts` 查看/本地合并/丢弃/清理隔离目录（不主动 `push`）、`pause.ts` 与 `resume.ts` 整体暂停或恢复工作成员。
