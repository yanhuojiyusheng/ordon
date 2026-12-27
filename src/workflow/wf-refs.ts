import { isAbsolute, relative } from "node:path";
import {
	DELIVERABLE_ITEM_ID_RE,
	listContainedDeliverableItemIds,
	readContainedDeliverableBody,
	readContainedDeliverableItem,
	type DeliverableDecisionBrief,
	type DeliverableItem,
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
	/** Optional addressable deliverable fragment ID (`wf-xxx#<itemId>` or `wf-xxx/<nodeId>#<itemId>`). */
	itemId?: string;
	round?: number;
	view: WorkflowRefView;
}

function parsePositiveRound(rawRound: string, fullRef: string): { ok: true; round: number } | { ok: false; error: string } {
	const trimmed = rawRound.trim();
	const num = Number(trimmed);
	if (!trimmed || !Number.isInteger(num) || num < 1) {
		return {
			ok: false,
			error: `Invalid ref round "@${trimmed}" in "${fullRef}" (expected a positive integer like @1).`,
		};
	}
	return { ok: true, round: num };
}

/**
 * Parse a compact cross-workflow deliverable reference:
 * `"<wfId>[/<nodeId>][@<round>][#<itemId>][:<brief|risks|full>]"` (also accepts `"<wfId>[/<nodeId>]#<itemId>[@<round>][:<view>]"`).
 * Default view: `brief` (fragment refs `#<itemId>` inject the fragment's self-contained body).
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
	let itemId: string | undefined;

	const hashIdx = rest.indexOf("#");
	if (hashIdx >= 0) {
		if (rest.indexOf("#", hashIdx + 1) >= 0) {
			return { ok: false, error: `Invalid ref "${trimmed}": multiple "#" fragment separators are not allowed.` };
		}
		const leftPart = rest.slice(0, hashIdx).trim();
		let fragPart = rest.slice(hashIdx + 1).trim();
		const fragAtIdx = fragPart.lastIndexOf("@");
		if (fragAtIdx >= 0) {
			const parsedRound = parsePositiveRound(fragPart.slice(fragAtIdx + 1), trimmed);
			if (!parsedRound.ok) return parsedRound;
			round = parsedRound.round;
			fragPart = fragPart.slice(0, fragAtIdx).trim();
		}
		if (!fragPart || !DELIVERABLE_ITEM_ID_RE.test(fragPart)) {
			return {
				ok: false,
				error: `Invalid fragment id "${fragPart}" in ref "${trimmed}".`,
			};
		}
		itemId = fragPart;
		rest = leftPart;
	}

	const atIdx = rest.lastIndexOf("@");
	if (atIdx >= 0) {
		if (round !== undefined) {
			return { ok: false, error: `Invalid ref "${trimmed}": round "@<N>" may only be specified once.` };
		}
		const parsedRound = parsePositiveRound(rest.slice(atIdx + 1), trimmed);
		if (!parsedRound.ok) return parsedRound;
		round = parsedRound.round;
		rest = rest.slice(0, atIdx).trim();
	}

	let wfId = rest;
	let nodeId: string | undefined;
	const slashIdx = rest.indexOf("/");
	if (slashIdx >= 0) {
		if (rest.indexOf("/", slashIdx + 1) >= 0) {
			return { ok: false, error: `Invalid ref "${trimmed}": multiple "/" node separators are not allowed.` };
		}
		wfId = rest.slice(0, slashIdx).trim();
		nodeId = rest.slice(slashIdx + 1).trim();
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
			...(itemId ? { itemId } : {}),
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

interface ResolvedRefTarget {
	node: ResolvedRefNode;
	item?: DeliverableItem;
}

function findItemOnNode(
	node: ResolvedRefNode,
	itemId: string,
	membersDir: string,
): DeliverableItem | undefined {
	const fromDisk = readContainedDeliverableItem(membersDir, node.outputPath, itemId, REF_FULL_PER_ITEM_MAX_CHARS);
	if (fromDisk) return fromDisk;
	const fromBrief = node.deliverableBrief?.items?.find((it) => it.id === itemId);
	if (fromBrief) {
		return {
			id: fromBrief.id,
			...(fromBrief.title ? { title: fromBrief.title } : {}),
			body: fromBrief.summary,
		};
	}
	return undefined;
}

function collectAvailableItemIds(nodes: readonly ResolvedRefNode[], membersDir: string): string[] {
	const ids: string[] = [];
	const seen = new Set<string>();
	const add = (id: string): void => {
		if (!seen.has(id)) {
			seen.add(id);
			ids.push(`#${id}`);
		}
	};
	for (const node of nodes) {
		for (const item of node.deliverableBrief?.items ?? []) add(item.id);
		for (const id of listContainedDeliverableItemIds(membersDir, node.outputPath)) add(id);
	}
	return ids;
}

function resolveRefTargets(
	parsed: ParsedWorkflowRef,
	input: ResolveWorkflowRefsInput,
): { ok: true; round: number; targets: ResolvedRefTarget[] } | { ok: false; error: string } {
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
		if (parsed.itemId) {
			const item = findItemOnNode(matched, parsed.itemId, input.membersDir);
			if (!item) {
				const avail = collectAvailableItemIds([matched], input.membersDir);
				return {
					ok: false,
					error: `Ref "${parsed.raw}": fragment "#${parsed.itemId}" not found in "${parsed.wfId}/${matched.id}" round #${targetRound} (available items: ${avail.join(", ") || "none"}).`,
				};
			}
			return { ok: true, round: targetRound, targets: [{ node: matched, item }] };
		}
		return { ok: true, round: targetRound, targets: [{ node: matched }] };
	}

	if (parsed.itemId) {
		// 1) Prefer matching an addressable deliverable fragment on output nodes first, then across all nodes in the round.
		const preferredSet = new Set(preferredOutputIds);
		const outputNodes = roundNodes.filter((n) => preferredSet.has(n.id));
		const matchIn = (candidates: readonly ResolvedRefNode[]): ResolvedRefTarget[] => {
			const found: ResolvedRefTarget[] = [];
			for (const node of candidates) {
				const item = findItemOnNode(node, parsed.itemId!, input.membersDir);
				if (item) found.push({ node, item });
			}
			return found;
		};
		const outputItemMatches = matchIn(outputNodes);
		if (outputItemMatches.length === 1) {
			return { ok: true, round: targetRound, targets: outputItemMatches };
		}
		if (outputItemMatches.length > 1) {
			const disambig = outputItemMatches.map((m) => `${parsed.wfId}/${m.node.id}#${parsed.itemId}`).join(", ");
			return {
				ok: false,
				error: `Ref "${parsed.raw}": fragment "#${parsed.itemId}" exists in multiple output nodes; specify one explicitly (${disambig}).`,
			};
		}
		const allItemMatches = matchIn(roundNodes);
		if (allItemMatches.length === 1) {
			return { ok: true, round: targetRound, targets: allItemMatches };
		}
		if (allItemMatches.length > 1) {
			const disambig = allItemMatches.map((m) => `${parsed.wfId}/${m.node.id}#${parsed.itemId}`).join(", ");
			return {
				ok: false,
				error: `Ref "${parsed.raw}": fragment "#${parsed.itemId}" exists in multiple nodes; specify one explicitly (${disambig}).`,
			};
		}
		// 2) Backward compatibility: when no deliverable fragment matches `<wfId>#<slug>`, allow legacy `<wfId>#<nodeId>` lookup.
		const legacyNode = roundNodes.find((n) => n.id === parsed.itemId);
		if (legacyNode) {
			return { ok: true, round: targetRound, targets: [{ node: legacyNode }] };
		}
		const availItems = collectAvailableItemIds(roundNodes, input.membersDir);
		const availNodes = roundNodes.map((n) => n.id);
		return {
			ok: false,
			error: `Ref "${parsed.raw}": fragment "#${parsed.itemId}" not found in "${parsed.wfId}" round #${targetRound} (available items: ${availItems.join(", ") || "none"}; nodes: ${availNodes.join(", ") || "none"}).`,
		};
	}

	// Default target when nodeId and itemId are omitted: output nodes with outputs/briefs, else blocked/failed node, else last node with output.
	const preferredSet = new Set(preferredOutputIds);
	const outputMatches = roundNodes.filter(
		(n) => preferredSet.has(n.id) && (n.outputSummary || n.outputPath || n.deliverableBrief),
	);
	if (outputMatches.length > 0) return { ok: true, round: targetRound, targets: outputMatches.map((node) => ({ node })) };
	const blockedMatches = roundNodes.filter(
		(n) => n.state === "blocked" || n.state === "failed" || n.verdict === "fail",
	);
	if (blockedMatches.length > 0) return { ok: true, round: targetRound, targets: blockedMatches.map((node) => ({ node })) };
	const withOutput = roundNodes.filter((n) => n.outputSummary || n.outputPath || n.deliverableBrief);
	if (withOutput.length > 0) return { ok: true, round: targetRound, targets: [{ node: withOutput[withOutput.length - 1]! }] };
	return { ok: true, round: targetRound, targets: roundNodes.slice(-1).map((node) => ({ node })) };
}

function renderOneRefTarget(
	parsed: ParsedWorkflowRef,
	round: number,
	target: ResolvedRefTarget,
	input: ResolveWorkflowRefsInput,
): string {
	const { node, item } = target;
	const who = node.assignedMember ? input.codenameOf(node.assignedMember) : node.kind;
	const statusTag = node.verdict ?? node.state;
	const relPath = toRelativePath(input.projectRoot, node.outputPath);

	if (item) {
		const titlePart = item.title ? ` — ${redactCommandSecrets(item.title)}` : "";
		const header = `- ${parsed.wfId}/${node.id}@${round}#${item.id}${titlePart} (${who} · ${statusTag})`;
		const lines: string[] = [header];
		const safeBody = redactCommandSecrets(item.body.trim());
		if (safeBody) {
			for (const line of safeBody.split(/\r?\n/)) {
				lines.push(`  ${line}`);
			}
		}
		if (relPath) lines.push(`  deliverable: ${redactCommandSecrets(relPath)}`);
		return lines.join("\n");
	}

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
	if (brief?.items?.length) {
		const sample = brief.items
			.slice(0, 8)
			.map((it) => (it.title ? `#${it.id} (${it.title})` : `#${it.id}`))
			.join(", ");
		const extra = brief.items.length > 8 ? `, +${brief.items.length - 8} more` : "";
		lines.push(`  items: ${redactCommandSecrets(`${sample}${extra}`)}`);
	}
	if (!summary?.trim() && !brief) {
		lines.push("  (no deliverable recorded yet)");
	}
	if (relPath) lines.push(`  deliverable: ${redactCommandSecrets(relPath)}`);
	return lines.join("\n");
}

/**
 * Validate and render cross-workflow deliverable references (`refs`) into a bounded, M13-redacted
 * `[REFERENCED DELIVERABLES]` context block. Fail-closed on unknown syntax, missing workflow/node/fragment/round,
 * ambiguous fragment across multiple nodes, or out-of-scope department access.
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
	let hasExpandedBody = false;

	for (const raw of input.refs) {
		const parsedRes = parseWorkflowRef(raw);
		if (!parsedRes.ok) return parsedRes;
		const parsed = parsedRes.parsed;
		if (parsed.view === "full") hasExpandedBody = true;
		const resolved = resolveRefTargets(parsed, input);
		if (!resolved.ok) return resolved;

		for (const target of resolved.targets) {
			if (target.item) hasExpandedBody = true;
			const fragKey = target.item ? `#${target.item.id}` : "";
			const dedupKey = `${parsed.wfId}/${target.node.id}@${resolved.round}${fragKey}:${parsed.view}`;
			if (seen.has(dedupKey)) continue;
			seen.add(dedupKey);
			sections.push(renderOneRefTarget(parsed, resolved.round, target, input));
		}
	}

	if (sections.length === 0) return { ok: true };
	const fullText = `[REFERENCED DELIVERABLES]\n${sections.join("\n")}`;
	const cap = hasExpandedBody ? REF_BLOCK_FULL_MAX_CHARS : REF_BLOCK_COMPACT_MAX_CHARS;
	return {
		ok: true,
		block: fullText.length <= cap ? fullText : clipText(fullText, cap, "\n… [refs truncated]"),
	};
}
