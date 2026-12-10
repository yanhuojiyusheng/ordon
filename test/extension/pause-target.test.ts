import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { freshProject } from "../helpers/fixture.ts";
import type { StewardPaths } from "../../src/project/paths.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { readHandover } from "../../src/workflow/handover.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTasks } from "../../src/workflow/task-journal.ts";

/**
 * The production class declares the pause snapshot and retry list as `private`; this reads them through a runtime view
 * instead of widening visibility for the test (src stays untouched).
 */
type RuntimeView = {
	hasPausedTask(name: string): boolean;
	pending: Map<string, unknown>;
	pausedTasks: { taskId: string; target: string }[];
	pausedTalkMembers: string[];
	retryMembers: Map<string, number>;
};

const view = (runtime: StewardRuntime): RuntimeView =>
	runtime as unknown as RuntimeView;

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Builds a real runtime but swaps the child-process channel for a recorder.
 *
 * `runTask` blocks by default until this task's pending identity is removed, which is the shape of a real turn cut short by
 * an abort: `pauseWork()` removes the pending identity first and aborts afterwards, so the turn never writes its own report
 * and the task can only be recovered from the pause snapshot.
 */
const makeRuntime = (
	tag: string,
	hires: Parameters<typeof hireMembers>[2],
	options: {
		runtime?: Record<string, unknown>;
		failInsert?: (name: string) => boolean;
	} = {},
) => {
	const { dir, paths, team } = freshProject(`paused-${tag}`);
	hireMembers(team, paths, hires);
	saveTeam(paths, team);

	const inserts: { name: string; text: string }[] = [];
	const warnings: string[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => {},
		onWarning: (message) => warnings.push(message),
		...options.runtime,
	});
	runtime.tracker.hydrate();
	runtime.pool.setMemberDir = async () => {};
	runtime.pool.releaseMemberDir = async () => {};
	runtime.pool.setContext = async () => {};
	runtime.pool.abort = async () => {};
	runtime.pool.say = async () => {};
	runtime.pool.insert = async (name, text) => {
		if (options.failInsert?.(name)) throw new Error(`insert ${name} 失败`);
		inserts.push({ name, text });
		return "";
	};
	runtime.pool.runTask = async (member) => {
		const before = view(runtime).pending.size;
		while (before > 0 && view(runtime).pending.size >= before) await tick(5);
		return { status: "done", text: `${member} 完工` };
	};
	return { dir, paths, team, runtime, inserts, warnings };
};

/** The fixture.ts afterEach reclaims directories and child processes; this only stops the runtime first. */
const dispose = (fixture: { runtime: StewardRuntime }) => {
	fixture.runtime.stop();
};

const writeJournal = (paths: StewardPaths, tasks: unknown[]) => {
	writeFileSync(paths.tasks, JSON.stringify({ version: 1, tasks }, null, "\t"));
};

