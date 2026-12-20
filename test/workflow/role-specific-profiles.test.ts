import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import { hireMembers, saveTeam } from "../../src/team/team.js";
import { renderDeliverableBody } from "../../src/workflow/deliverable.js";
import { readWorkflowLedger } from "../../src/workflow/graph-store.js";
import {
	extractExplorerFindingsEvidence,
	extractPathMentionsFromText,
	formatMemberProfilesView,
	profileKey,
	profileStorageOf,
	readMemberProfiles,
	recordExplorerFindingAdopted,
	recordExplorerResetCost,
	recordManagerDepartmentOutcome,
	recordMemberTaskCompletion,
} from "../../src/workflow/member-profile.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { appendTaskHistory } from "../../src/workflow/task-history.js";

const tmpDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(async () => {
	while (runtimes.length > 0) {
		const rt = runtimes.pop()!;
		try {
			await rt.stopAndWait();
		} catch {
			// Ignore teardown errors.
		}
	}
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop()!;
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Ignore cleanup errors.
		}
	}
});

function freshDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
	tmpDirs.push(dir);
	return dir;
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

async function waitUntil(pred: () => boolean, timeoutMs = 8_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (pred()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

it("pure explorer findings extraction, store persistence, idempotency, and role-specific profile rendering", () => {
	const dir = freshDir("steward-role-prof-pure");
	const paths = stewardPaths(dir);
	const storage = profileStorageOf(paths);

	// 1) Explorer findings extraction splits unique vs cross-confirmed against sibling reviewer modules.
	const extracted = extractExplorerFindingsEvidence({
		independent: true,
		summary: "Changes Required: 2 high-priority issues found",
		risks: [
			"- P0: src/workflow/recovery.ts:120 loses pending acceptance on restart",
			"- P1: src/team/authz.ts:45 misses vacant department proxy check",
		].join("\n"),
		verification: "Reproduced via vitest run test/workflow/recovery.test.ts (exit code 1)",
		modules: ["workflow", "team"],
		siblingFlaggedModules: new Set(["team"]),
	});
	expect(extracted).toEqual({
		independent: true,
		confirmed: 2,
		highPriorityFirst: 1,
		unique: 1,
		crossConfirmed: 1,
		reproVerified: true,
		hasFindings: true,
	});

	// 2) Record Explorer completion, adoption (deduped), and reset cost.
	recordMemberTaskCompletion(storage, {
		taskId: "t-exp-1",
		target: "qing",
		generation: 1,
		role: "explorer",
		title: "Independent acceptance pass",
		finishedAt: Date.now(),
		reworkCount: 0,
		touchedFiles: ["src/workflow/recovery.ts", "src/team/authz.ts"],
		durationMs: 185_000,
		tokens: 24_000,
		explorerFindings: extracted,
	});
	recordExplorerFindingAdopted(storage, { explorer: "qing", generation: 1, followUpTaskId: "t-fix-1" });
	recordExplorerFindingAdopted(storage, { explorer: "qing", generation: 1, followUpTaskId: "t-fix-1" }); // duplicate ignored
	recordExplorerFindingAdopted(storage, { explorer: "qing", generation: 1, followUpTaskId: "t-fix-2" });
	recordExplorerResetCost(storage, { member: "qing", generation: 1, tokens: 1_800 });
	recordExplorerResetCost(storage, { member: "qing", generation: 1, chars: 4_000 }); // estimates 1000 tokens

	// 3) Record Manager department outcomes (even with 0 personal done tasks!).
	recordManagerDepartmentOutcome(storage, { manager: "mgr", generation: 1, kind: "dispatch", taskId: "t-sub-1" });
	recordManagerDepartmentOutcome(storage, { manager: "mgr", generation: 1, kind: "rework", taskId: "t-sub-1" });
	recordManagerDepartmentOutcome(storage, {
		manager: "mgr",
		generation: 1,
		kind: "resolved",
		taskId: "t-sub-1",
		durationMs: 120_000,
	});
	recordManagerDepartmentOutcome(storage, {
		manager: "mgr",
		generation: 1,
		kind: "resolved",
		taskId: "t-sub-1",
		durationMs: 999_000,
	}); // duplicate taskId ignored
	recordManagerDepartmentOutcome(storage, {
		manager: "mgr",
		generation: 1,
		kind: "resolved",
		taskId: "t-sub-2",
		durationMs: 180_000,
	});
	recordManagerDepartmentOutcome(storage, { manager: "mgr", generation: 1, kind: "escalated_to_boss", taskId: "t-sub-3" });
	recordManagerDepartmentOutcome(storage, { manager: "mgr", generation: 1, kind: "post_merge_regression", taskId: "t-reg-1" });

	const store = readMemberProfiles(paths.memberProfiles);
	const expProfile = store.profiles[profileKey("qing", 1)]!;
	expect(expProfile.explorerStats).toMatchObject({
		independentCount: 1,
		confirmedFindingsCount: 2,
		highPriorityFirstCount: 1,
		uniqueFindingsCount: 1,
		crossConfirmedCount: 1,
		reproVerifiedCount: 1,
		reproTotalCount: 1,
		adoptedCount: 2,
		resetCount: 2,
		resetTokensTotal: 2_800,
	});

	const mgrProfile = store.profiles[profileKey("mgr", 1)]!;
	expect(mgrProfile.managerStats).toMatchObject({
		deptResolvedCount: 2,
		escalatedToBossCount: 1,
		deptInternalReworkCount: 1,
		postMergeRegressionCount: 1,
		savedBossOpsCount: 4,
	});

	// 4) Formatted profile output (en + zh, detailed + compact).
	const expEn = formatMemberProfilesView(
		[{ name: "qing", codename: "Qing", role: "explorer", generation: 1 }],
		store,
		{ detailed: true, lang: "en" },
	);
	expect(expEn).toContain("independent runs: 1");
	expect(expEn).toContain("confirmed findings: 2");
	expect(expEn).toContain("first P0/P1: 1");
	expect(expEn).toContain("unique: 1");
	expect(expEn).toContain("cross-confirmed: 1");
	expect(expEn).toContain("adopted: 2/2");
	expect(expEn).toContain("repro verified: 1/1");
	expect(expEn).toContain("reset cost:");

	const mgrEn = formatMemberProfilesView(
		[{ name: "mgr", codename: "Mgr", role: "manager", department: "eng", generation: 1 }],
		store,
		{ detailed: true, lang: "en" },
	);
	expect(mgrEn).toContain("department leadership:");
	expect(mgrEn).toContain("internal resolution: 2/3 (67%)");
	expect(mgrEn).toContain("escalated to boss: 1");
	expect(mgrEn).toContain("internal reworks: 1");
	expect(mgrEn).toContain("post-merge regressions: 1");
	expect(mgrEn).toContain("boss ops saved: 4");
	expect(mgrEn).toContain("dept median duration: 2m30s (n=2)");

	const mgrCompact = formatMemberProfilesView(
		[{ name: "mgr", codename: "Mgr", role: "manager", department: "eng", generation: 1 }],
		store,
		{ detailed: false, lang: "en" },
	);
	expect(mgrCompact).toContain("dept resolved: 2/3 (67%)");
	expect(mgrCompact).toContain("boss ops saved: 4");
});

it("E2E runtime attribution: Explorer independent acceptance + followUpOf adoption + reset cost, and Manager department ops", async () => {
	const dir = freshDir("steward-role-prof-e2e");
	const paths = stewardPaths(dir);
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-role-prof",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	runtimes.push(rt);
	hireMembers(rt.team, paths, [
		{ name: "qing", codename: "Qing", role: "explorer", department: "" },
		{ name: "hai", codename: "Hai", role: "worker", department: "" },
		{ name: "mgr", codename: "Mgr", role: "manager", department: "eng" },
		{ name: "yan", codename: "Yan", role: "worker", department: "eng" },
	]);
	saveTeam(paths, rt.team);
	rt.reload();

	// Seed a prior reviewer finding on `team` under the same root task so Explorer's finding on `team` is cross-confirmed
	// while its finding on `workflow` is unique + first P0/P1.
	const rootTask = await rt.createTask("boss", "Audit release", undefined, "user");
	appendTaskHistory(paths, {
		version: 1,
		taskId: "t-prev-rev",
		assigner: "boss",
		assignerLabel: "boss",
		target: "lin",
		targetLabel: "Lin",
		targetRole: "reviewer",
		targetGeneration: 1,
		department: "",
		parentTaskId: rootTask.taskId,
		rootTaskId: rootTask.taskId,
		text: "Review team auth",
		outcome: "done",
		createdAt: Date.now() - 5000,
		finishedAt: Date.now() - 1000,
		durationMs: 4000,
		closedBy: "lin",
		closedByLabel: "Lin",
		reportPath: join(paths.root, "prev-rev.md"),
		reworkCount: 0,
		touchedFiles: ["src/team/authz.ts"],
		summary: "Changes Required: missing proxy check in src/team/authz.ts",
	});

	const gates = new Map<string, ReturnType<typeof deferred<{ status: "done" | "failed"; text: string }>>>();
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 2_400, fellBack: false });
	rt.pool.runTask = async (name) => {
		const g = deferred<{ status: "done" | "failed"; text: string }>();
		gates.set(name, g);
		return await g.promise;
	};
	rt.start();

	// 1) Explorer runs independent acceptance pass and surfaces 2 findings across workflow (unique) & team (cross-confirmed).
	const expTask = await rt.createTask("qing", "Independent release audit", undefined, undefined, {
		parentTaskId: rootTask.taskId,
		independent: true,
		files: ["src/workflow/recovery.ts", "src/team/authz.ts"],
	});
	await waitUntil(() => gates.has("qing"), 5_000, "qing start");
	const expFields = {
		summary: "Changes Required: 2 blocking defects found",
		risks: "- P0: src/workflow/recovery.ts:40 drops state\n- P1: src/team/authz.ts:22 skips vacant proxy",
		verification: "Reproduced via vitest run test/workflow/recovery.test.ts (failed)",
	};
	const expDelRes = await rt.handleMemberRpc("qing", {
		kind: "deliver",
		requestId: "exp-del-1",
		generation: 1,
		taskId: expTask.taskId,
		fields: expFields,
		body: renderDeliverableBody(expFields),
	});
	expect(expDelRes.ok, expDelRes.text).toBe(true);
	gates.get("qing")!.resolve({ status: "done", text: "done" });

	await waitUntil(
		() => (readMemberProfiles(paths.memberProfiles).profiles[profileKey("qing", 1)]?.explorerStats?.resetCount ?? 0) >= 1,
		5_000,
		"qing reset cost recorded",
	);

	// Boss creates a followUpOf fix task for hai and settles it done -> credits Explorer adoptedCount!
	const fixTask = await rt.createTask("hai", "Fix recovery state drop", undefined, undefined, {
		parentTaskId: rootTask.taskId,
		followUpOf: expTask.taskId,
		findingRef: "#1",
	});
	await waitUntil(() => gates.has("hai"), 5_000, "hai start");
	gates.get("hai")!.resolve({ status: "done", text: "fixed" });
	await waitUntil(() => rt.assignedTasks.get(fixTask.taskId)?.state === "pending_review", 5_000, "hai pending_review");
	await rt.finishTask("boss", fixTask.taskId, { outcome: "done" });

	const qingView = rt.getTaskText({ section: "profiles", member: "qing" });
	expect(qingView).toContain("independent runs: 1");
	expect(qingView).toContain("confirmed findings: 2");
	expect(qingView).toContain("unique: 1");
	expect(qingView).toContain("cross-confirmed: 1");
	expect(qingView).toContain("adopted: 1/2");
	expect(qingView).toContain("reset cost:");

	// 2) Manager dispatches and resolves a subordinate task, and the subordinate escalates critically to boss.
	const subTask = await rt.createTask("yan", "Build eng module", "mgr");
	await waitUntil(() => gates.has("yan"), 5_000, "yan start");
	(rt as unknown as {
		delivery: {
			deliverReport: (
				sender: { name: string; codename: string; role: string; department?: string; generation?: number },
				event: {
					kind: "report";
					generation: number;
					taskId: string;
					reportKind: "blocker";
					escalate: boolean;
					severity: "critical";
					reason: string;
					text: string;
				},
			) => void;
		};
	}).delivery.deliverReport(rt.team.members.yan!, {
		kind: "report",
		generation: 1,
		taskId: subTask.taskId,
		reportKind: "blocker",
		escalate: true,
		severity: "critical",
		reason: "urgent cross-dept outage",
		text: "Blocked by shared infra outage",
	});
	gates.get("yan")!.resolve({ status: "done", text: "fixed with tests" });
	await waitUntil(() => rt.assignedTasks.get(subTask.taskId)?.state === "pending_review", 5_000, "yan pending_review");
	await rt.finishTask("mgr", subTask.taskId, { outcome: "done" });

	const mgrView = rt.getTaskText({ section: "profiles", member: "mgr" });
	expect(mgrView).toContain("department leadership:");
	expect(mgrView).toContain("internal resolution: 1/2");
	expect(mgrView).toContain("escalated to boss: 1");
	expect(mgrView).toContain("boss ops saved: 2");
});

