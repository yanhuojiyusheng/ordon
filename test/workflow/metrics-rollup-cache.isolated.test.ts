import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ordonPaths } from "../../src/project/paths.ts";
import { metricsRollupFile, readMetricsRollup, readTaskMetrics, rollupRows } from "../../src/workflow/metrics.ts";
import { redactCommandSecrets } from "../../src/workflow/report.ts";

/**
 * Count the `readFileSync` calls the code under test makes for the rollup path, so a cache hit is proven to skip the
 * full file read/parse/redaction instead of relying on timing thresholds. Mirrors the fs wrapper used by
 * `test/project/project-state-a.isolated.test.ts`: the non-blocking reader opens a descriptor first and reads it
 * afterwards, so the hook follows the descriptor back to its path; every other fs call delegates unchanged.
 */
const fsFaults = vi.hoisted(() => ({ reads: [] as string[], counting: false }));

vi.mock("node:fs", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs")>();
	const fdPaths = new Map<number, string>();
	const openSync = ((...args: Parameters<typeof real.openSync>) => {
		const fd = (real.openSync as (...a: unknown[]) => unknown)(...args);
		if (typeof fd === "number") fdPaths.set(fd, String(args[0]));
		return fd;
	}) as unknown as typeof real.openSync;
	const closeSync = ((fd: number) => {
		fdPaths.delete(fd);
		return real.closeSync(fd);
	}) as unknown as typeof real.closeSync;
	const readFileSync = ((target: string | number, ...rest: unknown[]) => {
		if (fsFaults.counting) {
			const path = typeof target === "number" ? fdPaths.get(target) : String(target);
			if (path !== undefined) fsFaults.reads.push(path);
		}
		return (real.readFileSync as (...args: unknown[]) => unknown)(target, ...rest);
	}) as unknown as typeof real.readFileSync;
	const wrapped = { ...real, openSync, closeSync, readFileSync };
	return { ...wrapped, default: wrapped };
});

afterEach(() => {
	fsFaults.counting = false;
	fsFaults.reads.length = 0;
});

function rawRollupTask(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		taskId: "t-1",
		member: "w1",
		codename: "Alex",
		role: "worker",
		department: "fix",
		status: "done",
		startedAt: 1_000,
		finishedAt: 2_000,
		durationMs: 1_000,
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
		cost: 0.01,
		retries: 0,
		rows: 1,
		reworkRounds: 0,
		intervals: [[1_000, 2_000]],
		...overrides,
	};
}

function writeRollup(paths: ReturnType<typeof ordonPaths>, tasks: Record<string, unknown>[]): string {
	const rollupPath = metricsRollupFile(paths);
	mkdirSync(join(rollupPath, ".."), { recursive: true });
	writeFileSync(rollupPath, `${JSON.stringify({ version: 1, tasks })}\n`, "utf8");
	return rollupPath;
}

const countReads = (targets: string[], run: () => void): Record<string, number> => {
	const wanted = new Set(targets);
	const before = fsFaults.reads.length;
	fsFaults.counting = true;
	try {
		run();
	} finally {
		fsFaults.counting = false;
	}
	const counts: Record<string, number> = Object.fromEntries(targets.map((target) => [target, 0]));
	for (const one of fsFaults.reads.slice(before)) {
		if (wanted.has(one)) counts[one] = (counts[one] ?? 0) + 1;
	}
	return counts;
};

