import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { expect, it } from "vitest";
import * as __load5 from "../../src/rack/rack-protocol.ts";
import * as __load3 from "../../src/tools/member/report.ts";
import * as __load0 from "../../src/tools/wait.ts";
import * as __load1 from "../../src/workflow/handover.ts";
import * as __load4 from "../../src/workflow/report.ts";
import * as __load2 from "../../src/workflow/wait-barrier.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stewardPaths } from "../../src/project/paths.ts";
import { loadTeam, saveTeam } from "../../src/team/team.ts";
import { BossDeliveryRecord, MemberMessage, TOOL_CTX, deferred, eventOfKind, hireStaff, internals, isWellFormed, mustIndex, toolDetails } from "./_receipt-fixture.ts";
import type { RackEvent } from "../../src/rack/rack-protocol.ts";
import type { WaitRequest } from "../../src/workflow/wait-barrier.ts";
import type { TaskOutcome } from "../../src/rack/host.ts";


it("汇聚等待：boss mode=all 合并多个并行常规回执，全部完工时仅唤醒一次", async () => {
	const { createWaitTool } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-barrier-boss-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "w1", codename: "阿一", role: "worker" },
			{ name: "w2", codename: "阿二", role: "worker" },
		]);
		saveTeam(paths, team);

		const delivered: BossDeliveryRecord[] = [];
		const gates = new Map();
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text, delivery) => {
				delivered.push({ text, delivery });
			},
		});
		runtime.pool.runTask = async (member, _text, _timeoutMs, _signal, _maxDurationMs, _streaming): Promise<TaskOutcome> => {
			const gate = gates.get(member);
			if (gate) await gate.promise;
			return { status: "done", text: `${member} 完工` };
		};

		// With no in-flight task, mode=all skips the sleep (no terminate) and the default fallback window is one hour (3600s).
		const seenRequests: WaitRequest[] = [];
		const waitTool = createWaitTool("boss", (req) => {
			seenRequests.push(req);
			const armed = runtime.armWaitBarrier("boss", req);
			return armed.skipped ? { skipped: true } : armed.armed ? { tracking: armed.tracking } : undefined;
		});
		const skipped = await waitTool.execute("w0", { mode: "all" }, undefined, undefined, TOOL_CTX);
		expect(!("terminate" in skipped) && toolDetails(skipped).skipped === true, "无在途任务时应跳过等待而不结束本轮").toBeTruthy();
		expect(seenRequests[0]?.seconds, `默认内置唤醒时长应为 3600 秒（1 小时），实际 ${seenRequests[0]?.seconds}`).toBe(3600);

		// Dispatch two parallel tasks, then arm a mode=all aggregation barrier (no tasks argument tracks every boss in-flight task automatically).
		gates.set("w1", deferred());
		gates.set("w2", deferred());
		const r1 = await runtime.talk("w1", "改文件 A");
		const r2 = await runtime.talk("w2", "改文件 B");
		const waitRes = await waitTool.execute("w1", { mode: "all" }, undefined, undefined, TOOL_CTX);
		expect(waitRes.terminate === true && (toolDetails(waitRes).tracking as readonly string[] | undefined)?.length === 2, `应追踪两条在途任务：${JSON.stringify(waitRes)}`).toBeTruthy();

		// The first task finishes: buffered, boss not woken.
		gates.get("w1").resolve();
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(delivered.length, `首个常规完工应被缓冲，实际投递：${JSON.stringify(delivered)}`).toBe(0);

		// The second task finishes: the two merge into one batch receipt and boss wakes once.
		gates.get("w2").resolve();
		await runtime.settlePending(2000);
		expect(delivered.length, `全部完工应合并为 1 条投递，实际 ${delivered.length}`).toBe(1);
		expect(delivered[0]?.delivery, "常规批量回执在 auto 模式下仍走 queue").toBe("queue");
		expect(delivered[0]?.text.includes("batch receipt") && delivered[0]?.text.includes(r1.taskId) && delivered[0]?.text.includes(r2.taskId), `批量回执应包含两项任务内容：${delivered[0]?.text}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("汇聚等待：失败告警与到期立即刷出已缓冲回执，不丢消息", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-barrier-urgent-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "w1", codename: "阿一", role: "worker" },
			{ name: "w2", codename: "阿二", role: "worker" },
		]);
		saveTeam(paths, team);

		const delivered: BossDeliveryRecord[] = [];
		const gates = new Map();
		let w2Outcome: TaskOutcome = { status: "failed", text: "", error: "test failed" };
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text, delivery) => {
				delivered.push({ text, delivery });
			},
		});
		runtime.pool.runTask = async (member, _text, _timeoutMs, _signal, _maxDurationMs, _streaming): Promise<TaskOutcome> => {
			await gates.get(member).promise;
			return member === "w1" ? { status: "done", text: "w1 正常完成" } : w2Outcome;
		};

		// Scenario 1: w1 finishes first and is buffered; w2 failing breaks the barrier immediately and delivers the merged receipt via steer.
		gates.set("w1", deferred());
		gates.set("w2", deferred());
		const t1 = await runtime.talk("w1", "步骤一");
		const t2 = await runtime.talk("w2", "步骤二");
		expect(runtime.armWaitBarrier("boss", { tasks: [t1.taskId, t2.taskId], mode: "all" }).armed, "应登记屏障").toBeTruthy();
		gates.get("w1").resolve();
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(delivered.length, "w1 完工后应先缓冲").toBe(0);
		gates.get("w2").resolve();
		await runtime.settlePending(2000);
		expect(delivered.length === 1 && delivered[0]?.delivery === "steer", `失败应立即以 steer 打破屏障：${JSON.stringify(delivered)}`).toBeTruthy();
		expect(delivered[0]?.text.includes("w1 正常完成") && delivered[0]?.text.includes("test failed"), `应一并带出已缓冲回执与失败详情：${delivered[0]?.text}`).toBeTruthy();

		// Scenario 2: a timeout release flushes the collected receipts and marks the tasks still in flight.
		delivered.length = 0;
		w2Outcome = { status: "done", text: "w2 晚到完工" };
		gates.set("w1", deferred());
		gates.set("w2", deferred());
		const t3 = await runtime.talk("w1", "步骤三");
		const t4 = await runtime.talk("w2", "步骤四");
		runtime.armWaitBarrier("boss", { tasks: [t3.taskId, t4.taskId], mode: "all" });
		gates.get("w1").resolve();
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(delivered.length, "到期前应缓冲").toBe(0);
		const flushed = runtime.releaseWaitBarrier("boss", "timeout", true);
		expect(flushed.delivered && flushed.remaining.includes(t4.taskId), `到期应刷出缓冲并列出在途任务：${JSON.stringify(flushed)}`).toBeTruthy();
		expect(delivered.length === 1 && delivered[0]?.text.includes(t3.taskId) && delivered[0]?.text.includes(t4.taskId), `到期消息应包含已收与在途：${delivered[0]?.text}`).toBeTruthy();
		expect(delivered[0]?.text.includes("Handle/verify what has arrived first") && delivered[0]?.text.includes("still in flight"), `部分收齐到期时应提示先处理已收到的部分并附仍在途进度：${delivered[0]?.text}`).toBeTruthy();
		gates.get("w2").resolve();
		await runtime.settlePending(2000);
		expect(delivered.length === 2 && delivered[1]?.text.includes("w2 晚到完工"), "屏障解除后晚到回执照常投递").toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("汇聚等待：manager 通过 wait_barrier 汇聚下属回执，暂离时缓冲转入部门交接簿", async () => {
	const { readHandover } = __load1;
	const dir = mkdtempSync(join(tmpdir(), "steward-barrier-mgr-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w2", codename: "阿二", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const toManager: MemberMessage[] = [];
		const gates = new Map();
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.pool.runTask = async (member, _text, _timeoutMs, _signal, _maxDurationMs, _streaming): Promise<TaskOutcome> => {
			await gates.get(member).promise;
			return { status: "done", text: `${member} 提交` };
		};
		runtime.pool.insert = async (name, text) => {
			toManager.push({ name, text });
			return "";
		};
		runtime.pool.abort = async () => {};
		runtime.start();

		// The manager dispatches two jobs and then arms mode=all through the rack wait_barrier event.
		gates.set("w1", deferred());
		gates.set("w2", deferred());
		const r1 = await runtime.talk("w1", "实现 A", false, "m1");
		const r2 = await runtime.talk("w2", "实现 B", false, "m1");
		const emit = mustIndex(runtime.pool.eventHandlers, 0, "事件处理器");
		emit("m1", { kind: "wait_barrier", generation: 1, mode: "all", tasks: [r1.taskId, r2.taskId] });

		gates.get("w1").resolve();
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(toManager.length, `主管屏障应缓冲首个下属回执：${JSON.stringify(toManager)}`).toBe(0);

		gates.get("w2").resolve();
		await runtime.settlePending(2000);
		expect(toManager.length === 1 && toManager[0]?.name === "m1", `主管应只被合并唤醒一次：${JSON.stringify(toManager)}`).toBeTruthy();
		expect(toManager[0]?.text.includes(r1.taskId) && toManager[0]?.text.includes(r2.taskId), `主管批量回执应含两项任务：${toManager[0]?.text}`).toBeTruthy();

		// Scenario 2: the manager is paused while one receipt is buffered inside the barrier; the buffered receipt moves to the department handover ledger instead of being lost.
		toManager.length = 0;
		gates.set("w1", deferred());
		gates.set("w2", deferred());
		const r3 = await runtime.talk("w1", "实现 C", false, "m1");
		const r4 = await runtime.talk("w2", "实现 D", false, "m1");
		emit("m1", { kind: "wait_barrier", generation: 1, mode: "all", tasks: [r3.taskId, r4.taskId] });
		gates.get("w1").resolve();
		await new Promise((resolve) => setTimeout(resolve, 40));
		expect(toManager.length, "暂离前 r3 在缓冲中").toBe(0);

		const fired = await runtime.fire(["m1"]);
		expect(fired.ok, `暂离主管失败：${fired.message}`).toBeTruthy();
		const pendingHandover = readHandover(paths, "core");
		expect(pendingHandover.some((item) => item.taskId === r3.taskId), `主管暂离时缓冲回执应落盘到交接簿：${JSON.stringify(pendingHandover)}`).toBeTruthy();
		gates.get("w2").resolve();
		await runtime.settlePending(2000);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("流水线等待与阶段进展：wait 默认 mode=any 不隐式汇聚，report(kind=progress) 走非打断通道", async () => {
	const { resolveWaitMode } = __load2;
	const { createReportTool } = __load3;
	expect(resolveWaitMode({ tasks: ["t-1", "t-2"] }), "仅传 tasks 未传 mode 时应保持默认 any").toBe("any");
	expect(resolveWaitMode({ tasks: ["t-1"], mode: "all" }), "显式传 mode=all 才启用汇聚").toBe("all");

	const emitted: RackEvent[] = [];
	const reportTool = createReportTool(1, "worker", (event) => {
		emitted.push(event);
		return true;
	});
	const pRes = await reportTool.execute("r1", { text: "已定位根因，进入修改", kind: "progress" }, undefined, undefined, TOOL_CTX);
	expect(pRes.details?.status === "submitted" && pRes.details.reportKind === "progress" && eventOfKind(emitted[0], "report", "progress 事件").reportKind === "progress", "progress 应透传 reportKind=progress").toBeTruthy();
	const missingKind = await reportTool.execute("r2-missing", { text: "漏传 kind 的交卷" }, undefined, undefined, TOOL_CTX);
	expect(missingKind.isError === true && emitted.length === 1, `漏传 kind 必须拒绝而非默认 blocker：${JSON.stringify(missingKind)}`).toBeTruthy();
	const bRes = await reportTool.execute("r2", { text: "缺少凭证阻塞", kind: "blocker" }, undefined, undefined, TOOL_CTX);
	expect(bRes.details?.status === "submitted" && bRes.details.reportKind === "blocker" && eventOfKind(emitted[1], "report", "blocker 事件").reportKind === "blocker", "显式传 blocker 应透传 reportKind=blocker").toBeTruthy();

	const dir = mkdtempSync(join(tmpdir(), "steward-progress-report-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w2", codename: "阿二", role: "worker" },
		]);
		saveTeam(paths, team);

		const toBoss: BossDeliveryRecord[] = [];
		const toManager: MemberMessage[] = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text, delivery) => {
				toBoss.push({ text, delivery });
			},
		});
		runtime.pool.insert = async (name, text) => {
			toManager.push({ name, text });
			return "";
		};
		runtime.start();

		const emit = mustIndex(runtime.pool.eventHandlers, 0, "事件处理器");
		// A member directly under boss sends progress -> queue (non-interrupting, woken as soon as idle); a blocker -> steer.
		emit("w2", { kind: "report", generation: 1, text: "已改完核心逻辑，开始跑单测", escalate: false, reportKind: "progress" });
		emit("w2", { kind: "report", generation: 1, text: "需要确认接口兼容策略", escalate: false, reportKind: "blocker" });
		expect(toBoss.length, `应投递两条给 boss，实际 ${toBoss.length}`).toBe(2);
		expect(toBoss[0]?.delivery === "queue" && toBoss[0]?.text.includes("[progress from 阿二]") && toBoss[0]?.text.includes("still running"), `阶段进展应走 queue 并带 progress 头：${JSON.stringify(toBoss[0])}`).toBeTruthy();
		expect(toBoss[1]?.delivery === "steer" && toBoss[1]?.text.includes("[reply from 阿二]"), `阻塞汇报应走 steer：${JSON.stringify(toBoss[1])}`).toBeTruthy();

		// A department member's progress -> delivered straight to the manager and does not break the aggregation barrier the manager already armed.
		emit("w1", { kind: "report", generation: 1, text: "调研完成，准备改 auth.ts", escalate: false, reportKind: "progress" });
		expect(toManager.length === 1 && toManager[0]?.name === "m1" && toManager[0]?.text.includes("[progress from 阿一]") && toManager[0]?.text.includes("still running"), `部门成员阶段进展应送达主管：${JSON.stringify(toManager)}`).toBeTruthy();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("等待到期快照：formatActiveProgress 与主管 wait_timeout 附带在途任务实时进度", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-wait-progress-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w2", codename: "阿二", role: "worker" },
		]);
		saveTeam(paths, team);

		const toManager: MemberMessage[] = [];
		const gates = new Map();
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.pool.runTask = async (member, _text, _timeoutMs, _signal, _maxDurationMs, _streaming): Promise<TaskOutcome> => {
			await gates.get(member).promise;
			return { status: "done", text: `${member} 完工` };
		};
		runtime.pool.insert = async (name, text) => {
			toManager.push({ name, text });
			return "";
		};
		runtime.start();

		gates.set("w1", deferred());
		gates.set("w2", deferred());
		const r1 = await runtime.talk("w1", "修 core 模块", false, "m1");
		const r2 = await runtime.talk("w2", "修 cli 入口");

		// Simulate the rack reporting a member's current tool and preview.
		const emit = mustIndex(runtime.pool.eventHandlers, 0, "事件处理器");
		emit("w1", { kind: "tool_start", tool: "edit", generation: 1 });
		emit("w1", { kind: "text_delta", text: "正在更新 runtime.ts 并准备跑单测", generation: 1 });
		emit("w2", { kind: "tool_start", tool: "bash", generation: 1 });

		const bossSnapshot = runtime.formatActiveProgress("boss");
		expect(bossSnapshot.includes(r2.taskId) && bossSnapshot.includes("阿二(w2)") && bossSnapshot.includes("tool bash") && !bossSnapshot.includes(r1.taskId), `boss 快照应只列直属在途任务与工具：${bossSnapshot}`).toBeTruthy();

		// Member previews are clipped within the budget too and never cut half an emoji (a bare slice leaves a lone surrogate): R-23.
		emit("w2", { kind: "text_delta", text: `${"y".repeat(59)}👩‍💻尾巴`, generation: 1 });
		const longPreview = runtime.formatActiveProgress("boss").split("\n").find((line) => line.includes("最近：")) ?? "";
		const previewText = longPreview.split("最近：")[1] ?? "";
		expect(isWellFormed(previewText), `成员预览不得切出孤立代理对：${JSON.stringify(previewText)}`).toBeTruthy();
		expect(previewText.length, `成员预览预算不变：${previewText.length}`).toBeLessThanOrEqual(60);

		// An empty suffix must not waste a cell of budget: clipText reserves room for the suffix's real length (R-23 follow-up fix).
		const { clipText } = __load4;
		expect(clipText("x".repeat(50), 10, "").length, `suffix 为空仍须按预算计长：${clipText("x".repeat(50), 10, "").length}`).toBe(10);
		expect(clipText("x".repeat(50), 10).length, `省略号仍占 1 格：${clipText("x".repeat(50), 10).length}`).toBe(10);

		// A plain manager wait (no mode=all barrier) must also receive the subordinates' live progress snapshot before it expires.
		emit("m1", { kind: "wait_timeout", generation: 1 });
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(toManager.length === 1 && toManager[0]?.name === "m1", `主管到期应收到唤醒：${JSON.stringify(toManager)}`).toBeTruthy();
		expect(toManager[0]?.text.includes("current in-flight progress")
				&& toManager[0]?.text.includes(r1.taskId)
				&& toManager[0]?.text.includes("阿一(w1)")
				&& toManager[0]?.text.includes("tool edit")
				&& toManager[0]?.text.includes("正在更新 runtime.ts")
				&& !toManager[0]?.text.includes(r2.taskId), `主管到期唤醒应附带本部门在途任务进度且不混入其他任务：${toManager[0]?.text}`).toBeTruthy();

		gates.get("w1").resolve();
		gates.get("w2").resolve();
		await runtime.settlePending(2000);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("wait 门禁：无发出的在途任务或待回复事项时禁止 boss、manager 与普通成员空等", async () => {
	const { checkMemberWait } = __load5;
	const dir = mkdtempSync(join(tmpdir(), "steward-wait-guard-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "老周", role: "manager", department: "fix" },
			{ name: "w1", codename: "阿一", role: "worker", department: "fix" },
		]);
		saveTeam(paths, team);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		const gate = deferred();
		runtime.pool.runTask = async () => {
			await gate.promise;
			return { status: "done", text: "完工" };
		};

		// 1) Boss: no in-flight task and no running member -> wait is refused.
		const emptyBoss = runtime.checkBossWait({ mode: "any" }, false);
		expect(!emptyBoss.allowed && emptyBoss.reason.includes("nothing to wait for"), `无在途事项时应拒绝 boss wait：${JSON.stringify(emptyBoss)}`).toBeTruthy();
		// A talk sent this round -> allowed.
		expect(runtime.checkBossWait({ mode: "any" }, true).allowed, "boss 本轮发过 talk 应允许 wait").toBe(true);

		// 2) Boss: an in-flight task -> allowed; explicitly naming a task that does not exist -> refused.
		const task = await runtime.createTask("w1", "修复问题");
		expect(runtime.checkBossWait({ mode: "any" }, false).allowed, "有在途任务时应允许 boss wait").toBe(true);
		const wrongTarget = runtime.checkBossWait({ mode: "any", tasks: ["t-nonexistent"] }, false);
		expect(!wrongTarget.allowed, `指定不在途任务时应拒绝 boss wait：${JSON.stringify(wrongTarget)}`).toBeTruthy();

		// 3) A task finishes into pending_review and its member returns to idle -> wait is refused, pointing at the task awaiting review.
		gate.resolve();
		await runtime.settlePending(2000);
		const onlyReview = runtime.checkBossWait({ mode: "any" }, false);
		expect(!onlyReview.allowed && onlyReview.reason.includes(task.taskId), `仅剩待验收工单时应拒绝 wait 并点名 taskId：${JSON.stringify(onlyReview)}`).toBeTruthy();
		runtime.stop();

		// 4) Member side (worker/reviewer/planner): no talk/blocker sent (or cleared by a fresh report(done)) -> refused; after talk/blocker -> allowed.
		const workerIdle = checkMemberWait({ role: "worker", awaitingReply: false, delegatedTasks: [] });
		expect(!workerIdle.allowed && workerIdle.reason.includes("report(done)"), `worker 无待回复消息应拒绝 wait：${JSON.stringify(workerIdle)}`).toBeTruthy();
		expect(checkMemberWait({ role: "worker", awaitingReply: true, delegatedTasks: [] }).allowed, "worker 发过 talk/blocker 应允许 wait").toBe(true);

		// 5) Manager: no in-flight subordinate task and nothing awaiting a reply -> refused (naming the taskId when something awaits review); with an active/queued subordinate task -> allowed.
		const mgrReview = checkMemberWait({
			role: "manager",
			awaitingReply: false,
			delegatedTasks: [{ taskId: "t-sub-1", state: "pending_review" }],
		});
		expect(!mgrReview.allowed && mgrReview.reason.includes("t-sub-1"), `manager 仅有待验收下属任务应拒绝 wait：${JSON.stringify(mgrReview)}`).toBeTruthy();
		expect(checkMemberWait({
				role: "manager",
				awaitingReply: false,
				delegatedTasks: [{ taskId: "t-sub-2", state: "active" }],
			}).allowed, "manager 有在途下属任务时应允许 wait").toBe(true);
		const mgrWrongTask = checkMemberWait({
			role: "manager",
			awaitingReply: false,
			requestedTasks: ["t-sub-1"],
			delegatedTasks: [
				{ taskId: "t-sub-1", state: "pending_review" },
				{ taskId: "t-sub-2", state: "active" },
			],
		});
		expect(!mgrWrongTask.allowed, "manager 显式指定的下属任务已不在途时应拒绝 wait").toBeTruthy();
		expect(checkMemberWait({
				role: "manager",
				awaitingReply: false,
				requestedTasks: ["t-sub-2"],
				delegatedTasks: [{ taskId: "t-sub-2", state: "queued" }],
			}).allowed, "manager 显式指定的下属任务在途时应允许 wait").toBe(true);

		// 6) Non-manager (worker/reviewer/planner): the tasks argument is always ignored, so the "is a subordinate task in flight" filter cannot refuse wrongly.
		for (const role of ["worker", "reviewer", "planner"]) {
			const withReply = checkMemberWait({
				role,
				awaitingReply: true,
				requestedTasks: ["t-sub-1"],
				delegatedTasks: [],
			});
			expect(withReply.allowed, `${role} 发过 talk/blocker 时带 tasks 也应允许 wait：${JSON.stringify(withReply)}`).toBe(true);
			const idleWithTasks = checkMemberWait({
				role,
				awaitingReply: false,
				requestedTasks: ["t-sub-1"],
				delegatedTasks: [{ taskId: "t-sub-2", state: "active" }],
			});
			expect(!idleWithTasks.allowed, `${role} 无待回复消息时带 tasks 仍应拒绝 wait：${JSON.stringify(idleWithTasks)}`).toBeTruthy();
			const idleReason = "reason" in idleWithTasks ? idleWithTasks.reason : "";
			expect(!idleReason.includes("下属任务") && !idleReason.includes("验收结单"), `${role} 的 wait 拒绝文案不应出现 manager 专属措辞：${idleReason}`).toBeTruthy();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("mode=all 汇聚目标：非 manager 传入的 tasks 被忽略，不会借用他人 taskId 被唤醒；manager 仍按 tasks 过滤", async () => {
	const { waitBarrierTasks } = __load5;
	// 1) The rack trims the wait_barrier payload by role before dispatch: non-managers never carry tasks, managers pass it through untouched.
	expect(waitBarrierTasks("worker", ["t-other"]), "worker 传入 tasks 应被丢弃").toBe(undefined);
	expect(waitBarrierTasks("reviewer", ["t-other"]), "reviewer 传入 tasks 应被丢弃").toBe(undefined);
	expect(waitBarrierTasks("planner", ["t-other"]), "planner 传入 tasks 应被丢弃").toBe(undefined);
	expect(waitBarrierTasks(undefined, ["t-other"]), "角色缺失时传入 tasks 应被丢弃").toBe(undefined);
	expect(JSON.stringify(waitBarrierTasks("manager", ["t-1", "t-2"])), "manager 传入 tasks 应原样透传").toBe(JSON.stringify(["t-1", "t-2"]));
	expect(waitBarrierTasks("manager", []), "manager 未带 tasks 时不下发该字段").toBe(undefined);

	const dir = mkdtempSync(join(tmpdir(), "steward-barrier-tasks-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w2", codename: "阿二", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);
		const gates = new Map();
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.pool.runTask = async (member, _text, _timeoutMs, _signal, _maxDurationMs, _streaming): Promise<TaskOutcome> => {
			await gates.get(member)?.promise;
			return { status: "done", text: `${member} 提交` };
		};
		runtime.pool.insert = async () => "";
		runtime.pool.abort = async () => {};
		runtime.start();
		gates.set("w1", deferred());
		gates.set("w2", deferred());
		const r1 = await runtime.talk("w1", "实现 A", false, "m1");
		const r2 = await runtime.talk("w2", "实现 B", false, "m1");

		// 2) A non-manager mode=all call with tasks: after trimming it matches the no-tasks form and never registers someone else's tasks as aggregation targets.
		const workerArmed = runtime.armWaitBarrier("w1", { tasks: waitBarrierTasks("worker", [r1.taskId, r2.taskId]), mode: "all" });
		expect(!workerArmed.armed && !internals(runtime).waitBarriers.get("w1"), `worker 不应把他人任务登记为汇聚目标：${JSON.stringify(workerArmed)}`).toBeTruthy();

		// 3) The manager still filters by tasks: only the explicitly watched one is registered.
		const mgrArmed = runtime.armWaitBarrier("m1", { tasks: waitBarrierTasks("manager", [r2.taskId]), mode: "all" });
		expect(mgrArmed.armed && mgrArmed.tracking.length === 1 && mgrArmed.tracking[0] === r2.taskId, `manager 应只按 tasks 登记汇聚目标：${JSON.stringify(mgrArmed)}`).toBeTruthy();
		for (const gate of gates.values()) gate.resolve();
		await runtime.settlePending(2000);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("armed.skipped 回执只发 manager：非 manager 的 mode=all 空汇聚静默保持等待，manager 文案逐字不变", async () => {
	const { waitSkippedNotice } = __load5;
	// 1) Role matrix: only the manager gets a skipped receipt; worker/reviewer/planner keep waiting silently.
	expect(waitSkippedNotice("manager"), "manager 的 skipped 回执应保留").toBe(true);
	for (const role of ["worker", "reviewer", "planner", undefined]) {
		expect(waitSkippedNotice(role), `非 manager（${role ?? "角色缺失"}）不应收到 skipped 回执`).toBe(false);
	}
	// Boss's skipped path leaves through the extension's own exit (steward.ts returns { skipped: true } directly) and never the member-event branch.
	expect(waitSkippedNotice("boss"), "boss 不在成员事件分支内，不应由这里回插 followUp").toBe(false);

	const dir = mkdtempSync(join(tmpdir(), "steward-skipped-notice-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);
		const inserted: MemberMessage[] = [];
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.pool.runTask = async (member) => ({ status: "done", text: `${member} 提交` });
		runtime.pool.insert = async (name, text) => {
			inserted.push({ name, text });
			return "";
		};
		runtime.pool.abort = async () => {};
		runtime.start();
		const emit = mustIndex(runtime.pool.eventHandlers, 0, "事件处理器");

		// 2) Non-manager + mode=all + empty aggregation set: armed.skipped without inserting a followUp, so this copy does not interrupt the wait.
		emit("w1", { kind: "wait_barrier", generation: 1, mode: "all" });
		await runtime.settlePending(200);
		expect(inserted.length, `worker 空汇聚不应被 skipped 回执打断：${JSON.stringify(inserted)}`).toBe(0);
		expect(!internals(runtime).waitBarriers.get("w1"), "worker 空汇聚不应登记屏障").toBeTruthy();

		// 3) Manager in the same scenario: it still inserts the verbatim receipt and the copy stays word-for-word identical.
		emit("m1", { kind: "wait_barrier", generation: 1, mode: "all" });
		await runtime.settlePending(200);
		expect(inserted.length === 1 && inserted[0]?.name === "m1", `manager 应收到一条 skipped 回执：${JSON.stringify(inserted)}`).toBeTruthy();
		expect(inserted[0]?.text, `manager 的 skipped 文案必须逐字不变：${inserted[0]?.text}`).toBe("[from steward]\nThe tasks you were waiting for have all ended or none are in flight; check the receipt and keep going.");
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("mode=all 显式 tasks 按归属过滤：混入他人在途单不再阻塞归零，全他人在途单 skipped 且文案不变", async () => {
	const { waitBarrierOwnedBy } = __load5;
	// 1) Rule: a manager only counts in-flight tasks it dispatched itself; boss is the exception (a missing dispatcher or boss itself both count as its own).
	expect(waitBarrierOwnedBy("m1", { assigner: "m1" }), "manager 应认自己派出的任务").toBe(true);
	expect(waitBarrierOwnedBy("m1", { assigner: "m2" }), "manager 不应认其他 manager 派出的任务").toBe(false);
	expect(waitBarrierOwnedBy("m1", undefined), "账本里没有的任务不算自己的").toBe(false);
	expect(waitBarrierOwnedBy("boss", { assigner: "boss" }), "boss 应认自己派出的任务").toBe(true);
	expect(waitBarrierOwnedBy("boss", {}), "boss 的历史账本无 assigner 也应算自己的").toBe(true);
	expect(waitBarrierOwnedBy("boss", { assigner: "m1" }), "boss 不应认主管派出的任务").toBe(false);

	const dir = mkdtempSync(join(tmpdir(), "steward-barrier-ownership-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "m2", codename: "阿二管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w3", codename: "阿三", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);
		const inserted: MemberMessage[] = [];
		const gates = new Map();
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		runtime.pool.runTask = async (member, _text, _timeoutMs, _signal, _maxDurationMs, _streaming): Promise<TaskOutcome> => {
			await gates.get(member)?.promise;
			return { status: "done", text: `${member} 提交` };
		};
		runtime.pool.insert = async (name, text) => {
			inserted.push({ name, text });
			return "";
		};
		runtime.pool.abort = async () => {};
		runtime.start();
		gates.set("w1", deferred());
		gates.set("w3", deferred());
		const r1 = await runtime.talk("w1", "实现 A", false, "m1");
		const r3 = await runtime.talk("w3", "实现 B", false, "m2");
		const emit = mustIndex(runtime.pool.eventHandlers, 0, "事件处理器");
		// w3 hangs on its own gate forever and settlePending's fallback timer is unref'd, so it cannot keep the event loop alive;
		// this polls until the conditions are met instead of waiting forever or guessing the timing.
		const waitFor = async (predicate: () => boolean, timeout = 2000) => {
			const deadline = Date.now() + timeout;
			while (Date.now() < deadline) {
				if (predicate()) return true;
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			return predicate();
		};

		// 2) Mixed list: tasks in flight elsewhere are filtered out and only its own r1 is registered.
		const mixed = runtime.armWaitBarrier("m1", { tasks: [r1.taskId, r3.taskId], mode: "all" });
		expect(mixed.armed && JSON.stringify(mixed.tracking) === JSON.stringify([r1.taskId]), `混合列表应只登记己方任务：${JSON.stringify(mixed)}`).toBeTruthy();

		// 3) Once its own task settles the count drops to zero and wakes immediately, never dragged to the one-hour fallback by r3.
		gates.get("w1").resolve();
		expect((await waitFor(() => inserted.length >= 1)) && inserted[0]?.name === "m1" && inserted[0]?.text.includes(r1.taskId), `己方单结清应立刻唤醒主管：${JSON.stringify(inserted)}`).toBeTruthy();
		expect(!inserted[0]?.text.includes(r3.taskId), `唤醒回执不应混入他人任务：${inserted[0]?.text}`).toBeTruthy();

		// 4) Only tasks in flight elsewhere: skipped, and the manager receipt copy matches the R-28 agreement word for word.
		const others = runtime.armWaitBarrier("m1", { tasks: [r3.taskId], mode: "all" });
		expect(!others.armed && others.skipped === true && others.tracking.length === 0, `全他人在途单应 skipped：${JSON.stringify(others)}`).toBeTruthy();
		inserted.length = 0;
		emit("m1", { kind: "wait_barrier", generation: 1, mode: "all", tasks: [r3.taskId] });
		await waitFor(() => inserted.length >= 1);
		expect(inserted.length === 1 &&
				inserted[0]?.text === "[from steward]\nThe tasks you were waiting for have all ended or none are in flight; check the receipt and keep going.", `manager 的 skipped 文案必须逐字不变：${JSON.stringify(inserted)}`).toBeTruthy();

		// 5) Non-managers still wait silently (this change must not regress the R-28 semantics).
		emit("w3", { kind: "wait_barrier", generation: 1, mode: "all" });
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(inserted.length, `非 manager 不应被 skipped 回执打断：${JSON.stringify(inserted)}`).toBe(1);

		gates.get("w3").resolve();
		await waitFor(() => inserted.length >= 2);
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("checkBossWait 显式 tasks 与 armWaitBarrier 同口径：跨部门混跑时他人在途单不再被放行、也不出错文案回执", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-boss-wait-ownership-"));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireStaff(team, paths, [
			{ name: "m2", codename: "阿二管", role: "manager", department: "ops" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
			{ name: "w3", codename: "阿三", role: "worker", department: "ops" },
		]);
		saveTeam(paths, team);
		const bossInbox: string[] = [];
		const gates = new Map();
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text) => {
				bossInbox.push(text);
			},
		});
		runtime.pool.runTask = async (member, _text, _timeoutMs, _signal, _maxDurationMs, _streaming): Promise<TaskOutcome> => {
			await gates.get(member)?.promise;
			return { status: "done", text: `${member} 提交` };
		};
		runtime.pool.insert = async () => "";
		runtime.pool.abort = async () => {};
		runtime.start();
		gates.set("w1", deferred());
		gates.set("w3", deferred());
		const own = await runtime.talk("w1", "boss 直派 A", false);
		const foreign = await runtime.talk("w3", "跨部门 B", false, "m2");
		const waitFor = async (predicate: () => boolean, timeout = 2000) => {
			const deadline = Date.now() + timeout;
			while (Date.now() < deadline) {
				if (predicate()) return true;
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			return predicate();
		};

		// 1) Mixed list (direct dispatch of its own plus another department's manager in flight): the gate allows it and the barrier aggregates only its own.
		expect(runtime.checkBossWait({ mode: "all", tasks: [own.taskId, foreign.taskId] }).allowed, "混入他人在途单的列表应放行 boss wait").toBe(true);
		const mixed = runtime.armWaitBarrier("boss", { mode: "all", tasks: [own.taskId, foreign.taskId] });
		expect(mixed.armed && JSON.stringify(mixed.tracking) === JSON.stringify([own.taskId]), `boss 屏障应只登记己方任务：${JSON.stringify(mixed)}`).toBeTruthy();

		// 2) It wakes as soon as its own task settles, the receipt aggregates only its own side, and no copy contradicts the facts (no "all finished").
		gates.get("w1").resolve();
		expect(await waitFor(() => bossInbox.length >= 1), "己方单结清应立刻唤醒 boss").toBeTruthy();
		expect(bossInbox[0]?.includes(own.taskId) && !bossInbox[0]?.includes(foreign.taskId), `唤醒回执只应汇聚己方任务：${bossInbox[0]}`).toBeTruthy();
		expect(!bossInbox[0]?.includes("均已结束"), `回执不应声称目标已结束：${bossInbox[0]}`).toBeTruthy();

		// 3) Only tasks in flight elsewhere: the gate refuses and the reason states truthfully that these were not dispatched by the caller.
		const foreignOnly = runtime.checkBossWait({ mode: "all", tasks: [foreign.taskId] });
		expect(foreignOnly.allowed, "全他人在途单不应被放行").toBe(false);
		const foreignReason = "reason" in foreignOnly ? foreignOnly.reason : "";
		expect(foreignReason.includes("not dispatched by you") && !foreignReason.includes("均已结束"), `理由应如实覆盖「非己方派出」：${foreignReason}`).toBeTruthy();

		// 4) All of its own already finished: still refused, reusing the existing "finished / not in flight" copy.
		expect(await waitFor(() => runtime.checkBossWait({ mode: "any", tasks: [own.taskId] }).allowed === false), "己方单结清后不应再放行").toBeTruthy();
		const ended = runtime.checkBossWait({ mode: "any", tasks: [own.taskId] });
		const endedReason = "reason" in ended ? ended.reason : "";
		expect(endedReason, `己方已结束的文案应逐字不变：${endedReason}`).toBe("The given tasks have all ended or are not in flight; no need to wait. Accept/settle them, keep going, or end this turn.");

		gates.get("w3").resolve();
		runtime.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
