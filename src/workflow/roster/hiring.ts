import { randomBytes } from "node:crypto";
import { withStateLock } from "../../project/lock.js";
import { writeMemberPersona } from "../../prompts/roles.js";
import {
	isEmptyTeam,
	reconcileApproval,
	saveApproval,
	type HireApplicant,
	type HireRequest,
	type HireRequestMember,
} from "../../team/approval.js";
import { applyHire, authorize, locate } from "../../team/authz.js";
import {
	checkDepartments,
	departmentAncestors,
	departmentBy,
	departmentDepth,
	departmentLabel,
	departmentOf,
	directReportsOf,
	type PermanentDirectSpan,
	permanentDirectSpan,
} from "../../team/department.js";
import { evaluateHire } from "../../team/hire.js";
import { cloneTeam, hireMembers, saveTeam, validateHireMembers } from "../../team/team.js";
import { isStaffRole, type Member, type Team } from "../../team/types.js";
import { clearDepartmentHandover } from "../handover.js";
import {
	extractCloneKnowledge,
	parseSessionJsonlEntries,
	writeCloneSeedSessionFile,
	type CloneSeedMeta,
} from "../clone-seed.js";
import { messageFrom, type HireInput, type HireResult, type RuntimeHost } from "../runtime-types.js";

/** Retained members whose binding is changed by the new manager during hire intake; async rebind happens after publishHireResult returns synchronously. */
const pendingHireRebinds = new WeakMap<HireResult, string[]>();

export interface HiringHooks {
	teamBindingMap(team: Team): Map<string, string>;
	changedBindingNames(
		departments: readonly string[],
		beforeBindings: ReadonlyMap<string, string>,
		exclude?: readonly string[],
	): string[];
	refreshSubordinateBindings(names: readonly string[]): Promise<void>;
}

export async function hireForHost(
	host: RuntimeHost,
	hooks: HiringHooks,
	inputs: HireInput[],
	applicant?: HireApplicant,
	options?: { notifyDirectSpan?: boolean; nonBlockingApproval?: boolean; suppressDirectSpanCheck?: boolean },
): Promise<HireResult> {
	let staged: HireResult | HireRequest;
	try {
		staged = withStateLock(host.paths, () => stageHire(host, hooks, inputs, applicant));
	} catch (error) {
		return { ok: false, status: "error", message: (error as Error).message, members: [] };
	}
	if ("ok" in staged) return publishHireResult(host, hooks, staged, applicant, options);
	host.onChange();
	const pendingResult: HireResult = {
		ok: false,
		status: "pending",
		requestId: staged.id,
		message: `Hire request submitted, waiting for user approval (request ID ${staged.id}). Saved at ${host.paths.approval}; reopen the approval box with /steward status; the result comes back to your session once the user decides.`,
		members: [],
	};
	if (options?.nonBlockingApproval) {
		void reviewHireApprovalForHost(host, hooks, staged.id, options)
			.then((decided) => {
				if (decided && applicant) {
					void host.replyToManager(applicant, decided.message);
				}
			})
			.catch(() => {});
		return pendingResult;
	}
	return (await reviewHireApprovalForHost(host, hooks, staged.id, options)) ?? pendingResult;
}

