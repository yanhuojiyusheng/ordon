import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { LiveContext } from "../../src/extension/retention.ts";
import { reportFile, sessionFile, ordonPaths } from "../../src/project/paths.ts";
import { RackPool, type RackProcess, rackSpawnEnv } from "../../src/rack/host.ts";
import { ROLE_PREAMBLES } from "../../src/rack/member-cwd.ts";
import { summarizeSessionUsage } from "../../src/rack/model-cost.ts";
import {
	buildExplorerDistillPrompt,
	computeCompactionReserveTokens,
	computeExplorerDistillTimeoutMs,
	computeExplorerSeedMaxChars,
	EXPLORER_COMPACTION_CONTEXT_CAP,
	EXPLORER_COMPACTION_MAX_TOKENS,
	EXPLORER_COMPACTION_TRIGGER_RATIO,
	EXPLORER_DISTILL_DEFAULT_TIMEOUT_MS,
	EXPLORER_DISTILL_EXTENDED_TIMEOUT_MS,
	EXPLORER_DISTILL_PROMPT,
	EXPLORER_SEED_CEILING_CHARS,
	EXPLORER_SEED_MAX_CHARS,
	EXPLORER_SEED_TYPE,
	resolveRoleCompactionSpec,
	ROLE_TOOLS,
	toolsForRole,
} from "../../src/rack/rack-protocol.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { Team } from "../../src/team/types.ts";
import {
	clipExplorerSeed,
	EXPLORER_SEED_HEADER,
	runExplorerDistillReset,
} from "../../src/workflow/clone-seed.ts";
import { buildMemberState } from "../../src/workflow/inject.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { readTaskHistory } from "../../src/workflow/task-history.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { loadWorktrees } from "../../src/workflow/worktree.ts";
import { freshProject } from "../helpers/fixture.ts";
import { deferred, drainPending, initGitRepo, rtOf } from "./_task-model-fixture.ts";

it("explorer/inject: shows only the single active task and hides queued backlog + queued-task notes without changing scope", () => {
	const team: Team = {
		version: 1,
		createdAt: "",
		root: "/tmp",
		departments: [],
		members: {
			e1: { name: "e1", codename: "Echo", role: "explorer", department: "", hiredAt: "", sessionFile: "", generation: 1 },
			w1: { name: "w1", codename: "Ash", role: "worker", department: "", hiredAt: "", sessionFile: "", generation: 1 },
		},
	};
	const activeTask = {
		taskId: "t-exp-1",
		assigner: "boss",
		assignerLabel: "boss",
		text: "investigate root cause A",
		state: "active" as const,
		notes: ["focus on lock ordering"],
	};
	const queuedTask1 = {
		taskId: "t-exp-2",
		assigner: "boss",
		assignerLabel: "boss",
		text: "investigate root cause B",
		state: "queued" as const,
		notes: ["secret future note"],
	};
	const queuedTask2 = {
		taskId: "t-exp-3",
		assigner: "boss",
		assignerLabel: "boss",
		text: "investigate root cause C",
		state: "queued" as const,
	};
	const projectNotes = "1. repo uses vitest";

	const oneTask = buildMemberState({
		member: team.members["e1"]!,
		team,
		statuses: [],
		tasks: [activeTask],
		notes: projectNotes,
	});
	const withQueued = buildMemberState({
		member: team.members["e1"]!,
		team,
		statuses: [],
		tasks: [activeTask, queuedTask1, queuedTask2],
		notes: projectNotes,
	});

	expect(withQueued.state).toContain("Current: t-exp-1");
	expect(withQueued.state).not.toContain("t-exp-2");
	expect(withQueued.state).not.toContain("t-exp-3");
	expect(withQueued.state).not.toContain("Next:");
	expect(withQueued.state).toContain("focus on lock ordering");
	expect(withQueued.state).toContain("repo uses vitest");
	expect(withQueued.state).not.toContain("secret future note");
	expect(withQueued.state, "queuing additional explorer tasks must not mutate the active explorer state block").toBe(oneTask.state);
	expect(withQueued.scope, "queuing additional explorer tasks must not change explorer scope (preserves prompt cache)").toBe(oneTask.scope);

	// Worker keeps seeing its queued tasks normally.
	const workerBlock = buildMemberState({
		member: team.members["w1"]!,
		team,
		statuses: [],
		tasks: [activeTask, queuedTask1],
	});
	expect(workerBlock.state).toContain("Next:");
	expect(workerBlock.state).toContain("t-exp-2");
});

