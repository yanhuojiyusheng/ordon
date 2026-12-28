import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { parentOf } from "../../team/department.js";
import { appendCompactCapacityLine } from "../../workflow/capacity.js";
import type { StewardRuntime } from "../../workflow/runtime.js";
import { bossDeptParametersSchema, deptToolDocs } from "../org-tool-schemas.js";

export function createDeptTool(
	getRuntime: (ctx: ExtensionContext) => StewardRuntime,
): ToolDefinition<typeof bossDeptParametersSchema> {
	const docs = deptToolDocs("boss");
	return {
		name: "dept",
		label: "Dept",
		exposure: "model-only",
		executionMode: "sequential",
		description: docs.description,
		promptSnippet: docs.promptSnippet,
		parameters: bossDeptParametersSchema,
		async execute(_id, params, signal, _onUpdate, ctx) {
			// A user abort is a normal outcome, not a crash: return the same clean cancelled result as talk / rework_task
			// (plain `throwIfAborted` would surface as an uncaught AbortError error card instead).
			if (signal?.aborted) {
				return { content: [{ type: "text", text: "dept cancelled." }], details: { ok: false, status: "blocked" }, isError: true };
			}
			if ((params as Record<string, unknown>).hireManager !== undefined) {
				return {
					content: [
						{
							type: "text",
							text: 'Refused: dept only operates on seated members and no longer accepts "hireManager"; use hire({ departments: [{ name, manager: {...}, existingMembers: [...] }] }) to create a department with a new manager.',
						},
					],
					details: { ok: false, action: params.action },
					isError: true,
				};
			}
			const runtime = getRuntime(ctx);

			if (params.action === "create") {
				const deptName = (params.name ?? params.department ?? "").trim();
				const manager = (params.manager ?? "").trim();
				if (!deptName || !manager) {
					return {
						content: [
							{
								type: "text",
								text: "dept create requires a department name and a seated manager (to hire a new manager into a new department, use hire({ departments: [{ name, manager: {...}, existingMembers: [...] }] })).",
							},
						],
						details: { ok: false, action: "create" },
						isError: true,
					};
				}
				const members = params.members?.length ? params.members : undefined;
				const result = await runtime.createDepartment(deptName, manager, {
					...(params.parent?.trim() ? { parent: params.parent.trim() } : {}),
					...(members ? { members } : {}),
					...(params.temporary !== undefined ? { temporary: params.temporary } : {}),
				});
				if (!result.ok) {
					return {
						content: [{ type: "text", text: result.message }],
						details: {
							ok: false,
							action: "create",
							department: result.department,
						},
						isError: true,
					};
				}

				const effectiveManager = manager;
				const createdDept = result.department ?? deptName;
				const parentDept = params.parent?.trim() || (runtime.team ? parentOf(runtime.team, createdDept) : undefined);
				const followUps = parentDept
					? [`"${createdDept}" sits under "${parentDept}"; keep routing later requests to the superior manager and do not dispatch directly to a sub-department manager or its members.`]
					: [`From now on route requests about "${createdDept}" to manager ${effectiveManager}; do not dispatch tasks across levels to department members or send reworks directly.`];
				if (!parentDept && !members) {
					followUps.push("If you still have direct members in the same function without a department, move them in with dept move, so you do not manage a manager and the same kind of executors at once.");
				}
				return {
					content: [
						{
							type: "text",
							text: appendCompactCapacityLine(
								`${result.message}\n[org discipline] ${followUps.join("")}`,
								runtime.formatCapacityLine?.("boss") ?? "",
							),
						},
					],
					details: { ok: true, action: "create", department: result.department },
				};
			}

			if (params.action === "move") {
				const members = params.members ?? [];
				if (members.length === 0) {
					return {
						content: [{ type: "text", text: "dept move requires the members list to move." }],
						details: { ok: false, action: "move" },
						isError: true,
					};
				}
				// `""` / `"direct"` and the Chinese alias for direct are explicit "back to boss direct" spellings, but a missing or
				// whitespace-only department is an input mistake: trimming it to `""` and forwarding would silently pull
				// members out of their department (and demote a moved manager), so refuse before touching the roster.
				const rawTarget = params.department ?? params.name;
				if (rawTarget === undefined) {
					return {
						content: [
							{
								type: "text",
								text: 'dept move requires a target department: pass department (use "" or "direct" to move members back to boss direct).',
							},
						],
						details: { ok: false, action: "move" },
						isError: true,
					};
				}
				const target = rawTarget.trim();
				if (rawTarget !== "" && !target) {
					return {
						content: [
							{
								type: "text",
								text: `Refused: dept move department ${JSON.stringify(rawTarget)} is blank after trimming; pass a department name, or "" / "direct" to move members back to boss direct`,
							},
						],
						details: { ok: false, action: "move", department: rawTarget },
						isError: true,
					};
				}
				const result = await runtime.moveMembers(target, members);
				const text = result.ok
					? appendCompactCapacityLine(result.message, runtime.formatCapacityLine?.("boss") ?? "")
					: result.message;
				return {
					content: [{ type: "text", text }],
					details: { ok: result.ok, action: "move", moved: result.moved },
					isError: !result.ok,
				};
			}

			if (params.action === "transfer") {
				const targetDept = (params.department ?? params.name ?? "").trim();
				const members = params.members?.map((m) => m.trim()).filter(Boolean) ?? [];
				const workflows = params.workflows?.map((w) => w.trim()).filter(Boolean) ?? [];
				if (!targetDept) {
					return {
						content: [{ type: "text", text: "dept transfer requires a target department name." }],
						details: { ok: false, action: "transfer" },
						isError: true,
					};
				}
				if (members.length === 0 && workflows.length === 0) {
					return {
						content: [{ type: "text", text: "dept transfer requires at least one member in members or one workflow in workflows." }],
						details: { ok: false, action: "transfer", department: targetDept },
						isError: true,
					};
				}
				const result = await runtime.transferToDepartment({
					department: targetDept,
					...(members.length > 0 ? { members } : {}),
					...(workflows.length > 0 ? { workflows } : {}),
					...(params.preview === true ? { preview: true } : {}),
				});
				const text =
					result.ok && !result.preview
						? appendCompactCapacityLine(result.message, runtime.formatCapacityLine?.("boss") ?? "")
						: result.message;
				return {
					content: [{ type: "text", text }],
					details: {
						ok: result.ok,
						action: "transfer",
						...(result.preview ? { preview: true } : {}),
						department: result.department ?? targetDept,
						...(result.targetManager ? { targetManager: result.targetManager } : {}),
						...(result.movedMembers ? { movedMembers: result.movedMembers } : {}),
						...(result.transferredWorkflows ? { transferredWorkflows: result.transferredWorkflows } : {}),
						...(result.retargetedWorktrees ? { retargetedWorktrees: result.retargetedWorktrees } : {}),
						...(result.conflicts?.length ? { conflicts: result.conflicts } : {}),
					},
					isError: !result.ok && !result.preview,
				};
			}

			if (params.action === "dissolve") {
				const targetDept = (params.department ?? params.name ?? "").trim();
				if (!targetDept) {
					return {
						content: [{ type: "text", text: "dept dissolve requires the empty department name to dissolve." }],
						details: { ok: false, action: "dissolve" },
						isError: true,
					};
				}
				const result = await runtime.dissolveEmptyDepartment(targetDept);
				const text = result.ok
					? appendCompactCapacityLine(result.message, runtime.formatCapacityLine?.("boss") ?? "")
					: result.message;
				return {
					content: [{ type: "text", text }],
					details: { ok: result.ok, action: "dissolve", department: result.department ?? targetDept },
					isError: !result.ok,
				};
			}

			const targetDept = (params.department ?? params.name ?? "").trim();
			const manager = (params.manager ?? "").trim();
			if (!targetDept || !manager) {
				return {
					content: [{ type: "text", text: "dept lead requires the department name and the new manager." }],
					details: { ok: false, action: "lead" },
					isError: true,
				};
			}
			const result = await runtime.appointManager(targetDept, manager);
			const parentDept = runtime.team ? parentOf(runtime.team, targetDept) : undefined;
			const discipline = parentDept
				? `"${targetDept}" sits under "${parentDept}"; keep routing later requests to the superior manager and do not dispatch directly to a sub-department manager.`
				: `From now on route requests about "${targetDept}" to the new manager ${manager}.`;
			const text = result.ok
				? appendCompactCapacityLine(`${result.message}\n[org discipline] ${discipline}`, runtime.formatCapacityLine?.("boss") ?? "")
				: result.message;
			return {
				content: [{ type: "text", text }],
				details: { ok: result.ok, action: "lead", department: targetDept },
				isError: !result.ok,
			};
		},
	};
}