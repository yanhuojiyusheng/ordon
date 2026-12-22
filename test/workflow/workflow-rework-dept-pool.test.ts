import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { alignPools } from "../../src/team/pool.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(prefix: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), prefix)));
	git(dir, ["init", "-b", "master"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
	git(dir, ["add", "."]);
	git(dir, ["commit", "-m", "init"]);
	return dir;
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
	const paths = stewardPaths(dir);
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
		const h = makeHarness("steward-wf-rework-pool-");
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
		expect(blockedSkip.message).toContain("overrideManager: true");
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
		const h = makeHarness("steward-wf-update-dept-pool-");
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
