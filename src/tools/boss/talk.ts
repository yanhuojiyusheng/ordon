import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { TALK_MAX_CHARS, validateTalkText } from "../../rack/rack-protocol.js";
import { checkBossDirectCommandGate } from "../../team/authz.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { pickLang } from "../../i18n/index.js";
import { cardLang, setCardLang } from "../card-lang.js";

const parameters = Type.Object({
	target: Type.String({ minLength: 1, description: "[required] Recipient (a team member's name or codename; \"boss\" is not allowed)" }),
	text: Type.String({
		minLength: 1,
		description: `[required] Short message, in-flight correction, or blocking single-point clarification (≤ ${TALK_MAX_CHARS} chars; no code snippets or raw logs, no politeness receipts such as "got it"/"ok")`,
	}),
	taskId: Type.Optional(
		Type.String({
			description: "[optional] taskId only as a context annotation (links to your own or the recipient's task; omit for general communication; pure communication never reactivates a task or re-attaches a worktree, use rework_task to send work back)",
		}),
	),
	overrideManager: Type.Optional(
		Type.Boolean({
			description: "[optional] Emergency bypass switch: by default you may not bypass the sitting manager to talk directly to a department's members or a sub-department; set true explicitly only when the manager is unreachable or for emergency damage control",
		}),
	),
});

type TalkDetails =
	| { status: "sent"; target: string; codename: string }
	| { status: "blocked" | "error"; ok: false };

export function createTalkTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters, TalkDetails> {
	return {
		name: "talk",
		label: "Talk",
		exposure: "model-only",
		description:
			`Send a pure-communication message to a team member (in-flight correction, pre-acceptance fact-check, or blocking single-point clarification, ≤ ${TALK_MAX_CHARS} chars; never changes task state, never reactivates pending_review, never re-attaches a worktree). Reach covers direct reports, sitting managers, direct sub-department managers, and sibling managers, subject to the direct-command gate. Use rework_task to send work back, get_task for live progress, and create_task to dispatch new work.`,
		promptSnippet: `Send a direct report a pure-communication correction or fact-check (≤ ${TALK_MAX_CHARS} chars, no task-state changes).`,
		parameters,
		async execute(_id, params, signal, _onUpdate, ctx) {
			if (signal?.aborted) {
				return {
					content: [{ type: "text", text: "talk cancelled." }],
					details: { ok: false, status: "blocked" },
					isError: true,
				};
			}
			const runtime = getRuntime(ctx);
			setCardLang(runtime.config?.language);
			const blocked = runtime.blockedByDraft();
			if (blocked) {
				return {
					content: [{ type: "text", text: blocked }],
					details: { ok: false, status: "blocked" },
					isError: true,
				};
			}
			const target = String(params.target ?? "").trim();
			if (!target) {
				return {
					content: [{ type: "text", text: "talk target cannot be empty" }],
					details: { ok: false, status: "blocked" },
					isError: true,
				};
			}
			const checked = validateTalkText(params.text);
			if (!checked.ok) {
				return {
					content: [{ type: "text", text: checked.message }],
					details: { ok: false, status: "blocked" },
					isError: true,
				};
			}
			const team = typeof runtime.reload === "function" ? runtime.reload() : runtime.team;
			if (team) {
				const crossLevelBlocked = checkBossDirectCommandGate(team, target, "talk", params.overrideManager);
				if (crossLevelBlocked) {
					return {
						content: [{ type: "text", text: crossLevelBlocked }],
						details: { ok: false, status: "blocked" },
						isError: true,
					};
				}
			}
			try {
				const result = await runtime.sendTalk("boss", target, checked.text, params.taskId, signal);
				if (!result.ok) {
					return {
						content: [{ type: "text", text: result.message }],
						details: { ok: false, status: result.status ?? "error" },
						isError: true,
					};
				}
				return {
					content: [{ type: "text", text: result.message }],
					details: { status: "sent", target: result.target, codename: result.codename },
				};
			} catch (error) {
				const aborted = Boolean(signal?.aborted) || (error as Error)?.name === "AbortError";
				return {
					content: [{ type: "text", text: aborted ? "talk cancelled." : `talk failed: ${(error as Error).message}` }],
					details: { ok: false, status: aborted ? "blocked" : "error" },
					isError: true,
				};
			}
		},
		renderResult(result, { expanded }, theme, { outputPad }) {
			const { details } = result;
			if (!expanded && details?.status === "sent") {
				return new Text(`${theme.fg("accent", pickLang(cardLang(), { en: "Talk sent", zh: "已对话" }))} · ${details.codename}`, outputPad, 0);
			}
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			return new Text(result.isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}
