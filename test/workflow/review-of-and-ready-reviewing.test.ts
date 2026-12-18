import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import type { Team } from "../../src/team/types.ts";
import { createCreateTaskTool } from "../../src/tools/boss/create-task.ts";
import { createMemberCreateTaskTool } from "../../src/tools/member/create-task.ts";
import {
	buildCapacityFooter,
	formatReadyQueue,
	nextTailAlertDueAt,
	stripCapacityFooter,
	TAIL_LONG_TASK_MS,
	type CapacityTaskView,
} from "../../src/workflow/capacity.ts";
import { ZERO_USAGE } from "../../src/team/types.ts";
import { parseReviewVerdict, renderDeliverableBody } from "../../src/workflow/deliverable.ts";
import { profileKey, readMemberProfiles } from "../../src/workflow/member-profile.ts";
import { readTaskMetrics } from "../../src/workflow/metrics.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { TaskUsageTracker, UsageSnapshot } from "../../src/workflow/task-usage.ts";
import { readTaskHistory } from "../../src/workflow/task-history.ts";
import { activeLinkedReviewsForSubject } from "../../src/workflow/tasks/shared.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";

const cleanupDirs: string[] = [];
const activeRuntimes: StewardRuntime[] = [];

function trackRuntime(rt: StewardRuntime): StewardRuntime {
	activeRuntimes.push(rt);
	return rt;
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
}

function freshGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `pi-steward-${prefix}-`));
	cleanupDirs.push(dir);
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.name", "Test");
	gitIn(dir, "config", "user.email", "test@example.com");
	writeFileSync(join(dir, "README.md"), "# demo\n", "utf8");
	writeFileSync(join(dir, "app.ts"), "export const v = 1;\n", "utf8");
	gitIn(dir, "add", ".");
	gitIn(dir, "commit", "-m", "init");
	return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

afterEach(async () => {
	while (activeRuntimes.length > 0) {
		const rt = activeRuntimes.pop()!;
		try {
			await rt.stopAndWait();
		} catch {
			// Best-effort cleanup.
		}
	}
	while (cleanupDirs.length > 0) {
		const dir = cleanupDirs.pop()!;
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup.
		}
	}
});

it("parseReviewVerdict classifies canonical Accepted / Changes Required / Gaps Found / Not Accepted headings accurately", () => {
	expect(parseReviewVerdict("Accepted — clean fix, tests cover all branches")).toBe("accepted");
	expect(parseReviewVerdict("LGTM: looks great")).toBe("accepted");
	expect(parseReviewVerdict("## Summary\n\n**Accepted**: verified worktree diff")).toBe("accepted");
	expect(parseReviewVerdict("Changes Required: null check missing on line 42")).toBe("changes_required");
	expect(parseReviewVerdict("Not Accepted: leaks lock on error")).toBe("changes_required");
	expect(parseReviewVerdict("Gaps Found — missing regression test for timeout")).toBe("gaps_found");
	expect(parseReviewVerdict("Checked the diff and left notes")).toBe("reviewed");
	expect(parseReviewVerdict(undefined)).toBe("reviewed");
});

