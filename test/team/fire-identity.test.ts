import { expect, it } from "vitest";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";
import type { Team } from "../../src/team/types.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { TaskOutcome } from "../../src/rack/host.ts";
import { renderArchive } from "../../src/workflow/suspend.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";

/**
 * Migration-period "loosely structured type" replacing JS dynamic access: consolidated here only, with no explicit any (biome forbids it).
 */
function dev<T>(value: unknown): T {
	return value as unknown as T;
}

/** The production class declares the pause snapshot and retry list as `private`; this reads them through a runtime view without changing src visibility. */
type RuntimeView = {
	pending: Map<string, { taskId: string }>;
	taskPromises: Map<string, Promise<void>>;
	pausedTasks: { taskId: string; target: string }[];
	pausedTalkMembers: string[];
	retryMembers: Map<string, number>;
};

const view = (runtime: StewardRuntime): RuntimeView => runtime as unknown as RuntimeView;

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

/** `String.prototype.isWellFormed` is ES2024 and this repo's lib does not include it; detect lone surrogate pairs per the spec semantics. */
function wellFormed(text: string): boolean {
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = text.charCodeAt(i + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
			i += 1;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return false;
		}
	}
	return true;
}

const sorted = (list: readonly string[]): string => [...list].sort().join(",");

const last = <T,>(list: T[]): T => dev<T>(list.at(-1));

/** Under `noUncheckedIndexedAccess` a roster index may be undefined; the test needs "this person is definitely on the roster". */
function memberOf(team: Team, name: string): Team["members"][string] {
	const found = team.members[name];
	if (!found) throw new Error(`花名册里没有「${name}」：${Object.keys(team.members).join(",")}`);
	return found;
}

/**
 * Build a real runtime but swap the child-process channel for a recorder (same fixture shape as `pause-target`).
 *
 * Pause state lives only in memory (`pausedTasks`/`pausedTalkMembers`/`retryMembers`), so "who removed the paused entry"
 * can only be judged by whom the following `resumeWork()` wakes: `prunePausedMembers` is a pure in-memory operation, a wrong
 * removal raises no error, it just leaves a member that is **still on the roster and still paused** impossible to wake
 * (`interrupted` stuck forever). Once persisted the same criterion escalates into disk-level wrongful deletion, so it is
 * pinned down here at the identity handover.
 */
const makeRuntime = (tag: string, hires: Parameters<typeof hireMembers>[2]) => {
	const { dir, paths, team } = freshProject(`fireid-${tag}`);
	hireMembers(team, paths, hires);
	saveTeam(paths, team);

	const inserts: { name: string; text: string }[] = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onWarning: () => {} });
	trackRuntime(runtime);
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
		const before = view(runtime).pending.size;
		while (before > 0 && view(runtime).pending.size >= before) await tick(5);
		return { status: "done", text: `${member} 完工` };
	};
	return { dir, paths, runtime, inserts };
};

// ---------------------------------------------------------- (1) codename reassignment window
it("FIRE 身份①：暂停后把代号改派给别人再 fire，摘的必须是真正被摘出花名册的那一位", async () => {
	const f = makeRuntime("swap", [
		{ name: "m1", codename: "阿管", role: "manager", department: "core" },
		{ name: "w1", codename: "阿岩", role: "worker", department: "core" },
		{ name: "w2", codename: "阿贰", role: "worker", department: "core" },
	]);
// Pause two talk-only members together: w1 is the original holder of "Ayan", w2 the new holder after the swap.
	f.runtime.tracker.begin("w1");
	f.runtime.tracker.begin("w2");
	const paused = await f.runtime.pauseWork("代号改派窗口");
	expect(f.runtime.isPaused, `应当进入暂停态：${paused.message}`).toBeTruthy();

// Concurrent reassignment: write to disk directly (going through the command layer would reload first and flatten the "old in memory, new on disk" window).
	const disk = loadTeam(f.paths);
	memberOf(disk, "w1").codename = "阿岩一";
	memberOf(disk, "w2").codename = "阿岩";
	saveTeam(f.paths, disk);

	const out = await f.runtime.fire(["阿岩"]);
	expect(out.ok, `fire 应成功：${out.message}`).toBeTruthy();
	const left = f.runtime.members();
	expect(!left.includes("w2"), `真正被摘出花名册的应是改派后的「阿岩」= w2，实际仍在册：${left.join(",")}`).toBeTruthy();
	expect(left.includes("w1"), `w1 只是原名带「阿岩」，不该被摘：${left.join(",")}`).toBeTruthy();

	const res = await f.runtime.resumeWork();
	expect(
		res.resumedMembers.includes("w1"),
		`摘的是 w2 的条目而 w1 仍被暂停：w1 仍在册且仍在暂停名单里，却被一起摘掉了暂停条目，resumeWork 再也唤不起他（resumedMembers=${res.resumedMembers.join(",")}，message=${res.message}）`,
	).toBeTruthy();
	expect(!res.resumedMembers.includes("w2"), "w2 已被摘出花名册，不该出现在恢复名单里").toBeTruthy();
	expect(
		f.inserts.some((item) => item.name === "w1"),
		"w1 被唤醒时要真的收到注入消息",
	).toBeTruthy();
});

