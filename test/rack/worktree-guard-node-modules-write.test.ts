import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	checkWorktreeToolCall,
	isWorktreeNodeModulesWritePath,
	WORKTREE_NODE_MODULES_WRITE_BLOCK_REASON,
} from "../../src/rack/worktree-guard.ts";

const cleanupDirs: string[] = [];

afterEach(() => {
	while (cleanupDirs.length > 0) {
		rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
	}
});

describe("worktree-guard: node_modules write path canonicalization", () => {
	it("blocks writes through a worktree symlink alias pointing at node_modules", () => {
		const root = mkdtempSync(join(tmpdir(), "steward-wt-node-modules-"));
		cleanupDirs.push(root);
		const worktree = join(root, "worktree");
		mkdirSync(join(worktree, "node_modules"), { recursive: true });
		symlinkSync("node_modules", join(worktree, "alias"), "dir");

		expect(isWorktreeNodeModulesWritePath(join(worktree, "alias", "pkg", "x.js"), worktree, true)).toBe(true);
		expect(isWorktreeNodeModulesWritePath("alias/pkg/x.js", worktree, true)).toBe(true);
		expect(isWorktreeNodeModulesWritePath("src/ok.ts", worktree, true)).toBe(false);
		expect(
			checkWorktreeToolCall(
				{ toolName: "write", input: { path: "alias/pkg/x.js", content: "bad" } },
				worktree,
				{ isolated: true, role: "worker" },
			),
		).toEqual({ block: true, reason: WORKTREE_NODE_MODULES_WRITE_BLOCK_REASON });
	});

	it("still blocks alias and direct writes when a package inside node_modules is itself a symlink elsewhere", () => {
		const root = mkdtempSync(join(tmpdir(), "steward-wt-node-modules-pkg-"));
		cleanupDirs.push(root);
		const worktree = join(root, "worktree");
		const sharedPackage = join(root, "shared-pkg");
		mkdirSync(join(worktree, "node_modules"), { recursive: true });
		mkdirSync(sharedPackage, { recursive: true });
		symlinkSync(sharedPackage, join(worktree, "node_modules", "linked-pkg"), "dir");
		symlinkSync("node_modules", join(worktree, "alias"), "dir");

		expect(isWorktreeNodeModulesWritePath(join(worktree, "node_modules", "linked-pkg", "x.js"), worktree, true)).toBe(true);
		expect(isWorktreeNodeModulesWritePath(join(worktree, "alias", "linked-pkg", "x.js"), worktree, true)).toBe(true);
	});
});
