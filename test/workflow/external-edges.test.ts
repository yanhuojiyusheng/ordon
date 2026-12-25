import { utimesSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { DeliverableVerdict } from "../../src/workflow/deliverable.ts";
import type { GraphNodeState, GraphWorkflowStatus } from "../../src/workflow/graph-model.ts";
import { appendWorkflowHistory, mutateWorkflowLedger, readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { appendTaskHistory, readTaskHistory } from "../../src/workflow/task-history.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject, freshTemplateRepo, trackRuntime } from "../helpers/fixture.ts";
import { freshGitProject, runtimeInternals, seedLedger, stubPool } from "./_ledger-fixture.ts";

describe("external-direct-task-deliver", () => {
	/**
	 * Regression for Bella B3/F3: an edge whose external upstream is a direct (non-workflow) task id must
	 * fire as soon as that task is delivered (`pending_review` + `reportedDone`, with its verdict), not
	 * only when `finish_task` later closes it out. Before the fix a workflow created while the upstream
	 * task was still running stayed `running`/`waiting` forever with no token, while the same workflow
	 * created after the deliver dispatched immediately.
	 */

	function initGitRepo(prefix: string): string {
		return freshTemplateRepo(prefix.replace(/^steward-/, "").replace(/-+$/, "") || "git", { branch: "master", files: { "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
	}

	async function waitFor(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error(`Timed out waiting for: ${label}`);
	}

	interface Harness {
		dir: string;
		paths: ReturnType<typeof stewardPaths>;
		rt: StewardRuntime;
		runPrompts: Array<{ member: string; prompt: string }>;
		deliverAs: (
			memberName: string,
			taskId: string,
			summary: string,
			opts?: { verdict?: DeliverableVerdict },
		) => { ok: boolean; text?: string; version?: number };
		waitForMemberRunning: (memberName: string) => Promise<void>;
	}

	function makeHarness(
		prefix: string,
		members: Array<{ name: string; codename: string; role: "worker" | "reviewer" | "manager" }>,
	): Harness {
		const dir = initGitRepo(prefix);
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(
			team,
			paths,
			members.map((m) => ({ name: m.name, codename: m.codename, role: m.role, department: "" })),
		);
		saveTeam(paths, team);

		const runPrompts: Array<{ member: string; prompt: string }> = [];
		const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string }) => void>();

		const rt = new StewardRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		trackRuntime(rt);

		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		rt.pool.runTask = async (member: string, prompt: string, _timeoutMs?: number, signal?: AbortSignal) => {
			runPrompts.push({ member, prompt });
			return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
				const gate = (outcome: { status: "done" | "failed"; text: string }) => {
					if (gates.get(member) === gate) gates.delete(member);
					resolve(outcome);
				};
				gates.set(member, gate);
				const onAbort = () => gate({ status: "failed", text: "aborted" });
				if (signal?.aborted) onAbort();
				else signal?.addEventListener("abort", onAbort, { once: true });
			});
		};

		const deliverAs: Harness["deliverAs"] = (memberName, taskId, summary, opts) => {
			const sender = rt.reload().members[memberName]!;
			const nextVer = (rt.assignedTasks.get(taskId)?.deliverableVersion ?? 0) + 1;
			const out = (
				rt as unknown as {
					delivery: {
						deliverDeliverable: (
							m: typeof sender,
							ev: {
								kind: "deliver";
								generation: number;
								taskId: string;
								expectedVersion?: number;
								fields: { summary: string; verdict?: DeliverableVerdict };
							},
						) => { ok: boolean; version?: number; text?: string };
					};
				}
			).delivery.deliverDeliverable(sender, {
				kind: "deliver",
				generation: sender.generation ?? 1,
				taskId,
				expectedVersion: nextVer,
				fields: { summary, ...(opts?.verdict ? { verdict: opts.verdict } : {}) },
			});
			if (out.ok) {
				const done = gates.get(memberName);
				if (done) {
					gates.delete(memberName);
					done({ status: "done", text: summary });
				}
			}
			return out;
		};

		const waitForMemberRunning = (memberName: string) =>
			waitFor(() => gates.has(memberName), 10_000, `member ${memberName} running`);

		return { dir, paths, rt, runPrompts, deliverAs, waitForMemberRunning };
	}

	const w2Runs = (h: Harness) => h.runPrompts.filter((p) => p.member === "w2").length;

	describe("external direct-task edge wakes on deliver (no finish_task)", () => {
		it("dispatches the downstream node as soon as the upstream direct task delivers a pass verdict", async () => {
			const h = makeHarness("steward-direct-deliver-wake-", [
				{ name: "w1", codename: "Ada", role: "worker" },
				{ name: "w2", codename: "Bob", role: "worker" },
			]);
			const up = await h.rt.createTask("w1", "Upstream work", "boss");
			const tUpstream = up.taskId;
			await h.waitForMemberRunning("w1");

			// Downstream exists while the upstream direct task is still running: the external edge is pending.
			const downstream = await h.rt.createWf("boss", {
				nodes: { join: { target: "w2", goal: "Run after upstream deliver" } },
				edges: [{ from: tUpstream, to: "join", when: "pass" }],
			});
			expect(downstream.ok, downstream.message).toBe(true);
			const wfId = downstream.wfId!;
			expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.join!.state).toBe("waiting");
			expect(w2Runs(h)).toBe(0);

			// Direct deliver (pending_review + reportedDone, no finish_task) must advance the workflow right away.
			expect(h.deliverAs("w1", tUpstream, "Upstream done", { verdict: "pass" }).ok).toBe(true);
			expect(h.rt.assignedTasks.get(tUpstream)?.state).toBe("pending_review");
			await h.waitForMemberRunning("w2");
			expect(readWorkflowLedger(h.paths).workflows[wfId]!.status).toBe("running");
			expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.join!.state).toBe("running");
			expect(w2Runs(h)).toBe(1);

			// A later finish_task is idempotent: the already-fired edge must not dispatch the node a second time.
			const finished = await h.rt.finishTask("boss", tUpstream, { outcome: "done", summary: "accepted" });
			expect(finished.ok, finished.message).toBe(true);
			await new Promise((resolve) => setTimeout(resolve, 120));
			expect(w2Runs(h)).toBe(1);
			expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.join!.state).toBe("running");
			expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
		});

		it("routes a fail verdict at deliver time: fail edge fires, pass edge is skipped", async () => {
			const h = makeHarness("steward-direct-deliver-fail-", [
				{ name: "r1", codename: "Chen", role: "reviewer" },
				{ name: "w2", codename: "Bob", role: "worker" },
			]);
			const up = await h.rt.createTask("r1", "Audit upstream", "boss");
			const tUpstream = up.taskId;
			await h.waitForMemberRunning("r1");

			const passDownstream = await h.rt.createWf("boss", {
				nodes: { pass: { target: "w2", goal: "Handle pass" } },
				edges: [{ from: tUpstream, to: "pass", when: "pass" }],
			});
			expect(passDownstream.ok, passDownstream.message).toBe(true);
			const passWfId = passDownstream.wfId!;
			const failDownstream = await h.rt.createWf("boss", {
				nodes: { fail: { target: "w2", goal: "Handle failure" } },
				edges: [{ from: tUpstream, to: "fail", when: "fail" }],
			});
			expect(failDownstream.ok, failDownstream.message).toBe(true);
			const failWfId = failDownstream.wfId!;
			expect(readWorkflowLedger(h.paths).workflows[passWfId]!.nodes.pass!.state).toBe("waiting");
			expect(readWorkflowLedger(h.paths).workflows[failWfId]!.nodes.fail!.state).toBe("waiting");

			expect(h.deliverAs("r1", tUpstream, "Found problems", { verdict: "fail" }).ok).toBe(true);
			await h.waitForMemberRunning("w2");
			expect(readWorkflowLedger(h.paths).workflows[failWfId]!.nodes.fail!.state).toBe("running");
			// The mismatching pass edge is resolved to skipped at deliver time (the workflow archives as completed).
			await waitFor(() => !readWorkflowLedger(h.paths).workflows[passWfId], 10_000, "pass workflow archived");
			expect(w2Runs(h)).toBe(1);

			// Closing the upstream afterwards must not re-route or dispatch the skipped pass node.
			expect((await h.rt.finishTask("boss", tUpstream, { outcome: "done", summary: "closed" })).ok).toBe(true);
			await new Promise((resolve) => setTimeout(resolve, 120));
			expect(w2Runs(h)).toBe(1);
			expect((await h.rt.finishWf("boss", { wfId: failWfId, outcome: "cancelled" })).ok).toBe(true);
		});
	});
});

