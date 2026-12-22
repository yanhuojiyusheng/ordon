# src/tools

Defines parameter schemas, prompt-level descriptions, execution dispatch and the `codemode` isolation boundary for model-facing tools on both sides.

## Responsibilities and entry points

- [boss/](boss/AGENTS.md): assembles the foreground Boss tools; after parameter validation they call the in-process `StewardRuntime` directly.
- [member/](member/AGENTS.md): assembles the employee tools inside the `rack` subprocess; state-writing and management tools go through the `member_rpc` synchronous request-response channel in `request.ts` so the front office validates and persists them, then return the result in the same turn's `tool_result` (the read-only local reads of `get_wf` / `plan` are provided by callbacks injected by `rack.ts`).
- Shared SSOT tool-spec modules (strip-types clean, `.ts` relative value imports only, zero heavy deps): [wf-schema.ts](wf-schema.ts) (`create_wf` / `update_wf` / `finish_wf` / `get_wf` schemas, normalizers, and docs), [hire-schema.ts](hire-schema.ts) (`hire` schemas, docs, and shared flattening), [pool-schema.ts](pool-schema.ts) (`pool` schema and docs), and [org-tool-schemas.ts](org-tool-schemas.ts) (`dept`, `fire`, `note`, `bg_task`, `board`, `plan`, `talk`, and shared `worktree` `show` fields / ID deduper).
- [wait.ts](wait.ts): the `wait` primitive shared by both sides (default `mode: "any"` pipeline mode with a configurable fallback wake via `waitTimeoutMs`, 60m default; Boss and managers may pass `mode: "all"` to enable the aggregation barrier); timing and cancellation are owned by each side's host.

## Development rules and hard constraints

- **`exposure: "model-only"` is symmetric on both sides**: apart from the pure read-only query tool `get_wf`, which is open to `codemode` scripts, every other state-writing, control-flow and management tool on both sides (`wait`, `plan`, `hire`, `fire`, `dept`, `pool`, `worktree`, `bg_task`, `board`, `note`, `create_wf`, `update_wf`, `finish_wf`, `talk`, `deliver`, `report`, `pause`, `resume`) must be marked `exposure: "model-only"` in `boss/`, `member/` and `wait.ts`, and must never be nested inside a `codemode` script (enforced by `scripts/check-docs.mjs`).
- **Failure receipts must carry `isError`**: when an explicit `wfId` lookup by `get_wf` finds nothing (including member overreach or a non-existent workflow/task), it must return `isError: true` plus `details.ok: false` like `finish_wf` / `worktree` / `dept` do; returning a single line of plain text that lets the model mistake failure for success is forbidden. Hits and list states stay successful.
- **Horizontal & vertical SSOT iron law** (paired with [../prompts/AGENTS.md](../prompts/AGENTS.md)):
  - **Horizontal**: same-named primitives across `boss/` and `member/` must import shared parameter schemas, helpers, and descriptions from `wf-schema.ts`, `hire-schema.ts`, `pool-schema.ts`, or `org-tool-schemas.ts` (including shared `worktree` `show` fields; never duplicate schemas across sides).
  - **Vertical**: tool schemas/descriptions own only parameter contracts, defaults, syntax grammars, numeric caps, and dynamic recipient/escalation whitelists (`talk`, `report`). Never restate role-selection essays (`org-axioms.md`), workflow building-block JSON examples (`wf-controls.md`), or behavioral prose from `src/prompts/*.md`, and never pile up duplicate `promptGuidelines`.
