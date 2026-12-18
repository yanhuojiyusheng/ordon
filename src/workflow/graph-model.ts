/**
 * Unified workflow graph model: `nodes + edges` control-flow graph rooted at and returning to `owner`.
 *
 * Pure and dependency-light (strip-types safe): types, the chained-arrow edge parser, the static
 * graph compiler (typo / island / dead-end / cycle-bound guards), and pure graph predicates that the
 * execution engine, the capacity footer, and the ASCII renderer share.
 *
 * Node kinds (inferred from the input shape):
 * - `agent`: `{ target, goal, ... }` dispatched to an individual, an in-scope pool, or a department manager.
 * - `run`:   `{ run: [...] }` 0-token shell commands executed in the inherited upstream worktree.
 * - `owner`: `{ owner: true }` explicit checkpoint that pauses the graph until the owner calls `resume`.
 *
 * `"owner"` is the reserved implicit start/end boundary. Nodes without incoming edges are implicitly
 * fed by `owner`, nodes without outgoing edges implicitly return to `owner`.
 */

import type { ContextMode } from "../rack/rack-protocol.ts";
import { parseWriteScopeShorthand } from "../tools/create-task-schema.ts";
import type { AcceptanceCheckResult, AcceptanceIntegrationMode } from "./acceptance.ts";
import type { WriteScopeEntry } from "./brief.ts";
import { containsGitPushCommand } from "./git-push-guard.ts";

export const OWNER_NODE = "owner";
export const END_BRANCH = "end";

export const GRAPH_NODE_KINDS = ["agent", "run", "owner"] as const;
export type GraphNodeKind = (typeof GRAPH_NODE_KINDS)[number];

export const GRAPH_NODE_STATES = [
	"waiting",
	"running",
	"pending_review",
	"paused",
	"passed",
	"failed",
	"merged",
	"done",
	"skipped",
	"blocked",
	"cancelled",
] as const;
export type GraphNodeState = (typeof GRAPH_NODE_STATES)[number];

export const GRAPH_PIPE_MODES = ["summary", "full", "none"] as const;
export type GraphPipeMode = (typeof GRAPH_PIPE_MODES)[number];

export const GRAPH_WORKFLOW_STATUSES = ["active", "completed", "cancelled"] as const;
export type GraphWorkflowStatus = (typeof GRAPH_WORKFLOW_STATUSES)[number];

export const GRAPH_NODE_ID_RE = /^[A-Za-z0-9._-]{1,48}$/;
export const GRAPH_BRANCH_RE = /^[a-z][a-z0-9_-]{0,23}$/;
export const MAX_GRAPH_NODES = 128;
export const MAX_GRAPH_EDGES = 512;
export const MAX_RUN_COMMANDS = 8;
export const MAX_LOOP_BOUND = 5;

/** Model/tool-side node input (kind inferred from `owner` / `run` / `target`). */
export interface GraphNodeInput {
	owner?: boolean;
	run?: string[];
	integration?: AcceptanceIntegrationMode;
	target?: string;
	goal?: string;
	title?: string;
	context?: string;
	files?: string[];
	writeScope?: string[];
	readOnly?: boolean;
	isolate?: boolean;
	contextMode?: ContextMode;
	independent?: boolean;
	pipe?: GraphPipeMode;
}

export interface GraphEdgeObjectInput {
	from: string;
	to: string;
	when?: string;
	max?: number;
	pipe?: GraphPipeMode;
	ref?: string;
}

export type GraphEdgeInput = string | GraphEdgeObjectInput;

export interface GraphEdge {
	id: string;
	from: string;
	to: string;
	/** `"always"` | `"pass"` | `"fail"` | checkpoint branch label. */
	when: string;
	max?: number;
	pipe?: GraphPipeMode;
	ref?: string;
	/** Closes a cycle (target sits upstream on the DFS stack from `owner`). */
	back: boolean;
	/** Inferred `owner -> node` / `node -> owner` boundary edge. */
	implicit?: boolean;
}

export type GraphEdgeToken = "none" | "fired" | "skipped";

export interface GraphEdgeState {
	token: GraphEdgeToken;
	/** Times this edge has fired (bounded by `max` on back-edges). */
	runs: number;
}

