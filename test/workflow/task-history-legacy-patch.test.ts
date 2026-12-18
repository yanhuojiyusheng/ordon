// Regression: `patchTaskHistoryWorktreeStatus` must also patch rows that still live in the legacy team-root
// `task-history.jsonl`, because readers merge legacy rows before `logs/task-history.jsonl`. A legacy-only row
// left untouched keeps `patchTaskHistoryWorktreeStatus` returning false, so merge markers are retained forever
// and dependent tasks stay blocked on `dependsOn: merged`.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { freshProject } from "../helpers/fixture.js";
import {
	patchTaskHistoryWorktreeStatus,
	readTaskHistoryAll,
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

const readRows = (file: string): TaskHistoryRecord[] =>
	readFileSync(file, "utf8")
		.split(/\r?\n/)
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as TaskHistoryRecord);

it("legacy task history: patching a legacy-only row writes mergedAt to the legacy file and readTaskHistoryAll sees it", () => {
	const { paths } = freshProject("task-history-legacy-patch");
	const legacyFile = join(paths.root, "task-history.jsonl");
	writeFileSync(legacyFile, render([record("t-legacy-only")]), "utf8");

	const updated = patchTaskHistoryWorktreeStatus(paths, "t-legacy-only", { mergedAt: 5000 });

	expect(updated, "patching a legacy-only row must report updated=true").toBe(true);
	const rows = readTaskHistoryAll(paths);
	expect(rows.map((row) => row.taskId)).toEqual(["t-legacy-only"]);
	expect(rows[0]!.mergedAt, "readTaskHistoryAll must expose the patched mergedAt").toBe(5000);
	expect(readRows(legacyFile)[0]!.mergedAt, "the legacy file itself must hold mergedAt").toBe(5000);
	expect(existsSync(paths.taskHistory), "patching a legacy row must not create an empty current history file").toBe(false);
});

it("legacy task history: patching updates matching rows in both files under one lock and leaves unrelated rows intact", () => {
	const { paths } = freshProject("task-history-legacy-patch-both");
	const legacyFile = join(paths.root, "task-history.jsonl");
	writeFileSync(
		legacyFile,
		render([
			record("t-other", { createdAt: 1, finishedAt: 2 }),
			record("t-shared", { createdAt: 3, finishedAt: 4, droppedUnmergedAt: 50 }),
		]),
		"utf8",
	);
	writeFileSync(
		paths.taskHistory,
		render([
			record("t-shared", { createdAt: 3, finishedAt: 4 }),
			record("t-current-only", { createdAt: 5, finishedAt: 6 }),
		]),
		"utf8",
	);

	const updated = patchTaskHistoryWorktreeStatus(paths, "t-shared", { mergedAt: 9000 });

	expect(updated, "patching a duplicated legacy+current row must report updated=true").toBe(true);
	const legacyRows = readRows(legacyFile);
	expect(legacyRows.map((row) => row.taskId)).toEqual(["t-other", "t-shared"]);
	expect(legacyRows[0]!.mergedAt, "unrelated legacy rows must stay untouched").toBeUndefined();
	expect(legacyRows[1]!.mergedAt).toBe(9000);
	expect("droppedUnmergedAt" in legacyRows[1]!, "mergedAt must clear the stale droppedUnmergedAt marker").toBe(false);
	const currentRows = readRows(paths.taskHistory);
	expect(currentRows[0]!.mergedAt, "the current-file copy must also be patched").toBe(9000);
	expect(currentRows[1]!.mergedAt, "unrelated current rows must stay untouched").toBeUndefined();
	const shared = readTaskHistoryAll(paths).filter((row) => row.taskId === "t-shared");
	expect(shared).toHaveLength(2);
	expect(
		shared.every((row) => row.mergedAt === 9000),
		"every merged copy visible to readers must carry mergedAt",
	).toBe(true);

	expect(
		patchTaskHistoryWorktreeStatus(paths, "t-current-only", { droppedUnmergedAt: 9200 }),
		"a current-only row must still patch as before",
	).toBe(true);
	expect(
		readTaskHistoryAll(paths).find((row) => row.taskId === "t-current-only")?.droppedUnmergedAt,
	).toBe(9200);
});

it("legacy task history: dismissed findings patch a legacy-only row and a missing task reports false", () => {
	const { paths } = freshProject("task-history-legacy-patch-dismissed");
	const legacyFile = join(paths.root, "task-history.jsonl");
	writeFileSync(legacyFile, render([record("t-legacy")]), "utf8");

	expect(
		patchTaskHistoryWorktreeStatus(paths, "t-missing", { mergedAt: 1234 }),
		"a task absent from both history files must report false",
	).toBe(false);
	expect(readRows(legacyFile)[0]!.mergedAt).toBeUndefined();

	expect(
		patchTaskHistoryWorktreeStatus(paths, "t-legacy", {
			dismissedFindings: [{ ref: "#1", reason: "not reproducible", at: 7000 }],
		}),
	).toBe(true);
	expect(readTaskHistoryAll(paths).find((row) => row.taskId === "t-legacy")?.dismissedFindings).toEqual([
		{ ref: "#1", reason: "not reproducible", at: 7000 },
	]);
	expect(readRows(legacyFile)[0]!.dismissedFindings).toEqual([
		{ ref: "#1", reason: "not reproducible", at: 7000 },
	]);
});
