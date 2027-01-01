import { CustomEditor, type ExtensionAPI, type ExtensionContext, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import type { Component, EditorComponent, EditorTheme, TUI } from "@earendil-works/pi-tui";
import { matchesKey } from "@earendil-works/pi-tui";
import { messageFrom, type OrdonRuntime } from "../workflow/runtime.js";
import { formatBossFaultLabel } from "../workflow/boss-fault.js";
import { planCounts, type TaskPlanSnapshot } from "../workflow/task-plan.js";
import { FOCUS_WINDOW_ROWS, FocusRowCountCache, focusWindow } from "./focus-log.js";
import { GUTTER, type Seg, segLine, segWidth } from "./frame.js";
import { clipDisplay, flattenPreview } from "../workflow/status.js";
import { redactCommandSecrets } from "../workflow/report.js";
import { type BilingualText, pickLang, type OrdonLanguage } from "../i18n/index.js";
import { summarizeTuiError } from "./fault.js";
import { sanitizeCellText } from "./view/canvas.js";

type EditorFactory = (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => EditorComponent;

const PANEL_KEY = "ordon-panel";
/** The degraded status row needs at least this many columns for the reason: any narrower and only half a `TeamError: …` shows, which is worse than showing nothing. */
const MIN_REASON_COLS = 16;
/** The boss plan box occupies at most 9 rows (title + the `plan` tool's 8-step limit); the status row takes another row. */
const MAX_PANEL_ROWS = 9;
/** On narrow terminals the focus log collapses and the status row drops the task name, keeping only the target and the counts. */
const NARROW_COLUMNS = 60;

/**
 * Where the UI copy's language comes from: the real runtime always has `config` (`DEFAULT_CONFIG.language` defaults
 * to `en`).
 *
 * Read fresh every frame, never cached: after `/ordon settings` changes the language, `runtime.config` refreshes in
 * place and the next frame picks it up.
 */
function langOf(runtime: Pick<OrdonRuntime, "config">): OrdonLanguage {
	return runtime.config.language;
}

/**
 * Constant copy for the panel / prompt rows (the `zh` side is byte-identical to before the migration).
 *
 * Same convention as `roleLabel`/`departmentLabel`: the optional `lang` argument defaults to `zh` to keep the old
 * behavior, while the real assembly point (`OrdonUI`) passes `config.language` explicitly every frame.
 */
const TEXT = {
	/** Prompt shown when ordon mode is entered from a non-interactive session. */
	needTui: { en: "ordon UI requires interactive mode (remove -p)", zh: "ordon 界面需要交互模式（去掉 -p）" },
	escExit: { en: "esc exit", zh: "esc 退出" },
	escInterrupt: { en: "esc interrupt", zh: "esc 中断" },
	teamReadFailed: { en: "team data read failed", zh: "团队数据读取失败" },
	talkingToLabel: { en: "talking to ", zh: "对话对象 " },
	reasonPrefix: { en: " · reason: ", zh: " · 原因: " },
	switchBackBoss: { en: "/ordon switch boss back to boss", zh: "/ordon switch boss 回到 boss" },
	bossPlan: { en: "boss plan", zh: "boss 计划" },
	bossDirect: { en: "Boss direct", zh: "boss 直属" },
	thinking: { en: "… thinking (no output yet)", zh: "… 正在思考（还没有输出）" },
} as const satisfies Record<string, BilingualText>;

/**
 * Minimum interval between two manual redraws (milliseconds).
 *
 * One redraw re-lays out the whole terminal (chat area + widgets); 100ms (~10fps) keeps streaming smooth
 * without starving the Node.js event loop or keyboard input when 10+ members stream concurrently.
 */
const RENDER_MIN_GAP_MS = 100;
/**
 * Minimum interval between passive Boss-page status-bar redraws (milliseconds).
 *
 * When focused on Boss (`focus === undefined`), `tui.requestRender()` re-lays out Pi's entire conversation
 * history (which can grow to thousands of messages over multi-hour sessions). Throttling passive background
 * count updates (`running`, `bgRunning`) to 1s prevents background member churn from saturating the single
 * foreground Node.js thread while keeping explicit focus/attach interactions instant.
 */
const BOSS_PASSIVE_RENDER_MIN_GAP_MS = 1_000;

/** The optional probes on the host context that relate to "busy or not" (different pi versions expose different fields). */
export interface BossProbe {
	signal?: AbortSignal;
	isIdle?: () => boolean;
	hasPendingMessages?: () => boolean;
}

/**
 * "Is it busy right now" is extracted on its own so it can be unit-tested (the UI itself needs a TTY and cannot run
 * for real).
 *
 * @param probe host context (only a few optional probes are used)
 * @param bossState boss state from the team state file
 */
export function bossIsBusy(probe: BossProbe, bossState: string | undefined): boolean {
	try {
		// `signal` must stay inside the try: this host getter calls `runner.assertActive()` first
		// (`dist/core/extensions/runner.js`), so after `/reload` or `ctx.newSession()` the old ctx
		// is stale and throws on read. The throw site above (`focusedComponent.handleInput` in
		// `dist/tui/tui.js`) has no try/catch, so it would escape all the way to stdin.
		// Older versions lack this field; `undefined` means "none", and the checks below decide.
		if (probe.signal !== undefined) return true;
		if (typeof probe.isIdle === "function" && probe.isIdle() === false) return true;
		if (typeof probe.hasPendingMessages === "function" && probe.hasPendingMessages() === true) return true;
	} catch {
		// A throwing probe counts as not busy: falling back to clearing the input box (or leaving the mode) beats swallowing esc.
	}
	// Only "a round is running" counts as busy. `interrupted` / `dead` / `idle` / `stopped` are all
	// "already stopped" — treating them as busy would make esc unable to leave the mode.
	return bossState === "running" || bossState === "waiting" || bossState === "stuck";
}

/** Result of handling esc. */
export type EscapeOutcome = "exit" | "cleared" | "let-host-handle";

/**
 * What esc should do (pure function, unit-testable).
 *
 * Decision order (earlier wins):
 * 1. **boss is working** (sending / receiving / queued) → hand it to the host to interrupt this round;
 *    at that point the user wants "stop this answer", not "close the whole team UI".
 * 2. The input box has text → clear it without leaving the mode (hands are still on the keyboard, most likely retyping).
 * 3. Everything else (truly idle, empty input) → leave ordon mode.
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
			// The previous round was interrupted (process restart, cannot reconcile): neither working nor stuck, so use a neutral mark.
			return { icon: "◌", color: "muted" };
		case "dead":
			return { icon: "×", color: "error" };
		case "idle":
			return { icon: "○", color: "success" };
		case "stopped":
			// The user stopped it deliberately with `/ordon stop` (not a crash, not a stall).
			// Without this case it falls into default and renders `?`, which looks like a broken member.
			return { icon: "■", color: "muted" };
		default:
			return { icon: "?", color: "muted" };
	}
}

/**
 * UI layer of ordon mode.
 *
 * The foreground session is boss itself, so "entering the mode" only changes chrome and prompt injection: one status
 * row above the editor, the plan box above it when boss has an execution plan, and the focused member's live log when
 * a member is focused. Pi's own footer is always kept; leaving the mode removes the panel and restores the editor.
 */
export class OrdonUI {
	private active = false;
	private tui: TUI | undefined;
	private previousEditor: EditorFactory | undefined;
	/** The current editor (its border color changes when focus moves). */
	private editor: OrdonEditor | undefined;
	/** Time of the last manual redraw (for throttling). */
	private lastRenderAt = 0;
	/** The queued redraw (only one is scheduled at a time). */
	private renderTimer: ReturnType<typeof setTimeout> | undefined;
	/** Last Boss-page panel signature rendered (skips full-screen Pi-TUI redraws when nothing on the Boss panel changed). */
	private lastBossPanelSig: string | undefined;

	private readonly pi: ExtensionAPI;
	private readonly runtime: OrdonRuntime;
	private readonly getCtx: () => ExtensionContext | undefined;
	private readonly onModeChange?: (inMode: boolean) => void;
	private readonly isOverlayOpen?: () => boolean;

	constructor(
		pi: ExtensionAPI,
		runtime: OrdonRuntime,
		getCtx: () => ExtensionContext | undefined,
		onModeChange?: (inMode: boolean) => void,
		isOverlayOpen?: () => boolean,
	) {
		this.pi = pi;
		this.runtime = runtime;
		this.getCtx = getCtx;
		this.onModeChange = onModeChange;
		this.isOverlayOpen = isOverlayOpen;
	}

	get inMode(): boolean {
		return this.active;
	}

	/** Enter ordon mode. When `task` is non-empty it is also sent to boss as the first instruction. */
	enter(task?: string): void {
		if (!this.active) {
			if (!this.apply()) return;
			this.active = true;
			this.onModeChange?.(true);
		}
		this.refresh();
		if (task) this.pi.sendUserMessage(messageFrom("user", task));
	}

	/**
	 * esc was pressed. Returning `true` = this keypress is fully handled and must not propagate (stay in the mode).
	 *
	 * The rules live in `decideEscape()` / `bossIsBusy()` (pure functions with unit tests).
	 */
	private handleEscape(): boolean {
		const ctx = this.getCtx();
		if (!ctx) {
			this.exit();
			return true;
		}
		const editor = this.editor as
			| (OrdonEditor & { getText?: () => string; setText?: (text: string) => void })
			| undefined;
		// Read it only when available: across versions `getText` may be missing (treat it as empty input, same as before).
		const text = typeof editor?.getText === "function" ? (editor.getText() ?? "") : "";
		const outcome = decideEscape({ busy: this.safeBossBusy(ctx), text });
		if (outcome === "let-host-handle") return false;
		if (outcome === "cleared") {
			try {
				editor?.setText?.("");
				this.tui?.requestRender();
			} catch {
				// If it cannot be cleared, fall back to treating it as idle (leaving the mode beats swallowing the key).
				this.exit();
			}
			return true;
		}
		this.exit();
		return true;
	}

	/** Whether boss is currently "working". See `bossIsBusy()`. */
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
	 * Reading host state must never throw: a stale ctx, a torn-down TTY or a corrupt tracker file all can, and esc
	 * is the only key the user can press — no exception may reach stdin on this path.
	 */
	private safeBossBusy(ctx: ExtensionContext): boolean {
		try {
			return this.bossBusy(ctx);
		} catch {
			return false;
		}
	}

	/** Leave the mode: remove the panel and restore the editor. */
	exit(): void {
		if (!this.active) return;
		this.active = false;
		this.onModeChange?.(false);
		if (this.renderTimer) clearTimeout(this.renderTimer);
		this.renderTimer = undefined;
		this.lastRenderAt = 0;
		this.lastBossPanelSig = undefined;
		const ctx = this.getCtx();
		const previousEditor = this.previousEditor;
		const tui = this.tui;
		// Drop internal references first: a throwing host UI API must not leave a half-torn editor/renderer behind (the next attach would inherit stale components).
		this.previousEditor = undefined;
		this.editor = undefined;
		this.tui = undefined;
		const failures: unknown[] = [];
		try {
			ctx?.ui.setWidget(PANEL_KEY, undefined);
		} catch (error) {
			failures.push(error);
		}
		try {
			ctx?.ui.setEditorComponent(previousEditor);
		} catch (error) {
			failures.push(error);
		}
		try {
			tui?.requestRender();
		} catch (error) {
			failures.push(error);
		}
		// Diagnostics are aggregated by the caller (detachRuntime): rethrow the first real error here to keep existing observability.
		if (failures.length > 0) throw failures[0];
	}

	/** Re-attach the panel (after exiting: `/ordon attach`, or `--set-mode`). */
	attach(): void {
		if (!this.active) {
			if (!this.apply()) return;
			this.active = true;
			this.lastRenderAt = 0;
			this.lastBossPanelSig = undefined;
			this.onModeChange?.(true);
		}
		this.refresh();
	}

	/**
	 * Lightweight streaming refresh for high-frequency `text_delta` / `tool_update` events:
	 * on the Boss page (`focus === undefined`) OrdonPanel displays zero member streaming text, so
	 * streaming bursts from 10+ background members must never trigger full-screen Pi-TUI redraws.
	 */
	refreshStream(member: string): void {
		if (!this.active) return;
		if (this.isOverlayOpen?.()) return;
		if (!member || this.runtime.focus !== member) return;
		this.renderPanel();
	}

	refresh(): void {
		if (!this.active) return;
		const focus = this.runtime.focus;
		this.editor?.setFocusTint(focus ? "success" : "accent");
		// While a full/half-screen overlay (`/ordon view`, `/ordon cost`, `/ordon bg`) is open, that overlay owns
		// its own throttled render loop; firing extra background panel redraws from here steals main-thread cycles.
		if (this.isOverlayOpen?.()) {
			this.lastBossPanelSig = undefined;
			return;
		}
		// On the Boss page (`focus === undefined`), `tui.requestRender()` re-renders Pi's entire conversation view.
		// Coalesce passive background updates to 1s BEFORE computing `bossPanelSignature()` so bursts of 50+
		// `onChange()` events neither re-stat ledgers nor saturate the foreground main thread with full redraws.
		if (!focus && typeof this.runtime.bossPanelSignature === "function") {
			const now = Date.now();
			const wait = this.lastRenderAt > 0 ? BOSS_PASSIVE_RENDER_MIN_GAP_MS - (now - this.lastRenderAt) : 0;
			if (wait <= 0) {
				this.flushBossPassiveRefresh();
				return;
			}
			if (this.renderTimer) return;
			this.renderTimer = setTimeout(() => {
				this.renderTimer = undefined;
				this.flushBossPassiveRefresh();
			}, wait);
			this.renderTimer.unref?.();
			return;
		}
		this.lastBossPanelSig = undefined;
		this.renderPanel();
	}

	private flushBossPassiveRefresh(): void {
		if (!this.active || !this.tui) return;
		if (this.isOverlayOpen?.()) {
			this.lastBossPanelSig = undefined;
			return;
		}
		if (this.runtime.focus) {
			this.lastBossPanelSig = undefined;
			this.renderPanel();
			return;
		}
		if (typeof this.runtime.bossPanelSignature !== "function") {
			this.lastRenderAt = Date.now();
			this.tui.requestRender();
			return;
		}
		const sig = this.runtime.bossPanelSignature();
		if (sig === this.lastBossPanelSig) return;
		this.lastBossPanelSig = sig;
		this.lastRenderAt = Date.now();
		this.tui.requestRender();
	}

	/** Coalesce streaming updates and animation frames so every token does not re-lay out the terminal. */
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

	private apply(): boolean {
		const ctx = this.getCtx();
		if (!ctx) return false;
		if (ctx.mode !== "tui") {
			ctx.ui.notify(pickLang(langOf(this.runtime), TEXT.needTui), "warning");
			return false;
		}

		this.previousEditor = ctx.ui.getEditorComponent();
		const escape = () => this.handleEscape();

		const themeOf = () => ctx.ui.theme;
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			this.tui = tui;
			this.editor = new OrdonEditor(tui, theme, keybindings, {
				escape,
				themeOf,
				prompt: () => focusPrompt(this.runtime, langOf(this.runtime)),
			});
			return this.editor;
		});

		// The status row (plus the boss plan or the focused member's log) is drawn above the input box.
		ctx.ui.setWidget(
			PANEL_KEY,
			(tui, theme) => {
				this.tui = tui;
				return new OrdonPanel(
					this.runtime,
					theme,
					() => {
						// Called every frame: an exception on a stale ctx would blow up rendering outright.
						const ctx = this.getCtx();
						return ctx ? this.safeBossBusy(ctx) : false;
					},
					// Language is likewise read fresh every frame: switching it needs no panel rebuild.
					() => langOf(this.runtime),
				);
			},
			{ placement: "aboveEditor" },
		);
		return true;
	}
}