// ---------------------------------------------------------------- F6: the pause predicate must take effect per target
it("F6：暂停判据要覆盖 talk-only、无 session 落盘任务与 retry-only 成员（他会话 journal 仍受保护）", async () => {
	// (1) talk-only: the paused member owns no task and is never found in the journal, so only the in-memory list can tell.
	{
		const f = makeRuntime("talk-only", [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
		]);
		try {
			f.runtime.tracker.begin("m1");
			await f.runtime.pauseWork();
			expect(
				readTasks(f.paths).length,
				`talk-only 场景不该有落盘任务，实际 ${readTasks(f.paths).length} 条`,
			).toBe(0);
			console.log(
				`  talk-only 暂停成员 hasPausedTask("m1") = ${view(f.runtime).hasPausedTask("m1")}（journal ${readTasks(f.paths).length} 条）`,
			);
			expect(
				view(f.runtime).hasPausedTask("m1"),
				"暂停的 talk-only 成员必须判为已暂停（旧口径只读 journal，必然漏判）",
			).toBe(true);
			expect(
				view(f.runtime).hasPausedTask("boss"),
				"没被暂停的 boss 不能被顺带判成已暂停",
			).toBe(false);
		} finally {
			dispose(f);
		}
	}

	// (2) A real task without sessionId: pausing removes it from pending and writes no journal entry — only the pause snapshot knows it.
	{
		const f = makeRuntime("no-session", [
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		]);
		try {
			const task = await f.runtime.talk("w1", "改文件 A");
			console.log(
				`  正常在途 hasPausedTask("w1") = ${view(f.runtime).hasPausedTask("w1")}（pending ${view(f.runtime).pending.size} 条）`,
			);
			expect(
				view(f.runtime).hasPausedTask("w1"),
				"在跑的任务是本进程在途，不该判成已暂停",
			).toBe(false);
			await f.runtime.pauseWork();
			expect(
				readTasks(f.paths).length,
				`无 sessionId 的任务不落 journal，实际 ${readTasks(f.paths).length} 条`,
			).toBe(0);
			console.log(
				`  无 sessionId 暂停任务 hasPausedTask("w1") = ${view(f.runtime).hasPausedTask("w1")}（journal ${readTasks(f.paths).length} 条，暂停快照 ${view(f.runtime).pausedTasks.length} 条）`,
			);
			expect(
				view(f.runtime).hasPausedTask("w1"),
				"无 sessionId 的暂停任务只存在于内存快照里，必须判为已暂停（否则投递会直接插进被暂停的成员）",
			).toBe(true);
			expect(
				view(f.runtime).hasPausedTask(task.target) &&
					view(f.runtime).pausedTasks.some((t) => t.taskId === task.taskId),
				"暂停快照里应留着这条任务",
			).toBeTruthy();
		} finally {
			dispose(f);
		}
	}

	// (3) retry-only: a member whose recovery failed keeps only the in-memory retry record, absent from both the journal and the pause snapshot (resume already cleared it).
	{
		const f = makeRuntime(
			"retry-only",
			[{ name: "w2", codename: "阿二", role: "worker", department: "core" }],
			{ failInsert: (name) => name === "w2" },
		);
		try {
			f.runtime.tracker.begin("w2");
			await f.runtime.pauseWork();
			const resumed = await f.runtime.resumeWork();
			expect(resumed.ok, `恢复应成功：${resumed.message}`).toBe(true);
			expect(
				view(f.runtime).retryMembers.has("w2"),
				"唤醒失败的成员必须留下待重试记录",
			).toBe(true);
			expect(
				f.warnings.some((message) => message.includes("Restoring member w2 failed")),
				`应有唤醒失败告警：${f.warnings.join(" | ")}`,
			).toBeTruthy();
			console.log(
				`  retry-only 成员 hasPausedTask("w2") = ${view(f.runtime).hasPausedTask("w2")}（retry ${JSON.stringify([...view(f.runtime).retryMembers])}）`,
			);
			expect(
				view(f.runtime).hasPausedTask("w2"),
				"只有 retry 记录的成员仍是被暂停的，必须挡住投递",
			).toBe(true);
			expect(
				view(f.runtime).pausedTasks.length === 0 &&
					readTasks(f.paths).length === 0,
				"retry 场景下暂停快照与 journal 都是空的，只能靠 retry 记录命中",
			).toBeTruthy();
			// Stale-generation leftovers: a record whose generation does not match the new one is voided and must not block the new generation.
			view(f.runtime).retryMembers.set(
				"w2",
				(f.team.members.w2!.generation ?? 1) + 1,
			);
			console.log(
				`  换代后旧 retry 记录 hasPausedTask("w2") = ${view(f.runtime).hasPausedTask("w2")}（成员第 ${f.team.members.w2!.generation ?? 1} 代，记录写下 ${view(f.runtime).retryMembers.get("w2")} 代）`,
			);
			expect(
				view(f.runtime).hasPausedTask("w2"),
				"换代后旧 retry 记录不该再挡新代成员",
			).toBe(false);
		} finally {
			dispose(f);
		}
	}

	// (4) Disk fallback: a paused task from another session is not in this process's pending list and must still be protected (no session filter allowed).
	{
		const f = makeRuntime("foreign-journal", [
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		]);
		try {
			writeJournal(f.paths, [
				{
					sessionId: "other-session",
					taskId: "t-other-1",
					target: "w1",
					sender: "m1",
					generation: 1,
					acceptedAt: 1,
				},
			]);
			f.runtime.tracker.begin("m1");
			await f.runtime.pauseWork();
			expect(
				view(f.runtime).pausedTasks.length === 0 &&
					view(f.runtime).pausedTalkMembers.length === 0,
				"本进程没有暂停中的任务/成员，只能靠落盘兜底命中",
			).toBeTruthy();
			console.log(
				`  他会话落盘任务 hasPausedTask("w1") = ${view(f.runtime).hasPausedTask("w1")}（journal ${readTasks(f.paths).length} 条，sessionId=other-session）`,
			);
			expect(
				view(f.runtime).hasPausedTask("w1"),
				'他会话 sessionId="other-session" 的暂停任务必须判为已暂停（移除 session 过滤才是反向）',
			).toBe(true);
		} finally {
			dispose(f);
		}
	}
});

