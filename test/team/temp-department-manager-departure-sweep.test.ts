/**
 * Regression for wave4 finding Y2: when a temporary department loses its manager through `fire` or `moveMembers`,
 * `markTemporaryDepartmentManagerDeparture` only marked the remaining staff (or left an empty vacancy) but nothing
 * triggered the deferred release sweep — so a live session kept the orphan temporary department (and stranded
 * `autoReleasePending` staff) until restart or some unrelated sweep. Both paths now schedule the release sweep for
 * the affected temporary departments on the next turn, so the vacancy/staff hold resolves in the live session while
 * a replacement manager can still be appointed or hired in the vacancy window.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { departmentBy } from "../../src/team/department.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(tag: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-temp-departure-${tag}-`)));
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.email", "test@example.com");
	gitIn(dir, "config", "user.name", "Test");
	writeFileSync(join(dir, ".gitignore"), ".steward-tmp-owner.json\n.pi/\n", "utf8");
	writeFileSync(join(dir, "app.ts"), "export const v = 1;\n", "utf8");
	gitIn(dir, "add", ".gitignore", "app.ts");
	gitIn(dir, "commit", "-m", "init");
	return dir;
}

function makeRuntime(dir: string): StewardRuntime {
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: `sess-temp-departure-${Date.now().toString(36)}`,
		idleCoalesceMs: 0,
		requestHireApproval: async () => true,
		deliverToBoss: () => true,
		onChange: () => {},
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.rebindRole = async () => true;
	rt.pool.setContext = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.abort = async () => {};
	return rt;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`waitFor timed out waiting for: ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe("temporary department manager departure resolves in the live session", () => {
	it("firing the sole manager dissolves the orphan temporary department without a restart or extra sweep", async () => {
		const dir = freshGitRepo("fire-sole");
		const rt = makeRuntime(dir);
		const hired = await rt.hire([
			{ name: "tm", codename: "TmpLead", role: "manager", department: "squad", temporary: true, departmentTemporary: true },
		]);
		expect(hired.ok, hired.message).toBe(true);
		expect(departmentBy(rt.reload(), "squad")?.manager).toBe("tm");

		const fired = await rt.fire(["tm"]);
		expect(fired.ok, fired.message).toBe(true);

		// No explicit sweep and no task/worktree/bg_task event: the live session must still resolve the vacancy.
		await waitFor(() => departmentBy(rt.reload(), "squad") === undefined, 3_000, "orphan temporary department dissolved");
		const after = rt.reload();
		expect(after.departments.some((d) => d.name === "squad"), "no orphan temporary department remains").toBe(false);
		expect(after.members.tm, "the fired manager is off the roster").toBeUndefined();
		expect(after.recalls?.find((entry) => entry.name === "tm")?.departmentTemporary, "the manager stays recallable").toBe(true);
	});

	it("moving the sole manager to boss direct dissolves the orphan temporary department in the live session", async () => {
		const dir = freshGitRepo("move-sole");
		const rt = makeRuntime(dir);
		const hired = await rt.hire([
			{ name: "tm2", codename: "TmpLead2", role: "manager", department: "squad2", temporary: true, departmentTemporary: true },
		]);
		expect(hired.ok, hired.message).toBe(true);

		const moved = await rt.moveMembers("direct", ["tm2"]);
		expect(moved.ok, moved.message).toBe(true);

		await waitFor(() => departmentBy(rt.reload(), "squad2") === undefined, 3_000, "orphan temporary department dissolved after move");
		const after = rt.reload();
		expect(after.departments.some((d) => d.name === "squad2"), "the vacated temporary department is dissolved").toBe(false);
		expect(after.members.tm2?.department, "the moved manager is boss-direct").toBe("");
	});

	it("firing the manager of a staffed temporary department releases idle temporary staff and dissolves the department", async () => {
		const dir = freshGitRepo("fire-staffed");
		const rt = makeRuntime(dir);
		const hired = await rt.hire([
			{ name: "fm", codename: "Lead", role: "manager", department: "fsquad", temporary: true, departmentTemporary: true },
			{ name: "fs", codename: "Staff", role: "worker", department: "fsquad", temporary: true, departmentTemporary: true },
		]);
		expect(hired.ok, hired.message).toBe(true);

		const fired = await rt.fire(["fm"]);
		expect(fired.ok, fired.message).toBe(true);

		await waitFor(
			() => {
				const team = rt.reload();
				return departmentBy(team, "fsquad") === undefined && team.members.fs === undefined;
			},
			3_000,
			"idle temporary staff released and department dissolved",
		);
		const after = rt.reload();
		expect(after.departments.some((d) => d.name === "fsquad"), "no orphan department remains").toBe(false);
		expect(after.members.fm, "the fired manager is off the roster").toBeUndefined();
		expect(after.members.fs, "the idle temporary staff member is released, not stranded with autoReleasePending").toBeUndefined();
	});

	it("moving the manager into another department dissolves the vacated temporary department and releases its idle staff", async () => {
		const dir = freshGitRepo("move-staffed");
		const rt = makeRuntime(dir);
		const hired = await rt.hire([
			{ name: "mm", codename: "Lead2", role: "manager", department: "msquad", temporary: true, departmentTemporary: true },
			{ name: "ms", codename: "Staff2", role: "worker", department: "msquad", temporary: true, departmentTemporary: true },
			{ name: "dm", codename: "Dest", role: "manager", department: "dest" },
		]);
		expect(hired.ok, hired.message).toBe(true);

		const moved = await rt.moveMembers("dest", ["mm"]);
		expect(moved.ok, moved.message).toBe(true);

		await waitFor(
			() => {
				const team = rt.reload();
				return departmentBy(team, "msquad") === undefined && team.members.ms === undefined;
			},
			3_000,
			"vacated temporary department dissolved after manager transfer",
		);
		const after = rt.reload();
		expect(after.members.mm?.department, "the moved manager joined the destination department").toBe("dest");
		expect(departmentBy(after, "dest")?.manager, "the existing destination manager keeps the seat").toBe("dm");
		expect(after.members.ms, "the idle temporary staff member is released").toBeUndefined();
	});

	it("a standing department whose manager is fired stays vacant instead of being dissolved", async () => {
		const dir = freshGitRepo("standing-vacant");
		const rt = makeRuntime(dir);
		const hired = await rt.hire([
			{ name: "pm", codename: "PermLead", role: "manager", department: "perm-dept" },
			{ name: "pw", codename: "PermStaff", role: "worker", department: "perm-dept" },
		]);
		expect(hired.ok, hired.message).toBe(true);

		const fired = await rt.fire(["pm"]);
		expect(fired.ok, fired.message).toBe(true);
		// Yield past the scheduled sweep turn: standing departments are never auto-dissolved.
		await new Promise((resolve) => setTimeout(resolve, 60));
		const after = rt.reload();
		expect(departmentBy(after, "perm-dept"), "a standing department stays awaiting a replacement manager").toBeDefined();
		expect(departmentBy(after, "perm-dept")?.manager).toBe("");
		expect(after.members.pw, "standing-department staff are untouched").toBeDefined();
	});
});
