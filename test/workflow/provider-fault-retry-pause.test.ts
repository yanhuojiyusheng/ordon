import { rmSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ordonPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import {
	classifyBossFault,
	classifyProviderApiFault,
	DEFAULT_PROVIDER_RETRY_DELAYS_MS,
} from "../../src/workflow/boss-fault.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";

async function waitUntil(pred: () => boolean, timeoutMs = 4_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!pred()) {
		if (Date.now() >= deadline) throw new Error("waitUntil timed out");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe("provider API fault 3-retry backoff and team-wide auto-pause / resume", () => {
	it("classifies 402 insufficient_balance as auth_quota and excludes local task timeouts & context overflow", () => {
		const err402 = '402: {"code":null,"message":"Open Design: [code=insufficient_balance] This workspace needs its first API wallet recharge"}';
		expect(classifyBossFault(err402).kind).toBe("auth_quota");
		expect(classifyProviderApiFault({ status: "failed", error: err402 })?.kind).toBe("auth_quota");
		expect(DEFAULT_PROVIDER_RETRY_DELAYS_MS).toEqual([2_000, 4_000, 8_000]);

		// Local Ordon timeouts, crashes, and context overflow are NOT provider retry faults.
		expect(
			classifyProviderApiFault({
				status: "failed",
				error: "idle timeout after 900s",
				timeoutContext: { kind: "idle", limitSec: 900, inTool: false },
			}),
		).toBeUndefined();
		expect(classifyProviderApiFault({ status: "failed", error: "rack rack-1: timeout on setDir(cwd) after 30s" })).toBeUndefined();
		expect(classifyProviderApiFault({ status: "failed", error: "maximum context length exceeded" })).toBeUndefined();
		expect(classifyProviderApiFault({ status: "failed", error: err402, crash: true })).toBeUndefined();
	});

	it("retries a member up to 3 times on 402 and succeeds transparently without pausing when a retry recovers", async () => {
		const { dir, paths } = freshProject("provider-retry-recover");
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const rt = new OrdonRuntime({
			cwd: dir,
			sessionId: "sess-retry-ok",
			providerRetryDelaysMs: [5, 5, 5],
			deliverToBoss: () => {},
		});
		let attempts = 0;
		const prompts: string[] = [];
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {};
		rt.pool.setContext = async () => {};
		rt.pool.runTask = async (_name, text) => {
			attempts += 1;
			prompts.push(text);
			if (attempts <= 2) {
				return {
					status: "failed",
					text: "",
					error: '402: {"code":null,"message":"Open Design: [code=insufficient_balance]"}',
				};
			}
			return { status: "done", text: "Recovered and finished work." };
		};
		try {
			rt.start();
			const created = await rt.createTask("w1", "Implement feature", "boss");
			expect(created.taskId).toBeTruthy();
			await waitUntil(() => readTaskLedger(paths).get(created.taskId!)?.state === "pending_review");

			expect(attempts).toBe(3); // initial + 2 retries
			expect(prompts[1]).toContain("Previous API request failed");
			expect(rt.isPaused).toBe(false);
			expect(rt.currentBossFault).toBeUndefined();
		} finally {
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("auto-pauses the whole team + Boss after 3 failed retries on 402 without marking tasks FAILED, and /ordon resume recovers everyone together", async () => {
		const { dir, paths } = freshProject("provider-retry-pause-resume");
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "w2", codename: "Bo", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const pauseEvents: Array<{ actor: string; retries: number; kind: string; pausedTasks: number }> = [];
		const rt = new OrdonRuntime({
			cwd: dir,
			sessionId: "sess-retry-pause",
			providerRetryDelaysMs: [5, 5, 5],
			deliverToBoss: () => {},
			onProviderFaultPause: (info) => {
				pauseEvents.push({
					actor: info.actor,
					retries: info.retries,
					kind: info.fault.kind,
					pausedTasks: info.result.pausedTasks,
				});
			},
		});

		let walletRecharged = false;
		const attemptsByMember = new Map<string, number>();
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {};
		rt.pool.setContext = async () => {};
		rt.pool.runTask = async (name, _text, _timeoutMs, signal) => {
			attemptsByMember.set(name, (attemptsByMember.get(name) ?? 0) + 1);
			if (!walletRecharged) {
				if (name === "w2") {
					// Simulate sibling w2 still waiting on an in-flight request when w1 exhausts 3 retries.
					await new Promise<void>((resolve) => {
						if (signal?.aborted) return resolve();
						const t = setTimeout(resolve, 500);
						t.unref?.();
						signal?.addEventListener("abort", () => {
							clearTimeout(t);
							resolve();
						}, { once: true });
					});
					if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
				}
				return {
					status: "failed",
					text: "",
					error: '402: {"code":null,"message":"Open Design: [code=insufficient_balance] This workspace needs recharge"}',
				};
			}
			return { status: "done", text: `${name} completed after resume` };
		};

		try {
			rt.start();
			const t1 = await rt.createTask("w1", "Task 1", "boss");
			const t2 = await rt.createTask("w2", "Task 2", "boss");
			expect(t1.taskId).toBeTruthy();
			expect(t2.taskId).toBeTruthy();

			await waitUntil(() => pauseEvents.length === 1);
			await rt.whenProviderFaultPauseSettled();

			// w1 tried initial + 3 retries = 4 attempts, then triggered ONE team-wide pause.
			expect(attemptsByMember.get("w1")).toBe(4);
			expect(pauseEvents[0]).toMatchObject({ actor: "w1", retries: 3, kind: "auth_quota", pausedTasks: 2 });
			expect(rt.isPaused).toBe(true);
			expect(rt.isBossPaused).toBe(true);
			expect(rt.currentBossFault?.kind).toBe("auth_quota");

			// Neither w1 nor w2 was marked failed / pending_review — both stay active breakpoints!
			const ledgerPaused = readTaskLedger(ordonPaths(dir));
			expect(ledgerPaused.get(t1.taskId!)?.state).toBe("active");
			expect(ledgerPaused.get(t2.taskId!)?.state).toBe("active");

			// Recharge wallet and run resumeWork(): BOTH w1 and w2 resume together and finish cleanly!
			walletRecharged = true;
			const resumed = await rt.resumeWork();
			expect(resumed.ok).toBe(true);
			expect(resumed.resumedTasks).toBe(2);
			expect(rt.isPaused).toBe(false);
			expect(rt.isBossPaused).toBe(false);
			expect(rt.currentBossFault).toBeUndefined();

			await waitUntil(() => {
				const ledger = readTaskLedger(ordonPaths(dir));
				return (
					ledger.get(t1.taskId!)?.state === "pending_review" &&
					ledger.get(t2.taskId!)?.state === "pending_review"
				);
			});
			expect(readTaskLedger(ordonPaths(dir)).get(t1.taskId!)?.lastReportText).toContain("w1 completed after resume");
			expect(readTaskLedger(ordonPaths(dir)).get(t2.taskId!)?.lastReportText).toContain("w2 completed after resume");
		} finally {
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
