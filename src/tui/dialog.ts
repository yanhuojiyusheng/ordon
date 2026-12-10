/**
 * 审批弹窗与全屏视图冲突守卫。
 *
 * 仅用于需要用户人工拍板的雇佣审批（空团队首批组队、单批超阈值扩编）。
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { pickLang, type StewardLanguage } from "../i18n/index.js";
import type { HireRequest } from "../team/approval.js";
import { departmentLabel } from "../team/department.js";

/** 弹窗打开前后的外部界面钩子（例如全屏视图在弹窗期间自动收起，关闭后恢复）。 */
export interface DialogGuard {
	before(): void;
	after(): void;
}

const dialogGuards = new Set<DialogGuard>();

/** 注册弹窗守卫，返回注销函数。 */
export function registerDialogGuard(guard: DialogGuard): () => void {
	dialogGuards.add(guard);
	return () => dialogGuards.delete(guard);
}

/** 用已注册守卫包裹交互弹窗。 */
export async function withDialogGuard<T>(run: () => Promise<T>): Promise<T> {
	const active = [...dialogGuards];
	for (const guard of active) {
		try {
			guard.before();
		} catch {
			// 守卫异常不得阻断审批弹窗。
		}
	}
	try {
		return await run();
	} finally {
		for (const guard of active.reverse()) {
			try {
				guard.after();
			} catch {
				// 同上。
			}
		}
	}
}

/**
 * Esc 只暂缓。待批申请由运行时保存，以便用户稍后继续。
 *
 * `lang` 默认 `en`（与 `DEFAULT_CONFIG.language` 同口径）：未配置语言的线上路径也必须出英文，
 * 团队侧需要中文就显式传 `"zh"`。
 */
export async function hireApprovalDialog(
	ctx: ExtensionContext,
	request: HireRequest,
	signal: AbortSignal,
	lang: StewardLanguage = "en",
): Promise<boolean | undefined> {
	if (!ctx.hasUI || signal.aborted) return undefined;
	const title = [
		pickLang(lang, { en: `Hire approval · ${request.id}`, zh: `雇佣审批 · ${request.id}` }),
		request.reason,
		...request.members.map((member) => {
			const deptNote = member.parentDepartment
				? `${member.parentDepartment}/${departmentLabel(member, lang)}`
				: departmentLabel(member, lang);
			const cloneNote = member.cloneFrom
				? pickLang(lang, { en: ` · cloned from ${member.cloneFrom}`, zh: ` · 克隆自 ${member.cloneFrom}` })
				: "";
			return pickLang(lang, {
				en: `${member.codename ?? member.name} (${member.name}) · ${member.role} · ${deptNote}${cloneNote}`,
				zh: `${member.codename ?? member.name}（${member.name}） · ${member.role} · ${deptNote}${cloneNote}`,
			});
		}),
		pickLang(lang, { en: "Esc to defer · reopen with /steward status", zh: "Esc 暂缓 · /steward status 可重新打开" }),
	].join("\n");
	const approve = pickLang(lang, { en: "Approve hire", zh: "同意雇佣" });
	const refuse = pickLang(lang, { en: "Refuse hire", zh: "拒绝雇佣" });
	const decision = await withDialogGuard(() => ctx.ui.select(title, [approve, refuse], { signal }));
	if (decision === approve) return true;
	if (decision === refuse) return false;
	return undefined;
}
