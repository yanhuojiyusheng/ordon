# ordon — Bring Order to Multi-Agent Collaboration

[![CI](https://github.com/yanhuojiyusheng/ordon/actions/workflows/ci.yml/badge.svg)](https://github.com/yanhuojiyusheng/ordon/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/ordon-core)](https://www.npmjs.com/package/ordon-core)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.19.0-brightgreen)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

> English | [简体中文](README.zh-CN.md)

A multi-agent collaboration plugin for [pi](https://pi.dev): the foreground session is the boss, and its staff is a team running in subprocesses.

> **Let the model handle judgment, planning, creation, and acceptance; let the program handle recording, synchronization, scheduling, and repetitive operations.**

Status: **v0.9.2** — hierarchical teams (boss → manager → worker/reviewer/explorer), members with codenames, bulk hire/fire, a shared board, per-turn state injection, a **single-line status bar** interface (no full-screen frame, no proxying the footer), `/ordon <any text>` to start a task, `/ordon cost` to inspect spend, and **`Task` contracts decoupled from `Plan` self-drive**: everyone shares a popup-free three-state `plan` tool, and hiring joins directly within `maxTeamSize` (no approval popups). State lives in `.pi/ordon/`.

## Install

```bash
pi install npm:ordon-core # from npm (ships prebuilt dist/index.js)
pi -e ./ordon/src/index.ts # or run directly from a local checkout (pnpm build for dist/)
```

> **Opt-in by mode**: Installing `ordon` has **zero impact** on regular `pi` sessions until you enter Ordon mode (`/ordon <task>`, `/ordon start`, or `/ordon attach`). Outside Ordon mode, no Boss tools, no Boss system prompt, and no tool guards are injected (0 extra tool-schema tokens).

Node.js >= 22.19.0 is required. The rack sources inside the extension run through Node's built-in TypeScript erasure, so Node must be a build that enables it at compile time (official releases do). Distribution-packaged `node` binaries (Debian/Ubuntu and friends) often disable Amaro at compile time (`process.config.variables.node_use_amaro === false`); run `pnpm build` (compiling `tsconfig.build.json` and copying `src/prompts/*.md` into `dist/`) to run against `dist/rack/rack.js`, or switch to an official Node.js >= 22.19.0 / 24.x build. A parent process carrying `--no-experimental-strip-types` makes no difference (the child process enables it explicitly).

## 5-Minute Walkthrough

New to `ordon`? Follow these five steps to see a full multi-agent run end to end:

1. **Verify your local environment (zero API cost, zero file writes)**

   ```bash
   /ordon doctor --env
   ```

   ```text
   Ordon Environment

     ✓ Node.js v24.x.y
     ✓ TypeScript runtime (native strip-types)
     ✓ Git repository (main)
     ✓ Worktree support
     ✓ Team configuration (team: default, built-in defaults)
     ✓ Runtime version (v0.8.12)
     ✓ Worker model configured (inherits active Pi session model)
     ✓ Explorer model configured (inherits active Pi session model)
     ✓ Read-only execution sandbox (bwrap)

   Ready to start
   ```

2. **Give the boss a real natural-language task**

   ```bash
   /ordon Refactor the auth token cache, add concurrency tests, and verify edge cases
   ```

3. **Boss investigates, forms a team, and runs parallel work with automated verification & rework**

   - The boss first runs a read-only investigation of the repository, then automatically recruits an initial team (within `maxTeamSize`, no approval popup).
   - Parallel write tasks run in isolated git worktrees (`wt/<wfId>`) with `writeScope` guards, chained into automated `{ run }` checks and independent `explorer` verification — failing checks route straight back for rework without manual copy-paste.

4. **Watch the live team and workflow progress in `/ordon view`**

   Open the full-screen team overview at any time with `/ordon view` (`Tab` / arrow keys to inspect any member, `k` for the live tasks/plans/workflows drawer, `t` for the message timeline, `Esc` to close):

   ![ordon live team overview (/ordon view)](docs/images/ordon-view.svg)

5. **Review the delivered commit and inspect spend in `/ordon cost`**

   Once verified, the boss settles and merges the verified changes into your main branch as a clean linear commit. Run `/ordon cost` (`--plain` for text output) to inspect total spend, prompt cache hit rate, parallelism timeline, and per-member token breakdown:

   ![ordon cost and efficiency overview (/ordon cost)](docs/images/ordon-cost.svg)

## Usage

```bash
/ordon fix the typos in README   # if the first word is not a subcommand, the whole string becomes a new task
/ordon start                     # enter ordon mode without a task
/ordon switch 1                  # switch to a member by roster index (codename or internal name works too)
/ordon help [subcommand]         # full subcommand overview or per-command usage (also /ordon -h)
```

<!-- AUTO-GENERATED:COMMANDS:START -->
> Auto-synced from `src/extension/command-help.ts` (`pnpm docs:sync`).

| Subcommand | Group | Summary |
| --- | --- | --- |
| `/ordon start` | Session & modes | Enter ordon mode, optionally handing a task to boss right away |
| `/ordon attach` | Session & modes | Re-attach the ordon panel while keeping the current task title |
| `/ordon exit` | Session & modes | Leave the ordon panel (background tasks keep running) |
| `/ordon init` | Session & modes | Generate a customizable boss persona template for the current team |
| `/ordon switch` | Session & modes | Switch who you talk to directly (boss or a given member) |
| `/ordon settings` | Session & modes | Interactively edit ordon config in the session window with instant hot reload (alias setting) |
| `/ordon help` | Session & modes | Show the full /ordon command overview or the help of a given subcommand |
| `/ordon status` | Team & departments | Show the current roster, states and pending hire approvals |
| `/ordon hire` | Team & departments | Hire members into the roster in batch |
| `/ordon fire` | Team & departments | Suspend or fire the given members (recallable within 30 minutes) |
| `/ordon dept` | Team & departments | Manage multi-level department trees (list, create, move members, appoint leads, suspend a department) |
| `/ordon recall` | Team & departments | Show the recall list, or recall suspended members / a whole department |
| `/ordon pause` | Tasks & control | Pause all working members and persist their breakpoints (idle members stay put) |
| `/ordon resume` | Tasks & control | Resume paused members and their in-flight tasks |
| `/ordon stop` | Tasks & control | Force-stop the current task of the given members or everyone |
| `/ordon compact` | Tasks & control | Manually compact the session context of the given members or everyone |
| `/ordon delivery` | Tasks & control | Show or switch how member receipts are delivered to boss |
| `/ordon view` | Insights & isolation | Open the full-screen team overview in the terminal |
| `/ordon plan` | Insights & isolation | Show the three-state execution plans of boss and each member |
| `/ordon profile` | Insights & isolation | View or reset objective per-member capability and completion profiles |
| `/ordon cost` | Insights & isolation | Open the cost & team-efficiency window or print a plain-text report |
| `/ordon worktree` | Insights & isolation | Inspect, merge or clean up isolated worktrees of parallel writing tasks |
| `/ordon logs` | Insights & isolation | Show or clear the user-level global crash log |
| `/ordon bg` | Insights & isolation | Inspect running and recent background commands and their live output |
| `/ordon doctor` | Insights & isolation | Check local environment readiness and cross-ledger state consistency (preview/apply safe repairs) |
| `/ordon team` | Teams & cleanup | Manage multiple independent teams (list, create, switch, clear, delete — transparent to boss) |
| `/ordon clear` | Teams & cleanup | Clear the project temp directory .pi/ordon/tmp/ (legacy projects also clear .ordon/tmp/; pure temp-file cleanup, no team data touched) |
<!-- AUTO-GENERATED:COMMANDS:END -->

Key CLI notes:
- `/ordon attach` re-opens the panel without touching the current task (attach no longer clears the task title above the editor; a bare `/ordon` clears it).
- `/ordon delivery auto|steer|queue`: a bad argument only prints the current value and usage, never a half-written config.
- `/ordon plan` opens the view's `[3] Plans` tab (`--plain` or non-interactive prints localized text); `/ordon bg` opens the half-screen background `bg_task` output viewer (`/ordon bg --plain` prints plain text); `/ordon doctor` (alias `/ordon reconcile`) runs read-only local environment readiness checks (`--env` for environment only) and previews cross-ledger consistency repairs by default, running safe idempotent state repairs with `--fix` / `--apply` (never auto-modifying environment or config); `/ordon dept suspend <dept>` puts a whole department on temporary leave (the CLI has no `dissolve` subcommand; memberless departments dissolve permanently without recall); `/ordon wipe` / `/ordon reset` remain legacy names for `/ordon team clear`.

**Ordon mode is required to use Ordon**: installing the plugin leaves regular `pi` sessions completely untouched (no Boss tools in the model's tool list, no Boss prompt injection, and no tool interception). Enter Ordon mode with `/ordon <task>`, `/ordon start`, or `/ordon attach` to activate the foreground Boss tools, Boss prompt, and status bar — once on, every input goes straight to the boss. Leaving with `/ordon exit` (or `Esc` on an empty idle input) unloads the Ordon tools and restores your regular `pi` session immediately, while any running background team tasks continue to completion and still write their reports.

Without a UI, startup, resume and shutdown warnings are written to the global crash log as `[runtime-warning]` entries, locatable by project directory and team name. Point `PI_ORDON_CRASH_LOG` at a path, or set it to `none` to disable the writes.

## `Task` contracts and `Plan` self-drive, decoupled

Cross-party delivery contracts (`Task`) are decoupled from personal step lists (`Plan`): the kickoff-plan popup is gone, and hiring joins directly within `maxTeamSize`:

```
/ordon fix the typos in README
  ↓ casual questions are answered directly; substantive requests start with a read-only investigation by the boss, then create_wf({ target: "boss", goal: "..." }) creates the root workflow
  ↓ 1-2 steps never call plan; work expected to take ≥ 3 steps calls plan({ note?, wfId?, steps }) to keep a 2-8 step three-state list (pass [] to clear; no popup, prefix cache preserved)
  ↓ empty-team bootstrap: write / edit on project files (except scratch files under .pi/ordon/tmp/**) and create_wf / talk to members are hard-blocked; bash runs inside a read-only sandbox
  ↓ hire recruits the initial team (joins directly within maxTeamSize, no approval popup) → members join the roster
  ↓ an existing team runs across tasks with no popup at all (only the maxTeamSize hard cap limits total headcount)
  ↓ dispatch workflows via create_wf → members submit versioned deliverables via deliver → the boss accepts and finish_wf settles the child workflows → a final finish_wf closes the boss's own root workflow
```

- **Read-only review to fix conversion & finding tracking (workflow graph edges)**: chain a read-only review/audit node directly into one or more isolated fix nodes inside a `create_wf({ nodes, edges })` graph (e.g. `"audit -> fix"` or finding slices `"audit#F1 -> fix (fail, max=2)"`), or connect a returned review workflow as an external source (`"<wfId> -> join"`); the upstream deliverable summary/full excerpt (or the `#<findingRef>` slice) is piped into the downstream node and a consumed read-only `pending_review` source task is closed automatically. `get_wf({ wfId })` renders the full graph, round history, step outputs, and live-fingerprinted `[Verification]` details.
- **Requirement changes are amended in place**: when the user adjusts or adds requirements mid-flight, the boss and managers can call `update_wf({ wfId, nodeId?, title?, goal?, files?, writeScope?, context? })` to rewrite an open workflow's root contract or a running node's brief in place (updating `writeScope` syncs live to the running member session); a workflow that has already returned refuses in-place edits and redirects to `create_wf({ wfId, ... })` for rework round `N+1`.
- **Empty-team blocking is hard, not a soft hint**: while the roster is empty and the first batch has not joined, `create_wf` / `talk` toward members are blocked outright, and `write` / `edit` outside `<projectRoot>/.pi/ordon/tmp/**` (symlink-checked) plus any `bash` / `powershell` command that **can write files** is `block`ed by the `tool_call` hook (`runtime.blockedFromEditing()`).
- **bash is judged by the kernel, not a string blacklist**: investigation depends on `bash` (`git log`, `git diff`, `rg`, `ls`, `pnpm typecheck`), so a blanket block would also kill investigation. `runtime.shellGate()` has exactly one rule:
  Sandbox available → **every** shell command is swapped into a read-only sandbox (Linux `bwrap --ro-bind / /`): the whole filesystem is mounted read-only, `/tmp` is replaced by a tmpfs that **lives only for that one command** — commands still produce results but cannot write any business file (anything written to `/tmp` is dropped when the command ends and does not survive into the next call; when the cwd sits in a subdirectory under `/tmp`, that subdirectory is re-bound read-only over the fresh tmpfs so temp space stays writable, and only when the cwd is literally `/tmp` itself is that tmpfs omitted so `/tmp` goes read-only as well).
  The allowlist (`isReadOnlyCommand()` in `src/workflow/readonly.ts`) is **not** a fast path: it only recognizes command names and common flags and misses write/execute capabilities hidden in arguments such as `git grep -O'cmd'`, `less -o FILE`, `rg --pre`, `fd -x`, `find -fls`, `sort -oFILE` (the very ones an audit used to break through), so a bypass for millisecond savings is not worth it.
  Sandbox unavailable (not Linux / no bwrap / user namespaces disabled in the container) → **fall back to the strict allowlist**: only commands the allowlist recognizes as read-only pass, everything else is blocked. The fallback is a whitelist over an **enumerated subset of read-only commands** — command names plus the known write/execute switches (`sort -oFILE` / `sort -T DIR` / `sort --compress-program`, `git grep -O`, `tsc --noEmit false --outDir DIR`, `tsc --incremental` / `--tsBuildInfoFile` / `--generateTrace` / `--build`, `pnpm test --reporter=junit --outputFile=FILE` / `--coverage` / `--config EXECUTABLE-CONFIG`, …, all blocked, while the built-in `--reporter=verbose` and `--configLoader native` forms stay allowed) — not a safety guarantee for every command it lets through; an unrecognized command is always refused. It is a string screen, not a sandbox: it cannot see what a `tsconfig.json` / package script / config file does internally, so a recognized command with an innocuous-looking argument can still write through project configuration. Degradation narrows the command surface; it is **not isolation** — the fallback narrows what `bash` may run, it does not confine the filesystem the way `bwrap` does.
- **A team must be formed.** With an empty roster, `hire` recruits the initial team directly within `maxTeamSize` (no user approval needed) and implementation starts once members join. An existing team is reused across tasks, and only the `maxTeamSize` hard cap (default 30) refuses over-capacity batches.
- **Delegate by default; the boss may personally make tiny edits and run global verification.** The boss focuses on architecture calls, decomposition and boundaries, acceptance judgement and merge delivery, delegating substantive development, deep investigation and independent review to the team; only tiny fragmentary edits (a 1-2 line fix) or global gatekeeping steps may be done by the boss personally under an already-created root task (once a root task exists it is not counted by `runtime.shouldWarnSelfEdit()` as an untracked self-edit).
- **A shared `plan` and its inspection entry points**: the boss and every member (`manager` / `worker` / `reviewer` / `explorer`) share the three-state `plan` tool (`pending` / `in_progress` / `done`). In an interactive terminal, `/ordon plan` (or `p` inside `/ordon view` to jump to the `[3] Plans` tab, or `k` then `3` in the task panel) shows the whole team's step tree, and `--plain` prints text localized to the UI language (generated headers/labels only; user goal, note and step text stay verbatim) while the model-facing `get_wf({ section: "plan" })` contract stays English; on closure the final `Plan` snapshot is archived alongside the task deliverable under `members/<dir>/deliverables/`.
- The boss's root-task `Plan` snapshot is stored with the `ordon-plan` session entry and restored per branch on restart or after a `/tree` branch switch.

## Talking to a member directly

After selecting a member with `/ordon switch <index|codename|name>`, every sentence typed goes straight to that person (if the member is in `wait` it is delivered as supplementary information into the current task, otherwise it opens a task), and the boss is bypassed. The input border turns green, the status bar reads `ordon · talking to 阿岩`, and the hint above the input reads `▸ talking to 阿岩 · /ordon switch boss to return to boss`, so it is obvious who receives the line. Indexes follow the current roster grouping and the newest roster wins after staffing changes. Duplicate codenames are an error; use the internal `name` instead. For a purely numeric name, write `/ordon switch name:1`. Focus is bound to the selected roster identity: firing, department suspension, auto-release, or a same-name rehire (new generation) clears focus and returns input to the boss.

Dispatch and conversation both carry a sender prefix: `[from boss]` (or `[talk from boss]`) for the boss, a manager's own codename such as `[from 阿管]`, and `[from user]` for user input. Formal workflow creation, single shortcuts, parallel batches, and same-`wfId` rework rounds all use `create_wf`; in-flight contract edits use `update_wf`; settlement/merge/cancellation uses `finish_wf`; read-only queries use `get_wf`; pure communication and course-correction use `talk` (never moves workflow/task state); formal versioned delivery uses `deliver`; and mid-task progress/blocker updates use `report` (`kind` required).

## Waiting and resuming

The boss and every member can call `wait()` on its own while it has in-flight workflows/tasks, running `bg_task` commands, pending human hire approvals, or unanswered messages (`wait({ targets?, events?, idleTimeoutMs?, mode? })`, default `mode: "any"` pipeline mode, no time argument, with a built-in configurable fallback wake — **1 hour** by default; with nothing active to wait for it refuses immediately so nobody spins). Any member delivery, workflow return/block, blocker/failure, `report({ kind: "progress" })`, `bg_task` completion/failure, hire approval decision, or user message resumes the original session at once; after the fallback window with nothing arriving, the wake carries a live progress snapshot of all in-flight workflows/tasks and running `bg_task`s (elapsed time, state, current tool, latest preview). Pass `mode: "all"` (with `targets: ["wf-1", "bg-1"]` prefix-routed automatically, or omitted to converge all own in-flight workflows/tasks + running `bg_task`s) to open a **gather barrier**: routine completions buffer in the runtime and merge into one batch receipt once every target finishes, while failures, stalls, blocker `report`s, failed `bg_task`s, and user input still break the barrier immediately. Pass `events: [...]` (e.g. `["delivery", "blocker", "bg_complete"]`; valid types: `delivery`, `progress`, `blocker`, `stalled`, `bg_complete` [matches pass & fail], `bg_failed`, `talk`, `approval`) to filter wake-ups: non-matching routine updates buffer cleanly without waking early and flush together when a matching event, urgent alert, user message, or timeout arrives. While waiting, a member keeps its task and working directory. Switching to that member and typing supplementary information delivers it into this task, and the report is written only after actual delivery.

Exiting Pi pauses the team and cancels all waits. Reopening the original Pi session and telling the boss "continue" restores unfinished dispatches by task id, with members in their original sessions and working directories. Call `wait` again when more waiting is needed. Leaving only the Ordon panel keeps the team running. Pi's session-less mode keeps only the tasks of the current run.

## One state block, only at the tail

The boss and every member keep their own `[ORDON ACTIVE …]` dynamic state block, **anchored at the tail and frozen in place across turns** (the old block is deleted and re-anchored at the new tail only when slow-moving scope changes — staffing, plan, board, goal, warnings — or on compaction or branch switches), so no wall of duplicated blocks piles up mid-history and implicit prefix caches (GPT/OpenAI and friends) survive as far as possible.

- **boss**: follows the unified `[TEAM]` → `[BOARD]` → `[GOAL]`/`[TASKS]` → `[PLAN]` → `[NOW]` layout: a stable `[TEAM]` roster (first-level reports and sitting managers listed in full, while second-level ordinary members under a sitting manager collapse to `worker×N · reviewer×M` role counts to curb level-skipping; no live busy state, tool names or in-flight tasks), `[BOARD]` (root board up to 800 chars), `[GOAL]` (until a root task exists) or `[TASKS]` (a compact cursor of its own root task), `[PLAN]` (unfinished steps, zero re-anchor), plus an **event-driven** `[NOW]` (present only on demand for empty teams, pending/rejected approvals, a missing root task, a paused team or a stuck-member warning, and hidden automatically once things are calm); live busy state, all in-flight/awaiting-acceptance tasks and member `k/N` step progress are pulled on demand with `get_wf()`.
- **members**: follow the same `[CWD]` → `[TEAM]` → `[BOARD]` → `[NOTES]`/`[FACTS]` → `[TASKS]` → `[PLAN]` layout: a role-trimmed stable `[TEAM]` roster (without the boss or colleagues' live state), a layered `[BOARD]` (leaf members see only their direct superior's board up to 800 chars in strong `scope`; sitting managers see both their direct superior's board up to 800 chars in strong `scope` and their own department's `.pi/ordon/teams/<name>/boards/<dept>.md` up to 400 chars in `lazyScope`), `[NOTES]` / `[FACTS]`, `[TASKS]` (which reads `No tasks for now; you may stay idle.` when empty), and `[PLAN]`.
- **Guarding the prefix cache (zero re-anchor from `plan`)**: routine `plan` step updates, background members swapping tools (`tool_end` / `request_end`), member busy-state flips and boss turn start/end **never** trigger a re-anchor; only an already-re-anchoring event (compaction, resume, reload, or task create/amend/close) attaches the unfinished `[PLAN]` section right after `[TASKS]`. The focus log refreshes as a member types (100ms throttled).

## Collaboration primitives and how receipts come back

Dispatch, amendment, rework, closure, pure communication and upward reporting are orthogonal primitives (see [`docs/DESIGN.md`](docs/DESIGN.md)); member-side management, board and worktree tools all return real results synchronously in the same turn's `tool_result` through `rack ↔ host` request-response RPC (`member_rpc`), with no extra async wake:

- **`create_wf` (unified dispatch and rework rounds)**: the boss dispatches by default only to direct staff (department-less direct members plus first-level sitting managers) — when a department has a sitting manager the tool layer hard-blocks level-skipping dispatch (allowed automatically while the manager seat is vacant, or with an explicit `overrideManager: true` for emergency damage control); managers may dispatch to their own direct members, direct sub-department managers, or sibling managers under the same parent (direct members and ordinary workers lack this tool). A new workflow is written into the target's `[TASKS]` state block and a minimal trigger message `[from <sender>]\nNew task <taskId> (details in the latest [TASKS] state block below)` is sent into the conversation. Two exclusive flat forms: the 1-node shortcut `{ target, goal, ... }` (`target: "boss"` opens the boss root objective) or a graph workspace `{ nodes, edges?, output? }` whose disconnected nodes/subgraphs launch independent parallel workflows and whose connected agent + 0-token `run` nodes share one `wt/<wfId>` worktree. A whole department is a first-class workflow node: in a standalone 1-node delegation it uses its standing `dept-*` branch, while inside a multi-node graph it executes inside the shared `wt/<wfId>` so its manager can run internal sub-workflows and hand an integrated tree directly to downstream gates or evaluation pools (to run multiple writing departments in parallel, declare them as disconnected nodes so each gets its own branch/worktree before joint verification):

  ```ts
  create_wf({
    nodes: {
      produce: {
        target: "department-a",
        goal: "Produce and integrate the requested result.",
      },
      evaluate: {
        target: "evaluation-pool",
        goal: "Independently evaluate the result.",
        independent: true,
      },
    },
    edges: [
      "produce -> evaluate",
      "evaluate -> produce (fail, max=2)",
    ],
  });
  ```

  Passing `wfId` on an `awaiting_settlement` or `blocked` workflow starts rework round `N+1` on the same worktree (the new goal/context carries the rework requirement), and `fromWfId` clones a live or archived workflow's topology into a new independent workflow. In graphs with repeated Agent defaults or creation-time shared instructions (such as multi-shard blind checks, parallel translation chapters, or research streams), define top-level `presets` and reference them explicitly via `nodes[id].use` — expanded at compile time across fresh graphs, rework patches, and `fromWfId` clones without touching `{ run }`, `{ join }`, or unreferenced nodes (scalar fields follow `node > preset > cloned base`, `instructions` prepends `[SHARED REQUIREMENTS]` to the node's effective `context` safely even on `independent: true` clean-room nodes — passing `context: ""` clears inherited template context while keeping preset `instructions`/`context` — preset `files`/`refs` prepend and deduplicate before the node's own list, inheriting cloned base lists when omitted, replacing cloned base lists when a non-empty node patch is supplied, and clearing both preset and inherited lists on `[]`, while `writeScope` is forbidden in presets). Non-writing roles (manager / reviewer) support several workflows in parallel, which removes cross-department AB-BA deadlocks.
- **`update_wf` (in-flight contract amendment, topology reshape & executor handoff)**: the boss and managers can amend an open workflow's root contract or a running node's brief in place (`update_wf({ wfId, nodeId?, title?, goal?, files?, writeScope?, context?, overrideManager? })`), reshape in-flight topology (`nodes`/`edges`/`output`), extend loop budgets (`extendCycles`), or rebind a node's executor (`target`, `effective?: "handoff" | "next_attempt" | "now"`, `handoffNote?`) without recreating the workflow — preserving `wt/<wfId>` edits and immutable per-attempt history (`bindingVersion`, `attempts[]`). In `"handoff"` (default) the outgoing executor wraps up and delivers in place to pass context to the new target; `"now"` checkpoints immediately and cuts over; `"next_attempt"` switches on the next activation/re-entry; handing a `wt/<wfId>` node to a department Manager lets that Manager and its child workflows work inside and `--no-ff` merge back into `wt/<wfId>` without touching the standing `dept-*` branch (dirty internal `dept-*` / parent pipeline worktrees are auto-checkpointed before branching by default via `config.deptAutoCheckpoint`, opt-out per call with `create_wf({ includeDeptChanges: false })`). Updating `writeScope` syncs live to the running member session. A workflow that has already returned refuses in-place edits and redirects to `create_wf({ wfId, ... })` for rework round `N+1`. On the boss side, amending or rebinding a node in a seated department (including a department pool node still waiting in the pool queue) is refused unless `overrideManager: true` is passed.
- **`finish_wf` (settlement, merge, cancellation and root closure)**: returned workflows are settled by the owner or the boss with `finish_wf({ wfId, outcome?, summary?, merge?, strategy?, message? })` (or a batch via `items`), which archives the workflow, removes the settled tasks from members' `[TASKS]` and re-anchors the newest state block; `merge: true` atomically merges `wt/<wfId>` (default `squash` on the root main branch, `no-ff` on department branches) with per-workflow conflict rollback, and `outcome: "cancelled"` stops running steps and discards the worktree. Pass `preview: true` for a read-only dry run. Batch previews evaluate each item independently against the current state without simulating earlier merges. A real batch processes workflows in list order and always moves the Boss root last, so list prerequisites before items that depend on them. A squash merge that would produce no project-file diff while the branch has unique commits or a dirty worktree keeps the worktree and leaves the workflow `awaiting_settlement`. The preview marks it blocked and suggests `strategy: "no-ff"` or `outcome: "cancelled"`. If the worktree record is already cleared, settlement recovery only archives the workflow. Leftover step rows from already-archived workflows are reconciled too. `finish_wf({ preview: true })` identifies these cleanup items, while legacy non-Boss direct tasks do not support preview. Close all child workflows before closing the boss root workflow (pure read-only workflows auto-complete with zero `finish_wf` calls).
- **`talk` (pure communication and blocking clarification, never moves task state)**: available to everyone but marked `model-only` (`talk({ target, text, wfId?, overrideManager? })`, 400 characters max), limited to in-flight correction, single-fact verification before acceptance, or blocking clarification — it **never changes task state, never reactivates a `pending_review` task and never re-attaches a `worktree`** (if the target holds a `pending_review` task the receipt suggests a `create_wf({ wfId, ... })` rework round instead; use `get_wf` for progress, `board`/`note` for shared background, and never paste code/logs or courtesy receipts like "got it"). Calls during empty-team bootstrap, on a paused team or out of scope are blocked with `blocked`; the boss side is equally protected by the direct-command gate; ordinary department members may talk only to their department colleagues and their manager, never to the boss.
- **`deliver` (formal versioned submission, `v1` / `v2+`)**: unified across all non-boss roles (`manager` / `worker` / `reviewer` / `explorer`). Required: `summary` (and `reworkResponse` on `v2+` after a rework round); optional `verdict: "pass" | "fail"` drives automated workflow branch routing on read-only/evaluation nodes, and optional structured fields (`rootCause`/`problem`, `approach`, `changes`, `verification`, `risks`, `remainingIssues`) may be omitted when not applicable. Rendered body is capped at **8,000 characters** and persisted atomically as an immutable `members/<dir>/deliverables/<taskId>.v<N>.md` (with a single active task, `taskId` binds automatically; after editing and verifying inside an isolated `worktree`, no manual `git commit` is needed — leave a clean change set and call `deliver`). Receipts ≤1,000 characters are sent **inline** to the dispatcher; longer deliverables (1,001–8,000 characters) deliver a compact summary plus the `.v<N>.md` path for on-demand `read`. An `explorer`'s `deliver` closes its task automatically. If a turn ends without `deliver`, the runtime forwards a fallback and reminds the superior to settle the workflow or start a rework round.
- **`report` (mid-task upward status, `kind` required)**: strictly `kind: "progress" | "blocker"` (rejects `"done"` and steers to `deliver`), and a `taskId` routes it precisely to the dispatcher.

A task that is still waiting on dependencies or queued in a pool waiting queue has no owning member session yet: amending it with `update_wf` only rewrites the ledger contract (no live `[TASKS]` sync, wake-up or viz arrow toward the `pool:<name>` pseudo-target), and the revision takes effect automatically once the task is activated or claimed by a pool member.

Finished work returns as `[deliver v<N> from 小满] (task …)` or `[reply from 小满] (task …)` to **the person who dispatched it**: to the boss conversation for boss dispatches, to that manager's session for manager dispatches (the header says "summarise and report to the boss" and it is injected as a followUp — an idle manager wakes and summarises right away instead of lying there), and the manager then summarises upward. Skipping levels to the boss is reserved for `reviewer` (`report({ to: "boss" })`); an ordinary `worker` inside a department may skip levels only in extreme severity while passing both `severity: "critical"` and `reason`, cc'ing the manager; if the dispatcher was fired mid-flight the receipt falls back to the boss rather than dangling. Messages from a superior to a report always go out as `steer` (inserted into the report's current turn immediately); messages from a report to a superior default to `auto`: **normal completions, progress and conversation use `followUp` (several followUps arriving while the superior runs a turn are merged in their original format and delivered once the turn ends; once 5 or more accumulate they are merged and injected immediately as `steer`), while failures, stall warnings and blocker `report`s / `deliver` submissions use `steer` (inserted into the current turn immediately)**. Deliverables over 1,000 characters arrive as a compact summary plus a `members/<dir>/deliverables/<taskId>.v<N>.md` path. To force everything inline or everything queued, switch it:

```bash
/ordon delivery steer   # insert everything into the current turn immediately
/ordon delivery queue   # hold everything until the boss's current turn ends
/ordon delivery         # no argument: print the current value
```

## Parallel writes: one checkout per task

Two write tasks running in the same directory trample each other's half-finished diffs, so **parallel** write tasks each get a temporary git worktree:

```
/ordon change README and docs together   →  the boss dispatches two workers in the same turn
worker A: .pi/ordon/teams/<name>/members/<workerA>/worktrees/<task A>/ (branched off the current branch)
worker B: .pi/ordon/teams/<name>/members/<workerB>/worktrees/<task B>/ (branched off the current branch)
  ↓ once both are done, the receipt carries a [worktree] path, and the boss can accept with the worktree tool or by hand
worktree({ action: "list" | "show" | "merge" | "drop" | "prune", id?, ids?, detail?, files?, include?, offset?, limit?, strategy?, message?, keepWorktree?, commit?, force? })  # layered worktree diff review (SOURCE/TESTS/CONFIG/DOCS/OTHER summary, file/category filters, line pagination), standing dept-* branch merge (root defaults to squash, nested departments to no-ff, never pushes), non-workflow/orphan drop, and stale prune (use finish_wf for wf-* pipelines)
/ordon worktree show <taskId>     # show committed, staged, unstaged and untracked changes
/ordon worktree merge <taskId> [--squash|--no-ff] [-m "<title>" | --message="<title>"]  # merge back into the registered base branch (the root main branch squashes into a single linear commit by default, nested department main branches three-way --no-ff to keep the base and refuse --squash); both -m and --message= accept quoted multi-word notes, the two strategy flags are mutually exclusive, and the isolated scene is cleaned up on success
/ordon worktree drop <taskId>     # discard changes: delete the worktree and branch
/ordon worktree prune [--all-teams] [--include-squashed] [--dry-run] # safely clean stale worktrees (empty/merged/missing directory) and merged orphan branches (including retired teams); "merged" is judged by base..HEAD commit counts, dirty or unmerged directories are never touched (empty commits, net-zero changes and hand-squashed unique history are kept by default; --include-squashed cleans orphan branches whose net changes exactly match a squash commit in HEAD, --dry-run only previews)
```

- **Facts and context ride in the dynamic state block**: once any member of a task completes, the system extracts this round's real changed files from git (excluding `.pi/ordon*`) together with a compact conclusion into `.pi/ordon/teams/<name>/facts.json` (including a marker for merges still pending; after merging the marker is cleared and the state-root map `<paths.root>/map.md` — a code skeleton of the repository — is refreshed from the actual merge base (nested department merges refresh it too, and direct writes by the boss re-refresh it), while a new task clears it). The shared board `board.md`, the bounded handover notes `members/<dir>/notes.md` (4000 characters by default, prepended with the newest entries and trimming the oldest entries) and `facts.json` all land in the member's `[ORDON ACTIVE]` state block (`[BOARD]` / `[NOTES]` / `[FACTS]`), anchored at the tail under a slow-moving scope and frozen in place across turns, never re-pasted into dispatch bodies. When a reused member's session grows too long, compact it by hand with `/ordon compact <member|all> [note]`.

- **A write task waits when the main directory is busy; `isolate: true` writes in parallel; optional `writeScope` guards parallel file boundaries**: when a write task is already running in the main directory, a later write task without `isolate` waits for it to finish and then picks a working directory according to the parallel situation at that point; when dispatching across turns or departments, pass `isolate: true` in `create_wf` to give that write task its own git worktree immediately without waiting for the main-directory writer. Pass `writeScope` (string entries for exact paths, trailing-slash directory prefixes such as `src/dir/`, glob patterns such as `test/team/approval*.test.ts`, explicit disambiguators `"file:.gitignore"` / `"dir:.github"`, or advisory symbol intent `"src/workflow/runtime-tasks.ts#resetMemberProfiles"` / `"path#sym1,sym2"`; mutually exclusive with `readOnly: true`, while `files` remains pure read-only reference pointers) to check for overlaps across all open and unmerged `pending_review` write tasks repo-wide (masking cross-department subordinates behind their department name): colliding paths/symbols emit a non-blocking `[Potential write overlap]` warning (naming the colliding symbol when applicable), whereas two tasks declaring disjoint `symbols` on the same file downgrade to a concise `[Same-file parallel (disjoint symbols)]` info note, while runtime guards still mechanically block member `write`/`edit` calls outside declared paths (and fail closed on out-of-scope worktree diffs at `deliver`, expandable live via `update_wf`). A department `worker`'s write task never uses the main directory: if the department already has a main branch (or the department manager dispatches and lazily creates one), the worktree is always branched off the department main branch and merged back after the manager accepts.
- **Isolated sessions exit lazily**: after an isolated task completes, the member releases the worktree session and checkout lock via `release-dir` immediately (so acceptance or merging can start at once) instead of eagerly rebuilding an idle session in the main directory; the next dispatch lazily starts one in the target directory, sharing `ModelRuntime` inside the same rack to cut cold-start cost.

- **Isolate only when parallel**: with a single write task, or in a non-git repository / detached HEAD, everything runs in the main directory —
  an extra checkout would hide what the boss just committed, for no benefit.
- **No silent overwrite**: when a worktree is created by hand and the main directory has uncommitted changes, the request is refused outright (no stashing or overwriting on your behalf); parallel dispatch tolerates existing main-directory changes, and each worktree branches off HEAD without carrying those changes along.
- **Cross-process consistency**: roster, approval and handover reads/writes are wrapped in state locks under `.pi/ordon-locks/` (`node:sqlite` file locks, released by the OS when a process exits). Two foregrounds running at once never overwrite each other's approval outcome or lose names. Clearing state keeps lock files.
- Tasks of the same member run in order. Acceptance merges or discards must wait until the member has left the isolated directory. Task ids and bases are stored with the project, so they survive a restart.
- **Cleanup after a squash acceptance**: the root main branch squashes by default, so the isolated branch's commits are not ancestors of the main branch; automatic cleanup (prune and drop without force) never deletes that unique history just because the tree contents match. When the default squash produced no new commit (empty commit, net-zero change, or already hand-squashed) while the branch still holds unmerged commits, merge itself reports success but keeps the worktree and branch, hinting at `strategy: "no-ff"` to preserve history or a confirmed `drop` with `force: true`; empty branches and branches that are already ancestors are cleaned as usual. After delivery keeps the scene and files are moved away, merge can be retried, and whether the retry cleans up depends on that merge's result (success is not guaranteed after base or branch state changes) — identical files never mean merged history. The read-only `finish_wf({ preview: true })` dry run reports this no-diff squash case as BLOCKED instead of READY.
- Previews and automatic acceptance skip `.pi/ordon/`, `.pi/ordon-locks/` and the legacy `.ordon/`. If a branch already committed such state, the merge pauses and keeps the worktree.
- The checkout directory has its own lock: the foreground holds a shared lock while dispatching, the rack takes another once it receives the directory, and acceptance or discard needs an exclusive one. If the foreground is killed while the rack keeps running, another foreground cannot clean that directory.
- **Conflicts keep the scene**: `merge` never rolls back automatically; the worktree, the temporary branch and the conflict markers in the target directory all stay (three-way merges detect `MERGE_HEAD` and hint at `git merge --abort`, root-main-branch `squash` merges detect `.git/SQUASH_MSG` and hint at `git reset --merge`), and `merge` lists the conflicting files once in both the English and Chinese receipt for you (or the boss) to resolve.
- **Two-layer merge strategy (internal three-way `--no-ff` keeping the base, root main branch squashing into one linear commit)**: `reviewer` never creates isolated directories; a `manager` creates its department main branch and `worktree` on demand (`worktree init`, or the first isolated dispatch branches off the parent branch automatically), and merging staff parallel tasks into the **department main branch** (plus `worktree sync`) always uses a three-way `git merge --no-ff`, so the common ancestor of parallel sibling branches inside the same department never breaks; the final merge into the **user's root main branch** by the boss uses `strategy: "squash"` by default, compressing the department's several merges and intermediate snapshots into **1 single-parent linear commit carrying the task title semantics** (a custom `message`, or an explicit `strategy: "no-ff"` / `--no-ff` preserving branch topology, are also accepted). Passing `squash` explicitly for a nested department target is refused before any Git or directory change and keeps the scene, never silently downgrading; target and strategy are resolved together by `resolveMergeTarget` against canonical paths (an old record whose `parentPath` points at a root alias is still treated as the root target), and the CLI, the boss tool's precheck and the actual merge share one source, with the precheck running before the confirmation popup and the release of the resident directory.

## Interface

```
─ ordon · talking to boss · 2 people · 1 running ──────── esc exit ─
 1. ● 阿岩 · worker · running                       checking the second paragraph
 2. ○ 小满 · worker · idle
   … the native chat area (tables, code blocks and tool calls keep pi's native rendering) …
   ↑15k ↓1.6k R21k CH45.0% $0.048 1.9%/500k (auto)            (magpie)
```

- **No full-screen frame and no footer takeover**: the status line sits above the editor (`setWidget(…, {placement:"aboveEditor"})`),
  and pi's own footer (path/branch/tokens/context/model) always stays visible — the early version wrapped the screen in a heavy frame with a full-screen overlay + `setFooter`
  and the footer disappeared. The chat area is not touched at all (adding a gutter bar to each message would break markdown).
- The panel sits above the input box, **always ending in a single status line**: conversation target, team size and running count, plus the task name when there is room; a stuck or lost member adds `⚠ N abnormal` on the right; the right-edge hint follows the state (boss busy shows `esc interrupt`, idle shows `esc exit`).
- While the boss has an execution plan, a plan box hangs above the status line (at most 9 lines): a `╭─ boss plan · k/N · note` header and one line per step `│ ✓ done / ● running / ○ pending`; without a plan the panel is just the status line. The member list no longer lives in the panel: the full roster (indexes and internal `name`) comes from `/ordon status`, and the whole team from `/ordon view`.
- Switching to a member (`/ordon switch <name>`) moves the status line's target and hangs a focus block: a focus header (`╭─ ● 阿岩 · worker/研发部 · running`), its three-state steps (if any) and the live log — scrolling upward within a fixed-height block (the log keeps `8 − planRows` rows, at least 1, when a step tree with a truncation hint is shown),
  keeping original newlines, indentation, punctuation and the latest tool details, with the line being written marked `▸`.
- Narrow windows (under 60 columns) keep only the status line: the task name yields first, the target and counts always stay.
- Pressing `Esc` in the input box: while the boss is running it aborts the current turn, with text in the box it clears the input, and when truly idle it exits the mode (background tasks keep running).

## Roles (the tool set is a hard limit, not prompt discipline)

<!-- AUTO-GENERATED:ROLES:START -->
> Auto-synced from `registerBossTools` and `ROLE_TOOLS` in `src/rack/rack-protocol.ts` (`pnpm docs:sync`).

| Role | Tool set | Responsibility |
| --- | --- | --- |
| **boss** | `wait`, `pause`, `resume`, `hire`, `fire`, `dept`, `pool`, `note`, `board`, `create_wf`, `update_wf`, `get_wf`, `finish_wf`, `plan`, `talk`, `worktree`, `bg_task`, `codemode` | Global gatekeeping: read-only investigation, root workflow, forming the team, delegating by default to direct staff (personally only tiny edits & global checks), settling and merging linearly |
| **manager** | `read`, `write`, `edit`, `grep`, `find`, `ls`, `bash`, `codemode`, `board`, `hire`, `fire`, `dept`, `pool`, `create_wf`, `update_wf`, `finish_wf`, `get_wf`, `plan`, `worktree`, `bg_task`, `talk`, `note`, `deliver`, `report`, `wait` | Department lead: maintains its board, creates the department main branch on demand (`worktree init`; root writes are hard-blocked beforehand), runs async `bg_task` checks, dispatches/settles direct reports & sub-managers, and reports upward |
| **worker** | `read`, `write`, `edit`, `grep`, `find`, `bash`, `ls`, `codemode`, `get_wf`, `plan`, `worktree`, `bg_task`, `talk`, `deliver`, `report`, `wait` | Executes work; inside a department may `talk` only to colleagues & its manager (never boss), may create/drop disposable scratch worktrees under its own `members/<dir>/worktrees/`, and delivers versioned outputs via `deliver` |
| **reviewer** | `read`, `grep`, `find`, `ls`, `bash`, `codemode`, `get_wf`, `plan`, `bg_task`, `talk`, `deliver`, `report`, `wait` | Read-only + runs tests (**no write permission**); submits review verdicts via `deliver` and may escalate via `report({ to: "boss" })` at any time |
| **explorer** | `read`, `grep`, `find`, `ls`, `bash`, `codemode`, `get_wf`, `plan`, `bg_task`, `talk`, `deliver`, `report`, `wait` | Zero-bias read-only verifier & investigator (**no `write`/`edit`, no `bili`**); serial single-task context with clean-room `independent: true` acceptance & in-cache structural distillation (≤5,000 chars) on auto-close |
<!-- AUTO-GENERATED:ROLES:END -->

### Four Orthogonal Dimensions (`Role × Context × Lifecycle × Access`)

Rather than proliferating specialized agent roles, `ordon` models every staff member along four independent dimensions (always respecting role safety boundaries — e.g. `reviewer` and `explorer` remain read-only, and `manager` keeps department worktree rules):

| Dimension | Values | Controls |
| --- | --- | --- |
| **Role** | `worker` / `reviewer` / `explorer` / `manager` | Responsibility, tool boundary, and reporting chain |
| **Context** | `continue` / `fresh` / `distilled` | What conversation/project context a member starts a task or rework with (`worker`/`reviewer`/`manager` default to `continue`; `explorer` defaults to `distilled`; clean-room `independent` acceptance tasks always reset and reject `contextMode: "continue"`, including on rework) |
| **Lifecycle** | `permanent` / `temporary` | Whether the member or task-force department persists across tasks or auto-releases on completion |
| **Access** | `readOnly` / `scoped write` (`isolate` + `writeScope`) | What files and worktrees the task may inspect or modify |

Combining these dimensions covers long-lived module owners (`worker + continue + permanent`), clean-slate bug fixes or stuck-rework resets (`worker + fresh + permanent`), distilled-knowledge handoffs (`worker + distilled + permanent`), burst task forces (`worker + fresh + temporary`), independent patch re-reviews (`reviewer + fresh + permanent`), and fresh-eyes milestone or cold-start exploration (`explorer + distilled/fresh + permanent/temporary`) without adding extra roles.

- **Clean-room independent acceptance (`create_wf({ target: <explorer>, independent: true })`)**: an explorer-only (or explorer-pool), read-only fresh-eyes acceptance pass. When dispatched by Boss, it walks the root lineage through the live ledger and the full task history (`task-history.jsonl`) to inherit the global root requirement; when dispatched by a department manager, it anchors to that manager's own delegated department contract (`parent`) rather than climbing past it to Boss's global root, so sibling departments' unmerged changes never trigger false failures. Recorded context, acceptance criteria, and constraints are inherited cleanly without noisy empty placeholders. It forbids `isolate`/`writeScope` and `contextMode: "continue"`, always forces `pipe: "none"` and resets the explorer session context, and inherits no prior review verdicts, fix suggestions, `[BOARD]`, or `[FACTS]`.

- **`codemode` for everyone and the `model-only` boundary**: pi's built-in `codemode` sandboxed script tool is enabled by default for the boss (activated automatically when entering ordon mode) and for every staff role (the `models` API is off on the member side to respect per-role model tiers and save tokens); every state-writing, control-flow and management tool (foreground and background: `wait` / `plan` / `hire` / `fire` / `dept` / `pool` / `create_wf` / `update_wf` / `finish_wf` / `worktree` / `bg_task` / `board` / `note` / `talk` / `deliver` / `report` / `pause` / `resume`) is marked `exposure: "model-only"`, and only the pure read-only query tool `get_wf` stays open to `codemode` scripts. Set `"codemode": false` in the global `~/.pi/ordon/config.json` or the project `.pi/ordon/config.json` to turn it off.
- **`bwrap` kernel sandbox for read-only roles (on by default on Linux)**: on Linux, `bash` for `reviewer` / `explorer` and for a `manager` inside a git repository that has not yet moved into its department main-branch worktree (the restriction lifts once it has) runs wrapped in `bwrap --ro-bind / / --tmpfs /tmp` by default (disable with the config key `"readonlySandbox": false`); inside it `/tmp` is a writable **tmpfs living only for a single command** (dropped afterwards, never kept across calls; when the cwd itself sits under `/tmp` the tmpfs is not mounted and `/tmp` goes read-only with the rest of the system). On non-Linux hosts, without `bwrap`, or with user namespaces disabled, it degrades automatically to the read-only role convention.
- `manager` is capability-isomorphic with `boss` (it holds `write`/`edit`/`bash`/`board`/`worktree`) but is guarded twice, by directory and by level: inside a git repository it is hard-blocked from `write`/`edit` on the root main directory until it enters its department `worktree`, and `worktree merge` is strictly limited to its own department main branch (merging its superior's or the root main branch is forbidden).

### Read-only is a convention, not a sandbox (already accepted risk)

Member sessions load Bili (`billion-context`) from pi's extension config and may then use the registered context tools such as `compress`, `decompress`, `search_context`. Without Bili they fall back to the role tool table. A tool list passed explicitly through the rack protocol takes precedence.

The `reviewer` allowlist **does contain `bash`**: on Linux with `bwrap` available the `readonlySandbox` kernel read-only mount backs it by default, but on non-Linux hosts, without `bwrap`, with user namespaces disabled, or with `"readonlySandbox": false`, `bash` can still run `printf >> file`, `git checkout`, `rm` — in those degraded scenarios "read-only" remains a **role convention** (tool table + prompt), **not a filesystem-level enforcement**. Any prompt injection that gets it to run commands can make it change files.

We **deliberately** keep `bash`: review needs to run tests, read git history and inspect build artifacts; without it, review is just reading code. The consequences and recommendations of the accepted risk:

- Consequence one: a well-behaved reviewer will not touch files; a misbehaving one (injected, or driven by its own zeal) can.
- Consequence two: several members run in **the same working directory**, so a mistaken edit hits other people's work and your repository directly.
- Recommendation: run untrusted work (external repos, unfamiliar prompts) inside a container or a one-off clone; commit important branches before dispatching so a mishap can be inspected with `git diff` and rolled back.
- To tighten it, edit `ROLE_TOOLS` in `src/rack/rack-protocol.ts` (drop `bash` from `reviewer`) — at the cost of read-only review that cannot run tests.
- `reviewer` may report upward past their manager with `report({ to: "boss" })`.
- Conversation and panels always address members by codename; each newly hired member owns `members/<department>-<role>-<codename>-<name>/` for generation 1 (omitting empty department for Boss direct reports and deduplicating `<codename>` when it matches `<name>`) and appends `-g<generation>` from generation 2 onward — or `--g<generation>` on a collision — holding `session.jsonl`, `status.json`, `notes.md`, `worktrees/<taskId>/`, and `deliverables/<taskId>.v<N>.md` (existing recorded member folders remain pinned as-is).
- Review is **selective**: the boss or manager decides at dispatch time whether an independent reviewer or explorer pass is needed.
- Departments are **standing headcount**, not a grouping for one task: membership persists across tasks, department members are managed by their manager, and with the manager seat vacant the department enters a "awaiting appointment" state (receipts and reports during the vacancy are persisted per department and delivered in arrival order after an appointment or recall).

## Redaction on disk: status only keeps tool names (M13)

`members/<dir>/status.json` is a plain-text file, so two kinds of content are stripped before it is written:

- `currentTool` (the human-readable form including arguments, e.g. `bash export TOKEN=… && curl …`) → only `currentToolName` (`bash`) survives;
- `lastText` / `recent` / `preview` (the model's own text) and `planCurrent` (the current step title and note) → dropped entirely, keeping only the pure counters `planDone` / `planTotal`.

The in-memory copy is not stripped, so panels and `/ordon status` still show the human-readable form; only **disk** and the **per-turn injection block** are argument-free.
Rationale: `bash export TOKEN=…` would write a secret into the repository, and the injection block enters the model context every turn, so user content inside arguments would follow it all the way.

## Naming

Every member has two names:

- `name`: a stable ASCII id (`w1` / `docs`) used for directories and session file names.
- `codename`: the actual human name spoken aloud (阿岩 / 小满 / 老陈). Role names (`docs` / `worker` / `fixer` / `dev`, and variants carrying `bot`/numeric suffixes) **are rejected**.

Panels and conversation always use the codename; the filesystem always uses the name.

## Bulk hiring / firing

```jsonc
hire({ members: [
  { name: "w1", codename: "阿岩", role: "worker",   department: "研发部" },
  { name: "w2", codename: "小满", role: "reviewer", department: "研发部" }
]})
fire({ names: ["w1", "w2"] })
```

- The count is the total after hiring. Every valid batch (initial or expansion, permanent or temporary) within `maxTeamSize` (30 by default) joins directly with no approval needed.
- An empty `department` **means direct to the boss** (no department). When targeting a department that does not exist yet, the batch must either
  hold exactly one person (it lands first and the manager seat waits for the boss to appoint one) or include a `role: "manager"` member.
- A duplicate name, a codename that is a role name, or exceeding the hard cap (30 by default) **rejects the whole batch** — never a partial one.

### Departments

Departments persist across tasks and support **multi-level nesting** (default `maxDepartmentDepth = 2`, i.e. three management layers `boss → first-level department → second-level sub-department → staff`, configurable in `config.json` or via `/ordon settings set`; values above `6` remain valid and are shown as-is, while the interactive settings panel enumerates only the first `6` manager levels, with deeper overrides set through `config.json` or CLI), and **a department must be created with a manager** (who must already be on the roster). The boss and any manager below the depth cap can reshape the organization with the `dept` tool, and the user can manage it directly with `/ordon dept`:

```
/ordon dept                                    # list departments as the full multi-level tree plus direct-to-boss members
/ordon dept new 研发部 林舟                        # create the first-level department 研发部 with 林舟 as manager (also promoted to role manager)
/ordon dept new 平台组 陈屿 --parent 研发部         # create the second-level sub-department 平台组 under 研发部 with 陈屿 as sub-manager
/ordon dept move 平台组 阿岩 何明                # move existing members into the target department (pass direct to move them back to the boss)
/ordon dept lead 研发部 阿贰                       # appoint or replace a manager after the seat empties
```

- **Department names must be functional names** (e.g. `研发部` / `质量部` / `前端部`); technical terms and code directories (e.g. `core` / `cache` / `runtime`) are forbidden, and both the help text and these examples follow that rule.
- **Member codenames containing spaces must be quoted** in `/ordon dept new|move|lead` (e.g. `/ordon dept move 平台组 "Ada Lovelace"`), or pass the internal member id; an unquoted span that could mean one member or several is refused with a hint instead of guessing.
- **Staffing by department, span thresholds and cross-role memory distillation**: `hire` accepts a `departments` argument that creates standing functional departments complete with a manager and members in one call (nested sub-departments and top-ups of existing departments are supported too, alongside direct `members`): when the number of direct reports reaches `directSpanRemindThreshold` (8 by default, adjustable or set to `0` to disable via `/ordon settings`; each standing direct `pool` counts at 80% of its permanent members, rounded up, min 1), `hire` suggests grouping staff by function before further dispatch. Each lead counts their own staff and immediate department managers. The staffing guide checks planned hires too. For existing teams, `[TEAM]` keeps the reminder visible while there are staff to group and another level is available. Reminders never block hiring or move anyone automatically. After `dept` creates a department, moves members or swaps managers, the system `rebind`s the affected members' roles and tools, refreshes the `[ORDON ACTIVE]` staffing block, and silently writes an org-change notice (without waking models or interrupting in-flight tasks). Whenever a real role switch happens (an ordinary member becoming a manager, a demoted manager returning to the ranks), the system distils that member's session memory exactly like a clone: it appends a new root branch (`parentId: null`) that wipes all previous role conversation, thinking, injected blocks and execution-tool history while keeping the deduped read-only investigation and recent conclusions (auto-compacted by pi above the configurable `cloneInlineTokenLimit`, 50000 tokens by default), and 100% of the old branch's billing and usage ledger is preserved.
- **Two-level downward visibility and tree isolation**: in `[TEAM]`, the boss and every manager share one downward visibility model (level one: direct members and direct sub-managers, who get dispatched first; level two: the sub-managers' direct reports; deeper levels are transparent to superiors, and the boss keeps explicit `taskId` queries and a global fallback). Ordinary members see the full straight-line reporting chain (e.g. `second-level manager → first-level manager → boss`) plus department colleagues; managers see and collaborate only with sibling managers under the same parent (hard isolation across branches); human-facing views such as `/ordon view`, `/ordon dept` and `/ordon status` always show the complete multi-level tree.
- **No department means direct to the boss**: managers cannot reach them and they have no management authority. A sitting manager may hire executors, reviewers and explorers only for its own department, and its `worktree` inspect/clean scope covers the department and its direct sub-departments (merging the main branch still belongs to the boss).
- When a manager leaves, the department stays with a vacant manager seat. Proactive reports and receipts for the departed manager's tasks are kept per department in `.pi/ordon/teams/<name>/handover.json` (when a second-level sub-manager reports upward and the parent seat is vacant, the message lands in the parent department's handover book too), and are handed to the new manager in arrival order after an appointment. Each message is cleared from the handover book only after it is written into the member's session; failed deliveries are kept.
- The first line of a member's prompt states its affiliation (`You are a member of the "研发部" department.` / `You are a member directly reporting to boss.`).
- The fallback department `general` in old rosters is migrated to "direct to boss" on load (`migrateDirect()`).

### Suspension, dissolution, and recall

`fire` **is not destruction**, it is suspension: the person stops, the tasks stop, the scene is archived, and it can be recalled within 30 minutes.

```
/ordon fire 阿岩              # suspend one person; returns the archive file path
/ordon fire "Ada Lovelace"   # quote a codename containing spaces (or use the internal member id)
/ordon dept suspend 研发部    # suspend a whole department; returns dept-<hash>-<time>.md
/ordon recall                 # see who is still inside the recall window (minutes left)
/ordon recall 阿岩            # recall one person (restores role/department/codename/session file)
/ordon recall --dept 研发部   # recall a whole department
```

- Archives live in `.pi/ordon/teams/<name>/archive/`: one per member, listing **what was in hand when it stopped** (running / queued / reported + the report summary),
  the session file and the recall deadline. Dissolving a department writes one more whole-department list.
- Running and queued tasks stop at the moment of suspension (`stopMemberWork()`); no further receipts arrive.
- **Quote codenames that contain spaces** (e.g. `/ordon fire "Ada Lovelace"`, `/ordon compact "Ada Lovelace" keep API notes`); an unquoted spelling that could also be split into multiple members or a target plus instructions is refused with a hint to quote it or use the internal id, so destructive commands never silently pick the wrong member.
- **The 30 minutes are wall-clock**, the deadline is stored with the project (`recalls` in `team.json`); after it the member leaves automatically, while archives and historical reports stay readable.
- Recall **only checks the hard headcount cap** (30 by default) and needs no approval; it restores the same person: original codename, role, department,
  and the same session file (continuing the previous memory). If the original department was dissolved when recalling one person, that person returns to "direct to boss".
- A whole-department recall brings the manager back too; if the manager was fully deregistered during those 30 minutes, `/ordon dept lead <dept> <member>` appoints a new one.

## Model Tools

<!-- AUTO-GENERATED:TOOLS:START -->
> Auto-synced directly from live TypeBox schemas in `registerBossTools` and `createMemberTools` (`pnpm docs:sync`).

| Tool Signature | Roles | Exposure | Key Enums | Summary |
| --- | --- | --- | --- | --- |
| `wait({ targets?, events?, idleTimeoutMs?, mode? })` | all | `model-only` | `events`: `delivery` \| `progress` \| `blocker` \| `stalled` \| `bg_complete` \| `bg_failed` \| `talk` \| `approval`; `mode`: `any` \| `all` | Suspend turn until tasks, bg_tasks, approvals, or matching events wake you. |
| `pause({ reason? })` | boss | `model-only` | — | [model-only] Pause all currently working members, preserving current tasks, ledgers, and worktree state; idle members stay idle. A later call to resume restores the previously working members. |
| `resume()` | boss | `model-only` | — | [model-only] Resume work paused by pause: wake only the members that were working before the pause; idle members stay idle. |
| `hire({ departments?, pools?, members? })` | boss, manager | `model-only` | — | Batch-hire direct members, departments, or homogeneous pools (standing or temporary: true; supports cloneFrom). |
| `fire({ names })` | boss, manager | `model-only` | — | [model-only] Suspend (fire) one or more members and archive their state (recallable via /ordon recall for 30 min). |
| `dept({ action, name?, department?, manager?, members?, workflows?, preview?, temporary?, parent? })` | boss, manager | `model-only` | `action`: `create` \| `move` \| `lead` \| `dissolve` \| `transfer` | Organize seated members into departments or transfer live workflows/members to a manager (create/move/lead/dissolve/transfer). |
| `pool({ action, name?, role?, members?, temporary?, releaseMembers? })` | boss, manager | `model-only` | `action`: `create` \| `add` \| `remove` \| `dissolve` \| `list`; `role`: `worker` \| `reviewer` \| `explorer` | Manage seated homogeneous pools (create/add/remove/dissolve/list; use hire({ pools }) to hire). |
| `note({ target, text, wfId?, mode? })` | boss, manager | `model-only` | `mode`: `prepend` \| `replace` | Leave a silent persistent per-member constraint/reminder in [NOTES] without waking them (optional wfId auto-clears on finish_wf). |
| `board({ content?, prepend?, oldText?, newText?, wfId?, department? })` | boss, manager | `model-only` | — | Read/write the root board or a workflow-scoped board via wfId (<= 2000 chars), or read a direct department board. |
| `create_wf({ nodes?, edges?, wfId?, title?, goal?, context?, parentWfId?, preview?, target?, files?, writeScope?, readOnly?, refs?, snapshotId?, independent?, outputSchema?, gate? })` | boss, manager | `model-only` | — | Launch/rework workflows: default { nodes, edges } graph (gate: [...] shorthand, work->check { run }, work->eval, fail-back loops, parallel/join, composite depts) or 1-node { target, goal } shortcut (target='boss' for root); adapt mid-flight via update_wf. |
| `update_wf({ wfId, nodeId?, target?, effective?, handoffNote?, title?, goal?, files?, writeScope?, context?, refs?, extendCycles?, nodes?, edges?, addEdges?, removeEdges?, output?, preview?, overrideManager? })` | boss, manager | `model-only` | `effective`: `handoff` \| `next_attempt` \| `now` | Amend running node(s)/Boss root, rebind a node target (handoff/next_attempt/now), evolve running or awaiting_settlement topology, or extend loop cycles. |
| `get_wf({ wfId?, section?, detail?, deliverables?, format? })` | all | `model + codemode` | `section`: `decisions` \| `profiles`; `detail`: `compact` \| `standard` \| `full`; `format`: `text` \| `json` | Inspect workflows, triage dashboard (decisions), or member profiles. |
| `finish_wf({ wfId?, items?, outcome?, summary?, merge?, exportBranch?, dropIgnored?, strategy?, message?, preview? })` | boss, manager | `model-only` | `outcome`: `done` \| `cancelled`; `strategy`: `squash` \| `no-ff` \| `linear` | Settle/merge/exportBranch (or preview) workflows & dept deliveries, cancel workflows, or close Boss root. |
| `plan({ note?, wfId?, steps?, advance?, taskId? })` | all | `model-only` | — | Track 2–8 step checklist: advance at each phase transition in parallel with your next tool. |
| `talk({ target, text, wfId?, overrideManager? })` | all | `model-only` | — | Send a live message needing a reply (<= 400 chars; wakes idle recipients; no state changes). |
| `worktree({ action, id?, ids?, snapshotId?, detail?, files?, include?, offset?, limit?, integration?, strategy?, units?, message?, keepWorktree?, commit?, onConflict?, abort?, overrideManager?, force?, includeSquashed?, allTeams?, dryRun?, tag?, from? })` | boss, manager, worker | `model-only` | `action`: `list` \| `show` \| `snapshot` \| `merge` \| `sync` \| `drop` \| `prune` \| `init` \| `commit` \| `create`; `detail`: `summary` \| `full`; `include`: `source` \| `tests` \| `config` \| `docs` \| `other`; `strategy`: `squash` \| `no-ff` \| `linear`; `onConflict`: `abort` \| `keep` | Inspect diffs / integration preview (list/show), materialize combined verification snapshot (snapshot), sync idle wf-*/dept-* against base (sync), prune stale branches, merge standing dept-* branches or verified dept snap-* snapshots, or drop non-workflow worktrees (use finish_wf to settle wf-*). |
| `bg_task({ action?, command?, id?, label?, wfId?, snapshotId?, timeoutSeconds?, tailLines? })` | all | `model-only` | `action`: `start` \| `list` \| `status` \| `cancel` | Run heavy/long build/test commands in background via host queue (start/list/status/cancel). |
| `deliver({ taskId?, summary, verdict?, rootCause?, reworkResponse?, changes?, verification?, risks?, approach?, items?, data? })` | members | `model-only` | `verdict`: `pass` \| `fail` | Call alone to submit versioned deliverable (<= 8000 chars); ends turn on sole task. |
| `report({ text, taskId?, kind, to?, severity?, reason? })` | members | `model-only` | `kind`: `progress` \| `blocker`; `to`: `up` \| `boss`; `severity`: `normal` \| `critical` | Report mid-task progress or blockers to the assigner or boss. |
<!-- AUTO-GENERATED:TOOLS:END -->

Key behavioral notes (see [`docs/DESIGN.md`](docs/DESIGN.md) for full invariants):
- **`hire` model layering**: Never exposes `model`/`thinkingLevel` overrides — member model and thinking defaults live strictly in `config.json` / `/ordon settings` (`roleModels`/`roleThinking` and `managerModels`/`managerThinking`).
- **`create_wf` dry-run & rework**: pass `preview: true` for a zero-side-effect compilation preview (`Worktree`, `Access`, `Settlement`, topological levels, `[Potential write overlap]`); pass an existing `wfId` on an `awaiting_settlement` or `blocked` workflow to start rework round `N+1` on its `wt/<wfId>`.
- **`get_wf` views & Codemode data plane**: surfaces the Tier-2 `[ORG]` tree and `[TEAM STATUS]` separating **Allocation** (`assigned`/`available`) from **Execution** (`idle`/`starting`/`running`/`stuck`/`dead`); `section: "ready" | "decisions"` returns uncapped `AWAITING SETTLEMENT` dossiers; `section: "changes"` returns incremental deltas; `section: "capabilities"` intersects Pi's live tool registry with runtime guards; `format: "json"` (with `wfIds` and `include: ["deliverables", "diff", "integration"]`) resolves directly to a parsed object in `codemode`, and owner-only `format: "definition"` exports a static `create_wf`-compatible spec.
- **`worktree` & `bg_task`**: `worktree({ action: "show", integration: true })` runs zero-side-effect `git merge-tree --write-tree` previews (including department `strategy: "linear"` with `units: [...]`), `action: "snapshot"` materializes a disposable combined checkout for `bg_task({ snapshotId })`, `action: "sync"` updates a workflow/department worktree baseline, and active `wf-*` pipelines settle via `finish_wf`.
- **`deliver` & `report`**: `deliver` writes immutable `members/<dir>/deliverables/<taskId>.v<N>.md` (8,000-character cap; ≤1,000-character inline, >1,000-character summary + path; `reworkResponse` required on `v2+`); `report` is strictly `kind: "progress" | "blocker"`.

## State injection (modeled on pi-goal-x)

`context_with_system` injects a single `display:false` `[ORDON ACTIVE]` state message, anchored at the tail, for the boss and members to read (state messages are never persisted, so history only ever holds one copy). `LiveContext` uses one shared two-layer `scope` / `lazyScope` piggyback re-anchor strategy: strong-consistency changes (e.g. the boss's empty-team bootstrap, warnings, approvals, external `/ordon` commands, or a member's own task/notes/role/department/working-directory changes) re-anchor immediately; weak-consistency changes (e.g. staffing/board/root-task/closure changes triggered by the boss's own tools, or a member's `[TEAM]`/`[BOARD]` broadcasts) only mark drift and re-anchor on an explicit compaction, the next strong re-anchor, or the first drift once 33 requests have passed (`plan` and `facts` never trigger a re-anchor, and TTL expiry is never guessed from wall-clock time), maximising prefix-cache survival. See [`docs/DESIGN.md`](docs/DESIGN.md) for the full design.

```
[ORDON ACTIVE team=2 tasks=1]
[TEAM]
direct (dispatch first): 老周(manager)/研发部
研发部 reports (coordinated by 老周): worker×1
[TASKS active=1]
Current: t-20261204-01 [active] from=user · 修复 README 里的错字
[BOARD]
# Goal …
```

With tasks pending and an empty roster, pending/rejected approvals, no root task yet, a paused team or a stuck-member warning, a `[NOW]` section is appended on demand to suggest the next step; once the team is staffed and a root task exists in the normal execution phase, `[NOW]` disappears to avoid repeating the same lecture every turn. `context_with_system` also replaces the host's default coding-assistant `<preamble>` at token 0 with the current role's own first-section persona (without rewriting an explicit user `customPrompt`, and byte-identical across turns so the cache survives). Free text passes through `sanitizeSectionPayload` against section escapes.

## Architecture

- **The foreground is the boss**: no separate session is opened for the boss. `before_agent_start` appends `agents/boss.md` to the system prompt inside the mode and restores it on exit.
- **rack subprocesses**: every `rackSize` (6 by default) members share one `pi` subprocess, and each member is one in-process `AgentSession` (measured at roughly +13MB PSS per session versus about 193MB for a standalone process). While the process lives, several members work concurrently.
- **Model and thinking-level tiers (including multi-level manager inheritance)**: user-level `~/.pi/ordon/config.json` and project-level `.pi/ordon/config.json` merge (project wins; `roleModels` / `roleThinking` / `managerModels` / `managerThinking` merge per key, and an empty string or `null` in the project clears the global override). `hire` exposes no `model` / `thinkingLevel` parameters: member model configuration lives in config `roleModels` / `roleThinking` (by role: `worker` / `reviewer` / `explorer` / `manager`) and `managerModels` / `managerThinking` (by nesting depth: `"1"` = first-level manager, `"2"` = second-level …; configurable via `/ordon settings` or `config.json`), while any legacy per-member value already persisted on a member record is still honored first. An unconfigured sub-department manager inherits its direct superior's model and thinking level level by level (the legacy `roleModels.manager` remains an L1 fallback). Effective priority: `legacy per-member record > the manager tier config (or role config) > the superior manager / superior tier config > the boss's current model and thinking level > the pi default`. Members without their own model follow the boss's current model (synced on the next dispatch after the boss switches models); an unresolvable model name or a missing provider credential falls back to the pi default model with a warning, without blocking the dispatch.
- **Member context compaction policy, per-tier member skills, and in-session hot config (`/ordon settings`)**: every configurable knob can be set in `config.json` or directly in the session window with `/ordon settings` (alias `/ordon setting`, English UI by default with a built-in `language` entry switching `en`/`zh`; supports search, `←`/`→` to adjust numbers, Enter for plain numeric input, sub-menus for multi-level manager model/thinking/skills and immediate hot application; non-interactive mode or `--plain` prints text, and `/ordon settings set <key> <value> [--global|--project|--team]` also works — a matching pair of outer quotes around the whole value is stripped before parsing, so `"zh"` or `"docs/**, *.md"` persist without quote characters —), including `maxTeamSize` (hard cap on total team headcount, 30 by default) and `directSpanRemindThreshold` (the direct-report count that triggers a department reminder, 8 by default, `0` to disable; standing direct pools count at 80%). **Member skills are isolated by default** (`roleSkills` / `managerSkills`, all disabled by default so third-party/global skills like `pi-subagents` never leak into member contexts; foreground Boss stays unchanged): `/ordon settings` lets you disable all or independently toggle any skill currently loaded by Pi for each manager level (`L1..Ln`, unset levels inherit their superior) and `worker` / `reviewer` / `explorer`. `memberCompaction` controls member-side compaction independently (it never affects the foreground boss): `memberCompaction.bili` defaults to `true` (pulled in automatically when the user has `billion-context` installed, never installed otherwise; `false` forbids members from loading `billion-context` and its tools, reserving them for the boss); `memberCompaction.triggerRatio` defaults to `0.7` (pi's native auto-compaction triggers at 70% of the model window; `0` disables the ratio cap and keeps pi's default), and an optional `memberCompaction.maxTokens` adds an absolute token ceiling (the tighter one wins). Changes to `codemode`, `bossDelivery`, timeouts, team caps and view animations apply instantly; changes to member compaction/sandbox/roles or manager models/skills never interrupt an in-flight turn, and affected members rebuild smoothly under the new config on their next dispatch.
- **Crash self-healing**: after the rack is killed a member goes `dead → idle`, the process is re-spawned automatically, state is replayed from the session file (role and dedicated prompt included), and unfinished work retries the same taskId (never runs twice).
- **Turn-level token tracing and the cost & efficiency window**: redacted instrumentation is on by default, recording the boss foreground, `rack` members, tool/bypass usage and the Bili compaction tax into `.pi/ordon/teams/<name>/logs/token-trace.jsonl` (`PI_ORDON_TOKEN_TRACE=0/false/off/none` disables it or points at a custom path, and `PI_ORDON_TOKEN_TRACE_MAX_BYTES` controls the rotation size, 10 MiB by default). `/ordon cost` opens the 6-tab full-screen cost & team-efficiency window in an interactive terminal (overview with token-first ranking and parallelism sparkline, efficiency swimlane and bottlenecks, members, goal tree with wall-clock vs staff work, scrollable diagnostics for cache/compaction/tools/comms plus objective orchestration flow & friction metrics — Boss wakes, active queries, repeated queries / status wakes, 0-wakeup auto node transitions, task queueing, idle-staff × assignable-work overlap, superior-wait stalls, and per-workflow tokens/runtime with no org-form scoring — and turns; lists show only member codenames while detail popups keep the English ids and task ids); `--plain` or a non-interactive environment falls back to a text report with the same team-efficiency and orchestration summaries, and `/ordon cost goals --plain` prints just the goal-tree attribution.
- **Direct hiring within `maxTeamSize` & temporary staffing**: every hire batch (initial `0→N` or expansion, permanent or temporary) joins directly as long as the resulting team stays within `maxTeamSize` (default 30), with no approval popup; batches exceeding `maxTeamSize` are hard-rejected. Temporary expansions (`temporary: true` members or temporary task-force departments) do not count toward permanent `directSpanRemindThreshold` reminders. Standalone temporary members (including those inside standalone temporary pools) auto-release individually on their own task completion (`deliver` / `finish_wf` settlement / explorer auto-close), and standalone temporary pools auto-dissolve once empty (use standing pools for reusable multi-round work); temporary departments (which forbid hiring or moving non-temporary members in) keep their internal staff/pools warm and auto-dissolve once their manager's task completes (deferring automatically until any unmerged worktrees or open subordinate tasks settle), preserving deliverables, archives, and history. Any legacy pending request already persisted in `.pi/ordon/teams/<name>/approval.json` still restores cleanly with no time limit (`Esc` postpones and `/ordon status` reopens the user prompt to "hire" or "reject").
- **Member tasks are serial**. A member starts the next task only after the previous write task has settled and it has left the isolated directory (non-writing roles support several tasks in parallel to prevent cross-department deadlocks). Each task keeps its own report. Receipts and manager summaries can still be delivered into a member session via `followUp`.
- **Empty-team bootstrap**: while the roster is empty, only read-only investigation (commands inside the read-only sandbox), root-task upkeep, `plan`, and `hire` are allowed; file edits and dispatches to members are blocked until members join via `hire`. Once members are on the roster, the team is delegated by default to start, and the boss may still personally make tiny edits and run global verification.
- **Stuck warnings and the activity-renewed timeout**: a member is not judged `stuck` while a tool runs or a model request is open; only an event-free silence past the threshold (`stallTimeoutMs`, 120s by default) after the request ends marks it `stuck` and wakes the dispatcher. Task execution timeouts (`taskTimeoutMs`, 900s by default, `0` to disable) use **activity renewal**: as long as the member keeps emitting text, starting/ending tools or opening turns, the timer refreshes, so long tasks are never killed mid-work; on a genuine no-activity timeout, or when the optional total active-duration cap (`maxTaskDurationMs`, `0` = unlimited by default) is reached, the background member session is `abort`ed first and only then a failure report settles. The fallback wake-up window for `wait()` calls (`waitTimeoutMs`, 60m by default, minimum 1s) is configurable in `/ordon settings` and applies immediately to both boss and members (`wait` deliberately exposes no `seconds` parameter to avoid polling loops); standalone shell `sleep` is blocked for management roles (boss and managers) and redirected to `wait()`, while leaf workers/reviewers/explorers can still run shell `sleep` when needed for local tasks.
- **State semantics**: `dead` (×) only means "this person's process/session is really gone right now" (the instant a rack crashes, the one delivery that throws), and a successful reconnect returns `idle`; **a failed turn (timeout/error/no body) is only a failed turn**, the member returns `idle` with the reason in a note — it never becomes a "dead" person over one timeout, and never refuses work because of it. After a restart, on-disk `running`/`stuck`/`waiting`/`dead` display as `interrupted`. Unfinished dispatches wait for the user to say "continue" in the original session. pi's `/reload` interrupts the old staff processes, and after the extension reloads it resumes the interrupted tasks in the same session and original working directories.

## Layout

```
.pi/ordon/
  config.json                     # optional: project-level shared config (global → project → team, three layers)
  active-team                     # pointer to the active team (default: default)
  roster-version/<name>.json      # monotonic roster version stamp per team: survives `team clear` and blocks a pre-wipe session from writing its stale roster back (revision-only watermark, kept out of the team dir so `team.json` still disappears)
  tmp/                            # project-shared temp dir (temporary logs/verification artifacts; swept in the background on a 24h TTL and 200 MiB cap with live Ordon lock protection, or emptied by hand with /ordon clear)
  sandbox-cache/<team-name>/<member>/  # isolated per-team/per-member Linux bwrap toolchain caches (Cargo/Gradle/Go/uv/mypy/pip/npm; auto-reclaimed on temporary release and team clear/delete, or emptied by hand with /ordon clear --cache / --all)
  teams/<name>/                   # every team lives here (an unnamed default team is teams/default/)
    agents/                       # boss.md, role overrides <role>.md and per-member personas <name>.md (editable)
    board.md                      # root shared board: the boss writes it; direct reports and top-level managers read it (truncated past 800 chars)
    boards/<dept>.md              # department board: its manager writes it; department members and direct sub-department managers read it (800 chars; own manager sees 400 chars in lazyScope)
    facts.json                    # shared cache of completed facts and changed files within a task
    map.md                        # auto-generated repository directory and key-symbol skeleton (<paths.root>/map.md)
    team.json                     # roster, department index and cumulative usage; revision and tombstones record state transitions
    approval.json                 # pending hire requests and their terminal outcomes
    members/<dir>/                # per-member directory (<department>-<role>-<codename>-<name> for gen 1, omitting empty dept; -g<N> for re-hire gen ≥ 2; collision falls back to --g<N>)
      session.jsonl               # member session transcript (not in git)
      status.json                 # member redacted state (tool names only)
      notes.md                    # handover notes (numbered newest-first, 4000-char cap)
      worktrees/<task-id>/        # isolated git worktree directories for this member's parallel write tasks
      deliverables/<task-id>.v<N>.md  # immutable versioned deliverables (v1, v2+ on rework; up to 8000 chars)
    departments/<dept-id>/
      worktree/                   # department main-branch git worktree (lazily created on demand)
    worktree-index/               # task id, owning department, base branch and commits of worktrees awaiting acceptance
    tasks.json                    # the unified task source of truth (version=2: open tasks, state, delivery bodies and in-flight run snapshots)
    tasks/<task-id>.md            # full bodies of very long tasks (read on demand by get_wf)
    workflows.json                # active unified `nodes + edges` workflow graphs and checkpoint/loop state
    archive/                      # scene archives of suspended members and dissolved departments
    logs/
      metrics.jsonl               # per-task settlement metrics (duration/usage delta/cache hits/cost/worktree/retries; threshold-compacted)
      metrics-rollup.json         # aggregate of the folded-out metric rows (cumulative usage/cost per task)
      task-history.jsonl          # ledger of closed and stopped tasks
      workflow-history.jsonl      # archived terminal workflow graph records
      timeline.jsonl              # collaboration message pipeline record for /ordon view
      token-trace.jsonl           # turn-level token tracing (one line per API round trip)
    handover.json                 # reports and receipts accumulated while a manager seat is vacant, delivered in order after an appointment
    config.json                   # optional: per-team config override (overrides rackSize/maxTeamSize/maxDepartmentDepth/cloneInlineTokenLimit/memberCompaction/thresholds/timeouts/bossDelivery/roleModels/roleThinking/roleSkills/managerSkills/codemode/readonlySandbox/view)

.pi/ordon-locks/teams/<name>/   # cross-process state locks and checkout locks (released on process exit, kept by clear)
```

One project directory holds one `.pi/ordon/`; two bosses never share state. Multiple teams are supported side by side: every team is isolated under `.pi/ordon/teams/<name>/` (the unnamed default team under `.pi/ordon/teams/default/`, each keeping its own `team.json`, sessions, task ledger, worktrees and the `metrics.jsonl`, `token-trace.jsonl`, `timeline.jsonl`, `task-history.jsonl` under `logs/`; lock directories are isolated under `.pi/ordon-locks/teams/<name>/`). Config supports three-layer inheritance (global `~/.pi/ordon/config.json` → project `.pi/ordon/config.json` → team `teams/<name>/config.json`): teams created via `/ordon team create` write a self-contained `configSnapshot` resolved against defaults and stay isolated from later global/project edits, while hand-written or unmarked team configs keep the incremental three-layer merge. Only the user can switch teams, via `/ordon team` or the `PI_ORDON_TEAM=<name>` environment variable (several terminals may each bind a different team, switching away automatically `pause`s the previous team's running tasks and switching back can `resume`), fully transparent to the boss; `/ordon clear` cleans temporary files under `.pi/ordon/tmp/` by default (`--tmp` is equivalent; in projects still using legacy `.ordon` state, manual `--tmp` — including the default — and `--all` also clean `.ordon/tmp/`; `--cache` and `--all` always target only `.pi/ordon/sandbox-cache/` and never touch team data), while emptying a given or the current team uses `/ordon team clear [name] [--force]` (never deleting project-level config, other teams' data or logs; only `--force`/`-f` are treated as flags, so a team literally named `force` is still targeted by name).

## Configuration Defaults

<!-- AUTO-GENERATED:CONFIG:START -->
> Auto-synced from `DEFAULT_CONFIG` in `src/team/types.ts` and `package.json` (version `v0.9.2` · Node `>=22.19.0`; refresh with `pnpm docs:sync`).

| Config Key | Default |
| --- | --- |
| `language` | `"en"` |
| `rackSize` | `6` |
| `maxTeamSize` | `30` |
| `maxDepartmentDepth` | `2` |
| `directSpanRemindThreshold` | `8` |
| `hireApprovalMinSize` | `10` |
| `growthApprovalThreshold` | `0.3` |
| `absoluteApprovalThreshold` | `9` |
| `stallTimeoutMs` | `120000` |
| `taskTimeoutMs` | `900000` |
| `maxTaskDurationMs` | `0` |
| `lowConcurrencyAlertMs` | `1800000` |
| `memberLongTaskAlertMs` | `3600000` |
| `waitTimeoutMs` | `3600000` |
| `notifyCoalesceMs` | `3000` |
| `bossDelivery` | `"auto"` |
| `codemode` | `true` |
| `readonlySandbox` | `true` |
| `deptAutoCheckpoint` | `true` |
| `cloneInlineTokenLimit` | `50000` |
| `memberCompaction` | `{"bili":true,"triggerRatio":0.7}` |
<!-- AUTO-GENERATED:CONFIG:END -->

## Develop

```bash
pnpm install --frozen-lockfile
pnpm check             # type checks, lint, unit tests, doc assertions, strip-types direct-run check (terse output by default, full detail on failure)
pnpm check:verbose     # like pnpm check but prints every passing detail (cross-platform wrapper that sets PI_UNIT_VERBOSE=1)
pnpm typecheck         # tsc --noEmit && tsc -p tsconfig.test.json --noEmit
pnpm lint              # Biome over the TypeScript and JavaScript in src/, test/ and scripts/
pnpm unit              # the whole Vitest suite (= vitest run --configLoader native; pass test files or -t <keyword>, details via PI_UNIT_VERBOSE=1; alias: pnpm test, watch mode: pnpm test:watch)
pnpm check:docs        # doc assertions (pass `-- --verbose` or `-- -v` for every passing detail)
pnpm docs:sync         # refresh auto-generated tool/role/subcommand/config reference blocks in README.md and README.zh-CN.md from live source exports
pnpm check:strip-types # verify rack.ts and its direct .ts value-import chain load under node --experimental-strip-types
pnpm analyze:tokens    # analyse .pi/ordon/teams/<name>/logs/token-trace.jsonl (accepts `-- --cwd / --team / --file / --sessions / --top / --json`)
pnpm probe:roles       # spawn a real rack subprocess and verify tool declarations for all four roles plus reviewer report escalation (needs model credentials)
pnpm probe:bili        # spawn a real rack subprocess and check Bili tool admission & non-bili env isolation with isolated fixtures (no model credentials needed)
pnpm probe:insert      # spawn a real rack subprocess and verify a followUp inserted mid-task is accepted and both complete (needs model credentials)
pnpm probe:generation  # spawn a real rack subprocess and verify a re-hired namesake's old session is really disposed (needs model credentials)
pnpm probe:reply       # spawn a real rack subprocess and verify a receipt only appends a custom_message and triggers no extra model turn within 3s (needs model credentials)
pnpm probe:terminal    # spawn a real rack subprocess and verify a member throwing this turn settles the report as failed with the error text (needs model credentials)
pnpm e2e               # run the whole loop for real inside tmux (needs tmux and model credentials)
pnpm dev               # pi -e ./src/index.ts
```

All unit tests live under [`test/`](test/) as `*.test.ts` grouped by functional domain (Vitest 4), and `pnpm unit` (alias `pnpm test`) runs `vitest run --configLoader native`: the whole suite by default, or specified files (`pnpm unit test/workflow/task-model-tree.isolated.test.ts`) or a `-t <keyword>` title filter (`pnpm test:watch` runs Vitest in watch mode). Vitest uses `pool: "forks"` fork isolation — SQLite file locks, `process.chdir`, spawn and signal races are steadiest in a dedicated process pool. Its fork count is adaptive: standalone runs scale with CPU/RAM, while checkouts under the project's isolated `.pi/ordon` worktrees take a quarter of that budget (at least 1 worker, never more than standalone), so parallel `pnpm check` runs do not oversubscribe a low-budget host; `PI_UNIT_WORKERS` overrides either path. Async failures are never swallowed: an un-awaited rejection reddens that file and the whole `pnpm unit` run, so there is no silent "it finished but asserted nothing". `pnpm unit` and `pnpm check:docs` are terse by default (summary only on success, skipped items still shown, full detail on failure); set `PI_UNIT_VERBOSE=1` for detail (cross-platform shortcut `pnpm check:verbose`, the same switch puts Vitest in verbose reporter mode and turns `silent` off). Tests that need model responses always use local fixtures (a temporary `PI_CODING_AGENT_DIR` plus a local openai-completions endpoint) and never rely on real credentials or any `*_API_KEY` in the environment.

[CI](.github/workflows/ci.yml) runs `pnpm check`, `pnpm build && pnpm version:check`, compiled `dist/rack` `--no-experimental-strip-types` smoke checks, offline contract/subprocess probes (`role-probe --selfcheck`, `pnpm probe:bili`), and `npm pack` tarball verification across Linux (Node 22 & 24) and macOS (Node 24), plus offline TUI E2E self-check/preflight on pull requests and `master` updates — needing no model credentials. [CodeQL](.github/workflows/codeql.yml) runs static security analysis on `master`, pull requests, and a weekly schedule. [Publish to npm](.github/workflows/publish.yml) verifies and publishes `ordon` with npm provenance and creates a GitHub Release from `CHANGELOG.md` on `v*` tag pushes (with a dry-run-by-default manual dispatch). [Release TUI E2E](.github/workflows/nightly.yml) runs when a version tag (`v*`, e.g. via `git push --follow-tags`) is pushed, and can also be triggered manually on the default branch. It installs Python 3 and tmux and calls OpenAI `gpt-5.4` with the repository secret `OPENAI_API_KEY`; a missing secret records the skip reason.

`pnpm e2e` starts pi inside a temporary project with tmux, then asserts 29 behaviours covering the boss creating a root task, the first hire joining the roster directly without approval, the status bar and footer for a normal and a 56-column terminal, and a member fixing a demo README and delivering a report. Pass `--keep DIR` (e.g. `pnpm e2e -- --keep DIR` or `python3 scripts/e2e-tui.py --keep DIR`) to create the demo project in a new subdirectory of DIR, or `--lang zh|en` to pin the UI language. Any failed assertion exits with code 1.

`python3 scripts/e2e-tui.py --selfcheck` validates the criteria and approval keystrokes offline, using simulated tmux output and approval state (`--preflight` validates the 29-check assertion registry offline).
