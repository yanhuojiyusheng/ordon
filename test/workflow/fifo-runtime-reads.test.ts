/**
 * Regression test: runtime state/log reads must never block the foreground event loop when a state path is
 * occupied by a FIFO (writerless, so `readFileSync` / blocking `openSync` would hang forever).
 *
 * Covered reads: metrics (`readMetricsRollup`, `readTaskMetrics`), verification ledgers
 * (`readTaskVerification`, `readAllTaskVerifications`), member profiles (`readMemberProfiles`,
 * `recordMemberTaskCompletion` fail-closed write path), the `/steward view` timeline (`ViewFeed.attachTimeline`),
 * the worktree index (`loadWorktreesDetailed`) and the per-turn persona read (`readAgentPersona`).
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentFile } from "../../src/project/paths.ts";
import { readAgentPersona } from "../../src/prompts/roles.ts";
import { ViewFeed } from "../../src/tui/view/feed.ts";
import {
	metricsRollupFile,
	readMetricsRollup,
	readTaskMetrics,
} from "../../src/workflow/metrics.ts";
import {
	profileKey,
	profileStorageOf,
	readMemberProfiles,
	recordMemberTaskCompletion,
} from "../../src/workflow/member-profile.ts";
import {
	readAllTaskVerifications,
	readTaskVerification,
	verificationFileOf,
} from "../../src/workflow/verification-store.ts";
import { loadWorktreesDetailed } from "../../src/workflow/worktree.ts";
import { freshProject } from "../helpers/fixture.ts";

function hasMkfifo(): boolean {
	if (process.platform === "win32") return false;
	try {
		execFileSync("mkfifo", ["--help"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

/** Replace the path with a writerless FIFO: an ordinary readFileSync on it would block forever. */
function installFifo(path: string): void {
	mkdirSync(dirname(path), { recursive: true });
	rmSync(path, { force: true });
	execFileSync("mkfifo", [path]);
}

const elapsedMs = (start: number): number => performance.now() - start;

const METRIC_ROW = `${JSON.stringify({
	version: 1,
	taskId: "t-fifo",
	member: "w1",
	codename: "Yan",
	role: "worker",
	department: "",
	status: "done",
	startedAt: 1000,
	finishedAt: 2000,
	durationMs: 1000,
	usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
	cost: 0.01,
	worktree: false,
	retries: 0,
})}\n`;

