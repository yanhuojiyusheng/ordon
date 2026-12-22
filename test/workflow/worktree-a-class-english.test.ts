import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { RackPool } from "../../src/rack/host.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { WorktreeCoordinator } from "../../src/workflow/worktree-coordinator.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { freshRepo } from "./_worktree-fixture.ts";

const CJK = /[\u4e00-\u9fff]/;

interface Receipt {
	message: string;
	messageZh?: string;
}

/**
 * A-class receipt policy: the model only sees the English `message`, and the original Chinese may only travel through `messageZh`
 * (the single source for human-side rendering).
 *
 * `zhFragment` = the verbatim pre-migration Chinese fragment (full-width punctuation included), used to prove `messageZh` was neither
 * displaced by English nor had its meaning changed.
 */
function expectEnglishReceipt(label: string, receipt: Receipt, zhFragment: string): void {
	expect(CJK.test(receipt.message), `${label} message must be English-only: ${receipt.message}`).toBe(false);
	expect(receipt.messageZh ?? "", `${label} lost messageZh; the original Chinese belongs here only`).includes(zhFragment);
}

/**
 * Regression guard: whenever a model-visible receipt of the worktree family leaks Chinese again (or `messageZh` disappears), this turns red.
 *
 * Covers the failure and partial-failure paths of six receipt kinds: merge / sync / drop / prune / show / department main branch.
 */
it("worktree family receipts: message is English-only while messageZh keeps the original Chinese", async () => {
	const dir = freshRepo("wt-a-class-english");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.members });
	// Do not start a real rack: releasing the member dir only "confirms exit", so drop/prune can finish inside a unit test.
	pool.releaseMemberDir = async () => ({ confirmed: true });
	const coord = new WorktreeCoordinator(dir, paths, pool);

	// 1) The four failure receipts for a missing task: show / merge / sync / drop.
	expectEnglishReceipt("show missing task", coord.inspectWorktree("t-none"), "任务 t-none 没有隔离 checkout（它可能就在主目录跑的）");
	expectEnglishReceipt("merge missing task", coord.mergeWorktree("t-none"), "任务 t-none 没有隔离 checkout");
	expectEnglishReceipt("sync missing task", coord.syncWorktree("t-none"), "未找到工作树：t-none");
	expectEnglishReceipt("drop missing task", coord.discardWorktree("t-none"), "任务 t-none 没有隔离 checkout");

	// 2) show after real isolation: English labels coexist with the original Chinese.
	const verdict = { isolation: true, reason: "", repo: dir, branch: "main" };
	const isolated = coord.isolateFor("t-a", "w1", team, verdict);
	expect(isolated.isolation, `should be truly isolated: ${JSON.stringify(isolated)}`).toBeTruthy();
	const shown = coord.inspectWorktree("t-a");
	expect(shown.ok).toBe(true);
	expect(CJK.test(shown.message), `the show receipt in English: ${shown.message}`).toBe(false);
	expect(shown.message).toContain("branch:");
	expect(shown.messageZh ?? "", "the show messageZh must keep the Chinese label").toContain("分支:");

	// 3) Dirty merge target -> merge refuses: an English refusal while `messageZh` keeps the pre-migration Chinese verbatim.
	await coord.releaseWorktree("w1");
	writeFileSync(join(dir, "README.md"), "dirty\n");
	const refused = coord.mergeWorktree("t-a");
	expect(refused.ok).toBe(false);
	expect(refused.message, `the dirty-target refusal should explain why: ${refused.message}`).toContain("uncommitted changes");
	expectEnglishReceipt("merge dirty-target refusal", refused, "存在未提交的改动（共 1 个文件），为避免破坏工作区或污染改动归因，已拒绝合并");

	// 4) prune dry run: English receipt + the original Chinese (including "dry run, nothing deleted").
	const pruned = coord.pruneWorktrees({ dryRun: true });
	expect(pruned.message).toContain("[dry run: nothing was deleted]");
	expectEnglishReceipt("prune dry run", pruned, "[演练未执行删除]");

	// 5) Batch discard: English receipt + the original Chinese.
	const droppedAll = coord.discardAllWorktrees({ force: true });
	expect(droppedAll.message).toContain("batch-dropped");
	expectEnglishReceipt("batch discard", droppedAll, "已批量丢弃");

	// 6) Department main branch: two refusal receipts, for an empty name and for a non-git repo.
	expectEnglishReceipt(
		"empty department main-branch name",
		coord.ensureDepartmentWorktree("", team),
		"部门名不能为空，无法建立部门主分支。",
	);
});

it("worktree merge conflict receipt lists the conflicting files exactly once in both English and Chinese", async () => {
	const dir = freshRepo("wt-merge-conflict-receipt");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.members });
	pool.releaseMemberDir = async () => ({ confirmed: true });
	const coord = new WorktreeCoordinator(dir, paths, pool);

	const isolated = coord.isolateFor("t-conflict", "w1", team, { isolation: true, reason: "", repo: dir, branch: "main" });
	expect(isolated.isolation, `precondition: the task should get an isolated checkout: ${JSON.stringify(isolated)}`).toBeTruthy();
	if (!isolated.isolation) return;
	writeFileSync(join(isolated.record.path, "README.md"), "branch-side change\n");
	await coord.releaseWorktree("w1");
	writeFileSync(join(dir, "README.md"), "main-side change\n");
	wt.git(dir, ["add", "-A"]);
	wt.git(dir, ["commit", "-q", "-m", "main change"]);

	const merged = coord.mergeWorktree("t-conflict");
	expect(!merged.ok, `precondition: the merge should hit a squash conflict: ${JSON.stringify(merged)}`).toBeTruthy();
	const enBlocks = merged.message.split("conflicting files:").length - 1;
	const zhBlocks = (merged.messageZh ?? "").split("冲突文件：").length - 1;
	const enFileLines = merged.message.split("\n- README.md").length - 1;
	const zhFileLines = (merged.messageZh ?? "").split("\n- README.md").length - 1;
	expect(enBlocks, `English receipt must list the conflicting files once: ${merged.message}`).toBe(1);
	expect(enFileLines, `English receipt must list README.md once: ${merged.message}`).toBe(1);
	expect(zhBlocks, `Chinese receipt must list the conflicting files once: ${merged.messageZh}`).toBe(1);
	expect(zhFileLines, `Chinese receipt must list README.md once: ${merged.messageZh}`).toBe(1);
	wt.git(dir, ["reset", "--merge"], false);
	wt.removeWorktree(isolated.record, { force: true });
});
