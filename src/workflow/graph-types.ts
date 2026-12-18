/**
 * Pure domain-agnostic live-DAG workflow types, shorthand edge parser, inline `gate`/`eval`
 * expander, and static graph validator (unique IDs, reference check, Kahn forward-DAG cycle
 * check, ancestor `onFail.rework` check, `git push` guard).
 *
 * Zero heavy dependencies so strip-types rack modules can import it safely.
 */

import type { ContextMode } from "../rack/rack-protocol.ts";
import { parseWriteScopeShorthand } from "../tools/create-task-schema.ts";
import type { WorkflowEdgeInput, WorkflowNodeInput } from "../tools/workflow-schema.ts";
import {
	DEFAULT_AUTO_REWORK_MAX_ROUNDS,
	MAX_AUTO_REWORK_ROUNDS,
	type AcceptanceCheckResult,
	type AcceptanceIntegrationMode,
} from "./acceptance.ts";
import type { WriteScopeEntry } from "./brief.ts";
import { containsGitPushCommand } from "./git-push-guard.ts";

export const WORKFLOW_NODE_KINDS = ["work", "gate", "eval"] as const;
export type WorkflowNodeKind = (typeof WORKFLOW_NODE_KINDS)[number];

export const WORKFLOW_EDGE_CONDITIONS = ["delivered", "passed", "accepted", "merged"] as const;
export type WorkflowEdgeCondition = (typeof WORKFLOW_EDGE_CONDITIONS)[number];

export const WORKFLOW_EDGE_WHEN = ["always", "pass", "fail"] as const;
export type WorkflowEdgeWhen = (typeof WORKFLOW_EDGE_WHEN)[number];

export const WORKFLOW_PIPE_MODES = ["summary", "full", "none"] as const;
export type WorkflowPipeMode = (typeof WORKFLOW_PIPE_MODES)[number];

export const WORKFLOW_NODE_STATES = [
	"waiting",
	"running",
	"pending_review",
	"passed",
	"failed",
	"ready",
	"merged",
	"skipped",
	"blocked",
	"cancelled",
] as const;
export type WorkflowNodeState = (typeof WORKFLOW_NODE_STATES)[number];

export const WORKFLOW_STATUSES = ["active", "completed", "cancelled"] as const;
export type WorkflowStatus = (typeof WORKFLOW_STATUSES)[number];

export const WORKFLOW_NODE_ID_RE = /^[A-Za-z0-9._-]{1,48}$/;
export const MAX_WORKFLOW_GATE_COMMANDS = 8;
export const MAX_WORKFLOW_NODES = 128;

export interface WorkflowEdge {
	from: string;
	condition: WorkflowEdgeCondition;
	when: WorkflowEdgeWhen;
	ref?: string;
}

export interface WorkflowReworkLoop {
	rework: string;
	maxRounds: number;
}

export interface WorkflowNodeRecord {
	id: string;
	kind: WorkflowNodeKind;
	state: WorkflowNodeState;
	after: WorkflowEdge[];
	pipe: WorkflowPipeMode;
	target?: string;
	subject?: string;
	goal?: string;
	title?: string;
	context?: string;
	files?: string[];
	writeScope?: WriteScopeEntry[];
	readOnly?: boolean;
	isolate?: boolean;
	contextMode?: ContextMode;
	independent?: boolean;
	commands?: string[];
	integration?: AcceptanceIntegrationMode;
	onFail?: WorkflowReworkLoop;
	reworkRoundsUsed: number;
	taskId?: string;
	/** Actual bound member name (important when `target` is a pool). */
	assignedMember?: string;
	evaluatedVersion?: number;
	verdict?: "pass" | "fail";
	gateResults?: AcceptanceCheckResult[];
	outputSummary?: string;
	outputPath?: string;
	blockReason?: string;
	/** True when generated from inline `gate`/`eval` shorthand on a `work` node. */
	inlineGenerated?: boolean;
	waveId: number;
	updatedAt: number;
}

