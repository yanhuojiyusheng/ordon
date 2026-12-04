import { CustomEditor, type ExtensionAPI, type ExtensionContext, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import type { Component, EditorComponent, EditorTheme, TUI } from "@earendil-works/pi-tui";
import { matchesKey, sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { departmentLabel, numberedRoster } from "../team/department.js";
import { messageFrom, type StewardRuntime } from "../workflow/runtime.js";
import { planCounts, type TaskPlanSnapshot } from "../workflow/task-plan.js";
import { rule } from "./frame.js";
import { FOCUS_WINDOW_ROWS, focusWindow } from "./focus-log.js";
import { clipDisplay, flattenPreview } from "../workflow/status.js";

type EditorFactory = (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => EditorComponent;

const PANEL_KEY = "steward-panel";
const MAX_PANEL_ROWS = 12;
/** 聚焦日志在窄窗口折叠，名单仍显示姓名和状态。 */
const NARROW_COLUMNS = 60;
const PREVIEW_FRAME_MS = 40;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * 两次手动重绘的最小间隔（毫秒）。
 *
 * 成员吐字会一路刷面板（虚影），但一次重绘要重排整个聊天区；16ms ≈ 60fps，
 * 再快没有意义，再慢虚影就开始一顿一顿。
 */
const RENDER_MIN_GAP_MS = 16;

/** 宿主上下文里跟「忙不忙」相关的那几个可选手探（不同 pi 版本提供的字段不一样）。 */
export interface BossProbe {
	signal?: AbortSignal;
	isIdle?: () => boolean;
	hasPendingMessages?: () => boolean;
}

/**
 * 「现在到底忙不忙」这一个判断单独抽出来，方便单测（UI 本体依赖 TTY，不能真跑）。
 *
 * @param probe 宿主上下文（只用到几个可选手探）
 * @param bossState 团队状态文件里 boss 的 state
 */
export function bossIsBusy(probe: BossProbe, bossState: string | undefined): boolean {
	try {
		// `signal` 必须放在 try 里：宿主这个 getter 会先 `runner.assertActive()`
		//（`dist/core/extensions/runner.js`），`/reload` 或 `ctx.newSession()` 之后
		// 旧 ctx 就是 stale 的，一读就抛。抛出点上面（`dist/tui/tui.js` 的
		// `focusedComponent.handleInput`）没有 try/catch，会一路冒到 stdin。
		// 旧版没有这个字段，`undefined` 就当没有，靠下面那几条。
		if (probe.signal !== undefined) return true;
		if (typeof probe.isIdle === "function" && probe.isIdle() === false) return true;
		if (typeof probe.hasPendingMessages === "function" && probe.hasPendingMessages() === true) return true;
	} catch {
		// 探针抛错就当没忙：宁可退一步去清输入框（或退模式），也别把 esc 吞掉。
	}
	// 只有「正在跑一轮」才算忙。`interrupted` / `dead` / `idle` / `stopped` 都是
	// 「已经停下」——把他们当忙会让 esc 永远退不出模式。
	return bossState === "running" || bossState === "waiting" || bossState === "stuck";
}

/** esc 的处理结果。 */
export type EscapeOutcome = "exit" | "cleared" | "let-host-handle";

/**
 * esc 该干什么（纯函数，可单测）。
 *
 * 判断顺序（越靠前越优先）：
 * 1. **boss 正在工作**（发送中 / 接收中 / 有排队）→ 交给宿主去中断这一轮；
 *    这时用户要的是「停下这个回答」，不是「把整个团队界面关掉」。
 * 2. 输入框有字 → 清空，也不退模式（按 esc 时手还在键盘上，多半是想重打）。
 * 3. 其余情况（真空闲、输入框空）→ 退出 steward 模式。
 */
export function decideEscape(input: { busy: boolean; text: string }): EscapeOutcome {
	if (input.busy) return "let-host-handle";
	if (input.text.length > 0) return "cleared";
	return "exit";
}

function stateStyle(state: string): { icon: string; color: string } {
	switch (state) {
		case "running":
			return { icon: "●", color: "accent" };
		case "waiting":
			return { icon: "◐", color: "muted" };
		case "stuck":
			return { icon: "!", color: "warning" };
		case "interrupted":
			// 上一轮被中断（进程重启、无法对账）：既不是干活也不是卡死，用中性符。
			return { icon: "◌", color: "muted" };
		case "dead":
			return { icon: "×", color: "error" };
		case "idle":
			return { icon: "○", color: "success" };
		case "stopped":
			// 用户 `/steward stop` 主动停手（不是崩了、也不是卡住）。
			// 没有这一条时会落到 default 显示成 `?`，看起来像成员坏了。
			return { icon: "■", color: "muted" };
		default:
			return { icon: "?", color: "muted" };
	}
}

/**
 * steward 模式的界面层。
 *
 * 前台会话本身就是 boss，因此「进入模式」只改外观与提示注入：
 * 编辑器上方一条状态行（`─ steward · 对话对象 boss · N 人 · M 运行 ─────`），
 * boss 视图显示成员名单及滚动预览，成员视图显示实时日志。
 * Pi 自己的页脚始终保留，退出时移除面板并还原编辑器。
 */
export class StewardUI {
	private active = false;
	private tui: TUI | undefined;
	private previousEditor: EditorFactory | undefined;
	/** 当前编辑器（切换焦点时要改边框色）。 */
	private editor: StewardEditor | undefined;
	/** 上次手动重绘的时刻（节流用）。 */
	private lastRenderAt = 0;
	/** 已排队的重绘（同一时刻只排一个）。 */
	private renderTimer: ReturnType<typeof setTimeout> | undefined;

	private readonly pi: ExtensionAPI;
	private readonly runtime: StewardRuntime;
	private readonly getCtx: () => ExtensionContext | undefined;

	constructor(
		pi: ExtensionAPI,
		runtime: StewardRuntime,
		getCtx: () => ExtensionContext | undefined,
	) {
		this.pi = pi;
		this.runtime = runtime;
		this.getCtx = getCtx;
	}

	get inMode(): boolean {
		return this.active;
	}

	/** 进入 steward 模式。`task` 非空时同时把它作为第一条指令发给 boss。 */
	enter(task?: string): void {
		if (!this.active) {
			this.active = true;
			this.apply();
		}
		this.refresh();
		if (task) this.pi.sendUserMessage(messageFrom("user", task));
	}

	/**
	 * esc 被按下了。返回 `true` = 这一下已经处理完，不再往下传（不退出模式）。
	 *
	 * 判定规则在 `decideEscape()` / `bossIsBusy()` 里（纯函数，有单测）。
	 */
	private handleEscape(): boolean {
		const ctx = this.getCtx();
		if (!ctx) {
			this.exit();
			return true;
		}
		const editor = this.editor as
			| (StewardEditor & { getText?: () => string; setText?: (text: string) => void })
			| undefined;
		// 只在能用的时候取：跨版本时 `getText` 可能不在（取不到就按空输入算，与旧行为一致）。
		const text = typeof editor?.getText === "function" ? (editor.getText() ?? "") : "";
		const outcome = decideEscape({ busy: this.safeBossBusy(ctx), text });
		if (outcome === "let-host-handle") return false;
		if (outcome === "cleared") {
			try {
				editor?.setText?.("");
				this.tui?.requestRender();
			} catch {
				// 清不掉就退而求其次：当空闲处理（宁可退模式也不能把按键吞掉）。
				this.exit();
			}
			return true;
		}
		this.exit();
		return true;
	}

	/** boss 这一侧现在有没有在「干活」。规则见 `bossIsBusy()`。 */
	private bossBusy(ctx: ExtensionContext): boolean {
		const probe = ctx as unknown as BossProbe;
		let state: string | undefined;
		try {
			state = this.runtime.tracker.get("boss")?.state;
		} catch {
			state = undefined;
		}
		return bossIsBusy(probe, state);
	}

	/**
	 * 读宿主状态时不抛：stale ctx、TTY 已经拆掉、tracker 文件坏了都可能抛，
	 * esc 是用户唯一能按的键，这条路上任何一个异常都不许冒到 stdin。
	 */
	private safeBossBusy(ctx: ExtensionContext): boolean {
		try {
			return this.bossBusy(ctx);
		} catch {
			return false;
		}
	}

	/** 退出模式，移除面板并还原编辑器。 */
	exit(): void {
		if (!this.active) return;
		this.active = false;
		if (this.renderTimer) clearTimeout(this.renderTimer);
		this.renderTimer = undefined;
		const ctx = this.getCtx();
		ctx?.ui.setWidget(PANEL_KEY, undefined);
		ctx?.ui.setEditorComponent(this.previousEditor);
		this.previousEditor = undefined;
		this.editor = undefined;
		this.tui?.requestRender();
		this.tui = undefined;
	}

	/** 重新挂上面板（退出后 `/steward attach`，或 `--set-mode`）。 */
	attach(): void {
		if (!this.active) {
			this.active = true;
			this.apply();
		}
		this.refresh();
	}

	refresh(): void {
		if (!this.active) return;
		this.editor?.setFocusTint(this.runtime.focus ? "success" : "accent");
		this.renderPanel();
	}

	/** 合并流式更新与动画帧，避免每个 token 重排一次终端。 */
	private renderPanel(delay = 0): void {
		const tui = this.tui;
		if (!this.active || !tui || this.renderTimer) return;
		const now = Date.now();
		const wait = Math.max(delay, RENDER_MIN_GAP_MS - (now - this.lastRenderAt));
		if (wait <= 0) {
			this.lastRenderAt = now;
			tui.requestRender();
			return;
		}
		this.renderTimer = setTimeout(() => {
			this.renderTimer = undefined;
			this.lastRenderAt = Date.now();
			this.tui?.requestRender();
		}, wait);
	}

	private apply(): void {
		const ctx = this.getCtx();
		if (!ctx) return;
		if (ctx.mode !== "tui") {
			ctx.ui.notify("steward 界面需要交互模式（去掉 -p）", "warning");
			return;
		}

		this.previousEditor = ctx.ui.getEditorComponent();
		const escape = () => this.handleEscape();

		const themeOf = () => ctx.ui.theme;
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			this.tui = tui;
			this.editor = new StewardEditor(tui, theme, keybindings, {
				escape,
				themeOf,
				prompt: () => {
					const focus = this.runtime.focus;
					if (!focus) return undefined;
					const row = this.runtime.lines().find((r) => r.name === focus);
					return `▸ 正在和 ${row ? row.codename : focus} 说话 · /steward switch boss 回到 boss`;
				},
			});
			return this.editor;
		});

		// 成员名单和状态都画在输入框上方。
		ctx.ui.setWidget(
			PANEL_KEY,
			(tui, theme) => {
				this.tui = tui;
				return new StewardPanel(this.runtime, theme, () => this.renderPanel(PREVIEW_FRAME_MS), () => {
					// 面板每帧都会调它：stale ctx 上抛出的异常会直接炸掉渲染。
					const ctx = this.getCtx();
					return ctx ? this.safeBossBusy(ctx) : false;
				});
			},
			{ placement: "aboveEditor" },
		);
	}
}

/** 带彩色粗边框与横幅的编辑框。 */
export class StewardEditor extends CustomEditor {
	private readonly escape: () => boolean;
	private readonly themeStyle: EditorTheme;
	/** 宿主给的键位绑定：esc 要按用户的 `app.interrupt` 配置走，不能硬编码。 */
	private readonly keys: KeybindingsManager;

	private readonly tuiTheme?: () => Theme | undefined;

	constructor(
		tui: TUI,
		theme: EditorTheme,
		keybindings: KeybindingsManager,
		options: { escape: () => boolean; themeOf: () => Theme; prompt?: () => string | undefined },
	) {
		// paddingX: 1 —— 左右各让出一列给外壳的竖线。
		// 原来用 0，编辑器第一格正好在 col 0，被竖线 overlay 盖住，
		// 表现就是「输入的第一个字符看不见」（实测输入 abcdef 只显示 bcdef）。
		super(tui, theme, keybindings, { paddingX: 1 });
		this.keys = keybindings;
		this.themeStyle = theme;
		this.escape = options.escape;
		this.prompt = options.prompt;
		this.tuiTheme = options.themeOf;
		// 边框换成主题 accent 色，一眼能看出还在 steward 模式里。
		this.borderColor = (text: string) => {
			try {
				return options.themeOf().fg(this.focusColor ?? "accent", text);
			} catch {
				return this.themeStyle.borderColor(text);
			}
		};
	}

	/**
	 * 强制左右各留一列。
	 *
	 * pi 挂上自定义编辑器后会把 setting 里的 `editorPaddingX`（默认 0）拷过来
	 * （`packages/coding-agent/src/modes/interactive/interactive-mode.ts:3102-3104`），
	 * 而 `Editor.render()` 是 `${leftPadding}${displayText}…`，paddingX=0 时正文从第 0 列开始，
	 * 正好被外壳的左侧竖线盖住——现象就是「输入的第一个字符看不见」（实测输入 abcdef 只显示 bcdef）。
	 * 这里把 0 抬到 1，用户再改 settings 也不会破掉外壳。
	 */
	override setPaddingX(padding: number): void {
		super.setPaddingX(Math.max(1, padding));
	}

	/** 焦点提示：`▸ 小满：` 这种，让用户一眼知道这句话会给谁。 */
	private readonly prompt?: () => string | undefined;

	/** 边框颜色跟着焦点走：boss = accent，成员 = success，一眼分得清。 */
	setFocusTint(color: "accent" | "success"): void {
		this.focusColor = color;
	}

	private focusColor: "accent" | "success" | undefined;

	/**
	 * 弹层开着时这一下按键怎么处置。
	 *
	 * 光看「宿主会不会认这个键」不够，得看「宿主下面那一层真不能让弹层关掉」：
	 * - `tui.select.cancel`：`Editor` 真会拿它关弹层（`editor.js:600-610`）→ 原样交给宿主；
	 * - 字面 escape 但不是 cancel（用户把 cancel 重绑走了）：父类不关、外壳也不能问，
	 *   问了就会把用户正在补全的整段字清掉 → 吞掉这一下，输入与弹层都留着；
	 * - 其余（`app.interrupt` 被重绑到别的键）：不拦，照常问外壳，中断还能用。
	 */
	private overlayAction(data: string): "host" | "drop" | "pass" {
		if (this.keys.matches(data, "tui.select.cancel")) return "host";
		if (matchesKey(data, "escape")) return "drop";
		return "pass";
	}

	handleInput(data: string): void {
		// 补全弹窗开着时 esc 是「关弹窗」，必须原样交给宿主：
		// 宿主 `custom-editor.js:83-95` 只在 `!isShowingAutocomplete()` 时才走 onEscape，
		// 抢在它前面问外壳会绕掉这条判据 —— 结果就是清掉用户正在补全的整段输入，
		// 或者直接把 steward 模式退掉。
		// 取舍（有意分叉，不是遗漏）：弹层开着时 esc 只关弹窗、不中断这一轮。
		// `decideEscape()` 里 `busy → let-host-handle` 说的是「没有浮层可关时才去中断」，
		// 浮层开着就先关浮层，第二下 esc 才是中断。
		if (this.isShowingAutocomplete()) {
			const action = this.overlayAction(data);
			if (action === "host") {
				super.handleInput(data);
				return;
			}
			if (action === "drop") return;
		}
		// 用宿主的键位绑定判断，而不是硬编码 esc：用户重绑 `app.interrupt` 后
		// 这里要跟着变，否则「按 esc 退模式」就和用户配置的键位对不上。
		// `CustomEditor.keybindings` 是 private，所以构造函数里自己存一份。
		if (matchesKey(data, "escape") || this.keys.matches(data, "app.interrupt")) {
			// 先问外壳：boss 在忙就交给宿主中断（返回 false 继续往下传）；
			// 空闲时清输入框或退出模式，都是外壳自己的事，不落到 CustomEditor
			// （否则会触发 pi 自己的退出流程）。
			if (this.escape()) return;
		}
		super.handleInput(data);
	}

	/**
	 * 焦点提示画在编辑器里（输入框自带的那一行），而不是另加一行：
	 * 另加会把面板顶下去，用户改焦点时整屏会抖一下。
	 */
	override render(width: number): string[] {
		const lines = super.render(width);
		const hint = this.prompt?.();
		if (!hint) return lines;
		// 空输入时把焦点写在边框上方（pi 的编辑器没有 placeholder 概念），
		// 有字时也留着——用户在打字时更需要知道这句话给谁。
		// 用主题色给提示上色（拿不到就退化成纯文本，绝不因为配色失败就少画一行）。
		try {
			const theme = this.tuiTheme?.();
			// M9：提示行也要按显示宽度裁（窄终端下这句话比屏幕宽好几倍）。
			const clipped = clipDisplay(` ${hint}`, width);
			if (theme) return [theme.fg("dim", clipped), ...lines];
		} catch {
			// 落到下面的纯文本分支。
		}
		return [` ${hint}`, ...lines];
	}
}

/** 输入框上方的团队概览、成员预览和聚焦日志。 */
export class StewardPanel implements Component {
	private previews = new Map<string, { end: number; nextFrameAt: number; text: string }>();

	private readonly runtime: StewardRuntime;
	private readonly theme: Theme;
	private readonly requestFrame?: () => void;
	/** boss 这一侧在不在干活：决定状态条右边写「esc 中断」还是「esc 退出」。 */
	private readonly bossBusy: () => boolean;

	constructor(
		runtime: StewardRuntime,
		theme: Theme,
		requestFrame?: () => void,
		bossBusy: () => boolean = () => false,
	) {
		this.runtime = runtime;
		this.theme = theme;
		this.requestFrame = requestFrame;
		this.bossBusy = bossBusy;
	}

	render(width: number, now = Date.now()): string[] {
		const paint = (color: string, text: string) => {
			try {
				return this.theme.fg(color as never, text);
			} catch {
				return text;
			}
		};
		if (width <= 2) return [];
		const rows = this.runtime.lines();
		const focus = this.runtime.focus;
		const focused = focus ? rows.find((row) => row.name === focus) : undefined;
		const running = rows.filter((row) => row.state === "running");
		const out: string[] = [];

		const bossPlan = !focused ? this.runtime.bossActivePlan?.() : undefined;
		const bossCounts = bossPlan ? planCounts(bossPlan.plan) : undefined;
		const who = focused
			? focused.codename
			: bossCounts && bossCounts.total > 0
				? `boss [${bossCounts.done}/${bossCounts.total}]`
				: "boss";
		const task = width >= NARROW_COLUMNS ? this.runtime.currentTask : undefined;
		const head = ` steward · 对话对象 ${who} · ${rows.length} 人 · ${running.length} 运行${task ? ` · ${task}` : ""}`;
		// 右边那句要跟着行为走：boss 在干活时 esc 是「中断这一轮」，不是「退出」。
		// 以前永远写「esc 退出」，与新行为矛盾（用户会按下去发现没退）。
		const escapeHint = this.bossBusy() ? "esc 中断" : "esc 退出";
		out.push(paint("accent", rule(width, ` ${head} `, ` ${escapeHint} `)));

		if (focused) {
			if (width < NARROW_COLUMNS) return out;
			const { icon, color } = stateStyle(focused.state);
			const focusPlanTag =
				focused.planTotal && focused.planTotal > 0 ? ` · ${focused.planDone ?? 0}/${focused.planTotal}` : "";
			out.push(
				paint(
					color,
					clipDisplay(`${icon} ${focused.codename} · ${focused.role}/${focused.department || "boss 直属"} · ${focused.state}${focusPlanTag}`, width),
				),
			);
			if (focused.plan?.steps.length) {
				const counts = planCounts(focused.plan);
				const notePart = focused.plan.note ? ` · ${paint("muted", focused.plan.note)}` : "";
				out.push(clipDisplay(`  ${paint("accent", `${counts.done}/${counts.total} steps`)}${notePart}`, width));
				focused.plan.steps.forEach((step, idx) => {
					const branch = paint("dim", idx === 0 ? "  └ " : "    ");
					const item =
						step.status === "done"
							? `${paint("success", "✓")} ${paint("muted", step.title)}`
							: step.status === "in_progress"
								? `${paint("warning", "●")} ${step.title}`
								: paint("dim", `○ ${step.title}`);
					out.push(clipDisplay(`${branch}${item}`, width));
				});
			}
			const prefix = "  ";
			const room = width - prefix.length;
			const win = focusWindow(
				focused.recent ?? [],
				focused.lastText,
				FOCUS_WINDOW_ROWS,
				room,
				focused.state === "running" ? "… 正在思考（还没有输出）" : undefined,
			);
			win.lines.forEach((line, index) => {
				const isLive = win.live && index === win.lines.length - 1;
				let text = line;
				if (index === 0 && win.hidden > 0) text = line ? `↑ ${win.hidden} 行 · ${line}` : `↑ ${win.hidden} 行`;
				const clipped = truncateToWidth(text, room);
				const body = isLive ? clipped : paint("dim", clipped);
				out.push(paint("dim", isLive ? "▸ " : prefix) + body);
			});
			// 分隔线：把「这个人的日志」和「其他人概览」分开（e2e 也按它找窗口的下沿）。
			out.push(paint("dim", clipDisplay(` ${"─".repeat(Math.max(0, width - 2))}`, width)));
			const others = rows.filter((row) => row.name !== focus);
			if (others.length > 0) {
				const brief = others.map((row) => `${stateStyle(row.state).icon} ${row.codename} ${row.state}`).join("  ");
				out.push(paint("muted", clipDisplay(`  ${brief}`, width)));
			}
			return out;
		}

		const groups = numberedRoster(rows);
		const grouped = groups.size > 1;
		const headingRows = grouped ? groups.size : 0;
		const overflow = rows.length + headingRows > MAX_PANEL_ROWS;
		let slots = MAX_PANEL_ROWS - Number(overflow);
		const visibleNames = new Set<string>();
		if (!rows.length) out.push(paint("muted", clipDisplay(" 还没有成员 · 让 boss 调用 hire 组建团队", width)));

		const previewWidth = Math.max(0, Math.min(Math.floor(width * 0.55), width - 38));
		const memberWidth = previewWidth ? width - previewWidth - 2 : width;
		let animating = false;
		for (const group of groups.values()) {
			if (slots <= Number(grouped)) break;
			if (grouped) {
				out.push(paint("muted", clipDisplay(` ${departmentLabel(group[0]!.member)}`, width)));
				slots--;
			}
			for (const { member: row, number } of group.slice(0, slots)) {
				slots--;
				visibleNames.add(row.name);
				const { icon, color } = stateStyle(row.state);
				const role = memberWidth >= 25 ? ` · ${row.role}` : "";
				const planTag = row.planTotal && row.planTotal > 0 ? ` · ${row.planDone ?? 0}/${row.planTotal}` : "";
				const status = truncateToWidth(`${role} · ${row.state}${planTag}`, Math.max(1, memberWidth - 1));
				const name = truncateToWidth(` ${number}. ${icon} ${row.codename}`, Math.max(1, memberWidth - visibleWidth(status)));
				const prefix = paint("success", name) + paint(color, status);
				if (!row.preview) this.previews.delete(row.name);
				if (!row.preview) {
					if (row.planCurrent && previewWidth) {
						const fallbackTail = truncateToWidth(`● ${row.planCurrent}`, previewWidth, "…");
						const space = Math.max(0, width - previewWidth - visibleWidth(prefix));
						const padding = " ".repeat(Math.max(0, previewWidth - visibleWidth(fallbackTail)));
						out.push(prefix + " ".repeat(space) + paint("dim", padding + fallbackTail));
					} else {
						out.push(prefix);
					}
					continue;
				}
				if (!previewWidth) {
					out.push(prefix);
					continue;
				}
				const { text: tail, pending } = this.advancePreview(
					row.name,
					row.preview,
					previewWidth,
					now,
					row.state === "running",
				);
				animating ||= pending;
				const space = Math.max(0, width - previewWidth - visibleWidth(prefix));
				const padding = " ".repeat(previewWidth - visibleWidth(tail));
				out.push(prefix + " ".repeat(space) + paint("dim", padding + tail));
			}
		}
		for (const name of this.previews.keys()) {
			if (!visibleNames.has(name)) this.previews.delete(name);
		}
		if (animating) this.requestFrame?.();
		const hidden = rows.length - visibleNames.size;
		if (hidden > 0) out.push(paint("dim", clipDisplay(` … 另有 ${hidden} 位成员（/steward status 看全部）`, width)));
		return out;
	}

	private advancePreview(
		name: string,
		preview: NonNullable<PanelRow["preview"]>,
		width: number,
		now: number,
		isRunning = true,
	): { text: string; pending: boolean } {
		const { start, settledEnd } = preview;
		const text = preview.text.trimEnd();
		const textEnd = start + text.length;
		let state = this.previews.get(name);
		if (!state || state.end > start + preview.text.length) {
			const initialEnd = !isRunning
				? textEnd
				: settledEnd !== undefined
					? Math.max(start, Math.min(textEnd, settledEnd))
					: start;
			const rawInit = initialEnd > start ? text.slice(0, initialEnd - start) : "";
			const initialText = rawInit
				? sliceByColumn(rawInit, Math.max(0, visibleWidth(rawInit) - width), width, true)
				: "";
			state = { end: initialEnd, nextFrameAt: 0, text: initialText };
			this.previews.set(name, state);
		}
		const offset = Math.max(0, state.end - start);
		if (offset < text.length && now >= state.nextFrameAt) {
			const next = graphemes.segment(text).containing(offset);
			if (next) {
				// 流式输出可能补全上帧的字形。源缓冲裁掉的内容则留在显示缓冲里逐步移出。
				const overlap = offset - next.index;
				if (overlap > 0) state.text = state.text.slice(0, -overlap);
				state.text += next.segment;
				state.end = start + next.index + next.segment.length;
			}
			state.nextFrameAt = now + PREVIEW_FRAME_MS;
		}
		state.text = sliceByColumn(state.text, Math.max(0, visibleWidth(state.text) - width), width, true);
		return { text: state.text, pending: state.end < textEnd };
	}

	invalidate(): void {}
}

/** 面板行需要的字段（从 `runtime.lines()` 来）。 */
export interface PanelRow {
	codename: string;
	name: string;
	role: string;
	department: string;
	state: string;
	currentTool?: string;
	lastText?: string;
	/** 已完成的原始输出行，只在聚焦成员时展开显示。 */
	recent?: string[];
	preview?: { text: string; start: number; settledEnd?: number };
	planDone?: number;
	planTotal?: number;
	planCurrent?: string;
	plan?: TaskPlanSnapshot;
}

/** 把一段模型输出压成一行，去掉 markdown 标记与多余空白。 */
export function cleanGhost(text: string): string {
	return flattenPreview(text).trim();
}

