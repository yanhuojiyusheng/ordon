import { expect, it } from "vitest";
import * as __load0 from "../../src/extension/steward.ts";
import * as __load2 from "../../src/project/lock.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import { RackPool } from "../../src/rack/host.ts";
import * as hostModule from "../../src/rack/host.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import * as __load1 from "../../src/workflow/worktree-coordinator.ts";
import * as wt from "../../src/workflow/worktree.ts";
import {
	freshRepo,
	internals,
	poolInternals,
	rackInternals,
} from "./_worktree-fixture.ts";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, } from "node:fs";
import { join } from "node:path";


import * as runtimeModule from "../../src/workflow/runtime.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";

it("worktree: when the isolated directory is stuck in an unfinished merge/rebase it refuses to auto-merge and gives the cleanup command", () => {
	const dir = freshRepo("wt-inner-pending");
	try {
		// The member exits halfway through a merge in the isolated dir: the index holds UU and MERGE_HEAD is still there.
		const mergeRec = wt.createWorktree({ root: dir, taskId: "t-inner-merge" });
		wt.git(mergeRec.path, ["checkout", "-qb", "side-merge"], false);
		writeFileSync(join(mergeRec.path, "README.md"), "side\n");
		wt.git(mergeRec.path, ["commit", "-qam", "side"], false);
		wt.git(mergeRec.path, ["checkout", mergeRec.branch], false);
		writeFileSync(join(mergeRec.path, "README.md"), "worktree-change\n");
		wt.git(mergeRec.path, ["commit", "-qam", "worktree-change"], false);
		wt.git(mergeRec.path, ["merge", "side-merge"]);

		const mainHead = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const merged = wt.mergeWorktree(mergeRec);
			expect(!merged.ok, `it must refuse when the isolated directory is stuck mid-merge: ${JSON.stringify(merged)}`).toBeTruthy();
			expect(merged.reason?.includes("the isolation directory") && merged.reason?.includes("git merge --abort"), `it should point out the isolated-directory scene and the cleanup command: ${merged.reason}`).toBeTruthy();
			expect(wt.git(mergeRec.path, ["diff", "--name-only", "--diff-filter=U"]).stdout.includes("README.md"), "when refusing it must not stage the conflict entries on the member's behalf").toBeTruthy();
			expect(readFileSync(join(mergeRec.path, "README.md"), "utf8").includes("<<<<<<<"), "conflict markers should be preserved as-is").toBeTruthy();
			expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout === mainHead && readFileSync(join(dir, "README.md"), "utf8") === "hello\n", "the main directory must not be touched").toBeTruthy();

		// The member exits halfway through a rebase in the isolated dir: HEAD is detached and REBASE_HEAD is still there.
		const rebaseRec = wt.createWorktree({ root: dir, taskId: "t-inner-rebase" });
		wt.git(rebaseRec.path, ["checkout", "-qb", "side-rebase"], false);
		writeFileSync(join(rebaseRec.path, "README.md"), "side\n");
		wt.git(rebaseRec.path, ["commit", "-qam", "side"], false);
		wt.git(rebaseRec.path, ["checkout", rebaseRec.branch], false);
		writeFileSync(join(rebaseRec.path, "README.md"), "worktree-change\n");
		wt.git(rebaseRec.path, ["commit", "-qam", "worktree-change"], false);
		wt.git(rebaseRec.path, ["rebase", "side-rebase"]);

		const rebased = wt.mergeWorktree(rebaseRec);
			expect(!rebased.ok, `it must refuse when the isolated directory is stuck mid-rebase: ${JSON.stringify(rebased)}`).toBeTruthy();
			expect(rebased.reason?.includes("the isolation directory") && rebased.reason?.includes("git rebase --abort"), `it should give the rebase cleanup command: ${rebased.reason}`).toBeTruthy();
			expect(!rebased.reason?.includes("does not match the record"), "a rebase scene should not degrade into \"branch mismatch\"").toBeTruthy();
			expect(readFileSync(join(rebaseRec.path, "README.md"), "utf8").includes("<<<<<<<"), "the rebase conflict scene should be preserved as-is").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: preview all changes, restore the index on restart and protect the cleanup scene", async () => {
	const { StewardRuntime } = runtimeModule;
	const { runStewardCommand } = __load0;
	const dir = freshRepo("wt-restart");
	let runtime;
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-preview" });
		writeFileSync(join(record.path, "first.txt"), "committed marker\n");
		wt.git(record.path, ["add", "first.txt"], false);
		wt.git(record.path, ["commit", "-m", "member commit"], false);
		writeFileSync(join(record.path, "second.txt"), "staged marker\n");
		wt.git(record.path, ["add", "second.txt"], false);
		writeFileSync(join(record.path, "README.md"), "working marker\n");
		writeFileSync(join(record.path, "fourth.txt"), `untracked marker\n${"long".repeat(6000)}\n`);
		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
			expect(runtime.worktreeOf("t-preview")?.base, "after restart the original baseline should be found by task number").toBe("main");
		const preview = runtime.inspectWorktree("t-preview");
		for (const content of ["committed marker", "staged marker", "working marker", "untracked marker", "preview truncated"]) {
				expect(preview.diff?.includes(content), `the preview should show ${content}`).toBeTruthy();
		}
		let reset = false;
		await runStewardCommand("clear", {
			runtime,
			ui: { enter: () => {}, attach: () => {}, exit: () => {}, refresh: () => {} },
			ctx: { cwd: dir, ui: { notify: () => {}, confirm: async () => true } },
			resetAll() {
				reset = true;
			},
			reviewPendingHire: async () => {},
		});
			expect(!reset && !runtime.isClosing && existsSync(join(record.path, "fourth.txt")), "cleanup should refuse to delete a checkout awaiting acceptance").toBeTruthy();
			expect(runtime.mergeWorktree("t-preview").ok, "the restored worktree should be acceptable on its original baseline").toBeTruthy();
			expect(existsSync(join(dir, "fourth.txt")) && !runtime.worktreeOf("t-preview"), "merging should absorb untracked files and clean up the index").toBeTruthy();
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: the runtime isolates only for parallel writes, while serial work and non-git scenes both fall back to the main directory", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = freshRepo("wt-runtime");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
			{ name: "w1", codename: "Abe", role: "worker", department: "docs" },
			{ name: "w2", codename: "Bo", role: "worker", department: "docs" },
	]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	// The first writing task: not isolated (no other writing task at this point).
		expect(!internals(runtime).isolateFor("t-solo", "w1").isolation, "a single writer should not be isolated").toBeTruthy();
	// Simulate another writing task in flight: dispatching now isolates.
	runtime.writers.set("t-other", "w2");
	const isolated = internals(runtime).isolateFor("t-par", "w1");
	const isolatedRec = isolated.isolation ? isolated.record : undefined;
		expect(isolated.isolation, `parallel writes should create an isolation: ${JSON.stringify(isolated.reason)}`).toBeTruthy();
		expect(isolatedRec?.taskId, "the isolation record should be attached to the task").toBe("t-par");
		expect(runtime.worktreeOf("t-par")?.path, "worktreeOf should be able to find it").toBe(isolatedRec?.path);
		expect(/changes/.test(runtime.inspectWorktree("t-par").message), "acceptance should give a change summary").toBeTruthy();
	await internals(runtime).worktrees.releaseWorktree("w1");
	const dropped = runtime.discardWorktree("t-par");
		expect(dropped.ok && runtime.worktreeList().length === 0, `after dropping it should be cleaned up: ${dropped.message}`).toBeTruthy();
	// A non-git repo: fall back to the main dir without erroring.
	const plain = freshRepo("wt-runtime-plain", false);
	const plainRuntime = new StewardRuntime({ cwd: plain, deliverToBoss: () => {}, onChange: () => {} });
	plainRuntime.writers.set("t-other", "w1");
	const fallback = internals(plainRuntime).isolateFor("t-plain", "w1");
		expect(!fallback.isolation && /not a git repository/.test(fallback.reason), `a non-git repo should fall back: ${fallback.reason}`).toBeTruthy();
	runtime.stop();
	plainRuntime.stop();
	rmSync(dir, { recursive: true, force: true });
	rmSync(plain, { recursive: true, force: true });
});

