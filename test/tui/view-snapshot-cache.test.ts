import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import {
	createHandoverCountsViewReader,
	createSessionUsageCache,
	createTaskHistoryViewReader,
	createWorktreeBranchesViewReader,
} from "../../src/tui/view/snapshot-cache.js";
import { push as pushHandover, vacate as vacateDepartment } from "../../src/workflow/handover.js";
import { appendTaskHistory } from "../../src/workflow/task-history.js";

const tempDirs: string[] = [];

function makeTempProject(): string {
	const dir = mkdtempSync(join(tmpdir(), "steward-view-cache-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("view snapshot stat caches", () => {
	it("createWorktreeBranchesViewReader caches across frames without git and invalidates on add/update/delete", () => {
		const dir = makeTempProject();
		const paths = stewardPaths(dir);
		const readBranches = createWorktreeBranchesViewReader(paths);

		// Missing worktree-index returns stable empty Map reference without spawning git.
		const empty1 = readBranches();
		const empty2 = readBranches();
		expect(empty1.size).toBe(0);
		expect(empty2).toBe(empty1);

		const indexDir = join(paths.root, "worktree-index");
		mkdirSync(indexDir, { recursive: true });
		const sha = "a".repeat(40);
		const recFile = join(indexDir, "t-1.json");
		writeFileSync(
			recFile,
			JSON.stringify({
				taskId: "t-1",
				base: "main",
				baseCommit: sha,
				createdAt: 1000,
				branch: "steward/t-1",
			}),
			"utf8",
		);

		const map1 = readBranches();
		expect(map1.get("t-1")).toBe("steward/t-1");
		const map2 = readBranches();
		expect(map2).toBe(map1);

		// Updating an existing index file invalidates the cache.
		writeFileSync(
			recFile,
			JSON.stringify({
				taskId: "t-1",
				base: "main",
				baseCommit: sha,
				createdAt: 1000,
				branch: "steward/t-1-renamed",
			}),
			"utf8",
		);
		const future = new Date(Date.now() + 2_000);
		utimesSync(recFile, future, future);
		const map3 = readBranches();
		expect(map3).not.toBe(map2);
		expect(map3.get("t-1")).toBe("steward/t-1-renamed");

		// Snapshot worktrees keep an empty branch string (matching loadWorktreesDetailed).
		writeFileSync(
			join(indexDir, "snap-1.json"),
			JSON.stringify({
				taskId: "snap-1",
				base: "main",
				baseCommit: sha,
				createdAt: 1001,
				kind: "snapshot",
			}),
			"utf8",
		);
		const map4 = readBranches();
		expect(map4.get("snap-1")).toBe("");

		// Removing an index file drops it from the cached map.
		rmSync(recFile);
		const map5 = readBranches();
		expect(map5.has("t-1")).toBe(false);
		expect(map5.has("snap-1")).toBe(true);
	});

	it("createTaskHistoryViewReader reuses cached reversed array until task-history.jsonl changes", () => {
		const dir = makeTempProject();
		const paths = stewardPaths(dir);
		const readHistory = createTaskHistoryViewReader(paths);

		const h0 = readHistory();
		const h0Again = readHistory();
		expect(h0).toEqual([]);
		expect(h0Again).toBe(h0);

		appendTaskHistory(paths, {
			version: 1,
			taskId: "t-1",
			assigner: "boss",
			assignerLabel: "boss",
			target: "w1",
			targetLabel: "Lin",
			department: "eng",
			text: "first task",
			outcome: "done",
			createdAt: 100,
			finishedAt: 200,
			durationMs: 100,
			closedBy: "boss",
			closedByLabel: "boss",
		});
		const h1 = readHistory();
		expect(h1.map((row) => row.taskId)).toEqual(["t-1"]);
		expect(readHistory()).toBe(h1);

		appendTaskHistory(paths, {
			version: 1,
			taskId: "t-2",
			assigner: "boss",
			assignerLabel: "boss",
			target: "w1",
			targetLabel: "Lin",
			department: "eng",
			text: "second task",
			outcome: "done",
			createdAt: 300,
			finishedAt: 400,
			durationMs: 100,
			closedBy: "boss",
			closedByLabel: "boss",
		});
		const h2 = readHistory();
		expect(h2).not.toBe(h1);
		expect(h2.map((row) => row.taskId)).toEqual(["t-2", "t-1"]);
		expect(readHistory()).toBe(h2);
	});

	it("createHandoverCountsViewReader caches across frames and invalidates on handover writes or vacancy changes", () => {
		const dir = makeTempProject();
		const paths = stewardPaths(dir);
		const readCounts = createHandoverCountsViewReader(paths);
		const staffed = [{ name: "eng", manager: "m1" }];
		const vacant = [{ name: "eng", manager: "" }];

		const m0 = readCounts(staffed);
		expect(m0.size).toBe(0);
		expect(readCounts(staffed)).toBe(m0);

		vacateDepartment(paths, "eng", "m1");
		const mVacant = readCounts(vacant);
		expect(mVacant.get("eng")).toBe(0);
		expect(readCounts(vacant)).toBe(mVacant);

		// Once staffed with 0 items, the vacant-only entry disappears without re-reading disk.
		const mStaffed = readCounts(staffed);
		expect(mStaffed.has("eng")).toBe(false);
		expect(readCounts(staffed)).toBe(mStaffed);

		pushHandover(paths, "eng", {
			kind: "receipt",
			from: "w1",
			to: "m1",
			taskId: "t-9",
			text: "done",
		});
		const mPushed = readCounts(staffed);
		expect(mPushed.get("eng")).toBe(1);
		expect(readCounts(staffed)).toBe(mPushed);
	});

	it("createSessionUsageCache reuses parsed boss usage and invalidates on append or tail update", () => {
		const readUsage = createSessionUsageCache();
		const entry1 = {
			type: "message",
			message: {
				role: "assistant",
				usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { total: 0.01 } },
			},
		};
		const entries = [entry1];

		const u1 = readUsage(entries);
		expect(u1?.usage.total).toBe(150);
		expect(u1?.cost).toBeCloseTo(0.01);
		// Passing a freshly shallow-cloned array with the same entries hits the cache.
		expect(readUsage([...entries])).toBe(u1);

		// Appending a new entry invalidates the cache.
		const entry2 = {
			type: "message",
			message: {
				role: "assistant",
				usage: { input: 200, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 300, cost: { total: 0.02 } },
			},
		};
		entries.push(entry2);
		const u2 = readUsage(entries);
		expect(u2).not.toBe(u1);
		expect(u2?.usage.total).toBe(450);
		expect(u2?.cost).toBeCloseTo(0.03);

		// In-place tail usage update also invalidates the cache.
		entry2.message.usage.output = 120;
		entry2.message.usage.totalTokens = 320;
		const u3 = readUsage(entries);
		expect(u3).not.toBe(u2);
		expect(u3?.usage.total).toBe(470);
	});
});
