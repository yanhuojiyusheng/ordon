import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { alignPools, poolBy } from "../../src/team/pool.ts";
import { dissolvePoolRecord, ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { Team } from "../../src/team/types.ts";
import { mutateWorkflowLedger, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import type { AssignedTaskRecord, RuntimeHost } from "../../src/workflow/runtime-types.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { type PoolSchedulerHooks, sweepTemporaryPoolsForHost } from "../../src/workflow/tasks/pool-scheduler.ts";
import { freshProject, trackRuntime, trackTempDir } from "../helpers/fixture.ts";

describe("pool-action-generation-guard", () => {
	/**
	 * Regression for Wade wave-4 finding 4: `handlePoolActionForHost` accepted `options.actorGeneration` but never
	 * read it, so a stale member session (same name rehired into a new generation) could still create / modify /
	 * dissolve pools through the pool RPC and host paths.
	 *
	 * The fix verifies the actor generation at entry and re-verifies it against the roster loaded inside each
	 * `withStateLock` callback before any pool mutation (same pattern as `updateTaskForHost`).
	 */

	function makeRuntime(dir: string): StewardRuntime {
		const rt = new StewardRuntime({
			cwd: dir,
			sessionId: `sess-pool-gen-${Date.now().toString(36)}`,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			onChange: () => {},
		});
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => {};
		return rt;
	}

	function seedSquad(tag: string) {
		const fixture = freshProject(`pool-action-generation-${tag}`);
		hireMembers(fixture.team, fixture.paths, [
			{ name: "m_fix", codename: "Lead", role: "manager", department: "Fix section" },
			{ name: "w1", codename: "W1", role: "worker", department: "Fix section" },
			{ name: "w2", codename: "W2", role: "worker", department: "Fix section" },
			{ name: "w3", codename: "W3", role: "worker", department: "Fix section" },
		]);
		saveTeam(fixture.paths, fixture.team);
		const gen = fixture.team.members.m_fix?.generation ?? 1;
		return { ...fixture, gen };
	}

	it("rejects stale-generation pool create/add/remove/dissolve with no persisted change", async () => {
		const { dir, paths, gen } = seedSquad("entry");
		const rt = makeRuntime(dir);
		try {
			const created = await rt.handlePoolAction(
				"m_fix",
				{ action: "create", name: "gpool", role: "worker", members: ["w1", "w2"] },
				{ actorGeneration: gen },
			);
			expect(created.ok, created.message).toBe(true);
			expect(poolBy(loadTeam(paths), "gpool")?.members).toEqual(["w1", "w2"]);

			const stale = gen + 98;
			const staleCreate = await rt.handlePoolAction(
				"m_fix",
				{ action: "create", name: "gpool2", role: "worker", members: ["w3"] },
				{ actorGeneration: stale },
			);
			expect(staleCreate.ok, `stale create must be refused: ${staleCreate.message}`).toBe(false);
			expect(poolBy(loadTeam(paths), "gpool2"), "stale create must not persist a pool").toBeUndefined();

			const staleAdd = await rt.handlePoolAction(
				"m_fix",
				{ action: "add", name: "gpool", members: ["w3"] },
				{ actorGeneration: stale },
			);
			expect(staleAdd.ok, `stale add must be refused: ${staleAdd.message}`).toBe(false);
			expect(poolBy(loadTeam(paths), "gpool")?.members, "stale add must not change pool members").toEqual(["w1", "w2"]);

			const staleRemove = await rt.handlePoolAction(
				"m_fix",
				{ action: "remove", name: "gpool", members: ["w1"] },
				{ actorGeneration: stale },
			);
			expect(staleRemove.ok, `stale remove must be refused: ${staleRemove.message}`).toBe(false);
			expect(poolBy(loadTeam(paths), "gpool")?.members, "stale remove must not change pool members").toEqual(["w1", "w2"]);

			const staleDissolve = await rt.handlePoolAction(
				"m_fix",
				{ action: "dissolve", name: "gpool" },
				{ actorGeneration: stale },
			);
			expect(staleDissolve.ok, `stale dissolve must be refused: ${staleDissolve.message}`).toBe(false);
			expect(poolBy(loadTeam(paths), "gpool"), "stale dissolve must not remove the pool").toBeDefined();

			// The current generation still works after the stale attempts.
			const addOk = await rt.handlePoolAction(
				"m_fix",
				{ action: "add", name: "gpool", members: ["w3"] },
				{ actorGeneration: gen },
			);
			expect(addOk.ok, addOk.message).toBe(true);
			expect(poolBy(loadTeam(paths), "gpool")?.members).toEqual(["w1", "w2", "w3"]);
		} finally {
			rt.stop();
		}
	});

	it("re-verifies the actor generation inside the state lock when a rehire lands after the entry reload", async () => {
		const { dir, paths, gen } = seedSquad("inlock");
		const rt = makeRuntime(dir);
		const host = (rt as unknown as { host: { reload: () => Team } }).host;
		const originalReload = host.reload.bind(host);
		try {
			const createdByLead = await rt.handlePoolAction(
				"m_fix",
				{ action: "create", name: "lockpool", role: "worker", members: ["w1", "w2"] },
				{ actorGeneration: gen },
			);
			expect(createdByLead.ok, createdByLead.message).toBe(true);

			// Roster snapshot as it looked at entry (m_fix at the current generation).
			const staleTeam = loadTeam(paths);
			expect(staleTeam.members.m_fix?.generation ?? 1).toBe(gen);

			// A concurrent rehire of m_fix (generation N+1) lands on disk after the entry reload.
			const disk = loadTeam(paths);
			disk.members.m_fix = { ...disk.members.m_fix!, generation: gen + 1 };
			saveTeam(paths, disk);

			// Pin the entry reload to the stale snapshot so only the in-lock re-verification can catch the rehire.
			host.reload = () => staleTeam;
			const dissolveRefused = await rt.handlePoolAction(
				"m_fix",
				{ action: "dissolve", name: "lockpool" },
				{ actorGeneration: gen },
			);
			const createRefused = await rt.handlePoolAction(
				"m_fix",
				{ action: "create", name: "lockpool2", role: "worker", members: ["w3"] },
				{ actorGeneration: gen },
			);

			expect(dissolveRefused.ok, `in-lock recheck must refuse a stale dissolve: ${dissolveRefused.message}`).toBe(false);
			expect(poolBy(loadTeam(paths), "lockpool"), "the pool must survive a refused in-lock dissolve").toBeDefined();
			expect(createRefused.ok, `in-lock recheck must refuse a stale create: ${createRefused.message}`).toBe(false);
			expect(poolBy(loadTeam(paths), "lockpool2"), "a refused in-lock create must not persist").toBeUndefined();
		} finally {
			host.reload = originalReload;
			rt.stop();
		}
	});
});

describe("pool-default-distilled-context", () => {
	function git(cwd: string, args: string[]): string {
		return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	}

	async function waitFor(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((r) => setTimeout(r, 20));
		}
		throw new Error(`Timed out waiting for ${label}`);
	}

	function makePoolHarness(prefix: string) {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), prefix)));
		git(dir, ["init", "-b", "master"]);
		git(dir, ["config", "user.email", "test@example.com"]);
		git(dir, ["config", "user.name", "Test"]);
		writeFileSync(join(dir, "a.ts"), "export const a = 0;\n", "utf8");
		writeFileSync(join(dir, "b.ts"), "export const b = 0;\n", "utf8");
		writeFileSync(join(dir, "c.ts"), "export const c = 0;\n", "utf8");
		git(dir, ["add", "."]);
		git(dir, ["commit", "-m", "init"]);

		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "r1", codename: "Lin", role: "reviewer", department: "" },
		]);
		team.pools = [
			{ name: "fix-pool", role: "worker", department: "", members: ["w1"], createdAt: new Date().toISOString() },
			{ name: "rev-pool", role: "reviewer", department: "", members: ["r1"], createdAt: new Date().toISOString() },
		];
		team.members.w1!.pool = "fix-pool";
		team.members.r1!.pool = "rev-pool";
		saveTeam(paths, team);

		const rt = new StewardRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		trackRuntime(rt);
		const internals = rt as unknown as {
			pool: {
				say: () => Promise<void>;
				insert: () => Promise<string>;
				setMemberDir: () => Promise<void>;
				resetExplorerContext: () => Promise<{ ok: boolean; chars: number; fellBack: boolean; skipped: boolean }>;
				resetMemberContext: (
					member: string,
					mode: "fresh" | "distilled",
					options?: { reason?: string },
				) => Promise<{ ok: boolean; mode: "fresh" | "distilled"; chars: number; skipped: boolean }>;
				runTask: (member: string) => Promise<{ status: "done" | "failed"; text: string; error?: string }>;
			};
			delivery: {
				deliverDeliverable: (
					member: { name: string; codename: string; role: string; generation?: number },
					ev: {
						kind: "deliver";
						generation: number;
						taskId: string;
						expectedVersion?: number;
						fields: { summary: string; verdict?: "pass" | "fail" };
					},
				) => { ok: boolean; text?: string };
			};
		};

		const resetCalls: Array<{ member: string; mode: "fresh" | "distilled"; reason?: string }> = [];
		const gates = new Map<string, (res: { status: "done" | "failed"; text: string; error?: string }) => void>();
		internals.pool.say = async () => {};
		internals.pool.insert = async () => "";
		internals.pool.setMemberDir = async () => {};
		internals.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		internals.pool.resetMemberContext = async (member, mode, options) => {
			resetCalls.push({ member, mode, ...(options?.reason ? { reason: options.reason } : {}) });
			return { ok: true, mode, chars: 128, skipped: false };
		};
		internals.pool.runTask = (member: string) =>
			new Promise((resolve) => {
				gates.set(member, resolve);
			});

		const waitRunning = (member: string) => waitFor(() => gates.has(member), 10_000, `${member} running`);
		const deliverAs = (member: string, taskId: string, summary: string, verdict?: "pass" | "fail") => {
			const m = loadTeam(paths).members[member]!;
			const out = internals.delivery.deliverDeliverable(m, {
				kind: "deliver",
				generation: m.generation ?? 1,
				taskId,
				expectedVersion: 1,
				fields: { summary, ...(verdict ? { verdict } : {}) },
			});
			const done = gates.get(member);
			if (out.ok && done) {
				gates.delete(member);
				done({ status: "done", text: summary });
			}
			return out;
		};

		return { dir, paths, rt, resetCalls, waitRunning, deliverAs };
	}

	describe("worker pool default contextMode: distilled on brand-new wfId Round 1, continue on same-wfId loop/rework", () => {
		it("distills on new wfId claims (immediate & queued FIFO), keeps continue on inner loop and Round 2 rework, and respects explicit overrides / non-worker pools", async () => {
			const h = makePoolHarness("steward-pool-distill-");

			// 1) Immediate idle claim of brand-new wf1 Round 1 on worker pool -> defaults to "distilled".
			const c1 = await h.rt.createWf("boss", {
				nodes: {
					work: { target: "fix-pool", goal: "Write PASS into a.ts", writeScope: ["a.ts"] },
					gate: { run: ["node -e \"process.exit(require('fs').readFileSync('a.ts','utf8').includes('PASS') ? 0 : 1)\""] },
				},
				edges: ["work -> gate", "gate -> work (fail, max=2)"],
			});
			expect(c1.ok, c1.message).toBe(true);
			const wf1 = c1.wfId!;
			await h.waitRunning("w1");
			const wf1Step1 = readWorkflowLedger(h.paths).workflows[wf1]!.nodes.work!.taskId!;
			const wt1 = h.rt.worktreeOf(wf1)!.path;
			expect(h.resetCalls).toHaveLength(1);
			expect(h.resetCalls[0]).toMatchObject({ member: "w1", mode: "distilled", reason: `task:${wf1Step1}` });

			// 2) First deliver on wf1 fails gate -> inner loop reactivates `work` on the SAME wf1.
			//    Must keep "continue" affinity (NO extra resetMemberContext call for wf1).
			writeFileSync(join(wt1, "a.ts"), "export const a = 'FAIL';\n", "utf8");
			expect(h.deliverAs("w1", wf1Step1, "Attempt 1").ok).toBe(true);
			await waitFor(
				() => (readWorkflowLedger(h.paths).workflows[wf1]?.nodes.work?.activations ?? 0) === 2,
				10_000,
				"wf1 loop activation 2",
			);
			await h.waitRunning("w1");
			const wf1LoopStepId = readWorkflowLedger(h.paths).workflows[wf1]!.nodes.work!.taskId!;
			expect(wf1LoopStepId).not.toBe(wf1Step1);
			expect(h.resetCalls, "same-wfId inner loop re-entry must keep continue affinity without distilling").toHaveLength(1);

			// 3) While w1 is busy on wf1 activation #2, enqueue brand-new wf2 onto fix-pool (waitingPool FIFO queue).
			const c2 = await h.rt.createWf("boss", {
				target: "fix-pool",
				goal: "Edit b.ts",
				writeScope: ["b.ts"],
			});
			expect(c2.ok, c2.message).toBe(true);
			const wf2 = c2.wfId!;
			const wf2StepId = readWorkflowLedger(h.paths).workflows[wf2]!.nodes.step!.taskId!;
			expect(readTaskLedger(h.paths).get(wf2StepId)?.waitingPool).toBe(true);

			// Deliver PASS on wf1 activation #2 -> frees w1 -> drainPoolQueue claims queued wf2 with default "distilled"!
			writeFileSync(join(wt1, "a.ts"), "export const a = 'PASS';\n", "utf8");
			expect(h.deliverAs("w1", wf1LoopStepId, "Attempt 2 PASS").ok).toBe(true);
			await h.waitRunning("w1");
			await waitFor(
				() => readWorkflowLedger(h.paths).workflows[wf1]?.status === "awaiting_settlement",
				10_000,
				"wf1 awaiting_settlement",
			);
			expect(h.resetCalls).toHaveLength(2);
			expect(h.resetCalls[1]).toMatchObject({ member: "w1", mode: "distilled", reason: `task:${wf2StepId}` });
			expect(readTaskLedger(h.paths).get(wf2StepId)?.contextMode).toBe("distilled");

			const wt2 = h.rt.worktreeOf(wf2)!.path;
			writeFileSync(join(wt2, "b.ts"), "export const b = 1;\n", "utf8");
			expect(h.deliverAs("w1", wf2StepId, "Done b.ts").ok).toBe(true);
			await waitFor(
				() => readWorkflowLedger(h.paths).workflows[wf2]?.status === "awaiting_settlement",
				10_000,
				"wf2 awaiting_settlement",
			);

			// 4) Round 2 rework on existing wf1 via fix-pool -> keeps "continue" affinity for w1 (NO reset).
			const resetsBeforeRework = h.resetCalls.length;
			const r2 = await h.rt.createWf("boss", {
				wfId: wf1,
				target: "fix-pool",
				goal: "Polish a.ts in Round 2",
				writeScope: ["a.ts"],
			});
			expect(r2.ok, r2.message).toBe(true);
			await h.waitRunning("w1");
			expect(h.resetCalls.length, "same-wfId Round 2 rework must keep continue affinity without distilling").toBe(
				resetsBeforeRework,
			);
			const wf1R2StepId = readWorkflowLedger(h.paths).workflows[wf1]!.nodes.step!.taskId!;
			writeFileSync(join(wt1, "a.ts"), "// r2\nexport const a = 'PASS';\n", "utf8");
			expect(h.deliverAs("w1", wf1R2StepId, "Round 2 done").ok).toBe(true);
			await waitFor(
				() => readWorkflowLedger(h.paths).workflows[wf1]?.status === "awaiting_settlement",
				10_000,
				"wf1 round 2 settled",
			);

			// 5) Explicit contextMode: "continue" on a brand-new wfId Round 1 is respected verbatim (NO reset).
			const resetsBeforeExplicit = h.resetCalls.length;
			const c3 = await h.rt.createWf("boss", {
				target: "fix-pool",
				goal: "Edit c.ts with explicit continue",
				writeScope: ["c.ts"],
				contextMode: "continue",
			});
			expect(c3.ok, c3.message).toBe(true);
			await h.waitRunning("w1");
			expect(h.resetCalls.length, "explicit contextMode:'continue' must not be overridden to distilled").toBe(
				resetsBeforeExplicit,
			);

			// 6) Non-worker pool (reviewer pool) on brand-new wfId Round 1 is NOT forced to distilled.
			const c4 = await h.rt.createWf("boss", {
				target: "rev-pool",
				goal: "Review repo layout",
			});
			expect(c4.ok, c4.message).toBe(true);
			await h.waitRunning("r1");
			expect(h.resetCalls.some((c) => c.member === "r1")).toBe(false);
		});
	});
});

