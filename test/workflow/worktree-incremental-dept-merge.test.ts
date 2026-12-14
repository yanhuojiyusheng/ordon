import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { rtOf } from "./_task-model-fixture.ts";
import { freshRepo, internals } from "./_worktree-fixture.ts";

function setupNestedDeptRuntime(dir: string) {
	const raw = new StewardRuntime({ cwd: dir, sessionId: "sess-wt-inc", deliverToBoss: () => {} });
	const paths = raw.paths;
	const nowIso = new Date().toISOString();
	const sf = (name: string) => join(paths.root, "members", name, "session.jsonl");
	saveTeam(paths, {
		version: 1,
		createdAt: nowIso,
		root: dir,
		departments: [
			{ name: "dev", manager: "dev-lead", members: ["dev-lead"] },
			{ name: "rel", parent: "dev", manager: "rel-lead", members: ["rel-lead", "w1"] },
		],
		members: {
			"dev-lead": { name: "dev-lead", codename: "Zhou", role: "manager", department: "dev", generation: 1, hiredAt: nowIso, sessionFile: sf("dev-lead") },
			"rel-lead": { name: "rel-lead", codename: "Min", role: "manager", department: "rel", generation: 1, hiredAt: nowIso, sessionFile: sf("rel-lead") },
			w1: { name: "w1", codename: "Yu", role: "worker", department: "rel", generation: 1, hiredAt: nowIso, sessionFile: sf("w1") },
		},
	});
	raw.reload();
	const rt = rtOf(raw);
	rt.pool.setContext = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => ({ confirmed: true });
	rt.pool.insert = async () => "";
	rt.pool.say = async () => {};
	rt.pool.abort = async () => {};
	return { raw, rt, coord: internals(raw).worktrees };
}

function holdersOf(coord: ReturnType<typeof internals>["worktrees"], dir: string): string[] {
	return (coord as unknown as { holdersOf(path: string): string[] }).holdersOf(dir);
}

