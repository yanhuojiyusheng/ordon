import { expect, it } from "vitest";
import { buildSampleTeam, rtOf, type TestRuntime } from "./_task-model-fixture.ts";
import { stewardPaths, } from "../../src/project/paths.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";

import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("task-model/cancel-keeps-delivery：finishTask(cancelled) 不得抹掉已确认的正式交付正文", async () => {
	const writableTmpRoot = () => {
		try {
			accessSync("/var/tmp", constants.W_OK);
			return "/var/tmp";
		} catch {
			return tmpdir();
		}
	};
	const freshDir = () => mkdtempSync(join(writableTmpRoot(), "steward-cancel-delivery-"));
	const DELIVERY = "结论：正式交付正文，来源 report(done)";
	const resultSection = (md: string) => {
		const rest = md.split("\n## Result\n\n")[1];
		if (rest === undefined) return "";
		return (rest.split("\n\n##")[0] ?? "").trim();
	};
	const warningsSection = (md: string) => {
		const rest = md.split("\n## Warnings\n\n")[1];
		if (rest === undefined) return "";
		return (rest.split("\n\n##")[0] ?? "").trim();
	};
	const reportBody = (task: { reportPath: string }) => (existsSync(task.reportPath) ? readFileSync(task.reportPath, "utf8") : "");
	const started: TestRuntime[] = [];
	const mk = (dir: string): TestRuntime => {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.start();
		started.push(rt);
		return rt;
	};
	// Submit report(done) inside the turn: the ledger writes reportedDone + lastReportText, which confirms the formal delivery.
	const deliverDone = (rt: TestRuntime, task: { taskId: string }, text: string) =>
		new Promise<void>((resolve) => {
			rt.pool.eventHandlers[0]?.("w1", { kind: "report", generation: 1, escalate: false, taskId: task.taskId, reportKind: "done", text });
			setImmediate(() => resolve());
		});

	try {
		// ---- (1) Cancelling a pending review: the formal delivery body must stay verbatim in `## Result` ----
		{
			const dir = freshDir();
			const rt = mk(dir);
			const gate = { resolve: () => {} };
			const opened = new Promise<void>((resolve) => {
				gate.resolve = resolve;
			});
			rt.pool.runTask = async () => {
				await opened;
				return { status: "done", text: "" };
			};
			const task = await rt.createTask("w1", "改 hooks 防抖");
			await deliverDone(rt, task, DELIVERY);
			gate.resolve();
			await rt.settlePending(2000);
			const rec = rt.assignedTasks.get(task.taskId);
			expect(rec?.reportedDone === true && rec.lastReportText === DELIVERY, `① 前置：账本应已确证正式交付：${JSON.stringify(rec)}`).toBeTruthy();
			expect(reportBody(task).includes(DELIVERY), "① 前置：正常结算的报告里应已有交付正文").toBeTruthy();
			const cancelled = await rt.finishTask("boss", task.taskId, { outcome: "cancelled", summary: "派活人取消" });
			expect(cancelled.ok, `① 取消应成功：${JSON.stringify(cancelled)}`).toBeTruthy();
			const body = reportBody(task);
			console.log(`[① 取消后 ## Result] ${JSON.stringify(resultSection(body))}`);
			console.log(`[① 取消后 status 行] ${body.split("\n").find((line) => line.startsWith("- status:"))}`);
			console.log(`[① 取消后 ## Warnings] ${JSON.stringify(warningsSection(body))}`);
			expect(resultSection(body), `① ## Result 必须逐字等于正式交付正文，实际 ${JSON.stringify(resultSection(body))}`).toBe(DELIVERY);
			expect(!resultSection(body).includes("[验收结单"), "① ## Result 不得出现验收结单尾注").toBeTruthy();
			expect(body.includes("- status: failed"), "① 取消必须保留 failed 状态").toBeTruthy();
			expect(warningsSection(body).includes("error: cancelled"), `① 取消原因必须仍可见（## Warnings），实际 ${JSON.stringify(warningsSection(body))}`).toBeTruthy();
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		}

		// ---- (2) Informal cancel: never having submitted a body, a review/cancel marker must not impersonate a formal result ----
		{
			const dir = freshDir();
			const rt = mk(dir);
			const gate = { resolve: () => {} };
			const opened = new Promise<void>((resolve) => {
				gate.resolve = resolve;
			});
			rt.pool.runTask = async () => {
				await opened;
				return { status: "done", text: "" };
			};
			const task = await rt.createTask("w1", "改 merge 策略");
			gate.resolve();
			await rt.settlePending(2000);
			const rec = rt.assignedTasks.get(task.taskId);
			expect(!rec?.lastReportText, `② 前置：账本不得有正式交付正文：${JSON.stringify(rec)}`).toBeTruthy();
			// Make the cancel really reach the overwrite: with no old report on disk `finishTask` must write one for `## Result` to be observable.
			rmSync(task.reportPath, { force: true });
			const cancelled = await rt.finishTask("boss", task.taskId, { outcome: "cancelled" });
			expect(cancelled.ok, `② 取消应成功：${JSON.stringify(cancelled)}`).toBeTruthy();
			const body = reportBody(task);
			console.log(`[② 非正式取消 ## Result] ${JSON.stringify(resultSection(body))}`);
			expect(resultSection(body), `② 无正式交付时 ## Result 必须保持失败诊断，实际 ${JSON.stringify(resultSection(body))}`).toBe("error: cancelled");
			expect(!resultSection(body).includes("[验收结单"), "② ## Result 不得出现验收结单尾注").toBeTruthy();
			expect(!resultSection(body).includes("任务已由上级取消"), "② 不得用取消文案冒充正文").toBeTruthy();
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		}

		// ---- (3) On-disk compatibility: the report already exists with the right body, so the cancel overwrite must not replace it ----
		{
			const dir = freshDir();
			const rt = mk(dir);
			let aborted = false;
			rt.pool.abort = async () => {
				aborted = true;
			};
			const entered = { resolve: () => {} };
			const opened = new Promise<void>((resolve) => {
				entered.resolve = resolve;
			});
			rt.pool.runTask = async (_name, _text, _timeout, signal) => {
				entered.resolve();
				await new Promise<void>((resolve) => {
					if (signal?.aborted) resolve();
					else signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return { status: "failed", text: "", error: "cancelled" };
			};
			const task = await rt.createTask("w1", "改 lint 规则");
			await opened;
			await deliverDone(rt, task, DELIVERY);
			expect(rt.assignedTasks.get(task.taskId)?.reportedDone, "③ 前置：回合里应已提交正式交付").toBe(true);
			// Simulate "the report is already on disk with the right body": put the body there first.
			mkdirSync(join(stewardPaths(dir).reports), { recursive: true });
			const seeded = ["# 预置报告", "", "## Result", "", DELIVERY, ""].join("\n");
			writeFileSync(task.reportPath, seeded, "utf8");
			const cancelled = await rt.finishTask("boss", task.taskId, { outcome: "cancelled", summary: "走人在取消" });
			expect(cancelled.ok, `③ 取消应成功：${JSON.stringify(cancelled)}`).toBeTruthy();
			expect(aborted, "③ 取消在跑任务必须 abort 该成员回合").toBeTruthy();
			await rt.settlePending(2000);
			const body = reportBody(task);
			console.log(`[③ 已落盘后 ## Result] ${JSON.stringify(resultSection(body))}`);
			console.log(`[③ 已落盘前后缀] ${JSON.stringify(body.slice(0, 40))}`);
			expect(resultSection(body), `③ 覆盖写不得替换正文，实际 ${JSON.stringify(resultSection(body))}`).toBe(DELIVERY);
			expect(!resultSection(body).includes("[验收结单"), "③ ## Result 不得出现验收结单尾注").toBeTruthy();
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		}

		// ---- (4) A normal done review does not regress: the original shape of body + `[review settle ...]` footnote ----
		{
			const dir = freshDir();
			const rt = mk(dir);
			const gate = { resolve: () => {} };
			const opened = new Promise<void>((resolve) => {
				gate.resolve = resolve;
			});
			rt.pool.runTask = async () => {
				await opened;
				return { status: "done", text: "" };
			};
			const task = await rt.createTask("w1", "改 prompts 常量");
			await deliverDone(rt, task, DELIVERY);
			gate.resolve();
			await rt.settlePending(2000);
			const accepted = await rt.finishTask("boss", task.taskId, { outcome: "done", summary: "验收通过" });
			expect(accepted.ok, `④ 验收应成功：${JSON.stringify(accepted)}`).toBeTruthy();
			const body = reportBody(task);
			const expected = `${DELIVERY}\n\n[accept & settle · boss] 验收通过`;
			console.log(`[④ done 验收 ## Result] ${JSON.stringify(resultSection(body))}`);
			expect(resultSection(body), `④ done 验收的 ## Result 必须与改前逐字相同，实际 ${JSON.stringify(resultSection(body))}`).toBe(expected);
			expect(!body.includes("## Warnings"), "④ done 验收不得新增 ## Warnings 段").toBeTruthy();
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		}

		// ---- (5) A normal review without a formal delivery: the fallback string is unchanged ----
		{
			const dir = freshDir();
			const rt = mk(dir);
			const gate = { resolve: () => {} };
			const opened = new Promise<void>((resolve) => {
				gate.resolve = resolve;
			});
			rt.pool.runTask = async () => {
				await opened;
				return { status: "done", text: "" };
			};
			const task = await rt.createTask("w1", "改 changelog");
			gate.resolve();
			await rt.settlePending(2000);
			expect(!rt.assignedTasks.get(task.taskId)?.lastReportText, "⑤ 前置：账本不得有正式交付正文").toBeTruthy();
			// `finishTask` writes the fallback report only when no old report exists on disk, which is when the fallback string is observable.
			rmSync(task.reportPath, { force: true });
			const accepted = await rt.finishTask("boss", task.taskId, { outcome: "done" });
			expect(accepted.ok, `⑤ 验收应成功：${JSON.stringify(accepted)}`).toBeTruthy();
			const body = reportBody(task);
			console.log(`[⑤ 无正文验收 ## Result] ${JSON.stringify(resultSection(body))}`);
			expect(resultSection(body), `⑤ 兜底串必须逐字不变，实际 ${JSON.stringify(resultSection(body))}`).toBe("The task was accepted and settled by the assigner.");
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		}

		// ---- (6) Cancelling an unsubmitted task that still has failure text in the ledger: `delivery` only counts a formal delivery body,
		//        failure text is not a deliverable, so a cancel must not promote `failed: ...` into `## Result` posing as a result; the diagnostic stays in `## Warnings`. ----
		{
			const dir = freshDir();
			const rt = mk(dir);
			// Use a real failing turn to build the ledger: `settleTaskOutcome`'s failure branch writes `lastReportText = "failed: boom"` while `reportedDone` stays non-true.
			rt.pool.runTask = async () => ({ status: "failed", text: "", error: "boom" });
			const task = await rt.createTask("w1", "改 release 脚本");
			await rt.settlePending(2000);
			const rec = rt.assignedTasks.get(task.taskId);
			expect(rec?.lastReportText === "Failed: boom" && rec.reportedDone !== true, `⑥ 前置：账本应是失败文案且未确认交付：${JSON.stringify(rec)}`).toBeTruthy();
			rmSync(task.reportPath, { force: true });
			const cancelled = await rt.finishTask("boss", task.taskId, { outcome: "cancelled" });
			expect(cancelled.ok, `⑥ 取消应成功：${JSON.stringify(cancelled)}`).toBeTruthy();
			const body = reportBody(task);
			console.log(`[⑥ 取消后 ## Result] ${JSON.stringify(resultSection(body))}`);
			console.log(`[⑥ ## Warnings] ${JSON.stringify(warningsSection(body))}`);
			console.log(`[⑥ status 行] ${body.split("\n").find((line) => line.startsWith("- status:"))}`);
			// The criterion is the "formal delivery flag", not the text prefix: with `reportedDone` non-true the failure text stays out of `## Result`,
			// a normal failed turn must not fabricate a body, and the cancel diagnostic goes to `## Warnings`.
			expect(resultSection(body), `⑥ 未正式交卷的失败文案不得冒充正文，## Result 应为失败诊断，实际 ${JSON.stringify(resultSection(body))}`).toBe("error: cancelled");
			expect(!resultSection(body).includes("失败：boom"), "⑥ 取消不得把失败文案抬进 ## Result").toBeTruthy();
			expect(!warningsSection(body).includes("失败：boom"), `⑥ ## Warnings 也不该出现交付/失败正文：${JSON.stringify(warningsSection(body))}`).toBeTruthy();
			// Without delivery `renderReport` takes the old single-section `error:` shape: the cancel reason sits in `## Result` and `## Warnings` does not appear.
			expect(warningsSection(body), `⑥ 未传 delivery 时不得新增 Warnings 段：${JSON.stringify(warningsSection(body))}`).toBe("");
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	} finally {
		for (const rt of started) {
			try {
				rt.stop();
			} catch {
				/* already stopped */
			}
		}
	}
});
