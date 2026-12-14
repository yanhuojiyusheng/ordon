import { expect, it, } from "vitest";
import { buildSampleTeam, callTool, deferred, initGitRepo, rtOf, textOf, type TestRuntime } from "./_task-model-fixture.ts";
import { stewardPaths, notesFile, } from "../../src/project/paths.ts";
import * as __load4 from "../../src/rack/member-tasks.ts";
import * as __load1 from "../../src/rack/rack-protocol.ts";
import * as __load2 from "../../src/tools/boss/rework-task.ts";
import { createTalkTool as createBossTalkTool } from "../../src/tools/boss/talk.ts";
import * as __load5 from "../../src/tools/boss/update-task.ts";
import * as __load0 from "../../src/tools/member/index.ts";
import * as __load7 from "../../src/tools/member/report.ts";
import { createDeliverTool } from "../../src/tools/member/deliver.ts";
import * as __load3 from "../../src/tools/member/rework-task.ts";
import { createTalkTool as createMemberTalkTool } from "../../src/tools/member/talk.ts";
import * as __load6 from "../../src/tools/member/update-task.ts";
import { hireApproved } from "../helpers/team-factory.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { RackEvent } from "../../src/rack/rack-protocol.ts";
import type { ReportEvent } from "../../src/workflow/runtime-types.ts";

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("deliver auto-binds a single active taskId: one active task is completed into pending_review, while zero or multiple parallel unsettled tasks are explicitly rejected", async () => {
	const { createMemberTools } = __load0;
	const emitted: RackEvent[] = [];
	let openTasks: Array<{ taskId: string; state: string }> = [];
	const tools = createMemberTools(
		["deliver", "report"],
		1,
		"worker",
		"fix",
		(ev: RackEvent) => {
			emitted.push(ev);
			return true;
		},
		() => {},
		undefined,
		() => openTasks,
	);
	const deliverTool = tools.find((t) => t.name === "deliver")!;
	const reportTool = tools.find((t) => t.name === "report")!;

	// 1) With zero open tasks, submitting deliver while omitting taskId must be rejected and must not emit an ownerless deliver event; progress/blocker may still be sent without taskId
	const zeroDone = await callTool(deliverTool, "r-zero", { summary: "submitting with no ticket" });
	expect(zeroDone.isError === true && emitted.length === 0, `deliver without a taskId and no unsettled tasks should be rejected: ${JSON.stringify(zeroDone)}`).toBeTruthy();
	const zeroProgress = await callTool(reportTool, "r-prog", { kind: "progress", text: "progress note for a plain question" });
	expect(!zeroProgress.isError && emitted.length === 1 && (emitted[0] as ReportEvent).taskId === undefined, "progress without a taskId is unaffected").toBeTruthy();

	// 2) With exactly one active task (even if one more is queued), omitting taskId auto-fills that active taskId
	openTasks = [
		{ taskId: "t-sole-active", state: "active" },
		{ taskId: "t-queued-next", state: "queued" },
	];
	const autoBound = await callTool(deliverTool, "r-auto", { summary: "Fix complete and verified" });
	const lastEvent = emitted.at(-1) as { kind?: string; taskId?: string } | undefined;
	expect(!autoBound.isError &&
			autoBound.details?.taskId === "t-sole-active" &&
			lastEvent?.kind === "deliver" &&
			lastEvent?.taskId === "t-sole-active", `a single active ticket must auto-bind even without taskId: ${JSON.stringify({ autoBound, last: lastEvent })}`).toBeTruthy();

	// 3) With >=2 parallel active tasks, omitting taskId must be rejected and the candidate ids listed
	openTasks = [
		{ taskId: "t-par-1", state: "active" },
		{ taskId: "t-par-2", state: "active" },
	];
	const prevCount = emitted.length;
	const multiDone = await callTool(deliverTool, "r-multi", { summary: "parallel submission missing taskId" });
	const multiText = multiDone.content?.[0]?.text ?? "";
	expect(multiDone.isError === true &&
			emitted.length === prevCount &&
			multiText.includes("t-par-1") &&
			multiText.includes("t-par-2"), `with several parallel active tickets, omitting taskId should be rejected and list candidates: ${JSON.stringify(multiDone)}`).toBeTruthy();
});

