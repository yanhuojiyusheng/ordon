/**
 * Regression test: legacy task-history.jsonl rows may carry padded taskId values (e.g. " t-parent ").
 * `findParentInHistory` in the rack subprocess compared raw taskId without trimming (unlike the foreground
 * task-history reader), so a padded historical parent record was never found: child task detail lost its
 * "Parent task" title and get_task({ taskId: parentId }) reported not-found instead of the finished parent.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { ensureDirs } from "../../src/team/team.ts";

const PARENT = {
	taskId: "t-parent",
	target: "w9",
	assigner: "boss",
	assignerLabel: "boss",
	title: "History parent plan",
	text: "Coordinate history parent lookup refactor",
	outcome: "done",
	summary: "Parent coordination closed",
};
const CHILD = {
	taskId: "t-child",
	assigner: "boss",
	assignerLabel: "boss",
	target: "w1",
	parentTaskId: "t-parent",
	state: "active",
	title: "Child follow-up",
	text: "Implement the child task relying on the historical parent",
};

function buildLedgerDir(tag: string, historyTaskId: string): { root: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), `steward-history-parent-${tag}-`));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [CHILD] }), "utf8");
	mkdirSync(join(paths.root, "logs"), { recursive: true });
	writeFileSync(
		join(paths.root, "logs", "task-history.jsonl"),
		`${JSON.stringify({ ...PARENT, taskId: historyTaskId })}\n`,
		"utf8",
	);
	return { root: paths.root, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

it("findParentInHistory trims padded legacy history taskId for parent detail and child Parent task title", () => {
	const padded = buildLedgerDir("padded", " t-parent ");
	const canonical = buildLedgerDir("canonical", "t-parent");
	try {
		const paddedParentDetail = readMemberTasksFromDisk(padded.root, "w1", "worker", "t-parent");
		const canonicalParentDetail = readMemberTasksFromDisk(canonical.root, "w1", "worker", "t-parent");
		expect(paddedParentDetail).toContain("[PARENT TASK t-parent]");
		expect(paddedParentDetail).toContain("finished done");
		expect(paddedParentDetail).toContain("Title: History parent plan");
		expect(paddedParentDetail).toContain("Parent coordination closed");
		expect(paddedParentDetail).not.toContain("No unclosed tasks you can view");
		expect(paddedParentDetail).toBe(canonicalParentDetail);

		const paddedChildDetail = readMemberTasksFromDisk(padded.root, "w1", "worker", "t-child");
		const canonicalChildDetail = readMemberTasksFromDisk(canonical.root, "w1", "worker", "t-child");
		expect(paddedChildDetail).toContain("Parent task: t-parent · History parent plan");
		expect(paddedChildDetail).toBe(canonicalChildDetail);
	} finally {
		padded.cleanup();
		canonical.cleanup();
	}
});