function resolveCloneSource(host: RuntimeHost, rawCloneFrom: string | undefined, applicant?: HireApplicant): string | undefined {
	const raw = rawCloneFrom?.trim();
	if (!raw) return undefined;
	const lower = raw.toLowerCase();
	if (!applicant) {
		if (lower === "boss" || lower === "self" || lower === "me") return "boss";
		const source = locate(host.team, raw);
		if (!source) {
			throw new Error(`Clone source "${raw}" does not exist or is not on the roster (cloneFrom must be "boss" or an active member)`);
		}
		return source.name;
	}
	if (lower === "self" || lower === "me" || raw === applicant.name) {
		const selfMember = host.team.members[applicant.name];
		if (!selfMember) throw new Error(`Clone source "${applicant.name}" does not exist or has left`);
		return selfMember.name;
	}
	if (lower === "boss") {
		throw new Error("Rejected: a manager can only clone itself or active members of its own/direct sub-departments, not boss");
	}
	const source = locate(host.team, raw);
	if (!source) {
		throw new Error(`Clone source "${raw}" does not exist or is not on the roster`);
	}
	const applicantDept = departmentOf(applicant);
	const sourceDept = departmentOf(source);
	const inScope = Boolean(
		sourceDept &&
		(sourceDept === applicantDept ||
			departmentAncestors(host.team, sourceDept).some((anc) => anc.name === applicantDept)),
	);
	if (!inScope) {
		throw new Error(`Rejected: a manager can only clone itself or active members of its own/direct sub-departments (${source.codename} is not under "${applicantDept}")`);
	}
	return source.name;
}

function stageHire(
	host: RuntimeHost,
	hooks: HiringHooks,
	inputs: HireInput[],
	applicant?: HireApplicant,
): HireResult | HireRequest {
	if (host.stopped) return { ok: false, status: "error", message: "steward is closed", members: [] };
	host.reload();
	if (inputs.length === 0) return { ok: false, status: "error", message: "hire needs at least one member", members: [] };
	const existing = host.pendingHireBlock();
	if (existing) return { ok: false, status: "error", message: existing, members: [] };

	let pending: HireRequestMember[];
	try {
		pending = inputs.map((input) => {
			const cloneFrom = resolveCloneSource(host, input.cloneFrom, applicant);
			const cloneFocus = input.cloneFocus?.trim() ? input.cloneFocus.trim().slice(0, 300) : undefined;
			const parentDepartment = input.parentDepartment?.trim() || undefined;
			return {
				...input,
				role: input.role ?? ("worker" as const),
				department: (input.department ?? "").trim(),
				...(parentDepartment ? { parentDepartment } : { parentDepartment: undefined }),
				...(cloneFrom ? { cloneFrom } : { cloneFrom: undefined }),
				...(cloneFocus ? { cloneFocus } : { cloneFocus: undefined }),
				...(input.temporary === true ? { temporary: true } : { temporary: undefined }),
				...(typeof input.departmentTemporary === "boolean" ? { departmentTemporary: input.departmentTemporary } : { departmentTemporary: undefined }),
			};
		});
		validateHireMembers(host.team, host.paths, pending);
	} catch (error) {
		return { ok: false, status: "error", message: (error as Error).message, members: [] };
	}

	const permission = applicant && managedHireBlock(host, applicant, pending);
	if (permission) return { ok: false, status: "error", message: permission, members: [] };

	const guard = checkDepartments(host.team, pending, { maxDepth: host.config.maxDepartmentDepth });
	if (!guard.ok) return { ok: false, status: "error", message: guard.reason, members: [] };

	const temporaryCount = pending.filter((p) => p.temporary === true).length;
	const verdict = evaluateHire(host.team, host.config, pending.length, { temporaryCount });
	if (!verdict.allowed) return { ok: false, status: "error", message: `hire refused: ${verdict.reason}`, members: [] };

	if (!verdict.needsApproval) {
		host.lastApproval = {
			kind: "hire",
			member: pending.map((p) => p.name).join(", "),
			batch: pending.map((p) => p.name),
			requestedAt: Date.now(),
			outcome: "auto-approved",
			detail: verdict.reason,
		};
		return admit(host, hooks, pending, verdict.reason);
	}

	return raiseRequest(host, pending, verdict.reason, applicant);
}

