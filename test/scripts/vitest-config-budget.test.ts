import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { evaluateHire } from "../../src/team/hire.ts";
import { DEFAULT_CONFIG, type Team } from "../../src/team/types.ts";
import { isIsolatedWorktreeCheckout, resolveAdaptiveMaxWorkers } from "../../vitest.config.ts";

// Regression for the fork-budget path detection. The detector used to know only `/.../steward/worktrees/` and
// `/.../steward/teams/<team>/worktrees/`, so a checkout under `members/<dir>/worktrees/<taskId>` (every member task
// worktree) or `departments/<deptId>/worktree` (department main branch) was judged "standalone" and got the full
// standalone cap (12 on a 16-core host) while sibling worktrees ran `pnpm check` in parallel.
const cpus = 16;
const memBytes = 31 * 768 * 1024 * 1024; // 31 GiB → memWorkers 31, so the core cap (12) is the binding one
const standalone = 12;
const isolated = Math.max(1, Math.min(4, Math.floor(standalone / 4)));

// `envWorkers: ""` = no explicit `PI_UNIT_WORKERS` override, so the run stays independent of the ambient environment.
const budget = (checkoutRoot: string, envWorkers = "") =>
	resolveAdaptiveMaxWorkers({ checkoutRoot, envWorkers, cpus, memBytes });

describe("vitest.config adaptive fork budget", () => {
	it("recognizes member task worktrees and quarters the budget", () => {
		const path = "/repo/.pi/steward/teams/default/members/worker-a/worktrees/t-20261213091100-7e4735738f26/";
		expect(isIsolatedWorktreeCheckout(path), "member task worktree must count as isolated").toBe(true);
		expect(budget(path)).toBe(isolated);
	});

	it("recognizes department main-branch worktrees (no trailing separator)", () => {
		const path = "/repo/.pi/steward/teams/default/departments/dept-a/worktree";
		expect(isIsolatedWorktreeCheckout(path), "department worktree must count as isolated").toBe(true);
		expect(budget(path)).toBe(isolated);
	});

	it("keeps recognizing team-level and legacy state-root worktrees", () => {
		for (const path of [
			"/repo/.pi/steward/teams/default/worktrees/t-1/",
			"/repo/.pi/steward/worktrees/t-1/",
		]) {
			expect(isIsolatedWorktreeCheckout(path), `${path} must stay isolated`).toBe(true);
			expect(budget(path)).toBe(isolated);
		}
	});

	it("recognizes the real checkout root, whichever layout it runs in", () => {
		const here = "/repo/.pi/steward/teams/default/members/x/worktrees/t-1";
		expect(budget(`${here}/`)).toBe(budget(here));
	});

	it("leaves the main repo and plain state dirs on the standalone budget", () => {
		for (const path of [
			"/repo",
			"/repo/subdir/",
			"/repo/.pi/steward/teams/default/",
			"/repo/.pi/steward/teams/default/departments/dept-a/",
			"/repo/.pi/steward/teams/default/members/x/worktree-index/",
		]) {
			expect(isIsolatedWorktreeCheckout(path), `${path} must not count as a worktree`).toBe(false);
			expect(budget(path)).toBe(standalone);
		}
	});

	it("honours PI_UNIT_WORKERS inside a worktree and normalizes Windows separators", () => {
		const windows = "C:\\repo\\.pi\\steward\\teams\\default\\members\\x\\worktrees\\t-1";
		expect(isIsolatedWorktreeCheckout(windows), "backslash paths must be recognized too").toBe(true);
		expect(budget(windows, "5"), "an explicit PI_UNIT_WORKERS always wins").toBe(5);
	});

	it("never rounds the isolated low-budget quarter up above the standalone budget", () => {
		const path = "/repo/.pi/steward/teams/default/members/worker-a/worktrees/t-low-budget";
		// Low-RAM/low-core hosts: standaloneBudget 1, 2, 3, 4. The old `|| 2` fallback turned floor(1/4)=0
		// into 2 workers (exceeding standalone=1) and gave standalone 2–3 no reduction at all.
		for (const [lowCpus, lowMemBytes] of [
			[1, 512 * 1024 * 1024],
			[2, 2 * 768 * 1024 * 1024],
			[4, 4 * 768 * 1024 * 1024],
			[6, 6 * 768 * 1024 * 1024],
		] as const) {
			const low = (checkoutRoot: string) =>
				resolveAdaptiveMaxWorkers({ checkoutRoot, envWorkers: "", cpus: lowCpus, memBytes: lowMemBytes });
			const standaloneLow = low("/repo");
			const isolatedLow = low(path);
			expect(isolatedLow, `isolated (${isolatedLow}) must stay within standalone (${standaloneLow})`).toBeLessThanOrEqual(
				standaloneLow,
			);
			expect(isolatedLow, "isolated worktrees keep a quarter budget floored at 1").toBe(
				Math.max(1, Math.min(4, Math.floor(standaloneLow / 4))),
			);
		}
	});
});

// The doc contract used to promise the wrong rule: "past 30% of its current size ... once the team has 10+ members"
// contradicts hire.ts, which (a) judges the head count after the batch (`next < hireApprovalMinSize` joins directly,
// so 9→10 with one hire needs no approval) and (b) needs approval at `batch >= ceil(current×growthApprovalThreshold)`
// (reaching the line, not passing it: 3 hires at 10 members need approval, 2 do not).
const readAgents = () => readFileSync(join(fileURLToPath(new URL("../..", import.meta.url)), "AGENTS.md"), "utf8");

const teamOf = (n: number): Team => {
	const members: Team["members"] = {};
	for (let i = 0; i < n; i++) {
		members[`m${i}`] = { name: `m${i}`, codename: `m${i}`, role: "worker", department: "d", hiredAt: "", sessionFile: "", generation: 1 };
	}
	return { version: 1, createdAt: "", root: "/tmp", departments: [], members };
};

describe("AGENTS.md hire-approval contract", () => {
	it("states the round-up threshold as reaching it, at the post-batch head count", () => {
		const agents = readAgents();
		const sentence = agents.split("\n").find((line) => line.includes("approval-gated by threshold"));
		expect(sentence, "AGENTS.md must keep the hire-approval rule sentence").toBeTruthy();
		expect(/past \d+% of its current size/i.test(sentence ?? ""), "the rule is reaching the threshold, not passing it").toBe(false);
		// Each claim the sentence makes must hold against the real implementation.
		const example = /at (\d+) members a batch of (\d+) needs approval and a batch of (\d+) joins directly/.exec(sentence ?? "");
		expect(example, "AGENTS.md must keep the 10-member example the rule is judged by").not.toBeNull();
		const [, current = "0", approved = "0", direct = "0"] = example ?? [];
		expect(evaluateHire(teamOf(Number(current)), DEFAULT_CONFIG, Number(approved)).needsApproval, "the documented approving batch must really need approval").toBe(true);
		expect(evaluateHire(teamOf(Number(current)), DEFAULT_CONFIG, Number(direct)).needsApproval, "the documented direct batch must really join directly").toBe(false);
		expect(evaluateHire(teamOf(9), DEFAULT_CONFIG, 1).needsApproval, "a batch that only brings the roster to the minimum size still follows the growth line").toBe(false);
	});
});
