/**
 * Regression tests for line-1 workflow audit fixes (BUG-01, BUG-02, BUG-09, BUG-10, BUG-15, BUG-16, BUG-17).
 *
 * Each case reproduces the exact refusal/edge condition described by the audit so a regression fails loudly.
 */

import { closeSync, existsSync, mkdirSync, openSync, writeFileSync, writeSync } from "node:fs";
import { join, sep } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import type { Member } from "../../src/team/types.ts";
import {
	onLinkedReviewSettledForAcceptanceForHost,
	startAcceptancePipelineForHost,
	type AcceptancePipelineHooks,
	type StartAcceptancePipelineOptions,
} from "../../src/workflow/acceptance-pipeline.ts";
import { computeWorktreeContentFingerprint, type AcceptanceRunner } from "../../src/workflow/acceptance-runner.ts";
import { replyToManagerForHost } from "../../src/workflow/delivery/member-rpc.ts";
import { refreshRepoSkeleton, toRepoRelevantPath } from "../../src/workflow/repo-map.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { AssignedTaskRecord, RuntimeHost } from "../../src/workflow/runtime-types.ts";
import type { TaskDependency } from "../../src/workflow/task-deps.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import type { DependencyReconcileHooks } from "../../src/workflow/tasks/dependencies.ts";
import { reconcileDependentTasksForHost } from "../../src/workflow/tasks/dependencies.ts";
import { archiveFile, departmentArchiveFile, writeArchive, writeDepartmentArchive } from "../../src/workflow/suspend.ts";
import { buildTeam, freshGitProject, runtimeInternals, seedLedger, stubPool } from "./_ledger-fixture.ts";
import { freshRepo } from "./_worktree-fixture.ts";

// ---------------------------------------------------------------- BUG-01

it("BUG-01: a streaming-context-reset rework refusal leaves the ledger worktreeClaim untouched", async () => {
	const fixture = freshGitProject("line1-bug01");
	buildTeam(fixture);
	const claim = {
		path: "/tmp/steward-old-claim",
		createdAt: 111,
		ownerPid: 4242,
		ownerInstanceId: "inst-before",
	};
	seedLedger(fixture.paths, [
		{
			taskId: "t-claim",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			state: "pending_review",
			reportedDone: true,
			createdAt: 1,
			worktreeClaim: claim,
		},
	]);
	const rt = runtimeInternals(
		new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-bug01", deliverToBoss: () => {} }),
	);
	stubPool(rt);
	rt.tasks.reloadAssignedTasks();
	rt.pending.set("t-claim", {
		taskId: "t-claim",
		target: "w1",
		assigner: "boss",
		text: "running round",
		cancellation: new AbortController(),
		generation: 1,
		sender: "boss",
		acceptedAt: 1,
		started: { at: 2 },
		dirReady: true,
	});

	const result = await rt.reworkTask("boss", "t-claim", "rework with a context reset", undefined, undefined, {
		contextMode: "fresh",
	});

	expect(result.ok, JSON.stringify(result)).toBe(false);
	expect(result.message).toContain('Cannot apply contextMode="fresh"');
	expect(readTaskLedger(fixture.paths).get("t-claim")?.worktreeClaim).toEqual(claim);
});

// ---------------------------------------------------------------- BUG-02

it("BUG-02: a refused finish_task keeps the running acceptance pipeline alive, while a successful settle cancels it", async () => {
	const fixture = freshGitProject("line1-bug02");
	buildTeam(fixture);
	seedLedger(fixture.paths, [
		{
			taskId: "t-fin-accept",
			target: "w1",
			assigner: "m_fix",
			assignerLabel: "Lao Zhou",
			assignerDepartment: "Fix section",
			state: "pending_review",
			reportedDone: true,
			text: "delivered",
			createdAt: 1,
		},
	]);
	const rt = runtimeInternals(
		new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-bug02", deliverToBoss: () => {} }),
	);
	stubPool(rt);
	rt.tasks.reloadAssignedTasks();
	const cancelled: string[] = [];
	const acceptanceRunner = (rt as unknown as { acceptanceRunner: { cancel(taskId: string): boolean } }).acceptanceRunner;
	acceptanceRunner.cancel = (taskId: string) => {
		cancelled.push(taskId);
		return true;
	};

	const refused = await rt.finishTask("m_fix", "t-fin-accept", { message: "not allowed without merge" });
	expect(refused.ok, JSON.stringify(refused)).toBe(false);
	expect(cancelled, "a refused finish must not abort the acceptance checks").toEqual([]);

	const settled = await rt.finishTask("m_fix", "t-fin-accept");
	expect(settled.ok, settled.message).toBe(true);
	expect(cancelled, "the accepted settlement cancels the acceptance run once").toEqual(["t-fin-accept"]);
});

