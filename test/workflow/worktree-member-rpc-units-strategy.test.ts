import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ordonPaths } from "../../src/project/paths.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { OrdonRuntime } from "../../src/workflow/runtime.js";
import { createWorktree } from "../../src/workflow/worktree.js";
import { freshTemplateRepo, trackRuntime } from "../helpers/fixture.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function setupNestedDepartment() {
	const dir = freshTemplateRepo("member-rpc-units-strategy", {
		branch: "master",
		files: { "base.ts": "export const base = 1;\n" },
		userEmail: "test@example.com",
		userName: "Test",
		commitMessage: "init",
	});
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m_rt", codename: "Parent", role: "manager", department: "runtime" },
		{ name: "m_sub", codename: "Child", role: "manager", department: "sub", parentDepartment: "runtime" },
	]);
	saveTeam(paths, team);

	const rt = new OrdonRuntime({
		cwd: dir,
		deliverToBoss: () => true,
		idleCoalesceMs: 0,
		useConfigNotifyCoalesce: false,
	});
	trackRuntime(rt);
	const ensured = rt.ensureDepartmentWorktree("runtime", { owner: "m_rt" });
	expect(ensured.ok, ensured.message).toBe(true);
	const deptWt = rt.departmentWorktreeOf("runtime")!;

	// Nested sub-department branch based on the parent department branch with one ready delivery unit.
	const child = createWorktree({
		root: dir,
		taskId: "dept-sub",
		kind: "department",
		department: "sub",
		owner: "m_sub",
		assigner: "m_sub",
		baseDir: deptWt.path,
		parentTaskId: deptWt.taskId,
	});
	writeFileSync(join(child.path, "sub.ts"), "export const sub = 1;\n");
	git(child.path, ["add", "sub.ts"]);
	git(child.path, ["commit", "-m", "Sub unit\n\nOrdon-Unit: wf-sub00001"]);

	return { dir, rt, deptWt, child };
}

describe("manager worktree RPC units strategy guard", () => {
	it("refuses squash + units on a sub-department merge instead of silently downgrading to linear", async () => {
		const { rt, deptWt, child } = setupNestedDepartment();
		const parentHeadBefore = git(deptWt.path, ["rev-parse", "HEAD"]);
		const childHeadBefore = git(child.path, ["rev-parse", "HEAD"]);

		const reply = await rt.handleMemberRpc("m_rt", {
			kind: "worktree",
			requestId: "req-squash-units",
			generation: 1,
			action: "merge",
			taskId: child.taskId,
			// Raw RPC payloads are not schema-validated at runtime; a squash + units request must be refused, not downgraded.
			strategy: "squash" as never,
			units: ["wf-sub00001"],
		});

		expect(reply.ok).toBe(false);
		expect(reply.text).toContain('requires strategy: "linear"');
		expect(reply.text).toContain("squash or no-ff");
		expect(git(deptWt.path, ["rev-parse", "HEAD"])).toBe(parentHeadBefore);
		expect(git(child.path, ["rev-parse", "HEAD"])).toBe(childHeadBefore);
		expect(existsSync(join(deptWt.path, "sub.ts"))).toBe(false);
	});

	it("still lands selected units linearly when strategy is linear", async () => {
		const { rt, deptWt, child } = setupNestedDepartment();
		const reply = await rt.handleMemberRpc("m_rt", {
			kind: "worktree",
			requestId: "req-linear-units",
			generation: 1,
			action: "merge",
			taskId: child.taskId,
			strategy: "linear",
			units: ["wf-sub00001"],
		});

		expect(reply.ok, reply.text).toBe(true);
		expect(readFileSync(join(deptWt.path, "sub.ts"), "utf8")).toBe("export const sub = 1;\n");
	});
});
