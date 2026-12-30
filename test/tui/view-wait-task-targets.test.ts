import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import {
	buildViewSnapshot,
	buildWaitingTreeRows,
	computeLayout,
	createPalette,
	renderViewLines,
	OrdonViewComponent,
	ViewFeed,
	type RenderState,
	type SnapshotSource,
} from "../../src/tui/view/index.js";
import { DEFAULT_CONFIG } from "../../src/team/types.js";
import { hireMembers, saveTeam } from "../../src/team/team.js";
import { StatusTracker } from "../../src/workflow/status.js";
import { freshProject } from "../helpers/fixture.js";
import { dev, fakeTheme, makeSnapshotSource, makeTeamFixture, type TUI } from "./_view-helpers.js";

function memberOf(snapshot: ReturnType<typeof buildViewSnapshot>) {
	return snapshot.departments.flatMap((d) => d.members).find((m) => m.name === "m1");
}

it("view/boss-wait-timing: boss wait and run both count up from 0 on each entry, and active time accumulates wait+run excluding idle", () => {
	const feed = new ViewFeed();
	const team = makeTeamFixture(1, 2);
	const source = makeSnapshotSource(team);
	const palette = createPalette(fakeTheme("dark"), false, "en");
	const renderAt = (now: number, detailId?: string): string => {
		const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now });
		const layout = computeLayout(snap, 140, 36, { page: 0, scrollY: 0, timelineMode: detailId ? "hidden" : "compact" });
		return renderViewLines(snap, layout, palette, dev<RenderState>({
			now,
			selectedId: "boss",
			detailId,
			detailScroll: 0,
			showHelp: false,
			filter: "all",
			timelineMode: detailId ? "hidden" : "compact",
			timelineCursor: 0,
			arrows: [],
			lang: "en",
		})).map((l) => stripTerminalSequences(l)).join("\n");
	};

	// 1. Run for 2s (0 -> 2s): count-up run timer = 00:02, active = 00:02
	feed.onBossTurnStart(0);
	feed.onBossTextDelta("before wait", 2_000);
	expect(renderAt(2_000)).toContain("thinking 00:02");
	expect(renderAt(2_000, "boss")).toContain("active 00:02");

	// 2. Enter wait at 2s (deadline +1h) and observe at 12s (10s into wait):
	//    wait counts UP from 0 -> 00:10 (never countdown 59:50), active accumulates 2s + 10s = 00:12
	feed.onBossWait(3_602_000, 2_000);
	const mainWaiting = renderAt(12_000);
	expect(mainWaiting, `boss card must count UP from 0 while waiting:\n${mainWaiting}`).toContain("waiting 00:10");
	expect(mainWaiting).not.toContain("59:50");
	const detailWaiting = renderAt(12_000, "boss");
	expect(detailWaiting, `boss detail must show waiting 00:10 and active 00:12:\n${detailWaiting}`).toContain("waiting 00:10");
	expect(detailWaiting).toContain("active 00:12");

	// 3. Re-enter running at 12s and observe at 15s (3s into new run):
	//    run resets to 0 -> 00:03, active accumulates 2s + 10s + 3s = 00:15
	feed.onBossTurnStart(12_000);
	feed.onBossTextDelta("after wait", 15_000);
	expect(renderAt(15_000)).toContain("thinking 00:03");
	const detailRunning = renderAt(15_000, "boss");
	expect(detailRunning).toContain("running 00:03");
	expect(detailRunning).toContain("active 00:15");

	// 4. Settle to idle at 15s; 60s of idle (15s -> 75s) must NOT increase active time (stays 00:15)
	const settled = feed.onBossSettled(15_000);
	expect(settled.totalActiveMs).toBe(15_000);
	expect(feed.bossSnapshot({ inMode: true, cost: 0, tokens: 0 }).runStartedAt).toBe(undefined);
	expect(feed.bossSnapshot({ inMode: true, cost: 0, tokens: 0 }).waitStartedAt).toBe(undefined);
	const detailIdle = renderAt(75_000, "boss");
	expect(detailIdle).toContain("active 00:15");

	// 5. Re-enter running at 75s -> run resets to 0 (00:03 at 78s), active = 15s + 3s = 00:18
	feed.onBossTurnStart(75_000);
	expect(renderAt(78_000)).toContain("thinking 00:03");
	expect(renderAt(78_000, "boss")).toContain("active 00:18");
});