it("extracts explorer findings from body without double-counting and backfills reviewer/explorer role stats", () => {
	const dir = freshDir("steward-role-prof-regress");
	const paths = stewardPaths(dir);
	const storage = profileStorageOf(paths);

	const risks = "No behavior change in the default path.";
	const body = renderDeliverableBody({
		summary: "Changes Required: 2 high-priority issues found",
		risks,
		verification: [
			"- P0: src/workflow/recovery.ts:120 loses pending acceptance on restart",
			"- P1: src/team/authz.ts:45 misses vacant department proxy check",
		].join("\n"),
	});
	// Body findings count even when a non-empty risks field is also supplied, and repeated lines are deduped.
	const fromBody = extractExplorerFindingsEvidence({
		summary: "Changes Required: 2 high-priority issues found",
		risks,
		body,
		modules: ["workflow", "team"],
	});
	expect(fromBody).toMatchObject({
		confirmed: 2,
		highPriorityFirst: 2,
		unique: 2,
		crossConfirmed: 0,
		hasFindings: true,
	});
	const deduped = extractExplorerFindingsEvidence({
		summary: "Changes Required: 1 high-priority issue",
		risks: "- P0: src/workflow/recovery.ts:120 loses pending acceptance on restart",
		body: renderDeliverableBody({
			summary: "Changes Required: 1 high-priority issue",
			risks: "- P0: src/workflow/recovery.ts:120 loses pending acceptance on restart",
		}),
		modules: ["workflow"],
	});
	expect(deduped.confirmed).toBe(1);

	// Empty summary falls back to the body's Summary verdict instead of defaulting to "reviewed".
	const bodyVerdict = extractExplorerFindingsEvidence({
		summary: "",
		body: renderDeliverableBody({ summary: "Gaps Found: missing regression coverage" }),
		modules: ["workflow"],
	});
	expect(bodyVerdict).toMatchObject({ confirmed: 1, unique: 1, hasFindings: true });

	appendTaskHistory(paths, {
		version: 1,
		taskId: "t-bf-rev",
		assigner: "boss",
		assignerLabel: "boss",
		target: "lin",
		targetLabel: "Lin",
		targetRole: "reviewer",
		targetGeneration: 1,
		department: "",
		text: "Review the change",
		outcome: "done",
		createdAt: 1_000,
		finishedAt: 2_000,
		durationMs: 1_000,
		closedBy: "boss",
		closedByLabel: "boss",
		reworkCount: 0,
		summary: "Changes Required: missing guard",
	});
	appendTaskHistory(paths, {
		version: 1,
		taskId: "t-bf-exp",
		assigner: "boss",
		assignerLabel: "boss",
		target: "qing",
		targetLabel: "Qing",
		targetRole: "explorer",
		targetGeneration: 1,
		department: "",
		text: "Independent acceptance",
		outcome: "done",
		createdAt: 1_000,
		finishedAt: 3_000,
		durationMs: 2_000,
		closedBy: "qing",
		closedByLabel: "Qing",
		reworkCount: 0,
		independent: true,
		touchedFiles: ["src/workflow/recovery.ts", "src/team/authz.ts"],
		summary: [
			"Changes Required: 2 high-priority issues found",
			"- P0: src/workflow/recovery.ts:120 loses pending acceptance on restart",
			"- P1: src/team/authz.ts:45 misses vacant department proxy check",
		].join("\n"),
	});

	const store = readMemberProfiles(storage.profilesPath, storage.historyPaths, {
		metricsPaths: storage.metricsPaths,
	});
	expect(store.profiles[profileKey("lin", 1)]?.reviewStats).toMatchObject({
		reviewedCount: 1,
		flaggedCount: 1,
		adoptedCount: 0,
	});
	expect(store.profiles[profileKey("qing", 1)]?.explorerStats).toMatchObject({
		independentCount: 1,
		confirmedFindingsCount: 2,
		highPriorityFirstCount: 2,
		uniqueFindingsCount: 2,
		crossConfirmedCount: 0,
		reproTotalCount: 1,
	});

	const view = formatMemberProfilesView(
		[
			{ name: "lin", codename: "Lin", role: "reviewer", generation: 1 },
			{ name: "qing", codename: "Qing", role: "explorer", generation: 1 },
		],
		store,
		{ detailed: true, lang: "en" },
	);
	expect(view).toContain("reviewed: 1 · flagged issues: 1");
	expect(view).toContain("independent runs: 1");
	expect(view).toContain("confirmed findings: 2");
});

