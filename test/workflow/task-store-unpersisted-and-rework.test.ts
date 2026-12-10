/**
 * Domain B (`task-ledger-persist`): unpersisted warnings, real write failures (EACCES) and rework persistence.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { ProjectBusyError } from "../../src/project/lock.ts";
import { reportFile, stewardPaths } from "../../src/project/paths.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import {
	readTaskLedger,
	TaskLedgerUnpersistedError,
	TaskStore,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import type {
	InterceptRecord,
	ObservedAnnouncement,
} from "./_ledger-fixture.ts";
import {
	assertNotSettled,
	assertUnregisteredDone,
	breakLedgerWrite,
	buildTeam,
	doneOutcome,
	expectDefined,
	holdLockElsewhere,
	ledgerBytes,
	ledgerIds,
	NO_RETRY,
	noopRow,
	observeDelivery,
	runtimeInternals,
	sameBytes,
	seedLedger,
	sha256,
	stubPool,
	unpersistedReason,
} from "./_ledger-fixture.ts";

// ---------------------------------------------------------------- I. Not persisted = not settled (three rounds)

it("task-ledger-persist/I1-真写失败(EACCES)：正式报告字节不变、无 [reply from、告警未结算、账本行仍 active 未摘，恢复后续跑才写报告", async (ctx) => {
	// EACCES has no effect under root (everything stays writable), so this real-write-failure case can only run as non-root.
	// R-17: a skip must be marked explicitly and counted as skipped; it may no longer early-return pretending to be a PASS.
	if (process.getuid?.() === 0) {
		ctx.skip("root 下 EACCES 不生效，无法造真 write 失败");
	}
	const fixture = freshProject("ledger-settle-eacces");
	buildTeam(fixture);
	const warnings: string[] = [];
	const delivered: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-settle-eacces",
			deliverToBoss: (text) => {
				delivered.push(text);
			},
			onWarning: (message) => warnings.push(message),
		}),
	);
	const runsGate = Promise.withResolvers();
	const turnStarted = Promise.withResolvers();
	rt.pool.say = async () => {};
	rt.pool.insert = async (_name, text) => {
		delivered.push(text);
		return "";
	};
	rt.pool.setContext = async () => {};
	rt.pool.runTask = async () => {
		turnStarted.resolve();
		await runsGate.promise;
		return doneOutcome("完成：I1");
	};
	// The ledger cannot be written: the account root dir (holding both tasks.json and its .tmp) is read+execute only.
	// The reports/ subdirectory stays writable — that is what proves the "zero-byte change in the formal report" comes from it never being written, not from a failed write.
	const stewardDir = dirname(fixture.paths.tasks);
	try {
		const created = await rt.createTask(
			"w1",
			"权限写失败",
			"boss",
			undefined,
			undefined,
		);
		const id = created.taskId;
		const reportPath = created.reportPath;
		// Wait until the turn really starts (the started snapshot is on disk) before acting, so the kickoff write is not counted as the "teardown write failure".
		await turnStarted.promise;
		mkdirSync(dirname(reportPath), { recursive: true });
		writeFileSync(
			reportPath,
			"# 正式报告（哨兵，不得被未结算的回合覆写）\n",
			"utf8",
		);
		const beforeHash = sha256(reportPath);
		expect(
			readTaskLedger(fixture.paths).get(id)?.state,
			"前置：盘上 active",
		).toBe("active");
		const ledgerBefore = ledgerBytes(fixture.paths);
		chmodSync(stewardDir, 0o555);
		try {
			runsGate.resolve();
			await rt.settlePending(8000);
		} finally {
			chmodSync(stewardDir, 0o755);
		}
		expect(sha256(reportPath), "未结算时正式报告必须逐字节不变").toBe(
			beforeHash,
		);
		expect(
			!delivered.some((text) => text.includes("[reply from")),
			`未结算不得发 [reply from 回执：${JSON.stringify(delivered)}`,
		).toBeTruthy();
		expect(
			warnings.length,
			`必须恰一条告警（不刷屏也不双报）：${JSON.stringify(warnings)}`,
		).toBe(1);
		const settleWarnings = warnings.filter((text) => text.includes("not settled"));
		expect(
			settleWarnings.length,
			`必须恰一条「未结算」告警：${JSON.stringify(warnings)}`,
		).toBe(1);
		expect(
			expectDefined(
				settleWarnings[0],
				"前置：settleWarnings[0] 必须存在",
			).includes("reason=write"),
			`告警必须带真因 reason=write：${settleWarnings[0]}`,
		).toBeTruthy();
		expect(
			expectDefined(
				settleWarnings[0],
				"前置：settleWarnings[0] 必须存在",
			).includes("not persisted"),
			`告警必须写明未落盘：${settleWarnings[0]}`,
		).toBeTruthy();
		const disk = readTaskLedger(fixture.paths).get(id);
		expect(
			disk?.state,
			`账本不得在写失败时假装结算：${JSON.stringify(disk)}`,
		).toBe("active");
		expect(disk?.run, "run 快照不得被摘（否则下一轮恢复失去凭据）").not.toBe(
			undefined,
		);
		expect(
			sameBytes(ledgerBytes(fixture.paths), ledgerBefore),
			"写失败时账本必须逐字节不变",
		).toBeTruthy();
		// Rerun the same order after restoring permissions: round identity is rebuilt as-is (same shape as the recovery route: pending.resuming need not be set,
		// the row is already on disk so queueTask will not rewrite it), the round simply runs and wraps up — only when the ledger write succeeds may the report be written.
		const retryPending = rt.tasks.newPendingTask(
			"w1",
			"权限写失败（重试）",
			"boss",
		);
		void rt.tasks.queueTask(id, retryPending, reportPath).catch(() => {});
		await rt.settlePending(8000);
		expect(
			sha256(reportPath),
			"重试结算成功时正式报告必须被真写入（字节变化）",
		).not.toBe(beforeHash);
		expect(
			readFileSync(reportPath, "utf8").includes("完成：I1"),
			`报告里要含重试回合的正文：${readFileSync(reportPath, "utf8")}`,
		).toBeTruthy();
		expect(
			readTaskLedger(fixture.paths).get(id)?.state,
			"重试结算成功后账本必须推到 pending_review",
		).toBe("pending_review");
		expect(
			delivered.some((text) => text.includes("[reply from")),
			"重试结算成功后回执才允许发出",
		).toBeTruthy();
	} finally {
		try {
			chmodSync(stewardDir, 0o755);
		} catch {}
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/I2-stale/他台改行：账本行已被另一前台推进，本次收尾走 busy 降级 —— 报告不写、无 [reply from、告警未结算、盘字节不变（不拿内存回写）", async () => {
	const fixture = freshProject("ledger-settle-stale");
	buildTeam(fixture);
	const warnings: string[] = [];
	const delivered: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-settle-stale",
			deliverToBoss: (text) => {
				delivered.push(text);
			},
			onWarning: (message) => warnings.push(message),
		}),
	);
	const runsGate = Promise.withResolvers();
	const turnStarted = Promise.withResolvers();
	rt.pool.say = async () => {};
	rt.pool.insert = async (_name, text) => {
		delivered.push(text);
		return "";
	};
	rt.pool.setContext = async () => {};
	rt.pool.runTask = async () => {
		turnStarted.resolve();
		await runsGate.promise;
		return doneOutcome("完成：I2");
	};
	try {
		const created = await rt.createTask(
			"w1",
			"他台推进",
			"boss",
			undefined,
			undefined,
		);
		const id = created.taskId;
		const reportPath = created.reportPath;
		// Wait for the round to really start (the started snapshot persisted) before snapshotting the other side's version, or the start write would disturb the byte comparison.
		await turnStarted.promise;
		// Simulate another foreground advancing/switching this row while our round runs: the disk already holds its version.
		const row = readTaskLedger(fixture.paths).get(id);
		expect(row, "前置：盘上要有这行").not.toBe(undefined);
		seedLedger(fixture.paths, [
			{
				...expectDefined(row, "前置：盘上要有这行"),
				state: "pending_review",
				generation: 9,
				reportedDone: true,
				lastReportText: "另一前台登记的正文",
			},
		]);
		const otherBytes = ledgerBytes(fixture.paths);
		const lock = await holdLockElsewhere(fixture.paths);
		expect(lock.ok, "前置：子进程必须真的占住项目锁").toBeTruthy();
		try {
			runsGate.resolve();
			await rt.settlePending(8000);
			expect(
				!existsSync(reportPath),
				"stale 行不得被本次收尾覆写成正式报告",
			).toBeTruthy();
			expect(
				!delivered.some((text) => text.includes("[reply from")),
				`未结算不得发 [reply from 回执：${JSON.stringify(delivered)}`,
			).toBeTruthy();
			expect(
				warnings.length,
				`必须恰一条告警：${JSON.stringify(warnings)}`,
			).toBe(1);
			expect(
				warnings.some(
					(text) => text.includes("not settled") && text.includes("reason=busy"),
				),
				`必须告警未结算且带 reason=busy：${JSON.stringify(warnings)}`,
			).toBeTruthy();
			expect(
				sameBytes(ledgerBytes(fixture.paths), otherBytes),
				"他台写的那一版必须逐字节不变（不拿本进程内存回写）",
			).toBeTruthy();
			const disk = readTaskLedger(fixture.paths).get(id);
			expect(
				disk?.generation,
				`盘上代次必须保住他台的值：${JSON.stringify(disk)}`,
			).toBe(9);
			expect(disk?.lastReportText, "盘上正文必须是他台那一份").toBe(
				"另一前台登记的正文",
			);
		} finally {
			await lock.release();
		}
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/I3-回执登记未落盘：正文照常投递、但无 doneHint、settlesTask=false、不删 pending/concurrent、不清理 tasks.json", async () => {
	const fixture = freshProject("ledger-report-unpersisted");
	buildTeam(fixture);
	const taskId = "t-20261203130000-report-unpersisted";
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "回执未落盘",
			state: "active",
			reportPath: reportFile(fixture.paths, taskId),
			createdAt: 1,
			generation: 1,
			run: {
				sender: "w1",
				generation: 1,
				sessionId: "sess-report-unpersisted",
				acceptedAt: Date.now(),
			},
		},
	]);
	const warnings: string[] = [];
	const delivered = [];
	const announced: ObservedAnnouncement[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-report-unpersisted",
			deliverToBoss: (text) => {
				delivered.push(text);
			},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	// Input capture for the barrier/delivery entry points: `settlesTask` and doneHint are both read from here.
	rt.delivery.announceToBoss = (text, urgent, opts) => {
		announced.push({ text, urgent, opts });
	};
	// Placeholder: none of these two in-memory sets may be dropped while unpersisted.
	const pendingEntry = {
		taskId,
		target: "w1",
		assigner: "boss",
		text: "回执未落盘",
		cancellation: new AbortController(),
	};
	rt.pending.set(taskId, pendingEntry);
	rt.concurrentTasks.add(taskId);
	const member = expectDefined(rt.team.members.w1, "前置：member 必须存在");
	try {
		const beforeBytes = ledgerBytes(fixture.paths);
		const lock = await holdLockElsewhere(fixture.paths);
		expect(lock.ok, "前置：子进程必须真的占住项目锁").toBeTruthy();
		try {
			rt.delivery.deliverReport(member, {
				kind: "report",
				generation: member.generation ?? 1,
				reportKind: "done",
				escalate: false,
				taskId,
				text: "I3 交卷正文",
			});
			expect(
				announced.length,
				`boss 侧必须恰好收到一条消息：${JSON.stringify(announced)}`,
			).toBe(1);
			const { text, opts } = expectDefined(
				announced[0],
				"前置：boss 必须收到一条消息",
			);
			expect(
				text.includes("I3 交卷正文"),
				`正文必须照常投递（不能因未落盘吞掉交付）：${text}`,
			).toBeTruthy();
			expect(
				text.includes("[report/done"),
				`仍走 done 头：${text}`,
			).toBeTruthy();
			expect(
				!text.includes("submitted for acceptance"),
				`未登记时不得再宣称「提交验收」：${text}`,
			).toBeTruthy();
			expect(
				text.includes("delivery unregistered · not settled"),
				`未登记 header 必须三态化：${text}`,
			).toBeTruthy();
			expect(
				text.includes("delivery unregistered · not settled"),
				`正文必须带三态标注：交付未登记 / 未结算：${text}`,
			).toBeTruthy();
			expect(
				text.includes("body is only the delivery content"),
				`正文必须点明「仅为交付内容」：${text}`,
			).toBeTruthy();
			expect(
				text.includes("reason=busy"),
				`说明里必须带 reason：${text}`,
			).toBeTruthy();
			expect(
				!text.includes("finish_task({ taskId:"),
				`未登记时不得出现 doneHint：${text}`,
			).toBeTruthy();
			expect(
				opts?.settlesTask,
				`未登记时必须 settlesTask=false（不收 wait 屏障）：${JSON.stringify(opts)}`,
			).toBe(false);
			expect(
				warnings.some(
					(text) =>
						text.includes("was neither registered nor settled") ||
						(text.includes("delivery not registered") && text.includes("not settled")),
				),
				`必须告警未登记/未结算：${JSON.stringify(warnings)}`,
			).toBeTruthy();
			expect(rt.pending.get(taskId), "pending 条目不得被摘").toBe(pendingEntry);
			expect(
				rt.concurrentTasks.has(taskId),
				"concurrentTasks 不得被删（updateTasks 也就不会被调到）",
			).toBeTruthy();
			expect(
				sameBytes(ledgerBytes(fixture.paths), beforeBytes),
				"账本必须逐字节不变（含 tasks.json 的 run 快照）",
			).toBeTruthy();
			expect(
				readTaskLedger(fixture.paths).get(taskId)?.state,
				"盘上行不得被推进成 pending_review",
			).toBe("active");
		} finally {
			await lock.release();
		}
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
// ---------------------------------------------------------------- H. typed results (second-round rework)

it("task-ledger-persist/H1-回调抢锁：回调抛 ProjectBusyError 只执行 1 次、绝不进重试，strict 抛 reason=callback、非 strict 返回 applied:false", async () => {
	const fixture = freshProject("ledger-callback-busy");
	const paths = stewardPaths(fixture.dir);
	seedLedger(paths, [
		{
			taskId: "t-seed-callback",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "种子",
			state: "pending_review",
			reportPath: reportFile(paths, "t-seed-callback"),
			createdAt: 1,
			lastReportText: "种子正文",
			reportedDone: true,
		},
	]);
	const warnings: string[] = [];
	// The retry budget is deliberately 5: `calls` exceeds 1 as soon as the callback is rerun.
	const store = new TaskStore(paths, {
		retry: { attempts: 5, intervalMs: 0 },
		onUnpersisted: (message) => warnings.push(message),
	});
	store.load();
	const busy = () => new ProjectBusyError(join(paths.locks, "state.sqlite"));

	let calls = 0;
	const degraded = store.mutate((tasks, markDirty) => {
		calls += 1;
		tasks.delete("t-seed-callback");
		markDirty();
		throw busy();
	});
	expect(
		calls,
		`回调只能执行一次，重试预算 5 次也不得重跑（实际 ${calls} 次）`,
	).toBe(1);
	expect(
		degraded.applied === false && unpersistedReason(degraded) === "callback",
		`非 strict 回调抛锁忙必须归 callback：${JSON.stringify(degraded)}`,
	).toBeTruthy();
	expect(
		store.records.has("t-seed-callback"),
		"回调抛错时内存不得前进",
	).toBeTruthy();
	expect(
		readTaskLedger(paths).has("t-seed-callback"),
		"回调抛错时盘上不得前进",
	).toBeTruthy();
	expect(
		warnings.some((text) => text.includes("nothing was persisted this time")),
		`必须告警未落盘：${JSON.stringify(warnings)}`,
	).toBeTruthy();

	calls = 0;
	let strictError: Error | undefined;
	try {
		store.mutate(
			() => {
				calls += 1;
				throw busy();
			},
			{ strict: true },
		);
	} catch (error) {
		strictError = error as Error;
	}
	expect(calls, `strict 模式回调同样只能执行一次（实际 ${calls} 次）`).toBe(1);
	expect(
		strictError instanceof TaskLedgerUnpersistedError,
		`strict 回调抛锁忙必须抛账本错误：${strictError?.name}: ${strictError?.message}`,
	).toBeTruthy();
	expect(
		unpersistedReason(expectDefined(strictError, "前置：strict 回调必须抛错")),
		`原因应为 callback：${expectDefined(strictError, "前置：strict 回调必须抛错") && (strictError as TaskLedgerUnpersistedError).reason}`,
	).toBe("callback");
	expect(
		expectDefined(strictError, "前置：strict 回调必须抛错").cause instanceof
			ProjectBusyError,
		"cause 必须保留原始锁忙错误",
	).toBeTruthy();
	expect(
		expectDefined(strictError, "前置：strict 回调必须抛错").message.includes(
			"nothing was persisted this time",
		),
		`文案要写清未落盘：${expectDefined(strictError, "前置：strict 回调必须抛错").message}`,
	).toBeTruthy();

	// A **non-lock** business error inside the callback is rethrown as-is in both modes: wrapping it as a persistence failure gets it swallowed by the degraded path.
	let businessError: Error | undefined;
	try {
		store.mutate(() => {
			throw new Error("任务 t-x 已存在");
		});
	} catch (error) {
		businessError = error as Error;
	}
	expect(
		businessError instanceof Error &&
			businessError.message === "任务 t-x 已存在" &&
			!(businessError instanceof TaskLedgerUnpersistedError),
		`非锁业务错误必须原样上抛：${businessError?.name}: ${businessError?.message}`,
	).toBeTruthy();
	expect(
		readTaskLedger(paths).has("t-seed-callback"),
		"业务错误也不得改盘",
	).toBeTruthy();
});
it("task-ledger-persist/H2-写坏返回值：非 strict 写盘失败返回 applied:false(reason write)、内存不前进，恢复后可重试", async () => {
	const fixture = freshProject("ledger-writefail-typed");
	const paths = stewardPaths(fixture.dir);
	seedLedger(paths, [
		{
			taskId: "t-seed-write",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "种子",
			state: "pending_review",
			reportPath: reportFile(paths, "t-seed-write"),
			createdAt: 1,
			lastReportText: "种子正文",
			reportedDone: true,
		},
	]);
	const warnings: string[] = [];
	const store = new TaskStore(paths, {
		retry: NO_RETRY,
		onUnpersisted: (message) => warnings.push(message),
	});
	store.load();
	const beforeBytes = ledgerBytes(paths);
	// A real write failure: the tmp path is a directory (ledger reads still work, so the failure point is certainly write, not read).
	const repairLedger = breakLedgerWrite(paths);
	const outcome = store.mutate((tasks, markDirty) => {
		tasks.delete("t-seed-write");
		markDirty();
		return "deleted";
	});
	expect(
		outcome.applied,
		`写盘失败必须返回 applied:false：${JSON.stringify(outcome)}`,
	).toBe(false);
	expect(
		unpersistedReason(outcome),
		`写盘失败原因必须是 write：${JSON.stringify(unpersistedReason(outcome))}`,
	).toBe("write");
	expect(
		store.records.has("t-seed-write"),
		"写盘失败时内存不得前进（内存与盘仍一致）",
	).toBeTruthy();
	expect(
		warnings.some((text) => text.includes("nothing was persisted this time")),
		`必须告警未落盘：${JSON.stringify(warnings)}`,
	).toBeTruthy();
	// After writing works again the same change is retried: it returns applied:true and really persists.
	repairLedger();
	expect(
		sameBytes(ledgerBytes(paths), beforeBytes),
		"前置：写失败期间盘上一个字节都没变",
	).toBeTruthy();
	const retried = store.mutate(
		(tasks, markDirty) => {
			tasks.delete("t-seed-write");
			markDirty();
			return "deleted";
		},
		{ retry: NO_RETRY },
	);
	expect(
		retried.applied === true && retried.value === "deleted",
		`恢复后必须真正应用：${JSON.stringify(retried)}`,
	).toBeTruthy();
	expect(
		!readTaskLedger(paths).has("t-seed-write"),
		"恢复后删除必须落盘",
	).toBeTruthy();
	expect(!store.records.has("t-seed-write"), "内存必须与盘一致").toBeTruthy();
});
it("task-ledger-persist/H3-结单 strict 写坏：public finishTask 返回 ok:false、账本行仍在、不产生 done 回执，恢复后可重试", async () => {
	const fixture = freshProject("ledger-finish-strict-write");
	buildTeam(fixture);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-finish-strict-write",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	try {
		const created = await rt.createTask(
			"w1",
			"严格结单写坏",
			"boss",
			undefined,
			undefined,
		);
		const id = created.taskId;
		await rt.settlePending(3000);
		const ledgerBefore = ledgerBytes(fixture.paths);
		const reportBefore = existsSync(created.reportPath)
			? readFileSync(created.reportPath)
			: undefined;
		expect(ledgerBefore, "前置：盘上必须已有账本").not.toBe(undefined);
		// A real write failure (tmp path is a directory): finishTask's strict delete must fail, and the ledger stays readable.
		const repairLedger = breakLedgerWrite(fixture.paths);
		const res = await rt.finishTask("boss", id, {
			outcome: "done",
			summary: "写坏时的验收",
		});
		expect(
			res.ok,
			`严格写坏时结单必须返回 ok:false：${JSON.stringify(res)}`,
		).toBe(false);
		expect(
			res.message.includes("Settlement failed") && res.message.includes("nothing was persisted this time"),
			`文案要写清结单失败与未落盘：${res.message}`,
		).toBeTruthy();
		expect(
			rt.assignedTasks.has(id),
			"结单失败后本进程内存里的工单必须仍在（可重试）",
		).toBeTruthy();
		expect(
			ledgerIds(fixture.paths).includes(id),
			`结单失败后盘上该行必须仍在（strict 不许静默跳过持久化）：${JSON.stringify(ledgerIds(fixture.paths))}`,
		).toBeTruthy();
		const reportAfter = existsSync(created.reportPath)
			? readFileSync(created.reportPath)
			: undefined;
		expect(
			sameBytes(reportBefore, reportAfter),
			"结单失败不得改写报告（不产生 done 回执）",
		).toBeTruthy();
		// Retried after writing works again: this time it must really settle.
		repairLedger();
		const retried = await rt.finishTask("boss", id, {
			outcome: "done",
			summary: "恢复后的验收",
		});
		expect(
			retried.ok,
			`账本恢复后结单必须成功：${JSON.stringify(retried)}`,
		).toBeTruthy();
		expect(
			!ledgerIds(fixture.paths).includes(id),
			"重试成功后该行必须真的删除",
		).toBeTruthy();
		expect(!rt.assignedTasks.has(id), "重试成功后内存也必须摘掉").toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/H4-回调漏调 markDirty：内存与盘上仍必须一致，不得把幽灵改动当成功同步", async () => {
	const fixture = freshProject("ledger-mutation-forgot-dirty");
	const paths = stewardPaths(fixture.dir);
	seedLedger(paths, [
		{
			taskId: "t-forgot-dirty",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "种子正文",
			state: "pending_review",
			createdAt: 1,
		},
	]);
	const store = new TaskStore(paths, { retry: NO_RETRY });
	store.load();
	// Simulate a human mistake: records are changed but markDirty is forgotten (easiest to miss on the last of many batched row edits).
	// Once `applied:true` is a lie, the caller proceeds on a "already in effect" conclusion.
	const ghost = store.mutate((tasks) => {
		const rec = tasks.get("t-forgot-dirty");
		if (rec) rec.text = "改过的正文";
		return "changed";
	});
	expect(
		ghost.applied,
		`真的改了记录时必须返回 applied:true：${JSON.stringify(ghost)}`,
	).toBe(true);
	expect(
		readTaskLedger(paths).get("t-forgot-dirty")?.text,
		`漏调 markDirty 的改动也必须落盘（否则 applied:true 是幽灵）：盘上 ${JSON.stringify(readTaskLedger(paths).get("t-forgot-dirty")?.text)}`,
	).toBe("改过的正文");
	expect(
		store.records.get("t-forgot-dirty")?.text,
		`内存不得停在旧值：${JSON.stringify(store.records.get("t-forgot-dirty")?.text)}`,
	).toBe("改过的正文");
});
it("task-ledger-persist/I4a-他台已结单(行被删)：done 回执必须未登记，且仍回原派活人（boss / 原部长）", async () => {
	// Scene A1: the original dispatcher is boss (carrying the cross-level critical too, proving "an unregistered header must not drop the escalation reason").
	const fixture = freshProject("ledger-noop-stale-boss");
	buildTeam(fixture);
	const taskId = "t-20261203140000-noop-boss";
	const otherId = "t-20261203140001-noop-other";
	const other = noopRow(fixture.paths, {
		taskId: otherId,
		target: "w2",
		assigner: "boss",
	});
	seedLedger(fixture.paths, [
		noopRow(fixture.paths, { taskId, target: "w1", assigner: "boss" }),
		other,
	]);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-noop-boss",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const observations = { ...observeDelivery(rt), warnings };
	const pendingEntry = {
		taskId,
		target: "w1",
		assigner: "boss",
		text: "no-op 回执",
		cancellation: new AbortController(),
	};
	rt.pending.set(taskId, pendingEntry);
	rt.concurrentTasks.add(taskId);
	const member = expectDefined(rt.team.members.w1, "前置：member 必须存在");
	try {
		// Another foreground settles it: this row is deleted from disk leaving only the foreign order, so this process cannot see it after the reload.
		seedLedger(fixture.paths, [other]);
		expect(
			!readTaskLedger(fixture.paths).has(taskId),
			"前置：盘上该行已被他台结单删除",
		).toBeTruthy();
		const beforeBytes = ledgerBytes(fixture.paths);
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			reportKind: "done",
			// A worker's critical escalation must carry both severity and reason to take workerCriticalEscalate;
			// both headers (delivered for acceptance / delivery unrecorded) rely on criticalNote to carry that reason.
			escalate: true,
			severity: "critical",
			reason: "数据损坏级风险",
			taskId,
			text: "I4a 交卷正文",
		});
		assertUnregisteredDone(observations, {
			extraText: "critical escalation reason: 数据损坏级风险",
		});
		assertNotSettled(observations);
		// Back to the original dispatcher: assigner=boss still takes the direct-to-boss branch.
		expect(
			observations.announced.length === 1 &&
				!observations.inserts.some((i) => i.text.includes("[report/done")),
			`原派活人是 boss，done 回执必须仍投给 boss（inserts 里只允许越级抄送）：${JSON.stringify(
				{
					a: observations.announced.length,
					i: observations.inserts.map((i) => i.name),
				},
			)}`,
		).toBeTruthy();
		expect(
			expectDefined(
				observations.announced[0],
				"前置：observations.announced[0] 必须存在",
			).opts?.settlesTask,
			`未登记时 settlesTask 必须为 false：${JSON.stringify(expectDefined(observations.announced[0], "前置：observations.announced[0] 必须存在").opts)}`,
		).toBe(false);
		expect(rt.pending.get(taskId), "pending 条目不得被摘").toBe(pendingEntry);
		expect(
			rt.concurrentTasks.has(taskId),
			"concurrentTasks 不得被删",
		).toBeTruthy();
		expect(
			sameBytes(ledgerBytes(fixture.paths), beforeBytes),
			"no-op 时账本必须逐字节不变",
		).toBeTruthy();
		expect(
			!readTaskLedger(fixture.paths).has(taskId),
			"盘上仍然没有这条工单（不应凭空写出来）",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/I4a2-他台已结单(行被删)+原派活人是部长：回执仍回该部长（不靠 upOf 也不丢件）", async () => {
	const fixture = freshProject("ledger-noop-stale-mgr");
	buildTeam(fixture);
	// Hire another department's manager as the dispatcher: it differs from `upOf(team, w1)=Lao Zhou`, proving the fallback really follows the snapshot.
	hireMembers(fixture.team, fixture.paths, [
		{
			name: "m_rev",
			codename: "林清",
			role: "manager",
			department: "审查部",
		},
	]);
	saveTeam(fixture.paths, fixture.team);
	const taskId = "t-20261203140500-noop-mgr";
	const otherId = "t-20261203140501-noop-other";
	const other = noopRow(fixture.paths, {
		taskId: otherId,
		target: "w2",
		assigner: "boss",
	});
	seedLedger(fixture.paths, [
		noopRow(fixture.paths, {
			taskId,
			target: "w1",
			assigner: "m_rev",
			department: "审查部",
		}),
		other,
	]);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-noop-mgr",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const observations = { ...observeDelivery(rt), warnings };
	const member = expectDefined(rt.team.members.w1, "前置：member 必须存在");
	try {
		seedLedger(fixture.paths, [other]);
		const beforeBytes = ledgerBytes(fixture.paths);
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			reportKind: "done",
			escalate: false,
			taskId,
			text: "I4a2 交卷正文",
		});
		assertUnregisteredDone(observations);
		expect(
			observations.announced.length,
			`非越级且派活人不是 boss，不得走 boss 直投：${JSON.stringify(observations.announced)}`,
		).toBe(0);
		expect(
			observations.inserts.length === 1 &&
				expectDefined(
					observations.inserts[0],
					"前置：observations.inserts[0] 必须存在",
				).name === "m_rev",
			`stale 回执必须回原派活人 m_rev（不是 upOf 给的 m_fix）：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBeTruthy();
		expect(
			sameBytes(ledgerBytes(fixture.paths), beforeBytes),
			"no-op 时账本必须逐字节不变",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/I4b-改派(target 已改成 w2)：不得借快照错投，按无关联路由（upOf），且盘上行 target/state 原样", async () => {
	const fixture = freshProject("ledger-noop-reassign");
	buildTeam(fixture);
	hireMembers(fixture.team, fixture.paths, [
		{
			name: "m_rev",
			codename: "林清",
			role: "manager",
			department: "审查部",
		},
	]);
	saveTeam(fixture.paths, fixture.team);
	const taskId = "t-20261203142000-reassign";
	const original = noopRow(fixture.paths, {
		taskId,
		target: "w1",
		assigner: "m_rev",
		department: "审查部",
	});
	const otherId = "t-20261203142001-reassign-other";
	const other = noopRow(fixture.paths, {
		taskId: otherId,
		target: "w2",
		assigner: "boss",
	});
	seedLedger(fixture.paths, [original, other]);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-noop-reassign",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const observations = { ...observeDelivery(rt), warnings };
	const member = expectDefined(rt.team.members.w1, "前置：member 必须存在");
	try {
		// Reassigned: the same taskId now targets w2.
		seedLedger(fixture.paths, [{ ...original, target: "w2" }, other]);
		const beforeBytes = ledgerBytes(fixture.paths);
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			reportKind: "done",
			escalate: false,
			taskId,
			text: "I4b 交卷正文",
		});
		assertUnregisteredDone(observations);
		expect(
			observations.announced.length,
			`改派场景不得走 boss 直投：${JSON.stringify(observations.announced)}`,
		).toBe(0);
		// The snapshot row originally had target=w1 (the sender's), but it no longer exists on disk — the snapshot must not be used to deliver it wrongly to m_rev.
		expect(
			observations.inserts.length === 1 &&
				expectDefined(
					observations.inserts[0],
					"前置：observations.inserts[0] 必须存在",
				).name === "m_fix",
			`改派场景必须按无关联路由给 upOf=老周（m_fix），不得错投 m_rev：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBeTruthy();
		expect(
			sameBytes(ledgerBytes(fixture.paths), beforeBytes),
			"no-op 时账本必须逐字节不变",
		).toBeTruthy();
		const row = readTaskLedger(fixture.paths).get(taskId);
		expect(row?.target, `盘上 target 不得被改写：${JSON.stringify(row)}`).toBe(
			"w2",
		);
		expect(row?.state, `盘上 state 不得被改写：${JSON.stringify(row)}`).toBe(
			"active",
		);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/I6-登记成功但 reload 快照没这行（rework 重建）：settled 只认锁内结果，仍要 doneHint/收屏障，路由按锁内行", async () => {
	const fixture = freshProject("ledger-registered-after-reload");
	buildTeam(fixture);
	hireMembers(fixture.team, fixture.paths, [
		{ name: "m_rev", codename: "林清", role: "manager", department: "审查部" },
	]);
	saveTeam(fixture.paths, fixture.team);
	const taskId = "t-20261203150000-rework-rebuild";
	const otherId = "t-20261203150001-rework-other";
	const other = noopRow(fixture.paths, {
		taskId: otherId,
		target: "w2",
		assigner: "boss",
	});
	// The taskId was not on disk: simulate it being settled and deleted by another foreground while rework has not rebuilt the row yet.
	seedLedger(fixture.paths, [other]);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-rework-rebuild",
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	stubPool(rt);
	const observations = { ...observeDelivery(rt), warnings };
	// Barrier parameter observation point: on direct member delivery settlesTask goes through waitBarriers.intercept.
	const intercepted: InterceptRecord[] = [];
	const realIntercept = rt.waitBarriers.intercept.bind(rt.waitBarriers);
	rt.waitBarriers.intercept = (owner, opts) => {
		intercepted.push({ owner, opts });
		return realIntercept(owner, opts);
	};
	const member = expectDefined(rt.team.members.w1, "前置：member 必须存在");
	// Deterministic interleaving: wrap the **real** reload (never stop it to fake a state), and after the reload but before the mutation reads the disk,
	// let enqueueTrackedRework write that same taskId's row back to disk — the mutation then really reads it and really writes.
	const realReload = rt.tasks.reloadAssignedTasks.bind(rt.tasks);
	let reloads = 0;
	rt.tasks.reloadAssignedTasks = (force) => {
		realReload(force);
		if (reloads++ === 0) {
			seedLedger(fixture.paths, [
				noopRow(fixture.paths, {
					taskId,
					target: "w1",
					assigner: "m_rev",
					department: "审查部",
				}),
				other,
			]);
		}
	};
	const pendingEntry = {
		taskId,
		target: "w1",
		assigner: "m_rev",
		text: "I6 rework 重建后的交卷正文",
		cancellation: new AbortController(),
	};
	rt.pending.set(taskId, pendingEntry);
	rt.concurrentTasks.add(taskId);
	try {
		expect(
			!readTaskLedger(fixture.paths).has(taskId),
			"前置：reload 那一刻盘上确实没有这行",
		).toBeTruthy();
		rt.delivery.deliverReport(member, {
			kind: "report",
			generation: member.generation ?? 1,
			reportKind: "done",
			escalate: false,
			taskId,
			text: "I6 rework 重建后的交卷正文",
		});
		// (1) The real reload ran, and inside the lock the registered callback really read the rebuilt row and really persisted it.
		expect(
			reloads,
			`必须走过真实 reload：reloads=${reloads}`,
		).toBeGreaterThanOrEqual(1);
		const ledged = readTaskLedger(fixture.paths).get(taskId);
		expect(
			ledged?.state,
			`盘上必须已被登记为 pending_review：${JSON.stringify(ledged)}`,
		).toBe("pending_review");
		expect(
			ledged?.reportedDone,
			`盘上 reportedDone 必须为 true：${JSON.stringify(ledged)}`,
		).toBe(true);
		expect(
			ledged?.lastReportText,
			`盘上 lastReportText 必须为本轮正文：${JSON.stringify(ledged?.lastReportText)}`,
		).toBe("I6 rework 重建后的交卷正文");
		// (2) settled=true: the header says "delivered for acceptance" and not "delivery unrecorded", and the body carries doneHint.
		expect(
			observations.inserts.length,
			`必须恰好一条成员直投：${JSON.stringify(observations.inserts.map((i) => i.name))}`,
		).toBe(1);
		expect(
			observations.announced.length,
			`派活人是 m_rev，不得走 boss 直投：${JSON.stringify(observations.announced)}`,
		).toBe(0);
		// (3) Routed to the in-lock row's assigner (the snapshot lacks this row, so the old logic would use upOf = Lao Zhou).
		expect(
			expectDefined(
				observations.inserts[0],
				"前置：observations.inserts[0] 必须存在",
			).name,
			`必须按锁内行路由给 m_rev：${expectDefined(observations.inserts[0], "前置：observations.inserts[0] 必须存在").name}`,
		).toBe("m_rev");
		const text = expectDefined(
			observations.inserts[0],
			"前置：observations.inserts[0] 必须存在",
		).text;
		expect(text.includes("[report/done"), `仍走 done 头：${text}`).toBeTruthy();
		expect(
			text.includes("submitted for acceptance"),
			`settled=true 时 header 必须写「提交验收」：${text}`,
		).toBeTruthy();
		expect(
			!text.includes("delivery unregistered"),
			`settled=true 时不得出现未登记说明：${text}`,
		).toBeTruthy();
		expect(
			text.includes(`finish_task({ taskId: "${taskId}" })`),
			`settled=true 必须有 doneHint：${text}`,
		).toBeTruthy();
		// The barrier closes on settled alone.
		expect(
			intercepted.length,
			`必须恰好一条屏障参数：${intercepted.length}`,
		).toBe(1);
		expect(
			expectDefined(intercepted[0], "前置：intercepted[0] 必须存在").opts
				?.settlesTask,
			`settled=true 时 settlesTask 必须为 true：${JSON.stringify(expectDefined(intercepted[0], "前置：intercepted[0] 必须存在").opts)}`,
		).toBe(true);
		// (4) pending / concurrent are cleared.
		expect(!rt.pending.has(taskId), "结算后 pending 条目必须被摘").toBeTruthy();
		expect(
			!rt.concurrentTasks.has(taskId),
			"结算后 concurrentTasks 必须删掉该 id",
		).toBeTruthy();
		// (6) No "unrecorded / unsettled" warnings at all.
		expect(
			warnings.length,
			`成功登记时不得有告警：${JSON.stringify(warnings)}`,
		).toBe(0);
		void pendingEntry;
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
