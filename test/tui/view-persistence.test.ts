import { expect, it } from "vitest";
import { hireMembers, saveTeam } from "../../src/team/team.js";
import { MessageAnimator, StewardViewComponent, ViewFeed, buildViewSnapshot, computeLayout, createPalette, renderViewLines as renderViewLinesImpl } from "../../src/tui/view/index.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { visibleWidth, stripTerminalSequences } from "@earendil-works/pi-tui";
import { freshProject } from "../helpers/fixture.js";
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
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { UUID_RE, fakeTheme, makeTeamFixture, makeSnapshotSource } from "./_view-helpers.js";

it("view/tasks-persistence：在途任务与结单/停止历史跨重启留存并保留派活流向", async () => {
	const { dir, paths } = freshProject("view-tasks-persist");
	const rt1 = new StewardRuntime({ cwd: dir, sessionId: "sess-tasks-1", deliverToBoss: () => {} });
	rt1.pool.insert = async () => "";
	rt1.pool.say = async () => {};
	rt1.pool.abort = async () => {};
	rt1.pool.runTask = async () => ({ status: "done", text: "任务交付内容" });

	hireMembers(rt1.team, paths, [
		{ name: "m1", codename: "承远", role: "manager", department: "core" },
		{ name: "w1", codename: "小满", role: "worker", department: "core" },
	]);
	saveTeam(paths, rt1.team);
	rt1.reload();
	rt1.setTask("任务追踪持久化回归");

	try {
		rt1.start();
		// 1) m1: dispatch a task to w1 and wait for the receipt, then finish and close it (done).
		const tDone = await rt1.createTask("w1", "修复任务历史记录", "m1");
		await runtimeInner(rt1).taskPromises.get(tDone.taskId);
		const finDone = await rt1.finishTask("m1", tDone.taskId, { outcome: "done", summary: "小满已完成修改" });
		expect(finDone.ok, `m1 验收结单应成功：${finDone.message}`).toBeTruthy();

		// 2) boss -> m1 dispatch left in flight, plus a bookkeeping-only task that never closed, to verify manual stopWork persisting history.
		let holdM1: (() => void) | undefined;
		const gate = new Promise<void>((r) => {
			holdM1 = r;
		});
		rt1.pool.runTask = async (member) => {
			if (member === "m1") {
				await gate;
				return { status: "done", text: "统筹完毕" };
			}
			return { status: "done", text: "ok" };
		};
		const tInFlight = await rt1.createTask("m1", "统筹前端测试", "boss");
		await new Promise((r) => setTimeout(r, 20));
		const liveList = rt1.inFlightTasks();
		const liveM1 = liveList.find((item) => item.taskId === tInFlight.taskId);
		expect(liveM1 && liveM1.assigner === "boss" && liveM1.assignerLabel === "boss" && liveM1.target === "m1" && liveM1.targetLabel === "承远", `在途任务应准确记录派活人 → 执行人：${JSON.stringify(liveM1)}`).toBeTruthy();

		// 3) Simulate a process restart: stop rt1 and restart rt2 on the same project directory; in-flight and history must both survive locally.
		dev<() => void>(holdM1)();
		await runtimeInner(rt1).taskPromises.get(tInFlight.taskId);
		await rt1.stopAndWait();

		const rt2 = new StewardRuntime({ cwd: dir, sessionId: "sess-tasks-2", deliverToBoss: () => {} });
		rt2.pool.insert = async () => "";
		rt2.pool.say = async () => {};
		rt2.pool.abort = async () => {};
		try {
			rt2.start();
			const afterRestartInFlight = rt2.inFlightTasks();
			expect(afterRestartInFlight.some((t) => t.taskId === tInFlight.taskId && t.assigner === "boss" && t.target === "m1"), `重启后在途/待验收任务仍应从 tasks.json 恢复：${JSON.stringify(afterRestartInFlight)}`).toBeTruthy();

			const history = rt2.taskHistory();
			const doneHist = history.find((h) => h.taskId === tDone.taskId);
			expect(doneHist &&
					doneHist.assigner === "m1" &&
					doneHist.assignerLabel === "承远" &&
					doneHist.target === "w1" &&
					doneHist.targetLabel === "小满" &&
					doneHist.outcome === "done" &&
					doneHist.summary === "小满已完成修改", `重启后应从 task-history.jsonl 读回完整历史：${JSON.stringify(doneHist)}`).toBeTruthy();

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
			const tStopped = await rt2.createTask("m1", "巡检日志目录", "boss");
			await new Promise((r) => setTimeout(r, 20));
			const stopRes = await rt2.stopWork("m1");
			expect(stopRes.ok, `stopWork 应成功：${stopRes.message}`).toBeTruthy();
			const stoppedHist = rt2.taskHistory().find((h) => h.taskId === tStopped.taskId);
			expect(stoppedHist && stoppedHist.outcome === "stopped" && stoppedHist.assignerLabel === "boss" && stoppedHist.targetLabel === "承远", `stopWork 停止的任务应落盘为 stopped 历史：${JSON.stringify(stoppedHist)}`).toBeTruthy();
		} finally {
			await rt2.stopAndWait();
		}
	} finally {
		await rt1.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("view/snapshot-frame：正常入口每帧只加载一次工作树映射且下一帧分支可见", async () => {
	const { dir, paths } = freshProject("view-snapshot-worktree-once");
	const team = makeTeamFixture(1, 2);
	saveTeam(paths, team);
	const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-view-snapshot-frame", deliverToBoss: () => {} });
	rt.pool.insert = async () => "";
	rt.pool.say = async () => {};
	rt.pool.abort = async () => {};
	const activeTask = "t-frame-worktree";
	let loads = 0;
	let branch = `steward/${activeTask}`;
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
				text: "验证帧内工作树快照",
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
		expect(loads, `同一帧应只加载一次工作树映射，实际 ${loads} 次`).toBe(1);
		expect(memberOf(first)?.worktreeBranch, `成员卡应共享帧内工作树分支：${JSON.stringify(memberOf(first))}`).toBe(branch);
		expect(first.tasks.find((task) => task.taskId === activeTask)?.worktreeBranch, `在途任务应共享帧内工作树分支：${JSON.stringify(first.tasks)}`).toBe(branch);

		branch = `steward/${activeTask}-next`;
		loads = 0;
		const second = buildViewSnapshot(source, feed, { ...snapshotCtx, now: 2 });
		expect(loads, `下一帧应重新加载一次工作树映射，实际 ${loads} 次`).toBe(1);
		expect(memberOf(second)?.worktreeBranch, `下一帧成员卡应看到新分支：${JSON.stringify(memberOf(second))}`).toBe(branch);
		expect(second.tasks.find((task) => task.taskId === activeTask)?.worktreeBranch, `下一帧在途任务应看到新分支：${JSON.stringify(second.tasks)}`).toBe(branch);
	} finally {
		if (realWorktreeList) runtimeInner(rt).worktrees.worktreeList = realWorktreeList;
		await rt.stopAndWait();
	}
});

it("view/tasks-panel：k 键任务面板展示在途与历史、切换标签、详情查看与全尺寸渲染约束", () => {
	const feed = new ViewFeed();
	const team = makeTeamFixture(1, 2);
	dev<{ codename: string }>(team.members.m1).codename = "承远";
	dev<{ codename: string }>(team.members.w1_1).codename = "小满";
	const now = 50_000;
	const source = dev<SnapshotSource>({
		...makeSnapshotSource(team),
		inFlightTasks: () => [
			{
				taskId: "t-run-1",
				assigner: "boss",
				assignerLabel: "boss",
				target: "m1",
				targetLabel: "承远",
				department: "dept1",
				state: "active",
				text: "核查模块 A 的边界情况并补充测试",
				createdAt: 40_000,
				startedAt: 42_000,
				worktreeBranch: "steward/t-run-1",
			},
			{
				taskId: "t-wait-2",
				assigner: "m1",
				assignerLabel: "承远",
				target: "w1_1",
				targetLabel: "小满",
				department: "dept1",
				state: "pending_review",
				text: "提交登录表单样式修复",
				createdAt: 35_000,
				reportedDone: true,
				lastReportText: "已修好按钮对齐",
			},
		],
		taskHistory: () => [
			{
				version: 1,
				taskId: "t-hist-9",
				assigner: "m1",
				assignerLabel: "承远",
				target: "w1_1",
				targetLabel: "小满",
				department: "dept1",
				text: "重构主题配色逻辑",
				outcome: "done",
				createdAt: 10_000,
				finishedAt: 25_000,
				durationMs: 15_000,
				closedBy: "m1",
				closedByLabel: "承远",
				summary: "颜色校验全部通过",
			},
		],
	});

	const snapshot = buildViewSnapshot(source, feed, { inMode: true, bossCost: 0, bossTokens: 0, now });
	expect(snapshot.tasks.length === 2 && snapshot.taskHistory.length === 1, "快照应携带在途与历史任务").toBeTruthy();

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
			expect(lines.length, `${label} 任务面板行数应严格等于 ${h}，实际 ${lines.length}`).toBe(h);
			for (let i = 0; i < lines.length; i++) {
				expect(visibleWidth(nth(lines, i)), `${label} 任务面板第 ${i} 行宽度应为 ${w}，实际 ${visibleWidth(nth(lines, i))}`).toBe(w);
			}
		}
	}

	// StewardViewComponent interaction loop: k opens -> watch in-flight flow -> Tab switches to history -> Enter opens details -> Esc returns level by level.
	let closed = false;
	const fakeTui = dev<TUI>({ terminal: { rows: 32, columns: 110 }, requestRender() {} });
	const comp = new StewardViewComponent(
		fakeTui,
		fakeTheme("dark"),
		feed,
		dev<ConstructorParameters<typeof StewardViewComponent>[3]>({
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
		expect(mainPlain.includes("k 任务(2)") && mainPlain.includes("在途 2"), `主图顶/底栏应展示在途任务计数：${mainPlain}`).toBeTruthy();

		comp.handleInput("k");
		const inflightPlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		expect(inflightPlain.includes("[1] 任务树 (2)") &&
				inflightPlain.includes("boss → 承远") &&
				inflightPlain.includes("承远 → 小满") &&
				!inflightPlain.includes("t-run-1") &&
				!inflightPlain.includes("t-wait-2"), `任务树列表应展示「派活人 → 执行人」中文名，隐藏任务编号：${inflightPlain}`).toBeTruthy();

		comp.handleInput("\t");
		const waitEmptyPlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		expect(waitEmptyPlain.includes("[2] 等待树 (0)") && waitEmptyPlain.includes("当前没有处于等待态的角色"), `Tab 第一次应切到 [2] 等待树页签：\n${waitEmptyPlain}`).toBeTruthy();

		comp.handleInput("\t");
		const plansEmptyPlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		expect(plansEmptyPlain.includes("[3] 计划 (0)") && plansEmptyPlain.includes("当前没有活跃的执行计划"), `Tab 第二次应切到 [3] 计划页签：\n${plansEmptyPlain}`).toBeTruthy();

		comp.handleInput("\t");
		const historyPlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		expect(historyPlain.includes("[4] 历史树 (1)") &&
				historyPlain.includes("承远 → 小满") &&
				!historyPlain.includes("t-hist-9") &&
				historyPlain.includes("重构主题配色逻辑"), `历史树应展示已持久化历史记录且隐藏任务编号：${historyPlain}`).toBeTruthy();

		comp.handleInput("\r");
		const detailPlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		expect(detailPlain.includes("任务详情") &&
				detailPlain.includes("派活流向：承远 (m1) → 小满 (w1_1)") &&
				detailPlain.includes("t-hist-9") &&
				detailPlain.includes("重构主题配色逻辑") &&
				detailPlain.includes("颜色校验全部通过"), `任务详情页应保留完整流向、编号与摘要：${detailPlain}`).toBeTruthy();

		comp.handleInput("\x1b"); // details -> task list
		comp.handleInput("\x1b"); // task list -> main map
		expect(!closed, "逐层 Esc 回到主图时不应直接关闭视图").toBeTruthy();
		const backPlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		expect(!backPlain.includes("[1] 任务树 (2)"), "关闭任务面板后应回到主图").toBeTruthy();

		// The p shortcut jumps straight to the [3] plan tab, pressing p again returns to the main map
		source.bossActivePlan = dev<NonNullable<SnapshotSource["bossActivePlan"]>>(() => ({
			taskId: "t-boss-root",
			plan: {
				note: "全局联调阶段",
				steps: [
					{ title: "定义协议", status: "done" },
					{ title: "接入视图页签", status: "in_progress" },
					{ title: "跑通验收", status: "pending" },
				],
				updatedAt: Date.now() - 5000,
			},
		}));
		comp.handleInput("p");
		const plansTreePlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		expect(plansTreePlain.includes("[3] 计划 (1)") &&
				plansTreePlain.includes("BOSS") &&
				plansTreePlain.includes("1/3 steps") &&
				plansTreePlain.includes("✓ 定义协议") &&
				plansTreePlain.includes("● 接入视图页签") &&
				plansTreePlain.includes("○ 跑通验收"), `按 p 应直达 [3] 计划页签并渲染三态步骤树：\n${plansTreePlain}`).toBeTruthy();
		comp.handleInput("p");
		const closedByP = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		expect(!closedByP.includes("[3] 计划"), "在执行计划页签再按 p 应回到主图").toBeTruthy();
		expect(closedByP.includes("BOSS [1/3]"), `主图 BOSS 卡片标题应显示 [1/3] 进度角标：\n${closedByP}`).toBeTruthy();
	} finally {
		comp.dispose();
	}
});

it("view/replay-bubble：按 r 重放与 timeline 重启恢复保留扩展正文，填满卡片可用行而非提前在 60 列省略", () => {
	const { paths } = freshProject("view-replay-bubble");
	const longBody =
		"已完成根因排查并验证全链路逻辑，先补充第一段核验说明确保超六十列后仍继续保留完整语境，" +
		"【中段核验标记】继续补充第三行与第四行的详细校验记录覆盖边界条件与并发恢复，" +
		"【尾段核验标记】最终全部单测与文档检查全数通过待你验收确认。";
	expect(visibleWidth(longBody), "构造测试正文应足够长以跨越 60 列并占满 4~5 行宽卡").toBeGreaterThan(220);

	const feed1 = new ViewFeed();
	feed1.attachTimeline(paths.timeline);
	const pushed = feed1.pushMessage({
		from: "w1_1",
		fromLabel: "阿岩",
		to: "boss",
		toLabel: "boss",
		kind: "report",
		taskId: "T-88",
		summary: longBody,
		ts: 1000,
	});
	expect(!pushed.summary.includes("【中段核验标记】"), "短 summary 仍保持 ~60 列紧凑口径").toBeTruthy();
	expect(pushed.detail?.includes("【尾段核验标记】"), `detail 应完整保留长正文：${pushed.detail}`).toBeTruthy();

	// Simulate a restart restoring the timeline, then trigger the r key replay.
	const feed2 = new ViewFeed();
	feed2.attachTimeline(paths.timeline);
	const restored = feed2.allMessages();
	expect(restored.length === 1 && nth(restored, 0).detail?.includes("【尾段核验标记】"), "重启从 timeline.jsonl 恢复时应保留 detail").toBeTruthy();

	const source = makeSnapshotSource(makeTeamFixture(1, 2));
	const fakeTui = dev<TUI>({ terminal: { rows: 40, columns: 140 }, requestRender() {} });
	const comp = new StewardViewComponent(
		fakeTui,
		fakeTheme("dark"),
		feed2,
		dev<ConstructorParameters<typeof StewardViewComponent>[3]>({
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
		expect(plain.includes("【中段核验标记】") && plain.includes("【尾段核验标记】"), `按 r 重放后卡片内应完整展示多行而非在 60 列两行截断：\n${plain}`).toBeTruthy();
	} finally {
		comp.dispose();
	}
});

it("view/animator：排队补位沿用真实路线长度，短路线不再被拉成 1 秒匀速", () => {
	const anim = new MessageAnimator("on");
	const mk = (i: number) => ({ id: `m-${i}`, ts: 0, from: "boss", fromLabel: "boss", to: `w${i}`, toLabel: `w${i}`, kind: "assign", summary: `t${i}` });
	for (let i = 0; i < 6; i++) anim.enqueue(dev<Parameters<typeof anim.enqueue>[0]>(mk(i)), 0, 40);
	expect(anim.tick(10).length, "6 条并发槽应被前 6 条占满").toBe(6);
	// Item 7 travels only 4 cells (550ms flight) and item 8 travels 400 cells (capped at 1500ms); both enter the queue first.
	anim.enqueue(dev<Parameters<typeof anim.enqueue>[0]>(mk(6)), 20, 4);
	anim.enqueue(dev<Parameters<typeof anim.enqueue>[0]>(mk(7)), 30, 400);
	// The first 6 lifetimes are 220+1000+500+650=2370ms, so the refill item launches at t=2370.
	const drained = anim.tick(2370).filter((a) => a.msg.id === "m-6" || a.msg.id === "m-7");
	expect(drained.length, `队列补位后应同时起飞两条款：${drained.map((a) => a.msg.id)}`).toBe(2);
	const shortLine = anim.tick(2370 + 800).find((a) => a.msg.id === "m-6");
	expect(shortLine?.phase, `4 格短路线 770ms 就该抵达，实际 ${shortLine?.phase}`).toBe("arrive");
	const longLine = anim.tick(2370 + 800).find((a) => a.msg.id === "m-7");
	expect(longLine?.phase, `400 格长路线此刻应仍在飞行，实际 ${longLine?.phase}`).toBe("fly");
});

it("view/detail-scroll：详情日志滚过头后按键立刻有反应，不必用超出量换来回收", () => {
	const logs = Array.from({ length: 200 }, (_, i) => `第 ${String(i).padStart(3, "0")} 行日志`);
	const source = makeSnapshotSource(makeTeamFixture(1, 2), {
		statuses: new Map([["m1", { name: "m1", state: "running", lastEventAt: 60_000, recent: logs }]]),
	});
	const feed = new ViewFeed();
	const fakeTui = dev<TUI>({ terminal: { rows: 32, columns: 110 }, requestRender() {} });
	const comp = new StewardViewComponent(
		fakeTui,
		fakeTheme("dark"),
		feed,
		dev<ConstructorParameters<typeof StewardViewComponent>[3]>({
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
		expect(opened.includes("第 199 行日志"), `详情页默认停在最新日志：\n${opened.slice(0, 160)}`).toBeTruthy();
		// PageUp all the way to the top (well past the limit), re-rendering through the real loop at every step.
		for (let i = 0; i < 60; i++) {
			comp.handleInput("\x1b[5~");
			comp.render(110);
		}
		const top = stripTerminalSequences(comp.render(110).join("\n"));
		expect(top.includes("第 000 行日志"), `pageUp 到顶应露出最早一行：\n${top.slice(0, 160)}`).toBeTruthy();
		// After reaching the top a single pageDown must fall back immediately; the old implementation kept the overshoot in state and did nothing here.
		comp.handleInput("\x1b[6~");
		const back = stripTerminalSequences(comp.render(110).join("\n"));
		expect(!back.includes("第 000 行日志"), `到顶后按一次 pageDown 应立即离开顶部：\n${back.slice(0, 160)}`).toBeTruthy();
	} finally {
		comp.dispose();
	}
});

it("view/timeline-compact：启动压缩在锁内重读落盘，锁被别的进程占住时跳过压缩且不丢并发追加行", async () => {
	const { spawn } = await import("node:child_process");
	const { paths } = freshProject("view-timeline-compact");
	const line = (i: number) => JSON.stringify({ id: `m-${i}`, ts: 1000 + i, from: "boss", to: "w1", kind: "assign", summary: `第 ${i} 条` });
	writeFileSync(paths.timeline, `${Array.from({ length: 600 }, (_, i) => line(i + 1)).join("\n")}\n`, "utf8");
	// Another pi process: grab the timeline lock, then append with the old bare appendFileSync (the writer does not hold the lock).
	const holderScript = [
		"(async () => {",
		'  const { DatabaseSync } = await import("node:sqlite");',
		'  const { appendFileSync, mkdirSync } = await import("node:fs");',
		'  const { dirname } = await import("node:path");',
		"  const [timeline, ...extra] = process.argv.slice(1);",
		"  mkdirSync(dirname(`${timeline}.lock`), { recursive: true });",
		'  const db = new DatabaseSync(`${timeline}.lock`, { timeout: 0 });',
		'  db.exec("BEGIN EXCLUSIVE");',
		"  for (const one of extra) appendFileSync(timeline, `${one}\\n`, \"utf8\");",
		'  process.stdout.write("LOCKED\\n");',
		"  const keep = setInterval(() => {}, 1000);",
		"  const bye = () => { clearInterval(keep); try { db.close(); } catch {} process.exit(0); };",
		'  process.on("SIGTERM", bye);',
		'  process.on("SIGINT", bye);',
		"})();",
	].join("\n");
	const holder = spawn(process.execPath, ["-e", holderScript, paths.timeline, ...[601, 602, 603, 604, 605].map(line)], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	const countLines = () => readFileSync(paths.timeline, "utf8").split(/\r?\n/).filter((one) => one.trim().length > 0);
	try {
		await new Promise<void>((resolve, reject) => {
			let out = "";
			const timer = setTimeout(() => reject(new Error("占锁进程未就绪")), 15_000);
			holder.stdout.on("data", (chunk) => {
				out += chunk;
				if (out.includes("LOCKED")) {
					clearTimeout(timer);
					resolve();
				}
			});
			holder.on("exit", () => {
				clearTimeout(timer);
				reject(new Error("占锁进程提前退出"));
			});
		});
		expect(countLines().length, "占锁进程应已追加到 605 行").toBe(605);

		// Lock is taken: this start must skip compaction, never block, never throw, and leave the disk content untouched.
		const lockedFeed = new ViewFeed();
		const startedAt = Date.now();
		lockedFeed.attachTimeline(paths.timeline);
		const elapsed = Date.now() - startedAt;
		expect(elapsed, `拿不到锁应立刻跳过压缩，实际耗时 ${elapsed}ms`).toBeLessThan(2000);
		expect(countLines().length, `锁被占时不得压缩 timeline，实际剩 ${countLines().length} 行`).toBe(605);
		const lockedAll = lockedFeed.allMessages();
		expect(lockedAll.length === 500 && lockedAll.at(-1)?.id === "m-605", `锁被占时仍要恢复最近 500 条（末条 m-605），实际 ${lockedAll.length}/${lockedAll.at(-1)?.id}`).toBeTruthy();
	} finally {
		holder.kill("SIGTERM");
		await new Promise((resolve) => holder.once("exit", resolve));
	}

	// After the lock is released: compaction keeps only the latest 500 rows, and the concurrently appended 601..605 are all still there.
	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline);
	const compacted = countLines();
	expect(compacted.length, `压缩后应只剩 500 行，实际 ${compacted.length}`).toBe(500);
	const ids = compacted.map((one) => JSON.parse(one).id);
	expect(nth(ids, 0) === "m-106" && ids.at(-1) === "m-605", `压缩应保留 m-106~m-605，实际 ${nth(ids, 0)}~${ids.at(-1)}`).toBeTruthy();
	expect([601, 602, 603, 604, 605].every((i) => ids.includes(`m-${i}`)), `压缩不得吞掉并发追加的 601~605：${ids.slice(-6)}`).toBeTruthy();
	expect(feed.allMessages().length === 500 && feed.allMessages().at(-1)?.id === "m-605", "压缩后恢复的仍是最近 500 条").toBeTruthy();
});

it("view/timeline-multifront：两个独立前台写同一 timeline 各 N 条，恢复后必须全量（同 ID 不同消息不得互相吞）", () => {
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
	expect(new Set(pushed.map((one) => one.id)).size, `每个写入者各自 randomUUID，20 条 id 必须全唯一：${pushed.map((one) => one.id).join(", ")}`).toBe(20);
	const restored = new ViewFeed();
	restored.attachTimeline(paths.timeline);
	const all = restored.allMessages();
	expect(all.length, `两前台各写 10 条，恢复后必须 20 条，实际 ${all.length}：${all.map((one) => `${one.id}/${one.summary}`).join(", ")}`).toBe(20);
	// Every original line survives: none swallowed by an ID collision and no duplicate copies.
	const texts = all.map((one) => one.summary);
	expect(texts.filter((one) => one.startsWith("A-")).length, `A 前台的 10 条应全在，实际 ${texts.filter((one) => one.startsWith("A-")).length}`).toBe(10);
	expect(texts.filter((one) => one.startsWith("B-")).length, `B 前台的 10 条应全在，实际 ${texts.filter((one) => one.startsWith("B-")).length}`).toBe(10);
	expect(texts.length, `恢复结果不得出现重复副本：${texts.join(", ")}`).toBe(new Set(texts).size);
	// The on-disk order (sorted by ts) stays complete too; dedup must never drop the middle chunk entirely.
	expect(all.every((one, i) => i === 0 || nth(all, i - 1).ts <= one.ts), "恢复顺序应按写入顺序保持递增").toBeTruthy();

	// Append after a restart: IDs must still not collide with records already on disk.
	const again = restored.pushMessage(dev<Parameters<ViewFeed["pushMessage"]>[0]>({ from: "boss", to: "w1", kind: "talk", summary: "C-0", ts: 5000 }));
	expect(!all.some((one) => one.id === again.id), `重启后新消息 ID 不得与历史记录撞车，实际 ${again.id}`).toBeTruthy();
});

it("view/timeline-id-unique：同毫秒同内容双写入者落盘必须两个不同 ID，重启保留两条；内存副本与落盘副本不重复显示", () => {
	const { paths } = freshProject("view-timeline-id-unique");
	const frontA = new ViewFeed();
	const frontB = new ViewFeed();
	frontA.attachTimeline(paths.timeline);
	frontB.attachTimeline(paths.timeline);
	// Two independent writers emit an identical message in the same millisecond: the IDs must still differ (the prefix distinguishes the writer).
	const payload = dev<Parameters<ViewFeed["pushMessage"]>[0]>({ from: "boss", to: "w1", kind: "assign", taskId: "t-x", summary: "同一毫秒同内容", ts: 2000 });
	const a = frontA.pushMessage(payload);
	const b = frontB.pushMessage(payload);
	expect(a.id, `同毫秒同内容的两个写入者必须拿到不同 ID，实际都是 ${a.id}`).not.toBe(b.id);
	const lines = readFileSync(paths.timeline, "utf8").trim().split(/\r?\n/);
	expect(lines.length, `磁盘必须是两行，实际 ${lines.length} 行`).toBe(2);
	const ids = lines.map((one) => JSON.parse(one).id);
	expect(ids.length === 2 && nth(ids, 0) !== nth(ids, 1), `磁盘两行的 ID 必须不同，实际 ${ids.join(", ")}`).toBeTruthy();
	// After a restart both are present and not merged away by content dedup.
	const restored = new ViewFeed();
	restored.attachTimeline(paths.timeline);
	const all = restored.allMessages();
	expect(all.length, `重启后必须保留两条（同内容不同 ID 不得被合并），实际 ${all.length}`).toBe(2);
	expect(nth(all, 0).id, `恢复的两条 ID 必须不同：${all.map((one) => one.id).join(", ")}`).not.toBe(nth(all, 1).id);
	expect(all.every((one) => one.summary === "同一毫秒同内容"), `两条内容应都保留原文：${all.map((one) => one.summary).join(", ")}`).toBeTruthy();
	// Note: the in-memory-copy vs on-disk-copy merge branch is only reachable on the first attach (a second attach on the same path returns early);
	// the real coverage lives in view/timeline-memory-merge.
});

it("view/timeline-identity-nul-split：分隔符藏在字段内的两条不同记录不得被编成同一内容键（从磁盘读入必须两条都保留）", () => {
	const { paths } = freshProject("view-timeline-identity-nul");
	const rec = (o: unknown) => JSON.stringify(o);
	// A pair that only collides when concatenating a separator: id/ts/summary are all equal and only a NUL sits at a different from/to position.
	// Joined with `\u0000` the two records produce the very same key and only one survives a read; JSON encoding must keep them distinct.
	const a = { id: "m-1", ts: 1000, from: "a\u0000b", to: "c", kind: "assign", summary: "同刻同正文" };
	const b = { id: "m-1", ts: 1000, from: "a", to: "b\u0000c", kind: "assign", summary: "同刻同正文" };
	mkdirSync(dirname(paths.timeline), { recursive: true });
	writeFileSync(paths.timeline, `${rec(a)}\n${rec(b)}\n`, "utf8");
	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline);
	const all = feed.allMessages();
	expect(all.length, `NUL 分割撞键的两条不同记录必须都保留，实际 ${all.length} 条：${all.map((one) => `${one.from}|${one.to}`).join(", ")}`).toBe(2);
	expect(all.filter((one) => one.from === "a\u0000b" && one.to === "c").length, `第一条必须原样保留：${all.map((one) => `${one.from}|${one.to}`).join(", ")}`).toBe(1);
	expect(all.filter((one) => one.from === "a" && one.to === "b\u0000c").length, `第二条必须原样保留：${all.map((one) => `${one.from}|${one.to}`).join(", ")}`).toBe(1);
	expect(all.every((one) => one.summary === "同刻同正文" && one.id === "m-1"), "两条原文与旧 ID 都应原样读入").toBeTruthy();
});

it("view/timeline-migration-copy：真实迁移副本（同一条记录在旧日志与新日志各存一份）仍归并成一条不重复显示", () => {
	const { paths } = freshProject("view-timeline-migration-copy");
	const legacy = `${paths.timeline}.legacy.jsonl`;
	const rec = (o: unknown) => JSON.stringify(o);
	// Real migration scenario: one record copied field by field into a new position while the old one remains.
	const migrated = { id: "m-3", ts: 1234, from: "boss", to: "w1", kind: "assign", taskId: "t-mig", summary: "迁移那条", detail: "带扩展正文的那条" };
	// Add one record that only exists in the old position and one that only exists in the new one, confirming the merge does not swallow unrelated records.
	const legacyOnly = { id: "m-4", ts: 1300, from: "w1", to: "boss", kind: "report", taskId: "t-mig", summary: "只在旧位置" };
	const currentOnly = { id: "m-5", ts: 1400, from: "boss", to: "w1", kind: "finish", taskId: "t-mig", summary: "只在新位置" };
	mkdirSync(dirname(paths.timeline), { recursive: true });
	writeFileSync(legacy, `${rec(migrated)}\n${rec(legacyOnly)}\n`, "utf8");
	writeFileSync(paths.timeline, `${rec(migrated)}\n${rec(currentOnly)}\n`, "utf8");
	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline, legacy);
	const all = feed.allMessages();
	expect(all.length, `迁移副本只应显示一次，两侧独有各留一条（共 3），实际 ${all.length} 条：${all.map((one) => `${one.id}/${one.summary}`).join(", ")}`).toBe(3);
	expect(all.filter((one) => one.id === "m-3").length, `同一条记录的两份拷贝必须归并成一条：${all.map((one) => one.id).join(", ")}`).toBe(1);
	expect(all.some((one) => one.summary === "只在旧位置") && all.some((one) => one.summary === "只在新位置"), `两侧独有条目都不得丢：${all.map((one) => one.summary).join(", ")}`).toBeTruthy();
	expect(readFileSync(legacy, "utf8").includes("迁移那条"), "旧位置文件不得被改写").toBeTruthy();
});

it("view/timeline-memory-merge：attach 前内存里已有的记录与落盘副本归并成一条，仅存在于内存的记录也不丢", () => {
	const { paths } = freshProject("view-timeline-memory-merge");
	// Without binding a path first, create two records in memory: A is later also persisted (two copies of one record) while B only exists in memory.
	const feed = new ViewFeed();
	const inMemoryA = feed.pushMessage({ from: "boss", to: "w1", kind: "assign", taskId: "t-m", summary: "内存里先有的那条", ts: 1000 });
	const inMemoryB = feed.pushMessage({ from: "w1", to: "boss", kind: "report", taskId: "t-m", summary: "只在内存里有那条", ts: 1500 });
	expect(feedInner(feed).timelineFile, "首次 attach 之前不应有绑定路径（夹具前提）").toBe(undefined);
	expect(feed.allMessages().length, `attach 前内存应有 2 条，实际 ${feed.allMessages().length}`).toBe(2);
	// Persist A field by field identically, then attach the same path for the first time: this enters the in-memory-copy vs on-disk-copy merge branch.
	mkdirSync(dirname(paths.timeline), { recursive: true });
	writeFileSync(paths.timeline, `${JSON.stringify(inMemoryA)}\n`, "utf8");
	feed.attachTimeline(paths.timeline);
	const after = feed.allMessages();
	// A appears once (on-disk and in-memory copies merged); B must not be dropped because of the disk read.
	expect(after.length, `A 应只留一条、B 必须保留，实际 ${after.length} 条：${after.map((one) => `${one.id}/${one.summary}`).join(", ")}`).toBe(2);
	expect(after.filter((one) => one.id === inMemoryA.id && one.summary === "内存里先有的那条").length, `A 的内存副本与落盘副本必须归并成一条，实际 ${after.length} 条：${after.map((one) => `${one.id}/${one.summary}`).join(", ")}`).toBe(1);
	expect(after.some((one) => one.id === inMemoryB.id), `只在内存里的 B 不得被读盘覆盖丢掉：${after.map((one) => one.id).join(", ")}`).toBeTruthy();
	expect(feedInner(feed).timelineFile, "attach 后应绑定该路径").toBe(paths.timeline);

	// One more write after the merge: distinct from both old records and persisted as usual.
	const nextOne = feed.pushMessage({ from: "boss", to: "w1", kind: "talk", summary: "归并后新写的一条", ts: 2000 });
	expect(nextOne.id !== inMemoryA.id && nextOne.id !== inMemoryB.id, `新记录 ID 必须与旧记录不同：${nextOne.id}`).toBeTruthy();
	expect(feed.allMessages().length, `归并后追加应共 3 条，实际 ${feed.allMessages().length}`).toBe(3);
	const lines = readFileSync(paths.timeline, "utf8").trim().split(/\r?\n/);
	expect(lines.length, `磁盘应为 A + 新写入 2 行，实际 ${lines.length} 行`).toBe(2);
	expect(lines.map((one) => JSON.parse(one).id).includes(nextOne.id), "新记录必须落盘").toBeTruthy();
	expect(feed.allMessages().every((one) => UUID_RE.test(one.id)), `新写入的 ID 应为 UUID：${feed.allMessages().map((one) => one.id).join(", ")}`).toBeTruthy();
});

it("view/timeline-legacy-bigint-id：读入 m-9007199254740992 这类超大数字 ID 后，新消息 ID 不撞它且可连续写多条", () => {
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
		summary: `旧记录 ${i}`,
	}));
	mkdirSync(dirname(paths.timeline), { recursive: true });
	writeFileSync(paths.timeline, `${oldRecords.map(rec).join("\n")}\n`, "utf8");
	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline);
	const loaded = feed.allMessages();
	expect(loaded.length === 3 && nth(loaded, 0).id === HUGEST, `旧超大数字 ID 必须原样只读兼容读入：${loaded.map((one) => one.id).join(", ")}`).toBeTruthy();
	expect(Number(HUGEST.slice(2)) + 1, "夹具前提：该数字 +1 在 JS 里仍是原值（旧序号推导必然撞号）").toBe(Number(HUGEST.slice(2)));

	// Several writes from one instance in a row: every ID is a valid UUID, all distinct, and never equal to that oversized numeric ID.
	const written = [];
	for (let i = 0; i < 5; i += 1) {
		written.push(feed.pushMessage({ from: "boss", to: "w1", kind: "talk", summary: `新记录 ${i}`, ts: 4000 + i }));
	}
	expect(written.every((one) => UUID_RE.test(one.id)), `新记录 ID 应全部为 UUID：${written.map((one) => one.id).join(", ")}`).toBeTruthy();
	expect(new Set(written.map((one) => one.id)).size, `连续写入 5 条 ID 必须互不相同：${written.map((one) => one.id).join(", ")}`).toBe(5);
	expect(!written.some((one) => one.id === HUGEST || oldRecords.some((oldOne) => oldOne.id === one.id)), `新 ID 不得与任何旧记录撞号：${written.map((one) => one.id).join(", ")}`).toBeTruthy();
	const all = feed.allMessages();
	expect(all.length, `内存应共 3 旧 + 5 新，实际 ${all.length}`).toBe(8);
	expect(new Set(all.map((one) => one.id)).size, `内存 8 条 ID 必须全唯一：${all.map((one) => one.id).join(", ")}`).toBe(8);
	const lines = readFileSync(paths.timeline, "utf8").trim().split(/\r?\n/);
	expect(lines.length, `磁盘应为 3 旧 + 5 新 = 8 行，实际 ${lines.length} 行`).toBe(8);
	expect(new Set(lines.map((one) => JSON.parse(one).id)).size, "落盘 8 条 ID 必须全唯一").toBe(8);
});

