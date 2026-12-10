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

// `pending` / `tasks` are runtime-internal (private) fields; the test needs to observe them directly, as the old script did,
// so a structural assertion bypasses visibility instead of folding private fields into the class type (a private mismatch collapses to never).
const pendingOf = (runtime: StewardRuntimeType): Map<string, QueuedTask> =>
	(runtime as unknown as { pending: Map<string, QueuedTask> }).pending;
const tasksOf = (runtime: StewardRuntimeType): TaskController =>
	(runtime as unknown as { tasks: TaskController }).tasks;
// The old script used Promise.withResolvers, which needs lib es2024; the test side hand-writes the equivalent.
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

// The concurrent writer's persist step: re-read the latest roster inside the lock, mutate it, then land it with `saveTeamNow` (same shape as `commitRosterChange`).
// It always pushes the revision past the snapshot held by the entry under test, so `saveTeam()` sees it as stale.
const concurrentWrite = (paths: StewardPaths, mutate: (team: Team) => void) =>
	withStateLock(paths, () => {
		const disk = loadTeam(paths);
		mutate(disk);
		saveTeamNow(paths, disk);
	});

// Injection point: after `reload()` returns (the in-memory snapshot is in place) and before the entry under test actually writes to disk.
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

// ---------------------------------------------------------------- M1: concurrent hiring must not exceed the cap
it("M1：两批并发招聘不会一起越过硬上限", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-m1-"));
	const paths = stewardPaths(dir);
	// Hard cap 2: two batches of 2 each; any batch on its own is "exactly at the cap",
	// but submitting both together reaches 4 — one of them must be rejected at submit time.
	saveTeam(paths, loadTeam(paths));
	writeFileSync(
		join(dir, ".pi/steward/config.json"),
		JSON.stringify({ maxTeamSize: 2, absoluteApprovalThreshold: 2, growthApprovalThreshold: 1 }),
	);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	// An empty department means reporting to boss directly: this case tests the hard head-count cap, so department rules must not block it first.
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

// While this approval is pending, the other side exhausts the quota (simulating concurrent submits / manual file edits).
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

// ---------------------------------------------------------------- M6: usage writes must not overwrite members
it("M6：旧花名册覆盖写入时，成员不会丢（合并 + revision）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-m6-"));
	const paths = stewardPaths(dir);
	const mine = loadTeam(paths);
	hireMembers(mine, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "docs" }]);
	saveTeam(paths, mine);
// The other side (rack / another foreground) also changed the roster meanwhile: one extra member + usage written.
	const other = loadTeam(paths);
	hireMembers(other, paths, [{ name: "w2", codename: "阿二", role: "worker", department: "docs" }]);
	other.members["w1"]!.usage = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, total: 120 };
	other.members["w1"]!.cost = 0.5;
	saveTeam(paths, other);
	const diskRevision = loadTeam(paths).revision;
// Now write the in-memory copy (missing w2 and the usage) once more: they must not be wiped.
// Note: the members table in mem is "the stale snapshot I read", so this uses other (a second copy in the same process)
// and writes out the on-disk content verbatim before overwriting — simulating "a foreground writing from a stale queue".
	const stale = JSON.parse(JSON.stringify(loadTeam(paths)));
	delete stale.members["w2"]; // stale snapshot: w2 does not exist yet
	stale.members["w1"]!.usage = undefined; // stale snapshot: usage is still empty
	delete stale.members["w1"]!.usage;
	saveTeam(paths, stale);
	const merged = loadTeam(paths);
	expect(merged.members["w2"], "磁盘上刚招的人被旧花名册覆盖掉了（M6）").not.toBe(undefined);
	expect(merged.members["w1"]!.usage?.total, `用量被覆盖：${JSON.stringify(merged.members["w1"]!.usage)}`).toBe(120);
	expect(merged.members["w1"], "w1 应当还在").not.toBe(undefined);
	expect((merged.revision ?? 0), `revision 应当递增：${diskRevision} → ${merged.revision}`).toBeGreaterThan((diskRevision ?? 0));
