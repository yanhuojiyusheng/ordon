import { expect, it } from "vitest";
import type { Member } from "../../src/team/types.ts";
import type { MemberRpcPayload } from "../../src/rack/rack-protocol.ts";
import { buildSampleTeam, deferred, rtOf, withStubModelAgentDir, type TestRuntime } from "./_task-model-fixture.ts";
import * as __load0 from "../../src/project/lock.ts";
import { notesFile, } from "../../src/project/paths.ts";
import { loadTeam, } from "../../src/team/team.ts";
import * as handoverModule from "../../src/workflow/handover.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";

it("task-model/模型桩资源失败：listen 与两处写入失败均退出、无残留、环境还原", async () => {
	const saved = process.env.PI_CODING_AGENT_DIR;
	// 本用例独占父目录：只检查自己创建的临时目录，异进程并行的同名前缀不会造成假红/掩盖泄漏。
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
		expect(listenError?.code, `监听失败必须保留原错：${listenError?.message}`).toBe("EADDRINUSE");
		expect(modelsError?.message.includes("injected stub write failure: models"), `models.json 写失败必须保留原错：${modelsError?.message ?? ""}`).toBeTruthy();
		expect(settingsError?.message.includes("injected stub write failure: settings"), `settings.json 写失败必须保留原错：${settingsError?.message ?? ""}`).toBeTruthy();
	} finally {
		await new Promise((resolve) => blocker.close(resolve));
	}
	expect(readdirSync(parentDir).length, `失败路径不得在独占父目录里残留临时 agentDir：${readdirSync(parentDir).join(",")}`).toBe(0);
	expect(process.env.PI_CODING_AGENT_DIR, `失败路径必须还原 PI_CODING_AGENT_DIR：${process.env.PI_CODING_AGENT_DIR}`).toBe(saved);
	rmSync(parentDir, { recursive: true, force: true });
});

