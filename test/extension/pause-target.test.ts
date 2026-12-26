import { readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { freshProject } from "../helpers/fixture.ts";
import { pauseStateFile, type StewardPaths } from "../../src/project/paths.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import {
	classifyBossFault,
	formatBossFaultPauseReason,
	sanitizeBossFault,
} from "../../src/workflow/boss-fault.ts";
import { readHandover } from "../../src/workflow/handover.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTasks } from "../../src/workflow/task-journal.ts";
import installSteward from "../../src/extension/steward.ts";

/**
 * The production class declares the pause snapshot and retry list as `private`; this reads them through a runtime view
 * instead of widening visibility for the test (src stays untouched).
 */
type RuntimeView = {
	hasPausedTask(name: string): boolean;
	pending: Map<string, unknown>;
	pausedTasks: { taskId: string; target: string }[];
	pausedTalkMembers: string[];
	retryMembers: Map<string, number>;
};

const view = (runtime: StewardRuntime): RuntimeView =>
	runtime as unknown as RuntimeView;

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Builds a real runtime but swaps the child-process channel for a recorder.
 *
 * `runTask` blocks by default until this task's pending identity is removed, which is the shape of a real turn cut short by
 * an abort: `pauseWork()` removes the pending identity first and aborts afterwards, so the turn never writes its own report
 * and the task can only be recovered from the pause snapshot.
 */
const makeRuntime = (
	tag: string,
	hires: Parameters<typeof hireMembers>[2],
	options: {
		runtime?: Record<string, unknown>;
		failInsert?: (name: string) => boolean;
	} = {},
) => {
	const { dir, paths, team } = freshProject(`paused-${tag}`);
	hireMembers(team, paths, hires);
	saveTeam(paths, team);

	const inserts: { name: string; text: string }[] = [];
	const warnings: string[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => {},
		onWarning: (message) => warnings.push(message),
		...options.runtime,
	});
	runtime.tracker.hydrate();
	runtime.pool.setMemberDir = async () => {};
	runtime.pool.releaseMemberDir = async () => {};
	runtime.pool.setContext = async () => {};
	runtime.pool.abort = async () => {};
	runtime.pool.say = async () => {};
	runtime.pool.insert = async (name, text) => {
		if (options.failInsert?.(name)) throw new Error(`failed to insert ${name}`);
		inserts.push({ name, text });
		return "";
	};
	runtime.pool.runTask = async (member) => {
		const before = view(runtime).pending.size;
		while (before > 0 && view(runtime).pending.size >= before) await tick(5);
		return { status: "done", text: `${member} finished` };
	};
	return { dir, paths, team, runtime, inserts, warnings };
};

/** The fixture.ts afterEach reclaims directories and child processes; this only stops the runtime first. */
const dispose = (fixture: { runtime: StewardRuntime }) => {
	fixture.runtime.stop();
};

const writeJournal = (paths: StewardPaths, tasks: unknown[]) => {
	writeFileSync(paths.tasks, JSON.stringify({ version: 1, tasks }, null, "\t"));
};

// ---------------------------------------------------------------- F6: the pause predicate must take effect per target
it("F6: the pause predicate must cover talk-only members, journaled tasks without a session, and retry-only members (their journal stays protected)", async () => {
	// (1) talk-only: the paused member owns no task and is never found in the journal, so only the in-memory list can tell.
	{
		const f = makeRuntime("talk-only", [
			{ name: "m1", codename: "Mia", role: "manager", department: "core" },
		]);
		try {
			f.runtime.tracker.begin("m1");
			await f.runtime.pauseWork();
			expect(
				readTasks(f.paths).length,
				`talk-only scenarios must leave no journaled task, actual: ${readTasks(f.paths).length} entries`,
			).toBe(0);
			console.log(
				`  talk-only paused member hasPausedTask("m1") = ${view(f.runtime).hasPausedTask("m1")} (journal ${readTasks(f.paths).length} entries)`,
			);
			expect(
				view(f.runtime).hasPausedTask("m1"),
				"a paused talk-only member must count as paused (the old journal-only rule always missed it)",
			).toBe(true);
			expect(
				view(f.runtime).hasPausedTask("boss"),
				"an unpaused boss must not be swept into the paused state",
			).toBe(false);
		} finally {
			dispose(f);
		}
	}

	// (2) A real task without sessionId: pausing removes it from pending and writes no journal entry — only the pause snapshot knows it.
	{
		const f = makeRuntime("no-session", [
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		]);
		try {
			const task = await f.runtime.talk("w1", "edit file A");
			console.log(
				`  normal in-flight task hasPausedTask("w1") = ${view(f.runtime).hasPausedTask("w1")} (pending ${view(f.runtime).pending.size} entries)`,
			);
			expect(
				view(f.runtime).hasPausedTask("w1"),
				"in-flight tasks live in this process and must not count as paused",
			).toBe(false);
			await f.runtime.pauseWork();
			expect(
				readTasks(f.paths).length,
				`tasks without a sessionId are not journaled, actual: ${readTasks(f.paths).length} entries`,
			).toBe(0);
			console.log(
				`  sessionId-less paused task hasPausedTask("w1") = ${view(f.runtime).hasPausedTask("w1")} (journal ${readTasks(f.paths).length} entries, pause snapshot ${view(f.runtime).pausedTasks.length} entries)`,
			);
			expect(
				view(f.runtime).hasPausedTask("w1"),
				"a paused task without a sessionId lives only in the in-memory snapshot and must count as paused (otherwise a delivery is inserted straight into the paused member)",
			).toBe(true);
			expect(
				view(f.runtime).hasPausedTask(task.target) &&
					view(f.runtime).pausedTasks.some((t) => t.taskId === task.taskId),
				"the pause snapshot must still hold this task",
			).toBeTruthy();
		} finally {
			dispose(f);
		}
	}

	// (3) retry-only: a member whose recovery failed keeps only the in-memory retry record, absent from both the journal and the pause snapshot (resume already cleared it).
	{
		const f = makeRuntime(
			"retry-only",
			[{ name: "w2", codename: "Sam", role: "worker", department: "core" }],
			{ failInsert: (name) => name === "w2" },
		);
		try {
			f.runtime.tracker.begin("w2");
			await f.runtime.pauseWork();
			const resumed = await f.runtime.resumeWork();
			expect(resumed.ok, `resume must succeed: ${resumed.message}`).toBe(true);
			expect(
				view(f.runtime).retryMembers.has("w2"),
				"members that fail to wake must leave a retry record",
			).toBe(true);
			expect(
				f.warnings.some((message) => message.includes("Restoring member w2 failed")),
				`a wake-failure warning must be emitted: ${f.warnings.join(" | ")}`,
			).toBeTruthy();
			console.log(
				`  retry-only member hasPausedTask("w2") = ${view(f.runtime).hasPausedTask("w2")} (retry ${JSON.stringify([...view(f.runtime).retryMembers])})`,
			);
			expect(
				view(f.runtime).hasPausedTask("w2"),
				"a member with only a retry record is still paused and must block deliveries",
			).toBe(true);
			expect(
				view(f.runtime).pausedTasks.length === 0 &&
					readTasks(f.paths).length === 0,
				"in the retry scenario both the pause snapshot and the journal are empty, so only the retry record can match",
			).toBeTruthy();
			// Stale-generation leftovers: a record whose generation does not match the new one is voided and must not block the new generation.
			view(f.runtime).retryMembers.set(
				"w2",
				(f.team.members.w2!.generation ?? 1) + 1,
			);
			console.log(
				`  stale retry record after regeneration hasPausedTask("w2") = ${view(f.runtime).hasPausedTask("w2")} (member generation ${f.team.members.w2!.generation ?? 1}, record written for generation ${view(f.runtime).retryMembers.get("w2")})`,
			);
			expect(
				view(f.runtime).hasPausedTask("w2"),
				"a stale retry record must no longer block the new generation",
			).toBe(false);
		} finally {
			dispose(f);
		}
	}

	// (4) Disk fallback: a paused task from another session is not in this process's pending list and must still be protected (no session filter allowed).
	{
		const f = makeRuntime("foreign-journal", [
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		]);
		try {
			writeJournal(f.paths, [
				{
					sessionId: "other-session",
					taskId: "t-other-1",
					target: "w1",
					sender: "m1",
					generation: 1,
					acceptedAt: 1,
				},
			]);
			f.runtime.tracker.begin("m1");
			await f.runtime.pauseWork();
			expect(
				view(f.runtime).pausedTasks.length === 0 &&
					view(f.runtime).pausedTalkMembers.length === 0,
				"this process holds no paused task or member, so only the journal fallback can match",
			).toBeTruthy();
			console.log(
				`  other-session journaled task hasPausedTask("w1") = ${view(f.runtime).hasPausedTask("w1")} (journal ${readTasks(f.paths).length} entries, sessionId=other-session)`,
			);
			expect(
				view(f.runtime).hasPausedTask("w1"),
				'paused tasks from another session sessionId="other-session" must count as paused (removing the session filter would invert this)',
			).toBe(true);
		} finally {
			dispose(f);
		}
	}
});

