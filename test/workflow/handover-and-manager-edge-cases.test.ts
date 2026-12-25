import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { alignDepartments, appointManager, departmentBy } from "../../src/team/department.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { type Department, type MemberUsage, type Team, ZERO_USAGE } from "../../src/team/types.ts";
import { handoverFile, loadHandover, readHandover } from "../../src/workflow/handover.ts";
import { readTaskMetrics } from "../../src/workflow/metrics.ts";
import { isUpstreamApiOrPolicyError } from "../../src/workflow/runtime-tasks.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger, type TaskStore } from "../../src/workflow/task-store.ts";
import { freshProject, trackRuntime, trackTempDir } from "../helpers/fixture.ts";
import { runtimeInternals } from "./_ledger-fixture.ts";
import { buildSampleTeam, initGitRepo, rtOf, type TestRuntime, waitFor } from "./_task-model-fixture.ts";

describe("appoint-manager-handover", () => {
	/** The follow-up batch and the wait barriers are private on the runtime; the test only drives them, never relaxing production visibility. */
	const followUpsOf = (runtime: StewardRuntime) =>
		(runtime as unknown as {
			followUpBatcher: {
				enqueue(owner: string, item: Record<string, unknown>, options?: { allowSteer?: boolean }): unknown;
				count(owner: string): number;
			};
		}).followUpBatcher;

	const barriersOf = (runtime: StewardRuntime) =>
		(
			runtime as unknown as {
				waitBarriers: {
					arm(owner: string, activeTaskIds: readonly string[]): { collected: Array<Record<string, unknown>> } | undefined;
					get(owner: string): { collected: Array<Record<string, unknown>> } | undefined;
					has(owner: string): boolean;
				};
			}
		).waitBarriers;

	it("appointManager: a cross-department transfer vacates the old department and parks its in-flight manager notices there", async () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-appoint-handover-")));
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "q1", codename: "Quinn", role: "manager", department: "quality" },
			{ name: "wq", codename: "Wren", role: "worker", department: "quality" },
			{ name: "p1", codename: "Pia", role: "manager", department: "platform" },
			{ name: "wp", codename: "Wes", role: "worker", department: "platform" },
		]);
		alignDepartments(team);
		saveTeam(paths, team);

		const inserts: Array<{ name?: string; text: string }> = [];
		const rt = new StewardRuntime({
			cwd: dir,
			sessionId: "sess-appoint-handover",
			idleCoalesceMs: 0,
			deliverToBoss: () => {},
			onChange: () => {},
		});
		trackRuntime(rt);
		rt.pool.rebindRole = async () => true;
		rt.pool.say = async () => {};
		rt.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			return "";
		};
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => {};
		rt.pool.abort = async () => {};

		// A receipt of the old department still buffered in the departing manager's follow-up batch, and the manager's own join barrier on the same department.
		followUpsOf(rt).enqueue(
			"q1",
			{ kind: "receipt", from: "Wren", department: "quality", taskId: "t-qa-leftover", text: "old quality receipt" },
			{ allowSteer: false },
		);
		const armed = barriersOf(rt).arm("q1", ["t-q1-barrier"]);
		expect(armed, "precondition: the departing manager holds a join barrier").toBeDefined();
		armed!.collected.push({ from: "Wren", taskId: "t-q1-barrier", text: "quality barrier receipt" });

		const result = await rt.appointManager("platform", "q1");
		expect(result.ok, result.message).toBe(true);

		const disk = loadTeam(paths);
		expect(departmentBy(disk, "platform")?.manager, "the transferred manager leads the target department").toBe("q1");
		expect(departmentBy(disk, "quality")?.manager, "the source department is left vacant").toBe("");
		expect(barriersOf(rt).has("q1"), "the departing manager's join barrier must be released instead of staying armed on the new seat").toBe(false);

		const book = loadHandover(paths);
		expect(
			typeof book.departments?.quality?.vacated?.q1,
			`the vacated source department must record the departed manager: ${JSON.stringify(book.departments?.quality)}`,
		).toBe("number");
		const parked = readHandover(paths, "quality");
		expect(
			book.departments?.platform?.vacated?.q1,
			`the vacancy must be registered only for the department the manager left, never for the one that now seats them: ${JSON.stringify(book.departments?.platform)}`,
		).toBe(undefined);
		expect(
			parked.some((item) => item.taskId === "t-qa-leftover"),
			`the old department's buffered receipt must land in its own handover book instead of following the manager to the target department: ${JSON.stringify(parked)}`,
		).toBe(true);
		expect(
			parked.some((item) => item.taskId === "t-q1-barrier"),
			`the released barrier receipt must also be parked for the old department: ${JSON.stringify(parked)}`,
		).toBe(true);
		expect(followUpsOf(rt).count("q1"), "the drained buffered receipt must not linger in the manager's follow-up batch").toBe(0);
		expect(inserts.some((entry) => entry.text.includes("old quality receipt")), `the old department's notice must not be replayed to the new seat: ${JSON.stringify(inserts)}`).toBe(false);
	});
});

