import { expect, it } from "vitest";
import * as __load0 from "../../src/extension/steward.ts";
import * as hostModule from "../../src/rack/host.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import * as __load3 from "../../src/workflow/task-journal.ts";
import * as __load2 from "../../src/workflow/task-store.ts";
import type { UnifiedTaskRecord } from "../../src/workflow/task-store.ts";
import * as wt from "../../src/workflow/worktree.ts";
import {
	freshProject,
	freshRepo,
	internals,
	lastMessage,
	spawnBusyLockProbe,
	sseReply,
	stewardCommandDeps,
	startStubModel,
	waitForChildFile,
} from "./_worktree-fixture.ts";
import { type ChildProcess, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, } from "node:fs";
import { dirname, join } from "node:path";


import * as __load1 from "../../src/project/paths.ts";
import { stewardPaths } from "../../src/project/paths.ts";

import * as runtimeModule from "../../src/workflow/runtime.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";

/** A ledger row (the Map value of `writeTaskLedger`). */
type LedgerRow = UnifiedTaskRecord;

/** `tools` in the `send()` receipt is `unknown`: project it into a string array before asserting. */
const toolNames = (status: Record<string, unknown>): string[] =>
	Array.isArray(status.tools) ? status.tools.filter((name): name is string => typeof name === "string") : [];