// ---------------------------------------------------------------- BUG-09

it("BUG-09: the untracked fingerprint covers the whole file, not just a bounded byte window", () => {
	const dir = freshRepo("line1-bug09");
	const file = join(dir, "big-untracked.bin");
	const size = 1024 * 1024 + 64;
	const payload = Buffer.alloc(size, 7);
	writeFileSync(file, payload);
	const first = computeWorktreeContentFingerprint(dir);
	expect(first).toBeDefined();
	expect(computeWorktreeContentFingerprint(dir), "an unchanged file keeps a stable fingerprint").toBe(first);

	// A change past any small leading window (the file tail) must alter the fingerprint.
	const tail = openSync(file, "r+");
	try {
		writeSync(tail, Buffer.from([9]), 0, 1, size - 1);
	} finally {
		closeSync(tail);
	}
	const afterTail = computeWorktreeContentFingerprint(dir);
	expect(afterTail, "a tail change beyond the old capped window alters the fingerprint").not.toBe(first);

	// A change inside the leading window must also alter the fingerprint.
	const head = openSync(file, "r+");
	try {
		writeSync(head, Buffer.from([9]), 0, 1, 0);
	} finally {
		closeSync(head);
	}
	const afterHead = computeWorktreeContentFingerprint(dir);
	expect(afterHead, "a head change alters the fingerprint").not.toBe(first);
	expect(afterHead, "distinct byte regions produce distinct fingerprints").not.toBe(afterTail);
});

// ---------------------------------------------------------------- BUG-10

it("BUG-10: archive writers use atomic replacement and never take over an occupied temp path", () => {
	const dir = freshRepo("line1-bug10", false);
	const paths = stewardPaths(dir);
	const firedAt = Date.UTC(2026, 0, 1);
	const file = {
		version: 1 as const,
		name: "alex",
		codename: "Alex",
		role: "worker",
		department: "docs",
		reason: "fire" as const,
		firedAt,
		deadline: firedAt + 60_000,
		sessionFile: "session.jsonl",
		tasks: [],
		reports: [],
		summary: "handover notes",
	};
	const archivePath = archiveFile(paths, file.name, firedAt);
	const occupiedArchiveTmp = `${archivePath}.${process.pid}.tmp`;
	mkdirSync(occupiedArchiveTmp, { recursive: true });
	expect(() => writeArchive(paths, file), "an occupied tmp occupant must fail the atomic write").toThrow();

	const deptFile = departmentArchiveFile(paths, "docs", firedAt);
	const occupiedDeptTmp = `${deptFile}.${process.pid}.tmp`;
	mkdirSync(occupiedDeptTmp, { recursive: true });
	expect(() =>
		writeDepartmentArchive(paths, "docs", [{ file, path: archivePath }], "dissolved", { board: "# Board" }),
	).toThrow();
	expect(existsSync(archivePath), "a refused archive write must not publish a partial file").toBe(false);
	expect(existsSync(deptFile), "a refused department archive write must not publish a partial file").toBe(false);
});

// ---------------------------------------------------------------- BUG-15

it("BUG-15: repo-relative path mapping still rejects real parent escapes and accepts in-root paths", () => {
	const dir = freshRepo("line1-bug15");
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "src", "x.ts"), "export function configSmoke() { return 1; }\n");
	expect(toRepoRelevantPath(dir, "../outside/x.ts"), "a real parent escape is rejected").toBeUndefined();
	expect(toRepoRelevantPath(dir, "src/x.ts"), "a normal in-root relative path is accepted").toBe("src/x.ts");
	expect(toRepoRelevantPath(dir, ".."), "the bare parent path is rejected").toBeUndefined();
	// `..config/x.ts` passes the parent-escape containment check (it is not `..` + separator) but is later dropped by the hidden dot-segment ignore.
	expect(toRepoRelevantPath(dir, "..config/x.ts"), "a dot-prefixed directory is filtered by the hidden-path ignore").toBeUndefined();
	expect(toRepoRelevantPath(dir, "..a"), "a hidden dot-prefixed file is filtered").toBeUndefined();
	expect(toRepoRelevantPath(dir, "a..b/c.ts"), "an internal `..` sequence is not a parent escape").toBe("a..b/c.ts");
	expect(toRepoRelevantPath(dir, "..\\outside.ts"), "a backslash traversal hint is rejected under both separator semantics").toBeUndefined();
	const backslashHint = "src\\..\\safe.ts";
	expect(
		toRepoRelevantPath(dir, backslashHint),
		"a backslash path follows the current platform separator semantics",
	).toBe(sep === "\\" ? "safe.ts" : backslashHint);
	const paths = stewardPaths(dir);
	const written = refreshRepoSkeleton(paths, dir, { hintPath: "src/x.ts" });
	expect(written, "a normal in-root path still refreshes the repo map").toBeDefined();
});

