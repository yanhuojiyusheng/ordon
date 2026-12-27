import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { alignDepartments } from "../../src/team/department.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { acknowledgeHandover, push as pushHandover, readHandover } from "../../src/workflow/handover.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

/** Stub the rack side so a runtime can start/stop without spawning member processes. */
function stubPool(runtime: StewardRuntime): void {
	runtime.pool.setMemberDir = async () => {};
	runtime.pool.releaseMemberDir = async () => {};
	runtime.pool.setContext = async () => {};
	runtime.pool.abort = async () => {};
	runtime.pool.say = async () => {};
	runtime.pool.rebindRole = async () => true;
}

function seedSuspendedDocsDepartment(dir: string) {
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Lead", role: "manager", department: "docs" },
		{ name: "w1", codename: "Abe", role: "worker", department: "docs" },
	]);
	alignDepartments(team);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	trackRuntime(runtime);
	stubPool(runtime);
	return { paths, runtime };
}

it("expired department recall archives its handover inbox so a rebuilt same-name department never receives old messages", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-expired-dept-handover-")));
	const { paths, runtime } = seedSuspendedDocsDepartment(dir);
	const suspended = await runtime.suspendDepartment("docs", "project pivot");
	expect(suspended.ok, suspended.message).toBe(true);
	pushHandover(paths, "docs", { kind: "report", from: "Abe", to: "m1", text: "old docs message" });
	expect(readHandover(paths, "docs").length, "precondition: the suspended department keeps its inbox during the recall window").toBe(1);

	// Force every recall deadline into the past, then let a fresh runtime start archive the expired department recalls.
	const stale = loadTeam(paths);
	for (const entry of stale.recalls ?? []) entry.deadline = Date.now() - 1_000;
	saveTeam(paths, stale);
	const restarted = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	trackRuntime(restarted);
	stubPool(restarted);
	restarted.start();
	expect(loadTeam(paths).recalls, "start() archives the expired recalls").toBe(undefined);
	expect(readHandover(paths, "docs"), "the expired department's handover inbox must be cleared with it").toEqual([]);

	// Rebuild a same-name department with a brand-new manager: replaying its handover must not resurface the old messages.
	const after = loadTeam(paths);
	hireMembers(after, paths, [{ name: "n1", codename: "NewLead", role: "worker", department: "" }]);
	saveTeam(paths, after);
	const created = await restarted.createDepartment("docs", "n1");
	expect(created.ok, created.message).toBe(true);
	const inserted: Array<{ name: string; text: string }> = [];
	restarted.pool.insert = async (name, text) => {
		inserted.push({ name, text });
		return "";
	};
	await (restarted as unknown as { roster: { deliverHandover(department: string): Promise<number> } }).roster.deliverHandover(
		"docs",
	);
	expect(readHandover(paths, "docs"), "the new department must not inherit the old inbox").toEqual([]);
	expect(inserted, `no old department message may reach the new manager: ${JSON.stringify(inserted)}`).toEqual([]);
});

it("hire rebuilding a same-name department during the recall window clears the old handover inbox", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-hire-rebuilt-dept-handover-")));
	const { paths, runtime } = seedSuspendedDocsDepartment(dir);
	const suspended = await runtime.suspendDepartment("docs", "project pivot");
	expect(suspended.ok, suspended.message).toBe(true);
	pushHandover(paths, "docs", { kind: "report", from: "Abe", to: "m1", text: "old docs message" });
	expect(readHandover(paths, "docs").length, "precondition: the old department's inbox is still present").toBe(1);
	// The old recalls are still inside their window; hire rebuilds the department under the same name with a new manager.
	const hired = await runtime.hire([{ name: "n2", codename: "NewLead", role: "manager", department: "docs" }]);
	expect(hired.ok, hired.message).toBe(true);
	const after = loadTeam(paths);
	expect(after.departments.some((dept) => dept.name === "docs"), "the hire creates the department").toBe(true);
	expect(after.dissolvedDep?.docs, "reviveDepartment clears the dissolve marker").toBe(undefined);
	expect(readHandover(paths, "docs"), "the rebuilt department must not inherit the old inbox").toEqual([]);
	const inserted: Array<{ name: string; text: string }> = [];
	runtime.pool.insert = async (name, text) => {
		inserted.push({ name, text });
		return "";
	};
	await (runtime as unknown as { roster: { deliverHandover(department: string): Promise<number> } }).roster.deliverHandover(
		"docs",
	);
	expect(inserted, `no old department message may reach the new manager: ${JSON.stringify(inserted)}`).toEqual([]);
});

it("suspending an empty department refuses while its handover inbox still has undelivered messages (same guard as dept dissolve)", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-empty-dept-suspend-handover-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Lead", role: "manager", department: "docs" },
		{ name: "w1", codename: "Abe", role: "worker", department: "docs" },
	]);
	alignDepartments(team);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	trackRuntime(runtime);
	stubPool(runtime);
	// Empty the department first, then leave an undelivered handover message in its inbox.
	expect((await runtime.moveMembers("", ["m1", "w1"])).ok).toBe(true);
	const saved = pushHandover(paths, "docs", { kind: "report", from: "Abe", to: "m1", text: "still pending" });
	expect(saved, "the undelivered handover entry must be persisted").toBeDefined();
	if (!saved) throw new Error("pushHandover returned no entry");

	const refused = await runtime.suspendDepartment("docs");
	expect(refused.ok, "empty-department suspend must refuse while the handover inbox has backlog").toBe(false);
	expect(refused.message).toContain("undelivered handover message");
	expect(
		loadTeam(paths).departments.some((dept) => dept.name === "docs"),
		"a refused suspend must keep the empty department on the roster",
	).toBe(true);
	expect(readHandover(paths, "docs").length, "the undelivered handover message must stay intact").toBe(1);

	acknowledgeHandover(paths, "docs", saved.id);
	const suspended = await runtime.suspendDepartment("docs");
	expect(suspended.ok, `empty-department suspend should succeed once the backlog is cleared: ${suspended.message}`).toBe(true);
	expect(loadTeam(paths).departments.some((dept) => dept.name === "docs"), "the empty department is dissolved").toBe(false);
	expect(readHandover(paths, "docs"), "no orphaned handover inbox lingers after the dissolve").toEqual([]);
});

it("recall-triggered recall expiry also clears the orphaned department handover inbox", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-expired-dept-handover-recall-")));
	const { paths, runtime } = seedSuspendedDocsDepartment(dir);
	const suspended = await runtime.suspendDepartment("docs", "project pivot");
	expect(suspended.ok, suspended.message).toBe(true);
	pushHandover(paths, "docs", { kind: "report", from: "Abe", to: "m1", text: "old docs message" });
	const stale = loadTeam(paths);
	for (const entry of stale.recalls ?? []) entry.deadline = Date.now() - 1_000;
	saveTeam(paths, stale);

	const denied = await runtime.recall("m1");
	expect(denied.ok, "recall must be refused once the window has passed").toBe(false);
	expect(loadTeam(paths).recalls, "the refused recall still persists the expired archive").toBe(undefined);
	expect(readHandover(paths, "docs"), "the expired department's inbox must be cleared by the same expiry sweep").toEqual([]);
});