it("view/timeline-legacy-dedupe：旧位置迁移副本按内容去重（同一条记录两份拷贝只显示一次），不同记录同 ID 都保留", () => {
	const { paths } = freshProject("view-timeline-legacy-dedupe");
	const legacy = `${paths.timeline}.legacy.jsonl`;
	const rec = (o: unknown) => JSON.stringify(o);
	// One record sitting in both the old and new positions (a copy made during migration): it should appear exactly once.
	const shared = { id: "m-1", ts: 1000, from: "boss", to: "w1", kind: "assign", taskId: "t-a", summary: "迁移前那一条" };
	// A record only in the old position whose numeric ID collides with a completely different record in the new position: both must survive.
	const legacyOnly = { id: "m-2", ts: 1100, from: "w1", to: "boss", kind: "report", summary: "只有旧位置有" };
	const currentSameId = { id: "m-2", ts: 1200, from: "boss", to: "w2", kind: "assign", summary: "只有新位置有" };
	writeFileSync(legacy, `${rec(shared)}\n${rec(legacyOnly)}\n`, "utf8");
	writeFileSync(paths.timeline, `${rec(shared)}\n${rec(currentSameId)}\n`, "utf8");
	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline, legacy);
	const texts = feed.allMessages().map((one) => one.summary);
	expect(texts.length, `同记录拷贝应只留一份、同 ID 不同消息都保留，实际 ${texts.length} 条：${texts.join(", ")}`).toBe(3);
	expect(texts.filter((one) => one === "迁移前那一条").length, `迁移副本只应显示一次：${texts.join(", ")}`).toBe(1);
	expect(texts.includes("只有旧位置有") && texts.includes("只有新位置有"), `同 ID 的两条不同消息都必须保留：${texts.join(", ")}`).toBeTruthy();
	expect(!readFileSync(legacy, "utf8").includes("只有新位置有"), "旧位置文件不得被改写").toBeTruthy();

	// Old colliding records also differ in detail / ok, so they are two distinct messages; content identity must tell them apart instead of merging.
	const legacy2 = `${paths.timeline}.legacy2.jsonl`;
	const clashBase = { id: "m-7", ts: 1500, from: "boss", to: "w1", kind: "receipt", summary: "同一句摘要" };
	writeFileSync(legacy2, `${rec({ ...clashBase, ok: true, detail: "长正文甲" })}\n${rec({ ...clashBase, ok: false, detail: "长正文乙" })}\n`, "utf8");
	const feed2 = new ViewFeed();
	feed2.attachTimeline(paths.timeline, legacy2);
	const clashTexts = feed2.allMessages().map((one) => `${one.ok}/${one.detail}`);
	expect(feed2.allMessages().length, `同 id 但 ok/detail 不同的两条都不得被合并：${clashTexts.join(", ")}`).toBeGreaterThanOrEqual(2);
	expect(clashTexts.includes("true/长正文甲") && clashTexts.includes("false/长正文乙"), `ok/detail 差异应各留一条：${clashTexts.join(", ")}`).toBeTruthy();
});

