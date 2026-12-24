import { isAbsolute, relative } from "node:path";
import {
	readContainedDeliverableBody,
	type DeliverableDecisionBrief,
} from "./deliverable.ts";
import {
	GRAPH_NODE_ID_RE,
	MAX_WORKFLOW_REFS,
	type GraphNodeRecord,
	type GraphRoundNodeSummary,
	type GraphWorkflowHistoryRecord,
	type GraphWorkflowRecord,
} from "./graph-model.ts";
import { clipText, redactCommandSecrets } from "./report.ts";

export { MAX_WORKFLOW_REFS };
export const WORKFLOW_REF_VIEWS = ["brief", "risks", "full"] as const;
export type WorkflowRefView = (typeof WORKFLOW_REF_VIEWS)[number];

const VIEW_SET = new Set<string>(WORKFLOW_REF_VIEWS);
const REF_BRIEF_SUMMARY_MAX_CHARS = 220;
const REF_BRIEF_RISK_MAX_CHARS = 120;
const REF_BRIEF_MAX_RISKS = 4;
const REF_FULL_PER_ITEM_MAX_CHARS = 3_000;
const REF_BLOCK_COMPACT_MAX_CHARS = 4_000;
const REF_BLOCK_FULL_MAX_CHARS = 8_000;

export interface ParsedWorkflowRef {
	raw: string;
	wfId: string;
	nodeId?: string;
	round?: number;
	view: WorkflowRefView;
}

/**
 * Parse a compact cross-workflow deliverable reference:
 * `"<wfId>[/<nodeId> | #<nodeId>][@<round>][:<brief|risks|full>]"` (default view: `brief`).
 */
export function parseWorkflowRef(raw: string): { ok: true; parsed: ParsedWorkflowRef } | { ok: false; error: string } {
	const trimmed = raw.trim();
	if (!trimmed) return { ok: false, error: "Workflow ref must be a non-empty string." };

	let rest = trimmed;
	let view: WorkflowRefView = "brief";
	const colonIdx = rest.lastIndexOf(":");
	if (colonIdx >= 0) {
		const rawView = rest.slice(colonIdx + 1).trim().toLowerCase();
		if (!VIEW_SET.has(rawView)) {
			return {
				ok: false,
				error: `Invalid ref view ":${rawView}" in "${trimmed}" (expected :brief, :risks, or :full).`,
			};
		}
		view = rawView as WorkflowRefView;
		rest = rest.slice(0, colonIdx).trim();
	}

	let round: number | undefined;
	const atIdx = rest.lastIndexOf("@");
	if (atIdx >= 0) {
		const rawRound = rest.slice(atIdx + 1).trim();
		const num = Number(rawRound);
		if (!rawRound || !Number.isInteger(num) || num < 1) {
			return {
				ok: false,
				error: `Invalid ref round "@${rawRound}" in "${trimmed}" (expected a positive integer like @1).`,
			};
		}
		round = num;
		rest = rest.slice(0, atIdx).trim();
	}

	let wfId = rest;
	let nodeId: string | undefined;
	const slashIdx = rest.indexOf("/");
	const hashIdx = rest.indexOf("#");
	const sepIdx =
		slashIdx >= 0 && hashIdx >= 0 ? Math.min(slashIdx, hashIdx) : slashIdx >= 0 ? slashIdx : hashIdx;
	if (sepIdx >= 0) {
		wfId = rest.slice(0, sepIdx).trim();
		nodeId = rest.slice(sepIdx + 1).trim();
		if (!nodeId || !GRAPH_NODE_ID_RE.test(nodeId)) {
			return {
				ok: false,
				error: `Invalid node id "${nodeId}" in ref "${trimmed}".`,
			};
		}
	}

	if (!wfId || !GRAPH_NODE_ID_RE.test(wfId)) {
		return {
			ok: false,
			error: `Invalid workflow id "${wfId}" in ref "${trimmed}".`,
		};
	}

	return {
		ok: true,
		parsed: {
			raw: trimmed,
			wfId,
			...(nodeId ? { nodeId } : {}),
			...(round !== undefined ? { round } : {}),
			view,
		},
	};
}

