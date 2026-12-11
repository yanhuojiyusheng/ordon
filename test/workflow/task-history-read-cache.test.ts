import { appendFileSync, statSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { freshProject } from "../helpers/fixture.js";
import {
	readTaskHistory,
	readTaskHistoryAll,
	taskHistoryCacheStats,
	type TaskHistoryRecord,
} from "../../src/workflow/task-history.js";

const record = (taskId: string, overrides: Partial<TaskHistoryRecord> = {}): TaskHistoryRecord => ({
	version: 1,
	taskId,
	assigner: "boss",
	assignerLabel: "boss",
	target: "w1",
	targetLabel: "w1",
	department: "core",
	text: `body of ${taskId}`,
	outcome: "done",
	createdAt: 1000,
	finishedAt: 2000,
	durationMs: 1000,
	closedBy: "boss",
	closedByLabel: "boss",
	...overrides,
});

const render = (records: TaskHistoryRecord[]): string =>
	`${records.map((r) => JSON.stringify(r)).join("\n")}\n`;

it("task history read cache: repeated reads of an unchanged file hit the parse cache, keep the limit window, and never leak cached objects", () => {
	const { paths } = freshProject("task-history-read-cache");
	const rows = Array.from({ length: 250 }, (_, i) => record(`t-${i}`, { createdAt: i, finishedAt: i + 1 }));
	writeFileSync(paths.taskHistory, render(rows), "utf8");
	const base = taskHistoryCacheStats();

	const first = readTaskHistory(paths);
	expect(
		first.length === 200 && first[first.length - 1]!.taskId === "t-249",
		`the default read returns the newest 200 in file order, actual ${first.length}/${first[first.length - 1]?.taskId}`,
	).toBeTruthy();
	const afterFirst = taskHistoryCacheStats();
	expect(afterFirst.misses - base.misses === 1 && afterFirst.hits === base.hits, "the first read must be a miss").toBeTruthy();

	// Mutating a returned record must not dirty the cached parse result.
	first[0]!.taskId = "tampered";
	first.pop();
	const second = readTaskHistoryAll(paths);
	expect(second.length, `a full read should expose all 250 cached rows, actual ${second.length}`).toBe(250);
	expect(
		!second.some((r) => r.taskId === "tampered") && second[0]!.taskId === "t-0",
		"callers must receive copies, never the cached objects",
	).toBeTruthy();
	const afterSecond = taskHistoryCacheStats();
	expect(
		afterSecond.hits - afterFirst.hits === 1,
		`a second unchanged read must hit the parse cache, actual ${JSON.stringify(afterSecond)}`,
	).toBeTruthy();
	expect(readTaskHistory(paths, 10).length, "the limit window is cut from the cached full parse").toBe(10);
});

it("task history read cache: a same-size in-place rewrite and an append are both visible on the next read (fingerprint includes mtime/ctime, not just size)", async () => {
	const { paths } = freshProject("task-history-read-cache-invalidate");
	writeFileSync(paths.taskHistory, render([record("t-aaa")]), "utf8");
	const sizeBefore = statSync(paths.taskHistory).size;
	expect(readTaskHistory(paths).map((r) => r.taskId)).toEqual(["t-aaa"]);

	// Same byte length, different content, same inode: only mtime/ctime change.
	await new Promise((resolve) => setTimeout(resolve, 5));
	const rewritten = render([record("t-bbb")]);
	expect(rewritten.length, "precondition: the rewrite must keep the byte size identical").toBe(sizeBefore);
	writeFileSync(paths.taskHistory, rewritten, "utf8");
	expect(
		readTaskHistory(paths).map((r) => r.taskId),
		"a same-size rewrite must invalidate the cache immediately",
	).toEqual(["t-bbb"]);

	appendFileSync(paths.taskHistory, `${JSON.stringify(record("t-ccc", { createdAt: 3, finishedAt: 4 }))}\n`, "utf8");
	expect(
		readTaskHistory(paths).map((r) => r.taskId),
		"an append must be visible on the next read",
	).toEqual(["t-bbb", "t-ccc"]);
});