it("explorer/runtime: serial queue, never creates worktrees, auto-closes on done, resets context before next task, and unblocks boss root closure", async () => {
	const dir = initGitRepo("ordon-explorer-rt-");
	const bossReceipts: Array<{ text: string; delivery?: string }> = [];
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "e1", codename: "Echo", role: "explorer", department: "" }]);
		saveTeam(paths, team);

		const rt = rtOf(
			new OrdonRuntime({
				cwd: dir,
				sessionId: "sess-explorer-rt",
				deliverToBoss: (text, delivery) => {
					bossReceipts.push({ text, delivery });
				},
			}),
		);

		const order: string[] = [];
		const resetCalls: Array<{ name: string; maxChars?: number }> = [];
		const preResetCalls: Array<{ name: string; waitIdleMs?: number }> = [];
		const gate1 = deferred<void>();
		const gate2 = deferred<void>();
		const seenTaskIds: string[] = [];

		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.resetExplorerContext = async (name, options) => {
			if (options?.ensure) {
				// Pre-task self-heal call (nothing explored since the last seed in this fixture).
				order.push(`pre-reset:${name}`);
				preResetCalls.push({ name, waitIdleMs: options.waitIdleMs });
				return { ok: true, chars: 0, fellBack: false, skipped: true };
			}
			order.push(`reset:${name}`);
			resetCalls.push({ name, maxChars: options?.maxChars });
			return { ok: true, chars: 120, fellBack: false };
		};
		rt.pool.runTask = async (_name, promptText) => {
			const id = promptText.match(/\b(t-[a-z0-9-]+)\b/i)?.[1] ?? "unknown";
			seenTaskIds.push(id);
			order.push(`run-start:${id}`);
			if (seenTaskIds.length === 1) {
				await gate1.promise;
				order.push(`run-end:${id}`);
				return {
					status: "done",
					text: `Conclusion: Root cause A isolated (${"a".repeat(2500)}).\nFiles: src/a.ts:10\nVerification: read src/a.ts`,
				};
			}
			await gate2.promise;
			order.push(`run-end:${id}`);
			return {
				status: "done",
				text: "Conclusion: Root cause B isolated.\nFiles: src/b.ts:20\nVerification: read src/b.ts",
			};
		};
		rt.start();

		const rootTask = await rt.createTask("boss", "Investigate A and B");
		expect(rootTask.taskId).toBeTruthy();

		// Dispatch two tasks to explorer, even passing isolate: true — must stay serial and never create a worktree.
		const d1 = await rt.createTask("e1", "Investigate A", "boss", undefined, { isolate: true });
		expect(d1.taskId).toBeTruthy();
		const d2 = await rt.createTask("e1", "Investigate B", "boss", undefined, { isolate: true });
		expect(d2.taskId).toBeTruthy();
		const taskId1 = d1.taskId!;
		const taskId2 = d2.taskId!;

		// Wait a tick for task 1 to start running; task 2 must still be queued (serial, not concurrent).
		await new Promise((r) => setTimeout(r, 30));
		expect(seenTaskIds).toEqual([taskId1]);
		expect(rt.concurrentTasks.has("e1")).toBe(false);
		expect(loadWorktrees(dir).length, "explorer must never allocate an isolated worktree").toBe(0);

		const ledgerDuring1 = readTaskLedger(paths);
		expect(ledgerDuring1.get(taskId1)?.state).toBe("active");
		expect(ledgerDuring1.get(taskId2)?.state).toBe("queued");

		// Complete task 1 -> must auto-close, write full 2500+ char report, append task-history, reset explorer context, THEN start task 2.
		gate1.resolve();
		for (let i = 0; i < 40 && seenTaskIds.length < 2; i += 1) {
			await new Promise((r) => setTimeout(r, 20));
		}
		expect(seenTaskIds).toEqual([taskId1, taskId2]);
		expect(order).toEqual([
			"pre-reset:e1",
			`run-start:${taskId1}`,
			`run-end:${taskId1}`,
			"reset:e1",
			"pre-reset:e1",
			`run-start:${taskId2}`,
		]);
		expect(resetCalls).toEqual([{ name: "e1", maxChars: undefined }]);
		expect(preResetCalls.every((call) => call.name === "e1" && (call.waitIdleMs ?? 0) > 0), "every fresh explorer task self-heals its context first").toBe(true);

		// Task 1 must be gone from live tasks.json (auto-closed, no pending_review) and archived in task-history.jsonl + reports/<id>.md.
		const ledgerAfter1 = readTaskLedger(paths);
		expect(ledgerAfter1.get(taskId1)).toBeUndefined();
		const report1Path = reportFile(paths, taskId1, "e1");
		expect(existsSync(report1Path)).toBe(true);
		expect(readFileSync(report1Path, "utf8")).toContain("a".repeat(2500));

		const history1 = readTaskHistory(paths).find((h) => h.taskId === taskId1);
		expect(history1?.outcome).toBe("done");
		expect(history1?.reportPath).toBe(report1Path);

		const receipt1 = bossReceipts.find((r) => r.text.includes(taskId1));
		expect(receipt1?.text).toContain("investigation complete · auto-closed");
		expect(receipt1?.text).not.toContain("finish_task");

		// Complete task 2 -> auto-closes and resets context again.
		gate2.resolve();
		await drainPending(rt);
		expect(resetCalls.length).toBe(2);
		expect([...readTaskLedger(paths).values()].filter((t) => t.target === "e1")).toEqual([]);

		// Boss can immediately close root task without calling finish_task on any explorer task.
		const finishRoot = await rt.finishTask("boss", rootTask.taskId!, { outcome: "done" });
		expect(finishRoot.ok, `boss root closure must succeed without manual finish_task on explorer tasks: ${JSON.stringify(finishRoot)}`).toBe(true);
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("explorer/runtime: failed explorer task stays pending_review, keeps its context, and a rework continues without a pre-task reset", async () => {
	const dir = initGitRepo("ordon-explorer-fail-");
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "e1", codename: "Echo", role: "explorer", department: "" }]);
		saveTeam(paths, team);

		const rt = rtOf(new OrdonRuntime({ cwd: dir, sessionId: "sess-explorer-fail", providerRetryDelaysMs: [], deliverToBoss: () => {} }));
		const order: string[] = [];
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.resetExplorerContext = async (_name, options) => {
			order.push(options?.ensure ? "pre-reset" : "reset");
			return { ok: true, chars: 0, fellBack: false };
		};
		let runs = 0;
		rt.pool.runTask = async () => {
			runs += 1;
			order.push(`run-${runs}`);
			return runs === 1
				? { status: "failed", text: "", error: "provider 503" }
				: { status: "done", text: "Conclusion: crash in src/c.ts:3" };
		};
		rt.start();

		const d = await rt.createTask("e1", "Investigate crash", "boss");
		expect(d.taskId).toBeTruthy();
		await drainPending(rt);

		expect(order, "a failed explorer task must not wipe context after the round").toEqual(["pre-reset", "run-1"]);
		const row = readTaskLedger(paths).get(d.taskId!);
		expect(row?.state).toBe("pending_review");
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("explorer/runtime: a paused team skips the post-task distillation (pause cannot interrupt it)", async () => {
	const dir = initGitRepo("ordon-explorer-paused-");
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "e1", codename: "Echo", role: "explorer", department: "" }]);
		saveTeam(paths, team);

		const rt = rtOf(new OrdonRuntime({ cwd: dir, sessionId: "sess-explorer-paused", deliverToBoss: () => {} }));
		const order: string[] = [];
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.resetExplorerContext = async (_name, options) => {
			order.push(options?.ensure ? "pre-reset" : "reset");
			return { ok: true, chars: 0, fellBack: false };
		};
		const pausedFlag = rt as unknown as { paused: boolean };
		rt.pool.runTask = async () => {
			order.push("run");
			// The user pauses the team right as the investigation finishes.
			pausedFlag.paused = true;
			return { status: "done", text: "Conclusion: done" };
		};
		rt.start();

		const d = await rt.createTask("e1", "Investigate pause", "boss");
		await drainPending(rt);
		expect(readTaskLedger(paths).get(d.taskId!), "the ticket still auto-closes").toBeUndefined();
		expect(order, "no distillation while paused; the next fresh task self-heals instead").toEqual(["pre-reset", "run"]);
		pausedFlag.paused = false;
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("explorer/runtime: a queued ticket already delivered via report(done) before dequeue auto-closes instead of lingering in pending_review", async () => {
	const dir = initGitRepo("ordon-explorer-delivered-early-");
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "e1", codename: "Echo", role: "explorer", department: "" }]);
		saveTeam(paths, team);

		const rt = rtOf(new OrdonRuntime({ cwd: dir, sessionId: "sess-explorer-early", idleCoalesceMs: 0, deliverToBoss: () => {} }));
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false });
		const sender = team.members["e1"]!;
		const ran: string[] = [];
		let secondId = "";
		const gate = deferred<void>();
		rt.pool.runTask = async (_name, promptText) => {
			const id = promptText.match(/\b(t-[a-z0-9-]+)\b/i)?.[1] ?? "unknown";
			ran.push(id);
			await gate.promise;
			// While working on the first ticket the explorer also answers the queued second one.
			(rt.delivery as unknown as { deliverReport: (m: typeof sender, e: unknown) => void }).deliverReport(sender, {
				kind: "report",
				generation: 1,
				reportKind: "done",
				taskId: secondId,
				text: "Conclusion: second question answered (src/s.ts:2)",
			});
			return { status: "done", text: "Conclusion: first question answered" };
		};
		rt.start();

		const d1 = await rt.createTask("e1", "Question one", "boss");
		const d2 = await rt.createTask("e1", "Question two", "boss");
		secondId = d2.taskId!;
		gate.resolve();
		await drainPending(rt);

		expect(ran, "the already-delivered queued ticket is never re-run").toEqual([d1.taskId]);
		expect(readTaskLedger(paths).get(secondId), "the delivered queued ticket must auto-close").toBeUndefined();
		expect(readTaskHistory(paths).find((h) => h.taskId === secondId)?.outcome).toBe("done");
		expect(readFileSync(reportFile(paths, secondId, "e1"), "utf8")).toContain("second question answered");
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("explorer/runtime: a registered report(done) followed by a failed closing turn still auto-closes (receipt already said so) and resets context", async () => {
	const dir = initGitRepo("ordon-explorer-done-then-fail-");
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "e1", codename: "Echo", role: "explorer", department: "" }]);
		saveTeam(paths, team);

		const bossReceipts: string[] = [];
		const rt = rtOf(new OrdonRuntime({ cwd: dir, sessionId: "sess-explorer-done-fail", idleCoalesceMs: 0, deliverToBoss: (text) => { bossReceipts.push(text); } }));
		let resetCount = 0;
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.resetExplorerContext = async (_name, options) => {
			if (!options?.ensure) resetCount += 1;
			return { ok: true, chars: 10, fellBack: false };
		};
		const sender = team.members["e1"]!;
		rt.pool.runTask = async (_name, promptText) => {
			const id = promptText.match(/\b(t-[a-z0-9-]+)\b/i)?.[1] ?? "unknown";
			(rt.delivery as unknown as { deliverReport: (m: typeof sender, e: unknown) => void }).deliverReport(sender, {
				kind: "report",
				generation: 1,
				reportKind: "done",
				taskId: id,
				text: "Conclusion: race in src/q.ts:7\nVerification: traced",
			});
			return { status: "failed", text: "", error: "provider 503 on closing turn" };
		};
		rt.start();

		const d = await rt.createTask("e1", "Investigate queue race", "boss");
		expect(d.taskId).toBeTruthy();
		await drainPending(rt);

		expect(readTaskLedger(paths).get(d.taskId!), "a registered done must not be stranded in pending_review").toBeUndefined();
		expect(readTaskHistory(paths).find((h) => h.taskId === d.taskId)?.outcome).toBe("done");
		const report = readFileSync(reportFile(paths, d.taskId!, "e1"), "utf8");
		expect(report).toContain("race in src/q.ts:7");
		expect(resetCount, "an auto-closed explorer ticket resets context even after a failed closing turn").toBe(1);
		expect(bossReceipts.some((t) => t.includes("auto-closed"))).toBe(true);
		expect(bossReceipts.some((t) => t.includes("finish_task"))).toBe(false);
		rt.stop();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("explorer/delivery: standalone report(done) auto-closes and department explorer preserves command chain + critical escalation", async () => {
	const { dir } = freshProject("ordon-explorer-delivery-");
	const bossReceipts: string[] = [];
	const memberInserts: Array<{ name: string; text: string }> = [];
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Mia", role: "manager", department: "core" },
		{ name: "e1", codename: "Echo", role: "explorer", department: "core" },
	]);
	saveTeam(paths, team);

	const rt = rtOf(
		new OrdonRuntime({
			cwd: dir,
			sessionId: "sess-explorer-delivery",
			idleCoalesceMs: 0,
			deliverToBoss: (text) => {
				bossReceipts.push(text);
			},
		}),
	);
	rt.pool.insert = async (name, text) => {
		memberInserts.push({ name, text });
		return "";
	};
	rt.pool.say = async () => {};
	rt.start();
	try {
		// Seed an active task assigned by department manager m1 (standalone — not in rt.pending).
		const taskId = "t-exp-standalone";
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set(taskId, {
				taskId,
				target: "e1",
				assigner: "m1",
				assignerLabel: "Mia",
				assignerDepartment: "core",
				text: "Investigate lock leak",
				state: "active",
				reportPath: reportFile(paths, taskId),
				createdAt: Date.now() - 1000,
			});
			markDirty();
		});

		const sender = team.members["e1"]!;
		(rt.delivery as unknown as { deliverReport: (m: typeof sender, e: unknown) => void }).deliverReport(sender, {
			kind: "report",
			generation: 1,
			reportKind: "done",
			taskId,
			text: "Conclusion: Lock released on error path.\nFiles: src/lock.ts:44\nVerification: traced callers",
		});

		// Wait a tick for async manager insert.
		await new Promise((r) => setTimeout(r, 20));
		expect(readTaskLedger(paths).get(taskId), "standalone explorer report(done) must auto-close").toBeUndefined();
		expect(existsSync(reportFile(paths, taskId))).toBe(true);
		expect(readTaskHistory(paths).find((h) => h.taskId === taskId)?.outcome).toBe("done");
		expect(memberInserts.some((m) => m.name === "m1" && m.text.includes("investigation complete · auto-closed") && !m.text.includes("finish_task"))).toBe(true);
		expect(bossReceipts.length, "non-critical department explorer report stays with manager").toBe(0);

		// Critical escalation to boss succeeds with reason and cc's manager.
		(rt.delivery as unknown as { deliverReport: (m: typeof sender, e: unknown) => void }).deliverReport(sender, {
			kind: "report",
			generation: 1,
			escalate: true,
			reportKind: "blocker",
			severity: "critical",
			reason: "data corruption risk",
			text: "Critical finding on disk lock",
		});
		await new Promise((r) => setTimeout(r, 20));
		expect(bossReceipts.some((t) => t.includes("Critical finding on disk lock"))).toBe(true);
		expect(memberInserts.some((m) => m.name === "m1" && m.text.includes("Critical finding on disk lock"))).toBe(true);
	} finally {
		rt.stop();
	}
});

