import { expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as pathsModule from "../../src/project/paths.ts";
import * as metricsModule from "../../src/workflow/metrics.ts";
import type { TaskMetricRecord } from "../../src/workflow/metrics.ts";
import { redactCommandSecrets } from "../../src/workflow/report.ts";

/** Build one minimal metric row for redaction tests. */
function metricRecord(overrides: Partial<TaskMetricRecord> = {}): TaskMetricRecord {
	return {
		version: 1,
		taskId: "t-1",
		member: "worker-1",
		codename: "worker-1",
		role: "worker",
		department: "dept",
		status: "done",
		startedAt: 1_000,
		finishedAt: 2_000,
		durationMs: 1_000,
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
		cost: 0.01,
		worktree: false,
		retries: 0,
		...overrides,
	};
}

it("metrics persistence: a secret pattern in a model-supplied task title is redacted on disk and on read", () => {
	const { appendTaskMetric, readTaskMetrics } = metricsModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-metrics-redact-"));
	try {
		const paths = pathsModule.stewardPaths(dir);
		const rawTitle = "Fix GITHUB_TOKEN=ghp_abcdefghijklmnop leak";
		const expectedTitle = "Fix GITHUB_TOKEN=[REDACTED] leak";
		appendTaskMetric(paths, metricRecord({ taskId: "t-secret", title: rawTitle }));
		appendTaskMetric(paths, metricRecord({ taskId: "t-redacted", title: expectedTitle }));

		const rawLines = readFileSync(paths.metrics, "utf8")
			.split(/\r?\n/)
			.filter((line) => line.trim());
		expect(rawLines).toHaveLength(2);
		const persisted = JSON.parse(rawLines[0]!) as { title?: string };
		expect(persisted.title).toBe(expectedTitle);
		expect(rawLines[0]).not.toContain("ghp_abcdefghijklmnop");
		// The helper is idempotent, so already-redacted titles stay unchanged through write and read.
		expect(redactCommandSecrets(expectedTitle)).toBe(expectedTitle);

		const rows = readTaskMetrics(paths);
		expect(rows.find((row) => row.taskId === "t-secret")?.title).toBe(expectedTitle);
		expect(rows.find((row) => row.taskId === "t-redacted")?.title).toBe(expectedTitle);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("metrics reads: pre-existing detail and rollup rows with unredacted titles are redacted without double-redaction", () => {
	const { readTaskMetrics, rollupRows } = metricsModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-metrics-legacy-redact-"));
	try {
		const paths = pathsModule.stewardPaths(dir);
		mkdirSync(dirname(paths.metrics), { recursive: true });
		const rawTitle = "Legacy sk-abcdef1234567890 title";
		const expectedTitle = "Legacy [REDACTED] title";
		writeFileSync(paths.metrics, `${JSON.stringify(metricRecord({ taskId: "t-legacy", title: rawTitle }))}\n`, "utf8");
		const rollupTask = {
			...metricRecord({ taskId: "t-folded", title: rawTitle }),
			rows: 2,
			reworkRounds: 1,
			intervals: [[1_000, 2_000] as [number, number]],
		};
		writeFileSync(join(paths.logs, "metrics-rollup.json"), `${JSON.stringify({ version: 1, tasks: [rollupTask] })}\n`, "utf8");

		expect(readTaskMetrics(paths).find((row) => row.taskId === "t-legacy")?.title).toBe(expectedTitle);
		expect(rollupRows(paths).find((row) => row.taskId === "t-folded")?.title).toBe(expectedTitle);
		expect(redactCommandSecrets(expectedTitle)).toBe(expectedTitle);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
