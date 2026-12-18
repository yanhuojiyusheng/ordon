import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import {
	metricsRollupFile,
	readMetricsRollup,
	readTaskMetrics,
	renderCostReport,
	rollupRows,
	summarizeTaskMetrics,
} from "../../src/workflow/metrics.ts";

const USAGE = { input: 1_000, output: 100, cacheRead: 500, cacheWrite: 25, total: 1_625 };

/** Build one raw metrics row for writing straight to disk (identity fields are left untrimmed unless overridden). */
function rawMetricRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		version: 1,
		taskId: "t-1",
		member: "w1",
		codename: "Alex",
		role: "worker",
		department: "fix",
		status: "done",
		startedAt: 1_000,
		finishedAt: 2_000,
		durationMs: 1_000,
		usage: { ...USAGE },
		cost: 0.01,
		worktree: false,
		retries: 0,
		...overrides,
	};
}

function rawRollupTask(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		...rawMetricRow(),
		rows: 1,
		reworkRounds: 0,
		intervals: [[1_000, 2_000]],
		...overrides,
	};
}

function writeRollup(paths: ReturnType<typeof stewardPaths>, tasks: Record<string, unknown>[]): void {
	writeFileSync(metricsRollupFile(paths), `${JSON.stringify({ version: 1, tasks })}\n`, "utf8");
}