it("sanitizeExplorerStats clamps first-priority and repro counts when their denominators are zero", () => {
	const dir = freshDir("steward-explorer-stats-clamp");
	const paths = stewardPaths(dir);
	const storage = profileStorageOf(paths);
	mkdirSync(dirname(storage.profilesPath), { recursive: true });
	writeFileSync(
		storage.profilesPath,
		JSON.stringify({
			version: 1,
			profiles: {
				[profileKey("zero", 1)]: {
					name: "zero",
					generation: 1,
					explorerStats: {
						independentCount: 1,
						confirmedFindingsCount: 0,
						highPriorityFirstCount: 5,
						uniqueFindingsCount: 1,
						crossConfirmedCount: 0,
						reproTotalCount: 0,
						reproVerifiedCount: 3,
						adoptedCount: 0,
						resetCount: 0,
					},
				},
				[profileKey("clamp", 1)]: {
					name: "clamp",
					generation: 1,
					explorerStats: {
						independentCount: 1,
						confirmedFindingsCount: 2,
						highPriorityFirstCount: 5,
						uniqueFindingsCount: 2,
						crossConfirmedCount: 0,
						reproTotalCount: 2,
						reproVerifiedCount: 5,
						adoptedCount: 0,
						resetCount: 0,
					},
				},
			},
		}),
		"utf8",
	);

	const store = readMemberProfiles(storage.profilesPath);
	expect(store.profiles[profileKey("zero", 1)]?.explorerStats).toMatchObject({
		confirmedFindingsCount: 0,
		highPriorityFirstCount: 0,
		reproTotalCount: 0,
		reproVerifiedCount: 0,
	});
	expect(store.profiles[profileKey("clamp", 1)]?.explorerStats).toMatchObject({
		confirmedFindingsCount: 2,
		highPriorityFirstCount: 2,
		reproTotalCount: 2,
		reproVerifiedCount: 2,
	});
});

