/**
 * Layered board (root, department, and workflow-scoped) & handover-note read/write service extracted from `runtime.ts`.
 *
 * Coordinates board propagation into affected member `[ORDON ACTIVE]` contexts, workflow-board scope authorization
 * across `workflows.json` and `tasks.json`, and handover-note delegation through `runtime-notes.ts`.
 */

import { departmentBoardFile, type OrdonPaths } from "../project/paths.js";
import type { MemberRpcReply } from "../rack/rack-protocol.js";
import {
	actingSuperiorOfDepartment,
	departmentBy,
	departmentOf,
	isSameOrDirectChildDepartment,
	parentOf,
} from "../team/department.js";
import { readBoard, readDepartmentBoard, writeBoard, writeDepartmentBoard } from "../team/team.js";
import type { Member, Team } from "../team/types.js";
import { applyBoardMutation, type BoardMutationInput } from "./board-edit.js";
import type { GraphWorkflowLedger } from "./graph-model.js";
import { mutateWorkflowLedger, ownWorkflow, readWorkflowLedgerStrict } from "./graph-store.js";
import type { WorkflowBoardEntry } from "./inject.js";
import {
	executeMemberNoteForHost,
	prependNotesForHost,
	readNotesForHost,
	writeNotesForHost,
	type RuntimeNotesHost,
} from "./runtime-notes.js";
import type {
	AssignedTaskRecord,
	MemberIdentity,
	NoteEvent,
	RuntimeHost,
	WorkflowBoardReadResult,
	WorkflowBoardWriteResult,
} from "./runtime-types.js";
import type { MutateAssignedTasksFn } from "./tasks/shared.js";

export interface WorkflowBoardHost {
	readonly paths: OrdonPaths;
	readonly team: Team;
	readonly assignedTasks: Map<string, AssignedTaskRecord>;

	reload(): Team;
	reloadAssignedTasks(): void;
	mutateAssignedTasks: MutateAssignedTasksFn;
	codenameOf(name: string): string;
	syncMemberContext(member: string, reanchor?: boolean): Promise<void>;
	emitViz: RuntimeHost["emitViz"];
	onChange(): void;
}

export interface MemberBoardContext {
	board: string;
	boardPath: string;
	parentBoard?: string;
	parentBoardLabel?: string;
	parentBoardPath?: string;
	workflowBoards: WorkflowBoardEntry[];
}

export class WorkflowBoardService {
	private readonly host: WorkflowBoardHost;

	constructor(host: WorkflowBoardHost) {
		this.host = host;
	}

	private notesHost(): RuntimeNotesHost {
		const host = this.host;
		return {
			paths: host.paths,
			get team() {
				return host.team;
			},
			get assignedTasks() {
				return host.assignedTasks;
			},
			reload: () => host.reload(),
			reloadAssignedTasks: () => host.reloadAssignedTasks(),
			mutateAssignedTasks: (mutate, options) => host.mutateAssignedTasks(mutate, options),
			codenameOf: (name) => host.codenameOf(name),
			syncMemberContext: (member, force) => host.syncMemberContext(member, force),
			emitViz: (event) => host.emitViz(event),
		};
	}

	// ---- Persistent & department boards ----

	readBoard(): string {
		return readBoard(this.host.paths);
	}

	writeBoard(content: string): string {
		const path = writeBoard(this.host.paths, content);
		// Sync only the members that read the root board (boss's direct reports and sitting level-1 department managers); ordinary department workers and deeper sub-departments do not read the root board directly.
		for (const member of Object.values(this.host.team.members)) {
			const dept = departmentOf(member);
			const isL1Manager = Boolean(
				dept &&
					!parentOf(this.host.team, dept) &&
					member.role === "manager" &&
					departmentBy(this.host.team, dept)?.manager === member.name,
			);
			if (!dept || isL1Manager) {
				void this.host.syncMemberContext(member.name, false).catch(() => {});
			}
		}
		this.host.onChange();
		return path;
	}

	readDepartmentBoard(department: string): string {
		return readDepartmentBoard(this.host.paths, department);
	}

