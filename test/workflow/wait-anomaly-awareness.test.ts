import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { RackEvent } from "../../src/rack/rack-protocol.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import { createWaitTool } from "../../src/tools/wait.ts";
import { formatStalledCard } from "../../src/workflow/delivery/wait-barriers.ts";
import { mutateWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { redactStatus, StatusTracker } from "../../src/workflow/status.ts";
import { writeTaskLedger, type UnifiedTaskRecord } from "../../src/workflow/task-store.ts";
import {
	DEFAULT_WAIT_IDLE_TIMEOUT_MS,
	matchesWaitEvent,
	resolveWaitIdleTimeoutMs,
	WAIT_EVENT_TYPES,
	type WaitRequest,
} from "../../src/workflow/wait-barrier.ts";

const tmpDirs: string[] = [];
afterEach(() => {
	for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("StatusTracker tracks working, reasoning, awaiting_model, retrying, and compacting phases purely from runtime events and redacts disk output", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-live-phase-"));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const tracker = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});

	tracker.begin("lin", "t-1");
	tracker.observe("lin", { kind: "request_start" });
	expect(tracker.isRequestOpen("lin")).toBe(true);
	expect(tracker.get("lin")?.activityPhase).toBe("awaiting_model");
	expect(tracker.get("lin")?.lastOperation).toBe("model request started");

	tracker.observe("lin", { kind: "text_delta", text: "checking merge recovery", thinking: true });
	expect(tracker.get("lin")?.activityPhase).toBe("reasoning");
	expect(tracker.get("lin")?.lastOperation).toBe("reasoning");

	tracker.observe("lin", { kind: "tool_start", tool: "bash", args: { command: "pnpm vitest run test/workflow/" } });
	expect(tracker.get("lin")?.activityPhase).toBe("working");
	expect(tracker.get("lin")?.currentTool).toContain("bash pnpm vitest run");
	expect(tracker.get("lin")?.lastOperation).toBe("tool bash started");

	tracker.observe("lin", { kind: "tool_end", tool: "bash", isError: false });
	expect(tracker.get("lin")?.activityPhase).toBe("awaiting_model");
	expect(tracker.get("lin")?.lastOperation).toBe("tool bash finished");

	tracker.observe("lin", {
		kind: "retry_start",
		attempt: 2,
		maxAttempts: 5,
		delayMs: 18_000,
		reason: "API rate limit token=ghp_123456789012345678901234567890123456",
	});
	const retrySt = tracker.get("lin")!;
	expect(retrySt.activityPhase).toBe("retrying");
	expect(retrySt.retry?.attempt).toBe(2);
	expect(retrySt.retry?.maxAttempts).toBe(5);
	expect(retrySt.retry?.reason).toContain("API rate limit");
	expect(retrySt.retry?.reason).not.toContain("ghp_123456789012345678901234567890123456");

	// Disk persistence strips retry/lastOperation/compactingSince while preserving safe enum activityPhase
	const onDisk = redactStatus(retrySt);
	expect(onDisk.activityPhase).toBe("retrying");
	expect(onDisk.retry).toBeUndefined();
	expect(onDisk.lastOperation).toBeUndefined();

	tracker.observe("lin", { kind: "retry_end", success: true, attempt: 2 });
	expect(tracker.get("lin")?.retry).toBeUndefined();

	tracker.observe("lin", { kind: "compaction_start", reason: "threshold" });
	expect(tracker.get("lin")?.activityPhase).toBe("compacting");
	expect(tracker.get("lin")?.compactingSince).toBeTypeOf("number");
	expect(redactStatus(tracker.get("lin")!).compactingSince).toBeUndefined();

	tracker.observe("lin", { kind: "compaction_end" });
	expect(tracker.get("lin")?.compactingSince).toBeUndefined();
	expect(tracker.get("lin")?.lastOperation).toBe("compaction finished");
});

it("wait tool & wait-barrier support stalled event and idleTimeoutMs resolution", async () => {
	expect(WAIT_EVENT_TYPES).toContain("stalled");
	expect(resolveWaitIdleTimeoutMs({ events: ["delivery", "blocker", "stalled"] })).toBe(DEFAULT_WAIT_IDLE_TIMEOUT_MS);
	expect(resolveWaitIdleTimeoutMs({ events: ["delivery"], idleTimeoutMs: 120_000 })).toBe(120_000);
	expect(resolveWaitIdleTimeoutMs({ events: ["delivery"] })).toBeUndefined();
	expect(matchesWaitEvent(new Set(["delivery", "stalled"]), "stalled")).toBe(true);
	expect(matchesWaitEvent(new Set(["delivery", "blocker"]), "stalled")).toBe(true);
	expect(matchesWaitEvent(new Set(["delivery"]), "stalled")).toBe(false);

	let captured: WaitRequest | undefined;
	const waitTool = createWaitTool("boss", (req) => {
		captured = req;
	});
	const res = await waitTool.execute(
		"w-1",
		{ events: ["delivery", "blocker", "stalled"], idleTimeoutMs: 300_000 },
		undefined as never,
		undefined as never,
		undefined as never,
	);
	expect(captured?.events).toEqual(["delivery", "blocker", "stalled"]);
	expect(captured?.idleTimeoutMs).toBe(300_000);
	const text = res.content[0] && "text" in res.content[0] ? res.content[0].text : "";
	expect(text).toContain("idle stall wakeup: 5m");
});

it("formatStalledCard, findIdleStalledTargets, and get_task live [TEAM STATUS] distinguish active work, retries, and true stalls", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-wait-anomaly-"));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "chen", codename: "Chen", role: "worker", department: "" },
		{ name: "lin", codename: "Lin", role: "worker", department: "" },
		{ name: "yan", codename: "Yan", role: "worker", department: "" },
		{ name: "yu", codename: "Yu", role: "reviewer", department: "" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => true,
		onChange: () => {},
		onWarning: () => {},
	});
	try {
		// Seed in-flight tasks via task ledger + runtime pending + tracker live states
		const now = Date.now();
		const mkRec = (taskId: string, target: string, text: string, startedAt: number): UnifiedTaskRecord => ({
			taskId,
			target,
			assigner: "boss",
			assignerLabel: "boss",
			state: "active",
			text,
			reportPath: join(dir, `${taskId}.md`),
			createdAt: startedAt,
			startedAt,
			lastProgressAt: startedAt,
		});
		writeTaskLedger(
			paths,
			new Map([
				["t-chen", mkRec("t-chen", "chen", "Run workflow regression suite", now - 372_000)],
				["t-lin", mkRec("t-lin", "lin", "Inspect merge recovery", now - 522_000)],
				["t-yan", mkRec("t-yan", "yan", "Audit lock paths", now - 260_000)],
			]),
		);
		const host = (rt as unknown as { host: { pending: Map<string, unknown> } }).host;
		host.pending.set("t-chen", {
			taskId: "t-chen",
			target: "chen",
			assigner: "boss",
			sender: "boss",
			text: "Run workflow regression suite",
			acceptedAt: now - 372_000,
			started: { at: now - 372_000 },
			cancellation: new AbortController(),
		});
		host.pending.set("t-lin", {
			taskId: "t-lin",
			target: "lin",
			assigner: "boss",
			sender: "boss",
			text: "Inspect merge recovery",
			acceptedAt: now - 522_000,
			started: { at: now - 522_000 },
			cancellation: new AbortController(),
		});
		host.pending.set("t-yan", {
			taskId: "t-yan",
			target: "yan",
			assigner: "boss",
			sender: "boss",
			text: "Audit lock paths",
			acceptedAt: now - 260_000,
			started: { at: now - 260_000 },
			cancellation: new AbortController(),
		});

		rt.tracker.begin("chen", "t-chen");
		rt.tracker.observe("chen", { kind: "tool_start", tool: "bash", args: { command: "pnpm vitest run test/workflow/" } });

		rt.tracker.begin("lin", "t-lin");
		rt.tracker.observe("lin", { kind: "request_start" });
		// Simulate lin silent for 8m42s while model request stayed open
		const linStatus = rt.tracker.get("lin")!;
		linStatus.lastEventAt = now - 522_000;

		rt.tracker.begin("yan", "t-yan");
		rt.tracker.observe("yan", {
			kind: "retry_start",
			attempt: 2,
			maxAttempts: 5,
			delayMs: 360_000,
			reason: "API rate limit",
		});
		// Even if lastEventAt is old, an active scheduled retry countdown must NOT be flagged as stalled!
		const yanStatus = rt.tracker.get("yan")!;
		yanStatus.lastEventAt = now - 400_000;

		// 1) get_task [TEAM STATUS] shows real-time phase, tool/retry details, and last activity age
		const teamText = rt.getTaskText({ section: "assigned" });
		expect(teamText).toContain("Chen(worker)");
		expect(teamText).toContain("(working");
		expect(teamText).toContain("tool: bash pnpm vitest run test/workflow/");
		expect(teamText).toContain("last activity:");
		expect(teamText).toContain("Lin(worker)");
		expect(teamText).toContain("(awaiting_model");
		expect(teamText).toContain("last op: model request started");
		expect(teamText).toContain("Yan(worker)");
		expect(teamText).toContain("(retrying 2/5");
		expect(teamText).toContain("retry: API rate limit · next retry:");
		expect(teamText).toContain("Yu(reviewer) · direct · available");

		// 1b) get_task({ taskId }) distinguishes last progress report from live runtime activity
		const chenTaskDetail = rt.getTaskText({ taskId: "t-chen" });
		expect(chenTaskDetail).toContain("Live: working · tool: bash pnpm vitest run test/workflow/ · last activity:");

		// 2) findIdleStalledTargets catches lin (hung open request > 5m), ignores active chen and scheduled-retry yan
		const stalled = rt.findIdleStalledTargets("boss", { idleTimeoutMs: 300_000, now });
		expect(stalled.targets).toHaveLength(1);
		expect(stalled.targets[0]?.member).toBe("lin");
		expect(stalled.targets[0]?.requestOpen).toBe(true);
		expect(stalled.targets[0]?.toolRunning).toBeUndefined();
		expect(stalled.text).toContain("[STALLED]");
		expect(stalled.text).toContain("Lin (lin) may be stuck (task t-lin)");
		expect(stalled.text).toContain("Last operation:\n  model request started");
		expect(stalled.text).toContain("Runtime:\n  process alive\n  no tool running\n  model request open\n  no retry scheduled");
		expect(stalled.text).toContain("Available actions:");
		expect(stalled.text).toContain('get_wf({ wfId: "t-lin" })');
		expect(stalled.text).toContain('finish_wf({ wfId: "t-lin", outcome: "cancelled" })');

		// 3) Standalone card formatter handles running tool + compacting states cleanly
		const toolStallCard = formatStalledCard({
			member: "chen",
			codename: "Chen",
			taskId: "t-chen",
			silentMs: 360_000,
			lastOperation: "tool running: bash pnpm vitest",
			processAlive: true,
			toolRunning: "bash pnpm vitest",
			requestOpen: false,
			compacting: false,
		});
		expect(toolStallCard).toContain("tool running (bash pnpm vitest)");
		expect(toolStallCard).toContain("no model request open");
	} finally {
		await rt.stopAndWait();
	}
});

