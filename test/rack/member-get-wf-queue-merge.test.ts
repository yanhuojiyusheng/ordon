/**
 * Regression test (Bella F1): a manager's member-side `get_wf({ section: "ready" | "decisions" })` must keep the
 * delegated task-level queue even while that manager owns a running/blocked/awaiting workflow. The old code returned
 * `workflowBlock || taskQueue`, so any owned in-flight workflow discarded the whole task queue; the host-side `get_wf`
 * was already fixed the same way (task queue body first, workflow summary after it, one section header).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { freshProject } from "../helpers/fixture.ts";

const NOW = 1_700_000_000_000;

function writeTeam(root: string): void {
	writeFileSync(
		join(root, "team.json"),
		JSON.stringify({
			members: {
				m1: { name: "m1", codename: "Mia", role: "manager", department: "eng", generation: 1 },
				w1: { name: "w1", codename: "Ada", role: "worker", department: "eng", generation: 1 },
			},
			departments: [{ name: "eng", manager: "m1" }],
		}),
		"utf8",
	);
}

function writeDelegatedLedger(root: string): void {
	writeFileSync(
		join(root, "tasks.json"),
		JSON.stringify({
			version: 2,
			tasks: [
				{
					taskId: "t-delegated",
					target: "w1",
					assigner: "m1",
					assignerLabel: "Mia",
					assignerDepartment: "eng",
					title: "delegated fix",
					text: "Fix the delegated task",
					state: "pending_review",
					reportedDone: true,
					deliverableVersion: 1,
					reportPath: "/tmp/delegated.md",
					createdAt: 1000,
				},
			],
		}),
		"utf8",
	);
}

function workflowRecord(id: string, owner: string, status: string): Record<string, unknown> {
	return {
		version: 3,
		id,
		owner,
		ownerDepartment: "eng",
		round: 1,
		reworkCount: 0,
		contributors: [],
		entryNodes: ["impl"],
		outputNodes: ["impl"],
		status,
		nodes: {
			impl: {
				id: "impl",
				kind: "agent",
				state: status === "running" ? "running" : "done",
				pipe: "summary",
				target: "w1",
				title: "Impl",
				activations: 1,
				updatedAt: NOW,
			},
		},
		nodeOrder: ["impl"],
		edges: [],
		edgeStates: {},
		edgeSeq: 0,
		activitySeq: 0,
		createdAt: NOW,
		roundStartedAt: NOW,
		updatedAt: NOW,
	};
}

it("member get_wf ready/decisions keeps the delegated task queue alongside an owned running workflow", () => {
	const { paths } = freshProject("member-get-wf-queue-merge");
	mkdirSync(paths.root, { recursive: true });
	writeTeam(paths.root);
	writeDelegatedLedger(paths.root);
	writeFileSync(
		join(paths.root, "workflows.json"),
		JSON.stringify({ version: 3, workflows: { "wf-aaaa": workflowRecord("wf-aaaa", "m1", "running") } }),
		"utf8",
	);

	const ready = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "ready");
	expect(ready.match(/\[READY\]/g)?.length, "single [READY] header").toBe(1);
	expect(ready, ready).toContain("ACCEPT (1)");
	expect(ready, ready).toContain("t-delegated");
	expect(ready, ready).toContain("IN PROGRESS (1): wf-aaaa");
	expect(ready.indexOf("t-delegated"), "task queue body comes before the workflow summary").toBeLessThan(
		ready.indexOf("wf-aaaa"),
	);

	const decisions = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "decisions");
	expect(decisions.match(/\[DECISIONS\]/g)?.length, "single [DECISIONS] header").toBe(1);
	expect(decisions, decisions).toContain("MERGE READY (1)");
	expect(decisions, decisions).toContain("t-delegated");
	expect(decisions, decisions).toContain("IN PROGRESS (1): wf-aaaa");
	expect(decisions.indexOf("t-delegated"), "task queue body comes before the workflow summary").toBeLessThan(
		decisions.indexOf("wf-aaaa"),
	);
});

it("member get_wf keeps workflow blocks and task rows when both an awaiting workflow and delegated rows exist", () => {
	const { paths } = freshProject("member-get-wf-queue-merge-both");
	mkdirSync(paths.root, { recursive: true });
	writeTeam(paths.root);
	writeDelegatedLedger(paths.root);
	writeFileSync(
		join(paths.root, "workflows.json"),
		JSON.stringify({
			version: 3,
			workflows: {
				"wf-aaaa": workflowRecord("wf-aaaa", "m1", "running"),
				"wf-bbbb": workflowRecord("wf-bbbb", "m1", "awaiting_settlement"),
			},
		}),
		"utf8",
	);

	const decisions = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "decisions");
	expect(decisions).toContain("MERGE READY (1)\n  t-delegated  w1");
	expect(decisions).toContain("AWAITING SETTLEMENT (1)");
	expect(decisions).toContain("wf-bbbb");
	expect(decisions).not.toContain('finish_wf({ wfId: "wf-bbbb", merge: true })');
	expect(decisions).toContain("IN PROGRESS (1): wf-aaaa");
	expect(decisions.match(/\[DECISIONS\]/g)?.length, "single [DECISIONS] header").toBe(1);
});

it("member get_wf keeps the untouched task-queue output when the manager owns no in-flight workflow", () => {
	const { paths } = freshProject("member-get-wf-queue-merge-none");
	mkdirSync(paths.root, { recursive: true });
	writeTeam(paths.root);
	writeDelegatedLedger(paths.root);

	const ready = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "ready");
	expect(ready.startsWith("[READY]\nACCEPT (1)"), ready).toBe(true);
	expect(ready).not.toContain("IN PROGRESS");
	const decisions = readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "decisions");
	expect(decisions.startsWith("[DECISIONS]\nMERGE READY (1)"), decisions).toBe(true);
	expect(decisions).not.toContain("wf-");

	// Leaf worker and an empty task queue keep their existing standalone text.
	expect(readMemberTasksFromDisk(paths.root, "w1", "worker", undefined, 1, "ready")).toBe(
		"[READY]\n(no tasks awaiting acceptance or blocked)",
	);
});

it("member get_wf renders the empty-queue placeholder alongside an owned running workflow", () => {
	const { paths } = freshProject("member-get-wf-queue-merge-empty");
	mkdirSync(paths.root, { recursive: true });
	writeTeam(paths.root);
	writeFileSync(
		join(paths.root, "workflows.json"),
		JSON.stringify({ version: 3, workflows: { "wf-aaaa": workflowRecord("wf-aaaa", "m1", "running") } }),
		"utf8",
	);

	expect(readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "ready")).toBe(
		"[READY]\n(no tasks awaiting acceptance or blocked)\n\nIN PROGRESS (1): wf-aaaa",
	);
});
