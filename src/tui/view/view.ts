import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	matchesKey,
	type OverlayHandle,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { errorScreenLines, summarizeTuiError } from "../fault.js";
import { MessageAnimator } from "./animator.js";
import type { ViewFeed } from "./feed.js";
import { computeLayout, type ViewLayout } from "./layout.js";
import { filterMessages, nextFilter } from "./messages.js";
import { createPalette, type ViewThemeLike } from "./palette.js";
import { helpOverlayGeometry, planItemsOf, renderViewLines } from "./render.js";
import { routeMessage } from "./route.js";
import { buildViewSnapshot, type SnapshotSource } from "./snapshot.js";
import { buildHistoryTaskTreeRows, buildInflightTaskTreeRows, buildWaitingTreeRows } from "./task-tree.js";
import { fill, pickLang, type StewardLanguage, TXT } from "./text.js";
import type { TasksTab, TimelineMode, ViewConfig, ViewMessage, ViewSnapshot } from "./types.js";

const ANIM_FRAME_MS = 50; // ~20fps（有动画或流式输出时）
const IDLE_THROTTLE_MS = 100; // ~10fps（静止时事件触发刷新上限）
const ERROR_RETRY_INITIAL_MS = 500; // 读盘失败后的首次自动重试间隔
const ERROR_RETRY_MAX_MS = 2000; // 持续故障时的重试间隔上限（限频，避免空转读盘）

export interface ViewHostBridge {
	getCtx(): ExtensionContext | undefined;
	getSource(): SnapshotSource | undefined;
	isInMode(): boolean;
	getBossUsage(): { cost: number; tokens: number; usage?: import("../../team/types.js").MemberUsage };
	getViewConfig(): ViewConfig | undefined;
}

/**
 * 全屏团队可视化控制器。
 *
 * 职责：
 * - 用 `ctx.ui.custom(..., { overlay: true, overlayOptions })` 挂载占满终端的只读全屏层；
 * - 管理弹窗期间的 `suspend()` / `resume()`（弹窗打开前自动收起，结束后恢复）；
 * - 在关闭/重载时干净停表，不留挂起定时器。
 */
export class StewardViewController {
	private openPromise: Promise<void> | undefined;
	private closeActive: (() => void) | undefined;
	private activeComponent: StewardViewComponent | undefined;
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

	/** 视图是否处于打开（或因弹窗临时挂起）状态。 */
	get isOpen(): boolean {
		return this.active || this.reopenAfterSuspend;
	}

	/** 打开全屏视图（已打开时直接复用；可传 initialTab 直接打开任务窗口对应页签）。 */
	open(ctxOverride?: ExtensionContext, initialTab?: TasksTab): boolean {
		const ctx = ctxOverride ?? this.bridge.getCtx();
		if (!ctx || !ctx.hasUI || ctx.mode !== "tui" || typeof ctx.ui.custom !== "function") {
			// 只表达「没打开」；是否提示交给调用方（/steward view 用 notifyReport 保证 print 也有回执）。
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

	/** 立即关闭视图（并清除挂起恢复标记）。 */
	close(): void {
		this.reopenAfterSuspend = false;
		this.closeActive?.();
	}

	/**
	 * 弹窗前自动收起视图：支持嵌套计数，最外层 `resume()` 时若原本开着则自动重开。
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
					const component = new StewardViewComponent(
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

/** 全屏可视化 TUI 组件（单 overlay，行数固定等于终端高度，防闪烁）。 */
export class StewardViewComponent implements Component {
	capturesViewportInput = true;
	private readonly animator: MessageAnimator;
	private readonly unsubUpdate: () => void;
	private readonly unsubMsg: () => void;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private disposed = false;
	private lastRenderAt = 0;
	/** 错误画面自动重试的当前间隔：失败一次翻倍，成功渲染后复位。 */
	private errorRetryDelay = ERROR_RETRY_INITIAL_MS;

	private detailId: string | undefined;
	private detailScroll = 0;
	private showHelp = false;
	private tasksOpen = false;
	private tasksTab: TasksTab = "inflight";
	private tasksCursor = 0;
	private tasksDetailOpen = false;
	private tasksDetailScroll = 0;
	/** 渲染期回写的滚动上限，按键处理后据它把详情滚动钳回区间。 */
	private readonly scrollLimits = { detail: 0, tasksDetail: 0 };
	private lastLayout: ViewLayout | undefined;
	private lastSnapshot: ViewSnapshot | undefined;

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
			const pathLen = this.lastLayout ? (routeMessage(this.lastLayout, msg.from, msg.to)?.points.length ?? 40) : 40;
			this.animator.enqueue(msg, Date.now(), pathLen);
			this.scheduleRender(true);
		});

		this.unsubUpdate = feed.onUpdate(() => {
			if (this.disposed) return;
			this.scheduleRender(false);
		});

		if (replayMessages.length > 0) this.scheduleRender(true);
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		this.unsubMsg();
		this.unsubUpdate();
	}

