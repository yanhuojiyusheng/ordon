/**
 * Cross-foreground pause state: `pause.json` is the single source of truth, never this process's memory.
 *
 * Two runtimes on one project stand in for two foregrounds: the one that was not asked to pause must still see a pause the other performed
 * (and refuse talk with a readable reason), and must drop the snapshot as soon as the other resumes - keeping `paused=true` after the file is
 * gone leaves a session refusing work forever.
 */

import { expect, it } from "vitest";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pauseStateFile } from "../../src/project/paths.ts";
import { mutateWorkflowLedger, readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { executeEffects } from "../../src/workflow/graph/effects.ts";
import { newEffects } from "../../src/workflow/graph/transitions.ts";
import type { WorkflowEngineHooks } from "../../src/workflow/graph/types.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import type { ReloadTask, RuntimeHost } from "../../src/workflow/runtime-types.ts";
import { appendLedger, buildTeam, freshGitProject, runSnapshot, runtimeInternals, stubPool, type RuntimeInternals } from "./_ledger-fixture.ts";

async function waitForCondition(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

async function startGateWorkflow(tag: string, sessionId: string) {
	const fixture = freshGitProject(tag);
	buildTeam(fixture);
	const gateScript = join(fixture.dir, "gate.cjs");
	const counterFile = join(fixture.dir, "gate-runs.log");
	const releaseFile = join(fixture.dir, "release-gate");
	writeFileSync(
		gateScript,
		[
			'const fs = require("node:fs");',
			"const [counter, release] = process.argv.slice(2);",
			'fs.appendFileSync(counter, "run\\n");',
			"const timer = setInterval(() => {",
			"  if (fs.existsSync(release)) {",
			"    clearInterval(timer);",
			"    process.exit(0);",
			"  }",
			"}, 25);",
		].join("\n"),
		"utf8",
	);
	const gateRuns = () =>
		existsSync(counterFile) ? readFileSync(counterFile, "utf8").trim().split("\n").filter(Boolean).length : 0;

	const runtime = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId, deliverToBoss: () => {} }));
	stubPool(runtime);
	runtime.start();
	const created = await runtime.createWf("boss", {
		name: `${tag}-gate`,
		nodes: {
			gate: {
				run: [
					`node ${JSON.stringify(gateScript)} ${JSON.stringify(counterFile)} ${JSON.stringify(releaseFile)}`,
				],
			},
			downstream: { run: [`node -e "console.log('downstream ok')"`] },
		},
		edges: ["gate -> downstream"],
	});
	expect(created.ok, created.message).toBe(true);
	const wfId = created.wfId!;
	const wf = () => readWorkflowLedger(fixture.paths).workflows[wfId];
	await waitForCondition(
		() => gateRuns() === 1 && wf()?.nodes.gate?.state === "running",
		10_000,
		"gate command running",
	);
	return { fixture, runtime, wfId, wf, gateRuns, releaseFile };
}

/** A runtime whose member turn stays "running" until `release()` is called, so the team has real work to pause. */
function makeBusyRuntime(dir: string, sessionId: string) {
	const runtime = runtimeInternals(new OrdonRuntime({ cwd: dir, sessionId, deliverToBoss: () => {} }));
	stubPool(runtime);
	let release = () => {};
	const hold = new Promise<void>((resolve) => {
		release = resolve;
	});
	let startedRunTask = false;
	let runningTurn = false;
	runtime.pool.abort = async () => {
		release();
	};
	runtime.pool.runTask = async (_target, _prompt, _timeoutMs, signal) => {
		startedRunTask = true;
		runningTurn = true;
		if (signal?.aborted) {
			runningTurn = false;
			return { status: "failed", text: "", error: "aborted" };
		}
		const onAbort = () => release();
		signal?.addEventListener("abort", onAbort, { once: true });
		await hold;
		signal?.removeEventListener("abort", onAbort);
		runningTurn = false;
		if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
		return { status: "done", text: "finished after the pause window" };
	};
	runtime.start();
	return { runtime, release: () => release(), started: () => startedRunTask, isRunning: () => runningTurn };
}

async function busyTeam(dir: string, sessionId: string, prompt: string, target = "w1") {
	const entry = makeBusyRuntime(dir, sessionId);
	const runtime = entry.runtime;
	const task = await runtime.createTask(target, prompt);
	// Wait until the turn really runs (otherwise pauseWork would answer "all members are idle, nothing to pause").
	for (let i = 0; i < 2_000 && !entry.started(); i += 1) await new Promise((r) => setImmediate(r));
	return { runtime, release: entry.release, isRunning: entry.isRunning, taskId: task.taskId };
}

/** Stub a runtime's turn so resumed tasks stay in flight until `release()`, recording that a turn really started. */
function holdResumedTurns(runtime: RuntimeInternals): { started: () => boolean; release: () => void } {
	let release = () => {};
	const hold = new Promise<void>((resolve) => {
		release = resolve;
	});
	let started = false;
	runtime.pool.runTask = async (_target, _prompt, _timeoutMs, signal) => {
		started = true;
		if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
		const onAbort = () => release();
		signal?.addEventListener("abort", onAbort, { once: true });
		await hold;
		signal?.removeEventListener("abort", onAbort);
		if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
		return { status: "done", text: "resumed turn finished" };
	};
	return { started: () => started, release: () => release() };
}

it("a foreground that read a pause drops it once the owning foreground resumes (the file is the truth, memory is only a snapshot)", async () => {
	const fixture = freshGitProject("pause-cross-resume");
	buildTeam(fixture);
	const a = await busyTeam(fixture.dir, "sess-pause-a", "long work to pause");
	const paused = await a.runtime.pauseWork("cross-foreground resume probe");
	expect(paused.ok && a.runtime.isPaused, `precondition: the owning foreground pauses: ${JSON.stringify(paused)}`).toBe(true);
	expect(existsSync(pauseStateFile(fixture.paths)), "precondition: the pause is shared through the file").toBe(true);

	// The second foreground reads the shared state (exactly what a fresh start or `canTakeUserInput` does).
	const b = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-pause-b", deliverToBoss: () => {} }));
	stubPool(b);
	b.start();
	expect(b.isPaused, "precondition: the second foreground must see the shared pause").toBe(true);

	const resumed = await a.runtime.resumeWork();
	expect(resumed.ok, `the owning foreground resumes: ${JSON.stringify(resumed)}`).toBe(true);
	expect(existsSync(pauseStateFile(fixture.paths)), "resume removes the shared pause file").toBe(false);

	// A plain reload must re-read the shared file: keeping the old snapshot would leave B paused forever with no file on disk saying so.
	b.reload();
	expect(b.isPaused, "after the owning foreground resumed, the stale pause snapshot must be dropped").toBe(false);
	expect(a.runtime.isPaused, "clearing B's snapshot must not touch A's own state").toBe(false);
	a.release();
});

it("a foreground that never paused refuses talk as soon as another foreground pauses", async () => {
	const fixture = freshGitProject("pause-cross-talk");
	buildTeam(fixture);
	const a = await busyTeam(fixture.dir, "sess-pause-talk-a", "work the other foreground pauses");
	const b = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-pause-talk-b", deliverToBoss: () => {} }));
	stubPool(b);
	b.start();
	expect(b.isPaused, "precondition: nothing is paused yet").toBe(false);
	const before = await b.sendTalk("m_fix", "w1", "a general note before the pause");
	expect(before.ok, `precondition: talk works while the team is running: ${JSON.stringify(before)}`).toBe(true);

	const paused = await a.runtime.pauseWork("pause from the other foreground");
	expect(paused.ok && a.runtime.isPaused, `the other foreground pauses: ${JSON.stringify(paused)}`).toBe(true);

	// The talk entry reloads the roster before deciding: that reload must also pick up the shared pause state.
	const during = await b.sendTalk("m_fix", "w1", "a note that must be refused while paused");
	expect(during.ok, `talk must be refused while the team is paused: ${JSON.stringify(during)}`).toBe(false);
	expect(during.message, "the refusal must say the team is paused and how to resume").toMatch(/paused/);
	expect(during.message).toMatch(/resume/);

	await a.runtime.resumeWork();
	b.reload();
	expect(b.isPaused, "after resume the second foreground is no longer paused").toBe(false);
	const after = await b.sendTalk("m_fix", "w1", "a note after the resume");
	expect(after.ok, `talk resumes once the team is resumed: ${JSON.stringify(after)}`).toBe(true);
	a.release();
});

