import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { expect, it } from "vitest";
import * as __load0 from "../../src/rack/rack-protocol.ts";
import * as __load1 from "../../src/workflow/metrics.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stewardPaths } from "../../src/project/paths.ts";
import { loadTeam, saveTeam } from "../../src/team/team.ts";
import { type MemberMessage, deferred, hireStaff, internals, mustGet } from "./_receipt-fixture.ts";


it("rack 结算切片：助手 stopReason=error 透传真实 error（不伪装 unknown），自动重试恢复后正常 done，跳过未跟踪 user 通知", async () => {
	const { sliceInflightAnswers } = __load0;

	// 1) 复刻 89ee8b：若干工具调用后末条助手以 upstream_stream_interrupted 报错且无正文。
	const interruptedMessages = [
		{ role: "user", content: [{ type: "text", text: "审一下结单竞态修复" }] },
		{ role: "assistant", stopReason: "toolUse", content: [{ type: "thinking", thinking: "check" }, { type: "toolCall", name: "bash" }] },
		{ role: "toolResult", content: [{ type: "text", text: "ok" }] },
		{
			role: "assistant",
			stopReason: "error",
			errorMessage: "[code=upstream_stream_interrupted] The response was interrupted. Please retry.",
			content: [{ type: "toolCall", name: "bash" }],
		},
	];
	const [r1] = sliceInflightAnswers(interruptedMessages, [["p1", { text: "审一下结单竞态修复", from: 0 }]]);
	expect(r1?.id, `应返回 p1：${JSON.stringify(r1)}`).toBe("p1");
	expect(r1?.text, `报错且无正文时 text 为空：${JSON.stringify(r1)}`).toBe("");
	expect(r1?.error, `末条助手 stopReason=error 必须透传 errorMessage，不能留空伪装 unknown：${JSON.stringify(r1)}`).toBe("[code=upstream_stream_interrupted] The response was interrupted. Please retry.");

	// 2) 中间有过渡文字但末条助手 stopReason=error：仍必须报 error，不把半成品文字当成 done。
	const partialErrorMessages = [
		{ role: "user", content: [{ type: "text", text: "任务 B" }] },
		{ role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "先跑一下测试" }, { type: "toolCall", name: "bash" }] },
		{ role: "toolResult", content: [{ type: "text", text: "pass" }] },
		{ role: "assistant", stopReason: "error", errorMessage: "", content: [] },
	];
	const [r2] = sliceInflightAnswers(partialErrorMessages, [["p2", { text: "任务 B", from: 0 }]]);
	expect(r2?.error, `errorMessage 为空时应给兜底 error：${JSON.stringify(r2)}`).toBe("assistant response error");

	// 3) 中间出错后自动重试成功（末条助手 stopReason=stop）：正常返回正文且无 error。
	const recoveredMessages = [
		{ role: "user", content: [{ type: "text", text: "任务 C" }] },
		{ role: "assistant", stopReason: "error", errorMessage: "transient 503", content: [] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "全部核查通过" }] },
	];
	const [r3] = sliceInflightAnswers(recoveredMessages, [["p3", { text: "任务 C", from: 0 }]]);
	expect(r3?.error === undefined && r3?.text === "全部核查通过", `自动重试恢复后应正常 done：${JSON.stringify(r3)}`).toBeTruthy();

	// 4) 起始偏移处混入未跟踪 user 通知：应对齐到 job.text 对应的 user 轮，避免张冠李戴。
	const interleavedMessages = [
		{ role: "user", content: [{ type: "text", text: "[steward] 旧任务已结单" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "收到旧任务结单通知" }] },
		{ role: "user", content: [{ type: "text", text: "[task from boss] 执行 6c65ff" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "6c65ff 已完成" }] },
	];
	const [r4] = sliceInflightAnswers(interleavedMessages, [["p4", { text: "[task from boss] 执行 6c65ff", from: 0 }]]);
	expect(r4?.error === undefined && r4?.text === "6c65ff 已完成", `应跳过未跟踪通知并切出目标任务答复：${JSON.stringify(r4)}`).toBeTruthy();

	// 5) 已追踪但会话里没有对应 user 轮（压缩重建历史/模板展开改写正文/投递前被清队）：
	//    不得把旁边未跟踪通知的答复当成该任务的结果；cursor 不前进，后续仍能准确对齐。
	const unmatchedMessages = [
		{ role: "user", content: [{ type: "text", text: "[steward] 旧任务已结单" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "收到旧任务结单通知" }] },
		{ role: "user", content: [{ type: "text", text: "[task from boss] 执行 bbbb" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "bbbb 已完成" }] },
	];
	const [lost, kept] = sliceInflightAnswers(unmatchedMessages, [
		["lost", { text: "[task from boss] 执行 aaaa", from: 0 }],
		["kept", { text: "[task from boss] 执行 bbbb", from: 2 }],
	]);
	expect(lost?.text === "" && lost?.error === undefined, `未匹配的任务不得借用他人答复：${JSON.stringify(lost)}`).toBeTruthy();
	expect(kept?.error === undefined && kept?.text === "bbbb 已完成", `未匹配之后的任务仍需准确归属：${JSON.stringify(kept)}`).toBeTruthy();

	// 6) 正式空文本 sentinel（wait-settled 登记的任务）没有可匹配正文，维持既有区间语义。
	const sentinelMessages = [
		{ role: "user", content: [{ type: "text", text: "[steward] 旧任务已结单" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "收到旧任务结单通知" }] },
	];
	const [s1] = sliceInflightAnswers(sentinelMessages, [["wait1", { text: "", from: 0 }]]);
	expect(s1?.error === undefined && s1?.text === "收到旧任务结单通知", `空文本 sentinel 不应按未匹配处理：${JSON.stringify(s1)}`).toBeTruthy();

	// 7) 相同文本的连续任务：各自切各自的区间，不能因为文本相同就串段。
	const repeatedMessages = [
		{ role: "user", content: [{ type: "text", text: "复跑" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "第一次结果" }] },
		{ role: "user", content: [{ type: "text", text: "复跑" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "第二次结果" }] },
	];
	const [k1, k2] = sliceInflightAnswers(repeatedMessages, [
		["k1", { text: "复跑", from: 0 }],
		["k2", { text: "复跑", from: 2 }],
	]);
	expect(k1?.text === "第一次结果" && k2?.text === "第二次结果", `相同文本的连续任务应各自归位：${JSON.stringify([k1, k2])}`).toBeTruthy();
});

