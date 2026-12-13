# src/tui/view

Read-only full-screen visualization command room for `/steward view`: it keeps collecting streaming output, message topology and timeline persistence in the background, while the front screen handles card layout, orthogonal obstacle-avoiding routing, message-flight animation and task/wait tree rendering across four resolution tiers.

## Responsibilities and entry points

- [types.ts](types.ts) & [canvas.ts](canvas.ts) & [palette.ts](palette.ts): view types and `VizEvent`; the fixed-width 2D `Canvas` (wide-glyph continuation cells, overwrite clearing, ANSI diff merging); per-theme (light/dark) department hue and state-glyph dispatch.
- [feed.ts](feed.ts) & [messages.ts](messages.ts) & [task-tree.ts](task-tree.ts): `ViewFeed` keeps collecting boss output, a ring message buffer, arrival bubbles and activity while the view is closed, and persists them to the active team's `.pi/steward/teams/<name>/logs/timeline.jsonl`; `messages.ts` owns summaries and filtering; `task-tree.ts` builds the in-flight task tree, the waiting/blocking tree (deadlock cycles flagged) and the history delivery tree of the `k` pane.
- [snapshot.ts](snapshot.ts) & [layout.ts](layout.ts) & [route.ts](route.ts): assemble the immutable snapshot; lay out cards and corridors for the four terminal-width tiers; compute orthogonal bus routes that never cross a card, plus port coordinates.
- [animator.ts](animator.ts) & [paths.ts](paths.ts): `MessageAnimator` owns the concurrency cap, 300ms merging and the four-phase flight timeline (pure clock, unit-testable); `paths.ts` draws route lines and border joints first, then overlays the flying head and arrival arrows.
- [render.ts](render.ts) & [transcript.ts](transcript.ts) & [view.ts](view.ts) & [index.ts](index.ts): draw the main view, detail pages (reading the active session transcript via `DetailTranscriptCache` with full wrapping, M13 redaction, `e` expand/fold for long tool args & results, and `t` per-role task list → `Enter` task detail), the four-tab task pane (`k` opens it, `p` jumps straight to the plan tab, `1` tasks / `2` waiting / `3` plans / `4` history; task detail pages load concrete on-disk deliverables via `DeliverableContentCache`) and the help overlay (`h`); `StewardViewController` wires keyboard/mouse interaction and responds to dialog suspend/resume.

## Development rules and hard constraints

- **Redaction and canvas isolation**: `timeline.jsonl` and `ViewFeed` must never receive unredacted commands or tool arguments; all drawing must go through `Canvas` clipping and must never write raw ANSI that breaks the alt-screen.
- **Identity and timing**: the main view and list show only the member's Chinese codename and hide `taskId` (detail pages and the task pane keep full ids and `taskId`); before a message reaches the arrival phase its target card must not pop a bubble, keeping route and bubble timing consistent.
- **Failure fallback**: snapshot-building or render failures must fall back to `../fault.ts` and never crash the host terminal.
- **Open-failure receipt boundary**: `StewardViewController.open()` returns a boolean only and never calls `notify` itself; exactly one hint each is given at the three call sites — explicit `/steward view` (`notifyReport`, falling back to stderr without UI), `plan` (warning plus text fallback) and reload restore (legacy warning) — never duplicated.
