import { CustomEditor, type ExtensionAPI, type ExtensionContext, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import type { Component, EditorComponent, EditorTheme, TUI } from "@earendil-works/pi-tui";
import { matchesKey } from "@earendil-works/pi-tui";
import type { StewardRuntime } from "../workflow/runtime.js";
import { rule } from "./frame.js";
import { FOCUS_WINDOW_ROWS, focusWindow } from "./focus-log.js";
import { clipDisplay } from "../workflow/status.js";

type EditorFactory = (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => EditorComponent;

const PANEL_KEY = "steward-panel";
/**
 * boss 视图在状态条之外最多再加两行运行成员：行/人 + 当前动作，完整名单走 `/steward status`。
 * 完整名单走 `/steward status`——面板不是名单，它的作用是「一眼看出现在谁在动」。
 */
/** boss 视图最多显示几个「正在跑」的人（一行一个，`… 另有 N 人` 不算在内）。 */
const MAX_RUNNING_ROWS = 2;
/** 窄窗口：只剩「对话对象 + 状态」一行，其余全让给聊天区。 */
const NARROW_COLUMNS = 60;

/**
 * 两次手动重绘的最小间隔（毫秒）。
 *
 * 成员吐字会一路刷面板（虚影），但一次重绘要重排整个聊天区；16ms ≈ 60fps，
 * 再快没有意义，再慢虚影就开始一顿一顿。
 */
const RENDER_MIN_GAP_MS = 16;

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
		default:
			return { icon: "?", color: "muted" };
	}
}

/**
 * steward 模式的界面层。
 *
 * 前台会话本身就是 boss，因此「进入模式」只改外观与提示注入：
 * 编辑器上方一条状态行（`─ steward · 对话对象 boss · N 人 · M 运行 ─────`），
 * boss 视图最多再加两行运行成员，成员视图加几行实时日志；编辑器边框染成 accent 色。
 *
 * **不画整屏粗框、也不接管 footer**：pi 自己的页脚（路径/分支/token/上下文/模型）必须
 * 始终可见。早先那一版用整屏 overlay + `setFooter` 把屏幕包成粗框，页脚就被盖掉了。
 * 退出时把状态行与编辑器一起还原。
 */
