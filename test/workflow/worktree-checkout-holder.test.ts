import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import * as hostModule from "../../src/rack/host.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import * as statusModule from "../../src/workflow/status.ts";
import {
	RACK_FIXTURE_BUDGET_MS,
	RACK_FIXTURE_WATCHDOG_MS,
	freshRepo,
	lastMessage,
	rackInternals,
	spawnCheckoutHolder,
	sseFrame,
	startStubModel,
	waitForChildFile,
	waitForHolderFile,
} from "./_worktree-fixture.ts";
import { execFileSync, } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, } from "node:fs";
import { join } from "node:path";
import { StewardRuntime } from "../../src/workflow/runtime.ts";

/** checkout 交接就绪信号里写出的内容（夹具 `_worktree-probes/checkout-holder.probe.ts` 约定）。 */
interface HolderReady {
	taskId: string;
	path: string;
}

/** `RackProcess.send` 收的是 `Record<string, unknown>`；本文件只关心 cwd 帧，这里按字段如实建模。 */
interface CwdFrame {
	type: string;
	name: string;
	cwd: string;
	sessionFile?: string;
	codename?: string;
	up?: string;
}

/** `spawnFrame()` 产出的 cwd 帧就在 `Record<string, unknown>` 里，这里只做形状投影；字段缺失由用例断言暴露。 */
const asCwdFrame = (cmd: Record<string, unknown>): CwdFrame => cmd as unknown as CwdFrame;

/** 只要最后一条消息的纯文本。 */
const lastMessageText = async (request: import("node:http").IncomingMessage): Promise<string> =>
	(await lastMessage(request)).text;

/** 派活文本 → 该写进 who.txt 的标记（stub 模型只认这三种指令）。 */
const WRITE_TARGETS: Record<string, string> = { "write in worktree": "wt", "write in main": "main" };

/** 落 sentinel.txt 的三种派活文本 → 工具调用 id（三种都用同一条写入刺激）。 */
const WRITE_SENTINEL_TARGETS: Record<string, string> = {
	"write in worktree": "stale-wt",
	"write after delete": "stale-after-delete",
	"write after rebind": "rebind-wt",
};

/** 用例 6 的 stub 模型 id。 */
const STALE_PROBE_ID = "stale-dir-probe";

/** `Promise.withResolvers` 的手写替代（tsconfig 的 lib 不含 es2024）。 */
const withResolvers = <T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void } => {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
};

it("worktree：其他前台不能清理运行中或尚未退出 rack 的隔离目录", async () => {
	const dir = freshRepo("wt-process");
	const holder = await spawnCheckoutHolder(dir);
	const reviewer = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	let frozenRack: number | undefined;
	try {
		const { taskId, path } = JSON.parse(
			await waitForHolderFile(holder, holder.ready, "checkout 交接就绪信号（worktree-owner-ready）"),
		) as HolderReady;
		expect(!reviewer.mergeWorktree(taskId).ok && !reviewer.discardWorktree(taskId).ok && existsSync(path), "目录交给 rack 之前，另一个前台也不可验收或丢弃").toBeTruthy();
		writeFileSync(holder.startRack, "start");
		const rackPid = Number(await waitForHolderFile(holder, holder.rackReady, "rack 就绪信号（worktree-rack-ready）"));
		expect(Number.isFinite(rackPid) && rackPid > 0, `rack 就绪信号里应是进程号：${rackPid}`).toBeTruthy();
		if (process.platform === "win32") {
			holder.child.kill();
			await holder.exited;
		} else {
			// 冻住 rack 再杀前台，rack 才会在前台退出后继续持有 checkout；「仍在使用」的断言单列在下面一条 check 里。
			process.kill(rackPid, "SIGSTOP");
			frozenRack = rackPid;
			holder.child.kill("SIGKILL");
			await holder.exited;
			process.kill(rackPid, "SIGCONT");
			frozenRack = undefined;
		}
		const deadline = Date.now() + 5000;
		let discarded = reviewer.discardWorktree(taskId);
		while (!discarded.ok && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 25));
			discarded = reviewer.discardWorktree(taskId);
		}
		expect(discarded.ok && !existsSync(path) && !reviewer.worktreeOf(taskId), `rack 离开后可验收或丢弃：${discarded.message}`).toBeTruthy();
	} finally {
		if (holder.child.exitCode === null && holder.child.signalCode === null) holder.child.kill();
		await holder.exited;
		if (frozenRack) {
			try { process.kill(frozenRack, "SIGCONT"); } catch { /* rack 已退出 */ }
		}
		reviewer.stop();
		rmSync(dir, { recursive: true, force: true });
	}
	// 看门狗必须长于整段夹具预算：预算耗尽要让本用例自己抛出带 pid/stderr 的精确诊断，
	// 不能被默认 60s 看门狗抢先截成「用例超时」，把夹具启动慢伪装成死循环。
});

