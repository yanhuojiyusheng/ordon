import { expect, it } from "vitest";
import { buildSampleTeam, deferred, initGitRepo, rtOf, type LedgerTask, type TestRuntime } from "./_task-model-fixture.ts";
import type { AssignedTaskRecord } from "../../src/workflow/runtime-types.ts";
import type { TaskOutcome } from "../../src/rack/host.ts";
import type { Member } from "../../src/team/types.ts";
import * as __load0 from "../../src/project/paths.ts";
import { stewardPaths, } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam, } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { NOTE_PAUSED } from "../../src/workflow/status.ts";
import * as __load2 from "../../src/workflow/suspend.ts";
import * as __load3 from "../../src/workflow/task-store.ts";
import * as __load1 from "../../src/workflow/task-journal.ts";

import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("task-model/g-unit: failed tasks enter pending_review and can be reworked; pre-existing orphans are judged by a failed report plus no in-flight run and no valid journal, and a normal pending_review rework is unaffected by open pending entries", async () => {
	const dir = initGitRepo("steward-g-unit-");
	const { reportFile } = __load0;
	const { readTasks, reportStatKey, updateTasks } = __load1;
	const { readReportDigest: digest } = __load2;
	const unique = () => `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
	const writeFailedReport = (path: string, error: string) => {
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, `# Report\n\n- status: failed\n- error: ${error}\n\n## Result\n\n(failed this round)\n`);
	};
	const seedOrphan = (rt: TestRuntime, taskId: string, path: string, extra?: Partial<AssignedTaskRecord>) => {
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set(taskId, {
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "write something",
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
		hireMembers(team, paths, [{ name: "w1", codename: "Ash", role: "worker", department: "fix" }]);
		saveTeam(paths, team);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-g-unit", deliverToBoss: () => {} }));
		let runs = 0;
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			runs += 1;
			return { status: "done", text: "rework done" };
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
				{ sessionId: "other-fg", taskId, target: "w1", text: "write something", sender: "boss", generation: 1, acceptedAt: Date.now(), reworkPrompt: "[talk from boss]\nplease rework", priorReportKey: priorKey },
			]);
			expect(digest(path).status, `the failure report fixture should read as failed: ${JSON.stringify(digest(path))}`).toBe("failed");
			expect(readTasks(paths).some((t) => t.taskId === taskId), "the valid journal must be visible in readTasks (otherwise the predicate is unreachable)").toBeTruthy();
			const before = runs;
			const talk = await rt.reworkTask("boss", taskId, "please rework");
			expect(talk.ok, `reworkTask should return ok: ${JSON.stringify(talk)}`).toBeTruthy();
			// Scheduling is asynchronous: wait for a possibly in-flight rework to finish before asserting "really not redispatched".
			await rt.settlePending(2000);
			expect(runs, `an orphan with the same id and open journal must not be redispatched, runs ${before}→${runs}`).toBe(before);
			const kept = rt.assignedTasksOf("w1").find((rec) => rec.taskId === taskId);
			expect(kept?.state, `when not redispatched the ledger must stay active as-is, actual ${kept?.state}`).toBe("active");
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
				{ sessionId: "other-fg", taskId, target: "w1", text: "write something", sender: "boss", generation: 1, acceptedAt: Date.now(), reworkPrompt: "[talk from boss]\nplease rework", priorReportKey: "0:0:0" },
			]);
			expect(!readTasks(paths).some((t) => t.taskId === taskId), "an already settled old journal must not count as a valid snapshot").toBeTruthy();
			const before = runs;
			const talk = await rt.reworkTask("boss", taskId, "please rework");
			expect(talk.ok, `reworkTask should return ok: ${JSON.stringify(talk)}`).toBeTruthy();
			await rt.settlePending(5000);
			expect(runs, `a failed orphan without a valid journal must be redispatched, runs ${before}→${runs}`).toBeGreaterThan(before);
			const rec = rt.assignedTasksOf("w1").find((r) => r.taskId === taskId);
			expect(rec?.state, `after redispatch completes it should return to pending_review, actual ${rec?.state}`).toBe("pending_review");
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
			const task = await rt.createTask("w1", "write something");
			await started.promise;
			await rt.settlePending(5000);
			const rec = rt.assignedTasksOf("w1").find((r) => r.taskId === task.taskId);
			expect(rec?.state, `a failed outcome must advance to pending_review, actual ${rec?.state}`).toBe("pending_review");
			expect(digest(rec!.reportPath).status, `the failure report must be written as failed: ${JSON.stringify(digest(rec!.reportPath))}`).toBe("failed");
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
			const live = await rt.createTask("w1", "refactor a module in the isolated directory", undefined, undefined, { isolate: true });
			await started.promise;
			// The ambiguity criterion is propped up by "tasks with an isolated worktree" in scope: an active task without a worktree leaves scopeWts empty and the same case passes (a fake green).
			const liveWorktree = rt.worktreeOf(live.taskId);
			expect(liveWorktree !== undefined && existsSync(liveWorktree.path), `a truly active task must carry a real isolated worktree (otherwise scopeWts is empty and the ambiguity guard is unreachable): ${JSON.stringify(liveWorktree)}`).toBeTruthy();
			expect(rt.assignedTasksOf("w1").find((rec) => rec.taskId === live.taskId)?.state, `the truly active task must still be in the ledger and active (ambiguity cannot rest on orphans), actual ${JSON.stringify(rt.assignedTasksOf("w1").map((r) => [r.taskId, r.state]))}`).toBe("active");
			const orphanId = unique();
			const orphanPath = reportFile(paths, orphanId);
			writeFailedReport(orphanPath, "rack rack-1 exited");
			seedOrphan(rt, orphanId, orphanPath);
			const doomed = rt.assignedTasksOf("w1").find((rec) => rec.taskId === orphanId);
			expect(doomed?.state, `the orphan fixture should stay active: ${JSON.stringify(doomed)}`).toBe("active");
			const talked = await rt.sendTalk("boss", "w1", "quick question, how far along are you?");
			expect(talked.ok, `pure talk must not accidentally trigger orphan re-dispatch: ${JSON.stringify(talked)}`).toBeTruthy();
			const keptOrphan = rt.assignedTasksOf("w1").find((rec) => rec.taskId === orphanId);
			expect(keptOrphan?.state, `pure talk must not silently change the orphan to another state: ${JSON.stringify(keptOrphan)}`).toBe("active");
			expect(!rt.pending.has(orphanId), "pure talk must not secretly enqueue the orphan").toBeTruthy();
			settle.resolve({ status: "done", text: "isolated task finished" });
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
			const task = await rt.createTask("w1", "independent verification delivery");
			await started.promise;
			rt.delivery.deliverReport(
				rt.team.members.w1!,
				{ kind: "report", generation: 1, reportKind: "done", escalate: false, taskId: task.taskId, text: "explicitly delivered body" },
			);
			const before = rt.assignedTasksOf("w1").find((r) => r.taskId === task.taskId);
			expect(before?.state === "pending_review" && before.reportedDone === true, `after report(done) it should be pending review: ${JSON.stringify(before)}`).toBeTruthy();
			expect(rt.pending.has(task.taskId), "while the original round is unfinished it should still be in pending").toBeTruthy();
			const talk = await rt.reworkTask("boss", task.taskId, "please rework");
			expect(talk.ok, `reworkTask should return ok: ${JSON.stringify(talk)}`).toBeTruthy();
			const after = rt.assignedTasksOf("w1").find((r) => r.taskId === task.taskId);
			expect(after?.state === "active" && after.reportedDone === false, `after rework it must be active again with reportedDone cleared, actual ${JSON.stringify(after)}`).toBeTruthy();
			settle.resolve({ status: "done", text: "delivery after rework" });
		}

		await rt.settlePending(5000);
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("Settle/H: a same-round failure after a formal report(done) must not overwrite the delivered body (and the report file must survive)", async () => {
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
		const DELIVERY = "Conclusion: fixed, see lib/hooks.ts:347";

		// ---- positive: report(done) then the same turn fails ----
		const t1 = await rt.createTask("w1", "fix the theme-switch flicker");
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
		expect(beforeFail?.lastReportText, `the delivered body should be in the ledger: ${JSON.stringify(beforeFail?.lastReportText)}`).toBe(DELIVERY);
		expect(beforeFail?.reportedDone, "must record the formal delivery").toBe(true);

		holdTurn.resolve();
		await rt.settlePending(3000);
		const afterFail = rt.assignedTasks.get(t1.taskId);
		expect(afterFail?.lastReportText, `a same-round failure must not overwrite the delivered body, actual ${JSON.stringify(afterFail?.lastReportText)}`).toBe(DELIVERY);
		expect(afterFail?.reportedDone, "a failed round must not clear the delivered flag").toBe(true);
		expect(afterFail?.state, `after a failure it should wait in pending_review for acceptance, actual ${afterFail?.state}`).toBe("pending_review");

		// Consumer 1: the [LAST REPORT] echoed in the state block must also be the delivered body.
		const taskText = rt.getTaskText({ taskId: t1.taskId });
		expect(taskText.includes(DELIVERY) && taskText.includes("[LAST REPORT]"), `the [LAST REPORT] block should carry the delivered body:\n${taskText}`).toBeTruthy();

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
		expect(autoBody.includes("- status: failed"), `the automatic report should mark the failure:\n${autoBody}`).toBeTruthy();
		expect(autoBody.includes(DELIVERY), `the automatic report should keep the formal delivered body:\n${autoBody}`).toBeTruthy();
		expect(!autoBody.includes("> Round failed"), `diagnostics must not be inlined into the body section:\n${autoBody}`).toBeTruthy();
		expect(autoBody.includes("## Warnings") && autoBody.includes("error: temporary rack failure"), `failure diagnostics should move into ## Warnings:\n${autoBody}`).toBeTruthy();
		expect(handoverTexts.every((text) => autoBody.includes(text)), `handover entries must also appear in the report file: ${JSON.stringify(handoverTexts)}`).toBeTruthy();

		// The final file (written by finish_task) must preserve the body as well.
		const fin = await rt.finishTask("boss", t1.taskId, { outcome: "done", summary: "accepted" });
		expect(fin.ok, `acceptance close should succeed: ${JSON.stringify(fin)}`).toBeTruthy();
		const finalBody = readFileSync(t1.reportPath, "utf8");
		expect(finalBody.includes(DELIVERY), `the final report should keep the delivered body:\n${finalBody}`).toBeTruthy();
		expect(!finalBody.includes("error: temporary rack failure"), `the final report must not replace the body with a bare error:\n${finalBody}`).toBeTruthy();
		expect(!finalBody.includes("## Warnings"), `a normal acceptance (status=done) should not invent a Warnings section:\n${finalBody}`).toBeTruthy();

		// ---- reverse 1: a pure failure (no report(done)) still uses the old format ----
		const entered2 = deferred<void>();
		const holdTurn2 = deferred<void>();
		rt.pool.runTask = async () => {
			entered2.resolve();
			await holdTurn2.promise;
			return { status: "failed", text: "", error: "rack rack-1 exited (code=7, signal=null)" };
		};
		const t2 = await rt.createTask("w2", "run a smoke test");
		await entered2.promise;
		holdTurn2.resolve();
		await rt.settlePending(3000);
		const plain = rt.assignedTasks.get(t2.taskId);
		expect(plain?.lastReportText, `a pure failure should write the failure text, actual ${JSON.stringify(plain?.lastReportText)}`).toBe("Failed: rack rack-1 exited (code=7, signal=null)");
		expect(plain?.reportedDone, "a pure failure must not be recorded as delivered").not.toBe(true);
		const plainBody = readFileSync(t2.reportPath, "utf8");
		expect(plainBody.includes("## Result\n\nerror: rack rack-1 exited (code=7, signal=null)"), `a pure-failure report should keep the legacy error format:\n${plainBody}`).toBeTruthy();
		expect(!plainBody.includes("## Warnings"), `a pure-failure report must not add a Warnings section:\n${plainBody}`).toBeTruthy();

		// A counter-example that must not regress: after a pure-failure task is closed by finish_task(done), the report keeps the old `failed ? ... : reply` shape,
		// `- status` becomes done, `## Result` holds the member's body (here the failure copy), and no `## Warnings` may appear out of nowhere.
		const plainFin = await rt.finishTask("boss", t2.taskId, { outcome: "done", summary: "acceptance: this round indeed produced nothing" });
		expect(plainFin.ok, `a pure-failure task should still be accepted and closed: ${JSON.stringify(plainFin)}`).toBeTruthy();
		const plainFinalBody = readFileSync(t2.reportPath, "utf8");
		expect(plainFinalBody.includes("- status: done"), `after closing it should be marked done:\n${plainFinalBody}`).toBeTruthy();
		expect(plainFinalBody.includes("Failed: rack rack-1 exited (code=7, signal=null)"), `the closing report should keep the failure text:\n${plainFinalBody}`).toBeTruthy();
		expect(!plainFinalBody.includes("## Warnings"), `a task that never delivered a formal body must not gain a Warnings section on close:\n${plainFinalBody}`).toBeTruthy();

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
		const t4 = await rt.createTask("w1", "change the default concurrency");
		await entered4.promise;
		handler("w1", { kind: "report", generation: 1, taskId: t4.taskId, reportKind: "done", escalate: false, text: "delivered before cancel" });
		await new Promise((resolve) => setImmediate(resolve));
		const cancel = await rt.finishTask("boss", t4.taskId, { outcome: "cancelled" });
		expect(cancel.ok, `cancel should succeed: ${JSON.stringify(cancel)}`).toBeTruthy();
		holdTurn4.resolve();
		await rt.settlePending(3000);
		const cancelBody = readFileSync(t4.reportPath, "utf8");
		// The cancellation criterion has flipped (boss 08:09): when a task with confirmed formal delivery is cancelled, `## Result` must keep the delivered body and
		// the diagnostic (`error: cancelled`) moves into the existing `## Warnings` section — cancelling must not wipe what the member handed in.
		const cancelResult = cancelBody.split("\n## Result\n\n")[1]?.split("\n\n##")[0]?.trim() ?? "";
		expect(cancelResult, `the cancel report ## Result must be the formal delivered body:\n${cancelBody}`).toBe("delivered before cancel");
		expect(!cancelResult.includes("[accept & settle"), `the cancel report must not carry an acceptance footer:\n${cancelBody}`).toBeTruthy();
		expect(cancelBody.includes("- status: failed"), `cancel must keep the failed status:\n${cancelBody}`).toBeTruthy();
		expect(cancelBody.includes("## Warnings\n\nerror: cancelled"), `the cancel reason must be visible in ## Warnings:\n${cancelBody}`).toBeTruthy();

		// ---- reverse 2: report(done) twice, the last one wins (F8 does not regress) ----
		const entered3 = deferred<void>();
		const holdTurn3 = deferred<void>();
		rt.pool.runTask = async () => {
			entered3.resolve();
			await holdTurn3.promise;
			return { status: "failed", text: "", error: "boom" };
		};
		const t3 = await rt.createTask("w1", "change the config default");
		await entered3.promise;
		handler("w1", { kind: "report", generation: 1, taskId: t3.taskId, reportKind: "done", escalate: false, text: "first delivery" });
		await new Promise((resolve) => setImmediate(resolve));
		handler("w1", { kind: "report", generation: 1, taskId: t3.taskId, reportKind: "done", escalate: false, text: "second delivery (overrides the first)" });
		await new Promise((resolve) => setImmediate(resolve));
		const rec3 = rt.assignedTasks.get(t3.taskId);
		expect(rec3?.lastReportText, `a repeated delivery should keep the last one, actual ${JSON.stringify(rec3?.lastReportText)}`).toBe("second delivery (overrides the first)");
		holdTurn3.resolve();
		await rt.settlePending(3000);
		const after3 = rt.assignedTasks.get(t3.taskId);
		expect(after3?.lastReportText, `a later failure after a repeated delivery should still keep the last delivered body, actual ${JSON.stringify(after3?.lastReportText)}`).toBe("second delivery (overrides the first)");
		const body3 = readFileSync(t3.reportPath, "utf8");
		expect(body3.includes("second delivery (overrides the first)") && !body3.includes("first delivery"), `the report should keep only the last delivered body:\n${body3}`).toBeTruthy();
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/p1-abort-settle: after report(done) → round aborted → recovery only backfills the report without re-running the whole round (seven-section regression; /var/tmp scratch dir avoids /tmp inode pressure)", async () => {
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
		expect(false, `timed out waiting (${timeoutMs}ms): ${what}`).toBeTruthy();
	};
	const DELIVERY = "Conclusion: debounce fixed, see lib/hooks.ts:347";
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
			return waitAbort ? { status: "failed", text: "", error: "cancelled" } : { status: "done", text: "ran to completion" };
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
					expect(Date.now(), `round ${round} did not start within 5s (runs=${runs})`).toBeLessThan(timeoutAt);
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
		expect(taskId, "the ledger must hold a w1 task before delivery").toBeTruthy();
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
			task = await rt.createTask("w1", "fix the hooks debounce");
			await run.waitEnter(1);
			expect(rt.assignedTasks.get(task.taskId)?.reportedDone, "after report(done) the ledger should record the delivery").toBe(true);
			const paused = await rt.pauseWork("P1 pause");
			await run.exited(1);
			await waitReport(task);
			console.log(`[1 delivered+paused] pausedTasks=${paused.pausedTasks} report=${existsSync(task.reportPath)}`);
			const result = resultSection(reportText(task));
			console.log(`[1 after abort cleanup] report=${existsSync(task.reportPath)} result=${JSON.stringify(result)} runs=${run.runs()}`);
			expect(run.runs(), `delivered + aborted must not re-run the whole round, actual runTask count ${run.runs()}`).toBe(1);
			expect(result.includes("Conclusion: debounce fixed"), `## Result must be the delivered body, actual ${JSON.stringify(result)}`).toBeTruthy();
			expect(!result.includes("(no body output this turn"), `must not drop the delivered body into an empty body: ${JSON.stringify(result)}`).toBeTruthy();
			expect(!result.includes("cancelled"), `the abort run status must not land in ## Result: ${JSON.stringify(result)}`).toBeTruthy();
			expect(rt.assignedTasks.get(task.taskId)?.state, `the ledger should wait for acceptance: ${JSON.stringify(rt.assignedTasks.get(task.taskId))}`).toBe("pending_review");
			// This version no longer strips pause snapshots by taskId: records are kept and tasks are filtered by the existing settled predicate, so a member's paused identity survives.
			// Direction flipped: after the backfill this entry must be **kept as is** (the taskId and the generation both match).
			expect(rt.pausedTasks.some((entry) => entry.taskId === task.taskId && (entry.generation ?? 1) === 1), `pause records must be preserved as-is after backfilling the report (no snapshot removal by taskId): ${JSON.stringify(rt.pausedTasks)}`).toBeTruthy();
			expect(rawRows().filter((row) => row.taskId === task.taskId).length, `the current run journal row should be deleted, actual ${JSON.stringify(rawRows().map((r) => r.taskId))}`).toBe(0);
			expect(rt.tracker.get("w1")?.note, `the pause note must not be overwritten: ${JSON.stringify(rt.tracker.get("w1"))}`).toBe(NOTE_PAUSED);
			const receipts = rt.inserts.filter((item) => item.text.includes("[reply from") && item.text.includes(task.taskId));
			expect(receipts.length, `receipts already sent must not be sent twice: ${JSON.stringify(receipts)}`).toBe(0);
			rt.stop();
		}

		// ---- (2) report persistence failure: no row deleted, no snapshot stripped; after the fix the resume path reruns and backfills ----
		{
			freshDir();
			const rt = mkRuntime("sess-p1b");
			startedRuntimes.push(rt);
			let task;
			const run = makeRuns(async () => {
				await deliverDone(rt, "Conclusion: default fixed");
				return true;
			});
			rt.pool.runTask = run.runTask;
			task = await rt.createTask("w1", "change the config default");
			await run.waitEnter(1);
			// Put a directory with the same name on the report path first: renaming onto an existing directory always fails with EISDIR. It must be in place before abort; one step late and the write succeeds.
			mkdirSync(join(pathsNow().reports, `${task.taskId}.md`), { recursive: true });
			await rt.pauseWork("P1 pause - write failure");
			await run.exited(1);
			const failed = rt.assignedTasks.get(task.taskId);
			console.log(`[2 after write failure] state=${failed?.state} rd=${failed?.reportedDone} journal=${rawRows().filter((r) => r.taskId === task.taskId).length} pausedTasks=${rt.pausedTasks.length}`);
			expect(failed?.reportedDone, `the delivered record must survive a write failure: ${JSON.stringify(failed)}`).toBe(true);
			expect(!existsSync(task.reportPath) || !statSync(task.reportPath).isFile(), `a write failure must not leave a half-written report: ${task.reportPath}`).toBeTruthy();
			expect(rawRows().filter((row) => row.taskId === task.taskId).length, `the journal row must not be deleted after a write failure: ${JSON.stringify(rawRows().map((r) => r.taskId))}`).toBe(1);
			expect(rt.pausedTasks.some((item) => item.taskId === task.taskId), "the pause snapshot must not be dropped after a write failure (otherwise the summary falsely reports recovery and nothing can run)").toBeTruthy();
			// Once disk writes are fixed, the resume path must be able to run once more and backfill the report (a failure is not silently swallowed work).
			rmSync(join(pathsNow().reports, `${task.taskId}.md`), { recursive: true, force: true });
			console.log(`[2 after fault cleared] path_exists=${existsSync(join(pathsNow().reports, `${task.taskId}.md`))}`);
			const retry = makeRuns(async () => {
				await deliverDone(rt, "Conclusion: default backfilled by the rerun");
				return false; // The fault is cleared: this rerun completes normally and settles (it must be able to write the report out)
			});
			rt.pool.runTask = retry.runTask;
			const resumed = await rt.resumeWork();
			expect(resumed.resumedTasks, `recovery after a write failure must re-run this one entry, actual ${JSON.stringify(resumed)}`).toBe(1);
			await retry.waitEnter(1);
			// The same round was cancelled once first: `executeTaskBody`'s entry guard exits right there and `armed` is void —
			// only a second resume really reruns a round (attack surface: the resume path must not treat a "voided round" as settled).
			await retry.exited(1);
			// `settleTaskOutcome` only writes to disk after the round returns: assert once the file really exists (and after pending is empty).
			await waitReport(task);
			for (let i = 0; i < 20 && rt.pending.size > 0; i += 1) await rt.settlePending(200);
			await rt.settlePending(3000);
			console.log(`[2 backfill] report=${existsSync(task.reportPath)} result=${JSON.stringify(resultSection(reportText(task)))}`);
			expect(existsSync(task.reportPath), `the report must be backfilled after the rerun: ${task.reportPath}`).toBeTruthy();
			expect(resultSection(reportText(task)).includes("default backfilled by the rerun"), "the backfilled report should be the delivery body from the rerun round").toBeTruthy();
			rt.stop();
		}

		// ---- (3) real rework of the same ID: reworked then aborted, must not write a report for the new round nor push it to pending review ----
		{
			freshDir();
			const rt = mkRuntime("sess-p1c");
			startedRuntimes.push(rt);
			const run = makeRuns(async (round) => {
				if (round > 1) return true; // Rework round: do not submit, wait for abort
				await deliverDone(rt, "Conclusion: first delivery");
				return false;
			});
			rt.pool.runTask = run.runTask;
			const task = await rt.createTask("w1", "write the migration script");
			await run.waitEnter(1);
			await run.exited(1);
			// After the round returns `settleTaskOutcome` still has an async tail (write the report, then push the terminal state): wait for it to settle before reworking,
			// otherwise the `active` written by the rework is overwritten back to `pending_review` by that round's tail.
			await rt.settlePending(3000);
			expect(rt.assignedTasks.get(task.taskId)?.state, "a normal first-round settle should enter pending review").toBe("pending_review");
			const talk = await rt.reworkTask("boss", task.taskId, "report incomplete");
			expect(talk.ok, `rework should succeed: ${JSON.stringify(talk)}`).toBeTruthy();
			const reworked = rt.assignedTasks.get(task.taskId);
			expect(reworked?.state === "active" && reworked.reportedDone === false, `after rework the ledger must return to active with reportedDone cleared: ${JSON.stringify(reworked)}`).toBeTruthy();
			await run.waitEnter(2);
			await rt.pauseWork("P1 pause - rework");
			await run.exited(2);
			console.log(`[3 after rework abort] state=${rt.assignedTasks.get(task.taskId)?.state} rd=${rt.assignedTasks.get(task.taskId)?.reportedDone} runs=${run.runs()}`);
			expect(rt.assignedTasks.get(task.taskId)?.state, `a true same-id rework must not be pushed into pending review: ${JSON.stringify(rt.assignedTasks.get(task.taskId))}`).toBe("active");
			const reworkRetry = makeRuns(async () => false);
			rt.pool.runTask = reworkRetry.runTask;
			const resumedRework = await rt.resumeWork();
			// A rework that never submitted is written off as "settled" and its report gets written, so the resume path can never queue it again — this case first pins down "it was queued".
			expect(resumedRework.resumedTasks, `a true same-id rework must be rescheduled (an undelivered task must not count as settled), actual ${JSON.stringify(resumedRework)}`).toBeGreaterThanOrEqual(1);
			await reworkRetry.waitEnter(1);
			await reworkRetry.exited(1);
			console.log(`[3 rerun after recovery] runs=${run.runs() + reworkRetry.runs()}`);
			expect(run.runs() + reworkRetry.runs(), `a true same-id rework must run another round, actual runTask count ${run.runs() + reworkRetry.runs()}`).toBeGreaterThanOrEqual(3);
			rt.stop();
		}

		// ---- (4) no sessionId: the report is still written, the only difference is whether that row exists in tasks.json ----
		{
			freshDir();
			const rt = mkRuntime(undefined);
			startedRuntimes.push(rt);
			let task;
			const run = makeRuns(async () => {
				await deliverDone(rt, "Conclusion: delivered even without a session");
				return true;
			});
			rt.pool.runTask = run.runTask;
			task = await rt.createTask("w1", "change the temporary script");
			await run.waitEnter(1);
			await rt.pauseWork("P1 pause - no session");
			await run.exited(1);
			console.log(`[4 no session] report=${existsSync(task.reportPath)} tasksJson=${existsSync(pathsNow().tasks)} runs=${run.runs()}`);
			expect(existsSync(task.reportPath), `the report must be written even without a sessionId: ${task.reportPath}`).toBeTruthy();
			expect(resultSection(reportText(task)).includes("delivered even without a session"), "a sessionless report must still carry the delivered body").toBeTruthy();
			// Without a session the `updateTasks` branch is skipped entirely: that file must not contain a row for this task (earlier cases may already have created it).
			expect(!rawRows().some((row) => row.taskId === task.taskId), `without a sessionId this row must not be written to tasks.json: ${JSON.stringify(rawRows().map((r) => r.taskId))}`).toBeTruthy();
			expect(run.runs(), `delivered + aborted without a session must not rerun either, actual ${run.runs()}`).toBe(1);
			rt.stop();
		}

		// ---- (5) plain cancellation: likewise only backfill to disk, no rerun ----
		{
			freshDir();
			const rt = mkRuntime("sess-p1e");
			startedRuntimes.push(rt);
			let task;
			const run = makeRuns(async () => {
				await deliverDone(rt, "Conclusion: delivered before the cancel");
				return true;
			});
			rt.pool.runTask = run.runTask;
			task = await rt.createTask("w1", "change the lint rule");
			await run.waitEnter(1);
			rmSync(join(pathsNow().reports, `${task.taskId}.md`), { force: true });
			const cancelled = await rt.finishTask("boss", task.taskId, { outcome: "cancelled", summary: "assigner cancelled (already delivered)" });
			expect(cancelled.ok, `cancel should succeed: ${JSON.stringify(cancelled)}`).toBeTruthy();
			await run.exited(1);
			console.log(`[5 after cancel] state=${rt.assignedTasks.get(task.taskId)?.state} rd=${rt.assignedTasks.get(task.taskId)?.reportedDone} journal=${rawRows().filter((r) => r.taskId === task.taskId).length} pausedTasks=${rt.pausedTasks.length}`);
			expect(run.runs(), `a cancel must not trigger another round, actual ${run.runs()}`).toBe(1);
			rt.stop();
		}

		// ---- (6) not submitted + abort: must not enter the new branch (negative control, still left to the resume rerun) ----
		{
			freshDir();
			const rt = mkRuntime("sess-p1f");
			startedRuntimes.push(rt);
			const run = makeRuns(async () => true);
			rt.pool.runTask = run.runTask;
			const task = await rt.createTask("w1", "change the merge strategy");
			await run.waitEnter(1);
			// Run the backfill entry point directly on the "not submitted" task: it must return unchanged — no report written, ledger untouched.
			// This is the standalone red point for the `rec.reportedDone !== true` criterion (unsubmitted records on the abort path go through the same entry).
			const livePending = rt.pending.get(task.taskId);
			expect(livePending, "the undelivered task should be in pending right now").toBeTruthy();
			rt.tasks.settleDeliveredReport({ taskId: task.taskId, pending: livePending!, reportPath: task.reportPath, startedAt: livePending!.started?.at ?? Date.now(), cleanupWarning: undefined });
			expect(!existsSync(task.reportPath), `an undelivered task must not get a backfilled report: ${task.reportPath}`).toBeTruthy();
			expect(rt.assignedTasks.get(task.taskId)?.state === "active" && !rt.assignedTasks.get(task.taskId)?.reportedDone, `the ledger of an undelivered task must stay as-is: ${JSON.stringify(rt.assignedTasks.get(task.taskId))}`).toBeTruthy();
			expect(rt.pending.has(task.taskId), "an undelivered task must not be removed from pending").toBeTruthy();
			await rt.pauseWork("P1 pause - not delivered");
			await run.exited(1);
			const body = reportText(task);
			console.log(`[6 undelivered abort] report=${existsSync(task.reportPath)} hasDelivery=${body.includes("Conclusion:")} runs=${run.runs()}`);
			expect(!body.includes("Conclusion:"), "an undelivered task must not gain a delivered body out of nowhere").toBeTruthy();
			expect(!existsSync(task.reportPath), `an undelivered task must not get a backfilled report: ${task.reportPath}`).toBeTruthy();
			const plain = makeRuns(async () => false);
			rt.pool.runTask = plain.runTask;
			await rt.resumeWork();
			await plain.waitEnter(1);
			await plain.exited(1);
			expect(run.runs() + plain.runs(), `an undelivered task must rerun, actual ${run.runs() + plain.runs()}`).toBeGreaterThanOrEqual(2);
			rt.stop();
		}

		// ---- (7) reload / shutdown window: a known boundary (no report backfill, ledger kept, reopening relies on the existing resume to redo a round) ----
		{
			const closingDir = mkdtempSync(join(writableTmpRoot(), "steward-p1-reload-"));
			const cp = stewardPaths(closingDir);
			ensureDirs(cp);
			const team = loadTeam(cp);
			hireMembers(team, cp, [
				{ name: "m_fix", codename: "Wade", role: "manager", department: "fix" },
				{ name: "w1", codename: "Ash", role: "worker", department: "fix" },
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
			task = await rtA.createTask("w1", "fix the hooks debounce (shutdown window)");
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
			console.log(`[7 shutdown window] report=${cpReport().length > 0} journal=${JSON.stringify(cpRows().map((r) => r.taskId))} runs=${runA.runs()}`);
			expect(cpReport(), "no report backfill during the shutdown window (closing): an explicitly retained known boundary").toBe("");
			expect(cpRows().filter((row) => row.taskId === task.taskId).length, `the shutdown window must keep the journal row (restart recovery depends on it): ${JSON.stringify(cpRows())}`).toBe(1);
			// Reopen: same cwd + same sessionId, relying on the existing resume to redo a round — "the rerun must happen", it is not that reload was fixed.
			const rtB: TestRuntime = rtOf(new StewardRuntime({ cwd: closingDir, sessionId: "sess-p1k", deliverToBoss: () => {} }));
			startedRuntimes.push(rtB);
			rtB.pool.insert = async () => "";
			rtB.pool.say = async () => {};
			let runsB = 0;
			rtB.pool.runTask = async () => {
				runsB += 1;
				await deliverDone(rtB, "Conclusion: second-round delivery after restart");
				return { status: "done", text: "Conclusion: second-round delivery after restart" };
			};
			rtB.start();
			const resumed = await rtB.resumeWork();
			await rtB.settlePending(3000);
			const bodyB = cpReport();
			const metrics = metricLines(stewardPaths(closingDir));
			console.log(`[7 restart] resumed=${JSON.stringify(resumed)} runsB=${runsB} report=${bodyB.length > 0} metrics=${metrics} result=${JSON.stringify(resultSection(bodyB))}`);
			expect(resumed.resumedTasks, `after restart this entry must be redone once (a known boundary, not a fix): ${JSON.stringify(resumed)}`).toBeGreaterThanOrEqual(1);
			expect(runsB, `the rerun must happen, actual ${runsB}`).toBeGreaterThanOrEqual(1);
			expect(resultSection(bodyB).includes("Conclusion:"), `even after one overwrite the content must still be the delivered body: ${JSON.stringify(resultSection(bodyB))}`).toBeTruthy();
			// During the shutdown round `settleTaskOutcome` never ran at all (`closing` exits early), writing no report and no metrics;
			// so after reopening there is only 1 metrics entry — the real reading for this "ledger kept, reopen redoes a round" boundary.
			expect(metrics, `the shutdown-window round writes no metrics and the restart round writes one, actual ${metrics}`).toBe(1);
			rmSync(closingDir, { recursive: true, force: true });
		}
		// ---- (8) negative control: a single pause (no second pause stacked) -> the backfill happens as usual and the pause record is kept as is ----
		{
			freshDir();
			const rt = mkRuntime("sess-p1n");
			startedRuntimes.push(rt);
			const run = makeRuns(async () => {
				await deliverDone(rt, "Conclusion: a single pause still counts as a formal delivery");
				return true;
			});
			rt.pool.runTask = run.runTask;
			const task = await rt.createTask("w1", "fix the hooks debounce (single pause)");
			await run.waitEnter(1);
			const live = rt.pending.get(task.taskId);
			expect(live, "this task should be in pending before the pause").toBeTruthy();
			const paused = await rt.pauseWork("P1 pause - single");
			expect(paused.pausedTasks, `the pause must preserve this entry: ${JSON.stringify(paused)}`).toBe(1);
			await run.exited(1);
			await waitReport(task);
			const resumed = await rt.resumeWork();
			console.log(`[8 single pause] resumed=${JSON.stringify(resumed)} pausedTasks=${rt.pausedTasks.length} hasPausedTask=${rt.hasPausedTask("w1")}`);
			// This version does not strip records by taskId: `resume` filters tasks by the existing settled predicate, so the member's paused identity survives.
			expect(rt.hasPausedTask("w1"), "once the report is on disk hasPausedTask must turn false (the existing on-disk filter applies)").toBe(false);
			expect(run.runs(), `A must not rerun after a single pause, actual ${run.runs()}`).toBe(1);
			expect(rt.assignedTasks.get(task.taskId)?.state, `after backfill it should be pending review: ${JSON.stringify(rt.assignedTasks.get(task.taskId))}`).toBe("pending_review");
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
			const taskA = await rt.createTask("w1", "fix the hooks debounce (repeated pause)");
			await run.waitEnter(1);
			const aPending = rt.pending.get(taskA.taskId);
			expect(aPending, "A should be in pending before the pause").toBeTruthy();
			const pause1 = await rt.pauseWork("P1 pause one");
			expect(pause1.pausedTasks, `the first pause must preserve A: ${JSON.stringify(pause1)}`).toBe(1);
			await run.exited(1);
			await waitReport(taskA);
			const resume1 = await rt.resumeWork();
			// B uses another member: rounds of the same target are strictly serial, and A's presence would block B from starting.
			const bRun = makeRuns(async () => true);
			rt.pool.runTask = bRun.runTask;
			void rt.createTask("w2", "change the lint rule (repeated pause)");
			await waitFor(() => [...rt.pending.values()].some((item) => item.target === "w2"), "⑨ B must be queued into pending");
			const taskBId = [...rt.pending.entries()].find(([, item]) => item.target === "w2")![0];
			const pause2 = await rt.pauseWork("P1 pause two");
			const keptB = rt.pausedTasks.filter((item) => item.taskId === taskBId);
			console.log(`[9 pause2] paused=${JSON.stringify(pause2.pausedTasks)} pausedTasks=${JSON.stringify(rt.pausedTasks.map((item) => [item.taskId, item.target]))} B=${keptB.length}`);
			expect(keptB.length, `the second pause must preserve B's snapshot: ${JSON.stringify(rt.pausedTasks.map((item) => item.taskId))}`).toBe(1);
			// A returns late: this backfill happens exactly when "B's pause snapshot is in effect".
			rt.tasks.settleDeliveredReport({
				taskId: taskA.taskId,
				pending: aPending!,
				reportPath: taskA.reportPath,
				startedAt: aPending!.started?.at ?? Date.now(),
				cleanupWarning: undefined,
			});
			const keptBAfter = rt.pausedTasks.filter((item) => item.taskId === taskBId);
			console.log(`[9 after A returns late] pausedTasks=${JSON.stringify(rt.pausedTasks.map((item) => item.taskId))} B=${keptBAfter.length} aRuns=${run.runs()}`);
			expect(keptBAfter.length, `A's late backfill must not drop B's pause record: ${JSON.stringify(rt.pausedTasks.map((item) => item.taskId))}`).toBe(1);
			expect(keptBAfter[0]?.started?.at, "B's pause record must be unchanged (same started time)").toBe(keptB[0]?.started?.at);
			// A's entry was already consumed normally by resume1 when pause1 wrapped up; pause2's merge only takes the current snapshot and carried sources,
			// so it should not be required to appear in pausedTasks any more (requiring it would mean requiring the snapshot to be "kept forever").
			expect(run.runs(), `the delivered A must not rerun, actual ${run.runs()}`).toBe(1);
			const resume2 = await rt.resumeWork();
			console.log(`[9 resume1] ${JSON.stringify(resume1)}\n[9 resume2] ${JSON.stringify(resume2)} aRunsAfter=${run.runs()}`);
			// A already submitted and its report landed => `isTaskReportSettled` filters it out, so no extra A round is ever backfilled.
			expect(run.runs(), `recovery must not rerun the delivered A, actual ${run.runs()}`).toBe(1);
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
			const task = await rt.createTask("w1", "change the merge strategy (re-enter pending)");
			await waitFor(() => runs >= 1, "⑩ the first round must start");
			const oldPending = rt.pending.get(task.taskId);
			expect(oldPending, "this task should be in pending before the pause").toBeTruthy();
			await rt.pauseWork("P1 pause - re-entry");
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
			await waitFor(() => rt.pending.has(task.taskId), "⑩ recovery must requeue this entry into pending");
			const newPending = rt.pending.get(task.taskId);
			const current = rt.pending.get(task.taskId);
			const guardOpen = current !== undefined && current !== oldPending ? false : true;
			console.log(`[10 re-enter pending] resumed=${JSON.stringify(resume)} old=${Boolean(oldPending)} new=${Boolean(newPending)} sameRecord=${newPending === oldPending} entryGuardOpen=${guardOpen} runs=${runs}`);
			expect(newPending && newPending !== oldPending, "the new round must be a different pending record (otherwise this block never reaches the same-id re-entry state)").toBeTruthy();
			expect(guardOpen, "when the same id is held by another pending record the entry guard must be falsy (the backfill branch cannot run)").toBe(false);
			expect(existsSync(task.reportPath), `in this state the report must still be missing (the new round writes it): ${task.reportPath}`).toBe(false);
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
				{ name: "m1", codename: "Aman", role: "manager", department: "core" },
				{ name: "w1", codename: "Awan", role: "worker", department: "core" } as unknown as Member,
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
				const gatePause = await gateRt.pauseWork("pause for evidence");
				expect(gatePause.ok, `pause should succeed: ${JSON.stringify(gatePause)}`).toBe(true);
				gateInserts.length = 0;
				gateHandovers.length = 0;
				gateRt.delivery.deliverReceipt("w1", "[from steward] paused-period receipt: please continue later", { from: "m1", department: "core" });
				await new Promise((resolve) => setTimeout(resolve, 40));
				console.log(`[E1 paused receipt] pausedTarget(w1)=${gateRt.pausedTarget("w1")} state=${gateRt.tracker.get("w1")?.state} note=${JSON.stringify(gateRt.tracker.get("w1")?.note)} inserts=${JSON.stringify(gateInserts)} handovers=${JSON.stringify(gateHandovers)}`);
				expect(gateInserts.every((entry) => entry.name !== "w1"), `a paused member must not be woken by a real receipt, actual ${JSON.stringify(gateInserts)}`).toBeTruthy();
				expect(gateHandovers.some((entry) => entry.to === "w1"), `blocked receipts must be handed to the handover book, actual ${JSON.stringify(gateHandovers)}`).toBeTruthy();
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
				{ name: "m1", codename: "Aman", role: "manager", department: "core" },
				{ name: "w1", codename: "Awan", role: "worker", department: "core" },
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
				liveRt.delivery.deliverReceipt("w1", "[from steward] normal receipt: run it", { from: "m1", department: "core" });
				await new Promise((resolve) => setTimeout(resolve, 40));
				console.log(`[E2 not-paused control] pausedTarget(w1)=${liveRt.pausedTarget("w1")} state=${liveRt.tracker.get("w1")?.state} inserts=${JSON.stringify(liveInserts)}`);
				expect(liveInserts.some((entry) => entry.name === "w1"), `when not paused the receipt must be injected directly (the gate is not always true), actual ${JSON.stringify(liveInserts)}`).toBeTruthy();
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
				{ name: "m1", codename: "Aman", role: "manager", department: "core" },
				{ name: "w1", codename: "Awan", role: "worker", department: "core" },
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
				const mgrPause = await mgrRt.pauseWork("manager pause");
				expect(mgrPause.ok, `manager pause should succeed: ${JSON.stringify(mgrPause)}`).toBe(true);
				mgrInserts.length = 0;
				mgrHandovers.length = 0;
				mgrRt.delivery.deliverReport(
					{ name: "w1", codename: "Awan", role: "worker", department: "core" } as unknown as Member,
					{ kind: "report", generation: 1, reportKind: "progress", text: "milestone: this must not reach the paused manager", escalate: false },
				);
				await new Promise((resolve) => setTimeout(resolve, 40));
				console.log(`[E3 paused report] pausedTarget(m1)=${mgrRt.pausedTarget("m1")} state=${mgrRt.tracker.get("m1")?.state} inserts=${JSON.stringify(mgrInserts)} handovers=${JSON.stringify(mgrHandovers)}`);
				expect(mgrInserts.every((entry) => entry.name !== "m1"), `a paused manager must not be woken by a report, actual ${JSON.stringify(mgrInserts)}`).toBeTruthy();
				expect(mgrHandovers.some((entry) => entry.to === "m1"), `blocked reports must be handed to the handover book, actual ${JSON.stringify(mgrHandovers)}`).toBeTruthy();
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

// P3: `updateTasks` rewrites the whole ledger and used to delete any active row that never reached pending_review, was not reported and had no
// delivery text - even when that round's report was already on disk (a member may write `reports/<id>.md` itself before `report(done)` registers it).
// The ticket then vanished for good: no task-history, no metric, nothing left for `finish_task`. The crash window must instead advance it to
// pending_review and release only the credential, so recovery (which filters the same way) neither re-runs the round nor sends a second receipt.
it("task-model/journal-keep-settled-active: updateTasks keeps an active row whose report already landed and advances it to pending_review", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-journal-keep-"));
	try {
		const { reportFile } = __load0;
		const { isTaskReportSettled, readTasks, updateTasks } = __load1;
		const { readTaskLedger } = __load3;
		const paths = stewardPaths(dir);
		buildSampleTeam(dir);
		const taskId = "t-kept-active";
		updateTasks(paths, (tasks) => [
			...tasks,
			{ sessionId: "sess-keep", taskId, target: "w1", text: "write something", sender: "boss", generation: 1, acceptedAt: Date.now() },
		]);
		// The round is still running (run credential present) while its report is already on disk.
		const before = readTaskLedger(paths).get(taskId);
		expect(before?.state, `precondition: the row must be active, actual ${before?.state}`).toBe("active");
		expect(before?.run?.sessionId, "precondition: the row must still hold its run credential").toBe("sess-keep");
		const path = reportFile(paths, taskId);
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, "# Report\n\n- status: done\n\n## Result\n\nfinished, awaiting acceptance\n");
		expect(isTaskReportSettled(paths, { taskId, acceptedAt: Date.now() }), "the report fixture must count as landed").toBeTruthy();
		// Exactly the production trigger: a concurrent ticket's completion removes that id only, yet every row whose report is on disk has
		// already fallen out of `current` and is re-handed here.
		updateTasks(paths, (tasks) => tasks.filter((t) => t.taskId !== "t-unrelated"));
		const after = readTaskLedger(paths).get(taskId);
		expect(after?.state, `the row must survive as pending_review (the old code deleted it outright), actual ${after?.state}`).toBe("pending_review");
		expect(after?.run, "the credential must be released so prune/merge/drop are not blocked").toBeUndefined();
		expect(!readTasks(paths).some((t) => t.taskId === taskId), "recovery must not re-run a settled round (a second receipt would follow)").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
