import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { authorize } from "../../team/authz.js";
import {
	applyBoardMutation,
	BOARD_PREVIEW_CHARS,
	BOARD_WRITE_MAX_CHARS,
	formatBoardWriteNote,
	hasBoardWriteArgs,
} from "../../workflow/board-edit.js";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	content: Type.Optional(
		Type.String({
			description: `Full Markdown overwrite of the root board (≤ ${BOARD_WRITE_MAX_CHARS} chars; pass "" to clear). Mutually exclusive with prepend and oldText/newText.`,
		}),
	),
	prepend: Type.Optional(
		Type.String({
			description: `Insert a short new entry at the top of the root board so the latest item is always visible first (total ≤ ${BOARD_WRITE_MAX_CHARS} chars). Mutually exclusive with content and oldText/newText.`,
		}),
	),
	oldText: Type.Optional(
		Type.String({
			description: "Exact unique text in the current root board to replace or delete (must be paired with newText).",
		}),
	),
	newText: Type.Optional(
		Type.String({
			description: 'Replacement text for oldText (pass "" to delete oldText; must be paired with oldText).',
		}),
	),
	department: Type.Optional(
		Type.String({
			description:
				"Optional: read-only view of a direct top-level department board (or of a vacant sub-department under acting management); cannot be combined with any write argument",
		}),
	),
});

export function createBoardTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "board",
		label: "Board",
		exposure: "model-only",
		description:
			`Layered shared board tool (hard cap ${BOARD_WRITE_MAX_CHARS} chars; direct reports and top-level department managers see the first ${BOARD_PREVIEW_CHARS} chars inline in [BOARD]). Keep only concise active goals, contracts, and hard boundaries—no commit lists, file dumps, or final delivery summaries. With no write args, reads the root board (or pass department for a read-only direct department board). Write using one mode: content (full overwrite, "" clears), prepend (inserts newest entry at the top), or oldText + newText (targeted edit/delete).`,
		promptSnippet:
			`Read/write the concise root board (≤${BOARD_WRITE_MAX_CHARS} chars; content overwrite, prepend at top, or oldText/newText edit), or pass department to read a direct department board.`,
		parameters,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const runtime = getRuntime(ctx);
			const rawDepartment = params.department;
			const targetDept = rawDepartment?.trim();
			if (rawDepartment !== undefined && rawDepartment !== "" && !targetDept) {
				// A whitespace-only department is a typo, not "no department": silently reading (or writing) the root board while
				// the caller asked for a department board hides the mistake. Refuse before any read or write happens.
				return {
					content: [
						{
							type: "text",
							text: `Refused: department ${JSON.stringify(rawDepartment)} is blank after trimming; pass a department name, or omit department to read/write the root board`,
						},
					],
					details: { ok: false, department: rawDepartment },
					isError: true,
				};
			}
			const isWrite = hasBoardWriteArgs(params);
			if (targetDept && isWrite) {
				// The read-only department selector and write arguments are mutually exclusive.
				return {
					content: [
						{
							type: "text",
							text: "Refused: department is only for read-only viewing of a department board and cannot be combined with content/prepend/oldText/newText; to edit the root board, drop department",
						},
					],
					details: { ok: false, department: targetDept },
					isError: true,
				};
			}
			if (targetDept) {
				const verdict = authorize(runtime.reload(), {
					from: "boss",
					action: "board",
					department: targetDept,
					boardMode: "read",
				});
				if (!verdict.ok) {
					return {
						content: [{ type: "text", text: verdict.reason ?? "board refused" }],
						details: { ok: false, department: targetDept },
						isError: true,
					};
				}
				const text = runtime.readDepartmentBoard(targetDept);
				return {
					content: [{ type: "text", text: text.trim() ? text : `(the "${targetDept}" department board is empty)` }],
					details: { ok: true, department: targetDept, length: text.length },
				};
			}
			if (!isWrite) {
				const text = runtime.readBoard();
				return {
					content: [{ type: "text", text: text.trim() ? text : "(the root board is empty)" }],
					details: { length: text.length },
				};
			}
			// Root board writes land under `.pi/steward/` (not repository source) and `boss.md` instructs Boss to seed
			// goals/boundaries on the root board right after `create_task({ target: "boss" })`, even before first `hire`.
			const applied = applyBoardMutation(runtime.readBoard(), params);
			if (!applied.ok) {
				return {
					content: [{ type: "text", text: applied.message }],
					details: { ok: false },
					isError: true,
				};
			}
			const path = runtime.writeBoard(applied.next);
			return {
				content: [{ type: "text", text: `Wrote ${path} ${formatBoardWriteNote(applied.next.length)}` }],
				details: { path, mode: applied.mode, length: applied.next.length },
			};
		},
	};
}
