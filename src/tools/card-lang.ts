/**
 * Current UI language of tool cards (`renderResult`).
 *
 * Why an in-process cache is needed: Pi's `renderResult(result, options, theme, context)` has no access to the
 * `ExtensionContext`/runtime, yet a card's language must follow `config.language` (human UI track two). Tool `execute`
 * does have the runtime, so it refreshes the value there while the render side only reads it.
 *
 * It affects human-visible cards only; the model side never puts literals into `content`/`details`, nor into details —
 * old cards being redrawn in the current language after a language switch is acceptable (human-side hot-switch semantics).
 */

import type { StewardLanguage } from "../i18n/index.js";

let current: StewardLanguage = "en";

/** Refreshed from execute: unset/illegal values always fall back to English (same rule as `DEFAULT_CONFIG.language`). */
export function setCardLang(lang: StewardLanguage | undefined): void {
	current = lang === "zh" ? "zh" : "en";
}

/** Card rendering language; English when no execute has refreshed it. */
export function cardLang(): StewardLanguage {
	return current;
}

/** Human-readable list separator: Chinese enumeration comma for zh, comma for en. */
export function cardJoin(items: readonly string[]): string {
	return items.join(current === "zh" ? "、" : ", ");
}