/**
 * Input-box prompt while a member is focused: states who you are talking to plus the `/ordon switch boss` hint.
 *
 * It is called on every rendered frame, and `runtime.lines()` throws TeamError on a corrupt `team.json` — once such an
 * exception escapes into pi-tui's timed render chain the host exits. So this function guards itself: on a read failure
 * it still says who you are talking to and adds a separate note that the team data is broken; once the file is fixed
 * the next render returns to the normal copy.
 */
export function focusPrompt(
	runtime: Pick<OrdonRuntime, "focus" | "lines">,
	lang: OrdonLanguage = "en",
): string | undefined {
	const focus = runtime.focus;
	if (!focus) return undefined;
	// The hint is spliced into terminal text inside the editor, so every dynamic field (the codename from team.json, and the focus name the
	// user typed after `/ordon switch`) is stripped of C0/C1 control characters and ANSI escapes first: a forged `team.json` could otherwise
	// clear the screen or rewrite the window title from here. Only whole lines get clipped; this text is a single line by construction.
	try {
		const row = runtime.lines().find((r) => r.name === focus);
		const who = sanitizeCellText(row ? row.codename : focus);
		return pickLang(lang, {
			en: `▸ Talking to ${who} · /ordon switch boss back to boss`,
			zh: `▸ 正在和 ${who} 说话 · /ordon switch boss 回到 boss`,
		});
	} catch {
		// The read failed, but "who you are talking to" and how to switch back to boss are still printed: broken data must not trap the user inside a member view.
		const who = sanitizeCellText(focus);
		return pickLang(lang, {
			en: `▸ Talking to ${who} · team data read failed · /ordon switch boss back to boss`,
			zh: `▸ 正在和 ${who} 说话 · 团队数据读取失败 · /ordon switch boss 回到 boss`,
		});
	}
}

