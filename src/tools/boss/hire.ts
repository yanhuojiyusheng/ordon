import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { pickLang } from "../../i18n/index.js";
import { DEFAULT_CONFIG } from "../../team/types.js";
import { appendCompactCapacityLine } from "../../workflow/capacity.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { cardJoin, cardLang, setCardLang } from "../card-lang.js";
import { bossHireParametersSchema, flattenHireParams, hireToolDocs } from "../hire-schema.js";

type HireDetails = {
	ok: boolean;
	status: Awaited<ReturnType<StewardRuntime["hire"]>>["status"] | "blocked";
	requestId?: string;
	members: Array<{ name: string; codename: string }>;
};

const APPROVAL_SUMMARIES = {
	pending: { en: "Pending approval", zh: "待审批" },
	rejected: { en: "Not approved", zh: "未获批准" },
} as const;

export function createHireTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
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
			const canCreateDept = (runtime.config?.maxDepartmentDepth ?? 1) >= 1;
			const remindThreshold =
				runtime.config?.directSpanRemindThreshold ?? DEFAULT_CONFIG.directSpanRemindThreshold;
			const pooledNames = new Set(flattened.poolAttachments.flatMap((p) => p.hiredMembers));
			const hiredPermanentDirect = flattened.inputs.some(
				(m) => !m.department?.trim() && m.temporary !== true && !pooledNames.has(m.name.trim()),
			);
			const spanSummary =
				result.ok && result.status === "admitted" && canCreateDept && remindThreshold > 0
					? runtime.permanentDirectSpanSummary?.()
					: undefined;
			const standingPoolNames = new Set((spanSummary?.standingPools ?? []).map((p) => p.name));
			const hiredIntoStandingDirectPool = flattened.poolAttachments.some(
				(p) => p.hiredMembers.length > 0 && (spanSummary ? standingPoolNames.has(p.name.trim()) : p.temporary !== true),
			);
			if (
				result.ok &&
				result.status === "admitted" &&
				canCreateDept &&
				(hiredPermanentDirect || hiredIntoStandingDirectPool) &&
				remindThreshold > 0
			) {
				const directMembers = spanSummary
					? spanSummary.ungrouped.map((m) => m.name)
					: (runtime.permanentDirectMembers?.() ?? runtime.directMembers?.() ?? []);
				const directSpan = spanSummary?.spanCount ?? runtime.permanentDirectSpanCount?.() ?? directMembers.length;
				const oversizedDirectPools = spanSummary?.oversizedDirectPools ?? [];
				if (directSpan >= remindThreshold && (directMembers.length > 0 || oversizedDirectPools.length > 0)) {
					const poolSpanUnits = spanSummary?.poolSpanUnits ?? 0;
					const standingPoolsCount = spanSummary?.standingPoolsCount ?? 0;
					const poolMemberCount = spanSummary?.poolMemberCount ?? 0;
					const poolNote =
						poolSpanUnits > 0
							? `; includes ${poolSpanUnits} from ${standingPoolsCount} direct pool(s) [${poolMemberCount} members at 50%]`
							: "";
					// The roster layer already appended `[org suggestion] …` to result.message, so this tool rewrites that same line instead of
					// appending a second reminder: the model must see exactly one span reminder (same prefix on both sides).
					const reminder =
						directMembers.length > 0
							? `[org span warning] You now have ${directSpan} direct members (${directMembers.length} ungrouped: ${directMembers.map((name) => `${runtime.codenameOf(name)}(${name})`).join(", ")}${poolNote}). Before dispatch, group idle staff by function via dept({ action: "create", name, manager, members }) (for coordinated streams; never name a department after a code module) or pool({ action: "create", ... }) (for homogeneous queues), and route new work through managers or pools.`
							: `[org span warning] You now have ${directSpan} direct span units (standing direct pools count at 50%: ${oversizedDirectPools.map((p) => `${p.name}(${p.role}×${p.memberCount}→${p.spanUnits})`).join(", ")}). Direct pools still leave coordination with you; before dispatch, consider organizing coupled streams into departments with a manager via dept({ action: "create", ... }) or hire({ departments }) (never name a department after a code module).`;
					text = text.includes("\n[org suggestion] ")
						? text.replace(/\n\[org suggestion\] [^\n]*/, () => `\n${reminder}`)
						: `${text}\n${reminder}`;
				}
			}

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
