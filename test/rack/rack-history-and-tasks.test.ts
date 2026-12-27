import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { RackPool, RackProcess } from "../../src/rack/host.ts";
import {
	getDiskMemberWfChangesBaseline,
	readMemberTasksFromDisk,
	resetDiskMemberWfChangesBaseline,
} from "../../src/rack/member-tasks.ts";
import {
	buildMemberTasksWorkerExecArgv,
	disposeMemberTasksWorker,
	isMemberTasksWorkerActive,
	MemberTasksWorkerDisposedError,
	MemberTasksWorkerQueueFullError,
	MemberTasksWorkerTimeoutError,
	pendingMemberTasksWorkerJobs,
	readMemberTasksAsync,
	shouldOffloadMemberTaskQuery,
} from "../../src/rack/member-tasks-async.ts";
import { runMemberTasksRequest } from "../../src/rack/member-tasks-worker.ts";
import { MEMBER_RPC_TIMEOUT_MS } from "../../src/rack/rack-protocol.ts";
import { ensureDirs } from "../../src/team/team.ts";
import { type CapacityTaskView, formatDecisionsQueue } from "../../src/workflow/capacity.ts";
import { freshProject, trackTempDir } from "../helpers/fixture.ts";
import { poolState } from "./_rack-internals.ts";

describe("member-tasks-history-resilience", () => {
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
});

describe("rack-history-parent-normalization", () => {
	/**
	 * Regression test: legacy task-history.jsonl rows may carry padded taskId values (e.g. " t-parent ").
	 * `findParentInHistory` in the rack subprocess compared raw taskId without trimming (unlike the foreground
	 * task-history reader), so a padded historical parent record was never found: child task detail lost its
	 * "Parent task" title and get_task({ taskId: parentId }) reported not-found instead of the finished parent.
	 */

	const PARENT = {
		taskId: "t-parent",
		target: "w9",
		assigner: "boss",
		assignerLabel: "boss",
		title: "History parent plan",
		text: "Coordinate history parent lookup refactor",
		outcome: "done",
		summary: "Parent coordination closed",
	};
	const CHILD = {
		taskId: "t-child",
		assigner: "boss",
		assignerLabel: "boss",
		target: "w1",
		parentTaskId: "t-parent",
		state: "active",
		title: "Child follow-up",
		text: "Implement the child task relying on the historical parent",
	};

	function buildLedgerDir(tag: string, historyTaskId: string): { root: string; cleanup: () => void } {
		const dir = mkdtempSync(join(tmpdir(), `steward-history-parent-${tag}-`));
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [CHILD] }), "utf8");
		mkdirSync(join(paths.root, "logs"), { recursive: true });
		writeFileSync(
			join(paths.root, "logs", "task-history.jsonl"),
			`${JSON.stringify({ ...PARENT, taskId: historyTaskId })}\n`,
			"utf8",
		);
		return { root: paths.root, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
	}

	it("findParentInHistory trims padded legacy history taskId for parent detail and child Parent task title", () => {
		const padded = buildLedgerDir("padded", " t-parent ");
		const canonical = buildLedgerDir("canonical", "t-parent");
		try {
			const paddedParentDetail = readMemberTasksFromDisk(padded.root, "w1", "worker", "t-parent");
			const canonicalParentDetail = readMemberTasksFromDisk(canonical.root, "w1", "worker", "t-parent");
			expect(paddedParentDetail).toContain("[PARENT TASK t-parent]");
			expect(paddedParentDetail).toContain("finished done");
			expect(paddedParentDetail).toContain("Title: History parent plan");
			expect(paddedParentDetail).toContain("Parent coordination closed");
			expect(paddedParentDetail).not.toContain("No unclosed tasks you can view");
			expect(paddedParentDetail).toBe(canonicalParentDetail);

			const paddedChildDetail = readMemberTasksFromDisk(padded.root, "w1", "worker", "t-child");
			const canonicalChildDetail = readMemberTasksFromDisk(canonical.root, "w1", "worker", "t-child");
			expect(paddedChildDetail).toContain("Parent task: t-parent · History parent plan");
			expect(paddedChildDetail).toBe(canonicalChildDetail);
		} finally {
			padded.cleanup();
			canonical.cleanup();
		}
	});
});

