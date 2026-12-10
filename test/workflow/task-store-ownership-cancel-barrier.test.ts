/**
 * Domain B (`task-ledger-persist`): ownership checks, cancellation and cross-level receipts.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import {
	extractTaskGoal,
	formatTaskBrief,
	makeStoredBrief,
	mergeTaskBrief,
	parseTaskBrief,
	toStoredBrief,
} from "../../src/workflow/brief.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger, TaskStore } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	appendLedger,
	buildTeam,
	doneOutcome,
	fenceSyncMemberContext,
	ledgerBytes,
	liveRoundPending,
	observeDelivery,
	okResult,
	runtimeInternals,
	sameBytes,
	seedLedger,
	stubPool,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/E33-跨 await 误投递(原回合在跑+真取消)：屏障期间别台 finishTask(cancelled) 删行 → 零投递、ok:false「未发出」", async () => {
	const fixture = freshProject("ledger-cancel-live-round");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-cancel-live-round",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const taskId = "t-20261204010000-cancel-live-round";
	// The original turn is still running: the ledger says `pending_review` plus a started live run, and the in-memory pending entry is already `dirReady`.
	// A rework goes through R3 → `decideDelivery` decides `join` (the body should have been steered into that turn); the delivery point sits after `await syncMemberContext`.
	// The original turn runs in **another foreground** session (the real shape of "this foreground cannot abort it"),
	// so `run.sessionId` must be that foreground's session for the other foreground's `finishTask(cancelled)` to go through.
	const seededRun = {
		sessionId: "sess-other-frontend-e33",
		sender: "boss",
		generation: 1,
		acceptedAt: 1700000000000,
		started: { at: 1700000001000 },
		priorReportKey: "k-e33",
	};
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: `${taskId} 的正文`,
			state: "pending_review",
			reportedDone: true,
			reportPath: reportFile(fixture.paths, taskId),
			createdAt: 1,
			generation: 1,
			run: JSON.parse(JSON.stringify(seededRun)),
		},
	]);
	rt.tasks.reloadAssignedTasks();
	const pendingEntry = liveRoundPending(taskId, undefined, {
		generation: 1,
		dirReady: true,
		prompt: "[talk from boss]\n第一次打回",
	});
	rt.pending.set(taskId, pendingEntry);
	const other = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-other-frontend-e33",
			deliverToBoss: () => {},
		}),
	);
	stubPool(other);
	const fence = fenceSyncMemberContext(rt);
	try {
		const text = `打回：${taskId} 原回合还在跑，补一条约束`;
		const talk = rt.reworkTask("boss", taskId, text);
		await fence.entered;
		// A real settle entry point (another foreground): cancellation deletes the ledger row first, while `plan.pending` is a fresh object built by this talk,
		// so that `cancellation` is unreachable — only an authoritative re-read before delivery can see it.
		const cancelled = await other.finishTask("boss", taskId, {
			outcome: "cancelled",
		});
		expect(
			cancelled.ok,
			`前置：别台的取消必须成功：${JSON.stringify(cancelled)}`,
		).toBeTruthy();
		expect(
			!readTaskLedger(fixture.paths).has(taskId),
			"前置：取消必须先把账本行删掉",
		).toBeTruthy();
		fence.release();
		const result = await talk;
		expect(
			!result.ok,
			`取消之后这条 talk 不得报成功：${JSON.stringify(result)}`,
		).toBeTruthy();
		expect(
			result.message.includes(taskId),
			`失败文案必须带 taskId：${result.message}`,
		).toBeTruthy();
		expect(
			result.message.includes("was not sent"),
			`失败文案必须写清未发出：${result.message}`,
		).toBeTruthy();
		const talkInserts = observations.inserts.filter((item) =>
			item.text?.includes("补一条约束"),
		);
		expect(
			talkInserts.length,
			`账本行已删就一条都不许投：${JSON.stringify(talkInserts.map((i) => i.name))}`,
		).toBe(0);
		expect(observations.announced.length, "取消后不得向 boss 回执已登记").toBe(
			0,
		);
		expect(
			!rt.concurrentTasks.has(taskId),
			"投前复核失败后不得挂 concurrentTasks",
		).toBeTruthy();
		expect(
			!rt.taskPromises.has(taskId),
			"投前复核失败后不得另起回合链",
		).toBeTruthy();
		expect(rt.pending.get(taskId), "活回合的那条 pending 不得被换掉/摘掉").toBe(
			pendingEntry,
		);
		expect(
			!readTaskLedger(fixture.paths).has(taskId),
			"账本上不得把已结单的行复活回来",
		).toBeTruthy();
	} finally {
		fence.release();
		await other.stopAndWait();
		other.stop();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E34-跨 await 误投递(忙碌主管+真结单)：屏障期间别台 finishTask(done) 删行 → 零投递、ok:false「未发出」", async () => {
	const fixture = freshProject("ledger-done-busy-supervisor");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-done-busy-supervisor",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	// The manager holds an in-flight queue => non-isolated rework takes the "insert one to drive that round" branch (concurrentTasks is attached only after the insert).
	const headGate = Promise.withResolvers();
	let runs = 0;
	rt.pool.runTask = async () => {
		runs += 1;
		await headGate.promise;
		return doneOutcome("完成");
	};
	const taskId = "t-20261204010000-done-busy-supervisor";
	const other = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-other-frontend-e34",
			deliverToBoss: () => {},
		}),
	);
	stubPool(other);
	const fence = fenceSyncMemberContext(rt);
	try {
		await rt.insert("m_fix", "先跑的单", {
			taskId: "t-20261204010000-head-e34",
		});
		expect(
			rt.taskQueues.has("m_fix"),
			"前置：主管手里必须有一条在途队列",
		).toBeTruthy();
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "m_fix",
				assigner: "boss",
				assignerLabel: "boss",
				text: `${taskId} 的正文`,
				state: "pending_review",
				reportedDone: true,
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 2,
				generation: 1,
			},
		]);
		rt.tasks.reloadAssignedTasks();
		observations.inserts.length = 0;
		const text = `打回：${taskId} 补断言`;
		const talk = rt.reworkTask("boss", taskId, text);
		await fence.entered;
		// Another foreground settles directly: `done` does not abort the round, so the cancellation signal is unreliable on this path — only the pre-delivery re-read can catch it.
		const finished = await other.finishTask("boss", taskId, {
			outcome: "done",
		});
		expect(
			finished.ok,
			`前置：别台的结单必须成功：${JSON.stringify(finished)}`,
		).toBeTruthy();
		expect(
			!readTaskLedger(fixture.paths).has(taskId),
			"前置：结单必须先把账本行删掉",
		).toBeTruthy();
		fence.release();
		const result = await talk;
		expect(
			!result.ok,
			`结单之后这条 talk 不得报成功：${JSON.stringify(result)}`,
		).toBeTruthy();
		expect(
			result.message.includes(taskId),
			`失败文案必须带 taskId：${result.message}`,
		).toBeTruthy();
		expect(
			result.message.includes("was not sent"),
			`失败文案必须写清未发出：${result.message}`,
		).toBeTruthy();
		const talkInserts = observations.inserts.filter((item) =>
			item.text?.includes("补断言"),
		);
		expect(
			talkInserts.length,
			`账本行已删就一条都不许投：${JSON.stringify(talkInserts.map((i) => i.name))}`,
		).toBe(0);
		expect(
			!rt.concurrentTasks.has(taskId),
			"投前复核失败后不得挂 concurrentTasks",
		).toBeTruthy();
		expect(
			!rt.pending.has(taskId),
			"投前复核失败后不得把 pending 挂回来",
		).toBeTruthy();
		expect(runs, `返工不得另起回合：runs=${runs}`).toBe(1);
	} finally {
		headGate.resolve();
		fence.release();
		await other.stopAndWait();
		other.stop();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/E35-投前权威读失败：屏障期间账本被写坏 → fail closed，零投递、ok:false「账本读失败」「未发出」", async () => {
	const fixture = freshProject("ledger-predeliver-read-fail");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-predeliver-read-fail",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const headGate = Promise.withResolvers();
	rt.pool.runTask = async () => {
		await headGate.promise;
		return doneOutcome("完成");
	};
	const taskId = "t-20261204010000-predeliver-read-fail";
	const fence = fenceSyncMemberContext(rt);
	try {
		await rt.insert("m_fix", "先跑的单", {
			taskId: "t-20261204010000-head-e35",
		});
		expect(
			rt.taskQueues.has("m_fix"),
			"前置：主管手里必须有一条在途队列",
		).toBeTruthy();
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "m_fix",
				assigner: "boss",
				assignerLabel: "boss",
				text: `${taskId} 的正文`,
				state: "pending_review",
				reportedDone: true,
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 2,
				generation: 1,
			},
		]);
		rt.tasks.reloadAssignedTasks();
		observations.inserts.length = 0;
		const talk = rt.reworkTask("boss", taskId, `打回：${taskId} 补断言`);
		await fence.entered;
		// The ledger is corrupted during the barrier: the snapshot taken at activation is stale, so this pre-delivery re-read must observe "cannot read" and fail closed.
		const good = readFileSync(fixture.paths.tasks);
		writeFileSync(fixture.paths.tasks, good.subarray(0, good.length - 40));
		const broken = ledgerBytes(fixture.paths);
		fence.release();
		const result = await talk;
		expect(
			!result.ok,
			`读不到权威行就不许报成功：${JSON.stringify(result)}`,
		).toBeTruthy();
		expect(
			result.message.includes(taskId),
			`失败文案必须带 taskId：${result.message}`,
		).toBeTruthy();
		expect(
			result.message.includes("ledger read failed"),
			`失败文案必须说清读失败：${result.message}`,
		).toBeTruthy();
		expect(
			result.message.includes("was not sent"),
			`失败文案必须写清未发出：${result.message}`,
		).toBeTruthy();
		expect(
			observations.inserts.filter((item) => item.text?.includes("补断言"))
				.length,
			`读失败时一条都不许投：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBe(0);
		expect(
			!rt.concurrentTasks.has(taskId),
			"读失败后不得挂 concurrentTasks",
		).toBeTruthy();
		expect(
			!rt.pending.has(taskId),
			"读失败后不得把 pending 挂回来",
		).toBeTruthy();
		expect(
			sameBytes(broken, ledgerBytes(fixture.paths)),
			"读失败不得改动账本字节",
		).toBeTruthy();
	} finally {
		headGate.resolve();
		fence.release();
		await rt.stopAndWait();
		rt.stop();
	}
});
// ---------------------------------------------------------------- E. contract-field merging and the brief boundary

it("task-ledger-persist/E1-契约合并：真实 format→merge 往返保留未改字段（多行 context 的空行/缩进/[起始续行、含逗号路径、boundaries、verify）", async () => {
	// Input only goes through the real entry point `formatTaskBrief`; contract lines are never hand-written, since hand-made text silently diverges from the assembled output.
	const brief = {
		files: ["src/a,b.ts", "src/login.ts:12"],
		context:
			"已确认回调里 second 分支会重入\n\n[复现] node scripts/unit/login.mjs\n  第二个缩进续行\n<保留> 尖括号开头",
		boundaries: ["不改 src/tui", "不动公开签名"],
		verify: "pnpm unit\n  --filter login",
	};
	const original = formatTaskBrief("修掉登录回调的死循环", brief);
	const parsed = parseTaskBrief(original);
	expect(parsed.goal, `goal 必须原样剥出：${JSON.stringify(parsed.goal)}`).toBe(
		"修掉登录回调的死循环",
	);
	expect(
		parsed.brief.context,
		`context 的续行必须原样保留（空行/缩进/[ 开头）：\n${JSON.stringify(parsed.brief.context)}`,
	).toBe(brief.context);
	expect(
		parsed.brief.verify,
		`verify 的续行必须保留：${JSON.stringify(parsed.brief.verify)}`,
	).toBe(brief.verify);
	expect(
		JSON.stringify(parsed.brief.files),
		`含逗号的路径不得被拆成两条：${JSON.stringify(parsed.brief.files)}`,
	).toBe(JSON.stringify(brief.files));
	expect(
		JSON.stringify(parsed.brief.boundaries),
		`boundaries 必须逐条还原：${JSON.stringify(parsed.brief.boundaries)}`,
	).toBe(JSON.stringify(brief.boundaries));

	// Real-entry semantics: only goal changes, every other field stays byte-identical.
	const merged = mergeTaskBrief(original, {
		goal: "修掉登录回调的死循环（含 SSO 分支）",
	});
	expect(
		merged.text.startsWith("修掉登录回调的死循环（含 SSO 分支）\n"),
		`goal 必须更新：\n${merged.text}`,
	).toBeTruthy();
	const reparsed = parseTaskBrief(merged.text);
	expect(
		reparsed.brief.context === brief.context &&
			reparsed.brief.verify === brief.verify &&
			JSON.stringify(reparsed.brief.files) === JSON.stringify(brief.files) &&
			JSON.stringify(reparsed.brief.boundaries) ===
				JSON.stringify(brief.boundaries),
		`只改 goal 时未修改的契约字段必须完整保留：\n${merged.text}`,
	).toBeTruthy();
	// Idempotent: parsing the merged result and re-assembling must return the same bytes, or the next update_task loses data a second time.
	expect(
		formatTaskBrief(reparsed.goal, reparsed.brief),
		`合并后再解析必须稳定：\n${merged.text}\n---\n${formatTaskBrief(reparsed.goal, reparsed.brief)}`,
	).toBe(merged.text);

	// The persisted contract is validated as unknown input: hand-edited tasks.json has contained `boundaries: {}` / `[1]`,
	// and throwing while reading/updating boundaries would turn a whole update_task into an error, so types must not be trusted via `.map`/`.trim`.
	expect(
		toStoredBrief({ boundaries: {} }),
		`boundaries 非数组不得抛错：${JSON.stringify(toStoredBrief({ boundaries: {} }))}`,
	).toBe(undefined);
	expect(
		JSON.stringify(
			toStoredBrief({
				boundaries: [1],
				files: [1, "a.ts"],
				context: 42,
				verify: null,
			}),
		),
		`非字符串条目必须被剔掉而不是抛错：${JSON.stringify(toStoredBrief({ boundaries: [1], files: [1, "a.ts"], context: 42, verify: null }))}`,
	).toBe(JSON.stringify({ files: ["a.ts"] }));
	expect(
		toStoredBrief("oops") === undefined && toStoredBrief([1]) === undefined,
		"非对象入参不得抛错",
	).toBeTruthy();

	// Raw goal text goes into the structured contract: goals may carry their own newlines and `- verify:`-style lines, body parsing stops at the first line,
	// and changing another field locally must carry `brief.goal` back verbatim (including orders with no optional entry at all).
	const trickyGoal =
		"迁移导出流水线\n- verify: 手工核对导出样例\n并保留这段说明";
	const noOptional = makeStoredBrief(trickyGoal, undefined);
	expect(
		noOptional.goal,
		`无选填项也要存 goal：${JSON.stringify(noOptional)}`,
	).toBe(trickyGoal);
	const trickyText = formatTaskBrief(trickyGoal, undefined);
	const trickyMerged = mergeTaskBrief(
		trickyText,
		{ context: "补一条背景" },
		noOptional,
	);
	expect(
		trickyMerged.text.startsWith(`${trickyGoal}\n`),
		`只改 context 时 goal 必须完整保留：\n${trickyMerged.text}`,
	).toBeTruthy();
	expect(
		trickyMerged.brief.goal,
		`回写契约里的 goal 必须原样：${JSON.stringify(trickyMerged.brief.goal)}`,
	).toBe(trickyGoal);
	expect(trickyMerged.brief.context, "新字段应写入契约").toBe("补一条背景");

	// Legacy `[dispatch contract]` / `<steward-map>` sections: the whole section belongs to the contract, never to goal, and legacy Chinese field names are not read as new fields.
	const oldStyle =
		"旧正文\n[派活契约]\n- 入口路径：src/x.ts\n\n<steward-map>\nsrc/x.ts\n\tts\n</steward-map>";
	const oldParsed = parseTaskBrief(oldStyle);
	expect(
		oldParsed.goal,
		`旧版契约段必须整段剥掉：${JSON.stringify(oldParsed.goal)}`,
	).toBe("旧正文");
	expect(
		Object.keys(oldParsed.brief).length,
		`旧版字段名不得被误读成新字段：${JSON.stringify(oldParsed.brief)}`,
	).toBe(0);
	expect(
		extractTaskGoal(oldStyle),
		`旧版 [派活契约] 段必须整段剥掉（extractTaskGoal）：${JSON.stringify(extractTaskGoal(oldStyle))}`,
	).toBe("旧正文");
});
it("task-ledger-persist/E2-真入口：boss 修订部长派出的 pending_review 单——账本翻 active 且不误伤他人的待验收单", async () => {
	const fixture = freshProject("ledger-rework-manager");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({ cwd: fixture.dir, deliverToBoss: () => {} }),
	);
	stubPool(rt);
	try {
		await rt.createTask("boss", "根任务");
		const managerTask = await rt.createTask("w1", "老周派给 w1 的单", "m_fix");
		const managerTask2 = await rt.createTask(
			"w1",
			"老周派给 w1 的第二单",
			"m_fix",
		);
		await rt.settlePending(3000);
		for (const id of [managerTask.taskId, managerTask2.taskId]) {
			expect(
				readTaskLedger(fixture.paths).get(id)?.state,
				"前置：部长派出的单先进入 pending_review",
			).toBe("pending_review");
		}
		// A plain talk where boss names no order is just conversation: it must not flip a manager-dispatched order to active as a side effect.
		const chatted = await rt.sendTalk("boss", "w1", "顺带问一句进度");
		expect(
			chatted.ok,
			`普通 talk 必须正常送达：${JSON.stringify(chatted)}`,
		).toBeTruthy();
		for (const id of [managerTask.taskId, managerTask2.taskId]) {
			expect(
				readTaskLedger(fixture.paths).get(id)?.state,
				`普通 talk 不得悄悄重激活他人工单：${JSON.stringify(readTaskLedger(fixture.paths).get(id))}`,
			).toBe("pending_review");
		}
		// The old implementation only accepted "the dispatcher itself is the sender of this talk", so when boss explicitly names a manager's order for revision, that order's ledger stayed pending_review,
		// while the fallback branch flipped another awaiting-review order in the list to active (delivering the body to the wrong order).
		const updated = await rt.updateTask("boss", managerTask.taskId, {
			goal: "修订后目标",
		});
		expect(
			updated.ok,
			`boss 必须能修订部长派出的单：${JSON.stringify(updated)}`,
		).toBeTruthy();
		const ledger = readTaskLedger(fixture.paths);
		expect(
			ledger.get(managerTask.taskId)?.state,
			`被点名的单必须重激活为 active：${JSON.stringify(ledger.get(managerTask.taskId))}`,
		).toBe("active");
		expect(
			ledger.get(managerTask.taskId)?.text.startsWith("修订后目标"),
			`goal 必须写到目标单上：${ledger.get(managerTask.taskId)?.text}`,
		).toBeTruthy();
		expect(
			ledger.get(managerTask2.taskId)?.state,
			`无关的待验收单不得被重激活：${JSON.stringify(ledger.get(managerTask2.taskId))}`,
		).toBe("pending_review");
		expect(
			ledger.get(managerTask2.taskId)?.text,
			`无关工单正文不得被改写：${ledger.get(managerTask2.taskId)?.text}`,
		).toBe("老周派给 w1 的第二单");
		expect(
			okResult(updated, "update_task 必须成功").reactivated,
			`重激活成功时回执必须写明：${JSON.stringify(updated)}`,
		).toBe(true);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/F1-账本正文边界：text 缺失/非字符串的记录在读取边界收口，currentTask/get_task 不抛错", async () => {
	const fixture = freshProject("ledger-bad-text");
	buildTeam(fixture);
	const base = {
		target: "boss",
		assigner: "boss",
		assignerLabel: "boss",
		state: "active",
		createdAt: 1,
		generation: 1,
	};
	const brokenId = "t-20261203120000-bad-text";
	const numericId = "t-20261203120000-numeric-text";
	// Persist an "externally corrupted" ledger directly: one row without text, one whose text is a number.
	writeFileSync(
		fixture.paths.tasks,
		JSON.stringify({
			version: 2,
			tasks: [
				{
					taskId: brokenId,
					...base,
					reportPath: reportFile(fixture.paths, brokenId),
				},
				{
					taskId: numericId,
					...base,
					text: 42,
					reportPath: reportFile(fixture.paths, numericId),
				},
			],
		}),
	);
	const rt = runtimeInternals(
		new StewardRuntime({ cwd: fixture.dir, deliverToBoss: () => {} }),
	);
	stubPool(rt);
	try {
		const ledger = readTaskLedger(fixture.paths);
		expect(
			ledger.get(brokenId)?.text,
			`缺失 text 必须在读取边界收口成空串：${JSON.stringify(ledger.get(brokenId)?.text)}`,
		).toBe("");
		expect(
			ledger.get(numericId)?.text,
			`非字符串 text 必须在读取边界转成字符串：${JSON.stringify(ledger.get(numericId)?.text)}`,
		).toBe("42");
		// Real entries: both are callers of `extractTaskGoal`, which the old implementation hit with a TypeError.
		expect(
			typeof rt.currentTask,
			`currentTask 不得抛错：${rt.currentTask}`,
		).toBe("string");
		const text = rt.getTaskText();
		expect(
			typeof text === "string" && text.includes(brokenId),
			`get_task 不得抛错：${text.slice(0, 200)}`,
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/I7-读盘暂失败后同 stat 的普通 reload 必须重试并恢复新账本", async (ctx) => {
	if (process.platform === "win32")
		ctx.skip("Windows 下 chmod 不产生可移植的读失败");
	if (process.getuid?.() === 0) ctx.skip("root 下撤读权限不产生 EACCES");
	const fixture = freshProject("ledger-reload-retry");
	const makeRecord = (taskId: string, text: string) => ({
		taskId,
		target: "boss",
		assigner: "boss",
		assignerLabel: "boss",
		text,
		state: "active",
		reportPath: reportFile(fixture.paths, taskId),
		createdAt: 1,
		generation: 1,
	});
	seedLedger(fixture.paths, [makeRecord("t-old", "旧账本")]);
	const store = new TaskStore(fixture.paths);
	store.reload();
	expect(
		store.records.has("t-old"),
		"前置：首次普通 reload 应读到旧账本",
	).toBeTruthy();

	// Swap in a new ledger on disk (new inode/mtime/size) but revoke read permission first: stat still succeeds, the read fails.
	seedLedger(fixture.paths, [makeRecord("t-new", "恢复后新账本")]);
	chmodSync(fixture.paths.tasks, 0o000);
	try {
		store.reload();
		expect(
			store.records.has("t-old") && !store.records.has("t-new"),
			`读盘失败必须保留已知内存态、不得清空：${JSON.stringify([...store.records.keys()])}`,
		).toBeTruthy();
	} finally {
		chmodSync(fixture.paths.tasks, 0o644);
	}
	// Restoring permission does not change statKey; a normal reload must retry instead of hitting the key left behind by the failure.
	store.reload();
	expect(
		store.records.has("t-new") && !store.records.has("t-old"),
		`同 stat 的普通 reload 必须重新读盘并看到新账本：${JSON.stringify([...store.records.keys()])}`,
	).toBeTruthy();
	store.reload();
	expect(
		store.records.has("t-new"),
		"紧接着的下一次普通 reload 不得丢内容",
	).toBeTruthy();
});