export interface WorkflowRecord {
	version: 1;
	id: string;
	name?: string;
	owner: string;
	ownerDepartment: string;
	parentTaskId?: string;
	status: WorkflowStatus;
	waveSeq: number;
	/** Highest waveId whose convergence card has already been emitted to the owner. */
	notifiedWaves?: number[];
	nodes: Record<string, WorkflowNodeRecord>;
	nodeOrder: string[];
	createdAt: number;
	updatedAt: number;
}

export interface WorkflowLedger {
	version: 1;
	workflows: Record<string, WorkflowRecord>;
}

export interface WorkflowHistoryRecord {
	version: 1;
	id: string;
	name?: string;
	owner: string;
	ownerDepartment: string;
	parentTaskId?: string;
	status: "completed" | "cancelled";
	nodeCount: number;
	waveCount: number;
	createdAt: number;
	finishedAt: number;
	reason?: string;
	nodeSummary: Array<{
		id: string;
		kind: WorkflowNodeKind;
		state: WorkflowNodeState;
		taskId?: string;
		verdict?: "pass" | "fail";
		reworkRoundsUsed: number;
	}>;
}

export interface ParsedRawEdge {
	from: string;
	condition?: WorkflowEdgeCondition;
	when?: WorkflowEdgeWhen;
	ref?: string;
}

const VALID_CONDITIONS = new Set<string>(WORKFLOW_EDGE_CONDITIONS);
const VALID_WHEN = new Set<string>(WORKFLOW_EDGE_WHEN);

/**
 * Parse a workflow edge input (string shorthand or structured object) into its explicit parts
 * before upstream-kind defaults are filled in.
 *
 * Supported string shorthands:
 * - `"n1"`
 * - `"n1#F1"`
 * - `"n1:delivered"` / `"n1:passed"` / `"n1:accepted"` / `"n1:merged"`
 * - `"n1:pass"` / `"n1:fail"` (outcome branch shorthand)
 * - `"n1#F1:delivered"` / `"n1#F1:fail"`
 */
export function parseWorkflowEdgeRaw(input: WorkflowEdgeInput): ParsedRawEdge {
	if (typeof input !== "string") {
		const from = String(input.from ?? "").trim();
		if (!from) throw new Error('Workflow edge "from" must be a non-empty node id or taskId.');
		if (input.condition !== undefined && !VALID_CONDITIONS.has(input.condition)) {
			throw new Error(`Invalid workflow edge condition "${String(input.condition)}" on edge from "${from}".`);
		}
		if (input.when !== undefined && !VALID_WHEN.has(input.when)) {
			throw new Error(`Invalid workflow edge when "${String(input.when)}" on edge from "${from}".`);
		}
		const ref = input.ref?.trim() || undefined;
		return {
			from,
			...(input.condition ? { condition: input.condition } : {}),
			...(input.when ? { when: input.when } : {}),
			...(ref ? { ref } : {}),
		};
	}

	const raw = input.trim();
	if (!raw) throw new Error("Workflow edge string must not be empty.");

	let head = raw;
	let condition: WorkflowEdgeCondition | undefined;
	let when: WorkflowEdgeWhen | undefined;

	const colonIdx = raw.lastIndexOf(":");
	if (colonIdx >= 0) {
		const suffix = raw.slice(colonIdx + 1).trim();
		head = raw.slice(0, colonIdx).trim();
		if (!suffix) {
			throw new Error(`Workflow edge "${raw}" has an empty suffix after ":".`);
		}
		if (suffix === "pass" || suffix === "fail") {
			when = suffix;
			condition = suffix === "pass" ? "passed" : "delivered";
		} else if (VALID_CONDITIONS.has(suffix)) {
			condition = suffix as WorkflowEdgeCondition;
		} else {
			throw new Error(
				`Invalid workflow edge suffix ":${suffix}" in "${raw}". Use :delivered, :passed, :accepted, :merged, :pass, or :fail.`,
			);
		}
	}

	let from = head;
	let ref: string | undefined;
	const hashIdx = head.indexOf("#");
	if (hashIdx >= 0) {
		from = head.slice(0, hashIdx).trim();
		ref = head.slice(hashIdx + 1).trim();
		if (!ref) {
			throw new Error(`Workflow edge "${raw}" has an empty reference after "#".`);
		}
	}
	if (!from) {
		throw new Error(`Workflow edge "${raw}" is missing an upstream node id or taskId.`);
	}
	return {
		from,
		...(condition ? { condition } : {}),
		...(when ? { when } : {}),
		...(ref ? { ref } : {}),
	};
}

