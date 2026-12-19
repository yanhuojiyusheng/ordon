import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { computeWorktreeContentFingerprint } from "../../src/workflow/acceptance-runner.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { ZERO_USAGE } from "../../src/team/types.ts";
import { createGetTaskTool } from "../../src/tools/boss/get-task.ts";
import {
	computeMedian,
	formatMemberProfilesView,
	formatProfileDuration,
	formatProfileTokens,
	profileKey,
	profileStorageOf,
	readMemberProfiles,
	recordMemberTaskCompletion,
	recordReviewerFindingAdopted,
	type MemberProfilesStore,
} from "../../src/workflow/member-profile.ts";
import { appendTaskMetric } from "../../src/workflow/metrics.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { appendTaskHistory } from "../../src/workflow/task-history.ts";
import { recordTaskVerification } from "../../src/workflow/verification-store.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(tag: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.email", "test@example.com");
	gitIn(dir, "config", "user.name", "Test");
	writeFileSync(join(dir, ".gitignore"), ".steward-tmp-owner.json\n", "utf8");
	mkdirSync(join(dir, "src", "workflow"), { recursive: true });
	writeFileSync(join(dir, "src", "workflow", "engine.ts"), "export const v = 1;\n", "utf8");
	gitIn(dir, "add", ".");
	gitIn(dir, "commit", "-m", "init repo");
	return dir;
}

function setupRuntime(tag: string) {
	const dir = freshGitRepo(tag);
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: `sess-${tag}`,
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberTaskReadOnly = async () => {};
	rt.pool.setMemberWriteScope = async () => {};
	return { dir, rt };
}

function fakeToolCtx(cwd: string): ExtensionToolContext {
	return { cwd } as unknown as ExtensionToolContext;
}

function contentText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((c) => c.text ?? "").join("\n");
}

