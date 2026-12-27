/**
 * Cross-foreground pause state: `pause.json` is the single source of truth, never this process's memory.
 *
 * Two runtimes on one project stand in for two foregrounds: the one that was not asked to pause must still see a pause the other performed
 * (and refuse talk with a readable reason), and must drop the snapshot as soon as the other resumes - keeping `paused=true` after the file is
 * gone leaves a session refusing work forever.
 */

import { expect, it } from "vitest";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pauseStateFile } from "../../src/project/paths.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { buildTeam, freshGitProject, runtimeInternals, stubPool } from "./_ledger-fixture.ts";

/** A runtime whose member turn stays "running" until `release()` is called, so the team has real work to pause. */
function makeBusyRuntime(dir: string, sessionId: string) {
	const runtime = runtimeInternals(new StewardRuntime({ cwd: dir, sessionId, deliverToBoss: () => {} }));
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

async function busyTeam(dir: string, sessionId: string, prompt: string) {
	const entry = makeBusyRuntime(dir, sessionId);
	const runtime = entry.runtime;
	const task = await runtime.createTask("w1", prompt);
	// Wait until the turn really runs (otherwise pauseWork would answer "all members are idle, nothing to pause").
	for (let i = 0; i < 2_000 && !entry.started(); i += 1) await new Promise((r) => setImmediate(r));
	return { runtime, release: entry.release, isRunning: entry.isRunning, taskId: task.taskId };
}

it("a foreground that read a pause drops it once the owning foreground resumes (the file is the truth, memory is only a snapshot)", async () => {
	const fixture = freshGitProject("pause-cross-resume");
	buildTeam(fixture);
	const a = await busyTeam(fixture.dir, "sess-pause-a", "long work to pause");
	const paused = await a.runtime.pauseWork("cross-foreground resume probe");
	expect(paused.ok && a.runtime.isPaused, `precondition: the owning foreground pauses: ${JSON.stringify(paused)}`).toBe(true);
	expect(existsSync(pauseStateFile(fixture.paths)), "precondition: the pause is shared through the file").toBe(true);

	// The second foreground reads the shared state (exactly what a fresh start or `canTakeUserInput` does).
	const b = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-pause-b", deliverToBoss: () => {} }));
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
	const b = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-pause-talk-b", deliverToBoss: () => {} }));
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
	const a = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-idle-a", deliverToBoss: () => {} }));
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
	const b = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-merge-b", deliverToBoss: () => {} }));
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
	const c = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-merge-c", deliverToBoss: () => {} }));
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
	const b = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-repause-b", deliverToBoss: () => {} }));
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
	const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-fire-legacy", deliverToBoss: () => {} }));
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
	const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-new-owner", deliverToBoss: () => {} }));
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
	const b = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-local-abort-b", deliverToBoss: () => {} }));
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

it("/steward stop all clears the tasks on disk too instead of leaving them for the next foreground to resume", async () => {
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
	const b = new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-retry-b", deliverToBoss: () => {} });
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

	const b = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-failed-clear-b", deliverToBoss: () => {} }));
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
	const b = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-foreign-b", deliverToBoss: () => {} }));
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
	const c = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-foreign-c", deliverToBoss: () => {} }));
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
