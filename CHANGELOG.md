# Changelog

## [Unreleased]

### Added

- Added language-agnostic persistent per-member cache mounts (`<projectRoot>/.pi/steward/tmp/cache/<member>`, fail-closed against symlinks) in Linux `bwrap` read-only and worktree sandboxes (`XDG_CACHE_HOME`, `GOCACHE`, `MYPY_CACHE_DIR`, `RUFF_CACHE_DIR`, `UV_CACHE_DIR`, `PIP_CACHE_DIR`, `GRADLE_USER_HOME`, `npm_config_cache`, plus `CARGO_TARGET_DIR` in read-only sandboxes), and extended `rewriteWorktreeBashEnv` / `resolveWorktreeBinDirs` to project main-repo (or worktree-local) `.venv/bin` onto `PATH` alongside `node_modules/.bin`.
- Added a syntax-highlighted `create_wf` code view toggle (`c`) inside `/steward view` `[5] Workflows` and its Global Running Workflows Overview (`a`), rendering the M13-redacted `create_wf({ name, nodes, edges, output })` definition with inline live/archived node and edge status annotations, selected-node markers, vertical scrolling (`↑`/`↓`/`PgUp`/`PgDn`/`g`/`G`/wheel), and clean `c`/`Esc` return to the graph or global overview.

### Changed

- Updated `/steward view` `[5] Workflows` global running overview (`a` mode) so `←→↑↓` arrow keys select nodes spatially across the full Boss-rooted workflow tree (auto-following the selected node with the viewport instead of manual panning), displays a 1-line selected-node summary bar, and lets `Enter` / `t` / double-click open the selected node's detail view directly (`Esc` returns back to the global overview).
- Isolated `manager` members into dedicated manager-tier OS rack processes (`rack-mgr-*`, `roleTier: "manager"`) separate from `worker`/`reviewer`/`explorer` racks (with automatic idle lane migration on promotions/demotions), offloaded Git-probing member `get_wf` reads (`git merge-tree`, fingerprinting, drift, settlement diff) off the Rack main event loop into an idle-reaped `worker_threads` worker (`member-tasks-async.ts` / `member-tasks-worker.ts`), raised `MEMBER_RPC_TIMEOUT_MS` from `30s` to `120s`, and added a `15s` completed-shape idempotency replay cache for mutating member RPCs while stripping `PlanEvent.updatedAt` from shape keys.
- Hardened Linux `bwrap` read-only and worktree sandboxes (`readonly.ts`) with `--unshare-pid`, `--unshare-ipc`, host credential masking (`--tmpfs` over `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.config/gh`, `~/.config/gcloud`, `~/.azure` and `--ro-bind /dev/null` over `~/.pi/agent/auth.json`, `$PI_CODING_AGENT_DIR/auth.json`, `~/.npmrc`, `~/.netrc`, `~/.git-credentials`, `~/.pypirc`), and `/tmp` subdirectory re-binding so `/tmp` remains writable for compilers and heredocs even when a repo lives under `/tmp`.
- Hardened M13 secret redaction (`report.ts` / `rack.ts`): persisted `toolResult` messages in member `SessionManager` (`session.jsonl`) are now redacted via `redactSessionMessageForPersistence`, quoted CLI/assignment secret patterns handle backslash-escaped quotes (`"(?:\\.|[^"\\\n])*"`), and bare JWTs, Google OAuth (`ya29.`), and Age private keys (`AGE-SECRET-KEY-1…`) are redacted automatically.
- Raised `logs/task-history.jsonl` retention to `5,000` tasks (`TASK_HISTORY_COMPACT_THRESHOLD = 5,500`), upgraded `task-history.ts` and Rack `member-tasks.ts` to `(ino, size, mtimeMs, ctimeMs)` + incremental byte-offset hash map caches (`readTaskHistoryMap` / `lookupTaskHistoryById`), switched Host engine/task/dependency/settlement/query paths to O(1) read-only map lookups, pre-loaded cached history outside `state.sqlite` during compaction, aligned `/steward view` `[4] History` (`createTaskHistoryViewReader`) and `runtime.taskHistory()` (`/steward cost`) to `5,000`, memoized `buildHistoryTaskTreeRows` & `findTaskHistoryById` (and stopped rebuilding history trees on non-history tabs or inside `buildInflightTaskTreeRows`).
- Raised `logs/workflow-history.jsonl` retention to `2,000` workflows (`16 MiB`), added an in-memory `(ino, size, mtimeMs, ctimeMs)` + incremental byte-offset hash map cache for O(1) archived workflow lookups across Host (`readWorkflowHistoryMap` / `lookupWorkflowHistoryById` in `graph-store.ts`, `graph-query.ts`, `graph-engine.ts`, and `worktree-coordinator.ts`) and Rack (`member-tasks.ts`), raised `/steward view` `[5] Workflows` archived display (`WF_HISTORY_LIMIT`) from `30` to `2,000` so all retained archived workflows are visible, and aligned `[4] History` (`createTaskHistoryViewReader`) with the full `500`-entry disk retention window.

