import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	assert,
	check,
	ensureDirs,
	hireMembers,
	load,
	loadTeam,
	runtimeModule,
	saveTeam,
	stewardPaths,
} from "./lib/context.mjs";

const { StewardRuntime } = runtimeModule;
const { readHandover } = await load("workflow/handover.js");
const { readTasks } = await load("workflow/task-journal.js");

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 建一个真实运行时，但把子进程通道换成记录器。
 *
 * `runTask` 默认阻塞到「本任务的 pending 身份被摘掉」再收尾 —— 这是真实回合被 abort 打断的形状：
 * `pauseWork()` 先摘 pending 再 abort，回合不会自己写报告，任务只能靠暂停快照找回来。
 */
const makeRuntime = (tag, hires, options = {}) => {
	const dir = mkdtempSync(join(tmpdir(), `steward-paused-${tag}-`));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, hires);
	saveTeam(paths, team);

	const inserts = [];
	const warnings = [];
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
		const before = runtime.pending.size;
		while (before > 0 && runtime.pending.size >= before) await tick(5);
		return { status: "done", text: `${member} 完工` };
	};
	return { dir, paths, team, runtime, inserts, warnings };
};

const dispose = (fixture) => {
	fixture.runtime.stop();
	rmSync(fixture.dir, { recursive: true, force: true });
};

const writeJournal = (paths, tasks) => {
	writeFileSync(paths.tasks, JSON.stringify({ version: 1, tasks }, null, "\t"));
};

// ---------------------------------------------------------------- F6：暂停判据必须逐 target 生效
await check("F6：暂停判据要覆盖 talk-only、无 session 落盘任务与 retry-only 成员（他会话 journal 仍受保护）", async () => {
	// ① talk-only：暂停的成员没有任何工单，journal 里永远查不到，只能看内存名单。
	{
		const f = makeRuntime("talk-only", [{ name: "m1", codename: "阿管", role: "manager", department: "core" }]);
		try {
			f.runtime.tracker.begin("m1");
			await f.runtime.pauseWork();
			assert(readTasks(f.paths).length === 0, `talk-only 场景不该有落盘任务，实际 ${readTasks(f.paths).length} 条`);
			console.log(`  talk-only 暂停成员 hasPausedTask("m1") = ${f.runtime.hasPausedTask("m1")}（journal ${readTasks(f.paths).length} 条）`);
			assert(f.runtime.hasPausedTask("m1") === true, "暂停的 talk-only 成员必须判为已暂停（旧口径只读 journal，必然漏判）");
			assert(f.runtime.hasPausedTask("boss") === false, "没被暂停的 boss 不能被顺带判成已暂停");
		} finally {
			dispose(f);
		}
	}

	// ② 无 sessionId 的正式任务：暂停时任务被从 pending 摘掉，也不写 journal —— 只有暂停快照知道它。
	{
		const f = makeRuntime("no-session", [{ name: "w1", codename: "阿一", role: "worker", department: "core" }]);
		try {
			const task = await f.runtime.talk("w1", "改文件 A");
			console.log(`  正常在途 hasPausedTask("w1") = ${f.runtime.hasPausedTask("w1")}（pending ${f.runtime.pending.size} 条）`);
			assert(f.runtime.hasPausedTask("w1") === false, "在跑的任务是本进程在途，不该判成已暂停");
			await f.runtime.pauseWork();
			assert(readTasks(f.paths).length === 0, `无 sessionId 的任务不落 journal，实际 ${readTasks(f.paths).length} 条`);
			console.log(`  无 sessionId 暂停任务 hasPausedTask("w1") = ${f.runtime.hasPausedTask("w1")}（journal ${readTasks(f.paths).length} 条，暂停快照 ${f.runtime.pausedTasks.length} 条）`);
			assert(
				f.runtime.hasPausedTask("w1") === true,
				"无 sessionId 的暂停任务只存在于内存快照里，必须判为已暂停（否则投递会直接插进被暂停的成员）",
			);
			assert(f.runtime.hasPausedTask(task.target) && f.runtime.pausedTasks.some((t) => t.taskId === task.taskId), "暂停快照里应留着这条任务");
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
			assert(resumed.ok === true, `恢复应成功：${resumed.message}`);
			assert(f.runtime.retryMembers.has("w2") === true, "唤醒失败的成员必须留下待重试记录");
			assert(f.warnings.some((message) => message.includes("恢复成员 w2 失败")), `应有唤醒失败告警：${f.warnings.join(" | ")}`);
			console.log(`  retry-only 成员 hasPausedTask("w2") = ${f.runtime.hasPausedTask("w2")}（retry ${JSON.stringify([...f.runtime.retryMembers])}）`);
			assert(f.runtime.hasPausedTask("w2") === true, "只有 retry 记录的成员仍是被暂停的，必须挡住投递");
			assert(f.runtime.pausedTasks.length === 0 && readTasks(f.paths).length === 0, "retry 场景下暂停快照与 journal 都是空的，只能靠 retry 记录命中");
			// 旧代残留：记录代次与新代不符就作废，不许挡住新代成员。
			f.runtime.retryMembers.set("w2", (f.team.members.w2.generation ?? 1) + 1);
			console.log(`  换代后旧 retry 记录 hasPausedTask("w2") = ${f.runtime.hasPausedTask("w2")}（成员第 ${f.team.members.w2.generation ?? 1} 代，记录写下 ${f.runtime.retryMembers.get("w2")} 代）`);
			assert(f.runtime.hasPausedTask("w2") === false, "换代后旧 retry 记录不该再挡新代成员");
		} finally {
			dispose(f);
		}
	}

	// ④ 落盘兜底：他会话的暂停任务不在本进程 pending 里，仍要保留保护（不许加 session 过滤）。
	{
		const f = makeRuntime("foreign-journal", [{ name: "w1", codename: "阿一", role: "worker", department: "core" }]);
		try {
			writeJournal(f.paths, [
				{ sessionId: "other-session", taskId: "t-other-1", target: "w1", sender: "m1", generation: 1, acceptedAt: 1 },
			]);
			f.runtime.tracker.begin("m1");
			await f.runtime.pauseWork();
			assert(f.runtime.pausedTasks.length === 0 && f.runtime.pausedTalkMembers.length === 0, "本进程没有暂停中的任务/成员，只能靠落盘兜底命中");
			console.log(`  他会话落盘任务 hasPausedTask("w1") = ${f.runtime.hasPausedTask("w1")}（journal ${readTasks(f.paths).length} 条，sessionId=other-session）`);
			assert(
				f.runtime.hasPausedTask("w1") === true,
				"他会话 sessionId=\"other-session\" 的暂停任务必须判为已暂停（移除 session 过滤才是反向）",
			);
		} finally {
			dispose(f);
		}
	}
});

