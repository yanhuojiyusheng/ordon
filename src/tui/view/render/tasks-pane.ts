import { visibleWidth } from "@earendil-works/pi-tui";
import { roleLabel } from "../../../rack/rack-protocol.js";
import { taskDisplayTitle } from "../../../workflow/brief.js";
import { redactCommandSecrets } from "../../../workflow/report.js";
import { planCounts, type TaskPlanSnapshot } from "../../../workflow/task-plan.js";
import type { Canvas } from "../canvas.js";
import type { ViewLayout } from "../layout.js";
import { formatClock, formatDuration, formatShortDuration } from "../messages.js";
import type { ViewPalette } from "../palette.js";
import {
	buildHistoryTaskTreeRows,
	buildInflightTaskTreeRows,
	buildWaitingTreeRows,
	findTaskHistoryById,
	type TaskTreeRow,
	type WaitingTreeRow,
} from "../task-tree.js";
import { fill, labelPrefix, pickLang, TXT } from "../text.js";
import type { Rect, TasksTab, ViewSnapshot, ViewTaskHistoryItem, ViewTaskItem, WfDetailMode } from "../types.js";
import { drawWorkflowCodePane } from "../wf-code.js";
import { countGlobalRunningWorkflows, drawWorkflowsOverview } from "../wf-overview.js";
import { drawWorkflowsPane, workflowSelectedNode, workflowSelectedTaskId } from "../wf-pane.js";
import {
	drawPlanStepRow,
	drawPrimaryWithMeta,
	historyOutcomeVisual,
	inFlightStateVisual,
	labelLineStyle,
	planItemsOf,
	wrapLabeledLines,
} from "./shared.js";
import { drawTaskDetailContent } from "./task-detail.js";
import type { LabeledLine, RenderState } from "./types.js";
import { drawWorkflowNodeOutputContent } from "./wf-node-detail.js";