/** Editor box with a colored thick border and a banner. */
export class OrdonEditor extends CustomEditor {
	private readonly escape: () => boolean;
	private readonly themeStyle: EditorTheme;
	/** Host-provided key bindings: esc must follow the user's `app.interrupt` config instead of a hardcoded key. */
	private readonly keys: KeybindingsManager;

	private readonly tuiTheme?: () => Theme | undefined;

	constructor(
		tui: TUI,
		theme: EditorTheme,
		keybindings: KeybindingsManager,
		options: { escape: () => boolean; themeOf: () => Theme; prompt?: () => string | undefined },
	) {
		// paddingX: 1 — leave one column on each side for the shell's vertical borders.
		// It used to be 0, so the editor's first cell sat exactly at col 0 and was covered by the border overlay,
		// which showed up as "the first typed character is invisible" (typing abcdef displayed only bcdef in testing).
		super(tui, theme, keybindings, { paddingX: 1 });
		this.keys = keybindings;
		this.themeStyle = theme;
		this.escape = options.escape;
		this.prompt = options.prompt;
		this.tuiTheme = options.themeOf;
		// Switch the border to the theme accent color so the user can tell at a glance they are still in ordon mode.
		this.borderColor = (text: string) => {
			try {
				return options.themeOf().fg(this.focusColor ?? "accent", text);
			} catch {
				return this.themeStyle.borderColor(text);
			}
		};
	}