it("worktree: during a parallel write the member is really placed in the isolated directory and returned to the main directory afterwards", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = freshRepo("wt-wire");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
			{ name: "w1", codename: "Abe", role: "worker", department: "docs" },
			{ name: "w2", codename: "Bo", role: "worker", department: "docs" },
	]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const seen: Array<{ name: string; dir: string | undefined }> = [];
	runtime.pool.runTask = async (name: string) => {
		seen.push({ name, dir: runtime.pool.memberDir(name) });
		// The member "edits files inside the isolated dir": only then does the merge have something to verify.
		const cwd = runtime.pool.memberDir(name);
			if (cwd) writeFileSync(join(cwd, "README.md"), `edited by ${name}\n`);
		return { status: "done", text: "ok" };
	};
	// Someone else is in flight: this writing task must be isolated (the verdict keys off "another member is writing too" or "one of my own tasks is still running").
	runtime.writers.set("t-busy", "w2");
		await runtime.executeTask("t-wire", "w1", "edit README", join(paths.members, "w1", "deliverables", "t-wire.md"));
		expect(seen.length, "it should run exactly one round").toBe(1);
		expect(seen[0]?.dir && seen[0].dir !== dir && seen[0].dir.includes("t-wire"), `a parallel write should point at t-wire's worktree: ${JSON.stringify(seen)}`).toBeTruthy();
		expect(runtime.pool.memberDir("w1"), "afterwards it should return to the main directory").toBe(undefined);
		expect(runtime.writers.size === 0 || !runtime.writers.has("t-wire"), "the write-task registration should be cleared").toBeTruthy();
	const record = runtime.worktreeOf("t-wire");
		expect(record, "the isolation record should still await acceptance").toBeTruthy();
		expect(readFileSync(join(dir, "README.md"), "utf8"), "the main directory should not change before acceptance").toBe("hello\n");
	const merged = runtime.mergeWorktree("t-wire");
		expect(merged.ok, `the acceptance merge should succeed: ${merged.message}`).toBeTruthy();
		expect(readFileSync(join(dir, "README.md"), "utf8"), "after merging the main directory should hold the member's change").toBe("edited by w1\n");
		expect(runtime.worktreeList().length, "after merging no in-memory isolation record should be left behind").toBe(0);
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("worktree: a failed member-directory reset still keeps the task result and the isolation lock", async () => {
	const dir = freshRepo("wt-reset-failure");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const receipts: string[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: (text) => {
			receipts.push(text);
		},
	});
	const releaseMemberDir = runtime.pool.releaseMemberDir.bind(runtime.pool);
	try {
		runtime.writers.set("other-writer", "w2");
		// Reset RPC timeout/failure: the process may still be alive, so it can only count as unconfirmed.
		runtime.pool.releaseMemberDir = async () => ({ confirmed: false, reason: "reset failed" });
			runtime.pool.runTask = async () => ({ status: "done", text: "changes completed" });
			const task = await runtime.talk("w1", "check the workspace");
		await runtime.settlePending();
		const report = readFileSync(task.reportPath, "utf8");
			expect(report.includes("- status: done") && report.includes("changes completed") && report.includes("reset failed"), "the report should keep the original result and record the reset failure").toBeTruthy();
			expect(receipts.some((text) => text.includes("changes completed") && text.includes("reset failed")), "the original receipt should carry the reset warning").toBeTruthy();
			expect(!runtime.discardWorktree(task.taskId).ok, "when it cannot be confirmed that the member left, the isolated directory cannot be cleaned up").toBeTruthy();
		runtime.pool.releaseMemberDir = releaseMemberDir;
		await internals(runtime).worktrees.releaseWorktree("w1");
			expect(runtime.discardWorktree(task.taskId).ok, "after the member left it can be cleaned up").toBeTruthy();
	} finally {
		await runtime.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: releaseMemberDir only treats \"the process has exited\" as confirmation, and keeps the registration on RPC timeout", async () => {
	const { RackPool } = hostModule;
	const dir = freshRepo("wt-release-member-dir");
	const checkout = join(dir, "..", `wt-release-member-dir-checkout-${process.pid}`);
	const freshDir = join(dir, "..", `wt-release-member-dir-new-${process.pid}`);
	mkdirSync(checkout, { recursive: true });
	mkdirSync(freshDir, { recursive: true });
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: stewardPaths(dir).members });
	// The signature of RackPool.releaseMemberDir is `{confirmed, reason?} | void` (void means the registration verdict was never reached),
	// and the case asserts on the return value itself, so void blows up here as an implementation error instead of letting the assertion look green without running.
	const releaseMemberDir = async (member: string, expectedDir?: string) => {
		const result = await pool.releaseMemberDir(member, expectedDir);
			if (!result) throw new Error(`releaseMemberDir(${member}) returned no confirmation result`);
		return result;
	};
	try {
		const rack = poolInternals(pool).rackFor("w1");
		// Not spawned yet: there is no child, so the process has already exited.
		poolInternals(pool).memberDirs.set("w1", { cwd: checkout });
		rackInternals(rack).dirs.set("w1", { cwd: checkout });
		const exited = await releaseMemberDir("w1", checkout);
			expect(exited.confirmed, `an exited process should count as confirmed: ${JSON.stringify(exited)}`).toBe(true);
			expect(pool.memberDir("w1"), "a confirmed exit should clear the pool's directory registration").toBe(undefined);
			expect(rack.dirOf("w1"), "a confirmed exit should also clear the rack-side registration so the next spawn returns to the main directory").toBe(dir);

		// The registration was moved by a new binding: resetting the old checkout may only confirm and must not touch the new registration.
		poolInternals(pool).memberDirs.set("w1", { cwd: freshDir });
		rackInternals(rack).dirs.set("w1", { cwd: freshDir });
		const stale = await releaseMemberDir("w1", checkout);
			expect(stale.confirmed, "an old checkout no longer in the registration should also count as confirmed").toBe(true);
			expect(pool.memberDir("w1") === freshDir && rack.dirOf("w1") === freshDir, "the new binding must not be cleared along with it").toBeTruthy();

		// The process is alive and only release-dir stayed silent: this must not count as dead.
		Object.defineProperty(rack, "isUp", { value: true, configurable: true });
		rack.releaseDir = async () => {
			throw new Error("release-dir timed out");
		};
		let releaseCalls = 0;
		rack.releaseDir = async () => {
			releaseCalls += 1;
		};
		// The process is alive and the registration points at a new checkout: the old reset must confirm and return directly without even sending the RPC.
		const newBinding = await releaseMemberDir("w1", checkout);
			expect(newBinding.confirmed === true && releaseCalls === 0, `a new binding must not send release-dir for the old checkout: ${JSON.stringify(newBinding)} calls=${releaseCalls}`).toBeTruthy();
			expect(pool.memberDir("w1") === freshDir && rack.dirOf("w1") === freshDir, "the new binding registration and the rack ledger must both stay as-is").toBeTruthy();

		// Timeout: the process is alive, so keep the registration and wait for a retry.
		rack.releaseDir = async () => {
			throw new Error("release-dir timed out");
		};
		const timedOut = await releaseMemberDir("w1", freshDir);
			expect(timedOut.confirmed === false && timedOut.reason?.includes("timed out"), `an RPC timeout must count as unconfirmed: ${JSON.stringify(timedOut)}`).toBeTruthy();
			expect(pool.memberDir("w1"), "when unconfirmed the directory registration must stay as-is").toBe(freshDir);

		// The process died during the RPC: after this failure nobody can write any more, so treat it as confirmed and clear the registration.
		rack.releaseDir = async () => {
			Object.defineProperty(rack, "isUp", { value: false, configurable: true });
			throw new Error("release-dir failed");
		};
		const diedMidRpc = await releaseMemberDir("w1", freshDir);
			expect(diedMidRpc.confirmed, `a process dying mid-RPC should be treated as confirmed: ${JSON.stringify(diedMidRpc)}`).toBe(true);
			expect(pool.memberDir("w1") === undefined && rack.dirOf("w1") === dir, "a confirmed exit must clear both sides' registrations").toBeTruthy();
	} finally {
		await pool.shutdown();
		rmSync(checkout, { recursive: true, force: true });
		rmSync(freshDir, { recursive: true, force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a real RuntimeHost refuses to reset an unconfirmed member before starting", async () => {
	const dir = freshRepo("wt-start-block");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	let runs = 0;
	try {
		runtime.writers.set("other-writer", "w2");
		// Simulate "process alive, reset silent": keep the lock and refuse to start.
		runtime.pool.releaseMemberDir = async () => ({ confirmed: false, reason: "release-dir timed out" });
		runtime.pool.runTask = async () => {
			runs += 1;
				return { status: "done", text: "changes completed" };
		};
			const first = await runtime.talk("w1", "check the workspace");
		await runtime.settlePending();
			expect(readFileSync(first.reportPath, "utf8").includes("release-dir timed out"), "the first report should faithfully record that the reset was unconfirmed").toBeTruthy();
			const second = await runtime.talk("w1", "continue checking");
		await runtime.settlePending();
		const secondReport = readFileSync(second.reportPath, "utf8");
			expect(runs, `when the reset is unconfirmed the second task must be blocked before starting, but ${runs} rounds actually ran`).toBe(1);
			expect(secondReport.includes("release-dir timed out"), `the second report should state why the start was refused: ${secondReport.slice(0, 200)}`).toBeTruthy();
	} finally {
		await runtime.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: interleaved reset failures and new bindings only release their own lock", async () => {
	const { WorktreeCoordinator } = __load1;
	const { acquireProjectLock, ProjectBusyError } = __load2;
	const dir = freshRepo("wt-release-interleave");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	/** A controllable suspension point for the reset RPC: the case decides between "exit confirmed" and "reset unconfirmed". */
	let settleRelease: (result: { confirmed: boolean; reason?: string }) => void = () => {};
	const pendingRelease = (): Promise<{ confirmed: boolean; reason?: string }> =>
		new Promise((resolve) => {
			settleRelease = resolve;
		});
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.members });
	pool.releaseMemberDir = () => pendingRelease();
	const coord = new WorktreeCoordinator(dir, paths, pool);
	const verdict = { isolation: true, reason: "", repo: dir, branch: "main" };
	const first = coord.isolateFor("t-first", "w1", team, verdict);
		expect(first.isolation, `the first task should be isolated: ${JSON.stringify(first)}`).toBeTruthy();
	const releasing = coord.releaseWorktree("w1");
	// The reset RPC has not landed yet while the same member was already bound to another checkout by a new task.
	const second = coord.isolateFor("t-second", "w1", team, verdict);
		expect(second.isolation && second.record.taskId === "t-second", `the new binding should take the new lock: ${JSON.stringify(second)}`).toBeTruthy();
	settleRelease({ confirmed: false, reason: "release-dir timed out" });
	await releasing;
		expect(coord.isBound("w1"), "the new binding must stay as-is").toBeTruthy();

	const lockBusy = (taskId: string) => {
		try {
			acquireProjectLock(wt.worktreeLockFile(dir, taskId), "exclusive")();
			return false;
		} catch (error) {
			if (!(error instanceof ProjectBusyError)) throw error;
			return true;
		}
	};
		expect(lockBusy("t-second"), "a wrongly interleaved reset must never release the shared lock the new task just took").toBeTruthy();
		expect(lockBusy("t-first"), "the own old lock also stays until confirmed").toBeTruthy();

	coord.releaseAllLocks();
		expect(!lockBusy("t-second") && !lockBusy("t-first"), "on stop both locks must be released as a safety net instead of staying on disk forever").toBeTruthy();
	for (const taskId of ["t-first", "t-second"]) {
		const record = coord.worktreeOf(taskId);
		if (record) wt.removeWorktree(record, { force: true });
	}

	// Another interleaving: on a confirmed exit (the process is dead) the old failure releases only its own lock and the new binding stays as it is.
	const deadPool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.members });
	deadPool.releaseMemberDir = () => pendingRelease();
	const dead = new WorktreeCoordinator(dir, paths, deadPool);
		expect(dead.isolateFor("t-third", "w1", team, verdict).isolation, "the third task should be isolated").toBeTruthy();
	const releasingDead = dead.releaseWorktree("w1");
		expect(dead.isolateFor("t-fourth", "w1", team, verdict).isolation, "the fourth task should be isolated").toBeTruthy();
	settleRelease({ confirmed: true });
	await releasingDead;
		expect(dead.isBound("w1"), "a confirmed exit must not touch the new binding either").toBeTruthy();
		expect(lockBusy("t-fourth"), "the new binding's shared lock must still be there").toBeTruthy();
		expect(!lockBusy("t-third"), "the old checkout is confirmed unwritable, so the old lock should be released").toBeTruthy();
	dead.releaseAllLocks();
	for (const taskId of ["t-third", "t-fourth"]) {
		const record = dead.worktreeOf(taskId);
		if (record) wt.removeWorktree(record, { force: true });
	}
	rmSync(dir, { recursive: true, force: true });
});

