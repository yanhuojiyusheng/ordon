import { expect, it } from "vitest";
import { withStateLock } from "../../src/project/lock.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import { hireMembers, loadTeam, saveTeam, fireMembers, recallable, saveTeamNow } from "../../src/team/team.ts";
import * as handoverModule from "../../src/workflow/handover.ts";
import * as runtimeModule from "../../src/workflow/runtime.ts";
import * as __load0 from "../../src/workflow/task-journal.ts";
import { freshProject } from "../helpers/fixture.ts";

import type { StewardPaths } from "../../src/project/paths.ts";
import type { Team } from "../../src/team/types.ts";
import type { TaskController } from "../../src/workflow/runtime-tasks.ts";
import type { QueuedTask } from "../../src/workflow/runtime-types.ts";
import type { StewardRuntime as StewardRuntimeType } from "../../src/workflow/runtime.ts";

// `pending` / `tasks` 是运行时内部字段（private），测试要像旧脚本那样直接观察它们，
// 所以用结构断言绕过可见性，而不是把私有字段并进类类型（私有不兼容会塌成 never）。
const pendingOf = (runtime: StewardRuntimeType): Map<string, QueuedTask> =>
	(runtime as unknown as { pending: Map<string, QueuedTask> }).pending;
const tasksOf = (runtime: StewardRuntimeType): TaskController =>
	(runtime as unknown as { tasks: TaskController }).tasks;
// 旧脚本用的 Promise.withResolvers 要 lib es2024，测试侧手写等价物。
const deferred = <T = void>() => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
};

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import {
	tmpdir,
} from "node:os";
import {
	join,
} from "node:path";

// 并发方的写盘：锁内重读最新花名册、改完、`saveTeamNow` 落盘（与 `commitRosterChange` 同形）。
// 它一定把 revision 推过被测入口手里那份快照，从而让 `saveTeam()` 判 stale。
const concurrentWrite = (paths: StewardPaths, mutate: (team: Team) => void) =>
	withStateLock(paths, () => {
		const disk = loadTeam(paths);
		mutate(disk);
		saveTeamNow(paths, disk);
	});

// 注入点：`reload()` 返回之后（内存快照已就位）、被测入口真正写盘之前。
const injectAfterReload = (runtime: StewardRuntimeType, inject: () => void) => {
	const original = runtime.reload.bind(runtime);
	let done = false;
	runtime.reload = () => {
		const team = original();
		if (!done) {
			done = true;
			inject();
		}
		return team;
	};
};

// ---------------------------------------------------------------- M1：并发招聘不越限
it("M1：两批并发招聘不会一起越过硬上限", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-m1-"));
	const paths = stewardPaths(dir);
	// 硬上限 2：两批各 2 人，任何一批单独看都「刚好等于上限」，
	// 两批一起提交就会到 4 —— 必须有一批在提交时就被拒。
	saveTeam(paths, loadTeam(paths));
	writeFileSync(
		join(dir, ".pi/steward/config.json"),
		JSON.stringify({ maxTeamSize: 2, absoluteApprovalThreshold: 2, growthApprovalThreshold: 1 }),
	);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	// 部门留空 = 直属 boss：这条用例测的是人数硬上限，别让部门规则先把它挡住。
	const batch = (tag: string): Parameters<typeof runtime.hire>[0] => [
		{ name: `${tag}1`, codename: `${tag}一`, role: "worker", department: "" },
		{ name: `${tag}2`, codename: `${tag}二`, role: "worker", department: "" },
	];
	const [a, b] = await Promise.all([runtime.hire(batch("a")), runtime.hire(batch("b"))]);
	expect(Object.keys(loadTeam(paths).members).length, "审批前不能入册").toBe(0);
	const pending = runtime.pendingApproval();
	expect(pending?.members.map((m) => m.name).join(","), "待批申请仍然是第一批").toBe("a1,a2");
	expect(!a.ok && /request submitted/.test(a.message), "首批已提交并等待用户决定").toBeTruthy();
	expect(!b.ok && b.message.includes(pending!.id), "第二批应指出已有申请").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("M1：申请期间队伍被改过，批准时按当时的花名册复核（额度/重名）", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-m1b-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, Array.from({ length: 10 }, (_, i) => ({ name: `x${i + 1}`, role: "worker", department: "" })));
	saveTeam(paths, team);
	writeFileSync(paths.config, JSON.stringify({ maxTeamSize: 13 }));
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const asked = await runtime.hire([
		{ name: "z1", codename: "阿贼", role: "worker", department: "" },
		{ name: "z2", codename: "阿二", role: "worker", department: "" },
		{ name: "z3", codename: "阿三", role: "worker", department: "" },
	]);
	expect(!asked.ok, "10 人一次招 3 人达到 30% 审批线，应当先立申请而不是直接入册").toBeTruthy();
	expect(runtime.pendingApproval(), "应当留下待处理的申请").toBeTruthy();

	// 等审批的这段时间里，另一边把额度用完了（模拟并发提交/人手改文件）。
	const now = loadTeam(paths);
	hireMembers(now, paths, [{ name: "y1", codename: "阿歪", role: "worker", department: "" }]);
	saveTeam(paths, now);

	const result = await runtime.approveHire();
	expect(result.ok, `超出复核后的容量，批准时应当拒绝，实际：${result.message}`).toBe(false);
	expect(/was not approved/.test(result.message), `拒绝原因要写明复核没过：${result.message}`).toBeTruthy();
	expect(!loadTeam(paths).members["z1"], "被拒的人不该出现在花名册里").toBeTruthy();
	expect(runtime.pendingApproval(), "复核失败后申请要落地成终态，不能一直挂着").toBe(undefined);
	expect(runtime.lastRequest?.status, "申请应记成 rejected").toBe("rejected");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });

	const again = freshProject("approval-codename-recheck");
	const approvalRuntime = new StewardRuntime({ cwd: again.dir, deliverToBoss: () => {} });
	await approvalRuntime.hire([{ name: "a", codename: "小满" }]);
	hireMembers(again.team, again.paths, [{ name: "b", codename: "小满", role: "worker", department: "" }]);
	saveTeam(again.paths, again.team);
	const clash = await approvalRuntime.approveHire();
	expect(!clash.ok && clash.message.includes("小满") && !loadTeam(again.paths).members.a, "代号被占用时整批不能入册").toBeTruthy();
	expect(approvalRuntime.lastRequest?.decidedBy === "recheck" && !approvalRuntime.pendingApproval(), "代号冲突也应记录复核终态").toBeTruthy();
	approvalRuntime.stop();
	rmSync(again.dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- M6：用量写入不覆盖成员
it("M6：旧花名册覆盖写入时，成员不会丢（合并 + revision）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-m6-"));
	const paths = stewardPaths(dir);
	const mine = loadTeam(paths);
	hireMembers(mine, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "docs" }]);
	saveTeam(paths, mine);
	// 另一侧（rack/另一个前台）此时也改了花名册：多了一个成员 + 写了用量。
	const other = loadTeam(paths);
	hireMembers(other, paths, [{ name: "w2", codename: "阿二", role: "worker", department: "docs" }]);
	other.members["w1"]!.usage = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, total: 120 };
	other.members["w1"]!.cost = 0.5;
	saveTeam(paths, other);
	const diskRevision = loadTeam(paths).revision;
	// 现在内存里那份（缺 w2 与用量）再写一次：不能把它们抹掉。
	// 注意：mem 里成员表是「我读到的旧快照」，所以这里用 other（同进程里的另一份）
	// 原样写出磁盘内容后再覆盖 —— 模拟「前台拿着旧队写盘」。
	const stale = JSON.parse(JSON.stringify(loadTeam(paths)));
	delete stale.members["w2"]; // 旧快照：还没有 w2
	stale.members["w1"]!.usage = undefined; // 旧快照：用量还是空的
	delete stale.members["w1"]!.usage;
	saveTeam(paths, stale);
	const merged = loadTeam(paths);
	expect(merged.members["w2"], "磁盘上刚招的人被旧花名册覆盖掉了（M6）").not.toBe(undefined);
	expect(merged.members["w1"]!.usage?.total, `用量被覆盖：${JSON.stringify(merged.members["w1"]!.usage)}`).toBe(120);
	expect(merged.members["w1"], "w1 应当还在").not.toBe(undefined);
	expect((merged.revision ?? 0), `revision 应当递增：${diskRevision} → ${merged.revision}`).toBeGreaterThan((diskRevision ?? 0));
	// ---- R1/R2：走真实 runtime 入口（fire / recall），不用 saveTeam 造场景。
	const { StewardRuntime } = runtimeModule;
	const baseTeam = loadTeam(paths);
	hireMembers(baseTeam, paths, [{ name: "w3", codename: "阿三", role: "worker", department: "" }]);
	saveTeam(paths, baseTeam);

	// R1（旧行为 FAIL）：停活是异步窗口。等它停完、复核完花名册之后、落盘之前，另一条路径
	// 先把新版本写进磁盘 —— 此刻 runtime.team 已经是旧快照了。
	// 老代码按 stale 合并 → 磁盘那份（人还在）获胜 → 刚解雇的人复活成幽灵成员、召回记录整条丢。
	const r1 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const r1Reload = r1.reload.bind(r1);
	let r1Reloads = 0;
	r1.reload = () => {
		const team = r1Reload();
		r1Reloads += 1;
		// 第 2 次 reload 是 stopMemberWork 停活收尾后的复核，之后紧接着就是落盘。
		if (r1Reloads === 2) {
			const otherPath = loadTeam(paths);
			otherPath.members["w3"]!.usage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 };
			saveTeam(paths, otherPath);
		}
		return team;
	};
	try {
		const fired = await r1.fire(["w3"]);
		expect(fired.ok, fired.message).toBeTruthy();
		let disk = loadTeam(paths);
		expect(!disk.members["w3"], `解雇后幽灵成员复活：members=${Object.keys(disk.members).join(",")}`).toBeTruthy();
		expect(disk.recalls?.some((entry) => entry.name === "w3"), "解雇的召回记录被整条丢掉了").toBeTruthy();
		expect(recallable(disk, "w3"), "解雇后应仍能在 30 分钟窗口内召回").not.toBe(undefined);
		expect(disk.tombstones?.w3, "墓碑应随这次解雇落盘").not.toBe(undefined);
		// 同代召回后，把「解雇那一刻」的旧内存快照（人已删、召回记录在）再写一次盘：
		// 不能把已召回的同代成员再删一遍（这正是时间戳启发式会误判的那条链路）。
		const deletedSnapshot = JSON.parse(JSON.stringify(disk));
		const back = await r1.recall("w3");
		expect(back.ok, back.message).toBeTruthy();
		const gen = loadTeam(paths).members["w3"]?.generation ?? 1;
		r1.team = JSON.parse(JSON.stringify(deletedSnapshot)); // 手工换回旧对象：模拟基于旧快照的 save
		r1.save();
		disk = loadTeam(paths);
		expect(disk.members["w3"]?.generation, `已召回的同代成员被旧快照回补删掉/降代：${JSON.stringify(disk.members["w3"])}`).toBe(gen);
		expect(!(disk.recalls ?? []).some((entry) => entry.name === "w3"), "在岗成员不该还挂在召回窗口里").toBeTruthy();
	} finally {
		r1.stop();
	}

	// R2（旧行为 FAIL）：停活期间盘上出现同名的新代次（并发重招）。锁内复核必须明确失败，
	// 一个字都不落盘，盘上那个新代次的成员必须还在。
	const r2Dir = mkdtempSync(join(tmpdir(), "steward-m6-r2-"));
	const r2Paths = stewardPaths(r2Dir);
	const r2Base = loadTeam(r2Paths);
	hireMembers(r2Base, r2Paths, [{ name: "w4", codename: "阿四", role: "worker", department: "" }]);
	saveTeam(r2Paths, r2Base);
	const r2 = new StewardRuntime({ cwd: r2Dir, deliverToBoss: () => {}, onChange: () => {} });
	const reloadOnce = r2.reload.bind(r2);
	let reloads = 0;
	r2.reload = () => {
		const team = reloadOnce();
		reloads += 1;
		// 第 2 次 reload 是 stopMemberWork 停活收尾后的复核，之后紧接着就是落盘。
		if (reloads === 2) {
			const racing = loadTeam(r2Paths);
			fireMembers(racing, r2Paths, ["w4"]);
			hireMembers(racing, r2Paths, [{ name: "w4", codename: "阿四二", role: "worker", department: "" }]);
			saveTeam(r2Paths, racing);
		}
		return team;
	};
	try {
		const out = await r2.fire(["w4"]);
		expect(!out.ok, `锁内复核应明确失败，实际：${out.message}`).toBeTruthy();
		expect(/Roster changed/.test(out.message), `失败原因要写明花名册已变化：${out.message}`).toBeTruthy();
		expect(loadTeam(r2Paths).members["w4"]?.generation, "并发重招的新代次不能被这次解雇删掉").toBe(2);
	} finally {
		r2.stop();
		rmSync(r2Dir, { recursive: true, force: true });
	}
	rmSync(dir, { recursive: true, force: true });
});