// ---------------------------------------------------------------- F6: the delivery gate really blocks and is then released
it("F6：被暂停的成员不收投递，恢复后同一个成员能正常收到回执", async () => {
	const f = makeRuntime("gate", [
		{ name: "m1", codename: "阿管", role: "manager", department: "core" },
		{ name: "w1", codename: "阿一", role: "worker", department: "core" },
	]);
	try {
		const { runtime, paths, inserts } = f;
		// The recipient is the paused manager: the only fallback is the handover ledger; there is no "forward to the acting manager" path.
		runtime.tracker.begin("m1");
		await runtime.pauseWork();
		expect(
			runtime.tracker.get("m1")?.state,
			`暂停后成员应为 interrupted，实际 ${runtime.tracker.get("m1")?.state}`,
		).toBe("interrupted");

		// A receipt during the pause must go to the handover ledger, never pool.insert that would wake the paused member.
		runtime.deliverReceipt("m1", "回执：暂停期间的进展", {
			from: "w1",
			department: "core",
		});
		// Handover delivery is a fire-and-forget promise chain, so microtasks must drain before asserting, or the code reads as "not delivered yet".
		await tick(50);
		console.log(
			`  暂停期间回执投递 insert = ${inserts.length} 次，交接簿 ${readHandover(paths, "core").length} 条`,
		);
		expect(
			inserts.length,
			`被暂停的成员不该收到投递，实际 insert ${inserts.length} 次：${JSON.stringify(inserts)}`,
		).toBe(0);
		expect(
			readHandover(paths, "core").length,
			`回执应积压在 core 交接簿，实际 ${readHandover(paths, "core").length} 条`,
		).toBe(1);

		const resumed = await runtime.resumeWork();
		expect(
			resumed.ok === true && resumed.resumedMembers.includes("m1"),
			`恢复应唤醒 m1：${JSON.stringify(resumed)}`,
		).toBeTruthy();
		expect(
			inserts.filter(
				(item) => item.name === "m1" && item.text.includes("Work resumed"),
			).length,
			`恢复唤醒应恰好 1 次，实际 ${JSON.stringify(inserts.map((item) => item.name))}`,
		).toBe(1);

		// Back to idle: the gate really opens and the same member receives the receipt directly.
		runtime.tracker.finish("m1", undefined, true);
		expect(view(runtime).hasPausedTask("m1"), "恢复后成员不再是被暂停的").toBe(
			false,
		);
		runtime.deliverReceipt("m1", "回执：恢复后的进展", {
			from: "w1",
			department: "core",
		});
		await tick(50);
		console.log(
			`  恢复后 insert 明细 = ${JSON.stringify(inserts.map((item) => `${item.name}:${(item.text.split("\n")[0] ?? "").slice(0, 18)}`))}`,
		);
		expect(
			inserts.some(
				(item) => item.name === "m1" && item.text.includes("恢复后的进展"),
			),
			`恢复后回执应直接投递到 m1，实际 ${JSON.stringify(inserts.map((item) => `${item.name}:${item.text.slice(0, 12)}`))}`,
		).toBeTruthy();
		expect(
			inserts.filter((item) => item.text.includes("暂停期间的进展")).length,
			`同一条积压回执不得重复投递，实际 ${inserts.filter((item) => item.text.includes("暂停期间的进展")).length} 次`,
		).toBeLessThanOrEqual(1);
	} finally {
		dispose(f);
	}
});

