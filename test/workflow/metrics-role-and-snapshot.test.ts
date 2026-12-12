import { expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { metricsRollupFile, readTaskMetrics, summarizeTaskMetrics } from "../../src/workflow/metrics.ts";
import { acquireProjectLock, ProjectBusyError } from "../../src/project/lock.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import { ROLES } from "../../src/team/types.ts";

const USAGE = { input: 1_000, output: 100, cacheRead: 500, cacheWrite: 25, total: 1_625 };

/** Write one rollup sidecar row verbatim so a foreign `role` string reaches the reader exactly as it is on disk. */
function writeRollup(paths: ReturnType<typeof stewardPaths>, role: string): void {
	const rollupPath = metricsRollupFile(paths);
	mkdirSync(dirname(rollupPath), { recursive: true });
	writeFileSync(
		rollupPath,
		`${JSON.stringify({
			version: 1,
			tasks: [
				{
					taskId: "t-phantom",
					member: "w1",
					codename: "Alex",
					role,
					department: "fix",
					status: "done",
					startedAt: 1_000,
					finishedAt: 2_000,
					durationMs: 1_000,
					usage: USAGE,
					cost: 0.01,
					retries: 0,
					rows: 1,
					reworkRounds: 0,
					intervals: [[1_000, 2_000]],
				},
			],
		})}\n`,
		"utf8",
	);
}

it("metrics rollup: a foreign role string is normalized to the known role set instead of building a phantom byRole bucket", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-metrics-role-"));
	try {
		const paths = stewardPaths(dir);
		writeRollup(paths, "ghost");

		const rows = readTaskMetrics(paths);
		expect(rows.length, "the folded row itself must still be reported").toBe(1);
		expect(rows[0]!.role, "an unknown role read from the rollup must never reach callers verbatim").toBe("worker");

		const summary = summarizeTaskMetrics(rows);
		expect(summary.totalTasks).toBe(1);
		// Red before the fix: the role string itself became an aggregation key, so `byRole` grew a "ghost" bucket.
		expect(summary.byRole.map((row) => row.role), `byRole must only hold known roles (${ROLES.join("/")})`).toEqual(["worker"]);
		expect(summary.byRole[0]!.tasks).toBe(1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("metrics detail: an unknown role in metrics.jsonl is normalized to worker, so detail and rollup agree", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-metrics-role-detail-"));
	try {
		const paths = stewardPaths(dir);
		mkdirSync(dirname(paths.metrics), { recursive: true });
		writeFileSync(
			paths.metrics,
			`${JSON.stringify({
				version: 1,
				taskId: "t-detail",
				member: "w1",
				codename: "Alex",
				role: "wizard",
				department: "fix",
				status: "done",
				startedAt: 1_000,
				finishedAt: 2_000,
				durationMs: 1_000,
				usage: USAGE,
				cost: 0.01,
			})}\n`,
			"utf8",
		);
		const rows = readTaskMetrics(paths);
		expect(rows.map((row) => row.role)).toEqual(["worker"]);
		const summary = summarizeTaskMetrics(rows);
		expect(summary.byRole.map((row) => row.role)).toEqual(["worker"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("metrics read: a busy compactor exposes only the last complete snapshot for this team", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-metrics-busy-"));
	try {
		const paths = stewardPaths(dir);
		writeRollup(paths, "worker");
		writeFileSync(paths.metrics, `${JSON.stringify({ version: 1, taskId: "t-detail", member: "w1", usage: USAGE })}\n`);
		const first = readTaskMetrics(paths);
		expect(first.map((row) => row.taskId)).toEqual(["t-phantom", "t-detail"]);
		first[0]!.usage.total = 0;
		const release = acquireProjectLock(join(paths.locks, "metrics.sqlite"), "exclusive");
		try {
			// The writer trimmed the detail file and has yet to publish the corresponding rollup.
			writeFileSync(paths.metrics, "");
			const snapshot = readTaskMetrics(paths);
			expect(snapshot.map((row) => row.taskId)).toEqual(["t-phantom", "t-detail"]);
			expect(snapshot[0]!.usage.total).toBe(1_625);
			expect(() => readTaskMetrics(stewardPaths(dir))).toThrow(ProjectBusyError);
		} finally {
			release();
		}
		expect(readTaskMetrics(paths).map((row) => row.taskId)).toEqual(["t-phantom"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("metrics read: the rollup and the detail file are read under the metrics lock the writers use (no torn snapshot)", () => {
	// Static contract: compaction publishes the rollup *after* trimming the detail file, so an unlocked pair of reads can observe
	// "old rollup + already-trimmed detail" and lose the rows folded in between. The reader must therefore take the same lock.
	const source = readFileSync(join(import.meta.dirname, "../../src/workflow/metrics.ts"), "utf8");
	const readBody = source.slice(source.indexOf("export function readTaskMetrics("));
	const body = readBody.slice(0, readBody.indexOf("\n}\n") + 3);
	expect(body, "readTaskMetrics must take the metrics lock").toContain("withPathLock(");
	expect(body, "the lock name must be the one used by appendTaskMetric/compactTaskMetrics").toContain("METRICS_LOCK_FILE");
	expect(body, "the locked read must delegate to the unlocked body").toContain("readTaskMetricsUnlocked");
});