describe("external-edge-recovery", () => {
	/**
	 * Regression for Xander wave4 finding F3: a downstream workflow's external edge (`t-ext-src -> join`) whose source task finished
	 * while the `onWorkflowTaskSettled` wake was lost (crash / thrown hook) stays `token: "none"` forever. `hasPendingExternal` only
	 * looked at live `pending`/`assignedTasks`/running workflows, so `hasActiveWorkflowForOwner` reported the workflow inactive and
	 * startup never re-evaluated the edge. The fix treats terminal-history sources as progressable and re-runs `advanceInLock` +
	 * `executeEffects` for running workflows on startup/resume.
	 */

	async function waitFor(predicate: () => boolean, timeoutMs = 8_000, label = "condition"): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error(`Timed out waiting for ${label}`);
	}

	it("external edge recovery: a lost task-settlement wake is re-evaluated on startup and the downstream workflow stays active", async () => {
		const fixture = freshGitProject("ext-edge-recovery");
		hireMembers(fixture.team, fixture.paths, [
			{ name: "w1", codename: "Wendy", role: "worker", department: "" },
			{ name: "w2", codename: "Walt", role: "worker", department: "" },
		]);
		saveTeam(fixture.paths, fixture.team);
		seedLedger(fixture.paths, [
			{
				taskId: "t-ext-src",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				state: "active",
				text: "source work",
			},
		]);

		const rt = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-ext-1",
			deliverToBoss: () => {},
			onWarning: () => {},
		});
		stubPool(rt);
		runtimeInternals(rt).tasks.reloadAssignedTasks();
		let rt2: StewardRuntime | undefined;
		try {
			const created = await rt.createWf("boss", {
				nodes: { join: { target: "w2", goal: "continue after source" } },
				edges: [{ from: "t-ext-src", to: "join", when: "pass" }],
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const edgeId = readWorkflowLedger(fixture.paths).workflows[wfId]!.edges[0]!.id;
			expect(readWorkflowLedger(fixture.paths).workflows[wfId]!.nodes.join?.state).toBe("waiting");
			expect(readWorkflowLedger(fixture.paths).workflows[wfId]!.edgeStates[edgeId]?.token ?? "none").toBe("none");

			// Finish the source while the workflow wake hook throws: the task row is deleted and history appended, but the edge wake is lost.
			rt.onWorkflowTaskSettled = () => {
				throw new Error("simulated workflow wake crash");
			};
			await expect(rt.finishTask("boss", "t-ext-src", { outcome: "done", summary: "accepted" })).rejects.toThrow(
				/simulated workflow wake crash/,
			);
			expect(readTaskLedger(fixture.paths).has("t-ext-src"), "the source task row was really removed").toBe(false);
			expect(readTaskHistory(fixture.paths).find((row) => row.taskId === "t-ext-src")?.outcome, "the source is terminal in history").toBe(
				"done",
			);
			const crashed = readWorkflowLedger(fixture.paths).workflows[wfId]!;
			expect(crashed.status).toBe("running");
			expect(crashed.nodes.join?.state, "the crashed wake left the downstream join waiting").toBe("waiting");
			expect(crashed.edgeStates[edgeId]?.token ?? "none", "the crashed wake left the external edge token none").toBe("none");
		} finally {
			rt.stop();
		}

		// Restart: before start/recovery, the terminal-history source must already count as progressable (the workflow is not inactive).
		rt2 = new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-ext-2",
			deliverToBoss: () => {},
			onWarning: () => {},
		});
		stubPool(rt2);
		rt2.tracker.hydrate();
		rt2.pool.setContext = async () => {};
		rt2.pool.setMemberDir = async () => {};
		rt2.pool.releaseMemberDir = async () => {};
		rt2.pool.abort = async () => {};
		rt2.pool.say = async () => {};
		rt2.pool.insert = async () => "";
		let releaseRun!: () => void;
		const runHeld = new Promise<void>((resolve) => {
			releaseRun = resolve;
		});
		const startedRuns: string[] = [];
		rt2.pool.runTask = async (member) => {
			startedRuns.push(member);
			await runHeld;
			return { status: "done", text: "ok" };
		};
		runtimeInternals(rt2).tasks.reloadAssignedTasks();
		const wfId = Object.keys(readWorkflowLedger(fixture.paths).workflows)[0]!;
		const edgeId = readWorkflowLedger(fixture.paths).workflows[wfId]!.edges[0]!.id;
		expect(
			rt2.hasActiveWorkflowForOwner("boss"),
			"an unresolved external edge from a terminal-history source must not be reported inactive",
		).toBe(true);
		expect(rt2.activeWorkflowIdsForOwner("boss"), "the waiting workflow stays in the active list").toContain(wfId);

		try {
			rt2.start();
			rt2.resumeTasks();
			await waitFor(
				() => readWorkflowLedger(fixture.paths).workflows[wfId]?.nodes.join?.taskId !== undefined,
				8_000,
				"recovered join dispatch",
			);
			const recovered = readWorkflowLedger(fixture.paths).workflows[wfId]!;
			expect(recovered.edgeStates[edgeId]?.token, "startup reconciliation resolves the terminal-history edge").toBe("fired");
			expect(recovered.nodes.join?.state, "the downstream node really advances").toBe("running");
			const stepTaskId = recovered.nodes.join!.taskId!;
			expect(stepTaskId.length).toBeGreaterThan(0);
			expect(rt2.hasActiveWorkflowForOwner("boss"), "the advanced workflow is reported active").toBe(true);
			expect(rt2.activeWorkflowIdsForOwner("boss")).toContain(wfId);
			await waitFor(() => startedRuns.includes("w2"), 8_000, "w2 run");

			// The advanced step can complete normally (not a permanently stuck quiescent row).
			const delivered = await rt2.handleMemberRpc("w2", {
				kind: "deliver",
				generation: 1,
				requestId: "ext-join-deliver",
				taskId: stepTaskId,
				fields: { summary: "join done" },
				body: "join done body",
				expectedVersion: 1,
			});
			expect(delivered.ok, delivered.text).toBe(true);
			await waitFor(
				() => readWorkflowLedger(fixture.paths).workflows[wfId]?.nodes.join?.state === "done",
				8_000,
				"join node done",
			);
			const settled = readWorkflowLedger(fixture.paths).workflows[wfId]!;
			expect(settled.status, "the recovered write pipeline settles cleanly (awaiting merge/acceptance or archived)").not.toBe("running");
		} finally {
			releaseRun();
			await rt2.settlePending(5_000).catch(() => {});
			rt2.stop();
		}
	});

	it("external edge + cross-workflow refs: task/workflow sources older than the 200-row task-history display window still resolve", async () => {
		const fixture = freshGitProject("ext-edge-old-history");
		hireMembers(fixture.team, fixture.paths, [
			{ name: "w1", codename: "Wendy", role: "worker", department: "" },
			{ name: "w2", codename: "Walt", role: "worker", department: "" },
		]);
		saveTeam(fixture.paths, fixture.team);

		// Seed >200 task-history rows with the upstream source as the OLDEST row: `readTaskHistory`'s bounded display
		// window (newest 200) no longer contains it, so external-edge / refs resolution must read the full history.
		const at = Date.now();
		appendTaskHistory(fixture.paths, {
			version: 1,
			taskId: "t-old-src",
			assigner: "boss",
			assignerLabel: "boss",
			target: "w1",
			targetLabel: "Wendy",
			department: "",
			title: "Old upstream task",
			text: "Old upstream task",
			outcome: "done",
			createdAt: at - 10_000,
			finishedAt: at - 9_000,
			durationMs: 1_000,
			closedBy: "boss",
			closedByLabel: "boss",
			summary: "old upstream summary",
		});
		for (let i = 0; i < 205; i += 1) {
			appendTaskHistory(fixture.paths, {
				version: 1,
				taskId: `t-fill-${i}`,
				assigner: "boss",
				assignerLabel: "boss",
				target: "w1",
				targetLabel: "Wendy",
				department: "",
				text: "filler",
				outcome: "done",
				createdAt: at - 8_000 + i,
				finishedAt: at - 7_000 + i,
				durationMs: 1_000,
				closedBy: "boss",
				closedByLabel: "boss",
			});
		}
		appendWorkflowHistory(fixture.paths, {
			version: 3,
			id: "wf-old-arch",
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: ["w1"],
			status: "completed",
			nodeCount: 1,
			edgeCount: 0,
			createdAt: at - 5_000,
			finishedAt: at - 4_000,
			nodeSummary: [{ id: "draft", kind: "agent", state: "done", assignedMember: "w1", activations: 1, outputSummary: "old archived summary" }],
			topology: {
				entryNodes: ["draft"],
				outputNodes: ["draft"],
				nodes: { draft: { target: "w1", goal: "draft" } },
				edges: [],
			},
		});

		const prompts: string[] = [];
		const rt = new StewardRuntime({
			cwd: fixture.dir,
			deliverToBoss: () => {},
			onWarning: () => {},
		});
		stubPool(rt);
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => {};
		rt.pool.abort = async () => {};
		rt.pool.runTask = async (_member, prompt) => {
			prompts.push(prompt);
			return await new Promise<{ status: "done"; text: string }>(() => {});
		};
		runtimeInternals(rt).tasks.reloadAssignedTasks();
		try {
			const created = await rt.createWf("boss", {
				nodes: {
					join: { target: "w2", goal: "continue after old source", refs: ["wf-old-arch/draft"] },
				},
				edges: [{ from: "t-old-src", to: "join", when: "pass" }],
			});
			expect(created.ok, created.message).toBe(true);
			const wf = readWorkflowLedger(fixture.paths).workflows[created.wfId!]!;
			const edgeId = wf.edges[0]!.id;
			expect(
				wf.edgeStates[edgeId]?.token,
				"the old terminal task source must resolve and fire the external edge at creation",
			).toBe("fired");
			await waitFor(() => prompts.length > 0, 8_000, "join dispatch prompt");
			const joinTaskId = readWorkflowLedger(fixture.paths).workflows[created.wfId!]!.nodes.join?.taskId;
			expect(joinTaskId, "the downstream node must be dispatched").toBeTruthy();
			const joinRow = readTaskLedger(fixture.paths).get(joinTaskId!);
			const dispatchedContext = [
				joinRow?.text,
				joinRow?.contract?.context,
				joinRow?.brief?.context,
				rt.memberContextOf("w2", false)?.state,
			].filter(Boolean).join("\n");
			expect(
				dispatchedContext,
				`the old upstream task summary must be piped into the downstream step:\n${dispatchedContext}`,
			).toContain("old upstream summary");
			expect(
				dispatchedContext,
				`the old archived workflow ref must still resolve:\n${dispatchedContext}`,
			).toContain("old archived summary");
		} finally {
			rt.stop();
		}
	});
});

