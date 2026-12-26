import { expect, it } from "vitest";
import * as __load3 from "../../src/project/lock.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import * as __load0 from "../../src/rack/rack-protocol.ts";
import * as __load4 from "../../src/rack/worktree-guard.ts";
import * as __load1 from "../../src/team/authz.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import * as __load2 from "../../src/tools/member/worktree.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { ackSeize, claimPath, freshRepo, SEIZE_GATE_BUDGET_MS, spawnPruneProbe, TOOL_CTX, waitForChildFile } from "./_worktree-fixture.ts";
import type { RackEvent } from "../../src/rack/rack-protocol.ts";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { StewardRuntime } from "../../src/workflow/runtime.ts";

it("worktree: the manager worktree tool supports this department's init/merge/sync/list/show/drop/prune, and strictly forbids cross-department, boss-direct, unknown ownership or unauthorized merges into the root main branch", async () => {
	const { ROLE_TOOLS, toolsForRole } = __load0;
	const { authorize } = __load1;
	const { createMemberWorktreeTool } = __load2;

	// 1) Tool list and parameter-schema guard: managers get full department worktree controls, workers get constrained self-service scratch controls, and read-only roles never get worktree.
	expect(toolsForRole("manager").includes("worktree"), "a manager should own the worktree tool").toBeTruthy();
	expect(toolsForRole("worker").includes("worktree"), "a worker should own the constrained self-service worktree tool").toBeTruthy();
	for (const role of ["reviewer", "explorer"] as const) {
		expect(!ROLE_TOOLS[role].includes("worktree"), `${role} should not own the worktree tool`).toBeTruthy();
	}
	const emitted: RackEvent[] = [];
	const tool = createMemberWorktreeTool(1, "manager", (ev) => {
		emitted.push(ev);
		return true;
	});
	const schemaText = JSON.stringify(tool.parameters);
	for (const action of ["list", "show", "init", "merge", "sync", "drop", "prune"]) {
		expect(schemaText.includes(`"${action}"`), `the manager worktree tool schema should include ${action}: ${schemaText}`).toBeTruthy();
	}
	expect(
		tool.description.includes("drop") && tool.description.includes("merge") && tool.description.includes("sync"),
		"the tool description should state merge, sync and the prohibition on deleting valid worktrees by mistake",
	).toBeTruthy();
	const badShow = await tool.execute("wt-1", { action: "show" }, undefined, undefined, TOOL_CTX);
	expect(badShow.isError, "show should be refused when taskId is missing").toBe(true);
	const badMerge = await tool.execute("wt-1b", { action: "merge" }, undefined, undefined, TOOL_CTX);
	expect(badMerge.isError, "merge should be refused when taskId is missing").toBe(true);
	const okPrune = await tool.execute("wt-2", { action: "prune" }, undefined, undefined, TOOL_CTX);
	const pruneEvent = emitted.find((event) => event.kind === "worktree");
	expect(!okPrune.isError && pruneEvent?.action === "prune", "prune should emit a worktree event").toBeTruthy();

	// 2) Runtime permissions: the core manager m_core may only list/show/drop/prune its own department, while docs / direct / unknown ownership are all refused.
	const dir = freshRepo("wt-mgr-authz");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m_core", codename: "Zhou", role: "manager", department: "core" },
		{ name: "w_core", codename: "Yan", role: "worker", department: "core" },
		{ name: "m_docs", codename: "Mo", role: "manager", department: "docs" },
		{ name: "w_docs", codename: "Man", role: "worker", department: "docs" },
		{ name: "w_direct", codename: "Blunt", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	expect(authorize(team, { from: "w_core", action: "worktree", department: "core" }).ok, "a non-manager must not operate worktrees").toBe(false);
	expect(authorize(team, { from: "m_core", action: "worktree", department: undefined }).ok, "a worktree with unknown ownership must be refused").toBe(false);
	expect(authorize(team, { from: "m_core", action: "worktree", department: "" }).ok, "a manager must be refused access to boss-direct worktrees").toBe(false);
	expect(authorize(team, { from: "m_core", action: "worktree", department: "docs" }).ok, "a manager must be refused access to cross-department worktrees").toBe(false);
	expect(authorize(team, { from: "m_core", action: "worktree", department: "core" }).ok, "a manager should be allowed access to this department's worktrees").toBe(true);

	const wtCoreEmpty = wt.createWorktree({ root: dir, taskId: "t-core-empty", owner: "w_core", department: "core" });
	const wtCoreDirty = wt.createWorktree({ root: dir, taskId: "t-core-dirty", owner: "w_core", department: "core" });
	writeFileSync(join(wtCoreDirty.path, "README.md"), "core dirty\n");
	const wtDocs = wt.createWorktree({ root: dir, taskId: "t-docs-1", owner: "w_docs", department: "docs" });
	writeFileSync(join(wtDocs.path, "README.md"), "docs dirty\n");
	const wtDirect = wt.createWorktree({ root: dir, taskId: "t-direct-1", owner: "w_direct", department: "" });
	const wtUnknown = wt.createWorktree({ root: dir, taskId: "t-unknown-1" });

	type WtPayload = { action: Extract<RackEvent, { kind: "worktree" }>["action"]; taskId?: string };
	const replies: Array<{ name: string; text: string }> = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	runtime.pool.insert = async (name, text) => {
		replies.push({ name, text: String(text) });
		return "";
	};
	try {
		runtime.start();
		const sendWt = async (sender: string, payload: WtPayload) => {
			replies.length = 0;
			for (const handler of runtime.pool.eventHandlers) {
				handler(sender, { kind: "worktree", generation: 1, requestId: `r-${payload.action}`, ...payload });
			}
			await new Promise<void>((resolve) => setImmediate(() => resolve()));
			await new Promise<void>((resolve) => setTimeout(() => resolve(), 20));
			return replies.map((r) => r.text).join("\n");
		};

		const deniedManagerCreate = await sendWt("m_core", { action: "create" });
		expect(deniedManagerCreate).toContain("Refused: managers use worktree({ action: \"init\" })");
		expect(deniedManagerCreate).toContain("create_wf for isolated worker checkouts");
		expect(deniedManagerCreate, "manager worktree refusal must not reference removed tools").not.toMatch(
			/\b(?:create_task|finish_task|update_task)\b/,
		);

		const listed = await sendWt("m_core", { action: "list" });
		expect(listed.includes("t-core-empty") && listed.includes("t-core-dirty"), `a department list should see this department's entries: ${listed}`).toBeTruthy();
		expect(!listed.includes("t-docs-1") && !listed.includes("t-direct-1") && !listed.includes("t-unknown-1"), `a department list must not leak other departments'/boss-direct/unknown entries: ${listed}`).toBeTruthy();

		const deniedDocs = await sendWt("m_core", { action: "drop", taskId: "t-docs-1" });
		expect(deniedDocs.includes("Refused") && existsSync(wtDocs.path), `a cross-department drop must be refused and keep the directory: ${deniedDocs}`).toBeTruthy();

		const deniedDirect = await sendWt("m_core", { action: "show", taskId: "t-direct-1" });
		expect(deniedDirect.includes("Refused"), `showing a boss-direct worktree must be refused: ${deniedDirect}`).toBeTruthy();

		const deniedUnknown = await sendWt("m_core", { action: "drop", taskId: "t-unknown-1" });
		expect(deniedUnknown.includes("Refused") && existsSync(wtUnknown.path), `dropping an unknown-ownership worktree must be conservatively refused: ${deniedUnknown}`).toBeTruthy();

		const pruned = await sendWt("m_core", { action: "prune" });
		expect(pruned.includes("t-core-empty") && !existsSync(wtCoreEmpty.path), `this department's prune should clean this department's invalid entries: ${pruned}`).toBeTruthy();
		expect(existsSync(wtCoreDirty.path) && existsSync(wtDirect.path) && existsSync(wtUnknown.path), "this department's valid entries plus other departments'/boss-direct/unknown entries must stay intact").toBeTruthy();

		const shown = await sendWt("m_core", { action: "show", taskId: "t-core-dirty" });
		expect(shown.includes("core dirty"), `this department's show should return the diff: ${shown}`).toBeTruthy();

		// A manager without force: dropping its own department's worktree that still has uncommitted changes must be blocked outright and keep the site; an already invalid (clean / no unmerged commits) department worktree can be dropped normally.
		const deniedDirtyDrop = await sendWt("m_core", { action: "drop", taskId: "t-core-dirty" });
		expect(deniedDirtyDrop.includes("refusing to drop") && existsSync(wtCoreDirty.path), `a manager dropping a worktree with uncommitted changes must be hard-blocked against accidental deletion: ${deniedDirtyDrop}`).toBeTruthy();
		const wtCoreClean = wt.createWorktree({ root: dir, taskId: "t-core-clean", owner: "w_core", department: "core" });
		const droppedClean = await sendWt("m_core", { action: "drop", taskId: "t-core-clean" });
		expect(droppedClean.includes("dropped the isolated checkout") && !existsSync(wtCoreClean.path), `a manager should be allowed to drop this department's invalid worktree: ${droppedClean}`).toBeTruthy();
		// Only an explicit boss force may discard a worktree holding uncommitted changes.
		const bossForced = runtime.discardWorktree("t-core-dirty", { force: true });
		expect(bossForced.ok && !existsSync(wtCoreDirty.path), `a boss explicit force drop should succeed: ${bossForced.message}`).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: cleaning up a checkout reclaims its lock file, and prune sweeps historical stale worktree locks while keeping in-use and resident locks", async () => {
	const { acquireProjectLock } = __load3;
	const dir = freshRepo("wt-lock-cleanup");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m_core", codename: "Zhou", role: "manager", department: "core" },
		{ name: "w_core", codename: "Yan", role: "worker", department: "core" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		// 1) Build a resident lock, a session lock, a stale orphan lock from history and a shared-lock-without-dir lock.
		mkdirSync(paths.locks, { recursive: true });
		const stateLock = join(paths.locks, "state.sqlite");
		const historyLock = join(paths.locks, "task-history.sqlite");
		const sessionLock = join(paths.locks, "session-old-sess.sqlite");
		const orphanLock = join(paths.locks, "worktree-old-orphan.sqlite");
		const busyNoDirLock = wt.worktreeLockFile(dir, "t-busy-nodir");
		for (const p of [stateLock, historyLock, sessionLock, orphanLock, busyNoDirLock]) {
			writeFileSync(p, "");
		}
		const releaseBusy = acquireProjectLock(busyNoDirLock, "shared");

		try {
			// 2) Create two worktrees and drop the matching worktree lock files by hand: after the drop the matching lock must vanish at once.
			const wtDrop = wt.createWorktree({ root: dir, taskId: "t-drop-lock", owner: "w_core", department: "core" });
			const dropLock = wt.worktreeLockFile(dir, "t-drop-lock");
			writeFileSync(dropLock, "");

			const wtDirty = wt.createWorktree({ root: dir, taskId: "t-keep-dirty", owner: "w_core", department: "core" });
			writeFileSync(join(wtDirty.path, "README.md"), "keep me\n");
			const dirtyLock = wt.worktreeLockFile(dir, "t-keep-dirty");
			writeFileSync(dirtyLock, "");

			const dropped = rt.discardWorktree("t-drop-lock");
			expect(dropped.ok && !existsSync(wtDrop.path), `discardWorktree should clean up the directory: ${dropped.message}`).toBeTruthy();
			expect(!existsSync(dropLock), `after discardWorktree completes the lock file should be reclaimed: ${dropLock}`).toBeTruthy();

			// 3) A filtered partial prune (simulating a manager cleaning only its own department) must not overreach and sweep other stale historical locks.
			const wtDeptEmpty = wt.createWorktree({ root: dir, taskId: "t-dept-empty", owner: "w_core", department: "core" });
			const deptLock = wt.worktreeLockFile(dir, "t-dept-empty");
			writeFileSync(deptLock, "");
			const scopedPrune = rt.pruneWorktrees({ filter: (r) => r.department === "core" });
			expect(scopedPrune.ok && scopedPrune.prunedLocks.includes("worktree-t-dept-empty.sqlite"), `a scoped prune should report the reclaimed locks: ${JSON.stringify(scopedPrune)}`).toBeTruthy();
			expect(!existsSync(wtDeptEmpty.path) && !existsSync(deptLock), "a scoped prune should also reclaim the lock of this department's deleted worktree").toBeTruthy();
			expect(existsSync(orphanLock), "a scoped prune must not sweep other global stale worktree locks").toBeTruthy();

			// 4) A global prune sweeps orphan stale locks but must keep in-use / held / resident / session locks.
			const pruned = rt.pruneWorktrees({ pruneOrphanBranches: true });
			expect(pruned.ok && pruned.prunedLocks.includes("worktree-old-orphan.sqlite"), `a global prune should reclaim historical stale locks: ${JSON.stringify(pruned)}`).toBeTruthy();
			expect(!existsSync(orphanLock), "a historical stale worktree lock should be deleted").toBeTruthy();
			expect(existsSync(dirtyLock), "a lock file that still has a valid worktree must be kept").toBeTruthy();
			expect(existsSync(busyNoDirLock), "a worktree lock still holding a shared lock in another process must be kept").toBeTruthy();
			expect(existsSync(stateLock) && existsSync(historyLock) && existsSync(sessionLock), "state/task-history/session locks must never be deleted").toBeTruthy();
		} finally {
			releaseBusy();
		}
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: git stash is hard-blocked inside the isolated directory (including chained/option/subshell variants) without false-blocking ordinary commands or the main repo", async () => {
	const {
		WORKTREE_STASH_BLOCK_REASON,
		checkWorktreeToolCall,
		containsGitStashCommand,
		isIsolatedWorktreeDir,
	} = __load4;

	// 1) Every git stash form that should be intercepted
	const blocked = [
		"git stash",
		"git stash push -m 'wip'",
		"git stash save",
		"git stash pop",
		"git stash apply stash@{0}",
		"git stash drop",
		"git stash clear",
		"git stash list",
		"git -C /tmp/wt --no-pager stash pop",
		"/usr/bin/git -c user.name=a --git-dir=/tmp/repo/.git stash",
		"FOO=1 env git stash",
		"timeout 10 git stash pop",
		"pnpm unit && git stash",
		"echo hi; git stash pop",
		"git diff || git stash",
		"echo ok\ngit stash push -u\npnpm unit",
		"echo $(git stash list)",
		"echo `git stash`",
		'bash -c "git stash pop"',
		"sh -lc 'git -C . stash'",
		'(git stash)',
		// Quoted fragments split the subcommand text; the shell still executes `git stash`, so these must be blocked too.
		"git 'st'ash",
		'git "st"ash',
		"git st'ash'",
		"git st\"a\"sh pop",
		"git st\\ash",
	];
	for (const cmd of blocked) {
		expect(containsGitStashCommand(cmd), `a git stash command must be blocked: ${cmd}`).toBe(true);
	}

	// 2) Safe commands, and commands where stash only appears in a comment/string, must never be intercepted
	const allowed = [
		"git status",
		"git diff",
		"git archive HEAD | tar -x -C /tmp/baseline",
		"git diff > /tmp/my.patch && git apply /tmp/my.patch",
		'git log --grep="stash"',
		"git diff src/stash.ts",
		"git checkout -- src/stash.ts",
		'echo "do not use git stash in worktrees"',
		'rg "git stash" src/',
		"# git stash is forbidden\ngit status",
		"pnpm check",
		// Stash split into separate shell words or only inside quotes is not a git stash invocation.
		"git 'st' 'ash'",
		"echo 'git st'ash'",
	];
	for (const cmd of allowed) {
		expect(containsGitStashCommand(cmd), `a safe command should not be false-blocked: ${cmd}`).toBe(false);
	}

	// 3) Real repo main dir vs real git worktree isolated dir verdict + tool_call guard behaviour
	const dir = freshRepo("wt-stash-guard");
	try {
		expect(isIsolatedWorktreeDir(dir), "the main repo's .git is a directory, so it should not be judged an isolated worktree").toBe(false);
		expect(checkWorktreeToolCall({ toolName: "bash", input: { command: "git stash" } }, dir), "running git stash inside the main repo should not be blocked by the worktree guard").toBe(undefined);

		const created = wt.createWorktree({ root: dir, taskId: "t-stash-check", owner: "w1", department: "core" });
		try {
			expect(isIsolatedWorktreeDir(created.path), "a real git worktree must be recognized as an isolated directory").toBe(true);
			const blockedBash = checkWorktreeToolCall({ toolName: "bash", input: { command: "git stash pop" } }, created.path);
			expect(blockedBash?.block === true &&
					blockedBash.reason === WORKTREE_STASH_BLOCK_REASON &&
					blockedBash.reason.includes("git archive HEAD") &&
					blockedBash.reason.includes("mktemp -d") &&
					!blockedBash.reason.includes("/tmp/baseline") &&
					!blockedBash.reason.includes("/tmp/my.patch"), `running git stash via bash inside an isolated worktree must be hard-blocked with a non-colliding safe alternative: ${JSON.stringify(blockedBash)}`).toBeTruthy();
			const blockedPs = checkWorktreeToolCall({ toolName: "powershell", args: { command: "git.exe stash" } }, created.path);
			expect(blockedPs?.block, "running git.exe stash via powershell inside an isolated worktree should be blocked too").toBe(true);
			expect(checkWorktreeToolCall({ toolName: "bash", input: { command: "git archive HEAD | tar -x -C /tmp/base" } }, created.path), "the safe alternative git archive HEAD inside an isolated worktree must be allowed").toBe(undefined);
			expect(checkWorktreeToolCall({ toolName: "read", input: { path: "src/stash.ts" } }, created.path), "a non-shell tool should not be blocked").toBe(undefined);
		} finally {
			wt.removeWorktree(created, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

interface PrunePayload {
	ok: boolean;
	pruned?: number;
	message?: string;
}

/** The result file the probe writes (JSON): the parent asserts on the payload instead of guessing from the exit code. */
const readJSON = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;

/** A genuinely dead pid: spawn an empty node and wait for it to exit, leaving a real stale placeholder behind. */
const deadPid = async (): Promise<number> => {
	const dying = spawn(process.execPath, ["-e", ""]);
	const pid = dying.pid;
	if (pid === undefined) throw new Error("cannot construct a dead-pid placeholder");
	await new Promise<void>((resolve) => dying.on("close", () => resolve()));
	return pid;
};

/** Prune handshake env: the child signals once it has judged stale, waits for the parent's ack, and the delay is only the hard cap. */
const pruneHandshakeEnv = (signalFile: string, ackFile: string): Record<string, string> => ({
	PI_STEWARD_TEST_PRUNE_DELAY_MS: String(SEIZE_GATE_BUDGET_MS),
	PI_STEWARD_TEST_PRUNE_SIGNAL_FILE: signalFile,
	PI_STEWARD_TEST_PRUNE_ACK_FILE: ackFile,
});

it("worktree: prune reclaims only the very claim it judged, and a live claim swapped in after the judgement must not be deleted (R-30)", async () => {
	// Handshake pause point: prune writes its signal file once it has judged the placeholder stale and before it seizes it,
	// so the parent swaps in a live claim strictly inside the "judged to acted" window, without any FIFO blocking or fixed sleep.
	const dir = freshRepo("wt-prune-seize");
	const claim = claimPath(dir, "t-prune-seize");
	const outFile = join(dir, "pruned.json");
	const signalFile = join(dir, "prune-signal");
	const ackFile = join(dir, "prune-ack");
	try {
		mkdirSync(dirname(claim), { recursive: true });
		writeFileSync(claim, String(await deadPid()));
		const probe = spawnPruneProbe(dir, outFile, pruneHandshakeEnv(signalFile, ackFile));
		await waitForChildFile(signalFile, probe.child, { timeoutMs: SEIZE_GATE_BUDGET_MS, label: "prune judged window signal" });
		// The child is parked after judging this placeholder stale and before renaming it: swap the path for this process's live placeholder.
		rmSync(claim, { force: true });
		writeFileSync(claim, String(process.pid));
		ackSeize(ackFile);
		await probe.done;
		const payload = readJSON<PrunePayload>(outFile);
		expect(payload.ok, `prune should not throw: ${JSON.stringify(payload)}`).toBeTruthy();
		expect(existsSync(claim), "a live claim swapped in between the judgement and the action must not be deleted by prune (R-30)").toBeTruthy();
		expect(lstatSync(claim).isFile() && readFileSync(claim, "utf8").trim() === String(process.pid), "a live claim must be left exactly where it is").toBeTruthy();
		expect(payload.pruned, `the swapped live claim must not be counted as pruned: ${JSON.stringify(payload)}`).toBe(0);
	} finally {
		rmSync(claim, { force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: after pruning seized a claim it finds it is not the one it judged, and must hand it back unchanged and skip it (R-30)", async () => {
	// Same handshake pause point: the live placeholder is created strictly between the judgement and the rename,
	// so what prune seizes is not the placeholder it judged and it must hard-link it back and concede.
	const dir = freshRepo("wt-prune-restore");
	const claim = claimPath(dir, "t-prune-restore");
	const outFile = join(dir, "pruned.json");
	const signalFile = join(dir, "prune-signal");
	const ackFile = join(dir, "prune-ack");
	try {
		mkdirSync(dirname(claim), { recursive: true });
		writeFileSync(claim, String(await deadPid()));
		const probe = spawnPruneProbe(dir, outFile, pruneHandshakeEnv(signalFile, ackFile));
		await waitForChildFile(signalFile, probe.child, { timeoutMs: SEIZE_GATE_BUDGET_MS, label: "prune judged window signal" });
		rmSync(claim, { force: true });
		writeFileSync(claim, String(process.pid));
		ackSeize(ackFile);
		await probe.done;
		const payload = readJSON<PrunePayload>(outFile);
		expect(payload.ok, `prune should not throw: ${JSON.stringify(payload)}`).toBeTruthy();
		expect(existsSync(claim) && readFileSync(claim, "utf8").trim() === String(process.pid), "when what was seized is not the judged one, it must be hard-linked back and concede").toBeTruthy();
		const leftovers = readdirSync(dirname(claim)).filter((entry) => entry.includes(".pruned."));
		expect(leftovers.length, `after the hand-back no seize leftovers should remain: ${leftovers.join(",")}`).toBe(0);
		expect(payload.pruned, `the swapped live claim must be skipped, not counted as pruned: ${JSON.stringify(payload)}`).toBe(0);
	} finally {
		rmSync(claim, { force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: creation automatically projects a safe read-only node_modules (a real directory plus per-package/.bin symlinks, skipping .pnpm metadata, without dirtying git state or harming the main repo on delete)", () => {
	// 1) A repo that already ignores node_modules/ in .gitignore: project automatically and protect the main repo
	const dir = freshRepo("wt-nm-project");
	try {
		writeFileSync(join(dir, ".gitignore"), "node_modules/\n.pi/\n");
		execFileSync("git", ["add", ".gitignore"], { cwd: dir });
		execFileSync("git", ["commit", "-m", "ignore node_modules"], { cwd: dir, stdio: "ignore" });

		// Build a simulated pnpm layout: real packages under .pnpm + top-level relative symlinks + @scope relative symlinks + .bin executables + metadata files + a dangling link
		const mainNm = join(dir, "node_modules");
		const tsStore = join(mainNm, ".pnpm/typescript@5.9.3/node_modules/typescript");
		const scopeStore = join(mainNm, ".pnpm/@scope+pkg@1.0.0/node_modules/@scope/pkg");
		mkdirSync(tsStore, { recursive: true });
		mkdirSync(scopeStore, { recursive: true });
		mkdirSync(join(mainNm, "@scope"), { recursive: true });
		mkdirSync(join(mainNm, ".bin"), { recursive: true });
		writeFileSync(join(tsStore, "index.js"), "export const ts = '5.9.3';\n");
		writeFileSync(join(scopeStore, "index.js"), "export const pkg = '1.0.0';\n");
		writeFileSync(join(mainNm, ".bin/tsc"), "#!/bin/sh\necho tsc-ok\n");
		writeFileSync(join(mainNm, ".modules.yaml"), "layoutVersion: 5\n");
		writeFileSync(join(mainNm, ".pnpm-workspace-state-v1.json"), JSON.stringify({ projects: { [dir]: { name: "demo" } } }));
		const linkType = process.platform === "win32" ? "junction" : undefined;
		symlinkSync(".pnpm/typescript@5.9.3/node_modules/typescript", join(mainNm, "typescript"), linkType);
		symlinkSync("../.pnpm/@scope+pkg@1.0.0/node_modules/@scope/pkg", join(mainNm, "@scope/pkg"), linkType);
		symlinkSync(".pnpm/missing@0.0.0/node_modules/broken", join(mainNm, "broken-pkg"), linkType);

		const created = wt.createWorktree({ root: dir, taskId: "t-nm-proj", owner: "w1", department: "core" });
		try {
			const wtNm = join(created.path, "node_modules");
			expect(!lstatSync(wtNm).isSymbolicLink() && lstatSync(wtNm).isDirectory(), "worktree/node_modules must be a real directory and never a whole-directory symlink to the main repo").toBeTruthy();
			expect(!lstatSync(join(wtNm, ".bin")).isSymbolicLink() && lstatSync(join(wtNm, ".bin")).isDirectory(), "worktree/node_modules/.bin must be a real directory").toBeTruthy();
			expect(!lstatSync(join(wtNm, "@scope")).isSymbolicLink() && lstatSync(join(wtNm, "@scope")).isDirectory(), "worktree/node_modules/@scope must be a real directory").toBeTruthy();

			// Top-level packages, @scope packages and .bin entries are readable and resolve to the real bodies in the main repo
			expect(lstatSync(join(wtNm, "typescript")).isSymbolicLink(), "top-level packages should be symlinked per entry").toBeTruthy();
			expect(readFileSync(join(wtNm, "typescript/index.js"), "utf8").includes("5.9.3"), "a top-level package symlink should resolve to the real package in the main repo").toBeTruthy();
			expect(lstatSync(join(wtNm, "@scope/pkg")).isSymbolicLink(), "@scope packages should be symlinked per entry").toBeTruthy();
			expect(readFileSync(join(wtNm, "@scope/pkg/index.js"), "utf8").includes("1.0.0"), "an @scope package symlink should resolve to the real package in the main repo").toBeTruthy();
			expect(lstatSync(join(wtNm, ".bin/tsc")).isSymbolicLink(), ".bin entries should be symlinked per entry").toBeTruthy();
			expect(readFileSync(join(wtNm, ".bin/tsc"), "utf8").includes("tsc-ok"), "a .bin entry symlink should be readable").toBeTruthy();

			// .pnpm, .modules.yaml, .pnpm-workspace-state-v1.json and dangling links must never be projected into the worktree
			expect(!existsSync(join(wtNm, ".pnpm")), "the .pnpm virtual store must not be mapped into the worktree").toBeTruthy();
			expect(!existsSync(join(wtNm, ".modules.yaml")), ".modules.yaml must not be mapped into the worktree").toBeTruthy();
			expect(!existsSync(join(wtNm, ".pnpm-workspace-state-v1.json")), ".pnpm-workspace-state-v1.json must not be mapped into the worktree").toBeTruthy();
			let brokenExists = true;
			try {
				lstatSync(join(wtNm, "broken-pkg"));
			} catch {
				brokenExists = false;
			}
			expect(!brokenExists, "a dangling broken link in the main repo should not be copied into the worktree").toBeTruthy();

			// Does not pollute git status and does not block the merge cleanup
			expect(wt.hasChanges(created), "the projected node_modules must not make the worktree dirty").toBe(false);
			const ignored = wt.ignoredArtifacts(created.path);
			expect(ignored.ok && ignored.files.length === 0, `the projected node_modules must not count as uncommitted deliverables: ${JSON.stringify(ignored)}`).toBeTruthy();

			// Deleting or changing package symlinks inside the worktree must leave the main repo intact
			rmSync(join(wtNm, "typescript"), { force: true });
			rmSync(join(wtNm, "@scope/pkg"), { force: true });
			expect(readlinkSync(join(mainNm, "typescript")), "deleting or changing worktree package symlinks must never affect the main repo's top-level symlink").toBe(".pnpm/typescript@5.9.3/node_modules/typescript");
			expect(readlinkSync(join(mainNm, "@scope/pkg")), "deleting or changing the worktree @scope symlink must never affect the main repo's @scope symlink").toBe("../.pnpm/@scope+pkg@1.0.0/node_modules/@scope/pkg");

			// Calling projection again when node_modules already exists must skip as-is, and it can be re-projected after deletion (compatible with reusing existing worktrees)
			expect(wt.projectWorktreeNodeModules(dir, created.path), "an existing target node_modules must not be overwritten").toBe(false);
			rmSync(wtNm, { recursive: true, force: true });
			expect(wt.projectWorktreeNodeModules(dir, created.path), "an existing worktree missing node_modules should get it projected automatically on reuse").toBe(true);
			expect(readFileSync(join(wtNm, "typescript/index.js"), "utf8").includes("5.9.3"), "it should be readable immediately after the supplementary projection").toBeTruthy();
		} finally {
			const removed = wt.removeWorktree(created, { force: true });
			expect(removed.ok, `removing a worktree with a projected node_modules should succeed: ${removed.reason}`).toBeTruthy();
		}

		// After the worktree is deleted the main repo's node_modules and the real bodies are all intact
		expect(readFileSync(join(mainNm, "typescript/index.js"), "utf8").includes("5.9.3"), "after deleting the worktree the main repo's typescript must stay intact").toBeTruthy();
		expect(readFileSync(join(mainNm, "@scope/pkg/index.js"), "utf8").includes("1.0.0"), "after deleting the worktree the main repo's @scope/pkg must stay intact").toBeTruthy();
		expect(readFileSync(join(mainNm, ".bin/tsc"), "utf8").includes("tsc-ok"), "after deleting the worktree the main repo's .bin/tsc must stay intact").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}

	// 2) A repo that does not ignore node_modules/ in .gitignore: do not project, to avoid untracked files
	const plain = freshRepo("wt-nm-no-ignore");
	try {
		mkdirSync(join(plain, "node_modules/foo"), { recursive: true });
		writeFileSync(join(plain, "node_modules/foo/index.js"), "export const foo = 1;\n");
		const created = wt.createWorktree({ root: plain, taskId: "t-nm-no-ign", allowDirty: true, owner: "w1", department: "core" });
		try {
			expect(!existsSync(join(created.path, "node_modules")), "a repo that does not ignore node_modules must not get automatic projection").toBeTruthy();
			expect(wt.hasChanges(created), "without projection the worktree should stay clean").toBe(false);
		} finally {
			wt.removeWorktree(created, { force: true });
		}
	} finally {
		rmSync(plain, { recursive: true, force: true });
	}
});

it("worktree: package-manager dependency writes and whole-directory node_modules symlinks are hard-blocked inside the isolated directory, while pnpm_config_verify_deps_before_run=false is injected", async () => {
	const {
		WORKTREE_DEP_INSTALL_BLOCK_REASON,
		WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON,
		checkWorktreeToolCall,
		containsWorktreeDepInstallCommand,
		containsWorktreeNodeModulesSymlinkCommand,
		rewriteWorktreeBashEnv,
	} = __load4;

	// 1) Package-manager install / dependency-rewriting commands should be blocked outright
	const blockedInstalls = [
		"pnpm install",
		"pnpm install --frozen-lockfile",
		"pnpm i",
		"pnpm --offline i",
		"pnpm -C . add lodash",
		"pnpm --dir /tmp/wt install",
		"pnpm add -D foo",
		"pnpm remove foo",
		"pnpm rm foo",
		"pnpm up",
		"pnpm link",
		"pnpm prune",
		"pnpm rebuild",
		"pnpm dedupe",
		"pnpm approve-builds",
		"pn i",
		"/usr/local/bin/pnpm install",
		"npm install",
		"npm i",
		"npm ci",
		"npm uninstall foo",
		"yarn",
		"yarn --frozen-lockfile",
		"yarn install",
		"yarn add foo",
		"yarn remove foo",
		"bun install",
		"bun add foo",
		"echo ok && pnpm install",
		'bash -c "pnpm i --offline"',
		"echo $(pnpm install)",
		"FOO=1 timeout 30 pnpm add x",
		"pnpm.exe install",
	];
	for (const cmd of blockedInstalls) {
		expect(containsWorktreeDepInstallCommand(cmd), `a dependency install/rewrite command must be blocked: ${cmd}`).toBe(true);
	}

	// 2) Safe scripts and read-only commands must never be intercepted
	const allowedPkgCmds = [
		"pnpm check",
		"pnpm check:verbose",
		"pnpm unit",
		"pnpm unit worktree",
		"pnpm typecheck",
		"pnpm lint",
		"pnpm check:docs",
		"pnpm run check",
		"pnpm exec tsc --noEmit",
		"pnpm --config.verifyDepsBeforeRun=false typecheck",
		"pnpm ls",
		"pnpm why typescript",
		"pnpm --version",
		"npm test",
		"npm run lint",
		"npm --version",
		"yarn test",
		"yarn run check",
		"yarn --version",
		"yarn -h",
		"bun test",
		"bun run check",
		'echo "pnpm install"',
		'rg "pnpm install" src/',
		"# pnpm install\npnpm unit",
	];
	for (const cmd of allowedPkgCmds) {
		expect(containsWorktreeDepInstallCommand(cmd), `a legitimate package-manager command should not be false-blocked: ${cmd}`).toBe(false);
	}

	// 3) Symlinking the whole node_modules or .pnpm into the current worktree or a /tmp verification dir must be blocked outright, while per-package symlinks still pass
	const blockedSymlinks = [
		"ln -s /repo/node_modules node_modules",
		"ln -sfn /repo/node_modules ./node_modules",
		"ln -sf ../../node_modules node_modules/",
		"ln --symbolic /repo/node_modules node_modules",
		"ln -s /repo/node_modules .",
		"ln -s /repo/node_modules",
		"ln -s -t . /repo/node_modules",
		"ln -s --target-directory=. /repo/node_modules",
		"ln -s /repo/node_modules /tmp/../repo/node_modules",
		'ln -sfn "$PWD/node_modules" /tmp/build/node_modules',
		"ln -s /repo/node_modules /tmp/r21/node_modules",
		"ln -s -t /tmp/build /repo/node_modules",
		'ln -s /repo/node_modules "$TMPDIR/build/node_modules"',
		"ln -s /repo/node_modules/.pnpm /tmp/build/node_modules/.pnpm",
		"rm -f node_modules && ln -sfn /repo/node_modules node_modules",
		'bash -c "ln -s /repo/node_modules node_modules"',
	];
	for (const cmd of blockedSymlinks) {
		expect(containsWorktreeNodeModulesSymlinkCommand(cmd), `a whole-directory node_modules/.pnpm symlink must be blocked: ${cmd}`).toBe(true);
	}
	const allowedSymlinks = [
		"ln -s /repo/node_modules/typescript /tmp/build/node_modules/typescript",
		"ln -s /repo/node_modules/.bin/tsc /tmp/build/node_modules/.bin/tsc",
		"ln -s src/a.ts src/b.ts",
		"ln /tmp/a /tmp/b",
		'echo "ln -s /repo/node_modules node_modules"',
		"# ln -s /repo/node_modules node_modules\npnpm check",
	];
	for (const cmd of allowedSymlinks) {
		expect(containsWorktreeNodeModulesSymlinkCommand(cmd), `a legitimate symlink command should not be false-blocked: ${cmd}`).toBe(false);
	}

	// 4) tool_call guard and env-var injection for the real main repo vs an isolated worktree
	const dir = freshRepo("wt-dep-guard");
	try {
		expect(checkWorktreeToolCall({ toolName: "bash", input: { command: "pnpm install" } }, dir), "running pnpm install inside the main repo should not be blocked by the worktree guard").toBe(undefined);
		const mainCheckRecord = { toolName: "bash", input: { command: "pnpm check" } };
		expect(rewriteWorktreeBashEnv(mainCheckRecord, dir), "an ordinary main-repo command should not get the environment variable rewritten").toBe(false);
		expect(mainCheckRecord.input.command, "the ordinary main-repo command content should stay unchanged").toBe("pnpm check");

		const created = wt.createWorktree({ root: dir, taskId: "t-dep-guard", owner: "w1", department: "core" });
		try {
			const blockedInstall = checkWorktreeToolCall({ toolName: "bash", input: { command: "pnpm install --frozen-lockfile" } }, created.path);
			expect(blockedInstall?.block === true && blockedInstall.reason === WORKTREE_DEP_INSTALL_BLOCK_REASON, `pnpm install inside an isolated worktree must be blocked: ${JSON.stringify(blockedInstall)}`).toBeTruthy();
			const blockedLink = checkWorktreeToolCall(
				{ toolName: "bash", input: { command: `ln -sfn ${dir}/node_modules node_modules` } },
				created.path,
			);
			expect(blockedLink?.block === true && blockedLink.reason === WORKTREE_NODE_MODULES_SYMLINK_BLOCK_REASON, `a whole-directory ln -s node_modules inside an isolated worktree must be blocked: ${JSON.stringify(blockedLink)}`).toBeTruthy();

			// pnpm check inside the isolated dir passes and gets pnpm_config_verify_deps_before_run=false injected automatically (idempotent)
			const wtBash = { toolName: "bash", input: { command: "pnpm check" } };
			expect(checkWorktreeToolCall(wtBash, created.path), "pnpm check inside an isolated worktree should be allowed").toBe(undefined);
			expect(rewriteWorktreeBashEnv(wtBash, created.path), "bash inside an isolated worktree should get the pnpm environment variable injected").toBe(true);
			expect(wtBash.input.command, `the bash injection result is wrong: ${wtBash.input.command}`).toBe("export pnpm_config_verify_deps_before_run=false\npnpm check");
			expect(rewriteWorktreeBashEnv(wtBash, created.path), "a repeated injection must be idempotently skipped").toBe(false);

			const wtPwsh = { toolName: "powershell", args: { command: "pnpm unit" } };
			expect(rewriteWorktreeBashEnv(wtPwsh, created.path), "powershell inside an isolated worktree should also get the environment variable injected").toBe(true);
			expect(wtPwsh.args.command, `the powershell injection result is wrong: ${wtPwsh.args.command}`).toBe("$env:pnpm_config_verify_deps_before_run = 'false'\npnpm unit");

			// Explicitly cd-ing from the main repo into a steward worktree likewise blocks dependency writes/symlinks and injects the no-auto-reinstall variable for pnpm check
			const crossInstall = checkWorktreeToolCall(
				{ toolName: "bash", input: { command: `cd ${created.path} && pnpm install` } },
				dir,
			);
			expect(crossInstall?.block, "cd-ing from the main repo into the worktree to run pnpm install should be blocked too").toBe(true);
			const crossCheck = { toolName: "bash", input: { command: `cd ${created.path} && pnpm check` } };
			expect(checkWorktreeToolCall(crossCheck, dir), "cd-ing from the main repo into the worktree to run pnpm check should be allowed").toBe(undefined);
			expect(rewriteWorktreeBashEnv(crossCheck, dir), "cd-ing into the worktree and running pnpm check should inject the anti-reinstall variable").toBe(true);
			expect(crossCheck.input.command.startsWith("export pnpm_config_verify_deps_before_run=false\n"), "a command entering the worktree from another directory should carry the pnpm environment prefix").toBeTruthy();
		} finally {
			wt.removeWorktree(created, { force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
