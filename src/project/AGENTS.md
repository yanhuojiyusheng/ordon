# src/project

统一管理用户项目里 Steward 的文件布局和配置。这里放状态、报告和会话等文件的路径规则，以及配置读取和默认值处理。

## 文件与约定

- [paths.ts](paths.ts) 的 `stewardPaths` 统一派生项目状态路径，锁放在状态目录之外的 `.pi/steward-locks/`，清除状态时保留。该文件还包含 `stewardPaths` 派生的全部路径。仅在 `.pi/steward/` 不存在且 `.steward/` 已存在时使用旧路径。清除状态前，`worktreeArtifacts()` 检查两个布局中的待验收工作树和索引。
- 会话路径包含成员代次，首代沿用原文件名。拼接来自输入的成员名或任务 ID 前，用 `assertSafeName` 校验。
- [lock.ts](lock.ts) 提供跨进程文件锁：`acquireProjectLock` 管 checkout 的共享/独占锁，`withStateLock` 把花名册、审批、交接的读改写串行化，并在同一调用栈里可重入。
- [config.ts](config.ts) 的 `loadConfig` 读取配置。缺失文件或不合法字段使用默认值，读取失败、JSON 解析失败或顶层类型错误会报告路径。
