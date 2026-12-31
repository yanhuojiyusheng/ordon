/**
 * Edge DSL parser, static validator, connected-component compiler, and graph predicates
 * for the unified workflow graph model v3.
 *
 * Strictly strip-types safe (relative value imports keep the `.ts` suffix; zero heavy dependencies).
 */

import { validateOutputSchemaDefinition } from "./output-schema.ts";
import { parseWriteScopeShorthand } from "./brief.ts";
import { containsGitPushCommand } from "./git-push-guard.ts";
import {
	FORBIDDEN_OWNER_ENDPOINT,
	GRAPH_EDGE_OUTCOMES,
	GRAPH_JOIN_ON_FAIL_MODES,
	GRAPH_NODE_ID_RE,
	GRAPH_PIPE_MODES,
	LOOP_GROUP_ID_RE,
	MAX_GRAPH_EDGES,
	MAX_GRAPH_NODES,
	MAX_LOOP_BOUND,
	MAX_RUN_COMMANDS,
	RESERVED_NODE_IDS,
	type GraphDrainingTask,
	type GraphEdge,
	type GraphEdgeInput,
	type GraphEdgeOutcome,
	type GraphJoinOnFailMode,
	type GraphJoinPolicy,
	type GraphNodeInput,
	type GraphNodeRecord,
	type GraphNodeState,
	type GraphPipeMode,
	type GraphWorkflowRecord,
} from "./graph-types.ts";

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
	failFast?: boolean;
	drain?: boolean;
	loopGroup?: string;
	/** Internal marker connecting multiple edges expanded from a single set-arrow `max=N` rule. */
	autoLoopGroupKey?: string;
	/** Internal provenance for edges synthesized by `expandAgentGates`. */
	gateShorthand?: true;
}

/**
 * Effective non-identity edge annotations, used to tell an exact duplicate declaration apart from a
 * conflicting redeclaration of the same `(from, to, when, ref)` edge. Defaults (`pipe=summary`, absent
 * boolean flags) are normalized away so `"a -> b"` and `"a -> b (pipe=summary)"` count as the same edge.
 */
function edgeAnnotationTokens(p: Pick<ParsedEdge, "max" | "pipe" | "failFast" | "drain" | "loopGroup">): string[] {
	const tokens: string[] = [];
	if (p.max !== undefined) tokens.push(`max=${p.max}`);
	if (p.pipe && p.pipe !== "summary") tokens.push(`pipe=${p.pipe}`);
	if (p.failFast === true) tokens.push("failFast");
	if (p.drain === true) tokens.push("drain");
	if (p.loopGroup) tokens.push(`group=${p.loopGroup}`);
	return tokens;
}

const PIPE_SET = new Set<string>(GRAPH_PIPE_MODES);
const OUTCOME_SET = new Set<string>(GRAPH_EDGE_OUTCOMES);

function validateLoopGroupId(raw: string, source: string): string {
	const clean = raw.trim();
	if (RESERVED_NODE_IDS.has(clean) || !LOOP_GROUP_ID_RE.test(clean)) {
		throw new Error(`Edge "${source}": group must be 1..32 chars of [A-Za-z0-9._-] (got "${raw}").`);
	}
	return clean;
}

function parseEndpoint(raw: string, source: string): { id: string; ref?: string; hasHash?: boolean } {
	const text = raw.trim();
	if (!text) throw new Error(`Edge "${source}" has an empty endpoint.`);
	const hash = text.indexOf("#");
	const slash = text.indexOf("/");
	const sep = hash >= 0 && slash >= 0 ? Math.min(hash, slash) : hash >= 0 ? hash : slash;
	if (sep < 0) return { id: text };
	const sym = text[sep]!;
	const id = text.slice(0, sep).trim();
	const ref = text.slice(sep + 1).trim();
	if (!id) throw new Error(`Edge "${source}" is missing a node id before "${sym}".`);
	if (!ref) throw new Error(`Edge "${source}" has an empty reference after "${sym}".`);
	return { id, ref, ...(sym === "#" ? { hasHash: true } : {}) };
}

function splitArrowSegments(body: string, source: string): string[] {
	const segments: string[] = [];
	let braceDepth = 0;
	let segStart = 0;
	let i = 0;
	while (i < body.length) {
		const ch = body[i]!;
		if (ch === "{") {
			if (braceDepth > 0) {
				throw new Error(`Edge "${source}": nested "{" is not allowed in endpoint groups.`);
			}
			braceDepth = 1;
			i += 1;
			continue;
		}
		if (ch === "}") {
			if (braceDepth === 0) {
				throw new Error(`Edge "${source}": unmatched "}".`);
			}
			braceDepth = 0;
			i += 1;
			continue;
		}
		if (braceDepth === 0) {
			if (ch === "-" && body[i + 1] === ">") {
				segments.push(body.slice(segStart, i).trim());
				i += 2;
				segStart = i;
				continue;
			}
			if (ch === "→") {
				segments.push(body.slice(segStart, i).trim());
				i += 1;
				segStart = i;
				continue;
			}
		}
		i += 1;
	}
	if (braceDepth !== 0) {
		throw new Error(`Edge "${source}": unmatched "{".`);
	}
	segments.push(body.slice(segStart).trim());
	return segments;
}

function parseEndpointGroup(
	rawSeg: string,
	source: string,
	forbidHashRef: boolean,
): Array<{ id: string; ref?: string }> {
	const text = rawSeg.trim();
	if (!text) throw new Error(`Edge "${source}" has an empty endpoint.`);
	if (text.startsWith("{")) {
		if (!text.endsWith("}") || text.indexOf("}") !== text.length - 1) {
			throw new Error(`Edge "${source}": malformed endpoint group "${text}" (expected "{a, b}").`);
		}
		const inner = text.slice(1, -1).trim();
		if (!inner) {
			throw new Error(`Edge "${source}" has an empty endpoint group "{}".`);
		}
		const parts = inner.split(",");
		const out: Array<{ id: string; ref?: string }> = [];
		const seen = new Set<string>();
		for (const rawPart of parts) {
			const trimmed = rawPart.trim();
			if (!trimmed) {
				throw new Error(`Edge "${source}" has an empty endpoint inside "${text}".`);
			}
			if (trimmed.includes("{") || trimmed.includes("}") || trimmed.includes("->") || trimmed.includes("→")) {
				throw new Error(`Edge "${source}": invalid endpoint "${trimmed}" inside "${text}".`);
			}
			const ep = parseEndpoint(trimmed, source);
			if (forbidHashRef && ep.hasHash) {
				throw new Error(`Edge "${source}": "#ref" is only allowed on a source endpoint.`);
			}
			const dedupeKey = `${ep.id}\0${ep.ref ?? ""}`;
			if (seen.has(dedupeKey)) {
				throw new Error(`Edge "${source}": duplicate endpoint "${trimmed}" in group "${text}".`);
			}
			seen.add(dedupeKey);
			out.push({ id: ep.id, ...(ep.ref ? { ref: ep.ref } : {}) });
		}
		return out;
	}
	if (text.includes("{") || text.includes("}")) {
		throw new Error(`Edge "${source}": malformed endpoint group "${text}" (expected "{a, b}").`);
	}
	const ep = parseEndpoint(text, source);
	if (forbidHashRef && ep.hasHash) {
		throw new Error(`Edge "${source}": "#ref" is only allowed on a source endpoint.`);
	}
	return [{ id: ep.id, ...(ep.ref ? { ref: ep.ref } : {}) }];
}

