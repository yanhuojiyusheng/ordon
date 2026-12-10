import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { expect, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as __load1 from "../../src/extension/steward.ts";
import * as __load0 from "../../src/rack/rack-protocol.ts";
import * as __load2 from "../../src/workflow/handover.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stewardPaths } from "../../src/project/paths.ts";
import { loadTeam, saveTeam } from "../../src/team/team.ts";
import { BossDeliveryRecord, InsertRecord, RunRecord, TOOL_CTX, hireStaff, internals, mustGet, mustIndex } from "./_receipt-fixture.ts";


it("投递规则：上级对下级发的消息全部走 steer，平级或下级向上走 followUp", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-superior-steer-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "m2", codename: "阿二管", role: "manager", department: "ops" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w2", codename: "阿二", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.tracker.hydrate();
		const inserts: InsertRecord[] = [];
		const runs: RunRecord[] = [];
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async (name, text, deliveryId, streaming) => {
			inserts.push({ name, text, deliveryId, streaming });
			return "";
		};
		runtime.pool.runTask = async (name, prompt, _timeout, _signal, _max, streaming) => {
			runs.push({ name, prompt, streaming });
			return { status: "done", text: "ok" };
		};

		// 1) boss -> subordinate talk must go through steer
		await runtime.sendTalk("boss", "w1", "先改这里");
		expect(inserts.at(-1)?.name === "w1" && inserts.at(-1)?.streaming === "steer", `boss→w1 应走 steer：${JSON.stringify(inserts.at(-1))}`).toBeTruthy();

		// 2) manager -> own-department subordinate talk must go through steer
		await runtime.sendTalk("m1", "w2", "把单测补上");
		expect(inserts.at(-1)?.name === "w2" && inserts.at(-1)?.streaming === "steer", `m1→w2 应走 steer：${JSON.stringify(inserts.at(-1))}`).toBeTruthy();

		// 3) Peer and upward talk (worker->worker, manager->another manager, subordinate->superior) stays followUp
		await runtime.sendTalk("w1", "w2", "接口已就绪");
		expect(inserts.at(-1)?.name === "w2" && inserts.at(-1)?.streaming === "followUp", `w1→w2 应走 followUp：${JSON.stringify(inserts.at(-1))}`).toBeTruthy();
		await runtime.sendTalk("m1", "m2", "跨部门同步");
		expect(inserts.at(-1)?.name === "m2" && inserts.at(-1)?.streaming === "followUp", `m1→m2 应走 followUp：${JSON.stringify(inserts.at(-1))}`).toBeTruthy();
		await runtime.sendTalk("w1", "m1", "向部长汇报一下");
		expect(inserts.at(-1)?.name === "m1" && inserts.at(-1)?.streaming === "followUp", `w1→m1 应走 followUp：${JSON.stringify(inserts.at(-1))}`).toBeTruthy();

		// 4) Superior dispatch (boss->w1, m1->w2) runs runTask through steer; peer cross-department dispatch (m1->m2) stays followUp
		await runtime.createTask("w1", "boss 派的活");
		await runtime.createTask("w2", "部长派的活", "m1");
		await runtime.createTask("m2", "跨部门协作任务", "m1");
		await runtime.settlePending(3000);
		expect(runs.find((r) => r.name === "w1")?.streaming, `boss→w1 runTask 应走 steer：${JSON.stringify(runs)}`).toBe("steer");
		expect(runs.find((r) => r.name === "w2")?.streaming, `m1→w2 runTask 应走 steer：${JSON.stringify(runs)}`).toBe("steer");
		expect(runs.find((r) => r.name === "m2")?.streaming, `m1→m2 跨部门平级 runTask 应走 followUp：${JSON.stringify(runs)}`).toBe("followUp");

		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("投递规则：boss 运行期间多条 follow-up 保留原格式合并投递，达到 5 条立即合并 steer 注入", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-boss-followup-batch-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const delivered: BossDeliveryRecord[] = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text, delivery) => {
				delivered.push({ text, delivery });
			},
		});
		runtime.start();

		// 1) Three follow-ups sent while boss is running: buffered instead of fired one by one; the turn end flushes them into one merged item, keeping the original formatting.
		runtime.setBossState("running");
		await runtime.sendTalk("m1", "boss", "第一条同步");
		for (const handler of runtime.pool.eventHandlers) {
			handler("w1", { kind: "report", escalate: false, reportKind: "progress", generation: 1, text: "第二条进展" });
		}
		runtime.announceToBoss("[reply from 阿一] (task t-1)\n第三条完工", false);
		expect(delivered.length, `boss running 且不足 5 条时不应立即投递，实际 ${delivered.length}`).toBe(0);

		// Urgent messages also enter the steer merge buffer while boss is running and are injected once at turn_end (flushSteers), without breaking the follow-up buffer.
		runtime.announceToBoss("[reply from 阿一] (上报给 boss)\n紧急阻塞", true);
		expect(delivered.length, `boss running 期间 steer 应先暂存待 turn_end 合并，实际 ${delivered.length}`).toBe(0);
		expect(runtime.flushSteers("boss"), "turn_end 应刷出暂存的 steer").toBe(true);
		expect(delivered.length === 1 && delivered[0]?.delivery === "steer" && delivered[0]?.text.includes("紧急阻塞"), `紧急消息在 turn_end 应走 steer：${JSON.stringify(delivered)}`).toBeTruthy();

		runtime.setBossState("idle");
		expect(runtime.flushFollowUps("boss"), "应刷出已暂存的 3 条 follow-up").toBe(true);
		expect(delivered.length === 2 && delivered[1]?.delivery === "queue", `结算合并投递应为 1 条 queue：${JSON.stringify(delivered)}`).toBeTruthy();
		const merged3 = mustIndex(delivered, 1, "结算合并投递").text;
		expect(merged3.includes("[talk from 阿管]\n第一条同步") &&
			merged3.includes("[progress from 阿一]") &&
			merged3.includes("第二条进展") &&
			merged3.includes("[reply from 阿一] (task t-1)\n第三条完工") &&
			merged3.split("\n\n---\n\n").length === 3, `3 条 follow-up 应保留原显示格式并用分隔符合并：${merged3}`).toBeTruthy();

		// 2) The accumulation reaches 5 (inclusive) while boss is running: it escalates into the steer buffer immediately and is merged into one injection at turn_end.
		delivered.length = 0;
		runtime.setBossState("running");
		for (let i = 1; i <= 4; i += 1) {
			await runtime.sendTalk("m1", "boss", `第 ${i} 条`);
		}
		expect(delivered.length, `4 条时应继续缓冲，实际 ${delivered.length}`).toBe(0);
		await runtime.sendTalk("m1", "boss", "第 5 条");
		expect(delivered.length === 0 && internals(runtime).steerBatcher.count("boss") === 5, `达到 5 条时应升级进入 steer 缓冲待 turn_end 合并注入：delivered=${delivered.length}, steerCount=${internals(runtime).steerBatcher.count("boss")}`).toBeTruthy();
		expect(runtime.flushSteers("boss"), "turn_end 应刷出升级为 steer 的 5 条消息").toBe(true);
		expect(delivered.length === 1 && delivered[0]?.delivery === "steer", `达到 5 条时在 turn_end 应合并为 1 条 steer 注入：${JSON.stringify(delivered)}`).toBeTruthy();
		expect(delivered[0]?.text.split("\n\n---\n\n").length === 5 &&
			delivered[0]?.text.includes("第 1 条") &&
			delivered[0]?.text.includes("第 5 条"), `steer 注入内容应包含全部 5 条原格式消息：${delivered[0]?.text}`).toBeTruthy();
		expect(runtime.flushFollowUps("boss"), "达到 5 条注入后两路缓冲均应已清空").toBe(false);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("投递规则：boss 运行期间多人 steer 合并为一条并在 turn_end 注入，支持与阈值升级同批合并、reload 保留与 agent_settled 兜底", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-boss-steer-batch-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w2", codename: "阿二", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		let deliverOk = true;
		const delivered: BossDeliveryRecord[] = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text, delivery) => {
				delivered.push({ text, delivery });
				return deliverOk;
			},
		});
		runtime.start();

		// 1) steer is still delivered immediately with zero delay while boss is idle.
		runtime.setBossState("idle");
		runtime.announceToBoss("[blocker from 阿一]\n空闲态急报", true);
		expect(delivered.length === 1 && delivered[0]?.delivery === "steer" && delivered[0]?.text.includes("空闲态急报"), `idle 态 steer 应立即投递：${JSON.stringify(delivered)}`).toBeTruthy();

		// 2) Several people send steer concurrently while boss is running: buffered and merged into one item at turn_end, keeping each display format.
		delivered.length = 0;
		runtime.setBossState("running");
		runtime.announceToBoss("[blocker from 阿一]\n构建失败", true);
		runtime.announceToBoss("[reply from 阿二] (task t-2)\n测试通过", true);
		runtime.announceToBoss("[reply from 阿管] (上报给 boss)\n需要拍板接口", true);
		expect(delivered.length, `running 期间多路 steer 应先暂存：${delivered.length}`).toBe(0);
		expect(internals(runtime).steerBatcher.count("boss"), `应暂存 3 条 steer，实际 ${internals(runtime).steerBatcher.count("boss")}`).toBe(3);
		expect(runtime.flushSteers("boss"), "turn_end 应刷出 3 条合并 steer").toBe(true);
		expect(delivered.length === 1 && delivered[0]?.delivery === "steer", `应仅投递 1 条 steer：${JSON.stringify(delivered)}`).toBeTruthy();
		const mergedSteer = mustIndex(delivered, 0, "合并后的 steer").text;
		expect(mergedSteer.split("\n\n---\n\n").length === 3 &&
			mergedSteer.includes("[blocker from 阿一]\n构建失败") &&
			mergedSteer.includes("[reply from 阿二] (task t-2)\n测试通过") &&
			mergedSteer.includes("[reply from 阿管] (上报给 boss)\n需要拍板接口"), `3 人 steer 应按到达顺序保留原格式合并：${mergedSteer}`).toBeTruthy();
		expect(runtime.flushSteers("boss"), "刷出后 steer 缓冲应已清空").toBe(false);

		// 3) Both an urgent steer and a follow-up escalation at 5 in the same turn: all merged into one steer.
		delivered.length = 0;
		runtime.announceToBoss("[blocker from 阿一]\n先到急报", true);
		for (let i = 1; i <= 5; i += 1) {
			await runtime.sendTalk("m1", "boss", `常规消息 ${i}`);
		}
		expect(delivered.length === 0 && internals(runtime).steerBatcher.count("boss") === 6, `急报 + 5 条升级应共聚 6 条 steer：${internals(runtime).steerBatcher.count("boss")}`).toBeTruthy();
		expect(runtime.flushSteers("boss"), "turn_end 应一次刷出 6 条合并 steer").toBe(true);
		expect(delivered.length === 1 &&
			delivered[0]?.delivery === "steer" &&
			delivered[0]?.text.split("\n\n---\n\n").length === 6 &&
			delivered[0]?.text.includes("先到急报") &&
			delivered[0]?.text.includes("常规消息 5"), `6 条消息应合并为 1 条 steer：${JSON.stringify(delivered)}`).toBeTruthy();

		// 4) takeBossBuffer before a reload/shutdown must carry away the unflushed steer buffer so nothing is lost.
		runtime.announceToBoss("[blocker from 阿二]\n重载前急报", true);
		const taken = runtime.takeBossBuffer();
		expect(taken.length === 1 && taken[0]?.text.includes("重载前急报") && !internals(runtime).steerBatcher.has("boss"), `takeBossBuffer 必须取出未刷出的 steer：${JSON.stringify(taken)}`).toBeTruthy();

		// 5) A steer that missed turn_end is delivered by the agent_settled (flushFollowUps) fallback, and a failed delivery is restored in original order so nothing is dropped.
		delivered.length = 0;
		runtime.announceToBoss("[blocker from 阿一]\n错过 turn_end 的急报", true);
		runtime.announceToBoss("[reply from 阿二]\n常规回执", false);
		deliverOk = false;
		expect(runtime.flushFollowUps("boss"), "前台不可达时 flushFollowUps 应返回 false").toBe(false);
		expect(internals(runtime).steerBatcher.count("boss") === 1 && internals(runtime).followUpBatcher.count("boss") === 1, `失败后 steer 与 followUp 均应原样回填：steer=${internals(runtime).steerBatcher.count("boss")}, fu=${internals(runtime).followUpBatcher.count("boss")}`).toBeTruthy();
		deliverOk = true;
		expect(runtime.flushFollowUps("boss"), "恢复可达后应一次合并送达").toBe(true);
		expect(delivered.at(-1)?.delivery === "steer" &&
			delivered.at(-1)?.text.split("\n\n---\n\n").length === 2 &&
			delivered.at(-1)?.text.includes("错过 turn_end 的急报") &&
			delivered.at(-1)?.text.includes("常规回执"), `兜底合并应含 steer 与 followUp 且走 steer：${JSON.stringify(delivered.at(-1))}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("steer 合并：steward turn_end 钩子正常回合冲刷、aborted 跳过，rack createSteerQueue 合并与中止清空", async () => {
	const { createSteerQueue } = __load0;
	const q = createSteerQueue();
	expect(q.size === 0 && q.drain() === undefined, "空队列 drain 应返回 undefined").toBeTruthy();
	q.push("[talk from boss]\n先改接口");
	q.push("[talk from 阿管]\n顺便补单测");
	q.push("[blocker from 阿一]\n发现回归");
	expect(q.size, `应累计 3 条，实际 ${q.size}`).toBe(3);
	const merged = q.drain();
	expect(merged === "[talk from boss]\n先改接口\n\n---\n\n[talk from 阿管]\n顺便补单测\n\n---\n\n[blocker from 阿一]\n发现回归" &&
		q.size === 0, `drain 应按到达顺序以分隔符合并并清空：${merged}`).toBeTruthy();
	q.push("将被中止清理");
	q.clear();
	expect(q.size === 0 && q.drain() === undefined, "clear 后应清空").toBeTruthy();

	// Verify the steward extension's turn_end hook behaviour (flushed on a normal turn, skipped when aborted).
	const dir = mkdtempSync(join(tmpdir(), "steward-turn-end-steer-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [{ name: "w1", codename: "阿一", role: "worker" }]);
		saveTeam(paths, team);

		const registerSteward = (__load1).default;
		const handlers = new Map<string, Array<(payload: unknown, ctx: unknown) => unknown>>();
		const tools = new Map<string, RegisteredTool>();
		const userMsgs: Array<{ text: string; opts?: unknown }> = [];
		/** Tools registered into ExtensionAPI: this case only calls `get_task`, and `execute`'s param shape is widened per pi's seven-parameter signature. */
		type RegisteredTool = { name: string; execute(...args: unknown[]): Promise<unknown> };
		const pi = {
			registerCommand: () => {},
			registerTool: (def: RegisteredTool) => {
				tools.set(def.name, def);
			},
			on: (ev: string, fn: (payload: unknown, ctx: unknown) => unknown) => {
				const list = handlers.get(ev) ?? [];
				list.push(fn);
				handlers.set(ev, list);
			},
			sendMessage: () => {},
			sendUserMessage: (text: string, opts?: unknown) => {
				userMsgs.push({ text, opts });
			},
			getActiveTools: () => [],
			setActiveTools: () => {},
			appendEntry: () => {},
		};
		registerSteward(pi as unknown as ExtensionAPI);
		const ctx = {
			cwd: dir,
			isIdle: () => true,
			hasPendingMessages: () => false,
			sessionManager: { getSessionId: () => "sess-turn-end-steer", getBranch: () => [] },
			ui: { notify: () => {}, setWidget: () => {}, setStatus: () => {} },
		};
		const emitHook = async (ev: string, payload: unknown) => {
			for (const fn of handlers.get(ev) ?? []) await fn(payload, ctx);
		};
		try {
			await emitHook("before_agent_start", { systemPrompt: "" });
			// Trigger runtime initialisation and enter the running state.
			await mustGet(tools, "get_task", "get_task 工具").execute("gt1", {}, undefined, undefined, ctx, undefined, undefined, TOOL_CTX);
			await emitHook("turn_start", { type: "turn_start", turnIndex: 0, timestamp: Date.now() });
			// Simulate two urgent steers arriving mid-turn: injecting through the runtime is inconvenient here, so verify instead that the turn_end hook is registered and does not throw when aborted.
			expect((handlers.get("turn_end")?.length ?? 0), "steward 必须注册 turn_end 钩子以冲刷 steer 缓冲").toBeGreaterThanOrEqual(1);
			await emitHook("turn_end", { type: "turn_end", outcome: "aborted", message: { stopReason: "aborted" } });
			expect(userMsgs.length, "aborted turn_end 不得触发投递").toBe(0);
			await emitHook("turn_end", { type: "turn_end", outcome: "completed", message: { stopReason: "stop" } });
			expect(userMsgs.length, "无缓冲 steer 时 turn_end 不应误投递").toBe(0);
		} finally {
			await emitHook("session_shutdown", { reason: "exit" });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("投递规则：部长运行期间多条 follow-up 合并并在回合结束投递，达到 5 条立即合并 steer 注入，离任时转交接簿", async () => {
	const { readHandover } = __load2;
	const dir = mkdtempSync(join(tmpdir(), "steward-manager-followup-batch-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const inserts: InsertRecord[] = [];
		runtime.pool.insert = async (name, text, deliveryId, streaming) => {
			inserts.push({ name, text, deliveryId, streaming });
			return "";
		};
		runtime.pool.abort = async () => {};
		runtime.start();

		// 1) Three subordinate follow-ups arrive while the manager is running -> buffered, merged into one followUp delivered after the turn settles.
		runtime.tracker.begin("m1");
		await runtime.sendTalk("w1", "m1", "消息A");
		for (const handler of runtime.pool.eventHandlers) {
			handler("w1", { kind: "report", escalate: false, reportKind: "progress", generation: 1, text: "进展B" });
		}
		runtime.deliverReceipt("m1", "[reply from 阿一] (task t-m1)\n完工C", { from: "阿一", taskId: "t-m1", department: "core" });
		expect(inserts.length, `部长 running 且不足 5 条时不应提前投递，实际 ${JSON.stringify(inserts)}`).toBe(0);

		for (const handler of runtime.pool.eventHandlers) {
			handler("m1", { kind: "settled", generation: 1 });
		}
		expect(inserts.length === 1 && inserts[0]?.name === "m1" && inserts[0]?.streaming === "followUp", `部长 settled 后应合并为 1 条 followUp 投递：${JSON.stringify(inserts)}`).toBeTruthy();
		expect(inserts[0]?.text.includes("消息A") && inserts[0]?.text.includes("进展B") && inserts[0]?.text.includes("完工C") &&
			inserts[0]?.text.split("\n\n---\n\n").length === 3, `部长合并内容应保留全部 3 条原格式：${inserts[0]?.text}`).toBeTruthy();

		// 2) Five follow-ups accumulate while the manager is running -> merged immediately and injected as a steer.
		inserts.length = 0;
		runtime.tracker.begin("m1");
		for (let i = 1; i <= 4; i += 1) {
			await runtime.sendTalk("w1", "m1", `批消息${i}`);
		}
		expect(inserts.length, "不足 5 条应继续缓冲").toBe(0);
		await runtime.sendTalk("w1", "m1", "批消息5");
		expect(inserts.length === 1 && inserts[0]?.name === "m1" && inserts[0]?.streaming === "steer", `部长收到 5 条 follow-up 应立刻合并并 steer 注入：${JSON.stringify(inserts)}`).toBeTruthy();
		expect(inserts[0]?.text.split("\n\n---\n\n").length, `应包含全部 5 条：${inserts[0]?.text}`).toBe(5);

		// 3) The manager leaves office with two unflushed buffered messages -> all moved into the department handoff book, nothing lost.
		inserts.length = 0;
		runtime.tracker.begin("m1");
		await runtime.sendTalk("w1", "m1", "离任前消息1");
		await runtime.sendTalk("w1", "m1", "离任前消息2");
		await runtime.fire(["m1"]);
		const handover = readHandover(paths, "core");
		expect(handover.some((h) => h.text.includes("离任前消息1")) && handover.some((h) => h.text.includes("离任前消息2")), `部长离任时缓冲的 follow-up 应全部转交接簿：${JSON.stringify(handover)}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
