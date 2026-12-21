import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createHireTool } from "../../src/tools/boss/hire.ts";
import { readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";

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

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tmpDirs.push(dir);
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
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

describe("explorer homogeneous member pools", () => {
	it("supports creating temporary explorer pools, parallel + queued independent clean-room workflows, and read-only auto-completion", async () => {
		const dir = initGitRepo("steward-explorer-pool-");
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true });
		runtimes.push(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.releaseMemberDir = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });

		const gates = new Map<string, () => void>();
		const runningMembers = new Set<string>();
		rt.pool.runTask = async (member) => {
			runningMembers.add(member);
			await new Promise<void>((resolve) => {
				gates.set(member, resolve);
			});
			runningMembers.delete(member);
			return { status: "done", text: "done" };
		};

		const hireTool = createHireTool(() => rt);
		const createdPool = await hireTool.execute(
			"h1",
			{
				pools: [
					{
						name: "probes",
						role: "explorer",
						temporary: true,
						members: [
							{ name: "exp1", codename: "Exp1" },
							{ name: "exp2", codename: "Exp2" },
						],
					},
				],
			},
			undefined,
			undefined,
			{} as never,
		);
		expect(createdPool.isError, JSON.stringify(createdPool.content)).not.toBe(true);
		const diskTeam = loadTeam(paths);
		const probesPool = diskTeam.pools?.find((p) => p.name === "probes");
		expect(probesPool?.role).toBe("explorer");
		expect(probesPool?.members).toEqual(["exp1", "exp2"]);
		expect(diskTeam.members.exp1?.role).toBe("explorer");
		expect(diskTeam.members.exp2?.role).toBe("explorer");

		// Root task so independent clean-room probes inherit it
		const root = await rt.createWf("boss", { target: "boss", goal: "Audit subsystem boundaries" });
		expect(root.ok, root.message).toBe(true);

		// Dispatch 3 parallel independent clean-room probes to the 2-member explorer pool (2 active + 1 queued)
		const created = await rt.createWf("boss", {
			nodes: {
				s1: { target: "probes", goal: "Probe subsystem A", independent: true },
				s2: { target: "probes", goal: "Probe subsystem B", independent: true },
				s3: { target: "probes", goal: "Probe subsystem C", independent: true },
			},
		});
		expect(created.ok, created.message).toBe(true);
		expect(created.wfIds?.length).toBe(3);

		await waitFor(() => runningMembers.size === 2, 5_000, "2 explorers running in parallel");
		const ledger = readTaskLedger(paths);
		const poolRows = [...ledger.values()].filter((r) => r.pool === "probes");
		expect(poolRows.length).toBe(3);
		for (const row of poolRows) {
			expect(row.readOnly).toBe(true);
			expect(row.independent).toBe(true);
		}
		const queuedRow = poolRows.find((r) => r.waitingPool === true);
		expect(queuedRow).toBeDefined();

		// Deliver the first two probes -> third probe automatically claims an idle explorer and finishes cleanly
		const activeRows = poolRows.filter((r) => r.waitingPool !== true);
		for (const row of activeRows) {
			const res = await rt.handleMemberRpc(row.target, {
				kind: "deliver",
				requestId: `del-${row.taskId}`,
				generation: 1,
				taskId: row.taskId,
				fields: { summary: `Finished ${row.taskId}` },
				body: `## Summary\n\nFinished ${row.taskId}`,
				expectedVersion: 1,
			});
			expect(res.ok, res.text).toBe(true);
			gates.get(row.target)?.();
		}

		// Queued 3rd task claims an idle explorer
		await waitFor(() => {
			const live = readTaskLedger(paths).get(queuedRow!.taskId);
			return Boolean(live && live.waitingPool !== true && live.state === "active");
		}, 5_000, "queued 3rd explorer task claimed");
		const claimed3 = readTaskLedger(paths).get(queuedRow!.taskId)!;
		expect(["exp1", "exp2"]).toContain(claimed3.target);
		expect(claimed3.independent).toBe(true);

		const del3 = await rt.handleMemberRpc(claimed3.target, {
			kind: "deliver",
			requestId: `del-${claimed3.taskId}`,
			generation: 1,
			taskId: claimed3.taskId,
			fields: { summary: "Finished 3rd probe" },
			body: "## Summary\n\nFinished 3rd probe",
			expectedVersion: 1,
		});
		expect(del3.ok, del3.text).toBe(true);
		gates.get(claimed3.target)?.();

		await waitFor(
			() => created.wfIds!.every((id) => readWorkflowHistory(paths).some((h) => h.id === id && h.status === "completed")),
			5_000,
			"all 3 explorer workflows auto-completed",
		);
		expect(Object.keys(readWorkflowLedger(paths).workflows)).toHaveLength(0);
	});
});