it("worktree: an in-memory binding with no pool registration is reset through its own RPC, never mistaken for a displaced checkout", async () => {
	const { WorktreeCoordinator } = __load1;
	const { acquireProjectLock, ProjectBusyError } = __load2;
	const dir = freshRepo("wt-release-unregistered");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.members });
	const releasedDirs: string[] = [];
	pool.releaseMemberDir = async (_member, expectedDir) => {
		releasedDirs.push(expectedDir ?? "<unregistered>");
		return { confirmed: false, reason: "release-dir timed out" };
	};
	const coord = new WorktreeCoordinator(dir, paths, pool);
	const verdict = { isolation: true, reason: "", repo: dir, branch: "main" };
	const isolated = coord.isolateFor("t-unregistered", "w1", team, verdict);
	expect(isolated.isolation, `the task should be isolated: ${JSON.stringify(isolated)}`).toBeTruthy();
	if (!isolated.isolation) throw new Error(isolated.reason);
	// The cwd switch was never registered, so there is no displaced checkout: this must be the conservative path, not the displaced one.
	expect(pool.memberDir("w1")).toBeUndefined();
	const message = await coord.releaseWorktree("w1");
	expect(message?.includes("release-dir timed out"), `an unconfirmed reset must still report why: ${message}`).toBeTruthy();
	expect(releasedDirs, "the reset RPC must target the member's own checkout instead of being skipped").toEqual([isolated.record.path]);
	expect(coord.isBound("w1"), "an unconfirmed reset keeps the binding").toBeTruthy();
	const lockBusy = (taskId: string) => {
		try {
			acquireProjectLock(wt.worktreeLockFile(dir, taskId), "exclusive")();
			return false;
		} catch (error) {
			if (!(error instanceof ProjectBusyError)) throw error;
			return true;
		}
	};
	expect(lockBusy("t-unregistered"), "an unconfirmed reset must keep the member's own lock").toBeTruthy();
	coord.releaseAllLocks();
	expect(!lockBusy("t-unregistered"), "stop still releases it as the safety net").toBeTruthy();
	const record = coord.worktreeOf("t-unregistered");
	if (record) wt.removeWorktree(record, { force: true });
	rmSync(dir, { recursive: true, force: true });
});