describe("external-fail-edge-closeout", () => {
	/**
	 * Regression for Lin L3: a `fail` edge whose external upstream is a task id must route the same way
	 * regardless of whether it is evaluated while the task is still `pending_review` (liveTask) or after
	 * `finish_task(done)` archived it into task history (histTask). The verdict captured by `deliver({ verdict })`
	 * has to survive closeout, while legacy history rows without a verdict keep the old semantics.
	 */

	function initGitRepo(prefix: string): string {
		return freshTemplateRepo(prefix.replace(/^steward-/, "").replace(/-+$/, "") || "git", { branch: "master", files: { "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
	}

	async function waitFor(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error(`Timed out waiting for: ${label}`);
	}

	interface Harness {
		dir: string;
		paths: ReturnType<typeof stewardPaths>;
		rt: StewardRuntime;
		runPrompts: Array<{ member: string; prompt: string }>;
		deliverAs: (
			memberName: string,
			taskId: string,
			summary: string,
			opts?: { verdict?: DeliverableVerdict },
		) => { ok: boolean; text?: string; version?: number };
		waitForMemberRunning: (memberName: string) => Promise<void>;
	}

	function makeHarness(
		prefix: string,
		members: Array<{ name: string; codename: string; role: "worker" | "reviewer" | "manager" }>,
	): Harness {
		const dir = initGitRepo(prefix);
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(
			team,
			paths,
			members.map((m) => ({ name: m.name, codename: m.codename, role: m.role, department: "" })),
		);
		saveTeam(paths, team);

		const runPrompts: Array<{ member: string; prompt: string }> = [];
		const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string }) => void>();

		const rt = new StewardRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		trackRuntime(rt);

		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		rt.pool.runTask = async (member: string, prompt: string, _timeoutMs?: number, signal?: AbortSignal) => {
			runPrompts.push({ member, prompt });
			return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
				const gate = (outcome: { status: "done" | "failed"; text: string }) => {
					if (gates.get(member) === gate) gates.delete(member);
					resolve(outcome);
				};
				gates.set(member, gate);
				const onAbort = () => gate({ status: "failed", text: "aborted" });
				if (signal?.aborted) onAbort();
				else signal?.addEventListener("abort", onAbort, { once: true });
			});
		};

		const deliverAs: Harness["deliverAs"] = (memberName, taskId, summary, opts) => {
			const sender = rt.reload().members[memberName]!;
			const nextVer = (rt.assignedTasks.get(taskId)?.deliverableVersion ?? 0) + 1;
			const out = (
				rt as unknown as {
					delivery: {
						deliverDeliverable: (
							m: typeof sender,
							ev: {
								kind: "deliver";
								generation: number;
								taskId: string;
								expectedVersion?: number;
								fields: { summary: string; verdict?: DeliverableVerdict };
							},
						) => { ok: boolean; version?: number; text?: string };
					};
				}
			).delivery.deliverDeliverable(sender, {
				kind: "deliver",
				generation: sender.generation ?? 1,
				taskId,
				expectedVersion: nextVer,
				fields: { summary, ...(opts?.verdict ? { verdict: opts.verdict } : {}) },
			});
			if (out.ok) {
				const done = gates.get(memberName);
				if (done) {
					gates.delete(memberName);
					done({ status: "done", text: summary });
				}
			}
			return out;
		};

		const waitForMemberRunning = (memberName: string) =>
			waitFor(() => gates.has(memberName), 10_000, `member ${memberName} running`);

		return { dir, paths, rt, runPrompts, deliverAs, waitForMemberRunning };
	}

	describe("external task fail-edge routing across task closeout", () => {
		it("fires the fail edge after closeout when the upstream task delivered verdict=fail (scenario A)", async () => {
			const h = makeHarness("steward-ext-fail-closeout-a-", [
				{ name: "w1", codename: "Ada", role: "worker" },
				{ name: "w2", codename: "Bob", role: "worker" },
			]);
			const up = await h.rt.createTask("w1", "Audit upstream", "boss");
			const tUpstream = up.taskId;
			await h.waitForMemberRunning("w1");

			// Downstream workflow created while the upstream task is still active: the external edge stays pending.
			const downstream = await h.rt.createWf("boss", {
				nodes: { x: { target: "w2", goal: "Handle upstream failure" } },
				edges: [{ from: tUpstream, to: "x", when: "fail" }],
			});
			expect(downstream.ok, downstream.message).toBe(true);
			const wfId = downstream.wfId!;
			expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.x!.state).toBe("waiting");
			expect(h.runPrompts.filter((p) => p.member === "w2")).toHaveLength(0);

			// Upstream delivers a fail verdict, then the superior closes the task out.
			expect(h.deliverAs("w1", tUpstream, "Found problems", { verdict: "fail" }).ok).toBe(true);
			const finished = await h.rt.finishTask("boss", tUpstream, { outcome: "done", summary: "closeout" });
			expect(finished.ok, finished.message).toBe(true);

			// The archived history row keeps the verdict, so the fail edge must fire and x must run.
			const hist = readTaskHistory(h.paths).find((r) => r.taskId === tUpstream);
			expect(hist?.deliverableVerdict).toBe("fail");
			await h.waitForMemberRunning("w2");
			expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.x!.state).toBe("running");
		});

		it("fires the fail edge before closeout when the upstream task is still pending_review (scenario B)", async () => {
			const h = makeHarness("steward-ext-fail-closeout-b-", [
				{ name: "w1", codename: "Ada", role: "worker" },
				{ name: "w2", codename: "Bob", role: "worker" },
			]);
			const up = await h.rt.createTask("w1", "Audit upstream", "boss");
			const tUpstream = up.taskId;
			await h.waitForMemberRunning("w1");

			expect(h.deliverAs("w1", tUpstream, "Found problems", { verdict: "fail" }).ok).toBe(true);
			expect(h.rt.assignedTasks.get(tUpstream)?.state).toBe("pending_review");

			const downstream = await h.rt.createWf("boss", {
				nodes: { x: { target: "w2", goal: "Handle upstream failure" } },
				edges: [{ from: tUpstream, to: "x", when: "fail" }],
			});
			expect(downstream.ok, downstream.message).toBe(true);
			const wfId = downstream.wfId!;
			await h.waitForMemberRunning("w2");
			expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.x!.state).toBe("running");
		});

		it("keeps legacy history semantics (no verdict) and pass/always edges working", async () => {
			const h = makeHarness("steward-ext-fail-closeout-legacy-", [
				{ name: "w2", codename: "Bob", role: "worker" },
			]);
			const legacyId = "t-legacy-verdictless";
			appendTaskHistory(h.paths, {
				version: 1,
				taskId: legacyId,
				assigner: "boss",
				assignerLabel: "boss",
				target: "w2",
				targetLabel: "Bob",
				department: "",
				text: "Legacy closed task without a verdict",
				outcome: "done",
				createdAt: 1_000,
				finishedAt: 2_000,
				durationMs: 1_000,
				closedBy: "boss",
				closedByLabel: "boss",
			});
			const parsed = readTaskHistory(h.paths).find((r) => r.taskId === legacyId);
			expect(parsed, "legacy row without deliverableVerdict must stay readable").toBeTruthy();
			expect(parsed?.deliverableVerdict).toBeUndefined();

			// Legacy verdict-less history keeps the old routing: fail edge skipped, pass edge fires.
			const failDownstream = await h.rt.createWf("boss", {
				nodes: { x: { target: "w2", goal: "Handle legacy failure" } },
				edges: [{ from: legacyId, to: "x", when: "fail" }],
			});
			expect(failDownstream.ok, failDownstream.message).toBe(true);
			const failWfId = failDownstream.wfId!;
			await waitFor(
				() => Boolean(readWorkflowHistory(h.paths).find((r) => r.id === failWfId)),
				10_000,
				"legacy fail downstream archived",
			);
			const failHist = readWorkflowHistory(h.paths).find((r) => r.id === failWfId);
			expect(failHist?.nodeSummary[0]?.state, "a verdict-less legacy row must not fire a fail edge").toBe("skipped");
			expect(h.runPrompts.filter((p) => p.member === "w2")).toHaveLength(0);

			const passDownstream = await h.rt.createWf("boss", {
				nodes: { y: { target: "w2", goal: "Continue after legacy pass" } },
				edges: [{ from: legacyId, to: "y", when: "pass" }],
			});
			expect(passDownstream.ok, passDownstream.message).toBe(true);
			const passWfId = passDownstream.wfId!;
			await h.waitForMemberRunning("w2");
			expect(readWorkflowLedger(h.paths).workflows[passWfId]!.nodes.y!.state).toBe("running");
		});
	});
});

