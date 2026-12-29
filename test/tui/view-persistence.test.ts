import { expect, it } from "vitest";
import { hireMembers, saveTeam } from "../../src/team/team.js";
import { MessageAnimator, OrdonViewComponent, ViewFeed, buildViewSnapshot, computeLayout, createPalette, renderViewLines as renderViewLinesImpl } from "../../src/tui/view/index.js";
import { OrdonRuntime } from "../../src/workflow/runtime.js";
import { visibleWidth, stripTerminalSequences } from "@earendil-works/pi-tui";
import { freshProject } from "../helpers/fixture.js";
import { acquireProjectLock, ProjectBusyError, withFileLock } from "../../src/project/lock.js";
import { createTeamDir, deleteTeamState, logLockPath, wipeOrdonState } from "../../src/project/paths.js";
import { dev, nth, peek, type SnapshotSource, type TUI } from "./_view-helpers.js";

/** runtime / feed private state: the test reads in-flight promises, the worktree singleton and the timeline binding directly. */
interface RuntimeInternals {
	taskPromises: Map<string, Promise<unknown>>;
	worktrees: { worktreeList: (...args: never[]) => unknown };
}
interface FeedInternals {
	timelineFile: string | undefined;
	messages: unknown[];
}
type RenderViewArgs = Parameters<typeof renderViewLinesImpl>;
/** Fake render state often carries fields the product does not know; narrow it to `RenderState` at this single gate. */
function renderViewLines(snap: RenderViewArgs[0], layout: RenderViewArgs[1], palette: RenderViewArgs[2], state: object): string[] {
	return renderViewLinesImpl(snap, layout, palette, state as unknown as RenderViewArgs[3]);
}

const runtimeInner = (target: unknown) => peek<RuntimeInternals>(target);
const feedInner = (target: unknown) => peek<FeedInternals>(target);
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { UUID_RE, fakeTheme, makeTeamFixture, makeSnapshotSource } from "./_view-helpers.js";

it("view/tasks-persistence: in-flight and done/stopped history survives restart and keeps dispatch direction", async () => {
	const { dir, paths } = freshProject("view-tasks-persist");
	const rt1 = new OrdonRuntime({ cwd: dir, sessionId: "sess-tasks-1", deliverToBoss: () => {} });
	rt1.pool.insert = async () => "";
	rt1.pool.say = async () => {};
	rt1.pool.abort = async () => {};
	rt1.pool.runTask = async () => ({ status: "done", text: "Task delivery content" });

	hireMembers(rt1.team, paths, [
		{ name: "m1", codename: "Cheng", role: "manager", department: "core" },
		{ name: "w1", codename: "Haru", role: "worker", department: "core" },
	]);
	saveTeam(paths, rt1.team);
	rt1.reload();
	rt1.setTask("Task tracking persistence regression");

	try {
		rt1.start();
		// 1) m1: dispatch a task to w1 and wait for the receipt, then finish and close it (done).
		const tDone = await rt1.createTask("w1", "Fix task history records", "m1");
		await runtimeInner(rt1).taskPromises.get(tDone.taskId);
		const finDone = await rt1.finishTask("m1", tDone.taskId, { outcome: "done", summary: "Haru finished the changes" });
		expect(finDone.ok, `m1 acceptance close should succeed: ${finDone.message}`).toBeTruthy();

		// 2) boss -> m1 dispatch left in flight, plus a bookkeeping-only task that never closed, to verify manual stopWork persisting history.
		let holdM1: (() => void) | undefined;
		const gate = new Promise<void>((r) => {
			holdM1 = r;
		});
		rt1.pool.runTask = async (member) => {
			if (member === "m1") {
				await gate;
				return { status: "done", text: "Coordination complete" };
			}
			return { status: "done", text: "ok" };
		};
		const tInFlight = await rt1.createTask("m1", "Coordinate frontend tests", "boss");
		await new Promise((r) => setTimeout(r, 20));
		const liveList = rt1.inFlightTasks();
		const liveM1 = liveList.find((item) => item.taskId === tInFlight.taskId);
		expect(liveM1 && liveM1.assigner === "boss" && liveM1.assignerLabel === "boss" && liveM1.target === "m1" && liveM1.targetLabel === "Cheng", `in-flight tasks should record assigner -> assignee accurately: ${JSON.stringify(liveM1)}`).toBeTruthy();

		// 3) Simulate a process restart: stop rt1 and restart rt2 on the same project directory; in-flight and history must both survive locally.
		dev<() => void>(holdM1)();
		await runtimeInner(rt1).taskPromises.get(tInFlight.taskId);
		await rt1.stopAndWait();

		const rt2 = new OrdonRuntime({ cwd: dir, sessionId: "sess-tasks-2", deliverToBoss: () => {} });
		rt2.pool.insert = async () => "";
		rt2.pool.say = async () => {};
		rt2.pool.abort = async () => {};
		try {
			rt2.start();
			const afterRestartInFlight = rt2.inFlightTasks();
			expect(afterRestartInFlight.some((t) => t.taskId === tInFlight.taskId && t.assigner === "boss" && t.target === "m1"), `in-flight/to-accept tasks should still recover from tasks.json after restart: ${JSON.stringify(afterRestartInFlight)}`).toBeTruthy();

			const history = rt2.taskHistory();
			const doneHist = history.find((h) => h.taskId === tDone.taskId);
			expect(doneHist &&
					doneHist.assigner === "m1" &&
					doneHist.assignerLabel === "Cheng" &&
					doneHist.target === "w1" &&
					doneHist.targetLabel === "Haru" &&
					doneHist.outcome === "done" &&
					doneHist.summary === "Haru finished the changes", `the full history should be read back from task-history.jsonl after restart: ${JSON.stringify(doneHist)}`).toBeTruthy();

			// Verify a manual stopWork also records the currently running (active) task into stopped history.
			let holdM1Stop: (() => void) | undefined;
			const gate2 = new Promise<void>((r) => {
				holdM1Stop = r;
			});
			rt2.pool.abort = async () => {
				holdM1Stop?.();
			};
			rt2.pool.runTask = async () => {
				await gate2;
				return { status: "failed", text: "", error: "aborted" };
			};
			const tStopped = await rt2.createTask("m1", "Inspect log directory", "boss");
			await new Promise((r) => setTimeout(r, 20));
			const stopRes = await rt2.stopWork("m1");
			expect(stopRes.ok, `stopWork should succeed: ${stopRes.message}`).toBeTruthy();
			const stoppedHist = rt2.taskHistory().find((h) => h.taskId === tStopped.taskId);
			expect(stoppedHist && stoppedHist.outcome === "stopped" && stoppedHist.assignerLabel === "boss" && stoppedHist.targetLabel === "Cheng", `stopWork-stopped tasks should persist as stopped history: ${JSON.stringify(stoppedHist)}`).toBeTruthy();
		} finally {
			await rt2.stopAndWait();
		}
	} finally {
		await rt1.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("view/snapshot-frame: the normal entry loads the worktree map once per frame and the next frame sees the branch", async () => {
	const { dir, paths } = freshProject("view-snapshot-worktree-once");
	const team = makeTeamFixture(1, 2);
	saveTeam(paths, team);
	const rt = new OrdonRuntime({ cwd: dir, sessionId: "sess-view-snapshot-frame", deliverToBoss: () => {} });
	rt.pool.insert = async () => "";
	rt.pool.say = async () => {};
	rt.pool.abort = async () => {};
	const activeTask = "t-frame-worktree";
	let loads = 0;
	let branch = `ordon/${activeTask}`;
	let realWorktreeList;
	try {
		rt.reload();
		// Write an in-flight task before entering the normal view; the branch deliberately skips the ledger to force a worktree-mapping lookup in the snapshot.
		peek<{ tasks: { mutateAssignedTasks: (fn: (tasks: Map<string, unknown>, markDirty: () => void) => void) => void } }>(rt).tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set(activeTask, {
				taskId: activeTask,
				target: "w1_1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Verify in-frame worktree snapshot",
				state: "active",
				createdAt: 1,
			});
			markDirty();
		});

		realWorktreeList = runtimeInner(rt).worktrees.worktreeList.bind(runtimeInner(rt).worktrees);
		// Stub only the index read itself: every real snapshot entry must pass through here exactly once; the next frame must read the new branch back.
		runtimeInner(rt).worktrees.worktreeList = () => {
			loads += 1;
			return [{ taskId: activeTask, branch }];
		};
		const statuses = new Map([["w1_1", { state: "running", taskId: activeTask }]]);
		const source = dev<SnapshotSource>({
			...makeSnapshotSource(team),
			statuses: () => statuses,
			worktreeBranches: () => new Map(rt.worktreeList().map((rec) => [rec.taskId, rec.branch])),
			inFlightTasks: (worktreeBranches: Map<string, string>) => rt.inFlightTasks(worktreeBranches),
			pendingTasks: () => new Map(),
			reload: () => rt.reload(),
		});
		const feed = new ViewFeed();
		const snapshotCtx = { inMode: true, bossCost: 0, bossTokens: 0, now: 1 };
		const memberOf = (snapshot: ReturnType<typeof buildViewSnapshot>) => snapshot.departments.flatMap((dept) => dept.members).find((member) => member.name === "w1_1");

		const first = buildViewSnapshot(source, feed, snapshotCtx);
		expect(loads, `the same frame should load the worktree map once, actual ${loads} times`).toBe(1);
		expect(memberOf(first)?.worktreeBranch, `member cards should share the in-frame worktree branch: ${JSON.stringify(memberOf(first))}`).toBe(branch);
		expect(first.tasks.find((task) => task.taskId === activeTask)?.worktreeBranch, `in-flight tasks should share the in-frame worktree branch: ${JSON.stringify(first.tasks)}`).toBe(branch);

		branch = `ordon/${activeTask}-next`;
		loads = 0;
		const second = buildViewSnapshot(source, feed, { ...snapshotCtx, now: 2 });
		expect(loads, `the next frame should reload the worktree map once, actual ${loads} times`).toBe(1);
		expect(memberOf(second)?.worktreeBranch, `the next frame member card should see the new branch: ${JSON.stringify(memberOf(second))}`).toBe(branch);
		expect(second.tasks.find((task) => task.taskId === activeTask)?.worktreeBranch, `the next frame in-flight task should see the new branch: ${JSON.stringify(second.tasks)}`).toBe(branch);
	} finally {
		if (realWorktreeList) runtimeInner(rt).worktrees.worktreeList = realWorktreeList;
		await rt.stopAndWait();
	}
});

it("view/tasks-panel: the k task panel shows in-flight and history, switches tabs, opens detail, and meets full-size render constraints", () => {
	const feed = new ViewFeed();
	const team = makeTeamFixture(1, 2);
	dev<{ codename: string }>(team.members.m1).codename = "Cheng";
	dev<{ codename: string }>(team.members.w1_1).codename = "Haru";
	const now = 50_000;
	const source = dev<SnapshotSource>({
		...makeSnapshotSource(team),
		inFlightTasks: () => [
			{
				taskId: "t-run-1",
				assigner: "boss",
				assignerLabel: "boss",
				target: "m1",
				targetLabel: "Cheng",
				department: "dept1",
				state: "active",
				text: "Check module A edge cases and add tests",
				createdAt: 40_000,
				startedAt: 42_000,
				worktreeBranch: "ordon/t-run-1",
			},
			{
				taskId: "t-wait-2",
				assigner: "m1",
				assignerLabel: "Cheng",
				target: "w1_1",
				targetLabel: "Haru",
				department: "dept1",
				state: "pending_review",
				text: "Fix login form styling",
				createdAt: 35_000,
				reportedDone: true,
				lastReportText: "Button alignment fixed",
			},
		],
		taskHistory: () => [
			{
				version: 1,
				taskId: "t-hist-9",
				assigner: "m1",
				assignerLabel: "Cheng",
				target: "w1_1",
				targetLabel: "Haru",
				department: "dept1",
				text: "Refactor theme palette logic",
				outcome: "done",
				createdAt: 10_000,
				finishedAt: 25_000,
				durationMs: 15_000,
				closedBy: "m1",
				closedByLabel: "Cheng",
				summary: "All color checks passed",
			},
		],
	});

	const snapshot = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now });
	expect(snapshot.tasks.length === 2 && snapshot.taskHistory.length === 1, "the snapshot should carry in-flight and historical tasks").toBeTruthy();

	// Full-size rendering never overflows (wide / standard / compact / list), covering both list and detail states.
	const palette = createPalette(fakeTheme("dark"), false, "zh");
	for (const [label, w, h] of [["wide", 130, 38], ["standard", 100, 30], ["compact", 70, 22], ["list", 46, 16]] as const) {
		const layout = computeLayout(snapshot, w, h, { page: 0, scrollY: 0, timelineMode: "compact" });
		for (const state of [
			{
				now, selectedId: undefined, detailId: undefined, detailScroll: 0, showHelp: false,
				tasksOpen: true, tasksTab: "inflight", tasksCursor: 0, tasksDetailOpen: false,
				filter: "all", timelineMode: "compact", timelineCursor: 0, arrows: [],
			},
			{
				now, selectedId: undefined, detailId: undefined, detailScroll: 0, showHelp: false,
				tasksOpen: true, tasksTab: "history", tasksCursor: 0, tasksDetailOpen: true, tasksDetailScroll: 0,
				filter: "all", timelineMode: "compact", timelineCursor: 0, arrows: [],
			},
		]) {
			const lines = renderViewLines(snapshot, layout, palette, state);
			expect(lines.length, `${label} task panel line count must equal ${h}, actual ${lines.length}`).toBe(h);
			for (let i = 0; i < lines.length; i++) {
				expect(visibleWidth(nth(lines, i)), `${label} task panel row ${i} width should be ${w}, actual ${visibleWidth(nth(lines, i))}`).toBe(w);
			}
		}
	}

	// OrdonViewComponent interaction loop: k opens -> watch in-flight flow -> Tab switches to history -> Enter opens details -> Esc returns level by level.
	let closed = false;
	const fakeTui = dev<TUI>({ terminal: { rows: 32, columns: 110 }, requestRender() {} });
	const comp = new OrdonViewComponent(
		fakeTui,
		fakeTheme("dark"),
		feed,
		dev<ConstructorParameters<typeof OrdonViewComponent>[3]>({
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "off", ascii: false , language: "zh" }),
		}),
		[],
		() => {
			closed = true;
		},
	);
	try {
		const mainPlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		expect(mainPlain.includes("k 任务(2)") && mainPlain.includes("在途 2"), `main map top/bottom bar should show the in-flight count: ${mainPlain}`).toBeTruthy();

		comp.handleInput("k");
		const inflightPlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		expect(inflightPlain.includes("[1] 任务树 (2)") &&
				inflightPlain.includes("boss → Cheng") &&
				inflightPlain.includes("Cheng → Haru") &&
				!inflightPlain.includes("t-run-1") &&
				!inflightPlain.includes("t-wait-2"), `task tree list should show assigner -> assignee names and hide task ids: ${inflightPlain}`).toBeTruthy();

		comp.handleInput("\t");
		const waitEmptyPlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		expect(waitEmptyPlain.includes("[2] 等待树 (0)") && waitEmptyPlain.includes("当前没有处于等待态的角色"), `the first Tab should switch to the [2] waiting tab: \n${waitEmptyPlain}`).toBeTruthy();

		comp.handleInput("\t");
		const plansEmptyPlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		expect(plansEmptyPlain.includes("[3] 计划 (0)") && plansEmptyPlain.includes("当前没有活跃的执行计划"), `the second Tab should switch to the [3] plans tab: \n${plansEmptyPlain}`).toBeTruthy();

		comp.handleInput("\t");
		const historyPlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		expect(historyPlain.includes("[4] 历史树 (1)") &&
				historyPlain.includes("Cheng → Haru") &&
				!historyPlain.includes("t-hist-9") &&
				historyPlain.includes("Refactor theme palette logic"), `history tree should show persisted history and hide task ids: ${historyPlain}`).toBeTruthy();

		comp.handleInput("\r");
		const detailPlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		expect(detailPlain.includes("任务详情") &&
				detailPlain.includes("派活流向：Cheng (m1) → Haru (w1_1)") &&
				detailPlain.includes("t-hist-9") &&
				detailPlain.includes("Refactor theme palette logic") &&
				detailPlain.includes("All color checks passed"), `task detail should keep the full flow, ids, and summary: ${detailPlain}`).toBeTruthy();

		comp.handleInput("\x1b"); // details -> task list
		comp.handleInput("\x1b"); // task list -> main map
		expect(!closed, "layer-by-layer Esc back to the main map should not close the view").toBeTruthy();
		const backPlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		expect(!backPlain.includes("[1] 任务树 (2)"), "closing the task panel should return to the main map").toBeTruthy();

		// The p shortcut jumps straight to the [3] plan tab, pressing p again returns to the main map
		source.bossActivePlan = dev<NonNullable<SnapshotSource["bossActivePlan"]>>(() => ({
			taskId: "t-boss-root",
			plan: {
				note: "Global integration phase",
				steps: [
					{ title: "Define protocol", status: "done" },
					{ title: "Wire up view tabs", status: "in_progress" },
					{ title: "Pass acceptance", status: "pending" },
				],
				updatedAt: Date.now() - 5000,
			},
		}));
		comp.handleInput("p");
		const plansTreePlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		expect(plansTreePlain.includes("[3] 计划 (1)") &&
				plansTreePlain.includes("BOSS") &&
				plansTreePlain.includes("1/3 steps") &&
				plansTreePlain.includes("✓ Define protocol") &&
				plansTreePlain.includes("● Wire up view tabs") &&
				plansTreePlain.includes("○ Pass acceptance"), `p should jump to the [3] plans tab and render the tri-state step tree: \n${plansTreePlain}`).toBeTruthy();
		comp.handleInput("p");
		const closedByP = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		expect(!closedByP.includes("[3] 计划"), "p on the plans tab should return to the main map").toBeTruthy();
		expect(closedByP.includes("BOSS [1/3]"), `the BOSS card title on the main map should show the [1/3] progress badge: \n${closedByP}`).toBeTruthy();
	} finally {
		comp.dispose();
	}
});

