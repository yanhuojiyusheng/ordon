/**
 * R3 regression: `run` nodes of a write / manager pipeline must execute inside the pipeline's own
 * worktree instead of the repository root or the department main-branch worktree.
 *
 * Covers:
 * - manager with an existing department worktree + run-only workflow;
 * - manager gate -> write;
 * - boss gate -> write;
 * - parallel gate + write.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import {
	ensureDirs,
	hireMembers,
	loadTeam,
	saveTeam,
} from "../../src/team/team.ts";
import { readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

async function waitFor(
	predicate: () => boolean,
	timeoutMs = 10_000,
	label = "condition",
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

/** Gate command that records the directory it really executed in as `gate.pwd` in that directory. */
const RECORD_CWD = `printf '%s' "$PWD" > gate.pwd`;

interface Harness {
	dir: string;
	paths: ReturnType<typeof stewardPaths>;
	rt: StewardRuntime;
	gates: Map<
		string,
		(outcome: { status: "done" | "failed"; text: string }) => void
	>;
	waitForMemberRunning: (memberName: string) => Promise<void>;
}

function makeHarness(prefix: string): Harness {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), prefix)));
	const gitArgs = (args: string[]) => git(dir, args);
	gitArgs(["init", "-b", "master"]);
	gitArgs(["config", "user.email", "test@example.com"]);
	gitArgs(["config", "user.name", "Test"]);
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
	writeFileSync(join(dir, "b.ts"), "export const b = 1;\n", "utf8");
	gitArgs(["add", "."]);
	gitArgs(["commit", "-m", "init"]);

	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Lin", role: "manager", department: "dev" },
		{ name: "w1", codename: "Ada", role: "worker", department: "dev" },
	]);
	saveTeam(paths, team);

	const gates = new Map<
		string,
		(outcome: { status: "done" | "failed"; text: string }) => void
	>();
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
	rt.pool.resetExplorerContext = async () => ({
		ok: true,
		chars: 0,
		fellBack: false,
		skipped: true,
	});
	rt.pool.resetMemberContext = async () => ({
		ok: true,
		mode: "fresh",
		chars: 0,
		skipped: true,
	});
	rt.pool.runTask = async (
		member: string,
		_prompt: string,
		_timeoutMs?: number,
		signal?: AbortSignal,
	) => {
		return await new Promise<{ status: "done" | "failed"; text: string }>(
			(resolve) => {
				const gate = (outcome: { status: "done" | "failed"; text: string }) => {
					if (gates.get(member) === gate) gates.delete(member);
					resolve(outcome);
				};
				gates.set(member, gate);
				const onAbort = () => gate({ status: "failed", text: "aborted" });
				if (signal?.aborted) onAbort();
				else signal?.addEventListener("abort", onAbort, { once: true });
			},
		);
	};

	const waitForMemberRunning = (memberName: string) =>
		waitFor(
			() => gates.has(memberName),
			10_000,
			`member ${memberName} running`,
		);

	return { dir, paths, rt, gates, waitForMemberRunning };
}