// ---------------------------------------------------------------- BUG-16

it("BUG-16: a failed handover write reports no persisted receipt instead of claiming success", async () => {
	const warnings: string[] = [];
	const queued: Array<{ owner: string; item: unknown; options: unknown }> = [];
	const member = {
		name: "m1",
		codename: "Ada",
		role: "manager",
		department: "docs",
		generation: 1,
	} as Member;
	const host = {
		reload: () => ({ members: { m1: member } }),
		stopped: false,
		stoppingMembers: new Set<string>(),
		pausedTarget: () => true,
		queueHandover: () => false,
		onWarning: (message: string) => {
			warnings.push(message);
		},
		followUpBatcher: {
			enqueue: (owner: string, item: unknown, options?: unknown) => {
				queued.push({ owner, item, options });
				return { action: "buffered", count: 1 };
			},
		},
	} as unknown as RuntimeHost;

	await replyToManagerForHost(host, { name: "m1", generation: 1 }, "hello");

	expect(warnings.join("\n")).toContain("re-queued");
	expect(queued).toHaveLength(1);
	expect(queued[0]?.owner).toBe("m1");
	expect(queued[0]?.options).toEqual({ allowSteer: false });
	expect((queued[0]?.item as { kind?: string; from?: string; text?: string }).kind).toBe("receipt");
	expect((queued[0]?.item as { text?: string }).text).toContain("hello");
});

// ---------------------------------------------------------------- BUG-17

it("BUG-17: a dependency chain deeper than 32 rounds fully activates on progress", () => {
	const tasks = new Map<string, AssignedTaskRecord>();
	const row = (index: number, dependsOn?: TaskDependency[]): AssignedTaskRecord =>
		({
			taskId: `t-${String(index).padStart(2, "0")}`,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			state: index === 33 ? "pending_review" : "queued",
			text: `goal ${index}`,
			createdAt: index + 1,
			reportPath: `/tmp/steward-line1-${index}.md`,
			...(index === 33 ? { reportedDone: true } : { waitingDependency: true }),
			...(dependsOn ? { dependsOn } : {}),
		}) as AssignedTaskRecord;

	// 33 waiting tasks form a chain t-00 -> t-01 -> ... -> t-32 -> t-33 (already delivered).
	for (let i = 0; i <= 32; i += 1) {
		const entry = row(i, [{ taskId: `t-${String(i + 1).padStart(2, "0")}`, condition: "delivered" }]);
		tasks.set(entry.taskId, entry);
	}
	const done = row(33);
	tasks.set(done.taskId, done);

	const pending = new Map<string, unknown>();
	const hooks = {
		reloadAssignedTasks: () => {},
		mutateAssignedTasks: (mutator: (map: Map<string, AssignedTaskRecord>, markDirty: () => void) => unknown) => ({
			applied: true,
			value: mutator(tasks, () => {}),
		}),
		newPendingTask: (target: string, text: string) => ({ target, text, cancellation: new AbortController() }),
		queueTask: (taskId: string) => {
			const live = tasks.get(taskId);
			if (live) {
				live.state = "pending_review";
				live.reportedDone = true;
			}
			return Promise.resolve();
		},
	} as unknown as DependencyReconcileHooks;
	const host = {
		closing: false,
		stopped: false,
		isPaused: false,
		paths: { taskHistory: "" },
		reload: () => {},
		assignedTasks: tasks,
		taskStore: { readFault: undefined },
		team: { members: { w1: { name: "w1", codename: "Alex", role: "worker", department: "", generation: 1 } } },
		options: { sessionId: undefined },
		pending,
		stoppingMembers: new Set<string>(),
		taskQueues: new Map<string, Promise<void>>(),
		isSerialTask: () => false,
		codenameOf: () => "Alex",
		emitViz: () => {},
		syncMemberContext: async () => {},
		clearAutoReleasePending: () => {},
		onWarning: () => {},
		armTailAlertWake: () => {},
		onChange: () => {},
	} as unknown as RuntimeHost;

	const result = reconcileDependentTasksForHost(host, hooks);
	expect(result.activated.length, "every waiting link of the chain must activate").toBe(33);
	expect([...tasks.values()].filter((task) => task.waitingDependency === true)).toHaveLength(0);
});

