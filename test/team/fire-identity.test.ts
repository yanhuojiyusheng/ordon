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
	if (!found) throw new Error(`no such member on the roster: "${name}" (${Object.keys(team.members).join(",")})`);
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
		return { status: "done", text: `${member} finished` };
	};
	return { dir, paths, runtime, inserts };
};

// ---------------------------------------------------------- (1) codename reassignment window
it("FIRE identity (1): after pausing, reassigning a codename to someone else and then firing, the one removed must be the member actually taken off the roster", async () => {
	const f = makeRuntime("swap", [
		{ name: "m1", codename: "Walt", role: "manager", department: "core" },
		{ name: "w1", codename: "Yan", role: "worker", department: "core" },
		{ name: "w2", codename: "Ben", role: "worker", department: "core" },
	]);
// Pause two talk-only members together: w1 is the original holder of "Ayan", w2 the new holder after the swap.
	f.runtime.tracker.begin("w1");
	f.runtime.tracker.begin("w2");
	const paused = await f.runtime.pauseWork("codename reassignment window");
	expect(f.runtime.isPaused, `should enter the paused state: ${paused.message}`).toBeTruthy();

// Concurrent reassignment: write to disk directly (going through the command layer would reload first and flatten the "old in memory, new on disk" window).
	const disk = loadTeam(f.paths);
	memberOf(disk, "w1").codename = "Yan Prime";
	memberOf(disk, "w2").codename = "Yan";
	saveTeam(f.paths, disk);

	const out = await f.runtime.fire(["Yan"]);
	expect(out.ok, `fire should succeed: ${out.message}`).toBeTruthy();
	const left = f.runtime.members();
	expect(!left.includes("w2"), `the one actually taken off the roster should be the reassigned "Yan" = w2, but it is still on the roster: ${left.join(",")}`).toBeTruthy();
	expect(left.includes("w1"), `w1 only had "Yan" in its old name and must not be removed: ${left.join(",")}`).toBeTruthy();

	const res = await f.runtime.resumeWork();
	expect(
		res.resumedMembers.includes("w1"),
		`w2's entry was removed while w1 is still paused: w1 is still on the roster and in the paused list, yet its pause entry was removed too, so resumeWork can never wake it (resumedMembers=${res.resumedMembers.join(",")}, message=${res.message})`,
	).toBeTruthy();
	expect(!res.resumedMembers.includes("w2"), "w2 is already off the roster and must not appear in the resume list").toBeTruthy();
	expect(
		f.inserts.some((item) => item.name === "w1"),
		"when w1 is woken it must actually receive the injected message",
	).toBeTruthy();
});

