/**
 * High-level `create_task` orchestration for `StewardRuntime`:
 * - validates linkage combinations (`reviewOf`, `followUpOf`, `independent`, `dependsOn`, `readOnly`, `isolate`, `writeScope`)
 * - resolves homogeneous `MemberPool` claims and waiting-queue fallbacks
 * - builds clean-room `independent` explorer context, `reviewOf` verification headers, and `followUpOf` excerpts
 * - normalizes isolated write-task `.pi/steward/` reference file pointers to main-repo absolute paths
 */

import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { parseContextModeStrict } from "../../rack/rack-protocol.js";
import { locate } from "../../team/authz.js";
import { actingSuperiorOfDepartment, departmentOf, resolveDepartmentManagerTarget } from "../../team/department.js";
import { resolvePoolInScope, stripPoolPrefix } from "../../team/pool.js";
import { computeWorktreeContentFingerprint } from "../acceptance-runner.js";
import {
	enqueueWaitingPoolTaskForHost,
	isPoolMemberIdle,
	pickBestIdlePoolMember,
	resolveDefaultWorkerPoolContextMode,
	resolvePinnedPoolMember,
	type PoolSchedulerHooks,
} from "./pool-scheduler.js";
import { formatVerificationBlock } from "../verification.js";
import { readTaskVerification } from "../verification-store.js";
import {
	extractFollowUpReportExcerpt,
	formatTaskBrief,
	hasWriteScopeEntries,
	makeStoredBrief,
	normalizeFindingRef,
	normalizeTaskTitle,
	resolveTaskContract,
	resolveTaskGoal,
	type TaskBrief,
} from "../brief.js";
import { clipText, redactCommandSecrets } from "../report.js";
import { hasVisibleText, type RuntimeHost, type TalkResult } from "../runtime-types.js";
import { readTaskHistoryAll } from "../task-history.js";
import { redactTaskBriefText, redactTaskText } from "../task-store.js";
import { isDepartmentWorktree } from "../worktree.js";
import type { DispatchInsertOptions } from "./dispatch.js";

export interface CreateTaskWorkflowMeta {
	taskId?: string;
	worktreeId?: string;
	workflowId: string;
	workflowNodeId: string;
	workflowNodeKind: "work" | "eval";
	ownerDepartment?: string;
	requireVerdict?: boolean;
	excludeTargets?: string[];
	/** Optional visualization-only sender override (e.g. workflow gate `system` forwarding to a downstream step). */
	vizSource?: { from: string; fromLabel: string; summaryPrefix?: string };
}

export interface CreateTaskHooks {
	getTeam(): RuntimeHost["team"];
	isPaused(): boolean;
	reload(): unknown;
	reloadAssignedTasks(force?: boolean): void;
	codenameOf(name: string): string;
	flushPendingBossMetrics(finishedAt?: number): unknown;
	poolSchedulerHooks(): PoolSchedulerHooks;
	insert(target: string, text: string, opts?: DispatchInsertOptions): Promise<TalkResult>;
	finishTask(
		actor: string,
		taskId: string,
		options?: { outcome?: "done" | "cancelled"; actorGeneration?: number },
	): Promise<{ ok: boolean }>;
	clearAutoReleasePending(target: string): void;
	armBossTailAlertWake(): void;
}

