/**
 * Host <-> Rack same-directory reconciliation test.
 *
 * Builds ONE temporary project directory combining:
 * - a sitting department (`eng`) whose new manager inherits a predecessor's `ownerDepartment` workflow,
 * - a vacant child department (`frontend`) backstopped by `eng`'s manager (Option A),
 * - a sitting child department (`backend`) with a git-backed ready delivery unit plus nested/legacy
 *   Steward state files (`.steward/`, `pkg/.pi/steward/`) that must be excluded by canonical `PROJECT_PATHS`,
 * - a member pool (`eng-pool`) with a queued task and a pool-targeted workflow,
 * - archived workflows (inherited + vacant-child), and
 * - terminal/superseded workflow step rows in `tasks.json`.
 *
 * Verifies exact structural parity between `StewardRuntime.getWfText` (Host) and
 * `readMemberTasksFromDisk` (Rack), and verifies Option A write-path ownership on
 * `updateWf` / `finishWf`.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { GraphWorkflowHistoryRecord, GraphWorkflowRecord } from "../../src/workflow/graph-model.ts";
import { appendWorkflowHistory, mutateWorkflowLedger } from "../../src/workflow/graph-store.js";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { TaskStore } from "../../src/workflow/task-store.js";
import type { GetWfJsonSnapshot } from "../../src/workflow/wf-snapshot.ts";
import { createWorktree, mergeWorktree } from "../../src/workflow/worktree.ts";
import { freshTemplateRepo, trackRuntime, } from "../helpers/fixture.ts";

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(tag: string): string {
	return freshTemplateRepo(tag, { branch: "master", files: { "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
}

function makeWf(
	overrides: Partial<GraphWorkflowRecord> & Pick<GraphWorkflowRecord, "id" | "owner" | "ownerDepartment" | "status">,
	stepOutputPath?: string,
): GraphWorkflowRecord {
	const now = Date.now();
	return {
		version: 3,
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
				goal: "Deliver step",
				readOnly: true,
				...(stepOutputPath ? { outputPath: stepOutputPath } : {}),
				state: overrides.status === "awaiting_settlement" ? "done" : "running",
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

function makeArchivedWf(
	overrides: Pick<GraphWorkflowHistoryRecord, "id" | "owner" | "ownerDepartment">,
	stepOutputPath?: string,
): GraphWorkflowHistoryRecord {
	const now = Date.now();
	return {
		version: 3,
		...overrides,
		name: `Archived ${overrides.id}`,
		status: "completed",
		round: 1,
		reworkCount: 0,
		contributors: [],
		nodeCount: 1,
		edgeCount: 0,
		createdAt: now - 5_000,
		finishedAt: now,
		nodeSummary: [
			{
				id: "step",
				kind: "agent",
				state: "done",
				assignedMember: "fe1",
				...(stepOutputPath ? { outputPath: stepOutputPath } : {}),
				activations: 1,
				outputSummary: "ok",
			},
		],
	};
}

function normalizeJsonForParity(snap: GetWfJsonSnapshot) {
	return {
		scope: snap.scope,
		section: snap.section,
		workflows: (snap.workflows ?? [])
			.map((w) => ({
				id: w.id,
				owner: w.owner,
				ownerDepartment: w.ownerDepartment,
				status: w.status,
				round: w.round,
				...(w.settlement ? { settlement: w.settlement } : {}),
			}))
			.sort((a, b) => a.id.localeCompare(b.id)),
		pools: (snap.pools ?? [])
			.map((p) => ({
				name: p.name,
				role: p.role,
				department: p.department,
				total: p.total,
				active: p.active,
				available: p.available,
				queued: p.queued,
				members: [...p.members].sort(),
			}))
			.sort((a, b) => a.name.localeCompare(b.name)),
		departments: (snap.departments ?? [])
			.map((d) => ({
				name: d.name,
				parent: d.parent,
				manager: d.manager,
				managerPaused: d.managerPaused === true,
				totalStaff: d.totalStaff,
				activeStaff: d.activeStaff,
				availableStaff: d.availableStaff,
				queuedPoolTasks: d.queuedPoolTasks,
				readyOutputs: d.readyOutputs,
				readyUnitIds: [...d.readyUnitIds].sort(),
				unknownUnitIds: [...(d.unknownUnitIds ?? [])].sort(),
				dependencies: d.dependencies ?? [],
			}))
			.sort((a, b) => a.name.localeCompare(b.name)),
		members: (snap.members ?? [])
			.map((m) => ({
				name: m.name,
				role: m.role,
				department: m.department,
				allocation: m.allocation,
				execution: m.execution,
				paused: m.paused === true,
			}))
			.sort((a, b) => a.name.localeCompare(b.name)),
		tasks: (snap.tasks ?? [])
			.map((t) => ({
				taskId: t.taskId,
				target: t.target,
				state: t.state,
				waitingPool: t.waitingPool === true,
				waitingDependency: t.waitingDependency === true,
			}))
			.sort((a, b) => a.taskId.localeCompare(b.taskId)),
	};
}

it("Host and Rack agree across inherited dept, vacant child dept, nested state exclusion, pool visibility, archived lookup, and step suppression", async () => {
	const dir = freshGitRepo("host-rack-parity");
	const paths = stewardPaths(dir);
	ensureDirs(paths);

	const team = loadTeam(paths);
	team.departments.push(
		{ name: "eng", parent: "", manager: "newmgr", members: ["newmgr", "w1"] },
		{ name: "frontend", parent: "eng", manager: "", members: ["fe1"] },
		{ name: "backend", parent: "eng", manager: "bmgr", members: ["be1"] },
		{ name: "ops", parent: "", manager: "opsmgr", members: ["opsmgr"] },
		{ name: "infra", parent: "ops", manager: "inframgr", members: ["inf1"] },
	);
	hireMembers(team, paths, [
		{ name: "newmgr", codename: "NewMgr", role: "manager", department: "eng" },
		{ name: "w1", codename: "W1", role: "worker", department: "eng" },
		{ name: "fe1", codename: "FE1", role: "worker", department: "frontend" },
		{ name: "bmgr", codename: "BMgr", role: "manager", department: "backend" },
		{ name: "be1", codename: "BE1", role: "worker", department: "backend" },
		{ name: "opsmgr", codename: "OpsMgr", role: "manager", department: "ops" },
		{ name: "inframgr", codename: "InfraMgr", role: "manager", department: "infra" },
		{ name: "inf1", codename: "Inf1", role: "worker", department: "infra" },
	]);
	team.pools = [
		{
			name: "eng-pool",
			role: "worker",
			department: "eng",
			temporary: false,
			members: ["w1"],
			createdAt: new Date().toISOString(),
		},
	];
	team.members.w1!.pool = "eng-pool";
	saveTeam(paths, team);

	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-host-rack-parity",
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

	// Create `eng` + `backend` department worktrees; commit a real unit + a state-only noise commit on `backend`.
	expect(rt.ensureDepartmentWorktree("eng").ok).toBe(true);
	expect(rt.ensureDepartmentWorktree("backend").ok).toBe(true);
	const engWt = rt.departmentWorktreeOf("eng")!;
	const beWt = rt.departmentWorktreeOf("backend")!;

	const realUnitWt = createWorktree({
		root: dir,
		taskId: "wf-be0001",
		owner: "be1",
		department: "backend",
		baseDir: beWt.path,
		parentTaskId: beWt.taskId,
	});
	writeFileSync(join(realUnitWt.path, "b.ts"), "export const b = 1;\n", "utf8");
	gitIn(realUnitWt.path, "add", "b.ts");
	gitIn(realUnitWt.path, "commit", "-m", "Backend feature");
	expect(
		mergeWorktree(realUnitWt, {
			targetDir: beWt.path,
			strategy: "no-ff",
			message: "Backend feature\n\nSteward-Unit: wf-be0001",
		}).ok,
	).toBe(true);

	// Commit legacy `.steward/` and nested `pkg/.pi/steward/` files directly on `backend` branch:
	// canonical `PROJECT_PATHS` must exclude both on Host AND Rack so only `wf-be0001` appears as ready.
	mkdirSync(join(beWt.path, ".steward"), { recursive: true });
	mkdirSync(join(beWt.path, "pkg", ".pi", "steward"), { recursive: true });
	writeFileSync(join(beWt.path, ".steward", "legacy.txt"), "noise\n", "utf8");
	writeFileSync(join(beWt.path, "pkg", ".pi", "steward", "noise.json"), "{}\n", "utf8");
	gitIn(beWt.path, "add", "-f", ".steward/legacy.txt", "pkg/.pi/steward/noise.json");
	gitIn(beWt.path, "commit", "-m", "State noise only");
	expect(engWt.path.length).toBeGreaterThan(0);

	// Create a child workflow worktree off `eng`, modify `a.ts`, then advance `eng` on `a.ts`
	// so both Host and Rack must report identical `settlement.drift` overlap on `a.ts`.
	const driftWt = createWorktree({
		root: dir,
		taskId: "wf-drift01",
		owner: "w1",
		department: "eng",
		baseDir: engWt.path,
		parentTaskId: engWt.taskId,
	});
	writeFileSync(join(driftWt.path, "a.ts"), "export const a = 2;\n", "utf8");
	gitIn(driftWt.path, "add", "a.ts");
	gitIn(driftWt.path, "commit", "-m", "Workflow edit on a.ts");
	writeFileSync(join(engWt.path, "a.ts"), "export const a = 99;\n", "utf8");
	gitIn(engWt.path, "add", "a.ts");
	gitIn(engWt.path, "commit", "-m", "Base drift commit on a.ts");

	// Sub-department `infra` has its own worktree and ready unit while parent `ops` has NO department worktree yet:
	// create `infra`'s department worktree directly against root so `ops` stays uninitialized; both Host and Rack
	// must agree that `ops` sees `readyOutputs: 0` for `infra`.
	const infraWt = createWorktree({
		root: dir,
		taskId: "dept-infra",
		owner: "inframgr",
		department: "infra",
		kind: "department",
	});
	expect(rt.departmentWorktreeOf("ops")).toBeUndefined();
	const infraUnitWt = createWorktree({
		root: dir,
		taskId: "wf-inf001",
		owner: "inf1",
		department: "infra",
		baseDir: infraWt.path,
		parentTaskId: infraWt.taskId,
	});
	writeFileSync(join(infraUnitWt.path, "infra.ts"), "export const infra = true;\n", "utf8");
	gitIn(infraUnitWt.path, "add", "infra.ts");
	gitIn(infraUnitWt.path, "commit", "-m", "Infra feature");
	expect(
		mergeWorktree(infraUnitWt, {
			targetDir: infraWt.path,
			strategy: "no-ff",
			message: "Infra feature\n\nSteward-Unit: wf-inf001",
		}).ok,
	).toBe(true);

	// Seed workflows:
	// 1. Predecessor-owned workflow in `eng` (inherited by `newmgr`)
	// 2. Vacant child department `frontend` workflow awaiting settlement (Option A backstop by `newmgr`)
	// 3. Vacant child department `frontend` running workflow with a live task (for `updateWf`)
	// 4. Pool-targeted workflow visible to worker `w1`
	const now = Date.now();
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows["wf-drift01"] = makeWf(
			{
				id: "wf-drift01",
				name: "Drifted eng workflow",
				owner: "newmgr",
				ownerDepartment: "eng",
				status: "awaiting_settlement",
				worktreeId: "wf-drift01",
				contributors: ["w1"],
			},
			join(paths.root, "members", "worker-w1", "deliverables", "t-drift01.v1.md"),
		);
		ledger.workflows["wf-inh0001"] = makeWf(
			{
				id: "wf-inh0001",
				name: "Inherited eng workflow",
				owner: "oldmgr",
				ownerDepartment: "eng",
				status: "awaiting_settlement",
			},
			join(paths.root, "members", "worker-w1", "deliverables", "t-inh.v1.md"),
		);
		ledger.workflows["wf-vac0001"] = makeWf({
			id: "wf-vac0001",
			name: "Vacant frontend settlement",
			owner: "exlead",
			ownerDepartment: "frontend",
			status: "awaiting_settlement",
		});
		ledger.workflows["wf-vacrun1"] = makeWf({
			id: "wf-vacrun1",
			name: "Vacant frontend running",
			owner: "exlead",
			ownerDepartment: "frontend",
			status: "running",
			nodes: {
				step: {
					id: "step",
					kind: "agent",
					pipe: "summary",
					target: "fe1",
					assignedMember: "fe1",
					taskId: "t-vacrun-1",
					goal: "Original goal",
					readOnly: true,
					state: "running",
					activations: 1,
					updatedAt: now,
				},
			},
		});
		ledger.workflows["wf-pool001"] = makeWf({
			id: "wf-pool001",
			name: "Pool workflow",
			owner: "newmgr",
			ownerDepartment: "eng",
			status: "running",
			nodes: {
				step: {
					id: "step",
					kind: "agent",
					pipe: "summary",
					target: "pool:eng-pool",
					goal: "Pool goal",
					readOnly: true,
					state: "running",
					activations: 1,
					updatedAt: now,
				},
			},
		});
		markDirty();
	});

	appendWorkflowHistory(
		paths,
		makeArchivedWf(
			{ id: "wf-archin1", owner: "oldmgr", ownerDepartment: "eng" },
			join(paths.root, "members", "worker-fe1", "deliverables", "t-archin1.v1.md"),
		),
	);
	appendWorkflowHistory(paths, makeArchivedWf({ id: "wf-archvac1", owner: "exlead", ownerDepartment: "frontend" }));

	// Seed tasks: 1 queued pool task, 1 live task for `wf-vacrun1`, 1 superseded step row (must be hidden on both Host & Rack).
	const taskStore = new TaskStore(paths);
	taskStore.mutate((tasks, markDirty) => {
		tasks.set("t-pool-q1", {
			taskId: "t-pool-q1",
			workflowId: "wf-pool001",
			workflowNodeId: "step",
			target: "pool:eng-pool",
			assigner: "newmgr",
			assignerLabel: "NewMgr",
			assignerDepartment: "eng",
			reportPath: join(paths.root, "t-pool-q1.md"),
			pool: "eng-pool",
			waitingPool: true,
			state: "queued",
			text: "Queued pool work",
			createdAt: now,
		});
		tasks.set("t-vacrun-1", {
			taskId: "t-vacrun-1",
			workflowId: "wf-vacrun1",
			workflowNodeId: "step",
			target: "fe1",
			assigner: "exlead",
			assignerLabel: "ExLead",
			assignerDepartment: "frontend",
			reportPath: join(paths.root, "t-vacrun-1.md"),
			state: "active",
			text: "Original goal",
			createdAt: now,
		});
		tasks.set("t-mgr-deliv", {
			taskId: "t-mgr-deliv",
			target: "w1",
			assigner: "newmgr",
			assignerLabel: "NewMgr",
			assignerDepartment: "eng",
			deliverableVersion: 1,
			deliverablePath: join(paths.root, "members", "eng-worker-w1", "deliverables", "t-mgr-deliv.v1.md"),
			reportPath: join(paths.root, "t-mgr-deliv.md"),
			state: "pending_review",
			reportedDone: true,
			text: "Delivered eng task",
			createdAt: now - 500,
		});
		tasks.set("t-superseded", {
			taskId: "t-superseded",
			workflowId: "wf-inh0001",
			workflowNodeId: "step",
			target: "fe1",
			assigner: "oldmgr",
			assignerLabel: "OldMgr",
			assignerDepartment: "eng",
			reportPath: join(paths.root, "t-superseded.md"),
			state: "pending_review",
			reportedDone: true,
			text: "Superseded step",
			createdAt: now - 1000,
		});
		markDirty();
	});

	// Pause `bmgr` via shared `pause-state.json` so both Host and Rack must surface `paused` and `managerPaused`.
	writeFileSync(
		join(paths.root, "pause-state.json"),
		JSON.stringify({
			version: 1,
			paused: false,
			tasks: [],
			talkMembers: [{ name: "bmgr", by: "other-session" }],
		}),
		"utf8",
	);

	// 1) Manager JSON parity across `all`, `ready`, and `decisions`.
	for (const section of ["all", "ready", "decisions"] as const) {
		const hostSnap = JSON.parse(rt.getWfText("newmgr", { format: "json", section })) as GetWfJsonSnapshot;
		const rackSnap = JSON.parse(
			readMemberTasksFromDisk(paths.root, "newmgr", "manager", undefined, undefined, section, undefined, undefined, "json"),
		) as GetWfJsonSnapshot;
		expect(normalizeJsonForParity(rackSnap), `manager JSON parity for section=${section}`).toEqual(
			normalizeJsonForParity(hostSnap),
		);
	}

	// Verify nested/legacy state exclusion: only `wf-be0001` is reported as a ready output for `backend`.
	const mgrHostAll = JSON.parse(rt.getWfText("newmgr", { format: "json", section: "all" })) as GetWfJsonSnapshot;
	const mgrRackAll = JSON.parse(
		readMemberTasksFromDisk(paths.root, "newmgr", "manager", undefined, undefined, "all", undefined, undefined, "json"),
	) as GetWfJsonSnapshot;

	// Path fields in JSON snapshots must be normalized relative to the project root on both Host and Rack.
	const driftOutputPath = join(paths.root, "members", "worker-w1", "deliverables", "t-drift01.v1.md");
	const expectedDriftOutput = relative(dir, driftOutputPath);
	const hostDriftNode = mgrHostAll.workflows!.find((w) => w.id === "wf-drift01")!.nodes!.find((n) => n.id === "step")!;
	const rackDriftNode = mgrRackAll.workflows!.find((w) => w.id === "wf-drift01")!.nodes!.find((n) => n.id === "step")!;
	expect(hostDriftNode.outputPath).toBe(expectedDriftOutput);
	expect(rackDriftNode.outputPath).toBe(hostDriftNode.outputPath);

	const expectedDeliverable = relative(
		dir,
		join(paths.root, "members", "eng-worker-w1", "deliverables", "t-mgr-deliv.v1.md"),
	);
	expect(mgrHostAll.tasks!.find((t) => t.taskId === "t-mgr-deliv")?.deliverablePath).toBe(expectedDeliverable);
	expect(mgrRackAll.tasks!.find((t) => t.taskId === "t-mgr-deliv")?.deliverablePath).toBe(expectedDeliverable);

	const hostSingleTask = JSON.parse(rt.getWfText("newmgr", { wfId: "t-mgr-deliv", format: "json" })) as GetWfJsonSnapshot;
	const rackSingleTask = JSON.parse(
		readMemberTasksFromDisk(paths.root, "newmgr", "manager", "t-mgr-deliv", undefined, undefined, undefined, undefined, "json"),
	) as GetWfJsonSnapshot;
	expect(hostSingleTask.task?.deliverablePath).toBe(expectedDeliverable);
	expect(rackSingleTask.task?.deliverablePath).toBe(hostSingleTask.task?.deliverablePath);

	// Single-task text Deliverable paths must be project-root-relative on both Host and Rack.
	const hostTaskText = rt.getWfText("newmgr", { wfId: "t-mgr-deliv" });
	const rackTaskText = readMemberTasksFromDisk(paths.root, "newmgr", "manager", "t-mgr-deliv");
	expect(hostTaskText).toContain(`Deliverable: v1 (${expectedDeliverable})`);
	expect(rackTaskText).toContain(`Deliverable: v1 (${expectedDeliverable})`);
	expect(rackTaskText).not.toContain(
		join(paths.root, "members", "eng-worker-w1", "deliverables", "t-mgr-deliv.v1.md"),
	);
	const beDept = mgrHostAll.departments!.find((d) => d.name === "backend")!;
	expect(beDept.readyOutputs).toBe(1);
	expect(beDept.readyUnitIds).toEqual(["wf-be0001"]);
	expect(beDept.managerPaused).toBe(true);
	expect(mgrHostAll.members!.find((m) => m.name === "bmgr")?.paused).toBe(true);

	// Verify `settlement.drift` matches identically on Host and Rack (including overlapping file `a.ts`).
	const driftHostWf = mgrHostAll.workflows!.find((w) => w.id === "wf-drift01")!;
	expect(driftHostWf.settlement?.drift?.aheadCommits).toBe(1);
	expect(driftHostWf.settlement?.drift?.overlappingFiles).toEqual(["a.ts"]);

	const mgrRackReadyText = readMemberTasksFromDisk(paths.root, "newmgr", "manager", undefined, undefined, "ready");
	expect(mgrRackReadyText).toContain("Base drift:");
	expect(mgrRackReadyText).toContain("a.ts");
	// Settlement summary paths must be project-root-relative on both Host and Rack text views.
	expect(mgrRackReadyText).toContain(expectedDriftOutput);
	expect(mgrRackReadyText).not.toContain(driftOutputPath);
	const hostReadyText = rt.getWfText("newmgr", { section: "ready" });
	expect(hostReadyText).toContain(expectedDriftOutput);

	// Parent department `ops` without its own worktree must report 0 readyOutputs for `infra` on both Host and Rack.
	for (const section of ["all", "ready", "decisions"] as const) {
		const opsHost = JSON.parse(rt.getWfText("opsmgr", { format: "json", section })) as GetWfJsonSnapshot;
		const opsRack = JSON.parse(
			readMemberTasksFromDisk(paths.root, "opsmgr", "manager", undefined, undefined, section, undefined, undefined, "json"),
		) as GetWfJsonSnapshot;
		expect(normalizeJsonForParity(opsRack), `ops JSON parity for section=${section}`).toEqual(
			normalizeJsonForParity(opsHost),
		);
		if (section === "all") {
			expect(opsHost.departments!.find((d) => d.name === "infra")?.readyOutputs).toBe(0);
		}
	}

	// 2) Manager single-ID JSON & definition parity (live inherited, live vacant, archived inherited, archived vacant).
	for (const wfId of ["wf-inh0001", "wf-vac0001", "wf-archin1", "wf-archvac1"]) {
		const hostSingle = JSON.parse(rt.getWfText("newmgr", { wfId, format: "json" })) as GetWfJsonSnapshot;
		const rackSingle = JSON.parse(
			readMemberTasksFromDisk(paths.root, "newmgr", "manager", wfId, undefined, undefined, undefined, undefined, "json"),
		) as GetWfJsonSnapshot;
		expect(rackSingle.workflow?.id).toBe(wfId);
		expect(hostSingle.workflow?.id).toBe(wfId);
		expect(rackSingle.workflow?.status).toBe(hostSingle.workflow?.status);
		expect(rackSingle.workflow?.ownerDepartment).toBe(hostSingle.workflow?.ownerDepartment);
		expect(rackSingle.workflow?.nodes?.map((n) => n.outputPath)).toEqual(
			hostSingle.workflow?.nodes?.map((n) => n.outputPath),
		);

		const hostDef = JSON.parse(rt.getWfText("newmgr", { wfId, format: "definition" })) as unknown;
		const rackDef = JSON.parse(
			readMemberTasksFromDisk(paths.root, "newmgr", "manager", wfId, undefined, undefined, undefined, undefined, "definition"),
		) as unknown;
		expect(rackDef, `definition parity for ${wfId}`).toEqual(hostDef);
	}

	// 3) Manager text views include both inherited and vacant-child workflows on Host & Rack,
	// and `ready` / `decisions` also surface sub-department ready delivery units (`wf-be0001`).
	const inhOutputPath = join(paths.root, "members", "worker-w1", "deliverables", "t-inh.v1.md");
	const expectedInhOutput = relative(dir, inhOutputPath);
	const hostInhDetail = rt.getWfText("newmgr", { wfId: "wf-inh0001" });
	const rackInhDetail = readMemberTasksFromDisk(paths.root, "newmgr", "manager", "wf-inh0001");
	expect(hostInhDetail).toContain(expectedInhOutput);
	expect(rackInhDetail).toContain(expectedInhOutput);
	expect(rackInhDetail).not.toContain(inhOutputPath);
	for (const section of [undefined, "ready", "decisions"] as const) {
		const hostText = rt.getWfText("newmgr", section ? { section } : {});
		const rackText = readMemberTasksFromDisk(paths.root, "newmgr", "manager", undefined, undefined, section);
		for (const expectedId of ["wf-inh0001", "wf-vac0001"]) {
			expect(hostText, `host text (${section ?? "default"}) should list ${expectedId}`).toContain(expectedId);
			expect(rackText, `rack text (${section ?? "default"}) should list ${expectedId}`).toContain(expectedId);
		}
		if (section === "ready" || section === "decisions") {
			expect(hostText, `host text (${section}) should include [DEPARTMENT OUTPUTS (1)]`).toContain("[DEPARTMENT OUTPUTS (1)]");
			expect(hostText, `host text (${section}) should include wf-be0001`).toContain("wf-be0001");
			expect(rackText, `rack text (${section}) should include [DEPARTMENT OUTPUTS (1)]`).toContain("[DEPARTMENT OUTPUTS (1)]");
			expect(rackText, `rack text (${section}) should include wf-be0001`).toContain("wf-be0001");
		}
	}

	// 4) Worker `w1` parity: sees pool-targeted workflow, denied `definition` on both sides.
	const wHostAll = JSON.parse(rt.getWfText("w1", { format: "json", section: "all" })) as GetWfJsonSnapshot;
	const wRackAll = JSON.parse(
		readMemberTasksFromDisk(paths.root, "w1", "worker", undefined, undefined, "all", undefined, undefined, "json"),
	) as GetWfJsonSnapshot;
	expect(normalizeJsonForParity(wRackAll)).toEqual(normalizeJsonForParity(wHostAll));
	expect(wHostAll.workflows!.map((w) => w.id)).toContain("wf-pool001");

	const wHostDef = rt.getWfText("w1", { wfId: "wf-pool001", format: "definition" });
	const wRackDef = readMemberTasksFromDisk(paths.root, "w1", "worker", "wf-pool001", undefined, undefined, undefined, undefined, "definition");
	expect(wHostDef.startsWith("Refused:")).toBe(true);
	expect(wRackDef).toBe(wHostDef);

	// 5) Option A write paths: `newmgr` can amend `wf-vacrun1` and cancel both `wf-vac0001` and `wf-inh0001`.
	const updVac = await rt.updateWf("newmgr", { wfId: "wf-vacrun1", goal: "Updated by acting superior" });
	expect(updVac.ok, updVac.message).toBe(true);

	const finVac = await rt.finishWf("newmgr", { wfId: "wf-vac0001", outcome: "cancelled" });
	expect(finVac.ok, finVac.message).toBe(true);

	const finInh = await rt.finishWf("newmgr", { wfId: "wf-inh0001", outcome: "cancelled" });
	expect(finInh.ok, finInh.message).toBe(true);
});

it("maintains exact Host <-> Rack parity across changes, capabilities, wfIds, deliverables, archived workflows, and integration", () => {
	const dir = freshGitRepo("host-rack-6surfaces");
	const paths = stewardPaths(dir);
	ensureDirs(paths);

	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "M1", role: "manager", department: "eng" },
		{ name: "w1", codename: "W1", role: "worker", department: "eng" },
		{ name: "r1", codename: "R1", role: "reviewer", department: "eng" },
		{ name: "m2", codename: "M2", role: "manager", department: "ops" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-host-rack-6surfaces",
		deliverToBoss: () => true,
	});
	trackRuntime(rt);

	// Initialize eng department worktree (ops intentionally has NO department worktree yet)
	const engDeptInit = rt.ensureDepartmentWorktree("eng", { owner: "m1", assigner: "boss" });
	expect(engDeptInit.ok).toBe(true);
	const engDeptWt = engDeptInit.ok ? engDeptInit.record! : undefined;

	// Create 2 clean worktrees under eng + 1 out-of-scope Boss worktree
	const wt1 = createWorktree({ root: dir, taskId: "wf-p1", owner: "w1", department: "eng", assigner: "m1", baseDir: engDeptWt!.path });
	writeFileSync(join(wt1.path, "p1.ts"), "export const p1 = 1;\n", "utf8");
	gitIn(wt1.path, "add", "p1.ts");
	gitIn(wt1.path, "commit", "-m", "p1");

	const wt2 = createWorktree({ root: dir, taskId: "wf-p2", owner: "w1", department: "eng", assigner: "m1", baseDir: engDeptWt!.path });
	writeFileSync(join(wt2.path, "p2.ts"), "export const p2 = 2;\n", "utf8");
	gitIn(wt2.path, "add", "p2.ts");
	gitIn(wt2.path, "commit", "-m", "p2");

	const wtBoss = createWorktree({ root: dir, taskId: "wf-boss-hidden", owner: "m2" });
	writeFileSync(join(wtBoss.path, "boss.ts"), "export const boss = true;\n", "utf8");
	gitIn(wtBoss.path, "add", "boss.ts");
	gitIn(wtBoss.path, "commit", "-m", "boss");

	// Immutable deliverables on disk for live `wf-p1` and archived `wf-arch-ro`
	const delivDir = join(paths.members, "w1", "deliverables");
	mkdirSync(delivDir, { recursive: true });
	const liveDelivPath = join(delivDir, "t-p1.v1.md");
	writeFileSync(liveDelivPath, "# Deliverable: t-p1 (v1)\n\n## Summary\nImplemented p1.\n\n## Risks\n- Check p1 edge case\n", "utf8");
	const archDelivPath = join(delivDir, "t-arch-ro.v1.md");
	writeFileSync(archDelivPath, "# Deliverable: t-arch-ro (v1)\n\n## Summary\nArchived audit complete.\n\n## Risks\n- Follow up on legacy flag\n", "utf8");

	const now = Date.now();
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows["wf-p1"] = {
			...makeWf({ id: "wf-p1", name: "Part 1", owner: "m1", ownerDepartment: "eng", status: "awaiting_settlement", worktreeId: "wf-p1" }, liveDelivPath),
			nodes: {
				step: {
					id: "step",
					kind: "agent",
					target: "w1",
					assignedMember: "w1",
					taskId: "t-p1",
					goal: "Build p1",
					state: "done",
					pipe: "summary",
					activations: 1,
					outputSummary: "Implemented p1.",
					outputPath: liveDelivPath,
					risksCount: 1,
					deliverableBrief: { summary: "Implemented p1.", risks: ["Check p1 edge case"] },
					updatedAt: now,
				},
			},
		};
		ledger.workflows["wf-p2"] = makeWf({
			id: "wf-p2",
			name: "Part 2",
			owner: "m1",
			ownerDepartment: "eng",
			status: "running",
			worktreeId: "wf-p2",
		});
		ledger.workflows["wf-boss-hidden"] = makeWf({
			id: "wf-boss-hidden",
			name: "Boss Secret",
			owner: "boss",
			ownerDepartment: "",
			status: "awaiting_settlement",
			worktreeId: "wf-boss-hidden",
		});
		markDirty();
	});

	appendWorkflowHistory(paths, {
		version: 3,
		id: "wf-arch-ro",
		name: "Archived Recon",
		owner: "m1",
		ownerDepartment: "eng",
		round: 1,
		reworkCount: 0,
		contributors: ["r1"],
		status: "completed",
		nodeCount: 1,
		edgeCount: 0,
		createdAt: now - 5_000,
		finishedAt: now - 1_000,
		nodeSummary: [
			{
				id: "audit",
				kind: "agent",
				state: "done",
				assignedMember: "r1",
				taskId: "t-arch-ro",
				activations: 1,
				outputSummary: "Archived audit complete.",
				outputPath: archDelivPath,
				risksCount: 1,
				deliverableBrief: { summary: "Archived audit complete.", risks: ["Follow up on legacy flag"] },
			},
		],
		topology: {
			entryNodes: ["audit"],
			outputNodes: ["audit"],
			nodes: { audit: { target: "r1", readOnly: true } },
			edges: [],
		},
	});

	const stripTiming = <T,>(value: T): T =>
		JSON.parse(
			JSON.stringify(value, (key, val) => (key === "generatedAt" || key === "idleMs" ? 0 : val)),
		) as T;

	// 1) `capabilities` parity (Manager with dept worktree, Manager without dept worktree, Reviewer)
	for (const [actor, role] of [
		["m1", "manager"],
		["m2", "manager"],
		["r1", "reviewer"],
	] as const) {
		const hostCap = JSON.parse(rt.getWfText(actor, { section: "capabilities", format: "json" })) as GetWfJsonSnapshot;
		const rackCap = JSON.parse(
			readMemberTasksFromDisk(paths.root, actor, role, undefined, 1, "capabilities", undefined, undefined, "json"),
		) as GetWfJsonSnapshot;
		expect(stripTiming(rackCap), `capabilities JSON parity for ${actor}`).toEqual(stripTiming(hostCap));
		expect(rackCap.capabilities?.paused).toBe(false);
		const hostCapText = rt.getWfText(actor, { section: "capabilities" });
		const rackCapText = readMemberTasksFromDisk(paths.root, actor, role, undefined, 1, "capabilities");
		expect(rackCapText, `capabilities text parity for ${actor}`).toBe(hostCapText);
	}

	// 2) `wfIds` + `deliverables` + `archived workflow` + partial `missing` parity (JSON & Text)
	const batchIds = ["wf-arch-ro", "wf-p1", "wf-boss-hidden", "wf-does-not-exist"];
	const hostBatchJson = JSON.parse(
		rt.getWfText("m1", { wfIds: batchIds, format: "json", include: ["deliverables", "diff"] }),
	) as GetWfJsonSnapshot;
	const rackBatchJson = JSON.parse(
		readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "all", undefined, undefined, "json", ["deliverables", "diff"], batchIds),
	) as GetWfJsonSnapshot;
	expect(stripTiming(rackBatchJson)).toEqual(stripTiming(hostBatchJson));
	expect(hostBatchJson.workflows?.map((w) => w.id)).toEqual(["wf-arch-ro", "wf-p1"]);
	expect(hostBatchJson.workflows?.[0]?.archived).toBe(true);
	expect(hostBatchJson.workflows?.[0]?.output?.risks).toEqual(["Follow up on legacy flag"]);
	expect("body" in (hostBatchJson.workflows?.[0]?.output ?? {})).toBe(false);
	expect(hostBatchJson.workflows?.[0]?.nodes?.[0]?.deliverableBody).toContain("Archived audit complete.");
	expect(hostBatchJson.workflows?.[1]?.nodes?.[0]?.deliverableBody).toContain("Implemented p1.");
	expect(hostBatchJson.missing).toEqual([
		{ id: "wf-boss-hidden", code: "OUT_OF_SCOPE" },
		{ id: "wf-does-not-exist", code: "NOT_FOUND" },
	]);

	const hostBatchText = rt.getWfText("m1", { wfIds: batchIds, include: ["deliverables"] });
	const rackBatchText = readMemberTasksFromDisk(
		paths.root,
		"m1",
		"manager",
		undefined,
		1,
		"all",
		undefined,
		undefined,
		"text",
		["deliverables"],
		batchIds,
	);
	expect(rackBatchText).toBe(hostBatchText);

	// 3) `archived workflow` single-ID parity (JSON + Text + deliverables + definition)
	const hostArchJson = JSON.parse(
		rt.getWfText("m1", { wfId: "wf-arch-ro", format: "json", include: ["deliverables"] }),
	) as GetWfJsonSnapshot;
	const rackArchJson = JSON.parse(
		readMemberTasksFromDisk(paths.root, "m1", "manager", "wf-arch-ro", 1, "all", undefined, undefined, "json", ["deliverables"]),
	) as GetWfJsonSnapshot;
	expect(stripTiming(rackArchJson)).toEqual(stripTiming(hostArchJson));

	const hostArchText = rt.getWfText("m1", { wfId: "wf-arch-ro", include: ["deliverables"] });
	const rackArchText = readMemberTasksFromDisk(
		paths.root,
		"m1",
		"manager",
		"wf-arch-ro",
		1,
		"all",
		undefined,
		undefined,
		"text",
		["deliverables"],
	);
	expect(rackArchText).toBe(hostArchText);

	const hostArchDef = rt.getWfText("m1", { wfId: "wf-arch-ro", format: "definition" });
	const rackArchDef = readMemberTasksFromDisk(paths.root, "m1", "manager", "wf-arch-ro", 1, "all", undefined, undefined, "definition");
	expect(rackArchDef).toBe(hostArchDef);

	// 4) `integration` parity on `wfIds` (valid live + archived subset, plus strict fail-closed on out-of-scope)
	const intIds = ["wf-arch-ro", "wf-p2", "wf-p1"];
	const hostIntJson = JSON.parse(
		rt.getWfText("m1", { wfIds: intIds, format: "json", include: ["diff", "integration"] }),
	) as GetWfJsonSnapshot;
	const rackIntJson = JSON.parse(
		readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "all", undefined, undefined, "json", ["diff", "integration"], intIds),
	) as GetWfJsonSnapshot;
	expect(stripTiming(rackIntJson)).toEqual(stripTiming(hostIntJson));
	expect(hostIntJson.integration?.verdict).toBe("clean");
	expect(hostIntJson.integration?.sequence).toEqual(["wf-p2", "wf-p1"]);
	expect(hostIntJson.integration?.included).toEqual(["wf-p2", "wf-p1"]);
	expect(hostIntJson.integration?.skipped).toEqual([{ id: "wf-arch-ro", reason: "archived" }]);

	// 4b) All-skipped integration query (archived only) stays identical on Host & Rack
	const hostArchOnlyInt = JSON.parse(
		rt.getWfText("m1", { wfIds: ["wf-arch-ro"], format: "json", include: ["integration"] }),
	) as GetWfJsonSnapshot;
	const rackArchOnlyInt = JSON.parse(
		readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "all", undefined, undefined, "json", ["integration"], ["wf-arch-ro"]),
	) as GetWfJsonSnapshot;
	expect(stripTiming(rackArchOnlyInt)).toEqual(stripTiming(hostArchOnlyInt));
	expect(hostArchOnlyInt.integration?.verdict).toBe("none");
	expect(hostArchOnlyInt.integration?.included).toEqual([]);
	expect(hostArchOnlyInt.integration?.skipped).toEqual([{ id: "wf-arch-ro", reason: "archived" }]);

	const hostIntDenied = rt.getWfText("m1", { wfIds: ["wf-p1", "wf-boss-hidden"], format: "json", include: ["integration"] });
	const rackIntDenied = readMemberTasksFromDisk(
		paths.root,
		"m1",
		"manager",
		undefined,
		1,
		"all",
		undefined,
		undefined,
		"json",
		["integration"],
		["wf-p1", "wf-boss-hidden"],
	);
	expect(rackIntDenied).toBe(hostIntDenied);

	// 5) `changes` parity (first call initializes baseline; mutate wf-p2 -> archived completed -> identical delta!)
	const hostCh1 = JSON.parse(rt.getWfText("m1", { section: "changes", format: "json" })) as Record<string, unknown>;
	const rackCh1 = JSON.parse(
		readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "changes", undefined, undefined, "json"),
	) as Record<string, unknown>;
	expect(hostCh1.baselineReset).toBe(true);
	expect(rackCh1.baselineReset).toBe(true);

	// No-op delta parity
	const hostChNoop = JSON.parse(rt.getWfText("m1", { section: "changes", format: "json" })) as Record<string, unknown>;
	const rackChNoop = JSON.parse(
		readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "changes", undefined, undefined, "json"),
	) as Record<string, unknown>;
	expect({ ...rackChNoop, generatedAt: 0 }).toEqual({ ...hostChNoop, generatedAt: 0 });
	expect(hostChNoop.hasChanges).toBe(false);

	// Archive wf-p2 as completed -> delta parity
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		delete ledger.workflows["wf-p2"];
		markDirty();
	});
	appendWorkflowHistory(paths, {
		version: 3,
		id: "wf-p2",
		name: "Part 2",
		owner: "m1",
		ownerDepartment: "eng",
		round: 1,
		reworkCount: 0,
		contributors: ["w1"],
		status: "completed",
		nodeCount: 1,
		edgeCount: 0,
		createdAt: now - 1_000,
		finishedAt: now,
		nodeSummary: [{ id: "step", kind: "agent", state: "done", activations: 1 }],
	});

	const hostChDelta = JSON.parse(rt.getWfText("m1", { section: "changes", format: "json" })) as Record<string, unknown>;
	const rackChDelta = JSON.parse(
		readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "changes", undefined, undefined, "json"),
	) as Record<string, unknown>;
	expect({ ...rackChDelta, generatedAt: 0 }).toEqual({ ...hostChDelta, generatedAt: 0 });
	expect(hostChDelta.hasChanges).toBe(true);
});

it("Host and Rack agree on settlement diff for untracked files, binary files, and clean worktrees", () => {
	const dir = freshGitRepo("host-rack-settlement-diff");
	const paths = stewardPaths(dir);
	ensureDirs(paths);

	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "M1", role: "manager", department: "eng" },
		{ name: "w1", codename: "W1", role: "worker", department: "eng" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-host-rack-settlement-diff",
		deliverToBoss: () => true,
	});
	trackRuntime(rt);

	const engDeptInit = rt.ensureDepartmentWorktree("eng", { owner: "m1", assigner: "boss" });
	expect(engDeptInit.ok).toBe(true);
	const engDeptWt = engDeptInit.ok ? engDeptInit.record! : undefined;

	// 1) untracked text file only: Host counts its lines and touched file, Rack must match.
	const wtUntracked = createWorktree({
		root: dir,
		taskId: "wf-untracked",
		owner: "w1",
		department: "eng",
		assigner: "m1",
		baseDir: engDeptWt!.path,
	});
	writeFileSync(join(wtUntracked.path, "untracked.txt"), "line one\nline two\n", "utf8");

	// 2) committed binary file: Host records `binary: 1`, Rack must not drop the binary count.
	const wtBinary = createWorktree({
		root: dir,
		taskId: "wf-binary",
		owner: "w1",
		department: "eng",
		assigner: "m1",
		baseDir: engDeptWt!.path,
	});
	writeFileSync(join(wtBinary.path, "blob.bin"), Buffer.from([0, 1, 2, 3, 0, 255, 7, 8]));
	gitIn(wtBinary.path, "add", "blob.bin");
	gitIn(wtBinary.path, "commit", "-m", "binary blob");

	// 3) clean worktree: both sides keep the zero-change summary instead of falling back or dropping it.
	const wtClean = createWorktree({
		root: dir,
		taskId: "wf-clean",
		owner: "w1",
		department: "eng",
		assigner: "m1",
		baseDir: engDeptWt!.path,
	});

	const now = Date.now();
	const ids = ["wf-untracked", "wf-binary", "wf-clean"];
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		for (const [id, worktreeId] of [
			["wf-untracked", wtUntracked.taskId],
			["wf-binary", wtBinary.taskId],
			["wf-clean", wtClean.taskId],
		] as const) {
			ledger.workflows[id] = {
				...makeWf({ id, owner: "m1", ownerDepartment: "eng", status: "awaiting_settlement", worktreeId }),
				nodes: {
					step: {
						id: "step",
						kind: "agent",
						target: "w1",
						assignedMember: "w1",
						taskId: `t-${id}`,
						goal: "Deliver step",
						state: "done",
						pipe: "summary",
						activations: 1,
						updatedAt: now,
					},
				},
			};
		}
		markDirty();
	});

	const hostJson = JSON.parse(
		rt.getWfText("m1", { wfIds: ids, format: "json", include: ["diff"] }),
	) as GetWfJsonSnapshot;
	const rackJson = JSON.parse(
		readMemberTasksFromDisk(paths.root, "m1", "manager", undefined, 1, "all", undefined, undefined, "json", ["diff"], ids),
	) as GetWfJsonSnapshot;
	const hostDiffs = new Map((hostJson.workflows ?? []).map((w) => [w.id, w.settlement?.diff]));
	const rackDiffs = new Map((rackJson.workflows ?? []).map((w) => [w.id, w.settlement?.diff]));

	expect(rackDiffs.get("wf-untracked"), "Rack must match Host settlement diff for an untracked file").toEqual(
		hostDiffs.get("wf-untracked"),
	);
	expect(hostDiffs.get("wf-untracked")).toMatchObject({
		files: 1,
		added: 2,
		deleted: 0,
		touchedFiles: ["untracked.txt"],
	});
	expect(rackDiffs.get("wf-untracked")).toMatchObject({
		files: 1,
		added: 2,
		deleted: 0,
		touchedFiles: ["untracked.txt"],
	});

	expect(rackDiffs.get("wf-binary"), "Rack must match Host settlement diff for a binary file").toEqual(
		hostDiffs.get("wf-binary"),
	);
	expect(hostDiffs.get("wf-binary")).toMatchObject({
		files: 1,
		added: 0,
		deleted: 0,
		binary: 1,
		touchedFiles: ["blob.bin"],
	});
	expect(rackDiffs.get("wf-binary")).toMatchObject({
		files: 1,
		added: 0,
		deleted: 0,
		binary: 1,
		touchedFiles: ["blob.bin"],
	});

	expect(rackDiffs.get("wf-clean"), "Rack must match Host settlement diff for a clean worktree").toEqual(
		hostDiffs.get("wf-clean"),
	);
	expect(hostDiffs.get("wf-clean")).toMatchObject({ files: 0, added: 0, deleted: 0 });
});

it("resolves get_wf integration previews against each worktree's real merge target on Host and Rack (nested dept, inherited pipeline worktree, mixed fail-closed)", () => {
	const dir = freshGitRepo("host-rack-integration-targets");
	writeFileSync(join(dir, "shared.txt"), ["line-1", "line-2", "line-3", ""].join("\n"));
	gitIn(dir, "add", "shared.txt");
	gitIn(dir, "commit", "-m", "shared fixture");

	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "M1", role: "manager", department: "eng" },
		{ name: "w1", codename: "W1", role: "worker", department: "eng" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({ cwd: dir, sessionId: "[REDACTED]", deliverToBoss: () => true });
	trackRuntime(rt);

	// Department main branch steward/dept-eng; wf-eng-x / wf-eng-y are cut from it at the initial commit.
	const engDeptInit = rt.ensureDepartmentWorktree("eng", { owner: "m1", assigner: "boss" });
	expect(engDeptInit.ok).toBe(true);
	const engDept = engDeptInit.ok ? engDeptInit.record! : undefined;
	const engBranch = gitIn(engDept!.path, "rev-parse", "--abbrev-ref", "HEAD");

	// Manager-owned pipeline worktree cut from dept-eng: conflicts with the later dept branch advance, clean against master.
	const wtX = createWorktree({ root: dir, taskId: "wf-eng-x", owner: "w1", department: "eng", assigner: "m1", baseDir: engDept!.path });
	// Sibling worktree sharing the same parent department worktree, clean against dept-eng.
	const wtY = createWorktree({ root: dir, taskId: "wf-eng-y", owner: "w1", department: "eng", assigner: "m1", baseDir: engDept!.path });

	// dept-eng advances shared.txt line 2 AFTER the pipeline worktrees were cut...
	writeFileSync(join(engDept!.path, "shared.txt"), ["line-1", "dept-line-2", "line-3", ""].join("\n"));
	gitIn(engDept!.path, "add", "shared.txt");
	gitIn(engDept!.path, "commit", "-m", "dept edits shared line 2");
	const engHead = gitIn(engDept!.path, "rev-parse", "HEAD");

	// ...so wf-eng-x editing the same line conflicts with dept-eng (no-ff), while remaining clean against master.
	writeFileSync(join(wtX.path, "shared.txt"), ["line-1", "wf-line-2", "line-3", ""].join("\n"));
	gitIn(wtX.path, "add", "shared.txt");
	gitIn(wtX.path, "commit", "-m", "wf-eng-x edits shared line 2");
	writeFileSync(join(wtY.path, "y.txt"), "from-y\n");
	gitIn(wtY.path, "add", "y.txt");
	gitIn(wtY.path, "commit", "-m", "wf-eng-y adds y");

	// Inherited parent pipeline worktree: wf-child was cut from the root-based pipeline worktree wf-parent.
	const wtParent = createWorktree({ root: dir, taskId: "wf-parent", owner: "w1", department: "eng", assigner: "m1" });
	writeFileSync(join(wtParent.path, "p.txt"), "from-parent\n");
	gitIn(wtParent.path, "add", "p.txt");
	gitIn(wtParent.path, "commit", "-m", "wf-parent adds p");
	const parentBranch = gitIn(wtParent.path, "rev-parse", "--abbrev-ref", "HEAD");
	const wtChild = createWorktree({
		root: dir,
		taskId: "wf-child",
		owner: "w1",
		department: "eng",
		assigner: "m1",
		baseDir: wtParent.path,
		parentTaskId: "wf-parent",
	});
	writeFileSync(join(wtChild.path, "c.txt"), "from-child\n");
	gitIn(wtChild.path, "add", "c.txt");
	gitIn(wtChild.path, "commit", "-m", "wf-child adds c");

	// Root-level worktree for the mixed-target fail-closed case.
	const wtRoot = createWorktree({ root: dir, taskId: "wf-root", owner: "w1" });
	writeFileSync(join(wtRoot.path, "r.txt"), "from-root\n");
	gitIn(wtRoot.path, "add", "r.txt");
	gitIn(wtRoot.path, "commit", "-m", "wf-root adds r");

	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		// The two same-parent siblings await settlement so the Boss `ready` section previews exactly them;
		// the inherited-pipeline and root worktrees stay running (still visible to single-wfId/wfIds previews).
		for (const [id, owner, ownerDepartment, status] of [
			["wf-eng-x", "m1", "eng", "awaiting_settlement"],
			["wf-eng-y", "m1", "eng", "awaiting_settlement"],
			["wf-parent", "m1", "eng", "running"],
			["wf-child", "m1", "eng", "running"],
			["wf-root", "boss", "", "running"],
		] as const) {
			ledger.workflows[id] = makeWf({ id, owner, ownerDepartment, status, worktreeId: id });
		}
		markDirty();
	});

	const stripTiming = <T,>(value: T): T =>
		JSON.parse(JSON.stringify(value, (key, val) => (key === "generatedAt" || key === "idleMs" ? 0 : val))) as T;
	const hostJson = (actor: string, params: Record<string, unknown>) =>
		JSON.parse(rt.getWfText(actor, { format: "json", include: ["integration"], ...params })) as GetWfJsonSnapshot;
	const rackJson = (actor: string, role: string, params: {
		wfId?: string;
		wfIds?: readonly string[];
		section?: "all" | "ready" | "decisions";
		include?: readonly ("integration" | "diff" | "deliverables")[];
	}) =>
		JSON.parse(
			readMemberTasksFromDisk(
				paths.root,
				actor,
				role,
				params.wfId,
				1,
				params.section ?? "all",
				undefined,
				undefined,
				"json",
				params.include ?? ["integration"],
				params.wfIds,
			),
		) as GetWfJsonSnapshot;

	// 1) Boss get_wf Host JSON/text + Rack disk: manager-owned pipeline worktree resolves to dept-eng with --no-ff and CONFLICT.
	const bossSingleHost = hostJson("boss", { wfId: "wf-eng-x" });
	expect(bossSingleHost.integration).toMatchObject({ verdict: "conflict", mode: "no-ff", baseBranch: engBranch, baseHead: engHead });
	expect(bossSingleHost.workflow?.integration).toMatchObject({
		status: "conflict",
		conflictingFiles: ["shared.txt"],
	});
	const bossSingleRack = rackJson("boss", "boss", { wfId: "wf-eng-x" });
	expect(stripTiming(bossSingleRack)).toEqual(stripTiming(bossSingleHost));
	const bossSingleText = rt.getWfText("boss", { wfId: "wf-eng-x", include: ["integration"] });
	expect(bossSingleText).toContain("Preview: branch (no-ff)");
	expect(bossSingleText).toContain(`Base: ${engBranch}@${engHead.slice(0, 8)}`);
	expect(bossSingleText).toContain("Result: CONFLICT");
	const previewSection = (text: string): string => text.slice(text.indexOf("[INTEGRATION PREVIEW]"));
	expect(
		previewSection(
			readMemberTasksFromDisk(paths.root, "boss", "boss", "wf-eng-x", 1, "all", undefined, undefined, "text", ["integration"]),
		),
	).toBe(previewSection(bossSingleText));

	// 2) Manager get_wf reports the same target/strategy/verdict (single + batch parity).
	const mgrSingleHost = hostJson("m1", { wfId: "wf-eng-x" });
	expect(mgrSingleHost.integration).toMatchObject({ verdict: "conflict", mode: "no-ff", baseBranch: engBranch, baseHead: engHead });
	const mgrSingleRack = rackJson("m1", "manager", { wfId: "wf-eng-x" });
	expect(stripTiming(mgrSingleRack)).toEqual(stripTiming(mgrSingleHost));
	expect(mgrSingleHost.workflow?.integration).toEqual(bossSingleHost.workflow?.integration);

	// 3) Boss wfIds batch of same-parent siblings matches the single-item target/strategy, and section:"ready" agrees.
	const batchIds = ["wf-eng-x", "wf-eng-y"];
	const bossBatchHost = hostJson("boss", { wfIds: batchIds });
	expect(bossBatchHost.integration).toMatchObject({
		verdict: "conflict",
		mode: "no-ff",
		baseBranch: engBranch,
		baseHead: engHead,
		sequence: batchIds,
		cleanOrder: ["wf-eng-y"],
		heldBack: ["wf-eng-x"],
	});
	expect(bossBatchHost.workflows?.find((w) => w.id === "wf-eng-x")?.integration?.status).toBe("conflict");
	expect(bossBatchHost.workflows?.find((w) => w.id === "wf-eng-y")?.integration?.status).toBe("clean");
	const bossBatchRack = rackJson("boss", "boss", { wfIds: batchIds });
	expect(stripTiming(bossBatchRack)).toEqual(stripTiming(bossBatchHost));
	const bossBatchText = rt.getWfText("boss", { wfIds: batchIds, include: ["integration"] });
	expect(bossBatchText).toContain("Preview: branch (no-ff)");
	expect(bossBatchText).toContain("Result: CONFLICT");
	expect(
		readMemberTasksFromDisk(paths.root, "boss", "boss", undefined, 1, "all", undefined, undefined, "text", ["integration"], batchIds),
	).toBe(bossBatchText);
	const readyHost = hostJson("boss", { section: "ready" });
	expect(readyHost.integration).toMatchObject({
		verdict: "conflict",
		mode: "no-ff",
		baseBranch: engBranch,
		baseHead: engHead,
		sequence: batchIds,
	});
	const readyRack = rackJson("boss", "boss", { section: "ready" });
	expect(stripTiming(readyRack.integration)).toEqual(stripTiming(readyHost.integration));
	expect(stripTiming(readyRack.workflows?.map((w) => w.integration))).toEqual(
		stripTiming(readyHost.workflows?.map((w) => w.integration)),
	);
	const readyText = rt.getWfText("boss", { section: "ready", include: ["integration"] });
	expect(previewSection(readyText)).toContain("Preview: branch (no-ff)");
	expect(previewSection(readyText)).toContain("Result: CONFLICT");

	// 4) Inherited parent pipeline worktree (wf-child parentPath = wt/wf-parent) previews against wf-parent's checkout.
	const childHost = hostJson("boss", { wfId: "wf-child" });
	expect(childHost.integration).toMatchObject({ verdict: "clean", mode: "no-ff", baseBranch: parentBranch });
	const childRack = rackJson("boss", "boss", { wfId: "wf-child" });
	expect(stripTiming(childRack)).toEqual(stripTiming(childHost));
	const childText = rt.getWfText("boss", { wfId: "wf-child", include: ["integration"] });
	expect(childText).toContain(`Base: ${parentBranch}@`);
	expect(childText).toContain("Preview: branch (no-ff)");
	expect(
		previewSection(
			readMemberTasksFromDisk(paths.root, "boss", "boss", "wf-child", 1, "all", undefined, undefined, "text", ["integration"]),
		),
	).toBe(previewSection(childText));

	// 5) Mixed targets (nested + root, and two different parents) fail closed as UNKNOWN with the batched hint on Host and Rack.
	for (const mixedIds of [["wf-eng-x", "wf-root"], ["wf-child", "wf-parent"]]) {
		const mixedHost = hostJson("boss", { wfIds: mixedIds });
		expect(mixedHost.integration?.verdict, `mixed ${mixedIds.join("+")} must fail closed`).toBe("unknown");
		expect(mixedHost.integration?.error ?? "").toContain("separate batches");
		expect(mixedHost.integration?.error ?? "").not.toContain("targetDir");
		const mixedRack = rackJson("boss", "boss", { wfIds: mixedIds });
		expect(stripTiming(mixedRack)).toEqual(stripTiming(mixedHost));
		const mixedText = rt.getWfText("boss", { wfIds: mixedIds, include: ["integration"] });
		expect(mixedText).toContain("Result: UNKNOWN");
		expect(
			readMemberTasksFromDisk(paths.root, "boss", "boss", undefined, 1, "all", undefined, undefined, "text", ["integration"], mixedIds),
		).toBe(mixedText);
	}

	// 6) The real merge uses the same target/strategy judgement: merging wf-eng-x into dept-eng conflicts (never silently squash-merged into master).
	const realMerge = rt.mergeWorktree("wf-eng-x");
	expect(realMerge.ok, `real merge should hit the previewed conflict: ${realMerge.message}`).toBe(false);
	expect(realMerge.message).toContain("conflict");
});

it("manager RPC worktree show integration and snapshot resolve each record's real merge target (inherited pipeline worktree, root worktree, dept worktree, authorization)", async () => {
	const dir = freshGitRepo("manager-rpc-integration-targets");
	writeFileSync(join(dir, "shared.txt"), ["line-1", "line-2", "line-3", ""].join("\n"));
	gitIn(dir, "add", "shared.txt");
	gitIn(dir, "commit", "-m", "shared fixture");
	const masterHead = gitIn(dir, "rev-parse", "HEAD");

	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "M1", role: "manager", department: "eng" },
		{ name: "m2", codename: "M2", role: "manager", department: "ops" },
		{ name: "w1", codename: "W1", role: "worker", department: "eng" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({ cwd: dir, sessionId: "[REDACTED]", deliverToBoss: () => true });
	trackRuntime(rt);
	const m1 = rt.reload().members.m1!;
	const m1Gen = m1.generation ?? 1;
	let rpcSeq = 0;
	const rpc = (actor: string, generation: number, action: "show" | "snapshot", extra: Record<string, unknown>) =>
		rt.handleMemberRpc(actor, {
			kind: "worktree",
			requestId: `req-rpc-${++rpcSeq}`,
			generation,
			action,
			...extra,
		} as never);

	// dept-eng exists (cut from master); wf-parent is a root-based pipeline worktree owned by m1/eng; wf-child was cut from wf-parent.
	const engInit = rt.ensureDepartmentWorktree("eng", { owner: "m1", assigner: "boss" });
	expect(engInit.ok).toBe(true);
	const engDept = engInit.ok ? engInit.record! : undefined;
	const engBranch = gitIn(engDept!.path, "rev-parse", "--abbrev-ref", "HEAD");

	const wtParent = createWorktree({ root: dir, taskId: "wf-parent", owner: "w1", department: "eng", assigner: "m1" });
	writeFileSync(join(wtParent.path, "p.txt"), "from-parent\n");
	gitIn(wtParent.path, "add", "p.txt");
	gitIn(wtParent.path, "commit", "-m", "wf-parent adds p");
	const parentBranch = gitIn(wtParent.path, "rev-parse", "--abbrev-ref", "HEAD");
	const wtChild = createWorktree({
		root: dir,
		taskId: "wf-child",
		owner: "w1",
		department: "eng",
		assigner: "m1",
		baseDir: wtParent.path,
		parentTaskId: "wf-parent",
	});
	// wf-parent advances shared.txt line 2 AFTER the child was cut; the child edits the same line -> conflict against the parent
	// pipeline branch, yet clean against master and dept-eng (the old forced sender-dept target reported CLEAN).
	writeFileSync(join(wtParent.path, "shared.txt"), ["line-1", "parent-line-2", "line-3", ""].join("\n"));
	gitIn(wtParent.path, "add", "shared.txt");
	gitIn(wtParent.path, "commit", "-m", "wf-parent edits shared line 2");
	const parentHead = gitIn(wtParent.path, "rev-parse", "HEAD");
	writeFileSync(join(wtChild.path, "shared.txt"), ["line-1", "child-line-2", "line-3", ""].join("\n"));
	gitIn(wtChild.path, "add", "shared.txt");
	gitIn(wtChild.path, "commit", "-m", "wf-child edits shared line 2");
	// Nested dept-eng worktree (clean against dept-eng) for branch/linear preview + snapshot consistency.
	const wtEngChild = createWorktree({
		root: dir,
		taskId: "wf-eng-y",
		owner: "w1",
		department: "eng",
		assigner: "m1",
		baseDir: engDept!.path,
	});
	writeFileSync(join(wtEngChild.path, "y.txt"), "from-y\n");
	gitIn(wtEngChild.path, "add", "y.txt");
	gitIn(wtEngChild.path, "commit", "-m", "wf-eng-y adds y");

	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		for (const [id, owner, ownerDepartment, status] of [
			["wf-parent", "m1", "eng", "awaiting_settlement"],
			["wf-child", "m1", "eng", "awaiting_settlement"],
			["wf-eng-y", "m1", "eng", "awaiting_settlement"],
		] as const) {
			ledger.workflows[id] = makeWf({ id, owner, ownerDepartment, status, worktreeId: id });
		}
		markDirty();
	});

	// 1) Inherited parent pipeline worktree: manager RPC show integration matches manager get_wf and the real merge target (conflict/no-ff/wf-parent).
	const childShow = await rpc("m1", m1Gen, "show", { taskId: "wf-child", integration: true });
	expect(childShow.ok, childShow.text).toBe(true);
	expect(childShow.details).toMatchObject({ verdict: "conflict", mode: "no-ff", baseBranch: parentBranch, baseHead: parentHead });
	expect(childShow.text).toContain("Preview: branch (no-ff)");
	expect(childShow.text).toContain(`Base: ${parentBranch}@${parentHead.slice(0, 8)}`);
	expect(childShow.text).toContain("Result: CONFLICT");
	expect(childShow.text).toContain("shared.txt");
	const mgrGetChild = JSON.parse(rt.getWfText("m1", { wfId: "wf-child", format: "json", include: ["integration"] })) as GetWfJsonSnapshot;
	expect(mgrGetChild.integration).toMatchObject({ verdict: "conflict", mode: "no-ff", baseBranch: parentBranch, baseHead: parentHead });
	const bossPreviewChild = rt.previewWorktreeIntegration(["wf-child"]);
	expect(bossPreviewChild).toMatchObject({ verdict: "conflict", mode: "no-ff", baseBranch: parentBranch, baseHead: parentHead });
	const realChildMerge = rt.mergeWorktree("wf-child");
	expect(realChildMerge.ok, `real merge should hit the previewed conflict: ${realChildMerge.message}`).toBe(false);
	expect(realChildMerge.message).toContain("conflict");

	// 2) The conflicting child snapshot is refused and never materializes a snapshot on the wrong (dept-eng/master) baseline.
	const snapsBefore = rt.worktreeList().filter((w) => w.kind === "snapshot").length;
	const childSnap = await rpc("m1", m1Gen, "snapshot", { taskId: "wf-child" });
	expect(childSnap.ok).toBe(false);
	expect(childSnap.text).toContain("conflict");
	expect(childSnap.details).toMatchObject({ verdict: "conflict", mode: "no-ff", baseBranch: parentBranch });
	expect(rt.worktreeList().filter((w) => w.kind === "snapshot").length).toBe(snapsBefore);

	// 3) Root-based wf-parent: show integration uses the real root target (master/squash, no-ff not forced) and snapshots on master@.
	const parentShow = await rpc("m1", m1Gen, "show", { taskId: "wf-parent", integration: true });
	expect(parentShow.ok, parentShow.text).toBe(true);
	expect(parentShow.details).toMatchObject({ verdict: "clean", mode: "squash", baseBranch: "master", baseHead: masterHead });
	expect(parentShow.text).toContain("Preview: branch (squash)");
	expect(parentShow.text).toContain(`Base: master@${masterHead.slice(0, 8)}`);
	const parentSnap = await rpc("m1", m1Gen, "snapshot", { taskId: "wf-parent" });
	expect(parentSnap.ok, parentSnap.text).toBe(true);
	expect(parentSnap.details).toMatchObject({ verdict: "clean", mode: "squash", baseBranch: "master", baseHead: masterHead });
	const parentSnapPath = String(parentSnap.details?.path ?? "");
	expect(existsSync(parentSnapPath), "snapshot checkout must exist").toBe(true);
	expect(readFileSync(join(parentSnapPath, "p.txt"), "utf8")).toContain("from-parent");
	expect(readFileSync(join(parentSnapPath, "shared.txt"), "utf8")).toContain("parent-line-2");
	const parentSnapRecord = rt.worktreeList().find((w) => w.taskId === parentSnap.details?.snapshotId);
	expect(parentSnapRecord?.parentPath, "root-baseline snapshot must not record a nested parent path").toBeUndefined();

	// 4) Nested dept-eng worktree: branch preview/snapshot target dept-eng with no-ff, matching the real merge target.
	const engChildShow = await rpc("m1", m1Gen, "show", { taskId: "wf-eng-y", integration: true });
	expect(engChildShow.ok, engChildShow.text).toBe(true);
	expect(engChildShow.details).toMatchObject({ verdict: "clean", mode: "no-ff", baseBranch: engBranch });
	const engChildSnap = await rpc("m1", m1Gen, "snapshot", { taskId: "wf-eng-y" });
	expect(engChildSnap.ok, engChildSnap.text).toBe(true);
	expect(engChildSnap.details).toMatchObject({ verdict: "clean", mode: "no-ff", baseBranch: engBranch });
	const engChildSnapPath = String(engChildSnap.details?.path ?? "");
	expect(readFileSync(join(engChildSnapPath, "y.txt"), "utf8")).toContain("from-y");

	// 5) dept-eng's own linear preview targets its real settlement destination (the root master branch), not the department worktree itself.
	const engLinear = await rpc("m1", m1Gen, "show", { taskId: "dept-eng", integration: true, strategy: "linear" });
	expect(engLinear.ok, engLinear.text).toBe(true);
	expect(engLinear.details).toMatchObject({ mode: "linear", baseBranch: "master" });
	expect(engLinear.text).toContain("Preview: linear");
	// units + no-ff stays refused with the linear hint.
	const unitsNoFf = await rpc("m1", m1Gen, "show", { taskId: "dept-eng", integration: true, units: [], strategy: "no-ff" });
	expect(unitsNoFf.ok).toBe(false);
	expect(unitsNoFf.text).toContain('requires strategy: "linear"');

	// 6) Authorization is unchanged: workers cannot run integration previews, cross-department managers get fail-closed UNKNOWN, missing ids stay unknown.
	const w1 = rt.reload().members.w1!;
	const workerShow = await rpc("w1", w1.generation ?? 1, "show", { taskId: "wf-child", integration: true });
	expect(workerShow.ok).toBe(false);
	expect(workerShow.text).toContain("only available to Boss and department managers");
	const m2 = rt.reload().members.m2!;
	const crossDept = await rpc("m2", m2.generation ?? 1, "show", { taskId: "wf-child", integration: true });
	expect(crossDept.ok).toBe(false);
	expect(crossDept.text).toContain("Result: UNKNOWN");
	const missingSnap = await rpc("m1", m1Gen, "snapshot", { taskId: "wf-does-not-exist" });
	expect(missingSnap.ok).toBe(false);
	expect(missingSnap.text).toContain("Snapshot not created");
});
