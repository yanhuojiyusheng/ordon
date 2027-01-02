/**
 * Disk-side settlement dossier, integration preview, ready/decisions queues, and member profile formatters
 * for Rack-side `get_wf` / `get_task`.
 *
 * Strictly strip-types safe (relative value imports keep the `.ts` suffix; zero heavy dependencies).
 */

import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { WORKTREE_INDEX_DIR_NAME, worktreeIndexFileRel } from "../project/state-paths.ts";
import { deriveTaskTitle, normalizeLiteralPath, resolveTaskGoal } from "../workflow/brief.ts";
import { formatDeliverableItemsIndex, readContainedDeliverableBody } from "../workflow/deliverable.ts";
import { inspectDepartmentDeliveryUnits, runGit, type DepartmentDeliveryReport } from "../workflow/dept-unit-inspect.ts";
import {
	computeWorkflowContentDigest,
	isWorkflowVerificationStaleAfterSync,
	workflowHasMutableContent,
	type GraphNodeRecord,
	type GraphWorkflowHistoryRecord,
	type GraphWorkflowRecord,
} from "../workflow/graph-model.ts";
import { renderWorkflowGraph } from "../workflow/graph-render.ts";
import {
	aggregateDepartmentModules,
	formatMemberProfilesView,
	inspectMemberSessionContext,
	PROFILE_DIRECT_CHAIN_PREFIX,
	PROFILE_NOT_FOUND_PREFIX,
	readMemberProfilesFromRoot,
	type ProfileSubject,
} from "../workflow/member-profile.ts";
import { clipText, formatNumberedNotes, readRegularFileSync, redactCommandSecrets } from "../workflow/report.ts";
import {
	formatDependencySummary,
	normalizeDependencyBlockLenient,
	normalizeTaskDependenciesLenient,
} from "../workflow/task-deps.ts";
import { formatVerificationBlock } from "../workflow/verification.ts";
import {
	collectWorkflowVerificationIds,
	renderAwaitingSettlementWorkflowsBlock,
	type SettlementWorkflowInput,
} from "../workflow/settlement-summary.ts";
import { readAllDiskVerifications, resolveDeliveryTreeProvenance } from "../workflow/tree-provenance.ts";
import type { WorktreeVerificationLedger } from "../workflow/verification.ts";
import {
	relOutputPath as projectRelativePath,
	type DescribeWorkflowSettlementOptions,
	type GetWfJsonIntegrationPreview,
	type GetWfJsonWorkflow,
} from "../workflow/wf-snapshot.ts";
import { formatIntegrationPreview, previewWorktreeIntegration, resolveIntegrationPreviewPlan, unknownIntegrationPreview } from "../workflow/worktree-integration-preview.ts";
import type { GetWfDetailLevel } from "../tools/wf-schema.ts";
import {
	buildNoIntegrableWorktreesAttachment,
	buildSerializedIntegrationAttachment,
	partitionIntegrationCandidates,
	renderCompactSingleWorkflowText,
	type WfIntegrationCandidate,
} from "../workflow/wf-query-core.ts";
import {
	computeIntegrationDrift,
	createSettlementDriftBatchCache,
	type SettlementDriftBatchCache,
} from "../workflow/integration-drift.ts";
import {
	computeWorktreeContentDigest,
	computeWorktreeContentFingerprint,
	probeWorktreeCleanState,
} from "../workflow/worktree-fingerprint.ts";
import { fastWorktreeConflictMarker, PROJECT_PATHS, sanitizeWorktreeLandings, type WorktreeLandingRecord } from "../workflow/worktree-git-state.ts";
import { classifyWorkflowStepRow, type ActorReadScope } from "../workflow/wf-read-model.ts";
import { projectRootFromOrdonRoot } from "./member-cwd.ts";
import {
	actingVacantDeptsOf,
	canonicalDiskPath,
	createDiskMemberDirResolver,
	diskMemberPathInside,
	diskStatePathInside,
	findDiskDeptWorktreeInfo,
	findDiskDeptWorktreePath,
	readDiskTeamJson,
	readDiskTeamMemberMeta,
	readDiskWorkflowHistoryMap,
	readDiskWorkflows,
	readDiskWorkflowVerifications,
	readDiskWorktreeIndexEntry,
	resolveDiskDepartmentWorktreeIdForWorkflow,
	resolveDiskWorktreePath,
	sampleDiskLiveDigest,
	type DiskTaskRecord,
	type DiskTeamJson,
} from "./member-tasks-disk.ts";

