import { expect, it } from "vitest";
import { hireMembers, saveTeam } from "../../src/team/team.js";
import { MessageAnimator, StewardViewComponent, ViewFeed, buildViewSnapshot, computeLayout, createPalette, renderViewLines as renderViewLinesImpl } from "../../src/tui/view/index.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { visibleWidth, stripTerminalSequences } from "@earendil-works/pi-tui";
import { freshProject } from "../helpers/fixture.js";
import { dev, nth, peek, type SnapshotSource, type TUI } from "./_view-helpers.js";

/** runtime / feed 私有态：测试直接读在途 promise、工作树单例与时间线绑定。 */
interface RuntimeInternals {
	taskPromises: Map<string, Promise<unknown>>;
	worktrees: { worktreeList: (...args: never[]) => unknown };
}
interface FeedInternals {
	timelineFile: string | undefined;
	messages: unknown[];
}
type RenderViewArgs = Parameters<typeof renderViewLinesImpl>;
/** 假渲染态常带产品不认识的字段，统一在此闸门收窄成 `RenderState`。 */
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
		// 1) m1 → w1 派发并等待回执，完成验收结单（done）。
		const tDone = await rt1.createTask("w1", "修复任务历史记录", "m1");
		await runtimeInner(rt1).taskPromises.get(tDone.taskId);
		const finDone = await rt1.finishTask("m1", tDone.taskId, { outcome: "done", summary: "小满已完成修改" });
		expect(finDone.ok, `m1 验收结单应成功：${finDone.message}`).toBeTruthy();

		// 2) boss → m1 派发并保持在途，再造一个已入账但未结单的任务验证手动 stopWork 落盘历史。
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

		// 3) 模拟进程重启：关掉 rt1 并用同一项目目录重启 rt2，核对在途与历史均保留在本地。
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

			// 验证手动 stopWork 也会将正在运行（active）的任务计入 stopped 历史。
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
		// 进入正常视图入口前写入一条在途任务；分支故意不写进账本，强制快照回查工作树映射。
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
		// 只替身索引读取本身：每次真实快照入口应只经过这里一次；下一帧必须能读回新分支。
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

	// 全尺寸渲染不越界（wide / standard / compact / list），涵盖列表态与详情态。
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

	// StewardViewComponent 交互闭环：k 打开 → 看在途流向 → Tab 切历史 → Enter 进详情 → Esc 逐层返回。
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

		comp.handleInput("\x1b"); // 详情 → 任务列表
		comp.handleInput("\x1b"); // 任务列表 → 主图
		expect(!closed, "逐层 Esc 回到主图时不应直接关闭视图").toBeTruthy();
		const backPlain = comp.render(110).map((l) => stripTerminalSequences(l)).join("\n");
		expect(!backPlain.includes("[1] 任务树 (2)"), "关闭任务面板后应回到主图").toBeTruthy();

		// p 快捷键直达 [3] 计划页签，再按 p 收回主图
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

	// 模拟重启恢复 timeline 后触发 r 键重放。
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
	// 第 7 条只走 4 格（飞行 550ms），第 8 条 400 格（封顶 1500ms），都先进队列。
	anim.enqueue(dev<Parameters<typeof anim.enqueue>[0]>(mk(6)), 20, 4);
	anim.enqueue(dev<Parameters<typeof anim.enqueue>[0]>(mk(7)), 30, 400);
	// 前 6 条生命周期 220+1000+500+650=2370ms，补位项在 t=2370 起飞。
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
		// 一路 pageUp 到顶（远超上限），每步都按真实循环重渲染。
		for (let i = 0; i < 60; i++) {
			comp.handleInput("\x1b[5~");
			comp.render(110);
		}
		const top = stripTerminalSequences(comp.render(110).join("\n"));
		expect(top.includes("第 000 行日志"), `pageUp 到顶应露出最早一行：\n${top.slice(0, 160)}`).toBeTruthy();
		// 到顶后按一次 pageDown 必须立刻回落；旧实现状态记着超出的偏移，这一下毫无反应。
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
	// 另一个 pi 进程：先拿 timeline 锁，再按老写法裸 appendFileSync 往下追加（写盘方不持锁）。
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

		// 锁被占：本次启动必须跳过压缩、不阻塞、不抛错，磁盘内容一字不动。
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

	// 锁释放后再启动：压缩只保留最近 500 条，且并发追加进来的 601~605 一条不少。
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
	// 两个独立 ViewFeed 同时开着（模拟同一项目里的两个前台），交替追加到同一 timeline.jsonl。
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
	// 每条原文都还在：既不因 ID 碰撞被吞，也不能出现重复副本。
	const texts = all.map((one) => one.summary);
	expect(texts.filter((one) => one.startsWith("A-")).length, `A 前台的 10 条应全在，实际 ${texts.filter((one) => one.startsWith("A-")).length}`).toBe(10);
	expect(texts.filter((one) => one.startsWith("B-")).length, `B 前台的 10 条应全在，实际 ${texts.filter((one) => one.startsWith("B-")).length}`).toBe(10);
	expect(texts.length, `恢复结果不得出现重复副本：${texts.join(", ")}`).toBe(new Set(texts).size);
	// 落盘顺序（按 ts 排序）也要完整，不能因为去重把中间那段整段丢掉。
	expect(all.every((one, i) => i === 0 || nth(all, i - 1).ts <= one.ts), "恢复顺序应按写入顺序保持递增").toBeTruthy();

	// 重启后再追加：ID 仍必须与磁盘已有记录不撞车。
	const again = restored.pushMessage(dev<Parameters<ViewFeed["pushMessage"]>[0]>({ from: "boss", to: "w1", kind: "talk", summary: "C-0", ts: 5000 }));
	expect(!all.some((one) => one.id === again.id), `重启后新消息 ID 不得与历史记录撞车，实际 ${again.id}`).toBeTruthy();
});

