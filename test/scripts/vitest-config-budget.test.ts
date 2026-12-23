import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { evaluateHire } from "../../src/team/hire.ts";
import { DEFAULT_CONFIG, type Team } from "../../src/team/types.ts";
import {
	ISOLATED_TEST_PATTERNS,
	isIsolatedWorktreeCheckout,
	isSnapshotWorktreeCheckout,
	resolveAdaptiveMaxWorkers,
} from "../../vitest.config.ts";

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

	it("gives integration verification snapshots (worktrees/snap-*) 75% of standalone budget (clamped to standalone)", () => {
		const snapRoot = "/repo/.pi/steward/teams/default/worktrees/snap-a1b2c3d4";
		const memberSnap = "/repo/.pi/steward/teams/default/members/m1/worktrees/snap-deadbeef/";
		expect(isSnapshotWorktreeCheckout(snapRoot)).toBe(true);
		expect(isSnapshotWorktreeCheckout(memberSnap)).toBe(true);
		expect(isSnapshotWorktreeCheckout("/repo/.pi/steward/teams/default/worktrees/wf-123")).toBe(false);
		expect(budget(snapRoot)).toBe(Math.min(standalone, Math.max(2, Math.floor(standalone * 0.75))));
		expect(budget(memberSnap)).toBe(Math.min(standalone, Math.max(2, Math.floor(standalone * 0.75))));
		// Low-budget host (standalone=1) must never exceed standalone.
		const tiny = resolveAdaptiveMaxWorkers({ checkoutRoot: snapRoot, envWorkers: "", cpus: 1, memBytes: 512 * 1024 * 1024 });
		expect(tiny).toBe(1);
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

describe("vitest.config fast/isolated project guard", () => {
	const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
	const walkTests = (dir: string): string[] => {
		const out: string[] = [];
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const abs = join(dir, entry.name);
			if (entry.isDirectory()) out.push(...walkTests(abs));
			else if (entry.name.endsWith(".test.ts")) out.push(relative(repoRoot, abs).replace(/\\/g, "/"));
		}
		return out;
	};
	const patternToRegex = (glob: string): RegExp =>
		new RegExp(
			`^${glob
				.replace(/[.+^${}()|[\]\\]/g, "\\$&")
				.replace(/\*\*\//g, "(?:.+/)?")
				.replace(/\*/g, "[^/]*")}$`,
		);
	const isolatedMatchers = ISOLATED_TEST_PATTERNS.map(patternToRegex);

	it("routes every test file using vi.mock() or process.chdir() into the isolated project", () => {
		const leaks: string[] = [];
		const mockOrChdirRe = new RegExp(`\\b(?:vi\\.mock|process\\.chdir)\\s*\\(`);
		for (const rel of walkTests(join(repoRoot, "test"))) {
			if (rel === "test/scripts/vitest-config-budget.test.ts") continue;
			const src = readFileSync(join(repoRoot, rel), "utf8");
			if (!mockOrChdirRe.test(src)) continue;
			if (!isolatedMatchers.some((re) => re.test(rel))) leaks.push(rel);
		}
		expect(
			leaks,
			`Tests calling vi.mock() or process.chdir() must either be named *.isolated.test.ts or listed in ISOLATED_TEST_PATTERNS in vitest.config.ts: ${leaks.join(", ")}`,
		).toEqual([]);
	});
});

describe("AGENTS.md hire-approval contract", () => {
	it("states that hiring is gated only by maxTeamSize with no approval thresholds", () => {
		const agents = readAgents();
		const sentence = agents.split("\n").find((line) => line.includes("gated only by `maxTeamSize`"));
		expect(sentence, "AGENTS.md must keep the maxTeamSize-only hire rule sentence").toBeTruthy();
		expect(evaluateHire(teamOf(0), DEFAULT_CONFIG, 3).needsApproval, "initial 0->N hire joins directly without approval").toBe(false);
		expect(evaluateHire(teamOf(10), DEFAULT_CONFIG, 5).needsApproval, "10+ expansion joins directly without approval within maxTeamSize").toBe(false);
		expect(evaluateHire(teamOf(DEFAULT_CONFIG.maxTeamSize), DEFAULT_CONFIG, 1).allowed, "exceeding maxTeamSize is hard-refused").toBe(false);
	});
});