// ---------------------------------------------------------------- F6: a corrupt ledger must degrade out of the pause gate instead of throwing
it("F6: a corrupt tasks.json must degrade through the no-arg pausedTarget/hasPausedTask path and still honor in-memory pause records", async () => {
	const f = makeRuntime("corrupt-ledger", [
		{ name: "w1", codename: "Alex", role: "worker", department: "core" },
	]);
	try {
		const { runtime, paths } = f;
		writeFileSync(paths.tasks, "{corrupt", "utf8");
		// The default argument of hasPausedTask used to call readTasks() unguarded, so every no-arg pausedTarget caller
		// (the delivery gate, the roster checks, status) threw a TaskLedgerCorruptError out of the read.
		let thrown: unknown;
		try {
			view(runtime).hasPausedTask("w1");
			runtime.pausedTarget("w1");
		} catch (error) {
			thrown = error;
		}
		expect(thrown, `a corrupt ledger must not throw out of the pause gate, actual: ${String(thrown)}`).toBeUndefined();
		expect(
			view(runtime).hasPausedTask("w1"),
			"with no pause record at all the unreadable ledger must read as no formal tasks",
		).toBe(false);
		expect(
			runtime.pausedTarget("w1"),
			"the no-arg pausedTarget forwarding must degrade exactly like hasPausedTask",
		).toBe(false);
		expect(
			f.warnings.some((message) => message.includes("Task ledger unreadable")),
			`the degradation must be reported through onWarning: ${f.warnings.join(" | ")}`,
		).toBeTruthy();
		expect(
			readFileSync(paths.tasks, "utf8"),
			"the corrupt ledger itself must stay untouched for manual repair",
		).toBe("{corrupt");
		// In-memory pause sources (checked before the journal fallback) must still win over the unreadable ledger.
		view(runtime).pausedTalkMembers.push("w1");
		expect(
			view(runtime).hasPausedTask("w1"),
			"a talk-only paused member must still block deliveries while the ledger is unreadable",
		).toBe(true);
		expect(
			runtime.pausedTarget("w1"),
			"pausedTarget must forward the same in-memory verdict with a corrupt ledger",
		).toBe(true);
	} finally {
		dispose(f);
	}
});

// ---------------------------------------------------------------- F6: the delivery gate really blocks and is then released
it("F6: paused members reject deliveries, and the same member receives receipts normally after resume", async () => {
	const f = makeRuntime("gate", [
		{ name: "m1", codename: "Mia", role: "manager", department: "core" },
		{ name: "w1", codename: "Alex", role: "worker", department: "core" },
	]);
	try {
		const { runtime, paths, inserts } = f;
		// The recipient is the paused manager: the only fallback is the handover ledger; there is no "forward to the acting manager" path.
		runtime.tracker.begin("m1");
		await runtime.pauseWork();
		expect(
			runtime.tracker.get("m1")?.state,
			`after pause the member must be interrupted, actual: ${runtime.tracker.get("m1")?.state}`,
		).toBe("interrupted");

		// A receipt during the pause must go to the handover ledger, never pool.insert that would wake the paused member.
		runtime.deliverReceipt("m1", "receipt: progress while paused", {
			from: "w1",
			department: "core",
		});
		// Handover delivery is a fire-and-forget promise chain, so microtasks must drain before asserting, or the code reads as "not delivered yet".
		await tick(50);
		console.log(
			`  receipts inserted while paused = ${inserts.length} times, handover book ${readHandover(paths, "core").length} entries`,
		);
		expect(
			inserts.length,
			`a paused member must not receive deliveries, actual: insert ${inserts.length} times: ${JSON.stringify(inserts)}`,
		).toBe(0);
		expect(
			readHandover(paths, "core").length,
			`the receipt must queue in the core handover book, actual: ${readHandover(paths, "core").length} entries`,
		).toBe(1);

		const resumed = await runtime.resumeWork();
		expect(
			resumed.ok === true && resumed.resumedMembers.includes("m1"),
			`resume must wake m1: ${JSON.stringify(resumed)}`,
		).toBeTruthy();
		expect(
			inserts.filter(
				(item) => item.name === "m1" && item.text.includes("Work resumed"),
			).length,
			`resume must wake exactly once, actual: ${JSON.stringify(inserts.map((item) => item.name))}`,
		).toBe(1);

		// Back to idle: the gate really opens and the same member receives the receipt directly.
		runtime.tracker.finish("m1", undefined, true);
		expect(view(runtime).hasPausedTask("m1"), "the member is no longer paused after resume").toBe(
			false,
		);
		runtime.deliverReceipt("m1", "receipt: progress after resume", {
			from: "w1",
			department: "core",
		});
		await tick(50);
		console.log(
			`  inserts after resume = ${JSON.stringify(inserts.map((item) => `${item.name}:${(item.text.split("\n")[0] ?? "").slice(0, 18)}`))}`,
		);
		expect(
			inserts.some(
				(item) => item.name === "m1" && item.text.includes("progress after resume"),
			),
			`after resume the receipt must go straight to m1, actual: ${JSON.stringify(inserts.map((item) => `${item.name}:${item.text.slice(0, 12)}`))}`,
		).toBeTruthy();
		expect(
			inserts.filter((item) => item.text.includes("progress while paused")).length,
			`the same queued receipt must not be delivered twice, actual: ${inserts.filter((item) => item.text.includes("progress while paused")).length} times`,
		).toBeLessThanOrEqual(1);
	} finally {
		dispose(f);
	}
});

