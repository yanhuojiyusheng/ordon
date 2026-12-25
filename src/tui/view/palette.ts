import {
	foregroundAnsi,
	oklchColor,
	type TerminalColorMode,
} from "@earendil-works/pi-tui";
import type { CellStyle } from "./canvas.js";
import { type StewardLanguage, pickLang, TXT } from "./text.js";
import type { ViewMessageKind } from "./types.js";

/** Minimal color interface compatible with the pi Theme, shared by production and unit tests. */
export interface ViewThemeLike {
	appearance?: "dark" | "light";
	getFgAnsi?(color: string): string;
	getBgAnsi?(color: string): string;
	getColorMode?(): TerminalColorMode;
}

/** 8 evenly spaced OKLCH hues, avoiding confusing pure red / pure gray. */
const DEPT_HUES = [205, 160, 295, 70, 250, 115, 25, 340] as const;

export interface ViewIcons {
	boss: string;
	manager: string;
	pool: string;
	system: string;
	worktree: string;
	tool: string;
	pending: string;
	spinner: readonly string[];
	sparkline: readonly string[];
	arrow: { up: string; down: string; left: string; right: string };
}

const UNICODE_ICONS: ViewIcons = {
	boss: "👑",
	manager: "★",
	pool: "⊞",
	system: "⚙",
	worktree: "🌿",
	tool: "🔧",
	pending: "⏳",
	spinner: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
	sparkline: [" ", "▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"],
	arrow: { up: "▲", down: "▼", left: "◀", right: "▶" },
};

const ASCII_ICONS: ViewIcons = {
	boss: "B",
	manager: "*",
	pool: "[P]",
	system: "#",
	worktree: "wt",
	tool: ">",
	pending: "!",
	spinner: ["|", "/", "-", "\\"],
	sparkline: [" ", ".", ":", "-", "=", "+", "*", "#", "@"],
	arrow: { up: "^", down: "v", left: "<", right: ">" },
};

export interface MessageVisual {
	style: CellStyle;
	dimStyle: CellStyle;
	lineChar: string;
	vertChar: string;
	headChar: string;
}

export interface StateVisual {
	icon: string;
	altIcon?: string;
	label: string;
	style: CellStyle;
	borderOverride?: CellStyle;
	dashed?: boolean;
}

export interface ViewPalette {
	ascii: boolean;
	appearance: "dark" | "light";
	mode: TerminalColorMode;
	icons: ViewIcons;
	fg(token: string): string;
	style(token: string, extra?: Omit<CellStyle, "fg">): CellStyle;
	/** Department name → foreground ANSI (an empty string means direct boss). */
	deptAnsi(deptName: string, allDeptNames: readonly string[]): string;
	deptStyle(deptName: string, allDeptNames: readonly string[], extra?: Omit<CellStyle, "fg">): CellStyle;
	roleStyle(role: string): CellStyle;
	stateVisual(state: string): StateVisual;
	messageVisual(kind: ViewMessageKind, ok?: boolean): MessageVisual;
	/** Dedicated system colors (for `⚙ steward` and system messages). */
	systemStyle(extra?: Omit<CellStyle, "fg">): CellStyle;
	/** Soft light-green style for model thinking blocks in the detail transcript. */
	thinkingStyle(extra?: Omit<CellStyle, "fg">): CellStyle;
}

/** Deterministic FNV-1a hash. */
function fnv1a(text: string): number {
	let hash = 2166136261;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	return hash >>> 0;
}

/**
 * Assign mutually distinct OKLCH hue indices to a department list (no duplicates at all within 8).
 * Names claim slots by hash first and defer to the next free slot in department order on collision.
 */
export function assignDepartmentHueIndices(deptNames: readonly string[]): Map<string, number> {
	const result = new Map<string, number>();
	const used = new Set<number>();
	for (const name of deptNames) {
		if (!name || result.has(name)) continue;
		const start = fnv1a(name) % DEPT_HUES.length;
		let chosen = start;
		if (used.size < DEPT_HUES.length) {
			for (let offset = 0; offset < DEPT_HUES.length; offset++) {
				const candidate = (start + offset) % DEPT_HUES.length;
				if (!used.has(candidate)) {
					chosen = candidate;
					break;
				}
			}
		}
		used.add(chosen);
		result.set(name, chosen);
	}
	return result;
}

