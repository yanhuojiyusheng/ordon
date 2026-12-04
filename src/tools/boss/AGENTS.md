# src/tools/boss

[index.ts](index.ts) 将各个前台工具（含共用 `../wait.ts`）注册到 Pi。其余文件各定义一个工具，处理参数校验和结果渲染，通过 `StewardRuntime` 执行操作：

- 计划与编制：`propose-plan.ts` 提交编制计划弹窗确认（由扩展入口记录会话分支状态）、`hire.ts` 批量招人（按阈值免审入册或立无时限审批）、`fire.ts` 批量暂离归档。
- 任务与对话：`create-task.ts` 正式建任务（`{ target, goal, files?, context?, boundaries?, verify?, isolate? }`）、`get-task.ts` 按需拉取实时忙闲与成员工单（已出计划后默认 `assigned`，可传 `section: "plan" | "all"` 或 `taskId`）、`finish-task.ts` 验收结单成员工单或推进 `step-N` 游标、`talk.ts` 发送非阻塞对话或打回返工（`{ target, text, taskId? }`）。
- 上下文与运行控制：`board.ts` 读写全员共享黑板、`note.ts` 写成员交接笔记（`{ name, content }`）、`worktree.ts` 查看/本地合并/丢弃/清理隔离目录（不主动 `push`）、`pause.ts` 与 `resume.ts` 整体暂停或恢复工作成员、`finish.ts` 在全部任务结单后收尾。
