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
	// 子场景之间必须清掉账本上一条，否则残留的 pending_review 会改变下一条 talk 的 scope 口径。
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

		// 1｜有效 journal：另一前台登记的同 id 未结返工（priorReportKey 等于当前失败报告 stat）⇒ 不重派。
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
			// 排程是异步的：必须等本可能在途的返工跑完，才能断言「真的没重派」。
			await rt.settlePending(2000);
			expect(runs, `有未结 journal 的同 id 孤儿不得重派，runs ${before}→${runs}`).toBe(before);
			const kept = rt.assignedTasksOf("w1").find((rec) => rec.taskId === taskId);
			expect(kept?.state, `不重派时账本必须原样停 active，实际 ${kept?.state}`).toBe("active");
			updateTasks(paths, (tasks) => tasks.filter((t) => t.taskId !== taskId));
			dropRecord(rt, taskId);
		}

		// 2｜无效 journal：priorReportKey 与当前 stat 不等（返工已写过新报告）⇒ readTasks 不可见 ⇒ 按无 journal 判孤儿，允许重派。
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

		// 3｜失败终局：真失败（rack 报错）必须把账本推进 pending_review 并落 failed 报告。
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

		// 3｜歧义保护：真 active（带隔离 worktree）与失败孤儿同在时，无 taskId 的 talk 必须要求指名，不得直接切到孤儿。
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
			// 歧义判据靠 scope 里「有隔离 worktree 的任务」撑起来：没 worktree 的 active 会让 scopeWts 为空，同一 case 也能过（假绿）。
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

		// 4｜原 pending_review 打回（同轮未结束先 report(done)）：账本必须回 active、reportedDone=false。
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

		// ---- 正向：report(done) 后同一回合失败 ----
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

		// 消费面 1：状态块里回显的 [LAST REPORT] 也必须是交付正文。
		const taskText = rt.getTaskText({ taskId: t1.taskId });
		expect(taskText.includes(DELIVERY) && taskText.includes("[LAST REPORT]"), `状态块 [LAST REPORT] 应含交付正文：\n${taskText}`).toBeTruthy();

		// 消费面 2：交接簿里出现的正文，报告文件里也必须出现（不得出现「只在 handover.json 留了正文」）。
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

		// 自动报告（settleTaskOutcome 落的那份）：正文在 `## Result`、诊断在既有 `## Warnings`、status 仍是 failed。
		const autoBody = readFileSync(t1.reportPath, "utf8");
		expect(autoBody.includes("- status: failed"), `自动报告应标出失败：\n${autoBody}`).toBeTruthy();
		expect(autoBody.includes(DELIVERY), `自动报告应保留正式交付正文：\n${autoBody}`).toBeTruthy();
		expect(!autoBody.includes("> 本轮失败"), `诊断不得内联进正文段：\n${autoBody}`).toBeTruthy();
		expect(autoBody.includes("## Warnings") && autoBody.includes("error: temporary rack failure"), `失败诊断应挪进 ## Warnings：\n${autoBody}`).toBeTruthy();
		expect(handoverTexts.every((text) => autoBody.includes(text)), `交接簿里的正文报告文件里也必须有：${JSON.stringify(handoverTexts)}`).toBeTruthy();

		// 最终文件（finish_task 落的那份）同样要保留正文。
		const fin = await rt.finishTask("boss", t1.taskId, { outcome: "done", summary: "验收通过" });
		expect(fin.ok, `验收结单应成功：${JSON.stringify(fin)}`).toBeTruthy();
		const finalBody = readFileSync(t1.reportPath, "utf8");
		expect(finalBody.includes(DELIVERY), `最终报告应保留交付正文：\n${finalBody}`).toBeTruthy();
		expect(!finalBody.includes("error: temporary rack failure"), `最终报告不得把正文换成裸 error：\n${finalBody}`).toBeTruthy();
		expect(!finalBody.includes("## Warnings"), `正常验收（status=done）不该凭空多出 Warnings 段：\n${finalBody}`).toBeTruthy();

		// ---- 反向 1：纯失败（没 report(done)）仍走旧格式 ----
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

		// 不得回归的反例：纯失败工单被 finish_task(done) 收口后，报告仍走 `failed ? … : reply` 的旧形态，
		// `- status` 变 done、`## Result` 是成员正文（这里就是失败文案），不得凭空带出 `## Warnings`。
		const plainFin = await rt.finishTask("boss", t2.taskId, { outcome: "done", summary: "验收：这轮确实没产出" });
		expect(plainFin.ok, `纯失败工单也应能验收结单：${JSON.stringify(plainFin)}`).toBeTruthy();
		const plainFinalBody = readFileSync(t2.reportPath, "utf8");
		expect(plainFinalBody.includes("- status: done"), `结单后应标 done：\n${plainFinalBody}`).toBeTruthy();
		expect(plainFinalBody.includes("Failed: rack rack-1 exited (code=7, signal=null)"), `结单报告应保留失败文案：\n${plainFinalBody}`).toBeTruthy();
		expect(!plainFinalBody.includes("## Warnings"), `没交过正式正文的工单结单时不得新增 Warnings：\n${plainFinalBody}`).toBeTruthy();

		// ---- 取消路径守门：不许把取消总结从原 `## Result` 路径挪走 ----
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
		// 取消口径已翻转（boss 08:09）：已确证正式交付的工单被取消，`## Result` 必须保留交付正文，
		// 诊断（`error: cancelled`）挪进既有 `## Warnings` 段 —— 取消不能把成员交的东西一起抹掉。
		const cancelResult = cancelBody.split("\n## Result\n\n")[1]?.split("\n\n##")[0]?.trim() ?? "";
		expect(cancelResult, `取消报告的 ## Result 必须是正式交付正文：\n${cancelBody}`).toBe("取消前交付");
		expect(!cancelResult.includes("[验收结单"), `取消报告不得带验收结单尾注：\n${cancelBody}`).toBeTruthy();
		expect(cancelBody.includes("- status: failed"), `取消必须保留 failed 状态：\n${cancelBody}`).toBeTruthy();
		expect(cancelBody.includes("## Warnings\n\nerror: cancelled"), `取消原因必须在 ## Warnings 里可见：\n${cancelBody}`).toBeTruthy();

		// ---- 反向 2：report(done) 两次，以最后一次为准（F8 不回归）----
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
	 * 等报告落盘：`runTask` 返回之前 `exit` 就已经 resolve，而 `settleDeliveredReport` 是回合收尾里
	 * 那个同步写盘函数 —— 只等 `exited()` 就断言会看运气（实测 3 跑 1 绿 2 红）。这里轮询文件，
	 * 不红判据不变：真写不出来照样超时后断言失败。
	 */
	const waitReport = async (task: { reportPath: string }, timeoutMs = 2_000) => {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (existsSync(task.reportPath) && statSync(task.reportPath).isFile()) return true;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		return existsSync(task.reportPath) && statSync(task.reportPath).isFile();
	};
	/** 等真实状态（不是「让出 N 次宏任务」）：超时即断言失败，判据不放宽。 */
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
	 * 回合桩：`onRound` 决定这一轮怎么结束 —— 返回 `true` 表示「先交卷、再等自己这条工单被 abort」
	 * （正确的探测窗口，boss 的 gate 口径），返回 `false` 表示这一轮正常跑完。
	 * 粗时序（先 abort 后交卷）走的是 `settleTaskOutcome` 的正常结算，`pausedTasks:0` 假绿，所以必须 gate。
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
			// 有界等待：变异体让工单提前结算时会永远等不到下一轮，5s 后给出可读的失败而不是挂住整条单测。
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
	 * 交卷：工单 id 从账本里现查，不依赖外部 `task` 变量 —— `createTask` 一返回首轮可能就已经开跑，
	 * 抓在轮次闭包里的 `task` 这时还是 `undefined`，交卷会被当成「不存在的工单」静默丢掉。
	 */
	const deliverDone = async (rt: TestRuntime, text: string) => {
		// 同一 `dir` 的账本跨段累积：先认「此刻在跑的这条」，再退到最新一条，否则会交卷到前一段留下的工单上。
		// 注意 `pending` 的值是 `QueuedTask`（没有 `taskId` 字段），id 在 map 的键上。
		const liveId = [...rt.pending.entries()].find(([, task]) => task.target === "w1")?.[0];
		const recs = [...rt.assignedTasks.values()].filter((item) => item.target === "w1");
		const taskId = liveId ?? recs.sort((a, b) => b.createdAt - a.createdAt)[0]?.taskId;
		expect(taskId, "交卷前账本里必须有 w1 的工单").toBeTruthy();
		rt.pool.eventHandlers[0]!("w1", { kind: "report", generation: 1, escalate: false, taskId, reportKind: "done", text });
		await new Promise((resolve) => setImmediate(resolve));
	};
	/**
	 * 每节换一个干净目录：账本、`tasks.json`、journal 行都是跨节共享的，
	 * 上一节留下的未结单/暂停行会让下一节的 `createTask` 直接被闸门拒掉（实测 run1 红在这里）。
	 */
	const freshDir = () => {
		dir = mkdtempSync(join(writableTmpRoot(), "steward-p1-settle-"));
		createdDirs.push(dir);
		buildSampleTeam(dir);
	};
	const startedRuntimes = [];
	try {

		// ---- ① 主线：report(done) → pause abort → 只补报告、不重跑 ----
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
			// 本版不再按 taskId 摘暂停快照：保留记录、靠既有 settled 谓词过滤任务，成员暂停身份不丢。
			// 方向反转：补写之后这条必须**原样留着**（taskId + 当时代次都对得上）。
			expect(rt.pausedTasks.some((entry) => entry.taskId === task.taskId && (entry.generation ?? 1) === 1), `补写报告后暂停记录必须原样保留（不许按 taskId 摘快照）：${JSON.stringify(rt.pausedTasks)}`).toBeTruthy();
			expect(rawRows().filter((row) => row.taskId === task.taskId).length, `本次执行完的 journal 行应删掉，实际 ${JSON.stringify(rawRows().map((r) => r.taskId))}`).toBe(0);
			expect(rt.tracker.get("w1")?.note, `暂停 note 不得被覆盖：${JSON.stringify(rt.tracker.get("w1"))}`).toBe("paused（waiting for resume）");
			const receipts = rt.inserts.filter((item) => item.text.includes("[reply from") && item.text.includes(task.taskId));
			expect(receipts.length, `已发过的回执不得再发第二遍：${JSON.stringify(receipts)}`).toBe(0);
			rt.stop();
		}

		// ---- ② 报告保存失败：不删行、不剔快照，修好后恢复路径重跑并补写 ----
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
			// 报告路径上先放同名目录：rename 到已存在目录必 EISDIR。必须在 abort 之前放，晚一步就写成功了。
			mkdirSync(join(pathsNow().reports, `${task.taskId}.md`), { recursive: true });
			await rt.pauseWork("P1 暂停-写失败");
			await run.exited(1);
			const failed = rt.assignedTasks.get(task.taskId);
			console.log(`[2 写失败后] state=${failed?.state} rd=${failed?.reportedDone} journal=${rawRows().filter((r) => r.taskId === task.taskId).length} pausedTasks=${rt.pausedTasks.length}`);
			expect(failed?.reportedDone, `写失败后已交卷记录不得被抹掉：${JSON.stringify(failed)}`).toBe(true);
			expect(!existsSync(task.reportPath) || !statSync(task.reportPath).isFile(), `写失败不得留下半份报告：${task.reportPath}`).toBeTruthy();
			expect(rawRows().filter((row) => row.taskId === task.taskId).length, `写失败后 journal 行不得被删：${JSON.stringify(rawRows().map((r) => r.taskId))}`).toBe(1);
			expect(rt.pausedTasks.some((item) => item.taskId === task.taskId), "写失败后暂停快照不得被剔（否则摘要虚报已恢复、且无处再跑）").toBeTruthy();
			// 修好写盘之后，恢复路径必须还能再跑一次并补写报告（失败不是静默吞工）。
			rmSync(join(pathsNow().reports, `${task.taskId}.md`), { recursive: true, force: true });
			console.log(`[2 故障排除后] path_exists=${existsSync(join(pathsNow().reports, `${task.taskId}.md`))}`);
			const retry = makeRuns(async () => {
				await deliverDone(rt, "结论：重跑后补写的默认值");
				return false; // 故障已排除，重跑这一轮正常跑完并结算（它必须能把报告写出去）
			});
			rt.pool.runTask = retry.runTask;
			const resumed = await rt.resumeWork();
			expect(resumed.resumedTasks, `写失败后恢复必须把这 1 条重新跑起来，实际 ${JSON.stringify(resumed)}`).toBe(1);
			await retry.waitEnter(1);
			// 同一轮先被取消一次：`executeTaskBody` 的入口守卫就此退出，`armed` 作废 ——
			// 再恢复一次才会真正重跑一轮（攻击面：恢复路径不能把「已作废的回合」当成已结算）。
			await retry.exited(1);
			// 回合返回之后 `settleTaskOutcome` 才同步写盘：等到文件真的出现（并在 pending 清空后）再断言。
			await waitReport(task);
			for (let i = 0; i < 20 && rt.pending.size > 0; i += 1) await rt.settlePending(200);
			await rt.settlePending(3000);
			console.log(`[2 补写] report=${existsSync(task.reportPath)} result=${JSON.stringify(resultSection(reportText(task)))}`);
			expect(existsSync(task.reportPath), `重跑后必须补写报告：${task.reportPath}`).toBeTruthy();
			expect(resultSection(reportText(task)).includes("重跑后补写的默认值"), "补写的报告应是重跑那一轮的交卷正文").toBeTruthy();
			rt.stop();
		}

		// ---- ③ 同 ID 真返工：打回后 abort，不得替新一轮写报告、不得推成待验收 ----
		{
			freshDir();
			const rt = mkRuntime("sess-p1c");
			startedRuntimes.push(rt);
			const run = makeRuns(async (round) => {
				if (round > 1) return true; // 返工回合：不交卷，等 abort
				await deliverDone(rt, "结论：第一版交付");
				return false;
			});
			rt.pool.runTask = run.runTask;
			const task = await rt.createTask("w1", "写迁移脚本");
			await run.waitEnter(1);
			await run.exited(1);
			// 回合返回之后 `settleTaskOutcome` 还有异步尾巴（写报告、再推终态）：等它整体落定再打回，
			// 否则打回写入的 `active` 会被那一轮的尾巴按 `pending_review` 覆盖回去。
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
			// 未交卷的返工被当成「已结算」写掉报告，恢复路径就再也排不上它 —— 这一条先把「排上了」钉住。
			expect(resumedRework.resumedTasks, `同 ID 真返工必须被重新排上（未交卷不得被当成已结算），实际 ${JSON.stringify(resumedRework)}`).toBeGreaterThanOrEqual(1);
			await reworkRetry.waitEnter(1);
			await reworkRetry.exited(1);
			console.log(`[3 恢复后重跑] runs=${run.runs() + reworkRetry.runs()}`);
			expect(run.runs() + reworkRetry.runs(), `同 ID 真返工必须再重跑一轮，实际 runTask ${run.runs() + reworkRetry.runs()} 次`).toBeGreaterThanOrEqual(3);
			rt.stop();
		}

		// ---- ④ 无 sessionId：报告照写，差异只在 tasks.json 有没有那一行 ----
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
			// 无会话时 `updateTasks` 分支整段跳过：该文件里不得出现这条工单的行（前面的用例可能已建过它）。
			expect(!rawRows().some((row) => row.taskId === task.taskId), `无 sessionId 时 tasks.json 不得写这条行：${JSON.stringify(rawRows().map((r) => r.taskId))}`).toBeTruthy();
			expect(run.runs(), `无会话下已交卷 + abort 同样不得重跑，实际 ${run.runs()} 次`).toBe(1);
			rt.stop();
		}

		// ---- ⑤ 普通取消：同样只补落盘、不重跑 ----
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

		// ---- ⑥ 未交卷 + abort：不得进新分支（负对照，照常留给恢复重跑） ----
		{
			freshDir();
			const rt = mkRuntime("sess-p1f");
			startedRuntimes.push(rt);
			const run = makeRuns(async () => true);
			rt.pool.runTask = run.runTask;
			const task = await rt.createTask("w1", "改 merge 策略");
			await run.waitEnter(1);
			// 直接对「未交卷」的工单走一遍补写入口：它必须原样返回 —— 不写报告、不动账本。
			// 这是 `rec.reportedDone !== true` 判据的独立红点（abort 路径上未交卷的记录也走同一个入口）。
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

		// ---- ⑦ reload / 关机窗口：已知边界（不补写报告、账本保留、重开后靠既有 resume 重做一轮） ----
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
			// 重开：同 cwd + 同 sessionId，靠既有 resume 重做一轮 —— 「重跑必须发生」，不是 reload 已修。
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
			// 关机那一轮整个 `settleTaskOutcome` 都没跑（`closing` 早退），不写报告也不写 metrics；
			// 所以重开后只有 1 条 metrics —— 这是「账本保留、重开重做一轮」这条边界的真实读数。
			expect(metrics, `关机窗口的回合不写 metrics，重开那一轮写 1 条，实际 ${metrics}`).toBe(1);
			rmSync(closingDir, { recursive: true, force: true });
		}
		// ---- ⑧ 负对照：单次暂停（不叠加第二次暂停）→ 补写照常发生、暂停记录原样保留 ----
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
			// 本版不按 taskId 摘记录：`resume` 靠既有 settled 谓词过滤任务，成员暂停身份不丢。
			expect(rt.hasPausedTask("w1"), "报告已落盘后 hasPausedTask 必须转 false（既有落盘过滤起作用）").toBe(false);
			expect(run.runs(), `单次暂停的 A 不得再重跑，实际 ${run.runs()} 次`).toBe(1);
			expect(rt.assignedTasks.get(task.taskId)?.state, `补写后应是待验收：${JSON.stringify(rt.assignedTasks.get(task.taskId))}`).toBe("pending_review");
			rt.stop();
		}

		// ---- ⑨ 重复暂停：pause1(A 已交卷) → resume1 → pause2(B) → A 晚返 → resume2 ----
		// 之前那个 bug 的形态是「A 的晚到补写把 B 的快照按 taskId 摘掉」。本版不摘记录，所以这里应当自然绿；
		// 它守的是「暂停记录不得按 taskId 被别人连带清掉」这条回归，将来谁再引入按 taskId 摘除就会在这里红。
		// 真链路里 `pauseWork` 会等正在跑的回合收尾（`waitRunning`），没法在它返回前把尾巴挂住；
		// 所以「A 晚返」按入口直调复现 —— 把旧回合的那次补写调用放到 pause2 之后执行，等价且确定。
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
			// B 换一个成员：同 target 的回合严格串行，A 的存在会挡住 B 开跑。
			const bRun = makeRuns(async () => true);
			rt.pool.runTask = bRun.runTask;
			void rt.createTask("w2", "改 lint 规则（重复暂停）");
			await waitFor(() => [...rt.pending.values()].some((item) => item.target === "w2"), "⑨ B 必须排进 pending");
			const taskBId = [...rt.pending.entries()].find(([, item]) => item.target === "w2")![0];
			const pause2 = await rt.pauseWork("P1 暂停二");
			const keptB = rt.pausedTasks.filter((item) => item.taskId === taskBId);
			console.log(`[9 pause2] paused=${JSON.stringify(pause2.pausedTasks)} pausedTasks=${JSON.stringify(rt.pausedTasks.map((item) => [item.taskId, item.target]))} B=${keptB.length}`);
			expect(keptB.length, `第二次暂停必须保住 B 的快照：${JSON.stringify(rt.pausedTasks.map((item) => item.taskId))}`).toBe(1);
			// A 晚返：这次补写发生在「B 的暂停快照正在生效」的时刻。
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
			// A 的条目在 pause1 收尾时已被 resume1 正常消费，pause2 的合并只取当轮快照与 carried 来源，
			// 所以这里不该再要求它出现在 pausedTasks 里（要求了就等于要求快照被「永久保留」）。
			expect(run.runs(), `已交卷的 A 不得被重跑，实际 ${run.runs()} 次`).toBe(1);
			const resume2 = await rt.resumeWork();
			console.log(`[9 resume1] ${JSON.stringify(resume1)}\n[9 resume2] ${JSON.stringify(resume2)} aRunsAfter=${run.runs()}`);
			// A 已交卷且报告落盘 ⇒ `isTaskReportSettled` 把它过滤掉，绝不会再补一轮 A。
			expect(run.runs(), `恢复不得让已交卷的 A 重跑，实际 ${run.runs()} 次`).toBe(1);
			rt.stop();
		}

		// ---- ⑩ 同 ID 已重新进入 pending ⇒ 入口守卫为假（旧回合的尾巴不得再补写） ----
		// 真链路里这一态不可达（`taskQueues` 同 target 串行）；这里守的是入口表达式的前提：
		// `pending.get(taskId)` 只要不是「本次那条」，补写分支就进不去。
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

		// ---- 真实交付路径上的 pausedTarget 闸（boss 点名、文静确认缺的那条）----
		// 走的不是 `sendTalk`/`createTask` 的全局暂停闸，而是 `deliverMemberDirect`（回执）与
		// `deliverReport`（上报）里那两处 `!pausedTarget(name)` 判据。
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
					/* 已停过 */
				}
				rmSync(gateDir, { recursive: true, force: true });
			}
		}
		{
			// 未暂停对照：独立 runtime，证明闸门不是恒真。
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
					/* 已停过 */
				}
				rmSync(liveDir, { recursive: true, force: true });
			}
		}
		{
			// 部长侧：暂停中的部长收到成员上报，必须转交接簿而不是被 insert。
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
					/* 已停过 */
				}
				rmSync(mgrDir, { recursive: true, force: true });
			}
		}
	} finally {
		for (const rt of startedRuntimes) {
			try {
				rt.stop();
			} catch {
				/* 已停过 */
			}
		}
		for (const d of createdDirs) {
			rmSync(d, { recursive: true, force: true });
		}
	}
});