it("BUG-02: a task in finishingTasks skips pipeline review/rework dispatch and stale cards after checks finish", async () => {
	const fixture = freshGitProject("line1-bug02-finishing");
	const taskId = "t-finishing-accept";
	const record = {
		taskId,
		target: "w1",
		targetLabel: "Alex",
		assigner: "boss",
		assignerLabel: "boss",
		state: "pending_review",
		deliverableVersion: 1,
		text: "delivered work",
		createdAt: 1,
		reportPath: join(fixture.paths.root, "reports", `${taskId}.md`),
		acceptance: { checks: ["echo check"], review: "required", autoRework: { maxRounds: 2, on: ["check_failed"] } },
	} as unknown as AssignedTaskRecord;
	const tasks = new Map([[taskId, record]]);
	const finishingTasks = new Set<string>();
	const cards: string[] = [];
	const reworkCalls: string[] = [];
	const reviewCalls: string[] = [];
	let finishCheck: (() => void) | undefined;
	let runOptions: { onCheckCompleted?: (res: { command: string; ok: boolean; durationMs: number }) => void } | undefined;
	const host = {
		cwd: fixture.dir,
		paths: fixture.paths,
		closing: false,
		stopped: false,
		isPaused: false,
		config: { acceptance: DEFAULT_CONFIG.acceptance },
		assignedTasks: tasks,
		team: { members: {} },
		stoppingMembers: new Set<string>(),
		codenameOf: (name: string) => name,
		worktreeOf: () => undefined,
		homeWorktreeOf: () => undefined,
		reload: () => {},
		reloadAssignedTasks: () => {},
		mutateAssignedTasks: (fn: (taskMap: typeof tasks, markDirty: () => void) => unknown) => ({
			applied: true,
			value: fn(tasks, () => {}),
		}),
	} as unknown as RuntimeHost;
	const hooks = {
		acceptanceRunner: {
			runChecks: (options: { onCheckCompleted?: (res: { command: string; ok: boolean; durationMs: number }) => void }) => {
				runOptions = options;
				return new Promise((resolve) => {
					finishCheck = () =>
						resolve({
							aborted: false,
							ok: false,
							results: [{ command: "echo check", ok: false, exitCode: 1, durationMs: 1 }],
							firstFailure: { command: "echo check", ok: false, exitCode: 1, durationMs: 1 },
						});
				});
			},
		} as unknown as AcceptanceRunner,
		dispatchingAcceptanceReviews: new Set<string>(),
		finishingTasks,
		resolveWorktreeDepartment: () => undefined,
		hasQueuedTasksForMember: () => false,
		createReviewTask: async (reviewer: string, _owner: string, subjectTaskId: string) => {
			reviewCalls.push(`${reviewer}:${subjectTaskId}`);
			return { taskId: "review-should-not-exist" };
		},
		reworkTask: async (_from: string, id: string) => {
			reworkCalls.push(id);
			return { ok: true, taskId: id, target: "w1", codename: "Alex", message: "dispatched" };
		},
		announceToBoss: (text: string) => {
			cards.push(text);
			return true;
		},
		deliverReceipt: (_route: string, text: string) => {
			cards.push(text);
			return { delivered: true } as never;
		},
		onChange: () => {},
	} as unknown as AcceptancePipelineHooks;
	const options: StartAcceptancePipelineOptions = {
		taskId,
		version: 1,
		routeTarget: "boss",
		target: "w1",
		targetLabel: "Alex",
		hasWorktree: false,
		spec: record.acceptance,
	};
	startAcceptancePipelineForHost(host, hooks, options);
	expect(finishCheck, "precondition: the pipeline started its async checks").toBeDefined();
	// The check completes while running; finish_task then enters its wrap-up/settleWorktree await window before the runner resolves.
	runOptions?.onCheckCompleted?.({ command: "echo check", ok: false, durationMs: 1 });
	finishingTasks.add(taskId);
	finishCheck?.();
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(reworkCalls, "a finishing task must not dispatch automated acceptance rework").toEqual([]);
	expect(cards, "a finishing task must not receive a stale [ACCEPT BLOCKED] card").toEqual([]);
	expect(reviewCalls, "a finishing task must not dispatch a linked review").toEqual([]);
	expect(record.acceptanceState?.stage, "the pipeline must leave the row untouched while finish_task owns it").toBe("verifying");

	// Same guard on the linked-review settlement entry: no card text and no auto-rework scheduling while finishing.
	record.acceptanceState = {
		forVersion: 1,
		stage: "reviewing",
		reviewTaskId: "rev-1",
		reviewer: "rey",
		checks: [],
		reviewDecision: "required",
		startedAt: 1,
		updatedAt: 1,
	};
	const linked = onLinkedReviewSettledForAcceptanceForHost(host, hooks, {
		subjectTaskId: taskId,
		reviewTaskId: "rev-1",
		reviewer: "rey",
		reviewerLabel: "Rey",
		verdictStatus: "changes_required",
		reviewSummary: "needs fixes",
	});
	expect(linked, "a finishing subject must not emit an acceptance card or auto-rework decision").toBeUndefined();
	expect(reworkCalls).toEqual([]);
});

