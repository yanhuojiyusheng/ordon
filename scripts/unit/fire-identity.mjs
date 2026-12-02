import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	assert,
	check,
	ensureDirs,
	hireMembers,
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
