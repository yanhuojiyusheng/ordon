import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { departmentBy, departmentOf } from "../../src/team/department.ts";
import { dissolveDepartment, ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";

it("firing a temporary-department member keeps departmentTemporary so whole-department recall rebuilds it as temporary", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-recall-fire-temp-dept-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "tmp_mgr", codename: "TmpLead", role: "manager", department: "temp-squad", temporary: true, departmentTemporary: true },
		{ name: "tmp_w", codename: "TmpStaff", role: "worker", department: "temp-squad", temporary: true, departmentTemporary: true },
	]);
	saveTeam(paths, team);

	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		const fired = await runtime.fire(["tmp_mgr", "tmp_w"]);
		expect(fired.ok, fired.message).toBe(true);

		const afterFire = loadTeam(paths);
		const recalls = afterFire.recalls ?? [];
		expect(recalls.map((entry) => entry.name).sort()).toEqual(["tmp_mgr", "tmp_w"]);
		for (const entry of recalls) {
			expect(departmentOf(entry.member)).toBe("temp-squad");
			expect(entry.departmentTemporary, `recall entry ${entry.name} must remember the temporary department`).toBe(true);
		}

		// Individual fires leave an empty shell; once it is dissolved, whole-department recall must rebuild it with the same lifecycle.
		dissolveDepartment(afterFire, "temp-squad");
		saveTeam(paths, afterFire);

		const recalled = await runtime.recall("temp-squad", { department: true });
		expect(recalled.ok, recalled.message).toBe(true);
		const afterRecall = loadTeam(paths);
		expect(departmentBy(afterRecall, "temp-squad")?.temporary, "recall must rebuild the temporary department, not a standing one").toBe(true);
		expect(afterRecall.members.tmp_mgr?.department).toBe("temp-squad");
		expect(afterRecall.members.tmp_w?.department).toBe("temp-squad");
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
