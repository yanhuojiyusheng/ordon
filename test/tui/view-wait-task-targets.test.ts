import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import {
	buildViewSnapshot,
	buildWaitingTreeRows,
	computeLayout,
	createPalette,
	renderViewLines,
	ViewFeed,
	type RenderState,
	type SnapshotSource,
} from "../../src/tui/view/index.js";
import { dev, fakeTheme, makeSnapshotSource, makeTeamFixture } from "./_view-helpers.js";

function memberOf(snapshot: ReturnType<typeof buildViewSnapshot>) {
	return snapshot.departments.flatMap((d) => d.members).find((m) => m.name === "m1");
}

it("view/boss-wait-timing: waiting pauses active time and repeated wait/resume cycles only accumulate real work spans", () => {
	const feed = new ViewFeed();
	feed.onBossTurnStart(0);
	feed.onBossTextDelta("before wait", 2_000);
	// A 1h `wait` must not be credited as boss activity: settle at the wait start, resume opens a fresh segment.
	feed.onBossWait(3_602_000, 2_000);
	const waiting = feed.flushBossTiming(3_602_500);
	expect(waiting.totalActiveMs, `1h wait after 2s of work must keep active time at 2s: ${JSON.stringify(waiting)}`).toBe(2_000);

	const team = makeTeamFixture(1, 2);
	const source = makeSnapshotSource(team);
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 3_602_500 });
	const layout = computeLayout(snap, 140, 90, { page: 0, scrollY: 0, timelineMode: "compact" });
	const palette = createPalette(fakeTheme("dark"), false, "en");
	const bossDetail = renderViewLines(snap, layout, palette, dev<RenderState>({
		now: 3_602_500,
		selectedId: "boss",
		detailId: "boss",
		detailScroll: 0,
		showHelp: false,
		filter: "all",
		timelineMode: "compact",
		timelineCursor: 0,
		arrows: [],
		lang: "en",
	})).map((l) => stripTerminalSequences(l)).join("\n");
	expect(bossDetail.includes("active 00:02"), `boss detail must show 2s of active time, not the 1h wait: \n${bossDetail}`).toBeTruthy();
	expect(bossDetail.includes("active 1h00m"), `boss detail must never credit the wait span: \n${bossDetail}`).toBeFalsy();

	// Resume after the wait, wait again, resume again: 1000ms + 2000ms more of real work only.
	feed.onBossTextDelta("after wait", 3_604_000);
	feed.onBossWait(7_205_000, 3_605_000);
	feed.onBossTextDelta("again", 7_206_000);
	const settled = feed.onBossSettled(7_208_000);
	expect(settled.totalActiveMs, `repeated wait/resume must accumulate only work spans (2000+1000+2000): ${JSON.stringify(settled)}`).toBe(5_000);
	expect(feed.bossSnapshot({ inMode: true, cost: 0, tokens: 0 }).runStartedAt, "an idle boss keeps no open run segment").toBe(undefined);
});

it("view/member-task-target: a running T1 is not overwritten by a queued T2 for the same target", () => {
	const team = makeTeamFixture(1, 2);
	const queuedPlan = { steps: [{ title: "queued T2 plan step", status: "pending" as const }], updatedAt: 1, revision: 1 };
	const runningPlan = {
		steps: [
			{ title: "running T1 plan step", status: "in_progress" as const },
			{ title: "running T1 done step", status: "done" as const },
		],
		updatedAt: 2,
		revision: 2,
	};
	const source = dev<SnapshotSource>({
		...(makeSnapshotSource(team, {
			statuses: new Map([["m1", { name: "m1", state: "running", taskId: "T-run", lastEventAt: 9_000, runStartedAt: 9_000 }]]),
			pendingTasks: new Map([["T-queued", { target: "m1", text: "QUEUED_T2_BODY", assigner: "boss" }]]),
		}) as object),
		inFlightTasks: () => [
			dev({ taskId: "T-queued", assigner: "boss", assignerLabel: "User", target: "m1", targetLabel: "Manager 1", department: "Frontend", state: "queued", text: "QUEUED_T2_BODY", createdAt: 2_000, plan: queuedPlan }),
			dev({ taskId: "T-run", assigner: "boss", assignerLabel: "User", target: "m1", targetLabel: "Manager 1", department: "Frontend", state: "active", text: "RUNNING_T1_BODY", createdAt: 1_000, plan: runningPlan }),
		],
	});
	const snap = buildViewSnapshot(source, new ViewFeed(), { inMode: true, bossCost: 0, bossTokens: 0, now: 10_000 });
	const m1 = snap.departments.flatMap((d) => d.members).find((m) => m.name === "m1");
	expect(m1?.taskId, `the member keeps its running task id: ${JSON.stringify(m1?.taskId)}`).toBe("T-run");
	expect(m1?.taskText, `running T1 must show its own body, not the queued T2 text: ${JSON.stringify(m1?.taskText)}`).toBe("RUNNING_T1_BODY");
	expect(m1?.plan?.steps[0]?.title, `the running task's plan (by taskId) wins over the queued one: ${JSON.stringify(m1?.plan)}`).toBe("running T1 plan step");
	expect(`${m1?.planDone}/${m1?.planTotal}`, `plan counts come from the running task: ${m1?.planDone}/${m1?.planTotal}`).toBe("1/2");
});

