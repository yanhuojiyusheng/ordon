/**
 * Domain B (`task-ledger-persist`): restart recovery, queueing and dir claiming.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import type { WorktreeRecord } from "../../src/workflow/worktree.ts";
import { spawnProbe } from "../helpers/child-probe.ts";
import { freshProject } from "../helpers/fixture.ts";
import type { RunRecord } from "./_ledger-fixture.ts";
import {
	asError,
	buildTeam,
	doneOutcome,
	expectDefined,
	freshGitProject,
	okResult,
	parkCompletedAAndBusyB,
	probeScript,
	reworkPromptReaches,
	runtimeInternals,
	stubPool,
	tasksInternals,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/D11-update_task reject queuing: when member is in B's worktree, A only persists queued, receipt does not falsely report active, after B settles A runs in A's worktree and submits report", async () => {
	const fixture = freshGitProject("ledger-requeue-update");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-requeue-update",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const aId = "t-20261207140000-requeue-update-a";
	const bId = "t-20261207140001-requeue-update-b";
	let bGate;
	let wtA: WorktreeRecord | undefined;
	const dirChecks: Array<{ state: string | undefined; dirReady: boolean }> = [];
	const realSetMemberDir = rt.pool.setMemberDir.bind(rt.pool);
	// Stuck exactly at the dir-switch step: the old code wrote the ledger to active first, whereas the fixed version must still be queued.
	rt.pool.setMemberDir = async (...args) => {
		if (wtA && args[1] === wtA.path) {
			const row = expectDefined(
				readTaskLedger(fixture.paths).get(aId),
				"Precondition: row must exist",
			);
			dirChecks.push({
				state: row?.state,
				dirReady: rt.pending.get(aId)?.dirReady === true,
			});
		}
		await realSetMemberDir(...args);
	};
	try {
		const parked = await parkCompletedAAndBusyB(fixture, rt, aId, bId);
		bGate = parked.bGate;
		wtA = parked.wtA;
		// Real entry 1: a contract amendment on a task awaiting review goes through rework, and it can only queue while the member is busy.
		const updated = await rt.updateTask("boss", aId, {
			goal: "Task A: revised goal",
		});
		expect(
			updated.ok,
			`update_task must succeed: ${JSON.stringify(updated)}`,
		).toBeTruthy();
		expect(
			okResult(updated, "update_task must succeed").state,
			`The receipt must write queued according to the ledger's true state: ${JSON.stringify(updated)}`,
		).toBe("queued");
		expect(
			updated.message.includes("queued") && !updated.message.includes("active"),
			`update_task must not falsely report active while the member is still in B's worktree: ${updated.message}`,
		).toBeTruthy();
		const rowA = readTaskLedger(fixture.paths).get(aId);
		expect(
			rowA?.state === "queued" && rowA?.reportedDone === false,
			`Ledger must persist queued and clear reportedDone: ${JSON.stringify(rowA)}`,
		).toBeTruthy();
		expect(
			rowA?.run?.reworkWorktree?.path,
			`Queued row must still be attached to original A's worktree: ${JSON.stringify(rowA?.run?.reworkWorktree)}`,
		).toBe(expectDefined(parked.wtA, "Precondition: parked must exist").path);
		expect(
			rowA?.run?.reworkPrompt?.includes("contract of task"),
			`Rework body must be persisted with the queued row (credential for restart recovery): ${JSON.stringify(rowA?.run?.reworkPrompt)}`,
		).toBe(true);
		expect(
			rt.pending.get(aId)?.started,
			"Queued A must not be marked started early",
		).toBe(undefined);
		expect(
			parked.runs.length,
			`A must not start a third round while queued: ${JSON.stringify(parked.runs.map((r) => r.index))}`,
		).toBe(2);
		const snapshot = expectDefined(
			rt.memberContextOf("w1", true),
			"Precondition: snapshot must exist",
		);
		expect(
			snapshot?.state.includes("queued=1") &&
				snapshot.state.includes("[TASKS active=1 queued=1]") &&
				snapshot.state.includes(`${aId} [queued]`),
			`Member snapshot must explicitly mark A as queued (B still active):\n${snapshot?.state}`,
		).toBeTruthy();
		expect(
			snapshot.state.includes("revised goal"),
			"Member snapshot must carry the latest contract body",
		).toBeTruthy();
		// Change the contract once more while queued: the receipt must still say queued.
		const refined = await rt.updateTask("boss", aId, {
			context: "add a piece of queuing-period context",
		});
		expect(
			refined.ok && refined.state === "queued",
			`Second revision during queuing must still truthfully mark queued: ${JSON.stringify(refined)}`,
		).toBeTruthy();
		expect(
			!refined.message.includes("active"),
			`Second revision during queuing must not falsely report active: ${refined.message}`,
		).toBeTruthy();
		expect(
			readTaskLedger(fixture.paths).get(aId)?.state,
			"The second revision must not write queued A as active early",
		).toBe("queued");
		expect(
			readTaskLedger(fixture.paths)
				.get(aId)
				?.text.includes("add a piece of queuing-period context"),
			"Contract revisions during queuing must land in the ledger body (not lost on restart):" +
				JSON.stringify(readTaskLedger(fixture.paths).get(aId)?.text),
		).toBe(true);
		// A only gets its turn after B wraps up: the directory must be A's worktree, and the ledger was already active at the run start.
		bGate.resolve();
		await parked.aEntered.promise;
		expect(
			dirChecks.length,
			`A start must actually reach setMemberDir: ${JSON.stringify(dirChecks)}`,
		).toBeGreaterThanOrEqual(1);
		expect(
			dirChecks.every(
				(item) => item.state === "queued" && item.dirReady === false,
			),
			`before directory switch completes, the ledger must still be queued and dirReady false: ${JSON.stringify(dirChecks)}`,
		).toBeTruthy();
		const aRun = expectDefined(parked.runs[2], "Precondition: aRun must exist");
		expect(
			aRun &&
				aRun.index === 3 &&
				aRun.dir ===
					expectDefined(parked.wtA, "Precondition: parked must exist").path,
			`A must switch back to original worktree after its turn: ${JSON.stringify(aRun)}`,
		).toBeTruthy();
		expect(
			aRun.state,
			`Ledger may be active only when it is A's turn to run: ${JSON.stringify(aRun.state)}`,
		).toBe("active");
		// The start prompt points at the latest contract only ([TASKS] / get_task) and no longer re-pastes the stale rework body saved at enqueue time.
		expect(
			aRun.prompt.includes("[TASKS]") &&
				aRun.prompt.includes(aId) &&
				aRun.prompt.includes("get_task"),
			`Queued rework start prompt must point to the latest contract and get_task: ${aRun.prompt}`,
		).toBeTruthy();
		expect(
			!aRun.prompt.includes("Contract updated"),
			`Queued rework start prompt must no longer paste the old reworkPrompt full text: ${aRun.prompt}`,
		).toBeTruthy();
		expect(
			parked.runs.length,
			`The same task body must not be mistakenly delivered as an extra round: ${JSON.stringify(parked.runs.map((r) => r.index))}`,
		).toBe(3);
		await rt.settlePending(5000);
		const finalA = readTaskLedger(fixture.paths).get(aId);
		expect(
			finalA?.state === "pending_review" &&
				finalA?.lastReportText?.includes("A rework complete") === true,
			`A running in correct directory must submit report normally: ${JSON.stringify(finalA)}`,
		).toBeTruthy();
	} finally {
		bGate?.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/D12-rework_task queuing + restart recovery: queued row with sessionId returns to original A's worktree after restart, and does not mistakenly recover B who already submitted", async () => {
	const fixture = freshGitProject("ledger-requeue-restart");
	buildTeam(fixture);
	const sessionId = "sess-requeue-restart";
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId,
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const aId = "t-20261207140000-requeue-restart-a";
	const bId = "t-20261207140001-requeue-restart-b";
	let bGate;
	let wtA: WorktreeRecord | undefined;
	try {
		const parked = await parkCompletedAAndBusyB(fixture, rt, aId, bId);
		bGate = parked.bGate;
		wtA = parked.wtA;
		const talk = await rt.reworkTask(
			"boss",
			aId,
			"Rejected: add A's restart regression",
		);
		expect(
			talk.ok,
			`rework_task must succeed: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		expect(
			okResult(talk, "rework_task must succeed").state,
			`rework_task receipt must be queued: ${JSON.stringify(talk)}`,
		).toBe("queued");
		expect(
			talk.message.includes("queued") && !talk.message.includes("active"),
			`rework_task must not falsely report active: ${talk.message}`,
		).toBeTruthy();
		const rowA = readTaskLedger(fixture.paths).get(aId);
		expect(
			rowA?.state === "queued" &&
				rowA?.run?.reworkPrompt?.includes("restart regression") === true,
			`Queued row must persist queued and rework body: ${JSON.stringify(rowA)}`,
		).toBeTruthy();
		expect(parked.runs.length, "Must not start A's round during queuing").toBe(
			2,
		);
		// Simulate a crash: interrupted while A is still at the queue tail; B wraps up normally and the process stops; the ledger keeps the queued row as recovery evidence.
		rt.pending.get(aId)?.cancellation.abort();
		bGate.resolve();
		await rt.settlePending(5000);
	} finally {
		bGate?.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
	const rt2 = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId,
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt2);
	const resumedRuns: RunRecord[] = [];
	const dirChecks: Array<{ state: string | undefined; dirReady: boolean }> = [];
	const realSetMemberDir = rt2.pool.setMemberDir.bind(rt2.pool);
	// The recovery entry must also stay queued until it really switches directory; the old code wrote active early inside queueTask.
	rt2.pool.setMemberDir = async (...args) => {
		if (args[1] === wtA.path) {
			const row = readTaskLedger(fixture.paths).get(aId);
			dirChecks.push({
				state: row?.state,
				dirReady: rt2.pending.get(aId)?.dirReady === true,
			});
		}
		await realSetMemberDir(...args);
	};
	rt2.pool.runTask = async (name, prompt) => {
		resumedRuns.push({
			name,
			prompt,
			dir: rt2.pool.memberDir(name),
			state: readTaskLedger(fixture.paths).get(aId)?.state,
		});
		return doneOutcome("Completed after restart");
	};
	try {
		const resumed = rt2.tasks.resumeTasks();
		expect(
			resumed,
			`Queued row with sessionId must be resumed and not drag along submitted B: resumed=${resumed}`,
		).toBe(1);
		await rt2.settlePending(5000);
		expect(
			resumedRuns.length,
			`After restore only one round of A should run: ${resumedRuns.length}`,
		).toBe(1);
		expect(
			dirChecks.length,
			`Restored A must actually reach setMemberDir: ${JSON.stringify(dirChecks)}`,
		).toBeGreaterThanOrEqual(1);
		expect(
			dirChecks.every(
				(item) => item.state === "queued" && item.dirReady === false,
			),
			`Before restore dir switch completes, ledger must still be queued and dirReady false: ${JSON.stringify(dirChecks)}`,
		).toBeTruthy();
		const run = expectDefined(resumedRuns[0], "Precondition: run must exist");
		expect(
			expectDefined(run, "Precondition: run must exist").dir,
			`Restored A must return to original worktree: ${expectDefined(run, "precondition: run must exist").dir} vs ${wtA.path}`,
		).toBe(wtA.path);
		expect(
			expectDefined(run, "Precondition: run must exist").state,
			`Ledger may be active only at restore run start: ${expectDefined(run, "precondition: run must exist").state}`,
		).toBe("active");
		expect(
			expectDefined(run.prompt, "Precondition: run must exist").includes(
				"[TASKS]",
			) &&
				expectDefined(run.prompt, "Precondition: run must exist").includes(
					"get_task",
				),
			`restart-recovered rework start prompt must point to the latest contract: ${expectDefined(run, "precondition: run must exist").prompt}`,
		).toBeTruthy();
		expect(
			!expectDefined(run.prompt, "Precondition: run must exist").includes(
				"restart regression",
			),
			`restart-recovered start prompt must not re-paste the full old reworkPrompt: ${run.prompt}`,
		).toBeTruthy();
		const rowA = readTaskLedger(fixture.paths).get(aId);
		expect(
			rowA?.state === "pending_review" &&
				rowA?.lastReportText?.includes("Completed after restart") === true,
			`After restore must submit report normally when done: ${JSON.stringify(rowA)}`,
		).toBeTruthy();
	} finally {
		await rt2.stopAndWait();
		rt2.stop();
	}
});
it("task-ledger-persist/D13-Isolated rework start chdir failure: before chdir ledger still queued, on failure does not write active nor deliver", async () => {
	const fixture = freshGitProject("ledger-requeue-start-fail");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-requeue-start-fail",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const aId = "t-20261207140000-requeue-start-fail-a";
	const bId = "t-20261207140001-requeue-start-fail-b";
	let bGate;
	let failedAt: { state: string | undefined; dirReady: boolean } | undefined;
	try {
		const parked = await parkCompletedAAndBusyB(fixture, rt, aId, bId);
		bGate = parked.bGate;
		const talk = await rt.reworkTask(
			"boss",
			aId,
			"Rejection: startup failure gate",
		);
		expect(
			talk.ok && talk.state === "queued",
			`Precondition: A must be queued first: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		const realSetMemberDir = rt.pool.setMemberDir.bind(rt.pool);
		rt.pool.setMemberDir = async (...args) => {
			if (
				args[1] ===
				expectDefined(parked.wtA, "Precondition: parked must exist").path
			) {
				const row = readTaskLedger(fixture.paths).get(aId);
				failedAt = {
					state: row?.state,
					dirReady: rt.pending.get(aId)?.dirReady === true,
				};
				throw new Error("D13 intentionally fail directory switch");
			}
			await realSetMemberDir(...args);
		};
		bGate.resolve();
		await rt.settlePending(5000);
		expect(failedAt, "A's start must actually reach setMemberDir").not.toBe(
			undefined,
		);
		expect(
			expectDefined(failedAt, "Precondition: failedAt must exist").state ===
				"queued" &&
				expectDefined(failedAt, "Precondition: failedAt must exist")
					.dirReady === false,
			`on directory switch failure, the ledger must not have written active: ${JSON.stringify(failedAt)}`,
		).toBeTruthy();
		expect(
			parked.runs.length,
			`on directory switch failure, runTask must not be called: ${JSON.stringify(parked.runs.map((r) => r.index))}`,
		).toBe(2);
	} finally {
		bGate?.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/D14-Own queue tail: second consecutive rework only merges into current round's queued body, ledger stays queued until chdir, second segment not lost", async () => {
	const fixture = freshGitProject("ledger-own-tail");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-own-tail",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const aId = "t-20261207140000-own-tail-a";
	const runs: RunRecord[] = [];
	const runDone = Promise.withResolvers();
	let releaseGate;
	rt.pool.runTask = async (name, prompt) => {
		runs.push({
			name,
			prompt,
			dir: rt.pool.memberDir(name),
			state: readTaskLedger(fixture.paths).get(aId)?.state,
		});
		runDone.resolve();
		return doneOutcome("D14 complete");
	};
	try {
		const created = await rt.insert("w1", "Task A: first-round body", {
			taskId: aId,
			isolate: true,
		});
		expect(
			created.taskId,
			`Precondition: A task creation succeeds: ${JSON.stringify(created)}`,
		).toBe(aId);
		await rt.settlePending(5000);
		runs.length = 0;
		const wtA = expectDefined(
			rt.worktreeOf(aId),
			"Precondition: wtA must exist",
		);
		expect(
			wtA && readTaskLedger(fixture.paths).get(aId)?.state === "pending_review",
			"Precondition: A must have submitted report awaiting acceptance and retain the original worktree",
		).toBeTruthy();
		// Wedged before the real executeTaskBody: queueTask has attached A to the tail of that member's own queue, but started is still undefined.
		const entered = Promise.withResolvers();
		const release = Promise.withResolvers();
		releaseGate = release;
		const realExecute = tasksInternals(rt.tasks).executeTaskBody.bind(rt.tasks);
		tasksInternals(rt.tasks).executeTaskBody = async (...args) => {
			entered.resolve();
			await release.promise;
			return realExecute(...args);
		};
		const first = await rt.reworkTask(
			"boss",
			aId,
			"Rejection: first paragraph",
		);
		expect(
			first.ok && first.state === "active",
			`Precondition: first rework should be active: ${JSON.stringify(first)}`,
		).toBeTruthy();
		await entered.promise;
		expect(
			rt.pending.get(aId)?.started,
			"Precondition: the first rework segment must not have actually started yet",
		).toBe(undefined);
		expect(
			rt.taskQueues.get("w1"),
			"Precondition: the member's queue tail must be this A's own task (its own queue tail)",
		).toBe(rt.taskPromises.get(aId));
		const second = await rt.reworkTask(
			"boss",
			aId,
			"Rejected: second paragraph",
		);
		expect(
			second.ok,
			`The second rework must succeed: ${JSON.stringify(second)}`,
		).toBeTruthy();
		expect(
			okResult(second, "The second rework must succeed").state === "queued" &&
				readTaskLedger(fixture.paths).get(aId)?.state === "queued",
			`Own queue tail must stay queued before it starts, not become active early: ${JSON.stringify(second)}`,
		).toBeTruthy();
		expect(
			readTaskLedger(fixture.paths)
				.get(aId)
				?.run?.reworkPrompt?.includes("second paragraph"),
			`The second segment must merge into the same pending's persisted body: ${JSON.stringify(readTaskLedger(fixture.paths).get(aId)?.run?.reworkPrompt)}`,
		).toBe(true);
		expect(
			runs.length,
			`No turns may start during queuing: ${runs.length}`,
		).toBe(0);
		release.resolve();
		await runDone.promise;
		await rt.settlePending(5000);
		expect(
			runs.length,
			`Own queue tail must trigger only one round, not an extra round: ${runs.length}`,
		).toBe(1);
		expect(
			expectDefined(runs[0], "Precondition: runs[0] must exist").dir,
			`Must switch back to A's original worktree: ${expectDefined(runs[0], "precondition: runs[0] must exist").dir} vs ${wtA.path}`,
		).toBe(wtA.path);
		expect(
			expectDefined(runs[0], "Precondition: runs[0] must exist").state,
			`The ledger may be active only before the real runTask: ${expectDefined(runs[0], "Precondition: runs[0] must exist").state}`,
		).toBe("active");
		expect(
			expectDefined(
				runs[0],
				"Precondition: runs[0] must exist",
			).prompt.includes("first paragraph") &&
				!expectDefined(
					runs[0],
					"Precondition: runs[0] must exist",
				).prompt.includes("second paragraph") &&
				reworkPromptReaches(
					expectDefined(runs[0], "Precondition: runs[0] must exist").prompt,
					readTaskLedger(fixture.paths).get(aId),
					"second paragraph",
				),
			`Early section follows the prompt, latest section carried by ledger and points to get_task: ${expectDefined(runs[0], "precondition: runs[0] must exist").prompt}`,
		).toBeTruthy();
		expect(
			readTaskLedger(fixture.paths).get(aId)?.state,
			"D14 must submit report normally after finishing",
		).toBe("pending_review");
	} finally {
		releaseGate?.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/update-task-cross-process: out-of-lock merge must not overwrite contract fields already written by another process", async () => {
	// Real child process + real SQLite lock: the child takes the state.sqlite exclusive lock and blocks; the parent reads the snapshot outside the lock, merges,
	// then grabs the lock; if the merge came from a stale snapshot and writes blindly inside the lock, the child's already-written context/files get wiped.
	const untilFile = async (path: string, timeoutMs = 3000) => {
		const start = Date.now();
		while (Date.now() - start < timeoutMs) {
			if (existsSync(path)) return true;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		return false;
	};

	const failures = [];
	for (const mode of ["goal", "title"]) {
		const fixture = freshProject(`update-cross-${mode}`);
		buildTeam(fixture);

		const rt = runtimeInternals(
			new StewardRuntime({
				cwd: fixture.dir,
				sessionId: `sess-update-cross-${mode}`,
				deliverToBoss: () => {},
			}),
		);
		rt.pool.insert = async () => "";
		const task = await rt.createTask(
			"w1",
			`initial goal ${mode}\n- context: parent process to be updated`,
			"m_fix",
		);
		expect(
			typeof task.taskId,
			`A member task should be created: ${JSON.stringify(task)}`,
		).toBe("string");
		const readyFile = join(fixture.dir, `ready-${mode}`);
		const doneFile = join(fixture.dir, `done-${mode}`);
		const probe = spawnProbe(
			probeScript("update-task-cross-process.probe.ts"),
			{
				args: [fixture.dir, task.taskId, mode, readyFile, doneFile],
				cwd: fixture.dir,
			},
		);
		const child = probe.child;
		let failure;
		try {
			expect(
				await untilFile(readyFile),
				`The child process did not acquire the real SQLite lock (ready file missing): ${mode}`,
			).toBeTruthy();
			const res = await rt.updateTask(
				"boss",
				task.taskId,
				mode === "goal"
					? { goal: "Parent process's new goal" }
					: { title: "Parent process's new title" },
			);
			expect(
				res.ok,
				`Parent process update_task should succeed: ${JSON.stringify(res)}`,
			).toBeTruthy();
			expect(
				await untilFile(doneFile),
				`The child process did not finish writing (done file missing): ${mode}`,
			).toBeTruthy();
			const row = expectDefined(
				readTaskLedger(fixture.paths).get(task.taskId),
				"Precondition: row must exist",
			);
			expect(row, `Ledger row should exist: ${mode}`).not.toBe(undefined);
			if (mode === "goal") {
				expect(
					expectDefined(row.text, "Precondition: row must exist").includes(
						"Parent process's new goal",
					) &&
						expectDefined(row.text, "Precondition: row must exist").includes(
							"context added by the child process",
						),
					`goal-only update must preserve context written earlier by the child process: ${expectDefined(row, "precondition: row must exist").text}`,
				).toBeTruthy();
			} else {
				expect(
					expectDefined(row, "Precondition: row must exist").title,
					`title should have been updated: ${expectDefined(row, "precondition: row must exist").title}`,
				).toBe("Parent process's ne…");
				expect(
					expectDefined(
						row,
						"Precondition: row must exist",
					).brief?.files?.includes("src/child-file.ts"),
					`title-only update must preserve files written earlier by the child process: ${JSON.stringify(expectDefined(row, "precondition: row must exist").brief)}`,
				).toBeTruthy();
				expect(
					expectDefined(
						row,
						"Precondition: row must exist",
					).run?.files?.includes("src/child-file.ts"),
					`run.files must not be rewritten when patch.files is not passed: ${JSON.stringify(row.run?.files)}`,
				).toBeTruthy();
			}
		} catch (error) {
			failure = error;
		} finally {
			// The child may have exited long ago: check exitCode/signalCode first, or the exit listener attached afterwards waits forever (case timeout).
			if (child.exitCode === null && child.signalCode === null) {
				await new Promise((resolve) => {
					child.once("exit", resolve);
					child.kill("SIGKILL");
				});
			}
			await probe.done.catch(() => undefined);
			await rt.stopAndWait();
			rt.stop();
		}
		if (failure) failures.push(`${mode}: ${asError(failure).message}`);
	}
	// Run both modes and then aggregate failures, so an old-code regression shows at once whether goal-only and title-only each dropped the other's write.
	expect(failures.length, failures.join("\n")).toBe(0);
});