describe("handover-silent-leak", () => {
	/**
	 * Regression test: queueHandover's silent mode (pause/team switch/shutdown persistence) must never copy a member's
	 * buffered message into the boss replay queue. When silent persistence returns false, the caller keeps or re-enqueues
	 * the item in the member's own buffer, so the message stays with its recipient and cannot leak to boss.
	 */

	const stubRuntimePool = (runtime: StewardRuntime): void => {
		runtime.tracker.hydrate();
		runtime.pool.setMemberDir = async () => {};
		runtime.pool.releaseMemberDir = async () => {};
		runtime.pool.setContext = async () => {};
		runtime.pool.abort = async () => {};
		runtime.pool.say = async () => {};
		runtime.pool.insert = async () => "";
	};

	const internalsOf = (runtime: StewardRuntime) =>
		runtime as unknown as {
			team: { members: Record<string, { department?: string }> };
			followUpBatcher: {
				enqueue(
					owner: string,
					item: { kind: "receipt"; from: string; taskId?: string; text: string },
					options?: { allowSteer?: boolean },
				): unknown;
				items(owner: string): readonly { text: string }[];
			};
			delivery: {
				handoverWaitBarrier(owner: string, department?: string, options?: { silent?: boolean }): void;
			};
		};

	describe("silent handover never leaks member buffers to boss", () => {
		it("keeps a boss-direct member's buffered receipt out of replayedBoss and never delivers it to boss", () => {
			const { dir, paths, team } = freshProject("handover-silent-direct");
			hireMembers(team, paths, [{ name: "d1", codename: "Dana", role: "worker", department: "" }]);
			saveTeam(paths, team);

			const bossMsgs: string[] = [];
			const runtime = new StewardRuntime({
				cwd: dir,
				deliverToBoss: (text) => {
					bossMsgs.push(text);
				},
			});
			try {
				stubRuntimePool(runtime);
				const internals = internalsOf(runtime);
				internals.followUpBatcher.enqueue(
					"d1",
					{ kind: "receipt", from: "Dana", taskId: "t-direct", text: "member-only receipt" },
					{ allowSteer: false },
				);

				internals.delivery.handoverWaitBarrier("d1", internals.team.members.d1?.department, { silent: true });

				expect(
					internals.followUpBatcher.items("d1").map((item) => item.text),
					"the boss-direct member keeps the undeliverable receipt in its own buffer",
				).toEqual(["member-only receipt"]);
				expect(runtime.peekReplayedBoss(), "silent handover must never copy the member receipt into the boss replay queue").toEqual([]);
				expect(runtime.flushFollowUps("boss"), "nothing should be left for boss to deliver").toBe(false);
				expect(bossMsgs, "the member-only receipt must never reach boss").toEqual([]);
			} finally {
				runtime.stop();
			}
		});

		it("keeps a departmental member's buffer when a silent handover write fails", () => {
			const { dir, paths, team } = freshProject("handover-silent-write-fail");
			hireMembers(team, paths, [
				{ name: "m1", codename: "Mia", role: "manager", department: "docs" },
				{ name: "w1", codename: "Wendy", role: "worker", department: "docs" },
			]);
			saveTeam(paths, team);

			const bossMsgs: string[] = [];
			const runtime = new StewardRuntime({
				cwd: dir,
				deliverToBoss: (text) => {
					bossMsgs.push(text);
				},
			});
			try {
				stubRuntimePool(runtime);
				const internals = internalsOf(runtime);
				// Corrupt the handover book so pushHandover throws inside queueHandover's silent error branch.
				writeFileSync(handoverFile(paths), "{broken");
				internals.followUpBatcher.enqueue(
					"w1",
					{ kind: "receipt", from: "Wendy", taskId: "t-docs", text: "departmental receipt" },
					{ allowSteer: false },
				);

				internals.delivery.handoverWaitBarrier("w1", internals.team.members.w1?.department, { silent: true });

				expect(
					internals.followUpBatcher.items("w1").map((item) => item.text),
					"a failed silent book write re-enqueues the receipt into the member's own buffer",
				).toEqual(["departmental receipt"]);
				expect(runtime.peekReplayedBoss(), "the failure path must not restore the member receipt into replayedBoss").toEqual([]);
				expect(runtime.flushFollowUps("boss"), "boss must have nothing to deliver after the failed silent write").toBe(false);
				expect(bossMsgs, "a failed silent write must not leak the receipt to boss").toEqual([]);
			} finally {
				writeFileSync(handoverFile(paths), JSON.stringify({ version: 1, departments: {} }));
				runtime.stop();
			}
		});
	});
});