	/**
	 * Force one column of padding on each side.
	 *
	 * After mounting a custom editor, pi copies `editorPaddingX` from settings (default 0) into it
	 * (`packages/coding-agent/src/modes/interactive/interactive-mode.ts:3102-3104`),
	 * while `Editor.render()` is `${leftPadding}${displayText}…`: with paddingX=0 the body starts at column 0 and is
	 * covered by the shell's left vertical border — the symptom is "the first typed character is invisible"
	 * (typing abcdef displayed only bcdef in testing). Raising 0 to 1 here keeps the shell intact no matter what the
	 * user sets in settings later.
	 */
	override setPaddingX(padding: number): void {
		super.setPaddingX(Math.max(1, padding));
	}

	/** Focus hint (e.g. `▸ <codename>:`), so the user sees at a glance who will receive this message. */
	private readonly prompt?: () => string | undefined;

	/** Border color follows the focus: boss = accent, member = success — distinguishable at a glance. */
	setFocusTint(color: "accent" | "success"): void {
		this.focusColor = color;
	}

	private focusColor: "accent" | "success" | undefined;

	/**
	 * How to handle this keypress while an overlay is open.
	 *
	 * Knowing whether the host recognizes the key is not enough; what matters is that the layer below must not let the
	 * overlay close:
	 * - `tui.select.cancel`: `Editor` really closes the overlay with it (`editor.js:600-610`) → pass it to the host as-is;
	 * - a literal escape that is not cancel (the user rebound cancel elsewhere): the parent class does not close it, and
	 *   the shell must not be asked either — asking would wipe the whole input the user is currently completing →
	 *   swallow this keypress, keeping both the input and the overlay;
	 * - everything else (`app.interrupt` rebound to another key): do not intercept, ask the shell as usual so interrupt
	 *   still works.
	 */
	private overlayAction(data: string): "host" | "drop" | "pass" {
		if (this.keys.matches(data, "tui.select.cancel")) return "host";
		if (matchesKey(data, "escape")) return "drop";
		return "pass";
	}

	handleInput(data: string): void {
		// With the autocomplete popup open, esc means "close the popup" and must go to the host as-is:
		// the host's `custom-editor.js:83-95` only calls onEscape when `!isShowingAutocomplete()`,
		// so asking the shell first would bypass that guard — wiping the input the user is completing,
		// or dropping ordon mode outright.
		// Trade-off (a deliberate fork, not an oversight): with an overlay open, esc only closes the popup and does not interrupt the round.
		// `decideEscape()`'s `busy → let-host-handle` rule means "interrupt only when there is no overlay to close";
		// with an overlay open the first esc closes it and the second one interrupts.
		if (this.isShowingAutocomplete()) {
			const action = this.overlayAction(data);
			if (action === "host") {
				super.handleInput(data);
				return;
			}
			if (action === "drop") return;
		}
		// Judge by the host key binding instead of a hardcoded esc: once the user rebinds `app.interrupt`,
		// this code has to follow, otherwise "esc leaves the mode" no longer matches the configured keys.
		// `CustomEditor.keybindings` is private, so keep a copy in the constructor.
		if (matchesKey(data, "escape") || this.keys.matches(data, "app.interrupt")) {
			// Ask the shell first: when boss is busy the host interrupts (return false to keep propagating);
			// when idle, clearing the input box or leaving the mode is the shell's own business and must not fall through to
			// CustomEditor (that would trigger pi's own exit flow).
			if (this.escape()) return;
		}
		super.handleInput(data);
	}