export async function reviewHireApprovalForHost(
	host: RuntimeHost,
	hooks: HiringHooks,
	requestId?: string,
	options?: { notifyDirectSpan?: boolean },
): Promise<HireResult | undefined> {
	const request = pendingApprovalForHost(host);
	const prompt = host.options.requestHireApproval;
	if (!request || (requestId && request.id !== requestId) || !prompt || host.approvalDialog || host.closing || host.stopped) {
		return undefined;
	}
	const dialog = new AbortController();
	host.approvalDialog = dialog;
	try {
		const decision = await prompt(request, dialog.signal);
		if (decision === undefined || dialog.signal.aborted || host.closing) return undefined;
		if (decision) return await approveHireForHost(host, hooks, request.id, options);
		const rejected = rejectHireForHost(host, "user rejected", request.id);
		return { ...rejected, ok: false, status: rejected.ok ? "rejected" : "error", requestId: request.id, members: [] };
	} finally {
		host.approvalDialog = undefined;
	}
}

function managedHireBlock(host: RuntimeHost, applicant: HireApplicant, members: HireRequestMember[]): string | undefined {
	const member = host.team.members[applicant.name];
	if (!member || member.name === "boss" || (member.generation ?? 1) !== applicant.generation) {
		return "Rejected: the original applicant has left or changed identity";
	}
	const applicantDept = departmentOf(applicant);
	const verdict = authorize(host.team, { from: member.name, action: "hire", department: applicantDept });
	if (!verdict.ok) return verdict.reason ?? "Rejected: the original applicant has no hiring permission";
	for (const entry of members) {
		const targetDept = (entry.department ?? "").trim();
		const parentDept = (entry.parentDepartment ?? "").trim();
		if (targetDept === applicantDept) {
			if (parentDept) {
				return `Rejected: direct hiring in department "${applicantDept}" cannot specify parentDepartment`;
			}
			if (!isStaffRole(entry.role)) {
				return "Rejected: an incumbent manager can only hire worker, reviewer or explorer for its own department";
			}
			continue;
		}
		if (!targetDept) {
			return `Rejected: an incumbent manager can only hire for its own department "${applicantDept}" or direct sub-departments`;
		}
		const existingSub = departmentBy(host.team, targetDept);
		if (existingSub) {
			if ((existingSub.parent ?? "") !== applicantDept) {
				return `Rejected: an incumbent manager can only hire for its own department "${applicantDept}" or direct sub-departments ("${targetDept}" is not your direct sub-department)`;
			}
			if (parentDept && parentDept !== applicantDept) {
				return `Rejected: direct sub-department "${targetDept}" must have "${applicantDept}" as its parent`;
			}
			if (!isStaffRole(entry.role) && entry.role !== "manager") {
				return "Rejected: sub-departments can only hire manager, worker, reviewer or explorer";
			}
			continue;
		}
		if (parentDept !== applicantDept) {
			return `Rejected: a sub-department "${targetDept}" created by an incumbent manager must hang under its own department "${applicantDept}"`;
		}
		if (!isStaffRole(entry.role) && entry.role !== "manager") {
			return "Rejected: sub-departments can only hire manager, worker, reviewer or explorer";
		}
	}
	return undefined;
}

function raiseRequest(host: RuntimeHost, members: HireRequestMember[], reason: string, applicant?: HireApplicant): HireRequest {
	const request: HireRequest = {
		version: 1,
		id: `hire-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`,
		kind: "hire",
		status: "pending",
		requestedAt: Date.now(),
		reason,
		first: isEmptyTeam(Object.keys(host.team.members).length),
		members,
		...(applicant ? { applicant } : {}),
	};
	saveApproval(host.paths, request);
	host.approval = request;
	return request;
}

export function pendingApprovalForHost(host: RuntimeHost): HireRequest | undefined {
	host.approval = reconcileApproval(host.paths, host.config);
	return host.approval?.status === "pending" ? host.approval : undefined;
}