describe("rack-decisions-failed-review", () => {
	/**
	 * Regression test: failed linked `reviewOf` tasks (`metricStatus=failed` or a pending review with
	 * `reportedDone=false` and a `Failed:` report) must surface in the member-side
	 * `get_task({ section: "decisions" })` queue under NEEDS DECISION and in `section: "ready"` under
	 * BLOCKED, matching the foreground capacity decisions view. Healthy in-progress and auto-closing
	 * delivered linked reviews stay excluded from the queues.
	 */

	interface FixtureTask {
		taskId: string;
		target: string;
		assigner: string;
		assignerLabel: string;
		title: string;
		text: string;
		state: "active" | "queued" | "pending_review";
		reviewOf?: string;
		reportedDone?: boolean;
		metricStatus?: "failed";
		lastReportText?: string;
		deliverableVersion?: number;
		createdAt: number;
	}

	it("disk decisions and ready surface failed linked review tasks and match foreground grouping and text", () => {
		const { paths, team } = freshProject("rack-decisions-failed-review");
		const now = 1_700_000_000_000;
		const tasks: FixtureTask[] = [
			{
				taskId: "t-subject",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				title: "Subject task",
				text: "Subject task",
				state: "pending_review",
				deliverableVersion: 1,
				createdAt: now - 6_000,
			},
			{
				taskId: "r-failed-metric",
				target: "rev",
				assigner: "boss",
				assignerLabel: "boss",
				title: "Failed metric",
				text: "Failed metric",
				state: "pending_review",
				reviewOf: "t-subject",
				metricStatus: "failed",
				lastReportText: "Failed: reviewer process crashed",
				createdAt: now - 5_000,
			},
			{
				taskId: "r-failed-text",
				target: "rev",
				assigner: "boss",
				assignerLabel: "boss",
				title: "Failed text",
				text: "Failed text",
				state: "pending_review",
				reviewOf: "t-subject",
				reportedDone: false,
				lastReportText: "Failed: turn aborted before verdict",
				createdAt: now - 4_000,
			},
			{
				taskId: "r-active",
				target: "rev",
				assigner: "boss",
				assignerLabel: "boss",
				title: "Active review",
				text: "Active review",
				state: "active",
				reviewOf: "t-subject",
				createdAt: now - 3_000,
			},
			{
				taskId: "r-delivered",
				target: "rev",
				assigner: "boss",
				assignerLabel: "boss",
				title: "Delivered rev",
				text: "Delivered rev",
				state: "pending_review",
				reviewOf: "t-subject",
				reportedDone: true,
				createdAt: now - 2_000,
			},
		];
		writeFileSync(join(paths.root, "tasks.json"), JSON.stringify({ version: 2, tasks }), "utf8");

		const diskDecisions = readMemberTasksFromDisk(paths.root, "boss", "manager", undefined, 1, "decisions");
		const foregroundTasks: CapacityTaskView[] = tasks.map((t) => ({
			taskId: t.taskId,
			target: t.target,
			assigner: t.assigner,
			state: t.state,
			title: t.title,
			goal: t.text,
			...(t.reviewOf ? { reviewOf: t.reviewOf } : {}),
			...(t.reportedDone !== undefined ? { reportedDone: t.reportedDone } : {}),
			...(t.metricStatus ? { metricStatus: t.metricStatus } : {}),
			...(t.lastReportText ? { lastReportText: t.lastReportText } : {}),
			...(t.deliverableVersion !== undefined ? { deliverableVersion: t.deliverableVersion } : {}),
			createdAt: t.createdAt,
		}));
		const foregroundDecisions = formatDecisionsQueue(
			{ owner: "boss", team, tasks: foregroundTasks, now },
			{ includeCapacity: false },
		);

		expect(diskDecisions).toBe(foregroundDecisions);
		expect(diskDecisions).toContain("NEEDS DECISION (2)");
		expect(diskDecisions).toContain("  r-failed-metric  rev  Failed metric  Failed: reviewer process crashed");
		expect(diskDecisions).toContain("  r-failed-text  rev  Failed text  Failed: turn aborted before verdict");
		expect(diskDecisions).toContain("IN PROGRESS  1 (1 reviewing)");
		expect(diskDecisions).not.toContain("r-active");
		expect(diskDecisions).not.toContain("r-delivered");

		const diskReady = readMemberTasksFromDisk(paths.root, "boss", "manager", undefined, 1, "ready");
		expect(diskReady).toContain("BLOCKED (2)");
		expect(diskReady).toContain("  r-failed-metric  rev  Failed metric  Failed: reviewer process crashed");
		expect(diskReady).toContain("  r-failed-text  rev  Failed text  Failed: turn aborted before verdict");
		expect(diskReady).toContain("REVIEWING (1)");
		expect(diskReady).toContain("t-subject");
		expect(diskReady).not.toContain("r-active");
		expect(diskReady).not.toContain("r-delivered");
	});
});

