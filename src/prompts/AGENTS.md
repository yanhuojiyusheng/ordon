# src/prompts

集中存放 boss 与各角色的统一 Markdown 提示词模板，以及加载、填充变量和按需注入指引的代码。

## 文件与约定

- [boss.md](boss.md)、[member.md](member.md)、[manager.md](manager.md)、[worker.md](worker.md)、[reviewer.md](reviewer.md)、[planner.md](planner.md) 各自存放对应角色的完整内置提示词。其中 `boss.md` 聚焦团队控制与成果把关。
- [staffing-empty.md](staffing-empty.md) 与 [staffing-existing.md](staffing-existing.md) 存放团队招募与编制评估指引，仅在用户经 `/steward <任务>`（或 `/steward start <任务>`）显式下发任务时，通过 `buildTaskStaffingPrompt()` 按当前花名册单次隐藏注入，避免占用常驻系统提示词。
- [boss.ts](boss.ts) 的 `buildBossPrompt()` 返回内置 boss 提示词，若用户项目存在 `.pi/steward/agents/boss.md` 则追加为补充说明；`buildTaskStaffingPrompt()` 按花名册是否为空拼装单次建制指引。
- [roles.ts](roles.ts) 的 `rolePrompt()` 填充身份、部门、上级与角色段；若用户项目存在 `agents/<role>.md` 或 `agents/<name>.md` 则按需追加补充（同名时只加载一次）。
- [template.ts](template.ts) 按模块位置读取 UTF-8 模板。使用 `tsc --outDir` 时，将本目录下的 `*.md` 模板复制到产物的 `prompts/` 下。