it("an instance whose local pending/tracker say idle still pauses when another foreground is really running work", async () => {
	const fixture = freshGitProject("pause-foreign-running");
	buildTeam(fixture);
	const b = await busyTeam(fixture.dir, "sess-running-b", "work running in the other foreground");
	const a = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-idle-a", deliverToBoss: () => {} }));
	stubPool(a);
	a.start();
	expect(a.isPaused, "precondition: this instance is not paused and owns nothing").toBe(false);

	const paused = await a.pauseWork("pause while the other foreground runs a task");
	expect(paused.ok && a.isPaused, `the pause must be recorded, not answered as "all idle": ${JSON.stringify(paused)}`).toBe(
		true,
	);
	expect(paused.message, "the summary must name the work running in the other foreground").toMatch(/another foreground/);
	expect(existsSync(pauseStateFile(fixture.paths)), "the pause is shared through the file").toBe(true);
	// The task itself belongs to the other foreground: this instance can only report it, never abort it, so its turn is still running here.
	expect(b.isRunning(), "the other foreground's turn must not be aborted from this instance").toBe(true);

	await a.resumeWork();
	b.release();
});

it("two foregrounds pausing different members merge into one shared pause file instead of overwriting each other", async () => {
	const fixture = freshGitProject("pause-merge-owners");
	buildTeam(fixture);
	const a = await busyTeam(fixture.dir, "sess-merge-a", "turn running under foreground a");
	const b = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-merge-b", deliverToBoss: () => {} }));
	stubPool(b);
	let releaseB = () => {};
	const holdB = new Promise<void>((resolve) => {
		releaseB = resolve;
	});
	let startedB = false;
	b.pool.abort = async () => {
		releaseB();
	};
	b.pool.runTask = async (_target, _prompt, _timeoutMs, signal) => {
		startedB = true;
		if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
		const onAbort = () => releaseB();
		signal?.addEventListener("abort", onAbort, { once: true });
		await holdB;
		signal?.removeEventListener("abort", onAbort);
		if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
		return { status: "done", text: "turn running under foreground b" };
	};
	b.start();
	await b.createTask("w2", "turn running under foreground b");
	for (let i = 0; i < 2_000 && !startedB; i += 1) await new Promise((r) => setImmediate(r));

	expect((await a.runtime.pauseWork("a pauses its member")).ok).toBe(true);
	expect((await b.pauseWork("b pauses its member")).ok, "the second pause succeeds").toBe(true);

	const shared = JSON.parse(readFileSync(pauseStateFile(fixture.paths), "utf8")) as { tasks?: Array<{ target?: string }> };
	const targets = (shared.tasks ?? []).map((t) => t.target).sort();
	expect(targets, `both foregrounds' members must survive the merge: ${JSON.stringify(shared.tasks)}`).toEqual(["w1", "w2"]);

	// A fresh runtime (the fourth foreground after a restart) reads the union and can resume both.
	const c = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-merge-c", deliverToBoss: () => {} }));
	stubPool(c);
	c.start();
	expect(c.isPaused, "a fresh runtime sees the merged pause").toBe(true);
	const resumed = await c.resumeWork();
	expect(resumed.ok, `the merged pause resumes: ${JSON.stringify(resumed)}`).toBe(true);
	expect(existsSync(pauseStateFile(fixture.paths)), "resume clears the shared file").toBe(false);
	a.release();
	releaseB();
});

it("a pause request after another foreground resumed is written again instead of answered from a stale in-memory pause", async () => {
	const fixture = freshGitProject("pause-after-foreign-resume");
	buildTeam(fixture);
	const a = await busyTeam(fixture.dir, "sess-repause-a", "work that is paused twice");
	expect((await a.runtime.pauseWork("first pause")).ok).toBe(true);
	expect(existsSync(pauseStateFile(fixture.paths)), "precondition: the first pause is on disk").toBe(true);

	// Another foreground resumes: it owns no work, so it just clears the shared switch and removes the file.
	const b = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-repause-b", deliverToBoss: () => {} }));
	stubPool(b);
	b.start();
	const resumed = await b.resumeWork();
	expect(resumed.ok, `the other foreground resumes: ${JSON.stringify(resumed)}`).toBe(true);
	expect(existsSync(pauseStateFile(fixture.paths)), "precondition: its resume removed the shared file").toBe(false);

	// The first foreground still remembers "paused"; its next pause must not answer "already paused" and drop the request.
	const again = await a.runtime.pauseWork("second pause after the foreign resume");
	expect(a.runtime.isPaused, `the pause must be a live pause again: ${JSON.stringify(again)}`).toBe(true);
	expect(again.message, "the message must not claim the team is already paused").not.toMatch(/already paused/);
	expect(existsSync(pauseStateFile(fixture.paths)), "the pause is written back to the shared file").toBe(true);
	a.release();
});

it("firing a member keeps the other legacy talk-only pause entries instead of deleting the whole pause state", async () => {
	const fixture = freshGitProject("pause-fire-legacy-talk");
	buildTeam(fixture);
	// A pause state from an older single-instance version: no owner tags, only plain talk-only names, team-wide flag off.
	writeFileSync(
		pauseStateFile(fixture.paths),
		JSON.stringify({ version: 1, paused: false, talkMembers: ["w1", "w2"], updatedAt: Date.now() }),
		"utf8",
	);
	const rt = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-fire-legacy", deliverToBoss: () => {} }));
	stubPool(rt);
	rt.start();
	expect(rt.hasPausedTasks(), "precondition: the legacy talk-only pause record is loaded").toBe(true);
	expect(rt.isPaused, "precondition: the team-wide flag stays off").toBe(false);

	await rt.fire(["w1"]);
	expect(existsSync(pauseStateFile(fixture.paths)), "the fire must not delete the whole shared pause state").toBe(true);
	const shared = JSON.parse(readFileSync(pauseStateFile(fixture.paths), "utf8")) as {
		talkMembers?: Array<string | { name?: string }>;
	};
	const names = (shared.talkMembers ?? []).map((n) => (typeof n === "string" ? n : (n.name ?? "")));
	expect(names, `the surviving legacy entry must stay: ${JSON.stringify(shared.talkMembers)}`).toEqual(["w2"]);
});

it("an unrelated persist keeps a legacy talk entry's owner tag", async () => {
	const fixture = freshGitProject("pause-legacy-talk-by");
	buildTeam(fixture);
	writeFileSync(
		pauseStateFile(fixture.paths),
		JSON.stringify({
			version: 1,
			paused: false,
			talkMembers: [
				{ name: "w1", by: "legacy-owner" },
				{ name: "w2", by: "legacy-owner" },
			],
			updatedAt: Date.now(),
		}),
		"utf8",
	);
	const rt = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-new-owner", deliverToBoss: () => {} }));
	stubPool(rt);
	rt.start();
	await rt.fire(["w1"]);
	const shared = JSON.parse(readFileSync(pauseStateFile(fixture.paths), "utf8")) as {
		talkMembers?: Array<string | { name?: string; by?: string }>;
	};
	const w2 = (shared.talkMembers ?? []).find((n) => (typeof n === "string" ? n : n.name) === "w2");
	expect(w2 && typeof w2 !== "string" ? w2.by : undefined, "a legacy entry keeps its original owner instead of the persisting session").toBe(
		"legacy-owner",
	);
});

it("a task aborted by this foreground's own pause is not reported as another foreground's work", async () => {
	const fixture = freshGitProject("pause-local-aborted");
	buildTeam(fixture);
	const a = await busyTeam(fixture.dir, "sess-local-abort-a", "work this foreground pauses itself");
	expect((await a.runtime.pauseWork("own pause aborts the local turn")).ok).toBe(true);

	// Another foreground resumes (removing the shared file), so the next pause reloads an empty snapshot and can no longer
	// use `pausedTasks` as ownership evidence.
	const b = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-local-abort-b", deliverToBoss: () => {} }));
	stubPool(b);
	b.start();
	expect((await b.resumeWork()).ok).toBe(true);

	const again = await a.runtime.pauseWork("pause again after the local abort");
	expect(again.message, "the locally aborted task must not be reported as another foreground's work").not.toMatch(
		/another foreground/,
	);
	a.release();
});

/** Hold the project's main state lock from another connection (what a second process holding `state.sqlite` looks like). */
function holdStateLock(locks: string): () => void {
	const db = new DatabaseSync(join(locks, "state.sqlite"));
	db.exec("BEGIN EXCLUSIVE");
	return () => {
		try {
			db.exec("ROLLBACK");
		} catch {
			// // Nothing to roll back.
		}
		db.close();
	};
}