it("extractPathMentionsFromText captures repo-relative paths while ignoring URLs, absolute paths, and prose slashes", () => {
	const paths = extractPathMentionsFromText(
		[
			"Audit `src/workflow/graph-engine.ts:470-530` and src/rack/worktree-guard.ts plus docs/DESIGN.md and test/rack/.",
			"Check pass/fail, read/write, A/B, v1/v2, https://example.com/a/b.ts, and /tmp/local/file.ts.",
		].join("\n"),
	);
	expect(paths).toEqual([
		"src/workflow/graph-engine.ts",
		"src/rack/worktree-guard.ts",
		"docs/DESIGN.md",
		"test/rack/",
	]);
});

it("reviewer workflow auto-close honors explicit deliverable verdict fail and populates reviewed modules from prompt/deliverable paths", async () => {
	const dir = freshDir("steward-role-prof-explicit-verdict");
	const paths = stewardPaths(dir);
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-rev-verdict",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	runtimes.push(rt);
	hireMembers(rt.team, paths, [{ name: "rev", codename: "Chen", role: "reviewer", department: "" }]);
	saveTeam(paths, rt.team);
	rt.reload();

	const gates = new Map<string, ReturnType<typeof deferred<{ status: "done" | "failed"; text: string }>>>();
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
	rt.pool.runTask = async (member: string) => {
		const gate = deferred<{ status: "done" | "failed"; text: string }>();
		gates.set(member, gate);
		return await gate.promise;
	};

	const created = await rt.createWf("boss", {
		target: "rev",
		goal: "Audit src/workflow/graph-engine.ts and src/rack/worktree-guard.ts for edge-case bugs",
	});
	expect(created.ok, created.message).toBe(true);
	const wfId = created.wfId!;
	await waitUntil(() => gates.has("rev"), 5_000, "rev running");
	const stepTaskId = readWorkflowLedger(rt.paths).workflows[wfId]!.nodes.step!.taskId!;

	// Neutral prose without English "Changes Required" keywords, paired with explicit structured `verdict: "fail"`.
	const del = await rt.handleMemberRpc("rev", {
		kind: "deliver",
		requestId: "rev-del-1",
		generation: 1,
		taskId: stepTaskId,
		expectedVersion: 1,
		fields: {
			summary: "Completed audit of 2 files and documented concrete defect locations.",
			verdict: "fail",
		},
		body: "## Summary\n\nCompleted audit of 2 files and documented concrete defect locations.",
	});
	expect(del.ok, del.text).toBe(true);

	gates.get("rev")!.resolve({
		status: "done",
		text: "Completed audit of 2 files and documented concrete defect locations.",
	});
	await rt.settlePending(5_000);
	await waitUntil(() => !readWorkflowLedger(rt.paths).workflows[wfId], 5_000, "wf archived");

	const store = readMemberProfiles(rt.paths.memberProfiles);
	const prof = store.profiles[profileKey("rev", 1)];
	expect(prof).toBeDefined();
	expect(prof?.reviewStats).toMatchObject({ reviewedCount: 1, flaggedCount: 1 });
	expect(prof?.recentTasks[0]?.reviewVerdict).toBe("changes_required");
	expect(prof?.modules.workflow?.count).toBe(1);
	expect(prof?.modules.rack?.count).toBe(1);
});
