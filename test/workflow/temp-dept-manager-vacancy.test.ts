import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { departmentBy } from "../../src/team/department.ts";
import { loadTeam, saveTeamNow } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(tag: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-temp-${tag}-`)));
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
		sessionId: `sess-temp-${Date.now().toString(36)}`,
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

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("waitFor timed out");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function sweepDeferred(rt: StewardRuntime): Promise<string[]> {
	const roster = (
		rt as unknown as {
			roster: { sweepDeferredTemporaryReleases(options?: { actor?: string }): Promise<string[]> };
		}
	).roster;
	return roster.sweepDeferredTemporaryReleases({ actor: "boss" });
}

describe("Temporary department manager vacancy", () => {
	it("dissolves a temporary department after its manager is fired and the remaining staff task settles", async () => {
		const dir = freshGitRepo("vacancy-finish");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "vac_mgr", codename: "VacMgr", role: "manager", department: "vac-squad", temporary: true, departmentTemporary: true },
			{ name: "vac_staff", codename: "VacStaff", role: "worker", department: "vac-squad", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);

		let releaseStaff!: () => void;
		const staffGate = new Promise<void>((resolve) => {
			releaseStaff = resolve;
		});
		rt.pool.runTask = async (member) => {
			if (member === "vac_staff") await staffGate;
			return { status: "done", text: "done" };
		};

		const staffTask = await rt.createTask("vac_staff", "Staff work", "boss");
		expect(staffTask.taskId).toBeTruthy();
		await waitFor(() => rt.assignedTasks.has(staffTask.taskId));

		const fired = await rt.fire(["vac_mgr"]);
		expect(fired.ok, fired.message).toBe(true);
		const afterFire = loadTeam(rt.paths);
		expect(departmentBy(afterFire, "vac-squad")?.manager).toBe("");
		expect(departmentBy(afterFire, "vac-squad")?.autoReleasePending).toBeUndefined();
		expect(afterFire.members.vac_mgr?.autoReleasePending).toBeUndefined();
		expect(afterFire.members.vac_staff?.autoReleasePending).toBe(true);

		releaseStaff();
		await rt.settlePending(5_000);
		const settled = await rt.finishTask("boss", staffTask.taskId, { outcome: "done" });
		expect(settled.ok, settled.message).toBe(true);

		await waitFor(() => departmentBy(rt.reload(), "vac-squad") === undefined);
		const after = rt.reload();
		expect(after.members.vac_mgr).toBeUndefined();
		expect(after.members.vac_staff).toBeUndefined();
	});

	it("sweeps a manager-departure-marked temporary department when a bg_task settles", async () => {
		const dir = freshGitRepo("vacancy-sweep");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "st_mgr", codename: "StMgr", role: "manager", department: "stale-squad", temporary: true, departmentTemporary: true },
			{ name: "st_staff", codename: "StStaff", role: "worker", department: "stale-squad", temporary: true, departmentTemporary: true },
			{ name: "anchor_mgr", codename: "Anchor", role: "manager", department: "perm-dept" },
		]);
		expect(seed.ok, seed.message).toBe(true);

		const fired = await rt.fire(["st_mgr"]);
		expect(fired.ok, fired.message).toBe(true);
		const disk = loadTeam(rt.paths);
		expect(departmentBy(disk, "stale-squad")?.manager).toBe("");
		expect(disk.members.st_staff?.autoReleasePending).toBe(true);

		const wt = rt.ensureDepartmentWorktree("perm-dept", { owner: "anchor_mgr", assigner: "boss" });
		expect(wt.ok, wt.message).toBe(true);
		const bg = rt.runBgTask("anchor_mgr", { command: 'node -e "setTimeout(() => {}, 30000)"', label: "hold" }, 1);
		expect(bg.ok, bg.text).toBe(true);
		const bgId = bg.task?.id;
		if (!bgId) throw new Error("bg_task start did not return a task id");
		const cancel = rt.runBgTask("anchor_mgr", { action: "cancel", id: bgId }, 1);
		expect(cancel.ok, cancel.text).toBe(true);

		await waitFor(() => departmentBy(loadTeam(rt.paths), "stale-squad") === undefined);
		const after = loadTeam(rt.paths);
		expect(after.members.st_mgr).toBeUndefined();
		expect(after.members.st_staff).toBeUndefined();
	});

	it("keeps a temporary department when a replacement manager is appointed before the next sweep", async () => {
		const dir = freshGitRepo("vacancy-appoint");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "ap_mgr", codename: "ApMgr", role: "manager", department: "ap-squad", temporary: true, departmentTemporary: true },
			{ name: "ap_staff", codename: "ApStaff", role: "worker", department: "ap-squad", temporary: true, departmentTemporary: true },
			{ name: "ap_next", codename: "ApNext", role: "worker", department: "ap-squad", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);

		expect((await rt.fire(["ap_mgr"])).ok).toBe(true);
		const appointed = await rt.appointManager("ap-squad", "ap_next");
		expect(appointed.ok, appointed.message).toBe(true);

		const notes = await sweepDeferred(rt);
		expect(notes).toEqual([]);
		const kept = loadTeam(rt.paths);
		expect(departmentBy(kept, "ap-squad")?.manager).toBe("ap_next");
		expect(kept.members.ap_staff).toBeDefined();
		expect(kept.members.ap_next).toBeDefined();

		// A later manager departure must still release the department once nothing else holds it.
		expect((await rt.fire(["ap_next"])).ok).toBe(true);
		await sweepDeferred(rt);
		const released = loadTeam(rt.paths);
		expect(departmentBy(released, "ap-squad")).toBeUndefined();
		expect(released.members.ap_staff).toBeUndefined();
	});

	it("keeps a temporary department when a vacancy-deferred sweep is followed by a replacement manager appointment", async () => {
		const dir = freshGitRepo("vacancy-held-appoint");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "vh_mgr", codename: "VhMgr", role: "manager", department: "vh-squad", temporary: true, departmentTemporary: true },
			{ name: "vh_staff", codename: "VhStaff", role: "worker", department: "vh-squad", temporary: true, departmentTemporary: true },
			{ name: "vh_next", codename: "VhNext", role: "worker", department: "vh-squad", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);

		let releaseStaff!: () => void;
		const staffGate = new Promise<void>((resolve) => {
			releaseStaff = resolve;
		});
		rt.pool.runTask = async (member) => {
			if (member === "vh_staff") await staffGate;
			return { status: "done", text: "done" };
		};

		const staffTask = await rt.createTask("vh_staff", "Staff work", "boss");
		expect(staffTask.taskId).toBeTruthy();
		await waitFor(() => rt.assignedTasks.has(staffTask.taskId));

		expect((await rt.fire(["vh_mgr"])).ok).toBe(true);
		// A sweep while the seat is vacant and staff work is open defers release, but must not persist a department hold.
		await sweepDeferred(rt);
		const disk = loadTeam(rt.paths);
		expect(departmentBy(disk, "vh-squad")?.manager).toBe("");
		expect(departmentBy(disk, "vh-squad")?.autoReleasePending).toBeUndefined();
		expect(disk.members.vh_staff?.autoReleasePending).toBe(true);

		const appointed = await rt.appointManager("vh-squad", "vh_next");
		expect(appointed.ok, appointed.message).toBe(true);

		releaseStaff();
		await rt.settlePending(5_000);
		const settled = await rt.finishTask("boss", staffTask.taskId, { outcome: "done" });
		expect(settled.ok, settled.message).toBe(true);

		const notes = await sweepDeferred(rt);
		expect(notes).toEqual([]);
		const kept = loadTeam(rt.paths);
		expect(departmentBy(kept, "vh-squad")?.manager).toBe("vh_next");
		expect(kept.members.vh_staff).toBeDefined();
		expect(kept.members.vh_next).toBeDefined();

		// A later manager departure must still release the department once nothing else holds it.
		expect((await rt.fire(["vh_next"])).ok).toBe(true);
		await sweepDeferred(rt);
		const released = loadTeam(rt.paths);
		expect(departmentBy(released, "vh-squad")).toBeUndefined();
		expect(released.members.vh_staff).toBeUndefined();
	});

	it("keeps a temporary department when a replacement manager is hired before the next sweep", async () => {
		const dir = freshGitRepo("vacancy-hire");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "hi_mgr", codename: "HiMgr", role: "manager", department: "hi-squad", temporary: true, departmentTemporary: true },
			{ name: "hi_staff", codename: "HiStaff", role: "worker", department: "hi-squad", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);

		expect((await rt.fire(["hi_mgr"])).ok).toBe(true);
		const hired = await rt.hire([
			{ name: "hi_next", codename: "HiNext", role: "manager", department: "hi-squad", temporary: true, departmentTemporary: true },
		]);
		expect(hired.ok, hired.message).toBe(true);

		const notes = await sweepDeferred(rt);
		expect(notes).toEqual([]);
		const kept = loadTeam(rt.paths);
		expect(departmentBy(kept, "hi-squad")?.manager).toBe("hi_next");
		expect(kept.members.hi_staff?.autoReleasePending).toBeUndefined();
		expect(kept.members.hi_next).toBeDefined();
	});

	it("does not sweep a recalled managerless temporary department without departure markers", async () => {
		const dir = freshGitRepo("vacancy-recall");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "rc_mgr", codename: "RcMgr", role: "manager", department: "rc-squad", temporary: true, departmentTemporary: true },
			{ name: "rc_staff", codename: "RcStaff", role: "worker", department: "rc-squad", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);

		expect((await rt.fire(["rc_mgr"])).ok).toBe(true);
		// Drop the fired manager's recall entry so the whole-department recall revives the department without a manager.
		const beforeSuspend = loadTeam(rt.paths);
		beforeSuspend.recalls = beforeSuspend.recalls?.filter((entry) => entry.name !== "rc_mgr");
		if (!beforeSuspend.recalls?.length) delete beforeSuspend.recalls;
		saveTeamNow(rt.paths, beforeSuspend);

		const suspended = await rt.suspendDepartment("rc-squad");
		expect(suspended.ok, suspended.message).toBe(true);
		const recalled = await rt.recall("rc-squad", { department: true });
		expect(recalled.ok, recalled.message).toBe(true);
		const revived = loadTeam(rt.paths);
		expect(departmentBy(revived, "rc-squad")?.temporary).toBe(true);
		expect(departmentBy(revived, "rc-squad")?.manager).toBe("");
		expect(revived.members.rc_staff?.autoReleasePending).toBeUndefined();

		const notes = await sweepDeferred(rt);
		expect(notes).toEqual([]);
		const after = loadTeam(rt.paths);
		expect(departmentBy(after, "rc-squad")).toBeDefined();
		expect(after.members.rc_staff).toBeDefined();
	});

	it("keeps a held temporary department and its replacement manager after dept lead swaps the manager", async () => {
		const dir = freshGitRepo("held-lead-swap");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "sw_mgr", codename: "SwMgr", role: "manager", department: "sw-squad", temporary: true, departmentTemporary: true },
			{ name: "sw_staff", codename: "SwStaff", role: "worker", department: "sw-squad", temporary: true, departmentTemporary: true },
			{ name: "sw_next", codename: "SwNext", role: "worker", department: "sw-squad", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);
		rt.pool.runTask = async () => ({ status: "done", text: "done" });

		const mgrTask = await rt.createTask("sw_mgr", "Coordinate", "boss");
		const staffTask = await rt.createTask("sw_staff", "Staff work", "boss");
		await rt.settlePending(5_000);
		const mgrFin = await rt.finishTask("boss", mgrTask.taskId, { outcome: "done" });
		expect(mgrFin.ok, mgrFin.message).toBe(true);
		expect(mgrFin.message).toContain("[temp hold]");
		const held = loadTeam(rt.paths);
		expect(departmentBy(held, "sw-squad")?.autoReleasePending).toBe(true);
		expect(held.members.sw_mgr?.autoReleasePending).toBe(true);

		const appointed = await rt.appointManager("sw-squad", "sw_next");
		expect(appointed.ok, appointed.message).toBe(true);
		expect(departmentBy(loadTeam(rt.paths), "sw-squad")?.manager).toBe("sw_next");

		// Sweep while the stale department hold is still stored must not dissolve the department or fire the new manager.
		expect(await sweepDeferred(rt)).toEqual([]);
		let kept = loadTeam(rt.paths);
		expect(departmentBy(kept, "sw-squad")?.manager).toBe("sw_next");
		expect(kept.members.sw_next?.role).toBe("manager");

		// Staff settlement must also keep the department alive under the new manager.
		const staffFin = await rt.finishTask("boss", staffTask.taskId, { outcome: "done" });
		expect(staffFin.ok, staffFin.message).toBe(true);
		expect(staffFin.message).not.toContain("[temp released]");
		expect(await sweepDeferred(rt)).toEqual([]);
		kept = loadTeam(rt.paths);
		expect(departmentBy(kept, "sw-squad")?.manager).toBe("sw_next");
		expect(kept.members.sw_next).toBeDefined();
		expect(kept.members.sw_staff).toBeDefined();

		// A later mission finishing under the new manager still releases the temporary department normally.
		const nextTask = await rt.createTask("sw_next", "Finish mission", "boss");
		await rt.settlePending(5_000);
		const nextFin = await rt.finishTask("boss", nextTask.taskId, { outcome: "done" });
		expect(nextFin.ok, nextFin.message).toBe(true);
		expect(nextFin.message).toContain("[temp released]");
		const released = loadTeam(rt.paths);
		expect(departmentBy(released, "sw-squad")).toBeUndefined();
		expect(released.members.sw_next).toBeUndefined();
	});

	it("marks temporary staff when the manager is moved back to boss direct", async () => {
		const dir = freshGitRepo("move-direct");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "md_mgr", codename: "MdMgr", role: "manager", department: "md-squad", temporary: true, departmentTemporary: true },
			{ name: "md_staff", codename: "MdStaff", role: "worker", department: "md-squad", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);

		const moved = await rt.moveMembers("direct", ["md_mgr"]);
		expect(moved.ok, moved.message).toBe(true);
		const after = loadTeam(rt.paths);
		expect(departmentBy(after, "md-squad")?.manager).toBe("");
		expect(after.members.md_mgr?.department).toBe("");
		expect(after.members.md_staff?.autoReleasePending).toBe(true);

		const notes = await sweepDeferred(rt);
		expect(notes.length).toBeGreaterThan(0);
		const released = loadTeam(rt.paths);
		expect(departmentBy(released, "md-squad")).toBeUndefined();
		expect(released.members.md_staff).toBeUndefined();
	});

	it("marks temporary staff when the manager is transferred into another department", async () => {
		const dir = freshGitRepo("move-transfer");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "mt_mgr", codename: "MtMgr", role: "manager", department: "mt-squad", temporary: true, departmentTemporary: true },
			{ name: "mt_staff", codename: "MtStaff", role: "worker", department: "mt-squad", temporary: true, departmentTemporary: true },
			{ name: "mt_dest", codename: "MtDest", role: "manager", department: "mt-dest" },
		]);
		expect(seed.ok, seed.message).toBe(true);

		const moved = await rt.moveMembers("mt-dest", ["mt_mgr"]);
		expect(moved.ok, moved.message).toBe(true);
		const after = loadTeam(rt.paths);
		expect(departmentBy(after, "mt-squad")?.manager).toBe("");
		expect(after.members.mt_staff?.autoReleasePending).toBe(true);

		const notes = await sweepDeferred(rt);
		expect(notes.length).toBeGreaterThan(0);
		const released = loadTeam(rt.paths);
		expect(departmentBy(released, "mt-squad")).toBeUndefined();
		expect(released.members.mt_staff).toBeUndefined();
	});

	it("marks temporary staff when the manager is cross-appointed to another department", async () => {
		const dir = freshGitRepo("appoint-transfer");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "at_mgr1", codename: "AtMgr1", role: "manager", department: "at-one", temporary: true, departmentTemporary: true },
			{ name: "at_staff1", codename: "AtStaff1", role: "worker", department: "at-one", temporary: true, departmentTemporary: true },
			{ name: "at_mgr2", codename: "AtMgr2", role: "manager", department: "at-two", temporary: true, departmentTemporary: true },
			{ name: "at_staff2", codename: "AtStaff2", role: "worker", department: "at-two", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);

		const appointed = await rt.appointManager("at-two", "at_mgr1");
		expect(appointed.ok, appointed.message).toBe(true);
		const after = loadTeam(rt.paths);
		expect(departmentBy(after, "at-one")?.manager).toBe("");
		expect(after.members.at_staff1?.autoReleasePending).toBe(true);

		const notes = await sweepDeferred(rt);
		expect(notes.length).toBeGreaterThan(0);
		const released = loadTeam(rt.paths);
		expect(departmentBy(released, "at-one")).toBeUndefined();
		expect(released.members.at_staff1).toBeUndefined();
		expect(departmentBy(released, "at-two")?.manager).toBe("at_mgr1");
	});

	it("marks temporary staff when the manager leaves to seed a newly created department", async () => {
		const dir = freshGitRepo("create-vacancy");
		const rt = makeRuntime(dir);
		const seed = await rt.hire([
			{ name: "cv_mgr", codename: "CvMgr", role: "manager", department: "cv-squad", temporary: true, departmentTemporary: true },
			{ name: "cv_staff", codename: "CvStaff", role: "worker", department: "cv-squad", temporary: true, departmentTemporary: true },
		]);
		expect(seed.ok, seed.message).toBe(true);

		const created = await rt.createDepartment("cv-new", "cv_mgr", { temporary: true });
		expect(created.ok, created.message).toBe(true);
		const after = loadTeam(rt.paths);
		expect(departmentBy(after, "cv-squad")?.manager).toBe("");
		expect(after.members.cv_staff?.autoReleasePending).toBe(true);

		const notes = await sweepDeferred(rt);
		expect(notes.length).toBeGreaterThan(0);
		const released = loadTeam(rt.paths);
		expect(departmentBy(released, "cv-squad")).toBeUndefined();
		expect(released.members.cv_staff).toBeUndefined();
	});
});