// ---------------------------------------------------------------- F9: a zero-task resume must replay the handover ledger too
it("F9：零任务续跑的 resume 收尾必须 replay 交接簿（暂停中的部长恢复 idle 后积压要送出且只送一次）", async () => {
	const f = makeRuntime("f9", [
		{ name: "m1", codename: "阿管", role: "manager", department: "core" },
		{ name: "w1", codename: "阿一", role: "worker", department: "core" },
	]);
	try {
		const { runtime, paths, inserts } = f;
		// The manager's only task is closed by boss during the pause, so the resume is a "zero-task continuation".
		const task = await runtime.talk("m1", "改文件 A");
		await runtime.pauseWork();
		expect(
			runtime.tracker.get("m1")?.state,
			`暂停后部长应为 interrupted，实际 ${runtime.tracker.get("m1")?.state}`,
		).toBe("interrupted");

		// One receipt lands in the handover ledger during the pause (the paused manager must not be woken by insert).
		runtime.deliverReceipt("m1", "回执：暂停期间的进展", {
			from: "w1",
			department: "core",
		});
		// Plan the queueHandover fire-and-forget delivery to fail and settle first, otherwise it sits in the microtask queue and
		// sneaks out once the task report settles the pause and the gate opens by itself, looking like F9's replay worked.
		await tick(50);
		expect(
			inserts.length,
			`暂停期间不该投递，实际 insert ${inserts.length} 次`,
		).toBe(0);
		expect(
			readHandover(paths, "core").length,
			`回执应积压在交接簿，实际 ${readHandover(paths, "core").length} 条`,
		).toBe(1);

		const finished = await runtime.finishTask("boss", task.taskId, {
			outcome: "done",
			summary: "暂停期间验收",
		});
		expect(finished.ok, `暂停期间应能结单：${finished.message}`).toBe(true);

		const resumed = await runtime.resumeWork();
		// The replay is fire-and-forget too (`void deliverHandover`), so assert only once it settles.
		await tick(50);
		expect(resumed.ok, `恢复应成功：${resumed.message}`).toBe(true);
		expect(
			resumed.resumedTasks,
			`暂停期工单已结单，本轮不应续跑任何任务，实际 ${resumed.resumedTasks}`,
		).toBe(0);
		expect(
			runtime.tracker.get("m1")?.state,
			`已无在途工作的部长应复位 idle，实际 ${runtime.tracker.get("m1")?.state}`,
		).toBe("idle");
		console.log(
			`  F9 恢复后：resumedTasks=${resumed.resumedTasks}，m1=${runtime.tracker.get("m1")?.state}，交接簿剩 ${readHandover(paths, "core").length} 条，insert ${JSON.stringify(inserts.map((item) => item.name))}`,
		);
		expect(
			readHandover(paths, "core").length,
			`恢复收尾应把交接簿 replay 出去，实际还剩 ${readHandover(paths, "core").length} 条`,
		).toBe(0);
		expect(
			inserts.length === 1 && inserts[0]?.name === "m1",
			`交接应恰好 insert 1 次到 m1，实际 ${JSON.stringify(inserts)}`,
		).toBeTruthy();
		expect(
			inserts[0]?.text.includes("暂停期间的进展"),
			`送出的是那条积压回执：${inserts[0]?.text}`,
		).toBeTruthy();

		// Delivered once only: a second resume returns early with an empty ledger and must not deliver again.
		const again = await runtime.resumeWork();
		await tick(30);
		expect(
			again.ok === true && again.message.includes("Nothing paused needs resuming"),
			`第二次恢复应早退，实际：${again.message}`,
		).toBeTruthy();
		expect(
			inserts.length,
			`第二次恢复不得重复投递，实际 insert ${inserts.length} 次`,
		).toBe(1);
	} finally {
		dispose(f);
	}
});

