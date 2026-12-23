# Team visualization `/steward view` design (final)

`/steward view` opens the team command room as a full-screen overlay through Pi's `ctx.ui.custom`: boss sits at the top, member cards are arranged in department columns below, and every card shows the member's status and output live. When someone sends a message, arrow characters fly along the corridor from the sender to the receiver. The view is read-only; press `Esc` or `q` to close it and background work keeps running. To type to boss, press `Esc` to leave the view first.

## Settled decisions

| Item | Decision |
| --- | --- |
| Shape | Full-screen overlay inside the terminal; no port is opened, the footer and editor are not taken over |
| Command | `/steward view` |
| Permissions | Read-only. While the view is open the keyboard belongs to the view; press `Esc` before typing |
| Style | Dark command-room style; all colors come from the pi theme, department colors are derived for light and dark themes |
| System messages | Shown by default with a dedicated system palette (`customMessageLabel`, italic, `┈` line, `⚙` header); filter with `f` |
| Coexistence with dialogs | The view collapses before an hire-approval dialog opens and restores itself after the dialog closes |
| Open failure | An explicit `/steward view` reports back through `notifyReport` (stderr without a UI); `plan` keeps one warning plus a plain-text fallback; a rejected reload restore keeps the old warning; exactly one per occurrence |

## Screen layout

```
╭ pi-steward · myproject ─ T-12 Refactor login (confirmed) ─ ⚠1 ──── $1.23 · 412k ─ 19:42 ╮
│ (you)                   ┌─ 👑 BOSS · opus · ⠹ thinking 02:14 ─┐          ⚙ steward │
│   └────────────────────▶│ Let me have the frontend dept      │                    │
│                         │ break down the login page first…   │                    │
│                         │ ▸ create_task Ali「Rewrite LoginForm」                   │
│                         └──────────────┬─────────────────────┘                    │
│ ═══════════════════════════════════════╪════════════════════════════ message bus ═ │
│ ┄ Direct boss ┄┄┄  ┄ Frontend dept 3 ●2 ┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄  ┄ QA dept 2 ┄┄┄┄┄┄┄┄┄┄┄ │
│ ┌────────────┐   ┌★ Ali · Lead ──────────────┐   ┌★ Old Zhou · Lead ─────────┐   │
│ │Xiao Gui ·   │   │● running 01:02  🔧 create_task │   │◌ waiting 2 receipts        │   │
│ │  Reviewer   │   │Split into two: form and     │   │                           │   │
│ │○ idle 5m    │   │validation, first…           │   │                           │   │
│ └────────────┘   │🌿 isolated · $0.21  ▁▂▅▇▅▂       │   └───────────────────────────┘   │
│                  └──────────────────────────────┘                                  │
│ ┄ Away ┄ Xiao Zhao (recall left 23:10)                                              │
├─ Timeline ─────────────────────────────────────────────────────────────────────────┤
│ 19:42:03 boss → Ali    assign「Rewrite LoginForm…」                                 │
╰ Esc close · Tab select · Enter details · k tasks(2) · t timeline · f filter · r replay · h help ╯
```

