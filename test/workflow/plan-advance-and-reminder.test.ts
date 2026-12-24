import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import stewardExtension from "../../src/extension/steward.ts";
import { memberDeliverableFile } from "../../src/project/paths.ts";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { createMemberPlanTool } from "../../src/tools/member/plan.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskHistory } from "../../src/workflow/task-history.ts";
import {
	advancePlanSteps,
	appendTextToToolResultContent,
	autoCompleteFinalPlanStep,
	formatAdvancePlanReceipt,
	formatPlanReceipt,
	PLAN_REMINDER_TURN_INTERVAL,
	PLAN_UPDATED_MESSAGE,
	PlanReminderTracker,
	selectUnfinishedPlanTask,
	settlePlanOnDone,
	validatePlanAction,
	type TaskPlanSnapshot,
} from "../../src/workflow/task-plan.ts";
import { readTaskLedger, writeTaskLedger, type UnifiedTaskRecord } from "../../src/workflow/task-store.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";

function makePlan(statuses: Array<"pending" | "in_progress" | "done">, note?: string): TaskPlanSnapshot {
	return {
		...(note ? { note } : {}),
		steps: statuses.map((status, i) => ({ title: `Step ${i + 1}`, status })),
		updatedAt: 1_000,
		revision: 1,
	};
}

it("plan/advance: validates advance vs steps inputs and transitions steps cleanly with compact receipts", () => {
	// Validation edge cases
	expect(validatePlanAction({ advance: true })).toEqual({ ok: true, mode: "advance", count: 1 });
	expect(validatePlanAction({ advance: 2, taskId: "t-1", note: "batch done" })).toEqual({
		ok: true,
		mode: "advance",
		count: 2,
		taskId: "t-1",
		note: "batch done",
	});
	expect(validatePlanAction({ advance: true, steps: [{ title: "A", status: "pending" }, { title: "B", status: "pending" }] }).ok).toBe(false);
	expect(validatePlanAction({ advance: 0 }).ok).toBe(false);
	expect(validatePlanAction({ advance: 1.5 }).ok).toBe(false);
	expect(validatePlanAction({ advance: 9 }).ok).toBe(false);
	expect(validatePlanAction({ advance: false }).ok).toBe(false);

	// Advancing with no plan fails clearly.
	expect(advancePlanSteps(undefined, 1).ok).toBe(false);

	// Step-by-step progression on a 3-step plan
	const initial = makePlan(["in_progress", "pending", "pending"], "keep note");
	const first = advancePlanSteps(initial, 1, undefined, 2_000);
	expect(first.ok).toBe(true);
	if (!first.ok) return;
	expect(first.changed).toBe(true);
	expect(first.plan.note).toBe("keep note");
	expect(first.plan.revision).toBe(2);
	expect(first.plan.steps.map((s) => s.status)).toEqual(["done", "in_progress", "pending"]);
	expect(first.receipt).toBe("Plan 1/3 · now: ● Step 2 (next: Step 3)");

	const second = advancePlanSteps(first.plan, 1, "new note", 3_000);
	expect(second.ok).toBe(true);
	if (!second.ok) return;
	expect(second.plan.note).toBe("new note");
	expect(second.plan.steps.map((s) => s.status)).toEqual(["done", "done", "in_progress"]);
	expect(second.receipt).toBe("Plan 2/3 · now: ● Step 3 (final step)");

	const third = advancePlanSteps(second.plan, 1, undefined, 4_000);
	expect(third.ok).toBe(true);
	if (!third.ok) return;
	expect(third.plan.steps.map((s) => s.status)).toEqual(["done", "done", "done"]);
	expect(third.receipt).toBe("Plan 3/3 · all done");

	// Idempotent advance when already all done: no error, changed=false.
	const again = advancePlanSteps(third.plan, 1, undefined, 5_000);
	expect(again.ok).toBe(true);
	if (!again.ok) return;
	expect(again.changed).toBe(false);
	expect(again.receipt).toBe("Plan 3/3 · all done");

	// Multi-step advance (advance: 2)
	const jump = advancePlanSteps(initial, 2, undefined, 6_000);
	expect(jump.ok).toBe(true);
	if (!jump.ok) return;
	expect(jump.plan.steps.map((s) => s.status)).toEqual(["done", "done", "in_progress"]);
	expect(formatAdvancePlanReceipt(jump.plan)).toBe("Plan 2/3 · now: ● Step 3 (final step)");
	// Full replace receipt contract stays constant.
	expect(formatPlanReceipt(jump.plan)).toBe(PLAN_UPDATED_MESSAGE);
});

