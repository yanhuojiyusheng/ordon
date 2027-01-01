import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	matchesKey,
	type OverlayHandle,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { errorScreenLines, summarizeTuiError } from "../fault.js";
import { clipDisplay } from "../../workflow/status.js";
import { sanitizeCellText } from "./canvas.js";
import { MessageAnimator } from "./animator.js";
import type { ViewFeed } from "./feed.js";
import { computeLayout, type ViewLayout } from "./layout.js";
import { filterMessages, nextFilter, resolveSelectedRelatedIds } from "./messages.js";
import { createPalette, type ViewPalette, type ViewThemeLike } from "./palette.js";
import { helpOverlayGeometry, planItemsOf, renderViewLines } from "./render.js";
import { routeMessage } from "./route.js";
import { buildViewSnapshot, type SnapshotSource } from "./snapshot.js";
import { buildHistoryTaskTreeRows, buildInflightTaskTreeRows, buildWaitingTreeRows, findTaskHistoryById, roleTasksOf } from "./task-tree.js";
import { layoutWorkflowGraph, wfNavigate } from "./wf-layout.js";
import { overviewNavigate } from "./wf-overview.js";
import {
	defaultWfNode,
	resolveWfCursor,
	selectWfCursor,
	type WfPaneGeometry,
	type WfPaneState,
	workflowSelectedNode,
	workflowSelectedTaskId,
} from "./wf-pane.js";
import { fill, pickLang, type OrdonLanguage, TXT } from "./text.js";
import {
	DeliverableContentCache,
	DetailTranscriptCache,
	GateLogCache,
	TRANSCRIPT_MAX_ENTRIES,
	TRANSCRIPT_TAIL_MAX_BYTES,
	type TranscriptWindowResult,
} from "./transcript.js";
import type {
	DetailMode,
	GateOutputView,
	TaskDeliverableView,
	TasksTab,
	TimelineMode,
	TranscriptEntry,
	ViewConfig,
	ViewMessage,
	ViewSnapshot,
	WfDetailMode,
} from "./types.js";

const ANIM_FRAME_MS = 66; // ~15fps (only while message arrows visibly animate on main canvas)
const IDLE_THROTTLE_MS = 150; // ~6.6fps (coalesced refresh cap for streaming/state redraws)
const ERROR_RETRY_INITIAL_MS = 500; // const ERROR_RETRY_INITIAL_MS = 500; // first automatic retry interval after a failed disk read
const ERROR_RETRY_MAX_MS = 2000; // const ERROR_RETRY_MAX_MS = 2000; // retry interval cap under persistent failure (rate limited to avoid spinning on disk reads)
/** Progressive transcript load tiers: fast 512 KB initial open, auto-expanding upward on scroll up to 64 MB. */
const DETAIL_HISTORY_TIERS: ReadonlyArray<{ maxBytes: number; maxEntries: number }> = [
	{ maxBytes: TRANSCRIPT_TAIL_MAX_BYTES, maxEntries: TRANSCRIPT_MAX_ENTRIES },
	{ maxBytes: 2 * 1024 * 1024, maxEntries: 960 },
	{ maxBytes: 8 * 1024 * 1024, maxEntries: 3_840 },
	{ maxBytes: 32 * 1024 * 1024, maxEntries: 16_000 },
	{ maxBytes: 64 * 1024 * 1024, maxEntries: Number.POSITIVE_INFINITY },
];
const MAX_DETAIL_HISTORY_TIER = DETAIL_HISTORY_TIERS.length - 1;

export interface ViewHostBridge {
	getCtx(): ExtensionContext | undefined;
	getSource(): SnapshotSource | undefined;
	isInMode(): boolean;
	getBossUsage(): { cost: number; tokens: number; usage?: import("../../team/types.js").MemberUsage };
	getViewConfig(): ViewConfig | undefined;
	setWatchedStreamMembers?(members: readonly string[]): void;
}

/**
 * Full-screen team visualization controller.
 *
 * Responsibilities:
 * - mount a terminal-filling read-only full-screen layer with `ctx.ui.custom(..., { overlay: true, overlayOptions })`;
 * - manage `suspend()` / `resume()` around dialogs (collapse before a dialog opens, restore after it closes);
 * - stop cleanly on close/reload, leaving no pending timers.
 */
export class OrdonViewController {
	private openPromise: Promise<void> | undefined;
	private closeActive: (() => void) | undefined;
	private activeComponent: OrdonViewComponent | undefined;
	private overlayHandle: OverlayHandle | undefined;
	private active = false;
	private suspendDepth = 0;
	private reopenAfterSuspend = false;
	private pendingInitialTab: TasksTab | undefined;

	readonly feed: ViewFeed;
	private readonly bridge: ViewHostBridge;

	constructor(feed: ViewFeed, bridge: ViewHostBridge) {
		this.feed = feed;
		this.bridge = bridge;
	}

	/** Whether the view is open (or temporarily suspended for a dialog). */
	get isOpen(): boolean {
		return this.active || this.reopenAfterSuspend;
	}

	/** Open the full-screen view (reused when already open; pass initialTab to open the page matching the task window). */
	open(ctxOverride?: ExtensionContext, initialTab?: TasksTab): boolean {
		const ctx = ctxOverride ?? this.bridge.getCtx();
		if (!ctx || !ctx.hasUI || ctx.mode !== "tui" || typeof ctx.ui.custom !== "function") {
			// Only expresses "not open"; whether to notify is up to the caller (/ordon view uses notifyReport so print gets a receipt too).
			return false;
		}
		if (this.active) {
			if (initialTab) this.activeComponent?.openTasksTab(initialTab);
			this.overlayHandle?.focus();
			return true;
		}
		if (this.suspendDepth > 0) {
			this.reopenAfterSuspend = true;
			this.pendingInitialTab = initialTab;
			return true;
		}
		this.launchOverlay(ctx, initialTab);
		return true;
	}

	/** Close the view immediately (and clear the suspend/restore marker). */
	close(): void {
		this.reopenAfterSuspend = false;
		this.closeActive?.();
	}

	/**
	 * Collapse the view before a dialog: supports nesting counters; the outermost `resume()` reopens it if it was open to begin with.
	 */
	suspend(): void {
		this.suspendDepth += 1;
		if (this.suspendDepth === 1 && this.active) {
			this.reopenAfterSuspend = true;
			this.closeActive?.();
		}
	}

	resume(): void {
		if (this.suspendDepth <= 0) return;
		this.suspendDepth -= 1;
		if (this.suspendDepth === 0 && this.reopenAfterSuspend) {
			this.reopenAfterSuspend = false;
			const initialTab = this.pendingInitialTab;
			this.pendingInitialTab = undefined;
			const ctx = this.bridge.getCtx();
			if (ctx && ctx.hasUI && ctx.mode === "tui") {
				this.launchOverlay(ctx, initialTab);
			}
		}
	}

	private launchOverlay(ctx: ExtensionContext, initialTab?: TasksTab): void {
		this.active = true;
		const replayMsgs = this.feed.markOpened();

		const donePromise = ctx.ui
			.custom<void>(
				(tui, theme, _kb, done) => {
					const component = new OrdonViewComponent(
						tui,
						theme as unknown as ViewThemeLike,
						this.feed,
						this.bridge,
						replayMsgs,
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
				this.feed.markClosed();
			});
		this.openPromise = donePromise;
		void this.openPromise;
	}
}

/** Full-screen visualization TUI component (single overlay, row count fixed to the terminal height to avoid flicker). */
export class OrdonViewComponent implements Component {
	capturesViewportInput = true;
	private readonly animator: MessageAnimator;
	private readonly unsubUpdate: () => void;
	private readonly unsubStream: () => void;
	private readonly unsubMsg: () => void;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private disposed = false;
	private lastRenderAt = 0;
	/** Current interval of the error-screen automatic retry: doubles on each failure, reset after a successful render. */
	private errorRetryDelay = ERROR_RETRY_INITIAL_MS;

	private detailId: string | undefined;
	private detailScroll = 0;
	private detailMode: DetailMode = "log";
	private detailTaskCursor = 0;
	private detailTaskScroll = 0;
	private detailExpanded = false;
	private readonly transcriptCache = new DetailTranscriptCache();
	private readonly deliverableCache = new DeliverableContentCache();
	private readonly gateLogCache = new GateLogCache();
	private showHelp = false;
	private tasksOpen = false;
	private tasksTab: TasksTab = "inflight";
	private tasksCursor = 0;
	private tasksDetailOpen = false;
	private tasksDetailScroll = 0;
	/** Sub-mode inside a Workflows graph node detail (`"output"` shows member transcript or gate log; `"task"` shows bound step task). */
	private wfDetailMode: WfDetailMode = "output";
	private wfDetailExpanded = false;
	private wfDetailEnteredViaTask = false;
	/** `[5] Workflows` tab state: list cursor, list/graph focus, selected node and the `z` density override. */
	private readonly wfState: WfPaneState = { cursor: 0, focus: "list" };
	/** Geometry the Workflows tab drew last frame (navigation density/layout and click hit-testing). */
	private readonly wfOut: { geometry?: WfPaneGeometry } = {};
	/** Scroll bound written back during rendering; key handlers use it to clamp detail scrolling back into range. */
	private readonly scrollLimits = { detail: 0, tasksDetail: 0, detailTask: 0 };
	/** Progressive upward-history loading state for the active transcript pane (role detail or Workflows agent output). */
	private historyTargetKey: string | undefined;
	private historyTier = 0;
	private jumpToTopPending = false;
	/** Last rendered transcript scroll bound, used to keep scrolled-up views pinned when live streaming appends rows below. */
	private lastScrollAnchor: { key: string; tier: number; maxOffset: number } | undefined;
	private lastLayout: ViewLayout | undefined;
	private lastSnapshot: ViewSnapshot | undefined;
	private lastWatchedStreamKey = "";
	private cachedPalette: { theme: ViewThemeLike; ascii: boolean; lang: OrdonLanguage; palette: ViewPalette } | undefined;