export async function approveHireForHost(
	host: RuntimeHost,
	hooks: HiringHooks,
	requestId?: string,
	options?: { notifyDirectSpan?: boolean },
): Promise<HireResult> {
	let result: HireResult;
	let applicant: HireApplicant | undefined;
	try {
		result = withStateLock(host.paths, () => {
			host.reload();
			const request = pendingApprovalForHost(host);
			if (!request || (requestId && request.id !== requestId)) {
				return { ok: false, status: "error", message: "This hire request is no longer pending; use /steward status to check the latest state.", members: [] };
			}
			applicant = request.applicant;
			const permission = request.applicant && managedHireBlock(host, request.applicant, request.members);
			if (permission) return rejectRequest(host, request, permission);
			const temporaryCount = request.members.filter((m) => m.temporary === true).length;
			const recheck = evaluateHire(host.team, host.config, request.members.length, { temporaryCount });
			if (!recheck.allowed) return rejectRequest(host, request, recheck.reason);
			return admit(host, hooks, request.members, recheck.reason, { ...request, reason: recheck.reason });
		});
	} catch (error) {
		return { ok: false, status: "error", message: (error as Error).message, members: [] };
	}
	return publishHireResult(host, hooks, result, applicant, options);
}

export function rejectHireForHost(
	host: RuntimeHost,
	note = "user rejected",
	requestId?: string,
): { ok: boolean; message: string } {
	let result: { ok: boolean; message: string };
	try {
		result = withStateLock(host.paths, () => {
			const request = pendingApprovalForHost(host);
			if (!request || (requestId && request.id !== requestId)) {
				return { ok: false, message: "This hire request is no longer pending; use /steward status to check the latest state." };
			}
			rejectRequest(host, request, note, "user");
			return { ok: true, message: `Rejected ${request.id}: ${note}. No members from this batch were added.` };
		});
	} catch (error) {
		return { ok: false, message: (error as Error).message };
	}
	host.onChange();
	return result;
}

function rejectRequest(
	host: RuntimeHost,
	request: HireRequest,
	note: string,
	decidedBy: "user" | "recheck" = "recheck",
): HireResult {
	const rejected: HireRequest = { ...request, status: "rejected", decidedAt: Date.now(), decidedBy, note };
	saveApproval(host.paths, rejected);
	host.approval = rejected;
	return { ok: false, status: "rejected", requestId: request.id, message: `Request ${request.id} was not approved: ${note}`, members: [] };
}

