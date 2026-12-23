/**
 * Read-only task & member-profile query views extracted from `TaskController`:
 * `getTaskText`, `getMemberProfilesText`, `resetMemberProfiles`, follow-up tracking trees,
 * and per-task profile metric aggregation.
 */

import { existsSync } from "node:fs";
import { pickLang } from "../../i18n/index.js";
import { sessionFile } from "../../project/paths.js";
import { checkBossDirectCommandGate, locate } from "../../team/authz.js";
import { actingSuperiorOfDepartment, actingSuperiorOfMember, departmentBy, departmentOf, isDescendantDepartment } from "../../team/department.js";
import type { Member, Role } from "../../team/types.js";
import { computeWorktreeContentFingerprint } from "../acceptance-runner.js";
import { resolveTaskGoal, REWORK_SECTION_MARKER, type DismissedFinding } from "../brief.js";
import { bossVisibleMembers } from "../inject.js";
import {
	aggregateDepartmentModules,
	formatMemberProfilesView,
	inspectMemberSessionContext,
	MemberProfilesStoreError,
	PROFILE_DIRECT_CHAIN_PREFIX,
	PROFILE_NOT_FOUND_PREFIX,
	profileStorageOf,
	readMemberProfiles,
	resetMemberProfiles,
	type ProfileSubject,
} from "../member-profile.js";
import { formatDuration, readTaskMetrics } from "../metrics.js";
import { clipText, formatNumberedNotes } from "../report.js";
import type { AssignedTaskRecord, RuntimeHost } from "../runtime-types.js";
import { safeStatusNote } from "../status.js";
import { formatDependencySummary } from "../task-deps.js";
import { readTaskHistoryAll, type TaskHistoryRecord } from "../task-history.js";
import { planCounts, renderPlanTreeLines, type TaskPlanSnapshot } from "../task-plan.js";
import { formatVerificationBlock } from "../verification.js";
import { readTaskVerification } from "../verification-store.js";
import { relOutputPath as projectRelativePath } from "../wf-snapshot.js";
import { isPoolTarget } from "./shared.js";

/** Fixed prefix returned by `getTaskText({ taskId })` when the task does not exist; `tools/boss/get-task.ts` relies on it to set `isError: true`. */
export const TASK_NOT_FOUND_PREFIX = "Task not found: ";
/** Fixed prefix returned by `getTaskText` when `tasks.json` is unreadable (corrupt/inaccessible); `tools/boss/get-task.ts` relies on it to set `isError: true`, preventing a corrupt ledger from masquerading as "no tasks". */
export const TASK_LEDGER_UNREADABLE_PREFIX = "Task ledger corrupted";

function liveAvailabilityOf(host: RuntimeHost, memberName: string): string {
	const live = host.tracker.get(memberName);
	if (!live) return "idle";
	if (live.state === "running") return "busy";
	if (live.state === "waiting") return "waiting";
	if (live.state === "stuck") return "stuck";
	if (live.state === "dead") return "dead";
	return "idle";
}

/** Aggregate cumulative execution duration and total tokens for `(taskId, target)` from `metrics.jsonl` with a phase-duration fallback. */
export function summarizeTaskProfileMetrics(
	host: RuntimeHost,
	taskId: string,
	target: string,
	fallbackDurationMs?: number,
): { durationMs?: number; tokens?: number } {
	let durationMs = 0;
	let tokens = 0;
	try {
		for (const row of readTaskMetrics(host.paths)) {
			if (row.taskId !== taskId || row.member !== target) continue;
			if (row.durationMs > 0) durationMs += row.durationMs;
			if (row.usage.total > 0) tokens += row.usage.total;
		}
	} catch {
		// Best-effort metrics lookup.
	}
	const resolvedDuration =
		durationMs > 0
			? durationMs
			: typeof fallbackDurationMs === "number" && Number.isFinite(fallbackDurationMs) && fallbackDurationMs > 0
				? fallbackDurationMs
				: undefined;
	return {
		...(resolvedDuration !== undefined ? { durationMs: resolvedDuration } : {}),
		...(tokens > 0 ? { tokens } : {}),
	};
}

/**
 * Render objective per-member profiles (familiar modules, completions, first-pass acceptance, rework counts, recent work).
 * - `includeAll: false` (default, Boss `get_task`): enforces direct-chain boundaries (direct reports + level-1 managers +
 *   vacant-dept staff) and attaches aggregated `dept modules` onto sitting managers without exposing subordinate names.
 * - `includeAll: true` (human CLI `/steward profile`): shows every on-duty member across all departments.
 */
