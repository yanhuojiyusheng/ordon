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

it("report(kind=done) 自动绑定单活跃 taskId：单 active 自动补齐进 pending_review，0 条或多条并行未结单明确拒绝", async () => {
	const { createMemberTools } = __load0;
	const emitted: ReportEvent[] = [];
	let openTasks: Array<{ taskId: string; state: string }> = [];
	const [reportTool] = createMemberTools(
		["report"],
		1,
		"worker",
		"修复部",
		(ev: RackEvent) => {
			emitted.push(ev as ReportEvent);
			return true;
		},
		() => {},
		undefined,
		() => openTasks,
	);

	// 1) With zero open tasks, submitting done while omitting taskId must be rejected and must not emit an ownerless done event; progress/blocker may still be sent without taskId
	const zeroDone = await callTool(reportTool, "r-zero", { kind: "done", text: "没有工单却交卷" });
	expect(zeroDone.isError === true && emitted.length === 0, `0 条未结单任务省略 taskId 的 done 应拒绝：${JSON.stringify(zeroDone)}`).toBeTruthy();
	const zeroProgress = await callTool(reportTool, "r-prog", { kind: "progress", text: "普通询问的进展说明" });
	expect(!zeroProgress.isError && emitted.length === 1 && emitted[0]!.taskId === undefined, "progress 无 taskId 不受影响").toBeTruthy();

	// 2) With exactly one active task (even if one more is queued), omitting taskId auto-fills that active taskId
	openTasks = [
		{ taskId: "t-sole-active", state: "active" },
		{ taskId: "t-queued-next", state: "queued" },
	];
	const autoBound = await callTool(reportTool, "r-auto", { kind: "done", text: "结论：已完成修复并通过验证" });
	expect(!autoBound.isError &&
			autoBound.details?.taskId === "t-sole-active" &&
			emitted.at(-1)?.taskId === "t-sole-active", `单 active 工单省略 taskId 时必须自动绑定 t-sole-active：${JSON.stringify({ autoBound, last: emitted.at(-1) })}`).toBeTruthy();

	// 3) With >=2 parallel active tasks, omitting taskId must be rejected and the candidate ids listed
	openTasks = [
		{ taskId: "t-par-1", state: "active" },
		{ taskId: "t-par-2", state: "active" },
	];
	const prevCount = emitted.length;
	const multiDone = await callTool(reportTool, "r-multi", { kind: "done", text: "并行交卷漏传 taskId" });
	const multiText = multiDone.content?.[0]?.text ?? "";
	expect(multiDone.isError === true &&
			emitted.length === prevCount &&
			multiText.includes("t-par-1") &&
			multiText.includes("t-par-2"), `多条并行 active 工单省略 taskId 应拒绝并列出候选：${JSON.stringify(multiDone)}`).toBeTruthy();
});