export function createPalette(
	theme: ViewThemeLike | undefined,
	ascii = false,
	/** UI language: decides texts such as member state labels (defaults to en; zh reuses the legacy Chinese wording verbatim). */
	lang: StewardLanguage = "en",
): ViewPalette {
	const appearance: "dark" | "light" = theme?.appearance === "light" ? "light" : "dark";
	const mode: TerminalColorMode = theme?.getColorMode?.() ?? "truecolor";
	const icons = ascii ? ASCII_ICONS : UNICODE_ICONS;

	const fg = (token: string): string => {
		try {
			return theme?.getFgAnsi?.(token) ?? "";
		} catch {
			return "";
		}
	};

	const style = (token: string, extra?: Omit<CellStyle, "fg">): CellStyle => ({
		fg: fg(token) || undefined,
		...extra,
	});

	const deptAnsi = (deptName: string, allDeptNames: readonly string[]): string => {
		if (!deptName) return fg("muted");
		const map = assignDepartmentHueIndices(allDeptNames);
		const idx = map.get(deptName) ?? (fnv1a(deptName) % DEPT_HUES.length);
		const hue = DEPT_HUES[idx]!;
		const color = appearance === "dark" ? oklchColor(0.74, 0.12, hue) : oklchColor(0.52, 0.14, hue);
		try {
			return foregroundAnsi(color, mode);
		} catch {
			return fg("accent");
		}
	};

	const deptStyle = (deptName: string, allDeptNames: readonly string[], extra?: Omit<CellStyle, "fg">): CellStyle => ({
		fg: deptAnsi(deptName, allDeptNames) || undefined,
		...extra,
	});

	const systemStyle = (extra?: Omit<CellStyle, "fg">): CellStyle => ({
		fg: fg("customMessageLabel") || fg("accent") || undefined,
		italic: true,
		...extra,
	});

	let cachedThinkingFg: string | undefined;
	const thinkingStyle = (extra?: Omit<CellStyle, "fg">): CellStyle => {
		if (cachedThinkingFg === undefined) {
			const color = appearance === "dark" ? oklchColor(0.84, 0.1, 148) : oklchColor(0.56, 0.11, 148);
			try {
				cachedThinkingFg = foregroundAnsi(color, mode) || fg("success");
			} catch {
				cachedThinkingFg = fg("success");
			}
		}
		return {
			fg: cachedThinkingFg || undefined,
			...extra,
		};
	};

	const roleStyle = (role: string): CellStyle => {
		switch (role) {
			case "boss":
				return style("warning", { bold: true });
			case "manager":
				return style("accent", { bold: true });
			case "reviewer":
				return style("success");
			case "explorer":
				return { fg: fg("mdLink") || fg("accent") || undefined };
			default:
				return style("text");
		}
	};

	const stateVisual = (state: string): StateVisual => {
		switch (state) {
			case "running":
				return {
					icon: ascii ? "*" : "●",
					altIcon: ascii ? "o" : "◉",
					label: pickLang(lang, TXT.state.running),
					style: style("success", { bold: true }),
				};
			case "waiting":
				return {
					icon: ascii ? "~" : "◌",
					label: pickLang(lang, TXT.state.waiting),
					style: style("accent"),
				};
			case "stuck":
				return {
					icon: ascii ? "!" : "⚠",
					label: pickLang(lang, TXT.state.stuck),
					style: style("warning", { bold: true }),
					borderOverride: style("warning", { bold: true }),
				};
			case "interrupted":
				return {
					icon: ascii ? "?" : "◍",
					label: pickLang(lang, TXT.state.interrupted),
					style: style("warning"),
					borderOverride: style("warning"),
					dashed: true,
				};
			case "dead":
				return {
					icon: ascii ? "X" : "✖",
					label: pickLang(lang, TXT.state.dead),
					style: style("error", { bold: true }),
					borderOverride: style("error", { bold: true }),
				};
			case "stopped":
				return {
					icon: ascii ? "#" : "■",
					label: pickLang(lang, TXT.state.stopped),
					style: style("muted", { dim: true }),
					borderOverride: style("muted", { dim: true }),
				};
			default:
				return {
					icon: ascii ? "o" : "○",
					label: pickLang(lang, TXT.state.idle),
					style: style("dim"),
				};
		}
	};

	const messageVisual = (kind: ViewMessageKind, ok?: boolean): MessageVisual => {
		switch (kind) {
			case "user":
				return {
					style: style("text", { bold: true }),
					dimStyle: style("dim"),
					lineChar: ascii ? "-" : "─",
					vertChar: ascii ? "|" : "│",
					headChar: ascii ? "@" : "✉",
				};
			case "assign":
				return {
					style: style("accent", { bold: true }),
					dimStyle: style("accent", { dim: true }),
					lineChar: ascii ? "-" : "─",
					vertChar: ascii ? "|" : "│",
					headChar: ascii ? ">" : "▶",
				};
			case "talk":
				return {
					style: style("mdLink", { bold: true }),
					dimStyle: style("mdLink", { dim: true }),
					lineChar: ascii ? "-" : "─",
					vertChar: ascii ? "|" : "│",
					headChar: ascii ? "~" : "💬",
				};
			case "finish": {
				const token = ok === false ? "warning" : "success";
				return {
					style: style(token, { bold: true }),
					dimStyle: style(token, { dim: true }),
					lineChar: ascii ? "=" : "═",
					vertChar: ascii ? "|" : "│",
					headChar: ok === false ? (ascii ? "x" : "✕") : (ascii ? "v" : "✓"),
				};
			}
			case "receipt": {
				const token = ok === false ? "error" : "success";
				return {
					style: style(token, { bold: true }),
					dimStyle: style(token, { dim: true }),
					lineChar: ascii ? "-" : "─",
					vertChar: ascii ? "|" : "│",
					headChar: ok === false ? (ascii ? "x" : "✘") : (ascii ? "+" : "✔"),
				};
			}
			case "report":
				return {
					style: style("warning", { bold: true }),
					dimStyle: style("warning", { dim: true }),
					lineChar: ascii ? "-" : "─",
					vertChar: ascii ? "|" : "│",
					headChar: ascii ? "^" : "▲",
				};
			case "escalate":
				return {
					style: style("error", { bold: true }),
					dimStyle: style("error", { dim: true }),
					lineChar: ascii ? "-" : "╌",
					vertChar: ascii ? ":" : "┆",
					headChar: ascii ? "!" : "⇈",
				};
			case "note":
				return {
					style: style("muted"),
					dimStyle: style("dim"),
					lineChar: ascii ? "." : "┄",
					vertChar: ascii ? ":" : "┆",
					headChar: ascii ? "*" : "✎",
				};
			case "handover": {
				const color = fg("mdLink") || fg("accent") || undefined;
				return {
					style: { fg: color, bold: true },
					dimStyle: { fg: color, dim: true },
					lineChar: ascii ? "-" : "─",
					vertChar: ascii ? "|" : "│",
					headChar: ascii ? "~" : "⇄",
				};
			}
			case "roster": {
				const token = ok === false ? "warning" : "success";
				return {
					style: style(token, { bold: true }),
					dimStyle: style(token, { dim: true }),
					lineChar: ascii ? "." : "┄",
					vertChar: ascii ? ":" : "┆",
					headChar: ok === false ? (ascii ? "-" : "⊖") : (ascii ? "+" : "⊕"),
				};
			}
			case "system": {
				const st = systemStyle({ bold: true });
				return {
					style: st,
					dimStyle: systemStyle({ dim: true }),
					lineChar: ascii ? ":" : "┈",
					vertChar: ascii ? ":" : "┊",
					headChar: ascii ? "#" : "⚙",
				};
			}
		}
	};

	return {
		ascii,
		appearance,
		mode,
		icons,
		fg,
		style,
		deptAnsi,
		deptStyle,
		roleStyle,
		stateVisual,
		messageVisual,
		systemStyle,
		thinkingStyle,
	};
}

/** Build a 12-slot sparkline string from an array of activity counts. */
export function renderSparkline(buckets: readonly number[], icons: ViewIcons): string {
	const glyphs = icons.sparkline;
	const max = Math.max(1, ...buckets);
	return buckets
		.map((count) => {
			if (count <= 0) return glyphs[0]!;
			const level = Math.min(glyphs.length - 1, Math.max(1, Math.ceil((count / max) * (glyphs.length - 1))));
			return glyphs[level]!;
		})
		.join("");
}
