import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ordonPaths } from "../../src/project/paths.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { deliveryEvidenceOf, inspectDepartmentDeliveryUnits } from "../../src/workflow/dept-delivery-units.js";
import { OrdonRuntime } from "../../src/workflow/runtime.js";
import { inspectWorktreeDeliveryState, loadWorktreesDetailed } from "../../src/workflow/worktree.js";
import { freshTemplateRepo } from "../helpers/fixture.ts";

const tempDirs: string[] = [];
const runtimes: OrdonRuntime[] = [];

afterEach(async () => {
	while (runtimes.length) {
		try {
			await runtimes.pop()!.stop();
		} catch {
			// Best-effort cleanup.
		}
	}
	while (tempDirs.length) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function setupDeptRepo(name: string) {
	const dir = freshTemplateRepo(name, {
		branch: "master",
		files: { "editor.ts": "export const v = 0;\n" },
		userEmail: "test@example.com",
		userName: "Test",
		commitMessage: "init",
	});
	tempDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "m1", codename: "Lead", role: "manager", department: "web" }]);
	saveTeam(paths, team);

	const rt = new OrdonRuntime({
		cwd: dir,
		deliverToBoss: () => true,
		idleCoalesceMs: 0,
		useConfigNotifyCoalesce: false,
	});
	runtimes.push(rt);
	const deptRes = rt.ensureDepartmentWorktree("web", { owner: "m1" });
	expect(deptRes.ok, deptRes.message).toBe(true);
	const deptWt = deptRes.ok ? deptRes.record : undefined;
	expect(deptWt).toBeDefined();
	return { dir, rt, deptWt: deptWt! };
}