it("view/timeline-id-unique：同毫秒同内容双写入者落盘必须两个不同 ID，重启保留两条；内存副本与落盘副本不重复显示", () => {
	const { paths } = freshProject("view-timeline-id-unique");
	const frontA = new ViewFeed();
	const frontB = new ViewFeed();
	frontA.attachTimeline(paths.timeline);
	frontB.attachTimeline(paths.timeline);
	// 两个独立写入者在同一毫秒发出完全相同的一条消息：ID 仍必须彼此不同（前缀区分写入者）。
	const payload = dev<Parameters<ViewFeed["pushMessage"]>[0]>({ from: "boss", to: "w1", kind: "assign", taskId: "t-x", summary: "同一毫秒同内容", ts: 2000 });
	const a = frontA.pushMessage(payload);
	const b = frontB.pushMessage(payload);
	expect(a.id, `同毫秒同内容的两个写入者必须拿到不同 ID，实际都是 ${a.id}`).not.toBe(b.id);
	const lines = readFileSync(paths.timeline, "utf8").trim().split(/\r?\n/);
	expect(lines.length, `磁盘必须是两行，实际 ${lines.length} 行`).toBe(2);
	const ids = lines.map((one) => JSON.parse(one).id);
	expect(ids.length === 2 && nth(ids, 0) !== nth(ids, 1), `磁盘两行的 ID 必须不同，实际 ${ids.join(", ")}`).toBeTruthy();
	// 重启后两条都在，且不被内容去重合并。
	const restored = new ViewFeed();
	restored.attachTimeline(paths.timeline);
	const all = restored.allMessages();
	expect(all.length, `重启后必须保留两条（同内容不同 ID 不得被合并），实际 ${all.length}`).toBe(2);
	expect(nth(all, 0).id, `恢复的两条 ID 必须不同：${all.map((one) => one.id).join(", ")}`).not.toBe(nth(all, 1).id);
	expect(all.every((one) => one.summary === "同一毫秒同内容"), `两条内容应都保留原文：${all.map((one) => one.summary).join(", ")}`).toBeTruthy();
	// 注：内存副本 vs 落盘副本的合并分支要首次 attach 才走得到（同路径二次 attach 会提前 return），
	// 真正的覆盖见 view/timeline-memory-merge。
});