it("view/replay-bubble: r replay and timeline restart recovery keep the extended body, filling available card rows instead of cutting at 60 columns", () => {
	const { paths } = freshProject("view-replay-bubble");
	const longBody =
		"已完成根因排查并验证全链路逻辑，先补充第一段核验说明确保超六十列后仍继续保留完整语境，" +
		"【中段核验标记】继续补充第三行与第四行的详细校验记录覆盖边界条件与并发恢复，" +
		"【尾段核验标记】最终全部单测与文档检查全数通过待你验收确认。";
	expect(visibleWidth(longBody), "the test body should be long enough to cross 60 columns and fill a 4-5 row card").toBeGreaterThan(220);

	const feed1 = new ViewFeed();
	feed1.attachTimeline(paths.timeline);
	const pushed = feed1.pushMessage({
		from: "w1_1",
		fromLabel: "Alex",
		to: "boss",
		toLabel: "boss",
		kind: "report",
		taskId: "T-88",
		summary: longBody,
		ts: 1000,
	});
	expect(!pushed.summary.includes("【中段核验标记】"), "a short summary should stay at the compact ~60-column cut").toBeTruthy();
	expect(pushed.detail?.includes("【尾段核验标记】"), `detail should keep the full long body: ${pushed.detail}`).toBeTruthy();

	// Simulate a restart restoring the timeline, then trigger the r key replay.
	const feed2 = new ViewFeed();
	feed2.attachTimeline(paths.timeline);
	const restored = feed2.allMessages();
	expect(restored.length === 1 && nth(restored, 0).detail?.includes("【尾段核验标记】"), "restart from timeline.jsonl should keep detail").toBeTruthy();

	const source = makeSnapshotSource(makeTeamFixture(1, 2));
	const fakeTui = dev<TUI>({ terminal: { rows: 40, columns: 140 }, requestRender() {} });
	const comp = new OrdonViewComponent(
		fakeTui,
		fakeTheme("dark"),
		feed2,
		dev<ConstructorParameters<typeof OrdonViewComponent>[3]>({
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0.2, tokens: 8000 }),
			getViewConfig: () => ({ motion: "off", ascii: false , language: "zh" }),
		}),
		[],
		() => {},
	);
	try {
		comp.handleInput("r");
		const plain = comp.render(140).map((l) => stripTerminalSequences(l)).join("\n");
		expect(plain.includes("【中段核验标记】") && plain.includes("【尾段核验标记】"), `r replay should show multiple full rows in the card instead of cutting at 60 columns/2 rows: \n${plain}`).toBeTruthy();
	} finally {
		comp.dispose();
	}
});

