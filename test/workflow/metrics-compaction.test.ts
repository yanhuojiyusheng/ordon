import { expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as pathsModule from "../../src/project/paths.ts";
import * as metricsModule from "../../src/workflow/metrics.ts";
import { ZERO_USAGE, type Role } from "../../src/team/types.ts";

/** Build one metric row with a deterministic, mostly-incremental profile (rework rounds share a taskId and come later). */
function metricRow(round: number, taskIndex: number) {
	const taskId = `t-${taskIndex}`;
	const startedAt = round * 10_000;
	const failed = taskIndex % 7 === 3;
	const cancelled = !failed && taskIndex % 11 === 5;
	return {
		version: 1 as const,
		taskId,
		member: taskIndex % 3 === 0 ? "reviewer-1" : "worker-1",
		codename: taskIndex % 3 === 0 ? "reviewer-1" : "worker-1",
		role: (taskIndex % 3 === 0 ? "reviewer" : "worker") as Role,
		department: "fix-dept",
		status: (failed ? "failed" : cancelled ? "cancelled" : "done") as "done" | "failed" | "cancelled",
		startedAt,
		finishedAt: startedAt + 5_000,
		durationMs: 5_000,
		usage: { input: 1_000, output: 100, cacheRead: 500, cacheWrite: 25, total: 1_625 },
		cost: 0.01,
		worktree: true,
		retries: round % 3,
		round,
		...(round > 1 ? { rework: true } : {}),
		title: `task ${taskIndex}`,
	};
}

/** Append a contiguous block of rows (each task has `roundsPerTask` rounds, `rowsPerTask` wide) and return the rows appended. */
function appendRows(appendTaskMetric: typeof metricsModule.appendTaskMetric, paths: pathsModule.StewardPaths, fromTask: number, tasks: number, roundsPerTask: number) {
	const rows: ReturnType<typeof metricRow>[] = [];
	for (let task = fromTask; task < fromTask + tasks; task += 1) {
		for (let round = 1; round <= roundsPerTask; round += 1) {
			const row = metricRow(round, task);
			appendTaskMetric(paths, row);
			rows.push(row);
		}
	}
	return rows;
}

/** Compare the aggregate summary field by field (byRole is compared as a stable multiset). */
function expectSameSummary(actual: ReturnType<typeof metricsModule.summarizeTaskMetrics>, expected: ReturnType<typeof metricsModule.summarizeTaskMetrics>) {
	expect(actual.totalTasks).toBe(expected.totalTasks);
	expect(actual.doneTasks).toBe(expected.doneTasks);
	expect(actual.failedTasks).toBe(expected.failedTasks);
	expect(actual.cancelledTasks).toBe(expected.cancelledTasks);
	expect(actual.unknownTasks).toBe(expected.unknownTasks);
	expect(actual.successRate).toBe(expected.successRate);
	expect(actual.totalWorkMs).toBe(expected.totalWorkMs);
	expect(actual.wallClockMs).toBe(expected.wallClockMs);
	expect(actual.parallelism).toBe(expected.parallelism);
	expect(actual.avgDurationMs).toBe(expected.avgDurationMs);
	expect(actual.totalRetries).toBe(expected.totalRetries);
	expect(actual.reworkRounds).toBe(expected.reworkRounds);
	expect(actual.reworkedTasks).toBe(expected.reworkedTasks);
	expect(actual.byRole.map((row) => [row.role, row.tasks, row.done, row.failed, row.cancelled, row.durationMs, row.cost, row.usage.total])).toEqual(
		expected.byRole.map((row) => [row.role, row.tasks, row.done, row.failed, row.cancelled, row.durationMs, row.cost, row.usage.total]),
	);
}

it("metrics compaction: threshold folding keeps the detail file bounded while cumulative tokens/cost/status/rework stats stay identical", () => {
	const { readTaskMetrics, summarizeTaskMetrics, rollupRows } = metricsModule;
	const { stewardPaths } = pathsModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-metrics-compact-"));
	try {
		const paths = stewardPaths(dir);
		// 560 tasks * 4 rounds = 2240 rows: past both the fold threshold and the retained-detail window.
		const allRows = appendRows(metricsModule.appendTaskMetric, paths, 0, 560, 4);
		const expected = summarizeTaskMetrics(allRows);
		const rows = readTaskMetrics(paths);

		// The detail file is bounded (threshold + the appends of the last window) and the rollup sidecar exists.
		const detailLines = readFileSync(paths.metrics, "utf8").split(/\r?\n/).filter((line) => line.trim().length > 0).length;
		expect(detailLines, `detail file should stay bounded, got ${detailLines} lines`).toBeLessThanOrEqual(2_000);
		expect(detailLines, "compaction must actually happen").toBeLessThan(allRows.length);
		const rollupPath = join(paths.logs, "metrics-rollup.json");
		expect(existsSync(rollupPath), `rollup sidecar missing at ${rollupPath}`).toBe(true);
		const folded = rollupRows(paths);
		expect(folded.length, "every folded task keeps exactly one aggregate stand-in row").toBeGreaterThan(0);
		expect(rows.length, "full row list = folded stand-ins + retained detail").toBe(folded.length + detailLines);

		// Cumulative accounting is preserved exactly (tokens, cost, task/status counts, duration, rework rounds, wall clock).
		expectSameSummary(summarizeTaskMetrics(rows), expected);

		// A second fold round on top of the existing rollup still matches the full ground truth.
		const moreRows = appendRows(metricsModule.appendTaskMetric, paths, 560, 120, 4);
		expectSameSummary(summarizeTaskMetrics(readTaskMetrics(paths)), summarizeTaskMetrics([...allRows, ...moreRows]));

		// The retained detail window keeps the newest rows intact, so per-task lookups of recent tasks still work.
		const newestTask = readTaskMetrics(paths).filter((row) => row.taskId === "t-679");
		expect(newestTask.length === 4 && newestTask.every((row) => row.usage.total === 1_625), `newest task rows should stay as detail: ${JSON.stringify(newestTask)}`).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("metrics compaction: a task split across the fold boundary keeps its totals and its rework-round count", () => {
	const { readTaskMetrics, summarizeTaskMetrics, rollupRows } = metricsModule;
	const { stewardPaths } = pathsModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-metrics-split-"));
	try {
		const paths = stewardPaths(dir);
		// Fill right up to the fold window with 3 rounds of one task at the very tail: its rounds are split by the fold boundary.
		const rows = appendRows(metricsModule.appendTaskMetric, paths, 0, 500, 4);
		for (let extra = 0; extra < 400; extra += 1) {
			const row = metricRow(4 + extra, 500);
			metricsModule.appendTaskMetric(paths, row);
			rows.push(row);
		}
		const summary = summarizeTaskMetrics(readTaskMetrics(paths));
		const expected = summarizeTaskMetrics(rows);
		expectSameSummary(summary, expected);
		expect(rollupRows(paths).length).toBeGreaterThan(0);
		expect(summary.reworkRounds, "the split task's folded rework rounds must not vanish").toBe(expected.reworkRounds);
		expect(summary.totalRetries).toBe(expected.totalRetries);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("metrics compaction: folded rollup rows retain title, model, parentTaskId and rootTaskId attribution", () => {
	const { readTaskMetrics, rollupRows } = metricsModule;
	const { stewardPaths } = pathsModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-metrics-attribution-"));
	try {
		const paths = stewardPaths(dir);
		const allRows: Array<ReturnType<typeof metricRow> & { model: string; parentTaskId: string; rootTaskId: string }> = [];
		const appendWithAttribution = (fromTask: number, tasks: number) => {
			for (let task = fromTask; task < fromTask + tasks; task += 1) {
				for (let round = 1; round <= 4; round += 1) {
					const row = {
						...metricRow(round, task),
						model: `model-${task % 2}`,
						parentTaskId: `root-${Math.floor(task / 10)}`,
						rootTaskId: `root-${Math.floor(task / 10)}`,
					};
					metricsModule.appendTaskMetric(paths, row);
					allRows.push(row);
				}
			}
		};
		// 2080 rows forces a first fold; 120 more tasks forces a second fold merged into the existing rollup.
		appendWithAttribution(0, 520);
		appendWithAttribution(520, 120);

		const folded = rollupRows(paths);
		expect(folded.length, "compaction must actually fold rows").toBeGreaterThan(0);
		const originals = new Map(allRows.map((row) => [row.taskId, row]));
		for (const row of folded) {
			const original = originals.get(row.taskId);
			expect(row.title, `folded title of ${row.taskId}`).toBe(original?.title);
			expect(row.model, `folded model of ${row.taskId}`).toBe(original?.model);
			expect(row.parentTaskId, `folded parentTaskId of ${row.taskId}`).toBe(original?.parentTaskId);
			expect(row.rootTaskId, `folded rootTaskId of ${row.taskId}`).toBe(original?.rootTaskId);
		}
		const byTask = new Map(readTaskMetrics(paths).map((row) => [row.taskId, row]));
		for (const original of allRows.filter((row) => row.round === 1)) {
			const row = byTask.get(original.taskId);
			expect(row?.title, `read title of ${original.taskId}`).toBe(original.title);
			expect(row?.model, `read model of ${original.taskId}`).toBe(original.model);
			expect(row?.parentTaskId, `read parentTaskId of ${original.taskId}`).toBe(original.parentTaskId);
			expect(row?.rootTaskId, `read rootTaskId of ${original.taskId}`).toBe(original.rootTaskId);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("metrics compaction: a malformed rollup degrades to detail-only reads instead of throwing", () => {
	const { readTaskMetrics, summarizeTaskMetrics } = metricsModule;
	const { stewardPaths } = pathsModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-metrics-badrollup-"));
	try {
		const paths = stewardPaths(dir);
		const rows = appendRows(metricsModule.appendTaskMetric, paths, 0, 30, 3);
		writeFileSync(join(paths.logs, "metrics-rollup.json"), "{ not json", "utf8");
		const read = readTaskMetrics(paths);
		expect(read.length, "a corrupt rollup must not hide the retained detail rows").toBe(rows.length);
		expect(read.every((row) => row.usage.total === 1_625), "detail rows survive a corrupt rollup").toBe(true);
		const summary = summarizeTaskMetrics(read);
		expect(summary.totalTasks).toBe(30);
		expect(summary.reworkRounds).toBe(60);
		expect(summary.byRole.length).toBeGreaterThan(0);
		// Restoring a valid (empty) rollup keeps reads working; ZERO usage rows must not leak into the report.
		writeFileSync(join(paths.logs, "metrics-rollup.json"), `${JSON.stringify({ version: 1, tasks: [] })}\n`, "utf8");
		expect(readTaskMetrics(paths).length).toBe(rows.length);
		expect(ZERO_USAGE.total).toBe(0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
