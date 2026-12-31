import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ordonPaths } from "../../src/project/paths.ts";
import type { RackEvent } from "../../src/rack/rack-protocol.ts";
import { createDepartment } from "../../src/team/department.ts";
import { alignPools, poolBy } from "../../src/team/pool.ts";
import { ensureDirs, hireMembers, loadTeam, mergeTeam, saveTeam } from "../../src/team/team.ts";
import { createHireTool } from "../../src/tools/boss/hire.ts";
import { createPoolTool } from "../../src/tools/boss/pool.ts";
import { createHireTool as createMemberHireTool } from "../../src/tools/member/hire.ts";
import { createMemberPoolTool } from "../../src/tools/member/pool.ts";
import { buildCapacityFooter } from "../../src/workflow/capacity.ts";
import { mutateWorkflowLedger, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import type { AssignedTaskRecord, RuntimeHost } from "../../src/workflow/runtime-types.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger, writeTaskLedger, type UnifiedTaskRecord } from "../../src/workflow/task-store.ts";
import {
	handlePoolActionForHost,
	pickBestIdlePoolMember,
	sweepTemporaryPoolsForHost,
	type PoolSchedulerHooks,
} from "../../src/workflow/tasks/pool-scheduler.ts";
import { profileStorageOf, recordMemberTaskCompletion } from "../../src/workflow/member-profile.ts";
import { validateTaskDependencyLinks } from "../../src/workflow/tasks/dispatch.ts";
import { freshTemplateRepo } from "../helpers/fixture.ts";

const tmpDirs: string[] = [];
const runtimes: OrdonRuntime[] = [];

afterEach(async () => {
	for (const rt of runtimes.splice(0)) {
		try {
			await rt.stopAndWait();
		} catch {
			// best effort
		}
	}
	for (const dir of tmpDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function initGitRepo(prefix: string): string {
	return freshTemplateRepo(prefix.replace(/^ordon-/, "").replace(/-$/, ""), {
		branch: "master",
		files: { "app.ts": "export const v = 1;\n" },
		userEmail: "test@example.com",
		userName: "Test",
		commitMessage: "init",
	});
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await new Promise((r) => setTimeout(r, 15));
	}
	return predicate();
}

function emitMemberEvent(rt: OrdonRuntime, member: string, event: RackEvent): void {
	for (const handler of rt.pool.eventHandlers) handler(member, event);
}

it("pool homogeneity & preflight validation: rejects managers/explorers, cross-role, cross-dept, name collisions, and temp mismatch without orphan hires", async () => {
	const dir = initGitRepo("ordon-pool-validate-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "r1", codename: "R1", role: "reviewer", department: "" },
		{ name: "e1", codename: "E1", role: "explorer", department: "" },
		{ name: "lead", codename: "Lead", role: "manager", department: "" },
	]);
	createDepartment(team, paths, { name: "eng", manager: "lead" });
	hireMembers(team, paths, [{ name: "dw1", codename: "DW1", role: "worker", department: "eng" }]);
	saveTeam(paths, team);

	const warnings: string[] = [];
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: (w) => warnings.push(w) });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = async () => ({ status: "done", text: "done" });

	const poolTool = createPoolTool(() => rt);
	const hireTool = createHireTool(() => rt);
	const exec = (params: Parameters<typeof poolTool.execute>[1]) =>
		poolTool.execute("p", params, undefined, undefined, {} as never);
	const execHire = (params: Parameters<typeof hireTool.execute>[1]) =>
		hireTool.execute("h", params, undefined, undefined, {} as never);

	// 0) pool tool rejects legacy `hire` parameter fail-closed (directing to hire({ pools }))
	const legacyPoolHire = await poolTool.execute(
		"p-legacy",
		{
			action: "create",
			name: "fixers",
			role: "worker",
			hire: [{ name: "x1", model: "evil-model", thinkingLevel: "xhigh" }],
		} as unknown as Parameters<typeof poolTool.execute>[1],
		undefined,
		undefined,
		{} as never,
	);
	expect(legacyPoolHire.isError).toBe(true);
	expect(JSON.stringify(legacyPoolHire.content)).toContain("hire({ pools:");

	// 0b) pool and hire schemas omit model & thinkingLevel completely (zero cost-control leak)
	const poolSchemaJson = JSON.stringify(poolTool.parameters);
	const hireSchemaJson = JSON.stringify(hireTool.parameters);
	expect(poolSchemaJson.includes('"model"') || poolSchemaJson.includes('"thinkingLevel"') || poolSchemaJson.includes('"hire"')).toBe(false);
	expect(hireSchemaJson.includes('"model"') || hireSchemaJson.includes('"thinkingLevel"')).toBe(false);

	// 1) Cross-role rejected BEFORE hiring new member (zero orphan hires!)
	const crossRole = await execHire({
		pools: [
			{
				name: "fixers",
				role: "worker",
				existingMembers: ["w1", "r1"],
				members: [{ name: "orphan1", codename: "Orphan1" }],
			},
		],
	});
	expect(crossRole.isError).toBe(true);
	expect(loadTeam(paths).members.orphan1).toBeUndefined();

	// 2) Explorer rejected in a worker pool
	const expErr = await exec({ action: "create", name: "exp-pool", role: "worker", members: ["e1"] });
	expect(expErr.isError).toBe(true);

	// 3) Manager rejected
	const mgrErr = await exec({ action: "create", name: "mgr-pool", role: "worker", members: ["lead"] });
	expect(mgrErr.isError).toBe(true);

	// 4) Cross-department member rejected
	const deptErr = await exec({ action: "create", name: "cross-pool", role: "worker", members: ["dw1"] });
	expect(deptErr.isError).toBe(true);

	// 5) Name colliding with department or member rejected
	const deptCollide = await exec({ action: "create", name: "eng", role: "worker", members: ["w1"] });
	expect(deptCollide.isError).toBe(true);
	const memberCollide = await exec({ action: "create", name: "w1", role: "worker", members: ["w1"] });
	expect(memberCollide.isError).toBe(true);

	// 6) Temporary pool refuses permanent member BEFORE hiring new member (zero orphan hires!)
	const tempMismatch = await execHire({
		pools: [
			{
				name: "tmp-fixers",
				role: "worker",
				temporary: true,
				existingMembers: ["w1"],
				members: [{ name: "orphan2", codename: "Orphan2" }],
			},
		],
	});
	expect(tempMismatch.isError).toBe(true);
	expect(loadTeam(paths).members.orphan2).toBeUndefined();

	// 7) Valid hire({ pools }) with existing + newly hired member succeeds atomically, and subsequent hire({ pools }) expands existing pool inheriting role!
	const ok = await execHire({
		pools: [
			{
				name: "fixers",
				role: "worker",
				existingMembers: ["w1"],
				members: [{ name: "w2", codename: "W2" }],
			},
		],
	});
	expect(ok.isError, JSON.stringify(ok.content)).not.toBe(true);
	let after = loadTeam(paths);
	expect(poolBy(after, "fixers")?.members).toEqual(["w1", "w2"]);
	expect(after.members.w1?.pool).toBe("fixers");
	expect(after.members.w2?.pool).toBe("fixers");

	// Expand existing pool without repeating role -> inherits worker role cleanly!
	const expanded = await execHire({
		pools: [{ name: "fixers", members: [{ name: "w3", codename: "W3" }] }],
	});
	expect(expanded.isError, JSON.stringify(expanded.content)).not.toBe(true);
	after = loadTeam(paths);
	expect(poolBy(after, "fixers")?.members).toEqual(["w1", "w2", "w3"]);
	expect(after.members.w3?.pool).toBe("fixers");

	// Manager RPC: hire({ pools }) creates a department-scoped temporary pool atomically, and member pool tool rejects legacy `hire`.
	const leadActor = { name: "lead", generation: 1 };
	const mgrHire = createMemberHireTool(1, () => false, (req) =>
		(rt as unknown as { handleMemberRpc(m: string, p: unknown): Promise<{ ok: boolean; text: string }> }).handleMemberRpc(leadActor.name, req),
	);
	const mgrPool = createMemberPoolTool(1, () => false, (req) =>
		(rt as unknown as { handleMemberRpc(m: string, p: unknown): Promise<{ ok: boolean; text: string }> }).handleMemberRpc(leadActor.name, req),
	);
	const mgrLegacy = await mgrPool.execute(
		"mp-legacy",
		{ action: "create", name: "eng-burst", role: "worker", hire: [{ name: "ew9" }] } as never,
		undefined,
		undefined,
		{} as never,
	);
	expect(mgrLegacy.isError).toBe(true);
	expect(JSON.stringify(mgrLegacy.content)).toContain("hire({ pools:");

	const mgrCreated = await mgrHire.execute(
		"mh-pool",
		{
			pools: [
				{
					name: "eng-burst",
					role: "worker",
					temporary: true,
					members: [{ name: "eb1", codename: "EB1" }],
				},
			],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(mgrCreated.isError, JSON.stringify(mgrCreated.content)).not.toBe(true);
	after = loadTeam(paths);
	expect(poolBy(after, "eng-burst")?.department).toBe("eng");
	expect(poolBy(after, "eng-burst")?.temporary).toBe(true);
	expect(poolBy(after, "eng-burst")?.members).toEqual(["eb1"]);
	expect(after.members.eb1?.pool).toBe("eng-burst");
	expect(after.members.eb1?.temporary).toBe(true);
});

it("pool shared FIFO queue, idle-claim scheduling, rework affinity, [Capacity] chip, and pool add auto-claim", async () => {
	const dir = initGitRepo("ordon-pool-queue-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
		{ name: "w3", codename: "W3", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const warnings: string[] = [];
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: (w) => warnings.push(w) });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};

	const gates = new Map<string, () => void>();
	const startedOrder: Array<{ member: string; taskId?: string }> = [];
	rt.pool.runTask = async (member) => {
		const activeRow = [...readTaskLedger(paths).values()].find((r) => r.target === member && r.state === "active");
		startedOrder.push({ member, taskId: activeRow?.taskId });
		await new Promise<void>((resolve) => {
			gates.set(`${member}:${activeRow?.taskId ?? "x"}`, resolve);
		});
		return { status: "done", text: "done" };
	};

	const created = await rt.handlePoolAction("boss", {
		action: "create",
		name: "fixers",
		role: "worker",
		members: ["w1", "w2"],
	});
	expect(created.ok, created.message).toBe(true);

	// Dispatch 4 tasks to pool "fixers": first 2 claim w1 & w2 immediately, #3 & #4 enter waitingPool FIFO queue!
	const t1 = await rt.createTask("fixers", "Task 1", "boss", undefined, { isolate: true });
	const t2 = await rt.createTask("fixers", "Task 2", "boss", undefined, { isolate: true });
	const t3 = await rt.createTask("fixers", "Task 3", "boss", undefined, { isolate: true });
	const t4 = await rt.createTask("fixers", "Task 4", "boss", undefined, { isolate: true });

	expect(t1.waitingPool).toBeUndefined();
	expect(t2.waitingPool).toBeUndefined();
	expect(new Set([t1.target, t2.target])).toEqual(new Set(["w1", "w2"]));
	expect(t1.pool).toBe("fixers");
	expect(t2.pool).toBe("fixers");

	expect(t3.waitingPool).toBe(true);
	expect(t3.poolQueuePosition).toBe(1);
	expect(t4.waitingPool).toBe(true);
	expect(t4.poolQueuePosition).toBe(2);

	// Dissolve refused while queued unclaimed tasks exist
	const refuseDissolve = await rt.handlePoolAction("boss", { action: "dissolve", name: "fixers" });
	expect(refuseDissolve.ok).toBe(false);

	// [Capacity] shows compact pool chip `pool:fixers 2/2 (queued: 2)` without double-counting w1/w2 in `W`
	const cap = buildCapacityFooter({
		owner: "boss",
		team: loadTeam(paths),
		tasks: [...readTaskLedger(paths).values()].map((r) => ({
			taskId: r.taskId,
			target: r.target,
			assigner: r.assigner,
			state: r.state,
			pool: r.pool,
			waitingPool: r.waitingPool,
			createdAt: r.createdAt,
		})),
	});
	expect(cap).toContain("pool:fixers 2/2 (queued: 2)");
	expect(cap).toContain("W 0/1 (idle: w3)");

	// Wait for t2's isolated worktree setup + runTask entry before delivering & resolving its turn gate
	const t2Owner = t2.target;
	const startDeadline = Date.now() + 5_000;
	while (Date.now() < startDeadline && !gates.has(`${t2Owner}:${t2.taskId}`)) {
		await new Promise((r) => setTimeout(r, 20));
	}
	expect(gates.has(`${t2Owner}:${t2.taskId}`)).toBe(true);
	const del2 = await rt.handleMemberRpc(t2Owner, {
		kind: "deliver",
		requestId: "del-t2",
		generation: 1,
		taskId: t2.taskId,
		fields: { summary: "Task 2 done." },
		body: "## Summary\n\nTask 2 done.",
		expectedVersion: 1,
	});
	expect(del2.ok, del2.text).toBe(true);
	gates.get(`${t2Owner}:${t2.taskId}`)?.();
	// Wait briefly for turn-end finally cleanup + automatic pool drain (zero manual drain call!)
	const claimDeadline = Date.now() + 5_000;
	while (Date.now() < claimDeadline && readTaskLedger(paths).get(t3.taskId)?.waitingPool === true) {
		await new Promise((r) => setTimeout(r, 20));
	}

	const ledgerAfterT2 = readTaskLedger(paths);
	expect(ledgerAfterT2.get(t3.taskId)?.waitingPool).toBeUndefined();
	expect(ledgerAfterT2.get(t3.taskId)?.target).toBe(t2Owner);
	expect(ledgerAfterT2.get(t4.taskId)?.waitingPool).toBe(true);

	// Adding idle w3 to pool "fixers" immediately auto-claims t4 onto w3!
	const addRes = await rt.handlePoolAction("boss", { action: "add", name: "fixers", members: ["w3"] });
	expect(addRes.ok, addRes.message).toBe(true);
	expect(readTaskLedger(paths).get(t4.taskId)?.waitingPool).toBeUndefined();
	expect(readTaskLedger(paths).get(t4.taskId)?.target).toBe("w3");

	// Release all gates for clean teardown
	for (const resolve of gates.values()) resolve();
});

it("a pool member settling a non-task turn drains its pool queue", async () => {
	const dir = initGitRepo("ordon-pool-settled-drain-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "W1", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	const gates = new Map<string, () => void>();
	let runStarted = 0;
	rt.pool.runTask = async (member) => {
		runStarted += 1;
		const activeRow = [...readTaskLedger(paths).values()].find((r) => r.target === member && r.state === "active");
		await new Promise<void>((resolve) => {
			gates.set(`${member}:${activeRow?.taskId ?? "x"}`, resolve);
		});
		return { status: "done", text: "done" };
	};
	rt.start();

	const pool = await rt.handlePoolAction("boss", {
		action: "create",
		name: "fixers",
		role: "worker",
		members: ["w1"],
	});
	expect(pool.ok, pool.message).toBe(true);

	// A non-task turn (talk reply / interactive message) holds the member busy with no host.pending job.
	emitMemberEvent(rt, "w1", { kind: "agent_start", generation: 1 });
	expect(rt.tracker.get("w1")?.state).toBe("running");
	const queued = await rt.createTask("fixers", "Queued pool work", "boss", undefined, { isolate: true });
	expect(queued.waitingPool).toBe(true);
	expect(readTaskLedger(paths).get(queued.taskId)?.waitingPool).toBe(true);
	expect(runStarted).toBe(0);

	// Ending that non-task turn must immediately drain the pool queue onto the now-idle member.
	emitMemberEvent(rt, "w1", { kind: "settled", generation: 1 });
	const claimed = readTaskLedger(paths).get(queued.taskId);
	expect(claimed?.waitingPool).toBeUndefined();
	expect(claimed?.target).toBe("w1");
	expect(await waitUntil(() => runStarted === 1 && gates.has(`w1:${queued.taskId}`))).toBe(true);

	const delivered = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-settled-drain",
		generation: 1,
		taskId: queued.taskId,
		fields: { summary: "Queued pool work done." },
		body: "## Summary\n\nQueued pool work done.",
		expectedVersion: 1,
	});
	expect(delivered.ok, delivered.text).toBe(true);
	for (const resolve of gates.values()) resolve();
});

