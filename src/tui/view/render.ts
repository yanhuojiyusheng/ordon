import { sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";
import { roleLabel } from "../../rack/rack-protocol.js";
import { extractTaskGoal } from "../../workflow/brief.js";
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
	linkModeLabel,
	messageKindLabel,
} from "./messages.js";
import { renderSparkline, type ViewPalette } from "./palette.js";
import { pathSegmentChar, routeMessage } from "./route.js";
import type {
	CardBubble,
	LinkOverlayMode,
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
	linkMode?: LinkOverlayMode;
	arrows: readonly ActiveArrowState[];
}

/** 把视图快照、布局与活跃箭头渲染到二维字符画布，返回固定行数 ANSI 文本。 */
export function renderViewToCanvas(
	snapshot: ViewSnapshot,
	layout: ViewLayout,
	palette: ViewPalette,
	state: RenderState,
): Canvas {
	const canvas = new Canvas(layout.width, layout.height);
	const allDeptNames = snapshot.departments.map((d) => d.name).filter(Boolean);

	// 收集起飞高亮与抵达闪烁的目标集合。
	const glowingIds = new Set<string>();
	const flashingIds = new Set<string>();
	for (const arrow of state.arrows) {
		if (!passesFilter(arrow.msg, state.filter, state.selectedId)) continue;
		if (arrow.sourceGlow) glowingIds.add(arrow.msg.from);
		if (arrow.targetFlash) flashingIds.add(arrow.msg.to);
	}

	drawTopBar(canvas, snapshot, layout, palette, state);
	drawTopNodes(canvas, snapshot, layout, palette, state, glowingIds, flashingIds);
	drawBusLine(canvas, layout, palette);

	if (state.tasksOpen) {
		drawTasksPane(canvas, snapshot, layout, palette, state);
	} else if (state.detailId) {
		drawDetailPane(canvas, snapshot, layout, palette, state, allDeptNames);
	} else if (layout.mode === "list") {
		drawListMode(canvas, snapshot, layout, palette, state, allDeptNames);
	} else {
		drawDepartments(canvas, snapshot, layout, palette, state, allDeptNames, glowingIds, flashingIds);
		drawOverlayLinks(canvas, snapshot, layout, palette, state, allDeptNames);
		drawArrows(canvas, layout, palette, state);
	}

	if (layout.recallBar) drawRecallBar(canvas, snapshot, layout.recallBar, palette, state.now);
	if (layout.timelineRect) drawTimeline(canvas, snapshot, layout.timelineRect, palette, state);
	drawBottomBar(canvas, snapshot, layout, palette, state);

	if (state.showHelp) drawHelpOverlay(canvas, layout, palette);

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

function phaseLabel(phase: string): string {
	switch (phase) {
		case "drafting":
			return "草案中";
		case "confirmed":
			return "已确认";
		case "cancelled":
			return "已取消";
		default:
			return "空闲";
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
			? `${bossCounts.done}/${bossCounts.total}步`
			: snapshot.draftPhase
				? phaseLabel(snapshot.draftPhase)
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
		const taskBadge = state.tasksOpen ? ` [在途 ${snapshot.tasks.length}] ` : ` 在途 ${snapshot.tasks.length} `;
		const taskStyle = state.tasksOpen
			? palette.style("accent", { bold: true, inverse: true })
			: palette.style("success", { bold: true });
		x += canvas.drawText(x, 0, taskBadge, taskStyle, maxLeftX - x, false, palette.ascii);
	}

	const linkMode = state.linkMode ?? "none";
	if (linkMode !== "none" && x + 8 < maxLeftX) {
		const badge = linkMode === "wait"
			? (palette.ascii ? " [wait] " : " ◇ 等待连线 ")
			: (palette.ascii ? " [assign] " : " ◈ 任务连线 ");
		const badgeStyle = linkMode === "wait"
			? palette.style("mdLink", { bold: true })
			: palette.style("accent", { bold: true });
		canvas.drawText(x, 0, badge, badgeStyle, maxLeftX - x, false, palette.ascii);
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

	// 左上「(你)」节点。
	if (mode !== "list" && userNode.w >= 4) {
		const userGlow = glowingIds.has("user");
		const style = userGlow ? palette.style("text", { bold: true, inverse: true }) : palette.style("text", { bold: true });
		canvas.drawText(userNode.x, userNode.y, "(你)", style, userNode.w, false, palette.ascii);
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
		stateText = "未在 steward 模式";
		stateStyle = palette.style("muted");
	} else if (boss.state === "running") {
		const spinIdx = Math.floor(state.now / 100) % palette.icons.spinner.length;
		const elapsed = (boss.priorRunMs ?? 0) + (boss.runStartedAt ? Math.max(0, state.now - boss.runStartedAt) : 0);
		const dur = boss.runStartedAt || (boss.priorRunMs ?? 0) > 0 ? ` ${formatDuration(elapsed)}` : "";
		stateText = `${palette.icons.spinner[spinIdx]!} 思考中${dur}`;
		stateStyle = palette.style("success", { bold: true });
	} else if (boss.state === "waiting") {
		const remain = boss.waitUntil ? Math.max(0, boss.waitUntil - state.now) : 0;
		const waitIcon = palette.ascii ? "~" : "◌";
		stateText = remain > 0 ? `${waitIcon} 等待 ${formatDuration(remain)}` : `${waitIcon} 等待回执`;
		stateStyle = palette.style("accent");
	} else {
		const idleIcon = palette.ascii ? "o" : "○";
		const idleMs = Math.max(0, state.now - boss.lastEventAt);
		stateText = `${idleIcon} 空闲 ${formatShortDuration(idleMs)}`;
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
		drawCardMessageOverlay(canvas, innerX, bossCard.y + 1, innerW, bodyRows, activeBubble, palette);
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
		const hint = `${waitIcon} 等 ${boss.waitingOn.join("、")}`;
		canvas.drawText(innerX, bossCard.y + 1, hint, palette.style("dim"), innerW, true, palette.ascii);
		rowOffset = 1;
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
				const hint = boss.state === "running" ? "正在思考…" : "等待指令…";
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

/** 收到消息后的约 3 秒内，暂时借用目标卡片整个内部区域展示消息来源、类型与折行正文。 */
function drawCardMessageOverlay(
	canvas: Canvas,
	x: number,
	y: number,
	w: number,
	h: number,
	bubble: CardBubble,
	palette: ViewPalette,
): void {
	if (h <= 0 || w <= 0) return;
	const msgVis = palette.messageVisual(bubble.msg.kind, bubble.msg.ok);
	const bodyText = bubble.text ?? bubble.msg.detail ?? bubble.msg.summary;
	const kindText = messageKindLabel(bubble.msg.kind, bubble.msg.ok);

	if (h === 1) {
		const single = `${msgVis.headChar} ${bubble.msg.fromLabel}·${kindText}: ${bodyText}`;
		canvas.drawText(x, y, single, { ...msgVis.style, bold: true }, w, true, palette.ascii);
		return;
	}

	const header = `${msgVis.headChar} 来自 ${bubble.msg.fromLabel} · ${kindText}`;
	canvas.drawText(x, y, header, { ...msgVis.style, bold: true }, w, true, palette.ascii);

	const wrapped = wrapDisplayLines(bodyText, w, h - 1, palette.ascii);
	for (let i = 0; i < wrapped.length; i++) {
		canvas.drawText(x, y + 1 + i, wrapped[i]!, palette.style("text"), w, true, palette.ascii);
	}
}

function drawBusLine(canvas: Canvas, layout: ViewLayout, palette: ViewPalette): void {
	if (layout.busY === undefined) return;
	const y = layout.busY;
	const busChar = palette.ascii ? "=" : "═";
	const busStyle = palette.style("borderMuted", { dim: true });
	canvas.drawHLine(1, y, Math.max(0, layout.width - 2), busChar, busStyle);
	const label = " 消息总线 ";
	if (layout.width >= 30) {
		const lx = Math.max(2, layout.width - visibleWidth(label) - 4);
		canvas.drawText(lx, y, label, palette.style("dim"), visibleWidth(label), false, palette.ascii);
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
	if (snapshot.departments.length === 0) {
		const msg = "还没有成员 · 对 boss 下达任务并批准首批雇佣后即可组建团队";
		const cx = Math.max(2, Math.floor((layout.width - visibleWidth(msg)) / 2));
		const cy = layout.deptArea.y + Math.floor(layout.deptArea.h / 2);
		canvas.drawText(cx, cy, msg, palette.style("muted"), layout.deptArea.w, true, palette.ascii);
		return;
	}

	const hDash = palette.ascii ? "-" : "┄";
	for (const col of layout.columns) {
		const deptStyle = palette.deptStyle(col.dept.name, allDeptNames, { bold: true });
		const parts = [`${col.dept.label} ${col.dept.members.length}人`];
		if (col.dept.runningCount > 0) parts.push(`${palette.ascii ? "*" : "●"}${col.dept.runningCount}`);
		if (col.dept.alertCount > 0) parts.push(`${palette.ascii ? "!" : "⚠"}${col.dept.alertCount}`);
		const header = ` ${parts.join(" ")} `;
		canvas.drawHLine(col.x, col.headerY, col.w, hDash, palette.deptStyle(col.dept.name, allDeptNames, { dim: true }));
		canvas.drawText(col.x + 1, col.headerY, header, deptStyle, Math.max(1, col.w - 2), true, palette.ascii);
	}

	// 部门分页角标（右上角）。
	if (layout.totalPages > 1) {
		const pageLabel = palette.ascii
			? ` < ${layout.page + 1}/${layout.totalPages} > `
			: ` ‹ ${layout.page + 1}/${layout.totalPages} › `;
		const pw = visibleWidth(pageLabel);
		canvas.drawText(
			Math.max(1, layout.width - pw - 1),
			layout.deptArea.y,
			pageLabel,
			palette.style("accent", { bold: true }),
			pw,
			false,
			palette.ascii,
		);
	}

	// 纵向滚动提示。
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

	for (const card of layout.cards) {
		if (card.isVacancy) {
			drawVacancyCard(canvas, card, palette, allDeptNames);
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
			);
		}
	}
}

function drawVacancyCard(
	canvas: Canvas,
	card: CardPlacement,
	palette: ViewPalette,
	allDeptNames: readonly string[],
): void {
	const style = palette.deptStyle(card.deptName, allDeptNames, { dim: true });
	const { x, y, w, h } = card.rect;
	canvas.drawBox(x, y, w, h, style, { kind: "dashed", fill: true, ascii: palette.ascii });
	const count = card.handoverCount ?? 0;
	const text = count > 0 ? `部长空缺 · ${count} 条待交接` : "部长空缺";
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
): void {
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
			const kindText = messageKindLabel(activeBubble.msg.kind, activeBubble.msg.ok);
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
		const head = `${icon} ${mgrTag}${member.codename}·${roleLabel(member.role)}`;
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

	const mgrPrefix = card.isManager ? `${palette.icons.manager} ` : "";
	const planBadge = member.planTotal && member.planTotal > 0 ? ` [${member.planDone ?? 0}/${member.planTotal}]` : "";
	const title = ` ${mgrPrefix}${member.codename} · ${roleLabel(member.role)}${planBadge} `;

	canvas.drawBox(x, y, w, h, borderStyle, {
		kind: borderKind,
		title,
		titleStyle: selected ? { ...deptBorder, bold: true } : palette.roleStyle(member.role),
		fill: true,
		ascii: palette.ascii,
	});

	const innerX = x + 2;
	const innerW = Math.max(1, w - 4);
	if (h < 3) return;

	if (activeBubble) {
		drawCardMessageOverlay(canvas, innerX, y + 1, innerW, h - 2, activeBubble, palette);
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
			? ` 等 ${member.waitingOn.join("、")}`
			: member.pendingReplies?.length
				? ` 等${member.pendingReplies.length}回执`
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
		if (member.worktreeBranch) leftParts.push(`${palette.icons.worktree} ${palette.ascii ? "worktree" : "隔离"}`);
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
	if (layout.cards.length === 0) {
		canvas.drawText(layout.deptArea.x, layout.deptArea.y, "暂无成员", palette.style("muted"), layout.deptArea.w, true, palette.ascii);
		return;
	}
	for (const card of layout.cards) {
		const member = card.member;
		if (!member) continue;
		const { x, y, w } = card.rect;
		const stVis = palette.stateVisual(member.state);
		const selected = state.selectedId === member.name;
		const icon = pickStateIcon(member.state, stVis.icon, stVis.altIcon, state.now);
		const deptTag = member.department ? `[${member.department}]` : "[直属]";
		const bubble = snapshot.bubbles[member.name];

		let rightStr = "";
		let rightStyle = palette.style("dim");
		if (bubble && bubble.expiresAt > state.now) {
			const msgVis = palette.messageVisual(bubble.msg.kind, bubble.msg.ok);
			rightStr = ` ${palette.icons.arrow.left} 来自 ${bubble.msg.fromLabel}`;
			rightStyle = msgVis.style;
		}
		const rightW = rightStr ? Math.min(visibleWidth(rightStr), Math.floor(w / 2)) : 0;
		const leftW = Math.max(1, w - rightW);

		const prefix = `${selected ? ">" : " "}${icon} ${member.codename}·${roleLabel(member.role)} ${deptTag} ${member.currentTool ?? latestMemberLine(member) ?? stVis.label}`;
		const leftStyle = selected
			? palette.deptStyle(member.department, allDeptNames, { bold: true, inverse: true })
			: stVis.style;
		canvas.drawText(x, y, prefix, leftStyle, leftW, true, palette.ascii);
		if (rightW > 0) {
			canvas.drawText(x + w - rightW, y, rightStr, rightStyle, rightW, true, palette.ascii);
		}
	}
}

/** 按空格切换的连线叠加层：等待对象依赖连线（淡紫虚线）或任务下发连线（按部门配色实线）。 */
function drawOverlayLinks(
	canvas: Canvas,
	snapshot: ViewSnapshot,
	layout: ViewLayout,
	palette: ViewPalette,
	state: RenderState,
	allDeptNames: readonly string[],
): void {
	const mode = state.linkMode ?? "none";
	if (mode === "none" || layout.mode === "list") return;

	const links = mode === "wait" ? snapshot.waitingLinks : snapshot.assignLinks;
	if (!links || links.length === 0) return;

	const cellOrient = new Map<number, "h" | "v" | "both">();
	const isInsideAnyCard = (x: number, y: number): boolean => {
		if (isInsideInterior(x, y, layout.bossCard)) return true;
		for (const card of layout.cards) {
			if (isInsideInterior(x, y, card.rect)) return true;
		}
		return false;
	};

	const setLineCell = (x: number, y: number, ch: string, style: CellStyle, orient: "h" | "v" | "corner"): void => {
		if (!canvas.inBounds(x, y) || isInsideAnyCard(x, y)) return;
		const key = y * layout.width + x;
		const prev = cellOrient.get(key);
		if (prev && orient !== "corner" && prev !== orient) {
			cellOrient.set(key, "both");
			canvas.setCell(x, y, palette.ascii ? "+" : "┼", style);
			return;
		}
		cellOrient.set(key, orient === "corner" ? "both" : orient);
		canvas.setCell(x, y, ch, style);
	};

	const hChar = mode === "wait" ? (palette.ascii ? "." : "┄") : (palette.ascii ? "-" : "─");
	const vChar = mode === "wait" ? (palette.ascii ? ":" : "┆") : (palette.ascii ? "|" : "│");

	// 未与选中节点相关的连线先画，相关的后画以覆盖高亮。
	const ordered = state.selectedId
		? [...links].sort((a, b) => {
			const ar = a.from === state.selectedId || a.to === state.selectedId ? 1 : 0;
			const br = b.from === state.selectedId || b.to === state.selectedId ? 1 : 0;
			return ar - br;
		})
		: links;

	for (const link of ordered) {
		const route = routeMessage(layout, link.from, link.to);
		if (!route || route.points.length === 0) continue;

		const related = !state.selectedId || link.from === state.selectedId || link.to === state.selectedId;
		const lineStyle: CellStyle = mode === "wait"
			? palette.style("mdLink", { bold: Boolean(state.selectedId && related), dim: !related })
			: link.department
				? palette.deptStyle(link.department, allDeptNames, { bold: Boolean(state.selectedId && related), dim: !related })
				: palette.style("accent", { bold: Boolean(state.selectedId && related), dim: !related });
		const tipStyle: CellStyle = { ...lineStyle, bold: related, dim: !related };

		const pts = route.points;
		for (let i = 0; i < pts.length; i++) {
			const pt = pts[i]!;
			const prev = pts[i - 1];
			const next = pts[i + 1];
			const ch = pathSegmentChar(prev, pt, next, hChar, vChar, palette.ascii);
			const orient = ch === hChar ? "h" : ch === vChar ? "v" : "corner";
			setLineCell(pt.x, pt.y, ch, lineStyle, orient);
		}

		// 起点与终点标记：等待连线用柔和圆点+方向箭头，派活连线用实心起点+清晰箭头。
		const startPt = pts[0]!;
		if (!isInsideAnyCard(startPt.x, startPt.y)) {
			const originCh = mode === "wait" ? (palette.ascii ? "o" : "◌") : (palette.ascii ? "*" : "•");
			canvas.setCell(startPt.x, startPt.y, originCh, tipStyle);
		}
		const endPt = pts[pts.length - 1]!;
		if (!isInsideAnyCard(endPt.x, endPt.y)) {
			canvas.setCell(endPt.x, endPt.y, palette.icons.arrow[route.entryDir], tipStyle);
		}

		if (route.offscreenEdge) {
			const edge = route.offscreenEdge;
			const tag =
				edge.side === "left"
					? `${palette.icons.arrow.left} ${edge.label}`
					: edge.side === "right"
						? `${edge.label} ${palette.icons.arrow.right}`
						: edge.side === "up"
							? `${palette.icons.arrow.up} ${edge.label}`
							: `${palette.icons.arrow.down} ${edge.label}`;
			const tagW = Math.min(visibleWidth(tag), 18);
			const tx = edge.side === "right"
				? Math.max(1, layout.width - tagW - 1)
				: edge.side === "left"
					? 1
					: Math.max(1, Math.min(layout.width - tagW - 1, edge.x - Math.floor(tagW / 2)));
			canvas.drawText(tx, edge.y, tag, tipStyle, tagW, true, palette.ascii);
		}
	}
}

function drawArrows(
	canvas: Canvas,
	layout: ViewLayout,
	palette: ViewPalette,
	state: RenderState,
): void {
	if (state.arrows.length === 0 || layout.mode === "list") return;

	// 记录哪些格子属于可见卡片内部（不覆盖卡片正文），以及已画箭头的水平/垂直方向以生成十字交叉 `┼`。
	const arrowOrient = new Map<number, "h" | "v" | "both">();
	const isInsideAnyCard = (x: number, y: number): boolean => {
		if (isInsideInterior(x, y, layout.bossCard)) return true;
		for (const card of layout.cards) {
			if (isInsideInterior(x, y, card.rect)) return true;
		}
		return false;
	};

	const setLineCell = (x: number, y: number, ch: string, style: CellStyle, orient: "h" | "v" | "corner"): void => {
		if (!canvas.inBounds(x, y) || isInsideAnyCard(x, y)) return;
		const key = y * layout.width + x;
		const prev = arrowOrient.get(key);
		if (prev && orient !== "corner" && prev !== orient) {
			arrowOrient.set(key, "both");
			canvas.setCell(x, y, palette.ascii ? "+" : "┼", style);
			return;
		}
		if (orient !== "corner") arrowOrient.set(key, orient);
		canvas.setCell(x, y, ch, style);
	};

	for (const arrow of state.arrows) {
		if (!passesFilter(arrow.msg, state.filter, state.selectedId)) continue;
		const route = routeMessage(layout, arrow.msg.from, arrow.msg.to);
		if (!route || route.points.length === 0) continue;

		const msgVis = palette.messageVisual(arrow.msg.kind, arrow.msg.ok);
		const related = isMessageRelated(arrow.msg, state.selectedId);
		const brightStyle = related ? msgVis.style : msgVis.dimStyle;
		const trailDimStyle = msgVis.dimStyle;

		const pts = route.points;
		const headIdx =
			arrow.phase === "launch"
				? 0
				: arrow.phase === "fly"
					? Math.min(pts.length - 1, Math.floor(arrow.flyProgress * (pts.length - 1)))
					: pts.length - 1;

		const maxDrawIdx = arrow.phase === "fly" ? headIdx : pts.length - 1;
		for (let i = 0; i <= maxDrawIdx; i++) {
			const pt = pts[i]!;
			const prev = pts[i - 1];
			const next = i < maxDrawIdx ? pts[i + 1] : pts[i + 1];
			const ch = pathSegmentChar(prev, pt, next, msgVis.lineChar, msgVis.vertChar, palette.ascii);
			const orient: "h" | "v" | "corner" =
				ch === msgVis.lineChar ? "h" : ch === msgVis.vertChar ? "v" : "corner";

			let st = trailDimStyle;
			if (arrow.phase === "fly") {
				if (i >= headIdx - arrow.tailCells) st = brightStyle;
			} else if (arrow.phase === "arrive" || arrow.phase === "static") {
				st = brightStyle;
			} else if (arrow.phase === "afterglow") {
				st = trailDimStyle;
			}
			setLineCell(pt.x, pt.y, ch, st, orient);
		}

		// 绘制飞信头或抵达入口箭头。
		const tip = pts[headIdx]!;
		if (arrow.phase === "fly") {
			if (!isInsideAnyCard(tip.x, tip.y)) {
				canvas.setCell(tip.x, tip.y, msgVis.headChar, brightStyle);
			}
			if (arrow.count > 1) {
				const badge = `×${arrow.count}`;
				const bx = tip.x + 2 < layout.width ? tip.x + 2 : Math.max(0, tip.x - badge.length);
				if (!isInsideAnyCard(bx, tip.y)) {
					canvas.drawText(bx, tip.y, badge, brightStyle, badge.length, false, palette.ascii);
				}
			}
		} else if (arrow.phase === "arrive" || arrow.phase === "static" || arrow.phase === "afterglow") {
			const endPt = pts[pts.length - 1]!;
			const arrowCh = palette.icons.arrow[route.entryDir];
			const tipStyle = arrow.phase === "afterglow" ? trailDimStyle : brightStyle;
			if (!isInsideAnyCard(endPt.x, endPt.y)) {
				canvas.setCell(endPt.x, endPt.y, arrowCh, tipStyle);
			}
			if (arrow.count > 1 && arrow.phase !== "afterglow") {
				const badge = `×${arrow.count}`;
				const bx = endPt.x + 1 + badge.length < layout.width ? endPt.x + 1 : Math.max(0, endPt.x - badge.length);
				if (!isInsideAnyCard(bx, endPt.y)) {
					canvas.drawText(bx, endPt.y, badge, brightStyle, badge.length, false, palette.ascii);
				}
			}
		}

		// 屏外目标方向标。
		if (route.offscreenEdge) {
			const edge = route.offscreenEdge;
			const tag =
				edge.side === "left"
					? `${palette.icons.arrow.left} ${edge.label}`
					: edge.side === "right"
						? `${edge.label} ${palette.icons.arrow.right}`
						: edge.side === "up"
							? `${palette.icons.arrow.up} ${edge.label}`
							: `${palette.icons.arrow.down} ${edge.label}`;
			const tagW = Math.min(visibleWidth(tag), 18);
			const tx = edge.side === "right" ? Math.max(1, layout.width - tagW - 1) : edge.side === "left" ? 1 : Math.max(1, Math.min(layout.width - tagW - 1, edge.x - Math.floor(tagW / 2)));
			canvas.drawText(tx, edge.y, tag, brightStyle, tagW, true, palette.ascii);
		}
	}
}

function isInsideInterior(x: number, y: number, rect: Rect): boolean {
	if (rect.w < 3 || rect.h < 3) return false;
	return x > rect.x && x < rect.x + rect.w - 1 && y > rect.y && y < rect.y + rect.h - 1;
}

function drawRecallBar(
	canvas: Canvas,
	snapshot: ViewSnapshot,
	rect: Rect,
	palette: ViewPalette,
	now: number,
): void {
	const dash = palette.ascii ? "-" : "┄";
	const items = snapshot.recalls.map((r) => {
		const remain = Math.max(0, r.deadline - now);
		return `${r.codename}(剩 ${formatDuration(remain)})`;
	});
	const line = ` ${dash} 暂离 ${dash} ${items.join(" · ")}`;
	canvas.drawText(rect.x, rect.y, line, palette.style("muted", { dim: true }), rect.w, true, palette.ascii);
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

	const unreadPart = snapshot.unreadWhileClosed > 0 ? ` · 关闭期间 ${snapshot.unreadWhileClosed} 条` : "";
	const header = ` 时间线 [${filterLabel(state.filter)}]${unreadPart} `;
	canvas.drawText(2, rect.y, header, palette.style("muted", { bold: true }), Math.max(1, rect.w - 4), true, palette.ascii);

	const filtered = filterMessages(snapshot.messages, state.filter, state.selectedId);
	const rows = Math.max(0, rect.h - 1);
	if (rows === 0) return;

	if (filtered.length === 0) {
		canvas.drawText(2, rect.y + 1, "暂无消息", palette.style("dim"), Math.max(1, rect.w - 4), true, palette.ascii);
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
		x += canvas.drawText(x, y, routeStr, isCursor ? palette.style("text", { bold: true }) : palette.style("text"), Math.min(24, maxX - x), true, palette.ascii);

		const tag = `[${messageKindLabel(msg.kind, msg.ok)}] `;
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

	const isBoss = state.detailId === "boss";
	const member = isBoss
		? undefined
		: snapshot.departments.flatMap((d) => d.members).find((m) => m.name === state.detailId);

	const title = isBoss
		? ` ${palette.icons.boss} BOSS 详情 `
		: member
			? ` ${member.codename} (${member.name}) · ${roleLabel(member.role)} · ${member.department || "直属 boss"} `
			: ` 详情：${state.detailId} `;
	const borderStyle = isBoss
		? palette.style("warning", { bold: true })
		: palette.deptStyle(member?.department ?? "", allDeptNames, { bold: true });

	canvas.drawBox(area.x, area.y, area.w, area.h, borderStyle, {
		kind: "rounded",
		title,
		rightTitle: " Esc 返回 ",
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
		const bossDurPart = bossActiveMs > 0 ? ` · 累计活跃：${formatDuration(bossActiveMs)}` : "";
		metaLines.push(`状态：${b.state} · 模式：${b.inMode ? "steward" : "普通"} · 模型：${b.model ?? "默认"} · 思考强度：${b.thinkingLevel ?? "默认"}${bossDurPart}`);
		metaLines.push(`用量：${formatUsageDetail(b.usage, b.tokens)} · ${formatCost(b.cost)}${b.currentTool ? ` · 工具：${b.currentTool}` : ""}`);
	} else if (member) {
		const stVis = palette.stateVisual(member.state);
		const effModel = member.model ?? snapshot.boss.model ?? "默认";
		const effThinking = member.thinkingLevel ?? snapshot.boss.thinkingLevel ?? "默认";
		const memberActiveMs = (member.totalActiveMs ?? 0) + (member.runStartedAt ? Math.max(0, state.now - member.runStartedAt) : 0);
		const activePart = memberActiveMs > 0 ? ` · 累计活跃：${formatDuration(memberActiveMs)}` : "";
		metaLines.push(`状态：${stVis.icon} ${stVis.label} ${memberDuration(member, state.now)}${activePart} · 模型：${effModel} · 思考强度：${effThinking}`);
		metaLines.push(`用量：${formatUsageDetail(member.usage)} · ${formatCost(member.cost)}${member.worktreeBranch ? ` · 隔离：${member.worktreeBranch}` : ""}`);
		if (member.taskId || member.assigner) {
			metaLines.push(`当前任务：${member.taskId ?? "-"} · 派活人：${member.assigner ?? "boss"}${member.pendingReplies?.length ? ` · 等回执：${member.pendingReplies.join(", ")}` : ""}`);
		}
		if (member.taskText) {
			metaLines.push(`任务内容：${member.taskText.replace(/\s+/g, " ")}`);
		}
		if (member.currentTool) {
			metaLines.push(`当前工具：${member.currentTool}`);
		}
	} else {
		metaLines.push("该成员已不在当前花名册中。");
	}

	for (const line of metaLines) {
		if (curY > maxY) break;
		canvas.drawText(innerX, curY++, line, palette.style("muted"), innerW, true, palette.ascii);
	}
	const detailPlan = isBoss ? snapshot.boss.plan : member?.plan;
	if (detailPlan?.steps.length && curY <= maxY) {
		const counts = planCounts(detailPlan);
		const head = `执行计划：${counts.done}/${counts.total} steps${detailPlan.note ? ` · ${detailPlan.note}` : ""}`;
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
		canvas.drawText(innerX, curY, "（暂无近期输出）", palette.style("dim"), innerW, true, palette.ascii);
		return;
	}

	const maxOffset = Math.max(0, rawLogs.length - logRows);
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
): { icon: string; label: string; style: CellStyle } {
	if (item.state === "active") {
		return { icon: palette.ascii ? "*" : "●", label: "运行", style: palette.style("success", { bold: true }) };
	}
	if (item.state === "pending_review") {
		return {
			icon: palette.ascii ? "?" : "◐",
			label: item.reportedDone ? "待验" : "待裁",
			style: palette.style("warning", { bold: true }),
		};
	}
	return { icon: palette.ascii ? "." : "◌", label: "排队", style: palette.style("muted") };
}

function historyOutcomeVisual(
	item: ViewTaskHistoryItem,
	palette: ViewPalette,
): { icon: string; label: string; style: CellStyle } {
	if (item.outcome === "done") {
		return { icon: palette.ascii ? "+" : "✓", label: "完成", style: palette.style("success", { bold: true }) };
	}
	if (item.outcome === "cancelled") {
		return { icon: palette.ascii ? "x" : "✕", label: "取消", style: palette.style("warning", { bold: true }) };
	}
	return { icon: palette.ascii ? "!" : "■", label: "停止", style: palette.style("error", { bold: true }) };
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

export function planItemsOf(snapshot: ViewSnapshot): ViewTaskItem[] {
	const items = snapshot.tasks.filter((t) => Boolean(t.plan?.steps.length));
	if (snapshot.boss.plan?.steps.length && !items.some((t) => t.target === "boss")) {
		items.unshift({
			taskId: "boss-root",
			assigner: "user",
			assignerLabel: "用户",
			target: "boss",
			targetLabel: "boss",
			department: "",
			state: "active",
			text: snapshot.taskTitle ?? "当前根任务",
			createdAt: snapshot.boss.plan.updatedAt,
			plan: snapshot.boss.plan,
		});
	}
	return items;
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

	const tab: TasksTab = state.tasksTab ?? "inflight";
	const planItems = planItemsOf(snapshot);
	const list = tab === "inflight" ? snapshot.tasks : tab === "plans" ? planItems : snapshot.taskHistory;
	const cursor = list.length > 0 ? Math.max(0, Math.min(state.tasksCursor ?? 0, list.length - 1)) : 0;
	const detailOpen = Boolean(state.tasksDetailOpen) && list.length > 0;

	const title = detailOpen
		? " 任务详情 "
		: ` 任务追踪 · 在途 ${snapshot.tasks.length} · 计划 ${planItems.length} · 历史 ${snapshot.taskHistory.length} `;
	const rightTitle = detailOpen ? " Esc 返回列表 " : " k/p/Esc 关闭 ";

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

	if (detailOpen) {
		const selected = list[cursor]!;
		const deptText = selected.department || "直属 boss";
		const metaLines: string[] = [
			`派活流向：${selected.assignerLabel} (${selected.assigner}) ${arrow} ${selected.targetLabel} (${selected.target}) · 部门：${deptText}`,
		];
		if (tab === "inflight" || tab === "plans") {
			const item = selected as ViewTaskItem;
			const vis = inFlightStateVisual(item, palette);
			const elapsed = formatDuration(Math.max(0, state.now - (item.startedAt ?? item.createdAt)));
			metaLines.push(
				`状态：${vis.icon} ${vis.label} · 耗时：${elapsed} · 创建：${formatClock(item.createdAt)}${item.reportedDone ? " · 已正式交卷" : ""}`,
			);
		} else {
			const item = selected as ViewTaskHistoryItem;
			const vis = historyOutcomeVisual(item, palette);
			metaLines.push(
				`结局：${vis.icon} ${vis.label} · 结单人：${item.closedByLabel} · 耗时：${formatDuration(item.durationMs)} · 完成：${formatClock(item.finishedAt)}`,
			);
		}
		metaLines.push(`工单：${selected.taskId}${selected.worktreeBranch ? ` · 分支：${selected.worktreeBranch}` : ""}`);
		if (selected.reportPath) {
			metaLines.push(`报告：${selected.reportPath}`);
		}

		for (const line of metaLines) {
			if (curY > maxY) break;
			const st = line.startsWith("派活流向：") ? palette.style("text", { bold: true }) : palette.style("muted");
			canvas.drawText(innerX, curY++, line, st, innerW, true, palette.ascii);
		}
		if ((tab === "inflight" || tab === "plans") && (selected as ViewTaskItem).plan?.steps.length && curY <= maxY) {
			const itemPlan = (selected as ViewTaskItem).plan!;
			const counts = planCounts(itemPlan);
			canvas.drawText(
				innerX,
				curY++,
				`执行计划：${counts.done}/${counts.total} steps${itemPlan.note ? ` · ${itemPlan.note}` : ""}`,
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

		const bodyLines: string[] = [];
		const taskText = selected.text.trim() || "（无任务正文）";
		bodyLines.push(...wrapMultiParagraphs(`任务内容：${taskText}`, innerW, palette.ascii));
		if (tab === "inflight" || tab === "plans") {
			const item = selected as ViewTaskItem;
			if (item.lastReportText?.trim()) {
				bodyLines.push(...wrapMultiParagraphs(`最近汇报：${item.lastReportText}`, innerW, palette.ascii));
			}
		} else {
			const item = selected as ViewTaskHistoryItem;
			if (item.summary?.trim()) {
				bodyLines.push(...wrapMultiParagraphs(`结单摘要：${item.summary}`, innerW, palette.ascii));
			}
		}

		const maxOffset = Math.max(0, bodyLines.length - bodyRows);
		const scroll = Math.max(0, Math.min(state.tasksDetailScroll ?? 0, maxOffset));
		const visible = bodyLines.slice(scroll, scroll + bodyRows);
		for (let i = 0; i < visible.length; i++) {
			const line = visible[i]!;
			const isLabel = line.startsWith("任务内容：") || line.startsWith("最近汇报：") || line.startsWith("结单摘要：");
			canvas.drawText(
				innerX,
				curY + i,
				line,
				isLabel ? palette.style("accent", { bold: true }) : palette.style("text"),
				innerW,
				true,
				palette.ascii,
			);
		}
		return;
	}

	// Tab 栏：在途任务 / 执行计划 / 历史任务
	let tabX = innerX;
	const maxTabX = innerX + innerW;
	const inflightTab = ` [1] 在途任务 (${snapshot.tasks.length}) `;
	const plansTab = ` [2] 执行计划 (${planItems.length}) `;
	const historyTab = ` [3] 历史任务 (${snapshot.taskHistory.length}) `;
	const tabStyleOf = (target: TasksTab) =>
		tab === target ? palette.style("accent", { bold: true, inverse: true }) : palette.style("muted");
	tabX += canvas.drawText(tabX, curY, inflightTab, tabStyleOf("inflight"), Math.max(0, maxTabX - tabX), true, palette.ascii);
	if (tabX + 1 < maxTabX) {
		tabX += 1;
		tabX += canvas.drawText(tabX, curY, plansTab, tabStyleOf("plans"), Math.max(0, maxTabX - tabX), true, palette.ascii);
	}
	if (tabX + 1 < maxTabX) {
		tabX += 1;
		tabX += canvas.drawText(tabX, curY, historyTab, tabStyleOf("history"), Math.max(0, maxTabX - tabX), true, palette.ascii);
	}
	if (tabX + 16 < maxTabX) {
		const subHint = "  Tab/←→/123 切换 · ↑↓ 移动 · Enter 详情";
		canvas.drawText(tabX, curY, subHint, palette.style("dim"), Math.max(0, maxTabX - tabX), true, palette.ascii);
	}
	curY += 1;

	if (curY <= maxY) {
		canvas.drawHLine(innerX, curY, innerW, hLineChar, palette.style("borderMuted"));
		curY += 1;
	}

	const listRows = Math.max(0, maxY - curY + 1);
	if (listRows <= 0) return;

	if (list.length === 0) {
		const emptyMsg =
			tab === "inflight"
				? "当前没有在途或待验收任务 · 对 boss 派活后会在此实时展示「派活人 → 执行人」"
				: tab === "plans"
					? "当前没有活跃的执行计划 · Boss 或成员对 ≥ 3 步任务调用 plan 后在此实时展示步骤树"
					: "暂无已结单或停止的历史任务 · 结单/停止后会自动留存在本地 (.pi/steward/logs/task-history.jsonl)";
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
				x += canvas.drawText(
					x,
					y,
					ownerStr,
					palette.style(pr.item.target === "boss" ? "warning" : "text", { bold: true, inverse: selected }),
					Math.min(28, Math.max(0, rowMaxX - x)),
					true,
					palette.ascii,
				);
				const progressStr = ` ${counts.done}/${counts.total} steps `;
				x += canvas.drawText(x, y, progressStr, palette.style("accent", { bold: true }), Math.max(0, rowMaxX - x), true, palette.ascii);
				const age = formatShortDuration(Math.max(0, state.now - p.updatedAt));
				x += canvas.drawText(x, y, `${age}前 `, palette.style("dim"), Math.max(0, rowMaxX - x), true, palette.ascii);
				const goalSummary = extractTaskGoal(pr.item.text);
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

	const startIdx = Math.max(0, Math.min(cursor - Math.floor(listRows / 2), Math.max(0, list.length - listRows)));
	if (list.length > listRows && curY > area.y + 1) {
		const scrollTag = ` ${startIdx > 0 ? "↑" : ""}${startIdx + listRows < list.length ? "↓" : ""} `;
		const sw = visibleWidth(scrollTag);
		if (innerW > sw + 2) {
			canvas.drawText(innerX + innerW - sw, curY - 1, scrollTag, palette.style("dim"), sw, false, palette.ascii);
		}
	}

	for (let i = 0; i < listRows; i++) {
		const idx = startIdx + i;
		const rowItem = list[idx];
		if (!rowItem) break;
		const y = curY + i;
		const selected = idx === cursor;
		let x = innerX;
		const rowMaxX = innerX + innerW;

		const marker = selected ? (palette.ascii ? "> " : "▸ ") : "  ";
		x += canvas.drawText(x, y, marker, selected ? palette.style("accent", { bold: true }) : palette.style("dim"), rowMaxX - x, false, palette.ascii);

		if (tab === "inflight") {
			const item = rowItem as ViewTaskItem;
			const vis = inFlightStateVisual(item, palette);
			x += canvas.drawText(x, y, `${vis.icon} ${vis.label} `, vis.style, rowMaxX - x, false, palette.ascii);

			const routeStr = `${item.assignerLabel} ${arrow} ${item.targetLabel} `;
			x += canvas.drawText(x, y, routeStr, palette.style("text", { bold: true, inverse: selected }), Math.min(26, Math.max(0, rowMaxX - x)), true, palette.ascii);

			const elapsed = formatDuration(Math.max(0, state.now - (item.startedAt ?? item.createdAt)));
			const wtTag = item.worktreeBranch ? ` ${palette.icons.worktree}` : "";
			const planCountsPart = item.plan?.steps.length
				? ` [${planCounts(item.plan).done}/${planCounts(item.plan).total}]`
				: "";
			const metaPart = ` ${elapsed}${planCountsPart}${wtTag} `;
			x += canvas.drawText(x, y, metaPart, palette.style("dim"), Math.max(0, rowMaxX - x), true, palette.ascii);

			const summaryText = extractTaskGoal(item.text) || item.text.replace(/\s+/g, " ").trim();
			if (x < rowMaxX && summaryText) {
				canvas.drawText(x, y, summaryText, selected ? palette.style("text", { bold: true }) : palette.style("muted"), rowMaxX - x, true, palette.ascii);
			}
		} else {
			const item = rowItem as ViewTaskHistoryItem;
			const vis = historyOutcomeVisual(item, palette);
			x += canvas.drawText(x, y, `${vis.icon} ${vis.label} `, vis.style, rowMaxX - x, false, palette.ascii);

			const routeStr = `${item.assignerLabel} ${arrow} ${item.targetLabel} `;
			x += canvas.drawText(x, y, routeStr, palette.style("text", { bold: true, inverse: selected }), Math.min(26, Math.max(0, rowMaxX - x)), true, palette.ascii);

			const dur = formatDuration(item.durationMs);
			const wtTag = item.worktreeBranch ? ` ${palette.icons.worktree}` : "";
			const metaPart = ` ${dur} ${formatClock(item.finishedAt)}${wtTag} `;
			x += canvas.drawText(x, y, metaPart, palette.style("dim"), Math.max(0, rowMaxX - x), true, palette.ascii);

			const rawSummary = (item.summary || extractTaskGoal(item.text) || item.text).replace(/\s+/g, " ").trim();
			if (x < rowMaxX && rawSummary) {
				canvas.drawText(x, y, rawSummary, selected ? palette.style("text", { bold: true }) : palette.style("muted"), rowMaxX - x, true, palette.ascii);
			}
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

	let hint: string;
	const modeLabel = linkModeLabel(state.linkMode ?? "none");
	if (state.tasksOpen) {
		hint = state.tasksDetailOpen
			? " Esc 返回列表 · ↑↓/PgUp/PgDn 滚动 · k/p/q 关闭 "
			: " Esc/k 返回主图 · Tab/←→/123 切换在途/计划/历史 · ↑↓ 选择 · Enter 详情 · q 关闭 ";
	} else if (state.detailId) {
		hint = " Esc 返回 · ↑↓/PgUp/PgDn 滚动日志 · q 关闭 ";
	} else if (w < 54) {
		hint = ` Esc 关闭 · k 任务(${snapshot.tasks.length}) · p 计划 · 空格 连线(${modeLabel}) · h 帮助 `;
	} else {
		const planCount = planItemsOf(snapshot).length;
		hint = ` Esc 关闭 · ←→ 翻页 · ↑↓ 滚动 · Tab 选人 · Enter 详情 · k 任务(${snapshot.tasks.length}) · p 计划(${planCount}) · t 时间线 · f 过滤 · r 重放 · 空格 连线(${modeLabel}) · h 帮助 `;
	}
	canvas.drawText(2, y, hint, palette.style("muted"), Math.max(1, w - 4), true, palette.ascii);
}

function drawHelpOverlay(canvas: Canvas, layout: ViewLayout, palette: ViewPalette): void {
	const lines = [
		"Esc / q        关闭视图（详情/任务面板中返回上一层）",
		"← / →          部门翻页（任务面板中切换在途/历史）",
		"↑ / ↓ / PgUpDn 纵向滚动（展开时间线/任务面板时移动选中条）",
		"Tab / ShiftTab 在 boss 与各成员间切换选中（关联连线/箭头高亮）",
		"Enter          打开选中者或选中任务的详情页",
		"k              打开 / 关闭任务面板（在途任务 / 执行计划 / 历史任务）",
		"p              直达执行计划页签（查看 Boss 与各成员的三态步骤树）",
		"t              时间线档位：2 行 → 半屏 → 隐藏",
		"f              过滤消息：全部 → 不含系统 → 派活/回执 → 仅选中",
		"r              重放最新或所选消息的箭头动画",
		"空格           切换连线视图：空白（等待弱提示）→ 等待连线 → 任务下发连线",
		"h              打开 / 关闭本帮助",
	];
	const boxW = Math.min(layout.width - 4, 66);
	const boxH = Math.min(layout.height - 4, lines.length + 2);
	if (boxW < 24 || boxH < 5) return;
	const x = Math.floor((layout.width - boxW) / 2);
	const y = Math.floor((layout.height - boxH) / 2);

	canvas.drawBox(x, y, boxW, boxH, palette.style("accent", { bold: true }), {
		kind: "rounded",
		title: " /steward view 快捷键 ",
		rightTitle: " 任意键关闭 ",
		rightTitleStyle: palette.style("muted"),
		fill: true,
		ascii: palette.ascii,
	});
	const innerW = boxW - 4;
	const maxRows = boxH - 2;
	for (let i = 0; i < Math.min(lines.length, maxRows); i++) {
		canvas.drawText(x + 2, y + 1 + i, lines[i]!, palette.style("text"), innerW, true, palette.ascii);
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
