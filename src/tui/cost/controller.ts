import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	matchesKey,
	type OverlayHandle,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { pickLang, type StewardLanguage } from "../../i18n/index.js";
import { errorScreenLines, summarizeTuiError } from "../fault.js";
import { createPalette, type ViewThemeLike } from "../view/palette.js";
import { DeliverableContentCache } from "../view/transcript.js";
import type { TaskDeliverableView, ViewConfig } from "../view/types.js";
import { buildCostSnapshot, COST_TABS, nextSortKey, sortCostAgents, tabIndexForDigit, turnRecordKey } from "./model.js";
import { bi, renderCostView } from "./render.js";
import type { CostAgentRow, CostSnapshot, CostSnapshotInput, CostTab, CostViewState } from "./types.js";

/** Live refresh coalescing floor: streaming members notify far more often than the eye can read; a ≥1s floor keeps the disk/lock work at ~1/s while opening the window and pressing `r` still read immediately (they bypass this timer). */
const LIVE_THROTTLE_MS = 1000;
const ERROR_RETRY_INITIAL_MS = 500; // first auto-retry delay after a failed read
const ERROR_RETRY_MAX_MS = 2000; // retry interval cap while the failure persists (rate-limited, so we never busy-loop on disk)

export interface CostHostBridge {
	getCtx(): ExtensionContext | undefined;
	getSnapshotInput(): CostSnapshotInput;
	getViewConfig(): ViewConfig | undefined;
	/** Active UI language (read every frame so a hot switch take effect immediately); defaults to `en` rendering. */
	getLanguage?(): StewardLanguage;
	/** Optional project root for displaying relative deliverable/report paths in Goal task detail modals. */
	getProjectRoot?(): string | undefined;
	/** Optional active team state root (`.pi/steward/teams/<name>`) for artifact path containment. */
	getTeamRoot?(): string | undefined;
	subscribe?(onChange: () => void): () => void;
}

/**
  * Full-screen `/steward cost` visualization controller.
 *
  * Reuses `StewardViewController`'s overlay + `registerDialogGuard` lifecycle contract:
  * - returns `false` on non-interactive terminals so the command handler falls back to the plain-text cost summary;
  * - `suspend()` yields automatically while a dialog is up, and `resume()` restores automatically.
 */
export class CostOverlayController {
	private openPromise: Promise<void> | undefined;
	private closeActive: (() => void) | undefined;
	private overlayHandle: OverlayHandle | undefined;
	private activeComponent: CostOverlayComponent | undefined;
	private active = false;
	private suspendDepth = 0;
	private reopenAfterSuspend = false;
	private pendingTab: CostTab | undefined;

	private readonly bridge: CostHostBridge;

	constructor(bridge: CostHostBridge) {
		this.bridge = bridge;
	}

	/** Whether the window is open, or parked waiting to resume. */
	get isOpen(): boolean {
		return this.active || this.reopenAfterSuspend;
	}

	/** Open the full-screen cost window; returns `false` silently in non-interactive environments so the caller falls back to text output. */
	open(ctxOverride?: ExtensionContext, initialTab?: CostTab): boolean {
		const ctx = ctxOverride ?? this.bridge.getCtx();
		if (!ctx || !ctx.hasUI || ctx.mode !== "tui" || typeof ctx.ui.custom !== "function") {
			return false;
		}
		if (this.active) {
			if (initialTab) this.activeComponent?.setTab(initialTab);
			this.overlayHandle?.focus();
			return true;
		}
		if (this.suspendDepth > 0) {
			if (initialTab) this.pendingTab = initialTab;
			this.reopenAfterSuspend = true;
			return true;
		}
		this.launchOverlay(ctx, initialTab);
		return true;
	}

	/** Close the cost window immediately and clear the pending-resume marker. */
	close(): void {
		this.reopenAfterSuspend = false;
		this.pendingTab = undefined;
		this.closeActive?.();
	}