it("view/member-task-id-fallback: fallback prefers active over pending_review, and an unresolved taskId never borrows a queued task", () => {
	const team = makeTeamFixture(1, 2);
	const runningPlan = { steps: [{ title: "running T1 plan step", status: "in_progress" as const }], updatedAt: 2, revision: 2 };
	const reviewPlan = { steps: [{ title: "review T3 plan step", status: "pending" as const }], updatedAt: 3, revision: 3 };
	const queuedPlan = { steps: [{ title: "queued T2 plan step", status: "pending" as const }], updatedAt: 1, revision: 1 };
	const task = (taskId: string, state: string, text: string, createdAt: number, plan?: object) =>
		dev({ taskId, assigner: "boss", assignerLabel: "User", target: "m1", targetLabel: "Manager 1", department: "Frontend", state, text, createdAt, ...(plan ? { plan } : {}) });
	// Real ledger creation order: the active task is created first, the pending_review one later, the queued one last.
	const inFlightTasks = () => [
		task("T-run", "active", "RUNNING_T1_BODY", 1_000, runningPlan),
		task("T-review", "pending_review", "REVIEW_T3_BODY", 1_500, reviewPlan),
		task("T-queued", "queued", "QUEUED_T2_BODY", 2_000, queuedPlan),
	];

	// A) No status taskId: active wins even though pending_review and queued were written later.
	const noTaskId = dev<SnapshotSource>({
		...(makeSnapshotSource(team, {
			statuses: new Map([["m1", { name: "m1", state: "running", lastEventAt: 9_000, runStartedAt: 9_000 }]]),
		}) as object),
		inFlightTasks,
	});
	const noTaskIdMember = memberOf(buildViewSnapshot(noTaskId, new ViewFeed(), { inMode: true, bossCost: 0, bossTokens: 0, now: 10_000 }));
	expect(noTaskIdMember?.taskId, `active must win the target fallback: ${JSON.stringify(noTaskIdMember?.taskId)}`).toBe("T-run");
	expect(noTaskIdMember?.taskText, `the active body must not be overwritten by pending_review or queued: ${JSON.stringify(noTaskIdMember?.taskText)}`).toBe("RUNNING_T1_BODY");
	expect(noTaskIdMember?.plan?.steps[0]?.title, `the active plan must not be overwritten: ${JSON.stringify(noTaskIdMember?.plan)}`).toBe("running T1 plan step");

	// B) No active task: pending_review is the legitimate fallback.
	const reviewOnly = dev<SnapshotSource>({
		...(makeSnapshotSource(team, {
			statuses: new Map([["m1", { name: "m1", state: "running", lastEventAt: 9_000, runStartedAt: 9_000 }]]),
		}) as object),
		inFlightTasks: () => [task("T-review", "pending_review", "REVIEW_T3_BODY", 1_500, reviewPlan)],
	});
	const reviewMember = memberOf(buildViewSnapshot(reviewOnly, new ViewFeed(), { inMode: true, bossCost: 0, bossTokens: 0, now: 10_000 }));
	expect(reviewMember?.taskId, "pending_review is used when no active task exists").toBe("T-review");
	expect(reviewMember?.taskText, `the review body is shown: ${JSON.stringify(reviewMember?.taskText)}`).toBe("REVIEW_T3_BODY");
	expect(reviewMember?.plan?.steps[0]?.title, `the review plan is shown: ${JSON.stringify(reviewMember?.plan)}`).toBe("review T3 plan step");

	// C) The status still points at a task that has already left the in-flight set: never borrow the queued task.
	const staleTaskId = dev<SnapshotSource>({
		...(makeSnapshotSource(team, {
			statuses: new Map([["m1", { name: "m1", state: "running", taskId: "T-stale", lastEventAt: 9_000, runStartedAt: 9_000 }]]),
			pendingTasks: new Map([["T-queued", { target: "m1", text: "QUEUED_T2_BODY", assigner: "boss" }]]),
		}) as object),
		inFlightTasks,
	});
	const staleMember = memberOf(buildViewSnapshot(staleTaskId, new ViewFeed(), { inMode: true, bossCost: 0, bossTokens: 0, now: 10_000 }));
	expect(staleMember?.taskText, `an unresolved taskId must not show the queued body: ${JSON.stringify(staleMember?.taskText)}`).toBe(undefined);
	expect(staleMember?.plan, `an unresolved taskId must not show the queued plan: ${JSON.stringify(staleMember?.plan)}`).toBe(undefined);

	// D) A review task that is absent from rawInFlight still resolves from the pending-task map without crashing.
	const reviewPending = dev<SnapshotSource>({
		...(makeSnapshotSource(team, {
			statuses: new Map([["m1", { name: "m1", state: "running", lastEventAt: 9_000, runStartedAt: 9_000 }]]),
			pendingTasks: new Map([["T-review", { target: "m1", text: "REVIEW_T3_BODY", assigner: "boss" }]]),
		}) as object),
		inFlightTasks: () => [],
	});
	const reviewPendingMember = memberOf(buildViewSnapshot(reviewPending, new ViewFeed(), { inMode: true, bossCost: 0, bossTokens: 0, now: 10_000 }));
	expect(reviewPendingMember?.taskId, "a pending_review task outside rawInFlight still resolves by target").toBe("T-review");
	expect(reviewPendingMember?.taskText, `its body is shown: ${JSON.stringify(reviewPendingMember?.taskText)}`).toBe("REVIEW_T3_BODY");
});