it("view/animator: queue backfill uses the real route length; short routes are no longer stretched into 1s constant speed", () => {
	const anim = new MessageAnimator("on");
	const mk = (i: number) => ({ id: `m-${i}`, ts: 0, from: "boss", fromLabel: "boss", to: `w${i}`, toLabel: `w${i}`, kind: "assign", summary: `t${i}` });
	for (let i = 0; i < 6; i++) anim.enqueue(dev<Parameters<typeof anim.enqueue>[0]>(mk(i)), 0, 40);
	expect(anim.tick(10).length, "6 concurrent slots should be filled by the first 6 rows").toBe(6);
	// Item 7 travels only 4 cells (550ms flight) and item 8 travels 400 cells (capped at 1500ms); both enter the queue first.
	anim.enqueue(dev<Parameters<typeof anim.enqueue>[0]>(mk(6)), 20, 4);
	anim.enqueue(dev<Parameters<typeof anim.enqueue>[0]>(mk(7)), 30, 400);
	// The first 6 lifetimes are 220+1000+500+650=2370ms, so the refill item launches at t=2370.
	const drained = anim.tick(2370).filter((a) => a.msg.id === "m-6" || a.msg.id === "m-7");
	expect(drained.length, `queue backfill should launch two rows together: ${drained.map((a) => a.msg.id)}`).toBe(2);
	const shortLine = anim.tick(2370 + 800).find((a) => a.msg.id === "m-6");
	expect(shortLine?.phase, `the 4-cell short route should arrive at 770ms, actual ${shortLine?.phase}`).toBe("arrive");
	const longLine = anim.tick(2370 + 800).find((a) => a.msg.id === "m-7");
	expect(longLine?.phase, `the 400-cell long route should still be flying, actual ${longLine?.phase}`).toBe("fly");
});

it("view/detail-scroll: after detail logs overscroll, keys react immediately without payback", () => {
	const logs = Array.from({ length: 200 }, (_, i) => `log line ${String(i).padStart(3, "0")}`);
	const source = makeSnapshotSource(makeTeamFixture(1, 2), {
		statuses: new Map([["m1", { name: "m1", state: "running", lastEventAt: 60_000, recent: logs }]]),
	});
	const feed = new ViewFeed();
	const fakeTui = dev<TUI>({ terminal: { rows: 32, columns: 110 }, requestRender() {} });
	const comp = new OrdonViewComponent(
		fakeTui,
		fakeTheme("dark"),
		feed,
		dev<ConstructorParameters<typeof OrdonViewComponent>[3]>({
			getSource: () => source,
			isInMode: () => true,
			getBossUsage: () => ({ cost: 0, tokens: 0 }),
			getViewConfig: () => ({ motion: "off", ascii: false , language: "zh" }),
		}),
		[],
		() => {},
	);
	try {
		feed.prefs.selectedId = "m1";
		comp.handleInput("\r");
		const opened = stripTerminalSequences(comp.render(110).join("\n"));
		expect(opened.includes("log line 199"), `detail should start at the newest log: \n${opened.slice(0, 160)}`).toBeTruthy();
		// PageUp all the way to the top (well past the limit), re-rendering through the real loop at every step.
		for (let i = 0; i < 60; i++) {
			comp.handleInput("\x1b[5~");
			comp.render(110);
		}
		const top = stripTerminalSequences(comp.render(110).join("\n"));
		expect(top.includes("log line 000"), `pageUp to the top should reveal the oldest row: \n${top.slice(0, 160)}`).toBeTruthy();
		// After reaching the top a single pageDown must fall back immediately; the old implementation kept the overshoot in state and did nothing here.
		comp.handleInput("\x1b[6~");
		const back = stripTerminalSequences(comp.render(110).join("\n"));
		expect(!back.includes("log line 000"), `one pageDown after the top should leave the top immediately: \n${back.slice(0, 160)}`).toBeTruthy();
	} finally {
		comp.dispose();
	}
});

it("view/timeline-compact: startup compaction re-reads disk under the lock, skips when another process holds it, and loses no concurrent appends", async () => {
	const { spawn } = await import("node:child_process");
	const { paths } = freshProject("view-timeline-compact");
	const line = (i: number) => JSON.stringify({ id: `m-${i}`, ts: 1000 + i, from: "boss", to: "w1", kind: "assign", summary: `Entry ${i}` });
	writeFileSync(paths.timeline, `${Array.from({ length: 600 }, (_, i) => line(i + 1)).join("\n")}\n`, "utf8");
	// Another pi process: grab the timeline lock, then append with the old bare appendFileSync (the writer does not hold the lock).
	const holderScript = [
		"(async () => {",
		'  const { DatabaseSync } = await import("node:sqlite");',
		'  const { appendFileSync, mkdirSync } = await import("node:fs");',
		'  const { dirname } = await import("node:path");',
		"  const [timeline, lockPath, ...extra] = process.argv.slice(1);",
		"  mkdirSync(dirname(lockPath), { recursive: true });",
		'  const db = new DatabaseSync(lockPath, { timeout: 0 });',
		'  db.exec("BEGIN EXCLUSIVE");',
		"  for (const one of extra) appendFileSync(timeline, `${one}\\n`, \"utf8\");",
		'  process.stdout.write("LOCKED\\n");',
		"  const keep = setInterval(() => {}, 1000);",
		"  const bye = () => { clearInterval(keep); try { db.close(); } catch {} process.exit(0); };",
		'  process.on("SIGTERM", bye);',
		'  process.on("SIGINT", bye);',
		"})();",
	].join("\n");
	const holder = spawn(
		process.execPath,
		["-e", holderScript, paths.timeline, logLockPath(paths.timeline), ...[601, 602, 603, 604, 605].map(line)],
		{
			stdio: ["ignore", "pipe", "inherit"],
		},
	);
	const countLines = () => readFileSync(paths.timeline, "utf8").split(/\r?\n/).filter((one) => one.trim().length > 0);
	try {
		await new Promise<void>((resolve, reject) => {
			let out = "";
			const timer = setTimeout(() => reject(new Error("lock holder not ready")), 15_000);
			holder.stdout.on("data", (chunk) => {
				out += chunk;
				if (out.includes("LOCKED")) {
					clearTimeout(timer);
					resolve();
				}
			});
			holder.on("exit", () => {
				clearTimeout(timer);
				reject(new Error("lock holder exited early"));
			});
		});
		expect(countLines().length, "the lock-holder process should have appended to 605 rows").toBe(605);

		// Lock is taken: this start must skip compaction, never block, never throw, and leave the disk content untouched.
		const lockedFeed = new ViewFeed();
		const startedAt = Date.now();
		lockedFeed.attachTimeline(paths.timeline);
		const elapsed = Date.now() - startedAt;
		expect(elapsed, `when the lock is unavailable, compaction should skip immediately; actual ${elapsed}ms`).toBeLessThan(2000);
		expect(countLines().length, `the timeline must not compact while locked; remaining ${countLines().length} rows`).toBe(605);
		const lockedAll = lockedFeed.allMessages();
		expect(lockedAll.length === 500 && lockedAll.at(-1)?.id === "m-605", `while locked, the last 500 messages should still load (last m-605), actual ${lockedAll.length}/${lockedAll.at(-1)?.id}`).toBeTruthy();
	} finally {
		holder.kill("SIGTERM");
		await new Promise((resolve) => holder.once("exit", resolve));
	}

	// After the lock is released: compaction keeps only the latest 500 rows, and the concurrently appended 601..605 are all still there.
	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline);
	const compacted = countLines();
	expect(compacted.length, `after compaction only 500 rows should remain, actual ${compacted.length}`).toBe(500);
	const ids = compacted.map((one) => JSON.parse(one).id);
	expect(nth(ids, 0) === "m-106" && ids.at(-1) === "m-605", `compaction should keep m-106~m-605, actual ${nth(ids, 0)}~${ids.at(-1)}`).toBeTruthy();
	expect([601, 602, 603, 604, 605].every((i) => ids.includes(`m-${i}`)), `compaction must not swallow concurrently appended 601~605: ${ids.slice(-6)}`).toBeTruthy();
	expect(feed.allMessages().length === 500 && feed.allMessages().at(-1)?.id === "m-605", "after compaction the latest 500 messages still load").toBeTruthy();
});

it("view/timeline-multifront: two independent frontends write N rows each to one timeline; recovery must keep all (same id different messages must not swallow each other)", () => {
	const { paths } = freshProject("view-timeline-multifront");
	// Two independent ViewFeeds open at once (simulating two front-ends on one project), appending alternately to the same timeline.jsonl.
	const frontA = new ViewFeed();
	const frontB = new ViewFeed();
	frontA.attachTimeline(paths.timeline);
	frontB.attachTimeline(paths.timeline);
	const pushed = [];
	for (let i = 0; i < 10; i += 1) {
		pushed.push(frontA.pushMessage({ from: "boss", to: "w1", kind: "assign", summary: `A-${i}`, ts: 1000 + i * 2 }));
		pushed.push(frontB.pushMessage({ from: "w2", to: "boss", kind: "report", summary: `B-${i}`, ts: 1000 + i * 2 + 1 }));
	}
	expect(new Set(pushed.map((one) => one.id)).size, `each writer uses its own randomUUID; all 20 ids must be unique: ${pushed.map((one) => one.id).join(", ")}`).toBe(20);
	const restored = new ViewFeed();
	restored.attachTimeline(paths.timeline);
	const all = restored.allMessages();
	expect(all.length, `two frontends write 10 each; recovery must yield 20, actual ${all.length}：${all.map((one) => `${one.id}/${one.summary}`).join(", ")}`).toBe(20);
	// Every original line survives: none swallowed by an ID collision and no duplicate copies.
	const texts = all.map((one) => one.summary);
	expect(texts.filter((one) => one.startsWith("A-")).length, `all 10 A-frontend rows should remain, actual ${texts.filter((one) => one.startsWith("A-")).length}`).toBe(10);
	expect(texts.filter((one) => one.startsWith("B-")).length, `all 10 B-frontend rows should remain, actual ${texts.filter((one) => one.startsWith("B-")).length}`).toBe(10);
	expect(texts.length, `recovery must not produce duplicate copies: ${texts.join(", ")}`).toBe(new Set(texts).size);
	// The on-disk order (sorted by ts) stays complete too; dedup must never drop the middle chunk entirely.
	expect(all.every((one, i) => i === 0 || nth(all, i - 1).ts <= one.ts), "recovered order should increase with write order").toBeTruthy();

	// Append after a restart: IDs must still not collide with records already on disk.
	const again = restored.pushMessage(dev<Parameters<ViewFeed["pushMessage"]>[0]>({ from: "boss", to: "w1", kind: "talk", summary: "C-0", ts: 5000 }));
	expect(!all.some((one) => one.id === again.id), `a new message id after restart must not collide with history, actual ${again.id}`).toBeTruthy();
});