it("rack 预检门控：并发 prompt 串行通过 preflight，避免撞进 _startRun 引发 already processing；异常后门控不死锁", async () => {
	const { createPromptGate } = __load0;
	const gate = createPromptGate();

	// 全程只用显式阶段同步，不设墙钟计时器：旧用例用 15ms 预检对 40ms 占用窗口，满载调度抖动或
	// 预检稍慢（>25ms）时第三路会合法地在首轮占用结束后开跑，断言却逼它 queued，于是假红
	// （曾见 notice:started,6c65ff:queued,628aca:started）。
	const preparations = deferred(); // 预检里的异步 _preparePrompt，三路都已入队后才放行
	const releaseWindow = deferred(); // 首轮占用窗口，后两路都判定 queued 后才关
	const done = new Map();
	const entered: string[] = [];
	const dispositions: string[] = [];
	let isStreaming = false;
	let activeStarts = 0;
	let concurrentStarts = 0;
	let preflightsInFlight = 0;

	const fakePrompt = (label: string) => {
		const finished = deferred();
		done.set(label, finished);
		return gate.enqueue(async (release) => {
			entered.push(label);
			preflightsInFlight += 1;
			// 模拟异步 _preparePrompt（输入钩子 / 鉴权），此时 isStreaming 尚未被本调用置 true。
			await preparations.promise;
			preflightsInFlight -= 1;
			if (isStreaming) {
				// 首轮仍在占用，本路以 queued 放行，不进入 _startRun。
				dispositions.push(`${label}:queued`);
				release();
				finished.resolve();
				return;
			}
			isStreaming = true;
			activeStarts += 1;
			if (preflightsInFlight > 0) concurrentStarts += 1;
			dispositions.push(`${label}:started`);
			// 进入 _startRun 并同步占住 activeRun 后放开门控，不阻塞整轮 LLM 执行。
			release();
			if (label === "notice") await releaseWindow.promise;
			isStreaming = false;
			activeStarts -= 1;
			finished.resolve();
		});
	};

	const prompts = [fakePrompt("notice"), fakePrompt("6c65ff"), fakePrompt("628aca")];
	// 三路同步入队后只 drain 微任务：正确门控下只有首轮能进预检，后两路还挂在 prev 链上。
	for (let i = 0; i < 4; i += 1) await Promise.resolve();
	expect(entered.join(","), `预检必须串行：后两路不得在首轮预检落地前进入：${entered.join(",")}`).toBe("notice");
	expect(gate.pending.size, `三路都应挂在 pending：${gate.pending.size}`).toBe(3);

	preparations.resolve();
	await Promise.all([mustGet(done, "6c65ff", "done").promise, mustGet(done, "628aca", "done").promise]);
	expect(concurrentStarts, `不得出现并发进入 _startRun：实际 ${concurrentStarts}`).toBe(0);
	expect(dispositions.join(","), `后两条必须在首轮占用期间以 queued 放行：${dispositions.join(",")}`).toBe("notice:started,6c65ff:queued,628aca:queued");
	expect(activeStarts, `首轮占用期间只允许一条 _startRun 在跑：${activeStarts}`).toBe(1);

	releaseWindow.resolve();
	await Promise.all(prompts);
	expect(gate.pending.size, `全部落地后 pending 应清空：${gate.pending.size}`).toBe(0);

	// 异常路径：前一条预检抛错后由门控 finally 放行，后续提交不得锁死。
	const failing = gate.enqueue(async () => {
		throw new Error("auth failed");
	});
	const next = gate.enqueue(async (release) => {
		release();
		return "ok";
	});
	const err = await failing.catch((e) => e);
	expect(err instanceof Error && err.message === "auth failed", `首条应正常透传异常：${err}`).toBeTruthy();
	expect((await next), "首条预检抛错后后续提交必须正常放行").toBe("ok");
	expect(gate.pending.size, `异常退出后 pending 也必须清空：${gate.pending.size}`).toBe(0);
});

