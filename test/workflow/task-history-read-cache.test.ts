import { appendFileSync, statSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { freshProject } from "../helpers/fixture.js";
import {
	appendTaskHistory,
	lookupTaskHistoryById,
	MAX_TASK_HISTORY,
	readTaskHistory,
	readTaskHistoryAll,
	readTaskHistoryMap,
	TASK_HISTORY_COMPACT_THRESHOLD,
	taskHistoryCacheStats,
	type TaskHistoryRecord,
} from "../../src/workflow/task-history.js";
import { buildHistoryTaskTreeRows, findTaskHistoryById } from "../../src/tui/view/task-tree.js";
import type { ViewSnapshot } from "../../src/tui/view/types.js";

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

it("task history hash cache: serves O(1) map/id lookups with incremental byte-offset appends, compaction rebuilds, and memoized history tree rows", () => {
	expect(MAX_TASK_HISTORY).toBe(5_000);
	expect(TASK_HISTORY_COMPACT_THRESHOLD).toBe(5_500);
	const { paths } = freshProject("task-history-hash-incremental");
	appendTaskHistory(paths, record("t-1", { createdAt: 1, finishedAt: 2 }));
	appendTaskHistory(paths, record("t-2", { createdAt: 3, finishedAt: 4, parentTaskId: "t-1", rootTaskId: "t-1" }));

	const map1 = readTaskHistoryMap(paths);
	expect(map1.size).toBe(2);
	expect(lookupTaskHistoryById(paths, "t-2")?.parentTaskId).toBe("t-1");
	// Unchanged file returns exact same cached Map reference.
	expect(readTaskHistoryMap(paths)).toBe(map1);

	// Incremental byte-offset append picks up t-3 without triggering a full-file parse miss.
	const statsBeforeAppend = taskHistoryCacheStats();
	appendTaskHistory(paths, record("t-3", { createdAt: 5, finishedAt: 6, parentTaskId: "t-1", rootTaskId: "t-1" }));
	const map2 = readTaskHistoryMap(paths);
	const statsAfterAppend = taskHistoryCacheStats();
	expect(statsAfterAppend.misses).toBe(statsBeforeAppend.misses);
	expect(map2).not.toBe(map1);
	expect([...map2.keys()]).toEqual(["t-1", "t-2", "t-3"]);
	expect(lookupTaskHistoryById(paths, "t-3")?.finishedAt).toBe(6);

	// Atomic compaction drops old rows and rebuilds the hash map cleanly.
	appendTaskHistory(paths, record("t-4", { createdAt: 7, finishedAt: 8 }), { maxEntries: 2, compactThreshold: 3 });
	const map3 = readTaskHistoryMap(paths);
	expect([...map3.keys()]).toEqual(["t-3", "t-4"]);
	expect(lookupTaskHistoryById(paths, "t-1")).toBeUndefined();
	expect(lookupTaskHistoryById(paths, "t-4")?.taskId).toBe("t-4");

	// TUI history tree builder memoizes by (taskHistory array reference, live tasks signature, lang) and finds items in O(1).
	const histList = readTaskHistory(paths, MAX_TASK_HISTORY).reverse();
	expect(findTaskHistoryById(histList, "t-4")?.taskId).toBe("t-4");
	const snapBase: ViewSnapshot = {
		project: "demo",
		totalCost: 0,
		totalTokens: 0,
		alertCount: 0,
		boss: { state: "idle", inMode: true, lastEventAt: 0, recent: [], cost: 0, tokens: 0 },
		departments: [],
		recalls: [],
		messages: [],
		bubbles: {},
		transitions: {},
		waitingLinks: [],
		assignLinks: [],
		tasks: [],
		taskHistory: histList,
		unreadWhileClosed: 0,
	};
	const tree1 = buildHistoryTaskTreeRows(snapBase, "en");
	const tree2 = buildHistoryTaskTreeRows({ ...snapBase, alertCount: 1 }, "en");
	expect(tree2).toBe(tree1);
	const treeWithLive = buildHistoryTaskTreeRows(
		{
			...snapBase,
			tasks: [
				{
					taskId: "t-live",
					assigner: "boss",
					assignerLabel: "boss",
					target: "w1",
					targetLabel: "w1",
					department: "core",
					state: "active",
					parentTaskId: "t-4",
					rootTaskId: "t-4",
					text: "live child",
					createdAt: 9,
				},
			],
		},
		"en",
	);
	expect(treeWithLive).not.toBe(tree1);
	expect(treeWithLive.some((r) => r.taskId === "t-live" && r.highlight === "live-in-history")).toBe(true);
});