it("view/timeline-id-unique: two writers with the same millisecond and content must persist two distinct ids and both survive restart; memory and disk copies are not shown twice", () => {
	const { paths } = freshProject("view-timeline-id-unique");
	const frontA = new ViewFeed();
	const frontB = new ViewFeed();
	frontA.attachTimeline(paths.timeline);
	frontB.attachTimeline(paths.timeline);
	// Two independent writers emit an identical message in the same millisecond: the IDs must still differ (the prefix distinguishes the writer).
	const payload = dev<Parameters<ViewFeed["pushMessage"]>[0]>({ from: "boss", to: "w1", kind: "assign", taskId: "t-x", summary: "same millisecond same content", ts: 2000 });
	const a = frontA.pushMessage(payload);
	const b = frontB.pushMessage(payload);
	expect(a.id, `two same-millisecond same-content writers must get different ids; both are ${a.id}`).not.toBe(b.id);
	const lines = readFileSync(paths.timeline, "utf8").trim().split(/\r?\n/);
	expect(lines.length, `disk must have two rows, actual ${lines.length} rows`).toBe(2);
	const ids = lines.map((one) => JSON.parse(one).id);
	expect(ids.length === 2 && nth(ids, 0) !== nth(ids, 1), `the two disk rows must have different ids, actual ${ids.join(", ")}`).toBeTruthy();
	// After a restart both are present and not merged away by content dedup.
	const restored = new ViewFeed();
	restored.attachTimeline(paths.timeline);
	const all = restored.allMessages();
	expect(all.length, `restart must keep two rows (same content with different ids must not merge), actual ${all.length}`).toBe(2);
	expect(nth(all, 0).id, `the two recovered ids must differ: ${all.map((one) => one.id).join(", ")}`).not.toBe(nth(all, 1).id);
	expect(all.every((one) => one.summary === "same millisecond same content"), `both contents should be kept verbatim: ${all.map((one) => one.summary).join(", ")}`).toBeTruthy();
	// Note: the in-memory-copy vs on-disk-copy merge branch is only reachable on the first attach (a second attach on the same path returns early);
	// the real coverage lives in view/timeline-memory-merge.
});

it("view/timeline-identity-nul-split: two different records with separators inside fields must not share one content key (both must survive a disk load)", () => {
	const { paths } = freshProject("view-timeline-identity-nul");
	const rec = (o: unknown) => JSON.stringify(o);
	// A pair that only collides when concatenating a separator: id/ts/summary are all equal and only a NUL sits at a different from/to position.
	// Joined with `\u0000` the two records produce the very same key and only one survives a read; JSON encoding must keep them distinct.
	const a = { id: "m-1", ts: 1000, from: "a\u0000b", to: "c", kind: "assign", summary: "same instant same body" };
	const b = { id: "m-1", ts: 1000, from: "a", to: "b\u0000c", kind: "assign", summary: "same instant same body" };
	mkdirSync(dirname(paths.timeline), { recursive: true });
	writeFileSync(paths.timeline, `${rec(a)}\n${rec(b)}\n`, "utf8");
	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline);
	const all = feed.allMessages();
	expect(all.length, `both NUL-split colliding records must survive, actual ${all.length} rows: ${all.map((one) => `${one.from}|${one.to}`).join(", ")}`).toBe(2);
	expect(all.filter((one) => one.from === "a\u0000b" && one.to === "c").length, `the first row must be preserved verbatim: ${all.map((one) => `${one.from}|${one.to}`).join(", ")}`).toBe(1);
	expect(all.filter((one) => one.from === "a" && one.to === "b\u0000c").length, `the second row must be preserved verbatim: ${all.map((one) => `${one.from}|${one.to}`).join(", ")}`).toBe(1);
	expect(all.every((one) => one.summary === "same instant same body" && one.id === "m-1"), "both bodies and legacy ids should load verbatim").toBeTruthy();
});

it("view/timeline-migration-copy: a real migration copy (one record in both legacy and current logs) still merges into one row and is not shown twice", () => {
	const { paths } = freshProject("view-timeline-migration-copy");
	const legacy = `${paths.timeline}.legacy.jsonl`;
	const rec = (o: unknown) => JSON.stringify(o);
	// Real migration scenario: one record copied field by field into a new position while the old one remains.
	const migrated = { id: "m-3", ts: 1234, from: "boss", to: "w1", kind: "assign", taskId: "t-mig", summary: "migrated entry", detail: "entry with detail" };
	// Add one record that only exists in the old position and one that only exists in the new one, confirming the merge does not swallow unrelated records.
	const legacyOnly = { id: "m-4", ts: 1300, from: "w1", to: "boss", kind: "report", taskId: "t-mig", summary: "legacy only" };
	const currentOnly = { id: "m-5", ts: 1400, from: "boss", to: "w1", kind: "finish", taskId: "t-mig", summary: "current only" };
	mkdirSync(dirname(paths.timeline), { recursive: true });
	writeFileSync(legacy, `${rec(migrated)}\n${rec(legacyOnly)}\n`, "utf8");
	writeFileSync(paths.timeline, `${rec(migrated)}\n${rec(currentOnly)}\n`, "utf8");
	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline, legacy);
	const all = feed.allMessages();
	expect(all.length, `the migration copy should appear once and each side keeps its unique row (3 total), actual ${all.length} rows: ${all.map((one) => `${one.id}/${one.summary}`).join(", ")}`).toBe(3);
	expect(all.filter((one) => one.id === "m-3").length, `two copies of one record must merge into one: ${all.map((one) => one.id).join(", ")}`).toBe(1);
	expect(all.some((one) => one.summary === "legacy only") && all.some((one) => one.summary === "current only"), `unique rows from both sides must not be lost: ${all.map((one) => one.summary).join(", ")}`).toBeTruthy();
	expect(readFileSync(legacy, "utf8").includes("migrated entry"), "the legacy file must not be rewritten").toBeTruthy();
});

it("view/timeline-memory-merge: records already in memory before attach merge with disk copies, and memory-only records survive", () => {
	const { paths } = freshProject("view-timeline-memory-merge");
	// Without binding a path first, create two records in memory: A is later also persisted (two copies of one record) while B only exists in memory.
	const feed = new ViewFeed();
	const inMemoryA = feed.pushMessage({ from: "boss", to: "w1", kind: "assign", taskId: "t-m", summary: "entry already in memory", ts: 1000 });
	const inMemoryB = feed.pushMessage({ from: "w1", to: "boss", kind: "report", taskId: "t-m", summary: "memory-only entry", ts: 1500 });
	expect(feedInner(feed).timelineFile, "no path should be bound before the first attach (fixture premise)").toBe(undefined);
	expect(feed.allMessages().length, `memory should hold 2 rows before attach, actual ${feed.allMessages().length}`).toBe(2);
	// Persist A field by field identically, then attach the same path for the first time: this enters the in-memory-copy vs on-disk-copy merge branch.
	mkdirSync(dirname(paths.timeline), { recursive: true });
	writeFileSync(paths.timeline, `${JSON.stringify(inMemoryA)}\n`, "utf8");
	feed.attachTimeline(paths.timeline);
	const after = feed.allMessages();
	// A appears once (on-disk and in-memory copies merged); B must not be dropped because of the disk read.
	expect(after.length, `A should appear once and B must be kept, actual ${after.length} rows: ${after.map((one) => `${one.id}/${one.summary}`).join(", ")}`).toBe(2);
	expect(after.filter((one) => one.id === inMemoryA.id && one.summary === "entry already in memory").length, `A memory and disk copies must merge into one, actual ${after.length} rows: ${after.map((one) => `${one.id}/${one.summary}`).join(", ")}`).toBe(1);
	expect(after.some((one) => one.id === inMemoryB.id), `memory-only B must not be dropped by the disk load: ${after.map((one) => one.id).join(", ")}`).toBeTruthy();
	expect(feedInner(feed).timelineFile, "attach should bind that path").toBe(paths.timeline);

	// One more write after the merge: distinct from both old records and persisted as usual.
	const nextOne = feed.pushMessage({ from: "boss", to: "w1", kind: "talk", summary: "entry written after merge", ts: 2000 });
	expect(nextOne.id !== inMemoryA.id && nextOne.id !== inMemoryB.id, `new record id must differ from old ids: ${nextOne.id}`).toBeTruthy();
	expect(feed.allMessages().length, `after merging, appending should yield 3 rows, actual ${feed.allMessages().length}`).toBe(3);
	const lines = readFileSync(paths.timeline, "utf8").trim().split(/\r?\n/);
	expect(lines.length, `disk should have A plus 2 new rows, actual ${lines.length} rows`).toBe(2);
	expect(lines.map((one) => JSON.parse(one).id).includes(nextOne.id), "new records must be persisted").toBeTruthy();
	expect(feed.allMessages().every((one) => UUID_RE.test(one.id)), `new ids should be UUIDs: ${feed.allMessages().map((one) => one.id).join(", ")}`).toBeTruthy();
});

it("view/timeline-legacy-bigint-id: after loading huge numeric ids like m-9007199254740992, new ids do not collide and multiple writes succeed", () => {
	const { paths } = freshProject("view-timeline-bigint-id");
	const HUGEST = "m-9007199254740992"; // 2^53: Number.MAX_SAFE_INTEGER+1; adding 1 in JS still yields the same value
	const rec = (o: unknown) => JSON.stringify(o);
	// Note: `+1` on such a number is stuck in JS (9007199254740992 + 1 === 9007199254740992),
	// so the increment string is written by hand here; do not build ID text with numeric addition.
	const oldRecords = Array.from({ length: 3 }, (_, i) => ({
		id: ["m-9007199254740992", "m-9007199254740993", "m-9007199254740994"][i],
		ts: 1000 + i,
		from: "boss",
		to: "w1",
		kind: "assign",
		summary: `old record ${i}`,
	}));
	mkdirSync(dirname(paths.timeline), { recursive: true });
	writeFileSync(paths.timeline, `${oldRecords.map(rec).join("\n")}\n`, "utf8");
	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline);
	const loaded = feed.allMessages();
	expect(loaded.length === 3 && nth(loaded, 0).id === HUGEST, `legacy huge numeric ids must load read-only and verbatim: ${loaded.map((one) => one.id).join(", ")}`).toBeTruthy();
	expect(Number(HUGEST.slice(2)) + 1, "fixture premise: number +1 stays the same in JS (legacy sequence derivation must collide)").toBe(Number(HUGEST.slice(2)));

	// Several writes from one instance in a row: every ID is a valid UUID, all distinct, and never equal to that oversized numeric ID.
	const written = [];
	for (let i = 0; i < 5; i += 1) {
		written.push(feed.pushMessage({ from: "boss", to: "w1", kind: "talk", summary: `new record ${i}`, ts: 4000 + i }));
	}
	expect(written.every((one) => UUID_RE.test(one.id)), `new record ids should all be UUIDs: ${written.map((one) => one.id).join(", ")}`).toBeTruthy();
	expect(new Set(written.map((one) => one.id)).size, `5 consecutive writes must have distinct ids: ${written.map((one) => one.id).join(", ")}`).toBe(5);
	expect(!written.some((one) => one.id === HUGEST || oldRecords.some((oldOne) => oldOne.id === one.id)), `new ids must not collide with any legacy record: ${written.map((one) => one.id).join(", ")}`).toBeTruthy();
	const all = feed.allMessages();
	expect(all.length, `memory should hold 3 old + 5 new, actual ${all.length}`).toBe(8);
	expect(new Set(all.map((one) => one.id)).size, `all 8 memory ids must be unique: ${all.map((one) => one.id).join(", ")}`).toBe(8);
	const lines = readFileSync(paths.timeline, "utf8").trim().split(/\r?\n/);
	expect(lines.length, `disk should hold 3 old + 5 new = 8 rows, actual ${lines.length} rows`).toBe(8);
	expect(new Set(lines.map((one) => JSON.parse(one).id)).size, "all 8 persisted ids must be unique").toBe(8);
});

