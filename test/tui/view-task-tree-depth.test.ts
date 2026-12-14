import { expect, it } from "vitest";
import {
	buildHistoryTaskTreeRows,
	buildInflightTaskTreeRows,
} from "../../src/tui/view/task-tree.js";
import type { ViewSnapshot } from "../../src/tui/view/types.js";
import { dev } from "./_view-helpers.js";

// The old recursive walker overflows at ~2500 levels; 3000 stays above that gate while keeping ancestor copies cheap.
const DEEP_CHAIN = 3_000;

function inflightTask(taskId: string, parentTaskId?: string, createdAt = Number(taskId.slice(1))): unknown {
	return dev({
		taskId,
		target: "m1",
		targetLabel: "Member 1",
		assigner: "boss",
		assignerLabel: "Boss",
		department: "d",
		state: "active",
		title: `Task ${taskId}`,
		text: `Task body ${taskId}`,
		rootTaskId: "t0",
		createdAt,
		...(parentTaskId ? { parentTaskId } : {}),
	});
}

function deepInflightSnapshot(): ViewSnapshot {
	const tasks = Array.from({ length: DEEP_CHAIN }, (_, i) =>
		inflightTask(`t${i}`, i > 0 ? `t${i - 1}` : undefined, i),
	);
	return dev<ViewSnapshot>({ tasks, taskHistory: [], departments: [] });
}

function historyTask(taskId: string, parentTaskId?: string, createdAt = Number(taskId.slice(1))): unknown {
	return dev({
		version: 1,
		taskId,
		assigner: "boss",
		assignerLabel: "Boss",
		target: "m1",
		targetLabel: "Member 1",
		department: "d",
		title: `Task ${taskId}`,
		text: `Task body ${taskId}`,
		rootTaskId: "h0",
		outcome: "done",
		createdAt,
		finishedAt: createdAt,
		durationMs: 0,
		closedBy: "boss",
		closedByLabel: "Boss",
		summary: `Done ${taskId}`,
		...(parentTaskId ? { parentTaskId } : {}),
	});
}

function deepHistorySnapshot(): ViewSnapshot {
	const taskHistory = Array.from({ length: DEEP_CHAIN }, (_, i) =>
		historyTask(`h${i}`, i > 0 ? `h${i - 1}` : undefined, i),
	);
	return dev<ViewSnapshot>({ tasks: [], taskHistory, departments: [] });
}

it("view/inflight-task-tree: a 3000-deep parent chain keeps order, prefix and ancestors without stack overflow", () => {
	const rows = buildInflightTaskTreeRows(deepInflightSnapshot());
	const expectedIds = Array.from({ length: DEEP_CHAIN }, (_, i) => `t${i}`);
	expect(rows.map((row) => row.taskId), "the DFS order is the parent chain order").toEqual(expectedIds);
	const tail = rows[DEEP_CHAIN - 1];
	expect(tail?.depth, "the tail task keeps its real depth").toBe(DEEP_CHAIN - 1);
	expect(tail?.branchPrefix, "the deepest branch prefix is built at full width").toHaveLength(3 * (DEEP_CHAIN - 1));
	expect(tail?.branchPrefixAscii, "the ascii prefix has the same width").toHaveLength(3 * (DEEP_CHAIN - 1));
	// Every level of a single chain is a last child: exact glyphs catch an ascii/unicode prefix swap, not just its width.
	expect(tail?.branchPrefix, "the tail unicode prefix is a last-child connector").toBe(
		`${"   ".repeat(DEEP_CHAIN - 2)}└─ `,
	);
	expect(tail?.branchPrefixAscii, "the tail ascii prefix is a last-child connector").toBe(
		`${"   ".repeat(DEEP_CHAIN - 2)}\`- `,
	);
	expect(tail?.ancestors.map((a) => a.taskId), "every ancestor is retained").toEqual(
		Array.from({ length: DEEP_CHAIN - 1 }, (_, i) => `t${i}`),
	);
	expect(tail?.ancestors[DEEP_CHAIN - 2]?.title, "the nearest ancestor is the parent task").toBe(
		`Task t${DEEP_CHAIN - 2}`,
	);
});

