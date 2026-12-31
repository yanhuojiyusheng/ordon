import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { memberDeliverableFile, memberDeliverablesDir, reportFile, ordonPaths } from "../../src/project/paths.ts";
import { ROLE_TOOLS, type ClosingTurnSeal, type MemberRpcReply, type RackEvent, memberRpcCancelReply, memberRpcNotSentReply, sealClosingTurn, sealDeliveredTurn } from "../../src/rack/rack-protocol.ts";
import { classifyTriggerFromMessages } from "../../src/rack/trace-extract.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createDeliverTool, prepareDeliverArguments } from "../../src/tools/member/deliver.ts";
import { createMemberTools } from "../../src/tools/member/index.ts";
import { createReportTool } from "../../src/tools/member/report.ts";
import { readFacts } from "../../src/workflow/facts.ts";
import { compileWorkflowGraph } from "../../src/workflow/graph-compiler.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { readReportDigest } from "../../src/workflow/suspend.ts";
import { readTaskHistory } from "../../src/workflow/task-history.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";

const tmpDirs: string[] = [];
afterEach(() => {
	for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const TOOL_CTX = {} as never;
const toolText = (res: { content: Array<{ type: string; text?: string }> }): string =>
	res.content.map((c) => c.text ?? "").join("\n");

it("deliver & report tool contracts: all non-boss roles expose deliver + report; report rejects kind='done' and points to deliver", async () => {
	for (const role of ["worker", "manager", "reviewer", "explorer"] as const) {
		expect(ROLE_TOOLS[role]).toContain("deliver");
		expect(ROLE_TOOLS[role]).toContain("report");
		const tools = createMemberTools([...ROLE_TOOLS[role]], 1, role, "", () => true, () => undefined);
		expect(tools.some((t) => t.name === "deliver")).toBe(true);
		expect(tools.some((t) => t.name === "report")).toBe(true);
	}

	const emitted: RackEvent[] = [];
	const reportTool = createReportTool(
		1,
		"worker",
		"eng",
		(event) => {
			emitted.push(event);
			return true;
		},
		undefined,
		() => [{ taskId: "t-1", state: "active" }],
	);

	// report(kind="done") must be rejected and redirect the model to deliver
	const rejectedDone = await reportTool.execute(
		"c1",
		{ taskId: "t-1", kind: "done" as unknown as "progress", text: "finished" },
		undefined,
		undefined,
		TOOL_CTX,
	);
	expect(rejectedDone.details).toEqual({ status: "error", ok: false });
	expect(toolText(rejectedDone)).toContain("deliver");
	expect(emitted).toHaveLength(0);

	// progress and blocker keep working cleanly
	const progressRes = await reportTool.execute(
		"c2",
		{ taskId: "t-1", kind: "progress", text: "Step 1 complete" },
		undefined,
		undefined,
		TOOL_CTX,
	);
	expect(progressRes.details).toMatchObject({ status: "submitted", reportKind: "progress", taskId: "t-1" });
	const blockerRes = await reportTool.execute(
		"c3",
		{ taskId: "t-1", kind: "blocker", text: "Need API schema" },
		undefined,
		undefined,
		TOOL_CTX,
	);
	expect(blockerRes.details).toMatchObject({ status: "submitted", reportKind: "blocker", taskId: "t-1" });
	expect(emitted).toHaveLength(2);
});

it("deliver tool validation: auto-binds single task, allows omitting optional fields on v1, requires reworkResponse on v2+, and rejects > 8,000 chars", async () => {
	const emitted: RackEvent[] = [];
	let openTasks: Array<{ taskId: string; state?: string; reworkCount?: number; deliverableVersion?: number }> = [
		{ taskId: "t-1", state: "active" },
	];
	let deliveredTaskId: string | undefined;
	const deliverTool = createDeliverTool(
		1,
		"reviewer",
		(event) => {
			emitted.push(event);
			return true;
		},
		() => openTasks,
		(id) => {
			deliveredTaskId = id;
		},
	);

	// Minimal v1 with only summary (optional fields omitted)
	const okV1 = await deliverTool.execute(
		"d1",
		{ summary: "Accepted: diff is clean and unit tests pass." },
		undefined,
		undefined,
		TOOL_CTX,
	);
	expect(okV1.details).toMatchObject({ status: "submitted", taskId: "t-1", version: 1, inline: true });
	expect(deliveredTaskId).toBe("t-1");
	expect(emitted[0]).toMatchObject({ kind: "deliver", taskId: "t-1", expectedVersion: 1 });

	// Over 8,000 chars refused
	const overCap = await deliverTool.execute(
		"d2",
		{ summary: "Done", changes: "x".repeat(8_050) },
		undefined,
		undefined,
		TOOL_CTX,
	);
	expect(overCap.details).toEqual({ status: "error", ok: false });
	expect(toolText(overCap)).toContain("8000");

	// Rework v2 requires reworkResponse
	openTasks = [{ taskId: "t-1", state: "active", reworkCount: 1, deliverableVersion: 1 }];
	const missingRework = await deliverTool.execute(
		"d3",
		{ summary: "Fixed issue." },
		undefined,
		undefined,
		TOOL_CTX,
	);
	expect(missingRework.details).toEqual({ status: "error", ok: false });
	expect(toolText(missingRework)).toContain("reworkResponse");

	const okV2 = await deliverTool.execute(
		"d4",
		{ summary: "Fixed issue.", reworkResponse: "Added missing null check per review comment." },
		undefined,
		undefined,
		TOOL_CTX,
	);
	expect(okV2.details).toMatchObject({ status: "submitted", taskId: "t-1", version: 2 });

	// Multiple open tasks require explicit taskId
	openTasks = [
		{ taskId: "t-1", state: "active" },
		{ taskId: "t-2", state: "active" },
	];
	const ambiguous = await deliverTool.execute("d5", { summary: "Done" }, undefined, undefined, TOOL_CTX);
	expect(ambiguous.details).toEqual({ status: "error", ok: false });
	expect(toolText(ambiguous)).toContain("pass taskId explicitly");

	// A sole pending_review task must never be auto-bound when taskId is omitted (prevents hijacking an already-submitted task).
	const emittedBefore = emitted.length;
	openTasks = [{ taskId: "t-prev", state: "pending_review", deliverableVersion: 1 }];
	const pendingHijack = await deliverTool.execute("d6", { summary: "Changes Required for another review" }, undefined, undefined, TOOL_CTX);
	expect(pendingHijack.details).toEqual({ status: "error", ok: false });
	expect(toolText(pendingHijack)).toContain("awaiting settlement");
	expect(toolText(pendingHijack)).toContain("t-prev");
	expect(emitted.length).toBe(emittedBefore);

	// When one active task coexists with a pending_review task, auto-bind picks only the active task.
	openTasks = [
		{ taskId: "t-prev", state: "pending_review", deliverableVersion: 1 },
		{ taskId: "t-active", state: "active" },
	];
	const okActive = await deliverTool.execute("d7", { summary: "Delivered active task." }, undefined, undefined, TOOL_CTX);
	expect(okActive.details).toMatchObject({ status: "submitted", taskId: "t-active", version: 1 });
});

it("runtime deliver lifecycle: v1 inline receipt (<=1000 chars), rework attaches v1 path, v2 pointer receipt (>1000 chars), finish preserves v2 and archives history", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-deliver-runtime-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Lin", role: "worker", department: "" },
		{ name: "e1", codename: "Echo", role: "explorer", department: "" },
	]);
	saveTeam(paths, team);

	const bossReceipts: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-deliver",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossReceipts.push(text);
		},
	});
	const reworkPrompts: string[] = [];
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = async (_name, prompt) => {
		reworkPrompts.push(String(prompt ?? ""));
		return { status: "done", text: "ok" };
	};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false });

	try {
		rt.start();
		const created = await rt.createTask("w1", "Implement parser fix");
		await rt.settlePending(3000);
		bossReceipts.length = 0;

		const sender = loadTeam(paths).members.w1!;
		const delivery = (rt as unknown as { delivery: { deliverDeliverable: (m: typeof sender, e: RackEvent) => void } }).delivery;

		// v1 (<= 1,000 chars): persisted to .v1.md AND shown inline with no path pointer
		const v1Body = "## Summary\n\nFixed empty-token crash in parser.\n\n## Verification\n\npnpm unit (12/12 passed)";
		delivery.deliverDeliverable(sender, {
			kind: "deliver",
			generation: 1,
			taskId: created.taskId,
			fields: {
				summary: "Fixed empty-token crash in parser.",
				verification: "pnpm unit (12/12 passed)",
			},
			body: v1Body,
			expectedVersion: 1,
		});

		const v1Path = memberDeliverableFile(paths, "w1", created.taskId, 1, 1);
		expect(existsSync(v1Path)).toBe(true);
		const v1Disk = readFileSync(v1Path, "utf8");
		expect(v1Disk).toContain(`# Deliverable: ${created.taskId} (v1)`);
		expect(v1Disk).toContain("Fixed empty-token crash in parser.");

		const v1Receipt = bossReceipts.at(-1) ?? "";
		expect(v1Receipt).toContain(`[deliver v1 from Lin] (task ${created.taskId})`);
		expect(v1Receipt).toContain("## Summary");
		expect(v1Receipt).toContain("pnpm unit (12/12 passed)");
		expect(v1Receipt).not.toContain("Deliverable v1:");

		// get_task shows deliverable metadata
		const taskDetail = rt.getTaskText({ taskId: created.taskId });
		expect(taskDetail).toContain("Deliverable: v1");
		expect(taskDetail).toContain(`${created.taskId}.v1.md`);

		// v2 (> 1,000 chars): persisted to .v2.md (v1 untouched!) and receipt shows compact summary + file path
		bossReceipts.length = 0;
		const longChanges = Array.from({ length: 25 }, (_, i) => `- src/parser.ts:${10 + i} handled edge case #${i + 1} cleanly`).join("\n");
		const v2Body = `## Summary\n\nHandled trailing backslash escape and added full edge-case coverage.\n\n## Rework Response\n\nAdded backslash escape guard and 25 targeted assertions.\n\n## Changes\n\n${longChanges}\n\n## Verification\n\npnpm check (all passed)`;
		expect(v2Body.length).toBeGreaterThan(1_000);

		delivery.deliverDeliverable(sender, {
			kind: "deliver",
			generation: 1,
			taskId: created.taskId,
			fields: {
				summary: "Handled trailing backslash escape and added full edge-case coverage.",
				reworkResponse: "Added backslash escape guard and 25 targeted assertions.",
				changes: longChanges,
				verification: "pnpm check (all passed)",
			},
			body: v2Body,
			expectedVersion: 2,
		});

		const v2Path = memberDeliverableFile(paths, "w1", created.taskId, 2, 1);
		expect(existsSync(v2Path)).toBe(true);
		expect(readFileSync(v1Path, "utf8")).toBe(v1Disk);
		const v2Disk = readFileSync(v2Path, "utf8");
		expect(v2Disk).toContain(`# Deliverable: ${created.taskId} (v2)`);
		expect(v2Disk).toContain("supersedes v1:");

		const v2Receipt = bossReceipts.at(-1) ?? "";
		expect(v2Receipt).toContain(`[deliver v2 from Lin] (task ${created.taskId})`);
		expect(v2Receipt).toContain("Summary: Handled trailing backslash escape");
		expect(v2Receipt).toContain("Verification: pnpm check (all passed)");
		expect(v2Receipt).toContain("Rework response: Added backslash escape guard");
		expect(v2Receipt).toContain(`Deliverable v2: .pi/ordon/teams/default/members/worker-Lin-w1/deliverables/${created.taskId}.v2.md (read for full details)`);

		// finish_task preserves .v2.md untouched and archives deliverable metadata to task-history.jsonl
		const finished = await rt.finishTask("boss", created.taskId, { outcome: "done", summary: "Accepted" });
		expect(finished.ok).toBe(true);
		expect(readFileSync(v2Path, "utf8")).toBe(v2Disk);
		const hist = readTaskHistory(paths).find((h) => h.taskId === created.taskId);
		expect(hist?.deliverableVersion).toBe(2);
		expect(hist?.deliverablePath).toBe(v2Path);

		// Explorer standalone deliver auto-closes and archives deliverable metadata
		bossReceipts.length = 0;
		const expTask = await rt.createTask("e1", "Verify parser fix with fresh eyes");
		await rt.settlePending(3000);
		// Re-seed an open explorer task to test standalone deliver auto-close directly
		const exp2 = await rt.createTask("e1", "Investigate cold-start latency");
		const expSender = loadTeam(paths).members.e1!;
		const exp2Ledger = readTaskLedger(paths).get(exp2.taskId);
		if (exp2Ledger) {
			delivery.deliverDeliverable(expSender, {
				kind: "deliver",
				generation: 1,
				taskId: exp2.taskId,
				fields: {
					summary: "Accepted: cold-start takes 140ms under baseline.",
					verification: "node scripts/bench.mjs (140ms median)",
				},
				body: "## Summary\n\nAccepted: cold-start takes 140ms under baseline.\n\n## Verification\n\nnode scripts/bench.mjs (140ms median)",
				expectedVersion: 1,
			});
		}
		await rt.settlePending(3000);
		const expV1Path = memberDeliverableFile(paths, "e1", exp2.taskId, 1, 1);
		expect(existsSync(expV1Path)).toBe(true);
		expect(readTaskLedger(paths).get(exp2.taskId)).toBeUndefined();
		const expHist = readTaskHistory(paths).find((h) => h.taskId === exp2.taskId);
		expect(expHist?.deliverableVersion).toBe(1);
		expect(expHist?.deliverablePath).toBe(expV1Path);
		expect(expTask.taskId).toBeTruthy();
	} finally {
		await rt.stopAndWait();
	}
});