it("view/timeline-compact：压缩读盘之后、rename 之前到达的并发追加行必须并入产物（删掉补尾巴分支即红）", () => {
	const { paths } = freshProject("view-timeline-compact-drain");
	const line = (i: number) => JSON.stringify({ id: `m-${i}`, ts: 1000 + i, from: "boss", to: "w1", kind: "assign", summary: `第 ${i} 条` });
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
	expect(drained, `压缩应恰好经注入点一次，实际 ${drained}`).toBe(1);
	const ids = readLines().map((one) => JSON.parse(one).id);
	expect(ids.length, `压缩产物应为 500 条留存 + 2 条窗口内追加，实际 ${ids.length} 条（${nth(ids, 0)}~${ids.at(-1)}）`).toBe(502);
	expect(nth(ids, 0) === "m-101" && ids.at(-1) === "m-602", `应保留 m-101~m-602，实际 ${nth(ids, 0)}~${ids.at(-1)}`).toBeTruthy();
	expect(ids.includes("m-601") && ids.includes("m-602"), `窗口内追加的 m-601/m-602 不得被 rename 吃掉：${ids.slice(-4)}`).toBeTruthy();
	expect(!existsSync(`${paths.timeline}.tmp.${process.pid}`), "压缩临时文件应已被 rename 消费").toBeTruthy();
});

