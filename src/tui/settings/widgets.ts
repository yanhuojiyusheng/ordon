import {
	type Component,
	Container,
	fuzzyFilter,
	getKeybindings,
	getSelectPageIndex,
	Input,
	Key,
	matchesKey,
	type SelectItem,
	SelectList,
	type SelectListTheme,
	type SettingItem,
	type SettingsListTheme,
	Spacer,
	Text,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { pickLang, type StewardLanguage } from "../../i18n/index.js";
import type { ConfigPatch } from "../../project/config.js";
import type { StewardConfig } from "../../team/types.js";
import { formatDurationMs } from "./format.js";
import {
	initialNumericEditorText,
	type NumericSettingSpec,
	parseDurationEditorMs,
} from "./numeric.js";
import type { SettingsThemeLike } from "./types.js";

const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

export function paint(theme: SettingsThemeLike | undefined, color: string, text: string, bold = false): string {
	let out = text;
	if (bold && typeof theme?.bold === "function") out = theme.bold(out);
	if (typeof theme?.fg === "function") {
		try {
			return theme.fg(color, out);
		} catch {
			return out;
		}
	}
	return out;
}

export function buildSettingsListTheme(theme: SettingsThemeLike | undefined): SettingsListTheme {
	return {
		label: (text, selected) => (selected ? paint(theme, "accent", text, true) : text),
		value: (text, selected) => (selected ? paint(theme, "accent", text) : paint(theme, "muted", text)),
		description: (text) => paint(theme, "dim", text),
		cursor: paint(theme, "accent", "→ "),
		hint: (text) => paint(theme, "dim", text),
	};
}

export function buildSelectListTheme(theme: SettingsThemeLike | undefined): SelectListTheme {
	return {
		selectedPrefix: (text) => paint(theme, "accent", text),
		selectedText: (text) => paint(theme, "accent", text, true),
		description: (text) => paint(theme, "muted", text),
		scrollInfo: (text) => paint(theme, "dim", text),
		noMatch: (text) => paint(theme, "dim", text),
	};
}

export class BorderLine implements Component {
	private readonly theme: SettingsThemeLike | undefined;

	constructor(theme: SettingsThemeLike | undefined) {
		this.theme = theme;
	}

	invalidate(): void {}

	render(width: number): string[] {
		return [paint(this.theme, "borderMuted", "─".repeat(Math.max(1, width)))];
	}
}

function isNumericControlKey(data: string): boolean {
	return (
		data === "\x7f" ||
		data === "\b" ||
		data === "\x1b[D" ||
		data === "\x1b[C" ||
		data === "\x1b[3~" ||
		data === "\x1b[H" ||
		data === "\x1b[F" ||
		matchesKey(data, Key.left) ||
		matchesKey(data, Key.right) ||
		matchesKey(data, Key.home) ||
		matchesKey(data, Key.end) ||
		matchesKey(data, Key.backspace) ||
		matchesKey(data, Key.delete) ||
		matchesKey(data, Key.ctrl("a")) ||
		matchesKey(data, Key.ctrl("e")) ||
		matchesKey(data, Key.ctrl("u")) ||
		matchesKey(data, Key.ctrl("k")) ||
		matchesKey(data, Key.ctrl("w"))
	);
}

/** Numeric input submenu: accepts 0-9 (or duration labels like `30s`/`0.5m`/`500ms` for duration settings); unchanged Enter is a no-op so sub-unit configs are never overwritten. */
export class NumericInputSubmenu extends Container {
	private readonly input: Input;
	private readonly errorText: Text;
	private readonly spec: NumericSettingSpec;
	private readonly lang: StewardLanguage;
	private readonly theme: SettingsThemeLike | undefined;
	private readonly initialRaw: string;
	private readonly onCommit: (patch: ConfigPatch) => void;
	private readonly onCancel: () => void;
	private dirty = false;

	constructor(
		spec: NumericSettingSpec,
		cfg: StewardConfig,
		lang: StewardLanguage,
		theme: SettingsThemeLike | undefined,
		onCommit: (patch: ConfigPatch) => void,
		onCancel: () => void,
	) {
		super();
		this.spec = spec;
		this.lang = lang;
		this.theme = theme;
		this.initialRaw = initialNumericEditorText(spec, cfg);
		this.onCommit = onCommit;
		this.onCancel = onCancel;

		const rangeLabel = spec.allowZeroOff
			? pickLang(lang, {
				en: `Range: ${spec.zeroHint?.en ?? "0 = Off"} or ${spec.min}–${spec.max} (${spec.unitName.en})`,
				zh: `范围：${spec.zeroHint?.zh ?? "0 = 关闭"} 或 ${spec.min}～${spec.max}（单位：${spec.unitName.zh}）`,
			})
			: pickLang(lang, {
				en: `Range: ${spec.min}–${spec.max} (${spec.unitName.en})`,
				zh: `范围：${spec.min}～${spec.max}（单位：${spec.unitName.zh}）`,
			});

		this.addChild(new Text(paint(theme, "accent", pickLang(lang, spec.title), true), 0, 0));
		this.addChild(new Text(paint(theme, "muted", pickLang(lang, spec.description)), 0, 0));
		this.addChild(new Text(paint(theme, "dim", rangeLabel), 0, 0));
		this.addChild(new Spacer(1));

		this.input = new Input();
		for (const ch of this.initialRaw) {
			this.input.handleInput(ch);
		}
		this.input.onSubmit = () => this.tryCommit();
		this.addChild(this.input);

		this.errorText = new Text("", 0, 0);
		this.addChild(this.errorText);
		this.addChild(
			new Text(
				paint(
					theme,
					"dim",
					spec.duration
						? pickLang(lang, {
							en: `  Enter ${spec.unitName.en} (e.g. 15) or duration (30s / 0.5m / 500ms) · ←/→ cursor · Enter confirm · Esc back`,
							zh: `  输入${spec.unitName.zh}（如 15）或带单位时长（30s / 0.5m / 500ms）· ←/→ 移动光标 · Enter 确认 · Esc 返回`,
						})
						: pickLang(lang, {
							en: "  Digits 0–9 only · ←/→ cursor · Enter confirm · Esc back",
							zh: "  仅限输入数字 0–9 · ←/→ 移动光标 · Enter 确认 · Esc 返回",
						}),
				),
				0,
				0,
			),
		);
	}

	private tryCommit(): void {
		const raw = this.input.getValue().trim();
		// Opening the editor and pressing Enter without modifying the prefilled value must never silently overwrite a finer-grained config.
		if (!this.dirty && raw === this.initialRaw) {
			this.errorText.setText("");
			this.onCancel();
			return;
		}
		if (this.spec.duration) {
			const meta = this.spec.duration;
			const ms = parseDurationEditorMs(raw, meta);
			if (!raw || !Number.isFinite(ms)) {
				this.errorText.setText(
					paint(
						this.theme,
						"error",
						pickLang(this.lang, {
							en: `  Please enter a whole number of ${this.spec.unitName.en} or a duration like 30s / 0.5m / 500ms`,
							zh: `  请输入整数${this.spec.unitName.zh}或带单位时长（如 30s / 0.5m / 500ms）`,
						}),
					),
				);
				return;
			}
			const valid = (meta.allowZeroOff && ms === 0) || (ms >= meta.minMs && ms <= meta.maxMs);
			if (!valid) {
				const minLabel = formatDurationMs(meta.minMs, "1ms");
				const maxLabel = formatDurationMs(meta.maxMs, `${this.spec.max}`);
				const msg = meta.allowZeroOff
					? pickLang(this.lang, {
						en: `  Out of range: must be 0 or ${minLabel}–${maxLabel}`,
						zh: `  数值超出范围：须为 0 或 ${minLabel}～${maxLabel}`,
					})
					: pickLang(this.lang, {
						en: `  Out of range: must be between ${minLabel} and ${maxLabel}`,
						zh: `  数值超出范围：须在 ${minLabel}～${maxLabel} 之间`,
					});
				this.errorText.setText(paint(this.theme, "error", msg));
				return;
			}
			this.errorText.setText("");
			this.onCommit(meta.toPatchMs(ms));
			return;
		}
		if (!raw || !/^\d+$/.test(raw)) {
			this.errorText.setText(
				paint(this.theme, "error", pickLang(this.lang, { en: "  Please enter a valid number", zh: "  请输入有效数字" })),
			);
			return;
		}
		const num = Number.parseInt(raw, 10);
		const valid = (this.spec.allowZeroOff && num === 0) || (num >= this.spec.min && num <= this.spec.max);
		if (!valid) {
			const msg = this.spec.allowZeroOff
				? pickLang(this.lang, {
					en: `  Out of range: must be 0 or ${this.spec.min}–${this.spec.max}`,
					zh: `  数值超出范围：须为 0 或 ${this.spec.min}～${this.spec.max}`,
				})
				: pickLang(this.lang, {
					en: `  Out of range: must be between ${this.spec.min} and ${this.spec.max}`,
					zh: `  数值超出范围：须在 ${this.spec.min}～${this.spec.max} 之间`,
				});
			this.errorText.setText(paint(this.theme, "error", msg));
			return;
		}
		this.errorText.setText("");
		this.onCommit(this.spec.toPatch(num));
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (data === "\r" || data === "\n" || kb.matches(data, "tui.select.confirm")) {
			this.tryCommit();
			return;
		}
		if (data === "\x1b" || kb.matches(data, "tui.select.cancel")) {
			this.onCancel();
			return;
		}
		if (isNumericControlKey(data)) {
			const before = this.input.getValue();
			this.input.handleInput(data);
			if (this.input.getValue() !== before) {
				this.dirty = true;
				this.errorText.setText("");
			}
			return;
		}
		// Handle bracketed paste: filter to allowed characters (`0-9` for plain integers; `0-9`, `.`, `m`, `s` for durations).
		let payload = data;
		if (payload.startsWith(BRACKETED_PASTE_START)) payload = payload.slice(BRACKETED_PASTE_START.length);
		if (payload.endsWith(BRACKETED_PASTE_END)) payload = payload.slice(0, -BRACKETED_PASTE_END.length);
		const allowed = this.spec.duration ? payload.replace(/[^0-9.msMShH]+/g, "") : payload.replace(/\D+/g, "");
		if (!allowed) return;
		this.errorText.setText("");
		const before = this.input.getValue();
		for (const ch of allowed) {
			this.input.handleInput(ch);
		}
		if (this.input.getValue() !== before) {
			this.dirty = true;
		}
	}
}

export interface InteractiveSettingsListOptions {
	enableSearch?: boolean;
	hintText: () => string;
	emptyLabel?: () => string;
	noMatchLabel?: () => string;
	onAdjust?: (id: string, delta: -1 | 1) => boolean;
}

/**
 * Enhanced Pi-style settings list: on top of the native `SettingsList` look and interaction it adds:
 * - `←`/`→` arrow keys to step numeric values directly or cycle enum values in both directions (while the search box is
 *   empty);
 * - a bilingual hint bar and full-table refresh (the focus stays in place when the language switches).
 */
export class InteractiveSettingsList implements Component {
	readonly capturesViewportInput = true;
	private items: SettingItem[];
	private filteredItems: SettingItem[];
	private readonly maxVisible: number;
	private readonly theme: SettingsListTheme;
	private readonly onChange: (id: string, newValue: string) => void;
	private readonly onCancel: () => void;
	private readonly options: InteractiveSettingsListOptions;
	private readonly searchEnabled: boolean;
	private readonly searchInput?: Input;
	private selectedIndex = 0;
	private mousePressedIndex: number | undefined;
	private submenuComponent: Component | null = null;
	private submenuItemIndex: number | null = null;

	constructor(
		items: SettingItem[],
		maxVisible: number,
		theme: SettingsListTheme,
		onChange: (id: string, newValue: string) => void,
		onCancel: () => void,
		options: InteractiveSettingsListOptions,
	) {
		this.items = items;
		this.filteredItems = items;
		this.maxVisible = maxVisible;
		this.theme = theme;
		this.onChange = onChange;
		this.onCancel = onCancel;
		this.options = options;
		this.searchEnabled = options.enableSearch === true;
		if (this.searchEnabled) {
			this.searchInput = new Input();
		}
	}

	updateValue(id: string, newValue: string): void {
		const item = this.items.find((i) => i.id === id);
		if (item) item.currentValue = newValue;
	}

	selectItem(id: string): void {
		const display = this.getDisplayItems();
		const idx = display.findIndex((i) => i.id === id);
		if (idx !== -1) this.selectedIndex = idx;
	}

	replaceItems(nextItems: SettingItem[], preserveId?: string): void {
		const activeId = preserveId ?? this.getDisplayItems()[this.selectedIndex]?.id;
		this.items = nextItems;
		const query = this.searchInput?.getValue() ?? "";
		this.filteredItems = query
			? fuzzyFilter(this.items, query, (item) => `${item.label} ${item.id} ${item.description ?? ""}`)
			: this.items;
		if (activeId) {
			const nextIdx = this.filteredItems.findIndex((i) => i.id === activeId);
			this.selectedIndex = nextIdx !== -1 ? nextIdx : Math.min(this.selectedIndex, Math.max(0, this.filteredItems.length - 1));
		} else {
			this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.filteredItems.length - 1));
		}
	}

	invalidate(): void {
		this.submenuComponent?.invalidate();
	}

	render(width: number): string[] {
		if (this.submenuComponent) {
			return [...this.submenuComponent.render(width)];
		}
		return this.renderMainList(width);
	}

	private renderMainList(width: number): string[] {
		const lines: string[] = [];
		if (this.searchEnabled && this.searchInput) {
			lines.push(...this.searchInput.render(width));
			lines.push("");
		}
		if (this.items.length === 0) {
			lines.push(this.theme.hint(this.options.emptyLabel?.() ?? "  No settings available"));
			if (this.searchEnabled) this.addHintLine(lines, width);
			return lines;
		}
		const displayItems = this.getDisplayItems();
		if (displayItems.length === 0) {
			lines.push(truncateToWidth(this.theme.hint(this.options.noMatchLabel?.() ?? "  No matching settings"), width));
			this.addHintLine(lines, width);
			return lines;
		}

		const { startIndex, endIndex } = this.getVisibleRange(displayItems);
		const maxLabelWidth = Math.min(36, Math.max(...this.items.map((item) => visibleWidth(item.label))));

		for (let i = startIndex; i < endIndex; i += 1) {
			const item = displayItems[i];
			if (!item) continue;
			const isSelected = i === this.selectedIndex;
			const prefix = isSelected ? this.theme.cursor : "  ";
			const prefixWidth = visibleWidth(prefix);
			const labelPadded = item.label + " ".repeat(Math.max(0, maxLabelWidth - visibleWidth(item.label)));
			const labelText = this.theme.label(labelPadded, isSelected);
			const separator = "  ";
			const usedWidth = prefixWidth + maxLabelWidth + visibleWidth(separator);
			const valueMaxWidth = Math.max(4, width - usedWidth - 2);
			const valueText = this.theme.value(truncateToWidth(item.currentValue, valueMaxWidth, ""), isSelected);
			lines.push(truncateToWidth(prefix + labelText + separator + valueText, width));
		}

		if (startIndex > 0 || endIndex < displayItems.length) {
			const scrollText = `  (${this.selectedIndex + 1}/${displayItems.length})`;
			lines.push(this.theme.hint(truncateToWidth(scrollText, width - 2, "")));
		}

		const selectedItem = displayItems[this.selectedIndex];
		if (selectedItem?.description) {
			lines.push("");
			const wrappedDesc = wrapTextWithAnsi(selectedItem.description, Math.max(10, width - 4));
			for (const line of wrappedDesc) {
				lines.push(this.theme.description(`  ${line}`));
			}
		}

		this.addHintLine(lines, width);
		return lines;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.submenuComponent) {
			const result = this.submenuComponent.handleMouse?.(event);
			return result ? { ...result, focus: true } : undefined;
		}
		if (this.searchEnabled && this.searchInput) {
			if (event.y === 0) {
				const result = this.searchInput.handleMouse?.(event);
				return result ? { ...result, focus: true } : undefined;
			}
			if (event.y === 1) return undefined;
		}
		const displayItems = this.getDisplayItems();
		if (displayItems.length === 0) return undefined;
		if (event.type === "wheel" && event.wheelDelta) {
			const delta = event.wheelDelta < 0 ? -1 : 1;
			const prev = this.selectedIndex;
			this.selectedIndex = Math.max(0, Math.min(displayItems.length - 1, this.selectedIndex + delta));
			return { handled: true, render: this.selectedIndex !== prev };
		}
		if (event.button !== "left" || (event.type !== "press" && event.type !== "click")) return undefined;
		const rowOffset = this.searchEnabled ? 2 : 0;
		const { startIndex, endIndex } = this.getVisibleRange(displayItems);
		const itemIndex = startIndex + event.y - rowOffset;
		if (itemIndex < startIndex || itemIndex >= endIndex) return undefined;
		if (event.type === "press") {
			this.mousePressedIndex = itemIndex;
			this.selectedIndex = itemIndex;
			return { handled: true, focus: true };
		}
		if (event.type === "click") {
			this.selectedIndex = this.mousePressedIndex ?? itemIndex;
			this.mousePressedIndex = undefined;
			this.activateItem();
			return { handled: true };
		}
		return undefined;
	}

	handleInput(data: string): void {
		if (this.submenuComponent) {
			this.submenuComponent.handleInput?.(data);
			return;
		}
		const kb = getKeybindings();
		const displayItems = this.getDisplayItems();
		const searchEmpty = !this.searchEnabled || (this.searchInput?.getValue().length ?? 0) === 0;
		const pageIndex = getSelectPageIndex(kb, data, this.selectedIndex, displayItems.length, this.maxVisible);

		if (kb.matches(data, "tui.select.up")) {
			if (displayItems.length === 0) return;
			this.selectedIndex = this.selectedIndex === 0 ? displayItems.length - 1 : this.selectedIndex - 1;
			return;
		}
		if (kb.matches(data, "tui.select.down")) {
			if (displayItems.length === 0) return;
			this.selectedIndex = this.selectedIndex === displayItems.length - 1 ? 0 : this.selectedIndex + 1;
			return;
		}
		if (pageIndex !== undefined) {
			if (displayItems.length === 0) return;
			this.selectedIndex = pageIndex;
			return;
		}
		if (searchEmpty && (data === "\x1b[D" || matchesKey(data, Key.left))) {
			this.adjustSelected(-1);
			return;
		}
		if (searchEmpty && (data === "\x1b[C" || matchesKey(data, Key.right))) {
			this.adjustSelected(1);
			return;
		}
		if (kb.matches(data, "tui.select.confirm") || (data === " " && searchEmpty)) {
			this.activateItem();
			return;
		}
		if (kb.matches(data, "tui.select.cancel")) {
			this.onCancel();
			return;
		}
		if (this.searchEnabled && this.searchInput) {
			const prev = this.searchInput.getValue();
			this.searchInput.handleInput(data);
			const next = this.searchInput.getValue();
			if (next !== prev) this.applyFilter(next);
		}
	}

	private adjustSelected(delta: -1 | 1): void {
		const item = this.getDisplayItems()[this.selectedIndex];
		if (!item) return;
		if (this.options.onAdjust?.(item.id, delta)) return;
		if (item.values && item.values.length > 0) {
			const idx = item.values.indexOf(item.currentValue);
			const base = idx === -1 ? 0 : idx;
			const nextIdx = (base + delta + item.values.length) % item.values.length;
			const nextVal = item.values[nextIdx];
			if (nextVal !== undefined) {
				item.currentValue = nextVal;
				this.onChange(item.id, nextVal);
			}
		}
	}

	private getDisplayItems(): SettingItem[] {
		return this.searchEnabled ? this.filteredItems : this.items;
	}

	private getVisibleRange(displayItems: readonly SettingItem[]): { startIndex: number; endIndex: number } {
		const startIndex = Math.max(
			0,
			Math.min(this.selectedIndex - Math.floor(this.maxVisible / 2), displayItems.length - this.maxVisible),
		);
		return { startIndex, endIndex: Math.min(startIndex + this.maxVisible, displayItems.length) };
	}

	private activateItem(): void {
		const item = this.getDisplayItems()[this.selectedIndex];
		if (!item) return;
		if (item.submenu) {
			this.submenuItemIndex = this.selectedIndex;
			this.submenuComponent = item.submenu(item.currentValue, (selectedValue?: string) => {
				if (selectedValue !== undefined) {
					item.currentValue = selectedValue;
					this.onChange(item.id, selectedValue);
				}
				this.submenuComponent = null;
				if (this.submenuItemIndex !== null) {
					this.selectedIndex = this.submenuItemIndex;
					this.submenuItemIndex = null;
				}
			});
		} else if (item.values && item.values.length > 0) {
			const idx = item.values.indexOf(item.currentValue);
			const nextIdx = (idx + 1) % item.values.length;
			const nextVal = item.values[nextIdx];
			if (nextVal !== undefined) {
				item.currentValue = nextVal;
				this.onChange(item.id, nextVal);
			}
		}
	}

	private applyFilter(query: string): void {
		this.filteredItems = query
			? fuzzyFilter(this.items, query, (item) => `${item.label} ${item.id} ${item.description ?? ""}`)
			: this.items;
		this.selectedIndex = 0;
	}

	private addHintLine(lines: string[], width: number): void {
		lines.push("");
		lines.push(truncateToWidth(this.theme.hint(this.options.hintText()), width));
	}
}

