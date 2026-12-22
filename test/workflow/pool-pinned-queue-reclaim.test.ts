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
