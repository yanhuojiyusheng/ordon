/**
 * Handover notes (`note` tool & member RPC note handler) extracted from `runtime.ts`.
 *
 * Handles both persistent project-scoped notes (`members/<dir>/notes.md`, guarded by `notesLockName` path lock)
 * and workflow/task-scoped notes anchored on `workflows.json` (or legacy `tasks.json`), with M13 redaction and
 * seated-member fail-closed validation.
 */

import { withPathLock } from "../project/lock.js";
import { assertSafeName, notesFile, type OrdonPaths } from "../project/paths.js";
import type { MemberRpcReply } from "../rack/rack-protocol.js";
import { authorize, locate } from "../team/authz.js";
import { actingSuperiorOfDepartment, isSameOrDirectChildDepartment } from "../team/department.js";
import type { Team } from "../team/types.js";
import { mutateWorkflowLedger, ownWorkflow, readWorkflowLedgerStrict } from "./graph-store.js";
import { readRegularFileSync } from "./safe-read-file.js";
import {
	MAX_NOTES_CHARS,
	notesLockName,
	parseNoteEntries,
	prependBoundedNote,
	prependBoundedNoteEntries,
	redactCommandSecrets,
	writeNoteFile,
} from "./report.js";
import {
	hasVisibleText,
	type AssignedTaskRecord,
	type MemberIdentity,
	type NoteEvent,
	type RuntimeHost,
} from "./runtime-types.js";
import type { MutateAssignedTasksFn } from "./tasks/shared.js";

export interface RuntimeNotesHost {
	readonly paths: OrdonPaths;
	readonly team: Team;
	readonly assignedTasks: Map<string, AssignedTaskRecord>;
	reload(): Team;
	reloadAssignedTasks(): void;
	mutateAssignedTasks: MutateAssignedTasksFn;
	codenameOf(name: string): string;
	syncMemberContext(member: string, force?: boolean): Promise<void>;
	emitViz: RuntimeHost["emitViz"];
}

function saveWorkflowNote(
	host: RuntimeNotesHost,
	targetName: string,
	wfId: string,
	text: string,
	mode: "prepend" | "replace",
	authorLabel?: string,
	actor?: string,
): { kind: "wf"; id: string } {
	const cleanWfId = wfId.trim();
	if (!cleanWfId) throw new Error("wfId cannot be empty");
	if (!host.team.members[targetName]) {
		throw new Error(`Unknown or off-duty member "${targetName}" (workflow notes can only target seated team members)`);
	}
	const safeText = redactCommandSecrets(text);
	mutateWorkflowLedger(host.paths, (ledger, markDirty) => {
		const wf = ownWorkflow(ledger, cleanWfId);
		if (!wf) {
			throw new Error(`Workflow ${cleanWfId} not found or already archived (omit wfId for a persistent project note)`);
		}
		if (actor && actor !== "boss") {
			const actorMember = host.team.members[actor];
			const actorDept = (actorMember?.department ?? "").trim();
			const wfDept = (wf.ownerDepartment ?? "").trim();
			const inDeptScope = Boolean(
				actorDept &&
					wfDept &&
					(wfDept === actorDept ||
						isSameOrDirectChildDepartment(host.team, wfDept, actorDept) ||
						actingSuperiorOfDepartment(host.team, wfDept) === actor),
			);
			const targetMember = host.team.members[targetName];
			const targetDept = (targetMember?.department ?? "").trim();
			const targetInActorDept = Boolean(
				actorDept &&
					targetDept &&
					(targetDept === actorDept ||
						isSameOrDirectChildDepartment(host.team, targetDept, actorDept) ||
						actingSuperiorOfDepartment(host.team, targetDept) === actor),
			);
			const assignedDeptManager = Boolean(
				actorMember?.role === "manager" &&
					actorDept &&
					targetInActorDept &&
					Object.values(wf.nodes).some((node) => {
						if (!node) return false;
						const nodeTarget = typeof node.target === "string" ? node.target.trim() : "";
						return (
							node.assignedMember === actor ||
							nodeTarget === actor ||
							nodeTarget === actorDept
						);
					}),
			);
			if (wf.owner !== actor && !inDeptScope && !assignedDeptManager) {
				throw new Error(`Workflow ${cleanWfId} is outside your department's scope`);
			}
		}
		const notesMap: Record<string, string[]> = wf.notes ?? Object.create(null);
		if (mode === "replace") {
			const parsed = parseNoteEntries(safeText);
			notesMap[targetName] = parsed.length > 0 ? parsed : [safeText];
		} else {
			const entry = authorLabel ? `[${authorLabel}] ${safeText}` : safeText;
			const existing = (Object.hasOwn(notesMap, targetName) ? notesMap[targetName]! : []).map((item) =>
				redactCommandSecrets(item),
			);
			const result = prependBoundedNoteEntries(existing, entry, MAX_NOTES_CHARS);
			notesMap[targetName] = result.entries;
		}
		wf.notes = notesMap;
		wf.updatedAt = Date.now();
		markDirty();
	});
	return { kind: "wf", id: cleanWfId };
}

