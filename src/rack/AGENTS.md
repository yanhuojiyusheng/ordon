# src/rack

负责在指定工作目录（含任务 worktree）中运行成员会话。这里放子进程和会话管理，以及向成员传递任务、向前台回传执行事件的通信代码。

## 文件与约定

- [host.ts](host.ts) 的 `RackPool` 管理子进程、请求和成员会话归属。[rack.ts](rack.ts) 在子进程中运行成员 `AgentSession`（同进程共享 `ModelRuntime`，为只读角色 `reviewer` 及 git 仓内尚未驻留部门工作树的 `manager` 按配置启用 Linux `bwrap` 只读 `bash` 沙箱，并按配置启用员工侧 `codemode`），回传事件。
- 会话重绑等成员空闲后复用原会话；隔离任务收尾通过 `release-dir` 立即释放 worktree 会话与锁，下次派活惰性冷启。交接带持久化消息 ID，rack 确认写入并对重试去重。停活撤销在跑、排队和正在准备的输入，保留成员会话。
- `wait` 结束模型轮，保留待回执的派活。回执、交接及用户追问送入原任务会话，到期只唤醒一次。等待期间暂停派活的执行超时计时，非等待期间按活跃事件自动续期超时，rack 退出时取消等待。成员运行中收到的多路 `steer` 暂存于 `pendingSteers`，在 `turn_end` 边界（或兜底 `agent_settled`）以 `\n\n---\n\n` 合并为一条一次性注入。
- [rack-protocol.ts](rack-protocol.ts) 定义前台与 rack 共用的 JSONL 协议、`createPromptGate`、`createSteerQueue`、`checkMemberWait` 和 `ROLE_TOOLS`。员工工具由 [tools/member/](../tools/member/AGENTS.md) 提供。
- [model-spec.ts](model-spec.ts) 解析角色级与成员级模型及思考强度配置（支持 `provider/id`、裸 `id` 与 `:thinking` 后缀，无法解析或无凭证时回退默认模型并告警）。
- [member-cwd.ts](member-cwd.ts) 将成员会话的易变 worktree 路径从顶部系统提示词剥离（`before_agent_start` 稳定 `cwd` 并将目录内 `AGENTS.md`/本地 `skills` 路径归一为相对路径，`context_with_system` 剔除 `sections.cwd`），把真实 `ctx.cwd` 注入尾部 `[STEWARD ACTIVE]` 的 `[CWD]` 段并纳入强一致 `scope`（切换目录立刻重锚尾部块，保住顶部系统提示词与旧锚点前缓存）。
- [worktree-guard.ts](worktree-guard.ts) 在隔离 git worktree 内（及显式指向 steward worktree 路径的命令中）通过 `tool_call` 硬拦 `bash`/`powershell` 中的 `git stash`、包管理器依赖安装/改写命令、将 `node_modules` 整目录软链进当前工作树的 `ln -s`，硬拦越界改写主仓/他单 worktree 与 `node_modules/**`，并在 git 仓库中硬拦尚未切入部门 worktree 的 `manager` 直接 `write`/`edit` 根主目录（须先调 `worktree init` 切入部门主分支；非 git 仓放行），同时自动注入 `pnpm_config_verify_deps_before_run=false`。
- [trace-extract.ts](trace-extract.ts) 提取脱敏的回合级 Token 消耗、触发来源与 Bili/Pi 压缩归因；保持零 `.js` 相对运行时依赖，供 `rack.ts` 直跑与前台共用。元数据短串裁剪复用 [../workflow/report.ts](../workflow/report.ts) 的 `clipText`，该模块同样用 `.ts` 后缀导入且 strip-types 安全，不影响 rack 直跑。
- 成员在隔离 checkout 里工作时，rack 持该目录的共享锁直到换出或退出，前台退出也不释放。
- `host.ts` 按同目录查找 `rack.ts` 或 `rack.js`。Node 直接执行源码时使用 `.ts` 相对导入，`tsc` 编译时将它们改写为 `.js`。
- 源码直跑依赖编译期的 TypeScript 擦除能力：`host.ts` 的 `rackRuntime.typescriptSupported()` 只看构建期 `process.config.variables.node_use_amaro`（**不用** `process.features.typescript`：父进程带 `--no-experimental-strip-types` 会让它为 `false`，但子进程显式启用仍能跑）。发行版 Node 编译期关掉 Amaro 时 `ensure()` 预检直接拒绝并给出 `typeScriptEnvironmentHint()`（换官方 Node 或改用 `rack.js`），子进程以**非零退出码**并打出 Node 的完整报错行 `Error [ERR_NO_TYPESCRIPT]: Node.js is not compiled with TypeScript support` 时 `settle()` 才记下同一原因并**停止重拉**（只匹配错误码片段、`exit=0`、或普通日志里提一句该词，都照常重拉）：这不是偶发崩溃，退避重试只会刷满崩溃日志。编译产物 `rack.js` 不需要该能力，照常运行。