// ---------------------------------------------------------------- F6：投递闸门真的挡住又被放开
await check("F6：被暂停的成员不收投递，恢复后同一个成员能正常收到回执", async () => {
	const f = makeRuntime("gate", [
		{ name: "m1", codename: "阿管", role: "manager", department: "core" },
		{ name: "w1", codename: "阿一", role: "worker", department: "core" },
	]);
	try {
		const { runtime, paths, inserts } = f;
		// 收件人本人就是暂停中的部长：退路只有交接簿，不存在「转给现任部长」的兜底。
		runtime.tracker.begin("m1");
		await runtime.pauseWork();
		assert(runtime.tracker.get("m1")?.state === "interrupted", `暂停后成员应为 interrupted，实际 ${runtime.tracker.get("m1")?.state}`);

		// 暂停期间的回执：必须进交接簿，不能 pool.insert 唤醒被暂停的成员。
		runtime.deliverReceipt("m1", "回执：暂停期间的进展", { from: "w1", department: "core" });
		// 交接投递是 fire-and-forget 的 Promise 链，必须让微任务跑完再断言，否则会读到「还没来得及投递」。
		await tick(50);
		console.log(`  暂停期间回执投递 insert = ${inserts.length} 次，交接簿 ${readHandover(paths, "core").length} 条`);
		assert(inserts.length === 0, `被暂停的成员不该收到投递，实际 insert ${inserts.length} 次：${JSON.stringify(inserts)}`);
		assert(readHandover(paths, "core").length === 1, `回执应积压在 core 交接簿，实际 ${readHandover(paths, "core").length} 条`);

		const resumed = await runtime.resumeWork();
		assert(resumed.ok === true && resumed.resumedMembers.includes("m1"), `恢复应唤醒 m1：${JSON.stringify(resumed)}`);
		assert(
			inserts.filter((item) => item.name === "m1" && item.text.includes("工作已恢复")).length === 1,
			`恢复唤醒应恰好 1 次，实际 ${JSON.stringify(inserts.map((item) => item.name))}`,
		);

		// 回到 idle：闸门真的放开，同一个成员能直接收到回执。
		runtime.tracker.finish("m1", undefined, true);
		assert(runtime.hasPausedTask("m1") === false, "恢复后成员不再是被暂停的");
		runtime.deliverReceipt("m1", "回执：恢复后的进展", { from: "w1", department: "core" });
		await tick(50);
		console.log(`  恢复后 insert 明细 = ${JSON.stringify(inserts.map((item) => `${item.name}:${item.text.split("\n")[0].slice(0, 18)}`))}`);
		assert(
			inserts.some((item) => item.name === "m1" && item.text.includes("恢复后的进展")),
			`恢复后回执应直接投递到 m1，实际 ${JSON.stringify(inserts.map((item) => `${item.name}:${item.text.slice(0, 12)}`))}`,
		);
		assert(
			inserts.filter((item) => item.text.includes("暂停期间的进展")).length <= 1,
			`同一条积压回执不得重复投递，实际 ${inserts.filter((item) => item.text.includes("暂停期间的进展")).length} 次`,
		);
	} finally {
		dispose(f);
	}
});