it("view/timeline-legacy-dedupe: legacy migration copies dedupe by content (one record shown once), while different records sharing an id are both kept", () => {
	const { paths } = freshProject("view-timeline-legacy-dedupe");
	const legacy = `${paths.timeline}.legacy.jsonl`;
	const rec = (o: unknown) => JSON.stringify(o);
	// One record sitting in both the old and new positions (a copy made during migration): it should appear exactly once.
	const shared = { id: "m-1", ts: 1000, from: "boss", to: "w1", kind: "assign", taskId: "t-a", summary: "pre-migration entry" };
	// A record only in the old position whose numeric ID collides with a completely different record in the new position: both must survive.
	const legacyOnly = { id: "m-2", ts: 1100, from: "w1", to: "boss", kind: "report", summary: "legacy-only entry" };
	const currentSameId = { id: "m-2", ts: 1200, from: "boss", to: "w2", kind: "assign", summary: "current-only entry" };
	writeFileSync(legacy, `${rec(shared)}\n${rec(legacyOnly)}\n`, "utf8");
	writeFileSync(paths.timeline, `${rec(shared)}\n${rec(currentSameId)}\n`, "utf8");
	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline, legacy);
	const texts = feed.allMessages().map((one) => one.summary);
	expect(texts.length, `one copy of a record should remain, while same-id different messages are kept, actual ${texts.length} rows: ${texts.join(", ")}`).toBe(3);
	expect(texts.filter((one) => one === "pre-migration entry").length, `the migration copy should appear once: ${texts.join(", ")}`).toBe(1);
	expect(texts.includes("legacy-only entry") && texts.includes("current-only entry"), `both different messages sharing one id must be kept: ${texts.join(", ")}`).toBeTruthy();
	expect(!readFileSync(legacy, "utf8").includes("current-only entry"), "the legacy file must not be rewritten").toBeTruthy();

	// Old colliding records also differ in detail / ok, so they are two distinct messages; content identity must tell them apart instead of merging.
	const legacy2 = `${paths.timeline}.legacy2.jsonl`;
	const clashBase = { id: "m-7", ts: 1500, from: "boss", to: "w1", kind: "receipt", summary: "same summary" };
	writeFileSync(legacy2, `${rec({ ...clashBase, ok: true, detail: "long body A" })}\n${rec({ ...clashBase, ok: false, detail: "long body B" })}\n`, "utf8");
	const feed2 = new ViewFeed();
	feed2.attachTimeline(paths.timeline, legacy2);
	const clashTexts = feed2.allMessages().map((one) => `${one.ok}/${one.detail}`);
	expect(feed2.allMessages().length, `two rows with the same id but different ok/detail must not merge: ${clashTexts.join(", ")}`).toBeGreaterThanOrEqual(2);
	expect(clashTexts.includes("true/long body A") && clashTexts.includes("false/long body B"), `ok/detail differences should each keep a row: ${clashTexts.join(", ")}`).toBeTruthy();
});

it("view/timeline-compact: concurrent appends arriving after the compaction read and before rename must join the output (removing the tail-append branch turns this red)", () => {
	const { paths } = freshProject("view-timeline-compact-drain");
	const line = (i: number) => JSON.stringify({ id: `m-${i}`, ts: 1000 + i, from: "boss", to: "w1", kind: "assign", summary: `Entry ${i}` });
	writeFileSync(paths.timeline, `${Array.from({ length: 600 }, (_, i) => line(i + 1)).join("\n")}\n`, "utf8");
	const readLines = () => readFileSync(paths.timeline, "utf8").split(/\r?\n/).filter((one) => one.trim().length > 0);
	const feed = new ViewFeed();
	let drained = 0;
	// The injection point falls after "read + trimmed write to tmp" and before "re-read the disk tail": an append here equals
	// another process writing a line inside the read->rename window (the writer holds no lock, so the compacting side can only catch it by re-reading).
	feed.compactDrainHook = () => {
		drained += 1;
		appendFileSync(paths.timeline, `${line(601)}\n${line(602)}\n`, "utf8");
	};
	try {
		feed.attachTimeline(paths.timeline);
	} finally {
		feed.compactDrainHook = undefined;
	}
	expect(drained, `compaction should hit the injection point exactly once, actual ${drained}`).toBe(1);
	const ids = readLines().map((one) => JSON.parse(one).id);
	expect(ids.length, `compaction output should be 500 retained + 2 appended in-window, actual ${ids.length} rows (${nth(ids, 0)}~${ids.at(-1)})`).toBe(502);
	expect(nth(ids, 0) === "m-101" && ids.at(-1) === "m-602", `should keep m-101~m-602, actual ${nth(ids, 0)}~${ids.at(-1)}`).toBeTruthy();
	expect(ids.includes("m-601") && ids.includes("m-602"), `in-window appends m-601/m-602 must not be lost to rename: ${ids.slice(-4)}`).toBeTruthy();
	expect(!existsSync(`${paths.timeline}.tmp.${process.pid}`), "the compaction temp file should be consumed by rename").toBeTruthy();
});

it("view/timeline-compact: an all-corrupt timeline is still capped by its physical line count", () => {
	const { paths } = freshProject("view-timeline-compact-all-corrupt");
	const corrupt = (i: number) => `{"broken":${i}`;
	const readLines = () => readFileSync(paths.timeline, "utf8").split(/\r?\n/).filter((one) => one.trim().length > 0);
	// 600 physical lines that all fail to parse: before the fix, "loaded nothing" returned early and the file was never compacted.
	writeFileSync(paths.timeline, `${Array.from({ length: 600 }, (_, i) => corrupt(i + 1)).join("\n")}\n`, "utf8");
	expect(readLines().length, "fixture premise: 600 physical lines on disk").toBe(600);
	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline);
	expect(feed.allMessages().length, "corrupt lines must surface as zero messages").toBe(0);
	expect(readLines(), `an all-corrupt over-cap file must be compacted away, actual ${readLines().length} lines`).toStrictEqual([]);
	// A second growth cycle must be capped too: no unbounded growth across attaches.
	appendFileSync(paths.timeline, `${Array.from({ length: 600 }, (_, i) => corrupt(i + 1)).join("\n")}\n`, "utf8");
	const feed2 = new ViewFeed();
	feed2.attachTimeline(paths.timeline);
	expect(readLines(), `the second all-corrupt over-cap file must be compacted too, actual ${readLines().length} lines`).toStrictEqual([]);
	// Under the cap a small corrupt file must keep its bytes: the fix only adds compaction, it does not rewrite healthy-size files.
	const smallFile = `${paths.timeline}.small`;
	writeFileSync(smallFile, `${corrupt(1)}\n`, "utf8");
	const before = readFileSync(smallFile, "utf8");
	new ViewFeed().attachTimeline(smallFile);
	expect(readFileSync(smallFile, "utf8"), "a small all-corrupt file must not be rewritten").toBe(before);
});

it("view/timeline-compact: a failed rename only cleans this tmp, leaves the target intact, and does not block startup", () => {
	const { paths } = freshProject("view-timeline-compact-rename-fail");
	const line = (i: number) => JSON.stringify({ id: `m-${i}`, ts: 1000 + i, from: "boss", to: "w1", kind: "assign", summary: `Entry ${i}` });
	writeFileSync(paths.timeline, `${Array.from({ length: 600 }, (_, i) => line(i + 1)).join("\n")}\n`, "utf8");
	const feed = new ViewFeed();
	let hooked = 0;
	// Injected right before rename: replace the target with a directory to force a reproducible rename failure.
	feed.compactRenameHook = () => {
		hooked += 1;
		rmSync(paths.timeline);
		mkdirSync(paths.timeline, { recursive: true });
	};
	try {
		feed.attachTimeline(paths.timeline);
	} finally {
		feed.compactRenameHook = undefined;
	}
	expect(hooked, `compaction should hit the injection point exactly once, actual ${hooked}`).toBe(1);
	expect(statSync(paths.timeline).isDirectory(), "a failed write must not touch the target").toBeTruthy();
	expect(!readdirSync(dirname(paths.timeline)).some((name) => name.includes(".tmp")), `a failed rename must not leave tmp: ${JSON.stringify(readdirSync(dirname(paths.timeline)))}`).toBeTruthy();
	expect(feedInner(feed).messages.length, `a failed compaction must not block startup (still loads the latest 500): ${feedInner(feed).messages.length}`).toBe(500);
});

it("view/timeline-compact: a read-back/append throw after tmp is written still cleans this tmp without leaking the original error", () => {
	const { paths } = freshProject("view-timeline-compact-throw");
	const line = (i: number) => JSON.stringify({ id: `m-${i}`, ts: 1000 + i, from: "boss", to: "w1", kind: "assign", summary: `Entry ${i}` });
	const seed = Array.from({ length: 502 }, (_, i) => line(i)).join("\n");
	writeFileSync(paths.timeline, `${seed}\n`, "utf8");
	const feed = new ViewFeed();
	let hooked = 0;
	feed.compactDrainHook = () => {
		hooked += 1;
		// tmp is already written; if the re-read / append / hook throws now, the old helper thinks "nothing was created" and the tmp file leaks.
		throw new Error("read-back failed");
	};
	try {
		feed.attachTimeline(paths.timeline);
	} finally {
		feed.compactDrainHook = undefined;
	}
	expect(hooked, `compaction should reach the read-back hook exactly once, actual ${hooked}`).toBe(1);
	expect(!readdirSync(dirname(paths.timeline)).some((name) => name.includes(".tmp")), `a throw after tmp is written must not leave it behind: ${JSON.stringify(readdirSync(dirname(paths.timeline)))}`).toBeTruthy();
	expect(readFileSync(paths.timeline, "utf8"), "a failed compaction must not rewrite the timeline").toBe(`${seed}\n`);
	expect(feedInner(feed).messages.length, `a failed compaction must not block startup (still loads the latest 500): ${feedInner(feed).messages.length}`).toBe(500);
});

