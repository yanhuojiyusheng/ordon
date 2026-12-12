import { existsSync, lstatSync, readFileSync, renameSync } from "node:fs";
import type { StewardPaths } from "../project/paths.js";
import { evaluateHire } from "./hire.js";
import { ProjectBusyError, withStateLock } from "../project/lock.js";
import { loadTeam, writeJsonAtomic } from "./team.js";
import { isThinkingLevel, type Role, type StewardConfig, type ThinkingLevel } from "./types.js";
import { sanitizeCellText } from "../tui/view/canvas.js";

/** Status of an approval request. `pending` may stay open forever (no time limit); the other two are terminal. */
export type ApprovalStatus = "pending" | "approved" | "rejected";

/** A proposed member inside a request: enough to join the roster, enough to say who it is in the approval box. */
export interface HireRequestMember {
	name: string;
	codename?: string;
	role: Role;
	department: string;
	/** Optional: parent department name when creating a nested sub-department (carried for whole-department recruitment). */
	parentDepartment?: string;
	persona?: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	/** Optional: clone source (`"boss"` or an existing member's stable `name`); only the cleaned read-only research and recent conclusions are inherited. */
	cloneFrom?: string;
	/** Optional: focus hint for Pi's auto-compaction above 50k tokens. */
	cloneFocus?: string;
}

export interface HireApplicant {
	name: string;
	generation: number;
	department: string;
}

/** Approval request for the first batch and for expansion. Persisted first, so the user may decide on the spot or defer it. */
export interface HireRequest {
	/** Batch ID recorded when a new request joins the roster. Old requests are reconciled by name list and hire time. */
	version?: 1;
	id: string;
	kind: "hire";
	status: ApprovalStatus;
	requestedAt: number;
	/** Why approval is needed (the threshold verdict text, English), meant for humans. */
	reason: string;
	/** The zh original of the same threshold, for the approval panel to pick per language (old requests fall back to `reason`). */
	reasonZh?: string;
	/** Whether this is the first batch (empty team). The first batch always needs approval and has no time limit. */
	first: boolean;
	members: HireRequestMember[];
	/** A manager-initiated request must have its identity and appointment re-checked on approval. */
	applicant?: HireApplicant;
	decidedAt?: number;
	/** Who handled it: explicit user approval / user rejection / re-check failure at landing time (capacity, duplicate name). */
	decidedBy?: "user" | "recheck";
	/** Footnote: rejection reason, re-check failure reason. */
	note?: string;
}