describe("pool-pinned-queue-reclaim", () => {
	function git(cwd: string, args: string[]): string {
		return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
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
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), prefix)));
		git(dir, ["init", "-b", "master"]);
		git(dir, ["config", "user.email", "test@example.com"]);
		git(dir, ["config", "user.name", "Test"]);
		writeFileSync(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
		writeFileSync(join(dir, "b.ts"), "export const b = 1;\n", "utf8");
		git(dir, ["add", "."]);
		git(dir, ["commit", "-m", "init"]);

		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "pw1", codename: "Ada", role: "worker", department: "" },
			{ name: "pw2", codename: "Bo", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string; error?: string }) => void>();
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
		rt.pool.releaseMemberDir = async () => {};
		rt.pool.setMemberWriteScope = async () => {};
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

		const waitRunning = (member: string) => waitFor(() => gates.has(member), 10_000, `${member} running`);
		const deliverAs = (member: string, taskId: string, summary: string, onBeforeDeliver?: () => void) => {
			onBeforeDeliver?.();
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
						) => { ok: boolean; version?: number; text?: string };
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

		/** Round 1 pool workflow settled, then a pinned rework queued behind the busy original claimer. */
		const preparePinnedRework = async (prefix: string) => {
			expect(
				(await rt.handlePoolAction("boss", { action: "create", name: "fix-pool", role: "worker", members: ["pw1", "pw2"] })).ok,
			).toBe(true);
			const r1 = await rt.createWf("boss", {
				nodes: { fix: { target: "fix-pool", goal: `Implement v1 ${prefix}`, writeScope: ["a.ts"] } },
			});
			expect(r1.ok, r1.message).toBe(true);
			const wfId = r1.wfId!;
			const wf = () => readWorkflowLedger(paths).workflows[wfId]!;
			const original = wf().nodes.fix!.assignedMember!;
			const other = original === "pw1" ? "pw2" : "pw1";
			await waitRunning(original);
			const wt = rt.worktreeOf(wfId)!.path;
			expect(
				deliverAs(original, wf().nodes.fix!.taskId!, "Implemented v1", () => writeFileSync(join(wt, "a.ts"), "export const a = 2;\n")).ok,
			).toBe(true);
			await waitFor(
				() => wf().status === "awaiting_settlement" && rt.tracker.get(original)?.state === "idle",
				10_000,
				"round 1 awaiting settlement and original idle",
			);

			// Keep the original claimer busy so Round 2 can only enter the shared pool waiting queue pinned to it.
			const busy = await rt.createTask(original, "Busy task", "boss", undefined, { readOnly: true });
			await waitRunning(original);
			const rework = await rt.createWf("boss", {
				wfId,
				target: "fix-pool",
				goal: "Rework v2",
				writeScope: ["a.ts"],
			});
			expect(rework.ok, rework.message).toBe(true);
			const stepTaskId = wf().nodes.step!.taskId!;
			const queued = readTaskLedger(paths).get(stepTaskId)!;
			expect(queued.waitingPool).toBe(true);
			expect(queued.pinnedMember).toBe(original);
			expect(rt.tracker.get(other)?.state ?? "idle").toBe("idle");
			return { wfId, wf, original, other, busyTaskId: busy.taskId, stepTaskId };
		};

		return { rt, paths, deliverAs, waitRunning, preparePinnedRework, gates };
	}

	describe("pinned pool rework queue falls back when the pinned claimer leaves the pool", () => {
		it("fires the busy pinned claimer and immediately claims the queued rework with an idle peer", async () => {
			const h = makeHarness("steward-pool-pinned-fire-");
			const { wf, original, other, wfId } = await h.preparePinnedRework("fire");

			expect((await h.rt.fire([original], "boss")).ok).toBe(true);

			await waitFor(
				() => wf().nodes.step?.assignedMember === other,
				3_000,
				"pinned rework claimed by idle peer after pinned claimer was fired",
			);
			expect(readTaskLedger(h.paths).get(wf().nodes.step!.taskId!)?.waitingPool).toBeUndefined();
			await h.waitRunning(other);
			const wt = h.rt.worktreeOf(wfId)!.path;
			const stepTaskId = wf().nodes.step!.taskId!;
			expect(
				h.deliverAs(other, stepTaskId, "Reworked v2", () => writeFileSync(join(wt, "a.ts"), "export const a = 3;\n")).ok,
			).toBe(true);
			await waitFor(() => wf().status === "awaiting_settlement", 10_000, "wf awaiting settlement after fallback rework");
			expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
		});

		it("removes the busy pinned claimer from the pool and immediately claims the queued rework with an idle peer", async () => {
			const h = makeHarness("steward-pool-pinned-remove-");
			const { wf, original, other, wfId, busyTaskId } = await h.preparePinnedRework("remove");

			const removed = await h.rt.handlePoolAction("boss", {
				action: "remove",
				name: "fix-pool",
				members: [original],
			});
			expect(removed.ok, removed.message).toBe(true);

			await waitFor(
				() => wf().nodes.step?.assignedMember === other,
				3_000,
				"pinned rework claimed by idle peer after pinned claimer left the pool",
			);
			expect((await h.rt.finishTask("boss", busyTaskId, { outcome: "cancelled" })).ok).toBe(true);
			await h.waitRunning(other);
			const wt = h.rt.worktreeOf(wfId)!.path;
			const stepTaskId = wf().nodes.step!.taskId!;
			expect(
				h.deliverAs(other, stepTaskId, "Reworked v2", () => writeFileSync(join(wt, "a.ts"), "export const a = 3;\n")).ok,
			).toBe(true);
			await waitFor(() => wf().status === "awaiting_settlement", 10_000, "wf awaiting settlement after fallback rework");
			expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
		});
	});
});

