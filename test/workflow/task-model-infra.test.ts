import { expect, it } from "vitest";
import type { FollowUpBatcher } from "../../src/workflow/followup-batch.ts";
import type { Member } from "../../src/team/types.ts";
import type { MemberRpcPayload } from "../../src/rack/rack-protocol.ts";
import { buildSampleTeam, deferred, rtOf, withStubModelAgentDir, type TestRuntime } from "./_task-model-fixture.ts";
import * as __load0 from "../../src/project/lock.ts";
import { notesFile, } from "../../src/project/paths.ts";
import { loadTeam, } from "../../src/team/team.ts";
import * as handoverModule from "../../src/workflow/handover.ts";
import {
	isShapeReplayableMemberRpc,
	MEMBER_RPC_SHAPE_REPLAY_TTL_MS,
	memberRpcShapeKey,
	StewardRuntime,
} from "../../src/workflow/runtime.ts";

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";

it("task-model/model-stub-resource-failure: listen and both write failures all exit cleanly with no residue and the environment restored", async () => {
	const saved = process.env.PI_CODING_AGENT_DIR;
	// This case owns its parent dir: it only inspects temp dirs it created, so same-prefix dirs from parallel processes cannot cause false red or hide a leak.
	const parentDir = mkdtempSync(join(tmpdir(), "steward-stub-resource-"));
	const blocker = createServer(() => {});
	await new Promise<void>((resolve) => {
		blocker.listen(0, "127.0.0.1", () => resolve());
	});
	const occupiedAddress = blocker.address();
	const occupiedPort = occupiedAddress !== null && typeof occupiedAddress === "object" ? occupiedAddress.port : 0;
	const failureOf = async (inject: { listenPort?: number; failWrite?: "models" | "settings" }): Promise<(Error & { code?: string }) | null> => {
		try {
			await withStubModelAgentDir(async () => {}, { agentDirParent: parentDir, ...inject });
			return null;
		} catch (error) {
			return error instanceof Error ? error : new Error(String(error));
		}
	};
	try {
		const listenError = await failureOf({ listenPort: occupiedPort });
		const modelsError = await failureOf({ failWrite: "models" });
		const settingsError = await failureOf({ failWrite: "settings" });
		expect(listenError?.code, `a listen failure must keep the original error: ${listenError?.message}`).toBe("EADDRINUSE");
		expect(modelsError?.message.includes("injected stub write failure: models"), `a models.json write failure must keep the original error: ${modelsError?.message ?? ""}`).toBeTruthy();
		expect(settingsError?.message.includes("injected stub write failure: settings"), `a settings.json write failure must keep the original error: ${settingsError?.message ?? ""}`).toBeTruthy();
	} finally {
		await new Promise((resolve) => blocker.close(resolve));
	}
	expect(readdirSync(parentDir).length, `a failure path must not leave a temporary agentDir in the exclusive parent directory: ${readdirSync(parentDir).join(",")}`).toBe(0);
	expect(process.env.PI_CODING_AGENT_DIR, `a failure path must restore PI_CODING_AGENT_DIR: ${process.env.PI_CODING_AGENT_DIR}`).toBe(saved);
	rmSync(parentDir, { recursive: true, force: true });
});

