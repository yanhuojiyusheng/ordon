/**
 * 提案确认框（仿 pi-goal-x 的 propose 弹窗）：确认 / 继续聊 / 取消。
 *
 * 为什么自己画而不是拼 `ui.select` + `ui.confirm`：
 *   - 草案有好几段（人、步骤、验收），confirm 的 message 只能是一段纯文本，滚不了；
 *   - 需要 Esc = 「继续聊」而不是「放弃」，select 的取消语义是 undefined，分不出来。
 *
 * 用 `ui.custom` 拿一个可交互面板：SelectList 处理 ↑↓/Enter/Esc，外面再包一圈边框，
 * 并在下方显示完整草案（超过可视高度的部分截断，因为编辑器槽位放不下无限长）。
 */

import { SelectList, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Component, SelectItem, SelectListTheme, TUI } from "@earendil-works/pi-tui";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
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

/** Esc 只暂缓。待批申请由运行时保存，以便用户稍后继续。 */
export async function hireApprovalDialog(
	ctx: ExtensionContext,
	request: HireRequest,
	signal: AbortSignal,
): Promise<boolean | undefined> {
	if (!ctx.hasUI || signal.aborted) return undefined;
	const title = [
		`雇佣审批 · ${request.id}`,
		request.reason,
		...request.members.map((member) => `${member.codename ?? member.name}（${member.name}） · ${member.role} · ${departmentLabel(member)}`),
		"Esc 暂缓 · /steward status 可重新打开",
	].join("\n");
	const approve = "同意雇佣";
	const refuse = "拒绝雇佣";
	const decision = await withDialogGuard(() => ctx.ui.select(title, [approve, refuse], { signal }));
	if (decision === approve) return true;
	if (decision === refuse) return false;
	return undefined;
}

/** 用户对提案的决定。 */
export type PlanDecision = "confirm" | "refine" | "cancel";
type PlanDialogResult = PlanDecision | "aborted";

interface ThemeLike {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

/** 三个选项的固定顺序与文案。 */
const CHOICES: Array<{ value: PlanDecision; label: string; description: string }> = [
	{ value: "confirm", label: "确认开工", description: "按这份编制计划招人并派活" },
	{ value: "refine", label: "继续聊", description: "先不落地，接着讨论改草案（Esc 也是这个）" },
	{ value: "cancel", label: "取消", description: "放弃这次任务" },
];

function selectTheme(theme: ThemeLike): SelectListTheme {
	return {
		selectedPrefix: (text) => theme.fg("accent", text),
		selectedText: (text) => theme.fg("accent", text),
		description: (text) => theme.fg("muted", text),
		scrollInfo: (text) => theme.fg("dim", text),
		noMatch: (text) => theme.fg("warning", text),
	};
}

/** 把草案文本排进边框里，宽度不够就截断。 */
function boxed(lines: string[], width: number, theme: ThemeLike, title: string): string[] {
	const inner = Math.max(10, width - 2);
	const head = `┏ ${title} `;
	const fill = Math.max(0, inner - visibleWidth(head) - 1);
	const out = [theme.fg("accent", `${head}${"━".repeat(fill)}┓`)];
	for (const line of lines) {
		const body = truncateToWidth(line, inner - 2, "…");
		const pad = Math.max(0, inner - 2 - visibleWidth(body));
		out.push(`${theme.fg("accent", "┃")} ${body}${" ".repeat(pad)} ${theme.fg("accent", "┃")}`);
	}
	out.push(theme.fg("accent", `┗${"━".repeat(inner)}┛`));
	return out;
}

/**
 * 弹确认框；返回用户的选择。没有 UI（-p / rpc）时返回 "refine"：
 * 绝不因为「画不出框」就替用户点头（pi-goal-x 同样默认不自动确认）。
 */
export async function proposePlanDialog(
	ctx: ExtensionContext,
	title: string,
	body: string[],
	signal?: AbortSignal,
): Promise<PlanDialogResult> {
	if (signal?.aborted) return "aborted";
	if (typeof ctx.ui.custom !== "function" || !ctx.hasUI) return "refine";

	const items: SelectItem[] = CHOICES.map((c) => ({ value: c.value, label: c.label, description: c.description }));
	let onAbort: (() => void) | undefined;
	const result = await withDialogGuard(() =>
		ctx.ui.custom<PlanDialogResult>((tui, theme, _kb, done) => {
			let list: SelectList | undefined;
			let lines: string[] = [];
			const finish = (decision: PlanDecision) => done(signal?.aborted ? "aborted" : decision);
			onAbort = () => done("aborted");
			signal?.addEventListener("abort", onAbort, { once: true });
			if (signal?.aborted) onAbort();

			const panel: Component & { handleInput?: (data: string) => void } = {
				invalidate() {
					lines = [];
				},
				render(width: number): string[] {
					const themeLike = theme as unknown as ThemeLike;
					list ??= new SelectList(items, items.length, selectTheme(themeLike));
					list.onSelect = (item) => finish(item.value as PlanDecision);
					// Esc = 继续聊（不是取消）：草案还在，用户想说话而已。
					list.onCancel = () => finish("refine");
					// 草案正文按终端高度截断：编辑器槽位放不下无限长，撑爆会擦掉滚动缓冲。
					const rows = (tui as unknown as TUI).terminal?.rows || 24;
					const budget = Math.max(1, rows - items.length - 8);
					const shown = body.slice(0, body.length > budget ? budget - 1 : budget);
					if (shown.length < body.length) shown.push(themeLike.fg("dim", "… 选「继续聊」后用 /steward plan 查看全文"));
					lines = [
						...boxed(shown, width, themeLike, title),
						...list.render(width),
						themeLike.fg("muted", "↑↓ 选择 · Enter 确认 · Esc 继续聊"),
					];
					return lines.map((line) => truncateToWidth(line, width, ""));
				},
				handleInput(data: string): void {
					// 这里没有输入框，只有列表：Esc 直接当「继续聊」，不要落到父组件。
					if (matchesKey(data, "escape")) {
						finish("refine");
						return;
					}
					list?.handleInput(data);
				},
			};
			return panel;
		}),
	).finally(() => {
		if (onAbort) signal?.removeEventListener("abort", onAbort);
	});

	// 宿主没实现（或 rpc 里 custom 返回 undefined）：退化成「继续聊」，让人在对话里说。
	return signal?.aborted ? "aborted" : (result ?? "refine");
}
