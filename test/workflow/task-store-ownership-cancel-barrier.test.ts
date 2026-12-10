/**
 * Domain B (`task-ledger-persist`): ownership checks, cancellation and cross-level receipts.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import {
	extractTaskGoal,
	formatTaskBrief,
	makeStoredBrief,
	mergeTaskBrief,
	parseTaskBrief,
	toStoredBrief,
} from "../../src/workflow/brief.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger, TaskStore } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	appendLedger,
	buildTeam,
	doneOutcome,
	fenceSyncMemberContext,
	ledgerBytes,
	liveRoundPending,
	observeDelivery,
	okResult,
	runtimeInternals,
	sameBytes,
	seedLedger,
	stubPool,
} from "./_ledger-fixture.ts";

it('task-ledger-persist/E33-Cross-await misdelivery (original round running + real cancel): during barrier another finishTask(cancelled) deletes row → zero delivery, ok:false "was not sent"', async () => {
	const fixture = freshProject("ledger-cancel-live-round");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-cancel-live-round",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const taskId = "t-20261204010000-cancel-live-round";
	// The original turn is still running: the ledger says `pending_review` plus a started live run, and the in-memory pending entry is already `dirReady`.
	// A rework goes through R3 → `decideDelivery` decides `join` (the body should have been steered into that turn); the delivery point sits after `await syncMemberContext`.
	// The original turn runs in **another foreground** session (the real shape of "this foreground cannot abort it"),
	// so `run.sessionId` must be that foreground's session for the other foreground's `finishTask(cancelled)` to go through.
	const seededRun = {
		sessionId: "sess-other-frontend-e33",
		sender: "boss",
		generation: 1,
		acceptedAt: 1700000000000,
		started: { at: 1700000001000 },
		priorReportKey: "k-e33",
	};
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: `Body for ${taskId}`,
			state: "pending_review",
			reportedDone: true,
			reportPath: reportFile(fixture.paths, taskId),
			createdAt: 1,
			generation: 1,
			run: JSON.parse(JSON.stringify(seededRun)),
		},
	]);
	rt.tasks.reloadAssignedTasks();
	const pendingEntry = liveRoundPending(taskId, undefined, {
		generation: 1,
		dirReady: true,
		prompt: "[talk from boss]\nfirst rejection",
	});
	rt.pending.set(taskId, pendingEntry);
	const other = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-other-frontend-e33",
			deliverToBoss: () => {},
		}),
	);
	stubPool(other);
	const fence = fenceSyncMemberContext(rt);
	try {
		const text = `Bounce back: ${taskId} original turn still running, add a constraint`;
		const talk = rt.reworkTask("boss", taskId, text);
		await fence.entered;
		// A real settle entry point (another foreground): cancellation deletes the ledger row first, while `plan.pending` is a fresh object built by this talk,
		// so that `cancellation` is unreachable — only an authoritative re-read before delivery can see it.
		const cancelled = await other.finishTask("boss", taskId, {
			outcome: "cancelled",
		});
		expect(
			cancelled.ok,
			`Precondition: another host's cancel must succeed: ${JSON.stringify(cancelled)}`,
		).toBeTruthy();
		expect(
			!readTaskLedger(fixture.paths).has(taskId),
			"Precondition: cancellation must delete the ledger row first",
		).toBeTruthy();
		fence.release();
		const result = await talk;
		expect(
			!result.ok,
			`After cancel this talk must not report success: ${JSON.stringify(result)}`,
		).toBeTruthy();
		expect(
			result.message.includes(taskId),
			`The failure message must include taskId: ${result.message}`,
		).toBeTruthy();
		expect(
			result.message.includes("was not sent"),
			`The failure message must clearly state that it was not sent: ${result.message}`,
		).toBeTruthy();
		const talkInserts = observations.inserts.filter((item) =>
			item.text?.includes("add a constraint"),
		);
		expect(
			talkInserts.length,
			`Must not deliver any if the ledger row is deleted: ${JSON.stringify(talkInserts.map((i) => i.name))}`,
		).toBe(0);
		expect(
			observations.announced.length,
			"After cancellation, must not send a registered receipt to boss",
		).toBe(0);
		expect(
			!rt.concurrentTasks.has(taskId),
			"Must not attach concurrentTasks after pre-delivery review fails",
		).toBeTruthy();
		expect(
			!rt.taskPromises.has(taskId),
			"Must not start a new round chain after pre-delivery review fails",
		).toBeTruthy();
		expect(
			rt.pending.get(taskId),
			"The pending entry of a live turn must not be replaced/removed",
		).toBe(pendingEntry);
		expect(
			!readTaskLedger(fixture.paths).has(taskId),
			"A finished line must not be revived in the ledger",
		).toBeTruthy();
	} finally {
		fence.release();
		await other.stopAndWait();
		other.stop();
		await rt.stopAndWait();
		rt.stop();
	}
});
it('task-ledger-persist/E34-Cross-await misdelivery (busy supervisor + real finish): during barrier another finishTask(done) deletes row → zero delivery, ok:false "was not sent"', async () => {
	const fixture = freshProject("ledger-done-busy-supervisor");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-done-busy-supervisor",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	// The manager holds an in-flight queue => non-isolated rework takes the "insert one to drive that round" branch (concurrentTasks is attached only after the insert).
	const headGate = Promise.withResolvers();
	let runs = 0;
	rt.pool.runTask = async () => {
		runs += 1;
		await headGate.promise;
		return doneOutcome("Done");
	};
	const taskId = "t-20261204010000-done-busy-supervisor";
	const other = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-other-frontend-e34",
			deliverToBoss: () => {},
		}),
	);
	stubPool(other);
	const fence = fenceSyncMemberContext(rt);
	try {
		await rt.insert("m_fix", "The one that ran first", {
			taskId: "t-20261204010000-head-e34",
		});
		expect(
			rt.taskQueues.has("m_fix"),
			"Precondition: the supervisor must have an in-flight queue",
		).toBeTruthy();
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "m_fix",
				assigner: "boss",
				assignerLabel: "boss",
				text: `Body for ${taskId}`,
				state: "pending_review",
				reportedDone: true,
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 2,
				generation: 1,
			},
		]);
		rt.tasks.reloadAssignedTasks();
		observations.inserts.length = 0;
		const text = `Bounce back: ${taskId} add assertions`;
		const talk = rt.reworkTask("boss", taskId, text);
		await fence.entered;
		// Another foreground settles directly: `done` does not abort the round, so the cancellation signal is unreliable on this path — only the pre-delivery re-read can catch it.
		const finished = await other.finishTask("boss", taskId, {
			outcome: "done",
		});
		expect(
			finished.ok,
			`Precondition: another host's finish must succeed: ${JSON.stringify(finished)}`,
		).toBeTruthy();
		expect(
			!readTaskLedger(fixture.paths).has(taskId),
			"Precondition: finish must delete the ledger row first",
		).toBeTruthy();
		fence.release();
		const result = await talk;
		expect(
			!result.ok,
			`After finishing, this talk must not report success: ${JSON.stringify(result)}`,
		).toBeTruthy();
		expect(
			result.message.includes(taskId),
			`The failure message must include taskId: ${result.message}`,
		).toBeTruthy();
		expect(
			result.message.includes("was not sent"),
			`The failure message must clearly state that it was not sent: ${result.message}`,
		).toBeTruthy();
		const talkInserts = observations.inserts.filter((item) =>
			item.text?.includes("add an assertion"),
		);
		expect(
			talkInserts.length,
			`Must not deliver any if the ledger row is deleted: ${JSON.stringify(talkInserts.map((i) => i.name))}`,
		).toBe(0);
		expect(
			!rt.concurrentTasks.has(taskId),
			"Must not attach concurrentTasks after pre-delivery review fails",
		).toBeTruthy();
		expect(
			!rt.pending.has(taskId),
			"Must not re-attach pending after pre-delivery review fails",
		).toBeTruthy();
		expect(runs, `Rework must not start another round: runs=${runs}`).toBe(1);
	} finally {
		headGate.resolve();
		fence.release();
		await other.stopAndWait();
		other.stop();
		await rt.stopAndWait();
		rt.stop();
	}
});
it('task-ledger-persist/E35-Authoritative read failure before delivery: ledger corrupted during barrier → fail closed, zero delivery, ok:false "ledger read failed" "was not sent"', async () => {
	const fixture = freshProject("ledger-predeliver-read-fail");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-predeliver-read-fail",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const headGate = Promise.withResolvers();
	rt.pool.runTask = async () => {
		await headGate.promise;
		return doneOutcome("Done");
	};
	const taskId = "t-20261204010000-predeliver-read-fail";
	const fence = fenceSyncMemberContext(rt);
	try {
		await rt.insert("m_fix", "The one that ran first", {
			taskId: "t-20261204010000-head-e35",
		});
		expect(
			rt.taskQueues.has("m_fix"),
			"Precondition: the supervisor must have an in-flight queue",
		).toBeTruthy();
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "m_fix",
				assigner: "boss",
				assignerLabel: "boss",
				text: `Body for ${taskId}`,
				state: "pending_review",
				reportedDone: true,
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 2,
				generation: 1,
			},
		]);
		rt.tasks.reloadAssignedTasks();
		observations.inserts.length = 0;
		const talk = rt.reworkTask(
			"boss",
			taskId,
			`Bounce back: ${taskId} add assertions`,
		);
		await fence.entered;
		// The ledger is corrupted during the barrier: the snapshot taken at activation is stale, so this pre-delivery re-read must observe "cannot read" and fail closed.
		const good = readFileSync(fixture.paths.tasks);
		writeFileSync(fixture.paths.tasks, good.subarray(0, good.length - 40));
		const broken = ledgerBytes(fixture.paths);
		fence.release();
		const result = await talk;
		expect(
			!result.ok,
			`Must not report success if the authoritative row cannot be read: ${JSON.stringify(result)}`,
		).toBeTruthy();
		expect(
			result.message.includes(taskId),
			`The failure message must include taskId: ${result.message}`,
		).toBeTruthy();
		expect(
			result.message.includes("ledger read failed"),
			`The failure message must clearly state the read failure: ${result.message}`,
		).toBeTruthy();
		expect(
			result.message.includes("was not sent"),
			`The failure message must clearly state that it was not sent: ${result.message}`,
		).toBeTruthy();
		expect(
			observations.inserts.filter((item) =>
				item.text?.includes("add an assertion"),
			).length,
			`Must not deliver any on read failure: ${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBe(0);
		expect(
			!rt.concurrentTasks.has(taskId),
			"A read failure must not attach concurrentTasks",
		).toBeTruthy();
		expect(
			!rt.pending.has(taskId),
			"A read failure must not re-attach pending",
		).toBeTruthy();
		expect(
			sameBytes(broken, ledgerBytes(fixture.paths)),
			"A read failure must not alter the ledger bytes",
		).toBeTruthy();
	} finally {
		headGate.resolve();
		fence.release();
		await rt.stopAndWait();
		rt.stop();
	}
});
// ---------------------------------------------------------------- E. contract-field merging and the brief boundary

it("task-ledger-persist/E1-Contract merge: real format→merge round-trip preserves unchanged fields (multi-line context blank lines/indentation/[start continuation, paths with commas, boundaries, verify)", async () => {
	// Input only goes through the real entry point `formatTaskBrief`; contract lines are never hand-written, since hand-made text silently diverges from the assembled output.
	const brief = {
		files: ["src/a,b.ts", "src/login.ts:12"],
		context:
			"Confirmed that the second branch in the callback re-enters\n\n[Repro] node scripts/unit/login.mjs\n  second indented continuation line\n<preserve> starts with angle bracket",
		boundaries: ["Do not modify src/tui", "Do not touch public signatures"],
		verify: "pnpm unit\n  --filter login",
	};
	const original = formatTaskBrief(
		"Fix the infinite loop in the login callback",
		brief,
	);
	const parsed = parseTaskBrief(original);
	expect(
		parsed.goal,
		`goal must be extracted verbatim: ${JSON.stringify(parsed.goal)}`,
	).toBe("Fix the infinite loop in the login callback");
	expect(
		parsed.brief.context,
		`context continuation lines must be preserved verbatim (blank lines/indentation/starting with [):\n${JSON.stringify(parsed.brief.context)}`,
	).toBe(brief.context);
	expect(
		parsed.brief.verify,
		`verify continuation lines must be preserved: ${JSON.stringify(parsed.brief.verify)}`,
	).toBe(brief.verify);
	expect(
		JSON.stringify(parsed.brief.files),
		`A path containing a comma must not be split into two: ${JSON.stringify(parsed.brief.files)}`,
	).toBe(JSON.stringify(brief.files));
	expect(
		JSON.stringify(parsed.brief.boundaries),
		`boundaries must be restored item by item: ${JSON.stringify(parsed.brief.boundaries)}`,
	).toBe(JSON.stringify(brief.boundaries));

	// Real-entry semantics: only goal changes, every other field stays byte-identical.
	const merged = mergeTaskBrief(original, {
		goal: "Fix the infinite loop in the login callback (including the SSO branch)",
	});
	expect(
		merged.text.startsWith(
			"Fix the infinite loop in the login callback (including the SSO branch)\n",
		),
		`goal must be updated:\n${merged.text}`,
	).toBeTruthy();
	const reparsed = parseTaskBrief(merged.text);
	expect(
		reparsed.brief.context === brief.context &&
			reparsed.brief.verify === brief.verify &&
			JSON.stringify(reparsed.brief.files) === JSON.stringify(brief.files) &&
			JSON.stringify(reparsed.brief.boundaries) ===
				JSON.stringify(brief.boundaries),
		`When only goal changes unmodified contract fields must be fully preserved:\n${merged.text}`,
	).toBeTruthy();
	// Idempotent: parsing the merged result and re-assembling must return the same bytes, or the next update_task loses data a second time.
	expect(
		formatTaskBrief(reparsed.goal, reparsed.brief),
		`Re-parsing after merge must be stable:\n${merged.text}\n---\n${formatTaskBrief(reparsed.goal, reparsed.brief)}`,
	).toBe(merged.text);

	// The persisted contract is validated as unknown input: hand-edited tasks.json has contained `boundaries: {}` / `[1]`,
	// and throwing while reading/updating boundaries would turn a whole update_task into an error, so types must not be trusted via `.map`/`.trim`.
	expect(
		toStoredBrief({ boundaries: {} }),
		`non-array boundaries must not throw: ${JSON.stringify(toStoredBrief({ boundaries: {} }))}`,
	).toBe(undefined);
	expect(
		JSON.stringify(
			toStoredBrief({
				boundaries: [1],
				files: [1, "a.ts"],
				context: 42,
				verify: null,
			}),
		),
		`non-string entries must be filtered out rather than throw: ${JSON.stringify(toStoredBrief({ boundaries: [1], files: [1, "a.ts"], context: 42, verify: null }))}`,
	).toBe(JSON.stringify({ files: ["a.ts"] }));
	expect(
		toStoredBrief("oops") === undefined && toStoredBrief([1]) === undefined,
		"Non-object input must not throw",
	).toBeTruthy();

	// Raw goal text goes into the structured contract: goals may carry their own newlines and `- verify:`-style lines, body parsing stops at the first line,
	// and changing another field locally must carry `brief.goal` back verbatim (including orders with no optional entry at all).
	const trickyGoal =
		"Migration export pipeline\n- verify: manually check the export sample\nand keep this note";
	const noOptional = makeStoredBrief(trickyGoal, undefined);
	expect(
		noOptional.goal,
		`Must store goal even without optional fields: ${JSON.stringify(noOptional)}`,
	).toBe(trickyGoal);
	const trickyText = formatTaskBrief(trickyGoal, undefined);
	const trickyMerged = mergeTaskBrief(
		trickyText,
		{ context: "add some background" },
		noOptional,
	);
	expect(
		trickyMerged.text.startsWith(`${trickyGoal}\n`),
		`When only context changes goal must be fully preserved:\n${trickyMerged.text}`,
	).toBeTruthy();
	expect(
		trickyMerged.brief.goal,
		`The goal in the write-back contract must be unchanged: ${JSON.stringify(trickyMerged.brief.goal)}`,
	).toBe(trickyGoal);
	expect(
		trickyMerged.brief.context,
		"New fields should be written into the contract",
	).toBe("add some background");

	// Legacy `[dispatch contract]` / `<steward-map>` sections: the whole section belongs to the contract, never to goal, and legacy Chinese field names are not read as new fields.
	const oldStyle =
		"Old body\n[派活契约]\n- Entry path: src/x.ts\n\n<steward-map>\nsrc/x.ts\n\tts\n</steward-map>";
	const oldParsed = parseTaskBrief(oldStyle);
	expect(
		oldParsed.goal,
		`Legacy contract section must be stripped entirely: ${JSON.stringify(oldParsed.goal)}`,
	).toBe("Old body");
	expect(
		Object.keys(oldParsed.brief).length,
		`Legacy field names must not be misread as new fields: ${JSON.stringify(oldParsed.brief)}`,
	).toBe(0);
	expect(
		extractTaskGoal(oldStyle),
		`Legacy [dispatch contract] section must be stripped entirely (extractTaskGoal): ${JSON.stringify(extractTaskGoal(oldStyle))}`,
	).toBe("Old body");
});
it("task-ledger-persist/E2-Real entry: boss revises pending_review task dispatched by minister—ledger flips active and does not mistakenly affect others' pending-review tasks", async () => {
	const fixture = freshProject("ledger-rework-manager");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({ cwd: fixture.dir, deliverToBoss: () => {} }),
	);
	stubPool(rt);
	try {
		await rt.createTask("boss", "Root task");
		const managerTask = await rt.createTask(
			"w1",
			"task Lao Zhou dispatched to w1",
			"m_fix",
		);
		const managerTask2 = await rt.createTask(
			"w1",
			"second task Lao Zhou dispatched to w1",
			"m_fix",
		);
		await rt.settlePending(3000);
		for (const id of [managerTask.taskId, managerTask2.taskId]) {
			expect(
				readTaskLedger(fixture.paths).get(id)?.state,
				"Precondition: the order dispatched by the minister first enters pending_review",
			).toBe("pending_review");
		}
		// A plain talk where boss names no order is just conversation: it must not flip a manager-dispatched order to active as a side effect.
		const chatted = await rt.sendTalk(
			"boss",
			"w1",
			"By the way, ask about progress",
		);
		expect(
			chatted.ok,
			`Ordinary talk must be delivered normally: ${JSON.stringify(chatted)}`,
		).toBeTruthy();
		for (const id of [managerTask.taskId, managerTask2.taskId]) {
			expect(
				readTaskLedger(fixture.paths).get(id)?.state,
				`Ordinary talk must not silently reactivate others' tasks: ${JSON.stringify(readTaskLedger(fixture.paths).get(id))}`,
			).toBe("pending_review");
		}
		// The old implementation only accepted "the dispatcher itself is the sender of this talk", so when boss explicitly names a manager's order for revision, that order's ledger stayed pending_review,
		// while the fallback branch flipped another awaiting-review order in the list to active (delivering the body to the wrong order).
		const updated = await rt.updateTask("boss", managerTask.taskId, {
			goal: "Revised goal",
		});
		expect(
			updated.ok,
			`boss must be able to revise orders dispatched by the minister: ${JSON.stringify(updated)}`,
		).toBeTruthy();
		const ledger = readTaskLedger(fixture.paths);
		expect(
			ledger.get(managerTask.taskId)?.state,
			`The named task must be reactivated to active: ${JSON.stringify(ledger.get(managerTask.taskId))}`,
		).toBe("active");
		expect(
			ledger.get(managerTask.taskId)?.text.startsWith("Revised goal"),
			`goal must be written to the target order: ${ledger.get(managerTask.taskId)?.text}`,
		).toBeTruthy();
		expect(
			ledger.get(managerTask2.taskId)?.state,
			`Unrelated pending-acceptance order must not be reactivated: ${JSON.stringify(ledger.get(managerTask2.taskId))}`,
		).toBe("pending_review");
		expect(
			ledger.get(managerTask2.taskId)?.text,
			`Unrelated task body must not be rewritten: ${ledger.get(managerTask2.taskId)?.text}`,
		).toBe("second task Lao Zhou dispatched to w1");
		expect(
			okResult(updated, "update_task must succeed").reactivated,
			`receipt must state on successful reactivation: ${JSON.stringify(updated)}`,
		).toBe(true);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/F1-Ledger body boundary: records with missing/non-string text are closed at read boundary; currentTask/get_task do not throw", async () => {
	const fixture = freshProject("ledger-bad-text");
	buildTeam(fixture);
	const base = {
		target: "boss",
		assigner: "boss",
		assignerLabel: "boss",
		state: "active",
		createdAt: 1,
		generation: 1,
	};
	const brokenId = "t-20261203120000-bad-text";
	const numericId = "t-20261203120000-numeric-text";
	// Persist an "externally corrupted" ledger directly: one row without text, one whose text is a number.
	writeFileSync(
		fixture.paths.tasks,
		JSON.stringify({
			version: 2,
			tasks: [
				{
					taskId: brokenId,
					...base,
					reportPath: reportFile(fixture.paths, brokenId),
				},
				{
					taskId: numericId,
					...base,
					text: 42,
					reportPath: reportFile(fixture.paths, numericId),
				},
			],
		}),
	);
	const rt = runtimeInternals(
		new StewardRuntime({ cwd: fixture.dir, deliverToBoss: () => {} }),
	);
	stubPool(rt);
	try {
		const ledger = readTaskLedger(fixture.paths);
		expect(
			ledger.get(brokenId)?.text,
			`Missing text must be normalized to an empty string at the read boundary: ${JSON.stringify(ledger.get(brokenId)?.text)}`,
		).toBe("");
		expect(
			ledger.get(numericId)?.text,
			`non-string text must be converted to string at the read boundary: ${JSON.stringify(ledger.get(numericId)?.text)}`,
		).toBe("42");
		// Real entries: both are callers of `extractTaskGoal`, which the old implementation hit with a TypeError.
		expect(
			typeof rt.currentTask,
			`currentTask must not throw: ${rt.currentTask}`,
		).toBe("string");
		const text = rt.getTaskText();
		expect(
			typeof text === "string" && text.includes(brokenId),
			`get_task must not throw: ${text.slice(0, 200)}`,
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/I7-After temporary read failure, ordinary reload with same stat must retry and recover new ledger", async (ctx) => {
	if (process.platform === "win32")
		ctx.skip("chmod on Windows does not produce a portable read failure");
	if (process.getuid?.() === 0)
		ctx.skip("revoking read permission under root does not produce EACCES");
	const fixture = freshProject("ledger-reload-retry");
	const makeRecord = (taskId: string, text: string) => ({
		taskId,
		target: "boss",
		assigner: "boss",
		assignerLabel: "boss",
		text,
		state: "active",
		reportPath: reportFile(fixture.paths, taskId),
		createdAt: 1,
		generation: 1,
	});
	seedLedger(fixture.paths, [makeRecord("t-old", "Old ledger")]);
	const store = new TaskStore(fixture.paths);
	store.reload();
	expect(
		store.records.has("t-old"),
		"Precondition: the first ordinary reload should read the old ledger",
	).toBeTruthy();

	// Swap in a new ledger on disk (new inode/mtime/size) but revoke read permission first: stat still succeeds, the read fails.
	seedLedger(fixture.paths, [makeRecord("t-new", "New ledger after recovery")]);
	chmodSync(fixture.paths.tasks, 0o000);
	try {
		store.reload();
		expect(
			store.records.has("t-old") && !store.records.has("t-new"),
			`Read failure must preserve known in-memory state, not clear it: ${JSON.stringify([...store.records.keys()])}`,
		).toBeTruthy();
	} finally {
		chmodSync(fixture.paths.tasks, 0o644);
	}
	// Restoring permission does not change statKey; a normal reload must retry instead of hitting the key left behind by the failure.
	store.reload();
	expect(
		store.records.has("t-new") && !store.records.has("t-old"),
		`A normal reload with the same stat must re-read from disk and see the new ledger: ${JSON.stringify([...store.records.keys()])}`,
	).toBeTruthy();
	store.reload();
	expect(
		store.records.has("t-new"),
		"The immediately following ordinary reload must not lose content",
	).toBeTruthy();
});