// Duplicate delivery on timeout retry: one operation of a rack member RPC may persist/deliver only once. All three layers share one entry
// `handleMemberRpc`: the same requestId replays the finished receipt; a retry with a new id but the same shape joins the still-running first one;
// a same-shape call arriving after the first finished is a genuinely new request and must run as usual.
it("task-model/rpc-dedupe: retries do not duplicate persist/delivery (fake pool, no model credentials needed)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-rpc-dedupe-"));
	const gate = deferred<void>();
	let gateOpen = false;
	let runtime = undefined as TestRuntime | undefined;
	try {
		buildSampleTeam(dir);
		runtime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "rpc-dedupe", deliverToBoss: () => {} }));
		const inserted: Array<Parameters<TestRuntime["pool"]["insert"]>> = [];
		// Only the RPC dedupe layer: block delivery with a fake insert, without spawning a real member session.
		// The old code put the real pool inside this top-level block, so without model credentials the whole domain aborted and no summary was printed.
		runtime.pool.insert = (...args) => {
			inserted.push(args);
			return gateOpen ? Promise.resolve("") : gate.promise.then(() => "");
		};
		const notePath = notesFile(runtime.paths, "w1");
		const flush = async () => {
			for (let i = 0; i < 8; i += 1) await Promise.resolve();
		};

		// A) Duplicate note with the same requestId: the second must replay the first receipt and the note is appended only once (no duplicate write).
		const notePayload = { kind: "note", requestId: "note-dup-1", generation: 1, target: "w1", text: "a duplicate note under the same id persists once" } as unknown as MemberRpcPayload;
		const noteFirst = await runtime.handleMemberRpc("m_fix", notePayload);
		expect(noteFirst.ok, `the first note should succeed: ${noteFirst.text}`).toBeTruthy();
		const noteSecond = await runtime.handleMemberRpc("m_fix", { ...notePayload });
		expect(noteSecond.ok && noteSecond.text === noteFirst.text, `the same requestId should replay the first receipt: ${noteSecond.text}`).toBeTruthy();
		const noteBody = readFileSync(notePath, "utf8");
		expect(noteBody.split("a duplicate note under the same id persists once").length - 1, `a retry with the same requestId must not persist twice: ${noteBody}`).toBe(1);

		// B) Same-shape talk under a new id: the second arrives while the first is still on the delivery gate, both must get the same success receipt and the member receives it once.
		const talkPayload = { kind: "talk", target: "w1", text: "a new-id retry delivers only once" };
		const talkFirst = runtime.handleMemberRpc("m_fix", { ...talkPayload, requestId: "talk-1" } as unknown as MemberRpcPayload);
		await flush();
		const talkSecond = runtime.handleMemberRpc("m_fix", { ...talkPayload, requestId: "talk-2" } as unknown as MemberRpcPayload);
		await flush();
		expect(inserted.length, `an in-flight same-shape retry must not deliver early twice: ${inserted.length}`).toBe(1);
		gateOpen = true;
		gate.resolve();
		const [first, second] = await Promise.all([talkFirst, talkSecond]);
		expect(first.ok && second.ok, `both paths should be released with a success receipt: ${first.text} / ${second.text}`).toBeTruthy();
		expect(second.text, `in-flight merging should replay the same receipt: ${first.text} / ${second.text}`).toBe(first.text);
		expect(inserted.length, `a same-shape in-flight retry may deliver only once: ${inserted.length}`).toBe(1);

		// C) A same-shape request after the first finished is genuinely new: it must run as usual and not be swallowed by the cache.
		const talkThird = await runtime.handleMemberRpc("m_fix", { ...talkPayload, requestId: "talk-3" } as unknown as MemberRpcPayload);
		expect(talkThird.ok, `after completion a new same-shape request should run normally: ${talkThird.text}`).toBeTruthy();
		expect(inserted.length, `after completion a new same-shape request must deliver again: ${inserted.length}`).toBe(2);
		expect(String(inserted[1]?.[1]).includes("a new-id retry delivers only once"), `the second delivery should carry the original text: ${String(inserted[1]?.[1])}`).toBeTruthy();

		// D) Other generations / invalid members still go through the original validation and cannot bypass it via the dedupe cache.
		const liveGen = runtime!.reload().members.m_fix?.generation ?? 1;
		const stale = await runtime.handleMemberRpc("m_fix", { ...notePayload, generation: liveGen + 99 } as unknown as MemberRpcPayload);
		expect(!stale.ok && stale.text.includes("generation is stale"), `a mismatched generation must be rejected: ${stale.text}`).toBeTruthy();
	} finally {
		gateOpen = true;
		gate.resolve();
		await runtime?.stopAndWait?.();
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

// Real-pool coverage: the member rack uses a local model stub (isolated agentDir), so it needs no real credentials and never false-reds on an unrelated *_API_KEY.
it("task-model/rpc-dedupe-real-pool: a new-id retry delivers only once on the real pool (local model stub)", async () => {
	await withStubModelAgentDir(async (_agentDir, requests) => {
		const dir = mkdtempSync(join(tmpdir(), "steward-rpc-dedupe-real-"));
		const gate = deferred<void>();
		let gateOpen = false;
		let runtime: TestRuntime | undefined;
		try {
			buildSampleTeam(dir);
			runtime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "rpc-dedupe-real", deliverToBoss: () => {} }));
			const inserted: Array<Parameters<TestRuntime["pool"]["insert"]>> = [];
			const realInsert = runtime.pool.insert.bind(runtime.pool);
			runtime.pool.insert = (...args) => {
				inserted.push(args);
				return gateOpen ? realInsert(...args) : gate.promise.then(() => realInsert(...args));
			};
			const flush = async () => {
				for (let i = 0; i < 8; i += 1) await Promise.resolve();
			};

			const talkPayload = { kind: "talk", target: "w1", text: "a new-id retry delivers only once" };
			const talkFirst = runtime.handleMemberRpc("m_fix", { ...talkPayload, requestId: "talk-1" } as unknown as MemberRpcPayload);
			await flush();
			const talkSecond = runtime.handleMemberRpc("m_fix", { ...talkPayload, requestId: "talk-2" } as unknown as MemberRpcPayload);
			await flush();
			expect(inserted.length, `an in-flight same-shape retry must not deliver early twice: ${inserted.length}`).toBe(1);
			gateOpen = true;
			gate.resolve();
			const [first, second] = await Promise.all([talkFirst, talkSecond]);
			expect(first.ok && second.ok, `both real-pool paths should be released with a success receipt: ${first.text} / ${second.text}`).toBeTruthy();
			expect(second.text, `real-pool in-flight merging should replay the same receipt: ${first.text} / ${second.text}`).toBe(first.text);
			expect(inserted.length, `a same-shape in-flight retry on the real pool may deliver only once: ${inserted.length}`).toBe(1);

			const talkThird = await runtime.handleMemberRpc("m_fix", { ...talkPayload, requestId: "talk-3" } as unknown as MemberRpcPayload);
			expect(talkThird.ok, `after real-pool completion a new same-shape request should run normally: ${talkThird.text}`).toBeTruthy();
			expect(inserted.length, `after real-pool completion a new same-shape request must deliver again: ${inserted.length}`).toBe(2);
			expect(String(inserted[1]?.[1]).includes("a new-id retry delivers only once"), `the real-pool second delivery should carry the original text: ${String(inserted[1]?.[1])}`).toBeTruthy();
			// The stub must really receive a model request, which proves the coverage runs a full rack session instead of being short-circuited inside.
			// insert only guarantees the message reached the rack queue and the model turn starts asynchronously, so wait a bounded moment before asserting.
			const waitStartedAt = Date.now();
			while (requests.length === 0 && Date.now() - waitStartedAt < 15_000) {
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			expect(requests.length, `the local model stub must receive real model requests: ${requests.length}`).toBeGreaterThan(0);
		} finally {
			gateOpen = true;
			gate.resolve();
			await runtime?.stopAndWait?.();
			runtime?.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

it("task-model/delegate-empty-hire: an empty hire array must not silently fall back to creating a task", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-empty-hire-"));
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-empty-hire", deliverToBoss: () => {} }));
		const replies: string[] = [];
		rt.pool.insert = async (_name, message) => {
			replies.push(String(message ?? ""));
			return "";
		};
		const before = rt.assignedTasksOf("w1").length;

		// Old-code red proof: hire with an empty array + target + task falls through the `event.hire?.length` emptiness check into the create-task branch and silently creates a task.
		const rpcReply = await rt.handleMemberRpc("m_fix", {
			kind: "delegate",
			requestId: "hire-empty-rpc",
			generation: 1,
			hire: [],
			target: "w1",
			task: "also fix one spot",
		});
		expect(!rpcReply.ok && rpcReply.text.includes("hire"), `a member RPC with an empty hire must be rejected and name hire: ${JSON.stringify(rpcReply)}`).toBeTruthy();
		expect(rt.assignedTasksOf("w1").length, `an empty hire must not silently create a task: ${before} -> ${rt.assignedTasksOf("w1").length}`).toBe(before);

		await rt.handleDelegate({ name: "m_fix", generation: 1 }, {
			kind: "delegate",
			requestId: "hire-empty-event",
			generation: 1,
			hire: [],
			target: "w1",
			task: "also fix one spot",
		});
		expect(rt.assignedTasksOf("w1").length, `a one-way delegate with an empty hire must not create a task either: ${before} -> ${rt.assignedTasksOf("w1").length}`).toBe(before);
		expect(replies.some((text) => text.includes("hire")), `a one-way delegate with an empty hire should return a readable rejection: ${JSON.stringify(replies)}`).toBeTruthy();
		await rt.stopAndWait();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/project-lock-unwritable: an unwritable lock directory reports a readable error", async () => {
	const { ProjectBusyError, acquireProjectLock } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-lock-ro-"));
	try {
		// a) The dir exists but is not writable: DatabaseSync fails to open (the old code threw raw SQLite text).
		const locks = join(dir, "locks");
		mkdirSync(locks, { recursive: true });
		chmodSync(locks, 0o555);
		let sqliteError: unknown;
		try {
			acquireProjectLock(join(locks, "state.sqlite"), "exclusive");
		} catch (error) {
			sqliteError = error;
		} finally {
			chmodSync(locks, 0o755);
		}
		expect(sqliteError instanceof Error, "an unwritable lock directory must throw instead of silently proceeding").toBeTruthy();
		const sqliteErr = sqliteError as Error;
		expect(!sqliteErr.message.includes("unable to open database file"), `raw SQLite text must not be thrown at the user: ${sqliteErr.message}`).toBeTruthy();
		expect(sqliteErr.message.includes("lock file") && sqliteErr.message.includes("not permitted"), `it should say the lock directory is unwritable or not permitted: ${sqliteErr.message}`).toBeTruthy();
		expect(!(sqliteError instanceof ProjectBusyError), `a permission problem must not be reported as a busy process: ${sqliteErr.message}`).toBeTruthy();

		// b) The dir cannot even be created (parent not writable): mkdirSync's EACCES must be turned into a readable error too.
		const readonlyParent = join(dir, "readonly-parent");
		mkdirSync(readonlyParent, { recursive: true });
		chmodSync(readonlyParent, 0o555);
		let mkdirError: unknown;
		try {
			acquireProjectLock(join(readonlyParent, "locks", "state.sqlite"), "exclusive");
		} catch (error) {
			mkdirError = error;
		} finally {
			chmodSync(readonlyParent, 0o755);
		}
		expect(mkdirError instanceof Error, "failing to create the lock directory must throw").toBeTruthy();
		expect((mkdirError as Error).message.includes("lock file") && (mkdirError as Error).message.includes("not permitted"), `a mkdir failure should also give a readable error: ${(mkdirError as Error).message}`).toBeTruthy();
		expect(!(mkdirError as Error).message.includes("unable to open database file"), `a mkdir failure must not mix in SQLite text: ${(mkdirError as Error).message}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// Defect 3: the "deliverability (manager on duty)" check of the stuck reminder must come before emit, and an insert throw must not go back to the handover
// ledger with the same text (with `insert` already persisted but throwing, the old `.catch(() => queueHandover(...))` let the same receipt
// be delivered a second time on backfill / restart replay).
it("task-model/f7-stuck-route: the stuck reminder delivers before emit, and an error after insert lands adds no extra handover (no double delivery on restart)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-tm-stuck-route-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const vizEvents: Array<{ summary?: string; landedAtEmit: number }> = [];
		const warnings: string[] = [];
		const landed: Array<{ name: string; text: string }> = [];
		const runtime: TestRuntime = rtOf(new StewardRuntime({
			cwd: dir,
			sessionId: "stuck-route",
			deliverToBoss: () => {},
			onViz: (ev) => vizEvents.push({ summary: (ev as { summary?: string }).summary, landedAtEmit: landed.length }),
			onWarning: (msg) => warnings.push(msg),
		}));
		runtime.pool.insert = async () => "";
		runtime.start();
		const task = await runtime.createTask("w1", "fix a cache, warn me if stuck", "m_fix");
		// Simulate "the session landed but the pipe broke first": insert records and then throws -- exactly the premise of the old duplicate delivery.
		runtime.pool.insert = async (name, text) => {
			landed.push({ name, text });
			throw new Error("rack pipe broken after land");
		};
		runtime.tracker.begin("w1", task.taskId);
		const stuck = runtime.tracker.tick(Date.now() + 10_000_000);
		expect(stuck.length === 1 && stuck[0]?.name === "w1", `w1 should be judged stuck: ${JSON.stringify(stuck)}`).toBeTruthy();
		for (let i = 0; i < 8; i += 1) await Promise.resolve();

		const stuckViz = vizEvents.filter((ev) => String(ev.summary).includes("may be stuck"));
		const handover = handoverModule.readHandover(paths, "fix");
		expect(stuckViz.length, `the stuck alert should emit only once: ${JSON.stringify(stuckViz)}`).toBe(1);
		expect(stuckViz[0]?.landedAtEmit, `emit must happen after delivery (the old code emitted first, landing count=0; meanwhile the handover book already gained ${handover.length} copies): ${stuckViz[0]?.landedAtEmit}`).toBe(1);
		expect(landed.length === 1 && landed[0]?.name === "m_fix", `the alert should reach the sitting manager exactly once: ${JSON.stringify(landed)}`).toBeTruthy();
		expect(warnings.some((m) => m.includes("not confirmed delivered to m_fix") && m.includes(task.taskId)), `a delivery error must leave one diagnosable warning naming the recipient and ticket: ${JSON.stringify(warnings)}`).toBeTruthy();
		expect(handover.length, `a failing insert must not add one more copy to the handover (the old code added one, re-delivering on restart): ${JSON.stringify(handover)}`).toBe(0);
		runtime.stopAndWait?.();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/flush-followups: a failed member startup preserves every unsent receipt in order", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-flush-startup-"));
	const { paths } = buildSampleTeam(dir);
	const runtime = new StewardRuntime({ cwd: dir, sessionId: "startup", deliverToBoss: () => {} });
	try {
		runtime.pool.ensureMember = async () => { throw new Error("member startup failed"); };
		const { followUpBatcher } = runtime as unknown as { followUpBatcher: FollowUpBatcher };
		for (const taskId of ["t-one", "t-two"]) {
			followUpBatcher.enqueue("m_fix", { text: taskId, taskId, from: "w1", kind: "receipt" });
		}
		expect(runtime.flushFollowUps("m_fix")).toBe(true);
		await new Promise((resolve) => setImmediate(resolve));
		expect(handoverModule.readHandover(paths, "fix").map((item) => item.taskId)).toEqual(["t-one", "t-two"]);
		expect(runtime.flushFollowUps("m_fix")).toBe(false);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/flush-followups: shutdown during startup saves an unsent receipt without waking anyone", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-flush-shutdown-"));
	const { paths } = buildSampleTeam(dir);
	const sent: string[] = [];
	const runtime = new StewardRuntime({ cwd: dir, sessionId: "shutdown", deliverToBoss: (text) => { sent.push(text); } });
	try {
		const startup = deferred<never>();
		runtime.pool.ensureMember = () => startup.promise;
		const { followUpBatcher } = runtime as unknown as { followUpBatcher: FollowUpBatcher };
		followUpBatcher.enqueue("m_fix", { text: "pending", taskId: "t-stop", from: "w1", kind: "receipt" });
		expect(runtime.flushFollowUps("m_fix")).toBe(true);
		runtime.stop();
		startup.reject(new Error("stopped"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(handoverModule.readHandover(paths, "fix").map((item) => item.taskId)).toEqual(["t-stop"]);
		expect(sent).toEqual([]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/flush-followups-reject: a rejected follow-up insert leaves one warning and no handover copy (no second delivery after restart)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-tm-flush-fu-"));
	try {
		const { paths } = buildSampleTeam(dir);
		const warnings: string[] = [];
		const landed: Array<{ name: string; text: string }> = [];
		const runtime: TestRuntime = rtOf(new StewardRuntime({
			cwd: dir,
			sessionId: "flush-fu",
			deliverToBoss: () => {},
			onWarning: (msg) => warnings.push(msg),
		}));
		runtime.pool.insert = async () => "";
		runtime.start();
		const batcher = (runtime as unknown as {
			followUpBatcher: { enqueue(owner: string, item: { text: string; kind?: string; from?: string; taskId?: string }): unknown };
		}).followUpBatcher;
		batcher.enqueue("w1", { text: "a report that must not be persisted twice", kind: "report", from: "w1", taskId: "t-double" });
		batcher.enqueue("w1", { text: "second report", kind: "report", from: "w1", taskId: "t-second" });
		// The session accepted the batch before the pipe broke.
		runtime.pool.insert = async (name, text) => {
			landed.push({ name, text });
			throw new Error("rack pipe broken after land");
		};
		expect(runtime.flushFollowUps("w1"), "the flush must still report the delivery as attempted").toBe(true);
		for (let i = 0; i < 8; i += 1) await Promise.resolve();
		const handover = handoverModule.readHandover(paths, "fix");
		expect(landed.length === 1 && landed[0]?.name === "w1" && landed[0]?.text.includes("must not be persisted twice"), `the follow-up should be attempted once: ${JSON.stringify(landed)}`).toBeTruthy();
		expect(warnings.some((m) => m.includes("not confirmed delivered to w1") && m.includes("t-double") && m.includes("t-second")), `a rejected insert must leave one diagnosable warning: ${JSON.stringify(warnings)}`).toBeTruthy();
		expect(handover.length, `a rejected insert must not add a handover copy (restart replay would deliver it twice): ${JSON.stringify(handover)}`).toBe(0);
		// The buffer was really consumed by the flush (a failure must not keep a phantom copy behind that the next turn delivers again).
		expect((runtime as unknown as { followUpBatcher: { has(owner: string): boolean } }).followUpBatcher.has("w1"), "the flushed buffer must be empty").toBe(false);
		runtime.stopAndWait?.();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * Build a scene where "report(done) is registered but the turn has not wrapped up": runTask is stuck on the gate, the member already
 * reported and its accounting bucket sits in `reported`, while `settleDeliveredReport` never runs first (it only runs after the gate opens,
 * and by then the ledger is dropped and it can only bail early). This pins down that fire/stop must not silently discard this turn's usage.
 */
async function makeReportedDoneHold(tag: string) {
	const dir = mkdtempSync(join(tmpdir(), `steward-${tag}-`));
	const { paths } = buildSampleTeam(dir);
	const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: `sess-${tag}`, deliverToBoss: () => {}, onWarning: () => {} }));
	const entered = deferred<void>();
	const release = deferred<void>();
	let usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	let cost = 0;
	rt.pool.abort = async () => {};
	rt.pool.setContext = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => ({ confirmed: true });
	rt.pool.insert = async () => "";
	rt.pool.say = async () => {};
	rt.usageOf = () => ({ usage: { ...usage }, cost });
	rt.pool.runTask = async () => {
		// This turn's real usage: an increment is only possible after submission, so the bucket must already hold it before the stop.
		usage = { input: 900, output: 300, cacheRead: 2100, cacheWrite: 0, total: 3300 };
		cost = 0.042;
		entered.resolve();
		await release.promise;
		return { status: "failed", text: "", error: "cancelled" };
	};
	const task = await rt.createTask("w1", "a ticket stopped without closing after completion");
	await entered.promise;
	rt.delivery.deliverReport(loadTeam(paths).members.w1 as Member, {
		kind: "report",
		generation: 1,
		reportKind: "done",
		taskId: task.taskId,
		text: "finished, awaiting acceptance",
	} as unknown as Parameters<typeof rt.delivery.deliverReport>[1]);
	expect(rt.assignedTasks.get(task.taskId)?.reportedDone, "precondition: report(done) must be recorded in the ledger").toBe(true);
	return {
		dir,
		paths,
		rt,
		taskId: task.taskId,
		async dispose() {
			release.resolve();
			await rt.settlePending(500).catch(() => {});
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

function assertDoneMetric(runtime: TestRuntime, taskId: string, label: string) {
	const metrics = runtime.taskMetrics();
	const metric = metrics.find((rec) => rec.taskId === taskId);
	expect(metric, `${label}: the usage of the round where report(done) was recorded must not be lost from metrics when stopped (${JSON.stringify(metrics)})`).toBeTruthy();
	expect(metric?.status, `${label}: a submitted round must record metrics as done, actual ${metric?.status}`).toBe("done");
	expect(metric?.usage.total === 3300 && Math.abs((metric?.cost ?? 0) - 0.042) < 1e-9, `${label}: usage and cost must be recorded as-is, actual ${JSON.stringify(metric)}`).toBeTruthy();
}

it("task-model/stop-keeps-reported-usage: after report(done) is recorded, stopping without closing must still land that round's usage in metrics", async () => {
	const { rt, taskId, dispose } = await makeReportedDoneHold("stop-reported-usage");
	try {
		const stop = await rt.stopWork("w1");
		expect(stop.ok, `stop should succeed: ${stop.message}`).toBeTruthy();
		expect(!rt.assignedTasks.has(taskId), "precondition: stop must clear this recorded but unclosed ticket").toBeTruthy();
		assertDoneMetric(rt, taskId, "stop");
		} finally {
		await dispose();
	}
});

it("task-model/fire-keeps-reported-usage: after report(done) is recorded, firing without closing must still land that round's usage in metrics", async () => {
	const { rt, taskId, dispose } = await makeReportedDoneHold("fire-reported-usage");
	try {
		const fired = await rt.fire(["w1"], "boss");
		expect(fired.ok, `fire should succeed: ${fired.message}`).toBeTruthy();
		expect(!rt.assignedTasks.has(taskId), "precondition: fire must clear this recorded but unclosed ticket").toBeTruthy();
		assertDoneMetric(rt, taskId, "fire");
	} finally {
		await dispose();
	}
});

it("task-model/rpc-shape-idempotency: strips PlanEvent.updatedAt and replays completed mutating RPCs within short TTL without swallowing reads, failures, or plan.advance", async () => {
	// 1) PlanEvent shape key strips volatile updatedAt timestamps so retries match both in-flight and completed caches
	const planA = {
		kind: "plan",
		requestId: "plan-1",
		generation: 1,
		taskId: "t-1",
		steps: [{ text: "Step 1", status: "in_progress" }],
		updatedAt: 1_700_000_000_000,
	} as unknown as MemberRpcPayload;
	const planB = {
		...planA,
		requestId: "plan-2",
		updatedAt: 1_700_000_005_123,
	} as unknown as MemberRpcPayload;
	expect(memberRpcShapeKey("w1", 1, planA)).toBe(memberRpcShapeKey("w1", 1, planB));
	expect(isShapeReplayableMemberRpc(planA)).toBe(true);
	expect(
		isShapeReplayableMemberRpc({
			kind: "plan",
			requestId: "plan-adv-1",
			generation: 1,
			taskId: "t-1",
			advance: 1,
			updatedAt: Date.now(),
		} as unknown as MemberRpcPayload),
	).toBe(false);
	expect(isShapeReplayableMemberRpc({ kind: "talk", requestId: "t-1", generation: 1, target: "w1", text: "ping" })).toBe(false);
	expect(isShapeReplayableMemberRpc({ kind: "board", requestId: "b-r", generation: 1 })).toBe(false);
	expect(isShapeReplayableMemberRpc({ kind: "board", requestId: "b-p", generation: 1, prepend: "append-item" })).toBe(false);
	expect(isShapeReplayableMemberRpc({ kind: "board", requestId: "b-w", generation: 1, content: "hello" })).toBe(true);
	expect(isShapeReplayableMemberRpc({ kind: "create_wf", requestId: "wf-p", generation: 1, target: "w1", goal: "g", preview: true } as unknown as MemberRpcPayload)).toBe(false);
	// Factory create_wf (no wfId), relative extendCycles, and worktree create/sync must NOT replay by shape.
	expect(isShapeReplayableMemberRpc({ kind: "create_wf", requestId: "wf-1", generation: 1, target: "w1", goal: "g" } as unknown as MemberRpcPayload)).toBe(false);
	expect(isShapeReplayableMemberRpc({ kind: "create_wf", requestId: "wf-2", generation: 1, wfId: "wf-abc", target: "w1", goal: "g" } as unknown as MemberRpcPayload)).toBe(true);
	expect(isShapeReplayableMemberRpc({ kind: "update_wf", requestId: "u-1", generation: 1, wfId: "wf-abc", extendCycles: 1 } as unknown as MemberRpcPayload)).toBe(false);
	expect(isShapeReplayableMemberRpc({ kind: "update_wf", requestId: "u-2", generation: 1, wfId: "wf-abc", goal: "new goal" } as unknown as MemberRpcPayload)).toBe(true);
	expect(isShapeReplayableMemberRpc({ kind: "worktree", requestId: "wt-1", generation: 1, action: "create" } as unknown as MemberRpcPayload)).toBe(false);
	expect(isShapeReplayableMemberRpc({ kind: "worktree", requestId: "wt-2", generation: 1, action: "sync" } as unknown as MemberRpcPayload)).toBe(false);
	expect(isShapeReplayableMemberRpc({ kind: "worktree", requestId: "wt-3", generation: 1, action: "init" } as unknown as MemberRpcPayload)).toBe(true);

	// 2) Live runtime short-TTL replay prevents duplicate idempotent overwrites, allows relative repeats (prepend),
	// invalidates on intervening mutations (A -> B -> A), never replays errors, and expires after TTL
	const dir = mkdtempSync(join(tmpdir(), "steward-rpc-shape-ttl-"));
	let runtime: TestRuntime | undefined;
	try {
		buildSampleTeam(dir);
		runtime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "rpc-shape-ttl", deliverToBoss: () => {} }));

		// Relative `board({ prepend })` is NOT swallowed when called twice within TTL.
		const boardPrepend = { kind: "board", generation: 1, prepend: "line-twice" } as const;
		expect((await runtime.handleMemberRpc("m_fix", { ...boardPrepend, requestId: "bp-1" })).ok).toBe(true);
		expect((await runtime.handleMemberRpc("m_fix", { ...boardPrepend, requestId: "bp-2" })).ok).toBe(true);
		const prependRead = await runtime.handleMemberRpc("m_fix", { kind: "board", requestId: "bp-read", generation: 1 });
		expect(prependRead.text.split("line-twice").length - 1).toBe(2);

		// Idempotent full overwrite `board({ content })` replays within TTL when no intervening write happened.
		const boardWriteA = { kind: "board", generation: 1, content: "state-A" } as const;
		const first = await runtime.handleMemberRpc("m_fix", { ...boardWriteA, requestId: "b-1" });
		expect(first.ok, first.text).toBe(true);
		const replay = await runtime.handleMemberRpc("m_fix", { ...boardWriteA, requestId: "b-2" });
		expect(replay.ok).toBe(true);
		expect(replay.text).toBe(first.text);

		// Intervening mutation B clears A's shape cache so A -> B -> A executes A fresh!
		const boardWriteB = { kind: "board", generation: 1, content: "state-B" } as const;
		expect((await runtime.handleMemberRpc("m_fix", { ...boardWriteB, requestId: "b-3" })).ok).toBe(true);
		const backToA = await runtime.handleMemberRpc("m_fix", { ...boardWriteA, requestId: "b-4" });
		expect(backToA.ok, backToA.text).toBe(true);
		const readA = await runtime.handleMemberRpc("m_fix", { kind: "board", requestId: "b-read-A", generation: 1 });
		expect(readA.text).toContain("state-A");
		expect(readA.text).not.toContain("state-B");

		// Expire the shape cache entry and verify a genuinely later call executes normally
		const shapeCache = (runtime as unknown as { memberRpcShapeReplies: Map<string, { reply: unknown; completedAt: number }> }).memberRpcShapeReplies;
		for (const entry of shapeCache.values()) {
			entry.completedAt -= MEMBER_RPC_SHAPE_REPLAY_TTL_MS + 1_000;
		}
		const afterTtl = await runtime.handleMemberRpc("m_fix", { ...boardWriteA, requestId: "b-5" });
		expect(afterTtl.ok, afterTtl.text).toBe(true);

		// Failed RPCs (ok: false) must never be cached for shape replay
		const badBoard = { kind: "board", generation: 1, oldText: "not-present-yet", newText: "replaced" } as const;
		const fail1 = await runtime.handleMemberRpc("m_fix", { ...badBoard, requestId: "b-fail-1" });
		expect(fail1.ok).toBe(false);
		expect(shapeCache.has(memberRpcShapeKey("m_fix", 1, { ...badBoard, requestId: "b-fail-1" }))).toBe(false);
	} finally {
		await runtime?.stopAndWait?.();
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