it("view/waiting-tree: a non-dispatch wait never borrows another owner's task, while a dispatched edge keeps its task", () => {
	const team = makeTeamFixture(2, 2);
	const feed = new ViewFeed();
	feed.onBossWait(60_000, 10_000);
	const source = dev<SnapshotSource>({
		...(makeSnapshotSource(team, {
			statuses: new Map([
				["m1", { name: "m1", state: "running", lastEventAt: 10_000, runStartedAt: 9_000 }],
				["m2", { name: "m2", state: "idle", lastEventAt: 10_000 }],
			]),
		}) as object),
		waitingTargets: () => new Map([["boss", ["m1", "m2"]]]),
		inFlightTasks: () => [
			// Belongs to m2, merely targets m1: the boss's plain wait on m1 must not attach it.
			dev({ taskId: "T-borrowed", assigner: "m2", assignerLabel: "Manager 2", target: "m1", targetLabel: "Manager 1", department: "Frontend", state: "active", text: "OTHER_OWNER_TASK", createdAt: 1_000 }),
			dev({ taskId: "T-own", assigner: "boss", assignerLabel: "User", target: "m2", targetLabel: "Manager 2", department: "Backend", state: "active", text: "BOSS_DISPATCHED_TASK", createdAt: 2_000 }),
		],
	});
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 10_500 });
	const rows = buildWaitingTreeRows(snap);
	const m1Row = rows.find((r) => r.nodeId === "m1");
	const m2Row = rows.find((r) => r.nodeId === "m2");
	expect(m1Row?.task, `non-dispatch wait on m1 must not borrow T-borrowed: ${JSON.stringify(m1Row?.task)}`).toBe(undefined);
	expect(m1Row?.statusNote, `m1 node keeps its own running state, not the borrowed task's state: ${m1Row?.statusNote}`).not.toContain("pending_review");
	expect(m2Row?.task?.taskId, `the boss-dispatched edge boss->m2 still carries its own task: ${m2Row?.task?.taskId}`).toBe("T-own");
});

it("view/detail-expanded: an expanded long block reports the rows cut by the 500-row cap", () => {
	const team = makeTeamFixture(1, 1);
	const feed = new ViewFeed();
	const snap = buildViewSnapshot(makeSnapshotSource(team), feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 10_000 });
	const layout = computeLayout(snap, 84, 90, { page: 0, scrollY: 0, timelineMode: "compact", lang: "en" });
	const palette = createPalette(fakeTheme("dark"), false, "en");
	const out = renderViewLines(snap, layout, palette, dev<RenderState>({
		now: 10_000,
		selectedId: "m1",
		detailId: "m1",
		detailScroll: 0,
		detailExpanded: true,
		detailTranscript: [
			{ kind: "tool_result", label: "bash", isError: false, lines: Array.from({ length: 600 }, (_, i) => `cap_line_${i + 1}`) },
		],
		showHelp: false,
		filter: "all",
		timelineMode: "compact",
		timelineCursor: 0,
		arrows: [],
		lang: "en",
	})).map((l) => stripTerminalSequences(l)).join("\n");
	expect(out.includes("cap_line_500"), "expanded block still renders its first 500 rows").toBeTruthy();
	expect(out.includes("(+100 lines truncated"), `expanded block must report the rows beyond the cap: \n${out}`).toBeTruthy();
});
