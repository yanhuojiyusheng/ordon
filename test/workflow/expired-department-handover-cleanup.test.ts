import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ordonPaths } from "../../src/project/paths.ts";
import { alignDepartments } from "../../src/team/department.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { acknowledgeHandover, push as pushHandover, readHandover } from "../../src/workflow/handover.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

/** Stub the rack side so a runtime can start/stop without spawning member processes. */
function stubPool(runtime: OrdonRuntime): void {
	runtime.pool.setMemberDir = async () => {};
	runtime.pool.releaseMemberDir = async () => {};
	runtime.pool.setContext = async () => {};
	runtime.pool.abort = async () => {};
	runtime.pool.say = async () => {};
	runtime.pool.rebindRole = async () => true;
}

function seedSuspendedDocsDepartment(dir: string) {
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Lead", role: "manager", department: "docs" },
		{ name: "w1", codename: "Abe", role: "worker", department: "docs" },
	]);
	alignDepartments(team);
	saveTeam(paths, team);
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	trackRuntime(runtime);
	stubPool(runtime);
	return { paths, runtime };
}

it("dissolved department handover inbox is cleaned on startup so a rebuilt same-name department never receives old messages", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-expired-dept-handover-")));
	const { paths, runtime } = seedSuspendedDocsDepartment(dir);
	const dissolved = await runtime.dissolveDepartment("docs", "project pivot");
	expect(dissolved.ok, dissolved.message).toBe(true);
	pushHandover(paths, "docs", { kind: "report", from: "Abe", to: "m1", text: "old docs message" });
	expect(readHandover(paths, "docs").length, "precondition: a late message landed in the dissolved department inbox").toBe(1);

	const restarted = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	trackRuntime(restarted);
	stubPool(restarted);
	restarted.start();
	expect(readHandover(paths, "docs"), "startup must clear the dissolved department's orphaned handover inbox").toEqual([]);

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

it("hire rebuilding a same-name department clears any leftover old handover inbox", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-hire-rebuilt-dept-handover-")));
	const { paths, runtime } = seedSuspendedDocsDepartment(dir);
	const dissolved = await runtime.dissolveDepartment("docs", "project pivot");
	expect(dissolved.ok, dissolved.message).toBe(true);
	pushHandover(paths, "docs", { kind: "report", from: "Abe", to: "m1", text: "old docs message" });
	expect(readHandover(paths, "docs").length, "precondition: the old department's inbox is still present").toBe(1);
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

it("dissolving an empty department refuses while its handover inbox still has undelivered messages (same guard as dept dissolve)", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-empty-dept-suspend-handover-")));
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Lead", role: "manager", department: "docs" },
		{ name: "w1", codename: "Abe", role: "worker", department: "docs" },
	]);
	alignDepartments(team);
	saveTeam(paths, team);
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	trackRuntime(runtime);
	stubPool(runtime);
	// Empty the department first, then leave an undelivered handover message in its inbox.
	expect((await runtime.moveMembers("", ["m1", "w1"])).ok).toBe(true);
	const saved = pushHandover(paths, "docs", { kind: "report", from: "Abe", to: "m1", text: "still pending" });
	expect(saved, "the undelivered handover entry must be persisted").toBeDefined();
	if (!saved) throw new Error("pushHandover returned no entry");

	const refused = await runtime.dissolveDepartment("docs");
	expect(refused.ok, "empty-department dissolve must refuse while the handover inbox has backlog").toBe(false);
	expect(refused.message).toContain("undelivered handover message");
	expect(
		loadTeam(paths).departments.some((dept) => dept.name === "docs"),
		"a refused dissolve must keep the empty department on the roster",
	).toBe(true);
	expect(readHandover(paths, "docs").length, "the undelivered handover message must stay intact").toBe(1);

	acknowledgeHandover(paths, "docs", saved.id);
	const dissolved = await runtime.dissolveDepartment("docs");
	expect(dissolved.ok, `empty-department dissolve should succeed once the backlog is cleared: ${dissolved.message}`).toBe(true);
	expect(loadTeam(paths).departments.some((dept) => dept.name === "docs"), "the empty department is dissolved").toBe(false);
	expect(readHandover(paths, "docs"), "no orphaned handover inbox lingers after the dissolve").toEqual([]);
});