it("capacity & READY queue move active reviewOf subjects into REVIEWING, suppress Hint/Tail-alert/wake, and surface post-review verdicts", () => {
	const now = 2_000_000;
	const team: Team = {
		version: 1,
		createdAt: "2026-01-01T00:00:00Z",
		root: "/tmp/demo",
		departments: [],
		members: {
			w1: { name: "w1", codename: "Bai", role: "worker", department: "", sessionFile: "members/w1/session.jsonl", hiredAt: "2026-01-01T00:00:00Z", generation: 1 },
			w2: { name: "w2", codename: "Yan", role: "worker", department: "", sessionFile: "members/w2/session.jsonl", hiredAt: "2026-01-01T00:00:00Z", generation: 1 },
			r1: { name: "r1", codename: "Chen", role: "reviewer", department: "", sessionFile: "members/r1/session.jsonl", hiredAt: "2026-01-01T00:00:00Z", generation: 1 },
			r2: { name: "r2", codename: "Ning", role: "reviewer", department: "", sessionFile: "members/r2/session.jsonl", hiredAt: "2026-01-01T00:00:00Z", generation: 1 },
		},
	};

	// 1) Subject t-104 is pending_review (reworked & >15m old) while r1 is actively reviewing it (2m14s) and r2 + w1 + w2 sit idle
	const reviewingTasks: CapacityTaskView[] = [
		{
			taskId: "t-104",
			target: "w1",
			assigner: "boss",
			state: "pending_review",
			title: "Fix temp release",
			reportedDone: true,
			reworkCount: 1,
			deliverableVersion: 2,
			hasWorktree: true,
			deliverableDiffStat: { files: 2, added: 30, deleted: 5 },
			createdAt: now - TAIL_LONG_TASK_MS - 60_000,
		},
		{
			taskId: "t-rev-1",
			target: "r1",
			assigner: "boss",
			state: "active",
			title: "Review Fix temp",
			reviewOf: "t-104",
			reviewOfVersion: 2,
			createdAt: now - 134_000,
			startedAt: now - 134_000,
		},
	];

	const footerReviewing = buildCapacityFooter({ owner: "boss", team, tasks: reviewingTasks, now });
	expect(footerReviewing).toContain("[Capacity] W 0/2 (idle: w1, w2) · R 1/2 (idle: r2)");
	expect(footerReviewing).not.toContain("awaiting_acceptance:");
	expect(footerReviewing).not.toContain("reviewing:");
	expect(footerReviewing).toContain("REVIEWING (1)");
	expect(footerReviewing).toContain("t-104  w1  Fix temp release  v2  r1 · 2m14s");
	expect(footerReviewing).not.toContain("ACCEPT (");
	expect(footerReviewing).not.toContain("[Hint]");
	expect(footerReviewing).not.toContain("[Tail-alert]");
	// Strip footer handles REVIEWING cleanly
	expect(stripCapacityFooter(`Body line${footerReviewing}`)).toBe("Body line");
	// Silent-stretch wake does NOT schedule an acceptance wake for t-104 while r1 is reviewing it (only r1's own active run if <15m -> wait, r1 is reviewer, let's verify t-104 itself isn't immediately due!)
	const dueAt = nextTailAlertDueAt({ owner: "boss", team, tasks: reviewingTasks, now });
	expect(dueAt === undefined || dueAt > now).toBe(true);

	// 2) After r1 delivers Accepted verdict on v2 -> t-104 returns to ACCEPT with "Review passed (r1)" and NO idle-reviewer Hint
	const passedTasks: CapacityTaskView[] = [
		{
			...reviewingTasks[0]!,
			reworkCount: 0,
			createdAt: now - 60_000,
			reviewVerdict: {
				status: "accepted",
				reviewer: "r1",
				reviewerLabel: "Chen",
				reviewTaskId: "t-rev-1",
				forVersion: 2,
				summary: "Accepted — clean patch",
				at: now - 5_000,
			},
		},
		// Auto-closing review task briefly in pending_review before settlement must NOT show up as a second ACCEPT row
		{
			...reviewingTasks[1]!,
			state: "pending_review",
			reportedDone: true,
		},
	];
	const footerPassed = buildCapacityFooter({ owner: "boss", team, tasks: passedTasks, now });
	expect(footerPassed).toContain("[Capacity] W 0/2 (idle: w1, w2) · R 0/2 (idle: r1, r2)");
	expect(footerPassed).not.toContain("t-rev-1");
	expect(footerPassed).toContain("ACCEPT (1)");
	expect(footerPassed).toContain("Review passed (r1)");
	expect(footerPassed).not.toContain("REVIEWING (");
	expect(footerPassed).not.toContain("[Hint] Idle reviewer capacity");

	// 3) After r1 delivers Changes Required -> t-104 lands in BLOCKED, NOT ACCEPT, with NO Tail-alert accept nudge or Hint
	const rejectedTasks: CapacityTaskView[] = [
		{
			...reviewingTasks[0]!,
			reviewVerdict: {
				status: "changes_required",
				reviewer: "r1",
				reviewerLabel: "Chen",
				reviewTaskId: "t-rev-1",
				forVersion: 2,
				summary: "Changes Required: null pointer on empty queue",
				at: now - 5_000,
			},
		},
	];
	const footerRejected = buildCapacityFooter({ owner: "boss", team, tasks: rejectedTasks, now });
	expect(footerRejected).toContain("BLOCKED (1)");
	expect(footerRejected).toContain("changes required by r1: null pointer on empty queue");
	expect(footerRejected).not.toContain("ACCEPT (");
	expect(footerRejected).not.toContain("[Hint]");
	expect(footerRejected).not.toContain("[Tail-alert]");

	// 4) Stale v2 verdict is ignored once worker delivers v3 -> unreviewed ACCEPT returns (without soft [Hint])
	const v3Tasks: CapacityTaskView[] = [
		{
			...rejectedTasks[0]!,
			deliverableVersion: 3,
			reworkCount: 0,
			createdAt: now - 30_000,
		},
	];
	const readyV3 = formatReadyQueue({ owner: "boss", team, tasks: v3Tasks, now });
	expect(readyV3).toContain("ACCEPT (1)");
	expect(readyV3).not.toContain("BLOCKED (");
	expect(readyV3).not.toContain("changes required");
	const footerV3 = buildCapacityFooter({ owner: "boss", team, tasks: v3Tasks, now });
	expect(footerV3).toContain("ACCEPT (1)");
	expect(footerV3).not.toContain("[Hint]");
});

