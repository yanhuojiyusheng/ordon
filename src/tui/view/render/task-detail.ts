import { taskDisplayTitle } from "../../../workflow/brief.js";
import { redactCommandSecrets } from "../../../workflow/report.js";
import { planCounts } from "../../../workflow/task-plan.js";
import type { Canvas, CellStyle } from "../canvas.js";
import { formatClock, formatDuration } from "../messages.js";
import type { ViewPalette } from "../palette.js";
import type { TaskTreeRow } from "../task-tree.js";
import { fill, labelPrefix, LIST_SEP, pickLang, type StewardLanguage, TXT, type ViewLabelKey } from "../text.js";
import type { TaskDeliverableView, ViewTaskHistoryItem, ViewTaskItem } from "../types.js";
import { drawPlanStepRow, historyOutcomeVisual, inFlightStateVisual, labelLineStyle, wrapLogLine } from "./shared.js";
import type { DetailVisualRow, LabeledLine } from "./types.js";

/**
 * Shared task detail renderer used by both the global `k` Task Tree panel and the per-role Task List (`t` inside Role Detail).
 * Renders full metadata, live/archived plan steps, full wrapped task contract, and full on-disk deliverable Markdown content.
 * Returns the maximum scroll offset so the caller can clamp its scroll cursor.
 */
