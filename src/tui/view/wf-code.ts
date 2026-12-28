/**
 * Syntax-highlighted `create_wf` code view (`c` toggle inside `[5] Workflows` and Global Overview).
 *
 * Renders the M13-redacted `create_wf`-compatible definition (`name`, `nodes`, `edges`, `output`) with
 * live/archived inline status annotations (`// Min · ● running 06:45`, `// ↺ 0/3`, `// ✓ fired`) so users
 * can inspect the exact topology composition as readable code and switch seamlessly back to the graph.
 */

import { sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";
import type { GetWfDefinitionNode, GetWfDefinitionPayload } from "../../workflow/wf-snapshot.js";
import type { Canvas, CellStyle } from "./canvas.js";
import type { ViewPalette } from "./palette.js";
import { type StewardLanguage, fill, pickLang, TXT } from "./text.js";
import type { Rect, ViewWfEdge, ViewWfNode, ViewWorkflow } from "./types.js";
import { wfClock, wfNodeVisual, wfStateWord } from "./wf-draw.js";
import { wfStateIcon } from "./wf-layout.js";

type Segment = [text: string, style: CellStyle];

export interface WfCodeLine {
	/** Source line number (undefined on wrapped continuation rows). */
	lineNo?: number;
	/** Accent marker when this line opens the currently selected workflow node. */
	selected?: boolean;
	segs: Segment[];
}

export interface WfCodeOpts {
	palette: ViewPalette;
	lang: StewardLanguage;
	now: number;
	selectedNodeId?: string;
}

function fallbackEdgeDsl(edge: ViewWfEdge): string {
	const fromPart = edge.ref ? `${edge.from}#${edge.ref}` : edge.from;
	const mods: string[] = [];
	if (edge.when !== "always" || edge.max !== undefined) mods.push(edge.when);
	if (edge.max !== undefined) mods.push(`max=${edge.max}`);
	return mods.length > 0 ? `${fromPart} -> ${edge.to} (${mods.join(", ")})` : `${fromPart} -> ${edge.to}`;
}

/** Build a fallback `create_wf` definition when a synthetic `ViewWorkflow` fixture omits `.definition`. */
export function resolveWorkflowCodeDefinition(wf: ViewWorkflow): GetWfDefinitionPayload {
	if (wf.definition) return wf.definition;
	const nodes: Record<string, GetWfDefinitionNode> = {};
	for (const n of wf.nodes) {
		if (n.kind === "external") continue;
		if (n.kind === "join") {
			nodes[n.id] = {
				join: n.join ?? "all",
				...(n.cancelRest ? { cancelRest: true } : {}),
				...(n.onFail ? { onFail: n.onFail } : {}),
				...(n.title ? { title: n.title } : {}),
			};
			continue;
		}
		if (n.kind === "run") {
			nodes[n.id] = {
				run: n.run?.length ? [...n.run] : [n.label.replace(/^\$\s*/, "")],
				...(n.join !== undefined ? { join: n.join } : {}),
				...(n.cancelRest ? { cancelRest: true } : {}),
				...(n.onFail ? { onFail: n.onFail } : {}),
			};
			continue;
		}
		nodes[n.id] = {
			...(n.target ? { target: n.target } : {}),
			...(n.goal !== undefined ? { goal: n.goal } : {}),
			...(n.title ? { title: n.title } : {}),
			...(n.writeScope?.length ? { writeScope: [...n.writeScope] } : {}),
			...(n.readOnly ? { readOnly: true } : {}),
			...(n.join !== undefined ? { join: n.join } : {}),
			...(n.cancelRest ? { cancelRest: true } : {}),
			...(n.onFail ? { onFail: n.onFail } : {}),
		};
	}
	const edges = wf.edges.map(fallbackEdgeDsl);
	const outputs = wf.nodes.filter((n) => n.kind !== "external" && n.isOutput).map((n) => n.id);
	const output = outputs.length === 1 ? outputs[0] : outputs.length > 1 ? outputs : undefined;
	return {
		...(wf.name ? { name: wf.name } : {}),
		nodes,
		...(edges.length > 0 ? { edges } : {}),
		...(output !== undefined ? { output } : {}),
	};
}

function nodeComment(node: ViewWfNode | undefined, opts: WfCodeOpts): Segment[] {
	if (!node) return [];
	const { palette, lang, now } = opts;
	const ascii = palette.ascii;
	const vis = wfNodeVisual(node);
	const isQueuedGate = node.state === "running" && node.gateQueuePos !== undefined;
	const isQueuedPool = node.state === "running" && node.poolQueued === true;
	const isHandingOff = node.state === "running" && Boolean(node.handingOffTo);
	const runSince = node.state === "running" && !isQueuedGate && !isQueuedPool ? (node.startedAt ?? (node.kind === "run" ? node.updatedAt : undefined)) : undefined;
	const icon = isQueuedGate || isQueuedPool ? (ascii ? "~" : "◌") : wfStateIcon(node.state, ascii);
	const stateText = isQueuedGate
		? fill(lang, TXT.wf.gateQueuedCard, {
				pos: node.gateQueuePos!,
				dur: wfClock(now - (node.gateQueuedAt ?? node.updatedAt ?? now)),
			})
		: isQueuedPool
			? fill(lang, TXT.wf.poolQueuedCard, {
					dur: wfClock(now - (node.poolQueuedAt ?? node.updatedAt ?? now)),
				})
			: isHandingOff
				? fill(lang, TXT.wf.handingOffInspector, { to: node.handingOffTo! })
				: runSince !== undefined
					? `${wfStateWord(node, lang)} ${wfClock(now - runSince)}`
					: wfStateWord(node, lang);
	const parts: string[] = [];
	if (node.kind === "agent") {
		const who = node.pool
			? node.executor
				? `${palette.icons.pool} ${node.pool} ${ascii ? "->" : "→"} ${node.label}`
				: `${palette.icons.pool} ${node.pool}`
			: node.label;
		parts.push(`${who}${node.role ? ` (${node.role})` : ""}`);
	}
	parts.push(`${icon} ${stateText}`);
	if (node.bindingVersion && node.bindingVersion > 1) parts.push(`v${node.bindingVersion}`);
	if (node.activations > 1) parts.push(`${ascii ? "x" : "×"}${node.activations}`);
	if (node.pendingReentryFrom?.length) {
		parts.push(`${ascii ? "~" : "⏳"} ${pickLang(lang, TXT.wf.pendingSiblings)}`);
	}
	const dot = ascii ? " | " : " · ";
	return [
		["  // ", palette.style("dim")],
		[
			parts.join(dot),
			palette.style(node.pendingReentryFrom?.length ? "warning" : vis.color, {
				dim: !node.pendingReentryFrom?.length && (node.state === "waiting" || node.state === "skipped" || node.state === "cancelled"),
			}),
		],
	];
}

function edgeComment(edge: ViewWfEdge | undefined, opts: WfCodeOpts): Segment[] {
	if (!edge) return [];
	const { palette, lang } = opts;
	const ascii = palette.ascii;
	const parts: string[] = [];
	let tone: "success" | "error" | "warning" | "dim" = "dim";
	if (edge.back || edge.max !== undefined) {
		const loopIcon = ascii ? "@" : "↺";
		parts.push(edge.max !== undefined ? `${loopIcon} ${edge.runs}/${edge.max}` : `${loopIcon} ${ascii ? "x" : "×"}${edge.runs}`);
		if (edge.runs > 0) tone = edge.when === "fail" ? "error" : "warning";
	}
	if (edge.pendingReentry) {
		parts.push(`${ascii ? "~" : "⏳"} ${pickLang(lang, TXT.wf.pendingSiblings)}`);
		tone = "warning";
	} else if (edge.token === "fired") {
		parts.push(`${ascii ? "v" : "✓"} fired`);
		if (tone === "dim") tone = edge.when === "fail" ? "error" : "success";
	} else if (edge.token === "skipped") {
		parts.push(`${ascii ? "-" : "⊘"} skipped`);
	} else if (parts.length === 0) {
		parts.push(`${ascii ? "o" : "○"} pending`);
	}
	const dot = ascii ? " | " : " · ";
	return [
		["  // ", palette.style("dim")],
		[parts.join(dot), palette.style(tone, { dim: tone === "dim" })],
	];
}

function wrapColumns(text: string, firstMaxCols: number, contMaxCols = firstMaxCols): string[] {
	const firstBudget = Math.max(8, firstMaxCols);
	const contBudget = Math.max(8, contMaxCols);
	if (visibleWidth(text) <= firstBudget) return [text];
	const out: string[] = [];
	let rest = text;
	while (rest.length > 0) {
		const budget = out.length === 0 ? firstBudget : contBudget;
		if (visibleWidth(rest) <= budget) {
			out.push(rest);
			break;
		}
		let slice = sliceByColumn(rest, 0, budget, true);
		if (!slice) {
			// Single wide grapheme wider than budget: consume one code point so the loop always advances.
			const cp = rest.codePointAt(0);
			slice = cp !== undefined ? String.fromCodePoint(cp) : rest[0]!;
		} else {
			// Prefer breaking at the last whitespace in the second half of the slice for readability.
			const lastSpace = slice.lastIndexOf(" ");
			if (lastSpace > Math.floor(slice.length / 2)) {
				slice = slice.slice(0, lastSpace + 1);
			}
			// Never split right in the middle of a JSON escape sequence (e.g. `\"` or `\\`).
			let trailingBackslashes = 0;
			for (let i = slice.length - 1; i >= 0 && slice[i] === "\\"; i -= 1) {
				trailingBackslashes += 1;
			}
			if (trailingBackslashes % 2 === 1 && slice.length > 1) {
				slice = slice.slice(0, -1);
			}
		}
		out.push(slice);
		rest = rest.slice(slice.length);
	}
	return out;
}

function pushWrappedStringProp(
	lines: WfCodeLine[],
	indent: string,
	key: string,
	value: string,
	comma: string,
	contentWidth: number,
	palette: ViewPalette,
	nextLineNo: () => number,
): void {
	const keyStyle = palette.style("mdLink");
	const punctStyle = palette.style("dim");
	const strStyle = palette.style("text");
	const encoded = JSON.stringify(value);
	const singlePrefix = `${indent}${JSON.stringify(key)}: `;
	if (visibleWidth(singlePrefix) + visibleWidth(encoded) + comma.length <= contentWidth) {
		lines.push({
			lineNo: nextLineNo(),
			segs: [
				[indent, punctStyle],
				[JSON.stringify(key), keyStyle],
				[": ", punctStyle],
				[encoded, strStyle],
				...(comma ? [[comma, punctStyle] as Segment] : []),
			],
		});
		return;
	}
	const contIndent = `${indent}  `;
	// Escape BEFORE wrapping so JSON escape expansions (`\"`, `\\`) are measured accurately, and subtract the full
	// first-line prefix (`indent + "key": "`) from line 1's wrap budget so line 1 never overflows and gets ellipsized.
	const flatEscaped = JSON.stringify(value.replace(/\r?\n/g, " ")).slice(1, -1);
	const tailReserve = 1 + comma.length; // closing `"` + optional `,`
	const firstBudget = Math.max(8, contentWidth - visibleWidth(singlePrefix) - 1 - tailReserve);
	const contBudget = Math.max(8, contentWidth - visibleWidth(contIndent) - tailReserve);
	const wrapped = wrapColumns(flatEscaped, firstBudget, contBudget);
	wrapped.forEach((escaped, idx) => {
		const isFirst = idx === 0;
		const isLast = idx === wrapped.length - 1;
		if (isFirst) {
			lines.push({
				lineNo: nextLineNo(),
				segs: [
					[indent, punctStyle],
					[JSON.stringify(key), keyStyle],
					[": ", punctStyle],
					[`"${escaped}${isLast ? '"' : ""}`, strStyle],
					...(isLast && comma ? [[comma, punctStyle] as Segment] : []),
				],
			});
		} else {
			lines.push({
				segs: [
					[contIndent, punctStyle],
					[`${escaped}${isLast ? '"' : ""}`, strStyle],
					...(isLast && comma ? [[comma, punctStyle] as Segment] : []),
				],
			});
		}
	});
}

function pushStringArrayProp(
	lines: WfCodeLine[],
	indent: string,
	key: string,
	items: readonly string[],
	comma: string,
	contentWidth: number,
	palette: ViewPalette,
	nextLineNo: () => number,
): void {
	const keyStyle = palette.style("mdLink");
	const punctStyle = palette.style("dim");
	const strStyle = palette.style("text");
	const inline = `[${items.map((s) => JSON.stringify(s)).join(", ")}]`;
	const singlePrefix = `${indent}${JSON.stringify(key)}: `;
	if (visibleWidth(singlePrefix) + visibleWidth(inline) + comma.length <= contentWidth) {
		lines.push({
			lineNo: nextLineNo(),
			segs: [
				[indent, punctStyle],
				[JSON.stringify(key), keyStyle],
				[": ", punctStyle],
				[inline, strStyle],
				...(comma ? [[comma, punctStyle] as Segment] : []),
			],
		});
		return;
	}
	lines.push({
		lineNo: nextLineNo(),
		segs: [
			[indent, punctStyle],
			[JSON.stringify(key), keyStyle],
			[": [", punctStyle],
		],
	});
	const itemIndent = `${indent}  `;
	items.forEach((item, idx) => {
		const itemComma = idx < items.length - 1 ? "," : "";
		const encoded = JSON.stringify(item);
		if (visibleWidth(itemIndent) + visibleWidth(encoded) + itemComma.length <= contentWidth) {
			lines.push({
				lineNo: nextLineNo(),
				segs: [
					[itemIndent, punctStyle],
					[encoded, strStyle],
					...(itemComma ? [[itemComma, punctStyle] as Segment] : []),
				],
			});
		} else {
			const contIndent = `${itemIndent}  `;
			// Escape BEFORE wrapping so JSON escape expansions (`\"`, `\\`) are measured accurately, and reserve
			// line 1's opening `"` and last line's closing `"` + optional comma so no characters overflow into `…`.
			const flatEscaped = JSON.stringify(item.replace(/\r?\n/g, " ")).slice(1, -1);
			const tailReserve = 1 + itemComma.length;
			const firstBudget = Math.max(8, contentWidth - visibleWidth(itemIndent) - 1 - tailReserve);
			const contBudget = Math.max(8, contentWidth - visibleWidth(contIndent) - tailReserve);
			const wrapped = wrapColumns(flatEscaped, firstBudget, contBudget);
			wrapped.forEach((escaped, ci) => {
				const isFirst = ci === 0;
				const isLast = ci === wrapped.length - 1;
				lines.push({
					...(isFirst ? { lineNo: nextLineNo() } : {}),
					segs: [
						[isFirst ? itemIndent : contIndent, punctStyle],
						[`${isFirst ? '"' : ""}${escaped}${isLast ? '"' : ""}`, strStyle],
						...(isLast && itemComma ? [[itemComma, punctStyle] as Segment] : []),
					],
				});
			});
		}
	});
	lines.push({
		lineNo: nextLineNo(),
		segs: [[`${indent}]${comma}`, punctStyle]],
	});
}

function pushScalarProp(
	lines: WfCodeLine[],
	indent: string,
	key: string,
	value: boolean | number | string,
	comma: string,
	palette: ViewPalette,
	nextLineNo: () => number,
): void {
	const keyStyle = palette.style("mdLink");
	const punctStyle = palette.style("dim");
	const valStyle = typeof value === "string" ? palette.style("text") : palette.style("warning");
	lines.push({
		lineNo: nextLineNo(),
		segs: [
			[indent, punctStyle],
			[JSON.stringify(key), keyStyle],
			[": ", punctStyle],
			[JSON.stringify(value), valStyle],
			...(comma ? [[comma, punctStyle] as Segment] : []),
		],
	});
}

/** Build syntax-colored `create_wf({...})` lines for a workflow, wrapped cleanly to `contentWidth`. */
export function buildWorkflowCodeLines(wf: ViewWorkflow, contentWidth: number, opts: WfCodeOpts): WfCodeLine[] {
	const { palette, lang } = opts;
	const punct = palette.style("dim");
	const keyStyle = palette.style("mdLink");
	const nodeIdStyle = palette.style("accent", { bold: true });
	const strStyle = palette.style("text");
	const def = resolveWorkflowCodeDefinition(wf);
	const nodeById = new Map(wf.nodes.map((n) => [n.id, n]));
	const lines: WfCodeLine[] = [];
	let seq = 0;
	const nextLineNo = () => ++seq;

	// Header comment summarizing workflow identity and round metadata.
	const dot = palette.ascii ? " | " : " · ";
	const roundPart = wf.round > 1 ? `${dot}${fill(lang, TXT.wf.round, { round: wf.round, rework: wf.reworkCount })}` : "";
	const deptPart = wf.ownerDepartment ? ` (${wf.ownerDepartment})` : "";
	const headerComment = `// create_wf${dot}${wf.id}${wf.name ? `${dot}${wf.name}` : ""}${dot}${wf.ownerLabel}${deptPart}${roundPart}`;
	lines.push({ lineNo: nextLineNo(), segs: [[headerComment, palette.style("dim", { italic: true })]] });
	if (!wf.hasTopology) {
		lines.push({
			lineNo: nextLineNo(),
			segs: [[`// ${pickLang(lang, TXT.wf.noTopology)}`, palette.style("warning", { dim: true })]],
		});
	}

	lines.push({
		lineNo: nextLineNo(),
		segs: [
			["create_wf", palette.style("accent", { bold: true })],
			["({", punct],
		],
	});

	const topKeys: Array<"name" | "nodes" | "edges" | "output"> = [];
	if (def.name) topKeys.push("name");
	topKeys.push("nodes");
	if (def.edges && def.edges.length > 0) topKeys.push("edges");
	if (def.output !== undefined) topKeys.push("output");

	const commaAfter = (section: "name" | "nodes" | "edges" | "output") =>
		topKeys.indexOf(section) < topKeys.length - 1 ? "," : "";

	if (def.name) {
		pushWrappedStringProp(lines, "  ", "name", def.name, commaAfter("name"), contentWidth, palette, nextLineNo);
	}

	// ---- nodes ----
	const nodeEntries = Object.entries(def.nodes);
	if (nodeEntries.length === 0) {
		lines.push({
			lineNo: nextLineNo(),
			segs: [
				["  ", punct],
				['"nodes"', keyStyle],
				[`: {}${commaAfter("nodes")}`, punct],
			],
		});
	} else {
		lines.push({
			lineNo: nextLineNo(),
			segs: [
				["  ", punct],
				['"nodes"', keyStyle],
				[": {", punct],
			],
		});
		nodeEntries.forEach(([id, nodeDef], idx) => {
			const nodeComma = idx < nodeEntries.length - 1 ? "," : "";
			const liveNode = nodeById.get(id);
			const isSelected = opts.selectedNodeId === id;
			const commentSegs = nodeComment(liveNode, opts);
			lines.push({
				lineNo: nextLineNo(),
				...(isSelected ? { selected: true } : {}),
				segs: [
					["    ", punct],
					[JSON.stringify(id), isSelected ? palette.style("accent", { bold: true, inverse: true }) : nodeIdStyle],
					[": {", punct],
					...commentSegs,
				],
			});

			// Collect ordered property descriptors so commas stay exact.
			type PropDescriptor =
				| { kind: "string"; key: string; value: string }
				| { kind: "array"; key: string; value: readonly string[] }
				| { kind: "scalar"; key: string; value: boolean | number | string };
			const propList: PropDescriptor[] = [];
			if (nodeDef.target !== undefined) propList.push({ kind: "scalar", key: "target", value: nodeDef.target });
			if (nodeDef.run?.length) propList.push({ kind: "array", key: "run", value: nodeDef.run });
			if (nodeDef.integration !== undefined) propList.push({ kind: "scalar", key: "integration", value: nodeDef.integration });
			if (nodeDef.join !== undefined) propList.push({ kind: "scalar", key: "join", value: nodeDef.join });
			if (nodeDef.cancelRest === true) propList.push({ kind: "scalar", key: "cancelRest", value: true });
			if (nodeDef.onFail !== undefined) propList.push({ kind: "scalar", key: "onFail", value: nodeDef.onFail });
			if (nodeDef.readOnly === true) propList.push({ kind: "scalar", key: "readOnly", value: true });
			if (nodeDef.independent === true) propList.push({ kind: "scalar", key: "independent", value: true });
			if (nodeDef.isolate !== undefined) propList.push({ kind: "scalar", key: "isolate", value: nodeDef.isolate });
			if (nodeDef.snapshotId) propList.push({ kind: "scalar", key: "snapshotId", value: nodeDef.snapshotId });
			if (nodeDef.title) propList.push({ kind: "string", key: "title", value: nodeDef.title });
			if (nodeDef.goal !== undefined) propList.push({ kind: "string", key: "goal", value: nodeDef.goal });
			if (nodeDef.writeScope?.length) propList.push({ kind: "array", key: "writeScope", value: nodeDef.writeScope });
			if (nodeDef.files?.length) propList.push({ kind: "array", key: "files", value: nodeDef.files });
			if (nodeDef.refs?.length) propList.push({ kind: "array", key: "refs", value: nodeDef.refs });
			if (nodeDef.context) propList.push({ kind: "string", key: "context", value: nodeDef.context });
			if (nodeDef.contextMode) propList.push({ kind: "scalar", key: "contextMode", value: nodeDef.contextMode });
			if (nodeDef.pipe) propList.push({ kind: "scalar", key: "pipe", value: nodeDef.pipe });

			propList.forEach((p, pi) => {
				const c = pi < propList.length - 1 ? "," : "";
				if (p.kind === "string") pushWrappedStringProp(lines, "      ", p.key, p.value, c, contentWidth, palette, nextLineNo);
				else if (p.kind === "array") pushStringArrayProp(lines, "      ", p.key, p.value, c, contentWidth, palette, nextLineNo);
				else pushScalarProp(lines, "      ", p.key, p.value, c, palette, nextLineNo);
			});

			lines.push({
				lineNo: nextLineNo(),
				segs: [[`    }${nodeComma}`, punct]],
			});
		});
		lines.push({
			lineNo: nextLineNo(),
			segs: [[`  }${commaAfter("nodes")}`, punct]],
		});
	}

	// ---- edges ----
	if (def.edges && def.edges.length > 0) {
		lines.push({
			lineNo: nextLineNo(),
			segs: [
				["  ", punct],
				['"edges"', keyStyle],
				[": [", punct],
			],
		});
		def.edges.forEach((dsl, idx) => {
			const edgeComma = idx < def.edges!.length - 1 ? "," : "";
			const liveEdge = wf.edges[idx];
			const edgeStyle =
				liveEdge?.when === "fail"
					? palette.style("error")
					: liveEdge?.when === "pass"
						? palette.style("success")
						: strStyle;
			lines.push({
				lineNo: nextLineNo(),
				segs: [
					["    ", punct],
					[JSON.stringify(dsl), edgeStyle],
					...(edgeComma ? [[edgeComma, punct] as Segment] : []),
					...edgeComment(liveEdge, opts),
				],
			});
		});
		lines.push({
			lineNo: nextLineNo(),
			segs: [[`  ]${commaAfter("edges")}`, punct]],
		});
	}

	// ---- output ----
	if (def.output !== undefined) {
		if (Array.isArray(def.output)) {
			pushStringArrayProp(lines, "  ", "output", def.output, "", contentWidth, palette, nextLineNo);
		} else {
			pushScalarProp(lines, "  ", "output", def.output, "", palette, nextLineNo);
		}
	}

	lines.push({ lineNo: nextLineNo(), segs: [["});", punct]] });
	return lines;
}

function drawSegments(canvas: Canvas, x: number, y: number, w: number, segs: readonly Segment[], ascii: boolean): void {
	let cx = x;
	const maxX = x + w;
	for (const [text, style] of segs) {
		if (cx >= maxX) break;
		cx += canvas.drawText(cx, y, text, style, maxX - cx, true, ascii);
	}
}

/** Draw the scrollable, syntax-highlighted `create_wf` code view inside `area`. */
export function drawWorkflowCodePane(
	canvas: Canvas,
	wf: ViewWorkflow,
	area: Rect,
	opts: WfCodeOpts & { scroll: number },
): { maxScroll: number; totalLines: number; scroll: number } {
	if (area.w < 6 || area.h < 1) return { maxScroll: 0, totalLines: 0, scroll: 0 };
	const { palette } = opts;
	const ascii = palette.ascii;
	// Estimate gutter width from total line count (always at least 3 digits: `▸ 12 │ `).
	const probeGutterW = 6;
	const probeLines = buildWorkflowCodeLines(wf, Math.max(8, area.w - probeGutterW - 1), opts);
	const numW = Math.max(3, String(probeLines.length).length);
	const gutterW = numW + 3; // `<marker><numW><sep> `
	const contentX = area.x + gutterW;
	const contentW = Math.max(8, area.w - gutterW - 1);
	const lines = gutterW === probeGutterW ? probeLines : buildWorkflowCodeLines(wf, contentW, opts);
	const maxScroll = Math.max(0, lines.length - area.h);
	const scroll = Math.max(0, Math.min(opts.scroll, maxScroll));

	const sepChar = ascii ? "|" : "│";
	const markerChar = ascii ? ">" : "▸";
	const visible = lines.slice(scroll, scroll + area.h);
	for (let i = 0; i < visible.length; i += 1) {
		const row = visible[i]!;
		const y = area.y + i;
		const numStr = row.lineNo !== undefined ? String(row.lineNo).padStart(numW, " ") : " ".repeat(numW);
		if (row.selected) {
			canvas.drawText(area.x, y, markerChar, palette.style("accent", { bold: true }), 1, false, ascii);
		}
		canvas.drawText(area.x + 1, y, numStr, palette.style(row.selected ? "accent" : "dim"), numW, false, ascii);
		canvas.drawText(area.x + 1 + numW, y, sepChar, palette.style("borderMuted"), 1, false, ascii);
		drawSegments(canvas, contentX, y, contentW, row.segs, ascii);
	}

	const more = palette.style("accent", { bold: true });
	if (scroll > 0) canvas.setCell(area.x + area.w - 1, area.y, palette.icons.arrow.up, more);
	if (scroll < maxScroll) canvas.setCell(area.x + area.w - 1, area.y + area.h - 1, palette.icons.arrow.down, more);

	return { maxScroll, totalLines: lines.length, scroll };
}
