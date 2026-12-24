# src

[index.ts](index.ts) is the Pi load entry (it only re-exports the extension registration function and command tools); the main extension registration lives in [extension/steward.ts](extension/steward.ts).

## Directory index

| Directory | Responsibility |
| --- | --- |
| [extension/](extension/AGENTS.md) | Pi integration: `/steward` subcommands, session hooks, the read-only gate for first-time empty-team setup, `LiveContext` tail cache retention and `/reload` handover. |
| [tools/](tools/AGENTS.md) | Declares the Boss and member tool parameters, descriptions, validation and the `model-only` isolation boundary on both sides. |
| [prompts/](prompts/AGENTS.md) | Holds the five-role shared built-in templates and the shared org/workflow partials, and assembles the static role prompts. |
| [workflow/](workflow/AGENTS.md) | Orchestrates `StewardRuntime`, the unified task ledger, layered boards, hire/dispatch/rework/finish, receipt merging and nested worktrees. |
| [team/](team/AGENTS.md) | Manages roster concurrent merge, the multi-level standing department tree, the hire approval quota, unified `authorize()` and the 30-minute recall. |
| [rack/](rack/AGENTS.md) | Pools member `AgentSession` subprocesses, the JSONL protocol, model resolution, directory stripping and the worktree/read-only guards. |
| [tui/](tui/AGENTS.md) | Terminal editor panel, hire approval dialog, and the `/steward view` / `/steward cost` full-screen read-only views. |
| [docs/](docs/reference-renderer.ts) | Renders the source-derived bilingual reference blocks (`/steward` subcommands, role tool matrix, live tool specs and `DEFAULT_CONFIG`) into `README.md` / `README.zh-CN.md` for `pnpm docs:sync`. |
| [i18n/](i18n/index.ts) | Minimal zero-dependency bilingual UI copy (`en` / `zh`) and `pickLang()` shared by cards and renderers. |
| [project/](project/AGENTS.md) | Manages the multi-team file layout, SQLite cross-process locks, three-layer config merge, crash logs and managed temp-directory cleanup. |

## Development rules and hard constraints

- **One-way layered dependencies**: dependencies flow `extension/` → `tools/` → `workflow/` → `team/` + `rack/` + `tui/` → `project/`; reverse references, or editing on-disk state while bypassing the domain controllers, are forbidden.
- **Source direct-run chain**: modules imported directly by `rack.ts` (`tools/member/*.ts`, `rack/*.ts`, `project/crash-log.ts`, `project/lock.ts`, `workflow/{report,task-plan,readonly}.ts`) run under `--experimental-strip-types`, so relative value imports must keep the `.ts` extension (`tsc` rewrites it to `.js` at compile time).
- **Authorization and lock boundaries**: every organization, task, board and worktree change must pass `team/authz.ts:authorize()`; writes to `team.json` / `tasks.json` / `approval.json` / `handover.json` must complete inside the synchronous `withStateLock`, and async callbacks are forbidden.