	/** Temporarily stand down before a dialog; the outermost `resume()` restores the window if it was open. */
	suspend(): void {
		this.suspendDepth += 1;
		if (this.suspendDepth === 1 && this.active) {
			this.pendingTab = this.activeComponent?.currentTab;
			this.reopenAfterSuspend = true;
			this.closeActive?.();
		}
	}

	resume(): void {
		if (this.suspendDepth <= 0) return;
		this.suspendDepth -= 1;
		if (this.suspendDepth === 0 && this.reopenAfterSuspend) {
			const tab = this.pendingTab;
			this.reopenAfterSuspend = false;
			this.pendingTab = undefined;
			const ctx = this.bridge.getCtx();
			if (ctx && ctx.hasUI && ctx.mode === "tui") {
				this.launchOverlay(ctx, tab);
			}
		}
	}

	private launchOverlay(ctx: ExtensionContext, initialTab?: CostTab): void {
		this.active = true;
		const donePromise = ctx.ui
			.custom<void>(
				(tui, theme, _kb, done) => {
					const component = new CostOverlayComponent(
						tui,
						theme as unknown as ViewThemeLike,
						this.bridge,
						() => {
							component.dispose();
							done();
						},
						initialTab,
					);
					this.activeComponent = component;
					this.closeActive = () => {
						component.dispose();
						done();
					};
					return component;
				},
				{
					overlay: true,
					overlayOptions: () => ({
						width: "100%",
						maxHeight: "100%",
						row: 0,
						col: 0,
						margin: 0,
					}),
					onHandle: (handle) => {
						this.overlayHandle = handle;
					},
				},
			)
			.catch(() => {})
			.finally(() => {
				this.active = false;
				this.activeComponent = undefined;
				this.closeActive = undefined;
				this.overlayHandle = undefined;
			});
		this.openPromise = donePromise;
		void this.openPromise;
	}
}

export class CostOverlayComponent implements Component {
	capturesViewportInput = true;
	private readonly tui: TUI;
	private readonly theme: ViewThemeLike;
	private readonly bridge: CostHostBridge;
	private readonly onClose: () => void;
	private readonly unsub: (() => void) | undefined;

	private timer: ReturnType<typeof setTimeout> | undefined;
	private disposed = false;
	private dirty = true;
	private lastRefreshAt = 0;
	/** Current auto-retry interval for the error screen: doubles per failure and resets after a successful read. */
	private errorRetryDelay = ERROR_RETRY_INITIAL_MS;
	private lastHeight = 24;

	private snapshot: CostSnapshot | undefined;
	private sortedAgents: CostAgentRow[] = [];
	private loadError: unknown;
	private readonly deliverableCache = new DeliverableContentCache();
	private readonly state: CostViewState;

	constructor(
		tui: TUI,
		theme: ViewThemeLike,
		bridge: CostHostBridge,
		onClose: () => void,
		initialTab: CostTab = "overview",
	) {
		this.tui = tui;
		this.theme = theme;
		this.bridge = bridge;
		this.onClose = onClose;
		this.state = {
			tab: initialTab,
			sortKey: "total",
			cursor: 0,
			scroll: 0,
			detailScroll: 0,
			showHelp: false,
		};
		this.unsub = bridge.subscribe?.(() => {
			if (this.disposed) return;
			this.dirty = true;
			this.scheduleRefresh();
		});
	}

	get currentTab(): CostTab {
		return this.state.tab;
	}

	setTab(tab: CostTab): void {
		if (this.state.tab === tab && !this.state.detailKind && !this.state.showHelp) return;
		this.state.tab = tab;
		this.state.cursor = 0;
		this.state.scroll = 0;
		this.state.scrollLimit = undefined;
		this.clearDetail();
		this.state.showHelp = false;
		this.tui.requestRender();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		this.deliverableCache.clear();
		this.unsub?.();
	}

	invalidate(): void {}