it("BUG-02: a finishing task skips linked review dispatch after passing acceptance checks", async () => {
	const fixture = freshGitProject("line1-bug02-finishing-review");
	const taskId = "t-finishing-review";
	const record = {
		taskId,
		target: "w1",
		targetLabel: "Alex",
		assigner: "boss",
		assignerLabel: "boss",
		state: "pending_review",
		deliverableVersion: 1,
		text: "delivered work",
		createdAt: 1,
		reportPath: join(fixture.paths.root, "reports", `${taskId}.md`),
		acceptance: { checks: ["echo check"], review: "required" },
	} as unknown as AssignedTaskRecord;
	const tasks = new Map([[taskId, record]]);
	const finishingTasks = new Set<string>();
	const cards: string[] = [];
	const reviewCalls: string[] = [];
	let resolveChecks: (() => void) | undefined;
	const host = {
		cwd: fixture.dir,
		paths: fixture.paths,
		closing: false,
		stopped: false,
		isPaused: false,
		config: { acceptance: DEFAULT_CONFIG.acceptance },
		assignedTasks: tasks,
		team: { members: {} },
		stoppingMembers: new Set<string>(),
		codenameOf: (name: string) => name,
		worktreeOf: () => undefined,
		homeWorktreeOf: () => undefined,
		reload: () => {},
		reloadAssignedTasks: () => {},
		mutateAssignedTasks: (fn: (taskMap: typeof tasks, markDirty: () => void) => unknown) => ({
			applied: true,
			value: fn(tasks, () => {}),
		}),
	} as unknown as RuntimeHost;
	const hooks = {
		acceptanceRunner: {
			runChecks: () =>
				new Promise((resolve) => {
					resolveChecks = () =>
						resolve({
							aborted: false,
							ok: true,
							results: [{ command: "echo check", ok: true, exitCode: 0, durationMs: 1 }],
						});
				}),
		} as unknown as AcceptanceRunner,
		dispatchingAcceptanceReviews: new Set<string>(),
		finishingTasks,
		resolveWorktreeDepartment: () => undefined,
		hasQueuedTasksForMember: () => false,
		createReviewTask: async (reviewer: string, _owner: string, subjectTaskId: string) => {
			reviewCalls.push(`${reviewer}:${subjectTaskId}`);
			return { taskId: "review-should-not-exist" };
		},
		reworkTask: async (_from: string, id: string) => ({ ok: true, taskId: id, target: "w1", codename: "Alex", message: "dispatched" }),
		announceToBoss: (text: string) => {
			cards.push(text);
			return true;
		},
		deliverReceipt: (_route: string, text: string) => {
			cards.push(text);
			return { delivered: true } as never;
		},
		onChange: () => {},
	} as unknown as AcceptancePipelineHooks;
	startAcceptancePipelineForHost(host, hooks, {
		taskId,
		version: 1,
		routeTarget: "boss",
		target: "w1",
		targetLabel: "Alex",
		hasWorktree: false,
		spec: record.acceptance,
	});
	expect(resolveChecks, "precondition: the pipeline started its async checks").toBeDefined();
	finishingTasks.add(taskId);
	resolveChecks?.();
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(reviewCalls, "a finishing task must not dispatch a linked review after checks pass").toEqual([]);
	expect(cards, "a finishing task must not emit a stale [ACCEPT] card").toEqual([]);
	expect(record.acceptanceState?.stage, "the pipeline must leave the row in verifying while finish_task owns it").toBe("verifying");
});

it("BUG-02: the runtime acceptance hooks share the task controller's finishingTasks set", () => {
	const fixture = freshGitProject("line1-bug02-wiring");
	const rt = runtimeInternals(
		new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-bug02-wiring", deliverToBoss: () => {} }),
	);
	stubPool(rt);
	const hooks = (
		rt as unknown as {
			acceptancePipelineHooks(): { finishingTasks?: ReadonlySet<string> };
		}
	).acceptancePipelineHooks();
	expect(hooks.finishingTasks, "the pipeline must see the same in-flight finish set as finishTask").toBe(rt.tasks.finishingTasks);
});
