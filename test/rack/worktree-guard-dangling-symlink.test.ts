/**
 * A symlink's target is resolved by the kernel relative to the link's own parent directory, and a *dangling* link
 * (target does not exist yet) still redirects a later `write`/`edit` to wherever it points. The guards must
 * canonicalize through dangling links and judge `ln -s` targets from the link's parent directory, otherwise a link
 * created inside a worktree can land writes in the main repository.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	READONLY_TASK_WRITE_BLOCK_REASON,
	WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON,
	WORKTREE_OUTSIDE_WRITE_BLOCK_REASON,
	checkWorktreeToolCall,
	isWorktreeOutOfBoundsWritePath,
} from "../../src/rack/worktree-guard.ts";

const cleanupDirs: string[] = [];

afterEach(() => {
	while (cleanupDirs.length > 0) rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
});

function createWorktreeFixture() {
	const root = mkdtempSync(join(tmpdir(), "steward-wt-dangling-"));
	cleanupDirs.push(root);
	const repo = join(root, "repo");
	mkdirSync(join(repo, "src"), { recursive: true });
	execFileSync("git", ["init", "-b", "master"], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: repo, stdio: "pipe" });
	writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n", "utf8");
	execFileSync("git", ["add", "."], { cwd: repo, stdio: "pipe" });
	execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "pipe" });

	const wt = join(repo, ".pi", "steward", "teams", "default", "members", "w1", "worktrees", "t-own");
	mkdirSync(join(repo, ".pi", "steward", "teams", "default", "members", "w1", "worktrees"), {
		recursive: true,
	});
	execFileSync("git", ["worktree", "add", "-b", "steward/t-own", wt], { cwd: repo, stdio: "pipe" });
	mkdirSync(join(wt, "src"), { recursive: true });
	return { root, repo, wt };
}

describe("worktree-guard: dangling symlink resolution", () => {
	it("blocks a write through a dangling symlink whose target lands in the main repo", () => {
		const { repo, wt } = createWorktreeFixture();
		const link = join(wt, "src", "link");
		// Relative target resolved from the link's parent (`<wt>/src`): eight levels up is the repo root.
		symlinkSync(`${"../".repeat(8)}src/newfile.ts`, link);
		expect(isWorktreeOutOfBoundsWritePath(link, wt, true, repo)).toBe(true);
		const verdict = checkWorktreeToolCall({ toolName: "write", input: { path: link } }, wt, {
			isolated: true,
			repoRoot: repo,
			role: "worker",
		});
		expect(verdict?.reason).toBe(WORKTREE_OUTSIDE_WRITE_BLOCK_REASON);
	});

	it("blocks writeScope and readOnly escapes that only appear after following a dangling link", () => {
		const { repo, wt } = createWorktreeFixture();
		// Dangling link that stays inside the worktree but leaves the writeScope file.
		const inWtLink = join(wt, "src", "in-wt-link.ts");
		symlinkSync("unscoped.ts", inWtLink);
		const scopeVerdict = checkWorktreeToolCall(
			{ toolName: "write", input: { path: inWtLink } },
			wt,
			{ isolated: true, repoRoot: repo, role: "worker", writeScope: ["src/a.ts"] },
		);
		expect(scopeVerdict?.reason).toContain("unscoped.ts");

		// Dangling link under the read-only task scratch directory pointing back at main-repo sources.
		const tmpDir = join(wt, ".pi", "steward", "tmp", "a", "b");
		mkdirSync(tmpDir, { recursive: true });
		const roLink = join(tmpDir, "link");
		symlinkSync(`${"../".repeat(12)}src/newfile.ts`, roLink);
		const roVerdict = checkWorktreeToolCall({ toolName: "write", input: { path: roLink } }, wt, {
			isolated: true,
			repoRoot: repo,
			role: "worker",
			readOnlyTask: true,
		});
		expect(roVerdict?.reason).toBe(READONLY_TASK_WRITE_BLOCK_REASON);
	});

	it("still allows writes through a symlink chain that resolves inside the worktree", () => {
		const { repo, wt } = createWorktreeFixture();
		const inner = join(wt, "src", "real.ts");
		writeFileSync(inner, "export const real = 1;\n", "utf8");
		const link = join(wt, "src", "alias.ts");
		symlinkSync("real.ts", link);
		expect(
			checkWorktreeToolCall({ toolName: "write", input: { path: link } }, wt, {
				isolated: true,
				repoRoot: repo,
				role: "worker",
			}),
		).toBeUndefined();
	});
});

describe("worktree-guard: ln -s targets resolve from the link's parent directory", () => {
	it("blocks a symbolic target that lands in the main repo only when resolved from the link directory", () => {
		const { repo, wt } = createWorktreeFixture();
		const opts = { isolated: true, repoRoot: repo, role: "worker" };
		// From the cwd this target escapes above the repo; from `src/` (the link's parent) it lands in `<repo>/src/newfile.ts`.
		const deepTarget = `${"../".repeat(9)}src/newfile.ts`;
		expect(
			checkWorktreeToolCall({ toolName: "bash", input: { command: `ln -s ${deepTarget} src/link2` } }, wt, opts)
				?.reason,
		).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
		expect(
			checkWorktreeToolCall({ toolName: "bash", input: { command: `ln -s -t src ${deepTarget}` } }, wt, opts)?.reason,
		).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
		expect(
			checkWorktreeToolCall(
				{ toolName: "bash", input: { command: `ln -s --target-directory=src ${deepTarget}` } },
				wt,
				opts,
			)?.reason,
		).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
	});

	it("allows a symbolic target that really stays inside the worktree and keeps blocking foreign targets", () => {
		const { repo, wt } = createWorktreeFixture();
		const opts = { isolated: true, repoRoot: repo, role: "worker" };
		// `../a.ts` from the link directory `<wt>/src` is `<wt>/a.ts`, inside the worktree (it is NOT `<repo>/a.ts`).
		expect(
			checkWorktreeToolCall({ toolName: "bash", input: { command: "ln -s ../a.ts src/ok-link" } }, wt, opts),
		).toBeUndefined();
		expect(
			checkWorktreeToolCall({ toolName: "bash", input: { command: "ln -s ../a.ts ." } }, wt, opts)?.reason,
		).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
		expect(
			checkWorktreeToolCall(
				{ toolName: "bash", input: { command: `ln -s ${join(repo, "src", "a.ts")} src/abs-link` } },
				wt,
				opts,
			)?.reason,
		).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
		// Hard links keep resolving their source from the cwd.
		expect(
			checkWorktreeToolCall(
				{ toolName: "bash", input: { command: `ln ${"../".repeat(8)}src/a.ts src/hard-link` } },
				wt,
				opts,
			)?.reason,
		).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
	});

	it("blocks symlink/.. chains that resolve into the main repo before dotdot collapse, plus ln -sr and existing-dir destinations", () => {
		const { repo, wt } = createWorktreeFixture();
		const opts = { isolated: true, repoRoot: repo, role: "worker" };

		// 1) Symlink + `..` traversal: `d1/.../d6/up -> ../../../../../..` (worktree root), then `esc -> up/../../../../../../../src/pwn.ts`.
		// Lexical `path.resolve` would collapse `up/..` inside `d1..d6` before following `up`, hiding the escape into `<repo>/src/pwn.ts`.
		const deepDir = join(wt, "d1", "d2", "d3", "d4", "d5", "d6");
		mkdirSync(deepDir, { recursive: true });
		symlinkSync("../../../../../..", join(deepDir, "up"));
		const escLink = join(deepDir, "esc");
		symlinkSync(`up/${"../".repeat(7)}src/pwn.ts`, escLink);
		expect(isWorktreeOutOfBoundsWritePath(escLink, wt, true, repo)).toBe(true);
		expect(
			checkWorktreeToolCall({ toolName: "write", input: { path: "d1/d2/d3/d4/d5/d6/esc" } }, wt, opts)?.reason,
		).toBe(WORKTREE_OUTSIDE_WRITE_BLOCK_REASON);

		// 2) `ln -sr` (`--relative`) resolves TARGET relative to cwd, not the deep link directory.
		expect(
			checkWorktreeToolCall(
				{ toolName: "bash", input: { command: `ln -sr ${"../".repeat(7)}src/pwn.ts d1/d2/d3/d4/d5/d6/link` } },
				wt,
				opts,
			)?.reason,
		).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);

		// 3) `ln -s TARGET EXISTING_DIR` and 3+ operands create links INSIDE the directory, not its dirname.
		const targetFromSrc = `${"../".repeat(8)}src/pwn.ts`;
		expect(
			checkWorktreeToolCall({ toolName: "bash", input: { command: `ln -s ${targetFromSrc} src` } }, wt, opts)?.reason,
		).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
		expect(
			checkWorktreeToolCall(
				{ toolName: "bash", input: { command: `ln -s ${targetFromSrc} ${targetFromSrc}2 src` } },
				wt,
				opts,
			)?.reason,
		).toBe(WORKTREE_CROSS_WORKTREE_BASH_BLOCK_REASON);
	});
});