	private scheduleRefresh(delay = LIVE_THROTTLE_MS): void {
		if (this.disposed || this.timer) return;
		const wait = Math.max(0, delay - (Date.now() - this.lastRefreshAt));
		this.timer = setTimeout(() => {
			this.timer = undefined;
			if (!this.disposed) this.tui.requestRender();
		}, wait);
		this.timer.unref?.();
	}

	/**
	  * Read the snapshot; returns `undefined` and records a readable reason when the data source throws.
	 *
	  * Key point: keep `dirty` set on failure so the next frame (or any repaint trigger) reads again — even a cold-start failure can show the error rows,
	  * the normal screen returns once the data is fixed, and exceptions never escape into pi-tui's scheduled render (the host exits on uncaughtException).
	 */
	private ensureSnapshot(): CostSnapshot | undefined {
		if (this.snapshot && !this.dirty) return this.snapshot;
		try {
			const next = buildCostSnapshot(this.bridge.getSnapshotInput());
			this.snapshot = next;
			this.sortedAgents = sortCostAgents(next.agents, this.state.sortKey);
			// After the list shrinks, the next move and Enter both start from the currently visible row.
			this.state.cursor = Math.max(0, Math.min(this.state.cursor, this.currentSelectableCount(next) - 1));
			this.pruneMissingDetail(next);
			this.loadError = undefined;
			this.dirty = false;
			this.lastRefreshAt = Date.now();
			// Disk read recovered: reset the retry interval so a later one-off failure does not jump straight to the cap.
			this.errorRetryDelay = ERROR_RETRY_INITIAL_MS;
		} catch (error) {
			this.snapshot = undefined;
			this.clearDetail();
			this.loadError = error;
			this.dirty = true;
			this.lastRefreshAt = Date.now();
		}
		return this.snapshot;
	}

	private get lang(): StewardLanguage {
		return this.bridge.getLanguage?.() ?? "en";
	}

	private errorLines(width: number, height: number): string[] {
		const lang = this.lang;
		return errorScreenLines(
			width,
			height,
			pickLang(lang, bi("Failed to read usage data · press q to close", "steward 成本窗口读取用量数据失败 · 按 q 关闭")),
			`${pickLang(lang, bi("Reason: ", "原因: "))}${summarizeTuiError(this.loadError, Math.max(20, width - 10), lang)}`,
		);
	}

	/**
	  * Rate-limited auto-retry for the error screen: each failure doubles the interval (capped at ERROR_RETRY_MAX_MS).
	 *
	  * Data therefore recovers without any keypress or subscription event; this reuses `scheduleRefresh`'s timer handle,
	  * never stacks a second one while a refresh frame is already pending, and `dispose()` cancels it uniformly.
	 */
	private scheduleErrorRetry(): void {
		if (this.disposed || this.timer) return;
		const delay = this.errorRetryDelay;
		this.errorRetryDelay = Math.min(ERROR_RETRY_MAX_MS, this.errorRetryDelay * 2);
		this.scheduleRefresh(delay);
	}

	render(width: number): string[] {
		const height = Math.max(10, this.tui.terminal?.rows || 24);
		this.lastHeight = height;
		const snapshot = this.ensureSnapshot();
		if (!snapshot) {
			this.scheduleErrorRetry();
			return this.errorLines(width, height);
		}
		const cfg = this.bridge.getViewConfig();
		const palette = createPalette(this.theme, Boolean(cfg?.ascii));
		let goalDeliverable: TaskDeliverableView | undefined;
		if (this.state.detailKind === "goal" && this.state.detailId) {
			const target = snapshot.goalRows.find((r) => r.taskId === this.state.detailId);
			if (target) {
				goalDeliverable = this.deliverableCache.read(
					target,
					this.bridge.getProjectRoot?.(),
					this.bridge.getTeamRoot?.(),
				);
			}
		}
		return renderCostView(snapshot, this.state, width, height, palette, this.sortedAgents, this.lang, goalDeliverable);
	}