	writeDepartmentBoard(department: string, content: string): string {
		const path = writeDepartmentBoard(this.host.paths, department, content);
		// Sync this department's members (ordinary staff: strong scope; sitting manager: lazyScope own-board cache) and sitting managers of direct sub-departments (superior board: strong scope).
		for (const member of Object.values(this.host.team.members)) {
			const dept = departmentOf(member);
			const isDirectSubManager = Boolean(
				dept &&
					parentOf(this.host.team, dept) === department &&
					member.role === "manager" &&
					departmentBy(this.host.team, dept)?.manager === member.name,
			);
			if (dept === department || isDirectSubManager) {
				void this.host.syncMemberContext(member.name, false).catch(() => {});
			}
		}
		this.host.onChange();
		return path;
	}

	// ---- Layered board projection for `[ORDON ACTIVE]` context ----

	resolveMemberBoardContext(
		member: Member,
		visibleRows: readonly AssignedTaskRecord[],
		wfLedger: GraphWorkflowLedger,
		boardCache?: Map<string, string>,
	): MemberBoardContext {
		const readRootCached = (): string => {
			if (!boardCache) return this.readBoard();
			const hit = boardCache.get("");
			if (hit !== undefined) return hit;
			const val = this.readBoard();
			boardCache.set("", val);
			return val;
		};
		const readDeptCached = (d: string): string => {
			if (!boardCache) return this.readDepartmentBoard(d);
			const key = `dept:${d}`;
			const hit = boardCache.get(key);
			if (hit !== undefined) return hit;
			const val = this.readDepartmentBoard(d);
			boardCache.set(key, val);
			return val;
		};
		const dept = departmentOf(member);
		const isHead = Boolean(dept && member.role === "manager" && departmentBy(this.host.team, dept)?.manager === member.name);
		let board: string;
		let boardPath: string;
		let parentBoard: string | undefined;
		let parentBoardLabel: string | undefined;
		let parentBoardPath: string | undefined;
		if (!dept) {
			board = readRootCached();
			boardPath = this.host.paths.board;
		} else {
			board = readDeptCached(dept);
			boardPath = departmentBoardFile(this.host.paths, dept);
			if (isHead) {
				const parentDept = parentOf(this.host.team, dept);
				if (parentDept) {
					parentBoard = readDeptCached(parentDept);
					parentBoardLabel = `superior "${parentDept}" board`;
					parentBoardPath = departmentBoardFile(this.host.paths, parentDept);
				} else {
					parentBoard = readRootCached();
					parentBoardLabel = "root board";
					parentBoardPath = this.host.paths.board;
				}
			}
		}

		const workflowBoards: WorkflowBoardEntry[] = [];
		if (member.role !== "explorer") {
			const seenBoardIds = new Set<string>();
			const addWorkflowBoard = (candidateId: string | undefined): void => {
				const id = candidateId?.trim();
				if (!id || seenBoardIds.has(id)) return;
				const wfEntry = ownWorkflow(wfLedger, id);
				const content = wfEntry?.board?.trim() || this.host.assignedTasks.get(id)?.board?.trim() || "";
				if (!content) return;
				seenBoardIds.add(id);
				workflowBoards.push({ wfId: id, content });
			};
			const orderedActionable = [
				...visibleRows.filter((r) => r.state === "active"),
				...visibleRows.filter((r) => r.state === "queued"),
			];
			for (const rec of orderedActionable) {
				if (rec.independent === true) continue;
				addWorkflowBoard(rec.workflowId);
				addWorkflowBoard(rec.parentTaskId);
				addWorkflowBoard(rec.rootTaskId);
				if (!rec.workflowId) addWorkflowBoard(rec.taskId);
			}
		}

		return {
			board,
			boardPath,
			...(parentBoard !== undefined ? { parentBoard, parentBoardLabel, parentBoardPath } : {}),
			workflowBoards,
		};
	}

	collectBossWorkflowBoards(bossRecords: readonly AssignedTaskRecord[]): WorkflowBoardEntry[] {
		return bossRecords
			.filter((rec) => Boolean(rec.board?.trim()))
			.map((rec) => ({ wfId: rec.taskId, content: rec.board!.trim() }));
	}

