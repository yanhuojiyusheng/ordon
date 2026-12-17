import { expect, it } from "vitest";
import { withStateLock } from "../../src/project/lock.ts";
import { reportFile, stewardPaths } from "../../src/project/paths.ts";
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
it("M1: two concurrent hire batches cannot both slip past the hard cap", async () => {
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
		{ name: `${tag}1`, codename: `${tag}A`, role: "worker", department: "" },
		{ name: `${tag}2`, codename: `${tag}B`, role: "worker", department: "" },
	];
	const [a, b] = await Promise.all([runtime.hire(batch("a")), runtime.hire(batch("b"))]);
	const admittedCount = [a, b].filter((r) => r.ok && r.status === "admitted").length;
	const refusedCount = [a, b].filter((r) => !r.ok && /hard cap/.test(r.message)).length;
	expect(admittedCount, "exactly one batch of 2 should be admitted under maxTeamSize=2").toBe(1);
	expect(refusedCount, "the concurrent second batch must be rejected by the hard cap").toBe(1);
	expect(Object.keys(loadTeam(paths).members).length, "total roster size must never exceed maxTeamSize=2").toBe(2);
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("M1: the roster changed while a request is pending, so approval rechecks capacity and duplicate names against the roster of that moment", async () => {
	const { StewardRuntime } = runtimeModule;
	const { saveApproval } = await import("../../src/team/approval.ts");
	const dir = mkdtempSync(join(tmpdir(), "steward-m1b-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, Array.from({ length: 10 }, (_, i) => ({ name: `x${i + 1}`, role: "worker", department: "" })));
	saveTeam(paths, team);
	writeFileSync(paths.config, JSON.stringify({ maxTeamSize: 13 }));
	// Seed a legacy pending approval request for 3 members (10+3=13 fits before concurrent growth).
	saveApproval(paths, {
		version: 1,
		id: "hire-m1b-cap",
		kind: "hire",
		status: "pending",
		requestedAt: Date.now(),
		reason: "legacy pending request",
		first: false,
		members: [
			{ name: "z1", codename: "Zed", role: "worker", department: "" },
			{ name: "z2", codename: "Bo", role: "worker", department: "" },
			{ name: "z3", codename: "Cy", role: "worker", department: "" },
		],
	});
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	expect(runtime.pendingApproval(), "a pending request should be loaded from disk").toBeTruthy();

	// While this approval is pending, the other side exhausts the quota (simulating concurrent submits / manual file edits).
	const now = loadTeam(paths);
	hireMembers(now, paths, [{ name: "y1", codename: "Wade", role: "worker", department: "" }]);
	saveTeam(paths, now);

	const result = await runtime.approveHire();
	expect(result.ok, `capacity after the recheck is exceeded, so approval should be refused, got: ${result.message}`).toBe(false);
	expect(/was not approved/.test(result.message), `the refusal should state that the recheck failed: ${result.message}`).toBeTruthy();
	expect(!loadTeam(paths).members["z1"], "the refused members must not appear in the roster").toBeTruthy();
	expect(runtime.pendingApproval(), "a failed recheck must settle the request instead of leaving it hanging").toBe(undefined);
	expect(runtime.lastRequest?.status, "the request should be recorded as rejected").toBe("rejected");
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });

	const again = freshProject("approval-codename-recheck");
	saveApproval(again.paths, {
		version: 1,
		id: "hire-m1b-codename",
		kind: "hire",
		status: "pending",
		requestedAt: Date.now(),
		reason: "legacy pending request",
		first: true,
		members: [{ name: "a", codename: "Max", role: "worker", department: "" }],
	});
	const approvalRuntime = new StewardRuntime({ cwd: again.dir, deliverToBoss: () => {} });
	hireMembers(again.team, again.paths, [{ name: "b", codename: "Max", role: "worker", department: "" }]);
	saveTeam(again.paths, again.team);
	const clash = await approvalRuntime.approveHire();
	expect(!clash.ok && clash.message.includes("Max") && !loadTeam(again.paths).members.a, "a taken codename must block the whole batch").toBeTruthy();
	expect(approvalRuntime.lastRequest?.decidedBy === "recheck" && !approvalRuntime.pendingApproval(), "a codename clash should also record the recheck outcome").toBeTruthy();
	approvalRuntime.stop();
	rmSync(again.dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- M6: usage writes must not overwrite members
it("M6: an older roster written over the disk does not lose members (merge + revision)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-m6-"));
	const paths = stewardPaths(dir);
	const mine = loadTeam(paths);
	hireMembers(mine, paths, [{ name: "w1", codename: "Abe", role: "worker", department: "docs" }]);
	saveTeam(paths, mine);
// The other side (rack / another foreground) also changed the roster meanwhile: one extra member + usage written.
	const other = loadTeam(paths);
	hireMembers(other, paths, [{ name: "w2", codename: "Bo", role: "worker", department: "docs" }]);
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
	expect(merged.members["w2"], "a member just hired on disk got overwritten by an older roster (M6)").not.toBe(undefined);
	expect(merged.members["w1"]!.usage?.total, `usage was overwritten: ${JSON.stringify(merged.members["w1"]!.usage)}`).toBe(120);
	expect(merged.members["w1"], "w1 should still be there").not.toBe(undefined);
	expect((merged.revision ?? 0), `revision should increase: ${diskRevision} → ${merged.revision}`).toBeGreaterThan((diskRevision ?? 0));
// ---- R1/R2: go through the real runtime entry points (fire / recall) instead of staging with saveTeam.
	const { StewardRuntime } = runtimeModule;
	const baseTeam = loadTeam(paths);
	hireMembers(baseTeam, paths, [{ name: "w3", codename: "Cy", role: "worker", department: "" }]);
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
		expect(!disk.members["w3"], `a fired member came back from the dead: members=${Object.keys(disk.members).join(",")}`).toBeTruthy();
		expect(disk.recalls?.some((entry) => entry.name === "w3"), "the recall record of the fired member was dropped entirely").toBeTruthy();
		expect(recallable(disk, "w3"), "a fired member should still be recallable within the 30-minute window").not.toBe(undefined);
		expect(disk.tombstones?.w3, "a tombstone should be persisted by this firing").not.toBe(undefined);
// After a same-generation recall, write the stale in-memory snapshot from "the firing moment" (person deleted, recall record present) back to disk once more:
// the already-recalled same-generation member must not be deleted again (this is exactly the chain where the timestamp heuristic misfires).
		const deletedSnapshot = JSON.parse(JSON.stringify(disk));
		const back = await r1.recall("w3");
		expect(back.ok, back.message).toBeTruthy();
		const gen = loadTeam(paths).members["w3"]?.generation ?? 1;
		r1.team = JSON.parse(JSON.stringify(deletedSnapshot)); // swap the old object back by hand: simulating a save built on a stale snapshot
		r1.save();
		disk = loadTeam(paths);
		expect(disk.members["w3"]?.generation, `a recalled member of the same generation was deleted or demoted by the stale snapshot: ${JSON.stringify(disk.members["w3"])}`).toBe(gen);
		expect(!(disk.recalls ?? []).some((entry) => entry.name === "w3"), "an on-duty member should no longer sit in the recall window").toBeTruthy();
	} finally {
		r1.stop();
	}

// R2 (fails on the old behaviour): during the stop a same-named new generation appears on disk (concurrent rehire). The in-lock re-check must fail explicitly,
// write not a single byte, and the new-generation member on disk must still be there.
	const r2Dir = mkdtempSync(join(tmpdir(), "steward-m6-r2-"));
	const r2Paths = stewardPaths(r2Dir);
	const r2Base = loadTeam(r2Paths);
	hireMembers(r2Base, r2Paths, [{ name: "w4", codename: "Di", role: "worker", department: "" }]);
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
			hireMembers(racing, r2Paths, [{ name: "w4", codename: "Dio", role: "worker", department: "" }]);
			saveTeam(r2Paths, racing);
		}
		return team;
	};
	try {
		const out = await r2.fire(["w4"]);
		expect(!out.ok, `the in-lock recheck should fail explicitly, got: ${out.message}`).toBeTruthy();
		expect(/Roster changed/.test(out.message), `the failure should state that the roster changed: ${out.message}`).toBeTruthy();
		expect(loadTeam(r2Paths).members["w4"]?.generation, "the concurrent rehire's new generation must not be deleted by this firing").toBe(2);
	} finally {
		r2.stop();
		rmSync(r2Dir, { recursive: true, force: true });
	}
	rmSync(dir, { recursive: true, force: true });
});