it("plan/auto-close: conservatively completes only the final remaining step (done === total - 1) and never falsifies >= 2 unfinished steps", () => {
	const onLast = makePlan(["done", "done", "in_progress"], "finalizing");
	const closed = autoCompleteFinalPlanStep(onLast, 9_000);
	expect(closed).not.toBe(onLast);
	expect(closed?.steps.map((s) => s.status)).toEqual(["done", "done", "done"]);
	expect(closed?.revision).toBe(2);
	expect(closed?.note).toBe("finalizing");

	const untouchedMulti = makePlan(["in_progress", "pending", "pending"]);
	expect(autoCompleteFinalPlanStep(untouchedMulti)).toBe(untouchedMulti);

	const alreadyDone = makePlan(["done", "done"]);
	expect(autoCompleteFinalPlanStep(alreadyDone)).toBe(alreadyDone);

	// Final `outcome: "done"` settlement closes all remaining unfinished steps and reports the exact audit count.
	const settledMulti = settlePlanOnDone(untouchedMulti, 10_000);
	expect(settledMulti.autoClosedSteps).toBe(3);
	expect(settledMulti.plan?.steps.map((s) => s.status)).toEqual(["done", "done", "done"]);
	expect(settledMulti.plan?.revision).toBe(2);

	const settledDone = settlePlanOnDone(alreadyDone, 10_000);
	expect(settledDone.autoClosedSteps).toBe(0);
	expect(settledDone.plan).toBe(alreadyDone);
});