it("花名册：用量事件更新实际落盘的同代成员", () => {
	const { dir, paths, team } = freshProject("roster-usage");
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	team.members.w1!.usage = { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, total: 30 };
	saveTeam(paths, team);
	const runtime = new runtimeModule.StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		runtime.start();
		for (const handler of runtime.pool.eventHandlers) {
			handler("w1", { kind: "usage", generation: 1, usage: { input: 20, output: 40, cacheRead: 0, cacheWrite: 0, total: 60 }, cost: 0.2 });
			handler("w1", { kind: "usage", generation: 1, usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, total: 30 }, cost: 0.1 });
		}
		const member = loadTeam(paths).members.w1!;
		expect(member.usage?.total === 60 && member.cost === 0.2, "用量与费用应按最新事件落盘").toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- 停活删账本：先复核后删
// 缺陷：`stopMemberWork` 里删 tasks.json / cancelTasks / 删 assigned 账本三步跑在花名册复核**之前**。
// 复核一失败（花名册其实一个字没改），成员还在岗，工单却已经被物理删光。
// 下面五条全部走真实入口 runtime.fire / runtime.suspendDepartment / runtime.stopWork，
// 竞争只靠临时替换 pool.abort（它是 stopMemberWork 里第一处 await，正好是旧代码「删完账本才停活」的分界线）。
const ledgerBytes = (paths: StewardPaths) => ({
	tasks: readFileSync(paths.tasks, "utf8"),
	assigned: existsSync(paths.assignedTasks) ? readFileSync(paths.assignedTasks, "utf8") : readFileSync(paths.tasks, "utf8"),
});
type SeedTask = {
	taskId: string;
	target: string;
	text?: string;
	sessionId?: string;
	sender?: string;
	generation?: number;
	acceptedAt?: number;
};
type SeedAssigned = {
	taskId: string;
	generation?: number;
	run?: unknown;
	[key: string]: unknown;
};
const seedLedger = (paths: StewardPaths, tasks: SeedTask[], assigned: SeedAssigned[]) => {
	if (existsSync(paths.assignedTasks)) rmSync(paths.assignedTasks, { force: true });
	const byId = new Map<string, SeedAssigned>();
	for (const rec of assigned ?? []) byId.set(rec.taskId, { ...rec });
	for (const t of tasks ?? []) {
		const existing = byId.get(t.taskId);
		const run = {
			...(t.sessionId ? { sessionId: t.sessionId } : {}),
			sender: t.sender ?? "boss",
			generation: t.generation ?? 1,
			acceptedAt: t.acceptedAt ?? Date.now(),
		};
		if (existing) {
			existing.generation = t.generation ?? existing.generation;
			existing.run = run;
		} else {
			byId.set(t.taskId, {
				taskId: t.taskId,
				target: t.target,
				assigner: "boss",
				assignerLabel: t.sender ?? "boss",
				text: t.text,
				state: "active",
				reportPath: join(paths.reports, `${t.taskId}.md`),
				createdAt: t.acceptedAt ?? Date.now(),
				generation: t.generation ?? 1,
				run,
			});
		}
	}
	writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [...byId.values()] }));
};
const ledgerIds = (raw: string): string[] =>
	(JSON.parse(raw)?.tasks ?? []).map((entry: { taskId: string }) => entry.taskId);
type LedgerRecord = { taskId: string; state?: string; text?: string };
const jsonTasks = (raw: string): LedgerRecord[] => JSON.parse(raw)?.tasks ?? [];
const archiveMarkdown = (paths: StewardPaths) => readdirSync(paths.archive).filter((name) => name.endsWith(".md"));

// 注入点选 `lockPausedSessions`（stopMemberWork 里第一处调用，备份/复核/删账本之前都已就位）：
// 既有实现里「删账本」排在它之后，所以这里注入的并发改动才真的会被旧代码误删。
// 若注入在 pool.abort 上，旧代码那时已经删完了，测不出问题（chen 的探针靠外部快照才能看出差异）。
const injectAtLock = (runtime: StewardRuntimeType, inject: () => void) => {
	const host = runtime as unknown as { lockPausedSessions: (tasks: SeedTask[]) => () => void };
	const original = host.lockPausedSessions.bind(host);
	let done = false;
	host.lockPausedSessions = (tasks: SeedTask[]) => {
		if (!done) {
			done = true;
			inject();
		}
		return original(tasks);
	};
};

