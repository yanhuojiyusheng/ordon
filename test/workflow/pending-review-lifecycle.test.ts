import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stewardPaths, taskBodyFile } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { formatTaskBrief, makeStoredBrief } from "../../src/workflow/brief.ts";
import { buildCapacityFooter, type CapacityTaskView, TAIL_ACCEPT_WAIT_MS, TAIL_LONG_TASK_MS } from "../../src/workflow/capacity.ts";
import { mutateWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { MEMBER_TASK_MAX_CHARS } from "../../src/workflow/inject.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskHistory } from "../../src/workflow/task-history.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { buildTeam, freshGitProject, ledgerBytes, runtimeInternals, sameBytes, seedLedger, stubPool } from "./_ledger-fixture.ts";

describe("pending-review-delivered-at", () => {
	const tmpDirs: string[] = [];
	const runtimes: StewardRuntime[] = [];

	afterEach(async () => {
		while (runtimes.length > 0) {
			const rt = runtimes.pop()!;
			try {
				await rt.stopAndWait();
			} catch {
				// Ignore teardown errors.
			}
		}
		for (const dir of tmpDirs.splice(0)) {
			try {
				rmSync(dir, { recursive: true, force: true });
			} catch {
				// Ignore cleanup errors.
			}
		}
	});

	async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((r) => setTimeout(r, 15));
		}
		throw new Error("Timed out waiting for condition");
	}

	it("settle without deliver/report(done) stamps deliveredAt when entering pending_review (success and error branches)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pending-review-delivered-at-"));
		tmpDirs.push(dir);
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "W1", role: "worker", department: "" },
			{ name: "w2", codename: "W2", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({
			cwd: dir,
			sessionId: "boss-pending-review-delivered-at",
			idleCoalesceMs: 0,
			deliverToBoss: () => true,
		});
		runtimes.push(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.releaseMemberDir = async () => {};
		rt.pool.runTask = async (name) =>
			name === "w2" ? { status: "failed", text: "", error: "boom" } : { status: "done", text: "plain final reply" };
		rt.start();

		const okTask = await rt.createTask("w1", "Finish with a plain text reply", undefined, undefined, { readOnly: true });
		const failedTask = await rt.createTask("w2", "Fail without delivering", undefined, undefined, { readOnly: true });
		await waitFor(() => {
			const ledger = readTaskLedger(paths);
			return (
				ledger.get(okTask.taskId)?.state === "pending_review" &&
				ledger.get(failedTask.taskId)?.state === "pending_review"
			);
		});

		const ledger = readTaskLedger(paths);
		const okRow = ledger.get(okTask.taskId)!;
		const failedRow = ledger.get(failedTask.taskId)!;

		// Success branch: active -> pending_review without deliver must still stamp deliveredAt.
		expect(okRow.reportedDone).not.toBe(true);
		expect(okRow.deliveredAt).toBeDefined();
		expect(okRow.deliveredAt!).toBeGreaterThanOrEqual(okRow.startedAt ?? okRow.createdAt);

		// Error branch: same guarantee.
		expect(failedRow.deliveredAt).toBeDefined();
		expect(failedRow.deliveredAt!).toBeGreaterThanOrEqual(failedRow.startedAt ?? failedRow.createdAt);

		// Timeline now renders `delivered … ago` for the plain-text round.
		expect(rt.getTaskText({ taskId: okTask.taskId })).toContain("delivered ");

		// Tail-alert must anchor on deliveredAt + 10m (TAIL_ACCEPT_WAIT_MS), not startedAt + 15m (TAIL_LONG_TASK_MS).
		expect(TAIL_LONG_TASK_MS).toBeGreaterThan(TAIL_ACCEPT_WAIT_MS);
		const now = Date.now();
		const view = (deliveredAt: number | undefined): CapacityTaskView => ({
			taskId: okRow.taskId,
			target: "w1",
			assigner: "boss",
			state: "pending_review",
			createdAt: now - 21 * 60_000,
			// A 20-minute task whose turn ended right now: old fallback fired instantly against this startedAt.
			startedAt: now - 20 * 60_000,
			...(deliveredAt !== undefined ? { deliveredAt } : {}),
		});
		const currentTeam = rt.reload();

		// Real deliveredAt (~now) with a 20m-old startedAt: no alert yet.
		expect(buildCapacityFooter({ owner: "boss", team: currentTeam, tasks: [view(okRow.deliveredAt)], now })).not.toContain(
			"[Tail-alert]",
		);

		// Reproduction of the old missing-deliveredAt behavior: fails immediately with `elapsed 20m`.
		const legacyFooter = buildCapacityFooter({ owner: "boss", team: currentTeam, tasks: [view(undefined)], now });
		expect(legacyFooter).toContain("[Tail-alert]");
		expect(legacyFooter).toContain("elapsed 20m");

		// Just under 10m since delivery: still quiet despite the 20m startedAt.
		expect(
			buildCapacityFooter({
				owner: "boss",
				team: currentTeam,
				tasks: [view(now - TAIL_ACCEPT_WAIT_MS + 30_000)],
				now,
			}),
		).not.toContain("[Tail-alert]");

		// Past 10m since delivery: fires with awaiting-acceptance wording instead of `elapsed …`.
		const overdue = buildCapacityFooter({
			owner: "boss",
			team: currentTeam,
			tasks: [view(now - TAIL_ACCEPT_WAIT_MS - 5_000)],
			now,
		});
		expect(overdue).toContain(`[Tail-alert] ${okRow.taskId} awaits your acceptance (awaiting acceptance 10m`);
		expect(overdue).not.toContain("elapsed");
	});
});

