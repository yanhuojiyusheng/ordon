# src/tools

Defines parameter schemas, prompt-level descriptions, execution dispatch and the `codemode` isolation boundary for model-facing tools on both sides.

## Responsibilities and entry points

- [boss/](boss/AGENTS.md): assembles the foreground Boss tools; after parameter validation they call the in-process `StewardRuntime` directly.
- [member/](member/AGENTS.md): assembles the employee tools inside the `rack` subprocess; state-writing and management tools go through the `member_rpc` synchronous request-response channel in `request.ts` so the front office validates and persists them, then return the result in the same turn's `tool_result` (the read-only local reads of `get_task` / `plan` are provided by callbacks injected by `rack.ts`).
- [wait.ts](wait.ts): the `wait` primitive shared by both sides (default `mode: "any"` pipeline mode with a configurable fallback wake via `waitTimeoutMs`, 60m default; Boss and managers may pass `mode: "all"` to enable the aggregation barrier); timing and cancellation are owned by each side's host.

## Development rules and hard constraints

- **`exposure: "model-only"` is symmetric on both sides**: apart from the pure read-only query tool `get_task`, which is open to `codemode` scripts, every other state-writing, control-flow and management tool on both sides (`wait`, `plan`, `hire`, `fire`, `dept`, `worktree`, `board`, `note`, `create_task`, `update_task`, `finish_task`, `rework_task`, `talk`, `deliver`, `report`, `pause`, `resume`) must be marked `exposure: "model-only"` in `boss/`, `member/` and `wait.ts`, and must never be nested inside a `codemode` script (enforced by `scripts/check-docs.mjs`).
- **Failure receipts must carry `isError`**: when an explicit `taskId` lookup by `get_task` finds nothing (including member overreach or a non-existent task), it must return `isError: true` plus `details.ok: false` like `finish_task` / `worktree` / `dept` do; returning a single line of plain text that lets the model mistake failure for success is forbidden. Hits and list states stay successful.
- **Parameters and semantics are isomorphic across sides**: same-named primitives in `boss/` and `member/` must keep the identical parameter contract, length guardrails (`TALK_MAX_CHARS`, `REWORK_MAX_CHARS`, `PLAN_MIN_STEPS..PLAN_MAX_STEPS`) and state-machine boundaries (`talk` never triggers rework; `rework_task` persists `lastReworkText` without resetting `plan`); rule details live in `src/prompts/*.md` as the single source of truth, so tool definitions should avoid piling up duplicate `promptGuidelines`.
