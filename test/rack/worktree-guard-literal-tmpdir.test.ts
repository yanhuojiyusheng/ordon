/**
 * Pi's `write`/`edit` never expand environment variables: `$TMPDIR/x` / `${TMPDIR}/x` are ordinary relative paths
 * (a literal `$TMPDIR` directory under the cwd). The guards used to early-return such spellings as external scratch,
 * which let a member write into `node_modules`, dodge `writeScope`, or escape a frozen worktree by planting a
 * `$TMPDIR` symlink inside the worktree.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	READONLY_TASK_WRITE_BLOCK_REASON,
	WORKTREE_NODE_MODULES_WRITE_BLOCK_REASON,
	WORKTREE_OUTSIDE_WRITE_BLOCK_REASON,
	checkWorktreeToolCall,
	formatDeliveredFrozenBlockReason,
} from "../../src/rack/worktree-guard.ts";

const cleanupDirs: string[] = [];

afterEach(() => {
	while (cleanupDirs.length > 0) rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
});

function createWorktreeFixture() {
	const root = mkdtempSync(join(tmpdir(), "steward-wt-tmpdir-"));
	cleanupDirs.push(root);
	const repo = join(root, "repo");
	mkdirSync(join(repo, "src"), { recursive: true });
	execFileSync("git", ["init", "-b", "master"], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "pipe" });
	writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n", "utf8");
	writeFileSync(join(repo, "README.md"), "base\n", "utf8");
	execFileSync("git", ["add", "."], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "pipe" });

	const wt = join(repo, ".pi", "steward", "teams", "default", "members", "w1", "worktrees", "t-own");
	mkdirSync(join(repo, ".pi", "steward", "teams", "default", "members", "w1", "worktrees"), {
		recursive: true,
	});
	execFileSync("git", ["worktree", "add", "-b", "steward/t-own", wt], { cwd: repo, stdio: "pipe" });
	return { root, repo, wt };
}

describe("worktree-guard: literal $TMPDIR spellings are plain worktree-relative paths", () => {
	it("blocks $TMPDIR/${TMPDIR} writes that leave writeScope or a read-only task ticket", () => {
		const { repo, wt } = createWorktreeFixture();
		const opts = { isolated: true, repoRoot: repo, role: "worker" };
		for (const rawPath of ["$TMPDIR/leak.ts", "${TMPDIR}/leak.ts", "$TMPDIR"]) {
			const scopeVerdict = checkWorktreeToolCall({ toolName: "write", input: { path: rawPath } }, wt, {
				...opts,
				writeScope: ["src/a.ts"],
			});
			expect(scopeVerdict?.reason, rawPath).toContain(rawPath);
			expect(
				checkWorktreeToolCall({ toolName: "write", input: { path: rawPath } }, wt, {
					...opts,
					readOnlyTask: true,
				})?.reason,
				rawPath,
			).toBe(READONLY_TASK_WRITE_BLOCK_REASON);
			expect(
				checkWorktreeToolCall({ toolName: "write", input: { path: rawPath } }, wt, {
					...opts,
					deliveredFrozen: true,
					taskWorktreeId: "t-own",
					worktreePath: wt,
				})?.reason,
				rawPath,
			).toBe(formatDeliveredFrozenBlockReason("t-own", wt));
		}
		// Scoped in-worktree writes through the same literal path keep working.
		expect(
			checkWorktreeToolCall({ toolName: "write", input: { path: "$TMPDIR/leak.ts" } }, wt, {
				...opts,
				writeScope: ["$TMPDIR/leak.ts"],
			}),
		).toBeUndefined();
	});

	it("blocks writes that plant a $TMPDIR symlink into node_modules or the main repo", () => {
		const { repo, wt } = createWorktreeFixture();
		const opts = { isolated: true, repoRoot: repo, role: "worker" };
		mkdirSync(join(wt, "node_modules"), { recursive: true });
		symlinkSync("node_modules", join(wt, "$TMPDIR"));
		expect(
			checkWorktreeToolCall({ toolName: "write", input: { path: "$TMPDIR/x.js" } }, wt, opts)?.reason,
		).toBe(WORKTREE_NODE_MODULES_WRITE_BLOCK_REASON);

		// A `$TMPDIR` link pointing at the main repo root is an out-of-bounds write.
		const escaped = createWorktreeFixture();
		symlinkSync(join(escaped.repo, "src"), join(escaped.wt, "$TMPDIR"));
		expect(
			checkWorktreeToolCall({ toolName: "write", input: { path: "$TMPDIR/new.ts" } }, escaped.wt, {
				isolated: true,
				repoRoot: escaped.repo,
				role: "worker",
			})?.reason,
		).toBe(WORKTREE_OUTSIDE_WRITE_BLOCK_REASON);
		// ${TMPDIR} spelling follows the same path rules.
		symlinkSync(join(escaped.repo, "src"), join(escaped.wt, "${TMPDIR}"));
		expect(
			checkWorktreeToolCall({ toolName: "write", input: { path: "${TMPDIR}/new.ts" } }, escaped.wt, {
				isolated: true,
				repoRoot: escaped.repo,
				role: "worker",
			})?.reason,
		).toBe(WORKTREE_OUTSIDE_WRITE_BLOCK_REASON);
	});

	it("keeps real /tmp scratch writes available for a frozen worktree", () => {
		const { repo, wt } = createWorktreeFixture();
		expect(
			checkWorktreeToolCall({ toolName: "write", input: { path: "/tmp/steward-scratch.txt" } }, wt, {
				isolated: true,
				repoRoot: repo,
				role: "worker",
				deliveredFrozen: true,
				taskWorktreeId: "t-own",
				worktreePath: wt,
			}),
		).toBeUndefined();
	});
});