it("Boss create_task({ reviewOf }) E2E: validates, auto-enriches, tracks REVIEWING, auto-closes on deliver with verdict, and clears verdict on rework", async () => {
	const dir = freshGitRepo("review-of-boss-e2e");
	const bossPayloads: string[] = [];
	const rt = trackRuntime(
		new StewardRuntime({
			cwd: dir,
			sessionId: "sess-review-boss",
			idleCoalesceMs: 0,
			deliverToBoss: (text) => {
				bossPayloads.push(text);
				return true;
			},
		}),
	);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};

	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "Bai", role: "worker", department: "" },
		{ name: "chen", codename: "Chen", role: "reviewer", department: "" },
		{ name: "ning", codename: "Ning", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);

	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};

	const workerGate = deferred();
	const capturedReviewPrompts: string[] = [];
	const reviewGates: Array<ReturnType<typeof deferred<{ status: "done"; text: string }>>> = [];

	rt.pool.runTask = async (member, text) => {
		if (member === "w1") {
			await workerGate.promise;
			const wtDir = boundDirs.get("w1") ?? dir;
			writeFileSync(join(wtDir, "app.ts"), "export const v = 2;\n", "utf8");
			const fields = { summary: "Updated app.ts to v2", verification: "unit pass" };
			const body = renderDeliverableBody(fields);
			const openW1 = rt.assignedTasksOf("w1").find((t) => t.state === "active");
			if (openW1) {
				await rt.handleMemberRpc("w1", {
					kind: "deliver",
					requestId: `del-${Date.now()}`,
					generation: 1,
					taskId: openW1.taskId,
					fields,
					body,
				});
			}
			return { status: "done", text: "delivered v1" };
		}
		capturedReviewPrompts.push(text);
		const gate = deferred<{ status: "done"; text: string }>();
		reviewGates.push(gate);
		return await gate.promise;
	};

	const createTool = createCreateTaskTool(() => rt);
	const workerRes = await createTool.execute(
		"tc-w1",
		{ target: "w1", goal: "Update app.ts to v2", options: { title: "Bump app version", review: "optional" } },
		undefined,
		undefined,
		{} as never,
	);
	const workerTaskId = (workerRes.details as { taskId: string }).taskId;

	// Validation: cannot attach reviewOf while subject task is still active
	const activeRefused = await createTool.execute(
		"tc-early",
		{ target: "chen", reviewOf: workerTaskId },
		undefined,
		undefined,
		{} as never,
	);
	expect(activeRefused.isError).toBe(true);
	expect((activeRefused.content[0] as { text: string }).text).toContain("has not submitted for acceptance yet");

	// Complete worker delivery -> subject is now pending_review with v1 deliverable & isolated worktree
	workerGate.resolve();
	await rt.settlePending(5_000);
	expect(rt.formatReadyQueue("boss")).toContain("ACCEPT (1)");
	expect(rt.formatReadyQueue("boss")).toContain(workerTaskId);

	// Validation: self-review, isolate:true, writeScope, and unknown taskId are rejected
	const selfRefused = await createTool.execute(
		"tc-self",
		{ target: "w1", reviewOf: workerTaskId },
		undefined,
		undefined,
		{} as never,
	);
	expect(selfRefused.isError).toBe(true);
	expect((selfRefused.content[0] as { text: string }).text).toContain("cannot review their own task");

	const isolateRefused = await createTool.execute(
		"tc-iso",
		{ target: "chen", reviewOf: workerTaskId, options: { isolate: true } },
		undefined,
		undefined,
		{} as never,
	);
	expect(isolateRefused.isError).toBe(true);

	const missingRefused = await createTool.execute(
		"tc-miss",
		{ target: "chen", reviewOf: "t-nonexistent" },
		undefined,
		undefined,
		{} as never,
	);
	expect(missingRefused.isError).toBe(true);

	// Dispatch linked review WITHOUT goal -> auto-enriches with worktree, deliverable, touched files, and moves subject into REVIEWING
	bossPayloads.length = 0;
	const rev1Res = await createTool.execute(
		"tc-rev1",
		{ target: "chen", reviewOf: workerTaskId },
		undefined,
		undefined,
		{} as never,
	);
	expect(rev1Res.isError).toBeFalsy();
	const rev1TaskId = (rev1Res.details as { taskId: string }).taskId;
	expect((rev1Res.content[0] as { text: string }).text).toContain(`reviewOf=${workerTaskId} v1`);

	await waitFor(() => capturedReviewPrompts.length === 1);
	expect(capturedReviewPrompts[0]).toContain("[Read-only analysis task]");
	const rev1TaskView = rt.getTaskText({ taskId: rev1TaskId });
	expect(rev1TaskView).toContain(`[Review target] task=${workerTaskId}`);
	expect(rev1TaskView).toContain("deliverable=v1");
	expect(rev1TaskView).toContain("worktree=");
	expect(rev1TaskView).toContain("app.ts");
	expect(rt.memberContextOf("chen")?.state ?? "").toContain(`[Review target] task=${workerTaskId}`);

	// READY queue now shows REVIEWING (1), NOT ACCEPT, and suppresses Idle reviewer Hint (ning is idle!)
	const readyDuringRev = rt.formatReadyQueue("boss")!;
	expect(readyDuringRev).toContain("REVIEWING (1)");
	expect(readyDuringRev).toContain(workerTaskId);
	expect(readyDuringRev).toContain("chen");
	expect(readyDuringRev).not.toContain("ACCEPT (");
	const footerDuringRev = rt.formatCapacityFooter("boss");
	expect(footerDuringRev).not.toContain("[Hint] Idle reviewer capacity");

	// get_task surfaces review linkage on both tasks
	expect(rt.getTaskText({ taskId: workerTaskId })).toContain(`Review status: reviewing (chen · ${rev1TaskId})`);
	expect(rt.getTaskText({ taskId: rev1TaskId })).toContain(`Review of: ${workerTaskId} (v1)`);

	// Reviewer delivers Changes Required -> review task auto-closes, verdict written to workerTaskId, READY moves workerTaskId to BLOCKED
	const crFields = { summary: "Changes Required: export must be const v = 3", risks: "P1 wrong version number" };
	const delCr = await rt.handleMemberRpc("chen", {
		kind: "deliver",
		requestId: "del-rev-1",
		generation: 1,
		taskId: rev1TaskId,
		fields: crFields,
		body: renderDeliverableBody(crFields),
	});
	expect(delCr.ok).toBe(true);
	reviewGates[0]!.resolve({ status: "done", text: "delivered review 1" });
	await rt.settlePending(5_000);

	// rev1TaskId is auto-closed (gone from active ledger, present in history with reviewOf)
	expect(rt.assignedTasksOf("chen").some((t) => t.taskId === rev1TaskId)).toBe(false);
	const hist = readTaskHistory(rt.paths, 20);
	const archivedRev1 = hist.find((h) => h.taskId === rev1TaskId);
	expect(archivedRev1?.reviewOf).toBe(workerTaskId);
	expect(archivedRev1?.outcome).toBe("done");

	// Boss receipt points straight to rework_task on workerTaskId, and incremental READY Δ moves workerTaskId to BLOCKED
	const crReceipt = bossPayloads.find((p) => p.includes(rev1TaskId))!;
	expect(crReceipt).toContain(`review of ${workerTaskId} complete · Changes Required · auto-closed`);
	expect(crReceipt).toContain(`rework_task({ taskId: "${workerTaskId}"`);
	expect(crReceipt).toContain("[READY Δ] B:1 · A:0 · R:0");
	expect(crReceipt).toContain(`+ BLOCKED  ${workerTaskId}`);
	expect(crReceipt).toContain("changes required by chen: export must be const v = 3");
	expect(crReceipt).not.toContain("ACCEPT (");

	// Rework workerTaskId -> clears stale verdict, worker submits v2
	rt.pool.runTask = async (member, text) => {
		if (member === "w1") {
			const wtDir = boundDirs.get("w1") ?? dir;
			writeFileSync(join(wtDir, "app.ts"), "export const v = 3;\n", "utf8");
			const fields = {
				summary: "Updated app.ts to v3",
				reworkResponse: "Changed v to 3 per Chen's review",
				verification: "unit pass",
			};
			await rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "del-w1-v2",
				generation: 1,
				taskId: workerTaskId,
				fields,
				body: renderDeliverableBody(fields),
			});
			return { status: "done", text: "delivered v2" };
		}
		capturedReviewPrompts.push(text);
		const gate = deferred<{ status: "done"; text: string }>();
		reviewGates.push(gate);
		return await gate.promise;
	};
	const rw = await rt.reworkTask("boss", workerTaskId, "Change v to 3");
	expect(rw.ok).toBe(true);
	await rt.settlePending(5_000);

	// After v2 delivery, old v1 Changes Required verdict is gone -> back in ACCEPT
	const readyV2 = rt.formatReadyQueue("boss")!;
	expect(readyV2).toContain("ACCEPT (1)");
	expect(readyV2).not.toContain("BLOCKED (");

	// Batch dispatch linked review on v2 -> cancel restores ACCEPT; then re-dispatch and Accept -> ACCEPT shows Review passed (chen)
	const revCancelRes = await createTool.execute(
		"tc-rev-cancel",
		{ tasks: [{ target: "ning", reviewOf: workerTaskId, goal: "Check v2 bump" }] },
		undefined,
		undefined,
		{} as never,
	);
	expect(revCancelRes.isError).toBeFalsy();
	const revCancelId = (revCancelRes.details as { taskIds: string[] }).taskIds[0]!;
	expect(rt.formatReadyQueue("boss")).toContain("REVIEWING (1)");
	const cancelled = await rt.finishTask("boss", revCancelId, { outcome: "cancelled" });
	expect(cancelled.ok).toBe(true);
	expect(rt.formatReadyQueue("boss")).toContain("ACCEPT (1)");
	expect(rt.formatReadyQueue("boss")).not.toContain("REVIEWING (");

	bossPayloads.length = 0;
	const rev2Gate = deferred<{ status: "done"; text: string }>();
	rt.pool.runTask = async () => await rev2Gate.promise;
	const rev2Res = await createTool.execute(
		"tc-rev2",
		{ target: "chen", reviewOf: workerTaskId },
		undefined,
		undefined,
		{} as never,
	);
	const rev2TaskId = (rev2Res.details as { taskId: string }).taskId;

	const accFields = { summary: "Accepted — v3 change verified and clean" };
	const delAcc = await rt.handleMemberRpc("chen", {
		kind: "deliver",
		requestId: "del-rev-2",
		generation: 1,
		taskId: rev2TaskId,
		fields: accFields,
		body: renderDeliverableBody(accFields),
	});
	expect(delAcc.ok).toBe(true);
	rev2Gate.resolve({ status: "done", text: "delivered review 2" });
	await rt.settlePending(5_000);

	const accReceipt = bossPayloads.find((p) => p.includes(rev2TaskId))!;
	expect(accReceipt).toContain(`review of ${workerTaskId} complete · Accepted · auto-closed`);
	expect(accReceipt).toContain(`finish_task({ taskId: "${workerTaskId}", merge: true })`);
	expect(rt.formatReadyQueue("boss")).toContain("ACCEPT (1)");
	expect(rt.formatReadyQueue("boss")).toContain("Review passed (chen)");
	expect(rt.formatCapacityFooter("boss")).not.toContain("[Hint] Idle reviewer capacity");
});

