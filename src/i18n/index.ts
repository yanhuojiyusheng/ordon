/**
 * UI language infrastructure: the minimal zero-dependency implementation of language tags and bilingual text.
 *
 * Only types and pure functions live here; no node built-ins or third-party dependencies — the rack
 * `--experimental-strip-types` direct-run chain refers to this module type-only.
 */

/** Team UI language: `en` (default) or `zh`. */
export type StewardLanguage = "en" | "zh";

/** The English and Chinese versions of one copy; `pickLang` selects by language. */
export interface BilingualText {
	readonly en: string;
	readonly zh: string;
}

/** Pick copy by language: `zh` uses Chinese, everything else (including unset) uses English. */
export function pickLang(lang: StewardLanguage | undefined, text: BilingualText): string {
	return lang === "zh" ? text.zh : text.en;
}