function admit(
	host: RuntimeHost,
	hooks: HiringHooks,
	pending: HireRequestMember[],
	detail: string,
	request?: HireRequest,
): HireResult {
	// Not a bare `structuredClone`: staging the batch on a deep copy must keep every name-keyed table null-prototype, or a prototype-key
	// member name reads as an inherited function and the validator rejects a whole batch as "member already exists".
	const team = cloneTeam(host.team);
	const beforeBindings = hooks.teamBindingMap(team);
	const existingDepartmentNames = new Set(team.departments.map((dept) => dept.name.trim()));
	const dissolvedDepartmentNames = new Set(
		Object.keys(team.dissolvedDep ?? {})
			.map((name) => name.trim())
			.filter((name) => name.length > 0),
	);
	const warnings: string[] = [];
	let added: Member[];
	try {
		added = applyHire(team, host.paths, pending, hireMembers, { maxDepth: host.config.maxDepartmentDepth, warnings });
	} catch (error) {
		const reason = (error as Error).message;
		return request ? rejectRequest(host, request, reason) : { ok: false, status: "error", message: reason, members: [] };
	}
	// A vacant seat left unseated (manager-role member without an explicit appointment) is reported, not filled silently.
	for (const warning of warnings) host.onWarning(warning);
	if (request) for (const member of added) member.hireRequestId = request.id;
	try {
		saveTeam(host.paths, team, { requireCurrent: true });
	} catch (error) {
		return { ok: false, status: "error", message: (error as Error).message, members: [] };
	}
	host.team = team;
	// A department rebuilt by this hire (reviveDepartment cleared its dissolve marker) must not inherit the old department's
	// handover inbox: `dept create` already clears it, and hire must behave the same so old messages never reach the new manager.
	const rebuiltDepartments = team.departments
		.map((dept) => dept.name.trim())
		.filter((name) => name.length > 0 && !existingDepartmentNames.has(name));
	if (rebuiltDepartments.length > 0) {
		const recalledDepartments = new Set(
			(team.recalls ?? [])
				.map((entry) => (entry.member.department ?? "").trim())
				.filter((name) => name.length > 0),
		);
		for (const department of rebuiltDepartments) {
			// Clear when the name was dissolved, or when no live recall still points at it (an unreachable leftover inbox).
			if (!dissolvedDepartmentNames.has(department) && recalledDepartments.has(department)) continue;
			try {
				clearDepartmentHandover(host.paths, department);
			} catch (error) {
				host.onWarning(`failed to clear old handover inbox of rebuilt department "${department}": ${(error as Error).message}`);
			}
		}
	}
	const rebindNames = hooks.changedBindingNames(
		team.departments.map((dept) => dept.name),
		beforeBindings,
		added.map((member) => member.name),
	);
	const hired = added.map(({ name }) => team.members[name]!);
	if (request) {
		const approved: HireRequest = { ...request, status: "approved", decidedAt: Date.now(), decidedBy: "user" };
		saveApproval(host.paths, approved);
		host.approval = approved;
		const batch = hired.map((member) => member.name);
		host.lastApproval = { kind: "hire", member: batch.join(", "), batch, requestedAt: request.requestedAt, outcome: "approved", detail };
	}
	const personas = new Map(pending.map((p) => [p.name, p.persona?.trim()]));
	const pendingByName = new Map(pending.map((p) => [p.name, p]));
	const notes: string[] = [];
	for (const member of hired) {
		const persona = personas.get(member.name);
		if (persona) {
			// The roster/approval are already committed: an unwritable persona file (e.g. agents directory degraded per ensureDirs semantics)
			// must degrade to the built-in role prompt with a warning instead of throwing out of the lock and leaving the member unwired.
			try {
				writeMemberPersona(host.paths, member.name, persona);
			} catch (error) {
				const note = `[persona warning] Failed to write persona for ${member.codename}(${member.name}); degraded to the built-in role prompt: ${(error as Error).message}`;
				host.onWarning(note);
				notes.push(note);
			}
		}
		const reqItem = pendingByName.get(member.name);
		if (reqItem?.cloneFrom) {
			const note = seedClonedMemberSession(host, team, member, reqItem.cloneFrom, reqItem.cloneFocus);
			if (note) notes.push(note);
		}
	}
	const who = hired.map((m) => `${m.codename}(${m.name})`).join(", ");
	// The model-facing receipt (hire's message) must be English: `departmentLabel` defaults to zh, so "en" is passed explicitly.
	const deptLabels = [...new Set(pending.map((p) => departmentLabel({ department: p.department ?? "" }, "en")))];
	const targetSummary = deptLabels.join(" / ");
	const noteSuffix = notes.length > 0 ? `\n${notes.join("\n")}` : "";
	const result: HireResult = {
		ok: true,
		status: "admitted",
		requestId: request?.id,
		message: `hired ${hired.length}: ${who} → ${targetSummary} (${detail})${noteSuffix}`,
		members: hired,
	};
	if (rebindNames.length > 0) pendingHireRebinds.set(result, rebindNames);
	return result;
}