it("plan/rpc: member plan syncs atomically over member_rpc (replace + advance + archived post-deliver), and Boss advance matches", async () => {
	const { dir, paths, team } = freshProject("plan-sync-rpc");
	hireMembers(team, paths, [{ name: "w1", codename: "Lin", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const taskId = "t-plan-rpc-1";
	const seed: UnifiedTaskRecord = {
		taskId,
		target: "w1",
		assigner: "boss",
		assignerLabel: "boss",
		text: "implement feature",
		state: "active",
		reportPath: join(paths.projectRoot, ".pi/steward", "seed-report.md"),
		createdAt: Date.now(),
		generation: 1,
	};
	writeTaskLedger(paths, new Map([[taskId, seed]]));

	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-plan-rpc",
		idleCoalesceMs: 0,
		deliverToBoss: () => {},
		onWarning: () => {},
	});
	trackRuntime(rt);
	try {
		rt.start();

		const tool = createMemberPlanTool(
			1,
			() => {
				const rec = readTaskLedger(paths).get(taskId);
				return rec ? [{ taskId: rec.taskId, state: rec.state, plan: rec.plan }] : [];
			},
			() => true,
			"worker",
			undefined,
			() => "en",
			(req) => rt.handleMemberRpc("w1", req),
		);

		// 1) Full steps creation over member_rpc returns constant "Plan updated".
		const created = await tool.execute(
			"call-1",
			{
				steps: [
					{ title: "Inspect module", status: "in_progress" },
					{ title: "Implement fix", status: "pending" },
					{ title: "Verify and deliver", status: "pending" },
				],
			},
			undefined,
			undefined,
			{} as never,
		);
		expect(created.isError).toBeFalsy();
		expect(created.content[0]?.type === "text" && created.content[0].text).toBe(PLAN_UPDATED_MESSAGE);
		expect(readTaskLedger(paths).get(taskId)?.plan?.steps.map((s) => s.status)).toEqual(["in_progress", "pending", "pending"]);

		// 2) Lightweight advance: true ticks synchronously and echoes current + next step.
		const adv1 = await tool.execute("call-2", { advance: true }, undefined, undefined, {} as never);
		expect(adv1.isError).toBeFalsy();
		expect(adv1.content[0]?.type === "text" && adv1.content[0].text).toBe(
			"Plan 1/3 · now: ● Implement fix (next: Verify and deliver)",
		);
		expect(adv1.details?.status).toBe("updated");
		expect(adv1.details?.status === "updated" ? adv1.details.steps.map((s) => s.status) : []).toEqual([
			"done",
			"in_progress",
			"pending",
		]);

		// 3) Advance onto final step.
		const adv2 = await tool.execute("call-3", { advance: true }, undefined, undefined, {} as never);
		expect(adv2.content[0]?.type === "text" && adv2.content[0].text).toBe(
			"Plan 2/3 · now: ● Verify and deliver (final step)",
		);

		// 4) Deliver while sitting on the final step (2/3): deliverable .v1.md AND ledger both auto-close to 3/3!
		const delReply = await rt.handleMemberRpc("w1", {
			kind: "deliver",
			requestId: "r-del-plan-1",
			generation: 1,
			taskId,
			fields: { summary: "Fixed module cleanly and verified." },
			body: "Fixed module cleanly and verified.",
		});
		expect(delReply.ok, `deliver must succeed: ${delReply.text}`).toBe(true);
		const v1Path = memberDeliverableFile(paths, "w1", taskId, 1, 1);
		expect(readFileSync(v1Path, "utf8"), ".v1.md must reflect auto-completed 3/3 plan").toContain("Progress: 3/3");
		expect(readTaskLedger(paths).get(taskId)?.plan?.steps.map((s) => s.status)).toEqual(["done", "done", "done"]);

		// 5) Calling plan({ advance: true }) right after deliver returns gentle archived receipt (no error).
		const afterDeliver = await tool.execute("call-4", { advance: true }, undefined, undefined, {} as never);
		expect(afterDeliver.isError).toBeFalsy();
		expect(afterDeliver.content[0]?.type === "text" && afterDeliver.content[0].text).toBe("Plan already archived on deliver");

		// 6) Boss root task supports plan({ advance: true }) and auto-completes final step on finish_task(done).
		const rootRes = await rt.createTask("boss", "Coordinate release", "boss");
		expect(rootRes.taskId).toBeTruthy();
		const bossSet = rt.updatePlan("boss", {
			steps: [
				{ title: "Dispatch work", status: "in_progress" },
				{ title: "Merge and close", status: "pending" },
			],
		});
		expect(bossSet.ok).toBe(true);
		const bossAdv = rt.updatePlan("boss", { advance: true });
		expect(bossAdv.ok).toBe(true);
		if (bossAdv.ok) {
			expect(bossAdv.message).toBe("Plan 1/2 · now: ● Merge and close (final step)");
		}

		// Close staff task first, then Boss root task (at 1/2 -> auto-closes to 2/2 in task-history.jsonl).
		const staffClose = await rt.finishTask("boss", taskId, { outcome: "done" });
		expect(staffClose.ok).toBe(true);
		const rootClose = await rt.finishTask("boss", rootRes.taskId!, { outcome: "done" });
		expect(rootClose.ok).toBe(true);
		const history = readTaskHistory(paths);
		const rootHist = history.find((h) => h.taskId === rootRes.taskId);
		expect(rootHist?.plan?.steps.map((s) => s.status)).toEqual(["done", "done"]);
	} finally {
		rt.stop();
	}
});

it("plan/deliver-honesty: >= 2 unfinished steps stay honest across deliverable and history, cancelled keeps real progress, and failed deliver never mutates plan", async () => {
	const { dir, paths, team } = freshProject("plan-honesty");
	hireMembers(team, paths, [
		{ name: "w1", codename: "Lin", role: "worker", department: "" },
		{ name: "w2", codename: "Qiu", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const skippedId = "t-plan-skip";
	const cancelId = "t-plan-cancel";
	const failId = "t-plan-fail";
	writeTaskLedger(
		paths,
		new Map<string, UnifiedTaskRecord>([
			[
				skippedId,
				{
					taskId: skippedId,
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					text: "skipped plan work",
					state: "active",
					reportPath: join(paths.projectRoot, ".pi/steward", "skip.md"),
					createdAt: Date.now(),
					generation: 1,
					plan: makePlan(["in_progress", "pending", "pending"]),
				},
			],
			[
				cancelId,
				{
					taskId: cancelId,
					target: "w2",
					assigner: "boss",
					assignerLabel: "boss",
					text: "cancelled plan work",
					state: "active",
					reportPath: join(paths.projectRoot, ".pi/steward", "cancel.md"),
					createdAt: Date.now(),
					generation: 1,
					plan: makePlan(["done", "done", "in_progress"]),
				},
			],
			[
				failId,
				{
					taskId: failId,
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					text: "rework missing response",
					state: "active",
					reportPath: join(paths.projectRoot, ".pi/steward", "fail.md"),
					createdAt: Date.now(),
					generation: 1,
					reworkCount: 1,
					deliverableVersion: 1,
					plan: makePlan(["done", "done", "in_progress"]),
				},
			],
		]),
	);

	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-plan-honesty",
		idleCoalesceMs: 0,
		deliverToBoss: () => {},
		onWarning: () => {},
	});
	trackRuntime(rt);
	try {
		rt.start();

		// 1) 0/3 delivered -> stays honest 0/3 in .v1.md and pending_review ledger before superior acceptance,
		//    then settles all remaining steps to done in task-history.jsonl once finish_task(done) accepts it
		//    while preserving `planAutoClosedSteps: 3` as an objective audit marker.
		const delSkipped = await rt.handleMemberRpc("w1", {
			kind: "deliver",
			requestId: "r-skip-1",
			generation: 1,
			taskId: skippedId,
			fields: { summary: "Done without ticking plan." },
			body: "Done without ticking plan.",
		});
		expect(delSkipped.ok).toBe(true);
		expect(readFileSync(memberDeliverableFile(paths, "w1", skippedId, 1, 1), "utf8")).toContain("Progress: 0/3");
		expect(readTaskLedger(paths).get(skippedId)?.plan?.steps.map((s) => s.status)).toEqual([
			"in_progress",
			"pending",
			"pending",
		]);
		const finSkipped = await rt.finishTask("boss", skippedId, { outcome: "done" });
		expect(finSkipped.ok).toBe(true);
		const histSkipped = readTaskHistory(paths).find((h) => h.taskId === skippedId);
		expect(histSkipped?.plan?.steps.map((s) => s.status), "done settlement closes lingering unfinished steps").toEqual([
			"done",
			"done",
			"done",
		]);
		expect(histSkipped?.planAutoClosedSteps).toBe(3);

		// 2) Cancelled task at 2/3 preserves exact interruption point (does not auto-close or stamp planAutoClosedSteps).
		const finCancel = await rt.finishTask("boss", cancelId, { outcome: "cancelled" });
		expect(finCancel.ok).toBe(true);
		const histCancel = readTaskHistory(paths).find((h) => h.taskId === cancelId);
		expect(histCancel?.plan?.steps.map((s) => s.status)).toEqual(["done", "done", "in_progress"]);
		expect(histCancel?.planAutoClosedSteps).toBeUndefined();

		// 3) Refused deliver (missing reworkResponse on rework round) must not mutate the 2/3 plan.
		const delRefused = await rt.handleMemberRpc("w1", {
			kind: "deliver",
			requestId: "r-fail-1",
			generation: 1,
			taskId: failId,
			fields: { summary: "Forgot reworkResponse" },
			body: "Forgot reworkResponse",
			expectedVersion: 2,
		});
		expect(delRefused.ok).toBe(false);
		expect(readTaskLedger(paths).get(failId)?.plan?.steps.map((s) => s.status)).toEqual(["done", "done", "in_progress"]);
	} finally {
		rt.stop();
	}
});

it("plan/reminder: triggers after 8 stale turns or compaction, skips nested codemode/errors/skip-tools, and preserves content cleanly", () => {
	const tracker = new PlanReminderTracker(PLAN_REMINDER_TURN_INTERVAL);
	const stalePlan = makePlan(["in_progress", "pending", "pending"]);
	let readCount = 0;
	const readPlan = () => {
		readCount += 1;
		return { taskId: "t-rem-1", multiTask: false, plan: stalePlan };
	};

	// Turns 1..7 without touching plan: never fires and never invokes readPlan!
	for (let turn = 0; turn < PLAN_REMINDER_TURN_INTERVAL - 1; turn += 1) {
		tracker.onTurnStart();
		expect(
			tracker.maybeBuildReminder(
				{ toolName: "bash", isError: false, content: [{ type: "text", text: "ok" }] },
				readPlan,
			),
		).toBeUndefined();
		tracker.onTurnEnd();
	}
	expect(readCount, "readPlan must stay lazy until due").toBe(0);

	// Complete turn 8 -> turnsSincePlanTouch hits 8.
	tracker.onTurnStart();
	tracker.onTurnEnd();

	// Next turn (turn 9): nested codemode sub-call, error result, skip-tools, and image-only result must all be skipped.
	tracker.onTurnStart();
	expect(
		tracker.maybeBuildReminder(
			{ toolName: "bash", parentToolCallId: "codemode-1", isError: false, content: [{ type: "text", text: "raw json" }] },
			readPlan,
		),
		"nested codemode sub-calls must never be polluted",
	).toBeUndefined();
	expect(
		tracker.maybeBuildReminder(
			{ toolName: "bash", isError: true, content: [{ type: "text", text: "boom" }] },
			readPlan,
		),
	).toBeUndefined();
	expect(
		tracker.maybeBuildReminder(
			{ toolName: "wait", isError: false, content: [{ type: "text", text: "waiting" }] },
			readPlan,
		),
	).toBeUndefined();
	expect(
		tracker.maybeBuildReminder(
			{ toolName: "read", isError: false, content: [{ type: "image" }] },
			readPlan,
		),
	).toBeUndefined();

	// Eligible top-level tool (including outer codemode) fires ONCE per turn.
	const firstReminder = tracker.maybeBuildReminder(
		{ toolName: "codemode", isError: false, content: [{ type: "text", text: "script ok" }] },
		readPlan,
	);
	expect(firstReminder).toBe(
		'[plan: 0/3 still on "Step 1" — if you\'ve moved on, call plan({ advance: true }) in parallel with your next tool]',
	);
	const merged = appendTextToToolResultContent([{ type: "text", text: "script ok" }], firstReminder!);
	expect(merged[0]?.text).toBe(`script ok\n${firstReminder}`);

	// Second sibling tool in the same turn does not repeat the reminder.
	expect(
		tracker.maybeBuildReminder(
			{ toolName: "bash", isError: false, content: [{ type: "text", text: "ok2" }] },
			readPlan,
		),
	).toBeUndefined();
	tracker.onTurnEnd();

	// Compaction (compress or session_compact) triggers promptly on the next eligible tool without waiting 8 turns.
	tracker.onTurnStart();
	expect(
		tracker.maybeBuildReminder(
			{ toolName: "compress", isError: false, content: [{ type: "text", text: "compressed" }] },
			readPlan,
		),
	).toBeUndefined();
	tracker.onTurnEnd();

	tracker.onTurnStart();
	const postCompact = tracker.maybeBuildReminder(
		{ toolName: "read", isError: false, content: [{ type: "text", text: "file body" }] },
		() => ({ taskId: "t-rem-1", multiTask: true, plan: stalePlan }),
	);
	expect(postCompact).toBe(
		'[plan: 0/3 still on "Step 1" — if you\'ve moved on, call plan({ advance: true, taskId: "t-rem-1" }) in parallel with your next tool]',
	);
	tracker.onTurnEnd();

	// Touching plan resets pending compaction reminder too.
	tracker.onCompacted();
	tracker.onTurnStart();
	expect(
		tracker.maybeBuildReminder(
			{ toolName: "plan", isError: false, content: [{ type: "text", text: "Plan 1/3" }] },
			readPlan,
		),
	).toBeUndefined();
	expect(
		tracker.maybeBuildReminder(
			{ toolName: "read", isError: false, content: [{ type: "text", text: "file body" }] },
			readPlan,
		),
	).toBeUndefined();
});

it("plan/explorer-autoclose & boss-hook: explorer deliver auto-closes final step in deliverable+history, and boss tool_result preserves structuredContent", async () => {
	const { dir, paths, team } = freshProject("plan-explorer-boss-hook");
	hireMembers(team, paths, [{ name: "e1", codename: "Tan", role: "explorer", department: "" }]);
	saveTeam(paths, team);

	const expId = "t-plan-exp-1";
	writeTaskLedger(
		paths,
		new Map<string, UnifiedTaskRecord>([
			[
				expId,
				{
					taskId: expId,
					target: "e1",
					assigner: "boss",
					assignerLabel: "boss",
					text: "explore module",
					state: "active",
					reportPath: join(paths.projectRoot, ".pi/steward", "exp.md"),
					createdAt: Date.now(),
					generation: 1,
					plan: makePlan(["done", "done", "in_progress"]),
				},
			],
		]),
	);

	// 1) Explorer deliver auto-closes task AND completes final plan step consistently in .v1.md + task-history.jsonl.
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-plan-exp",
		idleCoalesceMs: 0,
		deliverToBoss: () => {},
		onWarning: () => {},
	});
	trackRuntime(rt);
	try {
		rt.start();
		const reply = await rt.handleMemberRpc("e1", {
			kind: "deliver",
			requestId: "r-exp-1",
			generation: 1,
			taskId: expId,
			fields: { summary: "Accepted — findings summarized." },
			body: "Accepted — findings summarized.",
		});
		expect(reply.ok, `explorer deliver must succeed: ${reply.text}`).toBe(true);
		const v1 = memberDeliverableFile(paths, "e1", expId, 1, 1);
		expect(readFileSync(v1, "utf8")).toContain("Progress: 3/3");
		const hist = readTaskHistory(paths).find((h) => h.taskId === expId);
		expect(hist?.plan?.steps.map((s) => s.status)).toEqual(["done", "done", "done"]);
	} finally {
		rt.stop();
	}

	// 2) Boss extension hook: after session_compact, top-level tool_result appends stale-plan reminder while preserving structuredContent,
	//    and nested codemode sub-calls (`parentToolCallId`) remain untouched.
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();
	let commandHandler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
	const pi = {
		on: (event: string, fn: (event: unknown, ctx: unknown) => unknown) => {
			handlers.set(event, fn);
		},
		registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
			if (name === "steward") commandHandler = def.handler;
		},
		registerTool: (def: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) => {
			tools.set(def.name, def);
		},
		registerShortcut: () => {},
		registerFlag: () => {},
		getActiveTools: () => [],
		setActiveTools: () => {},
		appendEntry: () => {},
		sendMessage: () => {},
		sendUserMessage: () => {},
	};
	stewardExtension(pi as never);
	const ctx = {
		cwd: dir,
		hasUI: true,
		mode: "tui",
		isIdle: () => true,
		sessionManager: { getSessionFile: () => join(dir, "boss.jsonl"), getSessionId: () => "sess-boss-plan-hook", getBranch: () => [] },
		ui: {
			theme: { fg: (_c: string, s: string) => s, bold: (s: string) => s },
			notify: () => {},
			getEditorComponent: () => undefined,
			setEditorComponent: () => {},
			setWidget: () => {},
			setFooter: () => {},
			setStatus: () => {},
			setHeader: () => {},
			setWorkingMessage: () => {},
			custom: async () => undefined,
		},
	};
	try {
		await commandHandler!("start", ctx);
		await tools.get("create_wf")!.execute("c1", { target: "boss", goal: "Ship plan upgrade" }, undefined, undefined, ctx);
		await tools.get("plan")!.execute(
			"c2",
			{
				steps: [
					{ title: "Audit files", status: "in_progress" },
					{ title: "Verify checks", status: "pending" },
				],
			},
			undefined,
			undefined,
			ctx,
		);
		// Trigger compaction -> arms reminder for next eligible top-level tool_result.
		handlers.get("session_compact")?.({}, ctx);
		handlers.get("turn_start")?.({}, ctx);

		// Nested codemode sub-call must NOT be modified.
		const nested = handlers.get("tool_result")?.(
			{
				toolName: "read",
				parentToolCallId: "cm-1",
				isError: false,
				content: [{ type: "text", text: '{"ok":true}' }],
				structuredContent: { ok: true },
			},
			ctx,
		);
		expect(nested).toBeUndefined();

		// Top-level tool_result receives the single-line reminder AND preserves structuredContent!
		const structured = { count: 42 };
		const top = handlers.get("tool_result")?.(
			{
				toolName: "get_wf",
				isError: false,
				content: [{ type: "text", text: "task list" }],
				structuredContent: structured,
			},
			ctx,
		) as { content?: Array<{ type: string; text?: string }>; structuredContent?: unknown } | undefined;
		expect(top?.content?.[0]?.text).toContain('[plan: 0/2 still on "Audit files"');
		expect(top?.content?.[0]?.text).toContain("plan({ advance: true })");
		expect(top?.structuredContent, "structuredContent must be preserved when rewriting content").toBe(structured);
	} finally {
		await handlers.get("session_shutdown")?.({}, ctx);
	}
});

