import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { MemberIdentity, WorktreeEvent } from "../../src/workflow/runtime-types.ts";
import { freshRepo, internals, okOf, recordOf, trackRuntime } from "./_worktree-fixture.ts";

/** The RPC-only worktree entry used by a manager session; private in the controller, driven here to hit the deferred-residency path. */
interface DeferredWorktreeEntry {
	executeMemberWorktree(
		actor: MemberIdentity,
		event: WorktreeEvent,
		options?: { fromRpc?: boolean },
	): Promise<{ ok: boolean; text: string }>;
}

interface DirOp {
	op: "set" | "release";
	member: string;
	dir?: string;
}

/**
 * A real git repo plus a real runtime whose rack transport is stubbed: the department manager m1, its worker m2 and a boss-direct m3.
 * The department main branch is created up front so a `worktree init` reply has a known record to defer a residency into.
 */
function raceRuntime(tag: string) {
	const dir = freshRepo(tag);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Lin", role: "manager", department: "core" },
		{ name: "m2", codename: "Mo", role: "worker", department: "core" },
		{ name: "m3", codename: "Rui", role: "worker", department: "" },
	]);
	team.departments = [{ name: "core", manager: "m1", members: ["m1", "m2"] }];
	saveTeam(paths, team);

	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const ops: DirOp[] = [];
	rt.pool.rebindRole = async () => true;
	rt.pool.say = async () => {};
	rt.pool.setContext = async () => {};
	rt.pool.setMemberDir = async (member, targetDir) => {
		ops.push({ op: "set", member, dir: targetDir });
	};
	rt.pool.releaseMemberDir = async (member, expectedDir) => {
		ops.push({ op: "release", member, dir: expectedDir });
		return { confirmed: true };
	};
	trackRuntime(rt);
	rt.start();
	const dept = okOf(rt.ensureDepartmentWorktree("core"));
	const delivery = internals(rt).delivery as unknown as DeferredWorktreeEntry;
	const init = (generation = 1) =>
		delivery.executeMemberWorktree(
			{ name: "m1", generation },
			{ kind: "worktree", action: "init", requestId: "r-init", generation },
			{ fromRpc: true },
		);
	return { dir, rt, ops, dept, init };
}

/** Land the deferred `setImmediate` residency and any restructure continuation that was queued in the same window. */
async function settleDeferred(): Promise<void> {
	await new Promise<void>((resolve) => setImmediate(resolve));
	await new Promise<void>((resolve) => setTimeout(resolve, 25));
	await new Promise<void>((resolve) => setImmediate(resolve));
}

it("regression: a manager demotion in the worktree-init reply window must not rebind the former manager to the department main branch", async () => {
	const { rt, ops, dept, init } = raceRuntime("wt-mgr-rebind-race");

	// The RPC reply schedules the deferred residency; the appointment lands inside that window and demotes m1 while m2 takes over.
	const reply = init();
	const appointed = rt.appointManager("core", "m2");
	const [initReply, appointment] = await Promise.all([reply, appointed]);
	await settleDeferred();

	expect(initReply.ok, initReply.text).toBe(true);
	expect(appointment.ok, appointment.message).toBeTruthy();
	rt.reload();
	expect(recordOf(rt.team.members.m1, "member m1").role, "m1 should have been demoted by the handover").toBe("worker");
	expect(recordOf(rt.team.members.m2, "member m2").role, "m2 should be the new department manager").toBe("manager");
	expect(
		internals(rt).worktrees.boundDirOf("m1"),
		"the stale deferred reply must not bind the former manager to the department main branch",
	).toBeUndefined();
	expect(
		ops.some((op) => op.op === "set" && op.member === "m1" && op.dir === dept.record.path),
		"the former manager's session directory must not be switched into the department worktree",
	).toBe(false);
	// The new manager's own rebind owns the binding: the department main branch stays resident exactly once, for m2.
	expect(internals(rt).worktrees.boundDirOf("m2"), "the new manager should be resident in the department worktree").toBe(dept.record.path);
});

it("normal manager worktree init still switches the initiator into the department worktree after the reply", async () => {
	const { rt, ops, dept, init } = raceRuntime("wt-mgr-rebind-normal");

	const reply = await init();
	await settleDeferred();

	expect(reply.ok, reply.text).toBe(true);
	expect(internals(rt).worktrees.boundDirOf("m1"), "an unchanged manager must still become resident").toBe(dept.record.path);
	expect(
		ops.some((op) => op.op === "set" && op.member === "m1" && op.dir === dept.record.path),
		"the initiator's session directory should switch into the department worktree",
	).toBe(true);
});