export function getMemberProfilesTextForHost(
	host: RuntimeHost,
	options: { member?: string; module?: string; lang?: "en" | "zh"; includeAll?: boolean } = {},
): string {
	host.reload();
	const team = host.team;
	const storage = profileStorageOf(host.paths);
	const store = readMemberProfiles(storage.profilesPath, storage.historyPaths, { metricsPaths: storage.metricsPaths });
	const includeAll = options.includeAll === true;
	const lang = options.lang ?? "en";

	const visibleNames = new Set<string>();
	if (includeAll) {
		for (const m of Object.values(team.members)) {
			if (m.role !== "boss") visibleNames.add(m.name);
		}
	} else {
		for (const m of Object.values(team.members)) {
			if (m.role === "boss") continue;
			if (!checkBossDirectCommandGate(team, m.name, "create_task")) {
				visibleNames.add(m.name);
			}
		}
	}

	const toSubject = (member: Member): ProfileSubject => {
		const dept = departmentOf(member);
		let deptModules: ProfileSubject["deptModules"];
		if (member.role === "manager" && dept) {
			const subtreeMembers = Object.values(team.members)
				.filter((m) => {
					if (m.role === "boss") return false;
					const memberDept = departmentOf(m);
					return memberDept === dept || (Boolean(memberDept) && isDescendantDepartment(team, memberDept, dept));
				})
				.map((m) => ({ name: m.name, generation: m.generation ?? 1 }));
			const agg = aggregateDepartmentModules(store, subtreeMembers);
			if (Object.keys(agg).length > 0) deptModules = agg;
		}
		let sessionContext: ProfileSubject["sessionContext"];
		try {
			const sPath =
				host.pool.sessionOf(member.name) ??
				sessionFile(host.paths, member.name, member.generation ?? 1, member.sessionFile);
			sessionContext = inspectMemberSessionContext(sPath);
		} catch {
			sessionContext = undefined;
		}
		return {
			name: member.name,
			codename: member.codename,
			role: member.role,
			...(dept ? { department: dept } : {}),
			generation: member.generation ?? 1,
			...(member.temporary ? { temporary: true } : {}),
			liveStatus: liveAvailabilityOf(host, member.name),
			...(sessionContext ? { sessionContext } : {}),
			...(deptModules ? { deptModules } : {}),
		};
	};

	const memberQuery = options.member?.trim();
	if (memberQuery) {
		const target = locate(team, memberQuery);
		if (!target || target.role === "boss") {
			return `${PROFILE_NOT_FOUND_PREFIX}${memberQuery}`;
		}
		if (!includeAll && !visibleNames.has(target.name)) {
			const dept = target.department ? departmentBy(team, target.department) : undefined;
			const mgr = dept?.manager ? team.members[dept.manager] : undefined;
			const mgrLabel = mgr ? `${mgr.codename}(${mgr.name})` : "their department manager";
			return `${PROFILE_DIRECT_CHAIN_PREFIX}${target.codename}(${target.name}) sits inside department "${target.department}" under sitting manager ${mgrLabel}. Inspect the manager's profile (their dept modules summarizes department familiarity) or delegate through them.`;
		}
		return formatMemberProfilesView([toSubject(target)], store, {
			moduleFilter: options.module,
			detailed: true,
			lang,
		});
	}

	const subjects = Object.values(team.members)
		.filter((m) => m.role !== "boss" && visibleNames.has(m.name))
		.sort((a, b) => {
			// Managers first, then by department and name for deterministic scanning.
			const roleRank = (r: Role) => (r === "manager" ? 0 : r === "worker" ? 1 : r === "reviewer" ? 2 : 3);
			return (
				roleRank(a.role) - roleRank(b.role) ||
				(a.department ?? "").localeCompare(b.department ?? "") ||
				a.name.localeCompare(b.name)
			);
		})
		.map(toSubject);

	return formatMemberProfilesView(subjects, store, {
		moduleFilter: options.module,
		detailed: false,
		lang,
	});
}