	// ---- Workflow-scoped boards ----

	private actorParticipatesInWorkflow(actor: string, wfId: string): boolean {
		for (const rec of this.host.assignedTasks.values()) {
			if (rec.target !== actor || (rec.state !== "active" && rec.state !== "queued")) continue;
			if (
				rec.taskId === wfId ||
				rec.workflowId === wfId ||
				rec.parentTaskId === wfId ||
				rec.rootTaskId === wfId
			) {
				return true;
			}
		}
		return false;
	}

	private canManageWorkflowScope(actor: string, owner: string, ownerDepartment: string): boolean {
		if (actor === "boss") return true;
		if (owner === actor) return true;
		const actorMember = this.host.team.members[actor];
		const actorDept = (actorMember?.department ?? "").trim();
		const wfDept = ownerDepartment.trim();
		if (!actorDept || !wfDept) return false;
		return (
			wfDept === actorDept ||
			isSameOrDirectChildDepartment(this.host.team, wfDept, actorDept) ||
			actingSuperiorOfDepartment(this.host.team, wfDept) === actor
		);
	}

	private syncWorkflowBoardMembers(wfId: string): void {
		const affected = new Set<string>();
		for (const rec of this.host.assignedTasks.values()) {
			if (!rec.target || rec.target === "boss") continue;
			if (rec.state !== "active" && rec.state !== "queued") continue;
			if (
				rec.taskId === wfId ||
				rec.workflowId === wfId ||
				rec.parentTaskId === wfId ||
				rec.rootTaskId === wfId
			) {
				if (this.host.team.members[rec.target]) affected.add(rec.target);
			}
		}
		for (const memberName of affected) {
			void this.host.syncMemberContext(memberName, false).catch(() => {});
		}
	}

	readWorkflowBoard(wfId: string, actor = "boss"): WorkflowBoardReadResult {
		const cleanId = wfId.trim();
		if (!cleanId) return { ok: false, message: "Refused: wfId cannot be empty." };
		this.host.reload();
		this.host.reloadAssignedTasks();
		let wfLedger: ReturnType<typeof readWorkflowLedgerStrict>;
		try {
			wfLedger = readWorkflowLedgerStrict(this.host.paths);
		} catch (error) {
			return {
				ok: false,
				message: `Refused: workflow board cannot be accessed because workflows.json is unreadable (${error instanceof Error ? error.message : String(error)}).`,
			};
		}
		const directWf = ownWorkflow(wfLedger, cleanId);
		if (directWf) {
			const allowed =
				this.canManageWorkflowScope(actor, directWf.owner, directWf.ownerDepartment) ||
				this.actorParticipatesInWorkflow(actor, cleanId);
			if (!allowed) {
				return { ok: false, message: `Refused: workflow ${cleanId} is outside your department's scope.` };
			}
			return { ok: true, wfId: cleanId, content: directWf.board ?? "" };
		}
		const rec = this.host.assignedTasks.get(cleanId);
		if (rec) {
			if (rec.workflowId && ownWorkflow(wfLedger, rec.workflowId)) {
				return this.readWorkflowBoard(rec.workflowId, actor);
			}
			const allowed =
				actor === "boss" ||
				rec.assigner === actor ||
				rec.target === actor ||
				this.actorParticipatesInWorkflow(actor, cleanId);
			if (!allowed) {
				return { ok: false, message: `Refused: workflow ${cleanId} is outside your scope.` };
			}
			return { ok: true, wfId: cleanId, content: rec.board ?? "" };
		}
		return {
			ok: false,
			message: `Workflow ${cleanId} not found or already finished (omit wfId to access the persistent board).`,
		};
	}