interface ResolvedRefNode {
	id: string;
	kind: string;
	state: string;
	assignedMember?: string;
	verdict?: "pass" | "fail";
	outputSummary?: string;
	outputPath?: string;
	deliverableBrief?: DeliverableDecisionBrief;
}

function toRelativePath(projectRoot: string, rawPath: string | undefined): string | undefined {
	if (!rawPath?.trim()) return undefined;
	const rel = relative(projectRoot, rawPath);
	return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : rawPath;
}

function fromLiveNode(n: GraphNodeRecord): ResolvedRefNode {
	return {
		id: n.id,
		kind: n.kind,
		state: n.state,
		...(n.assignedMember ? { assignedMember: n.assignedMember } : {}),
		...(n.verdict ? { verdict: n.verdict } : {}),
		...(n.outputSummary ? { outputSummary: n.outputSummary } : {}),
		...(n.outputPath ? { outputPath: n.outputPath } : {}),
		...(n.deliverableBrief ? { deliverableBrief: n.deliverableBrief } : {}),
	};
}

function fromSummaryNode(n: GraphRoundNodeSummary): ResolvedRefNode {
	return {
		id: n.id,
		kind: n.kind,
		state: n.state,
		...(n.assignedMember ? { assignedMember: n.assignedMember } : {}),
		...(n.verdict ? { verdict: n.verdict } : {}),
		...(n.outputSummary ? { outputSummary: n.outputSummary } : {}),
		...(n.outputPath ? { outputPath: n.outputPath } : {}),
		...(n.deliverableBrief ? { deliverableBrief: n.deliverableBrief } : {}),
	};
}

export interface ResolveWorkflowRefsInput {
	refs: readonly string[];
	liveWorkflows: Readonly<Record<string, GraphWorkflowRecord>>;
	wfHistoryMap: ReadonlyMap<string, GraphWorkflowHistoryRecord>;
	canViewLiveWorkflow: (wf: GraphWorkflowRecord) => boolean;
	canViewArchivedWorkflow: (wf: GraphWorkflowHistoryRecord) => boolean;
	codenameOf: (member: string) => string;
	projectRoot: string;
	membersDir: string;
}