	private readonly tui: TUI;
	private readonly theme: ViewThemeLike;
	private readonly feed: ViewFeed;
	private readonly bridge: ViewHostBridge;
	private readonly onClose: () => void;

	constructor(
		tui: TUI,
		theme: ViewThemeLike,
		feed: ViewFeed,
		bridge: ViewHostBridge,
		replayMessages: readonly ViewMessage[],
		onClose: () => void,
		initialTab?: TasksTab,
	) {
		this.tui = tui;
		this.theme = theme;
		this.feed = feed;
		this.bridge = bridge;
		this.onClose = onClose;
		if (initialTab) {
			this.tasksOpen = true;
			this.tasksTab = initialTab;
		}
		const cfg = bridge.getViewConfig();
		this.animator = new MessageAnimator(cfg?.motion === "off" ? "off" : "on");

		const now = Date.now();
		for (const msg of replayMessages) {
			this.animator.enqueue(msg, now);
		}

		this.unsubMsg = feed.onMessage((msg) => {
			if (this.disposed) return;
			const now = Date.now();
			const pathLen = this.lastLayout ? (routeMessage(this.lastLayout, msg.from, msg.to)?.points.length ?? 40) : 40;
			const delayMs = this.animator.enqueue(msg, now, pathLen);
			if (delayMs > 0) this.feed.extendBubble(msg.to, msg.id, delayMs);
			const mainCanvasVisible = !this.detailId && !this.tasksOpen && !this.showHelp;
			this.scheduleRender(mainCanvasVisible);
		});

		this.unsubUpdate = feed.onUpdate(() => {
			if (this.disposed) return;
			this.scheduleRender(false);
		});

		this.unsubStream = feed.onStream((member) => {
			if (this.disposed) return;
			// Only repaint on live text_delta/tool_update when the streaming member is actually visible in the current pane.
			const mainCanvasVisible = !this.detailId && !this.tasksOpen && !this.showHelp;
			if (mainCanvasVisible) {
				this.scheduleRender(false);
				return;
			}
			if (this.detailId && this.detailMode === "log" && this.detailId === member) {
				this.scheduleRender(false);
				return;
			}
			if (this.tasksOpen && this.tasksDetailOpen && this.tasksTab === "workflows" && this.wfDetailMode === "output") {
				const sel = workflowSelectedNode(this.lastSnapshot?.workflows ?? [], this.wfState);
				if (sel?.node.kind === "agent" && sel.node.executor === member) {
					this.scheduleRender(false);
				}
			}
		});

		if (replayMessages.length > 0) this.scheduleRender(true);
	}

	private syncWatchedStreamMembers(snapshot?: ViewSnapshot): void {
		let watched: string[] = [];
		if (!this.disposed && !this.showHelp) {
			if (this.detailId && this.detailMode === "log" && this.detailId !== "boss") {
				watched = [this.detailId];
			} else if (this.tasksOpen && this.tasksDetailOpen && this.tasksTab === "workflows" && this.wfDetailMode === "output") {
				const sel = workflowSelectedNode((snapshot ?? this.lastSnapshot)?.workflows ?? [], this.wfState);
				if (sel?.node.kind === "agent" && sel.node.executor && sel.node.executor !== "boss") {
					watched = [sel.node.executor];
				}
			}
		}
		const key = watched.join("\u0000");
		if (key === this.lastWatchedStreamKey) return;
		this.lastWatchedStreamKey = key;
		this.bridge.setWatchedStreamMembers?.(watched);
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.syncWatchedStreamMembers();
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		this.unsubMsg();
		this.unsubUpdate();
		this.unsubStream();
		this.transcriptCache.clear();
		this.deliverableCache.clear();
		this.gateLogCache.clear();
	}

	private resetDetail(): void {
		this.detailId = undefined;
		this.detailScroll = 0;
		this.detailMode = "log";
		this.detailTaskCursor = 0;
		this.detailTaskScroll = 0;
		this.detailExpanded = false;
		this.historyTargetKey = undefined;
		this.historyTier = 0;
		this.jumpToTopPending = false;
		this.lastScrollAnchor = undefined;
	}

	private readTranscriptProgressive(
		targetKey: string,
		readWindow: (maxBytes: number, maxEntries: number) => TranscriptWindowResult,
		scroll: number,
		prevLimit: number,
		nearTopMargin: number,
	): { entries: TranscriptEntry[]; hasMore: boolean; historyCapped: boolean } {
		if (this.historyTargetKey !== targetKey) {
			this.historyTargetKey = targetKey;
			this.historyTier = 0;
			this.lastScrollAnchor = undefined;
		}
		if (this.jumpToTopPending) {
			this.historyTier = MAX_DETAIL_HISTORY_TIER;
		}
		let spec = DETAIL_HISTORY_TIERS[this.historyTier]!;
		let res = readWindow(spec.maxBytes, spec.maxEntries);
		const nearTop = scroll > 0 && scroll >= Math.max(0, prevLimit - nearTopMargin);
		let expandedForScroll = false;
		while (res.hasMore && this.historyTier < MAX_DETAIL_HISTORY_TIER) {
			const tooSparse = res.entries.length < 12;
			if (!tooSparse && (!nearTop || expandedForScroll)) break;
			this.historyTier += 1;
			if (!tooSparse) expandedForScroll = true;
			spec = DETAIL_HISTORY_TIERS[this.historyTier]!;
			res = readWindow(spec.maxBytes, spec.maxEntries);
		}
		return {
			entries: res.entries,
			hasMore: res.hasMore && this.historyTier < MAX_DETAIL_HISTORY_TIER,
			historyCapped: res.hasMore && this.historyTier >= MAX_DETAIL_HISTORY_TIER,
		};
	}

	openTasksTab(tab: TasksTab): void {
		this.tasksOpen = true;
		this.tasksTab = tab;
		this.tasksCursor = 0;
		this.tasksDetailOpen = false;
		this.tasksDetailScroll = 0;
		this.wfState.overview = false;
		this.wfState.codeMode = false;
		this.wfState.codeScroll = 0;
		this.resetDetail();
		this.tui.requestRender();
	}

	invalidate(): void {}

	/**
	 * Rate-limited automatic retry of the error screen: doubles the interval on each failure (capped at ERROR_RETRY_MAX_MS) and resets on a successful render.
	 *
	 * When a timer is already present (animation loop etc.) it is not mounted again: it will fire one more render and re-evaluate then.
	 * The timer and `dispose()` share the `timer` handle, so closing the view clears it.
	 */
	private scheduleErrorRetry(): void {
		if (this.disposed || this.timer) return;
		const delay = this.errorRetryDelay;
		this.errorRetryDelay = Math.min(ERROR_RETRY_MAX_MS, this.errorRetryDelay * 2);
		this.timer = setTimeout(() => {
			this.timer = undefined;
			if (!this.disposed) this.tui.requestRender();
		}, delay);
		this.timer.unref?.();
	}

	private scheduleRender(urgent: boolean): void {
		if (this.disposed || this.timer) return;
		const now = Date.now();
		const minGap = urgent ? ANIM_FRAME_MS : IDLE_THROTTLE_MS;
		const wait = Math.max(0, minGap - (now - this.lastRenderAt));
		this.timer = setTimeout(() => {
			this.timer = undefined;
			if (this.disposed) return;
			this.tui.requestRender();
		}, wait);
		this.timer.unref?.();
	}