// ---------------------------------------------------------------- Closing a task while paused: the gate must follow the current pause ownership
it("暂停期结单后投递闸门必须按当前暂停归属挡住（不读 journal、不只看 interrupted）", async () => {
	// (1) Main defect: closing the only task via finish_task(done) during the pause immediately opens the journal/ledger view while the member stays interrupted.
	{
		const f = makeRuntime("closed-done", [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		]);
		try {
			const { runtime, paths, inserts } = f;
			const task = await runtime.talk("w1", "改文件 A");
			await runtime.pauseWork();
			expect(
				runtime.tracker.get("w1")?.state,
				`暂停后 w1 应为 interrupted，实际 ${runtime.tracker.get("w1")?.state}`,
			).toBe("interrupted");

			const finished = await runtime.finishTask("boss", task.taskId, {
				outcome: "done",
				summary: "暂停期间验收",
			});
			expect(finished.ok, `暂停期结单应成功：${finished.message}`).toBe(true);
			console.log(
				`  结单后 hasPausedTask("w1")=${view(runtime).hasPausedTask("w1")}（journal ${readTasks(paths).length} 条，暂停快照 ${view(runtime).pausedTasks.length} 条，state=${runtime.tracker.get("w1")?.state}）`,
			);
			// Defect premise: the journal/tasks.json view inevitably opens, so it cannot serve as the delivery gate.
			expect(
				view(runtime).hasPausedTask("w1"),
				"工单结单后 hasPausedTask 应转 false（这正是提前投递的入口）",
			).toBe(false);
			expect(
				runtime.tracker.get("w1")?.state,
				"成员此刻仍是 interrupted（文案还写着「已暂停（等待 resume 恢复）」）",
			).toBe("interrupted");

			inserts.length = 0;
			runtime.deliverReceipt("w1", "回执：暂停期结单后的进展", {
				from: "m1",
				department: "core",
			});
			await tick(50);
			const woke = inserts.filter((item) => item.name === "w1");
			console.log(
				`  结单后投递 insert=${JSON.stringify(inserts.map((item) => item.name))}（唤醒 w1 ${woke.length} 次）`,
			);
			expect(
				woke.length,
				`暂停中的成员不该被投递唤醒，实际 insert ${JSON.stringify(woke.map((item) => item.name))}`,
			).toBe(0);
			// The receipt must not be lost: it is handed to the department handover ledger and collected by the manager.
			expect(
				inserts.some((item) => item.text.includes("结单后的进展")),
				`回执必须转投部门部长而不是消失，实际 ${JSON.stringify(inserts.map((item) => `${item.name}:${item.text.slice(0, 14)}`))}，交接簿 ${readHandover(paths, "core").length} 条`,
			).toBeTruthy();

			// After the resume close-out (zero-task continuation) the member is idle again and never re-delivers the receipt already collected.
			const resumed = await runtime.resumeWork();
			await tick(50);
			expect(
				resumed.ok === true && resumed.resumedTasks === 0,
				`暂停期已结单，本轮不该续跑任务：${JSON.stringify(resumed)}`,
			).toBeTruthy();
			expect(
				runtime.tracker.get("w1")?.state,
				`已无在途工作的成员应复位 idle，实际 ${runtime.tracker.get("w1")?.state}`,
			).toBe("idle");
			expect(
				inserts.filter((item) => item.text.includes("结单后的进展")).length,
				`同一条回执不得重复投递，实际 ${inserts.filter((item) => item.text.includes("结单后的进展")).length} 次`,
			).toBe(1);
			expect(
				inserts.every((item) => item.name !== "w1"),
				`恢复后也不该因这条回执唤醒 w1，实际 ${JSON.stringify(inserts.map((item) => item.name))}`,
			).toBeTruthy();
		} finally {
			dispose(f);
		}
	}

	// (2) Cancellation close-out: the task is gone but the member is still in the pause snapshot, so it still blocks (a cancellation must not open the gate).
	{
		const f = makeRuntime("closed-cancel", [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		]);
		try {
			const { runtime, paths, inserts } = f;
			const task = await runtime.talk("w1", "改文件 B");
			await runtime.pauseWork();
			const finished = await runtime.finishTask("boss", task.taskId, {
				outcome: "cancelled",
				summary: "暂停期取消",
			});
			expect(finished.ok, `暂停期取消应成功：${finished.message}`).toBe(true);
			inserts.length = 0;
			runtime.deliverReceipt("w1", "回执：取消后的进展", {
				from: "m1",
				department: "core",
			});
			await tick(50);
			console.log(
				`  取消结单后 hasPausedTask("w1")=${view(runtime).hasPausedTask("w1")}，insert=${JSON.stringify(inserts.map((item) => item.name))}`,
			);
			expect(
				inserts.filter((item) => item.name === "w1").length,
				`暂停快照还在，成员不该被唤醒，实际 insert ${JSON.stringify(inserts.filter((item) => item.name === "w1").map((item) => item.name))}`,
			).toBe(0);
			expect(
				inserts.some((item) => item.text.includes("取消后的进展")),
				"回执必须转投部门部长而不是消失",
			).toBeTruthy();
			expect(
				readHandover(paths, "core").length,
				`交给部长后交接簿应清空，实际 ${readHandover(paths, "core").length} 条`,
			).toBe(0);
		} finally {
			dispose(f);
		}
	}

	// (5) Manager side (a: handover ledger without waking, b: resume delivers once): after the paused manager's task is closed, the handover replay must not wake it.
	{
		const f = makeRuntime("mgr-settled", [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		]);
		try {
			const { runtime, paths, inserts } = f;
			const task = await runtime.talk("m1", "改文件 C");
			await runtime.pauseWork();
			const finished = await runtime.finishTask("boss", task.taskId, {
				outcome: "done",
				summary: "暂停期间验收",
			});
			expect(finished.ok, `暂停期结单应成功：${finished.message}`).toBe(true);
			expect(
				view(runtime).hasPausedTask("m1"),
				"结单后 journal 口径必然放开（缺陷前提）",
			).toBe(false);
			expect(runtime.tracker.get("m1")?.state, "部长此刻仍是 interrupted").toBe(
				"interrupted",
			);

			inserts.length = 0;
			runtime.deliverReceipt("m1", "回执：部长侧结单后的进展", {
				from: "w1",
				department: "core",
			});
			await tick(50);
			const queued = readHandover(paths, "core");
			console.log(
				`  部长结单后 insert=${JSON.stringify(inserts.map((item) => item.name))}，交接簿 ${queued.length} 条`,
			);
			expect(
				inserts.filter((item) => item.name === "m1").length,
				`暂停中的部长不该被交接回放唤醒，实际 insert ${JSON.stringify(inserts.map((item) => item.name))}`,
			).toBe(0);
			expect(
				queued.length,
				`回执必须留在交接簿等恢复，实际 ${queued.length} 条`,
			).toBe(1);

			const resumed = await runtime.resumeWork();
			await tick(50);
			const delivered = inserts.filter((item) => item.name === "m1");
			console.log(
				`  恢复后 resumedTasks=${resumed.resumedTasks}，insert m1 ${delivered.length} 次（${JSON.stringify(delivered.map((item) => item.text.slice(0, 16)))}），交接簿 ${readHandover(paths, "core").length} 条`,
			);
			expect(
				delivered.length,
				`恢复后应补投恰好一次，实际 ${delivered.length} 次`,
			).toBe(1);
			expect(
				delivered[0]?.text.includes("部长侧结单后的进展"),
				`补投正文必须是原回执：${String(delivered[0]?.text ?? "").slice(0, 40)}`,
			).toBeTruthy();
			expect(
				readHandover(paths, "core").length,
				`投出后交接簿应清空，实际 ${readHandover(paths, "core").length} 条`,
			).toBe(0);
			// Idempotent: another resume must not deliver again.
			await runtime.resumeWork();
			await tick(50);
			expect(
				inserts.filter((item) => item.name === "m1").length,
				`重复恢复不得重复投递，实际 ${inserts.filter((item) => item.name === "m1").length} 次`,
			).toBe(1);
		} finally {
			dispose(f);
		}
	}

	// (6) The normal path must not be blocked (c): a member that is not paused still gets direct delivery and never enters the ledger.
	{
		const f = makeRuntime("live-direct", [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		]);
		try {
			const { runtime, paths, inserts } = f;
			inserts.length = 0;
			runtime.deliverReceipt("w1", "回执：未暂停直投", {
				from: "m1",
				department: "core",
			});
			await tick(50);
			console.log(
				`  未暂停直投 insert=${JSON.stringify(inserts.map((item) => item.name))}，交接簿 ${readHandover(paths, "core").length} 条`,
			);
			expect(
				inserts.some(
					(item) => item.name === "w1" && item.text.includes("未暂停直投"),
				),
				`未暂停成员必须直投，实际 ${JSON.stringify(inserts.map((item) => item.name))}`,
			).toBeTruthy();
			expect(
				readHandover(paths, "core").length,
				`直投不该进交接簿，实际 ${readHandover(paths, "core").length} 条`,
			).toBe(0);
		} finally {
			dispose(f);
		}
	}

	// (7) Stale records must not block a new generation (d): when the retry record names another generation, manager-side delivery still arrives.
	{
		const f = makeRuntime("mgr-new-gen", [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		]);
		try {
			const { runtime, team, paths, inserts } = f;
			const generation = team.members.m1!.generation ?? 1;
			runtime.tracker.markPaused("m1");
			// Same-generation record: it belongs to this pause, so it blocks (the receipt moves to the ledger).
			view(runtime).retryMembers.set("m1", generation);
			inserts.length = 0;
			runtime.deliverReceipt("m1", "回执：同代先挡一次", {
				from: "w1",
				department: "core",
			});
			await tick(50);
			expect(
				inserts.filter((item) => item.name === "m1").length,
				`同代记录必须挡住部长投递，实际 ${JSON.stringify(inserts.map((item) => item.name))}`,
			).toBe(0);
			// Stale record (member is generation N while the record names N+1): a leftover, so it does not block.
			view(runtime).retryMembers.set("m1", generation + 1);
			inserts.length = 0;
			runtime.deliverReceipt("m1", "回执：新代可回放", {
				from: "w1",
				department: "core",
			});
			await tick(50);
			console.log(
				`  新代部长投递 insert=${JSON.stringify(inserts.map((item) => item.name))}（成员第 ${generation} 代，记录写下 ${generation + 1} 代），交接簿 ${readHandover(paths, "core").length} 条`,
			);
			expect(
				inserts.some(
					(item) => item.name === "m1" && item.text.includes("新代可回放"),
				),
				`旧代记录不该挡住新代部长的投递，实际 ${JSON.stringify(inserts.map((item) => item.name))}`,
			).toBeTruthy();
		} finally {
			dispose(f);
		}
	}

	// (3) Unrelated historical interrupted state: never paused by this process (the C10 family), so it is not owned here and does not block.
	{
		const f = makeRuntime("stale-state", [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		]);
		try {
			const { runtime, inserts } = f;
			runtime.tracker.markPaused("w1");
			expect(
				view(runtime).pausedTasks.length === 0 &&
					view(runtime).pausedTalkMembers.length === 0 &&
					view(runtime).retryMembers.size === 0,
				"该成员不在任何暂停来源里",
			).toBeTruthy();
			inserts.length = 0;
			runtime.deliverReceipt("w1", "回执：与本次暂停无关", {
				from: "m1",
				department: "core",
			});
			await tick(50);
			console.log(
				`  无关 interrupted insert=${JSON.stringify(inserts.map((item) => item.name))}`,
			);
			expect(
				inserts.some(
					(item) => item.name === "w1" && item.text.includes("与本次暂停无关"),
				),
				`只有 interrupted 状态、没有暂停归属的成员不该被挡，实际 ${JSON.stringify(inserts.map((item) => item.name))}`,
			).toBeTruthy();
		} finally {
			dispose(f);
		}
	}

	// (4) Generation change does not block wrongly: a stale leftover (retry record naming another generation) must not block the new generation's delivery.
	{
		const f = makeRuntime("stale-record", [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		]);
		try {
			const { runtime, team, inserts } = f;
			const generation = team.members.w1!.generation ?? 1;
			runtime.tracker.markPaused("w1");
			// Same-generation record: it still belongs to this pause, so it blocks.
			view(runtime).retryMembers.set("w1", generation);
			inserts.length = 0;
			runtime.deliverReceipt("w1", "回执：同代仍挡", {
				from: "m1",
				department: "core",
			});
			await tick(50);
			console.log(
				`  同代 retry 记录 insert=${JSON.stringify(inserts.map((item) => item.name))}`,
			);
			expect(
				inserts.filter((item) => item.name === "w1").length,
				`同代暂停记录必须继续挡住投递，实际 insert ${JSON.stringify(inserts.filter((item) => item.name === "w1").map((item) => item.name))}`,
			).toBe(0);

			// Cross-generation record (member is generation N, record names N+1): a stale leftover, so it does not block.
			view(runtime).retryMembers.set("w1", generation + 1);
			inserts.length = 0;
			runtime.deliverReceipt("w1", "回执：新代可达", {
				from: "m1",
				department: "core",
			});
			await tick(50);
			console.log(
				`  异代 retry 记录 insert=${JSON.stringify(inserts.map((item) => item.name))}（成员第 ${generation} 代，记录写下 ${generation + 1} 代）`,
			);
			expect(
				inserts.some(
					(item) => item.name === "w1" && item.text.includes("新代可达"),
				),
				`旧代记录不该挡住新代成员的投递，实际 ${JSON.stringify(inserts.map((item) => item.name))}`,
			).toBeTruthy();
		} finally {
			dispose(f);
		}
	}
});
