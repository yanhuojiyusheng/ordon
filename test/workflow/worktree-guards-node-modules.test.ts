import { expect, it } from "vitest";
import { bossBashGuard } from "../../src/extension/ordon.ts";
import * as __load1 from "../../src/rack/worktree-guard.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { freshRepo, } from "./_worktree-fixture.ts";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync, } from "node:fs";
import { join } from "node:path";


import * as __load0 from "../../src/project/paths.ts";
import { ordonPaths } from "../../src/project/paths.ts";

import * as runtimeModule from "../../src/workflow/runtime.ts";

it("worktree: named-team branch ownership detection (cleanup deletes the branch, and the fallback disk scan does not record an empty string)", async () => {
	const { createTeamDir } = __load0;
	const dir = freshRepo("wt-named-team");
	createTeamDir(dir, "alpha");
	const state = join(dir, ".pi/ordon/teams/alpha");
	try {
		// 1) Normal cleanup: the named team's temp branch must be deleted along with the dir, otherwise rebuilding the same taskId hits `branch already exists`.
		const first = wt.createWorktree({ root: dir, taskId: "t-named", teamName: "alpha" });
			expect(first.branch, `named-team branch name mismatch: ${first.branch}`).toBe("ordon-team/alpha/t-named");
		const cleaned = wt.removeWorktree(first, { force: true, teamName: "alpha" });
			expect(cleaned.ok, `a named-team worktree should be cleanable: ${cleaned.reason}`).toBeTruthy();
			expect(!wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${first.branch}`]).ok, "after cleanup the named-team temporary branch must be deleted (leftovers make the same taskId hit branch already exists)").toBeTruthy();
		const rebuilt = wt.createWorktree({ root: dir, taskId: "t-named", teamName: "alpha" });
			expect(rebuilt.branch === first.branch && existsSync(rebuilt.path), `the same taskId should be rebuildable: ${rebuilt.branch}`).toBeTruthy();
		wt.removeWorktree(rebuilt, { force: true, teamName: "alpha" });

		// 2) Disk-sweep fallback: after the index is lost and the dir leaves git's registry (renamed), the named-team branch should still be recognised instead of coming back empty.
		const scanned = wt.createWorktree({ root: dir, taskId: "t-named-scan", teamName: "alpha" });
		const expectedBranch = scanned.branch;
		rmSync(join(state, "worktree-index", "t-named-scan.json"), { force: true });
		const movedPath = join(state, "worktrees", "t-named-orphan");
		renameSync(scanned.path, movedPath);
		const listed = wt.loadWorktrees(dir, "alpha");
		const orphan = listed.find((record) => record.taskId === "t-named-orphan");
			expect(orphan, `the fallback disk scan should record the renamed directory: ${JSON.stringify(listed)}`).toBeTruthy();
		if (!orphan) throw new Error(`the fallback disk scan did not record the renamed directory: ${JSON.stringify(listed)}`);
		expect(orphan.branch, `the fallback disk scan should recognize named-team branches (the old implementation only knew ordon/ and recorded an empty string): ${JSON.stringify(orphan)}`).toBe(expectedBranch);
		// Wrap-up: the old registration from the rename that never happened is now a stale entry, so prune it and then delete the branch (the real drop path was already verified above).
		wt.git(dir, ["worktree", "prune"]);
		rmSync(movedPath, { recursive: true, force: true });
		wt.git(dir, ["branch", "-D", expectedBranch], false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: branch ownership defaults to the default team, and cleanup never touches other teams", async () => {
	const { createTeamDir } = __load0;
	const { isWorktreeBranch } = wt;
	// 1) Default semantics: without teamName only the default-team prefix counts, never every named-team branch as our own temp branch.
	expect(isWorktreeBranch("ordon/t-x"), "by default a default-team temporary branch should be recognized").toBeTruthy();
	expect(!isWorktreeBranch("ordon-team/alpha/t-x"), "by default (no team context) a named-team branch must not be treated as its own temporary branch").toBeTruthy();
	expect(isWorktreeBranch("ordon-team/alpha/t-x", "alpha"), "an explicit alpha should recognize alpha branches").toBeTruthy();
	expect(!isWorktreeBranch("ordon-team/beta/t-x", "alpha"), "an explicit alpha must not recognize across teams").toBeTruthy();
	expect(!isWorktreeBranch("ordon/t-x", "alpha"), "an explicit alpha must not recognize default-team branches").toBeTruthy();
	expect(!isWorktreeBranch("user-feature"), "an ordinary user branch never counts as a temporary branch").toBeTruthy();

	const dir = freshRepo("wt-cross-team");
	createTeamDir(dir, "alpha");
	createTeamDir(dir, "beta");
	try {
		const alpha = wt.createWorktree({ root: dir, taskId: "t-shared", teamName: "alpha" });
		const beta = wt.createWorktree({ root: dir, taskId: "t-shared", teamName: "beta" });
		const hasBranch = (branch: string) => wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok;

		// 2) Cleanup with an explicit teamName deletes only this team's branch; a same-named checkout/branch of another team stays as it is.
		const cleanedAlpha = wt.removeWorktree(alpha, { force: true, teamName: "alpha" });
			expect(cleanedAlpha.ok, `an explicit alpha cleanup should succeed: ${cleanedAlpha.reason}`).toBeTruthy();
			expect(!hasBranch(alpha.branch), "an explicit alpha cleanup should delete alpha's branch").toBeTruthy();
			expect(existsSync(beta.path) && hasBranch(beta.branch), "an explicit alpha cleanup must never touch beta's directory or branch").toBeTruthy();

		// 3) Cleanup without teamName: dirs are still deleted, but under default-team semantics named-team branches must not be deleted.
		const cleanedBeta = wt.removeWorktree(beta, { force: true });
			expect(cleanedBeta.ok, `a cleanup without teamName should succeed: ${cleanedBeta.reason}`).toBeTruthy();
			expect(!existsSync(beta.path), "a cleanup without teamName should still remove the checkout directory").toBeTruthy();
			expect(hasBranch(beta.branch), "without teamName (default-team semantics) a named-team branch must never be deleted; with no ownership information it does not guess").toBeTruthy();
		wt.git(dir, ["branch", "-D", beta.branch], false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree guard: write/edit may not write node_modules, and ordinary legitimate commands are not false-flagged", async () => {
	const { checkWorktreeToolCall } = __load1;
	const wtCwd = "/repo/.pi/ordon/worktrees/t-guard-1";
	for (const toolName of ["write", "edit"]) {
			expect(checkWorktreeToolCall({ toolName, input: { path: "node_modules/pkg/index.js" } }, wtCwd, { isolated: true })?.block, `${toolName} writing node_modules via a relative path should be blocked`).toBe(true);
			expect(checkWorktreeToolCall({ toolName, input: { path: `${wtCwd}/node_modules/@scope/a/index.js` } }, wtCwd, { isolated: true })?.block, `${toolName} writing worktree node_modules via an absolute path should be blocked`).toBe(true);
			expect(checkWorktreeToolCall({ toolName, input: { path: `${wtCwd}/node_modules/pkg/a.js` } }, "/repo", { isolated: false })?.block, `${toolName} writing another directory's worktree node_modules from the main repo should be blocked too`).toBe(true);
			expect(checkWorktreeToolCall({ toolName, input: { path: "/tmp/scratch/node_modules/a.js" } }, wtCwd, { isolated: true }), `${toolName} writing a temporary node_modules under /tmp should be allowed`).toBe(undefined);
			expect(checkWorktreeToolCall({ toolName, input: { path: "src/index.ts" } }, wtCwd, { isolated: true }), `${toolName} writing a normal business file should be allowed`).toBe(undefined);
	}
	// Everyday legal commands (find excluding node_modules, sed replacing a literal, rg searching source, node -e writing /tmp) must not be killed by mistake.
	for (const cmd of [
		'find . -name node_modules -prune -o -name "*.ts" -exec wc -l {} +',
		'sed -i "s/node_modules/vendor/g" src/config.ts',
		'git clean -fd -e node_modules',
		'rg ">>node_modules" src/rack/worktree-guard.ts',
		'node -e "const fs = require(\'fs\'); fs.writeFileSync(\'/tmp/list.txt\', \'node_modules\')"',
	]) {
			expect(checkWorktreeToolCall({ toolName: "bash", input: { command: cmd } }, wtCwd, { isolated: true }), `a legitimate command must not be false-flagged: ${cmd}`).toBe(undefined);
	}
});

it("worktree guard: an isolated session hard-blocks write/edit outside its boundary into the main repo or another worktree, while allowing this directory, /tmp and shared patches", async () => {
	const {
		checkWorktreeToolCall,
		WORKTREE_OUTSIDE_WRITE_BLOCK_REASON,
	} = __load1;
	const wtCwd = "/repo/.pi/ordon/teams/1205/worktrees/t-guard-self";
	for (const toolName of ["write", "edit"]) {
		// Out-of-bounds writes to main-repo source/docs, relative hops back, the state ledger and other worktrees must all be blocked.
		for (const badPath of [
			"/repo/README.md",
			"/repo/src/rack/host.ts",
			"../../../../../../README.md",
			"../../../../../../src/index.ts",
			"../../../../team.json",
			"/repo/.pi/ordon/teams/1205/team.json",
			"/repo/.pi/ordon/teams/1205/worktrees/t-other/src/a.ts",
		]) {
			const res = checkWorktreeToolCall({ toolName, input: { path: badPath } }, wtCwd, { isolated: true });
			expect(res?.block === true && res.reason === WORKTREE_OUTSIDE_WRITE_BLOCK_REASON, `${toolName} writing outside its boundary to ${badPath} must be blocked: ${JSON.stringify(res)}`).toBeTruthy();
		}
		// Files inside this worktree, /tmp scratch files, the project's .pi/ordon/tmp and the shared patches archive outside worktrees are allowed.
		for (const okPath of [
			"src/rack/host.ts",
			`${wtCwd}/README.md`,
			"/tmp/my-fix.patch",
			"/repo/.pi/ordon/tmp/check.log",
			"/repo/.pi/ordon/teams/1205/patches/t-guard-self/fix.diff",
		]) {
			const res = checkWorktreeToolCall({ toolName, input: { path: okPath } }, wtCwd, { isolated: true });
			expect(res, `${toolName} on legitimate path ${okPath} should not be false-blocked: ${JSON.stringify(res)}`).toBe(undefined);
		}
		// A non-isolated main-repo session may write main-repo files as usual.
		expect(checkWorktreeToolCall({ toolName, input: { path: "/repo/README.md" } }, "/repo", { isolated: false }), `a non-isolated main-repo session ${toolName} writing the main repo should be allowed`).toBe(undefined);
	}
});

it("dependency-broken-link protection: non-isolated sessions also block a whole-node_modules symlink to /tmp, /tmp pnpm calls get automatic injection to prevent reinstall, and a broken link self-check reports instantly and refuses projection", async () => {
	const {
		checkWorktreeToolCall,
		rewriteWorktreeBashEnv,
		WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON,
	} = __load1;

	// 1) A non-isolated session (say a main-repo reviewer) symlinking the whole main-repo node_modules into /tmp must also be blocked.
	const nonIsoLink = checkWorktreeToolCall(
		{ toolName: "bash", input: { command: "ln -s /repo/node_modules /tmp/ordon-check-123/node_modules" } },
		"/repo",
	);
		expect(nonIsoLink?.block === true && nonIsoLink.reason === WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON, `a non-isolated session symlinking the whole node_modules to /tmp must also be hard-blocked: ${JSON.stringify(nonIsoLink)}`).toBeTruthy();

	// 2) When a /tmp verification script calls pnpm, a non-isolated session also gets pnpm_config_verify_deps_before_run=false injected.
	const tmpPnpm = { toolName: "bash", input: { command: "cd /tmp/ordon-check-123 && pnpm typecheck" } };
		expect(rewriteWorktreeBashEnv(tmpPnpm, "/repo"), "a pnpm call under /tmp must get automatic injection of the anti-implicit-reinstall environment variable").toBe(true);
		expect(tmpPnpm.input.command.startsWith("export pnpm_config_verify_deps_before_run=false\n"), `the injected prefix should be correct: ${tmpPnpm.input.command}`).toBeTruthy();

	// 3) Simulate .pnpm/node_modules/@types/node pointing at a deleted /tmp dir: the broken-link self-check and the projection guard must catch it at once.
	const dir = freshRepo("wt-broken-pnpm");
	try {
		writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-m", "ignore node_modules"], false);
		const mainNm = join(dir, "node_modules");
		const hoistedTypes = join(mainNm, ".pnpm", "node_modules", "@types");
		mkdirSync(join(mainNm, "typescript"), { recursive: true });
		writeFileSync(join(mainNm, "typescript", "index.js"), "module.exports = 1;\n");
		mkdirSync(hoistedTypes, { recursive: true });
		symlinkSync("/tmp/ordon-check-deleted/tree/node_modules/.pnpm/@types+node@26.6.6/node_modules/@types/node", join(hoistedTypes, "node"), "dir");

		const scanWt = wt.findBrokenNodeModulesSymlinks(mainNm, 5);
		expect(
			scanWt.total === 1 && scanWt.samples[0]?.target.includes("/tmp/ordon-check-deleted"),
				`the worktree scan should detect the .pnpm broken link: ${JSON.stringify(scanWt)}`,
		).toBeTruthy();

		const created = wt.createWorktree({ root: dir, taskId: "t-broken-pnpm" });
		try {
				expect(!existsSync(join(created.path, "node_modules")), "when the main repo's .pnpm/node_modules link is broken it must not silently project a broken dependency tree").toBeTruthy();
		} finally {
			wt.removeWorktree(created, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: when the main directory has uncommitted project changes, mergeWorktree is refused by default (unrelated files included) and the worktree commit is not polluted", () => {
	const dir = freshRepo("wt-dirty-main-merge");
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-dirty-main" });
			writeFileSync(join(record.path, "feature.txt"), "isolated delivery\n");
		// The main dir changed unrelated files (a native git merge --no-ff would silently succeed and rewrite HEAD): this must be stopped first.
			writeFileSync(join(dir, "unrelated.txt"), "uncommitted main-directory change\n");
		const head = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const merged = wt.mergeWorktree(record);
			expect(!merged.ok, `a dirty main directory should refuse the merge by default: ${JSON.stringify(merged)}`).toBeTruthy();
			expect(merged.reason?.includes("has uncommitted changes") && merged.reason?.includes("unrelated.txt"), `it should name the dirty file in the main directory: ${merged.reason}`).toBeTruthy();
			expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout, "after the refusal the main directory HEAD should not move").toBe(head);
			expect(wt.git(record.path, ["status", "--porcelain"]).stdout.includes("feature.txt"), "the refusal should happen before the isolated directory's automatic commit").toBeTruthy();
		// After cleaning the main dir, a retry should merge smoothly.
		rmSync(join(dir, "unrelated.txt"), { force: true });
		const retried = wt.mergeWorktree(record);
			expect(retried.ok, `after cleaning the main directory the merge should work normally: ${JSON.stringify(retried)}`).toBeTruthy();
		wt.removeWorktree(record, { force: true });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/** A hand-written stand-in for `Promise.withResolvers` (tsconfig's lib lacks es2024). */
const withResolvers = <T>(): { promise: Promise<T>; resolve: (value: T) => void } => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
};

it("worktree: concurrent mergeWorktree is forbidden while an active mainWriter writes the main directory, and creating an isolated worktree from a dirty main directory raises a warning", async () => {
	const { OrdonRuntime } = runtimeModule;
	const dir = freshRepo("wt-mainwriter-merge-guard");
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }, { name: "w2", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const warnings: string[] = [];
	const runtime = new OrdonRuntime({
		cwd: dir,
		deliverToBoss: () => {},
		onWarning: (msg) => {
			warnings.push(msg);
		},
	});
	const entered = withResolvers<void>();
	const release = withResolvers<void>();
	try {
		runtime.pool.runTask = async (name) => {
			if (name === "w1") {
				entered.resolve();
				await release.promise;
				return { status: "done", text: "main done" };
			}
			const dirNow = runtime.pool.memberDir(name);
			if (dirNow) writeFileSync(join(dirNow, "iso.txt"), "isolated work\n");
			return { status: "done", text: "iso done" };
		};
		// 1) w1's single write occupies the main dir and leaves one uncommitted change there.
		await runtime.talk("w1", "solo main work");
		await entered.promise;
		writeFileSync(join(dir, "wip-main.txt"), "uncommitted main edit\n");

		// 2) w2 takes isolate: true and builds an isolated worktree: the dirty main dir should raise an explicit warning that the uncommitted changes were not carried over.
		const iso = await runtime.createTask("w2", "isolated work", "boss", undefined, { isolate: true });
		await new Promise((resolve) => setTimeout(resolve, 150));
		const deadline = Date.now() + 3000;
		while (runtime.tracker.get("w2")?.state === "running" && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
			expect(warnings.some((w) => w.includes("wip-main.txt") && w.includes("does not include them")), `switching to an isolated worktree from a dirty main directory should warn: ${JSON.stringify(warnings)}`).toBeTruthy();

		// 3) w1 is still writing in the main dir: merging w2's isolated worktree must now be blocked by the active mainWriter guard.
		const blockedMerge = runtime.mergeWorktree(iso.taskId);
			expect(!blockedMerge.ok && blockedMerge.message.includes("w1") && blockedMerge.message.includes("in the main directory"), `an active mainWriter should block the merge: ${blockedMerge.message}`).toBeTruthy();

		// 4) After releasing w1 and cleaning the main dir's uncommitted changes, the merge should succeed.
		release.resolve();
		await runtime.settlePending(3000);
		rmSync(join(dir, "wip-main.txt"), { force: true });
		const okMerge = runtime.mergeWorktree(iso.taskId);
			expect(okMerge.ok, `after the mainWriter finishes and the main directory is clean the merge should be allowed: ${okMerge.message}`).toBeTruthy();
	} finally {
		release.resolve();
		await runtime.settlePending(3000);
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: when the main directory is stuck in a MERGE_HEAD conflict it refuses new single-writer tasks landing there, while isolate tasks still run normally", async () => {
	const { OrdonRuntime } = runtimeModule;
	const dir = freshRepo("wt-merge-head-single-writer");
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const notices: string[] = [];
	const runtime = new OrdonRuntime({
		cwd: dir,
		deliverToBoss: (msg) => {
			notices.push(msg);
		},
	});
	try {
		// Create a MERGE_HEAD conflict state.
		wt.git(dir, ["checkout", "-q", "-b", "conflict-side"], false);
		writeFileSync(join(dir, "README.md"), "side\n");
		wt.git(dir, ["add", "README.md"], false);
		wt.git(dir, ["commit", "-q", "-m", "side"], false);
		wt.git(dir, ["checkout", "-q", "main"], false);
		writeFileSync(join(dir, "README.md"), "main\n");
		wt.git(dir, ["add", "README.md"], false);
		wt.git(dir, ["commit", "-q", "-m", "main"], false);
		wt.git(dir, ["merge", "conflict-side"]);
			expect(wt.pendingGitState(dir)?.kind, "precondition: the main directory should be in a MERGE_HEAD state").toBe("merge");

		let mainCalls = 0;
		let isoCalls = 0;
		runtime.pool.runTask = async (name) => {
			if (runtime.pool.memberDir(name)) isoCalls++;
			else mainCalls++;
			return { status: "done", text: "ok" };
		};

		// A single write into the main dir: must refuse and never run runTask.
		await runtime.talk("w1", "do single write");
		await runtime.settlePending(3000);
		expect(mainCalls, "in a MERGE_HEAD conflict state a single-writer task must not be allowed to land in the main directory").toBe(0);
		expect(notices.some((n) => n.includes("must not land there")), `the single-writer block by MERGE_HEAD should be reported to the boss: ${JSON.stringify(notices)}`).toBeTruthy();

		// An explicit isolate: true task is unaffected by the main-dir conflict and can still run inside an isolated worktree.
		const iso = await runtime.createTask("w1", "do isolated write", "boss", undefined, { isolate: true });
		await runtime.settlePending(3000);
		expect(isoCalls, "an isolate task should still run in an independent worktree").toBe(1);
		if (runtime.worktreeOf(iso.taskId)) runtime.discardWorktree(iso.taskId, { force: true });
	} finally {
		wt.git(dir, ["merge", "--abort"]);
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: node_modules projection redirects workspace-internal packages, keeps the generation-point directory, projects sub-package dependencies, and skips broken .bin entries one by one", () => {
	const dir = freshRepo("wt-nm-monorepo");
	try {
		writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
		mkdirSync(join(dir, "packages/core"), { recursive: true });
		mkdirSync(join(dir, "packages/app"), { recursive: true });
		writeFileSync(join(dir, "packages/core/package.json"), JSON.stringify({ name: "@mono/core", version: "1.0.0" }));
		writeFileSync(join(dir, "packages/core/index.js"), "export const ver = 'main-v1';\n");
		writeFileSync(join(dir, "packages/app/package.json"), JSON.stringify({ name: "@mono/app", version: "1.0.0" }));
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-q", "-m", "monorepo layout"], false);

		const mainNm = join(dir, "node_modules");
		const extPkg = join(mainNm, ".pnpm/ext@1.0.0/node_modules/ext");
		mkdirSync(extPkg, { recursive: true });
		writeFileSync(join(extPkg, "index.js"), "export const ext = 1;\n");
		mkdirSync(join(mainNm, "@mono"), { recursive: true });
		mkdirSync(join(mainNm, ".bin"), { recursive: true });
		mkdirSync(join(mainNm, ".prisma/client"), { recursive: true });
		writeFileSync(join(mainNm, ".prisma/client/index.js"), "export const prisma = true;\n");
		writeFileSync(join(mainNm, ".package-lock.json"), "{}\n");
		writeFileSync(join(mainNm, ".bin/good-cli"), "#!/bin/sh\necho ok\n");

		const linkType = process.platform === "win32" ? "junction" : undefined;
		symlinkSync(".pnpm/ext@1.0.0/node_modules/ext", join(mainNm, "ext"), linkType);
		// A workspace:* internal package symlink pointing at the main repo's packages/core
		symlinkSync("../../packages/core", join(mainNm, "@mono/core"), linkType);
		// .bin holds an orphaned broken link: node_modules projection must not be abandoned wholesale because of it
		symlinkSync("../missing-cli/bin.js", join(mainNm, ".bin/dead-cli"));

		// The sub-package packages/app also has its own node_modules (external packages plus workspace internals)
		const appNm = join(dir, "packages/app/node_modules");
		mkdirSync(join(appNm, "@mono"), { recursive: true });
		symlinkSync("../../../node_modules/.pnpm/ext@1.0.0/node_modules/ext", join(appNm, "ext"), linkType);
		symlinkSync("../../../../packages/core", join(appNm, "@mono/core"), linkType);
			expect(existsSync(join(appNm, "@mono/core/index.js")), "precondition: the sub-package workspace symlink should point at valid source").toBeTruthy();

		const created = wt.createWorktree({ root: dir, taskId: "t-mono-nm", owner: "w1", department: "core" });
		try {
			const wtNm = join(created.path, "node_modules");
			// 1) The orphaned .bin link only skips that entry; other deps and .bin/good-cli project normally
			expect(existsSync(join(wtNm, "ext/index.js")), "external dependencies should be projected normally").toBeTruthy();
			expect(existsSync(join(wtNm, ".bin/good-cli")), "valid .bin entries should be projected normally").toBeTruthy();
			let deadBinExists = true;
			try {
				lstatSync(join(wtNm, ".bin/dead-cli"));
			} catch {
				deadBinExists = false;
			}
			expect(!deadBinExists, "broken .bin entries should be skipped individually").toBeTruthy();

			// 2) The generated .prisma dir is kept while the package-manager metadata .package-lock.json is excluded
			expect(readFileSync(join(wtNm, ".prisma/client/index.js"), "utf8").includes("prisma = true"), "the generation-point directory .prisma should be projected").toBeTruthy();
			expect(!existsSync(join(wtNm, ".package-lock.json")), "package-manager metadata .package-lock.json should not be projected").toBeTruthy();

			// 3) A workspace:* internal package must redirect to the worktree's own packages/core, not the stale main-repo source
			writeFileSync(join(created.path, "packages/core/index.js"), "export const ver = 'worktree-v2';\n");
			expect(readFileSync(join(wtNm, "@mono/core/index.js"), "utf8").includes("worktree-v2"), "the root node_modules/@mono/core must point at the modified source inside the worktree").toBeTruthy();
			expect(readFileSync(join(created.path, "packages/app/node_modules/@mono/core/index.js"), "utf8").includes("worktree-v2"), "the sub-package packages/app/node_modules/@mono/core must also point at the modified source inside the worktree").toBeTruthy();
			expect(readFileSync(join(dir, "packages/core/index.js"), "utf8").includes("main-v1"), "the main repo's packages/core must stay untouched").toBeTruthy();
		} finally {
			wt.removeWorktree(created, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1 regression: a worktree started from a subdirectory blocks out-of-boundary writes to the main repo/sibling packages via the .git pointer first, and create/load/merge stay consistent with no duplication through a symlinked root", async () => {
	const { checkWorktreeToolCall, resolveWorktreeMainRoot } = __load1;
	const dir = freshRepo("wt-subdir-symlink");
	const symHost = freshRepo("wt-sym-host", false);
	try {
		mkdirSync(join(dir, "packages/app"), { recursive: true });
		mkdirSync(join(dir, "packages/sibling"), { recursive: true });
		writeFileSync(join(dir, "package.json"), '{"name":"mono"}\n');
		writeFileSync(join(dir, "packages/app/index.ts"), "export const app = 1;\n");
		writeFileSync(join(dir, "packages/sibling/index.ts"), "export const sib = 1;\n");
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-q", "-m", "mono"], false);

		// 1) Building a worktree from the sub-dir packages/app: resolveWorktreeMainRoot must find the real root dir through the .git pointer, not packages/app!
		const appDir = join(dir, "packages/app");
		const subRec = wt.createWorktree({ root: appDir, taskId: "t-subdir-guard" });
		try {
			const resolvedMain = resolveWorktreeMainRoot(subRec.path);
			expect(resolvedMain, `the real repo root ${subRec.root} should be inferred from the .git pointer, actual ${resolvedMain}`).toBe(subRec.root);
			expect(checkWorktreeToolCall({ toolName: "write", input: { path: join(dir, "package.json") } }, subRec.path)?.block, "an isolated worktree must block writing the main repo root package.json out of bounds").toBe(true);
			expect(checkWorktreeToolCall({ toolName: "edit", input: { path: join(dir, "packages/sibling/index.ts") } }, subRec.path)?.block, "an isolated worktree must block writing sibling package files out of bounds").toBe(true);
			expect(checkWorktreeToolCall({ toolName: "write", input: { path: join(subRec.path, "packages/app/index.ts") } }, subRec.path), "writing inside the isolated worktree should be allowed").toBe(undefined);
		} finally {
			wt.removeWorktree(subRec, { force: true });
		}

		// 2) Building a worktree through a symlink path pointing at the repo: the path should be normalised via realpathSync, loadWorktrees shows no duplicate and mergeWorktree passes as usual.
		const repoLink = join(symHost, "repo-link");
		symlinkSync(dir, repoLink);
		const symRec = wt.createWorktree({ root: repoLink, taskId: "t-sym-root" });
		try {
			const loaded = wt.loadWorktrees(repoLink);
			expect(loaded.length === 1 && loaded[0]?.taskId === "t-sym-root", `loadWorktrees through a symlinked root must not duplicate: ${JSON.stringify(loaded)}`).toBeTruthy();
			writeFileSync(join(symRec.path, "README.md"), "from symlinked root\n");
			const merged = wt.mergeWorktree(symRec);
			expect(merged.ok, `a worktree created through a symlinked root should merge normally: ${JSON.stringify(merged)}`).toBeTruthy();
		} finally {
			wt.removeWorktree(symRec, { force: true });
		}
	} finally {
		rmSync(symHost, { recursive: true, force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

it("H3c regression: a sub-package `repoRoot` (production value) must not widen out-of-bounds writes, and the ordon tmp/patches whitelist stays", async () => {
	const { checkWorktreeToolCall, resolveWorktreeMainRoot } = __load1;
	const dir = freshRepo("wt-subpkg-repo-root");
	const outside = freshRepo("wt-subpkg-outside", false);
	try {
		mkdirSync(join(dir, "packages/app"), { recursive: true });
		mkdirSync(join(dir, "packages/sibling"), { recursive: true });
		writeFileSync(join(dir, "package.json"), '{"name":"mono"}\n');
		writeFileSync(join(dir, "packages/app/index.ts"), "export const app = 1;\n");
		writeFileSync(join(dir, "packages/sibling/index.ts"), "export const sib = 1;\n");
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-q", "-m", "mono"], false);
		const appDir = join(dir, "packages/app");
		// Mirrors how the runtime starts a worktree member: the project root is the sub-package it was launched from.
		const subRec = wt.createWorktree({ root: appDir, taskId: "t-subpkg-root-guard" });
		try {
			const opts = { repoRoot: appDir };
			expect(opts.repoRoot, "the production repoRoot is the sub-package root, not the git root").toBe(appDir);
			expect(resolveWorktreeMainRoot(subRec.path), "the git root still resolves through the .git pointer").toBe(subRec.root);
			// The narrow repoRoot must not make sibling packages / repo-root files look like an allowed outside write.
			expect(checkWorktreeToolCall({ toolName: "write", input: { path: join(dir, "package.json") } }, subRec.path, opts)?.block, "writing the main repo root package.json from a sub-package worktree must be blocked").toBe(true);
			expect(checkWorktreeToolCall({ toolName: "edit", input: { path: join(dir, "packages/sibling/index.ts") } }, subRec.path, opts)?.block, "writing a sibling package must be blocked").toBe(true);
			// A path outside every repo root stays allowed (temporary build dirs), and the ordon tmp/patches whitelist survives.
			expect(checkWorktreeToolCall({ toolName: "write", input: { path: join(outside, "notes.md") } }, subRec.path, opts), "a path outside the repo must stay allowed").toBe(undefined);
			expect(checkWorktreeToolCall({ toolName: "write", input: { path: join(dir, ".pi/ordon/tmp/h3c.log") } }, subRec.path, opts), "the team tmp directory under the main repo must stay allowed").toBe(undefined);
			expect(checkWorktreeToolCall({ toolName: "write", input: { path: join(dir, ".pi/ordon/patches/h3c.patch") } }, subRec.path, opts), "the team patches archive must stay allowed").toBe(undefined);
			expect(checkWorktreeToolCall({ toolName: "write", input: { path: join(subRec.path, "packages/app/index.ts") } }, subRec.path, opts), "writing inside the isolated worktree stays allowed").toBe(undefined);
		} finally {
			wt.removeWorktree(subRec, { force: true });
		}
	} finally {
		rmSync(outside, { recursive: true, force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1 regression: a git rebase conflict (detached HEAD) must not bypass the pendingGitState guard, and a single writer must be refused the main directory", async () => {
	const { OrdonRuntime } = runtimeModule;
	const dir = freshRepo("wt-rebase-single-writer");
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const notices: string[] = [];
	const runtime = new OrdonRuntime({
		cwd: dir,
		deliverToBoss: (msg) => {
			notices.push(msg);
		},
	});
	try {
		wt.git(dir, ["checkout", "-q", "-b", "feat"], false);
		writeFileSync(join(dir, "README.md"), "feat edit\n");
		wt.git(dir, ["commit", "-qam", "feat"], false);
		wt.git(dir, ["checkout", "-q", "main"], false);
		writeFileSync(join(dir, "README.md"), "main edit\n");
		wt.git(dir, ["commit", "-qam", "main"], false);
		wt.git(dir, ["checkout", "-q", "feat"], false);
		wt.git(dir, ["rebase", "main"]);
		expect(wt.pendingGitState(dir)?.kind, "precondition: the main directory should be in a detached-HEAD rebase conflict state").toBe("rebase");
		expect(wt.needsIsolation({ root: dir, hasWriter: false }).branch, "precondition: branch should be undefined in a rebase conflict state").toBe(undefined);

		let mainCalls = 0;
		runtime.pool.runTask = async () => {
			mainCalls++;
			return { status: "done", text: "ok" };
		};
		await runtime.talk("w1", "edit during rebase");
		await runtime.settlePending(3000);
		expect(mainCalls, "in a git rebase detached-HEAD conflict state a single writer must never be allowed into the main directory").toBe(0);
		expect(notices.some((n) => n.includes("rebase") && n.includes("must not land there")), `the rebase scene blocking a single writer should be reported explicitly: ${JSON.stringify(notices)}`).toBeTruthy();
	} finally {
		wt.git(dir, ["rebase", "--abort"]);
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1 regression: a leftover REBASE_HEAD (no rebase directory, clean worktree) must not be mistaken for a rebase scene", () => {
	const dir = freshRepo("wt-stale-rebase-head");
	try {
		// Fabricate leftover markers directly in a clean repo instead of depending on how a given Git version's `rebase --quit` cleans up.
		wt.git(dir, ["update-ref", "REBASE_HEAD", "HEAD"], false);
		expect(wt.git(dir, ["rev-parse", "--verify", "REBASE_HEAD"]).ok, "precondition: a REBASE_HEAD should be left over").toBeTruthy();
		expect(!existsSync(join(dir, ".git/rebase-merge")) && !existsSync(join(dir, ".git/rebase-apply")), "precondition: there should be no rebase-merge/rebase-apply directory").toBeTruthy();
		expect(wt.git(dir, ["status", "--porcelain"]).stdout.trim(), "precondition: the worktree should be clean").toBe("");
		expect(!wt.git(dir, ["rebase", "--abort"]).ok, "precondition: Git should explicitly report no rebase in progress").toBeTruthy();

		expect(wt.pendingGitState(dir), "a leftover REBASE_HEAD should not be judged a rebase scene").toBe(undefined);
		expect(wt.needsIsolation({ root: dir, hasWriter: false }).branch, "a clean main directory should recognize the branch and allow a single writer").toBe("main");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1 regression: node_modules projection isolates writable-point caches, remaps Windows .pnpm shims, supports self-dependencies and 3-level nested sub-packages, and stops entirely on a broken root .pnpm", () => {
	// 1) rewriteCopiedBinShim rewrites the relative .pnpm paths in Windows .cmd/.ps1 and POSIX sh while keeping plain dependency/workspace relative paths
	const cmdShim =
		'@SET "NODE_PATH=%dp0%\\..\\.pnpm\\node_modules"\r\n"%dp0%\\..\\.pnpm\\typescript@5.9.3\\node_modules\\typescript\\bin\\tsc" %*\r\n"%~dp0..\\.pnpm\\vitest\\bin.js"\r\n"%dp0%\\..\\@mono\\core\\cli.js"';
	const rewrittenCmd = wt.rewriteCopiedBinShim(cmdShim, "C:\\repo\\node_modules\\.bin");
	expect(rewrittenCmd.includes("C:\\repo\\node_modules\\.pnpm\\node_modules") &&
			rewrittenCmd.includes("C:\\repo\\node_modules\\.pnpm\\typescript@5.9.3\\node_modules\\typescript\\bin\\tsc") &&
			rewrittenCmd.includes("C:\\repo\\node_modules\\.pnpm\\vitest\\bin.js"), `a Windows .cmd shim's .pnpm path should be remapped to the main repo: ${rewrittenCmd}`).toBeTruthy();
	expect(rewrittenCmd.includes("%dp0%\\..\\@mono\\core\\cli.js"), `a relative path pointing at an ordinary package/workspace package should stay unchanged so it points into the worktree: ${rewrittenCmd}`).toBeTruthy();

	const ps1Shim = '& node "$basedir/../../../../node_modules/.pnpm/tsc/bin.js" $args';
	const rewrittenPs1 = wt.rewriteCopiedBinShim(ps1Shim, "C:\\repo\\packages\\app\\node_modules\\.bin");
	expect(rewrittenPs1.includes("C:\\repo\\node_modules\\.pnpm/tsc/bin.js") ||
			rewrittenPs1.includes("C:\\repo\\node_modules\\.pnpm\\tsc/bin.js"), `a sub-package .ps1 shim should resolve back to the main repo's root .pnpm: ${rewrittenPs1}`).toBeTruthy();

	// 2) Writable-point caches (.vite/.cache/.turbo/.next/.nuxt) must not be symlinked back to the main repo; a 3-level nested sub-package and a root-package self-dependency (rel === "") should redirect correctly into the worktree
	const dir = freshRepo("wt-nm-iso-deep");
	try {
		writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
		writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "mono-root", version: "1.0.0" }));
		writeFileSync(join(dir, "index.js"), "export const rootVer = 'main-root';\n");
		mkdirSync(join(dir, "packages/scope/pkg"), { recursive: true });
		writeFileSync(join(dir, "packages/scope/pkg/package.json"), JSON.stringify({ name: "@scope/pkg", version: "1.0.0" }));
		wt.git(dir, ["add", "-A"], false);
		wt.git(dir, ["commit", "-q", "-m", "deep mono"], false);

		const mainNm = join(dir, "node_modules");
		const extPkg = join(mainNm, ".pnpm/ext@1.0.0/node_modules/ext");
		mkdirSync(extPkg, { recursive: true });
		writeFileSync(join(extPkg, "index.js"), "export const ext = 1;\n");
		mkdirSync(join(mainNm, ".prisma/client"), { recursive: true });
		writeFileSync(join(mainNm, ".prisma/client/index.js"), "export const p = 1;\n");
		for (const cacheDir of [".vite", ".vite-temp", ".cache", ".turbo", ".next", ".nuxt"]) {
			mkdirSync(join(mainNm, cacheDir), { recursive: true });
			writeFileSync(join(mainNm, cacheDir, "stamp.txt"), "main-cache\n");
		}
		const linkType = process.platform === "win32" ? "junction" : undefined;
		symlinkSync(".pnpm/ext@1.0.0/node_modules/ext", join(mainNm, "ext"), linkType);

		// A 3-level nested sub-package packages/scope/pkg: it depends on the external package ext plus the root package mono-root (rel === "")
		const deepNm = join(dir, "packages/scope/pkg/node_modules");
		mkdirSync(deepNm, { recursive: true });
		symlinkSync("../../../../node_modules/.pnpm/ext@1.0.0/node_modules/ext", join(deepNm, "ext"), linkType);
		symlinkSync("../../../..", join(deepNm, "mono-root"), linkType);
		expect(readFileSync(join(deepNm, "mono-root/index.js"), "utf8").includes("main-root"), "precondition: the sub-package self-dependency points at the main repo root").toBeTruthy();

		const created = wt.createWorktree({ root: dir, taskId: "t-deep-nm", owner: "w1", department: "core" });
		try {
			const wtNm = join(created.path, "node_modules");
				expect(existsSync(join(wtNm, ".prisma/client/index.js")), "the .prisma generation directory should keep the projection").toBeTruthy();
			for (const ephemeralDir of [".vite-temp", ".vite", ".cache"]) {
				const wtCachePath = join(wtNm, ephemeralDir);
				const st = lstatSync(wtCachePath);
				expect(st.isDirectory() && !st.isSymbolicLink(), `${ephemeralDir} must be pre-created as a real isolated directory, never symlinked back to the main repo`).toBe(true);
				expect(existsSync(join(wtCachePath, "stamp.txt")), `${ephemeralDir} must not inherit main-repo cache files`).toBe(false);
			}
			for (const cacheDir of [".turbo", ".next", ".nuxt"]) {
					expect(!existsSync(join(wtNm, cacheDir)), `the writable build cache ${cacheDir} must never be symlinked back to the main repo`).toBeTruthy();
			}
			// Self-healing on reuse: if an existing worktree still holds a legacy symlinked `.vite-temp`, re-running
			// projectWorktreeNodeModules replaces that symlink with a real isolated directory while returning false.
			rmSync(join(wtNm, ".vite-temp"), { recursive: true, force: true });
			symlinkSync(join(mainNm, ".vite-temp"), join(wtNm, ".vite-temp"), linkType);
			expect(lstatSync(join(wtNm, ".vite-temp")).isSymbolicLink(), "precondition: legacy symlink planted").toBe(true);
			expect(wt.projectWorktreeNodeModules(dir, created.path), "existing projected node_modules returns false").toBe(false);
			const healedStat = lstatSync(join(wtNm, ".vite-temp"));
			expect(healedStat.isDirectory() && !healedStat.isSymbolicLink(), "reused worktree must replace legacy .vite-temp symlink with a real directory").toBe(true);
			expect(existsSync(join(wtNm, ".vite-temp", "stamp.txt")), "healed .vite-temp must not read main-repo contents").toBe(false);
			const wtDeepNm = join(created.path, "packages/scope/pkg/node_modules");
				expect(existsSync(join(wtDeepNm, "ext/index.js")), "the 3-level nested sub-package packages/scope/pkg should be discovered and projected").toBeTruthy();
			writeFileSync(join(created.path, "index.js"), "export const rootVer = 'wt-root';\n");
				expect(readFileSync(join(wtDeepNm, "mono-root/index.js"), "utf8").includes("wt-root"), "the root package self-dependency (rel === '') must redirect to the worktree root instead of the main repo").toBeTruthy();
				expect(readFileSync(join(dir, "index.js"), "utf8").includes("main-root"), "the main repo root index.js must stay unaffected").toBeTruthy();
		} finally {
			wt.removeWorktree(created, { force: true });
		}

		// 3) When the root repo's .pnpm/node_modules has a dangling symlink, refuse projection for the sub-packages as well
		mkdirSync(join(mainNm, ".pnpm/node_modules"), { recursive: true });
		symlinkSync("../missing-pkg", join(mainNm, ".pnpm/node_modules/broken-dep"), linkType);
		const createdBroken = wt.createWorktree({ root: dir, taskId: "t-broken-pnpm", owner: "w1", department: "core" });
		try {
				expect(!existsSync(join(createdBroken.path, "node_modules")), "with a broken root .pnpm the root node_modules must not be projected").toBeTruthy();
				expect(!existsSync(join(createdBroken.path, "packages/scope/pkg/node_modules")), "with a broken root .pnpm the projection must stop for sub-packages too").toBeTruthy();
		} finally {
			wt.removeWorktree(createdBroken, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("bossBashGuard: blocks foreground Boss from symlinking whole node_modules/.pnpm into scratch dirs while allowing safe commands", () => {
	// Whole-directory symlinks into .pi/ordon/tmp/boss-verify or /tmp must be blocked
	for (const cmd of [
		"ln -s /repo/node_modules .pi/ordon/tmp/boss-verify/node_modules",
		"ln -sfn $(pwd)/node_modules /tmp/verify/node_modules",
		"ln -s /repo/node_modules/.pnpm .pi/ordon/tmp/verify/.pnpm",
		"ln -s -t .pi/ordon/tmp/boss-verify /repo/node_modules",
	]) {
		const verdict = bossBashGuard({ toolName: "bash", input: { command: cmd } });
		expect(verdict?.block, `expected bossBashGuard to block: ${cmd}`).toBe(true);
		expect(verdict?.reason).toContain("Do not symlink the whole main-repo `node_modules`");
	}

	// Normal commands, package-level symlinks, and non-shell tools pass cleanly
	for (const cmd of [
		"pnpm install --frozen-lockfile",
		"pnpm check",
		"ln -s /repo/node_modules/vitest .pi/ordon/tmp/verify/node_modules/vitest",
		"ln -s /repo/README.md /tmp/readme-link.md",
	]) {
		expect(bossBashGuard({ toolName: "bash", input: { command: cmd } }), `should allow: ${cmd}`).toBeUndefined();
	}
	expect(bossBashGuard({ toolName: "read", input: { path: "node_modules/foo" } })).toBeUndefined();
});

it("worktree PATH injection prepends worktree or main-repo node_modules/.bin and pnpm 12 shims remap $basedir_abs", () => {
	const { resolveWorktreeBinDir, rewriteWorktreeBashEnv } = __load1;
	const dir = freshRepo("wt-path-prepend");
	try {
		const mainBin = join(dir, "node_modules", ".bin");
		const wtDir = join(dir, ".pi", "ordon", "teams", "alpha", "worktrees", "t-path");
		const wtBin = join(wtDir, "node_modules", ".bin");
		mkdirSync(mainBin, { recursive: true });
		mkdirSync(wtDir, { recursive: true });

		// 1) When worktree lacks node_modules/.bin, fall back to main repo node_modules/.bin.
		expect(resolveWorktreeBinDir(wtDir, dir)).toBe(mainBin);
		const fallbackBash = { toolName: "bash", input: { command: "tsc --noEmit" } };
		expect(rewriteWorktreeBashEnv(fallbackBash, wtDir, { isolated: true, repoRoot: dir })).toBe(true);
		expect(fallbackBash.input.command).toBe(
			`export pnpm_config_verify_deps_before_run=false\nexport PATH='${mainBin}':"$PATH"\ntsc --noEmit`,
		);
		// Idempotent on repeat calls.
		expect(rewriteWorktreeBashEnv(fallbackBash, wtDir, { isolated: true, repoRoot: dir })).toBe(false);

		// 2) Once worktree has its own projected node_modules/.bin, prefer the worktree .bin over main repo.
		mkdirSync(wtBin, { recursive: true });
		expect(resolveWorktreeBinDir(wtDir, dir)).toBe(wtBin);
		const wtBash = { toolName: "bash", input: { command: "biome lint src" } };
		expect(rewriteWorktreeBashEnv(wtBash, wtDir, { isolated: true, repoRoot: dir })).toBe(true);
		expect(wtBash.input.command).toBe(
			`export pnpm_config_verify_deps_before_run=false\nexport PATH='${wtBin}':"$PATH"\nbiome lint src`,
		);

		const wtPwsh = { toolName: "powershell", args: { command: "tsc --noEmit" } };
		expect(rewriteWorktreeBashEnv(wtPwsh, wtDir, { isolated: true, repoRoot: dir })).toBe(true);
		expect(wtPwsh.args.command).toBe(
			`$env:pnpm_config_verify_deps_before_run = 'false'\n$env:PATH = '${wtBin};' + $env:PATH\ntsc --noEmit`,
		);

		// 3) pnpm 12 POSIX shims using "$basedir_abs"/'../.pnpm/...' remap to main repo .pnpm.
		const pnpm12Shim =
			'export NODE_PATH="$basedir_abs"/\'../.pnpm/node_modules\'\nexec node "$basedir_abs"/\'../.pnpm/typescript@5.9.3/node_modules/typescript/bin/tsc\' "$@"';
		const rewritten12 = wt.rewriteCopiedBinShim(pnpm12Shim, "/repo/node_modules/.bin");
		expect(rewritten12).toContain("export NODE_PATH='/repo/node_modules/.pnpm/node_modules'");
		expect(rewritten12).toContain("exec node '/repo/node_modules/.pnpm/typescript@5.9.3/node_modules/typescript/bin/tsc' \"$@\"");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