/** Single-level fuzzy-search select submenu (modeled on Pi's `SelectSubmenu`). */
export class SearchableSelectSubmenu extends Container {
	private selectList: SelectList;
	private readonly listChildIndex: number;
	private readonly allOptions: SelectItem[];
	private readonly searchInput: Input;
	private readonly theme: SettingsThemeLike | undefined;
	private readonly onSelectCb: (value: string) => void;
	private readonly onCancelCb: () => void;

	constructor(
		title: string,
		description: string,
		options: SelectItem[],
		currentValue: string,
		lang: StewardLanguage,
		theme: SettingsThemeLike | undefined,
		onSelect: (value: string) => void,
		onCancel: () => void,
	) {
		super();
		this.allOptions = options;
		this.theme = theme;
		this.onSelectCb = onSelect;
		this.onCancelCb = onCancel;

		this.addChild(new Text(paint(theme, "accent", title, true), 0, 0));
		if (description) {
			this.addChild(new Text(paint(theme, "muted", description), 0, 0));
		}
		this.addChild(new Spacer(1));
		this.searchInput = new Input();
		this.searchInput.onSubmit = () => {
			this.selectList.handleInput("\r");
		};
		this.addChild(this.searchInput);
		this.addChild(new Spacer(1));

		this.selectList = this.buildList(options, currentValue);
		this.listChildIndex = this.children.length;
		this.addChild(this.selectList);

		this.addChild(new Spacer(1));
		this.addChild(
			new Text(
				paint(
					theme,
					"dim",
					pickLang(lang, {
						en: "  Type to search · ↑↓ navigate · Enter select · Esc back",
						zh: "  直接输入搜索 · ↑↓ 移动 · Enter 选择 · Esc 返回",
					}),
				),
				0,
				0,
			),
		);
	}

