# src/project

统一管理用户项目内 Steward 的多团队目录布局、跨进程 SQLite 文件锁、三层配置继承、崩溃日志轮转与托管临时目录清理。

## 职责与入口

- [paths.ts](paths.ts)：`stewardPaths(cwd, teamName?)` 派生全部状态路径（所有团队统一隔离在 `.pi/steward/teams/<name>/`，默认团队在 `teams/default/`，跨进程锁统一隔离在 `.pi/steward-locks/teams/<name>/`；项目级 `config.json` 与指针 `.pi/steward/active-team` 留在 `.pi/steward/` 根下，支持 `PI_STEWARD_TEAM` 覆盖；部门看板 `boards/<dept>.md` 经 `departmentBoardFile` 可逆编码防穿越）。提供 `assertSafeName`、`legacyLogFile`、`wipeStewardState` 与 `worktreeArtifacts`。
- [lock.ts](lock.ts)：基于 `node:sqlite` 的跨进程锁——`withStateLock`（`state.sqlite`，同调用栈可重入）串行化花名册、审批、交接与任务账本读写；`acquireProjectLock` 管 checkout 共享/独占锁；`withWorktreeLockRegistry` 序列化 worktree 锁文件建删防 POSIX inode 竞态；`withPathLock` / `withFileLock` / `tryFileLock` 护单文件与日志轮转。
- [config.ts](config.ts)：`loadConfig` / `loadConfigForHost` 按「用户全局 `~/.pi/steward/config.json` → 项目级 `.pi/steward/config.json` → 命名团队专属 `config.json`」三层合并配置，缺失或非法字段回退默认值；用户全局坏 JSON 允许宿主降级启动并告警，项目/团队配置损坏必须报错。
- [atomic-file.ts](atomic-file.ts)：`replaceFileAtomic(tmp, target, write)` 独占创建同目录临时文件（`O_EXCL`，同名被占改私有随机名）→ `write(ownedTmp)` → rename；失败只清本次创建的临时路径并原样抛错，绝不凭「写前不存在」推断归属。目标已存在时沿用其 mode；目标不存在时以 `O_EXCL` inode 的实际 mode 为权威（POSIX 默认 ACL 可得到 0640，不能只用 umask 重算）。仅缺 owner 写位时临时补 `0o200`，写毕恢复权威 mode 再 rename；正常可写入口不额外 chmod，group/other 不放大。`writeFileAtomicIfAbsent` 的模板发布复用已打开的独占 fd 写入，umask 0222/默认 ACL 去 owner 写位时也不会重开 EACCES，最终 mode 沿用内核实际值。
- [crash-log.ts](crash-log.ts)：全局崩溃日志（默认 `~/.pi/steward/logs/crash.log`，2 MiB 自动轮转 `.1`，支持 `PI_STEWARD_CRASH_LOG` 覆盖或禁用）。
- [tmp-cleanup.ts](tmp-cleanup.ts)：`markManagedTempDir` 写入 `.steward-tmp-owner.json` 归属标记；`sweepStaleTempDirs` 仅清理带合法普通文件标记、超时无写入且无活跃锁的托管临时目录。

## 开发规范与硬约束

- **同步锁严禁异步**：`withStateLock` 通过 `NotPromise<T>` 在类型层禁止传入 `async` 回调，任何 SQLite 事务锁均严禁跨 `await` 持有（`test/project/invariants.test.ts` 的 L4 门禁静态检查）。
- **固定全局锁序**：同时需要历史锁与状态锁时，必须先持 `task-history.sqlite` 再以 `timeoutMs: 0` 请求 `state.sqlite`，严禁反向加锁引发死锁。
- **路径与锁空间隔离**：锁文件一律放在状态目录外的 `.pi/steward-locks/`；`state.sqlite` 与 `worktree-locks.sqlite` 是**常驻注册表**，任何清理都不得删除它们或换 inode（旧进程留在旧 inode 上持锁会双持；同名团队重建必须复用同一把锁）；`deleteTeamState` 完全不碰锁目录（只删团队状态目录与回退 active-team 指针），逐 tree 锁（`worktree-*.sqlite` 及 sqlite 附属文件）一律由既有工作树清理入口在 `withWorktreeLockRegistry` 注册表内回收，禁止绕过注册表直接 `rmSync`。凡拼接外部输入的成员名、团队名、部门名或任务 ID，必须先经 `assertSafeName` / `normalizeTeamName` / `departmentBoardFile` 校验或编码；清理团队前须检查 `worktreeArtifacts()`，存在未合并隔离目录时拒绝删除。
- **直跑兼容与归属防误删**：`crash-log.ts`、`lock.ts` 与 `atomic-file.ts` 属于 `rack.ts` 直跑依赖链，相对值导入须保留 `.ts` 后缀；`sweepStaleTempDirs` 不得仅凭目录名前缀删目录，符号链接标记一律拒认。