export function formatDiskWorkflowDetail(
	wf: GraphWorkflowRecord,
	memberName: string,
	isOwner: boolean,
	ordonRoot: string,
	includeDeliverables = false,
	detail: GetWfDetailLevel = "standard",
): string {
	const projectRoot = projectRootFromOrdonRoot(ordonRoot);
	const membersRoot = join(ordonRoot, "members");
	const liveDigest = sampleDiskLiveDigest(ordonRoot, wf);
	if (detail === "compact") {
		return renderCompactSingleWorkflowText(wf, { liveDigest });
	}
	const lines: string[] = [renderWorkflowGraph(wf, liveDigest !== undefined ? { liveDigest } : {})];
	lines.push(
		`Owner: ${wf.owner}${wf.ownerDepartment ? ` (${wf.ownerDepartment})` : ""} · Round: #${wf.round} (${wf.reworkCount} rework)${wf.parentWfId ? ` · Parent: ${wf.parentWfId}` : ""}`,
	);
	if (wf.contributors.length > 0) lines.push(`Writers: ${wf.contributors.join(", ")}`);
	if (wf.worktreeId) lines.push(`Worktree: ${wf.worktreeId}`);
	if (wf.baseSync) {
		if (wf.baseSync.conflictPending) {
			const files = wf.baseSync.conflicting?.length ? ` (${wf.baseSync.conflicting.join(", ")})` : "";
			lines.push(
				`Base sync: CONFLICT PENDING from ${wf.baseSync.branch}@${wf.baseSync.commit}${files} · prior round #${wf.baseSync.afterRound} checks stale`,
			);
		} else if (isWorkflowVerificationStaleAfterSync(wf)) {
			lines.push(
				`Base sync: synced from ${wf.baseSync.branch}@${wf.baseSync.commit} after round #${wf.baseSync.afterRound} (prior round checks stale)`,
			);
		} else {
			lines.push(`Base sync: synced from ${wf.baseSync.branch}@${wf.baseSync.commit}`);
		}
	}
	for (const id of wf.nodeOrder) {
		const n = wf.nodes[id];
		if (!n || (!n.outputSummary && !n.outputPath && !n.blockReason)) continue;
		const relPath = projectRelativePath(n.outputPath, projectRoot) ?? "";
		lines.push(`  [${id}] ${n.blockReason ? `BLOCKED: ${n.blockReason}` : n.outputSummary ?? ""}${relPath ? ` (${relPath})` : ""}`);
		const nodeRisks = [
			...(n.deliverableBrief?.risks ?? []),
			...(n.deliverableBrief?.remainingIssues ?? []),
		];
		for (const risk of nodeRisks) lines.push(`    - risk: ${risk}`);
		const nodeItemsIdx = formatDeliverableItemsIndex(n.deliverableBrief?.items, 8);
		if (nodeItemsIdx) lines.push(`    - items: ${clipText(nodeItemsIdx, 200, "…")}`);
	}
	if (includeDeliverables) {
		const delivBlocks: string[] = [];
		for (const id of wf.nodeOrder) {
			const n = wf.nodes[id];
			if (!n?.outputPath) continue;
			const body = readContainedDeliverableBody(membersRoot, n.outputPath);
			if (body) delivBlocks.push(`--- [${id}] ---\n${body}`);
		}
		if (delivBlocks.length > 0) {
			lines.push("", "[DELIVERABLES]", ...delivBlocks);
		}
	}
	if (wf.roundsHistory?.length) {
		lines.push(`Previous rounds: ${wf.roundsHistory.map((r) => `#${r.round} (${r.status})`).join(" -> ")}`);
	}
	if (typeof wf.board === "string" && wf.board.trim()) {
		const trimmedBoard = wf.board.trim();
		if (detail === "full" || trimmedBoard.length <= 240) {
			lines.push("", "[WORKFLOW BOARD]", trimmedBoard);
		} else {
			lines.push("", `[WORKFLOW BOARD] (${trimmedBoard.length} chars; pass detail="full" to expand)`);
		}
	}
	if (wf.notes && typeof wf.notes === "object") {
		const noteBlocks: string[] = [];
		let totalNoteChars = 0;
		let totalNotes = 0;
		for (const [targetName, entries] of Object.entries(wf.notes)) {
			if (!Object.hasOwn(wf.notes, targetName) || !Array.isArray(entries)) continue;
			if (!isOwner && targetName !== memberName) continue;
			const clean = entries.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
			if (clean.length === 0) continue;
			const formatted = formatNumberedNotes(clean);
			totalNoteChars += formatted.length;
			totalNotes += clean.length;
			noteBlocks.push(`- ${targetName}:\n${formatted}`);
		}
		if (noteBlocks.length > 0) {
			if (detail === "full" || totalNoteChars <= 240) {
				lines.push("", "[WORKFLOW NOTES]", ...noteBlocks);
			} else {
				lines.push(
					"",
					`[WORKFLOW NOTES] (${noteBlocks.length} ${noteBlocks.length === 1 ? "target" : "targets"}, ${totalNotes} ${totalNotes === 1 ? "note" : "notes"}; pass detail="full" to expand)`,
				);
			}
		}
	}
	const verEntries = readDiskWorkflowVerifications(ordonRoot, wf);
	if (verEntries.length > 0) {
		const wtPath = resolveDiskWorktreePath(ordonRoot, wf.worktreeId ?? wf.id);
		const liveFp = wtPath ? computeWorktreeContentFingerprint(wtPath) : undefined;
		const verBlock = formatVerificationBlock({
			entries: verEntries,
			...(liveFp ? { liveFingerprint: liveFp } : {}),
			collapseStale: detail !== "full",
		});
		if (verBlock) lines.push("", verBlock);
	}
	return lines.join("\n");
}


export interface DiskSettlementQueryContext {
	driftBatch: SettlementDriftBatchCache;
	deptWtPathCache: Map<string, string | undefined>;
	gitRepoCache: Map<string, boolean>;
	verificationLedgersCache?: WorktreeVerificationLedger[];
}

export function createDiskSettlementQueryContext(): DiskSettlementQueryContext {
	return {
		driftBatch: createSettlementDriftBatchCache(),
		deptWtPathCache: new Map(),
		gitRepoCache: new Map(),
	};
}

function isDiskProjectInGitRepo(projectRoot: string | undefined, qctx: DiskSettlementQueryContext): boolean {
	if (!projectRoot) return false;
	const cached = qctx.gitRepoCache.get(projectRoot);
	if (cached !== undefined) return cached;
	const inGit = runGit(projectRoot, ["rev-parse", "--show-toplevel"]).status === 0;
	qctx.gitRepoCache.set(projectRoot, inGit);
	return inGit;
}

function isDiskNonReadOnlyManager(diskTeam: DiskTeamJson, node: GraphNodeRecord): boolean {
	if (node.kind !== "agent" || node.readOnly) return false;
	const rawWho = (node.assignedMember ?? node.target ?? "").trim();
	if (!rawWho) return false;
	const members = diskTeam.members ?? {};
	const direct = Object.hasOwn(members, rawWho) ? members[rawWho] : undefined;
	if (direct) return direct.role === "manager";
	const lower = rawWho.toLowerCase();
	for (const [name, meta] of Object.entries(members)) {
		if (!meta) continue;
		if (name.toLowerCase() === lower || meta.codename?.trim().toLowerCase() === lower) {
			return meta.role === "manager";
		}
	}
	return false;
}

export function buildDiskSettlementPrediction(
	ordonRoot: string,
	diskTeam: DiskTeamJson,
	wf: GraphWorkflowRecord,
	qctx: DiskSettlementQueryContext,
	projectRoot: string | undefined,
	departmentWorktreeId?: string,
	runBaseCwd?: string,
): DescribeWorkflowSettlementOptions {
	const resolvedBase =
		runBaseCwd ??
		(wf.ownerDepartment?.trim() ? findDiskDeptWorktreePath(ordonRoot, wf.ownerDepartment.trim()) : undefined) ??
		projectRoot;
	return {
		inGitRepo: isDiskProjectInGitRepo(projectRoot, qctx),
		isNonReadOnlyManager: (node) => isDiskNonReadOnlyManager(diskTeam, node),
		...(resolvedBase ? { runBaseCwd: resolvedBase } : {}),
		...(departmentWorktreeId ? { departmentWorktreeId } : {}),
	};
}

/** Bounded untracked-file line/binary stats: same rule as Host `inspectUntrackedFileStats` (`src/workflow/worktree-show.ts`). */
function inspectDiskUntrackedFileStats(dir: string, relPath: string): { added: number; binary: boolean } {
	try {
		const abs = join(dir, relPath);
		const st = lstatSync(abs);
		if (st.isSymbolicLink()) return { added: 1, binary: false };
		if (!st.isFile()) return { added: 0, binary: false };
		if (st.size === 0) return { added: 0, binary: false };
		// Bound disk read for untracked line-counting to 256 KB so multi-MB binaries never stall settlement queries.
		if (st.size > 256 * 1024) return { added: 0, binary: true };
		const buf = readFileSync(abs);
		if (buf.includes(0)) return { added: 0, binary: true };
		const text = buf.toString("utf8");
		const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n").length : text.split("\n").length;
		return { added: lines, binary: false };
	} catch {
		return { added: 0, binary: false };
	}
}

/**
 * Host-compatible live worktree diff summary (`files`/`added`/`deleted`/`binary`/`touchedFiles`).
 *
 * Mirrors `summarizeWorktreeDiffStat` behind `summarizeDeliverWorktreeDiff` (`src/workflow/worktree-show.ts`) — same
 * git flags (`--no-ext-diff --no-textconv --no-renames`), same untracked collection (`status --porcelain -z
 * --untracked-files=all`), same `PROJECT_PATHS` filter. That Host module cannot be imported here: its `.js`
 * relative value-import chain would break the rack source direct-run strip-types red line, so this module keeps the
 * equivalent calculation to stop Host and Rack settlement diff diverging.
 */
function summarizeDiskSettlementDiff(
	dir: string,
	ref: string,
	cleanWorkingTree: boolean,
): { files: number; added: number; deleted: number; binary?: number; touchedFiles: string[] } | undefined {
	let untracked: string[] = [];
	if (!cleanWorkingTree) {
		const status = runGit(dir, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--", ...PROJECT_PATHS]);
		if (status.status === 0) {
			untracked = status.stdout
				.split("\0")
				.filter((item) => item.startsWith("?? "))
				.map((item) => item.slice(3));
		}
	}
	const numstat = runGit(dir, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", "-z", ref, "--", ...PROJECT_PATHS]);
	const numstatOk = numstat.status === 0;
	// A failed diff with no untracked file yields no summary (caller falls back to the recorded deliverable stat).
	if (!numstatOk && untracked.length === 0) return undefined;
	const seen = new Set<string>();
	let added = 0;
	let deleted = 0;
	let binary = 0;
	if (numstatOk && numstat.stdout) {
		for (const token of numstat.stdout.split("\0")) {
			if (!token) continue;
			const parts = token.split("\t");
			if (parts.length < 3) continue;
			const addedRaw = parts[0] ?? "";
			const deletedRaw = parts[1] ?? "";
			const filePath = normalizeLiteralPath(parts.slice(2).join("\t"));
			if (!filePath || seen.has(filePath)) continue;
			seen.add(filePath);
			if (addedRaw === "-" || deletedRaw === "-") {
				binary += 1;
			} else {
				added += Math.max(0, Number.parseInt(addedRaw, 10) || 0);
				deleted += Math.max(0, Number.parseInt(deletedRaw, 10) || 0);
			}
		}
	}
	for (const rawFilePath of untracked) {
		const filePath = normalizeLiteralPath(rawFilePath);
		if (!filePath || seen.has(filePath)) continue;
		seen.add(filePath);
		const info = inspectDiskUntrackedFileStats(dir, rawFilePath);
		if (info.binary) binary += 1;
		else added += info.added;
	}
	return {
		files: seen.size,
		added,
		deleted,
		...(binary > 0 ? { binary } : {}),
		touchedFiles: [...seen],
	};
}

export function buildDiskSettlementWorkflowInput(
	ordonRoot: string,
	wf: GraphWorkflowRecord,
	diskTeam: DiskTeamJson,
	allTasks: readonly DiskTaskRecord[] = [],
	ctx?: DiskSettlementQueryContext,
): SettlementWorkflowInput {
	const qctx = ctx ?? createDiskSettlementQueryContext();
	const verEntries = readDiskWorkflowVerifications(ordonRoot, wf);
	const wtId = wf.worktreeId ?? wf.id;
	const wtEntry = readDiskWorktreeIndexEntry(ordonRoot, wtId);
	const wtPath =
		wtEntry?.path?.trim() && wtEntry.kind !== "department" && existsSync(wtEntry.path)
			? wtEntry.path
			: resolveDiskWorktreePath(ordonRoot, wtId);
	const probe = wtPath ? probeWorktreeCleanState(wtPath) : undefined;
	const liveFingerprint =
		wtPath && verEntries.length > 0
			? computeWorktreeContentFingerprint(wtPath, probe ? { headSha: probe.headSha, clean: probe.clean } : undefined)
			: undefined;
	const projectRoot = projectRootFromOrdonRoot(ordonRoot);
	const membersRoot = join(ordonRoot, "members");
	let liveContentDigest: string | undefined;
	let contentDigestUnreadable = false;
	if (wtPath && wtEntry?.kind !== "department") {
		liveContentDigest = computeWorktreeContentDigest(
			wtPath,
			probe ? { headSha: probe.headSha, clean: probe.clean } : undefined,
		);
		if (!liveContentDigest && wf.worktreeId) {
			contentDigestUnreadable = true;
		}
	} else if (wf.worktreeId) {
		contentDigestUnreadable = true;
	} else if (workflowHasMutableContent(wf)) {
		liveContentDigest = computeWorkflowContentDigest(wf, {
			...(projectRoot ? { projectRoot } : {}),
			membersRoot,
		});
	}

	const deptLookupKey = wtEntry?.department?.trim() || wf.ownerDepartment?.trim() || "";
	const getDeptWtPath = (): string | undefined => {
		if (!deptLookupKey) return undefined;
		if (qctx.deptWtPathCache.has(deptLookupKey)) return qctx.deptWtPathCache.get(deptLookupKey);
		const found = findDiskDeptWorktreePath(ordonRoot, deptLookupKey);
		qctx.deptWtPathCache.set(deptLookupKey, found);
		return found;
	};
	const driftTargetDir =
		wtPath && wtEntry?.kind !== "department"
			? (wtEntry?.parentPath?.trim() && existsSync(wtEntry.parentPath.trim())
					? wtEntry.parentPath.trim()
					: (getDeptWtPath() ??
						(wtEntry?.root?.trim() && existsSync(wtEntry.root.trim()) ? wtEntry.root.trim() : undefined)))
			: undefined;
	const baseBranch = wtEntry?.base?.trim() || undefined;
	const baseInfo = driftTargetDir ? qctx.driftBatch.resolveBase(driftTargetDir, baseBranch) : undefined;
	const wtMergeBase =
		driftTargetDir && probe?.headSha && baseInfo?.currentBaseSha
			? qctx.driftBatch.mergeBase(driftTargetDir, probe.headSha, baseInfo.currentBaseSha)
			: undefined;

	let diff: SettlementWorkflowInput["diff"];
	if (wtPath && wtEntry?.kind !== "department" && (wtMergeBase || baseBranch)) {
		const summary = summarizeDiskSettlementDiff(wtPath, wtMergeBase || baseBranch!, probe?.clean === true);
		if (summary) {
			diff = {
				files: summary.files,
				added: summary.added,
				deleted: summary.deleted,
				...(summary.binary ? { binary: summary.binary } : {}),
				...(summary.touchedFiles.length > 0 ? { touchedFiles: summary.touchedFiles } : {}),
			};
		}
	}
	if (!diff && allTasks.length > 0) {
		const stepStats = allTasks
			.filter((t) => t.workflowId === wf.id && t.deliverableDiffStat)
			.map((t) => t.deliverableDiffStat!);
		if (stepStats.length > 0) {
			const latest = stepStats[stepStats.length - 1]!;
			diff = {
				files: typeof latest.files === "number" ? latest.files : 0,
				added: typeof latest.added === "number" ? latest.added : 0,
				deleted: typeof latest.deleted === "number" ? latest.deleted : 0,
				...(typeof latest.binary === "number" && latest.binary > 0 ? { binary: latest.binary } : {}),
			};
		}
	}

	const drift =
		wtPath && driftTargetDir
			? computeIntegrationDrift({
					worktreePath: wtPath,
					targetDir: driftTargetDir,
					...(baseBranch ? { baseBranch } : {}),
					...(diff?.touchedFiles ? { taskFiles: diff.touchedFiles } : {}),
					precomputed: {
						...(baseInfo?.resolvedBranch ? { resolvedBranch: baseInfo.resolvedBranch } : {}),
						...(baseInfo?.currentBaseSha ? { currentBaseSha: baseInfo.currentBaseSha } : {}),
						...(probe?.headSha ? { wtHead: probe.headSha } : {}),
						...(wtMergeBase ? { wtMergeBase } : {}),
						getBaseChangedFiles: (eff, curr) => qctx.driftBatch.getBaseChangedFiles(driftTargetDir, eff, curr),
					},
				})
			: undefined;

	const rawMembers = diskTeam.members ?? {};
	return {
		wf,
		...(projectRoot ? { projectRoot } : {}),
		formatMember: (name: string) => {
			if (name === "boss") return "boss";
			const codename = rawMembers[name]?.codename?.trim();
			return codename ? `${codename}(${name})` : name;
		},
		...(diff ? { diff } : {}),
		...(drift
			? {
					drift: {
						aheadCommits: drift.aheadCommits,
						diverged: drift.diverged,
						overlappingFiles: drift.overlappingFiles,
						summary: drift.summary,
					},
				}
			: {}),
		...(verEntries.length > 0 ? { verificationEntries: verEntries } : {}),
		...(liveFingerprint ? { liveFingerprint } : {}),
		...(liveContentDigest ? { liveContentDigest } : {}),
		...(contentDigestUnreadable ? { contentDigestUnreadable: true } : {}),
		...(() => {
			const deptWtId = resolveDiskDepartmentWorktreeIdForWorkflow(ordonRoot, diskTeam, wf);
			const runBaseCwd =
				wtPath && wtEntry?.kind !== "department"
					? wtPath
					: (getDeptWtPath() ?? projectRoot);
			const settlementPrediction = buildDiskSettlementPrediction(
				ordonRoot,
				diskTeam,
				wf,
				qctx,
				projectRoot,
				deptWtId,
				runBaseCwd,
			);
			const provenance = liveContentDigest?.startsWith("git:")
				? (() => {
						if (!qctx.verificationLedgersCache) {
							qctx.verificationLedgersCache = readAllDiskVerifications(ordonRoot);
						}
						const baseRev = baseBranch
							? wtEntry?.baseCommit
								? `${baseBranch}@${wtEntry.baseCommit.slice(0, 8)}`
								: baseBranch
							: undefined;
						return resolveDeliveryTreeProvenance({
							ordonRoot,
							resultTree: liveContentDigest,
							...(baseRev ? { baseRevision: baseRev } : {}),
							sourceRevision: wf.worktreeId ?? wf.id,
							subjectIds: [
								wf.id,
								...(wf.worktreeId ? [wf.worktreeId] : []),
								...(deptWtId ? [deptWtId] : []),
								...collectWorkflowVerificationIds(wf),
							],
							ledgers: qctx.verificationLedgersCache,
						});
					})()
				: undefined;
			return {
				...(deptWtId ? { departmentWorktreeId: deptWtId } : {}),
				...(provenance ? { provenance } : {}),
				settlementPrediction,
			};
		})(),
	};
}

export function inspectDiskSubDeptDeliveryReport(
	ordonRoot: string,
	myDept: string,
	subDeptName: string,
	wfHistory: ReadonlyMap<string, GraphWorkflowHistoryRecord>,
	options?: { skipDependencyProbe?: boolean },
): DepartmentDeliveryReport | undefined {
	const indexDir = join(ordonRoot, WORKTREE_INDEX_DIR_NAME);
	let entries: string[];
	try {
		entries = readdirSync(indexDir);
	} catch {
		return undefined;
	}
	let subRec:
		| { taskId: string; path: string; branch: string; parentPath?: string; landings?: WorktreeLandingRecord[] }
		| undefined;
	let ownDeptPath: string | undefined;
	for (const file of entries) {
		if (!file.endsWith(".json")) continue;
		const text = readRegularFileSync(join(indexDir, file));
		if (text === undefined) continue;
		try {
			const parsed = JSON.parse(text) as Record<string, unknown>;
			if (parsed.kind !== "department") continue;
			const dept = typeof parsed.department === "string" ? parsed.department.trim() : "";
			// Same state-root real-path containment as `readDiskWorktreeIndexEntry` (escaping department worktrees are ignored).
			const wtPathRaw = typeof parsed.path === "string" ? parsed.path.trim() : "";
			const wtPath = wtPathRaw ? (diskStatePathInside(ordonRoot, wtPathRaw) ?? "") : "";
			const parentPathRaw = typeof parsed.parentPath === "string" ? parsed.parentPath.trim() : "";
			const parentPath = parentPathRaw ? diskStatePathInside(ordonRoot, parentPathRaw) : undefined;
			if (dept === subDeptName) {
				const branch = typeof parsed.branch === "string" ? parsed.branch.trim() : "";
				const taskId = typeof parsed.taskId === "string" ? parsed.taskId.trim() : "";
				const landings = sanitizeWorktreeLandings(parsed.landings);
				if (branch && wtPath) {
					subRec = {
						taskId: taskId || `dept-${subDeptName}`,
						path: wtPath,
						branch,
						...(parentPath ? { parentPath } : {}),
						...(landings.length > 0 ? { landings } : {}),
					};
				}
			} else if (myDept && dept === myDept && wtPath && existsSync(wtPath)) {
				ownDeptPath = wtPath;
			}
		} catch {
			// Skip unreadable entries.
		}
	}
	if (!subRec?.branch || !ownDeptPath || !subRec.parentPath) return undefined;
	if (canonicalDiskPath(subRec.parentPath) !== canonicalDiskPath(ownDeptPath)) return undefined;
	return inspectDepartmentDeliveryUnits({
		targetDir: ownDeptPath,
		deptRecord: subRec,
		departmentName: subDeptName,
		wfHistory,
		...(options?.skipDependencyProbe ? { skipDependencyProbe: true } : {}),
	});
}

export function collectDiskSubDeptDeliveryReports(
	ordonRoot: string,
	actorScope: ActorReadScope,
): DepartmentDeliveryReport[] {
	if (!actorScope.isManager || !actorScope.ownerDept || actorScope.directChildDepts.length === 0) return [];
	const wfHistory = readDiskWorkflowHistoryMap(ordonRoot);
	const reports: DepartmentDeliveryReport[] = [];
	for (const d of actorScope.directChildDepts) {
		const rep = inspectDiskSubDeptDeliveryReport(ordonRoot, actorScope.ownerDept, d.name, wfHistory);
		if (rep?.ok && rep.readyUnits.length > 0) reports.push(rep);
	}
	return reports;
}

export function formatDiskWorkflowReadyOrDecisions(
	wfs: readonly GraphWorkflowRecord[],
	heading: "[READY]" | "[DECISIONS]",
	ordonRoot: string,
	diskTeam: DiskTeamJson = {},
	allTasks: readonly DiskTaskRecord[] = [],
): string {
	const awaiting = wfs.filter((w) => w.status === "awaiting_settlement");
	const blocked = wfs.filter((w) => w.status === "blocked");
	const running = wfs.filter((w) => w.status === "running");
	if (awaiting.length === 0 && blocked.length === 0 && running.length === 0) return "";
	const lines: string[] = [heading];
	if (awaiting.length > 0) {
		lines.push(
			...renderAwaitingSettlementWorkflowsBlock(
				(() => {
					const diskSettlementCtx = createDiskSettlementQueryContext();
					return awaiting.map((wf) => buildDiskSettlementWorkflowInput(ordonRoot, wf, diskTeam, allTasks, diskSettlementCtx));
				})(),
			),
		);
	}
	if (blocked.length > 0) {
		lines.push(`BLOCKED (${blocked.length})`);
		for (const wf of blocked) {
			const bNode = Object.values(wf.nodes).find((n) => n.state === "blocked");
			lines.push(`  ${wf.id}${wf.name ? `  ${wf.name}` : ""}  ${bNode?.blockReason ? clipText(bNode.blockReason, 80, "…") : "blocked"}`);
		}
	}
	if (running.length > 0) lines.push(`IN PROGRESS (${running.length}): ${running.map((w) => w.id).join(", ")}`);
	return lines.join("\n");
}

/**
 * Merge the owned-workflow summary into the standalone task-level queue of one section.
 *
 * The standalone renderer already prints the section header and the queue body; the merged output keeps exactly one
 * header, rendering the task queue body first and the workflow summary after it (same layout as the host-side `get_wf`
 * merge in `graph-engine.ts`), so a running/blocked/awaiting workflow never drops the manager's delegated task rows.
 * With no workflow summary the task queue text is returned untouched.
 */
export function mergeDiskWorkflowQueue(
	heading: "[READY]" | "[DECISIONS]",
	wfBlock: string,
	queueBlock: string,
	deptOutputsBlock = "",
): string {
	if (!wfBlock && !deptOutputsBlock) return queueBlock;
	const dropHeading = (text: string): string => {
		const lines = text.split("\n");
		if (lines[0] === heading) lines.shift();
		return lines.join("\n").trim();
	};
	const blocks = [dropHeading(queueBlock), dropHeading(wfBlock), deptOutputsBlock].filter(Boolean);
	return blocks.length > 0 ? `${heading}\n${blocks.join("\n\n")}` : heading;
}

/**
 * Sole prefix of the member-side `get_wf` receipt when an explicit id does not match.
 *
 * The tool entry (`src/tools/member/get-task.ts`) marks the receipt as failed (`isError`) based on this prefix:
 * without an error marker the model would treat "no open task you can view" as a success.
 */

const DISK_DELIVERABLE_HEADING_RE = /^#{1,6}\s+(?:summary|problem|rework\s*response|approach|changes|verification|risks)\s*$/i;

function cleanDiskReadyLine(raw: unknown, maxChars: number): string | undefined {
	if (typeof raw !== "string") return undefined;
	const collapsed = redactCommandSecrets(raw)
		.replace(/\r?\n+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!collapsed) return undefined;
	return clipText(collapsed, maxChars, "…");
}

function compactDiskReadySnippet(raw: unknown, maxChars: number): string | undefined {
	if (typeof raw !== "string") return undefined;
	const lines = redactCommandSecrets(raw)
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !DISK_DELIVERABLE_HEADING_RE.test(line))
		.map((line) => line.replace(/^[-*•]+\s+/, "").replace(/^#{1,6}\s+/, "").trim())
		.filter(Boolean);
	if (lines.length === 0) return undefined;
	return clipText(lines[0]!.replace(/\s+/g, " "), maxChars, "…");
}

function resolveDiskTaskWorktreeConflict(
	ordonRoot: string,
	taskId: string,
	memberDir?: string,
): string | undefined {
	const rel = worktreeIndexFileRel(taskId);
	const indexFile = rel ? join(ordonRoot, rel) : "";
	// Non-blocking read: a FIFO/special placeholder at the index entry counts as missing.
	const indexText = indexFile ? readRegularFileSync(indexFile) : undefined;
	if (indexText !== undefined) {
		try {
			const rec = JSON.parse(indexText) as { path?: unknown; kind?: unknown };
			if (rec.kind === "department") return undefined;
			if (typeof rec.path === "string" && rec.path.trim()) {
				const candidate = diskStatePathInside(ordonRoot, rec.path.trim());
				if (candidate && existsSync(candidate)) return fastWorktreeConflictMarker(candidate);
			}
		} catch {
			// Best-effort conflict inspection must never block get_task.
		}
	}
	if (memberDir) {
		const candidate = diskMemberPathInside(ordonRoot, join(memberDir, "worktrees", taskId));
		if (candidate && existsSync(candidate)) return fastWorktreeConflictMarker(candidate);
	}
	return undefined;
}

/**
 * A member-scoped path that must stay real-path inside the team's `members/` root (mirrors Host
 * `memberScopedPath`/`pathWithinMembers`): a leaf or parent symlink pointing outside the team state returns
 * `undefined`, so a disk-side read treats the file/directory as absent instead of following it.
 */

export function formatDiskAge(ms: number): string {
	const sec = Math.max(0, Math.floor(ms / 1_000));
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	if (min < 60) return `${min}m${sec % 60 ? `${sec % 60}s` : ""}`;
	const hr = Math.floor(min / 60);
	return `${hr}h${min % 60 ? `${min % 60}m` : ""}`;
}

export function formatDiskReadyQueue(ordonRoot: string, delegated: readonly DiskTaskRecord[]): string {
	if (delegated.length === 0) return "[READY]\n(no tasks awaiting acceptance or blocked)";
	const diskTeam = readDiskTeamJson(ordonRoot);
	const members = diskTeam.members ?? {};
	const memberDirOf = createDiskMemberDirResolver(ordonRoot, diskTeam);

	const statusCache = new Map<string, { state?: string; taskId?: string; note?: string } | undefined>();
	const statusOf = (name: string): { state?: string; taskId?: string; note?: string } | undefined => {
		if (statusCache.has(name)) return statusCache.get(name);
		let status: { state?: string; taskId?: string; note?: string } | undefined;
		const memberDir = memberDirOf(name);
		const file = memberDir ? diskMemberPathInside(ordonRoot, join(memberDir, "status.json")) : undefined;
		if (file) {
			// Non-blocking read: a FIFO/special placeholder at status.json counts as no status.
			const statusText = readRegularFileSync(file);
			if (statusText !== undefined) {
				try {
					const parsed = JSON.parse(statusText) as { state?: unknown; taskId?: unknown; note?: unknown };
					status = {
						...(typeof parsed.state === "string" ? { state: parsed.state } : {}),
						...(typeof parsed.taskId === "string" ? { taskId: parsed.taskId } : {}),
						...(typeof parsed.note === "string" ? { note: parsed.note } : {}),
					};
				} catch {
					// Best-effort status read.
				}
			}
		}
		statusCache.set(name, status);
		return status;
	};

	const blocked: Array<{ line: string; priority: number; createdAt: number }> = [];
	const accept: Array<{ line: string; createdAt: number }> = [];
	const reviewing: Array<{ line: string; createdAt: number }> = [];
	const waitingDeps: Array<{ line: string; createdAt: number }> = [];

	const activeReviewsBySubject = new Map<string, DiskTaskRecord[]>();
	for (const rec of delegated) {
		const subjectId = typeof rec.reviewOf === "string" ? rec.reviewOf.trim() : "";
		if (!subjectId) continue;
		const rState = rec.state ?? "active";
		if ((rState !== "active" && rState !== "queued") || rec.reportedDone === true) continue;
		let list = activeReviewsBySubject.get(subjectId);
		if (!list) {
			list = [];
			activeReviewsBySubject.set(subjectId, list);
		}
		list.push(rec);
	}
	const nowMs = Date.now();
	const VERDICT_PREFIX_RE =
		/^(?:changes[\s_-]+required|needs[\s_-]+changes|request(?:ed)?[\s_-]+changes|rejected|not[\s_-]+accepted|gaps[\s_-]+found|missing[\s_-]+gaps|accepted|approved|lgtm|pass(?:ed)?|fail(?:ed)?|需修改|需要修改|打回|不通过|存在缺口|发现缺口|审查通过|验收通过|通过)\s*[:：\-—–·]?\s*/i;

	const workflows = readDiskWorkflows(ordonRoot);
	for (const rec of delegated) {
		const taskId = typeof rec.taskId === "string" ? rec.taskId.trim() : "";
		const target = typeof rec.target === "string" ? rec.target.trim() : "";
		if (!taskId || !target) continue;
		const state = rec.state ?? "active";
		const createdAt = typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? rec.createdAt : 0;
		const wfId = typeof rec.workflowId === "string" ? rec.workflowId.trim() : "";
		const cls = classifyWorkflowStepRow(rec, wfId ? workflows[wfId] : undefined);
		if (cls.suppressedFromQueues) continue;
		const isAutoClosingTask =
			(typeof rec.reviewOf === "string" && rec.reviewOf.trim() !== "") ||
			Boolean(wfId) ||
			members[target]?.role === "explorer";
		if (isAutoClosingTask && state === "pending_review" && rec.reportedDone === true && !cls.isFailedPending) {
			continue;
		}
		const label =
			cleanDiskReadyLine(rec.title, 28) ??
			cleanDiskReadyLine(resolveTaskGoal(rec) || rec.text, 28);
		const memberInfo = members[target];
		const conflict = resolveDiskTaskWorktreeConflict(ordonRoot, taskId, memberDirOf(target));
		const liveStatus = statusOf(target);
		const stalledNote =
			(liveStatus?.state === "stuck" || liveStatus?.state === "dead") &&
			(!liveStatus.taskId || liveStatus.taskId === taskId)
				? liveStatus.note?.trim() || (liveStatus.state === "dead" ? "process exited" : "no progress")
				: undefined;

		if (rec.waitingDependency === true) {
			const depBlock = normalizeDependencyBlockLenient(rec.dependencyBlock);
			if (depBlock) {
				const reason = cleanDiskReadyLine(depBlock.reason, 60) ?? "upstream dependency blocked";
				const cols = [taskId, target, ...(label ? [label] : []), `dependency blocked: ${reason}`];
				blocked.push({ line: `  ${cols.join("  ")}`, priority: 1, createdAt });
			} else {
				const deps = normalizeTaskDependenciesLenient(rec.dependsOn);
				if (deps) {
					waitingDeps.push({ line: `  ${taskId} -> ${formatDependencySummary(deps)}`, createdAt });
				}
			}
			continue;
		}

		let blockReason: string | undefined;
		let priority = 99;
		if (conflict) {
			blockReason = `git conflict (${conflict})`;
			priority = 0;
		} else if (cls.isFailedPending) {
			blockReason = compactDiskReadySnippet(rec.lastReportText, 60) ?? "turn failed";
			priority = 1;
		} else if ((state === "active" || state === "queued") && typeof rec.lastBlockerText === "string" && rec.lastBlockerText.trim()) {
			const note = cleanDiskReadyLine(rec.lastBlockerText, 60);
			if (note) {
				blockReason = `blocker: ${note}`;
				priority = 2;
			}
		} else if ((state === "active" || state === "queued") && rec.reportedDone !== true && stalledNote) {
			const note = cleanDiskReadyLine(stalledNote, 60);
			if (note) {
				blockReason = `stalled: ${note}`;
				priority = 3;
			}
		}

		if (blockReason) {
			const cols = [taskId, target, ...(label ? [label] : []), blockReason];
			blocked.push({ line: `  ${cols.join("  ")}`, priority, createdAt });
			continue;
		}

		if (state === "pending_review") {
			const versionTag =
				typeof rec.deliverableVersion === "number" && rec.deliverableVersion >= 1
					? `v${Math.floor(rec.deliverableVersion)}`
					: typeof rec.reworkCount === "number" && rec.reworkCount >= 1
						? `r${Math.floor(rec.reworkCount)}`
						: undefined;
			const activeReviews = activeReviewsBySubject.get(taskId);
			if (activeReviews && activeReviews.length > 0) {
				const reviewerTag = activeReviews
					.slice(0, 2)
					.map((r) => {
						const started = typeof r.createdAt === "number" && Number.isFinite(r.createdAt) ? r.createdAt : nowMs;
						return `${r.target ?? "?"} · ${formatDiskAge(nowMs - started)}`;
					})
					.join(", ") + (activeReviews.length > 2 ? `, +${activeReviews.length - 2}` : "");
				const cols = [
					taskId,
					target,
					...(label ? [label] : []),
					...(versionTag ? [versionTag] : []),
					reviewerTag,
				];
				reviewing.push({ line: `  ${cols.join("  ")}`, createdAt });
				continue;
			}

			const rv = rec.reviewVerdict;
			const liveVerdict =
				rv &&
				typeof rv.status === "string" &&
				typeof rv.reviewer === "string" &&
				rv.reviewer.trim() &&
				(rv.forVersion === undefined || rec.deliverableVersion === undefined || rv.forVersion === rec.deliverableVersion)
					? rv
					: undefined;
			if (liveVerdict && (liveVerdict.status === "changes_required" || liveVerdict.status === "gaps_found")) {
				const prefix =
					liveVerdict.status === "changes_required"
						? `changes required by ${liveVerdict.reviewer!.trim()}`
						: `gaps found by ${liveVerdict.reviewer!.trim()}`;
				const stripped = typeof liveVerdict.summary === "string"
					? liveVerdict.summary.replace(VERDICT_PREFIX_RE, "").trim()
					: "";
				const detail = cleanDiskReadyLine(stripped, 48);
				const cols = [
					taskId,
					target,
					...(label ? [label] : []),
					...(versionTag ? [versionTag] : []),
					detail ? `${prefix}: ${detail}` : prefix,
				];
				blocked.push({ line: `  ${cols.join("  ")}`, priority: 2, createdAt });
				continue;
			}

			let modeTag: string;
			if (
				rec.deliverableDiffStat &&
				typeof rec.deliverableDiffStat.files === "number" &&
				typeof rec.deliverableDiffStat.added === "number" &&
				typeof rec.deliverableDiffStat.deleted === "number"
			) {
				const { files, added, deleted, binary } = rec.deliverableDiffStat;
				const binCount = typeof binary === "number" && binary > 0 ? Math.floor(binary) : 0;
				if (files === 0 && added === 0 && deleted === 0 && !binCount) modeTag = "wt:clean";
				else if (added === 0 && deleted === 0 && binCount) modeTag = `wt:${binCount}bin`;
				else modeTag = `wt:+${added}/-${deleted}${binCount ? `(${binCount}bin)` : ""}`;
			} else if (rec.worktreeBranch) {
				modeTag = "[wt]";
			} else if (memberInfo?.role === "reviewer") {
				modeTag = "[review]";
			} else {
				modeTag = "[no-wt]";
			}
			const verdictTag =
				liveVerdict?.status === "accepted"
					? `Review passed (${liveVerdict.reviewer!.trim()})`
					: liveVerdict?.status === "reviewed"
						? `Reviewed (${liveVerdict.reviewer!.trim()})`
						: undefined;
			const evidence =
				cleanDiskReadyLine(rec.deliverableVerifySummary, 52) ??
				compactDiskReadySnippet(rec.lastReportText, 52);
			const cols = [
				taskId,
				target,
				...(label ? [label] : []),
				...(versionTag ? [versionTag] : []),
				modeTag,
				...(verdictTag ? [verdictTag] : []),
				...(evidence ? [evidence] : []),
			];
			accept.push({ line: `  ${cols.join("  ")}`, createdAt });
		}
	}

	if (blocked.length === 0 && accept.length === 0 && reviewing.length === 0 && waitingDeps.length === 0) {
		return "[READY]\n(no tasks awaiting acceptance or blocked)";
	}
	blocked.sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);
	accept.sort((a, b) => a.createdAt - b.createdAt);
	reviewing.sort((a, b) => a.createdAt - b.createdAt);
	waitingDeps.sort((a, b) => a.createdAt - b.createdAt);
	const lines: string[] = [];
	if (blocked.length > 0 || accept.length > 0 || reviewing.length > 0) {
		lines.push("[READY]");
		if (blocked.length > 0) {
			lines.push(`BLOCKED (${blocked.length})`);
			for (const row of blocked) lines.push(row.line);
		}
		if (accept.length > 0) {
			lines.push(`ACCEPT (${accept.length})`);
			for (const row of accept) lines.push(row.line);
		}
		if (reviewing.length > 0) {
			lines.push(`REVIEWING (${reviewing.length})`);
			for (const row of reviewing) lines.push(row.line);
		}
	}
	if (waitingDeps.length > 0) {
		if (lines.length > 0) lines.push("");
		lines.push("[WAITING DEPENDENCY]");
		for (const row of waitingDeps) lines.push(row.line);
	}
	return lines.join("\n");
}


function formatDiskMergeReadyFinishItems(
	rows: readonly { taskId: string; workflowId?: string; hasWorktree: boolean }[],
): string {
	const workflows = new Map<string, boolean>();
	for (const row of rows) {
		const wfId = row.workflowId?.trim() || row.taskId;
		workflows.set(wfId, (workflows.get(wfId) ?? false) || row.hasWorktree);
	}
	const entries = [...workflows.entries()].slice(0, 5);
	const sample = entries
		.map(([wfId, hasWorktree]) => (hasWorktree ? `{ wfId: "${wfId}", merge: true }` : `{ wfId: "${wfId}" }`))
		.join(", ");
	return `${sample}${workflows.size > 5 ? ", ..." : ""}`;
}

export function formatDiskDecisionsQueue(ordonRoot: string, delegated: readonly DiskTaskRecord[]): string {
	const { members, memberDirOf } = readDiskTeamMemberMeta(ordonRoot);
	const mergeReady: Array<{ taskId: string; workflowId?: string; hasWorktree: boolean; line: string; createdAt: number }> = [];
	const rework: Array<{ line: string; createdAt: number }> = [];
	const needsDecision: Array<{ line: string; priority: number; createdAt: number }> = [];
	let activeCount = 0;
	let reviewingCount = 0;
	let waitingDepCount = 0;

	const activeReviewSubjects = new Set<string>();
	for (const rec of delegated) {
		if (
			(rec.state === "active" || rec.state === "queued") &&
			rec.reportedDone !== true &&
			typeof rec.reviewOf === "string" &&
			rec.reviewOf.trim()
		) {
			activeReviewSubjects.add(rec.reviewOf.trim());
		}
	}

	const workflows = readDiskWorkflows(ordonRoot);
	for (const rec of delegated) {
		const taskId = typeof rec.taskId === "string" ? rec.taskId : "";
		if (!taskId) continue;
		const target = typeof rec.target === "string" ? rec.target : "?";
		const createdAt = typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? rec.createdAt : 0;
		const wfId = typeof rec.workflowId === "string" ? rec.workflowId.trim() : "";
		const cls = classifyWorkflowStepRow(rec, wfId ? workflows[wfId] : undefined);
		if (cls.suppressedFromQueues) continue;
		const label = cleanDiskReadyLine(deriveTaskTitle(rec.title, String(rec.text ?? "")), 28);
		const isLinkedReview = typeof rec.reviewOf === "string" && rec.reviewOf.trim() !== "";
		// Mirrors foreground `isAutoClosingDelivered`: a delivered linked review, workflow step, or explorer hides until
		// auto-close settles, unless its turn failed (then it must surface as a decision).
		if (
			(isLinkedReview || Boolean(wfId) || members[target]?.role === "explorer") &&
			rec.state === "pending_review" &&
			rec.reportedDone === true &&
			!cls.isFailedPending
		) {
			continue;
		}

		if (rec.waitingDependency === true) {
			const depBlock = normalizeDependencyBlockLenient(rec.dependencyBlock);
			if (depBlock) {
				const reason = cleanDiskReadyLine(depBlock.reason, 56) ?? "dependency blocked";
				needsDecision.push({
					line: `  ${[taskId, target, ...(label ? [label] : []), `dependency: ${reason}`].join("  ")}`,
					priority: 2,
					createdAt,
				});
			} else {
				waitingDepCount += 1;
			}
			continue;
		}
		// Linked review tasks in progress count under `reviewing` rather than actionable merge items; other linked
		// review states (failed pending_review) fall through to the same decision handling as ordinary tasks.
		if (isLinkedReview && (rec.state === "active" || rec.state === "queued")) {
			reviewingCount += 1;
			continue;
		}

		const conflict = resolveDiskTaskWorktreeConflict(ordonRoot, taskId, memberDirOf(target));
		if (conflict) {
			needsDecision.push({
				line: `  ${[taskId, target, ...(label ? [label] : []), `git conflict (${conflict})`].join("  ")}`,
				priority: 0,
				createdAt,
			});
			continue;
		}

		const liveVerdict =
			rec.reviewVerdict &&
			typeof rec.reviewVerdict.status === "string" &&
			(rec.reviewVerdict.forVersion === undefined ||
				rec.deliverableVersion === undefined ||
				rec.reviewVerdict.forVersion === rec.deliverableVersion)
				? rec.reviewVerdict
				: undefined;

		if ((rec.state === "active" || rec.state === "queued") && typeof rec.lastBlockerText === "string" && rec.lastBlockerText.trim()) {
			const note = cleanDiskReadyLine(rec.lastBlockerText, 56) ?? "blocked";
			needsDecision.push({
				line: `  ${[taskId, target, ...(label ? [label] : []), `blocker: ${note}`].join("  ")}`,
				priority: 1,
				createdAt,
			});
			continue;
		}

		if (rec.state === "pending_review") {
			if (cls.isFailedPending) {
				const reason = compactDiskReadySnippet(rec.lastReportText, 56) ?? "turn failed";
				needsDecision.push({
					line: `  ${[taskId, target, ...(label ? [label] : []), reason].join("  ")}`,
					priority: 1,
					createdAt,
				});
				continue;
			}
			if (activeReviewSubjects.has(taskId)) {
				continue;
			}
			if (liveVerdict?.status === "changes_required" || liveVerdict?.status === "gaps_found") {
				const summary = cleanDiskReadyLine(liveVerdict.summary, 52);
				const reason = `${liveVerdict.status}${summary ? `: ${summary}` : ""}`;
				rework.push({
					line: `  ${[taskId, target, ...(label ? [label] : []), reason].join("  ")}`,
					createdAt,
				});
				continue;
			}

			const badges: string[] = [];
			if (liveVerdict?.status === "accepted" || liveVerdict?.status === "reviewed") {
				badges.push("✓ review");
			}
			const hasWorktree = Boolean(rec.worktreeBranch);
			if (badges.length === 0) badges.push(hasWorktree ? "[wt]" : "[no-wt]");
			else if (hasWorktree) badges.push("[wt]");
			mergeReady.push({
				taskId,
				...(typeof rec.workflowId === "string" && rec.workflowId.trim() ? { workflowId: rec.workflowId.trim() } : {}),
				hasWorktree,
				line: `  ${[taskId, target, ...(label ? [label] : []), badges.join(" ")].join("  ")}`,
				createdAt,
			});
			continue;
		}
		if (rec.state === "active" || rec.state === "queued") activeCount += 1;
	}

	const inProgTotal = activeCount + reviewingCount + waitingDepCount;
	const ipParts: string[] = [];
	if (activeCount > 0) ipParts.push(`${activeCount} active`);
	if (reviewingCount > 0) ipParts.push(`${reviewingCount} reviewing`);
	if (waitingDepCount > 0) ipParts.push(`${waitingDepCount} waiting-dep`);

	if (mergeReady.length === 0 && rework.length === 0 && needsDecision.length === 0) {
		return inProgTotal > 0
			? `[DECISIONS]\n(no pending decisions)\nIN PROGRESS  ${inProgTotal} (${ipParts.join(" · ")})`
			: "[DECISIONS]\n(no pending decisions or in-progress tasks)";
	}
	mergeReady.sort((a, b) => a.createdAt - b.createdAt);
	rework.sort((a, b) => a.createdAt - b.createdAt);
	needsDecision.sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);

	const lines: string[] = ["[DECISIONS]"];
	if (mergeReady.length > 0) {
		lines.push(`MERGE READY (${mergeReady.length})`);
		for (const row of mergeReady) lines.push(row.line);
		if (mergeReady.length >= 2) {
			lines.push(`  -> finish_wf({ items: [${formatDiskMergeReadyFinishItems(mergeReady)}] })`);
		}
	}
	if (rework.length > 0) {
		lines.push(`REWORK (${rework.length})`);
		for (const row of rework) lines.push(row.line);
	}
	if (needsDecision.length > 0) {
		lines.push(`NEEDS DECISION (${needsDecision.length})`);
		for (const row of needsDecision) lines.push(row.line);
	}
	if (inProgTotal > 0) {
		lines.push(`IN PROGRESS  ${inProgTotal} (${ipParts.join(" · ")})`);
	}
	return lines.join("\n");
}

function sessionContextWindowOf(
	sessionPath: string,
	resolveContextWindow: (provider: string, modelId: string) => number | undefined,
): number | undefined {
	// Non-blocking read: a FIFO/special placeholder at the session path counts as no telemetry.
	const raw = readRegularFileSync(sessionPath);
	if (raw === undefined) return undefined;
	let latest: { provider: string; modelId: string } | undefined;
	for (const line of raw.split(/\r?\n/)) {
		if (!line.includes('"model_change"')) continue;
		try {
			const rec = JSON.parse(line) as { type?: unknown; provider?: unknown; modelId?: unknown };
			if (rec.type === "model_change" && typeof rec.provider === "string" && typeof rec.modelId === "string") {
				latest = { provider: rec.provider, modelId: rec.modelId };
			}
		} catch {
			// Skip half-written or corrupt JSONL lines.
		}
	}
	if (!latest) return undefined;
	const window = resolveContextWindow(latest.provider, latest.modelId);
	return typeof window === "number" && Number.isFinite(window) && window > 0 ? Math.floor(window) : undefined;
}

export function formatDiskMemberProfiles(
	ordonRoot: string,
	memberName: string,
	role: string,
	filter?: { member?: string; module?: string; detailed?: boolean },
	resolveContextWindow?: (provider: string, modelId: string) => number | undefined,
): string {
	const store = readMemberProfilesFromRoot(ordonRoot);
	interface DiskTeamMember {
		name?: string;
		codename?: string;
		role?: string;
		department?: string;
		generation?: number;
		temporary?: boolean;
		sessionFile?: string;
	}
	const diskTeam = readDiskTeamJson(ordonRoot);
	const members: Record<string, DiskTeamMember> = diskTeam.members ?? {};
	const memberDirOf = createDiskMemberDirResolver(ordonRoot, diskTeam);
	// `loadTeam` already trimmed department names/parents and aligned the manager seats.
	const depts = (diskTeam.departments ?? []).map((d) => ({
		name: (d.name ?? "").trim(),
		manager: typeof d.manager === "string" ? d.manager.trim() : "",
		parent: typeof d.parent === "string" ? d.parent.trim() : "",
	}));

	const liveStatusOf = (name: string): string => {
		const memberDir = memberDirOf(name);
		const file = memberDir ? diskMemberPathInside(ordonRoot, join(memberDir, "status.json")) : undefined;
		if (file) {
			// Non-blocking read: a FIFO/special placeholder at status.json counts as idle.
			const statusText = readRegularFileSync(file);
			if (statusText !== undefined) {
				try {
					const parsed = JSON.parse(statusText) as { state?: unknown };
					if (parsed.state === "running") return "busy";
					if (parsed.state === "waiting" || parsed.state === "stuck" || parsed.state === "dead") return parsed.state;
				} catch {
					// ignore corrupt status file
				}
			}
		}
		return "idle";
	};

	const deptMap = new Map(depts.map((d) => [d.name, d]));
	const isDescendant = (candidate: string | undefined, ancestor: string): boolean => {
		const start = candidate?.trim();
		if (!start) return false;
		const seen = new Set<string>([start]);
		let cursor = deptMap.get(start)?.parent;
		while (cursor && !seen.has(cursor)) {
			if (cursor === ancestor) return true;
			seen.add(cursor);
			cursor = deptMap.get(cursor)?.parent;
		}
		return false;
	};

	const toSubject = (name: string, m: DiskTeamMember): ProfileSubject => {
		const mRole = m.role || "worker";
		const mDept = (m.department ?? "").trim();
		const mGeneration = typeof m.generation === "number" && m.generation >= 1 ? Math.floor(m.generation) : 1;
		let deptModules: ProfileSubject["deptModules"];
		if (mRole === "manager" && mDept) {
			const subtree = Object.entries(members)
				.filter(([, other]) => {
					const od = (other.department ?? "").trim();
					return od === mDept || (Boolean(od) && isDescendant(od, mDept));
				})
				.map(([otherName, other]) => ({
					name: otherName,
					generation: typeof other.generation === "number" && other.generation >= 1 ? Math.floor(other.generation) : 1,
				}));
			const agg = aggregateDepartmentModules(store, subtree);
			if (Object.keys(agg).length > 0) deptModules = agg;
		}
		let sessionContext: ProfileSubject["sessionContext"];
		// `loadTeam` already normalized the recorded session path (a recorded in-`members/` file such as
		// `members/<dir>/alt.jsonl` is preserved; legacy flat/contested/retired recordings resolve to canonical).
		const sessionRel = typeof m.sessionFile === "string" && m.sessionFile.trim() ? m.sessionFile.trim() : undefined;
		const sessionPath = sessionRel ? resolve(ordonRoot, sessionRel) : undefined;
		if (sessionPath) {
			try {
				const contextWindow = resolveContextWindow ? sessionContextWindowOf(sessionPath, resolveContextWindow) : undefined;
				sessionContext = inspectMemberSessionContext(sessionPath, contextWindow !== undefined ? { contextWindow } : undefined);
			} catch {
				sessionContext = undefined;
			}
		}
		return {
			name,
			codename: m.codename?.trim() || name,
			role: mRole,
			...(mDept ? { department: mDept } : {}),
			generation: mGeneration,
			...(m.temporary === true ? { temporary: true } : {}),
			liveStatus: liveStatusOf(name),
			...(sessionContext ? { sessionContext } : {}),
			...(deptModules ? { deptModules } : {}),
		};
	};

	const memberQuery = filter?.member?.trim();
	const findByNameOrCodename = (q: string): [string, DiskTeamMember] | undefined => {
		if (members[q]) return [q, members[q]!];
		const lower = q.toLowerCase();
		for (const [k, m] of Object.entries(members)) {
			if (k.toLowerCase() === lower || (m.codename && m.codename.trim().toLowerCase() === lower)) {
				return [k, m];
			}
		}
		return undefined;
	};

	if (role !== "manager") {
		const selfRec = members[memberName] ?? { name: memberName, codename: memberName, role };
		if (memberQuery) {
			const matched = findByNameOrCodename(memberQuery);
			if (!matched || matched[0] !== memberName) {
				return `${PROFILE_DIRECT_CHAIN_PREFIX}only managers and boss can inspect other members' profiles.`;
			}
		}
		return formatMemberProfilesView([toSubject(memberName, selfRec)], store, {
			moduleFilter: filter?.module,
			detailed: Boolean(memberQuery || filter?.detailed),
			lang: "en",
		});
	}

	if (!members[memberName]) {
		// team.json is missing or unreadable (or no longer lists this manager): fall back to self-only view.
		const selfRec: DiskTeamMember = { name: memberName, codename: memberName, role };
		if (memberQuery && memberQuery.toLowerCase() !== memberName.toLowerCase()) {
			return `${PROFILE_NOT_FOUND_PREFIX}${memberQuery}`;
		}
		return formatMemberProfilesView([toSubject(memberName, selfRec)], store, {
			moduleFilter: filter?.module,
			detailed: Boolean(memberQuery || filter?.detailed),
			lang: "en",
		});
	}

	const myDept = (members[memberName]?.department ?? "").trim();
	const actingVacant = actingVacantDeptsOf(ordonRoot, memberName, role);
	const directSubManagers = new Set<string>();
	for (const d of depts) {
		if ((d.parent ?? "") !== myDept || !d.manager) continue;
		const lead = members[d.manager];
		if (lead && lead.role === "manager" && (lead.department ?? "").trim() === d.name) {
			directSubManagers.add(d.manager);
		}
	}

	const visibleEntries: Array<[string, DiskTeamMember]> = [];
	const visibleNames = new Set<string>();
	for (const [otherName, m] of Object.entries(members)) {
		if (otherName === memberName) continue;
		const otherDept = (m.department ?? "").trim();
		const isDirectReport = Boolean(myDept) && otherDept === myDept;
		const isDirectSubMgr = directSubManagers.has(otherName);
		const isActingDown = Boolean(otherDept) && actingVacant.has(otherDept);
		if (isDirectReport || isDirectSubMgr || isActingDown) {
			visibleNames.add(otherName);
			visibleEntries.push([otherName, m]);
		}
	}

	if (memberQuery) {
		const matched = findByNameOrCodename(memberQuery);
		if (!matched) {
			return `${PROFILE_NOT_FOUND_PREFIX}${memberQuery}`;
		}
		const [targetName, targetRec] = matched;
		if (targetName !== memberName && !visibleNames.has(targetName)) {
			return `${PROFILE_DIRECT_CHAIN_PREFIX}${targetRec.codename ?? targetName}(${targetName}) is outside your direct reporting scope.`;
		}
		return formatMemberProfilesView([toSubject(targetName, targetRec)], store, {
			moduleFilter: filter?.module,
			detailed: true,
			lang: "en",
		});
	}

	const roleRank = (r?: string) => (r === "manager" ? 0 : r === "worker" ? 1 : r === "reviewer" ? 2 : 3);
	visibleEntries.sort(
		([aName, a], [bName, b]) =>
			roleRank(a.role) - roleRank(b.role) ||
			(a.department ?? "").trim().localeCompare((b.department ?? "").trim()) ||
			aName.localeCompare(bName),
	);
	return formatMemberProfilesView(
		visibleEntries.map(([name, m]) => toSubject(name, m)),
		store,
		{ moduleFilter: filter?.module, detailed: Boolean(filter?.detailed), lang: "en" },
	);
}


export function attachDiskIntegrationPreview(
	ordonRoot: string,
	projectRoot: string | undefined,
	ownerDept: string,
	candidates: readonly WfIntegrationCandidate[],
	serialized?: GetWfJsonWorkflow[],
	options?: { emitWhenAllSkipped?: boolean; omitIndividual?: boolean },
): { json: GetWfJsonIntegrationPreview; text: string } | undefined {
	if (!projectRoot) return undefined;
	const entriesByWtId = new Map<
		string,
		{ taskId: string; path: string; branch: string; base: string; root: string; parentPath?: string }
	>();
	const { includedWfIds, includedWorktreeIds, wfIdByWorktreeId, skipped } = partitionIntegrationCandidates(
		candidates,
		(wf) => {
			const wtId = wf.worktreeId ?? wf.id;
			const entry = readDiskWorktreeIndexEntry(ordonRoot, wtId);
			if (!entry) return wf.worktreeId ? { kind: "worktree_missing" } : { kind: "no_worktree" };
			if (entry.kind === "department") return { kind: "department_worktree" };
			if (!entry.path || !entry.branch || !existsSync(entry.path)) return { kind: "worktree_missing" };
			const recId = entry.taskId ?? wtId;
			entriesByWtId.set(recId, {
				taskId: recId,
				path: entry.path,
				branch: entry.branch,
				base: entry.base ?? "",
				root: entry.root ?? projectRoot,
				...(entry.parentPath ? { parentPath: entry.parentPath } : {}),
			});
			return { kind: "integrable", worktreeId: recId };
		},
	);
	const deptWtInfo = ownerDept ? findDiskDeptWorktreeInfo(ordonRoot, ownerDept) : undefined;
	const hasDeptWt = Boolean(deptWtInfo && existsSync(deptWtInfo.path));
	if (includedWorktreeIds.length === 0) {
		if (options?.emitWhenAllSkipped && skipped.length > 0) {
			return buildNoIntegrableWorktreesAttachment(skipped, {
				mode: hasDeptWt ? "no-ff" : "squash",
				...(hasDeptWt && deptWtInfo?.branch ? { baseBranch: deptWtInfo.branch } : {}),
			});
		}
		return undefined;
	}
	const items = includedWorktreeIds.map((recId) => {
		const e = entriesByWtId.get(recId)!;
		return {
			id: recId,
			record: {
				taskId: e.taskId,
				path: e.path,
				branch: e.branch,
				base: e.base,
				root: e.root,
				...(e.parentPath ? { parentPath: e.parentPath } : {}),
				createdAt: 0,
			},
		};
	});
	// Same target/strategy resolution as the Host side and the real merge (parentPath → nested no-ff, else root squash).
	const plan = resolveIntegrationPreviewPlan({ items, fallbackTargetDir: projectRoot });
	const rawPreview = plan.ok
		? previewWorktreeIntegration({
				targetDir: plan.targetDir,
				items,
				...(plan.strategy ? { strategy: plan.strategy } : {}),
			})
		: unknownIntegrationPreview({ sequence: includedWorktreeIds, error: plan.error });
	const preview =
		rawPreview.verdict === "clean" && rawPreview.finalTreeSha
			? (() => {
					const baseRev = rawPreview.baseHead
						? `${rawPreview.baseBranch}@${rawPreview.baseHead.slice(0, 8)}`
						: rawPreview.baseBranch;
					const sourceRev =
						rawPreview.resolvedInputs && rawPreview.resolvedInputs.length > 0
							? rawPreview.resolvedInputs.map((i) => `${i.id}@${i.commit.slice(0, 8)}`).join(", ")
							: rawPreview.subjectId;
					const provenance = resolveDeliveryTreeProvenance({
						ordonRoot,
						resultTree: rawPreview.finalTreeSha,
						baseRevision: baseRev,
						sourceRevision: sourceRev,
						subjectIds: [
							...includedWorktreeIds,
							...includedWfIds,
							...(rawPreview.subjectId ? [rawPreview.subjectId] : []),
							...rawPreview.sequence,
							...(rawPreview.resolvedInputs?.map((i) => i.id) ?? []),
						],
					});
					const withProv = { ...rawPreview, provenance };
					withProv.text = formatIntegrationPreview(withProv);
					return withProv;
				})()
			: rawPreview;
	return buildSerializedIntegrationAttachment({
		preview,
		includedWfIds,
		wfIdByWorktreeId,
		skipped,
		...(serialized ? { serialized } : {}),
		...(options?.omitIndividual !== undefined ? { omitIndividual: options.omitIndividual } : {}),
	});
}

