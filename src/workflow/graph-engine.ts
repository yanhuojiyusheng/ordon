/**
 * Unified v3 Workflow Execution Engine (`create_wf`, `update_wf`, `finish_wf`, `get_wf`).
 *
 * Every unit of delegated work is a one-shot directed pipeline (`wf-*`) owned by Boss or a sitting Manager:
 * - Single-node shortcuts (`{ target, goal, ... }`) and multi-step/parallel graphs (`{ nodes, edges?, output? }`)
 *   all execute on this single engine.
 * - Disjoint connected components compile into independent `wf-*` pipelines that return immediately without
 *   waiting on slower siblings.
 * - Any pipeline with >=1 write node lazily allocates ONE team-level worktree at `<state>/worktrees/<wfId>`
 *   (branch `steward/<wfId>`). Sequential write nodes share it with local checkpoint commits and incremental
 *   `writeScope` verification; `finish_wf({ wfId, merge: true })` squashes the branch into one clean commit.
 * - Every member step task auto-closes on `deliver` (preserving deliverables, history, metrics, and member
 *   profiles). Pure read-only pipelines auto-complete with zero `finish_wf` calls; write pipelines enter
 *   `awaiting_settlement` holding `wt/<wfId>` until `finish_wf({ wfId, merge: true })`,
 *   `finish_wf({ wfId, outcome: "cancelled" })`, or rework round `N+1` via `create_wf({ wfId, ... })`.
 * - Implementation lives under `./graph/` with pure lock-free state transitions in `./graph/transitions.js`,
 *   host-side execution policy (`deriveExecutionPolicy` + `authorizeShellCommand`) and context helpers in
 *   `./graph/context.js`, async effect execution in `./graph/effects.js`, startup/crash reconciliation in
 *   `./graph/reconcile.js`, and tool entry points in `./graph/create-wf.js`, `./graph/update-wf.js`, and
 *   `./graph/finish-wf.js`.
 */

export {
	activeWorkflowIdsForOwnerForHost,
	formatWorktreeSummaryLine,
	hasActiveWorkflowForOwnerForHost,
	renderGraph,
	resolveWorkflowRunTarget,
	sampleWorkflowLiveDigest,
} from "./graph/context.js";
export { createWfForHost } from "./graph/create-wf.js";
export {
	onWorkflowTaskDeliveredForHost,
	onWorkflowTaskFailedForHost,
	onWorkflowTaskSettledForHost,
} from "./graph/effects.js";
export { finishWfForHost } from "./graph/finish-wf.js";
export { resumeRunningWorkflowGatesForHost } from "./graph/reconcile.js";
export {
	makeWorkflowId,
	runKey,
	WF_NOT_FOUND_PREFIX,
	type ContentIdentityCheck,
	type ContentIdentityReport,
	type ContentIdentityVerificationSummary,
	type CreateWfResult,
	type FinishWfItemResult,
	type FinishWfResult,
	type UpdateWfItemResult,
	type UpdateWfResult,
	type WorkflowDeliveryInput,
	type WorkflowDeliveryOutcome,
	type WorkflowEngineHooks,
} from "./graph/types.js";
export { updateWfForHost } from "./graph/update-wf.js";