it("worktree: a lock that sits in both the displaced and the orphaned bucket is closed exactly once at stop", async () => {
	const { WorktreeCoordinator } = __load1;
	const { acquireProjectLock, ProjectBusyError } = __load2;
	const dir = freshRepo("wt-release-double-close");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	let settleRelease: (result: { confirmed: boolean; reason?: string }) => void = () => {};
	const pendingRelease = (): Promise<{ confirmed: boolean; reason?: string }> =>
		new Promise((resolve) => {
			settleRelease = resolve;
		});
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.members });
	pool.releaseMemberDir = () => pendingRelease();
	const coord = new WorktreeCoordinator(dir, paths, pool);
	const verdict = { isolation: true, reason: "", repo: dir, branch: "main" };
	expect(coord.isolateFor("t-disp-a", "w1", team, verdict).isolation, "the first task should be isolated").toBeTruthy();
	const releasing = coord.releaseWorktree("w1");
	const second = coord.isolateFor("t-disp-b", "w1", team, verdict);
	expect(second.isolation, "the new binding should take the new lock").toBeTruthy();
	settleRelease({ confirmed: false, reason: "release-dir timed out" });
	await releasing;
	// The old lock closure now lives in both buckets; closing it twice threw "database is not open" before the dedupe.
	expect(() => coord.releaseAllLocks(), "closing a shared lock twice must not throw").not.toThrow();
	expect(() => coord.releaseAllLocks(), "a second stop is a no-op").not.toThrow();
	const lockBusy = (taskId: string) => {
		try {
			acquireProjectLock(wt.worktreeLockFile(dir, taskId), "exclusive")();
			return false;
		} catch (error) {
			if (!(error instanceof ProjectBusyError)) throw error;
			return true;
		}
	};
	expect(!lockBusy("t-disp-a") && !lockBusy("t-disp-b"), "both locks must be free after stop").toBeTruthy();
	for (const taskId of ["t-disp-a", "t-disp-b"]) {
		const record = coord.worktreeOf(taskId);
		if (record) wt.removeWorktree(record, { force: true });
	}
	rmSync(dir, { recursive: true, force: true });
});

