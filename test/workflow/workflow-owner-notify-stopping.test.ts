import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import {
	onWorkflowTaskDeliveredForHost,
	type WorkflowEngineHooks,
} from "../../src/workflow/graph-engine.js";
import type { GraphWorkflowRecord } from "../../src/workflow/graph-model.ts";
import { mutateWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { RuntimeHost } from "../../src/workflow/runtime-types.js";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeRuntime(tag: string) {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.email", "test@example.com");
	gitIn(dir, "config", "user.name", "Test");
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
	gitIn(dir, "add", "a.ts");
	gitIn(dir, "commit", "-m", "init");

	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	team.departments.push(
		{ name: "eng", parent: "", manager: "pmgr", members: ["pmgr"] },
		{ name: "dev", parent: "eng", manager: "lead", members: ["lead", "w1"] },
	);
	hireMembers(team, paths, [
		{ name: "pmgr", codename: "PMgr", role: "manager", department: "eng" },
		{ name: "lead", codename: "Lead", role: "manager", department: "dev" },
		{ name: "w1", codename: "W1", role: "worker", department: "dev" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: `sess-${tag}`,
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

	const host = (rt as unknown as { host: RuntimeHost }).host;
	host.reloadAssignedTasks();
	const hooks = (rt as unknown as { workflowEngineHooks(): WorkflowEngineHooks }).workflowEngineHooks();
	const routedReceipts: string[] = [];
	const bossMessages: string[] = [];
	const spyHooks: WorkflowEngineHooks = {
		...hooks,
		deliverReceipt: (route, text, meta) => {
			routedReceipts.push(route);
			return hooks.deliverReceipt(route, text, meta);
		},
		announceToBoss: (text, urgent, meta) => {
			bossMessages.push(text);
			return hooks.announceToBoss(text, urgent, meta);
		},
	};
	return { dir, paths, rt, host, spyHooks, routedReceipts, bossMessages };
}

function seedRunningWorkflow(
	paths: ReturnType<typeof stewardPaths>,
	input: { id: string; owner: string; ownerDepartment: string },
): void {
	const now = Date.now();
	const wf: GraphWorkflowRecord = {
		version: 3,
		id: input.id,
		owner: input.owner,
		ownerDepartment: input.ownerDepartment,
		status: "running",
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
				target: "w1",
				assignedMember: "w1",
				taskId: `t-${input.id}`,
				goal: "Audit",
				readOnly: true,
				state: "running",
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
	};
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows[input.id] = wf;
		markDirty();
	});
}

function completeWorkflowStep(
	h: ReturnType<typeof makeRuntime>,
	input: { id: string; owner: string; ownerDepartment: string },
): void {
	seedRunningWorkflow(h.paths, input);
	h.host.reloadAssignedTasks();
	const sender = loadTeam(h.paths).members.w1!;
	onWorkflowTaskDeliveredForHost(h.host, h.spyHooks, {
		workflowId: input.id,
		workflowNodeId: "step",
		taskId: `t-${input.id}`,
		sender,
		senderLabel: "W1",
		deliverableVersion: 1,
		summary: `Completed ${input.id}`,
		body: `Completed ${input.id}`,
	});
}

it("routes a stopping owner's workflow notice to its non-boss acting superior instead of the stopping owner", async () => {
	const h = makeRuntime("wf-notify-stopping-parent");
	h.host.stoppingMembers.add("lead");
	completeWorkflowStep(h, { id: "wf-stop-child1", owner: "lead", ownerDepartment: "dev" });
	await new Promise((resolve) => setTimeout(resolve, 150));
	h.host.stoppingMembers.delete("lead");

	expect(h.routedReceipts).toContain("pmgr");
	expect(h.routedReceipts).not.toContain("lead");
});

it("falls back to boss when a stopping owner has no non-boss acting superior", async () => {
	const h = makeRuntime("wf-notify-stopping-boss");
	h.host.stoppingMembers.add("pmgr");
	completeWorkflowStep(h, { id: "wf-stop-root1", owner: "pmgr", ownerDepartment: "eng" });
	await new Promise((resolve) => setTimeout(resolve, 150));
	h.host.stoppingMembers.delete("pmgr");

	expect(h.bossMessages.some((text) => text.includes("wf-stop-root1"))).toBe(true);
	expect(h.routedReceipts).not.toContain("pmgr");
});