it("update_task refreshes waitingPool dispatchSpec so claim uses the latest contract", async () => {
	const dir = initGitRepo("ordon-pool-update-spec-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
	]);
	saveTeam(paths, team);
	const rt = new OrdonRuntime({
		cwd: dir,
		deliverToBoss: () => true,
		onWarning: () => {},
		sessionId: "sess-pool-update",
	});
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	const gates = new Map<string, () => void>();
	rt.pool.runTask = async (member) => {
		const activeRow = [...readTaskLedger(paths).values()].find((r) => r.target === member && r.state === "active");
		await new Promise<void>((resolve) => {
			gates.set(`${member}:${activeRow?.taskId ?? "x"}`, resolve);
		});
		return { status: "done", text: "done" };
	};

	expect(
		(await rt.handlePoolAction("boss", { action: "create", name: "fixers", role: "worker", members: ["w1", "w2"] })).ok,
	).toBe(true);
	const busy1 = await rt.createTask("fixers", "Busy 1", "boss");
	const busy2 = await rt.createTask("fixers", "Busy 2", "boss");
	expect(
		await waitUntil(
			() => gates.has(`${busy1.target}:${busy1.taskId}`) && gates.has(`${busy2.target}:${busy2.taskId}`),
		),
	).toBe(true);

	const queued = await rt.createTask("fixers", "Old goal", "boss", undefined, {
		files: ["old.ts"],
		writeScope: ["old.ts"],
		contextMode: "fresh",
		boundaries: "old boundary",
		verify: "old verify",
	});
	expect(queued.waitingPool).toBe(true);
	let rec = readTaskLedger(paths).get(queued.taskId)!;
	expect(rec.dispatchSpec?.files).toEqual(["old.ts"]);
	expect(JSON.stringify(rec.dispatchSpec?.writeScope)).toContain("old.ts");

	const updated = await rt.updateTask("boss", queued.taskId, {
		goal: "New goal",
		files: ["app.ts"],
		writeScope: ["app.ts"],
		boundaries: "new boundary",
		verify: "new verify",
		context: "new context",
	});
	expect(updated.ok, updated.message).toBe(true);
	rec = readTaskLedger(paths).get(queued.taskId)!;
	expect(rec.waitingPool).toBe(true);
	expect(rec.dispatchSpec?.files).toEqual(["app.ts"]);
	expect(rec.dispatchSpec?.writeScope).toEqual(rec.brief?.writeScope);
	expect(JSON.stringify(rec.dispatchSpec?.writeScope)).toContain("app.ts");
	expect(JSON.stringify(rec.dispatchSpec?.writeScope)).not.toContain("old.ts");
	expect(rec.dispatchSpec?.contextMode).toBe("fresh");
	expect(rec.brief?.files).toEqual(["app.ts"]);
	expect(rec.text).toContain("New goal");
	expect(rec.text).toContain("new boundary");
	expect(rec.text).toContain("new verify");
	expect(rec.text).toContain("new context");

	// Clearing files/writeScope must remove them from the queued dispatch spec while preserving immutable contextMode.
	const cleared = await rt.updateTask("boss", queued.taskId, { files: [], writeScope: [] });
	expect(cleared.ok, cleared.message).toBe(true);
	rec = readTaskLedger(paths).get(queued.taskId)!;
	expect(rec.dispatchSpec?.files).toBeUndefined();
	expect(rec.dispatchSpec?.writeScope).toBeUndefined();
	expect(rec.dispatchSpec?.contextMode).toBe("fresh");

	// Re-set the latest contract and verify the claim path consumes it (not the stale queued spec).
	const finalUpdate = await rt.updateTask("boss", queued.taskId, { files: ["app.ts"], writeScope: ["app.ts"] });
	expect(finalUpdate.ok, finalUpdate.message).toBe(true);
	rec = readTaskLedger(paths).get(queued.taskId)!;
	const expectedScope = rec.brief?.writeScope;
	expect(rec.dispatchSpec?.files).toEqual(["app.ts"]);
	expect(rec.dispatchSpec?.writeScope).toEqual(expectedScope);

	for (const resolve of gates.values()) resolve();
	expect(await waitUntil(() => readTaskLedger(paths).get(queued.taskId)?.waitingPool !== true)).toBe(true);
	const claimed = readTaskLedger(paths).get(queued.taskId)!;
	expect(claimed.state).toBe("active");
	expect(claimed.run?.files).toEqual(["app.ts"]);
	expect(claimed.run?.writeScope).toEqual(expectedScope);
	expect(claimed.run?.contextMode).toBe("fresh");

	for (const resolve of gates.values()) resolve();
});

it("update_task on a waitingPool task never addresses the pool: pseudo-target as a member session", async () => {
	const dir = initGitRepo("ordon-pool-update-notice-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "W1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const viz: Array<{ kind: string; to?: string }> = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		deliverToBoss: () => true,
		onWarning: () => {},
		onViz: (event) => viz.push(event as unknown as { kind: string; to?: string }),
		sessionId: "sess-pool-update-notice",
	});
	runtimes.push(rt);
	rt.pool.say = async () => {};
	const inserted: Array<{ name: string; text: string }> = [];
	rt.pool.insert = async (name, text) => {
		inserted.push({ name, text });
		return "";
	};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	let releaseBusy: (() => void) | undefined;
	rt.pool.runTask = async () => {
		await new Promise<void>((resolve) => {
			releaseBusy = resolve;
		});
		return { status: "done", text: "done" };
	};
	expect(
		(await rt.handlePoolAction("boss", { action: "create", name: "fixers", role: "worker", members: ["w1"] })).ok,
	).toBe(true);
	await rt.createTask("fixers", "Busy", "boss");
	expect(await waitUntil(() => releaseBusy !== undefined)).toBe(true);
	const queued = await rt.createTask("fixers", "Old goal", "boss");
	expect(queued.waitingPool).toBe(true);

	// Record what the update touches after the busy round is already running.
	const syncedTargets: string[] = [];
	rt.pool.setContext = async (name) => {
		syncedTargets.push(name);
	};
	inserted.length = 0;
	viz.length = 0;

	const updated = await rt.updateTask("boss", queued.taskId, { goal: "New goal" });
	expect(updated.ok, updated.ok ? "" : updated.message).toBe(true);
	if (!updated.ok) return;
	// Mirror of the waitingDependency branch: the contract is saved to the ledger and takes effect at claim time, so the notice
	// names the pool queue instead of pretending `pool:fixers` is a member session that was synced/woken.
	expect(updated.message, `the queued-pool notice must name the pool: ${updated.message}`).toContain('pool "fixers"');
	expect(updated.message, `the queued-pool notice must not leak the pool: pseudo-target as a member: ${updated.message}`).not.toContain("pool:fixers");
	expect(updated.message, `the queued-pool notice must not claim a live [TASKS] sync: ${updated.message}`).not.toContain("[TASKS] live sync");
	expect(updated.target, "the ledger pseudo-target stays the task's target").toBe("pool:fixers");
	expect(syncedTargets, "a waitingPool task has no owning member session to sync").not.toContain("pool:fixers");
	expect(inserted.filter((m) => m.name === "pool:fixers"), "no wake-up may be inserted for the pool pseudo-target").toHaveLength(0);
	expect(viz.filter((e) => e.kind === "message" && e.to === "pool:fixers"), "no viz arrow may be addressed to the pool pseudo-target").toHaveLength(0);
	const rec = readTaskLedger(paths).get(queued.taskId)!;
	expect(rec.waitingPool).toBe(true);
	expect(rec.goal).toBe("New goal");

	releaseBusy?.();
	expect(await waitUntil(() => readTaskLedger(paths).get(queued.taskId)?.waitingPool !== true)).toBe(true);
	expect(readTaskLedger(paths).get(queued.taskId)?.goal, "the claimed member receives the revised contract").toBe("New goal");
	releaseBusy?.();
});