export function isTerminalWorkflowNodeState(state: WorkflowNodeState): boolean {
	return (
		state === "passed" ||
		state === "failed" ||
		state === "ready" ||
		state === "merged" ||
		state === "skipped" ||
		state === "blocked" ||
		state === "cancelled"
	);
}

/** True when a node has reached a settled end state that no longer requires owner acceptance (`"failed"` only occurs on handled conditional fail-branches; unhandled failures enter `"blocked"`). */
export function isSettledWorkflowNodeState(state: WorkflowNodeState): boolean {
	return state === "merged" || state === "passed" || state === "failed" || state === "skipped" || state === "cancelled";
}

export interface CompileWorkflowNodesContext {
	waveId: number;
	now: number;
	existingNodes?: Readonly<Record<string, WorkflowNodeRecord>>;
	/** Lookup for external task references (outside this workflow's node map). */
	resolveExternalTask?: (taskId: string) => { readOnly?: boolean } | undefined;
	/** Optional role lookup for a target so `readOnly` defaults accurately for reviewer/explorer targets. */
	isReadOnlyTarget?: (target: string) => boolean;
}

export interface CompiledWorkflowBatch {
	nodes: WorkflowNodeRecord[];
	/** Canonical order of newly added node ids. */
	order: string[];
	/** External taskIds referenced by `after` or `subject` in this batch. */
	externalRefs: string[];
}

function validateNodeId(id: string): string {
	const clean = id.trim();
	if (!WORKFLOW_NODE_ID_RE.test(clean)) {
		throw new Error(
			`Invalid workflow node id "${id}". Must be 1..48 ASCII chars matching [A-Za-z0-9._-] (no ":" or "#").`,
		);
	}
	return clean;
}

function validateGateCommands(nodeId: string, commands: readonly string[] | undefined): string[] {
	if (!commands || commands.length === 0) {
		throw new Error(`Workflow gate node "${nodeId}" requires at least 1 command.`);
	}
	if (commands.length > MAX_WORKFLOW_GATE_COMMANDS) {
		throw new Error(
			`Workflow gate node "${nodeId}" supports at most ${MAX_WORKFLOW_GATE_COMMANDS} commands (got ${commands.length}).`,
		);
	}
	const clean: string[] = [];
	for (const raw of commands) {
		const cmd = String(raw ?? "").trim();
		if (!cmd) throw new Error(`Workflow gate node "${nodeId}" contains an empty command.`);
		if (containsGitPushCommand(cmd)) {
			throw new Error(`Workflow gate node "${nodeId}" command is forbidden: git push is not allowed in automated gates.`);
		}
		clean.push(cmd);
	}
	return clean;
}

function normalizeReworkRounds(raw: number | false | undefined): number | undefined {
	if (raw === false || raw === 0) return undefined;
	if (raw === undefined) return DEFAULT_AUTO_REWORK_MAX_ROUNDS;
	if (!Number.isInteger(raw) || raw < 1 || raw > MAX_AUTO_REWORK_ROUNDS) {
		throw new Error(`maxRework / onFail.maxRounds must be an integer between 1 and ${MAX_AUTO_REWORK_ROUNDS} (or false/0 to disable).`);
	}
	return raw;
}

/**
 * Compile user/model `WorkflowNodeInput[]` into canonical `WorkflowNodeRecord[]`:
 * 1. Expands inline `work.gate` and `work.eval` shorthands into canonical `gate` and `eval` nodes.
 * 2. Resolves default edge `condition` and `when` based on upstream node kind / readOnly flag.
 * 3. Validates unique IDs, all `after`/`subject`/`onFail.rework` references, Kahn forward-DAG
 *    acyclicity, and that every `onFail.rework` target is a strict forward ancestor `work` node.
 */
