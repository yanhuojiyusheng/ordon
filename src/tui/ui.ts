import { CustomEditor, type ExtensionAPI, type ExtensionContext, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import type { Component, EditorComponent, EditorTheme, TUI } from "@earendil-works/pi-tui";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { StewardRuntime } from "../workflow/runtime.js";
import { bar, StewardFrame } from "./frame.js";
import { planTitle } from "../workflow/plan.js";
import { FOCUS_WINDOW_ROWS, focusWindow } from "./focus-log.js";
import { clipDisplay, displayWidth } from "../workflow/status.js";

type EditorFactory = (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => EditorComponent;

/** 底部至少留一行的状态行；更多成员时按需增长，最多这么多行。 */
const PANEL_KEY = "steward-panel";
const MAX_PANEL_ROWS = 12;

/**
 * 两次手动重绘的最小间隔（毫秒）。
 *
 * 成员吐字会一路刷面板（虚影），但一次重绘要重排整个聊天区；16ms ≈ 60fps，
 * 再快没有意义，再慢虚影就开始一顿一顿。
 */
const RENDER_MIN_GAP_MS = 16;
/** 右侧「虚影」占的宽度比例：再宽就把成员信息挤没了。 */
const GHOST_RATIO = 0.6;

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
 * 上沿 `┏ steward · <任务> ━ esc 退出 ┓` 与两侧竖线由 `StewardFrame`（overlay）铺满，
 * 底部 footer 变成 `成员行…` + `┗ N 成员 · M 运行中 ━ esc 退出 ┛`，编辑器边框染成 accent 色。
 * chat 区内容本身不动（不逐条加竖线）。退出时三处一起还原。
 */
export class StewardUI {
	private active = false;
	private tui: TUI | undefined;
	private previousEditor: EditorFactory | undefined;
	/** boss 亲自动手的临时警示（15 秒后消失）。 */
	private warning: string | undefined;
	private warningTimer: ReturnType<typeof setTimeout> | undefined;
	/** 整屏外壳（上沿 + 两侧竖线）。 */
	private frame: StewardFrame | undefined;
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

	/** 退出模式：还原编辑器与面板、拆掉外壳；boss 会话保持在线。 */
	exit(): void {
		if (!this.active) return;
		this.active = false;
		this.frame?.clear();
		const ctx = this.getCtx();
		if (!ctx) return;
		ctx.ui.setWidget(PANEL_KEY, undefined);
		ctx.ui.setFooter(undefined);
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
		const head = `steward · ${rows.length} 成员 · ${running} 运行中 · 对话对象 ${who}`;
		ctx.ui.setStatus("steward", this.warning ? `${head} · ${this.warning}` : head);
		// 边框与外壳标题一起换色/换字：焦点变化必须一眼可见，否则用户会在错的人身上打字。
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
			this.frame?.mount(tui);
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

		// 外壳：上沿 + 左右两条竖线，铺满整个可视区（google-chat 那种整屏框）。
		// 竖线只能用 overlay 画——widget 只能贴在编辑器上下，header 滚出可视区就没了。
		const paint = (text: string) => {
			try {
				return ctx.ui.theme.fg("accent", text);
			} catch {
				return text;
			}
		};
		this.frame = new StewardFrame({
			left: () => {
				const focus = this.runtime.focus;
				if (focus) {
					const row = this.runtime.lines().find((r) => r.name === focus);
					return ` steward › ${row ? `${row.codename}(${row.name})` : focus} `;
				}
				const title = planTitle(this.runtime.currentDraft, this.runtime.currentTask);
				return title ? ` steward · ${title} ` : " steward · boss ";
			},
			right: () => " esc 退出 ",
			paint,
		});

		// 成员面板贴编辑器上方：右下角那块被 pi 自己的 hint 占着（「激活 Windows」那种），
		// 放 footer 里会和它抢位置，所以面板走 widget，footer 只留一行底框收口。
		ctx.ui.setWidget(
			PANEL_KEY,
			(tui, theme) => {
				this.tui = tui;
				this.frame?.sync(tui);
				return new StewardPanel(this.runtime, theme, () => this.frame?.sync(this.tui as TUI));
			},
			{ placement: "aboveEditor" },
		);

		// 下沿：footer 永远在屏幕最底，正好收口。
		ctx.ui.setFooter((tui, theme) => {
			this.tui = tui;
			this.frame?.sync(tui);
			return new StewardFooter(this.runtime, theme, () => this.frame?.sync(this.tui as TUI));
		});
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
 * 成员面板（贴在编辑器上方）：每行一个成员，右边用 dim 色显示它的最新输出。
 *
 * 为什么占着右边一大片：用户想知道「这家伙现在到底在干什么」，光看 running/tool 不够；
 * 但**不能占满整行**——模型输出是一整段话，铺满会把面板撑成一堵墙。
 * 所以裁到 60% 宽度、单行、去换行，超长用 `…` 截断，颜色用 dim（比成员名更淡，像"虚影"）。
 *
 * 为什么不做成动画/打字机：面板每 15 秒才重绘一次（见 setInterval），做成逐字浮现也看不出来；
 * 真要流畅就得每来一个 token 就 requestRender，那会把整个 TUI 拖慢。
 */
export class StewardPanel implements Component {
	constructor(
		private readonly runtime: StewardRuntime,
		private readonly theme: Theme,
		/** 每帧调一次：窗口尺寸变了就把框线重挂成新高度。 */
		private readonly keepFrame?: () => void,
	) {}

	render(width: number): string[] {
		this.keepFrame?.();
		const paint = (color: string, text: string) => {
			try {
				return this.theme.fg(color as never, text);
			} catch {
				return text;
			}
		};
		const rows = this.runtime.lines();
		const out: string[] = [];

		// 聚焦某个成员时，面板先铺他的实时窗口：固定高度、内容往上滚。
		//
		// 为什么固定高度：面板矮一行，pi 的 alt-screen 就要整屏重算布局，
		// 屏幕上表现为「闪一下」。高度恒定 ⇒ 每次重绘只有文字在变，看着才是滚动。
		const focus = this.runtime.focus;
		const focused = focus ? rows.find((row) => row.name === focus) : undefined;
		if (focused) {
			const { icon, color } = stateStyle(focused.state);
			const tool = focused.currentTool ? ` · ${focused.currentTool}` : "";
			// M9：宽度一律按显示宽度算（中文两列），并且裁掉就真的裁掉 —— 超宽的
			// 行在窄终端上会被终端自己折行，面板高度就跟着变，整屏开始闪。
			out.push(paint(color, clipDisplay(`┃${icon} ${focused.codename}(${focused.name}) · ${focused.role}/${focused.department || "boss 直属"} · ${focused.state}${tool}`, width)));
			// 正文固定 `FOCUS_WINDOW_ROWS` 行：行数一变 alt-screen 就要整屏重排，屏幕会闪。
			// 标记放第 2 列（`┃▸ ` = 正在写的这一句，`┃  ` = 已经说完的），两种前缀等宽，
			// 所以新内容从底部顶上来时，上面的行只是往上挪，不是重排。
			// 正文可用的显示宽度：整行宽度 - `┃▸ ` 前缀（3 列）。
			const room = Math.max(8, width - 3);
			const win = focusWindow(
				focused.recent ?? [],
				focused.lastText,
				FOCUS_WINDOW_ROWS,
				room,
				focused.currentTool
					? `$ ${focused.currentTool}`
					: focused.state === "running"
						? "… 正在思考（还没有输出）"
						: undefined,
			);
			win.lines.forEach((line, index) => {
				// 第一行兼作「卷走了多少」的提示；正在写的最后一行用正常亮度，一眼看出还在动。
				const isLive = win.live && index === win.lines.length - 1;
				let text = line;
				if (index === 0 && win.hidden > 0) text = line ? `↑ ${win.hidden} 行 · ${line}` : `↑ ${win.hidden} 行`;
				const prefix = isLive && text ? "┃▸ " : "┃  ";
				const body = isLive ? text : paint("dim", text);
				out.push(paint("dim", prefix) + clipDisplay(body, room));
			});
			out.push(paint("dim", clipDisplay(`┃ ${"─".repeat(Math.max(0, width - 3))}`, width)));
			const others = rows.filter((row) => row.name !== focus);
			if (others.length > 0) {
				const brief = others.map((row) => `${stateStyle(row.state).icon} ${row.codename}(${row.name}) ${row.state}`).join("   ");
				out.push(paint("muted", clipDisplay(`┃ ${brief}`, width)));
			}
			return out;
		}

		// 成员行：代号（名字）· 角色/部门 · 状态 · 工具 | 右边 dim 色显示最新一句输出。
		// 样式（颜色）在这里加，宽度分配交给 panelRow，保证与单测断言的是同一份算法。
		const visible = rows.slice(0, MAX_PANEL_ROWS);
		for (const row of visible) {
			const { icon, color } = stateStyle(row.state);
			const raw = `┃${icon} ${headOf(row, icon)}`;
			// 窄终端（单测按 40 列）时，左边的信息本身就可能超宽：先裁它，
			// 剩下的才给右边虚影。以前只有虚影被裁，行总宽会超出去（M9）。
			const head = clipDisplay(raw, Math.max(1, width - 1));
			const ghostRoomLeft = Math.max(0, width - 1 - displayWidth(head));
			const ghost =
				row.lastText && row.ghostFresh !== false
					? clipDisplay(cleanGhost(row.lastText), Math.min(ghostRoomLeft, ghostRoom(row, width, head)))
					: "";
			const used = displayWidth(head) + displayWidth(ghost);
			out.push(paint(color, head + " ".repeat(Math.max(0, width - 1 - used))) + paint("dim", ghost));
		}
		if (rows.length > visible.length) {
			out.push(paint("dim", clipDisplay(`┃… 另有 ${rows.length - visible.length} 名成员`, width)));
		}
		if (rows.length === 0) {
			out.push(paint("muted", clipDisplay("┃ 还没有成员 · 让 boss 先出编制计划再招人", width)));
		}
		return out;
	}

	invalidate(): void {}
}

/** 底框一行：`┗ steward · N 成员 · M 运行中 ━ esc 退出 ┛`。 */
export class StewardFooter implements Component {
	constructor(
		private readonly runtime: StewardRuntime,
		private readonly theme: Theme,
		/** 每帧调一次：窗口尺寸变了就把竖线重挂成新高度。 */
		private readonly keepFrame?: () => void,
	) {}

	render(width: number): string[] {
		this.keepFrame?.();
		const paint = (color: string, text: string) => {
			try {
				return this.theme.fg(color as never, text);
			} catch {
				return text;
			}
		};
		const rows = this.runtime.lines();
		const running = rows.filter((row) => row.state === "running").length;
		const left = ` steward · ${rows.length} 成员 · ${running} 运行中 `;
		const right = " esc 退出 ";
		return width > 2 ? [paint("accent", bar(width, left, right, "bottom"))] : [];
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

/** 定宽列：超了截断并补省略号，不够补空格。 */
function col(text: string, width: number): string {
	const cut = truncateToWidth(text, width, "…");
	return cut + " ".repeat(Math.max(0, width - visibleWidth(cut)));
}

/**
 * 面板左半边（不含 `┃● `）：`阿岩(yan)            worker/core        running · bash`。
 *
 * 每一列都定宽截断，列与列之间留 `COL_GAP` 个空格：以前直接贴着排，
 * 名字一长就渲染成 `小满(project-su…worker/survey`，看着像一整串。
 *
 * 名字列给到 20 格：`小满(project-survey)` 这类「代号 + 长 name」是最常见的样式，
 * 16 格会把 name 截成 `project-su…`（实测截图就是这样）。
 */


export const NAME_COL = 20;
export const ROLE_COL = 20;
export const STATE_COL = 9;
/** 列间距：两格，够把 `)` 和 `/` 分开，又不至于挤掉右边的虚影。 */
export const COL_GAP = 2;

export function headOf(row: PanelRow, _icon?: string): string {
	const tool = row.currentTool ? ` · ${row.currentTool}` : "";
	const gap = " ".repeat(COL_GAP);
	return `${col(`${row.codename}(${row.name})`, NAME_COL)}${gap}${col(`${row.role}/${row.department || "boss 直属"}`, ROLE_COL)}${gap}${col(row.state, STATE_COL)}${tool}`;
}

/** 一个成员行右侧虚影能用的宽度：先保证左侧信息，再按比例给虚影。 */
export function ghostRoom(row: PanelRow, width: number, head = `┃● ${headOf(row, "●")}`): number {
	const headWidth = Math.min(visibleWidth(head), Math.max(0, width - 1));
	return Math.min(Math.max(0, width - 1 - headWidth), Math.floor(width * GHOST_RATIO));
}

/**
 * 一整行面板（左信息 + 右虚影），单测按它断言宽度。
 *
 * 宽度分配：先保证左侧信息（代号/角色/状态/工具）完整，剩下的才给虚影；
 * 窄屏上虚影最多占 `GHOST_RATIO`，宽屏上也不超过信息之后剩下的空间。
 */
export function panelRow(row: PanelRow, width: number, icon = "●"): string {
	const head = `┃${icon} ${headOf(row, icon)}`;
	const headWidth = Math.min(visibleWidth(head), Math.max(0, width - 1));
	const ghostWidth = ghostRoom(row, width, head);
	const pad = " ".repeat(Math.max(1, width - 1 - headWidth - ghostWidth));
	const ghost =
		row.lastText && row.ghostFresh !== false ? truncateToWidth(cleanGhost(row.lastText), ghostWidth, "…") : "";
	return truncateToWidth(head, headWidth, "") + pad + ghost;
}

/** 把一段模型输出压成一行，去掉 markdown 标记与多余空白。 */
export function cleanGhost(text: string): string {
	return text
		.replace(/[`*_#>|]/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