	private pruneMissingDetail(snapshot: CostSnapshot): void {
		const { detailKind, detailId } = this.state;
		if (!detailKind) return;
		const hasTarget = detailKind === "agent"
			? this.sortedAgents.some((agent) => agent.name === detailId)
			: detailKind === "turn"
				? snapshot.recentTurns.some((turn) => turnRecordKey(turn) === detailId)
				: snapshot.goalRows.some((goal) => goal.taskId === detailId);
		if (!hasTarget) this.clearDetail();
	}

	private clearDetail(): void {
		this.state.detailKind = undefined;
		this.state.detailId = undefined;
		this.state.detailScroll = 0;
		this.state.detailScrollLimit = undefined;
	}

	private hasCurrentDetail(): boolean {
		if (!this.state.detailKind) return false;
		// Live updates may drop the detail target before the repaint; route keys and wheel by the latest snapshot.
		this.ensureSnapshot();
		if (this.state.detailKind) return true;
		this.tui.requestRender();
		return false;
	}

	handleInput(data: string): void {
		if (this.disposed) return;

		if (matchesKey(data, "ctrl+c")) {
			this.onClose();
			return;
		}

		if (this.state.showHelp) {
			this.state.showHelp = false;
			this.tui.requestRender();
			return;
		}

		if (data === "q" || data === "Q") {
			this.onClose();
			return;
		}

		if (data === "?" || data === "h" || data === "H") {
			this.state.showHelp = true;
			this.tui.requestRender();
			return;
		}

		if (this.hasCurrentDetail()) {
			this.handleDetailInput(data);
			return;
		}

		if (matchesKey(data, "escape")) {
			this.onClose();
			return;
		}

		if (data === "r" || data === "R") {
			this.dirty = true;
			this.tui.requestRender();
			return;
		}

		if (data === "s" || data === "S") {
			this.state.sortKey = nextSortKey(this.state.sortKey);
			this.state.cursor = 0;
			this.state.scroll = 0;
			if (this.snapshot) {
				this.sortedAgents = sortCostAgents(this.snapshot.agents, this.state.sortKey);
			}
			this.tui.requestRender();
			return;
		}

		const tabIdx = tabIndexForDigit(data);
		if (tabIdx !== -1) {
			const target = COST_TABS[tabIdx];
			if (target) this.setTab(target.key);
			return;
		}

		if (matchesKey(data, "tab") || matchesKey(data, "right")) {
			const idx = COST_TABS.findIndex((t) => t.key === this.state.tab);
			const next = COST_TABS[(idx + 1) % COST_TABS.length]!;
			this.setTab(next.key);
			return;
		}

		if (matchesKey(data, "shift+tab") || matchesKey(data, "left")) {
			const idx = COST_TABS.findIndex((t) => t.key === this.state.tab);
			const prev = COST_TABS[(idx - 1 + COST_TABS.length) % COST_TABS.length]!;
			this.setTab(prev.key);
			return;
		}

		if (matchesKey(data, "up") || data === "k" || data === "K") {
			this.moveSelection(-1);
			return;
		}
		if (matchesKey(data, "down") || data === "j" || data === "J") {
			this.moveSelection(1);
			return;
		}
		if (matchesKey(data, "pageUp")) {
			this.moveSelection(-6);
			return;
		}
		if (matchesKey(data, "pageDown")) {
			this.moveSelection(6);
			return;
		}

		if (matchesKey(data, "enter") || matchesKey(data, "return")) {
			this.openSelectedDetail();
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.disposed) return undefined;
		if (event.type === "wheel" && event.wheelDelta) {
			const delta = event.wheelDelta > 0 ? 1 : -1;
			if (this.hasCurrentDetail()) {
				this.scrollDetailBy(delta);
			} else {
				this.moveSelection(delta);
			}
			return { handled: true };
		}
		return undefined;
	}