it("busy-pool enqueue validates parentTaskId existence and ownership before writing a waiting row", async () => {
	const dir = initGitRepo("ordon-pool-parent-lineage-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "lead", codename: "Lead", role: "manager", department: "" },
	]);
	createDepartment(team, paths, { name: "eng", manager: "lead" });
	hireMembers(team, paths, [
		{ name: "dw1", codename: "DW1", role: "worker", department: "eng" },
		{ name: "dw2", codename: "DW2", role: "worker", department: "eng" },
	]);
	saveTeam(paths, team);

	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	const gates = new Map<string, () => void>();
	rt.pool.runTask = async (member) => {
		if (member === "lead") return { status: "done", text: "ok" };
		const activeRow = [...readTaskLedger(paths).values()].find((r) => r.target === member && r.state === "active");
		await new Promise<void>((resolve) => {
			gates.set(`${member}:${activeRow?.taskId ?? "x"}`, resolve);
		});
		return { status: "done", text: "done" };
	};
	const pool = await rt.handlePoolAction("lead", {
		action: "create",
		name: "eng-fixers",
		role: "worker",
		members: ["dw1", "dw2"],
	});
	expect(pool.ok, pool.message).toBe(true);

	const leadParent = await rt.createTask("lead", "Lead parent", "boss");
	const otherParent = await rt.createTask("w1", "Other parent", "boss");
	const busy1 = await rt.createTask("eng-fixers", "Busy 1", "lead");
	const busy2 = await rt.createTask("eng-fixers", "Busy 2", "lead");
	expect(
		await waitUntil(() => gates.has(`${busy1.target}:${busy1.taskId}`) && gates.has(`${busy2.target}:${busy2.taskId}`)),
	).toBe(true);

	const rowsBefore = readTaskLedger(paths).size;
	let missingErr = "";
	try {
		await rt.createTask("eng-fixers", "Missing parent", "lead", undefined, { parentTaskId: "t-missing-parent" });
	} catch (error) {
		missingErr = (error as Error).message;
	}
	expect(missingErr).toContain("Parent task not found: t-missing-parent");
	expect(readTaskLedger(paths).size).toBe(rowsBefore);

	let crossErr = "";
	try {
		await rt.createTask("eng-fixers", "Cross-owner parent", "lead", undefined, { parentTaskId: otherParent.taskId });
	} catch (error) {
		crossErr = (error as Error).message;
	}
	expect(crossErr).toContain("is not one of your tasks");
	expect(readTaskLedger(paths).size).toBe(rowsBefore);

	const queued = await rt.createTask("eng-fixers", "Valid child", "lead", undefined, {
		parentTaskId: leadParent.taskId,
	});
	expect(queued.waitingPool).toBe(true);
	const queuedRec = readTaskLedger(paths).get(queued.taskId)!;
	expect(queuedRec.parentTaskId).toBe(leadParent.taskId);
	expect(queuedRec.rootTaskId).toBe(leadParent.rootTaskId ?? leadParent.taskId);

	for (const resolve of gates.values()) resolve();
});

it("pool remove refuses clearing the last member while waitingPool tasks remain", async () => {
	const dir = initGitRepo("ordon-pool-remove-wait-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
	]);
	saveTeam(paths, team);
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	const gates = new Map<string, () => void>();
	rt.pool.runTask = async (member) => {
		const activeRow = [...readTaskLedger(paths).values()].find((r) => r.target === member && r.state === "active");
		await new Promise<void>((resolve) => {
			gates.set(`${member}:${activeRow?.taskId ?? "x"}`, resolve);
		});
		return { status: "done", text: "done" };
	};

	expect(
		(await rt.handlePoolAction("boss", { action: "create", name: "fixers", role: "worker", members: ["w1", "w2"] })).ok,
	).toBe(true);
	const busy1 = await rt.createTask("fixers", "Busy 1", "boss");
	const busy2 = await rt.createTask("fixers", "Busy 2", "boss");
	expect(
		await waitUntil(
			() => gates.has(`${busy1.target}:${busy1.taskId}`) && gates.has(`${busy2.target}:${busy2.taskId}`),
		),
	).toBe(true);
	const queued = await rt.createTask("fixers", "Queued", "boss");
	expect(queued.waitingPool).toBe(true);

	const refused = await rt.handlePoolAction("boss", {
		action: "remove",
		name: "fixers",
		members: ["w1", "w2"],
	});
	expect(refused.ok).toBe(false);
	expect(refused.message).toContain("queued unclaimed task");
	expect(poolBy(loadTeam(paths), "fixers")?.members).toEqual(["w1", "w2"]);
	expect(readTaskLedger(paths).get(queued.taskId)?.waitingPool).toBe(true);

	// Removing a member while another remains is still allowed.
	const partial = await rt.handlePoolAction("boss", { action: "remove", name: "fixers", members: ["w1"] });
	expect(partial.ok, partial.message).toBe(true);
	expect(poolBy(loadTeam(paths), "fixers")?.members).toEqual(["w2"]);

	// Once the queued task is gone (cancelled/settled), removing the last member succeeds and auto-dissolves the now-empty pool.
	const ledger = readTaskLedger(paths);
	ledger.delete(queued.taskId);
	writeTaskLedger(paths, ledger);
	const last = await rt.handlePoolAction("boss", { action: "remove", name: "fixers", members: ["w2"] });
	expect(last.ok, last.message).toBe(true);
	expect(last.message).toContain("auto-dissolved");
	expect(poolBy(loadTeam(paths), "fixers")).toBeUndefined();

	for (const resolve of gates.values()) resolve();
});

it("pool remove dedupes name and codename aliases resolving to the same member", async () => {
	const dir = initGitRepo("ordon-pool-remove-dedupe-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "wa", codename: "Alpha", role: "worker", department: "" },
		{ name: "wb", codename: "Beta", role: "worker", department: "" },
	]);
	saveTeam(paths, team);
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: () => {} });
	runtimes.push(rt);

	expect(
		(await rt.handlePoolAction("boss", { action: "create", name: "workers", role: "worker", members: ["wa", "wb"] })).ok,
	).toBe(true);
	const removed = await rt.handlePoolAction("boss", {
		action: "remove",
		name: "workers",
		members: ["wa", "Alpha"],
	});
	expect(removed.ok, removed.message).toBe(true);
	expect(removed.members).toEqual(["wa"]);
	expect(removed.message).toContain("Removed 1 member(s)");
	expect(poolBy(loadTeam(paths), "workers")?.members).toEqual(["wb"]);
});

it("dept move/create/lead refuse removing a pool's last member while waitingPool tasks remain", async () => {
	const dir = initGitRepo("ordon-pool-dept-last-member-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "M1", role: "manager", department: "" },
		{ name: "m2", codename: "M2", role: "manager", department: "" },
	]);
	createDepartment(team, paths, { name: "ops", manager: "m1" });
	createDepartment(team, paths, { name: "other", manager: "m2" });
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "ops" },
		{ name: "w2", codename: "W2", role: "worker", department: "ops" },
	]);
	saveTeam(paths, team);
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	const gates = new Map<string, () => void>();
	rt.pool.runTask = async (member) => {
		const activeRow = [...readTaskLedger(paths).values()].find((r) => r.target === member && r.state === "active");
		await new Promise<void>((resolve) => {
			gates.set(`${member}:${activeRow?.taskId ?? "x"}`, resolve);
		});
		return { status: "done", text: "done" };
	};
	const poolCreate = await rt.handlePoolAction("m1", {
		action: "create",
		name: "opspool",
		role: "worker",
		members: ["w1", "w2"],
	});
	expect(poolCreate.ok, poolCreate.message).toBe(true);
	const busy1 = await rt.createTask("opspool", "Busy 1", "m1");
	const busy2 = await rt.createTask("opspool", "Busy 2", "m1");
	expect(
		await waitUntil(
			() => gates.has(`${busy1.target}:${busy1.taskId}`) && gates.has(`${busy2.target}:${busy2.taskId}`),
		),
	).toBe(true);
	const queued = await rt.createTask("opspool", "Queued", "m1");
	expect(queued.waitingPool).toBe(true);
	const clearQueued = () => {
		const ledger = readTaskLedger(paths);
		ledger.delete(queued.taskId);
		writeTaskLedger(paths, ledger);
	};

	// Moving every pool member in one call would empty the pool: refused atomically.
	const moveBoth = await rt.moveMembers("other", ["w1", "w2"]);
	expect(moveBoth.ok).toBe(false);
	expect(moveBoth.message).toContain("queued unclaimed task");
	expect(loadTeam(paths).members.w1?.department).toBe("ops");
	expect(loadTeam(paths).members.w2?.department).toBe("ops");
	expect(poolBy(loadTeam(paths), "opspool")?.members).toEqual(["w1", "w2"]);

	// Moving one while a peer remains is still allowed.
	const moveOne = await rt.moveMembers("other", ["w1"]);
	expect(moveOne.ok, moveOne.message).toBe(true);
	expect(loadTeam(paths).members.w1?.department).toBe("other");
	expect(poolBy(loadTeam(paths), "opspool")?.members).toEqual(["w2"]);

	// Moving the last member (to another department or to boss direct) is refused.
	const moveLast = await rt.moveMembers("other", ["w2"]);
	expect(moveLast.ok).toBe(false);
	expect(moveLast.message).toContain("queued unclaimed task");
	const moveDirect = await rt.moveMembers("", ["w2"]);
	expect(moveDirect.ok).toBe(false);
	expect(loadTeam(paths).members.w2?.department).toBe("ops");
	expect(poolBy(loadTeam(paths), "opspool")?.members).toEqual(["w2"]);

	// A same-department move is a no-op and must not be rejected by the pool guard.
	const sameDept = await rt.moveMembers("ops", ["w2"]);
	expect(sameDept.ok, sameDept.message).toBe(true);
	expect(poolBy(loadTeam(paths), "opspool")?.members).toEqual(["w2"]);

	// Promoting the last pool member to manager removes them from the pool: refused with no role/manager changes.
	const lead = await rt.appointManager("other", "w2");
	expect(lead.ok).toBe(false);
	expect(lead.message).toContain("queued unclaimed task");
	expect(loadTeam(paths).members.w2?.role).toBe("worker");
	expect(loadTeam(paths).members.w2?.department).toBe("ops");
	expect(loadTeam(paths).members.m2?.role).toBe("manager");

	// Creating a department that moves the last pool member out is refused with no department/role changes.
	const createAsManager = await rt.createDepartment("newdept", "w2");
	expect(createAsManager.ok).toBe(false);
	expect(createAsManager.message).toContain("queued unclaimed task");
	const createWithMember = await rt.createDepartment("newdept2", "m2", { members: ["w2"] });
	expect(createWithMember.ok).toBe(false);
	expect(createWithMember.message).toContain("queued unclaimed task");
	const after = loadTeam(paths);
	expect(after.departments.some((d) => d.name === "newdept" || d.name === "newdept2")).toBe(false);
	expect(after.members.m2?.department).toBe("other");
	expect(after.members.w2?.role).toBe("worker");
	expect(poolBy(after, "opspool")?.members).toEqual(["w2"]);

	// Without queued tasks, the same legitimate move is allowed and auto-dissolves the emptied standing pool.
	clearQueued();
	const allowed = await rt.moveMembers("other", ["w2"]);
	expect(allowed.ok, allowed.message).toBe(true);
	expect(loadTeam(paths).members.w2?.department).toBe("other");
	expect(poolBy(loadTeam(paths), "opspool")).toBeUndefined();

	for (const resolve of gates.values()) resolve();
});

