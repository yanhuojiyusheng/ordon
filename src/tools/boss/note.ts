import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	target: Type.String({ minLength: 1, description: "Member name or codename" }),
	text: Type.String({ minLength: 1, description: "Concise handover tip (markdown)" }),
	wfId: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Live workflow ID for a workflow-scoped tip (survives loops/rework, auto-cleaned on finish_wf; omit for persistent project note)",
		}),
	),
	mode: Type.Optional(Type.Enum(["prepend", "replace"], { description: "prepend (default, newest-first, 4k cap) or replace" })),
});

export function createNoteTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "note",
		label: "Note",
		exposure: "model-only",
		description:
			"Leave a silent handover tip in a member's [NOTES] block without waking them (workflow-scoped with wfId, persistent otherwise; 4,000-char cap).",
		parameters,
		/**
		 * Deliberately outside both `checkBossDirectCommandGate` and `authorize()`: `note` is boss-only (this tool is
		 * registered for the boss session alone), and it is a silent, non-waking handover hint, so skipping the gate
		 * cannot bypass a sitting manager's authority (nothing is assigned, no turn is started).
		 * `runtime.writeNotes` / `runtime.prependNotes` take the target name as-is and validate only name safety and
		 * workflow/task ownership, so no scope check happens on this path; the member-side `member/note.ts` is the path that
		 * runs `authorize()` (its note scope: own direct reports and peers).
		 */
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const blocked = runtime.blockedFromEditing();
			if (blocked) return { content: [{ type: "text", text: blocked }], details: { ok: false }, isError: true };
			const target = params.target.trim();
			if (!target) return { content: [{ type: "text", text: "note target cannot be empty" }], details: { ok: false }, isError: true };
			try {
				const mode = params.mode === "replace" ? "replace" : "prepend";
				const legacyTaskId = (params as { taskId?: string }).taskId;
				const wfId = params.wfId?.trim() || legacyTaskId?.trim() || undefined;
				const dest =
					mode === "replace"
						? runtime.writeNotes(target, params.text, wfId)
						: runtime.prependNotes(target, params.text, "boss", wfId);
				return {
					content: [{ type: "text", text: `${mode === "replace" ? "replaced" : "prepended"} ${dest}` }],
					details: { path: dest, mode, ...(wfId ? { wfId, taskId: wfId } : {}) },
				};
			} catch (error) {
				return {
					content: [{ type: "text", text: `note failed: ${(error as Error).message}` }],
					details: { ok: false },
					isError: true,
				};
			}
		},
	};
}
