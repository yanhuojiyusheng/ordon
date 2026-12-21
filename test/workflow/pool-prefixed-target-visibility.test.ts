/**
 * Regression for S6 canonical `pool:<name>` targets: workflow nodes keep the explicit `pool:` prefix, so
 * every consumer that used to compare `node.target` against a bare pool name or member name must resolve the
 * prefix too. Covers the temporary-pool sweep guard (`poolInLiveWorkflow`), member-side `get_task` workflow
 * visibility, and foreground `get_wf` participant visibility.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import { alignPools, poolBy } from "../../src/team/pool.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { mutateWorkflowLedger } from "../../src/workflow/graph-store.ts";
import type { AssignedTaskRecord, RuntimeHost } from "../../src/workflow/runtime-types.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import {
	type PoolSchedulerHooks,
	sweepTemporaryPoolsForHost,
} from "../../src/workflow/tasks/pool-scheduler.ts";

const tmpDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(async () => {
	for (const rt of runtimes.splice(0)) {
		try {
			await rt.stopAndWait();
		} catch {
			// best effort
		}
	}
	for (const dir of tmpDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function initDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
}

function writeLiveWorkflowWithPoolNode(paths: ReturnType<typeof stewardPaths>, wfId: string, target: string): void {
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		const now = Date.now();
		ledger.workflows[wfId] = {
			version: 3,
			id: wfId,
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: [],
			entryNodes: ["step"],
			outputNodes: ["step"],
			status: "running",
			nodes: {
				step: {
					id: "step",
					kind: "agent",
					state: "waiting",
					pipe: "summary",
					target,
					goal: "Queued on pool",
					activations: 1,
					updatedAt: now,
				},
			},
			nodeOrder: ["step"],
			edges: [],
			edgeStates: {},
			edgeSeq: 0,
			activitySeq: 1,
			createdAt: now,
			roundStartedAt: now,
			updatedAt: now,
		};
		markDirty();
	});
}

it("keeps a temporary pool referenced by a live workflow node with explicit pool:<name> target", async () => {
	const dir = initDir("steward-pool-prefixed-sweep-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "tw1", codename: "TW1", role: "worker", department: "" }]);
	team.pools = [
		{
			name: "temp",
			role: "worker",
			department: "",
			members: ["tw1"],
			temporary: true,
			autoReleasePending: true,
			createdAt: new Date().toISOString(),
		},
	];
	alignPools(team);
	saveTeam(paths, team);
	writeLiveWorkflowWithPoolNode(paths, "wf-pool-prefixed", "pool:temp");

	const staleTasks = new Map<string, AssignedTaskRecord>();
	let currentTeam = loadTeam(paths);
	const host = {
		paths,
		closing: false,
		stopped: false,
		assignedTasks: staleTasks,
		pending: new Map(),
		team: currentTeam,
		reload: () => {
			currentTeam = loadTeam(paths);
			return currentTeam;
		},
		worktreeList: () => [],
		runningBgTasksOf: () => [],
		onWarning: () => {},
	} as unknown as RuntimeHost;
	const hooks = {
		reloadAssignedTasks: () => staleTasks,
		fireMembers: async () => ({ ok: true, status: "admitted", message: "", members: [] }),
		onChange: () => {},
	} as unknown as PoolSchedulerHooks;

	const swept = await sweepTemporaryPoolsForHost(host, hooks);
	expect(swept.dissolved).toEqual([]);
	expect(poolBy(loadTeam(paths), "temp")).toBeDefined();
});

it("shows a pool:<name> workflow to its pool members via member get_task and foreground get_wf", async () => {
	const dir = initDir("steward-pool-prefixed-visibility-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "tw1", codename: "TW1", role: "worker", department: "" },
		{ name: "other", codename: "Other", role: "worker", department: "" },
	]);
	team.pools = [
		{
			name: "temp",
			role: "worker",
			department: "",
			members: ["tw1"],
			createdAt: new Date().toISOString(),
		},
	];
	alignPools(team);
	saveTeam(paths, team);
	writeLiveWorkflowWithPoolNode(paths, "wf-pool-visible", "pool:temp");

	const memberView = readMemberTasksFromDisk(paths.root, "tw1", "worker", "wf-pool-visible");
	expect(memberView).toContain("Owner: boss");
	expect(memberView).not.toContain("outside your visibility scope");
	expect(readMemberTasksFromDisk(paths.root, "tw1", "worker", "wf-pool-visible")).not.toContain(
		"No unclosed tasks you can view",
	);
	expect(readMemberTasksFromDisk(paths.root, "other", "worker", "wf-pool-visible")).toContain(
		"No unclosed tasks you can view",
	);

	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, idleCoalesceMs: 0 });
	runtimes.push(rt);
	const foregroundView = rt.getWfText("tw1", { wfId: "wf-pool-visible" });
	expect(foregroundView).toContain("Owner: boss");
	expect(foregroundView).not.toContain("outside your visibility scope");
	expect(rt.getWfText("other", { wfId: "wf-pool-visible" })).toContain("outside your visibility scope");
});