describe("external-step-task-deliver", () => {
	/**
	 * Regression for Rhea R2: a workflow step task id used as an external upstream edge must wake the
	 * downstream workflow on deliver / auto-close (and on crash-recovery replay), exactly like a direct
	 * task id. Before the fix only `onWorkflowTaskDelivered` ran for workflow step tasks, so the
	 * downstream workflow stayed `running` with its entry node `waiting` forever.
	 */

	function initGitRepo(prefix: string): string {
		return freshTemplateRepo(prefix.replace(/^steward-/, "").replace(/-+$/, "") || "git", { branch: "master", files: { "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
	}

	async function waitFor(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error(`Timed out waiting for: ${label}`);
	}

	it("wakes a downstream workflow referencing a workflow step task id when that step delivers", async () => {
		const dir = initGitRepo("steward-step-external-wake-");
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "w2", codename: "Bob", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const runPrompts: Array<{ member: string; prompt: string }> = [];
		const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string }) => void>();
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, idleCoalesceMs: 0, useConfigNotifyCoalesce: false });
		trackRuntime(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		rt.pool.runTask = async (member: string, prompt: string, _timeoutMs?: number, signal?: AbortSignal) => {
			runPrompts.push({ member, prompt });
			return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
				const gate = (outcome: { status: "done" | "failed"; text: string }) => {
					if (gates.get(member) === gate) gates.delete(member);
					resolve(outcome);
				};
				gates.set(member, gate);
				if (signal?.aborted) gate({ status: "failed", text: "aborted" });
				else signal?.addEventListener("abort", () => gate({ status: "failed", text: "aborted" }), { once: true });
			});
		};
		const deliverAs = (memberName: string, taskId: string, summary: string, verdict?: DeliverableVerdict) => {
			const sender = rt.reload().members[memberName]!;
			const nextVer = (rt.assignedTasks.get(taskId)?.deliverableVersion ?? 0) + 1;
			return (
				rt as unknown as {
					delivery: {
						deliverDeliverable: (
							m: typeof sender,
							ev: {
								kind: "deliver";
								generation: number;
								taskId: string;
								expectedVersion?: number;
								fields: { summary: string; verdict?: DeliverableVerdict };
							},
						) => { ok: boolean; version?: number; text?: string };
					};
				}
			).delivery.deliverDeliverable(sender, {
				kind: "deliver",
				generation: sender.generation ?? 1,
				taskId,
				expectedVersion: nextVer,
				fields: { summary, ...(verdict ? { verdict } : {}) },
			});
		};
		const w2Runs = () => runPrompts.filter((p) => p.member === "w2").length;

		try {
			const owner = await rt.createWf("boss", {
				nodes: { step: { target: "w1", goal: "Do the step" } },
			});
			expect(owner.ok, owner.message).toBe(true);
			const ownerWfId = owner.wfId!;
			await waitFor(() => readWorkflowLedger(paths).workflows[ownerWfId]?.nodes.step?.taskId !== undefined, 10_000, "owner step dispatched");
			const stepTaskId = readWorkflowLedger(paths).workflows[ownerWfId]!.nodes.step!.taskId!;

			// Downstream exists while the upstream step task is still running: its external edge stays pending.
			const downstream = await rt.createWf("boss", {
				nodes: { join: { target: "w2", goal: "Run after upstream step deliver" } },
				edges: [{ from: stepTaskId, to: "join", when: "pass" }],
			});
			expect(downstream.ok, downstream.message).toBe(true);
			const downstreamWfId = downstream.wfId!;
			expect(readWorkflowLedger(paths).workflows[downstreamWfId]!.nodes.join!.state).toBe("waiting");
			expect(w2Runs()).toBe(0);

			// Deliver the workflow step while its turn is still in flight (no turn-end auto-close yet): the
			// downstream workflow must be woken right away.
			expect(deliverAs("w1", stepTaskId, "Step delivered", "pass").ok).toBe(true);
			await waitFor(() => w2Runs() === 1, 10_000, "downstream node dispatched on step deliver");
			expect(readWorkflowLedger(paths).workflows[downstreamWfId]!.nodes.join!.state).toBe("running");

			// Turn-end auto-close of the step row must not dispatch the downstream node a second time.
			const w1Gate = gates.get("w1");
			w1Gate?.({ status: "done", text: "Step delivered" });
			await new Promise((resolve) => setTimeout(resolve, 150));
			expect(w2Runs()).toBe(1);
			expect(readWorkflowLedger(paths).workflows[downstreamWfId]!.nodes.join!.state).toBe("running");
			expect((await rt.finishWf("boss", { wfId: downstreamWfId, outcome: "cancelled" })).ok).toBe(true);
		} finally {
			rt.stop();
		}
	});

	it("wakes a downstream workflow referencing a workflow step task id on crash-recovery replay", async () => {
		const OWNER_WF = "wf-owner-step";
		const DOWNSTREAM_WF = "wf-downstream-ext";
		const TASK_ID = "t-wfstep-ext";
		const SESSION_ID = "sess-step-ext-recovery";
		const fixture = freshProject("step-external-recovery");
		hireMembers(fixture.team, fixture.paths, [
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "w2", codename: "Bob", role: "worker", department: "" },
		]);
		saveTeam(fixture.paths, fixture.team);
		const startedAt = Date.now() - 5_000;
		const reportPath = `${fixture.paths.tasks}.wfstep-ext-report`;
		writeFileSync(reportPath, "step delivered", "utf8");
		const future = new Date(Date.now() + 2_000);
		utimesSync(reportPath, future, future);
		seedLedger(fixture.paths, [
			{
				taskId: TASK_ID,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				state: "active",
				text: "Do the workflow step",
				reportedDone: true,
				lastReportText: "step delivered",
				reportPath,
				deliverableVersion: 1,
				deliverablePath: reportPath,
				deliverableVerdict: "pass",
				workflowId: OWNER_WF,
				workflowNodeId: "step",
				workflowNodeKind: "work",
				createdAt: startedAt - 10_000,
				run: {
					sessionId: SESSION_ID,
					sender: "boss",
					generation: 1,
					acceptedAt: startedAt,
					started: { at: startedAt },
				},
			},
		]);
		const now = Date.now();
		const node = (id: string, target: string, state: GraphNodeState, extra: Record<string, unknown> = {}) => ({
			id,
			kind: "agent" as const,
			state,
			pipe: "summary" as const,
			target,
			assignedMember: target,
			goal: `goal ${id}`,
			activations: 1,
			updatedAt: now,
			...extra,
		});
		mutateWorkflowLedger(fixture.paths, (ledger, markDirty) => {
			const base = {
				version: 3 as const,
				owner: "boss",
				ownerDepartment: "",
				round: 1,
				reworkCount: 0,
				contributors: [],
				edgeStates: {},
				edgeSeq: 0,
				activitySeq: 1,
				createdAt: now,
				roundStartedAt: now,
				updatedAt: now,
			};
			ledger.workflows[OWNER_WF] = {
				...base,
				id: OWNER_WF,
				entryNodes: ["step"],
				outputNodes: ["step"],
				status: "running" as GraphWorkflowStatus,
				nodes: { step: node("step", "w1", "running", { taskId: TASK_ID }) },
				nodeOrder: ["step"],
				edges: [],
			};
			ledger.workflows[DOWNSTREAM_WF] = {
				...base,
				id: DOWNSTREAM_WF,
				entryNodes: ["join"],
				outputNodes: ["join"],
				status: "running" as GraphWorkflowStatus,
				nodes: { join: node("join", "w2", "waiting") },
				nodeOrder: ["join"],
				edges: [{ id: "e1", from: TASK_ID, to: "join", when: "pass", back: false }],
				edgeStates: { e1: { token: "none", runs: 0 } },
			};
			markDirty();
		});

		const rt = new StewardRuntime({ cwd: fixture.dir, sessionId: SESSION_ID, deliverToBoss: () => {}, onWarning: () => {} });
		stubPool(rt);
		rt.pool.runTask = async (_member, _prompt, _timeoutMs, signal) =>
			await new Promise((resolve) => {
				if (signal?.aborted) resolve({ status: "failed", text: "aborted" });
				else signal?.addEventListener("abort", () => resolve({ status: "failed", text: "aborted" }), { once: true });
			});
		try {
			expect(rt.resumeTasks()).toBe(0);
			await waitFor(
				() => readWorkflowLedger(fixture.paths).workflows[DOWNSTREAM_WF]?.nodes.join?.state !== "waiting",
				5_000,
				"downstream node woken by recovered step task",
			);
			const downstream = readWorkflowLedger(fixture.paths).workflows[DOWNSTREAM_WF];
			expect(downstream?.edges.find((e) => e.id === "e1")).toBeDefined();
			expect(downstream?.edgeStates.e1?.token, "the external edge from the step task must fire").toBe("fired");
		} finally {
			rt.stop();
		}
	});
});