it("/ordon stop all clears the tasks on disk too instead of leaving them for the next foreground to resume", async () => {
	const fixture = freshGitProject("pause-stop-all-persist");
	buildTeam(fixture);
	const a = await busyTeam(fixture.dir, "sess-stop-all", "work cancelled by stop all");
	expect((await a.runtime.pauseWork("pause before stop all")).ok).toBe(true);
	const before = JSON.parse(readFileSync(pauseStateFile(fixture.paths), "utf8")) as { tasks?: unknown[] };
	expect((before.tasks ?? []).length, "precondition: the pause snapshot holds the in-flight task").toBe(1);

	const stopped = await a.runtime.stopWork("all");
	expect(stopped.ok, `stop all succeeds: ${JSON.stringify(stopped)}`).toBe(true);
	expect(existsSync(pauseStateFile(fixture.paths)), "the pause itself is kept: the team is still paused").toBe(true);
	const after = JSON.parse(readFileSync(pauseStateFile(fixture.paths), "utf8")) as { paused?: boolean; tasks?: unknown[] };
	expect((after.tasks ?? []).length, `the cancelled task must be gone from disk too: ${JSON.stringify(after)}`).toBe(0);
	expect(after.paused, "the team-wide pause flag stays on").toBe(true);
	a.release();
});

it("a pause that cannot be written (state lock held by another process) is reported instead of silently lost", async () => {
	const fixture = freshGitProject("pause-lock-held");
	buildTeam(fixture);
	const a = await busyTeam(fixture.dir, "sess-lock-held", "work paused while the lock is held");
	const releaseLock = holdStateLock(fixture.paths.locks);
	try {
		const paused = await a.runtime.pauseWork("pause under lock contention");
		expect(paused.ok, `the pause itself still succeeds in memory: ${JSON.stringify(paused)}`).toBe(true);
		expect(paused.message, "the failure must be reported to the user").toMatch(/could not be written to disk/);
		expect(paused.message, "the readable cause must be included").toMatch(/state\.sqlite|busy/i);
		expect(existsSync(pauseStateFile(fixture.paths)), "no file was written while the lock was held").toBe(false);
	} finally {
		releaseLock();
	}
	// With the lock free again the next entry check retries the write, so the pause stops being memory-only.
	expect((await a.runtime.pauseWork("retry the paused write")).message, "the retried write must not warn again").not.toMatch(
		/could not be written to disk/,
	);
	expect(existsSync(pauseStateFile(fixture.paths)), "the pause is on disk after the retry").toBe(true);
	a.release();
});

it("a pause that cannot be written (read-only team directory) is reported and retried once the directory is writable", async () => {
	const fixture = freshGitProject("pause-dir-readonly");
	buildTeam(fixture);
	const a = await busyTeam(fixture.dir, "sess-readonly-dir", "work paused while the team dir is read-only");
	const teamDir = dirname(pauseStateFile(fixture.paths));
	chmodSync(teamDir, 0o500);
	try {
		const paused = await a.runtime.pauseWork("pause with a read-only team dir");
		expect(paused.ok, `the in-memory pause still succeeds: ${JSON.stringify(paused)}`).toBe(true);
		expect(paused.message, "the write failure must be reported").toMatch(/could not be written to disk/);
		expect(paused.message, "the filesystem cause must be readable").not.toMatch(/unknown error/);
		expect(existsSync(pauseStateFile(fixture.paths)), "nothing was written into the read-only directory").toBe(false);
	} finally {
		chmodSync(teamDir, 0o700);
	}
	expect((await a.runtime.pauseWork("retry after restore")).message).not.toMatch(/could not be written to disk/);
	expect(existsSync(pauseStateFile(fixture.paths)), "the pause is on disk after the retry").toBe(true);
	a.release();
});

it("a resume whose pause file cannot be removed fails and keeps the team paused instead of claiming success", async () => {
	const fixture = freshGitProject("pause-resume-lock-held");
	buildTeam(fixture);
	const a = await busyTeam(fixture.dir, "sess-resume-locked", "work paused before the locked resume");
	expect((await a.runtime.pauseWork("pause before the locked resume")).ok).toBe(true);
	expect(existsSync(pauseStateFile(fixture.paths)), "precondition: the pause is on disk").toBe(true);

	const releaseLock = holdStateLock(fixture.paths.locks);
	try {
		const resumed = await a.runtime.resumeWork();
		expect(resumed.ok, `the resume must fail, not claim success: ${JSON.stringify(resumed)}`).toBe(false);
		expect(resumed.message, "the failure must be readable").toMatch(/Could not resume/);
		expect(a.runtime.isPaused, "the team stays paused when the file cannot be cleared").toBe(true);
		expect(existsSync(pauseStateFile(fixture.paths)), "the shared pause file is still there").toBe(true);
	} finally {
		releaseLock();
	}
	expect((await a.runtime.resumeWork()).ok, "the resume works once the lock is free").toBe(true);
	expect(existsSync(pauseStateFile(fixture.paths)), "the file is gone after the real resume").toBe(false);
	a.release();
});

it("single instance: pause refuses talk and resume restores it", async () => {
	const fixture = freshGitProject("pause-single");
	buildTeam(fixture);
	const a = await busyTeam(fixture.dir, "sess-pause-single", "work to pause in one instance");
	const paused = await a.runtime.pauseWork("single-instance pause");
	expect(paused.ok && a.runtime.isPaused, `pause works: ${JSON.stringify(paused)}`).toBe(true);
	const refused = await a.runtime.sendTalk("m_fix", "w1", "talk while paused");
	expect(refused.ok, `a paused team refuses talk: ${JSON.stringify(refused)}`).toBe(false);
	const resumed = await a.runtime.resumeWork();
	expect(resumed.ok && !a.runtime.isPaused, `resume works: ${JSON.stringify(resumed)}`).toBe(true);
	const after = await a.runtime.sendTalk("m_fix", "w1", "talk after resume");
	expect(after.ok, `talk works again after resume: ${JSON.stringify(after)}`).toBe(true);
	a.release();
});

it("failed pause write does not resurrect a pause after another foreground pauses and resumes", async () => {
	const fixture = freshGitProject("pause-retry-no-resurrect");
	buildTeam(fixture);
	const a = await busyTeam(fixture.dir, "sess-retry-a", "work in A");
	const b = new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-retry-b", deliverToBoss: () => {} });
	b.start();
	const teamDir = fixture.paths.root;
	chmodSync(teamDir, 0o500);
	try {
		const pausedA = await a.runtime.pauseWork("A pause fails to persist");
		expect(pausedA.ok).toBe(true);
		expect(pausedA.message).toMatch(/could not be written to disk/);
		expect(existsSync(pauseStateFile(fixture.paths))).toBe(false);
	} finally {
		chmodSync(teamDir, 0o700);
	}

	// Instance B pauses and then resumes while A's failed pause write is still pending retry.
	expect((await b.pauseWork("B pauses")).ok).toBe(true);
	expect(existsSync(pauseStateFile(fixture.paths))).toBe(true);
	expect((await b.resumeWork()).ok).toBe(true);
	expect(existsSync(pauseStateFile(fixture.paths))).toBe(false);

	// A's next reload must abandon its stale retry (seeing B's resume tombstone) and adopt unpaused truth,
	// rather than rewriting pause.json and re-pausing B.
	a.runtime.reload();
	expect(existsSync(pauseStateFile(fixture.paths)), "stale retry must not rewrite pause.json after B resumed").toBe(false);
	expect(a.runtime.isPaused, "A must adopt B's newer resumed state").toBe(false);
	b.reload();
	expect(b.isPaused, "B must remain unpaused").toBe(false);
	a.release();
});

it("a failed resume clear does not resurrect the pause after another foreground resumes", async () => {
	const fixture = freshGitProject("pause-failed-clear-resume");
	buildTeam(fixture);
	const a = await busyTeam(fixture.dir, "sess-failed-clear-a", "work paused before a failing clear");
	expect((await a.runtime.pauseWork("A pauses before the failing resume")).ok).toBe(true);
	expect(existsSync(pauseStateFile(fixture.paths)), "precondition: the pause is on disk").toBe(true);

	const b = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-failed-clear-b", deliverToBoss: () => {} }));
	stubPool(b);
	b.start();
	expect(b.isPaused, "precondition: B reads the shared pause").toBe(true);

	// A's resume clear fails while another process holds the state lock: A stays paused in memory with the failure awaiting retry.
	const releaseLock = holdStateLock(fixture.paths.locks);
	let failed: { ok: boolean; message: string } | undefined;
	try {
		failed = await a.runtime.resumeWork();
	} finally {
		releaseLock();
	}
	expect(failed?.ok, `the clear must fail while the lock is held: ${JSON.stringify(failed)}`).toBe(false);
	expect(a.runtime.isPaused, "A stays paused in memory after the failed clear").toBe(true);
	expect(existsSync(pauseStateFile(fixture.paths)), "the shared pause file is still there").toBe(true);

	// B resumes for real: pause.json is removed and a resume tombstone is stamped.
	expect((await b.resumeWork()).ok, `B's resume succeeds once the lock is free: ${JSON.stringify(b.isPaused)}`).toBe(true);
	expect(existsSync(pauseStateFile(fixture.paths)), "precondition: B removed the shared pause file").toBe(false);

	// A's next reload retries the failed clear as a compare-and-write: against B's tombstone the stale retry must be
	// abandoned (adopting the resumed truth) instead of rewriting pause.json and re-pausing the whole team.
	a.runtime.reload();
	expect(existsSync(pauseStateFile(fixture.paths)), "the failed clear must not resurrect the pause after B's resume").toBe(false);
	expect(a.runtime.isPaused, "A adopts B's newer resumed state").toBe(false);
	b.reload();
	expect(b.isPaused, "B must remain unpaused").toBe(false);
	b.stop();
	a.release();
});