it("view/history-task-tree: a 3000-deep history chain keeps order, prefix and ancestors without stack overflow", () => {
	const rows = buildHistoryTaskTreeRows(deepHistorySnapshot());
	const expectedIds = Array.from({ length: DEEP_CHAIN }, (_, i) => `h${i}`);
	expect(rows.map((row) => row.taskId), "the DFS order is the parent chain order").toEqual(expectedIds);
	const tail = rows[DEEP_CHAIN - 1];
	expect(tail?.depth, "the tail history task keeps its real depth").toBe(DEEP_CHAIN - 1);
	expect(tail?.branchPrefix, "the deepest history branch prefix is built at full width").toHaveLength(3 * (DEEP_CHAIN - 1));
	expect(tail?.branchPrefixAscii, "the deepest history ascii prefix is built at full width").toHaveLength(3 * (DEEP_CHAIN - 1));
	expect(tail?.branchPrefixAscii, "the history ascii prefix is a last-child connector").toBe(
		`${"   ".repeat(DEEP_CHAIN - 2)}\`- `,
	);
	expect(tail?.ancestors.map((a) => a.taskId), "every history ancestor is retained").toEqual(
		Array.from({ length: DEEP_CHAIN - 1 }, (_, i) => `h${i}`),
	);
});

it("view/task-tree-branch-prefixes: ascii and unicode connectors encode sibling and isLast state", () => {
	const snapshot = dev<ViewSnapshot>({
		tasks: [
			inflightTask("r", undefined, 0),
			inflightTask("a", "r", 1),
			inflightTask("b", "r", 2),
			inflightTask("c", "r", 3),
			inflightTask("g", "a", 4),
		],
		taskHistory: [],
		departments: [],
	});
	const rows = buildInflightTaskTreeRows(snapshot);
	expect(rows.map((row) => row.taskId), "DFS keeps the sibling order").toEqual(["r", "a", "g", "b", "c"]);
	const byId = (id: string) => rows.find((row) => row.taskId === id);
	expect(byId("r")?.branchPrefix, "a root has no connector").toBe("");
	expect(byId("r")?.branchPrefixAscii, "a root has no ascii connector").toBe("");
	expect(byId("a")?.branchPrefix, "a non-last sibling uses the unicode tee").toBe("├─ ");
	expect(byId("a")?.branchPrefixAscii, "a non-last sibling uses the ascii tee").toBe("|- ");
	expect(byId("g")?.branchPrefix, "a last child under a non-last parent keeps the vertical bar").toBe("│  └─ ");
	expect(byId("g")?.branchPrefixAscii, "a last child under a non-last parent keeps the ascii bar").toBe("|  `- ");
	expect(byId("c")?.branchPrefix, "the last sibling uses the unicode corner").toBe("└─ ");
	expect(byId("c")?.branchPrefixAscii, "the last sibling uses the ascii corner").toBe("`- ");
});

it("view/task-tree-topology: multiple roots, cycles and duplicate ids keep every task exactly once", () => {
	const multiRoot = dev<ViewSnapshot>({
		tasks: [
			inflightTask("t0", undefined, 0),
			inflightTask("t1", "t0", 1),
			inflightTask("r1", undefined, 2),
		],
		taskHistory: [],
		departments: [],
	});
	expect(buildInflightTaskTreeRows(multiRoot).map((row) => row.taskId)).toEqual(["t0", "t1", "r1"]);

	// a <-> b has no root inside the subset: both are backfilled after the real root, exactly once, and the walk terminates.
	const cycle = dev<ViewSnapshot>({
		tasks: [
			inflightTask("a", "b", 0),
			inflightTask("b", "a", 1),
			inflightTask("r", undefined, 2),
		],
		taskHistory: [],
		departments: [],
	});
	const cycleRows = buildInflightTaskTreeRows(cycle);
	expect(cycleRows.map((row) => row.taskId)).toEqual(["r", "a", "b"]);
	expect(new Set(cycleRows.map((row) => row.taskId)).size, "cycle rows are unique").toBe(3);

	const duplicate = dev<ViewSnapshot>({
		tasks: [inflightTask("dup", undefined, 0), inflightTask("dup", undefined, 0)],
		taskHistory: [],
		departments: [],
	});
	expect(buildInflightTaskTreeRows(duplicate).map((row) => row.taskId)).toEqual(["dup"]);

	const selfParent = dev<ViewSnapshot>({
		tasks: [inflightTask("self", "self", 0)],
		taskHistory: [],
		departments: [],
	});
	expect(buildInflightTaskTreeRows(selfParent).map((row) => row.taskId)).toEqual(["self"]);
});