export function compileAndValidateWorkflowNodes(
	inputs: readonly WorkflowNodeInput[],
	ctx: CompileWorkflowNodesContext,
): CompiledWorkflowBatch {
	if (!inputs.length) {
		throw new Error("Workflow requires at least one node.");
	}

	const existing = ctx.existingNodes ?? {};
	const pendingRaw: Array<{
		record: WorkflowNodeRecord;
		rawAfter: ParsedRawEdge[];
	}> = [];
	const seenNewIds = new Set<string>();

	const claimId = (id: string): string => {
		const clean = validateNodeId(id);
		if (existing[clean] || seenNewIds.has(clean)) {
			throw new Error(`Duplicate workflow node id "${clean}".`);
		}
		seenNewIds.add(clean);
		return clean;
	};

	for (const input of inputs) {
		const id = claimId(input.id);
		const kind: WorkflowNodeKind = input.kind ?? "work";

		if (kind !== "work" && (input.gate?.length || input.eval || input.maxRework !== undefined)) {
			throw new Error(`Workflow node "${id}" (${kind}) cannot use inline work shorthands (gate/eval/maxRework).`);
		}

		const rawAfter = (input.after ?? []).map(parseWorkflowEdgeRaw);
		const subject = input.subject?.trim() || undefined;
		const target = input.target?.trim() || undefined;
		const goal = input.goal?.trim() || undefined;
		const title = input.title?.trim() || undefined;
		const context = input.context?.trim() || undefined;
		const files = input.files?.map((f) => f.trim()).filter(Boolean);
		const writeScope = input.writeScope ? parseWriteScopeShorthand(input.writeScope) : undefined;
		const independent = input.independent === true;

		if (kind === "work") {
			if (!target) throw new Error(`Workflow work node "${id}" requires target.`);
			if (!goal) throw new Error(`Workflow work node "${id}" requires goal.`);
			if (input.commands?.length) {
				throw new Error(`Workflow work node "${id}" should use "gate" (not "commands") for post-delivery checks.`);
			}
			if (input.onFail) {
				throw new Error(`Workflow work node "${id}" cannot specify onFail directly; attach onFail to a gate/eval node or use inline gate/eval + maxRework.`);
			}
			const autoReadOnly =
				input.readOnly === true || independent || (target ? ctx.isReadOnlyTarget?.(target) === true : false);
			const pipe: WorkflowPipeMode = input.pipe ?? (independent ? "none" : "summary");
			const record: WorkflowNodeRecord = {
				id,
				kind: "work",
				state: "waiting",
				after: [],
				pipe,
				target,
				goal,
				...(title ? { title } : {}),
				...(context ? { context } : {}),
				...(files?.length ? { files } : {}),
				...(writeScope?.length ? { writeScope } : {}),
				...(autoReadOnly ? { readOnly: true } : {}),
				...(input.isolate !== undefined ? { isolate: input.isolate } : {}),
				...(input.contextMode ? { contextMode: input.contextMode } : {}),
				...(independent ? { independent: true } : {}),
				reworkRoundsUsed: 0,
				waveId: ctx.waveId,
				updatedAt: ctx.now,
			};
			pendingRaw.push({ record, rawAfter });

			// Inline shorthand expansion: work.gate -> <id>__gate; work.eval -> <id>__eval.
			const inlineReworkRounds = normalizeReworkRounds(input.maxRework);
			let lastValidationNodeId: string | undefined;

			if (input.gate?.length) {
				const gateId = claimId(`${id}__gate`);
				const commands = validateGateCommands(gateId, input.gate);
				const gateRecord: WorkflowNodeRecord = {
					id: gateId,
					kind: "gate",
					state: "waiting",
					after: [],
					pipe: "none",
					subject: id,
					commands,
					...(input.integration ? { integration: input.integration } : {}),
					...(inlineReworkRounds !== undefined
						? { onFail: { rework: id, maxRounds: inlineReworkRounds } }
						: {}),
					reworkRoundsUsed: 0,
					inlineGenerated: true,
					waveId: ctx.waveId,
					updatedAt: ctx.now,
				};
				pendingRaw.push({
					record: gateRecord,
					rawAfter: [{ from: id, condition: "delivered", when: "always" }],
				});
				lastValidationNodeId = gateId;
			}

			if (input.eval) {
				const evalId = claimId(`${id}__eval`);
				const evalTarget = input.eval.target?.trim();
				if (!evalTarget) {
					throw new Error(`Workflow work node "${id}" inline eval requires a non-empty target.`);
				}
				const evalInd = input.eval.independent === true;
				const evalRecord: WorkflowNodeRecord = {
					id: evalId,
					kind: "eval",
					state: "waiting",
					after: [],
					pipe: evalInd ? "none" : "summary",
					target: evalTarget,
					subject: id,
					readOnly: true,
					...(input.eval.goal?.trim() ? { goal: input.eval.goal.trim() } : {}),
					...(evalInd ? { independent: true } : {}),
					...(input.eval.contextMode ? { contextMode: input.eval.contextMode } : {}),
					...(inlineReworkRounds !== undefined
						? { onFail: { rework: id, maxRounds: inlineReworkRounds } }
						: {}),
					reworkRoundsUsed: 0,
					inlineGenerated: true,
					waveId: ctx.waveId,
					updatedAt: ctx.now,
				};
				const evalAfter: ParsedRawEdge[] = lastValidationNodeId
					? [{ from: lastValidationNodeId, condition: "passed", when: "pass" }]
					: [{ from: id, condition: "delivered", when: "always" }];
				pendingRaw.push({ record: evalRecord, rawAfter: evalAfter });
			}
			continue;
		}

		if (kind === "gate") {
			const commands = validateGateCommands(id, input.commands);
			const onFail = input.onFail
				? {
						rework: input.onFail.rework.trim(),
						maxRounds: normalizeReworkRounds(input.onFail.maxRounds ?? DEFAULT_AUTO_REWORK_MAX_ROUNDS)!,
					}
				: undefined;
			if (onFail && !onFail.rework) {
				throw new Error(`Workflow gate node "${id}" onFail.rework must be non-empty.`);
			}
			const effectiveAfter =
				rawAfter.length > 0
					? rawAfter
					: subject
						? [{ from: subject, condition: "delivered" as const, when: "always" as const }]
						: [];
			const record: WorkflowNodeRecord = {
				id,
				kind: "gate",
				state: "waiting",
				after: [],
				pipe: "none",
				...(subject ? { subject } : {}),
				commands,
				...(input.integration ? { integration: input.integration } : {}),
				...(onFail ? { onFail } : {}),
				reworkRoundsUsed: 0,
				waveId: ctx.waveId,
				updatedAt: ctx.now,
			};
			pendingRaw.push({ record, rawAfter: effectiveAfter });
			continue;
		}

		// kind === "eval"
		if (!target) throw new Error(`Workflow eval node "${id}" requires target.`);
		if (!goal && !subject) {
			throw new Error(`Workflow eval node "${id}" requires goal or subject.`);
		}
		const onFail = input.onFail
			? {
					rework: input.onFail.rework.trim(),
					maxRounds: normalizeReworkRounds(input.onFail.maxRounds ?? DEFAULT_AUTO_REWORK_MAX_ROUNDS)!,
				}
			: undefined;
		if (onFail && !onFail.rework) {
			throw new Error(`Workflow eval node "${id}" onFail.rework must be non-empty.`);
		}
		const effectiveAfter =
			rawAfter.length > 0
				? rawAfter
				: subject
					? [{ from: subject, condition: "delivered" as const, when: "always" as const }]
					: [];
		const pipe: WorkflowPipeMode = input.pipe ?? (independent ? "none" : "summary");
		const record: WorkflowNodeRecord = {
			id,
			kind: "eval",
			state: "waiting",
			after: [],
			pipe,
			target,
			readOnly: true,
			...(subject ? { subject } : {}),
			...(goal ? { goal } : {}),
			...(title ? { title } : {}),
			...(context ? { context } : {}),
			...(files?.length ? { files } : {}),
			...(input.contextMode ? { contextMode: input.contextMode } : {}),
			...(independent ? { independent: true } : {}),
			...(onFail ? { onFail } : {}),
			reworkRoundsUsed: 0,
			waveId: ctx.waveId,
			updatedAt: ctx.now,
		};
		pendingRaw.push({ record, rawAfter: effectiveAfter });
	}

	const combinedNodes: Record<string, WorkflowNodeRecord> = { ...existing };
	for (const item of pendingRaw) {
		combinedNodes[item.record.id] = item.record;
	}
	if (Object.keys(combinedNodes).length > MAX_WORKFLOW_NODES) {
		throw new Error(`Workflow cannot exceed ${MAX_WORKFLOW_NODES} total nodes (including expanded inline gate/eval nodes).`);
	}

	// Resolve edge defaults and verify every reference exists in graph or external task ledger.
	const externalRefs = new Set<string>();
	for (const item of pendingRaw) {
		const { record, rawAfter } = item;

		if (record.subject) {
			if (record.subject === record.id) {
				throw new Error(`Workflow node "${record.id}" cannot set subject to itself.`);
			}
			const subNode = combinedNodes[record.subject];
			if (subNode) {
				if (subNode.kind !== "work") {
					throw new Error(`Workflow node "${record.id}" subject "${record.subject}" must be a work node (got ${subNode.kind}).`);
				}
			} else if (ctx.resolveExternalTask?.(record.subject)) {
				externalRefs.add(record.subject);
			} else {
				throw new Error(`Workflow node "${record.id}" references unknown subject "${record.subject}".`);
			}
		}

		const resolvedEdges: WorkflowEdge[] = [];
		const seenEdgeKey = new Set<string>();
		for (const edge of rawAfter) {
			if (edge.from === record.id) {
				throw new Error(`Workflow node "${record.id}" cannot depend on itself.`);
			}
			const upNode = combinedNodes[edge.from];
			let defaultCondition: WorkflowEdgeCondition;
			let defaultWhen: WorkflowEdgeWhen;
			if (upNode) {
				if (upNode.kind === "gate" || upNode.kind === "eval") {
					defaultCondition = edge.when === "fail" ? "delivered" : "passed";
					defaultWhen = "pass";
				} else if (upNode.readOnly) {
					defaultCondition = "delivered";
					defaultWhen = "always";
				} else {
					defaultCondition = "merged";
					defaultWhen = "always";
				}
			} else {
				const ext = ctx.resolveExternalTask?.(edge.from);
				if (!ext) {
					throw new Error(`Workflow node "${record.id}" depends on unknown node/task "${edge.from}".`);
				}
				externalRefs.add(edge.from);
				defaultCondition = ext.readOnly ? "delivered" : "merged";
				defaultWhen = "always";
			}

			const condition = edge.condition ?? defaultCondition;
			const when = edge.when ?? defaultWhen;
			const dedupKey = `${edge.from}|${condition}|${when}|${edge.ref ?? ""}`;
			if (seenEdgeKey.has(dedupKey)) continue;
			seenEdgeKey.add(dedupKey);
			resolvedEdges.push({
				from: edge.from,
				condition,
				when,
				...(edge.ref ? { ref: edge.ref } : {}),
			});
		}
		record.after = resolvedEdges;
	}

	// Kahn topological sort on forward edges (`after` + in-graph `subject`) to reject any forward cycle.
	const allIds = Object.keys(combinedNodes);
	const inDegree = new Map<string, number>();
	const forwardAdj = new Map<string, Set<string>>();
	const reverseAdj = new Map<string, Set<string>>();
	for (const id of allIds) {
		inDegree.set(id, 0);
		forwardAdj.set(id, new Set());
		reverseAdj.set(id, new Set());
	}
	const addForwardEdge = (from: string, to: string): void => {
		if (!combinedNodes[from] || !combinedNodes[to]) return;
		const adj = forwardAdj.get(from)!;
		if (adj.has(to)) return;
		adj.add(to);
		reverseAdj.get(to)!.add(from);
		inDegree.set(to, (inDegree.get(to) ?? 0) + 1);
	};
	for (const node of Object.values(combinedNodes)) {
		for (const edge of node.after) {
			if (combinedNodes[edge.from]) addForwardEdge(edge.from, node.id);
		}
		if (node.subject && combinedNodes[node.subject]) {
			addForwardEdge(node.subject, node.id);
		}
	}

	const queue: string[] = [];
	for (const [id, deg] of inDegree.entries()) {
		if (deg === 0) queue.push(id);
	}
	let visited = 0;
	while (queue.length > 0) {
		const cur = queue.shift()!;
		visited += 1;
		for (const next of forwardAdj.get(cur) ?? []) {
			const nextDeg = (inDegree.get(next) ?? 0) - 1;
			inDegree.set(next, nextDeg);
			if (nextDeg === 0) queue.push(next);
		}
	}
	if (visited !== allIds.length) {
		const stuck = allIds.filter((id) => (inDegree.get(id) ?? 0) > 0);
		throw new Error(`Workflow forward graph contains a cycle involving: ${stuck.join(", ")}. Use onFail.rework for bounded rework loops.`);
	}

	// Validate every new node's `onFail.rework` points to a strict forward ancestor `work` node.
	const isAncestor = (candidate: string, descendant: string): boolean => {
		const seen = new Set<string>();
		const stack = [...(reverseAdj.get(descendant) ?? [])];
		while (stack.length > 0) {
			const cur = stack.pop()!;
			if (cur === candidate) return true;
			if (seen.has(cur)) continue;
			seen.add(cur);
			for (const prev of reverseAdj.get(cur) ?? []) {
				if (!seen.has(prev)) stack.push(prev);
			}
		}
		return false;
	};

	for (const { record } of pendingRaw) {
		if (!record.onFail) continue;
		const targetWork = combinedNodes[record.onFail.rework];
		if (!targetWork) {
			throw new Error(`Workflow node "${record.id}" onFail.rework references unknown node "${record.onFail.rework}".`);
		}
		if (targetWork.kind !== "work") {
			throw new Error(
				`Workflow node "${record.id}" onFail.rework target "${record.onFail.rework}" must be a work node (got ${targetWork.kind}).`,
			);
		}
		if (!isAncestor(targetWork.id, record.id)) {
			throw new Error(
				`Workflow node "${record.id}" onFail.rework target "${targetWork.id}" must be an upstream ancestor in the DAG.`,
			);
		}
	}

	return {
		nodes: pendingRaw.map((p) => p.record),
		order: pendingRaw.map((p) => p.record.id),
		externalRefs: [...externalRefs],
	};
}