	private buildList(options: SelectItem[], preselect: string): SelectList {
		const list = new SelectList(options, Math.min(Math.max(options.length, 1), 10), buildSelectListTheme(this.theme), {
			minPrimaryColumnWidth: 14,
			maxPrimaryColumnWidth: 46,
		});
		const idx = options.findIndex((o) => o.value === preselect);
		if (idx !== -1) list.setSelectedIndex(idx);
		list.onSelect = (item) => this.onSelectCb(item.value);
		list.onCancel = this.onCancelCb;
		return list;
	}

	private applyFilter(query: string): void {
		const filtered = query
			? fuzzyFilter(this.allOptions, query, (item) => `${item.label} ${item.value} ${item.description ?? ""}`)
			: this.allOptions;
		const nextList = this.buildList(filtered, "");
		this.children[this.listChildIndex] = nextList;
		this.selectList = nextList;
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		const isNav =
			kb.matches(data, "tui.select.up") ||
			kb.matches(data, "tui.select.down") ||
			kb.matches(data, "tui.select.pageUp") ||
			kb.matches(data, "tui.select.pageDown") ||
			kb.matches(data, "tui.select.confirm") ||
			kb.matches(data, "tui.select.cancel");
		if (isNav) {
			this.selectList.handleInput(data);
			return;
		}
		const prev = this.searchInput.getValue();
		this.searchInput.handleInput(data);
		const next = this.searchInput.getValue();
		if (next !== prev) this.applyFilter(next);
	}
}