export interface GraphNodeRecord {
	id: string;
	kind: GraphNodeKind;
	state: GraphNodeState;
	pipe: GraphPipeMode;
	target?: string;
	goal?: string;
	title?: string;
	context?: string;
	files?: string[];
	writeScope?: WriteScopeEntry[];
	readOnly?: boolean;
	isolate?: boolean;
	contextMode?: ContextMode;
	independent?: boolean;
	run?: string[];
	integration?: AcceptanceIntegrationMode;
	/** Live task bound to the current activation (agent nodes). */
	taskId?: string;
	/** Earlier task ids from previous activations (macro loops / fresh re-runs). */
	historyTaskIds?: string[];
	/** Actual member bound to the task (important when `target` is a pool). */
	assignedMember?: string;
	activations: number;
	evaluatedVersion?: number;
	verdict?: "pass" | "fail";
	/** Branch chosen when an owner checkpoint was resumed. */
	branch?: string;
	gateResults?: AcceptanceCheckResult[];
	outputSummary?: string;
	outputPath?: string;
	blockReason?: string;
	/** Why a join-satisfied node is still held (e.g. waiting for an upstream write task to merge). */
	holdReason?: string;
	/** Back-edge id that triggered the current activation (its source output is piped as loop feedback). */
	enteredVia?: string;
	updatedAt: number;
}

export interface GraphWorkflowRecord {
	version: 2;
	id: string;
	name?: string;
	owner: string;
	ownerDepartment: string;
	parentTaskId?: string;
	status: GraphWorkflowStatus;
	nodes: Record<string, GraphNodeRecord>;
	nodeOrder: string[];
	edges: GraphEdge[];
	edgeStates: Record<string, GraphEdgeState>;
	edgeSeq: number;
	/** Bumped on every node activation; quiescence cards are emitted once per value. */
	activitySeq: number;
	notifiedSeq?: number;
	createdAt: number;
	updatedAt: number;
}

export interface GraphWorkflowLedger {
	version: 2;
	workflows: Record<string, GraphWorkflowRecord>;
}

export interface GraphWorkflowHistoryRecord {
	version: 2;
	id: string;
	name?: string;
	owner: string;
	ownerDepartment: string;
	parentTaskId?: string;
	status: "completed" | "cancelled";
	nodeCount: number;
	edgeCount: number;
	createdAt: number;
	finishedAt: number;
	reason?: string;
	nodeSummary: Array<{
		id: string;
		kind: GraphNodeKind;
		state: GraphNodeState;
		taskId?: string;
		historyTaskIds?: string[];
		verdict?: "pass" | "fail";
		activations: number;
	}>;
}

// ---------------------------------------------------------------------------
// Edge parsing
// ---------------------------------------------------------------------------

export interface ParsedEdge {
	from: string;
	to: string;
	when?: string;
	max?: number;
	pipe?: GraphPipeMode;
	ref?: string;
}

const PIPE_SET = new Set<string>(GRAPH_PIPE_MODES);

function parseEndpoint(raw: string, source: string): { id: string; ref?: string } {
	const text = raw.trim();
	if (!text) throw new Error(`Edge "${source}" has an empty endpoint.`);
	const hash = text.indexOf("#");
	if (hash < 0) return { id: text };
	const id = text.slice(0, hash).trim();
	const ref = text.slice(hash + 1).trim();
	if (!id) throw new Error(`Edge "${source}" is missing a node id before "#".`);
	if (!ref) throw new Error(`Edge "${source}" has an empty reference after "#".`);
	return { id, ref };
}

