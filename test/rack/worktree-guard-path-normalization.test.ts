/**
 * Pi's `write`/`edit` tools resolve their `path` argument through `resolveToCwd`, which strips a leading `@`
 * (`@/abs/path` becomes `/abs/path`), expands a leading `~` to the home directory and decodes `file://` URLs.
 * The worktree guards must judge exactly that resolved target: reading `@/mainrepo/README.md` as a harmless
 * worktree-relative name while Pi writes the main repo file is a cross-worktree escape.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	READONLY_TASK_WRITE_BLOCK_REASON,
	WORKTREE_OUTSIDE_WRITE_BLOCK_REASON,
	checkWorktreeToolCall,
	formatDeliveredFrozenBlockReason,
	isWorktreeOutOfBoundsWritePath,
} from "../../src/rack/worktree-guard.ts";

const cleanupDirs: string[] = [];

afterEach(() => {
	while (cleanupDirs.length > 0) rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
});

function createWorktreeFixture() {
	const root = mkdtempSync(join(tmpdir(), "steward-wt-pathnorm-"));
	cleanupDirs.push(root);
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });
	execFileSync("git", ["init", "-b", "master"], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "pipe" });
	writeFileSync(join(repo, "README.md"), "base\n", "utf8");
	writeFileSync(join(repo, "a.ts"), "export const a = 1;\n", "utf8");
	execFileSync("git", ["add", "."], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "pipe" });

	const ownWt = join(repo, ".pi", "steward", "teams", "default", "members", "w1", "worktrees", "t-own");
	mkdirSync(join(repo, ".pi", "steward", "teams", "default", "members", "w1", "worktrees"), {
		recursive: true,
	});
	execFileSync("git", ["worktree", "add", "-b", "steward/t-own", ownWt], { cwd: repo, stdio: "pipe" });
	return { root, repo, ownWt };
}

describe("worktree-guard: @ and ~ path normalization matches Pi resolveToCwd", () => {
	it("blocks an @-prefixed absolute path that escapes the isolated worktree into the main repo", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const opts = { isolated: true, repoRoot: repo, role: "worker" };
		for (const rawPath of [
			`@${join(repo, "README.md")}`,
			`@${join(repo, "a.ts")}`,
			`@${repo}/.pi/steward/teams/default/members/w1/worktrees/t-own/../t-own/../../../../../../README.md`,
		]) {
			const verdict = checkWorktreeToolCall({ toolName: "write", input: { path: rawPath } }, ownWt, opts);
			expect(verdict?.reason, rawPath).toBe(WORKTREE_OUTSIDE_WRITE_BLOCK_REASON);
			expect(isWorktreeOutOfBoundsWritePath(rawPath, ownWt, true, repo)).toBe(true);
		}
		// The edit tool reads the same `path` field and must be blocked too.
		expect(
			checkWorktreeToolCall({ toolName: "edit", input: { path: `@${join(repo, "README.md")}` } }, ownWt, opts)
				?.reason,
		).toBe(WORKTREE_OUTSIDE_WRITE_BLOCK_REASON);
	});

	it("resolves @-prefixed relative paths against the worktree: in-scope allowed, unscoped blocked", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const opts = { isolated: true, repoRoot: repo, role: "worker", writeScope: ["a.ts"] };
		expect(checkWorktreeToolCall({ toolName: "write", input: { path: "@a.ts" } }, ownWt, opts)).toBeUndefined();
		const unscoped = checkWorktreeToolCall({ toolName: "write", input: { path: "@README.md" } }, ownWt, opts);
		expect(unscoped?.reason).toContain("README.md");
	});

	it("spells @-relative escapes that climb out of the worktree into the main repo as out-of-bounds", () => {
		const { repo, ownWt } = createWorktreeFixture();
		// `@../../../../../README.md` from the worktree resolves into the main repo once `@` is stripped.
		const rawPath = `@${Array(6).fill("..").join("/")}/README.md`;
		const opts = { isolated: true, repoRoot: repo, role: "worker" };
		expect(checkWorktreeToolCall({ toolName: "write", input: { path: rawPath } }, ownWt, opts)?.reason).toBe(
			WORKTREE_OUTSIDE_WRITE_BLOCK_REASON,
		);
	});

	it("expands a leading ~ to the home directory for every guard", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const previousHome = process.env.HOME;
		// A home directory inside the repo makes `~/README.md` a main-repo write that must be refused.
		process.env.HOME = repo;
		try {
			const opts = { isolated: true, repoRoot: repo, role: "worker" };
			expect(checkWorktreeToolCall({ toolName: "write", input: { path: "~/README.md" } }, ownWt, opts)?.reason).toBe(
				WORKTREE_OUTSIDE_WRITE_BLOCK_REASON,
			);
			expect(
				checkWorktreeToolCall({ toolName: "write", input: { path: "~/../repo/README.md" } }, ownWt, opts)?.reason,
			).toBe(WORKTREE_OUTSIDE_WRITE_BLOCK_REASON);
			// A ~-relative path staying inside the worktree keeps working and follows the scope/frozen guards.
			process.env.HOME = ownWt;
			expect(checkWorktreeToolCall({ toolName: "write", input: { path: "~/a.ts" } }, ownWt, opts)).toBeUndefined();
			expect(
				checkWorktreeToolCall({ toolName: "write", input: { path: "~/a.ts" } }, ownWt, {
					...opts,
					writeScope: ["README.md"],
				})?.reason,
			).toContain("a.ts");
			expect(
				checkWorktreeToolCall({ toolName: "write", input: { path: "~/a.ts" } }, ownWt, {
					...opts,
					readOnlyTask: true,
				})?.reason,
			).toBe(READONLY_TASK_WRITE_BLOCK_REASON);
			expect(
				checkWorktreeToolCall({ toolName: "write", input: { path: "~/a.ts" } }, ownWt, {
					...opts,
					deliveredFrozen: true,
					taskWorktreeId: "t-own",
					worktreePath: ownWt,
				})?.reason,
			).toBe(formatDeliveredFrozenBlockReason("t-own", ownWt));
		} finally {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
		}
	});

	it("still treats the frozen-deliverable scratch directory exception consistently after normalization", () => {
		const { repo, ownWt } = createWorktreeFixture();
		const opts = {
			isolated: true,
			repoRoot: repo,
			role: "worker",
			deliveredFrozen: true,
			taskWorktreeId: "t-own",
			worktreePath: ownWt,
		};
		expect(checkWorktreeToolCall({ toolName: "write", input: { path: "/tmp/scratch.txt" } }, ownWt, opts)).toBeUndefined();
		expect(
			checkWorktreeToolCall({ toolName: "write", input: { path: `@${join(ownWt, "a.ts")}` } }, ownWt, opts)?.reason,
		).toBe(formatDeliveredFrozenBlockReason("t-own", ownWt));
	});
});
