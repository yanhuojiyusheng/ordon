import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { normalizeDispatchSpecLenient } from "../../src/workflow/task-deps.js";
import { newPendingTaskForHost } from "../../src/workflow/tasks/dispatch.js";
import { createWorktree } from "../../src/workflow/worktree.js";

const tempDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(async () => {
	while (runtimes.length) {
		try {
			await runtimes.pop()!.stop();
		} catch {
			// Best-effort cleanup.
		}
	}
	while (tempDirs.length) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "steward-isolate-false-guard-"));
	tempDirs.push(dir);
	git(dir, ["init", "-b", "master"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	writeFileSync(join(dir, "README.md"), "# base\n");
	git(dir, ["add", "."]);
	git(dir, ["commit", "-m", "init"]);
	return dir;
}

function makeStubbedRuntime(dir: string) {
	const rt = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => true,
		idleCoalesceMs: 0,
	});
	runtimes.push(rt);
	const running = new Set<string>();
	const resolvers = new Map<string, (res: { status: "done" | "failed"; text: string }) => void>();
	const pool = rt.pool as unknown as {
		say: (m: string, t: string) => Promise<void>;
		insert: (m: string, t: string) => Promise<string>;
		setMemberDir: (m: string, d: string) => Promise<void>;
		releaseMemberDir: (m: string) => Promise<void>;
		runTask: (
			m: string,
			_text: string,
			_timeoutMs?: number,
			signal?: AbortSignal,
		) => Promise<{ status: "done" | "failed"; text: string }>;
	};
	pool.say = async () => {};
	pool.insert = async () => "";
	pool.setMemberDir = async () => {};
	pool.releaseMemberDir = async () => {};
	pool.runTask = async (member, _text, _timeoutMs, signal) => {
		running.add(member);
		return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
			let settled = false;
			const finish = (res: { status: "done" | "failed"; text: string }) => {
				if (settled) return;
				settled = true;
				running.delete(member);
				resolvers.delete(member);
				resolve(res);
			};
			resolvers.set(member, finish);
			if (signal?.aborted) {
				finish({ status: "failed", text: "aborted" });
				return;
			}
			signal?.addEventListener("abort", () => finish({ status: "failed", text: "aborted" }), { once: true });
		});
	};
	const completeRun = (member: string) => {
		resolvers.get(member)?.({ status: "done", text: "done" });
	};
	return { rt, running, completeRun };
}

async function waitFor(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error("Timed out waiting for condition");
}

