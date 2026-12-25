import { visibleWidth } from "@earendil-works/pi-tui";
import { roleLabel } from "../../../rack/rack-protocol.js";
import { planCounts } from "../../../workflow/task-plan.js";
import type { BorderStyle, Canvas, CellStyle } from "../canvas.js";
import type { CardPlacement, ViewLayout } from "../layout.js";
import { formatCost, formatDuration, formatShortDuration, messageKindLabel } from "../messages.js";
import { renderSparkline, type ViewPalette } from "../palette.js";
import { fill, LIST_SEP, pickLang, type StewardLanguage, TXT } from "../text.js";
import type { CardBubble, DepartmentView, MemberView, ViewSnapshot } from "../types.js";
import { latestMemberLine, memberDuration, pickStateIcon, recentMemberLines, wrapDisplayLines } from "./shared.js";
import type { RenderState } from "./types.js";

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

export function drawTopNodes(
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

export function drawDepartments(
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

export function drawListMode(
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