// ---------------------------------------------------------------- F9：零任务续跑也要 replay 交接簿
await check("F9：零任务续跑的 resume 收尾必须 replay 交接簿（暂停中的部长恢复 idle 后积压要送出且只送一次）", async () => {
	const f = makeRuntime("f9", [
		{ name: "m1", codename: "阿管", role: "manager", department: "core" },
		{ name: "w1", codename: "阿一", role: "worker", department: "core" },
	]);
	try {
		const { runtime, paths, inserts } = f;
		// 部长手上唯一一条工单：暂停期间被 boss 结单，于是恢复时「零任务续跑」。
		const task = await runtime.talk("m1", "改文件 A");
		await runtime.pauseWork();
		assert(runtime.tracker.get("m1")?.state === "interrupted", `暂停后部长应为 interrupted，实际 ${runtime.tracker.get("m1")?.state}`);

		// 暂停期间一条回执进交接簿（被暂停的部长不该被 insert 唤醒）。
		runtime.deliverReceipt("m1", "回执：暂停期间的进展", { from: "w1", department: "core" });
		// 必须让 queueHandover 的 fire-and-forget 投递先失败落定，否则它会躺在微任务队列里、
		// 等结单后暂停任务被报告结算、闸门自己松开时偷偷送出去，看起来就像 F9 的 replay 生效了。
		await tick(50);
		assert(inserts.length === 0, `暂停期间不该投递，实际 insert ${inserts.length} 次`);
		assert(readHandover(paths, "core").length === 1, `回执应积压在交接簿，实际 ${readHandover(paths, "core").length} 条`);

		const finished = await runtime.finishTask("boss", task.taskId, { outcome: "done", summary: "暂停期间验收" });
		assert(finished.ok === true, `暂停期间应能结单：${finished.message}`);

		const resumed = await runtime.resumeWork();
		// replay 同样是 fire-and-forget（`void deliverHandover`），等它落地再断言。
		await tick(50);
		assert(resumed.ok === true, `恢复应成功：${resumed.message}`);
		assert(resumed.resumedTasks === 0, `暂停期工单已结单，本轮不应续跑任何任务，实际 ${resumed.resumedTasks}`);
		assert(runtime.tracker.get("m1")?.state === "idle", `已无在途工作的部长应复位 idle，实际 ${runtime.tracker.get("m1")?.state}`);
		console.log(`  F9 恢复后：resumedTasks=${resumed.resumedTasks}，m1=${runtime.tracker.get("m1")?.state}，交接簿剩 ${readHandover(paths, "core").length} 条，insert ${JSON.stringify(inserts.map((item) => item.name))}`);
		assert(readHandover(paths, "core").length === 0, `恢复收尾应把交接簿 replay 出去，实际还剩 ${readHandover(paths, "core").length} 条`);
		assert(inserts.length === 1 && inserts[0]?.name === "m1", `交接应恰好 insert 1 次到 m1，实际 ${JSON.stringify(inserts)}`);
		assert(inserts[0]?.text.includes("暂停期间的进展"), `送出的是那条积压回执：${inserts[0]?.text}`);

		// 只送一次：再次 resume 会早退，交接簿已空，不得重复投递。
		const again = await runtime.resumeWork();
		await tick(30);
		assert(again.ok === true && again.message.includes("没有已暂停的工作"), `第二次恢复应早退，实际：${again.message}`);
		assert(inserts.length === 1, `第二次恢复不得重复投递，实际 insert ${inserts.length} 次`);
	} finally {
		dispose(f);
	}
});