describe("selective department squash merge — net-zero cancellation receipts", () => {
	it("does not write confirmed landing receipts when selected units cancel out (A then B reverts to base)", async () => {
		const { dir, rt, deptWt } = await setupDeptRepo("squash-net-zero-cancel");
		const addCommit = (content: string, msg: string): void => {
			writeFileSync(join(deptWt.path, "editor.ts"), content, "utf8");
			git(deptWt.path, ["add", "editor.ts"]);
			git(deptWt.path, ["commit", "-m", msg]);
		};
		// A applies a real change; B reverts it. The selected set has zero net delta against base.
		addCommit("export const v = 1;\n", "feat(editor): change to 1\n\nOrdon-Unit: wf-a");
		addCommit("export const v = 0;\n", "revert(editor): back to 0\n\nOrdon-Unit: wf-b");
		// An unrelated held-back unit keeps the department worktree open (no baseline realign/drop).
		writeFileSync(join(deptWt.path, "other.ts"), "export const other = 1;\n", "utf8");
		git(deptWt.path, ["add", "other.ts"]);
		git(deptWt.path, ["commit", "-m", "feat(other): unrelated\n\nOrdon-Unit: wf-c"]);

		const headBefore = git(dir, ["rev-parse", "HEAD"]);
		const res = await rt.linearMergeDepartmentWorktree(deptWt.taskId, {
			units: ["wf-a", "wf-b"],
			mode: "squash",
			keepWorktree: true,
		});
		expect(res.ok, res.message).toBe(true);
		expect(res.landedUnits).toEqual([]);
		expect(res.heldBackUnits).toEqual(["wf-c"]);
		expect(res.message).toContain("no net diff");
		// No commit was created on base.
		expect(git(dir, ["rev-parse", "HEAD"])).toBe(headBefore);
		expect(git(dir, ["rev-list", "--count", `${headBefore}..HEAD`])).toBe("0");

		// No landing receipts were persisted for units that never landed.
		const persisted = loadWorktreesDetailed(dir).records.find((r) => r.taskId === deptWt.taskId)!;
		expect(persisted.landings ?? []).toEqual([]);
		const report = inspectDepartmentDeliveryUnits({
			targetDir: dir,
			deptRecord: persisted,
			departmentName: "web",
		});
		expect(report.ok, report.error).toBe(true);
		expect(report.landedUnits).toEqual([]);
		expect(report.readyUnits.map((u) => u.unitId)).toEqual(["wf-a", "wf-b", "wf-c"]);
		for (const unit of report.readyUnits) {
			expect(unit.landed).toBe(false);
			expect(unit.evidence?.confidence).not.toBe("confirmed");
		}
		// Worktree inspection must not claim confirmed landed / safeToPrune from a phantom receipt.
		const delivery = inspectWorktreeDeliveryState(persisted);
		expect(delivery.validLandings).toEqual([]);
		expect(delivery.state).not.toBe("landed");

		// Re-selecting the exact same set is a stable no-op (idempotent: no new commits, no receipts).
		const repeat = await rt.linearMergeDepartmentWorktree(deptWt.taskId, {
			units: ["wf-a", "wf-b"],
			mode: "squash",
			keepWorktree: true,
		});
		expect(repeat.ok, repeat.message).toBe(true);
		expect(repeat.landedUnits).toEqual([]);
		expect(repeat.heldBackUnits).toEqual(["wf-c"]);
		expect(git(dir, ["rev-parse", "HEAD"])).toBe(headBefore);
		expect(git(dir, ["rev-list", "--count", `${headBefore}..HEAD`])).toBe("0");
		const persistedAgain = loadWorktreesDetailed(dir).records.find((r) => r.taskId === deptWt.taskId)!;
		expect(persistedAgain.landings ?? []).toEqual([]);
	});

	it("rejects selecting a unit whose content is already on base (branch a)", async () => {
		const { dir, rt, deptWt } = await setupDeptRepo("squash-net-zero-already-on-base");
		// Department unit changes editor.ts to v=1.
		writeFileSync(join(deptWt.path, "editor.ts"), "export const v = 1;\n", "utf8");
		git(deptWt.path, ["add", "editor.ts"]);
		git(deptWt.path, ["commit", "-m", "feat(editor): change to 1\n\nOrdon-Unit: wf-a"]);
		// Held-back unit keeps the department worktree open after inspection.
		writeFileSync(join(deptWt.path, "other.ts"), "export const other = 1;\n", "utf8");
		git(deptWt.path, ["add", "other.ts"]);
		git(deptWt.path, ["commit", "-m", "feat(other): unrelated\n\nOrdon-Unit: wf-c"]);
		// Base independently contains the identical content (already equivalent on base); include an extra file
		// so the base commit's raw diff differs from the department unit while path-scoped evidence still matches.
		writeFileSync(join(dir, "editor.ts"), "export const v = 1;\n", "utf8");
		writeFileSync(join(dir, "extra.ts"), "export const extra = 1;\n", "utf8");
		git(dir, ["add", "editor.ts", "extra.ts"]);
		git(dir, ["commit", "-m", "chore: content already on base"]);

		const headBefore = git(dir, ["rev-parse", "HEAD"]);
		const res = await rt.linearMergeDepartmentWorktree(deptWt.taskId, {
			units: ["wf-a"],
			mode: "squash",
			keepWorktree: true,
		});
		// Conservative evidence rule: identical content on base is already landed, so selection is refused.
		expect(res.ok).toBe(false);
		expect(res.message).toContain("already landed");
		expect(res.message).toContain("wf-a");
		expect(res.landedUnits).toEqual([]);
		expect(res.heldBackUnits).toEqual([]);
		// No commit was created on base.
		expect(git(dir, ["rev-parse", "HEAD"])).toBe(headBefore);
		expect(git(dir, ["rev-list", "--count", `${headBefore}..HEAD`])).toBe("0");
		// No landing receipt is written for the refused unit.
		const persisted = loadWorktreesDetailed(dir).records.find(
			(r) => r.taskId === deptWt.taskId,
		)!;
		expect(persisted.landings ?? []).toEqual([]);
		const report = inspectDepartmentDeliveryUnits({
			targetDir: dir,
			deptRecord: persisted,
			departmentName: "web",
		});
		expect(report.ok, report.error).toBe(true);
		expect(report.readyUnits.map((u) => u.unitId)).toEqual(["wf-c"]);
		expect(report.landedUnits.map((u) => u.unitId)).toEqual(["wf-a"]);
		expect(report.landedUnits[0]?.evidence?.confidence).toBe("inferred");
		expect(report.landedUnits[0]?.evidence?.confidence).not.toBe("confirmed");
		expect(deliveryEvidenceOf(report.landedUnits[0]!).verified).toBe(true);
		const delivery = inspectWorktreeDeliveryState(persisted);
		expect(delivery.validLandings).toEqual([]);
		expect(delivery.state).not.toBe("landed");
	});
});
