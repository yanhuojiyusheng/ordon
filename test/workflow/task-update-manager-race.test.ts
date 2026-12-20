import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import { appointManager } from "../../src/team/department.ts";
import type { Department, Team } from "../../src/team/types.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger, type TaskStore } from "../../src/workflow/task-store.ts";

/**
 * The hand-over bookkeeping `appointManager()` runs after the roster commit is `private` production logic; the test drives it
 * through a view instead of relaxing src visibility just for testability.
 */
type RosterView = {
	roster: {
		transferDepartmentTasks(
			disk: Team,
			deptName: string,
			newManagerName: string,
			previousManager: string | undefined,
			transferredToNew: string[],
			transferredToSuperior: Array<{ taskId: string; to: string }>,
		): void;
		formatTransferredNoticeForManager(transferred: ReadonlyArray<{ taskId: string; state: string }>): string;
	};
};
type RuntimeView = { taskStore: TaskStore };

const MEMBERS = [
	{ name: "m1", codename: "Gus", role: "manager" as const, department: "core" },
	{ name: "m2", codename: "Hal", role: "worker" as const, department: "core" },
	{ name: "w1", codename: "Al", role: "worker" as const, department: "core" },
];

it("org-change transfer notices reference get_wf rather than the removed get_task", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-org-notice-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, MEMBERS);
	saveTeam(paths, team);
	const said: Array<{ name: string; text: string }> = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	trackRuntime(runtime);
	runtime.pool.insert = async () => "";
	runtime.pool.say = async (name, text) => {
		said.push({ name, text });
		return true;
	};
	runtime.pool.rebindRole = async () => true;
	runtime.pool.setContext = async () => {};
	runtime.pool.abort = async () => {};
	try {
		const created = await runtime.createTask("w1", "ship the widget", "m1");
		const appointed = await runtime.appointManager("core", "m2");
		expect(appointed.ok, `appointment should succeed: ${appointed.message}`).toBe(true);
		const notice = said.find((item) => item.name === "m2")?.text ?? "";
		expect(notice.includes("get_wf") && !notice.includes("get_task"), `the appointed manager notice must use get_wf, not get_task: ${notice}`).toBeTruthy();
		const movedNotice = (runtime as unknown as RosterView).roster.formatTransferredNoticeForManager([
			{ taskId: created.taskId, state: "active" },
		]);
		expect(movedNotice.includes("get_wf") && !movedNotice.includes("get_task"), `the moved-member transfer notice must use get_wf, not get_task: ${movedNotice}`).toBeTruthy();
	} finally {
		runtime.stop();
	}
});

it("a demoted manager must not edit a task that a concurrent hand-over moved to the new manager", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-update-handover-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, MEMBERS);
	saveTeam(paths, team);
	// Two foreground processes on one project: the demoted manager's runtime (`a`) and the foreground that performs the hand-over (`b`).
	const make = (): StewardRuntime => {
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		trackRuntime(runtime);
		runtime.pool.insert = async () => "";
		runtime.pool.say = async () => {};
		runtime.pool.abort = async () => {};
		return runtime;
	};
	const a = make();
	const b = make();
	const store = (a as unknown as RuntimeView).taskStore;
	const originalMutate = store.mutate.bind(store);
	let armed = false;
	// Controlled timing: the other foreground's hand-over lands in the window between this runtime's lock-free authorization
	// snapshot and the state lock, which is exactly the interleaving a concurrent `pnpm steward` hand-over produces.
	store.mutate = ((mutate, options) => {
		if (armed) {
			armed = false;
			const disk = loadTeam(paths);
			const { dept }: { dept: Department } = appointManager(disk, paths, "core", "m2");
			saveTeam(paths, disk);
			// Real hand-over logic: the predecessor's open tickets switch to the new manager (and are persisted through this process's ledger).
			(b as unknown as RosterView).roster.transferDepartmentTasks(disk, dept.name, "m2", "m1", [], []);
		}
		return originalMutate(mutate, options);
	}) as typeof store.mutate;
	try {
		const created = await a.createTask("w1", "ship the widget", "m1");
		const taskId = created.taskId;
		// Normal semantics keep working: while m1 still serves the department it owns the task it assigned.
		expect((await a.updateTask("m1", taskId, { goal: "ship the widget carefully" })).ok).toBe(true);
		armed = true;
		const stale = await a.updateTask("m1", taskId, { goal: "hijacked by the demoted manager" });
		expect(stale.ok, "a demoted manager must not edit a task that was handed over").toBe(false);
		if (!stale.ok) expect(stale.message).toMatch(/Refused:.*not the serving department manager/i);
		const onDisk = readTaskLedger(paths).get(taskId);
		expect(onDisk?.assigner, "the hand-over switched the assigner").toBe("m2");
		expect(onDisk?.text).not.toContain("hijacked by the demoted manager");
		expect(onDisk?.text).toContain("ship the widget carefully");
		// A retry after the fresh read was already refused before this fix: it stays refused (the refusal is not a timing accident).
		expect((await a.updateTask("m1", taskId, { goal: "hijacked again" })).ok).toBe(false);
		// The new manager owns acceptance/rework/closure and may still amend the ticket.
		expect((await b.updateTask("m2", taskId, { goal: "ship the widget, revised by the new manager" })).ok).toBe(true);
	} finally {
		store.mutate = originalMutate;
	}
});
