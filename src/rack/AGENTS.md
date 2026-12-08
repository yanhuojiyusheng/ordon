# src/rack

负责在独立 Node 子进程中池化承载并隔离运行成员 `AgentSession`（主仓、部门工作树与任务 worktree），处理前后台 JSONL IPC、模型解析、路径剥离、只读沙箱与工作树写守卫。

## 职责与入口

- [host.ts](host.ts)：`RackPool` 与 `RackProcess` 管理子进程池、请求配对与反向同步 `member_rpc` 处理、成员归属、崩溃退避重拉、目录切换（`setMemberDir` / `releaseMemberDir`）、重绑（`rebindRole`）与超时诊断。
- [rack.ts](rack.ts)：子进程入口（在扩展加载期置位 `PI_STEWARD_IN_RACK=1` 防递归加载，加载完毕立刻清除避免泄漏给成员 `bash` 子进程），同进程共享 `ModelRuntime`，按 `ROLE_TOOLS` 装配成员工具，按配置启用员工侧 `codemode` 与 Linux `bwrap` 只读 `bash` 沙箱（`reviewer` 及 git 仓内未驻留部门工作树的 `manager`），并在成员运行中暂存多路 `steer`（`pendingSteers`）于 `turn_end`（或兜底 `agent_settled`）合并注入；新克隆成员首次启动检测到 `steward-clone-pending`（>50k token）时用其自身模型调 Pi `generateSummary` 压缩替换种子（失败降级保留 50k 兜底）。
- [rack-protocol.ts](rack-protocol.ts)：定义前后台 JSONL 协议帧（含反向 `member_rpc` / `member_rpc_reply` 及 `hello`/`spawn`/`cwd`/`rebind`/`context`/`prompt`/`handover`/`say`/`abort`/`release-dir`/`compact`/`wait-settled`/`status`/`dispose`/`shutdown` 与各类 `RackEvent`）、`ROLE_TOOLS`、`checkMemberWait`、`checkReadOnlyRoleToolCall`、`createPromptGate`、`createSteerQueue` 与 `sliceInflightAnswers`。
- [member-tasks.ts](member-tasks.ts)：供 `rack.ts` 注入 `get_task`/`plan`/`wait`/`report` 使用的轻量磁盘任务读取与空缺代管部门查询（不引入前台 `TaskStore`）。
- [model-spec.ts](model-spec.ts)：解析角色级/成员级模型与思考强度（`provider/id`、裸 `id`、`:thinking`），无凭证或无法解析时回退默认模型并告警。
- [member-cwd.ts](member-cwd.ts)：在 `before_agent_start` 稳定顶部 `cwd` 并归一化本地 `AGENTS.md`/`skills` 路径，在 `context_with_system` 剔除 `sections.cwd` 并按 `ROLE_PREAMBLES` 对齐各角色 Token 0 首段 `sections.preamble`，改为在尾部 `[STEWARD ACTIVE]` 注入 `[CWD]` 纳入强一致 `scope` 保前缀缓存。
- [worktree-guard.ts](worktree-guard.ts)：`tool_call` 硬护栏——在隔离 worktree 内（及指向 steward worktree 路径的命令中）硬拦 `git stash`、包管理器安装/改写依赖、`ln -s` 整目录软链 `node_modules`、越界改写主仓/他单 worktree/`node_modules/**`，并在 git 仓内硬拦未切入部门 worktree 的 `manager` 直写根主目录；自动注入 `pnpm_config_verify_deps_before_run=false`。
- [trace-extract.ts](trace-extract.ts)：提取脱敏的回合级 Token 消耗、触发来源与 Bili/Pi 压缩归因（前后台共用）。

## 开发规范与硬约束

- **源码直跑与 Amaro 预检红线**：`rack.ts` 及本目录所有运行时依赖模块必须保持 `--experimental-strip-types` 直跑安全（相对值导入用 `.ts` 后缀，不得引入 `.js` 相对值依赖或重宿主依赖）。`host.ts` 的 `typescriptSupported()` 只读编译期 `process.config.variables.node_use_amaro`（禁读受父进程标志影响的 `process.features.typescript`）；仅子进程非零退出且输出完整 `Error [ERR_NO_TYPESCRIPT]: Node.js is not compiled with TypeScript support` 时停止重拉。
- **超时预算三条契约**：`RackPool.prompt()` 的普通 prompt 没有 streaming/promptId，rack 要等 `submitPrompt` 跑完整轮才回正文，因此沿用 900s **模型结果预算**（`PROMPT_RESULT_TIMEOUT_MS`）；`insert` 只等「投递确认」ack，用 60s 短预算；**交接（`deliveryId`）不是投递确认**——`receiveHandover` 要等成员空闲后把消息真正写进会话 JSONL 才回执（交接簿靠这条凭证去重），因此单列 900s 预算（`HANDOVER_TIMEOUT_MS`，与 `insertAndWait`/`settled` 默认等待同量级），否则忙成员的合法交接会被 60s 误判成假失败并激励重复投递。跟踪式派活的投递 ack 与收口仍由 `settled` 走原契约，不得混用时限。
- **锁与重绑安全**：成员位于隔离 checkout 时，rack 独立持共享锁直到换出、`release-dir` 或进程退出（前台退出不释放）；运行中变更角色/上级只标脏（`markRoleDirty`），严禁强杀在途回合，等空闲后复用原会话文件重绑。
- **交接与 `wait`/`steer` 契约**：交接带持久化 ID，rack 确认落盘后去重；`wait` 期间暂停执行超时计时，非等待期按活跃事件续期；`abort` 必须同步清空 `pendingSteers`，`release-dir`/`wait-settled` 须校验 `pendingSteers` 已清空。