describe("P0 isolate:false orphan worktree guard & settlement invariant", () => {
	it("Layer 1: refuses unsafe isolate:false for parallel writable batches, pool targets, department members, active worktrees, and rework on existing wf worktrees", async () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", role: "worker", department: "" },
			{ name: "w2", role: "worker", department: "" },
			{ name: "p1", role: "worker", department: "" },
			{ name: "m1", role: "manager", department: "eng" },
			{ name: "dw1", role: "worker", department: "eng" },
		]);
		team.pools = [
			{
				name: "builders",
				role: "worker",
				department: "",
				members: ["p1"],
				createdAt: new Date().toISOString(),
			},
		];
		team.members.p1!.pool = "builders";
		saveTeam(paths, team);

		const { rt, running, completeRun } = makeStubbedRuntime(dir);
		rt.ensureDepartmentWorktree("eng", { owner: "m1", assigner: "boss" });

		// 1) Parallel writable batch with isolate: false -> REFUSED
		const parallelBad = await rt.createWf("boss", {
			nodes: {
				a: { target: "w1", goal: "Task A", isolate: false },
				b: { target: "w2", goal: "Task B", isolate: false },
			},
		});
		expect(parallelBad.ok).toBe(false);
		expect(parallelBad.message).toMatch(/multiple parallel writable workflows/i);

		// 2) Worker pool target with isolate: false -> REFUSED
		const poolBad = await rt.createWf("boss", {
			target: "builders",
			goal: "Pool task",
			isolate: false,
		});
		expect(poolBad.ok).toBe(false);
		expect(poolBad.message).toMatch(/pool target/i);

		// 3) Department-isolated worker with isolate: false -> REFUSED
		const deptBad = await rt.createWf("m1", {
			target: "dw1",
			goal: "Dept write task",
			isolate: false,
		});
		expect(deptBad.ok).toBe(false);
		expect(deptBad.message).toMatch(/department member/i);

		// 4) Normal default (omitting isolate) on parallel writable batch -> allocates wf-* worktrees cleanly
		const parallelGood = await rt.createWf("boss", {
			nodes: {
				a: { target: "w1", goal: "Task A" },
				b: { target: "w2", goal: "Task B" },
			},
		});
		expect(parallelGood.ok, parallelGood.message).toBe(true);
		expect(parallelGood.wfIds).toHaveLength(2);
		await waitFor(() => running.has("w1") && running.has("w2"));

		// Verify worktrees are wf-* pipeline worktrees, NOT orphan t-* step worktrees
		const wts = rt.worktreeList().filter((w) => w.kind !== "department");
		expect(wts.map((w) => w.taskId).sort()).toEqual([...parallelGood.wfIds!].sort());

		// 5) Launching a single isolate:false workflow while active isolated worktrees exist -> REFUSED
		const concurrentBad = await rt.createWf("boss", {
			target: "p1",
			goal: "Sneak root write",
			isolate: false,
		});
		expect(concurrentBad.ok).toBe(false);
		expect(concurrentBad.message).toMatch(/active isolated worktree/i);

		// 6) Reworking an existing workflow that already owns a wf-* worktree with isolate:false -> REFUSED
		const [wfA, wfB] = parallelGood.wfIds!;
		expect((await rt.finishWf("boss", { wfId: wfB!, outcome: "cancelled" })).ok).toBe(true);
		const wfARec = readWorkflowLedger(paths).workflows[wfA!]!;
		const stepATaskId = wfARec.nodes.a!.taskId!;
		const w1Member = rt.reload().members.w1!;
		const delivA = (
			rt as unknown as {
				delivery: {
					deliverDeliverable: (
						m: typeof w1Member,
						ev: {
							kind: "deliver";
							generation: number;
							taskId: string;
							expectedVersion: number;
							fields: { summary: string };
						},
					) => { ok: boolean; text?: string };
				};
			}
		).delivery.deliverDeliverable(w1Member, {
			kind: "deliver",
			generation: w1Member.generation ?? 1,
			taskId: stepATaskId,
			expectedVersion: 1,
			fields: { summary: "Round 1 done" },
		});
		expect(delivA.ok, delivA.text).toBe(true);
		completeRun("w1");
		await waitFor(() => readWorkflowLedger(paths).workflows[wfA!]?.status === "awaiting_settlement");

		const reworkBad = await rt.createWf("boss", {
			wfId: wfA!,
			target: "w1",
			goal: "Rework without isolation",
			isolate: false,
		});
		expect(reworkBad.ok).toBe(false);
		expect(reworkBad.message).toMatch(/already owns pipeline worktree/i);

		// Clean up remaining workflow
		expect((await rt.finishWf("boss", { wfId: wfA!, outcome: "cancelled" })).ok).toBe(true);
	});

	it("Layer 2: preserves explicit isolate:false in pending tasks & dispatchSpec without swallowing false to undefined", () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const { rt } = makeStubbedRuntime(dir);
		const host = (rt as unknown as { host: Parameters<typeof newPendingTaskForHost>[0] }).host;

		const pendingFalse = newPendingTaskForHost(host, "w1", "Edit directly", undefined, "boss", false);
		expect(pendingFalse.isolate).toBe(false);

		const pendingTrue = newPendingTaskForHost(host, "w1", "Edit isolated", undefined, "boss", true);
		expect(pendingTrue.isolate).toBe(true);

		expect(normalizeDispatchSpecLenient({ isolate: false })?.isolate).toBe(false);
		expect(normalizeDispatchSpecLenient({ isolate: true })?.isolate).toBe(true);
		expect(normalizeDispatchSpecLenient({})?.isolate).toBeUndefined();
	});

	it("Layer 3: defensive settlement invariant refuses to auto-archive a workflow if a step unexpectedly holds a live worktree", async () => {
		const dir = initRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const { rt, running, completeRun } = makeStubbedRuntime(dir);
		// Launch a single isolate:false workflow (no wf.worktreeId initially).
		const created = await rt.createWf("boss", {
			nodes: { work: { target: "w1", goal: "Direct write", isolate: false } },
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitFor(() => running.has("w1"));

		const liveWf = readWorkflowLedger(paths).workflows[wfId]!;
		expect(liveWf.worktreeId).toBeUndefined();
		const stepTaskId = liveWf.nodes.work!.taskId!;

		// Simulate an unexpected step-level worktree existing on disk for that step taskId (e.g. legacy/recovery state).
		const orphanWt = createWorktree({ root: dir, taskId: stepTaskId, owner: "w1" });
		writeFileSync(join(orphanWt.path, "orphan-output.txt"), "precious work\n");
		git(orphanWt.path, ["add", "."]);
		git(orphanWt.path, ["commit", "-m", "step work"]);

		// Deliver the step task -> defensive invariant MUST keep workflow in awaiting_settlement and bind worktreeId,
		// NEVER auto-archive as completed and strand the worktree!
		const sender = rt.reload().members.w1!;
		const delivered = (
			rt as unknown as {
				delivery: {
					deliverDeliverable: (
						m: typeof sender,
						ev: {
							kind: "deliver";
							generation: number;
							taskId: string;
							expectedVersion: number;
							fields: { summary: string };
						},
					) => { ok: boolean; text?: string };
				};
			}
		).delivery.deliverDeliverable(sender, {
			kind: "deliver",
			generation: sender.generation ?? 1,
			taskId: stepTaskId,
			expectedVersion: 1,
			fields: { summary: "Completed work" },
		});
		expect(delivered.ok, delivered.text).toBe(true);
		completeRun("w1");

		await waitFor(
			() => !running.has("w1") && readWorkflowLedger(paths).workflows[wfId]?.status === "awaiting_settlement",
		);
		const afterWf = readWorkflowLedger(paths).workflows[wfId]!;
		expect(afterWf.status).toBe("awaiting_settlement");
		expect(afterWf.worktreeId).toBe(stepTaskId);
		expect(readWorkflowHistory(paths).some((h) => h.id === wfId)).toBe(false);

		// Boss can now cleanly merge & settle via finish_wf({ wfId, merge: true })!
		const settled = await rt.finishWf("boss", { wfId, merge: true, summary: "Merged cleanly" });
		expect(settled.ok, settled.message).toBe(true);
		expect(rt.worktreeOf(stepTaskId)).toBeUndefined();
		expect(existsSync(join(dir, "orphan-output.txt"))).toBe(true);
		expect(readWorkflowHistory(paths).some((h) => h.id === wfId && h.status === "completed")).toBe(true);
	});
});