	/**
	 * The focus hint is drawn inside the editor (in the row the input box already owns) rather than as an extra row:
	 * an extra row would push the panel down and make the whole screen jump whenever focus moves.
	 */
	override render(width: number): string[] {
		const lines = super.render(width);
		// The hint callback also runs on the per-frame render chain: any exception (stale ctx, bad data) only drops this one row,
		// and never fails the whole editor (input box included).
		let hint: string | undefined;
		try {
			hint = this.prompt?.();
		} catch {
			hint = undefined;
		}
		if (!hint) return lines;
		// With an empty input the focus is written above the border (pi's editor has no placeholder concept),
		// and it stays there once typing starts — while typing the user needs to know even more who receives this message.
		// M9: clip the hint row by display width first (on narrow terminals this sentence is several times wider than the screen).
		// At width ≤ 1 not even the ellipsis fits (clipDisplay guarantees 1 content column + 1 `…` column = 2 columns), so draw no hint row at all.
		const clipped = width >= 2 ? clipDisplay(` ${hint}`, width) : "";
		if (!clipped) return lines;
		// Coloring failures (themeOf missing/throwing, fg throwing or returning an empty string) must also fall back to the same clipped plain text:
		// never go back to drawing the unclipped hint, which would trade "catching read errors" for an over-wide row again.
		try {
			const theme = this.tuiTheme?.();
			if (theme) {
				const painted = theme.fg("dim", clipped);
				if (painted) return [painted, ...lines];
			}
		} catch {
			// Fall through to the plain-text branch below (the same clipped value).
		}
		return [clipped, ...lines];
	}
}

/**
 * Panel above the input box: its bottom row is always the status row, with one optional block above it.
 *
 * - Target is boss: when boss has an execution plan, draw the plan box above the status row (title + three-state
 *   steps); otherwise only the status row remains.
 * - Target is a member (`/ordon switch`): draw that member's focus header, step tree and a fixed 8-row live log above
 *   the status row.
 *
 * The member roster is no longer a permanent panel section; the full roster lives in `/ordon status` or
 * `/ordon view`.
 */
export class OrdonPanel implements Component {
	private readonly runtime: OrdonRuntime;
	private readonly theme: Theme;
	/** Whether boss is working: decides whether the right side of the status row says "esc interrupt" or "esc exit". */
	private readonly bossBusy: () => boolean;
	/** UI language: read every frame so a hot switch takes effect immediately (the language is never cached globally). */
	private readonly lang: () => OrdonLanguage;
	/** Per-panel cache of redacted row counts for scrolled-off focus log lines (bounded, never global). */
	private readonly focusRowCache = new FocusRowCountCache();

	constructor(
		runtime: OrdonRuntime,
		theme: Theme,
		bossBusy: () => boolean = () => false,
		lang: () => OrdonLanguage = () => "en",
	) {
		this.runtime = runtime;
		this.theme = theme;
		this.bossBusy = bossBusy;
		this.lang = lang;
	}

	private readonly paint = (color: string, text: string, bold = false): string => {
		if (!text) return "";
		let out = text;
		try {
			if (bold && typeof this.theme.bold === "function") out = this.theme.bold(out);
		} catch {
			// If bolding fails, skip the bold but keep the color.
		}
		try {
			return this.theme.fg(color as never, out);
		} catch {
			return out;
		}
	};

	private line(segs: readonly Seg[], width: number): string {
		return segLine(segs, width, this.paint);
	}

	render(width: number): string[] {
		if (width <= 2) return [];
		// The panel hangs off pi-tui's per-frame render chain: `lines()` throws TeamError on a corrupt `team.json`,
		// and an escaping exception becomes the host's uncaughtException (the whole TUI exits). Everything is caught here into one readable status row,
		// and the normal content returns on the next frame once the file is fixed (`runtime.reload()` keys off the file signature, no restart needed).
		try {
			return this.layout(width);
		} catch (error) {
			return [this.failureBar(error, width)];
		}
	}

	private layout(width: number): string[] {
		const focus = this.runtime.focus;
		// Fast Boss-page path: avoid `runtime.lines()` (which reloads disk ledgers and builds full PanelRow objects
		// for 40+ members) when we only need the single-line summary counts and Boss's own plan.
		if (!focus && typeof this.runtime.panelStatusCounts === "function") {
			const counts = this.runtime.panelStatusCounts();
			const bossPlan = this.runtime.bossActivePlan?.();
			const body =
				width < NARROW_COLUMNS
					? []
					: bossPlan?.plan.steps.length
						? this.planBlock(bossPlan.plan, width)
						: [];
			const banner = this.pauseOrFaultRow(width, body.length > 0);
			const above = banner ? [...body, banner] : body;
			return [...above, this.statusBar(counts, undefined, bossPlan?.plan, width, above.length > 0)];
		}
		const rows = this.runtime.lines();
		const focused = focus ? rows.find((row) => row.name === focus) : undefined;
		const bossPlan = !focused ? this.runtime.bossActivePlan?.() : undefined;
		// Narrow terminals (< NARROW_COLUMNS) keep only the status row: both the focus block and the boss plan box collapse.
		const body =
			width < NARROW_COLUMNS
				? []
				: focused
					? this.focusBlock(focused, width)
					: bossPlan?.plan.steps.length
						? this.planBlock(bossPlan.plan, width)
						: [];
		const banner = this.pauseOrFaultRow(width, body.length > 0);
		const above = banner ? [...body, banner] : body;
		const counts = {
			total: rows.length,
			running: rows.filter((row) => row.state === "running").length,
			alerts: rows.filter((row) => row.state === "stuck" || row.state === "dead").length,
		};
		return [...above, this.statusBar(counts, focused, bossPlan?.plan, width, above.length > 0)];
	}