describe("member profile quality & efficiency math and formatting", () => {
	it("computes outlier-resistant medians and compact duration/token labels", () => {
		expect(computeMedian([])).toBeUndefined();
		expect(computeMedian([120_000, 180_000, 3_600_000])).toBe(180_000);
		expect(computeMedian([100, 200, 300, 400])).toBe(250);

		expect(formatProfileDuration(500)).toBe("<1s");
		expect(formatProfileDuration(45_000)).toBe("45s");
		expect(formatProfileDuration(272_000)).toBe("4m32s");
		expect(formatProfileDuration(4_320_000)).toBe("1h12m");

		expect(formatProfileTokens(850)).toBe("850");
		expect(formatProfileTokens(18_400)).toBe("18.4k");
		expect(formatProfileTokens(1_250_000)).toBe("1.25M");
	});

	it("renders role-aware quality/efficiency cards with sample-size protection in both EN and ZH", () => {
		const store: MemberProfilesStore = {
			version: 1,
			profiles: {
				[profileKey("hai", 1)]: {
					name: "hai",
					generation: 1,
					doneCount: 11,
					firstPassCount: 10,
					reworkCount: 2,
					checkSampleCount: 17,
					firstCheckPassCount: 16,
					durationSamples: [240_000, 272_000, 900_000],
					tokenSamples: [12_000, 18_400, 95_000],
					modules: {
						workflow: { count: 12, lastAt: 2_000 },
						team: { count: 5, lastAt: 1_500 },
					},
					recentTasks: [
						{
							taskId: "t-108",
							title: "Fix profile storage",
							finishedAt: 2_000,
							modules: ["workflow"],
							durationMs: 272_000,
							tokens: 18_400,
							firstCheckPassed: true,
						},
					],
					updatedAt: 2_000,
				},
				[profileKey("chen", 1)]: {
					name: "chen",
					generation: 1,
					doneCount: 18,
					firstPassCount: 18,
					reworkCount: 0,
					durationSamples: [180_000, 225_000, 480_000],
					tokenSamples: [10_000, 14_200, 40_000],
					reviewStats: {
						reviewedCount: 18,
						flaggedCount: 12,
						adoptedCount: 10,
					},
					modules: { workflow: { count: 9, lastAt: 2_000 } },
					recentTasks: [
						{
							taskId: "t-109",
							title: "Review profile storage",
							finishedAt: 2_000,
							modules: ["workflow"],
							durationMs: 225_000,
							tokens: 14_200,
							reviewVerdict: "changes_required",
							reviewAdopted: true,
						},
					],
					updatedAt: 2_000,
				},
				[profileKey("rookie", 1)]: {
					name: "rookie",
					generation: 1,
					doneCount: 2,
					firstPassCount: 1,
					reworkCount: 1,
					modules: { docs: { count: 2, lastAt: 1_000 } },
					recentTasks: [{ taskId: "t-1", title: "Update docs", finishedAt: 1_000 }],
					updatedAt: 1_000,
				},
			},
		};

		const subjects = [
			{ name: "hai", codename: "Hai", role: "worker", generation: 1, liveStatus: "idle" },
			{ name: "chen", codename: "Chen", role: "reviewer", generation: 1, liveStatus: "idle" },
			{ name: "rookie", codename: "Rookie", role: "worker", generation: 1, liveStatus: "idle" },
		];

		// Compact list view
		const compactEn = formatMemberProfilesView(subjects, store, { detailed: false, lang: "en" });
		expect(compactEn).toContain("done: 11 · first-pass: 91% (10/11) · avg-reworks: 0.18 · check-pass: 94% (16/17)");
		expect(compactEn).toContain("efficiency: median 4m32s · median 18.4k tok (n=3)");
		expect(compactEn).toContain("reviews: 18 · flagged: 12 · adopted: 10/12 (83%) · median 3m45s · median 14.2k tok");
		// Small sample (<3) omits misleading percentage
		expect(compactEn).toContain("done: 2 · first-pass: 1 · reworks: 1");

		// Detailed single-member worker view (EN)
		const detailHaiEn = formatMemberProfilesView([subjects[0]!], store, { detailed: true, lang: "en" });
		expect(detailHaiEn).toContain("quality:");
		expect(detailHaiEn).toContain("first-pass: 91% (10/11) · avg reworks: 0.18 (2)");
		expect(detailHaiEn).toContain("first-check pass: 94% (16/17)");
		expect(detailHaiEn).toContain("efficiency:");
		expect(detailHaiEn).toContain("median duration: 4m32s (n=3) · median tokens: 18.4k (n=3)");
		expect(detailHaiEn).toContain("[first-pass · 4m32s · 18.4k tok]");

		// Detailed single-member reviewer view (EN)
		const detailChenEn = formatMemberProfilesView([subjects[1]!], store, { detailed: true, lang: "en" });
		expect(detailChenEn).toContain("review quality & efficiency:");
		expect(detailChenEn).toContain("reviewed: 18 · flagged issues: 12 · adopted: 10/12 (83%)");
		expect(detailChenEn).toContain("median review time: 3m45s (n=3) · median tokens: 14.2k (n=3)");
		expect(detailChenEn).toContain("[changes_required · adopted · 3m45s · 14.2k tok]");

		// Detailed single-member small-sample view marks small sample explicitly
		const detailRookieEn = formatMemberProfilesView([subjects[2]!], store, { detailed: true, lang: "en" });
		expect(detailRookieEn).toContain("(small sample)");
	});

	it("bounds rolling duration/token samples to 30 and keeps reviewer adoption idempotent", () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-prof-cap-")));
		const storage = { profilesPath: join(dir, "member-profiles.json"), lockDir: join(dir, "locks") };
		for (let i = 1; i <= 35; i += 1) {
			recordMemberTaskCompletion(storage, {
				taskId: `t-${i}`,
				target: "hai",
				generation: 1,
				role: "worker",
				title: `Task ${i}`,
				finishedAt: 1_000 + i,
				reworkCount: 0,
				durationMs: i * 1_000,
				tokens: i * 1_000,
			});
		}
		recordMemberTaskCompletion(storage, {
			taskId: "rev-1",
			target: "chen",
			generation: 1,
			role: "reviewer",
			title: "Review 1",
			finishedAt: 5_000,
			reworkCount: 0,
			isReview: true,
			reviewVerdict: "changes_required",
		});
		recordReviewerFindingAdopted(storage, { reviewer: "chen", generation: 1, reviewTaskId: "rev-1" });
		// Second identical call is idempotent
		recordReviewerFindingAdopted(storage, { reviewer: "chen", generation: 1, reviewTaskId: "rev-1" });

		const store = readMemberProfiles(storage.profilesPath);
		const hai = store.profiles[profileKey("hai", 1)]!;
		expect(hai.durationSamples?.length).toBe(30);
		expect(hai.durationSamples?.[0]).toBe(6_000);
		expect(hai.tokenSamples?.length).toBe(30);

		const chen = store.profiles[profileKey("chen", 1)]!;
		expect(chen.reviewStats?.reviewedCount).toBe(1);
		expect(chen.reviewStats?.flaggedCount).toBe(1);
		expect(chen.reviewStats?.adoptedCount).toBe(1);
		expect(chen.recentTasks[0]?.reviewAdopted).toBe(true);
	});

	it("keeps reviewed >= flagged >= adopted when crediting multiple adopted findings from a single completion", () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-prof-adopt-order-")));
		const storage = { profilesPath: join(dir, "member-profiles.json"), lockDir: join(dir, "locks") };
		recordMemberTaskCompletion(storage, {
			taskId: "t-1",
			target: "chen",
			generation: 1,
			role: "worker",
			title: "Task 1",
			finishedAt: 1_000,
			reworkCount: 0,
		});
		recordReviewerFindingAdopted(storage, { reviewer: "chen", generation: 1, reviewTaskId: "rev-1" });
		recordReviewerFindingAdopted(storage, { reviewer: "chen", generation: 1, reviewTaskId: "rev-2" });

		const reread = readMemberProfiles(storage.profilesPath).profiles[profileKey("chen", 1)]!;
		expect(reread.reviewStats).toMatchObject({ reviewedCount: 2, flaggedCount: 2, adoptedCount: 2 });
		expect(reread.reviewStats?.adoptedReviewIds).toEqual(["rev-1", "rev-2"]);
	});
});