describe("task-readonly-sync", () => {
	/**
	 * Regression: the task read-only guard must sync in both directions.
	 *
	 * The defect: `setMemberTaskReadOnly(member, false)` swallowed a failed push while the rack was respawning, leaving the
	 * rack-side `memberReadOnlyTasks` stuck at `true`; `ensureBoundMember` only replayed `true` and `spawnFrame` omitted the
	 * field when false, so the next write task stayed blocked by a stale read-only guard.
	 */
	it("task-readonly-sync: ensureMember replays the latest false state after a lost push, so the next write task is not blocked", async () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-readonly-sync-")));
		const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: join(dir, "sessions") });
		const pushes: Array<{ member: string; readOnly: boolean }> = [];
		let failNextFalse = false;
		const fakeRack = {
			name: "rack-1",
			dirOf: () => dir,
			hasMember: () => true,
			rememberSession: () => {},
			rememberRole: () => {},
			rememberGeneration: () => {},
			setPendingRoleDistill: () => {},
			spawnMember: async () => {},
			setDir: async () => {},
			shutdown: async () => {},
			pushTaskReadOnly: async (member: string, readOnly: boolean) => {
				pushes.push({ member, readOnly });
				if (!readOnly && failNextFalse) {
					failNextFalse = false;
					throw new Error("rack rack-1 is respawning");
				}
			},
		};
		poolState(pool).racks.set("rack-1", fakeRack as unknown as RackProcess);
		poolState(pool).memberRack.set("w1", "rack-1");
		try {
			// 1) Both directions are recorded in the pool, and ensureMember replays the current true state.
			await pool.setMemberTaskReadOnly("w1", true);
			const afterEnable = pushes.length;
			await pool.ensureMember("w1");
			expect(pushes.slice(afterEnable), "true must be replayed by ensureMember").toEqual([{ member: "w1", readOnly: true }]);

			// 2) The read-only task ends; its false push fails mid-respawn and is swallowed (no throw), leaving the rack stale-true.
			failNextFalse = true;
			await expect(pool.setMemberTaskReadOnly("w1", false)).resolves.toBeUndefined();
			expect(pushes.at(-1), "the false push itself was attempted").toEqual({ member: "w1", readOnly: false });
			expect(failNextFalse, "the failed false push must not escape setMemberTaskReadOnly").toBe(false);

			// 3) A later write task re-ensures the member: the pool's false must be replayed instead of being skipped.
			const afterLostPush = pushes.length;
			await pool.ensureMember("w1");
			expect(pushes.slice(afterLostPush), "a lost false push must be replayed by the next ensureMember").toEqual([
				{ member: "w1", readOnly: false },
			]);
		} finally {
			await pool.shutdownAndWait().catch(() => {});
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("task-readonly-sync: the spawn/rebind frame always carries an explicit readOnlyTask flag, including false", async () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-readonly-frame-")));
		const rack = new RackProcess("rack-frame", dir);
		const spawnFrame = (rack as unknown as { spawnFrame(name: string): Record<string, unknown> }).spawnFrame.bind(rack);
		try {
			await rack.pushTaskReadOnly("w1", true);
			expect(spawnFrame("w1").readOnlyTask, "a read-only member must spawn with readOnlyTask: true").toBe(true);

			// Releasing the guard must also be visible in the frame: an omitted field keeps the child side's stale `true`.
			await rack.pushTaskReadOnly("w1", false);
			const frame = spawnFrame("w1");
			expect("readOnlyTask" in frame, "the false state must be present, not omitted").toBe(true);
			expect(frame.readOnlyTask, "a released member must spawn with readOnlyTask: false").toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("member-tasks-async-worker-and-rpc-timeout", () => {
	it("routes Git-probing get_wf queries to the worker thread, syncs changes baseline back, and raises MEMBER_RPC_TIMEOUT_MS to 120s", async () => {
		expect(MEMBER_RPC_TIMEOUT_MS).toBe(120_000);
		expect(shouldOffloadMemberTaskQuery({ stewardRoot: "/tmp/s", memberName: "m1", role: "manager", section: "changes" })).toBe(false);
		expect(shouldOffloadMemberTaskQuery({ stewardRoot: "/tmp/s", memberName: "m1", role: "manager", section: "profiles" })).toBe(false);
		expect(shouldOffloadMemberTaskQuery({ stewardRoot: "/tmp/s", memberName: "m1", role: "manager", section: "capabilities" })).toBe(false);
		expect(shouldOffloadMemberTaskQuery({ stewardRoot: "/tmp/s", memberName: "m1", role: "manager", format: "definition", taskId: "wf-1" })).toBe(false);
		expect(shouldOffloadMemberTaskQuery({ stewardRoot: "/tmp/s", memberName: "m1", role: "manager", section: "ready" })).toBe(true);
		expect(shouldOffloadMemberTaskQuery({ stewardRoot: "/tmp/s", memberName: "m1", role: "manager", include: ["integration"] })).toBe(true);
		expect(shouldOffloadMemberTaskQuery({ stewardRoot: "/tmp/s", memberName: "m1", role: "manager", taskId: "wf-1" })).toBe(true);

		const { paths } = freshProject("member-tasks-async-worker");
		resetDiskMemberWfChangesBaseline(paths.root, "m1");
		try {
			const team = {
				version: 1,
				createdAt: "2026-01-01T00:00:00Z",
				root: paths.root,
				departments: [{ name: "eng", manager: "m1", createdAt: "2026-01-01T00:00:00Z" }],
				members: {
					m1: { name: "m1", codename: "Lead", role: "manager", department: "eng", hiredAt: "2026-01-01T00:00:00Z", sessionFile: "members/m1/session.jsonl", generation: 1 },
				},
			};
			writeFileSync(paths.team, JSON.stringify(team, null, 2), "utf8");
			const text = await readMemberTasksAsync({
				stewardRoot: paths.root,
				memberName: "m1",
				role: "manager",
				section: "all",
				format: "json",
			});
			const parsed = JSON.parse(text) as { schemaVersion?: number; workflows?: unknown[] };
			expect(parsed.schemaVersion).toBe(1);
			expect(Array.isArray(parsed.workflows)).toBe(true);
			expect(isMemberTasksWorkerActive(), "Git-probing get_wf query must run inside the real worker thread").toBe(true);
			expect(
				getDiskMemberWfChangesBaseline(paths.root, "m1"),
				"off-thread overview query must sync the changes baseline back into the main thread tracker",
			).toBeTruthy();

			const delta = await readMemberTasksAsync({
				stewardRoot: paths.root,
				memberName: "m1",
				role: "manager",
				section: "changes",
				format: "text",
			});
			expect(delta).toContain("No changes");
		} finally {
			resetDiskMemberWfChangesBaseline(paths.root, "m1");
			await disposeMemberTasksWorker();
			expect(isMemberTasksWorkerActive()).toBe(false);
		}
	});

	it("buildMemberTasksWorkerExecArgv adds --no-warnings, inherits safe parent flags, and strips conflicting debug/strip-types flags", () => {
		expect(
			buildMemberTasksWorkerExecArgv("./member-tasks-worker.ts", [
				"--max-old-space-size=4096",
				"--no-experimental-strip-types",
				"--inspect-brk=9229",
				"--inspect-port",
				"9230",
				"--dns-result-order=ipv4first",
				"--no-warnings",
			]),
		).toEqual([
			"--max-old-space-size=4096",
			"--dns-result-order=ipv4first",
			"--experimental-strip-types",
			"--no-warnings",
		]);

		// Compiled `.js` worker omits `--experimental-strip-types` while still passing `--no-warnings` and parent runtime flags.
		expect(
			buildMemberTasksWorkerExecArgv("./member-tasks-worker.js", [
				"--max-old-space-size=2048",
				"--experimental-strip-types",
				"--inspect",
			]),
		).toEqual(["--max-old-space-size=2048", "--no-warnings"]);
	});

	it("guards changes baseline against non-baseline off-thread reads, concurrent changes/compaction resets, and fails fast on worker dispose", async () => {
		const { paths } = freshProject("member-tasks-baseline-epoch");
		resetDiskMemberWfChangesBaseline(paths.root, "m1");
		try {
			const team = {
				version: 1,
				createdAt: "2026-01-01T00:00:00Z",
				root: paths.root,
				departments: [{ name: "eng", manager: "m1", createdAt: "2026-01-01T00:00:00Z" }],
				members: {
					m1: { name: "m1", codename: "Lead", role: "manager", department: "eng", hiredAt: "2026-01-01T00:00:00Z", sessionFile: "members/m1/session.jsonl", generation: 1 },
				},
			};
			writeFileSync(paths.team, JSON.stringify(team, null, 2), "utf8");
			const makeWfLedger = (ids: string[]) => {
				const workflows: Record<string, unknown> = {};
				for (const id of ids) {
					workflows[id] = {
						version: 3,
						id,
						owner: "m1",
						ownerDepartment: "eng",
						round: 1,
						reworkCount: 0,
						contributors: [],
						entryNodes: ["s"],
						outputNodes: ["s"],
						status: "running",
						nodeOrder: ["s"],
						nodes: { s: { id: "s", kind: "run", state: "running", pipe: "summary", run: ["true"], activations: 1, updatedAt: 1000 } },
						edges: [],
						edgeStates: {},
						edgeSeq: 0,
						activitySeq: 1,
						createdAt: 1000,
						updatedAt: 1000,
					};
				}
				return JSON.stringify({ version: 3, workflows }, null, 2);
			};

			// 1) Initialize baseline B1 with wf-1 via `section: "all"`.
			writeFileSync(paths.workflows, makeWfLedger(["wf-1"]), "utf8");
			await readMemberTasksAsync({
				stewardRoot: paths.root,
				memberName: "m1",
				role: "manager",
				section: "all",
				format: "json",
			});
			const b1 = getDiskMemberWfChangesBaseline(paths.root, "m1");
			expect(Object.keys(b1?.workflows ?? {})).toEqual(["wf-1"]);

			// 2) Non-baseline queries (`wfId`, `section: "ready"`) must report `baselineUpdated !== true` and omit `nextChangesBaseline`.
			const wfIdRun = runMemberTasksRequest({
				stewardRoot: paths.root,
				memberName: "m1",
				role: "manager",
				taskId: "wf-1",
				format: "json",
				prevChangesBaseline: b1,
			});
			expect(wfIdRun.baselineUpdated).toBeUndefined();
			expect(wfIdRun.nextChangesBaseline).toBeUndefined();

			const readyRun = runMemberTasksRequest({
				stewardRoot: paths.root,
				memberName: "m1",
				role: "manager",
				section: "ready",
				format: "json",
				prevChangesBaseline: b1,
			});
			expect(readyRun.baselineUpdated).toBeUndefined();
			expect(readyRun.nextChangesBaseline).toBeUndefined();

			// 3) Concurrent off-thread `wfId` query alongside inline `section: "changes"` that advances baseline to B2 (`wf-1`, `wf-2`):
			//    slow off-thread `wfId` MUST NOT overwrite B2 back to B1!
			writeFileSync(paths.workflows, makeWfLedger(["wf-1", "wf-2"]), "utf8");
			const inflightWfId = readMemberTasksAsync({
				stewardRoot: paths.root,
				memberName: "m1",
				role: "manager",
				taskId: "wf-1",
				format: "json",
			});
			const inlineChanges = await readMemberTasksAsync({
				stewardRoot: paths.root,
				memberName: "m1",
				role: "manager",
				section: "changes",
				format: "text",
			});
			expect(inlineChanges).toContain("wf-2");
			await inflightWfId;
			expect(Object.keys(getDiskMemberWfChangesBaseline(paths.root, "m1")?.workflows ?? {}).sort()).toEqual(["wf-1", "wf-2"]);

			// 4) Compaction / branch-switch reset (`resetDiskMemberWfChangesBaseline(undefined, "m1")`) while off-thread `section: "all"` is in flight
			//    must drop the stale-epoch baseline write-back so baseline stays cleared!
			const inflightAll = readMemberTasksAsync({
				stewardRoot: paths.root,
				memberName: "m1",
				role: "manager",
				section: "all",
				format: "json",
			});
			resetDiskMemberWfChangesBaseline(undefined, "m1");
			await inflightAll;
			expect(getDiskMemberWfChangesBaseline(paths.root, "m1")).toBeUndefined();

			// 5) Shutdown `disposeMemberTasksWorker()` fails fast with `MemberTasksWorkerDisposedError` instead of falling back synchronously.
			const inflightDispose = readMemberTasksAsync({
				stewardRoot: paths.root,
				memberName: "m1",
				role: "manager",
				section: "all",
				format: "json",
			});
			const expectDisposed = expect(inflightDispose).rejects.toBeInstanceOf(MemberTasksWorkerDisposedError);
			await disposeMemberTasksWorker();
			await expectDisposed;
		} finally {
			resetDiskMemberWfChangesBaseline(paths.root, "m1");
			await disposeMemberTasksWorker();
		}
	});

	it("recycles a wedged member-tasks worker on per-request timeout so sibling queued queries complete, and enforces maxPendingJobs backpressure", async () => {
		const { dir, paths } = freshProject("member-tasks-timeout-queue");
		// Tiny synthetic worker: hangs synchronously on taskId === "wf-hang", responds instantly for any other request.
		const stubWorkerPath = join(dir, "stub-worker.mjs");
		writeFileSync(
			stubWorkerPath,
			`import { parentPort } from "node:worker_threads";
parentPort.on("message", (msg) => {
	if (msg.request?.taskId === "wf-hang") {
		const end = Date.now() + 30_000;
		while (Date.now() < end) {}
	}
	parentPort.postMessage({ id: msg.id, ok: true, result: { text: "ok:" + (msg.request?.taskId ?? "all") } });
});
`,
			"utf8",
		);
		const workerUrl = pathToFileURL(stubWorkerPath);
		await disposeMemberTasksWorker();
		try {
			// 1) Launch a wedged head request (`wf-hang`) with a 120ms timeout + a sibling request (`wf-fast`) behind it.
			//    Queue limit 2 rejects a 3rd concurrent request immediately with MemberTasksWorkerQueueFullError!
			const wedgedPromise = readMemberTasksAsync(
				{ stewardRoot: paths.root, memberName: "m1", role: "manager", taskId: "wf-hang" },
				{ timeoutMs: 120, maxPendingJobs: 2, workerUrl },
			);
			const expectWedgedTimeout = expect(wedgedPromise).rejects.toBeInstanceOf(MemberTasksWorkerTimeoutError);

			const siblingPromise = readMemberTasksAsync(
				{ stewardRoot: paths.root, memberName: "m2", role: "manager", taskId: "wf-fast" },
				{ timeoutMs: 5_000, maxPendingJobs: 2, workerUrl },
			);
			expect(pendingMemberTasksWorkerJobs()).toBe(2);

			await expect(
				readMemberTasksAsync(
					{ stewardRoot: paths.root, memberName: "m3", role: "manager", taskId: "wf-overflow" },
					{ timeoutMs: 5_000, maxPendingJobs: 2, workerUrl },
				),
			).rejects.toBeInstanceOf(MemberTasksWorkerQueueFullError);

			// 2) Once `wf-hang` times out at ~120ms, the wedged worker is terminated/recycled and `wf-fast`
			//    automatically re-dispatches on the fresh worker and completes cleanly!
			await expectWedgedTimeout;
			const siblingResult = await siblingPromise;
			expect(siblingResult).toBe("ok:wf-fast");
			expect(pendingMemberTasksWorkerJobs()).toBe(0);
		} finally {
			await disposeMemberTasksWorker();
		}
	});
});
