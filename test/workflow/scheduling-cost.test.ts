import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	extractAssistantAction,
	extractStatusInjectionStats,
	SessionTraceTracker,
} from "../../src/rack/trace-extract.ts";
import {
	buildCostSnapshot,
	parseCostArgs,
	renderBossSchedulingPlain,
	renderCostView,
	type CostViewState,
} from "../../src/tui/cost/index.ts";
import { createPalette, type ViewThemeLike } from "../../src/tui/view/palette.ts";
import type { GraphWorkflowHistoryRecord, GraphWorkflowRecord } from "../../src/workflow/graph-model.ts";
import { latestTaskHistoryByTaskId, type TaskMetricRecord } from "../../src/workflow/metrics.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import {
	analyzeSchedulingCost,
	BOSS_SCHEDULING_CATEGORY_ORDER,
	classifyBossTurnCategory,
	isNoopBossWake,
	summarizeDuplicateVerifications,
} from "../../src/workflow/scheduling-cost.ts";
import { readTaskHistoryAll, type TaskHistoryRecord } from "../../src/workflow/task-history.ts";
import {
	appendTokenTrace,
	readTokenTrace,
	type TokenTraceRecord,
} from "../../src/workflow/token-trace.ts";
import type { WorktreeVerificationLedger } from "../../src/workflow/verification.ts";
import {
	readAllTaskVerifications,
	readTaskVerification,
	recordTaskVerification,
	summarizeVerificationStats,
} from "../../src/workflow/verification-store.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";
import { buildTeam, freshGitProject, runtimeInternals, seedLedger, stubPool } from "./_ledger-fixture.ts";

const fakeTheme: ViewThemeLike = {
	appearance: "dark",
	getColorMode: () => "truecolor",
	getFgAnsi: () => "",
};

function makeTurn(overrides: {
	agent?: Partial<TokenTraceRecord["agent"]>;
	trigger?: Partial<TokenTraceRecord["trigger"]>;
	action?: Partial<TokenTraceRecord["action"]>;
	usage?: Partial<TokenTraceRecord["usage"]>;
	cache?: TokenTraceRecord["cache"];
	ts?: number;
	turnIndex?: number;
	kind?: TokenTraceRecord["kind"];
}): TokenTraceRecord {
	const input = overrides.usage?.input ?? 1000;
	const cacheRead = overrides.usage?.cacheRead ?? 8000;
	const cacheWrite = overrides.usage?.cacheWrite ?? 0;
	const output = overrides.usage?.output ?? 200;
	const total = overrides.usage?.total ?? input + cacheRead + cacheWrite + output;
	const cost = overrides.usage?.cost ?? 0.05;
	return {
		version: 1,
		kind: overrides.kind ?? "turn",
		ts: overrides.ts ?? 1_760_000_000_000,
		turnIndex: overrides.turnIndex ?? 0,
		agent: {
			name: overrides.agent?.name ?? "boss",
			codename: overrides.agent?.codename ?? "前台",
			role: overrides.agent?.role ?? "boss",
			department: overrides.agent?.department ?? "",
		},
		trigger: {
			kind: "user",
			from: "user",
			...overrides.trigger,
		},
		action: {
			stopReason: "toolUse",
			textChars: 60,
			thinkingChars: 0,
			toolCalls: [],
			...overrides.action,
		},
		usage: {
			input,
			cacheRead,
			cacheWrite,
			output,
			total,
			cost,
			...(overrides.usage?.costBreakdown ? { costBreakdown: overrides.usage.costBreakdown } : {}),
		},
		...(overrides.cache ? { cache: overrides.cache } : {}),
		compression: { kind: "none" },
		durationMs: 1200,
	};
}

describe("trace-extract subAction and status-injection metrics (M13-safe)", () => {
	it("extracts whitelisted subActions without leaking arbitrary arguments or secrets", () => {
		const action = extractAssistantAction({
			content: [
				{
					type: "toolCall",
					name: "worktree",
					arguments: { action: "show", taskId: "t-1", files: ["/secret/token=abc123"] },
				},
				{
					type: "toolCall",
					name: "worktree",
					arguments: { action: "rm -rf /secret/evil" },
				},
				{
					type: "toolCall",
					name: "get_task",
					arguments: { section: "ready" },
				},
				{
					type: "toolCall",
					name: "create_task",
					arguments: { target: "chen", reviewOf: "t-1", goal: "secret goal" },
				},
				{
					type: "toolCall",
					name: "create_task",
					arguments: { target: "boss", goal: "root goal" },
				},
				{
					type: "toolCall",
					name: "finish_task",
					arguments: { taskId: "t-1", merge: true },
				},
			],
		});

		expect(action.toolCalls.map((tc) => [tc.name, tc.subAction])).toEqual([
			["worktree", "show"],
			["worktree", undefined],
			["get_task", "ready"],
			["create_task", "review"],
			["create_task", "boss"],
			["finish_task", "merge"],
		]);
		expect(JSON.stringify(action)).not.toContain("secret");
		expect(JSON.stringify(action)).not.toContain("abc123");
	});

	it("tracks statusInjectChars and repeatedStatusChars across turns and round-trips through token-trace.jsonl", () => {
		const proj = freshProject("sched-trace-roundtrip");
		const tracker = new SessionTraceTracker();
		const statusMsg = [
			"[deliver v1 from bai]",
			"Summary: fixed auth",
			"",
			"[Capacity] W 1/4 · R 0/2",
			"",
			"[READY]",
			"ACCEPT (1)",
			"  t-1  bai  fixed auth",
		].join("\n");

		// Turn 0: first time seeing [Capacity] and [READY] -> statusInjectChars > 0, repeatedStatusChars === 0
		tracker.onContext([{ role: "user", content: statusMsg }], false);
		tracker.onTurnStart(false, 1000);
		const t0 = tracker.onAssistantMessageEnd(
			{
				role: "assistant",
				stopReason: "toolUse",
				content: [{ type: "toolCall", name: "worktree", arguments: { action: "show", taskId: "t-1" } }],
				usage: { input: 500, output: 100, cacheRead: 4000, cacheWrite: 0, totalTokens: 4600, cost: { total: 0.02 } },
			},
			{ now: 1500 },
		);
		expect(t0).toBeDefined();
		expect(t0!.trigger.inboundChars).toBe(statusMsg.length);
		expect(t0!.trigger.statusInjectChars).toBeGreaterThan(30);
		expect(t0!.trigger.repeatedStatusChars).toBeUndefined();
		expect(t0!.action.toolCalls[0]?.subAction).toBe("show");

		// Turn 1: identical [Capacity] and [READY] re-injected -> repeatedStatusChars > 0
		const secondMsg = [
			"[Tail-alert] idle capacity",
			"",
			"[Capacity] W 1/4 · R 0/2",
			"",
			"[READY]",
			"ACCEPT (1)",
			"  t-1  bai  fixed auth",
		].join("\n");
		tracker.onContext([{ role: "assistant", content: "ok" }, { role: "user", content: secondMsg }], false);
		tracker.onTurnStart(false, 2000);
		const t1 = tracker.onAssistantMessageEnd(
			{
				role: "assistant",
				stopReason: "toolUse",
				content: [{ type: "toolCall", name: "wait", arguments: {} }],
				usage: { input: 400, output: 40, cacheRead: 4600, cacheWrite: 0, totalTokens: 5040, cost: { total: 0.015 } },
			},
			{ now: 2300 },
		);
		expect(t1).toBeDefined();
		expect(t1!.trigger.statusInjectChars).toBeGreaterThan(50);
		expect(t1!.trigger.repeatedStatusChars).toBeGreaterThan(30);
		expect(t1!.trigger.repeatedStatusChars!).toBeLessThanOrEqual(t1!.trigger.statusInjectChars!);

		// Re-anchored ordon-context is also measured
		const reanchorStats = extractStatusInjectionStats(
			[
				{ role: "assistant", content: "done" },
				{ customType: "ordon-context", content: "[ORDON ACTIVE]\n[TEAM] bai: idle" },
			],
			true,
			new Set<string>(),
		);
		expect(reanchorStats.statusInjectChars).toBeGreaterThan(20);

		// Persist & read back through token-trace.jsonl
		const rec: TokenTraceRecord = {
			version: 1,
			agent: { name: "boss", codename: "前台", role: "boss", department: "" },
			...t1!,
		};
		expect(appendTokenTrace(proj.paths, rec)).toBe(true);
		const loaded = readTokenTrace(proj.paths);
		expect(loaded).toHaveLength(1);
		expect(loaded[0]!.trigger.inboundChars).toBe(t1!.trigger.inboundChars);
		expect(loaded[0]!.trigger.statusInjectChars).toBe(t1!.trigger.statusInjectChars);
		expect(loaded[0]!.trigger.repeatedStatusChars).toBe(t1!.trigger.repeatedStatusChars);
	});
});