it("hire({ departments }) mixed batch refuses emptying a pool in preflight without orphan hires", async () => {
	const dir = initGitRepo("ordon-pool-hire-mixed-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "M1", role: "manager", department: "" },
		{ name: "m2", codename: "M2", role: "manager", department: "" },
	]);
	createDepartment(team, paths, { name: "ops", manager: "m1" });
	createDepartment(team, paths, { name: "other", manager: "m2" });
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "ops" },
		{ name: "w2", codename: "W2", role: "worker", department: "ops" },
	]);
	saveTeam(paths, team);
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	const gates = new Map<string, () => void>();
	rt.pool.runTask = async (member) => {
		const activeRow = [...readTaskLedger(paths).values()].find((r) => r.target === member && r.state === "active");
		await new Promise<void>((resolve) => {
			gates.set(`${member}:${activeRow?.taskId ?? "x"}`, resolve);
		});
		return { status: "done", text: "done" };
	};
	const poolCreate = await rt.handlePoolAction("m1", {
		action: "create",
		name: "opspool",
		role: "worker",
		members: ["w1", "w2"],
	});
	expect(poolCreate.ok, poolCreate.message).toBe(true);
	const busy1 = await rt.createTask("opspool", "Busy 1", "m1");
	const busy2 = await rt.createTask("opspool", "Busy 2", "m1");
	expect(
		await waitUntil(
			() => gates.has(`${busy1.target}:${busy1.taskId}`) && gates.has(`${busy2.target}:${busy2.taskId}`),
		),
	).toBe(true);
	const queued = await rt.createTask("opspool", "Queued", "m1");
	expect(queued.waitingPool).toBe(true);
	const moveOne = await rt.moveMembers("other", ["w1"]);
	expect(moveOne.ok, moveOne.message).toBe(true);
	expect(poolBy(loadTeam(paths), "opspool")?.members).toEqual(["w2"]);

	const hireTool = createHireTool(() => rt);
	const mixed = await hireTool.execute(
		"h-mixed",
		{
			departments: [
				{
					name: "Quality",
					manager: { name: "newmgr", codename: "NewMgr" },
					members: [{ name: "neww", codename: "NewW", role: "worker" }],
				},
				{ name: "other", existingMembers: ["w2"] },
			],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(mixed.isError).toBe(true);
	expect(JSON.stringify(mixed.content)).toContain("queued unclaimed task");
	const after = loadTeam(paths);
	expect(after.members.newmgr).toBeUndefined();
	expect(after.members.neww).toBeUndefined();
	expect(after.departments.some((d) => d.name === "Quality")).toBe(false);
	expect(after.members.w2?.department).toBe("ops");
	expect(poolBy(after, "opspool")?.members).toEqual(["w2"]);

	// Same-department existingMembers is a no-op, so the batch is allowed while the pool keeps its member.
	const sameDeptHire = await hireTool.execute(
		"h-same-dept",
		{
			departments: [
				{ name: "Quality2", manager: { name: "okmgr", codename: "OkMgr" } },
				{ name: "ops", existingMembers: ["w2"] },
			],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(sameDeptHire.isError).not.toBe(true);
	const afterSameDept = loadTeam(paths);
	expect(afterSameDept.members.okmgr?.department).toBe("Quality2");
	expect(afterSameDept.members.w2?.department).toBe("ops");
	expect(poolBy(afterSameDept, "opspool")?.members).toEqual(["w2"]);
	for (const resolve of gates.values()) resolve();
});

it("hire({ departments, pools }) replenishing a queued pool allows moving its last member in the same batch", async () => {
	const dir = initGitRepo("ordon-pool-hire-replenish-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m2", codename: "M2", role: "manager", department: "" },
		{ name: "w1", codename: "W1", role: "worker", department: "" },
	]);
	createDepartment(team, paths, { name: "other", manager: "m2" });
	saveTeam(paths, team);
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	const gates = new Map<string, () => void>();
	rt.pool.runTask = async (member) => {
		const activeRow = [...readTaskLedger(paths).values()].find((r) => r.target === member && r.state === "active");
		await new Promise<void>((resolve) => {
			gates.set(`${member}:${activeRow?.taskId ?? "x"}`, resolve);
		});
		return { status: "done", text: "done" };
	};
	const poolCreate = await rt.handlePoolAction("boss", {
		action: "create",
		name: "solo",
		role: "worker",
		members: ["w1"],
	});
	expect(poolCreate.ok, poolCreate.message).toBe(true);
	const busy = await rt.createTask("solo", "Busy", "boss");
	expect(await waitUntil(() => gates.has(`${busy.target}:${busy.taskId}`))).toBe(true);
	const queued = await rt.createTask("solo", "Queued", "boss");
	expect(queued.waitingPool).toBe(true);

	const hireTool = createHireTool(() => rt);
	const noReplenish = await hireTool.execute(
		"h-no-replenish",
		{
			departments: [{ name: "other", existingMembers: ["w1"] }],
			pools: [{ name: "unrelated", role: "worker", members: [{ name: "w0", codename: "W0" }] }],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(noReplenish.isError).toBe(true);
	expect(JSON.stringify(noReplenish.content)).toContain("queued unclaimed task");
	const before = loadTeam(paths);
	expect(before.members.w0).toBeUndefined();
	expect(before.members.w1?.department).toBe("");
	expect(poolBy(before, "solo")?.members).toEqual(["w1"]);
	expect(poolBy(before, "unrelated")).toBeUndefined();

	const replenished = await hireTool.execute(
		"h-replenish",
		{
			departments: [{ name: "other", existingMembers: ["w1"] }],
			pools: [{ name: "solo", role: "worker", members: [{ name: "w2", codename: "W2" }] }],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(replenished.isError, JSON.stringify(replenished.content)).not.toBe(true);
	const after = loadTeam(paths);
	expect(after.members.w1?.department).toBe("other");
	expect(after.members.w2?.department).toBe("");
	expect(poolBy(after, "solo")?.members).toEqual(["w2"]);
	const queuedAfter = readTaskLedger(paths).get(queued.taskId);
	expect(queuedAfter?.waitingPool).toBeUndefined();
	expect(queuedAfter?.target).toBe("w2");
	for (const resolve of gates.values()) resolve();
});

it("pool dissolve and temporary sweep re-check waitingPool tasks inside the state lock", async () => {
	const waitingRecord = (taskId: string, pool: string): UnifiedTaskRecord => ({
		taskId,
		target: `pool:${pool}`,
		assigner: "boss",
		assignerLabel: "boss",
		text: "Queued pool task",
		state: "queued",
		reportPath: "",
		createdAt: 1,
		pool,
		waitingPool: true,
	});

	// 1) Dissolve: the in-memory task snapshot is stale/empty, but the ledger on disk has a waitingPool task.
	const dir1 = initGitRepo("ordon-pool-dissolve-lock-");
	const paths1 = ordonPaths(dir1);
	ensureDirs(paths1);
	const team1 = loadTeam(paths1);
	hireMembers(team1, paths1, [{ name: "w1", codename: "W1", role: "worker", department: "" }]);
	team1.pools = [{ name: "fixers", role: "worker", department: "", members: ["w1"], createdAt: new Date().toISOString() }];
	alignPools(team1);
	saveTeam(paths1, team1);
	writeTaskLedger(paths1, new Map([["t-wait-dissolve", waitingRecord("t-wait-dissolve", "fixers")]]));

	const staleTasks = new Map<string, AssignedTaskRecord>();
	const dissolveHost = {
		paths: paths1,
		assignedTasks: staleTasks,
		reload: () => loadTeam(paths1),
	} as unknown as RuntimeHost;
	const dissolveHooks = {
		reloadAssignedTasks: () => staleTasks,
		onChange: () => {},
	} as unknown as PoolSchedulerHooks;
	const dissolveRes = await handlePoolActionForHost(dissolveHost, dissolveHooks, "boss", {
		action: "dissolve",
		name: "fixers",
	});
	expect(dissolveRes.ok).toBe(false);
	expect(dissolveRes.message).toContain("queued unclaimed task");
	expect(poolBy(loadTeam(paths1), "fixers")).toBeDefined();

	// 2) Temporary sweep: same stale in-memory snapshot, ledger still contains a waitingPool task.
	const dir2 = initGitRepo("ordon-pool-sweep-lock-");
	const paths2 = ordonPaths(dir2);
	ensureDirs(paths2);
	const team2 = loadTeam(paths2);
	hireMembers(team2, paths2, [{ name: "tw1", codename: "TW1", role: "worker", department: "" }]);
	team2.pools = [
		{
			name: "temp",
			role: "worker",
			department: "",
			members: ["tw1"],
			temporary: true,
			autoReleasePending: true,
			createdAt: new Date().toISOString(),
		},
	];
	alignPools(team2);
	saveTeam(paths2, team2);
	writeTaskLedger(paths2, new Map([["t-wait-sweep", waitingRecord("t-wait-sweep", "temp")]]));

	const staleTasks2 = new Map<string, AssignedTaskRecord>();
	let currentTeam = loadTeam(paths2);
	const sweepHost = {
		paths: paths2,
		closing: false,
		stopped: false,
		assignedTasks: staleTasks2,
		pending: new Map(),
		team: currentTeam,
		reload: () => {
			currentTeam = loadTeam(paths2);
			return currentTeam;
		},
		worktreeList: () => [],
		runningBgTasksOf: () => [],
		onWarning: () => {},
	} as unknown as RuntimeHost;
	const sweepHooks = {
		reloadAssignedTasks: () => staleTasks2,
		fireMembers: async () => ({ ok: true, status: "admitted", message: "", members: [] }),
		onChange: () => {},
	} as unknown as PoolSchedulerHooks;
	const swept = await sweepTemporaryPoolsForHost(sweepHost, sweepHooks);
	expect(swept.dissolved).toEqual([]);
	expect(poolBy(loadTeam(paths2), "temp")).toBeDefined();
});

it("pool drain explicitly warns for waitingPool tasks whose pool vanished or has no members", async () => {
	const dir = initGitRepo("ordon-pool-drain-warn-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
	]);
	saveTeam(paths, team);
	const warnings: string[] = [];
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: (w) => warnings.push(w) });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	const gates = new Map<string, () => void>();
	rt.pool.runTask = async (member) => {
		const activeRow = [...readTaskLedger(paths).values()].find((r) => r.target === member && r.state === "active");
		await new Promise<void>((resolve) => {
			gates.set(`${member}:${activeRow?.taskId ?? "x"}`, resolve);
		});
		return { status: "done", text: "done" };
	};

	expect(
		(await rt.handlePoolAction("boss", { action: "create", name: "fixers", role: "worker", members: ["w1", "w2"] })).ok,
	).toBe(true);
	const busy1 = await rt.createTask("fixers", "Busy 1", "boss");
	const busy2 = await rt.createTask("fixers", "Busy 2", "boss");
	expect(
		await waitUntil(
			() => gates.has(`${busy1.target}:${busy1.taskId}`) && gates.has(`${busy2.target}:${busy2.taskId}`),
		),
	).toBe(true);
	const queued = await rt.createTask("fixers", "Queued", "boss");
	expect(queued.waitingPool).toBe(true);

	// Simulate a pool that disappeared from disk (e.g. legacy data or a previous race).
	const missingTeam = loadTeam(paths);
	missingTeam.pools = (missingTeam.pools ?? []).filter((p) => p.name !== "fixers");
	alignPools(missingTeam);
	saveTeam(paths, missingTeam);
	warnings.length = 0;
	expect(rt.drainPoolQueue("fixers").claimed).toEqual([]);
	expect(warnings.some((w) => w.includes(queued.taskId) && w.includes("no longer exists"))).toBe(true);
	expect(readTaskLedger(paths).get(queued.taskId)?.waitingPool).toBe(true);
	// Repeated drain with the same unchanged orphan reason must not spam duplicate warnings.
	warnings.length = 0;
	expect(rt.drainPoolQueue("fixers").claimed).toEqual([]);
	expect(warnings).toEqual([]);

	// Simulate a pool record that exists but has zero members.
	const emptyTeam = loadTeam(paths);
	emptyTeam.pools = [
		{ name: "fixers", role: "worker", department: "", members: [], createdAt: new Date().toISOString() },
	];
	alignPools(emptyTeam);
	saveTeam(paths, emptyTeam);
	warnings.length = 0;
	expect(rt.drainPoolQueue("fixers").claimed).toEqual([]);
	expect(warnings.some((w) => w.includes(queued.taskId) && w.includes("has no members"))).toBe(true);
	expect(readTaskLedger(paths).get(queued.taskId)?.waitingPool).toBe(true);
	warnings.length = 0;
	expect(rt.drainPoolQueue("fixers").claimed).toEqual([]);
	expect(warnings).toEqual([]);

	for (const resolve of gates.values()) resolve();
});

it("pool waiting path validates and derives reviewOf/followUpOf and normalizes acceptance/contextMode", async () => {
	const dir = initGitRepo("ordon-pool-linkage-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
		{ name: "w3", codename: "W3", role: "worker", department: "" },
		{ name: "author", codename: "Author", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberTaskReadOnly = async () => {};
	rt.pool.setMemberWriteScope = async () => {};

	let holdNewTurns = true;
	const gates = new Map<string, () => void>();
	rt.pool.runTask = async (member) => {
		const activeRow = [...readTaskLedger(paths).values()].find((r) => r.target === member && r.state === "active");
		if (holdNewTurns) {
			await new Promise<void>((resolve) => {
				gates.set(`${member}:${activeRow?.taskId ?? "x"}`, resolve);
			});
		}
		return { status: "done", text: "done" };
	};

	const created = await rt.handlePoolAction("boss", {
		action: "create",
		name: "fixers",
		role: "worker",
		members: ["w1", "w2"],
	});
	expect(created.ok, created.message).toBe(true);
	const solo = await rt.handlePoolAction("boss", {
		action: "create",
		name: "solo",
		role: "worker",
		members: ["w3"],
	});
	expect(solo.ok, solo.message).toBe(true);

	const deliverPending = async (member: string, taskId: string, requestId: string) => {
		await waitUntil(() => gates.has(`${member}:${taskId}`));
		const del = await rt.handleMemberRpc(member, {
			kind: "deliver",
			requestId,
			generation: 1,
			taskId,
			fields: { summary: "Found #1 issue" },
			body: "## Summary\n\nFound #1 issue",
			expectedVersion: 1,
		});
		expect(del.ok, del.text).toBe(true);
		gates.get(`${member}:${taskId}`)?.();
		await waitUntil(() => readTaskLedger(paths).get(taskId)?.state === "pending_review");
		expect(readTaskLedger(paths).get(taskId)?.state).toBe("pending_review");
	};

	const subject = await rt.createTask("author", "Audit target", "boss", undefined, {
		readOnly: true,
		files: ["app.ts"],
	});
	await deliverPending("author", subject.taskId, "del-subject");

	const subject2 = await rt.createTask("author", "Follow-up target", "boss", undefined, {
		readOnly: true,
		files: ["app.ts"],
	});
	await deliverPending("author", subject2.taskId, "del-subject2");

	const subject3 = await rt.createTask("w3", "Audit solo target", "boss", undefined, { readOnly: true });
	await deliverPending("w3", subject3.taskId, "del-subject3");

	// Occupy both fixers so the next pool task takes the waiting-queue path.
	const busy1 = await rt.createTask("fixers", "Busy 1", "boss", undefined, { readOnly: true });
	const busy2 = await rt.createTask("fixers", "Busy 2", "boss", undefined, { readOnly: true });
	expect(busy1.waitingPool).toBeUndefined();
	expect(busy2.waitingPool).toBeUndefined();
	await waitUntil(
		() => gates.has(`${busy1.target}:${busy1.taskId}`) && gates.has(`${busy2.target}:${busy2.taskId}`),
	);

	// Validation runs before enqueueing even while every pool member is busy.
	await expect(rt.createTask("fixers", "", "boss", undefined, { reviewOf: busy1.taskId })).rejects.toThrow(/still active/i);
	await expect(rt.createTask("fixers", "", "w1", undefined, { reviewOf: subject.taskId })).rejects.toThrow(
		/outside your management scope/i,
	);
	await expect(rt.createTask("solo", "", "boss", undefined, { reviewOf: subject3.taskId })).rejects.toThrow(
		/cannot review their own task/i,
	);
	await expect(
		rt.createTask("fixers", "Bad context mode", "boss", undefined, { contextMode: "bogus" as never }),
	).rejects.toThrow(/Invalid contextMode/i);

	// reviewOf queued task inherits the review header, files, title, and forced readOnly.
	const review = await rt.createTask("fixers", "", "boss", undefined, { reviewOf: subject.taskId });
	expect(review.waitingPool).toBe(true);
	expect(review.reviewOf).toBe(subject.taskId);
	expect(review.reviewOfVersion).toBe(1);
	let rec = readTaskLedger(paths).get(review.taskId)!;
	expect(rec.reviewOf).toBe(subject.taskId);
	expect(rec.reviewOfVersion).toBe(1);
	expect(rec.readOnly).toBe(true);
	expect(rec.dispatchSpec?.readOnly).toBe(true);
	expect(rec.title?.startsWith("Review ")).toBe(true);
	expect(rec.text).toContain(`[Review target] task=${subject.taskId}`);
	expect(rec.text).toContain('Finish with deliver({ verdict: "pass" | "fail" }) and lead summary with your clear verdict.');
	expect(rec.brief?.files?.some((f) => f.includes(`${subject.taskId}.v1.md`))).toBe(true);

	// contextMode is strictly normalized before the row is persisted.
	const normalized = await rt.createTask("fixers", "Normalized queued", "boss", undefined, {
		contextMode: " FRESH " as never,
	});
	expect(normalized.waitingPool).toBe(true);
	rec = readTaskLedger(paths).get(normalized.taskId)!;
	expect(rec.contextMode).toBe("fresh");
	expect(rec.dispatchSpec?.contextMode).toBe("fresh");

	// followUpOf queued task inherits report/files/context and closeSource still closes the source.
	const followUp = await rt.createTask("fixers", "Fix finding", "boss", undefined, {
		followUpOf: subject2.taskId,
		findingRef: "#1",
		closeSource: true,
	});
	expect(followUp.waitingPool).toBe(true);
	expect(followUp.sourceClosed).toBe(true);
	expect(readTaskLedger(paths).get(subject2.taskId)).toBeUndefined();
	rec = readTaskLedger(paths).get(followUp.taskId)!;
	expect(rec.followUpOf).toBe(subject2.taskId);
	expect(rec.findingRef).toBe("#1");
	expect(rec.text).toContain(`[Follow-up of ${subject2.taskId} (#1)]`);
	expect(rec.text).toContain("Found #1 issue");
	expect(rec.brief?.files?.some((f) => f.includes(`${subject2.taskId}.v1.md`))).toBe(true);
	expect(rec.brief?.files).toContain("app.ts");

	holdNewTurns = false;
	for (const resolve of gates.values()) resolve();
});

it("waitingPool reviewOf claims and delivers review verdict onto the subject task", async () => {
	const dir = initGitRepo("ordon-pool-review-link-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
		{ name: "author", codename: "Author", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberTaskReadOnly = async () => {};
	rt.pool.setMemberWriteScope = async () => {};

	let holdNewTurns = true;
	const gates = new Map<string, () => void>();
	rt.pool.runTask = async (member) => {
		const activeRow = [...readTaskLedger(paths).values()].find((r) => r.target === member && r.state === "active");
		if (holdNewTurns) {
			await new Promise<void>((resolve) => {
				gates.set(`${member}:${activeRow?.taskId ?? "x"}`, resolve);
			});
		}
		return { status: "done", text: "done" };
	};

	const created = await rt.handlePoolAction("boss", {
		action: "create",
		name: "fixers",
		role: "worker",
		members: ["w1", "w2"],
	});
	expect(created.ok, created.message).toBe(true);

	const deliverPending = async (member: string, taskId: string, requestId: string) => {
		await waitUntil(() => gates.has(`${member}:${taskId}`));
		const del = await rt.handleMemberRpc(member, {
			kind: "deliver",
			requestId,
			generation: 1,
			taskId,
			fields: { summary: "Work done." },
			body: "## Summary\n\nWork done.",
			expectedVersion: 1,
		});
		expect(del.ok, del.text).toBe(true);
		gates.get(`${member}:${taskId}`)?.();
		expect(await waitUntil(() => readTaskLedger(paths).get(taskId)?.state === "pending_review")).toBe(true);
	};

	const subjectB = await rt.createTask("author", "Review link deliver target", "boss", undefined, {
		readOnly: true,
		files: ["app.ts"],
	});
	await deliverPending("author", subjectB.taskId, "del-subj-b");

	// Occupy both fixers so a reviewOf dispatch enters the waiting pool.
	const busy1 = await rt.createTask("fixers", "Busy 1", "boss", undefined, { readOnly: true });
	const busy2 = await rt.createTask("fixers", "Busy 2", "boss", undefined, { readOnly: true });
	expect(
		await waitUntil(
			() => gates.has(`${busy1.target}:${busy1.taskId}`) && gates.has(`${busy2.target}:${busy2.taskId}`),
		),
	).toBe(true);

	const reviewB = await rt.createTask("fixers", "", "boss", undefined, { reviewOf: subjectB.taskId });
	expect(reviewB.waitingPool).toBe(true);

	// Free one fixer; the queued review claims and delivers a verdict onto the subject.
	await deliverPending(busy1.target, busy1.taskId, "del-busy1");
	expect(await waitUntil(() => readTaskLedger(paths).get(reviewB.taskId)?.waitingPool !== true)).toBe(true);
	const claimedTarget = readTaskLedger(paths).get(reviewB.taskId)!.target;
	expect(await waitUntil(() => gates.has(`${claimedTarget}:${reviewB.taskId}`))).toBe(true);

	const delReview = await rt.handleMemberRpc(claimedTarget, {
		kind: "deliver",
		requestId: "del-review-b",
		generation: 1,
		taskId: reviewB.taskId,
		fields: { summary: "Accepted — linked review passed.", verdict: "pass" },
		body: "## Summary\n\nAccepted — linked review passed.",
		expectedVersion: 1,
	});
	expect(delReview.ok, delReview.text).toBe(true);
	gates.get(`${claimedTarget}:${reviewB.taskId}`)?.();
	expect(await waitUntil(() => readTaskLedger(paths).get(subjectB.taskId)?.reviewVerdict?.status === "accepted")).toBe(true);
	const settled = readTaskLedger(paths).get(subjectB.taskId)!;
	expect(settled.reviewVerdict).toMatchObject({ status: "accepted", reviewTaskId: reviewB.taskId });

	holdNewTurns = false;
	for (const resolve of gates.values()) resolve();
});

it("temporary pool auto-dissolves once all tasks settle and tombstone prevents stale merge resurrection", async () => {
	const dir = initGitRepo("ordon-pool-temp-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	saveTeam(paths, loadTeam(paths));

	const warnings: string[] = [];
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: (w) => warnings.push(w) });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.runTask = async () => ({ status: "done", text: "done" });

	const hireTool = createHireTool(() => rt);
	const created = await hireTool.execute(
		"h-burst",
		{
			pools: [
				{
					name: "burst",
					role: "worker",
					temporary: true,
					members: [{ name: "tw1", codename: "TW1" }],
				},
			],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(created.isError, JSON.stringify(created.content)).not.toBe(true);
	const staleSnapshot = loadTeam(paths);
	expect(poolBy(staleSnapshot, "burst")?.temporary).toBe(true);

	const task = await rt.createTask("burst", "Quick read-only check", "boss", undefined, { readOnly: true });
	await rt.settlePending(5_000);
	const fin = await rt.finishTask("boss", task.taskId, { outcome: "done" });
	expect(fin.ok, fin.message).toBe(true);

	const after = loadTeam(paths);
	expect(poolBy(after, "burst")).toBeUndefined();
	expect(after.dissolvedPools?.burst).toBeGreaterThan(0);
	expect(after.members.tw1).toBeUndefined();

	// Union-merging a stale snapshot that still had `burst` must NOT resurrect it!
	const merged = mergeTeam(staleSnapshot, after);
	expect(poolBy(merged, "burst")).toBeUndefined();
});

it("pool waiting queue validates dependsOn (unknown, cross-scope, cycle) before enqueue", async () => {
	const dir = initGitRepo("ordon-pool-deps-validate-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "lead", codename: "Lead", role: "manager", department: "" },
	]);
	createDepartment(team, paths, { name: "backend", manager: "lead" });
	hireMembers(team, paths, [
		{ name: "be1", codename: "BE1", role: "worker", department: "backend" },
		{ name: "be2", codename: "BE2", role: "worker", department: "backend" },
	]);
	saveTeam(paths, team);

	const warnings: string[] = [];
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: (w) => warnings.push(w) });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	let releasedAll = false;
	const waiters: Array<() => void> = [];
	rt.pool.runTask = async () => {
		await new Promise<void>((resolve) => {
			if (releasedAll) resolve();
			else waiters.push(resolve);
		});
		return { status: "done", text: "done" };
	};

	const created = await rt.handlePoolAction("lead", {
		action: "create",
		name: "be-pool",
		role: "worker",
		members: ["be1", "be2"],
	});
	expect(created.ok, created.message).toBe(true);
	const busy1 = await rt.createTask("be-pool", "Busy 1", "lead");
	const busy2 = await rt.createTask("be-pool", "Busy 2", "lead");
	expect(busy1.waitingPool).toBeUndefined();
	expect(busy2.waitingPool).toBeUndefined();
	const outside = await rt.createTask("w1", "Outside department upstream", "boss");
	const rowsBefore = readTaskLedger(paths).size;

	await expect(
		rt.createTask("be-pool", "Unknown upstream", "lead", undefined, {
			dependsOn: [{ taskId: "t-missing", condition: "delivered" }],
		}),
	).rejects.toThrow(/unknown task/);
	await expect(
		rt.createTask("be-pool", "Cross scope upstream", "lead", undefined, {
			dependsOn: [{ taskId: outside.taskId, condition: "delivered" }],
		}),
	).rejects.toThrow(/outside your management scope/);
	await expect(
		rt.createTask(
			"be-pool",
			"Self cycle",
			"lead",
			undefined,
			{ dependsOn: [{ taskId: "t-self-cycle", condition: "delivered" }] },
			undefined,
			{ taskId: "t-self-cycle", workflowId: "wf-pool-deps", workflowNodeId: "n-self", workflowNodeKind: "work" },
		),
	).rejects.toThrow(/cannot depend on itself/);
	expect(readTaskLedger(paths).size).toBe(rowsBefore);
	expect(readTaskLedger(paths).get("t-self-cycle")).toBeUndefined();

	// Two-node cycle through the shared validator used by both dispatch and pool enqueue.
	const cycleTasks = new Map<string, AssignedTaskRecord>([
		[
			"t-cycle-b",
			{
				taskId: "t-cycle-b",
				target: "be1",
				assigner: "lead",
				assignerLabel: "Lead",
				text: "cycle b",
				reportPath: "",
				state: "queued",
				dependsOn: [{ taskId: "t-cycle-a", condition: "delivered" }],
				createdAt: 1,
			},
		],
	]);
	expect(() =>
		validateTaskDependencyLinks({
			taskId: "t-cycle-a",
			deps: [{ taskId: "t-cycle-b", condition: "delivered" }],
			openTasks: cycleTasks,
			historyById: new Map(),
			assigner: "lead",
			assignerDept: "backend",
			team: loadTeam(paths),
			hasLiveWorktree: () => false,
		}),
	).toThrow(/circular dependency/);

	releasedAll = true;
	for (const resolve of waiters) resolve();
});

it("pool waiting task with unmet dependsOn is not claimed until upstream gate is satisfied", async () => {
	const dir = initGitRepo("ordon-pool-deps-gate-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const warnings: string[] = [];
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: (w) => warnings.push(w) });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	const gates = new Map<string, () => void>();
	const finished: string[] = [];
	let releasedAll = false;
	rt.pool.runTask = async (member) => {
		const activeRow = [...readTaskLedger(paths).values()].find((r) => r.target === member && r.state === "active");
		const key = `${member}:${activeRow?.taskId ?? "x"}`;
		await new Promise<void>((resolve) => {
			if (releasedAll) resolve();
			else gates.set(key, resolve);
		});
		finished.push(member);
		return { status: "done", text: "done" };
	};

	const created = await rt.handlePoolAction("boss", {
		action: "create",
		name: "fixers",
		role: "worker",
		members: ["w1", "w2"],
	});
	expect(created.ok, created.message).toBe(true);
	const t1 = await rt.createTask("fixers", "Upstream task", "boss");
	const t2 = await rt.createTask("fixers", "Filler task", "boss");
	expect(t1.waitingPool).toBeUndefined();
	expect(t2.waitingPool).toBeUndefined();
	const t3 = await rt.createTask("fixers", "Dependent task", "boss", undefined, {
		dependsOn: [{ taskId: t1.taskId, condition: "delivered" }],
	});
	expect(t3.waitingPool).toBe(true);
	expect(readTaskLedger(paths).get(t3.taskId)?.dependsOn).toEqual([{ taskId: t1.taskId, condition: "delivered" }]);

	const startDeadline = Date.now() + 5_000;
	while (
		Date.now() < startDeadline &&
		!(gates.has(`${t1.target}:${t1.taskId}`) && gates.has(`${t2.target}:${t2.taskId}`))
	) {
		await new Promise((r) => setTimeout(r, 15));
	}
	expect(gates.has(`${t1.target}:${t1.taskId}`)).toBe(true);
	expect(gates.has(`${t2.target}:${t2.taskId}`)).toBe(true);

	// Free the filler task's member while t1 is still undelivered: t3 must stay queued despite an idle member.
	const del2 = await rt.handleMemberRpc(t2.target, {
		kind: "deliver",
		requestId: "del-t2",
		generation: 1,
		taskId: t2.taskId,
		fields: { summary: "Filler done." },
		body: "## Summary\n\nFiller done.",
		expectedVersion: 1,
	});
	expect(del2.ok, del2.text).toBe(true);
	gates.get(`${t2.target}:${t2.taskId}`)?.();
	const idleDeadline = Date.now() + 5_000;
	while (Date.now() < idleDeadline && !finished.includes(t2.target)) {
		await new Promise((r) => setTimeout(r, 15));
	}
	await new Promise((r) => setTimeout(r, 150));
	expect(readTaskLedger(paths).get(t3.taskId)?.waitingPool).toBe(true);
	expect(readTaskLedger(paths).get(t3.taskId)?.target).toBe("pool:fixers");

	// Once t1 delivers, the dependency gate opens and the next pool drain claims t3 onto an idle member.
	const del1 = await rt.handleMemberRpc(t1.target, {
		kind: "deliver",
		requestId: "del-t1",
		generation: 1,
		taskId: t1.taskId,
		fields: { summary: "Upstream done." },
		body: "## Summary\n\nUpstream done.",
		expectedVersion: 1,
	});
	expect(del1.ok, del1.text).toBe(true);
	gates.get(`${t1.target}:${t1.taskId}`)?.();
	const claimDeadline = Date.now() + 5_000;
	while (Date.now() < claimDeadline && readTaskLedger(paths).get(t3.taskId)?.waitingPool === true) {
		await new Promise((r) => setTimeout(r, 15));
	}
	const claimed = readTaskLedger(paths).get(t3.taskId);
	expect(claimed?.waitingPool).toBeUndefined();
	expect(["w1", "w2"]).toContain(claimed?.target);

	releasedAll = true;
	for (const resolve of gates.values()) resolve();
});

it("direct-member upstream deliver wakes a dependency-gated pool waiting row", async () => {
	const dir = initGitRepo("ordon-pool-deps-direct-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
		{ name: "up", codename: "UP", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	const gates = new Map<string, () => void>();
	const finished: string[] = [];
	let releasedAll = false;
	rt.pool.runTask = async (member) => {
		const activeRow = [...readTaskLedger(paths).values()].find((r) => r.target === member && r.state === "active");
		const key = `${member}:${activeRow?.taskId ?? "x"}`;
		await new Promise<void>((resolve) => {
			if (releasedAll) resolve();
			else gates.set(key, resolve);
		});
		finished.push(member);
		return { status: "done", text: "done" };
	};

	const created = await rt.handlePoolAction("boss", {
		action: "create",
		name: "fixers",
		role: "worker",
		members: ["w1", "w2"],
	});
	expect(created.ok, created.message).toBe(true);
	const busy1 = await rt.createTask("fixers", "Busy 1", "boss");
	const busy2 = await rt.createTask("fixers", "Busy 2", "boss");
	expect(await waitUntil(() => gates.has(`${busy1.target}:${busy1.taskId}`) && gates.has(`${busy2.target}:${busy2.taskId}`))).toBe(
		true,
	);

	const upstream = await rt.createTask("up", "Direct upstream", "boss");
	expect(await waitUntil(() => gates.has(`up:${upstream.taskId}`))).toBe(true);
	const dependent = await rt.createTask("fixers", "Dependent task", "boss", undefined, {
		dependsOn: [{ taskId: upstream.taskId, condition: "delivered" }],
	});
	expect(dependent.waitingPool).toBe(true);

	// Free a pool member while the direct upstream is still undelivered: the dependent stays queued.
	const delBusy = await rt.handleMemberRpc(busy1.target, {
		kind: "deliver",
		requestId: "del-busy",
		generation: 1,
		taskId: busy1.taskId,
		fields: { summary: "Busy done." },
		body: "## Summary\n\nBusy done.",
		expectedVersion: 1,
	});
	expect(delBusy.ok, delBusy.text).toBe(true);
	gates.get(`${busy1.target}:${busy1.taskId}`)?.();
	expect(await waitUntil(() => finished.includes(busy1.target))).toBe(true);
	await new Promise((r) => setTimeout(r, 120));
	expect(readTaskLedger(paths).get(dependent.taskId)?.waitingPool).toBe(true);

	// Direct-member deliver must wake the waiting pool row without any pool-scoped drain.
	const delUp = await rt.handleMemberRpc("up", {
		kind: "deliver",
		requestId: "del-up",
		generation: 1,
		taskId: upstream.taskId,
		fields: { summary: "Upstream done." },
		body: "## Summary\n\nUpstream done.",
		expectedVersion: 1,
	});
	expect(delUp.ok, delUp.text).toBe(true);
	gates.get(`up:${upstream.taskId}`)?.();
	expect(await waitUntil(() => readTaskLedger(paths).get(dependent.taskId)?.waitingPool !== true)).toBe(true);
	expect(readTaskLedger(paths).get(dependent.taskId)?.target).toBe(busy1.target);

	releasedAll = true;
	for (const resolve of gates.values()) resolve();
});

it("cross-pool upstream deliver wakes a dependency-gated pool waiting row in another pool", async () => {
	const dir = initGitRepo("ordon-pool-deps-cross-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
		{ name: "w3", codename: "W3", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	const gates = new Map<string, () => void>();
	const finished: string[] = [];
	let releasedAll = false;
	rt.pool.runTask = async (member) => {
		const activeRow = [...readTaskLedger(paths).values()].find((r) => r.target === member && r.state === "active");
		const key = `${member}:${activeRow?.taskId ?? "x"}`;
		await new Promise<void>((resolve) => {
			if (releasedAll) resolve();
			else gates.set(key, resolve);
		});
		finished.push(member);
		return { status: "done", text: "done" };
	};

	expect((await rt.handlePoolAction("boss", { action: "create", name: "fixers", role: "worker", members: ["w1", "w2"] })).ok).toBe(true);
	expect((await rt.handlePoolAction("boss", { action: "create", name: "other", role: "worker", members: ["w3"] })).ok).toBe(true);
	const busy1 = await rt.createTask("fixers", "Busy 1", "boss");
	const busy2 = await rt.createTask("fixers", "Busy 2", "boss");
	const otherTask = await rt.createTask("other", "Other pool upstream", "boss");
	expect(
		await waitUntil(
			() =>
				gates.has(`${busy1.target}:${busy1.taskId}`) &&
				gates.has(`${busy2.target}:${busy2.taskId}`) &&
				gates.has(`w3:${otherTask.taskId}`),
		),
	).toBe(true);
	const dependent = await rt.createTask("fixers", "Cross-pool dependent", "boss", undefined, {
		dependsOn: [{ taskId: otherTask.taskId, condition: "delivered" }],
	});
	expect(dependent.waitingPool).toBe(true);

	const delBusy = await rt.handleMemberRpc(busy1.target, {
		kind: "deliver",
		requestId: "del-busy",
		generation: 1,
		taskId: busy1.taskId,
		fields: { summary: "Busy done." },
		body: "## Summary\n\nBusy done.",
		expectedVersion: 1,
	});
	expect(delBusy.ok, delBusy.text).toBe(true);
	gates.get(`${busy1.target}:${busy1.taskId}`)?.();
	expect(await waitUntil(() => finished.includes(busy1.target))).toBe(true);
	await new Promise((r) => setTimeout(r, 120));
	expect(readTaskLedger(paths).get(dependent.taskId)?.waitingPool).toBe(true);

	const delOther = await rt.handleMemberRpc("w3", {
		kind: "deliver",
		requestId: "del-other",
		generation: 1,
		taskId: otherTask.taskId,
		fields: { summary: "Other upstream done." },
		body: "## Summary\n\nOther upstream done.",
		expectedVersion: 1,
	});
	expect(delOther.ok, delOther.text).toBe(true);
	gates.get(`w3:${otherTask.taskId}`)?.();
	expect(await waitUntil(() => readTaskLedger(paths).get(dependent.taskId)?.waitingPool !== true)).toBe(true);
	expect(readTaskLedger(paths).get(dependent.taskId)?.target).toBe(busy1.target);

	releasedAll = true;
	for (const resolve of gates.values()) resolve();
});

it("merged dependency satisfied by worktree merge wakes a pool waiting row", async () => {
	const dir = initGitRepo("ordon-pool-deps-merge-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
		{ name: "iso", codename: "ISO", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	rt.pool.releaseMemberDir = async () => {};
	const gates = new Map<string, () => void>();
	const finished: string[] = [];
	let releasedAll = false;
	rt.pool.runTask = async (member) => {
		const activeRow = [...readTaskLedger(paths).values()].find((r) => r.target === member && r.state === "active");
		const key = `${member}:${activeRow?.taskId ?? "x"}`;
		await new Promise<void>((resolve) => {
			if (releasedAll) resolve();
			else gates.set(key, resolve);
		});
		finished.push(member);
		return { status: "done", text: "done" };
	};

	expect((await rt.handlePoolAction("boss", { action: "create", name: "fixers", role: "worker", members: ["w1", "w2"] })).ok).toBe(true);
	const busy1 = await rt.createTask("fixers", "Busy 1", "boss");
	const busy2 = await rt.createTask("fixers", "Busy 2", "boss");
	expect(await waitUntil(() => gates.has(`${busy1.target}:${busy1.taskId}`) && gates.has(`${busy2.target}:${busy2.taskId}`))).toBe(
		true,
	);
	const upstream = await rt.createTask("iso", "Isolated upstream", "boss", undefined, { isolate: true });
	expect(await waitUntil(() => gates.has(`iso:${upstream.taskId}`) && boundDirs.has("iso"))).toBe(true);
	writeFileSync(join(boundDirs.get("iso")!, "merged.txt"), "merged\n", "utf8");
	const dependent = await rt.createTask("fixers", "Merged dependent", "boss", undefined, {
		dependsOn: [{ taskId: upstream.taskId, condition: "merged" }],
	});
	expect(dependent.waitingPool).toBe(true);

	const delUp = await rt.handleMemberRpc("iso", {
		kind: "deliver",
		requestId: "del-iso",
		generation: 1,
		taskId: upstream.taskId,
		fields: { summary: "Isolated upstream done." },
		body: "## Summary\n\nIsolated upstream done.",
		expectedVersion: 1,
	});
	expect(delUp.ok, delUp.text).toBe(true);
	gates.get(`iso:${upstream.taskId}`)?.();
	expect(await waitUntil(() => finished.includes("iso"))).toBe(true);

	const delBusy = await rt.handleMemberRpc(busy1.target, {
		kind: "deliver",
		requestId: "del-busy",
		generation: 1,
		taskId: busy1.taskId,
		fields: { summary: "Busy done." },
		body: "## Summary\n\nBusy done.",
		expectedVersion: 1,
	});
	expect(delBusy.ok, delBusy.text).toBe(true);
	gates.get(`${busy1.target}:${busy1.taskId}`)?.();
	expect(await waitUntil(() => finished.includes(busy1.target))).toBe(true);
	await new Promise((r) => setTimeout(r, 120));
	expect(readTaskLedger(paths).get(dependent.taskId)?.waitingPool).toBe(true);

	const merged = rt.mergeWorktree(upstream.taskId);
	expect(merged.ok, merged.message).toBe(true);
	expect(await waitUntil(() => readTaskLedger(paths).get(dependent.taskId)?.waitingPool !== true)).toBe(true);
	expect(readTaskLedger(paths).get(dependent.taskId)?.target).toBe(busy1.target);

	releasedAll = true;
	for (const resolve of gates.values()) resolve();
});

it("blocked upstream persists dependencyBlock and notifies the assigner for a pool waiting row", async () => {
	const dir = initGitRepo("ordon-pool-deps-blocked-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
		{ name: "up", codename: "UP", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const bossPayloads: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-pool-deps-blocked",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
		onWarning: () => {},
	});
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	const gates = new Map<string, () => void>();
	const upStarted = deferred<void>();
	const upRelease = deferred<void>();
	let releasedAll = false;
	rt.pool.runTask = async (member) => {
		if (member === "up") {
			upStarted.resolve();
			await upRelease.promise;
			return { status: "failed", text: "", error: "build crashed" };
		}
		const activeRow = [...readTaskLedger(paths).values()].find((r) => r.target === member && r.state === "active");
		const key = `${member}:${activeRow?.taskId ?? "x"}`;
		await new Promise<void>((resolve) => {
			if (releasedAll) resolve();
			else gates.set(key, resolve);
		});
		return { status: "done", text: "done" };
	};

	expect((await rt.handlePoolAction("boss", { action: "create", name: "fixers", role: "worker", members: ["w1", "w2"] })).ok).toBe(true);
	const busy1 = await rt.createTask("fixers", "Busy 1", "boss");
	const busy2 = await rt.createTask("fixers", "Busy 2", "boss");
	expect(await waitUntil(() => gates.has(`${busy1.target}:${busy1.taskId}`) && gates.has(`${busy2.target}:${busy2.taskId}`))).toBe(
		true,
	);
	const upstream = await rt.createTask("up", "Failing upstream", "boss");
	await upStarted.promise;
	const dependent = await rt.createTask("fixers", "Blocked dependent", "boss", undefined, {
		dependsOn: [{ taskId: upstream.taskId, condition: "delivered" }],
	});
	expect(dependent.waitingPool).toBe(true);

	upRelease.resolve();
	expect(
		await waitUntil(() =>
			(readTaskLedger(paths).get(dependent.taskId)?.dependencyBlock?.reason ?? "").includes(
				`upstream ${upstream.taskId} failed`,
			),
		),
	).toBe(true);
	const blockedRow = readTaskLedger(paths).get(dependent.taskId);
	expect(blockedRow?.waitingPool).toBe(true);
	expect(blockedRow?.dependencyBlock?.reason).toContain(`upstream ${upstream.taskId} failed`);
	expect(bossPayloads.some((p) => p.includes(dependent.taskId) && p.includes("is blocked"))).toBe(true);

	releasedAll = true;
	for (const resolve of gates.values()) resolve();
});

it("sitting department manager manages department-scoped pool via member RPC with strict tier isolation", async () => {
	const dir = initGitRepo("ordon-pool-mgr-rpc-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "lead", codename: "Lead", role: "manager", department: "" },
		{ name: "boss-w1", codename: "BW1", role: "worker", department: "" },
	]);
	createDepartment(team, paths, { name: "backend", manager: "lead" });
	hireMembers(team, paths, [
		{ name: "be1", codename: "BE1", role: "worker", department: "backend" },
		{ name: "be2", codename: "BE2", role: "worker", department: "backend" },
	]);
	saveTeam(paths, team);

	const warnings: string[] = [];
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: (w) => warnings.push(w) });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.runTask = async () => ({ status: "done", text: "done" });

	// Boss creates a boss-tier pool
	await rt.handlePoolAction("boss", { action: "create", name: "boss-pool", role: "worker", members: ["boss-w1"] });

	const mgrPoolTool = createMemberPoolTool(
		1,
		() => true,
		(req) => rt.handleMemberRpc("lead", req),
	);

	// Manager cannot touch boss-tier pool
	const forbidden = await mgrPoolTool.execute(
		"mp1",
		{ action: "dissolve", name: "boss-pool" },
		undefined,
		undefined,
		{} as never,
	);
	expect(forbidden.isError).toBe(true);

	// Manager creates a department-scoped pool via member RPC
	const created = await mgrPoolTool.execute(
		"mp2",
		{ action: "create", name: "be-pool", role: "worker", members: ["be1", "be2"] },
		undefined,
		undefined,
		{} as never,
	);
	expect(created.isError).not.toBe(true);
	expect(poolBy(loadTeam(paths), "be-pool")?.department).toBe("backend");

	// Manager dispatches a workflow directly to "be-pool" via member_rpc create_wf
	const dispatched = await rt.handleMemberRpc("lead", {
		kind: "create_wf",
		requestId: "del-be-pool",
		generation: 1,
		target: "be-pool",
		goal: "Inspect backend cache",
		readOnly: true,
	});
	expect(dispatched.ok, dispatched.text).toBe(true);
	expect(dispatched.details?.wfId).toBeTruthy();
});

it("finish_task(cancelled) on a waitingPool task settles without InvalidNameError on the pool target", async () => {
	const dir = initGitRepo("ordon-pool-cancel-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "W1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	const gates = new Map<string, () => void>();
	rt.pool.runTask = async (member) => {
		const activeRow = [...readTaskLedger(paths).values()].find((r) => r.target === member && r.state === "active");
		await new Promise<void>((resolve) => {
			gates.set(`${member}:${activeRow?.taskId ?? "x"}`, resolve);
		});
		return { status: "done", text: "done" };
	};
	expect(
		(await rt.handlePoolAction("boss", { action: "create", name: "fixers", role: "worker", members: ["w1"] })).ok,
	).toBe(true);
	const busy = await rt.createTask("fixers", "Busy", "boss");
	expect(await waitUntil(() => gates.has(`${busy.target}:${busy.taskId}`))).toBe(true);
	const queued = await rt.createTask("fixers", "Queued", "boss");
	expect(queued.waitingPool).toBe(true);
	expect(readTaskLedger(paths).get(queued.taskId)?.target).toBe("pool:fixers");

	// Cancel the unclaimed pool-queued task: its target is the pseudo target "pool:fixers", which must never be looked
	// up in the member status tracker (that lookup validates member names and throws InvalidNameError on the colon).
	const cancelled = await rt.finishTask("boss", queued.taskId, { outcome: "cancelled" });
	expect(cancelled.ok, cancelled.message).toBe(true);
	expect(readTaskLedger(paths).has(queued.taskId)).toBe(false);

	// A genuinely malformed member name must still fail closed in the status tracker.
	expect(() => rt.tracker.get("pool:fixers")).toThrow(/Invalid/i);

	for (const resolve of gates.values()) resolve();
});

it("pool VizEvents emit two-hop dispatcher -> pool -> member for immediate claims, queue -> pool on busy, and pool -> member on drain", async () => {
	const dir = initGitRepo("ordon-pool-viz-relay-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "W1", role: "worker", department: "" }]);
	saveTeam(paths, team);

	type MsgEvent = {
		kind: string;
		from?: string;
		fromLabel?: string;
		to?: string;
		toLabel?: string;
		messageKind?: string;
		ok?: boolean;
		taskId?: string;
	};
	const viz: MsgEvent[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		deliverToBoss: () => true,
		onWarning: () => {},
		onViz: (event) => viz.push(event as unknown as MsgEvent),
		sessionId: "sess-pool-viz-relay",
	});
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	const gates = new Map<string, () => void>();
	rt.pool.runTask = async (member) => {
		const activeRow = [...readTaskLedger(paths).values()].find((r) => r.target === member && r.state === "active");
		await new Promise<void>((resolve) => {
			gates.set(`${member}:${activeRow?.taskId ?? "x"}`, resolve);
		});
		return { status: "done", text: "done" };
	};
	expect(
		(await rt.handlePoolAction("boss", { action: "create", name: "fixers", role: "worker", members: ["w1"] })).ok,
	).toBe(true);

	// 1) Immediate claim: boss -> pool:fixers followed by pool:fixers -> w1 sharing taskId.
	viz.length = 0;
	const firstTask = await rt.createTask("fixers", "First pool task", "boss");
	expect(await waitUntil(() => gates.has(`w1:${firstTask.taskId}`))).toBe(true);
	const firstMsgs = viz.filter((e) => e.kind === "message" && e.taskId === firstTask.taskId);
	expect(firstMsgs.map((e) => `${e.from}->${e.to}:${e.messageKind}`)).toEqual([
		"boss->pool:fixers:assign",
		"pool:fixers->w1:assign",
	]);
	expect(firstMsgs[0]!.toLabel).toBe("⊞ fixers");
	expect(firstMsgs[1]!.fromLabel).toBe("⊞ fixers");

	// 2) Busy pool: second task queues with a single boss -> pool:fixers event (nothing forwarded to w1 yet).
	viz.length = 0;
	const queuedTask = await rt.createTask("fixers", "Queued pool task", "boss");
	expect(queuedTask.waitingPool).toBe(true);
	const queuedMsgs = viz.filter((e) => e.kind === "message" && e.taskId === queuedTask.taskId);
	expect(queuedMsgs.map((e) => `${e.from}->${e.to}:${e.messageKind}`)).toEqual(["boss->pool:fixers:assign"]);

	// 3) Third task queued then cancelled before claim -> finish(false) addressed to pool:fixers with pool label.
	viz.length = 0;
	const cancelledTask = await rt.createTask("fixers", "Cancelled pool task", "boss");
	expect(cancelledTask.waitingPool).toBe(true);
	const cancelRes = await rt.finishTask("boss", cancelledTask.taskId, { outcome: "cancelled" });
	expect(cancelRes.ok).toBe(true);
	const cancelMsgs = viz.filter((e) => e.kind === "message" && e.taskId === cancelledTask.taskId);
	expect(cancelMsgs.map((e) => `${e.from}->${e.to}:${e.messageKind}:${e.ok ?? ""}`)).toEqual([
		"boss->pool:fixers:assign:",
		"boss->pool:fixers:finish:false",
	]);
	expect(cancelMsgs[1]!.toLabel).toBe("⊞ fixers");

	// 4) Drain: finishing firstTask causes pool:fixers itself to forward queuedTask to w1 (from pool:fixers, NOT boss).
	viz.length = 0;
	gates.get(`w1:${firstTask.taskId}`)?.();
	expect(await waitUntil(() => readTaskLedger(paths).get(firstTask.taskId)?.state === "pending_review")).toBe(true);
	expect((await rt.finishTask("boss", firstTask.taskId, { outcome: "done" })).ok).toBe(true);
	expect(await waitUntil(() => readTaskLedger(paths).get(queuedTask.taskId)?.waitingPool !== true)).toBe(true);
	const claimMsgs = viz.filter((e) => e.kind === "message" && e.taskId === queuedTask.taskId);
	expect(claimMsgs.map((e) => `${e.from}->${e.to}:${e.messageKind}`)).toEqual(["pool:fixers->w1:assign"]);
	expect(claimMsgs[0]!.fromLabel).toBe("⊞ fixers");

	for (const resolve of gates.values()) resolve();
});

it("a workflow read-only eval step blocked solely by excluded pool members stays queued with a visible blocker and auto-claims once an eligible member is added", async () => {
	const dir = initGitRepo("ordon-pool-excluded-blocked-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "wa", codename: "Alpha", role: "worker", department: "" },
		{ name: "wb", codename: "Beta", role: "worker", department: "" },
	]);
	saveTeam(paths, team);
	const warnings: string[] = [];
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: (w) => warnings.push(w) });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	const running = new Map<string, (outcome: { status: "done"; text: string }) => void>();
	rt.pool.runTask = async (member, _prompt, _timeoutMs, signal) => {
		return await new Promise<{ status: "done"; text: string }>((resolve) => {
			const finish = (outcome: { status: "done"; text: string }) => {
				running.delete(member);
				resolve(outcome);
			};
			running.set(member, finish);
			if (signal?.aborted) finish({ status: "done", text: "aborted" });
			else signal?.addEventListener("abort", () => finish({ status: "done", text: "aborted" }), { once: true });
		});
	};
	const deliverAs = (memberName: string, taskId: string, summary: string) => {
		const sender = rt.reload().members[memberName]!;
		const nextVer = (rt.assignedTasks.get(taskId)?.deliverableVersion ?? 0) + 1;
		const out = (
			rt as unknown as {
				delivery: {
					deliverDeliverable: (
						m: typeof sender,
						ev: { kind: "deliver"; generation: number; taskId: string; expectedVersion?: number; fields: { summary: string } },
					) => { ok: boolean };
				};
			}
		).delivery.deliverDeliverable(sender, {
			kind: "deliver",
			generation: sender.generation ?? 1,
			taskId,
			expectedVersion: nextVer,
			fields: { summary },
		});
		if (out.ok) running.get(memberName)?.({ status: "done", text: summary });
		return out;
	};
	expect(
		(await rt.handlePoolAction("boss", { action: "create", name: "workers", role: "worker", members: ["wa"] })).ok,
	).toBe(true);
	const created = await rt.createWf("boss", {
		nodes: {
			write: { target: "pool:workers", goal: "Write app.ts", writeScope: ["app.ts"] },
			verify: { target: "pool:workers", goal: "Verify app.ts", readOnly: true },
		},
		edges: ["write -> verify"],
	});
	expect(created.ok, created.message).toBe(true);
	const wfId = created.wfId!;
	expect(await waitUntil(() => running.has("wa"), 10_000)).toBe(true);
	const writeTaskId = readWorkflowLedger(paths).workflows[wfId]!.nodes.write!.taskId!;
	warnings.length = 0;
	expect(deliverAs("wa", writeTaskId, "Work complete").ok).toBe(true);

	const verifyTaskId = () => readWorkflowLedger(paths).workflows[wfId]?.nodes.verify?.taskId;
	expect(
		await waitUntil(() => {
			const id = verifyTaskId();
			const row = id ? readTaskLedger(paths).get(id) : undefined;
			return Boolean(row?.waitingPool && row.lastBlockerText?.includes("has no eligible member"));
		}, 10_000),
	).toBe(true);
	const blockedTaskId = verifyTaskId()!;
	expect(readTaskLedger(paths).get(blockedTaskId)?.waitingPool).toBe(true);
	expect(warnings.filter((w) => w.includes(blockedTaskId) && w.includes("has no eligible member"))).toHaveLength(1);

	// Repeated drains keep the task waiting legally and do not spam the same warning.
	warnings.length = 0;
	expect(rt.drainPoolQueue("workers").claimed).toEqual([]);
	expect(warnings).toEqual([]);
	expect(readTaskLedger(paths).get(blockedTaskId)?.waitingPool).toBe(true);

	// get_wf surfaces the blocker on both the workflow node and the queued task.
	const wfJson = JSON.parse(rt.getWfText("boss", { wfId, format: "json" })) as {
		workflow?: { nodes?: Array<{ id?: string; blockReason?: string }> };
	};
	const verifyNode = wfJson.workflow?.nodes?.find((n) => n.id === "verify");
	expect(verifyNode?.blockReason).toContain("has no eligible member");
	const wfText = rt.getWfText("boss", { wfId });
	expect(wfText).toContain("BLOCKED:");
	expect(wfText).toContain("has no eligible member");

	// Adding an eligible member resolves the block and auto-claims the queued step.
	expect((await rt.handlePoolAction("boss", { action: "add", name: "workers", members: ["wb"] })).ok).toBe(true);
	expect(await waitUntil(() => running.has("wb"), 10_000)).toBe(true);
	expect(readTaskLedger(paths).get(blockedTaskId)?.waitingPool).toBeUndefined();
	expect(readTaskLedger(paths).get(blockedTaskId)?.lastBlockerText).toBeUndefined();
	const cleared = readWorkflowLedger(paths).workflows[wfId]?.nodes.verify;
	expect(cleared?.blockReason).toBeUndefined();
	expect(cleared?.assignedMember).toBe("wb");
	for (const resolve of [...running.values()]) resolve({ status: "done", text: "ok" });
});

it("clears a queued pool node's blockReason even when the running node lost its taskId", async () => {
	const dir = initGitRepo("ordon-pool-excluded-blocked-empty-taskid-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "wa", codename: "Alpha", role: "worker", department: "" },
		{ name: "wb", codename: "Beta", role: "worker", department: "" },
	]);
	saveTeam(paths, team);
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, onWarning: () => {} });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	const running = new Map<string, (outcome: { status: "done"; text: string }) => void>();
	rt.pool.runTask = async (member) =>
		new Promise<{ status: "done"; text: string }>((resolve) => {
			const finish = (outcome: { status: "done"; text: string }) => {
				running.delete(member);
				resolve(outcome);
			};
			running.set(member, finish);
		});
	const deliverAs = (memberName: string, taskId: string, summary: string) => {
		const sender = rt.reload().members[memberName]!;
		const nextVer = (rt.assignedTasks.get(taskId)?.deliverableVersion ?? 0) + 1;
		const out = (
			rt as unknown as {
				delivery: {
					deliverDeliverable: (
						m: typeof sender,
						ev: { kind: "deliver"; generation: number; taskId: string; expectedVersion?: number; fields: { summary: string } },
					) => { ok: boolean };
				};
			}
		).delivery.deliverDeliverable(sender, {
			kind: "deliver",
			generation: sender.generation ?? 1,
			taskId,
			expectedVersion: nextVer,
			fields: { summary },
		});
		if (out.ok) running.get(memberName)?.({ status: "done", text: summary });
		return out;
	};
	expect(
		(await rt.handlePoolAction("boss", { action: "create", name: "workers", role: "worker", members: ["wa"] })).ok,
	).toBe(true);
	const created = await rt.createWf("boss", {
		nodes: {
			write: { target: "pool:workers", goal: "Write app.ts", writeScope: ["app.ts"] },
			verify: { target: "pool:workers", goal: "Verify app.ts", readOnly: true },
		},
		edges: ["write -> verify"],
	});
	expect(created.ok, created.message).toBe(true);
	const wfId = created.wfId!;
	expect(await waitUntil(() => running.has("wa"), 10_000)).toBe(true);
	const writeTaskId = readWorkflowLedger(paths).workflows[wfId]!.nodes.write!.taskId!;
	expect(deliverAs("wa", writeTaskId, "Work complete").ok).toBe(true);

	const verifyTaskId = () => readWorkflowLedger(paths).workflows[wfId]?.nodes.verify?.taskId;
	expect(
		await waitUntil(() => {
			const id = verifyTaskId();
			const row = id ? readTaskLedger(paths).get(id) : undefined;
			return Boolean(row?.waitingPool && row.lastBlockerText?.includes("has no eligible member"));
		}, 10_000),
	).toBe(true);

	// A running node can be missing its taskId while the queued pool row still points at it; the clear path must accept
	// that same empty-taskId shape the set path accepts, otherwise the stale blocker survives even after an eligible member arrives.
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		const verify = ledger.workflows[wfId]?.nodes.verify;
		if (verify) {
			delete verify.taskId;
			markDirty();
		}
	});
	expect(readWorkflowLedger(paths).workflows[wfId]?.nodes.verify?.taskId).toBeUndefined();
	expect(readWorkflowLedger(paths).workflows[wfId]?.nodes.verify?.blockReason).toContain("has no eligible member");

	expect((await rt.handlePoolAction("boss", { action: "add", name: "workers", members: ["wb"] })).ok).toBe(true);
	expect(
		await waitUntil(() => readWorkflowLedger(paths).workflows[wfId]?.nodes.verify?.blockReason === undefined, 10_000),
	).toBe(true);
	for (const resolve of [...running.values()]) resolve({ status: "done", text: "ok" });
});

