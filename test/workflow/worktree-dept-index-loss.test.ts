import { expect, it } from "vitest";
import * as wt from "../../src/workflow/worktree.ts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	deptEnsured,
	deptFixture,
	deptIndexFile,
	freshRepo,
	internals,
	isolated,
	runDeptWorktreeProbe,
} from "./_worktree-fixture.ts";

it("dept-lazy-create: when the index is lost (equivalent to a concurrent losing scene) an already-ready department main branch must be returned idempotently with created:false", async () => {
	const dir = freshRepo("wt-dept-idempotent");
	const fixture = await deptFixture(dir, "dept-idempotent");
	const { paths, rt } = fixture;
	try {
		const first = deptEnsured(rt);
		expect(first.created, `the first lazy create should succeed: ${first.message}`).toBe(true);
		const indexFile = deptIndexFile(paths);
		expect(existsSync(indexFile), `the department main-branch index should be persisted: ${indexFile}`).toBeTruthy();
		// Index loss = the scene the losing side of a race most often sees (the winner has not persisted its registration yet / the index was cleaned); the department tree is an idempotent resource, so it must not be reported as a failure.
		rmSync(indexFile, { force: true });
		const again = deptEnsured(rt);
		expect(again.created, `an existing department main branch must not be created twice: ${JSON.stringify(again)}`).toBe(false);
		expect(
			again.record.path === first.record.path && existsSync(again.record.path),
			`the original department worktree must be reused: ${again.record.path}`,
		).toBeTruthy();
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("dept-lazy-create: a concurrent lazy-create loser returns the ready branch (two frontends calling ensure both succeed)", async () => {
	const dir = freshRepo("wt-dept-concurrent");
	const fixture = await deptFixture(dir, "dept-concurrent");
	const { rt } = fixture;
	try {
		const results = await Promise.all([runDeptWorktreeProbe(dir), runDeptWorktreeProbe(dir)]);
		expect(
			results.every((result) => result.ok === true),
			`both frontends lazily creating the department main branch should succeed (idempotent): ${JSON.stringify(results)}`,
		).toBeTruthy();
		expect(
			results.filter((result) => result.created === true).length,
			`at most one process may report a fresh create: ${JSON.stringify(results)}`,
		).toBeLessThanOrEqual(1);
		expect(
			results.every((result) => result.path === results[0].path),
			`both processes must point at the same department worktree: ${JSON.stringify(results)}`,
		).toBeTruthy();
		const listed = rt.worktreeList().filter((record) => record.taskId === wt.departmentWorktreeId("研发部"));
		expect(listed.length, `the department main branch should have exactly one record: ${listed.map((record) => record.taskId).join(",")}`).toBe(1);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("adopt: after index loss the department identity (kind=department) must still be recovered and must not degrade into an ordinary task tree", async () => {
	const dir = freshRepo("wt-adopt-kind");
	const fixture = await deptFixture(dir, "adopt-kind");
	const { paths, rt } = fixture;
	try {
		const ensured = deptEnsured(rt);
		const deptId = ensured.record.taskId;
		rmSync(deptIndexFile(paths, deptId), { force: true });
		const loaded = wt.loadWorktrees(dir).find((record) => record.taskId === deptId);
		if (!loaded) throw new Error("after index loss the department worktree should still be found via git/a disk scan, but was not");
		expect(wt.isDepartmentWorktree(loaded), `index loss must not drop the department identity: ${JSON.stringify(loaded)}`).toBeTruthy();
		expect(rt.departmentWorktreeOf("研发部")?.path, "the department tree lookup must still hit (otherwise dispatch would create the tree twice)").toBe(
			ensured.record.path,
		);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("dependents-guard: while an index-lost dependent (unknown baseline) exists the department main branch must not be discarded", async () => {
	const dir = freshRepo("wt-dept-unknown-child");
	const fixture = await deptFixture(dir, "unknown-child");
	const { paths, rt } = fixture;
	try {
		const deptWt = deptEnsured(rt).record;
		const iso = isolated(
			internals(rt).worktrees.isolateFor(
				"t-child",
				"w1",
				rt.team,
				{ isolation: true, repo: dir, reason: "test" },
				undefined,
				"m1",
			),
		);
		expect(
			iso.record.parentTaskId === deptWt.taskId,
			`the child task should hang under the department main branch: ${JSON.stringify(iso)}`,
		).toBeTruthy();
		writeFileSync(join(iso.record.path, "child.txt"), "child\n", "utf8");
		execFileSync("git", ["add", "child.txt"], { cwd: iso.record.path });
		execFileSync("git", ["commit", "-q", "-m", "child work"], { cwd: iso.record.path });
		await internals(rt).worktrees.releaseWorktree("w1");
		// Index loss: what remains of the subordinate record cannot prove "it happens not to be a subordinate of that department".
		rmSync(join(paths.root, "worktree-index", "t-child.json"), { force: true });
		expect(internals(rt).worktrees.dependentWorktrees(deptWt.taskId).length, "after index loss the dependency is invisible anyway (that is what causes the defect").toBe(0);
		const dropped = rt.discardWorktree(deptWt.taskId);
		expect(dropped.ok, `while a baseline-unknown dependent remains the department main branch must never be discarded: ${dropped.message}`).toBe(false);
		expect(
			dropped.message.includes("baseline") && dropped.message.includes("t-child"),
			`the refusal copy must name the baseline-unknown dependent: ${dropped.message}`,
		).toBeTruthy();
		expect(existsSync(deptWt.path) && rt.worktreeOf("t-child") !== undefined, "both the parent and the child scene should stay untouched").toBeTruthy();
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("drop-refusal: without a baseline the copy must not lie about \"still holds valid unmerged content\"", async () => {
	const dir = freshRepo("wt-drop-unknown-baseline");
	const fixture = await deptFixture(dir, "drop-unknown-baseline");
	const { paths, rt } = fixture;
	try {
		const deptWt = deptEnsured(rt).record;
		writeFileSync(join(deptWt.path, "mgr.txt"), "mgr\n", "utf8");
		execFileSync("git", ["add", "mgr.txt"], { cwd: deptWt.path });
		execFileSync("git", ["commit", "-q", "-m", "mgr work"], { cwd: deptWt.path });
		rmSync(deptIndexFile(paths, deptWt.taskId), { force: true });
		const dropped = rt.discardWorktree(deptWt.taskId);
		expect(dropped.ok, `discarding must be refused when the baseline record is missing: ${dropped.message}`).toBe(false);
		expect(dropped.message.includes("the baseline record is missing"), `the refusal copy must say the baseline is missing: ${dropped.message}`).toBeTruthy();
		expect(dropped.message.includes("restore the baseline record"), `the refusal copy must offer a way out: restore the baseline record: ${dropped.message}`).toBeTruthy();
		// When the dir still exists but the baseline record is missing, the structured fields must be set too (not just the reason text).
		const unknownBaselineLive = wt.inspectWorktreeValidity({ ...deptWt, base: "", baseCommit: undefined });
		expect(
			unknownBaselineLive.exists === true && unknownBaselineLive.unknownBaseline === true,
			`the directory exists but the baseline record is missing, so unknownBaseline should be set: ${JSON.stringify(unknownBaselineLive)}`,
		).toBeTruthy();
		expect(!dropped.message.includes("still holds valid unmerged content"), `"cannot decide" must not be worded as "holds unmerged content": ${dropped.message}`).toBeTruthy();
		expect(existsSync(deptWt.path), "a refusal must leave the scene untouched").toBeTruthy();
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("dept-settle: a zero-commit squash that keeps the scene must not silently release the resident manager", async () => {
	const dir = freshRepo("wt-dept-zero-commit");
	const fixture = await deptFixture(dir, "dept-zero-commit");
	const { rt } = fixture;
	try {
		const deptWt = deptEnsured(rt, "研发部", { owner: "m1" }).record;
		const bound = await rt.bindMemberWorktree("m1", deptWt);
		expect(bound === undefined && internals(rt).worktrees.isBound("m1"), `the manager should stay resident on the department main branch: ${bound}`).toBeTruthy();
		// Leave one content-equivalent empty commit on both the department branch and the root: squash has no diff -> no new commit -> the site (dir and branch) must be preserved.
		execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "root empty"], { cwd: dir });
		execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "dept empty"], { cwd: deptWt.path });
		const merged = await internals(rt).worktrees.settleWorktree(deptWt.taskId, "merge", () => rt.mergeWorktree(deptWt.taskId), {
			isMemberActive: () => false,
		});
		expect(merged.ok, `a zero-commit squash should keep the scene and return success: ${merged.message}`).toBeTruthy();
		expect(existsSync(deptWt.path), `a zero-commit squash must keep the worktree directory: ${merged.message}`).toBeTruthy();
		expect(internals(rt).worktrees.isBound("m1"), `while the scene remains the manager must be rebound and not silently moved back to the main directory: ${merged.message}`).toBeTruthy();
		expect(merged.message.includes("were rebound"), `the receipt must state where resident members went: ${merged.message}`).toBeTruthy();
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("dept-settle: a batch discard skips directories that still have resident members and gives readable copy", async () => {
	const dir = freshRepo("wt-dept-batch-resident");
	const fixture = await deptFixture(dir, "dept-batch-resident");
	const { rt } = fixture;
	try {
		const deptWt = deptEnsured(rt, "研发部", { owner: "m1" }).record;
		const bound = await rt.bindMemberWorktree("m1", deptWt);
		expect(bound === undefined && internals(rt).worktrees.isBound("m1"), `the manager should stay resident on the department main branch: ${bound}`).toBeTruthy();
		const all = rt.discardAllWorktrees();
		expect(all.ok === false && all.failed.length === 1, `a directory with resident members must not be batch-cleaned: ${all.message}`).toBeTruthy();
		const skipped = all.failed[0];
		if (skipped === undefined) throw new Error(`exactly one entry should be skipped: ${JSON.stringify(all)}`);
		expect(
			skipped.includes("resident") && skipped.includes("m1"),
			`the skip copy must name the resident member instead of a busy error: ${skipped}`,
		).toBeTruthy();
		expect(existsSync(deptWt.path) && internals(rt).worktrees.isBound("m1"), "both the resident scene and the binding must stay untouched").toBeTruthy();
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("fallback-scan: stray regular files inside worktrees/ are ignored and never block department worktree cleanup", async () => {
	const dir = freshRepo("wt-stray-file-ignore");
	const fixture = await deptFixture(dir, "stray-file-ignore");
	const { paths, rt } = fixture;
	try {
		const deptWt = deptEnsured(rt).record;
		const strayFile = join(paths.root, "worktrees", "tmp-mutation-table.json");
		mkdirSync(join(paths.root, "worktrees"), { recursive: true });
		writeFileSync(strayFile, JSON.stringify({ hello: "stray" }), "utf8");

		const listed = wt.loadWorktrees(dir);
		expect(
			listed.some((record) => record.taskId === "tmp-mutation-table.json"),
			`stray regular file must not be treated as a worktree record: ${JSON.stringify(listed)}`,
		).toBe(false);

		const settled = await rt.settleAllWorktrees({ force: true });
		expect(settled.ok, `department worktree force cleanup must not be blocked by stray regular files: ${settled.message}`).toBe(true);
		expect(existsSync(deptWt.path), "department worktree directory must be removed").toBe(false);
		expect(existsSync(strayFile), "stray regular file inside worktrees/ must be reclaimed during --force cleanup so deleteTeamState/wipeStewardState cannot deadlock").toBe(false);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("batch-drop-order: force cleanup removes index-less subordinate worktrees before department branches in a single pass", async () => {
	const dir = freshRepo("wt-batch-unknown-child-order");
	const fixture = await deptFixture(dir, "batch-unknown-child-order");
	const { paths, rt } = fixture;
	try {
		const deptWt = deptEnsured(rt).record;
		const iso = isolated(
			internals(rt).worktrees.isolateFor(
				"t-orphan-child",
				"w1",
				rt.team,
				{ isolation: true, repo: dir, reason: "test" },
				undefined,
				"m1",
			),
		);
		await internals(rt).worktrees.releaseWorktree("w1");
		// Drop only the subordinate index so its `base` becomes `""` and `depthOf` drops to 0.
		rmSync(join(paths.root, "worktree-index", "t-orphan-child.json"), { force: true });

		const settled = await rt.settleAllWorktrees({ force: true });
		expect(settled.ok, `single-pass force cleanup must drop orphan task before department branch: ${settled.message}`).toBe(true);
		expect(settled.failed.length, `no worktrees should fail cleanup: ${JSON.stringify(settled.failed)}`).toBe(0);
		expect(settled.dropped, `both orphan task and department branch must be dropped: ${JSON.stringify(settled)}`).toBeGreaterThanOrEqual(2);
		expect(rt.worktreeList().length, "no worktree records should remain after force cleanup").toBe(0);
		expect(existsSync(iso.record.path) || existsSync(deptWt.path), "both subordinate and department directories must be gone").toBe(false);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
