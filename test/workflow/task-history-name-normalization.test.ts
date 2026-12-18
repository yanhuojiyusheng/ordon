// Regression: legacy task-history rows with padded identity fields (`taskId`/`assigner`/`target`/`department`)
// must normalize to their trimmed form on both read and write, otherwise trimmed lookups such as
// `patchTaskHistoryWorktreeStatus(taskId.trim())` miss the row and queries/matches disagree.
import { readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
	appendTaskHistory,
	patchTaskHistoryWorktreeStatus,
	readTaskHistory,
	readTaskHistoryAll,
	type TaskHistoryRecord,
} from "../../src/workflow/task-history.js";
import { freshProject } from "../helpers/fixture.js";

const record = (taskId: string, overrides: Partial<TaskHistoryRecord> = {}): TaskHistoryRecord => ({
	version: 1,
	taskId,
	assigner: "boss",
	assignerLabel: "Boss",
	target: "w1",
	targetLabel: "Worker One",
	department: "core",
	text: `body of ${taskId}`,
	outcome: "done",
	createdAt: 1000,
	finishedAt: 2000,
	durationMs: 1000,
	closedBy: "boss",
	closedByLabel: "Boss",
	...overrides,
});

const render = (records: TaskHistoryRecord[]): string =>
	`${records.map((r) => JSON.stringify(r)).join("\n")}\n`;

const readRows = (file: string): TaskHistoryRecord[] =>
	readFileSync(file, "utf8")
		.split(/\r?\n/)
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as TaskHistoryRecord);

it("task history names: readTaskHistory trims padded identity fields and keeps label display semantics", () => {
	const { paths } = freshProject("task-history-name-read");
	writeFileSync(
		paths.taskHistory,
		render([
			record("  t-padded  ", {
				assigner: "  boss  ",
				assignerLabel: "  Boss Label  ",
				target: "  w1  ",
				targetLabel: "Worker Label",
				department: "  core  ",
			}),
			record("  t-fallback  ", {
				assigner: "  boss  ",
				assignerLabel: "",
				target: "  w2  ",
				targetLabel: "   ",
				department: "  ops  ",
			}),
		]),
		"utf8",
	);

	const rows = readTaskHistory(paths);
	expect(rows).toHaveLength(2);
	expect(rows[0]).toMatchObject({
		taskId: "t-padded",
		assigner: "boss",
		assignerLabel: "  Boss Label  ",
		target: "w1",
		targetLabel: "Worker Label",
		department: "core",
	});
	expect(rows[1]).toMatchObject({
		taskId: "t-fallback",
		assigner: "boss",
		assignerLabel: "boss",
		target: "w2",
		targetLabel: "w2",
		department: "ops",
	});
});

it("task history names: patchTaskHistoryWorktreeStatus matches and rewrites a padded taskId row", () => {
	const { paths } = freshProject("task-history-name-patch");
	writeFileSync(
		paths.taskHistory,
		render([
			record("  t-padded  ", {
				assigner: "  boss  ",
				target: "  w1  ",
				department: "  core  ",
			}),
			record(" t-other "),
		]),
		"utf8",
	);

	const updated = patchTaskHistoryWorktreeStatus(paths, " t-padded ", { mergedAt: 5000 });

	expect(updated, "padded taskId row must match the trimmed query").toBe(true);
	const rawRows = readRows(paths.taskHistory);
	expect(rawRows[0]).toMatchObject({
		taskId: "t-padded",
		assigner: "boss",
		target: "w1",
		department: "core",
		mergedAt: 5000,
	});
	expect(rawRows[1]!.mergedAt, "unrelated padded row stays untouched").toBeUndefined();
	const rows = readTaskHistoryAll(paths);
	expect(rows.find((row) => row.taskId === "t-padded")?.mergedAt).toBe(5000);
});

it("task history names: appendTaskHistory trims padded identity fields while preserving existing parent trim logic", () => {
	const { paths } = freshProject("task-history-name-write");
	appendTaskHistory(
		paths,
		record("  t-written  ", {
			assigner: "  boss  ",
			assignerLabel: "   ",
			target: "  w1  ",
			targetLabel: "Worker Label",
			department: "  core  ",
			parentTaskId: "  t-parent  ",
			rootTaskId: "  t-root  ",
		}),
	);

	const [row] = readRows(paths.taskHistory);
	expect(row).toMatchObject({
		taskId: "t-written",
		assigner: "boss",
		assignerLabel: "boss",
		target: "w1",
		targetLabel: "Worker Label",
		department: "core",
		parentTaskId: "t-parent",
		rootTaskId: "t-root",
	});
	const [read] = readTaskHistory(paths);
	expect(read).toMatchObject({
		taskId: "t-written",
		assigner: "boss",
		target: "w1",
		department: "core",
	});
});
