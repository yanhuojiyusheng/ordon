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
import type { ViewConfig } from "../view/types.js";
import { buildCostSnapshot, COST_TABS, nextSortKey, sortCostAgents, turnRecordKey } from "./model.js";
import { bi, renderCostView } from "./render.js";
import type { CostAgentRow, CostSnapshot, CostSnapshotInput, CostTab, CostViewState } from "./types.js";

const LIVE_THROTTLE_MS = 250;
const ERROR_RETRY_INITIAL_MS = 500; // 读盘失败后的首次自动重试间隔
const ERROR_RETRY_MAX_MS = 2000; // 持续故障时的重试间隔上限（限频，避免空转读盘）

export interface CostHostBridge {
	getCtx(): ExtensionContext | undefined;
	getSnapshotInput(): CostSnapshotInput;
	getViewConfig(): ViewConfig | undefined;
	/** 当前界面语言（每帧即时读取，热切换即可生效）；缺省按 `en` 渲染。 */
	getLanguage?(): StewardLanguage;
	subscribe?(onChange: () => void): () => void;
}

/**
 * `/steward cost` 全屏可视化成本分析窗口控制器。
 *
 * 复用 `StewardViewController` 的 overlay + `registerDialogGuard` 生命周期约定：
 * - 非交互终端返回 `false` 以便命令处理器回退到纯文本成本摘要；
 * - 弹窗期间 `suspend()` 自动让位，`resume()` 自动恢复。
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

	/** 窗口是否处于打开或挂起待恢复状态。 */
	get isOpen(): boolean {
		return this.active || this.reopenAfterSuspend;
	}

	/** 打开全屏成本窗口；非交互环境静默返回 `false` 以回退文本输出。 */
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

	/** 立即关闭成本窗口并清除挂起恢复标记。 */
	close(): void {
		this.reopenAfterSuspend = false;
		this.pendingTab = undefined;
		this.closeActive?.();
	}

	/** 弹窗前临时收起；最外层 `resume()` 时若原本打开则自动恢复。 */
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
	/** 错误画面自动重试的当前间隔：失败一次翻倍，成功读盘后复位。 */
	private errorRetryDelay = ERROR_RETRY_INITIAL_MS;
	private lastHeight = 24;

	private snapshot: CostSnapshot | undefined;
	private sortedAgents: CostAgentRow[] = [];
	private loadError: unknown;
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
			sortKey: "cost",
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
	 * 读取快照；数据源抛错时返回 `undefined` 并记录可读原因。
	 *
	 * 关键：失败时保持 `dirty` 不清，下一帧（或任何重绘触发）会重新读取——冷启动失败也能出错误行，
	 * 数据修好后自动恢复正常画面；异常不冒到 pi-tui 的定时渲染（宿主 uncaughtException 会退出）。
	 */
	private ensureSnapshot(): CostSnapshot | undefined {
		if (this.snapshot && !this.dirty) return this.snapshot;
		try {
			const next = buildCostSnapshot(this.bridge.getSnapshotInput());
			this.snapshot = next;
			this.sortedAgents = sortCostAgents(next.agents, this.state.sortKey);
			// 列表缩短后，下一次移动和 Enter 都从当前可见行开始。
			this.state.cursor = Math.max(0, Math.min(this.state.cursor, this.currentSelectableCount(next) - 1));
			this.pruneMissingDetail(next);
			this.loadError = undefined;
			this.dirty = false;
			this.lastRefreshAt = Date.now();
			// 读盘已恢复：重试间隔复位，避免下次偶发失败直接跳到上限。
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
	 * 错误画面的限频自动重试：失败一次把间隔翻倍（上限 ERROR_RETRY_MAX_MS）。
	 *
	 * 无按键、无订阅事件时也能在数据修好后自动恢复；复用 `scheduleRefresh` 的定时器句柄，
	 * 已经排着刷新帧时不重复挂，`dispose()` 统一撤销。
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
		return renderCostView(snapshot, this.state, width, height, palette, this.sortedAgents, this.lang);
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
		// 实时更新可能在重绘前移除详情目标，按最新快照决定按键和滚轮的去向。
		this.ensureSnapshot();
		if (this.state.detailKind) return true;
		this.tui.requestRender();
		return false;
	}

	handleInput(data: string): void {
		if (this.disposed) return;

		if (matchesKey(data, "ctrl+c") || data === "q" || data === "Q") {
			this.onClose();
			return;
		}

		if (this.state.showHelp) {
			this.state.showHelp = false;
			this.tui.requestRender();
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

		const tabIdx = ["1", "2", "3", "4", "5", "6"].indexOf(data);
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
	 * 输入侧按最近可见帧给出的上界钳制滚动偏移：合并重绘前连按 PgDn 不会把超出量存进 state，
	 * 随后第一下反向键就能生效；上界由下一次渲染继续钳并刷新（鼠标与按键共用此路径）。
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
		// 快照读失败时列表为空：任何移动都转成一次重绘请求，让数据修好后能立即重试。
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
		if (this.state.tab === "tools" || this.state.tab === "cache") {
			this.scrollPanelBy(delta);
		}
	}

	private openSelectedDetail(): void {
		const snap = this.ensureSnapshot();
		if (!snap) {
			// 数据读失败时当前只剩错误画面，Enter 不应打开详情；请求重绘让错误原因保持可见。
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
