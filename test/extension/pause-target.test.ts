import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { freshProject } from "../helpers/fixture.ts";
import type { StewardPaths } from "../../src/project/paths.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { readHandover } from "../../src/workflow/handover.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTasks } from "../../src/workflow/task-journal.ts";

/**
 * 生产类把暂停快照与待重试名单声明成 `private`；这里按运行时视图读，避免为准入测试放宽可见性（不改 src）。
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
 * 建一个真实运行时，但把子进程通道换成记录器。
 *
 * `runTask` 默认阻塞到「本任务的 pending 身份被摘掉」再收尾 —— 这是真实回合被 abort 打断的形状：
 * `pauseWork()` 先摘 pending 再 abort，回合不会自己写报告，任务只能靠暂停快照找回来。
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

/** 目录与子进程由 `test/helpers/fixture.ts` 的 afterEach 兜底回收，这里只先停 runtime。 */
const dispose = (fixture: { runtime: StewardRuntime }) => {
	fixture.runtime.stop();
};

const writeJournal = (paths: StewardPaths, tasks: unknown[]) => {
	writeFileSync(paths.tasks, JSON.stringify({ version: 1, tasks }, null, "\t"));
};

// ---------------------------------------------------------------- F6：暂停判据必须逐 target 生效
it("F6：暂停判据要覆盖 talk-only、无 session 落盘任务与 retry-only 成员（他会话 journal 仍受保护）", async () => {
	// ① talk-only：暂停的成员没有任何工单，journal 里永远查不到，只能看内存名单。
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

	// ② 无 sessionId 的正式任务：暂停时任务被从 pending 摘掉，也不写 journal —— 只有暂停快照知道它。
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

	// ③ retry-only：恢复失败的成员只剩内存里的待重试记录，缺席于 journal 与暂停快照（resume 已清空）。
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
			// 旧代残留：记录代次与新代不符就作废，不许挡住新代成员。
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

	// ④ 落盘兜底：他会话的暂停任务不在本进程 pending 里，仍要保留保护（不许加 session 过滤）。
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

// ---------------------------------------------------------------- F6：投递闸门真的挡住又被放开
it("F6：被暂停的成员不收投递，恢复后同一个成员能正常收到回执", async () => {
	const f = makeRuntime("gate", [
		{ name: "m1", codename: "阿管", role: "manager", department: "core" },
		{ name: "w1", codename: "阿一", role: "worker", department: "core" },
	]);
	try {
		const { runtime, paths, inserts } = f;
		// 收件人本人就是暂停中的部长：退路只有交接簿，不存在「转给现任部长」的兜底。
		runtime.tracker.begin("m1");
		await runtime.pauseWork();
		expect(
			runtime.tracker.get("m1")?.state,
			`暂停后成员应为 interrupted，实际 ${runtime.tracker.get("m1")?.state}`,
		).toBe("interrupted");

		// 暂停期间的回执：必须进交接簿，不能 pool.insert 唤醒被暂停的成员。
		runtime.deliverReceipt("m1", "回执：暂停期间的进展", {
			from: "w1",
			department: "core",
		});
		// 交接投递是 fire-and-forget 的 Promise 链，必须让微任务跑完再断言，否则会读到「还没来得及投递」。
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

		// 回到 idle：闸门真的放开，同一个成员能直接收到回执。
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

// ---------------------------------------------------------------- F9：零任务续跑也要 replay 交接簿
it("F9：零任务续跑的 resume 收尾必须 replay 交接簿（暂停中的部长恢复 idle 后积压要送出且只送一次）", async () => {
	const f = makeRuntime("f9", [
		{ name: "m1", codename: "阿管", role: "manager", department: "core" },
		{ name: "w1", codename: "阿一", role: "worker", department: "core" },
	]);
	try {
		const { runtime, paths, inserts } = f;
		// 部长手上唯一一条工单：暂停期间被 boss 结单，于是恢复时「零任务续跑」。
		const task = await runtime.talk("m1", "改文件 A");
		await runtime.pauseWork();
		expect(
			runtime.tracker.get("m1")?.state,
			`暂停后部长应为 interrupted，实际 ${runtime.tracker.get("m1")?.state}`,
		).toBe("interrupted");

		// 暂停期间一条回执进交接簿（被暂停的部长不该被 insert 唤醒）。
		runtime.deliverReceipt("m1", "回执：暂停期间的进展", {
			from: "w1",
			department: "core",
		});
		// 必须让 queueHandover 的 fire-and-forget 投递先失败落定，否则它会躺在微任务队列里、
		// 等结单后暂停任务被报告结算、闸门自己松开时偷偷送出去，看起来就像 F9 的 replay 生效了。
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
		// replay 同样是 fire-and-forget（`void deliverHandover`），等它落地再断言。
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

		// 只送一次：再次 resume 会早退，交接簿已空，不得重复投递。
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

// ---------------------------------------------------------------- 暂停期结单：闸门必须按「当前暂停归属」收口
it("暂停期结单后投递闸门必须按当前暂停归属挡住（不读 journal、不只看 interrupted）", async () => {
	// ① 主缺陷：暂停期把唯一工单 finish_task(done) 结单 —— journal/账本口径立刻放开，成员却仍是 interrupted。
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
			// 缺陷前提：journal/tasks.json 口径必然放开，不能拿它当投递闸门。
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
			// 回执不能丢：转交部门交接簿后由部长收下。
			expect(
				inserts.some((item) => item.text.includes("结单后的进展")),
				`回执必须转投部门部长而不是消失，实际 ${JSON.stringify(inserts.map((item) => `${item.name}:${item.text.slice(0, 14)}`))}，交接簿 ${readHandover(paths, "core").length} 条`,
			).toBeTruthy();

			// 恢复收尾（零任务续跑）后成员复位 idle，且不会再补投给已收下的那条回执。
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

	// ② 取消结单：工单没了，但成员仍在暂停快照里 ⇒ 仍挡（不得因为「已经取消」就放行）。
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

	// ⑤ 部长侧（a 交接入簿不唤醒 / b 恢复只投一次）：暂停中的部长被结单后，交接回放不得把它叫醒。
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
			// 幂等：再恢复一次不得重复投递。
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

	// ⑥ 正常路径不许被挡（c）：未暂停的成员照旧直投，不进交接簿。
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

	// ⑦ 旧代记录不得挡新代（d）：retry 记录写下的是别的代次时，部长侧投递照常可达。
	{
		const f = makeRuntime("mgr-new-gen", [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		]);
		try {
			const { runtime, team, paths, inserts } = f;
			const generation = team.members.m1!.generation ?? 1;
			runtime.tracker.markPaused("m1");
			// 同代记录：属于本次暂停 ⇒ 挡（回执转交接簿）。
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
			// 旧代记录（成员第 N 代、记录写下 N+1 代）：是残影 ⇒ 不挡。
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

	// ③ 无关的历史 interrupted：从没被本进程暂停过（C10 那一族），不在归属之内 ⇒ 不挡。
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

	// ④ 换代不误挡：旧代残留（retry 记录写的不是本代）不得挡住新代成员的投递。
	{
		const f = makeRuntime("stale-record", [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		]);
		try {
			const { runtime, team, inserts } = f;
			const generation = team.members.w1!.generation ?? 1;
			runtime.tracker.markPaused("w1");
			// 同代记录：仍属于这次暂停 ⇒ 挡。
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

			// 异代记录（成员第 N 代、记录写下 N+1 代）：是旧代残影 ⇒ 不挡。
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