describe("plan-pending-review-immutability", () => {
	const ARCHIVED = "Plan already archived on deliver";

	it("pending_review tasks keep their archived plan immutable across every plan-update source", async () => {
		const fixture = freshGitProject("plan-pending-immutable");
		buildTeam(fixture);
		const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, deliverToBoss: () => {} }));
		stubPool(rt);

		const archivedPlan = {
			steps: [
				{ title: "audit the source", status: "done" as const },
				{ title: "submit the deliverable", status: "done" as const },
			],
			updatedAt: 1_700_000_000_000,
			revision: 3,
		};
		const lastProgressAt = 1_700_000_000_111;
		const activePlan = {
			steps: [
				{ title: "one", status: "in_progress" as const },
				{ title: "two", status: "pending" as const },
			],
			updatedAt: 1_699_999_999_000,
			revision: 1,
		};
		seedLedger(fixture.paths, [
			{
				taskId: "t-pending",
				target: "w1",
				assigner: "m_fix",
				assignerLabel: "Lao Zhou",
				state: "pending_review",
				text: "delivered task",
				title: "Delivered task",
				stateRevision: 5,
				plan: archivedPlan,
				lastProgressAt,
			},
			{
				taskId: "t-pending-only",
				target: "w2",
				assigner: "m_fix",
				assignerLabel: "Lao Zhou",
				state: "pending_review",
				text: "delivered task for w2",
				title: "Delivered task w2",
				stateRevision: 6,
				plan: archivedPlan,
				lastProgressAt,
			},
			{
				taskId: "t-active",
				target: "w1",
				assigner: "m_fix",
				assignerLabel: "Lao Zhou",
				state: "active",
				text: "active task",
				title: "Active task",
				plan: activePlan,
				lastProgressAt: activePlan.updatedAt,
			},
		]);
		const ledgerBefore = ledgerBytes(fixture.paths);
		const replies: string[] = [];
		rt.delivery.replyToManager = async (_actor, text) => {
			replies.push(text);
		};

		// 1) Runtime host path: partial rewrite, clear, and advance against a pending_review task are all refused gently.
		const rejected: unknown[] = [
			{ taskId: "t-pending", steps: [{ title: "rewrite a", status: "in_progress" }, { title: "rewrite b", status: "pending" }] },
			{ taskId: "t-pending", steps: [] },
			{ taskId: "t-pending", advance: true },
			{ taskId: "t-pending", note: "late note", steps: [{ title: "rewrite c", status: "pending" }, { title: "rewrite d", status: "pending" }] },
		];
		for (const payload of rejected) {
			const result = rt.updatePlan("w1", payload);
			expect(result.ok, `a pending_review plan update must not error: ${JSON.stringify(payload)}`).toBe(true);
			expect(result.message, "the gentle receipt keeps the archived wording").toBe(ARCHIVED);
		}
		// 2) Without taskId, a member whose only ticket is pending_review also gets the archived receipt.
		const implicit = rt.updatePlan("w2", { steps: [{ title: "rewrite e", status: "in_progress" }, { title: "rewrite f", status: "pending" }] });
		expect(implicit.ok).toBe(true);
		expect(implicit.message).toBe(ARCHIVED);

		// 3) Member RPC path: any action (not just advance/all-done) on the pending_review task returns the archived receipt.
		rt.delivery.handleMemberPlan(
			{ name: "w1", generation: 1 },
			{
				kind: "plan",
				requestId: "r-plan-1",
				generation: 1,
				taskId: "t-pending",
				steps: [{ title: "rewrite g", status: "in_progress" }, { title: "rewrite h", status: "pending" }],
				updatedAt: 1_700_000_000_222,
			},
		);
		await Promise.resolve();
		expect(replies, "the archived receipt must not surface as a plan sync failure").toEqual([]);

		// Nothing was written anywhere: ledger bytes, plan, revision and lastProgressAt are byte-identical.
		expect(sameBytes(ledgerBytes(fixture.paths), ledgerBefore), "refused plan updates must not touch the ledger").toBe(true);
		const pendingAfter = readTaskLedger(fixture.paths).get("t-pending");
		expect(pendingAfter?.plan).toEqual(archivedPlan);
		expect(pendingAfter?.plan?.revision).toBe(3);
		expect(pendingAfter?.lastProgressAt).toBe(lastProgressAt);
		expect(readTaskHistory(fixture.paths).some((entry) => entry.taskId === "t-pending"), "no task-history entry yet").toBe(false);

		// 4) An active task's plan update still works normally.
		const activeUpdate = rt.updatePlan("w1", {
			taskId: "t-active",
			steps: [{ title: "one", status: "done" }, { title: "two", status: "in_progress" }],
		});
		expect(activeUpdate.ok, activeUpdate.message).toBe(true);
		expect(activeUpdate.message, "an active task is not answered with the archived receipt").not.toBe(ARCHIVED);
		const activeAfter = readTaskLedger(fixture.paths).get("t-active");
		expect(activeAfter?.plan?.revision, "an active plan update still bumps the revision").toBe(2);
		expect(activeAfter?.plan?.steps.map((step) => step.status)).toEqual(["done", "in_progress"]);
		expect(activeAfter?.lastProgressAt, "an active plan update still moves lastProgressAt").not.toBe(activePlan.updatedAt);

		// 5) Settling the task archives the original delivered plan, never a rewritten one.
		const finished = await rt.finishTask("boss", "t-pending", { outcome: "done" });
		expect(finished.ok, finished.ok ? "" : finished.message).toBe(true);
		const history = readTaskHistory(fixture.paths).find((entry) => entry.taskId === "t-pending");
		expect(history?.plan?.steps.map((step) => step.title), "the archived history keeps the delivered plan").toEqual([
			"audit the source",
			"submit the deliverable",
		]);
		expect(JSON.stringify(history?.plan)).not.toContain("rewrite");
	});
});

