import { expect, it } from "vitest";
import * as wt from "../../src/workflow/worktree.ts";
import { execFileSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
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

it("dept-lazy-create：索引丢失（等同并发落败现场）时已就绪的部门主分支必须按 created:false 幂等返回", async () => {
	const dir = freshRepo("wt-dept-idempotent");
	const fixture = await deptFixture(dir, "dept-idempotent");
	const { paths, rt } = fixture;
	try {
		const first = deptEnsured(rt);
		expect(first.created, `首次懒建应成功：${first.message}`).toBe(true);
		const indexFile = deptIndexFile(paths);
		expect(existsSync(indexFile), `部门主分支索引应落盘：${indexFile}`).toBeTruthy();
		// Index loss = the scene the losing side of a race most often sees (the winner has not persisted its registration yet / the index was cleaned); the department tree is an idempotent resource, so it must not be reported as a failure.
		rmSync(indexFile, { force: true });
		const again = deptEnsured(rt);
		expect(again.created, `已存在的部门主分支不得重复创建：${JSON.stringify(again)}`).toBe(false);
		expect(
			again.record.path === first.record.path && existsSync(again.record.path),
			`必须复用原部门工作树：${again.record.path}`,
		).toBeTruthy();
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("dept-lazy-create：并发懒建落败方按就绪返回（两个前台同时 ensure 都 ok）", async () => {
	const dir = freshRepo("wt-dept-concurrent");
	const fixture = await deptFixture(dir, "dept-concurrent");
	const { rt } = fixture;
	try {
		const results = await Promise.all([runDeptWorktreeProbe(dir), runDeptWorktreeProbe(dir)]);
		expect(
			results.every((result) => result.ok === true),
			`两个前台同时懒建部门主分支都应成功（幂等）：${JSON.stringify(results)}`,
		).toBeTruthy();
		expect(
			results.filter((result) => result.created === true).length,
			`最多一个进程报告新建：${JSON.stringify(results)}`,
		).toBeLessThanOrEqual(1);
		expect(
			results.every((result) => result.path === results[0].path),
			`两个进程必须指向同一部门工作树：${JSON.stringify(results)}`,
		).toBeTruthy();
		const listed = rt.worktreeList().filter((record) => record.taskId === wt.departmentWorktreeId("研发部"));
		expect(listed.length, `部门主分支只应有一条记录：${listed.map((record) => record.taskId).join(",")}`).toBe(1);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("adopt：索引丢失后仍须恢复部门身份（kind=department），不得退化成普通任务树", async () => {
	const dir = freshRepo("wt-adopt-kind");
	const fixture = await deptFixture(dir, "adopt-kind");
	const { paths, rt } = fixture;
	try {
		const ensured = deptEnsured(rt);
		const deptId = ensured.record.taskId;
		rmSync(deptIndexFile(paths, deptId), { force: true });
		const loaded = wt.loadWorktrees(dir).find((record) => record.taskId === deptId);
		if (!loaded) throw new Error("索引丢失后仍应靠 git/扫盘找回部门工作树，实际没找到");
		expect(wt.isDepartmentWorktree(loaded), `索引丢失后不得丢掉部门身份：${JSON.stringify(loaded)}`).toBeTruthy();
		expect(rt.departmentWorktreeOf("研发部")?.path, "部门树查找必须仍能命中（否则派活会重复建树）").toBe(
			ensured.record.path,
		);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("dependents-guard：索引丢失的下级（基线未知）存在时，部门主分支不得被丢弃", async () => {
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
			`子任务应挂在部门主分支下：${JSON.stringify(iso)}`,
		).toBeTruthy();
		writeFileSync(join(iso.record.path, "child.txt"), "child\n", "utf8");
		execFileSync("git", ["add", "child.txt"], { cwd: iso.record.path });
		execFileSync("git", ["commit", "-q", "-m", "child work"], { cwd: iso.record.path });
		await internals(rt).worktrees.releaseWorktree("w1");
		// Index loss: what remains of the subordinate record cannot prove "it happens not to be a subordinate of that department".
		rmSync(join(paths.root, "worktree-index", "t-child.json"), { force: true });
		expect(internals(rt).worktrees.dependentWorktrees(deptWt.taskId).length, "索引丢失后依赖关系本就不可见（这是缺陷的成因）").toBe(0);
		const dropped = rt.discardWorktree(deptWt.taskId);
		expect(dropped.ok, `基线未知的下级仍在时，部门主分支绝不能被丢弃：${dropped.message}`).toBe(false);
		expect(
			dropped.message.includes("baseline") && dropped.message.includes("t-child"),
			`拒绝文案必须点名基线未知的下级：${dropped.message}`,
		).toBeTruthy();
		expect(existsSync(deptWt.path) && rt.worktreeOf("t-child") !== undefined, "父子现场都应原样保留").toBeTruthy();
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("drop-refusal：基线未知时文案不得谎称「仍有未合入有效内容」", async () => {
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
		expect(dropped.ok, `缺基线记录时必须拒绝丢弃：${dropped.message}`).toBe(false);
		expect(dropped.message.includes("the baseline record is missing"), `拒绝文案必须点明缺基线：${dropped.message}`).toBeTruthy();
		expect(dropped.message.includes("restore the baseline record"), `拒绝文案必须给出恢复基线记录的出路：${dropped.message}`).toBeTruthy();
		// When the dir still exists but the baseline record is missing, the structured fields must be set too (not just the reason text).
		const unknownBaselineLive = wt.inspectWorktreeValidity({ ...deptWt, base: "", baseCommit: undefined });
		expect(
			unknownBaselineLive.exists === true && unknownBaselineLive.unknownBaseline === true,
			`目录仍在但缺基线记录应置 unknownBaseline：${JSON.stringify(unknownBaselineLive)}`,
		).toBeTruthy();
		expect(!dropped.message.includes("still holds valid unmerged content"), `不得把「无法判定」说成「有未合入内容」：${dropped.message}`).toBeTruthy();
		expect(existsSync(deptWt.path), "被拒时现场必须保留").toBeTruthy();
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("dept-settle：零提交 squash 保留现场时不得静默释放驻留部长", async () => {
	const dir = freshRepo("wt-dept-zero-commit");
	const fixture = await deptFixture(dir, "dept-zero-commit");
	const { rt } = fixture;
	try {
		const deptWt = deptEnsured(rt, "研发部", { owner: "m1" }).record;
		const bound = await rt.bindMemberWorktree("m1", deptWt);
		expect(bound === undefined && internals(rt).worktrees.isBound("m1"), `部长应驻留在部门主分支：${bound}`).toBeTruthy();
		// Leave one content-equivalent empty commit on both the department branch and the root: squash has no diff -> no new commit -> the site (dir and branch) must be preserved.
		execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "root empty"], { cwd: dir });
		execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "dept empty"], { cwd: deptWt.path });
		const merged = await internals(rt).worktrees.settleWorktree(deptWt.taskId, "merge", () => rt.mergeWorktree(deptWt.taskId), {
			isMemberActive: () => false,
		});
		expect(merged.ok, `零提交 squash 应保留现场并返回成功：${merged.message}`).toBeTruthy();
		expect(existsSync(deptWt.path), `零提交 squash 必须保留工作树目录：${merged.message}`).toBeTruthy();
		expect(internals(rt).worktrees.isBound("m1"), `现场仍在时部长必须重新驻留，不得被静默挪回主目录：${merged.message}`).toBeTruthy();
		expect(merged.message.includes("were rebound"), `回执必须交代驻留成员的归属：${merged.message}`).toBeTruthy();
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("dept-settle：批量丢弃跳过仍有成员驻留的目录并给出可读文案", async () => {
	const dir = freshRepo("wt-dept-batch-resident");
	const fixture = await deptFixture(dir, "dept-batch-resident");
	const { rt } = fixture;
	try {
		const deptWt = deptEnsured(rt, "研发部", { owner: "m1" }).record;
		const bound = await rt.bindMemberWorktree("m1", deptWt);
		expect(bound === undefined && internals(rt).worktrees.isBound("m1"), `部长应驻留在部门主分支：${bound}`).toBeTruthy();
		const all = rt.discardAllWorktrees();
		expect(all.ok === false && all.failed.length === 1, `驻留中的目录不得被批量清理：${all.message}`).toBeTruthy();
		const skipped = all.failed[0];
		if (skipped === undefined) throw new Error(`应当恰好跳过一项：${JSON.stringify(all)}`);
		expect(
			skipped.includes("resident") && skipped.includes("m1"),
			`跳过文案必须点明驻留成员而不是忙碌错误：${skipped}`,
		).toBeTruthy();
		expect(existsSync(deptWt.path) && internals(rt).worktrees.isBound("m1"), "驻留现场与绑定都必须原样保留").toBeTruthy();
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