describe("FIFO-safe runtime state and log reads", () => {
	it("readMetricsRollup and readTaskMetrics degrade on FIFOs and still read regular metrics files", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const { paths } = freshProject("fifo-metrics");
		mkdirSync(dirname(paths.metrics), { recursive: true });
		writeFileSync(paths.metrics, METRIC_ROW, "utf8");
		writeFileSync(
			metricsRollupFile(paths),
			JSON.stringify({
				version: 1,
				tasks: [
					{
						taskId: "t-fold",
						member: "w1",
						codename: "Yan",
						role: "worker",
						department: "",
						status: "done",
						startedAt: 1,
						finishedAt: 2,
						durationMs: 1,
						usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
						cost: 0.01,
						retries: 0,
						reworkRounds: 0,
						intervals: [],
					},
				],
			}),
			"utf8",
		);
		expect(
			readTaskMetrics(paths).map((r) => r.taskId),
			"a regular metrics file and rollup still read",
		).toEqual(expect.arrayContaining(["t-fifo", "t-fold"]));
		expect(readMetricsRollup(paths)?.tasks.map((t) => t.taskId), "a regular rollup still reads").toEqual(["t-fold"]);

		installFifo(paths.metrics);
		let start = performance.now();
		expect(
			readTaskMetrics(paths).map((r) => r.taskId),
			"a FIFO metrics.jsonl degrades to just the folded rollup rows",
		).toEqual(["t-fold"]);
		expect(elapsedMs(start), "readTaskMetrics must not block on the FIFO").toBeLessThan(1_000);

		// Restore a regular detail file so the rollup FIFO is exercised on its own (remove the FIFO first: opening a FIFO for write blocks).
		rmSync(paths.metrics, { force: true });
		writeFileSync(paths.metrics, METRIC_ROW, "utf8");
		installFifo(metricsRollupFile(paths));
		start = performance.now();
		expect(readMetricsRollup(paths), "a FIFO rollup degrades to undefined").toBeUndefined();
		expect(
			readTaskMetrics(paths).map((r) => r.taskId),
			"a FIFO rollup degrades to just the detail rows",
		).toEqual(["t-fifo"]);
		expect(elapsedMs(start), "readMetricsRollup must not block on the FIFO").toBeLessThan(1_000);
	});

	it("readTaskVerification and readAllTaskVerifications skip FIFO placeholders and keep regular ledgers", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const { paths } = freshProject("fifo-verification");
		const file = verificationFileOf(paths.root, "t-verify");
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			JSON.stringify({
				version: 1,
				taskId: "t-verify",
				entries: [
					{
						command: "pnpm unit",
						normalizedCommand: "pnpm unit",
						relCwd: ".",
						fingerprint: "abc",
						ok: true,
						exitCode: 0,
						durationMs: 5,
						at: 1000,
					},
				],
			}),
			"utf8",
		);
		expect(readTaskVerification(paths, "t-verify").entries, "a regular ledger still reads").toHaveLength(1);
		expect(readAllTaskVerifications(paths).map((l) => l.taskId), "the sweep sees the regular ledger").toEqual([
			"t-verify",
		]);

		installFifo(file);
		let start = performance.now();
		expect(readTaskVerification(paths, "t-verify").entries, "a FIFO ledger degrades to empty").toEqual([]);
		expect(elapsedMs(start), "readTaskVerification must not block on the FIFO").toBeLessThan(1_000);

		start = performance.now();
		expect(readAllTaskVerifications(paths), "a FIFO ledger is skipped by the sweep").toEqual([]);
		expect(elapsedMs(start), "readAllTaskVerifications must not block on the FIFO").toBeLessThan(1_000);
	});

	it("readMemberProfiles degrades and the mutation path fails closed on a profiles FIFO", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const { paths } = freshProject("fifo-member-profiles");
		const storage = profileStorageOf(paths);
		recordMemberTaskCompletion(storage, {
			taskId: "t-1",
			target: "w1",
			generation: 1,
			finishedAt: 1000,
			reworkCount: 0,
			touchedFiles: ["src/workflow/metrics.ts"],
		});
		expect(
			readMemberProfiles(paths.memberProfiles).profiles[profileKey("w1", 1)],
			"a regular profiles store still reads",
		).toBeDefined();

		installFifo(paths.memberProfiles);
		const start = performance.now();
		expect(readMemberProfiles(paths.memberProfiles).profiles, "a FIFO store reads as empty").toEqual({});
		expect(elapsedMs(start), "readMemberProfiles must not block on the FIFO").toBeLessThan(1_000);

		const writeStart = performance.now();
		expect(
			() =>
				recordMemberTaskCompletion(storage, {
					taskId: "t-2",
					target: "w1",
					generation: 1,
					finishedAt: 2000,
					reworkCount: 0,
				}),
			"the mutation path must fail closed instead of overwriting an unreadable store",
		).toThrow(/Cannot read member profiles/);
		expect(elapsedMs(writeStart), "the mutation path must not block on the FIFO").toBeLessThan(1_000);
	});

	it("ViewFeed.attachTimeline ignores a timeline FIFO and still loads a regular timeline", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const { paths } = freshProject("fifo-timeline");
		const timeline = join(paths.logs, "timeline.jsonl");
		mkdirSync(dirname(timeline), { recursive: true });
		writeFileSync(
			timeline,
			`${JSON.stringify({
				id: "m1",
				ts: 1000,
				from: "boss",
				fromLabel: "boss",
				to: "w1",
				toLabel: "Yan",
				kind: "assign",
				summary: "hello",
			})}\n`,
			"utf8",
		);
		const regular = new ViewFeed();
		regular.attachTimeline(timeline);
		expect(regular.allMessages().length, "a regular timeline still loads").toBe(1);

		installFifo(timeline);
		const feed = new ViewFeed();
		const start = performance.now();
		feed.attachTimeline(timeline);
		expect(feed.allMessages(), "a FIFO timeline reads as no history").toEqual([]);
		expect(elapsedMs(start), "attachTimeline must not block on the FIFO").toBeLessThan(1_000);
	});

	it("loadWorktreesDetailed skips a worktree-index FIFO and still loads a regular index record", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const { dir, paths } = freshProject("fifo-worktree-index");
		execFileSync("git", ["init", "-q"], { cwd: dir });
		const indexDir = join(paths.root, "worktree-index");
		mkdirSync(indexDir, { recursive: true });
		writeFileSync(
			join(indexDir, "t-fifo.json"),
			JSON.stringify({
				taskId: "t-fifo",
				base: "main",
				baseCommit: "0".repeat(40),
				createdAt: 1000,
			}),
			"utf8",
		);
		expect(
			loadWorktreesDetailed(dir).records.map((r) => r.taskId),
			"a regular worktree-index record still loads",
		).toContain("t-fifo");

		installFifo(join(indexDir, "t-fifo.json"));
		const start = performance.now();
		expect(
			loadWorktreesDetailed(dir).records.map((r) => r.taskId),
			"a FIFO worktree-index entry is skipped",
		).not.toContain("t-fifo");
		expect(elapsedMs(start), "loadWorktreesDetailed must not block on the FIFO").toBeLessThan(1_000);
	});

	it("readAgentPersona ignores an agents/<name>.md FIFO and still reads a regular addendum", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const { paths } = freshProject("fifo-agent-persona");
		const file = agentFile(paths, "w1");
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, "Extra member instructions.\n", "utf8");
		expect(readAgentPersona(paths, "w1"), "a regular persona file still reads").toBe("Extra member instructions.");

		installFifo(file);
		const start = performance.now();
		expect(readAgentPersona(paths, "w1"), "a FIFO persona file reads as no addendum").toBeUndefined();
		expect(elapsedMs(start), "readAgentPersona must not block on the FIFO").toBeLessThan(1_000);
	});
});
