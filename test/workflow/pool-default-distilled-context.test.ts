import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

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