describe("verification-store repeat execution tracking", () => {
	it("accumulates repeatCount and repeatDurationMs on identical fingerprint and resets when worktree changes", () => {
		const proj = freshProject("sched-verify-repeat");
		recordTaskVerification(proj.paths, "t-100", {
			command: "pnpm exec tsc --noEmit",
			relCwd: ".",
			fingerprint: "fp-aaa",
			ok: true,
			exitCode: 0,
			durationMs: 4200,
			source: "worker",
			actor: "bai",
			at: 1000,
		});
		recordTaskVerification(proj.paths, "t-100", {
			command: "pnpm exec tsc --noEmit",
			relCwd: ".",
			fingerprint: "fp-aaa",
			ok: true,
			exitCode: 0,
			durationMs: 3900,
			source: "reviewer",
			actor: "chen",
			at: 2000,
		});
		recordTaskVerification(proj.paths, "t-100", {
			command: "pnpm exec tsc --noEmit",
			relCwd: ".",
			fingerprint: "fp-aaa",
			ok: true,
			exitCode: 0,
			durationMs: 4100,
			source: "host",
			at: 3000,
		});

		const afterRepeats = readTaskVerification(proj.paths, "t-100");
		expect(afterRepeats.entries).toHaveLength(1);
		expect(afterRepeats.entries[0]!.durationMs).toBe(4200);
		expect(afterRepeats.entries[0]!.repeatCount).toBe(2);
		expect(afterRepeats.entries[0]!.repeatDurationMs).toBe(8000);

		// Another task with the exact same fingerprint (e.g. separate review task)
		recordTaskVerification(proj.paths, "t-101", {
			command: "pnpm exec tsc --noEmit",
			relCwd: ".",
			fingerprint: "fp-aaa",
			ok: true,
			exitCode: 0,
			durationMs: 3500,
			source: "reviewer",
			actor: "yu",
			at: 4000,
		});

		const all = readAllTaskVerifications(proj.paths);
		expect(all).toHaveLength(2);

		// Fingerprint changes -> the new content gets its own entry with fresh repeat counters,
		// while the prior revision's entry (and its accumulated counts) is preserved.
		recordTaskVerification(proj.paths, "t-100", {
			command: "pnpm exec tsc --noEmit",
			relCwd: ".",
			fingerprint: "fp-bbb",
			ok: true,
			exitCode: 0,
			durationMs: 4000,
			source: "worker",
			at: 5000,
		});
		const afterChange = readTaskVerification(proj.paths, "t-100");
		expect(afterChange.entries).toHaveLength(2);
		const priorRevision = afterChange.entries.find((e) => e.fingerprint === "fp-aaa");
		expect(priorRevision?.durationMs).toBe(4200);
		expect(priorRevision?.repeatCount).toBe(2);
		expect(priorRevision?.repeatDurationMs).toBe(8000);
		const newContent = afterChange.entries.find((e) => e.fingerprint === "fp-bbb");
		expect(newContent?.repeatCount).toBeUndefined();
		expect(newContent?.repeatDurationMs).toBeUndefined();
		expect(newContent?.durationMs).toBe(4000);
	});

	it("keeps cross-task duplicate duration stable when an earlier ledger repeats later", () => {
		const proj = freshProject("sched-verify-cross-duplicate");
		const record = (taskId: string, durationMs: number, at: number) =>
			recordTaskVerification(proj.paths, taskId, {
				command: "pnpm exec tsc --noEmit",
				relCwd: ".",
				fingerprint: "fp-shared",
				ok: true,
				exitCode: 0,
				durationMs,
				source: "worker",
				at,
			});
		record("t-a", 1000, 10_000);
		record("t-b", 5000, 20_000);
		const initial = summarizeDuplicateVerifications(readAllTaskVerifications(proj.paths), []);
		expect(initial.duplicateVerifyRuns).toBe(1);
		expect(initial.duplicateVerifyDurationMs).toBe(5000);

		// A repeats on the same content after B: A keeps its first run's timestamp and duration,
		// so B stays the cross-task duplicate while A's repeat is counted as an intra-task duplicate.
		record("t-a", 2000, 30_000);
		const entryA = readTaskVerification(proj.paths, "t-a").entries[0]!;
		expect(entryA.at).toBe(30_000);
		expect(entryA.durationMs).toBe(1000);
		expect(entryA.repeatCount).toBe(1);
		expect(entryA.repeatDurationMs).toBe(2000);
		expect(entryA.firstAt).toBe(10_000);

		const after = summarizeDuplicateVerifications(readAllTaskVerifications(proj.paths), []);
		expect(after.duplicateVerifyRuns).toBe(2);
		expect(after.duplicateVerifyDurationMs).toBe(7000);
		expect(after.totalVerifyRuns).toBe(3);
		expect(after.totalVerifyDurationMs).toBe(8000);
	});

	it("reads legacy verification ledgers without firstAt and keeps repeat aggregates", () => {
		const proj = freshProject("sched-verify-legacy");
		mkdirSync(join(proj.paths.root, "verification"), { recursive: true });
		writeFileSync(
			join(proj.paths.root, "verification", "t-legacy.json"),
			JSON.stringify({
				version: 1,
				taskId: "t-legacy",
				entries: [
					{
						command: "pnpm test",
						normalizedCommand: "pnpm test",
						relCwd: ".",
						fingerprint: "fp-legacy",
						ok: true,
						exitCode: 0,
						durationMs: 1000,
						source: "worker",
						repeatCount: 1,
						repeatDurationMs: 2000,
						at: 30_000,
					},
				],
			}),
		);
		const ledger = readTaskVerification(proj.paths, "t-legacy");
		expect(ledger.entries).toHaveLength(1);
		expect(ledger.entries[0]!.firstAt).toBeUndefined();
		const stats = summarizeDuplicateVerifications([ledger], []);
		expect(stats.totalVerifyRuns).toBe(2);
		expect(stats.totalVerifyDurationMs).toBe(3000);
		expect(stats.duplicateVerifyRuns).toBe(1);
		expect(stats.duplicateVerifyDurationMs).toBe(2000);
	});

	it("keeps prior run counts and durations when the same command re-runs on changed content", () => {
		const proj = freshProject("sched-verify-rerun");
		const record = (fingerprint: string, durationMs: number, at: number) => {
			recordTaskVerification(proj.paths, "t-200", {
				command: "pnpm test",
				relCwd: ".",
				fingerprint,
				ok: true,
				exitCode: 0,
				durationMs,
				source: "worker",
				at,
			});
		};
		// 3 revisions of the same command (one of them re-run identically) must not collapse to the latest run.
		record("fp-1", 5000, 1000);
		record("fp-1", 4000, 2000);
		record("fp-2", 6000, 3000);
		record("fp-3", 7000, 4000);

		const ledger = readTaskVerification(proj.paths, "t-200");
		expect(ledger.entries).toHaveLength(3);
		const stats = summarizeVerificationStats(ledger);
		expect(stats.totalVerifyRuns).toBe(4);
		expect(stats.totalVerifyDurationMs).toBe(22_000);
		expect(stats.duplicateVerifyRuns).toBe(1);
		expect(stats.duplicateVerifyDurationMs).toBe(4000);
	});

	it("finish_task folds verification aggregates into task history before clearing the ledger", async () => {
		const fixture = freshGitProject("sched-closed-verify");
		buildTeam(fixture);
		const rt = runtimeInternals(
			new OrdonRuntime({
				cwd: fixture.dir,
				sessionId: "sess-sched-closed-verify",
				deliverToBoss: () => {},
			}),
		);
		trackRuntime(rt);
		stubPool(rt);
		const taskId = "t-closed-verify";
		seedLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				state: "pending_review",
				reportedDone: true,
				lastReportText: "delivered the fix",
				text: "fix the parser",
			},
		]);
		rt.tasks.reloadAssignedTasks();
		for (const [durationMs, at] of [
			[4200, 1000],
			[3900, 2000],
			[4100, 3000],
		] as const) {
			recordTaskVerification(fixture.paths, taskId, {
				command: "pnpm exec tsc --noEmit",
				relCwd: ".",
				fingerprint: "fp-closed",
				ok: true,
				exitCode: 0,
				durationMs,
				source: "worker",
				at,
			});
		}
		expect(readTaskVerification(fixture.paths, taskId).entries[0]!.durationMs).toBe(4200);

		const finished = await rt.finishTask("boss", taskId, { outcome: "done", summary: "accepted" });
		expect(finished.ok, finished.message).toBe(true);
		expect(readAllTaskVerifications(fixture.paths)).toEqual([]);
		const history = readTaskHistoryAll(fixture.paths).find((record) => record.taskId === taskId);
		expect(history?.totalVerifyRuns).toBe(3);
		expect(history?.totalVerifyDurationMs).toBe(12_200);
		expect(history?.duplicateVerifyRuns).toBe(2);
		expect(history?.duplicateVerifyDurationMs).toBe(8000);

		const analysis = analyzeSchedulingCost({
			traces: [],
			metrics: [],
			taskHistory: readTaskHistoryAll(fixture.paths),
			verifications: readAllTaskVerifications(fixture.paths),
		});
		expect(analysis.kpis.totalVerifyRuns).toBe(3);
		expect(analysis.kpis.totalVerifyDurationMs).toBe(12_200);
		expect(analysis.kpis.duplicateVerifyRuns).toBe(2);
		expect(analysis.kpis.duplicateVerifyDurationMs).toBe(8000);
	});

	it("includes closed-task verification aggregates from task history without double counting live ledgers", () => {
		const historyRecord = (
			taskId: string,
			stats?: Pick<
				TaskHistoryRecord,
				"totalVerifyRuns" | "totalVerifyDurationMs" | "duplicateVerifyRuns" | "duplicateVerifyDurationMs"
			>,
		): TaskHistoryRecord => ({
			version: 1,
			taskId,
			assigner: "boss",
			assignerLabel: "boss",
			target: "w1",
			targetLabel: "w1",
			department: "eng",
			text: "task",
			outcome: "done",
			createdAt: 1000,
			finishedAt: 2000,
			durationMs: 1000,
			closedBy: "boss",
			closedByLabel: "boss",
			...stats,
		});
		const verifications: WorktreeVerificationLedger[] = [
			{
				version: 1,
				taskId: "t-live",
				entries: [
					{
						command: "pnpm check",
						normalizedCommand: "pnpm check",
						relCwd: ".",
						fingerprint: "fp-live",
						ok: true,
						exitCode: 0,
						durationMs: 5000,
						source: "worker",
						repeatCount: 1,
						repeatDurationMs: 4500,
						at: 3000,
					},
				],
			},
		];
		const result = analyzeSchedulingCost({
			traces: [],
			metrics: [],
			taskHistory: [
				historyRecord("t-closed", {
					totalVerifyRuns: 3,
					totalVerifyDurationMs: 12_200,
					duplicateVerifyRuns: 2,
					duplicateVerifyDurationMs: 8000,
				}),
				historyRecord("t-live", {
					totalVerifyRuns: 99,
					totalVerifyDurationMs: 99_000,
					duplicateVerifyRuns: 99,
					duplicateVerifyDurationMs: 99_000,
				}),
				historyRecord("t-legacy"),
			],
			verifications,
		});
		expect(result.kpis.totalVerifyRuns).toBe(3 + 2);
		expect(result.kpis.totalVerifyDurationMs).toBe(12_200 + 5000 + 4500);
		expect(result.kpis.duplicateVerifyRuns).toBe(2 + 1);
		expect(result.kpis.duplicateVerifyDurationMs).toBe(8000 + 4500);
	});

	it("deduplicates repeated task-history rows by authoritative finishedAt before summing verification stats", () => {
		const row = (taskId: string, finishedAt: number, runs: number, durationMs: number, dupRuns: number): TaskHistoryRecord => ({
			version: 1,
			taskId,
			assigner: "boss",
			assignerLabel: "boss",
			target: "w1",
			targetLabel: "w1",
			department: "eng",
			text: "task",
			outcome: "done",
			createdAt: 1000,
			finishedAt,
			durationMs: finishedAt - 1000,
			closedBy: "boss",
			closedByLabel: "boss",
			totalVerifyRuns: runs,
			totalVerifyDurationMs: durationMs,
			duplicateVerifyRuns: dupRuns,
			duplicateVerifyDurationMs: durationMs,
		});
		const newestFirst = [row("t-dup", 5000, 3, 900, 1), row("t-dup", 3000, 3, 500, 2)];
		for (const history of [newestFirst, [...newestFirst].reverse()]) {
			const result = summarizeDuplicateVerifications(undefined, history);
			expect(result.totalVerifyRuns).toBe(3);
			expect(result.totalVerifyDurationMs).toBe(900);
			expect(result.duplicateVerifyRuns).toBe(1);
		}
	});
});