it("plan/reminder edge cases: completed sibling plan never masks unfinished task, cross-task switch without deliver reminds at turn 8 (not 16), and planless sessions throttle readPlan", () => {
	// 1) P1: Parallel tasks [taskA (3/3 done), taskB (0/4 unfinished)] -> selectUnfinishedPlanTask picks taskB with multiTask=true.
	const picked = selectUnfinishedPlanTask([
		{ taskId: "taskA", state: "active", plan: makePlan(["done", "done", "done"]) },
		{ taskId: "taskB", state: "active", plan: makePlan(["in_progress", "pending", "pending", "pending"]) },
	]);
	expect(picked?.taskId).toBe("taskB");
	expect(picked?.multiTask).toBe(true);
	expect(selectUnfinishedPlanTask([{ taskId: "taskA", state: "active", plan: makePlan(["done", "done"]) }])).toBeUndefined();

	// 2) P2: Cross-task switch without `deliver` (e.g. Boss finishes taskA, opens taskB, calls plan({ steps })) must remind at 8 turns, not 16.
	const switchTracker = new PlanReminderTracker(PLAN_REMINDER_TURN_INTERVAL);
	const planA = makePlan(["in_progress", "pending"]);
	const planB = makePlan(["in_progress", "pending", "pending"]);
	for (let i = 0; i < PLAN_REMINDER_TURN_INTERVAL; i += 1) {
		switchTracker.onTurnStart();
		switchTracker.onTurnEnd();
	}
	switchTracker.onTurnStart();
	expect(
		switchTracker.maybeBuildReminder(
			{ toolName: "bash", isError: false, content: [{ type: "text", text: "ok" }] },
			() => ({ taskId: "taskA", multiTask: false, plan: planA }),
		),
	).toContain("Step 1");
	switchTracker.onTurnEnd();

	// Switch to taskB without `deliver`: model creates planB on turn 1 of taskB.
	switchTracker.onTurnStart();
	expect(
		switchTracker.maybeBuildReminder(
			{ toolName: "plan", isError: false, content: [{ type: "text", text: "Plan updated" }] },
			() => ({ taskId: "taskB", multiTask: false, plan: planB }),
		),
	).toBeUndefined();
	switchTracker.onTurnEnd();

	// 8 stale turns on taskB -> must remind immediately on turn 9 (NOT swallowed until turn 17!).
	for (let i = 0; i < PLAN_REMINDER_TURN_INTERVAL; i += 1) {
		switchTracker.onTurnStart();
		switchTracker.onTurnEnd();
	}
	switchTracker.onTurnStart();
	const taskBReminder = switchTracker.maybeBuildReminder(
		{ toolName: "bash", isError: false, content: [{ type: "text", text: "ok" }] },
		() => ({ taskId: "taskB", multiTask: false, plan: planB }),
	);
	expect(taskBReminder, "first reminder on taskB must fire right after 8 stale turns, not 16").toContain('0/3 still on "Step 1"');
	switchTracker.onTurnEnd();

	// 3) P2: Planless long session resets cooldown on miss so it does NOT re-read tasks.json on every single tool_result.
	const planlessTracker = new PlanReminderTracker(PLAN_REMINDER_TURN_INTERVAL);
	let probes = 0;
	const readEmpty = () => {
		probes += 1;
		return undefined;
	};
	for (let i = 0; i < PLAN_REMINDER_TURN_INTERVAL; i += 1) {
		planlessTracker.onTurnStart();
		planlessTracker.onTurnEnd();
	}
	// Turn 9 with 5 tool calls + turn 10 with 5 tool calls -> only ONE probe on the very first call of turn 9!
	for (let turn = 0; turn < 2; turn += 1) {
		planlessTracker.onTurnStart();
		for (let call = 0; call < 5; call += 1) {
			expect(
				planlessTracker.maybeBuildReminder(
					{ toolName: "bash", isError: false, content: [{ type: "text", text: "ok" }] },
					readEmpty,
				),
			).toBeUndefined();
		}
		planlessTracker.onTurnEnd();
	}
	expect(probes, "planless session must reset cooldown after a miss instead of polling every tool_result").toBe(1);
});