describe("plan-pending-review-race", () => {
	const ARCHIVED = "Plan already archived on deliver";

	it("updatePlan rechecks pending_review inside the ledger lock when a concurrent deliver freezes the plan", async () => {
		const fixture = freshGitProject("plan-pending-race");
		buildTeam(fixture);
		const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, deliverToBoss: () => {} }));
		stubPool(rt);

		const activePlan = {
			steps: [
				{ title: "one", status: "in_progress" as const },
				{ title: "two", status: "pending" as const },
			],
			updatedAt: 1_699_999_999_000,
			revision: 1,
		};
		const archivedPlan = {
			steps: [
				{ title: "audit the source", status: "done" as const },
				{ title: "submit the deliverable", status: "done" as const },
			],
			updatedAt: 1_700_000_000_000,
			revision: 3,
		};
		const archivedProgressAt = 1_700_000_000_111;
		seedLedger(fixture.paths, [
			{
				taskId: "t-active",
				target: "w1",
				assigner: "m_fix",
				assignerLabel: "Lao Zhou",
				state: "active",
				text: "active task",
				title: "Active task",
				plan: activePlan,
				lastProgressAt: activePlan.updatedAt,
			},
		]);

		// Simulate a cross-process deliver landing between the unlocked precheck and the in-lock mutation: the row is
		// replaced with pending_review + the archived plan right before the real mutation callback runs.
		const tasks = rt.tasks;
		const originalMutate = tasks.mutateAssignedTasks.bind(tasks);
		let injected = false;
		(tasks as unknown as { mutateAssignedTasks: typeof tasks.mutateAssignedTasks }).mutateAssignedTasks = ((
			mutate: Parameters<typeof tasks.mutateAssignedTasks>[0],
			options?: Parameters<typeof tasks.mutateAssignedTasks>[1],
		) => {
			if (!injected) {
				injected = true;
				originalMutate((rows) => {
					const rec = rows.get("t-active");
					if (rec) {
						rec.state = "pending_review";
						rec.plan = archivedPlan;
						rec.lastProgressAt = archivedProgressAt;
					}
				});
			}
			return originalMutate(mutate, options);
		}) as typeof tasks.mutateAssignedTasks;

		const result = rt.updatePlan("w1", {
			taskId: "t-active",
			steps: [
				{ title: "rewrite step a", status: "in_progress" },
				{ title: "rewrite step b", status: "pending" },
			],
		});
		expect(injected, "the race hook must have fired before the plan mutation").toBe(true);
		expect(result.ok, `the in-lock archived result stays gentle: ${result.message}`).toBe(true);
		if (!result.ok) throw new Error(`expected archived result, got: ${result.message}`);
		expect(result.message, "the in-lock recheck answers with the archived receipt").toBe(ARCHIVED);
		expect(result.archived, "archived flag must be set so member RPC forwards planStatus=archived").toBe(true);
		expect(result.plan?.revision, "the returned snapshot is the archived plan, not a rewrite").toBe(3);
		expect(result.plan?.steps.map((step) => step.title)).toEqual(["audit the source", "submit the deliverable"]);

		const after = readTaskLedger(fixture.paths).get("t-active");
		expect(after?.state).toBe("pending_review");
		expect(after?.plan, "the archived plan must not be overwritten").toEqual(archivedPlan);
		expect(after?.plan?.revision).toBe(3);
		expect(after?.lastProgressAt).toBe(archivedProgressAt);
		expect(JSON.stringify(after?.plan)).not.toContain("rewrite");

		// The ledger on disk must be byte-identical to the state the concurrent deliver wrote (no follow-up plan write).
		const deliveredBytes = ledgerBytes(fixture.paths);
		expect(sameBytes(deliveredBytes, ledgerBytes(fixture.paths))).toBe(true);
		const again = rt.updatePlan("w1", {
			taskId: "t-active",
			steps: [
				{ title: "rewrite step c", status: "in_progress" },
				{ title: "rewrite step d", status: "pending" },
			],
		});
		expect(again.ok).toBe(true);
		expect(again.message).toBe(ARCHIVED);
		expect(sameBytes(ledgerBytes(fixture.paths), deliveredBytes), "a later plan write on the frozen row writes nothing").toBe(true);
	});

	it("member RPC plan forwards planStatus=archived when updatePlan loses the in-lock pending_review race", async () => {
		const fixture = freshGitProject("plan-pending-rpc-race");
		buildTeam(fixture);
		const runtime = new StewardRuntime({ cwd: fixture.dir, deliverToBoss: () => {} });
		const rt = runtimeInternals(runtime);
		stubPool(rt);

		const archivedPlan = {
			steps: [
				{ title: "audit the source", status: "done" as const },
				{ title: "submit the deliverable", status: "done" as const },
			],
			updatedAt: 1_700_000_000_000,
			revision: 3,
		};
		seedLedger(fixture.paths, [
			{
				taskId: "t-active",
				target: "w1",
				assigner: "m_fix",
				assignerLabel: "Lao Zhou",
				state: "active",
				text: "active task",
				title: "Active task",
				plan: {
					steps: [{ title: "one", status: "in_progress" }],
					updatedAt: 1_699_999_999_000,
					revision: 1,
				},
			},
		]);

		const tasks = rt.tasks;
		const originalMutate = tasks.mutateAssignedTasks.bind(tasks);
		let injected = false;
		(tasks as unknown as { mutateAssignedTasks: typeof tasks.mutateAssignedTasks }).mutateAssignedTasks = ((
			mutate: Parameters<typeof tasks.mutateAssignedTasks>[0],
			options?: Parameters<typeof tasks.mutateAssignedTasks>[1],
		) => {
			if (!injected) {
				injected = true;
				originalMutate((rows) => {
					const rec = rows.get("t-active");
					if (rec) {
						rec.state = "pending_review";
						rec.plan = archivedPlan;
					}
				});
			}
			return originalMutate(mutate, options);
		}) as typeof tasks.mutateAssignedTasks;

		const reply = await runtime.handleMemberRpc("w1", {
			kind: "plan",
			generation: 1,
			taskId: "t-active",
			steps: [
				{ title: "rewrite step a", status: "in_progress" },
				{ title: "rewrite step b", status: "pending" },
			],
			updatedAt: Date.now(),
		});
		expect(injected).toBe(true);
		expect(reply.ok).toBe(true);
		expect(reply.text).toBe(ARCHIVED);
		expect(reply.details).toMatchObject({
			planStatus: "archived",
			taskId: "t-active",
			steps: archivedPlan.steps,
		});
	});
});