it("worktree: a second rebind does not drop the first displaced lock from the stop path", async () => {
	const { WorktreeCoordinator } = __load1;
	const { acquireProjectLock, ProjectBusyError } = __load2;
	const dir = freshRepo("wt-release-displaced-overwrite");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.members });
	pool.releaseMemberDir = async () => ({ confirmed: false, reason: "release-dir timed out" });
	const coord = new WorktreeCoordinator(dir, paths, pool);
	const verdict = { isolation: true, reason: "", repo: dir, branch: "main" };
	// Three rebinds without a reset in between: a displaces nothing, b displaces a, c displaces b. The oldest lock must still be
	// reachable at stop, otherwise it stays on disk forever.
	expect(coord.isolateFor("t-leak-a", "w1", team, verdict).isolation, "the first task should be isolated").toBeTruthy();
	expect(coord.isolateFor("t-leak-b", "w1", team, verdict).isolation, "the second task should be isolated").toBeTruthy();
	expect(coord.isolateFor("t-leak-c", "w1", team, verdict).isolation, "the third task should be isolated").toBeTruthy();
	const lockBusy = (taskId: string) => {
		try {
			acquireProjectLock(wt.worktreeLockFile(dir, taskId), "exclusive")();
			return false;
		} catch (error) {
			if (!(error instanceof ProjectBusyError)) throw error;
			return true;
		}
	};
	expect(() => coord.releaseAllLocks(), "stop must close every displaced lock exactly once").not.toThrow();
	expect(
		!lockBusy("t-leak-a") && !lockBusy("t-leak-b") && !lockBusy("t-leak-c"),
		"every superseded lock must be released at stop, including the one displaced twice",
	).toBeTruthy();
	for (const taskId of ["t-leak-a", "t-leak-b", "t-leak-c"]) {
		const record = coord.worktreeOf(taskId);
		if (record) wt.removeWorktree(record, { force: true });
	}
	rmSync(dir, { recursive: true, force: true });
});