export function drawTasksPane(
	canvas: Canvas,
	snapshot: ViewSnapshot,
	layout: ViewLayout,
	palette: ViewPalette,
	state: RenderState,
): void {
	const area = layout.deptArea;
	if (area.h < 4 || area.w < 16) return;
	const lang = state.lang ?? "en";

	const tab: TasksTab = state.tasksTab ?? "inflight";
	const inflightRows = buildInflightTaskTreeRows(snapshot, lang);
	const waitingRows = buildWaitingTreeRows(snapshot, lang);
	const planItems = planItemsOf(snapshot, lang);
	const historyRows = tab === "history" ? buildHistoryTaskTreeRows(snapshot, lang) : [];
	const workflows = snapshot.workflows ?? [];
	const listLen =
		tab === "inflight"
			? inflightRows.length
			: tab === "waiting"
				? waitingRows.length
				: tab === "plans"
					? planItems.length
					: tab === "workflows"
						? workflows.length
						: historyRows.length;
	const cursor = listLen > 0 ? Math.max(0, Math.min(state.tasksCursor ?? 0, listLen - 1)) : 0;
	const detailOpen = Boolean(state.tasksDetailOpen) && listLen > 0;
	const liveWfCount = workflows.filter((w) => w.live).length;
	const runningWfCount = countGlobalRunningWorkflows(workflows);
	const wfOverview = tab === "workflows" && !detailOpen && Boolean(state.wf?.overview);
	const wfOverviewCode = wfOverview && Boolean(state.wf?.codeMode);
	const wfSel = tab === "workflows" ? workflowSelectedNode(workflows, state.wf) : undefined;
	const wfDetailMode: WfDetailMode = state.wfDetailMode ?? "output";
	const wfDetailEnteredViaTask = Boolean(state.wfDetailEnteredViaTask);

	const title = detailOpen
		? tab === "workflows" && wfSel
			? wfSel.node.kind === "run" || wfSel.node.kind === "join"
				? fill(lang, TXT.wf.gateOutputTitle, { wf: wfSel.wf.id, node: wfSel.node.id })
				: fill(lang, wfDetailMode === "task" ? TXT.wf.nodeTaskTitle : TXT.wf.nodeOutputTitle, {
						wf: wfSel.wf.id,
						node: wfSel.node.id,
					})
			: pickLang(lang, tab === "waiting" ? TXT.tasks.waitingDetail : TXT.tasks.detail)
		: wfOverviewCode && wfSel
			? fill(lang, TXT.wf.codeTitle, { wf: wfSel.wf.id })
			: wfOverview
				? fill(lang, TXT.wf.overviewTitle, { n: runningWfCount })
				: tab === "workflows"
					? fill(lang, TXT.wf.paneTitle, { live: liveWfCount, archived: workflows.length - liveWfCount })
					: fill(lang, TXT.tasks.paneTitle, {
							n: snapshot.tasks.length,
							m: waitingRows.length,
							p: planItems.length,
							h: snapshot.taskHistory.length,
						});
	const rightTitle = pickLang(
		lang,
		detailOpen
			? tab === "workflows" && wfDetailMode === "task"
				? wfDetailEnteredViaTask
					? TXT.keys.back
					: TXT.keys.wfBackOutput
				: TXT.tasks.backToList
			: wfOverviewCode
				? TXT.wf.codeBack
				: wfOverview
					? TXT.wf.overviewBack
					: TXT.tasks.closePane,
	);

	canvas.drawBox(area.x, area.y, area.w, area.h, palette.style("accent", { bold: true }), {
		kind: "rounded",
		title,
		rightTitle,
		rightTitleStyle: palette.style("muted"),
		fill: true,
		ascii: palette.ascii,
	});

	const innerX = area.x + 2;
	const innerW = Math.max(1, area.w - 4);
	let curY = area.y + 1;
	const maxY = area.y + area.h - 2;
	if (curY > maxY) return;

	const arrow = palette.ascii ? "->" : "→";
	const hLineChar = palette.ascii ? "-" : "─";

	// Draw "label row + body rows" line by line: one object per line, coloring only looks at labelKey and never matches text prefixes.
	const drawLabeledLines = (
		lines: readonly LabeledLine[],
		fromY: number,
		fallback: "text" | "muted",
		start: number,
		count: number,
	): void => {
		const visible = lines.slice(start, start + count);
		for (let i = 0; i < visible.length; i++) {
			const line = visible[i]!;
			canvas.drawText(innerX, fromY + i, line.text, labelLineStyle(palette, line.labelKey, fallback), innerW, true, palette.ascii);
		}
	};

	if (wfOverviewCode && wfSel) {
		const overviewRows = Math.max(0, maxY - curY + 1);
		if (overviewRows > 0) {
			const showFooter = overviewRows >= 4;
			const codeH = Math.max(1, overviewRows - (showFooter ? 1 : 0));
			const codeArea: Rect = { x: innerX, y: curY, w: innerW, h: codeH };
			const res = drawWorkflowCodePane(canvas, wfSel.wf, codeArea, {
				palette,
				lang,
				now: state.now,
				selectedNodeId: wfSel.node.id,
				scroll: state.wf?.codeScroll ?? 0,
			});
			if (showFooter) {
				const fy = curY + overviewRows - 1;
				const startLine = res.totalLines > 0 ? res.scroll + 1 : 0;
				const endLine = Math.min(res.totalLines, res.scroll + codeH);
				const posText = res.totalLines > 0 ? `${startLine}-${endLine}/${res.totalLines}` : "0/0";
				const hintText = pickLang(lang, TXT.wf.hintCode);
				canvas.drawText(innerX, fy, hintText, palette.style("dim"), Math.max(1, innerW - posText.length - 2), true, palette.ascii);
				if (innerW > posText.length + 4) {
					canvas.drawText(innerX + innerW - posText.length, fy, posText, palette.style("muted"), posText.length, false, palette.ascii);
				}
			}
			if (state.wfOut) {
				state.wfOut.geometry = {
					wfIndex: Math.max(0, Math.min(state.wf?.cursor ?? 0, Math.max(0, workflows.length - 1))),
					density: state.wf?.density ?? "card",
					listRows: [],
					viewport: codeArea,
					offset: { x: 0, y: 0 },
					codeMaxScroll: res.maxScroll,
				};
			}
		}
		return;
	}

	if (wfOverview) {
		const overviewRows = Math.max(0, maxY - curY + 1);
		if (overviewRows > 0) {
			const memberStates = new Map<string, (typeof snapshot.departments)[number]["members"][number]["state"]>();
			for (const dept of snapshot.departments) {
				for (const m of dept.members) memberStates.set(m.name, m.state);
			}
			const geometry = drawWorkflowsOverview(canvas, workflows, { x: innerX, y: curY, w: innerW, h: overviewRows }, {
				palette,
				lang,
				now: state.now,
				motion: state.motion ?? true,
				state: state.wf ?? { cursor: 0, focus: "list", overview: true },
				memberStates,
			});
			if (state.wfOut) state.wfOut.geometry = geometry;
		}
		return;
	}

	if (detailOpen) {
		if (tab === "waiting") {
			const row = waitingRows[cursor]!;
			const metaLines: LabeledLine[] = [];
			const nodeHead = `${labelPrefix(lang, "node")}${row.label}${row.role ? ` (${roleLabel(row.role, lang)})` : ""}`;
			metaLines.push({ labelKey: "node", text: fill(lang, TXT.tasks.nodeStatus, { head: nodeHead, note: row.statusNote }) });
			metaLines.push({ labelKey: "chain", text: `${labelPrefix(lang, "chain")}${row.chain.join(` ${arrow} `)}` });
			const task = row.task;
			if (task) {
				metaLines.push({
					labelKey: "relatedTask",
					text: fill(lang, TXT.tasks.relatedTask, {
						id: task.taskId,
						title: taskDisplayTitle(task.title, task.text),
						from: task.assignerLabel,
						arrow,
						to: task.targetLabel,
					}),
				});
			}
			for (const line of metaLines) {
				if (curY > maxY) break;
				canvas.drawText(innerX, curY++, line.text, labelLineStyle(palette, line.labelKey, "text"), innerW, true, palette.ascii);
			}
			if (task?.plan?.steps.length && curY <= maxY) {
				const counts = planCounts(task.plan);
				canvas.drawText(
					innerX,
					curY++,
					fill(lang, TXT.detail.planHead, {
						done: counts.done,
						total: counts.total,
						note: task.plan.note ? ` · ${task.plan.note}` : "",
					}),
					palette.style("accent", { bold: true }),
					innerW,
					true,
					palette.ascii,
				);
				for (let i = 0; i < task.plan.steps.length && curY <= maxY; i++) {
					drawPlanStepRow(canvas, innerX + 1, curY++, Math.max(1, innerW - 1), task.plan.steps[i]!, i === 0, palette);
				}
			}
			if (curY <= maxY) canvas.drawHLine(innerX, curY++, innerW, hLineChar, palette.style("borderMuted"));
			const bodyRows = Math.max(0, maxY - curY + 1);
			if (bodyRows <= 0) return;
			const bodyLines: LabeledLine[] = [];
			if (task) {
				bodyLines.push(
					...wrapLabeledLines(
						"taskContent",
						redactCommandSecrets(task.text.trim()) || pickLang(lang, TXT.tasks.noBody),
						innerW,
						lang,
						palette.ascii,
					),
				);
				if (task.lastReportText?.trim()) {
					bodyLines.push(...wrapLabeledLines("lastReport", redactCommandSecrets(task.lastReportText), innerW, lang, palette.ascii));
				}
			} else {
				bodyLines.push(...wrapLabeledLines(undefined, pickLang(lang, TXT.tasks.noLinkedTask), innerW, lang, palette.ascii));
			}
			const maxOffset = Math.max(0, bodyLines.length - bodyRows);

			if (state.scrollLimits) state.scrollLimits.tasksDetail = maxOffset;
			const scroll = Math.max(0, Math.min(state.tasksDetailScroll ?? 0, maxOffset));
			drawLabeledLines(bodyLines, curY, "text", scroll, bodyRows);
			return;
		}

		const treeRow: TaskTreeRow | undefined =
			tab === "inflight" ? inflightRows[cursor] : tab === "history" ? historyRows[cursor] : undefined;
		let liveItem: ViewTaskItem | undefined =
			tab === "plans" ? planItems[cursor] : treeRow?.inflight;
		let histItem: ViewTaskHistoryItem | undefined = treeRow?.history;
		if (tab === "workflows") {
			if (wfDetailMode === "output" && wfSel) {
				const maxOffset = drawWorkflowNodeOutputContent({
					canvas,
					innerX,
					startY: curY,
					maxY,
					innerW,
					palette,
					lang,
					snapshot,
					wf: wfSel.wf,
					node: wfSel.node,
					transcript: state.detailTranscript,
					hasMore: Boolean(state.detailHasMore),
					historyCapped: Boolean(state.detailHistoryCapped),
					expanded: Boolean(state.wfDetailExpanded),
					gateOutput: state.gateOutput,
					scroll: state.tasksDetailScroll ?? 0,
					now: state.now,
				});
				if (state.scrollLimits) state.scrollLimits.tasksDetail = maxOffset;
				return;
			}
			const taskId = workflowSelectedTaskId(workflows, state.wf);
			liveItem = taskId ? snapshot.tasks.find((t) => t.taskId === taskId) : undefined;
			histItem = taskId && !liveItem ? findTaskHistoryById(snapshot.taskHistory, taskId) : undefined;
			if (!liveItem && !histItem) {
				canvas.drawText(innerX, curY, pickLang(lang, TXT.wf.noTask), palette.style("dim"), innerW, true, palette.ascii);
				return;
			}
		}
		const selected = liveItem ?? histItem;
		if (!selected) return;

		const maxOffset = drawTaskDetailContent({
			canvas,
			innerX,
			startY: curY,
			maxY,
			innerW,
			palette,
			lang,
			now: state.now,
			treeRow,
			liveItem,
			histItem,
			deliverable: state.taskDeliverable,
			scroll: state.tasksDetailScroll ?? 0,
		});
		if (state.scrollLimits) state.scrollLimits.tasksDetail = maxOffset;
		return;
	}

	// Tab bar: 1 task tree / 2 wait tree / 3 plan / 4 history tree. When the full padded labels do not fit
	// (compact 60-74 columns), fall back to short labels and then count-less labels so no tab — especially
	// [4] History — is clipped or dropped.
	const tabDefs: Array<{ key: TasksTab; n: number; full: string; short: string }> = [
		{
			key: "inflight",
			n: snapshot.tasks.length,
			full: fill(lang, TXT.tasks.tabInflight, { n: snapshot.tasks.length }),
			short: pickLang(lang, TXT.tasks.tabShortInflight),
		},
		{
			key: "waiting",
			n: waitingRows.length,
			full: fill(lang, TXT.tasks.tabWaiting, { n: waitingRows.length }),
			short: pickLang(lang, TXT.tasks.tabShortWaiting),
		},
		{
			key: "plans",
			n: planItems.length,
			full: fill(lang, TXT.tasks.tabPlans, { n: planItems.length }),
			short: pickLang(lang, TXT.tasks.tabShortPlans),
		},
		{
			key: "history",
			n: snapshot.taskHistory.length,
			full: fill(lang, TXT.tasks.tabHistory, { n: snapshot.taskHistory.length }),
			short: pickLang(lang, TXT.tasks.tabShortHistory),
		},
		{
			key: "workflows",
			n: workflows.length,
			full: fill(lang, TXT.tasks.tabWorkflows, { n: workflows.length }),
			short: pickLang(lang, TXT.tasks.tabShortWorkflows),
		},
	];
	const labelsWidth = (labels: readonly string[], gap: number): number =>
		labels.reduce((sum, label) => sum + visibleWidth(label), 0) + Math.max(0, labels.length - 1) * gap;
	// Progressively compact tab labels: full → short+n → short → [n] → [1][2][3][4][5] (15 cols) → 1 2 3 4 5 (9 cols).
	const labelVariants: Array<{ labels: string[]; gap: number }> = [
		{ labels: tabDefs.map((d) => d.full), gap: 1 },
		{ labels: tabDefs.map((d) => `${d.short} ${d.n}`), gap: 1 },
		{ labels: tabDefs.map((d) => d.short), gap: 1 },
		{ labels: tabDefs.map((_d, i) => `[${i + 1}]`), gap: 1 },
		{ labels: tabDefs.map((_d, i) => `[${i + 1}]`), gap: 0 },
		{ labels: tabDefs.map((_d, i) => `${i + 1}`), gap: 1 },
	];
	const chosenVariant =
		labelVariants.find((variant) => labelsWidth(variant.labels, variant.gap) <= innerW) ??
		labelVariants[labelVariants.length - 1]!;
	const chosenLabels = chosenVariant.labels;
	const tabGap = chosenVariant.gap;
	// When even the most compact variant does not fit, window the tabs around the active one so the active tab
	// stays visible instead of being clipped or dropped.
	const activeTabIdx = Math.max(0, tabDefs.findIndex((d) => d.key === tab));
	let firstTab = 0;
	let lastTab = chosenLabels.length - 1;
	if (labelsWidth(chosenLabels, tabGap) > innerW) {
		firstTab = activeTabIdx;
		lastTab = activeTabIdx;
		let used = visibleWidth(chosenLabels[activeTabIdx]!);
		while (firstTab > 0 && used + tabGap + visibleWidth(chosenLabels[firstTab - 1]!) <= innerW) {
			firstTab -= 1;
			used += tabGap + visibleWidth(chosenLabels[firstTab]!);
		}
		while (lastTab + 1 < chosenLabels.length && used + tabGap + visibleWidth(chosenLabels[lastTab + 1]!) <= innerW) {
			lastTab += 1;
			used += tabGap + visibleWidth(chosenLabels[lastTab]!);
		}
	}
	let tabX = innerX;
	const maxTabX = innerX + innerW;
	const tabStyleOf = (target: TasksTab) =>
		tab === target ? palette.style("accent", { bold: true, inverse: true }) : palette.style("muted");
	for (let i = firstTab; i <= lastTab; i += 1) {
		const tKey = tabDefs[i]!.key;
		const tLabel = chosenLabels[i]!;
		const labelWidth = visibleWidth(tLabel);
		const nextX = tabX + (i > firstTab ? tabGap : 0);
		// Never partially draw a tab: draw it only when the full label fits inside the pane.
		if (nextX + labelWidth > maxTabX) break;
		tabX = nextX;
		tabX += canvas.drawText(tabX, curY, tLabel, tabStyleOf(tKey), labelWidth, false, palette.ascii);
	}
	// Re-measure the sub-hint by its actual label width: draw it only when the whole string fits (exactly filling the width is kept), so no width ever leaves a half-truncated hint fragment.
	const subHint = pickLang(lang, TXT.tasks.subHint);
	if (tabX + visibleWidth(subHint) <= maxTabX) {
		canvas.drawText(tabX, curY, subHint, palette.style("dim"), Math.max(0, maxTabX - tabX), true, palette.ascii);
	}
	curY += 1;

	if (curY <= maxY) {
		canvas.drawHLine(innerX, curY, innerW, hLineChar, palette.style("borderMuted"));
		curY += 1;
	}

	const listRows = Math.max(0, maxY - curY + 1);
	if (listRows <= 0) return;

	if (tab === "workflows") {
		const geometry = drawWorkflowsPane(canvas, workflows, { x: innerX, y: curY, w: innerW, h: listRows }, {
			palette,
			lang,
			now: state.now,
			motion: state.motion ?? true,
			state: state.wf ?? { cursor: 0, focus: "list" },
		});
		if (state.wfOut) state.wfOut.geometry = geometry;
		return;
	}

	if (listLen === 0) {
		const emptyMsg = pickLang(
			lang,
			tab === "inflight"
				? TXT.tasks.emptyInflight
				: tab === "waiting"
					? TXT.tasks.emptyWaiting
					: tab === "plans"
						? TXT.tasks.emptyPlans
						: TXT.tasks.emptyHistory,
		);
		canvas.drawText(innerX, curY, emptyMsg, palette.style("dim"), innerW, true, palette.ascii);
		return;
	}

	if (tab === "plans") {
		type PlanRenderRow =
			| { kind: "header"; itemIdx: number; item: ViewTaskItem }
			| { kind: "step"; itemIdx: number; step: TaskPlanSnapshot["steps"][number]; isFirst: boolean }
			| { kind: "spacer"; itemIdx: number };
		const planRows: PlanRenderRow[] = [];
		let selectedStart = 0;
		let selectedEnd = 0;
		planItems.forEach((item, itemIdx) => {
			if (itemIdx === cursor) selectedStart = planRows.length;
			planRows.push({ kind: "header", itemIdx, item });
			const steps = item.plan?.steps ?? [];
			steps.forEach((step, sIdx) => {
				planRows.push({ kind: "step", itemIdx, step, isFirst: sIdx === 0 });
			});
			if (itemIdx < planItems.length - 1) {
				planRows.push({ kind: "spacer", itemIdx });
			}
			if (itemIdx === cursor) selectedEnd = planRows.length - 1;
		});

		let rowStart = 0;
		if (planRows.length > listRows) {
			if (selectedEnd >= listRows) {
				rowStart = Math.min(selectedStart, Math.max(0, planRows.length - listRows));
			}
		}
		if (planRows.length > listRows && curY > area.y + 1) {
			const scrollTag = ` ${rowStart > 0 ? "↑" : ""}${rowStart + listRows < planRows.length ? "↓" : ""} `;
			const sw = visibleWidth(scrollTag);
			if (innerW > sw + 2) {
				canvas.drawText(innerX + innerW - sw, curY - 1, scrollTag, palette.style("dim"), sw, false, palette.ascii);
			}
		}

		const visibleRows = planRows.slice(rowStart, rowStart + listRows);
		for (let i = 0; i < visibleRows.length; i++) {
			const pr = visibleRows[i]!;
			const y = curY + i;
			if (pr.kind === "spacer") continue;
			if (pr.kind === "header") {
				const selected = pr.itemIdx === cursor;
				const p = pr.item.plan!;
				const counts = planCounts(p);
				let x = innerX;
				const rowMaxX = innerX + innerW;
				const marker = selected ? (palette.ascii ? "> " : "▸ ") : "  ";
				x += canvas.drawText(
					x,
					y,
					marker,
					selected ? palette.style("accent", { bold: true }) : palette.style("dim"),
					rowMaxX - x,
					false,
					palette.ascii,
				);
				const ownerStr =
					pr.item.target === "boss"
						? `${palette.icons.boss} BOSS `
						: `${pr.item.targetLabel}${pr.item.department ? `(${pr.item.department})` : ""} `;
				const ownerCap = Math.max(28, Math.floor((rowMaxX - x) * 0.35));
				x += canvas.drawText(
					x,
					y,
					ownerStr,
					palette.style(pr.item.target === "boss" ? "warning" : "text", { bold: true, inverse: selected }),
					Math.min(ownerCap, Math.max(0, rowMaxX - x)),
					true,
					palette.ascii,
				);
				const progressStr = ` ${counts.done}/${counts.total} steps `;
				x += canvas.drawText(x, y, progressStr, palette.style("accent", { bold: true }), Math.max(0, rowMaxX - x), true, palette.ascii);
				const age = formatShortDuration(Math.max(0, state.now - p.updatedAt));
				x += canvas.drawText(x, y, fill(lang, TXT.unit.ago, { age }), palette.style("dim"), Math.max(0, rowMaxX - x), true, palette.ascii);
				const goalSummary = taskDisplayTitle(pr.item.title, pr.item.text);
				const noteOrGoal = p.note ? `${p.note} · ${goalSummary}` : goalSummary;
				if (x < rowMaxX && noteOrGoal) {
					canvas.drawText(
						x,
						y,
						noteOrGoal,
						selected ? palette.style("text", { bold: true }) : palette.style("muted"),
						rowMaxX - x,
						true,
						palette.ascii,
					);
				}
			} else {
				drawPlanStepRow(canvas, innerX + 3, y, Math.max(1, innerW - 3), pr.step, pr.isFirst, palette);
			}
		}
		return;
	}

	const startIdx = Math.max(0, Math.min(cursor - Math.floor(listRows / 2), Math.max(0, listLen - listRows)));
	if (listLen > listRows && curY > area.y + 1) {
		const scrollTag = ` ${startIdx > 0 ? "↑" : ""}${startIdx + listRows < listLen ? "↓" : ""} `;
		const sw = visibleWidth(scrollTag);
		if (innerW > sw + 2) {
			canvas.drawText(innerX + innerW - sw, curY - 1, scrollTag, palette.style("dim"), sw, false, palette.ascii);
		}
	}

	for (let i = 0; i < listRows; i++) {
		const idx = startIdx + i;
		const y = curY + i;
		const selected = idx === cursor;
		let x = innerX;
		const rowMaxX = innerX + innerW;
		const marker = selected ? (palette.ascii ? "> " : "▸ ") : "  ";

		if (tab === "waiting") {
			const row: WaitingTreeRow | undefined = waitingRows[idx];
			if (!row) break;
			x += canvas.drawText(x, y, marker, selected ? palette.style("accent", { bold: true }) : palette.style("dim"), rowMaxX - x, false, palette.ascii);
			const branch = palette.ascii ? row.branchPrefixAscii : row.branchPrefix;
			if (branch) {
				x += canvas.drawText(x, y, branch, palette.style("borderMuted"), rowMaxX - x, false, palette.ascii);
			}
			const stVis = palette.stateVisual(row.state);
			x += canvas.drawText(x, y, `${stVis.icon} `, stVis.style, rowMaxX - x, false, palette.ascii);
			const labelCap = Math.max(26, Math.floor((rowMaxX - x) * 0.32));
			x += canvas.drawText(
				x,
				y,
				`${row.label} `,
				palette.style(row.nodeId === "boss" ? "warning" : "text", { bold: true, inverse: selected }),
				Math.min(labelCap, Math.max(0, rowMaxX - x)),
				true,
				palette.ascii,
			);
			const statusStyle = row.isWarning ? palette.style("warning", { bold: true }) : palette.style("accent");
			const statusCap = row.task ? Math.max(18, Math.floor((rowMaxX - x) * 0.45)) : Math.max(0, rowMaxX - x);
			x += canvas.drawText(x, y, `[${row.statusNote}] `, statusStyle, Math.min(statusCap, Math.max(0, rowMaxX - x)), true, palette.ascii);
			if (row.task && x < rowMaxX) {
				const tTitle = taskDisplayTitle(row.task.title, row.task.text);
				const elapsed = formatShortDuration(Math.max(0, state.now - (row.task.startedAt ?? row.task.createdAt)));
				drawPrimaryWithMeta(
					canvas,
					x,
					y,
					rowMaxX,
					tTitle,
					selected ? palette.style("text", { bold: true }) : palette.style("muted"),
					`· ${elapsed}`,
					palette.style("dim"),
					palette.ascii,
				);
			}
			continue;
		}

		const row: TaskTreeRow | undefined = tab === "inflight" ? inflightRows[idx] : historyRows[idx];
		if (!row) break;
		x += canvas.drawText(x, y, marker, selected ? palette.style("accent", { bold: true }) : palette.style("dim"), rowMaxX - x, false, palette.ascii);
		const branch = palette.ascii ? row.branchPrefixAscii : row.branchPrefix;
		if (branch) {
			x += canvas.drawText(x, y, branch, palette.style("borderMuted"), rowMaxX - x, false, palette.ascii);
		}

		if (row.kind === "inflight" && row.inflight) {
			const item = row.inflight;
			const vis = inFlightStateVisual(item, palette, lang);
			const liveTag = row.highlight === "live-in-history" ? pickLang(lang, TXT.tasks.liveTag) : "";
			const badgeStyle = row.highlight === "live-in-history"
				? palette.style("warning", { bold: true })
				: vis.style;
			x += canvas.drawText(x, y, `${liveTag}${vis.icon} ${vis.label} `, badgeStyle, rowMaxX - x, false, palette.ascii);

			const ownerStr = row.depth === 0 && item.assigner !== "user"
				? `${item.assignerLabel} ${arrow} ${item.targetLabel}`
				: item.targetLabel;
			const elapsed = formatDuration(Math.max(0, state.now - (item.startedAt ?? item.createdAt)));
			const wtTag = item.worktreeBranch ? ` ${palette.icons.worktree}` : "";
			const planCountsPart = item.plan?.steps.length
				? ` [${planCounts(item.plan).done}/${planCounts(item.plan).total}]`
				: "";
			const metaPart = `(${ownerStr} · ${elapsed}${planCountsPart}${wtTag})`;
			const titleStyle = selected
				? palette.style("accent", { bold: true, inverse: true })
				: row.highlight === "live-in-history"
					? palette.style("warning", { bold: true })
					: palette.style("text", { bold: row.depth === 0 });
			drawPrimaryWithMeta(canvas, x, y, rowMaxX, row.displayTitle, titleStyle, metaPart, palette.style("dim"), palette.ascii);
		} else if (row.history) {
			const item = row.history;
			const vis = historyOutcomeVisual(item, palette, lang);
			const isGhost = row.highlight === "ghost-closed";
			const stateStyle = isGhost ? palette.style("dim") : vis.style;
			const ghostPrefix = isGhost ? pickLang(lang, TXT.tasks.closedTag) : "";
			x += canvas.drawText(x, y, `${ghostPrefix}${vis.icon} ${vis.label} `, stateStyle, rowMaxX - x, false, palette.ascii);

			const ownerStr = row.depth === 0 && item.assigner !== "user"
				? `${item.assignerLabel} ${arrow} ${item.targetLabel}`
				: item.targetLabel;
			const dur = formatDuration(item.durationMs);
			const wtTag = item.worktreeBranch ? ` ${palette.icons.worktree}` : "";
			const metaPart = `(${ownerStr} · ${dur} · ${formatClock(item.finishedAt)}${wtTag})`;
			const titleStyle = selected
				? palette.style("accent", { bold: true, inverse: true })
				: isGhost
					? palette.style("dim")
					: palette.style("text", { bold: row.depth === 0 });
			drawPrimaryWithMeta(canvas, x, y, rowMaxX, row.displayTitle, titleStyle, metaPart, palette.style("dim"), palette.ascii);
		}
	}
}
