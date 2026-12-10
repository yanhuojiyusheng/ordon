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

	// 1) Replays 89ee8b: after several tool calls the last assistant message errors with upstream_stream_interrupted and has no body.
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

	// 2) Transitional text exists in between but the last assistant message has stopReason=error: it must still report error, never treat half-written text as done.
	const partialErrorMessages = [
		{ role: "user", content: [{ type: "text", text: "任务 B" }] },
		{ role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "先跑一下测试" }, { type: "toolCall", name: "bash" }] },
		{ role: "toolResult", content: [{ type: "text", text: "pass" }] },
		{ role: "assistant", stopReason: "error", errorMessage: "", content: [] },
	];
	const [r2] = sliceInflightAnswers(partialErrorMessages, [["p2", { text: "任务 B", from: 0 }]]);
	expect(r2?.error, `errorMessage 为空时应给兜底 error：${JSON.stringify(r2)}`).toBe("assistant response error");

	// 3) The mid-stream error was retried successfully (last assistant message stopReason=stop): the body returns normally with no error.
	const recoveredMessages = [
		{ role: "user", content: [{ type: "text", text: "任务 C" }] },
		{ role: "assistant", stopReason: "error", errorMessage: "transient 503", content: [] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "全部核查通过" }] },
	];
	const [r3] = sliceInflightAnswers(recoveredMessages, [["p3", { text: "任务 C", from: 0 }]]);
	expect(r3?.error === undefined && r3?.text === "全部核查通过", `自动重试恢复后应正常 done：${JSON.stringify(r3)}`).toBeTruthy();

	// 4) An untracked user notification is mixed in at the start offset: align to the user turn matching job.text so the answer is not misattributed.
	const interleavedMessages = [
		{ role: "user", content: [{ type: "text", text: "[steward] 旧任务已结单" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "收到旧任务结单通知" }] },
		{ role: "user", content: [{ type: "text", text: "[task from boss] 执行 6c65ff" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "6c65ff 已完成" }] },
	];
	const [r4] = sliceInflightAnswers(interleavedMessages, [["p4", { text: "[task from boss] 执行 6c65ff", from: 0 }]]);
	expect(r4?.error === undefined && r4?.text === "6c65ff 已完成", `应跳过未跟踪通知并切出目标任务答复：${JSON.stringify(r4)}`).toBeTruthy();

	// 5) Tracked, but the conversation has no matching user turn (history rebuilt by compaction / template expansion rewrote the body / cleared before delivery):
	//    the reply of an adjacent untracked notification must not count as that task's result; the cursor does not advance and later alignment still works.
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

	// 6) A formal empty-text sentinel (a task registered by wait-settled) has no body to match, so the existing range semantics stand.
	const sentinelMessages = [
		{ role: "user", content: [{ type: "text", text: "[steward] 旧任务已结单" }] },
		{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "收到旧任务结单通知" }] },
	];
	const [s1] = sliceInflightAnswers(sentinelMessages, [["wait1", { text: "", from: 0 }]]);
	expect(s1?.error === undefined && s1?.text === "收到旧任务结单通知", `空文本 sentinel 不应按未匹配处理：${JSON.stringify(s1)}`).toBeTruthy();

	// 7) Consecutive tasks with identical text: each slices its own range; equal text must not merge the segments.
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

	// Only explicit phase synchronisation throughout, no wall-clock timers: the old case paired a 15ms pre-check with a 40ms occupancy window, so under
	// heavy-load scheduling jitter or a slightly slow pre-check (>25ms) the third path legitimately started after the first round ended while the assertion
	// still demanded queued, producing a false red (once observed: notice:started,6c65ff:queued,628aca:started).
	const preparations = deferred(); // the async `_preparePrompt` pre-check is released only after all three paths have queued
	const releaseWindow = deferred(); // the first round's occupancy window closes only after the other two are judged queued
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
			// Simulate an async `_preparePrompt` (input hook / auth), where isStreaming has not been set true by this call yet.
			await preparations.promise;
			preflightsInFlight -= 1;
			if (isStreaming) {
				// The first round still owns the slot, so this path is released as queued and never enters `_startRun`.
				dispositions.push(`${label}:queued`);
				release();
				finished.resolve();
				return;
			}
			isStreaming = true;
			activeStarts += 1;
			if (preflightsInFlight > 0) concurrentStarts += 1;
			dispositions.push(`${label}:started`);
			// Enter `_startRun`, take activeRun synchronously and then open the gate, without blocking the whole LLM round.
			release();
			if (label === "notice") await releaseWindow.promise;
			isStreaming = false;
			activeStarts -= 1;
			finished.resolve();
		});
	};

	const prompts = [fakePrompt("notice"), fakePrompt("6c65ff"), fakePrompt("628aca")];
	// After all three paths have queued, drain microtasks only: with correct gating only the first round reaches the pre-check while the other two still hang on the prev chain.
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

	// Error path: a failing pre-check is released by the gate's finally; later submissions must not deadlock.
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
					// Simulate the main task entering waiting, awaiting finishTask to trigger abort.
					runtime.tracker.observe(name, { kind: "waiting" });
					return await new Promise((resolveTask) => {
						signal?.addEventListener("abort", () => resolveTask({ status: "failed", text: "", error: "cancelled" }), { once: true });
					});
				}
				resolve(text);
				await new Promise<void>((settle) => {
					// Wait for finishTask's abort/reorder path to finish before reporting, so the case does not end early.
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
			// Wait for t1 to enter waiting.
			for (let i = 0; i < 40 && runtime.tracker.get("lead")?.state !== "waiting"; i += 1) {
				await new Promise((r) => setTimeout(r, 10));
			}
			expect(runtime.tracker.get("lead")?.state, `前置：主单应进入 waiting 态，实际 t1=${JSON.stringify(t1)} tracker=${JSON.stringify(runtime.tracker.get("lead"))}`).toBe("waiting");

			// Attach the second concurrent non-writing task 6c65ff (createTask takes the concurrent + insert path while a manager is in flight).
			const t2 = await runtime.createTask("lead", "并发单 6c65ff");
			inserts.length = 0; // clear the notifications from creating the concurrent task so only finishTask-phase calls are observed.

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
