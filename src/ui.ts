import { CustomEditor, type ExtensionAPI, type ExtensionContext, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import type { Component, EditorComponent, EditorTheme, TUI } from "@earendil-works/pi-tui";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { StewardRuntime } from "./runtime.js";
import { bar, StewardFrame } from "./frame.js";

type EditorFactory = (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => EditorComponent;

/** 底部至少留一行的状态行；更多成员时按需增长，最多这么多行。 */
const MAX_PANEL_ROWS = 12;

function stateStyle(state: string): { icon: string; color: string } {
	switch (state) {
		case "running":
			return { icon: "●", color: "accent" };
		case "waiting":
			return { icon: "◐", color: "muted" };
		case "stuck":
			return { icon: "!", color: "warning" };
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

	/** 状态变化后重绘面板与状态行。 */
	refresh(): void {
		if (!this.active) return;
		const ctx = this.getCtx();
		if (!ctx) return;
		const rows = this.runtime.lines();
		const running = rows.filter((row) => row.state === "running").length;
		const head = `steward · ${rows.length} 成员 · ${running} 运行中`;
		ctx.ui.setStatus("steward", this.warning ? `${head} · ${this.warning}` : head);
		this.tui?.requestRender();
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
			return new StewardEditor(tui, theme, keybindings, { escape, themeOf });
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
			left: () => (this.runtime.currentTask ? ` steward · ${this.runtime.currentTask} ` : " steward · boss "),
			right: () => " esc 退出 ",
			paint,
		});

		// 下沿 + 成员行：footer 永远在屏幕最底，正好收口。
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

	constructor(
		tui: TUI,
		theme: EditorTheme,
		keybindings: KeybindingsManager,
		options: { escape: () => boolean; themeOf: () => Theme },
	) {
		super(tui, theme, keybindings, { paddingX: 0 });
		this.themeStyle = theme;
		this.escape = options.escape;
		// 边框换成主题 accent 色，一眼能看出还在 steward 模式里。
		this.borderColor = (text: string) => {
			try {
				return options.themeOf().fg("accent", text);
			} catch {
				return this.themeStyle.borderColor(text);
			}
		};
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape")) {
			// 无论有没有人在跑，esc 都只退出 steward 模式（不落到 CustomEditor，
			// 否则会触发 pi 自己的退出流程）。后台任务不受影响。
			this.escape();
			return;
		}
		super.handleInput(data);
	}

	render(width: number): string[] {
		// 只保留编辑器自己的边框（accent 色）。壳的上下沿由 header/footer 画，
		// 这里不再叠加第二层框，否则会出现「双框」。
		return super.render(width);
	}
}

/** 下边框 + 成员面板：成员行在上，最后一行是 `┗━ … ┛`。 */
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
		const out: string[] = [];

		// 成员行：代号（名字）· 部门 · 状态 · 当前工具。
		const visible = rows.slice(0, MAX_PANEL_ROWS);
		for (const row of visible) {
			const { icon, color } = stateStyle(row.state);
			const who = `${row.codename}(${row.name})`.padEnd(16);
			const dept = `[${row.department}]`.padEnd(12);
			const tool = row.currentTool ? ` · ${row.currentTool}` : "";
			out.push(paint(color, truncateToWidth(`┃${icon} ${who}${dept}${row.state.padEnd(8)}${tool}`, width, "")));
		}
		if (rows.length > visible.length) {
			out.push(paint("dim", truncateToWidth(`┃… 另有 ${rows.length - visible.length} 名成员`, width, "")));
		}
		if (rows.length === 0) {
			out.push(paint("muted", truncateToWidth("┃ 还没有成员 · 让 boss 先出编制计划再招人", width, "")));
		}

		// 底部边框一行：任务进度摘要 + esc 提示。
		const left = ` steward · ${rows.length} 成员 · ${running} 运行中 `;
		const right = " esc 退出 ";
		if (width > 2) out.push(paint("accent", bar(width, left, right, "bottom")));
		return out;
	}

	invalidate(): void {}
}