it("explorer/delivery: a member directory escaping members/ degrades to a warning and never aborts a standalone auto-close", async () => {
	const { dir } = freshProject("ordon-explorer-escape-delivery-");
	const warnings: string[] = [];
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Mia", role: "manager", department: "core" },
		{ name: "e1", codename: "Echo", role: "explorer", department: "core" },
	]);
	saveTeam(paths, team);
	// Replace the member directory with a symlink leaving members/: every member-scoped path must degrade, not throw.
	const memberDirPath = join(paths.members, "core-explorer-Echo-e1");
	const outside = join(dir, "outside-members");
	mkdirSync(outside, { recursive: true });
	rmSync(memberDirPath, { recursive: true, force: true });
	symlinkSync(outside, memberDirPath, "dir");

	const rt = rtOf(
		new OrdonRuntime({
			cwd: dir,
			sessionId: "sess-explorer-escape-delivery",
			idleCoalesceMs: 0,
			deliverToBoss: () => {},
			onWarning: (message) => warnings.push(message),
		}),
	);
	rt.pool.insert = async () => "";
	rt.pool.say = async () => {};
	rt.start();
	try {
		const seed = (taskId: string) =>
			rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
				tasks.set(taskId, {
					taskId,
					target: "e1",
					assigner: "m1",
					assignerLabel: "Mia",
					assignerDepartment: "core",
					text: "Investigate the escaped directory",
					state: "active",
					reportPath: reportFile(paths, taskId),
					createdAt: Date.now() - 1000,
				});
				markDirty();
			});
		const sender = loadTeam(paths).members["e1"]!;
		const delivery = rt.delivery as unknown as {
			deliverReport: (m: typeof sender, e: unknown, d?: unknown) => void;
		};

		const reportTask = "t-exp-escape-report";
		seed(reportTask);
		delivery.deliverReport(sender, {
			kind: "report",
			generation: 1,
			reportKind: "done",
			taskId: reportTask,
			text: "Conclusion: escaped directory is harmless",
		});
		await new Promise((r) => setTimeout(r, 20));
		expect(warnings.some((w) => w.includes("outside the members root")), "the degraded path must be observable").toBe(true);
		expect(readTaskLedger(paths).get(reportTask), "reportFile refusal must not abort the auto-close").toBeUndefined();
		expect(existsSync(reportFile(paths, reportTask)), "the team-level report is written instead").toBe(true);

		const deliverTask = "t-exp-escape-deliverable";
		seed(deliverTask);
		delivery.deliverReport(
			sender,
			{
				kind: "report",
				generation: 1,
				reportKind: "done",
				taskId: deliverTask,
				text: "Delivered the findings",
			},
			{ fields: { summary: "Escaped deliverable" }, body: "# Escaped deliverable\n" },
		);
		await new Promise((r) => setTimeout(r, 20));
		expect(readTaskLedger(paths).get(deliverTask), "an escaped deliverable directory must not abort the delivery").toBeUndefined();
		expect(existsSync(reportFile(paths, deliverTask)), "the delivery still lands on the team-level path").toBe(true);
	} finally {
		rt.stop();
	}
});

