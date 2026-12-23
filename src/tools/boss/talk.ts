import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { pickLang } from "../../i18n/index.js";
import { validateTalkText } from "../../rack/rack-protocol.js";
import { checkBossDirectCommandGate } from "../../team/authz.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import type { StewardErrorCode } from "../../workflow/wf-snapshot.js";
import { cardLang, setCardLang } from "../card-lang.js";
import { bossTalkParametersSchema, talkToolDocs } from "../org-tool-schemas.js";

type TalkDetails =
	| { status: "sent"; target: string; codename: string }
	| { status: "blocked" | "error"; ok: false; code?: StewardErrorCode; related?: string[] };

export function createTalkTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
): ToolDefinition<typeof bossTalkParametersSchema, TalkDetails> {
	const docs = talkToolDocs("boss");
	return {
		name: "talk",
		label: "Talk",
		exposure: "model-only",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		parameters: bossTalkParametersSchema,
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
					details: { ok: false, status: "blocked", code: "EMPTY_TEAM_BOOTSTRAP" },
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
						details: { ok: false, status: "blocked", code: "SKIP_LEVEL_MANAGER_GUARD", related: [target] },
						isError: true,
					};
				}
			}
			try {
				const legacyTaskId = (params as { taskId?: string }).taskId;
				const refId = params.wfId?.trim() || legacyTaskId?.trim() || undefined;
				const result = await runtime.sendTalk("boss", target, checked.text, refId, signal);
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
		renderResult(result, { expanded }, theme, { outputPad, isError }) {
			const { details } = result;
			if (!expanded && details?.status === "sent") {
				return new Text(`${theme.fg("accent", pickLang(cardLang(), { en: "Talk sent", zh: "已对话" }))} · ${details.codename}`, outputPad, 0);
			}
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			return new Text(isError ? theme.fg("error", text) : text, outputPad, 0);
		},
	};
}
