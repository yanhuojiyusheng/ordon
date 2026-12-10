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
	title: "统筹缓存改造并补单测",
	text: "统筹缓存淘汰改造并补齐单测验证",
	outcome: "done",
	summary: "统筹阶段已收口",
};
const CHILD = {
	taskId: "t-child",
	assigner: "boss",
	assignerLabel: "boss",
	target: "w1",
	parentTaskId: "t-parent",
	state: "active",
	title: "实现分段锁LRU淘汰",
	text: "实现分段锁 LRU 淘汰与并发测试",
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

it("member-tasks：历史日志末尾是截断坏行时，仍能命中有效父任务与标题", () => {
	const { root, cleanup } = buildLedgerDir([
		JSON.stringify(PARENT),
		// Simulate a half-written crash: the whole line's JSON is incomplete (truncated at the end).
		'{"taskId":"t-half","title":"半写记录',
	]);
	try {
		const ownDetail = readMemberTasksFromDisk(root, "w1", "worker", "t-child");
		expect(
			ownDetail.includes(`Parent task: ${PARENT.taskId} · ${PARENT.title}`),
			`末尾坏行不得遮住有效父任务标题（实际回执：\n${ownDetail}）`,
		).toBeTruthy();
		const parentDetail = readMemberTasksFromDisk(root, "w1", "worker", PARENT.taskId);
		expect(
			parentDetail.includes(`[PARENT TASK ${PARENT.taskId}]`) &&
				parentDetail.includes("finished done") &&
				parentDetail.includes(PARENT.summary),
			`末尾坏行不得阻断 get_task(parentId) 命中历史父任务（实际回执：\n${parentDetail}）`,
		).toBeTruthy();
	} finally {
		cleanup();
	}
});

it("member-tasks：历史日志中间夹着坏行时，反向扫描继续向前命中有效父任务", () => {
	const { root, cleanup } = buildLedgerDir([
		JSON.stringify(PARENT),
		"not-json-at-all{{{",
		// Another valid record sits at the end (reverse scanning meets it first, then crosses the bad line to read the parent task).
		JSON.stringify({ ...PARENT, taskId: "t-later", title: "后来的结单" }),
	]);
	try {
		const parentDetail = readMemberTasksFromDisk(root, "w1", "worker", PARENT.taskId);
		expect(
			parentDetail.includes(`[PARENT TASK ${PARENT.taskId}]`) && parentDetail.includes("finished done"),
			`中间坏行不得阻断历史父任务查询（实际回执：\n${parentDetail}）`,
		).toBeTruthy();
		const laterDetail = readMemberTasksFromDisk(root, "w1", "worker", "t-later");
		expect(laterDetail.includes("No unclosed tasks you can view"), "非直属父任务（无任何自身任务以其为 parent）不得被读到").toBeTruthy();
	} finally {
		cleanup();
	}
});