function parseAnnotation(raw: string, source: string): Pick<ParsedEdge, "when" | "max" | "pipe"> {
	const out: Pick<ParsedEdge, "when" | "max" | "pipe"> = {};
	for (const part of raw.split(",")) {
		const token = part.trim();
		if (!token) continue;
		const eq = token.indexOf("=");
		if (eq >= 0) {
			const key = token.slice(0, eq).trim();
			const value = token.slice(eq + 1).trim();
			if (key === "max") {
				const n = Number(value);
				if (!Number.isInteger(n) || n < 1 || n > MAX_LOOP_BOUND) {
					throw new Error(`Edge "${source}": max must be an integer 1..${MAX_LOOP_BOUND} (got "${value}").`);
				}
				out.max = n;
			} else if (key === "pipe") {
				if (!PIPE_SET.has(value)) {
					throw new Error(`Edge "${source}": pipe must be summary | full | none (got "${value}").`);
				}
				out.pipe = value as GraphPipeMode;
			} else {
				throw new Error(`Edge "${source}": unknown annotation "${key}" (use max=N, pipe=..., or a branch label).`);
			}
			continue;
		}
		if (out.when !== undefined) {
			throw new Error(`Edge "${source}" declares two branch labels ("${out.when}" and "${token}").`);
		}
		out.when = token;
	}
	return out;
}

/**
 * Expand one edge input into concrete hops.
 *
 * - `"a -> b"`, chained `"a -> b -> c"` (also `→`)
 * - `"audit#F1 -> fix"` (source slice reference)
 * - `"check -> fix (fail, max=2, pipe=summary)"`: the annotation applies to the final hop
 * - `{ from, to, when?, max?, pipe?, ref? }`
 */
export function parseGraphEdge(input: GraphEdgeInput): ParsedEdge[] {
	if (typeof input !== "string") {
		const from = parseEndpoint(String(input.from ?? ""), `${input.from} -> ${input.to}`);
		const to = parseEndpoint(String(input.to ?? ""), `${input.from} -> ${input.to}`);
		if (to.ref) throw new Error(`Edge "${input.from} -> ${input.to}": "#ref" is only allowed on the source.`);
		const ref = input.ref?.trim() || from.ref;
		if (input.max !== undefined && (!Number.isInteger(input.max) || input.max < 1 || input.max > MAX_LOOP_BOUND)) {
			throw new Error(`Edge "${from.id} -> ${to.id}": max must be an integer 1..${MAX_LOOP_BOUND}.`);
		}
		if (input.pipe !== undefined && !PIPE_SET.has(input.pipe)) {
			throw new Error(`Edge "${from.id} -> ${to.id}": pipe must be summary | full | none.`);
		}
		return [
			{
				from: from.id,
				to: to.id,
				...(input.when?.trim() ? { when: input.when.trim() } : {}),
				...(input.max !== undefined ? { max: input.max } : {}),
				...(input.pipe ? { pipe: input.pipe } : {}),
				...(ref ? { ref } : {}),
			},
		];
	}

	const source = input.trim();
	if (!source) throw new Error("Edge string must not be empty.");
	let body = source;
	let annotation: Pick<ParsedEdge, "when" | "max" | "pipe"> = {};
	const open = source.lastIndexOf("(");
	if (open >= 0) {
		if (!source.endsWith(")")) throw new Error(`Edge "${source}": annotation must end with ")".`);
		annotation = parseAnnotation(source.slice(open + 1, -1), source);
		body = source.slice(0, open).trim();
	} else if (source.includes(")")) {
		throw new Error(`Edge "${source}": unmatched ")".`);
	}

	const segments = body.split(/\s*(?:->|→)\s*/);
	if (segments.length < 2) {
		throw new Error(`Edge "${source}" must connect at least two endpoints with "->".`);
	}
	const hops: ParsedEdge[] = [];
	for (let i = 0; i < segments.length - 1; i += 1) {
		const from = parseEndpoint(segments[i] ?? "", source);
		const to = parseEndpoint(segments[i + 1] ?? "", source);
		const last = i === segments.length - 2;
		hops.push({
			from: from.id,
			to: to.id,
			...(from.ref ? { ref: from.ref } : {}),
			...(last ? annotation : {}),
		});
	}
	// A "#ref" written on an intermediate endpoint describes its outgoing hop only; a target-side ref on the final hop is invalid.
	const lastSeg = segments[segments.length - 1] ?? "";
	if (lastSeg.includes("#")) {
		throw new Error(`Edge "${source}": "#ref" is only allowed on a source endpoint.`);
	}
	return hops;
}

// ---------------------------------------------------------------------------
// Static compiler
// ---------------------------------------------------------------------------

