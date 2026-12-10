import { sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";
import { roleLabel } from "../../rack/rack-protocol.js";
import { taskDisplayTitle } from "../../workflow/brief.js";
import { formatCacheRate } from "../../workflow/metrics.js";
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
} from "./messages.js";
import { renderSparkline, type ViewPalette } from "./palette.js";
import { type StewardLanguage, fill, labelPrefix, LIST_SEP, pickLang, TXT, type ViewLabelKey } from "./text.js";
import { drawMessageArrows } from "./paths.js";
import {
	buildHistoryTaskTreeRows,
	buildInflightTaskTreeRows,
	buildWaitingTreeRows,
	type TaskTreeRow,
	type WaitingTreeRow,
} from "./task-tree.js";
import type {
	CardBubble,
	MemberView,
	Rect,
	TasksTab,
	TimelineMode,
	ViewFilter,
	ViewMessage,
	ViewSnapshot,
	ViewTaskHistoryItem,
	ViewTaskItem,
} from "./types.js";

export interface RenderState {
	now: number;
	selectedId: string | undefined;
	detailId: string | undefined;
	detailScroll: number;
	showHelp: boolean;
	tasksOpen?: boolean;
	tasksTab?: TasksTab;
	tasksCursor?: number;
	tasksDetailOpen?: boolean;
	tasksDetailScroll?: number;
	filter: ViewFilter;
	timelineMode: TimelineMode;
	timelineCursor: number;
	arrows: readonly ActiveArrowState[];
	/** 界面语言：由 `ViewConfig.language` 透传（默认 en，zh 逐字沿用旧中文）。 */
	lang?: StewardLanguage;
	/**
	 * 渲染期回写的「还能滚多远」上限：详情页画完就写入，调用方据此把
	 * detailScroll / tasksDetailScroll 钳回区间，避免滚过头之后要连按十几次才回来。
	 */
	scrollLimits?: { detail: number; tasksDetail: number };
}