### Fixed

- Replaced the catch-all unknown-command launcher fallback in `shell-scan.ts` and `git-push-guard.ts` with a shared explicit launcher registry in `shell-lex.ts` (`EXPLICIT_COMMAND_LAUNCHERS`, `SUBCOMMAND_COMMAND_LAUNCHERS`, `SHELL_PAYLOAD_LAUNCHERS`) so non-launcher tools (`pytest -k "git stash"`, `vitest run -t "handles pnpm install"`, `gh pr create --body "Run npm install"`, `cargo test`, `go test`) are no longer falsely blocked on quoted arguments or hit by O(N²) slicing, while explicit multi-language launchers (`uv run`, `poetry run`, `bundle exec`, `conda run`, `mise exec`, `direnv exec`, `docker exec`, `flock`, `setsid`, `script`, `watch`, `xargs`, `find -exec`) remain strictly guarded.
- Fixed two workflow loop re-entry bugs in `graph-engine.ts` and added parallel sibling drain on shared-target back-edges: (1) excluded shared-header sibling back-edges (`e.to === targetNodeId`) from `outerOwned` so parallel branches targeting the same node are never misclassified as enclosing outer loops; (2) when a parallel branch triggers a back-edge while peer siblings are still running, held re-entry (and froze new downstream launches) until in-flight siblings settle, delivered a live non-disruptive `[PARALLEL SIBLING FAILED]` notice via `pool.say` so peers avoid duplicating already-reported defects while preserving their accumulated work, merged all sibling failures into one single re-entry (piping every failed sibling's deliverable via `enteredViaEdges`, or combining all failure summaries on `max` exhaustion without charging phantom runs), and surfaced the waiting-siblings state (`⏳`) across `/steward view` Graph, Code View, and Inspector; (3) cleared stale `fired` tokens on non-triggering back-edges across rounds while preserving their historical `runs` counters.
- Kept `/steward view` `[5] Workflows` consistently in `card` density by default instead of auto-downgrading wide graphs (`> 1.25×` viewport width) to compact `pill` density (compact `pill` density is now strictly opt-in via `z`).
- Fixed 4 workflow graph layout bugs in `/steward view` (`wf-layout.ts`): ordered multi-port bottom loop entries concentrically by lane depth to eliminate crossings, merged overflowing left-side back-edge returns per target into a single shared trunk, reserved right-gutter clearance beyond external `─▶⇥` exit tails so upper output back-edges never hide lower output tails, and added a 1-column gap separating forward trunks from back-edge drops in mixed intermediate gutters.
- Allowed `update_wf` in-flight topology edits to remove or rewire already-fired / already-traversed edges (for example reshaping a join/summary path or removing a loop back-edge after an earlier loop iteration) as long as the workflow remains a single connected component, while remapping or clearing live `enteredVia` and `blockedLoopEdges` edge-ID pointers cleanly across edge edits.
- Styled `/steward view` detail-pane thinking blocks (`◇ Thinking` / `◇ 思考`, both persisted and live) in soft light green (`palette.thinkingStyle()`), folded long thinking blocks from the top so the latest 14 reasoning lines stay visible by default, and replaced the volatile single-line `lastText`/`liveTail` detail supplement with dedicated in-memory multi-line `liveThinking` and `liveReply` turn buffers (M13-redacted and stripped on disk persistence) so live streaming replies and thinking no longer vanish, flicker, or jump on every newline.
- Fixed `/steward view` workflow flow-dot animation on loop re-entries (`wf-draw.ts` / `wf-snapshot.ts`): when a running node was re-entered via a back-edge (`enteredVia`), flow pulses now travel along the triggering back-edge (with spaced pulses on long loop lanes and cleanly passing behind `↺ runs/max` badges) instead of continuing to pulse stale forward edges on the left.

## [0.8.9] - 2026-12-25

### Added

- Added a Boss-rooted panoramic global running-workflows overview (`a` inside `/steward view` `[5] Workflows`, `Esc` back to normal view) that uses the full display area to render all currently running workflows fanning out from Boss, recursively expanding managers' running sub-workflows directly out of their parent nodes with `←→↑↓` 2D panning and `z` density switching.

### Changed

- Removed the per-department/per-tier `<= 1` standing `explorer` hard cap so boss and managers can freely hire, pool, move, and recall multiple standing `explorer`s for parallel recon and blind acceptance, and updated `org-axioms.md` to default to standing staff/pools/depts for recurring work rather than overusing `temporary: true`.
- Tightened `package.json` `peerDependencies` (`@earendil-works/pi-coding-agent >=1.6.0`, `@earendil-works/pi-tui >=1.6.0`, `typebox >=1.3.0`), pinned `@types/node` to `^22.19.0` to match `engines.node`, added a root MIT `LICENSE` file (included in `"files"`), and added `tsconfig.build.json` + `pnpm build` (`scripts/build.mjs`) to compile `dist/` with `src/prompts/*.md` templates for non-Amaro Node builds.
- Aligned minor prompt & runtime SSOT wording: deferred optional `deliver` field enumeration from `member.md` to the `deliver` schema, updated `[Review target]` headers to direct `deliver({ verdict: "pass" | "fail" })` (matching `reviewer.md`), softened `boss.md`'s `codemode` hint to `prefer \`codemode\` when available`, and generalized the Explorer distillation prompt to cover both codebases and document/data corpora.
- Replaced `"trivial 1-hop"` wording in `create_wf` prompts and tool descriptions with neutral `"standalone 1-hop"` (avoiding nudges to over-wrap heavy 1-hop manager/pool delegations in unnecessary multi-node graphs), and clarified in the `writeScope` schema that it enforces edit boundaries and overlap checks on parallel writers.
- Assembled `manager` system prompts with the manager identity and authority/orchestration sections first (`manager.md` ahead of shared `member.md` discipline, removing the duplicate `"You are a member of ..."` lead line), and refined `deliver` worktree-freeze wording in `member.md` / `deliver.ts` to specify isolated task worktrees rather than standing `dept-*` branches.
- Removed pi-steward-specific `pnpm check`/`unit`/`typecheck`/`lint` script names from `WORKTREE_DEP_INSTALL_BLOCK_REASON` and `READONLY_ROLE_BASH_BLOCK_REASON` so runtime guard hints remain project-agnostic across languages/toolchains and direct final findings to `deliver` (reserving `report(kind="blocker")` for blockers).
- Aligned Token-0 `ROLE_PREAMBLES` with pi-steward's domain-agnostic microkernel posture (replacing coding-only wording on `worker`/`explorer`) and unified member preambles on `deliver` instead of `report` so final-submission wording never nudges models toward the mid-task `report` tool.
- Improved `/steward view` rendering performance and eliminated UI stutter by replacing per-frame Git worktree subprocesses, uncached `handover.json`/`task-history.jsonl` reads, and full Boss session usage scans with stat/reference caches, dropping unnecessary 20fps timer spins when no animation is visibly active, adding a printable-ASCII single-pass fast path in `Canvas`, and memoizing workflow view projections and Sugiyama graph layouts across unchanged frames.
- Highlighted `{ run }` gates queued in the host `GateQueue` in `/steward view` with a distinct pulsing amber (`warning`) dashed frame, `◌` icon, FIFO queue position, and live queue-wait timer (`Q#1 mm:ss` / `排队#1 mm:ss`), and added a live `mm:ss` elapsed clock to actively executing `{ run }` gates.

### Fixed

- Hardened timer bounds, prefix-cache integrity, and long-session disk/memory retention: clamped `config.stallTimeoutMs` to `2_147_483_647` (preventing 32-bit timer overflow), verified pre-anchor prefix integrity (`anchorSnapshot` and `baseSnapshots`) inside `LiveContext.replayFrozen()`, added automatic entry-count (`500`) and byte-size (`4 MiB`) compaction for `logs/workflow-history.jsonl` while pinning IDs referenced by live workflows, moved `runIntegrationCandidateChecks` ephemeral detached worktrees under `.pi/steward/tmp/steward-integration-*/wt` with outer `markManagedTempDir` ownership markers and automatic `git worktree prune` on sweep, switched `WorktreeCoordinator.releasedLocks` to a `WeakSet` with `orphanedLocks` eviction so released lock closures and `DatabaseSync` handles are GC'd, and evicted departed/auto-released members from `WfChangesTracker.baselines`.
- Improved `/steward view`, `/steward bg`, and `/steward cost` responsiveness and overlay UX: memoized `createPalette` in `StewardViewComponent` and `BgOverlayComponent` so detail transcript wrapping and `/steward bg` output wrapping caches hit across frames, reset `historyTier` back to `0` on `G`/`End`, added incremental byte-offset append parsing in `DetailTranscriptCache` and stat-based caching in `BgTaskManager.readOutputLines` to avoid re-reading and re-redacting large logs every tick, cleared `wfState.overview` on outside mouse click and `openTasksTab`, documented `a`/`z` workflow shortcuts in the `h` help overlay and `/steward view -h`, and made `q` inside `/steward cost` help dismiss help instead of closing the whole cost modal.
- Aligned Host and Rack `get_wf` read planes: prevented Rack `profiles` filtering from hijacking batch `wfIds` queries when `member`/`module` is present, enforced `validateWfIdSelection` before Host `format: "definition"` returns, reported live `capacity.bgRunning` from `bg-tasks.json` in Rack JSON snapshots, surfaced `wf.baseSync` conflict/stale notices in Rack single-workflow text details, and reported unreadable/corrupt `workflows.json` explicitly (`readDiskWorkflowsDetailed`) with `isError: true` instead of silently returning `{}`.
- Fixed workflow editing, schema normalization, reserved-name enforcement, tool error codes, and generation propagation: honored `extendCycles` (`extraMax`) when validating loop bounds during `update_wf` topology edits, preserved explicit empty arrays (`writeScope: []`, `files: []`, `refs: []`) and `readOnly: false` on 1-node `create_wf` shortcuts, reserved `"self"` / `"me"` / `"owner"` uniformly across member ids/codenames, pool names, and department names, surfaced `PAUSED` / `EMPTY_TEAM_BOOTSTRAP` codes on `create_wf` and `bg_task` only when those guards actually refused the call, and passed `actorGeneration` on `onMemberEvent` workflow actions (`create_wf` / `update_wf` / `finish_wf`).
- Fixed wait tracking, cross-ledger workflow cancellation, and manager delivery boundaries: scoped Boss `wait({ targets: ["bg-*"], idleTimeoutMs })` stall timers so bg-only waits never wake on unrelated member tasks, released Boss wait barriers in `session_tree`, read member running `bg_task` IDs directly from `bg-tasks.json` in Rack (`readDiskRunningBgTaskIds`) instead of ephemeral session memory, refused non-read-only manager `deliver()` while department sub-workflows remain open in `workflows.json`, cascaded cancellation from Boss root and parent workflows down to child `wf-*` pipelines (including `{ run }` gates and `awaiting_settlement` rows without active `tasks.json` entries), and updated `activeWorkflowIdsForOwner` / `hasActiveWorkflowForOwner` to reuse `canOwnWorkflow` for replacement and acting managers.
- Injected worktree `node_modules/.bin` `PATH` and `pnpm_config_verify_deps_before_run=false` into `{ run }` gate executions (`AcceptanceRunner`), made non-Boss `{ run }` sandboxing respect `config.readonlySandbox === false`, aligned unsettled-manager `bg_task` root execution with `bwrap` instead of rejecting sandbox-approved commands via the static allowlist, and kept Boss wait-timeout wakes and team-switch pause reasons strictly English-only (Class A).
- Auto-remapped relative `.pi/steward/tmp/*` `write`/`edit` paths inside isolated worktrees to `<projectRoot>/.pi/steward/tmp/*` (preserving symlink/traversal checks), exported `STEWARD_TMP_DIR` inside Linux read-only `bwrap` sandboxes, and updated `member.md` and read-only guard hints so read-only members in isolated worktrees never hit EROFS or self-contradictory path blocks.
- Reduced `state.sqlite` 500ms lock contention across workflow and task commits: moved `sampleWorkflowLiveDigest` git/SHA-256 sampling out of `mutateWorkflowLedger` in `dispatchAgent` and `onWorkflowTaskDeliveredForHost`, pre-snapshotted history maps and worktree records before `settleQuiescence` and `dispatch.ts` locks, added a zero-subprocess single-file `worktree-index/<slug>.json` fast path (`loadWorktreeById`) for `worktreeOf` / `departmentWorktreeOf`, and executed `TaskStore.mutate` `afterWrite` hooks (metrics/profile SQLite and report writes) after releasing `state.sqlite`.
- Protected shared rack sessions against collateral protocol kills and premature wait wakeups: bounded all outbound rack→host frames (`settled`, `reply`, `event`, not just `tool_start`) below `MAX_PROTOCOL_FRAME_CHARS` (`8 MiB`) via `serializeBoundedProtocolFrame`, preserved active task-backed `wait()` states across shared rack crashes by retrying via `resumeWait` instead of re-injecting `[TASK ...]`, and restored bare `talk`-turn `wait()` timeout timers via `restoreBareWait`.
- Kept temporary pools inside temporary departments warm across multi-wave missions (following their temporary department lifecycle instead of auto-dissolving after wave 1 while the temporary manager is still working), and made standalone temporary pool auto-dissolution remove the pool record and archive/fire its members atomically inside one `commitRosterChange` transaction so crashes or concurrent dispatches cannot orphan members or kill newly assigned work.
- Held non-read-only manager workflows (which execute on standing `dept-*` branches or non-Git workspaces without a pipeline `wf.worktreeId`) in `awaiting_settlement` instead of auto-completing/archiving on `deliver()`, preserving round #2 rework (`create_wf({ wfId })`), accurate preview settlement wording, and preventing temporary departments from prematurely auto-dissolving before superior acceptance via `finish_wf` (while keeping `readOnly: true` manager workflows auto-completing).
- Recovered quiescent workflows left in `running` status across a crash, `/reload`, or busy state lock between final-node completion (Tx 1) and quiescence settlement (Tx 2) inside `resumeRunningWorkflowGatesForHost`, routing resumed settlement through `executeEffects` so archived completion, worktree cancellation cleanup, downstream triggers, and owner notifications all complete cleanly.
- Hardened shell sandboxing, `writeScope`, and static shell scanning: preserved read-only `bwrap` `sandboxArgv` in `authorizeShellCommand` when `applyEnvPrefix: false`, caught staged (`git add`) and pre-sync (`baseRef..HEAD`) out-of-scope edits during `MERGE_HEAD` with fail-closed git probes (`16 MiB` `maxBuffer` / `60s` timeout), and bounded `printf` width/precision expansion in `shell-scan.ts` against synchronous OOM / `RangeError`.
- Fixed external workflow `<wfId>/<nodeId>` edge evaluation (`evaluateExternalEdge`) to return `"skipped"` whenever the referenced node is deleted or remains in `waiting` / `running` / `skipped` / `cancelled` state instead of misclassifying it as `"pass"` or falling through to the whole-workflow status.
- Emitted timeline `VizEvent`s for agent workflow-step deliveries (including pool members' 1-node & multi-node `deliver` reports, direct agent-to-agent handoffs via `vizSource`, and step failures) in `graph-engine.ts` instead of dropping them when `suppressDefaultReceipt` short-circuits `submission.ts`, and expanded `/steward view`'s `selected` timeline filter for `pool:<name>` to include seated pool members' upward reports.
- Permitted `write` / `edit` strictly inside `<projectRoot>/.pi/steward/tmp/**` (symlink-checked via `isReadOnlyTaskAllowedWritePath`) during Boss empty-team read-only bootstrap in `draftToolGate`, aligning Boss scratch-file behavior with `boss.md` and member read-only tasks across all platforms (including macOS and non-`bwrap` environments).
- Updated the member `deliver` tool's success receipt to report accurate v3 closure behavior by task type (`workflow_step` auto-close & pipeline advance, `explorer` auto-close, `linked_review` auto-close, or standalone `pending_review`) instead of hardcoding v1 `"after which finish_wf closes it"` wording for non-explorer roles.
- Anchored manager-dispatched `independent: true` blind-acceptance tasks to the manager's own delegated department contract (`parent`) rather than climbing past it to Boss's global root task, aligning runtime behavior with `org-axioms.md` (`goalScope: "parent"`) and preventing false failures on department branches missing sibling departments' work.
- Attributed automatic temporary member, temporary department, and temporary pool releases (`roster_event`) to the system (`actor: "system"`, `⚙ steward`) with `auto-released` / `自动释放` wording in `/steward view` instead of attributing them to Boss, while keeping manual `pool dissolve` / `fire` actions attributed to their caller.
- Preserved `wait` states, remaining wait timers, and active wait barriers (including buffered receipts) for both Boss and waiting members across `/reload` via a non-waking `resume-wait` rack handoff instead of waking waiting roles with a `Resume task` LLM turn.
- Preserved earlier task history across `steward-context-reset` / `steward-explorer-seed` boundaries in `/steward view` member & workflow-node transcript views, added progressive upward history loading past the initial 512 KB / 240-block tail window (up to 64 MB) with memoized row wrapping, and anchored scrolled-up transcript viewports so live streaming no longer pushes historical replies off screen.
- Preserved `worktreeId` (and explicit `isolate`) when reading stored tasks from `tasks.json`, looked up resumed pipeline worktrees by `pending.worktreeId ?? taskId` instead of `taskId`, and initialized resumed task `startedAt` from `pending.started.at` so pause/resume restores shared `wf-*` worktrees cleanly and workspace-preparation failures settle/block nodes instead of stranding zombie `running` workflow nodes with `idle` members.
- Widened adjacent-layer workflow graph gutters in `/steward view` when single-hop forward edges carry a loop bound (`max=N`) so every bounded forward edge reliably displays its `runs/max` counter on the canvas.
- Surfaced forward-edge loop bounds (`runs/max`) on both the workflow graph canvas and the selected-node inspector in `/steward view` so limits placed on forward `fail` edges remain visible even when the closing back edge has no `max`.

## [0.8.8] - 2026-12-24

### New Features

- **In-flight workflow graph topology editing**: `update_wf` can now patch future unstarted sections of a running workflow graph (`nodes` to add, partial-patch, or `null`-delete waiting nodes; `edges` for the revised edge list; `output`; and `preview`) with in-lock topology revalidation and monotonic `topologyVersion` tracking, while keeping completed and running nodes immutable.
- **Workflow reuse, partial-patch rework, and cross-workflow refs**: `create_wf` supports omitting `edges` to partial-patch nodes on an existing `wfId`, auto-injecting `[PRIOR ROUND #N]` summaries on round `N+1`, cloning completed/archived workflows via `fromWfId`, and injecting structured data via `refs` (`<wfId>[/<nodeId>][@<round>][:<brief|risks|full>]`).
- **Content-revision freshness tracking**: workflow `{ run }` validation gates and evaluation verdicts now bind to monotonic content revisions (`c1, c2, ...`) backed by Git tree OIDs or non-Git artifact hashes, while verification ledger entries match live content digests/fingerprints, surfacing `fresh` / `stale` / `unknown` states in `get_wf` and settlement summaries.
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

- Prevented stale review verdicts, including `reviewOfVersion: 0` reviews created before a deliverable existed, from applying to later deliverable versions.
- Aligned Rack's legacy task-ledger merge with Host: preserved `generation`/`run`, lifted legacy `sender`/`acceptedAt` fields, and rejected malformed `reviewVerdict` records.
- Disambiguated space-containing member codenames in `/steward` commands instead of splitting them into multiple member names.
- Enabled `/steward wipe` and `/steward reset` in the corrupt-state recovery lane like `/steward team clear`.
- Surfaced `resumeWork` failures on the `continue` input path rather than forwarding the line to the boss while the team stays paused.
- Called `markBossWaking()` on wait timeout and idle-stall wakes and reused barrier release results to avoid duplicate wakeups.
- Limited `/steward dept` and `/steward recall` re-anchoring to successful mutations, skipping read-only listings and failed or cancelled commands.
- Preserved the configured language in post-detach cleanup diagnostics and completed zh labels in the cost detail modal.
- Restored the narrow-terminal contract by hiding the boss plan box below 60 columns and corrected the workflow view's back-to-graph hint.
- Refused linear department merges when the target checkout is on a different baseline branch or occupied by an active target resident or main-directory writer.
- Resolved task IDs beyond the recent history window when waking external edges, resolving refs, and rendering archived or late-settled task titles.
- Deduplicated `update_wf` write-overlap and same-file parallel warnings so each warning appears once in the tool result.
- Kept untouched `{ run }` nodes compilable when `update_wf` edits an existing workflow graph or `create_wf` clones/carries one over via `fromWfId` (their `pipe: "none"` record field is no longer fed back as an agent input).
- Made nested sub-department integration previews and snapshots resolve the same target and forced `--no-ff` merge policy as the real merge, refusing `squash` instead of previewing a strategy the merge would reject.
- Reported an in-progress Git rebase/merge as the blocking operation in linear department merge previews instead of the misleading "switch back to master" detached-HEAD hint.
- Preserved `[Same-file parallel (disjoint symbols)]` notes on task contract updates for `waitingDependency` tasks, matching the active and pool branches.
- Accepted quoted space-bearing member identifiers in `/steward profile reset` (with unclosed quotes refused without clearing anyone), matching the other single-target CLI commands.
- Treated a same-content deliverable naming the next `expectedVersion` as a new submission instead of replaying the committed version.
- Surfaced archived workflow node `goal` and `writeScope` in the workflow view instead of blanking them.
- Fixed TUI settings arrow stepping for values above the panel maximum, off-able sub-second durations, and out-of-range configured values.
- Attributed nested legacy `sessions/<member>/<generation>.jsonl` logs to the member instead of the numeric generation filename.
- Validated SemVer precisely during version synchronization and resolved symlinks before the strip-types direct-run guard so the gate cannot silently skip modules.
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
