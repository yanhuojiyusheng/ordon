# src/prompts

集中存放 boss 与成员的 Markdown 提示词模板，以及加载、填充变量和拼装各层提示词的代码。

## 文件与约定

- [rules/](rules/) 存放包内硬规则，包括 boss 流程、成员共用规则和各角色职责。
- [personas/](personas/) 存放各角色的默认性格与风格。
- [boss.ts](boss.ts) 的 `buildBossPrompt()` 拼装 boss 规则与人设，优先使用用户项目的 `.pi/steward/agents/boss.md`。
- [roles.ts](roles.ts) 的 `rolePrompt()` 填充身份、部门和上级，依次拼装硬规则、角色人设和成员人设。用户项目的 `agents/<role>.md` 可覆盖默认角色人设，`agents/<name>.md` 叠加个人人设。同名时只加载一次。
- [template.ts](template.ts) 按模块位置读取 UTF-8 模板。使用 `tsc --outDir` 时，将 `rules/` 和 `personas/` 复制到产物的 `prompts/` 下。
