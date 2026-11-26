/**
 * steward 模式的「整屏幕」外壳：上沿一行、左右两条竖线铺满可视区，下沿由 footer 画。
 *
 * 为什么用 overlay 而不是 widget/header：
 *   - 聊天区（chatContainer）是 pi 的私有字段，扩展改不到；逐条消息加竖线会破坏 markdown
 *     （表格/标题/代码围栏全部退化成段落）。
 *   - `setHeader` 是会话开头的横幅，内容滚上去后就不在可视区里；`setWidget` 只能贴在编辑器上下。
 *   - 唯一能盖在任何内容上面的公开 API 是 `TUI.showOverlay`，它按「每行一个字符」的窄条
 *     画两侧竖线时不会挡住输入（`nonCapturing` 不抢焦点）。
 *
 * 分工：上沿 + 两侧竖线在这里；下沿 `┗━ … ┛` 和成员行在 footer 里（footer 永远在屏幕最底）。
 * 竖线只画 rows-2 行（从第 2 行起），避免盖住 footer 的下沿。
 */
import type { Component, OverlayHandle, TUI } from "@earendil-works/pi-tui";

/** 一条竖线：渲染成 N 行同样的字符。 */
function rail(rows: number, line: string): Component {
	return {
		render(): string[] {
			return Array.from({ length: Math.max(0, rows) }, () => line);
		},
		invalidate(): void {},
	};
}

/** 一条横线：`┏ label ━━━ right ┓`。 */
export function bar(width: number, left: string, right: string, corner: "top" | "bottom"): string {
	const inner = width - 2;
	if (inner <= 0) return "";
	const l = left.length;
	const r = right.length;
	if (l + r + 2 > inner) {
		const cut = Math.max(0, inner - r - 1);
		const body = `${left.slice(0, cut)}${"━".repeat(Math.max(0, inner - cut - r))}${right}`;
		return `${corner === "top" ? "┏" : "┗"}${body}${corner === "top" ? "┓" : "┛"}`;
	}
	const gap = inner - l - r;
	return `${corner === "top" ? "┏" : "┗"}${left}${"━".repeat(gap)}${right}${corner === "top" ? "┓" : "┛"}`;
}

/** 上沿/竖线的绘制参数。 */
export interface FrameText {
	/** 上沿左边那段（` steward · <任务> `）。 */
	left(): string;
	/** 上沿右边那段（` esc 退出 `）。 */
	right(): string;
	/** 给一条线着色。 */
	paint(text: string): string;
}

/**
 * 管住上沿与两条竖线的生命周期。
 *
 * 所有方法都幂等：TUI 重建（改窗口大小、切换模式）后旧 handle 会失效，
 * 调用方只要在渲染路径上再调一次 `mount()` 就会按新尺寸重新挂上。
 */
export class StewardFrame {
	private handles: OverlayHandle[] = [];
	private signature = "";

	constructor(private readonly text: FrameText) {}

	/** 挂上（或按当前尺寸重挂）外壳。可以在每帧调用。 */
	mount(tui: TUI): void {
		const rows = tui.terminal.rows || 24;
		const columns = tui.terminal.columns || 80;
		const signature = `${columns}x${rows}`;
		if (this.handles.length > 0 && signature === this.signature) return;
		this.clear();
		this.signature = signature;
		const railRows = Math.max(0, rows - 2);
		if (railRows <= 0) return;

		const line = this.text.paint("┃");
		const top: Component = {
			render: (width: number) => [this.text.paint(bar(width, this.text.left(), this.text.right(), "top"))],
			invalidate: () => {},
		};
		const shared = { maxHeight: "100%", margin: 0, nonCapturing: true } as const;
		try {
			this.handles = [
				tui.showOverlay(top, { ...shared, width: "100%", row: 0, col: 0, maxHeight: 1 }),
				tui.showOverlay(rail(railRows, line), { ...shared, width: 1, row: 1, col: 0 }),
				tui.showOverlay(rail(railRows, line), { ...shared, width: 1, row: 1, col: "100%" }),
			];
		} catch {
			// TUI 已经换掉了：下次渲染再挂。
			this.handles = [];
		}
	}

	/** 尺寸变了就重画。 */
	sync(tui: TUI): void {
		this.mount(tui);
	}

	/** 拆掉外壳（退出模式时调）。 */
	clear(): void {
		for (const handle of this.handles) {
			try {
				handle.hide();
			} catch {
				// 已经失效，忽略。
			}
		}
		this.handles = [];
		this.signature = "";
	}
}
