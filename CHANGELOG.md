# Changelog

## [Unreleased]

### New Features

- **In-flight workflow graph topology editing**: `update_wf` can now patch future unstarted sections of a running workflow graph (`addNodes`, `removeNodes`, `addEdges`, `removeEdges`) with optimistic `expectedVersion` CAS guards and monotonic `topologyVersion` tracking, while keeping completed and running nodes immutable.
- **Workflow reuse, partial-patch rework, and cross-workflow refs**: `create_wf` supports omitting `edges` to partial-patch nodes on an existing `wfId`, auto-injecting `[PRIOR ROUND #N]` summaries on round `N+1`, cloning completed/archived workflows via `fromWfId`, and injecting structured data via `refs` (`<wfId>[/<nodeId>][@<round>][:<brief|risks|full>]`).
- **Content-revision freshness tracking**: verification checks (`{ run }` gates and `bg_task`) and evaluation verdicts now bind to monotonic content revisions (`c1, c2, ...`) backed by Git tree OIDs or non-Git artifact hashes, surfacing `fresh` / `stale` / `unknown` states in `get_wf` and settlement summaries.
- **5-state worktree delivery provenance**: `finish_wf` and `worktree merge` record deterministic landing provenance on surviving worktrees (`landed` / `equivalent` / `partial` / `unmerged` / `unknown` with target-branch ancestry checks) so `drop` and `prune` safely clean up squashed or linearly landed branches without requiring `force: true`.
- **Pool & workflow node inspection in `/steward view`**: Pool Hub boxes are now focusable and clickable to inspect all pool tasks with strict FIFO queue order (`#1, #2, ...`) and member attribution; workflow graph nodes unify output and task views (`t`) and support live/completed `{ run }` gate output inspection.
- **Boss API fault auto-pause & status banner**: unexpected boss API/network errors (such as 429 or stream failures) automatically pause active team members and display a fault/pause banner in the status bar until resumed.

### Added

- Added `extendCycles` to `update_wf` to grant extra loop iterations (`1..5` per call) and automatically resume loop-blocked workflows while keeping static edge definitions intact.
- Added batch `update_wf` via string-array `wfId` and `<wfId>/<nodeId>` addressing with per-item partial success reporting.
- Added `detail` (`"compact" | "standard" | "full"`), `<wfId>/<nodeId>` single-node addressing, and `maxChars` budgeting to `get_wf`, while deduplicating repeated deliverable bodies and integration payloads in JSON snapshots.
- Added `CHANGELOG.md` management aligned with `pnpm version` (`scripts/sync-version.mjs --changelog` automatically promotes `## [Unreleased]` entries into `## [<version>] - <YYYY-MM-DD>` and stages `CHANGELOG.md`).

### Changed

- Consolidated organization axioms (pre-hire direct-report span guard and topology-independent capacity reuse) into the resident `org-axioms.md` prompt shared by boss and managers, retired the `/steward <task>`-only `steward-staffing` side-channel templates, and ensured empty-team `[NOW]` bootstrap guidance is always surfaced in `[STEWARD ACTIVE]` (including after `/steward start`).
- Extended `wait()` to track running `{ run }` workflow gates, in-flight workflow effects, department workflows, and `mode: "any"` targets accurately so it never exits prematurely while a gate is still running.
- Hooked `scripts/sync-docs.mjs` into `package.json`'s `version` lifecycle so version bumps automatically keep README reference blocks and `CHANGELOG.md` synchronized.

### Fixed

- Exempted workflow `{ run }` validation gates and active handoff steps from the post-`deliver` isolated worktree freeze policy so department subgraphs can run automated verification gates smoothly.
- Compacted oversized malformed tool-argument error echoes and clarified `deliver` JSON schema hints to prevent empty-argument retry loops.
- Settled remaining `plan` steps cleanly on `done` task archival with `planAutoClosedSteps` audit tracking.

## [0.8.7] - 2026-12-24

### New Features

- **Disposable integration verification snapshots & `[CONTENT IDENTITY]`**: added `worktree({ action: "snapshot" })` for `bg_task` integration checks, persisted clean-tree verification provenance, and emitted `[CONTENT IDENTITY]` tree-match proof on `finish_wf({ merge: true })`.
- **Objective team cost & runtime breakdown**: added workflow time breakdowns (queue, upstream wait, execution, settlement), per-member execution facts, and team operations counters to `/steward cost`.
- **Workflow-scoped boards, incremental `changes`, and capability discovery**: added `board({ wfId })`, `get_wf({ section: "changes" })`, structured deliverable outputs with opt-in bodies, and runtime-intersected capability discovery (`available` / `restricted` / `unavailable` / `unknown`).
- **Background task viewer & workflow gate animations**: added `/steward bg` half-screen live output viewer with status bar running counts, two-hop pool dispatch animations, and gate handoff PASS/FAIL timeline events in `/steward view`.

### Added

- Added baseline `worktree sync` for workflow worktrees and automatic `[DOWNSTREAM GATE]` command hints on upstream agent tasks.
- Added source-driven bilingual README synchronization (`pnpm docs:sync`) and consolidated contributor architecture documentation into `docs/DESIGN.md`.
- Added `pnpm check:fast` incremental inner-loop checks and dual-pool Vitest execution (`isolate: false` fast pool + isolated pool).

### Changed

- Shared pure `get_wf` query, visibility, serialization, and archive-resolution core across Host and Rack with 6-surface parity coverage.
- Required thorough read-only project reconnaissance before initial team `hire` in boss bootstrap prompts.

### Fixed

- Closed the `create_wf` → `dispatchWorkflowTask` `isolate: false` mismatch that previously left orphan step worktrees and bypassed `awaiting_settlement`.
- Resolved archived workflows in `get_wf({ wfIds })` batch queries, reported `included` / `skipped` coverage on integration previews, and stopped read-only integration previews from inflating `integrationConflicts` counters.
- Fixed snapshot drift detection to verify exact base commit OIDs and fail closed on probe errors, and required a clean working tree throughout execution for Git tree verification provenance.
- Split upstream dependency wait from member queue wait using persisted `dependenciesSatisfiedAt` timestamps.
- Hardened Linux zombie/reused PID handling, log tail backfilling, and process-group termination escalation in `bg_task`.
- Fixed Host/Rack path containment, legacy flat session paths, binary worktree fingerprinting, and fail-closed orphan branch pruning when team directories are unreadable.

## [0.8.6] - 2026-12-23

### New Features

- **Structured `get_wf` output for Codemode**: declared `outputSchema` and `structuredContent` on `get_wf` so Codemode scripts receive parsed JSON objects directly.
- **Orchestration flow diagnostics in `/steward cost`**: surfaced 8 objective orchestration flow and friction counters alongside token and duration metrics.

### Added

- Added target/source checkout precondition reporting and `writeScope` overlap warnings to `create_wf` previews.
- Added persistent terminal `bg_task` records across restarts with one-time interrupted notices and atomic team-wide task ID reservation.

### Fixed

- Unified Host and Rack read models, archived workflow lookups, sub-department ready outputs, and department delivery-unit inspection under shared strip-types modules.
- Enforced fail-closed checks on dirty department worktrees during linear merges and fixed transitive cross-file patch dependency inference.
