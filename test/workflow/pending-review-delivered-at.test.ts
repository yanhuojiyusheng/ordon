import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { buildCapacityFooter, type CapacityTaskView, TAIL_ACCEPT_WAIT_MS, TAIL_LONG_TASK_MS } from "../../src/workflow/capacity.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { stewardPaths } from "../../src/project/paths.ts";

const tmpDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(async () => {
	while (runtimes.length > 0) {
		const rt = runtimes.pop()!;
		try {
			await rt.stopAndWait();
		} catch {
			// Ignore teardown errors.
		}
	}
	for (const dir of tmpDirs.splice(0)) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Ignore cleanup errors.
		}
	}
});

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, 15));
	}
	throw new Error("Timed out waiting for condition");
}

it("settle without deliver/report(done) stamps deliveredAt when entering pending_review (success and error branches)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pending-review-delivered-at-"));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-pending-review-delivered-at",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.runTask = async (name) =>
		name === "w2" ? { status: "failed", text: "", error: "boom" } : { status: "done", text: "plain final reply" };
	rt.start();

	const okTask = await rt.createTask("w1", "Finish with a plain text reply", undefined, undefined, { readOnly: true });
	const failedTask = await rt.createTask("w2", "Fail without delivering", undefined, undefined, { readOnly: true });
	await waitFor(() => {
		const ledger = readTaskLedger(paths);
		return (
			ledger.get(okTask.taskId)?.state === "pending_review" &&
			ledger.get(failedTask.taskId)?.state === "pending_review"
		);
	});

	const ledger = readTaskLedger(paths);
	const okRow = ledger.get(okTask.taskId)!;
	const failedRow = ledger.get(failedTask.taskId)!;

	// Success branch: active -> pending_review without deliver must still stamp deliveredAt.
	expect(okRow.reportedDone).not.toBe(true);
	expect(okRow.deliveredAt).toBeDefined();
	expect(okRow.deliveredAt!).toBeGreaterThanOrEqual(okRow.startedAt ?? okRow.createdAt);

	// Error branch: same guarantee.
	expect(failedRow.deliveredAt).toBeDefined();
	expect(failedRow.deliveredAt!).toBeGreaterThanOrEqual(failedRow.startedAt ?? failedRow.createdAt);

	// Timeline now renders `delivered … ago` for the plain-text round.
	expect(rt.getTaskText({ taskId: okTask.taskId })).toContain("delivered ");

	// Tail-alert must anchor on deliveredAt + 10m (TAIL_ACCEPT_WAIT_MS), not startedAt + 15m (TAIL_LONG_TASK_MS).
	expect(TAIL_LONG_TASK_MS).toBeGreaterThan(TAIL_ACCEPT_WAIT_MS);
	const now = Date.now();
	const view = (deliveredAt: number | undefined): CapacityTaskView => ({
		taskId: okRow.taskId,
		target: "w1",
		assigner: "boss",
		state: "pending_review",
		createdAt: now - 21 * 60_000,
		// A 20-minute task whose turn ended right now: old fallback fired instantly against this startedAt.
		startedAt: now - 20 * 60_000,
		...(deliveredAt !== undefined ? { deliveredAt } : {}),
	});
	const currentTeam = rt.reload();

	// Real deliveredAt (~now) with a 20m-old startedAt: no alert yet.
	expect(buildCapacityFooter({ owner: "boss", team: currentTeam, tasks: [view(okRow.deliveredAt)], now })).not.toContain(
		"[Tail-alert]",
	);

	// Reproduction of the old missing-deliveredAt behavior: fails immediately with `elapsed 20m`.
	const legacyFooter = buildCapacityFooter({ owner: "boss", team: currentTeam, tasks: [view(undefined)], now });
	expect(legacyFooter).toContain("[Tail-alert]");
	expect(legacyFooter).toContain("elapsed 20m");

	// Just under 10m since delivery: still quiet despite the 20m startedAt.
	expect(
		buildCapacityFooter({
			owner: "boss",
			team: currentTeam,
			tasks: [view(now - TAIL_ACCEPT_WAIT_MS + 30_000)],
			now,
		}),
	).not.toContain("[Tail-alert]");

	// Past 10m since delivery: fires with awaiting-acceptance wording instead of `elapsed …`.
	const overdue = buildCapacityFooter({
		owner: "boss",
		team: currentTeam,
		tasks: [view(now - TAIL_ACCEPT_WAIT_MS - 5_000)],
		now,
	});
	expect(overdue).toContain(`[Tail-alert] ${okRow.taskId} awaits your acceptance (awaiting acceptance 10m`);
	expect(overdue).not.toContain("elapsed");
});
