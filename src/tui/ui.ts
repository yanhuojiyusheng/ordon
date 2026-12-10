import { CustomEditor, type ExtensionAPI, type ExtensionContext, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import type { Component, EditorComponent, EditorTheme, TUI } from "@earendil-works/pi-tui";
import { matchesKey } from "@earendil-works/pi-tui";
import { messageFrom, type StewardRuntime } from "../workflow/runtime.js";
import { planCounts, type TaskPlanSnapshot } from "../workflow/task-plan.js";
import { FOCUS_WINDOW_ROWS, focusWindow } from "./focus-log.js";
import { GUTTER, type Seg, segLine, segWidth } from "./frame.js";
import { clipDisplay, flattenPreview } from "../workflow/status.js";
import { type BilingualText, pickLang, type StewardLanguage } from "../i18n/index.js";
import { summarizeTuiError } from "./fault.js";

type EditorFactory = (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => EditorComponent;

const PANEL_KEY = "steward-panel";
/** 降级状态条里原因至少要有这么多列才值得显示：再窄只剩半截 `TeamError: …`，不如不显示。 */
const MIN_REASON_COLS = 16;
/** boss 计划框最多 9 行（标题 + `plan` 工具上限的 8 步），状态条另占一行。 */
const MAX_PANEL_ROWS = 9;
/** 聚焦日志在窄窗口折叠、状态条丢掉任务名，只留对话对象与计数。 */
const NARROW_COLUMNS = 60;

/**
 * 界面文案的语言来源：真实运行时恒有 `config`（`DEFAULT_CONFIG.language` 默认 `en`）。
 *
 * 每帧现读、不缓存：`/steward settings` 改语言后 `runtime.config` 原地刷新，下一帧即生效。
 */
function langOf(runtime: Pick<StewardRuntime, "config">): StewardLanguage {
	return runtime.config.language;
}

/**
 * 面板/提示行的常量文案（`zh` 侧与迁移前逐字一致）。
 *
 * 与 `roleLabel`/`departmentLabel` 同一口径：可选的 `lang` 入参默认 `zh` 保旧行为，
 * 真实装配点（`StewardUI`）每帧显式传 `config.language`。
 */
const TEXT = {
	/** 非交互模式下进入 steward 模式的提示。 */
	needTui: { en: "steward UI requires interactive mode (remove -p)", zh: "steward 界面需要交互模式（去掉 -p）" },
	escExit: { en: "esc exit", zh: "esc 退出" },
	escInterrupt: { en: "esc interrupt", zh: "esc 中断" },
	teamReadFailed: { en: "team data read failed", zh: "团队数据读取失败" },
	talkingToLabel: { en: "talking to ", zh: "对话对象 " },
	reasonPrefix: { en: " · reason: ", zh: " · 原因: " },
	switchBackBoss: { en: "/steward switch boss back to boss", zh: "/steward switch boss 回到 boss" },
	bossPlan: { en: "boss plan", zh: "boss 计划" },
	bossDirect: { en: "Boss direct", zh: "boss 直属" },
	thinking: { en: "… thinking (no output yet)", zh: "… 正在思考（还没有输出）" },
} as const satisfies Record<string, BilingualText>;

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
 * 编辑器上方一条状态行（`── steward · 对话对象 boss · N 人 · M 运行 ─────`），
 * boss 有执行计划时在状态条上方挂计划框，聚焦成员时挂该成员的实时日志。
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
	private readonly onModeChange?: (inMode: boolean) => void;

	constructor(
		pi: ExtensionAPI,
		runtime: StewardRuntime,
		getCtx: () => ExtensionContext | undefined,
		onModeChange?: (inMode: boolean) => void,
	) {
		this.pi = pi;
		this.runtime = runtime;
		this.getCtx = getCtx;
		this.onModeChange = onModeChange;
	}

	get inMode(): boolean {
		return this.active;
	}

	/** 进入 steward 模式。`task` 非空时同时把它作为第一条指令发给 boss。 */
	enter(task?: string): void {
		if (!this.active) {
			this.active = true;
			this.onModeChange?.(true);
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
		this.onModeChange?.(false);
		if (this.renderTimer) clearTimeout(this.renderTimer);
		this.renderTimer = undefined;
		const ctx = this.getCtx();
		const previousEditor = this.previousEditor;
		const tui = this.tui;
		// 先断内部引用：宿主 UI API 抛错时也不能留下半拆的编辑器/渲染器（下次 attach 会带着旧组件）。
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
		// 诊断由调用方（detachRuntime）收口：这里仍抛出首个真实错误，保持既有可观测性。
		if (failures.length > 0) throw failures[0];
	}

	/** 重新挂上面板（退出后 `/steward attach`，或 `--set-mode`）。 */
	attach(): void {
		if (!this.active) {
			this.active = true;
			this.onModeChange?.(true);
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
			ctx.ui.notify(pickLang(langOf(this.runtime), TEXT.needTui), "warning");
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
				prompt: () => focusPrompt(this.runtime, langOf(this.runtime)),
			});
			return this.editor;
		});

		// 状态条（以及 boss 计划或聚焦成员日志）画在输入框上方。
		ctx.ui.setWidget(
			PANEL_KEY,
			(tui, theme) => {
				this.tui = tui;
				return new StewardPanel(
					this.runtime,
					theme,
					() => {
						// 面板每帧都会调它：stale ctx 上抛出的异常会直接炸掉渲染。
						const ctx = this.getCtx();
						return ctx ? this.safeBossBusy(ctx) : false;
					},
					// 语言同理每帧现读：切语言后不必重建面板。
					() => langOf(this.runtime),
				);
			},
			{ placement: "aboveEditor" },
		);
	}
}