it("explorer/distill: runs in-cache distillation, caps seed at 5000 chars, resets SessionManager to fresh root branch, preserves historical usage/cost, and falls back to prior seed on failure", async () => {
	const { dir } = freshProject("ordon-explorer-distill-");
	const paths = ordonPaths(dir);
	const file = sessionFile(paths, "e1");
	const sessionDir = join(paths.members, "e1");
	mkdirSync(sessionDir, { recursive: true });
	const manager = SessionManager.open(file, sessionDir, dir);

	// Task 1 exploration history with billing usage on the assistant turn.
	manager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "Investigate module X" }],
		timestamp: 1000,
	});
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "Inspected src/x.ts and traced lock flow." }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 1200,
			output: 300,
			cacheRead: 800,
			cacheWrite: 100,
			totalTokens: 2400,
			cost: { input: 0.003, output: 0.004, cacheRead: 0.001, cacheWrite: 0.0005, total: 0.0085 },
		},
		stopReason: "stop",
		timestamp: 1001,
	});

	let syncedMessages: unknown[] = manager.buildSessionContext().messages;
	const liveMessages = () => syncedMessages;
	const flags: string[] = [];
	let receivedPrompt = "";

	// 1) Successful distillation with output > 5000 chars -> clipped to <= 5000, root branch reset, historical usage preserved.
	const overLimitOutput = `Architecture:\n- Module X owns locking\n${"k".repeat(6500)}`;
	const res1 = await runExplorerDistillReset({
		manager,
		getMessages: liveMessages,
		prompt: async (text) => {
			receivedPrompt = text;
			const msg = {
				role: "assistant" as const,
				content: [{ type: "text" as const, text: overLimitOutput }],
				api: "anthropic-messages" as const,
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 50,
					output: 200,
					cacheRead: 2000,
					cacheWrite: 0,
					totalTokens: 2250,
					cost: { input: 0.0002, output: 0.001, cacheRead: 0.0005, cacheWrite: 0, total: 0.0017 },
				},
				stopReason: "stop" as const,
				timestamp: 1002,
			};
			manager.appendMessage(msg);
			syncedMessages = [...syncedMessages, msg];
		},
		abort: async () => {},
		syncMessages: (msgs) => {
			syncedMessages = msgs;
		},
		maxChars: EXPLORER_SEED_MAX_CHARS,
		timeoutMs: 5000,
		onDistillStart: () => flags.push("start"),
		onDistillEnd: () => flags.push("end"),
	});

	expect(receivedPrompt).toBe(EXPLORER_DISTILL_PROMPT);
	expect(flags).toEqual(["start", "end"]);
	expect(res1.ok).toBe(true);
	expect(res1.fellBack).toBe(false);
	expect(res1.chars).toBeLessThanOrEqual(EXPLORER_SEED_MAX_CHARS);
	expect(res1.chars).toBeGreaterThan(4500);

	// Active branch must now hold ONLY the single explorer seed custom message (all old task messages gone).
	const after1 = manager.buildSessionContext().messages as Array<Record<string, unknown>>;
	expect(after1.length).toBe(1);
	expect(after1[0]?.role).toBe("custom");
	expect(after1[0]?.customType).toBe(EXPLORER_SEED_TYPE);
	expect(String(after1[0]?.content)).toContain(EXPLORER_SEED_HEADER);
	expect(String(after1[0]?.content)).toContain("Module X owns locking");

	// The seed entry must sit on a fresh root branch (`parentId: null`).
	const leaf1 = manager.getLeafEntry();
	expect(leaf1?.parentId).toBeNull();

	// All historical billing usage (task 1 + distillation turn) stays intact across branches in the JSONL!
	const summary = summarizeSessionUsage(manager.getEntries());
	expect(summary).toBeDefined();
	expect(summary!.usage.input).toBe(1250);
	expect(summary!.usage.output).toBe(500);
	expect(summary!.usage.cacheRead).toBe(2800);
	expect(summary!.cost).toBeCloseTo(0.0102, 6);

	// Re-opening from disk (simulated restart) recovers the clean root branch with only the seed.
	const reopened = SessionManager.open(file, sessionDir, dir);
	const reopenedMsgs = reopened.buildSessionContext().messages as Array<Record<string, unknown>>;
	expect(reopenedMsgs.length).toBe(1);
	expect(reopenedMsgs[0]?.customType).toBe(EXPLORER_SEED_TYPE);

	// 2) Calling reset again when no new exploration happened skips distillation cleanly.
	let promptCalled = false;
	const skipped = await runExplorerDistillReset({
		manager: reopened,
		getMessages: () => reopened.buildSessionContext().messages,
		prompt: async () => {
			promptCalled = true;
		},
		abort: async () => {},
		syncMessages: () => {},
		maxChars: EXPLORER_SEED_MAX_CHARS,
		timeoutMs: 5000,
	});
	expect(skipped.skipped).toBe(true);
	expect(promptCalled).toBe(false);

	// 3) Task 2 runs, then distillation throws -> falls back cleanly to Task 1's prior seed and still resets to a clean root branch.
	reopened.appendMessage({
		role: "user",
		content: [{ type: "text", text: "Investigate module Y" }],
		timestamp: 2000,
	});
	reopened.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "Inspected src/y.ts" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 100,
			output: 50,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 150,
			cost: { input: 0.0001, output: 0.0001, cacheRead: 0, cacheWrite: 0, total: 0.0002 },
		},
		stopReason: "stop",
		timestamp: 2001,
	});
	let syncedAfterFail: unknown[] = [];
	const resFail = await runExplorerDistillReset({
		manager: reopened,
		getMessages: () => reopened.buildSessionContext().messages,
		prompt: async () => {
			throw new Error("transient upstream error");
		},
		abort: async () => {},
		syncMessages: (msgs) => {
			syncedAfterFail = msgs;
		},
		maxChars: EXPLORER_SEED_MAX_CHARS,
		timeoutMs: 5000,
	});
	expect(resFail.ok).toBe(true);
	expect(resFail.fellBack).toBe(true);
	expect(resFail.reason).toContain("transient upstream error");
	expect(syncedAfterFail.length).toBe(1);
	expect(String((syncedAfterFail[0] as Record<string, unknown>).content)).toContain("Module X owns locking");
	expect(reopened.getLeafEntry()?.parentId).toBeNull();

	// 4) Blocked tool-call chatter earlier in the distillation run never leaks into the seed: only the final answer is kept.
	reopened.appendMessage({ role: "user", content: [{ type: "text", text: "Investigate module Z" }], timestamp: 3000 });
	const chatter = async (text: string, ts: number) => {
		reopened.appendMessage({
			role: "assistant",
			content: [{ type: "text", text }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: ts,
		});
	};
	const resLast = await runExplorerDistillReset({
		manager: reopened,
		getMessages: () => reopened.buildSessionContext().messages,
		prompt: async () => {
			await chatter("Let me re-read src/z.ts first (tool call blocked).", 3001);
			await chatter("Architecture:\n- Module Z owns caching", 3002);
		},
		abort: async () => {},
		syncMessages: () => {},
		maxChars: EXPLORER_SEED_MAX_CHARS,
		timeoutMs: 5000,
	});
	expect(resLast.fellBack).toBe(false);
	const seedText = String((reopened.buildSessionContext().messages[0] as Record<string, unknown>).content);
	expect(seedText).toContain("Module Z owns caching");
	expect(seedText).not.toContain("tool call blocked");
});

