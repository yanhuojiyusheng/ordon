import { describe, expect, it } from "vitest";
import { ordonPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { DeliverableVerdict } from "../../src/workflow/deliverable.ts";
import { normalizeCreateWfRequest } from "../../src/tools/wf-schema.ts";
import { compileWorkflowComponents, compileWorkflowGraph } from "../../src/workflow/graph-compiler.ts";
import type { GraphNodeInput, GraphWorkflowRecord } from "../../src/workflow/graph-model.ts";
import { readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { flushPendingLoopReentries, newEffects, reenterLoop, routeCompletion } from "../../src/workflow/graph/transitions.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { freshTemplateRepo, trackRuntime } from "../helpers/fixture.ts";

describe("loop-reentry-branch-reset", () => {
	/**
	 * Loop re-entry branch reset regression (L1).
	 *
	 * When a back-edge re-enters a loop, every node that the next round can reach again — including
	 * parallel side branches and other downstream nodes outside `loopBody` that already completed in a
	 * previous round — must be reset so the new token can activate it instead of being silently dropped.
	 */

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

	interface Harness {
		paths: ReturnType<typeof ordonPaths>;
		rt: OrdonRuntime;
		runPrompts: Array<{ member: string; prompt: string }>;
		deliverAs: (
			memberName: string,
			taskId: string,
			summary: string,
			opts?: { verdict?: DeliverableVerdict },
		) => { ok: boolean };
		waitForMemberRunning: (memberName: string) => Promise<void>;
	}

	function makeHarness(
		prefix: string,
		members: Array<{ name: string; codename: string; role: "worker" | "reviewer" }>,
	): Harness {
		const dir = initGitRepo(prefix);
		const paths = ordonPaths(dir);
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
		rt.pool.runTask = async (member: string, prompt: string) => {
			runPrompts.push({ member, prompt });
			return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
				const gate = (outcome: { status: "done" | "failed"; text: string }) => {
					if (gates.get(member) === gate) gates.delete(member);
					resolve(outcome);
				};
				gates.set(member, gate);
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
						) => { ok: boolean };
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

		return { paths, rt, runPrompts, deliverAs, waitForMemberRunning };
	}

	describe("loop re-entry resets completed downstream branch nodes", () => {
		it("re-activates a parallel side branch that already passed in the previous round", async () => {
			const h = makeHarness("ordon-loop-branch-reset-", [
				{ name: "w1", codename: "Ada", role: "worker" },
				{ name: "w2", codename: "Bob", role: "worker" },
				{ name: "r1", codename: "Cid", role: "reviewer" },
				{ name: "r2", codename: "Dan", role: "reviewer" },
			]);
			const created = await h.rt.createWf("boss", {
				nodes: {
					a: { target: "w1", goal: "Write a.ts", writeScope: ["a.ts"] },
					b: { target: "w2", goal: "Write b.ts", writeScope: ["b.ts"] },
					c: { target: "r1", goal: "Review loop gate" },
					d: { target: "r2", goal: "Review parallel branch" },
				},
				edges: ["a -> b", "b -> c", "b -> d", "c -> a (fail, max=2)"],
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;
			const deliver = async (member: string, node: string, summary: string, verdict?: DeliverableVerdict) => {
				await h.waitForMemberRunning(member);
				const taskId = wf().nodes[node]!.taskId!;
				expect(h.deliverAs(member, taskId, summary, verdict ? { verdict } : undefined).ok).toBe(true);
			};

			// Round 1: a -> b fans out to c and d in parallel; d passes while c routes fail back to a.
			await deliver("w1", "a", "a 1");
			await deliver("w2", "b", "b 1");
			await deliver("r2", "d", "d 1", "pass");
			expect(wf().nodes.d!.state).toBe("passed");
			expect(wf().nodes.d!.activations).toBe(1);
			await deliver("r1", "c", "c 1", "fail");
			await h.waitForMemberRunning("w1");
			expect(wf().nodes.d!.state).toBe("waiting");
			expect(wf().nodes.a!.activations).toBe(2);

			// Round 2: b -> d fires again and must re-dispatch d (previously dropped as terminal).
			await deliver("w1", "a", "a 2");
			await deliver("w2", "b", "b 2");
			await h.waitForMemberRunning("r2");
			expect(wf().nodes.d!.state).toBe("running");
			expect(wf().nodes.d!.activations).toBe(2);
			expect(h.runPrompts.filter((p) => p.member === "r2")).toHaveLength(2);

			// Round 2 settles cleanly when both branches pass.
			await deliver("r2", "d", "d 2", "pass");
			await deliver("r1", "c", "c 2", "pass");
			await waitFor(() => wf().status === "awaiting_settlement", 10_000, "awaiting settlement");
			expect(wf().nodes.d!.activations).toBe(2);
		});

		it("resets a whole downstream chain reachable from the loop body so its edge tokens fire cleanly", async () => {
			const h = makeHarness("ordon-loop-chain-reset-", [
				{ name: "w1", codename: "Ada", role: "worker" },
				{ name: "r1", codename: "Cid", role: "reviewer" },
				{ name: "r2", codename: "Dan", role: "reviewer" },
				{ name: "r3", codename: "Eve", role: "reviewer" },
			]);
			const created = await h.rt.createWf("boss", {
				nodes: {
					a: { target: "w1", goal: "Write a.ts", writeScope: ["a.ts"] },
					c: { target: "r1", goal: "Review loop gate" },
					d: { target: "r2", goal: "Review side branch" },
					e: { target: "r3", goal: "Review after side branch" },
				},
				edges: ["a -> c", "a -> d", "d -> e (pass)", "c -> a (fail, max=2)"],
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;
			const deliver = async (member: string, node: string, summary: string, verdict?: DeliverableVerdict) => {
				await h.waitForMemberRunning(member);
				const taskId = wf().nodes[node]!.taskId!;
				expect(h.deliverAs(member, taskId, summary, verdict ? { verdict } : undefined).ok).toBe(true);
			};

			// Round 1: side branch runs a whole chain d -> e before c fails back to a.
			await deliver("w1", "a", "a 1");
			await deliver("r2", "d", "d 1", "pass");
			await deliver("r3", "e", "e 1", "pass");
			expect(wf().nodes.e!.activations).toBe(1);
			await deliver("r1", "c", "c 1", "fail");
			await h.waitForMemberRunning("w1");

			// Round 2: d then e must both re-run in order (e must not pre-activate from a stale fired edge).
			await deliver("w1", "a", "a 2");
			await h.waitForMemberRunning("r2");
			expect(wf().nodes.e!.state).toBe("waiting");
			expect(wf().nodes.e!.activations).toBe(1);
			await deliver("r2", "d", "d 2", "pass");
			await h.waitForMemberRunning("r3");
			expect(wf().nodes.e!.activations).toBe(2);
			await deliver("r3", "e", "e 2", "pass");
			await deliver("r1", "c", "c 2", "pass");
			await waitFor(() => wf().status === "awaiting_settlement", 10_000, "awaiting settlement");
		});

		it("shares one loopGroup budget across set-arrow back-edges (charging 1 run on merged parallel failures) and resumes cleanly via extendCycles", async () => {
			const h = makeHarness("ordon-shared-loop-group-", [
				{ name: "w1", codename: "Ada", role: "worker" },
				{ name: "r1", codename: "Mira", role: "reviewer" },
				{ name: "r2", codename: "Felix", role: "reviewer" },
			]);
			const created = await h.rt.createWf("boss", {
				nodes: {
					repair: { target: "w1", goal: "Repair a.ts", writeScope: ["a.ts"] },
					reviewA: { target: "r1", goal: "Review A" },
					reviewB: { target: "r2", goal: "Review B" },
				},
				edges: [
					"repair -> {reviewA, reviewB}",
					"{reviewA, reviewB} -> repair (fail, max=2)",
				],
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;

			// Attempt 1: BOTH reviewA and reviewB fail in parallel -> drains & merges into ONE re-entry (shared group = 1/2, NOT 2/2!).
			await h.waitForMemberRunning("w1");
			expect(h.deliverAs("w1", wf().nodes.repair!.taskId!, "repair 1").ok).toBe(true);
			await h.waitForMemberRunning("r1");
			await h.waitForMemberRunning("r2");
			expect(h.deliverAs("r1", wf().nodes.reviewA!.taskId!, "revA fail 1", { verdict: "fail" }).ok).toBe(true);
			expect(h.deliverAs("r2", wf().nodes.reviewB!.taskId!, "revB fail 1", { verdict: "fail" }).ok).toBe(true);

			await h.waitForMemberRunning("w1");
			expect(wf().nodes.repair!.activations).toBe(2);
			expect(wf().loopGroupStates?.g1?.runs).toBe(1);

			// Attempt 2: reviewA passes, reviewB fails -> consumes 2nd shared unit (2/2) and launches repair #3.
			expect(h.deliverAs("w1", wf().nodes.repair!.taskId!, "repair 2").ok).toBe(true);
			await h.waitForMemberRunning("r1");
			await h.waitForMemberRunning("r2");
			expect(h.deliverAs("r1", wf().nodes.reviewA!.taskId!, "revA pass 2", { verdict: "pass" }).ok).toBe(true);
			expect(h.deliverAs("r2", wf().nodes.reviewB!.taskId!, "revB fail 2", { verdict: "fail" }).ok).toBe(true);

			await h.waitForMemberRunning("w1");
			expect(wf().nodes.repair!.activations).toBe(3);
			expect(wf().loopGroupStates?.g1?.runs).toBe(2);

			// Attempt 3: reviewA fails while reviewB passes -> shared budget (2/2) is exhausted even though reviewA individually only failed once before!
			expect(h.deliverAs("w1", wf().nodes.repair!.taskId!, "repair 3").ok).toBe(true);
			await h.waitForMemberRunning("r1");
			await h.waitForMemberRunning("r2");
			expect(h.deliverAs("r1", wf().nodes.reviewA!.taskId!, "revA fail 3", { verdict: "fail" }).ok).toBe(true);
			expect(h.deliverAs("r2", wf().nodes.reviewB!.taskId!, "revB pass 3", { verdict: "pass" }).ok).toBe(true);

			await waitFor(() => wf().status === "blocked", 10_000, "shared loop budget blocked");
			expect(wf().nodes.reviewA!.state).toBe("blocked");
			expect(wf().nodes.reviewA!.blockReason).toContain("(2/2)");

			// Extending cycles by +1 unlocks the shared group once (to 3, not +2) and resumes repair #4!
			const resumed = await h.rt.updateWf("boss", { wfId, extendCycles: 1 });
			expect(resumed.ok, resumed.message).toBe(true);
			await h.waitForMemberRunning("w1");
			expect(wf().loopGroupStates?.g1).toEqual({ runs: 3, extraMax: 1 });
			expect(wf().nodes.repair!.activations).toBe(4);
			expect(h.deliverAs("w1", wf().nodes.repair!.taskId!, "repair 4").ok).toBe(true);
			await h.waitForMemberRunning("r1");
			await h.waitForMemberRunning("r2");
			expect(h.deliverAs("r1", wf().nodes.reviewA!.taskId!, "revA pass 4", { verdict: "pass" }).ok).toBe(true);
			expect(h.deliverAs("r2", wf().nodes.reviewB!.taskId!, "revB pass 4", { verdict: "pass" }).ok).toBe(true);
			await waitFor(() => wf().status === "awaiting_settlement", 10_000, "awaiting settlement after extend");
		});

		it("preempts running parallel loop siblings immediately when failFast is set on a back-edge", async () => {
			const h = makeHarness("ordon-failfast-backedge-", [
				{ name: "w1", codename: "Ada", role: "worker" },
				{ name: "r1", codename: "Mira", role: "reviewer" },
				{ name: "r2", codename: "Felix", role: "reviewer" },
			]);
			let cancelledR2 = 0;
			const realFinish = h.rt.finishTask.bind(h.rt);
			h.rt.finishTask = async (actor, taskId, options) => {
				if (options?.outcome === "cancelled" && h.rt.assignedTasks.get(taskId)?.target === "r2") {
					cancelledR2 += 1;
				}
				return realFinish(actor, taskId, options);
			};

			const created = await h.rt.createWf("boss", {
				nodes: {
					repair: { target: "w1", goal: "Repair a.ts", writeScope: ["a.ts"] },
					reviewA: { target: "r1", goal: "Fast review A" },
					reviewB: { target: "r2", goal: "Slow review B" },
				},
				edges: [
					"repair -> {reviewA, reviewB}",
					"{reviewA, reviewB} -> repair (fail, max=1, failFast)",
				],
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;

			await h.waitForMemberRunning("w1");
			expect(h.deliverAs("w1", wf().nodes.repair!.taskId!, "repair 1").ok).toBe(true);
			await h.waitForMemberRunning("r1");
			await h.waitForMemberRunning("r2");

			// reviewA fails while reviewB is STILL running -> failFast cancels reviewB and immediately launches repair #2!
			expect(h.deliverAs("r1", wf().nodes.reviewA!.taskId!, "fast fail", { verdict: "fail" }).ok).toBe(true);
			await h.waitForMemberRunning("w1");
			expect(cancelledR2).toBe(1);
			expect(wf().nodes.repair!.activations).toBe(2);
			expect(wf().nodes.reviewB!.state).toBe("waiting");
			expect(wf().pendingLoopReentries).toBeUndefined();

			// On round 2 (budget 1/1 spent), reviewA fails again while reviewB is running -> failFast preempts reviewB and blocks immediately!
			expect(h.deliverAs("w1", wf().nodes.repair!.taskId!, "repair 2").ok).toBe(true);
			await h.waitForMemberRunning("r1");
			await h.waitForMemberRunning("r2");
			expect(h.deliverAs("r1", wf().nodes.reviewA!.taskId!, "exhausted fail", { verdict: "fail" }).ok).toBe(true);
			await waitFor(() => wf().status === "blocked", 10_000, "blocked immediately on failFast exhaustion");
			expect(cancelledR2).toBe(2);
			expect(wf().nodes.reviewB!.state).toBe("skipped");
		});

		it("picks the loop header as entry node when reviewers are declared before the writer (order-independent back-edge classification)", async () => {
			const h = makeHarness("ordon-loop-entry-reviewers-first-", [
				{ name: "w1", codename: "Ada", role: "worker" },
				{ name: "r1", codename: "Mira", role: "reviewer" },
				{ name: "r2", codename: "Felix", role: "reviewer" },
			]);
			let cancelledR2 = 0;
			const realFinish = h.rt.finishTask.bind(h.rt);
			h.rt.finishTask = async (actor, taskId, options) => {
				if (options?.outcome === "cancelled" && h.rt.assignedTasks.get(taskId)?.target === "r2") {
					cancelledR2 += 1;
				}
				return realFinish(actor, taskId, options);
			};

			const created = await h.rt.createWf("boss", {
				// Same graph as the failFast test above, only the node declaration order differs (reviewers first).
				nodes: {
					reviewA: { target: "r1", goal: "Fast review A" },
					reviewB: { target: "r2", goal: "Slow review B" },
					repair: { target: "w1", goal: "Repair a.ts", writeScope: ["a.ts"] },
				},
				edges: [
					"repair -> {reviewA, reviewB}",
					"{reviewA, reviewB} -> repair (fail, max=2, failFast)",
				],
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;

			// The writer must be the entry node (not the first-declared reviewer), and both fail edges must be back-edges.
			expect(wf().entryNodes).toEqual(["repair"]);
			expect(
				wf()
					.edges.filter((e) => e.when === "fail")
					.map((e) => e.back),
			).toEqual([true, true]);
			await h.waitForMemberRunning("w1");
			expect(wf().nodes.reviewA!.activations).toBe(0);
			expect(wf().nodes.reviewB!.activations).toBe(0);

			// Round 1: both reviewers run in parallel; reviewA fails while reviewB is still running.
			expect(h.deliverAs("w1", wf().nodes.repair!.taskId!, "repair 1").ok).toBe(true);
			await h.waitForMemberRunning("r1");
			await h.waitForMemberRunning("r2");
			expect(h.deliverAs("r1", wf().nodes.reviewA!.taskId!, "fast fail", { verdict: "fail" }).ok).toBe(true);
			await h.waitForMemberRunning("w1");
			expect(cancelledR2).toBe(1);
			expect(wf().nodes.repair!.activations).toBe(2);
			expect(wf().nodes.reviewB!.state).toBe("waiting");
			expect(wf().loopGroupStates?.g1?.runs).toBe(1);

			// Round 2: both reviewers pass on the repaired work -> workflow settles.
			expect(h.deliverAs("w1", wf().nodes.repair!.taskId!, "repair 2").ok).toBe(true);
			await h.waitForMemberRunning("r1");
			await h.waitForMemberRunning("r2");
			expect(h.deliverAs("r1", wf().nodes.reviewA!.taskId!, "pass A", { verdict: "pass" }).ok).toBe(true);
			expect(h.deliverAs("r2", wf().nodes.reviewB!.taskId!, "pass B", { verdict: "pass" }).ok).toBe(true);
			await waitFor(() => wf().status === "awaiting_settlement", 10_000, "awaiting settlement");
		});

		it("never starts at a downstream node declared first inside a cycle-only component", async () => {
			const h = makeHarness("ordon-loop-entry-downstream-first-", [
				{ name: "w1", codename: "Ada", role: "worker" },
				{ name: "r1", codename: "Mira", role: "reviewer" },
				{ name: "r2", codename: "Felix", role: "reviewer" },
				{ name: "r3", codename: "Eve", role: "reviewer" },
			]);
			const created = await h.rt.createWf("boss", {
				nodes: {
					acceptance: { target: "r3", goal: "Accept the repaired work" },
					reviewA: { target: "r1", goal: "Review A" },
					reviewB: { target: "r2", goal: "Review B" },
					repair: { target: "w1", goal: "Repair a.ts", writeScope: ["a.ts"] },
				},
				edges: [
					"repair -> {reviewA, reviewB}",
					"{reviewA, reviewB} -> acceptance",
					"{reviewA, reviewB} -> repair (fail, max=2)",
				],
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;

			// The source SCC is {repair, reviewA, reviewB}; `acceptance` is downstream and must never be the entry.
			expect(wf().entryNodes).toEqual(["repair"]);
			await h.waitForMemberRunning("w1");
			expect(wf().nodes.acceptance!.activations).toBe(0);
			expect(wf().nodes.acceptance!.state).toBe("waiting");

			// repair -> both reviewers pass -> the downstream acceptance node runs last and the workflow settles.
			expect(h.deliverAs("w1", wf().nodes.repair!.taskId!, "repair 1").ok).toBe(true);
			await h.waitForMemberRunning("r1");
			await h.waitForMemberRunning("r2");
			expect(h.deliverAs("r1", wf().nodes.reviewA!.taskId!, "pass A", { verdict: "pass" }).ok).toBe(true);
			expect(h.deliverAs("r2", wf().nodes.reviewB!.taskId!, "pass B", { verdict: "pass" }).ok).toBe(true);
			await h.waitForMemberRunning("r3");
			expect(wf().nodes.acceptance!.activations).toBe(1);
			expect(h.deliverAs("r3", wf().nodes.acceptance!.taskId!, "accepted", { verdict: "pass" }).ok).toBe(true);
			await waitFor(() => wf().status === "awaiting_settlement", 10_000, "awaiting settlement");
		});

		it("keeps source-SCC entry stable across definition round-trip and preserves declaration order for unmarked loops", async () => {
			const h = makeHarness("ordon-loop-entry-roundtrip-", [
				{ name: "w1", codename: "Ada", role: "worker" },
				{ name: "r1", codename: "Mira", role: "reviewer" },
				{ name: "r2", codename: "Felix", role: "reviewer" },
			]);
			const previewFromDefinition = async (wfId: string): Promise<string> => {
				const parsed = JSON.parse(h.rt.getWfText("boss", { wfId, format: "definition" })) as {
					definition: { nodes: Record<string, GraphNodeInput>; edges?: string[] };
				};
				const res = await h.rt.createWf("boss", {
					preview: true,
					nodes: parsed.definition.nodes,
					edges: parsed.definition.edges,
				});
				expect(res.ok, res.message).toBe(true);
				return res.message.replaceAll(" [default]", "");
			};

			// 1) Verdict-gate loop with an inferred `pass` edge: the entry stays inside the source SCC in declaration
			// order, and serializing the live definition back through create_wf yields the same entry/back-edge classification.
			const gateNodes = {
				gate: { target: "r1", goal: "Review a.ts" },
				accept: { target: "r2", goal: "Accept a.ts" },
				fix: { target: "w1", goal: "Fix a.ts", writeScope: ["a.ts"] },
			};
			const gateEdges = ["fix -> gate", "gate -> accept", "accept -> fix (fail, max=2)"];
			const gateRaw = await h.rt.createWf("boss", { preview: true, nodes: gateNodes, edges: gateEdges });
			expect(gateRaw.ok, gateRaw.message).toBe(true);
			const gateCreated = await h.rt.createWf("boss", { nodes: gateNodes, edges: gateEdges });
			expect(gateCreated.ok, gateCreated.message).toBe(true);
			const gateWf = readWorkflowLedger(h.paths).workflows[gateCreated.wfId!]!;
			expect(gateWf.entryNodes).toEqual(["gate"]);
			expect(gateWf.edges.find((e) => e.from === "fix" && e.to === "gate")?.back).toBe(true);
			expect(await previewFromDefinition(gateCreated.wfId!)).toBe(gateRaw.message.replaceAll(" [default]", ""));

			// 2) A plain unmarked bounded loop declared gate-first keeps declaration order as its entry, and the
			// definition round-trip preserves the same entry/back-edge classification.
			const plainNodes = {
				gate: { target: "r1", goal: "Review a.ts" },
				work: { target: "w1", goal: "Write a.ts", writeScope: ["a.ts"] },
			};
			const plainEdges = ["work -> gate", "gate -> work (fail, max=2)"];
			const plainRaw = await h.rt.createWf("boss", { preview: true, nodes: plainNodes, edges: plainEdges });
			expect(plainRaw.ok, plainRaw.message).toBe(true);
			const plainCreated = await h.rt.createWf("boss", { nodes: plainNodes, edges: plainEdges });
			expect(plainCreated.ok, plainCreated.message).toBe(true);
			const plainWf = readWorkflowLedger(h.paths).workflows[plainCreated.wfId!]!;
			expect(plainWf.entryNodes).toEqual(["gate"]);
			expect(plainWf.edges.find((e) => e.from === "work" && e.to === "gate")?.back).toBe(true);
			expect(plainWf.edges.find((e) => e.from === "gate" && e.to === "work")?.back).toBe(false);
			expect(await previewFromDefinition(plainCreated.wfId!)).toBe(plainRaw.message.replaceAll(" [default]", ""));
		});

		it("charges a shared loopGroup once per forward fan-out failure instead of once per sibling edge", async () => {
			const h = makeHarness("ordon-loopgroup-fanout-", [
				{ name: "w1", codename: "Ada", role: "worker" },
				{ name: "r1", codename: "Mira", role: "reviewer" },
			]);
			const created = await h.rt.createWf("boss", {
				nodes: {
					gate: { run: ["node -e 'process.exit(1)'"] },
					fix: { target: "w1", goal: "Fix a.ts", writeScope: ["a.ts"] },
					note: { target: "r1", goal: "Triage", readOnly: true },
				},
				edges: ["{gate} -> {fix, note} (fail, max=2)", "fix -> gate (always)", "note -> gate (always)"],
				output: ["gate"],
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;

			// Round 1: gate fails once and fans out to both siblings -> the shared group spends exactly 1 unit.
			await h.waitForMemberRunning("w1");
			await h.waitForMemberRunning("r1");
			expect(wf().loopGroupStates?.g1?.runs).toBe(1);
			expect(h.deliverAs("w1", wf().nodes.fix!.taskId!, "fix 1").ok).toBe(true);
			expect(h.deliverAs("r1", wf().nodes.note!.taskId!, "note 1").ok).toBe(true);

			// Round 2: gate fails a second time -> shared group reaches 2/2 and rework still runs once more.
			await h.waitForMemberRunning("w1");
			await h.waitForMemberRunning("r1");
			expect(wf().loopGroupStates?.g1?.runs).toBe(2);
			expect(h.deliverAs("w1", wf().nodes.fix!.taskId!, "fix 2").ok).toBe(true);
			expect(h.deliverAs("r1", wf().nodes.note!.taskId!, "note 2").ok).toBe(true);

			// Round 3: gate fails again -> shared budget 2/2 is exhausted and blocks instead of charging a 3rd round.
			await waitFor(() => wf().status === "blocked", 10_000, "shared fan-out loop budget blocked");
			expect(wf().nodes.gate!.state).toBe("blocked");
			expect(wf().nodes.gate!.blockReason).toContain("(2/2)");
			expect(wf().loopGroupStates?.g1?.runs).toBe(2);
		});

		it("caps MAX_TOTAL_LOOP_RUNS across parallel back-edges without overshooting on a combined charge", async () => {
			const reviewerIds = ["s1", "s2", "s3", "s4", "s5", "s6", "s7"];
			const h = makeHarness(
				"ordon-round-ceiling-",
				reviewerIds.map((id, i) => ({ name: id, codename: `Rev${i + 1}`, role: "reviewer" as const })),
			);
			const nodes: Record<string, GraphNodeInput> = {
				r: { run: ["node -e 'process.exit(0)'"] },
			};
			for (const id of reviewerIds) nodes[id] = { target: id, goal: `Review ${id}`, readOnly: true };
			const created = await h.rt.createWf("boss", {
				nodes,
				edges: [
					`r -> {${reviewerIds.join(", ")}} (pass)`,
					...reviewerIds.map((id) => `${id} -> r (fail, max=5)`),
				],
				output: reviewerIds,
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;
			const spentRuns = () => {
				const w = wf();
				return reviewerIds.reduce((sum, id) => {
					const edge = w.edges.find((e) => e.from === id && e.to === "r")!;
					return sum + (w.edgeStates[edge.id]?.runs ?? 0);
				}, 0);
			};
			const failAll = async (round: number) => {
				for (const id of reviewerIds) await h.waitForMemberRunning(id);
				for (const id of reviewerIds) {
					expect(h.deliverAs(id, wf().nodes[id]!.taskId!, `${id} fail ${round}`, { verdict: "fail" }).ok).toBe(true);
				}
			};

			await failAll(1);
			await waitFor(() => spentRuns() === 7, 10_000, "round 1 spent 7 loop runs");
			await failAll(2);
			await waitFor(() => spentRuns() === 14, 10_000, "round 2 spent 14 loop runs");
			await failAll(3);

			// Round 3 would need 14 + 7 = 21 > 20: block before charging so the hard ceiling is never exceeded.
			await waitFor(() => wf().status === "blocked", 10_000, "round loop ceiling blocked");
			expect(spentRuns()).toBe(14);
			for (const id of reviewerIds) {
				expect(wf().nodes[id]!.state).toBe("blocked");
				expect(wf().nodes[id]!.blockReason).toContain("20");
			}
		});

		it("recomputes a stale exhausted pending entry after a running extendCycles (non-grouped)", async () => {
			const h = makeHarness("ordon-pending-extend-", [
				{ name: "r1", codename: "Mira", role: "reviewer" },
				{ name: "r2", codename: "Felix", role: "reviewer" },
			]);
			const created = await h.rt.createWf("boss", {
				nodes: {
					r: { run: ["node -e 'process.exit(0)'"] },
					revA: { target: "r1", goal: "Review A", readOnly: true },
					revB: { target: "r2", goal: "Review B", readOnly: true },
				},
				edges: [
					"r -> {revA, revB} (pass)",
					"revA -> r (fail, max=1)",
					"revB -> r (fail, max=1)",
				],
				output: ["revA", "revB"],
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;
			const backEdge = (from: string) => wf().edges.find((e) => e.from === from && e.to === "r")!;

			// Round 1: both fail -> both edges charge to 1/1 and the merged loop re-enters r.
			await h.waitForMemberRunning("r1");
			await h.waitForMemberRunning("r2");
			expect(h.deliverAs("r1", wf().nodes.revA!.taskId!, "revA fail 1", { verdict: "fail" }).ok).toBe(true);
			expect(h.deliverAs("r2", wf().nodes.revB!.taskId!, "revB fail 1", { verdict: "fail" }).ok).toBe(true);
			await h.waitForMemberRunning("r1");
			await h.waitForMemberRunning("r2");
			expect(wf().edgeStates[backEdge("revA").id]!.runs).toBe(1);
			expect(wf().edgeStates[backEdge("revB").id]!.runs).toBe(1);

			// Round 2: revA fails first (1/1) while revB is still running -> pending entry recorded as exhausted.
			expect(h.deliverAs("r1", wf().nodes.revA!.taskId!, "revA fail 2", { verdict: "fail" }).ok).toBe(true);
			await waitFor(
				() => Boolean(wf().pendingLoopReentries?.r?.entries.some((e) => e.exhausted === true)),
				10_000,
				"revA pending entry marked exhausted",
			);
			// Extend both exhausted edges by +1 while revB is still running.
			const ext = await h.rt.updateWf("boss", { wfId, extendCycles: 1 });
			expect(ext.ok, ext.message).toBe(true);

			// revB fails: the stale exhausted flag on revA must be recomputed against 1/2 so the merged loop re-enters r.
			expect(h.deliverAs("r2", wf().nodes.revB!.taskId!, "revB fail 2", { verdict: "fail" }).ok).toBe(true);
			await waitFor(
				() => wf().status === "blocked" || wf().edgeStates[backEdge("revA").id]!.runs === 2,
				10_000,
				"pending flush after running extendCycles",
			);
			expect(wf().status).toBe("running");
			expect(wf().nodes.revA!.blockReason).toBeUndefined();
			expect(wf().edgeStates[backEdge("revA").id]!.runs).toBe(2);
			expect(wf().edgeStates[backEdge("revB").id]!.runs).toBe(2);
			await h.waitForMemberRunning("r1");
			await h.waitForMemberRunning("r2");
		});

		it("recomputes a stale exhausted pending entry after a running extendCycles on a shared loopGroup budget", async () => {
			const h = makeHarness("ordon-pending-extend-group-", [
				{ name: "r1", codename: "Mira", role: "reviewer" },
				{ name: "r2", codename: "Felix", role: "reviewer" },
			]);
			const created = await h.rt.createWf("boss", {
				nodes: {
					r: { run: ["node -e 'process.exit(0)'"] },
					revA: { target: "r1", goal: "Review A", readOnly: true },
					revB: { target: "r2", goal: "Review B", readOnly: true },
				},
				edges: ["r -> {revA, revB} (pass)", "{revA, revB} -> r (fail, max=1)"],
				output: ["revA", "revB"],
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;

			// Round 1: both fail -> the shared group charges once (1/1) and the merged loop re-enters r.
			await h.waitForMemberRunning("r1");
			await h.waitForMemberRunning("r2");
			expect(h.deliverAs("r1", wf().nodes.revA!.taskId!, "revA fail 1", { verdict: "fail" }).ok).toBe(true);
			expect(h.deliverAs("r2", wf().nodes.revB!.taskId!, "revB fail 1", { verdict: "fail" }).ok).toBe(true);
			await h.waitForMemberRunning("r1");
			await h.waitForMemberRunning("r2");
			expect(wf().loopGroupStates?.g1?.runs).toBe(1);

			// Round 2: revA fails first (shared group 1/1) while revB runs -> pending entry marked exhausted.
			expect(h.deliverAs("r1", wf().nodes.revA!.taskId!, "revA fail 2", { verdict: "fail" }).ok).toBe(true);
			await waitFor(
				() => Boolean(wf().pendingLoopReentries?.r?.entries.some((e) => e.exhausted === true)),
				10_000,
				"revA pending entry marked exhausted",
			);
			// Extending the shared group by +1 lifts the group to 2/2 for both edges.
			const ext = await h.rt.updateWf("boss", { wfId, extendCycles: 1 });
			expect(ext.ok, ext.message).toBe(true);
			expect(wf().loopGroupStates?.g1?.extraMax).toBe(1);

			expect(h.deliverAs("r2", wf().nodes.revB!.taskId!, "revB fail 2", { verdict: "fail" }).ok).toBe(true);
			await waitFor(
				() => wf().status === "blocked" || wf().loopGroupStates?.g1?.runs === 2,
				10_000,
				"shared-group pending flush after running extendCycles",
			);
			expect(wf().status).toBe("running");
			expect(wf().loopGroupStates?.g1?.runs).toBe(2);
			expect(wf().nodes.revA!.blockReason).toBeUndefined();
			await h.waitForMemberRunning("r1");
			await h.waitForMemberRunning("r2");
		});

		it("keeps unextended exhausted pending edges blocked on a partial running extendCycles", async () => {
			const h = makeHarness("ordon-pending-extend-partial-", [
				{ name: "r1", codename: "Mira", role: "reviewer" },
				{ name: "r2", codename: "Felix", role: "reviewer" },
			]);
			const created = await h.rt.createWf("boss", {
				nodes: {
					r: { run: ["node -e 'process.exit(0)'"] },
					revA: { target: "r1", goal: "Review A", readOnly: true },
					revB: { target: "r2", goal: "Review B", readOnly: true },
				},
				edges: [
					"r -> {revA, revB} (pass)",
					"revA -> r (fail, max=1)",
					"revB -> r (fail, max=1)",
				],
				output: ["revA", "revB"],
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;
			const backEdge = (from: string) => wf().edges.find((e) => e.from === from && e.to === "r")!;

			await h.waitForMemberRunning("r1");
			await h.waitForMemberRunning("r2");
			expect(h.deliverAs("r1", wf().nodes.revA!.taskId!, "revA fail 1", { verdict: "fail" }).ok).toBe(true);
			expect(h.deliverAs("r2", wf().nodes.revB!.taskId!, "revB fail 1", { verdict: "fail" }).ok).toBe(true);
			await h.waitForMemberRunning("r1");
			await h.waitForMemberRunning("r2");

			expect(h.deliverAs("r1", wf().nodes.revA!.taskId!, "revA fail 2", { verdict: "fail" }).ok).toBe(true);
			await waitFor(
				() => Boolean(wf().pendingLoopReentries?.r?.entries.some((e) => e.exhausted === true)),
				10_000,
				"revA pending entry marked exhausted",
			);
			// Extend ONLY revA; revB stays at 1/1.
			const ext = await h.rt.updateWf("boss", { wfId, extendCycles: { "revA -> r": 1 } });
			expect(ext.ok, ext.message).toBe(true);

			expect(h.deliverAs("r2", wf().nodes.revB!.taskId!, "revB fail 2", { verdict: "fail" }).ok).toBe(true);
			await waitFor(() => wf().status === "blocked", 10_000, "partial extension blocks only the unextended edge");
			expect(wf().nodes.revB!.state).toBe("blocked");
			expect(wf().nodes.revB!.blockReason).toContain("(1/1)");
			// revA was extended to 1/2, so its stale exhausted flag must not block it.
			expect(wf().nodes.revA!.state).not.toBe("blocked");
			expect(wf().nodes.revA!.blockReason).toBeUndefined();
			expect(wf().edgeStates[backEdge("revA").id]!.runs).toBe(1);
		});

		it("keeps the truly exhausted pending edge, merged feedback and budget on a failFast partial exhaustion", async () => {
			const h = makeHarness("ordon-failfast-partial-", [
				{ name: "w1", codename: "Ada", role: "worker" },
				{ name: "r1", codename: "Mira", role: "reviewer" },
				{ name: "r2", codename: "Felix", role: "reviewer" },
			]);
			const created = await h.rt.createWf("boss", {
				nodes: {
					repair: { target: "w1", goal: "Repair a.ts", writeScope: ["a.ts"] },
					reviewA: { target: "r1", goal: "Review A" },
					reviewB: { target: "r2", goal: "Review B" },
				},
				edges: [
					"repair -> {reviewA, reviewB}",
					"reviewA -> repair (fail, max=1)",
					"reviewB -> repair (fail, max=2, failFast)",
				],
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;
			const backEdge = (from: string) => wf().edges.find((e) => e.from === from && e.to === "repair")!;

			// Round 1: reviewA fails while reviewB runs, then reviewB fails (failFast) -> merged re-entry charges 1/1 and 1/2.
			await h.waitForMemberRunning("w1");
			expect(h.deliverAs("w1", wf().nodes.repair!.taskId!, "repair 1").ok).toBe(true);
			await h.waitForMemberRunning("r1");
			await h.waitForMemberRunning("r2");
			expect(h.deliverAs("r1", wf().nodes.reviewA!.taskId!, "revA fail 1", { verdict: "fail" }).ok).toBe(true);
			await waitFor(
				() => Boolean(wf().pendingLoopReentries?.repair?.entries.length),
				10_000,
				"revA failure queued while revB runs",
			);
			expect(h.deliverAs("r2", wf().nodes.reviewB!.taskId!, "revB fail 1", { verdict: "fail" }).ok).toBe(true);
			await h.waitForMemberRunning("w1");
			expect(wf().edgeStates[backEdge("reviewA").id]!.runs).toBe(1);
			expect(wf().edgeStates[backEdge("reviewB").id]!.runs).toBe(1);

			// Round 2: reviewA fails again (1/1 exhausted pending) while reviewB runs; reviewB then fails with budget 1/2.
			expect(h.deliverAs("w1", wf().nodes.repair!.taskId!, "repair 2").ok).toBe(true);
			await h.waitForMemberRunning("r1");
			await h.waitForMemberRunning("r2");
			expect(h.deliverAs("r1", wf().nodes.reviewA!.taskId!, "revA fail 2", { verdict: "fail" }).ok).toBe(true);
			await waitFor(
				() => wf().pendingLoopReentries?.repair?.entries.some((e) => e.exhausted === true) === true,
				10_000,
				"revA exhausted pending entry",
			);
			expect(h.deliverAs("r2", wf().nodes.reviewB!.taskId!, "revB fail 2", { verdict: "fail" }).ok).toBe(true);
			await waitFor(() => wf().status === "blocked", 10_000, "failFast blocks on revA exhaustion");
			expect(wf().pendingLoopReentries).toBeUndefined();
			expect(wf().nodes.reviewA!.state).toBe("blocked");
			expect(wf().nodes.reviewA!.blockReason).toContain("loop limit reached on reviewA -> repair (1/1)");
			expect(wf().nodes.reviewA!.blockReason).toContain("revA fail 2");
			expect(wf().nodes.reviewA!.blockReason).toContain("revB fail 2");
			// reviewB's edge (1/2) is not exhausted: it must stay failed without claiming its own edge as exhausted.
			expect(wf().nodes.reviewB!.state).toBe("failed");
			expect(wf().nodes.reviewB!.blockReason).toBeUndefined();

			// Extending by 1 must only charge the truly exhausted edge and still deliver merged feedback to repair #3.
			const ext = await h.rt.updateWf("boss", { wfId, extendCycles: 1 });
			expect(ext.ok, ext.message).toBe(true);
			expect(wf().edgeStates[backEdge("reviewA").id]!.extraMax).toBe(1);
			expect(wf().edgeStates[backEdge("reviewB").id]!.extraMax).toBeUndefined();
			await h.waitForMemberRunning("w1");
			expect(wf().nodes.repair!.activations).toBe(3);
			expect(wf().edgeStates[backEdge("reviewA").id]!.runs).toBe(2);
			expect(wf().edgeStates[backEdge("reviewB").id]!.runs).toBe(1);
		});
	});
});

describe("loop-reentry-cancel-failure", () => {
	/**
	 * Regression for Rhea R6: a loop re-entry that cannot cancel its still-running old step task must
	 * fail closed instead of dispatching the new activation on top of the orphaned live task. The old
	 * task id must stay tracked (node.historyTaskIds) so a later finish_wf(cancelled) can still cancel
	 * it — or refuse and keep the workflow/worktree while the old task is live.
	 */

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

	it("fails closed when loop re-entry cannot cancel the in-flight old task and keeps it cancelable", async () => {
		const dir = initGitRepo("ordon-loop-reentry-cancel-refused-");
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "w2", codename: "Bob", role: "worker", department: "" },
			{ name: "r1", codename: "Dan", role: "reviewer", department: "" },
			{ name: "r2", codename: "Eve", role: "reviewer", department: "" },
		]);
		saveTeam(paths, team);

		const runPrompts: Array<{ member: string; prompt: string }> = [];
		const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string }) => void>();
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
				const gate = (outcome: { status: "done" | "failed"; text: string }) => {
					if (gates.get(member) === gate) gates.delete(member);
					resolve(outcome);
				};
				gates.set(member, gate);
				if (signal?.aborted) gate({ status: "failed", text: "aborted" });
				else signal?.addEventListener("abort", () => gate({ status: "failed", text: "aborted" }), { once: true });
			});
		};
		const waitForMemberRunning = (member: string) =>
			waitFor(() => gates.has(member), 10_000, `member ${member} running`);
		const deliverAs = (memberName: string, taskId: string, summary: string, verdict?: DeliverableVerdict) => {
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
				fields: { summary, ...(verdict ? { verdict } : {}) },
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
		const w2Runs = () => runPrompts.filter((p) => p.member === "w2").length;

		const realFinishTask = rt.finishTask.bind(rt);
		let refuseZCancel = true;
		let refusedTaskId: string | undefined;
		rt.finishTask = async (actor, taskId, options) => {
			if (refuseZCancel && options?.outcome === "cancelled" && taskId === refusedTaskId) {
				return { ok: false, message: "refused: task is still running in another live front-end session" };
			}
			return realFinishTask(actor, taskId, options);
		};

		try {
			const created = await rt.createWf("boss", {
				nodes: {
					a: { target: "w1", goal: "Write a.ts", writeScope: ["a.ts"] },
					x: { target: "w2", goal: "Write b.ts", writeScope: ["b.ts"] },
					z: { target: "r2", goal: "Inspect c.ts" },
					y: { target: "r1", goal: "Review inner loop" },
				},
				edges: ["a -> x", "x -> z", "x -> y", "y -> x (fail, max=5)"],
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(paths).workflows[wfId];

			await waitForMemberRunning("w1");
			expect(deliverAs("w1", wf()!.nodes.a!.taskId!, "a done").ok).toBe(true);
			await waitForMemberRunning("w2");
			expect(deliverAs("w2", wf()!.nodes.x!.taskId!, "x done").ok).toBe(true);
			await waitForMemberRunning("r2");
			await waitForMemberRunning("r1");
			const zTask1 = wf()!.nodes.z!.taskId!;
			refusedTaskId = zTask1;

			// y fails and re-enters the inner loop while z's task is still running; cancelling z is refused.
			expect(deliverAs("r1", wf()!.nodes.y!.taskId!, "y fail", "fail").ok).toBe(true);

			await waitFor(() => wf()?.status === "blocked", 10_000, "workflow blocked after refused cancel");
			const blocked = wf()!;
			expect(w2Runs(), "the new x activation must not be dispatched on top of the live old z task").toBe(1);
			expect(blocked.nodes.x!.activations, "the aborted re-entry activation is rolled back").toBe(1);
			expect(blocked.nodes.x!.state).toBe("waiting");
			expect(blocked.nodes.z!.state).toBe("blocked");
			expect(blocked.nodes.z!.blockReason).toContain("could not cancel in-flight task");
			expect(blocked.nodes.z!.historyTaskIds).toContain(zTask1);
			expect(rt.assignedTasks.has(zTask1), "the old z task stays live and tracked").toBe(true);
			const wtBefore = rt.worktreeOf(wfId);
			expect(wtBefore, "the workflow worktree must be kept while the old task is live").toBeTruthy();

			// finish_wf(cancelled) finds the live old task in historyTaskIds; while its cancellation is refused the
			// workflow and worktree stay intact instead of archiving/dropping over a live task.
			const refusedCancel = await rt.finishWf("boss", { wfId, outcome: "cancelled" });
			expect(refusedCancel.ok).toBe(false);
			expect(refusedCancel.message).toContain("could not cancel");
			expect(wf()?.status).toBe("blocked");
			expect(rt.worktreeOf(wfId)).toBeTruthy();
			expect(rt.assignedTasks.has(zTask1)).toBe(true);
			expect(readWorkflowHistory(paths).find((r) => r.id === wfId)).toBeUndefined();

			// Once cancellation is allowed again, finish_wf(cancelled) cancels the tracked old task and archives cleanly.
			refuseZCancel = false;
			const cancelled = await rt.finishWf("boss", { wfId, outcome: "cancelled" });
			expect(cancelled.ok, cancelled.message).toBe(true);
			expect(rt.assignedTasks.has(zTask1)).toBe(false);
			expect(readWorkflowLedger(paths).workflows[wfId]).toBeUndefined();
			expect(readWorkflowHistory(paths).find((r) => r.id === wfId)?.status).toBe("cancelled");
		} finally {
			rt.stop();
		}
	});
});

describe("loop-budget-projection", () => {
	const ctx = { now: 100, lookupExternal: () => ({}), codenameOf: (member: string) => member };

	function makeBudgetWf(failFast = false): GraphWorkflowRecord {
		const reviewerIds = ["s1", "s2", "s3", "s4"];
		const nodes: Record<string, GraphNodeInput> = { r: { run: ["true"] } };
		for (const id of reviewerIds) nodes[id] = { target: id, goal: `Review ${id}`, readOnly: true };
		const comp = compileWorkflowGraph(
			{
				nodes,
				edges: [
					`r -> {${reviewerIds.join(", ")}} (pass)`,
					...reviewerIds.map((id) => `${id} -> r (fail, max=5${failFast ? ", failFast" : ""})`),
				],
				output: reviewerIds,
			},
			{ now: 1, isReadOnlyTarget: () => true },
		);
		const now = 1_700_000_000_000;
		const edgeStates: GraphWorkflowRecord["edgeStates"] = {};
		for (const e of comp.edges) edgeStates[e.id] = { token: "none", runs: 0 };
		return {
			version: 3,
			id: "wf-budget",
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: [],
			entryNodes: comp.entryNodes,
			outputNodes: comp.outputNodes,
			status: "running",
			nodes: comp.nodes,
			nodeOrder: comp.nodeOrder,
			edges: comp.edges,
			edgeStates,
			edgeSeq: comp.edgeSeq,
			activitySeq: 1,
			createdAt: now,
			roundStartedAt: now,
			updatedAt: now,
		};
	}

	function backEdge(wf: GraphWorkflowRecord, from: string) {
		return wf.edges.find((e) => e.from === from && e.to === "r")!;
	}

	it("excludes already-exhausted pending entries from the round ceiling projection", () => {
		const wf = makeBudgetWf();
		const e1 = backEdge(wf, "s1");
		const e2 = backEdge(wf, "s2");
		const e3 = backEdge(wf, "s3");
		const e4 = backEdge(wf, "s4");
		wf.edgeStates[e1.id]!.runs = 5;
		wf.edgeStates[e2.id]!.runs = 5;
		wf.edgeStates[e3.id]!.runs = 5;
		wf.edgeStates[e4.id]!.runs = 4; // roundSpent = 19; only s4 is still chargeable (+1 -> 20 <= 20).
		for (const id of ["s1", "s2", "s3", "s4"]) wf.nodes[id]!.state = "failed";
		wf.pendingLoopReentries = {
			r: {
				targetNodeId: "r",
				sinceAt: 1,
				entries: [
					{ edgeId: e1.id, fromNodeId: "s1", feedback: "s1 fail", exhausted: true, exhaustedReason: "loop limit reached on s1 -> r (5/5)", at: 1 },
					{ edgeId: e2.id, fromNodeId: "s2", feedback: "s2 fail", exhausted: true, exhaustedReason: "loop limit reached on s2 -> r (5/5)", at: 1 },
					{ edgeId: e3.id, fromNodeId: "s3", feedback: "s3 fail", exhausted: true, exhaustedReason: "loop limit reached on s3 -> r (5/5)", at: 1 },
					{ edgeId: e4.id, fromNodeId: "s4", feedback: "s4 fail", at: 1 },
				],
			},
		};
		const fx = newEffects();
		expect(flushPendingLoopReentries(ctx, wf, fx)).toBe(true);
		expect(wf.nodes.s1!.state).toBe("blocked");
		expect(wf.nodes.s2!.state).toBe("blocked");
		expect(wf.nodes.s3!.state).toBe("blocked");
		// s4 (4/5) is not exhausted and 19 + 1 = 20 stays within the ceiling: it must not be blocked by a phantom overshoot.
		expect(wf.nodes.s4!.state).toBe("failed");
		expect(wf.nodes.s4!.blockReason).toBeUndefined();
		expect(wf.edgeStates[e4.id]!.runs).toBe(4);
	});

	it("still enforces MAX_TOTAL_LOOP_RUNS when chargeable pending units would exceed the ceiling", () => {
		const wf = makeBudgetWf();
		const e1 = backEdge(wf, "s1");
		const e2 = backEdge(wf, "s2");
		const e3 = backEdge(wf, "s3");
		const e4 = backEdge(wf, "s4");
		wf.retiredLoopRuns = 1;
		wf.edgeStates[e1.id]!.runs = 5;
		wf.edgeStates[e2.id]!.runs = 5;
		wf.edgeStates[e3.id]!.runs = 5;
		wf.edgeStates[e4.id]!.runs = 4; // roundSpent = 20; the single chargeable unit projects to 21 > 20.
		for (const id of ["s1", "s2", "s3", "s4"]) wf.nodes[id]!.state = "failed";
		wf.pendingLoopReentries = {
			r: {
				targetNodeId: "r",
				sinceAt: 1,
				entries: [
					{ edgeId: e1.id, fromNodeId: "s1", feedback: "s1 fail", exhausted: true, exhaustedReason: "loop limit reached on s1 -> r (5/5)", at: 1 },
					{ edgeId: e2.id, fromNodeId: "s2", feedback: "s2 fail", exhausted: true, exhaustedReason: "loop limit reached on s2 -> r (5/5)", at: 1 },
					{ edgeId: e3.id, fromNodeId: "s3", feedback: "s3 fail", exhausted: true, exhaustedReason: "loop limit reached on s3 -> r (5/5)", at: 1 },
					{ edgeId: e4.id, fromNodeId: "s4", feedback: "s4 fail", at: 1 },
				],
			},
		};
		const fx = newEffects();
		flushPendingLoopReentries(ctx, wf, fx);
		expect(wf.nodes.s4!.state).toBe("blocked");
		expect(wf.nodes.s4!.blockReason).toContain("21/20");
	});

	it("excludes exhausted pending entries from failFast merged charge projection", () => {
		const wf = makeBudgetWf(true);
		const e1 = backEdge(wf, "s1");
		const e2 = backEdge(wf, "s2");
		const e3 = backEdge(wf, "s3");
		wf.retiredLoopRuns = 5;
		wf.edgeStates[e1.id]!.runs = 5;
		wf.edgeStates[e2.id]!.runs = 4;
		wf.edgeStates[e3.id]!.runs = 4; // roundSpent = 18; chargeable units are s2 + s3 -> 20 <= 20.
		for (const id of ["s1", "s2", "s3"]) wf.nodes[id]!.state = "failed";
		wf.nodes.s3!.verdict = "fail";
		wf.nodes.s3!.outputSummary = "s3 fail";
		wf.pendingLoopReentries = {
			r: {
				targetNodeId: "r",
				sinceAt: 1,
				entries: [
					{ edgeId: e1.id, fromNodeId: "s1", feedback: "s1 fail", exhausted: true, exhaustedReason: "loop limit reached on s1 -> r (5/5)", at: 1 },
					{ edgeId: e2.id, fromNodeId: "s2", feedback: "s2 fail", at: 1 },
				],
			},
		};
		const fx = newEffects();
		routeCompletion(ctx, wf, wf.nodes.s3!, fx, "s3 fail");
		expect(wf.pendingLoopReentries).toBeUndefined();
		// Only s1's edge is individually exhausted; the 18 + 2 chargeable projection stays within the ceiling.
		expect(wf.nodes.s1!.state).toBe("blocked");
		expect(wf.nodes.s1!.blockReason).toContain("loop limit reached on s1 -> r (5/5)");
		expect(wf.nodes.s1!.blockReason).not.toContain("ceiling");
		expect(wf.nodes.s1!.blockReason).toContain("[s1] s1 fail");
		expect(wf.nodes.s1!.blockReason).toContain("[s2] s2 fail");
		expect(wf.nodes.s1!.blockReason).toContain("[s3] s3 fail");
		expect(wf.nodes.s1!.blockedLoopEdges).toEqual([e1.id]);
		// s2 (4/5) and s3 (4/5) are not individually exhausted: neither is blocked or misreported.
		expect(wf.nodes.s2!.state).toBe("failed");
		expect(wf.nodes.s2!.blockReason).toBeUndefined();
		expect(wf.nodes.s3!.state).toBe("failed");
		expect(wf.nodes.s3!.blockReason).toBeUndefined();
		expect(wf.edgeStates[e2.id]!.runs).toBe(4);
		expect(wf.edgeStates[e3.id]!.runs).toBe(4);
	});

	it("merges queued sibling feedback when the failFast edge itself is exhausted", () => {
		const wf = makeBudgetWf(true);
		const e1 = backEdge(wf, "s1");
		const e2 = backEdge(wf, "s2");
		wf.edgeStates[e1.id]!.runs = 4;
		wf.edgeStates[e2.id]!.runs = 5; // roundSpent = 9; only the failFast back-edge is exhausted.
		for (const id of ["s1", "s2"]) wf.nodes[id]!.state = "failed";
		wf.nodes.s2!.verdict = "fail";
		wf.nodes.s2!.outputSummary = "s2 fail";
		wf.pendingLoopReentries = {
			r: {
				targetNodeId: "r",
				sinceAt: 1,
				entries: [{ edgeId: e1.id, fromNodeId: "s1", feedback: "s1 queued fail", at: 1 }],
			},
		};
		const fx = newEffects();
		routeCompletion(ctx, wf, wf.nodes.s2!, fx, "s2 fail");
		expect(wf.pendingLoopReentries).toBeUndefined();
		expect(wf.nodes.s2!.state).toBe("blocked");
		expect(wf.nodes.s2!.blockReason).toContain("loop limit reached on s2 -> r (5/5)");
		expect(wf.nodes.s2!.blockReason).toContain("[s1] s1 queued fail");
		expect(wf.nodes.s2!.blockReason).toContain("[s2] s2 fail");
		expect(wf.nodes.s2!.blockedLoopEdges).toEqual([e2.id]);
		// s1's edge (4/5) still has budget: it stays failed and its feedback survives in the block reason.
		expect(wf.nodes.s1!.state).toBe("failed");
		expect(wf.nodes.s1!.blockReason).toBeUndefined();
		expect(wf.edgeStates[e1.id]!.runs).toBe(4);
	});

	it("recomputes stale exhausted pending entries but still enforces MAX_TOTAL_LOOP_RUNS", () => {
		const wf = makeBudgetWf();
		const e1 = backEdge(wf, "s1");
		const e2 = backEdge(wf, "s2");
		// Simulate a running extendCycles that raised both edges to max=2 (runs 1/2) while their pending entries
		// still carry stale exhausted flags from before the extension.
		e1.max = 2;
		e2.max = 2;
		wf.retiredLoopRuns = 17;
		wf.edgeStates[e1.id]!.runs = 1;
		wf.edgeStates[e2.id]!.runs = 1; // roundSpent = 19; two chargeable units project to 21 > 20.
		for (const id of ["s1", "s2"]) wf.nodes[id]!.state = "failed";
		wf.pendingLoopReentries = {
			r: {
				targetNodeId: "r",
				sinceAt: 1,
				entries: [
					{ edgeId: e1.id, fromNodeId: "s1", feedback: "s1 fail", exhausted: true, exhaustedReason: "loop limit reached on s1 -> r (1/1)", at: 1 },
					{ edgeId: e2.id, fromNodeId: "s2", feedback: "s2 fail", exhausted: true, exhaustedReason: "loop limit reached on s2 -> r (1/1)", at: 1 },
				],
			},
		};
		const fx = newEffects();
		flushPendingLoopReentries(ctx, wf, fx);
		expect(wf.nodes.s1!.state).toBe("blocked");
		expect(wf.nodes.s2!.state).toBe("blocked");
		expect(wf.nodes.s1!.blockReason).toContain("21/20");
		expect(wf.edgeStates[e1.id]!.runs).toBe(1);
		expect(wf.edgeStates[e2.id]!.runs).toBe(1);
	});
});

describe("source-scc-unmarked-entry-order", () => {
	const READ_ONLY_TARGETS = new Set(["r1", "r2"]);

	function permutations(ids: readonly string[]): string[][] {
		if (ids.length <= 1) return [[...ids]];
		const out: string[][] = [];
		ids.forEach((id, index) => {
			for (const rest of permutations([...ids.slice(0, index), ...ids.slice(index + 1)])) {
				out.push([id, ...rest]);
			}
		});
		return out;
	}

	function compileEntry(raw: Parameters<typeof normalizeCreateWfRequest>[0]) {
		const normalized = normalizeCreateWfRequest(raw, { allowBossRoot: true });
		expect(normalized.mode).toBe("graph");
		if (normalized.mode !== "graph") throw new Error("expected graph request");
		const comps = compileWorkflowComponents(
			{ nodes: normalized.nodes, edges: normalized.edges, output: normalized.output },
			{ now: 1_700_000_000_000, isReadOnlyTarget: (t) => READ_ONLY_TARGETS.has(t) },
		);
		expect(comps).toHaveLength(1);
		return comps[0]!;
	}

	function workflowFromComponent(comp: ReturnType<typeof compileEntry>): GraphWorkflowRecord {
		const now = 1_700_000_000_000;
		const edgeStates: GraphWorkflowRecord["edgeStates"] = {};
		for (const e of comp.edges) edgeStates[e.id] = { token: "none", runs: 0 };
		return {
			version: 3,
			id: "wf-source-scc",
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: [],
			entryNodes: comp.entryNodes,
			outputNodes: comp.outputNodes,
			status: "running",
			nodes: comp.nodes,
			nodeOrder: comp.nodeOrder,
			edges: comp.edges,
			edgeStates,
			edgeSeq: comp.edgeSeq,
			activitySeq: 1,
			createdAt: now,
			roundStartedAt: now,
			updatedAt: now,
		};
	}

	it("gate shorthand keeps the writer entry and reviewer output even when the reviewer is declared first", () => {
		const comp = compileEntry({
			nodes: {
				review: { target: "r1", goal: "Review the work" },
				work: { target: "w1", goal: "Implement a.ts", writeScope: ["a.ts"], gate: "echo ok" },
			},
			edges: ["work -> review", "review -> work (fail, max=2)"],
		});
		expect(comp.entryNodes).toEqual(["work"]);
		expect(comp.outputNodes).toEqual(["review"]);
		expect(comp.nodes.work_gate?.kind).toBe("run");

		// Edge order variant: the reviewer-first bounded-fail edge is declared before work -> review.
		const failFirst = compileEntry({
			nodes: {
				review: { target: "r1", goal: "Review the work" },
				work: { target: "w1", goal: "Implement a.ts", writeScope: ["a.ts"], gate: "echo ok" },
			},
			edges: ["review -> work (fail, max=2)", "work -> review"],
		});
		expect(failFirst.entryNodes).toEqual(["work"]);
		expect(failFirst.outputNodes).toEqual(["review"]);
	});

	it("wf749 reviewer/run/work cycle keeps writer entry and reviewer output across all declaration orders", () => {
		const edges = ["work -> check", "check -> review (pass)", "review -> work (fail, max=2)"];
		const defs: Record<string, GraphNodeInput> = {
			check: { run: ["echo ok"] },
			review: { target: "r1", goal: "Review the work" },
			work: { target: "w1", goal: "Implement a.ts", writeScope: ["a.ts"] },
		};
		for (const order of permutations(["check", "review", "work"])) {
			const nodes: Record<string, GraphNodeInput> = {};
			for (const id of order) nodes[id] = defs[id]!;
			const comp = compileEntry({ nodes, edges });
			expect(comp.entryNodes, `declaration order ${order.join(",")}`).toEqual(["work"]);
			expect(comp.outputNodes, `declaration order ${order.join(",")}`).toEqual(["review"]);
		}

		// Edge-order variant: fail edge listed first, reviewer declared first, work/check after.
		const reordered = compileEntry({
			nodes: {
				review: { target: "r1", goal: "Review the work" },
				check: { run: ["echo ok"] },
				work: { target: "w1", goal: "Implement a.ts", writeScope: ["a.ts"] },
			},
			edges: ["review -> work (fail, max=2)", "work -> check", "check -> review (pass)"],
		});
		expect(reordered.entryNodes).toEqual(["work"]);
		expect(reordered.outputNodes).toEqual(["review"]);
	});

	it("keeps explicit gate-first run loops and plain agent gate-first loops unchanged", () => {
		const runGateFirst = compileEntry({
			nodes: {
				check: { run: ["echo ok"] },
				repair: { target: "w1", goal: "Repair a.ts", writeScope: ["a.ts"] },
			},
			edges: ["check -> repair (fail, max=2)", "repair -> check"],
		});
		expect(runGateFirst.entryNodes).toEqual(["check"]);

		const agentGateFirst = compileEntry({
			nodes: {
				gate: { target: "r1", goal: "Review the work" },
				work: { target: "w1", goal: "Implement a.ts", writeScope: ["a.ts"] },
			},
			edges: ["work -> gate", "gate -> work (fail, max=2)"],
		});
		expect(agentGateFirst.entryNodes).toEqual(["gate"]);
	});

	it("preserves two independent same-header max=2 back-edge counters across re-entry (gate shorthand and outer review loop)", () => {
		const comp = compileEntry({
			nodes: {
				review: { target: "r1", goal: "Review the work" },
				work: { target: "w1", goal: "Implement a.ts", writeScope: ["a.ts"], gate: "echo ok" },
			},
			edges: ["work -> review", "review -> work (fail, max=2)"],
		});
		const wf = workflowFromComponent(comp);
		const outerBack = wf.edges.find((e) => e.from === "review" && e.to === "work" && e.when === "fail")!;
		const gateBack = wf.edges.find((e) => e.from === "work_gate" && e.to === "work" && e.when === "fail")!;
		expect(outerBack.max).toBe(2);
		expect(gateBack.max).toBe(2);
		wf.edgeStates[outerBack.id]!.runs = 1;
		wf.edgeStates[gateBack.id]!.runs = 1;

		const ctx = { now: 100, lookupExternal: () => ({}), codenameOf: (member: string) => member };
		// Both same-header back-edges carry independent max=2 counters; re-entering the header via the outer review
		// rejection must keep the gate shorthand counter (it is incident to the header, not a strictly nested inner
		// cycle), and vice versa.
		reenterLoop(ctx, wf, "work", [outerBack], newEffects(), "review failed");
		expect(wf.edgeStates[outerBack.id]!.runs).toBe(1);
		expect(wf.edgeStates[gateBack.id]!.runs).toBe(1);

		reenterLoop(ctx, wf, "work", [gateBack], newEffects(), "gate failed");
		expect(wf.edgeStates[outerBack.id]!.runs).toBe(1);
		expect(wf.edgeStates[gateBack.id]!.runs).toBe(1);
	});
});
