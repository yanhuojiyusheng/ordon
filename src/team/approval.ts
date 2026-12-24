import { chmodSync, closeSync, constants, existsSync, fstatSync, openSync, readFileSync, type Stats, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type { StewardPaths } from "../project/paths.js";
import { evaluateHire } from "./hire.js";
import { ProjectBusyError, withStateLock } from "../project/lock.js";
import { loadTeam, writeJsonAtomic } from "./team.js";
import { isRole, isThinkingLevel, type Role, type StewardConfig, type ThinkingLevel } from "./types.js";
import { sanitizeCellText } from "../tui/view/canvas.js";
import { redactCommandSecrets } from "../workflow/report.js";
import { readRegularFileDetailedSync } from "../workflow/safe-read-file.js";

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
	/** True when this member is temporary. */
	temporary?: boolean;
	/** Explicit temporary flag for the target department when creating/joining via `departments[]`. */
	departmentTemporary?: boolean;
	/** Optional target homogeneous pool name when hiring directly via `hire({ pools })`. */
	pool?: string;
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
	// Missing role is the legacy format (still treated as worker); a present role must belong to the shared Role whitelist.
	const role = raw.role === undefined ? "worker" : isRole(raw.role) ? raw.role : undefined;
	if (!role) return undefined;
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
		...(raw.temporary === true ? { temporary: true } : {}),
		...(typeof raw.departmentTemporary === "boolean" ? { departmentTemporary: raw.departmentTemporary } : {}),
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
	const members: HireRequestMember[] = [];
	for (const entry of raw.members) {
		const member = parseMember(entry);
		if (!member) return undefined;
		members.push(member);
	}
	if (members.length === 0) return undefined;
	let applicant: HireApplicant | undefined;
	if (raw.applicant !== undefined) {
		if (!isRecord(raw.applicant) || typeof raw.applicant.name !== "string"
			|| typeof raw.applicant.generation !== "number" || typeof raw.applicant.department !== "string") return undefined;
		applicant = {
			name: raw.applicant.name,
			generation: raw.applicant.generation,
			//  Legacy persisted requests may carry outer whitespace; trim so department matching uses the canonical name (same as parseMember).
			department: raw.applicant.department.trim(),
		};
	}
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
		...(applicant ? { applicant } : {}),
		...(decidedAt !== undefined ? { decidedAt } : {}),
		...(raw.decidedBy === "user" || raw.decidedBy === "recheck" ? { decidedBy: raw.decidedBy } : {}),
		...(typeof raw.note === "string" && raw.note ? { note: raw.note } : {}),
	};
}

/**
 * Read the approval request (missing or corrupt → undefined).
 *
 * Every unreadable file is backed up beside the original and reported, and "unreadable" covers both `JSON.parse` failures and a value that cannot be an
 * approval request at all (an array, a string, a `requests` wrapper whose value is not an object, or any malformed member entry/role): a structurally
 * invalid file is ignored exactly like a corrupt one, so it is treated the same way instead of sitting there forever as an invisible pending approval.
 * The original path is never renamed, moved or deleted: a rename would be a non-atomic check-then-act (another process can install a fresh request in
 * the gap) and could move *that* request into a quarantine file, so only the bytes we actually read are copied out and the original stays in place.
 */
export function loadApproval(paths: StewardPaths, warnings?: string[]): HireRequest | undefined {
	const snapshot = readApprovalSnapshot(paths);
	if (snapshot.kind === "missing") return undefined;
	if (snapshot.kind === "unreadable") {
		//  No usable bytes were read (open/stat failure, a directory in this place): nothing to back up, so only report.
		notifyApprovalWarning(warnings, `approval request unreadable (${snapshot.reason}); ${paths.approval} is left untouched`);
		return undefined;
	}
	const parsed = parseApprovalText(snapshot.text);
	if (parsed.ok) return parsed.request;
	backupUnreadableApproval(paths, snapshot.text, parsed.reason, warnings);
	return undefined;
}

