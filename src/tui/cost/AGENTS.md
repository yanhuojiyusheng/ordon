# src/tui/cost

Read-only full-screen cost and token-trace analysis window for `/steward cost`: it reuses `view/canvas.ts` and `view/palette.ts` to show team spend, member ranking, tool and communication edges, cache and compaction tax, per-turn detail flows and the goal tree across 6 tabs, and falls back to a plain-text report in non-interactive environments or when `--plain` is passed.

## Responsibilities and entry points

- [types.ts](types.ts): defines the 6 tabs (`overview`/`agents`/`tools`/`cache`/`turns`/`goals`), sort keys, argument parsing and snapshot types.
- [model.ts](model.ts): `parseCostArgs()`, `buildCostSnapshot()` (merges live usage, `metrics.jsonl` and `token-trace.jsonl`, including members who already left), the goal-tree merge `buildCostGoalRows()`, `turnRecordKey()` and plain-text rendering.
- [render.ts](render.ts): draws the 6 tabs, detail dialogs and help overlay on the `Canvas`.
- [controller.ts](controller.ts): `CostOverlayController` mounts the full-screen overlay (keys `1`–`6`/`Tab`/`s`/`Enter`/`h` plus mouse wheel) and responds to `dialog.ts` suspend/resume; returns `false` in non-interactive environments to fall back to plain text.
- [index.ts](index.ts): aggregates the public exports.

## Development rules and hard constraints

- **Terminology anchors (kept verbatim for `check-docs`)**: `中文代号` = the member's Chinese codename, `6 个页签` = the six tabs of this window.
- **Identity display and M13 redaction**: the main list and ranking show only the member's Chinese codename (internal English id and `taskId` are hidden, truncated safely by display columns to keep alignment); only the detail dialog opened with Enter keeps the full id and `taskId`, and a per-turn detail must never print unredacted tool arguments or raw shell commands.
- **Read-only and self-healing**: data read failures must fall back to `../fault.ts` rendering with the dirty flag kept until the next frame self-heals, and never throw into `pi-tui`.