it("a third foreground resuming a cross-foreground pause does not count other sessions' tasks as retry failures and leaves them recoverable", async () => {
	const fixture = freshGitProject("pause-foreign-session-resume");
	buildTeam(fixture);
	const a = await busyTeam(fixture.dir, "sess-foreign-a", "turn running under foreground a");
	const b = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-foreign-b", deliverToBoss: () => {} }));
	stubPool(b);
	let releaseB = () => {};
	const holdB = new Promise<void>((resolve) => {
		releaseB = resolve;
	});
	let startedB = false;
	b.pool.abort = async () => {
		releaseB();
	};
	b.pool.runTask = async (_target, _prompt, _timeoutMs, signal) => {
		startedB = true;
		if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
		const onAbort = () => releaseB();
		signal?.addEventListener("abort", onAbort, { once: true });
		await holdB;
		signal?.removeEventListener("abort", onAbort);
		if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
		return { status: "done", text: "turn running under foreground b" };
	};
	b.start();
	await b.createTask("w2", "turn running under foreground b");
	for (let i = 0; i < 2_000 && !startedB; i += 1) await new Promise((r) => setImmediate(r));

	expect((await a.runtime.pauseWork("a pauses its own work")).ok).toBe(true);
	expect((await b.pauseWork("b pauses its own work")).ok, "the second pause succeeds").toBe(true);

	// A third foreground owns no work of its own but reads the merged pause and is asked to resume.
	const c = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-foreign-c", deliverToBoss: () => {} }));
	stubPool(c);
	c.start();
	expect(c.isPaused, "precondition: the third foreground sees the shared pause").toBe(true);
	const resumed = await c.resumeWork();
	expect(resumed.ok, `the team-wide resume succeeds: ${JSON.stringify(resumed)}`).toBe(true);
	expect(resumed.resumedTasks, "another session's tasks must not be taken over").toBe(0);
	expect(resumed.message, "other sessions' tasks must not be reported as awaiting retry").not.toMatch(/awaiting retry/);
	expect(resumed.message, "the misleading retry instruction must be gone").not.toMatch(/run resume again/);
	expect(resumed.message, "the report must name the true owner of the remaining tasks").toMatch(/another foreground session/);
	expect(c.hasPausedTasks(), "the third foreground has nothing left to retry").toBe(false);
	expect(existsSync(pauseStateFile(fixture.paths)), "the team-wide pause switch is still cleared for everyone").toBe(false);

	// The owning foregrounds keep their tasks recoverable and can resume them themselves.
	a.runtime.reload();
	expect(a.runtime.isPaused, "the resume cleared the team-wide switch in a").toBe(false);
	expect(a.runtime.hasPausedTasks(), "a still sees its own paused task awaiting resume").toBe(true);
	const resumedA = await a.runtime.resumeWork();
	expect(resumedA.ok && resumedA.resumedTasks === 1, `a resumes its own task: ${JSON.stringify(resumedA)}`).toBe(true);
	// b's resume must recover its own task from the ledger even though its in-memory pause snapshot is stale.
	const resumedB = await b.resumeWork();
	expect(resumedB.ok && resumedB.resumedTasks === 1, `b resumes its own task: ${JSON.stringify(resumedB)}`).toBe(true);
	a.release();
	releaseB();
});

it("a foreign-only shared pause snapshot still recovers this session's crashed on-disk task in one resume", async () => {
	const fixture = freshGitProject("pause-foreign-only-disk-own");
	buildTeam(fixture);

	// This session crashed while its task was in flight: only the ledger row survives, no runtime pending owns it.
	appendLedger(fixture.paths, [
		{
			taskId: "t-own-crashed",
			target: "w2",
			assigner: "boss",
			state: "active",
			text: "work this session crashed on",
			run: runSnapshot({ sessionId: "[REDACTED]" }),
		},
	]);

	// Another foreground pauses its own running work: the shared pause snapshot lists only its foreign task.
	const foreign = await busyTeam(fixture.dir, "sess-foreign-only", "work the other foreground pauses");
	const foreignPaused = await foreign.runtime.pauseWork("foreign-only shared pause");
	expect(foreignPaused.ok, `precondition: the foreign foreground pauses: ${JSON.stringify(foreignPaused)}`).toBe(true);
	const snapshot = JSON.parse(readFileSync(pauseStateFile(fixture.paths), "utf8")) as { tasks?: Array<{ taskId?: string }> };
	expect(snapshot.tasks?.map((t) => t.taskId), "precondition: the shared snapshot lists only the foreign task").toEqual([foreign.taskId]);

	// This session's fresh runtime resumes the team-wide pause: it must recover its own crashed disk task at once, leave the
	// foreign task untouched, and not claim anything is still awaiting retry.
	const own = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "[REDACTED]", deliverToBoss: () => {} }));
	stubPool(own);
	const turns = holdResumedTurns(own);
	own.start();
	expect(own.isPaused, "precondition: the shared pause is visible to this session").toBe(true);
	expect(own.hasPausedTasks(), "precondition: the crashed disk task awaits resume").toBe(true);

	const resumed = await own.resumeWork();
	expect(resumed.ok, `the resume succeeds: ${JSON.stringify(resumed)}`).toBe(true);
	expect(resumed.resumedTasks, `one resume recovers this session's crashed disk task: ${JSON.stringify(resumed)}`).toBe(1);
	expect(resumed.message, "the recovered task must not be reported as awaiting retry").not.toMatch(/awaiting retry/);
	expect(resumed.message, "the retry instruction must be gone").not.toMatch(/run resume again/);
	expect(resumed.message, "the report must still name the foreign task's true owner").toMatch(/another foreground session/);
	for (let i = 0; i < 300 && !turns.started(); i += 1) await new Promise((r) => setTimeout(r, 10));
	expect(turns.started(), "the crashed task's turn really restarts").toBe(true);
	expect(own.pending.has("t-own-crashed"), "the crashed task is in flight in this runtime").toBe(true);
	expect(own.pending.has(foreign.taskId), "the foreign task must not be taken over").toBe(false);
	expect(own.hasPausedTasks(), "nothing of this session is left awaiting another resume").toBe(false);
	expect(existsSync(pauseStateFile(fixture.paths)), "the team-wide pause switch is cleared for everyone").toBe(false);

	// The foreign foreground still recovers its own task itself.
	const foreignResumed = await foreign.runtime.resumeWork();
	expect(foreignResumed.ok && foreignResumed.resumedTasks === 1, `the foreign foreground resumes its own task: ${JSON.stringify(foreignResumed)}`).toBe(true);
	turns.release();
	foreign.release();
});