describe("member-rpc-silent-handover-requeue", () => {
	/**
	 * Regression test: a paused member's manager receipt must not be silently dropped when the silent handover book write
	 * fails (queueHandover returns false). The receipt is re-queued in the member's own follow-up buffer for delivery after
	 * resume and never leaks to boss.
	 */

	it("member-rpc-silent-requeue: paused manager receipt is re-queued in the member buffer when the silent handover fails", async () => {
		const { dir, paths, team } = freshProject("member-rpc-silent-requeue");
		hireMembers(team, paths, [
			{ name: "m1", codename: "Mia", role: "manager", department: "Research" },
			{ name: "w1", codename: "Alex", role: "worker", department: "Research" },
		]);
		saveTeam(paths, team);

		const warnings: string[] = [];
		const bossMsgs: string[] = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text) => {
				bossMsgs.push(text);
			},
			onWarning: (message) => {
				warnings.push(message);
			},
		});
		try {
			runtime.tracker.hydrate();
			runtime.pool.setMemberDir = async () => {};
			runtime.pool.releaseMemberDir = async () => {};
			runtime.pool.setContext = async () => {};
			runtime.pool.abort = async () => {};
			runtime.pool.say = async () => {};
			runtime.pool.insert = async () => "";

			const loaded = runtime.reload().members.m1!;
			const generation = loaded.generation ?? 1;
			runtime.tracker.begin("m1");
			await runtime.pauseWork();

			// Corrupt the handover book so the silent handover write fails and queueHandover returns false.
			writeFileSync(handoverFile(paths), "{broken");
			await runtimeInternals(runtime).delivery.replyToManager({ name: "m1", generation }, "receipt: paused write failure");

			const buffered = (
				runtime as unknown as {
					followUpBatcher: { items(owner: string): readonly { text?: string; kind?: string; from?: string }[] };
				}
			).followUpBatcher.items("m1");
			expect(buffered, "the failed silent handover must leave the receipt in the member's own buffer").toHaveLength(1);
			expect(buffered[0]?.kind).toBe("receipt");
			expect(buffered[0]?.from).toBe("steward");
			expect(buffered[0]?.text).toContain("receipt: paused write failure");
			expect(warnings.join("\n")).toContain("re-queued");
			expect(runtimeInternals(runtime).delivery.flushFollowUps("boss"), "boss must not receive the member's receipt").toBe(false);
			expect(bossMsgs).toEqual([]);
		} finally {
			writeFileSync(handoverFile(paths), JSON.stringify({ version: 1, departments: {} }));
			runtime.stop();
		}
	});
});