it("explorer/cache-and-gates: LiveContext.replayFrozen preserves exact anchor during distillation, preamble & tools exclude bili compress", () => {
	const live = new LiveContext();
	const m1 = { role: "user", content: "task 1" };
	const m2 = { role: "assistant", content: "findings" };
	const m3 = { role: "user", content: EXPLORER_DISTILL_PROMPT };

	const turn1 = live.apply("e1", [m1], { state: "[ORDON ACTIVE]\nCurrent: t-1", scope: "t-1" });
	expect(turn1.length).toBe(2);
	const frozenBlock = turn1[1];

	// Even if a concurrent syncMemberContext armed reanchor + changed scope, replayFrozen must replay the exact frozen block at index 1.
	live.requestReanchor("e1");
	const distillTurn = live.replayFrozen("e1", [m1, m2, m3]);
	expect(distillTurn).not.toBeNull();
	expect(distillTurn![0]).toBe(m1);
	expect((distillTurn![1] as { content: string }).content).toBe((frozenBlock as { content: string }).content);
	expect(distillTurn![2]).toBe(m2);
	expect(distillTurn![3]).toBe(m3);
	expect(live.didReanchor("e1")).toBe(false);

	// If a message before anchorIndex was rewritten (e.g. external compression or /tree), replayFrozen MUST fail closed (`null`).
	const mutatedM1 = { role: "user", content: "rewritten prefix" };
	expect(live.replayFrozen("e1", [mutatedM1, m2, m3])).toBeNull();

	// Preamble, structure-only distillation prompt, & tool surface checks (including bili exclusion).
	expect(ROLE_PREAMBLES.explorer).toContain("read-only");
	expect(ROLE_PREAMBLES.explorer).toContain("acceptance");
	expect(ROLE_PREAMBLES.explorer).toContain("investigator");
	expect(EXPLORER_DISTILL_PROMPT).toContain("project-structure map");
	expect(EXPLORER_DISTILL_PROMPT).toContain("directory/corpus layout");
	expect(EXPLORER_DISTILL_PROMPT).toContain("ZERO conclusions");
	const tools = toolsForRole("explorer");
	expect(tools).toEqual([...ROLE_TOOLS.explorer]);
	expect(tools).not.toContain("write");
	expect(tools).not.toContain("edit");
	expect(tools).not.toContain("compress");

	// Verify rack.ts explicitly strips bili for explorer even when memberCompaction.bili is enabled.
	const rackSrc = readFileSync(join(process.cwd(), "src/rack/rack.ts"), "utf8");
	expect(rackSrc).toContain('memberCompaction.bili && role !== "explorer"');
	expect(rackSrc).toContain('role === "explorer"');
});