it("Active linked review protects the reviewed version: finish/rework refused, while explicit cancel, batch cancel, and recovery paths stay open", async () => {
	// Helper predicate: queued reviews protect too; wrap-up (reportedDone) reviews do not.
	const now = Date.now();
	const synthetic = new Map([
		["subject", { taskId: "subject", target: "w1", assigner: "boss", state: "pending_review", text: "t", reportPath: "/tmp/r", createdAt: now }],
		["rev-active", { taskId: "rev-active", target: "chen", assigner: "boss", reviewOf: "subject", reviewOfVersion: 1, state: "active", text: "r", reportPath: "/tmp/r1", createdAt: now + 1 }],
		["rev-queued", { taskId: "rev-queued", target: "ning", assigner: "boss", reviewOf: "subject", reviewOfVersion: 1, state: "queued", text: "r", reportPath: "/tmp/r2", createdAt: now + 2 }],
		["rev-wrapup", { taskId: "rev-wrapup", target: "le", assigner: "boss", reviewOf: "subject", reviewOfVersion: 1, state: "active", reportedDone: true, text: "r", reportPath: "/tmp/r3", createdAt: now + 3 }],
	]) as unknown as ReadonlyMap<string, import("../../src/workflow/runtime-types.ts").AssignedTaskRecord>;
	expect(activeLinkedReviewsForSubject(synthetic, "subject").map((r) => r.taskId)).toEqual(["rev-active", "rev-queued"]);

	const dir = freshGitRepo("review-version-protect");
	const rt = trackRuntime(
		new StewardRuntime({
			cwd: dir,
			sessionId: "sess-review-protect",
			idleCoalesceMs: 0,
			deliverToBoss: () => true,
		}),
	);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "Bai", role: "worker", department: "" },
		{ name: "chen", codename: "Chen", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);

	const reviewGates: Array<ReturnType<typeof deferred<{ status: "done"; text: string }>>> = [];
	const capturedReviewPrompts: string[] = [];
	let w1Hold: ReturnType<typeof deferred<{ status: "done"; text: string }>> | undefined;
	rt.pool.runTask = async (member, text) => {
		if (member === "w1") {
			if (w1Hold) return await w1Hold.promise;
			const active = rt.assignedTasksOf("w1").find((t) => t.state === "active");
			if (active) {
				const wtDir = boundDirs.get("w1") ?? dir;
				writeFileSync(join(wtDir, `app-${active.taskId}.ts`), "export const v = 2;\n", "utf8");
				const fields = { summary: `Updated app for ${active.taskId}` };
				await rt.handleMemberRpc("w1", {
					kind: "deliver",
					requestId: `del-${active.taskId}-${Date.now()}`,
					generation: 1,
					taskId: active.taskId,
					fields,
					body: renderDeliverableBody(fields),
				});
			}
			return { status: "done", text: "worker delivered" };
		}
		capturedReviewPrompts.push(text);
		const gate = deferred<{ status: "done"; text: string }>();
		reviewGates.push(gate);
		return await gate.promise;
	};

	const createTool = createCreateTaskTool(() => rt);
	const makeSubject = async (suffix: string): Promise<string> => {
		const res = await createTool.execute(
			`tc-sub-${suffix}`,
			{ target: "w1", goal: `Update app for ${suffix}`, options: { title: `Bump ${suffix}`, review: "optional" } },
			undefined,
			undefined,
			{} as never,
		);
		const id = (res.details as { taskId: string }).taskId;
		await waitFor(() => rt.assignedTasksOf("w1").some((t) => t.taskId === id && t.state === "pending_review"));
		await rt.settlePending(5_000);
		return id;
	};
	const makeReview = async (subjectId: string, requestId: string): Promise<string> => {
		const before = reviewGates.length;
		const res = await createTool.execute(requestId, { target: "chen", reviewOf: subjectId }, undefined, undefined, {} as never);
		expect(res.isError).toBeFalsy();
		const id = (res.details as { taskId: string }).taskId;
		await waitFor(() => reviewGates.length === before + 1);
		return id;
	};

	// Phase A: active review refuses both finish_task(done) and rework_task on the reviewed version.
	const subject1 = await makeSubject("a");
	const rev1 = await makeReview(subject1, "tc-rev-a");
	const finishRefused = await rt.finishTask("boss", subject1, { outcome: "done" });
	expect(finishRefused.ok).toBe(false);
	expect(finishRefused.message).toContain("Cannot mark task");
	expect(finishRefused.message).toContain(rev1);
	expect(finishRefused.message).toContain(`finish_task({ taskId: "${rev1}", outcome: "cancelled" })`);
	const reworkRefused = await rt.reworkTask("boss", subject1, "Try reworking mid-review");
	expect(reworkRefused.ok).toBe(false);
	expect(reworkRefused.message).toContain("Cannot send task");
	expect(reworkRefused.message).toContain(rev1);
	expect(rt.assignedTasksOf("w1").find((t) => t.taskId === subject1)?.state).toBe("pending_review");
	expect(rt.formatReadyQueue("boss")).toContain("REVIEWING (1)");
	// Cancelling the review restores ACCEPT and makes the subject reworkable again (recovery path).
	const cancelRevP = rt.finishTask("boss", rev1, { outcome: "cancelled" });
	reviewGates[0]!.resolve({ status: "done", text: "reviewer stopped" });
	const cancelRev = await cancelRevP;
	expect(cancelRev.ok).toBe(true);
	expect(rt.formatReadyQueue("boss")).toContain("ACCEPT (1)");
	w1Hold = deferred();
	const reworked = await rt.reworkTask("boss", subject1, "Resume after review cancelled");
	expect(reworked.ok).toBe(true);
	w1Hold.resolve({ status: "done", text: "rework turn ended" });
	w1Hold = undefined;
	await rt.settlePending(5_000);
	const cancelSubject1 = await rt.finishTask("boss", subject1, { outcome: "cancelled" });
	expect(cancelSubject1.ok).toBe(true);

	// Phase B: explicitly cancelling the subject succeeds and cascade-cancels its open linked review.
	const subject2 = await makeSubject("b");
	const rev2 = await makeReview(subject2, "tc-rev-b");
	expect(rt.assignedTasksOf("chen").some((t) => t.taskId === rev2 && t.state === "active")).toBe(true);
	const cancelSubjectP = rt.finishTask("boss", subject2, { outcome: "cancelled" });
	reviewGates[1]!.resolve({ status: "done", text: "reviewer stopped" });
	const cancelledSubject = await cancelSubjectP;
	expect(cancelledSubject.ok).toBe(true);
	expect(cancelledSubject.message).toContain(`Cancelled 1 linked review task(s): ${rev2}`);
	expect(rt.assignedTasksOf("w1").some((t) => t.taskId === subject2)).toBe(false);
	expect(rt.assignedTasksOf("chen").some((t) => t.taskId === rev2)).toBe(false);

	// Phase C: batch cancel including the subject and the active review succeeds as well.
	const subject3 = await makeSubject("c");
	const rev3 = await makeReview(subject3, "tc-rev-c");
	const batchP = rt.finishTasks("boss", [subject3, rev3], { outcome: "cancelled" });
	reviewGates[2]!.resolve({ status: "done", text: "reviewer stopped" });
	const batch = await batchP;
	expect(batch.ok).toBe(true);
	expect(batch.results).toHaveLength(2);
	expect(batch.results.every((item) => item.ok)).toBe(true);
	expect(rt.assignedTasksOf("w1").some((t) => t.taskId === subject3)).toBe(false);
	expect(rt.assignedTasksOf("chen").some((t) => t.taskId === rev3)).toBe(false);
	expect(capturedReviewPrompts.length).toBeGreaterThanOrEqual(3);
});