it("one resume recovers this session's snapshot task and crashed disk task while leaving a foreign task untouched", async () => {
	const fixture = freshGitProject("pause-own-foreign-disk-mix");
	buildTeam(fixture);

	// Both foregrounds run a task; this session pauses its own first, then the foreign foreground pauses its own:
	// the shared snapshot lists one own + one foreign task.
	const ownBefore = await busyTeam(fixture.dir, "[REDACTED]", "own paused work");
	const foreign = await busyTeam(fixture.dir, "sess-mix-foreign", "foreign paused work", "w2");
	expect((await ownBefore.runtime.pauseWork("own pause")).ok, "precondition: this session pauses its own task").toBe(true);
	expect((await foreign.runtime.pauseWork("foreign pause")).ok, "precondition: the foreign foreground pauses its own task").toBe(true);
	const snapshot = JSON.parse(readFileSync(pauseStateFile(fixture.paths), "utf8")) as { tasks?: Array<{ taskId?: string }> };
	expect(
		snapshot.tasks?.map((t) => t.taskId).sort(),
		"precondition: the snapshot holds one own and one foreign task",
	).toEqual([ownBefore.taskId, foreign.taskId].sort());

	// The crashed task lives only in the ledger (not in the shared snapshot).
	appendLedger(fixture.paths, [
		{
			taskId: "t-mix-crashed",
			target: "w2",
			assigner: "boss",
			state: "active",
			text: "crashed disk work",
			run: runSnapshot({ sessionId: "[REDACTED]" }),
		},
	]);
	// Simulate this session's previous process having exited: release its task-session lock before the fresh runtime takes over.
	ownBefore.runtime.stop();

	const own = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "[REDACTED]", deliverToBoss: () => {} }));
	stubPool(own);
	const turns = holdResumedTurns(own);
	const passedIds: Array<readonly string[] | undefined> = [];
	const rawOwn = own as unknown as { resumeTasksCore: (interrupted?: readonly ReloadTask[]) => number };
	const originalResume = rawOwn.resumeTasksCore.bind(rawOwn);
	rawOwn.resumeTasksCore = (interrupted) => {
		passedIds.push(interrupted ? interrupted.map((task) => task.taskId) : undefined);
		return originalResume(interrupted);
	};
	own.start();
	expect(own.isPaused, "precondition: the shared pause is visible to this session").toBe(true);
	expect(own.hasPausedTasks(), "precondition: own snapshot task and crashed disk task await resume").toBe(true);

	const resumed = await own.resumeWork();
	expect(resumed.ok, `the resume succeeds: ${JSON.stringify(resumed)}`).toBe(true);
	expect(resumed.resumedTasks, `one resume recovers both of this session's tasks: ${JSON.stringify(resumed)}`).toBe(2);
	expect(resumed.message, "nothing may be reported as awaiting retry").not.toMatch(/awaiting retry/);
	expect(resumed.message, "the retry instruction must be gone").not.toMatch(/run resume again/);
	expect(resumed.message, "the report must still name the foreign task's true owner").toMatch(/another foreground session/);
	expect(
		passedIds[0],
		"the recovery call must keep the foreign id for orphaned-claim cleanup while adding the crashed disk task",
	).toEqual(expect.arrayContaining([ownBefore.taskId, foreign.taskId, "t-mix-crashed"]));
	for (let i = 0; i < 300 && own.pending.size < 2; i += 1) await new Promise((r) => setTimeout(r, 10));
	expect(own.pending.has(ownBefore.taskId), "the own snapshot task is in flight").toBe(true);
	expect(own.pending.has("t-mix-crashed"), "the crashed disk task is in flight").toBe(true);
	expect(own.pending.has(foreign.taskId), "the foreign task must not be taken over").toBe(false);
	expect(own.pending.size, "no task is duplicated").toBe(2);
	expect(own.hasPausedTasks(), "nothing of this session is left awaiting another resume").toBe(false);

	const foreignResumed = await foreign.runtime.resumeWork();
	expect(foreignResumed.ok && foreignResumed.resumedTasks === 1, `the foreign foreground resumes its own task: ${JSON.stringify(foreignResumed)}`).toBe(true);
	turns.release();
	foreign.release();
});

type TrackerProbe = {
	tracker: {
		begin(name: string, taskId?: string): unknown;
		get(name: string): { state?: string } | undefined;
	};
};

function trackerOf(runtime: RuntimeInternals): TrackerProbe["tracker"] {
	return (runtime as unknown as TrackerProbe).tracker;
}

for (const order of ["other-started-first", "owner-started-first"] as const) {
	it(`resume wakes a talk-only member whose talk belongs to another foreground (${order})`, async () => {
		const fixture = freshGitProject(`pause-talk-only-${order}`);
		buildTeam(fixture);

		const owner = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-talk-owner", deliverToBoss: () => {} }));
		stubPool(owner);
		owner.pool.abort = async () => {};
		const other = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-talk-other", deliverToBoss: () => {} }));
		stubPool(other);
		const inserted: string[] = [];
		other.pool.insert = async (name) => {
			inserted.push(name);
			return "";
		};
		if (order === "other-started-first") {
			other.start();
			owner.start();
		} else {
			owner.start();
			other.start();
		}

		// The owner starts a talk-only run (no ledger task) and pauses it while the other foreground never sees the running status.
		trackerOf(owner).begin("w1");
		expect(trackerOf(other).get("w1")?.state, "precondition: the other foreground caches an older idle row").toBe("idle");
		const paused = await owner.pauseWork("talk-only pause");
		expect(paused.ok && owner.isPaused, `precondition: the talk-only pause is saved: ${JSON.stringify(paused)}`).toBe(true);
		expect(existsSync(pauseStateFile(fixture.paths)), "precondition: the pause is shared through the file").toBe(true);

		const resumed = await other.resumeWork();
		expect(resumed.ok, `resume succeeds: ${JSON.stringify(resumed)}`).toBe(true);
		expect(resumed.resumedMembers, `the talk-only member is woken, not skipped as cached idle: ${JSON.stringify(resumed)}`).toContain("w1");
		expect(inserted, "exactly one wake-up is delivered to the paused talk-only member").toEqual(["w1"]);
		expect(existsSync(pauseStateFile(fixture.paths)), "the shared pause file is cleared after the wake").toBe(false);
	});
}

for (const phase of ["after-sync", "after-reconcile"] as const) {
	it(`a concurrent re-pause during resume ${phase} keeps the unwoken member in the new snapshot without waking it`, async () => {
		const fixture = freshGitProject(`pause-concurrent-repause-${phase}`);
		buildTeam(fixture);

		const owner = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-talk-owner", deliverToBoss: () => {} }));
		stubPool(owner);
		owner.pool.abort = async () => {};
		owner.start();
		trackerOf(owner).begin("w1");
		expect((await owner.pauseWork("initial talk-only pause")).ok, "precondition: the owner pauses the talk-only member").toBe(true);

		const other = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-talk-other", deliverToBoss: () => {} }));
		stubPool(other);
		const inserted: string[] = [];
		other.pool.insert = async (name) => {
			inserted.push(name);
			return "";
		};
		other.start();
		expect(other.isPaused, "precondition: the resuming foreground sees the shared pause").toBe(true);

		// Another foreground pauses the team (with its own retry bookkeeping) while this resume is between its awaits.
		const rePause = {
			version: 1,
			paused: true,
			reason: "concurrent repause",
			talkMembers: [{ name: "w2", by: "sess-repauser", retryAt: 1700000000000, retryCount: 2 }],
			retryMembers: ["w2"],
			retryOwners: { w2: "sess-repauser" },
			updatedAt: 1700000000000,
		};
		let injected = false;
		const injectRePause = () => {
			if (injected) return;
			injected = true;
			writeFileSync(pauseStateFile(fixture.paths), JSON.stringify(rePause));
		};
		const hooks = other as unknown as {
			syncMemberContext(name: string, reanchor?: boolean): Promise<void>;
			reconcileHomeBinding(name: string): Promise<string | undefined>;
		};
		if (phase === "after-sync") {
			const originalSync = hooks.syncMemberContext.bind(other);
			hooks.syncMemberContext = async (name, reanchor) => {
				await originalSync(name, reanchor);
				if (name === "w1") injectRePause();
			};
		} else {
			const originalReconcile = hooks.reconcileHomeBinding.bind(other);
			hooks.reconcileHomeBinding = async (name) => {
				const result = await originalReconcile(name);
				if (name === "w1") injectRePause();
				return result;
			};
		}

		const resumed = await other.resumeWork();
		expect(resumed.ok, `resume returns the partial result: ${JSON.stringify(resumed)}`).toBe(true);
		expect(resumed.resumedMembers, "the unwoken member must not be reported as woken").not.toContain("w1");
		expect(inserted, "the wake must be skipped after the concurrent re-pause").toEqual([]);
		expect(other.isPaused, "the resuming foreground keeps the re-paused team paused").toBe(true);
		expect(resumed.message, "the partial resume explains the concurrent re-pause").toMatch(/paused the team again/);

		const shared = JSON.parse(readFileSync(pauseStateFile(fixture.paths), "utf8")) as {
			paused?: boolean;
			talkMembers?: Array<string | { name?: string; by?: string; retryAt?: number; retryCount?: number }>;
			retryMembers?: string[];
			retryOwners?: Record<string, string>;
			updatedAt?: number;
		};
		expect(shared.paused, "the concurrent pause stays in effect").toBe(true);
		expect(shared.updatedAt, "merging unwoken entries advances updatedAt").toBeGreaterThan(1700000000000);
		expect(shared.retryMembers, "another foreground's retry fields are preserved verbatim").toEqual(["w2"]);
		expect(shared.retryOwners, "another foreground's retry owners are preserved verbatim").toEqual({ w2: "sess-repauser" });
		const entries = (shared.talkMembers ?? []).map((entry) => (typeof entry === "string" ? { name: entry } : entry));
		const byName = new Map(entries.map((entry) => [entry.name, entry]));
		expect(byName.get("w2"), "the other foreground's talk entry keeps its owner and retry bookkeeping").toMatchObject({
			name: "w2",
			by: "sess-repauser",
			retryAt: 1700000000000,
			retryCount: 2,
		});
		expect(byName.get("w1"), "the unwoken member is folded into the new busy snapshot with its original owner identity").toMatchObject({
			name: "w1",
			by: "sess-talk-owner",
		});
		expect(entries.filter((entry) => entry.name === "w1").length, "the unwoken member is added exactly once").toBe(1);
		expect(entries.filter((entry) => entry.name === "w2").length, "the other foreground's member is not duplicated").toBe(1);
	});
}