	openTasksTab(tab: TasksTab): void {
		this.tasksOpen = true;
		this.tasksTab = tab;
		this.tasksCursor = 0;
		this.tasksDetailOpen = false;
		this.tasksDetailScroll = 0;
		this.detailId = undefined;
		this.detailScroll = 0;
		this.tui.requestRender();
	}

	invalidate(): void {}

	/**
	 * 错误画面的限频自动重试：失败一次把间隔翻倍（上限 ERROR_RETRY_MAX_MS），成功渲染时复位。
	 *
	 * 已有定时器在场（动画循环等）时不重复挂：它接下来还会触发一次渲染，届时再评估。
	 * 定时器与 `dispose()` 共用 `timer` 句柄，关闭视图即被清除。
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
		const lang: StewardLanguage = cfg?.language ?? "en";
		// 语言只活在本次渲染调用里，用实例方法注入 feed 的下游播报兜底，避免模块级可变量。
		this.feed.setLanguage(lang);
		this.animator.setMotion(cfg?.motion === "off" ? "off" : "on");

		const source = this.bridge.getSource();
		if (!source) {
			return emptyScreen(width, height, pickLang(lang, TXT.screen.notReady));
		}

		// 团队/交接/用量数据读失败不能冒到 pi-tui 定时渲染（宿主 uncaughtException 会退出），
		// 退化成一行可读错误；下次渲染（数据修好后）会重新读取并自动恢复正常画面。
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
				timelineMode: this.feed.prefs.timelineMode,
				lang,
			});
		} catch (error) {
			this.lastLayout = undefined;
			this.lastSnapshot = undefined;
			// 失败后没有事件可等：挂一个限频重试，数据修好后无需按键即自动恢复正常画面。
			this.scheduleErrorRetry();
			return errorScreenLines(
				width,
				height,
				pickLang(lang, TXT.screen.readFailed),
				fill(lang, TXT.screen.reason, { reason: summarizeTuiError(error, Math.max(20, width - 10), lang) }),
			);
		}
		// 读盘已恢复：错误重试间隔复位，避免下次偶发失败直接跳到上限。
		this.errorRetryDelay = ERROR_RETRY_INITIAL_MS;
		// 回写被边界钳制过的页码与滚动位置。
		this.feed.prefs.page = layout.page;
		this.feed.prefs.scrollY = layout.scrollY;
		this.lastLayout = layout;
		this.lastSnapshot = snapshot;
		// 帮助浮层在当前尺寸下画不出来（w < 28 或 h 太小）时直接收起状态：
		// 否则「按 h 打开后把窗口缩窄」会留下一个看不见却吞下一次按键的浮层。
		const helpVisible = helpOverlayGeometry(layout, ascii, lang) !== undefined;
		if (this.showHelp && !helpVisible) this.showHelp = false;

		const arrows = this.animator.tick(now);
		const palette = createPalette(this.theme, ascii, lang);
		const lines = renderViewLines(snapshot, layout, palette, {
			now,
			selectedId: this.feed.prefs.selectedId,
			detailId: this.detailId,
			detailScroll: this.detailScroll,
			showHelp: this.showHelp,
			tasksOpen: this.tasksOpen,
			tasksTab: this.tasksTab,
			tasksCursor: this.tasksCursor,
			tasksDetailOpen: this.tasksDetailOpen,
			tasksDetailScroll: this.tasksDetailScroll,
			filter: this.feed.prefs.filter,
			timelineMode: this.feed.prefs.timelineMode,
			timelineCursor: this.feed.prefs.timelineCursor,
			arrows,
			lang,
			scrollLimits: this.scrollLimits,
		});

		// 详情页滚过头后把状态钳回上限，否则要连按十几次才能看到内容回落。
		this.detailScroll = Math.min(this.detailScroll, this.scrollLimits.detail);
		this.tasksDetailScroll = Math.min(this.tasksDetailScroll, this.scrollLimits.tasksDetail);

		// 有活跃动画、运行中成员或闪烁告警时维持 20fps 驱动；静止时不挂定时器。
		const hasRunningMember = snapshot.departments.some((d) => d.runningCount > 0 || d.alertCount > 0);
		const needsLoop =
			this.animator.hasActive ||
			arrows.length > 0 ||
			this.feed.hasActiveEffects(now) ||
			hasRunningMember ||
			snapshot.boss.state === "waiting" ||
			snapshot.recalls.length > 0 ||
			(this.tasksOpen && (this.tasksTab === "inflight" || this.tasksTab === "waiting" || this.tasksTab === "plans") && snapshot.tasks.length > 0);
		if (needsLoop && !this.disposed && !this.timer) {
			const delay = this.animator.hasActive || arrows.length > 0 || snapshot.boss.state === "running" ? ANIM_FRAME_MS : 250;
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

		// 浮层只在真能画出来时才存在：画不出来时既不吞键，也不响应 `h`。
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
			if (this.tasksOpen) {
				this.detailId = undefined;
				this.detailScroll = 0;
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
				this.detailId = undefined;
				this.detailScroll = 0;
			}
			this.tui.requestRender();
			return;
		}

		if (matchesKey(data, "escape") || data === "q" || data === "Q") {
			if (this.tasksOpen) {
				if (this.tasksDetailOpen) {
					this.tasksDetailOpen = false;
					this.tasksDetailScroll = 0;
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
				this.detailId = undefined;
				this.detailScroll = 0;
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
				// 消息列表实时缩短后游标可能越界：先收进边界再自减，首按 ↑ 就要真正上移。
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
				// 展开态时间线由 `timelineCursor` 定位（滚动偏移在展开态被 layout 钳成 0），翻页必须移动游标。
				const maxIdx = Math.max(0, this.filteredMessages().length - 1);
				const step = Math.max(3, Math.floor(((this.lastLayout?.timelineRect?.h ?? 10) - 1) / 2));
				// 先收进边界再减步长：列表缩短导致游标越界时，首按 PgUp 必须真正上翻而不是停在末条。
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
					// 转完一整圈回到「无选中」，方便解除高亮。
					prefs.selectedId = nextIdx < 0 || nextIdx >= order.length ? undefined : order[nextIdx];
				}
				this.tui.requestRender();
			}
			return;
		}

		if (matchesKey(data, "enter") || matchesKey(data, "return")) {
			this.detailId = prefs.selectedId ?? "boss";
			this.detailScroll = 0;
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
				// 与渲染高亮一致地把越界游标收进边界，否则 `list[cursor]` 为 undefined，重放静默失效。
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
						this.tasksDetailScroll = Math.max(0, this.tasksDetailScroll - delta);
					} else {
						const maxIdx = Math.max(0, this.currentTasksCount() - 1);
						this.tasksCursor = Math.max(0, Math.min(maxIdx, this.tasksCursor + (delta > 0 ? 1 : -1)));
					}
				} else if (this.detailId) {
					this.detailScroll = Math.max(0, this.detailScroll - delta);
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
				// 任务弹窗独占 `deptArea`：弹窗内点击一律吞掉不穿透到底层卡片，避免暗写 `detailId`；
				// 弹窗外（顶/底栏）点击等价于关弹窗，同样不穿透。
				const area = this.lastLayout.deptArea;
				const inPane = event.x >= area.x && event.x < area.x + area.w && event.y >= area.y && event.y < area.y + area.h;
				if (!inPane) {
					this.tasksOpen = false;
					this.tasksDetailOpen = false;
					this.tasksDetailScroll = 0;
				}
				this.tui.requestRender();
				return { handled: true };
			}
			const hit = hitTestCard(this.lastLayout, event.x, event.y);
			if (hit) {
				this.feed.prefs.selectedId = hit;
				if ((event.clickCount ?? 1) >= 2) {
					this.detailId = hit;
					this.detailScroll = 0;
				}
				this.tui.requestRender();
				return { handled: true };
			}
		}
		return undefined;
	}

	private handleDetailInput(data: string): void {
		if (matchesKey(data, "up")) {
			this.detailScroll += 1;
			this.tui.requestRender();
		} else if (matchesKey(data, "down")) {
			this.detailScroll = Math.max(0, this.detailScroll - 1);
			this.tui.requestRender();
		} else if (matchesKey(data, "pageUp")) {
			this.detailScroll += 8;
			this.tui.requestRender();
		} else if (matchesKey(data, "pageDown")) {
			this.detailScroll = Math.max(0, this.detailScroll - 8);
			this.tui.requestRender();
		}
	}

	/** 帮助浮层在当前布局下是否真能画出（与渲染侧同一判定）。 */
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
		return buildHistoryTaskTreeRows(this.lastSnapshot).length;
	}

	private handleTasksInput(data: string): void {
		// 列表被实时清空后 render 已不再绘制详情（仅 listLen>0 才画）：先清掉失效详情态，
		// 让本次按键继续走列表/页签路径，而不是被不可见的详情弹窗截获。
		if (this.tasksDetailOpen && this.currentTasksCount() === 0) {
			this.tasksDetailOpen = false;
			this.tasksDetailScroll = 0;
			this.tui.requestRender();
		}
		if (this.tasksDetailOpen) {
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
			} else if (matchesKey(data, "enter") || matchesKey(data, "return")) {
				this.tasksDetailOpen = false;
				this.tasksDetailScroll = 0;
				this.tui.requestRender();
			}
			return;
		}

		const tabOrder: TasksTab[] = ["inflight", "waiting", "plans", "history"];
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
		const count = this.currentTasksCount();
		const maxIdx = Math.max(0, count - 1);
		// 列表实时缩短后光标可能越界：先收敛到可见末行，↑/PageUp 才能从当前高亮行出发而不多耗一次按键。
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

	private filteredMessages(): ViewMessage[] {
		const all = this.lastSnapshot?.messages ?? this.feed.allMessages();
		return filterMessages(all, this.feed.prefs.filter, this.feed.prefs.selectedId);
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

function emptyScreen(width: number, height: number, message: string): string[] {
	const out = new Array<string>(height).fill(" ".repeat(Math.max(1, width)));
	const mid = Math.floor(height / 2);
	const pad = Math.max(0, Math.floor((width - message.length) / 2));
	out[mid] = " ".repeat(pad) + message;
	return out;
}
