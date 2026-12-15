/**
 * Conflict guard between approval dialogs and full-screen views.
 *
 * Only used for hire approvals that need a human decision (first team build on an empty roster, a single batch
 * exceeding the expansion threshold).
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { pickLang, type StewardLanguage } from "../i18n/index.js";
import type { HireRequest } from "../team/approval.js";
import { departmentLabel } from "../team/department.js";
import { sanitizeCellText } from "./view/canvas.js";

/** External UI hooks around the dialog (e.g. the full-screen view collapses while the dialog is open and restores after). */
export interface DialogGuard {
	before(): void;
	after(): void;
}

const dialogGuards = new Set<DialogGuard>();

/** Register a dialog guard; returns the unregister function. */
export function registerDialogGuard(guard: DialogGuard): () => void {
	dialogGuards.add(guard);
	return () => dialogGuards.delete(guard);
}

/** Wrap an interactive dialog with the registered guards. */
export async function withDialogGuard<T>(run: () => Promise<T>): Promise<T> {
	const active = [...dialogGuards];
	for (const guard of active) {
		try {
			guard.before();
		} catch {
			// A throwing guard must never block the approval dialog.
		}
	}
	try {
		return await run();
	} finally {
		for (const guard of active.reverse()) {
			try {
				guard.after();
			} catch {
				// Same as above.
			}
		}
	}
}

/**
 * Esc only defers. The pending request is kept by the runtime so the user can continue later.
 *
 * `lang` defaults to `en` (same convention as `DEFAULT_CONFIG.language`): production paths without a configured
 * language must still emit English, while team-side code that needs Chinese passes `"zh"` explicitly.
 */
export async function hireApprovalDialog(
	ctx: ExtensionContext,
	request: HireRequest,
	signal: AbortSignal,
	lang: StewardLanguage = "en",
): Promise<boolean | undefined> {
	if (!ctx.hasUI || signal.aborted) return undefined;
	// The title is rendered straight into the terminal, so each dynamic field (request id/reason, member codename/name/role/department) is
	// stripped of C0/C1 control characters and ANSI escapes before it is joined: a forged `team.json` or an old pending request could
	// otherwise carry ESC/OSC into the approval dialog. Only fields are sanitized, never the joined copy, so the dialog's newlines survive.
	const title = [
		pickLang(lang, { en: `Hire approval · ${sanitizeCellText(request.id)}`, zh: `雇佣审批 · ${sanitizeCellText(request.id)}` }),
		pickLang(lang, { en: sanitizeCellText(request.reason), zh: sanitizeCellText(request.reasonZh ?? request.reason) }),
		...request.members.map((member) => {
			const deptNote = member.parentDepartment
				? `${member.parentDepartment}/${departmentLabel(member, lang)}`
				: departmentLabel(member, lang);
			const tempNote = member.temporary
				? pickLang(lang, { en: " [temp]", zh: " [临时]" })
				: "";
			const cloneNote = member.cloneFrom
				? pickLang(lang, { en: ` · cloned from ${member.cloneFrom}`, zh: ` · 克隆自 ${member.cloneFrom}` })
				: "";
			// Per-field, not per-line: the three separators and the parentheses are literal copy and must stay untouched.
			const code = sanitizeCellText(member.codename ?? member.name);
			const name = sanitizeCellText(member.name);
			const role = sanitizeCellText(member.role);
			const dept = sanitizeCellText(deptNote);
			const clone = sanitizeCellText(cloneNote);
			return pickLang(lang, {
				en: `${code} (${name}) · ${role}${tempNote} · ${dept}${clone}`,
				zh: `${code}（${name}） · ${role}${tempNote} · ${dept}${clone}`,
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