it("Explicit cancellation of an auto acceptance review clears the subject's acceptanceState and releases boss wait", async () => {
	const dir = freshGitRepo("acceptance-review-cancel");
	const rt = trackRuntime(
		new StewardRuntime({
			cwd: dir,
			sessionId: "sess-acc-review-cancel",
			idleCoalesceMs: 0,
			deliverToBoss: () => true,
		}),
	);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "Bai", role: "worker", department: "" },
		{ name: "chen", codename: "Chen", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);
	rt.reload();
	const gates = new Map<string, ReturnType<typeof deferred<{ status: "done"; text: string }>>>();
	rt.pool.runTask = async (member) => {
		const gate = deferred<{ status: "done"; text: string }>();
		gates.set(member, gate);
		return await gate.promise;
	};
	rt.start();
	const task = await rt.createTask("w1", "Implement feature", undefined, undefined, {
		isolate: true,
		acceptance: { review: "required" },
	});
	await waitFor(() => gates.has("w1"));
	writeFileSync(join(boundDirs.get("w1")!, "app.ts"), "export const v = 3;\n", "utf8");
	const fields = { summary: "Implemented version 3" };
	await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-acc-cancel",
		generation: 1,
		taskId: task.taskId,
		fields,
		body: renderDeliverableBody(fields),
	});
	gates.get("w1")!.resolve({ status: "done", text: "worker delivered" });
	await waitFor(() => {
		const acc = readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState;
		return acc?.stage === "reviewing" && Boolean(acc.reviewTaskId) && gates.has("chen");
	});
	const reviewTaskId = readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState?.reviewTaskId!;
	expect(rt.getTaskText({ taskId: task.taskId })).toContain("Acceptance: reviewing");
	expect(rt.checkBossWait({ tasks: [task.taskId], mode: "all" }).allowed).toBe(true);
	const cancelP = rt.finishTask("boss", reviewTaskId, { outcome: "cancelled" });
	gates.get("chen")!.resolve({ status: "done", text: "review stopped" });
	const cancelRes = await cancelP;
	expect(cancelRes.ok, cancelRes.message).toBe(true);
	const after = readTaskLedger(rt.paths);
	expect(after.get(task.taskId)?.state).toBe("pending_review");
	expect(after.get(task.taskId)?.acceptanceState).toBeUndefined();
	expect(rt.getTaskText({ taskId: task.taskId })).not.toContain("Acceptance:");
	expect(rt.checkBossWait({ tasks: [task.taskId], mode: "all" }).allowed).toBe(false);
});