export interface CompileGraphContext {
	now: number;
	/** Existing workflow when expanding with `add`. */
	existing?: GraphWorkflowRecord;
	/** Canonical target -> read-only role (reviewer / explorer / reviewer pool). */
	isReadOnlyTarget?: (target: string) => boolean;
	/** External task lookup for edge sources that are not node ids (e.g. `t-123 -> fix`). */
	resolveExternalTask?: (taskId: string) => { readOnly?: boolean } | undefined;
}

export interface CompiledGraph {
	nodes: Record<string, GraphNodeRecord>;
	nodeOrder: string[];
	edges: GraphEdge[];
	edgeSeq: number;
	/** Newly added node ids (in declaration order). */
	addedNodes: string[];
	/** Newly added edge ids. */
	addedEdges: string[];
	externalRefs: string[];
}

export function levenshtein(a: string, b: string): number {
	if (a === b) return 0;
	if (!a.length) return b.length;
	if (!b.length) return a.length;
	let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i += 1) {
		const cur = [i];
		for (let j = 1; j <= b.length; j += 1) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			cur[j] = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
		}
		prev = cur;
	}
	return prev[b.length] ?? 0;
}

function suggest(name: string, candidates: readonly string[]): string {
	let best: string | undefined;
	let bestDist = Number.POSITIVE_INFINITY;
	for (const c of candidates) {
		const d = levenshtein(name.toLowerCase(), c.toLowerCase());
		if (d < bestDist) {
			bestDist = d;
			best = c;
		}
	}
	return best && bestDist <= 2 ? ` Did you mean "${best}"?` : "";
}

function validateNodeId(id: string): string {
	const clean = id.trim();
	if (clean === OWNER_NODE) {
		throw new Error(`"${OWNER_NODE}" is reserved for the workflow boundary; use { owner: true } under another id for a checkpoint.`);
	}
	if (!GRAPH_NODE_ID_RE.test(clean)) {
		throw new Error(`Invalid node id "${id}": use 1..48 chars of [A-Za-z0-9._-].`);
	}
	return clean;
}

function validateRunCommands(nodeId: string, commands: readonly string[]): string[] {
	if (commands.length === 0) throw new Error(`Node "${nodeId}": run requires at least 1 command.`);
	if (commands.length > MAX_RUN_COMMANDS) {
		throw new Error(`Node "${nodeId}": run supports at most ${MAX_RUN_COMMANDS} commands (got ${commands.length}).`);
	}
	return commands.map((raw) => {
		const cmd = String(raw ?? "").trim();
		if (!cmd) throw new Error(`Node "${nodeId}": run contains an empty command.`);
		if (containsGitPushCommand(cmd)) {
			throw new Error(`Node "${nodeId}": git push is forbidden in workflow run commands.`);
		}
		return cmd;
	});
}