it("a restarted foreground does not relaunch a running { run } gate while the team is paused, and resume relaunches it", async () => {
	const gate = await startGateWorkflow("pause-gate-reload", "gate-reload-owner");
	const paused = await gate.runtime.pauseWork("paused gate reload probe", { pauseBoss: true });
	expect(paused.ok && gate.runtime.isPaused, `precondition: the owning foreground pauses: ${JSON.stringify(paused)}`).toBe(true);
	expect(existsSync(pauseStateFile(gate.fixture.paths)), "precondition: the pause is shared through the file").toBe(true);

	const restarted = runtimeInternals(
		new OrdonRuntime({ cwd: gate.fixture.dir, sessionId: "gate-reload-owner", deliverToBoss: () => {} }),
	);
	stubPool(restarted);
	restarted.start();
	expect(restarted.isPaused, "the restarted foreground loads the shared pause").toBe(true);
	await new Promise((resolve) => setTimeout(resolve, 400));
	expect(gate.gateRuns(), "the gate command must not be relaunched while paused").toBe(1);
	expect(gate.wf()?.status, "the workflow must not advance while paused").toBe("running");
	expect(gate.wf()?.nodes.gate?.state, "the running gate node stays running").toBe("running");
	expect(gate.wf()?.nodes.downstream?.state, "the downstream node must not be marked blocked while paused").toBe("waiting");

	writeFileSync(gate.releaseFile, "release", "utf8");
	const resumed = await restarted.resumeWork();
	expect(resumed.ok, `resume succeeds: ${JSON.stringify(resumed)}`).toBe(true);
	await waitForCondition(
		() =>
			gate.gateRuns() === 2 &&
			readWorkflowHistory(gate.fixture.paths).some((record) => record.id === gate.wfId && record.status === "completed"),
		10_000,
		"gate relaunched and workflow completed after resume",
	);
});

it("a second foreground starting while paused does not relaunch the gate; the owning foreground resume relaunches it", async () => {
	const gate = await startGateWorkflow("pause-gate-second-foreground", "gate-second-owner");
	const paused = await gate.runtime.pauseWork("paused gate second foreground probe", { pauseBoss: true });
	expect(paused.ok && gate.runtime.isPaused, `precondition: the owning foreground pauses: ${JSON.stringify(paused)}`).toBe(true);

	const second = runtimeInternals(
		new OrdonRuntime({ cwd: gate.fixture.dir, sessionId: "gate-second-foreign", deliverToBoss: () => {} }),
	);
	stubPool(second);
	second.start();
	expect(second.isPaused, "the second foreground sees the shared pause on startup").toBe(true);
	await new Promise((resolve) => setTimeout(resolve, 400));
	expect(gate.gateRuns(), "the second foreground must not relaunch the gate while paused").toBe(1);
	expect(gate.wf()?.status, "the workflow must not advance while paused").toBe("running");
	expect(gate.wf()?.nodes.gate?.state, "the running gate node stays running").toBe("running");
	expect(gate.wf()?.nodes.downstream?.state, "the downstream node must not be marked blocked while paused").toBe("waiting");

	writeFileSync(gate.releaseFile, "release", "utf8");
	const resumed = await gate.runtime.resumeWork();
	expect(resumed.ok, `resume succeeds: ${JSON.stringify(resumed)}`).toBe(true);
	await waitForCondition(
		() =>
			gate.gateRuns() === 2 &&
			readWorkflowHistory(gate.fixture.paths).some((record) => record.id === gate.wfId && record.status === "completed"),
		10_000,
		"gate relaunched and workflow completed after owner resume",
	);
});

it("a concurrent re-pause during the last member's pool.insert returns the partial result instead of running resume wrap-up while paused", async () => {
	const fixture = freshGitProject("pause-concurrent-repause-last-insert");
	buildTeam(fixture);

	const owner = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-last-insert-owner", deliverToBoss: () => {} }));
	stubPool(owner);
	owner.pool.abort = async () => {};
	owner.start();
	trackerOf(owner).begin("w1");
	expect((await owner.pauseWork("initial talk-only pause")).ok, "precondition: the owner pauses the talk-only member").toBe(true);

	const other = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-last-insert-other", deliverToBoss: () => {} }));
	stubPool(other);
	const inserted: string[] = [];
	other.pool.insert = async (name) => {
		inserted.push(name);
		// Another foreground pauses the team while the last wake-up's insert is in flight.
		writeFileSync(
			pauseStateFile(fixture.paths),
			JSON.stringify({
				version: 1,
				paused: true,
				reason: "concurrent repause during insert",
				talkMembers: [{ name: "w2", by: "sess-repauser" }],
				updatedAt: 1700000000000,
			}),
		);
		return "";
	};
	other.start();
	expect(other.isPaused, "precondition: the resuming foreground sees the shared pause").toBe(true);

	const pauseController = (other as unknown as { pause: { clearIdleInterruptedMembers(skip?: ReadonlySet<string>): number } }).pause;
	let wrapUpCalls = 0;
	const originalWrapUp = pauseController.clearIdleInterruptedMembers.bind(pauseController);
	pauseController.clearIdleInterruptedMembers = (skip) => {
		wrapUpCalls += 1;
		return originalWrapUp(skip);
	};

	const resumed = await other.resumeWork();
	expect(resumed.ok, `resume returns the partial result: ${JSON.stringify(resumed)}`).toBe(true);
	expect(inserted, "the already started wake-up still completes").toEqual(["w1"]);
	expect(resumed.resumedMembers, "the woken member is reported as resumed").toEqual(["w1"]);
	expect(resumed.message, "the partial resume explains the concurrent re-pause").toMatch(/paused the team again/);
	expect(resumed.message, "no unwoken member remains in this scenario").toMatch(/kept 0 unwoken member/);
	expect(wrapUpCalls, "resume wrap-up must not run while the team is paused again").toBe(0);
	expect(other.isPaused, "the resuming foreground keeps the re-paused team paused").toBe(true);
	const shared = JSON.parse(readFileSync(pauseStateFile(fixture.paths), "utf8")) as { paused?: boolean; talkMembers?: Array<string | { name?: string }> };
	expect(shared.paused, "the concurrent pause stays in effect").toBe(true);
	const names = (shared.talkMembers ?? []).map((entry) => (typeof entry === "string" ? entry : entry.name));
	expect(names, "the other foreground's snapshot is preserved").toContain("w2");
});