it("acting-vacant wait ownership covers manager-backed and boss-backed delegated tasks across arm, stall, and progress", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-acting-vacant-wait-"));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "l1", codename: "Lead", role: "manager", department: "eng" },
		{ name: "w1", codename: "Won", role: "worker", department: "fe", parentDepartment: "eng" },
		{ name: "w2", codename: "Top", role: "worker", department: "top" },
		{ name: "om", codename: "Other", role: "manager", department: "ops" },
	]);
	saveTeam(paths, team);
	const rt = new StewardRuntime({ cwd: dir, idleCoalesceMs: 0, deliverToBoss: () => true, onChange: () => {}, onWarning: () => {} });
	try {
		const now = Date.now();
		const record = (
			taskId: string,
			target: string,
			assigner: string,
			assignerDepartment: string,
			text: string,
		): UnifiedTaskRecord => ({
			taskId,
			target,
			assigner,
			assignerLabel: "OldLead",
			assignerDepartment,
			state: "active",
			text,
			reportPath: join(dir, `${taskId}.md`),
			createdAt: now - 600_000,
			startedAt: now - 600_000,
		});
		writeTaskLedger(
			paths,
			new Map([
				["t-padded", record("t-padded", "w1", "oldlead", "fe", "delegated by the departed fe lead")],
				["t-top", record("t-top", "w2", "oldlead", "top", "delegated by the departed top lead")],
			]),
		);
		const host = (rt as unknown as { host: { pending: Map<string, unknown> } }).host;
		const pending = (taskId: string, target: string, assignerDepartment: string, text: string) => ({
			taskId,
			target,
			assigner: "oldlead",
			sender: "OldLead",
			assignerDepartment,
			text,
			acceptedAt: now - 600_000,
			started: { at: now - 600_000 },
			cancellation: new AbortController(),
		});
		host.pending.set("t-padded", pending("t-padded", "w1", "fe", "delegated by the departed fe lead"));
		host.pending.set("t-top", pending("t-top", "w2", "top", "delegated by the departed top lead"));
		rt.tracker.begin("w1", "t-padded");
		rt.tracker.observe("w1", { kind: "request_start" });
		rt.tracker.begin("w2", "t-top");
		rt.tracker.observe("w2", { kind: "request_start" });
		rt.tracker.get("w1")!.lastEventAt = now - 400_000;
		rt.tracker.get("w2")!.lastEventAt = now - 400_000;

		// fe is vacant under eng, so l1 (not boss) acts as its supervisor and owns the departed fe lead's task.
		expect(rt.armWaitBarrier("l1", { tasks: ["t-padded"], mode: "all" })).toMatchObject({
			armed: true,
			tracking: ["t-padded"],
		});
		rt.releaseWaitBarrier("l1", "interrupted", false);
		expect(rt.armWaitBarrier("l1", { mode: "all" })).toMatchObject({ armed: true, tracking: ["t-padded"] });
		rt.releaseWaitBarrier("l1", "interrupted", false);
		expect(rt.armWaitBarrier("l1", { tasks: ["t-top"], mode: "all" })).toEqual({
			armed: false,
			skipped: true,
			tracking: [],
		});
		expect(rt.findIdleStalledTargets("l1", { idleTimeoutMs: 300_000, now }).targets.map((t) => t.taskId)).toEqual([
			"t-padded",
		]);
		expect(rt.formatActiveProgress("l1")).toContain("t-padded");
		expect(rt.formatActiveProgress("l1")).not.toContain("t-top");

		// top is a vacant top-level department, so boss acts as its supervisor and owns the departed top lead's task.
		expect(rt.checkBossWait({ tasks: ["t-top"], mode: "all" }).allowed).toBe(true);
		expect(rt.checkBossWait({ tasks: ["t-padded"], mode: "all" }).allowed).toBe(false);
		expect(rt.armWaitBarrier("boss", { tasks: ["t-top"], mode: "all" })).toMatchObject({
			armed: true,
			tracking: ["t-top"],
		});
		rt.releaseWaitBarrier("boss", "interrupted", false);
		expect(rt.armWaitBarrier("boss", { tasks: ["t-padded"], mode: "all" })).toEqual({
			armed: false,
			skipped: true,
			tracking: [],
		});
		expect(rt.findIdleStalledTargets("boss", { idleTimeoutMs: 300_000, now }).targets.map((t) => t.taskId)).toEqual([
			"t-top",
		]);
		expect(rt.formatActiveProgress("boss")).toContain("t-top");
		expect(rt.formatActiveProgress("boss")).not.toContain("t-padded");

		// A manager outside the vacancy chain keeps its narrow wait scope.
		expect(rt.armWaitBarrier("om", { tasks: ["t-padded"], mode: "all" })).toEqual({
			armed: false,
			skipped: true,
			tracking: [],
		});
		expect(rt.findIdleStalledTargets("om", { idleTimeoutMs: 300_000, now }).targets).toEqual([]);
	} finally {
		await rt.stopAndWait();
	}
});