it("view/member-wait-run-timing: member wait and run each count up from 0 and active time sums wait+run excluding idle", () => {
	const realNow = Date.now;
	let now = 100_000;
	Date.now = () => now;
	try {
		const proj = freshProject("view-member-wait-run");
		hireMembers(proj.team, proj.paths, [{ name: "m1", codename: "Lead", role: "manager", department: "eng" }]);
		saveTeam(proj.paths, proj.team);
		const tracker = new StatusTracker(proj.paths, DEFAULT_CONFIG, () => {}, () => {});
		const feed = new ViewFeed();
		const source: SnapshotSource = {
			...makeSnapshotSource(proj.team),
			statuses: () => new Map(tracker.all().map((st) => [st.name, st])),
		};
		const palette = createPalette(fakeTheme("dark"), false, "en");
		const renderMember = (ts: number, detailId?: string): string => {
			const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: ts });
			const layout = computeLayout(snap, 140, 36, { page: 0, scrollY: 0, timelineMode: detailId ? "hidden" : "compact" });
			return renderViewLines(snap, layout, palette, dev<RenderState>({
				now: ts,
				selectedId: "m1",
				detailId,
				detailScroll: 0,
				showHelp: false,
				filter: "all",
				timelineMode: detailId ? "hidden" : "compact",
				timelineCursor: 0,
				arrows: [],
				lang: "en",
			})).map((l) => stripTerminalSequences(l)).join("\n");
		};

		// 1. Run 5s (100s -> 105s)
		tracker.begin("m1", "T-1");
		now = 105_000;
		expect(renderMember(now)).toContain("running 00:05");
		expect(renderMember(now, "m1")).toContain("active 00:05");

		// 2. Enter waiting at 105s -> wait starts from 0 (00:20 at 125s), active = 5s + 20s = 00:25
		tracker.observe("m1", { kind: "waiting" });
		expect(tracker.get("m1")?.totalActiveMs).toBe(5_000);
		expect(tracker.get("m1")?.waitStartedAt).toBe(105_000);
		expect(tracker.get("m1")?.runStartedAt).toBe(undefined);
		now = 125_000;
		expect(renderMember(now)).toContain("waiting 00:20");
		const detailWait = renderMember(now, "m1");
		expect(detailWait).toContain("waiting 00:20");
		expect(detailWait).toContain("active 00:25");

		// 3. Re-enter running at 125s -> wait 20s settled into totalActiveMs (25s), run starts from 0 (00:07 at 132s)
		tracker.observe("m1", { kind: "agent_start" });
		expect(tracker.get("m1")?.totalActiveMs).toBe(25_000);
		expect(tracker.get("m1")?.runStartedAt).toBe(125_000);
		expect(tracker.get("m1")?.waitStartedAt).toBe(undefined);
		now = 132_000;
		expect(renderMember(now)).toContain("running 00:07");
		expect(renderMember(now, "m1")).toContain("active 00:32");

		// 4. Settle to idle at 132s -> 68s idle (132s -> 200s) is NOT added to active time
		tracker.observe("m1", { kind: "settled" });
		expect(tracker.get("m1")?.totalActiveMs).toBe(32_000);
		now = 200_000;
		expect(renderMember(now, "m1")).toContain("active 00:32");

		// 5. Flushing active durations while waiting settles the open wait span too
		tracker.begin("m1", "T-2");
		now = 203_000;
		tracker.observe("m1", { kind: "waiting" });
		now = 213_000;
		tracker.flushActiveDurations(now);
		expect(tracker.get("m1")?.totalActiveMs).toBe(45_000);
		expect(tracker.get("m1")?.waitStartedAt).toBe(undefined);
	} finally {
		Date.now = realNow;
	}
});