- **Top bar**: project name, task id and title, plan stage, alert count (stuck and offline members, blinking), total cost and tokens, clock.
- **Top nodes**: `(you)` at the top left is where user messages start. The boss card is centered and widened (about 60% of the width, at most 72 columns) and shows the model, a spinner, this round's elapsed time, the current tool and live output; when a plan exists and the card is tall enough its first line shows `plan k/N · ● current step`; a pending approval adds a `⏳` badge. `⚙ steward` at the top right is the endpoint for system messages.
- **Outer frame**: a complete border on all four sides, with both bus ends attached to it as `╞ ╡`; the department area keeps one edge corridor column on each side, so connections never cover the frame.
- **Message bus**: the `═══` line spanning the screen below the boss card is the backbone for arrows. Its right-hand label reads "message bus" at rest and shows the newest in-flight message `▶ sender → receiver · type` live (colored like the arrow, `+N` for further messages in flight). When department columns are paged, the left end shows `‹ 1/2 ›`.
- **Department & pool columns**: standalone "direct boss" members sit leftmost (omitted when all direct members belong to pools), followed by boss-direct homogeneous `pool` columns (`⊞ poolName [W|R|E·temp] ●busy/total Q:queued`, managerless with a compact 3-row `⊞ Queue` hub card at row 0 instead of a vacancy box) and then departments in `team.departments` tree order (with any department-scoped pool rendered immediately beside its owning department as `└─ ⊞ poolName ↖dept`). Inside a department column the manager card is pinned to the top and marked with `★`, other members follow join order (and pool members follow `pool.members` order below the pool hub card, sharing their pool column's distinct OKLCH hue) and are **never reordered by status**, so cards do not jump and arrows stay aligned. A vacant manager slot shows a dashed placeholder box with the number of pending handovers. When it does not fit, columns page with `←` / `→`.
- **Away strip** lists members from `team.recalls` with their recall countdown.
- **Task and wait tree panel** (open with `k`; `p` or `/steward plan` jumps straight to the `[3] Plans` plan tab, `w` to the `[5] Workflows` tab): switch between five tabs — `[1] Tasks` task tree (in-flight and awaiting-acceptance parent/child task trees), `[2] Waiting` wait tree (blocked wait chains, deadlock rings flagged), `[3] Plans` plan (the boss' and every member's tri-state step tree `✓ / ● / ○` live), `[4] History` history tree (locally persisted `.pi/steward/teams/<name>/logs/task-history.jsonl`, archived by high-level goal after a task is closed or stopped) and `[5] Workflows` pipeline graph (live `workflows.json` + archived `logs/workflow-history.jsonl` rendered as a layered directed graph); tabs switch with `Tab` / `←` / `→` or `1`–`5`, the lists show only member codenames and hide task ids, and `Enter` opens the task detail page with the full `taskId`, paths, live/archived step tree, task contract, and full on-disk deliverable Markdown content (`members/<dir>/deliverables/<taskId>.v<N>.md`). The tab bar never clips a tab: when the full padded labels do not fit (compact widths), it switches to short labels (`[5] Flows 3`) and, if even those do not fit, drops the counts (`[5] Flows`) and finally falls back to bare `[1]`–`[5]` labels, so all five tabs including `[5] Workflows` stay readable.
- **Timeline** sits at the bottom and toggles between 2 lines, half screen and hidden.
- **Bottom bar** is the shortcut hint (keys highlighted, descriptions dimmed); every hint is one phrase of the form "key + space + full label", and when space runs out items yield **whole** in priority order (paging / scrolling, `r replay`, `f filter`, `t timeline`, `Enter details`, `Tab select`, `k tasks`, `h help`), never cut in half; the current page's `Esc` (close or go back one level) always stays. On detail pages (member detail / task detail) `q` and `Esc` both go back one level, merged into one `Esc/q back` (`Esc/q back to list`) instead of taking two slots; `q` on the task list still closes the view. `h help` appears only when the help overlay can really be drawn (width ≥ 28 columns, height ≥ 7 rows); below that width the bottom bar does not advertise it, pressing `h` does not enter an invisible overlay and does not swallow the next keypress (an already open overlay auto-collapses when the window is narrowed until it cannot be drawn). Paging and scrolling hints appear only when there really are more pages or content to scroll.

### Background task viewer (`/steward bg`)

`/steward bg` opens a read-only half-screen bottom-anchored split overlay: the left list shows all owners' running and recent `bg_task`s (`↑`/`↓` switch tasks), and the right pane shows the full command header plus live scrollable M13-redacted output (`Enter`/`→` focuses output with `↑`/`↓`/`PgUp`/`PgDn`/`g`/`G`; `←`/`Esc` returns to the list; `Esc` in the list closes). Only Steward's own log framing is stripped before display: the `# bg_task ...` header ends at the exact `# started:` timestamp line, and the trailing `# finished:` footer must match the full `[ISO] status=... exit=... signal=...` shape, so multi-line commands and real output lines such as `# finished: hello` stay visible. Once a task exceeds the 2 MiB on-disk log cap, the viewer reads the newest rolling in-memory output lines instead of the frozen on-disk prefix, so both running and just-finished tasks still show their latest output. `--plain` (or a non-interactive terminal) prints the plain task list/status text instead.

### Member card

| Row | Content |
| --- | --- |
| Title | Chinese codename (the main view and lists hide the internal English id, the detail page keeps `codename (name)`), role badge (manager, member, reviewer, explorer) |
| Status | Status symbol, status text, this round's elapsed time or idle duration, current tool |
| Output | Latest output (1 line at standard size, 3 lines on wide screens). Replaced temporarily by a bubble `📨 boss: summary…` when a message arrives or `r` is pressed; the expiry is the start point + 4.8s (bookkeeping time for real messages, press time for `r`). Nothing is drawn between the start point and the arrow's arrival — bubbles of targets are hidden while their passing arrow is launching or flying (220ms takeoff + 550–1500ms flight), so a single immediate message stays visible for about 3.1–4.0s. Messages between the same sender/receiver pair with the same type merge into the active arrow within 300ms (only the newest body is kept, `×N` is shown, the arrival time does not move); a later message overrides the same card's bubble and resets its expiry. `motion: off` flies no arrows, bubbles are never hidden and always shown until they expire. The body is first squashed to one line by 420 display columns, then truncated to the card's inner width and line count when drawn. When the view closes, bubbles keep expiring, stay invisible but are not cleared; reopening only replays the latest 3 unread messages as arrows (without restarting their clocks or lighting their bubbles), and bubbles that are not hidden are drawn as usual; pressing `r` restarts the clock and lights them |
| Bottom row | worktree isolation marker, cumulative cost, activity sparkline (wide screens); the main view and lists hide `taskId`, the detail page shows it |

| Status | Symbol | Color token | Animation |
| --- | --- | --- | --- |
| idle | `○` | `dim` | none, shows idle duration |
| running | `●`/`◉` | `success` | status dot breathes |
| waiting | `◌` | `accent` | shows the wait reason |
| stuck | `⚠` | `warning` | border blinks |
| interrupted | `◍` | `warning` | dashed border |
| dead | `✖` | `error` | shakes once |
| stopped | `■` | `muted` | card dims |

## Additional settings

1. **Department colors**: every department has its own color, used for the column title, the column top line, member card borders, and department tags in the timeline and detail pages.
   - Colors are 8 evenly spaced hues on the OKLCH hue circle. The dark theme uses L=0.74, C=0.12, the light theme L=0.52, C=0.14, so both stay legible on their backgrounds.
   - The hue is picked from the department name's hash. On a hash collision the next free hue is taken in department order, so up to 8 departments are always distinct and existing departments keep their color across additions and removals as far as possible.
   - The "direct boss" column uses `muted`, the boss card uses `warning` (gold).
   - Alert states override department colors: `warning` for stuck, `error` for offline.
2. **Department summary**: the column title is followed by head count, running count and alert count, e.g. `Frontend 3 ●2 ⚠1`.
3. **Activity sparkline**: in wide mode the member card's bottom row shows the last 60 seconds of activity, one cell per 5 seconds, 12 cells of `▁▂▃▄▅▆▇█`.
4. **Durations & detail timeline**: for both boss and members, `running` and `waiting` each count up from `00:00` on every entry into that state, `idle` shows how long it has been idle, and detail `active` time accumulates all `wait + run` spans while excluding `idle`. Opening the task panel (`k` / `p` / `w`) or entering a role/task detail page automatically hides the bottom timeline (reclaiming vertical space) and restores the main view's timeline mode on exit.
5. **Selection linkage**: after selecting someone with `Tab`, arrows related to them stay highlighted and unrelated arrows dim; the timeline keeps showing the messages matching the current filter, and only the `selected` filter (`f`) narrows it to the selected member's messages.
6. **Boss spinner**: while boss is thinking, braille frames `⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏`.
7. **View state memory**: page, timeline level, filter and selection are kept for this session and restored when the view reopens.
8. **Messages while closed**: messages are still recorded while the view is closed. After reopening, the timeline shows a "N messages while closed" header (N counts **all** messages in the closed period, `unreadCount`), and only the latest 3 are replayed as arrows (the replay candidate cache holds at most 16, the oldest are dropped).

## Messages and arrows

| Type | Sender → receiver | Hook | Color | Line | Flying head |
| --- | --- | --- | --- | --- | --- |
| User | you → boss or a member | `input` hook, `sayFocused()` | `text` | `─` | `✉` |
| Assign | boss or a manager → a member | `createTask()`, `handleDelegate()` | `accent` | `─` | `▶` |
| Talk | any authorized party → target | `sendTalk()` | `mdLink` | `─` | `💬` |
| Close | assigner or boss → a member | `finishTask()` | `success` on success, `warning` when cancelled | `═` | `✓`/`✕` |
| Receipt | member → assigner | `deliverReceipt()` | `success` on success, `error` on failure | `─` | `✔`/`✘` |
| Report | member → superior | `deliverReport()` | `warning` | `─` | `▲` |
| Escalation | reviewer / emergency worker → boss | `deliverReport()` (escalate) | `error` | `╌` | `⇈` |
| Note | boss or a manager → a member | `writeNotes()` / note event | `muted` | `┄` | `✎` |
| Handover | department inbox → new manager | `deliverHandover()` | `mdLink` | `─` | `⇄` |
| Roster | actor (boss or a manager) → member or system | `roster_event` (hire / recall / fire) | `success` on hire/recall, `warning` when fired | `┄` | `⊕`/`⊖` |
| System | ⚙ ↔ boss or a member | wait expiry, handover fallback, alerts, rack re-dispatch | `customMessageLabel`, italic | `┈` | `⚙` |

- Hiring and away use no arrow but a card animation: a card unfolds row by row on join and dims then folds into the away strip when a member leaves.
- **Routing**: a connection leaves from a **port on the sender's card border** (the top/bottom border is drawn as a `┴` / `┬` connector), runs orthogonally along corridors, and arrives as a `▼ ▲` arrow plugged into the target border. A member card's port is on its right side (3 cells from the right border), and its vertical line falls on the `┄` filler when crossing the department title row without covering the department name; the boss card's port is at the center of its bottom border. Corridors are the bus, the department title row, the blank row between cards, and the middle column of the 3-column gap between columns (the inter-column corridor is preferred, never the outer frame). Routes never cross card interiors, corners are `┐└┘┌`, crossings are `┼`. Short lines inside a column are used between a manager and their reports, and between a pool hub card and its members (incoming arrows land on the pool hub's top-right port, while forwarding arrows leave from its bottom center). When the target lives on another page, the arrow stops at the edge corridor of the department title row and names the target as "department·codename" (or `⊞ poolName` for an off-screen pool).
- **Pool forwarding relay**: tasks sent to a homogeneous `pool` always fly to the `pool:<name>` hub card first (`boss`/`manager → ⊞ pool`), and the pool hub itself forwards them down to the claiming member (`⊞ pool → member`). When all pool members are busy, the incoming arrow lands at the pool hub and waits in the queue until a member frees up and triggers the pool's forwarding arrow; when an idle member claims immediately, `MessageAnimator` chains the second hop right after the first hop arrives (holding the member's arrival bubble and extending its TTL until the forwarding arrow lands, and fanning out all forwarded arrows together when a burst of dispatches coalesces into `×N` on the incoming hop).
- **Workflow gate (`run` node) relay**: when a workflow transitions into a 0-token `run` gate, an arrow flies from the triggering member (or workflow owner for entry gates, including fail back-edge re-entry attributed to the member whose verdict/failure re-entered the gate) to the top-right `⚙ steward` (`system`) node with the redacted command preview; when the gate finishes, `⚙ steward` either forwards directly to the next member/pool (`assign`) or returns a green/red `receipt` to the workflow owner (`boss`/manager), always recording `[<wfId>/<nodeId> PASS]` or `[<wfId>/<nodeId> FAIL]` in the timeline.
- **Timeline** (a single message takes about 2–3 seconds):
  1. Takeoff (220ms): the sender's border highlights and the whole route is first previewed as a faint dotted line `┈┊`.
  2. Flight (40 cells per second, 550–1500ms, ease in and out): the flying head is a `▶◀▲▼` pointing along the direction of travel, with a 5-cell heavy trail `━┃` behind it, the traversed part turns into a thin fading line, and the part ahead is still a faint dotted line.
  3. Arrival (500ms): the whole line lights up, an entry arrow is drawn on the target border and it flashes inverted (220ms). Only now does the target card pop its message bubble (never during flight); the bubble expires at "start point + 4.8s" (for an `r` replay the clock starts at the keypress), so a single immediate message stays visible for about 3.1–4.0s after arrival, while queue draining and later overrides change that window; `motion: off` flies no arrows and keeps the expiry timing.
  4. Afterglow (650ms): the whole line falls back to a faint dotted line and disappears.