function resolveRefTargets(
	parsed: ParsedWorkflowRef,
	input: ResolveWorkflowRefsInput,
): { ok: true; round: number; nodes: ResolvedRefNode[] } | { ok: false; error: string } {
	const liveWf = Object.hasOwn(input.liveWorkflows, parsed.wfId) ? input.liveWorkflows[parsed.wfId] : undefined;
	const histWf = liveWf ? undefined : input.wfHistoryMap.get(parsed.wfId);
	if (!liveWf && !histWf) {
		return { ok: false, error: `Ref "${parsed.raw}": workflow "${parsed.wfId}" not found.` };
	}
	const visible = liveWf ? input.canViewLiveWorkflow(liveWf) : input.canViewArchivedWorkflow(histWf!);
	if (!visible) {
		return {
			ok: false,
			error: `Ref "${parsed.raw}": workflow "${parsed.wfId}" is outside your visible department scope.`,
		};
	}

	const maxRound = liveWf ? liveWf.round : histWf!.round;
	const targetRound = parsed.round ?? maxRound;
	if (targetRound > maxRound) {
		return {
			ok: false,
			error: `Ref "${parsed.raw}": round @${targetRound} does not exist on "${parsed.wfId}" (latest round is #${maxRound}).`,
		};
	}

	let roundNodes: ResolvedRefNode[] = [];
	let preferredOutputIds: string[] = [];

	if (liveWf && targetRound === liveWf.round) {
		roundNodes = liveWf.nodeOrder
			.map((id) => (Object.hasOwn(liveWf.nodes, id) ? liveWf.nodes[id] : undefined))
			.filter((n): n is GraphNodeRecord => Boolean(n))
			.map(fromLiveNode);
		preferredOutputIds = [...liveWf.outputNodes];
	} else if (histWf && targetRound === histWf.round) {
		roundNodes = histWf.nodeSummary.map(fromSummaryNode);
		preferredOutputIds = histWf.topology?.outputNodes ? [...histWf.topology.outputNodes] : [];
	} else {
		const roundsHistory = liveWf?.roundsHistory ?? histWf?.roundsHistory ?? [];
		const archivedRound = roundsHistory.find((r) => r.round === targetRound);
		if (!archivedRound) {
			return {
				ok: false,
				error: `Ref "${parsed.raw}": round @${targetRound} history is not retained on "${parsed.wfId}".`,
			};
		}
		roundNodes = archivedRound.nodeSummary.map(fromSummaryNode);
		preferredOutputIds = liveWf ? [...liveWf.outputNodes] : histWf?.topology?.outputNodes ? [...histWf.topology.outputNodes] : [];
	}

	if (parsed.nodeId) {
		const matched = roundNodes.find((n) => n.id === parsed.nodeId);
		if (!matched) {
			return {
				ok: false,
				error: `Ref "${parsed.raw}": node "${parsed.nodeId}" not found in "${parsed.wfId}" round #${targetRound} (available: ${roundNodes.map((n) => n.id).join(", ") || "none"}).`,
			};
		}
		return { ok: true, round: targetRound, nodes: [matched] };
	}

	// Default target when nodeId is omitted: output nodes with outputs/briefs, else blocked/failed node, else last node with output.
	const preferredSet = new Set(preferredOutputIds);
	const outputMatches = roundNodes.filter(
		(n) => preferredSet.has(n.id) && (n.outputSummary || n.outputPath || n.deliverableBrief),
	);
	if (outputMatches.length > 0) return { ok: true, round: targetRound, nodes: outputMatches };
	const blockedMatches = roundNodes.filter(
		(n) => n.state === "blocked" || n.state === "failed" || n.verdict === "fail",
	);
	if (blockedMatches.length > 0) return { ok: true, round: targetRound, nodes: blockedMatches };
	const withOutput = roundNodes.filter((n) => n.outputSummary || n.outputPath || n.deliverableBrief);
	if (withOutput.length > 0) return { ok: true, round: targetRound, nodes: [withOutput[withOutput.length - 1]!] };
	return { ok: true, round: targetRound, nodes: roundNodes.slice(-1) };
}

