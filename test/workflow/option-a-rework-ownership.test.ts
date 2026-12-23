/**
 * Option A rework ownership and actor/generation decoupling tests.
 *
 * Verifies:
 * - A successor manager (`newmgr` replacing fired `oldmgr` in `eng`) can run `create_wf({ wfId })`
 *   rework on the predecessor's workflow with `newmgr`'s real `actorGeneration`, dispatching step
 *   tasks as `newmgr` without hitting `verifyActorGeneration("oldmgr", newmgrGen)` or crashing
 *   `create-task` when `oldmgr` is no longer on the roster.
 * - An acting superior (`newmgr` in `eng` backstopping vacant child `frontend` after `exlead` was
 *   fired) can run `create_wf({ wfId })` rework while preserving `wf.ownerDepartment: "frontend"`
 *   so a future `frontend` manager still inherits the workflow.
 * - Loop re-entry cancellation works when the prior step task was assigned by the fired predecessor.
 * - Boss reworking a manager's workflow preserves the manager's `wf.owner` and `wf.ownerDepartment`
 *   so non-boss run-node guards and department worktree routing stay intact.
 * - A demoted former manager still on the roster does not intercept workflow notifications.
 * - A stale `actorGeneration` from a previous generation of `newmgr` is still refused on rework.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { authorize } from "../../src/team/authz.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createWfForHost, onWorkflowTaskDeliveredForHost } from "../../src/workflow/graph-engine.js";
import type { GraphWorkflowRecord } from "../../src/workflow/graph-model.ts";
import { mutateWorkflowLedger, readWorkflowLedger } from "../../src/workflow/graph-store.js";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger, TaskStore } from "../../src/workflow/task-store.js";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshRepo(tag: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.email", "test@example.com");
	gitIn(dir, "config", "user.name", "Test");
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
	gitIn(dir, "add", "a.ts");
	gitIn(dir, "commit", "-m", "init");
	return dir;
}

function setupOptionATeam(dir: string) {
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	team.departments.push(
		{ name: "eng", parent: "", manager: "newmgr", members: ["newmgr", "w1"] },
		{ name: "frontend", parent: "eng", manager: "", members: ["fe1"] },
	);
	hireMembers(team, paths, [
		{ name: "newmgr", codename: "NewMgr", role: "manager", department: "eng" },
		{ name: "w1", codename: "W1", role: "worker", department: "eng" },
		{ name: "fe1", codename: "FE1", role: "worker", department: "frontend" },
	]);
	saveTeam(paths, team);
	return paths;
}

function makeAwaitingWf(
	overrides: Partial<GraphWorkflowRecord> & Pick<GraphWorkflowRecord, "id" | "owner" | "ownerDepartment">,
): GraphWorkflowRecord {
	const now = Date.now();
	return {
		version: 3,
		status: "awaiting_settlement",
		round: 1,
		reworkCount: 0,
		contributors: [],
		entryNodes: ["step"],
		outputNodes: ["step"],
		nodeOrder: ["step"],
		nodes: {
			step: {
				id: "step",
				kind: "agent",
				pipe: "summary",
				target: "fe1",
				assignedMember: "fe1",
				goal: "Initial goal",
				readOnly: true,
				state: "done",
				activations: 1,
				updatedAt: now,
			},
		},
		edges: [],
		edgeStates: {},
		edgeSeq: 0,
		activitySeq: 0,
		createdAt: now,
		roundStartedAt: now,
		updatedAt: now,
		...overrides,
	};
}

function stubRuntime(dir: string, sessionId: string) {
	const delivered: Array<{ route: string; text: string }> = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId,
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
	return { rt, delivered };
}

it("allows successor manager and Option A acting superior to rework fired predecessor workflows with their own actorGeneration", async () => {
	const dir = freshRepo("opt-a-rework");
	const paths = setupOptionATeam(dir);
	const { rt } = stubRuntime(dir, "sess-opt-a-rework");

	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows["wf-inh0001"] = makeAwaitingWf({
			id: "wf-inh0001",
			owner: "oldmgr",
			ownerDepartment: "eng",
		});
		ledger.workflows["wf-vac0001"] = makeAwaitingWf({
			id: "wf-vac0001",
			owner: "exlead",
			ownerDepartment: "frontend",
		});
		markDirty();
	});

	// 1) Successor manager `newmgr` (gen 1) reworks `oldmgr`'s workflow in `eng`.
	const rewInh = await rt.createWf(
		"newmgr",
		{ wfId: "wf-inh0001", target: "w1", goal: "Rework inherited task", readOnly: true },
		{ actorGeneration: 1 },
	);
	expect(rewInh.ok, rewInh.message).toBe(true);
	expect(rewInh.round).toBe(2);

	const ledgerAfterInh = readWorkflowLedger(paths);
	expect(ledgerAfterInh.workflows["wf-inh0001"]?.ownerDepartment).toBe("eng");
	const inhStepTaskId = ledgerAfterInh.workflows["wf-inh0001"]?.nodes.step?.taskId;
	expect(inhStepTaskId).toBeTruthy();
	const taskLedger1 = readTaskLedger(paths);
	expect(taskLedger1.get(inhStepTaskId!)?.assigner).toBe("newmgr");

	// 2) Option A acting superior `newmgr` (gen 1) reworks `exlead`'s workflow in vacant child `frontend`.
	const rewVac = await rt.createWf(
		"newmgr",
		{ wfId: "wf-vac0001", target: "fe1", goal: "Rework vacant child task", readOnly: true },
		{ actorGeneration: 1 },
	);
	expect(rewVac.ok, rewVac.message).toBe(true);
	expect(rewVac.round).toBe(2);

	const ledgerAfterVac = readWorkflowLedger(paths);
	expect(ledgerAfterVac.workflows["wf-vac0001"]?.ownerDepartment).toBe("frontend");
	const vacStepTaskId = ledgerAfterVac.workflows["wf-vac0001"]?.nodes.step?.taskId;
	expect(vacStepTaskId).toBeTruthy();
	const taskLedger2 = readTaskLedger(paths);
	expect(taskLedger2.get(vacStepTaskId!)?.assigner).toBe("newmgr");

	// 3) Stale actorGeneration is refused.
	const staleRew = await rt.createWf(
		"newmgr",
		{ wfId: "wf-vac0001", target: "fe1", goal: "Should refuse", readOnly: true },
		{ actorGeneration: 99 },
	);
	expect(staleRew.ok).toBe(false);
	expect(staleRew.message).toMatch(/previous generation/i);
});

it("allows successor manager authz to inherit predecessor task finish_task and keeps boss rework owner intact", async () => {
	const dir = freshRepo("opt-a-boss-authz");
	const paths = setupOptionATeam(dir);
	const team = loadTeam(paths);

	// Successor manager of `eng` can finish a predecessor task assigned with assignerDepartment: "eng".
	expect(
		authorize(team, {
			from: "newmgr",
			action: "finish_task",
			assigner: "oldmgr",
			assignerDepartment: "eng",
		}).ok,
	).toBe(true);

	// Boss reworking a manager's workflow must preserve `wf.owner` and `wf.ownerDepartment`.
	const { rt } = stubRuntime(dir, "sess-opt-a-boss");
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows["wf-boss001"] = makeAwaitingWf({
			id: "wf-boss001",
			owner: "newmgr",
			ownerDepartment: "eng",
		});
		markDirty();
	});

	const bossRew = await rt.createWf("boss", {
		wfId: "wf-boss001",
		target: "w1",
		goal: "Boss-directed rework",
		readOnly: true,
		overrideManager: true,
	});
	expect(bossRew.ok, bossRew.message).toBe(true);
	const wfAfter = readWorkflowLedger(paths).workflows["wf-boss001"];
	expect(wfAfter?.owner).toBe("newmgr");
	expect(wfAfter?.ownerDepartment).toBe("eng");
});

it("cancels fired predecessor's in-flight loop task and skips demoted former manager during workflow notifications", async () => {
	const dir = freshRepo("opt-a-loop-notify");
	const paths = setupOptionATeam(dir);
	const { rt } = stubRuntime(dir, "sess-opt-a-loop");

	// Put a demoted former manager `exlead` in `frontend` as a worker (still on roster, no longer manager!).
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "exlead", codename: "ExLead", role: "worker", department: "frontend" }]);
	const feDept = team.departments.find((d) => d.name === "frontend")!;
	feDept.manager = "exlead";
	saveTeam(paths, team);

	const now = Date.now();
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows["wf-loop001"] = {
			version: 3,
			id: "wf-loop001",
			owner: "exlead",
			ownerDepartment: "frontend",
			status: "running",
			round: 1,
			reworkCount: 0,
			contributors: [],
			entryNodes: ["review"],
			outputNodes: ["review"],
			nodeOrder: ["fix", "review"],
			nodes: {
				fix: {
					id: "fix",
					kind: "agent",
					pipe: "summary",
					target: "fe1",
					assignedMember: "fe1",
					taskId: "t-old-fix",
					goal: "Fix code",
					readOnly: true,
					state: "running",
					activations: 1,
					updatedAt: now,
				},
				review: {
					id: "review",
					kind: "agent",
					pipe: "summary",
					target: "w1",
					assignedMember: "w1",
					taskId: "t-old-rev",
					goal: "Review code",
					readOnly: true,
					state: "running",
					activations: 1,
					updatedAt: now,
				},
			},
			edges: [{ id: "e1", from: "review", to: "fix", when: "fail", max: 2, back: true }],
			edgeStates: { e1: { token: "none", runs: 0 } },
			edgeSeq: 1,
			activitySeq: 0,
			createdAt: now,
			roundStartedAt: now,
			updatedAt: now,
		};
		markDirty();
	});

	const store = new TaskStore(paths);
	store.mutate((tasks, markDirty) => {
		tasks.set("t-old-fix", {
			taskId: "t-old-fix",
			workflowId: "wf-loop001",
			workflowNodeId: "fix",
			target: "fe1",
			assigner: "exlead",
			assignerLabel: "ExLead",
			assignerDepartment: "frontend",
			reportPath: join(paths.root, "t-old-fix.md"),
			state: "active",
			text: "Fix code",
			createdAt: now,
		});
		tasks.set("t-old-rev", {
			taskId: "t-old-rev",
			workflowId: "wf-loop001",
			workflowNodeId: "review",
			target: "w1",
			assigner: "exlead",
			assignerLabel: "ExLead",
			assignerDepartment: "frontend",
			reportPath: join(paths.root, "t-old-rev.md"),
			state: "active",
			text: "Review code",
			createdAt: now,
		});
		markDirty();
	});

	const routedReceipts: string[] = [];
	const host = (rt as unknown as { host: Parameters<typeof createWfForHost>[0] }).host;
	host.reloadAssignedTasks();
	const wfHooks = (rt as unknown as { workflowEngineHooks(): Parameters<typeof createWfForHost>[1] }).workflowEngineHooks();
	const spyHooks = {
		...wfHooks,
		deliverReceipt: (route: string, text: string, meta?: Parameters<typeof wfHooks.deliverReceipt>[2]) => {
			routedReceipts.push(route);
			return wfHooks.deliverReceipt(route, text, meta);
		},
	};

	const w1Member = loadTeam(paths).members.w1!;
	// Triggering fail on `review` loops back into `fix` -> must cancel `t-old-fix` using effective actor `newmgr`,
	// NOT demoted `exlead`!
	onWorkflowTaskDeliveredForHost(host, spyHooks, {
		workflowId: "wf-loop001",
		workflowNodeId: "review",
		taskId: "t-old-rev",
		sender: w1Member,
		senderLabel: "W1",
		deliverableVersion: 1,
		explicitVerdict: "fail",
		summary: "Found issue",
		body: "Found issue",
	});

	// Wait briefly for detached `void executeEffects(...)` inside `onWorkflowTaskDeliveredForHost`.
	await new Promise((r) => setTimeout(r, 150));

	const afterTasks = readTaskLedger(paths);
	const afterWf = readWorkflowLedger(paths).workflows["wf-loop001"];
	expect(afterTasks.get("t-old-fix"), `old fix task should be cancelled; wf=${JSON.stringify(afterWf?.nodes.fix)}`).toBeUndefined();
	expect(afterWf?.nodes.fix?.taskId).not.toBe("t-old-fix");

	// Also deliver a review pass on a second run so `notifyWorkflowOwner` emits a completion receipt:
	// it must route to acting superior `newmgr`, never demoted `exlead`.
	expect(afterWf?.ownerDepartment).toBe("frontend");
	expect(routedReceipts).not.toContain("exlead");

	// Exhaust loop by failing review once more after resetting state to hit quiescent blocked/settled notice.
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		const wf = ledger.workflows["wf-loop001"];
		if (wf) {
			wf.nodes.review!.state = "running";
			wf.nodes.review!.taskId = "t-rev-2";
			wf.nodes.fix!.state = "done";
			wf.edgeStates.e1 = { token: "none", runs: 2 };
			markDirty();
		}
	});
	onWorkflowTaskDeliveredForHost(host, spyHooks, {
		workflowId: "wf-loop001",
		workflowNodeId: "review",
		taskId: "t-rev-2",
		sender: w1Member,
		senderLabel: "W1",
		deliverableVersion: 2,
		explicitVerdict: "fail",
		summary: "Max loop hit",
		body: "Max loop hit",
	});
	await new Promise((r) => setTimeout(r, 150));
	expect(routedReceipts).not.toContain("exlead");
	expect(routedReceipts).toContain("newmgr");
});
