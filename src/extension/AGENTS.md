# src/extension

Wires Steward into the Pi host: registers the Boss foreground tools, `/steward` command routing, session and turn hooks, the `/reload` seamless state handover, the empty-team first-build read-only gate, and the `LiveContext` tail-cache injection.

## Responsibilities and entry points

- [steward.ts](steward.ts): the extension entry point; mounts Pi lifecycle hooks (`before_agent_start` / `context_with_system` / `tool_call` / `turn_start` / `turn_end` / `tool_result` / `agent_settled` / `session_start` / `session_shutdown`), the empty-team gate `draftToolGate()`, the Boss `codemode` auto-switch, foreground per-turn token accounting, and the panel/full-screen view controllers.
- [commands.ts](commands.ts) & [command-help.ts](command-help.ts): parse, execute and render the full `/steward` subcommand set plus rosters; `command-help.ts` is the single source of truth for `-h`/`--help` (compile-time coverage of every `SUBCOMMANDS` entry is enforced) and for the static `/steward` command description registered with Pi, whose `a|b|c` list is generated from the help table with alias entries filtered out.
- [retention.ts](retention.ts): `LiveContext` maintains the single trailing `[STEWARD ACTIVE]` block per Boss and member session, the true-LRU session cache, and two-tier re-anchoring (strong-consistency `scope` plus `requestReanchor()` re-anchoring immediately; weak-consistency `lazyScope` piggybacks on external compaction or falls back past a turn budget; Signal 3 silent collapse takes the short fallback to avoid a second collapse; the prefix check only covers `0 .. anchorIndex - 1`).
- [plan-entry.ts](plan-entry.ts): reads and writes the custom `steward-plan` entry in the session tree, so the Boss root task and `Plan` roll back automatically with `/tree` branches.
- [session-id.ts](session-id.ts): `liveSessionId(ctx)` resolves the unique id of the current session (isolating `/new` and un-persisted sessions, decoupled from on-disk paths).

## Development rules and hard constraints

- **Two entries must stay aligned**: the model side is constrained by the empty-team `draftToolGate` (blocking file writes / non-read-only commands and `create_task`/`talk` aimed at members, while allowing a self-created root task, `plan` and `hire`), whereas `/steward` user commands act directly; any gate or state-change edit must verify both paths.
- **`tool_call` argument reading and event types**: read event arguments only through `toolCallArgs()` (`input` first, `args` as fallback); never paper over SDK event-structure changes with an `as` cast inside a hook (enforced by a static assertion in `check-docs.mjs`).
- **`/reload` and lifecycle constraints**: **never cross an `await`** inside the critical decision window of the cross-reload handover buffer and the aborted state; the `input` hook admits only `source === "interactive"` and `source === "rpc"` (dropping internal `followUp`/extension receipts before the resume trigger), both interactive and RPC input can trigger resume, while focused-member redirection and boss fallback apply only to `source === "interactive"`; `session_shutdown` must cancel the Boss `wait` timer and flush the accumulated active time to disk.
- **Cache and `turn_end` flush rules**: never call `live.clear()` unconditionally in `agent_settled` (freeze in place across turns to keep the prefix cache, clearing only on compaction or branch switch); the `turn_end` hook must skip `aborted` turns and flush the Boss `steerBatcher` only at the end of a normal turn.