/**
 * 聚焦成员的输入框提示：`▸ 正在和 阿岩 说话 · /steward switch boss 回到 boss`。
 *
 * 每帧渲染都会调它，而 `runtime.lines()` 在坏 `team.json` 上抛 TeamError —— 异常一旦冒到
 * pi-tui 的定时渲染链，宿主会直接退出。所以这里自己兜：读失败也照样说出「说给谁」，
 * 另起一栏提示团队数据坏了；文件修好后下一次渲染自动回到正常文案。
 */
export function focusPrompt(
	runtime: Pick<StewardRuntime, "focus" | "lines">,
	lang: StewardLanguage = "en",
): string | undefined {
	const focus = runtime.focus;
	if (!focus) return undefined;
	try {
		const row = runtime.lines().find((r) => r.name === focus);
		return pickLang(lang, {
			en: `▸ Talking to ${row ? row.codename : focus} · /steward switch boss back to boss`,
			zh: `▸ 正在和 ${row ? row.codename : focus} 说话 · /steward switch boss 回到 boss`,
		});
	} catch {
		// 读盘失败，但「说给谁」和怎么切回 boss 照旧写出来：数据坏了也不该让用户卡在成员里。
		return pickLang(lang, {
			en: `▸ Talking to ${focus} · team data read failed · /steward switch boss back to boss`,
			zh: `▸ 正在和 ${focus} 说话 · 团队数据读取失败 · /steward switch boss 回到 boss`,
		});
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
		// 提示回调同样画在每帧渲染链上：任何异常（stale ctx、坏数据）都只丢这一行提示，
		// 绝不让整个编辑器（连带输入框）渲染失败。
		let hint: string | undefined;
		try {
			hint = this.prompt?.();
		} catch {
			hint = undefined;
		}
		if (!hint) return lines;
		// 空输入时把焦点写在边框上方（pi 的编辑器没有 placeholder 概念），
		// 有字时也留着——用户在打字时更需要知道这句话给谁。
		// M9：提示行先按显示宽度裁（窄终端下这句话比屏幕宽好几倍）。宽度 ≤ 1 时连省略号
		// 都放不下（clipDisplay 保底留 1 列内容 + 1 列 `…`，合计 2 列），直接不画提示行。
		const clipped = width >= 2 ? clipDisplay(` ${hint}`, width) : "";
		if (!clipped) return lines;
		// 配色失败（themeOf 缺失/抛错、fg 抛错或返回空串）也必须回到同一条已裁剪纯文本：
		// 不能退回去画未裁剪的 ` ${hint}`，那等于把「兜住读盘错误」又换成一次超宽。
		try {
			const theme = this.tuiTheme?.();
			if (theme) {
				const painted = theme.fg("dim", clipped);
				if (painted) return [painted, ...lines];
			}
		} catch {
			// 落到下面的纯文本分支（同一个 clipped）。
		}
		return [clipped, ...lines];
	}
}

/**
 * 输入框上方的面板：最下面恒为一行状态条，上面按需挂一块内容。
 *
 * - 对话对象是 boss：boss 有执行计划时，在状态条上方画计划框（标题 + 三态步骤），没有就只剩状态条。
 * - 对话对象是成员（`/steward switch`）：在状态条上方画该成员的聚焦头、步骤树与固定 8 行实时日志。
 *
 * 成员名单不再常驻面板，完整名单用 `/steward status` 或 `/steward view` 查看。
 */
export class StewardPanel implements Component {
	private readonly runtime: StewardRuntime;
	private readonly theme: Theme;
	/** boss 这一侧在不在干活：决定状态条右边写「esc 中断」还是「esc 退出」。 */
	private readonly bossBusy: () => boolean;
	/** 界面语言：每帧现调，热切换即时生效（不缓存全局语言）。 */
	private readonly lang: () => StewardLanguage;