function seedClonedMemberSession(
	host: RuntimeHost,
	team: Team,
	member: Member,
	cloneFrom: string,
	cloneFocus?: string,
): string | undefined {
	let sourceEntries: readonly unknown[];
	let parentSession: string | undefined;
	let meta: CloneSeedMeta;
	let sourceLabel: string;

	if (cloneFrom === "boss") {
		sourceEntries = host.options.getBossSessionEntries?.() ?? [];
		parentSession = host.options.getBossSessionFile?.();
		sourceLabel = "boss";
		meta = {
			sourceName: "boss",
			sourceCodename: "boss",
			sourceRole: "boss",
			targetName: member.name,
			targetCodename: member.codename,
			targetRole: member.role,
			...(cloneFocus ? { cloneFocus } : {}),
		};
	} else {
		const sourceMember = team.members[cloneFrom];
		if (!sourceMember) {
			return `[clone hint] Clone source ${cloneFrom} of ${member.codename}(${member.name}) has left; created as a fresh blank session.`;
		}
		sourceEntries = parseSessionJsonlEntries(sourceMember.sessionFile);
		parentSession = sourceMember.sessionFile;
		sourceLabel = `${sourceMember.codename}(${sourceMember.name})`;
		meta = {
			sourceName: sourceMember.name,
			sourceCodename: sourceMember.codename,
			sourceRole: sourceMember.role,
			targetName: member.name,
			targetCodename: member.codename,
			targetRole: member.role,
			...(cloneFocus ? { cloneFocus } : {}),
		};
	}

	try {
		const knowledge = extractCloneKnowledge(sourceEntries, meta, {
			inlineTokenLimit: host.config.cloneInlineTokenLimit,
		});
		if (knowledge.empty) {
			return `[clone hint] ${member.codename}(${member.name}): source ${sourceLabel} has no inherit-able read-only research yet; created as a fresh session.`;
		}
		writeCloneSeedSessionFile(member.sessionFile, host.cwd, parentSession, knowledge, meta);
		const summaryParts: string[] = [];
		if (knowledge.readCount > 0) summaryParts.push(`${knowledge.readCount} read-only record(s)`);
		if (knowledge.conclusionCount > 0) summaryParts.push(`${knowledge.conclusionCount} recent conclusion(s)`);
		if (summaryParts.length === 0) summaryParts.push("inherited knowledge");
		if (knowledge.needsCompaction) {
			return `[clone inherit] ${member.codename}(${member.name}) distilled knowledge from ${sourceLabel} (${summaryParts.join(" + ")}, ~${knowledge.estimatedTokens} tokens > 50k; compressed by its own model via Pi on first start).`;
		}
		return `[clone inherit] ${member.codename}(${member.name}) inherited knowledge from ${sourceLabel} (${summaryParts.join(" + ")}, ~${knowledge.estimatedTokens} tokens).`;
	} catch (error) {
		return `[clone warning] Failed to write cloned knowledge for ${member.codename}(${member.name}); degraded to a blank session: ${(error as Error).message}`;
	}
}

function publishHireResult(
	host: RuntimeHost,
	hooks: HiringHooks,
	result: HireResult,
	applicant?: HireApplicant,
	options?: { notifyDirectSpan?: boolean; suppressDirectSpanCheck?: boolean },
): HireResult {
	for (const member of result.members) {
		host.wire(member);
		host.tracker.markAlive(member.name);
	}
	const rebindNames = pendingHireRebinds.get(result) ?? [];
	pendingHireRebinds.delete(result);
	// Intake must return synchronously: write the retained members' static bindings into the pool first, then reconnect sessions in the background.
	for (const name of rebindNames) {
		const member = host.team.members[name];
		if (member) host.wire(member);
	}
	if (rebindNames.length > 0) void hooks.refreshSubordinateBindings(rebindNames);
	if (result.members.length > 0) {
		const actor = applicant?.name ?? "boss";
		const actorLabel = actor === "boss" ? "boss" : host.codenameOf(actor);
		host.emitViz({
			kind: "roster_event",
			action: "hired",
			names: result.members.map((m) => m.name),
			actor,
			actorLabel,
			details: result.members.map((m) => ({ name: m.name, codename: m.codename, role: m.role, department: m.department })),
		});
		if (actor !== "boss") host.markBossExternalStateChange();
		host.broadcastMemberContexts(false);
		if (result.ok && result.status === "admitted" && !options?.suppressDirectSpanCheck) {
			const hiredUnpooledPermanent = result.members.some((m) => !m.temporary && !m.pool);
			if (hiredUnpooledPermanent) {
				const message = applyDirectSpanCheck(host, actor, result.message, options);
				if (message !== result.message) {
					result = { ...result, message };
				}
			}
		}
	}
	if (result.ok && result.status === "admitted" && result.members.length > 0) host.reconcileDependentTasks();
	host.onChange();
	return result;
}