	private handleDetailInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "enter") || matchesKey(data, "return")) {
			this.clearDetail();
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "up") || data === "k" || data === "K") {
			this.scrollDetailBy(-1);
		} else if (matchesKey(data, "down") || data === "j" || data === "J") {
			this.scrollDetailBy(1);
		} else if (matchesKey(data, "pageUp")) {
			this.scrollDetailBy(-6);
		} else if (matchesKey(data, "pageDown")) {
			this.scrollDetailBy(6);
		} else if (data === "r" || data === "R") {
			this.dirty = true;
			this.tui.requestRender();
		}
	}

	/**
	  * Clamp the scroll offset on the input side using the upper bound from the most recent visible frame: repeated PgDn before a merged repaint never stores the overshoot,
	  * so the first reverse keypress takes effect; the next render clamps again and refreshes the bound (mouse and keys share this path).
	 */
	private clampScroll(delta: number): number {
		const limit = this.state.scrollLimit ?? Number.POSITIVE_INFINITY;
		return Math.max(0, Math.min(limit, this.state.scroll + delta));
	}

	private scrollPanelBy(delta: number): void {
		this.state.scroll = this.clampScroll(delta);
		this.tui.requestRender();
	}

	private scrollDetailBy(delta: number): void {
		const limit = this.state.detailScrollLimit ?? Number.POSITIVE_INFINITY;
		this.state.detailScroll = Math.max(0, Math.min(limit, this.state.detailScroll + delta));
		this.tui.requestRender();
	}

	private currentSelectableCount(snap = this.ensureSnapshot()): number {
		if (!snap) return 0;
		if (this.state.tab === "agents") return this.sortedAgents.length;
		if (this.state.tab === "turns") return snap.recentTurns.length;
		if (this.state.tab === "goals") return snap.goalRows.length;
		return 0;
	}

	private moveSelection(delta: number): void {
		// The list is empty when the snapshot read failed: any move becomes a repaint request so a fixed data source is retried immediately.
		if (!this.snapshot) {
			this.tui.requestRender();
			return;
		}
		const count = this.currentSelectableCount();
		if (count > 0) {
			const maxIdx = count - 1;
			const nextCursor = Math.max(0, Math.min(maxIdx, this.state.cursor + delta));
			this.state.cursor = nextCursor;
			const visibleRows = Math.max(3, this.lastHeight - 8);
			if (nextCursor < this.state.scroll) {
				this.state.scroll = nextCursor;
			} else if (nextCursor >= this.state.scroll + visibleRows) {
				this.state.scroll = nextCursor - visibleRows + 1;
			}
			this.tui.requestRender();
			return;
		}
		if (this.state.tab === "team" || this.state.tab === "diag") {
			this.scrollPanelBy(delta);
		}
	}

	private openSelectedDetail(): void {
		const snap = this.ensureSnapshot();
		if (!snap) {
			// A failed read leaves only the error screen: Enter must not open details, so request a repaint to keep the reason visible.
			this.tui.requestRender();
			return;
		}
		if (this.state.tab === "agents") {
			const target = this.sortedAgents[this.state.cursor];
			if (!target) return;
			this.state.detailKind = "agent";
			this.state.detailId = target.name;
			this.state.detailScroll = 0;
			this.state.detailScrollLimit = undefined;
			this.tui.requestRender();
			return;
		}
		if (this.state.tab === "turns") {
			const target = snap.recentTurns[this.state.cursor];
			if (!target) return;
			this.state.detailKind = "turn";
			this.state.detailId = turnRecordKey(target);
			this.state.detailScroll = 0;
			this.state.detailScrollLimit = undefined;
			this.tui.requestRender();
			return;
		}
		if (this.state.tab === "goals") {
			const target = snap.goalRows[this.state.cursor];
			if (!target) return;
			this.state.detailKind = "goal";
			this.state.detailId = target.taskId;
			this.state.detailScroll = 0;
			this.state.detailScrollLimit = undefined;
			this.tui.requestRender();
		}
	}
}
