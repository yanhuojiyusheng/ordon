import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import { hireMembers, saveTeam } from "../../src/team/team.js";
import { renderDeliverableBody } from "../../src/workflow/deliverable.js";
import {
	extractExplorerFindingsEvidence,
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

	// 2) Manager dispatches, reworks, and resolves a subordinate task, and another subordinate escalates critically to boss.
	const subTask = await rt.createTask("yan", "Build eng module", "mgr");
	await waitUntil(() => gates.has("yan"), 5_000, "yan start");
	gates.get("yan")!.resolve({ status: "done", text: "first draft" });
	await waitUntil(() => rt.assignedTasks.get(subTask.taskId)?.state === "pending_review", 5_000, "yan pending_review");

	gates.delete("yan");
	const rw = await rt.reworkTask("mgr", subTask.taskId, "Please add boundary test");
	expect(rw.ok).toBe(true);
	await waitUntil(() => gates.has("yan"), 5_000, "yan rework start");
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
	await waitUntil(() => rt.assignedTasks.get(subTask.taskId)?.state === "pending_review", 5_000, "yan pending_review 2");
	await rt.finishTask("mgr", subTask.taskId, { outcome: "done" });

	const mgrView = rt.getTaskText({ section: "profiles", member: "mgr" });
	expect(mgrView).toContain("department leadership:");
	expect(mgrView).toContain("internal resolution: 1/2");
	expect(mgrView).toContain("escalated to boss: 1");
	expect(mgrView).toContain("internal reworks: 1");
	expect(mgrView).toContain("boss ops saved: 3");
});
