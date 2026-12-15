import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { acquireProjectLock, WORKTREE_LOCK_REGISTRY_FILE } from "../../src/project/lock.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { freshProject } from "../helpers/fixture.ts";

it("pruneStaleWorktreeLocks: skips the resident worktree-locks.sqlite registry instead of self-locking it, while still pruning stale task locks", () => {
	const { dir } = freshProject("wt-prune-registry");
	const paths = stewardPaths(realpathSync(dir));
	mkdirSync(paths.locks, { recursive: true });
	const registry = join(paths.locks, WORKTREE_LOCK_REGISTRY_FILE);
	writeFileSync(registry, "");

	// Hold the registry from another connection: skipping the resident file returns at once, while treating it as a
	// candidate would try to acquire the registry through itself and wait out the 1s registry timeout.
	const release = acquireProjectLock(registry, "exclusive");
	try {
		const started = Date.now();
		const removed = wt.pruneStaleWorktreeLocks(dir);
		const elapsed = Date.now() - started;
		expect(removed).toEqual([]);
		expect(elapsed, `resident registry must not be locked by prune (took ${elapsed}ms)`).toBeLessThan(500);
		expect(existsSync(registry), "the resident registry must stay on disk").toBe(true);
	} finally {
		release();
	}

	const stale = join(paths.locks, "worktree-t-stale.sqlite");
	writeFileSync(stale, "");
	const beforeIno = statSync(registry).ino;
	const removed = wt.pruneStaleWorktreeLocks(dir);
	expect(removed.includes("worktree-t-stale.sqlite"), `stale per-task locks should still be pruned: ${JSON.stringify(removed)}`).toBe(true);
	expect(!existsSync(stale), "the stale per-task lock should be removed").toBe(true);
	expect(existsSync(registry) && statSync(registry).ino === beforeIno, "the resident registry must be neither deleted nor recreated").toBe(true);
});