it("worktree-incremental: boss promotes a verified department commit to root main while resident manager is active and child worktrees stay open", async () => {
	const dir = freshRepo("wt-inc-dept-root");
	try {
		const { raw, rt, coord } = setupNestedDeptRuntime(dir);
		try {
			// 1) Create top-level department worktree `dev` and bind `dev-lead` as active resident holding the shared lock.
			const ensured = raw.ensureDepartmentWorktree("dev", { owner: "dev-lead" });
			expect(ensured.ok).toBe(true);
			if (!ensured.ok) return;
			const deptRec = ensured.record;
			const bindWarn = await coord.bindMemberWorktree("dev-lead", deptRec);
			expect(bindWarn).toBeUndefined();
			rt.tracker.begin("dev-lead", "t-dev-coord");

			// 2) Land two commits on `steward/dept-dev`: c1 (verified, ready to promote) and c2 (newer WIP), plus uncommitted WIP in dept worktree.
			writeFileSync(join(deptRec.path, "verified.txt"), "verified fix 567a9a80\n", "utf8");
			wt.git(deptRec.path, ["add", "verified.txt"], false);
			wt.git(deptRec.path, ["commit", "-m", "verified batch"], false);
			const c1 = wt.git(deptRec.path, ["rev-parse", "HEAD"]).stdout.trim();

			writeFileSync(join(deptRec.path, "wip-commit.txt"), "not ready yet\n", "utf8");
			wt.git(deptRec.path, ["add", "wip-commit.txt"], false);
			wt.git(deptRec.path, ["commit", "-m", "wip batch"], false);

			writeFileSync(join(deptRec.path, "uncommitted.txt"), "active manager edit\n", "utf8");

			// 3) Create an open child worktree branching off the department main branch.
			const childRec = wt.createWorktree({
				root: dir,
				taskId: "t-child-inflight",
				owner: "w1",
				department: "dev",
				baseDir: deptRec.path,
				parentTaskId: deptRec.taskId,
				allowDirty: true,
			});
			expect(existsSync(childRec.path)).toBe(true);

			// 4) Ordinary destructive merge MUST still refuse (active resident manager + open child worktree).
			const destructive = await raw.settleWorktree(deptRec.taskId, "merge");
			expect(destructive.ok, "non-incremental merge must remain blocked while resident manager is active").toBe(false);

			// 5) Incremental merge with `commit: c1` MUST succeed without touching deptRec.path, evicting dev-lead, or closing childRec!
			const promoted = await raw.settleWorktree(deptRec.taskId, "merge", {
				commit: c1.slice(0, 8),
				message: "fix: promote verified batch incrementally",
			});
			expect(promoted.ok, `incremental commit merge should succeed: ${promoted.message}`).toBe(true);
			expect(promoted.message).toContain("incrementally merged");

			// Root main receives ONLY c1 (`verified.txt`), NOT c2 (`wip-commit.txt`) and NOT `uncommitted.txt`.
			expect(readFileSync(join(dir, "verified.txt"), "utf8")).toBe("verified fix 567a9a80\n");
			expect(existsSync(join(dir, "wip-commit.txt"))).toBe(false);
			expect(existsSync(join(dir, "uncommitted.txt"))).toBe(false);

			// Department worktree, uncommitted WIP, resident manager binding, and child worktree all stay 100% intact!
			expect(existsSync(deptRec.path)).toBe(true);
			expect(readFileSync(join(deptRec.path, "uncommitted.txt"), "utf8")).toBe("active manager edit\n");
			expect(holdersOf(coord, deptRec.path)).toContain("dev-lead");
			expect(existsSync(childRec.path)).toBe(true);

			// 6) Incremental merge with `keepWorktree: true` (no `commit`) promotes department HEAD (`c2`) while still keeping everything intact!
			const promotedHead = await raw.settleWorktree(deptRec.taskId, "merge", {
				keepWorktree: true,
				message: "fix: promote department HEAD incrementally",
			});
			expect(promotedHead.ok, `incremental HEAD merge should succeed: ${promotedHead.message}`).toBe(true);
			expect(readFileSync(join(dir, "wip-commit.txt"), "utf8")).toBe("not ready yet\n");
			expect(existsSync(join(dir, "uncommitted.txt"))).toBe(false);
			expect(existsSync(deptRec.path)).toBe(true);
			expect(holdersOf(coord, deptRec.path)).toContain("dev-lead");
			expect(existsSync(childRec.path)).toBe(true);
		} finally {
			raw.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree-incremental: supports sub-department incremental merge into parent department and rejects invalid commits or non-department worktrees", async () => {
	const dir = freshRepo("wt-inc-dept-guards");
	try {
		const { raw, rt, coord } = setupNestedDeptRuntime(dir);
		try {
			const devEnsured = raw.ensureDepartmentWorktree("dev", { owner: "dev-lead" });
			const relEnsured = raw.ensureDepartmentWorktree("rel", { owner: "rel-lead" });
			expect(devEnsured.ok && relEnsured.ok).toBe(true);
			if (!devEnsured.ok || !relEnsured.ok) return;

			await coord.bindMemberWorktree("dev-lead", devEnsured.record);
			await coord.bindMemberWorktree("rel-lead", relEnsured.record);
			rt.tracker.begin("dev-lead", "t-dev");
			rt.tracker.begin("rel-lead", "t-rel");

			// Commit on sub-department `rel` and an open worker child under `rel`.
			writeFileSync(join(relEnsured.record.path, "rel-verified.txt"), "rel ok\n", "utf8");
			wt.git(relEnsured.record.path, ["add", "rel-verified.txt"], false);
			wt.git(relEnsured.record.path, ["commit", "-m", "rel verified"], false);
			const relSha = wt.git(relEnsured.record.path, ["rev-parse", "HEAD"]).stdout.trim();

			wt.createWorktree({
				root: dir,
				taskId: "t-rel-worker",
				owner: "w1",
				department: "rel",
				baseDir: relEnsured.record.path,
				parentTaskId: relEnsured.record.taskId,
			});

			// 1) Parent manager `dev-lead` (`requester: "dev-lead"`) incrementally merges sub-department `rel` into `dev` while `rel-lead` & `w1` stay active!
			const subPromoted = await raw.settleWorktree(relEnsured.record.taskId, "merge", {
				targetDir: devEnsured.record.path,
				requester: "dev-lead",
				commit: relSha,
			});
			expect(subPromoted.ok, `sub-department incremental merge should succeed: ${subPromoted.message}`).toBe(true);
			expect(readFileSync(join(devEnsured.record.path, "rel-verified.txt"), "utf8")).toBe("rel ok\n");
			expect(holdersOf(coord, relEnsured.record.path)).toContain("rel-lead");

			// 2) Reject unrelated commit that is NOT an ancestor of the department branch.
			const strayWt = wt.createWorktree({ root: dir, taskId: "t-stray-branch" });
			writeFileSync(join(strayWt.path, "stray.txt"), "unrelated\n", "utf8");
			wt.git(strayWt.path, ["add", "stray.txt"], false);
			wt.git(strayWt.path, ["commit", "-m", "stray"], false);
			const straySha = wt.git(strayWt.path, ["rev-parse", "HEAD"]).stdout.trim();

			const unrelated = await raw.settleWorktree(devEnsured.record.taskId, "merge", { commit: straySha });
			expect(unrelated.ok).toBe(false);
			expect(unrelated.message).toContain("not an ancestor");

			// 3) Reject flag-like commit refs (git option injection).
			const flagRef = await raw.settleWorktree(devEnsured.record.taskId, "merge", { commit: "--all" });
			expect(flagRef.ok).toBe(false);
			expect(flagRef.message).toContain("invalid commit ref");

			// 4) Reject keepWorktree/commit on a non-department leaf task worktree.
			const leafKeep = await raw.settleWorktree(strayWt.taskId, "merge", { keepWorktree: true });
			expect(leafKeep.ok).toBe(false);
			expect(leafKeep.message).toContain("only supported for department");
		} finally {
			raw.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