export class StewardUI {
	private active = false;
	private tui: TUI | undefined;
	private previousEditor: EditorFactory | undefined;
	/** boss 亲自动手的临时警示（15 秒后消失）。 */
	private warning: string | undefined;
	private warningTimer: ReturnType<typeof setTimeout> | undefined;
	/** 当前编辑器（切换焦点时要改边框色）。 */
	private editor: StewardEditor | undefined;
	/** 上次手动重绘的时刻（节流用）。 */
	private lastRenderAt = 0;
	/** 已排队的重绘（同一时刻只排一个）。 */
	private renderTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(
		private readonly pi: ExtensionAPI,
		private readonly runtime: StewardRuntime,
		private readonly getCtx: () => ExtensionContext | undefined,
	) {}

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
		if (task) this.pi.sendUserMessage(task);
	}

	/** 退出模式：还原编辑器与状态行；boss 会话保持在线。 */
	exit(): void {
		if (!this.active) return;
		this.active = false;
		const ctx = this.getCtx();
		if (!ctx) return;
		ctx.ui.setWidget(PANEL_KEY, undefined);
		ctx.ui.setEditorComponent(this.previousEditor);
		this.previousEditor = undefined;
		ctx.ui.setStatus("steward", undefined);
		this.tui?.requestRender();
	}

	/** 重新挂上面板（退出后 `/steward attach`，或 `--set-mode`）。 */
	attach(): void {
		if (!this.active) {
			this.active = true;
			this.apply();
		}
		this.refresh();
	}

	/** boss 亲自动手：底部状态行亮一行警示，十几秒后自己消失。 */
	flashSelfEdit(tool: string, path?: string): void {
		this.warning = `! boss 亲自动手：${tool}${path ? ` ${path}` : ""}`;
		if (this.warningTimer) clearTimeout(this.warningTimer);
		this.warningTimer = setTimeout(() => {
			this.warning = undefined;
			this.refresh();
		}, 15_000);
		this.refresh();
	}

	/**
	 * 状态变化后重绘。
	 *
	 * 只调 `setStatus`（它内部已经 `ui.requestRender()`，见
	 * `packages/coding-agent/src/modes/interactive/interactive-mode.ts:2530-2533`），
	 * 不再自己 `requestRender()`：成员流式输出时每来一个 token 就重绘会把 TUI 拖慢。
	 */
	refresh(): void {
		if (!this.active) return;
		const ctx = this.getCtx();
		if (!ctx) return;
		const rows = this.runtime.lines();
		const running = rows.filter((row) => row.state === "running").length;
		const focus = this.runtime.focus;
		const who = focus ? (rows.find((r) => r.name === focus)?.codename ?? focus) : "boss";
		// 状态行带任务名：面板第一行只留「对话对象/人数/运行数」（挤不下任务名），
		// 而「这轮在干什么」是用户最常确认的一件事，所以放到 setStatus 那一行。
		const task = this.runtime.currentTask;
		const head = `steward · ${rows.length} 成员 · ${running} 运行中 · 对话对象 ${who}${task ? ` · ${task}` : ""}`;
		ctx.ui.setStatus("steward", this.warning ? `${head} · ${this.warning}` : head);
		// 边框跟着焦点换色：焦点变化必须一眼可见，否则用户会在错的人身上打字。
		this.editor?.setFocusTint(focus ? "success" : "accent");
		this.renderPanel();
	}

	/**
	 * 让面板重画（虚影靠它）。
	 *
	 * `setStatus` 只在文字变了才 requestRender；成员只是在吐字时状态行一个字都不变，
	 * 于是面板永远停在上一帧——用户看到的「虚影压根没有」就是这么来的。
	 * 这里自己 requestRender，但按 `RENDER_MIN_GAP_MS` 节流：成员每来一个 token 都重绘
	 * 会把整个 TUI 拖慢（一次重绘要重排整个聊天区）。
	 */
	private renderPanel(): void {
		const tui = this.tui;
		if (!tui) return;
		const now = Date.now();
		const wait = RENDER_MIN_GAP_MS - (now - this.lastRenderAt);
		if (wait <= 0) {
			this.lastRenderAt = now;
			tui.requestRender();
			return;
		}
		// 已排了一次就等它，不要每个 token 都排一个定时器。
		if (this.renderTimer) return;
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
		// esc 无条件退出模式：后台任务继续跑完，报告照旧写。
		const escape = () => {
			this.exit();
			return true;
		};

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
					return `▸ 正在和 ${row ? `${row.codename}(${row.name})` : focus} 说话 · /steward switch boss 回到 boss`;
				},
			});
			return this.editor;
		});

		// 状态条贴编辑器上方（widget）：带任务/对话对象/人数/运行数，之外最多再加两行运行成员。
		// 不画整屏框 —— 那样会盖住 pi 自己的页脚，而页脚（路径/分支/token/上下文/模型）
		// 才是用户真正需要一直看见的东西。右下角被 pi 自己的 hint 占着，所以走 widget 而不是 footer。
		ctx.ui.setWidget(
			PANEL_KEY,
			(tui, theme) => {
				this.tui = tui;
				return new StewardPanel(this.runtime, theme);
			},
			{ placement: "aboveEditor" },
		);
	}
}

/** 带彩色粗边框与横幅的编辑框。 */
export class StewardEditor extends CustomEditor {
	private readonly escape: () => boolean;
	private readonly themeStyle: EditorTheme;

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