it("deliver edge invariants: archives plan, records project-relative fact path, handles pre-deliver rework without ghost supersedes, isolates rework failure reports, and attributes trace triggers", async () => {
	// 1) trace-extract recognizes `[deliver v<N> from <codename>]` as a report trigger
	expect(
		classifyTriggerFromMessages([
			{
				role: "user",
				content: "[deliver v2 from Lin] (task t-1) (submitted for acceptance to boss)\n## Summary\n\nDone.",
			},
		]),
	).toEqual({ kind: "report", from: "Lin" });

	// 2) Pre-deliver rework (`reworkCount: 1`, `deliverableVersion: undefined`) requires reworkResponse yet emits v1 (no skipped v1)
	const emitted: RackEvent[] = [];
	const preReworkTool = createDeliverTool(
		1,
		"worker",
		(ev) => {
			emitted.push(ev);
			return true;
		},
		() => [{ taskId: "t-pre", state: "active", reworkCount: 1 }],
	);
	const rejectedNoRework = await preReworkTool.execute("p1", { summary: "First real delivery" }, undefined, undefined, TOOL_CTX);
	expect(rejectedNoRework.details).toEqual({ status: "error", ok: false });
	expect(toolText(rejectedNoRework)).toContain("reworkResponse");

	const acceptedPreV1 = await preReworkTool.execute(
		"p2",
		{ summary: "First real delivery", reworkResponse: "Fixed the timeout cause from round 1." },
		undefined,
		undefined,
		TOOL_CTX,
	);
	expect(acceptedPreV1.details).toMatchObject({ status: "submitted", taskId: "t-pre", version: 1 });

	// 3) Full runtime checks: plan archival, project-relative fact path, suspension digest, rework fallback isolation, and write failure resilience
	const dir = mkdtempSync(join(tmpdir(), "ordon-deliver-edges-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Lin", role: "worker", department: "" },
		{ name: "w2", codename: "Mei", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const bossReceipts: string[] = [];
	const warnings: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-edges",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossReceipts.push(text);
		},
		onWarning: (msg) => {
			warnings.push(msg);
		},
	});
	let nextRunOutcome: { status: "done" | "failed"; text: string; error?: string } = { status: "done", text: "ok" };
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	// Hold the first member turn open so t1 stays active while its plan is attached; the plan is frozen once the
	// turn ends and the task drops to pending_review.
	let holdTurns = true;
	const turnReleases: Array<() => void> = [];
	rt.pool.runTask = async () => {
		if (holdTurns) await new Promise<void>((resolve) => turnReleases.push(resolve));
		return nextRunOutcome;
	};

	try {
		rt.start();
		const t1 = await rt.createTask("w1", "Build feature A");

		// Attach a plan to t1 while the task is still active (the held turn has not ended yet).
		const planRes = rt.updatePlan("w1", {
			taskId: t1.taskId,
			steps: [
				{ title: "Inspect module", status: "done" },
				{ title: "Verify edge cases", status: "done" },
			],
		});
		expect(planRes.ok, `an active task's checklist must be accepted: ${planRes.message}`).toBe(true);

		// Release the held turn: it finishes without a report, dropping t1 to pending_review.
		holdTurns = false;
		for (const release of turnReleases.splice(0)) release();
		await rt.settlePending(3000);

		const w1 = loadTeam(paths).members.w1!;
		const delivery = (rt as unknown as { delivery: { deliverDeliverable: (m: typeof w1, e: RackEvent) => void } }).delivery;
		delivery.deliverDeliverable(w1, {
			kind: "deliver",
			generation: 1,
			taskId: t1.taskId,
			fields: {
				summary: "Feature A implemented.",
				verification: "SECRET_TOKEN=topSecret999 pnpm unit",
			},
			body: "## Summary\n\nFeature A implemented.\n\n## Verification\n\nSECRET_TOKEN=topSecret999 pnpm unit",
			expectedVersion: 1,
		});

		const v1Path = memberDeliverableFile(paths, "w1", t1.taskId, 1, 1);
		const v1Content = readFileSync(v1Path, "utf8");
		// Plan archived inside .v1.md AND secret redacted on disk & in ledger
		expect(v1Content).toContain("## Plan");
		expect(v1Content).toContain("Inspect module");
		expect(v1Content).not.toContain("topSecret999");
		expect(v1Content).toContain("SECRET_TOKEN=[REDACTED]");
		expect(readTaskLedger(paths).get(t1.taskId)?.lastReportText).not.toContain("topSecret999");

		// Suspension digest understands `# Deliverable:` markdown
		expect(readReportDigest(v1Path)).toEqual({
			status: "done",
			result: "Feature A implemented.",
		});

		// The delivered plan is frozen while pending_review: a round-two rewrite is refused with the gentle archived
		// receipt and never touches the archived plan; deliver v2 still works through the reworkResponse path.
		const roundTwoPlan = rt.updatePlan("w1", {
			taskId: t1.taskId,
			steps: [
				{ title: "Guard malformed input", status: "done" },
				{ title: "Re-run the suite", status: "in_progress" },
			],
		});
		expect(roundTwoPlan.ok, `a pending_review plan rewrite must stay gentle: ${roundTwoPlan.message}`).toBe(true);
		expect(roundTwoPlan.message, "the frozen plan answers with the archived receipt").toBe("Plan already archived on deliver");
		expect(readTaskLedger(paths).get(t1.taskId)?.plan?.steps.map((step) => step.title), "the archived plan must stay unchanged").toEqual([
			"Inspect module",
			"Verify edge cases",
		]);

		delivery.deliverDeliverable(w1, {
			kind: "deliver",
			generation: 1,
			taskId: t1.taskId,
			fields: {
				summary: "Feature A rework complete.",
				reworkResponse: "Handled malformed input and added guard.",
			},
			body: "## Summary\n\nFeature A rework complete.\n\n## Rework Response\n\nHandled malformed input and added guard.",
			expectedVersion: 2,
		});
		const v2Path = memberDeliverableFile(paths, "w1", t1.taskId, 2, 1);
		expect(readFileSync(v2Path, "utf8")).toContain("supersedes v1:");

		const fin = await rt.finishTask("boss", t1.taskId, { outcome: "done" });
		expect(fin.ok).toBe(true);
		const hist = readTaskHistory(paths).find((h) => h.taskId === t1.taskId);
		// The archive carries the delivered checklist; the refused round-two rewrite must never leak into task-history.
		expect(hist?.plan?.steps.map((step) => step.title), `the archived plan must be the delivered checklist: ${JSON.stringify(hist?.plan)}`).toEqual([
			"Inspect module",
			"Verify edge cases",
		]);
		expect(JSON.stringify(hist?.plan), "a refused pending_review rewrite must never be archived").not.toContain("Guard malformed input");
		expect(hist?.deliverablePath).toBe(v2Path);
		expect(readFacts(paths)).toEqual([]);

		// Write-failure resilience: when the deliverable write itself fails, the ledger records no dangling deliverablePath
		const t2 = await rt.createTask("w2", "Test write failure fallback");
		await rt.settlePending(3000);
		const w2DelDir = memberDeliverablesDir(paths, "w2", 1);
		mkdirSync(w2DelDir, { recursive: true });
		// Fail the v1 write with permissions (EACCES), not by occupying `v1`: an occupied version name is now *advanced past* (a
		// pre-existing orphan, directory or symlink owns that name), so only a real persistence error reaches the fallback receipt.
		chmodSync(w2DelDir, 0o555);
		const w2 = loadTeam(paths).members.w2!;
		delivery.deliverDeliverable(w2, {
			kind: "deliver",
			generation: 1,
			taskId: t2.taskId,
			fields: { summary: "Fallback inline payload." },
			body: "## Summary\n\nFallback inline payload.",
			expectedVersion: 1,
		});
		const t2Ledger = readTaskLedger(paths).get(t2.taskId);
		chmodSync(w2DelDir, 0o755);
		expect(t2Ledger?.deliverablePath).toBeUndefined();
		expect(warnings.some((w) => w.includes("could not be persisted"))).toBe(true);
		expect(bossReceipts.at(-1)).toContain("Fallback inline payload.");

		// Rework v2 (>1000 chars) write-failure after v1 succeeded: must NOT reuse v1 receipt/file, must inline full v2 + note, and finish_task must persist v2 to `<taskId>.md`
		nextRunOutcome = { status: "done", text: "ok" };
		const t3 = await rt.createTask("w1", "Test rework v2 write-failure fallback");
		await rt.settlePending(3000);
		delivery.deliverDeliverable(w1, {
			kind: "deliver",
			generation: 1,
			taskId: t3.taskId,
			fields: { summary: "Initial v1 payload." },
			body: "## Summary\n\nInitial v1 payload.",
			expectedVersion: 1,
		});
		const t3V1Path = memberDeliverableFile(paths, "w1", t3.taskId, 1, 1);
		const t3V1Bytes = readFileSync(t3V1Path, "utf8");
		expect(t3V1Bytes).toContain("Initial v1 payload.");

		// Fail the v2 write with permissions (EACCES), not by occupying `v2`: an occupied version is now *skipped* for the next free version
		// instead of surfacing as a failed write, so only a real persistence error may reach the fallback receipt.
		const t3DelDir = memberDeliverablesDir(paths, "w1", 1, undefined);
		chmodSync(t3DelDir, 0o555);
		const longV2Changes = "z".repeat(1_300);
		const longV2Body = `## Summary\n\nUpdated v2 payload.\n\n## Rework Response\n\nExpanded changes section.\n\n## Changes\n\n${longV2Changes}`;
		bossReceipts.length = 0;
		delivery.deliverDeliverable(w1, {
			kind: "deliver",
			generation: 1,
			taskId: t3.taskId,
			fields: {
				summary: "Updated v2 payload.",
				reworkResponse: "Expanded changes section.",
				changes: longV2Changes,
			},
			body: longV2Body,
			expectedVersion: 2,
		});

		const v2FailReceipt = bossReceipts.at(-1) ?? "";
		expect(v2FailReceipt).toContain("[deliver v2 from Lin]");
		expect(v2FailReceipt).not.toContain("[deliver v1 from Lin]");
		expect(v2FailReceipt).not.toContain(`${t3.taskId}.v1.md`);
		expect(v2FailReceipt).toContain(longV2Changes);
		expect(v2FailReceipt).toContain("Deliverable file could not be persisted");

		chmodSync(t3DelDir, 0o755);
		const t3FallbackMd = reportFile(paths, t3.taskId, "w1", 1);
		const t3AfterV2Fail = readTaskLedger(paths).get(t3.taskId);
		expect(t3AfterV2Fail?.deliverableVersion).toBe(1);
		expect(t3AfterV2Fail?.deliverablePath).toBe(t3V1Path);
		expect(t3AfterV2Fail?.reportPath).toBe(t3FallbackMd);

		const fin3 = await rt.finishTask("boss", t3.taskId, { outcome: "done" });
		expect(fin3.ok).toBe(true);
		expect(readFileSync(t3V1Path, "utf8")).toBe(t3V1Bytes);
		expect(existsSync(t3FallbackMd)).toBe(true);
		expect(readFileSync(t3FallbackMd, "utf8")).toContain(longV2Changes);
		const hist3 = readTaskHistory(paths).find((h) => h.taskId === t3.taskId);
		expect(hist3?.reportPath).toBe(t3FallbackMd);
	} finally {
		await rt.stopAndWait();
	}
});

