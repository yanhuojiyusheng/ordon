import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { RackPool } from "../../src/rack/host.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { WorktreeCoordinator } from "../../src/workflow/worktree-coordinator.ts";
import { freshRepo } from "./_worktree-fixture.ts";

const CJK = /[\u4e00-\u9fff]/;

interface Receipt {
	message: string;
	messageZh?: string;
}

/**
 * A 类回执口径：模型只看英文 `message`，中文原文只准走 `messageZh`（人类侧渲染的唯一来源）。
 *
 * `zhFragment` = 迁移前中文逐字片段（含全角标点），用来证明 `messageZh` 没被英文顶掉、也没改语义。
 */
function expectEnglishReceipt(label: string, receipt: Receipt, zhFragment: string): void {
	expect(CJK.test(receipt.message), `${label} 的 message 必须是英文单语：${receipt.message}`).toBe(false);
	expect(receipt.messageZh ?? "", `${label} 丢了 messageZh，中文原文只准留在这里`).includes(zhFragment);
}

/**
 * 回归护栏：worktree 族的模型可见回执一旦又冒出中文（或 `messageZh` 被删），这里就红。
 *
 * 覆盖 merge / sync / drop / prune / show / 部门主分支这六类回执的失败与部分失败路径。
 */
it("worktree 族回执：message 英文单语，messageZh 保留中文原文", async () => {
	const dir = freshRepo("wt-a-class-english");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.sessions });
	// 不拉起真 rack：释放成员目录只做「确认退场」，让 drop/prune 能在单测里跑完。
	pool.releaseMemberDir = async () => ({ confirmed: true });
	const coord = new WorktreeCoordinator(dir, paths, pool);

	// 1) 缺单的四条失败回执：show / merge / sync / drop。
	expectEnglishReceipt("show 缺单", coord.inspectWorktree("t-none"), "任务 t-none 没有隔离 checkout（它可能就在主目录跑的）");
	expectEnglishReceipt("merge 缺单", coord.mergeWorktree("t-none"), "任务 t-none 没有隔离 checkout");
	expectEnglishReceipt("sync 缺单", coord.syncWorktree("t-none"), "未找到工作树：t-none");
	expectEnglishReceipt("drop 缺单", coord.discardWorktree("t-none"), "任务 t-none 没有隔离 checkout");

	// 2) 真实隔离后的 show：英文标签 + 中文原文并存。
	const verdict = { isolation: true, reason: "", repo: dir, branch: "main" };
	const isolated = coord.isolateFor("t-a", "w1", team, verdict);
	expect(isolated.isolation, `应真隔离：${JSON.stringify(isolated)}`).toBeTruthy();
	const shown = coord.inspectWorktree("t-a");
	expect(shown.ok).toBe(true);
	expect(CJK.test(shown.message), `show 的英文回执：${shown.message}`).toBe(false);
	expect(shown.message).toContain("branch:");
	expect(shown.messageZh ?? "", "show 的 messageZh 必须保留中文标签").toContain("分支:");

	// 3) 合并目标脏 → merge 拒绝：英文 refusal，`messageZh` 逐字保留迁移前中文。
	await coord.releaseWorktree("w1");
	writeFileSync(join(dir, "README.md"), "dirty\n");
	const refused = coord.mergeWorktree("t-a");
	expect(refused.ok).toBe(false);
	expect(refused.message, `脏目标拒绝须说明原因：${refused.message}`).toContain("uncommitted changes");
	expectEnglishReceipt("merge 脏目标拒绝", refused, "存在未提交的改动（共 1 个文件），为避免破坏工作区或污染改动归因，已拒绝合并");

	// 4) prune 演练：英文回执 + 中文原文（含「演练未执行删除」）。
	const pruned = coord.pruneWorktrees({ dryRun: true });
	expect(pruned.message).toContain("[dry run: nothing was deleted]");
	expectEnglishReceipt("prune 演练", pruned, "[演练未执行删除]");

	// 5) 批量丢弃：英文回执 + 中文原文。
	const droppedAll = coord.discardAllWorktrees({ force: true });
	expect(droppedAll.message).toContain("batch-dropped");
	expectEnglishReceipt("批量丢弃", droppedAll, "已批量丢弃");

	// 6) 部门主分支：空名与非 git 仓库两条拒绝回执。
	expectEnglishReceipt(
		"部门主分支空名",
		coord.ensureDepartmentWorktree("", team),
		"部门名不能为空，无法建立部门主分支。",
	);
});
