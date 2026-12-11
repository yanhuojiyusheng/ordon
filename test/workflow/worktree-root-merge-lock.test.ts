import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { freshRepo, spawnBusyLockProbe, waitForChildFile } from "./_worktree-fixture.ts";

it("root-merge lock: a concurrent root merge is refused with a friendly busy message and succeeds after the holder releases", async () => {
	const dir = freshRepo("wt-root-merge-lock");
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	let child: ChildProcess | undefined;
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-root-merge" });
		writeFileSync(join(record.path, "root-merge.txt"), "from task\n", "utf8");

		// The root git write mutex has one fixed cross-process key: every merge into the root main directory uses it.
		const rootGitLock = wt.worktreeGitLockFile(dir, wt.ROOT_WORKTREE_GIT_LOCK_ID, rt.paths.teamName);
		expect(rootGitLock.includes("worktree-git-__root__.sqlite"), `the root mutex must use a stable fixed key, actual ${rootGitLock}`).toBeTruthy();
		const signal = join(dir, "root-git-signal");
		const ack = join(dir, "root-git-ack");
		const holder = spawnBusyLockProbe(rootGitLock, signal, ack);
		child = holder.child;
		await waitForChildFile(signal, holder.child, { label: "root git write lock holder" });

		// While another process holds the root mutex, a second front-end must be refused at once and must not leave any scene behind.
		const busy = rt.mergeWorktree("t-root-merge");
		expect(!busy.ok && busy.message.includes("root main directory is busy") && busy.message.includes("retry later"), `a held root mutex must refuse the merge: ${busy.message}`).toBeTruthy();
		expect(!existsSync(join(dir, "root-merge.txt")), "after the refusal the root main directory must stay untouched").toBeTruthy();
		expect(rt.worktreeOf("t-root-merge") && existsSync(record.path), "after the refusal the source worktree and branch must be kept").toBeTruthy();

		writeFileSync(ack, "release");
		await holder.done;
		child = undefined;
		// Signal/ack files lived in the root directory: remove them so the dirty-target guard does not refuse the retry.
		for (const path of [signal, ack]) rmSync(path, { force: true });

		const merged = rt.mergeWorktree("t-root-merge");
		expect(merged.ok, `after the holder releases, the root merge should succeed: ${merged.message}`).toBeTruthy();
		expect(readFileSync(join(dir, "root-merge.txt"), "utf8").trim(), "the deliverable should reach the root main directory").toBe("from task");
		expect(!rt.worktreeOf("t-root-merge"), "a successful root merge should clean up the source worktree").toBeTruthy();
	} finally {
		if (child?.exitCode === null) child.kill();
		await rt.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});
