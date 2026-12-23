import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { authorize } from "../../team/authz.js";
import { applyBoardMutation, formatBoardWriteNote, hasBoardWriteArgs } from "../../workflow/board-edit.js";
import { withBoardLock } from "../../team/team.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { boardToolDocs, bossBoardParametersSchema } from "../org-tool-schemas.js";

export function createBoardTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
): ToolDefinition<typeof bossBoardParametersSchema> {
	const docs = boardToolDocs("boss");
	return {
		name: "board",
		label: "Board",
		exposure: "model-only",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		parameters: bossBoardParametersSchema,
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
			const rawWfId = params.wfId;
			const targetWfId = rawWfId?.trim();
			if (rawWfId !== undefined && rawWfId !== "" && !targetWfId) {
				return {
					content: [
						{
							type: "text",
							text: `Refused: wfId ${JSON.stringify(rawWfId)} is blank after trimming; pass a live workflow id, or omit wfId to read/write the persistent root board`,
						},
					],
					details: { ok: false, wfId: rawWfId },
					isError: true,
				};
			}
			if (targetDept && targetWfId) {
				return {
					content: [
						{
							type: "text",
							text: "Refused: department and wfId are mutually exclusive; pass department to read a department board, or wfId to read/write a workflow-scoped board",
						},
					],
					details: { ok: false, department: targetDept, wfId: targetWfId },
					isError: true,
				};
			}
			const isWrite = hasBoardWriteArgs(params);
			if (targetWfId) {
				if (!isWrite) {
					const res = runtime.readWorkflowBoard(targetWfId, "boss");
					if (!res.ok) {
						return {
							content: [{ type: "text", text: res.message }],
							details: { ok: false, wfId: targetWfId },
							isError: true,
						};
					}
					return {
						content: [
							{
								type: "text",
								text: res.content.trim() ? res.content : `(workflow ${res.wfId} board is empty)`,
							},
						],
						details: { ok: true, wfId: res.wfId, length: res.content.length },
					};
				}
				const res = runtime.mutateWorkflowBoard(targetWfId, params, "boss");
				if (!res.ok) {
					return {
						content: [{ type: "text", text: res.message }],
						details: { ok: false, wfId: targetWfId },
						isError: true,
					};
				}
				return {
					content: [
						{
							type: "text",
							text: `Updated workflow board (${res.wfId}) ${formatBoardWriteNote(res.length)}`,
						},
					],
					details: { ok: true, wfId: res.wfId, mode: res.mode, length: res.length },
				};
			}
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
