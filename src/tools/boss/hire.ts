import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { pickLang } from "../../i18n/index.js";
import { appendCompactCapacityLine } from "../../workflow/capacity.js";
import type { OrdonRuntime } from "../../workflow/runtime.js";
import { cardJoin, cardLang, setCardLang } from "../card-lang.js";
import { bossHireParametersSchema, flattenHireParams, hireToolDocs } from "../hire-schema.js";

type HireDetails = {
	ok: boolean;
	status: Awaited<ReturnType<OrdonRuntime["hire"]>>["status"] | "blocked";
	requestId?: string;
	members: Array<{ name: string; codename: string }>;
};

const APPROVAL_SUMMARIES = {
	pending: { en: "Pending approval", zh: "待审批" },
	rejected: { en: "Not approved", zh: "未获批准" },
} as const;

export function createHireTool(
	getRuntime: (ctx: ExtensionContext) => OrdonRuntime,
): ToolDefinition<typeof bossHireParametersSchema, HireDetails> {
	const docs = hireToolDocs("boss");
	return {
		name: "hire",
		label: "Hire",
		exposure: "model-only",
		executionMode: "sequential",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		parameters: bossHireParametersSchema,
		async execute(_id, params, signal, _onUpdate, ctx) {
			// A user abort is a normal outcome, not a crash: return the same clean cancelled result as talk / rework_task
			// (plain `throwIfAborted` would surface as an uncaught AbortError error card instead).
			if (signal?.aborted) {
				return { content: [{ type: "text", text: "hire cancelled." }], details: { ok: false, status: "blocked", members: [] }, isError: true };
			}
			const runtime = getRuntime(ctx);
			setCardLang(runtime.config?.language);
			const blocked = runtime.hireBlock();
			if (blocked) {
				return { content: [{ type: "text", text: blocked }], details: { ok: false, status: "blocked", members: [] }, isError: true };
			}
			const flattened = flattenHireParams(params, "boss");
			if (!flattened.ok) {
				return { content: [{ type: "text", text: flattened.message }], details: { ok: false, status: "error", members: [] }, isError: true };
			}
			const needsAttach = flattened.existingMoves.length > 0 || flattened.poolAttachments.length > 0;
			const result =
				needsAttach && typeof runtime.hireWithExistingMoves === "function"
					? await runtime.hireWithExistingMoves(
							flattened.inputs,
							flattened.existingMoves,
							undefined,
							undefined,
							flattened.poolAttachments,
						)
					: await runtime.hire(flattened.inputs);

			let text = result.message;

			if (result.ok && result.status === "admitted") {
				text = appendCompactCapacityLine(text, runtime.formatCapacityLine?.("boss") ?? "");
			}

			return {
				content: [{ type: "text", text }],
				details: {
					ok: result.ok,
					status: result.status,
					requestId: result.requestId,
					members: result.members.map(({ name, codename }) => ({ name, codename })),
				},
				isError: result.status === "error",
			};
		},
		renderResult(result, { expanded }, theme, { outputPad, isError }) {
			const { details } = result;
			if (!expanded && details?.status === "admitted") {
				const names = cardJoin(details.members.map(({ name, codename }) => codename || name));
				return new Text(`${theme.fg("success", pickLang(cardLang(), { en: "Hired", zh: "已入册" }))} · ${names}`, outputPad, 0);
			}
			if (!expanded && (details?.status === "pending" || details?.status === "rejected")) {
				const label = theme.fg("warning", pickLang(cardLang(), APPROVAL_SUMMARIES[details.status]));
				return new Text(details.requestId ? `${label} · ${details.requestId}` : label, outputPad, 0);
			}
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			return new Text(isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}