it("codemode: with the real rack every role activates codemode by default and can run scripts while honouring the read-only boundary; codemode=false turns it off", async () => {
	const { dir } = freshProject("rack-codemode");
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	writeFileSync(join(dir, "hello.txt"), "hi\n", "utf8");
	const toolResults: string[] = [];
	const server = await startStubModel(async (request, response) => {
		const last = await lastMessage(request);
		const delta: Record<string, unknown> = last.role === "user" && last.text.includes("run-codemode")
			? {
					tool_calls: [{
						index: 0,
						id: "cm-1",
						type: "function",
						function: {
							name: "codemode",
							arguments: JSON.stringify({
								code: 'const files = await tools.ls({}); return JSON.stringify({ hasHello: files.includes("hello.txt"), hasWrite: "write" in tools, hasWait: "wait" in tools });',
							}),
						},
					}],
				}
			: (() => {
					toolResults.push(last.text);
					return { content: `DONE:${last.text}` };
				})();
		sseReply(response, "cm-probe", delta, "tool_calls" in delta ? "tool_calls" : "stop");
	});
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const poolOn = new hostModule.RackPool({ cwd: dir, rackSize: 2, sessionsDir: join(dir, "s-on"), codemode: true });
	const poolOff = new hostModule.RackPool({ cwd: dir, rackSize: 2, sessionsDir: join(dir, "s-off"), codemode: false });
	try {
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({
			providers: {
				stub: {
					baseUrl: server.baseUrl,
					api: "openai-completions",
					apiKey: "test",
					models: [{ id: "cm-probe" }],
				},
			},
		}));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "cm-probe" }));
		process.env.PI_CODING_AGENT_DIR = agentDir;

		// 1. On by default: reviewer gets codemode, the script can call tools.ls, but it gets neither write nor the model-only wait.
		poolOn.bindRole("r1", "reviewer");
		const rackOn = await poolOn.ensureMember("r1");
		const toolsOn = toolNames(await rackOn.send({ type: "status", name: "r1" }, 15_000));
		expect(toolsOn.includes("codemode"), `reviewer should activate codemode: ${JSON.stringify(toolsOn)}`).toBeTruthy();
		expect(!toolsOn.includes("write") && !toolsOn.includes("edit"), `reviewer must stay read-only without write/edit: ${JSON.stringify(toolsOn)}`).toBeTruthy();
		const outcome = await poolOn.runTask("r1", "run-codemode", 30_000);
		expect(outcome.status, `the codemode script task should finish: ${JSON.stringify(outcome)}`).toBe("done");
		const joined = toolResults.join("\n");
		expect(joined.includes('"hasHello":true'), `the script should see hello.txt through tools.ls: ${joined}`).toBeTruthy();
		expect(joined.includes('"hasWrite":false'), `reviewer's codemode must not expose write: ${joined}`).toBeTruthy();
		expect(joined.includes('"hasWait":false'), `model-only wait must not be exposed to codemode scripts: ${joined}`).toBeTruthy();

		// 2. codemode: false turns it off: worker neither registers nor activates codemode.
		poolOff.bindRole("w1", "worker");
		const rackOff = await poolOff.ensureMember("w1");
		const toolsOff = toolNames(await rackOff.send({ type: "status", name: "w1" }, 15_000));
		expect(!toolsOff.includes("codemode"), `codemode=false should not activate codemode: ${JSON.stringify(toolsOff)}`).toBeTruthy();
	} finally {
		await poolOn.shutdownAndWait();
		await poolOff.shutdownAndWait();
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: on detecting ignored deliverables the isolated directory and branch are kept and the receipt names the retrievable path", async () => {
	const dir = freshRepo("wt-keep-ignored");
	let runtime;
	try {
		writeFileSync(join(dir, ".gitignore"), "dist/\n*.log\nnode_modules/\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-m", "ignore rules"], false);
		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const record = wt.createWorktree({ root: dir, taskId: "t-keep" });
		// tracked changes are merged as before; ignored deliverables never make it into the commit and must stay on disk.
		writeFileSync(join(record.path, "README.md"), "edited in isolation\n");
		mkdirSync(join(record.path, "dist"), { recursive: true });
		writeFileSync(join(record.path, "dist/report.txt"), "delivery report\n");
		mkdirSync(join(record.path, "node_modules/pkg"), { recursive: true });
		writeFileSync(join(record.path, "node_modules/pkg/index.js"), "dependency\n");
		const visible = wt.git(record.path, ["status", "--porcelain"]).stdout.trim();
		expect(visible, `precondition: ignored files stay out of status: ${JSON.stringify(visible)}`).toBe("M README.md");

		const receipt = runtime.mergeWorktree("t-keep");
		expect(receipt.ok, `the merge itself should succeed: ${receipt.message}`).toBeTruthy();
		expect(!receipt.message.includes("the worktree and branch are cleaned up"), `with deliverables present it must not clean up before telling the user (the boss's rejection point): ${receipt.message}`).toBeTruthy();
		expect(existsSync(record.path), `the isolated directory must be kept so it can still be worked on after returning: ${receipt.message}`).toBeTruthy();
		expect(receipt.message.includes(record.path) && receipt.message.includes(record.branch), `the receipt must name the path and the branch: ${receipt.message}`).toBeTruthy();
		expect(receipt.message.includes("dist/report.txt"), `the receipt must name the deliverables: ${receipt.message}`).toBeTruthy();
		expect(!receipt.message.includes("node_modules"), `the dependency directory must not drown the receipt: ${receipt.message}`).toBeTruthy();
		// the files really are still there at the moment of handoff (not "deleted right after someone said so").
		expect(existsSync(join(record.path, "dist/report.txt")), `the deliverable must still be readable when the merge returns: ${record.path}`).toBeTruthy();
		expect(readFileSync(join(record.path, "dist/report.txt"), "utf8"), "the deliverable content should stay intact").toBe("delivery report\n");
		expect(readFileSync(join(dir, "README.md"), "utf8"), "tracked changes should still merge back into the main directory").toBe("edited in isolation\n");
		expect(!existsSync(join(dir, "dist")) && !existsSync(join(dir, "run.log")), "ignored files must not appear in the main directory out of nowhere").toBeTruthy();

		// drop without force protects deliverables that were not part of a commit; discarding them requires force: true.
		const safeBlocked = runtime.discardWorktree("t-keep");
		expect(!safeBlocked.ok && existsSync(record.path), `without force the kept deliverable scene must not be removed by mistake: ${safeBlocked.message}`).toBeTruthy();
		const dropped = runtime.discardWorktree("t-keep", { force: true });
		expect(dropped.ok, `an explicit forced discard should succeed: ${dropped.message}`).toBeTruthy();
		expect(!existsSync(record.path), "after the discard the directory should be gone").toBeTruthy();
		expect(!wt.git(dir, ["rev-parse", "--verify", record.branch]).ok, "after the discard the branch should be deleted").toBeTruthy();
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: with only ignored deliverables and no tracked changes the scene is likewise kept and both files are named", async () => {
	const dir = freshRepo("wt-keep-ignored-only");
	let runtime;
	try {
		writeFileSync(join(dir, ".gitignore"), "dist/\n*.log\nnode_modules/\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-m", "ignore rules"], false);
		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const record = wt.createWorktree({ root: dir, taskId: "t-keep-only" });
		mkdirSync(join(record.path, "dist"), { recursive: true });
		writeFileSync(join(record.path, "dist/report.txt"), "report only\n");
		writeFileSync(join(record.path, "run.log"), "log only\n");
		expect(wt.git(record.path, ["status", "--porcelain"]).stdout.trim(), "precondition: with no tracked changes status is empty").toBe("");

		const mainHead = wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim();
		const receipt = runtime.mergeWorktree("t-keep-only");
		expect(receipt.ok, `the merge should succeed: ${receipt.message}`).toBeTruthy();
		expect(receipt.message.includes("no new commit was created this time") && receipt.message.includes(mainHead), `a zero-commit kept-scene receipt must also state that HEAD did not move: ${receipt.message}`).toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "--short", "HEAD"]).stdout.trim(), "a zero-commit kept scene must not move HEAD either").toBe(mainHead);
		expect(existsSync(record.path), `with no tracked changes at all the deliverable scene must still be kept: ${receipt.message}`).toBeTruthy();
		expect(receipt.message.includes("dist/report.txt") && receipt.message.includes("run.log"), `the receipt must name both deliverables: ${receipt.message}`).toBeTruthy();
		expect(receipt.message.includes(record.path) && receipt.message.includes(record.branch), `the receipt must name the path and the branch: ${receipt.message}`).toBeTruthy();
		expect(!receipt.message.includes("the worktree and branch are cleaned up"), `it must not clean up here: ${receipt.message}`).toBeTruthy();
		expect(receipt.message.includes("Move the files you need out, then retry merge") && receipt.message.includes('no-ff') && receipt.message.includes("force: true"), `the kept-scene receipt must give an actionable way to finish: ${receipt.message}`).toBeTruthy();
		expect(readFileSync(join(record.path, "dist/report.txt"), "utf8"), "the deliverable must still be readable").toBe("report only\n");
		expect(!existsSync(join(dir, "dist/report.txt")) && !existsSync(join(dir, "run.log")), "ignored files must not appear in the main directory").toBeTruthy();

		expect(!runtime.discardWorktree("t-keep-only").ok && existsSync(record.path), "without force the kept ignored-deliverable scene must not be removed by mistake").toBeTruthy();
		const dropped = runtime.discardWorktree("t-keep-only", { force: true });
		expect(dropped.ok && !existsSync(record.path), `an explicit forced discard should succeed: ${dropped.message}`).toBeTruthy();
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a failed deliverable detection must not be treated as 'no deliverables' nor be cleaned up silently", () => {
	// Pure verdict: any detection failure counts as "there may still be deliverables", and only a successful detection with no files may clean up.
	expect(wt.shouldKeepWorktree({ ok: false, files: [] }), "a failed detection must keep the scene").toBeTruthy();
	expect(wt.shouldKeepWorktree({ ok: false, files: ["dist/report.txt"] }), "a failed detection with candidates must keep it too").toBeTruthy();
	expect(wt.shouldKeepWorktree({ ok: true, files: ["dist/report.txt"] }), "deliverables present must keep it").toBeTruthy();
	expect(!wt.shouldKeepWorktree({ ok: true, files: [] }), "only a successful detection with no deliverables may clean up").toBeTruthy();

	const dir = freshRepo("wt-detect-fail");
	let runtime;
	const exclude = join(dir, ".git/info/exclude");
	let saved = "";
	try {
		writeFileSync(join(dir, ".gitignore"), "dist/\nnode_modules/\n");
		wt.git(dir, ["add", ".gitignore"], false);
		wt.git(dir, ["commit", "-m", "ignore rules"], false);
		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const record = wt.createWorktree({ root: dir, taskId: "t-detect-fail" });
		writeFileSync(join(record.path, "README.md"), "done\n");
		mkdirSync(join(record.path, "dist"), { recursive: true });
		writeFileSync(join(record.path, "dist/report.txt"), "do not delete me\n");

		// Force a real detection failure: replace the exclude file with a directory so `git ls-files --ignored` fails hard.
		saved = readFileSync(exclude, "utf8");
		rmSync(exclude, { force: true });
		mkdirSync(exclude);
		const artifacts = wt.ignoredArtifacts(record.path);
		expect(artifacts.ok, `a failed detection must be reported honestly as ok:false, actual ${JSON.stringify(artifacts)}`).toBe(false);
		expect(artifacts.files.length === 0 && artifacts.more === 0, `a failure must not fabricate a list: ${JSON.stringify(artifacts)}`).toBeTruthy();
		expect(wt.shouldKeepWorktree(artifacts), "a failed detection must lead to keep").toBeTruthy();

		// Run a real merge: when the detection/status cannot be read it must neither report success nor wipe the site.
		const receipt = runtime.mergeWorktree("t-detect-fail");
		expect(!receipt.ok, `a failed detection must not be reported as a successful merge: ${receipt.message}`).toBeTruthy();
		expect(existsSync(record.path) && existsSync(join(record.path, "dist/report.txt")), `the scene must be kept: ${receipt.message}`).toBeTruthy();
	} finally {
		runtime?.stop();
		if (saved) {
			rmSync(exclude, { recursive: true, force: true });
			writeFileSync(exclude, saved);
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: orphan isolated directories are detectable and can be discarded in bulk; /steward team clear --force forcibly clears isolated directories along with paused tasks", async () => {
	const { StewardRuntime } = runtimeModule;
	const { runStewardCommand } = __load0;
	const { worktreeArtifacts } = __load1;
	const dir = freshRepo("wt-clear-force");
	let runtime;
	try {
		const paths = stewardPaths(dir);
		// 1) Create one normal worktree + one orphan git worktree on a non-standard branch name (no index) + one unregistered leftover dir + one corrupt index file.
		const normal = wt.createWorktree({ root: dir, taskId: "t-normal" });
		const orphanPath = join(paths.root, "worktrees", "t-orphan-dir");
		wt.git(dir, ["worktree", "add", "-b", "steward/cleanup-fail", orphanPath, "HEAD"], false);
		const staleDir = join(paths.root, "worktrees", "t-unregistered");
		mkdirSync(staleDir, { recursive: true });
		writeFileSync(join(staleDir, "junk.txt"), "leftover\n");
		writeFileSync(join(paths.root, "worktree-index", "corrupt.json"), "{broken json");
		// Also create a non-steward/ user branch in the main repo to confirm that a forced cleanup never touches it by mistake.
		wt.git(dir, ["branch", "user-feature"], false);

		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const listed = runtime.worktreeList();
		expect(listed.some((r) => r.taskId === "t-normal"), "a normal worktree should be listed").toBeTruthy();
		expect(listed.some((r) => r.taskId === "t-orphan-dir" && r.branch === "steward/cleanup-fail"), `a orphan worktree on a non-standard branch should be found: ${JSON.stringify(listed)}`).toBeTruthy();
		expect(listed.some((r) => r.taskId === "t-unregistered"), `an unregistered leftover directory should be found: ${JSON.stringify(listed)}`).toBeTruthy();

		// 2) `/steward team clear` without --force still refuses deletion and hints at drop --all and team clear --force.
		const notes: string[] = [];
		let reset = false;
		await runStewardCommand(
			"team clear",
			stewardCommandDeps({ dir, runtime, notes, resetAll: () => { reset = true; } }),
		);
		expect(!reset && existsSync(normal.path) && existsSync(orphanPath), "a normal team clear must not delete directories awaiting acceptance").toBeTruthy();
		expect(notes.at(-1)?.includes("/steward worktree drop --all") && notes.at(-1)?.includes("/steward team clear --force"), `a normal team clear should point to the bulk-discard and forcible-clean-up commands: ${notes.at(-1)}`).toBeTruthy();

		// 3) `/steward worktree drop --all` cleans every isolated dir, steward/* branch, leftover dir and corrupt index in one go.
		notes.length = 0;
		await runStewardCommand("worktree drop --all", stewardCommandDeps({ dir, runtime, notes }));
		expect(worktreeArtifacts(dir).length, `after drop --all no isolated artifacts should remain: ${JSON.stringify(worktreeArtifacts(dir))}`).toBe(0);
		expect(!wt.git(dir, ["show-ref", "--verify", "--quiet", normal.branch]).ok, "a normal steward branch should be deleted").toBeTruthy();
		expect(!wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/steward/cleanup-fail"]).ok, "an orphan steward/* branch should be deleted").toBeTruthy();
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/user-feature"]).ok, "a user branch outside steward/ must never be deleted").toBeTruthy();

		// 4) Recreate an isolated dir and write a paused-task snapshot: `/steward team clear --force` must then wipe the isolated dir and the state dir after confirmation.
		const again = wt.createWorktree({ root: dir, taskId: "t-force-clear" });
		writeFileSync(paths.tasks, JSON.stringify({ version: 1, tasks: [{ taskId: "t-force-clear", target: "w1", text: "paused", sessionId: "s-old", createdAt: Date.now() }] }));
		notes.length = 0;
		await runStewardCommand(
			"team clear --force",
			stewardCommandDeps({ dir, runtime, notes, resetAll: () => { reset = true; } }),
		);
		expect(reset, `team clear --force should trigger resetAll: ${notes.join(" | ")}`).toBeTruthy();
		expect(!existsSync(again.path) && !existsSync(paths.root), `team clear --force should clear the isolated directories and the state directory: ${notes.join(" | ")}`).toBeTruthy();
		expect(!wt.git(dir, ["show-ref", "--verify", "--quiet", again.branch]).ok, "team clear --force should delete steward/* branches together with it").toBeTruthy();
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/user-feature"]).ok, "team clear --force still leaves user branches untouched").toBeTruthy();
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a single loadWorktrees call probes the Git root once and lists worktrees once", () => {
	const dir = freshRepo("wt-git-probe");
	const paths = stewardPaths(dir);
	try {
		const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
		const baseCommit = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const index = join(paths.root, "worktree-index");
		mkdirSync(index, { recursive: true });
		for (let i = 0; i < 20; i += 1) {
			const taskId = `t-git-probe-${i}`;
			writeFileSync(join(index, `${taskId}.json`), JSON.stringify({ taskId, base: "main", baseCommit, createdAt: 0 }));
		}
		const binDir = join(dir, ".git-probe-bin");
		const logPath = join(dir, ".git-probe.log");
		mkdirSync(binDir, { recursive: true });
		writeFileSync(join(binDir, "git"), "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$GIT_PROBE_LOG\"\nexec \"$GIT_PROBE_REAL\" \"$@\"\n");
		chmodSync(join(binDir, "git"), 0o755);
		writeFileSync(logPath, "");
		const previousPath = process.env.PATH;
		const previousLog = process.env.GIT_PROBE_LOG;
		const previousReal = process.env.GIT_PROBE_REAL;
		process.env.PATH = `${binDir}:${previousPath ?? ""}`;
		process.env.GIT_PROBE_LOG = logPath;
		process.env.GIT_PROBE_REAL = realGit;
		try {
			const records = wt.loadWorktrees(dir);
			const commands = readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean);
			const rootProbes = commands.filter((line) => line === "rev-parse --show-toplevel").length;
			const listProbes = commands.filter((line) => line === "worktree list --porcelain -z").length;
			expect(rootProbes, `even 20 index files must probe the Git root only once, actual ${rootProbes}: ${commands.join(" | ")}`).toBe(1);
			expect(listProbes, `a single loadWorktrees should enumerate worktrees only once, actual ${listProbes}: ${commands.join(" | ")}`).toBe(1);
			expect(records.length, `all 20 index records should be restored: ${records.length}`).toBe(20);
			expect(records.every((record) => record.stateRoot === dir), `the indexes should belong to the real repo root: ${JSON.stringify({ actual: records[0]?.stateRoot, expected: dir })}`).toBeTruthy();
		} finally {
			if (previousPath === undefined) delete process.env.PATH;
			else process.env.PATH = previousPath;
			if (previousLog === undefined) delete process.env.GIT_PROBE_LOG;
			else process.env.GIT_PROBE_LOG = previousLog;
			if (previousReal === undefined) delete process.env.GIT_PROBE_REAL;
			else process.env.GIT_PROBE_REAL = previousReal;
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: prune safely cleans up invalid/merged/missing directories and merged orphan branches while keeping uncommitted, unmerged and in-flight directories", async () => {
	const dir = freshRepo("wt-prune");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Yan", role: "worker", department: "core" },
		{ name: "w2", codename: "Qing", role: "worker", department: "core" },
	]);
	saveTeam(paths, team);

	// 1) An empty worktree (no changes at all) -> invalid, should be cleaned up
	const wtEmpty = wt.createWorktree({ root: dir, taskId: "t-empty", owner: "w1", department: "core" });
	// 2) A worktree with commits that are not merged yet -> valid, must be kept
	const wtCommitted = wt.createWorktree({ root: dir, taskId: "t-unmerged", owner: "w1", department: "core" });
	writeFileSync(join(wtCommitted.path, "README.md"), "committed change\n");
	wt.git(wtCommitted.path, ["add", "README.md"], false);
	wt.git(wtCommitted.path, ["commit", "-m", "work commit"], false);
	// 2b) Only empty commits (tree unchanged) -> still has exclusive commits, must be kept
	const wtEmptyCommit = wt.createWorktree({ root: dir, taskId: "t-empty-commit", owner: "w1", department: "core" });
	wt.git(wtEmptyCommit.path, ["commit", "--allow-empty", "-m", "empty work"], false);
	const wtDirty = wt.createWorktree({ root: dir, taskId: "t-dirty", owner: "w2", department: "core" });
	writeFileSync(join(wtDirty.path, "dirty.txt"), "uncommitted\n");
	// 4) Already merged (a real no-ff ancestor) but the dir lingers -> invalid, should be cleaned up
	const wtMerged = wt.createWorktree({ root: dir, taskId: "t-merged", owner: "w2", department: "core" });
	writeFileSync(join(wtMerged.path, "merged.txt"), "merged work\n");
	wt.git(wtMerged.path, ["add", "merged.txt"], false);
	wt.git(wtMerged.path, ["commit", "-m", "merged work"], false);
	const mergedRes = wt.mergeWorktree(wtMerged, { strategy: "no-ff" });
	expect(mergedRes.ok, `the prerequisite merge should succeed: ${JSON.stringify(mergedRes)}`).toBeTruthy();
	// 4b) Squash-integrated, but the commit is not an ancestor of the baseline: no provable commit relation, so keep it conservatively (never call it invalid from identical tree content)
	const wtSquashed = wt.createWorktree({ root: dir, taskId: "t-squash-merged", owner: "w1", department: "core" });
	writeFileSync(join(wtSquashed.path, "squashed.txt"), "squashed work\n");
	wt.git(wtSquashed.path, ["add", "squashed.txt"], false);
	wt.git(wtSquashed.path, ["commit", "-m", "squashed work"], false);
	const squashedRes = wt.mergeWorktree(wtSquashed);
	expect(squashedRes.ok && squashedRes.newCommit === true, `the prerequisite squash merge should succeed: ${JSON.stringify(squashedRes)}`).toBeTruthy();
	// 5) An in-flight task worktree -> still running even with no changes yet, must be kept
	const wtActive = wt.createWorktree({ root: dir, taskId: "t-inflight", owner: "w1", department: "core" });
	writeFileSync(
		paths.tasks,
		JSON.stringify({
			version: 2,
			tasks: [{
				taskId: "t-inflight",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "running task",
				state: "active",
				reportPath: __load1.reportFile(paths, "t-inflight", "w1"),
				createdAt: Date.now(),
				generation: 1,
				run: { sessionId: "s-live", sender: "boss", generation: 1, acceptedAt: Date.now() },
			}],
		}),
	);
	// 6) One merged orphan steward/* branch + one unmerged orphan steward/* branch + one orphan branch with only a squash record (not an ancestor)
	wt.git(dir, ["branch", "steward/orphan-merged", "HEAD"], false);
	wt.git(dir, ["branch", "steward/orphan-unmerged", wtCommitted.branch], false);
	wt.git(dir, ["branch", "steward/orphan-squash", wtSquashed.branch], false);
	// 7) The isolated dir was deleted abnormally but the unmerged commit is still on its branch: the index must be kept and the branch must not be cleaned
	const wtGone = wt.createWorktree({ root: dir, taskId: "t-gone", owner: "w2", department: "core" });
	writeFileSync(join(wtGone.path, "gone.txt"), "unmerged work\n");
	wt.git(wtGone.path, ["add", "gone.txt"], false);
	wt.git(wtGone.path, ["commit", "-m", "gone work"], false);
	rmSync(wtGone.path, { recursive: true, force: true });
	// 8) The isolated dir was deleted abnormally and the branch holds no unmerged commit: prune should delete the branch and reclaim the index
	const wtGoneEmpty = wt.createWorktree({ root: dir, taskId: "t-gone-empty", owner: "w2", department: "core" });
	rmSync(wtGoneEmpty.path, { recursive: true, force: true });
	// 9) A plain user worktree (under the repo root, outside the Steward state paths) got moved away: the public prune must not drop its registration
	const userCheckout = join(dir, "user-checkout");
	wt.git(dir, ["worktree", "add", "-q", "-b", "user-side", userCheckout, "HEAD"], false);
	rmSync(userCheckout, { recursive: true, force: true });

	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		expect(wt.inspectWorktreeValidity(wtEmpty).valid, "an empty worktree should be judged invalid").toBe(false);
		expect(wt.inspectWorktreeValidity(wtCommitted).valid, "a worktree with unmerged commits should be judged valid").toBe(true);
		expect(wt.inspectWorktreeValidity(wtDirty).valid, "a worktree with uncommitted changes should be judged valid").toBe(true);
		expect(wt.inspectWorktreeValidity(wtMerged).valid, "a merged worktree with no leftover changes should be judged invalid").toBe(false);
		// After a squash integration the branch commit is not an ancestor of the baseline: no provable commit relation, so keep it conservatively; an old record without `base` falls back to baseCommit.
		const squashedValidity = wt.inspectWorktreeValidity(wtSquashed);
		expect(squashedValidity.valid, `a squash-integrated branch must not be judged invalid just because the tree content matches: ${JSON.stringify(squashedValidity)}`).toBe(true);
		expect(squashedValidity.reason?.includes("not merged into the baseline"), `the conservative keep criterion must state that commits are still unmerged: ${squashedValidity.reason}`).toBeTruthy();
		// `base` is a new (required) field that old indexes lack: here it is explicitly stripped to mimic the site of an old record.
		const legacySquashed = { ...wtSquashed } as Partial<wt.WorktreeRecord>;
		legacySquashed.base = undefined;
		expect(wt.inspectWorktreeValidity(legacySquashed as wt.WorktreeRecord).valid, "when a legacy record lacks the baseline name it should fall back to the baseCommit criterion and keep it").toBe(true);
		const emptyCommitValidity = wt.inspectWorktreeValidity(wtEmptyCommit);
		expect(emptyCommitValidity.valid, `an empty commit is also unique history: ${JSON.stringify(emptyCommitValidity)}`).toBe(true);
		expect(emptyCommitValidity.reason?.includes("1 commit(s) are not merged into the baseline"), `the criterion must point out the one unmerged commit: ${emptyCommitValidity.reason}`).toBeTruthy();
		expect(!runtime.discardWorktree("t-squash-merged").ok && existsSync(wtSquashed.path), "a non-forced drop must not delete a squash-integrated unique history").toBeTruthy();

		const pruned = runtime.pruneWorktrees({ pruneOrphanBranches: true });
		expect(pruned.ok, `prune should succeed: ${pruned.message}`).toBeTruthy();
		expect(pruned.prunedIds.includes("t-empty") && pruned.prunedIds.includes("t-merged"), `empty and merged worktrees should be cleaned up: ${JSON.stringify(pruned)}`).toBeTruthy();
		expect(!pruned.prunedIds.includes("t-unmerged") && !pruned.prunedIds.includes("t-dirty") && !pruned.prunedIds.includes("t-inflight"), "valid and in-flight worktrees must not be cleaned up").toBeTruthy();
		expect(!pruned.prunedIds.includes("t-squash-merged") && existsSync(wtSquashed.path), "prune must not delete a squash-integrated unique history just because the tree content matches").toBeTruthy();
		expect(!pruned.prunedIds.includes("t-empty-commit") && existsSync(wtEmptyCommit.path), "prune must not delete the unique history left by an empty commit").toBeTruthy();
		expect(!existsSync(wtEmpty.path) && !existsSync(wtMerged.path), "cleaned-up worktree directories should be gone").toBeTruthy();
		expect(existsSync(wtCommitted.path) && existsSync(wtDirty.path) && existsSync(wtActive.path), "kept worktree directories must still be there").toBeTruthy();
		expect(!wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/steward/orphan-merged"]).ok, "a merged orphan steward branch should be cleaned up").toBeTruthy();
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/steward/orphan-unmerged"]).ok, "an unmerged orphan steward branch must never be deleted").toBeTruthy();
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/steward/orphan-squash"]).ok, "an orphan branch known only from a squash record is not an ancestor and must not be reclaimed").toBeTruthy();
		expect(!pruned.prunedIds.includes("t-gone") && runtime.worktreeOf("t-gone"), "the index of a worktree whose directory is gone but whose branch is unmerged must not be cleaned up").toBeTruthy();
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${wtGone.branch}`]).ok, "its unmerged temporary branch must be kept too").toBeTruthy();
		expect(pruned.prunedIds.includes("t-gone-empty") && !runtime.worktreeOf("t-gone-empty"), `an empty worktree whose directory is gone should be cleared together with its index: ${JSON.stringify(pruned)}`).toBeTruthy();
		expect(!wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${wtGoneEmpty.branch}`]).ok, "the temporary branch of an invalid worktree should be deleted with it").toBeTruthy();
		const registered = wt.git(dir, ["worktree", "list", "--porcelain"]).stdout;
		expect(registered.includes(userCheckout), "a public prune must not clear the registration of an ordinary user working tree that was moved elsewhere").toBeTruthy();
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/user-side"]).ok, "a user working tree's branch must not be dragged into it").toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: rework-directory registration and prune truly exclude each other (same runtime, no sessionId): a prior registration is kept, a prior clean-up/exclusive hold is refused explicitly with no ledger side effects", async () => {
	const dir = freshRepo("wt-prune-rework-race");
	const paths = stewardPaths(dir);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const store = __load2;
	const ledgerRow = (
		taskId: string,
		state: UnifiedTaskRecord["state"],
		claim?: { path: string; createdAt: number },
	): LedgerRow => ({
		taskId,
		target: "w1",
		assigner: "boss",
		assignerLabel: "boss",
		text: "re-registered rework",
		state,
		...(claim ? { worktreeClaim: { path: claim.path, createdAt: claim.createdAt } } : {}),
		reportPath: __load1.reportFile(paths, taskId, "w1"),
		createdAt: Date.now(),
	});
	let child: ChildProcess | undefined;
	try {
		mkdirSync(dirname(paths.tasks), { recursive: true });
		const wtRace = wt.createWorktree({ root: dir, taskId: "t-race-rework" });
		const wtGone = wt.createWorktree({ root: dir, taskId: "t-race-gone" });

		// Register first: prune has already read the task snapshots and only then, inside the filter callback, writes the rework registration (same runtime, no sessionId:
		// the ledger only holds state=active and has no run snapshot like the journal -- an implementation that only reads readTasks would miss it and delete the dir by mistake).
		let registerSideEffects = 0;
		const pruned = runtime.pruneWorktrees({
			pruneOrphanBranches: true,
			filter: (record) => {
				if (record.taskId !== "t-race-rework") return true;
				const guarded = runtime.withReusedWorktree("t-race-rework", wtRace, () => {
					registerSideEffects += 1;
					store.writeTaskLedger(paths, new Map([["t-race-rework", ledgerRow("t-race-rework", "active", wtRace)]]));
					return "registered";
				});
				expect(guarded.ok, `a prior registration must succeed: ${JSON.stringify(guarded)}`).toBe(true);
				return true;
			},
		});
		expect(registerSideEffects, "the registration callback must run exactly once").toBe(1);
		expect(pruned.ok, `prune should not fail: ${pruned.message}`).toBeTruthy();
		expect(!pruned.prunedIds.includes("t-race-rework"), `a rework directory registered after the snapshot must not be cleaned up: ${JSON.stringify(pruned)}`).toBeTruthy();
		expect(existsSync(wtRace.path), "the rework directory must be kept as-is, otherwise a later isolateFor reports that the original worktree no longer exists").toBeTruthy();
		expect(pruned.kept.some((item) => item.taskId === "t-race-rework" && item.reason === "the task is still running"), `the ledger should be re-read inside the exclusive lock and kept: ${JSON.stringify(pruned.kept)}`).toBeTruthy();

		// Clean up first: a plain prune already removed the empty dir and released the exclusive lock, so a late rework registration finds the index/dir gone -> refuses clearly,
		// and the registration callback must not run (no ledger write, no rework message).
		expect(pruned.prunedIds.includes("t-race-gone"), `an empty directory with no registration should be cleaned up first: ${JSON.stringify(pruned)}`).toBeTruthy();
		expect(!existsSync(wtGone.path), "the directory should already be gone after the clean-up phase").toBeTruthy();
		const registerAfterClean = runtime.withReusedWorktree("t-race-gone", wtGone, () => {
			registerSideEffects += 100;
			store.writeTaskLedger(paths, new Map([["t-race-gone", ledgerRow("t-race-gone", "active", wtGone)]]));
			return "registered";
		});
		expect(registerAfterClean.ok, `registering after the directory was cleaned up must be refused: ${JSON.stringify(registerAfterClean)}`).toBe(false);
		if (registerAfterClean.ok) throw new Error(`registering after the directory was cleaned up must be refused: ${JSON.stringify(registerAfterClean)}`);
		expect(registerAfterClean.reason.includes("is gone or was replaced"), `the refusal wording must explain that the directory is unreachable: ${registerAfterClean.reason}`).toBeTruthy();
		expect(registerSideEffects, "on refusal the registration callback must not run (no ledger/notification side effects)").toBe(1);
		expect(!store.readTaskLedger(paths).has("t-race-gone"), "on refusal no ledger entry may be written").toBeTruthy();

		// A dir held exclusively (acceptance/merge): the shared lock is refused on the spot (ProjectBusyError), likewise with zero side effects.
		const wtBusy = wt.createWorktree({ root: dir, taskId: "t-race-busy" });
		const busyLock = wt.worktreeLockFile(dir, "t-race-busy");
		const busySignal = join(dir, "busy-signal");
		const busyAck = join(dir, "busy-ack");
		const holder = spawnBusyLockProbe(busyLock, busySignal, busyAck);
		child = holder.child;
		await waitForChildFile(busySignal, holder.child, { label: "worktree exclusive lock holder" });
		const prunedBusy = runtime.pruneWorktrees();
		expect(existsSync(wtBusy.path), "a worktree under lock must be kept").toBeTruthy();
		expect(prunedBusy.kept.some((item) => item.taskId === "t-race-busy" && item.reason === "the isolation directory is in use or under review"), `a locked directory should be reported as kept because it is in use: ${JSON.stringify(prunedBusy.kept)}`).toBeTruthy();
		const registerBusy = runtime.withReusedWorktree("t-race-busy", wtBusy, () => {
			registerSideEffects += 1000;
			return "registered";
		});
		expect(registerBusy.ok, `registering an exclusively held directory must be refused: ${JSON.stringify(registerBusy)}`).toBe(false);
		if (registerBusy.ok) throw new Error(`registering an exclusively held directory must be refused: ${JSON.stringify(registerBusy)}`);
		expect(registerBusy.reason.includes("occupied by a merge, drop or review"), `the refusal wording must explain the occupancy: ${registerBusy.reason}`).toBeTruthy();
		expect(registerSideEffects, "on an exclusive refusal the registration callback must not run").toBe(1);
		writeFileSync(busyAck, "release");
		await holder.done;
		child = undefined;
	} finally {
		if (child?.exitCode === null) child.kill();
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: execution claims (run / worktreeClaim) uniformly block merge/drop/prune; queued rows are not protected by mistake, old active zombies can still be accepted, and closing the claim restores normal clean-up", async () => {
	const dir = freshRepo("wt-execution-claim");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Qing", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtime.pool.insert = async () => "";
	runtime.pool.say = async () => {};
	runtime.pool.runTask = async () => ({ status: "done", text: "rework completed" });
	runtime.start();
	const store = __load2;
	const journal = __load3;
	let child: ChildProcess | undefined;
	try {
		mkdirSync(dirname(paths.tasks), { recursive: true });
		const row = (taskId: string, extra: Partial<LedgerRow> = {}): LedgerRow => ({
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "execution-claim probe",
			state: "active",
			reportPath: __load1.reportFile(paths, taskId, "w1"),
			createdAt: Date.now(),
			...extra,
		});
		const writeRows = (...rows: LedgerRow[]): void =>
			store.writeTaskLedger(paths, new Map(rows.map((entry) => [entry.taskId, entry])));
		const readRow = (taskId: string): LedgerRow => {
			const found = store.readTaskLedger(paths).get(taskId);
			if (!found) throw new Error(`the ledger has no ${taskId}`);
			return found;
		};
		const seedCommit = (record: wt.WorktreeRecord): void => {
			// The earlier merge folds the seed file into the main branch and later worktrees branch from HEAD, so use a distinct file named after the task each time.
			writeFileSync(join(record.path, `${record.taskId}.txt`), "work\n");
			const added = wt.git(record.path, ["add", "-A"]);
			const committed = wt.git(record.path, ["commit", "-qm", "work"]);
			expect(added.ok && committed.ok, `seeding the commit failed: ${JSON.stringify({ added, committed, path: record.path })}`).toBeTruthy();
		};

		// 1) A rework registration without sessionId holds only worktreeClaim (no run): merge / drop / prune reject it with the same credential.
		const wtClaim = wt.createWorktree({ root: dir, taskId: "t-claim-nosession" });
		seedCommit(wtClaim);
		writeRows(row("t-claim-nosession", { worktreeClaim: { path: wtClaim.path, createdAt: wtClaim.createdAt } }));
		const merged = runtime.mergeWorktree("t-claim-nosession");
		expect(!merged.ok && merged.message.includes("not finished yet"), `with a claim present merge must be refused: ${merged.message}`).toBeTruthy();
		expect(merged.message.includes(wtClaim.path), `the refusal wording must name the directory still under claim: ${merged.message}`).toBeTruthy();
		const dropped = runtime.discardWorktree("t-claim-nosession");
		expect(!dropped.ok && dropped.message.includes("not finished yet"), `with a claim present drop must be refused: ${dropped.message}`).toBeTruthy();
		const prunedClaim = runtime.pruneWorktrees();
		expect(!prunedClaim.prunedIds.includes("t-claim-nosession") && existsSync(wtClaim.path), `a claimed directory must be kept by prune: ${JSON.stringify(prunedClaim)}`).toBeTruthy();
		expect(prunedClaim.kept.some((item) => item.taskId === "t-claim-nosession" && item.reason === "the task is still running"), `a claim should be reported as the task still running: ${JSON.stringify(prunedClaim.kept)}`).toBeTruthy();

		// Report/stop: the credential shares the run's lifetime (clearTaskRun), and once cleared the dir can be accepted normally.
		const claimRec = readRow("t-claim-nosession");
		expect(journal.clearTaskRun(claimRec), "the clean-up should also drop the directory claim").toBe(true);
		claimRec.state = "pending_review";
		writeRows(claimRec);
		const mergedAfterClear = runtime.mergeWorktree("t-claim-nosession");
		expect(mergedAfterClear.ok, `after clearing the claim merge should be allowed: ${mergedAfterClear.message}`).toBeTruthy();
		expect(!existsSync(wtClaim.path), "after a successful merge the directory should be finished off").toBeTruthy();

		// 1c) Crash recovery: a queued row with only worktreeClaim and no run has no session snapshot to re-deliver on restart;
		// resumeTasks must safely release the orphan claim, otherwise the dir stays blocked forever.
		const wtOrphanClaim = wt.createWorktree({ root: dir, taskId: "t-claim-orphan" });
		seedCommit(wtOrphanClaim);
		writeRows(
			row("t-claim-orphan", {
				state: "queued",
				worktreeClaim: { path: wtOrphanClaim.path, createdAt: wtOrphanClaim.createdAt },
			}),
		);
		const resumedOrphan = runtime.resumeTasks();
		expect(resumedOrphan, `a claim-only row without a session must not be re-dispatched by mistake: ${resumedOrphan}`).toBe(0);
		const orphanRec = readRow("t-claim-orphan");
		expect(orphanRec?.worktreeClaim, `after a restart an ownerless worktreeClaim must be released: ${JSON.stringify(orphanRec?.worktreeClaim)}`).toBe(undefined);
		const mergedOrphan = runtime.mergeWorktree("t-claim-orphan");
		expect(mergedOrphan.ok, `after releasing the ownerless claim merge must be allowed: ${mergedOrphan.message}`).toBeTruthy();
		expect(!existsSync(wtOrphanClaim.path), "after a successful merge the orphan directory should be finished off").toBeTruthy();

		// 1b) Real entry: a rework_task without sessionId must write the dir claim (not merely flip active with no credential).
		const wtReal = wt.createWorktree({ root: dir, taskId: "t-claim-real" });
		seedCommit(wtReal);
		const rptReal = __load1.reportFile(paths, "t-claim-real", "w1");
		writeRows(row("t-claim-real", { state: "pending_review", reportPath: rptReal }));
		mkdirSync(dirname(rptReal), { recursive: true });
		writeFileSync(rptReal, "- status: done\n- member: w1\n");
		const reworked = await runtime.reworkTask("boss", "t-claim-real", "continue fixing: add the evidence");
		expect(reworked.ok, `a rework without sessionId should register for real: ${JSON.stringify(reworked)}`).toBeTruthy();
		const realRec = readRow("t-claim-real");
		expect(realRec?.state === "active" && realRec.run === undefined, `a rework without sessionId must not leave a run snapshot behind: ${JSON.stringify(realRec?.run)}`).toBeTruthy();
		expect(realRec?.worktreeClaim?.path === wtReal.path && realRec.worktreeClaim.createdAt === wtReal.createdAt, `a rework without sessionId must write the directory claim: ${JSON.stringify(realRec?.worktreeClaim)}`).toBeTruthy();
		const mergedReal = runtime.mergeWorktree("t-claim-real");
		expect(!mergedReal.ok && mergedReal.message.includes("not finished yet"), `a claim registered through the real entrypoint must block merge: ${mergedReal.message}`).toBeTruthy();
		const prunedReal = runtime.pruneWorktrees();
		expect(!prunedReal.prunedIds.includes("t-claim-real") && existsSync(wtReal.path), `a claim registered through the real entrypoint must block prune: ${JSON.stringify(prunedReal)}`).toBeTruthy();
		const realCleared = readRow("t-claim-real");
		journal.clearTaskRun(realCleared);
		realCleared.state = "pending_review";
		writeRows(realCleared);
		const droppedReal = runtime.discardWorktree("t-claim-real", { force: true });
		expect(droppedReal.ok, `after clearing the claim an explicit force discard should be allowed: ${droppedReal.message}`).toBeTruthy();
		expect(!existsSync(wtReal.path), "after a successful drop the directory should be gone").toBeTruthy();

		// 2) The queued rows from 82e304c (run.reworkWorktree): the old predicate that only looked at state must neither let them through nor block cleanup forever.
		const wtQueued = wt.createWorktree({ root: dir, taskId: "t-claim-queued" });
		seedCommit(wtQueued);
		writeRows(
			row("t-claim-queued", {
				state: "queued",
				run: { sessionId: "s-queued", sender: "boss", generation: 1, acceptedAt: Date.now(), reworkWorktree: wtQueued },
			}),
		);
		const mergedQueued = runtime.mergeWorktree("t-claim-queued");
		expect(!mergedQueued.ok && mergedQueued.message.includes("not finished yet"), `a queued rework directory must not be merged: ${mergedQueued.message}`).toBeTruthy();
		const droppedQueued = runtime.discardWorktree("t-claim-queued");
		expect(!droppedQueued.ok && droppedQueued.message.includes("not finished yet"), `a queued rework directory must not be dropped: ${droppedQueued.message}`).toBeTruthy();
		const prunedQueued = runtime.pruneWorktrees();
		expect(!prunedQueued.prunedIds.includes("t-claim-queued") && existsSync(wtQueued.path), `a queued rework directory must be kept by prune: ${JSON.stringify(prunedQueued)}`).toBeTruthy();
		const queuedRec = readRow("t-claim-queued");
		journal.clearTaskRun(queuedRec);
		queuedRec.state = "pending_review";
		writeRows(queuedRec);
		const prunedQueuedAfter = runtime.pruneWorktrees();
		expect(prunedQueuedAfter.prunedIds.includes("t-claim-queued") ||
				prunedQueuedAfter.kept.find((item) => item.taskId === "t-claim-queued")?.reason.includes("not merged into the baseline") === true, `after clearing the claim a queued row must no longer be reported as 'task still running' (which would be a permanent zombie protection): ${JSON.stringify(prunedQueuedAfter)}`).toBeTruthy();
		expect(!prunedQueuedAfter.kept.some((item) => item.taskId === "t-claim-queued" && item.reason === "the task is still running"), `after clearing the claim the claim reason must not be used to keep it any more: ${JSON.stringify(prunedQueuedAfter.kept)}`).toBeTruthy();
		const droppedQueuedAfter = runtime.discardWorktree("t-claim-queued", { force: true });
		expect(droppedQueuedAfter.ok && !existsSync(wtQueued.path), `after clearing the claim an explicit force discard should be allowed: ${droppedQueuedAfter.message}`).toBeTruthy();

		// 3) An old active zombie (report failed, no run / no claim): it can be accepted directly and is no longer blocked forever by state===active.
		const wtZombieMerge = wt.createWorktree({ root: dir, taskId: "t-claim-zombie-merge" });
		seedCommit(wtZombieMerge);
		const rptZombieMerge = __load1.reportFile(paths, "t-claim-zombie-merge", "w1");
		writeRows(row("t-claim-zombie-merge", { reportPath: rptZombieMerge }));
		mkdirSync(dirname(rptZombieMerge), { recursive: true });
		writeFileSync(rptZombieMerge, "- status: failed\n- member: w1\n");
		const mergedZombie = runtime.mergeWorktree("t-claim-zombie-merge");
		expect(mergedZombie.ok, `an old active task without a claim must still be mergeable for acceptance: ${mergedZombie.message}`).toBeTruthy();
		const wtZombie = wt.createWorktree({ root: dir, taskId: "t-claim-zombie" });
		const rptZombie = __load1.reportFile(paths, "t-claim-zombie", "w1");
		writeRows(row("t-claim-zombie", { reportPath: rptZombie }));
		mkdirSync(dirname(rptZombie), { recursive: true });
		writeFileSync(rptZombie, "- status: failed\n- member: w1\n");
		const prunedZombie = runtime.pruneWorktrees();
		expect(prunedZombie.prunedIds.includes("t-claim-zombie") && !existsSync(wtZombie.path), `the zombie directory of an old active task without a claim should be cleaned up: ${JSON.stringify(prunedZombie)}`).toBeTruthy();

		// 4) In flight (R5: the member already works in the same dir, run.started.worktree): merge / drop refuse; the dir can be cleaned after reporting.
		const wtRunning = wt.createWorktree({ root: dir, taskId: "t-claim-running" });
		writeRows(
			row("t-claim-running", {
				state: "active",
				run: {
					sessionId: "s-running",
					sender: "boss",
					generation: 1,
					acceptedAt: Date.now(),
					started: { at: Date.now(), worktree: { path: wtRunning.path, createdAt: wtRunning.createdAt } },
				},
			}),
		);
		const mergedRunning = runtime.mergeWorktree("t-claim-running");
		expect(!mergedRunning.ok && mergedRunning.message.includes("not finished yet"), `an in-flight directory must not be merged: ${mergedRunning.message}`).toBeTruthy();
		const droppedRunning = runtime.discardWorktree("t-claim-running");
		expect(!droppedRunning.ok && droppedRunning.message.includes("not finished yet"), `an in-flight directory must not be dropped: ${droppedRunning.message}`).toBeTruthy();
		const prunedRunning = runtime.pruneWorktrees();
		expect(!prunedRunning.prunedIds.includes("t-claim-running") && existsSync(wtRunning.path), `an in-flight directory must be kept by prune: ${JSON.stringify(prunedRunning)}`).toBeTruthy();
		const runningRec = readRow("t-claim-running");
		journal.clearTaskRun(runningRec);
		runningRec.state = "pending_review";
		writeRows(runningRec);
		const prunedRunningAfter = runtime.pruneWorktrees();
		expect(!prunedRunningAfter.kept.some((item) => item.taskId === "t-claim-running" && item.reason === "the task is still running"), `after a failure/submission the claim is cleared and must not keep it forever with the claim reason: ${JSON.stringify(prunedRunningAfter.kept)}`).toBeTruthy();
		const droppedRunningAfter = existsSync(wtRunning.path)
			? runtime.discardWorktree("t-claim-running", { force: true })
			: { ok: prunedRunningAfter.prunedIds.includes("t-claim-running"), message: "prune already finished it off" };
		expect(droppedRunningAfter.ok && !existsSync(wtRunning.path), `after clearing the claim an explicit force discard should be allowed: ${droppedRunningAfter.message}`).toBeTruthy();

		// 5) Acceptance occupancy (another process holds the exclusive prune/merge lock): the merge / drop copy must name the occupancy instead of pretending it is a credential refusal.
		wt.createWorktree({ root: dir, taskId: "t-claim-busy" });
		const busyLock = wt.worktreeLockFile(dir, "t-claim-busy");
		const busySignal = join(dir, "claim-busy-signal");
		const busyAck = join(dir, "claim-busy-ack");
		const holder = spawnBusyLockProbe(busyLock, busySignal, busyAck);
		child = holder.child;
		await waitForChildFile(busySignal, holder.child, { label: "acceptance occupancy lock holder" });
		const mergedBusy = runtime.mergeWorktree("t-claim-busy");
		expect(!mergedBusy.ok && mergedBusy.message.includes("is in use or under review"), `while occupied the merge wording must point out the occupancy: ${mergedBusy.message}`).toBeTruthy();
		const droppedBusy = runtime.discardWorktree("t-claim-busy");
		expect(!droppedBusy.ok && droppedBusy.message.includes("is in use or under review"), `while occupied the drop wording must point out the occupancy: ${droppedBusy.message}`).toBeTruthy();
		writeFileSync(busyAck, "release");
		await holder.done;
		child = undefined;
	} finally {
		if (child?.exitCode === null) child.kill();
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: when the submission is registered but the report has not finished publishing (run not cleared yet) the claim refusal wording must be retryable instead of 'not finished'", async () => {
	const dir = freshRepo("wt-report-window-claim");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Qing", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const store = __load2;
	const taskId = "t-window-claim";
	const startedAt = Date.now();
	mkdirSync(dirname(paths.tasks), { recursive: true });
	const wtWindow = wt.createWorktree({ root: dir, taskId });
	// The real window: the member has reported (ledger `pending_review` + `reportedDone` + `lastReportText`) while the report publish wrap-up (rename + run removal)
	// has not happened yet (it may be going on in another front end), so the run is still on disk and the report file does not exist yet.
	writeFileSync(join(wtWindow.path, `${taskId}.txt`), "work\n");
	wt.git(wtWindow.path, ["add", "-A"], false);
	wt.git(wtWindow.path, ["commit", "-qm", "work"], false);
	store.writeTaskLedger(paths, new Map([[
		taskId,
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "window task",
			state: "active",
			reportPath: __load1.reportFile(paths, taskId, "w1"),
			createdAt: startedAt,
			generation: 1,
			run: { sessionId: "sess-old-front", sender: "boss", generation: 1, acceptedAt: startedAt, started: { at: startedAt } },
		},
	]]));
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtime.pool.insert = async () => "";
	runtime.pool.say = async () => {};
	runtime.pool.runTask = async () => ({ status: "done", text: "window task" });
	runtime.start();
	try {
		const member = runtime.team.members.w1;
		if (!member) throw new Error("precondition: the team should have the member w1");
		// 1) Report registration (real entry): write state=pending_review / reportedDone=true / lastReportText under the runtime-delivery lock without touching the run.
		internals(runtime).delivery.deliverReport(member, {
			kind: "report",
			generation: 1,
			escalate: false,
			reportKind: "done",
			taskId,
			text: "Conclusion: window delivery completed",
		});
		// 2) Deliberately skip `settleDeliveredReport` here: the report has not been renamed onto disk yet, exactly the instant of "report registered, wrap-up unfinished".
		const windowRow = store.readTaskLedger(paths).get(taskId);
		expect(windowRow?.state === "pending_review" && windowRow.reportedDone === true, `precondition: the ledger must already carry the submission: ${JSON.stringify(windowRow)}`).toBeTruthy();
		expect(windowRow?.run, "precondition: submission registration does not drop run, only the publication clean-up does (so run must still be there inside the window)").not.toBe(undefined);
		expect(!existsSync(__load1.reportFile(paths, taskId, "w1")), "precondition: the report is not published to disk yet").toBeTruthy();

		// Credential gate: this is a retryable transient window, so never answer "the task is not finished yet ... resume the original session to continue" and make people think they must re-run.
		const droppedWindow = runtime.discardWorktree(taskId);
		expect(!droppedWindow.ok, `drop must still be refused while the report is unpublished: ${droppedWindow.message}`).toBeTruthy();
		expect(droppedWindow.message.includes("is being published") && droppedWindow.message.includes("Retry the review/clean-up shortly"), `a leftover run on a submitted row must yield the retryable wording: ${droppedWindow.message}`).toBeTruthy();
		expect(!droppedWindow.message.includes("not finished yet"), `the retryable window must not be worded as 'not finished yet': ${droppedWindow.message}`).toBeTruthy();
		const mergedWindow = runtime.mergeWorktree(taskId);
		expect(!mergedWindow.ok, `merge must still be refused while the report is unpublished: ${mergedWindow.message}`).toBeTruthy();
		expect(mergedWindow.message.includes("is being published") && mergedWindow.message.includes("Retry the review/clean-up shortly"), `merge must give the retryable wording inside the publication window too: ${mergedWindow.message}`).toBeTruthy();
		expect(existsSync(wtWindow.path), "a refusal inside the window must not dismantle the directory first (the scene must survive a retry)").toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: after the isolated directory was deleted abnormally drop/prune can still finish it off without being stuck on 'used by worktree'", () => {
	const dir = freshRepo("wt-gone-dir");
	try {
		const gone = wt.createWorktree({ root: dir, taskId: "t-gone-direct" });
		writeFileSync(join(gone.path, "deliverable.txt"), "work\n");
		wt.git(gone.path, ["add", "-A"], false);
		wt.git(gone.path, ["commit", "-qm", "work"], false);
		const live = wt.createWorktree({ root: dir, taskId: "t-live-direct" });
		// Another unrelated checkout was also moved away with its registration still present: dropping the target must not clean it up along the way
		const bystander = wt.createWorktree({ root: dir, taskId: "t-bystander-direct" });
		rmSync(bystander.path, { recursive: true, force: true });
		rmSync(gone.path, { recursive: true, force: true });
		expect(wt.inspectWorktreeValidity(gone).valid, "a leftover branch with unmerged commits should still be judged valid").toBeTruthy();
		// A structured baseline verdict: when the dir is gone and the baseline is unknown it must set unknownBaseline explicitly, not just rely on the reason copy.
		const unknownBaselineGone = wt.inspectWorktreeValidity({ ...gone, base: "", baseCommit: undefined });
		expect(
			unknownBaselineGone.exists === false && unknownBaselineGone.unknownBaseline === true,
			`a vanished directory with an unknown baseline should set unknownBaseline: ${JSON.stringify(unknownBaselineGone)}`,
		).toBeTruthy();
		const dropped = wt.removeWorktree(gone);
		expect(
			!wt.inspectWorktreeValidity(gone).unknownBaseline && !wt.inspectWorktreeValidity(live).unknownBaseline,
			"valid/invalid branches with a known baseline must not set unknownBaseline by mistake",
		).toBeTruthy();
		expect(dropped.ok, `after the directory disappeared the branch should still be deletable to finish it off: ${dropped.reason}`).toBeTruthy();
		expect(!wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${gone.branch}`]).ok, "the leftover steward branch should be deleted").toBeTruthy();
		expect(!existsSync(join(dir, ".pi/steward/worktree-index/t-gone-direct.json")), "the index file should be reclaimed").toBeTruthy();
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${live.branch}`]).ok && existsSync(live.path), "another live worktree must not be affected").toBeTruthy();
		const registered = wt.git(dir, ["worktree", "list", "--porcelain"]).stdout;
		expect(!registered.includes(gone.path), "the unreachable target registration should be removed precisely").toBeTruthy();
		expect(registered.includes(bystander.path), "registrations of unrelated unreachable worktrees must never be cleared along with it").toBeTruthy();
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${bystander.branch}`]).ok, "the branches of unrelated unreachable worktrees must be kept too").toBeTruthy();
		wt.git(dir, ["worktree", "remove", "--force", bystander.path], false);
		wt.git(dir, ["branch", "-D", bystander.branch], false);

		const empty = wt.createWorktree({ root: dir, taskId: "t-gone-empty-direct" });
		rmSync(empty.path, { recursive: true, force: true });
		expect(wt.inspectWorktreeValidity(empty).valid, "an empty one whose directory is gone should be judged invalid").toBe(false);
		const cleaned = wt.removeWorktree(empty, { force: true });
		expect(cleaned.ok && !wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${empty.branch}`]).ok, `prune must be able to finish it off along the force path too: ${cleaned.reason}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: cleaning up invalid indexes keeps the recovery clue as long as a temporary branch remains", () => {
	const dir = freshRepo("wt-orphan-index");
	try {
		const orphan = wt.createWorktree({ root: dir, taskId: "t-orphan-index" });
		writeFileSync(join(orphan.path, "lost.txt"), "unmerged work\n");
		wt.git(orphan.path, ["add", "-A"], false);
		wt.git(orphan.path, ["commit", "-qm", "work"], false);
		rmSync(orphan.path, { recursive: true, force: true });
		wt.pruneStaleWorktreeArtifacts(dir);
		expect(wt.loadWorktrees(dir).some((r) => r.taskId === "t-orphan-index"), "the index must not be deleted while the branch is still there (otherwise the task id and baseline are lost)").toBeTruthy();
		expect(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${orphan.branch}`]).ok, "an unmerged branch must be kept").toBeTruthy();
		const loaded = wt.loadWorktrees(dir).find((r) => r.taskId === "t-orphan-index");
		if (!loaded) throw new Error("the index must be kept while the branch is still there");
		expect(wt.removeWorktree(loaded).ok, "the kept index can still drive the drop clean-up").toBeTruthy();
		expect(!existsSync(join(dir, ".pi/steward/worktree-index/t-orphan-index.json")), "after the branch is deleted the index should be reclaimed").toBeTruthy();

		// An adjacent path: the branch no longer exists and the index is pure garbage, so it should still be cleaned
		const dead = wt.createWorktree({ root: dir, taskId: "t-dead-index" });
		rmSync(dead.path, { recursive: true, force: true });
		wt.git(dir, ["worktree", "prune"], false);
		wt.git(dir, ["branch", "-D", dead.branch], false);
		wt.pruneStaleWorktreeArtifacts(dir);
		expect(!existsSync(join(dir, ".pi/steward/worktree-index/t-dead-index.json")), "an invalid index with no branch and no directory should be cleared").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: closing or cancelling a task through finish_task points out how to handle and clean up invalid/unmerged worktrees", async () => {
	const dir = freshRepo("wt-finish-hint");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Zhou", role: "manager", department: "core" },
		{ name: "w1", codename: "Yan", role: "worker", department: "core" },
	]);
	saveTeam(paths, team);

	const runtime = new StewardRuntime({ cwd: dir, sessionId: "sess-fin-hint", deliverToBoss: () => {} });
	runtime.pool.insert = async () => "";
	runtime.pool.say = async () => {};
	try {
		runtime.start();
		// 1) An invalid (empty-change) worktree: finish_task(done) states clearly that it is invalid and asks for drop / prune cleanup
		const emptyWt = wt.createWorktree({ root: dir, taskId: "t-fin-empty", owner: "w1", department: "core", assigner: "m1" });
		internals(runtime).tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-fin-empty", {
				taskId: "t-fin-empty",
				target: "w1",
				assigner: "m1",
				assignerLabel: "Zhou",
				assignerDepartment: "core",
				text: "empty task",
				state: "pending_review",
				worktreeBranch: emptyWt.branch,
				reportPath: __load1.reportFile(paths, "t-fin-empty", "w1"),
				createdAt: Date.now(),
			});
			markDirty();
		});
		const emptyRes = await runtime.finishTask("m1", "t-fin-empty");
		expect(emptyRes.ok && emptyRes.message.includes("is invalid") && emptyRes.message.includes('action: "drop"') && emptyRes.message.includes('action: "prune"'), `closing an invalid worktree should point out the clean-up: ${JSON.stringify(emptyRes)}`).toBeTruthy();

		// 2) A worktree still holding unmerged changes: on a manager settle it points at reporting to boss for merge or discarding, on a boss settle it points at show/merge/drop
		const validWt = wt.createWorktree({ root: dir, taskId: "t-fin-valid", owner: "w1", department: "core", assigner: "m1" });
		writeFileSync(join(validWt.path, "README.md"), "changes pending merge\n");
		internals(runtime).tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-fin-valid", {
				taskId: "t-fin-valid",
				target: "w1",
				assigner: "m1",
				assignerLabel: "Zhou",
				assignerDepartment: "core",
				text: "valid isolated task",
				state: "pending_review",
				worktreeBranch: validWt.branch,
				reportPath: __load1.reportFile(paths, "t-fin-valid", "w1"),
				createdAt: Date.now(),
			});
			markDirty();
		});
		const validMgrRes = await runtime.finishTask("m1", "t-fin-valid");
		expect(validMgrRes.ok && validMgrRes.message.includes("there are uncommitted changes") && validMgrRes.message.includes("boss"), `a manager closing a valid worktree should be told to report it to boss for merging: ${JSON.stringify(validMgrRes)}`).toBeTruthy();

		// 3) Cancelling a task with valid changes (boss side): it hints at drop cleanup after confirming the discard
		const cancelWt = wt.createWorktree({ root: dir, taskId: "t-fin-cancel", owner: "w1", department: "core", assigner: "boss" });
		writeFileSync(join(cancelWt.path, "README.md"), "changes before cancelling\n");
		internals(runtime).tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-fin-cancel", {
				taskId: "t-fin-cancel",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "cancelled task",
				state: "pending_review",
				worktreeBranch: cancelWt.branch,
				reportPath: __load1.reportFile(paths, "t-fin-cancel", "w1"),
				createdAt: Date.now(),
			});
			markDirty();
		});
		const cancelRes = await runtime.finishTask("boss", "t-fin-cancel", { outcome: "cancelled" });
		expect(cancelRes.ok && cancelRes.message.includes("was cancelled") && cancelRes.message.includes('action: "drop"'), `closing a cancelled isolated task should point out the clean-up: ${JSON.stringify(cancelRes)}`).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: baseline history rewrite does not lock an untouched worktree (HEAD === baseCommit), while real local commits remain protected; custom merge message is reused for auto-snapshot", () => {
	const dir = freshRepo("wt-rewrite-and-msg");
	try {
		// Make an extra baseline commit so amending it diverges from the created worktrees' baseCommit.
		writeFileSync(join(dir, "base.txt"), "v1\n");
		wt.git(dir, ["add", "base.txt"], false);
		wt.git(dir, ["commit", "-qm", "base v1"], false);

		const untouched = wt.createWorktree({ root: dir, taskId: "t-untouched-rewrite" });
		const withCommit = wt.createWorktree({ root: dir, taskId: "t-committed-rewrite" });
		writeFileSync(join(withCommit.path, "member.txt"), "real work\n");
		wt.git(withCommit.path, ["add", "member.txt"], false);
		wt.git(withCommit.path, ["commit", "-qm", "feat: member work"], false);

		// Rewrite baseline history (amend base commit) so the original baseCommit is no longer an ancestor of HEAD.
		writeFileSync(join(dir, "base.txt"), "v1-amended\n");
		wt.git(dir, ["add", "base.txt"], false);
		wt.git(dir, ["commit", "--amend", "-qm", "base v1 amended"], false);

		// 1) Untouched worktree (HEAD === baseCommit, clean tree) must be recognized as having 0 commits of its own and droppable without force.
		const untouchedValidity = wt.inspectWorktreeValidity(untouched);
		expect(untouchedValidity.valid, `untouched worktree after baseline rewrite should be droppable: ${JSON.stringify(untouchedValidity)}`).toBe(false);
		expect(untouchedValidity.aheadCommits).toBe(0);
		expect(wt.removeWorktree(untouched).ok).toBe(true);

		// 2) Worktree with a real member commit must still be protected as valid: true.
		const committedValidity = wt.inspectWorktreeValidity(withCommit);
		expect(committedValidity.valid, `worktree with real commit must remain protected: ${JSON.stringify(committedValidity)}`).toBe(true);
		expect(committedValidity.aheadCommits).toBeGreaterThan(0);
		wt.removeWorktree(withCommit, { force: true });

		// 3) Auto-snapshot commit during mergeWorktree reuses custom `message` when provided.
		const snapWt = wt.createWorktree({ root: dir, taskId: "t-semantic-snap" });
		writeFileSync(join(snapWt.path, "snap.txt"), "semantic\n");
		const merged = wt.mergeWorktree(snapWt, { strategy: "no-ff", message: "feat(i18n): semantic auto-snapshot" });
		expect(merged.ok, `merge should succeed: ${merged.reason}`).toBe(true);
		const secondParentSubject = wt.git(dir, ["log", "-1", "--format=%s", "HEAD^2"]).stdout.trim();
		expect(secondParentSubject).toBe("feat(i18n): semantic auto-snapshot");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