it("pool familiarity routing prefers exact 2-level submodule matches, falls back to goal path mentions, and ranks parent-domain familiarity above unrelated peers", async () => {
	const dir = initGitRepo("ordon-pool-familiarity-");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "r1", codename: "Graph", role: "reviewer", department: "" },
		{ name: "r2", codename: "Worktree", role: "reviewer", department: "" },
		{ name: "r3", codename: "View", role: "reviewer", department: "" },
	]);
	saveTeam(paths, team);

	const rt = new OrdonRuntime({ cwd: dir, idleCoalesceMs: 0, deliverToBoss: () => true });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};

	const storage = profileStorageOf(paths);
	recordMemberTaskCompletion(storage, {
		taskId: "t-hist-r1-1",
		target: "r1",
		generation: 1,
		role: "reviewer",
		finishedAt: 1_000,
		reworkCount: 0,
		touchedFiles: ["src/workflow/graph/update-wf.ts"],
	});
	recordMemberTaskCompletion(storage, {
		taskId: "t-hist-r1-2",
		target: "r1",
		generation: 1,
		role: "reviewer",
		finishedAt: 1_100,
		reworkCount: 0,
		touchedFiles: ["src/workflow/graph/effects.ts"],
	});
	recordMemberTaskCompletion(storage, {
		taskId: "t-hist-r2-1",
		target: "r2",
		generation: 1,
		role: "reviewer",
		finishedAt: 1_200,
		reworkCount: 0,
		touchedFiles: ["src/workflow/worktree/node-modules.ts"],
	});
	recordMemberTaskCompletion(storage, {
		taskId: "t-hist-r2-2",
		target: "r2",
		generation: 1,
		role: "reviewer",
		finishedAt: 1_300,
		reworkCount: 0,
		touchedFiles: ["src/workflow/worktree/prune.ts"],
	});
	recordMemberTaskCompletion(storage, {
		taskId: "t-hist-r3-1",
		target: "r3",
		generation: 1,
		role: "reviewer",
		finishedAt: 1_400,
		reworkCount: 0,
		touchedFiles: ["src/tui/view/feed.ts"],
	});

	expect(
		(await rt.handlePoolAction("boss", { action: "create", name: "reviewers", role: "reviewer", members: ["r1", "r2", "r3"] })).ok,
	).toBe(true);
	const pool = poolBy(rt.team, "reviewers")!;
	const host = rt as unknown as RuntimeHost;

	// 1) Read-only task with no files/writeScope falls back to path mentions inside `goal` and picks exact 2-level match `r2`.
	expect(
		pickBestIdlePoolMember(host, pool, {
			goal: "Audit src/workflow/worktree/node-modules.ts for .vite-temp EROFS regressions",
		}),
	).toBe("r2");

	// 2) When `r2` is excluded/busy, a task targeting `workflow/worktree` falls back to parent-domain peer `r1` (`workflow/graph`) over unrelated `r3` (`tui/view`).
	expect(
		pickBestIdlePoolMember(host, pool, {
			goal: "Audit src/workflow/worktree/node-modules.ts for .vite-temp EROFS regressions",
			excludeTargets: ["r2"],
		}),
	).toBe("r1");

	// 3) End-to-end pool dispatch via createTask without `files`/`writeScope` routes directly to `r2` via `goal` path mentions.
	const dispatchedTo: string[] = [];
	rt.pool.runTask = async (member) => {
		dispatchedTo.push(member);
		return { status: "done", text: "Audit passed." };
	};
	const created = await rt.createTask("pool:reviewers", "Review src/workflow/worktree/prune.ts edge cases", "boss", undefined, {
		readOnly: true,
	});
	expect(created.target).toBe("r2");
	await rt.settlePending(5_000);
	expect(dispatchedTo).toEqual(["r2"]);
});