it("a concurrent re-pause with only skipped remaining iterations returns the partial result and folds unwoken members into the snapshot", async () => {
	const fixture = freshGitProject("pause-concurrent-repause-skipped-rest");
	buildTeam(fixture);

	const owner = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-skipped-rest-owner", deliverToBoss: () => {} }));
	stubPool(owner);
	owner.pool.abort = async () => {};
	owner.start();
	trackerOf(owner).begin("w1");
	expect((await owner.pauseWork("initial talk-only pause")).ok, "precondition: the owner pauses the talk-only member").toBe(true);

	// Add a second paused member whose local status stays idle/missing, so its wake-up iteration takes an early continue.
	const initial = JSON.parse(readFileSync(pauseStateFile(fixture.paths), "utf8")) as Record<string, unknown>;
	initial.talkMembers = [...(Array.isArray(initial.talkMembers) ? initial.talkMembers : []), "w2"];
	writeFileSync(pauseStateFile(fixture.paths), JSON.stringify(initial));

	const other = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-skipped-rest-other", deliverToBoss: () => {} }));
	stubPool(other);
	const inserted: string[] = [];
	other.pool.insert = async (name) => {
		inserted.push(name);
		// The re-pause replaces the snapshot; the remaining member must be folded into it after the loop.
		writeFileSync(
			pauseStateFile(fixture.paths),
			JSON.stringify({
				version: 1,
				paused: true,
				reason: "concurrent repause with skipped remainder",
				talkMembers: [{ name: "m_fix", by: "sess-repauser" }],
				updatedAt: 1700000000000,
			}),
		);
		return "";
	};
	other.start();
	expect(other.isPaused, "precondition: the resuming foreground sees the shared pause").toBe(true);

	const pauseController = (other as unknown as { pause: { clearIdleInterruptedMembers(skip?: ReadonlySet<string>): number } }).pause;
	let wrapUpCalls = 0;
	const originalWrapUp = pauseController.clearIdleInterruptedMembers.bind(pauseController);
	pauseController.clearIdleInterruptedMembers = (skip) => {
		wrapUpCalls += 1;
		return originalWrapUp(skip);
	};

	const resumed = await other.resumeWork();
	expect(resumed.ok, `resume returns the partial result: ${JSON.stringify(resumed)}`).toBe(true);
	expect(inserted, "only the member with persisted running status is woken").toEqual(["w1"]);
	expect(resumed.resumedMembers, "the woken member is reported as resumed").toEqual(["w1"]);
	expect(resumed.message, "the partial resume explains the concurrent re-pause").toMatch(/paused the team again/);
	expect(resumed.message, "the skipped member is kept in the new snapshot").toMatch(/kept 1 unwoken member/);
	expect(wrapUpCalls, "resume wrap-up must not run while the team is paused again").toBe(0);
	expect(other.isPaused, "the resuming foreground keeps the re-paused team paused").toBe(true);

	const shared = JSON.parse(readFileSync(pauseStateFile(fixture.paths), "utf8")) as {
		paused?: boolean;
		talkMembers?: Array<string | { name?: string; by?: string }>;
		updatedAt?: number;
	};
	expect(shared.paused, "the concurrent pause stays in effect").toBe(true);
	expect(shared.updatedAt, "merging skipped members advances updatedAt").toBeGreaterThan(1700000000000);
	const entries = (shared.talkMembers ?? []).map((entry) => (typeof entry === "string" ? { name: entry } : entry));
	expect(entries.find((entry) => entry.name === "m_fix"), "the other foreground's snapshot entry is preserved").toMatchObject({
		name: "m_fix",
		by: "sess-repauser",
	});
	expect(entries.find((entry) => entry.name === "w2"), "the skipped member is folded into the snapshot").toMatchObject({ name: "w2" });
	expect(entries.filter((entry) => entry.name === "w2").length, "the skipped member is added exactly once").toBe(1);
});

it("a re-pause merge that finds pause.json vanished leaves disk truth to reload instead of pinning the stat key to missing", async () => {
	const fixture = freshGitProject("pause-merge-vanished");
	buildTeam(fixture);

	const owner = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-merge-vanished-owner", deliverToBoss: () => {} }));
	stubPool(owner);
	owner.pool.abort = async () => {};
	owner.start();
	trackerOf(owner).begin("w1");
	expect((await owner.pauseWork("initial talk-only pause")).ok, "precondition: the owner pauses the talk-only member").toBe(true);

	const other = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-merge-vanished-other", deliverToBoss: () => {} }));
	stubPool(other);
	other.start();
	expect(other.isPaused, "precondition: the other foreground loads the shared pause").toBe(true);

	// Another foreground resumes in the window between this foreground's reload and its re-pause merge.
	rmSync(pauseStateFile(fixture.paths), { force: true });
	const merge = (other as unknown as { pause: { mergeUnwokenTalkMembers(unwoken: readonly { name: string; by?: string }[]): void } }).pause;
	merge.mergeUnwokenTalkMembers([{ name: "w1" }]);
	expect(existsSync(pauseStateFile(fixture.paths)), "a vanished pause file is not resurrected").toBe(false);

	other.reload();
	expect(other.isPaused, "disk truth (resumed) wins instead of a stat key pinned to missing").toBe(false);
});

it("an agent node activated during pause is deferred cleanly and dispatched on resume instead of being ghost-blocked", async () => {
	const fixture = freshGitProject("pause-defer-downstream-agent");
	buildTeam(fixture);

	const runtime = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-defer-agent", deliverToBoss: () => {} }));
	stubPool(runtime);
	const dispatched: string[] = [];
	let releaseFirst = () => {};
	const holdFirst = new Promise<void>((resolve) => {
		releaseFirst = resolve;
	});
	let releaseSecond = () => {};
	const holdSecond = new Promise<void>((resolve) => {
		releaseSecond = resolve;
	});
	runtime.pool.runTask = async (target, _prompt, _timeoutMs, signal) => {
		dispatched.push(target);
		if (target === "w1") {
			const onAbort = () => releaseFirst();
			signal?.addEventListener("abort", onAbort, { once: true });
			await holdFirst;
			signal?.removeEventListener("abort", onAbort);
			if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
		} else if (target === "w2") {
			const onAbort = () => releaseSecond();
			signal?.addEventListener("abort", onAbort, { once: true });
			await holdSecond;
			signal?.removeEventListener("abort", onAbort);
			if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
		}
		return { status: "done", text: `${target} ok` };
	};
	runtime.start();

	const created = await runtime.createWf("boss", {
		name: "pause-downstream-agent",
		overrideManager: true,
		nodes: {
			step1: { target: "w1", goal: "First step", readOnly: true },
			step2: { target: "w2", goal: "Second step", readOnly: true },
		},
		edges: ["step1 -> step2"],
	});
	expect(created.ok, created.message).toBe(true);
	const wfId = created.wfId!;
	await waitForCondition(() => dispatched.includes("w1"), 5_000, "w1 started");
	const step1TaskId = readWorkflowLedger(fixture.paths).workflows[wfId]?.nodes.step1?.taskId;
	expect(step1TaskId, "step1 must have a bound taskId").toBeTruthy();

	// Pause the team, then simulate step1's in-flight delivery landing while the pause flag is already up.
	const paused = await runtime.pauseWork("pause before step1 settles", { pauseBoss: true });
	expect(paused.ok && runtime.isPaused, `precondition: paused (${JSON.stringify(paused)})`).toBe(true);

	const deliverRes = await runtime.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "req-step1-paused-deliver",
		generation: 1,
		taskId: step1TaskId!,
		fields: { summary: "step1 delivered during pause", verdict: "pass" },
		body: "### Summary\nstep1 delivered during pause",
		expectedVersion: 1,
	});
	expect(deliverRes.ok, deliverRes.text).toBe(true);

	await waitForCondition(
		() => Boolean(readWorkflowLedger(fixture.paths).workflows[wfId]?.nodes.step2?.pausedDispatch),
		5_000,
		"step2 marked pausedDispatch while paused",
	);
	const pausedWf = readWorkflowLedger(fixture.paths).workflows[wfId];
	expect(pausedWf?.status).toBe("running");
	expect(pausedWf?.nodes.step1?.state).toBe("passed");
	expect(pausedWf?.nodes.step2?.state).toBe("running");
	expect(pausedWf?.nodes.step2?.taskId, "step2 must not bind or dispatch a task while paused").toBeUndefined();
	expect(dispatched, "w2 must not run while paused").toEqual(["w1"]);

	// Resume must dispatch step2 cleanly instead of marking it blocked via ghost reconciliation.
	const resumed = await runtime.resumeWork();
	expect(resumed.ok, `resume succeeds: ${JSON.stringify(resumed)}`).toBe(true);
	await waitForCondition(
		() =>
			dispatched.includes("w2") &&
			Boolean(readWorkflowLedger(fixture.paths).workflows[wfId]?.nodes.step2?.taskId),
		10_000,
		"step2 dispatched and bound after resume",
	);
	const resumedWf = readWorkflowLedger(fixture.paths).workflows[wfId];
	expect(
		resumedWf?.nodes.step2?.state,
		`step2 must run rather than be blocked (blockReason=${resumedWf?.nodes.step2?.blockReason ?? "none"})`,
	).toBe("running");
	expect(resumedWf?.nodes.step2?.pausedDispatch, "pausedDispatch clears once dispatched").toBeUndefined();
	const step2TaskId = resumedWf!.nodes.step2!.taskId!;
	const step2Deliver = await runtime.handleMemberRpc("w2", {
		kind: "deliver",
		requestId: "req-step2-resumed-deliver",
		generation: 1,
		taskId: step2TaskId,
		fields: { summary: "step2 delivered after resume", verdict: "pass" },
		body: "### Summary\nstep2 delivered after resume",
		expectedVersion: 1,
	});
	expect(step2Deliver.ok, step2Deliver.text).toBe(true);
	releaseSecond();
	await waitForCondition(
		() => readWorkflowHistory(fixture.paths).some((record) => record.id === wfId && record.status === "completed"),
		10_000,
		"workflow completed after resumed step2 delivered",
	);
	expect(readWorkflowLedger(fixture.paths).workflows[wfId], "completed workflow archived out of live ledger").toBeUndefined();
});

