/**
 * Regression (Wade audit Bug2): a temporary explorer/reviewer pool must auto-dissolve when the read-only workflow
 * that used it auto-completes.
 *
 * The pool's durable hold (`autoReleasePending`) is marked by the workflow's close-out, but that sweep ran while the
 * delivered task row / pending job still existed, so it skipped. The task is then auto-closed by the delivery or the
 * turn-end path (row and pending job removed) and no later pool-settlement notification was triggered, leaving the
 * pool `autoReleasePending: true` and its members on the roster forever.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, loadTeam } from "../../src/team/team.ts";
import { createHireTool } from "../../src/tools/boss/hire.ts";
import { readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";

const dirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(async () => {
	for (const rt of runtimes.splice(0)) {
		await rt.stopAndWait().catch(() => {});
	}
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	git(dir, ["init", "-b", "master"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
	git(dir, ["add", "."]);
	git(dir, ["commit", "-m", "initial"]);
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
