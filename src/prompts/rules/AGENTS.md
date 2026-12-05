# src/prompts/rules

存放系统提示词的硬规则模板，由上层 TypeScript 模块加载并拼装。

- [boss.md](boss.md) 描述 boss 的调研、计划、组队、默认委派派活与验收流程。
- [member.md](member.md) 定义成员身份、动态状态块 `[STEWARD ACTIVE]` 约定、汇报路由和共用的说话方式。拼装时（`src/prompts/roles.ts` 的 `rolePrompt()`）填充 `{{identity}}`、`{{name}}`、`{{codename}}`、`{{role}}`、`{{up}}`、`{{talkScope}}` 和 `{{roleRules}}`。
- [manager.md](manager.md) 描述主管的部门边界、五项协作动作与协调验收职责，作为 manager 的 `roleRules` 拼入，只填 `{{department}}`；其余角色模板（worker.md / reviewer.md / planner.md）不含占位符。
- [worker.md](worker.md) 描述实现、验证与交付要求。
- [reviewer.md](reviewer.md) 描述审查职责和越级汇报条件。
- [planner.md](planner.md) 描述规划产出和越级汇报条件。