// ---------------------------------------------------------- (2) same-name rehire
it("FIRE identity (2): after a same-name re-hire gets a new generation, the old generation's pause entry is fully removed and the new generation is not wrongly removed", async () => {
	const f = makeRuntime("rehire", [
		{ name: "m1", codename: "Walt", role: "manager", department: "core" },
		{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		{ name: "w3", codename: "Cy", role: "worker", department: "core" },
	]);
// Old generation: paused then fired => none of its paused records may remain.
	f.runtime.tracker.begin("w1");
	await f.runtime.pauseWork("old generation paused");
	const first = await f.runtime.fire(["w1"]);
	expect(first.ok, `firing the old generation should succeed: ${first.message}`).toBeTruthy();
	expect(!f.runtime.members().includes("w1"), `the old generation should already have left: ${f.runtime.members().join(",")}`).toBeTruthy();
	expect(
		f.runtime.hasPausedTasks() === false,
		"after the old generation is taken off the roster it should leave no pause entry (otherwise every startup would wake with a snapshot that matches nobody)",
	).toBeTruthy();

// The archive's "tasks" line is truncated at 400 chars and must not split half an emoji (a naked slice leaves a lone surrogate): R-23.
	const archiveMd = renderArchive({
		version: 1,
		name: "w1",
		codename: "Alex",
		role: "worker",
		department: "core",
		reason: "fire",
		firedAt: Date.now(),
		deadline: Date.now() + 60_000,
		sessionFile: "sessions/w1.jsonl",
		tasks: [{ text: `${"z".repeat(399)}😀tail`, status: "running" }],
		reports: [],
		summary: "",
	});
	const taskLine = archiveMd.split("\n").find((line) => line.startsWith("- Task: ")) ?? "";
	const taskText = taskLine.slice("- Task: ".length);
	expect(wellFormed(taskText), `the archived task line must not cut an isolated surrogate pair: ${JSON.stringify(taskLine)}`).toBeTruthy();
	expect(taskText.length <= 400, `the archived task line budget is unchanged: ${taskText.length}`).toBeTruthy();

// Same-name rehire: `retired` pushes the generation to 2.
	const disk = loadTeam(f.paths);
	hireMembers(disk, f.paths, [{ name: "w1", codename: "Alex", role: "worker", department: "core" }]);
	saveTeam(f.paths, disk);
	const reborn = loadTeam(f.paths).members.w1;
	expect(reborn?.generation === 2, `a same-name re-hire should get generation 2, got ${JSON.stringify(reborn?.generation)}`).toBeTruthy();
	f.runtime.reload();
// Reset the pause state first: the old generation's entries have all been removed, so nothing should wake here.
	const stale = await f.runtime.resumeWork();
	expect(
		stale.resumedMembers.length === 0,
		`after the old generation is fired there must be no wakeable pause entry left, got ${stale.resumedMembers.join(",")} (${stale.message})`,
	).toBeTruthy();

// The new generation pauses once more: removing someone else must not drag it in.
	f.runtime.tracker.begin("w1");
	await f.runtime.pauseWork("new generation paused");
	const other = await f.runtime.fire(["w3"]);
	expect(other.ok, `firing an unrelated member should succeed: ${other.message}`).toBeTruthy();

	const res = await f.runtime.resumeWork();
	expect(
		res.resumedMembers.includes("w1"),
		`the new generation after a same-name re-hire had its pause entry wrongly removed: it is still on the roster (generation=${reborn?.generation}), was paused just now, yet was not woken (resumedMembers=${res.resumedMembers.join(",")})`,
	).toBeTruthy();
});

// ---------------------------------------------------------- (3) negative control: no collateral damage
it("FIRE identity (3): a normal fire removes only that one member and leaves every other paused member's entry intact", async () => {
	const f = makeRuntime("control", [
		{ name: "m1", codename: "Walt", role: "manager", department: "core" },
		{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		{ name: "w2", codename: "Bea", role: "worker", department: "core" },
		{ name: "w3", codename: "Cy", role: "worker", department: "core" },
	]);
	for (const name of ["w1", "w2", "w3"]) f.runtime.tracker.begin(name);
	await f.runtime.pauseWork("pause everyone");
	const out = await f.runtime.fire(["w1"]);
	expect(out.ok, `fire should succeed: ${out.message}`).toBeTruthy();

	const res = await f.runtime.resumeWork();
	expect(
		sorted(res.resumedMembers) === "w2,w3",
		`only w1's entry should be removed: w2/w3 are unrelated paused members and must stay as-is (actually woken: ${sorted(res.resumedMembers) || "nobody"})`,
	).toBeTruthy();
	expect(!res.resumedMembers.includes("w1"), "w1 was already fired and must not appear in the resume list").toBeTruthy();
});

// ---------------------------------------------------------- (4) department dissolution
it("FIRE identity (4): department dissolution must also clear every pause entry (all three sources) and same-name re-hires are unaffected by the old snapshot", async () => {
	const f = makeRuntime("suspend", [
		{ name: "m1", codename: "Walt", role: "manager", department: "core" },
		{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		{ name: "w2", codename: "Bea", role: "worker", department: "core" },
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
	const task = await f.runtime.createTask("w1", "debounce the hooks (before the department dissolves)");
	const entered = Date.now();
	while (!view(f.runtime).pending.has(task.taskId) && Date.now() - entered < 2_000) await tick(10);
	expect(view(f.runtime).pending.has(task.taskId), "Before pausing, this task should be in pending").toBeTruthy();
	f.runtime.tracker.begin("w2");
	await tick(10);
	const paused = await f.runtime.pauseWork("before the department dissolves");
	expect(paused.ok, `pause should succeed: ${paused.message}`).toBeTruthy();
	expect(aborted, "pause should abort the running turn").toBeTruthy();
	expect(
		view(f.runtime).pausedTasks.some((entry) => entry.target === "w1"),
		`w1's task should enter the pause snapshot: ${JSON.stringify(view(f.runtime).pausedTasks)}`,
	).toBeTruthy();
	expect(
		view(f.runtime).pausedTalkMembers.includes("w2"),
		`w2 should enter the talk-only pause list: ${JSON.stringify(view(f.runtime).pausedTalkMembers)}`,
	).toBeTruthy();
	expect(f.runtime.hasPausedTasks() === true, "After pausing there should be 'work to resume'").toBeTruthy();
	expect(f.runtime.pausedTarget("w1") === true, "After pausing, w1 must be considered a paused identity").toBeTruthy();

// Dissolve the whole department: members leave the roster as a batch, and paused entries must go with them.
	const dissolved = await f.runtime.suspendDepartment("core");
	expect(dissolved.ok, `dissolving the department should succeed: ${dissolved.message}`).toBeTruthy();
	expect(f.runtime.members().length === 0, `all core members should have left: ${f.runtime.members().join(",")}`).toBeTruthy();
	expect(
		f.runtime.hasPausedTasks() === false,
		`after the department dissolves hasPausedTasks must be false (otherwise the panel would keep showing 'paused work to resume' forever): ${JSON.stringify({
			pausedTasks: view(f.runtime).pausedTasks,
			talk: view(f.runtime).pausedTalkMembers,
			retry: [...view(f.runtime).retryMembers],
		})}`,
	).toBeTruthy();
	expect(
		view(f.runtime).pausedTasks.length === 0,
		`after the department dissolves pausedTasks must be cleared (otherwise resume would wait forever for someone no longer on the roster): ${JSON.stringify(view(f.runtime).pausedTasks)}`,
	).toBeTruthy();
	expect(
		view(f.runtime).pausedTalkMembers.length === 0,
		`after the department dissolves pausedTalkMembers must be cleared: ${JSON.stringify(view(f.runtime).pausedTalkMembers)}`,
	).toBeTruthy();
	expect(
		view(f.runtime).retryMembers.size === 0,
		`after the department dissolves retryMembers must be cleared: ${JSON.stringify([...view(f.runtime).retryMembers])}`,
	).toBeTruthy();
	expect(f.runtime.pausedTarget("w1") === false, "After the department dissolves, the former member must no longer be considered paused").toBeTruthy();

// Same-name rehire (generation 2): the old snapshot is fully removed, so the new generation must not be dragged in by any residue.
	const disk = loadTeam(f.paths);
	hireMembers(disk, f.paths, [{ name: "w1", codename: "Alex", role: "worker", department: "ops" }]);
	saveTeam(f.paths, disk);
	const reborn = loadTeam(f.paths).members.w1;
	expect(reborn?.generation === 2, `a same-name re-hire should get generation 2, got ${JSON.stringify(reborn?.generation)}`).toBeTruthy();
	f.runtime.reload();
	expect(f.runtime.pausedTarget("w1") === false, "The new generation of a same-name re-hire must not inherit the old generation's paused identity").toBeTruthy();
	expect(f.runtime.hasPausedTasks() === false, "After the same-name re-hire there should still be no 'work to resume' (the old generation's entries are cleared)").toBeTruthy();
});

it("Fire protection: while a member still has unsettled tasks dispatched by someone else (e.g. boss), the manager must not fire them and must list the conflicting taskIds", async () => {
	const { dir, paths, team } = freshProject("fire-protect");
	hireMembers(team, paths, [
		{ name: "m1", codename: "Joel", role: "manager", department: "repair" },
		{ name: "w1", codename: "Yan", role: "worker", department: "repair" },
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
			return { status: "done", text: "boss handed the task in" };
		};
	});
	runtime.pool.abort = async () => {};
	runtime.pool.insert = async () => "";
	runtime.pool.say = async () => {};
	runtime.pool.setContext = async () => {};

// 1) Boss dispatched an in-flight order (active) to Ayan: Lin Zhou firing Ayan must be rejected with that taskId listed, and both Ayan and the order stay intact.
	const bossTask = await runtime.createTask("w1", "repair the core cache", "boss");
	await bossTaskStarted;
	const blockedActive = await runtime.fire(["w1"], "m1");
	expect(
		!blockedActive.ok && blockedActive.message.includes(bossTask.taskId) && blockedActive.message.includes("boss"),
		`an active boss task must block the manager's fire and name the taskId: ${JSON.stringify(blockedActive)}`,
	).toBeTruthy();
	expect(Boolean(loadTeam(paths).members.w1), "After the fire is rejected the member must still be on the roster").toBeTruthy();
	expect(
		runtime.assignedTasksOf("w1").some((t) => t.taskId === bossTask.taskId),
		"after the fire is rejected the boss task must not be removed",
	).toBeTruthy();

// 2) The order was delivered and is pending_review (not yet settled by boss): firing Ayan is still rejected, preventing orphan tasks.
	releaseBossTask?.();
	await view(runtime).taskPromises.get(bossTask.taskId);
	expect(
		runtime.assignedTasksOf("w1").find((t) => t.taskId === bossTask.taskId)?.state === "pending_review",
		"precondition: the task should enter pending_review",
	).toBeTruthy();
	const blockedReview = await runtime.fire(["w1"], "m1");
	expect(
		!blockedReview.ok &&
			blockedReview.message.includes(bossTask.taskId) &&
			blockedReview.message.includes("pending_review"),
		`a boss task in pending_review must also block the manager's fire: ${JSON.stringify(blockedReview)}`,
	).toBeTruthy();
	expect(Boolean(loadTeam(paths).members.w1), "After the pending_review rejection the member must still be on the roster").toBeTruthy();

// 3) After boss settles the order, Lin Zhou can fire Ayan normally.
	const closed = await runtime.finishTask("boss", bossTask.taskId, { outcome: "done" });
	expect(closed.ok, `boss closing the task should succeed: ${JSON.stringify(closed)}`).toBeTruthy();
	const allowed = await runtime.fire(["w1"], "m1");
	expect(allowed.ok && !loadTeam(paths).members.w1, `after settling the other side's task the manager should fire normally: ${JSON.stringify(allowed)}`).toBeTruthy();
});

it("FIRE rebinding: after firing the manager empties a department, its reports and direct sub-managers immediately rebind to boss", async () => {
	const f = makeRuntime("vacated-binding", [
		{ name: "m1", codename: "Walt", role: "manager", department: "core" },
		{ name: "w1", codename: "Yan", role: "worker", department: "core" },
		{ name: "c1", codename: "Junior", role: "worker", department: "core" },
	]);
	const mk = await f.runtime.createDepartment("sub", "c1", { parent: "core" });
	expect(mk.ok, `creating the direct sub-department should succeed: ${mk.message}`).toBeTruthy();

	const boundUps: { name: string; up: string | undefined }[] = [];
	const originalBindRole = f.runtime.pool.bindRole.bind(f.runtime.pool);
	f.runtime.pool.bindRole = (name, role, prompt, identity) => {
		boundUps.push({ name, up: identity?.up });
		originalBindRole(name, role, prompt, identity);
	};
	f.runtime.pool.rebindRole = async () => false;

	const out = await f.runtime.fire(["m1"]);
	expect(out.ok, `firing the manager should succeed: ${out.message}`).toBeTruthy();
	expect(!f.runtime.members().includes("m1"), "The manager should already be off the roster").toBeTruthy();
	for (const name of ["w1", "c1"]) {
		const binding = last(boundUps.filter((entry) => entry.name === name));
		expect(binding?.up === "boss", `${name}'s superior binding should refresh to boss, got ${JSON.stringify(binding)}`).toBeTruthy();
	}
});