it("deliver tool: an aborted in-flight RPC reads as outcome-unknown (check state first), while a never-sent request stays explicitly retryable", async () => {
	// Red/green for the rework P1: every pre-reply failure used to reach the member as a plain refusal ("retry once it is back"), even though a
	// cancelled request had **already been sent** and may have been persisted. The rack now distinguishes cancellation (sent → unknown) from
	// a pre-send / connection-interrupted refusal (not sent → retry is safe), and the tool must carry that distinction into the reply.
	const replies: MemberRpcReply[] = [
		memberRpcCancelReply("The member session was aborted."),
		memberRpcNotSentReply("The foreground connection is closed or the rack is shutting down."),
	];
	const delivered: string[] = [];
	const tool = createDeliverTool(
		1,
		"worker",
		() => true,
		() => [{ taskId: "t-cancel", state: "active" }],
		(id) => {
			delivered.push(id);
		},
		async () => {
			const next = replies.shift();
			if (!next) throw new Error("Precondition: one canned reply per call");
			return next;
		},
	);

	const aborted = await tool.execute("c1", { summary: "verdict" }, undefined, undefined, TOOL_CTX);
	const abortedText = toolText(aborted);
	expect(aborted.isError, "an aborted in-flight deliver must never read as success").toBe(true);
	expect(aborted.details).toMatchObject({ status: "unknown", ok: false });
	expect(abortedText).toContain("outcome is unknown");
	expect(abortedText).toContain("Check the task state first instead of retrying directly");
	expect(abortedText).toContain("the host recognizes it and returns the original version");
	expect(abortedText).toContain("Check its current version/state (get_wf) before resubmitting");
	expect(abortedText, "recovery hints must not reference removed tools").not.toMatch(
		/\b(?:get_task|finish_task|create_task|update_task|rework_task|dispatch_task)\b/,
	);
	expect(delivered, "the delivered callback must not fire when the outcome is unknown").toHaveLength(0);

	const notSent = await tool.execute("c2", { summary: "verdict" }, undefined, undefined, TOOL_CTX);
	const notSentText = toolText(notSent);
	expect(notSent.isError).toBe(true);
	expect(notSentText, "a never-sent request must say nothing was executed").toContain("never reached the foreground");
	expect(notSentText).toContain("Retrying deliver for task t-cancel is safe (nothing was persisted).");
	expect(notSentText, "a pre-send refusal must not read as an unknown outcome").not.toContain("outcome is unknown");
	expect(delivered).toHaveLength(0);
});

