import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { memberDeliverableFile, stewardPaths } from "../../src/project/paths.ts";
import { ROLE_TOOLS, type RackEvent } from "../../src/rack/rack-protocol.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createDeliverTool } from "../../src/tools/member/deliver.ts";
import { createMemberTools } from "../../src/tools/member/index.ts";
import { createReportTool } from "../../src/tools/member/report.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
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
	expect(okV1.details).toMatchObject({ status: "delivered", taskId: "t-1", version: 1, inline: true });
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
	expect(okV2.details).toMatchObject({ status: "delivered", taskId: "t-1", version: 2 });

	// Multiple open tasks require explicit taskId
	openTasks = [
		{ taskId: "t-1", state: "active" },
		{ taskId: "t-2", state: "active" },
	];
	const ambiguous = await deliverTool.execute("d5", { summary: "Done" }, undefined, undefined, TOOL_CTX);
	expect(ambiguous.details).toEqual({ status: "error", ok: false });
	expect(toolText(ambiguous)).toContain("pass taskId explicitly");
});

it("runtime deliver lifecycle: v1 inline receipt (<=1000 chars), rework attaches v1 path, v2 pointer receipt (>1000 chars), finish preserves v2 and archives history", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-deliver-runtime-"));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Lin", role: "worker", department: "" },
		{ name: "e1", codename: "Echo", role: "explorer", department: "" },
	]);
	saveTeam(paths, team);

	const bossReceipts: string[] = [];
	const rt = new StewardRuntime({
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

		// Rework automatically attaches Previous deliverable: v1 (...) in ledger [TASKS] / get_task
		const rw = await rt.reworkTask("boss", created.taskId, "Also handle trailing backslash escape.");
		expect(rw.ok).toBe(true);
		await rt.settlePending(3000);
		const afterReworkDetail = rt.getTaskText({ taskId: created.taskId });
		expect(afterReworkDetail).toContain("Previous deliverable: v1 (");
		expect(afterReworkDetail).toContain(`${created.taskId}.v1.md`);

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
		expect(v2Receipt).toContain(`Deliverable v2: .pi/steward/teams/default/members/w1/deliverables/${created.taskId}.v2.md (read for full details)`);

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