// 缺陷（陆遥 P1）：花名册已落盘、随后账本清理抛错时，`commitRosterChange` 把错误从锁里抛出去，
// 下面同步内存的两行（`Object.assign(this.host.team, next)` + `markRosterSaved()`）被整个跳过 ——
// 盘上成员已暂离、内存里还在岗，召回/归档/派活全按内存走，等于永久分叉。
it("停活：花名册已落盘但账本清理失败时，内存必须同步，召回与归档仍真实可用", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-cleanup-fail");
	hireMembers(team, paths, [{ name: "k1", codename: "阿凯", role: "worker", department: "" }]);
	saveTeam(paths, team);
	// 停活前盘上有该成员一条在途记录：清理阶段一定会走到 `mutateAssignedTasks`（也就是注入点）。
	seedLedger(
		paths,
		[],
		[{ taskId: "t-k1", target: "k1", assigner: "boss", assignerLabel: "boss", text: "在途的活", state: "active", createdAt: 1, reportPath: join(paths.reports, "t-k1.md") }],
	);
	const receipts: string[] = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: (text) => {
		receipts.push(text);
	}, onChange: () => {} });
	const realMutate = tasksOf(runtime).mutateAssignedTasks.bind(tasksOf(runtime));
	let cleanupError: unknown;
	tasksOf(runtime).mutateAssignedTasks = ((mutate: unknown, options: unknown) => {
		// 只让「停活清理」那次写账本失败，别影响别的路径。
		if (!cleanupError) {
			cleanupError = new Error("账本正在被别的进程重写");
			throw cleanupError;
		}
		return realMutate(mutate as never, options as never);
	}) as unknown as typeof realMutate;
	try {
		await runtime.start?.();
		const out = await runtime.fire(["k1"]);
		// 花名册已经真的落盘了：回执必须是成功，但要明确告诉 boss 账本没清干净。
		expect(out.ok, `花名册已落盘时回执不能报失败，实际：${out.message}`).toBeTruthy();
		expect(cleanupError, "前置：清理阶段应当真的抛过错").not.toBe(undefined);
		expect(out.message.includes("Ledger cleanup incomplete"), `回执里必须露出清理失败，实际：${out.message}`).toBeTruthy();
		expect(out.message.includes("账本正在被别的进程重写"), `回执要带上原始错误，实际：${out.message}`).toBeTruthy();
		// 盘上：成员已暂离、进了召回名单（这是「真发生了」的证据）。
		const disk = loadTeam(paths);
		expect(disk.members.k1, "前置：盘上 k1 应已暂离").toBe(undefined);
		expect(recallable(disk, "k1") !== undefined || (disk.recalls ?? []).some((entry) => entry.name === "k1"), "前置：盘上应留有 k1 的召回记录").toBeTruthy();
		// 内存必须与盘上一致（这是本条的靶心）：**不 reload**，直接用当前内存态断言。
		// 旧实现在这里把错误从锁内抛出去、跳过了 `Object.assign` 与 `markRosterSaved()`，
		// 于是「盘上已暂离、内存里还在岗」，召回/归档/派活全按内存走 —— 永久分叉。
		expect(runtime.team.members.k1, "内存里 k1 必须也已暂离（否则召回/归档/派活都会走错）").toBe(undefined);
		const recalled = await runtime.recall("k1");
		expect(recalled.ok, `清理失败但召回必须还能用，实际：${recalled.message}`).toBeTruthy();
		expect(runtime.team.members.k1, "召回后 k1 应回到在岗").not.toBe(undefined);
		expect(loadTeam(paths).members.k1, "召回后盘上 k1 也应在岗").not.toBe(undefined);
	} finally {
		tasksOf(runtime).mutateAssignedTasks = realMutate;
		await runtime.stopAndWait?.();
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("停活：同名成员被重招成新代时复核失败，两份账本必须逐字节不变（新代工单不许被按名字误删）", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-stop-newgen");
	hireMembers(team, paths, [{ name: "v5", codename: "阿五", role: "worker", department: "" }]);
	saveTeam(paths, team);
	seedLedger(
		paths,
		[{ taskId: "t-old", target: "v5", text: "老代次的活", sender: "boss", generation: 1, acceptedAt: 1 }],
		[{ taskId: "t-old", target: "v5", assigner: "boss", assignerLabel: "boss", text: "老代次的活", state: "active", createdAt: 1, reportPath: join(paths.reports, "t-old.md"), generation: 1 }],
	);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	// 取证点放在并发注入之后：那一刻的磁盘状态就是「另一个前台刚落的」真实态，
	// 本前台复核失败后必须一个字都不再改它（逐字节比对），新代工单也不许丢。
	let concurrent: ReturnType<typeof ledgerBytes> | undefined;
	try {
		// 停活期间另一个前台把 v5 解雇重招成 gen2，并给新代派了活 —— 盘上已是新代的账本。
		injectAtLock(runtime, () => {
			const other = loadTeam(paths);
			fireMembers(other, paths, ["v5"]);
			hireMembers(other, paths, [{ name: "v5", codename: "阿五二", role: "worker", department: "" }]);
			saveTeam(paths, other);
			seedLedger(
				paths,
				[{ taskId: "t-new", target: "v5", text: "新代次的活", sender: "boss", generation: 2, acceptedAt: 2 }],
				[{ taskId: "t-new", target: "v5", assigner: "boss", assignerLabel: "boss", text: "新代次的活", state: "active", createdAt: 2, reportPath: join(paths.reports, "t-new.md"), generation: 2 }],
			);
			concurrent = ledgerBytes(paths);
		});
		const out = await runtime.fire(["v5"]);
		expect(!out.ok, `同名新代时停活必须明确失败，实际：${out.message}`).toBeTruthy();
		expect(out.message.includes("Roster changed"), `失败原因要写明花名册已变化：${out.message}`).toBeTruthy();
		const after = ledgerBytes(paths);
		// 复核失败：花名册一个字没改，两份账本也必须与「并发改动刚落地时」逐字节一致。
		expect(after.tasks, `复核失败后 tasks.json 被改写：${ledgerIds(concurrent!.tasks)} -> ${ledgerIds(after.tasks)}`).toBe(concurrent!.tasks);
		expect(after.assigned, `复核失败后 assigned 账本被改写：${ledgerIds(concurrent!.assigned)} -> ${ledgerIds(after.assigned)}`).toBe(concurrent!.assigned);
		// 新代刚派的工单一条都不能丢（旧代码会按名字把 target=v5 的记录成批删掉）。
		expect(ledgerIds(after.tasks).includes("t-new"), `新代刚派的工单在 tasks.json 里被删了：${ledgerIds(after.tasks)}`).toBeTruthy();
		expect(ledgerIds(after.assigned).includes("t-new"), `新代刚派的工单被按名字误删：${ledgerIds(after.assigned)}`).toBeTruthy();
		expect(loadTeam(paths).members.v5?.generation, "新代成员必须还在册").toBe(2);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("停活：只改部门（代次不变）复核失败，成员仍在岗且两份账本逐字节不变", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-stop-dept");
	hireMembers(team, paths, [
		{ name: "dm", codename: "部长戊", role: "manager", department: "戊部" },
		{ name: "dw", codename: "阿戊", role: "worker", department: "戊部" },
	]);
	saveTeam(paths, team);
	seedLedger(
		paths,
		[{ taskId: "t-w", target: "dw", text: "戊部的活", sender: "boss", generation: 1, acceptedAt: 1 }],
		[{ taskId: "t-w", target: "dw", assigner: "boss", assignerLabel: "boss", text: "戊部的活", state: "active", createdAt: 1, reportPath: join(paths.reports, "t-w.md"), generation: 1 }],
	);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const before = ledgerBytes(paths);
	try {
		injectAtLock(runtime, () => {
			const other = loadTeam(paths);
			other.members.dw!.department = "己部";
			saveTeam(paths, other);
		});
		const out = await runtime.fire(["dw"]);
		expect(!out.ok, `只改部门时停活必须明确失败，实际：${out.message}`).toBeTruthy();
		expect(out.message.includes("Roster changed"), `失败原因要写明花名册已变化：${out.message}`).toBeTruthy();
		// 成员还在岗：他的工单一条都不能少（旧代码在这里会留下「人在、活没了」）。
		expect(loadTeam(paths).members.dw, "复核失败后成员必须还在花名册里").not.toBe(undefined);
		const after = ledgerBytes(paths);
		expect(after.tasks, `成员在岗但 tasks.json 被删空：${ledgerIds(after.tasks)}`).toBe(before.tasks);
		expect(after.assigned, `成员在岗但 assigned 账本被删空：${ledgerIds(after.assigned)}`).toBe(before.assigned);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("停活：部门整批暂离复核失败，成员仍在岗且两份账本逐字节不变", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-stop-suspend");
	hireMembers(team, paths, [
		{ name: "sm", codename: "部长丙", role: "manager", department: "丙部" },
		{ name: "sw", codename: "阿丙", role: "worker", department: "丙部" },
	]);
	saveTeam(paths, team);
	seedLedger(
		paths,
		[{ taskId: "t-s", target: "sw", text: "丙部的活", sender: "boss", generation: 1, acceptedAt: 1 }],
		[{ taskId: "t-s", target: "sw", assigner: "boss", assignerLabel: "boss", text: "丙部的活", state: "active", createdAt: 1, reportPath: join(paths.reports, "t-s.md"), generation: 1 }],
	);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const before = ledgerBytes(paths);
	try {
		injectAtLock(runtime, () => {
			const other = loadTeam(paths);
			other.members.sw!.department = "丁部";
			saveTeam(paths, other);
		});
		const out = await runtime.suspendDepartment("丙部", "并发测试");
		expect(!out.ok, `整批暂离时复核必须明确失败，实际：${out.message}`).toBeTruthy();
		expect(out.message.includes("Roster changed"), `失败原因要写明花名册已变化：${out.message}`).toBeTruthy();
		expect(loadTeam(paths).members.sw, "复核失败后被暂离的成员必须还在花名册里").not.toBe(undefined);
		const after = ledgerBytes(paths);
		expect(after.tasks, `成员在岗但 tasks.json 被删空：${ledgerIds(after.tasks)}`).toBe(before.tasks);
		expect(after.assigned, `成员在岗但 assigned 账本被删空：${ledgerIds(after.assigned)}`).toBe(before.assigned);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("停活：复核失败不得留下孤儿归档（archive 里不许新增 *.md）", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-stop-archive");
	hireMembers(team, paths, [{ name: "v2", codename: "阿二", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		const before = archiveMarkdown(paths);
		injectAtLock(runtime, () => {
			const other = loadTeam(paths);
			fireMembers(other, paths, ["v2"]);
			hireMembers(other, paths, [{ name: "v2", codename: "阿二二", role: "worker", department: "" }]);
			saveTeam(paths, other);
		});
		const out = await runtime.fire(["v2"]);
		expect(!out.ok, `复核必须明确失败，实际：${out.message}`).toBeTruthy();
		const after = archiveMarkdown(paths);
		expect(after.length, `失败的停活在 archive/ 里留下了孤儿归档：新增 ${after.filter((name) => !before.includes(name)).join("、")}`).toBe(before.length);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("停活：/steward stop 语义不回退，真停机后两份账本里该成员的记录确实被删", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-stop-clean");
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿岩", role: "worker", department: "" },
		{ name: "w2", codename: "阿青", role: "worker", department: "" },
	]);
	saveTeam(paths, team);
	seedLedger(
		paths,
		[
			{ taskId: "t-a", target: "w1", text: "w1 的活", sender: "boss", generation: 1, acceptedAt: 1 },
			{ taskId: "t-b", target: "w2", text: "w2 的活", sender: "boss", generation: 1, acceptedAt: 2 },
		],
		[
			{ taskId: "t-a", target: "w1", assigner: "boss", assignerLabel: "boss", text: "w1 的活", state: "active", createdAt: 1, reportPath: join(paths.reports, "t-a.md"), generation: 1 },
			{ taskId: "t-b", target: "w2", assigner: "boss", assignerLabel: "boss", text: "w2 的活", state: "active", createdAt: 2, reportPath: join(paths.reports, "t-b.md"), generation: 1 },
		],
	);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		const out = await runtime.stopWork("w1");
		expect(out.ok, `stop w1 应成功：${out.message}`).toBeTruthy();
		const after = ledgerBytes(paths);
		expect(!ledgerIds(after.tasks).includes("t-a"), `stop 之后 tasks.json 里还留着 t-a：${ledgerIds(after.tasks)}`).toBeTruthy();
		expect(!ledgerIds(after.assigned).includes("t-a"), `stop 之后 assigned 账本里还留着 t-a：${ledgerIds(after.assigned)}`).toBeTruthy();
		// 另一个成员的活不许被牵连。
		expect(ledgerIds(after.tasks).includes("t-b"), `stop w1 误删了 w2 的工单：${ledgerIds(after.tasks)}`).toBeTruthy();
		expect(ledgerIds(after.assigned).includes("t-b"), `stop w1 误删了 w2 的工单：${ledgerIds(after.assigned)}`).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("停活：复核失败后同代在跑的任务必须放回 pending 且取消信号已复位（内存不许比盘上先空）", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-quiesce");
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const running = deferred();
	const hold = deferred();
	runtime.pool.runTask = async () => {
		running.resolve();
		await hold.promise;
		return { status: "done", text: "完工" };
	};
	runtime.pool.insert = async () => "";
	try {
		const created = await runtime.createTask("w1", "甲任务");
		await running.promise;
		expect(pendingOf(runtime).has(created.taskId), "前提：正常派活后任务要在 pending 里").toBeTruthy();
		// 停活阶段抛错（abort 失败），复核根本走不到，正是 boss m03054 指的反例路径。
		runtime.pool.abort = async () => {
			throw new Error("abort 失败");
		};
		const out = await runtime.fire(["w1"]);
		expect(!out.ok, `abort 失败时停活必须明确失败：${out.message}`).toBeTruthy();
		expect(out.message.includes("Could not confirm all stopped"), `失败原因要写明停活未确认：${out.message}`).toBeTruthy();
		// 关键判据：内存不许比盘上先空。
		expect(pendingOf(runtime).has(created.taskId), `复核失败后同代任务必须放回 pending：${[...pendingOf(runtime).keys()]}`).toBeTruthy();
		expect(!pendingOf(runtime).get(created.taskId)!.cancellation.signal.aborted, "放回 pending 的任务必须换新的取消信号（否则永远结算不了）").toBeTruthy();
		const assigned: Array<{ taskId: string; state?: string }> =
			JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? [];
		expect(assigned.some((rec) => rec.taskId === created.taskId && (rec.state === "active" || rec.state === "queued")), `盘上该任务仍应保持未结算态：${JSON.stringify(assigned.map((r) => [r.taskId, r.state]))}`).toBeTruthy();
		// 同代任务在当前进程可继续处理：把挂住的 runTask 放行，正常收工结单。
		runtime.pool.abort = async () => {};
		hold.resolve();
		await runtime.settlePending(5000);
		const finished = await runtime.finishTask("boss", created.taskId);
		expect(finished.ok, `同代任务必须能在当前进程继续处理完：${finished.message ?? ""}`).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("停活：复核失败后同代任务真的再跑一遍，不是只挂回 pending 的僵尸", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-quiesce-rerun");
	hireMembers(team, paths, [{ name: "r1", codename: "阿冉", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const receipts: string[] = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: (text) => {
		receipts.push(text);
	}, onChange: () => {} });
	const first = deferred();
	const hold = deferred();
	const prompts = [];
	// 只数 `runTask` 被真实调用几次：把对象塞回 pending 但从没被调起来的实现，这里只会是 1 次。
	runtime.pool.runTask = async (_name, prompt) => {
		prompts.push(prompt);
		if (prompts.length === 1) {
			first.resolve();
			await hold.promise;
			return { status: "done", text: "被叫停那一轮的正文" };
		}
		return { status: "done", text: "重新排队后的正文" };
	};
	runtime.pool.insert = async () => "";
	let taskId = "";
	try {
		const created = await runtime.createTask("r1", "甲任务");
		taskId = created.taskId;
		await first.promise;
		const oldPending = pendingOf(runtime).get(taskId);
		// 停活阶段抛错（abort 失败）→ 走复核失败的 catch 分支，`recoverQuiesced` 在这里被调用。
		runtime.pool.abort = async () => {
			throw new Error("abort 失败");
		};
		const out = await runtime.fire(["r1"]);
		expect(!out.ok, `abort 失败时停活必须明确失败：${out.message}`).toBeTruthy();
		// 恢复必须是**新任务身份**：对象换过、信号是新的（原地换 cancellation 的实现过不了这两条）。
		expect(pendingOf(runtime).has(taskId), `复核失败后同代任务必须重新排队：${[...pendingOf(runtime).keys()]}`).toBeTruthy();
		expect(pendingOf(runtime).get(taskId), "恢复必须用新任务身份重新排队，不许把旧对象塞回 pending").not.toBe(oldPending);
		expect(!pendingOf(runtime).get(taskId)!.cancellation.signal.aborted, "重新排队的任务必须带新的取消信号").toBeTruthy();
		// 放行被叫停的那一轮（结论晚到、必须被丢掉），随后重新排队的那个回合要真的跑起来。
		runtime.pool.abort = async () => {};
		hold.resolve();
		await runtime.settlePending(5000);
		expect(prompts.length, `复核失败后同代任务必须真的再跑一遍，实际只跑了 ${prompts.length} 轮`).toBe(2);
		const report = readFileSync(join(paths.reports, `${taskId}.md`), "utf8");
		expect(report.includes("重新排队后的正文"), `报告应来自重新排队那一轮：${report}`).toBeTruthy();
		expect(!report.includes("被叫停那一轮的正文"), `被叫停那一轮的晚到答复不许结算：${report}`).toBeTruthy();
		const finished = await runtime.finishTask("boss", taskId);
		expect(finished.ok, `重新跑完的任务应能正常结单：${finished.message ?? ""}`).toBeTruthy();
		expect(receipts.length, "重新跑完的任务应当给 boss 发回执（否则等于没结算）").toBeGreaterThan(0);
	} finally {
		hold.resolve();
		await runtime.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("停活：复核失败时同名新代的任务一律不接管（只放回快照代次的活）", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-quiesce-newgen");
	hireMembers(team, paths, [{ name: "v5", codename: "阿五", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const running = deferred();
	const hold = deferred();
	runtime.pool.runTask = async () => {
		running.resolve();
		await hold.promise;
		return { status: "done", text: "完工" };
	};
	runtime.pool.insert = async () => "";
	try {
		const created = await runtime.createTask("v5", "旧代的活");
		await running.promise;
		expect(pendingOf(runtime).has(created.taskId), "前提：旧代任务在 pending 里").toBeTruthy();
		// 停活期间另一个前台把 v5 重招成 gen2，新代也派了一单。
		const other = loadTeam(paths);
		fireMembers(other, paths, ["v5"]);
		hireMembers(other, paths, [{ name: "v5", codename: "阿五二", role: "worker", department: "" }]);
		saveTeam(paths, other);
		const next = loadTeam(paths);
		expect((next.members.v5?.generation ?? 1), `新代应为 gen2：${next.members.v5?.generation}`).toBe(2);
		const newTaskId = "t-newgen";
		seedLedger(
			paths,
			[{ taskId: newTaskId, target: "v5", text: "新代的活", sender: "boss", generation: 2, acceptedAt: 2 }],
			[
				{ taskId: created.taskId, target: "v5", assigner: "boss", assignerLabel: "boss", text: "旧代的活", state: "active", createdAt: 1, reportPath: join(paths.reports, `${created.taskId}.md`), generation: 1 },
				{ taskId: newTaskId, target: "v5", assigner: "boss", assignerLabel: "boss", text: "新代的活", state: "active", createdAt: 2, reportPath: join(paths.reports, `${newTaskId}.md`), generation: 2 },
			],
		);
		runtime.pool.abort = async () => {
			throw new Error("abort 失败");
		};
		const out = await runtime.fire(["v5"]);
		expect(!out.ok, `停活必须明确失败：${out.message}`).toBeTruthy();
		// 旧代（快照那一代）的活放回来，当前进程仍要能收尾。
		expect(pendingOf(runtime).has(created.taskId), `同代任务应放回 pending：${[...pendingOf(runtime).keys()]}`).toBeTruthy();
		expect(!pendingOf(runtime).get(created.taskId)!.cancellation.signal.aborted, "放回的同代任务必须有可用的取消信号").toBeTruthy();
		// 新代的任务绝不被这个旧前台接管。
		expect(!pendingOf(runtime).has(newTaskId), `新代任务不该被旧代停活流程接管：${[...pendingOf(runtime).keys()]}`).toBeTruthy();
		hold.resolve();
		runtime.pool.abort = async () => {};
		await runtime.settlePending(5000);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("停活：窗口内同名新代已挂 pending 时，按 id 精确停活，失败后新代的 pending 与账本记录都不许动", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-stop-newgen-pending");
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "" }]);
	saveTeam(paths, team);
	seedLedger(
		paths,
		[{ taskId: "t-old", target: "w1", text: "旧代的活", sender: "boss", generation: 1, acceptedAt: 1 }],
		[{ taskId: "t-old", target: "w1", assigner: "boss", assignerLabel: "boss", text: "旧代的活", state: "active", createdAt: 1, reportPath: join(paths.reports, "t-old.md") }],
	);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	// 不可逆清理必须发生在锁内提交之后：失败的停活一次 mutateAssignedTasks 都不许调。
	const realMutate = tasksOf(runtime).mutateAssignedTasks.bind(tasksOf(runtime));
	let assignedWrites = 0;
	tasksOf(runtime).mutateAssignedTasks = (mutate, opts) => {
		assignedWrites += 1;
		return realMutate(mutate, opts);
	};
	let concurrent: ReturnType<typeof ledgerBytes> | undefined;
	try {
		injectAtLock(runtime, () => {
			const other = loadTeam(paths);
			fireMembers(other, paths, ["w1"]);
			hireMembers(other, paths, [{ name: "w1", codename: "阿岩二", role: "worker", department: "" }]);
			saveTeam(paths, other);
			// 旧代的活此刻也挂在 pending 里（停活前就登记好的）。
			pendingOf(runtime).set("t-old", {
				taskId: "t-old",
				target: "w1",
				text: "旧代的活",
				sender: "boss",
				generation: 1,
				acceptedAt: 1,
				cancellation: new AbortController(),
			} as unknown as QueuedTask);
			// 新代此刻已经登记了一条 pending（`stoppingMembers` 挡得住新派活，挡不住停活前就登记好的）。
			pendingOf(runtime).set("t-newgen", {
				taskId: "t-newgen",
				target: "w1",
				text: "新代的活",
				sender: "boss",
				generation: 2,
				acceptedAt: 2,
				cancellation: new AbortController(),
			} as unknown as QueuedTask);
			seedLedger(
				paths,
				[{ taskId: "t-newgen", target: "w1", text: "新代的活", sender: "boss", generation: 2, acceptedAt: 2 }],
				[
					{ taskId: "t-old", target: "w1", assigner: "boss", assignerLabel: "boss", text: "旧代的活", state: "active", createdAt: 1, reportPath: join(paths.reports, "t-old.md") },
					{ taskId: "t-newgen", target: "w1", assigner: "boss", assignerLabel: "boss", text: "新代的活", state: "active", createdAt: 2, reportPath: join(paths.reports, "t-newgen.md") },
				],
			);
			concurrent = ledgerBytes(paths);
		});
		const out = await runtime.fire(["w1"]);
		expect(!out.ok, `同名新代时停活必须明确失败：${out.message}`).toBeTruthy();
		expect(out.message.includes("Roster changed"), `失败原因要写明花名册已变化：${out.message}`).toBeTruthy();
		// 新代的 pending 一条都不许被按名字 abort（旧代码 cancelTasks(targets) 会误伤）。
		expect(pendingOf(runtime).has("t-newgen"), `新代的 pending 被停活流程删掉了：${[...pendingOf(runtime).keys()]}`).toBeTruthy();
		expect(!pendingOf(runtime).get("t-newgen")!.cancellation.signal.aborted, "新代任务不能被停活时掐掉结果通道").toBeTruthy();
		// 只恢复「最新花名册里的同代」：此刻盘上已是 gen2，t-old（gen1）不接管、连身份一起摘掉；
		// t-newgen 属于最新代次，必须留在 pending 且信号可用（否则它永远结算不了）。
		expect(!pendingOf(runtime).has("t-old"), `旧代任务不该被旧前台接管：${[...pendingOf(runtime).keys()]}`).toBeTruthy();
		expect(!pendingOf(runtime).get("t-newgen")!.cancellation.signal.aborted, "最新代次的任务不能留下已中止的取消信号").toBeTruthy();
		// 账本逐字节不变：失败时不可逆清理一次都不许发生。
		const after = ledgerBytes(paths);
		expect(after.tasks, `复核失败后 tasks.json 被改写：${ledgerIds(concurrent!.tasks)} -> ${ledgerIds(after.tasks)}`).toBe(concurrent!.tasks);
		expect(after.assigned, `复核失败后 assigned 账本被改写：${ledgerIds(concurrent!.assigned)} -> ${ledgerIds(after.assigned)}`).toBe(concurrent!.assigned);
		expect(assignedWrites, `失败的停活不许动派活账本，实际写了 ${assignedWrites} 次`).toBe(0);
		// 新代那条既有账本记录必须还在。
		expect(jsonTasks(after.assigned).some((rec) => rec.taskId === "t-newgen"), `新代的账本记录被按名字删了：${ledgerIds(after.assigned)}`).toBeTruthy();
		// 盘上新代仍在册，且 t-newgen 的两份账本记录原样（不许被停活流程按名字抹掉）。
		const onDisk = loadTeam(paths);
		expect(onDisk.members.w1?.generation, `盘上新代 w1 必须仍在册且是 gen2：${onDisk.members.w1?.generation}`).toBe(2);
		expect(jsonTasks(after.tasks).some((rec) => rec.taskId === "t-newgen"), `新代的 pending 账本记录被按名字删了：${ledgerIds(after.tasks)}`).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("停活：复核已通过、进入锁内提交之前的窗口里花名册被改，账本仍须一字不改（清理必须晚于锁内提交）", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-stop-late-write");
	hireMembers(team, paths, [{ name: "w9", codename: "阿九", role: "worker", department: "" }]);
	saveTeam(paths, team);
	seedLedger(
		paths,
		[{ taskId: "t-nine", target: "w9", text: "阿九的活", sender: "boss", generation: 1, acceptedAt: 1 }],
		[{ taskId: "t-nine", target: "w9", assigner: "boss", assignerLabel: "boss", text: "阿九的活", state: "active", createdAt: 1, reportPath: join(paths.reports, "t-nine.md") }],
	);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const realMutate = tasksOf(runtime).mutateAssignedTasks.bind(tasksOf(runtime));
	let assignedWrites = 0;
	tasksOf(runtime).mutateAssignedTasks = (mutate, opts) => {
		assignedWrites += 1;
		return realMutate(mutate, opts);
	};
	let concurrent: ReturnType<typeof ledgerBytes> | undefined;
	try {
		// `stopMemberWork` 的复核是「读一次盘」，真正的最终校验在 `commitRosterChange` 的锁内。
		// 在复核刚通过、还没拿到锁的这段窗口里改花名册，正是 boss 点的那处「校验 A 与校验 B 之间」。
		const realReload = runtime.reload.bind(runtime);
		let injected = false;
		runtime.reload = () => {
			const snapshot = realReload();
			if (!injected) {
				injected = true;
				const other = loadTeam(paths);
				fireMembers(other, paths, ["w9"]);
				hireMembers(other, paths, [{ name: "w9", codename: "阿九二", role: "worker", department: "" }]);
				saveTeam(paths, other);
				concurrent = ledgerBytes(paths);
			}
			return snapshot;
		};
		const out = await runtime.fire(["w9"]);
		expect(!out.ok, `锁内最终校验必须拦住这次暂离：${out.message}`).toBeTruthy();
		expect(out.message.includes("Roster changed"), `失败原因要写明花名册已变化：${out.message}`).toBeTruthy();
		const after = ledgerBytes(paths);
		// 花名册没定稿，账本一个字都不许动（旧代码在这一步之前就已经把账本删光了）。
		expect(after.tasks, `锁内校验失败后 tasks.json 被改写：${ledgerIds(concurrent!.tasks)} -> ${ledgerIds(after.tasks)}`).toBe(concurrent!.tasks);
		expect(after.assigned, `锁内校验失败后 assigned 账本被改写：${ledgerIds(concurrent!.assigned)} -> ${ledgerIds(after.assigned)}`).toBe(concurrent!.assigned);
		expect(assignedWrites, `锁内校验失败时不许动派活账本，实际写了 ${assignedWrites} 次`).toBe(0);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("停活成功：只有 assigned 记录、没有 journal 的旧数据也必须被停活清掉", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-stop-old-assigned");
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "" }]);
	saveTeam(paths, team);
	// 旧账本形状：只有 assigned 记录（没有 tasks.json 条目、没有 tasks/<id>.md），重启后仍可结单。
	writeFileSync(paths.assignedTasks, JSON.stringify({
		version: 1,
		tasks: [{
			taskId: "t-old",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "改 A",
			state: "active",
			createdAt: 1,
			reportPath: join(paths.reports, "t-old.md"),
		}],
	}));
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		tasksOf(runtime).loadAssignedTasks();
		expect(runtime.assignedTasksOf("w1").some((rec) => rec.taskId === "t-old"), "前置：旧 assigned 记录必须已载入内存").toBeTruthy();
		// tasks.json 在旧现场可能就是空账本（进程从没写过），但文件得在，`ledgerBytes` 才能逐字节比对。
		writeFileSync(paths.tasks, JSON.stringify({ version: 1, tasks: [] }));
		const before = ledgerBytes(paths);
		expect(!ledgerIds(before.tasks).includes("t-old"), "前置：旧数据只在 assigned 里，tasks.json 不许有它").toBeTruthy();
		const out = await runtime.fire(["w1"]);
		expect(out.ok, `正常停活必须成功：${out.message}`).toBeTruthy();
		// 旧文件已被迁移并清理，统一账本里不许留 t-old。
		expect(!existsSync(paths.assignedTasks), "迁移清理后旧 assigned-tasks.json 应已移除").toBeTruthy();
		expect(!ledgerIds(readFileSync(paths.tasks, "utf8")).includes("t-old"), `tasks.json 里不该有旧记录，但出现了：${ledgerIds(readFileSync(paths.tasks, "utf8"))}`).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("停活成功：停活窗口里被改写的 assigned 记录（identity 不一致）不许被删", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-stop-identity");
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "" }]);
	saveTeam(paths, team);
	writeFileSync(paths.assignedTasks, JSON.stringify({
		version: 1,
		tasks: [{
			taskId: "t-old",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "改 A",
			state: "active",
			createdAt: 1,
			reportPath: join(paths.reports, "t-old.md"),
		}],
	}));
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		tasksOf(runtime).loadAssignedTasks();
		// 快照已拍下之后（`lockPausedSessions` 那一刻）把盘上这条记录改成另一条活：它不再是本次停活抓到的那条。
		injectAtLock(runtime, () => {
			const raw = JSON.parse(readFileSync(paths.assignedTasks, "utf8"));
			raw.tasks[0].text = "改 B（停活窗口里改的）";
			writeFileSync(paths.assignedTasks, JSON.stringify(raw));
		});
		const out = await runtime.fire(["w1"]);
			expect(out.ok, `正常停活必须成功：${out.message}`).toBeTruthy();
		const after = jsonTasks(readFileSync(paths.assignedTasks, "utf8"));
		const live = after.find((rec) => rec.taskId === "t-old");
		expect(live, `identity 不一致的记录被误删了：${JSON.stringify(after.map((rec) => rec.taskId))}`).not.toBe(undefined);
		expect(live!.text, `保留下来的应是窗口里改写后的记录：${live!.text}`).toBe("改 B（停活窗口里改的）");
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- 晚到结算：停活期间旧任务不许再写账本
// 缺陷：`settleTaskOutcome`（真正写 assigned/tasks 与报告的地方）没有停活守卫。被 abort 的回合在
// `release()` 之后仍会交出一条 done 回执，那时账本可能已被清理 —— 晚到回执把删掉的记录/正文复活。
// 屏蔽靠的是早段按 id 精确 `cancellation.abort()`（`abortPendingStopped`）：`executeTaskBody` 的
// `active()` 是「对象身份 + signal 未 aborted」双重判定，晚到结果在 `if (!active()) return;` 处被丢掉。
// 同名新代的活是另一个 taskId，没有被 abort，照常结算。
it("停活：晚到结算不写报告、不发回执、不写账本；同代复核失败后暂停记录仍可恢复", async () => {
	const { StewardRuntime } = runtimeModule;
	const { readTasks } = __load0;
	const { dir, paths, team } = freshProject("roster-late-settle");
	hireMembers(team, paths, [{ name: "o1", codename: "阿欧", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const reportPath = (id: string) => join(paths.reports, `${id}.md`);

	// 会话 A：真跑一单（runTask 挂住），停活时 abort 让这一单的结论**晚到**才 resolve。
	const receipts: string[] = [];
	const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-late", deliverToBoss: (text) => {
		receipts.push(text);
	} });
	const running = deferred();
	const settled = deferred<{ status: string; text: string; error?: string }>();
	// 第 1 次 = 被叫停的那个回合（结论晚到）；之后的回合（复核失败后重新排队的那次）
	// 一律挂住不交答复 —— 本用例只验证「旧回合的晚到答复不许结算」，
	// 「重新排队后真的会再跑一遍」由下面那条专门的用例断言。
	let rounds = 0;
	rt.pool.runTask = (async () => {
		rounds += 1;
		if (rounds > 1) return new Promise(() => {});
		running.resolve();
		return settled.promise;
	}) as unknown as typeof rt.pool.runTask;
	const realAbort = rt.pool.abort.bind(rt.pool);
	rt.pool.abort = (async (name: string) => {
		await realAbort(name);
		// 停活失败路径 + 晚到答复：abort 失败让「复核」阶段报错（同代成员仍在册，
		// 所以这条 paused 记录必须还能被新前台恢复），abort 之后旧回合才 resolve。
		if (name === "o1") {
			setImmediate(() => settled.resolve({ status: "done", text: "晚到的完工正文" }));
			throw new Error("abort 卡住了");
		}
		settled.resolve({ status: "done", text: "晚到的完工正文" });
		await new Promise((resolve) => setImmediate(resolve));
	}) as unknown as typeof rt.pool.abort;
	let task: Awaited<ReturnType<typeof rt.createTask>>;
	try {
		task = await rt.createTask("o1", "老代次的任务");
		await running.promise;
		const before = ledgerBytes(paths);
		const out = await rt.fire(["o1"]);
		expect(!out.ok, `停活阶段报错时必须明确失败，实际：${out.message}`).toBeTruthy();
		expect(out.message.includes("Could not confirm all stopped"), `失败原因要写明停活未确认：${out.message}`).toBeTruthy();
		// 让旧回合的晚到答复真正交出来（此时账本早已复核失败、一个字未动）。
		await new Promise((resolve) => setTimeout(resolve, 50));
		// 晚到答复：既不落盘报告、也不给 boss 发回执、账本里也不留任何新记录。
		expect(!existsSync(reportPath(task.taskId)), "叫停后晚到的答复不应落盘报告").toBeTruthy();
		expect(receipts.length, `叫停后晚到的答复不应投递回执：${receipts.join(" / ")}`).toBe(0);
		const after = ledgerBytes(paths);
		expect(after.tasks, `晚到结算改写了 tasks.json：${ledgerIds(before.tasks)} -> ${ledgerIds(after.tasks)}`).toBe(before.tasks);
		expect(after.assigned, `晚到结算改写了派活账本：${ledgerIds(before.assigned)} -> ${ledgerIds(after.assigned)}`).toBe(before.assigned);
		expect(!readFileSync(paths.tasks, "utf8").includes("晚到的完工正文"), "晚到答复不得写进派活账本").toBeTruthy();
		expect(!readdirSync(paths.archive).some((name) => name.endsWith(".md")), "失败后不应留下归档").toBeTruthy();
		// paused 记录原样留着：它是 resumeTasks 的恢复线索。
		const kept = readTasks(paths).find((rec) => rec.taskId === task.taskId);
		expect(kept, "暂停记录被删掉了，恢复线索丢失").not.toBe(undefined);
		expect(kept!.sessionId === "sess-late" && kept!.target === "o1" && kept!.generation === 1, `暂停记录被改写：${JSON.stringify(kept)}`).toBeTruthy();
		// 同代成员仍在册：这条记录本就应当可恢复（同名新代的旧任务才不该恢复，见上一条用例）。
		expect(loadTeam(paths).members.o1?.generation, "同代成员必须仍在册").toBe(1);
	} finally {
		settled.resolve({ status: "failed", text: "", error: "interrupted" });
		await rt.stopAndWait();
	}

	// 恢复：同代同会话号的新前台必须能检测到并跑完这条暂停任务。
	const rt2 = new StewardRuntime({ cwd: dir, sessionId: "sess-late", deliverToBoss: () => {} });
	rt2.pool.runTask = async () => ({ status: "done", text: "恢复后完工正文" });
	try {
		expect(rt2.hasPausedTasks(), "停活失败后暂停记录必须仍能被检测到").toBeTruthy();
		expect(rt2.resumeTasks(), `应能恢复 1 条暂停任务，实际 ${rt2.resumeTasks()}`).toBe(1);
		await rt2.settlePending(2000);
		expect(readFileSync(reportPath(task.taskId), "utf8").includes("恢复后完工正文"), "恢复后应正常写出报告").toBeTruthy();
	} finally {
		await rt2.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- 花名册落盘失败：账本一步都不许动
// boss P0 靶心：`saveTeamNow` 落盘失败时，账本清理（tasks.json / assigned）必须一步都没发生。
//
// 注入手法不能靠 chmod `paths.team` 0444 —— 实测在 uid 1000 下 `writeJsonAtomic` 依旧成功：
// 它是「写 `team.json.<pid>.tmp` 再 renameSync」，覆盖只读**文件**不需要它的写权限（已实测确认）。
// 真正会被挡的是「在状态目录里建新文件」，而临时文件名是确定的
// （`src/team/team.ts:59` `const tmp = `${path}.${process.pid}.tmp``），
// 所以预先在该路径放一个**目录**，独占创建（`O_EXCL`）会先以 EEXIST 失败（旧实现是 `writeFileSync` 的 EISDIR）：
// 只有花名册这一次提交被挡住，别的可写路径（锁库在 `.pi/steward-locks`）都不受影响。
it("停活：花名册落盘失败时账本零删除，成员在盘与内存都仍在岗", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-stop-team-save-fail");
	hireMembers(team, paths, [{ name: "k1", codename: "阿凯", role: "worker", department: "" }]);
	saveTeam(paths, team);
	seedLedger(
		paths,
		[{ taskId: "t-k1", target: "k1", text: "在途的活", sender: "boss", generation: 1, acceptedAt: 1 }],
		[{ taskId: "t-k1", target: "k1", assigner: "boss", assignerLabel: "boss", text: "在途的活", state: "active", createdAt: 1, reportPath: join(paths.reports, "t-k1.md"), generation: 1 }],
	);
	const before = ledgerBytes(paths);
	const generationBefore = loadTeam(paths).members.k1?.generation;
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const blockPath = `${paths.team}.${process.pid}.tmp`;
	try {
		mkdirSync(blockPath);
		const out = await runtime.fire(["k1"]);
		// 花名册没落盘 = 停活整体失败，回执照旧报失败（和「已落盘但账本没清干净」是两种结局）。
		expect(!out.ok, `花名册落盘失败时停活必须报失败，实际：${out.message}`).toBeTruthy();
		expect(!out.message.includes("Ledger cleanup incomplete"), `花名册都没落盘，不许谎称「已生效、账本没清干净」：${out.message}`).toBeTruthy();
		expect(/EEXIST|EISDIR|illegal operation on a directory/.test(out.message), `回执要带上落盘失败的原错，实际：${out.message}`).toBeTruthy();
		// 靶心：两份账本与停活前逐字节一致（旧实现在此之前就把它们删光了）。
		const after = ledgerBytes(paths);
		expect(after.tasks, `花名册落盘失败后 tasks.json 被改写：${ledgerIds(before.tasks)} -> ${ledgerIds(after.tasks)}`).toBe(before.tasks);
		expect(after.assigned, `花名册落盘失败后 assigned 账本被改写：${ledgerIds(before.assigned)} -> ${ledgerIds(after.assigned)}`).toBe(before.assigned);
		// 成员没被暂离：盘上、内存都还在岗（`commitRosterChange` 压根没走到内存同步那两行）。
		const disk = loadTeam(paths);
		expect(disk.members.k1, "花名册落盘失败后盘上 k1 必须仍在岗").not.toBe(undefined);
		expect(disk.members.k1!.generation, `盘上 k1 的代次不该变：${generationBefore} -> ${disk.members.k1!.generation}`).toBe(generationBefore);
		expect(runtime.team.members.k1, "花名册落盘失败后内存里 k1 也必须仍在岗").not.toBe(undefined);
		expect(!(disk.recalls ?? []).some((entry) => entry.name === "k1"), "花名册没落盘，不许留下召回记录").toBeTruthy();
	} finally {
		rmSync(blockPath, { recursive: true, force: true });
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- 空部门解散 / 召回：stale 写必须如实回执
// 两处同根因（boss P1）：`this.host.reload()` 之后、写盘之前存在并发窗口。窗口里别人把 revision 推高，
// 旧实现走 `saveTeam()` 的通用合并 → `mergeTeam()` 判 stale 后**用盘上花名册当权威**，本次要删的东西
// 被盘上版本盖回：空部门还在（`dissolvedDep` 记号也没了）、刚召回的人被盖回（`recalls` 却已写入）。
// 回执照样报成功 = 假成功。修法是把变更挪进 `commitRosterChange()`：锁内重读最新花名册、在上面执行。
//
// 注入点选 `reload()` 返回之后：这里是「内存快照已就位、还没写盘」的窗口本身，
// 并发方用 `withStateLock` + `saveTeamNow`（与 `commitRosterChange` 同形）写盘，必然把 revision 推过去。

// 收尾判定：无论回执成功与否，磁盘上部门必须真的没了且留下解散记号。
const assertDeptDissolved = (paths: StewardPaths, name: string) => {
	const disk = loadTeam(paths);
	const still = disk.departments.some((dept) => dept.name === name);
	expect(!still, `盘上部门「${name}」必须真的被解散，实际还在：${disk.departments.map((d) => d.name).join(",")}`).toBeTruthy();
	expect(disk.dissolvedDep?.[name], `解散记号 dissolvedDep「${name}」必须落盘，实际：${JSON.stringify(disk.dissolvedDep)}`).not.toBe(undefined);
};

it("并发：解散空部门撞上 stale 写，回执不得假成功，盘上部门必须真被解散", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-empty-dept-stale");
	hireMembers(team, paths, [{ name: "d1", codename: "阿丁", role: "manager", department: "空营" }]);
	saveTeam(paths, team);
	// 把部长解雇，部门留着但已经没人 —— 这就是「空部门」，旧实现走的是那条 `names.length === 0` 分支。
	const emptied = loadTeam(paths);
	fireMembers(emptied, paths, ["d1"]);
	saveTeam(paths, emptied);
	expect(loadTeam(paths).departments.some((dept) => dept.name === "空营"), "前置条件：空部门必须还在盘上").toBeTruthy();
	const revisionBefore = loadTeam(paths).revision;
	let revisionAfterInject = 0;
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	injectAfterReload(runtime, () => {
		// 并发方：锁内重读、加一个人（直属 boss，不碰空营）、落盘 → revision 推高。
		concurrentWrite(paths, (disk) => {
			hireMembers(disk, paths, [{ name: "x9", codename: "阿叉", role: "worker", department: "" }]);
		});
		revisionAfterInject = loadTeam(paths).revision ?? 0;
	});
	try {
		const out = await runtime.suspendDepartment("空营");
		// 注入必须真的发生在被测入口的 reload 之后、写盘之前，并且确实把 revision 推过去了。
		expect(revisionAfterInject, `并发注入必须先把 revision 推高：${revisionBefore} → ${revisionAfterInject}`).toBeGreaterThan((revisionBefore ?? 0));
		// 回执只能是「明确失败」或「确实成功」，不许出现「说成功、盘上还在」。
		if (!out.ok) expect(/并发|重试/.test(out.message), `失败回执要写明并发/重试，实际：${out.message}`).toBeTruthy();
		assertDeptDissolved(paths, "空营");
		// 收尾后内存与磁盘必须一致（不许半写）。
		expect(!runtime.team.departments.some((dept) => dept.name === "空营"), `内存里部门也必须没了：${runtime.team.departments.map((d) => d.name).join(",")}`).toBeTruthy();
		expect(runtime.team.members.x9, "并发方加的人不许丢").not.toBe(undefined);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- FIX-4：召回 / 建部 / 补任的锁内提交
// 缺陷：这三个入口都是「先改内存、再 `save()`」，一旦别的前台在这中间提交过一次（revision 推高），
// `saveTeam()` 就以盘上版本为准做 stale 合并 —— 召回被盘上的 tombstone 反向删掉，建部/补任的
// 角色与部门索引被旧值盖回。三条用例都在「入口读完内存、真正写盘之前」注入一次真实落盘。

it("并发：召回撞上别的前台落盘，内存与盘上都必须真的召回（旧实现被 tombstone 反向吞掉）", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-recall-race");
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿一", role: "worker", department: "" },
		{ name: "w2", codename: "阿二", role: "worker", department: "" },
	]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		const fired = await runtime.fire(["w2"]);
		expect(fired.ok, fired.message).toBeTruthy();
		const revisionBefore = loadTeam(paths).revision ?? 0;
		let revisionAfterInject = 0;
		injectAfterReload(runtime, () => {
			// 并发方：锁内重读、结算 w1 的 usage 并落盘 —— revision 一定推过 recall 手里那份快照。
			concurrentWrite(paths, (disk) => {
				disk.members.w1!.usage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 };
			});
			revisionAfterInject = loadTeam(paths).revision ?? 0;
		});
		const out = await runtime.recall("w2");
		expect(out.ok, out.message).toBeTruthy();
		expect(revisionAfterInject, `并发注入必须先把 revision 推高：${revisionBefore} → ${revisionAfterInject}`).toBeGreaterThan(revisionBefore);
		// ① 内存：成员必须在岗（旧实现在这里就被 stale 合并的 tombstone 反向删掉）。
		expect(runtime.team.members.w2, `内存里应已召回 w2，实际 members=${Object.keys(runtime.team.members).join(",")}`).not.toBe(undefined);
		expect(runtime.team.members.w2!.generation, "召回应保留原代次").toBe(1);
		// ② 盘上：成员真的在岗。
		const disk = loadTeam(paths);
		expect(disk.members.w2, `盘上应已召回 w2，实际 members=${Object.keys(disk.members).join(",")}`).not.toBe(undefined);
		expect(disk.members.w1!.usage?.total, "并发方写的 usage 不能被召回覆盖掉").toBe(3);
		// ③ 盘上不能残留召回窗口/墓碑。
		expect(!(disk.recalls ?? []).some((entry) => entry.name === "w2"), `盘上 recalls 仍有 w2 残留：${JSON.stringify((disk.recalls ?? []).map((entry) => entry.name))}`).toBeTruthy();
		expect(disk.tombstones?.w2, `盘上 tombstones 仍有 w2 残留：${JSON.stringify(disk.tombstones)}`).toBe(undefined);
		// ④ 重启语义：重新读盘仍是「离岗 → 召回后的在岗态」。
		const restarted = loadTeam(paths);
		expect(restarted.members.w2 !== undefined && restarted.members.w2!.generation === 1, "重启后 w2 必须在岗且同代").toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("并发：建部撞上别的前台落盘，部门与部长角色必须真落盘", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-dept-race");
	hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.rebindRole = (async () => {}) as unknown as typeof runtime.pool.rebindRole;
	try {
		const revisionBefore = loadTeam(paths).revision ?? 0;
		let revisionAfterInject = 0;
		injectAfterReload(runtime, () => {
			concurrentWrite(paths, (disk) => {
				hireMembers(disk, paths, [{ name: "x9", codename: "阿叉", role: "worker", department: "" }]);
			});
			revisionAfterInject = loadTeam(paths).revision ?? 0;
		});
		const out = await runtime.createDepartment("docs", "w1");
		expect(out.ok, out.message).toBeTruthy();
		expect(revisionAfterInject, `并发注入必须先把 revision 推高：${revisionBefore} → ${revisionAfterInject}`).toBeGreaterThan(revisionBefore);
		const disk = loadTeam(paths);
		const dept = disk.departments.find((entry) => entry.name === "docs");
		expect(dept, `盘上应真的建出 docs，实际：${disk.departments.map((entry) => entry.name).join(",")}`).not.toBe(undefined);
		expect(dept!.manager, `盘上 docs 的部长应是 w1，实际：${dept?.manager || "(空)"}`).toBe("w1");
		expect(dept!.members.includes("w1"), `盘上 docs 成员应是 w1，实际：${dept?.members.join(",")}`).toBeTruthy();
		expect(disk.members.w1!.role, `盘上 w1 角色应是 manager，实际：${disk.members.w1!.role}`).toBe("manager");
		expect(disk.members.w1!.department, `盘上 w1 应归属 docs，实际：${disk.members.w1!.department}`).toBe("docs");
		expect(disk.members.x9, "并发方新增成员不能丢").not.toBe(undefined);
		expect(runtime.team.departments.find((entry) => entry.name === "docs")?.manager, "内存里 docs 部长也应是 w1").toBe("w1");
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("并发：换部长撞上别的前台落盘，盘上 dept.manager 必须已换且旧部长移交记录不变", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-appoint-race");
	hireMembers(team, paths, [
		{ name: "m0", codename: "阿零", role: "manager", department: "docs" },
		{ name: "m1", codename: "阿一", role: "worker", department: "docs" },
	]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.rebindRole = (async () => {}) as unknown as typeof runtime.pool.rebindRole;
	runtime.pool.insert = async () => "";
	try {
		// 先让原部长离任：既留下真实的移交记录（vacated），也让 docs 处于待补任状态。
		const fired = await runtime.fire(["m0"]);
		expect(fired.ok, fired.message).toBeTruthy();
		const vacatedBefore = JSON.stringify(handoverModule.loadHandover(paths).departments.docs?.vacated ?? {});
		expect(vacatedBefore.includes("m0"), `前置：原部长离任应留下 vacated 记录，实际：${vacatedBefore}`).toBeTruthy();
		const revisionBefore = loadTeam(paths).revision ?? 0;
		let revisionAfterInject = 0;
		injectAfterReload(runtime, () => {
			concurrentWrite(paths, (disk) => {
				disk.members.m1!.usage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 };
			});
			revisionAfterInject = loadTeam(paths).revision ?? 0;
		});
		const out = await runtime.appointManager("docs", "m1");
		expect(out.ok, out.message).toBeTruthy();
		expect(revisionAfterInject, `并发注入必须先把 revision 推高：${revisionBefore} → ${revisionAfterInject}`).toBeGreaterThan(revisionBefore);
		const disk = loadTeam(paths);
		const dept = disk.departments.find((entry) => entry.name === "docs");
		expect(dept?.manager, `盘上 docs 的部长应换成 m1，实际：${dept?.manager || "(空)"}`).toBe("m1");
		expect(disk.members.m1!.role, `盘上 m1 应是 manager，实际：${disk.members.m1!.role}`).toBe("manager");
		expect(disk.members.m1!.department, `盘上 m1 应归属 docs，实际：${disk.members.m1!.department}`).toBe("docs");
		expect(disk.members.m1!.usage?.total, "并发方写的 usage 不能被补任覆盖").toBe(3);
		const vacatedAfter = JSON.stringify(handoverModule.loadHandover(paths).departments.docs?.vacated ?? {});
		expect(vacatedAfter, `旧部长移交记录不应被补任改写：${vacatedBefore} → ${vacatedAfter}`).toBe(vacatedBefore);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
