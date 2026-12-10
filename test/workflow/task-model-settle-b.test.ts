import { expect, it } from "vitest";
import { buildSampleTeam, rtOf, type TestRuntime } from "./_task-model-fixture.ts";
import { stewardPaths, } from "../../src/project/paths.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";

import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("task-model/cancel-keeps-delivery: finishTask(cancelled) must not erase a confirmed formal delivery body", async () => {
	const writableTmpRoot = () => {
		try {
			accessSync("/var/tmp", constants.W_OK);
			return "/var/tmp";
		} catch {
			return tmpdir();
		}
	};
	const freshDir = () => mkdtempSync(join(writableTmpRoot(), "steward-cancel-delivery-"));
	const DELIVERY = "Conclusion: formal delivery body, from report(done)";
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
			const task = await rt.createTask("w1", "fix hooks debounce");
			await deliverDone(rt, task, DELIVERY);
			gate.resolve();
			await rt.settlePending(2000);
			const rec = rt.assignedTasks.get(task.taskId);
			expect(rec?.reportedDone === true && rec.lastReportText === DELIVERY, `① precondition: the ledger should confirm the formal delivery: ${JSON.stringify(rec)}`).toBeTruthy();
			expect(reportBody(task).includes(DELIVERY), "① precondition: a normally settled report should already have the delivery body").toBeTruthy();
			const cancelled = await rt.finishTask("boss", task.taskId, { outcome: "cancelled", summary: "cancelled by the assigner" });
			expect(cancelled.ok, `① the cancel should succeed: ${JSON.stringify(cancelled)}`).toBeTruthy();
			const body = reportBody(task);
			console.log(`[① ## Result after cancel] ${JSON.stringify(resultSection(body))}`);
			console.log(`[① status line after cancel] ${body.split("\n").find((line) => line.startsWith("- status:"))}`);
			console.log(`[① ## Warnings after cancel] ${JSON.stringify(warningsSection(body))}`);
			expect(resultSection(body), `① ## Result must equal the formal delivery body verbatim, actual ${JSON.stringify(resultSection(body))}`).toBe(DELIVERY);
			expect(!resultSection(body).includes("[accept & settle"), "① ## Result must not carry an acceptance footer").toBeTruthy();
			expect(body.includes("- status: failed"), "① the cancel must keep the failed status").toBeTruthy();
			expect(warningsSection(body).includes("error: cancelled"), `① the cancel reason must stay visible (## Warnings), actual ${JSON.stringify(warningsSection(body))}`).toBeTruthy();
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
			const task = await rt.createTask("w1", "change the merge strategy");
			gate.resolve();
			await rt.settlePending(2000);
			const rec = rt.assignedTasks.get(task.taskId);
			expect(!rec?.lastReportText, `② precondition: the ledger must not have a formal delivery body: ${JSON.stringify(rec)}`).toBeTruthy();
			// Make the cancel really reach the overwrite: with no old report on disk `finishTask` must write one for `## Result` to be observable.
			rmSync(task.reportPath, { force: true });
			const cancelled = await rt.finishTask("boss", task.taskId, { outcome: "cancelled" });
			expect(cancelled.ok, `② the cancel should succeed: ${JSON.stringify(cancelled)}`).toBeTruthy();
			const body = reportBody(task);
			console.log(`[② ## Result after informal cancel] ${JSON.stringify(resultSection(body))}`);
			expect(resultSection(body), `② without a formal delivery ## Result must stay the failure diagnostic, actual ${JSON.stringify(resultSection(body))}`).toBe("error: cancelled");
			expect(!resultSection(body).includes("[accept & settle"), "② ## Result must not carry an acceptance footer").toBeTruthy();
			expect(!resultSection(body).includes("The task was cancelled by the assigner."), "② the cancel text must not masquerade as the body").toBeTruthy();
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
			const task = await rt.createTask("w1", "change lint rules");
			await opened;
			await deliverDone(rt, task, DELIVERY);
			expect(rt.assignedTasks.get(task.taskId)?.reportedDone, "③ precondition: the formal delivery should already be submitted in the turn").toBe(true);
			// Simulate "the report is already on disk with the right body": put the body there first.
			mkdirSync(join(stewardPaths(dir).reports), { recursive: true });
			const seeded = ["# Seeded report", "", "## Result", "", DELIVERY, ""].join("\n");
			writeFileSync(task.reportPath, seeded, "utf8");
			const cancelled = await rt.finishTask("boss", task.taskId, { outcome: "cancelled", summary: "departure cancel" });
			expect(cancelled.ok, `③ the cancel should succeed: ${JSON.stringify(cancelled)}`).toBeTruthy();
			expect(aborted, "③ cancelling a running task must abort the member turn").toBeTruthy();
			await rt.settlePending(2000);
			const body = reportBody(task);
			console.log(`[③ ## Result after landing on disk] ${JSON.stringify(resultSection(body))}`);
			console.log(`[③ prefix before landing on disk] ${JSON.stringify(body.slice(0, 40))}`);
			expect(resultSection(body), `③ the overwrite must not replace the body, actual ${JSON.stringify(resultSection(body))}`).toBe(DELIVERY);
			expect(!resultSection(body).includes("[accept & settle"), "③ ## Result must not carry an acceptance footer").toBeTruthy();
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
			const task = await rt.createTask("w1", "change prompt constants");
			await deliverDone(rt, task, DELIVERY);
			gate.resolve();
			await rt.settlePending(2000);
			const accepted = await rt.finishTask("boss", task.taskId, { outcome: "done", summary: "accepted" });
			expect(accepted.ok, `④ the acceptance should succeed: ${JSON.stringify(accepted)}`).toBeTruthy();
			const body = reportBody(task);
			const expected = `${DELIVERY}\n\n[accept & settle · boss] accepted`;
			console.log(`[④ ## Result after done acceptance] ${JSON.stringify(resultSection(body))}`);
			expect(resultSection(body), `④ ## Result after done acceptance must be verbatim identical to before, actual ${JSON.stringify(resultSection(body))}`).toBe(expected);
			expect(!body.includes("## Warnings"), "④ done acceptance must not add a ## Warnings section").toBeTruthy();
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
			const task = await rt.createTask("w1", "update the changelog");
			gate.resolve();
			await rt.settlePending(2000);
			expect(!rt.assignedTasks.get(task.taskId)?.lastReportText, "⑤ precondition: the ledger must not have a formal delivery body").toBeTruthy();
			// `finishTask` writes the fallback report only when no old report exists on disk, which is when the fallback string is observable.
			rmSync(task.reportPath, { force: true });
			const accepted = await rt.finishTask("boss", task.taskId, { outcome: "done" });
			expect(accepted.ok, `⑤ the acceptance should succeed: ${JSON.stringify(accepted)}`).toBeTruthy();
			const body = reportBody(task);
			console.log(`[⑤ ## Result for acceptance without a body] ${JSON.stringify(resultSection(body))}`);
			expect(resultSection(body), `⑤ the fallback string must stay verbatim, actual ${JSON.stringify(resultSection(body))}`).toBe("The task was accepted and settled by the assigner.");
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
			const task = await rt.createTask("w1", "update the release script");
			await rt.settlePending(2000);
			const rec = rt.assignedTasks.get(task.taskId);
			expect(rec?.lastReportText === "Failed: boom" && rec.reportedDone !== true, `⑥ precondition: the ledger should hold failure text without a confirmed delivery: ${JSON.stringify(rec)}`).toBeTruthy();
			rmSync(task.reportPath, { force: true });
			const cancelled = await rt.finishTask("boss", task.taskId, { outcome: "cancelled" });
			expect(cancelled.ok, `⑥ the cancel should succeed: ${JSON.stringify(cancelled)}`).toBeTruthy();
			const body = reportBody(task);
			console.log(`[⑥ ## Result after cancel] ${JSON.stringify(resultSection(body))}`);
			console.log(`[⑥ ## Warnings] ${JSON.stringify(warningsSection(body))}`);
			console.log(`[⑥ status line] ${body.split("\n").find((line) => line.startsWith("- status:"))}`);
			// The criterion is the "formal delivery flag", not the text prefix: with `reportedDone` non-true the failure text stays out of `## Result`,
			// a normal failed turn must not fabricate a body, and the cancel diagnostic goes to `## Warnings`.
			expect(resultSection(body), `⑥ failure text from an unsubmitted run must not masquerade as the body; ## Result should be the failure diagnostic, actual ${JSON.stringify(resultSection(body))}`).toBe("error: cancelled");
			expect(!resultSection(body).includes("Failed: boom"), "⑥ the cancel must not lift the failure text into ## Result").toBeTruthy();
			expect(!warningsSection(body).includes("Failed: boom"), `⑥ ## Warnings must not carry the delivery/failure body either: ${JSON.stringify(warningsSection(body))}`).toBeTruthy();
			// Without delivery `renderReport` takes the old single-section `error:` shape: the cancel reason sits in `## Result` and `## Warnings` does not appear.
			expect(warningsSection(body), `⑥ without delivery no Warnings section should be added: ${JSON.stringify(warningsSection(body))}`).toBe("");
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