describe("analyzeSchedulingCost: 8 Boss categories and all 7 KPIs", () => {
	it("classifies all 8 Boss categories mutually exclusively and computes all 7 efficiency KPIs accurately", () => {
		const traces: TokenTraceRecord[] = [
			// 1. planning: Boss creates root task + plan
			makeTurn({
				turnIndex: 0,
				trigger: { kind: "user", from: "user", inboundChars: 200 },
				action: { toolCalls: [{ name: "plan", argsChars: 120 }, { name: "create_task", argsChars: 200, subAction: "boss" }] },
				usage: {
					input: 2000,
					cacheRead: 6000,
					cacheWrite: 0,
					output: 300,
					total: 8300,
					cost: 0.04,
					costBreakdown: { input: 0.02, cacheRead: 0.01, cacheWrite: 0, output: 0.01 },
				},
			}),
			// 2. dispatch: Boss dispatches staff task
			makeTurn({
				turnIndex: 1,
				trigger: { kind: "tool_result", from: "create_task" },
				action: { toolCalls: [{ name: "create_task", argsChars: 400, subAction: "staff", target: "bai" }] },
				usage: {
					input: 1000,
					cacheRead: 9000,
					cacheWrite: 500,
					output: 250,
					total: 10_750,
					cost: 0.05,
					costBreakdown: { input: 0.015, cacheRead: 0.015, cacheWrite: 0.01, output: 0.01 },
				},
			}),
			// 3. wait_wake: Boss waits after dispatch
			makeTurn({
				turnIndex: 2,
				trigger: { kind: "tool_result", from: "create_task" },
				action: { toolCalls: [{ name: "wait", argsChars: 2 }] },
				usage: {
					input: 400,
					cacheRead: 10_600,
					cacheWrite: 0,
					output: 40,
					total: 11_040,
					cost: 0.02,
					costBreakdown: { input: 0.006, cacheRead: 0.012, cacheWrite: 0, output: 0.002 },
				},
			}),
			// 4. status_injection + no-op wake: tail_alert wakes Boss and Boss just re-waits
			makeTurn({
				turnIndex: 3,
				trigger: {
					kind: "receipt",
					from: "tail_alert",
					inboundChars: 800,
					statusInjectChars: 800,
					repeatedStatusChars: 800,
				},
				action: { textChars: 10, toolCalls: [{ name: "wait", argsChars: 2 }] },
				usage: {
					input: 800,
					cacheRead: 11_000,
					cacheWrite: 0,
					output: 30,
					total: 11_830,
					cost: 0.03,
					costBreakdown: { input: 0.012, cacheRead: 0.016, cacheWrite: 0, output: 0.002 },
				},
			}),
			// 5. read_reports: member delivery report arrives, Boss reads deliverable
			makeTurn({
				turnIndex: 4,
				trigger: {
					kind: "report",
					from: "bai",
					inboundChars: 2000,
					statusInjectChars: 600,
					repeatedStatusChars: 400,
				},
				action: { toolCalls: [{ name: "read", argsChars: 80 }] },
				usage: {
					input: 1500,
					cacheRead: 11_800,
					cacheWrite: 0,
					output: 120,
					total: 13_420,
					cost: 0.04,
					costBreakdown: { input: 0.02, cacheRead: 0.015, cacheWrite: 0, output: 0.005 },
				},
			}),
			// 6. diff_review: Boss runs worktree show
			makeTurn({
				turnIndex: 5,
				trigger: { kind: "tool_result", from: "read" },
				action: { toolCalls: [{ name: "worktree", argsChars: 50, subAction: "show" }] },
				usage: {
					input: 1200,
					cacheRead: 13_400,
					cacheWrite: 0,
					output: 90,
					total: 14_690,
					cost: 0.06,
					costBreakdown: { input: 0.025, cacheRead: 0.025, cacheWrite: 0, output: 0.01 },
				},
			}),
			// 7. accept_merge: Boss accepts & merges
			makeTurn({
				turnIndex: 6,
				trigger: { kind: "tool_result", from: "worktree" },
				action: { toolCalls: [{ name: "finish_task", argsChars: 70, subAction: "merge", taskId: "t-1" }] },
				usage: {
					input: 1000,
					cacheRead: 14_600,
					cacheWrite: 0,
					output: 110,
					total: 15_710,
					cost: 0.05,
					costBreakdown: { input: 0.018, cacheRead: 0.022, cacheWrite: 0, output: 0.01 },
				},
			}),
			// 8. user_comm: Boss summarizes to user
			makeTurn({
				turnIndex: 7,
				trigger: { kind: "user", from: "user", inboundChars: 60 },
				action: { stopReason: "stop", textChars: 450, toolCalls: [] },
				usage: {
					input: 500,
					cacheRead: 15_600,
					cacheWrite: 0,
					output: 300,
					total: 16_400,
					cost: 0.03,
					costBreakdown: { input: 0.008, cacheRead: 0.012, cacheWrite: 0, output: 0.01 },
				},
			}),
			// Worker turn (dev spend)
			makeTurn({
				agent: { name: "bai", codename: "白", role: "worker", department: "eng" },
				trigger: { kind: "task_assign", from: "boss" },
				action: { toolCalls: [{ name: "edit", argsChars: 300 }] },
				usage: {
					input: 3000,
					cacheRead: 10_000,
					cacheWrite: 1000,
					output: 1000,
					total: 15_000,
					cost: 0.4,
					costBreakdown: { input: 0.1, cacheRead: 0.05, cacheWrite: 0.05, output: 0.2 },
				},
			}),
			// Reviewer turn (review spend)
			makeTurn({
				agent: { name: "chen", codename: "陈", role: "reviewer", department: "qa" },
				trigger: { kind: "task_assign", from: "boss" },
				action: { toolCalls: [{ name: "deliver", argsChars: 200 }] },
				usage: {
					input: 2000,
					cacheRead: 8000,
					cacheWrite: 0,
					output: 600,
					total: 10_600,
					cost: 0.14,
					costBreakdown: { input: 0.06, cacheRead: 0.02, cacheWrite: 0, output: 0.06 },
				},
			}),
		];

		const metrics: TaskMetricRecord[] = [
			{
				version: 1,
				taskId: "t-1",
				member: "bai",
				codename: "白",
				role: "worker",
				department: "eng",
				status: "done",
				worktree: true,
				retries: 0,
				startedAt: 1000,
				finishedAt: 5000,
				durationMs: 4000,
				usage: { input: 3000, output: 1000, cacheRead: 10_000, cacheWrite: 1000, total: 15_000 },
				cost: 0.4,
			},
			{
				version: 1,
				taskId: "t-2",
				member: "chen",
				codename: "陈",
				role: "reviewer",
				department: "qa",
				status: "done",
				worktree: false,
				retries: 0,
				startedAt: 5000,
				finishedAt: 8000,
				durationMs: 3000,
				usage: { input: 2000, output: 600, cacheRead: 8000, cacheWrite: 0, total: 10_600 },
				cost: 0.14,
			},
		];

		const verifications: WorktreeVerificationLedger[] = [
			{
				version: 1,
				taskId: "t-1",
				entries: [
					{
						command: "pnpm exec tsc --noEmit",
						normalizedCommand: "pnpm exec tsc --noEmit",
						relCwd: ".",
						fingerprint: "fp-same",
						ok: true,
						exitCode: 0,
						durationMs: 5000,
						source: "worker",
						repeatCount: 1,
						repeatDurationMs: 4500,
						at: 2000,
					},
				],
			},
			{
				version: 1,
				taskId: "t-2",
				entries: [
					{
						command: "pnpm exec tsc --noEmit",
						normalizedCommand: "pnpm exec tsc --noEmit",
						relCwd: ".",
						fingerprint: "fp-same",
						ok: true,
						exitCode: 0,
						durationMs: 4800,
						source: "reviewer",
						at: 6000,
					},
				],
			},
		];

		const result = analyzeSchedulingCost({ traces, metrics, verifications });
		expect(result.hasBossTurns).toBe(true);
		expect(result.categories.map((c) => c.key)).toEqual([...BOSS_SCHEDULING_CATEGORY_ORDER]);
		for (const cat of result.categories) {
			expect(cat.turns, `category ${cat.key} should have 1 turn`).toBe(1);
		}

		// Mutually exclusive: sums match Boss totals exactly
		const sumTokens = result.categories.reduce((acc, c) => acc + c.tokens, 0);
		const sumCost = result.categories.reduce((acc, c) => acc + c.cost, 0);
		expect(sumTokens).toBe(result.kpis.bossTotalTokens);
		expect(sumCost).toBeCloseTo(result.kpis.bossTotalCost, 8);
		expect(result.kpis.bossTurns).toBe(8);
		expect(result.kpis.bossTotalCost).toBeCloseTo(0.32, 6);

		// KPI 1: Avg input per wake
		const expectedPromptSum =
			8000 + 10_500 + 11_000 + 11_800 + 13_300 + 14_600 + 15_600 + 16_100;
		expect(result.kpis.avgInputPerWake).toBeCloseTo(expectedPromptSum / 8, 4);
		expect(result.kpis.avgUncachedInputPerWake).toBeCloseTo((8400 + 500) / 8, 4);

		// KPI 2: Scheduling cost per completed task (2 completed staff tasks)
		expect(result.kpis.completedTasks).toBe(2);
		expect(result.kpis.costPerCompletedTask).toBeCloseTo(0.16, 6);
		expect(result.kpis.tokensPerCompletedTask).toBeCloseTo(result.kpis.bossTotalTokens / 2, 4);

		// KPI 3: Repeated status message token share (exact mode)
		expect(result.kpis.statusMeasurementMode).toBe("exact");
		expect(result.kpis.statusInjectTokens).toBe(Math.round((800 + 600) / 4));
		expect(result.kpis.repeatedStatusTokens).toBe(Math.round((800 + 400) / 4));
		expect(result.kpis.repeatedStatusTokenShare).toBeCloseTo(300 / 8900, 6);

		// KPI 4: No-op wakes (only turn 3: tail_alert -> wait)
		expect(result.kpis.noopWakes).toBe(1);
		expect(result.kpis.noopWakeRate).toBeCloseTo(1 / 8, 6);
		expect(result.kpis.noopWakeCost).toBeCloseTo(0.03, 6);

		// KPI 5: Review cost vs total & dev cost (reviewer 0.14 + boss diff_review 0.06 = 0.20; dev = 0.40; total = 0.86)
		expect(result.kpis.reviewCost).toBeCloseTo(0.2, 6);
		expect(result.kpis.devCost).toBeCloseTo(0.4, 6);
		expect(result.kpis.reviewCostShare).toBeCloseTo(0.2 / 0.86, 6);
		expect(result.kpis.reviewToDevRatio).toBeCloseTo(0.2 / 0.4, 6);

		// KPI 6: Cache hit rate & actual uncached input cost (exact costBreakdown)
		expect(result.kpis.uncachedCostExact).toBe(true);
		expect(result.kpis.bossCacheHitRate).toBeCloseTo(92_000 / (92_000 + 8900), 6);
		expect(result.kpis.bossUncachedInputCost).toBeCloseTo(
			0.02 + 0.015 + 0.01 + 0.006 + 0.012 + 0.02 + 0.025 + 0.018 + 0.008,
			6,
		);
		expect(result.kpis.overallUncachedInputCost).toBeCloseTo(
			result.kpis.bossUncachedInputCost + 0.15 + 0.06,
			6,
		);

		// KPI 7: Duplicate verifications (1 in-task repeat 4500ms + 1 cross-task same fingerprint 4800ms = 2 runs, 9300ms)
		expect(result.kpis.duplicateVerifyRuns).toBe(2);
		expect(result.kpis.duplicateVerifyDurationMs).toBe(9300);
		expect(result.kpis.totalVerifyRuns).toBe(3);
		expect(result.kpis.totalVerifyDurationMs).toBe(5000 + 4500 + 4800);
	});

	it("classifies current get_wf/update_wf names and keeps legacy get_task/update_task compatibility", () => {
		const getWf = makeTurn({
			trigger: { kind: "user", from: "user", inboundChars: 40 },
			action: { toolCalls: [{ name: "get_wf", argsChars: 40 }] },
		});
		const getTask = makeTurn({
			trigger: { kind: "user", from: "user", inboundChars: 40 },
			action: { toolCalls: [{ name: "get_task", argsChars: 40 }] },
		});
		const getWfTrigger = makeTurn({
			trigger: { kind: "tool_result", from: "get_wf" },
			action: { toolCalls: [] },
		});
		expect(classifyBossTurnCategory(getWf)).toBe("read_reports");
		expect(classifyBossTurnCategory(getWfTrigger)).toBe("read_reports");
		expect(classifyBossTurnCategory(getTask)).toBe("read_reports");

		const reanchoredGetWf = makeTurn({
			trigger: { kind: "receipt", from: "system" },
			cache: { ordonReanchored: true },
			action: { toolCalls: [{ name: "get_wf", argsChars: 40 }] },
		});
		const reanchoredGetTask = makeTurn({
			trigger: { kind: "receipt", from: "system" },
			cache: { ordonReanchored: true },
			action: { toolCalls: [{ name: "get_task", argsChars: 40 }] },
		});
		expect(classifyBossTurnCategory(reanchoredGetWf)).toBe("status_injection");
		expect(classifyBossTurnCategory(reanchoredGetTask)).toBe("status_injection");

		const updateWf = makeTurn({
			trigger: { kind: "tool_result", from: "update_wf" },
			action: { toolCalls: [{ name: "update_wf", argsChars: 80 }] },
		});
		const updateTask = makeTurn({
			trigger: { kind: "tool_result", from: "update_task" },
			action: { toolCalls: [{ name: "update_task", argsChars: 80 }] },
		});
		expect(classifyBossTurnCategory(updateWf)).toBe("planning");
		expect(classifyBossTurnCategory(updateTask)).toBe("planning");

		// Existing create_wf/finish_wf branches remain mutually exclusive after adding update_wf.
		expect(
			classifyBossTurnCategory(
				makeTurn({
					trigger: { kind: "user", from: "user" },
					action: { toolCalls: [{ name: "create_wf", argsChars: 80, subAction: "boss" }] },
				}),
			),
		).toBe("planning");
		expect(
			classifyBossTurnCategory(
				makeTurn({
					trigger: { kind: "user", from: "user" },
					action: { toolCalls: [{ name: "create_wf", argsChars: 80, subAction: "rework" }] },
				}),
			),
		).toBe("diff_review");
		expect(
			classifyBossTurnCategory(
				makeTurn({
					trigger: { kind: "user", from: "user" },
					action: { toolCalls: [{ name: "create_wf", argsChars: 80, subAction: "staff" }] },
				}),
			),
		).toBe("dispatch");
		expect(
			classifyBossTurnCategory(
				makeTurn({
					trigger: { kind: "tool_result", from: "finish_wf" },
					action: { toolCalls: [{ name: "finish_wf", argsChars: 80 }] },
				}),
			),
		).toBe("accept_merge");
	});

	it("counts closed tasks from durable history outcome even when metrics status is shadowed", () => {
		const historyRecord = (
			taskId: string,
			outcome: TaskHistoryRecord["outcome"],
			target = "bai",
			finishedAt = 2000,
		): TaskHistoryRecord => ({
			version: 1,
			taskId,
			assigner: "boss",
			assignerLabel: "boss",
			target,
			targetLabel: target,
			department: "eng",
			text: "task",
			outcome,
			createdAt: 1000,
			finishedAt,
			durationMs: finishedAt - 1000,
			closedBy: "boss",
			closedByLabel: "boss",
		});
		const metricRow = (
			taskId: string,
			status: TaskMetricRecord["status"],
			member = "bai",
		): TaskMetricRecord => ({
			version: 1,
			taskId,
			member,
			codename: member,
			role: member === "boss" ? "boss" : "worker",
			department: "eng",
			status,
			startedAt: 1000,
			finishedAt: 5000,
			durationMs: 4000,
			usage: { input: 1000, output: 400, cacheRead: 5000, cacheWrite: 0, total: 6400 },
			cost: 0.2,
			worktree: true,
			retries: 0,
		});

		// Staff task: newest metrics summary row is not `done` (late/partial append) while the
		// durable close record says `done` — must not be shadowed into an undercount.
		const shadowed = analyzeSchedulingCost({
			traces: [],
			metrics: [metricRow("t-shadowed", "unknown")],
			taskHistory: [historyRecord("t-shadowed", "done")],
		});
		expect(shadowed.kpis.completedTasks).toBe(1);

		// Boss fallback path: no staff history, boss close shadowed by a non-`done` metrics row.
		const bossShadowed = analyzeSchedulingCost({
			traces: [],
			metrics: [metricRow("t-boss-shadowed", "failed", "boss")],
			taskHistory: [historyRecord("t-boss-shadowed", "done", "boss")],
		});
		expect(bossShadowed.kpis.completedTasks).toBe(1);

		// History is authoritative for closed tasks in both directions: a `cancelled` close
		// must not count as completed even when a metrics row says `done`.
		const cancelled = analyzeSchedulingCost({
			traces: [],
			metrics: [metricRow("t-cancelled", "done")],
			taskHistory: [historyRecord("t-cancelled", "cancelled")],
		});
		expect(cancelled.kpis.completedTasks).toBe(0);

		// Durable history views are newest-first: duplicate rows for one task must resolve by
		// latest finishedAt, not by raw array order (an older `done` row must not override a newer close).
		const duplicate = analyzeSchedulingCost({
			traces: [],
			metrics: [metricRow("t-duplicate", "done")],
			taskHistory: [
				historyRecord("t-duplicate", "cancelled", "bai", 46_000),
				historyRecord("t-duplicate", "done", "bai", 40_000),
			],
		});
		expect(duplicate.kpis.completedTasks).toBe(0);
	});

	it("resolves duplicate task-history rows for task timing by latest finishedAt regardless of order, while live tasks override", () => {
		const rec = (
			outcome: TaskHistoryRecord["outcome"],
			startedAt: number,
			deliveredAt: number,
			finishedAt: number,
		): TaskHistoryRecord => ({
			version: 1,
			taskId: "t-dup",
			assigner: "boss",
			assignerLabel: "boss",
			target: "bai",
			targetLabel: "bai",
			department: "eng",
			text: "task",
			outcome,
			createdAt: 1000,
			startedAt,
			deliveredAt,
			finishedAt,
			durationMs: finishedAt - 1000,
			closedBy: "boss",
			closedByLabel: "boss",
		});
		// Older row: queued 1s, waited 2s on superior. Newer row: queued 5s, waited 3s on superior and closed cancelled.
		const older = rec("done", 2000, 3000, 5000);
		const newer = rec("cancelled", 6000, 7000, 10_000);
		for (const taskHistory of [[newer, older], [older, newer]]) {
			const analysis = analyzeSchedulingCost({
				traces: [],
				metrics: [],
				taskHistory,
			});
			const orch = analysis.orchestration!;
			expect(orch.queuedTasks).toBe(1);
			expect(orch.totalQueueMs).toBe(5000);
			expect(orch.maxQueueMs).toBe(5000);
			expect(orch.stalledForSuperiorNodes).toBe(1);
			expect(orch.totalSuperiorWaitMs).toBe(3000);
			expect(analysis.kpis.completedTasks).toBe(0);
		}

		const liveOverrides = analyzeSchedulingCost({
			traces: [],
			metrics: [],
			taskHistory: [newer],
			tasks: [
				{
					taskId: "t-dup",
					assigner: "boss",
					assignerLabel: "boss",
					target: "bai",
					targetLabel: "bai",
					department: "eng",
					state: "active",
					text: "task",
					createdAt: 1000,
					startedAt: 3000,
				},
			],
		});
		const liveOrch = liveOverrides.orchestration!;
		expect(liveOrch.totalQueueMs).toBe(2000);
		expect(liveOrch.stalledForSuperiorNodes).toBe(0);
	});

	it("keeps the first row on finishedAt ties in latestTaskHistoryByTaskId", () => {
		const row = (outcome: TaskHistoryRecord["outcome"]): TaskHistoryRecord => ({
			version: 1,
			taskId: "t-tie",
			assigner: "boss",
			assignerLabel: "boss",
			target: "bai",
			targetLabel: "bai",
			department: "eng",
			text: "task",
			outcome,
			createdAt: 1000,
			finishedAt: 5000,
			durationMs: 4000,
			closedBy: "boss",
			closedByLabel: "boss",
		});
		// Durable history views are newest-first, so the first row is the most recent append.
		expect(latestTaskHistoryByTaskId([row("cancelled"), row("done")]).get("t-tie")?.outcome).toBe("cancelled");
		expect(latestTaskHistoryByTaskId([row("done"), row("cancelled")]).get("t-tie")?.outcome).toBe("done");
	});

	it("handles legacy traces without statusInjectChars/costBreakdown and detects no-op wakes cleanly", () => {
		const legacyTailWake = makeTurn({
			trigger: { kind: "receipt", from: "tail_alert" },
			action: { textChars: 0, toolCalls: [] },
			usage: { input: 500, cacheRead: 4500, cacheWrite: 0, output: 10, total: 5010, cost: 0.02 },
		});
		const emptyUserPseudoWake = makeTurn({
			trigger: { kind: "user", from: "user" },
			action: { textChars: 0, toolCalls: [{ name: "wait", argsChars: 2 }] },
			usage: { input: 200, cacheRead: 4800, cacheWrite: 0, output: 15, total: 5015, cost: 0.01 },
		});
		const errorWake = makeTurn({
			trigger: { kind: "report", from: "bai" },
			action: { stopReason: "error", textChars: 0, toolCalls: [] },
			usage: { input: 300, cacheRead: 4700, cacheWrite: 0, output: 0, total: 5000, cost: 0.01 },
		});

		expect(classifyBossTurnCategory(legacyTailWake)).toBe("status_injection");
		expect(isNoopBossWake(legacyTailWake)).toBe(true);
		expect(isNoopBossWake(emptyUserPseudoWake)).toBe(true);
		expect(isNoopBossWake(errorWake)).toBe(true);

		const result = analyzeSchedulingCost({
			traces: [legacyTailWake, emptyUserPseudoWake, errorWake],
			metrics: [],
		});
		expect(result.kpis.statusMeasurementMode).toBe("estimated");
		expect(result.kpis.repeatedStatusTokens).toBe(5010);
		expect(result.kpis.noopWakes).toBe(3);
		expect(result.kpis.uncachedCostExact).toBe(false);
		expect(result.kpis.bossUncachedInputCost).toBeGreaterThan(0);
		expect(result.kpis.costPerCompletedTask).toBeUndefined();
	});
});