it("roster: usage events update the same-generation member actually persisted", () => {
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
		expect(member.usage?.total === 60 && member.cost === 0.2, "usage and cost should be persisted from the latest event").toBeTruthy();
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
				reportPath: join(paths.root, "deliverables", `${t.taskId}.md`),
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
it("stop: when the roster is already persisted but ledger cleanup fails, memory must stay in sync and recall/archive still actually work", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-cleanup-fail");
	hireMembers(team, paths, [{ name: "k1", codename: "Kai", role: "worker", department: "" }]);
	saveTeam(paths, team);
// Before the stop the member has one in-flight record on disk, so the cleanup phase always reaches `mutateAssignedTasks` (the injection point).
	seedLedger(
		paths,
		[],
		[{ taskId: "t-k1", target: "k1", assigner: "boss", assignerLabel: "boss", text: "work in flight", state: "active", createdAt: 1, reportPath: join(paths.root, "deliverables", "t-k1.md") }],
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
			cleanupError = new Error("the ledger is being rewritten by another process");
			throw cleanupError;
		}
		return realMutate(mutate as never, options as never);
	}) as unknown as typeof realMutate;
	try {
		await runtime.start?.();
		const out = await runtime.fire(["k1"]);
// The roster really is persisted: the receipt must be a success, but it must tell boss plainly that the ledger was not cleaned up.
		expect(out.ok, `the receipt must not report failure once the roster is persisted, got: ${out.message}`).toBeTruthy();
		expect(cleanupError, "precondition: the cleanup step should really have thrown").not.toBe(undefined);
		expect(out.message.includes("Ledger cleanup incomplete"), `the receipt must surface the cleanup failure, got: ${out.message}`).toBeTruthy();
		expect(out.message.includes("the ledger is being rewritten by another process"), `the receipt should carry the original error, got: ${out.message}`).toBeTruthy();
// On disk: the member is away and on the recall list (the evidence that it really happened).
		const disk = loadTeam(paths);
		expect(disk.members.k1, "precondition: k1 should already be suspended on disk").toBe(undefined);
		expect(recallable(disk, "k1") !== undefined || (disk.recalls ?? []).some((entry) => entry.name === "k1"), "precondition: a recall record for k1 should remain on disk").toBeTruthy();
// Memory must agree with disk (the bullseye of this case): **no reload**, assert on the current in-memory state directly.
// The old implementation threw the error out of the lock here and skipped `Object.assign` and `markRosterSaved()`,
// leaving "away on disk, in office in memory", and recall/archive/dispatch all follow memory — a permanent fork.
		expect(runtime.team.members.k1, "k1 must also be suspended in memory (otherwise recall/archive/dispatch take the wrong path)").toBe(undefined);
		const recalled = await runtime.recall("k1");
		expect(recalled.ok, `recall must still work after a cleanup failure, got: ${recalled.message}`).toBeTruthy();
		expect(runtime.team.members.k1, "after recalling, k1 should be back on duty").not.toBe(undefined);
		expect(loadTeam(paths).members.k1, "after recalling, k1 should also be on duty on disk").not.toBe(undefined);
	} finally {
		tasksOf(runtime).mutateAssignedTasks = realMutate;
		await runtime.stopAndWait?.();
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("stop: a same-name member is rehired as a new generation and the recheck fails, so both ledgers must stay byte-identical (the new generation's work must not be deleted by name)", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-stop-newgen");
	hireMembers(team, paths, [{ name: "v5", codename: "Ed", role: "worker", department: "" }]);
	saveTeam(paths, team);
	seedLedger(
		paths,
		[{ taskId: "t-old", target: "v5", text: "work of the old generation", sender: "boss", generation: 1, acceptedAt: 1 }],
		[{ taskId: "t-old", target: "v5", assigner: "boss", assignerLabel: "boss", text: "work of the old generation", state: "active", createdAt: 1, reportPath: join(paths.root, "deliverables", "t-old.md"), generation: 1 }],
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
			hireMembers(other, paths, [{ name: "v5", codename: "Edo", role: "worker", department: "" }]);
			saveTeam(paths, other);
			seedLedger(
				paths,
				[{ taskId: "t-new", target: "v5", text: "work of the new generation", sender: "boss", generation: 2, acceptedAt: 2 }],
				[{ taskId: "t-new", target: "v5", assigner: "boss", assignerLabel: "boss", text: "work of the new generation", state: "active", createdAt: 2, reportPath: join(paths.root, "deliverables", "t-new.md"), generation: 2 }],
			);
			concurrent = ledgerBytes(paths);
		});
		const out = await runtime.fire(["v5"]);
		expect(!out.ok, `stopping must fail explicitly for a same-name new generation, got: ${out.message}`).toBeTruthy();
		expect(out.message.includes("Roster changed"), `the failure should state that the roster changed: ${out.message}`).toBeTruthy();
		const after = ledgerBytes(paths);
// Re-check fails: the roster is untouched, and both ledgers must stay byte-identical to "the moment the concurrent change landed".
		expect(after.tasks, `tasks.json was rewritten after a failed recheck: ${ledgerIds(concurrent!.tasks)} -> ${ledgerIds(after.tasks)}`).toBe(concurrent!.tasks);
		expect(after.assigned, `the assigned ledger was rewritten after a failed recheck: ${ledgerIds(concurrent!.assigned)} -> ${ledgerIds(after.assigned)}`).toBe(concurrent!.assigned);
// Not a single order dispatched by the new generation may be lost (the old code bulk-deletes records with target=v5 by name).
		expect(ledgerIds(after.tasks).includes("t-new"), `the work just dispatched to the new generation was deleted from tasks.json: ${ledgerIds(after.tasks)}`).toBeTruthy();
		expect(ledgerIds(after.assigned).includes("t-new"), `the work just dispatched to the new generation was deleted by name: ${ledgerIds(after.assigned)}`).toBeTruthy();
		expect(loadTeam(paths).members.v5?.generation, "the new-generation member must still be on the roster").toBe(2);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("stop: the department only changed (same generation) and the recheck fails, so the member stays on duty and both ledgers stay byte-identical", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-stop-dept");
	hireMembers(team, paths, [
		{ name: "dm", codename: "Nel", role: "manager", department: "unit-e" },
		{ name: "dw", codename: "Eve", role: "worker", department: "unit-e" },
	]);
	saveTeam(paths, team);
	seedLedger(
		paths,
		[{ taskId: "t-w", target: "dw", text: "work of unit-e", sender: "boss", generation: 1, acceptedAt: 1 }],
		[{ taskId: "t-w", target: "dw", assigner: "boss", assignerLabel: "boss", text: "work of unit-e", state: "active", createdAt: 1, reportPath: join(paths.root, "deliverables", "t-w.md"), generation: 1 }],
	);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const before = ledgerBytes(paths);
	try {
		injectAtLock(runtime, () => {
			const other = loadTeam(paths);
			other.members.dw!.department = "unit-f";
			saveTeam(paths, other);
		});
		const out = await runtime.fire(["dw"]);
		expect(!out.ok, `stopping must fail explicitly when only the department changed, got: ${out.message}`).toBeTruthy();
		expect(out.message.includes("Roster changed"), `the failure should state that the roster changed: ${out.message}`).toBeTruthy();
// The member is still in office: not one of its orders may be missing (the old code leaves "person here, work gone").
		expect(loadTeam(paths).members.dw, "the member must still be on the roster after a failed recheck").not.toBe(undefined);
		const after = ledgerBytes(paths);
		expect(after.tasks, `the member is on duty but tasks.json was emptied: ${ledgerIds(after.tasks)}`).toBe(before.tasks);
		expect(after.assigned, `the member is on duty but the assigned ledger was emptied: ${ledgerIds(after.assigned)}`).toBe(before.assigned);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("stop: a whole department is suspended and the recheck fails, so members stay on duty and both ledgers stay byte-identical", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-stop-suspend");
	hireMembers(team, paths, [
		{ name: "sm", codename: "Nel", role: "manager", department: "unit-c" },
		{ name: "sw", codename: "Cy", role: "worker", department: "unit-c" },
	]);
	saveTeam(paths, team);
	seedLedger(
		paths,
		[{ taskId: "t-s", target: "sw", text: "work of unit-c", sender: "boss", generation: 1, acceptedAt: 1 }],
		[{ taskId: "t-s", target: "sw", assigner: "boss", assignerLabel: "boss", text: "work of unit-c", state: "active", createdAt: 1, reportPath: join(paths.root, "deliverables", "t-s.md"), generation: 1 }],
	);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const before = ledgerBytes(paths);
	try {
		injectAtLock(runtime, () => {
			const other = loadTeam(paths);
			other.members.sw!.department = "unit-d";
			saveTeam(paths, other);
		});
		const out = await runtime.suspendDepartment("unit-c", "concurrency test");
		expect(!out.ok, `the batch suspension recheck must fail explicitly, got: ${out.message}`).toBeTruthy();
		expect(out.message.includes("Roster changed"), `the failure should state that the roster changed: ${out.message}`).toBeTruthy();
		expect(loadTeam(paths).members.sw, "the suspended member must still be on the roster after a failed recheck").not.toBe(undefined);
		const after = ledgerBytes(paths);
		expect(after.tasks, `the member is on duty but tasks.json was emptied: ${ledgerIds(after.tasks)}`).toBe(before.tasks);
		expect(after.assigned, `the member is on duty but the assigned ledger was emptied: ${ledgerIds(after.assigned)}`).toBe(before.assigned);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("stop: a failed recheck must not leave an orphan archive (no new *.md under archive/)", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-stop-archive");
	hireMembers(team, paths, [{ name: "v2", codename: "Bo", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		const before = archiveMarkdown(paths);
		injectAtLock(runtime, () => {
			const other = loadTeam(paths);
			fireMembers(other, paths, ["v2"]);
			hireMembers(other, paths, [{ name: "v2", codename: "Bobo", role: "worker", department: "" }]);
			saveTeam(paths, other);
		});
		const out = await runtime.fire(["v2"]);
		expect(!out.ok, `the recheck must fail explicitly, got: ${out.message}`).toBeTruthy();
		const after = archiveMarkdown(paths);
		expect(after.length, `the failed stop left an orphan archive under archive/: added ${after.filter((name) => !before.includes(name)).join(", ")}`).toBe(before.length);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("stop: /steward stop semantics do not regress, and after a real stop that member's records are really gone from both ledgers", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-stop-clean");
	hireMembers(team, paths, [
		{ name: "w1", codename: "Yan", role: "worker", department: "" },
		{ name: "w2", codename: "Ivy", role: "worker", department: "" },
	]);
	saveTeam(paths, team);
	seedLedger(
		paths,
		[
			{ taskId: "t-a", target: "w1", text: "w1's work", sender: "boss", generation: 1, acceptedAt: 1 },
			{ taskId: "t-b", target: "w2", text: "w2's work", sender: "boss", generation: 1, acceptedAt: 2 },
		],
		[
			{ taskId: "t-a", target: "w1", assigner: "boss", assignerLabel: "boss", text: "w1's work", state: "active", createdAt: 1, reportPath: join(paths.root, "deliverables", "t-a.md"), generation: 1 },
			{ taskId: "t-b", target: "w2", assigner: "boss", assignerLabel: "boss", text: "w2's work", state: "active", createdAt: 2, reportPath: join(paths.root, "deliverables", "t-b.md"), generation: 1 },
		],
	);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		const out = await runtime.stopWork("w1");
		expect(out.ok, `stopping w1 should succeed: ${out.message}`).toBeTruthy();
		const after = ledgerBytes(paths);
		expect(!ledgerIds(after.tasks).includes("t-a"), `t-a is still in tasks.json after the stop: ${ledgerIds(after.tasks)}`).toBeTruthy();
		expect(!ledgerIds(after.assigned).includes("t-a"), `t-a is still in the assigned ledger after the stop: ${ledgerIds(after.assigned)}`).toBeTruthy();
// Another member's work must not be dragged in.
		expect(ledgerIds(after.tasks).includes("t-b"), `stopping w1 wrongly deleted w2's work: ${ledgerIds(after.tasks)}`).toBeTruthy();
		expect(ledgerIds(after.assigned).includes("t-b"), `stopping w1 wrongly deleted w2's work: ${ledgerIds(after.assigned)}`).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("stop: after a failed recheck a same-generation running task must go back to pending with a reset cancel signal (memory must not empty before disk)", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-quiesce");
	hireMembers(team, paths, [{ name: "w1", codename: "Yan", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const running = deferred();
	const hold = deferred();
	runtime.pool.runTask = async () => {
		running.resolve();
		await hold.promise;
		return { status: "done", text: "finished" };
	};
	runtime.pool.insert = async () => "";
	try {
		const created = await runtime.createTask("w1", "task A");
		await running.promise;
		expect(pendingOf(runtime).has(created.taskId), "precondition: after a normal dispatch the task should be in pending").toBeTruthy();
// The stop phase throws (abort fails), so the re-check is never reached — exactly the counter-example path boss m03054 pointed at.
		runtime.pool.abort = async () => {
			throw new Error("abort failed");
		};
		const out = await runtime.fire(["w1"]);
		expect(!out.ok, `stopping must fail explicitly when abort fails: ${out.message}`).toBeTruthy();
		expect(out.message.includes("Could not confirm all stopped"), `the failure should state that the stop was unconfirmed: ${out.message}`).toBeTruthy();
// Key criterion: memory must not go empty before disk.
		expect(pendingOf(runtime).has(created.taskId), `the same-generation task must be put back into pending after a failed recheck: ${[...pendingOf(runtime).keys()]}`).toBeTruthy();
		expect(!pendingOf(runtime).get(created.taskId)!.cancellation.signal.aborted, "a task put back into pending must get a fresh cancel signal (otherwise it can never settle)").toBeTruthy();
		const assigned: Array<{ taskId: string; state?: string }> =
			JSON.parse(readFileSync(paths.tasks, "utf8")).tasks ?? [];
		expect(assigned.some((rec) => rec.taskId === created.taskId && (rec.state === "active" || rec.state === "queued")), `the task on disk should still be unsettled: ${JSON.stringify(assigned.map((r) => [r.taskId, r.state]))}`).toBeTruthy();
// Same-generation tasks may continue in the current process: release the stuck runTask and let it finish and settle normally.
		runtime.pool.abort = async () => {};
		hold.resolve();
		await runtime.settlePending(5000);
		const finished = await runtime.finishTask("boss", created.taskId);
		expect(finished.ok, `the same-generation task must be able to finish in the current process: ${finished.message ?? ""}`).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("stop: after a failed recheck the same-generation task really runs again instead of hanging in pending as a zombie", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-quiesce-rerun");
	hireMembers(team, paths, [{ name: "r1", codename: "Ray", role: "worker", department: "" }]);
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
			return { status: "done", text: "text of the round that was called off" };
		}
		return { status: "done", text: "text after requeueing" };
	};
	runtime.pool.insert = async () => "";
	let taskId = "";
	try {
		const created = await runtime.createTask("r1", "task A");
		taskId = created.taskId;
		await first.promise;
		const oldPending = pendingOf(runtime).get(taskId);
// The stop phase throws (abort fails) -> the re-check-failure catch branch runs, and `recoverQuiesced` is called there.
		runtime.pool.abort = async () => {
			throw new Error("abort failed");
		};
		const out = await runtime.fire(["r1"]);
		expect(!out.ok, `stopping must fail explicitly when abort fails: ${out.message}`).toBeTruthy();
// Recovery must use a **new task identity**: a different object and a fresh signal (an implementation that swaps cancellation in place fails both checks).
		expect(pendingOf(runtime).has(taskId), `the same-generation task must be requeued after a failed recheck: ${[...pendingOf(runtime).keys()]}`).toBeTruthy();
		expect(pendingOf(runtime).get(taskId), "the recovery must requeue under a new task identity, never shove the old object back into pending").not.toBe(oldPending);
		expect(!pendingOf(runtime).get(taskId)!.cancellation.signal.aborted, "a requeued task must carry a fresh cancel signal").toBeTruthy();
// Release the called-off round (its late conclusion must be dropped), then the re-queued round must really run.
		runtime.pool.abort = async () => {};
		hold.resolve();
		await runtime.settlePending(5000);
		expect(prompts.length, `the same-generation task must really run again after a failed recheck, only ${prompts.length} round(s) ran`).toBe(2);
		const report = readFileSync(reportFile(paths, taskId, "r1"), "utf8");
		expect(report.includes("text after requeueing"), `the report should come from the requeued round: ${report}`).toBeTruthy();
		expect(!report.includes("text of the round that was called off"), `a late reply from the round that was called off must not settle: ${report}`).toBeTruthy();
		const finished = await runtime.finishTask("boss", taskId);
		expect(finished.ok, `the task that ran again should finish normally: ${finished.message ?? ""}`).toBeTruthy();
		expect(receipts.length, "the task that ran again should send a receipt to boss (otherwise it never settled)").toBeGreaterThan(0);
	} finally {
		hold.resolve();
		await runtime.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("stop: a failed recheck never adopts a same-name new generation's tasks (only work of the snapshot generation goes back)", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-quiesce-newgen");
	hireMembers(team, paths, [{ name: "v5", codename: "Ed", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const running = deferred();
	const hold = deferred();
	runtime.pool.runTask = async () => {
		running.resolve();
		await hold.promise;
		return { status: "done", text: "finished" };
	};
	runtime.pool.insert = async () => "";
	try {
		const created = await runtime.createTask("v5", "work of the old generation");
		await running.promise;
		expect(pendingOf(runtime).has(created.taskId), "precondition: the old-generation task is in pending").toBeTruthy();
// During the stop another foreground rehires v5 as gen2 and the new generation dispatches one order too.
		const other = loadTeam(paths);
		fireMembers(other, paths, ["v5"]);
		hireMembers(other, paths, [{ name: "v5", codename: "Edo", role: "worker", department: "" }]);
		saveTeam(paths, other);
		const next = loadTeam(paths);
		expect((next.members.v5?.generation ?? 1), `the new generation should be gen2: ${next.members.v5?.generation}`).toBe(2);
		const newTaskId = "t-newgen";
		seedLedger(
			paths,
			[{ taskId: newTaskId, target: "v5", text: "work of the new generation", sender: "boss", generation: 2, acceptedAt: 2 }],
			[
				{ taskId: created.taskId, target: "v5", assigner: "boss", assignerLabel: "boss", text: "work of the old generation", state: "active", createdAt: 1, reportPath: join(paths.root, "deliverables", `${created.taskId}.md`), generation: 1 },
				{ taskId: newTaskId, target: "v5", assigner: "boss", assignerLabel: "boss", text: "work of the new generation", state: "active", createdAt: 2, reportPath: join(paths.root, "deliverables", `${newTaskId}.md`), generation: 2 },
			],
		);
		runtime.pool.abort = async () => {
			throw new Error("abort failed");
		};
		const out = await runtime.fire(["v5"]);
		expect(!out.ok, `stopping must fail explicitly: ${out.message}`).toBeTruthy();
// The old generation's (the snapshot's) work comes back; the current process must still be able to finish it.
		expect(pendingOf(runtime).has(created.taskId), `the same-generation task should go back into pending: ${[...pendingOf(runtime).keys()]}`).toBeTruthy();
		expect(!pendingOf(runtime).get(created.taskId)!.cancellation.signal.aborted, "a task put back must carry a usable cancel signal").toBeTruthy();
// The new generation's task must never be taken over by this old foreground.
		expect(!pendingOf(runtime).has(newTaskId), `the new generation's task must not be adopted by the old-generation stop flow: ${[...pendingOf(runtime).keys()]}`).toBeTruthy();
		hold.resolve();
		runtime.pool.abort = async () => {};
		await runtime.settlePending(5000);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("stop: when a same-name new generation already sits in pending within the window, stop by id exactly and neither the new generation's pending nor its ledger record may change after a failure", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-stop-newgen-pending");
	hireMembers(team, paths, [{ name: "w1", codename: "Yan", role: "worker", department: "" }]);
	saveTeam(paths, team);
	seedLedger(
		paths,
		[{ taskId: "t-old", target: "w1", text: "work of the old generation", sender: "boss", generation: 1, acceptedAt: 1 }],
		[{ taskId: "t-old", target: "w1", assigner: "boss", assignerLabel: "boss", text: "work of the old generation", state: "active", createdAt: 1, reportPath: join(paths.root, "deliverables", "t-old.md") }],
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
			hireMembers(other, paths, [{ name: "w1", codename: "Yano", role: "worker", department: "" }]);
			saveTeam(paths, other);
// The old generation's work is in pending right now too (registered before the stop).
			pendingOf(runtime).set("t-old", {
				taskId: "t-old",
				target: "w1",
				text: "work of the old generation",
				sender: "boss",
				generation: 1,
				acceptedAt: 1,
				cancellation: new AbortController(),
			} as unknown as QueuedTask);
// The new generation has already registered one pending entry (`stoppingMembers` blocks new dispatches but not entries registered before the stop).
			pendingOf(runtime).set("t-newgen", {
				taskId: "t-newgen",
				target: "w1",
				text: "work of the new generation",
				sender: "boss",
				generation: 2,
				acceptedAt: 2,
				cancellation: new AbortController(),
			} as unknown as QueuedTask);
			seedLedger(
				paths,
				[{ taskId: "t-newgen", target: "w1", text: "work of the new generation", sender: "boss", generation: 2, acceptedAt: 2 }],
				[
					{ taskId: "t-old", target: "w1", assigner: "boss", assignerLabel: "boss", text: "work of the old generation", state: "active", createdAt: 1, reportPath: join(paths.root, "deliverables", "t-old.md") },
					{ taskId: "t-newgen", target: "w1", assigner: "boss", assignerLabel: "boss", text: "work of the new generation", state: "active", createdAt: 2, reportPath: join(paths.root, "deliverables", "t-newgen.md") },
				],
			);
			concurrent = ledgerBytes(paths);
		});
		const out = await runtime.fire(["w1"]);
		expect(!out.ok, `stopping must fail explicitly for a same-name new generation: ${out.message}`).toBeTruthy();
		expect(out.message.includes("Roster changed"), `the failure should state that the roster changed: ${out.message}`).toBeTruthy();
// Not one new-generation pending entry may be aborted by name (the old code's cancelTasks(targets) hits them too).
		expect(pendingOf(runtime).has("t-newgen"), `the new generation's pending entry was deleted by the stop flow: ${[...pendingOf(runtime).keys()]}`).toBeTruthy();
		expect(!pendingOf(runtime).get("t-newgen")!.cancellation.signal.aborted, "the new generation's task must not lose its result channel when stopping").toBeTruthy();
// Restore only "the same generation as the latest roster": disk is gen2 now, so t-old (gen1) is not taken over and even its identity is dropped;
// t-newgen belongs to the latest generation, so it must stay in pending with a usable signal (otherwise it can never settle).
		expect(!pendingOf(runtime).has("t-old"), `the old-generation task must not be adopted by the old foreground: ${[...pendingOf(runtime).keys()]}`).toBeTruthy();
		expect(!pendingOf(runtime).get("t-newgen")!.cancellation.signal.aborted, "the latest generation's task must not be left with an aborted cancel signal").toBeTruthy();
// The ledger is byte-identical: on failure the irreversible cleanup must not happen even once.
		const after = ledgerBytes(paths);
		expect(after.tasks, `tasks.json was rewritten after a failed recheck: ${ledgerIds(concurrent!.tasks)} -> ${ledgerIds(after.tasks)}`).toBe(concurrent!.tasks);
		expect(after.assigned, `the assigned ledger was rewritten after a failed recheck: ${ledgerIds(concurrent!.assigned)} -> ${ledgerIds(after.assigned)}`).toBe(concurrent!.assigned);
		expect(assignedWrites, `a failed stop must not touch the dispatch ledger, but wrote it ${assignedWrites} time(s)`).toBe(0);
// That existing ledger record of the new generation must still be there.
		expect(jsonTasks(after.assigned).some((rec) => rec.taskId === "t-newgen"), `the new generation's ledger record was deleted by name: ${ledgerIds(after.assigned)}`).toBeTruthy();
// The new generation is still on the roster on disk, and both ledger records of t-newgen are intact (the stop flow must not wipe them by name).
		const onDisk = loadTeam(paths);
		expect(onDisk.members.w1?.generation, `the new-generation w1 on disk must still be on the roster as gen2: ${onDisk.members.w1?.generation}`).toBe(2);
		expect(jsonTasks(after.tasks).some((rec) => rec.taskId === "t-newgen"), `the new generation's pending ledger record was deleted by name: ${ledgerIds(after.tasks)}`).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("stop: the roster changes in the window after the recheck passed but before the in-lock commit, so the ledger must still stay untouched (cleanup must come after the in-lock commit)", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-stop-late-write");
	hireMembers(team, paths, [{ name: "w9", codename: "Ix", role: "worker", department: "" }]);
	saveTeam(paths, team);
	seedLedger(
		paths,
		[{ taskId: "t-nine", target: "w9", text: "Ix's work", sender: "boss", generation: 1, acceptedAt: 1 }],
		[{ taskId: "t-nine", target: "w9", assigner: "boss", assignerLabel: "boss", text: "Ix's work", state: "active", createdAt: 1, reportPath: join(paths.root, "deliverables", "t-nine.md") }],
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
				hireMembers(other, paths, [{ name: "w9", codename: "Ixo", role: "worker", department: "" }]);
				saveTeam(paths, other);
				concurrent = ledgerBytes(paths);
			}
			return snapshot;
		};
		const out = await runtime.fire(["w9"]);
		expect(!out.ok, `the final in-lock check must block this suspension: ${out.message}`).toBeTruthy();
		expect(out.message.includes("Roster changed"), `the failure should state that the roster changed: ${out.message}`).toBeTruthy();
		const after = ledgerBytes(paths);
// The roster is not finalized, so the ledger must not change one byte (the old code had already deleted the whole ledger before this step).
		expect(after.tasks, `tasks.json was rewritten after a failed in-lock check: ${ledgerIds(concurrent!.tasks)} -> ${ledgerIds(after.tasks)}`).toBe(concurrent!.tasks);
		expect(after.assigned, `the assigned ledger was rewritten after a failed in-lock check: ${ledgerIds(concurrent!.assigned)} -> ${ledgerIds(after.assigned)}`).toBe(concurrent!.assigned);
		expect(assignedWrites, `a failed in-lock check must not touch the dispatch ledger, but wrote it ${assignedWrites} time(s)`).toBe(0);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("stop success: legacy data that only has assigned records and no journal must also be cleared by the stop", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-stop-old-assigned");
	hireMembers(team, paths, [{ name: "w1", codename: "Yan", role: "worker", department: "" }]);
	saveTeam(paths, team);
// Legacy ledger shape: only assigned records (no tasks.json entries, no tasks/<id>.md); it can still be settled after a restart.
	writeFileSync(paths.assignedTasks, JSON.stringify({
		version: 1,
		tasks: [{
			taskId: "t-old",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "edit A",
			state: "active",
			createdAt: 1,
			reportPath: join(paths.root, "deliverables", "t-old.md"),
		}],
	}));
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		tasksOf(runtime).loadAssignedTasks();
		expect(runtime.assignedTasksOf("w1").some((rec) => rec.taskId === "t-old"), "precondition: the legacy assigned record must already be loaded into memory").toBeTruthy();
// In a legacy scene tasks.json may be an empty ledger (the process never wrote it), but the file must exist so `ledgerBytes` can compare byte-for-byte.
		writeFileSync(paths.tasks, JSON.stringify({ version: 1, tasks: [] }));
		const before = ledgerBytes(paths);
		expect(!ledgerIds(before.tasks).includes("t-old"), "precondition: the legacy data lives only in assigned, tasks.json must not contain it").toBeTruthy();
		const out = await runtime.fire(["w1"]);
		expect(out.ok, `a normal stop should succeed: ${out.message}`).toBeTruthy();
// The legacy file has been migrated and cleaned up; the unified ledger must not keep t-old.
		expect(!existsSync(paths.assignedTasks), "after the migration cleanup the legacy assigned-tasks.json should be gone").toBeTruthy();
		expect(!ledgerIds(readFileSync(paths.tasks, "utf8")).includes("t-old"), `tasks.json must not contain the legacy record, but it does: ${ledgerIds(readFileSync(paths.tasks, "utf8"))}`).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("stop success: an assigned record rewritten during the stop window (identity mismatch) must not be deleted", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-stop-identity");
	hireMembers(team, paths, [{ name: "w1", codename: "Yan", role: "worker", department: "" }]);
	saveTeam(paths, team);
	writeFileSync(paths.assignedTasks, JSON.stringify({
		version: 1,
		tasks: [{
			taskId: "t-old",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "edit A",
			state: "active",
			createdAt: 1,
			reportPath: join(paths.root, "deliverables", "t-old.md"),
		}],
	}));
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		tasksOf(runtime).loadAssignedTasks();
// After the snapshot is taken (at `lockPausedSessions`) rewrite that on-disk record into a different piece of work: it is no longer what this stop captured.
		injectAtLock(runtime, () => {
			const raw = JSON.parse(readFileSync(paths.assignedTasks, "utf8"));
			raw.tasks[0].text = "edit B (rewritten during the stop window)";
			writeFileSync(paths.assignedTasks, JSON.stringify(raw));
		});
		const out = await runtime.fire(["w1"]);
			expect(out.ok, `a normal stop should succeed: ${out.message}`).toBeTruthy();
		const after = jsonTasks(readFileSync(paths.assignedTasks, "utf8"));
		const live = after.find((rec) => rec.taskId === "t-old");
		expect(live, `a record with a mismatched identity was deleted by mistake: ${JSON.stringify(after.map((rec) => rec.taskId))}`).not.toBe(undefined);
		expect(live!.text, `the record kept should be the one rewritten in the window: ${live!.text}`).toBe("edit B (rewritten during the stop window)");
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
it("stop: a late settlement writes no report, sends no receipt and touches no ledger; paused records can still be recovered after a same-generation recheck failure", async () => {
	const { StewardRuntime } = runtimeModule;
	const { readTasks } = __load0;
	const { dir, paths, team } = freshProject("roster-late-settle");
	hireMembers(team, paths, [{ name: "o1", codename: "Otis", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const reportPath = (id: string) => reportFile(paths, id, "o1");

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
			setImmediate(() => settled.resolve({ status: "done", text: "late finished text" }));
			throw new Error("abort hung");
		}
		settled.resolve({ status: "done", text: "late finished text" });
		await new Promise((resolve) => setImmediate(resolve));
	}) as unknown as typeof rt.pool.abort;
	let task: Awaited<ReturnType<typeof rt.createTask>>;
	try {
		task = await rt.createTask("o1", "task of the old generation");
		await running.promise;
		const before = ledgerBytes(paths);
		const out = await rt.fire(["o1"]);
		expect(!out.ok, `an error in the stop phase must fail explicitly, got: ${out.message}`).toBeTruthy();
		expect(out.message.includes("Could not confirm all stopped"), `the failure should state that the stop was unconfirmed: ${out.message}`).toBeTruthy();
// Make the old round's late answer really be delivered (by now the ledger re-check has failed and nothing was written).
		await new Promise((resolve) => setTimeout(resolve, 50));
// Late answer: no report is written, no receipt is sent to boss, and no new record is left in the ledger.
		expect(!existsSync(reportPath(task.taskId)), "a late reply after being called off should not persist a report").toBeTruthy();
		expect(receipts.length, `a late reply after being called off should not deliver a receipt: ${receipts.join(" / ")}`).toBe(0);
		const after = ledgerBytes(paths);
		expect(after.tasks, `a late settlement rewrote tasks.json: ${ledgerIds(before.tasks)} -> ${ledgerIds(after.tasks)}`).toBe(before.tasks);
		expect(after.assigned, `a late settlement rewrote the dispatch ledger: ${ledgerIds(before.assigned)} -> ${ledgerIds(after.assigned)}`).toBe(before.assigned);
		expect(!readFileSync(paths.tasks, "utf8").includes("late finished text"), "a late reply must not be written into the dispatch ledger").toBeTruthy();
		expect(!readdirSync(paths.archive).some((name) => name.endsWith(".md")), "a failure should leave no archive behind").toBeTruthy();
// The paused record stays as-is: it is the recovery clue used by resumeTasks.
		const kept = readTasks(paths).find((rec) => rec.taskId === task.taskId);
		expect(kept, "the paused record was deleted, so the recovery trail is lost").not.toBe(undefined);
		expect(kept!.sessionId === "sess-late" && kept!.target === "o1" && kept!.generation === 1, `the paused record was rewritten: ${JSON.stringify(kept)}`).toBeTruthy();
// The same-generation member is still on the roster, so this record should be recoverable anyway (only the old task of a same-named new generation must not be, see the case above).
		expect(loadTeam(paths).members.o1?.generation, "the same-generation member must still be on the roster").toBe(1);
	} finally {
		settled.resolve({ status: "failed", text: "", error: "interrupted" });
		await rt.stopAndWait();
	}

// Recovery: a new foreground with the same generation and session id must detect it and finish this paused task.
	const rt2 = new StewardRuntime({ cwd: dir, sessionId: "sess-late", deliverToBoss: () => {} });
	rt2.pool.runTask = async () => ({ status: "done", text: "text finished after recovery" });
	try {
		expect(rt2.hasPausedTasks(), "after a failed stop the paused record must still be detectable").toBeTruthy();
		expect(rt2.resumeTasks(), `should resume 1 paused task, got ${rt2.resumeTasks()}`).toBe(1);
		await rt2.settlePending(2000);
		expect(readFileSync(reportPath(task.taskId), "utf8").includes("text finished after recovery"), "after recovery the report should be written normally").toBeTruthy();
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
it("stop: when the roster write fails nothing is deleted from the ledger and the member stays on duty both on disk and in memory", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-stop-team-save-fail");
	hireMembers(team, paths, [{ name: "k1", codename: "Kai", role: "worker", department: "" }]);
	saveTeam(paths, team);
	seedLedger(
		paths,
		[{ taskId: "t-k1", target: "k1", text: "work in flight", sender: "boss", generation: 1, acceptedAt: 1 }],
		[{ taskId: "t-k1", target: "k1", assigner: "boss", assignerLabel: "boss", text: "work in flight", state: "active", createdAt: 1, reportPath: join(paths.root, "deliverables", "t-k1.md"), generation: 1 }],
	);
	const before = ledgerBytes(paths);
	const generationBefore = loadTeam(paths).members.k1?.generation;
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const blockPath = `${paths.team}.${process.pid}.tmp`;
	try {
		mkdirSync(blockPath);
		const out = await runtime.fire(["k1"]);
// Roster not written = the whole stop failed; the receipt still reports failure (the other outcome being "written but the ledger was not cleaned up").
		expect(!out.ok, `stopping must report failure when the roster write fails, got: ${out.message}`).toBeTruthy();
		expect(!out.message.includes("Ledger cleanup incomplete"), `the roster was not persisted, so it must not claim "applied, but the ledger was not fully cleaned": ${out.message}`).toBeTruthy();
		expect(/EEXIST|EISDIR|illegal operation on a directory/.test(out.message), `the receipt should carry the original write failure, got: ${out.message}`).toBeTruthy();
// Bullseye: both ledgers byte-identical to the pre-stop state (the old implementation deleted them before this point).
		const after = ledgerBytes(paths);
		expect(after.tasks, `tasks.json was rewritten after a failed roster write: ${ledgerIds(before.tasks)} -> ${ledgerIds(after.tasks)}`).toBe(before.tasks);
		expect(after.assigned, `the assigned ledger was rewritten after a failed roster write: ${ledgerIds(before.assigned)} -> ${ledgerIds(after.assigned)}`).toBe(before.assigned);
// The member is not away: on disk and in memory still in office (`commitRosterChange` never reaches those two in-memory sync lines).
		const disk = loadTeam(paths);
		expect(disk.members.k1, "after a failed roster write k1 must still be on duty on disk").not.toBe(undefined);
		expect(disk.members.k1!.generation, `the generation of k1 on disk should not change: ${generationBefore} -> ${disk.members.k1!.generation}`).toBe(generationBefore);
		expect(runtime.team.members.k1, "after a failed roster write k1 must also still be on duty in memory").not.toBe(undefined);
		expect(!(disk.recalls ?? []).some((entry) => entry.name === "k1"), "the roster was not persisted, so no recall record may be left").toBeTruthy();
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
	expect(!still, `the department "${name}" on disk must really be dissolved, but it is still there: ${disk.departments.map((d) => d.name).join(",")}`).toBeTruthy();
	expect(disk.dissolvedDep?.[name], `the dissolvedDep marker "${name}" must be persisted, got: ${JSON.stringify(disk.dissolvedDep)}`).not.toBe(undefined);
};

it("concurrency: dissolving an empty department collides with a stale write, so the receipt must not fake success and the department on disk must really be dissolved", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-empty-dept-stale");
	hireMembers(team, paths, [{ name: "d1", codename: "Dee", role: "manager", department: "empty-camp" }]);
	saveTeam(paths, team);
// Fire the manager and keep the department, now empty — this is the "empty department"; the old implementation took that `names.length === 0` branch.
	const emptied = loadTeam(paths);
	fireMembers(emptied, paths, ["d1"]);
	saveTeam(paths, emptied);
	expect(loadTeam(paths).departments.some((dept) => dept.name === "empty-camp"), "precondition: the empty department must still be on disk").toBeTruthy();
	const revisionBefore = loadTeam(paths).revision;
	let revisionAfterInject = 0;
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	injectAfterReload(runtime, () => {
// Concurrent side: re-read inside the lock, add one person (reporting to boss, not touching the empty camp), write -> the revision is pushed up.
		concurrentWrite(paths, (disk) => {
			hireMembers(disk, paths, [{ name: "x9", codename: "Xi", role: "worker", department: "" }]);
		});
		revisionAfterInject = loadTeam(paths).revision ?? 0;
	});
	try {
		const out = await runtime.suspendDepartment("empty-camp");
// The injection must really happen after the entry under test's reload and before its disk write, and must really push the revision past it.
		expect(revisionAfterInject, `the concurrent inject must bump the revision first: ${revisionBefore} → ${revisionAfterInject}`).toBeGreaterThan((revisionBefore ?? 0));
// The receipt may only be "explicitly failed" or "really succeeded"; "said success while still on disk" is forbidden.
		if (!out.ok) expect(/just updated|retry/.test(out.message), `the failure receipt must state concurrency/retry, got: ${out.message}`).toBeTruthy();
		assertDeptDissolved(paths, "empty-camp");
// After settling, memory and disk must agree (no half-write).
		expect(!runtime.team.departments.some((dept) => dept.name === "empty-camp"), `the department must be gone from memory too: ${runtime.team.departments.map((d) => d.name).join(",")}`).toBeTruthy();
		expect(runtime.team.members.x9, "the member the concurrent writer added must not be lost").not.toBe(undefined);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- FIX-4: in-lock commit for recall / department creation / re-appointment
// Defect: all three entry points "mutate memory first, then `save()`"; once another foreground commits in between (revision pushed up),
// `saveTeam()` does a stale merge against the on-disk version — the recall is undone by the on-disk tombstone, and the roles/department index of
// creation / re-appointment are overwritten by old values. All three cases inject one real disk write between "the entry read memory" and "it really writes".

it("concurrency: a recall collides with another foreground's write, so it must really happen in memory and on disk (the old implementation was swallowed by the tombstone)", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-recall-race");
	hireMembers(team, paths, [
		{ name: "w1", codename: "Abe", role: "worker", department: "" },
		{ name: "w2", codename: "Bo", role: "worker", department: "" },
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
		expect(revisionAfterInject, `the concurrent inject must bump the revision first: ${revisionBefore} → ${revisionAfterInject}`).toBeGreaterThan(revisionBefore);
// (1) Memory: the member must be in office (the old implementation got undone here by the stale-merged tombstone).
		expect(runtime.team.members.w2, `w2 should be recalled in memory, got members=${Object.keys(runtime.team.members).join(",")}`).not.toBe(undefined);
		expect(runtime.team.members.w2!.generation, "recall should keep the original generation").toBe(1);
// (2) On disk: the member really is in office.
		const disk = loadTeam(paths);
		expect(disk.members.w2, `w2 should be recalled on disk, got members=${Object.keys(disk.members).join(",")}`).not.toBe(undefined);
		expect(disk.members.w1!.usage?.total, "the concurrent writer's usage must not be overwritten by the recall").toBe(3);
// (3) No recall window/tombstone may be left on disk.
		expect(!(disk.recalls ?? []).some((entry) => entry.name === "w2"), `w2 is still left in the recall list on disk: ${JSON.stringify((disk.recalls ?? []).map((entry) => entry.name))}`).toBeTruthy();
		expect(disk.tombstones?.w2, `w2 is still left in the tombstones on disk: ${JSON.stringify(disk.tombstones)}`).toBe(undefined);
// (4) Restart semantics: reading disk again still shows "away -> back in office after recall".
		const restarted = loadTeam(paths);
		expect(restarted.members.w2 !== undefined && restarted.members.w2!.generation === 1, "after a restart w2 must be on duty in the same generation").toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("concurrency: creating a department collides with another foreground's write, so the department and its manager role must really be persisted", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-dept-race");
	hireMembers(team, paths, [{ name: "w1", codename: "Abe", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.rebindRole = (async () => {}) as unknown as typeof runtime.pool.rebindRole;
	try {
		const revisionBefore = loadTeam(paths).revision ?? 0;
		let revisionAfterInject = 0;
		injectAfterReload(runtime, () => {
			concurrentWrite(paths, (disk) => {
				hireMembers(disk, paths, [{ name: "x9", codename: "Xi", role: "worker", department: "" }]);
			});
			revisionAfterInject = loadTeam(paths).revision ?? 0;
		});
		const out = await runtime.createDepartment("docs", "w1");
		expect(out.ok, out.message).toBeTruthy();
		expect(revisionAfterInject, `the concurrent inject must bump the revision first: ${revisionBefore} → ${revisionAfterInject}`).toBeGreaterThan(revisionBefore);
		const disk = loadTeam(paths);
		const dept = disk.departments.find((entry) => entry.name === "docs");
		expect(dept, `docs should really be created on disk, got: ${disk.departments.map((entry) => entry.name).join(",")}`).not.toBe(undefined);
		expect(dept!.manager, `the manager of docs on disk should be w1, got: ${dept?.manager || "(empty)"}`).toBe("w1");
		expect(dept!.members.includes("w1"), `the members of docs on disk should be w1, got: ${dept?.members.join(",")}`).toBeTruthy();
		expect(disk.members.w1!.role, `the role of w1 on disk should be manager, got: ${disk.members.w1!.role}`).toBe("manager");
		expect(disk.members.w1!.department, `w1 on disk should belong to docs, got: ${disk.members.w1!.department}`).toBe("docs");
		expect(disk.members.x9, "the member the concurrent writer added must not be lost").not.toBe(undefined);
		expect(runtime.team.departments.find((entry) => entry.name === "docs")?.manager, "the manager of docs in memory should also be w1").toBe("w1");
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("concurrency: swapping the manager collides with another foreground's write, so dept.manager on disk must be swapped while the old manager's handover record stays unchanged", async () => {
	const { StewardRuntime } = runtimeModule;
	const { dir, paths, team } = freshProject("roster-appoint-race");
	hireMembers(team, paths, [
		{ name: "m0", codename: "Owen", role: "manager", department: "docs" },
		{ name: "m1", codename: "Abe", role: "worker", department: "docs" },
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
		expect(vacatedBefore.includes("m0"), `precondition: the outgoing manager should leave a vacated record, got: ${vacatedBefore}`).toBeTruthy();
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
		expect(revisionAfterInject, `the concurrent inject must bump the revision first: ${revisionBefore} → ${revisionAfterInject}`).toBeGreaterThan(revisionBefore);
		const disk = loadTeam(paths);
		const dept = disk.departments.find((entry) => entry.name === "docs");
		expect(dept?.manager, `the manager of docs on disk should become m1, got: ${dept?.manager || "(empty)"}`).toBe("m1");
		expect(disk.members.m1!.role, `m1 on disk should be manager, got: ${disk.members.m1!.role}`).toBe("manager");
		expect(disk.members.m1!.department, `m1 on disk should belong to docs, got: ${disk.members.m1!.department}`).toBe("docs");
		expect(disk.members.m1!.usage?.total, "the concurrent writer's usage must not be overwritten by the appointment").toBe(3);
		const vacatedAfter = JSON.stringify(handoverModule.loadHandover(paths).departments.docs?.vacated ?? {});
		expect(vacatedAfter, `the old manager's handover record must not be rewritten by the appointment: ${vacatedBefore} → ${vacatedAfter}`).toBe(vacatedBefore);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