it("finishTask 中止 waiting 主单并重排并发单时，结单通知走 say 不发 insert 抢跑新回合", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-finish-requeue-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [{ name: "lead", codename: "林舟", role: "manager", department: "修复部" }]);
		saveTeam(paths, team);
		const runtime = new StewardRuntime({ cwd: dir, sessionId: "sess-finish-requeue", deliverToBoss: () => {} });
		const inserts: MemberMessage[] = [];
		const says: MemberMessage[] = [];
		let releaseT2: (() => void) | undefined;
		let runCount = 0;
		const t2Started = new Promise((resolve) => {
			runtime.pool.runTask = async (name, text, _timeout, signal) => {
				runCount += 1;
				if (runCount === 1) {
					// 模拟主单进入 waiting，等待 finishTask 触发 abort。
					runtime.tracker.observe(name, { kind: "waiting" });
					return await new Promise((resolveTask) => {
						signal?.addEventListener("abort", () => resolveTask({ status: "failed", text: "", error: "cancelled" }), { once: true });
					});
				}
				resolve(text);
				await new Promise<void>((settle) => {
					// 等 finishTask 的中止/重排路径走完再交卷，避免用例提前结束。
					releaseT2 = () => {
						settle();
					};
				});
				return { status: "done", text: "6c65ff 正式交付完成" };
			};
		});
		runtime.pool.abort = async () => {};
		runtime.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			return "";
		};
		runtime.pool.say = async (name, text) => {
			says.push({ name, text });
		};
		runtime.pool.setContext = async () => {};

		try {
			const t1 = await runtime.createTask("lead", "主单 e8e821");
			// 等 t1 进入 waiting。
			for (let i = 0; i < 40 && runtime.tracker.get("lead")?.state !== "waiting"; i += 1) {
				await new Promise((r) => setTimeout(r, 10));
			}
			expect(runtime.tracker.get("lead")?.state, `前置：主单应进入 waiting 态，实际 t1=${JSON.stringify(t1)} tracker=${JSON.stringify(runtime.tracker.get("lead"))}`).toBe("waiting");

			// 搭载第二张并发非写单 6c65ff（manager 在途时 createTask 会先走 concurrent + insert 通知）。
			const t2 = await runtime.createTask("lead", "并发单 6c65ff");
			inserts.length = 0; // 清空创建并发单时的通知，只观测 finishTask 阶段的调用。

			const fin = await runtime.finishTask("boss", t1.taskId, { outcome: "done", summary: "e8e821 验收通过" });
			expect(fin.ok, `finishTask 应成功：${JSON.stringify(fin)}`).toBeTruthy();
			await t2Started;

			const finishInserts = inserts.filter((item) => item.text.includes(t1.taskId));
			const finishSays = says.filter((item) => item.text.includes(t1.taskId));
			expect(finishInserts.length, `finishTask 中止旧回合触发并发单重排后不得再用 pool.insert 抢跑：实际 ${JSON.stringify(finishInserts)}`).toBe(0);
			expect(finishSays.length, `finishTask 结单通知应走 pool.say 静默记入历史：实际 ${JSON.stringify(finishSays)}`).toBe(1);

			releaseT2?.();
			await internals(runtime).taskPromises.get(t2.taskId);
			const { readTaskMetrics } = __load1;
			const rows = readTaskMetrics(paths);
			const t2Rows = rows.filter((row) => row.taskId === t2.taskId);
			const t2Row = t2Rows[0];
			expect(t2Rows.length === 1 && t2Row?.status === "done", `重排后的并发单应正常结算为 done，不得出现 unknown：${JSON.stringify(t2Rows)}`).toBeTruthy();
		} finally {
			releaseT2?.();
			runtime.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