/**
 * Evaluate the caller's post-hire permanent direct span (excluding temporary members/pools and counting each standing
 * direct pool at 50% of its live permanent members, rounded up, min 1), appending at most one `[org suggestion]` line
 * and optionally pushing `[span reminder]`.
 */
export function applyDirectSpanCheck(
	host: RuntimeHost,
	actor: string,
	message: string,
	options?: { notifyDirectSpan?: boolean },
): string {
	const maxDepth = host.config.maxDepartmentDepth;
	const remindThreshold = host.config.directSpanRemindThreshold;
	if (remindThreshold <= 0) return message;
	const actorMember = actor === "boss" ? undefined : host.team.members[actor];
	const scopeDept = actor === "boss" ? "" : actorMember ? departmentOf(actorMember) : "";
	if (actor !== "boss" && (!scopeDept || departmentDepth(host.team, scopeDept) >= maxDepth)) return message;
	if (actor === "boss" && maxDepth < 1) return message;
	const span = permanentDirectSpan(host.team, scopeDept, directReportsOf(host.team, actor));
	if (span.spanCount < remindThreshold || (span.ungrouped.length === 0 && span.oversizedDirectPools.length === 0)) {
		return message;
	}

	const poolNote =
		span.poolSpanUnits > 0
			? `; includes ${span.poolSpanUnits} from ${span.standingPoolsCount} direct pool(s) [${span.poolMemberCount} members at 50%]`
			: "";
	const oversizedList = span.oversizedDirectPools
		.map((p) => `${p.name}(${p.role}×${p.memberCount}→${p.spanUnits})`)
		.join(", ");

	let updated = message;
	if (span.ungrouped.length > 0) {
		if (actor === "boss") {
			updated = `${message}\n[org suggestion] You now have ${span.spanCount} direct members (≥${remindThreshold}${poolNote}); Before dispatch, group idle staff via dept({ action: "create", name, manager, members }) (for coordinated streams) or pool({ action: "create", ... }) (for homogeneous queues), or hire directly via hire({ departments / pools }).`;
		} else {
			updated = `${message}\n[org suggestion] You now have ${span.spanCount} direct reports (≥${remindThreshold}${poolNote}); Before dispatch, group idle staff within "${scopeDept}" into sub-departments via dept({ action: "create", name, manager, members }) or homogeneous queues via pool({ action: "create", ... }) to reduce your span of control.`;
		}
	} else if (actor === "boss") {
		updated = `${message}\n[org suggestion] You now have ${span.spanCount} direct span units (≥${remindThreshold}; standing direct pools count at 50%: ${oversizedList}). Direct pools still leave coordination with you; before dispatch, consider organizing coupled streams into departments with a manager via dept({ action: "create", ... }) or hire({ departments }).`;
	} else {
		updated = `${message}\n[org suggestion] You now have ${span.spanCount} direct span units in "${scopeDept}" (≥${remindThreshold}; standing direct pools count at 50%: ${oversizedList}). Direct pools still leave coordination with you; before dispatch, consider organizing coupled streams into sub-departments with a manager via dept({ action: "create", ... }) or hire({ departments }).`;
	}
	if (options?.notifyDirectSpan !== false) {
		notifyDirectSpanOverflow(host, actor, span, maxDepth, remindThreshold);
	}
	return updated;
}

/**
 * When some lead (boss or a manager not yet at the hierarchy limit) reaches the configured threshold of direct subordinates after hire and still has ungrouped direct members or oversized standing direct pools,
 * deliver a span reminder to that model as the steward system.
 */
