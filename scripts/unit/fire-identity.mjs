import { mkdtempSync, rmSync } from "node:fs";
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
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 建一个真实运行时，但把子进程通道换成记录器（与 `pause-target.mjs` 同一套夹具形状）。
 *
 * 暂停态只活在内存里（`pausedTasks`/`pausedTalkMembers`/`retryMembers`），所以「暂停条目被谁摘掉」
 * 只能靠随后的 `resumeWork()` 唤醒了谁来判：`prunePausedMembers` 是纯内存操作，摘错了不会报错，
 * 只会让一个**还在册、仍在暂停**的成员此后永远唤不起来（`interrupted` 卡死）。β 落盘后同一份判据
 * 会升级成盘级错删，所以在身份传递这一处就把它钉死。
 */
const makeRuntime = (tag, hires) => {
	const dir = mkdtempSync(join(tmpdir(), `steward-fireid-${tag}-`));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, hires);
	saveTeam(paths, team);

	const inserts = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onWarning: () => {} });
	runtime.tracker.hydrate();
	runtime.pool.setMemberDir = async () => {};
	runtime.pool.releaseMemberDir = async () => {};
	runtime.pool.setContext = async () => {};
	runtime.pool.abort = async () => {};
	runtime.pool.say = async () => {};
	runtime.pool.insert = async (name, text) => {
		inserts.push({ name, text });
		return "";
	};
	runtime.pool.runTask = async (member) => {
		const before = runtime.pending.size;
		while (before > 0 && runtime.pending.size >= before) await tick(5);
		return { status: "done", text: `${member} 完工` };
	};
	return { dir, paths, runtime, inserts };
};

const dispose = (fixture) => {
	fixture.runtime.stop();
	rmSync(fixture.dir, { recursive: true, force: true });
};

const sorted = (list) => [...list].sort().join(",");

// ---------------------------------------------------------- ① 代号改派窗口
await check("FIRE 身份①：暂停后把代号改派给别人再 fire，摘的必须是真正被摘出花名册的那一位", async () => {
	const f = makeRuntime("swap", [
		{ name: "m1", codename: "阿管", role: "manager", department: "core" },
		{ name: "w1", codename: "阿岩", role: "worker", department: "core" },
		{ name: "w2", codename: "阿贰", role: "worker", department: "core" },
	]);
	try {
		// 两个 talk-only 成员一起暂停：w1 是「阿岩」的原主，w2 是改派后的新主。
		f.runtime.tracker.begin("w1");
		f.runtime.tracker.begin("w2");
		const paused = await f.runtime.pauseWork("代号改派窗口");
		assert(f.runtime.isPaused, `应当进入暂停态：${paused.message}`);

		// 并发改派：直接写盘（走命令层会先自己 reload，把「内存旧、盘上新」这个窗口抹平）。
		const disk = loadTeam(f.paths);
		disk.members.w1.codename = "阿岩一";
		disk.members.w2.codename = "阿岩";
		saveTeam(f.paths, disk);

		const out = await f.runtime.fire(["阿岩"]);
		assert(out.ok, `fire 应成功：${out.message}`);
		const left = f.runtime.members();
		assert(!left.includes("w2"), `真正被摘出花名册的应是改派后的「阿岩」= w2，实际仍在册：${left.join(",")}`);
		assert(left.includes("w1"), `w1 只是原名带「阿岩」，不该被摘：${left.join(",")}`);

		const res = await f.runtime.resumeWork();
		assert(
			res.resumedMembers.includes("w1"),
			`摘的是 w2 的条目而 w1 仍被暂停：w1 仍在册且仍在暂停名单里，却被一起摘掉了暂停条目，resumeWork 再也唤不起他（resumedMembers=${res.resumedMembers.join(",")}，message=${res.message}）`,
		);
		assert(!res.resumedMembers.includes("w2"), "w2 已被摘出花名册，不该出现在恢复名单里");
		assert(f.inserts.some((item) => item.name === "w1"), "w1 被唤醒时要真的收到注入消息");
	} finally {
		dispose(f);
	}
});