/**
 * Find all forward descendants of `startId` inside `workflow` that lie on any path reaching
 * `stopAtId` (or all gate/eval nodes whose `subject === startId` / depend on `startId`).
 * Used when `onFail.rework` restarts an ancestor `work` node so downstream validation nodes
 * reset cleanly to `"waiting"` for the next deliverable version.
 */
export function findLoopResetNodes(workflow: WorkflowRecord, reworkWorkId: string): string[] {
	const adj = new Map<string, Set<string>>();
	for (const node of Object.values(workflow.nodes)) {
		for (const edge of node.after) {
			if (!workflow.nodes[edge.from]) continue;
			let set = adj.get(edge.from);
			if (!set) {
				set = new Set();
				adj.set(edge.from, set);
			}
			set.add(node.id);
		}
		if (node.subject && workflow.nodes[node.subject]) {
			let set = adj.get(node.subject);
			if (!set) {
				set = new Set();
				adj.set(node.subject, set);
			}
			set.add(node.id);
		}
	}

	const descendants = new Set<string>();
	const stack = [...(adj.get(reworkWorkId) ?? [])];
	while (stack.length > 0) {
		const cur = stack.pop()!;
		if (descendants.has(cur)) continue;
		descendants.add(cur);
		for (const next of adj.get(cur) ?? []) {
			if (!descendants.has(next)) stack.push(next);
		}
	}
	return [...descendants];
}