it("finish_task(merge: true) rechecks active linked reviews before merging after the wrap-up wait", async () => {
	const dir = freshGitRepo("merge-preflight-review-race");
	const rt = trackRuntime(
		new StewardRuntime({
			cwd: dir,
			sessionId: "sess-merge-preflight-race",
			idleCoalesceMs: 0,
			deliverToBoss: () => true,
		}),
	);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "Bai", role: "worker", department: "" },
		{ name: "chen", codename: "Chen", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);
	rt.reload();
	const gates = new Map<string, ReturnType<typeof deferred<{ status: "done"; text: string }>>>();
	rt.pool.runTask = async (member) => {
		const gate = deferred<{ status: "done"; text: string }>();
		gates.set(member, gate);
		return await gate.promise;
	};
	rt.start();
	const task = await rt.createTask("w1", "Implement merge race", undefined, undefined, { isolate: true });
	await waitFor(() => gates.has("w1"));
	writeFileSync(join(boundDirs.get("w1")!, "app.ts"), "export const v = 3;\n", "utf8");
	const fields = { summary: "Implemented version 3" };
	await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-merge-race",
		generation: 1,
		taskId: task.taskId,
		fields,
		body: renderDeliverableBody(fields),
	});
	await waitFor(() => {
		const rec = readTaskLedger(rt.paths).get(task.taskId);
		return rec?.state === "pending_review" && rec.reportedDone === true;
	});
	const finishP = rt.finishTask("boss", task.taskId, { merge: true, wrapUpWaitMs: 5_000 });
	await new Promise((r) => setTimeout(r, 50));
	const createTool = createCreateTaskTool(() => rt);
	const reviewRes = await createTool.execute(
		"tc-rev-merge-race",
		{ target: "chen", reviewOf: task.taskId },
		undefined,
		undefined,
		{} as never,
	);
	expect(reviewRes.isError).toBeFalsy();
	const reviewId = (reviewRes.details as { taskId: string }).taskId;
	gates.get("w1")!.resolve({ status: "done", text: "closing turn ended" });
	const finishRes = await finishP;
	expect(finishRes.ok).toBe(false);
	expect(finishRes.message).toContain("Cannot mark task");
	expect(finishRes.message).toContain(reviewId);
	expect(finishRes.message).not.toContain("[merge already applied]");
	expect(gitIn(dir, "show", "master:app.ts")).toContain("v = 1");
	const ledger = readTaskLedger(rt.paths);
	expect(ledger.get(task.taskId)?.state).toBe("pending_review");
	expect(ledger.get(reviewId)?.reviewOf).toBe(task.taskId);
	// Cleanup the open linked review and subject before afterEach teardown.
	if (gates.has("chen")) gates.get("chen")!.resolve({ status: "done", text: "review stopped" });
	const cancelReview = await rt.finishTask("boss", reviewId, { outcome: "cancelled" });
	expect(cancelReview.ok, cancelReview.message).toBe(true);
	const cancelSubject = await rt.finishTask("boss", task.taskId, { outcome: "cancelled" });
	expect(cancelSubject.ok, cancelSubject.message).toBe(true);
});