function compileNode(id: string, input: GraphNodeInput, ctx: CompileGraphContext): GraphNodeRecord {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		throw new Error(`Node "${id}" must be an object.`);
	}
	const isOwner = input.owner === true;
	const hasRun = input.run !== undefined;
	const target = input.target?.trim() || undefined;
	const kinds = [isOwner, hasRun, Boolean(target)].filter(Boolean).length;
	if (kinds === 0) {
		throw new Error(`Node "${id}" needs exactly one of: target (agent), run (commands), or owner: true (checkpoint).`);
	}
	if (kinds > 1) {
		throw new Error(`Node "${id}" mixes node kinds; use exactly one of target, run, or owner: true.`);
	}
	const goal = input.goal?.trim() || undefined;
	const base = { id, state: "waiting" as const, activations: 0, updatedAt: ctx.now };

	if (isOwner) {
		const stray = (["run", "target", "writeScope", "files", "readOnly", "isolate", "independent", "contextMode"] as const).filter(
			(k) => input[k] !== undefined,
		);
		if (stray.length) throw new Error(`Checkpoint node "${id}" only accepts goal (got ${stray.join(", ")}).`);
		return { ...base, kind: "owner", pipe: "none", ...(goal ? { goal } : {}) };
	}

	if (hasRun) {
		const stray = (["writeScope", "files", "readOnly", "isolate", "independent", "contextMode", "goal", "title"] as const).filter(
			(k) => input[k] !== undefined,
		);
		if (stray.length) throw new Error(`Run node "${id}" only accepts run and integration (got ${stray.join(", ")}).`);
		const run = validateRunCommands(id, Array.isArray(input.run) ? input.run : []);
		return { ...base, kind: "run", pipe: "none", run, ...(input.integration ? { integration: input.integration } : {}) };
	}

	if (!goal) throw new Error(`Agent node "${id}" requires goal.`);
	if (input.integration !== undefined) throw new Error(`Agent node "${id}" cannot set integration (run nodes only).`);
	const independent = input.independent === true;
	const readOnly =
		input.readOnly === true || independent || (target ? ctx.isReadOnlyTarget?.(target) === true : false);
	const writeScope = input.writeScope ? parseWriteScopeShorthand(input.writeScope) : undefined;
	if (readOnly && writeScope?.length) {
		throw new Error(`Agent node "${id}" is read-only (readOnly / independent / reviewer target) and cannot declare writeScope.`);
	}
	if (readOnly && input.isolate === true) {
		throw new Error(`Agent node "${id}" is read-only and cannot request isolate.`);
	}
	const title = input.title?.trim() || undefined;
	const context = input.context?.trim() || undefined;
	const files = input.files?.map((f) => f.trim()).filter(Boolean);
	return {
		...base,
		kind: "agent",
		pipe: input.pipe ?? (independent ? "none" : "summary"),
		target,
		goal,
		...(title ? { title } : {}),
		...(context ? { context } : {}),
		...(files?.length ? { files } : {}),
		...(writeScope?.length ? { writeScope } : {}),
		...(readOnly ? { readOnly: true } : {}),
		...(input.isolate !== undefined ? { isolate: input.isolate } : {}),
		...(input.contextMode ? { contextMode: input.contextMode } : {}),
		...(independent ? { independent: true } : {}),
	};
}

/** Pass/fail node: run commands or read-only agent evaluations. */
export function isVerdictNode(node: Pick<GraphNodeRecord, "kind" | "readOnly"> | undefined): boolean {
	return Boolean(node && (node.kind === "run" || (node.kind === "agent" && node.readOnly === true)));
}

export function isWriteNode(node: Pick<GraphNodeRecord, "kind" | "readOnly"> | undefined): boolean {
	return Boolean(node && node.kind === "agent" && node.readOnly !== true);
}

function defaultWhen(fromNode: GraphNodeRecord | undefined): string {
	return isVerdictNode(fromNode) ? "pass" : "always";
}

/** Classify back-edges with a deterministic DFS from `owner` (then external roots) in declaration order. */
export function classifyBackEdges(nodeIds: readonly string[], edges: readonly Pick<GraphEdge, "from" | "to">[], roots: readonly string[]): boolean[] {
	const out = new Map<string, number[]>();
	edges.forEach((e, idx) => {
		const list = out.get(e.from) ?? [];
		list.push(idx);
		out.set(e.from, list);
	});
	const back = edges.map(() => false);
	const color = new Map<string, 0 | 1 | 2>();
	const visit = (start: string): void => {
		// Iterative DFS keeping an explicit stack of (node, next-edge cursor).
		const stack: Array<{ id: string; cursor: number }> = [{ id: start, cursor: 0 }];
		color.set(start, 1);
		while (stack.length > 0) {
			const top = stack[stack.length - 1]!;
			const list = out.get(top.id) ?? [];
			if (top.cursor >= list.length) {
				color.set(top.id, 2);
				stack.pop();
				continue;
			}
			const idx = list[top.cursor]!;
			top.cursor += 1;
			const to = edges[idx]!.to;
			if (to === OWNER_NODE) continue;
			const c = color.get(to) ?? 0;
			if (c === 1) {
				back[idx] = true;
			} else if (c === 0) {
				color.set(to, 1);
				stack.push({ id: to, cursor: 0 });
			}
		}
	};
	for (const r of roots) {
		if ((color.get(r) ?? 0) === 0) visit(r);
	}
	for (const id of nodeIds) {
		if ((color.get(id) ?? 0) === 0) visit(id);
	}
	return back;
}