	render(width: number): string[] {
		const now = Date.now();
		this.lastRenderAt = now;
		const height = Math.max(10, this.tui.terminal?.rows || 24);
		const cfg = this.bridge.getViewConfig();
		const ascii = Boolean(cfg?.ascii);
		const lang: OrdonLanguage = cfg?.language ?? "en";
		// Language lives only inside this render call; it is injected via an instance method into feed's downstream announcement fallback to avoid a module-level mutable.
		this.feed.setLanguage(lang);
		this.animator.setMotion(cfg?.motion === "off" ? "off" : "on");

		const source = this.bridge.getSource();
		if (!source) {
			return emptyScreen(width, height, pickLang(lang, TXT.screen.notReady));
		}

		const hideTimeline = Boolean(this.detailId) || this.tasksOpen;
		const effectiveTimelineMode: TimelineMode = hideTimeline ? "hidden" : this.feed.prefs.timelineMode;

		// A failure reading team/handoff/usage data must not escape into pi-tui's timed render (the host's uncaughtException would exit),
		// so it degrades into one readable error line; the next render (once data is fixed) re-reads and automatically restores the normal screen.
		let snapshot: ViewSnapshot;
		let layout: ViewLayout;
		try {
			const bossUsage = this.bridge.getBossUsage();
			snapshot = buildViewSnapshot(source, this.feed, {
				inMode: this.bridge.isInMode(),
				bossCost: bossUsage.cost,
				bossTokens: bossUsage.tokens,
				...(bossUsage.usage ? { bossUsage: bossUsage.usage } : {}),
				now,
				lang,
			});
			layout = computeLayout(snapshot, width, height, {
				page: this.feed.prefs.page,
				scrollY: this.feed.prefs.scrollY,
				timelineMode: effectiveTimelineMode,
				lang,
			});
		} catch (error) {
			this.lastLayout = undefined;
			this.lastSnapshot = undefined;
			// After a failure there is no event to wait for: mount a rate-limited retry so the normal screen returns once data is fixed, without a key press.
			this.scheduleErrorRetry();
			return errorScreenLines(
				width,
				height,
				pickLang(lang, TXT.screen.readFailed),
				fill(lang, TXT.screen.reason, { reason: summarizeTuiError(error, Math.max(20, width - 10), lang) }),
			);
		}
		// Disk reads recovered: reset the error retry interval so the next occasional failure does not jump straight to the cap.
		this.errorRetryDelay = ERROR_RETRY_INITIAL_MS;
		// Write back the page index and scroll position clamped by the bounds.
		this.feed.prefs.page = layout.page;
		this.feed.prefs.scrollY = layout.scrollY;
		this.lastLayout = layout;
		this.lastSnapshot = snapshot;
		this.syncWatchedStreamMembers(snapshot);
		// When the help overlay cannot be drawn at the current size (w < 28 or too short h), collapse its state outright:
		// otherwise "pressing h and then shrinking the window" would leave an invisible overlay that swallows the next key press.
		const helpVisible = helpOverlayGeometry(layout, ascii, lang) !== undefined;
		if (this.showHelp && !helpVisible) this.showHelp = false;

		const arrows = this.animator.tick(now);
		const pendingMessages = this.animator.pendingMessages();
		if (
			!this.cachedPalette ||
			this.cachedPalette.theme !== this.theme ||
			this.cachedPalette.ascii !== ascii ||
			this.cachedPalette.lang !== lang
		) {
			this.cachedPalette = { theme: this.theme, ascii, lang, palette: createPalette(this.theme, ascii, lang) };
		}
		const palette = this.cachedPalette.palette;
		let detailTranscript: TranscriptEntry[] | undefined;
		let detailHasMore = false;
		let detailHistoryCapped = false;
		let activeTranscriptPane:
			| { kind: "detail" | "wf"; targetKey: string; expanded: boolean }
			| undefined;
		let taskDeliverable: TaskDeliverableView | undefined;
		let gateOutput: GateOutputView | undefined;
		const nearTopMargin = Math.max(12, Math.floor((layout.deptArea.h || 20) / 2));
		if (this.tasksOpen && this.tasksDetailOpen && this.tasksTab === "workflows") {
			const sel = workflowSelectedNode(snapshot.workflows ?? [], this.wfState);
			if (sel) {
				if (this.wfDetailMode === "output") {
					if (sel.node.kind === "agent" && sel.node.executor) {
						const targetKey = `wf:${sel.wf.id}:${sel.node.id}:${sel.node.executor}`;
						const win = this.readTranscriptProgressive(
							targetKey,
							(maxBytes, maxEntries) => {
								if (sel.node.executor === "boss") {
									const sm = this.bridge.getCtx?.()?.sessionManager;
									const rawEntries = sm?.getBranch?.() ?? sm?.getEntries?.();
									return this.transcriptCache.readBossWindow(rawEntries, maxEntries);
								}
								return this.transcriptCache.readMemberWindow(
									source.memberSessionPath?.(sel.node.executor!),
									maxBytes,
									maxEntries,
								);
							},
							this.tasksDetailScroll,
							this.scrollLimits.tasksDetail,
							nearTopMargin,
						);
						detailTranscript = win.entries;
						detailHasMore = win.hasMore;
						detailHistoryCapped = win.historyCapped;
						activeTranscriptPane = { kind: "wf", targetKey, expanded: this.wfDetailExpanded };
					} else if (sel.node.kind === "run") {
						gateOutput = this.gateLogCache.read(sel.wf, sel.node, source.cwd, source.teamRoot);
					}
				} else {
					const selectedTask = this.resolveSelectedTasksPaneItem(snapshot, lang);
					taskDeliverable = this.deliverableCache.read(selectedTask, source.cwd, source.teamRoot);
				}
			}
		} else if (this.tasksOpen && this.tasksDetailOpen && this.tasksTab !== "waiting") {
			const selectedTask = this.resolveSelectedTasksPaneItem(snapshot, lang);
			taskDeliverable = this.deliverableCache.read(selectedTask, source.cwd, source.teamRoot);
		} else if (this.detailId) {
			if (this.detailMode === "task_detail") {
				const roleTasks = roleTasksOf(snapshot, this.detailId);
				if (roleTasks.length === 0) {
					this.detailMode = "tasks";
					this.detailTaskScroll = 0;
				} else {
					const idx = Math.max(0, Math.min(this.detailTaskCursor, roleTasks.length - 1));
					const entry = roleTasks[idx]!;
					taskDeliverable = this.deliverableCache.read(entry.inflight ?? entry.history, source.cwd, source.teamRoot);
				}
			} else if (this.detailMode === "log") {
				const targetKey = `detail:${this.detailId}`;
				const win = this.readTranscriptProgressive(
					targetKey,
					(maxBytes, maxEntries) => {
						if (this.detailId === "boss") {
							const sm = this.bridge.getCtx?.()?.sessionManager;
							const rawEntries = sm?.getBranch?.() ?? sm?.getEntries?.();
							return this.transcriptCache.readBossWindow(rawEntries, maxEntries);
						}
						return this.transcriptCache.readMemberWindow(
							source.memberSessionPath?.(this.detailId!),
							maxBytes,
							maxEntries,
						);
					},
					this.detailScroll,
					this.scrollLimits.detail,
					nearTopMargin,
				);
				detailTranscript = win.entries;
				detailHasMore = win.hasMore;
				detailHistoryCapped = win.historyCapped;
				activeTranscriptPane = { kind: "detail", targetKey, expanded: this.detailExpanded };
			}
		}
		if (!activeTranscriptPane) {
			this.lastScrollAnchor = undefined;
		}
		const buildRenderState = () => ({
			now,
			selectedId: this.feed.prefs.selectedId,
			detailId: this.detailId,
			detailScroll: this.detailScroll,
			detailMode: this.detailMode,
			detailTaskCursor: this.detailTaskCursor,
			detailTaskScroll: this.detailTaskScroll,
			...(detailTranscript?.length ? { detailTranscript } : {}),
			...(detailHasMore ? { detailHasMore: true } : {}),
			...(detailHistoryCapped ? { detailHistoryCapped: true } : {}),
			detailExpanded: this.detailExpanded,
			...(taskDeliverable ? { taskDeliverable } : {}),
			showHelp: this.showHelp,
			tasksOpen: this.tasksOpen,
			tasksTab: this.tasksTab,
			tasksCursor: this.tasksCursor,
			tasksDetailOpen: this.tasksDetailOpen,
			tasksDetailScroll: this.tasksDetailScroll,
			wfDetailMode: this.wfDetailMode,
			wfDetailEnteredViaTask: this.wfDetailEnteredViaTask,
			wfDetailExpanded: this.wfDetailExpanded,
			...(gateOutput ? { gateOutput } : {}),
			wf: this.wfState,
			wfOut: this.wfOut,
			motion: cfg?.motion !== "off",
			filter: this.feed.prefs.filter,
			timelineMode: effectiveTimelineMode,
			timelineCursor: this.feed.prefs.timelineCursor,
			arrows,
			...(pendingMessages.length > 0 ? { pendingMessages } : {}),
			lang,
			scrollLimits: this.scrollLimits,
		});
		if (!(this.tasksOpen && this.tasksTab === "workflows" && this.tasksDetailOpen)) {
			this.wfOut.geometry = undefined;
		}
		let lines = renderViewLines(snapshot, layout, palette, buildRenderState());

		// Keep scrolled-up transcript viewports pinned to the historical lines being read when live streaming appends new rows at the bottom.
		if (activeTranscriptPane) {
			const anchorKey = `${activeTranscriptPane.targetKey}|${activeTranscriptPane.expanded ? 1 : 0}|${width}`;
			const newMax = activeTranscriptPane.kind === "wf" ? this.scrollLimits.tasksDetail : this.scrollLimits.detail;
			const curScroll = activeTranscriptPane.kind === "wf" ? this.tasksDetailScroll : this.detailScroll;
			const prev = this.lastScrollAnchor;
			if (
				!this.jumpToTopPending &&
				prev &&
				prev.key === anchorKey &&
				prev.tier === this.historyTier &&
				curScroll > 0 &&
				newMax > prev.maxOffset
			) {
				const delta = newMax - prev.maxOffset;
				if (activeTranscriptPane.kind === "wf") {
					this.tasksDetailScroll = Math.min(newMax, this.tasksDetailScroll + delta);
				} else {
					this.detailScroll = Math.min(newMax, this.detailScroll + delta);
				}
				lines = renderViewLines(snapshot, layout, palette, buildRenderState());
			}
			this.lastScrollAnchor = { key: anchorKey, tier: this.historyTier, maxOffset: newMax };
		}
		this.jumpToTopPending = false;

		// Clamp detail scroll state back to the bound after overscrolling, otherwise it takes a dozen key presses to see the content move back.
		this.detailScroll = Math.min(this.detailScroll, this.scrollLimits.detail);
		this.tasksDetailScroll = Math.min(this.tasksDetailScroll, this.scrollLimits.tasksDetail);
		this.detailTaskScroll = Math.min(this.detailTaskScroll, this.scrollLimits.detailTask);
		const geo = (this.wfOut as { geometry?: WfPaneGeometry }).geometry;
		const overviewSelected = geo?.overviewSelected;
		if (this.wfState.overview && !this.wfState.codeMode && overviewSelected) {
			this.wfState.cursor = overviewSelected.wfIndex;
			this.wfState.wfId = overviewSelected.wfId;
			this.wfState.nodeId = overviewSelected.nodeId;
		}
		if (this.wfState.codeMode && geo?.codeMaxScroll !== undefined) {
			this.wfState.codeScroll = Math.max(0, Math.min(this.wfState.codeScroll ?? 0, geo.codeMaxScroll));
		}

		const mainCanvasVisible = !this.detailId && !this.tasksOpen && !this.showHelp;
		const visibleMainAnimation = mainCanvasVisible && (this.animator.hasActive || arrows.length > 0);
		// Keep a 20fps driver only while flying message arrows are visibly animating on the main canvas;
		// running/waiting clocks, breathing cards, alerts, and full-screen overlays tick at 100ms (flow dot) or 250ms.
		const hasActiveMember = snapshot.departments.some(
			(d) => d.runningCount > 0 || d.alertCount > 0 || d.members.some((m) => m.state === "waiting"),
		);
		// The Workflows tab ticks while any live workflow is shown: running clocks, breathing cards and the flow dot.
		const workflows = snapshot.workflows ?? [];
		const liveWorkflowsVisible = this.tasksOpen && this.tasksTab === "workflows" && workflows.some((w) => w.live);
		const needsLoop =
			visibleMainAnimation ||
			(mainCanvasVisible && this.feed.hasActiveEffects(now)) ||
			hasActiveMember ||
			snapshot.boss.state === "running" ||
			snapshot.boss.state === "waiting" ||
			(this.tasksOpen && (this.tasksTab === "inflight" || this.tasksTab === "waiting" || this.tasksTab === "plans") && snapshot.tasks.length > 0) ||
			liveWorkflowsVisible ||
			(Boolean(this.detailId) && (this.detailMode === "tasks" || this.detailMode === "task_detail") && snapshot.tasks.length > 0);
		if (needsLoop && !this.disposed && !this.timer) {
			const selectedWf = liveWorkflowsVisible
				? workflows[resolveWfCursor(workflows, this.wfState)]
				: undefined;
			const flowing =
				liveWorkflowsVisible &&
				cfg?.motion !== "off" &&
				!this.tasksDetailOpen &&
				!this.showHelp &&
				(this.wfState.overview
					? workflows.some((w) => w.live && w.status === "running" && w.nodes.some((n) => n.state === "running" && n.gateQueuePos === undefined && !n.poolQueued))
					: Boolean(selectedWf?.live && selectedWf.nodes.some((n) => n.state === "running" && n.gateQueuePos === undefined && !n.poolQueued)));
			const delay = visibleMainAnimation
				? ANIM_FRAME_MS
				: flowing
					? ANIM_FRAME_MS * 2
					: 250;
			this.timer = setTimeout(() => {
				this.timer = undefined;
				if (!this.disposed) this.tui.requestRender();
			}, delay);
			this.timer.unref?.();
		}

		return lines;
	}