it("stall inspection treats a workflow inherited by a replacement manager as its own wait target", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-inherited-wf-stall-"));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "m2", codename: "Milo", role: "manager", department: "eng" }]);
	saveTeam(paths, team);
	const now = Date.now();
	const wfId = "wf-inherited-run";
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows[wfId] = {
			version: 3,
			id: wfId,
			name: "Inherited run gate",
			owner: "m1",
			ownerDepartment: "eng",
			round: 1,
			reworkCount: 0,
			contributors: [],
			entryNodes: ["gate"],
			outputNodes: ["gate"],
			status: "running",
			nodes: {
				gate: { id: "gate", kind: "run", state: "running", pipe: "summary", activations: 1, updatedAt: now, run: ["true"] },
			},
			nodeOrder: ["gate"],
			edges: [],
			edgeStates: Object.create(null),
			edgeSeq: 0,
			activitySeq: 1,
			createdAt: now,
			roundStartedAt: now,
			updatedAt: now,
		};
		markDirty();
	});
	const rt = new StewardRuntime({ cwd: dir, idleCoalesceMs: 0, deliverToBoss: () => true, onChange: () => {}, onWarning: () => {} });
	const wakes: Array<{ name: string; text: string }> = [];
	try {
		rt.pool.insert = async (name, text) => {
			wakes.push({ name, text });
			return "";
		};
		rt.pool.say = async () => {};
		rt.tracker.observe("m2", { kind: "waiting", generation: 1 } as RackEvent);
		rt.checkWaitStalls();
		expect(
			wakes.filter((w) => w.name === "m2" && w.text.includes("WAIT OVER")),
			"the inherited running workflow keeps m2's wait alive instead of an orphan WAIT OVER wake",
		).toEqual([]);
	} finally {
		await rt.stopAndWait();
	}
});