- **Concurrency**: at most 6 messages fly at once; the rest queue and only start their clock when dequeued. Messages between the same sender/receiver pair with the same type merge into the **active arrow** within 300ms, only the body is updated and `×N` is shown, the start point stays and the arrival time is not pushed back; queued messages do not participate in merging.
- **Frame rate**: 20fps while animating or streaming, otherwise refreshed only when an event arrives (at most 10fps). Timers are cleared when the view closes and are `unref()`ed.
- **Error screen**: when reading team data fails, the whole screen shows readable error lines (a title plus the reason's first line), and the exception never reaches pi-tui's scheduled rendering. Without any keypress or event it retries automatically at a fixed cadence (0.5s doubling up to 2s), and returns to the normal screen once the data recovers; the retry and the animation loop share the same `timer` handle, which the view clears on close. Error retries merge with event-triggered refreshes: an event hitting an already armed retry frame joins that frame and repaints together (waiting at most 2s longer), while keypresses and close/yield handling stay immediate and unaffected by the retry timer.

## Interaction

| Key / action | Effect |
| --- | --- |
| `Esc` / `q` | Close the view. On the member detail page or task detail page both go back one level; on the task panel `Esc` steps back from the Workflows graph to the workflow list and then closes the panel back to the main view, while `q` closes the whole view |
| `←` / `→` | Page departments (in the task panel, cycle the five tabs: Tasks / Waiting / Plans / History / Workflows; inside the Workflows graph, move across layers) |
| `↑` / `↓` / `PgUp` / `PgDn` | Vertical scrolling (moves the selection when the timeline or the task panel is expanded; inside the Workflows graph, move within a layer) |
| `Tab` / `Shift+Tab` | Cycle the selection through boss and all members, clearing it after a full round (in the task panel, switch tabs) |
| `Enter` | Open the detail page of the selected member (in the task panel, open the selected task's detail page; in Workflows, enter graph focus and then open the selected node's bound task detail) |
| `k` | Open or close the task panel (`1` Tasks task tree / `2` Waiting wait tree / `3` Plans plan / `4` History history tree / `5` Workflows pipeline graph) |
| `1`～`5` | Jump straight to the matching tab inside the task panel: Tasks task tree / Waiting wait tree / Plans plan / History history tree / Workflows pipeline graph |
| `p` | Jump to or collapse the `[3] Plans` plan tab (the boss' and every member's tri-state step tree live) |
| `w` | Jump to or collapse the `[5] Workflows` pipeline graph tab (live `workflows.json` + archived `workflow-history.jsonl` rendered as a layered directed graph) |
| `z` | Inside `[5] Workflows`: toggle node density between 3-row cards and 1-row pills |
| `t` | Main view: timeline height (`2 rows → half screen → hidden`); inside a Boss/member detail page: toggle that role's task list (one task card at a time; `Enter` opens full task & deliverable details) |
| `f` | Filter: all → without system → assign/receipt (including talk/close/report) → selected only |
| `r` | Replay the latest message and its arrival bubble (when the timeline is expanded, replay the selected one) |
| `e` | In the Boss/member detail page: toggle full expansion vs. folding of long tool call arguments & tool results (`g`/`G` or `Home`/`End` jump to top/bottom) |
| `h` | Open or close the help overlay (any key closes it) |
| Mouse wheel / left button | Wheel scrolls the current view/list/detail; a click selects a card (or a workflow row/node in `[5] Workflows`), a double click opens the member or bound task detail page |

## Size adaptation

| Terminal | Mode |
| --- | --- |
| ≥ 120×36 | Wide: boss output 6 lines, member card output 3 lines, sparklines shown; `[5] Workflows` shows left workflow list + right graph, inspector and legend |
| ≥ 80×24 | Standard: boss output 4 lines, member cards 5 rows tall; `[5] Workflows` collapses the list to a single-row selector and auto-fits card/pill density |
| ≥ 60×18 | Compact: member cards 2 rows, only the bus backbone arrows are drawn; the task panel tab bar uses short labels so all five tabs stay visible; `[5] Workflows` uses compact pill density |
| smaller | List: one person per line, no arrows, messages become a blinking `◀ from boss` at the line end; `[5] Workflows` falls back to a compact text topology |

## Configuration

`view` can optionally be configured in the global or project `config.json`:

```json
{ "view": { "motion": "on", "ascii": false } }
```

- `motion: "off"`: arrows do not fly, the whole line appears at once and disappears after 1 second.
- `ascii: true`: replaces emoji and special symbols with ASCII for terminals with incomplete fonts.

## Implementation structure

The code lives in `src/tui/view/` (`canvas.ts` and `palette.ts` are shared with `src/tui/cost/`):

| File | Responsibility |
| --- | --- |
| `types.ts` | View config, messages, task and snapshot types, plus the runtime's optional `VizEvent` callbacks |
| `canvas.ts` | Character canvas: wide-character placeholders, style spans, frames, and conversion to ANSI lines |
| `palette.ts` | Department colors, status and message styles |
| `messages.ts` | Message summaries, filter modes, duration/cost formatting |
| `snapshot.ts` | Collects the data the view needs from runtime and feed (pure functions) |
| `layout.ts` | Computes columns, cards, corridors and paging from the snapshot and terminal size (pure functions) |
| `feed.ts` | In-memory and streaming data source: boss live output, message ring buffer (500), bubbles, activity, and `timeline.jsonl` persistence/replay |
| `render.ts` | Draws the snapshot, frame, bus label, the five-tab task panel, detail pages and help onto the canvas |
| `wf-snapshot.ts` / `wf-layout.ts` / `wf-draw.ts` / `wf-pane.ts` | Normalizes live + archived workflows (M13 redacted), computes the deterministic layered Sugiyama-lite graph layout (with bottom-attached loop lanes), rasterizes edges via a 4-direction line mask and draws cards/pills, inspector, legend and the `< 60`-col text fallback |
| `paths.ts` | Draws message flight animations (preview dots, comet trail, directional heads, arrival arrows), border ports and crossings |
| `route.ts` / `animator.ts` | Orthogonal routing and the arrow timeline |
| `view.ts` / `index.ts` | The full-screen component, keyboard and mouse handling, timers, collapse/restore and public exports |

- Runtime gains an optional `onViz` callback that emits messages at the hooks in the table above; runtime itself still never touches the UI.
- Each frame `buildViewSnapshot` reads the worktree index once, so member cards and in-flight tasks share one `taskId → branch` mapping; the next frame reads it again and nothing is cached across frames.
- `steward.ts` feeds boss' live data into the feed through the `message_update`, `tool_execution_start|end` and `input` hooks.

## Privacy and security

- The view renders only in this process's terminal and opens no network port.
- Live tool arguments follow the panel's in-memory display rules; messages and history restored into `.pi/steward/teams/<name>/logs/timeline.jsonl` strictly follow the M13 redaction policy (`bash`/`codemode` and other sensitive tools never persist or restore argument content).
- Foreign text has control characters and ANSI stripped before it is written onto the canvas, so member output cannot inject terminal escape sequences.

## Phases

| Phase | Content |
| --- | --- |
| P1 | Canvas, palette, snapshot, layout, feed, full-screen component; boss card and member cards with live status and output; paging, detail, help, the four size modes; collapse and restore around dialogs |
| P2 | Runtime message hooks, routing, arrow animation, bubbles, timeline, filtering and replay |
| P3 | Join and away animations, sparklines, restore after reload, `motion` and `ascii` configuration, e2e and performance tests |