it("Manager create_task({ reviewOf }) over member_rpc: enforces scope, updates disk READY queue, and auto-releases temporary reviewer", async () => {
	const dir = freshGitRepo("review-of-mgr-e2e");
	const rt = trackRuntime(
		new StewardRuntime({
			cwd: dir,
			sessionId: "sess-review-mgr",
			idleCoalesceMs: 0,
			deliverToBoss: () => true,
		}),
	);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};

	hireMembers(rt.team, rt.paths, [
		{ name: "m1", codename: "Lin", role: "manager", department: "eng" },
		{ name: "w1", codename: "Ada", role: "worker", department: "eng" },
		{ name: "temp-rev", codename: "Kai", role: "reviewer", department: "eng", temporary: true },
		{ name: "other-w", codename: "Zoe", role: "worker", department: "" },
	]);
	saveTeam(rt.paths, rt.team);

	const revGate = deferred<{ status: "done"; text: string }>();
	rt.pool.runTask = async (member) => {
		if (member === "temp-rev") return await revGate.promise;
		return { status: "done", text: "completed work" };
	};

	const subTask = await rt.createTask("w1", "Fix eng bug", "m1");
	const bossOtherTask = await rt.createTask("other-w", "Boss direct task", "boss");
	await rt.settlePending(5_000);

	const mgrCreateTool = createMemberCreateTaskTool(
		1,
		() => true,
		(req) => rt.handleMemberRpc("m1", req),
	);

	// Scope check: manager m1 cannot attach reviewOf to boss's unrelated task
	const crossRefused = await mgrCreateTool.execute(
		"m-cross",
		{ target: "temp-rev", reviewOf: bossOtherTask.taskId },
		undefined,
		undefined,
		{} as never,
	);
	expect((crossRefused.content[0] as { text: string }).text).toContain("outside your management scope");

	// Manager dispatches temporary reviewer via reviewOf (omitting goal)
	const revRes = await mgrCreateTool.execute(
		"m-rev",
		{ target: "temp-rev", reviewOf: subTask.taskId },
		undefined,
		undefined,
		{} as never,
	);
	expect(revRes.details).toMatchObject({ reviewOf: subTask.taskId });
	const revTaskId = (revRes.details as unknown as { taskId: string }).taskId;

	// Member-side disk READY reader sees REVIEWING (1) while temp-rev is active
	const diskReadyDuring = readMemberTasksFromDisk(rt.paths.root, "m1", "manager", undefined, 1, "ready");
	expect(diskReadyDuring).toContain("REVIEWING (1)");
	expect(diskReadyDuring).toContain(subTask.taskId);
	expect(diskReadyDuring).toContain("temp-rev");
	expect(diskReadyDuring).not.toContain("ACCEPT (");

	// temp-rev delivers Accepted -> auto-closes review task, writes verdict, updates disk READY, and auto-releases temporary reviewer!
	const fields = { summary: "Accepted — eng fix verified" };
	const delRes = await rt.handleMemberRpc("temp-rev", {
		kind: "deliver",
		requestId: "del-temp-rev",
		generation: 1,
		taskId: revTaskId,
		fields,
		body: renderDeliverableBody(fields),
	});
	expect(delRes.ok).toBe(true);
	revGate.resolve({ status: "done", text: "Accepted — eng fix verified" });
	await rt.settlePending(5_000);

	const diskReadyAfter = readMemberTasksFromDisk(rt.paths.root, "m1", "manager", undefined, 1, "ready");
	expect(diskReadyAfter).toContain("ACCEPT (1)");
	expect(diskReadyAfter).toContain("Review passed (temp-rev)");
	expect(diskReadyAfter).not.toContain("REVIEWING (");

	// Temporary reviewer was auto-released cleanly after linked review auto-closed
	await waitFor(() => !rt.reload().members["temp-rev"]);
	expect(rt.reload().members["temp-rev"]).toBeUndefined();
});

