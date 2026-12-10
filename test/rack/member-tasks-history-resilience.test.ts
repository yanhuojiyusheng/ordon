import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs } from "../../src/team/team.ts";

/**
 * `findParentInHistory`'s history-log scan must tolerate line by line:
 * when `task-history.jsonl` holds a truncated or half-written bad JSON line at the end or in the middle (common at a crash site),
 * only that line's evidence may be dropped — a closed parent task's lookup and its own detail's "supervisor task" title must never vanish wholesale.
 */
const PARENT = {
	taskId: "t-parent",
	target: "m_fix",
	assigner: "boss",
	assignerLabel: "boss",
	title: "Cache refactor plan",
	text: "Coordinate cache eviction refactor and complete unit-test verification",
	outcome: "done",
	summary: "Coordination phase closed",
};
const CHILD = {
	taskId: "t-child",
	assigner: "boss",
	assignerLabel: "boss",
	target: "w1",
	parentTaskId: "t-parent",
	state: "active",
	title: "Sharded LRU eviction",
	text: "Implement segmented-lock LRU eviction and concurrency tests",
};

/** Build a minimal team directory with only the ledger and the history log (without team.json the authorization helpers fall back to an empty set). */
function buildLedgerDir(historyLines: readonly string[]): { root: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "steward-history-resilience-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [CHILD] }), "utf8");
	mkdirSync(join(paths.root, "logs"), { recursive: true });
	writeFileSync(join(paths.root, "logs", "task-history.jsonl"), `${historyLines.join("\n")}\n`, "utf8");
	return { root: paths.root, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

it("member-tasks: a truncated bad line at the end of the history log still yields the valid parent task and title", () => {
	const { root, cleanup } = buildLedgerDir([
		JSON.stringify(PARENT),
		// Simulate a half-written crash: the whole line's JSON is incomplete (truncated at the end).
		'{"taskId":"t-half","title":"half-written record',
	]);
	try {
		const ownDetail = readMemberTasksFromDisk(root, "w1", "worker", "t-child");
		expect(
			ownDetail.includes(`Parent task: ${PARENT.taskId} · ${PARENT.title}`),
			`a bad last line must not hide the valid parent task title (actual receipt:\n${ownDetail})`,
		).toBeTruthy();
		const parentDetail = readMemberTasksFromDisk(root, "w1", "worker", PARENT.taskId);
		expect(
			parentDetail.includes(`[PARENT TASK ${PARENT.taskId}]`) &&
				parentDetail.includes("finished done") &&
				parentDetail.includes(PARENT.summary),
			`a bad last line must not block get_task(parentId) from hitting the historical parent task (actual receipt:\n${parentDetail})`,
		).toBeTruthy();
	} finally {
		cleanup();
	}
});

it("member-tasks: a bad line in the middle of the history log does not stop the reverse scan from reaching the valid parent task", () => {
	const { root, cleanup } = buildLedgerDir([
		JSON.stringify(PARENT),
		"not-json-at-all{{{",
		// Another valid record sits at the end (reverse scanning meets it first, then crosses the bad line to read the parent task).
		JSON.stringify({ ...PARENT, taskId: "t-later", title: "a later closure" }),
	]);
	try {
		const parentDetail = readMemberTasksFromDisk(root, "w1", "worker", PARENT.taskId);
		expect(
			parentDetail.includes(`[PARENT TASK ${PARENT.taskId}]`) && parentDetail.includes("finished done"),
			`a bad line in the middle must not block a historical parent task lookup (actual receipt:\n${parentDetail})`,
		).toBeTruthy();
		const laterDetail = readMemberTasksFromDisk(root, "w1", "worker", "t-later");
		expect(laterDetail.includes("No unclosed tasks you can view"), "a non-direct parent task (no task of its own has it as parent) must not be readable here").toBeTruthy();
	} finally {
		cleanup();
	}
});
