import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parseWorktreeDropArgs, parseWorktreePruneArgs } from "../../src/extension/commands.js";
import type { OrdonCommandDeps } from "../../src/extension/ordon.js";
import { runOrdonCommand } from "../../src/index.js";
import { createTeamDir, ordonPaths, writeActiveTeam } from "../../src/project/paths.js";
import { createWorktreeTool } from "../../src/tools/boss/worktree.js";
import { OrdonRuntime } from "../../src/workflow/runtime.js";
import { parseRawLogCommitDiffs } from "../../src/workflow/worktree/prune.js";
import {
	acquireWorktreeLock,
	createWorktree,
	git,
	isWorktreeBranch,
	pruneOrphanOrdonBranches,
	pruneTeamOrphanBranches,
	removeWorktree,
	worktreeBranch,
	worktreeBranchPrefix,
	worktreeLockFile,
} from "../../src/workflow/worktree.js";
import { hireApproved } from "../helpers/team-factory.js";
import { freshRepo } from "./_worktree-fixture.js";

const runCmd = (args: string, deps: unknown): Promise<void> =>
	runOrdonCommand(args, deps as OrdonCommandDeps);

it("orphan branch cleanup: by default reclaims branches that are true ancestors of the current and retired teams and marks squash branches; --include-squashed only clears verified non-empty squashes", () => {
	const dir = freshRepo("wt-orphan-branch-cleanup");
	try {
		createTeamDir(dir, "live");

		// 1) A real ancestor branch of the current team
		git(dir, ["branch", "ordon/t-merged", "HEAD"], false);

		// 2) A real ancestor branch plus a squash branch of a decommissioned team (no team dir)
		git(dir, ["branch", "ordon-team/gone/t-merged", "HEAD"], false);

		// 3) A real ancestor branch of another live team (its dir exists): untouched by default, scanned only with allTeams
		git(dir, ["branch", "ordon-team/live/t-merged", "HEAD"], false);

		// 4) Build an orphan branch with non-empty changes squash-merged into the trunk (ordon/t-squashed and ordon-team/gone/t-squashed)
		const wtSq = createWorktree({ root: dir, taskId: "t-sq-src", owner: "w1" });
		writeFileSync(join(wtSq.path, "squashed.txt"), "real feature change\n");
		git(wtSq.path, ["add", "squashed.txt"], false);
		git(wtSq.path, ["commit", "-m", "feat: squashed feature"], false);
		git(dir, ["branch", "ordon/t-squashed", wtSq.branch], false);
		git(dir, ["branch", "ordon-team/gone/t-squashed", wtSq.branch], false);
		git(dir, ["merge", "--squash", wtSq.branch], false);
		git(dir, ["commit", "-m", "squash feat"], false);
		git(dir, ["worktree", "remove", "--force", wtSq.path], false);
		git(dir, ["branch", "-D", wtSq.branch], false);

		// 5) Build an empty-commit branch whose tree is identical to the baseline: it must not be misjudged as squashed even with includeSquashed
		const wtEmpty = createWorktree({ root: dir, taskId: "t-empty-src", owner: "w1" });
		git(wtEmpty.path, ["commit", "--allow-empty", "-m", "empty commit"], false);
		git(dir, ["branch", "ordon/t-empty-commit", wtEmpty.branch], false);
		git(dir, ["worktree", "remove", "--force", wtEmpty.path], false);
		git(dir, ["branch", "-D", wtEmpty.branch], false);

		// 6) Build a genuinely unmerged branch
		const wtUnmerged = createWorktree({ root: dir, taskId: "t-unmerged-src", owner: "w1" });
		writeFileSync(join(wtUnmerged.path, "unmerged.txt"), "still pending\n");
		git(wtUnmerged.path, ["add", "unmerged.txt"], false);
		git(wtUnmerged.path, ["commit", "-m", "wip"], false);
		git(dir, ["branch", "ordon/t-unmerged", wtUnmerged.branch], false);
		git(dir, ["worktree", "remove", "--force", wtUnmerged.path], false);
		git(dir, ["branch", "-D", wtUnmerged.branch], false);

		// 7) A branch still checked out by a worktree: it must not be deleted even with allTeams + force
		const wtCheckedOut = createWorktree({ root: dir, taskId: "t-live-wt", owner: "w1" });

		// The default conservative mode (dryRun previews first)
		const preview = pruneOrphanOrdonBranches(dir, new Set(), "default", { dryRun: true });
		expect(preview.prunedMerged.sort()).toEqual(["ordon-team/gone/t-merged", "ordon/t-merged"]);
		expect(preview.prunedSquashed).toEqual([]);
		expect(git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/ordon/t-merged"]).ok).toBe(true);

		// Default conservative execution: delete real ancestor branches of the current and decommissioned teams; keep live teams, squashed, empty, unmerged and checked-out ones
		const conservative = pruneOrphanOrdonBranches(dir, new Set(), "default");
		expect(conservative.prunedMerged.sort()).toEqual(["ordon-team/gone/t-merged", "ordon/t-merged"]);
		expect(conservative.prunedSquashed).toEqual([]);
		expect(conservative.kept.find((item) => item.branch === "ordon/t-squashed")?.squashed).toBe(true);
		expect(conservative.kept.find((item) => item.branch === "ordon-team/gone/t-squashed")?.squashed).toBe(true);
		expect(conservative.kept.find((item) => item.branch === "ordon/t-empty-commit")?.squashed).toBe(false);
		expect(conservative.kept.find((item) => item.branch === "ordon/t-unmerged")?.squashed).toBe(false);
		expect(git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/ordon-team/live/t-merged"]).ok).toBe(true);
		expect(git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/ordon/t-squashed"]).ok).toBe(true);

		// With includeSquashed + allTeams: clear both squashed branches and the live team's real ancestor branch; empty / unmerged / checked-out ones stay
		const aggressive = pruneOrphanOrdonBranches(dir, new Set(), "default", {
			allTeams: true,
			includeSquashed: true,
		});
		expect(aggressive.prunedMerged).toEqual(["ordon-team/live/t-merged"]);
		expect(aggressive.prunedSquashed.sort()).toEqual(["ordon-team/gone/t-squashed", "ordon/t-squashed"]);
		expect(aggressive.kept.map((item) => item.branch).sort()).toEqual(["ordon/t-empty-commit", "ordon/t-unmerged"]);
		expect(git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${wtCheckedOut.branch}`]).ok).toBe(true);
		expect(git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/ordon/t-empty-commit"]).ok).toBe(true);
		expect(git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/ordon/t-unmerged"]).ok).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("orphan branch cleanup: squash detection is whitespace-exact and still finds squash commits followed by later commits", () => {
	const dir = freshRepo("wt-orphan-branch-squash-exact");
	try {
		// 1) Whitespace-only difference: branch content 'a b' vs HEAD content 'ab' must NOT be treated as squashed.
		const wtWs = createWorktree({ root: dir, taskId: "t-ws-src", owner: "w1" });
		writeFileSync(join(wtWs.path, "str.txt"), "a b\n");
		git(wtWs.path, ["add", "str.txt"], false);
		git(wtWs.path, ["commit", "-m", "ws branch"], false);
		git(dir, ["branch", "ordon/t-ws", wtWs.branch], false);
		git(dir, ["worktree", "remove", "--force", wtWs.path], false);
		git(dir, ["branch", "-D", wtWs.branch], false);
		writeFileSync(join(dir, "str.txt"), "ab\n");
		git(dir, ["add", "str.txt"], false);
		git(dir, ["commit", "-m", "different content"], false);

		// 2) Exact squash followed by a later commit that further edits the same file: still detectable.
		const wtSq = createWorktree({ root: dir, taskId: "t-exact-src", owner: "w1" });
		writeFileSync(join(wtSq.path, "exact.txt"), "exact\n");
		git(wtSq.path, ["add", "exact.txt"], false);
		git(wtSq.path, ["commit", "-m", "exact change"], false);
		git(dir, ["branch", "ordon/t-exact", wtSq.branch], false);
		git(dir, ["worktree", "remove", "--force", wtSq.path], false);
		git(dir, ["branch", "-D", wtSq.branch], false);
		git(dir, ["merge", "--squash", "ordon/t-exact"], false);
		git(dir, ["commit", "-m", "squash exact"], false);
		writeFileSync(join(dir, "exact.txt"), "exact\nlater\n");
		git(dir, ["add", "exact.txt"], false);
		git(dir, ["commit", "-m", "later follow-up"], false);

		const res = pruneOrphanOrdonBranches(dir, new Set(), "default", { allTeams: true, includeSquashed: true });
		expect(res.prunedSquashed).toEqual(["ordon/t-exact"]);
		expect(res.kept.find((item) => item.branch === "ordon/t-ws")?.squashed).toBe(false);
		expect(git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/ordon/t-ws"]).ok).toBe(true);
		expect(git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/ordon/t-exact"]).ok).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("orphan branch cleanup: squash detection handles paths with spaces, quotes, newlines and non-ASCII exactly", () => {
	const dir = freshRepo("wt-orphan-branch-squash-special-path");
	try {
		const specialRel = 'special dir/line\nbreak "quoted" 中文.txt';
		const wtSq = createWorktree({ root: dir, taskId: "t-special-src", owner: "w1" });
		mkdirSync(join(wtSq.path, "special dir"), { recursive: true });
		writeFileSync(join(wtSq.path, specialRel), "special\n");
		git(wtSq.path, ["add", "--", specialRel], false);
		git(wtSq.path, ["commit", "-m", "special path"], false);
		git(dir, ["branch", "ordon/t-special", wtSq.branch], false);
		git(dir, ["worktree", "remove", "--force", wtSq.path], false);
		git(dir, ["branch", "-D", wtSq.branch], false);
		git(dir, ["merge", "--squash", "ordon/t-special"], false);
		git(dir, ["commit", "-m", "squash special"], false);

		const res = pruneOrphanOrdonBranches(dir, new Set(), "default", { allTeams: true, includeSquashed: true });
		expect(res.prunedSquashed).toEqual(["ordon/t-special"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("parseRawLogCommitDiffs rejects truncated or malformed log output and preserves raw special paths", () => {
	const rawLine = ":100644 100644 aaaa bbbb M";
	const path = 'dir/line\nbreak "quoted" 中文.txt';
	const parsed = parseRawLogCommitDiffs(`COMMIT:abc\0\n${rawLine}\0${path}\0`);
	expect(parsed?.size).toBe(1);
	expect(parsed?.has(`${rawLine}\0${path}`)).toBe(true);
	expect(parseRawLogCommitDiffs("")).toEqual(new Set());
	// Truncated mid-entry or mid-list: discard everything so callers keep branches conservatively.
	expect(parseRawLogCommitDiffs(`COMMIT:abc\0\n${rawLine}\0`)).toBeUndefined();
	expect(parseRawLogCommitDiffs(`COMMIT:a\0\n${rawLine}\0p\0COMMIT:b\0\n${rawLine}\0`)).toBeUndefined();
	expect(parseRawLogCommitDiffs(`COMMIT:abc\0garbage\0path\0`)).toBeUndefined();
	// A path that looks like a commit marker must stay a path because parsing is stateful.
	expect(parseRawLogCommitDiffs(`COMMIT:abc\0\n${rawLine}\0COMMIT:fake\0`)).toEqual(new Set([`${rawLine}\0COMMIT:fake`]));
});

it("team branch encoding: legal team components stay readable while Git-illegal names (a..b / abc.lock / trailing dot) encode collision-free and create isolated worktrees", () => {
	const dir = freshRepo("wt-team-branch-encode");
	try {
		// Existing legal components stay unchanged so existing teams and their recorded branches keep working.
		expect(worktreeBranchPrefix("alpha"), "a plain named team keeps its readable prefix").toBe("ordon-team/alpha/");
		expect(worktreeBranchPrefix("Alpha-2.prod"), "uppercase and punctuation legal in a branch component stay readable").toBe("ordon-team/Alpha-2.prod/");
		expect(worktreeBranchPrefix("u-1234567890ab"), "a legal team name in the encoded shape must not be rewritten").toBe("ordon-team/u-1234567890ab/");

		const badTeams = ["a..b", "abc.lock", "abc."];
		const prefixes = badTeams.map((name) => worktreeBranchPrefix(name));
		expect(new Set(prefixes).size, `distinct illegal team names must not share an encoded prefix: ${prefixes.join(", ")}`).toBe(badTeams.length);
		expect(worktreeBranchPrefix("a..b") !== worktreeBranchPrefix("a-b"), "an encoded illegal name must not collide with a readable legal name").toBe(true);

		for (let i = 0; i < badTeams.length; i += 1) {
			const teamName = badTeams[i]!;
			const prefix = prefixes[i]!;
			expect(prefix.endsWith("/") && prefix.length > "ordon-team//".length, `an illegal team name must still produce a team prefix: ${prefix}`).toBe(true);
			const branch = worktreeBranch("t-1", teamName);
			expect(branch.startsWith(prefix), `the task branch should sit under the encoded team prefix: ${branch}`).toBe(true);
			expect(git(dir, ["check-ref-format", "--branch", branch]).ok, `the generated branch must be legal: ${branch}`).toBe(true);
			expect(isWorktreeBranch(branch, teamName), `the encoded prefix must be recognized for its own team: ${branch}`).toBe(true);
			expect(!isWorktreeBranch(branch, "alpha"), "an encoded branch must not be recognized as another team's branch").toBe(true);

			createTeamDir(dir, teamName);
			const rec = createWorktree({ root: dir, taskId: `t-enc-${i}`, teamName, owner: "w1" });
			expect(rec.branch === worktreeBranch(`t-enc-${i}`, teamName) && existsSync(rec.path), `isolated worktree creation must succeed for team ${teamName}: ${rec.branch}`).toBe(true);
			const removed = removeWorktree(rec, { force: true, teamName });
			expect(removed.ok, `encoded-team worktree cleanup must delete its branch: ${removed.reason}`).toBe(true);
			expect(!git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${rec.branch}`]).ok, "after removal the encoded temporary branch must be deleted").toBe(true);
		}

		// Git-illegal task-derived components also stay legal instead of failing `git worktree add`.
		const badTaskBranch = worktreeBranch("abc.lock", "alpha");
		expect(git(dir, ["check-ref-format", "--branch", badTaskBranch]).ok, `a Git-illegal task component must be encoded: ${badTaskBranch}`).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("orphan branch cleanup resolves encoded team prefixes: live encoded teams are protected and deleted encoded teams are reclaimed", () => {
	const dir = freshRepo("wt-encoded-team-cleanup");
	try {
		createTeamDir(dir, "a..b");
		createTeamDir(dir, "abc.lock");
		const liveDots = worktreeBranch("t-live-dots", "a..b");
		const liveLock = worktreeBranch("t-live-lock", "abc.lock");
		const goneEncoded = worktreeBranch("t-gone-encoded", "gone..team");
		git(dir, ["branch", liveDots, "HEAD"], false);
		git(dir, ["branch", liveLock, "HEAD"], false);
		git(dir, ["branch", goneEncoded, "HEAD"], false);

		const preview = pruneOrphanOrdonBranches(dir, new Set(), "default", { dryRun: true });
		expect(preview.prunedMerged, `deleted encoded team branches should be reclaimable without treating live encoded teams as deleted: ${JSON.stringify(preview)}`).toEqual([goneEncoded]);

		const conservative = pruneOrphanOrdonBranches(dir, new Set(), "default");
		expect(conservative.prunedMerged).toEqual([goneEncoded]);
		expect(git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${goneEncoded}`]).ok).toBe(false);
		expect(git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${liveDots}`]).ok, "a live encoded team's branch must be kept").toBe(true);
		expect(git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${liveLock}`]).ok, "a live encoded team's branch must be kept").toBe(true);

		const teamClean = pruneTeamOrphanBranches(dir, "a..b", { force: true });
		expect(teamClean.prunedMerged, `cleanup for an encoded team must match its encoded prefix: ${JSON.stringify(teamClean)}`).toEqual([liveDots]);
		expect(git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${liveDots}`]).ok).toBe(false);
		expect(git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${liveLock}`]).ok).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("when the Boss closes the last root task (finish_task) it safely cleans up invalid worktrees and merged branches and reminds about unmerged leftovers", async () => {
	const dir = freshRepo("wt-finish-root-autoprune");
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		// 1) An empty invalid worktree (safe to clean up automatically)
		const wtEmpty = createWorktree({ root: dir, taskId: "t-stale-empty", owner: "w1" });
		// 2) A valid worktree with unmerged commits (must be kept, with a reminder)
		const wtPending = createWorktree({ root: dir, taskId: "t-still-dirty", owner: "w1" });
		writeFileSync(join(wtPending.path, "keep.txt"), "must not be dropped\n");
		git(wtPending.path, ["add", "keep.txt"], false);
		git(wtPending.path, ["commit", "-m", "keep work"], false);
		// 3) One merged orphan branch (safe to clean up) and one unmerged orphan branch (must be kept, with a reminder)
		git(dir, ["branch", "ordon/t-orphan-done", "HEAD"], false);
		git(dir, ["branch", "ordon/t-orphan-wip", wtPending.branch], false);

		const created = await runtime.createTask("boss", "verify automatic cleanup on close", "boss");
		expect(created.taskId, JSON.stringify(created)).toBeTruthy();
		const finished = await runtime.finishTask("boss", created.taskId!, { summary: "all accepted" });
		expect(finished.ok, finished.message).toBe(true);
		expect(finished.message).toContain("Auto-cleaned 1 invalid worktree(s), 1 merged temporary branch(es)");
		expect(finished.message).toContain("Still not cleaned");
		expect(finished.message).toContain("t-still-dirty");
		expect(finished.message).toContain("1 orphan temporary branch(es)");

		expect(existsSync(wtEmpty.path)).toBe(false);
		expect(git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/ordon/t-orphan-done"]).ok).toBe(false);
		expect(existsSync(wtPending.path)).toBe(true);
		expect(git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/ordon/t-orphan-wip"]).ok).toBe(true);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("pruneWorktrees dryRun only previews and deletes no worktree, branch or fact record; Boss worktree tools and CLI args are forwarded correctly", async () => {
	const dir = freshRepo("wt-prune-dryrun-and-cli");
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		await hireApproved(runtime, [{ name: "w1", role: "worker" }]);
		const wtEmpty = createWorktree({ root: dir, taskId: "t-dry-empty", owner: "w1" });
		git(dir, ["branch", "ordon/t-dry-merged", "HEAD"], false);

		const tool = createWorktreeTool(() => runtime);
		const dryRes = await tool.execute(
			"call-prune-dry",
			{ action: "prune", dryRun: true, allTeams: true, includeSquashed: true },
			undefined,
			undefined,
			{ cwd: dir } as never,
		);
		const text = dryRes.content[0]?.type === "text" ? dryRes.content[0].text : "";
		expect(text).toContain("[dry run: nothing was deleted]");
		expect(text).toContain("t-dry-empty");
		expect(text).toContain("ordon/t-dry-merged");
		expect(existsSync(wtEmpty.path)).toBe(true);
		expect(git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/ordon/t-dry-merged"]).ok).toBe(true);

		expect(parseWorktreePruneArgs(["--all-teams", "--include-squashed", "--dry-run"])).toEqual({
			allTeams: true,
			includeSquashed: true,
			dryRun: true,
		});
		expect(parseWorktreePruneArgs(["--bogus"]).error).toContain("不认识的选项");

		const forwarded: Array<Record<string, unknown>> = [];
		const notes: Array<{ text: string; level?: string }> = [];
		await runCmd("worktree prune --all-teams --include-squashed --dry-run", {
			runtime: {
				members: () => [],
				lines: () => [],
				costReport: () => [],
				focus: undefined,
				focusOn: () => ({ ok: true, who: "boss" }),
				config: { bossDelivery: "auto", language: "zh" },
				paths: ordonPaths(dir),
				blockedByDraft: () => undefined,
				getTaskText: () => "there is no active execution plan right now.",
				setTask: () => {},
				hire: async () => ({ ok: true, message: "" }),
				fire: async () => ({ ok: true, message: "" }),
				worktreeList: () => [],
				inspectWorktree: () => ({ ok: false, message: "" }),
				mergeWorktree: () => ({ ok: false, message: "" }),
				discardWorktree: () => ({ ok: false, message: "" }),
				discardAllWorktrees: () => ({ ok: true, dropped: 0, failed: [], message: "" }),
				pruneWorktrees: (opts?: Record<string, unknown>) => {
					forwarded.push(opts ?? {});
					return { ok: true, prunedIds: [], prunedBranches: [], kept: [], failed: [], dryRun: true, message: "[演练未执行删除]" };
				},
			},
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: { cwd: dir, ui: { notify: (msg: string, level?: string) => notes.push({ text: msg, level }), confirm: async () => true } },
			resetAll: () => {},
			reviewPendingHire: async () => {},
		});
		expect(forwarded).toEqual([{ pruneOrphanBranches: true, allTeams: true, includeSquashed: true, dryRun: true }]);
		expect(notes.some((n) => n.text.includes("[演练未执行删除]"))).toBe(true);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("/ordon team clear and team delete cascade-clean a team's orphan branches (non-force keeps unmerged ones, --force clears all)", async () => {
	const dir = freshRepo("wt-team-clear-branches");
	try {
		const pathsAlpha = createTeamDir(dir, "alpha");
		mkdirSync(pathsAlpha.logs, { recursive: true });
		writeFileSync(join(pathsAlpha.root, "board.md"), "alpha board\n");

		// Built for alpha: 1 real ancestor branch, 1 squash branch, 1 unmerged branch
		git(dir, ["branch", "ordon-team/alpha/t-merged", "HEAD"], false);
		const wtSq = createWorktree({ root: dir, taskId: "t-alpha-sq", teamName: "alpha" });
		writeFileSync(join(wtSq.path, "alpha-sq.txt"), "alpha squash\n");
		git(wtSq.path, ["add", "alpha-sq.txt"], false);
		git(wtSq.path, ["commit", "-m", "alpha sq"], false);
		git(dir, ["branch", "ordon-team/alpha/t-squashed", wtSq.branch], false);
		git(dir, ["merge", "--squash", wtSq.branch], false);
		git(dir, ["commit", "-m", "squash alpha"], false);
		git(dir, ["worktree", "remove", "--force", wtSq.path], false);
		git(dir, ["branch", "-D", wtSq.branch], false);

		const wtWip = createWorktree({ root: dir, taskId: "t-alpha-wip", teamName: "alpha" });
		writeFileSync(join(wtWip.path, "alpha-wip.txt"), "alpha wip\n");
		git(wtWip.path, ["add", "alpha-wip.txt"], false);
		git(wtWip.path, ["commit", "-m", "alpha wip"], false);
		git(dir, ["branch", "ordon-team/alpha/t-wip", wtWip.branch], false);
		git(dir, ["worktree", "remove", "--force", wtWip.path], false);
		git(dir, ["branch", "-D", wtWip.branch], false);
		// Clear worktree-index to simulate orphan branches (the team itself has no leftover worktree)
		rmSync(join(pathsAlpha.root, "worktree-index"), { recursive: true, force: true });

		// 1) Without --force: clear merged + squashed and keep the unmerged one
		const safeRes = pruneTeamOrphanBranches(dir, "alpha", { force: false });
		expect(safeRes.prunedMerged).toEqual(["ordon-team/alpha/t-merged"]);
		expect(safeRes.prunedSquashed).toEqual(["ordon-team/alpha/t-squashed"]);
		expect(safeRes.kept.map((item) => item.branch)).toEqual(["ordon-team/alpha/t-wip"]);
		expect(git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/ordon-team/alpha/t-wip"]).ok).toBe(true);

		// 2) team delete alpha --force: cascade-force-delete the remaining unmerged branches through the command entry
		const notes: Array<{ text: string; level?: string }> = [];
		await runCmd("team delete alpha --force", {
			runtime: {
				members: () => [],
				lines: () => [],
				costReport: () => [],
				focus: undefined,
				focusOn: () => ({ ok: true, who: "boss" }),
				config: { bossDelivery: "auto", language: "zh" },
				paths: ordonPaths(dir, "default"),
				blockedByDraft: () => undefined,
				getTaskText: () => "",
				setTask: () => {},
				hire: async () => ({ ok: true, message: "" }),
				fire: async () => ({ ok: true, message: "" }),
				worktreeList: () => [],
				inspectWorktree: () => ({ ok: false, message: "" }),
				mergeWorktree: () => ({ ok: false, message: "" }),
				discardWorktree: () => ({ ok: false, message: "" }),
				discardAllWorktrees: () => ({ ok: true, dropped: 0, failed: [], message: "" }),
			},
			currentTeam: () => "default",
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: { cwd: dir, ui: { notify: (msg: string, level?: string) => notes.push({ text: msg, level }), confirm: async () => true } },
			resetAll: () => {},
			reviewPendingHire: async () => {},
		});
		expect(git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/ordon-team/alpha/t-wip"]).ok).toBe(false);
		expect(notes.some((n) => n.text.includes("已删除团队「alpha」") && n.text.includes("已清 1 条临时分支"))).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("/ordon team delete <current> --force stops running runtime and releases held worktree locks before dropping worktrees", async () => {
	const dir = freshRepo("wt-team-delete-current-busy");
	let releaseBusyLock: (() => void) | undefined;
	let rt: OrdonRuntime | undefined;
	try {
		const pathsLive = createTeamDir(dir, "live");
		writeActiveTeam(dir, "live");
		const wtBusy = createWorktree({ root: dir, taskId: "t-busy-1", teamName: "live" });
		writeFileSync(join(wtBusy.path, "wip.txt"), "in flight\n");
		// Simulate an in-flight member holding the shared worktree lock until stopAndWait() releases it.
		releaseBusyLock = acquireWorktreeLock(worktreeLockFile(dir, "t-busy-1", "live"), "shared");

		rt = new OrdonRuntime({
			cwd: dir,
			teamName: "live",
			deliverToBoss: () => {},
		});
		const events: string[] = [];
		const origStopAndWait = rt.stopAndWait.bind(rt);
		rt.stopAndWait = async () => {
			events.push("stop");
			releaseBusyLock?.();
			releaseBusyLock = undefined;
			await origStopAndWait();
		};
		const origDiscardAll = rt.discardAllWorktrees.bind(rt);
		rt.discardAllWorktrees = (opts) => {
			events.push("discard");
			return origDiscardAll(opts);
		};

		const notes: Array<{ text: string; level?: string }> = [];
		await runCmd("team delete live --force", {
			runtime: rt,
			currentTeam: () => "live",
			switchTeam: async () => {
				events.push("switch");
				await rt!.stopAndWait();
				writeActiveTeam(dir, "default");
				return { ok: true, message: "switched" };
			},
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: { cwd: dir, ui: { notify: (msg: string, level?: string) => notes.push({ text: msg, level }), confirm: async () => true } },
			resetAll: () => {},
			reviewPendingHire: async () => {},
		});

		expect(events.indexOf("switch")).toBe(0);
		expect(events.indexOf("stop")).toBeGreaterThan(-1);
		expect(events.indexOf("discard")).toBeGreaterThan(events.indexOf("stop"));
		expect(existsSync(wtBusy.path), `busy worktree should be removed after stop: ${JSON.stringify(notes)}`).toBe(false);
		expect(existsSync(pathsLive.root), `live team dir should be deleted: ${JSON.stringify(notes)}`).toBe(false);
		expect(git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${wtBusy.branch}`]).ok).toBe(false);
		expect(notes.some((n) => n.level === "error")).toBe(false);
		expect(parseWorktreeDropArgs(["-f", "t-1"])).toEqual({ taskId: "t-1", all: false, force: true });
	} finally {
		releaseBusyLock?.();
		rt?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("pruneOrphanOrdonBranches fails closed and keeps other teams' branches when a teams directory is unreadable", () => {
	const dir = freshRepo("wt-prune-unreadable-teams");
	try {
		createTeamDir(dir, "beta");
		// Place a regular file at legacy `.ordon/teams` so `listTeamNames()` throws ENOTDIR reliably across environments.
		mkdirSync(join(dir, ".ordon"), { recursive: true });
		writeFileSync(join(dir, ".ordon", "teams"), "not-a-directory\n");

		git(dir, ["branch", "ordon/t-default-merged", "HEAD"], false);
		git(dir, ["branch", "ordon-team/beta/t-beta-merged", "HEAD"], false);
		git(dir, ["branch", "ordon-team/ghost/t-ghost-merged", "HEAD"], false);

		const res = pruneOrphanOrdonBranches(dir, new Set(), "default", { includeDeletedTeams: true });
		// Current team's own merged orphan branch is still pruned, while other teams' branches are conservatively kept!
		expect(res.prunedMerged).toEqual(["ordon/t-default-merged"]);
		expect(git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/ordon/t-default-merged"]).ok).toBe(false);
		expect(git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/ordon-team/beta/t-beta-merged"]).ok).toBe(true);
		expect(git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/ordon-team/ghost/t-ghost-merged"]).ok).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
