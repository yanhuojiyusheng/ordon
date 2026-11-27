# src/prompts

负责集中管理 boss 和各角色的系统提示词与性格人设。提示词采用硬规则与人设分层叠加：流程门禁、工具权限和汇报格式始终由代码拼接，性格与专长支持在用户项目的 `.pi/steward/agents/` 下按角色和按成员覆盖。

## 文件与约定

- [boss.ts](boss.ts) 定义 `BOSS_RULES`、`DEFAULT_BOSS_PERSONA` 和 `buildBossPrompt()`，将硬规则与 `.pi/steward/agents/boss.md` 人设叠加。
- [roles.ts](roles.ts) 定义 `upOf()`、`DEFAULT_ROLE_PERSONAS`、`rolePrompt()` 和 `writeMemberPersona()`，按「硬规则 → 角色人设（`<role>.md`）→ 成员人设（`<name>.md`）」分层拼装。
- 修改人设加载时注意去重：当成员 `name` 与 `role` 同名时，不重复追加同一份文件。