it("a final step completing during pause still runs quiescence settlement instead of stranding the workflow in running", async () => {
	const fixture = freshGitProject("pause-quiescence-settle");
	buildTeam(fixture);

	const runtime = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "sess-pause-settle", deliverToBoss: () => {} }));
	stubPool(runtime);
	let releaseStep = () => {};
	const holdStep = new Promise<void>((resolve) => {
		releaseStep = resolve;
	});
	let started = false;
	runtime.pool.runTask = async (_target, _prompt, _timeoutMs, signal) => {
		started = true;
		const onAbort = () => releaseStep();
		signal?.addEventListener("abort", onAbort, { once: true });
		await holdStep;
		signal?.removeEventListener("abort", onAbort);
		if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
		return { status: "done", text: "done" };
	};
	runtime.start();

	const created = await runtime.createWf("boss", {
		name: "pause-single-step",
		overrideManager: true,
		nodes: {
			only: { target: "w1", goal: "Single read-only step", readOnly: true },
		},
	});
	expect(created.ok, created.message).toBe(true);
	const wfId = created.wfId!;
	await waitForCondition(() => started, 5_000, "only step started");
	const onlyTaskId = readWorkflowLedger(fixture.paths).workflows[wfId]?.nodes.only?.taskId;
	expect(onlyTaskId).toBeTruthy();

	const paused = await runtime.pauseWork("pause before final delivery", { pauseBoss: true });
	expect(paused.ok && runtime.isPaused).toBe(true);

	const deliverRes = await runtime.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "req-only-paused-deliver",
		generation: 1,
		taskId: onlyTaskId!,
		fields: { summary: "single step done during pause" },
		body: "### Summary\nsingle step done during pause",
		expectedVersion: 1,
	});
	expect(deliverRes.ok, deliverRes.text).toBe(true);

	await waitForCondition(
		() => readWorkflowHistory(fixture.paths).some((record) => record.id === wfId && record.status === "completed"),
		5_000,
		"workflow settled and archived even while paused",
	);
	expect(readWorkflowLedger(fixture.paths).workflows[wfId], "settled workflow must not stay stranded in running").toBeUndefined();
});

it("concurrent dispatch of the same paused-deferred running node does not overwrite the first pre-bound taskId", async () => {
	const fixture = freshGitProject("pause-prebound-race");
	buildTeam(fixture);
	const runtime = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "[REDACTED]", deliverToBoss: () => {} }));
	stubPool(runtime);
	runtime.start();
	const host = (runtime as unknown as { host: RuntimeHost }).host;
	const hooks = (runtime as unknown as { workflowEngineHooks(): WorkflowEngineHooks }).workflowEngineHooks();
	const wfId = "wf-prebound-race";
	const now = Date.now();
	mutateWorkflowLedger(fixture.paths, (ledger, markDirty) => {
		ledger.workflows[wfId] = {
			version: 3,
			id: wfId,
			owner: "boss",
			ownerDepartment: "",
			status: "running",
			round: 1,
			reworkCount: 0,
			contributors: [],
			entryNodes: ["step"],
			outputNodes: ["step"],
			nodeOrder: ["step"],
			nodes: {
				step: {
					id: "step",
					kind: "agent",
					pipe: "summary",
					target: "w1",
					assignedMember: "w1",
					goal: "Race",
					readOnly: true,
					state: "running",
					activations: 1,
					updatedAt: now,
				},
			},
			edges: [],
			edgeStates: {},
			edgeSeq: 0,
			activitySeq: 1,
			createdAt: now,
			roundStartedAt: now,
			updatedAt: now,
		};
		markDirty();
	});
	let dispatchCalls = 0;
	let releaseFirst!: () => void;
	const firstGate = new Promise<void>((resolve) => {
		releaseFirst = resolve;
	});
	let firstEntered!: () => void;
	const entered = new Promise<void>((resolve) => {
		firstEntered = resolve;
	});
	const spyHooks: WorkflowEngineHooks = {
		...hooks,
		dispatchWorkflowTask: async (input) => {
			dispatchCalls += 1;
			if (dispatchCalls === 1) {
				firstEntered();
				await firstGate;
			}
			return {
				taskId: input.taskId ?? "t-unexpected",
				target: input.target,
			} as unknown as Awaited<ReturnType<WorkflowEngineHooks["dispatchWorkflowTask"]>>;
		},
	};
	const fx1 = newEffects();
	fx1.dispatch.push({ nodeId: "step" });
	const fx2 = newEffects();
	fx2.dispatch.push({ nodeId: "step" });
	const first = executeEffects(host, spyHooks, wfId, fx1, { inline: true });
	await entered;
	await executeEffects(host, spyHooks, wfId, fx2, { inline: true });
	expect(dispatchCalls, "second concurrent dispatch must abort before allocating a task").toBe(1);
	const preBoundTaskId = readWorkflowLedger(fixture.paths).workflows[wfId]?.nodes.step?.taskId;
	expect(preBoundTaskId, "first dispatch pre-binds its taskId").toBeTruthy();
	releaseFirst();
	await first;
	const after = readWorkflowLedger(fixture.paths).workflows[wfId]?.nodes.step;
	expect(after?.taskId).toBe(preBoundTaskId);
});

it("cancelling a paused workflow clears pausedDispatch from the cancelled deferred node before a failed worktree drop keeps it awaiting settlement", async () => {
	const fixture = freshGitProject("pause-cancel-clears-deferred");
	buildTeam(fixture);
	const runtime = runtimeInternals(new OrdonRuntime({ cwd: fixture.dir, sessionId: "[REDACTED]", deliverToBoss: () => {} }));
	stubPool(runtime);
	let releaseStep = () => {};
	const holdStep = new Promise<void>((resolve) => {
		releaseStep = resolve;
	});
	let started = false;
	runtime.pool.runTask = async (_target, _prompt, _timeoutMs, signal) => {
		started = true;
		const onAbort = () => releaseStep();
		signal?.addEventListener("abort", onAbort, { once: true });
		await holdStep;
		signal?.removeEventListener("abort", onAbort);
		if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
		return { status: "done", text: "done" };
	};
	runtime.start();
	const created = await runtime.createWf("boss", {
		name: "pause-cancel-write",
		overrideManager: true,
		nodes: {
			step1: { target: "w1", goal: "Edit README", writeScope: ["README.md"] },
			step2: { target: "w2", goal: "Review README", readOnly: true },
		},
		edges: [{ from: "step1", to: "step2" }],
	});
	expect(created.ok, created.message).toBe(true);
	const wfId = created.wfId!;
	await waitForCondition(() => started, 5_000, "write step started");
	const step1TaskId = readWorkflowLedger(fixture.paths).workflows[wfId]?.nodes.step1?.taskId;
	expect(step1TaskId).toBeTruthy();
	const paused = await runtime.pauseWork("pause before step1 delivery", { pauseBoss: true });
	expect(paused.ok && runtime.isPaused).toBe(true);
	const deliverRes = await runtime.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "req-step1-paused-deliver",
		generation: 1,
		taskId: step1TaskId!,
		fields: { summary: "step1 done during pause" },
		body: "### Summary\nstep1 done during pause",
		expectedVersion: 1,
	});
	expect(deliverRes.ok, deliverRes.text).toBe(true);
	await waitForCondition(
		() => Boolean(readWorkflowLedger(fixture.paths).workflows[wfId]?.nodes.step2?.pausedDispatch),
		5_000,
		"step2 deferred with pausedDispatch",
	);
	const originalSettleWorktree = runtime.settleWorktree.bind(runtime);
	runtime.settleWorktree = async (taskId, action, options) => {
		if (taskId === wfId && action === "drop") {
			return { ok: false, message: "worktree busy" };
		}
		return await originalSettleWorktree(taskId, action, options);
	};
	const cancelled = await runtime.finishWf("boss", { wfId, outcome: "cancelled", summary: "test cancel" });
	expect(cancelled.ok, "failed worktree drop keeps the cancel incomplete").toBe(false);
	expect(cancelled.message).toContain("awaiting_settlement");
	const live = readWorkflowLedger(fixture.paths).workflows[wfId];
	expect(live?.status).toBe("awaiting_settlement");
	expect(live?.nodes.step2?.state).toBe("cancelled");
	expect(live?.nodes.step2?.pausedDispatch, "cancelled deferred node must not keep pausedDispatch").toBeUndefined();
	releaseStep();
});