it("view/timeline-identity-nul-split：分隔符藏在字段内的两条不同记录不得被编成同一内容键（从磁盘读入必须两条都保留）", () => {
	const { paths } = freshProject("view-timeline-identity-nul");
	const rec = (o: unknown) => JSON.stringify(o);
	// 一对「拼分隔符才会撞」的记录：id/ts/summary 全同，只有 NUL 落在 from/to 的不同位置。
	// 用 `\u0000` 拼接时两条会得到完全相同的键，读盘只剩 1 条；JSON 编码必须能区分。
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
	// 真实迁移场景：同一条记录被逐字段原样拷到新位置，旧位置也还在。
	const migrated = { id: "m-3", ts: 1234, from: "boss", to: "w1", kind: "assign", taskId: "t-mig", summary: "迁移那条", detail: "带扩展正文的那条" };
	// 再加一条只在旧位置、一条只在新位置，确认归并没有把无关记录一起吞掉。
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
	// 先不绑路径，直接在内存里造两条记录：A 稍后也落盘（同一条记录两份拷贝），B 只在内存里有。
	const feed = new ViewFeed();
	const inMemoryA = feed.pushMessage({ from: "boss", to: "w1", kind: "assign", taskId: "t-m", summary: "内存里先有的那条", ts: 1000 });
	const inMemoryB = feed.pushMessage({ from: "w1", to: "boss", kind: "report", taskId: "t-m", summary: "只在内存里有那条", ts: 1500 });
	expect(feedInner(feed).timelineFile, "首次 attach 之前不应有绑定路径（夹具前提）").toBe(undefined);
	expect(feed.allMessages().length, `attach 前内存应有 2 条，实际 ${feed.allMessages().length}`).toBe(2);
	// 把 A 逐字段相同地落到磁盘，然后才首次 attach 同一路径：走「内存副本 vs 落盘副本」合并分支。
	mkdirSync(dirname(paths.timeline), { recursive: true });
	writeFileSync(paths.timeline, `${JSON.stringify(inMemoryA)}\n`, "utf8");
	feed.attachTimeline(paths.timeline);
	const after = feed.allMessages();
	// A 只显示一次（贴盘副本与内存副本归并），B 不能因为读盘而被丢掉。
	expect(after.length, `A 应只留一条、B 必须保留，实际 ${after.length} 条：${after.map((one) => `${one.id}/${one.summary}`).join(", ")}`).toBe(2);
	expect(after.filter((one) => one.id === inMemoryA.id && one.summary === "内存里先有的那条").length, `A 的内存副本与落盘副本必须归并成一条，实际 ${after.length} 条：${after.map((one) => `${one.id}/${one.summary}`).join(", ")}`).toBe(1);
	expect(after.some((one) => one.id === inMemoryB.id), `只在内存里的 B 不得被读盘覆盖丢掉：${after.map((one) => one.id).join(", ")}`).toBeTruthy();
	expect(feedInner(feed).timelineFile, "attach 后应绑定该路径").toBe(paths.timeline);

	// 归并之后再写一条：与两条旧记录都不同，且继续落盘。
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
	const HUGEST = "m-9007199254740992"; // 2^53：Number.MAX_SAFE_INTEGER+1，+1 在 JS 里仍是原值
	const rec = (o: unknown) => JSON.stringify(o);
	// 注意：这类数字在 JS 里做 `+1` 会「粘住」不动（9007199254740992 + 1 === 9007199254740992），
	// 所以这里手写递增字符串，别用数值加法生成 ID 文案。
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

	// 同一实例连续写多条：ID 全部是合法 UUID，互不相同，也绝不等于那个超大数字 ID。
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
	// 同一条记录同时留在旧位置与新位置（迁移时的拷贝）：只应显示一次。
	const shared = { id: "m-1", ts: 1000, from: "boss", to: "w1", kind: "assign", taskId: "t-a", summary: "迁移前那一条" };
	// 旧位置独有的一条，且数字 ID 与新位置另一条撞车（内容完全不同）：两条都必须保留。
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

	// 旧碰撞记录里 detail / ok 不同也是两条不同消息，内容身份必须能区分，不能合并成一条。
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
	// 注入点落在「本轮读盘 + 裁剪写完 tmp」之后、「补读磁盘尾巴」之前：这里追加等于
	// 另一进程正好在 read→rename 窗口里写了一行（写方不持锁，压缩侧只能靠补读兜住）。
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
	// 注入点在 rename 前一瞬：把目标换成目录，制造可重复的 rename 失败。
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
		// tmp 已经写成功，此刻补读/追加/钩子抛错：旧 helper 认为「没创建」，tmp 会残留。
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
	// 夹具窗口预算：独立于生产 `withFileLock` 的 5s 追加锁等待（`src/project/lock.ts:50`），
	// 3000ms 自旋 + 400ms 宽窗 = 持锁最多 3400ms，明显小于 5000。
	// 预算内没到齐就立刻释放压缩锁并点名判红，绝不让早到的写者撞上生产锁超时后的无锁写入。
	const WINDOW_BUDGET_MS = 3_000;
	// 子进程直跑 `src/` 最新源码（`--experimental-strip-types` + ts-loader），不依赖任何编译产物。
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
		// attach 完成必须显式上报：父进程收齐 8 份 ready 才写种子并开窗，不再靠 sleep 猜谁已经 attach 完；
		// 文件内容记本路真实 attach 耗时（失败时点名用）。
		"writeFileSync(readyFile, String(Date.now() - bornAt));",
		// 仅夹具用：制造「某一路迟迟不进窗口」的负控场景（验证夹具预算能点名判红而不是挂起）。
		"if (lateMs > 0 && tag === lateTag) {",
		"  writeFileSync(stallFile, String(lateMs));",
		"  await new Promise((resolve) => setTimeout(resolve, lateMs));",
		"}",
		"const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);",
		"const spin = (path, limitMs) => { const t0 = Date.now(); while (!existsSync(path)) { if (Date.now() - t0 > limitMs) return false; sleepSync(5); } return true; };",
		"if (!spin(windowFile, 10_000)) { process.exit(3); }",
		// 进窗口先打标记，父进程据此确认 8 路都真的站到了 rename 窗口里（而不是还在启动）。
		"writeFileSync(startedFile, '1');",
		"const pushAt = Date.now();",
		"for (let i = 0; i < 20; i += 1) feed.pushMessage({ from: 'boss', to: `w${tag}`, kind: 'assign', summary: `${tag}-${i}`, ts: Date.now() });",
		// 记下这 20 次追加的总耗时（包含等锁），用来证明全程没撞上生产 `withFileLock` 的 5s 等待上限、
		// 因而不会走无锁降级写入。
		"writeFileSync(doneFile, String(Date.now() - pushAt));",
	].join("\n");
	// 8 个真实子进程先各自 attach 并写 ready 文件（此时文件还是空的，不会触发压缩），
	// 父进程等齐 8 份 ready 才写种子并开窗，压缩只由下面的父进程做一次。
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
	// 等齐一批标记文件；任一路子进程提前退出或超时就抛错——失败有界，不会在 try 里挂死。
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
		// 种子行放在 8 路 attach 之后：它们 attach 时不该触发压缩，压缩只由下面的父进程做一次。
		writeFileSync(paths.timeline, `${Array.from({ length: 600 }, (_, i) => line(i + 1)).join("\n")}\n`, "utf8");
		const feed = new ViewFeed();
		// 注入点选在「补读完磁盘尾巴、即将 rename」这一刻：这是没有锁时唯一还会丢行的窗口。
		// 追加方也持锁之后这里进不来（子进程会卡在锁上，等 rename 完成后才写），所以此处自旋是安全的。
		feed.compactRenameHook = () => {
			writeFileSync(windowFile, "1");
			// 只等夹具自己的预算：不再拿生产 5s 追加锁超时当护栏。
			const syncSleep = new Int32Array(new SharedArrayBuffer(4));
			const openedAt = Date.now();
			while (Date.now() - openedAt < WINDOW_BUDGET_MS && !startedFiles.every((one) => existsSync(one))) {
				Atomics.wait(syncSleep, 0, 0, 5);
			}
			enteredWindow = startedFiles.filter((one) => existsSync(one)).length;
			if (enteredWindow < 8) {
				// 超限立刻返回：放掉 rename 与压缩锁，把「谁没到」留给断言点名，
				// 不让早到的写者去撞生产锁超时、更不让它们走无锁降级写入。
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
			// 8 路到齐后再撑一小段：持锁的追加方写不进来，不持锁的会立刻落进旧 inode。
			// 这段宽窗既保留「锁把追加挡到 rename 之后」的因果，也让「删掉追加方持锁」必然判红。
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
		// 每次追加的等锁耗时都必须远低于生产 5s 上限：否则说明夹具窗口把写者逼进了生产超时后的无锁分支。
		const pushElapsed = doneFiles.map((one) => Number(readFileSync(one, "utf8").trim()));
		expect(pushElapsed.every((one) => Number.isFinite(one) && one < 5_000), `追加耗时应远低于生产 5s 锁等待，实际 ${pushElapsed.join(" / ")}ms（说明夹具窗口逼出了无锁降级写入）`).toBeTruthy();
		const texts = readLines().map((one) => JSON.parse(one).summary);
		const missing = [];
		for (let tag = 0; tag < 8; tag += 1) {
			for (let i = 0; i < 20; i += 1) if (!texts.includes(`${tag}-${i}`)) missing.push(`${tag}-${i}`);
		}
		expect(missing.length, `并发追加的行不得落进被 rename 覆盖的旧 inode，丢了 ${missing.length} 条：${missing.slice(0, 8).join(",")}`).toBe(0);
		expect(readLines().length, `压缩产物应为 500 条留存 + 160 条并发追加，实际 ${readLines().length} 条`).toBe(660);
		// 第二轮：再启动一次（660 行 > 上限）压回 500 条，追加进来的行必须仍一条不少——两轮压缩不累计丢行。
		new ViewFeed().attachTimeline(paths.timeline);
		const again = readLines().map((one) => JSON.parse(one).summary);
		const lostAgain = again.filter((one) => /^\d+-\d+$/.test(String(one))).length;
		expect(readLines().length, `第二轮压缩应压回 500 条，实际 ${readLines().length} 条`).toBe(500);
		expect(lostAgain, `第二轮压缩后并发追加的 160 条仍须全在，实际 ${lostAgain} 条`).toBe(160);
	} finally {
		for (const child of children) child.kill("SIGKILL");
		// 等 8 路真的收尸（最多 3s）再清临时目录，失败路径也不留下还在跑的子进程。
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
	// 把锁路径占成目录：SQLite 打不开（errcode 非 5/6），withFileLock 必然抛错，
	// 正好逼出 pushMessage 的降级直写分支。
	mkdirSync(`${paths.timeline}.lock`, { recursive: true });
	const feed = new ViewFeed();
	feed.attachTimeline(paths.timeline);
	const pushed = feed.pushMessage(dev<Parameters<ViewFeed["pushMessage"]>[0]>({ from: "boss", to: "w1", kind: "assign", summary: "锁不可用也要落盘", ts: 1 }));
	const lines = readFileSync(paths.timeline, "utf8").split(/\r?\n/).filter((one) => one.trim().length > 0);
	expect(lines.length, `锁路径被占成目录时消息仍应落盘，实际 ${lines.length} 行`).toBe(1);
	expect(JSON.parse(nth(lines, 0)).id, `落盘内容应为刚 push 的消息，实际 ${nth(lines, 0)}`).toBe(pushed.id);
	expect(existsSync(`${paths.timeline}.lock`) && statSync(`${paths.timeline}.lock`).isDirectory(), "占位目录原样保留，不得被改写或删除").toBeTruthy();
});