/** Reset/clear stored objective profiles (human CLI only; never touches `task-history.jsonl` or cost metrics). */
export function resetMemberProfilesForHost(
	host: RuntimeHost,
	target: "all" | string,
): { ok: boolean; target: string; clearedCount: number; message: string } {
	host.reload();
	const clean = target.trim();
	if (!clean) {
		return { ok: false, target: "", clearedCount: 0, message: 'Specify a member name/codename or "all".' };
	}
	const storage = profileStorageOf(host.paths);
	const isAll = clean.toLowerCase() === "all";
	const matched = isAll ? undefined : locate(host.team, clean);
	const resolvedName = isAll ? "all" : matched && matched.role !== "boss" ? matched.name : clean;
	try {
		const { clearedCount } = resetMemberProfiles(storage, resolvedName);
		if (isAll) {
			return {
				ok: true,
				target: "all",
				clearedCount,
				message: `Cleared ${clearedCount} member profile(s) (task-history.jsonl and cost metrics preserved).`,
			};
		}
		return {
			ok: true,
			target: resolvedName,
			clearedCount,
			message:
				clearedCount > 0
					? `Cleared profile for ${matched ? `${matched.codename}(${resolvedName})` : resolvedName} (task-history.jsonl preserved).`
					: `Profile for ${matched ? `${matched.codename}(${resolvedName})` : resolvedName} is now empty (0 prior entries cleared).`,
		};
	} catch (error) {
		if (!(error instanceof MemberProfilesStoreError)) throw error;
		return {
			ok: false,
			target: resolvedName,
			clearedCount: 0,
			message: `Cannot reset member profiles (${error.reason === "unsupported-version" ? "unsupported store version" : "corrupt store"}): ${error.message}. The existing member-profiles.json was left untouched; repair or remove it manually, then retry.`,
		};
	}
}

export function formatFollowUpTrackingBlock(
	host: RuntimeHost,
	sourceTaskId: string,
	dismissedFindings?: readonly DismissedFinding[],
): string {
	const lines: string[] = [];
	const openIds = new Set<string>();
	for (const rec of host.assignedTasks.values()) {
		if (rec.followUpOf !== sourceTaskId) continue;
		openIds.add(rec.taskId);
		const refLabel = rec.findingRef ? `${rec.findingRef} ` : "";
		const owner = rec.target === "boss" ? "boss" : host.codenameOf(rec.target);
		let badge = rec.waitingDependency ? (rec.dependencyBlock ? "blocked (dependency)" : "waiting_dependency") : rec.state;
		if (rec.state === "pending_review") {
			if (rec.reviewVerdict?.status === "accepted") badge = "pending_review · Review passed";
			else if (rec.reviewVerdict?.status === "changes_required") badge = "pending_review · Changes Required";
			else if (rec.reviewVerdict?.status === "gaps_found") badge = "pending_review · Gaps Found";
		}
		const titlePart = rec.title ? ` (${rec.title})` : "";
		lines.push(`- ${refLabel}-> ${rec.taskId} (${owner})${titlePart} · ${badge}`);
	}
	try {
		for (const h of readTaskHistoryAll(host.paths)) {
			if (h.followUpOf !== sourceTaskId || openIds.has(h.taskId)) continue;
			const refLabel = h.findingRef ? `${h.findingRef} ` : "";
			const titlePart = h.title ? ` (${h.title})` : "";
			const statusParts: string[] = [h.outcome];
			if (h.outcome === "done") statusParts.push("verified ✓");
			if (h.mergedAt) statusParts.push("merged");
			lines.push(`- ${refLabel}-> ${h.taskId} (${h.targetLabel})${titlePart} · ${statusParts.join(" · ")}`);
		}
	} catch {
		// Best-effort history scan.
	}
	for (const d of dismissedFindings ?? []) {
		lines.push(`- ${d.ref} -> dismissed — ${d.reason}`);
	}
	return lines.length > 0 ? `\n\n[FOLLOW-UP TRACKING]\n${lines.join("\n")}` : "";
}

function formatMemberLiveActivity(
	st: {
		state: string;
		lastEventAt: number;
		runStartedAt?: number;
		activityPhase?: string;
		lastOperation?: string;
		currentTool?: string;
		currentToolName?: string;
		retry?: { attempt: number; maxAttempts: number; nextRetryAt: number; reason?: string };
		compactingSince?: number;
	} | undefined,
	now: number,
): { phaseLabel: string; badge: string; detailLine: string } | undefined {
	if (!st || (st.state !== "running" && st.state !== "stuck")) return undefined;
	const phaseLabel = st.retry
		? `retrying ${st.retry.attempt}/${st.retry.maxAttempts}`
		: st.compactingSince
			? "compacting"
			: (st.activityPhase ?? (st.currentTool || st.currentToolName ? "working" : "running"));
	const elapsedPart =
		st.runStartedAt && st.runStartedAt > 0
			? ` · ${formatDuration(Math.max(0, now - st.runStartedAt))}`
			: "";
	const badge = ` (${phaseLabel}${elapsedPart})`;
	const detailParts: string[] = [];
	if (st.retry) {
		const reason = st.retry.reason ?? "API retry";
		const remMs = Math.max(0, st.retry.nextRetryAt - now);
		detailParts.push(remMs > 0 ? `retry: ${reason} · next retry: ${formatDuration(remMs)}` : `retry: ${reason}`);
	} else if (st.currentTool) {
		detailParts.push(`tool: ${st.currentTool}`);
	} else if (st.currentToolName) {
		detailParts.push(`tool: ${st.currentToolName}`);
	} else if (st.lastOperation) {
		detailParts.push(`last op: ${st.lastOperation}`);
	}
	const activityAge = formatDuration(Math.max(0, now - st.lastEventAt));
	detailParts.push(`last activity: ${activityAge} ago`);
	return { phaseLabel, badge, detailLine: detailParts.join(" · ") };
}