function saveScopedNote(
	host: RuntimeNotesHost,
	targetName: string,
	scopeId: string,
	text: string,
	mode: "prepend" | "replace",
	authorLabel?: string,
	actor?: string,
): { kind: "wf" | "task"; id: string } {
	const cleanId = scopeId.trim();
	if (!cleanId) throw new Error("wfId cannot be empty");
	const wfLedger = readWorkflowLedgerStrict(host.paths);
	if (ownWorkflow(wfLedger, cleanId)) {
		return saveWorkflowNote(host, targetName, cleanId, text, mode, authorLabel, actor);
	}
	host.reloadAssignedTasks();
	const stepRec = host.assignedTasks.get(cleanId);
	if (stepRec?.workflowId && ownWorkflow(wfLedger, stepRec.workflowId)) {
		if (stepRec.target !== targetName) {
			throw new Error(`Task ${cleanId} belongs to ${stepRec.target}, not ${targetName} (target must match the task owner)`);
		}
		return saveWorkflowNote(host, targetName, stepRec.workflowId, text, mode, authorLabel, actor);
	}
	const safeText = redactCommandSecrets(text);
	host.mutateAssignedTasks((tasks, markDirty) => {
		const rec = tasks.get(cleanId);
		if (!rec) {
			throw new Error(`Workflow/task ${cleanId} not found or already closed (omit wfId for a persistent project note)`);
		}
		if (rec.target !== targetName) {
			throw new Error(`Task ${cleanId} belongs to ${rec.target}, not ${targetName} (target must match the task owner)`);
		}
		if (mode === "replace") {
			const parsed = parseNoteEntries(safeText);
			rec.notes = parsed.length > 0 ? parsed : [safeText];
		} else {
			const entry = authorLabel ? `[${authorLabel}] ${safeText}` : safeText;
			const existing = (rec.notes ?? []).map((item) => redactCommandSecrets(item));
			const result = prependBoundedNoteEntries(existing, entry, MAX_NOTES_CHARS);
			rec.notes = result.entries;
		}
		markDirty();
	});
	return { kind: "task", id: cleanId };
}

/** Replace a member's persistent project notes or a live workflow/task's scoped notes. */
export function writeNotesForHost(host: RuntimeNotesHost, name: string, content: string, wfId?: string): string {
	host.reload();
	if (!hasVisibleText(content)) throw new Error("note content cannot be empty");
	const safeContent = redactCommandSecrets(content);
	if (safeContent.length > MAX_NOTES_CHARS) {
		throw new Error(`note content exceeds the ${MAX_NOTES_CHARS}-character cap (${safeContent.length} chars); condense it before replacing`);
	}
	const resolved = locate(host.team, name)?.name ?? name;
	assertSafeName(resolved, "member name");
	const cleanScopeId = wfId?.trim() || undefined;
	let dest: string;
	if (cleanScopeId) {
		const saved = saveScopedNote(host, resolved, cleanScopeId, safeContent, "replace");
		dest = `${saved.kind}:${saved.id}`;
	} else {
		const memberRec = host.team.members[resolved];
		if (!memberRec) {
			throw new Error(`Unknown or off-duty member "${resolved}" (persistent notes can only target seated team members)`);
		}
		dest = notesFile(host.paths, resolved, memberRec.generation ?? 1, memberRec.sessionFile);
		// Atomic write + path lock: shares the same lock as prependBoundedNote, so read-modify-write cannot wipe out a replace.
		withPathLock({ locks: host.paths.locks }, notesLockName(dest), () => writeNoteFile(dest, safeContent));
	}
	void host.syncMemberContext(resolved, true).catch(() => {});
	host.emitViz({
		kind: "message",
		from: "boss",
		fromLabel: "boss",
		to: resolved,
		toLabel: host.codenameOf(resolved),
		messageKind: "note",
		summary: content,
	});
	return dest;
}

