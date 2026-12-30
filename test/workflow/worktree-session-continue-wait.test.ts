import { expect, it } from "vitest";
import { ordonPaths } from "../../src/project/paths.ts";
import * as hostModule from "../../src/rack/host.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import * as handoverModule from "../../src/workflow/handover.ts";
import * as __load0 from "../../src/workflow/task-journal.ts";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { freshProject, freshRepo, lastMessage, sseFrame, startStubModel, withResolvers } from "./_worktree-fixture.ts";


import * as runtimeModule from "../../src/workflow/runtime.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";

/** Wait for the abort signal: `runTask` always carries a signal when really dispatched, so this is taken as the case's premise. */
const untilAbort = (signal: AbortSignal | undefined): Promise<void> => {
	if (!signal) throw new Error("runTask never received an abort signal");
	return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
};

it("worktree: write tasks in the same round are each isolated, and a later arrival waits for the main-directory writer that already started", async () => {
	const dir = freshRepo("wt-dispatch-batch");
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, ["w1", "w2"].map((name) => ({ name, role: "worker" as const, department: "" })));
	saveTeam(paths, team);
	const runtime = new runtimeModule.OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	const seen = new Map<string, string | undefined>();
	const entered = withResolvers();
	const release = withResolvers();
	const taskName = (text: string): string => {
		const match = text.match(/New task (\S+?) \(/);
		if (!match) return text;
		const key = match[1];
		if (!key) return text;
		return runtime.assignedTasks.get(key)?.text ?? key;
	};
	try {
		runtime.pool.runTask = async (name, text) => {
			const job = taskName(text);
			seen.set(job, runtime.pool.memberDir(name));
			if (job === "solo") {
				entered.resolve();
				await release.promise;
			}
			return { status: "done", text: "done" };
		};
		const first = await runtime.talk("w1", "first");
		const second = await runtime.talk("w2", "second");
		await runtime.settlePending(3000);
		const a = runtime.worktreeOf(first.taskId)?.path;
		const b = runtime.worktreeOf(second.taskId)?.path;
			expect(a && b && a !== b && seen.get("first") === a && seen.get("second") === b, "when two writers are dispatched in one round, the first task must also start from its own checkout").toBeTruthy();
		await runtime.talk("w1", "solo");
		await entered.promise;
			expect(seen.has("solo") && seen.get("solo") === undefined, "with no parallel writer it still starts in the main directory").toBeTruthy();
		const later = await runtime.talk("w2", "later");
		await new Promise((resolve) => setImmediate(resolve));
			expect(!seen.has("later"), "when the main directory already has a writer, a later arrival should wait until it finishes").toBeTruthy();
		release.resolve();
		await runtime.settlePending(3000);
			expect(seen.has("later") && existsSync(later.reportPath), "it only starts and delivers the second task after the main directory frees up").toBeTruthy();
	} finally {
		release.resolve();
		await runtime.settlePending(3000);
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a member taking tasks back to back changes directories serially, and a running task cannot be merged or discarded", async () => {
	const { OrdonRuntime } = runtimeModule;
	const dir = freshRepo("wt-queue");
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	const entered = withResolvers();
	const release = withResolvers();
	const observed: Array<{ text: string; dir: string | undefined }> = [];
	try {
		runtime.writers.set("t-other", "w2");
		runtime.pool.runTask = async (name, text) => {
			observed.push({ text, dir: runtime.pool.memberDir(name) });
			if (observed.length === 1) {
				entered.resolve();
				await release.promise;
			}
			return { status: "done", text: `done ${text}` };
		};
		const one = await runtime.talk("w1", "first");
		await entered.promise;
		const two = await runtime.talk("w1", "second");
		await new Promise((resolve) => setImmediate(resolve));
			expect(observed.length === 1 && !runtime.worktreeOf(two.taskId), "the second task must not steal the first task's cwd").toBeTruthy();
			expect(!runtime.mergeWorktree(one.taskId).ok && !runtime.discardWorktree(one.taskId).ok, "a running isolated directory must be protected").toBeTruthy();
			expect(runtime.tracker.get("w1")?.taskId, "a queued task must not replace the current task state").toBe(one.taskId);
		release.resolve();
		await runtime.settlePending(3000);
			expect(observed.length === 2 && observed[0]?.dir !== observed[1]?.dir, "the two tasks should complete in their own isolated directories").toBeTruthy();
			expect([one, two].every((task) => existsSync(task.reportPath)), "both receipts must be written to disk").toBeTruthy();
			expect(runtime.pool.memberDir("w1") === undefined && runtime.discardWorktree(one.taskId).ok, "only after reset can it be discarded").toBeTruthy();
	} finally {
		release.resolve();
		await runtime.settlePending(3000);
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("resume: a session exit keeps the task, and manually resuming in the original session preserves the number, order and worktree", async () => {
	const dir = freshRepo("resume-worktree");
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const open = (sessionId: string): OrdonRuntime => new OrdonRuntime({ cwd: dir, sessionId, deliverToBoss: () => {} });
	const first = open("original");
	const entered = withResolvers();
	const observed: Array<{ text: string; dir: string | undefined; state: string }> = [];
	let restored: OrdonRuntime | undefined;
	let other: OrdonRuntime | undefined;
	try {
		first.writers.set("other-writer", "w2");
			first.writeNotes("w1", "keep the acceptance artifact");
		first.pool.runTask = async (_name, _text, _timeout, signal) => {
			entered.resolve();
			await untilAbort(signal);
			return { status: "failed", text: "", error: "interrupted" };
		};
			const original = await first.talk("w1", "check the workspace");
		await entered.promise;
		const checkout = first.worktreeOf(original.taskId)?.path;
			expect(checkout, "the original task should have an isolated directory").toBeTruthy();
			const second = await first.talk("w1", "then check the report");
		await first.stopAndWait();
		await first.settlePending();
			expect(!existsSync(original.reportPath) && !existsSync(second.reportPath), "a shutdown pauses, so no completion or failure receipt may be produced").toBeTruthy();
		other = open("other-session");
			expect(other.resumeTasks(), "another foreground session cannot resume these tasks").toBe(0);
			expect(!other.discardWorktree(original.taskId).ok, "a paused task still needs to keep its isolated directory").toBeTruthy();
		restored = open("original");
		const resumed = restored;
		resumed.pool.runTask = async (name, text) => {
			observed.push({ text, dir: resumed.pool.memberDir(name), state: resumed.memberContextOf(name)?.state ?? "" });
				return { status: "done", text: "checked" };
		};
		resumed.start();
		await new Promise((resolve) => setImmediate(resolve));
			expect(observed.length, "opening the original session must not auto-resume either").toBe(0);
			expect(restored.resumeTasks() === 2 && restored.resumeTasks() === 0, "resuming restores the original queue only once").toBeTruthy();
		await restored.settlePending();
			expect(observed.length === 2 && observed[0]?.dir === checkout && observed[1]?.dir === undefined, "a started task should continue in its original directory first, then queued tasks run normally").toBeTruthy();
			expect(observed[0]?.text.includes(original.taskId), "the resume instruction must state the original task number").toBeTruthy();
			expect(observed[0]?.state.includes("check the workspace"), `the restored active task state block must preserve the task content: ${observed[0]?.state}`).toBeTruthy();
		const restoredState = resumed.memberContextOf("w1")?.state ?? "";
			expect(restoredState.includes(original.taskId) && restoredState.includes(second.taskId), `the restored state block must keep both task ids in pending_review: ${restoredState}`).toBeTruthy();
			expect(restoredState.includes("keep the acceptance artifact"), `the restored task state block should carry the handover notes: ${restoredState}`).toBeTruthy();
			expect(existsSync(original.reportPath) && existsSync(second.reportPath), "the reports are delivered under the previous numbers").toBeTruthy();
	} finally {
		await first.stopAndWait();
		await restored?.stopAndWait();
		await other?.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("reload: only tasks interrupted this round are resumed, keeping the temporary session's numbers and working directory", async () => {
	const dir = freshRepo("reload-worktree");
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const open = () => new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	const previous = open();
	const entered = withResolvers();
	const replacement = open();
	try {
		previous.writers.set("other-writer", "w2");
		previous.pool.runTask = async (_name, _text, _timeout, signal) => {
			entered.resolve();
			await untilAbort(signal);
			return { status: "failed", text: "", error: "interrupted" };
		};
			const task = await previous.talk("w1", "check the scene");
		await entered.promise;
		const checkout = previous.worktreeOf(task.taskId)?.path;
			expect(checkout, "the task should enter the isolated directory first").toBeTruthy();
		const interrupted = previous.snapshotReloadTasks();
		await previous.stopAndWait();
			expect(!existsSync(task.reportPath), "a reload interruption must not settle the original task").toBeTruthy();
		const observed: Array<{ text: string; cwd: string | undefined }> = [];
		replacement.pool.runTask = async (name, text) => {
			observed.push({ text, cwd: replacement.pool.memberDir(name) });
				return { status: "done", text: "checking continued" };
		};
			expect(replacement.resumeTasks(), "a temporary session has no cross-process resume record").toBe(0);
			expect(replacement.resumeTasks(interrupted), "a reload should continue the original task held in memory").toBe(1);
		await replacement.settlePending();
			expect(observed.length === 1 && observed[0]?.cwd === checkout, "it should continue once in the original isolated directory").toBeTruthy();
			expect(observed[0]?.text.includes(`Resume task ${task.taskId}`), "it should send the member a continue instruction carrying the original number").toBeTruthy();
			expect(existsSync(task.reportPath), "it should reuse the original report path").toBeTruthy();
	} finally {
		await previous.stopAndWait();
		await replacement.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("resume: when a manager is paused the handover is kept and delivered after manual resume", async () => {
	const { dir, paths } = freshProject("resume-handover");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "m1", role: "manager", department: "docs" }]);
	saveTeam(paths, team);
	const { updateTasks } = __load0;
	updateTasks(paths, () => [{
			sessionId: "original", taskId: "wait-for-review", target: "m1", text: "summarize the review", sender: "boss",
		generation: 1, acceptedAt: Date.now(),
	}]);
		handoverModule.push(paths, "docs", { kind: "receipt", from: "Reviewer", to: "m1", text: "the review is complete" });
	const runtime = new OrdonRuntime({ cwd: dir, sessionId: "original", deliverToBoss: () => {} });
	const delivered: Array<{ name: string; text: string }> = [];
		runtime.pool.runTask = async () => ({ status: "done", text: "summary ready" });
	runtime.pool.insert = async (name, text) => {
		delivered.push({ name, text });
		return "";
	};
	try {
		runtime.start();
		await new Promise((resolve) => setImmediate(resolve));
			expect(delivered.length === 0 && runtime.handoverBacklog()[0]?.count === 1, "opening Pi must not wake a paused manager with a handover").toBeTruthy();
			expect(runtime.resumeTasks(), "it should resume the manager's original task").toBe(1);
		await runtime.settlePending();
		await new Promise((resolve) => setImmediate(resolve));
			expect(delivered.length === 1 && delivered[0]?.name === "m1" && delivered[0]?.text.includes("the review is complete"), "after resume the backlogged handover should be delivered to the original manager").toBeTruthy();
			expect(runtime.handoverBacklog().length, "a delivered handover is no longer backlogged").toBe(0);
	} finally {
		await runtime.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("wait: a real rack refuses an empty wait, and after a blocking report it resumes on a message or on expiry, with the original dispatch returning only once", async () => {
	const { dir, paths } = freshProject("rack-wait");
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	const requests: string[] = [];
	let pendingWait = false;
	const model = await startStubModel(async (request, response) => {
		const { text } = await lastMessage(request);
		requests.push(text);
		let delta: Record<string, unknown>;
		let finish: string | null = "stop";
			if (text === "empty wait") {
			delta = { tool_calls: [{ index: 0, id: `wait-${requests.length}`, type: "function", function: { name: "wait", arguments: JSON.stringify({}) } }] };
			finish = "tool_calls";
			} else if (text === "wait for message" || text === "wait for expiry" || text === "wait for close") {
			pendingWait = true;
				delta = { tool_calls: [{ index: 0, id: `rep-${requests.length}`, type: "function", function: { name: "report", arguments: JSON.stringify({ kind: "blocker", text: "needs extra conditions" }) } }] };
			finish = "tool_calls";
		} else if (pendingWait) {
			pendingWait = false;
			delta = { tool_calls: [{ index: 0, id: `wait-${requests.length}`, type: "function", function: { name: "wait", arguments: JSON.stringify({}) } }] };
			finish = "tool_calls";
		} else {
			delta = {
				content: text.includes("no need to wait")
					? "empty wait refused"
					: text.includes("Wait expired")
						? "done after expiry"
						: text.includes("extra conditions")
							? "done after receival"
							: `unexpected delivery: ${text}`,
			};
		}
		const frame = (data: Record<string, unknown>, finishReason: string | null): string => sseFrame("wait-probe", data, finishReason);
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(frame({ role: "assistant", ...delta }, null) + frame({}, finish) + "data: [DONE]\n\n");
	});
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const savedWaitSeconds = process.env.PI_ORDON_WAIT_SECONDS;
	process.env.PI_ORDON_WAIT_SECONDS = "1.5";
	const pool = new hostModule.RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.members });
	let waiting = withResolvers();
	const settlements: string[] = [];
	pool.onMemberEvent((_name, event) => {
		if (event.kind === "waiting") waiting.resolve();
		if (event.kind === "settled" && event.id) settlements.push(event.id);
	});
	try {
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { stub: {
			baseUrl: model.baseUrl, api: "openai-completions", apiKey: "test", models: [{ id: "wait-probe" }],
		} } }));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "wait-probe" }));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		pool.bindRole("w1", "worker");
		// 1) wait directly without sending any collaboration message awaiting a reply: the real rack refuses synchronously and never enters waiting.
			const emptyRes = await pool.runTask("w1", "empty wait", 2_000);
			expect(emptyRes.status === "done" && emptyRes.text === "empty wait refused", `an empty wait should be refused in a real rack: ${JSON.stringify(emptyRes)}`).toBeTruthy();
		requests.length = 0;
		settlements.length = 0;

		const park = async (text: string, timeout: number): Promise<{ task: Promise<{ status: string; text: string }> }> => {
			waiting = withResolvers();
			const task = pool.runTask("w1", text, timeout);
				await Promise.race([waiting.promise, task.then((result) => { throw new Error(`settled early while waiting: ${JSON.stringify(result)}`); })]);
			return { task };
		};
			const { task: messageTask } = await park("wait for message", 800);
		await new Promise((resolve) => setTimeout(resolve, 950));
			expect(requests.length === 2 && settlements.length === 0, "waiting should end the model round, pause the execution timer and keep the in-flight dispatch").toBeTruthy();
			await pool.insert("w1", "extra conditions");
		const message = await messageTask;
			expect(message.status === "done" && message.text === "done after receival", `a supplementary message should wake it and fold into the original receipt: ${JSON.stringify(message)}`).toBeTruthy();
			const { task: timeoutTask } = await park("wait for expiry", 2_500);
		const timeout = await timeoutTask;
			expect(timeout.status === "done" && timeout.text === "done after expiry", `expiry should wake it and fold into the original receipt: ${JSON.stringify(timeout)}`).toBeTruthy();
			expect(requests.length === 6 && new Set(settlements).size === 2 && settlements.length === 2, "a message and an expiry each settle exactly once").toBeTruthy();
			const { task: closedTask } = await park("wait for close", 2_500);
		await pool.shutdownAndWait();
			expect((await closedTask).status === "failed" && requests.length === 8, "rack exit should cancel the wait and all wakeups").toBeTruthy();
	} finally {
		if (savedWaitSeconds === undefined) delete process.env.PI_ORDON_WAIT_SECONDS;
		else process.env.PI_ORDON_WAIT_SECONDS = savedWaitSeconds;
		await pool.shutdownAndWait();
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		await model.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