it("deliver: the real member_rpc deliver seals the closing turn through the seal hook, and a refusal does not", async () => {
	// Red/green: the rack used to seal only on `event.kind === "deliver"`, but real members deliver over `member_rpc`, so the closing turn was never
	// sealed — a member could keep calling tools after submitting (and the single permitted post-deliver `compress` went untracked). The hook below
	// is the same one `src/rack/rack.ts` installs as `doneSealedTaskId`, so this fails as soon as the deliver tool stops reporting the commit.
	const seals: string[] = [];
	let reply: MemberRpcReply = { ok: true, text: "Delivered v1 for task t-seal (4 chars, shown inline in the superior's receipt).", details: { version: 1, bodyChars: 4, inline: true } };
	const tools = createMemberTools(
		["deliver"],
		1,
		"worker",
		"",
		() => true,
		() => undefined,
		undefined,
		() => [{ taskId: "t-seal", state: "active" }],
		"",
		async () => reply,
		undefined,
		(taskId) => {
			seals.push(taskId);
		},
	);
	// `tools` is a heterogeneous union of tool definitions; narrow to the one shape this case drives.
	const deliver = tools.find((tool) => tool.name === "deliver") as unknown as
		| { execute: (...args: unknown[]) => Promise<{ content: Array<{ type: string; text?: string }>; details?: Record<string, unknown> }> }
		| undefined;
	if (!deliver) throw new Error("the worker must expose deliver");
	const committed = await deliver.execute("d-seal", { taskId: "t-seal", summary: "sealed" }, undefined, undefined, TOOL_CTX);
	expect(committed.details, toolText(committed)).toMatchObject({ status: "delivered", taskId: "t-seal", version: 1 });
	const committedText = toolText(committed);
	expect(committedText).toContain("finish_wf closes it");
	expect(committedText, "closure guidance must not reference removed tools").not.toMatch(
		/\b(?:get_task|finish_task|create_task|update_task|rework_task|dispatch_task)\b/,
	);
	expect(seals, "a committed deliver must seal the closing turn").toEqual(["t-seal"]);

	// A refusal persisted nothing, so the turn stays open (the member may refresh the ledger and deliver again).
	seals.length = 0;
	reply = { ok: false, text: "Refused: the deliverable was not committed; nothing was recorded.", details: { status: "not-sent", ok: false, requestId: "deliver-1" } };
	const refusedAttempt = await deliver.execute("d-seal-2", { taskId: "t-seal", summary: "sealed" }, undefined, undefined, TOOL_CTX);
	expect(refusedAttempt.details, toolText(refusedAttempt)).toMatchObject({ status: "error", ok: false });
	expect(seals, "a refusal must not seal the closing turn").toEqual([]);

	// The rack installs this exact state transition as `doneSealedTaskId`; a foreign generation never seals another session's turn.
	const seal: ClosingTurnSeal = { generation: 1 };
	expect(sealClosingTurn(seal, 1, "t-seal")).toBe(true);
	expect(seal, "the sealed turn records taskId").toMatchObject({ doneSealedTaskId: "t-seal" });
	expect(sealClosingTurn(seal, 2, "t-other"), "another generation must not seal this session").toBe(false);
	expect(seal.doneSealedTaskId, "a refused seal must not overwrite the recorded task").toBe("t-seal");
});