/** One descriptor-backed read of the exact bytes; the descriptor keeps "what we read" identical even if the path is replaced mid-read. */
function readApprovalSnapshot(paths: StewardPaths):
	| { kind: "missing" }
	| { kind: "unreadable"; reason: string }
	| { kind: "text"; text: string } {
	let fd: number;
	try {
		//  O_NONBLOCK: a writerless FIFO at the approval path must return an fd immediately instead of blocking the open.
		fd = openSync(paths.approval, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
	} catch (error) {
		//  A file removed between the existence check and the open is simply absent, not corruption.
		if ((error as { code?: string }).code === "ENOENT") return { kind: "missing" };
		return { kind: "unreadable", reason: error instanceof Error ? error.message : String(error) };
	}
	try {
		let stats: Stats;
		try {
			stats = fstatSync(fd);
		} catch (error) {
			return { kind: "unreadable", reason: error instanceof Error ? error.message : String(error) };
		}
		if (!stats.isFile()) return { kind: "unreadable", reason: "not a regular file" };
		try {
			return { kind: "text", text: readFileSync(fd, "utf8") };
		} catch (error) {
			return { kind: "unreadable", reason: error instanceof Error ? error.message : String(error) };
		}
	} finally {
		closeSync(fd);
	}
}

/** Parse the bytes: a JSON error and a structurally impossible request both count as "unreadable", and both name the reason the user will see. */
function parseApprovalText(text: string): { ok: true; request: HireRequest } | { ok: false; reason: string } {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
	const request = parseApproval(raw);
	if (request) return { ok: true, request };
	return { ok: false, reason: `invalid approval structure (${describeApprovalShape(raw)})` };
}

/** Why `parseApproval` rejected a parseable JSON value, phrased for a human; the branches mirror the shapes an older/foreign writer could leave behind. */
function describeApprovalShape(raw: unknown): string {
	if (Array.isArray(raw)) return "top-level value is an array";
	if (!isRecord(raw)) return `top-level value is ${raw === null ? "null" : typeof raw}`;
	if ("requests" in raw && !isRecord(raw.requests)) return "`requests` is not an object";
	if (typeof raw.kind !== "string") return "missing `kind`";
	if (!APPROVAL_KINDS.has(raw.kind)) return `unknown \`kind\` ${JSON.stringify(raw.kind)}`;
	if (raw.status !== "pending" && raw.status !== "approved" && raw.status !== "rejected") return "missing or unknown `status`";
	if (!Array.isArray(raw.members) || raw.members.length === 0) return "`members` is not a non-empty array";
	for (const [index, entry] of raw.members.entries()) {
		if (!isRecord(entry) || typeof entry.name !== "string" || !entry.name) return `\`members[${index}]\` is not a valid member entry`;
		if (entry.role !== undefined && !isRole(entry.role)) return `unknown \`members[${index}].role\` ${JSON.stringify(entry.role)}`;
	}
	return "unrecognised request fields";
}

/** Content hash already reported per approval path: a corrupt file is re-read on every panel/status poll, and that must not spam warnings. */
const reportedApprovalBackups = new Map<string, string>();

/**
 * Back up the bytes that could not be parsed, without touching the original path.
 *
 * The backup name is derived from the content hash (`approval.json.corrupt-<sha256:8>`), so the same bad bytes are never backed up twice and a newer
 * corrupt write gets its own file. Nothing here renames away `approval.json`: in a check-then-act rename another process can atomically install a fresh
 * request between our check and our rename, and the rename would carry that request off to the quarantine path. Copying only the bytes we already read
 * makes the worst case "a stale copy exists" instead of "a new request vanished"; the original stays readable, so a later `saveApproval` replaces it
 * with the ordinary atomic write.
 */
export function backupUnreadableApproval(paths: StewardPaths, text: string, reason: string, warnings?: string[]): string | undefined {
	const hash = createHash("sha256").update(text).digest("hex").slice(0, 8);
	const backup = `${paths.approval}.corrupt-${hash}`;
	let backupReady = existsSync(backup);
	if (!backupReady) {
		try {
			writeFileSync(backup, text, { flag: "wx" });
			backupReady = true;
		} catch (error) {
			if ((error as { code?: string }).code === "EEXIST") {
				backupReady = true;
			} else {
				notifyApprovalWarning(warnings, `approval request unreadable (${reason}); ${paths.approval} is left untouched: cannot back up the bytes (${(error as Error).message})`);
				return undefined;
			}
		}
	}
	//  One report per distinct bad content per path: repeated polls re-read the same corrupt file and would otherwise warn on every refresh.
	if (reportedApprovalBackups.get(paths.approval) !== hash) {
		reportedApprovalBackups.set(paths.approval, hash);
		notifyApprovalWarning(
			warnings,
			`approval request unreadable; bad bytes backed up at ${backup} (${reason}); original left untouched at ${paths.approval} so a concurrent writer's request is never moved`,
		);
	}
	return backup;
}

/** Push one approval warning to the sink, or to stderr when no sink was supplied (a swallowed warning is worse than a noisy one). */
function notifyApprovalWarning(warnings: string[] | undefined, message: string): void {
	if (warnings) warnings.push(message);
	else console.warn(`[pi-steward] ${message}`);
}

/**
 * Write the approval request (atomic write: readers never see half a JSON).
 *
 * The atomic write inherits the mode of the file it replaces (`writeTempFileKeepingMode` in `src/team/team.ts`), which is right for a normal 0644/0600
 * approval file but turns a preserved chmod-000 original into a new unreadable approval: the request would be stored and then silently unreadable forever.
 * An unreadable original cannot be read, so its content is left in place and the mode is repaired instead: the owner-only bits are added before writing
 * (so the temporary file inherits a readable mode) and the result is checked afterwards, because a concurrent writer may have replaced the file in between.
 * A readable file keeps exactly its permissions; only owner bits are ever added, never group/other bits.
 */
/** Copy the request with every free-text field passed through M13 redaction, without mutating the caller's object. */
function redactApprovalRequest(request: HireRequest): HireRequest {
	return {
		...request,
		reason: redactCommandSecrets(request.reason),
		...(request.reasonZh !== undefined ? { reasonZh: redactCommandSecrets(request.reasonZh) } : {}),
		...(request.note !== undefined ? { note: redactCommandSecrets(request.note) } : {}),
		members: request.members.map((member) => ({
			...member,
			...(member.persona !== undefined ? { persona: redactCommandSecrets(member.persona) } : {}),
			...(member.cloneFocus !== undefined ? { cloneFocus: redactCommandSecrets(member.cloneFocus) } : {}),
		})),
	};
}

export function saveApproval(paths: StewardPaths, request: HireRequest, warnings?: string[]): string {
	const unreadableOriginal = !hasReadBits(paths.approval);
	if (unreadableOriginal) chmodSyncIfPossible(paths.approval, { addOwnerReadWrite: true });
	writeJsonAtomic(paths.approval, redactApprovalRequest(request));
	//  The write is only useful if it can be read back: a foreign owner / read-only mount leaves the stored bytes in place but unreadable, and every later
	//  load treats an unreadable file as absent, so the request would silently never show up. Reading it back is the strongest check (mode bits alone cannot
	//  tell whether this process is the owner); a refused chmod means it stays unreadable and must be reported with the path and the reason.
	let readFailure = approvalReadFailure(paths.approval);
	if (readFailure !== undefined) {
		const repairFailure = chmodSyncIfPossible(paths.approval, { addOwnerReadWrite: true, force: true });
		readFailure = approvalReadFailure(paths.approval);
		if (readFailure !== undefined) {
			notifyApprovalWarning(
				warnings,
				`approval request was stored at ${paths.approval} but cannot be read back (${repairFailure ? `chmod refused: ${repairFailure}` : readFailure}); every later read treats it as missing until the file becomes readable`,
			);
		}
	}
	return paths.approval;
}

/**
 * Whether the file exists and its owner can read it (the mode is the only thing checked: whether this process is that owner is the OS's call).
 *
 * A `statSync` failure (an unsearchable/`EACCES` parent directory) must never abort the caller before it writes: the read bit is only a pre-flight hint,
 * and the write itself reports the real error. "Cannot tell" is treated as "possibly unreadable", so the write still attempts the mode repair.
 */
function hasReadBits(path: string): boolean {
	try {
		const stats = statSync(path, { throwIfNoEntry: false });
		return Boolean(stats?.isFile() && (stats.mode & 0o400) !== 0);
	} catch {
		return false;
	}
}

/**
 * Best-effort `chmod`: the mode is a recovery nicety, so a filesystem that refuses the change must not fail the caller.
 * Returns the failure reason (or `undefined` when the mode was repaired or needed no change) so the caller can report a permanently unreadable request.
 */
function chmodSyncIfPossible(path: string, options: { addOwnerReadWrite: boolean; force?: boolean }): string | undefined {
	try {
		const stats = statSync(path, { throwIfNoEntry: false });
		if (!stats?.isFile()) return undefined;
		const mode = stats.mode & 0o777;
		const wanted = options.addOwnerReadWrite ? mode | 0o600 : mode;
		//  Keep the atomic write's mode inheritance exact: the temp file is created under the process umask, so chmod only when the bits really differ.
		//  `force` is for the read-back repair: a foreign owner can leave the bits already "readable" in the mode while this process still cannot read the file.
		if (options.force === true || wanted !== mode) chmodSync(path, wanted);
		return undefined;
	} catch (error) {
		// A read-only or foreign-owned file simply keeps its mode; the write itself still happens and reports its own error.
		return (error as Error).message;
	}
}

/** The error text of one read-back of the stored approval (undefined = readable); mode bits alone cannot tell whether this process is the owner. */
function approvalReadFailure(path: string): string | undefined {
	const result = readRegularFileDetailedSync(path);
	if (result.ok) return undefined;
	if (result.reason === "error") return (result.error as Error).message;
	if (result.reason === "not-regular") return result.detail;
	return result.reason;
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
			const temporaryCount = request.members.filter((m) => m.temporary === true).length;
			const verdict = evaluateHire(team, config, request.members.length, { temporaryCount });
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