	handleInput(data: string): void {
		if (this.disposed) return;

		// The overlay exists only when it truly can be drawn: when it cannot, it neither swallows keys nor responds to `h`.
		if (this.showHelp) {
			const visible = this.helpOverlayVisible();
			this.showHelp = false;
			this.tui.requestRender();
			if (visible) return;
		}

		if ((data === "h" || data === "H") && this.helpOverlayVisible()) {
			this.showHelp = true;
			this.tui.requestRender();
			return;
		}

		if (data === "k" || data === "K") {
			this.tasksOpen = !this.tasksOpen;
			this.tasksDetailOpen = false;
			this.tasksDetailScroll = 0;
			this.wfState.overview = false;
			this.wfState.codeMode = false;
			this.wfState.codeScroll = 0;
			if (this.tasksOpen) {
				this.resetDetail();
			}
			this.tui.requestRender();
			return;
		}

		if (data === "p" || data === "P") {
			if (this.tasksOpen && this.tasksTab === "plans" && !this.tasksDetailOpen) {
				this.tasksOpen = false;
			} else {
				this.tasksOpen = true;
				this.tasksTab = "plans";
				this.tasksCursor = 0;
				this.tasksDetailOpen = false;
				this.tasksDetailScroll = 0;
				this.wfState.overview = false;
				this.wfState.codeMode = false;
				this.wfState.codeScroll = 0;
				this.resetDetail();
			}
			this.tui.requestRender();
			return;
		}

		if (data === "w" || data === "W") {
			if (this.tasksOpen && this.tasksTab === "workflows" && !this.tasksDetailOpen && !this.wfState.overview && !this.wfState.codeMode) {
				this.tasksOpen = false;
			} else {
				this.tasksOpen = true;
				this.tasksTab = "workflows";
				this.tasksDetailOpen = false;
				this.tasksDetailScroll = 0;
				this.wfState.overview = false;
				this.wfState.codeMode = false;
				this.wfState.codeScroll = 0;
				this.resetDetail();
			}
			this.tui.requestRender();
			return;
		}

		if (matchesKey(data, "escape") || data === "q" || data === "Q") {
			if (this.tasksOpen) {
				if (this.tasksDetailOpen) {
					if (this.tasksTab === "workflows" && this.wfDetailMode === "task" && !this.wfDetailEnteredViaTask) {
						this.wfDetailMode = "output";
						this.tasksDetailScroll = 0;
						this.tui.requestRender();
						return;
					}
					this.tasksDetailOpen = false;
					this.tasksDetailScroll = 0;
					this.wfDetailMode = "output";
					this.wfDetailExpanded = false;
					this.wfDetailEnteredViaTask = false;
					this.tui.requestRender();
					return;
				}
				// Code view inside Workflows (normal or global overview): Esc returns cleanly to the graph/overview first.
				if (matchesKey(data, "escape") && this.tasksTab === "workflows" && this.wfState.codeMode) {
					this.wfState.codeMode = false;
					this.wfState.codeScroll = 0;
					this.tui.requestRender();
					return;
				}
				// Global running-workflows overview: Esc returns cleanly to the normal Workflows view first.
				if (matchesKey(data, "escape") && this.tasksTab === "workflows" && this.wfState.overview) {
					this.wfState.overview = false;
					this.tui.requestRender();
					return;
				}
				// Graph focus inside the Workflows tab: Esc steps back to the workflow list first.
				if (matchesKey(data, "escape") && this.tasksTab === "workflows" && this.wfState.focus === "graph") {
					this.wfState.focus = "list";
					this.tui.requestRender();
					return;
				}
				if (matchesKey(data, "escape")) {
					this.tasksOpen = false;
					this.tui.requestRender();
					return;
				}
				this.onClose();
				return;
			}
			if (this.detailId) {
				if (this.detailMode === "task_detail") {
					this.detailMode = "tasks";
					this.detailTaskScroll = 0;
				} else if (this.detailMode === "tasks" && !this.detailId.startsWith("pool:")) {
					this.detailMode = "log";
					this.detailTaskCursor = 0;
					this.detailTaskScroll = 0;
				} else {
					this.resetDetail();
				}
				this.tui.requestRender();
				return;
			}
			this.onClose();
			return;
		}

		if (this.tasksOpen) {
			this.handleTasksInput(data);
			return;
		}

		if (this.detailId) {
			this.handleDetailInput(data);
			return;
		}

		const prefs = this.feed.prefs;

		if (matchesKey(data, "left")) {
			if (this.lastLayout && this.lastLayout.totalPages > 1) {
				prefs.page = Math.max(0, prefs.page - 1);
				prefs.scrollY = 0;
				this.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, "right")) {
			if (this.lastLayout && this.lastLayout.totalPages > 1) {
				prefs.page = Math.min(this.lastLayout.totalPages - 1, prefs.page + 1);
				prefs.scrollY = 0;
				this.tui.requestRender();
			}
			return;
		}

		if (matchesKey(data, "up")) {
			if (prefs.timelineMode === "expanded") {
				// The cursor may be out of range after the message list shrinks live: bring it into range first, then position it, so the first ↑ really moves up.
				const maxIdx = Math.max(0, this.filteredMessages().length - 1);
				const cur = Math.min(maxIdx, prefs.timelineCursor);
				prefs.timelineCursor = Math.max(0, cur - 1);
			} else {
				prefs.scrollY = Math.max(0, prefs.scrollY - 1);
			}
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "down")) {
			if (prefs.timelineMode === "expanded") {
				const maxIdx = Math.max(0, this.filteredMessages().length - 1);
				prefs.timelineCursor = Math.min(maxIdx, prefs.timelineCursor + 1);
			} else if (this.lastLayout) {
				prefs.scrollY = Math.min(this.lastLayout.maxScrollY, prefs.scrollY + 1);
			}
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "pageUp")) {
			if (prefs.timelineMode === "expanded") {
				// In the expanded timeline the position is located by `timelineCursor` (layout clamps the scroll offset to 0 when expanded), so paging must move the cursor.
				const maxIdx = Math.max(0, this.filteredMessages().length - 1);
				const step = Math.max(3, Math.floor(((this.lastLayout?.timelineRect?.h ?? 10) - 1) / 2));
				// Bring into range before subtracting the step: when the list shortening pushes the cursor out of range, the first PgUp must really go up rather than stay on the last entry.
				const cur = Math.min(maxIdx, prefs.timelineCursor);
				prefs.timelineCursor = Math.max(0, cur - step);
			} else {
				const step = Math.max(3, Math.floor((this.lastLayout?.deptArea.h ?? 10) / 2));
				prefs.scrollY = Math.max(0, prefs.scrollY - step);
			}
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "pageDown")) {
			if (prefs.timelineMode === "expanded") {
				const maxIdx = Math.max(0, this.filteredMessages().length - 1);
				const step = Math.max(3, Math.floor(((this.lastLayout?.timelineRect?.h ?? 10) - 1) / 2));
				prefs.timelineCursor = Math.max(0, Math.min(maxIdx, prefs.timelineCursor + step));
			} else {
				const step = Math.max(3, Math.floor((this.lastLayout?.deptArea.h ?? 10) / 2));
				prefs.scrollY = Math.min(this.lastLayout?.maxScrollY ?? 0, prefs.scrollY + step);
			}
			this.tui.requestRender();
			return;
		}

		if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
			const order = this.lastLayout?.focusOrder ?? ["boss"];
			if (order.length > 0) {
				const reverse = matchesKey(data, "shift+tab");
				const idx = prefs.selectedId ? order.indexOf(prefs.selectedId) : -1;
				if (idx === -1) {
					prefs.selectedId = reverse ? order[order.length - 1] : order[0];
				} else {
					const nextIdx = reverse ? idx - 1 : idx + 1;
					// A full cycle returns to "no selection" so the highlight can be cleared.
					prefs.selectedId = nextIdx < 0 || nextIdx >= order.length ? undefined : order[nextIdx];
				}
				this.tui.requestRender();
			}
			return;
		}

		if (matchesKey(data, "enter") || matchesKey(data, "return")) {
			const targetId = prefs.selectedId ?? "boss";
			this.detailId = targetId;
			this.detailScroll = 0;
			this.detailMode = targetId.startsWith("pool:") ? "tasks" : "log";
			this.detailTaskCursor = 0;
			this.detailTaskScroll = 0;
			this.detailExpanded = false;
			this.tui.requestRender();
			return;
		}

		if (data === "t" || data === "T") {
			prefs.timelineMode = nextTimelineMode(prefs.timelineMode);
			prefs.timelineCursor = 0;
			this.tui.requestRender();
			return;
		}

		if (data === "f" || data === "F") {
			prefs.filter = nextFilter(prefs.filter);
			prefs.timelineCursor = 0;
			this.tui.requestRender();
			return;
		}

		if (data === "r" || data === "R") {
			const list = this.filteredMessages().slice().reverse();
			if (prefs.timelineMode === "expanded") {
				// Bring the out-of-range cursor into range exactly as the render highlight does, otherwise `list[cursor]` is undefined and replay silently fails.
				prefs.timelineCursor = Math.max(0, Math.min(prefs.timelineCursor, Math.max(0, list.length - 1)));
			}
			const target = prefs.timelineMode === "expanded" ? list[prefs.timelineCursor] : list[0];
			if (target) {
				const now = Date.now();
				const pathLen = this.lastLayout ? (routeMessage(this.lastLayout, target.from, target.to)?.points.length ?? 40) : 40;
				this.animator.replay(target, now, pathLen);
				this.feed.triggerBubble(target, now);
				this.tui.requestRender();
			}
			return;
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.disposed || !this.lastLayout) return undefined;
		if (event.type === "wheel") {
			const delta = event.wheelDelta ?? 0;
			if (delta !== 0) {
				if (this.tasksOpen) {
					if (this.tasksDetailOpen) {
						const bottomAnchored = this.tasksTab === "workflows" && this.wfDetailMode === "output";
						this.tasksDetailScroll = Math.max(0, this.tasksDetailScroll + (bottomAnchored ? -delta : delta));
					} else if (this.tasksTab === "workflows") {
						if (this.wfState.codeMode) {
							const maxScroll = this.wfOut.geometry?.codeMaxScroll ?? 0;
							this.wfState.codeScroll = Math.max(0, Math.min(maxScroll, (this.wfState.codeScroll ?? 0) + delta * 3));
						} else if (this.wfState.overview) {
							const geo = this.wfOut.geometry;
							const nodes = geo?.overviewNodes ?? [];
							const next = overviewNavigate(nodes, geo?.overviewSelected, delta > 0 ? "down" : "up");
							if (next) {
								this.wfState.cursor = next.wfIndex;
								this.wfState.wfId = next.wfId;
								this.wfState.nodeId = next.nodeId;
							}
						} else {
							const workflows = this.lastSnapshot?.workflows ?? [];
							const prevIdx = resolveWfCursor(workflows, this.wfState);
							const maxIdx = Math.max(0, workflows.length - 1);
							const next = Math.max(0, Math.min(maxIdx, prevIdx + (delta > 0 ? 1 : -1)));
							if (next !== prevIdx) this.wfState.nodeId = undefined;
							selectWfCursor(workflows, this.wfState, next);
						}
					} else {
						const maxIdx = Math.max(0, this.currentTasksCount() - 1);
						this.tasksCursor = Math.max(0, Math.min(maxIdx, this.tasksCursor + (delta > 0 ? 1 : -1)));
					}
				} else if (this.detailId) {
					if (this.detailMode === "task_detail") {
						this.detailTaskScroll = Math.max(0, this.detailTaskScroll + delta);
					} else if (this.detailMode === "tasks") {
						const maxIdx = Math.max(0, this.currentRoleTasksCount() - 1);
						this.detailTaskCursor = Math.max(0, Math.min(maxIdx, this.detailTaskCursor + (delta > 0 ? 1 : -1)));
					} else {
						this.detailScroll = Math.max(0, this.detailScroll - delta);
					}
				} else {
					this.feed.prefs.scrollY = Math.max(0, Math.min(this.lastLayout.maxScrollY, this.feed.prefs.scrollY + delta));
				}
				this.tui.requestRender();
				return { handled: true };
			}
		}
		if (event.type === "click" && event.button === "left") {
			if (this.showHelp && this.helpOverlayVisible()) {
				this.showHelp = false;
				this.tui.requestRender();
				return { handled: true };
			}
			if (this.tasksOpen) {
				// The task dialog owns `deptArea`: clicks inside the dialog are always swallowed and never reach the cards below, avoiding accidental `detailId` writes;
				// clicks outside it (top/bottom bar) count as closing the dialog and likewise do not pass through.
				const area = this.lastLayout.deptArea;
				const inPane = event.x >= area.x && event.x < area.x + area.w && event.y >= area.y && event.y < area.y + area.h;
				if (!inPane) {
					this.tasksOpen = false;
					this.tasksDetailOpen = false;
					this.tasksDetailScroll = 0;
					this.wfState.overview = false;
					this.wfState.codeMode = false;
					this.wfState.codeScroll = 0;
				} else if (this.tasksTab === "workflows") {
					this.handleWorkflowsClick(event);
				}
				this.tui.requestRender();
				return { handled: true };
			}
			if (this.detailId) {
				// The role detail pane likewise owns `deptArea`: clicks inside it must never hit hidden member cards underneath;
				// clicks outside `deptArea` step back one detail level without piercing through.
				const area = this.lastLayout.deptArea;
				const inPane = event.x >= area.x && event.x < area.x + area.w && event.y >= area.y && event.y < area.y + area.h;
				if (!inPane) {
					if (this.detailMode === "task_detail") {
						this.detailMode = "tasks";
						this.detailTaskScroll = 0;
					} else if (this.detailMode === "tasks" && !this.detailId.startsWith("pool:")) {
						this.detailMode = "log";
						this.detailTaskCursor = 0;
						this.detailTaskScroll = 0;
					} else {
						this.resetDetail();
					}
					this.tui.requestRender();
				}
				return { handled: true };
			}
			const hit = hitTestCard(this.lastLayout, event.x, event.y);
			if (hit) {
				this.feed.prefs.selectedId = hit;
				if ((event.clickCount ?? 1) >= 2) {
					this.detailId = hit;
					this.detailScroll = 0;
					this.detailMode = hit.startsWith("pool:") ? "tasks" : "log";
					this.detailTaskCursor = 0;
					this.detailTaskScroll = 0;
					this.detailExpanded = false;
				}
				this.tui.requestRender();
				return { handled: true };
			}
		}
		return undefined;
	}

	private currentRoleTasksCount(): number {
		if (!this.lastSnapshot || !this.detailId) return 0;
		return roleTasksOf(this.lastSnapshot, this.detailId).length;
	}

	private resolveSelectedTasksPaneItem(
		snapshot: ViewSnapshot,
		lang: OrdonLanguage,
	): { taskId: string; deliverablePath?: string; deliverableVersion?: number; reportPath?: string } | undefined {
		if (this.tasksTab === "inflight") {
			const rows = buildInflightTaskTreeRows(snapshot, lang);
			if (rows.length === 0) return undefined;
			const row = rows[Math.max(0, Math.min(this.tasksCursor, rows.length - 1))];
			return row?.inflight ?? row?.history;
		}
		if (this.tasksTab === "plans") {
			const items = planItemsOf(snapshot, lang);
			if (items.length === 0) return undefined;
			return items[Math.max(0, Math.min(this.tasksCursor, items.length - 1))];
		}
		if (this.tasksTab === "history") {
			const rows = buildHistoryTaskTreeRows(snapshot, lang);
			if (rows.length === 0) return undefined;
			const row = rows[Math.max(0, Math.min(this.tasksCursor, rows.length - 1))];
			return row?.inflight ?? row?.history;
		}
		if (this.tasksTab === "workflows") {
			const taskId = workflowSelectedTaskId(snapshot.workflows ?? [], this.wfState);
			if (!taskId) return undefined;
			return snapshot.tasks.find((t) => t.taskId === taskId) ?? findTaskHistoryById(snapshot.taskHistory, taskId);
		}
		return undefined;
	}

	private handleDetailInput(data: string): void {
		const pageStep = Math.max(8, Math.floor((this.lastLayout?.deptArea.h ?? 20) / 2));
		if (this.detailMode === "task_detail") {
			if (matchesKey(data, "up")) {
				this.detailTaskScroll = Math.max(0, this.detailTaskScroll - 1);
				this.tui.requestRender();
			} else if (matchesKey(data, "down")) {
				this.detailTaskScroll += 1;
				this.tui.requestRender();
			} else if (matchesKey(data, "pageUp")) {
				this.detailTaskScroll = Math.max(0, this.detailTaskScroll - pageStep);
				this.tui.requestRender();
			} else if (matchesKey(data, "pageDown")) {
				this.detailTaskScroll += pageStep;
				this.tui.requestRender();
			} else if (matchesKey(data, "home") || data === "g") {
				this.detailTaskScroll = 0;
				this.tui.requestRender();
			} else if (matchesKey(data, "end") || data === "G") {
				this.detailTaskScroll = this.scrollLimits.detailTask;
				this.tui.requestRender();
			} else if (matchesKey(data, "enter") || matchesKey(data, "return")) {
				this.detailMode = "tasks";
				this.detailTaskScroll = 0;
				this.tui.requestRender();
			} else if ((data === "t" || data === "T") && !this.detailId?.startsWith("pool:")) {
				this.detailMode = "log";
				this.detailTaskScroll = 0;
				this.tui.requestRender();
			}
			return;
		}

		if (this.detailMode === "tasks") {
			if ((data === "t" || data === "T") && !this.detailId?.startsWith("pool:")) {
				this.detailMode = "log";
				this.detailTaskScroll = 0;
				this.tui.requestRender();
				return;
			}
			const count = this.currentRoleTasksCount();
			const maxIdx = Math.max(0, count - 1);
			this.detailTaskCursor = Math.min(this.detailTaskCursor, maxIdx);
			if (matchesKey(data, "up")) {
				this.detailTaskCursor = Math.max(0, this.detailTaskCursor - 1);
				this.tui.requestRender();
			} else if (matchesKey(data, "down")) {
				this.detailTaskCursor = Math.min(maxIdx, this.detailTaskCursor + 1);
				this.tui.requestRender();
			} else if (matchesKey(data, "pageUp")) {
				this.detailTaskCursor = Math.max(0, this.detailTaskCursor - 5);
				this.tui.requestRender();
			} else if (matchesKey(data, "pageDown")) {
				this.detailTaskCursor = Math.min(maxIdx, this.detailTaskCursor + 5);
				this.tui.requestRender();
			} else if (matchesKey(data, "home") || data === "g") {
				this.detailTaskCursor = 0;
				this.tui.requestRender();
			} else if (matchesKey(data, "end") || data === "G") {
				this.detailTaskCursor = maxIdx;
				this.tui.requestRender();
			} else if ((matchesKey(data, "enter") || matchesKey(data, "return")) && count > 0) {
				this.detailMode = "task_detail";
				this.detailTaskScroll = 0;
				this.tui.requestRender();
			}
			return;
		}

		if (data === "t" || data === "T") {
			this.detailMode = "tasks";
			this.detailTaskCursor = 0;
			this.detailTaskScroll = 0;
			this.tui.requestRender();
		} else if (matchesKey(data, "up")) {
			this.detailScroll += 1;
			this.tui.requestRender();
		} else if (matchesKey(data, "down")) {
			this.detailScroll = Math.max(0, this.detailScroll - 1);
			this.tui.requestRender();
		} else if (matchesKey(data, "pageUp")) {
			this.detailScroll += pageStep;
			this.tui.requestRender();
		} else if (matchesKey(data, "pageDown")) {
			this.detailScroll = Math.max(0, this.detailScroll - pageStep);
			this.tui.requestRender();
		} else if (matchesKey(data, "home") || data === "g") {
			this.jumpToTopPending = true;
			this.detailScroll = Number.MAX_SAFE_INTEGER;
			this.tui.requestRender();
		} else if (matchesKey(data, "end") || data === "G") {
			this.historyTier = 0;
			this.jumpToTopPending = false;
			this.lastScrollAnchor = undefined;
			this.detailScroll = 0;
			this.tui.requestRender();
		} else if (data === "e" || data === "E") {
			this.detailExpanded = !this.detailExpanded;
			this.tui.requestRender();
		}
	}

	/** Whether the help overlay can really be drawn under the current layout (same check as the render side). */
	private helpOverlayVisible(): boolean {
		if (!this.lastLayout) return false;
		return (
			helpOverlayGeometry(
				this.lastLayout,
				Boolean(this.bridge.getViewConfig()?.ascii),
				this.bridge.getViewConfig()?.language ?? "en",
			) !== undefined
		);
	}

	private currentTasksCount(): number {
		if (!this.lastSnapshot) return 0;
		if (this.tasksTab === "inflight") return buildInflightTaskTreeRows(this.lastSnapshot).length;
		if (this.tasksTab === "waiting") return buildWaitingTreeRows(this.lastSnapshot).length;
		if (this.tasksTab === "plans") {
			return planItemsOf(this.lastSnapshot, this.bridge.getViewConfig()?.language ?? "en").length;
		}
		if (this.tasksTab === "workflows") return (this.lastSnapshot.workflows ?? []).length;
		return buildHistoryTaskTreeRows(this.lastSnapshot).length;
	}

	private handleTasksInput(data: string): void {
		// After the list is cleared live, render no longer draws the detail view (it only draws when listLen>0): clear the stale detail state first,
		// so this key press keeps going down the list/tab path instead of being intercepted by an invisible detail dialog.
		if (this.tasksDetailOpen && this.currentTasksCount() === 0) {
			this.tasksDetailOpen = false;
			this.tasksDetailScroll = 0;
			this.tui.requestRender();
		}
		if (this.tasksDetailOpen) {
			if (this.tasksTab === "workflows") {
				const sel = workflowSelectedNode(this.lastSnapshot?.workflows ?? [], this.wfState);
				const canToggleTask = sel?.node.kind === "agent";
				const pageStep = Math.max(8, Math.floor((this.lastLayout?.deptArea.h ?? 20) / 2));
				if (this.wfDetailMode === "output") {
					if ((data === "t" || data === "T") && canToggleTask) {
						this.wfDetailMode = "task";
						this.tasksDetailScroll = 0;
						this.tui.requestRender();
					} else if ((data === "e" || data === "E") && sel?.node.kind === "agent") {
						this.wfDetailExpanded = !this.wfDetailExpanded;
						this.tui.requestRender();
					} else if (matchesKey(data, "up")) {
						this.tasksDetailScroll += 1;
						this.tui.requestRender();
					} else if (matchesKey(data, "down")) {
						this.tasksDetailScroll = Math.max(0, this.tasksDetailScroll - 1);
						this.tui.requestRender();
					} else if (matchesKey(data, "pageUp")) {
						this.tasksDetailScroll += pageStep;
						this.tui.requestRender();
					} else if (matchesKey(data, "pageDown")) {
						this.tasksDetailScroll = Math.max(0, this.tasksDetailScroll - pageStep);
						this.tui.requestRender();
					} else if (matchesKey(data, "home") || data === "g") {
						this.jumpToTopPending = true;
						this.tasksDetailScroll = Number.MAX_SAFE_INTEGER;
						this.tui.requestRender();
					} else if (matchesKey(data, "end") || data === "G") {
						this.historyTier = 0;
						this.jumpToTopPending = false;
						this.lastScrollAnchor = undefined;
						this.tasksDetailScroll = 0;
						this.tui.requestRender();
					}
					return;
				}
				// Workflows node task mode (`wfDetailMode === "task"`): top-anchored scroll + `t` toggles back to output.
				if (data === "t" || data === "T") {
					this.wfDetailMode = "output";
					this.wfDetailEnteredViaTask = false;
					this.tasksDetailScroll = 0;
					this.tui.requestRender();
					return;
				}
			}
			if (matchesKey(data, "up")) {
				this.tasksDetailScroll = Math.max(0, this.tasksDetailScroll - 1);
				this.tui.requestRender();
			} else if (matchesKey(data, "down")) {
				this.tasksDetailScroll += 1;
				this.tui.requestRender();
			} else if (matchesKey(data, "pageUp")) {
				this.tasksDetailScroll = Math.max(0, this.tasksDetailScroll - 6);
				this.tui.requestRender();
			} else if (matchesKey(data, "pageDown")) {
				this.tasksDetailScroll += 6;
				this.tui.requestRender();
			} else if (matchesKey(data, "home") || data === "g") {
				this.tasksDetailScroll = 0;
				this.tui.requestRender();
			} else if (matchesKey(data, "end") || data === "G") {
				this.tasksDetailScroll = this.scrollLimits.tasksDetail;
				this.tui.requestRender();
			} else if (matchesKey(data, "enter") || matchesKey(data, "return")) {
				this.tasksDetailOpen = false;
				this.tasksDetailScroll = 0;
				this.wfDetailMode = "output";
				this.wfDetailExpanded = false;
				this.wfDetailEnteredViaTask = false;
				this.tui.requestRender();
			}
			return;
		}

		if (this.tasksTab === "workflows" && this.handleWorkflowsInput(data)) return;

		const tabOrder: TasksTab[] = ["inflight", "waiting", "plans", "history", "workflows"];
		if (matchesKey(data, "tab") || matchesKey(data, "right")) {
			const idx = tabOrder.indexOf(this.tasksTab);
			this.tasksTab = tabOrder[(idx + 1) % tabOrder.length]!;
			this.tasksCursor = 0;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "shift+tab") || matchesKey(data, "left")) {
			const idx = tabOrder.indexOf(this.tasksTab);
			this.tasksTab = tabOrder[(idx - 1 + tabOrder.length) % tabOrder.length]!;
			this.tasksCursor = 0;
			this.tui.requestRender();
			return;
		}
		if (data === "1") {
			this.tasksTab = "inflight";
			this.tasksCursor = 0;
			this.tui.requestRender();
			return;
		}
		if (data === "2") {
			this.tasksTab = "waiting";
			this.tasksCursor = 0;
			this.tui.requestRender();
			return;
		}
		if (data === "3") {
			this.tasksTab = "plans";
			this.tasksCursor = 0;
			this.tui.requestRender();
			return;
		}
		if (data === "4") {
			this.tasksTab = "history";
			this.tasksCursor = 0;
			this.tui.requestRender();
			return;
		}
		if (data === "5") {
			this.tasksTab = "workflows";
			this.tasksCursor = 0;
			this.tui.requestRender();
			return;
		}
		const count = this.currentTasksCount();
		const maxIdx = Math.max(0, count - 1);
		// The cursor may go out of range after the list shrinks live: converge to the last visible row first so ↑/PageUp start from the current highlight without an extra key press.
		this.tasksCursor = Math.min(this.tasksCursor, maxIdx);
		if (matchesKey(data, "up")) {
			this.tasksCursor = Math.max(0, this.tasksCursor - 1);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "down")) {
			this.tasksCursor = Math.min(maxIdx, this.tasksCursor + 1);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "pageUp")) {
			this.tasksCursor = Math.max(0, this.tasksCursor - 6);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "pageDown")) {
			this.tasksCursor = Math.min(maxIdx, this.tasksCursor + 6);
			this.tui.requestRender();
			return;
		}
		if ((matchesKey(data, "enter") || matchesKey(data, "return")) && count > 0) {
			this.tasksDetailOpen = true;
			this.tasksDetailScroll = 0;
			this.tui.requestRender();
		}
	}

	/**
	 * Workflows tab keys (list/graph focus). Returns false for keys that should fall through to the generic
	 * tab handling (Tab, digits, and ←/→ while the list has focus).
	 */
	private handleWorkflowsInput(data: string): boolean {
		const workflows = this.lastSnapshot?.workflows ?? [];
		const st = this.wfState;
		const maxIdx = Math.max(0, workflows.length - 1);
		resolveWfCursor(workflows, st);
		const wf = workflows[st.cursor];
		if (data === "c" || data === "C") {
			if (st.overview && !st.codeMode) {
				const cur = this.wfOut.geometry?.overviewSelected ?? this.wfOut.geometry?.overviewNodes?.[0];
				if (!cur) return true;
				st.cursor = cur.wfIndex;
				st.wfId = cur.wfId;
				st.nodeId = cur.nodeId;
			}
			if (workflows.length > 0) {
				st.codeMode = !st.codeMode;
				st.codeScroll = 0;
				if (st.codeMode && !st.overview) st.focus = "graph";
				this.tui.requestRender();
			}
			return true;
		}
		if (data === "a" || data === "A") {
			st.codeMode = false;
			st.codeScroll = 0;
			st.overview = !st.overview;
			this.tui.requestRender();
			return true;
		}
		if (st.codeMode) {
			const maxScroll = this.wfOut.geometry?.codeMaxScroll ?? 0;
			const vpH = this.wfOut.geometry?.viewport?.h ?? Math.max(8, (this.lastLayout?.deptArea.h ?? 24) - 6);
			const pageStep = Math.max(4, Math.floor(vpH / 2));
			if (!st.overview && st.focus === "list") {
				if (matchesKey(data, "up")) {
					const next = Math.max(0, st.cursor - 1);
					if (next !== st.cursor) {
						selectWfCursor(workflows, st, next);
						st.nodeId = undefined;
						st.codeScroll = 0;
					}
					this.tui.requestRender();
					return true;
				}
				if (matchesKey(data, "down")) {
					const next = Math.min(maxIdx, st.cursor + 1);
					if (next !== st.cursor) {
						selectWfCursor(workflows, st, next);
						st.nodeId = undefined;
						st.codeScroll = 0;
					}
					this.tui.requestRender();
					return true;
				}
				if (matchesKey(data, "enter") || matchesKey(data, "return") || matchesKey(data, "right")) {
					st.focus = "graph";
					this.tui.requestRender();
					return true;
				}
			}
			if (matchesKey(data, "up")) {
				st.codeScroll = Math.max(0, (st.codeScroll ?? 0) - 1);
			} else if (matchesKey(data, "down")) {
				st.codeScroll = Math.min(maxScroll, (st.codeScroll ?? 0) + 1);
			} else if (matchesKey(data, "pageUp")) {
				st.codeScroll = Math.max(0, (st.codeScroll ?? 0) - pageStep);
			} else if (matchesKey(data, "pageDown")) {
				st.codeScroll = Math.min(maxScroll, (st.codeScroll ?? 0) + pageStep);
			} else if (matchesKey(data, "home") || data === "g") {
				st.codeScroll = 0;
			} else if (matchesKey(data, "end") || data === "G") {
				st.codeScroll = maxScroll;
			} else if (!st.overview && st.focus === "graph" && matchesKey(data, "left")) {
				st.focus = "list";
			} else {
				return st.overview ? true : false;
			}
			this.tui.requestRender();
			return true;
		}
		if (data === "z" || data === "Z") {
			const current = this.wfOut.geometry?.density ?? st.density ?? "card";
			st.density = current === "card" ? "pill" : "card";
			this.tui.requestRender();
			return true;
		}
		if (st.overview) {
			const geo = this.wfOut.geometry;
			const nodes = geo?.overviewNodes ?? [];
			const current =
				geo?.overviewSelected ??
				nodes.find((n) => n.wfIndex === st.cursor && n.nodeId === st.nodeId) ??
				nodes[0];
			const dir = matchesKey(data, "left")
				? "left"
				: matchesKey(data, "right")
					? "right"
					: matchesKey(data, "up")
						? "up"
						: matchesKey(data, "down")
							? "down"
							: undefined;
			if (dir) {
				const next = overviewNavigate(nodes, current, dir);
				if (next) {
					st.cursor = next.wfIndex;
					st.wfId = next.wfId;
					st.nodeId = next.nodeId;
				}
				this.tui.requestRender();
				return true;
			}
			if (matchesKey(data, "home") || data === "g") {
				const first = nodes[0];
				if (first) {
					st.cursor = first.wfIndex;
					st.wfId = first.wfId;
					st.nodeId = first.nodeId;
				}
				this.tui.requestRender();
				return true;
			}
			if (matchesKey(data, "end") || data === "G") {
				const last = nodes[nodes.length - 1];
				if (last) {
					st.cursor = last.wfIndex;
					st.wfId = last.wfId;
					st.nodeId = last.nodeId;
				}
				this.tui.requestRender();
				return true;
			}
			// Only open detail when a visible running workflow node is selected in the Global Overview;
			// when `nodes.length === 0` (empty state), Enter/t must be a no-op instead of opening a hidden archived/settled workflow.
			if ((matchesKey(data, "enter") || matchesKey(data, "return")) && current) {
				st.cursor = current.wfIndex;
				st.wfId = current.wfId;
				st.nodeId = current.nodeId;
				this.tasksDetailOpen = true;
				this.wfDetailMode = "output";
				this.wfDetailExpanded = false;
				this.wfDetailEnteredViaTask = false;
				this.tasksDetailScroll = 0;
				this.tui.requestRender();
				return true;
			}
			if ((data === "t" || data === "T") && current) {
				st.cursor = current.wfIndex;
				st.wfId = current.wfId;
				st.nodeId = current.nodeId;
				const sel = workflowSelectedNode(workflows, st);
				if (sel?.node.kind === "agent") {
					this.tasksDetailOpen = true;
					this.wfDetailMode = "task";
					this.wfDetailEnteredViaTask = true;
					this.tasksDetailScroll = 0;
					this.tui.requestRender();
				}
				return true;
			}
			// Absorb other tab/list keys while in global overview so ←→/Tab never accidentally leave overview.
			return true;
		}
		if (st.focus === "list") {
			let next = st.cursor;
			if (matchesKey(data, "up")) next = st.cursor - 1;
			else if (matchesKey(data, "down")) next = st.cursor + 1;
			else if (matchesKey(data, "pageUp")) next = st.cursor - 5;
			else if (matchesKey(data, "pageDown")) next = st.cursor + 5;
			else if (matchesKey(data, "home") || data === "g") next = 0;
			else if (matchesKey(data, "end") || data === "G") next = maxIdx;
			else if ((matchesKey(data, "enter") || matchesKey(data, "return")) && wf) {
				st.focus = "graph";
				st.nodeId = defaultWfNode(wf);
				this.tui.requestRender();
				return true;
			} else return false;
			next = Math.max(0, Math.min(maxIdx, next));
			if (next !== st.cursor) {
				selectWfCursor(workflows, st, next);
				st.nodeId = undefined;
			}
			this.tui.requestRender();
			return true;
		}
		if (!wf) {
			st.focus = "list";
			return false;
		}
		const dir = matchesKey(data, "left")
			? "left"
			: matchesKey(data, "right")
				? "right"
				: matchesKey(data, "up")
					? "up"
					: matchesKey(data, "down")
						? "down"
						: undefined;
		if (dir) {
			const layout = this.wfOut.geometry?.layout ?? layoutWorkflowGraph(wf, this.wfOut.geometry?.density ?? st.density ?? "card");
			const current = st.nodeId && wf.nodes.some((n) => n.id === st.nodeId) ? st.nodeId : defaultWfNode(wf);
			st.nodeId = wfNavigate(layout, current, dir) ?? current;
			this.tui.requestRender();
			return true;
		}
		if (matchesKey(data, "enter") || matchesKey(data, "return")) {
			this.tasksDetailOpen = true;
			this.wfDetailMode = "output";
			this.wfDetailExpanded = false;
			this.wfDetailEnteredViaTask = false;
			this.tasksDetailScroll = 0;
			this.tui.requestRender();
			return true;
		}
		if (data === "t" || data === "T") {
			const sel = workflowSelectedNode(workflows, st);
			if (sel?.node.kind === "agent") {
				this.tasksDetailOpen = true;
				this.wfDetailMode = "task";
				this.wfDetailEnteredViaTask = true;
				this.tasksDetailScroll = 0;
				this.tui.requestRender();
				return true;
			}
		}
		return false;
	}

	/** Mouse inside the Workflows tab: click a list row to select it, a node to focus it; double-click opens its output. */
	private handleWorkflowsClick(event: TuiMouseEvent): void {
		const geo = this.wfOut.geometry;
		if (!geo || this.tasksDetailOpen) return;
		if (this.wfState.overview) {
			const vp = geo.viewport;
			const nodes = geo.overviewNodes;
			if (!vp || !nodes?.length) return;
			if (event.x < vp.x || event.x >= vp.x + vp.w || event.y < vp.y || event.y >= vp.y + vp.h) return;
			const gx = event.x - vp.x + geo.offset.x;
			const gy = event.y - vp.y + geo.offset.y;
			for (const box of nodes) {
				if (gx >= box.x && gx < box.x + box.w && gy >= box.y && gy < box.y + box.h) {
					this.wfState.cursor = box.wfIndex;
					this.wfState.wfId = box.wfId;
					this.wfState.nodeId = box.nodeId;
					if ((event.clickCount ?? 1) >= 2) {
						this.tasksDetailOpen = true;
						this.wfDetailMode = "output";
						this.wfDetailExpanded = false;
						this.wfDetailEnteredViaTask = false;
						this.tasksDetailScroll = 0;
					}
					return;
				}
			}
			return;
		}
		const row = geo.listRows.find((r) => r.y === event.y && event.x >= r.x && event.x < r.x + r.w);
		if (row) {
			const workflows = this.lastSnapshot?.workflows ?? [];
			if (row.index !== this.wfState.cursor) {
				this.wfState.nodeId = undefined;
				this.wfState.codeScroll = 0;
			}
			selectWfCursor(workflows, this.wfState, row.index);
			this.wfState.focus = "list";
			return;
		}
		const vp = geo.viewport;
		if (!vp || !geo.layout) return;
		if (event.x < vp.x || event.x >= vp.x + vp.w || event.y < vp.y || event.y >= vp.y + vp.h) return;
		const gx = event.x - vp.x + geo.offset.x;
		const gy = event.y - vp.y + geo.offset.y;
		for (const box of geo.layout.boxes.values()) {
			if (gx >= box.x && gx < box.x + box.w && gy >= box.y && gy < box.y + box.h) {
				this.wfState.focus = "graph";
				this.wfState.nodeId = box.id;
				if ((event.clickCount ?? 1) >= 2) {
					this.tasksDetailOpen = true;
					this.wfDetailMode = "output";
					this.wfDetailExpanded = false;
					this.wfDetailEnteredViaTask = false;
					this.tasksDetailScroll = 0;
				}
				return;
			}
		}
	}

	private filteredMessages(): ViewMessage[] {
		const all = this.lastSnapshot?.messages ?? this.feed.allMessages();
		const relatedIds = resolveSelectedRelatedIds(this.feed.prefs.selectedId, this.lastSnapshot?.departments);
		return filterMessages(all, this.feed.prefs.filter, this.feed.prefs.selectedId, relatedIds);
	}
}