describe("manager-api-error-resilience", () => {
	function stubPoolBasics(rt: TestRuntime): void {
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => ({ confirmed: true });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {};
	}

	it("manager-api-error: classifier distinguishes upstream API/safety-filter errors from timeouts and local failures", () => {
		expect(
			isUpstreamApiOrPolicyError(
				'magpie API error (400): {"code":null,"message":"ChatGPT: This content was flagged for possible cybersecurity risk. (cyber_policy)"}',
			),
		).toBe(true);
		expect(
			isUpstreamApiOrPolicyError(
				"server_error: ChatGPT: This content was flagged for possible cybersecurity risk. (cyber_policy) magpie: gpt-6.1-terra refused this request (safety filter: cyber_policy)",
			),
		).toBe(true);
		expect(isUpstreamApiOrPolicyError("HTTP 529 overloaded_error")).toBe(true);
		expect(isUpstreamApiOrPolicyError("API error (429): rate_limit_exceeded")).toBe(true);
		expect(isUpstreamApiOrPolicyError("no settle (idle 900s)")).toBe(false);
		expect(isUpstreamApiOrPolicyError("cancelled")).toBe(false);
		expect(isUpstreamApiOrPolicyError("aborted by user")).toBe(false);
		expect(isUpstreamApiOrPolicyError("boom: unexpected tool crash")).toBe(false);
	});

	it("manager-api-error: manager coordination task stays active on cyber_policy / 400 error while recording failed round metrics and allowing talk/cancel without rework_task", async () => {
		const dir = initGitRepo("steward-mgr-api-error-");
		try {
			const { paths } = buildSampleTeam(dir);
			const bossReceipts: string[] = [];
			const rt: TestRuntime = rtOf(
				new StewardRuntime({
					cwd: dir,
					sessionId: "sess-mgr-api-error",
					deliverToBoss: (text) => {
						bossReceipts.push(text);
					},
				}),
			);
			let usage: MemberUsage = { ...ZERO_USAGE };
			let cost = 0;
			stubPoolBasics(rt);
			rt.usageOf = () => ({ usage: { ...usage }, cost });
			rt.pool.runTask = async (name) => {
				if (name === "m_fix") {
					usage = { input: 100_000, output: 10_000, cacheRead: 2_000_000, cacheWrite: 0, total: 2_110_000 };
					cost = 1.45;
					return {
						status: "failed",
						text: "",
						error: 'server_error: ChatGPT: This content was flagged for possible cybersecurity risk. (cyber_policy) magpie: gpt-6.1-terra refused this request',
					};
				}
				return {
					status: "failed",
					text: "",
					error: 'magpie API error (400): {"message":"flagged for possible cybersecurity risk (cyber_policy)"}',
				};
			};

			try {
				// 1) Manager task hits cyber_policy -> stays active (never dropped to pending_review), records failed round usage, sends urgent receipt.
				const mgrTask = await rt.createTask("m_fix", "Coordinate department security fixes", "boss");
				await waitFor(() => bossReceipts.some((r) => r.includes(mgrTask.taskId)));

				const mgrRow = readTaskLedger(paths).get(mgrTask.taskId);
				expect(mgrRow?.state, `manager task must stay active after cyber_policy error: ${JSON.stringify(mgrRow)}`).toBe("active");
				expect(mgrRow?.run, "errored turn run snapshot should be cleared").toBeUndefined();
				expect(mgrRow?.metricStatus, "metricStatus should remain unset so continued turns stay accountable").toBeUndefined();

				const receipt = bossReceipts.find((r) => r.includes(mgrTask.taskId)) ?? "";
				expect(receipt).toContain("stayed active");
				expect(receipt).toContain("resume Wade directly");
				expect(receipt).toContain(`finish_wf({ wfId: "${mgrTask.taskId}", outcome: "cancelled" })`);

				const failedMetrics = readTaskMetrics(paths).filter((m) => m.taskId === mgrTask.taskId);
				expect(failedMetrics.length).toBe(1);
				expect(failedMetrics[0]?.status).toBe("failed");
				expect(failedMetrics[0]?.usage.total).toBe(2_110_000);

				// 2) Subsequent talk resumes the manager while task is already active; later finish_task(cancelled) still works cleanly.
				const talkRes = await rt.sendTalk("boss", "m_fix", "Rephrase the audit summary and keep coordinating.", mgrTask.taskId);
				expect(talkRes.ok, `talk should succeed on active manager task: ${talkRes.message}`).toBe(true);
				expect(readTaskLedger(paths).get(mgrTask.taskId)?.state).toBe("active");

				const cancelled = await rt.finishTask("boss", mgrTask.taskId, { outcome: "cancelled", summary: "done for now" });
				expect(cancelled.ok).toBe(true);

				// 3) Leaf worker hitting the same cyber_policy error still enters pending_review as before (workers have no subordinate receipts to resume them).
				const workerTask = await rt.createTask("w1", "Audit bwrap sandbox", "boss");
				await waitFor(() => readTaskLedger(paths).get(workerTask.taskId)?.state === "pending_review");
				expect(readTaskLedger(paths).get(workerTask.taskId)?.state).toBe("pending_review");
			} finally {
				rt.stop();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("task-update-manager-race", () => {
	/**
	 * The hand-over bookkeeping `appointManager()` runs after the roster commit is `private` production logic; the test drives it
	 * through a view instead of relaxing src visibility just for testability.
	 */
	type RosterView = {
		roster: {
			transferDepartmentTasks(
				disk: Team,
				deptName: string,
				newManagerName: string,
				previousManager: string | undefined,
				transferredToNew: string[],
				transferredToSuperior: Array<{ taskId: string; to: string }>,
			): void;
			formatTransferredNoticeForManager(transferred: ReadonlyArray<{ taskId: string; state: string }>): string;
		};
	};
	type RuntimeView = { taskStore: TaskStore };

	const MEMBERS = [
		{ name: "m1", codename: "Gus", role: "manager" as const, department: "core" },
		{ name: "m2", codename: "Hal", role: "worker" as const, department: "core" },
		{ name: "w1", codename: "Al", role: "worker" as const, department: "core" },
	];

	it("org-change transfer notices reference get_wf rather than the removed get_task", async () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-org-notice-")));
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, MEMBERS);
		saveTeam(paths, team);
		const said: Array<{ name: string; text: string }> = [];
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		trackRuntime(runtime);
		runtime.pool.insert = async () => "";
		runtime.pool.say = async (name, text) => {
			said.push({ name, text });
		};
		runtime.pool.rebindRole = async () => true;
		runtime.pool.setContext = async () => {};
		runtime.pool.abort = async () => {};
		try {
			const created = await runtime.createTask("w1", "ship the widget", "m1");
			const appointed = await runtime.appointManager("core", "m2");
			expect(appointed.ok, `appointment should succeed: ${appointed.message}`).toBe(true);
			const notice = said.find((item) => item.name === "m2")?.text ?? "";
			expect(notice.includes("get_wf") && !notice.includes("get_task"), `the appointed manager notice must use get_wf, not get_task: ${notice}`).toBeTruthy();
			const movedNotice = (runtime as unknown as RosterView).roster.formatTransferredNoticeForManager([
				{ taskId: created.taskId, state: "active" },
			]);
			expect(movedNotice.includes("get_wf") && !movedNotice.includes("get_task"), `the moved-member transfer notice must use get_wf, not get_task: ${movedNotice}`).toBeTruthy();
		} finally {
			runtime.stop();
		}
	});

	it("a demoted manager must not edit a task that a concurrent hand-over moved to the new manager", async () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-update-handover-")));
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, MEMBERS);
		saveTeam(paths, team);
		// Two foreground processes on one project: the demoted manager's runtime (`a`) and the foreground that performs the hand-over (`b`).
		const make = (): StewardRuntime => {
			const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
			trackRuntime(runtime);
			runtime.pool.insert = async () => "";
			runtime.pool.say = async () => {};
			runtime.pool.abort = async () => {};
			return runtime;
		};
		const a = make();
		const b = make();
		const store = (a as unknown as RuntimeView).taskStore;
		const originalMutate = store.mutate.bind(store);
		let armed = false;
		// Controlled timing: the other foreground's hand-over lands in the window between this runtime's lock-free authorization
		// snapshot and the state lock, which is exactly the interleaving a concurrent `pnpm steward` hand-over produces.
		store.mutate = ((mutate, options) => {
			if (armed) {
				armed = false;
				const disk = loadTeam(paths);
				const { dept }: { dept: Department } = appointManager(disk, paths, "core", "m2");
				saveTeam(paths, disk);
				// Real hand-over logic: the predecessor's open tickets switch to the new manager (and are persisted through this process's ledger).
				(b as unknown as RosterView).roster.transferDepartmentTasks(disk, dept.name, "m2", "m1", [], []);
			}
			return originalMutate(mutate, options);
		}) as typeof store.mutate;
		try {
			const created = await a.createTask("w1", "ship the widget", "m1");
			const taskId = created.taskId;
			// Normal semantics keep working: while m1 still serves the department it owns the task it assigned.
			expect((await a.updateTask("m1", taskId, { goal: "ship the widget carefully" })).ok).toBe(true);
			armed = true;
			const stale = await a.updateTask("m1", taskId, { goal: "hijacked by the demoted manager" });
			expect(stale.ok, "a demoted manager must not edit a task that was handed over").toBe(false);
			if (!stale.ok) expect(stale.message).toMatch(/Refused:.*not the serving department manager/i);
			const onDisk = readTaskLedger(paths).get(taskId);
			expect(onDisk?.assigner, "the hand-over switched the assigner").toBe("m2");
			expect(onDisk?.text).not.toContain("hijacked by the demoted manager");
			expect(onDisk?.text).toContain("ship the widget carefully");
			// A retry after the fresh read was already refused before this fix: it stays refused (the refusal is not a timing accident).
			expect((await a.updateTask("m1", taskId, { goal: "hijacked again" })).ok).toBe(false);
			// The new manager owns acceptance/rework/closure and may still amend the ticket.
			expect((await b.updateTask("m2", taskId, { goal: "ship the widget, revised by the new manager" })).ok).toBe(true);
		} finally {
			store.mutate = originalMutate;
		}
	});
});
