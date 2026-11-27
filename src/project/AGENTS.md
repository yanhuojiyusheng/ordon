# src/project

统一管理用户项目里 Steward 的文件布局和配置。这里放状态、报告和会话等文件的路径规则，以及配置读取和默认值处理。

## 文件与约定

- [paths.ts](paths.ts) 的 `stewardPaths` 统一派生项目状态路径。仅在 `.pi/steward/` 不存在且 `.steward/` 已存在时使用旧路径。
- 会话路径包含成员代次，首代沿用原文件名。拼接来自输入的成员名或任务 ID 前，用 `assertSafeName` 校验。
- [config.ts](config.ts) 的 `loadConfig` 读取配置。缺失文件或不合法字段使用默认值，读取失败、JSON 解析失败或顶层类型错误会报告路径。