/** Nodes on any forward path from `start` to `end` (inclusive), i.e. the body of the loop closed by `end -> start`. */
export function loopBody(wf: Pick<GraphWorkflowRecord, "edges">, start: string, end: string): Set<string> {
	const fwd = new Map<string, string[]>();
	const rev = new Map<string, string[]>();
	for (const e of wf.edges) {
		if (e.back || e.to === OWNER_NODE || e.from === OWNER_NODE) continue;
		fwd.set(e.from, [...(fwd.get(e.from) ?? []), e.to]);
		rev.set(e.to, [...(rev.get(e.to) ?? []), e.from]);
	}
	const reach = (seed: string, adj: Map<string, string[]>): Set<string> => {
		const seen = new Set<string>([seed]);
		const stack = [seed];
		while (stack.length) {
			const cur = stack.pop()!;
			for (const n of adj.get(cur) ?? []) {
				if (!seen.has(n)) {
					seen.add(n);
					stack.push(n);
				}
			}
		}
		return seen;
	};
	const down = reach(start, fwd);
	const up = reach(end, rev);
	const body = new Set<string>([start, end]);
	for (const n of down) if (up.has(n)) body.add(n);
	return body;
}

/**
 * Compile (and validate) a full graph, or merge an `add` batch into an existing graph.
 *
 * Guards: node id hygiene, kind exclusivity, unknown endpoints with "did you mean" hints, island
 * (unreachable from owner) and dead-end (cannot return to owner) rejection, bounded cycles (every
 * back-edge carries `max=N` or loops through an owner checkpoint), `max` only on loop-closing edges,
 * branch-label validity, and `git push` rejection in run commands. Throws before any state is written.
 */