it("view/timeline-compact：rename 失败只清理本次 tmp，原目标不动且不阻塞启动", () => {
	const { paths } = freshProject("view-timeline-compact-rename-fail");
	const line = (i: number) => JSON.stringify({ id: `m-${i}`, ts: 1000 + i, from: "boss", to: "w1", kind: "assign", summary: `第 ${i} 条` });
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
	expect(hooked, `压缩应恰好经注入点一次，实际 ${hooked}`).toBe(1);
	expect(statSync(paths.timeline).isDirectory(), "写失败不得动原目标").toBeTruthy();
	expect(!readdirSync(dirname(paths.timeline)).some((name) => name.includes(".tmp")), `rename 失败不得残留 tmp：${JSON.stringify(readdirSync(dirname(paths.timeline)))}`).toBeTruthy();
	expect(feedInner(feed).messages.length, `压缩失败不得阻塞启动（应仍载入最近 500 条）：${feedInner(feed).messages.length}`).toBe(500);
});

it("view/timeline-compact：tmp 写好之后补读/追加抛错也要清掉本次 tmp，原错误不外泄", () => {
	const { paths } = freshProject("view-timeline-compact-throw");
	const line = (i: number) => JSON.stringify({ id: `m-${i}`, ts: 1000 + i, from: "boss", to: "w1", kind: "assign", summary: `第 ${i} 条` });
	const seed = Array.from({ length: 502 }, (_, i) => line(i)).join("\n");
	writeFileSync(paths.timeline, `${seed}\n`, "utf8");
	const feed = new ViewFeed();
	let hooked = 0;
	feed.compactDrainHook = () => {
		hooked += 1;
		// tmp is already written; if the re-read / append / hook throws now, the old helper thinks "nothing was created" and the tmp file leaks.
		throw new Error("补读失败");
	};
	try {
		feed.attachTimeline(paths.timeline);
	} finally {
		feed.compactDrainHook = undefined;
	}
	expect(hooked, `压缩应恰好走到补读钩子一次，实际 ${hooked}`).toBe(1);
	expect(!readdirSync(dirname(paths.timeline)).some((name) => name.includes(".tmp")), `tmp 已写出后再抛错也不得残留：${JSON.stringify(readdirSync(dirname(paths.timeline)))}`).toBeTruthy();
	expect(readFileSync(paths.timeline, "utf8"), "压缩失败不得改写原时间线").toBe(`${seed}\n`);
	expect(feedInner(feed).messages.length, `压缩失败不得阻塞启动（应仍载入最近 500 条）：${feedInner(feed).messages.length}`).toBe(500);
});