// ---- R1/R2: go through the real runtime entry points (fire / recall) instead of staging with saveTeam.
	const { StewardRuntime } = runtimeModule;
	const baseTeam = loadTeam(paths);
	hireMembers(baseTeam, paths, [{ name: "w3", codename: "阿三", role: "worker", department: "" }]);
	saveTeam(paths, baseTeam);

// R1 (fails on the old behaviour): stopping is an async window. After it stops, after the roster re-check and before the write, another path
// first writes the new version to disk — at that moment runtime.team is already a stale snapshot.
// Old code merged by stale -> the on-disk copy (person still there) wins -> the just-fired person revives as a ghost member and the whole recall record is lost.
	const r1 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const r1Reload = r1.reload.bind(r1);
	let r1Reloads = 0;
	r1.reload = () => {
		const team = r1Reload();
		r1Reloads += 1;
// The second reload is the re-check after stopMemberWork finishes, and the disk write follows immediately.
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
// After a same-generation recall, write the stale in-memory snapshot from "the firing moment" (person deleted, recall record present) back to disk once more:
// the already-recalled same-generation member must not be deleted again (this is exactly the chain where the timestamp heuristic misfires).
		const deletedSnapshot = JSON.parse(JSON.stringify(disk));
		const back = await r1.recall("w3");
		expect(back.ok, back.message).toBeTruthy();
		const gen = loadTeam(paths).members["w3"]?.generation ?? 1;
		r1.team = JSON.parse(JSON.stringify(deletedSnapshot)); // swap the old object back by hand: simulating a save built on a stale snapshot
		r1.save();
		disk = loadTeam(paths);
		expect(disk.members["w3"]?.generation, `已召回的同代成员被旧快照回补删掉/降代：${JSON.stringify(disk.members["w3"])}`).toBe(gen);
		expect(!(disk.recalls ?? []).some((entry) => entry.name === "w3"), "在岗成员不该还挂在召回窗口里").toBeTruthy();
	} finally {
		r1.stop();
	}

// R2 (fails on the old behaviour): during the stop a same-named new generation appears on disk (concurrent rehire). The in-lock re-check must fail explicitly,
// write not a single byte, and the new-generation member on disk must still be there.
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
// The second reload is the re-check after stopMemberWork finishes, and the disk write follows immediately.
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

// ---------------------------------------------------------------- stopping deletes the ledger: re-check first, delete second
// Defect: inside `stopMemberWork` the three steps (delete tasks.json / cancelTasks / drop from the assigned ledger) ran **before** the roster re-check.
// Once the re-check failed (the roster was in fact untouched), the member was still in office but the orders had already been physically deleted.
// All five cases below go through the real entry points runtime.fire / runtime.suspendDepartment / runtime.stopWork;
// the race is staged only by temporarily replacing pool.abort (it is the first await inside stopMemberWork, exactly the boundary of the old code's "delete the ledger, then stop").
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

// Injection point is `lockPausedSessions` (the first call inside stopMemberWork; the backup and the re-check are already staged by then):
// in the existing implementation "delete the ledger" comes after it, so only a concurrent change injected here is really mis-deleted by the old code.
// Injecting on pool.abort would be too late — the old code has finished deleting by then (chen's probe needs an external snapshot to see the difference).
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