export function compileWorkflowGraph(
	input: { nodes: Record<string, GraphNodeInput>; edges?: readonly GraphEdgeInput[] },
	ctx: CompileGraphContext,
): CompiledGraph {
	const existing = ctx.existing;
	const nodes: Record<string, GraphNodeRecord> = existing ? structuredClone(existing.nodes) : {};
	const nodeOrder = existing ? [...existing.nodeOrder] : [];
	const addedNodes: string[] = [];

	const entries = Object.entries(input.nodes ?? {});
	if (entries.length === 0 && !(input.edges?.length && existing)) {
		throw new Error("Workflow requires at least one node.");
	}
	for (const [rawId, def] of entries) {
		const id = validateNodeId(rawId);
		if (nodes[id]) throw new Error(`Duplicate node id "${id}".`);
		nodes[id] = compileNode(id, def, ctx);
		nodeOrder.push(id);
		addedNodes.push(id);
	}
	if (nodeOrder.length > MAX_GRAPH_NODES) {
		throw new Error(`Workflow cannot exceed ${MAX_GRAPH_NODES} nodes (got ${nodeOrder.length}).`);
	}

	// Parse explicit edges.
	const allIds = [...nodeOrder];
	const externalRefs = new Set<string>();
	const explicitParsed: ParsedEdge[] = [];
	for (const raw of input.edges ?? []) explicitParsed.push(...parseGraphEdge(raw));

	const resolveEndpoint = (id: string, role: "from" | "to", edgeLabel: string): void => {
		if (id === OWNER_NODE || nodes[id]) return;
		if (role === "from" && ctx.resolveExternalTask?.(id)) {
			externalRefs.add(id);
			return;
		}
		throw new Error(
			`Edge "${edgeLabel}" references unknown ${role === "from" ? "source" : "target"} "${id}".${suggest(id, [OWNER_NODE, ...allIds])}`,
		);
	};

	// Keep existing explicit edges (with ids/state); drop old implicit edges, they are re-inferred below.
	const keptEdges: GraphEdge[] = existing ? existing.edges.filter((e) => !e.implicit).map((e) => ({ ...e })) : [];
	let edgeSeq = existing?.edgeSeq ?? 0;
	const seenKey = new Set(keptEdges.map((e) => `${e.from}|${e.to}|${e.when}`));
	const added: GraphEdge[] = [];

	for (const p of explicitParsed) {
		const label = `${p.from} -> ${p.to}`;
		resolveEndpoint(p.from, "from", label);
		resolveEndpoint(p.to, "to", label);
		if (p.from === OWNER_NODE && p.to === OWNER_NODE) throw new Error(`Edge "${label}" connects owner to itself.`);
		const fromNode = nodes[p.from];
		let when = p.when ?? defaultWhen(fromNode);
		if (fromNode?.kind === "owner") {
			if (when !== "always" && !GRAPH_BRANCH_RE.test(when)) {
				throw new Error(`Edge "${label}": branch label "${when}" must match ${GRAPH_BRANCH_RE}.`);
			}
		} else if (when !== "always" && when !== "pass" && when !== "fail") {
			throw new Error(
				`Edge "${label}": "${when}" is not valid here; use pass | fail | always (custom branch labels only leave { owner: true } checkpoints).`,
			);
		}
		if (p.from === OWNER_NODE) when = "always";
		const key = `${p.from}|${p.to}|${when}`;
		if (seenKey.has(key)) continue;
		seenKey.add(key);
		edgeSeq += 1;
		added.push({
			id: `e${edgeSeq}`,
			from: p.from,
			to: p.to,
			when,
			...(p.max !== undefined ? { max: p.max } : {}),
			...(p.pipe ? { pipe: p.pipe } : {}),
			...(p.ref ? { ref: p.ref } : {}),
			back: false,
		});
	}
	// Forward edges added into an already-activated node are meaningless (checked after back-edge classification).
	const intoActive = new Set(
		added.filter((e) => existing?.nodes[e.to] !== undefined && existing.nodes[e.to]!.state !== "waiting").map((e) => e.id),
	);

	const explicitEdges = [...keptEdges, ...added];

	// Implicit boundary edges: no incoming -> fed by owner; no outgoing -> returns to owner.
	const hasIn = new Set(explicitEdges.map((e) => e.to));
	const hasOut = new Set(explicitEdges.map((e) => e.from));
	const implicitEdges: GraphEdge[] = [];
	const previousImplicit = new Map((existing?.edges ?? []).filter((e) => e.implicit).map((e) => [`${e.from}|${e.to}`, e]));
	const pushImplicit = (from: string, to: string): void => {
		const prev = previousImplicit.get(`${from}|${to}`);
		if (prev) {
			implicitEdges.push({ ...prev });
			return;
		}
		edgeSeq += 1;
		const edge: GraphEdge = { id: `e${edgeSeq}`, from, to, when: "always", back: false, implicit: true };
		implicitEdges.push(edge);
		added.push(edge);
	};
	const bfs = (seeds: string[], graph: Map<string, string[]>): Set<string> => {
		const seen = new Set(seeds);
		const queue = [...seeds];
		while (queue.length) {
			const cur = queue.shift()!;
			for (const n of graph.get(cur) ?? []) {
				if (!seen.has(n)) {
					seen.add(n);
					queue.push(n);
				}
			}
		}
		return seen;
	};
	const adjacency = (list: readonly GraphEdge[], reverse: boolean): Map<string, string[]> => {
		const map = new Map<string, string[]>();
		for (const e of list) {
			const [a, b] = reverse ? [e.to, e.from] : [e.from, e.to];
			map.set(a, [...(map.get(a) ?? []), b]);
		}
		return map;
	};
	const externalRoots = [...new Set(explicitEdges.filter((e) => e.from !== OWNER_NODE && !nodes[e.from]).map((e) => e.from))];
	const roots = [OWNER_NODE, ...externalRoots];

	for (const id of nodeOrder) {
		if (!hasIn.has(id)) pushImplicit(OWNER_NODE, id);
	}
	// Loop entry inference: a cycle whose only incoming edges are its own back-edges (e.g. "fix -> check",
	// "check -> fix (fail, max=2)") is entered from owner at its first declared node.
	for (;;) {
		const reach = bfs(roots, adjacency([...implicitEdges, ...explicitEdges], false));
		const firstUnreachable = nodeOrder.find((id) => !reach.has(id));
		if (!firstUnreachable) break;
		pushImplicit(OWNER_NODE, firstUnreachable);
	}
	for (const id of nodeOrder) {
		if (!hasOut.has(id)) pushImplicit(id, OWNER_NODE);
	}

	const edges = [...implicitEdges.filter((e) => e.from === OWNER_NODE), ...explicitEdges, ...implicitEdges.filter((e) => e.to === OWNER_NODE)];
	if (edges.length > MAX_GRAPH_EDGES) {
		throw new Error(`Workflow cannot exceed ${MAX_GRAPH_EDGES} edges (got ${edges.length}).`);
	}

	// Back-edge classification (DFS from owner, then external roots).
	const backFlags = classifyBackEdges(nodeOrder, edges, roots);
	edges.forEach((e, i) => {
		e.back = backFlags[i] === true;
	});

	const radj = adjacency(edges, true);

	// Dead-end check: every node can return to owner (safe-default pass returns and checkpoint "end" count as exits).
	for (const id of nodeOrder) {
		const n = nodes[id]!;
		const outs = edges.filter((e) => e.from === id);
		const hasPassExit = outs.some((e) => e.when === "always" || e.when === "pass");
		if (n.kind === "owner" || (isVerdictNode(n) && !hasPassExit)) {
			radj.set(OWNER_NODE, radj.get(OWNER_NODE) ?? []);
			radj.get(OWNER_NODE)!.push(id);
		}
	}
	const canReturn = bfs([OWNER_NODE], radj);
	const deadEnds = nodeOrder.filter((id) => !canReturn.has(id));
	if (deadEnds.length) {
		throw new Error(`Dead-end node(s): ${deadEnds.join(", ")} can never return to owner. Add an exit edge (e.g. "${deadEnds[0]} -> owner").`);
	}

	// Cycle guard and annotation placement.
	for (const e of edges) {
		const label = `${e.from} -> ${e.to}`;
		if (!e.back) {
			if (e.max !== undefined) {
				throw new Error(`Edge "${label}" has max=${e.max} but does not close a loop; put max=N on the edge that points back upstream.`);
			}
			if (intoActive.has(e.id)) {
				throw new Error(`Edge "${label}" points into node "${e.to}", which has already been activated; add a new node instead.`);
			}
			continue;
		}
		const body = loopBody({ edges }, e.to, e.from);
		const viaCheckpoint = [...body].some((id) => nodes[id]?.kind === "owner");
		if (e.max === undefined && !viaCheckpoint) {
			const path = [...body].join(" -> ");
			throw new Error(
				`Unbounded loop "${label}" (body: ${path}). Add max=N (1..${MAX_LOOP_BOUND}) to this edge, e.g. "${label} (${e.when === "always" ? "" : `${e.when}, `}max=2)", or route the loop through an { owner: true } checkpoint.`,
			);
		}
	}

	const addedIds = new Set(added.map((e) => e.id));
	return {
		nodes,
		nodeOrder,
		edges,
		edgeSeq,
		addedNodes,
		addedEdges: edges.filter((e) => addedIds.has(e.id)).map((e) => e.id),
		externalRefs: [...externalRefs],
	};
}

