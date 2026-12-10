import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { freshRepo } from "./_worktree-fixture.ts";

/**
 * When the repo `.gitignore` ignores `.pi/` (as this repo does), running tests or writing tmp artifacts inside an isolated worktree leaves
 * `.pi/steward/**` behind. The merge must keep excluding the state dir from the commit as before, and must not let
 * `git add -A` fail with "The following paths are ignored by one of your .gitignore files: .pi" merely because
 * the ignored path was named explicitly, which would break the whole merge.
 */
it("worktree: with .gitignore ignoring .pi/ and steward state files inside the isolated dir, mergeWorktree still commits and excludes the state", async () => {
	const dir = freshRepo("wt-gitignore-pi");
	let runtime: StewardRuntime | undefined;
	try {
		writeFileSync(join(dir, ".gitignore"), ".pi/\nnode_modules/\n");
		// Even when .gitignore ignores it, a top-level state file may have been force-added into the tracked set in the past.
		mkdirSync(join(dir, ".pi", "steward"), { recursive: true });
		writeFileSync(join(dir, ".pi", "steward", "team.json"), '{"revision":1}\n');
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["add", "-f", ".pi/steward/team.json"], false);
		wt.git(dir, ["commit", "-m", "ignore .pi", "--no-verify"], false);

		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const record = wt.createWorktree({ root: dir, taskId: "t-ignored-state" });

		// Real deliverables mixed with state-dir changes (tracked modification / untracked file / nested same-name dir / symlink).
		writeFileSync(join(record.path, "README.md"), "edited in isolation\n");
		writeFileSync(join(record.path, ".pi", "steward", "team.json"), '{"revision":2}\n');
		mkdirSync(join(record.path, ".pi", "steward", "tmp"), { recursive: true });
		writeFileSync(join(record.path, ".pi", "steward", "tmp", "run.log"), "test artifact\n");
		mkdirSync(join(record.path, "pkg", ".pi", "steward"), { recursive: true });
		writeFileSync(join(record.path, "pkg", ".pi", "steward", "marker.json"), "{}\n");
		mkdirSync(join(record.path, ".pi", "other"), { recursive: true });
		writeFileSync(join(record.path, ".pi", "other", "keep.ts"), "export const keep = 1;\n");

		const receipt = runtime.mergeWorktree("t-ignored-state");
		expect(receipt.ok, `the merge should succeed (it must not fail because .pi/ is ignored): ${receipt.message}`).toBeTruthy();

		// Deliverables merge back into the main dir while state files neither enter the commit nor land in the main dir.
		expect(readFileSync(join(dir, "README.md"), "utf8"), "the tracked deliverable should merge back into the main directory").toBe("edited in isolation\n");
		expect(readFileSync(join(dir, ".pi", "steward", "team.json"), "utf8"), "state files must not be rewritten by the merge").toBe(
			'{"revision":1}\n',
		);
		expect(!existsSync(join(dir, "pkg", ".pi", "steward", "marker.json")), "a nested state directory must not merge back into the main directory").toBeTruthy();
		expect(!existsSync(join(dir, ".pi", "steward", "tmp", "run.log")), "tmp artifacts must not merge back into the main directory").toBeTruthy();

		// The commit contains only the real deliverables; since `.pi/` is ignored by .gitignore, `.pi/other` cannot enter the commit this time either.
		const files = wt.git(dir, ["show", "--name-only", "--format=", "HEAD"]).stdout.trim().split("\n").filter(Boolean);
		expect(files).toEqual(["README.md"]);
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: when the state directory is gitignored and the isolated dir only has state changes, the merge reports no ignored error and creates no commit", async () => {
	const dir = freshRepo("wt-gitignore-pi-only-state");
	let runtime: StewardRuntime | undefined;
	try {
		writeFileSync(join(dir, ".gitignore"), ".pi/\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-m", "ignore .pi", "--no-verify"], false);

		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const record = wt.createWorktree({ root: dir, taskId: "t-ignored-state-only" });
		mkdirSync(join(record.path, ".pi", "steward", "tmp"), { recursive: true });
		writeFileSync(join(record.path, ".pi", "steward", "tmp", "scratch.md"), "draft\n");

		const headBefore = wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim();
		const receipt = runtime.mergeWorktree("t-ignored-state-only");
		expect(receipt.ok, `the merge should succeed: ${receipt.message}`).toBeTruthy();
		expect(receipt.message.includes("The following paths are ignored"), "the receipt must not carry git's ignored error").toBeFalsy();
		expect(wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim(), "zero delivered changes must not move HEAD").toBe(headBefore);
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: when .pi/ is not ignored, non-state content such as `.pi/other` can still be committed after excluding the state directory", async () => {
	const dir = freshRepo("wt-state-exclude-pi-other");
	let runtime: StewardRuntime | undefined;
	try {
		writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-m", "ignore deps", "--no-verify"], false);

		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const record = wt.createWorktree({ root: dir, taskId: "t-state-exclude" });
		writeFileSync(join(record.path, "README.md"), "edited in isolation\n");
		mkdirSync(join(record.path, ".pi", "steward", "tmp"), { recursive: true });
		writeFileSync(join(record.path, ".pi", "steward", "tmp", "run.log"), "test artifact\n");
		mkdirSync(join(record.path, ".pi", "other"), { recursive: true });
		writeFileSync(join(record.path, ".pi", "other", "keep.ts"), "export const keep = 1;\n");

		const receipt = runtime.mergeWorktree("t-state-exclude");
		expect(receipt.ok, `the merge should succeed: ${receipt.message}`).toBeTruthy();
		const files = wt.git(dir, ["show", "--name-only", "--format=", "HEAD"]).stdout.trim().split("\n").filter(Boolean);
		expect(files.sort(), "the state directory is excluded while non-state content can still be committed").toEqual([".pi/other/keep.ts", "README.md"]);
		expect(!existsSync(join(dir, ".pi", "steward", "tmp", "run.log")), "tmp artifacts must not merge back into the main directory").toBeTruthy();
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