export function getTaskTextForHost(
	host: RuntimeHost,
	assignedTasksOf: (target: string) => AssignedTaskRecord[],
	options: {
		taskId?: string;
		section?: "all" | "plan" | "assigned" | "ready" | "decisions" | "profiles";
		member?: string;
		module?: string;
		lang?: "en" | "zh";
		/** Tier-2 overview mode: fold plain `available` members already summarized in `[ORG]` and suppress empty `[ASSIGNED TASKS]`. */
		compactOverview?: boolean;
		/** Workflow IDs already represented in `[WORKFLOWS]`; their step tasks are omitted from `[ASSIGNED TASKS]` to prevent duplication. */
		excludeWorkflowIds?: ReadonlySet<string>;
	} = {},
): string {
	host.reload();
	const cleanId = options.taskId?.trim();
	if (!cleanId && (options.section === "profiles" || options.member?.trim() || options.module?.trim())) {
		return getMemberProfilesTextForHost(host, {
			member: options.member,
			module: options.module,
			lang: "en",
			includeAll: false,
		});
	}
	// Unreadable ≠ empty ledger: answer with a recognizable read error first, instead of "task not found" over an empty/stale in-memory snapshot.
	const ledgerFault = host.taskStore.readFault;
	if (ledgerFault) {
		// The underlying ledger's error wording may still be Chinese: restate the reason after the English prefix uniformly, and the entry marks isError based on it.
		return ledgerFault.message.startsWith(TASK_LEDGER_UNREADABLE_PREFIX)
			? ledgerFault.message
			: `${TASK_LEDGER_UNREADABLE_PREFIX}: ${ledgerFault.message}`;
	}
	const now = Date.now();
	const formatInlinePlan = (plan: TaskPlanSnapshot | undefined): string => {
		if (!plan || plan.steps.length === 0) return "";
		const counts = planCounts(plan);
		const cur = counts.current ? ` · ${counts.current}` : "";
		return ` [plan ${counts.done}/${counts.total}${cur}]`;
	};
	if (cleanId) {
		if (cleanId.toLowerCase() === "goal") {
			const bossActive = assignedTasksOf("boss").find((r) => r.state === "active") ?? assignedTasksOf("boss")[0];
			const goal = bossActive ? resolveTaskGoal(bossActive) : host.planState.task;
			return goal?.trim() ? `[GOAL]\n${goal.trim()}` : "No task goal has been set.";
		}
		const rec = host.assignedTasks.get(cleanId);
		if (rec) {
			const wt = rec.worktreeBranch ? `\nworktree: ${rec.worktreeBranch}` : "";
			const deliverablePath = projectRelativePath(rec.deliverablePath, host.paths.projectRoot);
			const deliverableLine = deliverablePath
				? `\nDeliverable: v${rec.deliverableVersion ?? 1} (${deliverablePath})`
				: "";
			const titleLine = rec.title ? `\nTitle: ${rec.title}` : "";
			const parentLine = rec.parentTaskId ? `\nParent task: ${rec.parentTaskId}` : "";
			const reviewOfLine = rec.reviewOf
				? `\nReview of: ${rec.reviewOf}${rec.reviewOfVersion ? ` (v${rec.reviewOfVersion})` : ""}`
				: "";
			const followUpOfLine = rec.followUpOf
				? `\nFollow-up of: ${rec.followUpOf}${rec.findingRef ? ` (${rec.findingRef})` : ""}`
				: "";
			const depsLine = rec.dependsOn?.length
				? `\nDepends on: ${formatDependencySummary(rec.dependsOn)}${rec.waitingDependency ? (rec.dependencyBlock ? ` (BLOCKED: ${rec.dependencyBlock.reason})` : " (waiting)") : " (satisfied)"}`
				: "";
			const statusLabel = rec.waitingDependency
				? rec.dependencyBlock
					? "blocked (dependency)"
					: "waiting_dependency"
				: rec.state;
			const activeReviewers = [...host.assignedTasks.values()].filter(
				(r) => r.reviewOf === rec.taskId && (r.state === "active" || r.state === "queued") && r.reportedDone !== true,
			);
			const reviewStatusLine = activeReviewers.length > 0
				? `\nReview status: reviewing (${activeReviewers.map((r) => `${r.target} · ${r.taskId}`).join(", ")})`
				: rec.reviewVerdict && (!rec.reviewVerdict.forVersion || !rec.deliverableVersion || rec.reviewVerdict.forVersion === rec.deliverableVersion)
					? `\nReview verdict: ${rec.reviewVerdict.status} by ${rec.reviewVerdict.reviewerLabel}(${rec.reviewVerdict.reviewer})${rec.reviewVerdict.forVersion ? ` on v${rec.reviewVerdict.forVersion}` : ""}${rec.reviewVerdict.summary ? ` — ${rec.reviewVerdict.summary}` : ""}${rec.reviewVerdict.reportPath ? ` (${rec.reviewVerdict.reportPath})` : ""}`
					: "";
			const timelineParts: string[] = [];
			const effectiveStartedAt = rec.startedAt ?? rec.run?.started?.at;
			if (effectiveStartedAt) timelineParts.push(`started ${formatDuration(Math.max(0, now - effectiveStartedAt))} ago`);
			if ((rec.reworkCount ?? 0) >= 1 && rec.roundStartedAt) {
				timelineParts.push(`rework #${rec.reworkCount} round ${formatDuration(Math.max(0, now - rec.roundStartedAt))}`);
			}
			if ((rec.state === "active" || rec.state === "queued") && rec.lastProgressAt) {
				timelineParts.push(`last progress ${formatDuration(Math.max(0, now - rec.lastProgressAt))} ago`);
			}
			if (rec.deliveredAt) timelineParts.push(`delivered ${formatDuration(Math.max(0, now - rec.deliveredAt))} ago`);
			if (rec.reviewStartedAt) {
				if (rec.reviewFinishedAt && rec.reviewFinishedAt >= rec.reviewStartedAt) {
					timelineParts.push(`reviewed in ${formatDuration(Math.max(0, rec.reviewFinishedAt - rec.reviewStartedAt))}`);
				} else {
					timelineParts.push(`review ${formatDuration(Math.max(0, now - rec.reviewStartedAt))}`);
				}
			}
			const timelineLine = timelineParts.length > 0 ? `\nTimeline: ${timelineParts.join(" · ")}` : "";
			const liveStatus =
				rec.target !== "boss" && !isPoolTarget(rec.target) && (rec.state === "active" || rec.state === "queued")
					? formatMemberLiveActivity(host.tracker.get(rec.target), now)
					: undefined;
			const liveLine = liveStatus ? `\nLive: ${liveStatus.phaseLabel} · ${liveStatus.detailLine}` : "";
			const planBlock = rec.plan && rec.plan.steps.length > 0
				? (() => {
						const counts = planCounts(rec.plan);
						const age = formatDuration(Math.max(0, now - rec.plan.updatedAt));
						return `\n\n[PLAN ${counts.done}/${counts.total} · updated ${age} ago]\n${renderPlanTreeLines(rec.plan).join("\n")}`;
					})()
				: "";
			const reworkBlock = rec.lastReworkText ? `\n\n[${REWORK_SECTION_MARKER}]\n${rec.lastReworkText}` : "";
			const taskNotesBlock = rec.notes && rec.notes.length > 0
				? `\n\n[TASK NOTES]\n${formatNumberedNotes(rec.notes)}`
				: "";
			const verLedger = readTaskVerification(host.paths, rec.taskId);
			const verWt = host.worktreeOf(rec.taskId);
			const verBlockText =
				verLedger.entries.length > 0
					? formatVerificationBlock({
							entries: verLedger.entries,
							liveFingerprint:
								verWt && existsSync(verWt.path)
									? computeWorktreeContentFingerprint(verWt.path)
									: undefined,
							now,
						})
					: "";
			const verificationBlock = verBlockText ? `\n\n${verBlockText}` : "";
			const trackingBlock = formatFollowUpTrackingBlock(host, rec.taskId, rec.dismissedFindings);
			const last = rec.lastReportText ? `\n\n[LAST REPORT]\n${rec.lastReportText}` : "";
			const ownerLabel = rec.target === "boss" ? "boss" : host.codenameOf(rec.target);
			return `[TASK ${rec.taskId}]${titleLine}\nStatus: ${statusLabel}\nOwner: ${ownerLabel}\nAssigner: ${rec.assignerLabel}${parentLine}${reviewOfLine}${followUpOfLine}${depsLine}${reviewStatusLine}${timelineLine}${liveLine}${wt}${deliverableLine}\nReport: ${rec.reportPath}\n\n${rec.text}${reworkBlock}${taskNotesBlock}${planBlock}${verificationBlock}${trackingBlock}${last}`;
		}
		const pending = host.pending.get(cleanId);
		if (pending) {
			return `[TASK ${cleanId}]\nStatus: active\nOwner: ${host.codenameOf(pending.target)}\nAssigner: ${pending.sender}\n\n${pending.text}`;
		}
		let histMatch: TaskHistoryRecord | undefined;
		try {
			const allHistory = readTaskHistoryAll(host.paths);
			histMatch = allHistory.find((h) => h.taskId === cleanId);
		} catch {
			histMatch = undefined;
		}
		if (histMatch) {
			const hTitle = histMatch.title ? `\nTitle: ${histMatch.title}` : "";
			const hParent = histMatch.parentTaskId ? `\nParent task: ${histMatch.parentTaskId}` : "";
			const hReviewOf = histMatch.reviewOf ? `\nReview of: ${histMatch.reviewOf}` : "";
			const hFollowUp = histMatch.followUpOf
				? `\nFollow-up of: ${histMatch.followUpOf}${histMatch.findingRef ? ` (${histMatch.findingRef})` : ""}`
				: "";
			const hReport = histMatch.deliverablePath ?? histMatch.reportPath;
			const hReportPath = projectRelativePath(hReport, host.paths.projectRoot);
			const hReportLine = hReportPath ? `\nReport: ${hReportPath}` : "";
			const hSummary = histMatch.summary ? `\n\n[SUMMARY]\n${histMatch.summary}` : "";
			const hTracking = formatFollowUpTrackingBlock(host, histMatch.taskId, histMatch.dismissedFindings);
			return `[TASK ${histMatch.taskId}]${hTitle}\nStatus: closed (${histMatch.outcome}${histMatch.mergedAt ? ", merged" : ""})\nOwner: ${histMatch.targetLabel}\nAssigner: ${histMatch.assignerLabel}${hParent}${hReviewOf}${hFollowUp}${hReportLine}${hSummary}${hTracking}`;
		}
		return `${TASK_NOT_FOUND_PREFIX}${cleanId}`;
	}

	if (options.section === "ready") {
		const ready = host.formatReadyQueue("boss");
		if (ready === undefined) {
			return `${TASK_LEDGER_UNREADABLE_PREFIX}: unable to read tasks.json`;
		}
		return ready;
	}
	if (options.section === "decisions") {
		const decisions = host.formatDecisionsQueue("boss");
		if (decisions === undefined) {
			return `${TASK_LEDGER_UNREADABLE_PREFIX}: unable to read tasks.json`;
		}
		return decisions;
	}

	const allRecords = [...host.assignedTasks.values()];
	const bossRecords = allRecords.filter((rec) => rec.target === "boss");
	const visibleBossMemberNames = new Set(bossVisibleMembers(host.team).allVisible.map((m) => m.name));
	const bossActingMembers = Object.values(host.team.members).filter(
		(m) => m.role !== "boss" && !visibleBossMemberNames.has(m.name) && actingSuperiorOfMember(host.team, m) === "boss",
	);
	for (const m of bossActingMembers) visibleBossMemberNames.add(m.name);
	const isBossActingOnTask = (rec: AssignedTaskRecord): boolean => {
		const assignerDept = rec.assignerDepartment?.trim();
		if (assignerDept && actingSuperiorOfDepartment(host.team, assignerDept) === "boss") return true;
		const targetDept = host.team.members[rec.target]?.department?.trim();
		if (targetDept && actingSuperiorOfDepartment(host.team, targetDept) === "boss") return true;
		return false;
	};
	// The boss overview shows only the tickets and states of members visible at two levels (plus tickets dispatched by boss himself or delegated to boss because a level is vacant); third-level execution details stay transparent;
	// an explicit query by taskId (the branch above) is unrestricted, so boss can review and merge any worktree.
	const memberRecords = allRecords.filter(
		(rec) => rec.target !== "boss" && (visibleBossMemberNames.has(rec.target) || rec.assigner === "boss" || isBossActingOnTask(rec)),
	);
	const visiblePlanRecords = allRecords.filter(
		(rec) => rec.target === "boss" || visibleBossMemberNames.has(rec.target) || rec.assigner === "boss" || isBossActingOnTask(rec),
	);
	const rawGoal = host.planState.task?.trim();
	const section = options.section ?? "assigned";
	const parts: string[] = [];

	if (section === "assigned" && options.section === undefined && bossRecords.length === 0 && rawGoal) {
		parts.push(`[GOAL]\n${rawGoal}`);
	}

	if (section === "all" || section === "plan") {
		const lang = options.lang;
		const goalHeader = pickLang(lang, { en: "[GOAL]", zh: "[目标]" });
		const activePlansTitle = pickLang(lang, { en: "[ACTIVE PLANS", zh: "[活跃计划" });
		const activePlansHeader = (count?: number): string => `${activePlansTitle}${count === undefined ? "" : ` ${count}`}]`;
		const emptyPlan = pickLang(lang, { en: "No active plans registered.", zh: "当前没有活跃的执行计划。" });
		const withPlan = visiblePlanRecords.filter((rec) => rec.plan && rec.plan.steps.length > 0);
		if (withPlan.length === 0) {
			if (rawGoal && bossRecords.length === 0) {
				parts.push(`${goalHeader}\n${rawGoal}\n\n${activePlansHeader()}\n${emptyPlan}`);
			} else {
				parts.push(`${activePlansHeader()}\n${emptyPlan}`);
			}
		} else {
			const planBlocks = [activePlansHeader(withPlan.length)];
			for (const rec of withPlan) {
				const ownerLabel = rec.target === "boss" ? "boss" : `${host.codenameOf(rec.target)}(${rec.target})`;
				const age = formatDuration(Math.max(0, now - rec.plan!.updatedAt));
				const goal = resolveTaskGoal(rec).replace(/\s+/g, " ").trim();
				const shortGoal = clipText(goal, 80);
				const updatedPart = pickLang(lang, {
					en: `(updated ${age} ago)`,
					zh: `（更新于 ${age} 前）`,
				});
				planBlocks.push(`- ${ownerLabel} · ${rec.taskId} ${updatedPart} · ${shortGoal}`);
				for (const line of renderPlanTreeLines(rec.plan!, { indent: "  ", lang })) {
					planBlocks.push(line);
				}
			}
			parts.push(planBlocks.join("\n"));
		}
	}

	if (section === "all" || section === "assigned") {
		if (bossRecords.length > 0) {
			const bossLines = [`[BOSS TASKS ${bossRecords.length}]`];
			for (const rec of bossRecords) {
				const summary = rec.title ? rec.title : clipText(resolveTaskGoal(rec).replace(/\s+/g, " ").trim(), 140);
				bossLines.push(`- ${rec.taskId} [${rec.state}]${formatInlinePlan(rec.plan)} · ${summary}`);
			}
			parts.push(bossLines.join("\n"));
		}
		const members = [...bossVisibleMembers(host.team).allVisible, ...bossActingMembers];
		if (members.length > 0) {
			const byStatus = new Map(host.tracker.all().map((s) => [s.name, s]));
			const pendingByMember = new Map<string, string[]>();
			const planByMember = new Map<string, TaskPlanSnapshot>();
			// Allocation map (same predicate as `[ORG]` / `[Capacity]`): tracks whether a member is currently
			// occupied by an open non-waiting task, independent of whether the rack subprocess has reported `running` yet.
			const allocatedTaskByMember = new Map<string, string>();
			for (const rec of memberRecords) {
				if (rec.state === "pending_review") {
					const list = pendingByMember.get(rec.target) ?? [];
					list.push(rec.taskId);
					pendingByMember.set(rec.target, list);
				} else if (rec.state === "active" && rec.plan && !planByMember.has(rec.target)) {
					planByMember.set(rec.target, rec.plan);
				}
				if (
					rec.target !== "boss" &&
					rec.waitingDependency !== true &&
					rec.waitingPool !== true &&
					rec.reportedDone !== true &&
					(rec.state === "active" || rec.state === "queued")
				) {
					if (!allocatedTaskByMember.has(rec.target) || rec.state === "active") {
						allocatedTaskByMember.set(rec.target, rec.taskId);
					}
				}
			}
			for (const [taskId, pendingJob] of host.pending) {
				const existing = host.assignedTasks.get(taskId);
				if (existing && (existing.reportedDone === true || existing.state === "pending_review")) continue;
				if (pendingJob.target && pendingJob.target !== "boss" && !allocatedTaskByMember.has(pendingJob.target)) {
					allocatedTaskByMember.set(pendingJob.target, taskId);
				}
			}
			const statusLines = ["[TEAM STATUS]"];
			let omittedAvailable = 0;
			for (const member of [...members].sort((a, b) => a.name.localeCompare(b.name))) {
				const st = byStatus.get(member.name);
				const trackerState = st?.state ?? "idle";
				const allocatedTaskId = allocatedTaskByMember.get(member.name);
				const live = formatMemberLiveActivity(st, now);
				const liveBadge = live ? live.badge : "";
				// Separate Allocation (`assigned` vs `available`) from Execution (`starting`, `running (...)`, `stuck (...)`, etc.)
				// so freshly dispatched members never read `idle` during rack cold-start while `[ORG]` and `[ASSIGNED TASKS]` show them active.
				let statusSegment: string;
				if (allocatedTaskId) {
					const execPart =
						trackerState === "idle"
							? "starting"
							: `${trackerState}${liveBadge}`;
					statusSegment = `assigned · ${execPart}`;
				} else if (trackerState === "running" || trackerState === "stuck") {
					statusSegment = `assigned · ${trackerState}${liveBadge}`;
				} else if (trackerState === "idle") {
					statusSegment = "available";
				} else {
					statusSegment = trackerState;
				}
				const dept = member.pool ? `pool:${member.pool}` : member.department?.trim() || "direct";
				const displayTaskId = st?.taskId ?? allocatedTaskId;
				const job = displayTaskId ? ` · ${displayTaskId}` : "";
				const activePlan = planByMember.get(member.name);
				const planPart = activePlan
					? (() => {
							const c = planCounts(activePlan);
							return ` · plan ${c.done}/${c.total}${c.current ? `(${c.current})` : ""}`;
						})()
					: st?.planTotal
						? ` · plan ${st.planDone ?? 0}/${st.planTotal}`
						: "";
				const reviews = pendingByMember.get(member.name) ?? [];
				const reviewPart = reviews.length > 0 ? ` · pending_review: ${reviews.join(", ")}` : "";
				const note = st ? safeStatusNote(st.note) : undefined;
				const notePart = note && !(trackerState === "idle" && !allocatedTaskId && note === "last task failed") ? ` · ${note}` : "";
				const paused = host.pausedTarget(member.name);
				const isPlainAvailable =
					statusSegment === "available" && !displayTaskId && reviews.length === 0 && !notePart && !paused && !live;
				if (options.compactOverview && isPlainAvailable) {
					omittedAvailable += 1;
					continue;
				}
				const pauseTag = paused ? " · paused" : "";
				statusLines.push(
					`- ${host.codenameOf(member.name)}(${member.role}) · ${dept} · ${statusSegment}${pauseTag}${job}${planPart}${reviewPart}${notePart}`,
				);
				if (live) {
					statusLines.push(`  ${live.detailLine}`);
				}
			}
			if (statusLines.length > 1) {
				if (omittedAvailable > 0) {
					statusLines.push(
						`  (+${omittedAvailable} available — see [ORG] or get_wf({ section: "profiles" }))`,
					);
				}
				parts.push(statusLines.join("\n"));
			}
		}
		const visibleMemberRecords =
			options.excludeWorkflowIds && options.excludeWorkflowIds.size > 0
				? memberRecords.filter((rec) => !rec.workflowId || !options.excludeWorkflowIds!.has(rec.workflowId))
				: memberRecords;
		if (visibleMemberRecords.length === 0) {
			if (!options.compactOverview && !(options.excludeWorkflowIds && options.excludeWorkflowIds.size > 0)) {
				parts.push("[ASSIGNED TASKS]\nNo unclosed member tasks.");
			}
		} else {
			const lines = [`[ASSIGNED TASKS ${visibleMemberRecords.length}]`];
			const waitingLines: string[] = [];
			for (const rec of visibleMemberRecords) {
				const wt = rec.worktreeBranch ? ` worktree=${rec.worktreeBranch}` : "";
				const parentTag = rec.parentTaskId ? ` parent=${rec.parentTaskId}` : "";
				const summary = rec.title ? rec.title : clipText(resolveTaskGoal(rec).replace(/\s+/g, " ").trim(), 140);
				const stateTag = rec.waitingDependency
					? rec.dependencyBlock
						? "blocked:dep"
						: "waiting:dep"
					: rec.state;
				lines.push(`- ${rec.taskId} [${stateTag}] ${host.codenameOf(rec.target)} ← ${rec.assignerLabel}${parentTag}${wt}${formatInlinePlan(rec.plan)} · ${summary}`);
				if (rec.waitingDependency && !rec.dependencyBlock && rec.dependsOn?.length) {
					waitingLines.push(`  ${rec.taskId} → ${formatDependencySummary(rec.dependsOn)}`);
				}
			}
			parts.push(lines.join("\n"));
			if (waitingLines.length > 0) {
				parts.push(`[WAITING DEPENDENCY]\n${waitingLines.join("\n")}`);
			}
		}
		if (section === "assigned" && options.section === undefined && allRecords.some((r) => r.plan?.steps.length)) {
			parts.push('Team-wide plan tree: get_wf({ section: "plan" })');
		}
	}
	return parts.join("\n\n");
}
