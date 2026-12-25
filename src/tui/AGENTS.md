# src/tui

Owns every terminal-side foreground interaction between the user and Steward: the single status row above the editor, the Boss plan box, the focused-member live log, the hire approval dialog, and the two read-only full-screen views `/steward view` and `/steward cost`.

## Responsibilities and entry points

- [ui.ts](ui.ts): manages the editor and the panel above it. The bottom line is always a single status row (the conversation target, `boss [k/N]` when Boss has an active plan, plus member/running counts, active background command count `N bg` when > 0, the task name, the right-hand `⚠ N alerts` and `esc interrupt/exit` hints); when Boss has an active plan, a plan box hangs above the status row (at most 9 rows: title + three-state steps), while the full numbered roster lives in `/steward status`; when a member is focused it shows the focus header, the three-state step tree and a live log (member codenames only), the whole focus block capped at 9 rows with one log row always kept and a hint when plan steps are truncated; on narrow terminals (< 60 columns) only the status row remains.
- [bg-overlay.ts](bg-overlay.ts): the read-only half-screen split overlay behind `/steward bg` (left: all owners' running and recent `bg_task`s; right: full command header + live scrollable M13-redacted output; `↑↓` switches tasks, `Enter`/`→` enters output scrolling, `←`/`Esc` returns to list, `Esc` closes; `--plain` and non-interactive terminals fall back to plain text).
- [frame.ts](frame.ts): `segLine()` strips terminal escapes and truncates by real display columns before coloring, and `GUTTER` defines the left rail characters.
- [focus-log.ts](focus-log.ts): member log lines are wrapped by display columns and clipped to a fixed height (`FOCUS_WINDOW_ROWS`) so alt-screen does not re-layout and flicker every frame.
- [dialog.ts](dialog.ts): the untimed hire approval dialog, which uses `registerDialogGuard` / `withDialogGuard` to suspend and restore full-screen views while the dialog is open (it stays pending when no interactive UI is available).
- [fault.ts](fault.ts): compresses full-screen view read exceptions into a readable summary and renders a whole-screen error fallback that self-heals on the next frame once the data is restored.
- [settings.ts](settings.ts) + `settings/` (`cli.ts`, `format.ts`, `numeric.ts`, `panel.ts`, `role-submenus.ts`, `types.ts`, `widgets.ts`): the `/steward settings` (alias `setting`) interactive configuration panel and CLI read/write helpers behind the thin `settings.ts` facade.
- [view/](view/AGENTS.md): the read-only full-screen visual command room behind `/steward view`.
- [cost/](cost/AGENTS.md): the read-only full-screen 6-tab cost and team-efficiency analysis window behind `/steward cost` (`--plain` and non-interactive terminals fall back to plain text).

## Development rules and hard constraints

- **Display columns and flicker avoidance**: every text truncation must work on real display columns (wide characters / emoji count as 2 columns, truncate before coloring) and tolerate narrow terminals; the focused-member window must keep a fixed row count; never cover or hide Pi's native footer.
- **Dialog guards and exception isolation**: every `ctx.ui.custom` confirmation dialog must go through `withDialogGuard` to suspend full-screen views; failures while reading in a full-screen `render` must be caught by `fault.ts` — never let an uncaught exception reach the `pi-tui` render loop and take the host down.
- **M13 redaction and teardown**: tool arguments stay in memory only and never hit disk; leaving steward mode must unmount the panel component and restore the native editor.

## Contract anchors

<!-- Asserted by scripts/check-docs.mjs; keep this wording in sync. -->

- Contract anchor: the plan box shows at most 9 lines; the full roster is shown by `/steward status`.
