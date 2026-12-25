import { Canvas } from "../canvas.js";
import type { ViewLayout } from "../layout.js";
import { resolveSelectedRelatedIds } from "../messages.js";
import type { ViewPalette } from "../palette.js";
import { drawMessageArrows } from "../paths.js";
import type { CardBubble, ViewSnapshot } from "../types.js";
import { drawDepartments, drawListMode, drawTopNodes } from "./cards.js";
import {
	drawBottomBar,
	drawBusLabel,
	drawBusLine,
	drawFrame,
	drawHelpOverlay,
	drawRecallBar,
	drawTimeline,
	drawTopBar,
} from "./chrome.js";
import { drawDetailPane } from "./role-detail.js";
import { passesFilter } from "./shared.js";
import { drawTasksPane } from "./tasks-pane.js";
import type { RenderState } from "./types.js";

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