it("view/detail-auto-hides-timeline: entering boss/member or task detail automatically hides the timeline and restores it on exit", () => {
	const team = makeTeamFixture(1, 2);
	const source = dev<SnapshotSource>({
		...(makeSnapshotSource(team, {
			statuses: new Map([["m1", { name: "m1", state: "running", lastEventAt: 10_000, runStartedAt: 10_000 }]]),
		}) as object),
		inFlightTasks: () => [
			dev({
				taskId: "t-1",
				assigner: "boss",
				assignerLabel: "boss",
				target: "m1",
				targetLabel: "Manager 1",
				department: "Frontend",
				state: "active",
				title: "Sample task",
				text: "Task detail body",
				createdAt: 1_000,
			}),
		],
	});
	const feed = new ViewFeed();
	feed.pushMessage(dev<Parameters<typeof feed.pushMessage>[0]>({
		from: "boss",
		to: "m1",
		kind: "assign",
		summary: "hello timeline",
		ts: 10_000,
	}));
	const fakeTui = dev<TUI>({ terminal: { rows: 32, columns: 110 }, requestRender() {} });
	const comp = new OrdonViewComponent(
		fakeTui,
		fakeTheme("dark"),
		feed,
		dev<ConstructorParameters<typeof OrdonViewComponent>[3]>({
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "off", ascii: false, language: "en" }),
		}),
		[],
		() => {},
	);
	try {
		// Main view with default compact timeline shows the Timeline header
		const mainFrame = stripTerminalSequences(comp.render(110).join("\n"));
		expect(mainFrame).toContain("Timeline [");

		// Press Enter -> Boss detail page auto-hides the timeline
		comp.handleInput("\r");
		const bossDetailFrame = stripTerminalSequences(comp.render(110).join("\n"));
		expect(bossDetailFrame).toContain("BOSS details");
		expect(bossDetailFrame).not.toContain("Timeline [");

		// Press Esc -> returns to main view and restores the user's timeline preference
		comp.handleInput("\x1b");
		const restoredFrame = stripTerminalSequences(comp.render(110).join("\n"));
		expect(restoredFrame).toContain("Timeline [");
		expect(feed.prefs.timelineMode).toBe("compact");

		// Open Tasks pane (`k`) -> timeline auto-hides to maximize task panel height
		comp.handleInput("k");
		const tasksListOpenFrame = stripTerminalSequences(comp.render(110).join("\n"));
		expect(tasksListOpenFrame).not.toContain("Timeline [");

		// Open task detail (`Enter`) -> timeline stays hidden
		comp.handleInput("\r");
		const taskDetailFrame = stripTerminalSequences(comp.render(110).join("\n"));
		expect(taskDetailFrame).toContain("Task details");
		expect(taskDetailFrame).not.toContain("Timeline [");

		// Press Esc back to task list -> timeline stays hidden while `k` panel is open
		comp.handleInput("\x1b");
		const tasksListFrame = stripTerminalSequences(comp.render(110).join("\n"));
		expect(tasksListFrame).not.toContain("Timeline [");

		// Press Esc again back to main view -> timeline returns and preference is preserved
		comp.handleInput("\x1b");
		const mainRestoredFrame = stripTerminalSequences(comp.render(110).join("\n"));
		expect(mainRestoredFrame).toContain("Timeline [");
		expect(feed.prefs.timelineMode).toBe("compact");
	} finally {
		comp.dispose();
	}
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

it("view/waiting-tree-member-to-boss: a member waiting on boss keeps its waitingOn, edge, and non-warning tree row", () => {
	const team = makeTeamFixture(1, 2);
	const feed = new ViewFeed();
	feed.onBossTurnStart(9_000);
	feed.onBossTextDelta("working", 10_000);
	const statuses = new Map([
		["m1", { name: "m1", state: "waiting", lastEventAt: 10_000, waitStartedAt: 9_000 }],
	]);
	const source = dev<SnapshotSource>({
		...makeSnapshotSource(team, { statuses }),
		waitingTargets: () => new Map([["m1", ["boss", "ghost-member"]]]),
	});
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 10_500 });
	const m1 = memberOf(snap);
	expect(m1?.waitingOn).toEqual(["boss"]);
	expect(snap.waitingLinks.some((link) => link.from === "m1" && link.to === "boss")).toBe(true);
	expect(snap.waitingLinks.some((link) => link.to === "ghost-member")).toBe(false);
	const rows = buildWaitingTreeRows(snap);
	const m1Row = rows.find((row) => row.nodeId === "m1");
	const bossRow = rows.find((row) => row.nodeId === "boss");
	expect(m1Row?.statusNote).not.toContain("Waiting (no downstream target)");
	expect(m1Row?.isWarning).not.toBe(true);
	expect(bossRow?.nodeId).toBe("boss");
	expect(bossRow?.isWarning).not.toBe(true);

	const fallbackSource = dev<SnapshotSource>({
		...makeSnapshotSource(team, {
			statuses,
			pendingTasks: new Map([["T-boss", { target: "boss", text: "Report to boss", assigner: "m1" }]]),
		}),
	});
	const fallbackSnap = buildViewSnapshot(fallbackSource, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 10_500 });
	expect(memberOf(fallbackSnap)?.waitingOn).toEqual(["boss"]);
});

it("view/waiting-explicit-empty: an explicit empty wait target set never falls back to pending or running work", () => {
	const team = makeTeamFixture(2, 2);
	const feed = new ViewFeed();
	feed.onBossWait(60_000, 10_000);
	const source = dev<SnapshotSource>({
		...(makeSnapshotSource(team, {
			statuses: new Map([
				["m1", { name: "m1", state: "running", lastEventAt: 10_000, runStartedAt: 9_000 }],
				["m2", { name: "m2", state: "running", lastEventAt: 10_000, runStartedAt: 9_000 }],
			]),
			pendingTasks: new Map([["T-m1", { target: "m1", text: "pending work", assigner: "boss" }]]),
		}) as object),
		waitingTargets: () => new Map([["boss", []]]),
	});
	const snap = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now: 10_500 });
	expect(
		snap.boss.waitingOn,
		`an explicit empty wait must not fall back to pending/running workers: ${JSON.stringify(snap.boss.waitingOn)}`,
	).toBeUndefined();
	expect(
		snap.waitingLinks.filter((link) => link.from === "boss"),
		`no waiting edges may be fabricated for an explicit empty wait: ${JSON.stringify(snap.waitingLinks)}`,
	).toEqual([]);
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