it("explorer/compaction: caps runaway windows at 300k * 90% (270k) and uses 90% ratio on smaller windows while keeping bili off", () => {
	expect(EXPLORER_COMPACTION_CONTEXT_CAP).toBe(300_000);
	expect(EXPLORER_COMPACTION_TRIGGER_RATIO).toBe(0.9);
	expect(EXPLORER_COMPACTION_MAX_TOKENS).toBe(270_000);

	const defaultMc = { bili: true, triggerRatio: 0.7 };
	const workerSpec = resolveRoleCompactionSpec("worker", defaultMc);
	expect(workerSpec).toEqual(defaultMc);

	const explorerSpec = resolveRoleCompactionSpec("explorer", defaultMc);
	expect(explorerSpec).toEqual({ bili: false, triggerRatio: 0.9, maxTokens: 270_000 });

	// 1M window -> compacts at 270k (300k * 90%)
	const r1m = computeCompactionReserveTokens(1_000_000, 16_384, 20_000, explorerSpec);
	expect(1_000_000 - r1m).toBe(270_000);

	// 300k window -> compacts at 270k
	const r300k = computeCompactionReserveTokens(300_000, 16_384, 20_000, explorerSpec);
	expect(300_000 - r300k).toBe(270_000);

	// 200k window -> compacts at 180k (90% of 200k)
	const r200k = computeCompactionReserveTokens(200_000, 16_384, 20_000, explorerSpec);
	expect(200_000 - r200k).toBe(180_000);

	// 128k window -> honors Pi's baseReserveTokens (128k - 16,384 = 111,616 < 115,200)
	const r128k = computeCompactionReserveTokens(128_000, 16_384, 20_000, explorerSpec);
	expect(r128k).toBe(16_384);

	// Explicit user maxTokens override is respected
	const explicitSpec = resolveRoleCompactionSpec("explorer", { bili: true, triggerRatio: 0.7, maxTokens: 180_000 });
	expect(explicitSpec).toEqual({ bili: false, triggerRatio: 0.9, maxTokens: 180_000 });
	expect(1_000_000 - computeCompactionReserveTokens(1_000_000, 16_384, 20_000, explicitSpec)).toBe(180_000);
});

it("explorer/distill-budget: scales to 10% of contextWindow with floor/ceiling/maxTokens guards and line-clean clipping", () => {
	// Missing or invalid contextWindow -> baseline 5,000 floor.
	expect(computeExplorerSeedMaxChars(undefined)).toBe(EXPLORER_SEED_MAX_CHARS);
	expect(computeExplorerSeedMaxChars({})).toBe(EXPLORER_SEED_MAX_CHARS);
	expect(computeExplorerSeedMaxChars({ contextWindow: 0 })).toBe(EXPLORER_SEED_MAX_CHARS);

	// Small context window -> clamped at 5,000 floor.
	expect(computeExplorerSeedMaxChars({ contextWindow: 8_000 })).toBe(EXPLORER_SEED_MAX_CHARS);

	// 32k context window (10% = 3.2k tokens = 12,800 chars) within maxTokens & 32k ceiling.
	expect(computeExplorerSeedMaxChars({ contextWindow: 32_000, maxTokens: 8_192 })).toBe(12_800);

	// 64k window wants 25,600 chars, but maxTokens=4,096 caps at 60% * 4,096 * 4 = 9,830 chars so single-turn output never clips mid-sentence.
	expect(computeExplorerSeedMaxChars({ contextWindow: 64_000, maxTokens: 4_096 })).toBe(9_830);

	// 128k / 200k / 1M windows with >=16k output limit -> clamped cleanly at 32,000 chars (~8k tokens).
	expect(computeExplorerSeedMaxChars({ contextWindow: 128_000, maxTokens: 16_384 })).toBe(EXPLORER_SEED_CEILING_CHARS);
	expect(computeExplorerSeedMaxChars({ contextWindow: 200_000, maxTokens: 16_384 })).toBe(EXPLORER_SEED_CEILING_CHARS);
	expect(computeExplorerSeedMaxChars({ contextWindow: 1_000_000, maxTokens: 65_536 })).toBe(EXPLORER_SEED_CEILING_CHARS);

	// Timeout scales up from 60s to 120s when budget exceeds 10k chars.
	expect(computeExplorerDistillTimeoutMs(5_000)).toBe(EXPLORER_DISTILL_DEFAULT_TIMEOUT_MS);
	expect(computeExplorerDistillTimeoutMs(10_000)).toBe(EXPLORER_DISTILL_DEFAULT_TIMEOUT_MS);
	expect(computeExplorerDistillTimeoutMs(12_800)).toBe(EXPLORER_DISTILL_EXTENDED_TIMEOUT_MS);
	expect(computeExplorerDistillTimeoutMs(32_000)).toBe(EXPLORER_DISTILL_EXTENDED_TIMEOUT_MS);

	// Prompt advertises soft 80% target + hard limit when above the 5,000 floor, and stays identical at 5,000.
	expect(buildExplorerDistillPrompt(EXPLORER_SEED_MAX_CHARS)).toBe(EXPLORER_DISTILL_PROMPT);
	const scaledPrompt = buildExplorerDistillPrompt(32_000);
	expect(scaledPrompt).toContain("aim for ~25600 characters");
	expect(scaledPrompt).toContain("hard limit: 32000 characters");

	// Line-aware clipping preserves complete `path:line` entries instead of cutting mid-line.
	const lines = [
		"## Modules",
		"- src/workflow/runtime.ts:100 — OrdonRuntime root",
		"- src/workflow/clone-seed.ts:1073 — runExplorerDistillReset",
		"- src/rack/rack.ts:1351 — resetExplorerContextInSession",
	];
	const full = lines.join("\n");
	const clipped = clipExplorerSeed(full, 145);
	expect(clipped.length).toBeLessThanOrEqual(145);
	expect(clipped).toContain("- src/workflow/clone-seed.ts:1073 — runExplorerDistillReset");
	expect(clipped).not.toContain("resetExplorerContext");
	expect(clipped.endsWith("\n… [truncated]")).toBe(true);
});

