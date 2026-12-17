import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	target: Type.String({ minLength: 1, description: "[required] Member name or codename" }),
	text: Type.String({ minLength: 1, description: "[required] Concise tip or handover note body (markdown)" }),
	taskId: Type.Optional(
		Type.String({
			minLength: 1,
			description:
				"[optional] Open task ID belonging to target. When set, stores a task-scoped note shown first in [NOTES] (preserved across rework_task and auto-cleaned when finish_task closes the task). Omit to store a persistent project-scoped note that stays across tasks.",
		}),
	),
	mode: Type.Optional(
		Type.Enum(["prepend", "replace"], {
			description:
				"[optional] Write mode: prepend (default — inserts at the top as numbered item 1., newest first, 4,000-char cap with oldest trimmed from the tail) or replace (overwrites all notes in the chosen scope; must be <= 4,000 chars)",
		}),
	),
});

export function createNoteTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "note",
		label: "Note",
		exposure: "model-only",
		description:
			"Leave a silent handover tip in a member's [NOTES] block (never wakes or interrupts the member, unlike talk; does not rewrite task contract fields, unlike update_task). Pass taskId to attach a task-scoped tip to an open task (rendered first in [NOTES], kept across rework_task, auto-cleaned on finish_task). Omit taskId for a persistent project-scoped note in members/<dir>/notes.md. Default mode=\"prepend\" inserts at the top as item 1. (4,000-char cap, oldest trimmed from the tail); mode=\"replace\" overwrites the chosen scope.",
		parameters,
		/**
		 * Deliberately outside both `checkBossDirectCommandGate` and `authorize()`: `note` is boss-only (this tool is
		 * registered for the boss session alone), and it is a silent, non-waking handover hint, so skipping the gate
		 * cannot bypass a sitting manager's authority (nothing is assigned, no turn is started).
		 * `runtime.writeNotes` / `runtime.prependNotes` take the target name as-is and validate only name safety and
		 * task ownership, so no scope check happens on this path; the member-side `member/note.ts` is the path that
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
				const taskId = params.taskId?.trim() || undefined;
				const dest =
					mode === "replace"
						? runtime.writeNotes(target, params.text, taskId)
						: runtime.prependNotes(target, params.text, "boss", taskId);
				return {
					content: [{ type: "text", text: `${mode === "replace" ? "replaced" : "prepended"} ${dest}` }],
					details: { path: dest, mode, ...(taskId ? { taskId } : {}) },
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