	constructor(
		runtime: StewardRuntime,
		theme: Theme,
		bossBusy: () => boolean = () => false,
		lang: () => StewardLanguage = () => "en",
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
			// 加粗失败就不加粗，颜色照上。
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
		// 面板挂在 pi-tui 每帧渲染链上：`team.json` 坏掉时 `lines()` 抛 TeamError，
		// 冒出去就是宿主 uncaughtException（整个 TUI 退出）。这里统一兜成一行可读状态条，
		// 文件修好后下一帧自动恢复正常内容（`runtime.reload()` 按文件签名判断，不需要重启）。
		try {
			return this.layout(width);
		} catch (error) {
			return [this.failureBar(error, width)];
		}
	}

	private layout(width: number): string[] {
		const rows = this.runtime.lines();
		const focus = this.runtime.focus;
		const focused = focus ? rows.find((row) => row.name === focus) : undefined;
		const bossPlan = !focused ? this.runtime.bossActivePlan?.() : undefined;
		const body = focused
			? width >= NARROW_COLUMNS
				? this.focusBlock(focused, width)
				: []
			: bossPlan?.plan.steps.length
				? this.planBlock(bossPlan.plan, width)
				: [];
		return [...body, this.statusBar(rows, focused, bossPlan?.plan, width, body.length > 0)];
	}