// ---------------------------------------------------------- (2) same-name rehire
it("FIRE 身份②：同名重招拿到新代次后，旧代的暂停条目摘干净、新代不被误摘", async () => {
	const f = makeRuntime("rehire", [
		{ name: "m1", codename: "阿管", role: "manager", department: "core" },
		{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		{ name: "w3", codename: "阿三", role: "worker", department: "core" },
	]);
// Old generation: paused then fired => none of its paused records may remain.
	f.runtime.tracker.begin("w1");
	await f.runtime.pauseWork("旧代暂停");
	const first = await f.runtime.fire(["w1"]);
	expect(first.ok, `fire 旧代应成功：${first.message}`).toBeTruthy();
	expect(!f.runtime.members().includes("w1"), `旧代应已暂离：${f.runtime.members().join(",")}`).toBeTruthy();
	expect(
		f.runtime.hasPausedTasks() === false,
		"旧代被摘出花名册后不该再留暂停条目（否则每次启动都会拿一条谁也对不上的快照去唤醒）",
	).toBeTruthy();

// The archive's "tasks" line is truncated at 400 chars and must not split half an emoji (a naked slice leaves a lone surrogate): R-23.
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
	expect(wellFormed(taskText), `归档任务行不得切出孤立代理对：${JSON.stringify(taskLine)}`).toBeTruthy();
	expect(taskText.length <= 400, `归档任务行预算不变：${taskText.length}`).toBeTruthy();

// Same-name rehire: `retired` pushes the generation to 2.
	const disk = loadTeam(f.paths);
	hireMembers(disk, f.paths, [{ name: "w1", codename: "阿一", role: "worker", department: "core" }]);
	saveTeam(f.paths, disk);
	const reborn = loadTeam(f.paths).members.w1;
	expect(reborn?.generation === 2, `同名重招应拿第 2 代，实际 ${JSON.stringify(reborn?.generation)}`).toBeTruthy();
	f.runtime.reload();
// Reset the pause state first: the old generation's entries have all been removed, so nothing should wake here.
	const stale = await f.runtime.resumeWork();
	expect(
		stale.resumedMembers.length === 0,
		`旧代被 fire 后不该还有可唤的暂停条目，实际 ${stale.resumedMembers.join(",")}（${stale.message}）`,
	).toBeTruthy();

// The new generation pauses once more: removing someone else must not drag it in.
	f.runtime.tracker.begin("w1");
	await f.runtime.pauseWork("新代暂停");
	const other = await f.runtime.fire(["w3"]);
	expect(other.ok, `fire 无关成员应成功：${other.message}`).toBeTruthy();

	const res = await f.runtime.resumeWork();
	expect(
		res.resumedMembers.includes("w1"),
		`同名重招后的新代被误摘了暂停条目：它还在册（generation=${reborn?.generation}）、刚暂停过，却没被唤醒（resumedMembers=${res.resumedMembers.join(",")}）`,
	).toBeTruthy();
});

// ---------------------------------------------------------- (3) negative control: no collateral damage
it("FIRE 身份③：正常 fire 只摘自己那一位，其他暂停成员一条不落", async () => {
	const f = makeRuntime("control", [
		{ name: "m1", codename: "阿管", role: "manager", department: "core" },
		{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		{ name: "w2", codename: "阿二", role: "worker", department: "core" },
		{ name: "w3", codename: "阿三", role: "worker", department: "core" },
	]);
	for (const name of ["w1", "w2", "w3"]) f.runtime.tracker.begin(name);
	await f.runtime.pauseWork("全员暂停");
	const out = await f.runtime.fire(["w1"]);
	expect(out.ok, `fire 应成功：${out.message}`).toBeTruthy();

	const res = await f.runtime.resumeWork();
	expect(
		sorted(res.resumedMembers) === "w2,w3",
		`只该摘 w1 的条目：w2/w3 是无关的暂停成员，必须原样留着（实际唤醒 ${sorted(res.resumedMembers) || "无人"}）`,
	).toBeTruthy();
	expect(!res.resumedMembers.includes("w1"), "w1 已被 fire，不该出现在恢复名单里").toBeTruthy();
});

// ---------------------------------------------------------- (4) department dissolution
it("FIRE 身份④：部门解散也要摘净暂停条目（三源全清），同名重招不被旧快照影响", async () => {
	const f = makeRuntime("suspend", [
		{ name: "m1", codename: "阿管", role: "manager", department: "core" },
		{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		{ name: "w2", codename: "阿二", role: "worker", department: "core" },
	]);
// w1 holds one in-flight order (goes into `pausedTasks`), w2 is talk-only (goes into `pausedTalkMembers`).
	let aborted = false;
	f.runtime.pool.runTask = async (_member, _text, _timeout, signal) => {
		await new Promise<void>((resolve) => {
			if (signal?.aborted) return resolve();
			signal?.addEventListener("abort", () => resolve(), { once: true });
		});
		aborted = true;
		return dev<TaskOutcome>({ status: "failed", error: "cancelled" });
	};
	const task = await f.runtime.createTask("w1", "改 hooks 防抖（部门解散前）");
	const entered = Date.now();
	while (!view(f.runtime).pending.has(task.taskId) && Date.now() - entered < 2_000) await tick(10);
	expect(view(f.runtime).pending.has(task.taskId), "暂停前这条工单应在 pending 里").toBeTruthy();
	f.runtime.tracker.begin("w2");
	await tick(10);
	const paused = await f.runtime.pauseWork("部门解散前");
	expect(paused.ok, `暂停应成功：${paused.message}`).toBeTruthy();
	expect(aborted, "暂停应收掉在跑的回合").toBeTruthy();
	expect(
		view(f.runtime).pausedTasks.some((entry) => entry.target === "w1"),
		`w1 的工单应进暂停快照：${JSON.stringify(view(f.runtime).pausedTasks)}`,
	).toBeTruthy();
	expect(
		view(f.runtime).pausedTalkMembers.includes("w2"),
		`w2 应进 talk-only 暂停名单：${JSON.stringify(view(f.runtime).pausedTalkMembers)}`,
	).toBeTruthy();
	expect(f.runtime.hasPausedTasks() === true, "暂停后应当有「待恢复的工作」").toBeTruthy();
	expect(f.runtime.pausedTarget("w1") === true, "暂停后 w1 必须被判为暂停身份").toBeTruthy();

// Dissolve the whole department: members leave the roster as a batch, and paused entries must go with them.
	const dissolved = await f.runtime.suspendDepartment("core");
	expect(dissolved.ok, `解散部门应成功：${dissolved.message}`).toBeTruthy();
	expect(f.runtime.members().length === 0, `core 成员应全部暂离：${f.runtime.members().join(",")}`).toBeTruthy();
	expect(
		f.runtime.hasPausedTasks() === false,
		`部门解散后 hasPausedTasks 必须为 false（否则面板永远挂着「有暂停的工作待恢复」）：${JSON.stringify({
			pausedTasks: view(f.runtime).pausedTasks,
			talk: view(f.runtime).pausedTalkMembers,
			retry: [...view(f.runtime).retryMembers],
		})}`,
	).toBeTruthy();
	expect(
		view(f.runtime).pausedTasks.length === 0,
		`部门解散后 pausedTasks 必须摘净（否则 resume 会一直等一个已经不在册的人）：${JSON.stringify(view(f.runtime).pausedTasks)}`,
	).toBeTruthy();
	expect(
		view(f.runtime).pausedTalkMembers.length === 0,
		`部门解散后 pausedTalkMembers 必须摘净：${JSON.stringify(view(f.runtime).pausedTalkMembers)}`,
	).toBeTruthy();
	expect(
		view(f.runtime).retryMembers.size === 0,
		`部门解散后 retryMembers 必须摘净：${JSON.stringify([...view(f.runtime).retryMembers])}`,
	).toBeTruthy();
	expect(f.runtime.pausedTarget("w1") === false, "部门解散后原成员不该再被判为暂停身份").toBeTruthy();

// Same-name rehire (generation 2): the old snapshot is fully removed, so the new generation must not be dragged in by any residue.
	const disk = loadTeam(f.paths);
	hireMembers(disk, f.paths, [{ name: "w1", codename: "阿一", role: "worker", department: "ops" }]);
	saveTeam(f.paths, disk);
	const reborn = loadTeam(f.paths).members.w1;
	expect(reborn?.generation === 2, `同名重招应拿第 2 代，实际 ${JSON.stringify(reborn?.generation)}`).toBeTruthy();
	f.runtime.reload();
	expect(f.runtime.pausedTarget("w1") === false, "同名重招的新代不该继承旧代的暂停身份").toBeTruthy();
	expect(f.runtime.hasPausedTasks() === false, "同名重招后仍不该有「待恢复的工作」（旧代条目已被摘净）").toBeTruthy();
});

it("解雇保护：成员名下仍有非己方（如 boss）派出的未结工单时，部长不得解雇并列出冲突 taskId", async () => {
	const { dir, paths, team } = freshProject("fire-protect");
	hireMembers(team, paths, [
		{ name: "m1", codename: "林舟", role: "manager", department: "repair" },
		{ name: "w1", codename: "阿岩", role: "worker", department: "repair" },
	]);
	saveTeam(paths, team);

	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	trackRuntime(runtime);
	let releaseBossTask: (() => void) | undefined;
	const bossTaskStarted = new Promise<void>((resolve) => {
		runtime.pool.runTask = async (_name, _prompt, _timeout, signal) => {
			resolve();
			await new Promise<void>((r) => {
				releaseBossTask = () => r();
				signal?.addEventListener("abort", releaseBossTask, { once: true });
			});
			return { status: "done", text: "boss 单交卷" };
		};
	});
	runtime.pool.abort = async () => {};
	runtime.pool.insert = async () => "";
	runtime.pool.say = async () => {};
	runtime.pool.setContext = async () => {};

// 1) Boss dispatched an in-flight order (active) to Ayan: Lin Zhou firing Ayan must be rejected with that taskId listed, and both Ayan and the order stay intact.
	const bossTask = await runtime.createTask("w1", "修复核心缓存", "boss");
	await bossTaskStarted;
	const blockedActive = await runtime.fire(["w1"], "m1");
	expect(
		!blockedActive.ok && blockedActive.message.includes(bossTask.taskId) && blockedActive.message.includes("boss"),
		`active 状态下的 boss 工单必须拦截部长解雇并点名 taskId：${JSON.stringify(blockedActive)}`,
	).toBeTruthy();
	expect(Boolean(loadTeam(paths).members.w1), "解雇被拒后成员仍应在花名册内").toBeTruthy();
	expect(
		runtime.assignedTasksOf("w1").some((t) => t.taskId === bossTask.taskId),
		"解雇被拒后 boss 工单不得被摘除",
	).toBeTruthy();

// 2) The order was delivered and is pending_review (not yet settled by boss): firing Ayan is still rejected, preventing orphan tasks.
	releaseBossTask?.();
	await view(runtime).taskPromises.get(bossTask.taskId);
	expect(
		runtime.assignedTasksOf("w1").find((t) => t.taskId === bossTask.taskId)?.state === "pending_review",
		"前置：工单应进入 pending_review",
	).toBeTruthy();
	const blockedReview = await runtime.fire(["w1"], "m1");
	expect(
		!blockedReview.ok &&
			blockedReview.message.includes(bossTask.taskId) &&
			blockedReview.message.includes("pending_review"),
		`pending_review 状态下的 boss 工单也必须拦截部长解雇：${JSON.stringify(blockedReview)}`,
	).toBeTruthy();
	expect(Boolean(loadTeam(paths).members.w1), "pending_review 被拒后成员仍应在花名册内").toBeTruthy();

// 3) After boss settles the order, Lin Zhou can fire Ayan normally.
	const closed = await runtime.finishTask("boss", bossTask.taskId, { outcome: "done" });
	expect(closed.ok, `boss 结单应成功：${JSON.stringify(closed)}`).toBeTruthy();
	const allowed = await runtime.fire(["w1"], "m1");
	expect(allowed.ok && !loadTeam(paths).members.w1, `结清非己方工单后部长应可正常解雇：${JSON.stringify(allowed)}`).toBeTruthy();
});

it("FIRE 绑定：fire 部长腾空部门后，本部门下属与直属子部长立即重绑到 boss", async () => {
	const f = makeRuntime("vacated-binding", [
		{ name: "m1", codename: "阿管", role: "manager", department: "core" },
		{ name: "w1", codename: "阿岩", role: "worker", department: "core" },
		{ name: "c1", codename: "阿子", role: "worker", department: "core" },
	]);
	const mk = await f.runtime.createDepartment("sub", "c1", { parent: "core" });
	expect(mk.ok, `建直属子部门应成功：${mk.message}`).toBeTruthy();

	const boundUps: { name: string; up: string | undefined }[] = [];
	const originalBindRole = f.runtime.pool.bindRole.bind(f.runtime.pool);
	f.runtime.pool.bindRole = (name, role, prompt, identity) => {
		boundUps.push({ name, up: identity?.up });
		originalBindRole(name, role, prompt, identity);
	};
	f.runtime.pool.rebindRole = async () => false;

	const out = await f.runtime.fire(["m1"]);
	expect(out.ok, `fire 部长应成功：${out.message}`).toBeTruthy();
	expect(!f.runtime.members().includes("m1"), "部长应已被摘出花名册").toBeTruthy();
	for (const name of ["w1", "c1"]) {
		const binding = last(boundUps.filter((entry) => entry.name === name));
		expect(binding?.up === "boss", `${name} 的上级绑定应刷新为 boss，实际 ${JSON.stringify(binding)}`).toBeTruthy();
	}
});