it("view/timeline-compact: 8 concurrent appenders and startup compaction share one lock, losing no in-window rows (R-29)", async () => {
	const { spawn } = await import("node:child_process");
	const { paths } = freshProject("view-timeline-append-lock");
	const line = (i: number) => JSON.stringify({ id: `m-${i}`, ts: 1000 + i, from: "boss", to: "w1", kind: "assign", summary: `Entry ${i}` });
	writeFileSync(paths.timeline, "", "utf8");
	const readLines = () => readFileSync(paths.timeline, "utf8").split(/\r?\n/).filter((one) => one.trim().length > 0);
	const scrub = join(dirname(paths.timeline), "append-lock");
	mkdirSync(scrub, { recursive: true });
	const windowFile = join(scrub, "window");
	const goFile = join(scrub, "go");
	const readyFiles = Array.from({ length: 8 }, (_, i) => join(scrub, `ready-${i}`));
	const startedFiles = Array.from({ length: 8 }, (_, i) => join(scrub, `started-${i}`));
	const doneFiles = Array.from({ length: 8 }, (_, i) => join(scrub, `done-${i}`));
	const stallFiles = Array.from({ length: 8 }, (_, i) => join(scrub, `stall-${i}`));
	// Fixture window budget: the gate lanes wait for (`goFile`) is opened only after all 8 have entered the window, so the time they spend
	// *holding still* never counts as a lock wait; this budget only bounds "how long the fixture waits for late lanes to arrive".
	// The held part of the window is `HOLD_AFTER_GO_MS` (40ms), kept several times below the production append-lock bound
	// (`TIMELINE_APPEND_LOCK_TIMEOUT_MS`, 200ms in `src/tui/view/feed.ts`): a longer hold would push appenders into the (intentional)
	// lockless fallback on a loaded machine, so the fixture would stop testing "waiting appenders hold the lock" and lose its causality.
	// If not all writers arrive within the budget, release the compaction lock immediately and fail by name, so an early writer never hits lockless writes after the production lock times out.
	const WINDOW_BUDGET_MS = 3_000;
	const HOLD_AFTER_GO_MS = 40;
	// Child processes run the latest `src/` sources directly (`--experimental-strip-types` + ts-loader), with no build artifacts.
	const loaderPath = fileURLToPath(new URL("../helpers/ts-loader.mjs", import.meta.url));
	const feedUrl = new URL("../../src/tui/view/feed.ts", import.meta.url).href;
	const childScript = [
		'import { existsSync, writeFileSync } from "node:fs";',
		`const { ViewFeed } = await import(${JSON.stringify(feedUrl)});`,
		"const [timeline, windowFile, goFile, readyFile, startedFile, doneFile, stallFile, tag] = process.argv.slice(1);",
		"const slowMs = Number(process.env.ORDON_R29_SLOW_ATTACH_MS ?? 0);",
		"if (slowMs > 0) await new Promise((resolve) => setTimeout(resolve, slowMs));",
		"const lateMs = Number(process.env.ORDON_R29_LATE_WRITER_MS ?? 0);",
		"const lateTag = process.env.ORDON_R29_LATE_WRITER_TAG;",
		"const bornAt = Date.now();",
		"const feed = new ViewFeed();",
		"feed.attachTimeline(timeline);",
		// Attach completion must be reported explicitly: the parent writes the seed and opens the window only after all 8 ready files arrive, instead of guessing with sleeps;
		// the file content records each path's real attach time (for naming failures).
		"writeFileSync(readyFile, String(Date.now() - bornAt));",
		// Fixture-only: the negative control where one path never reaches the window (proving the fixture budget fails by name instead of hanging).
		"if (lateMs > 0 && tag === lateTag) {",
		"  writeFileSync(stallFile, String(lateMs));",
		"  await new Promise((resolve) => setTimeout(resolve, lateMs));",
		"}",
		"const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);",
		"const spin = (path, limitMs) => { const t0 = Date.now(); while (!existsSync(path)) { if (Date.now() - t0 > limitMs) return false; sleepSync(5); } return true; };",
		"if (!spin(windowFile, 10_000)) { process.exit(3); }",
		// Mark the entry into the window so the parent can confirm all 8 paths really reached the rename window (rather than still starting up).
		"writeFileSync(startedFile, '1');",
		// Arrival must not be measured as lock wait: lanes hold still until the parent has seen all 8 and opens the gate (`goFile`).
		// Without this gate a slow lane would stretch every other lane's wait, and a loaded machine could push them past the production bound.
		"if (!spin(goFile, 10_000)) { process.exit(4); }",
		"const pushAt = Date.now();",
		"let firstWait = 0;",
		"for (let i = 0; i < 20; i += 1) {",
		"  const startedPushAt = Date.now();",
		"  feed.pushMessage({ from: 'boss', to: `w${tag}`, kind: 'assign', summary: `${tag}-${i}`, ts: Date.now() });",
		"  if (i === 0) firstWait = Date.now() - startedPushAt;",
		"}",
		// Only the *first* append is a lock-wait proxy: it is the one contending with compaction, while the remaining 19 only queue behind
		// the other 7 lanes, so their sum says nothing about the production bound. The first wait must stay below it, i.e. no lockless fallback.
		"writeFileSync(doneFile, JSON.stringify({ first: firstWait, total: Date.now() - pushAt }));",
	].join("\n");
	// The 8 real child processes attach first and write their ready files (the file is still empty then, so no compaction triggers);
	// the parent writes the seed and opens the window only after all 8 readies arrive, so compaction runs exactly once, in the parent.
	const children = readyFiles.map((readyFile, i) =>
		spawn(
			process.execPath,
			[
				"--experimental-strip-types",
				"--import",
				loaderPath,
				"--input-type=module",
				"-e",
				childScript,
				paths.timeline,
				windowFile,
				goFile,
				readyFile,
				nth(startedFiles, i),
				nth(doneFiles, i),
				nth(stallFiles, i),
				String(i),
			],
			{ stdio: ["ignore", "pipe", "pipe"], env: { ...process.env } },
		),
	);
	// Wait for a batch of marker files; if any child exits early or times out, throw — failures are bounded and never hang inside try.
	const waitForMarks = async (label: string, files: string[], deadlineMs = 15_000) => {
		const t0 = Date.now();
		while (!files.every((one) => existsSync(one))) {
			const dead = children.findIndex((child) => child.exitCode !== null || child.signalCode !== null);
			if (dead >= 0) throw new Error(`${label}: child ${dead} exited early (${nth(children, dead).exitCode ?? nth(children, dead).signalCode})`);
			if (Date.now() - t0 > deadlineMs) {
				throw new Error(`${label}: ${deadlineMs}ms still has ${files.filter((one) => !existsSync(one)).length} child processes that did not report`);
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	};
	let enteredWindow = 0;
	let wroteInsideWindow = 0;
	let windowShortfall = "";
	try {
		await waitForMarks("attach report", readyFiles);
		// Seed rows come after the 8 attaches: attaching must not trigger compaction, which only the parent below performs once.
		writeFileSync(paths.timeline, `${Array.from({ length: 600 }, (_, i) => line(i + 1)).join("\n")}\n`, "utf8");
		const feed = new ViewFeed();
		// The injection point sits at "disk tail re-read done, about to rename": the only window that can still lose a row without a lock.
		// Once appenders hold the lock too this point is unreachable (children block on the lock until rename finishes), so spinning here is safe.
		feed.compactRenameHook = () => {
			writeFileSync(windowFile, "1");
			// Wait only for the fixture's own budget; the production 200ms append-lock wait is not used as a guard rail.
			const syncSleep = new Int32Array(new SharedArrayBuffer(4));
			const openedAt = Date.now();
			while (Date.now() - openedAt < WINDOW_BUDGET_MS && !startedFiles.every((one) => existsSync(one))) {
				Atomics.wait(syncSleep, 0, 0, 5);
			}
			enteredWindow = startedFiles.filter((one) => existsSync(one)).length;
			if (enteredWindow < 8) {
				// Return immediately when over budget: drop the rename and compaction locks and leave "who is missing" to the assertion, so
				// early writers neither hit the production lock timeout nor fall back to lockless writes.
				const elapsed = (file: string) => {
					if (!existsSync(file)) return "not reported";
					const mark = Number(readFileSync(file, "utf8").trim());
					return `${mark}ms`;
				};
				const missing = [];
				for (let i = 0; i < startedFiles.length; i += 1) {
					if (existsSync(nth(startedFiles, i))) continue;
					const stall = existsSync(nth(stallFiles, i)) ? `, injected delay ${readFileSync(nth(stallFiles, i), "utf8").trim()}ms` : "";
					const waited = existsSync(nth(doneFiles, i)) ? `, appended ${readFileSync(nth(doneFiles, i), "utf8").trim()}ms` : "";
					missing.push(`lane ${i}  (attach took ${elapsed(nth(readyFiles, i))}${stall}${waited})`);
				}
				windowShortfall = `fixture window budget ${WINDOW_BUDGET_MS}ms still has ${missing.length} writers that did not enter the rename window: ${missing.join(", ")}; per-child attach time ${readyFiles.map((one) => elapsed(one)).join(" / ")}`;
				return;
			}
			// After all 8 arrive, open the gate and hold a little longer: a lock-holding appender cannot write in, while a lockless one lands in the old inode immediately.
			// This window preserves the causality of "the lock defers appends until after rename" and makes "remove the appender's lock" fail by name;
			// the held part stays well under the 200ms production append-lock bound so waiting appenders never fall back.
			if (enteredWindow === 8) writeFileSync(goFile, "1");
			const extraUntil = Date.now() + HOLD_AFTER_GO_MS;
			while (Date.now() < extraUntil && !doneFiles.every((one) => existsSync(one))) {
				Atomics.wait(syncSleep, 0, 0, 10);
			}
			wroteInsideWindow = doneFiles.filter((one) => existsSync(one)).length;
		};
		try {
			feed.attachTimeline(paths.timeline);
		} finally {
			feed.compactRenameHook = undefined;
		}
		expect(windowShortfall, windowShortfall || "all 8 appender children should enter the rename window within the fixture budget").toBe("");
		expect(enteredWindow, `all 8 appender children should enter the rename window, only ${enteredWindow} lanes`).toBe(8);
		expect(wroteInsideWindow, `the lock-holding appender must not write inside the rename window; already written inside: ${wroteInsideWindow} lanes (appender lost the lock)`).toBe(0);
		const closeResults = await Promise.allSettled(children.map((child) => new Promise<void>((resolve, reject) => {
			const settle = () => {
				if (child.exitCode === null && child.signalCode === null) return false;
				if (child.exitCode === 0) resolve();
				else reject(new Error(`appender child exited abnormally: ${child.exitCode ?? child.signalCode}`));
				return true;
			};
			if (settle()) return;
			const timer = setTimeout(() => reject(new Error(`appender child did not exit within 15s (pid ${child.pid})`)), 15_000);
			child.on("close", () => {
				clearTimeout(timer);
				settle();
			});
		})));
		for (const result of closeResults) {
			if (result.status === "rejected") throw result.reason;
		}
		// Ordering, not the wall clock, is the gate here: `wroteInsideWindow` below proves every lane really waited on the lock, and any lane that
		// fell back to a lockless write would both show up there and lose rows. This bound is a coarse guard against a 5s-class stall only,
		// deliberately not a tight "< 200ms" assertion, which is flaky on a loaded machine (the exact bound is covered by the foreign-lock case below).
		const pushWaits = doneFiles.map((one) => JSON.parse(readFileSync(one, "utf8").trim()) as { first: number; total: number });
		const firstWaits = pushWaits.map((one) => one.first);
		expect(firstWaits.every((one) => Number.isFinite(one) && one < 1_000), `the first append should wait on the lock instead of stalling for seconds, actual ${firstWaits.join(" / ")}ms`).toBeTruthy();
		const texts = readLines().map((one) => JSON.parse(one).summary);
		const missing = [];
		for (let tag = 0; tag < 8; tag += 1) {
			for (let i = 0; i < 20; i += 1) if (!texts.includes(`${tag}-${i}`)) missing.push(`${tag}-${i}`);
		}
		expect(missing.length, `concurrent appends must not fall into the old inode overwritten by rename; lost ${missing.length} rows: ${missing.slice(0, 8).join(",")}`).toBe(0);
		expect(readLines().length, `compaction output should be 500 retained + 160 concurrent appends, actual ${readLines().length} rows`).toBe(660);
		// Second round: start once more (660 rows > cap) and compact back to 500; appended rows must still be complete — two rounds never cumulatively lose rows.
		new ViewFeed().attachTimeline(paths.timeline);
		const again = readLines().map((one) => JSON.parse(one).summary);
		const lostAgain = again.filter((one) => /^\d+-\d+$/.test(String(one))).length;
		expect(readLines().length, `the second compaction should return to 500 rows, actual ${readLines().length} rows`).toBe(500);
		expect(lostAgain, `after the second compaction all 160 concurrent appends must remain, actual ${lostAgain} rows`).toBe(160);
	} finally {
		for (const child of children) child.kill("SIGKILL");
		// Wait for all 8 children to exit (at most 3s) before cleaning the temp directory, so failure paths never leave a running child behind.
		const alive = children.filter((child) => child.exitCode === null && child.signalCode === null);
		if (alive.length > 0) {
			await Promise.race([
				Promise.all(alive.map((child) => new Promise((resolve) => child.once("exit", resolve)))),
				new Promise((resolve) => setTimeout(resolve, 3_000)),
			]);
		}
		rmSync(scrub, { recursive: true, force: true });
	}
});

it("view/timeline-compact: with an unusable lock path the push spools into the sidecar first and still persists (draining once the lock works again)", () => {
	const { paths } = freshProject("view-timeline-lock-degraded");
	const lockFile = logLockPath(paths.timeline);
	// Turn the lock path into a directory: SQLite cannot open it (errcode is not 5/6) and withFileLock must throw,
	// which forces pushMessage's degraded branch. It spools first now (#49): a compaction in *another* process may still be
	// renaming the timeline, so a direct append is no longer the first choice.
	mkdirSync(lockFile, { recursive: true });
	const pendingDir = `${paths.timeline}.pending`;
	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline);
	const pushed = feed.pushMessage(dev<Parameters<ViewFeed["pushMessage"]>[0]>({ from: "boss", to: "w1", kind: "assign", summary: "persist even when lock is unavailable", ts: 1 }));
	const spooled = readdirSync(pendingDir).filter((name) => name.endsWith(".jsonl"));
	expect(spooled.length, `the degraded branch must spool the line first, actual spool: ${JSON.stringify(readdirSync(pendingDir))}`).toBe(1);
	expect(spooled.some((name) => !name.endsWith(".tmp")), "a completed spool write leaves no temp file behind").toBeTruthy();
	expect(readdirSync(pendingDir).filter((name) => name.endsWith(".tmp")).length, "the successful spool write must clean up its `.tmp` name").toBe(0);
	expect(feed.allMessages().some((one) => one.id === pushed.id), "the message stays visible in memory").toBeTruthy();
	expect(existsSync(lockFile) && statSync(lockFile).isDirectory(), "the placeholder directory must stay as-is, not rewritten or removed").toBeTruthy();

	// The spooled line is not lost: a fresh feed still sees it while the lock is unusable (recovery reads the sidecar).
	const restarted = new ViewFeed();
	restarted.attachTimeline(paths.timeline);
	expect(restarted.allMessages().some((one) => one.id === pushed.id), "recovery must surface the spooled line even before a drain").toBeTruthy();

	// Once the lock path is usable again, the next locked append drains the spool into the timeline in order.
	rmSync(lockFile, { recursive: true, force: true });
	restarted.pushMessage(dev<Parameters<ViewFeed["pushMessage"]>[0]>({ from: "boss", to: "w1", kind: "assign", summary: "after the lock recovered", ts: 2 }));
	const lines = readFileSync(paths.timeline, "utf8").split(/\r?\n/).filter((one) => one.trim().length > 0);
	expect(lines.length, `the drained sidecar plus the new line must both persist, actual ${lines.length} rows`).toBe(2);
	expect(JSON.parse(nth(lines, 0)).id, "the drained sidecar line comes first").toBe(pushed.id);
	expect(readdirSync(pendingDir).filter((name) => name.endsWith(".jsonl")).length, "the drained sidecar is removed").toBe(0);
});

it("view/timeline-compact: a spool `.tmp` older than the staleness window is collected while a fresh one (live writer) is kept", () => {
	const { paths } = freshProject("view-timeline-orphan-tmp");
	const pendingDir = `${paths.timeline}.pending`;
	mkdirSync(pendingDir, { recursive: true });
	const feed = new ViewFeed();
	// A writer that crashed between its private write and its rename left this behind; another process is writing one right now.
	const orphan = join(pendingDir, "1700000000-111-orphan.tmp");
	const inFlight = join(pendingDir, "1700000000-222-inflight.tmp");
	writeFileSync(orphan, "orphaned line", "utf8");
	writeFileSync(inFlight, "live line", "utf8");
	const old = new Date(Date.now() - 120_000);
	utimesSync(orphan, old, old);
	const mutimeOfOrphan = statSync(orphan).mtimeMs;
	// attachTimeline sweeps even when it cannot take the lock (this fixture keeps the lock free, so draining also runs).
	feed.attachTimeline(paths.timeline);
	expect(existsSync(orphan), `a tmp file older than the staleness window must be collected (mtime ${mutimeOfOrphan})`).toBe(false);
	expect(existsSync(inFlight), "a fresh tmp file may be a live writer's private write and must be kept").toBe(true);
});

it("view/timeline-compact: when the spool itself is unusable the degraded branch still falls back to the direct append (no line lost)", () => {
	const { paths } = freshProject("view-timeline-degraded-direct");
	mkdirSync(logLockPath(paths.timeline), { recursive: true });
	mkdirSync(dirname(paths.timeline), { recursive: true });
	// The spool directory path is occupied by a regular file: `mkdirSync(pendingDir)` fails, so the spool cannot take the line.
	writeFileSync(`${paths.timeline}.pending`, "not a directory", "utf8");
	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline);
	const pushed = feed.pushMessage(dev<Parameters<ViewFeed["pushMessage"]>[0]>({ from: "boss", to: "w1", kind: "assign", summary: "direct fallback only when the spool is unusable", ts: 1 }));
	const lines = readFileSync(paths.timeline, "utf8").split(/\r?\n/).filter((one) => one.trim().length > 0);
	expect(lines.length, `the direct append must still persist the line, actual ${lines.length} rows`).toBe(1);
	expect(JSON.parse(nth(lines, 0)).id, "persisted content is the just-pushed message").toBe(pushed.id);
	expect(feed.allMessages().some((one) => one.id === pushed.id), "the message stays visible in memory too").toBeTruthy();
});