function notifyDirectSpanOverflow(
	host: RuntimeHost,
	actor: string,
	span: PermanentDirectSpan,
	maxDepth: number,
	remindThreshold: number,
): void {
	if (host.stopped || host.closing) return;
	if (span.ungrouped.length === 0 && span.oversizedDirectPools.length === 0) return;
	const thresholdLabel = remindThreshold >= 2 ? `more than ${remindThreshold - 1} member(s)` : "reached 1 member";
	const poolBreakdown = span.standingPools
		.map((p) => `${p.name}(${p.role}×${p.memberCount}→${p.spanUnits})`)
		.join(", ");
	const oversizedBreakdown = span.oversizedDirectPools
		.map((p) => `${p.name}(${p.role}×${p.memberCount}→${p.spanUnits})`)
		.join(", ");

	if (actor === "boss") {
		if (maxDepth < 1) return;
		const prompt =
			span.ungrouped.length > 0
				? `[span reminder] After this hire you have ${thresholdLabel} reporting directly to you (${span.spanCount} in total; ${span.ungrouped.length} ungrouped: ${span.ungrouped.map((m) => `${m.codename}(${m.name}, ${m.role})`).join(", ")}${span.poolSpanUnits > 0 ? `; ${span.poolSpanUnits} from direct pool(s) at 50%: ${poolBreakdown}` : ""}). ` +
					`Before dispatch, group idle staff by function into departments via dept({ action: "create" | "move", ... }) (for coordinated streams; never use code module names) or into homogeneous queues via pool({ action: "create" | "add", ... }). ` +
					`Route new work through managers or pools. Let in-flight tasks finish before moving their owners.`
				: `[span reminder] After this hire your direct span reached ${span.spanCount} (≥${remindThreshold}; standing direct pools count at 50%: ${oversizedBreakdown}). ` +
					`Direct pools reduce dispatch friction but still leave coordination with you; before dispatch, consider grouping coordinated streams into departments with a manager via dept({ action: "create" | "move", ... }) or hire({ departments }) (never use code module names). ` +
					`Let in-flight tasks finish before moving their owners.`;
		host.emitViz({
			kind: "message",
			from: "system",
			to: "boss",
			messageKind: "system",
			summary: `Direct span ${thresholdLabel} (${span.spanCount}); suggest department${span.ungrouped.length > 0 ? " or pool" : ""} grouping`,
		});
		host.deliverBossDirect(messageFrom("steward", prompt), true);
		return;
	}
	const actorMember = host.team.members[actor];
	const actorDept = actorMember ? departmentOf(actorMember) : "";
	if (!actorDept || departmentDepth(host.team, actorDept) >= maxDepth) return;
	if (host.stoppingMembers.has(actor) || host.pausedTarget(actor)) return;
	const prompt =
		span.ungrouped.length > 0
			? `[span reminder] After this hire you have ${thresholdLabel} reporting directly to you in "${actorDept}" (${span.spanCount} in total; ${span.ungrouped.length} ungrouped: ${span.ungrouped.map((m) => `${m.codename}(${m.name}, ${m.role})`).join(", ")}${span.poolSpanUnits > 0 ? `; ${span.poolSpanUnits} from direct pool(s) at 50%: ${poolBreakdown}` : ""}). ` +
				`Before dispatch, group idle staff by function into sub-departments via dept({ action: "create" | "move", ... }) (for coordinated streams) or into homogeneous queues via pool({ action: "create" | "add", ... }). ` +
				`Route new work through managers or pools. Let in-flight tasks finish before moving their owners.`
			: `[span reminder] After this hire your direct span in "${actorDept}" reached ${span.spanCount} (≥${remindThreshold}; standing direct pools count at 50%: ${oversizedBreakdown}). ` +
				`Direct pools reduce dispatch friction but still leave coordination with you; before dispatch, consider grouping coordinated streams into sub-departments with a manager via dept({ action: "create" | "move", ... }) or hire({ departments }). ` +
				`Let in-flight tasks finish before moving their owners.`;
	host.emitViz({
		kind: "message",
		from: "system",
		to: actor,
		messageKind: "system",
		department: actorDept,
		summary: `Direct span of "${actorDept}" ${thresholdLabel} (${span.spanCount}); suggest sub-department${span.ungrouped.length > 0 ? " or pool" : ""} grouping`,
	});
	void host.pool.insert(actor, messageFrom("steward", prompt), undefined, "steer").catch(() => {});
}