/** Prepend a numbered handover note (`1. ...`, newest first, bounded to 4,000 chars) to project or workflow/task notes. */
export function prependNotesForHost(
	host: RuntimeNotesHost,
	name: string,
	text: string,
	authorLabel = "boss",
	wfId?: string,
): string {
	host.reload();
	if (!hasVisibleText(text)) throw new Error("note content cannot be empty");
	const resolved = locate(host.team, name)?.name ?? name;
	assertSafeName(resolved, "member name");
	const cleanScopeId = wfId?.trim() || undefined;
	let dest: string;
	if (cleanScopeId) {
		const saved = saveScopedNote(host, resolved, cleanScopeId, text, "prepend", authorLabel);
		dest = `${saved.kind}:${saved.id}`;
	} else {
		const memberRec = host.team.members[resolved];
		if (!memberRec) {
			throw new Error(`Unknown or off-duty member "${resolved}" (persistent notes can only target seated team members)`);
		}
		dest = notesFile(host.paths, resolved, memberRec.generation ?? 1, memberRec.sessionFile);
		prependBoundedNote(
			dest,
			`[${authorLabel}] ${text}`,
			MAX_NOTES_CHARS,
			host.paths.locks,
		);
	}
	void host.syncMemberContext(resolved, true).catch(() => {});
	host.emitViz({
		kind: "message",
		from: authorLabel === "boss" ? "boss" : authorLabel,
		fromLabel: authorLabel,
		to: resolved,
		toLabel: host.codenameOf(resolved),
		messageKind: "note",
		summary: text,
	});
	return dest;
}

/** Read optional handover notes; missing/unreadable/unsafe paths degrade to `undefined` without blocking dispatch. */
export function readNotesForHost(host: Pick<RuntimeNotesHost, "paths" | "team">, name: string): string | undefined {
	const memberRec = host.team.members[name];
	try {
		const path = notesFile(host.paths, name, memberRec?.generation ?? 1, memberRec?.sessionFile);
		return readRegularFileSync(path);
	} catch {
		return undefined;
	}
}

/** Synchronous member-side RPC handler for the `note` tool. */
export function executeMemberNoteForHost(
	host: RuntimeNotesHost,
	actor: MemberIdentity,
	event: NoteEvent,
): MemberRpcReply {
	const sender = host.reload().members[actor.name];
	if (!sender || sender.name === "boss" || (sender.generation ?? 1) !== actor.generation) {
		return { ok: false, text: "Member session has expired or its generation is stale" };
	}
	const verdict = authorize(host.team, { from: actor.name, action: "note", target: event.target });
	const target = verdict.ok ? locate(host.team, event.target) : undefined;
	if (!target) {
		return { ok: false, text: verdict.reason ?? "note refused" };
	}
	if (typeof event.text !== "string") {
		return { ok: false, text: "note content must be a string" };
	}
	if (!hasVisibleText(event.text)) {
		return { ok: false, text: "note content cannot be empty" };
	}
	const rawScopeId = event.wfId !== undefined ? event.wfId : event.taskId;
	if (rawScopeId !== undefined && typeof rawScopeId !== "string") {
		return { ok: false, text: "wfId must be a string" };
	}
	const cleanScopeId = rawScopeId?.trim() || undefined;
	try {
		let destPath: string;
		let scopedKind: "wf" | "task" | undefined;
		let resolvedScopeId = cleanScopeId;
		if (cleanScopeId) {
			const saved = saveScopedNote(host, target.name, cleanScopeId, event.text, "prepend", sender.codename, sender.name);
			scopedKind = saved.kind;
			resolvedScopeId = saved.id;
			destPath = `${saved.kind}:${saved.id}`;
		} else {
			destPath = notesFile(host.paths, target.name, target.generation ?? 1, target.sessionFile);
			prependBoundedNote(
				destPath,
				`[${sender.codename}] ${event.text}`,
				MAX_NOTES_CHARS,
				host.paths.locks,
			);
		}
		void host.syncMemberContext(target.name, true).catch(() => {});
		host.emitViz({
			kind: "message",
			from: sender.name,
			fromLabel: sender.codename,
			to: target.name,
			toLabel: target.codename,
			messageKind: "note",
			summary: event.text,
		});
		return {
			ok: true,
			text: resolvedScopeId
				? `Note recorded on ${scopedKind === "wf" ? "workflow" : "task"} ${resolvedScopeId} for ${target.name} (shown first in [NOTES]; auto-cleaned on finish_wf).`
				: `Note recorded; it will be carried along in [NOTES] for ${target.name}.`,
			details: {
				target: target.name,
				path: destPath,
				...(resolvedScopeId ? { wfId: resolvedScopeId, taskId: resolvedScopeId } : {}),
			},
		};
	} catch (error) {
		return { ok: false, text: `Cannot save the note: ${(error as Error).message}` };
	}
}