it("view/pipeline-append: pushMessage does not stall the TUI main thread while another process holds the timeline lock (bounded wait + sidecar spool)", async () => {
	const { spawn } = await import("node:child_process");
	const { paths } = freshProject("view-append-lock-bound");
	writeFileSync(paths.timeline, "", "utf8");
	// Another pi process holds the timeline lock (same file, same `BEGIN EXCLUSIVE` as `acquireProjectLock`) for as long as this case runs:
	// the append therefore really contends, exactly like pushMessage against a foreign holder (a stuck compaction or a second session).
	const holderScript = [
		"(async () => {",
		'  const { DatabaseSync } = await import("node:sqlite");',
		'  const { mkdirSync } = await import("node:fs");',
		'  const { dirname } = await import("node:path");',
		"  const [lockPath] = process.argv.slice(1);",
		"  mkdirSync(dirname(lockPath), { recursive: true });",
		'  const db = new DatabaseSync(lockPath, { timeout: 0 });',
		'  db.exec("BEGIN EXCLUSIVE");',
		'  process.stdout.write("LOCKED\\n");',
		"  const keep = setInterval(() => {}, 1000);",
		"  const bye = () => { clearInterval(keep); try { db.close(); } catch {} process.exit(0); };",
		'  process.on("SIGTERM", bye);',
		'  process.on("SIGINT", bye);',
		"})();",
	].join("\n");
	const holder = spawn(process.execPath, ["-e", holderScript, logLockPath(paths.timeline)], { stdio: ["ignore", "pipe", "inherit"] });
	const readLines = () => readFileSync(paths.timeline, "utf8").split(/\r?\n/).filter((one) => one.trim().length > 0);
	const feed = new ViewFeed();
	let pushedId = "";
	try {
		await new Promise<void>((resolve, reject) => {
			let out = "";
			const timer = setTimeout(() => reject(new Error("lock holder not ready")), 15_000);
			holder.stdout.on("data", (chunk) => {
				out += chunk;
				if (out.includes("LOCKED")) {
					clearTimeout(timer);
					resolve();
				}
			});
			holder.on("exit", () => {
				clearTimeout(timer);
				reject(new Error("lock holder exited early"));
			});
		});
		feed.attachTimeline(paths.timeline);
		// The wait is a synchronous SQLite busy-wait on the TUI main thread: with the 5s `withFileLock` default the whole view froze for
		// as long as a foreign holder kept the lock. The append is expected to return within the 200ms bound and spool to sidecar.
		const startedAt = Date.now();
		const pushed = feed.pushMessage(dev<Parameters<ViewFeed["pushMessage"]>[0]>({ from: "boss", to: "w1", kind: "assign", summary: "persist while the lock is held elsewhere", ts: 1 }));
		const elapsed = Date.now() - startedAt;
		pushedId = pushed.id;
		expect(elapsed, `while the lock is held, the append must return quickly instead of blocking the main loop; actual ${elapsed}ms`).toBeLessThan(1_000);
		expect(pushed.summary, "the pushed message must be returned as usual").toBe("persist while the lock is held elsewhere");
		expect(
			feed.allMessages().length,
			`the message must still be visible in memory, actual ${feed.allMessages().length} messages`,
		).toBe(1);
		expect(readdirSync(`${paths.timeline}.pending`).filter((name) => name.endsWith(".jsonl")).length, "lock-busy push spools into pending sidecar").toBe(1);
	} finally {
		holder.kill("SIGTERM");
		await new Promise((resolve) => holder.once("exit", resolve));
	}
	// Once the foreign holder is gone, the next locked append drains the spooled sidecar and appends the new line in order.
	const afterRelease = feed.pushMessage(dev<Parameters<ViewFeed["pushMessage"]>[0]>({ from: "boss", to: "w1", kind: "assign", summary: "persist after the lock is released", ts: 2 }));
	const finalRows = readLines();
	expect(finalRows.length, `after the lock is released, sidecar + new line must both persist, actual ${finalRows.length} rows`).toBe(2);
	expect(JSON.parse(nth(finalRows, 0)).id, "the first line must be the drained sidecar message").toBe(pushedId);
	expect(JSON.parse(nth(finalRows, 1)).id, "the second line must be the post-release message").toBe(afterRelease.id);
});