	mutateWorkflowBoard(
		wfId: string,
		mutation: BoardMutationInput,
		actor = "boss",
	): WorkflowBoardWriteResult {
		const cleanId = wfId.trim();
		if (!cleanId) return { ok: false, message: "Refused: wfId cannot be empty." };
		this.host.reload();
		this.host.reloadAssignedTasks();
		let wfLedger: ReturnType<typeof readWorkflowLedgerStrict>;
		try {
			wfLedger = readWorkflowLedgerStrict(this.host.paths);
		} catch (error) {
			return {
				ok: false,
				message: `Refused: workflow board cannot be accessed because workflows.json is unreadable (${error instanceof Error ? error.message : String(error)}).`,
			};
		}
		const directWf = ownWorkflow(wfLedger, cleanId);
		const stepRec = !directWf ? this.host.assignedTasks.get(cleanId) : undefined;
		const resolvedWfId =
			directWf?.id ??
			(stepRec?.workflowId && ownWorkflow(wfLedger, stepRec.workflowId) ? stepRec.workflowId : undefined);

		if (resolvedWfId) {
			let outcome: WorkflowBoardWriteResult = {
				ok: false,
				message: `Workflow ${resolvedWfId} not found or already finished (omit wfId to access the persistent board).`,
			};
			mutateWorkflowLedger(this.host.paths, (ledger, markDirty) => {
				const wf = ownWorkflow(ledger, resolvedWfId);
				if (!wf) return;
				if (!this.canManageWorkflowScope(actor, wf.owner, wf.ownerDepartment)) {
					outcome = {
						ok: false,
						message: `Refused: workflow ${resolvedWfId} is outside your department's scope.`,
					};
					return;
				}
				const applied = applyBoardMutation(wf.board ?? "", mutation);
				if (!applied.ok) {
					outcome = { ok: false, message: applied.message };
					return;
				}
				if (applied.next.trim().length > 0) wf.board = applied.next;
				else delete wf.board;
				wf.updatedAt = Date.now();
				markDirty();
				outcome = {
					ok: true,
					wfId: resolvedWfId,
					mode: applied.mode,
					length: applied.next.length,
					content: applied.next,
				};
			});
			if (outcome.ok) {
				this.syncWorkflowBoardMembers(resolvedWfId);
				this.host.onChange();
			}
			return outcome;
		}

		if (stepRec) {
			let outcome: WorkflowBoardWriteResult = {
				ok: false,
				message: `Workflow ${cleanId} not found or already finished (omit wfId to access the persistent board).`,
			};
			this.host.mutateAssignedTasks((tasks, markDirty) => {
				const live = tasks.get(cleanId);
				if (!live) return;
				const allowed = actor === "boss" || live.assigner === actor || (live.target === actor && live.target !== "boss");
				if (!allowed) {
					outcome = {
						ok: false,
						message: `Refused: workflow ${cleanId} is outside your authority to edit.`,
					};
					return;
				}
				const applied = applyBoardMutation(live.board ?? "", mutation);
				if (!applied.ok) {
					outcome = { ok: false, message: applied.message };
					return;
				}
				if (applied.next.trim().length > 0) live.board = applied.next;
				else delete live.board;
				markDirty();
				outcome = {
					ok: true,
					wfId: cleanId,
					mode: applied.mode,
					length: applied.next.length,
					content: applied.next,
				};
			});
			if (outcome.ok) {
				this.syncWorkflowBoardMembers(cleanId);
				this.host.onChange();
			}
			return outcome;
		}

		return {
			ok: false,
			message: `Workflow ${cleanId} not found or already finished (omit wfId to access the persistent board).`,
		};
	}

	// ---- Handover notes (delegated to runtime-notes.ts) ----

	writeNotes(name: string, content: string, wfId?: string): string {
		return writeNotesForHost(this.notesHost(), name, content, wfId);
	}

	prependNotes(name: string, text: string, authorLabel = "boss", wfId?: string): string {
		return prependNotesForHost(this.notesHost(), name, text, authorLabel, wfId);
	}

	readNotes(name: string): string | undefined {
		return readNotesForHost(this.host, name);
	}

	executeMemberNote(actor: MemberIdentity, event: NoteEvent): MemberRpcReply {
		return executeMemberNoteForHost(this.notesHost(), actor, event);
	}
}