	handleInput(data: string): void {
		if (matchesKey(data, "escape")) {
			// 无论有没有人在跑，esc 都只退出 steward 模式（不落到 CustomEditor，
			// 否则会触发 pi 自己的退出流程）。后台任务不受影响。
			this.escape();
			return;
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

/**
 * 状态条（贴在编辑器上方）。
 *
 * 三条产品约束决定了它的形状：
 *  1. **对话对象、团队人数、运行数必须在**：这三样回答「我在跟谁说话、家里几个人在动」，
 *     缺了任何一样用户就得敲 `/steward status` 才知道。
 *  2. **boss 视图最多加两行运行成员**：状态条之下每行一个「在跑的人 + 当前动作」。完整名单走
 *     `/steward status`；面板一旦变成名单就会把聊天区挤掉。
 *  3. **成员视图突出当前对象 + 几行实时日志**：切到某个成员时用户看的是它的输出，
 *     别人只留一句概览。
 *
 * 窄窗口（< `NARROW_COLUMNS`）只留一行「对象 + 人数 + 运行数」：先留住最要紧的。
 */
export class StewardPanel implements Component {
	constructor(
		private readonly runtime: StewardRuntime,
		private readonly theme: Theme,
	) {}

	render(width: number): string[] {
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

		// 第一行：对话对象 + 团队人数 + 运行数。窄窗口只剩这一行。
		const who = focused ? `${focused.codename}(${focused.name})` : "boss";
		const head = ` steward · 对话对象 ${who} · ${rows.length} 人 · ${running.length} 运行`;
		out.push(paint("accent", rule(width, ` ${head} `, " esc 退出 ")));
		if (width < NARROW_COLUMNS) return out;

		// 成员视图：突出当前对象 + 几行实时日志（固定行数，否则 alt-screen 每帧重排会闪）。
		if (focused) {
			const { icon, color } = stateStyle(focused.state);
			const tool = focused.currentTool ? ` · ${focused.currentTool}` : "";
			out.push(
				paint(
					color,
					clipDisplay(`${icon} ${focused.codename}(${focused.name}) · ${focused.role}/${focused.department || "boss 直属"} · ${focused.state}${tool}`, width),
				),
			);
			const prefix = "  ";
			const room = Math.max(8, width - prefix.length - 2);
			const win = focusWindow(
				focused.recent ?? [],
				focused.lastText,
				FOCUS_WINDOW_ROWS,
				room,
				focused.currentTool ? `$ ${focused.currentTool}` : focused.state === "running" ? "… 正在思考（还没有输出）" : undefined,
			);
			win.lines.forEach((line, index) => {
				const isLive = win.live && index === win.lines.length - 1;
				let text = line;
				if (index === 0 && win.hidden > 0) text = line ? `↑ ${win.hidden} 行 · ${line}` : `↑ ${win.hidden} 行`;
				const body = isLive ? text : paint("dim", text);
				out.push(paint("dim", isLive ? "▸ " : prefix) + clipDisplay(body, Math.max(8, width - 2)));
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

		// boss 视图：状态条之下最多 `MAX_RUNNING_ROWS` 行运行成员，再多只留一行「另有 N 人」。
		if (running.length === 0) {
			out.push(paint("muted", clipDisplay(rows.length === 0 ? " 还没有成员 · 让 boss 先出编制计划再招人" : " 现在没人干活", width)));
			return out;
		}
		const shown = running.slice(0, MAX_RUNNING_ROWS);
		for (const row of shown) {
			const { icon, color } = stateStyle(row.state);
			const tool = row.currentTool ? ` · ${row.currentTool}` : "";
			const rest = row.lastText && row.ghostFresh !== false ? ` · ${cleanGhost(row.lastText)}` : "";
			out.push(paint(color, clipDisplay(` ${icon} ${row.codename}(${row.name})${tool}${rest}`, width)));
		}
		const hidden = running.length - shown.length;
		if (hidden > 0) out.push(paint("dim", clipDisplay(` … 另有 ${hidden} 人在跑（/steward status 看全部）`, width)));
		return out;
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
	/** 最近几句输出（新的在后面），只在聚焦某成员时展开显示。 */
	recent?: string[];
	/** 虚影是否还新鲜（超过 GHOST_TTL_MS 就淡掉）。 */
	ghostFresh?: boolean;
}

/** 把一段模型输出压成一行，去掉 markdown 标记与多余空白。 */
export function cleanGhost(text: string): string {
	return text
		.replace(/[`*_#>|]/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

