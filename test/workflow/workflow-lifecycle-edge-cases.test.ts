import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { memberDeliverablesDir, ordonPaths } from "../../src/project/paths.ts";
import { alignPools } from "../../src/team/pool.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { MemberPool } from "../../src/team/types.ts";
import type { DeliverableVerdict } from "../../src/workflow/deliverable.ts";
import { onWorkflowTaskDeliveredForHost, type WorkflowEngineHooks } from "../../src/workflow/graph-engine.ts";
import type { GraphWorkflowRecord } from "../../src/workflow/graph-model.ts";
import { mutateWorkflowLedger, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import type { RuntimeHost } from "../../src/workflow/runtime-types.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject, freshTemplateRepo, trackRuntime } from "../helpers/fixture.ts";

describe("create-wf-target-ambiguity", () => {
	/**
	 * Regression for Rhea S6: create_wf target resolution must fail closed when a legacy roster holds
	 * both a member and a pool under the same bare name (same rule as createTask), instead of writing a
	 * workflow that only fails at dispatch time. The explicit `pool:` prefix must still resolve the pool.
	 */

	function initGitRepo(prefix: string): string {
		return freshTemplateRepo(prefix.replace(/^ordon-/, "").replace(/-+$/, "") || "git", { branch: "master", files: { "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
	}

	async function waitFor(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error(`Timed out waiting for: ${label}`);
	}

	it("create_wf refuses a bare target matching both a member and a pool, while pool:<name> still resolves the pool", async () => {
		const dir = initGitRepo("ordon-create-wf-ambiguous-");
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "W1", role: "worker", department: "" },
			{ name: "docs", codename: "Dana", role: "worker", department: "" },
		]);
		// Legacy roster: a pool shares the bare name of an existing member (normally rejected at hire/pool creation).
		const pool: MemberPool = {
			name: "docs",
			role: "worker",
			department: "",
			members: ["w1"],
			createdAt: new Date().toISOString(),
		};
		team.pools = [...(team.pools ?? []), pool];
		saveTeam(paths, team);

		const runPrompts: Array<{ member: string; prompt: string }> = [];
		const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => true, idleCoalesceMs: 0, useConfigNotifyCoalesce: false });
		trackRuntime(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		rt.pool.runTask = async (member: string, prompt: string, _timeoutMs?: number, signal?: AbortSignal) => {
			runPrompts.push({ member, prompt });
			return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
				if (signal?.aborted) resolve({ status: "failed", text: "aborted" });
				else signal?.addEventListener("abort", () => resolve({ status: "failed", text: "aborted" }), { once: true });
			});
		};

		try {
			const ambiguous = await rt.createWf("boss", {
				nodes: { step: { target: "docs", goal: "Ambiguous target" } },
			});
			expect(ambiguous.ok).toBe(false);
			expect(ambiguous.message).toMatch(/matches both member Dana\(docs\) and pool "docs"/);
			expect(
				Object.keys(readWorkflowLedger(paths).workflows),
				"a refused create_wf must not write a blocked workflow into the ledger",
			).toHaveLength(0);

			const explicit = await rt.createWf("boss", {
				nodes: { step: { target: "pool:docs", goal: "Explicit pool target" } },
			});
			expect(explicit.ok, explicit.message).toBe(true);
			await waitFor(() => runPrompts.some((p) => p.member === "w1"), 10_000, "pool member w1 dispatched");
			expect(runPrompts.filter((p) => p.member === "w1")).toHaveLength(1);
			expect(runPrompts.some((p) => p.member === "docs")).toBe(false);
		} finally {
			rt.stop();
		}
	});
});

