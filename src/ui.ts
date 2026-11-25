import { CustomEditor, type ExtensionAPI, type ExtensionContext, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import type { Component, EditorComponent, EditorTheme, TUI } from "@earendil-works/pi-tui";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { StewardRuntime } from "./runtime.js";

type EditorFactory = (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => EditorComponent;

const PANEL_KEY = "steward-panel";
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

/** 把左右两段文字塞进一条带填充字符的横线。 */
function fitLine(left: string, right: string, width: number, fill = "─"): string {
	if (width <= 0) return "";
	const leftWidth = visibleWidth(left);
	const rightWidth = visibleWidth(right);
	if (leftWidth + rightWidth + 2 > width) {
		return truncateToWidth(left, width, "");
	}
	const gap = width - leftWidth - rightWidth - 2;
	return `${left}${fill.repeat(gap)}${right}`;
}

/**
 * steward 模式的界面层。
 *
 * 前台会话本身就是 boss，因此「进入模式」只改外观与提示注入：
 * 编辑框换成彩色粗边框、横幅显示当前状态、编辑器下方挂成员面板；退出即全部还原。
 */
export class StewardUI {
	private active = false;
	private tui: TUI | undefined;
	private previousEditor: EditorFactory | undefined;
	private banner = "";
	/** boss 亲自动手的临时警示（15 秒后消失）。 */
	private warning: string | undefined;
	private warningTimer: ReturnType<typeof setTimeout> | undefined;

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
		if (task) this.banner = task;
		if (!this.active) {
			this.active = true;
			this.apply();
		}
		this.refresh();
		if (task) this.pi.sendUserMessage(task);
	}

	/** 退出模式：还原编辑器与面板；boss 会话保持在线。 */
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
		const banner = () => this.banner;
		const escape = () => {
			if (this.runtime.busy()) return false;
			this.exit();
			return true;
		};

		const themeOf = () => ctx.ui.theme;
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			this.tui = tui;
			return new StewardEditor(tui, theme, keybindings, {
				banner,
				escape,
				themeOf,
				blocked: () => this.runtime.busy(),
			});
		});

		ctx.ui.setWidget(
			PANEL_KEY,
			(tui, theme) => {
				this.tui = tui;
				return new StewardPanel(this.runtime, theme);
			},
			{ placement: "belowEditor" },
		);
	}
}

/** 带彩色粗边框与横幅的编辑框。 */
export class StewardEditor extends CustomEditor {
	private readonly banner: () => string;
	private readonly escape: () => boolean;
	private readonly themeStyle: EditorTheme;
	private readonly blocked: () => boolean;

	constructor(
		tui: TUI,
		theme: EditorTheme,
		keybindings: KeybindingsManager,
		options: { banner: () => string; escape: () => boolean; themeOf: () => Theme; blocked: () => boolean },
	) {
		super(tui, theme, keybindings, { paddingX: 0 });
		this.themeStyle = theme;
		this.banner = options.banner;
		this.escape = options.escape;
		this.blocked = options.blocked;
		// 边框换成主题 accent 色，一眼能看出还在 steward 模式里。
		this.borderColor = (text: string) => {
			try {
				return options.themeOf().fg("accent", text);
			} catch {
				return this.themeStyle.borderColor(text);
			}
		};
	}

	/** esc 被拦住时横幅上要说明原因，否则用户会以为键坏了。 */
	private escapeBlocked(): boolean {
		return this.blocked();
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape")) {
			// 有人在跑就不退出：按键被吞掉（不能落到 CustomEditor，否则会触发它自己的退出），
			// 横幅上写着「（有人在跑）」，要强行退用 /steward exit。
			this.escape();
			return;
		}
		super.handleInput(data);
	}

	render(width: number): string[] {
		const lines = super.render(width);
		if (lines.length < 2 || width < 8) return lines;

		const title = this.banner() ? ` steward · ${this.banner()} ` : " steward · boss ";
		const hint = ` esc 退出${this.escapeBlocked() ? "（有人在跑）" : ""} `;
		lines[0] = fitLine(title, hint, width - 2, "━");
		lines[0] = `┏${lines[0]}┓`;
		lines[lines.length - 1] = `┗${"━".repeat(width - 2)}┛`;
		return lines;
	}
}

/** 成员状态面板，挂在编辑器下方。 */
export class StewardPanel implements Component {
	constructor(
		private readonly runtime: StewardRuntime,
		private readonly theme: Theme,
	) {}

	render(width: number): string[] {
		const rows = this.runtime.lines();
		const paint = (color: string, text: string) => this.theme.fg(color as never, text);

		if (rows.length === 0) {
			return [truncateToWidth(paint("muted", " 暂无成员 · 让 boss 调用 hire 招人"), width, "")];
		}

		const visible = rows.slice(0, MAX_PANEL_ROWS);
		const out = visible.map((row) => {
			const { icon, color } = stateStyle(row.state);
			const tool = row.currentTool ? ` · ${row.currentTool}` : "";
			const name = row.name.padEnd(12);
			const dept = row.department.padEnd(10);
			const state = row.state.padEnd(8);
			return truncateToWidth(paint(color, ` ${icon} ${name}${dept}${state}${tool}`), width, "");
		});
		if (rows.length > visible.length) {
			out.push(truncateToWidth(paint("dim", ` … 另有 ${rows.length - visible.length} 名成员`), width, ""));
		}
		return out;
	}

	invalidate(): void {}
}