function renderOneRefNode(
	parsed: ParsedWorkflowRef,
	round: number,
	node: ResolvedRefNode,
	input: ResolveWorkflowRefsInput,
): string {
	const who = node.assignedMember ? input.codenameOf(node.assignedMember) : node.kind;
	const statusTag = node.verdict ?? node.state;
	const relPath = toRelativePath(input.projectRoot, node.outputPath);
	const header = `- ${parsed.wfId}/${node.id}@${round} (${who} · ${statusTag} · ${parsed.view})`;
	const lines: string[] = [header];

	if (parsed.view === "risks") {
		const risks = node.deliverableBrief?.risks ?? [];
		if (risks.length > 0) {
			for (const risk of risks.slice(0, REF_BRIEF_MAX_RISKS)) {
				lines.push(`  • ${clipText(redactCommandSecrets(risk.replace(/\s+/g, " ").trim()), REF_BRIEF_RISK_MAX_CHARS, "…")}`);
			}
			if (risks.length > REF_BRIEF_MAX_RISKS) {
				lines.push(`  • … +${risks.length - REF_BRIEF_MAX_RISKS} more risk(s)`);
			}
		} else {
			lines.push("  (no residual risks reported)");
		}
		if (relPath) lines.push(`  deliverable: ${redactCommandSecrets(relPath)}`);
		return lines.join("\n");
	}

	if (parsed.view === "full") {
		const body = readContainedDeliverableBody(input.membersDir, node.outputPath, REF_FULL_PER_ITEM_MAX_CHARS);
		if (body) {
			lines.push(body);
		} else if (node.deliverableBrief?.summary || node.outputSummary) {
			const fallback = node.deliverableBrief?.summary ?? node.outputSummary ?? "";
			lines.push(`  summary: ${clipText(redactCommandSecrets(fallback), REF_BRIEF_SUMMARY_MAX_CHARS, "…")}`);
		} else {
			lines.push("  (no deliverable recorded yet)");
		}
		if (relPath) lines.push(`  deliverable: ${redactCommandSecrets(relPath)}`);
		return lines.join("\n");
	}

	// Default: `brief`
	const brief = node.deliverableBrief;
	const summary = brief?.summary ?? node.outputSummary;
	if (summary?.trim()) {
		lines.push(`  summary: ${clipText(redactCommandSecrets(summary.replace(/\s+/g, " ").trim()), REF_BRIEF_SUMMARY_MAX_CHARS, "…")}`);
	}
	if (brief?.rootCause?.trim()) {
		lines.push(`  rootCause: ${clipText(redactCommandSecrets(brief.rootCause.replace(/\s+/g, " ").trim()), 160, "…")}`);
	}
	if (brief?.verification?.length) {
		const verText = brief.verification
			.slice(0, 4)
			.map((v) => `${v.name}=${v.result}`)
			.join(", ");
		lines.push(`  verification: ${redactCommandSecrets(verText)}`);
	}
	if (brief?.risks?.length) {
		lines.push("  risks:");
		for (const risk of brief.risks.slice(0, REF_BRIEF_MAX_RISKS)) {
			lines.push(`    • ${clipText(redactCommandSecrets(risk.replace(/\s+/g, " ").trim()), REF_BRIEF_RISK_MAX_CHARS, "…")}`);
		}
		if (brief.risks.length > REF_BRIEF_MAX_RISKS) {
			lines.push(`    • … +${brief.risks.length - REF_BRIEF_MAX_RISKS} more risk(s)`);
		}
	}
	if (!summary?.trim() && !brief) {
		lines.push("  (no deliverable recorded yet)");
	}
	if (relPath) lines.push(`  deliverable: ${redactCommandSecrets(relPath)}`);
	return lines.join("\n");
}

/**
 * Validate and render cross-workflow deliverable references (`refs`) into a bounded, M13-redacted
 * `[REFERENCED DELIVERABLES]` context block. Fail-closed on unknown syntax, missing workflow/node/round,
 * or out-of-scope department access.
 */
export function resolveWorkflowRefsBlock(
	input: ResolveWorkflowRefsInput,
): { ok: true; block?: string } | { ok: false; error: string } {
	if (input.refs.length === 0) return { ok: true };
	if (input.refs.length > MAX_WORKFLOW_REFS) {
		return {
			ok: false,
			error: `Too many refs (${input.refs.length}); at most ${MAX_WORKFLOW_REFS} refs per node are allowed.`,
		};
	}

	const sections: string[] = [];
	const seen = new Set<string>();
	let hasFull = false;

	for (const raw of input.refs) {
		const parsedRes = parseWorkflowRef(raw);
		if (!parsedRes.ok) return parsedRes;
		const parsed = parsedRes.parsed;
		if (parsed.view === "full") hasFull = true;
		const resolved = resolveRefTargets(parsed, input);
		if (!resolved.ok) return resolved;

		for (const node of resolved.nodes) {
			const dedupKey = `${parsed.wfId}/${node.id}@${resolved.round}:${parsed.view}`;
			if (seen.has(dedupKey)) continue;
			seen.add(dedupKey);
			sections.push(renderOneRefNode(parsed, resolved.round, node, input));
		}
	}

	if (sections.length === 0) return { ok: true };
	const fullText = `[REFERENCED DELIVERABLES]\n${sections.join("\n")}`;
	const cap = hasFull ? REF_BLOCK_FULL_MAX_CHARS : REF_BLOCK_COMPACT_MAX_CHARS;
	return {
		ok: true,
		block: fullText.length <= cap ? fullText : clipText(fullText, cap, "\n… [refs truncated]"),
	};
}