describe("deliver-replay-workflow-hook", () => {
	function initGitRepo(prefix: string): string {
		return freshTemplateRepo(prefix.replace(/^ordon-/, "").replace(/-+$/, "") || "git", { branch: "master", files: { "app.ts": "export const v = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
	}

	async function waitFor(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		throw new Error("Timed out waiting for condition");
	}

	it("a committed workflow delivery replay still notifies the hook once without duplicating downstream work or versions", async () => {
		const dir = initGitRepo("ordon-wf-replay-");
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "r1", codename: "Chen", role: "reviewer", department: "" },
		]);
		saveTeam(paths, team);

		const gates = new Map<string, () => void>();
		const bossMessages: string[] = [];
		const rt = new OrdonRuntime({
			cwd: dir,
			deliverToBoss: (text) => {
				bossMessages.push(text);
				return true;
			},
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		trackRuntime(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.runTask = async (member: string) =>
			await new Promise<{ status: "done"; text: string }>((resolve) => {
				gates.set(member, () => resolve({ status: "done", text: "ok" }));
			});

		const deliverAs = (
			memberName: string,
			taskId: string,
			summary: string,
			expectedVersion?: number,
			verdict?: DeliverableVerdict,
			keepOpen = false,
		) => {
			const sender = rt.reload().members[memberName]!;
			const version = expectedVersion ?? (rt.assignedTasks.get(taskId)?.deliverableVersion ?? 0) + 1;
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
						) => { ok: boolean; version?: number; replayed?: boolean; text?: string };
					};
				}
			).delivery.deliverDeliverable(sender, {
				kind: "deliver",
				generation: sender.generation ?? 1,
				taskId,
				expectedVersion: version,
				fields: { summary, ...(verdict ? { verdict } : {}) },
			});
			if (!keepOpen) {
				const done = gates.get(memberName);
				if (done) {
					gates.delete(memberName);
					done();
				}
			}
			return out;
		};

		const created = await rt.createWf("boss", {
			nodes: {
				step: { target: "w1", goal: "Do the work" },
				verify: { target: "r1", goal: "Verify the work", readOnly: true },
			},
			edges: ["step -> verify"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const node = (id: string) => readWorkflowLedger(paths).workflows[wfId]?.nodes[id];

		await waitFor(() => Boolean(node("step")?.taskId));
		await waitFor(() => gates.has("w1"));
		const stepTaskId = node("step")!.taskId!;

		const realHook = rt.onWorkflowTaskDelivered.bind(rt);
		const hookSpy = vi.spyOn(rt, "onWorkflowTaskDelivered").mockImplementation(() => ({ suppressDefaultReceipt: true }));
		// The submission path also fires the settled wake (for workflows using a step task as an external upstream edge);
		// silence it during the simulated "hook never ran" first submission and restore the real implementation before replay.
		const realSettled = rt.onWorkflowTaskSettled.bind(rt);
		const settledSpy = vi.spyOn(rt, "onWorkflowTaskSettled").mockImplementation(() => {});
		// First submission commits the deliverable, but simulate the old failure mode where the workflow hook never ran
		// (keep the worker turn open so the step row remains in tasks.json until replay).
		const first = deliverAs("w1", stepTaskId, "Work complete", 1, undefined, true);
		expect(first.ok, first.text).toBe(true);
		expect(first.version).toBe(1);
		expect(node("step")?.state).toBe("running");
		expect(node("verify")?.taskId).toBeUndefined();
		expect(hookSpy).toHaveBeenCalledTimes(1);

		// An identical stale retry is a replay: it must still reach the workflow hook and advance the node.
		hookSpy.mockImplementation((input) => realHook(input));
		settledSpy.mockImplementation((taskId, outcome) => realSettled(taskId, outcome));
		const replay = deliverAs("w1", stepTaskId, "Work complete", 1, undefined, true);
		expect(replay.ok, replay.text).toBe(true);
		expect(replay).toMatchObject({ replayed: true, version: 1 });
		expect(hookSpy).toHaveBeenCalledTimes(2);
		await waitFor(() => Boolean(node("verify")?.taskId));
		await waitFor(() => gates.has("r1"));
		const verifyTaskId = node("verify")!.taskId!;
		expect(node("step")?.state).toBe("done");
		expect(node("verify")?.state).toBe("running");

		// Replaying again refreshes the output only: no second verify dispatch, no second version, no extra receipt.
		const replayAgain = deliverAs("w1", stepTaskId, "Work complete", 1);
		expect(replayAgain.ok, replayAgain.text).toBe(true);
		expect(replayAgain).toMatchObject({ replayed: true, version: 1 });
		expect(hookSpy).toHaveBeenCalledTimes(3);
		expect(node("step")?.state).toBe("done");
		expect(node("verify")?.taskId).toBe(verifyTaskId);
		expect(
			[...rt.assignedTasks.values()].filter((rec) => rec.workflowId === wfId && rec.workflowNodeId === "verify"),
		).toHaveLength(1);
		expect(bossMessages).toEqual([]);
		const deliverableFiles = readdirSync(memberDeliverablesDir(paths, "w1", 1, undefined)).filter(
			(name) => name.startsWith(stepTaskId) && /\.v\d+\.md$/.test(name),
		);
		expect(deliverableFiles).toEqual([`${stepTaskId}.v1.md`]);
	});
});

describe("workflow-deliver-write-failure", () => {
	function initGitRepo(prefix: string): string {
		return freshTemplateRepo(prefix.replace(/^ordon-/, "").replace(/-+$/, "") || "git", { branch: "master", files: { "a.ts": "export const a = 1;\n", "b.ts": "export const b = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
	}

	async function waitFor(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error(`Timed out waiting for: ${label}`);
	}

	function makeHarness(prefix: string) {
		const dir = initGitRepo(prefix);
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const bossMessages: string[] = [];
		const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string; error?: string }) => void>();
		const rt = new OrdonRuntime({
			cwd: dir,
			deliverToBoss: (text) => {
				bossMessages.push(text);
				return true;
			},
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		trackRuntime(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		rt.pool.runTask = async (member: string) =>
			await new Promise<{ status: "done" | "failed"; text: string; error?: string }>((resolve) => {
				gates.set(member, resolve);
			});

		const deliverAs = (memberName: string, taskId: string, summary: string) => {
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
								fields: { summary: string };
							},
						) => { ok: boolean; text?: string; version?: number };
					};
				}
			).delivery.deliverDeliverable(sender, {
				kind: "deliver",
				generation: sender.generation ?? 1,
				taskId,
				expectedVersion: nextVer,
				fields: { summary },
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

		return {
			dir,
			paths,
			rt,
			bossMessages,
			deliverAs,
			waitForMemberRunning: (member: string) => waitFor(() => gates.has(member), 10_000, `member ${member} running`),
		};
	}

	describe("workflow step deliverable write failure", () => {
		it("does not advance the node, routes a failure receipt to boss, and allows a clean v1 retry", async () => {
			const h = makeHarness("ordon-wf-deliver-write-fail-");
			const created = await h.rt.createWf("boss", { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] });
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			await h.waitForMemberRunning("w1");
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId];
			const stepTask = wf()!.nodes.step!.taskId!;
			const wtPath = h.rt.worktreeOf(wfId)!.path;
			writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8");

			// Block the deliverables directory with a regular file so persisting the deliverable deterministically fails.
			const delDir = memberDeliverablesDir(h.paths, "w1", 1);
			rmSync(delDir, { recursive: true, force: true });
			mkdirSync(dirname(delDir), { recursive: true });
			writeFileSync(delDir, "blocked\n", "utf8");

			h.bossMessages.length = 0;
			const failed = h.deliverAs("w1", stepTask, "Attempt 1");
			expect(failed.ok, "a failed deliverable write must be refused to the member").toBe(false);
			expect(failed.text ?? "").toMatch(/could not be persisted/);
			expect(failed.text ?? "").toMatch(/not recorded and the node was not advanced/);

			// The workflow node must NOT advance while the deliverable was never persisted.
			expect(wf()!.status, "the workflow must stay running").toBe("running");
			expect(wf()!.nodes.step!.state, "the step node must not advance to done").toBe("running");
			expect(wf()!.nodes.step!.outputPath).toBeUndefined();

			// The task row must stay retriable: no reportedDone / pending_review lock-out.
			const row = readTaskLedger(h.paths).get(stepTask);
			expect(row, "the workflow step task row must stay open for retry").toBeTruthy();
			expect(row?.reportedDone, "a failed write must not mark the step reportedDone").not.toBe(true);
			expect(row?.state, "a failed write must not lock the step into pending_review").not.toBe("pending_review");

			// Boss receives a failure outcome receipt instead of silence.
			expect(
				h.bossMessages.some(
					(m) =>
						m.includes(stepTask) &&
						(m.includes("could not be persisted") || m.includes("delivery unregistered")),
				),
				`boss must receive the failure outcome: ${JSON.stringify(h.bossMessages)}`,
			).toBe(true);

			// Fix the cause and retry the same v1 deliver cleanly (no reworkResponse required).
			rmSync(delDir, { force: true });
			const retried = h.deliverAs("w1", stepTask, "Attempt 2");
			expect(retried.ok, `clean retry should succeed: ${retried.text}`).toBe(true);
			expect(retried.version, "retry after a failed write must still be v1").toBe(1);
			await waitFor(() => wf()?.status === "awaiting_settlement", 10_000, "workflow awaiting_settlement after retry");
			expect(wf()!.nodes.step!.state).toBe("done");
			expect(wf()!.nodes.step!.outputPath, "node outputPath must point at the committed deliverable").toBeTruthy();
			expect(existsSync(wf()!.nodes.step!.outputPath!)).toBe(true);
			await waitFor(
				() => !readTaskLedger(h.paths).has(stepTask),
				10_000,
				"step row archived after successful retry",
			);
			expect(readTaskLedger(h.paths).get(stepTask), "the step row must be archived after the successful retry").toBeUndefined();
		});
	});
});

describe("workflow-name-keyed-maps", () => {
	/**
	 * Member and pool names are validated by the same ASCII-name regex as other ids, so legal names may collide with
	 * inherited `Object.prototype` properties (`constructor`, `prototype`, `toString`, …). Workflow `notes` (keyed by
	 * member name) and `poolRoutes` (keyed by pool name / `"<pool>:<nodeId>"`) must keep those legal names: the maps are
	 * null-prototype records, so rejecting or filtering the key silently drops a real member's note or rework affinity.
	 */
	function lookup<T>(table: Record<string, T> | undefined, key: string): T | undefined {
		return table ? (table as Record<string, T | undefined>)[key] : undefined;
	}

	function workflowRecord(overrides: Record<string, unknown> = {}) {
		const now = 1_700_000_000_000;
		return {
			version: 3,
			id: "wf-name-keyed",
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
					activations: 1,
					updatedAt: now,
					target: "constructor",
				},
			},
			nodeOrder: ["step"],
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

	it("workflow ledger preserves notes and poolRoutes keyed by legal prototype-property member/pool names", () => {
		const { paths } = freshProject("wf-name-keyed-roundtrip");
		const wfId = "wf-name-keyed";
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows[wfId] = workflowRecord({
				notes: {
					constructor: ["Keep the constructor path stable"],
					prototype: ["Check prototype handling"],
				},
				poolRoutes: {
					constructor: "constructor",
					"constructor:step": "constructor",
					prototype: "prototype",
				},
			}) as never;
			markDirty();
		});
		const loaded = readWorkflowLedger(paths).workflows[wfId];
		expect(lookup(loaded?.notes, "constructor")).toEqual(["Keep the constructor path stable"]);
		expect(lookup(loaded?.notes, "prototype")).toEqual(["Check prototype handling"]);
		expect(lookup(loaded?.poolRoutes, "constructor")).toBe("constructor");
		expect(lookup(loaded?.poolRoutes, "constructor:step")).toBe("constructor");
		expect(lookup(loaded?.poolRoutes, "prototype")).toBe("prototype");
		expect(Object.getPrototypeOf(loaded?.notes), "notes stays a null-prototype name-keyed map").toBeNull();
		expect(Object.getPrototypeOf(loaded?.poolRoutes), "poolRoutes stays a null-prototype name-keyed map").toBeNull();
	});

	it("runtime workflow-scoped note for a legal member named 'constructor' survives persistence and shows in get_wf", async () => {
		const { dir, paths } = freshProject("wf-name-keyed-note");
		const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		trackRuntime(runtime);
		const hired = await runtime.hire([{ name: "constructor", codename: "Ct", role: "worker" }]);
		expect(hired.ok && hired.status === "admitted", `hiring constructor must succeed: ${hired.message}`).toBe(true);
		const wfId = "wf-name-keyed";
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows[wfId] = workflowRecord({ id: wfId }) as never;
			markDirty();
		});
		const dest = runtime.prependNotes("constructor", "Keep the constructor path stable", "boss", wfId);
		expect(dest).toBe(`wf:${wfId}`);
		const loaded = readWorkflowLedger(paths).workflows[wfId];
		expect(lookup(loaded?.notes, "constructor")?.join("\n")).toContain("Keep the constructor path stable");
		const text = runtime.getWfText("boss", { wfId });
		expect(text).toContain("[WORKFLOW NOTES]");
		expect(text).toContain("Keep the constructor path stable");
	});
});