export function drawTaskDetailContent(input: {
	canvas: Canvas;
	innerX: number;
	startY: number;
	maxY: number;
	innerW: number;
	palette: ViewPalette;
	lang: StewardLanguage;
	now: number;
	treeRow?: TaskTreeRow;
	liveItem?: ViewTaskItem;
	histItem?: ViewTaskHistoryItem;
	deliverable?: TaskDeliverableView;
	scroll: number;
}): number {
	const { canvas, innerX, startY, maxY, innerW, palette, lang, now, treeRow, liveItem, histItem, deliverable, scroll } = input;
	const selected = liveItem ?? histItem;
	if (!selected) return 0;

	const ascii = palette.ascii;
	const arrow = ascii ? "->" : "→";
	const hLineChar = ascii ? "-" : "─";
	let curY = startY;

	const deptText = selected.department || pickLang(lang, TXT.dept.directBoss);
	const taskTitle = treeRow?.displayTitle ?? taskDisplayTitle(selected.title, selected.text);
	const metaLines: LabeledLine[] = [];
	if (taskTitle) {
		metaLines.push({ labelKey: "title", text: `${labelPrefix(lang, "title")}${taskTitle} (${selected.taskId})` });
	}
	metaLines.push({
		labelKey: "flow",
		text: fill(lang, TXT.tasks.flow, {
			fromLabel: selected.assignerLabel,
			from: selected.assigner,
			arrow,
			toLabel: selected.targetLabel,
			to: selected.target,
			dept: deptText,
		}),
	});
	if (treeRow && treeRow.ancestors.length > 0) {
		const crumb = [
			...treeRow.ancestors.map((a) => `${a.title}(${a.taskId})`),
			fill(lang, TXT.tasks.crumbCurrent, { title: treeRow.title }),
		].join(` ${arrow} `);
		metaLines.push({ labelKey: "taskSource", text: `${labelPrefix(lang, "taskSource")}${crumb}` });
	}
	if (liveItem) {
		const vis = inFlightStateVisual(liveItem, palette, lang);
		const elapsed = formatDuration(Math.max(0, now - (liveItem.startedAt ?? liveItem.createdAt)));
		metaLines.push({
			text: fill(lang, TXT.tasks.status, {
				vis: `${vis.icon} ${vis.label}`,
				elapsed,
				created: formatClock(liveItem.createdAt),
				reported: liveItem.reportedDone ? pickLang(lang, TXT.tasks.reportedDone) : "",
			}),
		});
	} else if (histItem) {
		const vis = historyOutcomeVisual(histItem, palette, lang);
		metaLines.push({
			text: fill(lang, TXT.tasks.outcome, {
				vis: `${vis.icon} ${vis.label}`,
				by: histItem.closedByLabel,
				elapsed: formatDuration(histItem.durationMs),
				finished: formatClock(histItem.finishedAt),
			}),
		});
	}
	const isShowingDeliverable = deliverable
		? deliverable.isDeliverable
		: Boolean(selected.deliverablePath && (!selected.reportPath || selected.reportPath === selected.deliverablePath));
	const delVer = isShowingDeliverable ? (deliverable?.version ?? selected.deliverableVersion) : undefined;
	const delDisplayPath =
		deliverable?.displayPath ??
		(isShowingDeliverable ? selected.deliverablePath : undefined) ??
		selected.reportPath ??
		selected.deliverablePath;
	if (selected.worktreeBranch || delDisplayPath) {
		const parts: string[] = [];
		if (selected.worktreeBranch) parts.push(fill(lang, TXT.tasks.branch, { branch: selected.worktreeBranch }));
		if (delVer !== undefined && delDisplayPath) {
			if (deliverable?.versions && deliverable.versions.length > 1) {
				parts.push(
					fill(lang, TXT.tasks.deliverableVersions, {
						ver: delVer,
						all: deliverable.versions.join(",v"),
						path: delDisplayPath,
					}),
				);
			} else {
				parts.push(fill(lang, TXT.tasks.deliverableMeta, { ver: delVer, path: delDisplayPath }));
			}
		} else if (delDisplayPath) {
			parts.push(fill(lang, TXT.tasks.report, { report: delDisplayPath }));
		}
		metaLines.push({ text: parts.join(" · ") });
	}
	if (treeRow && treeRow.children.length > 0) {
		const kidsSummary = treeRow.children.map((c) => `${c.title}(${c.targetLabel}/${c.stateLabel})`).join(pickLang(lang, LIST_SEP));
		metaLines.push({ text: fill(lang, TXT.tasks.children, { n: treeRow.children.length, list: kidsSummary }) });
	}

	for (const line of metaLines) {
		if (curY > maxY) break;
		canvas.drawText(innerX, curY++, line.text, labelLineStyle(palette, line.labelKey, "muted"), innerW, true, ascii);
	}
	const itemPlan = liveItem?.plan ?? histItem?.plan;
	if (itemPlan?.steps.length && curY <= maxY) {
		const counts = planCounts(itemPlan);
		canvas.drawText(
			innerX,
			curY++,
			fill(lang, TXT.detail.planHead, {
				done: counts.done,
				total: counts.total,
				note: itemPlan.note ? ` · ${itemPlan.note}` : "",
			}),
			palette.style("accent", { bold: true }),
			innerW,
			true,
			ascii,
		);
		for (let i = 0; i < itemPlan.steps.length && curY <= maxY; i++) {
			drawPlanStepRow(canvas, innerX + 1, curY++, Math.max(1, innerW - 1), itemPlan.steps[i]!, i === 0, palette);
		}
	}
	if (curY <= maxY) {
		canvas.drawHLine(innerX, curY++, innerW, hLineChar, palette.style("borderMuted"));
	}

	const bodyRows = Math.max(0, maxY - curY + 1);
	if (bodyRows <= 0) return 0;

	const visualRows: DetailVisualRow[] = [];
	const pushLabeledBlock = (labelKey: ViewLabelKey, text: string, bodyStyle: CellStyle): void => {
		if (visualRows.length > 0) visualRows.push({ text: "", style: palette.style("dim") });
		const prefix = labelPrefix(lang, labelKey);
		const rawLines = text.split(/\r?\n/);
		const headStyle = labelLineStyle(palette, labelKey, "text");
		const firstLine = `${prefix}${rawLines[0] ?? ""}`;
		const firstWrapped = wrapLogLine(firstLine, innerW);
		for (let idx = 0; idx < firstWrapped.length; idx++) {
			visualRows.push({ text: firstWrapped[idx]!, style: idx === 0 ? headStyle : bodyStyle });
		}
		for (let i = 1; i < rawLines.length; i++) {
			const raw = rawLines[i]!;
			if (!raw.trim()) {
				visualRows.push({ text: "", style: bodyStyle });
				continue;
			}
			for (const part of wrapLogLine(raw, innerW)) {
				visualRows.push({ text: part, style: bodyStyle });
			}
		}
	};

	// 1) Task contract body
	const taskText = redactCommandSecrets(selected.text.trim()) || pickLang(lang, TXT.tasks.noBody);
	pushLabeledBlock("taskContent", taskText, palette.style("text"));

	// 2) Persisted deliverable or fallback report content
	if (deliverable && deliverable.lines.length > 0) {
		const icon = ascii ? "+" : "✓";
		const sectionTitle =
			deliverable.isDeliverable && deliverable.version !== undefined
				? `${icon} ${fill(lang, TXT.tasks.deliverableSection, { ver: deliverable.version, path: deliverable.displayPath })}`
				: `${icon} ${fill(lang, TXT.tasks.reportSection, { path: deliverable.displayPath })}`;
		visualRows.push({ text: "", style: palette.style("dim") });
		for (const part of wrapLogLine(sectionTitle, innerW)) {
			visualRows.push({ text: part, style: palette.style("success", { bold: true }) });
		}
		for (const raw of deliverable.lines) {
			if (!raw.trim()) {
				visualRows.push({ text: "", style: palette.style("dim") });
				continue;
			}
			const isHeading = /^#{1,3}\s+/.test(raw);
			const isMeta = /^- (?:Task|Version|Author|Worktree|Created|status|member|session):/i.test(raw);
			const lineStyle = isHeading
				? palette.style("accent", { bold: true })
				: isMeta
					? palette.style("muted")
					: palette.style("text");
			for (const part of wrapLogLine(raw, innerW)) {
				visualRows.push({ text: part, style: lineStyle });
			}
		}
	} else {
		if (liveItem?.lastReportText?.trim()) {
			pushLabeledBlock("lastReport", redactCommandSecrets(liveItem.lastReportText.trim()), palette.style("text"));
		}
		if (histItem?.summary?.trim()) {
			pushLabeledBlock("closeSummary", redactCommandSecrets(histItem.summary.trim()), palette.style("text"));
		}
	}

	// If a deliverable file was shown AND history also carries an explicit custom close summary not already in the deliverable, show it too.
	if (deliverable && histItem?.summary?.trim()) {
		const summaryTrim = redactCommandSecrets(histItem.summary.trim());
		const alreadyInDeliverable = deliverable.lines.join("\n").includes(summaryTrim.slice(0, Math.min(40, summaryTrim.length)));
		if (!alreadyInDeliverable) {
			pushLabeledBlock("closeSummary", summaryTrim, palette.style("muted"));
		}
	}

	const maxOffset = Math.max(0, visualRows.length - bodyRows);
	const clampedScroll = Math.max(0, Math.min(scroll, maxOffset));
	const visible = visualRows.slice(clampedScroll, clampedScroll + bodyRows);
	for (let i = 0; i < visible.length; i++) {
		const row = visible[i]!;
		canvas.drawText(innerX, curY + i, row.text, row.style, innerW, false, ascii);
	}
	return maxOffset;
}