	/**
	 * High-visibility single-line banner drawn directly above the bottom status row whenever boss stopped
	 * abnormally (e.g. 429 rate limit / network failure) or the team is paused.
	 */
	private pauseOrFaultRow(width: number, hasAbove: boolean): string | undefined {
		const fault = this.runtime.currentBossFault;
		const paused = this.runtime.isPaused === true;
		if (!fault && !paused) return undefined;
		const lang = this.lang();
		const gutter: Seg = ["borderMuted", hasAbove ? GUTTER.side : GUTTER.top];

		const pickFit = (candidates: Seg[][]): string => {
			for (const segs of candidates) {
				if (segWidth(segs) <= width) return this.line(segs, width);
			}
			const fallback = candidates[candidates.length - 1] ?? [gutter];
			return this.line(fallback, width);
		};

		if (fault) {
			const label = sanitizeCellText(formatBossFaultLabel(fault, lang));
			if (paused) {
				return pickFit([
					[
						gutter,
						["error", pickLang(lang, { en: `⚠ boss interrupted (${label})`, zh: `⚠ boss 异常中断（${label}）` }), true],
						["dim", " · "],
						["warning", pickLang(lang, { en: "team paused", zh: "已自动暂停" })],
						["dim", " · "],
						["text", pickLang(lang, { en: "run /ordon resume to continue", zh: "运行 /ordon resume 继续" })],
					],
					[
						gutter,
						["error", pickLang(lang, { en: `⚠ boss interrupted (${label})`, zh: `⚠ boss 中断（${label}）` }), true],
						["dim", " · "],
						["text", "/ordon resume"],
					],
					[
						gutter,
						["error", `⚠ boss: ${label}`, true],
						["dim", " · "],
						["text", "/ordon resume"],
					],
					[gutter, ["error", `⚠ boss: ${label}`, true]],
				]);
			}
			return pickFit([
				[
					gutter,
					["error", pickLang(lang, { en: `⚠ boss interrupted (${label})`, zh: `⚠ boss 异常中断（${label}）` }), true],
					["dim", " · "],
					["text", pickLang(lang, { en: "send a message or run /ordon resume", zh: "发消息或运行 /ordon resume 继续" })],
				],
				[
					gutter,
					["error", pickLang(lang, { en: `⚠ boss interrupted (${label})`, zh: `⚠ boss 中断（${label}）` }), true],
					["dim", " · "],
					["text", "/ordon resume"],
				],
				[gutter, ["error", `⚠ boss: ${label}`, true]],
			]);
		}

		const cleanReason = this.runtime.pauseReason
			? sanitizeCellText(redactCommandSecrets(this.runtime.pauseReason))
			: "";
		const reasonClipped = cleanReason ? clipDisplay(cleanReason, 36) : "";
		return pickFit([
			...(reasonClipped
				? [
						[
							gutter,
							["warning", pickLang(lang, { en: `⏸ team paused (${reasonClipped})`, zh: `⏸ 团队已暂停（${reasonClipped}）` }), true],
							["dim", " · "],
							["text", pickLang(lang, { en: "run /ordon resume to continue", zh: "运行 /ordon resume 继续" })],
						] as Seg[],
					]
				: []),
			[
				gutter,
				["warning", pickLang(lang, { en: "⏸ team paused", zh: "⏸ 团队已暂停" }), true],
				["dim", " · "],
				["text", pickLang(lang, { en: "run /ordon resume to continue", zh: "运行 /ordon resume 继续" })],
			],
			[
				gutter,
				["warning", pickLang(lang, { en: "⏸ paused", zh: "⏸ 已暂停" }), true],
				["dim", " · "],
				["text", "/ordon resume"],
			],
			[gutter, ["warning", pickLang(lang, { en: "⏸ paused", zh: "⏸ 已暂停" }), true]],
		]);
	}

	/**
	 * Degraded status row when the read fails: one row that says "the data is broken, here is how to switch back to boss,
	 * here is what esc does", so the user knows the TUI did not crash and the keys still work; the reason summary is
	 * appended behind it only when the width allows.
	 */
	private failureBar(error: unknown, width: number): string {
		const lang = this.lang();
		let who = "";
		let esc = pickLang(lang, TEXT.escExit);
		try {
			const focus = this.runtime.focus;
			if (focus) who = focus;
			esc = pickLang(lang, this.bossBusy() ? TEXT.escInterrupt : TEXT.escExit);
		} catch {
			// If reading the focus / busy state fails too, draw as boss + esc-exit; never throw again from the fallback path.
		}
		// Broken data must not trap the user inside a member view: the switch-back-to-boss guidance and esc are the always-kept parts,
		// and when the width runs out they shrink in a fixed order: decorations → conversation note → reason.
		const deco: Seg[] = [
			["borderMuted", GUTTER.plain],
			["accent", "ordon", true],
			["dim", " · "],
		];
		const core: Seg[] = [["warning", pickLang(lang, TEXT.teamReadFailed), true]];
		const whoPart: Seg[] = who ? [["dim", " · "], ["muted", pickLang(lang, { en: `talking to ${who}`, zh: `正在和 ${who} 说话` })]] : [];
		const reasonPrefix = pickLang(lang, TEXT.reasonPrefix);
		const tail: Seg[] = [
			["borderMuted", pickLang(lang, TEXT.switchBackBoss)],
			["dim", " · "],
			["muted", esc],
			["borderMuted", " ─"],
		];
		// The drop order is fixed (decorations → conversation note → reason) and the always-kept parts (switch-back guidance + esc) are never dropped:
		// decorations (the rule, the ordon brand, separators) only affect looks; the conversation note (who you are talking to) duplicates the target identity;
		// the reason goes last, and a truncated `TeamError: in…` neither helps debugging nor leaves room for guidance, so it is simply omitted when too narrow.
		const heads: Seg[][] = [
			[...deco, ...core, ...whoPart],
			[...core, ...whoPart],
			[...core],
		];
		type Candidate = { segs: Seg[]; tailStart: number };
		const candidates: Candidate[] = [];
		const withTail = (head: Seg[], tailSegs: Seg[]): Candidate => ({ segs: [...head, ...tailSegs], tailStart: head.length });
		// Try with the reason first (dropping decorations → conversation note), then without it (again decorations → conversation note), honoring "reason last" literally.
		for (const head of heads) {
			// The budget first reserves the fill separator (≥1 column) plus its 1-column padding on each side, and the display width of the reason label prefix
			// (the label's wide characters count as two columns each); whatever is left goes to the reason.
			const budget = width - segWidth(head) - segWidth(tail) - 3 - segWidth([["muted", reasonPrefix]]);
			if (budget >= MIN_REASON_COLS) candidates.push(withTail([...head, ["muted", `${reasonPrefix}${summarizeTuiError(error, budget, lang)}`]], tail));
		}
		for (const head of heads) {
			candidates.push(withTail(head, tail));
		}
		if (!who) {
			// Already focused on boss with 42–59 columns: keep the fixed left segment rather than hiding the error text just to repeat the switch-back hint.
			const shortEscTail: Seg[] = [["dim", " · "], ["muted", esc], ["borderMuted", " ─"]];
			candidates.push(withTail([...deco, ...core], shortEscTail));
		}
		// At extreme narrowness even the reason is dropped, leaving only the always-kept parts (guidance + esc).
		candidates.push({ segs: [...tail], tailStart: 0 });
		// One tier narrower (20–43 columns): the always-kept parts as a whole (44 columns) do not fit, but the shortest command alone does fit while a member is focused.
		// Without this tier this range would show only the "team data read failed" note with no way out — the user knows the data is broken
		// yet cannot see how to get back to boss. The boss focus does not get this tier (the existing error row stays as-is).
		if (who) candidates.push({ segs: [["borderMuted", "/ordon switch boss"]], tailStart: 0 });
		for (const { segs, tailStart } of candidates) {
			const at = tailStart;
			// When only the tail remains (the always-kept parts already take most of the row) add no fill: a leading `────` looks worse than blank space.
			if (at > 0) {
				// Leave 1 column on each side of the fill so the `─` seam never touches the content.
				const fill = width - segWidth(segs) - 2;
				if (fill >= 1) return this.line([...segs.slice(0, at), ["borderMuted", ` ${"─".repeat(fill)} `], ...segs.slice(at)], width);
			}
			// Narrow layout: rather drop the fill than truncate the whole guidance (exactly filling the row still counts as fitting).
			if (width - segWidth(segs) >= 0) return this.line(segs, width);
		}
		// Extremely narrow: even the always-kept parts do not fit, so fall back to a minimal single line and let segLine clip by display columns (never drop the whole row).
		return this.line([...deco, ...core], width);
	}