describe("workflow-owner-notify-stopping", () => {
	function makeRuntime(tag: string) {
		const dir = freshTemplateRepo(tag, { branch: "master", files: { "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });

		const paths = ordonPaths(dir);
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

		const rt = new OrdonRuntime({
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
		paths: ReturnType<typeof ordonPaths>,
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
});

describe("workflow-rework-dept-pool", () => {
	function initGitRepo(prefix: string): string {
		return freshTemplateRepo(prefix.replace(/^ordon-/, "").replace(/-+$/, "") || "git", { branch: "master", files: { "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
	}

	async function waitFor(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error(`Timed out waiting for: ${label}`);
	}

	function makeHarness(prefix: string) {
		const dir = initGitRepo(prefix);
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Lin", role: "manager", department: "eng" },
			{ name: "w1", codename: "Ada", role: "worker", department: "eng" },
		]);
		team.pools = [{ name: "engpool", role: "worker", department: "eng", members: ["w1"], createdAt: new Date().toISOString() }];
		alignPools(team);
		saveTeam(paths, team);

		const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string; error?: string }) => void>();
		const rt = new OrdonRuntime({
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
		rt.pool.runTask = async (member: string, _prompt: string, _timeoutMs?: number, signal?: AbortSignal) =>
			await new Promise<{ status: "done" | "failed"; text: string; error?: string }>((resolve) => {
				gates.set(member, resolve);
				signal?.addEventListener("abort", () => {
					if (gates.get(member) === resolve) gates.delete(member);
					resolve({ status: "failed", text: "", error: "aborted" });
				}, { once: true });
			});

		const waitRunning = (member: string) => waitFor(() => gates.has(member), 10_000, `member ${member} running`);
		const failTurn = (member: string, error: string) => {
			const done = gates.get(member);
			if (!done) throw new Error(`member ${member} is not running`);
			gates.delete(member);
			done({ status: "failed", text: "", error });
		};
		const deliverAs = (member: string, taskId: string, summary: string) => {
			const sender = rt.reload().members[member]!;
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
								fields: { summary: string };
							},
						) => { ok: boolean; text?: string; version?: number };
					};
				}
			).delivery.deliverDeliverable(sender, {
				kind: "deliver",
				generation: sender.generation ?? 1,
				taskId,
				expectedVersion: nextVer,
				fields: { summary },
			});
			if (out.ok) {
				const done = gates.get(member);
				if (done) {
					gates.delete(member);
					done({ status: "done", text: summary });
				}
			}
			return out;
		};

		return { dir, paths, rt, waitRunning, failTurn, deliverAs };
	}

	describe("boss rework of a department-pool workflow", () => {
		it("resolves a department pool target against the existing workflow's ownerDepartment", async () => {
			const h = makeHarness("ordon-wf-rework-pool-");
			const created = await h.rt.createWf("m1", { target: "engpool", goal: "Pool step", writeScope: ["a.ts"] });
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId];
			await h.waitRunning("w1");

			// Crash the pool step so the workflow returns blocked and can be reworked.
			h.failTurn("w1", "simulated crash");
			await waitFor(() => wf()?.status === "blocked", 10_000, "pool workflow blocked");

			// Without overrideManager, Boss must NOT silently bypass the sitting department manager to dispatch to engpool.
			const blockedSkip = await h.rt.createWf("boss", {
				wfId,
				nodes: { a: { target: "engpool", goal: "Skip-level rework without override", writeScope: ["a.ts"] } },
			});
			expect(blockedSkip.ok, "boss rework targeting a seated department's pool without overrideManager must fail closed").toBe(false);
			expect(blockedSkip.message).toMatch(/Refused to skip levels/i);
			expect(blockedSkip.message).toContain("engpool");
			expect(blockedSkip.message).toContain("Lin(m1)");
			expect(blockedSkip.message).not.toContain("overrideManager: true");
			expect(wf()?.status).toBe("blocked");

			// Boss rework must resolve `engpool` in the workflow's department scope (eng), not the boss root scope ("").
			const rework = await h.rt.createWf("boss", {
				wfId,
				overrideManager: true,
				nodes: { a: { target: "engpool", goal: "Rework pool step", writeScope: ["a.ts"] } },
			});
			expect(rework.ok, rework.message).toBe(true);
			expect(rework.round).toBe(2);
			expect(wf()?.status).toBe("running");
			expect(wf()?.nodes.a?.target, "the pool target must be canonicalized to the pool name").toBe("engpool");
			await h.waitRunning("w1");
			const stepTask = wf()!.nodes.a!.taskId!;
			const wtPath = h.rt.worktreeOf(wfId)!.path;
			writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8");
			const delivered = h.deliverAs("w1", stepTask, "Rework complete");
			expect(delivered.ok, delivered.text).toBe(true);
			await waitFor(() => wf()?.status === "awaiting_settlement", 10_000, "rework round awaiting_settlement");
			expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
		});

		it("refuses Boss update_wf on a queued department-pool node without overrideManager", async () => {
			const h = makeHarness("ordon-wf-update-dept-pool-");
			// Keep w1 busy so the engpool step can only wait in the pool queue (row target `pool:engpool`).
			const busy = await h.rt.createTask("w1", "Busy holding task", "m1", undefined, { readOnly: true });
			await h.waitRunning("w1");
			const created = await h.rt.createWf("m1", { target: "engpool", goal: "Queued pool step", writeScope: ["a.ts"] });
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;
			const stepTaskId = wf().nodes.step!.taskId!;
			const queued = readTaskLedger(h.paths).get(stepTaskId)!;
			expect(queued.waitingPool).toBe(true);
			expect(queued.target).toBe("pool:engpool");

			// The queued row carries the pool pseudo-target, so the member skip-level gate cannot see the department:
			// Boss must still be refused unless overrideManager: true is passed, and nothing may change.
			const blocked = await h.rt.updateWf("boss", { wfId, goal: "Skip-level amend" });
			expect(blocked.ok, "boss update_wf on a seated department's queued pool node must fail closed").toBe(false);
			expect(blocked.message).toMatch(/Refused to skip levels/i);
			expect(blocked.message).toContain("engpool");
			expect(blocked.message).toContain("overrideManager: true");
			expect(wf().nodes.step!.goal).toBe("Queued pool step");
			expect(readTaskLedger(h.paths).get(stepTaskId)?.goal).toBe("Queued pool step");

			// Explicit overrideManager: true amends the queued step contract and mirrors the node.
			const allowed = await h.rt.updateWf("boss", { wfId, goal: "Amended pool step", overrideManager: true });
			expect(allowed.ok, allowed.message).toBe(true);
			expect(wf().nodes.step!.goal).toBe("Amended pool step");
			expect(readTaskLedger(h.paths).get(stepTaskId)?.goal).toBe("Amended pool step");
			expect(readTaskLedger(h.paths).get(stepTaskId)?.waitingPool).toBe(true);

			expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
			expect((await h.rt.finishTask("boss", busy.taskId, { outcome: "cancelled" })).ok).toBe(true);
		});
	});
});