describe("pool-prefixed-target-visibility", () => {
	/**
	 * Regression for S6 canonical `pool:<name>` targets: workflow nodes keep the explicit `pool:` prefix, so
	 * every consumer that used to compare `node.target` against a bare pool name or member name must resolve the
	 * prefix too. Covers the temporary-pool sweep guard (`poolInLiveWorkflow`), member-side `get_task` workflow
	 * visibility, and foreground `get_wf` participant visibility.
	 */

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
});

describe("pool-remove-vanished-pool", () => {
	/**
	 * Regression: `pool remove` reported success even when the target pool vanished from the roster between the
	 * lock-free entry read and the in-lock re-read (e.g. a concurrent process dissolved it or moved it out of scope).
	 * The lock callback returned silently without recording an error, so the caller saw `ok: true` and a "Removed ..."
	 * message for a mutation that never happened. Mirrors `add` / `dissolve`, which refuse with "no longer exists".
	 */

	function makeRuntime(dir: string): StewardRuntime {
		const rt = new StewardRuntime({
			cwd: dir,
			sessionId: `sess-pool-remove-vanished-${Date.now().toString(36)}`,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			onChange: () => {},
		});
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => {};
		return rt;
	}

	it("pool remove refuses instead of reporting success when the pool disappears inside the state lock", async () => {
		const fixture = freshProject("pool-remove-vanished");
		hireMembers(fixture.team, fixture.paths, [
			{ name: "w1", codename: "W1", role: "worker", department: "" },
			{ name: "w2", codename: "W2", role: "worker", department: "" },
		]);
		saveTeam(fixture.paths, fixture.team);
		const rt = makeRuntime(fixture.dir);
		const host = (rt as unknown as { host: { reload: () => Team } }).host;
		const originalReload = host.reload.bind(host);
		try {
			const created = await rt.handlePoolAction("boss", {
				action: "create",
				name: "vanished",
				role: "worker",
				members: ["w1", "w2"],
			});
			expect(created.ok, created.message).toBe(true);

			// Entry reload still sees the pool, while a concurrent process dissolves it on disk before the lock is taken.
			const staleTeam = loadTeam(fixture.paths);
			expect(poolBy(staleTeam, "vanished")).toBeDefined();
			const disk = loadTeam(fixture.paths);
			dissolvePoolRecord(disk, "vanished");
			alignPools(disk);
			saveTeam(fixture.paths, disk);

			host.reload = () => staleTeam;
			const removed = await rt.handlePoolAction("boss", {
				action: "remove",
				name: "vanished",
				members: ["w1"],
			});
			expect(
				removed.ok,
				`remove must not report success when the pool vanished inside the lock: ${removed.message}`,
			).toBe(false);
			expect(removed.message).toMatch(/no longer exists/);
			expect(poolBy(loadTeam(fixture.paths), "vanished"), "the vanished pool must not be resurrected").toBeUndefined();
		} finally {
			host.reload = originalReload;
			rt.stop();
		}
	});
});
