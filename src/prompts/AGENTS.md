# src/prompts

集中存放 boss 与各角色的统一 Markdown 提示词模板，以及加载、填充变量和拼装项目补充的代码。

## 文件与约定

- [boss.md](boss.md)、[member.md](member.md)、[manager.md](manager.md)、[worker.md](worker.md)、[reviewer.md](reviewer.md)、[planner.md](planner.md) 各自存放对应角色的完整内置提示词（规则、工作流与风格合一，不再拆分为 rules 与 personas）。
- [boss.ts](boss.ts) 的 `buildBossPrompt()` 返回内置 boss 提示词，若用户项目存在 `.pi/steward/agents/boss.md` 则追加为补充说明。
- [roles.ts](roles.ts) 的 `rolePrompt()` 填充身份、部门、上级与角色段；若用户项目存在 `agents/<role>.md` 或 `agents/<name>.md` 则按需追加补充（同名时只加载一次）。
- [template.ts](template.ts) 按模块位置读取 UTF-8 模板。使用 `tsc --outDir` 时，将本目录下的 `*.md` 模板复制到产物的 `prompts/` 下。