/** 把视图快照、布局与活跃箭头渲染到二维字符画布，返回固定行数 ANSI 文本。 */
export function renderViewToCanvas(
	inputSnapshot: ViewSnapshot,
	layout: ViewLayout,
	palette: ViewPalette,
	state: RenderState,
): Canvas {
	let snapshot = inputSnapshot;
	const canvas = new Canvas(layout.width, layout.height);
	// 每帧重算滚动上限：本帧没画到的详情页对应上限为 0（等于回到顶部）。
	if (state.scrollLimits) {
		state.scrollLimits.detail = 0;
		state.scrollLimits.tasksDetail = 0;
	}
	const allDeptNames = snapshot.departments.map((d) => d.name).filter(Boolean);

	// 收集起飞高亮与抵达闪烁的目标集合；通过过滤的箭头目标处于起飞/飞行阶段时先不画气泡（实时与 `r` 重放同一条动画路径），抵达后再画。
	const glowingIds = new Set<string>();
	const flashingIds = new Set<string>();
	const inFlightTargets = new Set<string>();
	for (const arrow of state.arrows) {
		if (!passesFilter(arrow.msg, state.filter, state.selectedId)) continue;
		if (arrow.sourceGlow) glowingIds.add(arrow.msg.from);
		if (arrow.targetFlash) flashingIds.add(arrow.msg.to);
		if (arrow.phase === "launch" || arrow.phase === "fly") inFlightTargets.add(arrow.msg.to);
	}
	if (inFlightTargets.size > 0) {
		const bubbles = { ...snapshot.bubbles };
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
		drawMessageArrows(canvas, layout, palette, state.arrows, state.selectedId, (msg) =>
			passesFilter(msg, state.filter, state.selectedId),
		);
	}
	drawBusLabel(canvas, layout, palette, mainView ? state : undefined);

	if (layout.recallBar) drawRecallBar(canvas, snapshot, layout.recallBar, palette, state.now, state.lang ?? "en");
	if (layout.timelineRect) drawTimeline(canvas, snapshot, layout.timelineRect, palette, state);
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

function passesFilter(msg: ViewMessage, filter: ViewFilter, selectedId: string | undefined): boolean {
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
	if (filter === "selected" && selectedId) return isMessageRelated(msg, selectedId);
	return true;
}

/**
 * 结构化标签行：正文与「标签」同源于双语字面，着色按 `labelKey` 判定，
 * 不再对行首文案做 `startsWith("任务内容：")` 之类的前缀匹配（en/zh 共用同一判定 token）。
 */
interface LabeledLine {
	labelKey?: ViewLabelKey;
	text: string;
}

/** 标签行的着色：accent 系为小节标题，`flow` 加粗正文，其余按 `fallback` 基调。 */
function labelLineStyle(palette: ViewPalette, labelKey: ViewLabelKey | undefined, fallback: "text" | "muted"): CellStyle {
	switch (labelKey) {
		case "chain":
		case "taskContent":
		case "lastReport":
		case "closeSummary":
		case "title":
		case "taskSource":
			return palette.style("accent", { bold: true });
		case "flow":
			return palette.style("text", { bold: true });
		case "node":
			return palette.style("text");
		default:
			return palette.style(fallback);
	}
}

/** 把「标签 + 正文」整段折行，只有首行带 labelKey（窄窗截断后的前缀残片仍是同一行，着色不掉）。 */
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

	if (snapshot.taskTitle && x + 6 < maxLeftX) {
		const bossCounts = snapshot.boss.plan?.steps.length ? planCounts(snapshot.boss.plan) : undefined;
		const tag = bossCounts
			? fill(lang, TXT.unit.steps, bossCounts)
			: snapshot.draftPhase
				? phaseLabel(snapshot.draftPhase, lang)
				: undefined;
		const taskStr = `${hChar} ${snapshot.taskTitle}${tag ? ` (${tag})` : ""} `;
		x += canvas.drawText(x, 0, taskStr, palette.style("text"), maxLeftX - x, true, palette.ascii);
	}

	if (snapshot.alertCount > 0 && x + 5 < maxLeftX) {
		const blink = Math.floor(state.now / 500) % 2 === 0;
		const alertIcon = palette.ascii ? "!" : "⚠";
		const alertStyle = palette.style("warning", { bold: true, inverse: blink });
		x += canvas.drawText(x, 0, ` ${alertIcon}${snapshot.alertCount} `, alertStyle, maxLeftX - x, false, palette.ascii);
	}

	if (snapshot.tasks.length > 0 && x + 8 < maxLeftX) {
		const taskBadge = fill(
			lang,
			state.tasksOpen ? TXT.topBar.tasksOpen : TXT.topBar.tasksIdle,
			{ n: snapshot.tasks.length },
		);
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

	// 左上「(你)」节点。
	if (mode !== "list" && userNode.w >= 4) {
		const userGlow = glowingIds.has("user");
		const style = userGlow ? palette.style("text", { bold: true, inverse: true }) : palette.style("text", { bold: true });
		canvas.drawText(userNode.x, userNode.y, fill(lang, TXT.node.youParen, {}), style, userNode.w, false, palette.ascii);
	}

	// 右上「⚙ steward」系统节点（专用系统配色）。
	if (mode !== "list" && systemNode.w >= 4) {
		const sysActive = glowingIds.has("system") || flashingIds.has("system");
		const style = palette.systemStyle({ bold: true, inverse: sysActive });
		const label = systemNode.w >= 10 ? `${palette.icons.system} steward` : `${palette.icons.system} sys`;
		canvas.drawText(systemNode.x, systemNode.y, label, style, systemNode.w, true, palette.ascii);
	}

	// 居中 BOSS 卡。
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
		const elapsed = (boss.priorRunMs ?? 0) + (boss.runStartedAt ? Math.max(0, state.now - boss.runStartedAt) : 0);
		const dur = boss.runStartedAt || (boss.priorRunMs ?? 0) > 0 ? ` ${formatDuration(elapsed)}` : "";
		stateText = fill(lang, TXT.boss.thinking, { icon: palette.icons.spinner[spinIdx]!, dur });
		stateStyle = palette.style("success", { bold: true });
	} else if (boss.state === "waiting") {
		const remain = boss.waitUntil ? Math.max(0, boss.waitUntil - state.now) : 0;
		const waitIcon = palette.ascii ? "~" : "◌";
		stateText = remain > 0
			? fill(lang, TXT.boss.waiting, { icon: waitIcon, dur: formatDuration(remain) })
			: fill(lang, TXT.boss.waitingReceipt, { icon: waitIcon });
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

	// 当有 pendingHint 占了右上角时把状态放进第一行；若 boss 处于 waiting，弱弱地提示正在等谁。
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

	// boss 有执行计划且卡片够高时，首行给一条计划进度：`计划 1/3 · ● 当前步骤`（完整步骤树按 p 查看）。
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

/** 在气泡有效期内暂时借用目标卡片内部区域展示消息来源、类型与折行正文；正文超出卡片内宽或可用行数就截断。 */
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
	// 系统消息的来源标签本身带 `⚙`，与类型图标重复时去掉一个（`⚙ 来自 steward`，而不是 `⚙ 来自 ⚙ steward`）。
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

/** 外框左右两条竖线（顶栏、时间线标题、底栏各自画自己的角）。 */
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
	// 总线两端接到外框上。
	canvas.setCell(0, y, palette.ascii ? "+" : "╞", busStyle);
	canvas.setCell(layout.width - 1, y, palette.ascii ? "+" : "╡", busStyle);
}

/**
 * 总线右端的标签位：
 * - 有消息在飞时显示最新一条的「发送方 → 接收方 · 类型」，颜色与箭头一致；
 * - 其余时候显示「消息总线」。
 */
function drawBusLabel(
	canvas: Canvas,
	layout: ViewLayout,
	palette: ViewPalette,
	state: RenderState | undefined,
): void {
	if (layout.busY === undefined || layout.width < 30) return;
	const y = layout.busY;
	const ascii = palette.ascii;
	const arrowR = palette.icons.arrow.right;
	const lang: StewardLanguage = state?.lang ?? "en";
	let segs: Array<[string, CellStyle]> = [[pickLang(lang, TXT.message.busLabel), palette.style("dim")]];
	if (state) {
		const flying = state.arrows
			.filter((a) => a.phase !== "afterglow" && passesFilter(a.msg, state.filter, state.selectedId))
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
	for (const col of layout.columns) {
		const deptStyle = palette.deptStyle(col.dept.name, allDeptNames, { bold: true });
		const depth = col.dept.depth ?? (col.dept.name ? 1 : 0);
		const treePrefix = depth > 1 ? (palette.ascii ? "+- " : "└─ ") : "";
		const parentSuffix = col.dept.parent
			? (palette.ascii ? ` <-${col.dept.parent}` : ` ↖${col.dept.parent}`)
			: "";
		const parts = [
			`${treePrefix}${col.dept.label}${parentSuffix} ${fill(lang, TXT.unit.people, { n: col.dept.members.length })}`,
		];
		if (col.dept.runningCount > 0) parts.push(`${palette.ascii ? "*" : "●"}${col.dept.runningCount}`);
		if (col.dept.alertCount > 0) parts.push(`${palette.ascii ? "!" : "⚠"}${col.dept.alertCount}`);
		const header = ` ${parts.join(" ")} `;
		canvas.drawHLine(col.x, col.headerY, col.w, hDash, palette.deptStyle(col.dept.name, allDeptNames, { dim: true }));
		canvas.drawText(col.x + 1, col.headerY, header, deptStyle, Math.max(1, col.w - 2), true, palette.ascii);
	}

	// 部门分页角标：画在总线左端（标题行右端留给屏外方向标）。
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

	// 纵向滚动提示画在卡片之后，避免被底部露头的局部卡片盖住。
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
	/** 无关键卡片调暗（主视图恒传 false，保留布局接口）。 */
	dimmed = false,
): void {
	const lang = state.lang ?? "en";
	const tr = snapshot.transitions[member.name];
	let { x, y, w, h } = card.rect;

	// 失联抖动一次（左右偏移 1 列，前 240ms 内每 60ms 切一次）。
	if (tr?.kind === "dead") {
		const elapsed = state.now - tr.startedAt;
		if (elapsed < 240) {
			const phase = Math.floor(elapsed / 60);
			const dx = phase % 2 === 0 ? 1 : -1;
			x = Math.max(0, Math.min(layout.width - w, x + dx));
		}
	}
	// 入职展开动画：前 240ms 逐行露出。
	if (tr?.kind === "enter") {
		const progress = Math.min(1, (state.now - tr.startedAt) / 240);
		h = Math.max(2, Math.ceil(h * progress));
	}

	const stVis = palette.stateVisual(member.state);
	const selected = state.selectedId === member.name;
	const glow = glowingIds.has(member.name);
	const flash = flashingIds.has(member.name);
	const deptBorder = palette.deptStyle(member.department, allDeptNames);
	const bubble = snapshot.bubbles[member.name];
	const activeBubble = bubble && bubble.expiresAt > state.now ? bubble : undefined;
	const bubbleVis = activeBubble ? palette.messageVisual(activeBubble.msg.kind, activeBubble.msg.ok) : undefined;

	// 紧凑模式：2 行卡片。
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
		const head = `${icon} ${mgrTag}${member.codename}·${roleLabel(member.role, lang)}`;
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

	// 标准 / 宽屏模式：带边框卡片。
	let borderStyle: CellStyle = deptBorder;
	let borderKind: BorderStyle = "single";

	if (member.state === "stuck") {
		const blink = Math.floor(state.now / 500) % 2 === 0;
		borderStyle = palette.style("warning", { bold: true, dim: !blink });
	} else if (stVis.borderOverride) {
		borderStyle = stVis.borderOverride;
		if (stVis.dashed) borderKind = "dashed";
	} else if (member.state === "idle") {
		borderStyle = palette.deptStyle(member.department, allDeptNames, { dim: true });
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
	const planBadge = member.planTotal && member.planTotal > 0 ? ` [${member.planDone ?? 0}/${member.planTotal}]` : "";
	const title = ` ${mgrPrefix}${member.codename} · ${roleLabel(member.role, lang)}${planBadge} `;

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

	// 行 1：状态 + 时长（waiting 时在右侧弱提示正在等待谁；不再重复显示工具调用）。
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

	// 中间输出行（标准 1 行，宽屏 3 行）。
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

	// 底栏：worktree 标记 / 费用 / 火花线（宽屏）；任务编号统一留到详情页查看。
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
	const pathByDept = new Map(snapshot.departments.map((d) => [d.name, d.pathLabel || d.label]));
	for (const card of layout.cards) {
		const member = card.member;
		if (!member) continue;
		const { x, y, w } = card.rect;
		const stVis = palette.stateVisual(member.state);
		const selected = state.selectedId === member.name;
		const icon = pickStateIcon(member.state, stVis.icon, stVis.altIcon, state.now);
		const deptTag = member.department
			? `[${pathByDept.get(member.department) ?? member.department}]`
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

		const prefix = `${selected ? ">" : " "}${icon} ${member.codename}·${roleLabel(member.role, lang)} ${deptTag} ${member.currentTool ?? latestMemberLine(member) ?? stVis.label}`;
		const leftStyle = selected
			? palette.deptStyle(member.department, allDeptNames, { bold: true, inverse: true })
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

	const filtered = filterMessages(snapshot.messages, state.filter, state.selectedId);
	const rows = Math.max(0, rect.h - 1);
	if (rows === 0) return;

	if (filtered.length === 0) {
		canvas.drawText(2, rect.y + 1, pickLang(lang, TXT.timeline.empty), palette.style("dim"), Math.max(1, rect.w - 4), true, palette.ascii);
		return;
	}

	// 最新消息排在最前。
	const reversed = filtered.slice().reverse();
	const cursor = Math.max(0, Math.min(state.timelineCursor, reversed.length - 1));
	const startIdx = state.timelineMode === "expanded" ? Math.max(0, cursor - Math.floor(rows / 2)) : 0;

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
	const member = isBoss
		? undefined
		: snapshot.departments.flatMap((d) => d.members).find((m) => m.name === state.detailId);
	const memberDeptView = member
		? snapshot.departments.find((d) => d.name === member.department)
		: undefined;
	const memberDeptLabel = memberDeptView?.pathLabel || member?.department || pickLang(lang, TXT.dept.directBoss);

	const title = isBoss
		? fill(lang, TXT.detail.bossTitle, { icon: palette.icons.boss })
		: member
			? ` ${member.codename} (${member.name}) · ${roleLabel(member.role, lang)} · ${memberDeptLabel} `
			: fill(lang, TXT.detail.fallbackTitle, { id: state.detailId ?? "" });
	const borderStyle = isBoss
		? palette.style("warning", { bold: true })
		: palette.deptStyle(member?.department ?? "", allDeptNames, { bold: true });

	canvas.drawBox(area.x, area.y, area.w, area.h, borderStyle, {
		kind: "rounded",
		title,
		rightTitle: pickLang(lang, TXT.detail.back),
		rightTitleStyle: palette.style("muted"),
		fill: true,
		ascii: palette.ascii,
	});

	const innerX = area.x + 2;
	const innerW = Math.max(1, area.w - 4);
	let curY = area.y + 1;
	const maxY = area.y + area.h - 2;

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
		const bossActiveMs = (b.totalActiveMs ?? 0) + (b.runStartedAt ? Math.max(0, state.now - b.runStartedAt) : 0);
		const bossDurPart = bossActiveMs > 0 ? fill(lang, TXT.detail.activeTotal, { dur: formatDuration(bossActiveMs) }) : "";
		const placeholder = pickLang(lang, TXT.detail.defaultValue);
		metaLines.push(
			fill(lang, TXT.detail.bossState, {
				state: b.state,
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
		const effModel = member.model ?? snapshot.boss.model ?? placeholder;
		const effThinking = member.thinkingLevel ?? snapshot.boss.thinkingLevel ?? placeholder;
		const memberActiveMs = (member.totalActiveMs ?? 0) + (member.runStartedAt ? Math.max(0, state.now - member.runStartedAt) : 0);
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
			metaLines.push(`${labelPrefix(lang, "taskContent")}${member.taskText.replace(/\s+/g, " ")}`);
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

	const rawLogs = isBoss
		? [...snapshot.boss.recent, ...(snapshot.boss.liveTail ? [snapshot.boss.liveTail] : [])]
		: [...(member?.recent ?? []), ...(member?.lastText ? [member.lastText] : [])];

	const logRows = Math.max(0, maxY - curY + 1);
	if (logRows <= 0) return;
	if (rawLogs.length === 0) {
		canvas.drawText(innerX, curY, pickLang(lang, TXT.detail.noRecentOutput), palette.style("dim"), innerW, true, palette.ascii);
		return;
	}

	const maxOffset = Math.max(0, rawLogs.length - logRows);
	if (state.scrollLimits) state.scrollLimits.detail = maxOffset;
	const clampedScroll = Math.max(0, Math.min(state.detailScroll, maxOffset));
	const start = Math.max(0, rawLogs.length - logRows - clampedScroll);
	const slice = rawLogs.slice(start, start + logRows);
	for (let i = 0; i < slice.length; i++) {
		const text = slice[i]!;
		const isTool = text.startsWith("▸ ") || text.startsWith("$ ");
		const isLatest = clampedScroll === 0 && i === slice.length - 1;
		canvas.drawText(
			innerX,
			curY + i,
			text,
			isTool ? palette.style("accent") : isLatest ? palette.style("text") : palette.style("dim"),
			innerW,
			true,
			palette.ascii,
		);
	}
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
 * 在 `[x, maxX)` 内先为尾部元信息预留空间，把剩余列宽全部交给主文本；
 * 仅在整行真正放不下时截断主文本，并在主文本与元信息之间始终保留 1 格空白。
 */
function drawPrimaryWithMeta(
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
			: Math.max(4, Math.min(avail, Math.floor(avail * 0.55)));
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
	const historyRows = buildHistoryTaskTreeRows(snapshot, lang);
	const listLen =
		tab === "inflight"
			? inflightRows.length
			: tab === "waiting"
				? waitingRows.length
				: tab === "plans"
					? planItems.length
					: historyRows.length;
	const cursor = listLen > 0 ? Math.max(0, Math.min(state.tasksCursor ?? 0, listLen - 1)) : 0;
	const detailOpen = Boolean(state.tasksDetailOpen) && listLen > 0;

	const title = detailOpen
		? pickLang(lang, tab === "waiting" ? TXT.tasks.waitingDetail : TXT.tasks.detail)
		: fill(lang, TXT.tasks.paneTitle, {
				n: snapshot.tasks.length,
				m: waitingRows.length,
				p: planItems.length,
				h: snapshot.taskHistory.length,
			});
	const rightTitle = pickLang(lang, detailOpen ? TXT.tasks.backToList : TXT.tasks.closePane);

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

	// 逐行画「标签行 + 正文行」：一行一个对象，着色只认 labelKey，不做文案前缀匹配。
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
						task.text.trim() || pickLang(lang, TXT.tasks.noBody),
						innerW,
						lang,
						palette.ascii,
					),
				);
				if (task.lastReportText?.trim()) {
					bodyLines.push(...wrapLabeledLines("lastReport", task.lastReportText, innerW, lang, palette.ascii));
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
		const liveItem: ViewTaskItem | undefined =
			tab === "plans" ? planItems[cursor] : treeRow?.inflight;
		const histItem: ViewTaskHistoryItem | undefined = treeRow?.history;
		const selected = liveItem ?? histItem;
		if (!selected) return;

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
			const elapsed = formatDuration(Math.max(0, state.now - (liveItem.startedAt ?? liveItem.createdAt)));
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
		if (selected.worktreeBranch || selected.reportPath) {
			const parts: string[] = [];
			if (selected.worktreeBranch) parts.push(fill(lang, TXT.tasks.branch, { branch: selected.worktreeBranch }));
			if (selected.reportPath) parts.push(fill(lang, TXT.tasks.report, { report: selected.reportPath }));
			metaLines.push({ text: parts.join(" · ") });
		}
		if (treeRow && treeRow.children.length > 0) {
			const kidsSummary = treeRow.children.map((c) => `${c.title}(${c.targetLabel}/${c.stateLabel})`).join(pickLang(lang, LIST_SEP));
			metaLines.push({ text: fill(lang, TXT.tasks.children, { n: treeRow.children.length, list: kidsSummary }) });
		}

		for (const line of metaLines) {
			if (curY > maxY) break;
			canvas.drawText(innerX, curY++, line.text, labelLineStyle(palette, line.labelKey, "muted"), innerW, true, palette.ascii);
		}
		if (liveItem?.plan?.steps.length && curY <= maxY) {
			const itemPlan = liveItem.plan;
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
				palette.ascii,
			);
			for (let i = 0; i < itemPlan.steps.length && curY <= maxY; i++) {
				drawPlanStepRow(canvas, innerX + 1, curY++, Math.max(1, innerW - 1), itemPlan.steps[i]!, i === 0, palette);
			}
		}
		if (curY <= maxY) {
			canvas.drawHLine(innerX, curY++, innerW, hLineChar, palette.style("borderMuted"));
		}

		const bodyRows = Math.max(0, maxY - curY + 1);
		if (bodyRows <= 0) return;

		const bodyLines: LabeledLine[] = [];
		const taskText = selected.text.trim() || pickLang(lang, TXT.tasks.noBody);
		bodyLines.push(...wrapLabeledLines("taskContent", taskText, innerW, lang, palette.ascii));
		if (liveItem?.lastReportText?.trim()) {
			bodyLines.push(...wrapLabeledLines("lastReport", liveItem.lastReportText, innerW, lang, palette.ascii));
		}
		if (histItem?.summary?.trim()) {
			bodyLines.push(...wrapLabeledLines("closeSummary", histItem.summary, innerW, lang, palette.ascii));
		}

		const maxOffset = Math.max(0, bodyLines.length - bodyRows);
		if (state.scrollLimits) state.scrollLimits.tasksDetail = maxOffset;
		const scroll = Math.max(0, Math.min(state.tasksDetailScroll ?? 0, maxOffset));
		drawLabeledLines(bodyLines, curY, "text", scroll, bodyRows);
		return;
	}

	// Tab 栏：1 任务树 / 2 等待树 / 3 计划 / 4 历史树
	let tabX = innerX;
	const maxTabX = innerX + innerW;
	const tabs: Array<[TasksTab, string]> = [
		["inflight", fill(lang, TXT.tasks.tabInflight, { n: snapshot.tasks.length })],
		["waiting", fill(lang, TXT.tasks.tabWaiting, { n: waitingRows.length })],
		["plans", fill(lang, TXT.tasks.tabPlans, { n: planItems.length })],
		["history", fill(lang, TXT.tasks.tabHistory, { n: snapshot.taskHistory.length })],
	];
	const tabStyleOf = (target: TasksTab) =>
		tab === target ? palette.style("accent", { bold: true, inverse: true }) : palette.style("muted");
	for (let i = 0; i < tabs.length; i += 1) {
		const [tKey, tLabel] = tabs[i]!;
		if (i > 0) {
			if (tabX + 1 >= maxTabX) break;
			tabX += 1;
		}
		tabX += canvas.drawText(tabX, curY, tLabel, tabStyleOf(tKey), Math.max(0, maxTabX - tabX), true, palette.ascii);
	}
	// 副提示按实际文案列宽重标：整条放得下才画（恰好占满也保留），避免任何宽度下出现半行截断的提示残片。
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

	// [按键, 说明, 优先级]：0 为必留项（当前页的关闭 / 返回键），数字越大越先整项让位。
	// 让位顺序固定：`Esc`（恒留）→ `h 帮助` → `k 任务` → 其余附加提示。
	// 每个词组都是「键 + 空格 + 完整说明」整体入座或整体让位，任何宽度下都不切半截。
	// 详情页（成员详情 / 任务详情）的 `q` 与 `Esc` 一样只是返回上一层，故并进必留项，
	// 省下的宽度留给下面真正可能需要让位的提示。
	type Hint = [key: string, label: string, priority: number];
	const lang = state.lang ?? "en";
	const K = (key: keyof typeof TXT.keys) => pickLang(lang, TXT.keys[key]);
	let hints: Hint[];
	if (state.tasksOpen) {
		hints = state.tasksDetailOpen
			? [["Esc/q", K("backToList"), 0], ["↑↓", K("scroll"), 4]]
			: [["Esc/k", K("backToMain"), 0], ["Tab/←→", K("switchTab"), 4], ["↑↓", K("select"), 4], ["Enter", K("details"), 4], ["q", K("close"), 2]];
	} else if (state.detailId) {
		hints = [["Esc/q", K("back"), 0], ["↑↓", K("scrollLog"), 4]];
	} else {
		// 数组顺序即渲染顺序（宽屏下与原有提示顺序一致），优先级只决定谁先让位。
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
	// 只有帮助浮层在当前宽度真能画出来时才广告 `h`：画不出来时整项不显示，
	// 同时为 `h 帮助` 预留优先级槽位，避免在 27→28 列变宽时 `h 帮助` 突然挤掉原本已显示的次级提示。
	const helpVisible = helpOverlayGeometry(layout, palette.ascii, lang) !== undefined;
	if (helpVisible) hints.push(["h", K("help"), 1]);

	const sep = " · ";
	const cellW = ([key, label]: Hint) => visibleWidth(key) + 1 + visibleWidth(label);
	/**
	 * 词组总宽 = 各词组 + 词组间分隔符。底栏左右各占 1 列外框、词组区左侧留 1 列空白、
	 * 右侧再留 2 列不贴框，因此可用宽度是 w - 5（20 列下限时正好只留当前页退出键）。
	 */
	const barW = (list: Hint[]) =>
		list.reduce((sum, hint) => sum + cellW(hint), 0) + Math.max(0, list.length - 1) * visibleWidth(sep);
	const capacity = w - 5;
	// 按优先级从低到高顺序入座，遇到第一个放不下的就停：让位严格按优先级递减，
	// 不会出现「低优先级的小词组挤进来、高优先级的反而缺席」这种不连续的底栏。
	const kept = new Set<number>([0]);
	const candidates = hints
		.slice(1)
		.map((hint, i) => ({ hint, i: i + 1 }))
		.sort((a, b) => a.hint[2] - b.hint[2] || a.i - b.i);
	for (const { i, hint } of candidates) {
		if (!helpVisible && hint[2] > 1) break;
		if (barW(hints.filter((_, idx) => kept.has(idx) || idx === i)) > capacity) break;
		kept.add(i);
	}
	const keyStyle = palette.style("accent", { bold: true });
	const labelStyle = palette.style("muted");
	const sepStyle = palette.style("dim");
	let x = 2;
	const end = w - 2;
	// 按原始顺序渲染保留项：宽屏下提示顺序与键位保持不变。
	let first = true;
	for (const [i, [key, label]] of hints.entries()) {
		if (!kept.has(i)) continue;
		if (!first) x += canvas.drawText(x, y, sep, sepStyle, end - x, false, palette.ascii);
		first = false;
		// 正常保留项都经过宽度预算，不会触发省略号；只有极窄宽度下连必留项都放不下时
		// 才退成省略号截断，避免溢出外框。
		x += canvas.drawText(x, y, key, keyStyle, end - x, false, palette.ascii);
		x += canvas.drawText(x, y, ` ${label}`, labelStyle, end - x, true, palette.ascii);
	}
}

/**
 * 帮助浮层的几何与可见性判定：底栏据此决定要不要广告 `h`，绘制与输入吞键也共用它，
 * 保证「广告的键一定可见」且「浮层画不出来时不会白吃按键」。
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
		["p", pickLang(lang, T.plans)],
		["t", pickLang(lang, T.timeline)],
		["f", pickLang(lang, T.filter)],
		["r", pickLang(lang, T.replay)],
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
	// 窄窗（如 28 列、innerW=20）下压缩键位列宽，保证说明文字绝不越过右边框 `│`。
	const colKeyW = Math.min(keyW, Math.max(8, innerW - 6));
	const lines: Array<[string, string, CellStyle] | undefined> = [
		...rows.map(([key, text]): [string, string, CellStyle] => [key, text, palette.style("accent", { bold: true })]),
		undefined,
		...legend.map(([key, text]): [string, string, CellStyle] => [key, text, palette.style("success", { bold: true })]),
	];
	// 矮终端放不下全部快捷键时，最后一行要明说还有多少行没显示：默默截断会让人以为已经看全。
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
	if (member.state === "running" || member.state === "waiting" || member.state === "stuck") {
		const start = member.runStartedAt ?? member.lastEventAt;
		const elapsed = (member.priorRunMs ?? 0) + Math.max(0, now - start);
		return formatDuration(elapsed);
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