it("deliver: returns terminate=true only when onDelivered seals the sole remaining open task", async () => {
	const okReply: MemberRpcReply = { ok: true, text: "Delivered v1", details: { version: 1, bodyChars: 24, inline: true } };
	const soleDeliver = createDeliverTool(
		1,
		"worker",
		() => true,
		() => [{ taskId: "t-sole", state: "active", title: "Sole" }],
		() => true,
		async () => okReply,
	);
	const soleRes = await soleDeliver.execute("d-term-1", { taskId: "t-sole", summary: "all done" }, undefined, undefined, TOOL_CTX);
	expect((soleRes as { terminate?: boolean }).terminate, "sole-task deliver must terminate the turn immediately").toBe(true);

	const multiDeliver = createDeliverTool(
		1,
		"worker",
		() => true,
		() => [
			{ taskId: "t-a", state: "active", title: "A" },
			{ taskId: "t-b", state: "active", title: "B" },
		],
		() => false,
		async () => okReply,
	);
	const multiRes = await multiDeliver.execute("d-term-2", { taskId: "t-a", summary: "first done" }, undefined, undefined, TOOL_CTX);
	expect((multiRes as { terminate?: boolean }).terminate, "multi-task deliver must keep the turn open for remaining tasks").toBeUndefined();

	const legacyDeliver = createDeliverTool(
		1,
		"worker",
		() => true,
		() => [{ taskId: "t-leg", state: "active", title: "Legacy" }],
		() => true,
	);
	const legacyRes = await legacyDeliver.execute("d-term-3", { taskId: "t-leg", summary: "submitted" }, undefined, undefined, TOOL_CTX);
	expect((legacyRes as { terminate?: boolean }).terminate, "legacy emit path also terminates when sealed").toBe(true);
	const legacyText = toolText(legacyRes);
	expect(legacyText).toContain("check the task state with get_wf before resubmitting");
	expect(legacyText).toContain("finish_wf closes it");
	expect(legacyText, "legacy submission guidance must not reference removed tools").not.toMatch(
		/\b(?:get_task|finish_task|create_task|update_task|rework_task|dispatch_task)\b/,
	);

	const failDeliver = createDeliverTool(
		1,
		"worker",
		() => true,
		() => [{ taskId: "t-fail", state: "active", title: "Fail" }],
		() => true,
		async () => ({ ok: false, text: "Refused by host", details: { status: "not-sent", ok: false } }),
	);
	const failRes = await failDeliver.execute("d-term-4", { taskId: "t-fail", summary: "retry me" }, undefined, undefined, TOOL_CTX);
	expect((failRes as { terminate?: boolean }).terminate, "refused deliver must never terminate the turn").toBeUndefined();
});