it("rework_task is raised to 2400 chars (dropping the Schema maxLength for a friendly error) and persists the latest rework request into the state block and get_task; talk to a pending_review report also adds a rework_task hint", async () => {
	const { REWORK_MAX_CHARS, TALK_MAX_CHARS, validateReworkText } = __load1;
	const { createReworkTaskTool } = __load2;
	const { createMemberReworkTaskTool } = __load3;
	const { readMemberTasksFromDisk } = __load4;

	expect(REWORK_MAX_CHARS === 2400 && TALK_MAX_CHARS === 400, `REWORK_MAX_CHARS should be 2400 while TALK_MAX_CHARS stays 400: ${REWORK_MAX_CHARS}/${TALK_MAX_CHARS}`).toBeTruthy();
	const midText = `please fix the empty-array and concurrency-lock boundary: ${"x".repeat(1650)}`;
	expect(validateReworkText(midText).ok, "a 1650+ char rework request must be accepted").toBe(true);
	expect(validateReworkText("x".repeat(2401)).ok, "a rework request over 2400 chars must be blocked").toBe(false);

	const dir = initGitRepo("steward-rework-persist-");
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-rework-persist", deliverToBoss: () => {} }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		rt.pool.runTask = async () => ({ status: "done", text: "first round submitted" });
		try {
			const t1 = await rt.createTask("w1", "implement the cache-layer fix", undefined, undefined, { isolate: true });
			await rt.settlePending(3000);
			expect(rt.assignedTasksOf("w1")[0]?.state, "precondition: the ticket entered pending_review").toBe("pending_review");

			// 1) A supervisor talks to a subordinate holding only a pending_review task (with or without taskId): the factual question is not blocked, but a prominent warning says code changes require rework_task
			const talkNoId = await rt.sendTalk("boss", "w1", "did you cover the null-pointer branch?");
			expect(talkNoId.ok && talkNoId.message.includes("rework_task") && talkNoId.message.includes(t1.taskId), `talk from a superior to a pending_review report must carry a rework_task hint: ${talkNoId.message}`).toBeTruthy();

			// 2) The talk and rework_task tool schemas no longer hard-code maxLength; when too long, execute() returns the exact character count plus a Chinese-side hint
			const emitted: ReportEvent[] = [];
			const mgrRework = createMemberReworkTaskTool(1, (ev: RackEvent) => { emitted.push(ev as ReportEvent); return true; });
			const bossRework = createReworkTaskTool(() => rt as unknown as StewardRuntime);
			const bossTalk = createBossTalkTool(() => rt as unknown as StewardRuntime);
			const memberTalk = createMemberTalkTool(1, "worker", "core", () => true);
			expect((mgrRework.parameters.properties.text as { maxLength?: number }).maxLength).toBeUndefined();
			expect((bossRework.parameters.properties.text as { maxLength?: number }).maxLength).toBeUndefined();
			expect((bossTalk.parameters.properties.text as { maxLength?: number }).maxLength).toBeUndefined();
			expect((memberTalk.parameters.properties.text as { maxLength?: number }).maxLength).toBeUndefined();

			const overRework = await callTool(mgrRework, "m-rw-over", { taskId: t1.taskId, text: "x".repeat(2405) });
			expect(overRework.isError).toBe(true);
			expect(textOf(overRework)).toContain("2405/2400 chars");
			const overTalk = await callTool(memberTalk, "m-talk-over", { target: "boss", text: "y".repeat(412) });
			expect(overTalk.isError).toBe(true);
			expect(textOf(overTalk)).toContain("412/400 chars");

			// 3) Both Boss and Member tools accept 1650+ and <=2400 character rework instructions and persist lastReworkText into the ledger;
			//    [TASKS] Current is inlined truncated to 1200 characters with a get_task pointer, and get_task on both sides shows the full text.
			const mgrOk = await callTool(mgrRework, "m-rw", { taskId: t1.taskId, text: midText });
			expect(!mgrOk.isError && emitted.length === 1, `a manager rework_task should accept a 1650+ char instruction: ${JSON.stringify(mgrOk)}`).toBeTruthy();

			// The fixture dispatches programmatically (bypassing create_task's gate); keep the default gate and declare the emergency bypass explicitly so this test stays about rework text handling.
			const rwRes = await callTool(bossRework, "b-rw", { taskId: t1.taskId, text: midText, overrideManager: true });
			expect(!rwRes.isError && rwRes.details?.status === "reworked", `the boss rework_task should accept a 1650+ char instruction: ${JSON.stringify(rwRes)}`).toBeTruthy();

			const stored = rt.assignedTasksOf("w1").find((r) => r.taskId === t1.taskId);
			expect(stored?.lastReworkText, `tasks.json must persist lastReworkText: ${JSON.stringify(stored)}`).toBe(midText);

			const memberCtx = rt.memberContextOf("w1")!;
			expect(
				memberCtx?.state.includes("[LATEST REWORK]") &&
					memberCtx.state.includes("please fix the empty-array and concurrency-lock boundary") &&
					memberCtx.state.includes(`… [truncated; full rework request: get_task({ taskId: "${t1.taskId}" })]`),
				`the member state block [TASKS] Current should inject the latest rework request and add a get_task pointer past 1200 chars: ${memberCtx?.state}`,
			).toBeTruthy();
			const bossTaskView = rt.getTaskText({ taskId: t1.taskId });
			const memberDiskView = readMemberTasksFromDisk(rt.paths.root, "w1", "worker", t1.taskId);
			expect(bossTaskView.includes(midText) && memberDiskView.includes(midText), "get_task on both sides should show the full 1650+ char latest rework request").toBeTruthy();

			await rt.settlePending(3000);
			await rt.stopAndWait();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("update_task with an unconfirmed push / an insert that never completes: reply promptly with saved and best-effort, the wake points at the ledger, and the next round reads it after recovery", async () => {
	const { createUpdateTaskTool } = __load5;
	const { createMemberUpdateTaskTool } = __load6;
	const dir = mkdtempSync(join(tmpdir(), "steward-update-delivery-"));
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-update-delivery", deliverToBoss: () => {} }));
		const originalSync = rt.syncMemberContext;
		// Synthesize an active member task: insert is emptied first so no round really starts.
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		const task = await rt.createTask("Ash", "initial contract", "m_fix");
		expect(typeof task.taskId, `it should create the member ticket: ${JSON.stringify(task)}`).toBe("string");

		// 1) Normal member entry: a state-block push never receipts, and an active round's insert never completes; it must not wait 30s or a fully idle round.
		rt.syncMemberContext = () => new Promise(() => {});
		rt.pool.insert = () => new Promise(() => {});
		const emitted: ReportEvent[] = [];
		const memberTool = createMemberUpdateTaskTool(
			1,
			(event: RackEvent) => {
				emitted.push(event as ReportEvent);
				return true;
			},
			(request) => rt.handleMemberRpc("m_fix", request),
		);
		const started = Date.now();
		const memberRes = await callTool(memberTool, "u-hang", { taskId: task.taskId, goal: "goal after an unconfirmed push" });
		const elapsed = Date.now() - started;
		expect(elapsed, `an unconfirmed push plus an insert that never completes must still return promptly, actual ${elapsed}ms`).toBeLessThan(2000);
		const memberText = memberRes.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
		expect(!memberRes.isError && memberRes.details?.status === "completed"
				&& memberText.includes("saved to the task ledger")
				&& memberText.includes("best effort")
				&& memberText.includes(`get_task({ taskId: "${task.taskId}" })`)
				&& memberText.includes("no need to call update_task again"), `the member entry should report saved-but-unconfirmed sync: ${JSON.stringify(memberRes)}`).toBeTruthy();
		expect(emitted.length, `a synchronous RPC must not fall back to one-way events: ${JSON.stringify(emitted)}`).toBe(0);
		expect(rt.getTaskText({ taskId: task.taskId }).includes("goal after an unconfirmed push"), "the ledger body must be updated").toBeTruthy();

		// 2) The boss entry point is likewise not dragged by a suspended insert.
		const bossTool = createUpdateTaskTool(() => rt as unknown as StewardRuntime);
		const bossStarted = Date.now();
		const bossRes = await callTool(bossTool, "u-boss-hang", { taskId: task.taskId, goal: "goal after an unconfirmed boss entry", overrideManager: true });
		expect(Date.now() - bossStarted, "the boss entry must not wait on an insert that never completes").toBeLessThan(2000);
		const bossText = bossRes.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
		expect(!bossRes.isError && bossRes.details?.status === "updated" && bossRes.details?.state === "active" && bossText.includes("best effort") && bossText.includes("no need to call update_task again"), `the boss entry should return a best-effort receipt exposing the real state: ${bossText}`).toBeTruthy();
		expect(rt.getTaskText({ taskId: task.taskId }).includes("goal after an unconfirmed boss entry"), "the ledger body must be updated").toBeTruthy();

		// 3) Recovery: once it is no longer suspended, the next sync rebuilds the ledger's latest contract.
		rt.syncMemberContext = originalSync;
		rt.pool.insert = async () => "";
		await rt.syncMemberContext("w1", true);
		expect(rt.memberContextOf("w1")!.state.includes("goal after an unconfirmed boss entry"), "the next round after recovery should read the latest contract").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("pending_review member update_task: a rejected / never-returning / promptly confirming rework all return updated with the saved contract; an unconfirmed one must not be hard-judged or push a retry", async () => {
	const { createMemberUpdateTaskTool } = __load6;
	const dir = mkdtempSync(join(tmpdir(), "steward-update-pending-"));
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-update-pending", deliverToBoss: () => {} }));
		// Synthesize pending_review: the first round submits normally and never changes its story afterwards.
		rt.pool.runTask = async () => ({ status: "done", text: "first round done, awaiting acceptance" });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		rt.syncMemberContext = async () => {};
		const task = await rt.createTask("w1", "initial contract awaiting acceptance", "m_fix");
		await rt.settlePending(2000);
		const pendingRec = rt.assignedTasksOf("w1").find((r) => r.taskId === task.taskId);
		expect(pendingRec?.state, `precondition: the task should be in pending_review: ${JSON.stringify(pendingRec)}`).toBe("pending_review");

		const originalRework = rt.tasks.reworkTask;
		const runMemberUpdate = async (suffix: string) => {
			const tool = createMemberUpdateTaskTool(1, () => true, (request) => rt.handleMemberRpc("m_fix", request));
			const started = Date.now();
			const res = await callTool(tool, `u-${suffix}`, { taskId: task.taskId, goal: `new contract after ${suffix}` });
			return { res, elapsed: Date.now() - started };
		};
		const recOf = () => rt.assignedTasksOf("w1").find((r) => r.taskId === task.taskId);
		const textOf = (res: { content: Array<{ type: string; text?: string }> }): string =>
			res.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");

		// 1) reworkTask throws (the anomaly comes after the contract/rework state is already persisted): the RPC must not report the whole update as failed.
		rt.tasks.reworkTask = async () => {
			rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
				const rec = tasks.get(task.taskId);
				if (rec) {
					rec.state = "active";
					rec.lastReworkText = "test error: synchronous throw";
					markDirty();
				}
			});
			throw new Error("test error: synchronous throw");
		};
		const thrown = await runMemberUpdate("exception-rejected");
		expect(!thrown.res.isError && thrown.res.details?.status === "completed" && thrown.res.details?.reactivated === undefined
				&& textOf(thrown.res).includes("contract was saved but the rework result is unconfirmed")
				&& textOf(thrown.res).includes(`get_task({ taskId: "${task.taskId}" })`)
				&& !textOf(thrown.res).includes("rework was confirmed")
				&& !textOf(thrown.res).includes("Retry"), `a throwing rework should return updated reporting only unconfirmed: ${JSON.stringify(thrown.res)}`).toBeTruthy();
		expect(recOf()?.state, "after a throwing rework the persisted ledger state must not be rolled back").toBe("active");
		expect(rt.getTaskText({ taskId: task.taskId }).includes("new contract after exception-rejected"), "the ledger body must be updated when rework throws").toBeTruthy();
		// Restore the pending-review precondition for later scenarios (the throwing simulation itself already persisted active).
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			const rec = tasks.get(task.taskId);
			if (rec) {
				rec.state = "pending_review";
				rec.lastReworkText = undefined;
				markDirty();
			}
		});

		// 1b) An explicit rejection (ok:false returned promptly): the ledger stays pending_review and the contract is saved; it must not be reported as an update failure.
		rt.tasks.reworkTask = async () => ({ ok: false, status: "blocked", message: "test rejection: ownership reassigned" });
		const rejected = await runMemberUpdate("explicitly rejected");
		expect(!rejected.res.isError && rejected.res.details?.status === "completed" && rejected.res.details?.reactivated === undefined
				&& textOf(rejected.res).includes("saved to the task ledger") && textOf(rejected.res).includes("rework was not activated") && textOf(rejected.res).includes("test rejection: ownership reassigned")
				&& !textOf(rejected.res).includes("rework result is unconfirmed"), `an explicit rejection should return updated keeping the reason: ${JSON.stringify(rejected.res)}`).toBeTruthy();
		expect(recOf()?.state, "after an explicit rejection the ledger stays pending_review").toBe("pending_review");
		expect(rt.getTaskText({ taskId: task.taskId }).includes("new contract after explicitly rejected"), "the ledger body must be updated on explicit rejection").toBeTruthy();

		// 2) reworkTask never returns: the boundary only waits briefly instead of exhausting the RPC; it must not hard-judge success/failure, nor invite retries.
		rt.tasks.reworkTask = () => new Promise(() => {});
		const hung = await runMemberUpdate("unconfirmed");
		expect(hung.elapsed, `a never-returning reworkTask must still return after a short wait, actual ${hung.elapsed}ms`).toBeLessThan(2500);
		expect(!hung.res.isError && hung.res.details?.status === "completed"
				&& textOf(hung.res).includes("the contract was saved but the rework result is unconfirmed")
				&& textOf(hung.res).includes(`get_task({ taskId: "${task.taskId}" })`)
				&& textOf(hung.res).includes("do not trigger rework_task again")
				&& !textOf(hung.res).includes("do not retry")
				&& !textOf(hung.res).includes("rework was confirmed"), `an unconfirmed rework should return updated without pushing a retry: ${JSON.stringify(hung.res)}`).toBeTruthy();
		expect(recOf()?.state, "an unconfirmed result must not change the ledger state").toBe("pending_review");
		expect(rt.getTaskText({ taskId: task.taskId }).includes("new contract after unconfirmed"), "the ledger body must be updated while unconfirmed").toBeTruthy();

		// 3) Normally prompt: the real reworkTask succeeds and the real state plus confirmation are reported.
		rt.tasks.reworkTask = originalRework;
		rt.pool.runTask = () => new Promise(() => {});
		const timely = await runMemberUpdate("confirmed");
		const confirmedRec = recOf();
		expect(!timely.res.isError && timely.res.details?.status === "completed" && timely.res.details?.reactivated === true
				&& (confirmedRec?.state === "active" || confirmedRec?.state === "queued")
				&& textOf(timely.res).includes("rework was confirmed")
				&& textOf(timely.res).includes(confirmedRec?.state === "queued" ? "requeued as queued" : "reactivated as active"), `a promptly confirmed rework should return the real active/queued state as confirmed: ${JSON.stringify({ res: timely.res, state: confirmedRec?.state })}`).toBeTruthy();
		expect(rt.getTaskText({ taskId: task.taskId }).includes("new contract after confirmed"), "the ledger body must be updated on a normal rework").toBeTruthy();
		// 3b) A queued confirmation state (the member still has a running round, so the rework joins the tail): the receipt must carry the "requeued... switched back automatically" suffix instead of only the state value; the active state must not carry it by mistake.
		expect(!textOf(timely.res).includes("requeued as queued"), `an active restart receipt must not carry a queued suffix: ${textOf(timely.res)}`).toBeTruthy();
		const queuedReentry = await (async () => {
			// Rebuild the pending-review precondition, then synthesize a queued terminal state: only the pending_review entry goes through the rework observation branch.
			rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
				const rec = tasks.get(task.taskId);
				if (rec) {
					rec.state = "pending_review";
					rec.lastReworkText = undefined;
					markDirty();
				}
			});
			rt.tasks.reworkTask = async () => {
				// Synthesize the ledger terminal state only: the rework was persisted as queued so the later reload can read it.
				rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
					const rec = tasks.get(task.taskId);
					if (rec) {
							rec.state = "queued";
							rec.lastReworkText = "queued rework: fix the deadlock";
							markDirty();
						}
				});
				return { ok: true, taskId: task.taskId, target: "w1", codename: "Ash", message: "queued rework recorded" };
			};
			return runMemberUpdate("queued");
		})();
		expect(!queuedReentry.res.isError && queuedReentry.res.details?.status === "completed" && queuedReentry.res.details?.reactivated === true
				&& queuedReentry.res.details?.state === "queued"
				&& recOf()?.state === "queued"
				&& textOf(queuedReentry.res).includes("requeued as queued; it switches back to the worktree automatically once the member's current task finishes")
				&& textOf(queuedReentry.res).includes("rework was confirmed"), `a queued confirmation receipt must carry the auto-requeue suffix: ${JSON.stringify({ res: queuedReentry.res, state: recOf()?.state })}`).toBeTruthy();

		// 4) The rework is persisted but the ledger re-read fails: the receipt must explicitly mark stateReloadFailed instead of leaving an absent state that reads as "state is fine".
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			const rec = tasks.get(task.taskId);
			if (rec) {
				rec.state = "pending_review";
				rec.lastReworkText = undefined;
				markDirty();
			}
		});
		const originalReload = rt.tasks.reloadAssignedTasks.bind(rt.tasks);
		// The re-read failure is keyed on "the simulated rework already happened", never on a call count: the update entry path re-reads the
		// ledger several times (the in-lock roster refresh included), and how many times is not part of the behaviour under test.
		let reworkDone = false;
		rt.tasks.reworkTask = async () => {
			reworkDone = true;
			return { ok: true, taskId: task.taskId, target: "w1", codename: "Ash", message: "rework recorded" };
		};
		rt.tasks.reloadAssignedTasks = (force = false) => {
			if (reworkDone) throw new Error("test re-read failure: the ledger is temporarily unreadable");
			originalReload(force);
		};
		try {
			const reloadFailed = await rt.updateTask("m_fix", task.taskId, { goal: "new contract after re-read failure" });
			expect(reloadFailed.ok && reloadFailed.stateReloadFailed === true && reloadFailed.state === undefined
					&& reloadFailed.message.includes("ledger re-read failed")
					&& reloadFailed.message.includes("current state is unknown")
					&& !reloadFailed.message.includes("rework was confirmed"), `a re-read failure must be distinguishable from a normal unconfirmed result: ${JSON.stringify(reloadFailed)}`).toBeTruthy();
		} finally {
			rt.tasks.reloadAssignedTasks = originalReload;
		}
		expect(rt.getTaskText({ taskId: task.taskId }).includes("new contract after re-read failure"), "the ledger body must still be updated after a re-read failure").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("member management tools via synchronous RPC: return the real taskId/board/diff/error in the same turn with zero [from steward] wakeups, and worktree init plus over-threshold hire never deadlock", async () => {
	const { createMemberTools } = __load0;
	const { toolsForRole } = __load1;

	const dir = initGitRepo("steward-member-sync-rpc-");
	try {
		buildSampleTeam(dir);
		let resolveDialog: ((approved: boolean) => void) | undefined;
		const rt: TestRuntime = rtOf(new StewardRuntime({
			cwd: dir,
			sessionId: "sess-member-sync-rpc",
			deliverToBoss: () => {},
			requestHireApproval: () =>
				new Promise((resolve) => {
					resolveDialog = resolve;
				}),
		}));
		const stewardWakeups: Array<{ name: string; text: string }> = [];
		rt.pool.insert = async (name, text) => {
			if (text.startsWith("[from steward]")) stewardWakeups.push({ name, text });
			return "";
		};
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {};
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		rt.pool.runTask = async () => ({ status: "done", text: "execution finished" });
		try {
			const emittedFallback: ReportEvent[] = [];
			const toolList = createMemberTools(
				toolsForRole("manager"),
				1,
				"manager",
				"fix",
				(ev: RackEvent) => {
					emittedFallback.push(ev as ReportEvent);
					return true;
				},
				() => {},
				undefined,
				() => [],
				"",
				(req) => rt.handleMemberRpc("m_fix", req),
			);
			const toolByName = new Map(toolList.map((t) => [t.name, t] as const));

			// 1) board writes and reads get the real board text straight in the same turn's tool_result, emitting no legacy unidirectional event and no [from steward] wake-up
			const bWrite = await callTool(toolByName.get("board"), "rpc-b1", { content: "# fix conventions\nsmallest change only" });
			expect(!bWrite.isError && bWrite.details?.status === "completed", `the board write should complete synchronously: ${JSON.stringify(bWrite)}`).toBeTruthy();
			const bRead = await callTool(toolByName.get("board"), "rpc-b2", {});
			expect(!bRead.isError && textOf(bRead).includes("smallest change only"), `the board read should return board content in the same turn: ${JSON.stringify(bRead)}`).toBeTruthy();

			// 2) worktree init creates the department branch synchronously inside a running turn and returns its path, without deadlocking on its own waitForIdle
			const wtInit = await callTool(toolByName.get("worktree"), "rpc-wt1", { action: "init" });
			expect(!wtInit.isError && wtInit.details?.status === "completed" && typeof wtInit.details?.branch === "string", `worktree init should return the new department main-branch info synchronously: ${JSON.stringify(wtInit)}`).toBeTruthy();

			// 3) An approval-free hire is registered in milliseconds in the same turn, so a create_task in that same turn can dispatch immediately and get the real taskId
			const hireRes = await callTool(toolByName.get("hire"), "rpc-h1", {
				members: [{ name: "r_sync", codename: "Rex", role: "reviewer" }],
			});
			expect(!hireRes.isError && hireRes.details?.status === "completed" && rt.team.members.r_sync!, `an approval-free hire should join the roster in the same turn: ${JSON.stringify(hireRes)}`).toBeTruthy();

			const noteRes = await callTool(toolByName.get("note"), "rpc-n1", { target: "r_sync", text: "watch the lock boundary" });
			expect(!noteRes.isError && noteRes.details?.status === "completed", `the note should persist synchronously: ${JSON.stringify(noteRes)}`).toBeTruthy();

			const createRes = await callTool(toolByName.get("create_task"), "rpc-c1", {
				target: "r_sync",
				goal: "check the state-lock boundary",
			});
			const createdTaskId = createRes.details?.taskId;
			expect(!createRes.isError && typeof createdTaskId === "string" && createdTaskId.startsWith("t-"), `create_task must return the real taskId in the same-turn tool_result: ${JSON.stringify(createRes)}`).toBeTruthy();
			await rt.settlePending(3000);

			// 4) An unauthorized operation returns isError: true in the same turn; legitimate update_task / rework_task / finish_task / fire cause zero [from steward] wake-ups throughout
			const badCreate = await callTool(toolByName.get("create_task"), "rpc-c-bad", { target: "boss", goal: "reverse dispatch" });
			expect(badCreate.isError === true && textOf(badCreate).includes("Refused"), `an unauthorized dispatch should error in the same turn: ${JSON.stringify(badCreate)}`).toBeTruthy();

			const updRes = await callTool(toolByName.get("update_task"), "rpc-u1", { taskId: createdTaskId, verify: "add lock checks" });
			expect(!updRes.isError && updRes.details?.status === "completed", `update_task should return synchronously: ${JSON.stringify(updRes)}`).toBeTruthy();
			await rt.settlePending(3000);

			const finishRes = await callTool(toolByName.get("finish_task"), "rpc-f1", { taskId: createdTaskId });
			expect(!finishRes.isError && finishRes.details?.status === "completed", `finish_task should close synchronously: ${JSON.stringify(finishRes)}`).toBeTruthy();

			const fireRes = await callTool(toolByName.get("fire"), "rpc-fire1", { names: ["r_sync"] });
			expect(!fireRes.isError && !rt.team.members.r_sync!, `fire should remove the member synchronously: ${JSON.stringify(fireRes)}`).toBeTruthy();
			expect(emittedFallback.length, `with callHost injected the legacy one-way emit must not be used: ${emittedFallback.length}`).toBe(0);
			expect(stewardWakeups.length, `synchronous RPC must not inject redundant [from steward] wakeups into the manager session: ${JSON.stringify(stewardWakeups)}`).toBe(0);

			// 5) A hire at 10+ members with a single batch of >=30% triggers human approval: it returns status="pending" at once without blocking the tool call, and the manager is notified asynchronously after the user decides
			// buildSampleTeam already has 7 members: top up 2 to 9 without approval (<10 is approval-free), then hire 3 in one batch (9+3=12>=10 and 3>=ceil(9*0.3)=3), which triggers human approval
			await rt.hire([
				{ name: "extra1", codename: "Owen", role: "worker", department: "fix" },
				{ name: "extra2", codename: "Olga", role: "worker", department: "fix" },
			]);
			expect(Object.keys(rt.team.members).length, `precondition: the team already has 9 members (actual ${Object.keys(rt.team.members).length})`).toBe(9);
			const bigHire = await callTool(toolByName.get("hire"), "rpc-h-big", {
				members: [
					{ name: "b1", codename: "Bea", role: "worker" },
					{ name: "b2", codename: "Ben", role: "worker" },
					{ name: "b3", codename: "Bly", role: "worker", },
				],
			});
			expect(!bigHire.isError && bigHire.details?.status === "pending" && typeof resolveDialog === "function", `an over-threshold hire should return pending immediately instead of blocking on a dialog: ${JSON.stringify(bigHire)}`).toBeTruthy();
			resolveDialog!(true);
			for (let i = 0; i < 30 && !rt.team.members.b1!; i += 1) {
				await new Promise((r) => setTimeout(r, 10));
			}
			expect(Boolean(rt.team.members.b1!) && stewardWakeups.some((w) => w.name === "m_fix" && w.text.includes("Bea")), `after user approval the roster should be updated and a decision notice delivered to the requesting manager: ${JSON.stringify(stewardWakeups)}`).toBeTruthy();

			await rt.stopAndWait();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/notes-unreadable: an unreadable handover note must not block dispatch or the state block, and the next refresh after fixing the file restores the note", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-notes-unreadable-"));
	try {
		buildSampleTeam(dir);
		const paths = stewardPaths(dir);
		const runtime: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-notes-unreadable", deliverToBoss: () => {} }));
		const started = deferred<void>();
		const hold = deferred<void>();
		runtime.pool.runTask = async () => {
			started.resolve();
			await hold.promise;
			return { status: "done", text: "finished normally despite the broken note" };
		};
		// A note that exists but cannot be read (a directory stands in for a permission/corruption read failure): existsSync is true and readFileSync always throws.
		const notePath = notesFile(paths, "w1");
		mkdirSync(notePath, { recursive: true });
		try {
			const task = await runtime.createTask("w1", "must still take work with an unreadable note");
			const ran = await Promise.race([
				started.promise.then(() => true),
				new Promise((resolve) => setTimeout(() => resolve(false), 500)),
			]);
			expect(ran, `a failing read of the optional handover note must not block normal dispatch: runTask was not triggered (task=${task.taskId})`).toBeTruthy();
			const ctx = runtime.memberContextOf("w1")!;
			expect(ctx.state.includes(task.taskId) && ctx.state.includes("must still take work with an unreadable note"), "the [TASKS] state block must still be generated").toBeTruthy();
			expect(!ctx.state.includes("[NOTES]"), `a failed note read must not fabricate a notes section: ${ctx.state.slice(0, 200)}`).toBeTruthy();

			hold.resolve();
			await runtime.settlePending(3000);
			const settled = runtime.snapshotReloadTasks().find((item) => item.taskId === task.taskId);
			expect(!settled, `the task should settle and leave pending normally instead of getting stuck as failed: ${JSON.stringify(settled)}`).toBeTruthy();

			// Once the file is fixed the next refresh must recover the note (an optional failure only affects this read and leaves no sticky state).
			rmSync(notePath, { recursive: true, force: true });
			writeFileSync(notePath, "restored handover note: continue per the plan", "utf8");
			await runtime.syncMemberContext("w1", true);
			const recovered = runtime.memberContextOf("w1")!;
			expect(recovered.state.includes("[NOTES]") && recovered.state.includes("restored handover note"), "after the note is fixed the refresh should restore the [NOTES] section").toBeTruthy();
		} finally {
			hold.resolve();
			await runtime.settlePending(1000).catch(() => {});
			runtime.stopAndWait?.();
			runtime.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/report-task-id: an explicitly invalid or someone else's ticket id must not be accepted", async () => {
	const { createReportTool } = __load7;
	const emitted: RackEvent[] = [];
	const own = () => [{ taskId: "t-own-1", state: "active" }];
	const reportTool = createReportTool(1, "worker", "fix", (ev: RackEvent) => { emitted.push(ev); return true; }, undefined, own);
	const deliverTool = createDeliverTool(1, "worker", (ev: RackEvent) => { emitted.push(ev); return true; }, own);
	const replyOf = (result: { content?: Array<{ type: string; text?: string }> }): string =>
		result.content?.map((c) => c.text ?? "").join("") ?? "";

	// An explicit task id belonging to someone else must be rejected without delivery.
	const foreign = await callTool(deliverTool, "r1", { summary: "submitting", taskId: "t-other-9" });
	expect(foreign.isError && emitted.length === 0, `another member's ticket id must be rejected without delivery: ${JSON.stringify(foreign)}`).toBeTruthy();
	expect(replyOf(foreign).includes("t-other-9") && replyOf(foreign).includes("t-own-1"), `the rejection must name the wrong id and the deliverable tickets: ${replyOf(foreign)}`).toBeTruthy();

	const missing = await callTool(deliverTool, "r2", { summary: "submitting", taskId: "t-missing" });
	expect(missing.isError && emitted.length === 0, `a nonexistent id must be rejected: ${JSON.stringify(missing)}`).toBeTruthy();

	const badProgress = await callTool(reportTool, "r3", { text: "progress", kind: "progress", taskId: "t-other-9" });
	expect(badProgress.isError && emitted.length === 0, `progress must not borrow another member's id either: ${JSON.stringify(badProgress)}`).toBeTruthy();

	const good = await callTool(deliverTool, "r4", { summary: "submitting", taskId: "t-own-1" });
	expect(!good.isError && emitted.length === 1 && (emitted[0] as { taskId?: string }).taskId === "t-own-1", `one's own unsettled id must be accepted normally: ${JSON.stringify(good)}`).toBeTruthy();

	const auto = await callTool(deliverTool, "r5", { summary: "submitting" });
	expect(!auto.isError && emitted.length === 2 && (emitted[1] as { taskId?: string }).taskId === "t-own-1", `with no id and one active ticket it still auto-binds: ${JSON.stringify(auto)}`).toBeTruthy();
});

it("talk taskId validation: allow the sender\'s own task and tasks assigned by the recipient, still block unrelated third-party tickets and suggest omitting taskId", async () => {
	const dir = initGitRepo("steward-talk-taskid-");
	try {
		const runtime = new StewardRuntime({ cwd: dir, sessionId: "sess-talk-taskid", deliverToBoss: () => {} });
		const rt = rtOf(runtime);
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		rt.pool.runTask = async () => ({ status: "done", text: "done" });
		try {
			await hireApproved(runtime, [
				{ name: "an", codename: "Ana", role: "manager", department: "platform" },
				{ name: "zhou", codename: "Bo", role: "worker", department: "platform" },
				{ name: "lu", codename: "Lu", role: "worker", department: "platform" },
				{ name: "chen", codename: "Reed", role: "reviewer", department: "platform" },
			]);
			const deptTask = await runtime.createTask("an", "platform overall task");
			const zhouTask = await runtime.createTask("zhou", "Bo task", "an", undefined, { readOnly: true });
			const luTask = await runtime.createTask("lu", "Lu task", "an", undefined, { readOnly: true });
			const chenTask = await runtime.createTask("chen", "Reed review ticket", "an");
			await runtime.settlePending(3000);

			// 1) A subordinate sends talk to the manager with its own taskId (reproducing A-zhou -> Xiao An), which must pass
			const subToMgrOwn = await runtime.sendTalk("zhou", "an", "confirm the boundary conditions", zhouTask.taskId);
			expect(subToMgrOwn.ok, `a report asking the manager with its own taskId must be allowed: ${subToMgrOwn.message}`).toBe(true);

			// 2) A subordinate asking the manager for the context of a sibling task the manager dispatched (recordById.assigner === target) also passes
			const subToMgrSibling = await runtime.sendTalk("zhou", "an", "is the Lu ticket interface settled", luTask.taskId);
			expect(subToMgrSibling.ok, `a report asking the assigning manager about a same-team ticket should be allowed: ${subToMgrSibling.message}`).toBe(true);

			// 3) A peer (reviewer -> worker) verifying facts with its own review taskId must pass
			const peerOwn = await runtime.sendTalk("chen", "zhou", "check that branch logic during review", chenTask.taskId);
			expect(peerOwn.ok, `a peer talking with its own taskId should be allowed: ${peerOwn.message}`).toBe(true);

			// 4) A manager aligning with a subordinate using the department parent task's taskId must pass
			const mgrParent = await runtime.sendTalk("an", "zhou", "align on the main-task context", deptTask.taskId);
			expect(mgrParent.ok, `a manager talking with its own parent-task taskId should be allowed: ${mgrParent.message}`).toBe(true);

			// 5) A manager messaging A-zhou but filling in Xiao Lu's taskId: still blocked, with the hint that taskId can be omitted
			const wrongSub = await runtime.sendTalk("an", "zhou", "add the tests", luTask.taskId);
			expect(wrongSub.ok).toBe(false);
			expect(wrongSub.message).toContain("unrelated to this conversation");
			expect(wrongSub.message).toContain("omit taskId");

			// 6) A peer, A-zhou, contacting Lao Chen but filling in an unrelated third party's (Xiao Lu's) taskId: still blocked
			const wrongPeer = await runtime.sendTalk("zhou", "chen", "take a quick look", luTask.taskId);
			expect(wrongPeer.ok).toBe(false);
			expect(wrongPeer.message).toContain("unrelated to this conversation");
		} finally {
			runtime.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
