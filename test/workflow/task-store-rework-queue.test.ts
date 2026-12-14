/**
 * Domain B (`task-ledger-persist`): rework enqueueing, queue-tail merging and isolated dir switching.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import { reportFile, stewardPaths } from "../../src/project/paths.ts";
import type { TaskOutcome } from "../../src/rack/host.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import {
	readTaskLedger,
	TaskStore,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import type {
	InterceptRecord,
	LedgerRow,
	ObservedAnnouncement,
	VizEvent,
} from "./_ledger-fixture.ts";
import {
	appendLedger,
	assertTalkDelivered,
	breakLedgerWrite,
	buildTeam,
	doneOutcome,
	expectDefined,
	freshGitProject,
	holdLockElsewhere,
	ledgerBytes,
	ledgerIds,
	NO_RETRY,
	noopRow,
	observeDelivery,
	runOf,
	runtimeInternals,
	sameBytes,
	seedLedger,
	stubPool,
} from "./_ledger-fixture.ts";

it('task-ledger-persist/I5-Success path regression: when registration persisted, header still "Submit for acceptance", body has no unregistered note, settlesTask=true', async () => {
	const fixture = freshProject("ledger-report-settled");
	buildTeam(fixture);
	const taskId = "t-20261203141000-report-settled";
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "Normal submit report",
			state: "active",
			reportPath: reportFile(fixture.paths, taskId),
			createdAt: 1,
			generation: 1,
			run: {
				sender: "w1",
				generation: 1,
				sessionId: "sess-report-settled",
				acceptedAt: Date.now(),
			},
		},
	]);
	const warnings: string[] = [];
	const announced: ObservedAnnouncement[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-report-settled",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	rt.delivery.announceToBoss = (text, urgent, opts) => {
		announced.push({ text, urgent, opts });
		// The stub records instead of routing; report "routed" so marker-settling callers behave like the durable queue path.
		return true;
	};
	const member = expectDefined(
		rt.team.members.w1,
		"Precondition: member must exist",
	);
	try {
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			reportKind: "done",
			escalate: false,
			taskId,
			text: "I5 normal submit report body",
		});
		expect(
			announced.length,
			`Boss side must receive exactly one message: ${JSON.stringify(announced)}`,
		).toBe(1);
		const { text, opts } = expectDefined(
			announced[0],
			"Precondition: boss must receive one message",
		);
		expect(
			text.includes("submitted for acceptance to boss"),
			`Success path header must still be "Submit for acceptance": ${text}`,
		).toBeTruthy();
		expect(
			text.includes("finish_task({ taskId:") && text.includes(taskId),
			`Success path must have doneHint: ${text}`,
		).toBeTruthy();
		expect(
			!text.includes("not settled") &&
				!text.includes("Body is only the delivered content"),
			`Success path must not add a single character: ${text}`,
		).toBeTruthy();
		expect(
			opts?.settlesTask,
			`Success path must settlesTask=true: ${JSON.stringify(opts)}`,
		).toBe(true);
		expect(
			readTaskLedger(fixture.paths).get(taskId)?.state,
			"Registration must actually persist",
		).toBe("pending_review");
		expect(
			!warnings.some(
				(w) => w.includes("Unregistered") || w.includes("not settled"),
			),
			`Success path must not warn: ${JSON.stringify(warnings)}`,
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/F1-Self-check: TaskStore direct lock-busy degradation does not replay callback (callback can only execute once on the successful attempt)", async () => {
	const fixture = freshProject("ledger-store-once");
	const paths = stewardPaths(fixture.dir);
	// Write one real order first so the store's initial in-memory state is not empty.
	seedLedger(paths, [
		{
			taskId: "t-seed",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "seed",
			state: "active",
			reportPath: reportFile(paths, "t-seed"),
			createdAt: 1,
		},
	]);
	let calls = 0;
	const warnings: string[] = [];
	const store = new TaskStore(paths, {
		retry: NO_RETRY,
		onUnpersisted: (message) => warnings.push(message),
	});
	store.load();
	const lock = await holdLockElsewhere(paths);
	expect(
		lock.ok,
		"Precondition: the child process must actually hold the project lock",
	).toBeTruthy();
	try {
		store.mutate((tasks, markDirty) => {
			calls += 1;
			tasks.delete("t-seed");
			markDirty();
			return "done";
		});
		expect(
			calls,
			`callback must not execute even once when lock is busy: ${calls}`,
		).toBe(0);
		expect(
			store.records.has("t-seed"),
			"On lock busy degradation memory must not advance",
		).toBeTruthy();
		expect(
			readTaskLedger(paths).has("t-seed"),
			"On lock busy degradation disk must not advance",
		).toBeTruthy();
		expect(
			warnings.some((text) => text.includes("nothing was persisted this time")),
			`Must warn not persisted: ${JSON.stringify(warnings)}`,
		).toBeTruthy();
	} finally {
		await lock.release();
	}
	// After releasing the lock the next mutate runs once and persists; memory and disk converge.
	store.mutate((tasks, markDirty) => {
		calls += 1;
		tasks.delete("t-seed");
		markDirty();
	});
	expect(
		calls,
		`callback must execute exactly once after lock release: ${calls}`,
	).toBe(1);
	expect(
		!readTaskLedger(paths).has("t-seed"),
		"After the lock is released the deletion must be persisted",
	).toBeTruthy();
	expect(
		!store.records.has("t-seed"),
		"Memory must be consistent with disk",
	).toBeTruthy();
	// Reload immediately: it still reads the disk state (no ghost task, and no erasure that cannot be rolled back).
	store.reload(true);
	expect(
		!store.records.has("t-seed") && readTaskLedger(paths).size === 0,
		"memory and disk consistent after reload",
	).toBeTruthy();
});
// ---------------------------------------------------------------- D4/D5. rework under a real write failure (isolated / non-isolated)

it("task-ledger-persist/D4-Isolated rework real write failure: talk explicitly fails, does not switch worktree nor start round, after recovery retry with same taskId persists and delivers", async () => {
	const fixture = freshGitProject("ledger-rework-writefail-wt");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-writefail-wt",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const prompts: string[] = [];
	let runs = 0;
	rt.pool.runTask = async (_name, prompt) => {
		runs += 1;
		prompts.push(prompt);
		return doneOutcome("Done");
	};
	observations.prompts = prompts;
	try {
		const created = await rt.createTask(
			"w1",
			"Isolated rework write failure",
			undefined,
			undefined,
			{
				isolate: true,
			},
		);
		const taskId = created.taskId;
		await rt.settlePending(5000);
		expect(
			readTaskLedger(fixture.paths).get(taskId)?.state,
			"Precondition: enter pending_review first",
		).toBe("pending_review");
		const wtRec = expectDefined(
			rt.worktreeOf(taskId),
			"Precondition: wtRec must exist",
		);
		expect(
			wtRec !== undefined && existsSync(wtRec.path),
			`Precondition: isolated task must have a real worktree (otherwise cannot reach rework path switching back to worktree): ${JSON.stringify(wtRec)}`,
		).toBeTruthy();
		const runsBefore = runs;
		const before = ledgerBytes(fixture.paths);
		const cleanup = breakLedgerWrite(fixture.paths);
		try {
			const talk = await rt.reworkTask(
				"boss",
				taskId,
				`Bounce back: ${taskId} please continue revising`,
			);
			expect(
				!talk.ok,
				`on write failure, rework must fail explicitly: ${JSON.stringify(talk)}`,
			).toBeTruthy();
			expect(
				talk.message.includes(taskId) &&
					talk.message.includes("ledger was not persisted"),
				`The failure message must include taskId and "ledger not persisted": ${talk.message}`,
			).toBeTruthy();
			expect(
				observations.inserts.length,
				`When not persisted, not a single message may be delivered: ${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			).toBe(0);
			expect(
				runs,
				`When not persisted, must not start a rework round: runs ${runsBefore} → ${runs}`,
			).toBe(runsBefore);
			expect(
				!rt.pending.has(taskId),
				"Must not hold an in-memory pending when not persisted (otherwise unpersisted rework is queued)",
			).toBeTruthy();
			expect(
				sameBytes(ledgerBytes(fixture.paths), before),
				"Ledger bytes must not change at all when persist fails",
			).toBeTruthy();
			expect(
				readTaskLedger(fixture.paths).get(taskId)?.state,
				"Status on disk must not be advanced",
			).toBe("pending_review");
		} finally {
			cleanup();
		}
		// Only a retry of the same taskId after recovery may rework.
		const again = await rt.reworkTask(
			"boss",
			taskId,
			`Bounce back: ${taskId} please continue revising (restored)`,
		);
		expect(
			again.ok,
			`After restore rework must succeed: ${JSON.stringify(again)}`,
		).toBeTruthy();
		const ledged = readTaskLedger(fixture.paths).get(taskId);
		expect(
			ledged?.state,
			`Rework must persist as active: ${JSON.stringify(ledged)}`,
		).toBe("active");
		expect(
			ledged?.run?.reworkWorktree?.path,
			`Rework run snapshot must include the original worktree: ${JSON.stringify(ledged?.run)}`,
		).toBe(wtRec.path);
		expect(
			typeof ledged?.run?.priorReportKey,
			`Rework run snapshot must include priorReportKey: ${JSON.stringify(ledged?.run)}`,
		).toBe("string");
		expect(
			ledged?.run?.reworkPrompt?.includes("restored"),
			`Rework body must be persisted with the run snapshot: ${JSON.stringify(ledged?.run?.reworkPrompt)}`,
		).toBe(true);
		assertTalkDelivered(observations, "Isolated rework after recovery");
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/D5-Non-isolated rework real write failure: talk explicitly fails, no enqueue no delivery, after recovery retry with same taskId persists and delivers", async () => {
	const fixture = freshProject("ledger-rework-writefail");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-writefail",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const prompts: string[] = [];
	let runs = 0;
	rt.pool.runTask = async (_name, prompt) => {
		runs += 1;
		prompts.push(prompt);
		return doneOutcome("Done");
	};
	observations.prompts = prompts;
	try {
		const created = await rt.createTask(
			"w1",
			"Non-isolated rework write failure",
		);
		const taskId = created.taskId;
		await rt.settlePending(5000);
		expect(
			readTaskLedger(fixture.paths).get(taskId)?.state,
			"Precondition: enter pending_review first",
		).toBe("pending_review");
		const runsBefore = runs;
		const before = ledgerBytes(fixture.paths);
		const cleanup = breakLedgerWrite(fixture.paths);
		try {
			const talk = await rt.reworkTask(
				"boss",
				taskId,
				`Bounce back: ${taskId} please add tests`,
			);
			expect(
				!talk.ok,
				`on write failure, rework must fail explicitly: ${JSON.stringify(talk)}`,
			).toBeTruthy();
			expect(
				talk.message.includes(taskId) &&
					talk.message.includes("ledger was not persisted"),
				`The failure message must include taskId and "ledger not persisted": ${talk.message}`,
			).toBeTruthy();
			expect(
				observations.inserts.length,
				`When not persisted, not a single message may be delivered: ${JSON.stringify(observations.inserts.map((i) => i.name))}`,
			).toBe(0);
			expect(
				runs,
				`When not persisted, must not start a rework round: runs ${runsBefore} → ${runs}`,
			).toBe(runsBefore);
			expect(
				!rt.pending.has(taskId),
				"Must not hold an in-memory pending when not persisted",
			).toBeTruthy();
			expect(
				sameBytes(ledgerBytes(fixture.paths), before),
				"Ledger bytes must not change at all when persist fails",
			).toBeTruthy();
		} finally {
			cleanup();
		}
		const again = await rt.reworkTask(
			"boss",
			taskId,
			`Bounce back: ${taskId} please add tests (restored)`,
		);
		expect(
			again.ok,
			`After restore rework must succeed: ${JSON.stringify(again)}`,
		).toBeTruthy();
		const ledged = readTaskLedger(fixture.paths).get(taskId);
		expect(
			ledged?.state,
			`Rework must persist as active: ${JSON.stringify(ledged)}`,
		).toBe("active");
		expect(
			typeof ledged?.run?.priorReportKey,
			`Rework run snapshot must include priorReportKey: ${JSON.stringify(ledged?.run)}`,
		).toBe("string");
		expect(
			ledged?.run?.reworkPrompt?.includes("restored"),
			`Rework body must be persisted with the run snapshot: ${JSON.stringify(ledged?.run?.reworkPrompt)}`,
		).toBe(true);
		assertTalkDelivered(observations, "Non-isolated rework after recovery");
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
// ---------------------------------------------------------------- A3. race between activation and enqueue

it("task-ledger-persist/A3-race: row finished by another instance while insert waits → talk fails explicitly, never rebuilds the row, and the already-delivered one no longer says 'was not sent'", async () => {
	const fixture = freshProject("ledger-queue-race");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-queue-race",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	// The enqueue of isolated rework is already synced to the in-lock commit instant (before the first `await`), so that window only leaves the "insert to drive it" path:
	// a non-write member's queued rework inserts a row first and another foreground settles during the insert — the re-check must fail explicitly and must not rebuild the row.
	const headGate = Promise.withResolvers();
	rt.pool.runTask = async () => {
		await headGate.promise;
		return doneOutcome("Done");
	};
	const insertEntered = Promise.withResolvers();
	const insertRelease = Promise.withResolvers();
	rt.pool.insert = async (name, text) => {
		observations.inserts.push({ name, text });
		insertEntered.resolve();
		await insertRelease.promise;
		return "";
	};
	const taskId = "t-20261203130000-race-row-gone";
	try {
		await rt.insert("m_fix", "The one that ran first", {
			taskId: "t-20261203130000-race-row-gone-head",
		});
		expect(
			rt.taskQueues.has("m_fix"),
			"Precondition: the member must have an in-flight queue",
		).toBeTruthy();
		observations.inserts.length = 0;
		appendLedger(fixture.paths, [
			{
				taskId,
				target: "m_fix",
				assigner: "boss",
				assignerLabel: "boss",
				text: "race rework",
				state: "pending_review",
				reportPath: reportFile(fixture.paths, taskId),
				createdAt: 3,
				reportedDone: true,
			},
		]);
		rt.tasks.reloadAssignedTasks();
		const talk = rt.reworkTask(
			"boss",
			taskId,
			`Bounce back: ${taskId} please continue revising`,
		);
		await insertEntered.promise;
		// Another foreground settles: swap the whole ledger empty (that is what deleting this row from another foreground looks like).
		writeTaskLedger(fixture.paths, new Map());
		insertRelease.resolve();
		const result = await talk;
		expect(
			!result.ok,
			`Must fail explicitly when the row disappears on another host, not falsely report success: ${JSON.stringify(result)}`,
		).toBeTruthy();
		expect(
			result.message.includes(taskId),
			`The failure message must include taskId: ${result.message}`,
		).toBeTruthy();
		expect(
			result.message.includes("body was delivered") &&
				!result.message.includes("was not sent"),
			`This body was indeed delivered; the message must not say "was not sent": ${result.message}`,
		).toBeTruthy();
		expect(
			!readTaskLedger(fixture.paths).has(taskId),
			"Never rebuild into the ledger, from an old snapshot, a task already closed by another instance",
		).toBeTruthy();
		expect(
			!rt.assignedTasks.has(taskId),
			"Memory must not retain this ghost row either",
		).toBeTruthy();
		expect(
			!rt.pending.has(taskId),
			"A failed registration must remove pending",
		).toBeTruthy();
		expect(
			!rt.concurrentTasks.has(taskId),
			"A failed registration must not enter concurrentTasks",
		).toBeTruthy();
	} finally {
		headGate.resolve();
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/I6b-In-lock reassignment: old dispatcher seen in reload does not count; only deliver to new in-lock dispatcher and settle barrier to them", async () => {
	const fixture = freshProject("ledger-assigner-swap");
	buildTeam(fixture);
	hireMembers(fixture.team, fixture.paths, [
		{
			name: "m_rev",
			codename: "Lin Qing",
			role: "manager",
			department: "Review department",
		},
	]);
	saveTeam(fixture.paths, fixture.team);
	const taskId = "t-20261203160000-assigner-swap";
	// At reload time the disk holds the old dispatcher m_fix (= upOf(w1)); the difference can only come from that in-lock rewrite.
	seedLedger(fixture.paths, [
		noopRow(fixture.paths, {
			taskId,
			target: "w1",
			assigner: "m_fix",
			department: "Fix section",
		}),
	]);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-assigner-swap",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const intercepted: InterceptRecord[] = [];
	const realIntercept = rt.waitBarriers.intercept.bind(rt.waitBarriers);
	rt.waitBarriers.intercept = (owner, opts) => {
		intercepted.push({ owner, opts });
		return realIntercept(owner, opts);
	};
	const realReload = rt.tasks.reloadAssignedTasks.bind(rt.tasks);
	let reloads = 0;
	rt.tasks.reloadAssignedTasks = (force) => {
		realReload(force);
		if (reloads++ === 0) {
			// Another foreground reassigns this order to the review department inside the lock: the reload afterwards therefore shows the new dispatcher.
			seedLedger(fixture.paths, [
				noopRow(fixture.paths, {
					taskId,
					target: "w1",
					assigner: "m_rev",
					department: "Review department",
				}),
			]);
		}
	};
	const member = expectDefined(
		rt.team.members.w1,
		"Precondition: member must exist",
	);
	try {
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			reportKind: "done",
			escalate: false,
			taskId,
			text: "Submitted report body after reassignment",
		});
		expect(
			reloads,
			`Must go through real reload: reloads=${reloads}`,
		).toBeGreaterThanOrEqual(1);
		const ledged = readTaskLedger(fixture.paths).get(taskId);
		expect(
			ledged?.assigner === "m_rev" && ledged?.state === "pending_review",
			`On disk it must be the row read inside the lock (m_rev pending acceptance): ${JSON.stringify(ledged)}`,
		).toBeTruthy();
		expect(
			observations.announced.length,
			`Dispatcher is not boss, must not direct-deliver to boss: ${JSON.stringify(observations.announced.map((a) => a.text))}`,
		).toBe(0);
		const doneInserts = observations.inserts.filter((i) =>
			i.text.includes("[report/done"),
		);
		expect(
			doneInserts.length,
			`there must be exactly one done receipt: ${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBe(1);
		expect(
			expectDefined(doneInserts[0], "Precondition: doneInserts[0] must exist")
				.name,
			`Must deliver to the new dispatcher m_rev inside the lock, not the old dispatcher at reload time: ${expectDefined(doneInserts[0], "precondition: doneInserts[0] must exist").name}`,
		).toBe("m_rev");
		expect(
			!observations.inserts.some((i) => i.name === "m_fix"),
			`Legacy dispatchers must not receive a single one: ${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBeTruthy();
		const doneIntercepts = intercepted.filter((i) => i.opts?.taskId === taskId);
		expect(
			doneIntercepts.length === 1 &&
				expectDefined(
					doneIntercepts[0],
					"Precondition: doneIntercepts[0] must exist",
				).owner === "m_rev",
			`The barrier must be recorded against the new dispatcher: ${JSON.stringify(doneIntercepts.map((i) => i.owner))}`,
		).toBeTruthy();
		expect(
			expectDefined(
				doneIntercepts[0],
				"Precondition: doneIntercepts[0] must exist",
			).opts.settlesTask,
			`Successful registration should settle (settlesTask must be true): ${JSON.stringify(expectDefined(doneIntercepts[0], "Precondition: doneIntercepts[0] must exist").opts)}`,
		).toBe(true);
		expect(
			expectDefined(
				doneInserts[0],
				"Precondition: doneInserts[0] must exist",
			).text.includes("submitted for acceptance"),
			`On successful registration, the header must still claim "submit for acceptance": ${expectDefined(doneInserts[0], "Precondition: doneInserts[0] must exist").text}`,
		).toBeTruthy();
		expect(
			expectDefined(
				doneInserts[0],
				"Precondition: doneInserts[0] must exist",
			).text.includes("finish_task({ taskId:"),
			`Successful registration must carry doneHint: ${expectDefined(doneInserts[0], "Precondition: doneInserts[0] must exist").text}`,
		).toBeTruthy();
	} finally {
		rt.stop();
	}
});
it("task-ledger-persist/D6-Pure conversation: when no rework to activate, still ok:true and delivers (old behavior does not regress)", async () => {
	const fixture = freshProject("ledger-plain-talk");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-plain-talk",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	try {
		const talk = await rt.sendTalk(
			"boss",
			"w1",
			"Don't rush to change it, let's discuss the approach",
		);
		expect(
			talk.ok,
			`Pure conversation must still succeed as usual: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		expect(
			observations.inserts.length === 1 &&
				expectDefined(
					observations.inserts[0],
					"Precondition: observations.inserts[0] must exist",
				).name === "w1",
			`Pure conversation must still deliver one message to the member as usual: ${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBeTruthy();
		expect(
			expectDefined(
				observations.inserts[0],
				"Precondition: observations.inserts[0] must exist",
			).text.includes("Don't rush to change it"),
			`Delivery body must be this conversation: ${expectDefined(observations.inserts[0], "precondition: observations.inserts[0] must exist").text}`,
		).toBeTruthy();
		expect(
			ledgerIds(fixture.paths).length,
			"Pure conversation must not write a ledger out of thin air",
		).toBe(0);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/A4-on rework failure, do not touch member context nor emitViz: only return ok:false to the dispatcher", async () => {
	const fixture = freshProject("ledger-rework-fail-quiet");
	buildTeam(fixture);
	const viz: VizEvent[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-fail-quiet",
			deliverToBoss: () => {},
			onViz: (event) => viz.push(event),
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	let syncCalls = 0;
	const realSync = rt.syncMemberContext.bind(rt);
	rt.syncMemberContext = async (name, force) => {
		syncCalls += 1;
		return realSync(name, force);
	};
	const taskId = "t-20261203170000-rework-fail-quiet";
	try {
		await rt.insert("w1", "Rework silent failure", { taskId });
		await rt.settlePending(3000);
		expect(
			readTaskLedger(fixture.paths).get(taskId)?.state,
			"Precondition: enter pending_review first",
		).toBe("pending_review");
		syncCalls = 0;
		viz.length = 0;
		const lock = await holdLockElsewhere(fixture.paths);
		expect(
			lock.ok,
			"Precondition: the child process must actually hold the project lock",
		).toBeTruthy();
		try {
			const talk = await rt.reworkTask(
				"boss",
				taskId,
				`Bounce back: ${taskId} add tests`,
			);
			expect(
				!talk.ok,
				`rework must explicitly fail when lock is busy: ${JSON.stringify(talk)}`,
			).toBeTruthy();
			expect(
				syncCalls,
				`Ineffective rework must not re-anchor member context (syncCalls=${syncCalls})`,
			).toBe(0);
			expect(
				!viz.some(
					(event) => event.kind === "message" && event.messageKind === "talk",
				),
				`Ineffective rework must not emitViz a conversation message: ${JSON.stringify(viz.map((e) => (e.kind === "message" ? e.messageKind : e.kind)))}`,
			).toBeTruthy();
			expect(
				observations.inserts.length,
				"Ineffective rework must not be delivered",
			).toBe(0);
		} finally {
			await lock.release();
		}
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/D7-Reject while original round still running: only change state/reportedDone, generation and run snapshot unchanged field by field, message enters current round", async () => {
	const fixture = freshProject("ledger-rework-inflight");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-inflight",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const started = Promise.withResolvers();
	const holdTurn = Promise.withResolvers<TaskOutcome>();
	let runs = 0;
	rt.pool.runTask = async () => {
		runs += 1;
		started.resolve();
		return holdTurn.promise;
	};
	try {
		const created = await rt.createTask(
			"w1",
			"Submit report before the round ends",
		);
		const taskId = created.taskId;
		await started.promise;
		expect(
			rt.pending.has(taskId),
			"Precondition: the original round must still be in this process's pending",
		).toBeTruthy();
		// The member calls report(done) while the round has not ended: the ledger goes to pending_review, pending still exists and is already started.
		const member = expectDefined(
			rt.team.members.w1,
			"Precondition: member must exist",
		);
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			reportKind: "done",
			escalate: false,
			taskId,
			text: "Submitted report first, but not yet settled",
		});
		const before = readTaskLedger(fixture.paths).get(taskId);
		expect(
			before?.state,
			`Precondition: ledger should enter pending review: ${JSON.stringify(before)}`,
		).toBe("pending_review");
		expect(
			rt.pending.get(taskId)?.started,
			"Precondition: the original round's pending must have started",
		).not.toBe(undefined);
		observations.inserts.length = 0;
		const runsBefore = runs;
		const talk = await rt.reworkTask(
			"boss",
			taskId,
			`Bounce back: ${taskId} finish the settle first`,
		);
		expect(
			talk.ok,
			`Bounce while original round still running must succeed: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.state,
			`After rejection ledger must return to active: ${JSON.stringify(after)}`,
		).toBe("active");
		expect(
			after?.reportedDone,
			"reportedDone must be cleared after rejection",
		).toBe(false);
		expect(
			after?.generation,
			`Original round still running, generation must not be replaced by new pending: ${before?.generation} → ${after?.generation}`,
		).toBe(before?.generation);
		expect(
			JSON.stringify(after?.run),
			`Original round still running, run snapshot must be field-by-field unchanged (especially must not gain priorReportKey out of nowhere): ${JSON.stringify(before?.run)} → ${JSON.stringify(after?.run)}`,
		).toBe(JSON.stringify(before?.run));
		expect(
			after?.run?.priorReportKey,
			`must not fabricate priorReportKey: ${JSON.stringify(after?.run)}`,
		).toBe(undefined);
		expect(
			observations.inserts.length === 1 &&
				expectDefined(
					observations.inserts[0],
					"Precondition: observations.inserts[0] must exist",
				).name === "w1",
			`Message must enter the current round (insert exactly 1): ${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBeTruthy();
		expect(
			expectDefined(
				observations.inserts[0],
				"Precondition: observations.inserts[0] must exist",
			).text.includes("finish the settle first"),
			`Delivery body must be this bounce-back: ${expectDefined(observations.inserts[0], "precondition: observations.inserts[0] must exist").text}`,
		).toBeTruthy();
		expect(
			runs,
			`must not start another round for a task still running in the original round: runs ${runsBefore} → ${runs}`,
		).toBe(runsBefore);
		holdTurn.resolve(doneOutcome("Settle complete"));
		await rt.settlePending(5000);
	} finally {
		holdTurn.resolve(doneOutcome("Settle complete"));
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/D8-Append instruction to truly active isolated task: still enters that task's worktree, ledger state/generation/run untouched", async () => {
	const fixture = freshGitProject("ledger-isolate-active-talk");
	buildTeam(fixture);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-isolate-active-talk",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const observations = observeDelivery(rt);
	const observedDirs: Array<{ runs: number; memberDir: string | undefined }> =
		[];
	const firstRun = Promise.withResolvers();
	const secondRun = Promise.withResolvers();
	const holdSecond = Promise.withResolvers<TaskOutcome>();
	let runs = 0;
	rt.pool.runTask = async (name) => {
		runs += 1;
		observedDirs.push({ runs, memberDir: rt.pool.memberDir(name) });
		if (runs === 1) {
			firstRun.resolve();
			return doneOutcome("First round complete");
		}
		secondRun.resolve();
		return holdSecond.promise;
	};
	try {
		const created = await rt.createTask(
			"w1",
			"Isolated order append instruction",
			undefined,
			undefined,
			{
				isolate: true,
			},
		);
		const taskId = created.taskId;
		await firstRun.promise;
		await rt.settlePending(5000);
		const wtRec = expectDefined(
			rt.worktreeOf(taskId),
			"Precondition: wtRec must exist",
		);
		expect(
			wtRec !== undefined && existsSync(wtRec.path),
			`Precondition: isolated task must have a real worktree: ${JSON.stringify(wtRec)}`,
		).toBeTruthy();
		expect(
			rt.pool.memberDir("w1"),
			"Precondition: after the first round ends, the member should have been reset to the main directory",
		).toBe(undefined);
		// Fake "another foreground is still running this real active isolated order": the ledger returns to active (carrying that side's run snapshot) while this process has no pending for it.
		const ledger = readTaskLedger(fixture.paths);
		const row = expectDefined(
			ledger.get(taskId),
			"Precondition: row must exist",
		);
		expect(row, "Precondition: this entry should exist in the ledger").not.toBe(
			undefined,
		);
		const foreignRun = {
			sessionId: "sess-other-front",
			sender: "boss",
			generation: 7,
			acceptedAt: 1700000000000,
		};
		row.state = "active";
		row.generation = 7;
		row.run = foreignRun;
		writeTaskLedger(fixture.paths, ledger);
		rt.tasks.reloadAssignedTasks();
		expect(
			!rt.pending.has(taskId),
			"Precondition: this process must not have its pending (equivalent to another foreground running)",
		).toBeTruthy();
		// Capture one frame right after this talk's own mutate: a new round may legitimately rewrite run when taking over,
		// so "talk may not change run/generation/state" can only be verified on its own mutation.
		const talkSnapshots: LedgerRow[] = [];
		const realMutate = rt.tasks.mutateAssignedTasks.bind(rt.tasks);
		rt.tasks.mutateAssignedTasks = (fn, opts) => {
			const result = realMutate(fn, opts);
			const snapshot = rt.assignedTasks.get(taskId);
			if (snapshot) talkSnapshots.push(JSON.parse(JSON.stringify(snapshot)));
			return result;
		};
		observations.inserts.length = 0;
		const talk = await rt.reworkTask(
			"boss",
			taskId,
			`Append ${taskId}: also add the log`,
		);
		await secondRun.promise;
		expect(
			talk.ok,
			`Appending an instruction to a truly active isolated order must succeed: ${JSON.stringify(talk)}`,
		).toBeTruthy();
		expect(
			runs,
			`A rework round must be started for that worktree: runs=${runs}`,
		).toBe(2);
		expect(
			observedDirs[1]?.memberDir,
			`Append instruction must go into the task's worktree: expected ${expectDefined(wtRec, "precondition: wtRec must exist").path}, actual ${JSON.stringify(observedDirs)}`,
		).toBe(expectDefined(wtRec, "Precondition: wtRec must exist").path);
		const ownMutation = expectDefined(
			talkSnapshots[0],
			"Precondition: ownMutation must exist",
		);
		expect(
			ownMutation,
			`talk must persist at least one ledger mutate: ${JSON.stringify(talkSnapshots)}`,
		).not.toBe(undefined);
		// R4: align run to the round about to run before switching back to the worktree (otherwise it leaves "ledger says active but no run").
		expect(
			expectDefined(ownMutation, "Precondition: ownMutation must exist").state,
			`after directory switch rework, the ledger must still be active: ${JSON.stringify(ownMutation)}`,
		).toBe("active");
		expect(
			expectDefined(ownMutation, "Precondition: ownMutation must exist").run
				?.reworkWorktree?.path,
			`run.reworkWorktree must point to that task's worktree: ${JSON.stringify(expectDefined(ownMutation, "precondition: ownMutation must exist").run)}`,
		).toBe(wtRec.path);
		expect(
			typeof expectDefined(ownMutation, "Precondition: ownMutation must exist")
				.run?.reworkPrompt === "string" &&
				expectDefined(
					runOf(ownMutation).reworkPrompt,
					"Precondition: run.reworkPrompt must exist",
				).includes("also add the log"),
			`run.reworkPrompt must carry the body of this append: ${JSON.stringify(expectDefined(ownMutation, "precondition: ownMutation must exist").run?.reworkPrompt)}`,
		).toBeTruthy();
		// E4: R4 non-merge (new pending switching directory) must take `schedule`, with this talk as the run body, never degrading to defer.
		expect(
			expectDefined(ownMutation, "Precondition: ownMutation must exist").run
				?.reworkPrompt,
			`R4 non-merge run body must be exactly this talk: ${JSON.stringify(expectDefined(ownMutation, "precondition: ownMutation must exist").run?.reworkPrompt)}`,
		).toBe(`[rework from boss]\nAppend ${taskId}: also add the log`);
		expect(
			expectDefined(ownMutation, "Precondition: ownMutation must exist").run
				?.priorReportKey,
			`run must carry priorReportKey to determine whether this round is settled: ${JSON.stringify(ownMutation.run)}`,
		).not.toBe(undefined);
		expect(
			observations.inserts.length,
			`isolated append instruction must not insert another into the main directory: ${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBe(0);
		const after = readTaskLedger(fixture.paths).get(taskId);
		expect(
			after?.state,
			`Ledger state must stay active: ${JSON.stringify(after)}`,
		).toBe("active");
		holdSecond.resolve(doneOutcome("Append instruction completed"));
		await rt.settlePending(5000);
	} finally {
		holdSecond.resolve(doneOutcome("Append instruction completed"));
		await rt.stopAndWait();
		rt.stop();
	}
});
