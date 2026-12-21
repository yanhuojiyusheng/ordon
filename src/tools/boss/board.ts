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
import { withBoardLock } from "../../team/team.js";
import type { StewardRuntime } from "../../workflow/runtime.js";

const parameters = Type.Object({
	content: Type.Optional(Type.String({ description: `Full Markdown overwrite (<= ${BOARD_WRITE_MAX_CHARS} chars; "" clears)` })),
	prepend: Type.Optional(Type.String({ description: `Insert short entry at top (total <= ${BOARD_WRITE_MAX_CHARS} chars)` })),
	oldText: Type.Optional(Type.String({ description: "Exact unique text to replace/delete (pair with newText)" })),
	newText: Type.Optional(Type.String({ description: 'Replacement for oldText ("" deletes)' })),
	department: Type.Optional(Type.String({ description: "Read-only view of a direct department board" })),
});

export function createBoardTool(getRuntime: (ctx: ExtensionContext) => StewardRuntime): ToolDefinition<typeof parameters> {
	return {
		name: "board",
		label: "Board",
		exposure: "model-only",
		description:
			`Read/write the root shared board (cap ${BOARD_WRITE_MAX_CHARS} chars; first ${BOARD_PREVIEW_CHARS} chars shown inline in [BOARD]). Keep only concise active goals, contracts, and boundaries. Omit write args to read.`,
		promptSnippet: `Read/write the root board (<= ${BOARD_WRITE_MAX_CHARS} chars) or read a direct department board.`,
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
			// The read-modify-write runs inside one cross-process board lock so two concurrent prepends never lose an entry.
			const outcome = withBoardLock(runtime.paths, () => {
				const applied = applyBoardMutation(runtime.readBoard(), params);
				if (!applied.ok) return { ok: false as const, applied };
				return { ok: true as const, applied, path: runtime.writeBoard(applied.next) };
			});
			if (!outcome.ok) {
				return {
					content: [{ type: "text", text: outcome.applied.message }],
					details: { ok: false },
					isError: true,
				};
			}
			const { applied, path } = outcome;
			return {
				content: [{ type: "text", text: `Wrote ${path} ${formatBoardWriteNote(applied.next.length)}` }],
				details: { path, mode: applied.mode, length: applied.next.length },
			};
		},
	};
}
