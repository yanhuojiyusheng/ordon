# src/prompts

集中存放 Boss 与各成员角色的唯一内置 Markdown 提示词模板、按需建制指引，以及静态角色提示词拼装逻辑。

## 职责与入口

- 内置模板：[boss.md](boss.md)、[member.md](member.md)、[manager.md](manager.md)、[worker.md](worker.md)、[reviewer.md](reviewer.md)、[planner.md](planner.md) 各自对应唯一内置提示词；[staffing-empty.md](staffing-empty.md) 与 [staffing-existing.md](staffing-existing.md) 仅在用户经 `/steward <任务>` 下发任务时单次隐藏注入，不常驻顶部系统提示词。
- [boss.ts](boss.ts)：`buildBossPrompt()` 加载 `boss.md` 并按需追加 `.pi/steward/agents/boss.md`；`buildTaskStaffingPrompt()` 按花名册是否为空拼装单次建制指引。
- [roles.ts](roles.ts)：`upOf()` 计算直属上级；`rolePrompt()` 展开 `member.md` + 角色模板变量并按需追加 `agents/<role>.md` / `agents/<name>.md`（同名去重）；提供 `readAgentPersona` / `writeMemberPersona`。
- [template.ts](template.ts)：按模块相对路径加载并缓存 UTF-8 模板。

## 开发规范与硬约束

- **字数与口径强门禁**：8 份内置模板均受 `scripts/check-docs.mjs` 字符上限与口径断言检查（如常驻部门、`/tmp` 单条命令生命周期、`create_task`/`rework_task`/`plan`/`report(done)` 约束），修改提示词后必须跑 `pnpm check:docs`。
- **只追加不覆盖，禁占保留角色名**：项目级 `.pi/steward/agents/*.md` 只能作为补充追加，不得覆盖内置硬规则；`writeMemberPersona` 禁止以 `boss`/`manager`/`worker`/`reviewer`/`planner` 保留角色名写入个人人设文件。
- **静动分离与重绑同步**：本目录只负责低频身份闭包（角色、部门、`up`、`talkScope`），动态状态一律走 `workflow/inject.ts` 的尾部 `[STEWARD ACTIVE]`；凡组织调整改变成员 `up` 或 `parentDepartment`，必须由调用方触发会话 `rebind`。
- **构建产物同步**：使用 `tsc --outDir` 编译时，必须将本目录下 `*.md` 模板一并复制到产物 `prompts/` 目录。
