# src/project

统一管理用户项目里 Steward 的文件布局和配置。这里放状态、报告和会话等文件的路径规则，以及配置读取和默认值处理。

## 文件与约定

- [paths.ts](paths.ts) 的 `stewardPaths` 统一派生项目与指定团队的状态路径（默认团队 `default` 沿用 `.pi/steward/`，命名团队隔离在 `.pi/steward/teams/<name>/`，指针文件为 `.pi/steward/active-team`，支持 `PI_STEWARD_TEAM` 覆盖；各团队各自持有独立的 `logs/`、`boards/`（部门看板 `.pi/steward/boards/<dept>.md`，由 `departmentBoardFile` 做可逆防穿越编码）与 `metrics.jsonl`、`task-history.jsonl`、`timeline.jsonl`、`token-trace.jsonl`，同时提供 `legacyLogFile` 兼容读取旧路径），锁放在状态目录之外的 `.pi/steward-locks/`（命名团队在 `.pi/steward-locks/teams/<name>/`），清除状态时保留。`.pi/steward/` 已有花名册或多团队记录时优先使用它，旧目录 `.steward/` 仅在新目录为空骨架时回退。`wipeStewardState` 与 `worktreeArtifacts()` 均按当前团队隔离，不会误删其他团队。
- 会话路径包含成员代次，首代沿用原文件名。拼接来自输入的成员名或任务 ID 前，用 `assertSafeName` 校验。
- [lock.ts](lock.ts) 提供跨进程文件锁：`acquireProjectLock` 管 checkout 的共享/独占锁，`withStateLock` 把花名册、审批、交接和未完成任务的读改写串行化，并在同一调用栈里可重入。
- [config.ts](config.ts) 的 `loadConfig` 与 `loadConfigForHost` 按三层继承合并配置：用户级 `~/.pi/steward/config.json` → 项目级 `.pi/steward/config.json` → 命名团队专属 `.pi/steward/teams/<name>/config.json`（后者优先；全局配置损坏时宿主可降级启动并给出告警，项目/团队配置损坏照常报错）。缺失或不合法字段回退默认值。
- [crash-log.ts](crash-log.ts) 负责写入全局崩溃日志（默认 `~/.pi/steward/logs/crash.log`，2 MiB 自动轮转 `.1`，支持 `PI_STEWARD_CRASH_LOG` 覆盖/禁用）；运行时依赖只有 `node:*` 内置模块，外加同样 strip-types 安全的 [lock.ts](lock.ts)（轮转短锁）与 [../workflow/report.ts](../workflow/report.ts) 的 `clipText`（首行摘要裁剪），二者都用 `.ts` 后缀导入，便于 `rack.ts` 在 `--experimental-strip-types` 下直跑加载。
- [tmp-cleanup.ts](tmp-cleanup.ts) 的 `markManagedTempDir` 在创建系统临时目录时写入 `.steward-tmp-owner.json` 归属标记；`sweepStaleTempDirs` 只清理带该标记（标记须为小于 4 KB 的普通文件，符号链接等一律不认）、超过 30 分钟无写入（含嵌套子目录，超出扫描深度仍可能有新内容时保守保留）且无活跃 `.pi/steward-locks/*.sqlite` 锁的目录，带数量与耗时预算保护。`steward-*` / `pi-steward-*` 前缀仅是预筛，不能当归属凭据。
