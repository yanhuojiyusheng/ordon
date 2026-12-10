/**
 * 工具卡片（`renderResult`）的当前界面语种。
 *
 * 为什么需要一个进程内缓存：Pi 的 `renderResult(result, options, theme, context)` 拿不到
 * `ExtensionContext`/runtime，而卡片的语言必须跟随 `config.language`（人类 UI 轨道二）。
 * 工具 `execute` 能拿到 runtime，就在执行时刷新这里的值，render 侧只读。
 *
 * 只影响人类可见卡片；模型侧 `content`/`details` 一律不写字面量，也不放进 details ——
 * 语言切换后旧卡片按当前语种重绘是可接受的（人侧热切换语义）。
 */

import type { StewardLanguage } from "../i18n/index.js";

let current: StewardLanguage = "en";

/** execute 里刷新：未配置/非法值一律按英文（与 `DEFAULT_CONFIG.language` 同口径）。 */
export function setCardLang(lang: StewardLanguage | undefined): void {
	current = lang === "zh" ? "zh" : "en";
}

/** 卡片渲染语种；没有任何 execute 刷新过时按英文。 */
export function cardLang(): StewardLanguage {
	return current;
}

/** 人读列表连接符：中文顿号、英文逗号。 */
export function cardJoin(items: readonly string[]): string {
	return items.join(current === "zh" ? "、" : ", ");
}
