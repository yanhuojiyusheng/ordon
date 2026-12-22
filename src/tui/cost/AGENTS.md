# src/tui/cost

Read-only full-screen cost and team-efficiency analysis window for `/steward cost`: it reuses `view/canvas.ts` and `view/palette.ts` to show team token ranking, wall-clock parallelism, subordinate utilization swimlanes, bottlenecks, member details, goal-tree rollups, diagnostics (cache/compaction/tools/comms) and per-turn detail flows across 6 tabs, and falls back to a plain-text report in non-interactive environments or when `--plain` is passed.

## Responsibilities and entry points

- [types.ts](types.ts): defines the 6 tabs (`overview`/`team`/`agents`/`goals`/`diag`/`turns`), sort keys, argument parsing and snapshot types.
- [model.ts](model.ts): `parseCostArgs()` (with legacy aliases `tools`/`cache`/`bili` mapped to `diag`), `buildCostSnapshot()` (merges live usage, `metrics.jsonl`, `token-trace.jsonl`, roster hire/retire times and `workflow/activity.ts` team efficiency metrics, ranked token-first), `buildCostGoalRows()` (with subtree wall clock vs staff work), `turnRecordKey()` and plain-text helpers (`renderGoalTreePlain`, `renderActivityPlain`).
- [render-format.ts](render-format.ts): unified USD/token/parallelism formatters, compact model names, bilingual labels, stacked bars and concurrency sparklines.
- [render-overview.ts](render-overview.ts): Overview tab (4 KPI cards with subordinate-only utilization, parallelism sparkline, token-first ranking, efficiency highlights and token mix bar).
- [render-team.ts](render-team.ts): Efficiency tab (per-member `llm`/`tool`/`wait`/`idle` swimlane with silent-gap separators, parallelism distribution histogram and wait/review bottlenecks).
- [render-diag.ts](render-diag.ts): Diagnostics tab (unified scrollable view of cache health, compaction overhead, expensive cache misses, top tools, collaboration edges and human-readable wake sources).
- [render.ts](render.ts): draws window chrome, tab dispatch, Members / Goal tree / Turns tabs, detail dialogs and help overlay on the `Canvas`.
- [controller.ts](controller.ts): `CostOverlayController` mounts the full-screen overlay (keys `1`–`6`/`Tab`/`s`/`Enter`/`h` plus mouse wheel) and responds to `dialog.ts` suspend/resume; returns `false` in non-interactive environments to fall back to plain text.
- [index.ts](index.ts): aggregates the public exports.

## Development rules and hard constraints

- **Terminology anchors**: the main list always displays the member codename, and this window has 6 tabs.
- **Identity display and M13 redaction**: the main list, ranking, swimlane and diagnostics show only the member codename (internal English id and `taskId` are hidden, truncated safely by display columns to keep alignment); only the detail dialog opened with Enter keeps the full id and `taskId`, and a per-turn detail must never print unredacted tool arguments or raw shell commands.
- **Read-only and self-healing**: data read failures must fall back to `../fault.ts` rendering with the dirty flag kept until the next frame self-heals, and never throw into `pi-tui`.
- **Objective orchestration diagnostics (no org-form scores or vanity KPIs)**: the Diagnostics tab (`diag`) and `--plain` report surface workload-agnostic friction & cost observations (Boss wakes, active queries, repeated queries/status wakes, 0-wakeup auto node transitions, task queueing, idle-staff × assignable-work overlap, superior-wait stalls, and per-workflow tokens/runtime) strictly on demand — never inject these metrics into default model context, and never score, rank, or nudge models toward specific org topologies (named members vs pools vs departments vs complex graphs).