	/** The bottom row: ordon status row with target, plan progress, member count, running count, active bg count, task name, alert count and the esc hint. */
	private statusBar(
		countsInput: { total: number; running: number; alerts: number },
		focused: PanelRow | undefined,
		bossPlan: TaskPlanSnapshot | undefined,
		width: number,
		boxed: boolean,
	): string {
		const { total, running, alerts } = countsInput;
		const paused = this.runtime.isPaused === true;
		const bgRunning = this.runtime.bgTasks?.runningCountAll?.() ?? 0;
		const lang = this.lang();
		const counts = bossPlan ? planCounts(bossPlan) : undefined;
		const who = focused
			? focused.codename
			: counts && counts.total > 0
				? `boss [${counts.done}/${counts.total}]`
				: "boss";
		const task = width >= NARROW_COLUMNS ? this.runtime.currentTask : undefined;
		const teamName = this.runtime.paths?.teamName;
		const teamSegs: Seg[] =
			teamName && teamName !== "default"
				? [
						["dim", " ["],
						["warning", teamName],
						["dim", "]"],
					]
				: [];
		const head: Seg[] = [
			["borderMuted", boxed ? GUTTER.joint : GUTTER.plain],
			["accent", "ordon", true],
			...teamSegs,
			["dim", " · "],
			["muted", pickLang(lang, TEXT.talkingToLabel)],
			[focused ? "success" : "accent", who, true],
			["dim", " · "],
			// English never says "1 members": the 0/1/N forms differ; the Chinese copy keeps one invariant counter form (no plural change needed).
			["text", pickLang(lang, { en: `${total === 0 ? "no" : total} ${total === 1 ? "member" : "members"}`, zh: `${total} 人` })],
			["dim", " · "],
			[running > 0 ? "accent" : "muted", pickLang(lang, { en: `${running} running`, zh: `${running} 运行` })],
		];
		const pausedSegs: Seg[] = paused
			? [
					["dim", " · "],
					["warning", pickLang(lang, { en: "⏸ paused", zh: "⏸ 已暂停" }), true],
				]
			: [];
		const bgSegs: Seg[] =
			bgRunning > 0
				? [
						["dim", " · "],
						["accent", pickLang(lang, { en: `${bgRunning} bg`, zh: `${bgRunning} 后台` })],
					]
				: [];
		const headWithBg: Seg[] = [...head, ...pausedSegs, ...bgSegs];
		const taskSegs: Seg[] = task ? [["dim", " · "], ["muted", task]] : [];
		// The right-hand hint follows behavior: while boss is working esc means "interrupt this round", not "exit".
		const escape: Seg[] = [["muted", pickLang(lang, this.bossBusy() ? TEXT.escInterrupt : TEXT.escExit)]];
		const alert: Seg[] = alerts > 0 ? [["warning", pickLang(lang, { en: `⚠ ${alerts} alerts`, zh: `⚠ ${alerts} 异常` })], ["dim", " · "]] : [];
		// When it does not fit, yield in priority order: drop the task name first, then the alert count, then the bg count/hint; the left-hand counts always stay.
		const candidates: Array<[Seg[], Seg[]]> = [
			[[...headWithBg, ...taskSegs], [...alert, ...escape]],
			[headWithBg, [...alert, ...escape]],
			[headWithBg, escape],
			[head, escape],
			[headWithBg, []],
			[head, []],
		];
		for (const [left, right] of candidates) {
			const tail: Seg[] = right.length ? [["borderMuted", " "], ...right, ["borderMuted", " ─"]] : [];
			const fill = width - segWidth(left) - 1 - segWidth(tail);
			if (fill >= 1) return this.line([...left, ["borderMuted", ` ${"─".repeat(fill)}`], ...tail], width);
		}
		return this.line(head, width);
	}