it("deliver: closure receipt matches v3 task semantics (workflow step / explorer / linked review / standalone)", async () => {
	const wfTool = createDeliverTool(
		1,
		"worker",
		() => true,
		() => [{ taskId: "wf-demo:work", state: "active", workflowId: "wf-demo" }],
		() => false,
		async () => ({
			ok: true,
			text: "Delivered v1",
			details: { version: 1, bodyChars: 20, inline: true, closureMode: "workflow_step" },
		}),
	);
	const wfRes = await wfTool.execute("d-mode-wf", { taskId: "wf-demo:work", summary: "implemented" }, undefined, undefined, TOOL_CTX);
	const wfText = toolText(wfRes);
	expect(wfText).toContain("This workflow step auto-closes and advances the pipeline automatically");
	expect(wfText).toContain("if no other task is in flight, end this turn now");
	expect(wfText).not.toContain("finish_wf closes it");

	// Even if a host reply omits closureMode, workflowId on MemberActiveTaskRef infers workflow_step accurately.
	const wfFallbackTool = createDeliverTool(
		1,
		"reviewer",
		() => true,
		() => [{ taskId: "wf-demo:eval", state: "active", workflowId: "wf-demo" }],
		() => true,
		async () => ({ ok: true, text: "Delivered v1", details: { version: 1, bodyChars: 20, inline: true } }),
	);
	const wfFallbackText = toolText(
		await wfFallbackTool.execute("d-mode-wf-fb", { taskId: "wf-demo:eval", summary: "looks good", verdict: "pass" }, undefined, undefined, TOOL_CTX),
	);
	expect(wfFallbackText).toContain("This workflow step auto-closes and advances the pipeline automatically");
	expect(wfFallbackText).not.toContain("finish_wf closes it");

	const reviewTool = createDeliverTool(
		1,
		"reviewer",
		() => true,
		() => [{ taskId: "t-rev", state: "active", reviewOf: "t-orig" }],
		() => true,
		async () => ({
			ok: true,
			text: "Delivered v1",
			details: { version: 1, bodyChars: 20, inline: true, closureMode: "linked_review" },
		}),
	);
	const reviewText = toolText(
		await reviewTool.execute("d-mode-rev", { taskId: "t-rev", summary: "accepted", verdict: "pass" }, undefined, undefined, TOOL_CTX),
	);
	expect(reviewText).toContain("Your review task auto-closes on delivery");
	expect(reviewText).not.toContain("finish_wf closes it");

	const explorerTool = createDeliverTool(
		1,
		"explorer",
		() => true,
		() => [{ taskId: "t-exp", state: "active" }],
		() => true,
		async () => ({
			ok: true,
			text: "Delivered v1",
			details: { version: 1, bodyChars: 20, inline: true, closureMode: "explorer" },
		}),
	);
	const explorerText = toolText(
		await explorerTool.execute("d-mode-exp", { taskId: "t-exp", summary: "probe findings" }, undefined, undefined, TOOL_CTX),
	);
	expect(explorerText).toContain("Your explorer task will auto-close");
	expect(explorerText).not.toContain("finish_wf closes it");

	// Host deliver RPC round-trip on a workflow step emits closureMode: "workflow_step".
	const dir = mkdtempSync(join(tmpdir(), "ordon-deliver-closure-mode-"));
	tmpDirs.push(dir);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Yan", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true });
	try {
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => {};
		rt.pool.runTask = () => new Promise(() => {});
		const created = await rt.createWf("boss", {
			nodes: { step: { target: "w1", goal: "Check module", readOnly: true } },
		});
		expect(created.ok, created.message).toBe(true);
		const stepTaskId = [...rt.assignedTasks.values()].find((t) => t.workflowId === created.wfId)?.taskId;
		expect(stepTaskId).toBeTruthy();
		const reply = await rt.handleMemberRpc("w1", {
			kind: "deliver",
			requestId: "req-wf-closure",
			generation: 1,
			taskId: stepTaskId!,
			fields: { summary: "Module checked" },
			body: "Module checked",
			expectedVersion: 1,
		});
		expect(reply.ok, reply.text).toBe(true);
		expect(reply.details?.closureMode).toBe("workflow_step");
	} finally {
		await rt.stopAndWait();
	}
});