describe("member profile quality & efficiency runtime E2E", () => {
	it("tracks reviewer reviewed/flagged/adopted metrics objectively across rework, cancel, and ignored verdicts", async () => {
		const { dir, rt } = setupRuntime("profile-reviewer-adoption");
		hireMembers(rt.team, rt.paths, [
			{ name: "hai", codename: "Hai", role: "worker", department: "" },
			{ name: "chen", codename: "Chen", role: "reviewer", department: "" },
		]);
		saveTeam(rt.paths, rt.team);

		rt.pool.runTask = async () => ({ status: "done", text: "done" });

		const runWorkerDelivery = async (goal: string, reqId: string) => {
			const t = await rt.createTask("hai", goal, "boss", undefined, { isolate: true });
			await rt.settlePending(5_000);
			const del = await rt.handleMemberRpc("hai", {
				kind: "deliver",
				requestId: reqId,
				generation: 1,
				taskId: t.taskId,
				fields: { summary: "Implemented" },
				body: "## Summary\n\nImplemented",
				expectedVersion: 1,
			});
			expect(del.ok, del.text).toBe(true);
			return t.taskId;
		};

		// Hold reviewer turn in flight so deliver RPC commits the exact review verdict before turn ends.
		let releaseRev!: () => void;
		let revHold!: Promise<void>;
		const runControlledReview = async (subjectTaskId: string, verdictSummary: string, reqId: string) => {
			revHold = new Promise<void>((resolve) => {
				releaseRev = resolve;
			});
			rt.pool.runTask = async (member) => {
				if (member === "chen") {
					await revHold;
					return { status: "done", text: verdictSummary };
				}
				return { status: "done", text: "done" };
			};
			const rev = await rt.createTask("chen", "Review patch", "boss", undefined, { reviewOf: subjectTaskId });
			const del = await rt.handleMemberRpc("chen", {
				kind: "deliver",
				requestId: reqId,
				generation: 1,
				taskId: rev.taskId,
				fields: { summary: verdictSummary },
				body: `## Summary\n\n${verdictSummary}`,
				expectedVersion: 1,
			});
			expect(del.ok, del.text).toBe(true);
			releaseRev();
			await rt.settlePending(5_000);
			return rev.taskId;
		};

		// 1) Review 1: Accepted -> reviewed=1, flagged=0, adopted=0
		const t1 = await runWorkerDelivery("Task 1", "d-1");
		await runControlledReview(t1, "Accepted: clean patch", "r-1");
		await rt.finishTask("boss", t1, { outcome: "done" });

		// 2) Review 2: Changes Required -> Boss calls rework_task -> adopted=1!
		const t2 = await runWorkerDelivery("Task 2", "d-2");
		await runControlledReview(t2, "Changes Required: missing error handling", "r-2");
		const rew = await rt.reworkTask("boss", t2, "Fix error handling per review");
		expect(rew.ok, rew.message).toBe(true);
		await rt.settlePending(5_000);
		await rt.finishTask("boss", t2, { outcome: "done" });

		// 3) Review 3: Gaps Found -> Boss ignores and finishes done -> adopted stays 1!
		const t3 = await runWorkerDelivery("Task 3", "d-3");
		await runControlledReview(t3, "Gaps Found: minor doc gap", "r-3");
		await rt.finishTask("boss", t3, { outcome: "done" });

		// 4) Review 4: Changes Required -> Boss cancels subject task -> adopted=2!
		const t4 = await runWorkerDelivery("Task 4", "d-4");
		await runControlledReview(t4, "Changes Required: wrong architecture", "r-4");
		await rt.finishTask("boss", t4, { outcome: "cancelled" });

		const store = readMemberProfiles(rt.paths.memberProfiles);
		const chen = store.profiles[profileKey("chen", 1)]!;
		expect(chen.reviewStats?.reviewedCount).toBe(4);
		expect(chen.reviewStats?.flaggedCount).toBe(3);
		expect(chen.reviewStats?.adoptedCount).toBe(2);

		const getTask = createGetTaskTool(() => rt);
		const detailRes = await getTask.execute("g-chen", { section: "profiles", member: "chen" }, undefined, undefined, fakeToolCtx(dir));
		expect(detailRes.isError).toBeFalsy();
		const text = contentText(detailRes);
		expect(text).toContain("reviewed: 4 · flagged issues: 3 · adopted: 2/3 (67%)");
	});

	it("records first-check pass rate from cached verification without counting unchecked tasks, and backfills metrics.jsonl on cold start", async () => {
		const { dir, rt } = setupRuntime("profile-check-and-backfill");
		hireMembers(rt.team, rt.paths, [
			{ name: "hai", codename: "Hai", role: "worker", department: "" },
			{ name: "yan", codename: "Yan", role: "worker", department: "" },
		]);
		saveTeam(rt.paths, rt.team);

		// Seed legacy task-history.jsonl + metrics.jsonl for `yan` BEFORE member-profiles.json exists.
		appendTaskHistory(rt.paths, {
			version: 1,
			taskId: "t-legacy-1",
			assigner: "boss",
			assignerLabel: "boss",
			target: "yan",
			targetLabel: "Yan",
			targetGeneration: 1,
			department: "",
			title: "Legacy fix",
			text: "Fix engine",
			outcome: "done",
			createdAt: 1_000,
			finishedAt: 201_000,
			durationMs: 200_000,
			closedBy: "boss",
			closedByLabel: "boss",
			reworkCount: 0,
			touchedFiles: ["src/workflow/engine.ts"],
		});
		appendTaskMetric(rt.paths, {
			version: 1,
			taskId: "t-legacy-1",
			member: "yan",
			codename: "Yan",
			role: "worker",
			department: "",
			status: "done",
			startedAt: 1_000,
			finishedAt: 121_000,
			durationMs: 120_000,
			usage: { ...ZERO_USAGE, input: 10_000, output: 5_000, total: 15_000 },
			cost: 0.05,
			worktree: true,
			retries: 0,
		});

		const storage = profileStorageOf(rt.paths);
		const backfilled = readMemberProfiles(storage.profilesPath, storage.historyPaths, { metricsPaths: storage.metricsPaths });
		const yanBf = backfilled.profiles[profileKey("yan", 1)]!;
		expect(yanBf.durationSamples).toEqual([120_000]);
		expect(yanBf.tokenSamples).toEqual([15_000]);

		// Now run 3 real tasks for `hai`: one with failing v1 verification cache (reworked to pass on v2 -> firstCheckPassed stays false!),
		// one with passing v1 verification cache, and one with NO verification (excluded from checkSampleCount).
		let releaseTurn!: () => void;
		const runHeldTurn = () => {
			const hold = new Promise<void>((resolve) => {
				releaseTurn = resolve;
			});
			rt.pool.runTask = async () => {
				await hold;
				return { status: "done", text: "done" };
			};
		};

		const liveFp = (taskId: string): string => {
			const wt = rt.worktreeOf(taskId);
			const fp = computeWorktreeContentFingerprint(wt && existsSync(wt.path) ? wt.path : dir);
			if (!fp) throw new Error("expected live worktree fingerprint");
			return fp;
		};

		// Task A: v1 cached check FAILED -> reworked -> v2 -> finished done -> firstCheckPassed MUST stay false.
		runHeldTurn();
		const tA = await rt.createTask("hai", "Task A", "boss", undefined, { isolate: true });
		recordTaskVerification(rt.paths, tA.taskId, {
			command: "pnpm typecheck",
			normalizedCommand: "pnpm typecheck",
			relCwd: ".",
			fingerprint: liveFp(tA.taskId),
			ok: false,
			exitCode: 1,
			durationMs: 1_000,
			source: "worker",
			at: Date.now(),
		});
		const delA1 = await rt.handleMemberRpc("hai", {
			kind: "deliver",
			requestId: "del-a1",
			generation: 1,
			taskId: tA.taskId,
			fields: { summary: "v1" },
			body: "## Summary\n\nv1",
			expectedVersion: 1,
		});
		expect(delA1.ok, delA1.text).toBe(true);
		releaseTurn();
		await rt.settlePending(5_000);

		runHeldTurn();
		const rewA = await rt.reworkTask("boss", tA.taskId, "Fix typecheck");
		expect(rewA.ok, rewA.message).toBe(true);
		recordTaskVerification(rt.paths, tA.taskId, {
			command: "pnpm typecheck",
			normalizedCommand: "pnpm typecheck",
			relCwd: ".",
			fingerprint: liveFp(tA.taskId),
			ok: true,
			exitCode: 0,
			durationMs: 1_000,
			source: "worker",
			at: Date.now(),
		});
		const delA2 = await rt.handleMemberRpc("hai", {
			kind: "deliver",
			requestId: "del-a2",
			generation: 1,
			taskId: tA.taskId,
			fields: { summary: "v2", reworkResponse: "Fixed typecheck" },
			body: "## Summary\n\nv2\n\n## Rework Response\n\nFixed typecheck",
			expectedVersion: 2,
		});
		expect(delA2.ok, delA2.text).toBe(true);
		releaseTurn();
		await rt.settlePending(5_000);
		await rt.finishTask("boss", tA.taskId, { outcome: "done" });

		// Task B: v1 cached check PASSED -> finished done -> firstCheckPassed is true.
		runHeldTurn();
		const tB = await rt.createTask("hai", "Task B", "boss", undefined, { isolate: true });
		recordTaskVerification(rt.paths, tB.taskId, {
			command: "pnpm typecheck",
			normalizedCommand: "pnpm typecheck",
			relCwd: ".",
			fingerprint: liveFp(tB.taskId),
			ok: true,
			exitCode: 0,
			durationMs: 1_000,
			source: "worker",
			at: Date.now(),
		});
		const delB1 = await rt.handleMemberRpc("hai", {
			kind: "deliver",
			requestId: "del-b1",
			generation: 1,
			taskId: tB.taskId,
			fields: { summary: "v1 ok" },
			body: "## Summary\n\nv1 ok",
			expectedVersion: 1,
		});
		expect(delB1.ok, delB1.text).toBe(true);
		releaseTurn();
		await rt.settlePending(5_000);
		await rt.finishTask("boss", tB.taskId, { outcome: "done" });

		// Task C: NO checks recorded -> excluded from checkSampleCount.
		runHeldTurn();
		const tC = await rt.createTask("hai", "Task C docs", "boss", undefined, { isolate: true });
		const delC1 = await rt.handleMemberRpc("hai", {
			kind: "deliver",
			requestId: "del-c1",
			generation: 1,
			taskId: tC.taskId,
			fields: { summary: "docs updated" },
			body: "## Summary\n\ndocs updated",
			expectedVersion: 1,
		});
		expect(delC1.ok, delC1.text).toBe(true);
		releaseTurn();
		await rt.settlePending(5_000);
		await rt.finishTask("boss", tC.taskId, { outcome: "done" });

		const finalStore = readMemberProfiles(rt.paths.memberProfiles);
		const hai = finalStore.profiles[profileKey("hai", 1)]!;
		expect(hai.doneCount).toBe(3);
		expect(hai.firstPassCount).toBe(2);
		expect(hai.checkSampleCount).toBe(2);
		expect(hai.firstCheckPassCount).toBe(1);

		const getTask = createGetTaskTool(() => rt);
		const haiDetail = await getTask.execute("g-hai", { section: "profiles", member: "hai" }, undefined, undefined, fakeToolCtx(dir));
		expect(haiDetail.isError).toBeFalsy();
		const haiText = contentText(haiDetail);
		expect(haiText).toContain("first-pass: 67% (2/3)");
		expect(haiText).toContain("first-check pass: 1/2");
	});

	it("ignores stale and superseded verification entries when deriving first-check pass", async () => {
		const { dir, rt } = setupRuntime("profile-check-fingerprint");
		hireMembers(rt.team, rt.paths, [{ name: "hai", codename: "Hai", role: "worker", department: "" }]);
		saveTeam(rt.paths, rt.team);
		let releaseTurn!: () => void;
		const runHeldTurn = () => {
			const hold = new Promise<void>((resolve) => {
				releaseTurn = resolve;
			});
			rt.pool.runTask = async () => {
				await hold;
				return { status: "done", text: "done" };
			};
		};
		const liveFp = (taskId: string): string => {
			const wt = rt.worktreeOf(taskId);
			const fp = computeWorktreeContentFingerprint(wt && existsSync(wt.path) ? wt.path : dir);
			if (!fp) throw new Error("expected live worktree fingerprint");
			return fp;
		};
		const recordVerify = (taskId: string, fingerprint: string, ok: boolean, at: number) => {
			recordTaskVerification(rt.paths, taskId, {
				command: "pnpm test",
				normalizedCommand: "pnpm test",
				relCwd: ".",
				fingerprint,
				ok,
				exitCode: ok ? 0 : 1,
				durationMs: 1_000,
				source: "worker",
				at,
			});
		};
		const deliverAndFinish = async (taskId: string, reqId: string) => {
			const del = await rt.handleMemberRpc("hai", {
				kind: "deliver",
				requestId: reqId,
				generation: 1,
				taskId,
				fields: { summary: "v1" },
				body: "## Summary\n\nv1",
				expectedVersion: 1,
			});
			expect(del.ok, del.text).toBe(true);
			releaseTurn();
			await rt.settlePending(5_000);
			await rt.finishTask("boss", taskId, { outcome: "done" });
		};

		// Task 1: passing entry recorded before content changed -> stale pass is not counted.
		runHeldTurn();
		const t1 = await rt.createTask("hai", "Stale pass", "boss", undefined, { isolate: true });
		recordVerify(t1.taskId, "stale-fingerprint", true, Date.now() - 2_000);
		await deliverAndFinish(t1.taskId, "del-fp-1");

		// Task 2: old failure plus passing run on delivered content -> counts as pass.
		runHeldTurn();
		const t2 = await rt.createTask("hai", "Superseded failure", "boss", undefined, { isolate: true });
		const fp2 = liveFp(t2.taskId);
		recordVerify(t2.taskId, "old-failure-fingerprint", false, Date.now() - 2_000);
		recordVerify(t2.taskId, fp2, true, Date.now() - 1_000);
		await deliverAndFinish(t2.taskId, "del-fp-2");

		// Task 3: failure on delivered content -> counts as fail.
		runHeldTurn();
		const t3 = await rt.createTask("hai", "Live failure", "boss", undefined, { isolate: true });
		recordVerify(t3.taskId, liveFp(t3.taskId), false, Date.now());
		await deliverAndFinish(t3.taskId, "del-fp-3");

		const store = readMemberProfiles(rt.paths.memberProfiles);
		const hai = store.profiles[profileKey("hai", 1)]!;
		expect(hai.doneCount).toBe(3);
		expect(hai.checkSampleCount).toBe(2);
		expect(hai.firstCheckPassCount).toBe(1);
	});
});