	/**
	 * 读盘失败时的降级状态条：一行交代「数据坏了、怎么切回 boss、esc 能干什么」，
	 * 让用户知道 TUI 没崩、键还能按；宽度够才把原因摘要接在后面。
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
			// 读焦点/忙闲也失败就按 boss + esc 退出画，绝不因为兜底再抛。
		}
		// 数据坏了也不能把用户卡在成员里：切回 boss 的指引与 esc 是恒留段，
		// 宽度不够时按「先让装饰 → 会话说明 → 原因」的顺序逐级瘦身。
		const deco: Seg[] = [
			["borderMuted", GUTTER.plain],
			["accent", "steward", true],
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
		// 舍弃顺序固定为「先省略装饰 → 会话说明 → 原因」，恒留段（切回指引 + esc）永不删：
		// 装饰（横线、steward 标识、分隔点）只影响观感；会话说明（正在和谁说话）与目标身份重复；
		// 原因最后才舍，且半截的 `TeamError: in…` 既不排障又挤掉指引，不够宽就干脆不出。
		const heads: Seg[][] = [
			[...deco, ...core, ...whoPart],
			[...core, ...whoPart],
			[...core],
		];
		const candidates: Seg[][] = [];
		// 先尝试带原因（依次省装饰 → 会话说明），再尝试省原因（依次省装饰 → 会话说明），严格兑现「原因最后才舍」。
		for (const head of heads) {
			// 预算先给填充分隔（≥1 列）与其两侧留白（各 1 列）、以及原因前缀的显示宽度
			// （中文 `原因: ` 里汉字占两列）留出来，剩下的才给原因。
			const budget = width - segWidth(head) - segWidth(tail) - 3 - segWidth([["muted", reasonPrefix]]);
			if (budget >= MIN_REASON_COLS) candidates.push([...head, ["muted", `${reasonPrefix}${summarizeTuiError(error, budget, lang)}`], ...tail]);
		}
		for (const head of heads) {
			candidates.push([...head, ...tail]);
		}
		if (!who) {
			// 已在 boss 焦点且宽度在 42–59 列时，优先保住「── steward · 团队数据读取失败 · esc」，不要为了重复提示 switch boss 把错误文字藏掉。
			const shortEscTail: Seg[] = [["dim", " · "], ["muted", esc], ["borderMuted", " ─"]];
			candidates.push([...deco, ...core, ...shortEscTail]);
		}
		// 极端窄时连「错误」也想省，只剩恒留段（指引 + esc）。
		candidates.push([...tail]);
		// 再窄一档（20–43 列）：恒留段整段（44 列）放不下，但聚焦成员时最短命令本身就放得下。
		// 不给这一档的话，这一带只剩「团队数据读取失败」而没有出路——用户知道数据坏了，
		// 却看不到怎么回 boss。boss 焦点不加此档（现有错误提示保持不变）。
		if (who) candidates.push([["borderMuted", "/steward switch boss"]]);
		for (const segs of candidates) {
			const at = segs.length - tail.length;
			// 只剩尾部（恒留段自己就占了大半行）时不再加填充：行首顶一条 `────` 比留白更难看。
			if (at > 0) {
				// 填充条两侧各留 1 列，`─` 的接缝才不会贴死到内容上。
				const fill = width - segWidth(segs) - 2;
				if (fill >= 1) return this.line([...segs.slice(0, at), ["borderMuted", ` ${"─".repeat(fill)} `], ...segs.slice(at)], width);
			}
			// 窄栏：宁可不要填充条，也要把整段指引完整写出来（刚好占满也算画得下）。
			if (width - segWidth(segs) >= 0) return this.line(segs, width);
		}
		// 极端窄：连恒留段都放不下，退到最简一行交给 segLine 按显示列裁（绝不整行丢掉）。
		return this.line([...deco, ...core], width);
	}

	/** 最下面那一行：`├─ steward · 对话对象 boss [1/3] · 7 人 · 2 运行 · 任务 ──── ⚠ 1 异常 · esc 中断 ─`。 */
	private statusBar(
		rows: PanelRow[],
		focused: PanelRow | undefined,
		bossPlan: TaskPlanSnapshot | undefined,
		width: number,
		boxed: boolean,
	): string {
		const running = rows.filter((row) => row.state === "running").length;
		const lang = this.lang();
		const alerts = rows.filter((row) => row.state === "stuck" || row.state === "dead").length;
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
			["accent", "steward", true],
			...teamSegs,
			["dim", " · "],
			["muted", pickLang(lang, TEXT.talkingToLabel)],
			[focused ? "success" : "accent", who, true],
			["dim", " · "],
			// 英文绝非「1 members」：0/1/N 三态；中文保持逐字 `${n} 人`（量词无需变）。
			["text", pickLang(lang, { en: `${rows.length === 0 ? "no" : rows.length} ${rows.length === 1 ? "member" : "members"}`, zh: `${rows.length} 人` })],
			["dim", " · "],
			[running > 0 ? "accent" : "muted", pickLang(lang, { en: `${running} running`, zh: `${running} 运行` })],
		];
		const taskSegs: Seg[] = task ? [["dim", " · "], ["muted", task]] : [];
		// 右边那句要跟着行为走：boss 在干活时 esc 是「中断这一轮」，不是「退出」。
		const escape: Seg[] = [["muted", pickLang(lang, this.bossBusy() ? TEXT.escInterrupt : TEXT.escExit)]];
		const alert: Seg[] = alerts > 0 ? [["warning", pickLang(lang, { en: `⚠ ${alerts} alerts`, zh: `⚠ ${alerts} 异常` })], ["dim", " · "]] : [];
		// 放不下时按优先级逐级让位：先丢任务名，再丢异常数，最后丢右侧提示，左侧计数始终保留。
		const candidates: Array<[Seg[], Seg[]]> = [
			[[...head, ...taskSegs], [...alert, ...escape]],
			[head, [...alert, ...escape]],
			[head, escape],
			[head, []],
		];
		for (const [left, right] of candidates) {
			const tail: Seg[] = right.length ? [["borderMuted", " "], ...right, ["borderMuted", " ─"]] : [];
			const fill = width - segWidth(left) - 1 - segWidth(tail);
			if (fill >= 1) return this.line([...left, ["borderMuted", ` ${"─".repeat(fill)}`], ...tail], width);
		}
		return this.line(head, width);
	}

	/** boss 计划框：标题一行 + 每步一行。 */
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

	/** 三态步骤：✓ 已完成（淡）· ● 进行中（高亮）· ○ 待办（暗）。 */
	private stepSegs(step: TaskPlanSnapshot["steps"][number]): Seg[] {
		if (step.status === "done") return [["success", "✓ "], ["muted", step.title]];
		if (step.status === "in_progress") return [["warning", "● "], ["text", step.title, true]];
		return [["dim", `○ ${step.title}`]];
	}

	/** 聚焦成员：聚焦头 + 步骤树（如有）+ 固定行数的实时日志。 */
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
		if (focused.plan?.steps.length) {
			if (focused.plan.note) out.push(this.line([["borderMuted", GUTTER.side], ["muted", focused.plan.note]], width));
			for (const step of focused.plan.steps) out.push(this.line([["borderMuted", GUTTER.side], ...this.stepSegs(step)], width));
		}
		const marker = "  ";
		const room = Math.max(1, width - GUTTER.side.length - marker.length);
		const win = focusWindow(
			focused.recent ?? [],
			focused.lastText,
			FOCUS_WINDOW_ROWS,
			room,
			focused.state === "running" ? pickLang(lang, TEXT.thinking) : undefined,
		);
		win.lines.forEach((text, index) => {
			const isLive = win.live && index === win.lines.length - 1;
			const shown =
				index === 0 && win.hidden > 0
					? text
						? pickLang(lang, { en: `↑ ${win.hidden} lines · ${text}`, zh: `↑ ${win.hidden} 行 · ${text}` })
						: pickLang(lang, { en: `↑ ${win.hidden} lines`, zh: `↑ ${win.hidden} 行` })
					: text;
			// 补位的空行只画竖线：行数固定（防闪），但不留一串尾随空格。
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

