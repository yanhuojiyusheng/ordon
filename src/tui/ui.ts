import { CustomEditor, type ExtensionAPI, type ExtensionContext, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import type { Component, EditorComponent, EditorTheme, TUI } from "@earendil-works/pi-tui";
import { matchesKey, replaceControlCharacters, sliceByColumn, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { departmentLabel, departmentOf, numberedRoster } from "../team/department.js";
import { messageFrom, type StewardRuntime } from "../workflow/runtime.js";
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
		if (task) this.pi.sendUserMessage(messageFrom("user", task));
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

		// 成员名单和状态都画在输入框上方。
		ctx.ui.setWidget(
			PANEL_KEY,
			(tui, theme) => {
				this.tui = tui;
				return new StewardPanel(this.runtime, theme, () => this.renderPanel(PREVIEW_FRAME_MS));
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

/** 输入框上方的团队概览、成员预览和聚焦日志。 */
export class StewardPanel implements Component {
	private previews = new Map<string, { end: number; nextFrameAt: number; text: string }>();

	constructor(
		private readonly runtime: StewardRuntime,
		private readonly theme: Theme,
		private readonly requestFrame?: () => void,
	) {}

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

		const who = focused ? `${focused.codename}(${focused.name})` : "boss";
		const task = width >= NARROW_COLUMNS ? this.runtime.currentTask : undefined;
		const head = ` steward · 对话对象 ${who} · ${rows.length} 人 · ${running.length} 运行${task ? ` · ${task}` : ""}`;
		out.push(paint("accent", rule(width, ` ${head} `, " esc 退出 ")));

		if (focused) {
			if (width < NARROW_COLUMNS) return out;
			const { icon, color } = stateStyle(focused.state);
			const tool = focused.currentTool ? ` · ${focused.currentTool}` : "";
			out.push(
				paint(
					color,
					clipDisplay(`${icon} ${focused.codename}(${focused.name}) · ${focused.role}/${focused.department || "boss 直属"} · ${focused.state}${tool}`, width),
				),
			);
			const prefix = "  ";
			const room = width - prefix.length;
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
		const shown = [...groups.values()].flat().slice(0, MAX_PANEL_ROWS);
		const visibleNames = new Set(shown.map(({ member }) => member.name));
		for (const name of this.previews.keys()) {
			if (!visibleNames.has(name)) this.previews.delete(name);
		}
		if (!shown.length) out.push(paint("muted", clipDisplay(" 还没有成员 · 让 boss 先出编制计划再招人", width)));

		const previewWidth = Math.max(0, Math.min(Math.floor(width * 0.55), width - 38));
		const memberWidth = previewWidth ? width - previewWidth - 2 : width;
		let animating = false;
		let department: string | undefined;
		for (const { member: row, number } of shown) {
			const group = departmentOf(row);
			if (groups.size > 1 && group !== department) {
				out.push(paint("muted", clipDisplay(` ${departmentLabel(row)}`, width)));
				department = group;
			}
			const { icon, color } = stateStyle(row.state);
			const role = memberWidth >= 25 ? ` · ${row.role}` : "";
			const status = truncateToWidth(`${role} · ${row.state}`, Math.max(1, memberWidth - 1));
			const name = truncateToWidth(` ${number}. ${icon} ${row.codename}(${row.name})`, Math.max(1, memberWidth - visibleWidth(status)));
			const toolRoom = memberWidth - visibleWidth(name) - visibleWidth(status);
			const tool = row.currentTool && toolRoom >= 8
				? truncateToWidth(` · ${replaceControlCharacters(stripTerminalSequences(row.currentTool))}`, toolRoom)
				: "";
			const prefix = paint("success", name) + paint(color, status + tool);
			if (!row.preview) this.previews.delete(row.name);
			if (!row.preview || !previewWidth) {
				out.push(prefix);
				continue;
			}
			const { text: tail, pending } = this.advancePreview(row.name, row.preview, previewWidth, now);
			animating ||= pending;
			const space = Math.max(0, width - previewWidth - visibleWidth(prefix));
			const padding = " ".repeat(previewWidth - visibleWidth(tail));
			out.push(prefix + " ".repeat(space) + paint("dim", padding + tail));
		}
		if (animating) this.requestFrame?.();
		const hidden = rows.length - shown.length;
		if (hidden > 0) out.push(paint("dim", clipDisplay(` … 另有 ${hidden} 位成员（/steward status 看全部）`, width)));
		return out;
	}

	private advancePreview(name: string, preview: NonNullable<PanelRow["preview"]>, width: number, now: number): { text: string; pending: boolean } {
		const { start } = preview;
		const text = preview.text.trimEnd();
		let state = this.previews.get(name);
		if (!state || state.end > start + preview.text.length) {
			state = { end: start, nextFrameAt: 0, text: "" };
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
		return { text: state.text, pending: state.end < start + text.length };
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
	preview?: { text: string; start: number };
}

/** 把一段模型输出压成一行，去掉 markdown 标记与多余空白。 */
export function cleanGhost(text: string): string {
	return flattenPreview(text).trim();
}