it("explorer/distill-budget: skipped and fallback resets re-clip a carried seed to the current smaller budget", async () => {
	const { dir } = freshProject("ordon-explorer-reshrink-");
	const paths = ordonPaths(dir);
	const file = sessionFile(paths, "e1");
	const sessionDir = join(paths.members, "e1");
	mkdirSync(sessionDir, { recursive: true });
	const manager = SessionManager.open(file, sessionDir, dir);

	// Simulate a seed produced while the explorer ran on a large-window model.
	const seedBody = `## Modules\n${"- src/workflow/runtime.ts:100 — structural entry\n".repeat(250)}`;
	expect(seedBody.length).toBeGreaterThan(10_000);
	manager.appendCustomMessageEntry(EXPLORER_SEED_TYPE, `${EXPLORER_SEED_HEADER}\n\n${seedBody}`, true);

	const activeSeedBody = (): string => {
		const msgs = manager.buildSessionContext().messages as Array<Record<string, unknown>>;
		expect(msgs.length).toBe(1);
		const content = String(msgs[0]?.content ?? "");
		expect(content.startsWith(EXPLORER_SEED_HEADER)).toBe(true);
		return content.slice(EXPLORER_SEED_HEADER.length).trim();
	};

	// 1) Model switched to a smaller window and no exploration happened yet: skipped path must still clip the carried seed.
	let promptCalls = 0;
	const skipped = await runExplorerDistillReset({
		manager,
		getMessages: () => manager.buildSessionContext().messages,
		prompt: async () => {
			promptCalls += 1;
		},
		abort: async () => {},
		syncMessages: () => {},
		maxChars: 5_000,
		timeoutMs: 5000,
	});
	expect(skipped.skipped).toBe(true);
	expect(skipped.ok).toBe(true);
	expect(promptCalls, "the skipped path must not run a distillation turn").toBe(0);
	expect(skipped.chars, "the skipped result reports the clipped seed size").toBeLessThanOrEqual(5_000);
	expect(skipped.chars).toBe(activeSeedBody().length);
	expect(activeSeedBody().length).toBeLessThanOrEqual(5_000);
	expect(activeSeedBody().endsWith("… [truncated]")).toBe(true);
	// A second skipped reset at the same budget is a no-op (no branch churn).
	const skippedAgain = await runExplorerDistillReset({
		manager,
		getMessages: () => manager.buildSessionContext().messages,
		prompt: async () => {},
		abort: async () => {},
		syncMessages: () => {},
		maxChars: 5_000,
		timeoutMs: 5000,
	});
	expect(skippedAgain.skipped).toBe(true);
	expect(skippedAgain.chars).toBe(skipped.chars);

	// 2) After exploration, a failed distillation falls back to the prior seed but clips it to the current smaller budget.
	manager.appendMessage({ role: "user", content: [{ type: "text", text: "Investigate module Y" }], timestamp: 2000 });
	const failed = await runExplorerDistillReset({
		manager,
		getMessages: () => manager.buildSessionContext().messages,
		prompt: async () => {
			throw new Error("transient upstream error");
		},
		abort: async () => {},
		syncMessages: () => {},
		maxChars: 3_000,
		timeoutMs: 5000,
	});
	expect(failed.ok).toBe(true);
	expect(failed.fellBack).toBe(true);
	expect(failed.chars).toBeLessThanOrEqual(3_000);
	expect(activeSeedBody().length).toBeLessThanOrEqual(3_000);
	// 3) After another exploration, an empty distillation answer also falls back within a further shrunken budget.
	manager.appendMessage({ role: "user", content: [{ type: "text", text: "Investigate module Z" }], timestamp: 3000 });
	const emptyFallback = await runExplorerDistillReset({
		manager,
		getMessages: () => manager.buildSessionContext().messages,
		prompt: async () => {},
		abort: async () => {},
		syncMessages: () => {},
		maxChars: 2_000,
		timeoutMs: 5000,
	});
	expect(emptyFallback.ok).toBe(true);
	expect(emptyFallback.fellBack).toBe(true);
	expect(emptyFallback.chars).toBeLessThanOrEqual(2_000);
	expect(activeSeedBody().length).toBeLessThanOrEqual(2_000);
});