describe("update-pending-review-guard", () => {
	function longPendingText(): { goal: string; text: string; briefInput: { files: string[]; writeScope: string[]; verify: string } } {
		const goal = "Long pending review contract. ".repeat(
			Math.ceil((MEMBER_TASK_MAX_CHARS + 200) / 32),
		);
		const briefInput = {
			files: ["src/app.ts"],
			writeScope: ["src/app.ts"],
			verify: "pnpm test",
		};
		const text = formatTaskBrief(goal, briefInput);
		expect(text.length).toBeGreaterThan(MEMBER_TASK_MAX_CHARS);
		return { goal, text, briefInput };
	}

	it("blocks pending_review update_task before mutating the ledger/body/root state (long→short)", async () => {
		const fixture = freshGitProject("pending-review-update-task");
		buildTeam(fixture);
		const rt = runtimeInternals(
			new StewardRuntime({ cwd: fixture.dir, deliverToBoss: () => {} }),
		);
		stubPool(rt);

		const { goal, text, briefInput } = longPendingText();
		const memberId = "t-pending-member";
		const rootId = "t-pending-root";
		const memberBody = taskBodyFile(fixture.paths, memberId);
		const rootBody = taskBodyFile(fixture.paths, rootId);
		mkdirSync(dirname(memberBody), { recursive: true });
		writeFileSync(memberBody, text, "utf8");
		writeFileSync(rootBody, text, "utf8");
		seedLedger(fixture.paths, [
			{
				taskId: memberId,
				target: "w1",
				assigner: "m_fix",
				assignerLabel: "Lao Zhou",
				state: "pending_review",
				text,
				title: "Long pending member",
				brief: makeStoredBrief(goal, briefInput),
				taskFile: memberBody,
				stateRevision: 7,
				workflowId: "wf-pending-test",
			},
			{
				taskId: rootId,
				target: "boss",
				assigner: "boss",
				assignerLabel: "boss",
				state: "pending_review",
				text,
				title: "Long pending root",
				brief: makeStoredBrief(goal, briefInput),
				taskFile: rootBody,
				stateRevision: 9,
			},
		]);

		const ledgerBefore = ledgerBytes(fixture.paths);
		const memberBodyBefore = readFileSync(memberBody);
		const rootBodyBefore = readFileSync(rootBody);

		const memberResult = await rt.updateTask(
			"m_fix",
			memberId,
			{
				goal: "short",
				title: "Short title",
				files: ["src/other.ts"],
				writeScope: ["src/other.ts"],
			},
			1,
		);
		expect(memberResult.ok).toBe(false);
		if (memberResult.ok) throw new Error(`expected refusal, got: ${memberResult.message}`);
		expect(memberResult.status).toBe("blocked");
		expect(memberResult.message).toContain("pending_review");
		expect(memberResult.message).toContain('create_wf({ wfId: "wf-pending-test"');
		expect(sameBytes(ledgerBytes(fixture.paths), ledgerBefore)).toBe(true);
		expect(existsSync(memberBody)).toBe(true);
		expect(readFileSync(memberBody).equals(memberBodyBefore)).toBe(true);
		const memberRecord = readTaskLedger(fixture.paths).get(memberId);
		expect(memberRecord?.stateRevision).toBe(7);
		expect(memberRecord?.taskFile).toBe(memberBody);
		expect(memberRecord?.title).toBe("Long pending member");
		expect(memberRecord?.text).toBe(text);
		expect(memberRecord?.brief?.files).toEqual(["src/app.ts"]);
		expect(memberRecord?.brief?.writeScope).toEqual(["src/app.ts"]);

		const rootResult = await rt.updateTask("boss", rootId, {
			goal: "short root",
			files: ["src/other.ts"],
		});
		expect(rootResult.ok).toBe(false);
		if (rootResult.ok) throw new Error(`expected refusal, got: ${rootResult.message}`);
		expect(rootResult.status).toBe("blocked");
		expect(rootResult.message).toContain("pending_review");
		expect(sameBytes(ledgerBytes(fixture.paths), ledgerBefore)).toBe(true);
		expect(existsSync(rootBody)).toBe(true);
		expect(readFileSync(rootBody).equals(rootBodyBefore)).toBe(true);
		const rootRecord = readTaskLedger(fixture.paths).get(rootId);
		expect(rootRecord?.stateRevision).toBe(9);
		expect(rootRecord?.taskFile).toBe(rootBody);
		expect(rootRecord?.title).toBe("Long pending root");
		expect(rootRecord?.text).toBe(text);
	});

	it("blocks pending_review update_wf before mutating the task/body or mirroring the workflow node", async () => {
		const fixture = freshGitProject("pending-review-update-wf");
		buildTeam(fixture);
		const rt = runtimeInternals(
			new StewardRuntime({ cwd: fixture.dir, deliverToBoss: () => {} }),
		);
		stubPool(rt);

		const { goal, text, briefInput } = longPendingText();
		const wfId = "wf-pending-review";
		const taskId = "t-pending-wf-step";
		const bodyPath = taskBodyFile(fixture.paths, taskId);
		mkdirSync(dirname(bodyPath), { recursive: true });
		writeFileSync(bodyPath, text, "utf8");
		seedLedger(fixture.paths, [
			{
				taskId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				state: "pending_review",
				text,
				title: "Pending wf step",
				brief: makeStoredBrief(goal, briefInput),
				taskFile: bodyPath,
				stateRevision: 4,
				workflowId: wfId,
			},
		]);
		mutateWorkflowLedger(fixture.paths, (ledger, markDirty) => {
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
						state: "running",
						pipe: "summary",
						target: "w1",
						assignedMember: "w1",
						taskId,
						goal,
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

		const ledgerBefore = ledgerBytes(fixture.paths);
		const workflowBefore = readFileSync(fixture.paths.workflows);
		const bodyBefore = readFileSync(bodyPath);

		const result = await rt.updateWf("boss", {
			wfId,
			nodeId: "step",
			goal: "short step",
			files: ["src/other.ts"],
			overrideManager: true,
		});
		expect(result.ok).toBe(false);
		expect(result.status).toBe("blocked");
		expect(result.message).toContain("pending_review");
		expect(result.message).toContain(`create_wf({ wfId: "${wfId}"`);
		expect(sameBytes(ledgerBytes(fixture.paths), ledgerBefore)).toBe(true);
		expect(sameBytes(readFileSync(fixture.paths.workflows), workflowBefore)).toBe(true);
		expect(existsSync(bodyPath)).toBe(true);
		expect(readFileSync(bodyPath).equals(bodyBefore)).toBe(true);

		const record = readTaskLedger(fixture.paths).get(taskId);
		expect(record?.stateRevision).toBe(4);
		expect(record?.taskFile).toBe(bodyPath);
		expect(record?.title).toBe("Pending wf step");
		expect(record?.text).toBe(text);
	});
});