it("deliver: the rack's member_rpc seal obeys the sole-task condition, so a second active task keeps the turn open", async () => {
	// Red/green: the RPC seal hook used to call `sealClosingTurn` unconditionally, so a member with two active tasks was sealed after delivering the
	// first one and `checkPostDoneToolCall` blocked every tool call for the second task. `sealDeliveredTurn` is exactly what `src/rack/rack.ts` installs.
	const soleOpen: ClosingTurnSeal = { generation: 1 };
	expect(
		sealDeliveredTurn(soleOpen, 1, "t-1", { busy: true, openTasks: [{ taskId: "t-1", state: "active" }] }),
		"a busy member whose only actionable task is the delivered one seals the closing turn",
	).toBe(true);
	expect(soleOpen.doneSealedTaskId).toBe("t-1");

	const otherOpen: ClosingTurnSeal = { generation: 1 };
	expect(
		sealDeliveredTurn(otherOpen, 1, "t-1", {
			busy: true,
			openTasks: [
				{ taskId: "t-1", state: "active" },
				{ taskId: "t-2", state: "active" },
			],
		}),
		"another active task must keep the turn open for it",
	).toBe(false);
	expect(otherOpen.doneSealedTaskId, "a refused seal records nothing").toBeUndefined();

	const pendingOnly: ClosingTurnSeal = { generation: 1 };
	expect(
		sealDeliveredTurn(pendingOnly, 1, "t-2", {
			busy: true,
			openTasks: [
				{ taskId: "t-1", state: "pending_review" },
				{ taskId: "t-2", state: "active" },
			],
		}),
		"pending_review rows do not keep a turn open",
	).toBe(true);
	const idleSeal: ClosingTurnSeal = { generation: 1 };
	expect(
		sealDeliveredTurn(idleSeal, 1, "t-1", { busy: false, openTasks: [{ taskId: "t-1", state: "active" }] }),
		"an idle RPC caller is not a closing turn",
	).toBe(false);
	expect(idleSeal.doneSealedTaskId).toBeUndefined();
	expect(sealDeliveredTurn({ generation: 2 }, 1, "t-1", { busy: true, openTasks: [] }), "a foreign generation never seals").toBe(false);
});

it("prepareDeliverArguments coerces changes: string[] into a newline-joined string, and create_wf edges targeting 'return'/'done' give a clear hint", () => {
	expect(
		prepareDeliverArguments({
			summary: "Audited module",
			changes: ["src/a.ts:10 checked", "  ", "src/b.ts:20 verified"],
		}),
	).toEqual({
		summary: "Audited module",
		changes: "src/a.ts:10 checked\nsrc/b.ts:20 verified",
	});
	expect(prepareDeliverArguments({ summary: "Keep string", changes: "src/a.ts:10" })).toEqual({
		summary: "Keep string",
		changes: "src/a.ts:10",
	});

	expect(() =>
		compileWorkflowGraph(
			{
				nodes: {
					check: { run: "echo ok" },
				},
				edges: ["check -> return"],
			},
			{ now: Date.now() },
		),
	).toThrow(/Exit nodes return automatically to the workflow owner — omit edges to "return"\/"done"/);
});