function parseAnnotation(
	raw: string,
	source: string,
): Pick<ParsedEdge, "when" | "max" | "pipe" | "failFast" | "drain" | "loopGroup"> {
	const out: Pick<ParsedEdge, "when" | "max" | "pipe" | "failFast" | "drain" | "loopGroup"> = {};
	for (const part of raw.split(",")) {
		const token = part.trim();
		if (!token) continue;
		if (token === "failFast") {
			out.failFast = true;
			continue;
		}
		if (token === "drain") {
			out.drain = true;
			continue;
		}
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
			} else if (key === "failFast") {
				if (value === "true") out.failFast = true;
				else if (value === "false") out.failFast = false;
				else {
					throw new Error(`Edge "${source}": failFast must be true or false (got "${value}").`);
				}
			} else if (key === "drain") {
				if (value === "true") out.drain = true;
				else if (value === "false") out.drain = false;
				else {
					throw new Error(`Edge "${source}": drain must be true or false (got "${value}").`);
				}
			} else if (key === "group") {
				out.loopGroup = validateLoopGroupId(value, source);
			} else {
				throw new Error(
					`Edge "${source}": unknown annotation "${key}" (use max=N, pipe=..., failFast, drain, group=..., or pass/fail/always).`,
				);
			}
			continue;
		}
		if (out.when !== undefined) {
			throw new Error(`Edge "${source}" declares two outcomes ("${out.when}" and "${token}").`);
		}
		out.when = token;
	}
	if (out.failFast === true && out.drain === true) {
		throw new Error(
			`Edge "${source}" cannot combine failFast (cancel running siblings) and drain (keep siblings running on snapshot).`,
		);
	}
	return out;
}

/**
 * Expand one edge input into concrete hops.
 *
 * - `"a -> b"`, chained `"a -> b -> c"` (also `→`)
 * - Set-arrow groups: `"a -> {b, c} -> {d, e}"`, `"{checks, revA, revB} -> fix (fail, max=2, failFast)"`
 * - `"audit#F1 -> fix"` (source slice reference)
 * - `"audit -> fix (fail, max=2, pipe=summary, failFast, group=g1)"`: the annotation applies to the final hop
 * - `{ from, to, when?, max?, pipe?, ref?, failFast?, group? | loopGroup? }`
 */
export function parseGraphEdge(input: GraphEdgeInput, autoLoopGroupKey?: string): ParsedEdge[] {
	if (typeof input !== "string") {
		const edgeLabel = `${input.from} -> ${input.to}`;
		const fromList = parseEndpointGroup(String(input.from ?? ""), edgeLabel, false);
		const toList = parseEndpointGroup(String(input.to ?? ""), edgeLabel, false);
		for (const to of toList) {
			if (to.ref) throw new Error(`Edge "${edgeLabel}": "#ref" is only allowed on the source.`);
		}
		if (input.max !== undefined && (!Number.isInteger(input.max) || input.max < 1 || input.max > MAX_LOOP_BOUND)) {
			throw new Error(`Edge "${edgeLabel}": max must be an integer 1..${MAX_LOOP_BOUND}.`);
		}
		if (input.pipe !== undefined && !PIPE_SET.has(input.pipe)) {
			throw new Error(`Edge "${edgeLabel}": pipe must be summary | full | none.`);
		}
		if (input.failFast === true && input.drain === true) {
			throw new Error(
				`Edge "${edgeLabel}" cannot combine failFast (cancel running siblings) and drain (keep siblings running on snapshot).`,
			);
		}
		const rawGroup = input.group ?? input.loopGroup;
		const loopGroup = rawGroup !== undefined ? validateLoopGroupId(String(rawGroup), edgeLabel) : undefined;
		const explicitRef = input.ref?.trim();
		const assignAuto =
			input.max !== undefined && !loopGroup && Boolean(autoLoopGroupKey) && fromList.length * toList.length > 1;
		const out: ParsedEdge[] = [];
		for (const from of fromList) {
			for (const to of toList) {
				const ref = explicitRef || from.ref;
				out.push({
					from: from.id,
					to: to.id,
					...(input.when?.trim() ? { when: input.when.trim() } : {}),
					...(input.max !== undefined ? { max: input.max } : {}),
					...(input.pipe ? { pipe: input.pipe } : {}),
					...(ref ? { ref } : {}),
					...(input.failFast === true ? { failFast: true } : {}),
					...(input.drain === true ? { drain: true } : {}),
					...(loopGroup ? { loopGroup } : {}),
					...(assignAuto ? { autoLoopGroupKey } : {}),
					...(input.gateShorthand === true ? { gateShorthand: true as const } : {}),
				});
			}
		}
		return out;
	}

	const source = input.trim();
	if (!source) throw new Error("Edge string must not be empty.");
	let body = source;
	let annotation: Pick<ParsedEdge, "when" | "max" | "pipe" | "failFast" | "drain" | "loopGroup"> = {};
	const open = source.lastIndexOf("(");
	if (open >= 0) {
		if (!source.endsWith(")")) throw new Error(`Edge "${source}": annotation must end with ")".`);
		const rawAnnot = source.slice(open + 1, -1);
		if (rawAnnot.includes("{") || rawAnnot.includes("}")) {
			throw new Error(`Edge "${source}": annotation cannot contain "{...}".`);
		}
		annotation = parseAnnotation(rawAnnot, source);
		body = source.slice(0, open).trim();
	} else if (source.includes(")")) {
		throw new Error(`Edge "${source}": unmatched ")".`);
	}

	const segments = splitArrowSegments(body, source);
	if (segments.length < 2) {
		throw new Error(
			`Edge "${source}" must connect at least two endpoints with "->", e.g. "work -> gate" or "gate -> work (fail, max=2)".`,
		);
	}
	const segGroups = segments.map((seg, idx) =>
		parseEndpointGroup(seg, source, idx === segments.length - 1),
	);
	const hops: ParsedEdge[] = [];
	for (let i = 0; i < segGroups.length - 1; i += 1) {
		const fromList = segGroups[i]!;
		const toList = segGroups[i + 1]!;
		const last = i === segGroups.length - 2;
		const assignAuto =
			last &&
			annotation.max !== undefined &&
			!annotation.loopGroup &&
			Boolean(autoLoopGroupKey) &&
			fromList.length * toList.length > 1;
		for (const from of fromList) {
			for (const to of toList) {
				hops.push({
					from: from.id,
					to: to.id,
					...(from.ref ? { ref: from.ref } : {}),
					...(last
						? {
								...(annotation.when !== undefined ? { when: annotation.when } : {}),
								...(annotation.max !== undefined ? { max: annotation.max } : {}),
								...(annotation.pipe !== undefined ? { pipe: annotation.pipe } : {}),
								...(annotation.failFast === true ? { failFast: true } : {}),
								...(annotation.drain === true ? { drain: true } : {}),
								...(annotation.loopGroup !== undefined ? { loopGroup: annotation.loopGroup } : {}),
								...(assignAuto ? { autoLoopGroupKey } : {}),
							}
						: {}),
				});
			}
		}
	}
	return hops;
}

// ---------------------------------------------------------------------------
// Static compiler & component decomposition
// ---------------------------------------------------------------------------

export interface CompileGraphContext {
	now: number;
	/** Canonical target -> read-only role (reviewer / explorer / reviewer pool). */
	isReadOnlyTarget?: (target: string) => boolean;
	/** External upstream `wfId` lookup for edge sources that are not node ids (e.g. `wf-abc -> fix`). */
	resolveExternalWf?: (wfId: string) => { readOnly?: boolean } | undefined;
}