// ---------------------------------------------------------------------------
// Pure runtime predicates
// ---------------------------------------------------------------------------

export function isTerminalNodeState(state: GraphNodeState): boolean {
	return (
		state === "passed" ||
		state === "failed" ||
		state === "merged" ||
		state === "done" ||
		state === "skipped" ||
		state === "cancelled"
	);
}

/** Whether an edge leaving `node` matches the node's recorded outcome. */
export function edgeMatchesOutcome(edge: Pick<GraphEdge, "when">, node: Pick<GraphNodeRecord, "kind" | "verdict" | "branch">): boolean {
	if (node.kind === "owner") {
		if (node.branch === END_BRANCH) return edge.when === END_BRANCH;
		if (node.branch) return edge.when === node.branch || edge.when === "always";
		return edge.when === "always";
	}
	if (edge.when === "always") return true;
	if (edge.when === "pass") return node.verdict !== "fail";
	if (edge.when === "fail") return node.verdict === "fail";
	return false;
}

/** No node is executing (agents dispatched / run commands in flight). */
export function isWorkflowQuiescent(wf: Pick<GraphWorkflowRecord, "nodes">): boolean {
	return !Object.values(wf.nodes).some((n) => n.state === "running");
}

/** Outgoing branch labels of an owner checkpoint (excluding `always`). */
export function checkpointBranches(wf: Pick<GraphWorkflowRecord, "edges">, nodeId: string): string[] {
	return [...new Set(wf.edges.filter((e) => e.from === nodeId && e.when !== "always").map((e) => e.when))];
}