it("explorer/bili-isolation: RackPool isolates explorer into a dedicated allowBili=false OS process with bili kill-switch env and migrates across role switches", async () => {
	// 1) rackSpawnEnv strips inherited bili proxy/rewrite vars and arms bili kill switches when allowBili=false
	const bossEnv: NodeJS.ProcessEnv = {
		PATH: process.env.PATH,
		BILLION_CONTEXT_PROXY: "http://billion-context.inline",
		BILLION_CONTEXT_ATTACH: "http://127.0.0.1:18080",
		BILI_PROVIDER_REWRITES: '{"magpie":"http://127.0.0.1:18080/bili/http://127.0.0.1:3425/v1"}',
	};
	const cleanEnv = rackSpawnEnv(6, bossEnv, undefined, { allowBili: false });
	expect(cleanEnv.BILLION_CONTEXT_PLUGIN).toBe("0");
	expect(cleanEnv.BILI_NATIVE_PI).toBe("0");
	expect(cleanEnv.BILLION_CONTEXT_PROXY).toBeUndefined();
	expect(cleanEnv.BILLION_CONTEXT_ATTACH).toBeUndefined();
	expect(cleanEnv.BILI_PROVIDER_REWRITES).toBeUndefined();

	const normalEnv = rackSpawnEnv(6, bossEnv, undefined, { allowBili: true });
	expect(normalEnv.BILLION_CONTEXT_PLUGIN).toBeUndefined();
	expect(normalEnv.BILI_NATIVE_PI).toBeUndefined();
	expect(normalEnv.BILLION_CONTEXT_PROXY).toBe("http://billion-context.inline");

	// 2) RackPool places explorer into a separate allowBili=false rack even when the allowBili=true rack has plenty of spare slots
	const { dir, paths } = freshProject("explorer-rack-isolation");
	const pool = new RackPool({ cwd: dir, rackSize: 6, sessionsDir: paths.members, ordonRoot: paths.root });
	const internal = pool as unknown as {
		racks: Map<string, RackProcess>;
		rackFor(name: string): RackProcess;
		ensureBoundMember(name: string): Promise<RackProcess>;
	};
	try {
		pool.bindRole("w1", "worker", "worker prompt");
		pool.bindRole("r1", "reviewer", "reviewer prompt");
		pool.bindRole("e1", "explorer", "explorer prompt");
		pool.bindRole("e2", "explorer", "explorer prompt");

		const w1Rack = internal.rackFor("w1");
		const r1Rack = internal.rackFor("r1");
		const e1Rack = internal.rackFor("e1");
		const e2Rack = internal.rackFor("e2");

		expect(w1Rack.allowBili).toBe(true);
		expect(r1Rack.name).toBe(w1Rack.name);
		expect(e1Rack.allowBili).toBe(false);
		expect(e1Rack.name).not.toBe(w1Rack.name);
		expect(e2Rack.name).toBe(e1Rack.name);

		// 3) bindSession called before bindRole("explorer") must release the allowBili=true slot immediately when role becomes explorer
		pool.bindSession("e3", join(paths.members, "e3", "session.jsonl"));
		expect(pool.rackOf("e3")).toBe(w1Rack.name);
		pool.bindRole("e3", "explorer", "explorer prompt");
		expect(pool.rackOf("e3")).toBeUndefined();
		const e3Rack = internal.rackFor("e3");
		expect(e3Rack.allowBili).toBe(false);
		expect(e3Rack.name).toBe(e1Rack.name);

		// 4) Live worker switching role to explorer migrates off the bili-enabled rack onto a clean allowBili=false rack
		let droppedFromOldRack = false;
		const liveWorkerRack = internal.rackFor("w1");
		const liveRackInternals = liveWorkerRack as unknown as {
			spawned: Set<string>;
			dropSession: (name: string) => Promise<boolean>;
			spawnMember: (name: string) => Promise<void>;
		};
		liveRackInternals.spawned.add("w1");
		Object.defineProperty(liveWorkerRack, "isUp", { configurable: true, get: () => true });
		liveRackInternals.dropSession = async (name: string) => {
			if (name === "w1") droppedFromOldRack = true;
			liveRackInternals.spawned.delete(name);
			// A migrated session must only rebind once the old process provably released the file.
			return true;
		};
		const targetExplorerRack = internal.rackFor("e1");
		(targetExplorerRack as unknown as { spawnMember: (name: string) => Promise<void> }).spawnMember = async () => {};

		pool.bindRole("w1", "explorer", "now explorer");
		const migratedRack = await internal.ensureBoundMember("w1");
		expect(droppedFromOldRack).toBe(true);
		expect(migratedRack.allowBili).toBe(false);
		expect(migratedRack.name).toBe(targetExplorerRack.name);
		expect(pool.rackOf("w1")).toBe(targetExplorerRack.name);
	} finally {
		pool.shutdown();
	}
});

it("rack migration: a timed-out dropSession refuses the rebind, keeps the old binding, and migrates once the late acknowledgement lands", async () => {
	const { dir, paths } = freshProject("rack-drop-timeout");
	const pool = new RackPool({ cwd: dir, rackSize: 6, sessionsDir: paths.members, ordonRoot: paths.root });
	const internal = pool as unknown as {
		racks: Map<string, RackProcess>;
		rackFor(name: string): RackProcess;
		ensureBoundMember(name: string): Promise<RackProcess>;
	};
	try {
		pool.bindRole("w1", "worker", "worker prompt");
		pool.bindRole("e1", "explorer", "explorer prompt");
		const oldRack = internal.rackFor("w1");
		const otherRack = internal.rackFor("e1");
		expect(otherRack.name).not.toBe(oldRack.name);
		pool.bindSession("w1", join(paths.members, "w1", "session.jsonl"));
		const oldInternals = oldRack as unknown as {
			spawned: Set<string>;
			dropSession: (name: string) => Promise<boolean>;
		};
		oldInternals.spawned.add("w1");
		Object.defineProperty(oldRack, "isUp", { configurable: true, get: () => true });
		// The old child holds the session file: its dispose only acknowledges on the third attempt, so the first two report a timeout.
		let drops = 0;
		oldInternals.dropSession = async () => {
			drops += 1;
			return drops >= 3;
		};
		Object.defineProperty(oldInternals, "hasMember", { configurable: true, value: (name: string) => name === "w1" });
		(otherRack as unknown as { spawnMember: (name: string) => Promise<void> }).spawnMember = async () => {};
		pool.bindRole("w1", "explorer", "now explorer");
		// 1) The migration itself gets a timeout -> refuse instead of spawning a second writer onto the same session file.
		await expect(internal.ensureBoundMember("w1")).rejects.toThrow(/refusing to migrate/i);
		expect(pool.rackOf("w1")).toBe(oldRack.name);
		expect(oldInternals.spawned.has("w1")).toBe(true);
		// 2) The retry (on the next ensure) still times out -> still refused, the unverified dispose stays recorded.
		await expect(internal.ensureBoundMember("w1")).rejects.toThrow(/refusing to spawn a second writer/i);
		expect(pool.rackOf("w1")).toBe(oldRack.name);
		// 3) The late acknowledgement lands -> the same retry path now migrates.
		const migrated = await internal.ensureBoundMember("w1");
		expect(migrated.name).toBe(otherRack.name);
		expect(pool.rackOf("w1")).toBe(otherRack.name);
	} finally {
		pool.shutdown();
	}
});