export interface CompiledComponent {
	nodes: Record<string, GraphNodeRecord>;
	nodeOrder: string[];
	edges: GraphEdge[];
	edgeSeq: number;
	entryNodes: string[];
	outputNodes: string[];
	/** `true` when `outputNodes` were auto-inferred by the compiler rather than explicitly listed in `output`. */
	outputInferred?: boolean;
	externalRefs: string[];
	hasWriteNodes: boolean;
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

export function validateNodeId(id: string): string {
	const clean = id.trim();
	if (RESERVED_NODE_IDS.has(clean)) {
		throw new Error(
			`Invalid node id "${id}": "${clean}" is a reserved JavaScript prototype property name and cannot be used in workflow definitions.`,
		);
	}
	if (clean === FORBIDDEN_OWNER_ENDPOINT) {
		throw new Error(
			`"${FORBIDDEN_OWNER_ENDPOINT}" is forbidden in workflow definitions; workflows start at entry nodes and return to you automatically.`,
		);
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

function validateJoinPolicy(nodeId: string, raw: unknown): GraphJoinPolicy {
	if (raw === "all" || raw === "any" || raw === "settle") return raw;
	if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= MAX_GRAPH_NODES) {
		return raw;
	}
	throw new Error(
		`Node "${nodeId}": join must be "all", "any", "settle", or an integer quorum 1..${MAX_GRAPH_NODES} (got ${JSON.stringify(raw)}).`,
	);
}

const ON_FAIL_SET = new Set<string>(GRAPH_JOIN_ON_FAIL_MODES);

function compileNode(id: string, input: GraphNodeInput, ctx: CompileGraphContext): GraphNodeRecord {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		throw new Error(`Node "${id}" must be an object.`);
	}
	if ("owner" in input && (input as { owner?: unknown }).owner !== undefined) {
		throw new Error(
			`Node "${id}": { owner: true } checkpoints are removed; workflows run one-shot and return automatically. To continue after reviewing results, call create_wf({ wfId, ... }).`,
		);
	}
	if (input.cancelRest !== undefined && typeof input.cancelRest !== "boolean") {
		throw new Error(`Node "${id}": cancelRest must be a boolean.`);
	}
	if (input.cancelRest === true && input.join === undefined) {
		throw new Error(
			`Node "${id}": cancelRest requires an explicit join policy ("all", "any", or quorum integer K).`,
		);
	}
	if (input.cancelRest === true && input.join === "settle") {
		throw new Error(
			`Node "${id}": cancelRest cannot be combined with join: "settle" (settle waits for every upstream branch to finish).`,
		);
	}
	let onFailMode: GraphJoinOnFailMode | undefined;
	if (input.onFail !== undefined) {
		if (typeof input.onFail !== "string" || !ON_FAIL_SET.has(input.onFail)) {
			throw new Error(`Node "${id}": onFail must be "collect", "cancel", or "drain" (got ${JSON.stringify(input.onFail)}).`);
		}
		if (input.join === undefined) {
			throw new Error(`Node "${id}": onFail requires an explicit join policy ("all", "any", or quorum integer K).`);
		}
		if (input.cancelRest === true && input.onFail === "collect") {
			throw new Error(
				`Node "${id}": cannot combine cancelRest: true with onFail: "collect" (use onFail: "drain" to cancel on early pass while draining on early fail, or omit onFail).`,
			);
		}
		onFailMode = input.onFail as GraphJoinOnFailMode;
	}
	const joinPolicy = input.join !== undefined ? validateJoinPolicy(id, input.join) : undefined;
	const hasRun = input.run !== undefined;
	const target = input.target?.trim() || undefined;
	if (target && ["boss", "self", "me"].includes(target.toLowerCase())) {
		throw new Error(
			`Node "${id}": Target "boss" is only valid as a top-level root objective: create_wf({ target: "boss", goal }); never include "boss" inside nodes.`,
		);
	}
	const kinds = [hasRun, Boolean(target)].filter(Boolean).length;
	if (kinds > 1) {
		throw new Error(
			`Node "${id}" mixes node kinds; use gate: [...] on the Agent step for an auto max=2 check loop, or split into two nodes linked by edges: ["work -> gate", "gate -> work (fail, max=2)"].`,
		);
	}
	const base = { id, state: "waiting" as const, activations: 0, updatedAt: ctx.now };

	if (kinds === 0) {
		if (joinPolicy !== undefined) {
			const stray = ([
				"writeScope",
				"files",
				"readOnly",
				"isolate",
				"snapshotId",
				"independent",
				"contextMode",
				"context",
				"refs",
				"goal",
				"integration",
				"gate",
			] as const).filter((k) => input[k] !== undefined);
			if (stray.length) {
				throw new Error(
					`Join node "${id}" only accepts join, cancelRest, onFail, title, and pipe (got ${stray.join(", ")}); add target or run to make it an agent or command node.`,
				);
			}
			const title = input.title?.trim() || undefined;
			return {
				...base,
				kind: "join",
				pipe: input.pipe ?? "summary",
				join: joinPolicy,
				...(input.cancelRest === true ? { cancelRest: true } : {}),
				...(onFailMode ? { onFail: onFailMode } : {}),
				...(title ? { title } : {}),
			};
		}
		throw new Error(
			`Node "${id}" needs target (agent), run (commands), or join (barrier), e.g. { target: "w1", goal: "..." } or { run: ["..."] } or { join: "all" }.`,
		);
	}
	const goal = input.goal?.trim() || undefined;

	if (hasRun) {
		const stray = ([
			"writeScope",
			"files",
			"isolate",
			"independent",
			"contextMode",
			"context",
			"pipe",
			"refs",
			"goal",
			"outputSchema",
			"gate",
		] as const).filter((k) => input[k] !== undefined);
		const strayWithReadOnly = input.readOnly === false ? [...stray, "readOnly"] : stray;
		if (strayWithReadOnly.length) {
			throw new Error(
				`Run node "${id}" only accepts run, integration, snapshotId, and title (got ${strayWithReadOnly.join(", ")}); put agent fields on a separate target node and link them via edges.`,
			);
		}
		let snapshotId: string | undefined;
		if (input.snapshotId !== undefined) {
			if (typeof input.snapshotId !== "string" || !input.snapshotId.trim()) {
				throw new Error(`Run node "${id}": snapshotId must be a non-empty string.`);
			}
			snapshotId = input.snapshotId.trim();
		}
		const title = input.title?.trim() || undefined;
		const rawRun = typeof input.run === "string" ? [input.run] : Array.isArray(input.run) ? input.run : [];
		const run = validateRunCommands(id, rawRun);
		return {
			...base,
			kind: "run",
			pipe: "none",
			run,
			...(title ? { title } : {}),
			...(input.integration ? { integration: input.integration } : {}),
			...(snapshotId ? { snapshotId } : {}),
			...(joinPolicy !== undefined ? { join: joinPolicy } : {}),
			...(input.cancelRest === true ? { cancelRest: true } : {}),
			...(onFailMode ? { onFail: onFailMode } : {}),
		};
	}

	const independent = input.independent === true;
	if (independent && input.contextMode === "continue") {
		throw new Error(`Agent node "${id}": independent: true cannot be combined with contextMode: "continue".`);
	}
	if (independent && input.pipe !== undefined && input.pipe !== "none") {
		throw new Error(`Agent node "${id}": independent: true clean-room nodes require pipe="none" (got "${input.pipe}").`);
	}
	if (!goal && !independent) throw new Error(`Agent node "${id}" requires goal (unless independent: true).`);
	if (input.integration !== undefined) throw new Error(`Agent node "${id}" cannot set integration (run nodes only).`);
	const readOnly =
		input.readOnly === true || independent || (target ? ctx.isReadOnlyTarget?.(target) === true : false);
	const writeScope = input.writeScope ? parseWriteScopeShorthand(input.writeScope) : undefined;
	if (readOnly && writeScope?.length) {
		throw new Error(`Agent node "${id}" is read-only (readOnly / independent / reviewer target) and cannot declare writeScope.`);
	}
	if (readOnly && input.isolate === true) {
		throw new Error(`Agent node "${id}" is read-only and cannot request isolate.`);
	}
	let snapshotId: string | undefined;
	if (input.snapshotId !== undefined) {
		if (typeof input.snapshotId !== "string" || !input.snapshotId.trim()) {
			throw new Error(`Agent node "${id}": snapshotId must be a non-empty string.`);
		}
		snapshotId = input.snapshotId.trim();
		if (!readOnly) {
			throw new Error(
				`Agent node "${id}": snapshotId binds a read-only integration snapshot and requires a read-only target (explorer, reviewer, independent: true, or readOnly: true).`,
			);
		}
	}
	const title = input.title?.trim() || undefined;
	const context = input.context?.trim() || undefined;
	const files = input.files?.map((f) => f.trim()).filter(Boolean);
	const refs = input.refs?.map((r) => r.trim()).filter(Boolean);
	if (independent && refs?.length) {
		throw new Error(`Agent node "${id}": independent: true clean-room nodes cannot declare refs.`);
	}
	let outputSchema: Record<string, unknown> | undefined;
	if (input.outputSchema !== undefined) {
		const checked = validateOutputSchemaDefinition(input.outputSchema);
		if (!checked.ok) {
			throw new Error(`Agent node "${id}": invalid outputSchema: ${checked.error}`);
		}
		outputSchema = checked.schema;
	}
	return {
		...base,
		kind: "agent",
		pipe: input.pipe ?? (independent ? "none" : "summary"),
		target,
		...(goal ? { goal } : {}),
		...(title ? { title } : {}),
		...(context ? { context } : {}),
		...(files?.length ? { files } : {}),
		...(refs?.length ? { refs } : {}),
		...(outputSchema ? { outputSchema } : {}),
		...(writeScope?.length ? { writeScope } : {}),
		...(readOnly ? { readOnly: true } : {}),
		...(input.isolate !== undefined ? { isolate: input.isolate } : {}),
		...(snapshotId ? { snapshotId } : {}),
		...(input.contextMode ? { contextMode: input.contextMode } : {}),
		...(independent ? { independent: true } : {}),
		...(joinPolicy !== undefined ? { join: joinPolicy } : {}),
		...(input.cancelRest === true ? { cancelRest: true } : {}),
		...(onFailMode ? { onFail: onFailMode } : {}),
	};
}

/** Pass/fail node: run commands, 0-token join/quorum gates, or read-only agent evaluations. */
export function isVerdictNode(node: Pick<GraphNodeRecord, "kind" | "readOnly"> | undefined): boolean {
	return Boolean(
		node && (node.kind === "run" || node.kind === "join" || (node.kind === "agent" && node.readOnly === true)),
	);
}

/**
 * True when an agent workflow node drives conditional (`pass`/`fail`) routing or gates a multi-node/worktree workflow
 * as a read-only evaluation step, and therefore MUST deliver an explicit structured `verdict: "pass" | "fail"`.
 * Standalone single-node read-only tasks without outgoing edges or a worktree (e.g. research/investigation), and
 * pure unconditional fan-in/pipeline read-only nodes whose outgoing edges are all `(always)`, do not require a verdict.
 */
export function nodeRequiresExplicitVerdict(
	wf: Pick<GraphWorkflowRecord, "nodeOrder" | "edges" | "worktreeId">,
	node: Pick<GraphNodeRecord, "id" | "kind" | "readOnly"> | undefined,
): boolean {
	if (!node || node.kind !== "agent") return false;
	const outs = wf.edges.filter((e) => e.from === node.id);
	if (outs.some((e) => e.when === "pass" || e.when === "fail")) return true;
	if (node.readOnly === true) {
		if (outs.length > 0 && outs.every((e) => e.when === "always")) return false;
		const isStandaloneReadOnly = wf.nodeOrder.length === 1 && outs.length === 0 && !wf.worktreeId;
		return !isStandaloneReadOnly;
	}
	return false;
}

export function isWriteNode(node: Pick<GraphNodeRecord, "kind" | "readOnly"> | undefined): boolean {
	return Boolean(node && node.kind === "agent" && node.readOnly !== true);
}

function defaultWhen(fromNode: GraphNodeRecord | undefined, externalReadOnly = false): GraphEdgeOutcome {
	if (fromNode) return isVerdictNode(fromNode) ? "pass" : "always";
	return externalReadOnly ? "pass" : "always";
}

function hasUnhandledNormalExit(outs: readonly GraphEdge[]): boolean {
	return !outs.some((e) => e.when === "pass" || e.when === "always");
}

function bfsReach(seeds: readonly string[], adj: ReadonlyMap<string, readonly string[]>): Set<string> {
	const seen = new Set<string>(seeds);
	const queue = [...seeds];
	while (queue.length > 0) {
		const cur = queue.shift()!;
		for (const next of adj.get(cur) ?? []) {
			if (!seen.has(next)) {
				seen.add(next);
				queue.push(next);
			}
		}
	}
	return seen;
}

function buildAdjacency(edges: readonly Pick<GraphEdge, "from" | "to">[], reverse = false): Map<string, string[]> {
	const map = new Map<string, string[]>();
	for (const e of edges) {
		const [a, b] = reverse ? [e.to, e.from] : [e.from, e.to];
		const list = map.get(a);
		if (list) list.push(b);
		else map.set(a, [b]);
	}
	return map;
}

/** Classify back-edges with a deterministic DFS from `roots` in declaration order. */
export function classifyBackEdges(
	nodeIds: readonly string[],
	edges: readonly Pick<GraphEdge, "from" | "to">[],
	roots: readonly string[],
): boolean[] {
	const out = new Map<string, number[]>();
	edges.forEach((e, idx) => {
		const list = out.get(e.from) ?? [];
		list.push(idx);
		out.set(e.from, list);
	});
	const back = edges.map(() => false);
	const color = new Map<string, 0 | 1 | 2>();
	const visit = (start: string): void => {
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

/** Return the first cycle found in a directed graph (empty array when acyclic). */
function findDirectedCycle(nodeIds: readonly string[], edges: readonly Pick<GraphEdge, "from" | "to">[]): string[] {
	const out = buildAdjacency(edges, false);
	const color = new Map<string, 0 | 1 | 2>();
	const parent = new Map<string, string>();
	for (const start of nodeIds) {
		if ((color.get(start) ?? 0) !== 0) continue;
		const stack: Array<{ id: string; cursor: number }> = [{ id: start, cursor: 0 }];
		color.set(start, 1);
		while (stack.length > 0) {
			const top = stack[stack.length - 1]!;
			const neighbors = out.get(top.id) ?? [];
			if (top.cursor >= neighbors.length) {
				color.set(top.id, 2);
				stack.pop();
				continue;
			}
			const next = neighbors[top.cursor]!;
			top.cursor += 1;
			const c = color.get(next) ?? 0;
			if (c === 1) {
				const cycle = [next];
				let cur = top.id;
				while (cur && cur !== next) {
					cycle.push(cur);
					cur = parent.get(cur) ?? "";
				}
				cycle.push(next);
				cycle.reverse();
				return cycle;
			}
			if (c === 0) {
				parent.set(next, top.id);
				color.set(next, 1);
				stack.push({ id: next, cursor: 0 });
			}
		}
	}
	return [];
}

/** Nodes on any forward path from `start` to `end` (inclusive), i.e. the body of the loop closed by `end -> start`. */
export function loopBody(wf: Pick<GraphWorkflowRecord, "edges">, start: string, end: string): Set<string> {
	const fwd = new Map<string, string[]>();
	const rev = new Map<string, string[]>();
	for (const e of wf.edges) {
		if (e.back) continue;
		fwd.set(e.from, [...(fwd.get(e.from) ?? []), e.to]);
		rev.set(e.to, [...(rev.get(e.to) ?? []), e.from]);
	}
	const down = bfsReach([start], fwd);
	const up = bfsReach([end], rev);
	const body = new Set<string>([start, end]);
	for (const n of down) if (up.has(n)) body.add(n);
	return body;
}

/**
 * Enforce static serial-write safety inside a single connected component:
 * every pair of write nodes `(u, v)` must either be ordered in the forward DAG (`u ->* v` or `v ->* u`)
 * or mutually exclusive via opposite `pass`/`fail` guards of a common ancestor verdict node.
 * A forward order alone is not enough across a loop re-entry: a back-edge can re-activate a write
 * node inside its loop body while a downstream write outside that body is still running.
 */
function assertSerialWritesInComponent(
	nodeOrder: readonly string[],
	nodes: Readonly<Record<string, GraphNodeRecord>>,
	internalEdges: readonly GraphEdge[],
): void {
	const writeIds = nodeOrder.filter((id) => isWriteNode(nodes[id]));
	if (writeIds.length <= 1) return;

	// A write agent node with explicit `pass`/`fail` outgoing edges routes by verdict exactly like a verdict
	// node at runtime (`nodeRequiresExplicitVerdict`), so its branches are mutually exclusive guards too.
	// Keep the global `isVerdictNode` untouched so `defaultWhen` still defaults write-node edges to `always`.
	const verdictRoutedIds = new Set<string>();
	for (const e of internalEdges) {
		if (e.when === "pass" || e.when === "fail") verdictRoutedIds.add(e.from);
	}
	const actsAsVerdict = (id: string): boolean => {
		const n = nodes[id];
		if (!n) return false;
		if (isVerdictNode(n)) return true;
		return n.kind === "agent" && verdictRoutedIds.has(id);
	};

	const fwdEdges = internalEdges.filter((e) => !e.back);
	const fwdAdj = buildAdjacency(fwdEdges, false);
	const fwdIn = new Map<string, GraphEdge[]>();
	const indeg = new Map<string, number>(nodeOrder.map((id) => [id, 0]));
	for (const e of fwdEdges) {
		const list = fwdIn.get(e.to) ?? [];
		list.push(e);
		fwdIn.set(e.to, list);
		indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
	}

	// Topological sort of the forward DAG to compute sound `mustGuards` sets (every path from entry passes through these verdict outcomes).
	const rank = new Map(nodeOrder.map((id, i) => [id, i]));
	const ready = nodeOrder.filter((id) => (indeg.get(id) ?? 0) === 0);
	const topo: string[] = [];
	while (ready.length > 0) {
		ready.sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0));
		const cur = ready.shift()!;
		topo.push(cur);
		for (const next of fwdAdj.get(cur) ?? []) {
			const d = (indeg.get(next) ?? 0) - 1;
			indeg.set(next, d);
			if (d === 0) ready.push(next);
		}
	}
	for (const id of nodeOrder) if (!topo.includes(id)) topo.push(id);

	const mustGuards = new Map<string, Set<string>>();
	for (const id of topo) {
		const incoming = fwdIn.get(id) ?? [];
		if (incoming.length === 0) {
			mustGuards.set(id, new Set());
			continue;
		}
		let intersection: Set<string> | undefined;
		for (const e of incoming) {
			const srcGuards = new Set<string>(mustGuards.get(e.from) ?? []);
			if (actsAsVerdict(e.from) && (e.when === "pass" || e.when === "fail")) {
				srcGuards.add(`${e.from}:${e.when}`);
			}
			if (!intersection) {
				intersection = srcGuards;
			} else {
				for (const g of [...intersection]) {
					if (!srcGuards.has(g)) intersection.delete(g);
				}
			}
		}
		mustGuards.set(id, intersection ?? new Set());
	}

	const reachCache = new Map<string, Set<string>>();
	const reaches = (from: string, to: string): boolean => {
		let set = reachCache.get(from);
		if (!set) {
			set = bfsReach([from], fwdAdj);
			reachCache.set(from, set);
		}
		return set.has(to);
	};

	const oppositeGuard = (guard: string): string | undefined => {
		const idx = guard.lastIndexOf(":");
		if (idx < 0) return undefined;
		const node = guard.slice(0, idx);
		const verdict = guard.slice(idx + 1);
		if (verdict === "pass") return `${node}:fail`;
		if (verdict === "fail") return `${node}:pass`;
		return undefined;
	};

	const areMutuallyExclusive = (u: string, v: string): boolean => {
		const gu = mustGuards.get(u) ?? new Set<string>();
		const gv = mustGuards.get(v) ?? new Set<string>();
		for (const guard of gu) {
			const opposite = oppositeGuard(guard);
			if (opposite && gv.has(opposite)) return true;
		}
		return false;
	};

	const throwConcurrent = (u: string, v: string, loop?: { from: string; to: string }): never => {
		const loopNote = loop
			? ` Loop re-entry on "${loop.from} -> ${loop.to}" can re-activate "${u}" while "${v}" is still running.`
			: "";
		throw new Error(
			`Concurrent write nodes "${u}" and "${v}" cannot share one pipeline worktree.${loopNote} Either add an edge ("${u} -> ${v}") to serialize them on the shared worktree, place them on opposite pass/fail branches, or remove connecting edges so they become disconnected subgraphs in the same create_wf call (each gets its own independent worktree).`,
		);
	};

	for (let i = 0; i < writeIds.length; i += 1) {
		const u = writeIds[i]!;
		for (let j = i + 1; j < writeIds.length; j += 1) {
			const v = writeIds[j]!;
			if (reaches(u, v) || reaches(v, u) || areMutuallyExclusive(u, v)) continue;
			throwConcurrent(u, v);
		}
	}

	// A forward edge `u ->* v` only proves serialization on a single pass. When a back-edge
	// re-activates the loop body, a write inside the body can run again while a downstream
	// write outside the body is still in flight; only proven mutual exclusion makes that safe.
	for (const back of internalEdges) {
		if (!back.back) continue;
		const body = loopBody({ edges: [...internalEdges] }, back.to, back.from);
		const bodyWrites = writeIds.filter((id) => body.has(id));
		if (bodyWrites.length === 0) continue;
		const reentryGuard =
			actsAsVerdict(back.from) && (back.when === "pass" || back.when === "fail")
				? `${back.from}:${back.when}`
				: undefined;
		const reentryOpposite = reentryGuard ? oppositeGuard(reentryGuard) : undefined;
		for (const u of bodyWrites) {
			for (const v of writeIds) {
				if (body.has(v)) continue;
				if (!reaches(u, v) && !reaches(back.to, v)) continue;
				if (areMutuallyExclusive(u, v)) continue;
				// Re-entry happens only on the back-edge outcome; a downstream write guarded by the opposite
				// verdict outcome (e.g. `r -> v (pass)` when `r -> u (fail)` re-enters) cannot overlap.
				if (reentryOpposite && (mustGuards.get(v) ?? new Set<string>()).has(reentryOpposite)) continue;
				throwConcurrent(u, v, { from: back.from, to: back.to });
			}
		}
	}
}

type InternalCompilingEdge = GraphEdge & { autoLoopGroupKey?: string; gateShorthand?: true };

/**
 * Pick one entry node per uncovered source strongly connected component of the internal graph.
 *
 * A cycle-only component has no zero-in-degree node, so its entry must be chosen *inside* the source SCC instead of
 * taking the earliest declared node of the whole component (which could be a downstream node declared first). When the
 * source SCC carries marked loop edges (`drain` / `failFast` / shared `loopGroup` failure edges) the entry must be a
 * root that classifies every one of them as a back-edge (only back-edges honor those flags). A lone agent rework
 * marker names the loop header directly, so its target wins; shared loop groups and run-gate markers can belong to a
 * nested loop, where the declared-order head already classifies every marker as back and keeps the outer entry. In an
 * SCC without marked loop edges, if the declared-order head is a 0-token `run` gate (e.g. because JSON key sorting
 * placed `check` ahead of `repair`) that is not the source of the first declared bounded-fail edge in the SCC, the
 * compiler picks the non-`run` target of its bounded failure edge so `repair -> check; check -> repair (fail, max=2)`
 * starts at `repair` instead of prematurely running the gate. Gate shorthand expansion carries `gateShorthand`
 * provenance on its synthesized `<work>_gate` edges; when a generated gate forwards its non-fail path to the
 * declared head agent (reviewer-first shorthand), the writer is chosen as the bounded-fail target. Otherwise an SCC
 * without marked loop edges keeps its declared-order head (explicit nested loops are unaffected by provenance-free
 * structural heuristics).
 */
function sourceComponentEntryNodes(
	compNodeOrder: readonly string[],
	nodes: Readonly<Record<string, GraphNodeRecord>>,
	internalEdges: readonly InternalCompilingEdge[],
	fullAdj: ReadonlyMap<string, readonly string[]>,
	externalRefs: readonly string[],
	initialEntries: readonly string[],
): string[] {
	const orderIndex = new Map(compNodeOrder.map((id, i) => [id, i]));
	const internal = internalEdges.filter((e) => orderIndex.has(e.from) && orderIndex.has(e.to));
	const adj = buildAdjacency(internal, false);

	// Tarjan SCC over the internal graph (members sorted by declaration order keeps the result deterministic).
	const indexOf = new Map<string, number>();
	const lowLink = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: string[] = [];
	const sccOf = new Map<string, number>();
	const sccs: string[][] = [];
	let nextIndex = 0;
	const strongConnect = (v: string): void => {
		indexOf.set(v, nextIndex);
		lowLink.set(v, nextIndex);
		nextIndex += 1;
		stack.push(v);
		onStack.add(v);
		for (const w of adj.get(v) ?? []) {
			if (!indexOf.has(w)) {
				strongConnect(w);
				lowLink.set(v, Math.min(lowLink.get(v)!, lowLink.get(w)!));
			} else if (onStack.has(w)) {
				lowLink.set(v, Math.min(lowLink.get(v)!, indexOf.get(w)!));
			}
		}
		if (lowLink.get(v) !== indexOf.get(v)) return;
		const members: string[] = [];
		for (;;) {
			const w = stack.pop()!;
			onStack.delete(w);
			sccOf.set(w, sccs.length);
			members.push(w);
			if (w === v) break;
		}
		members.sort((a, b) => orderIndex.get(a)! - orderIndex.get(b)!);
		sccs.push(members);
	};
	for (const id of compNodeOrder) {
		if (!indexOf.has(id)) strongConnect(id);
	}

	const sccHasIncoming = new Set<number>();
	for (const e of internal) {
		const from = sccOf.get(e.from);
		const to = sccOf.get(e.to);
		if (from !== undefined && to !== undefined && from !== to) sccHasIncoming.add(to);
	}
	const pickRepresentative = (members: readonly string[]): string => {
		const memberSet = new Set(members);
		const inScc = internal.filter((e) => memberSet.has(e.from) && memberSet.has(e.to));
		const isMarkedLoopEdge = (e: GraphEdge): boolean =>
			e.drain === true || e.failFast === true || (e.loopGroup !== undefined && e.when === "fail");
		const marked = inScc.filter(isMarkedLoopEdge);
		if (marked.length === 0) {
			const head = members[0]!;
			const isBoundedFail = (e: GraphEdge): boolean =>
				isVerdictNode(nodes[e.from]) && e.when === "fail" && e.max !== undefined;
			const failBounded = inScc.filter(isBoundedFail);
			const pickBoundedFailTarget = (): string | undefined => {
				if (failBounded.length === 0) return undefined;
				const failQualifies = (root: string): boolean => {
					const flags = classifyBackEdges(members, inScc, [root]);
					return inScc.every((e, i) => !isBoundedFail(e) || flags[i] === true);
				};
				const targets = [...new Set(failBounded.map((e) => e.to))]
					.filter((id) => nodes[id]?.kind !== "run")
					.sort((a, b) => orderIndex.get(a)! - orderIndex.get(b)!);
				for (const target of targets) {
					if (failQualifies(target)) return target;
				}
				return undefined;
			};
			if (nodes[head]?.kind === "run") {
				const firstEdge = inScc[0];
				const explicitRunFirst =
					firstEdge !== undefined &&
					firstEdge.from === head &&
					firstEdge.when === "fail" &&
					firstEdge.max !== undefined;
				if (!explicitRunFirst) {
					const target = pickBoundedFailTarget();
					if (target) return target;
				}
			} else if (nodes[head]?.kind === "agent") {
				const generatedGateIds = new Set(
					inScc
						.filter((e) => e.gateShorthand === true && nodes[e.from]?.kind === "run")
						.map((e) => e.from),
				);
				const gateForwardsToHead = inScc.some(
					(e) => generatedGateIds.has(e.from) && e.to === head && e.when !== "fail",
				);
				const hasRunNode = members.some((id) => nodes[id]?.kind === "run");
				const headReceivesPass = inScc.some((e) => e.to === head && e.when === "pass");
				const headOwnsNestedFail =
					failBounded.some((e) => e.from === head) && failBounded.length > 1 && headReceivesPass;
				if (gateForwardsToHead || (hasRunNode && !headOwnsNestedFail)) {
					const target = pickBoundedFailTarget();
					if (target) return target;
				}
			}
			return head;
		}
		// `routeCompletion` honors `drain`/`failFast` only on edges classified `back`, so the entry must be a DFS root that
		// turns every marked loop edge of the SCC into a back-edge.
		const qualifies = (root: string): boolean => {
			const flags = classifyBackEdges(members, inScc, [root]);
			return inScc.every((e, i) => !isMarkedLoopEdge(e) || flags[i] === true);
		};
		// A single agent rework marker (`reviewA -> fix (fail, max=2, failFast)`) names the loop header directly, so its
		// target wins even when a downstream sink was declared first. Markers that are a shared loop group (fan-in from
		// parallel reviewers) or that leave a 0-token run gate (inner verification bound) may belong to a nested loop,
		// where the declared-order head already classifies every marker as back (`audit` in `audit -> fix -> check ->
		// audit`) and must keep the outer entry.
		const headCanStayOuter = marked.some((e) => e.loopGroup !== undefined || nodes[e.from]?.kind === "run");
		if (headCanStayOuter && qualifies(members[0]!)) return members[0]!;
		const targets = [...new Set(marked.map((e) => e.to))].sort((a, b) => orderIndex.get(a)! - orderIndex.get(b)!);
		for (const target of targets) {
			if (qualifies(target)) return target;
		}
		return members[0]!;
	};

	// Source SCCs have no incoming internal edges, so reaching one entry cannot cover another source SCC: a single
	// pass over the uncovered source SCCs is enough.
	const reach = bfsReach([...initialEntries, ...externalRefs], fullAdj);
	const uncoveredSourceSccs = sccs
		.filter((members, idx) => !sccHasIncoming.has(idx) && members.some((id) => !reach.has(id)))
		.sort((a, b) => orderIndex.get(a[0]!)! - orderIndex.get(b[0]!)!);
	const entries: string[] = [];
	for (const members of uncoveredSourceSccs) {
		const pick = pickRepresentative(members);
		if (!entries.includes(pick)) entries.push(pick);
	}
	return entries;
}

function compileSingleComponent(
	compNodeOrder: string[],
	allNodes: Readonly<Record<string, GraphNodeRecord>>,
	rawCompEdges: InternalCompilingEdge[],
	explicitOutput: readonly string[] | undefined,
): CompiledComponent {
	const compSet = new Set(compNodeOrder);
	const nodes: Record<string, GraphNodeRecord> = {};
	for (const id of compNodeOrder) nodes[id] = allNodes[id]!;

	// Resolve auto-assigned loop groups for set-arrow `max=N` expansions (e.g. `{a, b} -> fix (fail, max=2)` -> `g1`).
	const usedGroups = new Set<string>();
	const autoCounts = new Map<string, number>();
	for (const e of rawCompEdges) {
		if (e.loopGroup) usedGroups.add(e.loopGroup);
		if (e.autoLoopGroupKey) {
			autoCounts.set(e.autoLoopGroupKey, (autoCounts.get(e.autoLoopGroupKey) ?? 0) + 1);
		}
	}
	const resolvedAutoGroups = new Map<string, string>();
	let groupSeq = 1;
	for (const [autoKey, count] of autoCounts) {
		if (count < 2) continue;
		while (usedGroups.has(`g${groupSeq}`)) groupSeq += 1;
		const gid = `g${groupSeq}`;
		usedGroups.add(gid);
		resolvedAutoGroups.set(autoKey, gid);
		groupSeq += 1;
	}
	const compEdges: InternalCompilingEdge[] = rawCompEdges.map(({ autoLoopGroupKey, ...rest }) => {
		const autoGid = autoLoopGroupKey ? resolvedAutoGroups.get(autoLoopGroupKey) : undefined;
		const loopGroup = rest.loopGroup ?? autoGid;
		return {
			...rest,
			...(loopGroup ? { loopGroup } : {}),
		};
	});

	const internalEdges = compEdges.filter((e) => compSet.has(e.from) && compSet.has(e.to));
	const externalRefs = [...new Set(compEdges.filter((e) => !compSet.has(e.from)).map((e) => e.from))];

	// 1) Entry nodes: nodes with no incoming edges at all, plus one representative per uncovered source strongly
	//    connected component (a cycle-only component has no zero-in-degree node, so its entry is picked inside the
	//    source SCC — preferring explicit `drain`/`failFast` targets, then shared loop-group failure back-edge
	//    targets — and never from a downstream SCC declared earlier).
	const hasIn = new Set(compEdges.map((e) => e.to));
	const sourceEntries = compNodeOrder.filter((id) => !hasIn.has(id));
	const fullAdj = buildAdjacency(compEdges, false);
	const entryNodes = [
		...sourceEntries,
		...sourceComponentEntryNodes(compNodeOrder, nodes, internalEdges, fullAdj, externalRefs, sourceEntries),
	];

	// 2) Cycle validation:
	//    (a) every edge carrying `max=N` / `failFast` / `loopGroup` must actually belong to a cycle;
	//    (b) all edges sharing `loopGroup` must declare the same `max=N`;
	//    (c) removing all `max`-bounded edges must leave a DAG (so EVERY cycle is bounded!).
	const internalAdj = buildAdjacency(internalEdges, false);
	const groupMaxById = new Map<string, number>();
	for (const e of compEdges) {
		if (e.loopGroup !== undefined && e.max === undefined) {
			throw new Error(
				`Edge "${e.from} -> ${e.to}" declares group="${e.loopGroup}" without max=N; add max=1..${MAX_LOOP_BOUND}.`,
			);
		}
		if (e.failFast === true && e.drain === true) {
			throw new Error(
				`Edge "${e.from} -> ${e.to}" cannot combine failFast and drain.`,
			);
		}
		if (e.failFast === true || e.drain === true) {
			const flagName = e.drain === true ? "drain" : "failFast";
			if (!compSet.has(e.from)) {
				throw new Error(
					`Edge "${e.from} -> ${e.to}" has ${flagName} on an external input edge; ${flagName} is only valid on cycle/loop edges.`,
				);
			}
			const reachFromTo = bfsReach([e.to], internalAdj);
			if (!reachFromTo.has(e.from)) {
				throw new Error(
					`Edge "${e.from} -> ${e.to}" has ${flagName} outside a cycle; ${flagName} is only valid on cycle/loop edges.`,
				);
			}
		}
		if (e.max === undefined) continue;
		if (!compSet.has(e.from)) {
			throw new Error(`Edge "${e.from} -> ${e.to}" has max=${e.max} on an external input edge; max=N is only valid on edges inside a cycle.`);
		}
		const reachFromTo = bfsReach([e.to], internalAdj);
		if (!reachFromTo.has(e.from)) {
			throw new Error(
				`Edge "${e.from} -> ${e.to}" has max=${e.max} but is not part of any cycle (add a back-edge like "${e.to} -> ${e.from} (fail, max=2)" or remove max).`,
			);
		}
		if (e.loopGroup !== undefined) {
			const prevMax = groupMaxById.get(e.loopGroup);
			if (prevMax !== undefined && prevMax !== e.max) {
				throw new Error(
					`Loop group "${e.loopGroup}" declares conflicting max bounds (${prevMax} vs ${e.max}); all edges sharing group="${e.loopGroup}" must declare the same max=N.`,
				);
			}
			groupMaxById.set(e.loopGroup, e.max);
		}
	}
	const unboundedEdges = internalEdges.filter((e) => e.max === undefined);
	const unboundedCycle = findDirectedCycle(compNodeOrder, unboundedEdges);
	if (unboundedCycle.length > 0) {
		const path = unboundedCycle.join(" -> ");
		const lastFrom = unboundedCycle[unboundedCycle.length - 2]!;
		const lastTo = unboundedCycle[unboundedCycle.length - 1]!;
		throw new Error(
			`Unbounded cycle (${path}). Add max=N (1..${MAX_LOOP_BOUND}) to at least one edge in the cycle, e.g. "${lastFrom} -> ${lastTo} (fail, max=2)".`,
		);
	}

	// 3) Back-edge classification (DFS from entryNodes + externalRefs) & join/quorum cardinality validation.
	const backFlags = classifyBackEdges(compNodeOrder, compEdges, [...entryNodes, ...externalRefs]);
	const edges: GraphEdge[] = compEdges.map(({ gateShorthand: _gateShorthand, ...e }, i) => ({
		...e,
		back: backFlags[i] === true,
	}));
	for (const id of compNodeOrder) {
		const n = nodes[id]!;
		const fwdIn = edges.filter((e) => e.to === id && !e.back);
		if (n.kind === "join" && fwdIn.length === 0) {
			throw new Error(
				`Join node "${id}" requires at least one incoming forward edge (e.g. "{a, b} -> ${id}").`,
			);
		}
		if (typeof n.join === "number") {
			if (fwdIn.length === 0) {
				throw new Error(`Node "${id}" declares quorum join=${n.join} but has no incoming forward edges.`);
			}
			if (n.join > fwdIn.length) {
				throw new Error(
					`Node "${id}" declares quorum join=${n.join}, which exceeds its ${fwdIn.length} incoming forward edge(s) (${fwdIn.map((e) => e.from).join(", ")}).`,
				);
			}
		}
	}

	// 4) Output (normal exit) inference & validation + dead-end check.
	const outsByNode = new Map<string, GraphEdge[]>();
	for (const e of edges) {
		const list = outsByNode.get(e.from) ?? [];
		list.push(e);
		outsByNode.set(e.from, list);
	}
	let outputNodes: string[];
	if (explicitOutput && explicitOutput.length > 0) {
		for (const outId of explicitOutput) {
			const outs = outsByNode.get(outId) ?? [];
			if (!hasUnhandledNormalExit(outs)) {
				const normalEdge = outs.find((e) => e.when === "always" || e.when === "pass");
				throw new Error(
					`Output node "${outId}" already forwards its normal outcome to "${normalEdge?.to ?? "?"}"; remove that outgoing edge or specify the actual exit node in output.`,
				);
			}
		}
		outputNodes = [...explicitOutput];
	} else {
		outputNodes = compNodeOrder.filter((id) => hasUnhandledNormalExit(outsByNode.get(id) ?? []));
	}
	if (outputNodes.length === 0) {
		throw new Error(
			`Pipeline (${compNodeOrder.join(", ")}) has no exit node that can return to you. Give a verdict/review node an unhandled pass exit, drop a cycle edge, or specify output explicitly.`,
		);
	}

	const revInternal = buildAdjacency(
		edges.filter((e) => compSet.has(e.from) && compSet.has(e.to)),
		true,
	);
	const canReachExit = bfsReach(outputNodes, revInternal);
	const deadEnds = compNodeOrder.filter((id) => !canReachExit.has(id));
	if (deadEnds.length > 0) {
		throw new Error(
			`Dead-end node(s): ${deadEnds.join(", ")} can never reach an exit node (${outputNodes.join(", ")}).`,
		);
	}

	// 5) Static serial-write enforcement within this connected component.
	assertSerialWritesInComponent(
		compNodeOrder,
		nodes,
		edges.filter((e) => compSet.has(e.from) && compSet.has(e.to)),
	);

	return {
		nodes,
		nodeOrder: compNodeOrder,
		edges,
		edgeSeq: edges.length,
		entryNodes,
		outputNodes,
		outputInferred: !(explicitOutput && explicitOutput.length > 0),
		externalRefs,
		hasWriteNodes: compNodeOrder.some((id) => isWriteNode(nodes[id])),
	};
}

/**
 * Compile, validate, and split a `nodes + edges` definition into independent connected components.
 * Each returned component becomes its own one-shot `wf-*` pipeline returning immediately on completion.
 */
export function compileWorkflowComponents(
	input: {
		nodes: Record<string, GraphNodeInput>;
		edges?: GraphEdgeInput | readonly GraphEdgeInput[];
		output?: readonly string[];
	},
	ctx: CompileGraphContext,
): CompiledComponent[] {
	const entries = Object.entries(input.nodes ?? {});
	if (entries.length === 0) {
		throw new Error("Workflow requires at least one node.");
	}
	const nodes: Record<string, GraphNodeRecord> = Object.create(null);
	const nodeOrder: string[] = [];
	for (const [rawId, def] of entries) {
		const id = validateNodeId(rawId);
		if (nodes[id]) throw new Error(`Duplicate node id "${id}".`);
		nodes[id] = compileNode(id, def, ctx);
		nodeOrder.push(id);
	}
	if (nodeOrder.length > MAX_GRAPH_NODES) {
		throw new Error(`Workflow cannot exceed ${MAX_GRAPH_NODES} nodes (got ${nodeOrder.length}).`);
	}

	const explicitOutput = input.output ? [...new Set(input.output.map((s) => s.trim()).filter(Boolean))] : undefined;
	if (explicitOutput) {
		for (const outId of explicitOutput) {
			if (outId === FORBIDDEN_OWNER_ENDPOINT) {
				throw new Error(`"${FORBIDDEN_OWNER_ENDPOINT}" cannot appear in output; list actual node id(s).`);
			}
			validateNodeId(outId);
			if (!nodes[outId]) {
				throw new Error(`Unknown output node "${outId}".${suggest(outId, nodeOrder)}`);
			}
		}
	}

	// Parse and validate all explicit edges.
	const rawEdges: readonly GraphEdgeInput[] =
		input.edges === undefined ? [] : Array.isArray(input.edges) ? input.edges : [input.edges as GraphEdgeInput];
	const parsed: ParsedEdge[] = [];
	rawEdges.forEach((raw, ruleIdx) => {
		parsed.push(...parseGraphEdge(raw, `auto_${ruleIdx}`));
	});
	if (parsed.length > MAX_GRAPH_EDGES) {
		throw new Error(`Workflow cannot exceed ${MAX_GRAPH_EDGES} edges (got ${parsed.length}).`);
	}

	// Edge identity is (from, to, when, ref): `ref` selects a node inside an external upstream workflow, so
	// `wf-a#scan -> fix` and `wf-a#tests -> fix` are two distinct edges that must both be preserved.
	// Repeating the exact same edge is idempotent; repeating it with conflicting annotations is an error.
	const seenByKey = new Map<string, string>();
	const allEdges: InternalCompilingEdge[] = [];
	let seq = 0;

	for (const p of parsed) {
		const label = `${p.from} -> ${p.to}`;
		if (p.from === FORBIDDEN_OWNER_ENDPOINT || p.to === FORBIDDEN_OWNER_ENDPOINT) {
			throw new Error(
				`Edge "${label}": "${FORBIDDEN_OWNER_ENDPOINT}" is forbidden in edges — workflows start at entry nodes and return automatically at exit nodes.`,
			);
		}
		const fromId = validateNodeId(p.from);
		const toId = validateNodeId(p.to);
		if (!nodes[toId]) {
			const terminalHint =
				toId === "return" || toId === "done" || toId === "end"
					? ' Exit nodes return automatically to the workflow owner — omit edges to "return"/"done".'
					: "";
			throw new Error(`Edge "${label}" references unknown target "${toId}".${suggest(toId, nodeOrder)}${terminalHint}`);
		}
		const fromNode = nodes[fromId];
		const externalSource = fromNode ? undefined : ctx.resolveExternalWf?.(fromId);
		if (!fromNode && !externalSource) {
			throw new Error(`Edge "${label}" references unknown source "${fromId}".${suggest(fromId, nodeOrder)}`);
		}
		const whenRaw = p.when ?? defaultWhen(fromNode, externalSource?.readOnly === true);
		if (!OUTCOME_SET.has(whenRaw)) {
			throw new Error(`Edge "${label}": "${whenRaw}" is not valid; use always | pass | fail.`);
		}
		const when = whenRaw as GraphEdgeOutcome;
		const key = `${fromId}\0${toId}\0${when}\0${p.ref ?? ""}`;
		const annotationSig = edgeAnnotationTokens(p).join(", ");
		const prevAnnotationSig = seenByKey.get(key);
		if (prevAnnotationSig !== undefined) {
			if (prevAnnotationSig === annotationSig) continue;
			const refSuffix = p.ref ? `#${p.ref}` : "";
			throw new Error(
				`Edge "${fromId}${refSuffix} -> ${toId}" (${when}) is declared more than once with conflicting annotations (${prevAnnotationSig || "none"} vs ${annotationSig || "none"}); merge them into one edge or remove the duplicate.`,
			);
		}
		seenByKey.set(key, annotationSig);
		seq += 1;
		allEdges.push({
			id: `e${seq}`,
			from: fromId,
			to: toId,
			when,
			...(p.when === undefined ? { whenInferred: true } : {}),
			...(p.max !== undefined ? { max: p.max } : {}),
			...(p.pipe ? { pipe: p.pipe } : {}),
			...(p.ref ? { ref: p.ref } : {}),
			...(p.failFast === true ? { failFast: true } : {}),
			...(p.drain === true ? { drain: true } : {}),
			...(p.loopGroup ? { loopGroup: p.loopGroup } : {}),
			...(p.autoLoopGroupKey ? { autoLoopGroupKey: p.autoLoopGroupKey } : {}),
			...(p.gateShorthand === true ? { gateShorthand: true as const } : {}),
			back: false,
		});
	}

	// Partition into undirected connected components over internal edges (preserving declaration order).
	const undirected = new Map<string, string[]>();
	for (const id of nodeOrder) undirected.set(id, []);
	for (const e of allEdges) {
		if (nodes[e.from] && nodes[e.to]) {
			undirected.get(e.from)!.push(e.to);
			undirected.get(e.to)!.push(e.from);
		}
	}
	const visited = new Set<string>();
	const components: CompiledComponent[] = [];
	const orderIndex = new Map(nodeOrder.map((id, i) => [id, i]));

	for (const start of nodeOrder) {
		if (visited.has(start)) continue;
		const comp = bfsReach([start], undirected);
		for (const id of comp) visited.add(id);
		const compOrder = [...comp].sort((a, b) => (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0));
		const compEdges = allEdges
			.filter((e) => comp.has(e.to) && (comp.has(e.from) || !nodes[e.from]))
			.map((e, idx) => ({ ...e, id: `e${idx + 1}` }));
		let compOutput: string[] | undefined;
		if (explicitOutput) {
			compOutput = explicitOutput.filter((id) => comp.has(id));
			if (compOutput.length === 0) {
				throw new Error(
					`output does not specify an exit node for disconnected pipeline component (${compOrder.join(", ")}). Include an output node for every component or omit output to infer exits automatically.`,
				);
			}
		}
		components.push(compileSingleComponent(compOrder, nodes, compEdges, compOutput));
	}

	return components;
}

/**
 * Convenience wrapper compiling a single connected workflow graph (throws if input splits into >1 component).
 */
export function compileWorkflowGraph(
	input: {
		nodes: Record<string, GraphNodeInput>;
		edges?: GraphEdgeInput | readonly GraphEdgeInput[];
		output?: readonly string[];
	},
	ctx: CompileGraphContext,
): CompiledComponent {
	const components = compileWorkflowComponents(input, ctx);
	if (components.length !== 1) {
		throw new Error(
			`Expected a single connected workflow component, got ${components.length} disconnected components (${components.map((c) => c.nodeOrder.join("+")).join(", ")}).`,
		);
	}
	return components[0]!;
}

// ---------------------------------------------------------------------------
// Pure runtime predicates
// ---------------------------------------------------------------------------

export function isTerminalNodeState(state: GraphNodeState): boolean {
	return (
		state === "passed" ||
		state === "failed" ||
		state === "done" ||
		state === "skipped" ||
		state === "cancelled"
	);
}

/** Whether an edge leaving `node` matches the node's recorded outcome. */
export function edgeMatchesOutcome(
	edge: Pick<GraphEdge, "when">,
	node: Pick<GraphNodeRecord, "kind" | "verdict">,
): boolean {
	if (edge.when === "always") return true;
	if (edge.when === "pass") return node.verdict === "pass";
	if (edge.when === "fail") return node.verdict === "fail";
	return false;
}

/** No node is executing (agents dispatched / run commands in flight / detached snapshot-draining tasks running). */
export function isWorkflowQuiescent(
	wf: Pick<GraphWorkflowRecord, "nodes"> & { drainingTasks?: readonly GraphDrainingTask[] },
): boolean {
	if (wf.drainingTasks && wf.drainingTasks.length > 0) return false;
	return !Object.values(wf.nodes).some((n) => n.state === "running");
}

/** True when `wf` configures `drain` loop re-entry or `onFail: "drain"` join gates, requiring pinned `@cN` read-only snapshots. */
export function workflowUsesDrainSnapshots(wf: Pick<GraphWorkflowRecord, "nodes" | "edges">): boolean {
	if (wf.edges.some((e) => e.drain === true)) return true;
	return Object.values(wf.nodes).some((n) => n.onFail === "drain");
}