describe("external-step-task-failure-wake", () => {
	/**
	 * Regression (Cyrus audit C4): a workflow step task used as an external upstream edge must wake the downstream
	 * workflow when the step ends failed or without a deliver.
	 *
	 * The step row is auto-closed (deleted from tasks.json) and archived with history outcome "cancelled", so
	 * `hasPendingExternal` is false afterwards — but the success-only external-edge wake (`onWorkflowTaskSettled`)
	 * was skipped for `workflowStepUndelivered`, leaving the downstream workflow stuck in `running` with its entry
	 * node `waiting` forever (and `wait` refusing it as "no nodes in flight"). The persisted history outcome now
	 * lets `evaluateExternalEdge` skip the edge and converge the downstream workflow.
	 */

	function initGitRepo(prefix: string): string {
		return freshTemplateRepo(prefix.replace(/^steward-/, "").replace(/-+$/, "") || "git", { branch: "master", files: { "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
	}

	async function waitFor(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error(`Timed out waiting for: ${label}`);
	}

	function makeHarness(prefix: string, members: Array<{ name: string; codename: string; role: "worker" | "reviewer" }>) {
		const dir = initGitRepo(prefix);
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, members.map((m) => ({ name: m.name, codename: m.codename, role: m.role, department: "" })));
		saveTeam(paths, team);

		const runPrompts: Array<{ member: string; prompt: string }> = [];
		const gates = new Map<
			string,
			(outcome: { status: "done" | "failed"; text: string; error?: string }) => void
		>();
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, idleCoalesceMs: 0, useConfigNotifyCoalesce: false });
		trackRuntime(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		rt.pool.runTask = async (member: string, prompt: string, _timeoutMs?: number, signal?: AbortSignal) => {
			runPrompts.push({ member, prompt });
			return await new Promise<{ status: "done" | "failed"; text: string; error?: string }>((resolve) => {
				const gate = (outcome: { status: "done" | "failed"; text: string; error?: string }) => {
					if (gates.get(member) === gate) gates.delete(member);
					resolve(outcome);
				};
				gates.set(member, gate);
				if (signal?.aborted) gate({ status: "failed", text: "", error: "aborted" });
				else signal?.addEventListener("abort", () => gate({ status: "failed", text: "", error: "aborted" }), { once: true });
			});
		};

		const endTurn = (member: string, outcome: { status: "done" | "failed"; text: string; error?: string }) =>
			waitFor(() => gates.has(member), 10_000, `member ${member} running`).then(() => {
				const gate = gates.get(member);
				gates.delete(member);
				gate?.(outcome);
			});
		const waitRunning = (member: string) => waitFor(() => gates.has(member), 10_000, `member ${member} running`);
		const deliverAs = (memberName: string, taskId: string, summary: string, verdict?: DeliverableVerdict) => {
			const sender = rt.reload().members[memberName]!;
			const nextVer = (rt.assignedTasks.get(taskId)?.deliverableVersion ?? 0) + 1;
			return (
				rt as unknown as {
					delivery: {
						deliverDeliverable: (
							m: typeof sender,
							ev: {
								kind: "deliver";
								generation: number;
								taskId: string;
								expectedVersion?: number;
								fields: { summary: string; verdict?: DeliverableVerdict };
							},
						) => { ok: boolean; version?: number; text?: string };
					};
				}
			).delivery.deliverDeliverable(sender, {
				kind: "deliver",
				generation: sender.generation ?? 1,
				taskId,
				expectedVersion: nextVer,
				fields: { summary, ...(verdict ? { verdict } : {}) },
			});
		};
		const w2Runs = () => runPrompts.filter((p) => p.member === "w2").length;

		return { dir, paths, rt, runPrompts, endTurn, waitRunning, deliverAs, w2Runs };
	}

	describe("external edge wake-up when a workflow step task fails or ends undelivered", () => {
		it("a failed upstream step task wakes the downstream workflow instead of leaving it stuck running", async () => {
			const h = makeHarness("steward-ext-step-fail-", [
				{ name: "r1", codename: "Rhea", role: "reviewer" },
				{ name: "w2", codename: "Bob", role: "worker" },
			]);
			const upstream = await h.rt.createWf("boss", {
				nodes: { step: { target: "r1", goal: "Evaluate the change", readOnly: true } },
			});
			expect(upstream.ok, upstream.message).toBe(true);
			const upId = upstream.wfId!;
			await h.waitRunning("r1");
			const stepTaskId = readWorkflowLedger(h.paths).workflows[upId]!.nodes.step!.taskId!;

			const downstream = await h.rt.createWf("boss", {
				nodes: { join: { target: "w2", goal: "Run after upstream passes" } },
				edges: [{ from: stepTaskId, to: "join", when: "pass" }],
			});
			expect(downstream.ok, downstream.message).toBe(true);
			const downId = downstream.wfId!;
			expect(readWorkflowLedger(h.paths).workflows[downId]!.nodes.join!.state).toBe("waiting");
			expect(h.w2Runs()).toBe(0);

			// Let the upstream step turn end in failure (no deliver): its task row is auto-closed with history outcome "cancelled".
			await h.endTurn("r1", { status: "failed", text: "", error: "upstream exploded" });
			await waitFor(
				() => readTaskHistory(h.paths).find((row) => row.taskId === stepTaskId)?.outcome === "cancelled",
				10_000,
				"upstream step task history archived as cancelled",
			);
			expect(readWorkflowLedger(h.paths).workflows[upId]?.status, "the upstream workflow blocks on the failed node").toBe("blocked");
			expect(h.w2Runs(), "a skipped external edge must not dispatch the downstream node").toBe(0);

			// The downstream workflow must converge (no longer a fake running row with a waiting external node).
			await waitFor(
				() => readWorkflowLedger(h.paths).workflows[downId] === undefined,
				10_000,
				"downstream workflow converged and archived",
			);
			const downHistory = readWorkflowHistory(h.paths).filter((row) => row.id === downId);
			expect(downHistory, "the downstream workflow leaves one terminal archive record").toHaveLength(1);
			expect(["completed", "cancelled"]).toContain(downHistory[0]!.status);
			expect(downHistory[0]!.nodeSummary.every((n) => n.state === "skipped" || n.state === "cancelled")).toBe(true);
		});

		it("a workflow step turn ending without deliver also wakes the downstream workflow", async () => {
			const h = makeHarness("steward-ext-step-undelivered-", [
				{ name: "r1", codename: "Rhea", role: "reviewer" },
				{ name: "w2", codename: "Bob", role: "worker" },
			]);
			const upstream = await h.rt.createWf("boss", {
				nodes: { step: { target: "r1", goal: "Evaluate quietly", readOnly: true } },
			});
			expect(upstream.ok, upstream.message).toBe(true);
			const upId = upstream.wfId!;
			await h.waitRunning("r1");
			const stepTaskId = readWorkflowLedger(h.paths).workflows[upId]!.nodes.step!.taskId!;
			const downstream = await h.rt.createWf("boss", {
				nodes: { join: { target: "w2", goal: "Run after upstream passes" } },
				edges: [{ from: stepTaskId, to: "join", when: "pass" }],
			});
			expect(downstream.ok, downstream.message).toBe(true);
			const downId = downstream.wfId!;

			// Turn ends successfully but without any deliver or read-only reply: the step is archived as undelivered/cancelled.
			await h.endTurn("r1", { status: "done", text: "" });
			await waitFor(
				() => readWorkflowLedger(h.paths).workflows[downId] === undefined,
				10_000,
				"downstream workflow converged after undelivered step",
			);
			const history = readWorkflowHistory(h.paths).filter((row) => row.id === downId);
			expect(history).toHaveLength(1);
			expect(h.w2Runs()).toBe(0);
		});

		it("the successful pass edge still wakes the downstream workflow exactly once (no regression)", async () => {
			const h = makeHarness("steward-ext-step-pass-", [
				{ name: "r1", codename: "Rhea", role: "reviewer" },
				{ name: "w2", codename: "Bob", role: "worker" },
			]);
			const upstream = await h.rt.createWf("boss", {
				nodes: { step: { target: "r1", goal: "Evaluate the change", readOnly: true } },
			});
			expect(upstream.ok, upstream.message).toBe(true);
			const upId = upstream.wfId!;
			await h.waitRunning("r1");
			const stepTaskId = readWorkflowLedger(h.paths).workflows[upId]!.nodes.step!.taskId!;
			const downstream = await h.rt.createWf("boss", {
				nodes: { join: { target: "w2", goal: "Run after upstream passes" } },
				edges: [{ from: stepTaskId, to: "join", when: "pass" }],
			});
			expect(downstream.ok, downstream.message).toBe(true);
			const downId = downstream.wfId!;
			expect(readWorkflowLedger(h.paths).workflows[downId]!.nodes.join!.state).toBe("waiting");

			expect(h.deliverAs("r1", stepTaskId, "LGTM", "pass").ok).toBe(true);
			await waitFor(() => h.w2Runs() === 1, 10_000, "downstream node dispatched on step pass");
			expect(readWorkflowLedger(h.paths).workflows[downId]!.nodes.join!.state).toBe("running");

			// Turn-end auto-close of the already delivered step must not dispatch the downstream node a second time.
			await h.endTurn("r1", { status: "done", text: "LGTM" });
			await new Promise((resolve) => setTimeout(resolve, 150));
			expect(h.w2Runs(), "the pass edge must dispatch the downstream node exactly once").toBe(1);
			expect(readWorkflowLedger(h.paths).workflows[downId]!.nodes.join!.state).toBe("running");
			expect((await h.rt.finishWf("boss", { wfId: downId, outcome: "cancelled" })).ok).toBe(true);
		});
	});

	describe("failed step notification must not rewrite the owning workflow's blocked node", () => {
		it("keeps a failed parallel-branch node blocked with its real reason and still wakes an external downstream workflow", async () => {
			const h = makeHarness("steward-ext-step-parallel-fail-", [
				{ name: "r1", codename: "Rhea", role: "reviewer" },
				{ name: "r2", codename: "Rin", role: "reviewer" },
				{ name: "w2", codename: "Bob", role: "worker" },
			]);
			const upstream = await h.rt.createWf("boss", {
				nodes: {
					a: { target: "r1", goal: "Audit branch A", readOnly: true },
					b: { target: "r2", goal: "Audit branch B", readOnly: true },
					c: { target: "w2", goal: "Combine findings", writeScope: ["a.ts"] },
				},
				edges: ["a -> c", "b -> c"],
			});
			expect(upstream.ok, upstream.message).toBe(true);
			const upId = upstream.wfId!;
			await h.waitRunning("r1");
			await h.waitRunning("r2");
			const aTaskId = readWorkflowLedger(h.paths).workflows[upId]!.nodes.a!.taskId!;
			const bTaskId = readWorkflowLedger(h.paths).workflows[upId]!.nodes.b!.taskId!;

			// A downstream workflow whose external edge runs off the failing step task: it must still converge.
			const downstream = await h.rt.createWf("boss", {
				nodes: { join: { target: "w2", goal: "Run after A passes" } },
				edges: [{ from: aTaskId, to: "join", when: "pass" }],
			});
			expect(downstream.ok, downstream.message).toBe(true);
			const downId = downstream.wfId!;

			// Branch A fails while branch B is still running, so the owning workflow is not quiescent yet.
			await h.endTurn("r1", { status: "failed", text: "", error: "upstream exploded" });
			await waitFor(
				() => readWorkflowLedger(h.paths).workflows[upId]?.nodes.a?.state === "blocked",
				10_000,
				"branch A node blocked by onWorkflowTaskFailed",
			);
			const afterFail = readWorkflowLedger(h.paths).workflows[upId]!;
			expect(afterFail.nodes.a!.blockReason, "the real failure reason must survive the external-edge wake").toMatch(/upstream exploded/);
			expect(afterFail.nodes.a!.blockReason, "the blocked node must not be rewritten as cancelled").not.toMatch(/Cancelled: task/);
			expect(afterFail.nodes.b!.state, "the parallel branch keeps running").toBe("running");
			expect(afterFail.status, "the owning workflow stays running while branch B is in flight").toBe("running");

			// The external downstream workflow settles as skipped without touching the blocked node.
			await waitFor(() => readWorkflowLedger(h.paths).workflows[downId] === undefined, 10_000, "downstream workflow converged");
			expect(readWorkflowHistory(h.paths).filter((row) => row.id === downId)).toHaveLength(1);

			// Let branch B pass: the owning workflow must settle as blocked (keeping the failure reason), never
			// archiving itself as cancelled (which would also force-drop its pipeline worktree and lose branch work).
			expect(h.deliverAs("r2", bTaskId, "LGTM", "pass").ok).toBe(true);
			await waitFor(
				() => readWorkflowLedger(h.paths).workflows[upId]?.status === "blocked",
				10_000,
				"owning workflow settles as blocked",
			);
			await new Promise((resolve) => setTimeout(resolve, 150));
			const settled = readWorkflowLedger(h.paths).workflows[upId];
			expect(settled?.status, "a failed workflow stays blocked in the ledger instead of being archived cancelled").toBe("blocked");
			expect(settled?.nodes.a?.state).toBe("blocked");
			expect(settled?.nodes.a?.blockReason).toMatch(/upstream exploded/);
			expect(
				readWorkflowHistory(h.paths).find((row) => row.id === upId),
				"no cancelled/completed archive may be written for the blocked workflow",
			).toBeUndefined();
			// Clean up the blocked workflow for the test fixture.
			expect((await h.rt.finishWf("boss", { wfId: upId, outcome: "cancelled" })).ok).toBe(true);
		});
	});
});
