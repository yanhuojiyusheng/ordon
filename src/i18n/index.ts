/**
 * 界面语言基建：语言标记与双语文本的最小零依赖实现。
 *
 * 只放类型与纯函数，不引入 node 内置或第三方依赖 —— 会被 rack 的
 * `--experimental-strip-types` 直跑链以 type-only 方式引用。
 */

/** 团队界面语言：`en`（默认）或 `zh`。 */
export type StewardLanguage = "en" | "zh";

/** 一份文案的中英两版，`pickLang` 按语言挑选。 */
export interface BilingualText {
	readonly en: string;
	readonly zh: string;
}

/** 按语言挑文案：`zh` 用中文，其余（含未配置）一律用英文。 */
export function pickLang(lang: StewardLanguage | undefined, text: BilingualText): string {
	return lang === "zh" ? text.zh : text.en;
}