const APPROVAL_KINDS = new Set(["hire"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseMember(raw: unknown): HireRequestMember | undefined {
	if (!isRecord(raw)) return undefined;
	const name = typeof raw.name === "string" ? raw.name : "";
	if (!name) return undefined;
	const role = typeof raw.role === "string" ? (raw.role as Role) : "worker";
	return {
		name,
		...(typeof raw.codename === "string" && raw.codename ? { codename: raw.codename } : {}),
		role,
		//  A missing department = reports directly to boss (empty string). "general" must not be filled in here: that fallback
		//  department is retired, and filling it would get the whole batch rejected by `assertDepartmentName()` as an invalid department name.
		department: typeof raw.department === "string" ? raw.department.trim() : "",
		...(typeof raw.parentDepartment === "string" && raw.parentDepartment.trim()
			? { parentDepartment: raw.parentDepartment.trim() }
			: {}),
		...(typeof raw.persona === "string" && raw.persona ? { persona: raw.persona } : {}),
		...(typeof raw.model === "string" && raw.model.trim() ? { model: raw.model.trim() } : {}),
		...(isThinkingLevel(raw.thinkingLevel) ? { thinkingLevel: raw.thinkingLevel } : {}),
		...(typeof raw.cloneFrom === "string" && raw.cloneFrom.trim() ? { cloneFrom: raw.cloneFrom.trim() } : {}),
		...(typeof raw.cloneFocus === "string" && raw.cloneFocus.trim() ? { cloneFocus: raw.cloneFocus.trim() } : {}),
	};
}

/** Read back the copy on disk; a corrupt file counts as "no request" — it must not block the whole extension from starting. */
export function parseApproval(raw: unknown): HireRequest | undefined {
	if (!isRecord(raw)) return undefined;
	if (typeof raw.kind !== "string" || !APPROVAL_KINDS.has(raw.kind)) return undefined;
	const status = raw.status;
	if (status !== "pending" && status !== "approved" && status !== "rejected") return undefined;
	const decidedAt = typeof raw.decidedAt === "number" && Number.isFinite(raw.decidedAt) ? raw.decidedAt : undefined;
	if (status === "approved" && decidedAt === undefined) return undefined;
	if (!Array.isArray(raw.members)) return undefined;
	const members = raw.members.map(parseMember).filter((m): m is HireRequestMember => Boolean(m));
	if (members.length === 0) return undefined;
	const applicant = raw.applicant;
	if (applicant !== undefined && (!isRecord(applicant) || typeof applicant.name !== "string"
		|| typeof applicant.generation !== "number" || typeof applicant.department !== "string")) return undefined;
	const id = typeof raw.id === "string" && raw.id ? raw.id : `hire-${raw.requestedAt ?? Date.now()}`;
	return {
		...(raw.version === 1 ? { version: 1 as const } : {}),
		id,
		kind: "hire",
		status,
		requestedAt: typeof raw.requestedAt === "number" ? raw.requestedAt : Date.now(),
		reason: typeof raw.reason === "string" ? raw.reason : "",
		...(typeof raw.reasonZh === "string" ? { reasonZh: raw.reasonZh } : {}),
		first: raw.first === true,
		members,
		...(applicant ? { applicant: applicant as unknown as HireApplicant } : {}),
		...(decidedAt !== undefined ? { decidedAt } : {}),
		...(raw.decidedBy === "user" || raw.decidedBy === "recheck" ? { decidedBy: raw.decidedBy } : {}),
		...(typeof raw.note === "string" && raw.note ? { note: raw.note } : {}),
	};
}

/** Read the approval request (missing or corrupt → undefined). A corrupt file is quarantined beside the original and reported; when no warning sink is supplied the notice still reaches stderr. */
export function loadApproval(paths: StewardPaths, warnings?: string[]): HireRequest | undefined {
	if (!existsSync(paths.approval)) return undefined;
	let text: string;
	try {
		text = readFileSync(paths.approval, "utf8");
	} catch (error) {
		//  A file removed between the existence check and the read is simply absent, not corruption.
		if ((error as { code?: string }).code === "ENOENT") return undefined;
		reportUnreadableApproval(paths, error, warnings);
		return undefined;
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		reportUnreadableApproval(paths, error, warnings);
		return undefined;
	}
	return parseApproval(raw);
}

/** Move a corrupt approval file aside so its evidence survives, then report the event (never swallow it silently). */
function reportUnreadableApproval(paths: StewardPaths, error: unknown, warnings?: string[]): void {
	const reason = error instanceof Error ? error.message : String(error);
	let quarantined: string | undefined;
	let renameError: string | undefined;
	try {
		//  Only a regular file is renamed: a directory or special file in this place is an unrelated occupant and must stay put.
		if (!lstatSync(paths.approval).isFile()) {
			renameError = "not a regular file";
		} else {
			const stamp = Date.now();
			let target = `${paths.approval}.corrupt-${stamp}`;
			for (let suffix = 1; existsSync(target); suffix += 1) target = `${paths.approval}.corrupt-${stamp}-${suffix}`;
			renameSync(paths.approval, target);
			quarantined = target;
		}
	} catch (moveError) {
		renameError = moveError instanceof Error ? moveError.message : String(moveError);
	}
	const message = quarantined
		? `approval request unreadable; original kept at ${quarantined} (${reason})`
		: `approval request unreadable (${reason}); original left at ${paths.approval}: cannot quarantine (${renameError})`;
	if (warnings) warnings.push(message);
	else console.warn(`[pi-steward] ${message}`);
}

/** Write the approval request (atomic write: readers never see half a JSON). */
export function saveApproval(paths: StewardPaths, request: HireRequest): string {
	writeJsonAtomic(paths.approval, request);
	return paths.approval;
}

/** Repair the state where the roster was already committed but the approval is still pending. */
export function reconcileApproval(paths: StewardPaths, config: StewardConfig, warnings?: string[]): HireRequest | undefined {
	const current = loadApproval(paths, warnings);
	if (current?.status !== "pending") return current;
	try {
		return withStateLock(paths, () => {
			const request = loadApproval(paths, warnings);
			if (request?.status !== "pending") return request;
			const team = loadTeam(paths);
			const admitted = request.members.every((entry) => {
				const member = team.members[entry.name];
				if (!member) return false;
				if (request.version === 1) return member.hireRequestId === request.id;
				//  Old versions carry no batch ID, but a member holding another batch id (new code always writes one on approval) was
				//  it must not be counted into this batch by "hire time later than the request", otherwise the batch is falsely taken as joined and auto-approved (and its re-check copy deleted).
				if (typeof member.hireRequestId === "string") return member.hireRequestId === request.id;
				//  Rosters from before the upgrade carry no batch id; name + hire time is the only stable evidence for this batch.
				//  codename/role/department can legitimately change after joining, so they must not judge "not joined yet" and block the request forever.
				return Date.parse(member.hiredAt) >= request.requestedAt;
			});
			if (admitted) {
				//  When restoring an approval, re-check against the roster as it was before this batch joined, excluding this batch's members.
				for (const entry of request.members) delete team.members[entry.name];
			}
			const first = isEmptyTeam(Object.keys(team.members).length);
			const verdict = evaluateHire(team, config, request.members.length);
			//  Whether or not the first-batch flag changes, backfill the zh counterpart so the approval panel reads the Chinese original in a zh UI.
			const refreshed = first === request.first && request.reasonZh === verdict.reasonZh
				? request
				: { ...request, first, reason: verdict.reason, reasonZh: verdict.reasonZh };
			if (!admitted) return refreshed;
			const approved: HireRequest = { ...refreshed, status: "approved", decidedAt: Date.now(), decidedBy: "user" };
			saveApproval(paths, approved);
			return approved;
		});
	} catch (error) {
		if (error instanceof ProjectBusyError) return loadApproval(paths, warnings);
		throw error;
	}
}

/** Whether the team is still completely empty (= the first batch). */
export function isEmptyTeam(memberCount: number): boolean {
	return memberCount === 0;
}

/**
 * First-batch gate text: while the team is empty and not yet approved, everything except read-only research and handling approvals is blocked.
 *
 * Why working ahead while awaiting approval is not allowed: the plan itself says "build the team first, then execute",
 * and the model's default impulse is to start doing; a gate that cannot stop it makes approval meaningless.
 */
export function firstBatchNotice(): string {
	return [
		"The team is not formed yet: first members need user approval. A pending request opens the approval panel automatically; reopen it with /steward status.",
		"What you can do meanwhile: read-only research, keep the root task plan up to date, and wait for the user to handle the approval; do not edit files, do not assign work to members, and do not close the root task early.",
	].join("\n");
}

/** One-line summary of a request (shared by the panel, notify and logs).
 * `name` / `codename` / `reason` are model- and user-authored (and a hand-edited team.json bypasses the hire checks), while this line
 * ends up in the `/steward status` notify body, so each dynamic value is sanitized before it is spliced in. */
export function describeRequest(request: HireRequest): string {
	const who = request.members
		.map((m) => (m.codename ? `${sanitizeCellText(m.name)} (${sanitizeCellText(m.codename)})` : sanitizeCellText(m.name)))
		.join(", ");
	const head = request.first ? "first-batch" : "expansion";
	const reason = request.reason ? ` · ${sanitizeCellText(request.reason)}` : "";
	return `${head} hire request ${sanitizeCellText(request.id)}: ${who}${reason}`;
}