// 超时重试重复投递：rack 成员 RPC 的同一操作在重投后只能落盘/投递一次。三层共用同一入口
// `handleMemberRpc`：同 requestId 回放已完成回执；换号但同形的重试并到仍在执行的第一次；
// 第一次完成后再来的同形调用是真新请求，必须照常执行。
it("task-model/rpc-dedupe：重投不重复落盘/投递（假池，不依赖模型凭据）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-rpc-dedupe-"));
	const gate = deferred<void>();
	let gateOpen = false;
	let runtime = undefined as TestRuntime | undefined;
	try {
		buildSampleTeam(dir);
		runtime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "rpc-dedupe", deliverToBoss: () => {} }));
		const inserted: Array<Parameters<TestRuntime["pool"]["insert"]>> = [];
		// 只验证 RPC 去重层：用假 insert 卡住投递即可，不 spawn 真成员会话。
		// 旧码把真池塞进这个顶层块，无模型凭据时整域中止且不打印汇总。
		runtime.pool.insert = (...args) => {
			inserted.push(args);
			return gateOpen ? Promise.resolve("") : gate.promise.then(() => "");
		};
		const notePath = notesFile(runtime.paths, "w1");
		const flush = async () => {
			for (let i = 0; i < 8; i += 1) await Promise.resolve();
		};

		// A) 同 requestId 的重复 note：第二次必须回放第一次回执，笔记只追加一次（不重复落盘）。
		const notePayload = { kind: "note", requestId: "note-dup-1", generation: 1, target: "w1", text: "同号重复笔记只能落一次" } as unknown as MemberRpcPayload;
		const noteFirst = await runtime.handleMemberRpc("m_fix", notePayload);
		expect(noteFirst.ok, `首条 note 应成功：${noteFirst.text}`).toBeTruthy();
		const noteSecond = await runtime.handleMemberRpc("m_fix", { ...notePayload });
		expect(noteSecond.ok && noteSecond.text === noteFirst.text, `同 requestId 应回放首条回执：${noteSecond.text}`).toBeTruthy();
		const noteBody = readFileSync(notePath, "utf8");
		expect(noteBody.split("同号重复笔记只能落一次").length - 1, `同 requestId 重投不得重复落盘：${noteBody}`).toBe(1);

		// B) 换号同形 talk：第一次仍挂在投递闸门上时第二路到达，两路都必须拿到同一份成功回执，成员只收到一次。
		const talkPayload = { kind: "talk", target: "w1", text: "换号重试只投递一次" };
		const talkFirst = runtime.handleMemberRpc("m_fix", { ...talkPayload, requestId: "talk-1" } as unknown as MemberRpcPayload);
		await flush();
		const talkSecond = runtime.handleMemberRpc("m_fix", { ...talkPayload, requestId: "talk-2" } as unknown as MemberRpcPayload);
		await flush();
		expect(inserted.length, `在途同形重试不得提前重复投递：${inserted.length}`).toBe(1);
		gateOpen = true;
		gate.resolve();
		const [first, second] = await Promise.all([talkFirst, talkSecond]);
		expect(first.ok && second.ok, `两路都应以成功回执放行：${first.text} / ${second.text}`).toBeTruthy();
		expect(second.text, `在途合并应回放同一回执：${first.text} / ${second.text}`).toBe(first.text);
		expect(inserted.length, `同形在途重试只能投递一次：${inserted.length}`).toBe(1);

		// C) 第一次完成之后再来的同形请求是真新请求：必须照常执行，不能被缓存吞掉。
		const talkThird = await runtime.handleMemberRpc("m_fix", { ...talkPayload, requestId: "talk-3" } as unknown as MemberRpcPayload);
		expect(talkThird.ok, `完成后同形新请求应正常执行：${talkThird.text}`).toBeTruthy();
		expect(inserted.length, `完成后同形新请求必须再次投递：${inserted.length}`).toBe(2);
		expect(String(inserted[1]?.[1]).includes("换号重试只投递一次"), `第二次投递应带原始文本：${String(inserted[1]?.[1])}`).toBeTruthy();

		// D) 不同代次/失效成员仍走原有校验，不能被去重缓存绕过。
		const liveGen = runtime!.reload().members.m_fix?.generation ?? 1;
		const stale = await runtime.handleMemberRpc("m_fix", { ...notePayload, generation: liveGen + 99 } as unknown as MemberRpcPayload);
		expect(!stale.ok && stale.text.includes("generation is stale"), `代次不符必须拒绝：${stale.text}`).toBeTruthy();
	} finally {
		gateOpen = true;
		gate.resolve();
		await runtime?.stopAndWait?.();
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

// 真池覆盖：成员 rack 走本地模型桩（隔离 agentDir），不依赖本机真实凭据，也不因无关 *_API_KEY 假红。
it("task-model/rpc-dedupe-real-pool：真池上换号重试只投递一次（本地模型桩）", async () => {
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

			const talkPayload = { kind: "talk", target: "w1", text: "换号重试只投递一次" };
			const talkFirst = runtime.handleMemberRpc("m_fix", { ...talkPayload, requestId: "talk-1" } as unknown as MemberRpcPayload);
			await flush();
			const talkSecond = runtime.handleMemberRpc("m_fix", { ...talkPayload, requestId: "talk-2" } as unknown as MemberRpcPayload);
			await flush();
			expect(inserted.length, `在途同形重试不得提前重复投递：${inserted.length}`).toBe(1);
			gateOpen = true;
			gate.resolve();
			const [first, second] = await Promise.all([talkFirst, talkSecond]);
			expect(first.ok && second.ok, `真池两路都应以成功回执放行：${first.text} / ${second.text}`).toBeTruthy();
			expect(second.text, `真池在途合并应回放同一回执：${first.text} / ${second.text}`).toBe(first.text);
			expect(inserted.length, `真池同形在途重试只能投递一次：${inserted.length}`).toBe(1);

			const talkThird = await runtime.handleMemberRpc("m_fix", { ...talkPayload, requestId: "talk-3" } as unknown as MemberRpcPayload);
			expect(talkThird.ok, `真池完成后同形新请求应正常执行：${talkThird.text}`).toBeTruthy();
			expect(inserted.length, `真池完成后同形新请求必须再次投递：${inserted.length}`).toBe(2);
			expect(String(inserted[1]?.[1]).includes("换号重试只投递一次"), `真池第二次投递应带原始文本：${String(inserted[1]?.[1])}`).toBeTruthy();
			// 桩必须真收到模型请求，才证明覆盖走的是完整 rack 会话，而不是被内层短路。
			// insert 只保证消息进了 rack 队列，模型回合异步启动，因此有界等一小会再断言。
			const waitStartedAt = Date.now();
			while (requests.length === 0 && Date.now() - waitStartedAt < 15_000) {
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			expect(requests.length, `本地模型桩必须收到真实模型请求：${requests.length}`).toBeGreaterThan(0);
		} finally {
			gateOpen = true;
			gate.resolve();
			await runtime?.stopAndWait?.();
			runtime?.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

it("task-model/delegate-empty-hire：空 hire 数组不得静默退回建单", async () => {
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

		// 旧码红证：hire 空数组 + target + task 沿 `event.hire?.length` 判空落到建单分支，静默建单。
		const rpcReply = await rt.handleMemberRpc("m_fix", {
			kind: "delegate",
			requestId: "hire-empty-rpc",
			generation: 1,
			hire: [],
			target: "w1",
			task: "顺带修一处",
		});
		expect(!rpcReply.ok && rpcReply.text.includes("hire"), `空 hire 的成员 RPC 必须拒绝并点明 hire：${JSON.stringify(rpcReply)}`).toBeTruthy();
		expect(rt.assignedTasksOf("w1").length, `空 hire 不得静默建单：${before} -> ${rt.assignedTasksOf("w1").length}`).toBe(before);

		await rt.handleDelegate({ name: "m_fix", generation: 1 }, {
			kind: "delegate",
			requestId: "hire-empty-event",
			generation: 1,
			hire: [],
			target: "w1",
			task: "顺带修一处",
		});
		expect(rt.assignedTasksOf("w1").length, `单向 delegate 空 hire 同样不得建单：${before} -> ${rt.assignedTasksOf("w1").length}`).toBe(before);
		expect(replies.some((text) => text.includes("hire")), `单向 delegate 空 hire 应回可读拒绝：${JSON.stringify(replies)}`).toBeTruthy();
		await rt.stopAndWait();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/project-lock-unwritable：锁目录不可写时报可读错误", async () => {
	const { ProjectBusyError, acquireProjectLock } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-lock-ro-"));
	try {
		// a) 目录已存在但不可写：DatabaseSync 打开失败（旧码抛原始 SQLite 文本）。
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
		expect(sqliteError instanceof Error, "不可写锁目录必须抛错而不是静默放行").toBeTruthy();
		const sqliteErr = sqliteError as Error;
		expect(!sqliteErr.message.includes("unable to open database file"), `不得向用户抛原始 SQLite 文本：${sqliteErr.message}`).toBeTruthy();
		expect(sqliteErr.message.includes("lock file") && sqliteErr.message.includes("not permitted"), `应说明锁目录不可写或无权限：${sqliteErr.message}`).toBeTruthy();
		expect(!(sqliteError instanceof ProjectBusyError), `权限问题不得误报为进程占用：${sqliteErr.message}`).toBeTruthy();

		// b) 目录都建不出来（父目录不可写）：mkdirSync 的 EACCES 同样必须转可读错误。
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
		expect(mkdirError instanceof Error, "无法创建锁目录时必须抛错").toBeTruthy();
		expect((mkdirError as Error).message.includes("lock file") && (mkdirError as Error).message.includes("not permitted"), `mkdir 失败同样应给可读错误：${(mkdirError as Error).message}`).toBeTruthy();
		expect(!(mkdirError as Error).message.includes("unable to open database file"), `mkdir 失败不得混入 SQLite 文本：${(mkdirError as Error).message}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// 缺陷③：卡死提醒的「可投递性（部长在岗）」检查必须先于 emit，且 insert 抛错不得再往交接簿
// 补一份同文（`insert` 已落地却抛错时，旧实现 `.catch(() => queueHandover(...))` 会让同一条回执
// 在补任/重启回放时被投第二次）。
it("task-model/f7-stuck-route：卡死提醒先投递后 emit，insert 落地后抛错不再补落交接（重启不二次投递）", async () => {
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
		const task = await runtime.createTask("w1", "修一处缓存，卡住要告警", "m_fix");
		// 模拟「会话已落地但管道先断」：insert 先记录再抛错 —— 这正是旧实现重复投递的前提。
		runtime.pool.insert = async (name, text) => {
			landed.push({ name, text });
			throw new Error("rack pipe broken after land");
		};
		runtime.tracker.begin("w1", task.taskId);
		const stuck = runtime.tracker.tick(Date.now() + 10_000_000);
		expect(stuck.length === 1 && stuck[0]?.name === "w1", `应判 w1 卡死：${JSON.stringify(stuck)}`).toBeTruthy();
		for (let i = 0; i < 8; i += 1) await Promise.resolve();

		const stuckViz = vizEvents.filter((ev) => String(ev.summary).includes("may be stuck"));
		const handover = handoverModule.readHandover(paths, "修复部");
		expect(stuckViz.length, `卡死告警应只 emit 一次：${JSON.stringify(stuckViz)}`).toBe(1);
		expect(stuckViz[0]?.landedAtEmit, `emit 必须发生在投递之后（旧码先 emit 再投递，此时本地落地数=0；同期交接簿已多 ${handover.length} 条同文）：${stuckViz[0]?.landedAtEmit}`).toBe(1);
		expect(landed.length === 1 && landed[0]?.name === "m_fix", `告警应投给在岗部长一次：${JSON.stringify(landed)}`).toBeTruthy();
		expect(warnings.some((m) => m.includes("not confirmed delivered to m_fix") && m.includes(task.taskId)), `投递抛错必须留一条指名收件人与工单的可诊断告警：${JSON.stringify(warnings)}`).toBeTruthy();
		expect(handover.length, `insert 抛错不得再补落一条同文交接（旧码在此会多 1 条，重启即二次投递）：${JSON.stringify(handover)}`).toBe(0);
		runtime.stopAndWait?.();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * 建一个「report(done) 已登记、回合还没收尾」的现场：runTask 卡在闸门上，成员交卷后
 * 记账桶在 `reported` 里，而 `settleDeliveredReport` 永远不会先跑（只有放闸才会跑，
 * 且那时账本已被停活清掉、只能早退）。用来钉死 fire/stop 不得把这一轮用量静默丢掉。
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
		// 本轮真实用量：只有交卷后才可能有增量，停活前的桶里必须已经记着它。
		usage = { input: 900, output: 300, cacheRead: 2100, cacheWrite: 0, total: 3300 };
		cost = 0.042;
		entered.resolve();
		await release.promise;
		return { status: "failed", text: "", error: "cancelled" };
	};
	const task = await rt.createTask("w1", "完工后不结单就被停活的工单");
	await entered.promise;
	rt.delivery.deliverReport(loadTeam(paths).members.w1 as Member, {
		kind: "report",
		generation: 1,
		reportKind: "done",
		taskId: task.taskId,
		text: "已完工，等待验收",
	} as unknown as Parameters<typeof rt.delivery.deliverReport>[1]);
	expect(rt.assignedTasks.get(task.taskId)?.reportedDone, "前置：report(done) 必须已登记到账本").toBe(true);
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
	expect(metric, `${label}：report(done) 已登记的那一轮用量不得因停活丢 metrics（${JSON.stringify(metrics)}）`).toBeTruthy();
	expect(metric?.status, `${label}：已交卷轮必须按 done 落指标，实际 ${metric?.status}`).toBe("done");
	expect(metric?.usage.total === 3300 && Math.abs((metric?.cost ?? 0) - 0.042) < 1e-9, `${label}：用量与费用必须原样记入，实际 ${JSON.stringify(metric)}`).toBeTruthy();
}

it("task-model/stop-keeps-reported-usage：report(done) 登记后未结单就被 stop，该轮用量必须落 metrics", async () => {
	const { rt, taskId, dispose } = await makeReportedDoneHold("stop-reported-usage");
	try {
		const stop = await rt.stopWork("w1");
		expect(stop.ok, `stop 应成功：${stop.message}`).toBeTruthy();
		expect(!rt.assignedTasks.has(taskId), "前置：stop 必须清掉这条已登记但未结单的工单").toBeTruthy();
		assertDoneMetric(rt, taskId, "stop");
		} finally {
		await dispose();
	}
});

it("task-model/fire-keeps-reported-usage：report(done) 登记后未结单就被 fire，该轮用量必须落 metrics", async () => {
	const { rt, taskId, dispose } = await makeReportedDoneHold("fire-reported-usage");
	try {
		const fired = await rt.fire(["w1"], "boss");
		expect(fired.ok, `fire 应成功：${fired.message}`).toBeTruthy();
		expect(!rt.assignedTasks.has(taskId), "前置：fire 必须清掉这条已登记但未结单的工单").toBeTruthy();
		assertDoneMetric(rt, taskId, "fire");
	} finally {
		await dispose();
	}
});