it("rework_task 扩容至 2400 字（去掉 Schema maxLength 走友好中文报错）并持久化 [最新返工要求] 至状态块与 get_task，且 talk 对 pending_review 下属附加 rework_task 提醒", async () => {
	const { REWORK_MAX_CHARS, TALK_MAX_CHARS, validateReworkText } = __load1;
	const { createReworkTaskTool } = __load2;
	const { createMemberReworkTaskTool } = __load3;
	const { readMemberTasksFromDisk } = __load4;

	expect(REWORK_MAX_CHARS === 2400 && TALK_MAX_CHARS === 400, `REWORK_MAX_CHARS 应为 2400、TALK_MAX_CHARS 保持 400：${REWORK_MAX_CHARS}/${TALK_MAX_CHARS}`).toBeTruthy();
	const midText = `请修复空数组与并发锁边界：${"详".repeat(1650)}`;
	expect(validateReworkText(midText).ok, "1650+ 字返工要求必须放行").toBe(true);
	expect(validateReworkText("超".repeat(2401)).ok, "超过 2400 字返工要求必须拦截").toBe(false);

	const dir = initGitRepo("steward-rework-persist-");
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-rework-persist", deliverToBoss: () => {} }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		rt.pool.runTask = async () => ({ status: "done", text: "首轮交卷完成" });
		try {
			const t1 = await rt.createTask("w1", "实现缓存层修复", undefined, undefined, { isolate: true });
			await rt.settlePending(3000);
			expect(rt.assignedTasksOf("w1")[0]?.state, "前置：工单已进 pending_review").toBe("pending_review");

			// 1) A supervisor talks to a subordinate holding only a pending_review task (with or without taskId): the factual question is not blocked, but a prominent warning says code changes require rework_task
			const talkNoId = await rt.sendTalk("boss", "w1", "确认一下你是否覆盖了空指针分支？");
			expect(talkNoId.ok && talkNoId.message.includes("rework_task") && talkNoId.message.includes(t1.taskId), `上级向 pending_review 下属发 talk 必须附带 rework_task 提醒：${talkNoId.message}`).toBeTruthy();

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

			const overRework = await callTool(mgrRework, "m-rw-over", { taskId: t1.taskId, text: "超".repeat(2405) });
			expect(overRework.isError).toBe(true);
			expect(textOf(overRework)).toContain("2405/2400 chars");
			const overTalk = await callTool(memberTalk, "m-talk-over", { target: "boss", text: "长".repeat(412) });
			expect(overTalk.isError).toBe(true);
			expect(textOf(overTalk)).toContain("412/400 chars");

			// 3) Both Boss and Member tools accept 1650+ and <=2400 character rework instructions and persist lastReworkText into the ledger;
			//    [TASKS] Current is inlined truncated to 1200 characters with a get_task pointer, and get_task on both sides shows the full text.
			const mgrOk = await callTool(mgrRework, "m-rw", { taskId: t1.taskId, text: midText });
			expect(!mgrOk.isError && emitted.length === 1, `部长 rework_task 应放行 1650+ 字指令：${JSON.stringify(mgrOk)}`).toBeTruthy();

			const rwRes = await callTool(bossRework, "b-rw", { taskId: t1.taskId, text: midText });
			expect(!rwRes.isError && rwRes.details?.status === "reworked", `Boss rework_task 应成功接受 1650+ 字指令：${JSON.stringify(rwRes)}`).toBeTruthy();

			const stored = rt.assignedTasksOf("w1").find((r) => r.taskId === t1.taskId);
			expect(stored?.lastReworkText, `tasks.json 必须持久化 lastReworkText：${JSON.stringify(stored)}`).toBe(midText);

			const memberCtx = rt.memberContextOf("w1")!;
			expect(
				memberCtx?.state.includes("[LATEST REWORK]") &&
					memberCtx.state.includes("请修复空数组与并发锁边界") &&
					memberCtx.state.includes(`… [truncated; full rework request: get_task({ taskId: "${t1.taskId}" })]`),
				`成员状态块 [TASKS] Current 应持久化注入 [最新返工要求]，超 1200 字时附 get_task 指路：${memberCtx?.state}`,
			).toBeTruthy();
			const bossTaskView = rt.getTaskText({ taskId: t1.taskId });
			const memberDiskView = readMemberTasksFromDisk(rt.paths.root, "w1", "worker", t1.taskId);
			expect(bossTaskView.includes(midText) && memberDiskView.includes(midText), "双侧 get_task 详情均应展示完整 1650+ 字 [最新返工要求]").toBeTruthy();

			await rt.settlePending(3000);
			await rt.stopAndWait();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("update_task 推送无确认/insert 永不完成：及时回已保存与尽力而为，唤醒指向账本，恢复后下一轮可读", async () => {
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
		const task = await rt.createTask("阿岩", "初始契约", "m_fix");
		expect(typeof task.taskId, `应建立成员工单：${JSON.stringify(task)}`).toBe("string");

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
		const memberRes = await callTool(memberTool, "u-hang", { taskId: task.taskId, goal: "推送未确认后的目标" });
		const elapsed = Date.now() - started;
		expect(elapsed, `推送无确认+insert 永不完成时也必须及时返回，实际 ${elapsed}ms`).toBeLessThan(2000);
		const memberText = memberRes.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
		expect(!memberRes.isError && memberRes.details?.status === "completed"
				&& memberText.includes("saved to the task ledger")
				&& memberText.includes("best effort")
				&& memberText.includes(`get_task({ taskId: "${task.taskId}" })`)
				&& memberText.includes("no need to call update_task again"), `成员入口应返回已保存但同步未确认：${JSON.stringify(memberRes)}`).toBeTruthy();
		expect(emitted.length, `走同步 RPC 时不得回退单向事件：${JSON.stringify(emitted)}`).toBe(0);
		expect(rt.getTaskText({ taskId: task.taskId }).includes("推送未确认后的目标"), "账本正文必须已更新").toBeTruthy();

		// 2) The boss entry point is likewise not dragged by a suspended insert.
		const bossTool = createUpdateTaskTool(() => rt as unknown as StewardRuntime);
		const bossStarted = Date.now();
		const bossRes = await callTool(bossTool, "u-boss-hang", { taskId: task.taskId, goal: "boss 入口未确认后的目标" });
		expect(Date.now() - bossStarted, "boss 入口也不得等待永不完成的 insert").toBeLessThan(2000);
		const bossText = bossRes.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
		expect(!bossRes.isError && bossRes.details?.status === "updated" && bossRes.details?.state === "active" && bossText.includes("best effort") && bossText.includes("no need to call update_task again"), `boss 入口应返回尽力而为回执并透出真实 state：${bossText}`).toBeTruthy();
		expect(rt.getTaskText({ taskId: task.taskId }).includes("boss 入口未确认后的目标"), "账本正文必须已更新").toBeTruthy();

		// 3) Recovery: once it is no longer suspended, the next sync rebuilds the ledger's latest contract.
		rt.syncMemberContext = originalSync;
		rt.pool.insert = async () => "";
		await rt.syncMemberContext("w1", true);
		expect(rt.memberContextOf("w1")!.state.includes("boss 入口未确认后的目标"), "恢复后下一轮拉取应读到最新契约").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("pending_review 成员 update_task：返工拒绝/永不返回/正常及时均以已保存契约返回 updated，未确认不得硬判或诱导重试", async () => {
	const { createMemberUpdateTaskTool } = __load6;
	const dir = mkdtempSync(join(tmpdir(), "steward-update-pending-"));
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-update-pending", deliverToBoss: () => {} }));
		// Synthesize pending_review: the first round submits normally and never changes its story afterwards.
		rt.pool.runTask = async () => ({ status: "done", text: "首轮完成，等待验收" });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		rt.syncMemberContext = async () => {};
		const task = await rt.createTask("w1", "待验收的初始契约", "m_fix");
		await rt.settlePending(2000);
		const pendingRec = rt.assignedTasksOf("w1").find((r) => r.taskId === task.taskId);
		expect(pendingRec?.state, `前置：任务应进入 pending_review：${JSON.stringify(pendingRec)}`).toBe("pending_review");

		const originalRework = rt.tasks.reworkTask;
		const runMemberUpdate = async (suffix: string) => {
			const tool = createMemberUpdateTaskTool(1, () => true, (request) => rt.handleMemberRpc("m_fix", request));
			const started = Date.now();
			const res = await callTool(tool, `u-${suffix}`, { taskId: task.taskId, goal: `${suffix} 后的新契约` });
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
					rec.lastReworkText = "测试异常：同步抛错";
					markDirty();
				}
			});
			throw new Error("测试异常：同步抛错");
		};
		const thrown = await runMemberUpdate("异常拒绝");
		expect(!thrown.res.isError && thrown.res.details?.status === "completed" && thrown.res.details?.reactivated === undefined
				&& textOf(thrown.res).includes("contract was saved but the rework result is unconfirmed")
				&& textOf(thrown.res).includes(`get_task({ taskId: "${task.taskId}" })`)
				&& !textOf(thrown.res).includes("rework was confirmed")
				&& !textOf(thrown.res).includes("Retry"), `返工抛错应返回 updated 且只报未确认：${JSON.stringify(thrown.res)}`).toBeTruthy();
		expect(recOf()?.state, "返工抛错后账本已落盘的状态不应被回滚").toBe("active");
		expect(rt.getTaskText({ taskId: task.taskId }).includes("异常拒绝 后的新契约"), "返工抛错时账本正文必须已更新").toBeTruthy();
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
		rt.tasks.reworkTask = async () => ({ ok: false, status: "blocked", message: "测试拒绝：归属已改派" });
		const rejected = await runMemberUpdate("明确拒绝");
		expect(!rejected.res.isError && rejected.res.details?.status === "completed" && rejected.res.details?.reactivated === undefined
				&& textOf(rejected.res).includes("saved to the task ledger") && textOf(rejected.res).includes("rework was not activated") && textOf(rejected.res).includes("测试拒绝：归属已改派")
				&& !textOf(rejected.res).includes("rework result is unconfirmed"), `明确拒绝应返回 updated 且保留原因：${JSON.stringify(rejected.res)}`).toBeTruthy();
		expect(recOf()?.state, "明确拒绝后账本仍应 pending_review").toBe("pending_review");
		expect(rt.getTaskText({ taskId: task.taskId }).includes("明确拒绝 后的新契约"), "明确拒绝时账本正文必须已更新").toBeTruthy();

		// 2) reworkTask never returns: the boundary only waits briefly instead of exhausting the RPC; it must not hard-judge success/failure, nor invite retries.
		rt.tasks.reworkTask = () => new Promise(() => {});
		const hung = await runMemberUpdate("未确认");
		expect(hung.elapsed, `reworkTask 永不返回时必须短等返回，实际 ${hung.elapsed}ms`).toBeLessThan(2500);
		expect(!hung.res.isError && hung.res.details?.status === "completed"
				&& textOf(hung.res).includes("the contract was saved but the rework result is unconfirmed")
				&& textOf(hung.res).includes(`get_task({ taskId: "${task.taskId}" })`)
				&& textOf(hung.res).includes("do not trigger rework_task again")
				&& !textOf(hung.res).includes("do not retry")
				&& !textOf(hung.res).includes("rework was confirmed"), `未确认返工应返回 updated 且不诱导重试：${JSON.stringify(hung.res)}`).toBeTruthy();
		expect(recOf()?.state, "未确认时不得擅自改账本状态").toBe("pending_review");
		expect(rt.getTaskText({ taskId: task.taskId }).includes("未确认 后的新契约"), "未确认时账本正文必须已更新").toBeTruthy();

		// 3) Normally prompt: the real reworkTask succeeds and the real state plus confirmation are reported.
		rt.tasks.reworkTask = originalRework;
		rt.pool.runTask = () => new Promise(() => {});
		const timely = await runMemberUpdate("已确认");
		const confirmedRec = recOf();
		expect(!timely.res.isError && timely.res.details?.status === "completed" && timely.res.details?.reactivated === true
				&& (confirmedRec?.state === "active" || confirmedRec?.state === "queued")
				&& textOf(timely.res).includes("rework was confirmed")
				&& textOf(timely.res).includes(confirmedRec?.state === "queued" ? "requeued as queued" : "reactivated as active"), `正常及时返工应返回真实 active/queued 与已确认：${JSON.stringify({ res: timely.res, state: confirmedRec?.state })}`).toBeTruthy();
		expect(rt.getTaskText({ taskId: task.taskId }).includes("已确认 后的新契约"), "正常返工时账本正文必须已更新").toBeTruthy();
		// 3b) A queued confirmation state (the member still has a running round, so the rework joins the tail): the receipt must carry the "requeued... switched back automatically" suffix instead of only the state value; the active state must not carry it by mistake.
		expect(!textOf(timely.res).includes("自动切回"), `active 起跑回执不得带排队后缀：${textOf(timely.res)}`).toBeTruthy();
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
							rec.lastReworkText = "排队返工：修复死锁";
							markDirty();
						}
				});
				return { ok: true, taskId: task.taskId, target: "w1", codename: "阿砚", message: "排队返工已落账" };
			};
			return runMemberUpdate("排队");
		})();
		expect(!queuedReentry.res.isError && queuedReentry.res.details?.status === "completed" && queuedReentry.res.details?.reactivated === true
				&& queuedReentry.res.details?.state === "queued"
				&& recOf()?.state === "queued"
				&& textOf(queuedReentry.res).includes("requeued as queued; it switches back to the worktree automatically once the member's current task finishes")
				&& textOf(queuedReentry.res).includes("rework was confirmed"), `queued 确认回执必须带自动切回后缀：${JSON.stringify({ res: queuedReentry.res, state: recOf()?.state })}`).toBeTruthy();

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
		rt.tasks.reworkTask = async () => ({ ok: true, taskId: task.taskId, target: "w1", codename: "阿岩", message: "返工已落账" });
		let reloadCalls = 0;
		rt.tasks.reloadAssignedTasks = () => {
			// The direct updateTask entry chain does two "successful" re-reads first (host.reload + entry reload); only the post-rework terminal re-read is failed.
			if (reloadCalls++ < 2) {
				originalReload();
				return;
			}
			throw new Error("测试重读失败：账本暂时不可读");
		};
		try {
			const reloadFailed = await rt.updateTask("m_fix", task.taskId, { goal: "重读失败 后的新契约" });
			expect(reloadFailed.ok && reloadFailed.stateReloadFailed === true && reloadFailed.state === undefined
					&& reloadFailed.message.includes("ledger re-read failed")
					&& reloadFailed.message.includes("current state is unknown")
					&& !reloadFailed.message.includes("rework was confirmed"), `重读失败必须与正常未确认可区分：${JSON.stringify(reloadFailed)}`).toBeTruthy();
		} finally {
			rt.tasks.reloadAssignedTasks = originalReload;
		}
		expect(rt.getTaskText({ taskId: task.taskId }).includes("重读失败 后的新契约"), "重读失败时账本正文仍必须已更新").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("成员管理工具同步 RPC：当轮返回真实 taskId/看板/diff/报错且零 [from steward] 唤醒，worktree init 与超阈值 hire 不死锁", async () => {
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
		rt.pool.runTask = async () => ({ status: "done", text: "执行完毕" });
		try {
			const emittedFallback: ReportEvent[] = [];
			const toolList = createMemberTools(
				toolsForRole("manager"),
				1,
				"manager",
				"修复部",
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
			const bWrite = await callTool(toolByName.get("board"), "rpc-b1", { content: "# 修复部公约\n保持最小改动" });
			expect(!bWrite.isError && bWrite.details?.status === "completed", `board 写入应同步完成：${JSON.stringify(bWrite)}`).toBeTruthy();
			const bRead = await callTool(toolByName.get("board"), "rpc-b2", {});
			expect(!bRead.isError && textOf(bRead).includes("保持最小改动"), `board 读取应当轮直接返回看板内容：${JSON.stringify(bRead)}`).toBeTruthy();

			// 2) worktree init creates the department branch synchronously inside a running turn and returns its path, without deadlocking on its own waitForIdle
			const wtInit = await callTool(toolByName.get("worktree"), "rpc-wt1", { action: "init" });
			expect(!wtInit.isError && wtInit.details?.status === "completed" && typeof wtInit.details?.branch === "string", `worktree init 应同步返回新建部门主分支信息：${JSON.stringify(wtInit)}`).toBeTruthy();

			// 3) An approval-free hire is registered in milliseconds in the same turn, so a create_task in that same turn can dispatch immediately and get the real taskId
			const hireRes = await callTool(toolByName.get("hire"), "rpc-h1", {
				members: [{ name: "r_sync", codename: "阿核", role: "reviewer" }],
			});
			expect(!hireRes.isError && hireRes.details?.status === "completed" && rt.team.members.r_sync!, `免审 hire 应当轮入册：${JSON.stringify(hireRes)}`).toBeTruthy();

			const noteRes = await callTool(toolByName.get("note"), "rpc-n1", { target: "r_sync", text: "关注锁边界" });
			expect(!noteRes.isError && noteRes.details?.status === "completed", `note 应同步落盘：${JSON.stringify(noteRes)}`).toBeTruthy();

			const createRes = await callTool(toolByName.get("create_task"), "rpc-c1", {
				target: "r_sync",
				goal: "核查状态锁边界",
			});
			const createdTaskId = createRes.details?.taskId;
			expect(!createRes.isError && typeof createdTaskId === "string" && createdTaskId.startsWith("t-"), `create_task 必须在当轮 tool_result 同步返回真实 taskId：${JSON.stringify(createRes)}`).toBeTruthy();
			await rt.settlePending(3000);

			// 4) An unauthorized operation returns isError: true in the same turn; legitimate update_task / rework_task / finish_task / fire cause zero [from steward] wake-ups throughout
			const badCreate = await callTool(toolByName.get("create_task"), "rpc-c-bad", { target: "boss", goal: "反向派单" });
			expect(badCreate.isError === true && textOf(badCreate).includes("Refused"), `越权派单应当轮直接报错：${JSON.stringify(badCreate)}`).toBeTruthy();

			const updRes = await callTool(toolByName.get("update_task"), "rpc-u1", { taskId: createdTaskId, verify: "补充锁检查" });
			expect(!updRes.isError && updRes.details?.status === "completed", `update_task 应同步返回：${JSON.stringify(updRes)}`).toBeTruthy();
			await rt.settlePending(3000);

			const finishRes = await callTool(toolByName.get("finish_task"), "rpc-f1", { taskId: createdTaskId });
			expect(!finishRes.isError && finishRes.details?.status === "completed", `finish_task 应同步结单：${JSON.stringify(finishRes)}`).toBeTruthy();

			const fireRes = await callTool(toolByName.get("fire"), "rpc-fire1", { names: ["r_sync"] });
			expect(!fireRes.isError && !rt.team.members.r_sync!, `fire 应同步暂离成员：${JSON.stringify(fireRes)}`).toBeTruthy();
			expect(emittedFallback.length, `注入 callHost 时不得再走旧单向 emit：${emittedFallback.length}`).toBe(0);
			expect(stewardWakeups.length, `同步 RPC 不得向部长会话注入冗余 [from steward] 唤醒：${JSON.stringify(stewardWakeups)}`).toBe(0);

			// 5) A hire at 10+ members with a single batch of >=30% triggers human approval: it returns status="pending" at once without blocking the tool call, and the manager is notified asynchronously after the user decides
			// buildSampleTeam already has 7 members: top up 2 to 9 without approval (<10 is approval-free), then hire 3 in one batch (9+3=12>=10 and 3>=ceil(9*0.3)=3), which triggers human approval
			await rt.hire([
				{ name: "extra1", codename: "甲一", role: "worker", department: "修复部" },
				{ name: "extra2", codename: "甲二", role: "worker", department: "修复部" },
			]);
			expect(Object.keys(rt.team.members).length, `前置：团队已达 9 人（实际 ${Object.keys(rt.team.members).length}）`).toBe(9);
			const bigHire = await callTool(toolByName.get("hire"), "rpc-h-big", {
				members: [
					{ name: "b1", codename: "乙一", role: "worker" },
					{ name: "b2", codename: "乙二", role: "worker" },
					{ name: "b3", codename: "乙三", role: "worker" },
				],
			});
			expect(!bigHire.isError && bigHire.details?.status === "pending" && typeof resolveDialog === "function", `超阈值 hire 应立即返回 pending 而不阻塞等待弹窗：${JSON.stringify(bigHire)}`).toBeTruthy();
			resolveDialog!(true);
			for (let i = 0; i < 30 && !rt.team.members.b1!; i += 1) {
				await new Promise((r) => setTimeout(r, 10));
			}
			expect(Boolean(rt.team.members.b1!) && stewardWakeups.some((w) => w.name === "m_fix" && w.text.includes("乙一")), `用户批准后应完成入册并向申请部长投递拍板通知：${JSON.stringify(stewardWakeups)}`).toBeTruthy();

			await rt.stopAndWait();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/notes-unreadable：交接笔记不可读不得阻断派活与状态块，修复文件后下一次刷新恢复笔记", async () => {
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
			return { status: "done", text: "笔记坏了也照常完成" };
		};
		// A note that exists but cannot be read (a directory stands in for a permission/corruption read failure): existsSync is true and readFileSync always throws.
		const notePath = notesFile(paths, "w1");
		mkdirSync(notePath, { recursive: true });
		try {
			const task = await runtime.createTask("w1", "笔记不可读也必须照常接活");
			const ran = await Promise.race([
				started.promise.then(() => true),
				new Promise((resolve) => setTimeout(() => resolve(false), 500)),
			]);
			expect(ran, `可选交接笔记读盘失败不得阻断正常派活：runTask 未被触发（task=${task.taskId}）`).toBeTruthy();
			const ctx = runtime.memberContextOf("w1")!;
			expect(ctx.state.includes(task.taskId) && ctx.state.includes("笔记不可读也必须照常接活"), "状态块 [TASKS] 必须照常生成").toBeTruthy();
			expect(!ctx.state.includes("[NOTES]"), `笔记读失败时不应伪造笔记段：${ctx.state.slice(0, 200)}`).toBeTruthy();

			hold.resolve();
			await runtime.settlePending(3000);
			const settled = runtime.snapshotReloadTasks().find((item) => item.taskId === task.taskId);
			expect(!settled, `任务应正常结算退出 pending，而不是卡成失败：${JSON.stringify(settled)}`).toBeTruthy();

			// Once the file is fixed the next refresh must recover the note (an optional failure only affects this read and leaves no sticky state).
			rmSync(notePath, { recursive: true, force: true });
			writeFileSync(notePath, "恢复的交接笔记：继续按原计划", "utf8");
			await runtime.syncMemberContext("w1", true);
			const recovered = runtime.memberContextOf("w1")!;
			expect(recovered.state.includes("[NOTES]") && recovered.state.includes("恢复的交接笔记"), "笔记修好后刷新应恢复 [NOTES] 段").toBeTruthy();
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

it("task-model/report-task-id：显式无效或他人工单编号不得被误接收", async () => {
	const { createReportTool } = __load7;
	const emitted: ReportEvent[] = [];
	const own = () => [{ taskId: "t-own-1", state: "active" }];
	const tool = createReportTool(1, "worker", "修复部", (ev: RackEvent) => { emitted.push(ev as ReportEvent); return true; }, undefined, own);
	const replyOf = (result: { content?: Array<{ type: string; text?: string }> }): string =>
		result.content?.map((c) => c.text ?? "").join("") ?? "";

	// Red proof for the old normal-entry code: an explicit task id belonging to someone else was once taken as this task's submission (receipt "submitted task review report t-other-9").
	const foreign = await callTool(tool, "r1", { text: "交卷", kind: "done", taskId: "t-other-9" });
	expect(foreign.isError && emitted.length === 0, `他人工单编号必须拒绝且不投递：${JSON.stringify(foreign)}`).toBeTruthy();
	expect(replyOf(foreign).includes("t-other-9") && replyOf(foreign).includes("t-own-1"), `拒绝反馈须点明错误编号与可汇报工单：${replyOf(foreign)}`).toBeTruthy();

	const missing = await callTool(tool, "r2", { text: "交卷", kind: "done", taskId: "t-missing" });
	expect(missing.isError && emitted.length === 0, `不存在编号必须拒绝：${JSON.stringify(missing)}`).toBeTruthy();

	const badProgress = await callTool(tool, "r3", { text: "进展", kind: "progress", taskId: "t-other-9" });
	expect(badProgress.isError && emitted.length === 0, `progress 同样不得借用他人编号投递：${JSON.stringify(badProgress)}`).toBeTruthy();

	const good = await callTool(tool, "r4", { text: "交卷", kind: "done", taskId: "t-own-1" });
	expect(!good.isError && emitted.length === 1 && emitted[0]!.taskId === "t-own-1", `本人未结单编号必须照常受理：${JSON.stringify(good)}`).toBeTruthy();

	const auto = await callTool(tool, "r5", { text: "交卷", kind: "done" });
	expect(!auto.isError && emitted.length === 2 && emitted[1]!.taskId === "t-own-1", `未指定且唯一活跃单仍自动绑定：${JSON.stringify(auto)}`).toBeTruthy();
});

it("talk 带 taskId 校验：放行发信人自身任务与接收人派出的任务，仍拦截无关第三人工单并提示可省略 taskId", async () => {
	const dir = initGitRepo("steward-talk-taskid-");
	try {
		const runtime = new StewardRuntime({ cwd: dir, sessionId: "sess-talk-taskid", deliverToBoss: () => {} });
		const rt = rtOf(runtime);
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		rt.pool.runTask = async () => ({ status: "done", text: "完成" });
		try {
			await hireApproved(runtime, [
				{ name: "an", codename: "小安", role: "manager", department: "平台组" },
				{ name: "zhou", codename: "阿舟", role: "worker", department: "平台组" },
				{ name: "lu", codename: "小陆", role: "worker", department: "平台组" },
				{ name: "chen", codename: "老陈", role: "reviewer", department: "平台组" },
			]);
			const deptTask = await runtime.createTask("an", "平台组总单");
			const zhouTask = await runtime.createTask("zhou", "阿舟任务", "an", undefined, { readOnly: true });
			const luTask = await runtime.createTask("lu", "小陆任务", "an", undefined, { readOnly: true });
			const chenTask = await runtime.createTask("chen", "老陈复审单", "an");
			await runtime.settlePending(3000);

			// 1) A subordinate sends talk to the manager with its own taskId (reproducing A-zhou -> Xiao An), which must pass
			const subToMgrOwn = await runtime.sendTalk("zhou", "an", "确认一下边界条件", zhouTask.taskId);
			expect(subToMgrOwn.ok, `下属带自己 taskId 问部长必须放行：${subToMgrOwn.message}`).toBe(true);

			// 2) A subordinate asking the manager for the context of a sibling task the manager dispatched (recordById.assigner === target) also passes
			const subToMgrSibling = await runtime.sendTalk("zhou", "an", "小陆那单接口定了没", luTask.taskId);
			expect(subToMgrSibling.ok, `下属向派活部长询问同组工单应放行：${subToMgrSibling.message}`).toBe(true);

			// 3) A peer (reviewer -> worker) verifying facts with its own review taskId must pass
			const peerOwn = await runtime.sendTalk("chen", "zhou", "复审时核对一下该分支逻辑", chenTask.taskId);
			expect(peerOwn.ok, `同级带发信人自己 taskId 沟通应放行：${peerOwn.message}`).toBe(true);

			// 4) A manager aligning with a subordinate using the department parent task's taskId must pass
			const mgrParent = await runtime.sendTalk("an", "zhou", "对齐下主单上下文", deptTask.taskId);
			expect(mgrParent.ok, `部长带自己父任务 taskId 沟通应放行：${mgrParent.message}`).toBe(true);

			// 5) A manager messaging A-zhou but filling in Xiao Lu's taskId: still blocked, with the hint that taskId can be omitted
			const wrongSub = await runtime.sendTalk("an", "zhou", "把测试补一下", luTask.taskId);
			expect(wrongSub.ok).toBe(false);
			expect(wrongSub.message).toContain("unrelated to this conversation");
			expect(wrongSub.message).toContain("omit taskId");

			// 6) A peer, A-zhou, contacting Lao Chen but filling in an unrelated third party's (Xiao Lu's) taskId: still blocked
			const wrongPeer = await runtime.sendTalk("zhou", "chen", "顺便看一眼", luTask.taskId);
			expect(wrongPeer.ok).toBe(false);
			expect(wrongPeer.message).toContain("unrelated to this conversation");
		} finally {
			runtime.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
