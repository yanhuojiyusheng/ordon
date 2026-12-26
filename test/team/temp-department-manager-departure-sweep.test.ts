/**
 * Regression for wave4 finding Y2: when a temporary department loses its manager through `fire`, `moveMembers`,
 * `dept create` or `dept lead`, `markTemporaryDepartmentManagerDeparture` only marked the remaining staff (or left an
 * empty vacancy) but nothing triggered the deferred release sweep — so a live session kept the orphan temporary
 * department (and stranded `autoReleasePending` staff) until restart or some unrelated sweep. All of those paths now
 * schedule the release sweep for the affected temporary departments on the next turn, so the vacancy/staff hold
 * resolves in the live session while a replacement manager can still be appointed or hired in the vacancy window.
 */

import { describe, expect, it } from "vitest";
import { departmentBy } from "../../src/team/department.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshTemplateRepo, trackRuntime, } from "../helpers/fixture.ts";

function freshGitRepo(tag: string): string {
	return freshTemplateRepo(`temp-departure-${tag}`, { branch: "master", files: { ".gitignore": ".steward-tmp-owner.json\n.pi/\n", "app.ts": "export const v = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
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

function internalRoster(rt: StewardRuntime): {
	sweepDeferredTemporaryReleases(options?: { actor?: string }): Promise<string[]>;
	releaseTemporaryAfterTask(
		target: string,
		options?: { actor?: string },
	): Promise<{ released: boolean; deferred?: boolean; note?: string }>;
} {
	return (
		rt as unknown as {
			roster: {
				sweepDeferredTemporaryReleases(options?: { actor?: string }): Promise<string[]>;
				releaseTemporaryAfterTask(
					target: string,
					options?: { actor?: string },
				): Promise<{ released: boolean; deferred?: boolean; note?: string }>;
			};
		}
	).roster;
}

async function sweepDeferred(rt: StewardRuntime): Promise<string[]> {
	return internalRoster(rt).sweepDeferredTemporaryReleases({ actor: "boss" });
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

	it("dept create moving a temporary department manager into a new department dissolves the vacated temp department in the live session", async () => {
		const dir = freshGitRepo("create-temp-vacated");
		const rt = makeRuntime(dir);
		const hired = await rt.hire([
			{ name: "ctm", codename: "Lead3", role: "manager", department: "csquad", temporary: true, departmentTemporary: true },
			{ name: "cts", codename: "Staff3", role: "worker", department: "csquad", temporary: true, departmentTemporary: true },
		]);
		expect(hired.ok, hired.message).toBe(true);

		const created = await rt.createDepartment("cnew", "ctm", { temporary: true });
		expect(created.ok, created.message).toBe(true);

		await waitFor(
			() => {
				const team = rt.reload();
				return departmentBy(team, "csquad") === undefined && team.members.cts === undefined;
			},
			3_000,
			"vacated temporary department dissolved after dept create moved its manager out",
		);
		const after = rt.reload();
		expect(departmentBy(after, "csquad"), "the vacated temporary department is dissolved").toBeUndefined();
		expect(after.members.ctm?.department, "the moved manager leads the new department").toBe("cnew");
		expect(departmentBy(after, "cnew")?.manager, "the new department keeps its manager").toBe("ctm");
		expect(after.members.cts, "the idle temporary staff member is released, not stranded with autoReleasePending").toBeUndefined();
	});

	it("dept lead appointing a temporary department manager elsewhere dissolves the vacated temp department in the live session", async () => {
		const dir = freshGitRepo("lead-temp-vacated");
		const rt = makeRuntime(dir);
		const hired = await rt.hire([
			{ name: "ltm", codename: "Lead4", role: "manager", department: "lsquad", temporary: true, departmentTemporary: true },
			{ name: "lts", codename: "Staff4", role: "worker", department: "lsquad", temporary: true, departmentTemporary: true },
			{ name: "lt2", codename: "Lead5", role: "manager", department: "lother", temporary: true, departmentTemporary: true },
		]);
		expect(hired.ok, hired.message).toBe(true);

		const lead = await rt.appointManager("lother", "ltm");
		expect(lead.ok, lead.message).toBe(true);

		await waitFor(
			() => {
				const team = rt.reload();
				return departmentBy(team, "lsquad") === undefined && team.members.lts === undefined;
			},
			3_000,
			"vacated temporary department dissolved after dept lead moved its manager out",
		);
		const after = rt.reload();
		expect(departmentBy(after, "lsquad"), "the vacated temporary department is dissolved").toBeUndefined();
		expect(after.members.ltm?.department, "the appointed manager moved to the target department").toBe("lother");
		expect(departmentBy(after, "lother")?.manager, "the target department has the new manager").toBe("ltm");
		expect(after.members.lt2?.role, "the replaced manager is demoted to worker").toBe("worker");
		expect(after.members.lts, "the idle temporary staff member is released").toBeUndefined();
	});

	it("dept create moving a temporary department manager into its own temporary sub-department keeps both departments alive", async () => {
		const dir = freshGitRepo("create-temp-child");
		const rt = makeRuntime(dir);
		const hired = await rt.hire([
			{ name: "pc", codename: "ParentLead", role: "manager", department: "parent-tf", temporary: true, departmentTemporary: true },
			{ name: "pcs", codename: "ParentStaff", role: "worker", department: "parent-tf", temporary: true, departmentTemporary: true },
		]);
		expect(hired.ok, hired.message).toBe(true);

		const created = await rt.createDepartment("sub-tf", "pc", { parent: "parent-tf", temporary: true });
		expect(created.ok, created.message).toBe(true);

		// Yield past the scheduled sweep turn: the fresh child department and its manager must not be dissolved/fired.
		await new Promise((resolve) => setTimeout(resolve, 300));
		const after = rt.reload();
		expect(departmentBy(after, "sub-tf"), "the newly created temporary sub-department stays").toBeDefined();
		expect(departmentBy(after, "sub-tf")?.manager, "the moved manager leads the new sub-department").toBe("pc");
		expect(departmentBy(after, "parent-tf"), "the parent temporary department is not released while its manager stays in its subtree").toBeDefined();
		expect(after.members.pc, "the moved manager is not fired").toBeDefined();
		expect(after.members.pc?.department).toBe("sub-tf");
		expect(after.members.pcs, "the parent's idle temporary staff is not fired by an erroneous release").toBeDefined();

		// A normal deferred-release sweep/retry must keep the parent, child and manager alive while the child manager is active.
		await sweepDeferred(rt);
		const swept = rt.reload();
		expect(departmentBy(swept, "sub-tf"), "sub-department survives a deferred-release sweep").toBeDefined();
		expect(departmentBy(swept, "parent-tf"), "parent temporary department survives a deferred-release sweep").toBeDefined();
		expect(swept.members.pc, "moved manager survives a deferred-release sweep").toBeDefined();
		expect(swept.members.pcs, "parent staff survives a deferred-release sweep").toBeDefined();

		// Once the sub-department manager's task completes, the original temporary-release semantics release the subtree.
		await internalRoster(rt).releaseTemporaryAfterTask("pc", { actor: "boss" });
		const released = rt.reload();
		expect(departmentBy(released, "sub-tf"), "sub-department releases after its manager's task completes").toBeUndefined();
		expect(departmentBy(released, "parent-tf"), "original temporary parent releases once the manager's task completes").toBeUndefined();
		expect(released.members.pc, "manager is released after task completion").toBeUndefined();
		expect(released.members.pcs, "parent staff is released after task completion").toBeUndefined();
	});

	it("dept lead appointing a temporary department manager into its own temporary sub-department keeps both departments alive", async () => {
		const dir = freshGitRepo("lead-temp-child");
		const rt = makeRuntime(dir);
		const hired = await rt.hire([
			{ name: "lp", codename: "LeadParent", role: "manager", department: "lparent-tf", temporary: true, departmentTemporary: true },
			{ name: "lps", codename: "StaffParent", role: "worker", department: "lparent-tf", temporary: true, departmentTemporary: true },
			{ name: "lps2", codename: "StaffParent2", role: "worker", department: "lparent-tf", temporary: true, departmentTemporary: true },
		]);
		expect(hired.ok, hired.message).toBe(true);
		const child = await rt.createDepartment("lsub-tf", "lps", { parent: "lparent-tf", temporary: true });
		expect(child.ok, child.message).toBe(true);

		const lead = await rt.appointManager("lsub-tf", "lp");
		expect(lead.ok, lead.message).toBe(true);

		await new Promise((resolve) => setTimeout(resolve, 300));
		const after = rt.reload();
		expect(departmentBy(after, "lsub-tf"), "the appointed temporary sub-department stays").toBeDefined();
		expect(departmentBy(after, "lsub-tf")?.manager, "the appointed manager keeps leading the sub-department").toBe("lp");
		expect(departmentBy(after, "lparent-tf"), "the parent temporary department is not released while its manager stays in its subtree").toBeDefined();
		expect(after.members.lp, "the appointed manager is not fired").toBeDefined();
		expect(after.members.lp?.department).toBe("lsub-tf");
		expect(after.members.lps, "the replaced child manager is demoted, not fired").toBeDefined();
		expect(after.members.lps2, "the parent's remaining temporary staff is not fired").toBeDefined();

		// A normal deferred-release sweep/retry must not dissolve the parent/child while the child manager is active.
		await sweepDeferred(rt);
		const swept = rt.reload();
		expect(departmentBy(swept, "lsub-tf"), "sub-department survives a deferred-release sweep").toBeDefined();
		expect(departmentBy(swept, "lparent-tf"), "parent temporary department survives a deferred-release sweep").toBeDefined();
		expect(swept.members.lp, "appointed manager survives a deferred-release sweep").toBeDefined();
		expect(swept.members.lps2, "parent staff survives a deferred-release sweep").toBeDefined();

		// Once the sub-department manager's task completes, the subtree releases per original semantics.
		await internalRoster(rt).releaseTemporaryAfterTask("lp", { actor: "boss" });
		const released = rt.reload();
		expect(departmentBy(released, "lsub-tf"), "appointed sub-department releases after manager task completion").toBeUndefined();
		expect(departmentBy(released, "lparent-tf"), "original temporary parent releases after manager task completion").toBeUndefined();
		expect(released.members.lp, "appointed manager is released after task completion").toBeUndefined();
		expect(released.members.lps, "child staff is released after task completion").toBeUndefined();
		expect(released.members.lps2, "parent staff is released after task completion").toBeUndefined();
	});
});