it("metrics detail: padded identity fields trim and a padded taskId merges with the canonical task", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-metrics-identity-detail-"));
	try {
		const paths = stewardPaths(dir);
		mkdirSync(paths.logs, { recursive: true });
		const round1 = rawMetricRow();
		const round2 = rawMetricRow({
			taskId: " t-1 ",
			member: " w1 ",
			codename: " Alex ",
			department: " fix ",
			startedAt: 3_000,
			finishedAt: 5_000,
			durationMs: 2_000,
			usage: { input: 500, output: 100, cacheRead: 400, cacheWrite: 0, total: 1_000 },
			cost: 0.02,
		});
		writeFileSync(paths.metrics, `${JSON.stringify(round1)}\n${JSON.stringify(round2)}\n`, "utf8");

		const rows = readTaskMetrics(paths);
		expect(rows).toHaveLength(2);
		expect(rows.map((row) => [row.taskId, row.member, row.codename, row.department])).toEqual([
			["t-1", "w1", "Alex", "fix"],
			["t-1", "w1", "Alex", "fix"],
		]);

		const summary = summarizeTaskMetrics(rows);
		expect(summary.totalTasks, "padded and canonical taskId rows must aggregate into one task").toBe(1);
		expect(summary.totalWorkMs).toBe(3_000);
		expect(summary.reworkRounds, "the second round of the merged task counts as rework").toBe(1);
		expect(summary.byRole[0]?.usage.total).toBe(2_625);
		expect(summary.byRole[0]?.cost).toBeCloseTo(0.03, 6);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("metrics detail: an empty codename falls back to the trimmed member and blank identity rows are skipped", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-metrics-identity-blank-"));
	try {
		const paths = stewardPaths(dir);
		mkdirSync(paths.logs, { recursive: true });
		const lines = [
			rawMetricRow({ taskId: "t-valid", member: " w1 ", codename: "   ", department: "  fix  " }),
			rawMetricRow({ taskId: "   ", member: "w1" }),
			rawMetricRow({ taskId: "t-blank-member", member: " \t " }),
			rawMetricRow({ taskId: "t-missing-member", member: undefined }),
			rawMetricRow({ taskId: 42, member: "w1" }),
		];
		writeFileSync(paths.metrics, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");

		const rows = readTaskMetrics(paths);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.taskId).toBe("t-valid");
		expect(rows[0]?.member).toBe("w1");
		expect(rows[0]?.codename, "a whitespace-only codename falls back to the trimmed member").toBe("w1");
		expect(rows[0]?.department).toBe("fix");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("metrics report: a padded member read from metrics.jsonl matches the roster instead of looking departed", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-metrics-identity-report-"));
	try {
		const paths = stewardPaths(dir);
		mkdirSync(paths.logs, { recursive: true });
		const usage = { input: 500, output: 100, cacheRead: 400, cacheWrite: 0, total: 1_000 };
		writeFileSync(
			paths.metrics,
			`${JSON.stringify(rawMetricRow({ taskId: " t-1 ", member: " w1 ", usage, cost: 0.01 }))}\n`,
			"utf8",
		);
		const rows = readTaskMetrics(paths);
		expect(rows[0]?.member).toBe("w1");

		const lines = renderCostReport({
			boss: { usage: { input: 200, output: 100, cacheRead: 200, cacheWrite: 0, total: 500 }, cost: 0.005 },
			members: [{ who: "Alex(w1)", name: "w1", role: "worker", tokens: 1_000, cost: 0.01, usage }],
			metrics: rows,
			lang: "en",
		});
		const total = lines.find((line) => line.includes("Total")) ?? "";
		expect(total, `a padded member's task usage must not be folded into the total a second time: ${JSON.stringify(lines)}`).toContain(
			"1500 tok",
		);
		expect(total).toContain("$0.0150");
		expect(total).not.toContain("2500 tok");
		expect(lines.join("\n")).toContain("Tasks: 1 total");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("metrics rollup: identity fields normalize and rows with blank taskId or member are skipped", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-metrics-identity-rollup-"));
	try {
		const paths = stewardPaths(dir);
		mkdirSync(paths.logs, { recursive: true });
		writeRollup(paths, [
			rawRollupTask({ taskId: " t-1 ", member: " w1 ", codename: "  ", department: " fix " }),
			rawRollupTask({ taskId: "t-2", member: " w2 ", codename: " Bea ", department: "  qa " }),
			rawRollupTask({ taskId: "   ", member: "w1" }),
			rawRollupTask({ taskId: "t-blank-member", member: "   " }),
			rawRollupTask({ taskId: "t-missing-member", member: undefined }),
		]);

		const rollup = readMetricsRollup(paths);
		expect(rollup?.tasks.map((task) => [task.taskId, task.member, task.codename, task.department])).toEqual([
			["t-1", "w1", "w1", "fix"],
			["t-2", "w2", "Bea", "qa"],
		]);
		expect(rollupRows(paths).map((row) => [row.taskId, row.member, row.codename, row.department])).toEqual([
			["t-1", "w1", "w1", "fix"],
			["t-2", "w2", "Bea", "qa"],
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("metrics rollup: a padded rollup task merges with its canonical detail row in the task summary", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-metrics-identity-merge-"));
	try {
		const paths = stewardPaths(dir);
		mkdirSync(paths.logs, { recursive: true });
		writeRollup(paths, [rawRollupTask({ taskId: " t-1 ", member: " w1 ", cost: 0.01 })]);
		writeFileSync(
			paths.metrics,
			`${JSON.stringify(
				rawMetricRow({
					taskId: "t-1",
					member: "w1",
					startedAt: 3_000,
					finishedAt: 4_000,
					durationMs: 1_000,
					usage: { input: 500, output: 100, cacheRead: 400, cacheWrite: 0, total: 1_000 },
					cost: 0.02,
					round: 2,
					rework: true,
				}),
			)}\n`,
			"utf8",
		);

		const rows = readTaskMetrics(paths);
		expect(rows).toHaveLength(2);
		expect(rows.every((row) => row.taskId === "t-1" && row.member === "w1")).toBe(true);

		const summary = summarizeTaskMetrics(rows);
		expect(summary.totalTasks, "the folded padded task and its canonical detail row are one task").toBe(1);
		expect(summary.totalWorkMs).toBe(2_000);
		expect(summary.reworkRounds).toBe(1);
		expect(summary.byRole[0]?.usage.total).toBe(2_625);
		expect(summary.byRole[0]?.cost).toBeCloseTo(0.03, 6);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
