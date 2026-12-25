import { replaceControlCharacters, sliceByColumn, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { roleLabel } from "../../rack/rack-protocol.js";
import { taskDisplayTitle } from "../../workflow/brief.js";
import { formatCacheRate } from "../../workflow/metrics.js";
import { redactCommandSecrets } from "../../workflow/report.js";
import { planCounts, type TaskPlanSnapshot } from "../../workflow/task-plan.js";
import type { ActiveArrowState } from "./animator.js";
import { type BorderStyle, Canvas, type CellStyle } from "./canvas.js";
import type { CardPlacement, ViewLayout } from "./layout.js";
import {
	filterLabel,
	filterMessages,
	formatClock,
	formatCost,
	formatDuration,
	formatShortDuration,
	formatTokens,
	isMessageRelated,
	messageKindLabel,
	resolveSelectedRelatedIds,
} from "./messages.js";
import { renderSparkline, type ViewPalette } from "./palette.js";
import { type StewardLanguage, fill, labelPrefix, LIST_SEP, pickLang, TXT, type ViewLabelKey } from "./text.js";
import { drawMessageArrows } from "./paths.js";
import {
	buildHistoryTaskTreeRows,
	buildInflightTaskTreeRows,
	buildWaitingTreeRows,
	findTaskHistoryById,
	roleTasksOf,
	type TaskTreeRow,
	type WaitingTreeRow,
} from "./task-tree.js";
import type {
	CardBubble,
	DepartmentView,
	DetailMode,
	GateOutputView,
	MemberView,
	Rect,
	RoleTaskEntry,
	TaskDeliverableView,
	TasksTab,
	TimelineMode,
	TranscriptEntry,
	ViewFilter,
	ViewMessage,
	ViewSnapshot,
	ViewTaskHistoryItem,
	ViewTaskItem,
	ViewWfNode,
	ViewWorkflow,
	WfDetailMode,
} from "./types.js";
import { wfClock, wfNodeVisual, wfStateWord } from "./wf-draw.js";
import { wfStateIcon } from "./wf-layout.js";
import { drawWorkflowCodePane } from "./wf-code.js";
import { countGlobalRunningWorkflows, drawWorkflowsOverview } from "./wf-overview.js";
import { drawWorkflowsPane, type WfPaneGeometry, type WfPaneState, workflowSelectedNode, workflowSelectedTaskId } from "./wf-pane.js";

export interface RenderState {
	now: number;
	selectedId: string | undefined;
	detailId: string | undefined;
	detailScroll: number;
	/** Sub-mode inside the Boss/member detail pane (`"log"` by default; `"tasks"` lists this role's tasks; `"task_detail"` inspects one task). */
	detailMode?: DetailMode;
	/** Selected task index inside `detailMode === "tasks"`. */
	detailTaskCursor?: number;
	/** Vertical scroll offset inside `detailMode === "task_detail"`. */
	detailTaskScroll?: number;
	/** Full structured transcript entries for the open role detail pane (falls back to `recent` when absent). */
	detailTranscript?: readonly TranscriptEntry[];
	/** True when older session history exists before `detailTranscript[0]` and can still be loaded by scrolling up. */
	detailHasMore?: boolean;
	/** True when older session history exists before `detailTranscript[0]` but hit the 64 MB display safety cap. */
	detailHistoryCapped?: boolean;
	/** Whether long tool call arguments & tool results are expanded in the detail pane (`e` toggle). */
	detailExpanded?: boolean;
	/** Loaded deliverable / fallback report content for the currently opened task detail (either in `k` task pane or role task detail). */
	taskDeliverable?: TaskDeliverableView;
	showHelp: boolean;
	tasksOpen?: boolean;
	tasksTab?: TasksTab;
	tasksCursor?: number;
	tasksDetailOpen?: boolean;
	tasksDetailScroll?: number;
	/** Sub-mode inside a Workflows graph node detail (`"output"` = member output or gate log; `"task"` = bound step task). */
	wfDetailMode?: WfDetailMode;
	/** Whether that task detail was opened straight from graph focus (`t`), in which case Esc returns to the graph instead of the output view. */
	wfDetailEnteredViaTask?: boolean;
	/** Whether long tool args & results are expanded inside a Workflows agent node output view (`e` toggle). */
	wfDetailExpanded?: boolean;
	/** Loaded gate log output for a Workflows `{ run }` node detail view. */
	gateOutput?: GateOutputView;
	/** `[5] Workflows` tab state (list cursor, focus, selected node, density override). */
	wf?: WfPaneState;
	/** Written back by the Workflows tab: geometry drawn this frame (click hit-testing, navigation density). */
	wfOut?: { geometry?: WfPaneGeometry };
	/** Motion switch (config `view.motion`): drives the workflow flow dot and running-card breathing. */
	motion?: boolean;
	filter: ViewFilter;
	timelineMode: TimelineMode;
	timelineCursor: number;
	arrows: readonly ActiveArrowState[];
	/** Staged / queued messages not yet launched; their targets keep arrival bubbles suppressed until their arrow arrives. */
	pendingMessages?: readonly ViewMessage[];
	/** UI language: passed through from `ViewConfig.language` (defaults to en; zh keeps the legacy Chinese wording verbatim). */
	lang?: StewardLanguage;
	/**
	 * Upper bound of "how much further can still be scrolled" written back during rendering: the detail view sets it when done drawing and
	 * callers clamp detailScroll / tasksDetailScroll / detailTask back into range so that overscrolling does not take a dozen key presses to recover.
	 */
	scrollLimits?: { detail: number; tasksDetail: number; detailTask?: number };
}

/** Render the view snapshot, layout and active arrows onto a 2D character canvas and return fixed-row ANSI text. */
export function renderViewToCanvas(
	inputSnapshot: ViewSnapshot,
	layout: ViewLayout,
	palette: ViewPalette,
	state: RenderState,
): Canvas {
	let snapshot = inputSnapshot;
	const canvas = new Canvas(layout.width, layout.height);
	// Recompute the scroll bounds every frame: a detail view not drawn this frame gets a bound of 0 (i.e. back to the top).
	if (state.scrollLimits) {
		state.scrollLimits.detail = 0;
		state.scrollLimits.tasksDetail = 0;
		state.scrollLimits.detailTask = 0;
	}
	const allDeptNames = snapshot.departments.map((d) => d.name).filter(Boolean);
	const selectedRelatedIds = resolveSelectedRelatedIds(state.selectedId, snapshot.departments);

	// Collect the targets that should light up on takeoff and flash on arrival; any arrow target passing the filter does not draw its bubble during takeoff/flight (live view and `r` replay share one animation path) but does after arrival.
	const glowingIds = new Set<string>();
	const flashingIds = new Set<string>();
	const inFlightTargets = new Set<string>();
	for (const arrow of state.arrows) {
		if (!passesFilter(arrow.msg, state.filter, state.selectedId, selectedRelatedIds)) continue;
		if (arrow.sourceGlow) glowingIds.add(arrow.msg.from);
		if (arrow.targetFlash) flashingIds.add(arrow.msg.to);
		if (arrow.phase === "launch" || arrow.phase === "fly") inFlightTargets.add(arrow.msg.to);
	}
	if (state.pendingMessages?.length) {
		for (const msg of state.pendingMessages) {
			if (passesFilter(msg, state.filter, state.selectedId, selectedRelatedIds)) {
				inFlightTargets.add(msg.to);
			}
		}
	}
	if (inFlightTargets.size > 0) {
		// Preserve the snapshot's null-prototype bubble table while filtering (a plain `{ ...snapshot.bubbles }` would reset it).
		const bubbles = Object.assign(Object.create(null) as Record<string, CardBubble>, snapshot.bubbles);
		for (const id of inFlightTargets) delete bubbles[id];
		snapshot = { ...snapshot, bubbles };
	}

	drawTopBar(canvas, snapshot, layout, palette, state);
	drawFrame(canvas, layout, palette);
	drawTopNodes(canvas, snapshot, layout, palette, state, glowingIds, flashingIds);
	drawBusLine(canvas, layout, palette);

	const mainView = !state.tasksOpen && !state.detailId && layout.mode !== "list";
	if (state.tasksOpen) {
		drawTasksPane(canvas, snapshot, layout, palette, state);
	} else if (state.detailId) {
		drawDetailPane(canvas, snapshot, layout, palette, state, allDeptNames);
	} else if (layout.mode === "list") {
		drawListMode(canvas, snapshot, layout, palette, state, allDeptNames);
	} else {
		drawDepartments(canvas, snapshot, layout, palette, state, allDeptNames, glowingIds, flashingIds);
		drawMessageArrows(
			canvas,
			layout,
			palette,
			state.arrows,
			state.selectedId,
			(msg) => passesFilter(msg, state.filter, state.selectedId, selectedRelatedIds),
			selectedRelatedIds,
		);
	}
	drawBusLabel(canvas, layout, palette, mainView ? state : undefined, selectedRelatedIds);

	if (layout.recallBar) drawRecallBar(canvas, snapshot, layout.recallBar, palette, state.now, state.lang ?? "en");
	if (layout.timelineRect) drawTimeline(canvas, snapshot, layout.timelineRect, palette, state, selectedRelatedIds);
	drawBottomBar(canvas, snapshot, layout, palette, state);

	if (state.showHelp) drawHelpOverlay(canvas, layout, palette, state.lang ?? "en");

	return canvas;
}

export function renderViewLines(
	snapshot: ViewSnapshot,
	layout: ViewLayout,
	palette: ViewPalette,
	state: RenderState,
): string[] {
	return renderViewToCanvas(snapshot, layout, palette, state).toLines();
}

function passesFilter(
	msg: ViewMessage,
	filter: ViewFilter,
	selectedId: string | undefined,
	relatedIds?: ReadonlySet<string>,
): boolean {
	if (filter === "no-system") return msg.kind !== "system";
	if (filter === "work") {
		return (
			msg.kind === "assign" ||
			msg.kind === "talk" ||
			msg.kind === "finish" ||
			msg.kind === "receipt" ||
			msg.kind === "report" ||
			msg.kind === "escalate"
		);
	}
	if (filter === "selected" && selectedId) return isMessageRelated(msg, selectedId, relatedIds);
	return true;
}

/**
 * Structured label line: body and "label" both come from the bilingual literals, and coloring is decided by `labelKey`,
 * with no more prefix matching such as `startsWith("task brief:")` on the line start (en and zh share the same decision token).
 */
interface LabeledLine {
	labelKey?: ViewLabelKey;
	text: string;
}

/** Coloring of label lines: accent family means section heading, `flow` bolds the body, everything else uses the `fallback` base. */
function labelLineStyle(palette: ViewPalette, labelKey: ViewLabelKey | undefined, fallback: "text" | "muted"): CellStyle {
	switch (labelKey) {
		case "chain":
		case "taskContent":
		case "lastReport":
		case "closeSummary":
		case "title":
		case "taskSource":
			return palette.style("accent", { bold: true });
		case "deliverable":
			return palette.style("success", { bold: true });
		case "flow":
			return palette.style("text", { bold: true });
		case "node":
			return palette.style("text");
		default:
			return palette.style(fallback);
	}
}

/** Wrap a whole "label + body" block, carrying labelKey on the first line only (a prefix fragment left by a narrow-window truncation still belongs to that line, so its coloring is kept). */
function wrapLabeledLines(
	labelKey: ViewLabelKey | undefined,
	text: string,
	innerW: number,
	lang: StewardLanguage,
	ascii: boolean,
): LabeledLine[] {
	const prefix = labelKey ? labelPrefix(lang, labelKey) : "";
	const lines = wrapMultiParagraphs(`${prefix}${text}`, innerW, ascii);
	return lines.map((line, idx) => (idx === 0 && labelKey ? { labelKey, text: line } : { text: line }));
}

function phaseLabel(phase: string, lang: StewardLanguage = "en"): string {
	switch (phase) {
		case "drafting":
			return pickLang(lang, TXT.draft.drafting);
		case "confirmed":
			return pickLang(lang, TXT.draft.confirmed);
		case "cancelled":
			return pickLang(lang, TXT.draft.cancelled);
		default:
			return pickLang(lang, TXT.draft.idle);
	}
}

function drawTopBar(
	canvas: Canvas,
	snapshot: ViewSnapshot,
	layout: ViewLayout,
	palette: ViewPalette,
	state: RenderState,
): void {
	const { w } = layout.topBar;
	const borderStyle = palette.style("borderMuted");
	const lang = state.lang ?? "en";
	const hChar = palette.ascii ? "-" : "─";
	canvas.setCell(0, 0, palette.ascii ? "+" : "╭", borderStyle);
	canvas.drawHLine(1, 0, Math.max(0, w - 2), hChar, borderStyle);
	canvas.setCell(w - 1, 0, palette.ascii ? "+" : "╮", borderStyle);

	const rightText = ` ${formatCost(snapshot.totalCost)} · ${formatTokens(snapshot.totalTokens)} ${hChar} ${formatClock(state.now)} `;
	const rightW = Math.min(visibleWidth(rightText), Math.floor(w / 2));
	const rightX = Math.max(2, w - 1 - rightW);
	canvas.drawText(rightX, 0, rightText, palette.style("muted"), rightW, false, palette.ascii);

	let x = 2;
	const maxLeftX = Math.max(x, rightX - 1);
	x += canvas.drawText(x, 0, ` pi-steward · ${snapshot.project} `, palette.style("accent", { bold: true }), maxLeftX - x, true, palette.ascii);

	const alertIcon = palette.ascii ? "!" : "⚠";
	const alertBadge = snapshot.alertCount > 0 ? ` ${alertIcon}${snapshot.alertCount} ` : undefined;
	const alertBadgeW = alertBadge ? visibleWidth(alertBadge) : 0;

	const taskBadge = snapshot.tasks.length > 0
		? fill(lang, state.tasksOpen ? TXT.topBar.tasksOpen : TXT.topBar.tasksIdle, { n: snapshot.tasks.length })
		: undefined;
	// Reserve the real width of whichever badges fit before laying out the title: reserving unconditionally would
	// push the title budget <= 0 when a badge cannot fit, while omitting alertBadgeW lets an alert push taskBadge off.
	const taskBadgeW = taskBadge ? visibleWidth(taskBadge) : 0;
	const avail = maxLeftX - x;
	const reserveAlertW = alertBadge && avail >= alertBadgeW ? alertBadgeW : 0;
	const reserveTaskW = taskBadge && avail - reserveAlertW >= taskBadgeW ? taskBadgeW : 0;
	const titleBudget = avail - reserveAlertW - reserveTaskW;

	if (snapshot.taskTitle && titleBudget > 6) {
		const bossCounts = snapshot.boss.plan?.steps.length ? planCounts(snapshot.boss.plan) : undefined;
		const tag = bossCounts
			? fill(lang, TXT.unit.steps, bossCounts)
			: snapshot.draftPhase
				? phaseLabel(snapshot.draftPhase, lang)
				: undefined;
		const taskStr = `${hChar} ${snapshot.taskTitle}${tag ? ` (${tag})` : ""} `;
		x += canvas.drawText(x, 0, taskStr, palette.style("text"), titleBudget, true, palette.ascii);
	}

	if (alertBadge && x + alertBadgeW <= maxLeftX) {
		const blink = Math.floor(state.now / 500) % 2 === 0;
		const alertStyle = palette.style("warning", { bold: true, inverse: blink });
		x += canvas.drawText(x, 0, alertBadge, alertStyle, maxLeftX - x, false, palette.ascii);
	}

	if (taskBadge && x + taskBadgeW <= maxLeftX) {
		const taskStyle = state.tasksOpen
			? palette.style("accent", { bold: true, inverse: true })
			: palette.style("success", { bold: true });
		x += canvas.drawText(x, 0, taskBadge, taskStyle, maxLeftX - x, false, palette.ascii);
	}
}

function drawTopNodes(
	canvas: Canvas,
	snapshot: ViewSnapshot,
	layout: ViewLayout,
	palette: ViewPalette,
	state: RenderState,
	glowingIds: ReadonlySet<string>,
	flashingIds: ReadonlySet<string>,
): void {
	const { userNode, bossCard, systemNode, mode } = layout;
	const lang = state.lang ?? "en";

	// Top-left "(you)" node.
	if (mode !== "list" && userNode.w >= 4) {
		const userGlow = glowingIds.has("user");
		const style = userGlow ? palette.style("text", { bold: true, inverse: true }) : palette.style("text", { bold: true });
		canvas.drawText(userNode.x, userNode.y, fill(lang, TXT.node.youParen, {}), style, userNode.w, false, palette.ascii);
	}

	// Top-right "⚙ steward" system node (dedicated system color).
	if (mode !== "list" && systemNode.w >= 4) {
		const sysActive = glowingIds.has("system") || flashingIds.has("system");
		const style = palette.systemStyle({ bold: true, inverse: sysActive });
		const label = systemNode.w >= 10 ? `${palette.icons.system} steward` : `${palette.icons.system} sys`;
		canvas.drawText(systemNode.x, systemNode.y, label, style, systemNode.w, true, palette.ascii);
	}

	// Centered BOSS card.
	const boss = snapshot.boss;
	const selected = state.selectedId === "boss";
	const glow = glowingIds.has("boss");
	const flash = flashingIds.has("boss");
	const bubble = snapshot.bubbles.boss;
	const activeBubble = bubble && bubble.expiresAt > state.now ? bubble : undefined;
	const bubbleVis = activeBubble ? palette.messageVisual(activeBubble.msg.kind, activeBubble.msg.ok) : undefined;
	const borderStyle: CellStyle = flash
		? palette.style("warning", { bold: true, inverse: true })
		: bubbleVis
			? { fg: bubbleVis.style.fg, bold: true }
			: glow || selected
				? palette.style("warning", { bold: true })
				: palette.style("warning");
	const borderKind: BorderStyle = selected ? "heavy" : "rounded";

	let stateText: string;
	let stateStyle: CellStyle;
	if (!boss.inMode) {
		stateText = pickLang(lang, TXT.boss.notInMode);
		stateStyle = palette.style("muted");
	} else if (boss.state === "running") {
		const spinIdx = Math.floor(state.now / 100) % palette.icons.spinner.length;
		const elapsed = boss.runStartedAt !== undefined ? Math.max(0, state.now - boss.runStartedAt) : 0;
		const dur = boss.runStartedAt !== undefined ? ` ${formatDuration(elapsed)}` : "";
		stateText = fill(lang, TXT.boss.thinking, { icon: palette.icons.spinner[spinIdx]!, dur });
		stateStyle = palette.style("success", { bold: true });
	} else if (boss.state === "waiting") {
		const waitStart = boss.waitStartedAt ?? boss.lastEventAt;
		const waited = Math.max(0, state.now - waitStart);
		const waitIcon = palette.ascii ? "~" : "◌";
		stateText = fill(lang, TXT.boss.waiting, { icon: waitIcon, dur: formatDuration(waited) });
		stateStyle = palette.style("accent");
	} else {
		const idleIcon = palette.ascii ? "o" : "○";
		const idleMs = Math.max(0, state.now - boss.lastEventAt);
		stateText = fill(lang, TXT.boss.idle, { icon: idleIcon, dur: formatShortDuration(idleMs) });
		stateStyle = palette.style("dim");
	}

	const shortModel = boss.model ? boss.model.split("/").pop() : undefined;
	const bossPlanCounts = boss.plan?.steps.length ? planCounts(boss.plan) : undefined;
	const titleParts = [`${palette.icons.boss} BOSS${bossPlanCounts ? ` [${bossPlanCounts.done}/${bossPlanCounts.total}]` : ""}`];
	if (shortModel) titleParts.push(shortModel);
	const rightTitle = boss.pendingHint ? `${palette.icons.pending} ${boss.pendingHint}` : stateText;
	const rightStyle = boss.pendingHint ? palette.style("warning", { bold: true }) : stateStyle;

	canvas.drawBox(bossCard.x, bossCard.y, bossCard.w, bossCard.h, borderStyle, {
		kind: borderKind,
		title: ` ${titleParts.join(" · ")} `,
		titleStyle: palette.style("warning", { bold: true }),
		rightTitle: ` ${rightTitle} `,
		rightTitleStyle: rightStyle,
		fill: true,
		ascii: palette.ascii,
	});

	const innerX = bossCard.x + 2;
	const innerW = Math.max(1, bossCard.w - 4);
	const bodyRows = Math.max(0, bossCard.h - 2);
	if (bodyRows === 0) return;

	if (activeBubble) {
		drawCardMessageOverlay(canvas, innerX, bossCard.y + 1, innerW, bodyRows, activeBubble, palette, lang);
		return;
	}

	// When a pendingHint takes the top-right corner, fold the state into the first row; if boss is waiting, faintly hint whom it waits for.
	let rowOffset = 0;
	if (boss.pendingHint && bodyRows >= 2) {
		canvas.drawText(
			innerX,
			bossCard.y + 1,
			stateText,
			stateStyle,
			innerW,
			true,
			palette.ascii,
		);
		rowOffset = 1;
	} else if (boss.state === "waiting" && boss.waitingOn?.length && bodyRows >= 2) {
		const waitIcon = palette.ascii ? "~" : "◌";
		const hint = fill(lang, TXT.boss.waitingOn, { icon: waitIcon, who: boss.waitingOn.join(pickLang(lang, LIST_SEP)) });
		canvas.drawText(innerX, bossCard.y + 1, hint, palette.style("dim"), innerW, true, palette.ascii);
		rowOffset = 1;
	}

	// When the boss has an execution plan and the card is tall enough, give the first row a plan progress line: `plan 1/3 · ● current step` (the full step tree is under p).
	if (boss.plan?.steps.length && bossPlanCounts && bodyRows - rowOffset >= 3) {
		const current =
			boss.plan.steps.find((step) => step.status === "in_progress") ?? boss.plan.steps.find((step) => step.status === "pending");
		const y = bossCard.y + 1 + rowOffset;
		let px = innerX;
		const end = innerX + innerW;
		px += canvas.drawText(px, y, fill(lang, TXT.boss.planProgress, bossPlanCounts), palette.style("accent", { bold: true }), end - px, true, palette.ascii);
		if (current && px < end) {
			const icon = current.status === "in_progress" ? (palette.ascii ? "*" : "●") : palette.ascii ? "o" : "○";
			px += canvas.drawText(px, y, " · ", palette.style("dim"), end - px, false, palette.ascii);
			px += canvas.drawText(px, y, `${icon} `, palette.style(current.status === "in_progress" ? "warning" : "dim", { bold: true }), end - px, false, palette.ascii);
			canvas.drawText(px, y, current.title, palette.style("text"), end - px, true, palette.ascii);
		} else if (!current && px < end) {
			canvas.drawText(px, y, pickLang(lang, TXT.boss.planAllDone), palette.style("success"), end - px, true, palette.ascii);
		}
		rowOffset += 1;
	}

	const outputRows = bodyRows - rowOffset;
	const lines: string[] = [];
	for (const line of boss.recent) lines.push(line);
	if (boss.liveTail) {
		const cursor = boss.state === "running" && Math.floor(state.now / 400) % 2 === 0 ? (palette.ascii ? "_" : "▍") : "";
		lines.push(boss.liveTail + cursor);
	}
	const tailLines = lines.slice(-outputRows);

	for (let i = 0; i < outputRows; i++) {
		const y = bossCard.y + 1 + rowOffset + i;
		const text = tailLines[i];
		if (!text) {
			if (i === 0 && tailLines.length === 0) {
				const hint = boss.state === "running" ? pickLang(lang, TXT.boss.thinkingHint) : pickLang(lang, TXT.boss.idleHint);
				canvas.drawText(innerX, y, hint, palette.style("dim"), innerW, true, palette.ascii);
			}
			continue;
		}
		const isTool = text.startsWith("▸ ");
		const isLast = i === tailLines.length - 1;
		const st = isTool ? palette.style("accent") : isLast ? palette.style("text") : palette.style("dim");
		canvas.drawText(innerX, y, text, st, innerW, true, palette.ascii);
	}
}

function wrapDisplayLines(text: string, width: number, maxRows: number, ascii: boolean): string[] {
	if (maxRows <= 0 || width <= 0) return [];
	const clean = text.trim();
	if (!clean) return [];
	const out: string[] = [];
	let rest = clean;
	while (rest && out.length < maxRows) {
		if (visibleWidth(rest) <= width) {
			out.push(rest);
			break;
		}
		if (out.length === maxRows - 1) {
			const ellipsis = ascii ? "..." : "…";
			const ellW = visibleWidth(ellipsis);
			const slice = sliceByColumn(rest, 0, Math.max(1, width - ellW), true).trimEnd();
			out.push(`${slice}${ellipsis}`);
			break;
		}
		const chunk = sliceByColumn(rest, 0, width, true);
		if (!chunk) break;
		out.push(chunk);
		rest = rest.slice(chunk.length).trimStart();
	}
	return out;
}

/** Borrow the target card's inner area for the bubble's lifetime to show message source, type and wrapped body; truncate once the body exceeds the card's inner width or available rows. */
function drawCardMessageOverlay(
	canvas: Canvas,
	x: number,
	y: number,
	w: number,
	h: number,
	bubble: CardBubble,
	palette: ViewPalette,
	lang: StewardLanguage = "en",
): void {
	if (h <= 0 || w <= 0) return;
	const msgVis = palette.messageVisual(bubble.msg.kind, bubble.msg.ok);
	const bodyText = bubble.text ?? bubble.msg.detail ?? bubble.msg.summary;
	const kindText = messageKindLabel(bubble.msg.kind, bubble.msg.ok, lang);
	// The system message source label already carries `⚙`; drop one when it duplicates the type icon (`⚙ from steward` rather than `⚙ from ⚙ steward`).
	const fromLabel = bubble.msg.fromLabel.startsWith(`${msgVis.headChar} `)
		? bubble.msg.fromLabel.slice(msgVis.headChar.length + 1)
		: bubble.msg.fromLabel;

	if (h === 1) {
		const single = `${msgVis.headChar} ${fromLabel}·${kindText}: ${bodyText}`;
		canvas.drawText(x, y, single, { ...msgVis.style, bold: true }, w, true, palette.ascii);
		return;
	}

	const header = fill(lang, TXT.message.from, { head: msgVis.headChar, from: fromLabel, kind: kindText });
	canvas.drawText(x, y, header, { ...msgVis.style, bold: true }, w, true, palette.ascii);

	const wrapped = wrapDisplayLines(bodyText, w, h - 1, palette.ascii);
	for (let i = 0; i < wrapped.length; i++) {
		canvas.drawText(x, y + 1 + i, wrapped[i]!, palette.style("text"), w, true, palette.ascii);
	}
}

/** The two vertical lines of the outer frame (top bar, timeline header and bottom bar each draw their own corners). */
function drawFrame(canvas: Canvas, layout: ViewLayout, palette: ViewPalette): void {
	const style = palette.style("borderMuted");
	const v = palette.ascii ? "|" : "│";
	const len = Math.max(0, layout.height - 2);
	canvas.drawVLine(0, 1, len, v, style);
	canvas.drawVLine(layout.width - 1, 1, len, v, style);
}

function drawBusLine(canvas: Canvas, layout: ViewLayout, palette: ViewPalette): void {
	if (layout.busY === undefined) return;
	const y = layout.busY;
	const busChar = palette.ascii ? "=" : "═";
	const busStyle = palette.style("borderMuted");
	canvas.drawHLine(1, y, Math.max(0, layout.width - 2), busChar, busStyle);
	// Both ends of the bus connect to the outer frame.
	canvas.setCell(0, y, palette.ascii ? "+" : "╞", busStyle);
	canvas.setCell(layout.width - 1, y, palette.ascii ? "+" : "╡", busStyle);
}

/**
 * Label slot at the right end of the bus:
 * - while messages are in flight it shows the newest one as "sender → receiver · type", colored like the arrow;
 * - otherwise it shows "message bus".
 */
function drawBusLabel(
	canvas: Canvas,
	layout: ViewLayout,
	palette: ViewPalette,
	state: RenderState | undefined,
	selectedRelatedIds?: ReadonlySet<string>,
): void {
	if (layout.busY === undefined || layout.width < 30) return;
	const y = layout.busY;
	const ascii = palette.ascii;
	const arrowR = palette.icons.arrow.right;
	const lang: StewardLanguage = state?.lang ?? "en";
	let segs: Array<[string, CellStyle]> = [[pickLang(lang, TXT.message.busLabel), palette.style("dim")]];
	if (state) {
		const flying = state.arrows
			.filter((a) => a.phase !== "afterglow" && passesFilter(a.msg, state.filter, state.selectedId, selectedRelatedIds))
			.sort((a, b) => b.msg.ts - a.msg.ts)[0];
		if (flying) {
			const vis = palette.messageVisual(flying.msg.kind, flying.msg.ok);
			const kind = messageKindLabel(flying.msg.kind, flying.msg.ok, lang);
			const more = state.arrows.length > 1 ? ` +${state.arrows.length - 1}` : "";
			segs = [
				[` ${arrowR} ${flying.msg.fromLabel} ${ascii ? "->" : "→"} ${flying.msg.toLabel} `, { ...vis.style, bold: true }],
				[`· ${kind}${flying.count > 1 ? ` ×${flying.count}` : ""}${more} `, palette.style("muted")],
			];
		}
	}
	const maxW = Math.max(10, Math.floor(layout.width * 0.6));
	const total = Math.min(maxW, segs.reduce((sum, [text]) => sum + visibleWidth(text), 0));
	let x = Math.max(2, layout.width - total - 4);
	const end = x + total;
	for (const [text, style] of segs) {
		if (x >= end) break;
		x += canvas.drawText(x, y, text, style, end - x, true, ascii);
	}
}

function drawDepartments(
	canvas: Canvas,
	snapshot: ViewSnapshot,
	layout: ViewLayout,
	palette: ViewPalette,
	state: RenderState,
	allDeptNames: readonly string[],
	glowingIds: ReadonlySet<string>,
	flashingIds: ReadonlySet<string>,
): void {
	const lang = state.lang ?? "en";
	if (snapshot.departments.length === 0) {
		const msg = pickLang(lang, TXT.dept.noMembers);
		const cx = Math.max(2, Math.floor((layout.width - visibleWidth(msg)) / 2));
		const cy = layout.deptArea.y + Math.floor(layout.deptArea.h / 2);
		canvas.drawText(cx, cy, msg, palette.style("muted"), layout.deptArea.w, true, palette.ascii);
		return;
	}

	const hDash = palette.ascii ? "-" : "┄";
	const poolRoleLetterOf = (role: string | undefined): string => {
		if (role === "worker") return "W";
		if (role === "reviewer") return "R";
		if (role === "explorer") return "E";
		return "";
	};
	for (const col of layout.columns) {
		const isPool = col.dept.kind === "pool";
		const deptStyle = palette.deptStyle(col.dept.name, allDeptNames, { bold: true });
		const depth = col.dept.depth ?? (col.dept.name ? 1 : 0);
		const treePrefix = depth > 1 ? (palette.ascii ? "+- " : "└─ ") : "";
		const parentSuffix = col.dept.parent
			? (palette.ascii ? ` <-${col.dept.parent}` : ` ↖${col.dept.parent}`)
			: "";
		let parts: string[];
		if (isPool) {
			const roleLetter = poolRoleLetterOf(col.dept.poolRole);
			const tempWord = col.dept.temporary ? pickLang(lang, { en: "temp", zh: "临时" }) : "";
			const tagBits = [roleLetter, tempWord].filter(Boolean);
			const tag = tagBits.length > 0 ? ` [${tagBits.join("·")}]` : "";
			const countText =
				col.dept.runningCount > 0
					? `${palette.ascii ? "*" : "●"}${col.dept.runningCount}/${col.dept.members.length}`
					: String(col.dept.members.length);
			parts = [`${treePrefix}${palette.icons.pool} ${col.dept.label}${tag}${parentSuffix} ${countText}`];
			if (col.dept.alertCount > 0) parts.push(`${palette.ascii ? "!" : "⚠"}${col.dept.alertCount}`);
			if (col.dept.queuedCount && col.dept.queuedCount > 0) {
				parts.push(fill(lang, TXT.dept.poolQueued, { n: col.dept.queuedCount }));
			}
		} else {
			const tempBadge = col.dept.temporary ? pickLang(lang, { en: " [temp]", zh: " [临时]" }) : "";
			parts = [
				`${treePrefix}${col.dept.label}${tempBadge}${parentSuffix} ${fill(lang, TXT.unit.people, { n: col.dept.members.length })}`,
			];
			if (col.dept.runningCount > 0) parts.push(`${palette.ascii ? "*" : "●"}${col.dept.runningCount}`);
			if (col.dept.alertCount > 0) parts.push(`${palette.ascii ? "!" : "⚠"}${col.dept.alertCount}`);
		}
		const header = ` ${parts.join(" ")} `;
		canvas.drawHLine(col.x, col.headerY, col.w, hDash, palette.deptStyle(col.dept.name, allDeptNames, { dim: true }));
		canvas.drawText(col.x + 1, col.headerY, header, deptStyle, Math.max(1, col.w - 2), true, palette.ascii);
	}

	// Department page badge: drawn at the left end of the bus (the right end of the header row is kept for off-screen direction markers).
	if (layout.totalPages > 1 && layout.busY !== undefined) {
		const pageLabel = palette.ascii
			? ` < ${layout.page + 1}/${layout.totalPages} > `
			: ` ‹ ${layout.page + 1}/${layout.totalPages} › `;
		const pw = visibleWidth(pageLabel);
		canvas.drawText(3, layout.busY, pageLabel, palette.style("accent", { bold: true }), pw, false, palette.ascii);
	}

	const cardsTop = layout.deptArea.y + 1;
	const cardsClipH = Math.max(0, layout.deptArea.h - 1);
	canvas.withClip(
		{ x: 1, y: cardsTop, w: Math.max(0, layout.width - 2), h: cardsClipH },
		() => {
			for (const card of layout.cards) {
				if (card.isVacancy) {
					drawVacancyCard(canvas, card, palette, allDeptNames, lang);
				} else if (card.isPoolHub && card.poolDept) {
					drawPoolHubCard(
						canvas,
						card,
						card.poolDept,
						snapshot,
						layout,
						palette,
						state,
						allDeptNames,
						glowingIds,
						flashingIds,
					);
				} else if (card.member) {
					drawMemberCard(
						canvas,
						card,
						card.member,
						snapshot,
						layout,
						palette,
						state,
						allDeptNames,
						glowingIds,
						flashingIds,
						false,
					);
				}
			}
		},
	);

	// Draw the vertical scroll hint after the cards so partially visible cards peeking from the bottom do not cover it.
	if (layout.maxScrollY > 0) {
		const scrollTag = ` ${layout.scrollY > 0 ? "↑" : ""}${layout.scrollY < layout.maxScrollY ? "↓" : ""} `;
		const sw = visibleWidth(scrollTag);
		canvas.drawText(
			Math.max(1, layout.width - sw - 1),
			layout.deptArea.y + layout.deptArea.h - 1,
			scrollTag,
			palette.style("dim"),
			sw,
			false,
			palette.ascii,
		);
	}
}

function drawVacancyCard(
	canvas: Canvas,
	card: CardPlacement,
	palette: ViewPalette,
	allDeptNames: readonly string[],
	lang: StewardLanguage = "en",
): void {
	const style = palette.deptStyle(card.deptName, allDeptNames, { dim: true });
	const { x, y, w, h } = card.rect;
	canvas.drawBox(x, y, w, h, style, { kind: "dashed", fill: true, ascii: palette.ascii });
	const count = card.handoverCount ?? 0;
	const text = count > 0
		? fill(lang, TXT.dept.vacancyHandover, { n: count })
		: pickLang(lang, TXT.dept.vacancy);
	const row = y + Math.floor(h / 2);
	canvas.drawText(x + 2, row, text, palette.style("warning", { dim: count === 0 }), Math.max(1, w - 4), true, palette.ascii);
}

function drawPoolHubCard(
	canvas: Canvas,
	card: CardPlacement,
	dept: DepartmentView,
	snapshot: ViewSnapshot,
	layout: ViewLayout,
	palette: ViewPalette,
	state: RenderState,
	allDeptNames: readonly string[],
	glowingIds: ReadonlySet<string>,
	flashingIds: ReadonlySet<string>,
): void {
	const lang = state.lang ?? "en";
	const { x, y, w, h } = card.rect;
	const selected = state.selectedId === card.id;
	const glow = glowingIds.has(card.id);
	const flash = flashingIds.has(card.id);
	const bubble = snapshot.bubbles[card.id];
	const activeBubble = bubble && bubble.expiresAt > state.now ? bubble : undefined;
	const bubbleVis = activeBubble ? palette.messageVisual(activeBubble.msg.kind, activeBubble.msg.ok) : undefined;
	const queuedCount = dept.queuedCount ?? 0;
	const totalMembers = dept.members.length;
	const idleMembers = Math.max(0, totalMembers - dept.runningCount);
	const deptBorder = palette.deptStyle(card.deptName, allDeptNames);
	const hubTitle = `${palette.icons.pool} ${pickLang(lang, TXT.dept.poolHub)}`;
	const statusText =
		totalMembers === 0
			? pickLang(lang, TXT.dept.emptyPool)
			: queuedCount > 0
				? fill(lang, TXT.dept.poolQueueStatus, { n: queuedCount })
				: idleMembers > 0
					? fill(lang, TXT.dept.poolReady, { idle: idleMembers, total: totalMembers })
					: pickLang(lang, TXT.dept.poolAllBusy);
	const statusStyle =
		queuedCount > 0 ? palette.style("warning", { bold: true }) : palette.style("dim");

	if (layout.mode === "compact") {
		const barStyle: CellStyle = flash
			? { ...deptBorder, bold: true, inverse: true }
			: selected
				? palette.style("accent", { bold: true })
				: bubbleVis
					? { fg: bubbleVis.style.fg, bold: true }
					: glow
						? { ...deptBorder, bold: true }
						: deptBorder;
		const bar = palette.ascii ? "|" : "▌";
		canvas.setCell(x, y, bar, barStyle);
		canvas.setCell(x, y + 1, bar, barStyle);

		if (activeBubble && bubbleVis) {
			const kindText = messageKindLabel(activeBubble.msg.kind, activeBubble.msg.ok, lang);
			const head = `${bubbleVis.headChar} ${dept.label} ← ${activeBubble.msg.fromLabel}·${kindText}`;
			canvas.drawText(x + 2, y, head, { ...bubbleVis.style, bold: true }, Math.max(1, w - 2), true, palette.ascii);
			canvas.drawText(
				x + 2,
				y + 1,
				activeBubble.text ?? activeBubble.msg.detail ?? activeBubble.msg.summary,
				palette.style("text"),
				Math.max(1, w - 2),
				true,
				palette.ascii,
			);
			return;
		}

		const head = queuedCount > 0 ? `${hubTitle} · ${fill(lang, TXT.dept.poolQueued, { n: queuedCount })}` : hubTitle;
		const headStyle: CellStyle = flash
			? { ...deptBorder, bold: true, inverse: true }
			: selected
				? palette.style("accent", { bold: true, inverse: true })
				: { ...deptBorder, bold: glow || queuedCount > 0 };
		canvas.drawText(x + 2, y, head, headStyle, Math.max(1, w - 2), true, palette.ascii);
		canvas.drawText(x + 2, y + 1, statusText, statusStyle, Math.max(1, w - 2), true, palette.ascii);
		return;
	}

	let borderStyle: CellStyle =
		totalMembers === 0 && queuedCount === 0
			? palette.deptStyle(card.deptName, allDeptNames, { dim: true })
			: deptBorder;
	let borderKind: BorderStyle = "single";
	if (bubbleVis) {
		borderStyle = { fg: bubbleVis.style.fg, bold: true, dim: false };
	}
	if (glow) {
		borderStyle = { ...borderStyle, bold: true, dim: false };
	}
	if (selected) {
		borderStyle = palette.style("accent", { bold: true });
		borderKind = "heavy";
	}
	if (flash) {
		borderStyle = { ...borderStyle, bold: true, inverse: true, dim: false };
	}

	canvas.drawBox(x, y, w, h, borderStyle, {
		kind: borderKind,
		title: ` ${hubTitle} `,
		titleStyle: selected ? palette.style("accent", { bold: true }) : { ...deptBorder, bold: true },
		fill: true,
		ascii: palette.ascii,
	});

	if (h < 3) return;
	const innerX = x + 2;
	const innerW = Math.max(1, w - 4);
	if (activeBubble) {
		drawCardMessageOverlay(canvas, innerX, y + 1, innerW, 1, activeBubble, palette, lang);
		return;
	}
	canvas.drawText(innerX, y + 1, statusText, statusStyle, innerW, true, palette.ascii);
}

function drawMemberCard(
	canvas: Canvas,
	card: CardPlacement,
	member: MemberView,
	snapshot: ViewSnapshot,
	layout: ViewLayout,
	palette: ViewPalette,
	state: RenderState,
	allDeptNames: readonly string[],
	glowingIds: ReadonlySet<string>,
	flashingIds: ReadonlySet<string>,
	/** Dim cards without a link (the main view always passes false, keeping the layout interface). */
	dimmed = false,
): void {
	const lang = state.lang ?? "en";
	const tr = snapshot.transitions[member.name];
	let { x, y, w, h } = card.rect;

	// Shake once when disconnected (shift 1 column left/right, switching every 60ms for the first 240ms).
	if (tr?.kind === "dead") {
		const elapsed = state.now - tr.startedAt;
		if (elapsed < 240) {
			const phase = Math.floor(elapsed / 60);
			const dx = phase % 2 === 0 ? 1 : -1;
			x = Math.max(0, Math.min(layout.width - w, x + dx));
		}
	}
	// Hire unfold animation: reveal row by row for the first 240ms.
	if (tr?.kind === "enter") {
		const progress = Math.min(1, (state.now - tr.startedAt) / 240);
		h = Math.max(2, Math.ceil(h * progress));
	}

	const stVis = palette.stateVisual(member.state);
	const selected = state.selectedId === member.name;
	const glow = glowingIds.has(member.name);
	const flash = flashingIds.has(member.name);
	const colorKey = card.deptName;
	const deptBorder = palette.deptStyle(colorKey, allDeptNames);
	const bubble = snapshot.bubbles[member.name];
	const activeBubble = bubble && bubble.expiresAt > state.now ? bubble : undefined;
	const bubbleVis = activeBubble ? palette.messageVisual(activeBubble.msg.kind, activeBubble.msg.ok) : undefined;

	// Compact mode: 2-row card.
	if (layout.mode === "compact") {
		const barStyle = bubbleVis
			? { fg: bubbleVis.style.fg, bold: true }
			: (stVis.borderOverride ?? (selected ? palette.style("accent", { bold: true }) : deptBorder));
		const bar = palette.ascii ? "|" : "▌";
		canvas.setCell(x, y, bar, barStyle);
		canvas.setCell(x, y + 1, bar, barStyle);

		if (activeBubble && bubbleVis) {
			const kindText = messageKindLabel(activeBubble.msg.kind, activeBubble.msg.ok, lang);
			const head = `${bubbleVis.headChar} ${member.codename} ← ${activeBubble.msg.fromLabel}·${kindText}`;
			canvas.drawText(x + 2, y, head, { ...bubbleVis.style, bold: true }, Math.max(1, w - 2), true, palette.ascii);
			canvas.drawText(
				x + 2,
				y + 1,
				activeBubble.text ?? activeBubble.msg.detail ?? activeBubble.msg.summary,
				palette.style("text"),
				Math.max(1, w - 2),
				true,
				palette.ascii,
			);
			return;
		}

		const icon = pickStateIcon(member.state, stVis.icon, stVis.altIcon, state.now);
		const mgrTag = card.isManager ? `${palette.icons.manager} ` : "";
		const tempTag = member.temporary ? pickLang(lang, { en: "[temp] ", zh: "[临时] " }) : "";
		const head = `${icon} ${mgrTag}${tempTag}${member.codename}·${roleLabel(member.role, lang)}`;
		const headStyle: CellStyle = flash
			? { ...deptBorder, bold: true, inverse: true }
			: selected
				? { ...deptBorder, bold: true }
				: stVis.style;
		canvas.drawText(x + 2, y, head, headStyle, Math.max(1, w - 2), true, palette.ascii);

		const line = latestMemberLine(member);
		canvas.drawText(x + 2, y + 1, line || stVis.label, palette.style("dim"), Math.max(1, w - 2), true, palette.ascii);
		return;
	}

	// Standard / wide mode: card with a border.
	let borderStyle: CellStyle = deptBorder;
	let borderKind: BorderStyle = "single";

	if (member.state === "stuck") {
		const blink = Math.floor(state.now / 500) % 2 === 0;
		borderStyle = palette.style("warning", { bold: true, dim: !blink });
	} else if (stVis.borderOverride) {
		borderStyle = stVis.borderOverride;
		if (stVis.dashed) borderKind = "dashed";
	} else if (member.state === "idle") {
		borderStyle = palette.deptStyle(colorKey, allDeptNames, { dim: true });
	}

	if (bubbleVis) {
		borderStyle = { fg: bubbleVis.style.fg, bold: true, dim: false };
	}
	if (selected) {
		borderKind = "heavy";
		borderStyle = { ...borderStyle, bold: true, dim: false };
	}
	if (glow) {
		borderStyle = { ...borderStyle, bold: true, dim: false };
	}
	if (flash) {
		borderStyle = { ...borderStyle, bold: true, inverse: true, dim: false };
	}
	if (dimmed && !selected && !flash) {
		borderStyle = { ...borderStyle, bold: false, dim: true };
	}

	const mgrPrefix = card.isManager ? `${palette.icons.manager} ` : "";
	const tempBadge = member.temporary ? pickLang(lang, { en: " [temp]", zh: " [临时]" }) : "";
	const planBadge = member.planTotal && member.planTotal > 0 ? ` [${member.planDone ?? 0}/${member.planTotal}]` : "";
	const title = ` ${mgrPrefix}${member.codename} · ${roleLabel(member.role, lang)}${tempBadge}${planBadge} `;

	canvas.drawBox(x, y, w, h, borderStyle, {
		kind: borderKind,
		title,
		titleStyle: selected
			? { ...deptBorder, bold: true }
			: dimmed
				? { ...palette.roleStyle(member.role), bold: false, dim: true }
				: palette.roleStyle(member.role),
		fill: true,
		ascii: palette.ascii,
	});

	const innerX = x + 2;
	const innerW = Math.max(1, w - 4);
	if (h < 3) return;

	if (activeBubble) {
		drawCardMessageOverlay(canvas, innerX, y + 1, innerW, h - 2, activeBubble, palette, lang);
		return;
	}

	// Row 1: state + duration (when waiting, faintly hint whom on the right; tool calls are no longer repeated here).
	const icon = pickStateIcon(member.state, stVis.icon, stVis.altIcon, state.now);
	const durStr = memberDuration(member, state.now);
	let statusLine = `${icon} ${stVis.label}`;
	if (durStr) statusLine += ` ${durStr}`;
	if (member.note && (member.state === "stuck" || member.state === "dead" || member.state === "interrupted")) {
		statusLine += ` ${member.note}`;
	}
	const usedW = canvas.drawText(innerX, y + 1, statusLine, stVis.style, innerW, true, palette.ascii);
	if (member.state === "waiting") {
		const waitHint = member.waitingOn?.length
			? fill(lang, TXT.member.waitingOn, { who: member.waitingOn.join(pickLang(lang, LIST_SEP)) })
			: member.pendingReplies?.length
				? fill(lang, TXT.member.waitingReplies, { n: member.pendingReplies.length })
				: "";
		const remW = innerW - usedW;
		if (waitHint && remW >= 4) {
			canvas.drawText(innerX + usedW, y + 1, waitHint, palette.style("dim"), remW, true, palette.ascii);
		}
	}

	if (h < 4) return;

	// Middle output rows (1 row in standard, 3 rows in wide).
	const hasFooter = h >= 5;
	const outputRows = Math.max(1, h - 2 - 1 - (hasFooter ? 1 : 0));
	const outputLines = recentMemberLines(member, outputRows);

	for (let i = 0; i < outputRows; i++) {
		const ry = y + 2 + i;
		const line = outputLines[i];
		if (!line) continue;
		const isTool = line.startsWith("$ ") || line.startsWith("▸ ");
		const isLast = i === outputLines.length - 1 && member.state === "running";
		const lineStyle = isTool ? palette.style("accent") : isLast ? palette.style("text") : palette.style("dim");
		canvas.drawText(innerX, ry, line, lineStyle, innerW, true, palette.ascii);
	}

	// Bottom bar: worktree marker / cost / sparkline (wide only); task ids are uniformly left to the detail view.
	if (hasFooter) {
		const footerY = y + h - 2;
		const leftParts: string[] = [];
		if (member.worktreeBranch) leftParts.push(`${palette.icons.worktree} ${pickLang(lang, TXT.dept.worktree)}`);
		if (member.cost > 0) leftParts.push(formatCost(member.cost));
		const leftText = leftParts.join(" · ");

		const showSpark = layout.mode === "wide" && innerW >= 24;
		if (showSpark) {
			const spark = renderSparkline(member.activity, palette.icons);
			const sparkW = visibleWidth(spark);
			const leftAvail = Math.max(0, innerW - sparkW - 2);
			if (leftAvail > 0 && leftText) {
				canvas.drawText(innerX, footerY, leftText, palette.style("dim"), leftAvail, true, palette.ascii);
			}
			canvas.drawText(innerX + innerW - sparkW, footerY, spark, deptBorder, sparkW, false, palette.ascii);
		} else if (leftText) {
			canvas.drawText(innerX, footerY, leftText, palette.style("dim"), innerW, true, palette.ascii);
		}
	}
}

function drawListMode(
	canvas: Canvas,
	snapshot: ViewSnapshot,
	layout: ViewLayout,
	palette: ViewPalette,
	state: RenderState,
	allDeptNames: readonly string[],
): void {
	const lang = state.lang ?? "en";
	if (layout.cards.length === 0) {
		canvas.drawText(layout.deptArea.x, layout.deptArea.y, pickLang(lang, TXT.dept.emptyMembers), palette.style("muted"), layout.deptArea.w, true, palette.ascii);
		return;
	}
	const deptByName = new Map(snapshot.departments.map((d) => [d.name, d]));
	for (const card of layout.cards) {
		const member = card.member;
		if (!member) continue;
		const { x, y, w } = card.rect;
		const stVis = palette.stateVisual(member.state);
		const selected = state.selectedId === member.name;
		const icon = pickStateIcon(member.state, stVis.icon, stVis.altIcon, state.now);
		const colorKey = member.pool ? `pool:${member.pool}` : member.department;
		const deptRec = deptByName.get(colorKey);
		const deptTag = member.pool
			? `[${member.department ? `${member.department}/` : ""}${palette.icons.pool} ${member.pool}]`
			: member.department
				? `[${deptRec?.pathLabel || deptRec?.label || member.department}]`
				: pickLang(lang, TXT.dept.directTag);
		const bubble = snapshot.bubbles[member.name];

		let rightStr = "";
		let rightStyle = palette.style("dim");
		if (bubble && bubble.expiresAt > state.now) {
			const msgVis = palette.messageVisual(bubble.msg.kind, bubble.msg.ok);
			rightStr = fill(lang, TXT.member.from, { icon: palette.icons.arrow.left, from: bubble.msg.fromLabel });
			rightStyle = msgVis.style;
		}
		const rightW = rightStr ? Math.min(visibleWidth(rightStr), Math.floor(w / 2)) : 0;
		const leftW = Math.max(1, w - rightW);

		const tempTag = member.temporary ? pickLang(lang, { en: "[temp] ", zh: "[临时] " }) : "";
		const prefix = `${selected ? ">" : " "}${icon} ${tempTag}${member.codename}·${roleLabel(member.role, lang)} ${deptTag} ${member.currentTool || latestMemberLine(member) || stVis.label}`;
		const leftStyle = selected
			? palette.deptStyle(colorKey, allDeptNames, { bold: true, inverse: true })
			: stVis.style;
		canvas.drawText(x, y, prefix, leftStyle, leftW, true, palette.ascii);
		if (rightW > 0) {
			canvas.drawText(x + w - rightW, y, rightStr, rightStyle, rightW, true, palette.ascii);
		}
	}
}

function drawRecallBar(
	canvas: Canvas,
	snapshot: ViewSnapshot,
	rect: Rect,
	palette: ViewPalette,
	now: number,
	lang: StewardLanguage = "en",
): void {
	const dash = palette.ascii ? "-" : "┄";
	const items = snapshot.recalls.map((r) => {
		const remain = Math.max(0, r.deadline - now);
		return fill(lang, TXT.recall.item, { name: r.codename, dur: formatDuration(remain) });
	});
	const line = fill(lang, TXT.recall.bar, { dash, items: items.join(" · ") });
	canvas.drawText(rect.x + 1, rect.y, line, palette.style("muted", { dim: true }), Math.max(1, rect.w - 2), true, palette.ascii);
}

function drawTimeline(
	canvas: Canvas,
	snapshot: ViewSnapshot,
	rect: Rect,
	palette: ViewPalette,
	state: RenderState,
	selectedRelatedIds?: ReadonlySet<string>,
): void {
	const hChar = palette.ascii ? "-" : "─";
	const borderStyle = palette.style("borderMuted");
	canvas.setCell(0, rect.y, palette.ascii ? "+" : "├", borderStyle);
	canvas.drawHLine(1, rect.y, Math.max(0, rect.w - 2), hChar, borderStyle);
	canvas.setCell(rect.w - 1, rect.y, palette.ascii ? "+" : "┤", borderStyle);

	const lang = state.lang ?? "en";
	const unreadPart = snapshot.unreadWhileClosed > 0 ? fill(lang, TXT.timeline.unread, { n: snapshot.unreadWhileClosed }) : "";
	const header = fill(lang, TXT.timeline.header, { filter: filterLabel(state.filter, lang), unread: unreadPart });
	canvas.drawText(2, rect.y, header, palette.style("muted", { bold: true }), Math.max(1, rect.w - 4), true, palette.ascii);

	const filtered = filterMessages(snapshot.messages, state.filter, state.selectedId, selectedRelatedIds);
	const rows = Math.max(0, rect.h - 1);
	if (rows === 0) return;

	if (filtered.length === 0) {
		canvas.drawText(2, rect.y + 1, pickLang(lang, TXT.timeline.empty), palette.style("dim"), Math.max(1, rect.w - 4), true, palette.ascii);
		return;
	}

	// Newest message first.
	const reversed = filtered.slice().reverse();
	const cursor = Math.max(0, Math.min(state.timelineCursor, reversed.length - 1));
	const startIdx =
		state.timelineMode === "expanded" ? Math.max(0, Math.min(cursor - Math.floor(rows / 2), reversed.length - rows)) : 0;

	for (let i = 0; i < rows; i++) {
		const idx = startIdx + i;
		const msg = reversed[idx];
		if (!msg) break;
		const y = rect.y + 1 + i;
		const isCursor = state.timelineMode === "expanded" && idx === cursor;
		const vis = palette.messageVisual(msg.kind, msg.ok);

		let x = 1;
		const maxX = rect.w - 1;
		const prefix = isCursor ? (palette.ascii ? ">" : "▸") : " ";
		x += canvas.drawText(x, y, `${prefix}${formatClock(msg.ts, true)} `, isCursor ? palette.style("accent", { bold: true }) : palette.style("dim"), maxX - x, false, palette.ascii);

		const arrowStr = palette.ascii ? "->" : "→";
		const routeStr = `${msg.fromLabel} ${arrowStr} ${msg.toLabel} `;
		const routeCap = rect.w >= 110 ? 34 : 24;
		x += canvas.drawText(x, y, routeStr, isCursor ? palette.style("text", { bold: true }) : palette.style("text"), Math.min(routeCap, maxX - x), true, palette.ascii);

		const tag = `[${messageKindLabel(msg.kind, msg.ok, lang)}] `;
		x += canvas.drawText(x, y, tag, vis.style, maxX - x, false, palette.ascii);

		const body = msg.detail ?? msg.summary;
		const bodyStyle: CellStyle = msg.kind === "system" ? palette.systemStyle() : isCursor ? palette.style("text", { bold: true }) : palette.style("muted");
		canvas.drawText(x, y, body, bodyStyle, maxX - x, true, palette.ascii);
	}
}

function drawDetailPane(
	canvas: Canvas,
	snapshot: ViewSnapshot,
	layout: ViewLayout,
	palette: ViewPalette,
	state: RenderState,
	allDeptNames: readonly string[],
): void {
	const area = layout.deptArea;
	if (area.h < 3 || area.w < 10) return;
	const lang = state.lang ?? "en";

	const isBoss = state.detailId === "boss";
	const isPool = Boolean(state.detailId?.startsWith("pool:"));
	const poolDept = isPool
		? snapshot.departments.find((d) => d.kind === "pool" && d.name === state.detailId)
		: undefined;
	const poolName = isPool ? (poolDept?.label ?? state.detailId!.slice(5)) : "";
	const member =
		isBoss || isPool
			? undefined
			: snapshot.departments.flatMap((d) => d.members).find((m) => m.name === state.detailId);
	const memberColorKey = isPool
		? (state.detailId ?? "")
		: member?.pool
			? `pool:${member.pool}`
			: (member?.department ?? "");
	const memberDeptView = member
		? snapshot.departments.find((d) => d.name === memberColorKey)
		: undefined;
	const memberDeptLabel = member?.pool
		? `${member.department ? `${member.department} · ` : ""}${palette.icons.pool} ${member.pool}`
		: memberDeptView?.pathLabel || member?.department || pickLang(lang, TXT.dept.directBoss);
	const whoLabel = isBoss
		? `${palette.icons.boss} BOSS`
		: isPool
			? `${palette.icons.pool} ${poolName}`
			: member
				? `${member.codename} (${member.name})`
				: (state.detailId ?? "");
	const detailMode: DetailMode = isPool
		? state.detailMode === "task_detail"
			? "task_detail"
			: "tasks"
		: (state.detailMode ?? "log");
	const roleTasks = state.detailId ? roleTasksOf(snapshot, state.detailId) : [];
	const roleTaskIdx = roleTasks.length > 0 ? Math.max(0, Math.min(state.detailTaskCursor ?? 0, roleTasks.length - 1)) : 0;

	const title =
		detailMode === "task_detail" && roleTasks.length > 0
			? fill(lang, TXT.detail.roleTaskDetailTitle, { who: whoLabel })
			: isPool
				? fill(lang, TXT.detail.poolTasksTitle, {
						icon: palette.icons.pool,
						pool: `${poolName}${poolDept?.temporary ? pickLang(lang, { en: " [temp]", zh: " [临时]" }) : ""}`,
						role: poolDept?.poolRole ? roleLabel(poolDept.poolRole, lang) : pickLang(lang, TXT.dept.poolHub),
						busy: poolDept?.runningCount ?? 0,
						total: poolDept?.members.length ?? 0,
						queued: poolDept?.queuedCount ?? roleTasks.filter((t) => t.queuePosition !== undefined).length,
					})
				: detailMode === "tasks"
					? fill(lang, TXT.detail.roleTasksTitle, { who: whoLabel, n: roleTasks.length })
					: isBoss
						? fill(lang, TXT.detail.bossTitle, { icon: palette.icons.boss })
						: member
							? ` ${member.codename} (${member.name}) · ${roleLabel(member.role, lang)}${member.temporary ? pickLang(lang, { en: " [temp]", zh: " [临时]" }) : ""} · ${memberDeptLabel} `
							: fill(lang, TXT.detail.fallbackTitle, { id: state.detailId ?? "" });
	const rightTitle =
		detailMode === "task_detail" && roleTasks.length > 0
			? pickLang(lang, TXT.detail.backToRoleTasks)
			: detailMode === "tasks"
				? pickLang(lang, isPool ? TXT.detail.back : TXT.detail.backToLog)
				: pickLang(lang, TXT.detail.back);
	const borderStyle = isBoss
		? palette.style("warning", { bold: true })
		: palette.deptStyle(memberColorKey, allDeptNames, { bold: true });

	canvas.drawBox(area.x, area.y, area.w, area.h, borderStyle, {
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

	if (detailMode === "task_detail" && roleTasks.length > 0) {
		const entry = roleTasks[roleTaskIdx]!;
		const maxOffset = drawTaskDetailContent({
			canvas,
			innerX,
			startY: curY,
			maxY,
			innerW,
			palette,
			lang,
			now: state.now,
			liveItem: entry.inflight,
			histItem: entry.history,
			deliverable: state.taskDeliverable,
			scroll: state.detailTaskScroll ?? 0,
		});
		if (state.scrollLimits) state.scrollLimits.detailTask = maxOffset;
		return;
	}

	if (detailMode === "tasks") {
		drawRoleTaskListPane({
			canvas,
			innerX,
			startY: curY,
			maxY,
			innerW,
			palette,
			lang,
			now: state.now,
			tasks: roleTasks,
			cursor: roleTaskIdx,
			...(isPool ? { isPool: true, poolDept } : {}),
		});
		return;
	}

	const formatUsageDetail = (usage: import("../../team/types.js").MemberUsage | undefined, fallbackTotal = 0): string => {
		const total = usage?.total ?? fallbackTotal;
		if (!usage) return `${formatTokens(total)} tok`;
		const parts = [`in ${formatTokens(usage.input)}`, `out ${formatTokens(usage.output)}`];
		if (usage.cacheRead > 0 || usage.cacheWrite > 0) {
			parts.push(`cacheR ${formatTokens(usage.cacheRead)}`, `cacheW ${formatTokens(usage.cacheWrite)}`);
		}
		const rate = formatCacheRate(usage);
		const ratePart = rate !== "cache -" ? ` · ${rate}` : "";
		return `${formatTokens(total)} tok (${parts.join(" / ")}${ratePart})`;
	};

	const metaLines: string[] = [];
	if (isBoss) {
		const b = snapshot.boss;
		const bossLiveStart = b.state === "running" ? b.runStartedAt : b.state === "waiting" ? b.waitStartedAt : undefined;
		const bossActiveMs = (b.totalActiveMs ?? 0) + (bossLiveStart !== undefined ? Math.max(0, state.now - bossLiveStart) : 0);
		const bossDurPart = bossActiveMs > 0 ? fill(lang, TXT.detail.activeTotal, { dur: formatDuration(bossActiveMs) }) : "";
		// Localize the detail status word in zh while keeping the English wording and count-up timing unchanged.
		const bossStateLabel = pickLang(lang, TXT.state[b.state]);
		const bossStateText =
			b.state === "running" && b.runStartedAt !== undefined
				? `${bossStateLabel} ${formatDuration(Math.max(0, state.now - b.runStartedAt))}`
				: b.state === "waiting"
					? `${bossStateLabel} ${formatDuration(Math.max(0, state.now - (b.waitStartedAt ?? b.lastEventAt)))}`
					: bossStateLabel;
		const placeholder = pickLang(lang, TXT.detail.defaultValue);
		metaLines.push(
			fill(lang, TXT.detail.bossState, {
				state: bossStateText,
				mode: b.inMode ? "steward" : pickLang(lang, TXT.detail.normalMode),
				model: b.model ?? placeholder,
				thinking: b.thinkingLevel ?? placeholder,
				dur: bossDurPart,
			}),
		);
		metaLines.push(
			fill(lang, TXT.detail.usage, {
				usage: formatUsageDetail(b.usage, b.tokens),
				cost: formatCost(b.cost),
				extra: b.currentTool ? fill(lang, TXT.detail.tool, { tool: b.currentTool }) : "",
			}),
		);
	} else if (member) {
		const stVis = palette.stateVisual(member.state);
		const placeholder = pickLang(lang, TXT.detail.defaultValue);
		const baseModel = member.model ?? snapshot.boss.model ?? placeholder;
		const effModel = member.modelFallback
			? `${baseModel} (${pickLang(lang, { en: "fallback", zh: "已回退" })})`
			: baseModel;
		const effThinking = member.thinkingLevel ?? snapshot.boss.thinkingLevel ?? placeholder;
		const memberLiveStart =
			member.state === "waiting"
				? member.waitStartedAt
				: member.state === "running" || member.state === "stuck"
					? member.runStartedAt
					: undefined;
		const memberActiveMs = (member.totalActiveMs ?? 0) + (memberLiveStart !== undefined ? Math.max(0, state.now - memberLiveStart) : 0);
		const activePart = memberActiveMs > 0 ? fill(lang, TXT.detail.activeTotal, { dur: formatDuration(memberActiveMs) }) : "";
		metaLines.push(
			fill(lang, TXT.detail.memberState, {
				head: `${stVis.icon} ${stVis.label}`,
				dur: memberDuration(member, state.now),
				active: activePart,
				model: effModel,
				thinking: effThinking,
			}),
		);
		if (memberDeptView?.parent) {
			metaLines.push(fill(lang, TXT.detail.deptHierarchy, { label: memberDeptLabel, parent: memberDeptView.parent }));
		}
		metaLines.push(
			fill(lang, TXT.detail.usage, {
				usage: formatUsageDetail(member.usage),
				cost: formatCost(member.cost),
				extra: member.worktreeBranch ? fill(lang, TXT.detail.worktree, { branch: member.worktreeBranch }) : "",
			}),
		);
		if (member.taskId || member.assigner) {
			metaLines.push(
				fill(lang, TXT.detail.memberTask, {
					id: member.taskId ?? "-",
					assigner: member.assigner ?? "boss",
					replies: member.pendingReplies?.length
						? fill(lang, TXT.detail.pendingReplies, { list: member.pendingReplies.join(", ") })
						: "",
				}),
			);
		}
		if (member.taskText) {
			metaLines.push(`${labelPrefix(lang, "taskContent")}${redactCommandSecrets(member.taskText).replace(/\s+/g, " ")}`);
		}
		if (member.currentTool) {
			metaLines.push(fill(lang, TXT.detail.currentTool, { tool: member.currentTool }));
		}
	} else {
		metaLines.push(pickLang(lang, TXT.detail.memberGone));
	}

	for (const line of metaLines) {
		if (curY > maxY) break;
		canvas.drawText(innerX, curY++, line, palette.style("muted"), innerW, true, palette.ascii);
	}
	const detailPlan = isBoss ? snapshot.boss.plan : member?.plan;
	if (detailPlan?.steps.length && curY <= maxY) {
		const counts = planCounts(detailPlan);
		const head = fill(lang, TXT.detail.planHead, {
			done: counts.done,
			total: counts.total,
			note: detailPlan.note ? ` · ${detailPlan.note}` : "",
		});
		canvas.drawText(innerX, curY++, head, palette.style("accent", { bold: true }), innerW, true, palette.ascii);
		for (let i = 0; i < detailPlan.steps.length && curY <= maxY; i++) {
			const step = detailPlan.steps[i]!;
			drawPlanStepRow(canvas, innerX + 1, curY++, Math.max(1, innerW - 1), step, i === 0, palette);
		}
	}
	if (curY <= maxY) {
		canvas.drawHLine(innerX, curY++, innerW, palette.ascii ? "-" : "─", palette.style("borderMuted"));
	}

	const logRows = Math.max(0, maxY - curY + 1);
	if (logRows <= 0) return;

	const visualRows = buildDetailVisualRows({
		isBoss,
		snapshot,
		member,
		transcript: state.detailTranscript,
		hasMore: Boolean(state.detailHasMore),
		historyCapped: Boolean(state.detailHistoryCapped),
		expanded: Boolean(state.detailExpanded),
		innerW,
		palette,
		lang,
	});
	if (visualRows.length === 0) {
		canvas.drawText(innerX, curY, pickLang(lang, TXT.detail.noRecentOutput), palette.style("dim"), innerW, true, palette.ascii);
		return;
	}

	const maxOffset = Math.max(0, visualRows.length - logRows);
	if (state.scrollLimits) state.scrollLimits.detail = maxOffset;
	const clampedScroll = Math.max(0, Math.min(state.detailScroll, maxOffset));
	const start = Math.max(0, visualRows.length - logRows - clampedScroll);
	const slice = visualRows.slice(start, start + logRows);
	for (let i = 0; i < slice.length; i++) {
		const row = slice[i]!;
		canvas.drawText(
			innerX,
			curY + i,
			row.text,
			row.style,
			innerW,
			false,
			palette.ascii,
		);
	}
}

const DETAIL_FOLD_THINKING_LINES = 14;
const DETAIL_FOLD_TOOL_ARG_LINES = 12;
const DETAIL_FOLD_TOOL_RESULT_LINES = 14;
const DETAIL_EXPANDED_BLOCK_MAX_LINES = 500;

interface DetailVisualRow {
	text: string;
	style: CellStyle;
}

function sanitizeLiveLines(raw: string): string[] {
	if (!raw) return [];
	const out = raw
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((line) => redactCommandSecrets(replaceControlCharacters(stripTerminalSequences(line).replace(/\t/g, "  "))));
	while (out.length > 0 && out[0]!.trim() === "") out.shift();
	while (out.length > 0 && out[out.length - 1]!.trim() === "") out.pop();
	return out;
}

/**
 * True when the transcript's last reply already ends with the live streaming tail, comparing line by line so multi-line
 * tails are deduped too; the first live line may be a suffix of its persisted line while streaming mid-line.
 */
function replyEndsWithLiveText(replyLines: readonly string[], liveLines: readonly string[]): boolean {
	if (liveLines.length === 0 || replyLines.length < liveLines.length) return false;
	const offset = replyLines.length - liveLines.length;
	for (let i = 0; i < liveLines.length; i++) {
		const inTranscript = (replyLines[offset + i] ?? "").trim();
		const live = (liveLines[i] ?? "").trim();
		if (i === 0 ? !inTranscript.endsWith(live) : inTranscript !== live) return false;
	}
	return true;
}

/**
 * Wrap a single logical line across rows without right-clipping, preferring ASCII word boundaries when breaking.
 * `stored` is capped at `maxStored`; when `countTotal` is set the walk continues over the rest of the text and `total`
 * reports the true row count, so folded blocks can print an exact hidden-row count without materializing every row.
 */
export function wrapLogLineDetailed(
	text: string,
	width: number,
	maxStored: number,
	countTotal: boolean,
): { lines: string[]; total: number } {
	if (width <= 0 || (maxStored <= 0 && !countTotal)) return { lines: [], total: 0 };
	const out: string[] = [];
	let total = 0;
	const push = (line: string): void => {
		total += 1;
		if (out.length < maxStored) out.push(line);
	};
	if (!text) {
		push("");
		return { lines: out, total };
	}
	// Printable-ASCII lines are one column per char, so row slices are plain length slices; this keeps the exact-count
	// walk linear. Other text (ANSI/CJK) falls back to sliceByColumn for width-accurate chunks.
	const plainAscii = isPrintableAsciiLine(text);
	let rest = text;
	while (rest) {
		if (!countTotal && total >= maxStored) break;
		let chunk: string;
		let chunkWidth = width;
		if (plainAscii) {
			chunk = rest.slice(0, width);
			if (chunk.length >= rest.length) {
				push(chunk);
				break;
			}
		} else {
			// Bound the candidate handed to sliceByColumn: it scans a text run looking for ANSI codes, so passing the whole
			// shrinking remainder made non-ASCII counting quadratic. Grow the window only when a wide/zero-width prefix
			// cannot fill one row.
			const alignCandidate = (candidate: number): number => {
				// Never let the candidate end inside an ESC/CSI/OSC sequence: a truncated escape makes sliceByColumn treat the
				// fragment as text, so row content and styles would drift from a full-remainder slice.
				const lastEsc = rest.lastIndexOf("\u001b", candidate - 1);
				if (lastEsc < 0) return candidate;
				const seqEnd = escapeSequenceEnd(rest, lastEsc);
				return seqEnd > candidate ? Math.min(rest.length, seqEnd) : candidate;
			};
			let take = alignCandidate(Math.min(rest.length, Math.max(width * 4, 256)));
			chunk = sliceByColumn(rest.slice(0, take), 0, width, true);
			chunkWidth = visibleWidth(chunk);
			while (chunkWidth < width && take < rest.length) {
				take = alignCandidate(Math.min(rest.length, take * 2));
				chunk = sliceByColumn(rest.slice(0, take), 0, width, true);
				chunkWidth = visibleWidth(chunk);
			}
			if (take >= rest.length && visibleWidth(rest) <= width) {
				// The candidate covered the whole remainder and the real width fits, so keep trailing zero-width codes/U+200B on
				// the same row instead of slicing out a phantom extra row.
				push(rest);
				break;
			}
		}
		if (!chunk) {
			// Guard against a 2-column glyph when width === 1: advance by one code point to avoid an infinite loop.
			const cp = rest.codePointAt(0);
			const step = cp !== undefined && cp > 0xffff ? 2 : 1;
			push(rest.slice(0, step));
			rest = rest.slice(step);
			continue;
		}
		const nextChar = rest[chunk.length];
		if (nextChar && !/\s/.test(nextChar)) {
			const lastSpace = chunk.lastIndexOf(" ");
			// Break at an ASCII space if it avoids splitting a word and keeps at least a third of the line filled.
			if (lastSpace > 0 && visibleWidth(chunk.slice(0, lastSpace)) >= Math.floor(width / 3)) {
				chunk = chunk.slice(0, lastSpace);
				push(chunk);
				rest = rest.slice(lastSpace + 1);
				continue;
			}
		}
		push(chunk);
		rest = rest.slice(chunk.length);
	}
	return { lines: out, total };
}

/** Index just past an ANSI sequence starting at `pos` (same recognition as the TUI library), or `pos` when not a code. */
function escapeSequenceEnd(text: string, pos: number): number {
	if (text.charCodeAt(pos) !== 0x1b) return pos;
	const next = text[pos + 1];
	if (next === "[") {
		for (let j = pos + 2; j < text.length; j++) {
			const code = text.charCodeAt(j);
			if (code === 0x6d || code === 0x47 || code === 0x4b || code === 0x48 || code === 0x4a) return j + 1;
		}
		return pos;
	}
	if (next === "]" || next === "_") {
		for (let j = pos + 2; j < text.length; j++) {
			const code = text.charCodeAt(j);
			if (code === 0x07) return j + 1;
			if (code === 0x1b && text[j + 1] === "\\") return j + 2;
		}
		return pos;
	}
	return pos;
}

/** All chars are printable ASCII, so `visibleWidth(chunk) === chunk.length` and no ANSI/CJK handling is needed. */
function isPrintableAsciiLine(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x20 || code > 0x7e) return false;
	}
	return true;
}

function wrapLogLine(text: string, width: number, maxRows = DETAIL_EXPANDED_BLOCK_MAX_LINES): string[] {
	return wrapLogLineDetailed(text, width, maxRows, false).lines;
}

interface CachedTranscriptRows {
	transcript: readonly TranscriptEntry[];
	expanded: boolean;
	innerW: number;
	lang: StewardLanguage;
	ascii: boolean;
	palette: ViewPalette;
	hasMore: boolean;
	historyCapped: boolean;
	rows: DetailVisualRow[];
}

let cachedTranscriptRows: CachedTranscriptRows | undefined;

function buildDetailVisualRows(input: {
	isBoss: boolean;
	snapshot: ViewSnapshot;
	member: MemberView | undefined;
	transcript: readonly TranscriptEntry[] | undefined;
	hasMore?: boolean;
	historyCapped?: boolean;
	expanded: boolean;
	innerW: number;
	palette: ViewPalette;
	lang: StewardLanguage;
}): DetailVisualRow[] {
	const { isBoss, snapshot, member, transcript, expanded, innerW, palette, lang } = input;
	const hasMore = Boolean(input.hasMore);
	const historyCapped = Boolean(input.historyCapped);
	const ascii = palette.ascii;
	const bodyW = Math.max(1, innerW - 2);

	const appendWrappedBlock = (
		target: DetailVisualRow[],
		lines: readonly string[],
		style: CellStyle,
		indent: string,
		foldLimit: number | undefined,
		foldSide: "bottom" | "top" = "bottom",
	): void => {
		const contentW = Math.max(1, innerW - visibleWidth(indent));
		const collapsedFold = foldLimit !== undefined && !expanded;
		const storeLimit = collapsedFold ? foldLimit : DETAIL_EXPANDED_BLOCK_MAX_LINES;
		if (foldSide === "top") {
			// Fold earlier lines above and show the latest `storeLimit` wrapped rows so live & long thinking always shows the newest reasoning.
			const tailRev: string[] = [];
			let total = 0;
			for (let i = lines.length - 1; i >= 0; i--) {
				const need = storeLimit - tailRev.length;
				const part = wrapLogLineDetailed(lines[i]!, contentW, need > 0 ? Number.MAX_SAFE_INTEGER : 0, true);
				total += part.total;
				if (need > 0 && part.lines.length > 0) {
					const takeFrom = Math.max(0, part.lines.length - need);
					for (let j = part.lines.length - 1; j >= takeFrom; j--) {
						tailRev.push(part.lines[j]!);
					}
				}
			}
			tailRev.reverse();
			if (collapsedFold && total > foldLimit) {
				target.push({
					text: `${indent}${fill(lang, TXT.detail.foldHintTop, { n: total - foldLimit })}`,
					style: palette.style("muted"),
				});
				for (const row of tailRev) {
					target.push({ text: `${indent}${row}`, style });
				}
				return;
			}
			if (total > storeLimit) {
				const extra = total - storeLimit;
				target.push({
					text: `${indent}${pickLang(lang, {
						en: `… (${extra} earlier ${extra === 1 ? "line" : "lines"} truncated · ${storeLimit}-row cap)`,
						zh: `…（上方 ${extra} 行已截断 · 上限 ${storeLimit} 行）`,
					})}`,
					style: palette.style("muted"),
				});
			}
			for (const row of tailRev) {
				target.push({ text: `${indent}${row}`, style });
			}
			return;
		}
		const wrapped: string[] = [];
		let total = 0;
		for (const line of lines) {
			// Walk the whole entry (countTotal) so hidden/truncated counts are exact while only `storeLimit` rows are stored.
			const part = wrapLogLineDetailed(line, contentW, Math.max(0, storeLimit - wrapped.length), true);
			if (part.lines.length > 0) wrapped.push(...part.lines);
			total += part.total;
		}
		if (collapsedFold && total > foldLimit) {
			for (let i = 0; i < foldLimit; i++) {
				target.push({ text: `${indent}${wrapped[i]!}`, style });
			}
			target.push({
				text: `${indent}${fill(lang, TXT.detail.foldHint, { n: total - foldLimit })}`,
				style: palette.style("muted"),
			});
			return;
		}
		for (const line of wrapped) {
			target.push({ text: `${indent}${line}`, style });
		}
		if (total > storeLimit) {
			// Expanded/plain blocks keep the hard row cap; say so explicitly instead of silently dropping the rest.
			const extra = total - storeLimit;
			target.push({
				text: `${indent}${pickLang(lang, {
					en: `… (+${extra} ${extra === 1 ? "line" : "lines"} truncated · ${storeLimit}-row cap)`,
					zh: `…（另有 ${extra} 行已截断 · 上限 ${storeLimit} 行）`,
				})}`,
				style: palette.style("muted"),
			});
		}
	};

	const formatTime = (ts: number | undefined): string => (ts ? ` · ${formatClock(ts)}` : "");

	const appendEntryRows = (target: DetailVisualRow[], entry: TranscriptEntry, addSpacer: boolean): void => {
		if (addSpacer) target.push({ text: "", style: palette.style("dim") });
		const timePart = formatTime(entry.ts);
		if (entry.kind === "input") {
			const icon = ascii ? ">" : "▶";
			target.push({
				text: `${icon} ${pickLang(lang, TXT.detail.roleInput)}${timePart}`,
				style: palette.style("accent", { bold: true }),
			});
			appendWrappedBlock(target, entry.lines, palette.style("text"), "  ", undefined);
		} else if (entry.kind === "thinking") {
			const icon = ascii ? "~" : "◇";
			const tag = entry.label ? ` · ${entry.label}` : "";
			target.push({
				text: `${icon} ${pickLang(lang, TXT.detail.roleThinking)}${tag}${timePart}`,
				style: palette.thinkingStyle({ bold: true }),
			});
			appendWrappedBlock(target, entry.lines, palette.thinkingStyle(), "  ", DETAIL_FOLD_THINKING_LINES, "top");
		} else if (entry.kind === "reply") {
			const icon = ascii ? "*" : "◆";
			const tag = entry.label ? ` · ${entry.label}` : "";
			target.push({
				text: `${icon} ${pickLang(lang, TXT.detail.roleReply)}${tag}${timePart}`,
				style: palette.style("success", { bold: true }),
			});
			appendWrappedBlock(target, entry.lines, palette.style("text"), "  ", undefined);
		} else if (entry.kind === "tool_call") {
			const icon = ascii ? ">" : "▸";
			const name = entry.label ? ` ${entry.label}` : "";
			target.push({
				text: `${icon} ${pickLang(lang, TXT.detail.roleTool)}${name}${timePart}`,
				style: palette.style("warning", { bold: true }),
			});
			if (entry.lines.length > 0) {
				appendWrappedBlock(target, entry.lines, palette.style("accent"), "  ", DETAIL_FOLD_TOOL_ARG_LINES);
			}
		} else if (entry.kind === "tool_result") {
			const icon = entry.isError ? (ascii ? "x" : "✗") : ascii ? "+" : "✓";
			const roleLbl = pickLang(lang, entry.isError ? TXT.detail.roleError : TXT.detail.roleResult);
			const name = entry.label ? ` ${entry.label}` : "";
			target.push({
				text: `${icon} ${roleLbl}${name}${timePart}`,
				style: palette.style(entry.isError ? "error" : "muted", { bold: true }),
			});
			appendWrappedBlock(
				target,
				entry.lines,
				palette.style(entry.isError ? "error" : "dim"),
				"  ",
				DETAIL_FOLD_TOOL_RESULT_LINES,
			);
		} else {
			const icon = ascii ? "*" : "⚙";
			const name = entry.label || pickLang(lang, TXT.detail.roleSystem);
			target.push({
				text: `${icon} ${name}${timePart}`,
				style: palette.style("dim"),
			});
			appendWrappedBlock(target, entry.lines, palette.style("dim"), "  ", DETAIL_FOLD_TOOL_RESULT_LINES);
		}
	};

	const isRunning = isBoss ? snapshot.boss.state === "running" : member?.state === "running";
	const rawLiveThinking = isBoss ? snapshot.boss.liveThinking : member?.liveThinking;
	const rawLiveReply = isBoss ? snapshot.boss.liveReply : member?.liveReply;
	const hasStructuredLive = Boolean(rawLiveThinking || rawLiveReply);
	const liveThinkingLines = rawLiveThinking ? sanitizeLiveLines(rawLiveThinking) : [];
	const liveReplyLines = rawLiveReply ? sanitizeLiveLines(rawLiveReply) : [];
	const runningTool = isBoss ? snapshot.boss.currentTool : member?.currentTool;

	if (transcript && transcript.length > 0) {
		let baseRows: DetailVisualRow[];
		if (
			cachedTranscriptRows &&
			cachedTranscriptRows.transcript === transcript &&
			cachedTranscriptRows.expanded === expanded &&
			cachedTranscriptRows.innerW === innerW &&
			cachedTranscriptRows.lang === lang &&
			cachedTranscriptRows.ascii === ascii &&
			cachedTranscriptRows.palette === palette &&
			cachedTranscriptRows.hasMore === hasMore &&
			cachedTranscriptRows.historyCapped === historyCapped
		) {
			baseRows = cachedTranscriptRows.rows;
		} else {
			baseRows = [];
			if (historyCapped || hasMore) {
				baseRows.push({
					text: pickLang(lang, historyCapped ? TXT.detail.historyCapHint : TXT.detail.historyMoreHint),
					style: palette.style("dim"),
				});
				baseRows.push({ text: "", style: palette.style("dim") });
			}
			for (let idx = 0; idx < transcript.length; idx++) {
				appendEntryRows(baseRows, transcript[idx]!, idx > 0);
			}
			cachedTranscriptRows = {
				transcript,
				expanded,
				innerW,
				lang,
				ascii,
				palette,
				hasMore,
				historyCapped,
				rows: baseRows,
			};
		}

		// Supplement live in-flight streaming output (or a just-ended tail not yet flushed into session.jsonl).
		// Only dedupe against assistant blocks at the very tail of `transcript` (after the last input/tool_result/system),
		// so a new turn's live thinking/reply is never swallowed by an earlier turn and hands over cleanly once persisted.
		let tailStart = transcript.length;
		while (tailStart > 0) {
			const k = transcript[tailStart - 1]!.kind;
			if (k === "input" || k === "tool_result" || k === "system") break;
			tailStart -= 1;
		}
		const trailingAssistant = transcript.slice(tailStart);

		const liveExtra: TranscriptEntry[] = [];
		if (hasStructuredLive) {
			if (liveThinkingLines.length > 0) {
				const lastThinking = [...trailingAssistant].reverse().find((e) => e.kind === "thinking");
				if (!lastThinking || !replyEndsWithLiveText(lastThinking.lines, liveThinkingLines)) {
					liveExtra.push({
						kind: "thinking",
						...(isRunning && liveReplyLines.length === 0 ? { label: pickLang(lang, TXT.detail.liveTag) } : {}),
						lines: liveThinkingLines,
					});
				}
			}
			if (liveReplyLines.length > 0) {
				const lastReply = [...trailingAssistant].reverse().find((e) => e.kind === "reply");
				if (!lastReply || !replyEndsWithLiveText(lastReply.lines, liveReplyLines)) {
					liveExtra.push({
						kind: "reply",
						...(isRunning ? { label: pickLang(lang, TXT.detail.liveTag) } : {}),
						lines: liveReplyLines,
					});
				}
			}
		} else {
			// Legacy/test-stub fallback when only single-line `liveTail` / `lastText` is populated.
			const rawLiveText = (isBoss ? snapshot.boss.liveTail : member?.lastText)?.trim();
			const liveText = rawLiveText ? redactCommandSecrets(rawLiveText) : undefined;
			if (liveText) {
				const lastTextBlock = [...transcript].reverse().find((e) => e.kind === "reply" || e.kind === "thinking");
				const liveLines = liveText.split(/\r?\n/);
				if (!lastTextBlock || !replyEndsWithLiveText(lastTextBlock.lines, liveLines)) {
					liveExtra.push({
						kind: "reply",
						...(isRunning ? { label: pickLang(lang, TXT.detail.liveTag) } : {}),
						lines: liveLines,
					});
				}
			}
		}
		if (runningTool) {
			const lastEntry = liveExtra.at(-1) ?? transcript.at(-1);
			const runningName = runningTool.split(/\s+/)[0] ?? runningTool;
			const alreadyShowing = lastEntry?.kind === "tool_call" && lastEntry.label === runningName;
			if (!alreadyShowing) {
				liveExtra.push({
					kind: "tool_call",
					label: `${runningName} · ${pickLang(lang, TXT.detail.liveTag)}`,
					lines: runningTool.length > runningName.length ? [runningTool.slice(runningName.length).trim()] : [],
				});
			}
		}

		if (liveExtra.length === 0) return baseRows;
		const rows = baseRows.slice();
		for (const entry of liveExtra) {
			appendEntryRows(rows, entry, true);
		}
		return rows;
	}

	const rows: DetailVisualRow[] = [];

	// Brand-new session still streaming its very first turn before `session.jsonl` exists: show structured live blocks smoothly.
	if (liveThinkingLines.length > 0 || liveReplyLines.length > 0) {
		const liveEntries: TranscriptEntry[] = [];
		if (liveThinkingLines.length > 0) {
			liveEntries.push({
				kind: "thinking",
				...(isRunning && liveReplyLines.length === 0 ? { label: pickLang(lang, TXT.detail.liveTag) } : {}),
				lines: liveThinkingLines,
			});
		}
		if (liveReplyLines.length > 0) {
			liveEntries.push({
				kind: "reply",
				...(isRunning ? { label: pickLang(lang, TXT.detail.liveTag) } : {}),
				lines: liveReplyLines,
			});
		}
		if (runningTool) {
			const runningName = runningTool.split(/\s+/)[0] ?? runningTool;
			liveEntries.push({
				kind: "tool_call",
				label: `${runningName} · ${pickLang(lang, TXT.detail.liveTag)}`,
				lines: runningTool.length > runningName.length ? [runningTool.slice(runningName.length).trim()] : [],
			});
		}
		for (let i = 0; i < liveEntries.length; i++) {
			appendEntryRows(rows, liveEntries[i]!, i > 0);
		}
		return rows;
	}

	// Fallback when no session transcript or structured live stream is available (e.g. unit-test snapshot stubs):
	// wrap every line cleanly to `innerW` instead of right-clipping at the border.
	const rawLogs = isBoss
		? [...snapshot.boss.recent, ...(snapshot.boss.liveTail ? [snapshot.boss.liveTail] : [])]
		: [...(member?.recent ?? []), ...(member?.lastText ? [member.lastText] : [])];
	for (let i = 0; i < rawLogs.length; i++) {
		const raw = redactCommandSecrets(rawLogs[i]!);
		const isTool = raw.startsWith("▸ ") || raw.startsWith("$ ");
		const isLatest = i === rawLogs.length - 1;
		const style = isTool ? palette.style("accent") : isLatest ? palette.style("text") : palette.style("dim");
		const wrapped = wrapLogLine(raw, Math.max(1, bodyW + 2));
		for (const part of wrapped) {
			rows.push({ text: part, style });
		}
	}
	return rows;
}

/**
 * Render one role's complete task list inside the detail pane, one task card at a time (2 lines + 1 spacer),
 * keeping the highlighted task visible while navigating with `↑`/`↓` and opening full details on `Enter`.
 */
function drawRoleTaskListPane(input: {
	canvas: Canvas;
	innerX: number;
	startY: number;
	maxY: number;
	innerW: number;
	palette: ViewPalette;
	lang: StewardLanguage;
	now: number;
	tasks: readonly RoleTaskEntry[];
	cursor: number;
	isPool?: boolean;
	poolDept?: DepartmentView;
}): void {
	const { canvas, innerX, startY, maxY, innerW, palette, lang, now, tasks, cursor, isPool, poolDept } = input;
	const ascii = palette.ascii;
	const arrow = ascii ? "->" : "→";
	const hLineChar = ascii ? "-" : "─";
	let curY = startY;

	if (isPool && curY <= maxY) {
		const queuedCount = tasks.filter((t) => t.queuePosition !== undefined).length;
		const membersSummary =
			poolDept && poolDept.members.length > 0
				? poolDept.members
						.map((m) => {
							const stVis = palette.stateVisual(m.state);
							return `${m.codename} ${stVis.icon}`;
						})
						.join(" · ")
				: pickLang(lang, TXT.dept.emptyPool);
		const summaryLine =
			queuedCount > 0
				? fill(lang, TXT.detail.poolQueueSummary, { n: queuedCount, members: membersSummary })
				: fill(lang, TXT.detail.poolNoQueueSummary, { members: membersSummary });
		canvas.drawText(
			innerX,
			curY++,
			summaryLine,
			queuedCount > 0 ? palette.style("warning", { bold: true }) : palette.style("muted"),
			innerW,
			true,
			ascii,
		);
	}
	if (curY <= maxY) {
		canvas.drawText(
			innerX,
			curY++,
			pickLang(lang, isPool ? TXT.detail.poolTaskHint : TXT.detail.roleTaskHint),
			palette.style("dim"),
			innerW,
			true,
			ascii,
		);
	}
	if (curY <= maxY) {
		canvas.drawHLine(innerX, curY++, innerW, hLineChar, palette.style("borderMuted"));
	}
	if (curY > maxY) return;

	if (tasks.length === 0) {
		canvas.drawText(
			innerX,
			curY,
			pickLang(lang, isPool ? TXT.detail.poolTasksEmpty : TXT.detail.roleTasksEmpty),
			palette.style("dim"),
			innerW,
			true,
			ascii,
		);
		return;
	}

	const availRows = maxY - curY + 1;
	const blockHeight = availRows >= 6 ? 3 : 2;
	const visibleCards = Math.max(1, Math.floor((availRows + (blockHeight === 3 ? 1 : 0)) / blockHeight));
	const clampedCursor = Math.max(0, Math.min(cursor, tasks.length - 1));
	const scrollStart = Math.max(0, Math.min(clampedCursor - Math.floor(visibleCards / 2), Math.max(0, tasks.length - visibleCards)));
	const endIdx = Math.min(tasks.length, scrollStart + visibleCards);

	for (let i = scrollStart; i < endIdx && curY <= maxY; i++) {
		const entry = tasks[i]!;
		const selected = i === clampedCursor;
		const live = entry.inflight;
		const hist = entry.history;
		const item = live ?? hist;
		if (!item) continue;

		const isQueuedInPool = entry.queuePosition !== undefined;
		const vis = isQueuedInPool
			? {
					icon: ascii ? "#" : "◌",
					label: fill(lang, TXT.detail.poolQueuePos, { pos: entry.queuePosition! }),
					style: palette.style("warning", { bold: true }),
				}
			: live
				? inFlightStateVisual(live, palette, lang)
				: historyOutcomeVisual(hist!, palette, lang);
		const title = taskDisplayTitle(item.title, item.text);
		const pointer = selected ? (ascii ? "> " : "▸ ") : "  ";
		const primary = isQueuedInPool
			? `${pointer}#${entry.queuePosition} ${vis.icon} [${vis.label}] ${title} (${item.taskId})`
			: `${pointer}${vis.icon} [${vis.label}] ${title} (${item.taskId})`;

		const metaParts: string[] = [];
		if (isPool && !isQueuedInPool && item.targetLabel && !item.target.startsWith("pool:")) {
			metaParts.push(`${arrow} ${item.targetLabel}`);
		}
		if (live?.workflowId) {
			metaParts.push(live.workflowId);
		}
		const delVer = item.deliverableVersion;
		if (delVer !== undefined) {
			metaParts.push(`v${delVer}`);
		} else if (live?.reportedDone) {
			metaParts.push(ascii ? "ok" : "✓");
		}
		if (item.plan?.steps.length) {
			const counts = planCounts(item.plan);
			metaParts.push(`${counts.done}/${counts.total}`);
		}
		if (isQueuedInPool && live) {
			metaParts.push(fill(lang, TXT.detail.poolWaitElapsed, { dur: formatDuration(Math.max(0, now - live.createdAt)) }));
		} else if (live) {
			metaParts.push(formatDuration(Math.max(0, now - (live.startedAt ?? live.createdAt))));
		} else if (hist) {
			metaParts.push(`${formatDuration(hist.durationMs)} · ${formatClock(hist.finishedAt)}`);
		}
		const meta = metaParts.join(" · ");

		const row1Style = selected
			? palette.style("accent", { bold: true, inverse: true })
			: { ...vis.style, bold: Boolean(live) };
		const metaStyle = selected ? palette.style("accent", { inverse: true }) : palette.style("muted");
		if (selected) {
			// Fill the selected card's title bar cleanly for crisp contrast.
			canvas.drawText(innerX, curY, " ".repeat(innerW), row1Style, innerW, false, ascii);
		}
		drawPrimaryWithMeta(canvas, innerX, curY, innerX + innerW, primary, row1Style, meta, metaStyle, ascii);
		curY += 1;

		if (curY <= maxY) {
			const fromPart = fill(lang, TXT.detail.fromAssigner, { who: item.assignerLabel });
			const preview = redactCommandSecrets(item.text).replace(/\s+/g, " ").trim() || pickLang(lang, TXT.tasks.noBody);
			const sub = `  ${fromPart} · ${preview}`;
			canvas.drawText(
				innerX,
				curY,
				sub,
				selected ? palette.style("text") : palette.style("dim"),
				innerW,
				true,
				ascii,
			);
			curY += 1;
		}

		if (blockHeight === 3 && curY <= maxY) {
			curY += 1;
		}
	}
}

/**
 * Render output view for a node selected in the Workflows graph (`Enter` on a node):
 * - `agent` node: shows the executing member's transcript/live output identically to main-view role detail
 *   (bottom-anchored scrolling, `e` expand/fold tools, `t` toggles to the bound step task).
 * - `run` (gate) node: shows each shell check's status, duration/exit/cache metadata, summary, and live or
 *   persisted acceptance log lines (bottom-anchored scrolling so streaming output tracks the newest lines).
 * - `external` node: displays the upstream workflow reference summary.
 */
function drawWorkflowNodeOutputContent(input: {
	canvas: Canvas;
	innerX: number;
	startY: number;
	maxY: number;
	innerW: number;
	palette: ViewPalette;
	lang: StewardLanguage;
	snapshot: ViewSnapshot;
	wf: ViewWorkflow;
	node: ViewWfNode;
	transcript: readonly TranscriptEntry[] | undefined;
	hasMore?: boolean;
	historyCapped?: boolean;
	expanded: boolean;
	gateOutput: GateOutputView | undefined;
	scroll: number;
	now: number;
}): number {
	const { canvas, innerX, startY, maxY, innerW, palette, lang, snapshot, wf, node, transcript, hasMore, historyCapped, expanded, gateOutput, scroll, now } = input;
	const ascii = palette.ascii;
	const hLineChar = ascii ? "-" : "─";
	let curY = startY;

	if (node.kind === "external") {
		canvas.drawText(
			innerX,
			curY,
			fill(lang, TXT.wf.externalNode, { id: node.id }),
			palette.style("muted"),
			innerW,
			true,
			ascii,
		);
		return 0;
	}

	const vis = wfNodeVisual(node);
	const isQueuedGate = node.state === "running" && node.gateQueuePos !== undefined;
	const runSince = node.state === "running" && !isQueuedGate ? (node.startedAt ?? (node.kind === "run" ? node.updatedAt : undefined)) : undefined;
	const stateIcon = isQueuedGate ? (ascii ? "~" : "◌") : wfStateIcon(node.state, ascii);
	const stateText = isQueuedGate
		? fill(lang, TXT.wf.gateQueuedInspector, {
				pos: node.gateQueuePos!,
				dur: wfClock(now - (node.gateQueuedAt ?? node.updatedAt ?? now)),
			})
		: runSince !== undefined
			? `${wfStateWord(node, lang)} ${wfClock(now - runSince)}`
			: wfStateWord(node, lang);

	if (node.kind === "run") {
		// Gate header metadata
		const roundPart = wf.round > 1 ? ` · ${fill(lang, TXT.wf.round, { round: wf.round, rework: wf.reworkCount })}` : "";
		const actPart = node.activations > 1 ? ` · ${ascii ? "x" : "×"}${node.activations}` : "";
		const headLine = `${stateIcon} ${node.id} · ${stateText}${roundPart}${actPart}`;
		if (curY <= maxY) {
			canvas.drawText(innerX, curY++, headLine, palette.style(vis.color, { bold: true }), innerW, true, ascii);
		}
		if (node.run?.length && curY <= maxY) {
			canvas.drawText(
				innerX,
				curY++,
				`${pickLang(lang, TXT.wf.labelRun)}: $ ${node.run.join(" ; ")}`,
				palette.style("muted"),
				innerW,
				true,
				ascii,
			);
		}
		if (node.blockReason && curY <= maxY) {
			canvas.drawText(
				innerX,
				curY++,
				`${pickLang(lang, TXT.wf.labelBlocked)}: ${node.blockReason}`,
				palette.style("error"),
				innerW,
				true,
				ascii,
			);
		} else if (node.outputSummary && curY <= maxY) {
			canvas.drawText(
				innerX,
				curY++,
				`${pickLang(lang, TXT.wf.labelOut)}: ${node.outputSummary}`,
				palette.style("muted"),
				innerW,
				true,
				ascii,
			);
		}
		if (curY <= maxY) {
			canvas.drawHLine(innerX, curY++, innerW, hLineChar, palette.style("borderMuted"));
		}

		const logRows = Math.max(0, maxY - curY + 1);
		if (logRows <= 0) return 0;

		const rows: DetailVisualRow[] = [];
		const entries = gateOutput?.entries ?? [];
		if (isQueuedGate && entries.length > 0) {
			rows.push({
				text: fill(lang, TXT.wf.gateQueuedDetail, {
					pos: node.gateQueuePos!,
					dur: wfClock(now - (node.gateQueuedAt ?? node.updatedAt ?? now)),
				}),
				style: palette.style("warning", { bold: true }),
			});
			rows.push({ text: "", style: palette.style("dim") });
		}
		for (let idx = 0; idx < entries.length; idx++) {
			const entry = entries[idx]!;
			if (idx > 0) rows.push({ text: "", style: palette.style("dim") });
			const badge =
				entry.status === "passed" || entry.status === "cached"
					? ascii ? "+" : "✓"
					: entry.status === "failed"
						? ascii ? "x" : "✗"
						: entry.status === "running"
							? ascii ? "*" : "●"
							: ascii ? "o" : "○";
			const badgeStyle =
				entry.status === "passed" || entry.status === "cached"
					? palette.style("success", { bold: true })
					: entry.status === "failed"
						? palette.style("error", { bold: true })
						: entry.status === "running"
							? palette.style("accent", { bold: true })
							: palette.style("dim", { bold: true });
			const metaParts: string[] = [];
			if (entry.status === "cached") {
				metaParts.push(fill(lang, TXT.wf.gateCached, { from: entry.cachedFrom ?? "cache" }));
			} else {
				if (entry.exitCode !== undefined && entry.exitCode !== null) metaParts.push(`exit ${entry.exitCode}`);
				if (entry.durationMs !== undefined) {
					metaParts.push(formatDuration(entry.durationMs));
				} else if (entry.status === "running" && runSince !== undefined) {
					metaParts.push(wfClock(now - runSince));
				}
			}
			const metaSuffix = metaParts.length > 0 ? ` (${metaParts.join(" · ")})` : "";
			for (const part of wrapLogLine(`${badge} $ ${entry.command}${metaSuffix}`, innerW)) {
				rows.push({ text: part, style: badgeStyle });
			}
			if (entry.displayPath) {
				for (const part of wrapLogLine(`  ${entry.displayPath}`, innerW)) {
					rows.push({ text: part, style: palette.style("dim") });
				}
			}
			if (entry.summary?.length) {
				const sumText = entry.summary.map((s) => `${s.name}: ${s.status}`).join(" · ");
				for (const part of wrapLogLine(`  ${sumText}`, innerW)) {
					rows.push({ text: part, style: palette.style("muted") });
				}
			}
			if (entry.lines.length > 0) {
				for (const rawLine of entry.lines) {
					if (!rawLine.trim()) {
						rows.push({ text: "", style: palette.style("dim") });
						continue;
					}
					const lineStyle =
						entry.status === "failed" &&
						/\berror\b|\bFAIL\b|\bAssertionError\b|TS\d+:|SyntaxError|TypeError|ReferenceError/i.test(rawLine)
							? palette.style("error")
							: palette.style("text");
					for (const part of wrapLogLine(rawLine, innerW)) {
						rows.push({ text: part, style: lineStyle });
					}
				}
			} else if (entry.errorSnippet) {
				for (const part of wrapLogLine(`  ${entry.errorSnippet}`, innerW)) {
					rows.push({ text: part, style: palette.style("error") });
				}
			} else if (entry.status === "running") {
				rows.push({ text: `  ${pickLang(lang, TXT.wf.gateRunningEmpty)}`, style: palette.style("dim") });
			} else if (entry.status !== "waiting" && entry.status !== "cached") {
				rows.push({ text: `  ${pickLang(lang, TXT.wf.gateNoLog)}`, style: palette.style("dim") });
			}
		}

		if (rows.length === 0) {
			const emptyText = isQueuedGate
				? fill(lang, TXT.wf.gateQueuedDetail, {
						pos: node.gateQueuePos!,
						dur: wfClock(now - (node.gateQueuedAt ?? node.updatedAt ?? now)),
					})
				: node.state === "running"
					? pickLang(lang, TXT.wf.gateRunningEmpty)
					: node.state === "skipped"
						? pickLang(lang, TXT.wf.gateSkipped)
						: pickLang(lang, TXT.wf.gateWaiting);
			canvas.drawText(
				innerX,
				curY,
				emptyText,
				isQueuedGate ? palette.style("warning", { bold: true }) : palette.style("dim"),
				innerW,
				true,
				ascii,
			);
			return 0;
		}

		const maxOffset = Math.max(0, rows.length - logRows);
		const clampedScroll = Math.max(0, Math.min(scroll, maxOffset));
		const start = Math.max(0, rows.length - logRows - clampedScroll);
		const slice = rows.slice(start, start + logRows);
		for (let i = 0; i < slice.length; i++) {
			const row = slice[i]!;
			canvas.drawText(innerX, curY + i, row.text, row.style, innerW, false, ascii);
		}
		return maxOffset;
	}

	// Agent node: mirror the main-view role detail pane (member output/transcript + live streaming tail).
	const executor = node.executor;
	const isBoss = executor === "boss";
	const member =
		!isBoss && executor ? snapshot.departments.flatMap((d) => d.members).find((m) => m.name === executor) : undefined;
	const whoPart = `${node.label}${node.role ? ` (${roleLabel(node.role, lang)})` : ""}`;
	const taskPart = node.taskId ? ` · ${node.taskId}` : "";
	const headLine = `${stateIcon} ${node.id} · ${stateText} · ${whoPart}${taskPart}`;
	if (curY <= maxY) {
		canvas.drawText(innerX, curY++, headLine, palette.style(vis.color, { bold: true }), innerW, true, ascii);
	}
	if (member && curY <= maxY) {
		const stVis = palette.stateVisual(member.state);
		const placeholder = pickLang(lang, TXT.detail.defaultValue);
		const baseModel = member.model ?? snapshot.boss.model ?? placeholder;
		const effThinking = member.thinkingLevel ?? snapshot.boss.thinkingLevel ?? placeholder;
		const statusLine = fill(lang, TXT.detail.memberState, {
			head: `${stVis.icon} ${stVis.label}`,
			dur: memberDuration(member, now),
			active: "",
			model: baseModel,
			thinking: effThinking,
		});
		canvas.drawText(innerX, curY++, statusLine, palette.style("muted"), innerW, true, ascii);
		if (member.taskText && curY <= maxY) {
			canvas.drawText(
				innerX,
				curY++,
				`${labelPrefix(lang, "taskContent")}${redactCommandSecrets(member.taskText).replace(/\s+/g, " ")}`,
				palette.style("muted"),
				innerW,
				true,
				ascii,
			);
		}
	} else if (node.goal && curY <= maxY) {
		canvas.drawText(
			innerX,
			curY++,
			`${pickLang(lang, TXT.wf.labelGoal)}: ${node.goal}`,
			palette.style("muted"),
			innerW,
			true,
			ascii,
		);
	}
	if (curY <= maxY) {
		canvas.drawHLine(innerX, curY++, innerW, hLineChar, palette.style("borderMuted"));
	}

	const logRows = Math.max(0, maxY - curY + 1);
	if (logRows <= 0) return 0;

	if (!executor) {
		canvas.drawText(innerX, curY, pickLang(lang, TXT.wf.noExecutor), palette.style("dim"), innerW, true, ascii);
		return 0;
	}

	const visualRows = buildDetailVisualRows({
		isBoss,
		snapshot,
		member,
		transcript,
		hasMore,
		historyCapped,
		expanded,
		innerW,
		palette,
		lang,
	});
	if (visualRows.length === 0) {
		const fallbackMsg = node.outputSummary ? `${pickLang(lang, TXT.wf.labelOut)}: ${node.outputSummary}` : pickLang(lang, TXT.detail.noRecentOutput);
		canvas.drawText(innerX, curY, fallbackMsg, palette.style("dim"), innerW, true, ascii);
		return 0;
	}

	const maxOffset = Math.max(0, visualRows.length - logRows);
	const clampedScroll = Math.max(0, Math.min(scroll, maxOffset));
	const start = Math.max(0, visualRows.length - logRows - clampedScroll);
	const slice = visualRows.slice(start, start + logRows);
	for (let i = 0; i < slice.length; i++) {
		const row = slice[i]!;
		canvas.drawText(innerX, curY + i, row.text, row.style, innerW, false, ascii);
	}
	return maxOffset;
}

/**
 * Shared task detail renderer used by both the global `k` Task Tree panel and the per-role Task List (`t` inside Role Detail).
 * Renders full metadata, live/archived plan steps, full wrapped task contract, and full on-disk deliverable Markdown content.
 * Returns the maximum scroll offset so the caller can clamp its scroll cursor.
 */
function drawTaskDetailContent(input: {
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

function inFlightStateVisual(
	item: ViewTaskItem,
	palette: ViewPalette,
	lang: StewardLanguage = "en",
): { icon: string; label: string; style: CellStyle } {
	if (item.state === "active") {
		return {
			icon: palette.ascii ? "*" : "●",
			label: pickLang(lang, TXT.inflight.running),
			style: palette.style("success", { bold: true }),
		};
	}
	if (item.state === "pending_review") {
		return {
			icon: palette.ascii ? "?" : "◐",
			label: pickLang(lang, item.reportedDone ? TXT.inflight.toVerify : TXT.inflight.toRuling),
			style: palette.style("warning", { bold: true }),
		};
	}
	return { icon: palette.ascii ? "." : "◌", label: pickLang(lang, TXT.inflight.queued), style: palette.style("muted") };
}

function historyOutcomeVisual(
	item: ViewTaskHistoryItem,
	palette: ViewPalette,
	lang: StewardLanguage = "en",
): { icon: string; label: string; style: CellStyle } {
	if (item.outcome === "done") {
		return {
			icon: palette.ascii ? "+" : "✓",
			label: pickLang(lang, TXT.history.done),
			style: palette.style("success", { bold: true }),
		};
	}
	if (item.outcome === "cancelled") {
		return {
			icon: palette.ascii ? "x" : "✕",
			label: pickLang(lang, TXT.history.cancelled),
			style: palette.style("warning", { bold: true }),
		};
	}
	return { icon: palette.ascii ? "!" : "■", label: pickLang(lang, TXT.history.stopped), style: palette.style("error", { bold: true }) };
}

function wrapMultiParagraphs(text: string, width: number, ascii: boolean): string[] {
	const lines: string[] = [];
	for (const rawLine of text.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		const wrapped = wrapDisplayLines(trimmed, width, 40, ascii);
		lines.push(...wrapped);
	}
	return lines;
}

function drawPlanStepRow(
	canvas: Canvas,
	x: number,
	y: number,
	maxW: number,
	step: TaskPlanSnapshot["steps"][number],
	isFirst: boolean,
	palette: ViewPalette,
): void {
	if (maxW <= 0) return;
	const branch = isFirst ? (palette.ascii ? "\\- " : "└ ") : "  ";
	let curX = x;
	const limitX = x + maxW;
	curX += canvas.drawText(curX, y, branch, palette.style("dim"), limitX - curX, false, palette.ascii);
	if (curX >= limitX) return;
	if (step.status === "done") {
		const icon = palette.ascii ? "+ " : "✓ ";
		curX += canvas.drawText(curX, y, icon, palette.style("success", { bold: true }), limitX - curX, false, palette.ascii);
		if (curX < limitX) {
			canvas.drawText(curX, y, step.title, palette.style("muted"), limitX - curX, true, palette.ascii);
		}
	} else if (step.status === "in_progress") {
		const icon = palette.ascii ? "* " : "● ";
		curX += canvas.drawText(curX, y, icon, palette.style("warning", { bold: true }), limitX - curX, false, palette.ascii);
		if (curX < limitX) {
			canvas.drawText(curX, y, step.title, palette.style("text", { bold: true }), limitX - curX, true, palette.ascii);
		}
	} else {
		const icon = palette.ascii ? "o " : "○ ";
		canvas.drawText(curX, y, `${icon}${step.title}`, palette.style("dim"), limitX - curX, true, palette.ascii);
	}
}

export function planItemsOf(snapshot: ViewSnapshot, lang: StewardLanguage = "en"): ViewTaskItem[] {
	const items = snapshot.tasks.filter((t) => Boolean(t.plan?.steps.length));
	if (snapshot.boss.plan?.steps.length && !items.some((t) => t.target === "boss")) {
		items.unshift({
			taskId: "boss-root",
			assigner: "user",
			assignerLabel: pickLang(lang, TXT.node.user),
			target: "boss",
			targetLabel: "boss",
			department: "",
			state: "active",
			text: snapshot.taskTitle ?? pickLang(lang, TXT.plan.rootTask),
			createdAt: snapshot.boss.plan.updatedAt,
			plan: snapshot.boss.plan,
		});
	}
	return items;
}

/**
 * Within `[x, maxX)` first reserve room for the trailing metadata, giving the remaining column width entirely to the main text;
 * truncate the main text only when the whole row truly does not fit, always keeping 1 blank cell between the main text and the metadata.
 */
export function drawPrimaryWithMeta(
	canvas: Canvas,
	x: number,
	y: number,
	maxX: number,
	primary: string,
	primaryStyle: CellStyle,
	meta: string,
	metaStyle: CellStyle,
	ascii: boolean,
): void {
	const avail = Math.max(0, maxX - x);
	if (avail <= 0) return;
	if (!meta) {
		canvas.drawText(x, y, primary, primaryStyle, avail, true, ascii);
		return;
	}
	const metaW = visibleWidth(meta);
	const primaryBudget =
		avail > metaW + 8
			? avail - metaW - 1
			: Math.min(avail, Math.max(4, Math.floor(avail * 0.55)));
	const used = canvas.drawText(x, y, primary, primaryStyle, primaryBudget, true, ascii);
	const metaX = used > 0 ? x + used + 1 : x;
	if (metaX < maxX) {
		canvas.drawText(metaX, y, meta, metaStyle, maxX - metaX, true, ascii);
	}
}

function drawTasksPane(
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
			? wfSel.node.kind === "run"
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
			const geometry = drawWorkflowsOverview(canvas, workflows, { x: innerX, y: curY, w: innerW, h: overviewRows }, {
				palette,
				lang,
				now: state.now,
				motion: state.motion ?? true,
				state: state.wf ?? { cursor: 0, focus: "list", overview: true },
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

function drawBottomBar(
	canvas: Canvas,
	snapshot: ViewSnapshot,
	layout: ViewLayout,
	palette: ViewPalette,
	state: RenderState,
): void {
	const { y, w } = layout.bottomBar;
	const borderStyle = palette.style("borderMuted");
	const hChar = palette.ascii ? "-" : "─";
	canvas.setCell(0, y, palette.ascii ? "+" : "╰", borderStyle);
	canvas.drawHLine(1, y, Math.max(0, w - 2), hChar, borderStyle);
	canvas.setCell(w - 1, y, palette.ascii ? "+" : "╯", borderStyle);

	// [key, description, priority]: 0 is mandatory (the close/back key of the current page); larger numbers yield their slot first.
	// The yield order is fixed: `Esc` (always kept) → `h help` → `k tasks` → remaining extra hints.
	// Every group is "key + space + full description" and is placed or yielded as a whole, never cut in half at any width.
	// The `q` of the detail pages (member detail / task detail) only goes back one level like `Esc`, so it joins the mandatory set,
	// leaving the saved width to the hints below that may actually need to yield.
	type Hint = [key: string, label: string, priority: number];
	const lang = state.lang ?? "en";
	const K = (key: keyof typeof TXT.keys) => pickLang(lang, TXT.keys[key]);
	let hints: Hint[];
	if (state.tasksOpen) {
		if (state.tasksDetailOpen) {
			if (state.tasksTab === "workflows") {
				const sel = workflowSelectedNode(snapshot.workflows ?? [], state.wf);
				const mode: WfDetailMode = state.wfDetailMode ?? "output";
				if (sel?.node.kind === "run") {
					hints = [
						["Esc/q", K("back"), 0],
						["↑↓", K("scrollLog"), 4],
					];
				} else if (mode === "task") {
					// Opened from graph focus (`t`): Esc leaves the detail and lands on the graph, so only the output → task path returns to output.
					hints = [
						["Esc/q", K(state.wfDetailEnteredViaTask ? "back" : "wfBackOutput"), 0],
						["↑↓", K("scroll"), 4],
						["t", K("wfNodeOutput"), 5],
					];
				} else {
					hints = [
						["Esc/q", K("back"), 0],
						["↑↓", K("scrollLog"), 4],
						...(sel?.node.kind === "agent"
							? ([
									["t", K("wfNodeTask"), 5],
									["e", state.wfDetailExpanded ? K("foldTools") : K("expandTools"), 6],
								] as Hint[])
							: []),
					];
				}
			} else {
				hints = [["Esc/q", K("backToList"), 0], ["↑↓", K("scroll"), 4]];
			}
		} else if (state.tasksTab === "workflows") {
			const sel = workflowSelectedNode(snapshot.workflows ?? [], state.wf);
			hints = state.wf?.codeMode
				? [
						["Esc/c", K("wfGraphView"), 0],
						["↑↓", K("scroll"), 3],
						...(!state.wf?.overview ? ([["a", K("wfOverview"), 4]] as Hint[]) : []),
						["q", K("close"), 2],
					]
				: state.wf?.overview
					? [
							["Esc", K("wfNormalView"), 0],
							["←→↑↓", K("wfMoveNode"), 3],
							["Enter", K("wfNodeOutput"), 3],
							...(sel?.node.kind === "agent" ? ([["t", K("wfNodeTask"), 5]] as Hint[]) : []),
							["c", K("wfCodeView"), 3],
							["z", K("wfDensity"), 4],
							["q", K("close"), 2],
						]
					: state.wf?.focus === "graph"
						? [
								["Esc", K("wfBackList"), 0],
								["←→↑↓", K("wfMoveNode"), 4],
								["Enter", K("wfNodeOutput"), 4],
								...(sel?.node.kind === "agent" ? ([["t", K("wfNodeTask"), 5]] as Hint[]) : []),
								["c", K("wfCodeView"), 3],
								["a", K("wfOverview"), 3],
								["z", K("wfDensity"), 4],
								["q", K("close"), 2],
							]
						: [
								["Esc/k", K("backToMain"), 0],
								["Tab/←→", K("switchTab"), 4],
								["↑↓", K("select"), 4],
								["Enter", K("wfEnterGraph"), 4],
								["c", K("wfCodeView"), 3],
								["a", K("wfOverview"), 3],
								["z", K("wfDensity"), 4],
								["q", K("close"), 2],
							];
		} else {
			hints = [["Esc/k", K("backToMain"), 0], ["Tab/←→", K("switchTab"), 4], ["↑↓", K("select"), 4], ["Enter", K("details"), 4], ["q", K("close"), 2]];
		}
	} else if (state.detailId) {
		const isPool = state.detailId.startsWith("pool:");
		const mode: DetailMode = isPool
			? state.detailMode === "task_detail"
				? "task_detail"
				: "tasks"
			: (state.detailMode ?? "log");
		if (mode === "task_detail") {
			hints = [
				["Esc/q", K("backToTasks"), 0],
				["↑↓", K("scroll"), 4],
			];
		} else if (mode === "tasks") {
			hints = [
				["Esc/q", isPool ? K("back") : K("backToLog"), 0],
				["↑↓", K("select"), 4],
				["Enter", K("details"), 4],
			];
		} else {
			const roleCount = roleTasksOf(snapshot, state.detailId).length;
			hints = [
				["Esc/q", K("back"), 0],
				["↑↓", K("scrollLog"), 4],
				["t", fill(lang, TXT.keys.roleTasks, { n: roleCount }), 5],
				["e", state.detailExpanded ? K("foldTools") : K("expandTools"), 6],
			];
		}
	} else {
		// Array order is render order (in wide mode it matches the legacy hint order); priority only decides who yields first.
		hints = [
			["Esc", K("close"), 0],
			["Tab", K("pickMember"), 3],
			["Enter", K("details"), 4],
			["k", fill(lang, TXT.keys.tasks, { n: snapshot.tasks.length }), 2],
			["t", K("timeline"), 5],
			["f", K("filter"), 6],
			["r", K("replay"), 7],
			...(layout.totalPages > 1 ? ([["←→", K("paging"), 8]] as Hint[]) : []),
			...(layout.maxScrollY > 0 ? ([["↑↓", K("scroll"), 8]] as Hint[]) : []),
		];
	}
	// Advertise `h` only when the help overlay really fits at the current width: hide the whole item when it does not.
	// Since the hidden `h` item is not in `hints` at all, the fitting loop simply picks the placeable hints by priority.
	const helpVisible = helpOverlayGeometry(layout, palette.ascii, lang) !== undefined;
	if (helpVisible) hints.push(["h", K("help"), 1]);

	const sep = " · ";
	const cellW = ([key, label]: Hint) => visibleWidth(key) + 1 + visibleWidth(label);
	/**
	 * Total group width = the groups + separators between groups. The bottom bar takes 1 frame column on each side, the group area keeps 1 blank cell on the left
	 * and 2 unframed columns on the right, so the usable width is w - 5 (at the 20-column floor it leaves exactly the current-page exit key).
	 */
	const barW = (list: Hint[]) =>
		list.reduce((sum, hint) => sum + cellW(hint), 0) + Math.max(0, list.length - 1) * visibleWidth(sep);
	const capacity = w - 5;
	// Place in ascending priority order and stop at the first one that does not fit: yielding strictly decreases by priority,
	// so the bottom bar never becomes discontinuous (no low-priority group squeezing in while a high-priority one is missing).
	const kept = new Set<number>([0]);
	const candidates = hints
		.slice(1)
		.map((hint, i) => ({ hint, i: i + 1 }))
		.sort((a, b) => a.hint[2] - b.hint[2] || a.i - b.i);
	for (const { i } of candidates) {
		if (barW(hints.filter((_, idx) => kept.has(idx) || idx === i)) > capacity) break;
		kept.add(i);
	}
	const keyStyle = palette.style("accent", { bold: true });
	const labelStyle = palette.style("muted");
	const sepStyle = palette.style("dim");
	let x = 2;
	const end = w - 2;
	// Render the kept items in their original order: in wide mode both hint order and key bindings stay unchanged.
	let first = true;
	for (const [i, [key, label]] of hints.entries()) {
		if (!kept.has(i)) continue;
		if (!first) x += canvas.drawText(x, y, sep, sepStyle, end - x, false, palette.ascii);
		first = false;
		// Normal kept items all pass the width budget and never need an ellipsis; only at extremely narrow widths, when even the mandatory items do not fit,
		// does it fall back to ellipsis truncation to avoid overflowing the frame.
		x += canvas.drawText(x, y, key, keyStyle, end - x, false, palette.ascii);
		x += canvas.drawText(x, y, ` ${label}`, labelStyle, end - x, true, palette.ascii);
	}
}

/**
 * Geometry and visibility check of the help overlay: the bottom bar decides from it whether to advertise `h`, and drawing plus input key swallowing share it,
 * guaranteeing that "an advertised key is always visible" and "an overlay that cannot be drawn does not eat key presses".
 */
export function helpOverlayGeometry(
	layout: ViewLayout,
	ascii: boolean,
	lang: StewardLanguage = "en",
): { x: number; y: number; boxW: number; boxH: number; keyW: number } | undefined {
	const rows = helpRows(lang);
	const legend = helpLegend(ascii, lang);
	const keyW = Math.max(...rows.map(([key]) => visibleWidth(key)), ...legend.map(([key]) => visibleWidth(key))) + 2;
	const textW = Math.max(...rows.map(([, text]) => visibleWidth(text)), ...legend.map(([, text]) => visibleWidth(text)));
	const boxW = Math.min(layout.width - 4, keyW + textW + 4);
	const totalRows = rows.length + 1 + legend.length;
	const boxH = Math.min(layout.height - 2, totalRows + 2);
	if (boxW < 24 || boxH < 5) return undefined;
	return {
		x: Math.floor((layout.width - boxW) / 2),
		y: Math.max(1, Math.floor((layout.height - boxH) / 2)),
		boxW,
		boxH,
		keyW,
	};
}

function helpRows(lang: StewardLanguage = "en"): Array<[string, string]> {
	const T = TXT.help;
	return [
		["Esc / q", pickLang(lang, T.close)],
		["← / →", pickLang(lang, T.paging)],
		["↑ / ↓ / PgUp / PgDn", pickLang(lang, T.scroll)],
		["Tab / Shift+Tab", pickLang(lang, T.select)],
		["Enter", pickLang(lang, T.enter)],
		["k", pickLang(lang, T.tasks)],
		["p / w", pickLang(lang, T.plans)],
		["t", pickLang(lang, T.timeline)],
		["f", pickLang(lang, T.filter)],
		["r", pickLang(lang, T.replay)],
		["e", pickLang(lang, T.expandTools)],
		["h", pickLang(lang, T.helpToggle)],
	];
}

function helpLegend(ascii: boolean, lang: StewardLanguage = "en"): Array<[string, string]> {
	const T = TXT.help;
	return ascii
		? [
				["> ===", pickLang(lang, T.legendFlightAscii)],
				["...", pickLang(lang, T.legendRouteAscii)],
			]
		: [
				["▶━━━━", pickLang(lang, T.legendFlight)],
				["┈┈┈▼", pickLang(lang, T.legendRoute)],
			];
}

function drawHelpOverlay(canvas: Canvas, layout: ViewLayout, palette: ViewPalette, lang: StewardLanguage = "en"): void {
	const geo = helpOverlayGeometry(layout, palette.ascii, lang);
	if (!geo) return;
	const rows = helpRows(lang);
	const legend = helpLegend(palette.ascii, lang);
	const { x, y, boxW, boxH, keyW } = geo;
	canvas.drawBox(x, y, boxW, boxH, palette.style("accent", { bold: true }), {
		kind: "rounded",
		title: pickLang(lang, TXT.help.title),
		rightTitle: pickLang(lang, TXT.help.anyKey),
		rightTitleStyle: palette.style("muted"),
		fill: true,
		ascii: palette.ascii,
	});
	const innerW = boxW - 4;
	// Compress the key column width in narrow windows (e.g. 28 columns, innerW=20) so the description text never crosses the right frame `│`.
	const colKeyW = Math.min(keyW, Math.max(8, innerW - 6));
	const lines: Array<[string, string, CellStyle] | undefined> = [
		...rows.map(([key, text]): [string, string, CellStyle] => [key, text, palette.style("accent", { bold: true })]),
		undefined,
		...legend.map(([key, text]): [string, string, CellStyle] => [key, text, palette.style("success", { bold: true })]),
	];
	// When a short terminal cannot show all shortcuts, the last row must state how many rows are hidden: silent truncation would make people think they had seen it all.
	const innerRows = boxH - 2;
	const overflow = lines.length - innerRows;
	const visible = overflow > 0 ? innerRows - 1 : innerRows;
	for (let i = 0; i < Math.min(lines.length, visible); i++) {
		const line = lines[i];
		if (!line) continue;
		const [key, text, keyStyle] = line;
		const used = canvas.drawText(x + 2, y + 1 + i, key, keyStyle, Math.min(colKeyW, innerW), true, palette.ascii);
		const textStart = x + 2 + Math.max(used, colKeyW);
		const remainW = x + 2 + innerW - textStart;
		if (remainW > 0) {
			canvas.drawText(textStart, y + 1 + i, text, palette.style("text"), remainW, true, palette.ascii);
		}
	}
	if (overflow > 0) {
		const hidden = lines.length - visible;
		canvas.drawText(x + 2, y + boxH - 2, fill(lang, TXT.help.overflow, { n: hidden }), palette.style("muted"), innerW, true, palette.ascii);
	}
}

function pickStateIcon(state: string, icon: string, altIcon: string | undefined, now: number): string {
	if (state === "running" && altIcon) {
		return Math.floor(now / 500) % 2 === 0 ? icon : altIcon;
	}
	return icon;
}

function memberDuration(member: MemberView, now: number): string {
	if (member.state === "waiting") {
		const start = member.waitStartedAt ?? member.lastEventAt;
		return formatDuration(Math.max(0, now - start));
	}
	if (member.state === "running" || member.state === "stuck") {
		const start = member.runStartedAt ?? member.lastEventAt;
		return formatDuration(Math.max(0, now - start));
	}
	if (member.state === "interrupted" && member.priorRunMs && member.priorRunMs > 0) {
		return formatDuration(member.priorRunMs);
	}
	if (member.state === "idle") {
		return formatShortDuration(now - member.lastEventAt);
	}
	return "";
}

function recentMemberLines(member: MemberView, count: number): string[] {
	const out: string[] = [];
	if (member.recent?.length) out.push(...member.recent);
	if (member.lastText) out.push(member.lastText);
	if (out.length === 0 && member.preview) out.push(member.preview);
	return out.slice(-count);
}

function latestMemberLine(member: MemberView): string {
	const lines = recentMemberLines(member, 1);
	return lines[0] ?? "";
}
