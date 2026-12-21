import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { reportFile, stewardPaths } from "../../src/project/paths.ts";
import { alignDepartments } from "../../src/team/department.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function stubPool(rt: StewardRuntime): void {
	rt.pool.rebindRole = async () => true;
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setContext = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => ({ confirmed: true });
	rt.pool.abort = async () => {};
	rt.pool.runTask = async () => await new Promise<{ status: "done"; text: string }>(() => {});
}

it("a retargeted department container task recomputes reportPath under the new manager's member directory", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-container-report-path-")));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Mia", role: "manager", department: "docs" },
		{ name: "w1", codename: "Ada", role: "worker", department: "docs" },
		{ name: "m2", codename: "Milo", role: "worker", department: "docs" },
	]);
	alignDepartments(team);
	saveTeam(paths, team);

	const creator = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	trackRuntime(creator);
	stubPool(creator);
	const container = await creator.createTask("m1", "Own the docs container task", "boss");
	const child = await creator.createTask("w1", "Child docs task", "m1", undefined, {
		parentTaskId: container.taskId,
	});
	creator.stop();

	const m1Record = loadTeam(paths).members.m1!;
	const m2Record = loadTeam(paths).members.m2!;
	const m1Gen = m1Record.generation ?? 1;
	const m2Gen = m2Record.generation ?? 1;
	const oldReportPath = reportFile(paths, container.taskId, "m1", m1Gen, m1Record.sessionFile);
	const expectedReportPath = reportFile(paths, container.taskId, "m2", m2Gen, m2Record.sessionFile);
	expect(oldReportPath).not.toBe(expectedReportPath);
	const before = readTaskLedger(paths).get(container.taskId);
	expect(before?.target, "precondition: container starts with the old manager").toBe("m1");
	expect(before?.reportPath).toBe(oldReportPath);
	expect(readTaskLedger(paths).get(child.taskId)?.parentTaskId).toBe(container.taskId);

	// A fresh runtime finds the container row active in the ledger (not in its in-memory pending map), exactly the
	// process-restart shape where the transfer branch retargets the container task to the new manager.
	const fresh = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	trackRuntime(fresh);
	stubPool(fresh);
	const appointed = await fresh.appointManager("docs", "m2");
	expect(appointed.ok, appointed.message).toBe(true);

	const after = readTaskLedger(paths).get(container.taskId);
	expect(after?.target, "the container task moves to the new manager").toBe("m2");
	expect(after?.generation).toBe(m2Gen);
	expect(after?.reportPath, "reportPath must point into the new manager's deliverables dir").toBe(expectedReportPath);
	expect(after?.reportPath).not.toBe(oldReportPath);
	expect(after?.deliverablePath, "stale predecessor deliverable pointers are cleared").toBeUndefined();
	expect(after?.deliverableVersion).toBeUndefined();
	expect(after?.deliverableDigest).toBeUndefined();
});
