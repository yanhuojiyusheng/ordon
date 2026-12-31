/**
 * Shared public types, result contracts, engine hook interfaces, and ID helpers
 * for the unified v3 workflow engine (`src/workflow/graph/*`).
 */

import { randomBytes } from "node:crypto";
import type { ContextMode } from "../../rack/rack-protocol.js";
import type { AcceptanceRunner } from "../acceptance-runner.js";
import type { TaskPatchInput, WriteScopeEntry } from "../brief.js";
import type { DeliverableDecisionBrief, DeliverableVerdict } from "../deliverable.js";
import type { ReceiptDelivery, ReceiptMeta } from "../runtime-delivery.js";
import type { FinishTaskResult, TalkResult, UpdateTaskResult } from "../runtime-types.js";
import type { WorktreeMergeStrategy } from "../worktree.js";
import type { Member } from "../../team/types.js";

export const MAX_UPSTREAM_SUMMARY_CHARS = 400;
export const MAX_UPSTREAM_FULL_CHARS = 4_000;
export const MAX_WORKFLOW_NAME_CHARS = 48;

export const WF_NOT_FOUND_PREFIX = "Workflow not found:";

export interface CreateWfResult {
	ok: boolean;
	preview?: boolean;
	wfId?: string;
	wfIds?: string[];
	round?: number;
	isBossRoot?: boolean;
	code?: "PAUSED";
	warnings?: string[];
	parallelNotes?: string[];
	message: string;
}

export interface UpdateWfItemResult {
	wfId: string;
	nodeId?: string;
	taskId?: string;
	target?: string;
	codename?: string;
	ok: boolean;
	status?: "blocked" | "error";
	code?: "PAUSED";
	message: string;
}

export interface UpdateWfResult {
	ok: boolean;
	wfId?: string;
	nodeId?: string;
	taskId?: string;
	target?: string;
	codename?: string;
	status?: "blocked" | "error";
	code?: "PAUSED";
	warnings?: string[];
	parallelNotes?: string[];
	results?: UpdateWfItemResult[];
	succeeded?: number;
	failed?: number;
	message: string;
}

export interface FinishWfItemResult {
	wfId: string;
	ok: boolean;
	outcome: "done" | "cancelled";
	merged?: boolean;
	message: string;
	messageZh?: string;
}

export interface ContentIdentityCheck {
	command: string;
	ok: boolean;
	exitCode: number | null;
	at: number;
}

export interface ContentIdentityVerificationSummary {
	status: "passed" | "partial" | "failed" | "unverified";
	passed: number;
	failed: number;
	checks: ContentIdentityCheck[];
	/** Checks run on a dirty or status-unknown snapshot working directory (never attributed to the clean Git tree). */
	workingDirChecks?: ContentIdentityCheck[];
}

export interface ContentIdentityReport {
	snapshotId: string;
	verificationStatus: "passed" | "partial" | "failed" | "unverified";
	verification: ContentIdentityVerificationSummary;
	verifiedCommand?: string;
	verifiedAt?: number;
	verifiedTree: string;
	landedTree?: string;
	contentMatch: "yes" | "no" | "unknown";
	contentMatches?: boolean;
	targetDirtyFiles?: number;
	targetDirtyUnknown?: boolean;
	snapshotInputs: string[];
	landedWfIds: string[];
	summary: string;
}

export interface FinishWfResult {
	ok: boolean;
	outcome: "done" | "cancelled";
	preview?: boolean;
	results: FinishWfItemResult[];
	succeeded: number;
	failed: number;
	message: string;
	messageZh?: string;
	contentIdentity?: ContentIdentityReport;
}

export interface WorkflowEngineHooks {
	readonly acceptanceRunner: AcceptanceRunner;
	createBossRoot(options: {
		wfId: string;
		goal: string;
		title?: string;
		files?: string[];
		context?: string;
	}): Promise<TalkResult>;
	dispatchWorkflowTask(options: {
		taskId?: string;
		actor: string;
		/** Real session generation of a member-initiated dispatch (`undefined` for boss / internal host paths). */
		actorGeneration?: number;
		target: string;
		goal: string;
		title?: string;
		context?: string;
		files?: string[];
		writeScope?: WriteScopeEntry[];
		readOnly?: boolean;
		isolate?: boolean;
		worktreeId?: string;
		contextMode?: ContextMode;
		independent?: boolean;
		parentTaskId?: string;
		workflowId: string;
		workflowNodeId: string;
		workflowNodeKind: "work" | "eval";
		/** Workflow department scope for resolving `pool:<name>` targets when boss or an acting superior dispatches. */
		ownerDepartment?: string;
		requireVerdict?: boolean;
		excludeTargets?: string[];
		vizSource?: { from: string; fromLabel: string; summaryPrefix?: string };
	}): Promise<TalkResult>;
	updateTask(actor: string, taskId: string, patch: TaskPatchInput, actorGeneration?: number): Promise<UpdateTaskResult>;
	finishTask(
		actor: string,
		taskId: string,
		outcome: "done" | "cancelled",
		options?: {
			summary?: string;
			merge?: boolean;
			strategy?: WorktreeMergeStrategy;
			message?: string;
			actorGeneration?: number;
		},
	): Promise<FinishTaskResult>;
	getTaskText(options?: {
		taskId?: string;
		section?: "all" | "plan" | "assigned" | "ready" | "decisions" | "profiles";
		member?: string;
		module?: string;
		detailed?: boolean;
		compactOverview?: boolean;
		excludeWorkflowIds?: ReadonlySet<string>;
	}): string;
	announceToBoss(text: string, urgent: boolean, meta?: ReceiptMeta): boolean;
	deliverReceipt(route: string, text: string, meta?: ReceiptMeta): ReceiptDelivery;
	onChange(): void;
}

export interface WorkflowDeliveryInput {
	taskId: string;
	workflowId: string;
	workflowNodeId: string;
	sender: Member;
	senderLabel: string;
	deliverableVersion: number;
	summary: string;
	body: string;
	deliverablePath?: string;
	explicitVerdict?: DeliverableVerdict;
	selfVerifySummary?: string;
	risksCount?: number;
	deliverableBrief?: DeliverableDecisionBrief;
	outputData?: Record<string, unknown>;
}

export interface WorkflowDeliveryOutcome {
	suppressDefaultReceipt: boolean;
}

export function makeWorkflowId(): string {
	return `wf-${randomBytes(4).toString("hex")}`;
}

export const runKey = (wfId: string, nodeId: string): string => `wf:${wfId}:${nodeId}`;
