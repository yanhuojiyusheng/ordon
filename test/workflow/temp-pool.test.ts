import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { alignPools, poolBy } from "../../src/team/pool.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createHireTool } from "../../src/tools/boss/hire.ts";
import type { VizEvent } from "../../src/tui/view/types.ts";
import { readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskHistory } from "../../src/workflow/task-history.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject, freshTemplateRepo, trackRuntime } from "../helpers/fixture.ts";
import { seedLedger, stubPool } from "./_ledger-fixture.ts";

describe("temp-pool-archive", () => {
	/**
	 * Regression tests for temporary-pool release archive semantics.
	 *
	 * Temporary pool auto-dissolution (`sweepTemporaryPoolsForHost`) and `pool dissolve releaseMembers`
	 * release temporary members through `hooks.fireMembers(..., { archive: true })`. Like temporary
	 * member auto-release and temporary department auto-dissolution, those members must be archived
	 * (no 30-min recall window, not recallable), while an ordinary `fire` keeps its recall semantics.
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
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		saveTeam(paths, loadTeam(paths));
		return dir;
	}

	function newRuntime(dir: string, onViz?: (event: VizEvent) => void): StewardRuntime {
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, onChange: () => {}, ...(onViz ? { onViz } : {}) });
		runtimes.push(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => {};
		rt.pool.runTask = async () => ({ status: "done", text: "done" });
		return rt;
	}

	it("temporary pool auto-dissolution archives released members without a recall entry", async () => {
		const dir = initDir("steward-temp-pool-archive-sweep-");
		const paths = stewardPaths(dir);
		const vizEvents: VizEvent[] = [];
		const rt = newRuntime(dir, (ev) => vizEvents.push(ev));

		const hireTool = createHireTool(() => rt);
		const created = await hireTool.execute(
			"h-burst",
			{
				pools: [
					{
						name: "burst",
						role: "worker",
						temporary: true,
						members: [{ name: "tw1", codename: "TW1" }],
					},
				],
			},
			undefined,
			undefined,
			{} as never,
		);
		expect(created.isError, JSON.stringify(created.content)).not.toBe(true);

		const task = await rt.createTask("burst", "Quick read-only check", "boss", undefined, { readOnly: true });
		await rt.settlePending(5_000);
		const fin = await rt.finishTask("boss", task.taskId, { outcome: "done" });
		expect(fin.ok, fin.message).toBe(true);

		const after = loadTeam(paths);
		expect(poolBy(after, "burst")).toBeUndefined();
		expect(after.members.tw1).toBeUndefined();
		expect(after.archived?.tw1, "auto-released temporary pool member must be archived").toBeGreaterThan(0);
		expect(after.recalls ?? [], "auto-released temporary pool member must not leave a recall entry").toEqual([]);
		expect(rt.recalls().map((entry) => entry.name)).not.toContain("tw1");
		const recallAttempt = await rt.recall("tw1");
		expect(recallAttempt.ok, "archived temporary pool member must not be recallable").toBe(false);
		expect(loadTeam(paths).members.tw1).toBeUndefined();

		const autoFire = vizEvents.find(
			(ev): ev is Extract<VizEvent, { kind: "roster_event" }> =>
				ev.kind === "roster_event" && ev.action === "fired" && ev.names.includes("tw1"),
		);
		expect(autoFire, "temporary pool auto-dissolution must emit a roster_event(fired)").toBeDefined();
		expect(autoFire!.actor, "temporary pool auto-dissolution must attribute to system, not boss").toBe("system");
		expect(autoFire!.actorLabel).toBe("⚙ steward");
		expect(autoFire!.note).toBe('temporary pool "burst" auto-dissolved');
	});

	it("temporary pool dissolve with releaseMembers archives released members without a recall entry", async () => {
		const dir = initDir("steward-temp-pool-archive-dissolve-");
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "tw2", codename: "TW2", role: "worker", department: "", temporary: true }]);
		saveTeam(paths, team);

		const vizEvents: VizEvent[] = [];
		const rt = newRuntime(dir, (ev) => vizEvents.push(ev));
		const created = await rt.handlePoolAction("boss", {
			action: "create",
			name: "burst2",
			role: "worker",
			temporary: true,
			members: ["tw2"],
		});
		expect(created.ok, created.message).toBe(true);

		const dissolved = await rt.handlePoolAction("boss", {
			action: "dissolve",
			name: "burst2",
			releaseMembers: true,
		});
		expect(dissolved.ok, dissolved.message).toBe(true);

		const after = loadTeam(paths);
		expect(poolBy(after, "burst2")).toBeUndefined();
		expect(after.members.tw2).toBeUndefined();
		expect(after.archived?.tw2, "dissolved temporary pool member must be archived").toBeGreaterThan(0);
		expect(after.recalls ?? [], "dissolved temporary pool member must not leave a recall entry").toEqual([]);
		expect(rt.recalls().map((entry) => entry.name)).not.toContain("tw2");
		const recallAttempt = await rt.recall("tw2");
		expect(recallAttempt.ok, "archived temporary pool member must not be recallable").toBe(false);
		expect(loadTeam(paths).members.tw2).toBeUndefined();

		const manualFire = vizEvents.find(
			(ev): ev is Extract<VizEvent, { kind: "roster_event" }> =>
				ev.kind === "roster_event" && ev.action === "fired" && ev.names.includes("tw2"),
		);
		expect(manualFire, "manual pool dissolve release must emit a roster_event(fired)").toBeDefined();
		expect(manualFire!.actor, "manual pool dissolve by boss must remain attributed to boss").toBe("boss");
		expect(manualFire!.actorLabel).toBe("boss");
	});

	it("standalone temporary member and temporary department auto-releases attribute roster_event to system", async () => {
		const dir = initDir("steward-temp-system-viz-");
		const paths = stewardPaths(dir);
		const vizEvents: VizEvent[] = [];
		const rt = newRuntime(dir, (ev) => vizEvents.push(ev));

		const hireTool = createHireTool(() => rt);
		const hired = await hireTool.execute(
			"h-temp-actors",
			{
				members: [{ name: "tw_solo", codename: "Solo", role: "worker", temporary: true }],
				departments: [
					{
						name: "strike",
						temporary: true,
						manager: { name: "tm_lead", codename: "Lead" },
						members: [{ name: "tw_dept", codename: "Staff", role: "worker" }],
					},
				],
			},
			undefined,
			undefined,
			{} as never,
		);
		expect(hired.isError, JSON.stringify(hired.content)).not.toBe(true);

		const soloTask = await rt.createTask("tw_solo", "One-off check", "boss", undefined, { readOnly: true });
		await rt.settlePending(5_000);
		const soloFin = await rt.finishTask("boss", soloTask.taskId, { outcome: "done" });
		expect(soloFin.ok, soloFin.message).toBe(true);

		const soloFire = vizEvents.find(
			(ev): ev is Extract<VizEvent, { kind: "roster_event" }> =>
				ev.kind === "roster_event" && ev.action === "fired" && ev.names.includes("tw_solo"),
		);
		expect(soloFire, "standalone temporary auto-release must emit roster_event(fired)").toBeDefined();
		expect(soloFire!.actor).toBe("system");
		expect(soloFire!.actorLabel).toBe("⚙ steward");
		expect(soloFire!.note).toBe("temporary auto-release");

		const deptTask = await rt.createTask("tm_lead", "One-off squad mission", "boss", undefined, { readOnly: true });
		await rt.settlePending(5_000);
		const deptFin = await rt.finishTask("boss", deptTask.taskId, { outcome: "done" });
		expect(deptFin.ok, deptFin.message).toBe(true);

		const deptFire = vizEvents.find(
			(ev): ev is Extract<VizEvent, { kind: "roster_event" }> =>
				ev.kind === "roster_event" && ev.action === "fired" && ev.names.includes("tm_lead"),
		);
		expect(deptFire, "temporary department auto-dissolve must emit roster_event(fired)").toBeDefined();
		expect(deptFire!.actor).toBe("system");
		expect(deptFire!.actorLabel).toBe("⚙ steward");
		expect(deptFire!.names).toEqual(expect.arrayContaining(["tm_lead", "tw_dept"]));
		expect(deptFire!.note).toBe('temporary department "strike" auto-dissolved');
		expect(loadTeam(paths).members.tw_solo).toBeUndefined();
		expect(loadTeam(paths).members.tm_lead).toBeUndefined();
	});

	it("ordinary fire keeps recall semantics (no archive entry, recallable within the window)", async () => {
		const dir = initDir("steward-temp-pool-archive-fire-");
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w3", codename: "W3", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const rt = newRuntime(dir);
		const fired = await rt.fire(["w3"]);
		expect(fired.ok, fired.message).toBe(true);

		const after = loadTeam(paths);
		expect(after.members.w3).toBeUndefined();
		expect(after.archived?.w3, "ordinary fire must not archive the member").toBeUndefined();
		expect((after.recalls ?? []).map((entry) => entry.name)).toEqual(["w3"]);
		expect(rt.recalls().map((entry) => entry.name)).toContain("w3");
		const recalled = await rt.recall("w3");
		expect(recalled.ok, recalled.message).toBe(true);
		expect(loadTeam(paths).members.w3).toBeDefined();
	});
});

describe("temp-pool-deferred-sweep", () => {
	function freshGitRepo(tag: string): string {
		return freshTemplateRepo(`temp-${tag}`, { branch: "master", files: { ".gitignore": ".steward-tmp-owner.json\n.pi/\n", "app.ts": "export const v = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
	}

	function makeRuntime(dir: string): StewardRuntime {
		const rt = new StewardRuntime({
			cwd: dir,
			sessionId: `sess-temp-${Date.now().toString(36)}`,
			idleCoalesceMs: 0,
			requestHireApproval: async () => true,
			deliverToBoss: () => true,
			onChange: () => {},
		});
		trackRuntime(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.rebindRole = async () => true;
		rt.pool.setContext = async () => {};
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => {};
		rt.pool.abort = async () => {};
		rt.pool.runTask = async () => ({ status: "done", text: "done" });
		return rt;
	}

	describe("Deferred temporary pool release retry", () => {
		it("dissolves a held temporary pool once its unmerged worktree is dropped", async () => {
			const dir = freshGitRepo("pool-deferred-drop");
			const rt = makeRuntime(dir);
			const seed = await rt.hire([{ name: "tw1", codename: "TW1", role: "worker", temporary: true }]);
			expect(seed.ok, seed.message).toBe(true);
			const created = await rt.handlePoolAction("boss", {
				action: "create",
				name: "dp",
				role: "worker",
				temporary: true,
				members: ["tw1"],
			});
			expect(created.ok, created.message).toBe(true);

			const task = await rt.createTask("dp", "Isolated pool task", "boss", undefined, { isolate: true });
			await rt.settlePending(5_000);
			const wt = rt.worktreeOf(task.taskId);
			expect(wt, "isolated pool task must create a worktree").toBeDefined();
			writeFileSync(join(wt!.path, "app.ts"), "export const v = 2;\n", "utf8");

			const cancelled = await rt.finishTask("boss", task.taskId, { outcome: "cancelled" });
			expect(cancelled.ok, cancelled.message).toBe(true);
			const held = loadTeam(rt.paths);
			expect(poolBy(held, "dp")?.autoReleasePending).toBe(true);
			expect(held.members.tw1).toBeDefined();
			expect(rt.worktreeOf(task.taskId)).toBeDefined();

			const dropped = await rt.settleWorktree(task.taskId, "drop", { force: true });
			expect(dropped.ok, dropped.message).toBe(true);

			const released = loadTeam(rt.paths);
			expect(poolBy(released, "dp")).toBeUndefined();
			expect(released.members.tw1).toBeUndefined();
		});

		it("does not dissolve a pending temporary pool while the team is paused, and dissolves once resumed", async () => {
			const dir = freshGitRepo("pool-paused-no-dissolve");
			const rt = makeRuntime(dir);
			const seed = await rt.hire([
				{ name: "twp", codename: "TWP", role: "worker", temporary: true },
				{ name: "w_hold", codename: "Hold", role: "worker" },
			]);
			expect(seed.ok, seed.message).toBe(true);
			const created = await rt.handlePoolAction("boss", {
				action: "create",
				name: "dp_pause",
				role: "worker",
				temporary: true,
				members: ["twp"],
			});
			expect(created.ok, created.message).toBe(true);

			const task = await rt.createTask("dp_pause", "Isolated pool task", "boss", undefined, { isolate: true });
			await rt.settlePending(5_000);
			const wt = rt.worktreeOf(task.taskId);
			expect(wt).toBeDefined();
			writeFileSync(join(wt!.path, "app.ts"), "export const v = 3;\n", "utf8");
			const cancelled = await rt.finishTask("boss", task.taskId, { outcome: "cancelled" });
			expect(cancelled.ok, cancelled.message).toBe(true);
			expect(poolBy(loadTeam(rt.paths), "dp_pause")?.autoReleasePending).toBe(true);

			// Keep one unrelated worker active so `pauseWork` genuinely pauses the team.
			let releaseHold: (() => void) | undefined;
			rt.pool.runTask = async (member, _prompt, _timeoutMs, signal) => {
				if (member !== "w_hold") return { status: "done", text: "done" };
				await new Promise<void>((resolve) => {
					releaseHold = resolve;
					signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return { status: "done", text: "done" };
			};
			const holdTask = await rt.createTask("w_hold", "Keep team active for pause", "boss", undefined, { readOnly: true });
			const paused = await rt.pauseWork("maintenance window");
			expect(paused.ok, paused.message).toBe(true);
			expect(rt.isPaused).toBe(true);

			const dropped = await rt.settleWorktree(task.taskId, "drop", { force: true });
			expect(dropped.ok, dropped.message).toBe(true);

			// While paused, dropping the worktree must NOT dissolve the temporary pool or fire its member.
			const pausedTeam = loadTeam(rt.paths);
			expect(poolBy(pausedTeam, "dp_pause")).toBeDefined();
			expect(pausedTeam.members.twp).toBeDefined();

			// After resuming, deferred temporary release sweeps dissolve the pending temporary pool cleanly.
			rt.pool.runTask = async () => ({ status: "done", text: "done" });
			const resumed = await rt.resumeWork();
			expect(resumed.ok, resumed.message).toBe(true);
			releaseHold?.();
			const resumedTeam = loadTeam(rt.paths);
			expect(poolBy(resumedTeam, "dp_pause")).toBeUndefined();
			expect(resumedTeam.members.twp).toBeUndefined();
			await rt.settlePending(5_000);
			await rt.finishTask("boss", holdTask.taskId, { outcome: "done" });
		});
	});
});

describe("temp-pool-readonly-autoclose", () => {
	/**
	 * Regression (Wade audit Bug2): a temporary explorer/reviewer pool must auto-dissolve when the read-only workflow
	 * that used it auto-completes.
	 *
	 * The pool's durable hold (`autoReleasePending`) is marked by the workflow's close-out, but that sweep ran while the
	 * delivered task row / pending job still existed, so it skipped. The task is then auto-closed by the delivery or the
	 * turn-end path (row and pending job removed) and no later pool-settlement notification was triggered, leaving the
	 * pool `autoReleasePending: true` and its members on the roster forever.
	 */

	const dirs: string[] = [];
	const runtimes: StewardRuntime[] = [];

	afterEach(async () => {
		for (const rt of runtimes.splice(0)) {
			await rt.stopAndWait().catch(() => {});
		}
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function initGitRepo(prefix: string): string {
		const dir = freshTemplateRepo(prefix.replace(/^steward-/, "").replace(/-+$/, "") || "git", { branch: "master", files: { "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com", commitMessage: "initial" });
		dirs.push(dir);
		return dir;
	}

	async function waitFor(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error(`Timed out waiting for ${label}`);
	}

	interface PoolHarness {
		dir: string;
		rt: StewardRuntime;
		paths: ReturnType<typeof stewardPaths>;
		running: Set<string>;
		releaseTurn: (member: string) => void;
	}

	async function makePoolHarness(tag: string, role: "explorer" | "reviewer"): Promise<PoolHarness> {
		const dir = initGitRepo(`steward-temp-pool-${tag}-`);
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, idleCoalesceMs: 0, useConfigNotifyCoalesce: false });
		runtimes.push(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.releaseMemberDir = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		const running = new Set<string>();
		const gates = new Map<string, () => void>();
		rt.pool.runTask = async (member) => {
			running.add(member);
			await new Promise<void>((resolve) => gates.set(member, resolve));
			running.delete(member);
			return { status: "done", text: "done" };
		};
		const hireTool = createHireTool(() => rt);
		const poolName = role === "explorer" ? "probes" : "reviews";
		const memberName = role === "explorer" ? "exp1" : "rev1";
		const hired = await hireTool.execute(
			"h1",
			{
				pools: [
					{
						name: poolName,
						role,
						temporary: true,
						members: [{ name: memberName, codename: memberName === "exp1" ? "Exp1" : "Rev1" }],
					},
				],
			},
			undefined,
			undefined,
			{} as never,
		);
		expect(hired.isError, JSON.stringify(hired.content)).not.toBe(true);
		return { dir, rt, paths, running, releaseTurn: (member) => gates.get(member)?.() };
	}

	/** Assert the temporary pool is gone and its member released/archived with no leftover hold or recall. */
	function expectPoolDissolved(h: PoolHarness, poolName: string, memberName: string): void {
		const team = loadTeam(h.paths);
		expect(team.pools?.find((p) => p.name === poolName), "the temporary pool must auto-dissolve").toBeUndefined();
		expect(team.members[memberName], "the pooled member must be released from the roster").toBeUndefined();
		expect(team.archived?.[memberName], "the released member must be archived").toBeGreaterThan(0);
		expect(team.recalls ?? [], "temporary pool release must not leave a 30-min recall entry").toEqual([]);
		expect(JSON.stringify(team), "no autoReleasePending hold may remain on the team").not.toContain("autoReleasePending");
	}

	describe("temporary explorer/reviewer pool auto-dissolve after read-only workflow auto-complete", () => {
		it("executeTaskBody auto-close path: a single-node independent explorer workflow dissolves its temporary pool", async () => {
			const h = await makePoolHarness("explorer-turn-end", "explorer");
			const created = await h.rt.createWf("boss", {
				nodes: { s1: { target: "probes", goal: "Probe subsystem A", independent: true } },
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfIds![0]!;
			await waitFor(() => h.running.has("exp1"), 5_000, "exp1 running");
			const row = [...readTaskLedger(h.paths).values()].find((r) => r.pool === "probes");
			expect(row, "the explorer workflow task must be scheduled on the temporary pool").toBeDefined();
			const delivered = await h.rt.handleMemberRpc("exp1", {
				kind: "deliver",
				requestId: "del-explorer",
				generation: 1,
				taskId: row!.taskId,
				fields: { summary: "Finished probe" },
				body: "## Summary\n\nFinished probe",
				expectedVersion: 1,
			});
			expect(delivered.ok, delivered.text).toBe(true);
			await waitFor(
				() => readWorkflowHistory(h.paths).some((r) => r.id === wfId && r.status === "completed"),
				5_000,
				"explorer workflow archived as completed",
			);

			// The workflow pool hold was marked by the archive close-out, but its sweep could not dissolve while the task
			// row/pending job still existed. Ending the member turn auto-closes the task; the pool must dissolve now.
			h.releaseTurn("exp1");
			await waitFor(() => {
				const team = loadTeam(h.paths);
				return team.pools?.find((p) => p.name === "probes") === undefined && team.members.exp1 === undefined;
			}, 5_000, "temporary explorer pool dissolved and member released");
			expectPoolDissolved(h, "probes", "exp1");
			expect(readWorkflowLedger(h.paths).workflows[wfId], "the workflow row must stay archived").toBeUndefined();
		});

		it("submission delivery auto-close path: a concurrent read-only explorer ticket dissolves its temporary pool without waiting for a turn end", async () => {
			const h = await makePoolHarness("explorer-delivery-autoclose", "explorer");
			const created = await h.rt.createWf("boss", {
				nodes: { s1: { target: "probes", goal: "Probe subsystem B", independent: true } },
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfIds![0]!;
			await waitFor(() => h.running.has("exp1"), 5_000, "exp1 running");
			const row = [...readTaskLedger(h.paths).values()].find((r) => r.pool === "probes")!;
			// Simulate a concurrent ticket riding another task's turn: delivery auto-closes it immediately (no pending_review row).
			(h.rt as unknown as { concurrentTasks: Set<string> }).concurrentTasks.add(row.taskId);

			const delivered = await h.rt.handleMemberRpc("exp1", {
				kind: "deliver",
				requestId: "del-explorer-concurrent",
				generation: 1,
				taskId: row.taskId,
				fields: { summary: "Finished concurrent probe" },
				body: "## Summary\n\nFinished concurrent probe",
				expectedVersion: 1,
			});
			expect(delivered.ok, delivered.text).toBe(true);
			await waitFor(
				() => readWorkflowHistory(h.paths).some((r) => r.id === wfId && r.status === "completed"),
				5_000,
				"explorer workflow archived as completed",
			);
			// Keep the member turn open: the delivery auto-close path itself must settle the pool.
			await waitFor(
				() => {
					const team = loadTeam(h.paths);
					return team.pools?.find((p) => p.name === "probes") === undefined && team.members.exp1 === undefined;
				},
				5_000,
				"temporary explorer pool dissolved on delivery auto-close",
			);
			expectPoolDissolved(h, "probes", "exp1");
			h.releaseTurn("exp1");
		});

		it("a single-node read-only reviewer workflow also dissolves its temporary reviewer pool", async () => {
			const h = await makePoolHarness("reviewer-turn-end", "reviewer");
			const created = await h.rt.createWf("boss", {
				nodes: { r: { target: "reviews", goal: "Review app.ts", readOnly: true } },
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfIds![0]!;
			await waitFor(() => h.running.has("rev1"), 5_000, "rev1 running");
			const row = [...readTaskLedger(h.paths).values()].find((t) => t.pool === "reviews");
			expect(row, "the reviewer workflow task must be scheduled on the temporary pool").toBeDefined();
			const delivered = await h.rt.handleMemberRpc("rev1", {
				kind: "deliver",
				requestId: "del-reviewer",
				generation: 1,
				taskId: row!.taskId,
				fields: { summary: "LGTM", verdict: "pass" },
				body: "## Summary\n\nLGTM",
				expectedVersion: 1,
			});
			expect(delivered.ok, delivered.text).toBe(true);
			await waitFor(
				() => readWorkflowHistory(h.paths).some((r) => r.id === wfId && r.status === "completed"),
				5_000,
				"reviewer workflow archived as completed",
			);
			h.releaseTurn("rev1");
			await waitFor(() => {
				const team = loadTeam(h.paths);
				return team.pools?.find((p) => p.name === "reviews") === undefined && team.members.rev1 === undefined;
			}, 5_000, "temporary reviewer pool dissolved");
			expectPoolDissolved(h, "reviews", "rev1");
		});
	});
});

describe("recovery-temp-pool-release", () => {
	/**
	 * Regression (Xander audit wave 4 Finding F4): recovery auto-close of a delivered direct temporary-pool explorer task
	 * must invoke the same pool settle helper as the live auto-close paths.
	 *
	 * `reconcilePublishedRuns` auto-closed the recovered explorer row and only called `releaseTemporaryAfterTask`, which
	 * returns early for temporary-pool members (the pool lifecycle owns them): the pool was never marked
	 * `autoReleasePending` and never swept, so the temporary pool and its member stayed on the roster forever after a
	 * crash/exception between the deliver mutation and the live pool hook.
	 */

	const TASK_ID = "t-rec-temp-pool";
	const SESSION_ID = "sess-recovery-temp-pool";

	async function waitFor(predicate: () => boolean, timeoutMs = 8_000, label = "condition"): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error(`Timed out waiting for: ${label}`);
	}

	it("recovery auto-closes a delivered temporary explorer-pool task and auto-releases the pool/member", async () => {
		const fixture = freshProject("recovery-temp-pool-release");
		hireMembers(fixture.team, fixture.paths, [
			{ name: "e1", codename: "E1", role: "explorer", department: "", temporary: true },
		]);
		fixture.team.pools = [
			{
				name: "exp",
				role: "explorer",
				department: "",
				members: ["e1"],
				temporary: true,
				createdAt: new Date().toISOString(),
			},
		];
		alignPools(fixture.team);
		saveTeam(fixture.paths, fixture.team);

		// Publish-before-ledger crash window: the report is published newer than the run start while the row still holds
		// `reportedDone` + `run` (the crash happened after the deliver mutation and before the live pool hook).
		const startedAt = Date.now() - 5_000;
		const reportPath = `${fixture.paths.tasks}.exp-report`;
		writeFileSync(reportPath, "## Summary\n\nFound something", "utf8");
		const future = new Date(Date.now() + 2_000);
		utimesSync(reportPath, future, future);
		seedLedger(fixture.paths, [
			{
				taskId: TASK_ID,
				target: "e1",
				assigner: "boss",
				assignerLabel: "boss",
				state: "active",
				text: "Probe the subsystem directly",
				pool: "exp",
				reportedDone: true,
				lastReportText: "## Summary\n\nFound something",
				reportPath,
				deliverableVersion: 1,
				deliverablePath: reportPath,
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

		const rt = new StewardRuntime({ cwd: fixture.dir, sessionId: SESSION_ID, deliverToBoss: () => {}, onWarning: () => {} });
		stubPool(rt);
		try {
			rt.start();
			expect(rt.resumeTasks(), "the published report must not be re-dispatched").toBe(0);

			expect(readTaskLedger(fixture.paths).get(TASK_ID), "the recovered explorer row must be auto-closed").toBeUndefined();
			const history = readTaskHistory(fixture.paths).filter((row) => row.taskId === TASK_ID);
			expect(history, "the auto-close history must be recorded once").toHaveLength(1);
			expect(history[0]?.outcome).toBe("done");

			// The pool settle helper marks the deferred hold and sweeps: the temporary pool dissolves and releases its member.
			await waitFor(() => loadTeam(fixture.paths).members.e1 === undefined, 8_000, "temporary explorer released after recovery");
			const team = loadTeam(fixture.paths);
			expect(team.pools?.find((p) => p.name === "exp"), "the temporary pool must auto-dissolve").toBeUndefined();
			expect(team.archived?.e1, "the released member must be archived").toBeGreaterThan(0);
			expect(team.recalls ?? [], "temporary pool release must not leave a 30-min recall entry").toEqual([]);
			expect(JSON.stringify(team), "no autoReleasePending hold may remain").not.toContain("autoReleasePending");

			// A second recovery pass must not duplicate history or re-open the pool.
			expect(rt.resumeTasks()).toBe(0);
			expect(readTaskHistory(fixture.paths).filter((row) => row.taskId === TASK_ID)).toHaveLength(1);
			expect(loadTeam(fixture.paths).pools?.find((p) => p.name === "exp")).toBeUndefined();
		} finally {
			rt.stop();
		}
	});

	it("exposes orthogonal role/topology/lifecycle/context dimensions and temporary-pool release blockers across pool list, create, hire, and get_wf", async () => {
		const dir = freshTemplateRepo("steward-pool-observability-");
		const rt = new StewardRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		trackRuntime(rt);
		stubPool(rt);
		rt.start();

		// 1) Standing explorer pool created via `hire({ pools })` clearly displays `standing` + `reset per task` together.
		const hireTool = createHireTool(() => rt);
		const hireStanding = await hireTool.execute(
			"hire-standing-pool",
			{
				pools: [
					{
						name: "acceptance",
						role: "explorer",
						members: [
							{ name: "e1", codename: "Bea" },
							{ name: "e2", codename: "Cal" },
						],
					},
				],
			},
			undefined,
			undefined,
			{} as never,
		);
		const hireStandingText = (hireStanding.content[0] as { text: string }).text;
		expect(hireStanding.isError, hireStandingText).not.toBe(true);
		expect(hireStandingText).toContain("lifecycle: standing");
		expect(hireStandingText).toContain("context: reset per task");

		// 2) Standalone temporary explorer pool + a temporary department pool.
		const hireTemp = await rt.hire([
			{ name: "te1", codename: "Dex", role: "explorer", department: "", temporary: true },
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "tm1", codename: "Mira", role: "manager", department: "audit-tf", temporary: true },
			{ name: "tde1", codename: "Nora", role: "explorer", department: "audit-tf", temporary: true },
		]);
		expect(hireTemp.ok, hireTemp.message).toBe(true);

		const createdTempPool = await rt.handlePoolAction("boss", {
			action: "create",
			name: "blind-burst",
			role: "explorer",
			temporary: true,
			members: ["te1"],
		});
		expect(createdTempPool.ok, createdTempPool.message).toBe(true);
		expect(createdTempPool.message).toContain("lifecycle: temporary");
		expect(createdTempPool.message).toContain("context: reset per task");

		const createdTempDeptPool = await rt.handlePoolAction("tm1", {
			action: "create",
			name: "tf-probes",
			role: "explorer",
			temporary: true,
			members: ["tde1"],
		});
		expect(createdTempDeptPool.ok, createdTempDeptPool.message).toBe(true);

		// Before any workflow runs, standalone temporary pool is idle-reusable (not armed yet) and accepting work.
		const initialList = await rt.handlePoolAction("boss", { action: "list" });
		expect(initialList.ok).toBe(true);
		expect(initialList.message).toContain("- acceptance");
		expect(initialList.message).toContain("role: explorer · topology: pool (boss direct) · lifecycle: standing");
		expect(initialList.message).toContain("context: reset per task · accepting: yes · idle: 2/2 · queued: 0");
		expect(initialList.message).toContain("- blind-burst");
		expect(initialList.message).toContain("lifecycle: temporary");
		expect(initialList.message).toContain("idle-reusable");
		expect(initialList.message).toContain("held by: none (not armed yet; ready to reuse)");

		// Single-pool filter on `pool({ action: "list", name })` + cross-tier & missing guards.
		const single = await rt.handlePoolAction("boss", { action: "list", name: "acceptance" });
		expect(single.ok).toBe(true);
		expect(single.name).toBe("acceptance");
		expect(single.message).toContain("- acceptance");
		expect(single.message).not.toContain("- blind-burst");
		expect((await rt.handlePoolAction("boss", { action: "list", name: "tf-probes" })).ok).toBe(false);
		expect((await rt.handlePoolAction("boss", { action: "list", name: "ghost" })).ok).toBe(false);

		// Pool inside a temporary department explicitly states it follows the temporary department lifecycle.
		const deptList = await rt.handlePoolAction("tm1", { action: "list", name: "tf-probes" });
		expect(deptList.ok, deptList.message).toBe(true);
		expect(deptList.message).toContain('topology: pool (dept "audit-tf") · lifecycle: temporary');
		expect(deptList.message).toContain('follows temporary department "audit-tf"');

		// 3) Launch a live workflow referencing `blind-burst` -> `pool list` & `get_wf` (text + JSON) show exact live workflow reference and `accepting: yes`!
		const wfRes = await rt.createWf("boss", {
			name: "Held By Workflow",
			nodes: {
				fix: { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] },
				verify: { target: "blind-burst", goal: "Blind verify", independent: true },
			},
			edges: ["fix -> verify"],
		});
		expect(wfRes.ok, wfRes.message).toBe(true);
		const wfId = wfRes.wfId!;

		const heldList = await rt.handlePoolAction("boss", { action: "list", name: "blind-burst" });
		expect(heldList.ok).toBe(true);
		expect(heldList.message).toContain("accepting: yes");
		expect(heldList.message).toContain(`held by: 1 live workflow (${wfId})`);

		const bossOrgText = rt.getWfText("boss");
		expect(bossOrgText).toContain("pool:acceptance");
		expect(bossOrgText).toContain("standing · reset/task");
		expect(bossOrgText).toContain("pool:blind-burst[temp]");
		expect(bossOrgText).toContain("temporary · reset/task · accepting · held by 1 live wf");

		const bossJson = JSON.parse(rt.getWfText("boss", { format: "json" })) as {
			pools?: Array<{
				name: string;
				lifecycle: string;
				contextPolicy: string;
				acceptingWork: boolean;
				release?: {
					scope: string;
					armed: boolean;
					acceptingWork: boolean;
					liveWorkflowIds: string[];
					blockers: { liveWorkflows: number; queuedTasks: number; openTasks: number; unmergedWorktrees: number; runningBgTasks: number };
					condition: string;
				};
			}>;
		};
		const accPool = bossJson.pools?.find((p) => p.name === "acceptance");
		expect(accPool).toMatchObject({
			name: "acceptance",
			lifecycle: "standing",
			contextPolicy: "reset_per_task",
			acceptingWork: true,
		});
		expect(accPool?.release).toBeUndefined();

		const burstPool = bossJson.pools?.find((p) => p.name === "blind-burst");
		expect(burstPool).toMatchObject({
			name: "blind-burst",
			lifecycle: "temporary",
			contextPolicy: "reset_per_task",
			acceptingWork: true,
			release: {
				scope: "drain",
				armed: false,
				acceptingWork: true,
				liveWorkflowIds: [wfId],
				blockers: {
					liveWorkflows: 1,
					queuedTasks: 0,
					openTasks: 0,
					unmergedWorktrees: 0,
					runningBgTasks: 0,
				},
			},
		});

		await rt.finishWf("boss", { wfId, outcome: "cancelled" });
	});
});
