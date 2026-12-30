/**
 * Cross-ledger state reconciliation, terminal propagation, Catch-22 deadlock prevention,
 * startup consistency checks, and `/ordon doctor` / `/ordon reconcile` CLI preview/apply tests.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { handleDoctorCommand } from "../../src/extension/commands.ts";
import type { OrdonCommandDeps } from "../../src/extension/ordon.ts";
import { ordonPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createGetWfTool } from "../../src/tools/boss/get-wf.ts";
import {
	compareSemver,
	formatEnvironmentReadinessReport,
	inspectEnvironmentReadiness,
} from "../../src/workflow/env-doctor.ts";
import {
	archiveWorkflowRecord,
	mutateWorkflowLedger,
	readWorkflowHistoryMap,
	readWorkflowLedger,
	WORKFLOW_LEDGER_UNREADABLE_PREFIX,
} from "../../src/workflow/graph-store.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import type { RuntimeHost } from "../../src/workflow/runtime-types.ts";
import { closeOrphanedWorkflowStepTasksForHost } from "../../src/workflow/state-reconcile.ts";
import { readTaskHistory } from "../../src/workflow/task-history.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshTemplateRepo, trackRuntime } from "../helpers/fixture.ts";

function initRepo(tag: string): string {
	return freshTemplateRepo(tag, {
		branch: "master",
		files: { "src.ts": "export const v = 1;\n" },
		userEmail: "test@example.com",
		userName: "Test",
		commitMessage: "init",
	});
}

function makeRuntime(tag: string): { dir: string; paths: ReturnType<typeof ordonPaths>; rt: OrdonRuntime; warnings: string[] } {
	const dir = initRepo(tag);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Min", role: "worker", department: "" },
		{ name: "r1", codename: "Eva", role: "reviewer", department: "" },
	]);
	saveTeam(paths, team);

	const warnings: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		deliverToBoss: () => true,
		onWarning: (msg) => warnings.push(msg),
		idleCoalesceMs: 0,
		useConfigNotifyCoalesce: false,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setContext = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.abort = async () => {};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
	rt.pool.runTask = async () => await new Promise(() => {});
	return { dir, paths, rt, warnings };
}

function seedBossRootAndOrphanStep(rt: OrdonRuntime, paths: ReturnType<typeof ordonPaths>, opts: { wfId: string; stepTaskId: string; wfStatus: "completed" | "cancelled" }): string {
	const rootTaskId = "t-boss-root";
	const now = Date.now();
	// 1) Archive `wfId` directly into workflow-history.jsonl (simulating a workflow that already completed & archived).
	archiveWorkflowRecord(paths, {
		version: 3,
		id: opts.wfId,
		name: "archived-check",
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 0,
		contributors: [],
		status: opts.wfStatus,
		nodeCount: 1,
		edgeCount: 0,
		createdAt: now - 60_000,
		finishedAt: now - 10_000,
		nodeSummary: [
			{
				id: "step",
				kind: "agent",
				state: opts.wfStatus === "completed" ? "passed" : "cancelled",
				assignedMember: "r1",
				taskId: opts.stepTaskId,
				activations: 1,
			},
		],
	});
	// 2) Seed Boss root task AND the orphaned `pending_review` workflow step task in `tasks.json`.
	(
		rt as unknown as {
			tasks: {
				mutateAssignedTasks: (
					fn: (tasks: Map<string, Record<string, unknown>>, markDirty: () => void) => void,
				) => void;
			};
		}
	).tasks.mutateAssignedTasks((tasks, markDirty) => {
		tasks.set(rootTaskId, {
			taskId: rootTaskId,
			target: "boss",
			assigner: "boss",
			assignerLabel: "you",
			text: "Boss root mission",
			state: "active",
			stateRevision: 1,
			reportPath: `${paths.root}/root.md`,
			createdAt: now - 120_000,
			generation: 1,
		});
		tasks.set(opts.stepTaskId, {
			taskId: opts.stepTaskId,
			target: "r1",
			assigner: "boss",
			assignerLabel: "boss",
			parentTaskId: rootTaskId,
			rootTaskId,
			workflowId: opts.wfId,
			workflowNodeId: "step",
			workflowNodeKind: "eval",
			readOnly: true,
			text: "Review deliverable",
			state: "pending_review",
			reportedDone: true,
			lastReportText: "Looks good",
			stateRevision: 2,
			reportPath: `${paths.root}/step.md`,
			createdAt: now - 60_000,
			deliveredAt: now - 12_000,
			generation: 1,
		});
		markDirty();
	});
	rt.reload();
	return rootTaskId;
}

describe("state reconciliation, doctor preview/apply, and terminal propagation", () => {
	it("breaks the Catch-22 deadlock: closing Boss root automatically reconciles orphaned pending_review steps from already-archived workflows", async () => {
		const { paths, rt } = makeRuntime("reconcile-root-unblock");
		const rootId = seedBossRootAndOrphanStep(rt, paths, {
			wfId: "wf-archived-1",
			stepTaskId: "t-orphan-step-1",
			wfStatus: "completed",
		});

		// Preview detects BOTH the orphaned step task and the blocked Boss root, without mutating disk!
		const preview = await rt.reconcileState({ apply: false });
		expect(preview.applied).toBe(false);
		expect(preview.before.counts.autoFixable).toBeGreaterThanOrEqual(2);
		expect(preview.before.findings.map((f) => f.code)).toContain("ORPHAN_ARCHIVED_WF_TASK");
		expect(preview.before.findings.map((f) => f.code)).toContain("ROOT_BLOCKED_BY_ORPHANS");
		// Preview MUST be strictly read-only.
		expect(readTaskLedger(paths).has("t-orphan-step-1")).toBe(true);

		// Calling `finish_wf` on Boss root self-heals the orphaned archived-workflow step and succeeds!
		const finRoot = await rt.finishWf("boss", { wfId: rootId, outcome: "done", summary: "All done" });
		expect(finRoot.ok, finRoot.message).toBe(true);
		expect(readTaskLedger(paths).has(rootId)).toBe(false);
		expect(readTaskLedger(paths).has("t-orphan-step-1")).toBe(false);

		// Archived task history contains `t-orphan-step-1` exactly once (idempotent).
		const histEntries = readTaskHistory(paths).filter((h) => h.taskId === "t-orphan-step-1");
		expect(histEntries).toHaveLength(1);
		expect(histEntries[0]!.outcome).toBe("done");
	});

	it("breaks the Catch-22 when finish_wf is invoked directly on the archived wfId or orphaned step taskId (idempotent)", async () => {
		const { paths, rt } = makeRuntime("reconcile-finish-wf-direct");
		seedBossRootAndOrphanStep(rt, paths, {
			wfId: "wf-arch-a",
			stepTaskId: "t-step-a",
			wfStatus: "completed",
		});

		// 1) Calling `finish_wf` on the already-archived workflow reconciles its orphaned step row cleanly.
		const resWf = await rt.finishWf("boss", { wfId: "wf-arch-a" });
		expect(resWf.ok, resWf.message).toBe(true);
		expect(resWf.message).toContain("t-step-a");
		expect(readTaskLedger(paths).has("t-step-a")).toBe(false);

		// Second call (now truly clean) reports already archived without duplicating task history.
		const resWfAgain = await rt.finishWf("boss", { wfId: "wf-arch-a" });
		expect(resWfAgain.ok).toBe(false);
		expect(resWfAgain.message).toContain("already completed and archived");
		expect(readTaskHistory(paths).filter((h) => h.taskId === "t-step-a")).toHaveLength(1);

		// 2) Calling `finish_wf` directly on an orphaned step taskId whose workflow is already archived also succeeds!
		seedBossRootAndOrphanStep(rt, paths, {
			wfId: "wf-arch-b",
			stepTaskId: "t-step-b",
			wfStatus: "completed",
		});
		const resStep = await rt.finishWf("boss", { wfId: "t-step-b" });
		expect(resStep.ok, resStep.message).toBe(true);
		expect(resStep.message).toContain("Reconciled orphaned step task");
		expect(readTaskLedger(paths).has("t-step-b")).toBe(false);
	});

	it("previews archived-workflow orphan reconciliation without side effects for wfId and step-task paths", async () => {
		const { paths, rt } = makeRuntime("reconcile-finish-preview-archived");
		seedBossRootAndOrphanStep(rt, paths, {
			wfId: "wf-arch-prev",
			stepTaskId: "t-prev-step",
			wfStatus: "completed",
		});
		const taskHistoryBefore = readTaskHistory(paths).length;
		const wfHistoryBefore = readWorkflowHistoryMap(paths).size;

		const wfPrev = await rt.finishWf("boss", { wfId: "wf-arch-prev", preview: true });
		expect(wfPrev.preview).toBe(true);
		expect(wfPrev.ok, wfPrev.message).toBe(true);
		expect(wfPrev.message).toContain("[FINISH PREVIEW]");
		expect(wfPrev.message).toContain("READY");
		expect(wfPrev.message).toContain("orphaned step task");
		expect(wfPrev.message).toContain("t-prev-step");
		expect(wfPrev.messageZh).toContain("wf-arch-prev");
		expect(wfPrev.messageZh).not.toBe(wfPrev.message);
		expect(readTaskLedger(paths).has("t-prev-step")).toBe(true);
		expect(readTaskHistory(paths)).toHaveLength(taskHistoryBefore);
		expect(readWorkflowHistoryMap(paths).size).toBe(wfHistoryBefore);

		const stepPrev = await rt.finishWf("boss", { wfId: "t-prev-step", preview: true });
		expect(stepPrev.preview).toBe(true);
		expect(stepPrev.ok, stepPrev.message).toBe(true);
		expect(stepPrev.message).toContain("READY");
		expect(stepPrev.message).toContain("orphaned step task");
		expect(stepPrev.message).toContain("t-prev-step");
		expect(stepPrev.messageZh).toContain("t-prev-step");
		expect(stepPrev.messageZh).not.toBe(stepPrev.message);
		expect(readTaskLedger(paths).has("t-prev-step")).toBe(true);
		expect(readTaskHistory(paths)).toHaveLength(taskHistoryBefore);

		const settled = await rt.finishWf("boss", { wfId: "wf-arch-prev" });
		expect(settled.ok, settled.message).toBe(true);
		expect(settled.message).toContain("t-prev-step");
		expect(readTaskLedger(paths).has("t-prev-step")).toBe(false);
	});

	it("previews an already-archived workflow with no lingering steps as not settleable", async () => {
		const { paths, rt } = makeRuntime("reconcile-finish-preview-clean");
		const now = Date.now();
		archiveWorkflowRecord(paths, {
			version: 3,
			id: "wf-arch-clean",
			name: "archived-clean",
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: [],
			status: "completed",
			nodeCount: 1,
			edgeCount: 0,
			createdAt: now - 60_000,
			finishedAt: now - 10_000,
			nodeSummary: [{ id: "step", kind: "agent", state: "passed", assignedMember: "r1", activations: 1 }],
		});
		rt.reload();

		const prev = await rt.finishWf("boss", { wfId: "wf-arch-clean", preview: true });
		expect(prev.preview).toBe(true);
		expect(prev.ok).toBe(false);
		expect(prev.message).toContain("already completed and archived");
		expect(prev.message).not.toContain("not found");
		expect(prev.messageZh).toContain("wf-arch-clean");
		expect(prev.messageZh).not.toBe(prev.message);
	});

	it("reports direct non-boss task settlement preview as unsupported without side effects", async () => {
		const { paths, rt } = makeRuntime("reconcile-finish-preview-direct");
		const now = Date.now();
		(
			rt as unknown as {
				tasks: {
					mutateAssignedTasks: (
						fn: (tasks: Map<string, Record<string, unknown>>, markDirty: () => void) => void,
					) => void;
				};
			}
		).tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-direct", {
				taskId: "t-direct",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Direct task",
				state: "pending_review",
				reportedDone: true,
				stateRevision: 1,
				reportPath: `${paths.root}/direct.md`,
				createdAt: now - 1_000,
				generation: 1,
			});
			markDirty();
		});
		rt.reload();

		const prev = await rt.finishWf("boss", { wfId: "t-direct", preview: true });
		expect(prev.preview).toBe(true);
		expect(prev.ok).toBe(false);
		expect(prev.message).toContain("Direct task");
		expect(prev.message).toContain("not supported");
		expect(prev.message).not.toContain("READY");
		expect(prev.messageZh).toContain("t-direct");
		expect(prev.messageZh).not.toBe(prev.message);
		expect(readTaskLedger(paths).has("t-direct")).toBe(true);
	});

	it("auto-reconciles orphaned archived-workflow step tasks on runtime.start() restart", async () => {
		const { paths, rt, warnings } = makeRuntime("reconcile-startup");
		seedBossRootAndOrphanStep(rt, paths, {
			wfId: "wf-restart-1",
			stepTaskId: "t-restart-orphan",
			wfStatus: "completed",
		});
		expect(readTaskLedger(paths).has("t-restart-orphan")).toBe(true);

		rt.start();

		expect(readTaskLedger(paths).has("t-restart-orphan")).toBe(false);
		expect(warnings.some((w) => w.includes("t-restart-orphan"))).toBe(true);
		expect(readTaskHistory(paths).filter((h) => h.taskId === "t-restart-orphan")).toHaveLength(1);
	});

	it("supports /ordon doctor preview and --fix / reconcile --apply across orphaned steps, superseded steps, quiescent workflows, and manual missing worktrees", async () => {
		const { dir, paths, rt } = makeRuntime("reconcile-doctor-cli");
		seedBossRootAndOrphanStep(rt, paths, {
			wfId: "wf-doc-arch",
			stepTaskId: "t-doc-orphan",
			wfStatus: "completed",
		});
		// Also seed a quiescent running workflow (100% terminal nodes, stuck in `running`) AND a live workflow
		// referencing a superseded step task in `tasks.json`.
		const now = Date.now();
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows["wf-quiescent"] = {
				version: 3,
				id: "wf-quiescent",
				name: "stuck-running",
				owner: "boss",
				ownerDepartment: "",
				round: 1,
				reworkCount: 0,
				contributors: [],
				entryNodes: ["check"],
				outputNodes: ["check"],
				status: "running",
				nodes: {
					check: {
						id: "check",
						kind: "agent",
						state: "passed",
						pipe: "summary",
						target: "r1",
						readOnly: true,
						taskId: "t-superseded-check",
						verdict: "pass",
						activations: 1,
						updatedAt: now - 5_000,
					},
				},
				nodeOrder: ["check"],
				edges: [],
				edgeStates: {},
				edgeSeq: 0,
				activitySeq: 1,
				createdAt: now - 30_000,
				roundStartedAt: now - 30_000,
				updatedAt: now - 5_000,
			};
			markDirty();
		});
		(
			rt as unknown as {
				tasks: {
					mutateAssignedTasks: (
						fn: (tasks: Map<string, Record<string, unknown>>, markDirty: () => void) => void,
					) => void;
				};
			}
		).tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-superseded-check", {
				taskId: "t-superseded-check",
				target: "r1",
				assigner: "boss",
				assignerLabel: "boss",
				workflowId: "wf-quiescent",
				workflowNodeId: "check",
				workflowNodeKind: "eval",
				readOnly: true,
				text: "Check done",
				state: "pending_review",
				reportedDone: true,
				stateRevision: 2,
				reportPath: `${paths.root}/check.md`,
				createdAt: now - 30_000,
				generation: 1,
			});
			markDirty();
		});

		const notifications: Array<{ text: string; level: string }> = [];
		const deps = {
			ctx: {
				cwd: dir,
				ui: {
					notify: (text: string, level = "info") => notifications.push({ text, level }),
				},
			},
			runtime: rt,
			ui: { refresh: () => {} },
		} as unknown as OrdonCommandDeps;

		// 1) `/ordon doctor` (preview mode): reports exact planned state changes without mutating anything!
		await handleDoctorCommand([], deps);
		expect(notifications).toHaveLength(1);
		expect(notifications[0]!.text).toContain("preview only");
		expect(notifications[0]!.text).toContain("ORPHAN_ARCHIVED_WF_TASK");
		expect(notifications[0]!.text).toContain("SUPERSEDED_WF_STEP_TASK");
		expect(notifications[0]!.text).toContain("QUIESCENT_RUNNING_WF");
		expect(readTaskLedger(paths).has("t-doc-orphan")).toBe(true);
		expect(readTaskLedger(paths).has("t-superseded-check")).toBe(true);
		expect(readWorkflowLedger(paths).workflows["wf-quiescent"]?.status).toBe("running");

		// 2) `/ordon reconcile --apply`: applies all safe repairs idempotently!
		await handleDoctorCommand(["--apply"], deps);
		expect(notifications).toHaveLength(2);
		expect(notifications[1]!.text).toContain("reconcile complete");
		expect(readTaskLedger(paths).has("t-doc-orphan")).toBe(false);
		expect(readTaskLedger(paths).has("t-superseded-check")).toBe(false);
		expect(readWorkflowLedger(paths).workflows["wf-quiescent"]).toBeUndefined();
		expect(readWorkflowHistoryMap(paths).get("wf-quiescent")?.status).toBe("completed");

		// 3) Re-running `/ordon doctor` after apply reports 0 issues (100% idempotent)!
		await handleDoctorCommand([], deps);
		expect(notifications).toHaveLength(3);
		expect(notifications[2]!.text).toContain("all clear");
	});

	it("skips GHOST_RUNNING_NODE for paused-deferred agent nodes while still reporting plain unbound running nodes", async () => {
		const { paths, rt } = makeRuntime("reconcile-paused-deferred-ghost");
		const now = Date.now();
		const seedRunningAgentWf = (wfId: string, opts: { pausedDispatch?: boolean } = {}) => {
			mutateWorkflowLedger(paths, (ledger, markDirty) => {
				ledger.workflows[wfId] = {
					version: 3,
					id: wfId,
					name: "paused-deferred",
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
							state: "running",
							pipe: "summary",
							target: "w1",
							readOnly: true,
							activations: 1,
							...(opts.pausedDispatch ? { pausedDispatch: { feedback: "wait for resume" } } : {}),
							updatedAt: now - 5_000,
						},
					},
					nodeOrder: ["step"],
					edges: [],
					edgeStates: {},
					edgeSeq: 0,
					activitySeq: 1,
					createdAt: now - 30_000,
					roundStartedAt: now - 30_000,
					updatedAt: now - 5_000,
				};
				markDirty();
			});
		};

		seedRunningAgentWf("wf-paused-deferred", { pausedDispatch: true });
		const pausedReport = rt.inspectState();
		expect(pausedReport.counts.total, JSON.stringify(pausedReport.findings)).toBe(0);
		const reconciled = await rt.reconcileState({ apply: true });
		expect(reconciled.applied).toBe(false);
		expect(reconciled.after.counts.total).toBe(0);

		seedRunningAgentWf("wf-plain-unbound");
		const ghostReport = rt.inspectState();
		const ghost = ghostReport.findings.find((f) => f.code === "GHOST_RUNNING_NODE");
		expect(ghost?.subjectId).toBe("wf-plain-unbound/step");
		expect(ghost?.severity).toBe("error");
	});

	it("fails closed across orphan cleanup, doctor, temporary member/pool release, worktree prune, and Boss get_wf when workflows.json is corrupt", async () => {
		const { paths, rt } = makeRuntime("reconcile-corrupt-wf-ledger");
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "tmp1", codename: "Temp1", role: "worker", department: "", temporary: true },
			{ name: "tp1", codename: "Pool1", role: "explorer", department: "", temporary: true },
		]);
		team.members.tmp1!.autoReleasePending = true;
		saveTeam(paths, team);
		rt.reload();
		const poolRes = await rt.handlePoolAction("boss", {
			action: "create",
			name: "temp-pool",
			role: "explorer",
			members: ["tp1"],
			temporary: true,
		});
		expect(poolRes.ok, poolRes.message).toBe(true);
		const reloadedTeam = loadTeam(paths);
		const poolRec = reloadedTeam.pools!.find((p) => p.name === "temp-pool")!;
		poolRec.autoReleasePending = true;
		saveTeam(paths, reloadedTeam);
		rt.reload();

		// Launch a real workflow so a real `wf-*` pipeline worktree and step task exist on disk.
		const created = await rt.createWf("boss", { target: "w1", goal: "Edit src.ts", writeScope: ["src.ts"] });
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wtPath = rt.worktreeOf(wfId)!.path;
		expect(existsSync(wtPath)).toBe(true);

		const now = Date.now();
		// Also seed a delivered workflow step task in tasks.json (not pending) that would be deleted by fail-open cleanup.
		(
			rt as unknown as {
				tasks: {
					mutateAssignedTasks: (
						fn: (tasks: Map<string, Record<string, unknown>>, markDirty: () => void) => void,
					) => void;
				};
			}
		).tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-step-delivered", {
				taskId: "t-step-delivered",
				workflowId: wfId,
				workflowNodeId: "step",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Delivered workflow step",
				state: "pending_review",
				stateRevision: 1,
				reportedDone: true,
				reportPath: `${paths.root}/step.md`,
				createdAt: now - 5_000,
				generation: 1,
			});
			markDirty();
		});

		// Corrupt workflows.json on disk.
		writeFileSync(paths.workflows, "{ broken workflow ledger", "utf8");

		// 1) Orphan step cleanup & doctor/reconcile MUST fail closed and NEVER delete the delivered step task!
		const host = (rt as unknown as { host: RuntimeHost }).host;
		const orphanRes = closeOrphanedWorkflowStepTasksForHost(host, { allowReportedInFlight: true });
		expect(orphanRes.closed).toEqual([]);
		expect(readTaskLedger(paths).has("t-step-delivered")).toBe(true);

		const doctor = rt.inspectState();
		expect(doctor.counts.autoFixable).toBe(0);
		expect(doctor.counts.manual).toBe(1);
		expect(doctor.findings[0]?.code).toBe("WORKFLOW_LEDGER_CORRUPT");
		expect(doctor.findings.some((f) => f.code === "ORPHAN_MISSING_WF_TASK")).toBe(false);

		const reconciled = await rt.reconcileState({ apply: true });
		expect(reconciled.applied).toBe(false);
		expect(reconciled.appliedCount).toBe(0);
		expect(readTaskLedger(paths).has("t-step-delivered")).toBe(true);

		// 2) Temporary member release & temporary pool sweep MUST fail closed (never fire/dissolve while workflows.json is unreadable)!
		await (rt as unknown as { retryDeferredTemporaryReleases: () => Promise<void> }).retryDeferredTemporaryReleases();
		const teamAfterRetry = loadTeam(paths);
		expect(teamAfterRetry.members.tmp1).toBeTruthy();
		expect(teamAfterRetry.pools?.some((p) => p.name === "temp-pool")).toBe(true);

		// 3) Worktree prune MUST fail closed and keep the workflow worktree untouched!
		const pruned = rt.pruneWorktrees();
		expect(pruned.ok).toBe(false);
		expect(pruned.prunedIds).not.toContain(wfId);
		expect(pruned.kept.some((k) => k.taskId === wfId)).toBe(true);
		expect(existsSync(wtPath)).toBe(true);

		// 4) Boss `get_wf` tool fails closed symmetrically with Rack (`isError: true`, `details.ok: false`) across text, json, and definition!
		const bossGetWf = createGetWfTool(() => rt);
		for (const params of [
			{},
			{ format: "json" as const },
			{ wfId, format: "definition" as const },
		]) {
			const res = await bossGetWf.execute("tc-corrupt-wf", params, undefined, undefined, {} as never);
			const text = res.content[0]?.type === "text" ? res.content[0].text : "";
			expect(text.startsWith(WORKFLOW_LEDGER_UNREADABLE_PREFIX), `params=${JSON.stringify(params)} text=${text}`).toBe(true);
			expect(res.isError).toBe(true);
			expect(res.details).toMatchObject({ ok: false });
		}
		// Profiles query does not require workflows.json and keeps working.
		const profRes = await bossGetWf.execute("tc-corrupt-prof", { section: "profiles" }, undefined, undefined, {} as never);
		expect(profRes.isError).toBeFalsy();
	});

	it("inspectEnvironmentReadiness reports ready / warnings / blocking issues read-only without mutating disk", () => {
		expect(compareSemver("v24.0.0", "22.19.0")).toBe(1);
		expect(compareSemver("v22.19.0", "22.19.0")).toBe(0);
		expect(compareSemver("v22.18.9", "22.19.0")).toBe(-1);

		// Brand-new project with no `.pi/ordon/` directory: doctor MUST NOT create any files or dirs.
		const dir = initRepo("env-doctor-clean");
		const paths = ordonPaths(dir);
		expect(existsSync(paths.root)).toBe(false);

		const clean = inspectEnvironmentReadiness(paths, {
			nodeVersion: "v24.2.0",
			isSourceEntry: () => true,
			typescriptSupported: () => true,
			probeGit: () => ({
				available: true,
				version: "2.45.0",
				insideRepo: true,
				hasHead: true,
				branch: "main",
				detachedHead: false,
				worktreeOk: true,
				worktreeCount: 1,
			}),
			inspectVersion: () => ({
				packageVersion: "0.8.12",
				loadedFrom: "src",
				drifted: false,
				summary: "abc12345 (v0.8.12, src)",
			}),
			sandboxAvailable: () => true,
			globalConfigFile: "",
		});
		expect(clean.status).toBe("ready");
		expect(clean.counts).toEqual({ ok: 9, warn: 0, error: 0 });
		expect(existsSync(paths.root)).toBe(false);

		const cleanEn = formatEnvironmentReadinessReport(clean, "en");
		expect(cleanEn).toContain("Ordon Environment");
		expect(cleanEn).toContain("✓ Node.js v24.2.0");
		expect(cleanEn).toContain("✓ TypeScript runtime");
		expect(cleanEn).toContain("✓ Git repository (main)");
		expect(cleanEn).toContain("✓ Worktree support");
		expect(cleanEn).toContain("✓ Worker model configured");
		expect(cleanEn).toContain("✓ Explorer model configured");
		expect(cleanEn).toContain("Ready to start");

		// Warning state: sandbox falls back to allowlist + runtime drift + explicit role models.
		mkdirSync(join(dir, ".pi", "ordon"), { recursive: true });
		writeFileSync(
			paths.projectConfig,
			JSON.stringify({
				roleModels: { worker: "anthropic/claude-sonnet-4", explorer: "openai/gpt-5-mini:low" },
			}),
			"utf8",
		);
		const warned = inspectEnvironmentReadiness(paths, {
			nodeVersion: "v24.2.0",
			platform: "linux",
			isSourceEntry: () => true,
			typescriptSupported: () => true,
			probeGit: () => ({
				available: true,
				insideRepo: true,
				hasHead: true,
				branch: "main",
				detachedHead: false,
				worktreeOk: true,
			}),
			inspectVersion: () => ({
				packageVersion: "0.8.12",
				loadedFrom: "src",
				loadedCommit: "11111111aaaa",
				sourceHead: "22222222bbbb",
				drifted: true,
				driftState: "ahead",
				aheadCommits: 3,
				summary: "11111111 -> 22222222",
			}),
			sandboxAvailable: () => false,
			globalConfigFile: "",
		});
		expect(warned.status).toBe("ready_with_warnings");
		expect(warned.counts.warn).toBe(2);
		expect(warned.counts.error).toBe(0);
		const warnedEn = formatEnvironmentReadinessReport(warned, "en");
		expect(warnedEn).toContain("Worker model configured (anthropic/claude-sonnet-4)");
		expect(warnedEn).toContain("Explorer model configured (openai/gpt-5-mini:low)");
		expect(warnedEn).toContain("⚠ Read-only execution falls back to allowlist");
		expect(warnedEn).toContain("⚠ Runtime version drift");
		const warnedZh = formatEnvironmentReadinessReport(warned, "zh");
		expect(warnedZh).toContain("Ordon");
		expect(warnedZh).toContain("bwrap");
		expect(warnedZh).not.toBe(warnedEn);
		expect(warnedZh).toMatch(/[\u4e00-\u9fff]/);

		// Blocking state: old Node + Amaro disabled with no dist + corrupt project config.
		writeFileSync(paths.projectConfig, "{ invalid json", "utf8");
		const blocked = inspectEnvironmentReadiness(paths, {
			nodeVersion: "v20.11.0",
			isSourceEntry: () => true,
			typescriptSupported: () => false,
			distEntry: () => undefined,
			probeGit: () => ({
				available: true,
				insideRepo: false,
				hasHead: false,
				detachedHead: false,
				worktreeOk: false,
			}),
			inspectVersion: () => ({ packageVersion: "0.8.12", loadedFrom: "src", drifted: false, summary: "v0.8.12" }),
			sandboxAvailable: () => true,
			globalConfigFile: "",
		});
		expect(blocked.status).toBe("blocked");
		expect(blocked.counts.error).toBe(3);
		expect(formatEnvironmentReadinessReport(blocked, "en")).toContain("Not ready (3 blocking issues)");
	});

	it("/ordon doctor --env runs read-only env check, default doctor combines env + state, and --env --fix is refused", async () => {
		const { dir, rt } = makeRuntime("doctor-env-cli");
		const notifications: Array<{ text: string; level: string }> = [];
		const deps = {
			ctx: {
				cwd: dir,
				ui: {
					notify: (text: string, level = "info") => notifications.push({ text, level }),
				},
			},
			runtime: rt,
			ui: { refresh: () => {} },
		} as unknown as OrdonCommandDeps;

		await handleDoctorCommand(["--env"], deps);
		expect(notifications).toHaveLength(1);
		expect(notifications[0]!.text).toContain("Ordon Environment");
		expect(notifications[0]!.text).not.toContain("Ordon state doctor");

		await handleDoctorCommand([], deps);
		expect(notifications).toHaveLength(2);
		expect(notifications[1]!.text).toContain("Ordon Environment");
		expect(notifications[1]!.text).toContain("Ordon state doctor");

		await handleDoctorCommand(["--env", "--fix"], deps);
		expect(notifications).toHaveLength(3);
		expect(notifications[2]!.level).toBe("warning");
		expect(notifications[2]!.text).toContain("strictly read-only");
	});
});