export async function createTaskForHost(
	host: RuntimeHost,
	hooks: CreateTaskHooks,
	target: string,
	text: string,
	options: {
		assigner?: string;
		source?: "user";
		brief?: TaskBrief;
		actorGeneration?: number;
		workflowMeta?: CreateTaskWorkflowMeta;
	} = {},
): Promise<TalkResult> {
	const { assigner, source, brief, actorGeneration, workflowMeta } = options;
	const reviewOfId = brief?.reviewOf?.trim() || undefined;
	const followUpOfId = brief?.followUpOf?.trim() || undefined;
	const findingRef = normalizeFindingRef(brief?.findingRef);
	const closeSource = brief?.closeSource === true;
	const independent = brief?.independent === true;
	const dependsOn = brief?.dependsOn;
	// // Check emptiness on the original body first (unless `reviewOf` or `independent` auto-derives a default goal), then compose the contract:
	// // `formatTaskBrief()` already produces non-empty text as soon as one contract field exists, so zero-width characters are checked via `hasVisibleText`.
	if (!reviewOfId && !independent && !hasVisibleText(text)) throw new Error("task text cannot be empty");
	if (reviewOfId && followUpOfId) {
		throw new Error("create_wf cannot combine reviewOf with followUpOf; pick one linkage.");
	}
	if (independent && (reviewOfId || followUpOfId)) {
		throw new Error("create_wf cannot combine independent: true with reviewOf or followUpOf — independent acceptance runs clean-room without inheriting prior review verdicts or fix suggestions.");
	}
	if (findingRef && !followUpOfId) {
		throw new Error("create_wf findingRef requires followUpOf.");
	}
	if (closeSource && !followUpOfId) {
		throw new Error("create_wf closeSource: true requires followUpOf.");
	}
	if (reviewOfId && dependsOn && dependsOn.length > 0) {
		throw new Error("create_wf cannot combine reviewOf with dependsOn — pass reviewOf once the subject is in pending_review, or use dependsOn with condition \"delivered\" on a readOnly review task.");
	}
	if (brief?.readOnly && brief?.isolate) {
		throw new Error("create_wf cannot set both readOnly: true and isolate: true (a read-only analysis task gets no isolated worktree; pick one).");
	}
	if (brief?.readOnly && hasWriteScopeEntries(brief.writeScope)) {
		throw new Error("create_wf cannot set both readOnly: true and writeScope (a read-only task cannot edit repository files; omit writeScope or drop readOnly).");
	}
	const checkedContextMode = parseContextModeStrict(brief?.contextMode);
	if (!checkedContextMode.ok) {
		throw new Error(checkedContextMode.message);
	}
	let effectiveBrief: TaskBrief | undefined;
	if (brief) {
		effectiveBrief = { ...brief };
		delete effectiveBrief.contextMode;
		if (checkedContextMode.mode) effectiveBrief.contextMode = checkedContextMode.mode;
	}
	hooks.reload();
	hooks.reloadAssignedTasks();
	const teamSnap = hooks.getTeam();
	const assignerMember = assigner && assigner !== "boss" ? teamSnap.members[assigner] : undefined;
	const callerScopeDept =
		workflowMeta?.ownerDepartment !== undefined
			? workflowMeta.ownerDepartment
			: assignerMember
				? departmentOf(assignerMember)
				: "";
	const matchedPool = resolvePoolInScope(teamSnap, target, callerScopeDept);
	const deptTarget = resolveDepartmentManagerTarget(teamSnap, target);
	const locatedMember = locate(teamSnap, target);
	// Member ids/codenames and pool names share one target namespace. New hires and pools are mutually exclusive, but a roster
	// written before that rule (or edited by hand) can hold both: a bare target must fail closed instead of silently letting
	// the pool shadow the same-named member.
	if (matchedPool && locatedMember && !stripPoolPrefix(target).explicitPrefix) {
		throw new Error(
			`Refused: target "${target}" matches both member ${locatedMember.codename}(${locatedMember.name}) and pool "${matchedPool.name}"; use "pool:${matchedPool.name}" to target the pool or rename one of them.`,
		);
	}
	let resolved = locatedMember?.name ?? target;
	if (!matchedPool && deptTarget) {
		if (
			!deptTarget.explicitPrefix &&
			locatedMember &&
			(!deptTarget.ok || deptTarget.manager.name !== locatedMember.name)
		) {
			throw new Error(
				`Refused: target "${target}" matches both member ${locatedMember.codename}(${locatedMember.name}) and department "${deptTarget.department}"; use "${locatedMember.name}" for the member or "dept:${deptTarget.department}" to route to the department's manager.`,
			);
		}
		if (!deptTarget.ok) {
			throw new Error(deptTarget.reason);
		}
		resolved = deptTarget.manager.name;
	}
	let claimedFromPool: string | undefined;
	if (matchedPool) {
		if (hooks.isPaused()) {
			throw new Error("The team is paused; call resume (or /steward resume) before dispatching tasks.");
		}
		if (matchedPool.members.length === 0) {
			throw new Error(`Refused: pool "${matchedPool.name}" has no members; add or hire members first.`);
		}
		if (independent && matchedPool.role !== "explorer") {
			throw new Error(
				`Refused: independent: true requires an explorer member or explorer pool (got pool "${matchedPool.name}", role=${matchedPool.role}).`,
			);
		}
	}
	if (resolved === "boss") hooks.flushPendingBossMetrics();

	let effectiveText = text;
	let reviewOfVersion: number | undefined;
	if (independent) {
		if (resolved === "boss") {
			throw new Error("create_wf cannot set independent: true when creating a boss root task.");
		}
		if (brief?.isolate) {
			throw new Error("create_wf with independent: true is always read-only and cannot set isolate: true.");
		}
		if (hasWriteScopeEntries(brief?.writeScope)) {
			throw new Error("create_wf with independent: true is always read-only and cannot set writeScope.");
		}
		if (brief?.contextMode === "continue") {
			throw new Error(
				'create_wf cannot combine independent: true with contextMode: "continue" — independent acceptance runs clean-room and must reset the explorer session context.',
			);
		}
		hooks.reload();
		hooks.reloadAssignedTasks();
		if (!matchedPool) {
			const targetMember = hooks.getTeam().members[resolved];
			if (!targetMember) {
				const known = Object.keys(hooks.getTeam().members).join(", ") || "(none)";
				throw new Error(`unknown member "${resolved}"; team: ${known}`);
			}
			if (targetMember.role !== "explorer") {
				throw new Error(
					`Refused: independent: true is restricted to explorer members (got ${targetMember.codename}(${targetMember.name}), role=${targetMember.role}); hire or target an explorer.`,
				);
			}
		}
		// Walk up to the anchor requirement task (using explicit parentTaskId or the dispatcher's single active/queued parent)
		// so only the original unbiased requirement, acceptance criteria, and constraints are inherited — never worker deliverables or review verdicts.
		// - Boss (`assigner === "boss"`): climbs all the way to the root requirement task.
		// - Manager (`assigner !== "boss"`): stops at the manager's own delegated department contract (`target === assignerId`)
		//   by stepping via `parentTaskId` first so department-scoped blind acceptance on `dept-*` branches is not judged against
		//   sibling departments' requirements from Boss's global root.
		// Each hop resolves live assigned tasks first and the full task history second, so a historical parent or a live child whose
		// recorded anchor already closed is traced to the real anchor instead of being mislabeled as the anchor itself.
		const assignerId = assigner ?? "boss";
		const isManagerAssigner = assignerId !== "boss";
		const explicitParent = brief?.parentTaskId?.trim() || undefined;
		let historyById: Map<string, ReturnType<typeof readTaskHistoryAll>[number]> | undefined;
		const lookupLineageNode = (id: string) => {
			const live = host.assignedTasks.get(id);
			if (live) {
				const liveGoal = resolveTaskGoal(live).replace(/\s+/g, " ");
				const liveContract = resolveTaskContract(live);
				const rawBounds = liveContract.boundaries;
				const liveBounds = Array.isArray(rawBounds)
					? rawBounds.map((b) => String(b).trim()).filter(Boolean).join(" | ")
					: typeof rawBounds === "string"
						? rawBounds.trim()
						: "";
				return {
					taskId: live.taskId,
					target: live.target,
					title: live.title,
					goal: liveGoal,
					context: liveContract.context?.trim() ?? "",
					verify: liveContract.verify?.trim() ?? "",
					boundaries: liveBounds,
					parentTaskId: live.parentTaskId,
					rootTaskId: live.rootTaskId,
				};
			}
			historyById ??= new Map(readTaskHistoryAll(host.paths).map((h) => [h.taskId, h]));
			const hist = historyById.get(id);
			if (!hist) return undefined;
			const histContract = hist.contract ? resolveTaskContract(hist) : undefined;
			const rawHistBounds = histContract?.boundaries;
			const histBounds = Array.isArray(rawHistBounds)
				? rawHistBounds.map((b) => String(b).trim()).filter(Boolean).join(" | ")
				: typeof rawHistBounds === "string"
					? rawHistBounds.trim()
					: "";
			return {
				taskId: hist.taskId,
				target: hist.target,
				title: hist.title,
				goal: (resolveTaskGoal(hist) || (hist.title ?? "").trim()).replace(/\s+/g, " "),
				context: histContract?.context?.trim() ?? "",
				verify: histContract?.verify?.trim() ?? "",
				boundaries: histBounds,
				parentTaskId: hist.parentTaskId,
				rootTaskId: hist.rootTaskId,
			};
		};
		let startParentId = explicitParent;
		if (!startParentId && !explicitParent) {
			const ownCandidates = [...host.assignedTasks.values()].filter(
				(rec) => rec.target === assignerId && (rec.state === "active" || rec.state === "queued"),
			);
			const activeCandidates = ownCandidates.filter((rec) => rec.state === "active");
			const pool = activeCandidates.length > 0 ? activeCandidates : ownCandidates;
			const only = pool[0];
			if (pool.length === 1 && only) startParentId = only.taskId;
		}
		let anchorNode = startParentId ? lookupLineageNode(startParentId) : undefined;
		let unresolvedAnchorId: string | undefined = startParentId && !anchorNode ? startParentId : undefined;
		const seenIds = new Set<string>();
		while (anchorNode && !seenIds.has(anchorNode.taskId)) {
			// Manager blind acceptance anchors at the manager's own delegated department contract rather than climbing past it to Boss's global root.
			if (isManagerAssigner && anchorNode.target === assignerId) break;
			seenIds.add(anchorNode.taskId);
			const nextRootId =
				anchorNode.rootTaskId && anchorNode.rootTaskId !== anchorNode.taskId ? anchorNode.rootTaskId : undefined;
			// Managers step via `parentTaskId` first so a subordinate's task climbs to the manager's own contract instead of jumping straight over it to Boss's root.
			const nextId = isManagerAssigner ? (anchorNode.parentTaskId ?? nextRootId) : (nextRootId ?? anchorNode.parentTaskId);
			if (!nextId) break;
			const nextNode = lookupLineageNode(nextId);
			if (!nextNode || seenIds.has(nextId)) {
				// Never impersonate an intermediate/live child as the anchor; record the unresolved id so the header states the gap.
				unresolvedAnchorId = nextId;
				anchorNode = undefined;
				break;
			}
			anchorNode = nextNode;
		}
		const anchorKind = isManagerAssigner && anchorNode?.target === assignerId ? "parent" : "root";
		const unresolvedKind = isManagerAssigner ? "parent" : "root";
		const anchorLabel = anchorNode ? anchorNode.title || anchorNode.taskId : unresolvedAnchorId;
		if (!hasVisibleText(effectiveText)) {
			effectiveText = anchorLabel
				? `Independent fresh-eyes acceptance of ${anchorLabel}`
				: "Independent fresh-eyes acceptance";
		}
		const headerLines: string[] = ["[Independent acceptance mode — clean-room verification]"];
		if (anchorNode) {
			headerLines.push(
				anchorNode.goal
					? `Original requirement (${anchorKind} ${anchorNode.taskId}): ${clipText(anchorNode.goal, 1_200)}`
					: `Original requirement (${anchorKind} ${anchorNode.taskId}): (not recorded)`,
			);
			if (anchorNode.context) {
				headerLines.push(`${anchorKind === "parent" ? "Parent context" : "Root context"}: ${clipText(anchorNode.context, 400)}`);
			}
			if (anchorNode.verify) headerLines.push(`Acceptance criteria: ${clipText(anchorNode.verify, 400)}`);
			if (anchorNode.boundaries) headerLines.push(`Constraints: ${clipText(anchorNode.boundaries, 400)}`);
		} else if (unresolvedAnchorId) {
			headerLines.push(
				`Original requirement (${unresolvedKind} ${unresolvedAnchorId}): (unavailable — ${unresolvedKind} task not found in the open ledger or task history)`,
			);
		} else {
			headerLines.push(`Original requirement: (not recorded — no ${unresolvedKind} requirement task could be resolved)`);
		}
		headerLines.push(
			anchorNode
				? "Verify live code and behavior fresh from scratch against the requirement above; no prior review verdicts, fix suggestions, [BOARD], or [FACTS] are inherited."
				: `Verify live code and behavior fresh from scratch and report any missing ${unresolvedKind} requirement above explicitly; no prior review verdicts, fix suggestions, [BOARD], or [FACTS] are inherited.`,
		);
		const mergedContext = [headerLines.join("\n"), brief?.context?.trim() ?? ""].filter(Boolean).join("\n\n");
		effectiveBrief = {
			...effectiveBrief,
			title: effectiveBrief?.title ?? (anchorLabel ? normalizeTaskTitle(`Accept ${anchorLabel}`) : undefined),
			readOnly: true,
			independent: true,
			context: mergedContext,
		};
	}
	if (reviewOfId) {
		if (resolved === "boss") {
			throw new Error("create_wf cannot set reviewOf when creating a boss root task.");
		}
		if (brief?.isolate) {
			throw new Error("create_wf with reviewOf is always read-only and cannot set isolate: true.");
		}
		if (hasWriteScopeEntries(brief?.writeScope)) {
			throw new Error("create_wf with reviewOf is always read-only and cannot set writeScope.");
		}
		hooks.reload();
		hooks.reloadAssignedTasks();
		const subject = host.assignedTasks.get(reviewOfId);
		if (!subject) {
			throw new Error(`Refused: reviewOf task "${reviewOfId}" was not found among open tasks (it may already be closed or the taskId is invalid).`);
		}
		if (subject.target === "boss") {
			throw new Error(`Refused: cannot attach reviewOf to boss root task "${reviewOfId}".`);
		}
		if (subject.target === resolved) {
			throw new Error(`Refused: ${hooks.codenameOf(resolved)} cannot review their own task ${reviewOfId}.`);
		}
		if (subject.state !== "pending_review") {
			throw new Error(`Refused: task ${reviewOfId} (${subject.target}) is still ${subject.state} and has not submitted for acceptance yet — wait for deliver before dispatching a reviewOf task.`);
		}
		if (assigner && assigner !== "boss") {
			const mgr = hooks.getTeam().members[assigner];
			const mgrDept = (mgr?.department ?? "").trim();
			const subjectDept = (subject.assignerDepartment ?? "").trim();
			const inScope =
				subject.assigner === assigner ||
				(Boolean(mgrDept) && subjectDept === mgrDept) ||
				(Boolean(subjectDept) && actingSuperiorOfDepartment(hooks.getTeam(), subjectDept) === assigner);
			if (!inScope) {
				throw new Error(`Refused: reviewOf task "${reviewOfId}" is outside your management scope.`);
			}
		}
		reviewOfVersion = subject.deliverableVersion ?? 0;
		const subjectLabel = subject.title || subject.taskId;
		const authorCodename = hooks.codenameOf(subject.target);
		if (!hasVisibleText(effectiveText)) {
			effectiveText = `Independent review of ${subject.taskId} (${subjectLabel}) by ${authorCodename}${reviewOfVersion >= 1 ? ` (v${reviewOfVersion})` : ""}`;
		}
		const autoFiles: string[] = [];
		const addAutoFile = (p: string | undefined) => {
			if (!p) return;
			const trimmed = p.trim();
			if (!trimmed || autoFiles.includes(trimmed)) return;
			autoFiles.push(trimmed);
		};
		if (subject.deliverablePath && existsSync(subject.deliverablePath)) {
			addAutoFile(relative(host.cwd, subject.deliverablePath) || subject.deliverablePath);
		} else if (subject.reportPath && existsSync(subject.reportPath)) {
			addAutoFile(relative(host.cwd, subject.reportPath) || subject.reportPath);
		}
		for (const touched of (subject.deliverableTouchedFiles ?? []).slice(0, 12)) {
			addAutoFile(touched);
		}
		for (const extra of brief?.files ?? []) {
			addAutoFile(extra);
		}
		const wt = host.worktreeOf(subject.taskId);
		const isolatedSubjectWt = wt && !isDepartmentWorktree(wt) ? wt : undefined;
		const reviewWt = isolatedSubjectWt ?? host.homeWorktreeOf(subject.target);
		const contextParts: string[] = [
			`task=${subject.taskId}`,
			`author=${authorCodename}(${subject.target})`,
			...(reviewOfVersion >= 1 ? [`deliverable=v${reviewOfVersion}`] : []),
			...(reviewWt ? [`worktree=${relative(host.cwd, reviewWt.path) || reviewWt.path} (branch ${reviewWt.branch}, base ${reviewWt.base})`] : []),
			...(subject.deliverableDiffStat
				? [`diff=+${subject.deliverableDiffStat.added}/-${subject.deliverableDiffStat.deleted} (${subject.deliverableDiffStat.files} file(s))`]
				: []),
		];
		const reviewHeader = `[Review target] ${contextParts.join(" · ")}. Finish with deliver({ verdict: "pass" | "fail" }) and lead summary with your clear verdict.`;
		const wtVerifyDir = reviewWt && existsSync(reviewWt.path) ? reviewWt.path : host.cwd;
		const liveReviewFp = computeWorktreeContentFingerprint(wtVerifyDir);
		const cachedVerification = readTaskVerification(host.paths, subject.taskId);
		const validVerificationBlock =
			liveReviewFp && cachedVerification.entries.length > 0
				? formatVerificationBlock({
						entries: cachedVerification.entries,
						liveFingerprint: liveReviewFp,
						validOnly: true,
					})
				: "";
		const verificationContext = validVerificationBlock
			? `${validVerificationBlock}\n(Verified against the exact live worktree content fingerprint above; skip mechanically re-running identical checks unless checking edge cases — you may always re-run independently if suspicious.)`
			: "";
		const contextPieces = [reviewHeader, verificationContext, brief?.context?.trim() ?? ""].filter(Boolean);
		const mergedContext = contextPieces.join("\n\n");
		effectiveBrief = {
			...effectiveBrief,
			title: effectiveBrief?.title ?? normalizeTaskTitle(`Review ${subjectLabel}`),
			reviewOf: reviewOfId,
			readOnly: true,
			...(autoFiles.length > 0 ? { files: autoFiles } : {}),
			context: mergedContext,
		};
	}

	let closeSourceCandidateId: string | undefined;
	if (followUpOfId) {
		if (resolved === "boss") {
			throw new Error("create_wf cannot set followUpOf when creating a boss root task.");
		}
		hooks.reload();
		hooks.reloadAssignedTasks();
		const openSource = host.assignedTasks.get(followUpOfId);
		let histSource: ReturnType<typeof readTaskHistoryAll>[number] | undefined;
		if (!openSource) {
			try {
				histSource = readTaskHistoryAll(host.paths).find((h) => h.taskId === followUpOfId);
			} catch {
				histSource = undefined;
			}
		}
		if (!openSource && !histSource) {
			throw new Error(`Refused: followUpOf task "${followUpOfId}" was not found in open tasks or task history.`);
		}
		const srcTarget = openSource ? openSource.target : histSource!.target;
		const srcAssigner = openSource ? openSource.assigner : histSource!.assigner;
		const srcDept = (openSource ? openSource.assignerDepartment : histSource!.assignerDepartment)?.trim() ?? "";
		if (srcTarget === "boss") {
			throw new Error(`Refused: cannot attach followUpOf to boss root task "${followUpOfId}".`);
		}
		if (openSource && openSource.state !== "pending_review") {
			throw new Error(`Refused: followUpOf task "${followUpOfId}" is still ${openSource.state} — wait for it to deliver before creating a follow-up task.`);
		}
		if (!openSource && histSource && histSource.outcome !== "done") {
			throw new Error(`Refused: followUpOf task "${followUpOfId}" closed as ${histSource.outcome} (expected done or pending_review).`);
		}
		if (assigner && assigner !== "boss") {
			const mgr = hooks.getTeam().members[assigner];
			const mgrDept = (mgr?.department ?? "").trim();
			const inScope =
				srcAssigner === assigner ||
				(Boolean(mgrDept) && srcDept === mgrDept) ||
				(Boolean(srcDept) && actingSuperiorOfDepartment(hooks.getTeam(), srcDept) === assigner);
			if (!inScope) {
				throw new Error(`Refused: followUpOf task "${followUpOfId}" is outside your management scope.`);
			}
		}

		const srcTitle = (openSource?.title ?? histSource?.title) || followUpOfId;
		const srcAuthor = openSource ? hooks.codenameOf(openSource.target) : histSource!.targetLabel;
		const srcDelPath = openSource ? openSource.deliverablePath : histSource!.deliverablePath;
		const srcRepPath = openSource ? openSource.reportPath : histSource!.reportPath;
		const primaryReport = srcDelPath && existsSync(srcDelPath) ? srcDelPath : srcRepPath && existsSync(srcRepPath) ? srcRepPath : undefined;
		const resolvedMember = hooks.getTeam().members[resolved];
		const isolatedPoolMember =
			matchedPool !== undefined && matchedPool.role === "worker" && matchedPool.department.trim() !== "";
		const isIsolatedFollowUp =
			!effectiveBrief?.readOnly &&
			(effectiveBrief?.isolate === true ||
				Boolean((resolvedMember?.role === "worker" && departmentOf(resolvedMember)) || isolatedPoolMember));
		const reportPointer = primaryReport
			? isIsolatedFollowUp
				? primaryReport
				: relative(host.cwd, primaryReport) || primaryReport
			: undefined;

		const inheritedFiles: string[] = [];
		const addInheritedFile = (p: string | undefined, allowInternal = false) => {
			if (!p) return;
			const trimmed = p.trim();
			if (!trimmed || inheritedFiles.includes(trimmed)) return;
			if (!allowInternal && /(?:^|\/)\.(?:pi\/)?steward(?:\/|$)/.test(trimmed.replace(/\\/g, "/"))) return;
			inheritedFiles.push(trimmed);
		};
		if (reportPointer) addInheritedFile(reportPointer, true);
		const srcTouched = openSource ? openSource.deliverableTouchedFiles : histSource!.touchedFiles;
		for (const p of (srcTouched ?? []).slice(0, 10)) addInheritedFile(p);
		const srcBriefFiles = openSource
			? openSource.brief?.files
			: histSource?.text
				? resolveTaskContract(histSource).files
				: undefined;
		for (const p of (srcBriefFiles ?? []).slice(0, 10)) addInheritedFile(p);
		for (const extra of brief?.files ?? []) addInheritedFile(extra, true);
		const boundedFiles = inheritedFiles.slice(0, 16);

		let reportExcerpt = "";
		if (primaryReport) {
			try {
				reportExcerpt = extractFollowUpReportExcerpt(redactCommandSecrets(readFileSync(primaryReport, "utf8")), 1_200);
			} catch {
				reportExcerpt = "";
			}
		}
		if (!reportExcerpt) {
			const fallbackText = openSource?.lastReportText ?? histSource?.summary ?? "";
			if (fallbackText.trim()) {
				reportExcerpt = extractFollowUpReportExcerpt(redactCommandSecrets(fallbackText), 1_200);
			}
		}
		const headerParts = [
			`source="${srcTitle}" by ${srcAuthor}`,
			...(reportPointer ? [`report=${reportPointer}`] : []),
		];
		const followUpHeader = `[Follow-up of ${followUpOfId}${findingRef ? ` (${findingRef})` : ""}] ${headerParts.join(" · ")}`;
		const contextPieces = [
			followUpHeader,
			reportExcerpt,
			brief?.context?.trim() ?? "",
		].filter(Boolean);
		effectiveBrief = {
			...effectiveBrief,
			followUpOf: followUpOfId,
			...(findingRef ? { findingRef } : {}),
			...(boundedFiles.length > 0 ? { files: boundedFiles } : {}),
			context: contextPieces.join("\n\n"),
		};
		if (closeSource && openSource && openSource.state === "pending_review") {
			const srcWt = host.worktreeOf(followUpOfId);
			if (!srcWt || isDepartmentWorktree(srcWt)) {
				closeSourceCandidateId = followUpOfId;
			}
		}
	}

	// Redact free-text contract fields before any persistence (including the waiting-pool queue), leaving files/writeScope paths untouched.
	effectiveText = redactTaskText(effectiveText);
	if (effectiveBrief) effectiveBrief = redactTaskBriefText(effectiveBrief);

	if (matchedPool) {
		const excludeTargets: string[] = [...(workflowMeta?.excludeTargets ?? [])];
		if (reviewOfId) {
			const subj = host.assignedTasks.get(reviewOfId);
			if (subj?.target && subj.target !== "boss" && !excludeTargets.includes(subj.target)) {
				excludeTargets.push(subj.target);
			}
		}
		const pinnedMember = resolvePinnedPoolMember(host, matchedPool, {
			workflowId: workflowMeta?.workflowId,
			workflowNodeId: workflowMeta?.workflowNodeId,
			independent,
			excludeTargets,
		});
		const idleMember = pinnedMember
			? isPoolMemberIdle(host, pinnedMember, { excludeTargets })
				? pinnedMember
				: undefined
			: pickBestIdlePoolMember(host, matchedPool, {
					files: effectiveBrief?.files,
					writeScope: effectiveBrief?.writeScope,
					excludeTargets,
				});
		if (idleMember) {
			resolved = idleMember;
			claimedFromPool = matchedPool.name;
			const defaultedContextMode = resolveDefaultWorkerPoolContextMode(
				host,
				matchedPool,
				idleMember,
				effectiveBrief?.contextMode,
				workflowMeta?.workflowId,
				workflowMeta?.workflowNodeId,
			);
			if (defaultedContextMode && !effectiveBrief?.contextMode) {
				effectiveBrief = { ...effectiveBrief, contextMode: defaultedContextMode };
			}
		} else {
			if (reviewOfId) {
				const subj = host.assignedTasks.get(reviewOfId);
				const eligibleMembers = matchedPool.members.filter((m) => !excludeTargets.includes(m));
				if (subj?.target && eligibleMembers.length === 0 && matchedPool.members.includes(subj.target)) {
					throw new Error(`Refused: ${hooks.codenameOf(subj.target)} cannot review their own task ${reviewOfId}.`);
				}
			}
			const sender = source ?? (assigner ? hooks.codenameOf(assigner) : "boss");
			const payload = formatTaskBrief(effectiveText, effectiveBrief, host.cwd);
			const queued = enqueueWaitingPoolTaskForHost(host, hooks.poolSchedulerHooks(), {
				pool: matchedPool,
				text: effectiveText,
				payload,
				assigner,
				sender,
				brief: effectiveBrief,
				actorGeneration,
				...(reviewOfVersion !== undefined ? { reviewOfVersion } : {}),
				...(excludeTargets.length > 0 ? { excludeTargets } : {}),
				...(pinnedMember ? { pinnedMember } : {}),
				...(workflowMeta
					? {
							...(workflowMeta.taskId ? { taskId: workflowMeta.taskId } : {}),
							...(workflowMeta.worktreeId ? { worktreeId: workflowMeta.worktreeId } : {}),
							workflowId: workflowMeta.workflowId,
							workflowNodeId: workflowMeta.workflowNodeId,
							workflowNodeKind: workflowMeta.workflowNodeKind,
							...(workflowMeta.requireVerdict ? { requireVerdict: true } : {}),
							...(workflowMeta.vizSource ? { vizSource: workflowMeta.vizSource } : {}),
						}
					: {}),
			});
			if (closeSourceCandidateId) {
				try {
					const closeRes = await hooks.finishTask(assigner ?? "boss", closeSourceCandidateId, {
						outcome: "done",
						actorGeneration,
					});
					if (closeRes.ok) queued.sourceClosed = true;
				} catch {
					// Best-effort source close must not roll back the already-enqueued follow-up task.
				}
			}
			return queued;
		}
	}

	// For isolated write tasks, convert relative `.pi/steward/...` file pointers to main-repo absolute paths so
	// workers inside a git worktree (where gitignored `.pi/steward/` does not exist) never hit ENOENT on first read.
	const willIsolateWriteTask =
		resolved !== "boss" &&
		!effectiveBrief?.readOnly &&
		(effectiveBrief?.isolate === true ||
			Boolean(hooks.getTeam().members[resolved]?.role === "worker" && departmentOf(hooks.getTeam().members[resolved]!)));
	if (willIsolateWriteTask && effectiveBrief?.files?.length) {
		const resolvedFiles = effectiveBrief.files.map((raw) => {
			const trimmed = raw.trim();
			if (!trimmed || isAbsolute(trimmed)) return trimmed;
			const suffixMatch = /^(.*?)(:\d+(?:-\d+|:\d+)?)$/.exec(trimmed);
			const pathPart = suffixMatch ? suffixMatch[1]! : trimmed;
			const suffix = suffixMatch ? suffixMatch[2]! : "";
			const posixPath = pathPart.replace(/\\/g, "/");
			if (!/^(?:\.\/)?(?:\.pi\/steward|\.steward)(?:\/|$)/.test(posixPath)) return trimmed;
			return `${resolve(host.cwd, pathPart)}${suffix}`;
		});
		effectiveBrief = { ...effectiveBrief, files: resolvedFiles };
	}

	const sender = source ?? (assigner ? hooks.codenameOf(assigner) : "boss");
	const payload = formatTaskBrief(effectiveText, effectiveBrief, host.cwd);
	const created = await hooks.insert(resolved, payload, {
		...(workflowMeta?.taskId ? { taskId: workflowMeta.taskId } : {}),
		assigner,
		sender,
		// // The persisted contract contains the goal's original text: store it even without optional fields, otherwise a goal with its own line breaks/field-style lines could only be reverse-parsed from the body.
		brief: makeStoredBrief(effectiveText, effectiveBrief),
		...(effectiveBrief?.title !== undefined ? { title: effectiveBrief.title } : {}),
		...(effectiveBrief?.parentTaskId?.trim() ? { parentTaskId: effectiveBrief.parentTaskId.trim() } : {}),
		...(reviewOfId ? { reviewOf: reviewOfId } : {}),
		...(reviewOfVersion !== undefined ? { reviewOfVersion } : {}),
		...(followUpOfId ? { followUpOf: followUpOfId } : {}),
		...(findingRef ? { findingRef } : {}),
		...(dependsOn && dependsOn.length > 0 ? { dependsOn } : {}),
		...(effectiveBrief?.isolate ? { isolate: true } : {}),
		...(effectiveBrief?.readOnly ? { readOnly: true } : {}),
		...(effectiveBrief?.independent ? { independent: true } : {}),
		...(effectiveBrief?.contextMode ? { contextMode: effectiveBrief.contextMode } : {}),
		...(effectiveBrief?.files?.length ? { files: effectiveBrief.files } : {}),
		...(effectiveBrief?.writeScope?.length ? { writeScope: effectiveBrief.writeScope } : {}),
		...(claimedFromPool ? { pool: claimedFromPool } : {}),
		...(workflowMeta
			? {
					...(workflowMeta.worktreeId ? { worktreeId: workflowMeta.worktreeId } : {}),
					workflowId: workflowMeta.workflowId,
					workflowNodeId: workflowMeta.workflowNodeId,
					workflowNodeKind: workflowMeta.workflowNodeKind,
					...(workflowMeta.requireVerdict ? { requireVerdict: true } : {}),
					...(workflowMeta.vizSource ? { vizSource: workflowMeta.vizSource } : {}),
				}
			: {}),
		...(actorGeneration !== undefined ? { actorGeneration } : {}),
	});
	if (claimedFromPool) created.pool = claimedFromPool;
	if (closeSourceCandidateId) {
		try {
			const closeRes = await hooks.finishTask(assigner ?? "boss", closeSourceCandidateId, {
				outcome: "done",
				actorGeneration,
			});
			if (closeRes.ok) created.sourceClosed = true;
		} catch {
			// Best-effort source close must not roll back the already-dispatched follow-up task.
		}
	}
	// If a deferred temporary member or temporary department just received new work, cancel the pending auto-release marker.
	if (resolved !== "boss") hooks.clearAutoReleasePending(resolved);
	// Re-arm from the fresh task list: a manager-dispatched task produces no boss-bound receipt, so without this a silent
	// boss would only learn about its straggler on their next unrelated turn.
	hooks.armBossTailAlertWake();
	return created;
}