// Defect (Lu Yao P1): when the roster has been written but the ledger cleanup then throws, `commitRosterChange` throws the error out of the lock,
// and the two in-memory sync lines below (`Object.assign(this.host.team, next)` + `markRosterSaved()`) are skipped entirely —
// on disk the member is away, in memory still in office, and recall/archive/dispatch all follow memory: a permanent fork.
it("停活：花名册已落盘但账本清理失败时，内存必须同步，召回与归档仍真实可用", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-cleanup-fail");
	hireMembers(team, paths, [{ name: "k1", codename: "阿凯", role: "worker", department: "" }]);
	saveTeam(paths, team);
// Before the stop the member has one in-flight record on disk, so the cleanup phase always reaches `mutateAssignedTasks` (the injection point).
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
// Only make the "stop cleanup" ledger write fail; leave other paths alone.
		if (!cleanupError) {
			cleanupError = new Error("账本正在被别的进程重写");
			throw cleanupError;
		}
		return realMutate(mutate as never, options as never);
	}) as unknown as typeof realMutate;
	try {
		await runtime.start?.();
		const out = await runtime.fire(["k1"]);
// The roster really is persisted: the receipt must be a success, but it must tell boss plainly that the ledger was not cleaned up.
		expect(out.ok, `花名册已落盘时回执不能报失败，实际：${out.message}`).toBeTruthy();
		expect(cleanupError, "前置：清理阶段应当真的抛过错").not.toBe(undefined);
		expect(out.message.includes("Ledger cleanup incomplete"), `回执里必须露出清理失败，实际：${out.message}`).toBeTruthy();
		expect(out.message.includes("账本正在被别的进程重写"), `回执要带上原始错误，实际：${out.message}`).toBeTruthy();
// On disk: the member is away and on the recall list (the evidence that it really happened).
		const disk = loadTeam(paths);
		expect(disk.members.k1, "前置：盘上 k1 应已暂离").toBe(undefined);
		expect(recallable(disk, "k1") !== undefined || (disk.recalls ?? []).some((entry) => entry.name === "k1"), "前置：盘上应留有 k1 的召回记录").toBeTruthy();
// Memory must agree with disk (the bullseye of this case): **no reload**, assert on the current in-memory state directly.
// The old implementation threw the error out of the lock here and skipped `Object.assign` and `markRosterSaved()`,
// leaving "away on disk, in office in memory", and recall/archive/dispatch all follow memory — a permanent fork.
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
// The capture point sits right after the concurrent injection: the disk state at that moment is the real state "just written by another foreground",
// and after this foreground's re-check fails it must not change one byte of it (byte-for-byte comparison); new-generation orders must not be lost either.
	let concurrent: ReturnType<typeof ledgerBytes> | undefined;
	try {
// During the stop another foreground fires v5 and rehires as gen2, and dispatches work to the new generation — the ledger on disk already belongs to it.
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
// Re-check fails: the roster is untouched, and both ledgers must stay byte-identical to "the moment the concurrent change landed".
		expect(after.tasks, `复核失败后 tasks.json 被改写：${ledgerIds(concurrent!.tasks)} -> ${ledgerIds(after.tasks)}`).toBe(concurrent!.tasks);
		expect(after.assigned, `复核失败后 assigned 账本被改写：${ledgerIds(concurrent!.assigned)} -> ${ledgerIds(after.assigned)}`).toBe(concurrent!.assigned);
// Not a single order dispatched by the new generation may be lost (the old code bulk-deletes records with target=v5 by name).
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
// The member is still in office: not one of its orders may be missing (the old code leaves "person here, work gone").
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
// Another member's work must not be dragged in.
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
// The stop phase throws (abort fails), so the re-check is never reached — exactly the counter-example path boss m03054 pointed at.
		runtime.pool.abort = async () => {
			throw new Error("abort 失败");
		};
		const out = await runtime.fire(["w1"]);
		expect(!out.ok, `abort 失败时停活必须明确失败：${out.message}`).toBeTruthy();
		expect(out.message.includes("Could not confirm all stopped"), `失败原因要写明停活未确认：${out.message}`).toBeTruthy();
// Key criterion: memory must not go empty before disk.
		expect(pendingOf(runtime).has(created.taskId), `复核失败后同代任务必须放回 pending：${[...pendingOf(runtime).keys()]}`).toBeTruthy();
		expect(!pendingOf(runtime).get(created.taskId)!.cancellation.signal.aborted, "放回 pending 的任务必须换新的取消信号（否则永远结算不了）").toBeTruthy();
		const assigned: Array<{ taskId: string; state?: string }> =
			JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? [];
		expect(assigned.some((rec) => rec.taskId === created.taskId && (rec.state === "active" || rec.state === "queued")), `盘上该任务仍应保持未结算态：${JSON.stringify(assigned.map((r) => [r.taskId, r.state]))}`).toBeTruthy();
// Same-generation tasks may continue in the current process: release the stuck runTask and let it finish and settle normally.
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
// Count how many times `runTask` is really invoked: an implementation that puts the object back into pending but never starts it shows 1 here.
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
// The stop phase throws (abort fails) -> the re-check-failure catch branch runs, and `recoverQuiesced` is called there.
		runtime.pool.abort = async () => {
			throw new Error("abort 失败");
		};
		const out = await runtime.fire(["r1"]);
		expect(!out.ok, `abort 失败时停活必须明确失败：${out.message}`).toBeTruthy();
// Recovery must use a **new task identity**: a different object and a fresh signal (an implementation that swaps cancellation in place fails both checks).
		expect(pendingOf(runtime).has(taskId), `复核失败后同代任务必须重新排队：${[...pendingOf(runtime).keys()]}`).toBeTruthy();
		expect(pendingOf(runtime).get(taskId), "恢复必须用新任务身份重新排队，不许把旧对象塞回 pending").not.toBe(oldPending);
		expect(!pendingOf(runtime).get(taskId)!.cancellation.signal.aborted, "重新排队的任务必须带新的取消信号").toBeTruthy();
// Release the called-off round (its late conclusion must be dropped), then the re-queued round must really run.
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
// During the stop another foreground rehires v5 as gen2 and the new generation dispatches one order too.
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
// The old generation's (the snapshot's) work comes back; the current process must still be able to finish it.
		expect(pendingOf(runtime).has(created.taskId), `同代任务应放回 pending：${[...pendingOf(runtime).keys()]}`).toBeTruthy();
		expect(!pendingOf(runtime).get(created.taskId)!.cancellation.signal.aborted, "放回的同代任务必须有可用的取消信号").toBeTruthy();
// The new generation's task must never be taken over by this old foreground.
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
// Irreversible cleanup must happen only after the in-lock commit: a failed stop must not call mutateAssignedTasks even once.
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
// The old generation's work is in pending right now too (registered before the stop).
			pendingOf(runtime).set("t-old", {
				taskId: "t-old",
				target: "w1",
				text: "旧代的活",
				sender: "boss",
				generation: 1,
				acceptedAt: 1,
				cancellation: new AbortController(),
			} as unknown as QueuedTask);
// The new generation has already registered one pending entry (`stoppingMembers` blocks new dispatches but not entries registered before the stop).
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
// Not one new-generation pending entry may be aborted by name (the old code's cancelTasks(targets) hits them too).
		expect(pendingOf(runtime).has("t-newgen"), `新代的 pending 被停活流程删掉了：${[...pendingOf(runtime).keys()]}`).toBeTruthy();
		expect(!pendingOf(runtime).get("t-newgen")!.cancellation.signal.aborted, "新代任务不能被停活时掐掉结果通道").toBeTruthy();
// Restore only "the same generation as the latest roster": disk is gen2 now, so t-old (gen1) is not taken over and even its identity is dropped;
// t-newgen belongs to the latest generation, so it must stay in pending with a usable signal (otherwise it can never settle).
		expect(!pendingOf(runtime).has("t-old"), `旧代任务不该被旧前台接管：${[...pendingOf(runtime).keys()]}`).toBeTruthy();
		expect(!pendingOf(runtime).get("t-newgen")!.cancellation.signal.aborted, "最新代次的任务不能留下已中止的取消信号").toBeTruthy();
// The ledger is byte-identical: on failure the irreversible cleanup must not happen even once.
		const after = ledgerBytes(paths);
		expect(after.tasks, `复核失败后 tasks.json 被改写：${ledgerIds(concurrent!.tasks)} -> ${ledgerIds(after.tasks)}`).toBe(concurrent!.tasks);
		expect(after.assigned, `复核失败后 assigned 账本被改写：${ledgerIds(concurrent!.assigned)} -> ${ledgerIds(after.assigned)}`).toBe(concurrent!.assigned);
		expect(assignedWrites, `失败的停活不许动派活账本，实际写了 ${assignedWrites} 次`).toBe(0);
// That existing ledger record of the new generation must still be there.
		expect(jsonTasks(after.assigned).some((rec) => rec.taskId === "t-newgen"), `新代的账本记录被按名字删了：${ledgerIds(after.assigned)}`).toBeTruthy();
// The new generation is still on the roster on disk, and both ledger records of t-newgen are intact (the stop flow must not wipe them by name).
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
// `stopMemberWork`'s re-check is "read disk once"; the real final validation is inside `commitRosterChange`'s lock.
// Changing the roster in the window right after the re-check passes but before the lock is taken is exactly boss's "between check A and check B".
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
// The roster is not finalized, so the ledger must not change one byte (the old code had already deleted the whole ledger before this step).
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
// Legacy ledger shape: only assigned records (no tasks.json entries, no tasks/<id>.md); it can still be settled after a restart.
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
// In a legacy scene tasks.json may be an empty ledger (the process never wrote it), but the file must exist so `ledgerBytes` can compare byte-for-byte.
		writeFileSync(paths.tasks, JSON.stringify({ version: 1, tasks: [] }));
		const before = ledgerBytes(paths);
		expect(!ledgerIds(before.tasks).includes("t-old"), "前置：旧数据只在 assigned 里，tasks.json 不许有它").toBeTruthy();
		const out = await runtime.fire(["w1"]);
		expect(out.ok, `正常停活必须成功：${out.message}`).toBeTruthy();
// The legacy file has been migrated and cleaned up; the unified ledger must not keep t-old.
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
// After the snapshot is taken (at `lockPausedSessions`) rewrite that on-disk record into a different piece of work: it is no longer what this stop captured.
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

// ---------------------------------------------------------------- Late settlement: during a stop the old task must not write the ledger
// Defect: `settleTaskOutcome` (where assigned/tasks and reports are really written) has no stop guard. The aborted round still
// hands in a done receipt after `release()`, when the ledger may already be cleaned up — the late receipt revives deleted records/bodies.
// The shield is the early precise `cancellation.abort()` by id (`abortPendingStopped`): `executeTaskBody`'s
// `active()` is a double test of "object identity + signal not aborted", so late results are dropped at `if (!active()) return;`.
// Work of the same-named new generation has another taskId, was not aborted, and settles normally.
it("停活：晚到结算不写报告、不发回执、不写账本；同代复核失败后暂停记录仍可恢复", async () => {
	const { StewardRuntime } = runtimeModule;
	const { readTasks } = __load0;
	const { dir, paths, team } = freshProject("roster-late-settle");
	hireMembers(team, paths, [{ name: "o1", codename: "阿欧", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const reportPath = (id: string) => join(paths.reports, `${id}.md`);

// Session A: really runs one order (runTask sticks), and the stop aborts it so that this order's conclusion resolves **late**.
	const receipts: string[] = [];
	const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-late", deliverToBoss: (text) => {
		receipts.push(text);
	} });
	const running = deferred();
	const settled = deferred<{ status: string; text: string; error?: string }>();
// 1st call = the round that was called off (its conclusion arrives late); later rounds (the re-queued one after the re-check failure)
// always stick without answering — this case only verifies "a late answer from an old round must not settle";
// "the re-queued round really runs again" is asserted by the dedicated case below.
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
// Stop-failure path + late answer: abort fails so the "re-check" phase errors (the same-generation member is still on the roster,
// so this paused record must still be recoverable by a new foreground), and the old round resolves only after abort.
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
// Make the old round's late answer really be delivered (by now the ledger re-check has failed and nothing was written).
		await new Promise((resolve) => setTimeout(resolve, 50));
// Late answer: no report is written, no receipt is sent to boss, and no new record is left in the ledger.
		expect(!existsSync(reportPath(task.taskId)), "叫停后晚到的答复不应落盘报告").toBeTruthy();
		expect(receipts.length, `叫停后晚到的答复不应投递回执：${receipts.join(" / ")}`).toBe(0);
		const after = ledgerBytes(paths);
		expect(after.tasks, `晚到结算改写了 tasks.json：${ledgerIds(before.tasks)} -> ${ledgerIds(after.tasks)}`).toBe(before.tasks);
		expect(after.assigned, `晚到结算改写了派活账本：${ledgerIds(before.assigned)} -> ${ledgerIds(after.assigned)}`).toBe(before.assigned);
		expect(!readFileSync(paths.tasks, "utf8").includes("晚到的完工正文"), "晚到答复不得写进派活账本").toBeTruthy();
		expect(!readdirSync(paths.archive).some((name) => name.endsWith(".md")), "失败后不应留下归档").toBeTruthy();
// The paused record stays as-is: it is the recovery clue used by resumeTasks.
		const kept = readTasks(paths).find((rec) => rec.taskId === task.taskId);
		expect(kept, "暂停记录被删掉了，恢复线索丢失").not.toBe(undefined);
		expect(kept!.sessionId === "sess-late" && kept!.target === "o1" && kept!.generation === 1, `暂停记录被改写：${JSON.stringify(kept)}`).toBeTruthy();
// The same-generation member is still on the roster, so this record should be recoverable anyway (only the old task of a same-named new generation must not be, see the case above).
		expect(loadTeam(paths).members.o1?.generation, "同代成员必须仍在册").toBe(1);
	} finally {
		settled.resolve({ status: "failed", text: "", error: "interrupted" });
		await rt.stopAndWait();
	}

// Recovery: a new foreground with the same generation and session id must detect it and finish this paused task.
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

// ---------------------------------------------------------------- roster write failure: the ledger must not move one step
// boss's P0 bullseye: when `saveTeamNow` fails to write, the ledger cleanup (tasks.json / assigned) must not have happened even once.
//
// The injection cannot rely on chmod `paths.team` 0444 — measured under uid 1000, `writeJsonAtomic` still succeeds:
// it "writes `team.json.<pid>.tmp` then renameSync", and overwriting a read-only **file** does not need its write permission (verified by measurement).
// What is really blocked is "creating a new file inside the state directory", and the temp file name is deterministic
// （`src/team/team.ts:59` `const tmp = `${path}.${process.pid}.tmp``），
// So place a **directory** at that path beforehand: exclusive creation (`O_EXCL`) then fails with EEXIST first (the old implementation hit EISDIR from `writeFileSync`):
// Only this single roster submission is blocked; other writable paths (the lock DB under `.pi/steward-locks`) are unaffected.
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
// Roster not written = the whole stop failed; the receipt still reports failure (the other outcome being "written but the ledger was not cleaned up").
		expect(!out.ok, `花名册落盘失败时停活必须报失败，实际：${out.message}`).toBeTruthy();
		expect(!out.message.includes("Ledger cleanup incomplete"), `花名册都没落盘，不许谎称「已生效、账本没清干净」：${out.message}`).toBeTruthy();
		expect(/EEXIST|EISDIR|illegal operation on a directory/.test(out.message), `回执要带上落盘失败的原错，实际：${out.message}`).toBeTruthy();
// Bullseye: both ledgers byte-identical to the pre-stop state (the old implementation deleted them before this point).
		const after = ledgerBytes(paths);
		expect(after.tasks, `花名册落盘失败后 tasks.json 被改写：${ledgerIds(before.tasks)} -> ${ledgerIds(after.tasks)}`).toBe(before.tasks);
		expect(after.assigned, `花名册落盘失败后 assigned 账本被改写：${ledgerIds(before.assigned)} -> ${ledgerIds(after.assigned)}`).toBe(before.assigned);
// The member is not away: on disk and in memory still in office (`commitRosterChange` never reaches those two in-memory sync lines).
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

// ---------------------------------------------------------------- empty-department dissolve / recall: a stale write must report honestly
// Both share one root cause (boss P1): there is a concurrent window after `this.host.reload()` and before the disk write. Someone raises the revision inside it, and
// the old implementation went through `saveTeam()`'s generic merge -> `mergeTeam()` judged stale and then **treated the on-disk roster as authoritative**, so what this call meant to delete
// was overwritten by the on-disk version: the empty department was still there (the `dissolvedDep` mark gone too) and the just-recalled person came back (`recalls` had already been written).
// The receipt still said success = false success. The fix moves the change into `commitRosterChange()`: re-read the latest roster inside the lock and apply there.
//
// The injection point is after `reload()` returns: that is the window itself ("in-memory snapshot in place, nothing written yet"),
// and the concurrent side writes via `withStateLock` + `saveTeamNow` (same shape as `commitRosterChange`), which always pushes the revision past it.

// Final criterion: whether the receipt succeeds or not, the department must really be gone on disk with the dissolve mark left behind.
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
// Fire the manager and keep the department, now empty — this is the "empty department"; the old implementation took that `names.length === 0` branch.
	const emptied = loadTeam(paths);
	fireMembers(emptied, paths, ["d1"]);
	saveTeam(paths, emptied);
	expect(loadTeam(paths).departments.some((dept) => dept.name === "空营"), "前置条件：空部门必须还在盘上").toBeTruthy();
	const revisionBefore = loadTeam(paths).revision;
	let revisionAfterInject = 0;
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	injectAfterReload(runtime, () => {
// Concurrent side: re-read inside the lock, add one person (reporting to boss, not touching the empty camp), write -> the revision is pushed up.
		concurrentWrite(paths, (disk) => {
			hireMembers(disk, paths, [{ name: "x9", codename: "阿叉", role: "worker", department: "" }]);
		});
		revisionAfterInject = loadTeam(paths).revision ?? 0;
	});
	try {
		const out = await runtime.suspendDepartment("空营");
// The injection must really happen after the entry under test's reload and before its disk write, and must really push the revision past it.
		expect(revisionAfterInject, `并发注入必须先把 revision 推高：${revisionBefore} → ${revisionAfterInject}`).toBeGreaterThan((revisionBefore ?? 0));
// The receipt may only be "explicitly failed" or "really succeeded"; "said success while still on disk" is forbidden.
		if (!out.ok) expect(/并发|重试/.test(out.message), `失败回执要写明并发/重试，实际：${out.message}`).toBeTruthy();
		assertDeptDissolved(paths, "空营");
// After settling, memory and disk must agree (no half-write).
		expect(!runtime.team.departments.some((dept) => dept.name === "空营"), `内存里部门也必须没了：${runtime.team.departments.map((d) => d.name).join(",")}`).toBeTruthy();
		expect(runtime.team.members.x9, "并发方加的人不许丢").not.toBe(undefined);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- FIX-4: in-lock commit for recall / department creation / re-appointment
// Defect: all three entry points "mutate memory first, then `save()`"; once another foreground commits in between (revision pushed up),
// `saveTeam()` does a stale merge against the on-disk version — the recall is undone by the on-disk tombstone, and the roles/department index of
// creation / re-appointment are overwritten by old values. All three cases inject one real disk write between "the entry read memory" and "it really writes".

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
// Concurrent side: re-read inside the lock, settle w1's usage and write — the revision definitely passes the snapshot recall holds.
			concurrentWrite(paths, (disk) => {
				disk.members.w1!.usage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 };
			});
			revisionAfterInject = loadTeam(paths).revision ?? 0;
		});
		const out = await runtime.recall("w2");
		expect(out.ok, out.message).toBeTruthy();
		expect(revisionAfterInject, `并发注入必须先把 revision 推高：${revisionBefore} → ${revisionAfterInject}`).toBeGreaterThan(revisionBefore);
// (1) Memory: the member must be in office (the old implementation got undone here by the stale-merged tombstone).
		expect(runtime.team.members.w2, `内存里应已召回 w2，实际 members=${Object.keys(runtime.team.members).join(",")}`).not.toBe(undefined);
		expect(runtime.team.members.w2!.generation, "召回应保留原代次").toBe(1);
// (2) On disk: the member really is in office.
		const disk = loadTeam(paths);
		expect(disk.members.w2, `盘上应已召回 w2，实际 members=${Object.keys(disk.members).join(",")}`).not.toBe(undefined);
		expect(disk.members.w1!.usage?.total, "并发方写的 usage 不能被召回覆盖掉").toBe(3);
// (3) No recall window/tombstone may be left on disk.
		expect(!(disk.recalls ?? []).some((entry) => entry.name === "w2"), `盘上 recalls 仍有 w2 残留：${JSON.stringify((disk.recalls ?? []).map((entry) => entry.name))}`).toBeTruthy();
		expect(disk.tombstones?.w2, `盘上 tombstones 仍有 w2 残留：${JSON.stringify(disk.tombstones)}`).toBe(undefined);
// (4) Restart semantics: reading disk again still shows "away -> back in office after recall".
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
// First let the original manager leave: this leaves a real handover record (vacated) and puts docs into the awaiting-reappointment state.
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
