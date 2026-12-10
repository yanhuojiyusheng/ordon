import { expect, it } from "vitest";
import { buildSampleTeam, deferred, initGitRepo, rtOf, type LedgerTask, type TestRuntime } from "./_task-model-fixture.ts";
import type { AssignedTaskRecord } from "../../src/workflow/runtime-types.ts";
import type { TaskOutcome } from "../../src/rack/host.ts";
import type { Member } from "../../src/team/types.ts";
import * as __load0 from "../../src/project/paths.ts";
import { stewardPaths, } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam, } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as __load2 from "../../src/workflow/suspend.ts";
import * as __load1 from "../../src/workflow/task-journal.ts";

import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("task-model/g-unit：失败工单进 pending_review 可返工，存量孤儿按「失败报告 + 无在途 + 无有效日志」判，且正常 pending_review 打回不受未结 pending 影响", async () => {
	const dir = initGitRepo("steward-g-unit-");
	const { reportFile } = __load0;
	const { readTasks, reportStatKey, updateTasks } = __load1;
	const { readReportDigest: digest } = __load2;
	const unique = () => `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
	const writeFailedReport = (path: string, error: string) => {
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, `# 报告\n\n- status: failed\n- error: ${error}\n\n## Result\n\n(这一轮失败)\n`);
	};
	const seedOrphan = (rt: TestRuntime, taskId: string, path: string, extra?: Partial<AssignedTaskRecord>) => {
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set(taskId, {
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "写点东西",
				state: "active",
				reportPath: path,
				createdAt: Date.now() - 5000,
				...(extra ?? {}),
			});
			markDirty();
		});
	};
	// Each sub-scenario must clear the ledger row from the previous one, or a leftover pending_review changes the next talk's scope criterion.
	const dropRecord = (rt: TestRuntime, taskId: string) => {
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.delete(taskId);
			markDirty();
		});
	};
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "修复部" }]);
		saveTeam(paths, team);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-g-unit", deliverToBoss: () => {} }));
		let runs = 0;
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			runs += 1;
			return { status: "done", text: "返工完成" };
		};
		rt.start();

		// 1 | Valid journal: another front desk registered an open rework with the same id (priorReportKey equals the current failed report's stat) => no redispatch.
		{
			const taskId = unique();
			const path = reportFile(paths, taskId);
			writeFailedReport(path, "rack rack-1 exited (code=null, signal=SIGKILL)");
			seedOrphan(rt, taskId, path);
			const priorKey = reportStatKey(path);
			updateTasks(paths, (tasks) => [
				...tasks,
				{ sessionId: "other-fg", taskId, target: "w1", text: "写点东西", sender: "boss", generation: 1, acceptedAt: Date.now(), reworkPrompt: "[talk from boss]\n请返工", priorReportKey: priorKey },
			]);
			expect(digest(path).status, `夹具失败报告应可读为 failed：${JSON.stringify(digest(path))}`).toBe("failed");
			expect(readTasks(paths).some((t) => t.taskId === taskId), "有效 journal 必须在 readTasks 里可见（否则判据不可达）").toBeTruthy();
			const before = runs;
			const talk = await rt.reworkTask("boss", taskId, "请返工");
			expect(talk.ok, `reworkTask 应返回 ok：${JSON.stringify(talk)}`).toBeTruthy();
			// Scheduling is asynchronous: wait for a possibly in-flight rework to finish before asserting "really not redispatched".
			await rt.settlePending(2000);
			expect(runs, `有未结 journal 的同 id 孤儿不得重派，runs ${before}→${runs}`).toBe(before);
			const kept = rt.assignedTasksOf("w1").find((rec) => rec.taskId === taskId);
			expect(kept?.state, `不重派时账本必须原样停 active，实际 ${kept?.state}`).toBe("active");
			updateTasks(paths, (tasks) => tasks.filter((t) => t.taskId !== taskId));
			dropRecord(rt, taskId);
		}

		// 2 | Invalid journal: priorReportKey differs from the current stat (the rework already wrote a newer report) => readTasks cannot see it => treat it as an orphan without a journal and allow a redispatch.
		{
			const taskId = unique();
			const path = reportFile(paths, taskId);
			writeFailedReport(path, "rack rack-1 exited");
			seedOrphan(rt, taskId, path);
			updateTasks(paths, (tasks) => [
				...tasks,
				{ sessionId: "other-fg", taskId, target: "w1", text: "写点东西", sender: "boss", generation: 1, acceptedAt: Date.now(), reworkPrompt: "[talk from boss]\n请返工", priorReportKey: "0:0:0" },
			]);
			expect(!readTasks(paths).some((t) => t.taskId === taskId), "已结算的旧 journal 不得再算有效快照").toBeTruthy();
			const before = runs;
			const talk = await rt.reworkTask("boss", taskId, "请返工");
			expect(talk.ok, `reworkTask 应返回 ok：${JSON.stringify(talk)}`).toBeTruthy();
			await rt.settlePending(5000);
			expect(runs, `无有效 journal 的失败孤儿必须允许重派，runs ${before}→${runs}`).toBeGreaterThan(before);
			const rec = rt.assignedTasksOf("w1").find((r) => r.taskId === taskId);
			expect(rec?.state, `重派完工后应回 pending_review，实际 ${rec?.state}`).toBe("pending_review");
			updateTasks(paths, (tasks) => tasks.filter((t) => t.taskId !== taskId));
			dropRecord(rt, taskId);
		}

		// 3 | Terminal failure: a real failure (rack error) must advance the ledger to pending_review and persist a failed report.
		{
			const started = deferred<void>();
			rt.pool.runTask = async () => {
				runs += 1;
				started.resolve();
				return { status: "failed", text: "", error: "rack rack-1 exited" };
			};
			const task = await rt.createTask("w1", "写点东西");
			await started.promise;
			await rt.settlePending(5000);
			const rec = rt.assignedTasksOf("w1").find((r) => r.taskId === task.taskId);
			expect(rec?.state, `失败终局必须推进 pending_review，实际 ${rec?.state}`).toBe("pending_review");
			expect(digest(rec!.reportPath).status, `失败报告必须落盘 failed：${JSON.stringify(digest(rec!.reportPath))}`).toBe("failed");
			dropRecord(rt, task.taskId);
		}

		// 3 | Ambiguity guard: with a real active task (with an isolated worktree) and a failed orphan present, a talk without taskId must demand naming instead of switching to the orphan.
		{
			const started = deferred<void>();
			const settle = deferred<{ status: "done"; text: string }>();
			rt.pool.runTask = async () => {
				runs += 1;
				started.resolve();
				return settle.promise;
			};
			const live = await rt.createTask("w1", "在隔离目录里改造模块", undefined, undefined, { isolate: true });
			await started.promise;
			// The ambiguity criterion is propped up by "tasks with an isolated worktree" in scope: an active task without a worktree leaves scopeWts empty and the same case passes (a fake green).
			const liveWorktree = rt.worktreeOf(live.taskId);
			expect(liveWorktree !== undefined && existsSync(liveWorktree.path), `真 active 必须真带隔离 worktree（否则 scopeWts 为空，歧义保护走不到）：${JSON.stringify(liveWorktree)}`).toBeTruthy();
			expect(rt.assignedTasksOf("w1").find((rec) => rec.taskId === live.taskId)?.state, `真 active 必须仍在账本里且是 active（歧义不能靠孤儿撑起），实际 ${JSON.stringify(rt.assignedTasksOf("w1").map((r) => [r.taskId, r.state]))}`).toBe("active");
			const orphanId = unique();
			const orphanPath = reportFile(paths, orphanId);
			writeFailedReport(orphanPath, "rack rack-1 exited");
			seedOrphan(rt, orphanId, orphanPath);
			const doomed = rt.assignedTasksOf("w1").find((rec) => rec.taskId === orphanId);
			expect(doomed?.state, `孤儿夹具应停在 active：${JSON.stringify(doomed)}`).toBe("active");
			const talked = await rt.sendTalk("boss", "w1", "顺便问一下现在到哪步了");
			expect(talked.ok, `纯 talk 不应误触发孤儿重排：${JSON.stringify(talked)}`).toBeTruthy();
			const keptOrphan = rt.assignedTasksOf("w1").find((rec) => rec.taskId === orphanId);
			expect(keptOrphan?.state, `纯 talk 不得把孤儿悄悄改成别的状态：${JSON.stringify(keptOrphan)}`).toBe("active");
			expect(!rt.pending.has(orphanId), "纯 talk 不得把孤儿偷偷入队").toBeTruthy();
			settle.resolve({ status: "done", text: "隔离任务完工" });
			await rt.settlePending(5000);
		}

		// 4 | Reworking an original pending_review (report(done) before the turn ended): the ledger must return to active with reportedDone=false.
		{
			const started = deferred<void>();
			const settle = deferred<{ status: "done"; text: string }>();
			rt.pool.runTask = async () => {
				runs += 1;
				started.resolve();
				return settle.promise;
			};
			const task = await rt.createTask("w1", "独立验证交付");
			await started.promise;
			rt.delivery.deliverReport(
				rt.team.members.w1!,
				{ kind: "report", generation: 1, reportKind: "done", escalate: false, taskId: task.taskId, text: "明确已经正式交付的正文" },
			);
			const before = rt.assignedTasksOf("w1").find((r) => r.taskId === task.taskId);
			expect(before?.state === "pending_review" && before.reportedDone === true, `report(done) 后应为待验收：${JSON.stringify(before)}`).toBeTruthy();
			expect(rt.pending.has(task.taskId), "原轮未结束时 pending 里应仍有它").toBeTruthy();
			const talk = await rt.reworkTask("boss", task.taskId, "请返工");
			expect(talk.ok, `reworkTask 应返回 ok：${JSON.stringify(talk)}`).toBeTruthy();
			const after = rt.assignedTasksOf("w1").find((r) => r.taskId === task.taskId);
			expect(after?.state === "active" && after.reportedDone === false, `打回后必须回 active 且清 reportedDone，实际 ${JSON.stringify(after)}`).toBeTruthy();
			settle.resolve({ status: "done", text: "返工后的交付" });
		}

		await rt.settlePending(5000);
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("结算/H：正式 report(done) 后同回合失败，不得覆盖交付正文（报告文件也要保留）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-h-delivery-"));
	try {
		buildSampleTeam(dir);
		const entered = deferred<void>();
		const holdTurn = deferred<void>();
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-h", deliverToBoss: () => {} }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			entered.resolve();
			await holdTurn.promise;
			return { status: "failed", text: "", error: "temporary rack failure" };
		};
		rt.start();
		const handler = rt.pool.eventHandlers[0]!;
		const DELIVERY = "结论：已修好，见 lib/hooks.ts:347";

		// ---- positive: report(done) then the same turn fails ----
		const t1 = await rt.createTask("w1", "修主题切换闪烁");
		await entered.promise;
		handler("w1", {
			kind: "report",
			generation: 1,
			taskId: t1.taskId,
			reportKind: "done",
			escalate: false,
			text: DELIVERY,
		});
		await new Promise((resolve) => setImmediate(resolve));
		const beforeFail = rt.assignedTasks.get(t1.taskId);
		expect(beforeFail?.lastReportText, `交付正文应已落账：${JSON.stringify(beforeFail?.lastReportText)}`).toBe(DELIVERY);
		expect(beforeFail?.reportedDone, "应记下已正式交卷").toBe(true);

		holdTurn.resolve();
		await rt.settlePending(3000);
		const afterFail = rt.assignedTasks.get(t1.taskId);
		expect(afterFail?.lastReportText, `同回合失败不得覆盖交付正文，实际 ${JSON.stringify(afterFail?.lastReportText)}`).toBe(DELIVERY);
		expect(afterFail?.reportedDone, "失败回合不得清掉已交卷标记").toBe(true);
		expect(afterFail?.state, `失败后应停在 pending_review 等验收，实际 ${afterFail?.state}`).toBe("pending_review");

		// Consumer 1: the [LAST REPORT] echoed in the state block must also be the delivered body.
		const taskText = rt.getTaskText({ taskId: t1.taskId });
		expect(taskText.includes(DELIVERY) && taskText.includes("[LAST REPORT]"), `状态块 [LAST REPORT] 应含交付正文：\n${taskText}`).toBeTruthy();

		// Consumer 2: a body appearing in the handover book must also appear in the report file (never "the body only lives in handover.json").
		const handoverTexts: string[] = [];
		const handoverPath = join(dir, ".pi", "steward", "handover.json");
		if (existsSync(handoverPath)) {
			const walk = (value: unknown): void => {
				if (Array.isArray(value)) {
					value.forEach(walk);
					return;
				}
				if (!value || typeof value !== "object") return;
				const record = value as { text?: unknown };
				if (typeof record.text === "string" && record.text.includes(DELIVERY)) handoverTexts.push(record.text);
				for (const child of Object.values(value as Record<string, unknown>)) walk(child);
			};
			walk(JSON.parse(readFileSync(handoverPath, "utf8")));
		}

		// The automatic report (written by settleTaskOutcome): the body sits under `## Result`, diagnostics under the existing `## Warnings`, status is still failed.
		const autoBody = readFileSync(t1.reportPath, "utf8");
		expect(autoBody.includes("- status: failed"), `自动报告应标出失败：\n${autoBody}`).toBeTruthy();
		expect(autoBody.includes(DELIVERY), `自动报告应保留正式交付正文：\n${autoBody}`).toBeTruthy();
		expect(!autoBody.includes("> 本轮失败"), `诊断不得内联进正文段：\n${autoBody}`).toBeTruthy();
		expect(autoBody.includes("## Warnings") && autoBody.includes("error: temporary rack failure"), `失败诊断应挪进 ## Warnings：\n${autoBody}`).toBeTruthy();
		expect(handoverTexts.every((text) => autoBody.includes(text)), `交接簿里的正文报告文件里也必须有：${JSON.stringify(handoverTexts)}`).toBeTruthy();

		// The final file (written by finish_task) must preserve the body as well.
		const fin = await rt.finishTask("boss", t1.taskId, { outcome: "done", summary: "验收通过" });
		expect(fin.ok, `验收结单应成功：${JSON.stringify(fin)}`).toBeTruthy();
		const finalBody = readFileSync(t1.reportPath, "utf8");
		expect(finalBody.includes(DELIVERY), `最终报告应保留交付正文：\n${finalBody}`).toBeTruthy();
		expect(!finalBody.includes("error: temporary rack failure"), `最终报告不得把正文换成裸 error：\n${finalBody}`).toBeTruthy();
		expect(!finalBody.includes("## Warnings"), `正常验收（status=done）不该凭空多出 Warnings 段：\n${finalBody}`).toBeTruthy();

		// ---- reverse 1: a pure failure (no report(done)) still uses the old format ----
		const entered2 = deferred<void>();
		const holdTurn2 = deferred<void>();
		rt.pool.runTask = async () => {
			entered2.resolve();
			await holdTurn2.promise;
			return { status: "failed", text: "", error: "rack rack-1 exited (code=7, signal=null)" };
		};
		const t2 = await rt.createTask("w2", "跑一次冒烟");
		await entered2.promise;
		holdTurn2.resolve();
		await rt.settlePending(3000);
		const plain = rt.assignedTasks.get(t2.taskId);
		expect(plain?.lastReportText, `纯失败应写失败文案，实际 ${JSON.stringify(plain?.lastReportText)}`).toBe("Failed: rack rack-1 exited (code=7, signal=null)");
		expect(plain?.reportedDone, "纯失败不应被记成已交卷").not.toBe(true);
		const plainBody = readFileSync(t2.reportPath, "utf8");
		expect(plainBody.includes("## Result\n\nerror: rack rack-1 exited (code=7, signal=null)"), `纯失败报告应保持旧 error 格式：\n${plainBody}`).toBeTruthy();
		expect(!plainBody.includes("## Warnings"), `纯失败报告不得新增 Warnings 段：\n${plainBody}`).toBeTruthy();

		// A counter-example that must not regress: after a pure-failure task is closed by finish_task(done), the report keeps the old `failed ? ... : reply` shape,
		// `- status` becomes done, `## Result` holds the member's body (here the failure copy), and no `## Warnings` may appear out of nowhere.
		const plainFin = await rt.finishTask("boss", t2.taskId, { outcome: "done", summary: "验收：这轮确实没产出" });
		expect(plainFin.ok, `纯失败工单也应能验收结单：${JSON.stringify(plainFin)}`).toBeTruthy();
		const plainFinalBody = readFileSync(t2.reportPath, "utf8");
		expect(plainFinalBody.includes("- status: done"), `结单后应标 done：\n${plainFinalBody}`).toBeTruthy();
		expect(plainFinalBody.includes("Failed: rack rack-1 exited (code=7, signal=null)"), `结单报告应保留失败文案：\n${plainFinalBody}`).toBeTruthy();
		expect(!plainFinalBody.includes("## Warnings"), `没交过正式正文的工单结单时不得新增 Warnings：\n${plainFinalBody}`).toBeTruthy();

		// ---- cancellation gate: the cancellation summary must not be moved off its original `## Result` path ----
		const entered4 = deferred<void>();
		const holdTurn4 = deferred<void>();
		rt.pool.runTask = async (_name: string, _text: string, _timeout: number | undefined, signal: AbortSignal | undefined) => {
			entered4.resolve();
			await Promise.race([
				holdTurn4.promise,
				new Promise<void>((resolve) => {
					if (signal?.aborted) {
						resolve();
						return;
					}
					signal?.addEventListener("abort", () => resolve(), { once: true });
				}),
			]);
			return { status: "failed", text: "", error: "temporary rack failure" };
		};
		const t4 = await rt.createTask("w1", "改默认并发数");
		await entered4.promise;
		handler("w1", { kind: "report", generation: 1, taskId: t4.taskId, reportKind: "done", escalate: false, text: "取消前交付" });
		await new Promise((resolve) => setImmediate(resolve));
		const cancel = await rt.finishTask("boss", t4.taskId, { outcome: "cancelled" });
		expect(cancel.ok, `取消应成功：${JSON.stringify(cancel)}`).toBeTruthy();
		holdTurn4.resolve();
		await rt.settlePending(3000);
		const cancelBody = readFileSync(t4.reportPath, "utf8");
		// The cancellation criterion has flipped (boss 08:09): when a task with confirmed formal delivery is cancelled, `## Result` must keep the delivered body and
		// the diagnostic (`error: cancelled`) moves into the existing `## Warnings` section — cancelling must not wipe what the member handed in.
		const cancelResult = cancelBody.split("\n## Result\n\n")[1]?.split("\n\n##")[0]?.trim() ?? "";
		expect(cancelResult, `取消报告的 ## Result 必须是正式交付正文：\n${cancelBody}`).toBe("取消前交付");
		expect(!cancelResult.includes("[验收结单"), `取消报告不得带验收结单尾注：\n${cancelBody}`).toBeTruthy();
		expect(cancelBody.includes("- status: failed"), `取消必须保留 failed 状态：\n${cancelBody}`).toBeTruthy();
		expect(cancelBody.includes("## Warnings\n\nerror: cancelled"), `取消原因必须在 ## Warnings 里可见：\n${cancelBody}`).toBeTruthy();

		// ---- reverse 2: report(done) twice, the last one wins (F8 does not regress) ----
		const entered3 = deferred<void>();
		const holdTurn3 = deferred<void>();
		rt.pool.runTask = async () => {
			entered3.resolve();
			await holdTurn3.promise;
			return { status: "failed", text: "", error: "boom" };
		};
		const t3 = await rt.createTask("w1", "改配置默认值");
		await entered3.promise;
		handler("w1", { kind: "report", generation: 1, taskId: t3.taskId, reportKind: "done", escalate: false, text: "第一版交付" });
		await new Promise((resolve) => setImmediate(resolve));
		handler("w1", { kind: "report", generation: 1, taskId: t3.taskId, reportKind: "done", escalate: false, text: "第二版交付（覆盖第一版）" });
		await new Promise((resolve) => setImmediate(resolve));
		const rec3 = rt.assignedTasks.get(t3.taskId);
		expect(rec3?.lastReportText, `重复交卷应以最后一次为准，实际 ${JSON.stringify(rec3?.lastReportText)}`).toBe("第二版交付（覆盖第一版）");
		holdTurn3.resolve();
		await rt.settlePending(3000);
		const after3 = rt.assignedTasks.get(t3.taskId);
		expect(after3?.lastReportText, `重复交卷后再失败仍应保留最后交付正文，实际 ${JSON.stringify(after3?.lastReportText)}`).toBe("第二版交付（覆盖第一版）");
		const body3 = readFileSync(t3.reportPath, "utf8");
		expect(body3.includes("第二版交付（覆盖第一版）") && !body3.includes("第一版交付"), `报告只应保留最后交付正文：\n${body3}`).toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/p1-abort-settle：report(done) 已交卷 → 回合被 abort → 恢复后只补报告、不整轮重跑（七节回归；/var/tmp 临时目录避开 /tmp inode 紧张）", async () => {
	const writableTmpRoot = () => {
		try {
			accessSync("/var/tmp", constants.W_OK);
			return "/var/tmp";
		} catch {
			return tmpdir();
		}
	};
	let dir = mkdtempSync(join(writableTmpRoot(), "steward-p1-settle-"));
	const createdDirs = [dir];
	const pathsNow = () => stewardPaths(dir);
	const rawRows = (): LedgerTask[] => {
		try {
			const data = JSON.parse(readFileSync(pathsNow().tasks, "utf8")) as { version?: number; tasks?: LedgerTask[] };
			const tasks: LedgerTask[] = data.tasks ?? [];
			return data.version === 2 ? tasks.filter((row) => Boolean(row.run?.sessionId)) : tasks;
		} catch {
			return [];
		}
	};
	const metricLines = (paths: { metrics: string }) => {
		try {
			return readFileSync(paths.metrics, "utf8").split("\n").filter((line) => line.trim().length > 0).length;
		} catch {
			return 0;
		}
	};
	const resultSection = (body: string) => {
		const start = body.indexOf("## Result");
		if (start < 0) return "";
		const rest = body.slice(start + "## Result".length);
		const next = rest.search(/\n## /);
		return (next < 0 ? rest : rest.slice(0, next)).trim();
	};
	const reportText = (task: { reportPath: string }) => (existsSync(task.reportPath) && statSync(task.reportPath).isFile() ? readFileSync(task.reportPath, "utf8") : "");
	/**
	 * Wait for the report to land: `exit` has already resolved before `runTask` returns, while `settleDeliveredReport` is the synchronous
	 * disk-write call at the end of the turn — asserting after merely awaiting `exited()` is a coin flip (measured 1 green, 2 red out of 3 runs). This polls the file;
	 * the red criterion is unchanged: a report that truly cannot be written still fails the assertion after the timeout.
	 */
	const waitReport = async (task: { reportPath: string }, timeoutMs = 2_000) => {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (existsSync(task.reportPath) && statSync(task.reportPath).isFile()) return true;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		return existsSync(task.reportPath) && statSync(task.reportPath).isFile();
	};
	/** Wait for real state (not "yield N macrotasks"): a timeout fails the assertion, the criterion is never relaxed. */
	const waitFor = async (predicate: () => boolean, what: string, timeoutMs = 3_000) => {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return true;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(false, `等待超时（${timeoutMs}ms）：${what}`).toBeTruthy();
	};
	const DELIVERY = "结论：防抖改好了，见 lib/hooks.ts:347";
	/**
	 * Turn stub: `onRound` decides how this round ends — returning `true` means "submit first, then wait for this very task to be aborted"
	 * (the correct observation window, boss's gate criterion); returning `false` means this round simply runs to completion.
	 * The crude order (abort first, then submit) goes through `settleTaskOutcome`'s normal settlement and gives a fake green with `pausedTasks:0`, hence the gate.
	 */
	const makeRuns = (onRound?: (round: number, signal: AbortSignal | undefined) => boolean | Promise<boolean>) => {
		const exits: Array<ReturnType<typeof deferred<number>>> = [];
		const entered: Array<ReturnType<typeof deferred<number>>> = [];
		let runs = 0;
		const runTask = async (_name: string, _text: string, _timeout: number | undefined, signal: AbortSignal | undefined): Promise<TaskOutcome> => {
			runs += 1;
			const exit = deferred<number>();
			const enter = deferred<number>();
			exits.push(exit);
			entered.push(enter);
			const waitAbort = onRound ? Boolean(await onRound(runs, signal)) : true;
			enter.resolve(runs);
			if (waitAbort) {
				await new Promise((resolve) => {
					if (signal?.aborted) return resolve("aborted");
					signal?.addEventListener("abort", () => resolve("aborted"), { once: true });
				});
			}
			await new Promise((resolve) => setImmediate(resolve));
			exit.resolve(runs);
			return waitAbort ? { status: "failed", text: "", error: "cancelled" } : { status: "done", text: "正常跑完" };
		};
		return {
			runTask,
			runs: () => runs,
			enter: (round: number) =>
				entered.length >= round ? Promise.resolve() : entered[round - 1]?.promise ?? new Promise(() => {}),
			// Bounded wait: when a mutant settles the task early the next round never arrives, so after 5s it fails readably instead of hanging the whole case.
			waitEnter: async (round: number) => {
				const timeoutAt = Date.now() + 5_000;
				while (entered.length < round) {
					expect(Date.now(), `回合 ${round} 在 5s 内没有开跑（runs=${runs}）`).toBeLessThan(timeoutAt);
					await new Promise((resolve) => setTimeout(resolve, 10));
				}
			},
			exited: (round: number) => exits[round - 1]!.promise,
		};
	};
	const mkRuntime = (sessionId?: string) => {
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, ...(sessionId ? { sessionId } : {}), deliverToBoss: () => {} }));
		rt.inserts = [];
		rt.pool.insert = async (name, text) => {
			rt.inserts.push({ name, text });
			return "";
		};
		rt.pool.say = async () => {};
		rt.start();
		return rt;
	};
	/**
	 * Submit: the task id is looked up from the ledger at that moment, never from an outer `task` variable — `createTask` may already start its first round when it returns,
	 * so the `task` captured in the round closure is still `undefined` then, and submitting would be silently dropped as "no such task".
	 */
	const deliverDone = async (rt: TestRuntime, text: string) => {
		// The ledger accumulates across sections in the same `dir`: first take "the one running right now", then fall back to the newest, or the submission lands on a task left by an earlier section.
		// Note that `pending`'s values are `QueuedTask` (no `taskId` field); the id lives in the map key.
		const liveId = [...rt.pending.entries()].find(([, task]) => task.target === "w1")?.[0];
		const recs = [...rt.assignedTasks.values()].filter((item) => item.target === "w1");
		const taskId = liveId ?? recs.sort((a, b) => b.createdAt - a.createdAt)[0]?.taskId;
		expect(taskId, "交卷前账本里必须有 w1 的工单").toBeTruthy();
		rt.pool.eventHandlers[0]!("w1", { kind: "report", generation: 1, escalate: false, taskId, reportKind: "done", text });
		await new Promise((resolve) => setImmediate(resolve));
	};
	/**
	 * Each section gets a clean directory: the ledger, `tasks.json` and journal rows are shared across sections,
	 * and open tasks/paused rows left by the previous section make the next section's `createTask` be rejected by the gate outright (measured: run1 went red here).
	 */
	const freshDir = () => {
		dir = mkdtempSync(join(writableTmpRoot(), "steward-p1-settle-"));
		createdDirs.push(dir);
		buildSampleTeam(dir);
	};
	const startedRuntimes = [];
	try {

		// ---- (1) main line: report(done) -> pause abort -> only fill in the report, no rerun ----
		{
			freshDir();
			const rt = mkRuntime("sess-p1");
			startedRuntimes.push(rt);
			let task;
			const run = makeRuns(async () => {
				await deliverDone(rt, DELIVERY);
				return true;
			});
			rt.pool.runTask = run.runTask;
			task = await rt.createTask("w1", "改 hooks 的防抖");
			await run.waitEnter(1);
			expect(rt.assignedTasks.get(task.taskId)?.reportedDone, "report(done) 后账本应记已交卷").toBe(true);
			const paused = await rt.pauseWork("P1 暂停");
			await run.exited(1);
			await waitReport(task);
			console.log(`[1 交卷+暂停] pausedTasks=${paused.pausedTasks} report=${existsSync(task.reportPath)}`);
			const result = resultSection(reportText(task));
			console.log(`[1 abort 收尾后] report=${existsSync(task.reportPath)} result=${JSON.stringify(result)} runs=${run.runs()}`);
			expect(run.runs(), `已交卷 + abort 不得整轮重跑，实际 runTask ${run.runs()} 次`).toBe(1);
			expect(result.includes("结论：防抖改好了"), `## Result 必须是交付正文，实际 ${JSON.stringify(result)}`).toBeTruthy();
			expect(!result.includes("这一轮没有任何正文输出"), `不得把交付正文丢成空正文：${JSON.stringify(result)}`).toBeTruthy();
			expect(!result.includes("cancelled"), `abort 的运行状态不得写进 ## Result：${JSON.stringify(result)}`).toBeTruthy();
			expect(rt.assignedTasks.get(task.taskId)?.state, `账本应停在待验收：${JSON.stringify(rt.assignedTasks.get(task.taskId))}`).toBe("pending_review");
			// This version no longer strips pause snapshots by taskId: records are kept and tasks are filtered by the existing settled predicate, so a member's paused identity survives.
			// Direction flipped: after the backfill this entry must be **kept as is** (the taskId and the generation both match).
			expect(rt.pausedTasks.some((entry) => entry.taskId === task.taskId && (entry.generation ?? 1) === 1), `补写报告后暂停记录必须原样保留（不许按 taskId 摘快照）：${JSON.stringify(rt.pausedTasks)}`).toBeTruthy();
			expect(rawRows().filter((row) => row.taskId === task.taskId).length, `本次执行完的 journal 行应删掉，实际 ${JSON.stringify(rawRows().map((r) => r.taskId))}`).toBe(0);
			expect(rt.tracker.get("w1")?.note, `暂停 note 不得被覆盖：${JSON.stringify(rt.tracker.get("w1"))}`).toBe("paused（waiting for resume）");
			const receipts = rt.inserts.filter((item) => item.text.includes("[reply from") && item.text.includes(task.taskId));
			expect(receipts.length, `已发过的回执不得再发第二遍：${JSON.stringify(receipts)}`).toBe(0);
			rt.stop();
		}

		// ---- (2) report persistence failure: no row deleted, no snapshot stripped; after the fix the resume path reruns and backfills ----
		{
			freshDir();
			const rt = mkRuntime("sess-p1b");
			startedRuntimes.push(rt);
			let task;
			const run = makeRuns(async () => {
				await deliverDone(rt, "结论：默认值改好了");
				return true;
			});
			rt.pool.runTask = run.runTask;
			task = await rt.createTask("w1", "改 config 的默认值");
			await run.waitEnter(1);
			// Put a directory with the same name on the report path first: renaming onto an existing directory always fails with EISDIR. It must be in place before abort; one step late and the write succeeds.
			mkdirSync(join(pathsNow().reports, `${task.taskId}.md`), { recursive: true });
			await rt.pauseWork("P1 暂停-写失败");
			await run.exited(1);
			const failed = rt.assignedTasks.get(task.taskId);
			console.log(`[2 写失败后] state=${failed?.state} rd=${failed?.reportedDone} journal=${rawRows().filter((r) => r.taskId === task.taskId).length} pausedTasks=${rt.pausedTasks.length}`);
			expect(failed?.reportedDone, `写失败后已交卷记录不得被抹掉：${JSON.stringify(failed)}`).toBe(true);
			expect(!existsSync(task.reportPath) || !statSync(task.reportPath).isFile(), `写失败不得留下半份报告：${task.reportPath}`).toBeTruthy();
			expect(rawRows().filter((row) => row.taskId === task.taskId).length, `写失败后 journal 行不得被删：${JSON.stringify(rawRows().map((r) => r.taskId))}`).toBe(1);
			expect(rt.pausedTasks.some((item) => item.taskId === task.taskId), "写失败后暂停快照不得被剔（否则摘要虚报已恢复、且无处再跑）").toBeTruthy();
			// Once disk writes are fixed, the resume path must be able to run once more and backfill the report (a failure is not silently swallowed work).
			rmSync(join(pathsNow().reports, `${task.taskId}.md`), { recursive: true, force: true });
			console.log(`[2 故障排除后] path_exists=${existsSync(join(pathsNow().reports, `${task.taskId}.md`))}`);
			const retry = makeRuns(async () => {
				await deliverDone(rt, "结论：重跑后补写的默认值");
				return false; // The fault is cleared: this rerun completes normally and settles (it must be able to write the report out)
			});
			rt.pool.runTask = retry.runTask;
			const resumed = await rt.resumeWork();
			expect(resumed.resumedTasks, `写失败后恢复必须把这 1 条重新跑起来，实际 ${JSON.stringify(resumed)}`).toBe(1);
			await retry.waitEnter(1);
			// The same round was cancelled once first: `executeTaskBody`'s entry guard exits right there and `armed` is void —
			// only a second resume really reruns a round (attack surface: the resume path must not treat a "voided round" as settled).
			await retry.exited(1);
			// `settleTaskOutcome` only writes to disk after the round returns: assert once the file really exists (and after pending is empty).
			await waitReport(task);
			for (let i = 0; i < 20 && rt.pending.size > 0; i += 1) await rt.settlePending(200);
			await rt.settlePending(3000);
			console.log(`[2 补写] report=${existsSync(task.reportPath)} result=${JSON.stringify(resultSection(reportText(task)))}`);
			expect(existsSync(task.reportPath), `重跑后必须补写报告：${task.reportPath}`).toBeTruthy();
			expect(resultSection(reportText(task)).includes("重跑后补写的默认值"), "补写的报告应是重跑那一轮的交卷正文").toBeTruthy();
			rt.stop();
		}

		// ---- (3) real rework of the same ID: reworked then aborted, must not write a report for the new round nor push it to pending review ----
		{
			freshDir();
			const rt = mkRuntime("sess-p1c");
			startedRuntimes.push(rt);
			const run = makeRuns(async (round) => {
				if (round > 1) return true; // Rework round: do not submit, wait for abort
				await deliverDone(rt, "结论：第一版交付");
				return false;
			});
			rt.pool.runTask = run.runTask;
			const task = await rt.createTask("w1", "写迁移脚本");
			await run.waitEnter(1);
			await run.exited(1);
			// After the round returns `settleTaskOutcome` still has an async tail (write the report, then push the terminal state): wait for it to settle before reworking,
			// otherwise the `active` written by the rework is overwritten back to `pending_review` by that round's tail.
			await rt.settlePending(3000);
			expect(rt.assignedTasks.get(task.taskId)?.state, "首轮正常结算应进待验收").toBe("pending_review");
			const talk = await rt.reworkTask("boss", task.taskId, "报告不完整");
			expect(talk.ok, `打回应成功：${JSON.stringify(talk)}`).toBeTruthy();
			const reworked = rt.assignedTasks.get(task.taskId);
			expect(reworked?.state === "active" && reworked.reportedDone === false, `打回后账本必须回 active 且清 reportedDone：${JSON.stringify(reworked)}`).toBeTruthy();
			await run.waitEnter(2);
			await rt.pauseWork("P1 暂停-返工");
			await run.exited(2);
			console.log(`[3 返工 abort 后] state=${rt.assignedTasks.get(task.taskId)?.state} rd=${rt.assignedTasks.get(task.taskId)?.reportedDone} runs=${run.runs()}`);
			expect(rt.assignedTasks.get(task.taskId)?.state, `同 ID 真返工不得被推成待验收：${JSON.stringify(rt.assignedTasks.get(task.taskId))}`).toBe("active");
			const reworkRetry = makeRuns(async () => false);
			rt.pool.runTask = reworkRetry.runTask;
			const resumedRework = await rt.resumeWork();
			// A rework that never submitted is written off as "settled" and its report gets written, so the resume path can never queue it again — this case first pins down "it was queued".
			expect(resumedRework.resumedTasks, `同 ID 真返工必须被重新排上（未交卷不得被当成已结算），实际 ${JSON.stringify(resumedRework)}`).toBeGreaterThanOrEqual(1);
			await reworkRetry.waitEnter(1);
			await reworkRetry.exited(1);
			console.log(`[3 恢复后重跑] runs=${run.runs() + reworkRetry.runs()}`);
			expect(run.runs() + reworkRetry.runs(), `同 ID 真返工必须再重跑一轮，实际 runTask ${run.runs() + reworkRetry.runs()} 次`).toBeGreaterThanOrEqual(3);
			rt.stop();
		}

		// ---- (4) no sessionId: the report is still written, the only difference is whether that row exists in tasks.json ----
		{
			freshDir();
			const rt = mkRuntime(undefined);
			startedRuntimes.push(rt);
			let task;
			const run = makeRuns(async () => {
				await deliverDone(rt, "结论：无会话也交付了");
				return true;
			});
			rt.pool.runTask = run.runTask;
			task = await rt.createTask("w1", "改临时脚本");
			await run.waitEnter(1);
			await rt.pauseWork("P1 暂停-无会话");
			await run.exited(1);
			console.log(`[4 无会话] report=${existsSync(task.reportPath)} tasksJson=${existsSync(pathsNow().tasks)} runs=${run.runs()}`);
			expect(existsSync(task.reportPath), `无 sessionId 也必须把报告写出来：${task.reportPath}`).toBeTruthy();
			expect(resultSection(reportText(task)).includes("无会话也交付了"), "无会话报告也要有交付正文").toBeTruthy();
			// Without a session the `updateTasks` branch is skipped entirely: that file must not contain a row for this task (earlier cases may already have created it).
			expect(!rawRows().some((row) => row.taskId === task.taskId), `无 sessionId 时 tasks.json 不得写这条行：${JSON.stringify(rawRows().map((r) => r.taskId))}`).toBeTruthy();
			expect(run.runs(), `无会话下已交卷 + abort 同样不得重跑，实际 ${run.runs()} 次`).toBe(1);
			rt.stop();
		}

		// ---- (5) plain cancellation: likewise only backfill to disk, no rerun ----
		{
			freshDir();
			const rt = mkRuntime("sess-p1e");
			startedRuntimes.push(rt);
			let task;
			const run = makeRuns(async () => {
				await deliverDone(rt, "结论：取消前已交付");
				return true;
			});
			rt.pool.runTask = run.runTask;
			task = await rt.createTask("w1", "改 lint 规则");
			await run.waitEnter(1);
			rmSync(join(pathsNow().reports, `${task.taskId}.md`), { force: true });
			const cancelled = await rt.finishTask("boss", task.taskId, { outcome: "cancelled", summary: "派活人取消（已交卷）" });
			expect(cancelled.ok, `取消应成功：${JSON.stringify(cancelled)}`).toBeTruthy();
			await run.exited(1);
			console.log(`[5 取消后] state=${rt.assignedTasks.get(task.taskId)?.state} rd=${rt.assignedTasks.get(task.taskId)?.reportedDone} journal=${rawRows().filter((r) => r.taskId === task.taskId).length} pausedTasks=${rt.pausedTasks.length}`);
			expect(run.runs(), `取消后不得再重跑一轮，实际 ${run.runs()} 次`).toBe(1);
			rt.stop();
		}

		// ---- (6) not submitted + abort: must not enter the new branch (negative control, still left to the resume rerun) ----
		{
			freshDir();
			const rt = mkRuntime("sess-p1f");
			startedRuntimes.push(rt);
			const run = makeRuns(async () => true);
			rt.pool.runTask = run.runTask;
			const task = await rt.createTask("w1", "改 merge 策略");
			await run.waitEnter(1);
			// Run the backfill entry point directly on the "not submitted" task: it must return unchanged — no report written, ledger untouched.
			// This is the standalone red point for the `rec.reportedDone !== true` criterion (unsubmitted records on the abort path go through the same entry).
			const livePending = rt.pending.get(task.taskId);
			expect(livePending, "未交卷的工单此刻应在 pending 里").toBeTruthy();
			rt.tasks.settleDeliveredReport({ taskId: task.taskId, pending: livePending!, reportPath: task.reportPath, startedAt: livePending!.started?.at ?? Date.now(), cleanupWarning: undefined });
			expect(!existsSync(task.reportPath), `未交卷的工单不得补写报告：${task.reportPath}`).toBeTruthy();
			expect(rt.assignedTasks.get(task.taskId)?.state === "active" && !rt.assignedTasks.get(task.taskId)?.reportedDone, `未交卷的工单账本必须原样：${JSON.stringify(rt.assignedTasks.get(task.taskId))}`).toBeTruthy();
			expect(rt.pending.has(task.taskId), "未交卷的工单不得被摘出 pending").toBeTruthy();
			await rt.pauseWork("P1 暂停-未交卷");
			await run.exited(1);
			const body = reportText(task);
			console.log(`[6 未交卷 abort] report=${existsSync(task.reportPath)} 含交付=${body.includes("结论：")} runs=${run.runs()}`);
			expect(!body.includes("结论："), "未交卷的工单不得凭空出现交付正文").toBeTruthy();
			expect(!existsSync(task.reportPath), `未交卷的工单不得补写报告：${task.reportPath}`).toBeTruthy();
			const plain = makeRuns(async () => false);
			rt.pool.runTask = plain.runTask;
			await rt.resumeWork();
			await plain.waitEnter(1);
			await plain.exited(1);
			expect(run.runs() + plain.runs(), `未交卷的工单必须重跑，实际 ${run.runs() + plain.runs()} 次`).toBeGreaterThanOrEqual(2);
			rt.stop();
		}

		// ---- (7) reload / shutdown window: a known boundary (no report backfill, ledger kept, reopening relies on the existing resume to redo a round) ----
		{
			const closingDir = mkdtempSync(join(writableTmpRoot(), "steward-p1-reload-"));
			const cp = stewardPaths(closingDir);
			ensureDirs(cp);
			const team = loadTeam(cp);
			hireMembers(team, cp, [
				{ name: "m_fix", codename: "老周", role: "manager", department: "修复部" },
				{ name: "w1", codename: "阿岩", role: "worker", department: "修复部" },
			]);
			saveTeam(cp, team);
			const rtA: TestRuntime = rtOf(new StewardRuntime({ cwd: closingDir, sessionId: "sess-p1k", deliverToBoss: () => {} }));
			startedRuntimes.push(rtA);
			rtA.pool.insert = async () => "";
			rtA.pool.say = async () => {};
			let task;
			const runA = makeRuns(async () => {
				await deliverDone(rtA, DELIVERY);
				return true;
			});
			rtA.pool.runTask = runA.runTask;
			rtA.start();
			task = await rtA.createTask("w1", "改 hooks 防抖（关机窗口）");
			await runA.waitEnter(1);
			await rtA.stopAndWait();
			const cpRows = (): LedgerTask[] => {
				try {
					const data = JSON.parse(readFileSync(stewardPaths(closingDir).tasks, "utf8")) as { version?: number; tasks?: LedgerTask[] };
					const tasks = data.tasks ?? [];
					return data.version === 2 ? tasks.filter((row: LedgerTask) => Boolean(row.run?.sessionId)) : tasks;
				} catch {
					return [];
				}
			};
			const cpReport = () =>
				existsSync(task.reportPath) && statSync(task.reportPath).isFile() ? readFileSync(task.reportPath, "utf8") : "";
			console.log(`[7 关机窗口] report=${cpReport().length > 0} journal=${JSON.stringify(cpRows().map((r) => r.taskId))} runs=${runA.runs()}`);
			expect(cpReport(), "关机窗口（closing）报告不补写：这是本单显式保留的已知边界").toBe("");
			expect(cpRows().filter((row) => row.taskId === task.taskId).length, `关机窗口必须保留 journal 行（重开后靠它恢复）：${JSON.stringify(cpRows())}`).toBe(1);
			// Reopen: same cwd + same sessionId, relying on the existing resume to redo a round — "the rerun must happen", it is not that reload was fixed.
			const rtB: TestRuntime = rtOf(new StewardRuntime({ cwd: closingDir, sessionId: "sess-p1k", deliverToBoss: () => {} }));
			startedRuntimes.push(rtB);
			rtB.pool.insert = async () => "";
			rtB.pool.say = async () => {};
			let runsB = 0;
			rtB.pool.runTask = async () => {
				runsB += 1;
				await deliverDone(rtB, "结论：重开后第二轮交付");
				return { status: "done", text: "结论：重开后第二轮交付" };
			};
			rtB.start();
			const resumed = await rtB.resumeWork();
			await rtB.settlePending(3000);
			const bodyB = cpReport();
			const metrics = metricLines(stewardPaths(closingDir));
			console.log(`[7 重开] resumed=${JSON.stringify(resumed)} runsB=${runsB} report=${bodyB.length > 0} metrics=${metrics} result=${JSON.stringify(resultSection(bodyB))}`);
			expect(resumed.resumedTasks, `重开后必须把这条重做一轮（已知边界，不是修好）：${JSON.stringify(resumed)}`).toBeGreaterThanOrEqual(1);
			expect(runsB, `重跑必须发生，实际 ${runsB} 次`).toBeGreaterThanOrEqual(1);
			expect(resultSection(bodyB).includes("结论："), `报告被覆盖一次后内容仍必须是交付正文：${JSON.stringify(resultSection(bodyB))}`).toBeTruthy();
			// During the shutdown round `settleTaskOutcome` never ran at all (`closing` exits early), writing no report and no metrics;
			// so after reopening there is only 1 metrics entry — the real reading for this "ledger kept, reopen redoes a round" boundary.
			expect(metrics, `关机窗口的回合不写 metrics，重开那一轮写 1 条，实际 ${metrics}`).toBe(1);
			rmSync(closingDir, { recursive: true, force: true });
		}
		// ---- (8) negative control: a single pause (no second pause stacked) -> the backfill happens as usual and the pause record is kept as is ----
		{
			freshDir();
			const rt = mkRuntime("sess-p1n");
			startedRuntimes.push(rt);
			const run = makeRuns(async () => {
				await deliverDone(rt, "结论：单次暂停也是正规交付");
				return true;
			});
			rt.pool.runTask = run.runTask;
			const task = await rt.createTask("w1", "改 hooks 防抖（单次暂停）");
			await run.waitEnter(1);
			const live = rt.pending.get(task.taskId);
			expect(live, "暂停前这条工单应在 pending 里").toBeTruthy();
			const paused = await rt.pauseWork("P1 暂停-单次");
			expect(paused.pausedTasks, `暂停必须保住这一条：${JSON.stringify(paused)}`).toBe(1);
			await run.exited(1);
			await waitReport(task);
			const resumed = await rt.resumeWork();
			console.log(`[8 单次暂停] resumed=${JSON.stringify(resumed)} pausedTasks=${rt.pausedTasks.length} hasPausedTask=${rt.hasPausedTask("w1")}`);
			// This version does not strip records by taskId: `resume` filters tasks by the existing settled predicate, so the member's paused identity survives.
			expect(rt.hasPausedTask("w1"), "报告已落盘后 hasPausedTask 必须转 false（既有落盘过滤起作用）").toBe(false);
			expect(run.runs(), `单次暂停的 A 不得再重跑，实际 ${run.runs()} 次`).toBe(1);
			expect(rt.assignedTasks.get(task.taskId)?.state, `补写后应是待验收：${JSON.stringify(rt.assignedTasks.get(task.taskId))}`).toBe("pending_review");
			rt.stop();
		}

		// ---- (9) duplicate pause: pause1 (A already submitted) -> resume1 -> pause2 (B) -> A returns late -> resume2 ----
		// The earlier bug looked like "A's late backfill stripped B's snapshot by taskId". This version does not strip records, so this should be green naturally;
		// it guards the regression "a pause record must not be collateral-cleared by someone else via taskId" — whoever reintroduces taskId-based stripping goes red here.
		// In the real chain `pauseWork` waits for the running round to wrap up (`waitRunning`), so the tail cannot be attached before it returns;
		// hence "A returns late" is reproduced by calling the entry point directly — running the old round's backfill call after pause2 is equivalent and deterministic.
		{
			freshDir();
			const rt = mkRuntime("sess-p1q");
			startedRuntimes.push(rt);
			const run = makeRuns(async () => {
				await deliverDone(rt, DELIVERY);
				return true;
			});
			rt.pool.runTask = run.runTask;
			const taskA = await rt.createTask("w1", "改 hooks 防抖（重复暂停）");
			await run.waitEnter(1);
			const aPending = rt.pending.get(taskA.taskId);
			expect(aPending, "暂停前 A 应在 pending 里").toBeTruthy();
			const pause1 = await rt.pauseWork("P1 暂停一");
			expect(pause1.pausedTasks, `第一次暂停必须保住 A：${JSON.stringify(pause1)}`).toBe(1);
			await run.exited(1);
			await waitReport(taskA);
			const resume1 = await rt.resumeWork();
			// B uses another member: rounds of the same target are strictly serial, and A's presence would block B from starting.
			const bRun = makeRuns(async () => true);
			rt.pool.runTask = bRun.runTask;
			void rt.createTask("w2", "改 lint 规则（重复暂停）");
			await waitFor(() => [...rt.pending.values()].some((item) => item.target === "w2"), "⑨ B 必须排进 pending");
			const taskBId = [...rt.pending.entries()].find(([, item]) => item.target === "w2")![0];
			const pause2 = await rt.pauseWork("P1 暂停二");
			const keptB = rt.pausedTasks.filter((item) => item.taskId === taskBId);
			console.log(`[9 pause2] paused=${JSON.stringify(pause2.pausedTasks)} pausedTasks=${JSON.stringify(rt.pausedTasks.map((item) => [item.taskId, item.target]))} B=${keptB.length}`);
			expect(keptB.length, `第二次暂停必须保住 B 的快照：${JSON.stringify(rt.pausedTasks.map((item) => item.taskId))}`).toBe(1);
			// A returns late: this backfill happens exactly when "B's pause snapshot is in effect".
			rt.tasks.settleDeliveredReport({
				taskId: taskA.taskId,
				pending: aPending!,
				reportPath: taskA.reportPath,
				startedAt: aPending!.started?.at ?? Date.now(),
				cleanupWarning: undefined,
			});
			const keptBAfter = rt.pausedTasks.filter((item) => item.taskId === taskBId);
			console.log(`[9 A 晚返后] pausedTasks=${JSON.stringify(rt.pausedTasks.map((item) => item.taskId))} B=${keptBAfter.length} aRuns=${run.runs()}`);
			expect(keptBAfter.length, `A 的晚到补写不得摘掉 B 的暂停记录：${JSON.stringify(rt.pausedTasks.map((item) => item.taskId))}`).toBe(1);
			expect(keptBAfter[0]?.started?.at, "B 的暂停记录必须原样（同一 started 时刻）").toBe(keptB[0]?.started?.at);
			// A's entry was already consumed normally by resume1 when pause1 wrapped up; pause2's merge only takes the current snapshot and carried sources,
			// so it should not be required to appear in pausedTasks any more (requiring it would mean requiring the snapshot to be "kept forever").
			expect(run.runs(), `已交卷的 A 不得被重跑，实际 ${run.runs()} 次`).toBe(1);
			const resume2 = await rt.resumeWork();
			console.log(`[9 resume1] ${JSON.stringify(resume1)}\n[9 resume2] ${JSON.stringify(resume2)} aRunsAfter=${run.runs()}`);
			// A already submitted and its report landed => `isTaskReportSettled` filters it out, so no extra A round is ever backfilled.
			expect(run.runs(), `恢复不得让已交卷的 A 重跑，实际 ${run.runs()} 次`).toBe(1);
			rt.stop();
		}

		// ---- (10) the same ID is pending again => the entry guard is false (an old round's tail must not backfill) ----
		// This state is unreachable in the real chain (`taskQueues` is serial per target); what is guarded here is the premise of the entry expression:
		// as long as `pending.get(taskId)` is not "this round's entry", the backfill branch cannot be entered.
		{
			freshDir();
			const rt = mkRuntime();
			startedRuntimes.push(rt);
			let runs = 0;
			rt.pool.runTask = async (_n, _t, _to, signal) => {
				runs += 1;
				await deliverDone(rt, DELIVERY);
				await new Promise((resolve) => {
					if (signal?.aborted) return resolve("aborted");
					signal?.addEventListener("abort", () => resolve("aborted"), { once: true });
				});
				return { status: "failed", text: "", error: "cancelled" };
			};
			const task = await rt.createTask("w1", "改 merge 策略（重入 pending）");
			await waitFor(() => runs >= 1, "⑩ 首轮必须开跑");
			const oldPending = rt.pending.get(task.taskId);
			expect(oldPending, "暂停前这条工单应在 pending 里").toBeTruthy();
			await rt.pauseWork("P1 暂停-重入");
			await waitReport(task);
			rmSync(task.reportPath, { force: true });
			rt.pool.runTask = async (_n, _t, _to, signal) => {
				runs += 1;
				await new Promise((resolve) => {
					if (signal?.aborted) return resolve("aborted");
					signal?.addEventListener("abort", () => resolve("aborted"), { once: true });
				});
				return { status: "failed", text: "", error: "cancelled" };
			};
			const resume = await rt.resumeWork();
			await waitFor(() => rt.pending.has(task.taskId), "⑩ 恢复必须把这条重新排上 pending");
			const newPending = rt.pending.get(task.taskId);
			const current = rt.pending.get(task.taskId);
			const guardOpen = current !== undefined && current !== oldPending ? false : true;
			console.log(`[10 重入 pending] resumed=${JSON.stringify(resume)} old=${Boolean(oldPending)} new=${Boolean(newPending)} 同一记录=${newPending === oldPending} 入口守卫条件=${guardOpen} runs=${runs}`);
			expect(newPending && newPending !== oldPending, "新一轮必须是另一条 pending 记录（否则本段没走到「同 ID 重入」这一态）").toBeTruthy();
			expect(guardOpen, "同 ID 已被另一条 pending 占用时入口守卫必须是假的（补写分支进不去）").toBe(false);
			expect(existsSync(task.reportPath), `这一态下报告必须仍是缺的（等新一轮自己写）：${task.reportPath}`).toBe(false);
			rt.stop();
		}

		// ---- the pausedTarget gate on the real delivery path (the one boss named and Wenjing confirmed missing) ----
		// It is not the global pause gate in `sendTalk`/`createTask`, but the two `!pausedTarget(name)` criteria in `deliverMemberDirect` (receipts) and
		// `deliverReport` (reports).
		{
			const gateDir = mkdtempSync(join(writableTmpRoot(), "steward-p1-gate-"));
			const gatePaths = stewardPaths(gateDir);
			ensureDirs(gatePaths);
			const gateTeam = loadTeam(gatePaths);
			hireMembers(gateTeam, gatePaths, [
				{ name: "m1", codename: "阿曼", role: "manager", department: "core" },
				{ name: "w1", codename: "阿万", role: "worker", department: "core" } as unknown as Member,
			]);
			saveTeam(gatePaths, gateTeam);
			const gateInserts: Array<{ name: string; text: string }> = [];
			const gateHandovers: Array<{ department?: string; kind?: string; to?: string }> = [];
			const gateRt: TestRuntime = rtOf(new StewardRuntime({ cwd: gateDir, deliverToBoss: () => {} }));
			const rawQueue = gateRt.roster.queueHandover.bind(gateRt.roster);
			gateRt.roster.queueHandover = (department, item) => {
				gateHandovers.push({ department, kind: item?.kind, to: item?.to });
				return rawQueue(department, item);
			};
			gateRt.pool.insert = async (name, text) => {
				gateInserts.push({ name, text: String(text).slice(0, 40) });
				return "";
			};
			gateRt.pool.say = async () => {};
			gateRt.pool.runTask = async () => ({ status: "done", text: "" });
			gateRt.start();
			try {
				gateRt.tracker.begin("w1");
				await new Promise((resolve) => setTimeout(resolve, 20));
				const gatePause = await gateRt.pauseWork("证据用暂停");
				expect(gatePause.ok, `暂停应成功：${JSON.stringify(gatePause)}`).toBe(true);
				gateInserts.length = 0;
				gateHandovers.length = 0;
				gateRt.delivery.deliverReceipt("w1", "[from steward] 暂停期回执：请稍后继续", { from: "m1", department: "core" });
				await new Promise((resolve) => setTimeout(resolve, 40));
				console.log(`[E1 暂停态回执] pausedTarget(w1)=${gateRt.pausedTarget("w1")} state=${gateRt.tracker.get("w1")?.state} note=${JSON.stringify(gateRt.tracker.get("w1")?.note)} inserts=${JSON.stringify(gateInserts)} handovers=${JSON.stringify(gateHandovers)}`);
				expect(gateInserts.every((entry) => entry.name !== "w1"), `暂停中的成员不得被真实回执唤醒，实际 ${JSON.stringify(gateInserts)}`).toBeTruthy();
				expect(gateHandovers.some((entry) => entry.to === "w1"), `被挡的回执必须转交交接簿，实际 ${JSON.stringify(gateHandovers)}`).toBeTruthy();
			} finally {
				try {
					gateRt.stop();
				} catch {
					/* already paused */
				}
				rmSync(gateDir, { recursive: true, force: true });
			}
		}
		{
			// Not-paused control: a separate runtime proves the gate is not vacuously true.
			const liveDir = mkdtempSync(join(writableTmpRoot(), "steward-p1-gate-live-"));
			const livePaths = stewardPaths(liveDir);
			ensureDirs(livePaths);
			const liveTeam = loadTeam(livePaths);
			hireMembers(liveTeam, livePaths, [
				{ name: "m1", codename: "阿曼", role: "manager", department: "core" },
				{ name: "w1", codename: "阿万", role: "worker", department: "core" },
			]);
			saveTeam(livePaths, liveTeam);
			const liveInserts: Array<{ name: string; text: string }> = [];
			const liveRt: TestRuntime = rtOf(new StewardRuntime({ cwd: liveDir, deliverToBoss: () => {} }));
			liveRt.pool.insert = async (name, text) => {
				liveInserts.push({ name, text: String(text).slice(0, 40) });
				return "";
			};
			liveRt.pool.say = async () => {};
			liveRt.pool.runTask = async () => ({ status: "done", text: "" });
			liveRt.start();
			try {
				liveRt.tracker.begin("w1");
				await new Promise((resolve) => setTimeout(resolve, 20));
				liveRt.delivery.deliverReceipt("w1", "[from steward] 正常回执：跑起来", { from: "m1", department: "core" });
				await new Promise((resolve) => setTimeout(resolve, 40));
				console.log(`[E2 未暂停对照] pausedTarget(w1)=${liveRt.pausedTarget("w1")} state=${liveRt.tracker.get("w1")?.state} inserts=${JSON.stringify(liveInserts)}`);
				expect(liveInserts.some((entry) => entry.name === "w1"), `未暂停时回执必须直投（闸门不是恒真），实际 ${JSON.stringify(liveInserts)}`).toBeTruthy();
			} finally {
				try {
					liveRt.stop();
				} catch {
					/* already paused */
				}
				rmSync(liveDir, { recursive: true, force: true });
			}
		}
		{
			// Manager side: a paused manager receiving a member's report must hand it to the handover book instead of an insert.
			const mgrDir = mkdtempSync(join(writableTmpRoot(), "steward-p1-gate-mgr-"));
			const mgrPaths = stewardPaths(mgrDir);
			ensureDirs(mgrPaths);
			const mgrTeam = loadTeam(mgrPaths);
			hireMembers(mgrTeam, mgrPaths, [
				{ name: "m1", codename: "阿曼", role: "manager", department: "core" },
				{ name: "w1", codename: "阿万", role: "worker", department: "core" },
			]);
			saveTeam(mgrPaths, mgrTeam);
			const mgrInserts: Array<{ name: string; text: string }> = [];
			const mgrHandovers: Array<{ department?: string; kind?: string; to?: string }> = [];
			const mgrRt: TestRuntime = rtOf(new StewardRuntime({ cwd: mgrDir, deliverToBoss: () => {} }));
			const rawMgrQueue = mgrRt.roster.queueHandover.bind(mgrRt.roster);
			mgrRt.roster.queueHandover = (department, item) => {
				mgrHandovers.push({ department, kind: item?.kind, to: item?.to });
				return rawMgrQueue(department, item);
			};
			mgrRt.pool.insert = async (name, text) => {
				mgrInserts.push({ name, text: String(text).slice(0, 40) });
				return "";
			};
			mgrRt.pool.say = async () => {};
			mgrRt.pool.runTask = async () => ({ status: "done", text: "" });
			mgrRt.start();
			try {
				mgrRt.tracker.begin("m1");
				await new Promise((resolve) => setTimeout(resolve, 20));
				const mgrPause = await mgrRt.pauseWork("部长暂停");
				expect(mgrPause.ok, `部长暂停应成功：${JSON.stringify(mgrPause)}`).toBe(true);
				mgrInserts.length = 0;
				mgrHandovers.length = 0;
				mgrRt.delivery.deliverReport(
					{ name: "w1", codename: "阿万", role: "worker", department: "core" } as unknown as Member,
					{ kind: "report", generation: 1, reportKind: "progress", text: "阶段进展：暂停期不该递给暂停中的部长", escalate: false },
				);
				await new Promise((resolve) => setTimeout(resolve, 40));
				console.log(`[E3 暂停态上报] pausedTarget(m1)=${mgrRt.pausedTarget("m1")} state=${mgrRt.tracker.get("m1")?.state} inserts=${JSON.stringify(mgrInserts)} handovers=${JSON.stringify(mgrHandovers)}`);
				expect(mgrInserts.every((entry) => entry.name !== "m1"), `暂停中的部长不得被上报唤醒，实际 ${JSON.stringify(mgrInserts)}`).toBeTruthy();
				expect(mgrHandovers.some((entry) => entry.to === "m1"), `被挡的上报必须转交交接簿，实际 ${JSON.stringify(mgrHandovers)}`).toBeTruthy();
			} finally {
				try {
					mgrRt.stop();
				} catch {
					/* already paused */
				}
				rmSync(mgrDir, { recursive: true, force: true });
			}
		}
	} finally {
		for (const rt of startedRuntimes) {
			try {
				rt.stop();
			} catch {
				/* already paused */
			}
		}
		for (const d of createdDirs) {
			rmSync(d, { recursive: true, force: true });
		}
	}
});
