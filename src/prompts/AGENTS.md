# src/prompts

The single place for the Boss and member roles' unique built-in Markdown prompt templates, the on-demand staffing guidance, and the static role-prompt assembly logic.

## Responsibilities and Entry Points

- Built-in templates: [boss.md](boss.md), [member.md](member.md), [manager.md](manager.md), [worker.md](worker.md), [reviewer.md](reviewer.md), and [explorer.md](explorer.md) each map to exactly one built-in prompt; [staffing-empty.md](staffing-empty.md) and [staffing-existing.md](staffing-existing.md) are injected hidden once only when the user dispatches a task via `/steward <task>`, and never stay resident in the top system prompt.
- [boss.ts](boss.ts): `buildBossPrompt()` loads `boss.md` and appends the active team's `.pi/steward/teams/<name>/agents/boss.md` (project-level `.pi/steward/agents/boss.md` is the boss-only fallback) on demand; `buildTaskStaffingPrompt()` assembles the one-shot staffing guidance based on whether the roster is empty.
- [roles.ts](roles.ts): `upOf()` computes the direct superior; `rolePrompt()` expands `member.md` + role template variables and appends `agents/<role>.md` / `agents/<name>.md` on demand (deduplicating same-name files); provides `readAgentPersona` / `writeMemberPersona`.
- [template.ts](template.ts): loads and caches UTF-8 templates by module-relative path.

## Development Rules and Hard Constraints

- **Character budgets and wording gates**: All 8 built-in templates are checked by `scripts/check-docs.mjs` for character caps and wording assertions (e.g. standing departments, the single-command `/tmp` lifecycle, and the `create_wf`/`update_wf`/`finish_wf`/`plan`/`deliver`/`report` constraints); always run `pnpm check:docs` after changing prompts.
- **Append only, never override, no reserved role names**: Team-level `.pi/steward/teams/<name>/agents/*.md` files are supplements only (the project-level `.pi/steward/agents/boss.md` stays a boss-only fallback) and must not override built-in hard rules; `writeMemberPersona` must not write personal persona files under the reserved role names `boss`/`manager`/`worker`/`reviewer`/`explorer`.
- **Static/dynamic separation with rebind sync**: This directory owns only the low-frequency identity closure (role, department, `up`, `talkScope`); all dynamic state flows through the trailing `[STEWARD ACTIVE]` block in `workflow/inject.ts`. Whenever an organization change alters a member's `up` or `parentDepartment`, the caller must trigger a session `rebind`.
- **Build artifact sync**: When compiling with `tsc --outDir`, copy every `*.md` template under this directory into the artifact's `prompts/` directory as well.