it("metrics rollup cache: a hit performs zero reads, returns independent copies, and keeps legacy titles redacted", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-rollup-cache-hit-"));
	try {
		const paths = ordonPaths(dir);
		const rawTitle = `Fix GITHUB_TOKEN=${"ghp_"}${"a".repeat(36)} leak`;
		const expectedTitle = redactCommandSecrets(rawTitle).trim();
		expect(expectedTitle, "fixture requires a redactable title").not.toBe(rawTitle);
		const rollupPath = writeRollup(paths, [
			rawRollupTask({ taskId: "t-secret", title: rawTitle }),
			rawRollupTask({ taskId: "t-plain", title: "plain title" }),
		]);

		const cold = readMetricsRollup(paths);
		expect(cold?.tasks.map((task) => task.taskId)).toEqual(["t-secret", "t-plain"]);
		expect(cold?.tasks[0]?.title, "legacy unredacted rollup titles must be redacted on read").toBe(expectedTitle);

		let hitReads = 0;
		const hit = countReads([rollupPath], () => {
			const first = readMetricsRollup(paths);
			const second = readMetricsRollup(paths);
			expect(first?.tasks.map((task) => task.taskId)).toEqual(["t-secret", "t-plain"]);
			expect(second?.tasks.map((task) => task.taskId)).toEqual(["t-secret", "t-plain"]);
			expect(first?.tasks[0]?.title).toBe(expectedTitle);
			expect(second !== first && second?.tasks[0] !== first?.tasks[0]).toBe(true);
			expect(second?.tasks[0]?.usage !== first?.tasks[0]?.usage).toBe(true);
			expect(second?.tasks[0]?.intervals !== first?.tasks[0]?.intervals).toBe(true);
			hitReads = fsFaults.reads.length;
		});
		expect(hit[rollupPath], `an unchanged fingerprint must not re-read the rollup, actual ${hit[rollupPath]}`).toBe(0);
		expect(hitReads).toBe(0);

		// A caller mutating its result in place (usage, intervals, identity/title fields) must never dirty the cache.
		const first = readMetricsRollup(paths);
		expect(first).toBeDefined();
		first!.tasks[0]!.usage.input = 999;
		first!.tasks[0]!.codename = "tampered";
		first!.tasks[0]!.intervals.push([5_000, 6_000]);
		first!.tasks[0]!.title = "tampered";
		const second = readMetricsRollup(paths);
		expect(second?.tasks[0]?.usage.input).toBe(10);
		expect(second?.tasks[0]?.codename).toBe("Alex");
		expect(second?.tasks[0]?.intervals).toEqual([[1_000, 2_000]]);
		expect(second?.tasks[0]?.title).toBe(expectedTitle);

		// Synthetic rows derived from the rollup are independent too and keep the redacted title.
		const rows = rollupRows(paths);
		expect(rows.map((row) => row.taskId)).toEqual(["t-secret", "t-plain"]);
		expect(rows[0]?.title).toBe(expectedTitle);
		rows[0]!.usage.input = 777;
		expect(rollupRows(paths)[0]?.usage.input).toBe(10);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("metrics rollup cache: external rewrites, inode swaps, malformed content, and read failures invalidate without poisoning", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-rollup-cache-invalidate-"));
	try {
		const paths = ordonPaths(dir);
		const rollupPath = writeRollup(paths, [rawRollupTask({ taskId: "t-a" })]);
		expect(readMetricsRollup(paths)?.tasks.map((task) => task.taskId)).toEqual(["t-a"]);

		// Same-inode rewrite with a size change: fingerprint (mtime/ctime/size) changes and forces a full re-parse.
		writeRollup(paths, [rawRollupTask({ taskId: "t-b" }), rawRollupTask({ taskId: "t-b2" })]);
		expect(readMetricsRollup(paths)?.tasks.map((task) => task.taskId)).toEqual(["t-b", "t-b2"]);

		// Same-inode same-size rewrite: only the mtime/ctime part of the fingerprint can detect it.
		const inoBefore = statSync(rollupPath).ino;
		writeRollup(paths, [rawRollupTask({ taskId: "t-cc" })]);
		const sameSize = statSync(rollupPath).size;
		writeRollup(paths, [rawRollupTask({ taskId: "t-dd" })]);
		const later = new Date(Date.now() + 1_000);
		utimesSync(rollupPath, later, later);
		expect(statSync(rollupPath).ino, "fixture requires the same inode").toBe(inoBefore);
		expect(statSync(rollupPath).size, "fixture requires the same size").toBe(sameSize);
		expect(readMetricsRollup(paths)?.tasks.map((task) => task.taskId)).toEqual(["t-dd"]);

		// Inode swap (atomic replace/rename): the old inode's cached parse must never be reused.
		const staging = join(paths.logs, "rollup-staging.json");
		writeFileSync(staging, `${JSON.stringify({ version: 1, tasks: [rawRollupTask({ taskId: "t-rename" })] })}\n`, "utf8");
		renameSync(staging, rollupPath);
		expect(statSync(rollupPath).ino, "fixture requires a new inode").not.toBe(inoBefore);
		expect(readMetricsRollup(paths)?.tasks.map((task) => task.taskId)).toEqual(["t-rename"]);

		// Malformed / truncated content degrades to undefined and is not cached: a later valid file is read fresh.
		writeFileSync(rollupPath, '{"version":1,"tasks":[', "utf8");
		expect(readMetricsRollup(paths)).toBeUndefined();
		expect(readMetricsRollup(paths)).toBeUndefined();
		writeRollup(paths, [rawRollupTask({ taskId: "t-recovered" })]);
		expect(readMetricsRollup(paths)?.tasks.map((task) => task.taskId)).toEqual(["t-recovered"]);

		// Read failure (a directory at the rollup path) returns undefined, drops the stale entry, and never poisons a later read.
		rmSync(rollupPath);
		mkdirSync(rollupPath);
		expect(readMetricsRollup(paths)).toBeUndefined();
		rmSync(rollupPath, { recursive: true, force: true });
		expect(readMetricsRollup(paths), "a missing rollup still degrades to undefined").toBeUndefined();
		writeRollup(paths, [rawRollupTask({ taskId: "t-after-failure" })]);
		expect(readMetricsRollup(paths)?.tasks.map((task) => task.taskId)).toEqual(["t-after-failure"]);

		// A fingerprint change really re-reads (cache is not serving stale data on any miss).
		const reads = countReads([rollupPath], () => {
			writeRollup(paths, [rawRollupTask({ taskId: "t-reread" })]);
			expect(readMetricsRollup(paths)?.tasks.map((task) => task.taskId)).toEqual(["t-reread"]);
		});
		expect(reads[rollupPath], `a fingerprint change must reread the rollup, actual ${reads[rollupPath]}`).toBeGreaterThanOrEqual(1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("metrics rollup cache: readTaskMetrics sees rewritten folded rows and the rollup sidecar text is never modified by reads", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-rollup-cache-merge-"));
	try {
		const paths = ordonPaths(dir);
		const rollupPath = writeRollup(paths, [rawRollupTask({ taskId: "t-folded", member: "w1" })]);
		const onDisk = readFileSync(rollupPath, "utf8");
		const first = readTaskMetrics(paths);
		expect(first.map((row) => row.taskId)).toEqual(["t-folded"]);
		const second = readTaskMetrics(paths);
		expect(second.map((row) => row.taskId)).toEqual(["t-folded"]);
		expect(second[0] !== first[0] && second[0]?.usage !== first[0]?.usage).toBe(true);
		expect(readFileSync(rollupPath, "utf8"), "reads must never write the rollup sidecar back").toBe(onDisk);

		writeRollup(paths, [rawRollupTask({ taskId: "t-folded-2", member: "w2" })]);
		expect(readTaskMetrics(paths).map((row) => [row.taskId, row.member])).toEqual([["t-folded-2", "w2"]]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