describe("run nodes execute inside the pipeline worktree for write pipelines", () => {
	it("manager with an existing department worktree runs a run-only workflow in its own pipeline worktree", async () => {
		const h = makeHarness("steward-run-wt-manager-dept-");
		const dept = h.rt.ensureDepartmentWorktree("dev", {
			owner: "m1",
			assigner: "m1",
		});
		expect(dept.ok, dept.ok ? "" : dept.message).toBe(true);
		if (!dept.ok) return;
		const deptPath = dept.record.path;

		const created = await h.rt.createWf("m1", {
			nodes: { gate: { run: [RECORD_CWD] } },
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitFor(
			() =>
				readWorkflowLedger(h.paths).workflows[wfId]?.nodes.gate?.state ===
				"passed",
			15_000,
			"manager run-only gate passed",
		);

		const ledgerWf = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(ledgerWf.worktreeId).toBe(wfId);
		const wt = h.rt.worktreeOf(wfId);
		expect(wt).toBeTruthy();
		expect(wt!.path).not.toBe(deptPath);
		expect(existsSync(join(wt!.path, "gate.pwd"))).toBe(true);
		expect(readFileSync(join(wt!.path, "gate.pwd"), "utf8")).toBe(wt!.path);
		expect(existsSync(join(deptPath, "gate.pwd"))).toBe(false);
		expect(existsSync(join(h.dir, "gate.pwd"))).toBe(false);
		expect(
			(await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok,
		).toBe(true);
	});

	it("manager gate -> write runs the gate inside the pipeline worktree shared with the write step", async () => {
		const h = makeHarness("steward-run-wt-manager-gate-write-");
		const dept = h.rt.ensureDepartmentWorktree("dev", {
			owner: "m1",
			assigner: "m1",
		});
		expect(dept.ok, dept.ok ? "" : dept.message).toBe(true);
		if (!dept.ok) return;
		const deptPath = dept.record.path;

		const created = await h.rt.createWf("m1", {
			nodes: {
				gate: { run: [RECORD_CWD] },
				write: { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] },
			},
			edges: [{ from: "gate", to: "write", when: "pass" }],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");
		const ledgerWf = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(ledgerWf.nodes.gate!.state).toBe("passed");
		expect(ledgerWf.worktreeId).toBe(wfId);
		const wt = h.rt.worktreeOf(wfId);
		expect(wt).toBeTruthy();
		expect(wt!.path).not.toBe(deptPath);
		expect(readFileSync(join(wt!.path, "gate.pwd"), "utf8")).toBe(wt!.path);
		expect(existsSync(join(deptPath, "gate.pwd"))).toBe(false);
		expect(existsSync(join(h.dir, "gate.pwd"))).toBe(false);
		const writeTaskId = ledgerWf.nodes.write!.taskId!;
		expect(h.rt.assignedTasks.get(writeTaskId)?.worktreeId).toBe(wfId);
		expect(
			(await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok,
		).toBe(true);
	});

	it("boss gate -> write runs the gate inside the pipeline worktree instead of the repository root", async () => {
		const h = makeHarness("steward-run-wt-boss-gate-write-");
		const created = await h.rt.createWf("boss", {
			overrideManager: true,
			nodes: {
				gate: { run: [RECORD_CWD] },
				write: { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] },
			},
			edges: [{ from: "gate", to: "write", when: "pass" }],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");
		const ledgerWf = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(ledgerWf.nodes.gate!.state).toBe("passed");
		expect(ledgerWf.worktreeId).toBe(wfId);
		const wt = h.rt.worktreeOf(wfId);
		expect(wt).toBeTruthy();
		expect(readFileSync(join(wt!.path, "gate.pwd"), "utf8")).toBe(wt!.path);
		expect(existsSync(join(h.dir, "gate.pwd"))).toBe(false);
		expect(
			h.rt.assignedTasks.get(ledgerWf.nodes.write!.taskId!)?.worktreeId,
		).toBe(wfId);
		expect(
			(await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok,
		).toBe(true);
	});

	it("parallel gate + write allocates the pipeline worktree before launching runs and shares it with the write step", async () => {
		const h = makeHarness("steward-run-wt-parallel-");
		const created = await h.rt.createWf("boss", {
			overrideManager: true,
			nodes: {
				gate: { run: [RECORD_CWD] },
				write: { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] },
				finish: { run: ["true"] },
			},
			edges: [
				{ from: "gate", to: "finish", when: "pass" },
				{ from: "write", to: "finish", when: "always" },
			],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");
		await waitFor(
			() =>
				readWorkflowLedger(h.paths).workflows[wfId]?.nodes.gate?.state ===
				"passed",
			15_000,
			"parallel gate passed",
		);
		const ledgerWf = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(ledgerWf.nodes.write!.state).toBe("running");
		expect(ledgerWf.worktreeId).toBe(wfId);
		const wt = h.rt.worktreeOf(wfId);
		expect(wt).toBeTruthy();
		expect(readFileSync(join(wt!.path, "gate.pwd"), "utf8")).toBe(wt!.path);
		expect(existsSync(join(h.dir, "gate.pwd"))).toBe(false);
		expect(
			h.rt.assignedTasks.get(ledgerWf.nodes.write!.taskId!)?.worktreeId,
		).toBe(wfId);
		expect(
			(await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok,
		).toBe(true);
	});

	it("department manager write -> { run } -> fail loop executes verify gate immediately after writer deliver() without deliveredFrozen false-block", async () => {
		const h = makeHarness("steward-run-dept-fix-verify-");
		const deptInit = h.rt.ensureDepartmentWorktree("dev");
		expect(deptInit.ok, deptInit.message).toBe(true);

		const created = await h.rt.createWf("m1", {
			name: "dept fix-verify loop",
			nodes: {
				fix: { target: "w1", goal: "Fix a.ts so it exports fixed", writeScope: ["a.ts"] },
				verify: {
					run: [
						`node -e "const fs = require('fs'); if (!fs.readFileSync('a.ts', 'utf8').includes('fixed')) process.exit(1)"`,
					],
				},
			},
			edges: [
				{ from: "fix", to: "verify" },
				{ from: "verify", to: "fix", when: "fail", max: 2 },
			],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;

		const deliverMidTurn = async (taskId: string, summary: string, expectedVersion: number) => {
			// Deliver while w1's turn is still open (`h.gates.has("w1")`) so `t-fix` sits in `pending_review`
			// when `onWorkflowTaskDelivered` synchronously launches the downstream `{ run }` gate!
			const res = await h.rt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: `req-${taskId}-v${expectedVersion}`,
				generation: 1,
				taskId,
				expectedVersion,
				fields: { summary },
				body: `## Summary\n\n${summary}`,
			});
			expect(res.ok, res.text).toBe(true);
		};

		// Round 1: w1 delivers an incomplete fix -> verify runs (not blocked by deliveredFrozen!), fails, and loops back to fix.
		await h.waitForMemberRunning("w1");
		const wt = h.rt.worktreeOf(wfId)!;
		expect(wt).toBeTruthy();
		const task1 = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.fix!.taskId!;
		writeFileSync(join(wt.path, "a.ts"), "export const a = 'still-broken';\n", "utf8");
		await deliverMidTurn(task1, "Attempt 1", 1);

		// Wait until verify actually ran and triggered the fail->fix loop (must NOT block with deliveredFrozen).
		await waitFor(() => {
			const wf = readWorkflowLedger(h.paths).workflows[wfId];
			return Boolean(wf && wf.status !== "blocked" && (wf.nodes.fix?.activations ?? 0) >= 2);
		}, 15_000, "verify failed and looped back to fix");

		const wfAfterFail = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(wfAfterFail.status).toBe("running");
		expect(wfAfterFail.nodes.verify?.blockReason).toBeUndefined();

		// Let round-1 turn exit so round-2 fix starts running on w1.
		h.gates.get("w1")?.({ status: "done", text: "Attempt 1" });
		await waitFor(() => {
			const wf = readWorkflowLedger(h.paths).workflows[wfId];
			return Boolean(wf?.nodes.fix?.taskId && wf.nodes.fix.taskId !== task1 && h.gates.has("w1"));
		}, 15_000, "round 2 fix running on w1");

		// Round 2: w1 writes the real fix and delivers mid-turn -> verify runs cleanly and passes -> awaiting_settlement.
		const task2 = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.fix!.taskId!;
		writeFileSync(join(wt.path, "a.ts"), "export const a = 'fixed';\n", "utf8");
		await deliverMidTurn(task2, "Attempt 2 fixed", 1);

		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement",
			15_000,
			"workflow awaiting_settlement after verify pass",
		);
		h.gates.get("w1")?.({ status: "done", text: "Attempt 2 fixed" });

		const finalWf = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(finalWf.nodes.verify?.state).toBe("passed");
		expect(finalWf.nodes.verify?.blockReason).toBeUndefined();

		expect(
			(await h.rt.finishWf("m1", { wfId, outcome: "cancelled" })).ok,
		).toBe(true);
	});
});