it("Busy reviewer concurrent reviewOf: deliver auto-closes the review task, archives history/verdict, and leaves the shared turn intact", async () => {
	const dir = freshGitRepo("review-concurrent-autoclose");
	const bossPayloads: string[] = [];
	const rt = trackRuntime(
		new StewardRuntime({
			cwd: dir,
			sessionId: "sess-review-concurrent",
			idleCoalesceMs: 0,
			deliverToBoss: (text) => {
				bossPayloads.push(text);
				return true;
			},
		}),
	);
	const rtState = rt as unknown as { readonly pending: Map<string, unknown>; readonly concurrentTasks: Set<string> };
	const tracker = (rt as unknown as { usageTracker: TaskUsageTracker }).usageTracker;
	let usage: UsageSnapshot = { usage: { ...ZERO_USAGE }, cost: 0 };
	rt.usageOf = () => ({ usage: { ...usage.usage }, cost: usage.cost });
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};

	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "Bai", role: "worker", department: "" },
		{ name: "chen", codename: "Chen", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);

	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};

	const busyGate = deferred<{ status: "done"; text: string }>();
	let chenBusyStarted = false;
	const chenCalls: string[] = [];
	rt.pool.runTask = async (member, text) => {
		if (member === "w1") {
			const wtDir = boundDirs.get("w1") ?? dir;
			writeFileSync(join(wtDir, "app.ts"), "export const v = 2;\n", "utf8");
			const fields = { summary: "Updated app.ts to v2", verification: "unit pass" };
			const active = rt.assignedTasksOf("w1").find((t) => t.state === "active");
			if (active) {
				await rt.handleMemberRpc("w1", {
					kind: "deliver",
					requestId: `del-w1-${Date.now()}`,
					generation: 1,
					taskId: active.taskId,
					fields,
					body: renderDeliverableBody(fields),
				});
			}
			return { status: "done", text: "delivered v1" };
		}
		chenCalls.push(text);
		if (!chenBusyStarted) {
			chenBusyStarted = true;
			await busyGate.promise;
			return { status: "done", text: "long analysis complete" };
		}
		return { status: "done", text: "unexpected separate review turn" };
	};

	const createTool = createCreateTaskTool(() => rt);
	const busyTask = await rt.createTask("chen", "Long read-only analysis", "boss");
	await waitFor(() => chenBusyStarted);
	const subjectRes = await createTool.execute(
		"tc-subject",
		{ target: "w1", goal: "Update app.ts to v2", options: { title: "Bump app version", review: "optional" } },
		undefined,
		undefined,
		{} as never,
	);
	const subjectId = (subjectRes.details as { taskId: string }).taskId;
	await waitFor(() => rt.assignedTasksOf("w1").some((t) => t.taskId === subjectId && t.state === "pending_review"));
	await rt.settlePending(5_000);

	// While chen is busy, the review task rides the shared turn as a concurrent task.
	const revRes = await createTool.execute("tc-rev", { target: "chen", reviewOf: subjectId }, undefined, undefined, {} as never);
	expect(revRes.isError).toBeFalsy();
	const revTaskId = (revRes.details as { taskId: string }).taskId;
	expect(rtState.concurrentTasks.has(revTaskId), "busy reviewer review task should join concurrentTasks").toBe(true);
	expect(rtState.pending.has(revTaskId)).toBe(true);
	// 1000 tokens accrued while both the busy task and the concurrent review share the same turn.
	usage = { usage: { input: 600, output: 200, cacheRead: 200, cacheWrite: 0, total: 1_000 }, cost: 0.004 };

	const accFields = { summary: "Accepted — v2 bump verified" };
	const delRes = await rt.handleMemberRpc("chen", {
		kind: "deliver",
		requestId: "del-concurrent-review",
		generation: 1,
		taskId: revTaskId,
		fields: accFields,
		body: renderDeliverableBody(accFields),
	});
	expect(delRes.ok).toBe(true);

	// The concurrent review task must be archived (no pending_review zombie row) with its history entry.
	expect(readTaskLedger(rt.paths).get(revTaskId), "concurrent review deliver must not leave a zombie row").toBeUndefined();
	const hist = readTaskHistory(rt.paths, 20).find((h) => h.taskId === revTaskId);
	expect(hist?.reviewOf).toBe(subjectId);
	expect(hist?.outcome).toBe("done");
	expect(readTaskLedger(rt.paths).get(subjectId)?.reviewVerdict?.status).toBe("accepted");
	expect(bossPayloads.some((p) => p.includes(revTaskId) && p.includes(`review of ${subjectId} complete · Accepted · auto-closed`))).toBe(true);

	// The busy task keeps its own turn/pending identity; the review task never spawned a separate turn.
	expect(rtState.concurrentTasks.has(revTaskId)).toBe(false);
	expect(rtState.pending.has(revTaskId)).toBe(false);
	expect(rtState.pending.has(busyTask.taskId)).toBe(true);
	expect(chenCalls.length).toBe(1);

	// The concurrent review's share is booked exactly once at auto-close, and its bucket is gone.
	const reviewMetrics = readTaskMetrics(rt.paths).filter((row) => row.taskId === revTaskId);
	expect(reviewMetrics).toHaveLength(1);
	expect(reviewMetrics[0]?.member).toBe("chen");
	expect(reviewMetrics[0]?.status).toBe("done");
	expect(reviewMetrics[0]?.usage.total).toBe(500);
	expect(reviewMetrics[0]?.cost).toBeCloseTo(0.002, 6);
	expect(tracker.hasUnsettledBucket("chen", 1, revTaskId), "auto-closed review must not leave a reported bucket").toBe(false);
	expect(tracker.hasActiveBuckets("chen", 1), "the busy task keeps its active sharing bucket").toBe(true);
	const profile = readMemberProfiles(rt.paths.memberProfiles).profiles[profileKey("chen", 1)];
	expect(profile?.recentTasks.find((item) => item.taskId === revTaskId)?.tokens).toBe(500);

	busyGate.resolve({ status: "done", text: "long analysis complete" });
	await rt.settlePending(5_000);
	expect(chenBusyStarted).toBe(true);

	// The shared turn total is conserved across both tickets and no bucket remains.
	const finalMetrics = readTaskMetrics(rt.paths);
	expect(finalMetrics.filter((row) => row.taskId === revTaskId)).toHaveLength(1);
	const busyMetrics = finalMetrics.filter((row) => row.taskId === busyTask.taskId);
	expect(busyMetrics).toHaveLength(1);
	expect(busyMetrics[0]?.usage.total).toBe(500);
	const sharedTotal = finalMetrics
		.filter((row) => row.member === "chen" && (row.taskId === revTaskId || row.taskId === busyTask.taskId))
		.reduce((sum, row) => sum + row.usage.total, 0);
	expect(sharedTotal, "review 500 + busy 500 must equal the shared turn's 1000 tokens").toBe(1_000);
	expect(tracker.hasUnsettledBucket("chen", 1, revTaskId)).toBe(false);
	expect(tracker.hasUnsettledBucket("chen", 1, busyTask.taskId)).toBe(false);
	expect(tracker.hasActiveBuckets("chen", 1)).toBe(false);
});