function nextTimelineMode(mode: TimelineMode): TimelineMode {
	if (mode === "compact") return "expanded";
	if (mode === "expanded") return "hidden";
	return "compact";
}

function hitTestCard(layout: ViewLayout, col: number, row: number): string | undefined {
	const inRect = (r: { x: number; y: number; w: number; h: number }) =>
		col >= r.x && col < r.x + r.w && row >= r.y && row < r.y + r.h;
	if (inRect(layout.bossCard)) return "boss";
	const cardsTop = layout.mode === "list" ? layout.deptArea.y : layout.deptArea.y + 1;
	const cardsBottom = layout.deptArea.y + layout.deptArea.h;
	if (row < cardsTop || row >= cardsBottom) return undefined;
	for (const card of layout.cards) {
		if (!card.isVacancy && inRect(card.rect)) return card.id;
	}
	return undefined;
}

export function emptyScreen(width: number, height: number, message: string): string[] {
	const w = Math.max(1, Math.floor(width));
	const h = Math.max(1, Math.floor(height));
	const out = new Array<string>(h).fill(" ".repeat(w));
	const mid = Math.floor(h / 2);
	// Center by terminal display columns, not UTF-16 length: CJK and emoji occupy two columns per code point.
	const clean = clipDisplay(sanitizeCellText(message).replace(/\r?\n/g, " "), w);
	const pad = Math.max(0, Math.floor((w - visibleWidth(clean)) / 2));
	out[mid] = " ".repeat(pad) + clean;
	return out;
}