it("view/timeline-compact：8 路并发追加与启动压缩共用同一把锁，窗口内到达的行一条不丢（R-29）", async () => {
	const { spawn } = await import("node:child_process");
	const { paths } = freshProject("view-timeline-append-lock");
	const line = (i: number) => JSON.stringify({ id: `m-${i}`, ts: 1000 + i, from: "boss", to: "w1", kind: "assign", summary: `第 ${i} 条` });
	writeFileSync(paths.timeline, "", "utf8");
	const readLines = () => readFileSync(paths.timeline, "utf8").split(/\r?\n/).filter((one) => one.trim().length > 0);
	const scrub = join(dirname(paths.timeline), "append-lock");
	mkdirSync(scrub, { recursive: true });
	const windowFile = join(scrub, "window");
	const readyFiles = Array.from({ length: 8 }, (_, i) => join(scrub, `ready-${i}`));
	const startedFiles = Array.from({ length: 8 }, (_, i) => join(scrub, `started-${i}`));
	const doneFiles = Array.from({ length: 8 }, (_, i) => join(scrub, `done-${i}`));
	const stallFiles = Array.from({ length: 8 }, (_, i) => join(scrub, `stall-${i}`));
	// Fixture window budget: independent of the production `withFileLock` 5s append-lock wait (`src/project/lock.ts:50`),
	// 3000ms spin + 400ms wide window = at most 3400ms holding the lock, clearly below 5000.
	// If not all writers arrive within the budget, release the compaction lock immediately and fail by name, so an early writer never hits lockless writes after the production lock times out.
	const WINDOW_BUDGET_MS = 3_000;
	// Child processes run the latest `src/` sources directly (`--experimental-strip-types` + ts-loader), with no build artifacts.
	const loaderPath = fileURLToPath(new URL("../helpers/ts-loader.mjs", import.meta.url));
	const feedUrl = new URL("../../src/tui/view/feed.ts", import.meta.url).href;
	const childScript = [
		'import { existsSync, writeFileSync } from "node:fs";',
		`const { ViewFeed } = await import(${JSON.stringify(feedUrl)});`,
		"const [timeline, windowFile, readyFile, startedFile, doneFile, stallFile, tag] = process.argv.slice(1);",
		"const slowMs = Number(process.env.STEWARD_R29_SLOW_ATTACH_MS ?? 0);",
		"if (slowMs > 0) await new Promise((resolve) => setTimeout(resolve, slowMs));",
		"const lateMs = Number(process.env.STEWARD_R29_LATE_WRITER_MS ?? 0);",
		"const lateTag = process.env.STEWARD_R29_LATE_WRITER_TAG;",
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
		"const pushAt = Date.now();",
		"for (let i = 0; i < 20; i += 1) feed.pushMessage({ from: 'boss', to: `w${tag}`, kind: 'assign', summary: `${tag}-${i}`, ts: Date.now() });",
		// Record the total time of these 20 appends (lock waits included) to prove nothing hit the production `withFileLock` 5s wait cap,
		// and therefore no lockless fallback write happened.
		"writeFileSync(doneFile, String(Date.now() - pushAt));",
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
			if (dead >= 0) throw new Error(`${label}：子进程 ${dead} 提前退出（${nth(children, dead).exitCode ?? nth(children, dead).signalCode}）`);
			if (Date.now() - t0 > deadlineMs) {
				throw new Error(`${label}：${deadlineMs}ms 内仍有 ${files.filter((one) => !existsSync(one)).length} 路子进程未上报`);
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	};
	let enteredWindow = 0;
	let wroteInsideWindow = 0;
	let windowShortfall = "";
	try {
		await waitForMarks("attach 上报", readyFiles);
		// Seed rows come after the 8 attaches: attaching must not trigger compaction, which only the parent below performs once.
		writeFileSync(paths.timeline, `${Array.from({ length: 600 }, (_, i) => line(i + 1)).join("\n")}\n`, "utf8");
		const feed = new ViewFeed();
		// The injection point sits at "disk tail re-read done, about to rename": the only window that can still lose a row without a lock.
		// Once appenders hold the lock too this point is unreachable (children block on the lock until rename finishes), so spinning here is safe.
		feed.compactRenameHook = () => {
			writeFileSync(windowFile, "1");
			// Wait only for the fixture's own budget; the production 5s append-lock timeout is no longer used as a guard rail.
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
					if (!existsSync(file)) return "未上报";
					const mark = Number(readFileSync(file, "utf8").trim());
					return `${mark}ms`;
				};
				const missing = [];
				for (let i = 0; i < startedFiles.length; i += 1) {
					if (existsSync(nth(startedFiles, i))) continue;
					const stall = existsSync(nth(stallFiles, i)) ? `，被注入延时 ${readFileSync(nth(stallFiles, i), "utf8").trim()}ms` : "";
					const waited = existsSync(nth(doneFiles, i)) ? `，已追加 ${readFileSync(nth(doneFiles, i), "utf8").trim()}ms` : "";
					missing.push(`第 ${i} 路（attach 耗时 ${elapsed(nth(readyFiles, i))}${stall}${waited}）`);
				}
				windowShortfall = `夹具窗口预算 ${WINDOW_BUDGET_MS}ms 内仍有 ${missing.length} 路写者未进入 rename 窗口：${missing.join("、")}；各子进程 attach 耗时 ${readyFiles.map((one) => elapsed(one)).join(" / ")}`;
				return;
			}
			// After all 8 arrive, hold a little longer: a lock-holding appender cannot write in, while a lockless one lands in the old inode immediately.
			// This wide window preserves the causality of "the lock defers appends until after rename" and makes "remove the appender's lock" fail by name.
			const extraUntil = Date.now() + 400;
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
		expect(windowShortfall, windowShortfall || "8 路追加子进程都应在夹具窗口预算内站进 rename 窗口").toBe("");
		expect(enteredWindow, `8 路追加子进程都应站进 rename 窗口，实际只有 ${enteredWindow} 路`).toBe(8);
		expect(wroteInsideWindow, `持锁的追加方不得在 rename 窗口内写盘，窗口内已写完 ${wroteInsideWindow} 路（说明追加方丢锁）`).toBe(0);
		const closeResults = await Promise.allSettled(children.map((child) => new Promise<void>((resolve, reject) => {
			const settle = () => {
				if (child.exitCode === null && child.signalCode === null) return false;
				if (child.exitCode === 0) resolve();
				else reject(new Error(`追加子进程异常退出：${child.exitCode ?? child.signalCode}`));
				return true;
			};
			if (settle()) return;
			const timer = setTimeout(() => reject(new Error(`追加子进程 15s 内未退出（pid ${child.pid}）`)), 15_000);
			child.on("close", () => {
				clearTimeout(timer);
				settle();
			});
		})));
		for (const result of closeResults) {
			if (result.status === "rejected") throw result.reason;
		}
		// Every append's lock wait must stay far below the production 5s cap: otherwise the fixture window pushed writers into the lockless branch after the production timeout.
		const pushElapsed = doneFiles.map((one) => Number(readFileSync(one, "utf8").trim()));
		expect(pushElapsed.every((one) => Number.isFinite(one) && one < 5_000), `追加耗时应远低于生产 5s 锁等待，实际 ${pushElapsed.join(" / ")}ms（说明夹具窗口逼出了无锁降级写入）`).toBeTruthy();
		const texts = readLines().map((one) => JSON.parse(one).summary);
		const missing = [];
		for (let tag = 0; tag < 8; tag += 1) {
			for (let i = 0; i < 20; i += 1) if (!texts.includes(`${tag}-${i}`)) missing.push(`${tag}-${i}`);
		}
		expect(missing.length, `并发追加的行不得落进被 rename 覆盖的旧 inode，丢了 ${missing.length} 条：${missing.slice(0, 8).join(",")}`).toBe(0);
		expect(readLines().length, `压缩产物应为 500 条留存 + 160 条并发追加，实际 ${readLines().length} 条`).toBe(660);
		// Second round: start once more (660 rows > cap) and compact back to 500; appended rows must still be complete — two rounds never cumulatively lose rows.
		new ViewFeed().attachTimeline(paths.timeline);
		const again = readLines().map((one) => JSON.parse(one).summary);
		const lostAgain = again.filter((one) => /^\d+-\d+$/.test(String(one))).length;
		expect(readLines().length, `第二轮压缩应压回 500 条，实际 ${readLines().length} 条`).toBe(500);
		expect(lostAgain, `第二轮压缩后并发追加的 160 条仍须全在，实际 ${lostAgain} 条`).toBe(160);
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

it("view/timeline-compact：timeline 锁路径被占成目录时消息仍照常落盘（降级直写）", () => {
	const { paths } = freshProject("view-timeline-lock-degraded");
	// Turn the lock path into a directory: SQLite cannot open it (errcode is not 5/6) and withFileLock must throw,
	// which conveniently forces pushMessage's degraded direct-write branch.
	mkdirSync(`${paths.timeline}.lock`, { recursive: true });
	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline);
	const pushed = feed.pushMessage(dev<Parameters<ViewFeed["pushMessage"]>[0]>({ from: "boss", to: "w1", kind: "assign", summary: "锁不可用也要落盘", ts: 1 }));
	const lines = readFileSync(paths.timeline, "utf8").split(/\r?\n/).filter((one) => one.trim().length > 0);
	expect(lines.length, `锁路径被占成目录时消息仍应落盘，实际 ${lines.length} 行`).toBe(1);
	expect(JSON.parse(nth(lines, 0)).id, `落盘内容应为刚 push 的消息，实际 ${nth(lines, 0)}`).toBe(pushed.id);
	expect(existsSync(`${paths.timeline}.lock`) && statSync(`${paths.timeline}.lock`).isDirectory(), "占位目录原样保留，不得被改写或删除").toBeTruthy();
});