it("an unrelated department creation in the reply window leaves the manager's deferred residency intact", async () => {
	const { rt, dept, init } = raceRuntime("wt-mgr-rebind-unrelated");

	// A legal concurrent restructure: m3 becomes manager of a brand-new docs department while m1's init reply is still pending.
	const reply = init();
	const created = rt.createDepartment("docs", "m3");
	const [initReply, creation] = await Promise.all([reply, created]);
	await settleDeferred();

	expect(initReply.ok, initReply.text).toBe(true);
	expect(creation.ok, creation.message).toBeTruthy();
	rt.reload();
	expect(recordOf(rt.team.members.m1, "member m1").role, "m1 must stay manager of core").toBe("manager");
	expect(recordOf(rt.team.members.m3, "member m3").role, "m3 should be the docs manager").toBe("manager");
	expect(internals(rt).worktrees.boundDirOf("m1"), "an unrelated org change must not suppress the pending residency").toBe(dept.record.path);
});

it("a handover while an older binding is being reset must re-check before taking the new department lock", async () => {
	const { rt, ops, dept, init } = raceRuntime("wt-mgr-rebind-release-wait");
	// m1 starts resident in some older checkout, so the deferred bind must first reset that binding (the async boundary under test).
	await internals(rt).worktrees.bindMemberWorktree("m1", { ...dept.record, path: `${dept.record.path}-previous` });
	let releaseStarted!: () => void;
	const started = new Promise<void>((resolve) => {
		releaseStarted = resolve;
	});
	let openGate!: () => void;
	const gate = new Promise<void>((resolve) => {
		openGate = resolve;
	});
	rt.pool.releaseMemberDir = async (member, expectedDir) => {
		ops.push({ op: "release", member, dir: expectedDir });
		releaseStarted();
		await gate;
		return { confirmed: true };
	};

	const reply = init();
	await started;
	// The appointment lands while the deferred bind is suspended on the old binding's reset: m1 is demoted and m2 takes core.
	const appointed = rt.appointManager("core", "m2");
	await new Promise<void>((resolve) => setImmediate(resolve));
	openGate();
	const [initReply, appointment] = await Promise.all([reply, appointed]);
	await settleDeferred();

	expect(initReply.ok, initReply.text).toBe(true);
	expect(appointment.ok, appointment.message).toBeTruthy();
	rt.reload();
	expect(recordOf(rt.team.members.m1, "member m1").role, "m1 should have been demoted while the reset was pending").toBe("worker");
	expect(internals(rt).worktrees.boundDirOf("m1"), "the post-validation handover must not leave m1 bound").toBeUndefined();
	expect(
		ops.some((op) => op.op === "set" && op.member === "m1" && op.dir === dept.record.path),
		"the reset boundary must not be followed by a stale department binding",
	).toBe(false);
	expect(internals(rt).worktrees.boundDirOf("m2"), "the new manager still owns the department main branch").toBe(dept.record.path);
});

it("a generation change in the reply window suppresses the deferred residency", async () => {
	const { dir, rt, ops, dept, init } = raceRuntime("wt-mgr-rebind-generation");
	const reply = init(1);
	// Same member, same department and worktree, but a new incarnation: the old reply must not act for it.
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	const m1 = recordOf(team.members.m1, "member m1");
	m1.generation = (m1.generation ?? 1) + 1;
	saveTeam(paths, team);
	const initReply = await reply;
	await settleDeferred();

	expect(initReply.ok, initReply.text).toBe(true);
	expect(internals(rt).worktrees.boundDirOf("m1"), "a stale generation must not bind").toBeUndefined();
	expect(ops.some((op) => op.op === "set" && op.member === "m1" && op.dir === dept.record.path)).toBe(false);
	rt.reload();
	expect(recordOf(rt.team.members.m1, "member m1").generation, "the newer incarnation stays on disk").toBe(2);
});

it("a changed home record in the reply window suppresses the deferred residency", async () => {
	const { dir, rt, ops, dept, init } = raceRuntime("wt-mgr-rebind-record-change");
	const reply = init();
	// m1 is moved to another department before the deferred bind resumes; its home record is no longer the captured core record.
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	const m1 = recordOf(team.members.m1, "member m1");
	m1.department = "docs";
	team.departments.push({ name: "docs", manager: "m1", members: ["m1"] });
	saveTeam(paths, team);
	const initReply = await reply;
	await settleDeferred();

	expect(initReply.ok, initReply.text).toBe(true);
	expect(internals(rt).worktrees.boundDirOf("m1"), "the captured record is no longer m1's home").toBeUndefined();
	expect(
		ops.some((op) => op.op === "set" && op.member === "m1" && op.dir === dept.record.path),
		"the stale core record must not be rebound",
	).toBe(false);
	rt.reload();
	expect(recordOf(rt.team.members.m1, "member m1").department, "m1 now belongs to docs").toBe("docs");
});
