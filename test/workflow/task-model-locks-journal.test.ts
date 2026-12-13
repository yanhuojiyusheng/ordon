import { expect, it } from "vitest";
import type { PlanEntry } from "../../src/extension/plan-entry.ts";
import type { AssignedTaskRecord } from "../../src/workflow/runtime-types.ts";
import { buildSampleTeam, callTool, deferred, root, rtOf, textOf, waitForFile, type LedgerTask, type TestRuntime } from "./_task-model-fixture.ts";

/** The test stuffs old-package-shaped rows into the ledger: narrow the type once here so call sites stay as they are. */
function setLoose(tasks: Map<string, AssignedTaskRecord>, id: string, record: object): void {
	tasks.set(id, record as unknown as AssignedTaskRecord);
}

import { fileURLToPath } from "node:url";
import { spawnProbe } from "../helpers/child-probe.ts";
import { freshProject } from "../helpers/fixture.ts";
import { stewardPaths, notesFile, } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam, } from "../../src/team/team.ts";
import * as __load4 from "../../src/tools/boss/finish-task.ts";
import * as __load5 from "../../src/tools/member/finish-task.ts";
import * as __load3 from "../../src/workflow/metrics.ts";
import * as __load2 from "../../src/workflow/report.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as __load6 from "../../src/workflow/status.ts";
import * as __load1 from "../../src/workflow/task-journal.ts";
import * as __load0 from "../../src/workflow/task-store.ts";

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