// win32 没有 SIGSTOP：造不出「前台已被杀、rack 还活着持有 checkout」的现场，只能显式跳过而不是冒充 PASS。
it("worktree：前台退出后，尚未退出的 rack 仍占着 checkout（win32 无 SIGSTOP）", async (ctx) => {
	if (process.platform === "win32") ctx.skip("win32 没有 SIGSTOP，造不出前台已退出而 rack 仍存活的现场");
	const dir = freshRepo("wt-process-exit");
	const holder = await spawnCheckoutHolder(dir);
	const reviewer = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	let frozenRack: number | undefined;
	try {
		const { taskId, path } = JSON.parse(
			await waitForHolderFile(holder, holder.ready, "checkout 交接就绪信号（worktree-owner-ready）"),
		) as HolderReady;
		writeFileSync(holder.startRack, "start");
		const rackPid = Number(await waitForHolderFile(holder, holder.rackReady, "rack 就绪信号（worktree-rack-ready）"));
		expect(Number.isFinite(rackPid) && rackPid > 0, `rack 就绪信号里应是进程号：${rackPid}`).toBeTruthy();
		process.kill(rackPid, "SIGSTOP");
		frozenRack = rackPid;
		holder.child.kill("SIGKILL");
		await holder.exited;
		expect(!reviewer.mergeWorktree(taskId).ok && !reviewer.discardWorktree(taskId).ok && existsSync(path), "前台退出后，尚未退出的 rack 仍使用 checkout").toBeTruthy();
	} finally {
		if (holder.child.exitCode === null && holder.child.signalCode === null) holder.child.kill();
		await holder.exited;
		if (frozenRack) {
			try { process.kill(frozenRack, "SIGCONT"); } catch { /* rack 已退出 */ }
		}
		reviewer.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：等不到期望信号时报精确超时诊断，且看门狗不会抢先截成「用例超时」（握手门）", async () => {
	expect(RACK_FIXTURE_WATCHDOG_MS, `看门狗必须长于夹具预算，否则诊断会被截断：watchdog=${RACK_FIXTURE_WATCHDOG_MS}ms budget=${RACK_FIXTURE_BUDGET_MS}ms`).toBeGreaterThan(RACK_FIXTURE_BUDGET_MS);
	const dir = freshRepo("wt-signal-blocked");
	// 确定性：ready 等够预算，但**故意不写 startRack**，子进程就永远到不了 ensureMember，
	// rackReady 无论机器多快都写不出来——不是赌「机器慢到超时」。
	const holder = await spawnCheckoutHolder(dir);
	// 诊断文案宣称带 stderr 尾行：stdin 忽略、stderr 必须是 pipe 且被转发，
	// 否则 child.stderr 为 null，诊断永远只写「子进程 stderr 为空」——宣称与实际不符。
	const stderr = holder.child.stderr;
	expect(stderr, "holder 的 stderr 必须是 pipe，诊断才真能取到内容").not.toBe(null);
	expect(stderr?.listenerCount("data"), "holder 的 stderr 要有转发监听，否则内容既不进诊断也不再可见").toBeGreaterThan(0);
	// 清理前先采集存在性，清理后只断言这些常量（断言不跑在已被删掉的目录上）。
	let readyWritten = false;
	let rackReadyWritten = false;
	let error: unknown;
	try {
		await waitForHolderFile(holder, holder.ready, "checkout 交接就绪信号（worktree-owner-ready）");
		readyWritten = existsSync(holder.ready);
		// 这段等待是测试自己给的短预算（不依赖整段夹具预算），只为验证诊断形状。
		await waitForChildFile(holder.rackReady, holder.child, {
			timeoutMs: 1_200,
			label: "rack 就绪信号（worktree-rack-ready）",
		});
	} catch (caught) {
		error = caught;
	} finally {
		rackReadyWritten = existsSync(holder.rackReady);
		if (holder.child.exitCode === null && holder.child.signalCode === null) holder.child.kill();
		await holder.exited;
		rmSync(dir, { recursive: true, force: true });
	}
	const message = error instanceof Error ? error.message : error ? String(error) : "";
	// 关键性质：失败必须来自「等不到那个被故意堵住的信号」，且带标签/预期文件/子进程现场，
	// 而不是被用例级看门狗截成不知所云的「用例超时」。
	expect(readyWritten, "ready 应已写出（子进程确实跑起来了）").toBeTruthy();
	expect(error, "故意不写 startRack 时，等 rackReady 必须超时报错").toBeTruthy();
	expect(/等 rack 就绪信号（worktree-rack-ready） 超时（/.test(message), `诊断该带标签与预算，实际：${message}`).toBeTruthy();
	expect(/预期文件 /.test(message), `诊断必须带预期文件路径，实际：${message}`).toBeTruthy();
	expect(/(仍在运行（pid=|已退出（code=)/.test(message), `诊断必须带子进程现场，实际：${message}`).toBeTruthy();
	expect(!/用例超时（/.test(message), `不能被用例级看门狗抢先截断，实际：${message}`).toBeTruthy();
	expect(!rackReadyWritten, "startRack 从未写出，rackReady 不可能出现").toBeTruthy();
});

it("worktree：换目录走 cwd 帧（不靠重复 spawn），会话真的被重建", async () => {
	const { RackProcess } = hostModule;
	const dir = freshRepo("wt-cwd");
	const rack = new RackProcess("rack-test", dir);
	// 不起子进程：把 send 换成记录器，只看它发什么帧。
	const frames: CwdFrame[] = [];
	rack.send = async (cmd) => {
		frames.push(asCwdFrame(cmd));
		return { ok: true };
	};
	// 还没 spawn 的成员：只记 Map，不发帧（等真正 spawn 时再带上目录）。
	await rack.setDir("w1", join(dir, "wt-a"));
	expect(frames.length, `没 spawn 过就不该发 cwd 帧：${JSON.stringify(frames)}`).toBe(0);
	// 端口：伪造「已 spawn」的内部状态（真实路径由下面的子进程用例覆盖）。
	rackInternals(rack).spawned.add("w1");
	rack.rememberSession("w1", join(dir, "s.json"));
	rack.rememberRole("w1", "worker", "你是工人", { codename: "阿一", up: "阿管" });
	await rack.setDir("w1", join(dir, "wt-b"));
	expect(frames.length, `已 spawn 的成员换目录必须发帧：${JSON.stringify(frames)}`).toBe(1);
	const frame = frames[0];
	expect(frame?.type, `应当是 cwd 帧（重复 spawn 会被幂等短路）：${JSON.stringify(frame)}`).toBe("cwd");
	expect(frame?.cwd === join(dir, "wt-b") && frame?.name === "w1", "帧里要带新目录与成员名").toBeTruthy();
	expect(frame?.sessionFile && frame?.codename === "阿一" && frame?.up === "阿管", "重建会话要带上身份，否则会丢上下文").toBeTruthy();
	expect(rack.dirOf("w1"), "宿主侧也要记下新目录").toBe(join(dir, "wt-b"));
	await rack.setDir("w1", undefined);
	expect(frames[1]?.cwd, "复位时应当发回主目录").toBe(dir);
	expect(rack.dirOf("w1"), "复位后宿主侧应回到主目录").toBe(dir);
	rack.shutdown();
	rmSync(dir, { recursive: true, force: true });
});

it("worktree：真 rack 里换目录后，成员在隔离目录写、复位后回主目录（端到端）", async () => {
	const { RackProcess } = hostModule;
	const dir = freshRepo("wt-e2e");
	const wt = join(dir, "wt-e2e-one");
	execFileSync("git", ["worktree", "add", "-q", "-b", "steward/e2e", wt, "main"], { cwd: dir });
	const rack = new RackProcess("rack-e2e", dir);
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	// Drive the real rack and bash tool without credentials or a remote model.
	const server = await startStubModel(async (request, response) => {
		const target = WRITE_TARGETS[await lastMessageText(request)];
		const delta = target
			? {
					tool_calls: [
						{
							index: 0,
							id: `cwd-${target}`,
							type: "function",
							function: { name: "bash", arguments: JSON.stringify({ command: `printf %s ${target} > who.txt` }) },
						},
					],
				}
			: { content: "写入完成" };
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(
			sseFrame("cwd-probe", { role: "assistant", ...delta }, null) +
				sseFrame("cwd-probe", {}, target ? "tool_calls" : "stop") +
				"data: [DONE]\n\n",
		);
	});
	const events: string[] = [];
	const tracker = new statusModule.StatusTracker(stewardPaths(dir), DEFAULT_CONFIG, () => {}, () => {});
	const homeSettled = withResolvers<void>();
	let home = false;
	const homeStates: Array<[string, string | undefined]> = [];
	rack.onEvent((name, event) => {
		events.push(event.kind);
		tracker.observe(name, event);
		if (!home) return;
		homeStates.push([event.kind, tracker.get(name)?.state]);
		if (event.kind === "settled" && !event.id) homeSettled.resolve();
	});
	try {
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { stub: {
			baseUrl: server.baseUrl, api: "openai-completions", apiKey: "test", models: [{ id: "cwd-probe" }],
		} } }));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "cwd-probe" }));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		await rack.setDir("w1", wt);
		await rack.spawnMember("w1");
		// 先在隔离目录写入，文件不能落到主目录。
		await rack.send({ type: "prompt", name: "w1", text: "write in worktree" }, 10_000);
		const firstRequest = events.indexOf("request_start");
		const firstTool = events.indexOf("tool_start");
		const firstDelta = events.indexOf("text_delta");
		expect(firstRequest >= 0 && firstRequest < firstTool && (firstDelta < 0 || firstRequest < firstDelta), `rack 必须在模型输出和工具调用之前发 request_start：${events.join(", ")}`).toBeTruthy();
		expect(events.indexOf("request_end") > firstRequest && events.indexOf("request_end") < firstTool, "助手消息结束后先关闭模型请求，再执行工具").toBeTruthy();
		expect(existsSync(join(wt, "who.txt")), "成员应当落在 worktree 里").toBeTruthy();
		expect(!existsSync(join(dir, "who.txt")), "不该写进主目录").toBeTruthy();
		// 2. 复位：同一成员换回主目录，会话被重建（不是继续用旧目录）。
		await rack.setDir("w1", undefined);
		home = true;
		await rack.send({ type: "prompt", name: "w1", text: "write in main", streaming: "followUp" }, 10_000);
		const deadline = setTimeout(() => homeSettled.reject(new Error("后台会话超时")), 10_000);
		try {
			await homeSettled.promise;
		} finally {
			clearTimeout(deadline);
		}
		expect(homeStates.some(([kind, state]) => kind === "agent_start" && state === "running"), "后台 followUp 应在首包前显示工作").toBeTruthy();
		expect(homeStates.some(([kind, state]) => kind === "tool_start" && state === "running") && tracker.get("w1")?.state === "idle", "跟随实际工具和会话结算显示运行或空闲").toBeTruthy();
		// rack 侧真的把会话挪了目录（不只是宿主记了个 Map）。
		const status = await rack.send({ type: "status", name: "w1" }, 30_000);
		expect(status?.busy, "换目录后会话应当还活着、并且空闲").toBe(false);
		expect(existsSync(join(dir, "who.txt")), "复位后应当写回主目录").toBeTruthy();
		expect(readFileSync(join(wt, "who.txt"), "utf8").trim(), "worktree 里应当是隔离那一轮写的").toBe("wt");
		expect(readFileSync(join(dir, "who.txt"), "utf8").trim(), "主目录里应当是复位那一轮写的").toBe("main");
	} finally {
		try {
			await rack.shutdown();
		} finally {
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
			await server.close();
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

it("worktree：真实 rack 删除隔离目录后再派活，拒绝回落主目录并在重绑后恢复", async () => {
	const dir = freshRepo("wt-stale-dir");
	const wt = join(dir, "wt-stale-one");
	mkdirSync(wt, { recursive: true });
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	const sessionsDir = join(dir, "sessions");
	mkdirSync(sessionsDir, { recursive: true });
	/** 本 stub 侧记录到的每次工具回包文本（用于断言「拒绝发生在任何工具执行之前」）。 */
	const toolResults: string[] = [];
	const lastUserWrite = (text: string): Record<string, unknown> | undefined =>
		WRITE_SENTINEL_TARGETS[text] ? { tool_calls: [{ index: 0, id: WRITE_SENTINEL_TARGETS[text], type: "function", function: {
			name: "bash", arguments: JSON.stringify({ command: "printf %s wt > sentinel.txt" }),
		} }] } : undefined;
	const server = await startStubModel(async (request, response) => {
		const last = await lastMessage(request);
		if (last.role === "tool") toolResults.push(last.text);
		const delta = last.role === "user" ? lastUserWrite(last.text) : undefined;
		const finish = delta ? "tool_calls" : "stop";
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(
			sseFrame(STALE_PROBE_ID, { role: "assistant", ...(delta ?? { content: "写入完成" }) }, null) +
				sseFrame(STALE_PROBE_ID, {}, finish) +
				"data: [DONE]\n\n",
		);
	});
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const warnings: string[] = [];
	const toolErrors: string[] = [];
	const pool = new hostModule.RackPool({
		cwd: dir,
		rackSize: 1,
		sessionsDir,
		onWarning: (message) => warnings.push(message),
	});
	pool.onMemberEvent((_name, event) => {
		if (event.kind === "tool_end" && event.isError) toolErrors.push(event.tool);
	});
	try {
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { stub: {
			baseUrl: server.baseUrl, api: "openai-completions", apiKey: "test", models: [{ id: STALE_PROBE_ID }],
		} } }));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "stale-dir-probe" }));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		pool.bindSession("w1", join(sessionsDir, "w1.jsonl"));
		pool.bindRole("w1", "worker", undefined, { model: "stub/stale-dir-probe" });
		await pool.setMemberDir("w1", wt);
		const first = await pool.runTask("w1", "write in worktree", 20_000);
		expect(first.status === "done" && readFileSync(join(wt, "sentinel.txt"), "utf8").trim() === "wt", `前置：首轮必须真在隔离目录写成功：${JSON.stringify(first)}`).toBeTruthy();
		rmSync(wt, { recursive: true, force: true });
		// 登记目录被删后不得再起会话：不拦就会落回根主目录（root 主分支）直接改代码，验收时才暴露。
		const refusal: unknown = await pool.runTask("w1", "write after delete", 20_000).catch((error: unknown) => error);
		// 拒绝意味着第二条提示根本没进 rack：同一 sentinel 的写入刺激不会落到根目录。旧回落若回归，这里先是根目录多出 sentinel.txt。
		expect(!existsSync(join(dir, "sentinel.txt")), `失效目录后不得回落到主目录执行：${toolResults.join("\n---\n")}`).toBeTruthy();
		if (!(refusal instanceof Error)) throw new Error(`删除目录后派活必须被拒绝：${JSON.stringify(refusal)}`);
		expect(refusal.message.includes(wt) && refusal.message.includes("refusing to fall back"), `拒绝原因必须点名失效目录：${refusal.message}`).toBeTruthy();
		expect(toolErrors.length, `失联目录不得先跑起会话再报 cwd 失效：${toolResults.join("\n---\n")}`).toBe(0);
		// 拒绝发生在派活前：整轮只应有首轮那一次工具执行，不得再跑任何工具。
		expect(toolResults.length, `失联目录后不得再执行任何工具：${toolResults.join("\n---\n")}`).toBe(1);
		expect(warnings.some((message) => message.includes(wt) && message.includes("refusing to fall back to the project root")), `失效目录必须明确告警：${JSON.stringify(warnings)}`).toBeTruthy();
		// 重建并重新登记同一路径后必须恢复正常派活（不靠回落到主目录）。
		mkdirSync(wt, { recursive: true });
		await pool.setMemberDir("w1", wt);
		const reborn = await pool.runTask("w1", "write after rebind", 20_000);
		expect(reborn.status, `重绑后派活应正常完成：${JSON.stringify(reborn)}`).toBe("done");
		expect(readFileSync(join(wt, "sentinel.txt"), "utf8").trim(), `重绑后必须写回隔离目录：${existsSync(join(wt, "sentinel.txt"))}`).toBe("wt");
		expect(!existsSync(join(dir, "sentinel.txt")), `重绑后写入也只能落在隔离目录：${toolResults.join("\n---\n")}`).toBeTruthy();
	} finally {
		await pool.shutdownAndWait();
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