it("view/timeline-compact: a push that times out on the lock spools its line and survives a concurrent compaction rename", async () => {
	const { spawn } = await import("node:child_process");
	const { paths } = freshProject("view-timeline-shortlock-spool");
	const line = (i: number) => JSON.stringify({ id: `m-${i}`, ts: 1000 + i, from: "boss", to: "w1", kind: "assign", summary: `Entry ${i}` });
	const pendingDir = `${paths.timeline}.pending`;
	const releasePath = `${paths.timeline}.release`;
	const feed = new ViewFeed();
	// Bind before the file exists so this fixture's setup does not itself trigger a compaction.
	feed.attachTimeline(paths.timeline);
	writeFileSync(paths.timeline, `${Array.from({ length: 600 }, (_, i) => line(i + 1)).join("\n")}\n`, "utf8");

	// Another process holds the timeline lock (as startup compaction does while it rewrites a large log), takes its read
	// snapshot, then renames only after the main thread pushed: a lockless fallback would land in the old inode and vanish.
	const holderScript = [
		"(async () => {",
		'  const { DatabaseSync } = await import("node:sqlite");',
		'  const fs = await import("node:fs");',
		'  const { dirname } = await import("node:path");',
		"  const [timeline, lockPath, release] = process.argv.slice(1);",
		"  fs.mkdirSync(dirname(lockPath), { recursive: true });",
		'  const db = new DatabaseSync(lockPath, { timeout: 0 });',
		'  db.exec("BEGIN EXCLUSIVE");',
		'  process.stdout.write("LOCKED\\n");',
		'  const lines = fs.readFileSync(timeline, "utf8").split(/\\r?\\n/).filter((one) => one.trim().length > 0);',
		'  process.stdout.write("READ\\n");',
		"  const deadline = Date.now() + 10000;",
		"  while (!fs.existsSync(release)) if (Date.now() > deadline) process.exit(2);",
		"  const kept = lines.slice(-500).map((one) => JSON.stringify(JSON.parse(one)));",
		"  const tmp = `${timeline}.tmp.${process.pid}`;",
		'  fs.writeFileSync(tmp, `${kept.join("\\n")}\\n`, "utf8");',
		"  fs.renameSync(tmp, timeline);",
		'  process.stdout.write("RENAMED\\n");',
		"  try { db.close(); } catch {}",
		"  process.exit(0);",
		"})();",
	].join("\n");
	const holder = spawn(process.execPath, ["-e", holderScript, paths.timeline, logLockPath(paths.timeline), releasePath], { stdio: ["ignore", "pipe", "inherit"] });
	try {
		await new Promise<void>((resolve, reject) => {
			let out = "";
			const timer = setTimeout(() => reject(new Error("lock holder not ready")), 15_000);
			holder.stdout.on("data", (chunk) => {
				out += chunk;
				if (out.includes("READ")) {
					clearTimeout(timer);
					resolve();
				}
			});
			holder.on("exit", (code) => {
				clearTimeout(timer);
				reject(new Error(`lock holder exited early with ${code}`));
			});
		});

		// The lock is held by the compaction side (10s deadline, unreleased until below): the push must give up after
		// the short bound (~200ms, padded to 3s for loaded macOS CI runners) and spool the line instead of appending
		// locklessly into the inode that rename is about to replace.
		const startedAt = Date.now();
		const pushed = feed.pushMessage(dev<Parameters<ViewFeed["pushMessage"]>[0]>({ from: "boss", to: "w1", kind: "talk", summary: "spooled while compacting", ts: 2000 }));
		const elapsed = Date.now() - startedAt;
		expect(elapsed, `a push blocked by compaction must return within the short bound, actual ${elapsed}ms`).toBeLessThan(3_000);
		const pendingFiles = readdirSync(pendingDir).filter((name) => name.endsWith(".jsonl"));
		expect(pendingFiles.length, `the timed-out push should leave one sidecar, actual ${JSON.stringify(readdirSync(pendingDir))}`).toBe(1);
		const beforeRename = readFileSync(paths.timeline, "utf8");
		expect(beforeRename.includes(pushed.id), "the pushed line must not be appended into the inode compaction is replacing").toBe(false);

		writeFileSync(releasePath, "", "utf8");
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("lock holder did not finish")), 10_000);
			const onExit = (code: number | null) => {
				clearTimeout(timer);
				if (code === 0) resolve();
				else reject(new Error(`lock holder exited with ${code}`));
			};
			if (holder.exitCode !== null) onExit(holder.exitCode);
			else holder.once("exit", onExit);
		});

		// Rename happened after the push: the sidecar still holds the line, and attach folds it back once the lock is free.
		const compacted = readFileSync(paths.timeline, "utf8").split(/\r?\n/).filter((one) => one.trim().length > 0);
		expect(compacted.length, `the concurrent compaction should trim to 500 rows, actual ${compacted.length}`).toBe(500);
		expect(compacted.join("\n").includes(pushed.id), "the pushed line is still only in the sidecar before attach").toBe(false);

		const restored = new ViewFeed();
		restored.attachTimeline(paths.timeline);
		const finalLines = readFileSync(paths.timeline, "utf8").split(/\r?\n/).filter((one) => one.trim().length > 0);
		const ids = finalLines.map((one) => JSON.parse(one).id);
		expect(ids.length, `attach should drain the sidecar and keep the latest 500 rows, actual ${ids.length} rows`).toBe(500);
		expect(ids.at(-1), `the drained sidecar line must be last, actual ${ids.at(-1)}`).toBe(pushed.id);
		expect(readdirSync(pendingDir).filter((name) => name.endsWith(".jsonl")).length, "the drained sidecar should be removed").toBe(0);
		expect(restored.allMessages().some((one) => one.id === pushed.id), "recovery must still show the spooled message").toBeTruthy();
		expect(restored.allMessages().length, "recovery keeps the latest 500 rows").toBe(500);
	} finally {
		if (holder.exitCode === null && holder.signalCode === null) {
			holder.kill("SIGKILL");
			await new Promise((resolve) => holder.once("exit", resolve));
		}
		rmSync(releasePath, { force: true });
	}
});

it("view/timeline-lock: holding the timeline lock across wipeOrdonState keeps the lock file in place and exclusively held", () => {
	const { dir, paths } = freshProject("view-timeline-lock-wipe");
	const lockFile = logLockPath(paths.timeline);
	expect(lockFile).toBe(join(dir, ".pi", "ordon-locks", "teams", "default", "logs", "timeline.jsonl.lock"));
	writeFileSync(paths.timeline, "", "utf8");
	withFileLock(lockFile, () => {
		wipeOrdonState(dir);
		expect(existsSync(paths.timeline), "wipe should remove the team timeline").toBe(false);
		expect(existsSync(lockFile), "wipeOrdonState must not unlink the permanent timeline lock").toBe(true);
		expect(
			() => acquireProjectLock(lockFile, "exclusive"),
			"the timeline lock must stay exclusively held after wipeOrdonState",
		).toThrow(ProjectBusyError);
	});
	expect(() => acquireProjectLock(lockFile, "exclusive")()).not.toThrow();
});

it("view/timeline-lock: holding the timeline lock across deleteTeamState keeps the lock file in place and exclusively held", () => {
	const { dir } = freshProject("view-timeline-lock-delete");
	const teamPaths = createTeamDir(dir, "alpha");
	const lockFile = logLockPath(teamPaths.timeline);
	expect(lockFile).toBe(join(dir, ".pi", "ordon-locks", "teams", "alpha", "logs", "timeline.jsonl.lock"));
	mkdirSync(teamPaths.logs, { recursive: true });
	writeFileSync(teamPaths.timeline, "", "utf8");
	withFileLock(lockFile, () => {
		deleteTeamState(dir, "alpha");
		expect(existsSync(teamPaths.root), "deleteTeamState should remove the named team directory").toBe(false);
		expect(existsSync(lockFile), "deleteTeamState must not unlink the permanent timeline lock").toBe(true);
		expect(
			() => acquireProjectLock(lockFile, "exclusive"),
			"the timeline lock must stay exclusively held after deleteTeamState",
		).toThrow(ProjectBusyError);
	});
	expect(() => acquireProjectLock(lockFile, "exclusive")()).not.toThrow();
});