it("journal: two foreground processes concurrently updateTasks with different tickets and none may be lost (read-modify-write stays inside one lock)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-journal-concurrent-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const children = ["a", "b"].map((prefix) =>
		spawnProbe(fileURLToPath(new URL("_task-model-probes/journal-concurrent.probe.ts", import.meta.url)), {
			args: [dir, prefix, "8"],
		}),
	);
	try {
		const codes = await Promise.all(children.map((probe) => probe.done.then((result) => result.code)));
		expect(codes.every((code) => code === 0), `all concurrent append child processes must succeed: ${JSON.stringify(codes)}`).toBeTruthy();
		const { readTaskLedger } = __load0;
		const ledger = readTaskLedger(paths);
		const ids = new Set([...ledger.keys()]);
		const expected = ["a", "b"].flatMap((prefix) => Array.from({ length: 8 }, (_, i) => `${prefix}-${i}`));
		const missing = expected.filter((id) => !ids.has(id));
		expect(missing.length, `concurrent read-modify-write lost ${missing.length} tickets (stale snapshot overwrite): ${JSON.stringify(missing)}`).toBe(0);
		expect(ledger.size, `the ledger should hold ${expected.length} rows, actual ${ledger.size}`).toBe(expected.length);
		expect(!readdirSync(dirname(paths.tasks)).some((name) => name.endsWith(".tmp")), "a successful persist must not leave a half-written tmp file").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("journal: SIGKILL before the persist rename keeps the ledger readable at the previous version, the lock not stuck and replay idempotent", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-journal-crash-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const { updateTasks } = __load1;
	const { readTaskLedger } = __load0;
	try {
		updateTasks(paths, (tasks) => [...tasks, {
			...{
				taskId: "pre-1",
				target: "w1",
				text: "pre",
				sessionId: "sess-pre",
				sender: "Ash",
				generation: 1,
				acceptedAt: 1000,
			},
		}]);
		const before = readFileSync(paths.tasks, "utf8");
		const ready = join(dir, "crash-ready");
		const release = join(dir, "crash-release");
		const probe = spawnProbe(fileURLToPath(new URL("_task-model-probes/journal-crash.probe.ts", import.meta.url)), {
			args: [dir, ready, release],
		});
		const child = probe.child;
		const exited = probe.done.then((result) => result.signal ?? result.code);
		await waitForFile(ready, { child });
		// Kill the process before the rename lands: simulate a crash at the "tmp written, not yet published" instant.
		child.kill("SIGKILL");
		expect(await exited, "the crash probe should be terminated by SIGKILL").toBe("SIGKILL");
		expect(readFileSync(paths.tasks, "utf8"), "a crash must not change the bytes of a committed ledger").toBe(before);
		const ledger = readTaskLedger(paths);
		expect(ledger.has("pre-1") && ledger.size === 1, `after the crash the ledger should stay readable at the previous version (the single pre-1 row), actual ${[...ledger.keys()]}`).toBeTruthy();
		expect(!ledger.has("crash-row"), "an unpublished write must not appear in the ledger").toBeTruthy();
		// After the crash the lock must already be released (the sqlite handle closes with the process), and replaying the same snapshot is idempotent.
		const replay = () => updateTasks(paths, (tasks) => tasks.map((task) => ({ ...task })));
		replay();
		const once = readFileSync(paths.tasks, "utf8");
		replay();
		expect(readFileSync(paths.tasks, "utf8"), "journal replay must be idempotent (both replays produce identical bytes)").toBe(once);
		expect(readTaskLedger(paths).size, "replay must not conjure extra tickets").toBe(1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("journal: updateTasks passes legacyUnverified through (credential-less orphans stay unstamped and the old package is not deleted, matching TaskStore)", async () => {
	const { readTaskLedgerState } = __load0;
	const { updateTasks } = __load1;
	const { TaskStore } = __load0;
	// Mixed old-package fixture: a v2 ledger already exists (even with a single row) plus an orphan row from the old package (absent from v2 and unrecognisable from settle history).
	// The migration evidence for such a row can only be "not unverified", so no write may ever mark it as migrated.
	const makeFixture = (label: string) => {
		const dir = mkdtempSync(join(tmpdir(), `steward-journal-unverified-${label}-`));
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		writeFileSync(paths.tasks, `${JSON.stringify({
			version: 2,
			tasks: [{ taskId: "live-1", target: "w1", text: "live", state: "active", assigner: "boss", createdAt: 1000 }],
		}, null, 2)}\n`);
		writeFileSync(paths.assignedTasks, `${JSON.stringify({
			version: 1,
			tasks: [{ taskId: "orphan-1", target: "w1", text: "orphan" }],
		}, null, 2)}\n`);
		return { dir, paths };
	};
	const readHeader = (paths: { tasks: string }) => JSON.parse(readFileSync(paths.tasks, "utf8"));
	const assertUnproven = (paths: { tasks: string; assignedTasks: string }, label: string) => {
		const header = readHeader(paths);
		expect((header.legacyUnverified ?? []).includes("orphan-1"), `${label}: credential-less orphans must persist in legacyUnverified (the old implementation mangled them): ${JSON.stringify({ legacyMigrated: header.legacyMigrated, legacyUnverified: header.legacyUnverified })}`).toBeTruthy();
		expect(!(header.legacyMigrated ?? []).includes("orphan-1"), `${label}: credential-less orphans must not be stamped legacyMigrated (stamping deletes the old package on the next write and loses the repair evidence)`).toBeTruthy();
		expect(existsSync(paths.assignedTasks), `${label}: the old package must be kept (at least for the orphan row)`).toBeTruthy();
	};
	const journalFixture = makeFixture("journal");
	try {
			const baseline = readTaskLedgerState(journalFixture.paths);
			expect(baseline.legacyUnverified.includes("orphan-1"), "precondition: this read should classify orphan-1 as a credential-less orphan").toBeTruthy();
			updateTasks(journalFixture.paths, (tasks) => tasks.map((task) => ({ ...task })));
			assertUnproven(journalFixture.paths, "journal updateTasks");
			const reread = readTaskLedgerState(journalFixture.paths);
			expect(reread.legacyUnverified.includes("orphan-1"), "journal updateTasks: a re-read still sees a credential-less orphan").toBeTruthy();
			expect(reread.tasks.has("orphan-1") && reread.tasks.has("live-1"), "journal updateTasks: the orphan stays visible and live rows are not lost").toBeTruthy();
		} finally {
			rmSync(journalFixture.dir, { recursive: true, force: true });
		}
		// The same fixture through TaskStore (the other side already passes legacyUnverified): both paths must produce the same header and the same old-package verdict.
		const storeFixture = makeFixture("store");
		try {
			const store = new TaskStore(storeFixture.paths);
			const added = store.mutate((tasks) => {
				setLoose(tasks, "extra-1", { taskId: "extra-1", target: "w1", text: "extra", state: "active", assigner: "boss", createdAt: 1001 });
			}, { retry: { attempts: 0, intervalMs: 0 } });
			expect(added.applied, `precondition: the TaskStore persist should succeed: ${(added as { reason?: string }).reason ?? ""}`).toBeTruthy();
			assertUnproven(storeFixture.paths, "TaskStore");
		} finally {
			rmSync(storeFixture.dir, { recursive: true, force: true });
		}
});

it("lock: no withStateLock call site in the repo passes an async callback (holding the lock across await)", async () => {
	const offenders: string[] = [];
	for (const file of readdirSync(join(root, "src"), { recursive: true })) {
		if (!String(file).endsWith(".ts")) continue;
		const text = readFileSync(join(root, "src", String(file)), "utf8");
		// Only `async` appearing in the arguments right after the lock call counts: a normal callback `() => {...}` and a sync block containing await never match.
		const pattern = /with(?:StateLock|PathLock|FileLock)\([^;]{0,200}?async\s*(?:\(|function|\w+\s*=>)/g;
		for (const match of text.matchAll(pattern)) {
			offenders.push(`${file}: ${(match[0] ?? "").split("\n")[0]?.trim().slice(0, 80)}`);
		}
	}
	expect(offenders.length, `lock callbacks must not be async (finally would unlock early at the first await): ${JSON.stringify(offenders)}`).toBe(0);
});

it("report: a failing atomic note rename cleans only this run's tmp while keeping the old note and the original error", async () => {
	const { writeNoteFile } = __load2;
	const dir = mkdtempSync(join(tmpdir(), "steward-note-atomic-tmp-"));
	try {
		const file = notesFile(stewardPaths(dir), "w1");
		writeNoteFile(file, "old note");
		// Aim the target at a dir: renaming a file onto a dir always fails, so the failure is reproducible.
		rmSync(file);
		mkdirSync(file, { recursive: true });
		let failed;
		try {
			writeNoteFile(file, "new note");
		} catch (error) {
			failed = error;
		}
		expect(failed, "writing a note must fail when the target is held by a directory (the old code threw on rename but left tmp behind)").toBeTruthy();
		expect(statSync(file).isDirectory(), "a failed write must not touch the old target").toBeTruthy();
		expect(!readdirSync(join(stewardPaths(dir).members, "w1")).some((name) => name.endsWith(".tmp")), `a failing rename must not leave tmp behind: ${JSON.stringify(readdirSync(join(stewardPaths(dir).members, "w1")))}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/claim: cross-process worktreeClaim judges liveness by owner pid — live processes are kept, dead ones and legacy records are cleared", async () => {
	const { readTaskLedger } = __load0;
	const { dir, paths } = freshProject("claim-liveness");
	const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
	// Dead process: prints its pid and exits normally, so the pid is released (ESRCH).
	const dead = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" });
	const deadPid = Number(String(dead.stdout).trim());
	expect(Number.isInteger(deadPid) && deadPid > 0, `should get the pid of an exited child process: ${JSON.stringify(dead.stdout)}`).toBeTruthy();
	// Live process: the parent keeps holding the stdin pipe so the child's `process.stdin.resume()` stays alive (no wall clock, so it does not exit early on a slow machine).
	const alive = spawn(process.execPath, ["-e", "process.stdin.resume();"], { stdio: ["pipe", "ignore", "ignore"] });
	try {
		expect(Number.isInteger(alive.pid) && alive.pid !== undefined && alive.pid > 0, "should get a live child process pid").toBeTruthy();
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			const base = { target: "w1", assigner: "m_fix", text: "claim fixture", state: "active" };
			const claim = (path: string, ownerPid?: number) => ({ path, createdAt: Date.now(), ...(ownerPid ? { ownerPid } : {}) });
			setLoose(tasks, "t-claim-dead", { ...base, taskId: "t-claim-dead", worktreeClaim: claim("/claim/dead", deadPid) });
			setLoose(tasks, "t-claim-alive", { ...base, taskId: "t-claim-alive", worktreeClaim: claim("/claim/alive", alive.pid) });
			setLoose(tasks, "t-claim-legacy", { ...base, taskId: "t-claim-legacy", worktreeClaim: claim("/claim/legacy") });
			setLoose(tasks, "t-claim-self", { ...base, taskId: "t-claim-self", worktreeClaim: claim("/claim/self", process.pid) });
			markDirty();
			return true;
		});

		rt.resumeTasks();

		const ledger = readTaskLedger(paths);
		expect(!ledger.get("t-claim-dead")?.worktreeClaim, `a claim whose owner exited must be cleared: ${JSON.stringify(ledger.get("t-claim-dead"))}`).toBeTruthy();
		expect(ledger.get("t-claim-alive")?.worktreeClaim?.path, `a live process\'s claim must never be cleared: ${JSON.stringify(ledger.get("t-claim-alive"))}`).toBe("/claim/alive");
		expect(!ledger.get("t-claim-legacy")?.worktreeClaim, `a legacy record without an owner field is cleared per the old semantics: ${JSON.stringify(ledger.get("t-claim-legacy"))}`).toBeTruthy();
		expect(ledger.get("t-claim-self")?.worktreeClaim?.path, `this process\'s own claim must be kept: ${JSON.stringify(ledger.get("t-claim-self"))}`).toBe("/claim/self");
		expect(ledger.get("t-claim-dead")?.state === "active" && ledger.get("t-claim-alive")?.state === "active", "cleanup touches only claims, never task state").toBeTruthy();
		// Compatibility: `ownerPid` must round-trip with the ledger on disk (reading passes unknown fields through untouched, no separate read/write path).
		const raw = readFileSync(paths.tasks, "utf8");
		expect(JSON.parse(raw).tasks.some((t: LedgerTask) => t.taskId === "t-claim-alive" && t.worktreeClaim?.ownerPid === alive.pid), `ownerPid should land on disk as-is: ${raw.slice(0, 200)}`).toBeTruthy();
		const rtAgain: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
		rtAgain.resumeTasks();
		expect(readTaskLedger(paths).get("t-claim-alive")?.worktreeClaim?.ownerPid, "after restarting a process and scanning again the live process\'s claim must still remain").toBe(alive.pid);
		// Once a dead process's dir is released it must be claimable again (the new registration carries a new owner pid and is no longer swept by the next recovery).
		rtAgain.tasks.mutateAssignedTasks((tasks, markDirty) => {
			const rec = tasks.get("t-claim-dead") as unknown as { worktreeClaim?: object } | undefined;
			expect(rec, "cleanup should delete only the claim, never the task row").not.toBe(undefined);
			if (rec) rec.worktreeClaim = { path: "/claim/dead", createdAt: Date.now(), ownerPid: process.pid };
			markDirty();
			return true;
		});
		rtAgain.resumeTasks();
		expect(readTaskLedger(paths).get("t-claim-dead")?.worktreeClaim?.path, "a released directory must be re-claimable and not cleared").toBe("/claim/dead");
	} finally {
		alive.stdin?.destroy();
		alive.kill("SIGKILL");
	}
});

it("task-model/claim-instance: multiple instances in one process are judged live by ownerInstanceId — stopping releases proactively, dead instances are cleared, live ones kept", async () => {
	const { readTaskLedger } = __load0;
	const { dir, paths } = freshProject("claim-instance-liveness");
	const rt1: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
	const rt2: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
	try {
		rt1.tasks.mutateAssignedTasks((tasks, markDirty) => {
			setLoose(tasks, "t-claim-rt1", {
				taskId: "t-claim-rt1",
				target: "w1",
				assigner: "boss",
				text: "same-process instance claim",
				state: "active",
				worktreeClaim: {
					path: "/claim/rt1",
					createdAt: Date.now(),
					ownerPid: process.pid,
					ownerInstanceId: rt1.instanceId,
				},
			});
			setLoose(tasks, "t-claim-dead-inst", {
				taskId: "t-claim-dead-inst",
				target: "w1",
				assigner: "boss",
				text: "stale claim from a deregistered instance",
				state: "active",
				worktreeClaim: {
					path: "/claim/dead-inst",
					createdAt: Date.now(),
					ownerPid: process.pid,
					ownerInstanceId: "stopped-instance-id",
				},
			});
			markDirty();
			return true;
		});

		// While rt1 still runs, rt2's recovery must not clear rt1's claim, but it must clear residual claims of de-registered instances.
		rt2.resumeTasks();
		const during = readTaskLedger(paths);
		expect(during.get("t-claim-rt1")?.worktreeClaim?.ownerInstanceId, `a live same-process instance\'s claim must be kept: ${JSON.stringify(during.get("t-claim-rt1"))}`).toBe(rt1.instanceId);
		expect(!during.get("t-claim-dead-inst")?.worktreeClaim, `a stale claim from a stopped same-process instance must be cleared: ${JSON.stringify(during.get("t-claim-dead-inst"))}`).toBeTruthy();

		// After rt1 shuts down while not paused it must actively release its own runless claim.
		rt1.stop();
		const afterStop = readTaskLedger(paths);
		expect(!afterStop.get("t-claim-rt1")?.worktreeClaim, `stopping an instance that is not paused must proactively release its own worktreeClaim: ${JSON.stringify(afterStop.get("t-claim-rt1"))}`).toBeTruthy();

		// When a lost race / failed join calls releaseAbandonedPending, a live pending of the same instance still holding that taskId must keep its worktreeClaim.
		rt2.tasks.mutateAssignedTasks((tasks, markDirty) => {
			setLoose(tasks, "t-claim-rt2-live", {
				taskId: "t-claim-rt2-live",
				target: "w1",
				assigner: "boss",
				text: "live-turn claim",
				state: "active",
				worktreeClaim: {
					path: "/claim/rt2-live",
					createdAt: Date.now(),
					ownerPid: process.pid,
					ownerInstanceId: rt2.instanceId,
				},
			});
			markDirty();
			return true;
		});
		const livePending = { target: "w1", assigner: "boss", text: "live", cancellation: new AbortController() };
		const loserPending = { target: "w1", assigner: "boss", text: "loser", cancellation: new AbortController() };
		rt2.pending.set("t-claim-rt2-live", livePending as unknown as Parameters<typeof rt2.pending.set>[1]);
		rt2.tasks.releaseAbandonedPending("t-claim-rt2-live", {
			pending: loserPending as unknown as Parameters<typeof rt2.tasks.releaseAbandonedPending>[1]["pending"],
			merge: false,
			wt: { path: "/claim/rt2-live", createdAt: Date.now() } as unknown as Parameters<typeof rt2.tasks.releaseAbandonedPending>[1]["wt"],
		});
		expect(readTaskLedger(paths).get("t-claim-rt2-live")?.worktreeClaim?.ownerInstanceId, "releaseAbandonedPending losing a race or failing a join must not wrongly clear another live pending worktreeClaim of the same instance").toBe(rt2.instanceId);
		rt2.pending.delete("t-claim-rt2-live");
	} finally {
		await rt1.stopAndWait();
		rt1.stop();
		await rt2.stopAndWait();
		rt2.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/idle-isolated-branch: an idle member\'s first isolated task must persist worktreeBranch and refresh the state block before it starts", async () => {
	const { readTaskLedger } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-idle-isolated-branch-"));
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-idle-wt", deliverToBoss: () => {} }));
		const seenContexts: string[] = [];
		let branchAtRunTime;
		let contextsBeforeRun: string[] = [];
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.setContext = async (name, ctx) => {
			if (name === "w1" && ctx?.state) seenContexts.push(ctx.state);
		};
		rt.worktrees.isolationVerdict = () => ({ isolation: true, repo: dir, reason: "" });
		rt.worktrees.isolateFor = (taskId) => ({
			isolation: true,
			record: {
				taskId,
				root: dir,
				path: join(dir, ".fake-wt"),
				branch: `steward/${taskId}`,
				base: "main",
				createdAt: Date.now(),
			},
			lockFile: join(dir, ".fake-wt.lock"),
		});
		rt.pool.runTask = async () => {
			const ledger = readTaskLedger(rt.paths);
			branchAtRunTime = [...ledger.values()][0]?.worktreeBranch;
			contextsBeforeRun = [...seenContexts];
			return { status: "done", text: "ok" };
		};
		try {
			const created = await rt.createTask("w1", "isolated write task for an idle member", undefined, undefined, { isolate: true });
			await rt.settlePending(5_000);
			expect(branchAtRunTime, `an idle member\'s first isolated task must have worktreeBranch on disk before it starts: actual ${JSON.stringify(branchAtRunTime)}`).toBe(`steward/${created.taskId}`);
			const savedBranch = readTaskLedger(rt.paths).get(created.taskId)?.worktreeBranch;
			expect(savedBranch, `the persisted ledger should keep worktreeBranch: ${JSON.stringify(savedBranch)}`).toBe(`steward/${created.taskId}`);
			const lastBeforeRun = contextsBeforeRun.at(-1) ?? "";
			expect(lastBeforeRun.includes(`steward/${created.taskId}`) && lastBeforeRun.includes("tasks=1"), `the last state block pushed before the run must already include the new worktree branch and the active state: ${JSON.stringify(contextsBeforeRun)}`).toBeTruthy();
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/pause-resume-parallel-metrics: four parallel review tickets of a non-writing role keep conserved usage across pause/resume and restart, all nonzero, without rerunning submitted ones", async () => {
	const { readTaskMetrics } = __load3;
	const makeUsage = (total: number) => ({
		input: Math.floor(total * 0.2),
		output: Math.floor(total * 0.1),
		cacheRead: total - Math.floor(total * 0.2) - Math.floor(total * 0.1),
		cacheWrite: 0,
		total,
	});
	const setupReviewerProject = (prefix: string) => {
		const { dir, paths } = freshProject(prefix);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "alan", codename: "Alana", role: "reviewer", department: "" }]);
		saveTeam(paths, team);
		return { dir, paths };
	};

	// Scene 1: in one process 4 parallel review tasks burn 100k of usage before pause; after resume they burn another 300k and all report(done) + finish_task inside the recovery turn.
	{
		const { dir, paths } = setupReviewerProject("pause-resume-4-same-proc");
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-pr-4-same", deliverToBoss: () => {} }));
		let runCalls = 0;
		const t1Entered = deferred<void>();
		const holdFirst = deferred<void>();
		const resumedEntered = deferred<void>();
		const allowResumedExit = deferred<void>();
		rt.pool.setContext = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {
			holdFirst.resolve();
		};
		rt.pool.runTask = async (_name, _prompt, _timeout, signal) => {
			runCalls += 1;
			if (runCalls === 1) {
				t1Entered.resolve();
				await holdFirst.promise;
				if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
				return { status: "done", text: "first" };
			}
			resumedEntered.resolve();
			await allowResumedExit.promise;
			return { status: "done", text: "resumed turn done" };
		};
		rt.start();
		const emit = rt.pool.eventHandlers[0];
		try {
			const t1 = await rt.createTask("alan", "review ticket fe9ec8");
			await t1Entered.promise;
			const t2 = await rt.createTask("alan", "review ticket 76a2fe");
			const t3 = await rt.createTask("alan", "review ticket d8c059");
			const t4 = await rt.createTask("alan", "review ticket f329a1");
			const ids = [t1.taskId, t2.taskId, t3.taskId, t4.taskId];

			// 4 tasks active before the pause, consuming 100k / $0.20.
			emit?.("alan", { kind: "usage", generation: 1, usage: makeUsage(100_000), cost: 0.2 });

			const paused = await rt.pauseWork("temporary pause");
			expect(paused.ok && paused.pausedTasks === 4, `all 4 review tickets should pause: ${JSON.stringify(paused)}`).toBeTruthy();

			const resumed = await rt.resumeWork();
			expect(resumed.ok && resumed.resumedTasks === 4, `all 4 review tickets should resume: ${JSON.stringify(resumed)}`).toBeTruthy();
			await resumedEntered.promise;

			// After resume they consume up to 400k / $0.80 inside the head-of-queue turn (+300k / $0.60) and finish one after another.
			emit?.("alan", { kind: "usage", generation: 1, usage: makeUsage(400_000), cost: 0.8 });
			for (const id of ids) {
				emit?.("alan", { kind: "report", generation: 1, taskId: id, reportKind: "done", escalate: false, text: `review done ${id}` });
				await new Promise((r) => setImmediate(r));
			}
			allowResumedExit.resolve();
			await rt.settlePending(5_000);

			for (const id of ids) {
				const fin = await rt.finishTask("boss", id, { outcome: "done", summary: "accepted" });
				expect(fin.ok, `closing should succeed: ${id} -> ${JSON.stringify(fin)}`).toBeTruthy();
			}

			expect(runCalls, `a resumed tail ticket that already submitted must not trigger another LLM run: runCalls=${runCalls}`).toBe(2);
			const metrics = readTaskMetrics(paths).filter((m) => ids.includes(m.taskId));
			expect(metrics.length, `each of the 4 review tickets should write exactly 1 metrics row: ${JSON.stringify(metrics)}`).toBe(4);
			for (const id of ids) {
				const rec = metrics.find((m) => m.taskId === id);
				expect(rec && rec.usage.total > 0 && rec.cost > 0, `task ${id} must not show 0 usage / 0 cost: ${JSON.stringify(rec)}`).toBeTruthy();
			}
			const totalTokens = metrics.reduce((acc, m) => acc + m.usage.total, 0);
			const totalCost = metrics.reduce((acc, m) => acc + m.cost, 0);
			expect(totalTokens, `the 4 review tickets should conserve 400000 total tokens, actual ${totalTokens}`).toBe(400_000);
			expect(Math.abs(totalCost - 0.8), `the 4 review tickets should conserve 0.8 total cost, actual ${totalCost}`).toBeLessThan(1e-6);
		} finally {
			holdFirst.resolve();
			allowResumedExit.resolve();
			await rt.stopAndWait();
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}

	// Scene 2: /reload or a restart during pause (a new StewardRuntime instance) -- pause.json must restore the shared buckets losslessly and keep sharing post-resume consumption.
	{
		const { dir, paths } = setupReviewerProject("pause-resume-4-reload");
		const rt1: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-pr-4-reload", deliverToBoss: () => {} }));
		const t1Entered = deferred<void>();
		const holdFirst = deferred<void>();
		rt1.pool.setContext = async () => {};
		rt1.pool.insert = async () => "";
		rt1.pool.say = async () => {};
		rt1.pool.abort = async () => {
			holdFirst.resolve();
		};
		rt1.pool.runTask = async (_name, _prompt, _timeout, signal) => {
			t1Entered.resolve();
			await holdFirst.promise;
			if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
			return { status: "done", text: "first" };
		};
		rt1.start();
		const emit1 = rt1.pool.eventHandlers[0];
		let ids = [];
		try {
			const t1 = await rt1.createTask("alan", "review 1 across reload");
			await t1Entered.promise;
			const t2 = await rt1.createTask("alan", "review 2 across reload");
			const t3 = await rt1.createTask("alan", "review 3 across reload");
			const t4 = await rt1.createTask("alan", "review 4 across reload");
			ids = [t1.taskId, t2.taskId, t3.taskId, t4.taskId];
			emit1?.("alan", { kind: "usage", generation: 1, usage: makeUsage(200_000), cost: 0.4 });
			const paused = await rt1.pauseWork("pause before restart");
			expect(paused.ok && paused.pausedTasks === 4, `4 tasks should pause before the restart: ${JSON.stringify(paused)}`).toBeTruthy();
		} finally {
			holdFirst.resolve();
			await rt1.stopAndWait();
			rt1.stop();
		}

		// Build a brand-new runtime to simulate /reload or a restart.
		const rt2: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-pr-4-reload", deliverToBoss: () => {} }));
		const resumedEntered = deferred<void>();
		const allowResumedExit = deferred<void>();
		rt2.pool.setContext = async () => {};
		rt2.pool.insert = async () => "";
		rt2.pool.say = async () => {};
		rt2.pool.runTask = async () => {
			resumedEntered.resolve();
			await allowResumedExit.promise;
			return { status: "done", text: "reloaded resume done" };
		};
		rt2.start();
		const emit2 = rt2.pool.eventHandlers[0];
		try {
			const resumed = await rt2.resumeWork();
			expect(resumed.ok && resumed.resumedTasks === 4, `4 tasks should resume after the restart: ${JSON.stringify(resumed)}`).toBeTruthy();
			await resumedEntered.promise;
			// After the restart another 200k / $0.40 (400k / $0.80 cumulative).
			emit2?.("alan", { kind: "usage", generation: 1, usage: makeUsage(400_000), cost: 0.8 });
			for (const id of ids) {
				emit2?.("alan", { kind: "report", generation: 1, taskId: id, reportKind: "done", escalate: false, text: `review done across reload ${id}` });
				await new Promise((r) => setImmediate(r));
			}
			allowResumedExit.resolve();
			await rt2.settlePending(5_000);
			for (const id of ids) {
				const fin = await rt2.finishTask("boss", id, { outcome: "done", summary: "accepted" });
				expect(fin.ok, `closing after restart should succeed: ${id}`).toBeTruthy();
			}
			const metrics = readTaskMetrics(paths).filter((m) => ids.includes(m.taskId));
			expect(metrics.length, `after restart/resume each of the 4 review tickets should write exactly 1 metrics row: ${JSON.stringify(metrics)}`).toBe(4);
			for (const id of ids) {
				const rec = metrics.find((m) => m.taskId === id);
				expect(rec && rec.usage.total === 100_000 && Math.abs(rec.cost - 0.2) < 1e-6, `task ${id} should keep the full pre-pause + post-resume share (100k / 0.2): ${JSON.stringify(rec)}`).toBeTruthy();
			}
		} finally {
			allowResumedExit.resolve();
			await rt2.stopAndWait();
			rt2.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}

	// Scene 3: a fresh process with no pause.json while the ledger already holds 4 active review tasks; when one newly dispatched / reactivated task starts,
	//         the 4 sibling review tasks must join the sharing set too instead of the single reactivated task swallowing it all and recording 0.
	{
		const { dir, paths } = setupReviewerProject("pause-resume-4-sibling-reactivate");
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-pr-4-sibling", deliverToBoss: () => {} }));
		const ids = ["t-rev-fe9ec8", "t-rev-76a2fe", "t-rev-d8c059", "t-rev-f329a1"];
		const runEntered = deferred<void>();
		const allowExit = deferred<void>();
		rt.pool.setContext = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			runEntered.resolve();
			await allowExit.promise;
			return { status: "done", text: "done" };
		};
		rt.start();
		const emit = rt.pool.eventHandlers[0];
		try {
			rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
				for (const id of ids) {
					setLoose(tasks, id, {
						taskId: id,
						target: "alan",
						assigner: "boss",
						assignerLabel: "boss",
						text: `pre-existing active review ${id}`,
						state: "active",
						reportPath: join(paths.root, "deliverables", `${id}.md`),
						createdAt: Date.now() - 600_000,
						generation: 1,
					});
				}
				markDirty();
			});
			// The 5th newly dispatched task enters executeTaskBody: it must bring the 4 existing active review tasks into the sharing set as well.
			const t5 = await rt.createTask("alan", "the 5th trigger task");
			await runEntered.promise;
			emit?.("alan", { kind: "usage", generation: 1, usage: makeUsage(500_000), cost: 1.0 });
			for (const id of ids) {
				emit?.("alan", { kind: "report", generation: 1, taskId: id, reportKind: "done", escalate: false, text: `review conclusion ${id}` });
				await new Promise((r) => setImmediate(r));
			}
			allowExit.resolve();
			await rt.settlePending(5_000);
			for (const id of [...ids, t5.taskId]) {
				const fin = await rt.finishTask("boss", id, { outcome: "done", summary: "acceptance" });
				expect(fin.ok, `closing should succeed: ${id}`).toBeTruthy();
			}
			const metrics = readTaskMetrics(paths);
			for (const id of ids) {
				const rec = metrics.find((m) => m.taskId === id);
				expect(rec && rec.usage.total === 100_000 && Math.abs(rec.cost - 0.2) < 1e-6, `the pre-existing active review ticket ${id} must not be swallowed by the single reactivated task and recorded as 0: ${JSON.stringify(rec)}`).toBeTruthy();
			}
			const m5 = metrics.find((m) => m.taskId === t5.taskId);
			expect(m5 && m5.usage.total === 100_000, `the 5th task should get its own 1/5 share: ${JSON.stringify(m5)}`).toBeTruthy();
		} finally {
			allowExit.resolve();
			await rt.stopAndWait();
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

it("task-model/batch-finish-task: boss and manager finish_task batch-close taskIds in one call (children before parent/root, partial failures reported item by item, RPC and status formatting)", async () => {
	const { createFinishTaskTool } = __load4;
	const { createMemberFinishTaskTool } = __load5;
	const { describeTool } = __load6;
	const { dir, paths } = freshProject("batch-finish-task");
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Cade", role: "manager", department: "eng" },
		{ name: "w1", codename: "Nina", role: "worker", department: "eng" },
		{ name: "w2", codename: "Cody", role: "worker", department: "eng" },
	]);
	team.departments = [{ name: "eng", manager: "m1", members: ["m1", "w1", "w2"] }];
	saveTeam(paths, team);

	const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
	rt.start();
	rt.pool.setContext = async () => {};
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	try {
		const now = Date.now();
		// 1) One boss batch finish: put root task t-root first and repeat t-sub1, so it must topologically sort, finishing sub-tasks before the root task
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			setLoose(tasks, "t-root", {
				taskId: "t-root",
				target: "boss",
				assigner: "boss",
				assignerLabel: "boss",
				text: "overall goal root task",
				state: "active",
				reportPath: `${paths.root}/deliverables/t-root.md`,
				createdAt: now,
			});
			setLoose(tasks, "t-sub1", {
				taskId: "t-sub1",
				target: "m1",
				assigner: "boss",
				assignerLabel: "boss",
				parentTaskId: "t-root",
				rootTaskId: "t-root",
				text: "child task 1",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.root}/deliverables/t-sub1.md`,
				createdAt: now,
				generation: 1,
			});
			setLoose(tasks, "t-sub2", {
				taskId: "t-sub2",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				parentTaskId: "t-root",
				rootTaskId: "t-root",
				text: "child task 2",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.root}/deliverables/t-sub2.md`,
				createdAt: now,
				generation: 1,
			});
			markDirty();
		}, { strict: true });

		const clearedPlans: PlanEntry[] = [];
		const bossTool = createFinishTaskTool(() => rt as unknown as StewardRuntime, (entry: PlanEntry) => clearedPlans.push(entry));
		const batchRes = await callTool(bossTool, "call-batch-1", { taskIds: ["t-root", "t-sub1", "t-sub2", "t-sub1"] });
		expect(!batchRes.isError, `out-of-order [root, child1, child2] should batch-close in one call: ${textOf(batchRes)}`).toBeTruthy();
		expect(batchRes.details?.status === "batch" && batchRes.details.succeeded === 3 && batchRes.details.failed === 0, `receipt details should record 3 succeeded, 0 failed: ${JSON.stringify(batchRes.details)}`).toBeTruthy();
		expect(rt.assignedTasks.size, `the ledger should be empty after batch closing, actual remaining: ${[...rt.assignedTasks.keys()].join(",")}`).toBe(0);
		expect(clearedPlans.some((entry) => entry.taskId === "t-root" && entry.bossPlan === null), `batch closing that includes the root should write a bossPlan=null snapshot: ${JSON.stringify(clearedPlans)}`).toBeTruthy();

		// 2) Partial failure does not block: one pending-review success + one parent with unsettled children refusing done + one missing task
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			setLoose(tasks, "t-ok", {
				taskId: "t-ok",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "closable",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.root}/deliverables/t-ok.md`,
				createdAt: now,
				generation: 1,
			});
			setLoose(tasks, "t-parent-blocked", {
				taskId: "t-parent-blocked",
				target: "m1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "parent task with unclosed children",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.root}/deliverables/t-parent-blocked.md`,
				createdAt: now,
				generation: 1,
			});
			setLoose(tasks, "t-open-child", {
				taskId: "t-open-child",
				target: "w2",
				assigner: "m1",
				assignerLabel: "Cade",
				assignerDepartment: "eng",
				parentTaskId: "t-parent-blocked",
				text: "in-flight child not in this batch",
				state: "active",
				reportPath: `${paths.root}/deliverables/t-open-child.md`,
				createdAt: now,
				generation: 1,
			});
			markDirty();
		}, { strict: true });
		const partialRes = await callTool(bossTool, "call-batch-2", { taskIds: ["t-ok", "t-parent-blocked", "t-ghost"] });
		expect(partialRes.isError, `partial failures should set isError=true to alert the model: ${JSON.stringify(partialRes)}`).toBe(true);
		expect(partialRes.details?.status === "batch" && partialRes.details.succeeded === 1 && partialRes.details.failed === 2, `it should count exactly 1 succeeded and 2 failed: ${JSON.stringify(partialRes.details)}`).toBeTruthy();
		expect(!rt.assignedTasks.has("t-ok") && rt.assignedTasks.has("t-parent-blocked"), "t-ok succeeded and should be removed; the failed t-parent-blocked should stay").toBeTruthy();

		// 3) A manager finishing multiple subordinate tasks in one batch through member_rpc
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			setLoose(tasks, "t-m1", {
				taskId: "t-m1",
				target: "w1",
				assigner: "m1",
				assignerLabel: "Cade",
				assignerDepartment: "eng",
				assignerGeneration: 1,
				text: "eng task A",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.root}/deliverables/t-m1.md`,
				createdAt: now,
				generation: 1,
			});
			setLoose(tasks, "t-m2", {
				taskId: "t-m2",
				target: "w2",
				assigner: "m1",
				assignerLabel: "Cade",
				assignerDepartment: "eng",
				assignerGeneration: 1,
				text: "eng task B",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.root}/deliverables/t-m2.md`,
				createdAt: now,
				generation: 1,
			});
			markDirty();
		}, { strict: true });

		const memberTool = createMemberFinishTaskTool(
			1,
			() => true,
			async (event) => rt.delivery.handleMemberRpc({ name: "m1", generation: 1 }, event),
		);
		const emptyRefusal = await callTool(memberTool, "m-empty", {});
		expect(emptyRefusal.isError, "empty taskId/taskIds should be rejected").toBe(true);

		const mgrBatch = await callTool(memberTool, "m-batch", { taskIds: ["t-m1", "t-m2"] });
		expect(!mgrBatch.isError, `a manager batch-closing via member_rpc should succeed: ${textOf(mgrBatch)}`).toBeTruthy();
		expect(!rt.assignedTasks.has("t-m1") && !rt.assignedTasks.has("t-m2"), "after a manager batch-closes, both subordinate tickets should be removed").toBeTruthy();

		// 4) State formatting stays compatible with taskIds
		const detail = describeTool("finish_task", { taskIds: ["t-m1", "t-m2"], outcome: "done" });
		expect(detail, `describeTool should show the batch task ids: ${detail}`).toBe("finish_task t-m1、t-m2 done");
	} finally {
		await rt.stopAndWait();
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