	/** Boss plan box: one title row plus one row per step. */
	private planBlock(plan: TaskPlanSnapshot, width: number): string[] {
		const counts = planCounts(plan);
		const title: Seg[] = [
			["borderMuted", GUTTER.top],
			["accent", pickLang(this.lang(), TEXT.bossPlan), true],
			["dim", " · "],
			["text", `${counts.done}/${counts.total}`],
			...(plan.note ? ([["dim", " · "], ["muted", plan.note]] as Seg[]) : []),
		];
		const steps = plan.steps.slice(0, MAX_PANEL_ROWS - 1).map((step) => this.line([["borderMuted", GUTTER.side], ...this.stepSegs(step)], width));
		return [this.line(title, width), ...steps];
	}

	/** Three-state steps: ✓ done (dim) · ● in progress (highlighted) · ○ pending (faint). */
	private stepSegs(step: TaskPlanSnapshot["steps"][number]): Seg[] {
		if (step.status === "done") return [["success", "✓ "], ["muted", step.title]];
		if (step.status === "in_progress") return [["warning", "● "], ["text", step.title, true]];
		return [["dim", `○ ${step.title}`]];
	}

	/** Focused member: focus header + step tree (when any) + a fixed-row live log. */
	private focusBlock(focused: PanelRow, width: number): string[] {
		const out: string[] = [];
		const lang = this.lang();
		const { icon, color } = stateStyle(focused.state);
		const planTag = focused.planTotal && focused.planTotal > 0 ? ` · ${focused.planDone ?? 0}/${focused.planTotal}` : "";
		out.push(
			this.line(
				[
					["borderMuted", GUTTER.top],
					[color, `${icon} `],
					["success", focused.codename, true],
					["muted", ` · ${focused.role}/${focused.department || pickLang(lang, TEXT.bossDirect)} · `],
					[color, focused.state],
					["muted", planTag],
				],
				width,
			),
		);
		// Everything below the header shares the MAX_PANEL_ROWS cap: the plan comes first, and one log row is always
		// kept so the member's live output never disappears behind a long step tree.
		const bodyBudget = MAX_PANEL_ROWS - 1;
		const steps = focused.plan?.steps ?? [];
		const note = focused.plan?.note ?? "";
		let planRows = 0;
		if (steps.length) {
			const noteRows = note ? 1 : 0;
			const planBudget = Math.max(1, bodyBudget - 1);
			const want = noteRows + steps.length;
			if (want <= planBudget) {
				if (noteRows) out.push(this.line([["borderMuted", GUTTER.side], ["muted", note]], width));
				for (const step of steps) out.push(this.line([["borderMuted", GUTTER.side], ...this.stepSegs(step)], width));
				planRows = want;
			} else {
				// Reserve one row of the plan budget for the truncation hint itself.
				const shown = Math.max(0, planBudget - noteRows - 1);
				if (noteRows) out.push(this.line([["borderMuted", GUTTER.side], ["muted", note]], width));
				for (const step of steps.slice(0, shown)) out.push(this.line([["borderMuted", GUTTER.side], ...this.stepSegs(step)], width));
				out.push(
					this.line(
						[ ["borderMuted", GUTTER.side], ["dim", pickLang(lang, { en: `… +${steps.length - shown} steps`, zh: `… 另有 ${steps.length - shown} 步` })] ],
						width,
					),
				);
				planRows = planBudget;
			}
		}
		const marker = "  ";
		const room = Math.max(1, width - GUTTER.side.length - marker.length);
		const win = focusWindow(
			focused.recent ?? [],
			focused.lastText,
			Math.max(1, Math.min(FOCUS_WINDOW_ROWS, bodyBudget - planRows)),
			room,
			focused.state === "running" ? pickLang(lang, TEXT.thinking) : undefined,
			redactCommandSecrets,
			this.focusRowCache,
		);
		win.lines.forEach((text, index) => {
			const isLive = win.live && index === win.lines.length - 1;
			const shown =
				index === 0 && win.hidden > 0
					? text
						? pickLang(lang, { en: `↑ ${win.hidden} lines · ${text}`, zh: `↑ ${win.hidden} 行 · ${text}` })
						: pickLang(lang, { en: `↑ ${win.hidden} lines`, zh: `↑ ${win.hidden} 行` })
					: text;
			// Padding rows draw only the vertical line: the row count stays fixed (no flicker) without trailing whitespace.
			if (!shown && !isLive) {
				out.push(this.paint("borderMuted", GUTTER.side.trimEnd()));
				return;
			}
			out.push(
				this.line(
					[
						["borderMuted", GUTTER.side],
						[isLive ? "accent" : "dim", isLive ? "▸ " : marker],
						[isLive ? "text" : "dim", shown],
					],
					width,
				),
			);
		});
		return out;
	}

	invalidate(): void {}
}

/** Fields the panel rows need (sourced from `runtime.lines()`). */
export interface PanelRow {
	codename: string;
	name: string;
	role: string;
	department: string;
	state: string;
	currentTool?: string;
	lastText?: string;
	/** Finished raw output lines, expanded only while a member is focused. */
	recent?: string[];
	preview?: { text: string; start: number; settledEnd?: number };
	planDone?: number;
	planTotal?: number;
	planCurrent?: string;
	plan?: TaskPlanSnapshot;
}

/** Compress a piece of model output into one line, stripping markdown markers and redundant whitespace. */
export function cleanGhost(text: string): string {
	return flattenPreview(text).trim();
}

