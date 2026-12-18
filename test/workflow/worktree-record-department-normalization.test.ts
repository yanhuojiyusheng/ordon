/**
 * Regression test: a legacy worktree index record whose `department` carries outer whitespace must load as the
 * canonical trimmed department, so `resolveWorktreeDepartment` / `departmentWorktreeOf` / member worktree
 * authorization and `createWorktree` writes all agree on the canonical name.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { authorize } from "../../src/team/authz.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { freshRepo, internals } from "./_worktree-fixture.ts";

it("worktree-record-department-normalization: legacy padded department loads canonical, authorizes, and new records persist canonical", async () => {
	const dir = freshRepo("wt-record-dept-norm");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Mia", role: "manager", department: "Research" },
		{ name: "w1", codename: "Alex", role: "worker", department: "Research" },
	]);
	team.departments = [{ name: "Research", manager: "m1", members: ["m1", "w1"] }];
	saveTeam(paths, team);

	// New worktree creation trims the incoming department before persisting the record and index.
	const canonicalTask = wt.createWorktree({
		root: dir,
		taskId: "t-canonical-dept",
		department: " Research ",
		allowDirty: true,
	});
	expect(canonicalTask.department, "createWorktree must write the trimmed canonical department").toBe("Research");
	const canonicalStored = JSON.parse(readFileSync(join(paths.root, "worktree-index", "t-canonical-dept.json"), "utf8")) as {
		department?: string;
	};
	expect(canonicalStored.department, "the persisted index must store the canonical department").toBe("Research");

	const noDept = wt.createWorktree({ root: dir, taskId: "t-no-dept", allowDirty: true });
	expect(noDept.department, "an absent department stays undefined").toBeUndefined();

	// Department main-branch record, then rewrite its legacy index snapshot with padded department.
	const deptId = wt.departmentWorktreeId("Research");
	const deptRecord = wt.createWorktree({
		root: dir,
		taskId: deptId,
		department: "Research",
		kind: "department",
		allowDirty: true,
	});
	const deptIndex = join(paths.root, "worktree-index", `${deptId}.json`);
	const legacy = JSON.parse(readFileSync(deptIndex, "utf8")) as Record<string, unknown>;
	writeFileSync(deptIndex, JSON.stringify({ ...legacy, department: " Research " }, null, 2), "utf8");

	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => ({ confirmed: true });
	try {
		const coordinator = internals(rt).worktrees;
		const listed = coordinator.worktreeList();
		const loadedDept = listed.find((record) => record.taskId === deptId);
		expect(loadedDept?.department, "loadWorktreesDetailed must trim legacy string department values").toBe("Research");
		expect(
			listed.find((record) => record.taskId === "t-canonical-dept")?.department,
			"a normally created record keeps its canonical department",
		).toBe("Research");
		expect(
			listed.find((record) => record.taskId === "t-no-dept")?.department,
			"loading an index record without department must keep undefined semantics",
		).toBeUndefined();

		expect(coordinator.departmentWorktreeOf("Research")?.taskId, "departmentWorktreeOf must match the legacy department record").toBe(
			deptId,
		);

		// resolveWorktreeDepartment also trims a padded record passed directly (in-memory legacy record).
		const resolved = coordinator.resolveWorktreeDepartment({ ...deptRecord, department: " Research " }, rt.team);
		expect(resolved, "resolveWorktreeDepartment must return the canonical trimmed department").toBe("Research");
		expect(
			authorize(rt.team, { from: "m1", action: "worktree", department: resolved }).ok,
			"department authorization must accept the resolved canonical department",
		).toBe(true);

		// End-to-end manager sync authorization through member RPC (previously refused because record.department !== dept).
		const replies: string[] = [];
		internals(rt).delivery.replyToManager = async (_actor, text) => {
			replies.push(text);
		};
		await internals(rt).delivery.handleMemberWorktree(
			{ name: "m1", generation: 1 },
			{ kind: "worktree", requestId: "r-sync", generation: 1, action: "sync", taskId: deptId },
		);
		const reply = replies.at(-1) ?? "";
		expect(reply, `member sync of the canonical department main branch should not be refused: ${reply}`).not.toContain("Refused");
		expect(reply, `member sync should report the synced/up-to-date state: ${reply}`).toMatch(/already contains|synced/);
	} finally {
		rt.stop();
	}
});