describe("cost view & plain-text scheduling integration", () => {
	it("maps boss/sched/schedule aliases to diag tab and renders scheduling breakdown in plain text and TUI", () => {
		expect(parseCostArgs("boss").tab).toBe("diag");
		expect(parseCostArgs("sched --plain")).toEqual({ mode: "plain", detail: false, tab: "diag" });
		expect(parseCostArgs("schedule").tab).toBe("diag");

		const snap = buildCostSnapshot({
			members: [],
			metrics: [
				{
					version: 1,
					taskId: "t-1",
					member: "bai",
					codename: "白",
					role: "worker",
					department: "eng",
					status: "done",
					worktree: true,
					retries: 0,
					startedAt: 1000,
					finishedAt: 5000,
					durationMs: 4000,
					usage: { input: 1000, output: 400, cacheRead: 5000, cacheWrite: 0, total: 6400 },
					cost: 0.2,
				},
			],
			traces: [
				makeTurn({
					trigger: { kind: "report", from: "bai", inboundChars: 1200, statusInjectChars: 400, repeatedStatusChars: 200 },
					action: { toolCalls: [{ name: "finish_task", argsChars: 40, subAction: "merge", taskId: "t-1" }] },
					usage: {
						input: 1000,
						cacheRead: 8000,
						cacheWrite: 0,
						output: 150,
						total: 9150,
						cost: 0.05,
						costBreakdown: { input: 0.02, cacheRead: 0.02, cacheWrite: 0, output: 0.01 },
					},
				}),
			],
			verifications: [
				{
					version: 1,
					taskId: "t-1",
					entries: [
						{
							command: "pnpm check",
							normalizedCommand: "pnpm check",
							relCwd: ".",
							fingerprint: "fp-1",
							ok: true,
							exitCode: 0,
							durationMs: 12_000,
							source: "worker",
							repeatCount: 1,
							repeatDurationMs: 11_000,
							at: 2000,
						},
					],
				},
			],
		});

		const enPlain = renderBossSchedulingPlain(snap.scheduling, "en").join("\n");
		expect(enPlain).toContain("Boss scheduling cost breakdown:");
		expect(enPlain).toContain("Accept & merge");
		expect(enPlain).toContain("Avg input / wake:");
		expect(enPlain).toContain("Scheduling / completed task (1):");
		expect(enPlain).toContain("Repeated status share:");
		expect(enPlain).toContain("Cache hit:");
		expect(enPlain).toContain("Duplicate verifications: 1/2 runs");

		const zhPlain = renderBossSchedulingPlain(snap.scheduling, "zh").join("\n");
		expect(zhPlain).toContain("Boss 调度成本分析：");
		expect(zhPlain).toContain("验收与合并");
		expect(zhPlain).toContain("每次唤醒平均输入：");
		expect(zhPlain).toContain("单任务调度成本");
		expect(zhPlain).toContain("重复状态消息占比：");
		expect(zhPlain).toContain("重复验证耗时：");

		// TUI Diagnostics tab renders the new section cleanly without changing tab count
		const state: CostViewState = { tab: "diag", sortKey: "total", cursor: 0, scroll: 0, detailScroll: 0, showHelp: false };
		const palette = createPalette(fakeTheme, false);
		const zhFrame = stripTerminalSequences(renderCostView(snap, state, 120, 32, palette, snap.agents, "zh").join("\n"));
		expect(zhFrame).toContain("Boss 调度成本与效率指标");
		expect(zhFrame).toContain("验收与合并");
		expect(zhFrame).toContain("重复验证耗时");

		const enFrame = stripTerminalSequences(renderCostView(snap, state, 120, 32, palette, snap.agents, "en").join("\n"));
		expect(enFrame).toContain("Boss scheduling cost & efficiency");
		expect(enFrame).toContain("Accept & merge");
		expect(enFrame).toContain("Duplicate verifications");
	});

	it("computes and renders all 8 objective orchestration flow & friction metrics in diag tab and --plain without org-form scores", () => {
		const t0 = 1_700_000_000_000;
		const now = t0 + 120_000; // 120s window

		const traces: TokenTraceRecord[] = [
			// Boss user turn -> dispatches wf-1
			makeTurn({
				ts: t0 + 1_000,
				turnIndex: 0,
				trigger: { kind: "user", from: "user" },
				action: { toolCalls: [{ name: "create_wf", argsChars: 200 }] },
			}),
			// Boss event wake (re-anchored status-injection wake) -> active query get_wf (first)
			makeTurn({
				ts: t0 + 20_000,
				turnIndex: 1,
				trigger: { kind: "wait_timeout", from: "wait", repeatedStatusChars: 400, statusInjectChars: 800 },
				cache: { ordonReanchored: true },
				action: { toolCalls: [{ name: "get_wf", argsChars: 20, subAction: "ready" }] },
			}),
			// Boss tool_result turn -> repeats identical get_wf(ready) with NO state change in between!
			makeTurn({
				ts: t0 + 25_000,
				turnIndex: 2,
				trigger: { kind: "tool_result", from: "get_wf" },
				action: {
					toolCalls: [
						{ name: "get_wf", argsChars: 20, subAction: "ready" },
						{ name: "worktree", argsChars: 40, subAction: "show", taskId: "wf-live1" },
					],
				},
			}),
			// Worker step trace for wf-live1 (step task t-s1)
			{
				...makeTurn({
					ts: t0 + 60_000,
					turnIndex: 0,
					agent: { name: "w1", codename: "Yan", role: "worker", department: "" },
					trigger: { kind: "task_assign", from: "boss" },
					usage: { input: 3_000, cacheRead: 12_000, output: 1_000, total: 16_000, cost: 0.12 },
				}),
				durationMs: 30_000,
				taskId: "t-s1",
			},
			// Worker step trace for archived wf-arch1 (step task t-s2)
			{
				...makeTurn({
					ts: t0 + 40_000,
					turnIndex: 0,
					agent: { name: "w2", codename: "Kai", role: "worker", department: "" },
					trigger: { kind: "task_assign", from: "boss" },
					usage: { input: 2_000, cacheRead: 6_000, output: 500, total: 8_500, cost: 0.06 },
				}),
				durationMs: 20_000,
				taskId: "t-s2",
			},
		];

		const taskHistory: TaskHistoryRecord[] = [
			{
				version: 1,
				taskId: "t-s2",
				assigner: "boss",
				assignerLabel: "boss",
				target: "w2",
				targetLabel: "Kai",
				department: "",
				text: "Archived step",
				outcome: "done",
				createdAt: t0 + 5_000,
				startedAt: t0 + 20_000, // queued 15s while w1 was idle!
				deliveredAt: t0 + 40_000,
				finishedAt: t0 + 55_000, // waited 15s for superior settlement
				durationMs: 20_000,
				closedBy: "boss",
				closedByLabel: "boss",
			},
		];

		const workflows: GraphWorkflowRecord[] = [
			{
				version: 3,
				id: "wf-live1",
				name: "Auth check sk-ant-secret123456789012345678",
				owner: "boss",
				ownerDepartment: "",
				round: 2,
				reworkCount: 1,
				status: "awaiting_settlement",
				nodeOrder: ["work", "gate"],
				entryNodes: ["work"],
				outputNodes: ["gate"],
				contributors: ["w1"],
				nodes: {
					work: {
						id: "work",
						kind: "agent",
						state: "done",
						pipe: "summary",
						target: "w1",
						assignedMember: "w1",
						taskId: "t-s1",
						activations: 2,
						updatedAt: t0 + 90_000,
					},
					gate: {
						id: "gate",
						kind: "run",
						state: "passed",
						pipe: "summary",
						run: ["echo ok"],
						activations: 2,
						updatedAt: t0 + 95_000,
					},
				},
				edges: [
					{ id: "e1", from: "work", to: "gate", when: "always", pipe: "summary", back: false },
					{ id: "e2", from: "gate", to: "work", when: "fail", max: 2, pipe: "summary", back: true },
				],
				edgeStates: {
					e1: { token: "fired", runs: 2 },
					e2: { token: "fired", runs: 1 },
				},
				edgeSeq: 2,
				activitySeq: 0,
				createdAt: t0 + 10_000,
				roundStartedAt: t0 + 50_000,
				updatedAt: t0 + 95_000, // awaiting settlement for 25s until `now`
			},
		];

		const workflowHistory: GraphWorkflowHistoryRecord[] = [
			{
				version: 3,
				id: "wf-arch1",
				name: "Docs pass",
				owner: "boss",
				ownerDepartment: "",
				round: 1,
				reworkCount: 0,
				contributors: ["w2"],
				status: "completed",
				nodeCount: 2,
				edgeCount: 1,
				createdAt: t0 + 5_000,
				enteredSettlementAt: t0 + 40_000, // waited 15s for superior settlement
				finishedAt: t0 + 55_000,
				nodeSummary: [
					{ id: "a", kind: "agent", state: "done", taskId: "t-s2", activations: 1 },
					{ id: "b", kind: "run", state: "passed", activations: 1 },
				],
				topology: {
					entryNodes: ["a"],
					outputNodes: ["b"],
					nodes: { a: { target: "w2" }, b: { run: ["echo ok"] } },
					edges: [{ from: "a", to: "b", when: "always", back: false, runs: 1 }],
				},
			},
		];

		const snap = buildCostSnapshot({
			members: [],
			metrics: [],
			traces,
			taskHistory,
			workflows,
			workflowHistory,
			roster: [
				{ name: "w1", codename: "Yan", role: "worker", department: "", hiredAt: t0 },
				{ name: "w2", codename: "Kai", role: "worker", department: "", hiredAt: t0 },
			],
			now,
		});

		const orch = snap.scheduling.orchestration!;
		// 1) Boss wakes
		expect(orch.bossWakes).toBe(3);
		expect(orch.bossEventWakes).toBe(2);
		// 2) Boss active queries
		expect(orch.bossActiveQueries).toBe(3);
		expect(orch.bossQueryTurns).toBe(2);
		// 3) Repeated queries & repeated status wakes
		expect(orch.repeatedQueries).toBe(1);
		expect(orch.repeatedStatusWakes).toBe(1);
		// 4) Auto node transitions & manual reworks
		expect(orch.autoTransitions).toBe(4); // 2 + 1 on wf-live1 + 1 on wf-arch1
		expect(orch.manualReworks).toBe(1);
		// 5) Task queueing time
		expect(orch.queuedTasks).toBe(1);
		expect(orch.totalQueueMs).toBe(15_000);
		expect(orch.maxQueueMs).toBe(15_000);
		// 6) Idle staff while assignable task was queued (w1 was idle during [t0+5s, t0+20s])
		expect(orch.idleWithAssignableMs).toBeGreaterThan(0);
		// 7) Stalled waiting on superior (15s on t-s2 + 25s live awaiting_settlement on wf-live1)
		expect(orch.stalledForSuperiorNodes).toBe(2);
		expect(orch.totalSuperiorWaitMs).toBe(40_000);
		// 8) Per-workflow tokens & runtime + M13 redaction of workflow label
		expect(orch.workflows).toHaveLength(2);
		expect(orch.workflows[0]).toMatchObject({
			wfId: "wf-live1",
			tokens: 16_000,
			autoTransitions: 3,
			wallMs: 110_000,
			workMs: 30_000,
		});
		expect(orch.workflows[0]!.label).not.toContain("sk-ant-secret123456789012345678");
		expect(orch.workflows[1]).toMatchObject({
			wfId: "wf-arch1",
			tokens: 8_500,
			autoTransitions: 1,
			wallMs: 50_000,
			workMs: 20_000,
		});

		// Verify plain-text & TUI Diagnostics tab render the objective block in en & zh with zero secret leak
		const enPlain = renderBossSchedulingPlain(snap.scheduling, "en").join("\n");
		expect(enPlain).toContain("Orchestration flow & friction (objective):");
		expect(enPlain).toContain("Boss wakes: 3 (2 event) · active queries: 3 (2 turns) · repeated: 1 queries, 1 status wakes");
		expect(enPlain).toContain("Auto node transitions: 4 (0-wakeup) · manual reworks: 1");
		expect(enPlain).toContain("Task queueing (1):");
		expect(enPlain).toContain("Waiting on superior actions: 2 nodes");
		expect(enPlain).toContain("Per-workflow tokens & runtime (2):");
		expect(enPlain).not.toContain("sk-ant-secret123456789012345678");

		const zhPlain = renderBossSchedulingPlain(snap.scheduling, "zh").join("\n");
		expect(zhPlain).toContain("编排流转与摩擦指标（客观观测）：");
		expect(zhPlain).toContain("自动节点转换：4 次（0 唤醒）");
		expect(zhPlain).toContain("等待上级操作停滞：2 个节点");

		const state: CostViewState = { tab: "diag", sortKey: "total", cursor: 0, scroll: 0, detailScroll: 0, showHelp: false };
		const palette = createPalette(fakeTheme, false);
		const diagEn = stripTerminalSequences(renderCostView(snap, state, 140, 48, palette, snap.agents, "en").join("\n"));
		expect(diagEn).toContain("Orchestration flow & friction (objective)");
		expect(diagEn).toContain("Auto transitions: 4 (0-wakeup)");
		expect(diagEn).not.toContain("sk-ant-secret123456789012345678");
	});

	it("excludes auto-closing tasks from superior-wait stalls, tracks workflow enteredSettlementAt, and differentiates query argsChars", () => {
		const t0 = 1_700_000_000_000;
		const now = t0 + 25 * 60_000; // 25 minutes after t0

		const traces: TokenTraceRecord[] = [
			makeTurn({
				ts: t0 + 1_000,
				turnIndex: 0,
				trigger: { kind: "wait_timeout", from: "wait" },
				action: {
					toolCalls: [
						{ name: "get_wf", argsChars: 20, subAction: "ready" }, // text view
						{ name: "get_wf", argsChars: 42, subAction: "ready" }, // json/different payload -> NOT a duplicate
						{ name: "get_wf", argsChars: 42, subAction: "ready" }, // identical -> duplicate!
					],
				},
			}),
			// Explorer trace so targetRole lookup via trace also works even if targetRole omitted on history
			makeTurn({
				ts: t0 + 10_000,
				turnIndex: 0,
				agent: { name: "exp1", codename: "Exp", role: "explorer", department: "" },
				trigger: { kind: "task_assign", from: "boss" },
			}),
		];

		const taskHistory: TaskHistoryRecord[] = [
			// Workflow step whose turn wrapped up 3s after deliver — must NOT count as superior wait or mask workflow wait!
			{
				version: 1,
				taskId: "t-wf-step",
				assigner: "boss",
				assignerLabel: "boss",
				target: "w1",
				targetLabel: "W1",
				department: "",
				text: "step",
				outcome: "done",
				createdAt: t0,
				startedAt: t0,
				deliveredAt: t0 + 60_000,
				finishedAt: t0 + 63_000,
				durationMs: 63_000,
				closedBy: "boss",
				closedByLabel: "boss",
			},
			// Review task with wrap-up delay — auto-closing, excluded
			{
				version: 1,
				taskId: "t-rev",
				assigner: "boss",
				assignerLabel: "boss",
				target: "r1",
				targetLabel: "R1",
				department: "",
				reviewOf: "t-other",
				text: "review",
				outcome: "done",
				createdAt: t0,
				startedAt: t0,
				deliveredAt: t0 + 10_000,
				finishedAt: t0 + 14_000,
				durationMs: 14_000,
				closedBy: "boss",
				closedByLabel: "boss",
			},
			// Explorer task with wrap-up delay — auto-closing, excluded
			{
				version: 1,
				taskId: "t-exp",
				assigner: "boss",
				assignerLabel: "boss",
				target: "exp1",
				targetLabel: "Exp",
				department: "",
				text: "explore",
				outcome: "done",
				createdAt: t0,
				startedAt: t0,
				deliveredAt: t0 + 10_000,
				finishedAt: t0 + 15_000,
				durationMs: 15_000,
				closedBy: "boss",
				closedByLabel: "boss",
			},
		];

		const workflows: GraphWorkflowRecord[] = [
			{
				version: 3,
				id: "wf-stalled",
				owner: "boss",
				ownerDepartment: "",
				round: 1,
				reworkCount: 0,
				status: "awaiting_settlement",
				nodeOrder: ["work"],
				entryNodes: ["work"],
				outputNodes: ["work"],
				contributors: ["w1"],
				nodes: {
					work: {
						id: "work",
						kind: "agent",
						state: "done",
						pipe: "summary",
						target: "w1",
						assignedMember: "w1",
						taskId: "t-wf-step",
						activations: 1,
						updatedAt: t0 + 63_000,
					},
				},
				edges: [],
				edgeStates: {},
				edgeSeq: 0,
				activitySeq: 0,
				createdAt: t0,
				roundStartedAt: t0,
				enteredSettlementAt: t0 + 5 * 60_000, // waiting 20 min for Boss!
				updatedAt: t0 + 24 * 60_000, // bumped later, must still measure from enteredSettlementAt
			},
		];

		const workflowHistory: GraphWorkflowHistoryRecord[] = [
			// Auto-completed workflow (no enteredSettlementAt) -> 0 superior wait
			{
				version: 3,
				id: "wf-auto-ro",
				owner: "boss",
				ownerDepartment: "",
				round: 1,
				reworkCount: 0,
				contributors: [],
				status: "completed",
				nodeCount: 1,
				edgeCount: 0,
				createdAt: t0,
				finishedAt: t0 + 30_000,
				nodeSummary: [{ id: "check", kind: "agent", state: "done", activations: 1 }],
			},
			// Archived write workflow with enteredSettlementAt -> waited 2 min
			{
				version: 3,
				id: "wf-settled",
				owner: "boss",
				ownerDepartment: "",
				round: 1,
				reworkCount: 0,
				contributors: ["w1"],
				status: "completed",
				nodeCount: 1,
				edgeCount: 0,
				createdAt: t0,
				enteredSettlementAt: t0 + 10_000,
				finishedAt: t0 + 130_000,
				nodeSummary: [{ id: "work", kind: "agent", state: "done", activations: 1 }],
			},
		];

		const snap = buildCostSnapshot({
			members: [],
			metrics: [],
			traces,
			taskHistory,
			workflows,
			workflowHistory,
			roster: [],
			now,
		});

		const orch = snap.scheduling.orchestration!;
		expect(orch.repeatedQueries).toBe(1);
		// Only wf-stalled (20 min) + wf-settled (2 min) = 2 nodes, 22 min total!
		expect(orch.stalledForSuperiorNodes).toBe(2);
		expect(orch.totalSuperiorWaitMs).toBe(22 * 60_000);
	});

	it("distinguishes get_wf/worktree queries by wfId, format, and detail, and skips unidentifiable legacy traces", () => {
		const t0 = 1_700_000_000_000;
		const makeQuerySnap = (toolCalls: TokenTraceRecord["action"]["toolCalls"]) =>
			buildCostSnapshot({
				members: [],
				metrics: [],
				traces: [
					makeTurn({
						ts: t0 + 1_000,
						turnIndex: 0,
						trigger: { kind: "wait_timeout", from: "wait" },
						action: { toolCalls },
					}),
				],
				roster: [],
				now: t0 + 60_000,
			}).scheduling.orchestration!;

		// 1) Different wfIds with identical argsChars -> NOT repeated
		expect(
			makeQuerySnap([
				{ name: "get_wf", subAction: "task", taskId: "wf-a", argsChars: 16 },
				{ name: "get_wf", subAction: "task", taskId: "wf-b", argsChars: 16 },
			]).repeatedQueries,
		).toBe(0);

		// 2) Same wfId with different formats (text vs json vs definition) -> NOT repeated; repeating json -> 1
		expect(
			makeQuerySnap([
				{ name: "get_wf", subAction: "task", taskId: "wf-a", format: "text", argsChars: 32 },
				{ name: "get_wf", subAction: "task", taskId: "wf-a", format: "json", argsChars: 32 },
				{ name: "get_wf", subAction: "task", taskId: "wf-a", format: "definition", argsChars: 38 },
			]).repeatedQueries,
		).toBe(0);
		expect(
			makeQuerySnap([
				{ name: "get_wf", subAction: "task", taskId: "wf-a", format: "json", argsChars: 32 },
				{ name: "get_wf", subAction: "task", taskId: "wf-a", format: "json", argsChars: 32 },
			]).repeatedQueries,
		).toBe(1);

		// 3) Legacy traces missing taskId on get_wf:task or worktree:show -> skipped (0 false positives)
		expect(
			makeQuerySnap([
				{ name: "get_wf", subAction: "task", argsChars: 16 },
				{ name: "get_wf", subAction: "task", argsChars: 16 },
				{ name: "worktree", subAction: "show", argsChars: 32 },
				{ name: "worktree", subAction: "show", argsChars: 32 },
			]).repeatedQueries,
		).toBe(0);

		// 4) worktree show distinguishes id and detail
		expect(
			makeQuerySnap([
				{ name: "worktree", subAction: "show", taskId: "wf-a", format: "summary", argsChars: 48 },
				{ name: "worktree", subAction: "show", taskId: "wf-b", format: "summary", argsChars: 48 },
				{ name: "worktree", subAction: "show", taskId: "wf-a", format: "full", argsChars: 48 },
			]).repeatedQueries,
		).toBe(0);
		expect(
			makeQuerySnap([
				{ name: "worktree", subAction: "show", taskId: "wf-a", format: "summary", argsChars: 48 },
				{ name: "worktree", subAction: "show", taskId: "wf-a", format: "summary", argsChars: 48 },
			]).repeatedQueries,
		).toBe(1);
	});

	it("counts repeatedStatusWakes strictly for status_injection wakes and ignores frozen cached status blocks on ordinary turns", () => {
		const t0 = 1_700_000_000_000;
		const frozenStatus = { statusInjectChars: 620, repeatedStatusChars: 620 };
		const ordinaryFlow: TokenTraceRecord[] = [
			// Turn 0: delivery notification wake
			makeTurn({
				ts: t0 + 1_000,
				turnIndex: 0,
				trigger: { kind: "report", from: "w1", inboundChars: 400, ...frozenStatus },
				action: { toolCalls: [{ name: "get_wf", subAction: "task", taskId: "wf-a", argsChars: 16 }] },
			}),
			// Turn 1: read file
			makeTurn({
				ts: t0 + 2_000,
				turnIndex: 1,
				trigger: { kind: "tool_result", from: "get_wf", ...frozenStatus },
				action: { toolCalls: [{ name: "read", argsChars: 30 }] },
			}),
			// Turn 2: inspect diff
			makeTurn({
				ts: t0 + 3_000,
				turnIndex: 2,
				trigger: { kind: "tool_result", from: "read", ...frozenStatus },
				action: { toolCalls: [{ name: "worktree", subAction: "show", taskId: "wf-a", argsChars: 32 }] },
			}),
			// Turn 3: run verification command
			makeTurn({
				ts: t0 + 4_000,
				turnIndex: 3,
				trigger: { kind: "tool_result", from: "worktree", ...frozenStatus },
				action: { toolCalls: [{ name: "bash", argsChars: 40 }] },
			}),
			// Turn 4: complete acceptance
			makeTurn({
				ts: t0 + 5_000,
				turnIndex: 4,
				trigger: { kind: "tool_result", from: "bash", ...frozenStatus },
				action: { toolCalls: [{ name: "finish_wf", subAction: "merge", taskId: "wf-a", argsChars: 36 }] },
			}),
		];

		const ordinarySnap = buildCostSnapshot({
			members: [],
			metrics: [],
			traces: ordinaryFlow,
			roster: [],
			now: t0 + 60_000,
		});
		expect(ordinarySnap.scheduling.orchestration?.repeatedStatusWakes).toBe(0);

		const withStatusWakes: TokenTraceRecord[] = [
			...ordinaryFlow,
			// Turn 5: explicit tail_alert status-injection wake
			makeTurn({
				ts: t0 + 10_000,
				turnIndex: 5,
				trigger: { kind: "receipt", from: "tail_alert", ...frozenStatus },
				action: { toolCalls: [{ name: "wait", argsChars: 2 }] },
			}),
			// Turn 6: passive re-anchored non-user wake
			makeTurn({
				ts: t0 + 20_000,
				turnIndex: 6,
				trigger: { kind: "wait_timeout", from: "system", ...frozenStatus },
				cache: { ordonReanchored: true },
				action: { toolCalls: [{ name: "get_wf", subAction: "ready", argsChars: 20 }] },
			}),
		];
		const wakesSnap = buildCostSnapshot({
			members: [],
			metrics: [],
			traces: withStatusWakes,
			roster: [],
			now: t0 + 60_000,
		});
		expect(wakesSnap.scheduling.orchestration?.repeatedStatusWakes).toBe(2);
	});

	it("infers M13-safe board read/write subActions from actual board arguments (including empty-string clear)", () => {
		const extract = (args: Record<string, unknown>) =>
			extractAssistantAction({
				role: "assistant",
				content: [{ type: "toolCall", name: "board", arguments: args }],
			}).toolCalls[0]!;

		expect(extract({})).toEqual({ name: "board", argsChars: 2, subAction: "read" });
		expect(extract({ department: "docs" })).toEqual({
			name: "board",
			argsChars: JSON.stringify({ department: "docs" }).length,
			subAction: "read",
			target: "docs",
		});
		expect(extract({ content: "" })).toEqual({
			name: "board",
			argsChars: JSON.stringify({ content: "" }).length,
			subAction: "write",
		});
		const secretWrite = extract({ content: "secret board text sk-ant-1234567890" });
		expect(secretWrite.subAction).toBe("write");
		expect(JSON.stringify(secretWrite)).not.toContain("secret board text");
		expect(extract({ prepend: "new entry" }).subAction).toBe("write");
		expect(extract({ oldText: "a", newText: "" }).subAction).toBe("write");

		const t0 = 1_700_000_000_000;
		const snap = buildCostSnapshot({
			members: [],
			metrics: [],
			traces: [
				makeTurn({
					ts: t0 + 1_000,
					turnIndex: 0,
					trigger: { kind: "user", from: "user" },
					action: {
						toolCalls: [
							extract({}),
							{ name: "get_wf", argsChars: 2, subAction: "all" },
							extract({ content: "" }),
							{ name: "get_wf", argsChars: 2, subAction: "all" },
						],
					},
				}),
			],
			roster: [],
			now: t0 + 60_000,
		});
		expect(snap.scheduling.orchestration?.bossActiveQueries).toBe(3);
		expect(snap.scheduling.orchestration?.repeatedQueries).toBe(0);
	});

	it("preserves create_wf preview subAction as read-only planning without resetting repeated-query detection", () => {
		const extract = (args: Record<string, unknown>) =>
			extractAssistantAction({
				role: "assistant",
				content: [{ type: "toolCall", name: "create_wf", arguments: args }],
			}).toolCalls[0]!;

		const singlePreview = extract({ preview: true, target: "lin", goal: "sample sk-ant-secret" });
		expect(singlePreview.subAction).toBe("preview");
		expect(singlePreview.target).toBe("lin");
		expect(JSON.stringify(singlePreview)).not.toContain("sample");
		expect(extract({ preview: true, nodes: { a: { target: "lin", goal: "x" } } }).subAction).toBe("preview");
		expect(extract({ preview: true, wfId: "wf-123" }).subAction).toBe("preview");

		expect(
			classifyBossTurnCategory(
				makeTurn({
					trigger: { kind: "user", from: "user" },
					action: { toolCalls: [singlePreview] },
				}),
			),
		).toBe("planning");

		const t0 = 1_700_000_000_000;
		const snap = buildCostSnapshot({
			members: [],
			metrics: [],
			traces: [
				makeTurn({
					ts: t0 + 1_000,
					turnIndex: 0,
					trigger: { kind: "user", from: "user" },
					action: {
						toolCalls: [
							{ name: "get_wf", argsChars: 2, subAction: "all" },
							singlePreview,
							{ name: "get_wf", argsChars: 2, subAction: "all" },
						],
					},
				}),
			],
			roster: [],
			now: t0 + 60_000,
		});
		expect(snap.scheduling.orchestration?.repeatedQueries).toBe(1);
	});

	it("prefers complete settled metrics over partial traces without double counting and keeps trace-only tasks", () => {
		const t0 = 1_700_000_000_000;
		const workflow = (id: string, taskId: string): GraphWorkflowRecord => ({
			version: 3,
			id,
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			status: "awaiting_settlement",
			nodeOrder: ["work"],
			entryNodes: ["work"],
			outputNodes: ["work"],
			contributors: ["w1"],
			nodes: {
				work: {
					id: "work",
					kind: "agent",
					state: "done",
					pipe: "summary",
					target: "w1",
					assignedMember: "w1",
					taskId,
					activations: 1,
					updatedAt: t0 + 10_000,
				},
			},
			edges: [],
			edgeStates: {},
			edgeSeq: 0,
			activitySeq: 0,
			createdAt: t0,
			roundStartedAt: t0,
			updatedAt: t0 + 10_000,
		});
		const metric = (taskId: string, tokens: number, cost: number): TaskMetricRecord => ({
			version: 1,
			taskId,
			member: "w1",
			codename: "Yan",
			role: "worker",
			department: "",
			status: "done",
			startedAt: t0,
			finishedAt: t0 + 10_000,
			durationMs: 10_000,
			usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, total: tokens },
			cost,
			worktree: false,
			retries: 0,
		});
		const trace = (taskId: string, tokens: number, cost: number, durationMs: number): TokenTraceRecord => ({
			...makeTurn({
				ts: t0 + 1_000,
				agent: { name: "w1", codename: "Yan", role: "worker", department: "" },
				usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, total: tokens, cost },
			}),
			taskId,
			durationMs,
		});

		const result = analyzeSchedulingCost({
			traces: [
				trace("t-partial", 100, 0.1, 1_000),
				trace("t-trace-only", 250, 0.25, 2_000),
				trace("t-equal", 1000, 1, 3_000),
			],
			metrics: [metric("t-partial", 1000, 1), metric("t-equal", 1000, 1)],
			workflows: [
				workflow("wf-partial", "t-partial"),
				workflow("wf-trace-only", "t-trace-only"),
				workflow("wf-equal", "t-equal"),
			],
			now: t0 + 20_000,
		});
		const byId = new Map(result.orchestration!.workflows.map((row) => [row.wfId, row]));
		// Partial trace must not shadow the complete settled metrics.
		expect(byId.get("wf-partial")).toMatchObject({ tokens: 1000, cost: 1 });
		// Trace-only tasks still contribute their trace usage.
		expect(byId.get("wf-trace-only")).toMatchObject({ tokens: 250, cost: 0.25 });
		// Overlapping trace + metrics are not double-billed.
		expect(byId.get("wf-equal")).toMatchObject({ tokens: 1000, cost: 1 });
	});
});
