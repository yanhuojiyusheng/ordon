import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import * as hostModule from "../../src/rack/host.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import * as handoverModule from "../../src/workflow/handover.ts";
import * as __load0 from "../../src/workflow/task-journal.ts";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { freshProject, freshRepo, lastMessage, sseFrame, startStubModel, withResolvers } from "./_worktree-fixture.ts";


import * as runtimeModule from "../../src/workflow/runtime.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";

/** Wait for the abort signal: `runTask` always carries a signal when really dispatched, so this is taken as the case's premise. */
const untilAbort = (signal: AbortSignal | undefined): Promise<void> => {
	if (!signal) throw new Error("runTask 未收到 abort signal");
	return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
};

it("worktree：同一轮的写任务各自隔离，后来者等待已开始的主目录写者", async () => {
	const dir = freshRepo("wt-dispatch-batch");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, ["w1", "w2"].map((name) => ({ name, role: "worker" as const, department: "" })));
	saveTeam(paths, team);
	const runtime = new runtimeModule.StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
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
		expect(a && b && a !== b && seen.get("first") === a && seen.get("second") === b, "一轮内派给两个写者时，第一单也必须从自己的 checkout 开始").toBeTruthy();
		await runtime.talk("w1", "solo");
		await entered.promise;
		expect(seen.has("solo") && seen.get("solo") === undefined, "没有并行写者时仍在主目录开工").toBeTruthy();
		const later = await runtime.talk("w2", "later");
		await new Promise((resolve) => setImmediate(resolve));
		expect(!seen.has("later"), "主目录已有写者时，后来者应等待到它收工").toBeTruthy();
		release.resolve();
		await runtime.settlePending(3000);
		expect(seen.has("later") && existsSync(later.reportPath), "主目录腾出后才开始并交付第二单").toBeTruthy();
	} finally {
		release.resolve();
		await runtime.settlePending(3000);
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：同成员连续接活串行换目录，运行中不能合并或丢弃", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = freshRepo("wt-queue");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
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
		expect(observed.length === 1 && !runtime.worktreeOf(two.taskId), "第二单不能抢第一单的 cwd").toBeTruthy();
		expect(!runtime.mergeWorktree(one.taskId).ok && !runtime.discardWorktree(one.taskId).ok, "运行中要保护隔离目录").toBeTruthy();
		expect(runtime.tracker.get("w1")?.taskId, "排队任务不能替换当前任务状态").toBe(one.taskId);
		release.resolve();
		await runtime.settlePending(3000);
		expect(observed.length === 2 && observed[0]?.dir !== observed[1]?.dir, "两单应分别在自己的隔离目录完成").toBeTruthy();
		expect([one, two].every((task) => existsSync(task.reportPath)), "两条回执均需落盘").toBeTruthy();
		expect(runtime.pool.memberDir("w1") === undefined && runtime.discardWorktree(one.taskId).ok, "复位后才可以丢弃").toBeTruthy();
	} finally {
		release.resolve();
		await runtime.settlePending(3000);
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("继续：会话退出保留任务，原会话手动恢复编号、顺序和 worktree", async () => {
	const dir = freshRepo("resume-worktree");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const open = (sessionId: string): StewardRuntime => new StewardRuntime({ cwd: dir, sessionId, deliverToBoss: () => {} });
	const first = open("original");
	const entered = withResolvers();
	const observed: Array<{ text: string; dir: string | undefined }> = [];
	let restored: StewardRuntime | undefined;
	let other: StewardRuntime | undefined;
	try {
		first.writers.set("other-writer", "w2");
		first.writeNotes("w1", "保留验收产物");
		first.pool.runTask = async (_name, _text, _timeout, signal) => {
			entered.resolve();
			await untilAbort(signal);
			return { status: "failed", text: "", error: "interrupted" };
		};
		const original = await first.talk("w1", "核对工作区");
		await entered.promise;
		const checkout = first.worktreeOf(original.taskId)?.path;
		expect(checkout, "原任务应该有隔离目录").toBeTruthy();
		const second = await first.talk("w1", "随后检查报告");
		await first.stopAndWait();
		await first.settlePending();
		expect(!existsSync(original.reportPath) && !existsSync(second.reportPath), "关机会暂停，不能生成完成或失败回执").toBeTruthy();
		other = open("other-session");
		expect(other.resumeTasks(), "另一前台会话不能恢复这些任务").toBe(0);
		expect(!other.discardWorktree(original.taskId).ok, "暂停任务的隔离目录仍需保留").toBeTruthy();
		restored = open("original");
		const resumed = restored;
		resumed.pool.runTask = async (name, text) => {
			observed.push({ text, dir: resumed.pool.memberDir(name) });
			return { status: "done", text: "已检查" };
		};
		resumed.start();
		await new Promise((resolve) => setImmediate(resolve));
		expect(observed.length, "打开原会话也不能自动恢复").toBe(0);
		expect(restored.resumeTasks() === 2 && restored.resumeTasks() === 0, "继续只恢复原队列一次").toBeTruthy();
		await restored.settlePending();
		expect(observed.length === 2 && observed[0]?.dir === checkout && observed[1]?.dir === undefined, "已开始的任务应先在原目录续跑，排队任务随后正常执行").toBeTruthy();
		expect(observed[0]?.text.includes(original.taskId), "恢复指令须标明原任务编号").toBeTruthy();
		const restoredState = resumed.memberContextOf("w1")?.state ?? "";
		expect(restoredState.includes("核对工作区"), `恢复原任务状态块须保留任务内容：${restoredState}`).toBeTruthy();
		expect(restoredState.includes("保留验收产物"), `恢复原任务状态块应带上交接笔记：${restoredState}`).toBeTruthy();
		expect(existsSync(original.reportPath) && existsSync(second.reportPath), "沿用此前的编号交付报告").toBeTruthy();
	} finally {
		await first.stopAndWait();
		await restored?.stopAndWait();
		await other?.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("reload：只恢复本轮中断的任务，沿用临时会话的编号与工作目录", async () => {
	const dir = freshRepo("reload-worktree");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const open = () => new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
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
		const task = await previous.talk("w1", "核对现场");
		await entered.promise;
		const checkout = previous.worktreeOf(task.taskId)?.path;
		expect(checkout, "任务应先进入隔离目录").toBeTruthy();
		const interrupted = previous.snapshotReloadTasks();
		await previous.stopAndWait();
		expect(!existsSync(task.reportPath), "重载中断不能结算原任务").toBeTruthy();
		const observed: Array<{ text: string; cwd: string | undefined }> = [];
		replacement.pool.runTask = async (name, text) => {
			observed.push({ text, cwd: replacement.pool.memberDir(name) });
			return { status: "done", text: "已继续核对" };
		};
		expect(replacement.resumeTasks(), "临时会话没有跨进程恢复记录").toBe(0);
		expect(replacement.resumeTasks(interrupted), "重载应接续内存中的原任务").toBe(1);
		await replacement.settlePending();
		expect(observed.length === 1 && observed[0]?.cwd === checkout, "应在原隔离目录续跑一次").toBeTruthy();
		expect(observed[0]?.text.includes(`Resume task ${task.taskId}`), "应向成员下发带原编号的继续指令").toBeTruthy();
		expect(existsSync(task.reportPath), "应沿用原报告路径").toBeTruthy();
	} finally {
		await previous.stopAndWait();
		await replacement.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("继续：部长暂停时保留交接，手动恢复后送达", async () => {
	const { dir, paths } = freshProject("resume-handover");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "m1", role: "manager", department: "docs" }]);
	saveTeam(paths, team);
	const { updateTasks } = __load0;
	updateTasks(paths, () => [{
		sessionId: "original", taskId: "wait-for-review", target: "m1", text: "汇总审查", sender: "boss",
		generation: 1, acceptedAt: Date.now(),
	}]);
	handoverModule.push(paths, "docs", { kind: "receipt", from: "审查员", to: "m1", text: "审查已完成" });
	const runtime = new StewardRuntime({ cwd: dir, sessionId: "original", deliverToBoss: () => {} });
	const delivered: Array<{ name: string; text: string }> = [];
	runtime.pool.runTask = async () => ({ status: "done", text: "汇总完毕" });
	runtime.pool.insert = async (name, text) => {
		delivered.push({ name, text });
		return "";
	};
	try {
		runtime.start();
		await new Promise((resolve) => setImmediate(resolve));
		expect(delivered.length === 0 && runtime.handoverBacklog()[0]?.count === 1, "打开 Pi 时交接不能唤醒暂停的部长").toBeTruthy();
		expect(runtime.resumeTasks(), "应恢复部长原任务").toBe(1);
		await runtime.settlePending();
		await new Promise((resolve) => setImmediate(resolve));
		expect(delivered.length === 1 && delivered[0]?.name === "m1" && delivered[0]?.text.includes("审查已完成"), "恢复后应把积压交接交给原部长").toBeTruthy();
		expect(runtime.handoverBacklog().length, "已送达的交接不再积压").toBe(0);
	} finally {
		await runtime.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("wait：真 rack 拒绝空等，阻塞汇报后收到消息或到期才续跑，原派活只回一次", async () => {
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
		if (text === "空等") {
			delta = { tool_calls: [{ index: 0, id: `wait-${requests.length}`, type: "function", function: { name: "wait", arguments: JSON.stringify({}) } }] };
			finish = "tool_calls";
		} else if (text === "等消息" || text === "等到期" || text === "等关闭") {
			pendingWait = true;
			delta = { tool_calls: [{ index: 0, id: `rep-${requests.length}`, type: "function", function: { name: "report", arguments: JSON.stringify({ kind: "blocker", text: "需要补充条件" }) } }] };
			finish = "tool_calls";
		} else if (pendingWait) {
			pendingWait = false;
			delta = { tool_calls: [{ index: 0, id: `wait-${requests.length}`, type: "function", function: { name: "wait", arguments: JSON.stringify({}) } }] };
			finish = "tool_calls";
		} else {
			delta = {
				content: text.includes("no need to wait")
					? "空等被拒"
					: text.includes("Wait expired")
						? "到期后完成"
						: text.includes("补充条件")
							? "收到后完成"
							: `意外投递：${text}`,
			};
		}
		const frame = (data: Record<string, unknown>, finishReason: string | null): string => sseFrame("wait-probe", data, finishReason);
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(frame({ role: "assistant", ...delta }, null) + frame({}, finish) + "data: [DONE]\n\n");
	});
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const savedWaitSeconds = process.env.PI_STEWARD_WAIT_SECONDS;
	process.env.PI_STEWARD_WAIT_SECONDS = "1.5";
	const pool = new hostModule.RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.sessions });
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
		const emptyRes = await pool.runTask("w1", "空等", 2_000);
		expect(emptyRes.status === "done" && emptyRes.text === "空等被拒", `空等应在真 rack 中被拒：${JSON.stringify(emptyRes)}`).toBeTruthy();
		requests.length = 0;
		settlements.length = 0;

		const park = async (text: string, timeout: number): Promise<{ task: Promise<{ status: string; text: string }> }> => {
			waiting = withResolvers();
			const task = pool.runTask("w1", text, timeout);
			await Promise.race([waiting.promise, task.then((result) => { throw new Error(`等待时提前结算：${JSON.stringify(result)}`); })]);
			return { task };
		};
		const { task: messageTask } = await park("等消息", 800);
		await new Promise((resolve) => setTimeout(resolve, 950));
		expect(requests.length === 2 && settlements.length === 0, "等待应结束模型轮，暂停执行计时，并保留在途派活").toBeTruthy();
		await pool.insert("w1", "补充条件");
		const message = await messageTask;
		expect(message.status === "done" && message.text === "收到后完成", `补充消息应唤醒且归入原回执：${JSON.stringify(message)}`).toBeTruthy();
		const { task: timeoutTask } = await park("等到期", 2_500);
		const timeout = await timeoutTask;
		expect(timeout.status === "done" && timeout.text === "到期后完成", `到期应唤醒且归入原回执：${JSON.stringify(timeout)}`).toBeTruthy();
		expect(requests.length === 6 && new Set(settlements).size === 2 && settlements.length === 2, "消息和到期各只结算一次").toBeTruthy();
		const { task: closedTask } = await park("等关闭", 2_500);
		await pool.shutdownAndWait();
		expect((await closedTask).status === "failed" && requests.length === 8, "rack 退出应取消等待和所有唤醒").toBeTruthy();
	} finally {
		if (savedWaitSeconds === undefined) delete process.env.PI_STEWARD_WAIT_SECONDS;
		else process.env.PI_STEWARD_WAIT_SECONDS = savedWaitSeconds;
		await pool.shutdownAndWait();
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		await model.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
