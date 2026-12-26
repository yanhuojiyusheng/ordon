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
import { loadTeam } from "../../src/team/team.ts";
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

function installGatedRunner(rt: StewardRuntime, gatedMembers: ReadonlySet<string>): Map<string, () => void> {
	const gates = new Map<string, () => void>();
	rt.pool.runTask = async (member) => {
		if (!gatedMembers.has(member)) return { status: "done", text: "done" };
		await new Promise<void>((resolve) => {
			gates.set(member, resolve);
		});
		return { status: "done", text: "done" };
	};
	return gates;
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

	it("releases a deferred temporary child and its now-unshielded parent in the same live staff-settlement retry", async () => {
		const dir = freshGitRepo("deferred-child-live");
		const rt = makeRuntime(dir);
		const hired = await rt.hire([
			{ name: "dpm", codename: "DeferLead", role: "manager", department: "dparent-tf", temporary: true, departmentTemporary: true },
			{ name: "dps", codename: "DeferParentStaff", role: "worker", department: "dparent-tf", temporary: true, departmentTemporary: true },
		]);
		expect(hired.ok, hired.message).toBe(true);
		expect((await rt.createDepartment("dsub-tf", "dpm", { parent: "dparent-tf", temporary: true })).ok).toBe(true);
		const childHire = await rt.hire([
			{ name: "dcw", codename: "DeferChildWorker", role: "worker", department: "dsub-tf", temporary: true, departmentTemporary: true },
		]);
		expect(childHire.ok, childHire.message).toBe(true);

		const gates = installGatedRunner(rt, new Set(["dcw"]));
		const childTask = await rt.createTask("dcw", "Child subordinate work", "boss");
		expect(childTask.taskId).toBeTruthy();
		await waitFor(() => gates.has("dcw"));

		// The child manager's task finishes while a child subordinate task is still open: release is deferred.
		const deferred = await internalRoster(rt).releaseTemporaryAfterTask("dpm", { actor: "boss" });
		expect(deferred.released).toBe(false);
		expect(deferred.deferred, "child release is deferred by the open subordinate task").toBe(true);
		const mid = rt.reload();
		expect(departmentBy(mid, "dsub-tf"), "child stays while deferred").toBeDefined();
		expect(departmentBy(mid, "dparent-tf"), "parent stays while deferred").toBeDefined();

		// Settling the child subordinate task must release the child and re-evaluate/release the parent in the same live retry.
		gates.get("dcw")?.();
		await rt.settlePending(5_000);
		const settled = await rt.finishTask("boss", childTask.taskId, { outcome: "done" });
		expect(settled.ok, settled.message).toBe(true);
		await waitFor(
			() => {
				const team = rt.reload();
				return departmentBy(team, "dsub-tf") === undefined && departmentBy(team, "dparent-tf") === undefined;
			},
			3_000,
			"child and parent released in the same staff-settlement retry",
		);
		const after = rt.reload();
		expect(after.members.dpm).toBeUndefined();
		expect(after.members.dps).toBeUndefined();
		expect(after.members.dcw).toBeUndefined();
	});

	it("releases child and now-unshielded parent in a single deferred-release sweep after the blocker clears", async () => {
		const dir = freshGitRepo("deferred-child-sweep");
		const rt = makeRuntime(dir);
		const hired = await rt.hire([
			{ name: "spm", codename: "SweepLead", role: "manager", department: "sparent-tf", temporary: true, departmentTemporary: true },
			{ name: "sps", codename: "SweepParentStaff", role: "worker", department: "sparent-tf", temporary: true, departmentTemporary: true },
		]);
		expect(hired.ok, hired.message).toBe(true);
		expect((await rt.createDepartment("ssub-tf", "spm", { parent: "sparent-tf", temporary: true })).ok).toBe(true);
		const childHire = await rt.hire([
			{ name: "scw", codename: "SweepChildWorker", role: "worker", department: "ssub-tf", temporary: true, departmentTemporary: true },
		]);
		expect(childHire.ok, childHire.message).toBe(true);

		const gates = installGatedRunner(rt, new Set(["scw"]));
		const childTask = await rt.createTask("scw", "Child subordinate work", "boss");
		await waitFor(() => gates.has("scw"));

		const deferred = await internalRoster(rt).releaseTemporaryAfterTask("spm", { actor: "boss" });
		expect(deferred.released).toBe(false);
		expect(deferred.deferred).toBe(true);

		// Clear the blocker without a done-settlement release hook, then run ONE sweep: child and parent must both release.
		gates.get("scw")?.();
		await rt.settlePending(5_000);
		expect((await rt.finishTask("boss", childTask.taskId, { outcome: "cancelled" })).ok).toBe(true);
		const mid = rt.reload();
		expect(departmentBy(mid, "ssub-tf"), "child still exists before the sweep").toBeDefined();
		expect(departmentBy(mid, "sparent-tf"), "parent still exists before the sweep").toBeDefined();

		await sweepDeferred(rt);
		const after = rt.reload();
		expect(departmentBy(after, "ssub-tf"), "child released in the single sweep").toBeUndefined();
		expect(departmentBy(after, "sparent-tf"), "parent re-evaluated and released in the same sweep").toBeUndefined();
		expect(after.members.spm).toBeUndefined();
		expect(after.members.sps).toBeUndefined();
		expect(after.members.scw).toBeUndefined();
	});

	it("finishing one temporary child manager leaves a shielded parent and active sibling child manager intact, releasing the parent only after the sibling completes", async () => {
		const dir = freshGitRepo("sibling-child-shield");
		const rt = makeRuntime(dir);
		const hired = await rt.hire([
			{ name: "bpm", codename: "SibLead1", role: "manager", department: "bparent-tf", temporary: true, departmentTemporary: true },
			{ name: "bps", codename: "SibLead2", role: "worker", department: "bparent-tf", temporary: true, departmentTemporary: true },
			{ name: "bsp", codename: "SibParentStaff", role: "worker", department: "bparent-tf", temporary: true, departmentTemporary: true },
		]);
		expect(hired.ok, hired.message).toBe(true);
		expect((await rt.createDepartment("bsub1-tf", "bpm", { parent: "bparent-tf", temporary: true })).ok).toBe(true);
		expect((await rt.createDepartment("bsub2-tf", "bps", { parent: "bparent-tf", temporary: true })).ok).toBe(true);

		// First child manager finishes: the sibling child still has an active manager, so the shielded parent must stay.
		await internalRoster(rt).releaseTemporaryAfterTask("bpm", { actor: "boss" });
		const mid = rt.reload();
		expect(departmentBy(mid, "bsub1-tf"), "completed child releases").toBeUndefined();
		expect(departmentBy(mid, "bsub2-tf"), "active sibling child temporary department is NOT dissolved").toBeDefined();
		expect(departmentBy(mid, "bsub2-tf")?.manager, "active sibling manager keeps its seat").toBe("bps");
		expect(departmentBy(mid, "bparent-tf"), "shielded parent stays while sibling manager is active").toBeDefined();
		expect(mid.members.bps, "active sibling manager is not fired").toBeDefined();
		expect(mid.members.bps?.department).toBe("bsub2-tf");
		expect(mid.members.bsp, "parent staff is not fired").toBeDefined();

		// After the second child manager completes, the parent is no longer shielded and releases too.
		await internalRoster(rt).releaseTemporaryAfterTask("bps", { actor: "boss" });
		const after = rt.reload();
		expect(departmentBy(after, "bsub2-tf"), "second child releases after its manager completes").toBeUndefined();
		expect(departmentBy(after, "bparent-tf"), "parent releases once no active descendant manager remains").toBeUndefined();
		expect(after.members.bpm).toBeUndefined();
		expect(after.members.bps).toBeUndefined();
		expect(after.members.bsp).toBeUndefined();
	});
	it("keeps original whole-subtree release semantics when the active parent temporary manager finishes", async () => {
		const dir = freshGitRepo("parent-manager-finish");
		const rt = makeRuntime(dir);
		const hired = await rt.hire([
			{ name: "ppm", codename: "ParentMgr", role: "manager", department: "ppar-tf", temporary: true, departmentTemporary: true },
			{ name: "pps", codename: "ChildMgr", role: "worker", department: "ppar-tf", temporary: true, departmentTemporary: true },
		]);
		expect(hired.ok, hired.message).toBe(true);
		expect((await rt.createDepartment("pchild-tf", "pps", { parent: "ppar-tf", temporary: true })).ok).toBe(true);
		const mid = rt.reload();
		expect(departmentBy(mid, "ppar-tf")?.manager).toBe("ppm");
		expect(departmentBy(mid, "pchild-tf")?.manager).toBe("pps");

		await internalRoster(rt).releaseTemporaryAfterTask("ppm", { actor: "boss" });
		const after = rt.reload();
		expect(departmentBy(after, "ppar-tf"), "parent releases when its own manager finishes").toBeUndefined();
		expect(departmentBy(after, "pchild-tf"), "whole temporary subtree releases with the parent").toBeUndefined();
		expect(after.members.ppm).toBeUndefined();
		expect(after.members.pps).toBeUndefined();
	});
	it("dept create moving a shielded child's manager to an external temporary department releases child and parent in the scheduled sweep", async () => {
		const dir = freshGitRepo("external-create");
		const rt = makeRuntime(dir);
		const hired = await rt.hire([
			{ name: "xm", codename: "XLead", role: "manager", department: "xpar-tf", temporary: true, departmentTemporary: true },
			{ name: "xs", codename: "XParentStaff", role: "worker", department: "xpar-tf", temporary: true, departmentTemporary: true },
		]);
		expect(hired.ok, hired.message).toBe(true);
		expect((await rt.createDepartment("xsub-tf", "xm", { parent: "xpar-tf", temporary: true })).ok).toBe(true);

		// Move the child manager out to a brand-new external temporary department (dept create path).
		const created = await rt.createDepartment("xext-tf", "xm", { temporary: true });
		expect(created.ok, created.message).toBe(true);

		await waitFor(
			() => {
				const team = rt.reload();
				return departmentBy(team, "xsub-tf") === undefined && departmentBy(team, "xpar-tf") === undefined;
			},
			3_000,
			"scheduled sweep releases vacated child plus now-unshielded parent",
		);
		const after = rt.reload();
		expect(departmentBy(after, "xsub-tf"), "vacated child temporary department released").toBeUndefined();
		expect(departmentBy(after, "xpar-tf"), "now-unshielded parent temporary department released in the same sweep").toBeUndefined();
		expect(departmentBy(after, "xext-tf"), "external target temporary department survives").toBeDefined();
		expect(departmentBy(after, "xext-tf")?.manager, "moved manager keeps the external department seat").toBe("xm");
		expect(after.members.xm?.department, "manager stays in the external temporary department").toBe("xext-tf");
		expect(after.members.xs, "departure-marked parent staff is released").toBeUndefined();
	});

	it("dept lead moving a shielded child's manager to an external temporary department releases child and parent in the scheduled sweep", async () => {
		const dir = freshGitRepo("external-lead");
		const rt = makeRuntime(dir);
		const hired = await rt.hire([
			{ name: "ym", codename: "YLead", role: "manager", department: "ypar-tf", temporary: true, departmentTemporary: true },
			{ name: "ys", codename: "YParentStaff", role: "worker", department: "ypar-tf", temporary: true, departmentTemporary: true },
			{ name: "ye", codename: "YExtLead", role: "manager", department: "yext-tf", temporary: true, departmentTemporary: true },
		]);
		expect(hired.ok, hired.message).toBe(true);
		expect((await rt.createDepartment("ysub-tf", "ym", { parent: "ypar-tf", temporary: true })).ok).toBe(true);

		// Re-appoint the child manager to an existing external temporary department (dept lead path).
		const lead = await rt.appointManager("yext-tf", "ym");
		expect(lead.ok, lead.message).toBe(true);

		await waitFor(
			() => {
				const team = rt.reload();
				return departmentBy(team, "ysub-tf") === undefined && departmentBy(team, "ypar-tf") === undefined;
			},
			3_000,
			"scheduled sweep releases vacated child plus now-unshielded parent (dept lead)",
		);
		const after = rt.reload();
		expect(departmentBy(after, "ysub-tf"), "vacated child temporary department released").toBeUndefined();
		expect(departmentBy(after, "ypar-tf"), "now-unshielded parent temporary department released in the same sweep").toBeUndefined();
		expect(departmentBy(after, "yext-tf"), "external target temporary department survives").toBeDefined();
		expect(departmentBy(after, "yext-tf")?.manager, "appointed manager leads the external department").toBe("ym");
		expect(after.members.ym?.department).toBe("yext-tf");
		expect(after.members.ye?.role, "replaced external manager is demoted, not fired").toBe("worker");
		expect(after.members.ys, "departure-marked parent staff is released").toBeUndefined();
	});

	it("dept move taking a shielded child's manager out releases child and parent in the scheduled sweep", async () => {
		const dir = freshGitRepo("external-move");
		const rt = makeRuntime(dir);
		const hired = await rt.hire([
			{ name: "zm", codename: "ZLead", role: "manager", department: "zpar-tf", temporary: true, departmentTemporary: true },
			{ name: "zs", codename: "ZParentStaff", role: "worker", department: "zpar-tf", temporary: true, departmentTemporary: true },
		]);
		expect(hired.ok, hired.message).toBe(true);
		expect((await rt.createDepartment("zsub-tf", "zm", { parent: "zpar-tf", temporary: true })).ok).toBe(true);

		const moved = await rt.moveMembers("", ["zm"]);
		expect(moved.ok, moved.message).toBe(true);

		await waitFor(
			() => {
				const team = rt.reload();
				return departmentBy(team, "zsub-tf") === undefined && departmentBy(team, "zpar-tf") === undefined;
			},
			3_000,
			"scheduled sweep releases vacated child plus now-unshielded parent (dept move)",
		);
		const after = rt.reload();
		expect(after.members.zm?.department, "moved manager is boss-direct").toBe("");
		expect(after.members.zs, "departure-marked parent staff is released").toBeUndefined();
	});

	it("fire removing a shielded child's manager releases child and parent in the scheduled sweep", async () => {
		const dir = freshGitRepo("external-fire");
		const rt = makeRuntime(dir);
		const hired = await rt.hire([
			{ name: "fm", codename: "FLead", role: "manager", department: "fpar-tf", temporary: true, departmentTemporary: true },
			{ name: "fs", codename: "FParentStaff", role: "worker", department: "fpar-tf", temporary: true, departmentTemporary: true },
		]);
		expect(hired.ok, hired.message).toBe(true);
		expect((await rt.createDepartment("fsub-tf", "fm", { parent: "fpar-tf", temporary: true })).ok).toBe(true);

		const fired = await rt.fire(["fm"]);
		expect(fired.ok, fired.message).toBe(true);

		await waitFor(
			() => {
				const team = rt.reload();
				return departmentBy(team, "fsub-tf") === undefined && departmentBy(team, "fpar-tf") === undefined;
			},
			3_000,
			"scheduled sweep releases vacated child plus now-unshielded parent (fire)",
		);
		const after = rt.reload();
		expect(after.members.fm, "fired manager left the roster").toBeUndefined();
		expect(after.members.fs, "departure-marked parent staff is released").toBeUndefined();
	});
	it("clears stale parent-departure markers and department hold when appointing a marked staff member as temporary manager", async () => {
		const dir = freshGitRepo("stale-marker-replacement");
		const rt = makeRuntime(dir);
		const hired = await rt.hire([
			{ name: "fpm", codename: "FreshLeadP", role: "manager", department: "fpar-tf", temporary: true, departmentTemporary: true },
			{ name: "fpn", codename: "MarkedStaffP", role: "worker", department: "fpar-tf", temporary: true, departmentTemporary: true },
			{ name: "fom", codename: "OldChildLead", role: "worker", department: "fpar-tf", temporary: true, departmentTemporary: true },
		]);
		expect(hired.ok, hired.message).toBe(true);
		// Sibling temp child fc (manager fom) and own temp child fd (manager fpm): fpm leaving fpar marks remaining staff fpn.
		expect((await rt.createDepartment("fc-tf", "fom", { parent: "fpar-tf", temporary: true })).ok).toBe(true);
		expect((await rt.createDepartment("fd-tf", "fpm", { parent: "fpar-tf", temporary: true })).ok).toBe(true);
		const marked = loadTeam(rt.paths);
		expect(marked.members.fpn?.autoReleasePending, "parent staff carries a stale manager-departure marker").toBe(true);
		const childHire = await rt.hire([
			{ name: "fcw", codename: "ChildSubordinate", role: "worker", department: "fc-tf", temporary: true, departmentTemporary: true },
		]);
		expect(childHire.ok, childHire.message).toBe(true);

		const gates = installGatedRunner(rt, new Set(["fcw"]));
		const childTask = await rt.createTask("fcw", "Child subordinate work", "boss");
		expect(childTask.taskId).toBeTruthy();
		await waitFor(() => gates.has("fcw"));

		// Old manager fom's task finishes while fcw is open: fc enters deferred-hold state.
		const deferred = await internalRoster(rt).releaseTemporaryAfterTask("fom", { actor: "boss" });
		expect(deferred.released).toBe(false);
		expect(deferred.deferred).toBe(true);
		const held = loadTeam(rt.paths);
		expect(departmentBy(held, "fc-tf")?.autoReleasePending, "fc holds the old manager's deferred release").toBe(true);

		// Appoint marked parent staff fpn as fc's replacement manager (dept lead).
		const lead = await rt.appointManager("fc-tf", "fpn");
		expect(lead.ok, lead.message).toBe(true);
		const appointed = loadTeam(rt.paths);
		expect(departmentBy(appointed, "fc-tf")?.manager).toBe("fpn");

		// A normal sweep and the subordinate's done-settlement must not release the newly staffed department.
		await sweepDeferred(rt);
		gates.get("fcw")?.();
		await rt.settlePending(5_000);
		const settled = await rt.finishTask("boss", childTask.taskId, { outcome: "done" });
		expect(settled.ok, settled.message).toBe(true);
		await sweepDeferred(rt);
		const mid = rt.reload();
		expect(departmentBy(mid, "fc-tf"), "newly staffed temporary department survives sweep and subordinate settlement").toBeDefined();
		expect(departmentBy(mid, "fc-tf")?.manager, "replacement manager keeps the seat").toBe("fpn");
		expect(mid.members.fpn?.department).toBe("fc-tf");
		expect(mid.members.fom).toBeDefined();
		expect(mid.members.fcw).toBeDefined();
		expect(departmentBy(appointed, "fc-tf")?.autoReleasePending, "stale department hold cleared on manager seating").toBeUndefined();
		expect(appointed.members.fpn?.autoReleasePending, "new manager's stale marker cleared on seating").not.toBe(true);
		expect(appointed.members.fom?.autoReleasePending, "demoted old manager's stale marker cleared on seating").not.toBe(true);

		// Only the new manager's own task completion releases fc (and its members) per original semantics.
		await internalRoster(rt).releaseTemporaryAfterTask("fpn", { actor: "boss" });
		const after = rt.reload();
		expect(departmentBy(after, "fc-tf"), "fc releases after the replacement manager's own task completes").toBeUndefined();
		expect(after.members.fpn).toBeUndefined();
		expect(after.members.fom).toBeUndefined();
		expect(after.members.fcw).toBeUndefined();
		expect(departmentBy(after, "fd-tf")?.manager, "sibling child and its active manager stay intact").toBe("fpm");
	});
});
