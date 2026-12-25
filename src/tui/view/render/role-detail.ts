import { roleLabel } from "../../../rack/rack-protocol.js";
import type { MemberUsage } from "../../../team/types.js";
import { taskDisplayTitle } from "../../../workflow/brief.js";
import { formatCacheRate } from "../../../workflow/metrics.js";
import { redactCommandSecrets } from "../../../workflow/report.js";
import { planCounts } from "../../../workflow/task-plan.js";
import type { Canvas } from "../canvas.js";
import type { ViewLayout } from "../layout.js";
import { formatClock, formatCost, formatDuration, formatTokens } from "../messages.js";
import type { ViewPalette } from "../palette.js";
import { roleTasksOf } from "../task-tree.js";
import { fill, labelPrefix, pickLang, type StewardLanguage, TXT } from "../text.js";
import type { DepartmentView, DetailMode, RoleTaskEntry, ViewSnapshot } from "../types.js";
import {
	drawPlanStepRow,
	drawPrimaryWithMeta,
	historyOutcomeVisual,
	inFlightStateVisual,
	memberDuration,
} from "./shared.js";
import { drawTaskDetailContent } from "./task-detail.js";
import { buildDetailVisualRows } from "./transcript-rows.js";
import type { RenderState } from "./types.js";

export function drawDetailPane(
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

	const formatUsageDetail = (usage: MemberUsage | undefined, fallbackTotal = 0): string => {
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
