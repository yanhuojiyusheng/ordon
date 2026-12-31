import { describe, expect, it } from "vitest";
import { buildCostSnapshot } from "../../src/tui/cost/model.ts";
import { renderDiagTab } from "../../src/tui/cost/render-diag.ts";
import { renderOverviewTab } from "../../src/tui/cost/render-overview.ts";
import { Canvas } from "../../src/tui/view/canvas.ts";
import { createPalette } from "../../src/tui/view/palette.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { renderCostReport, readTaskMetrics, summarizeTaskMetrics } from "../../src/workflow/metrics.ts";
import { readOpsCounters } from "../../src/workflow/ops-counters.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { precheckSettle } from "../../src/workflow/worktree/coordinator-merge.ts";
import type { CoordinatorState } from "../../src/workflow/worktree/coordinator-shared.ts";
import type { WorktreeRecord } from "../../src/workflow/worktree.ts";
import { freshProject, trackRuntime } from "../helpers/fixture.ts";

describe("1231 audit regressions: distillation billing, pool cancel, read-only dept merge, and ops-counters", () => {
	it("accounts distill usage as standalone kind:'distill' without charging member/task bills and surfaces it in /ordon cost", () => {
		const { dir, paths } = freshProject("ordon-distill-cost");
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "zhou", codename: "Zhou", role: "explorer", department: "" }]);
		saveTeam(paths, team);

		const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true });
		trackRuntime(rt);
		const usageAcct = (rt as unknown as { usage: { absorbUsage: (m: string, ev: unknown, gen?: number) => void } }).usage;

		// 1) Normal task #1 runs 100k tokens -> billed to Zhou
		usageAcct.absorbUsage(
			"zhou",
			{
				kind: "usage",
				usage: { input: 20_000, output: 5_000, cacheRead: 75_000, cacheWrite: 0, total: 100_000 },
				cost: 0.1,
				generation: 1,
			},
			1,
		);
		// 2) Post-task distillation runs +200k tokens (cumulative raw session = 300k) -> standalone `kind: "distill"`
		usageAcct.absorbUsage(
			"zhou",
			{
				kind: "usage",
				usage: { input: 21_000, output: 6_000, cacheRead: 273_000, cacheWrite: 0, total: 300_000 },
				cost: 0.15,
				generation: 1,
				distill: true,
			},
			1,
		);
		// 3) Next normal task #2 runs +30k tokens (cumulative raw session = 330k) -> ONLY +30k billed to Zhou!
		usageAcct.absorbUsage(
			"zhou",
			{
				kind: "usage",
				usage: { input: 31_000, output: 8_000, cacheRead: 291_000, cacheWrite: 0, total: 330_000 },
				cost: 0.18,
				generation: 1,
			},
			1,
		);

		const reloaded = loadTeam(paths);
		expect(reloaded.members.zhou?.usage?.total).toBe(130_000);
		expect(reloaded.members.zhou?.cost).toBeCloseTo(0.13, 6);
		expect(reloaded.members.zhou?.usageWatermark?.usage.total).toBe(330_000);

		const metrics = readTaskMetrics(paths);
		const distillRows = metrics.filter((m) => m.kind === "distill");
		expect(distillRows).toHaveLength(1);
		expect(distillRows[0]?.usage.total).toBe(200_000);
		expect(distillRows[0]?.cost).toBeCloseTo(0.05, 6);

		// Distillation rows do not count as tasks or role spend in summarizeTaskMetrics.
		const summary = summarizeTaskMetrics(metrics);
		expect(summary.totalTasks).toBe(0);
		expect(summary.byRole).toHaveLength(0);

		// Plain /ordon cost report shows dedicated distillation line and folds it into Total (not into Zhou).
		const plain = renderCostReport({
			members: rt.costReport(),
			metrics,
			lang: "zh",
		}).join("\n");
		expect(plain).toContain("Zhou");
		expect(plain).toContain("130000 tok");
		expect(plain).toContain("\u4E0A\u4E0B\u6587\u84B8\u998F");
		expect(plain).toContain("200000 tok");
		expect(plain).toContain("330000 tok");

		// Interactive /ordon cost snapshot keeps Zhou at 130k, exposes snapshot.distillation at 200k, and sums totalTokens to 330k.
		const snap = buildCostSnapshot({
			members: rt.costReport(),
			metrics,
			traces: [],
		});
		const zhouRow = snap.agents.find((a) => a.name === "zhou");
		expect(zhouRow?.usage.total).toBe(130_000);
		expect(zhouRow?.cost).toBeCloseTo(0.13, 6);
		expect(snap.distillation.count).toBe(1);
		expect(snap.distillation.usage.total).toBe(200_000);
		expect(snap.distillation.cost).toBeCloseTo(0.05, 6);
		expect(snap.totalTokens).toBe(330_000);
		expect(snap.totalCost).toBeCloseTo(0.18, 6);

		// Overview and Diagnostics tabs both render the distillation line cleanly.
		const palette = createPalette(undefined, true, "zh");
		const overviewCanvas = new Canvas(120, 24);
		renderOverviewTab(overviewCanvas, snap, 0, 24, palette, "zh");
		expect(overviewCanvas.toLines().join("\n")).toContain("\u4E0A\u4E0B\u6587\u84B8\u998F");
		const diagCanvas = new Canvas(120, 24);
		renderDiagTab(
			diagCanvas,
			snap,
			{ tab: "diag", sortKey: "total", cursor: 0, scroll: 0, detailScroll: 0, showHelp: false },
			0,
			24,
			palette,
			new Map(),
			"zh",
		);
		expect(diagCanvas.toLines().join("\n")).toContain("\u4E0A\u4E0B\u6587\u84B8\u998F");
	});

	it("cancelling an unclaimed queued pool:* task writes its close report without invalid member name warnings", async () => {
		const { dir, paths } = freshProject("ordon-pool-cancel-report");
		const warnings: string[] = [];
		const rt = new OrdonRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			onWarning: (msg) => warnings.push(msg),
		});
		trackRuntime(rt);
		const now = Date.now();
		(
			rt as unknown as {
				tasks: {
					mutateAssignedTasks: (
						fn: (tasks: Map<string, Record<string, unknown>>, markDirty: (id?: string) => void) => void,
						opts: { strict: boolean },
					) => void;
				};
			}
		).tasks.mutateAssignedTasks(
			(tasks, markDirty) => {
				tasks.set("t-pool-queued-1", {
					taskId: "t-pool-queued-1",
					target: "pool:repair",
					assigner: "boss",
					assignerLabel: "boss",
					text: "Queued repair task",
					state: "active",
					reportPath: `${paths.root}/deliverables/t-pool-queued-1.md`,
					createdAt: now,
					generation: 1,
				});
				markDirty(undefined);
			},
			{ strict: true },
		);

		const res = await rt.finishTask("boss", "t-pool-queued-1", { outcome: "cancelled", summary: "moved to dept" });
		expect(res.ok).toBe(true);
		expect(warnings.some((w) => w.includes("invalid member name"))).toBe(false);
	});

	it("allows merging a child workflow into a department worktree when only read-only residents (explorer/reviewer) are active there", () => {
		const { dir, paths } = freshProject("ordon-readonly-dept-merge");
		const deptRecord: WorktreeRecord = {
			taskId: "dept-quality",
			kind: "department",
			department: "quality",
			branch: "ordon-team/default/dept-quality",
			base: "master",
			root: dir,
			path: `${dir}/.pi/ordon/teams/default/departments/dept-quality/worktree`,
			owner: "an",
			createdAt: Date.now(),
		};
		const childRecord: WorktreeRecord = {
			taskId: "wf-child1",
			kind: "task",
			department: "quality",
			parentTaskId: "dept-quality",
			parentPath: deptRecord.path,
			branch: "ordon-team/default/wf-child1",
			base: deptRecord.branch,
			root: dir,
			path: `${dir}/.pi/ordon/teams/default/worktrees/wf-child1`,
			owner: "w1",
			createdAt: Date.now(),
		};
		const fakeState = {
			cwd: dir,
			paths,
			boundWorktrees: new Map<string, string>(),
			worktreeOf: (id: string) => (id === childRecord.taskId ? childRecord : id === deptRecord.taskId ? deptRecord : undefined),
			worktreeList: () => [deptRecord, childRecord],
			holdersOf: (p: string) => (p === deptRecord.path ? ["an", "zhou"] : []),
		} as unknown as CoordinatorState;

		// Read-only explorer `zhou` does NOT block manager `an` from merging `wf-child1` into `dept-quality`.
		const allowed = precheckSettle(fakeState, "wf-child1", "merge", {
			targetDir: deptRecord.path,
			requester: "an",
			isMemberActive: () => true,
			isReadOnlyResident: (m) => m === "zhou",
		});
		expect(allowed).toBeUndefined();

		// Writable worker `w2` resident in `dept-quality` STILL blocks the merge.
		const blockedState = {
			...fakeState,
			holdersOf: (p: string) => (p === deptRecord.path ? ["an", "zhou", "w2"] : []),
		} as unknown as CoordinatorState;
		const refused = precheckSettle(blockedState, "wf-child1", "merge", {
			targetDir: deptRecord.path,
			requester: "an",
			isMemberActive: () => true,
			isReadOnlyResident: (m) => m === "zhou",
		});
		expect(refused?.en).toContain("resident member(s) w2");
		expect(refused?.en).not.toContain("zhou");
	});

	it("keeps ops-counters notification conservation (delivered + suppressed <= emitted) on direct boss system notices", () => {
		const { dir, paths } = freshProject("ordon-ops-direct-boss");
		const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true });
		trackRuntime(rt);
		const deliveryHost = (
			rt as unknown as {
				createRuntimeHost?: () => { deliverBossDirect: (text: string, urgent: boolean) => boolean };
			}
		);
		// Trigger direct boss notice via runtime's internal host callback (used by span reminders & waiting-assigner notices).
		const tasksHost = (
			rt as unknown as {
				tasks: { host: { deliverBossDirect: (text: string, urgent: boolean) => boolean } };
			}
		).tasks.host;
		expect(deliveryHost).toBeTruthy();
		expect(tasksHost.deliverBossDirect("[span reminder] test", true)).toBe(true);
		const ops = readOpsCounters(paths);
		expect(ops.notificationsEmitted).toBeGreaterThanOrEqual(ops.notificationsDelivered + ops.notificationsSuppressed);
		expect(ops.notificationsEmitted).toBe(1);
		expect(ops.notificationsDelivered).toBe(1);
	});
});