// ---------------------------------------------------------- ② 同名重招
await check("FIRE 身份②：同名重招拿到新代次后，旧代的暂停条目摘干净、新代不被误摘", async () => {
	const f = makeRuntime("rehire", [
		{ name: "m1", codename: "阿管", role: "manager", department: "core" },
		{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		{ name: "w3", codename: "阿三", role: "worker", department: "core" },
	]);
	try {
		// 旧代：暂停后被 fire ⇒ 它那几条暂停记录必须一条不剩。
		f.runtime.tracker.begin("w1");
		await f.runtime.pauseWork("旧代暂停");
		const first = await f.runtime.fire(["w1"]);
		assert(first.ok, `fire 旧代应成功：${first.message}`);
		assert(!f.runtime.members().includes("w1"), `旧代应已暂离：${f.runtime.members().join(",")}`);
		assert(
			f.runtime.hasPausedTasks() === false,
			"旧代被摘出花名册后不该再留暂停条目（否则每次启动都会拿一条谁也对不上的快照去唤醒）",
		);

		// 归档里「任务」一行截到 400 字，且不得切出半个 emoji（裸 slice 会留孤立代理对）：R-23。
		const { renderArchive } = await load("workflow/suspend.js");
		const archiveMd = renderArchive({
			version: 1,
			name: "w1",
			codename: "阿一",
			role: "worker",
			department: "core",
			reason: "fire",
			firedAt: Date.now(),
			deadline: Date.now() + 60_000,
			sessionFile: "sessions/w1.jsonl",
			tasks: [{ text: `${"z".repeat(399)}😀尾巴`, status: "running" }],
			reports: [],
			summary: "",
		});
		const taskLine = archiveMd.split("\n").find((line) => line.startsWith("- 任务：")) ?? "";
		const taskText = taskLine.slice("- 任务：".length);
		assert(taskText.isWellFormed(), `归档任务行不得切出孤立代理对：${JSON.stringify(taskLine)}`);
		assert(taskText.length <= 400, `归档任务行预算不变：${taskText.length}`);

		// 同名重招：`retired` 把代次推到 2。
		const disk = loadTeam(f.paths);
		hireMembers(disk, f.paths, [{ name: "w1", codename: "阿一", role: "worker", department: "core" }]);
		saveTeam(f.paths, disk);
		const reborn = loadTeam(f.paths).members.w1;
		assert(reborn?.generation === 2, `同名重招应拿第 2 代，实际 ${JSON.stringify(reborn?.generation)}`);
		f.runtime.reload();
		// 先复位暂停态：旧代条目已被摘空，这里应当一条也唤不起来。
		const stale = await f.runtime.resumeWork();
		assert(
			stale.resumedMembers.length === 0,
			`旧代被 fire 后不该还有可唤的暂停条目，实际 ${stale.resumedMembers.join(",")}（${stale.message}）`,
		);

		// 新代再暂停一次：这次摘别人时不能把它牵连进去。
		f.runtime.tracker.begin("w1");
		await f.runtime.pauseWork("新代暂停");
		const other = await f.runtime.fire(["w3"]);
		assert(other.ok, `fire 无关成员应成功：${other.message}`);

		const res = await f.runtime.resumeWork();
		assert(
			res.resumedMembers.includes("w1"),
			`同名重招后的新代被误摘了暂停条目：它还在册（generation=${reborn.generation}）、刚暂停过，却没被唤醒（resumedMembers=${res.resumedMembers.join(",")}）`,
		);
	} finally {
		dispose(f);
	}
});

// ---------------------------------------------------------- ③ 不误伤负对照
await check("FIRE 身份③：正常 fire 只摘自己那一位，其他暂停成员一条不落", async () => {
	const f = makeRuntime("control", [
		{ name: "m1", codename: "阿管", role: "manager", department: "core" },
		{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		{ name: "w2", codename: "阿二", role: "worker", department: "core" },
		{ name: "w3", codename: "阿三", role: "worker", department: "core" },
	]);
	try {
		for (const name of ["w1", "w2", "w3"]) f.runtime.tracker.begin(name);
		await f.runtime.pauseWork("全员暂停");
		const out = await f.runtime.fire(["w1"]);
		assert(out.ok, `fire 应成功：${out.message}`);

		const res = await f.runtime.resumeWork();
		assert(
			sorted(res.resumedMembers) === "w2,w3",
			`只该摘 w1 的条目：w2/w3 是无关的暂停成员，必须原样留着（实际唤醒 ${sorted(res.resumedMembers) || "无人"}）`,
		);
		assert(!res.resumedMembers.includes("w1"), "w1 已被 fire，不该出现在恢复名单里");
	} finally {
		dispose(f);
	}
});

// ---------------------------------------------------------- ④ 部门解散
await check("FIRE 身份④：部门解散也要摘净暂停条目（三源全清），同名重招不被旧快照影响", async () => {
	const f = makeRuntime("suspend", [
		{ name: "m1", codename: "阿管", role: "manager", department: "core" },
		{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		{ name: "w2", codename: "阿二", role: "worker", department: "core" },
	]);
	try {
		// w1 带一条在途工单（进 `pausedTasks`），w2 是 talk-only（进 `pausedTalkMembers`）。
		let aborted = false;
		f.runtime.pool.runTask = async (_member, _text, _timeout, signal) => {
			await new Promise((resolve) => {
				if (signal?.aborted) return resolve("aborted");
				signal?.addEventListener("abort", () => resolve("aborted"), { once: true });
			});
			aborted = true;
			return { status: "failed", error: "cancelled" };
		};
		const task = await f.runtime.createTask("w1", "改 hooks 防抖（部门解散前）");
		const entered = Date.now();
		while (!f.runtime.pending.has(task.taskId) && Date.now() - entered < 2_000) await tick(10);
		assert(f.runtime.pending.has(task.taskId), "暂停前这条工单应在 pending 里");
		f.runtime.tracker.begin("w2");
		await tick(10);
		const paused = await f.runtime.pauseWork("部门解散前");
		assert(paused.ok, `暂停应成功：${paused.message}`);
		assert(aborted, "暂停应收掉在跑的回合");
		assert(f.runtime.pausedTasks.some((entry) => entry.target === "w1"), `w1 的工单应进暂停快照：${JSON.stringify(f.runtime.pausedTasks)}`);
		assert(f.runtime.pausedTalkMembers.includes("w2"), `w2 应进 talk-only 暂停名单：${JSON.stringify(f.runtime.pausedTalkMembers)}`);
		assert(f.runtime.hasPausedTasks() === true, "暂停后应当有「待恢复的工作」");
		assert(f.runtime.pausedTarget("w1") === true, "暂停后 w1 必须被判为暂停身份");

		// 解散整个部门：成员整批摘出花名册，暂停条目必须跟着走。
		const dissolved = await f.runtime.suspendDepartment("core");
		assert(dissolved.ok, `解散部门应成功：${dissolved.message}`);
		assert(f.runtime.members().length === 0, `core 成员应全部暂离：${f.runtime.members().join(",")}`);
		assert(
			f.runtime.hasPausedTasks() === false,
			`部门解散后 hasPausedTasks 必须为 false（否则面板永远挂着「有暂停的工作待恢复」）：${JSON.stringify({
				pausedTasks: f.runtime.pausedTasks,
				talk: f.runtime.pausedTalkMembers,
				retry: [...f.runtime.retryMembers],
			})}`,
		);
		assert(
			f.runtime.pausedTasks.length === 0,
			`部门解散后 pausedTasks 必须摘净（否则 resume 会一直等一个已经不在册的人）：${JSON.stringify(f.runtime.pausedTasks)}`,
		);
		assert(
			f.runtime.pausedTalkMembers.length === 0,
			`部门解散后 pausedTalkMembers 必须摘净：${JSON.stringify(f.runtime.pausedTalkMembers)}`,
		);
		assert(f.runtime.retryMembers.size === 0, `部门解散后 retryMembers 必须摘净：${JSON.stringify([...f.runtime.retryMembers])}`);
		assert(f.runtime.pausedTarget("w1") === false, "部门解散后原成员不该再被判为暂停身份");

		// 同名重招（第 2 代）：旧快照已摘净，新代不该被任何残留牵连。
		const disk = loadTeam(f.paths);
		hireMembers(disk, f.paths, [{ name: "w1", codename: "阿一", role: "worker", department: "ops" }]);
		saveTeam(f.paths, disk);
		const reborn = loadTeam(f.paths).members.w1;
		assert(reborn?.generation === 2, `同名重招应拿第 2 代，实际 ${JSON.stringify(reborn?.generation)}`);
		f.runtime.reload();
		assert(f.runtime.pausedTarget("w1") === false, "同名重招的新代不该继承旧代的暂停身份");
		assert(f.runtime.hasPausedTasks() === false, "同名重招后仍不该有「待恢复的工作」（旧代条目已被摘净）");
	} finally {
		dispose(f);
	}
});

await check("解雇保护：成员名下仍有非己方（如 boss）派出的未结工单时，部长不得解雇并列出冲突 taskId", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-fire-protect-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "林舟", role: "manager", department: "repair" },
		{ name: "w1", codename: "阿岩", role: "worker", department: "repair" },
	]);
	saveTeam(paths, team);

	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	let releaseBossTask;
	const bossTaskStarted = new Promise((resolve) => {
		runtime.pool.runTask = async (_name, _prompt, _timeout, signal) => {
			resolve();
			await new Promise((r) => {
				releaseBossTask = r;
				signal?.addEventListener("abort", r, { once: true });
			});
			return { status: "done", text: "boss 单交卷" };
		};
	});
	runtime.pool.abort = async () => {};
	runtime.pool.insert = async () => "";
	runtime.pool.say = async () => {};
	runtime.pool.setContext = async () => {};
	try {
		// 1) Boss 派给阿岩一张在途工单（active）：林舟解雇阿岩必须被拒并列出该 taskId，阿岩与工单均保持完好。
		const bossTask = await runtime.createTask("w1", "修复核心缓存", "boss");
		await bossTaskStarted;
		const blockedActive = await runtime.fire(["w1"], "m1");
		assert(
			!blockedActive.ok && blockedActive.message.includes(bossTask.taskId) && blockedActive.message.includes("boss"),
			`active 状态下的 boss 工单必须拦截部长解雇并点名 taskId：${JSON.stringify(blockedActive)}`,
		);
		assert(Boolean(loadTeam(paths).members.w1), "解雇被拒后成员仍应在花名册内");
		assert(runtime.assignedTasksOf("w1").some((t) => t.taskId === bossTask.taskId), "解雇被拒后 boss 工单不得被摘除");

		// 2) 工单交卷进入 pending_review（尚未由 boss 结单）：林舟解雇阿岩仍须被拒，防止产生孤儿单。
		releaseBossTask?.();
		await runtime.taskPromises.get(bossTask.taskId);
		assert(
			runtime.assignedTasksOf("w1").find((t) => t.taskId === bossTask.taskId)?.state === "pending_review",
			"前置：工单应进入 pending_review",
		);
		const blockedReview = await runtime.fire(["w1"], "m1");
		assert(
			!blockedReview.ok && blockedReview.message.includes(bossTask.taskId) && blockedReview.message.includes("pending_review"),
			`pending_review 状态下的 boss 工单也必须拦截部长解雇：${JSON.stringify(blockedReview)}`,
		);
		assert(Boolean(loadTeam(paths).members.w1), "pending_review 被拒后成员仍应在花名册内");

		// 3) Boss 结清该单后，林舟即可正常解雇阿岩。
		const closed = await runtime.finishTask("boss", bossTask.taskId, { outcome: "done" });
		assert(closed.ok, `boss 结单应成功：${JSON.stringify(closed)}`);
		const allowed = await runtime.fire(["w1"], "m1");
		assert(allowed.ok && !loadTeam(paths).members.w1, `结清非己方工单后部长应可正常解雇：${JSON.stringify(allowed)}`);
	} finally {
		releaseBossTask?.();
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("FIRE 绑定：fire 部长腾空部门后，本部门下属与直属子部长立即重绑到 boss", async () => {
	const f = makeRuntime("vacated-binding", [
		{ name: "m1", codename: "阿管", role: "manager", department: "core" },
		{ name: "w1", codename: "阿岩", role: "worker", department: "core" },
		{ name: "c1", codename: "阿子", role: "worker", department: "core" },
	]);
	try {
		const mk = await f.runtime.createDepartment("sub", "c1", { parent: "core" });
		assert(mk.ok, `建直属子部门应成功：${mk.message}`);

		const boundUps = [];
		const originalBindRole = f.runtime.pool.bindRole.bind(f.runtime.pool);
		f.runtime.pool.bindRole = (name, role, prompt, identity) => {
			boundUps.push({ name, up: identity?.up });
			originalBindRole(name, role, prompt, identity);
		};
		f.runtime.pool.rebindRole = async () => {};

		const out = await f.runtime.fire(["m1"]);
		assert(out.ok, `fire 部长应成功：${out.message}`);
		assert(!f.runtime.members().includes("m1"), "部长应已被摘出花名册");
		for (const name of ["w1", "c1"]) {
			const binding = boundUps.filter((entry) => entry.name === name).at(-1);
			assert(binding?.up === "boss", `${name} 的上级绑定应刷新为 boss，实际 ${JSON.stringify(binding)}`);
		}
	} finally {
		dispose(f);
	}
});