// ---------------------------------------------------------------- talk must honor the same per-target pause gate
it("talk to a per-target paused member is blocked (no pool.insert wake), and delivers normally after resume", async () => {
	let failWake = true;
	const f = makeRuntime(
		"talk-gate",
		[
			{ name: "m1", codename: "Mia", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
			{ name: "w2", codename: "Bea", role: "worker", department: "core" },
		],
		{ failInsert: (name) => failWake && name === "w1" },
	);
	try {
		const { runtime, team, inserts } = f;
		// (1) A wake failure during resume leaves a retry-only pause record: the team-wide switch is off, but w1 is still a paused target.
		runtime.tracker.begin("w1");
		await runtime.pauseWork();
		const firstResume = await runtime.resumeWork();
		const generation = team.members.w1!.generation ?? 1;
		expect(runtime.isPaused, "the team-wide switch must be off after resume").toBe(false);
		expect(
			view(runtime).retryMembers.get("w1"),
			`setup: a failed wake must leave a retry record for w1, actual ${JSON.stringify([...view(runtime).retryMembers])} (resume ${JSON.stringify(firstResume.message)})`,
		).toBe(generation);
		expect(runtime.pausedTarget("w1"), "setup: w1 must be a paused target").toBe(true);

		// The defect: sendTalk only checked the global isPaused, so it pool.insert'ed the paused target and woke it.
		inserts.length = 0;
		const blocked = await runtime.sendTalk("boss", "w1", "a note that must not wake the paused member");
		expect(
			!blocked.ok && blocked.status === "blocked",
			`sendTalk to a per-target paused member must be blocked, actual: ${JSON.stringify(blocked)}`,
		).toBeTruthy();
		expect(
			inserts.filter((item) => item.name === "w1").length,
			`a paused target must never be woken by pool.insert, actual: ${JSON.stringify(inserts.map((item) => item.name))}`,
		).toBe(0);

		// Negative control: the gate is per target, so an unpaused peer still receives talk normally.
		const peerTalk = await runtime.sendTalk("boss", "w2", "a note for the unpaused peer");
		expect(peerTalk.ok, `talk to an unpaused member must still succeed, actual: ${JSON.stringify(peerTalk)}`).toBe(true);
		expect(
			inserts.some((item) => item.name === "w2" && item.text.includes("a note for the unpaused peer")),
			`an unpaused member must still receive talk, actual: ${JSON.stringify(inserts.map((item) => item.name))}`,
		).toBeTruthy();

		// (2) A talk-only pause snapshot with the global switch off is blocked the same way.
		view(runtime).retryMembers.clear();
		view(runtime).pausedTalkMembers.push("w1");
		inserts.length = 0;
		const talkOnlyBlocked = await runtime.sendTalk("boss", "w1", "a note refused by the talk-only snapshot");
		expect(
			!talkOnlyBlocked.ok && talkOnlyBlocked.status === "blocked",
			`sendTalk to a talk-only paused member must be blocked, actual: ${JSON.stringify(talkOnlyBlocked)}`,
		).toBeTruthy();
		expect(
			inserts.filter((item) => item.name === "w1").length,
			`a talk-only paused target must not be woken, actual: ${JSON.stringify(inserts.map((item) => item.name))}`,
		).toBe(0);
		view(runtime).pausedTalkMembers.length = 0;

		// (3) After a successful resume the gate opens and talk is delivered again.
		runtime.tracker.markPaused("w1");
		view(runtime).retryMembers.set("w1", generation);
		failWake = false;
		const secondResume = await runtime.resumeWork();
		expect(
			secondResume.ok && secondResume.resumedMembers.includes("w1"),
			`resume must wake w1 once the session is reachable: ${JSON.stringify(secondResume)}`,
		).toBeTruthy();
		expect(runtime.pausedTarget("w1"), "w1 must no longer be a paused target after resume").toBe(false);
		inserts.length = 0;
		const delivered = await runtime.sendTalk("boss", "w1", "a note after resume");
		expect(delivered.ok, `talk after resume must succeed, actual: ${JSON.stringify(delivered)}`).toBe(true);
		expect(
			inserts.some((item) => item.name === "w1" && item.text.includes("a note after resume")),
			`talk after resume must reach w1, actual: ${JSON.stringify(inserts.map((item) => item.name))}`,
		).toBeTruthy();
	} finally {
		dispose(f);
	}
});

// ---------------------------------------------------------------- talk to boss must obey the pause gate too
it("talk to boss from a paused member is blocked without waking boss (talk-only, retry, pause snapshot), and works after resume", async () => {
	const bossWakes: string[] = [];
	const f = makeRuntime(
		"talk-boss-gate",
		[
			{ name: "m1", codename: "Mia", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		],
		{
			runtime: {
				deliverToBoss: (text: string) => {
					bossWakes.push(text);
				},
			},
		},
	);
	try {
		const { runtime, team } = f;
		// Baseline: unpaused manager talk to boss succeeds and wakes boss; boss as sender is unaffected by the member gate.
		const before = await runtime.sendTalk("m1", "boss", "a question before the pause");
		expect(before.ok, `unpaused talk to boss must succeed, actual: ${JSON.stringify(before)}`).toBe(true);
		expect(
			bossWakes.some((text) => text.includes("a question before the pause")),
			`unpaused talk to boss must reach boss, actual: ${JSON.stringify(bossWakes.map((text) => text.slice(0, 40)))}`,
		).toBe(true);
		const bossTalk = await runtime.sendTalk("boss", "w1", "boss to worker while running");
		expect(bossTalk.ok, `boss as sender must not be blocked, actual: ${JSON.stringify(bossTalk)}`).toBe(true);

		// (1) talk-only pause: pauseWork leaves m1 in pausedTalkMembers under the team-wide switch, and talk to boss must be blocked.
		runtime.tracker.begin("m1");
		const paused = await runtime.pauseWork("talk-boss gate");
		expect(paused.ok && runtime.isPaused, `setup: team paused, actual: ${JSON.stringify(paused)}`).toBe(true);
		expect(view(runtime).pausedTalkMembers.includes("m1"), "setup: m1 is a talk-only paused member").toBe(true);
		bossWakes.length = 0;
		const talkOnlyBlocked = await runtime.sendTalk("m1", "boss", "talk boss while talk-only paused");
		expect(
			!talkOnlyBlocked.ok && talkOnlyBlocked.status === "blocked",
			`talk to boss must be blocked while the team is paused, actual: ${JSON.stringify(talkOnlyBlocked)}`,
		).toBe(true);
		await tick(30);
		expect(
			bossWakes.length,
			`a blocked talk must not deliver to boss, actual: ${JSON.stringify(bossWakes)}`,
		).toBe(0);

		// Resume reopens talk to boss.
		const resumed = await runtime.resumeWork();
		expect(
			resumed.ok && resumed.resumedMembers.includes("m1"),
			`setup: resume wakes m1, actual: ${JSON.stringify(resumed)}`,
		).toBe(true);
		bossWakes.length = 0;
		const afterResume = await runtime.sendTalk("m1", "boss", "a question after the resume");
		expect(afterResume.ok, `talk to boss must work after resume, actual: ${JSON.stringify(afterResume)}`).toBe(true);
		expect(
			bossWakes.some((text) => text.includes("a question after the resume")),
			`talk after resume must reach boss, actual: ${JSON.stringify(bossWakes.map((text) => text.slice(0, 40)))}`,
		).toBe(true);

		// (2) Retry-only pause record with the team-wide switch off: the paused member must not wake boss either.
		runtime.tracker.markPaused("m1");
		view(runtime).retryMembers.set("m1", team.members.m1!.generation ?? 1);
		expect(runtime.isPaused, "setup: the team-wide switch is off in the retry-only state").toBe(false);
		expect(runtime.pausedTarget("m1"), "setup: m1 is a paused target").toBe(true);
		bossWakes.length = 0;
		const retryBlocked = await runtime.sendTalk("m1", "boss", "talk boss while retry-only paused");
		expect(
			!retryBlocked.ok && retryBlocked.status === "blocked",
			`a retry-only paused member must not talk to boss, actual: ${JSON.stringify(retryBlocked)}`,
		).toBe(true);
		await tick(30);
		expect(
			bossWakes.length,
			`a retry-only paused member must not deliver to boss, actual: ${JSON.stringify(bossWakes)}`,
		).toBe(0);
		runtime.tracker.finish("m1", undefined, true);
		view(runtime).retryMembers.clear();

		// (3) Pause snapshot: a member holding an in-flight task in the pause snapshot is blocked the same way.
		await runtime.talk("m1", "work paused in the snapshot");
		await runtime.pauseWork("snapshot gate");
		expect(
			view(runtime).pausedTasks.some((entry) => entry.target === "m1"),
			`setup: m1's task is in the pause snapshot, actual: ${JSON.stringify(view(runtime).pausedTasks.map((entry) => entry.target))}`,
		).toBe(true);
		bossWakes.length = 0;
		const snapshotBlocked = await runtime.sendTalk("m1", "boss", "talk boss while in the pause snapshot");
		expect(
			!snapshotBlocked.ok && snapshotBlocked.status === "blocked",
			`a snapshot-paused member must not talk to boss, actual: ${JSON.stringify(snapshotBlocked)}`,
		).toBe(true);
		await tick(30);
		expect(
			bossWakes.length,
			`a snapshot-paused member must not deliver to boss, actual: ${JSON.stringify(bossWakes)}`,
		).toBe(0);
		await runtime.resumeWork();
		bossWakes.length = 0;
		const resumedSnapshotTalk = await runtime.sendTalk("m1", "boss", "manager asks boss after snapshot resume");
		expect(
			resumedSnapshotTalk.ok,
			`m1 talk to boss must work after the snapshot resume, actual: ${JSON.stringify(resumedSnapshotTalk)}`,
		).toBe(true);
		expect(
			bossWakes.some((text) => text.includes("manager asks boss after snapshot resume")),
			`talk after the snapshot resume must reach boss, actual: ${JSON.stringify(bossWakes.map((text) => text.slice(0, 40)))}`,
		).toBe(true);
	} finally {
		dispose(f);
	}
});

// ---------------------------------------------------------------- F9: a zero-task resume must replay the handover ledger too
it("F9: resuming with zero tasks must replay the handover book (a paused manager back to idle flushes its backlog exactly once)", async () => {
	const f = makeRuntime("f9", [
		{ name: "m1", codename: "Mia", role: "manager", department: "core" },
		{ name: "w1", codename: "Alex", role: "worker", department: "core" },
	]);
	try {
		const { runtime, paths, inserts } = f;
		// The manager's only task is closed by boss during the pause, so the resume is a "zero-task continuation".
		const task = await runtime.talk("m1", "edit file A");
		await runtime.pauseWork();
		expect(
			runtime.tracker.get("m1")?.state,
			`after pause the manager must be interrupted, actual: ${runtime.tracker.get("m1")?.state}`,
		).toBe("interrupted");

		// One receipt lands in the handover ledger during the pause (the paused manager must not be woken by insert).
		runtime.deliverReceipt("m1", "receipt: progress while paused", {
			from: "w1",
			department: "core",
		});
		// Plan the queueHandover fire-and-forget delivery to fail and settle first, otherwise it sits in the microtask queue and
		// sneaks out once the task report settles the pause and the gate opens by itself, looking like F9's replay worked.
		await tick(50);
		expect(
			inserts.length,
			`nothing may be inserted while paused, actual: insert ${inserts.length} times`,
		).toBe(0);
		expect(
			readHandover(paths, "core").length,
			`the receipt must queue in the handover book, actual: ${readHandover(paths, "core").length} entries`,
		).toBe(1);

		const finished = await runtime.finishTask("boss", task.taskId, {
			outcome: "done",
			summary: "verification while paused",
		});
		expect(finished.ok, `closing the task while paused must succeed: ${finished.message}`).toBe(true);

		const resumed = await runtime.resumeWork();
		// The replay is fire-and-forget too (`void deliverHandover`), so assert only once it settles.
		await tick(50);
		expect(resumed.ok, `resume must succeed: ${resumed.message}`).toBe(true);
		expect(
			resumed.resumedTasks,
			`the task was closed during the pause, so no task may resume this round, actual: ${resumed.resumedTasks}`,
		).toBe(0);
		expect(
			runtime.tracker.get("m1")?.state,
			`a manager with no in-flight work must fall back to idle, actual: ${runtime.tracker.get("m1")?.state}`,
		).toBe("idle");
		console.log(
			`  after F9 resume: resumedTasks=${resumed.resumedTasks}, m1=${runtime.tracker.get("m1")?.state}, handover book left ${readHandover(paths, "core").length} entries, insert ${JSON.stringify(inserts.map((item) => item.name))}`,
		);
		expect(
			readHandover(paths, "core").length,
			`the resume tail must replay the handover book, actual: ${readHandover(paths, "core").length} entries left`,
		).toBe(0);
		expect(
			inserts.length === 1 && inserts[0]?.name === "m1",
			`the handover must insert exactly 1 times into m1, actual: ${JSON.stringify(inserts)}`,
		).toBeTruthy();
		expect(
			inserts[0]?.text.includes("progress while paused"),
			`the queued receipt itself must be sent: ${inserts[0]?.text}`,
		).toBeTruthy();

		// Delivered once only: a second resume returns early with an empty ledger and must not deliver again.
		const again = await runtime.resumeWork();
		await tick(30);
		expect(
			again.ok === true && again.message.includes("Nothing paused needs resuming"),
			`a second resume must exit early, actual: ${again.message}`,
		).toBeTruthy();
		expect(
			inserts.length,
			`a second resume must not deliver twice, actual: insert ${inserts.length} times`,
		).toBe(1);
	} finally {
		dispose(f);
	}
});

// ---------------------------------------------------------------- Closing a task while paused: the gate must follow the current pause ownership
it("after closing a task while paused, the delivery gate must block by current pause ownership (not by the journal, not by interrupted alone)", async () => {
	// (1) Main defect: closing the only task via finish_task(done) during the pause immediately opens the journal/ledger view while the member stays interrupted.
	{
		const f = makeRuntime("closed-done", [
			{ name: "m1", codename: "Mia", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		]);
		try {
			const { runtime, paths, inserts } = f;
			const task = await runtime.talk("w1", "edit file A");
			await runtime.pauseWork();
			expect(
				runtime.tracker.get("w1")?.state,
				`after pause w1 must be interrupted, actual: ${runtime.tracker.get("w1")?.state}`,
			).toBe("interrupted");

			const finished = await runtime.finishTask("boss", task.taskId, {
				outcome: "done",
				summary: "verification while paused",
			});
			expect(finished.ok, `closing the task while paused must succeed: ${finished.message}`).toBe(true);
			console.log(
				`  after closing hasPausedTask("w1")=${view(runtime).hasPausedTask("w1")} (journal ${readTasks(paths).length} entries, pause snapshot ${view(runtime).pausedTasks.length} entries, state=${runtime.tracker.get("w1")?.state})`,
			);
			// Defect premise: the journal/tasks.json view inevitably opens, so it cannot serve as the delivery gate.
			expect(
				view(runtime).hasPausedTask("w1"),
				"hasPausedTask must flip to false after the task is closed (this is exactly the early-delivery entry point)",
			).toBe(false);
			expect(
				runtime.tracker.get("w1")?.state,
				"the member is still interrupted right now (the copy still says 「已暂停（等待 resume 恢复）」)",
			).toBe("interrupted");

			inserts.length = 0;
			runtime.deliverReceipt("w1", "receipt: progress after closing a task while paused", {
				from: "m1",
				department: "core",
			});
			await tick(50);
			const woke = inserts.filter((item) => item.name === "w1");
			console.log(
				`  inserts after closing=${JSON.stringify(inserts.map((item) => item.name))} (woke w1 ${woke.length} times)`,
			);
			expect(
				woke.length,
				`a paused member must not be woken by a delivery, actual: insert ${JSON.stringify(woke.map((item) => item.name))}`,
			).toBe(0);
			// The receipt must not be lost: it is handed to the department handover ledger and collected by the manager.
			expect(
				inserts.some((item) => item.text.includes("progress after closing a task while paused")),
				`the receipt must be redirected to the department manager instead of vanishing, actual: ${JSON.stringify(inserts.map((item) => `${item.name}:${item.text.slice(0, 14)}`))}, handover book ${readHandover(paths, "core").length} entries`,
			).toBeTruthy();

			// After the resume close-out (zero-task continuation) the member is idle again and never re-delivers the receipt already collected.
			const resumed = await runtime.resumeWork();
			await tick(50);
			expect(
				resumed.ok === true && resumed.resumedTasks === 0,
				`the task was closed during the pause, so no task may resume this round: ${JSON.stringify(resumed)}`,
			).toBeTruthy();
			expect(
				runtime.tracker.get("w1")?.state,
				`a member with no in-flight work must fall back to idle, actual: ${runtime.tracker.get("w1")?.state}`,
			).toBe("idle");
			expect(
				inserts.filter((item) => item.text.includes("progress after closing a task while paused")).length,
				`the same receipt must not be delivered twice, actual: ${inserts.filter((item) => item.text.includes("progress after closing a task while paused")).length} times`,
			).toBe(1);
			expect(
				inserts.every((item) => item.name !== "w1"),
				`neither must this receipt wake w1 after resume, actual: ${JSON.stringify(inserts.map((item) => item.name))}`,
			).toBeTruthy();
		} finally {
			dispose(f);
		}
	}

	// (2) Cancellation close-out: the task is gone but the member is still in the pause snapshot, so it still blocks (a cancellation must not open the gate).
	{
		const f = makeRuntime("closed-cancel", [
			{ name: "m1", codename: "Mia", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		]);
		try {
			const { runtime, paths, inserts } = f;
			const task = await runtime.talk("w1", "edit file B");
			await runtime.pauseWork();
			const finished = await runtime.finishTask("boss", task.taskId, {
				outcome: "cancelled",
				summary: "cancel while paused",
			});
			expect(finished.ok, `cancelling while paused must succeed: ${finished.message}`).toBe(true);
			inserts.length = 0;
			runtime.deliverReceipt("w1", "receipt: progress after cancel", {
				from: "m1",
				department: "core",
			});
			await tick(50);
			console.log(
				`  after the cancel closes it hasPausedTask("w1")=${view(runtime).hasPausedTask("w1")}, insert=${JSON.stringify(inserts.map((item) => item.name))}`,
			);
			expect(
				inserts.filter((item) => item.name === "w1").length,
				`the pause snapshot is still there, so the member must not be woken, actual: insert ${JSON.stringify(inserts.filter((item) => item.name === "w1").map((item) => item.name))}`,
			).toBe(0);
			expect(
				inserts.some((item) => item.text.includes("progress after cancel")),
				"the receipt must be redirected to the department manager instead of vanishing",
			).toBeTruthy();
			expect(
				readHandover(paths, "core").length,
				`the handover book must be empty once handed to the manager, actual: ${readHandover(paths, "core").length} entries`,
			).toBe(0);
		} finally {
			dispose(f);
		}
	}

	// (5) Manager side (a: handover ledger without waking, b: resume delivers once): after the paused manager's task is closed, the handover replay must not wake it.
	{
		const f = makeRuntime("mgr-settled", [
			{ name: "m1", codename: "Mia", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		]);
		try {
			const { runtime, paths, inserts } = f;
			const task = await runtime.talk("m1", "edit file C");
			await runtime.pauseWork();
			const finished = await runtime.finishTask("boss", task.taskId, {
				outcome: "done",
				summary: "verification while paused",
			});
			expect(finished.ok, `closing the task while paused must succeed: ${finished.message}`).toBe(true);
			expect(
				view(runtime).hasPausedTask("m1"),
				"once the task is closed the journal rule necessarily opens up (the defect premise)",
			).toBe(false);
			expect(runtime.tracker.get("m1")?.state, "the manager is still interrupted right now").toBe(
				"interrupted",
			);

			inserts.length = 0;
			runtime.deliverReceipt("m1", "receipt: manager-side progress after closing", {
				from: "w1",
				department: "core",
			});
			await tick(50);
			const queued = readHandover(paths, "core");
			console.log(
				`  inserts after the manager closes=${JSON.stringify(inserts.map((item) => item.name))}, handover book ${queued.length} entries`,
			);
			expect(
				inserts.filter((item) => item.name === "m1").length,
				`a paused manager must not be woken by the handover replay, actual: insert ${JSON.stringify(inserts.map((item) => item.name))}`,
			).toBe(0);
			expect(
				queued.length,
				`the receipt must stay in the handover book until resume, actual: ${queued.length} entries`,
			).toBe(1);

			const resumed = await runtime.resumeWork();
			await tick(50);
			const delivered = inserts.filter((item) => item.name === "m1");
			console.log(
				`  after resume resumedTasks=${resumed.resumedTasks}, insert m1 ${delivered.length} times (${JSON.stringify(delivered.map((item) => item.text.slice(0, 16)))}), handover book ${readHandover(paths, "core").length} entries`,
			);
			expect(
				delivered.length,
				`after resume exactly one catch-up delivery must happen, actual: ${delivered.length} times`,
			).toBe(1);
			expect(
				delivered[0]?.text.includes("manager-side progress after closing"),
				`the catch-up body must be the original receipt: ${String(delivered[0]?.text ?? "").slice(0, 40)}`,
			).toBeTruthy();
			expect(
				readHandover(paths, "core").length,
				`the handover book must be empty once delivered, actual: ${readHandover(paths, "core").length} entries`,
			).toBe(0);
			// Idempotent: another resume must not deliver again.
			await runtime.resumeWork();
			await tick(50);
			expect(
				inserts.filter((item) => item.name === "m1").length,
				`repeated resumes must not deliver twice, actual: ${inserts.filter((item) => item.name === "m1").length} times`,
			).toBe(1);
		} finally {
			dispose(f);
		}
	}

	// (6) The normal path must not be blocked (c): a member that is not paused still gets direct delivery and never enters the ledger.
	{
		const f = makeRuntime("live-direct", [
			{ name: "m1", codename: "Mia", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		]);
		try {
			const { runtime, paths, inserts } = f;
			inserts.length = 0;
			runtime.deliverReceipt("w1", "receipt: direct delivery while not paused", {
				from: "m1",
				department: "core",
			});
			await tick(50);
			console.log(
				`  unpaused direct delivery insert=${JSON.stringify(inserts.map((item) => item.name))}, handover book ${readHandover(paths, "core").length} entries`,
			);
			expect(
				inserts.some(
					(item) => item.name === "w1" && item.text.includes("direct delivery while not paused"),
				),
				`an unpaused member must receive it directly, actual: ${JSON.stringify(inserts.map((item) => item.name))}`,
			).toBeTruthy();
			expect(
				readHandover(paths, "core").length,
				`a direct delivery must not enter the handover book, actual: ${readHandover(paths, "core").length} entries`,
			).toBe(0);
		} finally {
			dispose(f);
		}
	}

	// (7) Stale records must not block a new generation (d): when the retry record names another generation, manager-side delivery still arrives.
	{
		const f = makeRuntime("mgr-new-gen", [
			{ name: "m1", codename: "Mia", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		]);
		try {
			const { runtime, team, paths, inserts } = f;
			const generation = team.members.m1!.generation ?? 1;
			runtime.tracker.markPaused("m1");
			// Same-generation record: it belongs to this pause, so it blocks (the receipt moves to the ledger).
			view(runtime).retryMembers.set("m1", generation);
			inserts.length = 0;
			runtime.deliverReceipt("m1", "receipt: same-generation block first", {
				from: "w1",
				department: "core",
			});
			await tick(50);
			expect(
				inserts.filter((item) => item.name === "m1").length,
				`a same-generation record must block manager deliveries, actual: ${JSON.stringify(inserts.map((item) => item.name))}`,
			).toBe(0);
			// Stale record (member is generation N while the record names N+1): a leftover, so it does not block.
			view(runtime).retryMembers.set("m1", generation + 1);
			inserts.length = 0;
			runtime.deliverReceipt("m1", "receipt: new generation can replay", {
				from: "w1",
				department: "core",
			});
			await tick(50);
			console.log(
				`  new-generation manager insert=${JSON.stringify(inserts.map((item) => item.name))} (member generation ${generation}, record written for generation ${generation + 1}), handover book ${readHandover(paths, "core").length} entries`,
			);
			expect(
				inserts.some(
					(item) => item.name === "m1" && item.text.includes("new generation can replay"),
				),
				`a stale record must not block the new-generation manager delivery, actual: ${JSON.stringify(inserts.map((item) => item.name))}`,
			).toBeTruthy();
		} finally {
			dispose(f);
		}
	}

	// (3) Unrelated historical interrupted state: never paused by this process (the C10 family), so it is not owned here and does not block.
	{
		const f = makeRuntime("stale-state", [
			{ name: "m1", codename: "Mia", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		]);
		try {
			const { runtime, inserts } = f;
			runtime.tracker.markPaused("w1");
			expect(
				view(runtime).pausedTasks.length === 0 &&
					view(runtime).pausedTalkMembers.length === 0 &&
					view(runtime).retryMembers.size === 0,
				"this member is in no pause source",
			).toBeTruthy();
			inserts.length = 0;
			runtime.deliverReceipt("w1", "receipt: unrelated to this pause", {
				from: "m1",
				department: "core",
			});
			await tick(50);
			console.log(
				`  unrelated interrupted insert=${JSON.stringify(inserts.map((item) => item.name))}`,
			);
			expect(
				inserts.some(
					(item) => item.name === "w1" && item.text.includes("unrelated to this pause"),
				),
				`a member that is only interrupted without pause ownership must not be blocked, actual: ${JSON.stringify(inserts.map((item) => item.name))}`,
			).toBeTruthy();
		} finally {
			dispose(f);
		}
	}

	// (4) Generation change does not block wrongly: a stale leftover (retry record naming another generation) must not block the new generation's delivery.
	{
		const f = makeRuntime("stale-record", [
			{ name: "m1", codename: "Mia", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		]);
		try {
			const { runtime, team, inserts } = f;
			const generation = team.members.w1!.generation ?? 1;
			runtime.tracker.markPaused("w1");
			// Same-generation record: it still belongs to this pause, so it blocks.
			view(runtime).retryMembers.set("w1", generation);
			inserts.length = 0;
			runtime.deliverReceipt("w1", "receipt: same generation still blocked", {
				from: "m1",
				department: "core",
			});
			await tick(50);
			console.log(
				`  same-generation retry record insert=${JSON.stringify(inserts.map((item) => item.name))}`,
			);
			expect(
				inserts.filter((item) => item.name === "w1").length,
				`a same-generation pause record must keep blocking deliveries, actual: insert ${JSON.stringify(inserts.filter((item) => item.name === "w1").map((item) => item.name))}`,
			).toBe(0);

			// Cross-generation record (member is generation N, record names N+1): a stale leftover, so it does not block.
			view(runtime).retryMembers.set("w1", generation + 1);
			inserts.length = 0;
			runtime.deliverReceipt("w1", "receipt: new generation reachable", {
				from: "m1",
				department: "core",
			});
			await tick(50);
			console.log(
				`  other-generation retry record insert=${JSON.stringify(inserts.map((item) => item.name))} (member generation ${generation}, record written for generation ${generation + 1})`,
			);
			expect(
				inserts.some(
					(item) => item.name === "w1" && item.text.includes("new generation reachable"),
				),
				`a stale record must not block the new-generation member delivery, actual: ${JSON.stringify(inserts.map((item) => item.name))}`,
			).toBeTruthy();
		} finally {
			dispose(f);
		}
	}
});

it("boss fault classifier categorizes 429/network/5xx/auth/overflow and redacts secrets & ANSI escapes", () => {
	const rate = classifyBossFault("HTTP 429 Too Many Requests: Bearer sk-secret-token-1234567890abcdef");
	expect(rate.kind).toBe("rate_limit");
	expect(rate.en).toBe("429 rate limit");
	expect(rate.zh).toBe("429 限流");
	expect(rate.detail).not.toContain("sk-secret-token-1234567890abcdef");
	expect(formatBossFaultPauseReason(rate)).toBe("Boss interrupted (429 rate limit)");

	const net = classifyBossFault("fetch failed: ECONNRESET\n\u001b[31mstack\u001b[0m");
	expect(net.kind).toBe("network");
	expect(net.en).toBe("network error");
	expect(net.zh).toBe("网络故障");
	expect(net.detail).not.toContain("\u001b");
	expect(net.detail).not.toContain("\n");

	expect(classifyBossFault("503 Service Unavailable").kind).toBe("overloaded");
	expect(classifyBossFault("529 overloaded_error").zh).toBe("服务过载");
	expect(classifyBossFault("401 Unauthorized: invalid_api_key").kind).toBe("auth_quota");
	expect(classifyBossFault("maximum context length exceeded").kind).toBe("context_overflow");

	const reloaded = sanitizeBossFault({
		kind: "error",
		detail: "Authorization: Bearer tok-abcdef1234567890",
		en: "raw \u001b[2J err",
		zh: "原始错误",
		at: 123,
	});
	expect(reloaded?.detail).not.toContain("tok-abcdef1234567890");
	expect(reloaded?.en).not.toContain("\u001b");
});

it("runtime pauseWork/resumeWork persists bossPaused & redacted bossFault across reload and clears them on resume", async () => {
	const f = makeRuntime("boss-fault-persist", [
		{ name: "w1", codename: "Alex", role: "worker", department: "core" },
	]);
	try {
		f.runtime.tracker.begin("w1");
		const fault = classifyBossFault("429 rate limit exceeded (key=sk-1234567890abcdef12345678)");
		const paused = await f.runtime.pauseWork(formatBossFaultPauseReason(fault), {
			pauseBoss: true,
			bossFault: fault,
		});
		expect(paused.ok).toBe(true);
		expect(paused.bossPaused).toBe(true);
		expect(f.runtime.isPaused).toBe(true);
		expect(f.runtime.isBossPaused).toBe(true);
		expect(f.runtime.currentBossFault?.kind).toBe("rate_limit");

		const diskRaw = readFileSync(pauseStateFile(f.paths), "utf8");
		expect(diskRaw).not.toContain("sk-1234567890abcdef12345678");
		const parsed = JSON.parse(diskRaw) as { bossPaused?: boolean; bossFault?: { kind?: string } };
		expect(parsed.bossPaused).toBe(true);
		expect(parsed.bossFault?.kind).toBe("rate_limit");

		// A fresh runtime reloads the persisted bossPaused + bossFault state.
		const peer = new StewardRuntime({ cwd: f.dir, deliverToBoss: () => {} });
		try {
			peer.tracker.hydrate();
			peer.reload();
			expect(peer.isPaused).toBe(true);
			expect(peer.isBossPaused).toBe(true);
			expect(peer.currentBossFault?.kind).toBe("rate_limit");
		} finally {
			peer.stop();
		}

		const resumed = await f.runtime.resumeWork();
		expect(resumed.ok).toBe(true);
		expect(resumed.bossResumed).toBe(true);
		expect(f.runtime.isPaused).toBe(false);
		expect(f.runtime.isBossPaused).toBe(false);
		expect(f.runtime.currentBossFault).toBeUndefined();
	} finally {
		dispose(f);
	}
});

it("extension: boss 429/network error auto-pauses active members (not Esc or retried errors), and /steward resume wakes both members and boss", async () => {
	type Handler = (...args: unknown[]) => unknown;
	const { dir, paths, team } = freshProject("boss-auto-pause");
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "core" }]);
	saveTeam(paths, team);

	const captured: StewardRuntime[] = [];
	const origStart = StewardRuntime.prototype.start;
	StewardRuntime.prototype.start = function patchedStart(...args) {
		captured.push(this);
		return origStart.apply(this, args);
	};

	const handlers = new Map<string, Handler>();
	const commands = new Map<string, { handler: Handler }>();
	const sentMessages: Array<{ msg: Record<string, unknown>; opts?: Record<string, unknown> }> = [];
	const notifications: Array<{ text: string; level: string }> = [];
	let abortedBossCalls = 0;
	let bossIdle = true;

	const pi = {
		on: (name: string, fn: Handler) => {
			handlers.set(name, fn);
		},
		registerCommand: (name: string, spec: { handler: Handler }) => {
			commands.set(name, spec);
		},
		registerTool: () => {},
		getCommands: () => [],
		getAllTools: () => [],
		getActiveTools: () => [],
		setActiveTools: () => {},
		appendEntry: () => {},
		sendUserMessage: () => {},
		sendMessage: (msg: Record<string, unknown>, opts?: Record<string, unknown>) => {
			sentMessages.push({ msg, opts });
		},
	};
	const ctx = {
		cwd: dir,
		hasUI: true,
		mode: "tui",
		isIdle: () => bossIdle,
		hasPendingMessages: () => false,
		abort: () => {
			abortedBossCalls += 1;
		},
		ui: {
			notify: (text: string, level = "info") => {
				notifications.push({ text, level });
			},
			confirm: async () => true,
			setWidget: () => {},
			getEditorComponent: () => undefined,
			setEditorComponent: () => {},
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
		},
		sessionManager: {
			getSessionId: () => "sess-boss-fault",
			getEntries: () => [],
		},
	};

	try {
		installSteward(pi as unknown as Parameters<typeof installSteward>[0]);
		const stewardCmd = commands.get("steward")?.handler;
		expect(stewardCmd).toBeDefined();
		await stewardCmd?.("status", ctx);
		const rt = captured[0];
		expect(rt).toBeDefined();
		if (!rt) throw new Error("runtime not started");
		rt.pool.abort = async () => {};
		rt.pool.setContext = async () => {};
		rt.pool.insert = async () => "";

		const onTurnStart = handlers.get("turn_start")!;
		const onMessageEnd = handlers.get("message_end")!;
		const onSettled = handlers.get("agent_settled")!;

		// 1) User Esc abort must NOT auto-pause working members.
		rt.tracker.begin("w1");
		onTurnStart({}, ctx);
		onMessageEnd({ message: { role: "assistant", stopReason: "aborted" } }, ctx);
		await onSettled({ aborted: true }, ctx);
		expect(rt.isPaused).toBe(false);
		expect(rt.currentBossFault).toBeUndefined();

		// 2) Transient 429 succeeded on Pi's auto-retry (final message_end has stopReason: "stop") must NOT pause.
		onTurnStart({}, ctx);
		onMessageEnd({ message: { role: "assistant", stopReason: "error", errorMessage: "429 Too Many Requests" } }, ctx);
		onMessageEnd({ message: { role: "assistant", stopReason: "stop" } }, ctx);
		await onSettled({ aborted: false }, ctx);
		expect(rt.isPaused).toBe(false);
		expect(rt.currentBossFault).toBeUndefined();

		// 3) Exhausted 429 error while w1 is running -> auto-pauses both w1 and boss, and suppresses immediate followUp re-wake.
		onTurnStart({}, ctx);
		onMessageEnd({ message: { role: "assistant", stopReason: "error", errorMessage: "429 Too Many Requests" } }, ctx);
		await onSettled({ aborted: false }, ctx);
		expect(rt.isPaused).toBe(true);
		expect(rt.isBossPaused).toBe(true);
		expect(rt.currentBossFault?.kind).toBe("rate_limit");
		expect(notifications.some((n) => n.level === "warning" && n.text.includes("429") && n.text.includes("/steward resume"))).toBe(true);

		// 4) /steward resume wakes both w1 and boss, clearing bossFault.
		sentMessages.length = 0;
		await stewardCmd?.("resume", ctx);
		expect(rt.isPaused).toBe(false);
		expect(rt.isBossPaused).toBe(false);
		expect(rt.currentBossFault).toBeUndefined();
		expect(
			sentMessages.some(
				(entry) =>
					entry.msg.customType === "steward-resume" &&
					String(entry.msg.content).includes("429 rate limit") &&
					entry.opts?.triggerTurn === true,
			),
			`expected /steward resume to wake boss, got: ${JSON.stringify(sentMessages)}`,
		).toBe(true);

		// 5) Boss error when the team is completely idle records bossFault without locking into paused state, and clears on next turn_start.
		rt.tracker.finish("w1");
		onTurnStart({}, ctx);
		onMessageEnd({ message: { role: "assistant", stopReason: "error", errorMessage: "fetch failed: ECONNRESET" } }, ctx);
		await onSettled({ aborted: false }, ctx);
		expect(rt.isPaused).toBe(false);
		expect(rt.currentBossFault?.kind).toBe("network");
		onTurnStart({}, ctx);
		expect(rt.currentBossFault).toBeUndefined();

		// 6) Manual /steward pause while boss is running aborts boss and pauses boss too, and /steward resume wakes boss back up.
		bossIdle = false;
		abortedBossCalls = 0;
		await stewardCmd?.("pause hold on", ctx);
		expect(abortedBossCalls).toBe(1);
		expect(rt.isPaused).toBe(true);
		expect(rt.isBossPaused).toBe(true);

		bossIdle = true;
		sentMessages.length = 0;
		await stewardCmd?.("resume", ctx);
		expect(rt.isPaused).toBe(false);
		expect(rt.isBossPaused).toBe(false);
		expect(sentMessages.some((entry) => entry.msg.customType === "steward-resume" && entry.opts?.triggerTurn === true)).toBe(true);
	} finally {
		StewardRuntime.prototype.start = origStart;
		for (const rt of captured) rt.stop();
	}
});
