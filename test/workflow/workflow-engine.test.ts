/**
 * End-to-end integration tests for the unified v3 workflow engine (`create_wf`, `update_wf`, `finish_wf`, `get_wf`).
 *
 * Verifies:
 * - canonical nested loop (`audit -> fix (fail, max=2)`, `fix -> check`, `check -> fix (fail, max=2)`, `check -> audit (pass)`)
 * - zero wasted extra iteration when a cycle bound exhausts
 * - pure read-only auto-complete with 0 `finish_wf` calls & 0 worktrees
 * - disjoint components & parallel `items` batch returning independently without waiting on slower siblings
 * - sequential writers (`writeA -> writeB`) sharing `<state>/worktrees/<wfId>` with checkpoint commits & incremental `writeScope`
 * - same-`wfId` rework round `1 -> 2` reusing `wt/<wfId>` and refusing rework on running workflows
 * - `update_wf` amending running nodes vs refusing returned workflows
 * - `finish_wf` squash merge, batch conflict rollback isolation, and Boss root open-workflow guard
 * - failed / deliver-less workflow turns blocking cleanly with zero orphan rows in `tasks.json`
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { notesFile, ordonPaths } from "../../src/project/paths.ts";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { DeliverableVerdict } from "../../src/workflow/deliverable.ts";
import { readFacts } from "../../src/workflow/facts.ts";
import { readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { readTaskHistory } from "../../src/workflow/task-history.ts";
import { recordTaskVerification, verificationFileOf } from "../../src/workflow/verification-store.ts";
import { computeWorktreeContentFingerprint } from "../../src/workflow/worktree-fingerprint.ts";
import { freshTemplateRepo, trackRuntime } from "../helpers/fixture.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(prefix: string): string {
	return freshTemplateRepo(prefix.replace(/^ordon-/, "").replace(/-$/, ""), {
		branch: "master",
		files: {
			"a.ts": "export const a = 1;\n",
			"b.ts": "export const b = 1;\n",
		},
		userEmail: "test@example.com",
		userName: "Test",
		commitMessage: "init",
	});
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

interface Harness {
	dir: string;
	paths: ReturnType<typeof ordonPaths>;
	rt: OrdonRuntime;
	bossMessages: string[];
	runMemberDir: Map<string, string>;
	runPrompts: Array<{ member: string; prompt: string }>;
	deliverAs: (
		memberName: string,
		taskId: string,
		summary: string,
		opts?: { verdict?: DeliverableVerdict; onBeforeDeliver?: () => void },
	) => { ok: boolean; text?: string; version?: number };
	failTurnAs: (memberName: string, error?: string, replyText?: string) => void;
	waitForMemberRunning: (memberName: string) => Promise<void>;
}

function makeHarness(
	prefix: string,
	members: Array<{ name: string; codename: string; role: "worker" | "reviewer" | "explorer" | "manager"; department?: string; parentDepartment?: string }>,
): Harness {
	const dir = initGitRepo(prefix);
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		members.map((m) => ({
			name: m.name,
			codename: m.codename,
			role: m.role,
			department: m.department ?? "",
			...(m.parentDepartment ? { parentDepartment: m.parentDepartment } : {}),
		})),
	);
	saveTeam(paths, team);

	const bossMessages: string[] = [];
	const runMemberDir = new Map<string, string>();
	const runPrompts: Array<{ member: string; prompt: string }> = [];
	const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string; error?: string }) => void>();

	const rt = new OrdonRuntime({
		cwd: dir,
		deliverToBoss: (text) => {
			bossMessages.push(text);
			return true;
		},
		idleCoalesceMs: 0,
		useConfigNotifyCoalesce: false,
	});
	trackRuntime(rt);

	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setContext = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async (member: string, targetDir: string) => {
		runMemberDir.set(member, targetDir);
	};
	rt.pool.abort = async (member: string) => {
		const gate = gates.get(member);
		if (gate) {
			gates.delete(member);
			gate({ status: "failed", text: "aborted", error: "aborted" });
		}
	};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
	rt.pool.runTask = async (member: string, prompt: string, _timeoutMs?: number, signal?: AbortSignal) => {
		runPrompts.push({ member, prompt });
		return await new Promise<{ status: "done" | "failed"; text: string; error?: string }>((resolve) => {
			const gate = (outcome: { status: "done" | "failed"; text: string; error?: string }) => {
				if (gates.get(member) === gate) gates.delete(member);
				resolve(outcome);
			};
			gates.set(member, gate);
			const onAbort = () => gate({ status: "failed", text: "aborted", error: "aborted" });
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
		});
	};

	const deliverAs: Harness["deliverAs"] = (memberName, taskId, summary, opts) => {
		opts?.onBeforeDeliver?.();
		const sender = rt.reload().members[memberName]!;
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
							fields: { summary: string; verdict?: DeliverableVerdict };
						},
					) => { ok: boolean; version?: number; text?: string };
				};
			}
		).delivery.deliverDeliverable(sender, {
			kind: "deliver",
			generation: sender.generation ?? 1,
			taskId,
			expectedVersion: nextVer,
			fields: { summary, ...(opts?.verdict ? { verdict: opts.verdict } : {}) },
		});
		if (out.ok) {
			const done = gates.get(memberName);
			if (done) {
				gates.delete(memberName);
				done({ status: "done", text: summary });
			}
		}
		return out;
	};

	const failTurnAs: Harness["failTurnAs"] = (memberName, error, replyText = "") => {
		const done = gates.get(memberName);
		if (!done) throw new Error(`Member ${memberName} is not currently running`);
		gates.delete(memberName);
		done(error ? { status: "failed", text: replyText, error } : { status: "done", text: replyText });
	};

	const waitForMemberRunning = (memberName: string) =>
		waitFor(() => gates.has(memberName), 10_000, `member ${memberName} running`);

	return { dir, paths, rt, bossMessages, runMemberDir, runPrompts, deliverAs, failTurnAs, waitForMemberRunning };
}

describe("unified v3 workflow engine E2E", () => {
	it("runs nested audit -> fix -> check -> audit loop with inner-counter reset, auto-closing steps, shared worktree, and squash merge", async () => {
		const h = makeHarness("ordon-v3-nested-loop-", [
			{ name: "r1", codename: "Chen", role: "reviewer" },
			{ name: "w1", codename: "Ada", role: "worker" },
		]);

		// `check` passes only when `a.ts` contains `PASS_CHECK`
		const created = await h.rt.createWf("boss", {
			name: "Audit Fix Loop",
			nodes: {
				audit: { target: "r1", goal: "Audit a.ts" },
				fix: { target: "w1", goal: "Fix a.ts", writeScope: ["a.ts"] },
				check: { run: ["node -e 'const fs=require(\"fs\"); process.exit(fs.readFileSync(\"a.ts\",\"utf8\").includes(\"PASS_CHECK\")?0:1)'"] },
			},
			edges: [
				"audit -> fix (fail, max=2)",
				"fix -> check",
				"check -> fix (fail, max=2)",
				"check -> audit (pass)",
			],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId];

		// 1) audit fails (try 1) -> allocates shared worktree and launches fix #1
		await h.waitForMemberRunning("r1");
		const auditTask1 = wf()!.nodes.audit!.taskId!;
		expect(wf()!.worktreeId, "pure read-only audit does not allocate a worktree yet").toBeUndefined();
		expect(h.deliverAs("r1", auditTask1, "Bug found in a.ts", { verdict: "fail" }).ok).toBe(true);

		// 2) fix #1 writes bad code (triggers check fail -> inner loop #1)
		await h.waitForMemberRunning("w1");
		const fixTask1 = wf()!.nodes.fix!.taskId!;
		expect(wf()!.worktreeId).toBe(wfId);
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		expect(h.runMemberDir.get("w1")).toBe(wtPath);
		expect(
			h.deliverAs("w1", fixTask1, "Attempt 1", {
				onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 2; // STILL_BROKEN\n"),
			}).ok,
		).toBe(true);

		// Wait for check to fail and re-dispatch fix #2 (inner loop run 1/2)
		await waitFor(() => wf()?.nodes.fix?.activations === 2 && Boolean(wf()?.nodes.fix?.taskId), 10_000, "fix #2");
		await h.waitForMemberRunning("w1");
		const fixTask2 = wf()!.nodes.fix!.taskId!;
		expect(fixTask2).not.toBe(fixTask1);
		expect(
			h.deliverAs("w1", fixTask2, "Attempt 2 passes check", {
				onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 3; // PASS_CHECK v1\n"),
			}).ok,
		).toBe(true);

		// 3) check passes -> audit #2 runs and fails again -> outer loop `audit -> fix` fires 2/2 and resets inner loop `check -> fix`!
		await waitFor(() => wf()?.nodes.audit?.activations === 2, 10_000, "audit #2");
		await h.waitForMemberRunning("r1");
		const auditTask2 = wf()!.nodes.audit!.taskId!;
		expect(h.deliverAs("r1", auditTask2, "Needs v2 polish", { verdict: "fail" }).ok).toBe(true);

		// 4) fix #3 (outer loop 2/2) writes bad code again -> inner loop was reset to 0 so it STILL allows check -> fix!
		await waitFor(() => wf()?.nodes.fix?.activations === 3, 10_000, "fix #3");
		await h.waitForMemberRunning("w1");
		const fixTask3 = wf()!.nodes.fix!.taskId!;
		expect(
			h.deliverAs("w1", fixTask3, "Outer round 2 broken check", {
				onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 4; // BROKEN_AGAIN\n"),
			}).ok,
		).toBe(true);

		// 5) check fails -> inner loop fires fix #4 -> writes final passing code
		await waitFor(() => wf()?.nodes.fix?.activations === 4, 10_000, "fix #4");
		await h.waitForMemberRunning("w1");
		const fixTask4 = wf()!.nodes.fix!.taskId!;
		expect(
			h.deliverAs("w1", fixTask4, "Final fix passes check", {
				onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 42; // PASS_CHECK final\n"),
			}).ok,
		).toBe(true);

		// 6) check passes -> audit #3 runs and PASSES!
		await waitFor(() => wf()?.nodes.audit?.activations === 3, 10_000, "audit #3");
		await h.waitForMemberRunning("r1");
		const auditTask3 = wf()!.nodes.audit!.taskId!;
		expect(h.deliverAs("r1", auditTask3, "All clean!", { verdict: "pass" }).ok).toBe(true);

		// Pipeline enters awaiting_settlement, holding wt/<wfId>, with ZERO open step rows in tasks.json!
		await waitFor(() => wf()?.status === "awaiting_settlement", 10_000, "awaiting_settlement");
		await waitFor(() => h.rt.assignedTasks.size === 0, 10_000, "all step tasks auto-closed");
		expect(wf()!.contributors).toEqual(["w1"]);
		expect(h.bossMessages.some((m) => m.includes(`[WF DONE] ${wfId}`))).toBe(true);

		// Step history & deliverables were preserved despite auto-close
		const historyIds = new Set(readTaskHistory(h.paths).map((r) => r.taskId));
		expect(historyIds.has(fixTask4)).toBe(true);
		expect(historyIds.has(auditTask3)).toBe(true);

		// Settle with squash merge into master -> 1 clean linear commit!
		const beforeCount = Number(git(h.dir, ["rev-list", "--count", "HEAD"]));
		const finished = await h.rt.finishWf("boss", { wfId, merge: true });
		expect(finished.ok, finished.message).toBe(true);
		const afterCount = Number(git(h.dir, ["rev-list", "--count", "HEAD"]));
		expect(afterCount).toBe(beforeCount + 1);
		expect(readFileSync(join(h.dir, "a.ts"), "utf8")).toContain("export const a = 42; // PASS_CHECK final");
		expect(readWorkflowLedger(h.paths).workflows[wfId]).toBeUndefined();
		expect(readWorkflowHistory(h.paths).some((rec) => rec.id === wfId && rec.status === "completed")).toBe(true);
	});

	it("blocks immediately with zero wasted extra fix when audit -> fix (fail, max=2) exhausts its bound", async () => {
		const h = makeHarness("ordon-v3-bound-", [
			{ name: "r1", codename: "Chen", role: "reviewer" },
			{ name: "w1", codename: "Ada", role: "worker" },
		]);

		const created = await h.rt.createWf("boss", {
			nodes: {
				audit: { target: "r1", goal: "Audit" },
				fix: { target: "w1", goal: "Fix", writeScope: ["a.ts"] },
			},
			edges: ["audit -> fix (fail, max=2)", "fix -> audit"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId];

		// Fail 1 -> Fix 1
		await h.waitForMemberRunning("r1");
		h.deliverAs("r1", wf()!.nodes.audit!.taskId!, "Fail 1", { verdict: "fail" });
		await h.waitForMemberRunning("w1");
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		h.deliverAs("w1", wf()!.nodes.fix!.taskId!, "Fix 1", {
			onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 10;\n"),
		});

		// Fail 2 -> Fix 2
		await waitFor(() => wf()?.nodes.audit?.activations === 2, 10_000, "audit #2");
		await h.waitForMemberRunning("r1");
		h.deliverAs("r1", wf()!.nodes.audit!.taskId!, "Fail 2", { verdict: "fail" });
		await waitFor(() => wf()?.nodes.fix?.activations === 2, 10_000, "fix #2");
		await h.waitForMemberRunning("w1");
		h.deliverAs("w1", wf()!.nodes.fix!.taskId!, "Fix 2", {
			onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 20;\n"),
		});

		// Fail 3 -> must STOP immediately (fix.activations stays 2, wf.status === "blocked")!
		await waitFor(() => wf()?.nodes.audit?.activations === 3, 10_000, "audit #3");
		await h.waitForMemberRunning("r1");
		h.deliverAs("r1", wf()!.nodes.audit!.taskId!, "Still broken", { verdict: "fail" });

		await waitFor(() => wf()?.status === "blocked", 10_000, "wf blocked");
		expect(wf()!.nodes.fix!.activations).toBe(2);
		expect(existsSync(wtPath), "worktree stays intact for inspection or rework").toBe(true);
		expect(h.bossMessages.some((m) => m.includes(`[WF BLOCKED] ${wfId}`))).toBe(true);
	});

	it("auto-completes pure read-only pipelines with zero finish_wf calls and zero worktree allocation", async () => {
		const h = makeHarness("ordon-v3-ro-", [
			{ name: "r1", codename: "Chen", role: "reviewer" },
			{ name: "w1", codename: "Ada", role: "worker" },
		]);

		// Even when graph contains a write branch `fix`, if `audit` passes on try 1, zero worktree is ever created!
		const created = await h.rt.createWf("boss", {
			nodes: {
				audit: { target: "r1", goal: "Audit" },
				fix: { target: "w1", goal: "Fix if needed" },
			},
			edges: ["audit -> fix (fail, max=1)", "fix -> audit"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("r1");
		const auditTaskId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.audit!.taskId!;
		expect(h.deliverAs("r1", auditTaskId, "Looks clean!", { verdict: "pass" }).ok).toBe(true);

		// Auto-completed and archived with zero finish_wf calls!
		await waitFor(() => !readWorkflowLedger(h.paths).workflows[wfId], 10_000, "auto-archived");
		expect(h.rt.worktreeOf(wfId)).toBeUndefined();
		expect(readWorkflowHistory(h.paths).some((r) => r.id === wfId && r.status === "completed")).toBe(true);
		await waitFor(() => h.bossMessages.some((m) => m.includes(`[WF COMPLETED] ${wfId}`)), 5_000, "WF COMPLETED delivered");
	});

	it("splits disjoint components into independent pipelines with component-level single shortcuts, distinct names, and immediate return", async () => {
		const h = makeHarness("ordon-v3-disjoint-", [
			{ name: "r1", codename: "Chen", role: "reviewer" },
			{ name: "r2", codename: "Lin", role: "reviewer" },
		]);

		const created = await h.rt.createWf("boss", {
			name: "Wave",
			nodes: {
				fast: { target: "r1", goal: "Quick read-only check", title: "Fast probe" },
				slow: { target: "r2", goal: "Slow read-only check" },
			},
			edges: [],
		});
		expect(created.ok, created.message).toBe(true);
		expect(created.wfIds).toHaveLength(2);
		const [fastWfId, slowWfId] = created.wfIds!;

		// Isolated 1-node agent components automatically inherit isSingleShortcut and distinct derived names!
		const fastRec = readWorkflowLedger(h.paths).workflows[fastWfId!]!;
		const slowRec = readWorkflowLedger(h.paths).workflows[slowWfId!]!;
		expect(fastRec.isSingleShortcut).toBe(true);
		expect(slowRec.isSingleShortcut).toBe(true);
		expect(fastRec.name).toBe("Wave · Fast probe");
		expect(slowRec.name).toBe("Wave · slow");
		expect(created.message).toContain(`- Created ${fastWfId}`);
		expect(created.message).toContain(`- Created ${slowWfId}`);

		await h.waitForMemberRunning("r1");
		await h.waitForMemberRunning("r2");
		const fastTaskId = fastRec.nodes.fast!.taskId!;
		h.deliverAs("r1", fastTaskId, "Fast done", { verdict: "pass" });

		// Fast workflow completes and notifies Boss immediately while slow is STILL running!
		await waitFor(() => !readWorkflowLedger(h.paths).workflows[fastWfId!], 10_000, "fast archived");
		expect(readWorkflowLedger(h.paths).workflows[slowWfId!]?.status).toBe("running");
		await waitFor(
			() => h.bossMessages.some((m) => m.includes(`[WF COMPLETED] ${fastWfId}`)),
			5_000,
			"fast WF COMPLETED delivered",
		);

		// Now finish slow too
		const slowTaskId = readWorkflowLedger(h.paths).workflows[slowWfId!]!.nodes.slow!.taskId!;
		h.deliverAs("r2", slowTaskId, "Slow done", { verdict: "pass" });
		await waitFor(() => !readWorkflowLedger(h.paths).workflows[slowWfId!], 10_000, "slow archived");
	});

	it("shares one pipeline worktree across sequential writeA -> writeB with checkpoint commits and incremental writeScope enforcement", async () => {
		const h = makeHarness("ordon-v3-seq-writes-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);

		const created = await h.rt.createWf("boss", {
			nodes: {
				writeA: { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] },
				writeB: { target: "w2", goal: "Edit b.ts", writeScope: ["b.ts"] },
			},
			edges: ["writeA -> writeB"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId];

		// Step 1: writeA edits a.ts -> checkpoint commit lands on ordon/<wfId>
		await h.waitForMemberRunning("w1");
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		const headBeforeA = git(wtPath, ["rev-parse", "HEAD"]);
		const taskA = wf()!.nodes.writeA!.taskId!;
		expect(
			h.deliverAs("w1", taskA, "Updated a.ts", {
				onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 100;\n"),
			}).ok,
		).toBe(true);
		const headAfterA = git(wtPath, ["rev-parse", "HEAD"]);
		expect(headAfterA, "writeA delivery creates a local step checkpoint commit").not.toBe(headBeforeA);

		// Step 2: writeB runs in the SAME worktree with worktreeStartCommit = headAfterA
		await h.waitForMemberRunning("w2");
		expect(h.runMemberDir.get("w2")).toBe(wtPath);
		const taskB = wf()!.nodes.writeB!.taskId!;
		expect(h.rt.assignedTasks.get(taskB)?.worktreeStartCommit).toBe(headAfterA);

		// First try violating writeScope by touching a.ts -> must be REFUSED fail-closed!
		writeFileSync(join(wtPath, "a.ts"), "export const a = 999;\n");
		writeFileSync(join(wtPath, "b.ts"), "export const b = 200;\n");
		const refused = h.deliverAs("w2", taskB, "Touched a.ts too");
		expect(refused.ok).toBe(false);
		expect(refused.text).toContain("outside writeScope");

		// Revert out-of-scope edit to a.ts (restoring writeA's checkpoint version of a.ts), keep b.ts -> SUCCEEDS!
		git(wtPath, ["checkout", "--", "a.ts"]);
		const okB = h.deliverAs("w2", taskB, "Updated b.ts only");
		expect(okB.ok, okB.text).toBe(true);

		await waitFor(() => wf()?.status === "awaiting_settlement", 10_000, "awaiting_settlement");
		expect(wf()!.contributors).toEqual(["w1", "w2"]);

		// Squash merge produces 1 commit containing BOTH a.ts and b.ts!
		const beforeCount = Number(git(h.dir, ["rev-list", "--count", "HEAD"]));
		const fin = await h.rt.finishWf("boss", { wfId, merge: true });
		expect(fin.ok, fin.message).toBe(true);
		expect(Number(git(h.dir, ["rev-list", "--count", "HEAD"]))).toBe(beforeCount + 1);
		expect(readFileSync(join(h.dir, "a.ts"), "utf8")).toContain("export const a = 100;");
		expect(readFileSync(join(h.dir, "b.ts"), "utf8")).toContain("export const b = 200;");
	});

	it("supports same-wfId rework rounds reusing wt/<wfId>, refuses rework while running, and gates update_wf to running workflows", async () => {
		const h = makeHarness("ordon-v3-rework-update-", [
			{ name: "w1", codename: "Ada", role: "worker" },
		]);

		const r1 = await h.rt.createWf("boss", {
			target: "w1",
			goal: "Initial change to a.ts",
			writeScope: ["a.ts"],
		});
		expect(r1.ok, r1.message).toBe(true);
		const wfId = r1.wfId!;
		await h.waitForMemberRunning("w1");
		const wtPath = h.rt.worktreeOf(wfId)!.path;

		// Rework on a still-running wfId -> refused!
		const whileRunning = await h.rt.createWf("boss", { wfId, target: "w1", goal: "Too early" });
		expect(whileRunning.ok).toBe(false);
		expect(whileRunning.message).toContain("still running");

		// update_wf while running -> succeeds!
		const updOk = await h.rt.updateWf("boss", { wfId, writeScope: ["a.ts", "b.ts"] });
		expect(updOk.ok, updOk.message).toBe(true);

		// Finish round 1
		const task1 = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.step!.taskId!;
		expect(
			h.deliverAs("w1", task1, "Round 1 done", {
				onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 11;\n"),
			}).ok,
		).toBe(true);
		await waitFor(() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement", 10_000, "r1 settled");

		// update_wf after returning -> refused, redirects to create_wf({ wfId })!
		const updAfter = await h.rt.updateWf("boss", { wfId, goal: "Change after return" });
		expect(updAfter.ok).toBe(false);
		expect(updAfter.message).toContain(`create_wf({ wfId: "${wfId}"`);

		// Multi-component graph on rework wfId -> refused!
		const multiRework = await h.rt.createWf("boss", {
			wfId,
			nodes: {
				a: { target: "w1", goal: "Rework A" },
				b: { target: "w1", goal: "Rework B" },
			},
		});
		expect(multiRework.ok).toBe(false);
		expect(multiRework.message).toContain("single connected pipeline");

		// Start round 2 on the SAME wfId -> reuses exact same wt/<wfId> with round 1's changes intact!
		const r2 = await h.rt.createWf("boss", {
			wfId,
			target: "w1",
			goal: "Round 2 polish on b.ts",
			writeScope: ["b.ts"],
		});
		expect(r2.ok, r2.message).toBe(true);
		expect(r2.round).toBe(2);
		await h.waitForMemberRunning("w1");
		expect(h.runMemberDir.get("w1")).toBe(wtPath);
		expect(readFileSync(join(wtPath, "a.ts"), "utf8")).toContain("export const a = 11;");

		const task2 = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.step!.taskId!;
		expect(
			h.deliverAs("w1", task2, "Round 2 done", {
				onBeforeDeliver: () => writeFileSync(join(wtPath, "b.ts"), "export const b = 22;\n"),
			}).ok,
		).toBe(true);
		await waitFor(() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement", 10_000, "r2 settled");

		const detail = h.rt.getWfText("boss", { wfId });
		expect(detail).toContain("round #2 (1 rework)");
		expect(detail).toContain("Previous rounds: #1 (awaiting_settlement)");

		const fin = await h.rt.finishWf("boss", { wfId, merge: true });
		expect(fin.ok, fin.message).toBe(true);
		expect(readFileSync(join(h.dir, "a.ts"), "utf8")).toContain("export const a = 11;");
		expect(readFileSync(join(h.dir, "b.ts"), "utf8")).toContain("export const b = 22;");
	});

	it("enforces Boss root closure guard, batch conflict rollback isolation, and blocks failed step turns cleanly", async () => {
		const h = makeHarness("ordon-v3-root-fail-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);

		// Boss root gets a wf-* id
		const root = await h.rt.createWf("boss", { target: "boss", goal: "Ship unified workflows" });
		expect(root.ok, root.message).toBe(true);
		expect(root.wfId).toMatch(/^wf-/);
		const rootId = root.wfId!;

		// Launch a workflow whose step fails without calling deliver
		const failing = await h.rt.createWf("boss", { target: "w1", goal: "Crash turn", writeScope: ["a.ts"] });
		expect(failing.ok).toBe(true);
		const failWfId = failing.wfId!;
		await h.waitForMemberRunning("w1");
		h.failTurnAs("w1", "simulated crash");

		// Workflow becomes blocked, ZERO orphan step rows remain in tasks.json!
		await waitFor(() => readWorkflowLedger(h.paths).workflows[failWfId]?.status === "blocked", 10_000, "blocked on crash");
		expect([...h.rt.assignedTasks.values()].filter((r) => r.target !== "boss")).toHaveLength(0);

		// Closing Boss root while failWfId is open -> REFUSED!
		const earlyClose = await h.rt.finishWf("boss", { wfId: rootId });
		expect(earlyClose.ok).toBe(false);
		expect(earlyClose.message).toContain(failWfId);

		// Batch cancel failWfId + close root works (subordinate settles before Boss root!)
		const cancelSub = await h.rt.finishWf("boss", { wfId: failWfId, outcome: "cancelled" });
		expect(cancelSub.ok, cancelSub.message).toBe(true);

		// Batch merge conflict rollback isolation: create two disconnected workflows touching different vs conflicting lines
		const batch = await h.rt.createWf("boss", {
			nodes: {
				a: { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] },
				b: { target: "w2", goal: "Edit b.ts", writeScope: ["b.ts"] },
			},
		});
		expect(batch.ok, batch.message).toBe(true);
		const [wf1, wf2] = batch.wfIds!;
		await h.waitForMemberRunning("w1");
		await h.waitForMemberRunning("w2");
		const wt1 = h.rt.worktreeOf(wf1!)!.path;
		const wt2 = h.rt.worktreeOf(wf2!)!.path;

		// Create a conflicting commit directly on master for a.ts while wt1 also edits a.ts
		writeFileSync(join(h.dir, "a.ts"), "export const a = 777; // master\n");
		git(h.dir, ["add", "a.ts"]);
		git(h.dir, ["commit", "-m", "master conflict"]);

		h.deliverAs("w1", readWorkflowLedger(h.paths).workflows[wf1!]!.nodes.a!.taskId!, "Conflicting edit", {
			onBeforeDeliver: () => writeFileSync(join(wt1, "a.ts"), "export const a = 888; // wt1\n"),
		});
		h.deliverAs("w2", readWorkflowLedger(h.paths).workflows[wf2!]!.nodes.b!.taskId!, "Clean edit", {
			onBeforeDeliver: () => writeFileSync(join(wt2, "b.ts"), "export const b = 333;\n"),
		});
		await waitFor(
			() =>
				readWorkflowLedger(h.paths).workflows[wf1!]?.status === "awaiting_settlement" &&
				readWorkflowLedger(h.paths).workflows[wf2!]?.status === "awaiting_settlement",
			10_000,
			"both ready",
		);

		const batchFin = await h.rt.finishWf("boss", { items: [{ wfId: wf1! }, { wfId: wf2! }], merge: true });
		expect(batchFin.ok).toBe(false);
		expect(batchFin.succeeded).toBe(1);
		expect(batchFin.failed).toBe(1);
		expect(readFileSync(join(h.dir, "b.ts"), "utf8")).toContain("export const b = 333;");
		expect(readFileSync(join(h.dir, "a.ts"), "utf8")).toContain("export const a = 777;");

		// Clean up conflicting wf1 and close Boss root cleanly
		expect((await h.rt.finishWf("boss", { wfId: wf1!, outcome: "cancelled" })).ok).toBe(true);
		expect((await h.rt.finishWf("boss", { wfId: rootId })).ok).toBe(true);
	});

	it("wait mode=all barrier converges wf-* workflows (explicit targets and bare omitted targets) and formats wf-* in-flight progress", async () => {
		const h = makeHarness("ordon-v3-wait-wf-barrier-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);

		const root = await h.rt.createWf("boss", { target: "boss", goal: "Root objective" });
		const rootId = root.wfId!;
		const batch = await h.rt.createWf("boss", {
			nodes: {
				a: { target: "w1", goal: "Read-only probe A", readOnly: true },
				b: { target: "w2", goal: "Read-only probe B", readOnly: true },
			},
		});
		expect(batch.ok, batch.message).toBe(true);
		const [wf1, wf2] = batch.wfIds!;
		await h.waitForMemberRunning("w1");
		await h.waitForMemberRunning("w2");

		// 1) Bare wait({ mode: "all" }) tracks active wf-* ids (not internal step task ids)
		const bareArmed = h.rt.armWaitBarrier("boss", { mode: "all" });
		expect(bareArmed.armed).toBe(true);
		expect(bareArmed.tracking.sort()).toEqual([wf1!, wf2!].sort());

		// Re-arm with explicit wf-* targets (matching wait({ targets: [wf1, wf2], mode: "all" }))
		h.rt.releaseWaitBarrier("boss", "interrupted", false);
		expect(h.rt.checkBossWait({ tasks: [wf1!, wf2!], mode: "all" }).allowed).toBe(true);
		const armed = h.rt.armWaitBarrier("boss", { tasks: [wf1!, wf2!], mode: "all" });
		expect(armed.armed).toBe(true);
		expect(armed.tracking).toEqual([wf1!, wf2!]);

		// In-flight progress surfaces the active workflow steps
		const progress = h.rt.formatActiveProgress("boss");
		expect(progress).toContain("w2");

		const beforeCount = h.bossMessages.length;
		const t1 = readWorkflowLedger(h.paths).workflows[wf1!]!.nodes.a!.taskId!;
		const t2 = readWorkflowLedger(h.paths).workflows[wf2!]!.nodes.b!.taskId!;

		// First workflow finishes -> buffered, boss is NOT woken early
		h.deliverAs("w1", t1, "Probe A done");
		await waitFor(() => !readWorkflowLedger(h.paths).workflows[wf1!], 5_000, "wf1 auto-completed");
		expect(h.bossMessages.length).toBe(beforeCount);

		// Already-finished wf1 is refused by checkBossWait with a workflow-specific hint
		const finishedCheck = h.rt.checkBossWait({ tasks: [wf1!], mode: "any" });
		expect(finishedCheck.allowed).toBe(false);
		if (!finishedCheck.allowed) expect(finishedCheck.reason).toContain(`Workflow "${wf1!}"`);

		// Second workflow finishes -> barrier releases ONE merged batch receipt containing both wf1 and wf2
		h.deliverAs("w2", t2, "Probe B done");
		await waitFor(
			() =>
				!readWorkflowLedger(h.paths).workflows[wf2!] &&
				h.bossMessages.length > beforeCount &&
				[...h.rt.assignedTasks.values()].filter((r) => r.target !== "boss").length === 0,
			5_000,
			"wf2 auto-completed, step tasks closed, and barrier flushed to boss",
		);
		const wakeText = h.bossMessages.slice(beforeCount).join("\n");
		expect(wakeText).toContain(wf1!);
		expect(wakeText).toContain(wf2!);

		const closeRoot = await h.rt.finishWf("boss", { wfId: rootId });
		expect(closeRoot.ok, closeRoot.message).toBe(true);
	});

	it("workflow-scoped notes survive inner loops and awaiting_settlement rework rounds, surface in [NOTES] & get_wf, and auto-clean on finish_wf; bg_task resolves wfId & step taskId worktrees and binds verification", async () => {
		const h = makeHarness("ordon-v3-wf-notes-bg-", [
			{ name: "w1", codename: "Ada", role: "worker" },
		]);
		mkdirSync(join(h.dir, "scripts"), { recursive: true });
		writeFileSync(join(h.dir, "scripts", "check-smoke.mjs"), "console.log('smoke ok');\n");
		git(h.dir, ["add", "scripts/check-smoke.mjs"]);
		git(h.dir, ["commit", "-m", "add smoke check"]);

		const created = await h.rt.createWf("boss", {
			nodes: {
				fix: { target: "w1", goal: "Fix a.ts", writeScope: ["a.ts"] },
				check: { run: ["node -e \"process.exit(require('fs').readFileSync('a.ts','utf8').includes('PASS') ? 0 : 1)\""] },
			},
			edges: ["fix -> check", "check -> fix (fail, max=2)"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");

		const step1Id = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.fix!.taskId!;
		const wtPath = h.rt.worktreeOf(wfId)!.path;

		// 1) Write workflow-scoped note with wfId while running (including a secret that must be M13-redacted)
		//    Typo/off-duty target must fail closed instead of silently writing an unread key into wf.notes.
		expect(() => h.rt.prependNotes("typo-ghost", "should fail", "boss", wfId)).toThrow(/Unknown or off-duty member/);
		expect(() => h.rt.writeNotes("typo-ghost", "should fail", wfId)).toThrow(/Unknown or off-duty member/);
		expect(readWorkflowLedger(h.paths).workflows[wfId]?.notes?.["typo-ghost"]).toBeUndefined();

		const dest1 = h.rt.prependNotes("w1", "Keep API backwards-compatible token=ghp_1234567890abcdef1234567890abcdef1234", "boss", wfId);
		expect(dest1).toBe(`wf:${wfId}`);
		const ctxRound1 = h.rt.memberContextOf("w1")!.state;
		expect(ctxRound1).toContain(`Workflow notes (${wfId}`);
		expect(ctxRound1).toContain("Keep API backwards-compatible");
		expect(ctxRound1).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");
		expect(ctxRound1).toContain("[REDACTED]");

		// 2) bg_task resolves worktree via running step taskId (reverse-lookup to wfId)
		const bgViaStep = h.rt.runBgTask("boss", {
			action: "start",
			command: "node -e \"console.log('step-ok')\"",
			wfId: step1Id,
			label: "step-ref",
		});
		expect(bgViaStep.ok, bgViaStep.text).toBe(true);
		expect(bgViaStep.task?.dir).toBe(wtPath);
		expect(bgViaStep.task?.taskId).toBe(wfId);
		await waitFor(() => !h.rt.bgTasks.hasRunning("boss"), 10_000, "bgViaStep finished");

		// 3) First deliver fails `check` -> inner loop reactivates `fix` with a brand-new step taskId,
		//    and the workflow-scoped note MUST STILL be present in w1's [NOTES]!
		h.deliverAs("w1", step1Id, "Attempt 1 without PASS", {
			onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 'FAIL';\n"),
		});
		await waitFor(() => {
			const wf = readWorkflowLedger(h.paths).workflows[wfId];
			return wf?.nodes.fix?.activations === 2 && wf.nodes.fix.state === "running";
		}, 10_000, "loop reactivated fix");
		const step2Id = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.fix!.taskId!;
		expect(step2Id).not.toBe(step1Id);
		const ctxAfterLoop = h.rt.memberContextOf("w1")!.state;
		expect(ctxAfterLoop).toContain("Keep API backwards-compatible");

		// 4) Second deliver passes `check` -> workflow enters awaiting_settlement (tasks.json is empty!)
		h.deliverAs("w1", step2Id, "Attempt 2 with PASS", {
			onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 'PASS';\n"),
		});
		await waitFor(() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement", 10_000, "awaiting_settlement");

		// 5) Write another note while awaiting_settlement (no open step task!) — Defect B fixed!
		const dest2 = h.rt.prependNotes("w1", "Round 2 focus: add edge-case comment", "boss", wfId);
		expect(dest2).toBe(`wf:${wfId}`);

		// 6) Run a trustworthy bg_task targeting wfId directly on awaiting_settlement worktree & check verification in get_wf + inspectWorktree
		const bgViaWf = h.rt.runBgTask("boss", {
			action: "start",
			command: "node scripts/check-smoke.mjs",
			wfId,
			label: "wf-verify",
		});
		expect(bgViaWf.ok, bgViaWf.text).toBe(true);
		expect(bgViaWf.task?.dir).toBe(wtPath);
		expect(bgViaWf.task?.taskId).toBe(wfId);
		await waitFor(() => !h.rt.bgTasks.hasRunning("boss"), 10_000, "bgViaWf finished");

		const r1Fp = computeWorktreeContentFingerprint(wtPath);
		expect(r1Fp).toBeTruthy();
		recordTaskVerification(h.paths, step2Id, {
			command: "npx vitest run test/a.test.ts",
			relCwd: ".",
			fingerprint: r1Fp!,
			ok: true,
			exitCode: 0,
			durationMs: 42,
			source: "worker",
			actor: "w1",
			at: Date.now(),
		});

		const detailBeforeRework = h.rt.getWfText("boss", { wfId });
		expect(detailBeforeRework).toContain("[WORKFLOW NOTES]");
		expect(detailBeforeRework).toContain("Round 2 focus: add edge-case comment");
		expect(detailBeforeRework).toContain("Keep API backwards-compatible");
		expect(detailBeforeRework).toContain("[Verification]");
		expect(detailBeforeRework).toMatch(/node scripts\/check-smoke\.mjs\s+PASS/);
		expect(detailBeforeRework).toMatch(/npx vitest run test\/a\.test\.ts\s+PASS/);

		// Disk-side Rack get_wf({ wfId }) must mirror host [Verification] (fresh while worktree matches fingerprint).
		const diskBeforeRework = readMemberTasksFromDisk(h.paths.root, "w1", "worker", wfId, 1);
		expect(diskBeforeRework).toContain("[Verification]");
		expect(diskBeforeRework).toMatch(/node scripts\/check-smoke\.mjs\s+PASS/);
		expect(diskBeforeRework).toMatch(/npx vitest run test\/a\.test\.ts\s+PASS/);

		const inspected = h.rt.inspectWorktree(wfId);
		expect(inspected.ok).toBe(true);
		expect(inspected.message).toContain("[Verification]");
		expect(inspected.message).toContain("node scripts/check-smoke.mjs");

		// 7) Start Round 2 rework -> w1 automatically sees BOTH workflow notes in [NOTES]!
		const rework = await h.rt.createWf("boss", {
			wfId,
			target: "w1",
			goal: "Add edge-case comment to a.ts",
			writeScope: ["a.ts"],
		});
		expect(rework.ok, rework.message).toBe(true);
		await h.waitForMemberRunning("w1");
		const ctxRound2 = h.rt.memberContextOf("w1")!.state;
		expect(ctxRound2).toContain("Round 2 focus: add edge-case comment");
		expect(ctxRound2).toContain("Keep API backwards-compatible");

		const r2StepId = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.step!.taskId!;
		h.deliverAs("w1", r2StepId, "Added comment", {
			onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "// edge-case\nexport const a = 'PASS';\n"),
		});
		await waitFor(() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "awaiting_settlement", 10_000, "round 2 settled");

		// After Round 2 modifies a.ts, both host and disk-side get_wf({ wfId }) retain Round 1 roundsHistory
		// verification entries: `standard` folds stale rows into a 1-line summary, while `detail: "full"` expands every STALE row.
		const hostAfterRound2 = h.rt.getWfText("boss", { wfId });
		const diskAfterRound2 = readMemberTasksFromDisk(h.paths.root, "w1", "worker", wfId, 1);
		for (const view of [hostAfterRound2, diskAfterRound2]) {
			expect(view).toContain("Previous rounds: #1 (awaiting_settlement)");
			expect(view).toContain('prior stale  4 stale runs (pass detail="full" to expand)');
		}
		const hostAfterRound2Full = h.rt.getWfText("boss", { wfId, detail: "full" });
		const diskAfterRound2Full = readMemberTasksFromDisk(
			h.paths.root,
			"w1",
			"worker",
			wfId,
			1,
			undefined,
			undefined,
			undefined,
			"text",
			undefined,
			undefined,
			undefined,
			undefined,
			"full",
		);
		for (const view of [hostAfterRound2Full, diskAfterRound2Full]) {
			expect(view).toContain("Previous rounds: #1 (awaiting_settlement)");
			expect(view).toMatch(/node scripts\/check-smoke\.mjs\s+STALE/);
			expect(view).toMatch(/npx vitest run test\/a\.test\.ts\s+STALE/);
		}
		expect(existsSync(verificationFileOf(h.paths.root, wfId))).toBe(true);
		expect(existsSync(verificationFileOf(h.paths.root, step2Id))).toBe(true);

		// 8) finish_wf(merge: true) archives the workflow and auto-cleans workflow notes + verification files!
		const fin = await h.rt.finishWf("boss", { wfId, merge: true });
		expect(fin.ok, fin.message).toBe(true);
		expect(readWorkflowLedger(h.paths).workflows[wfId]).toBeUndefined();
		expect(existsSync(verificationFileOf(h.paths.root, wfId))).toBe(false);
		expect(existsSync(verificationFileOf(h.paths.root, step2Id))).toBe(false);
		const ctxAfterFinish = h.rt.memberContextOf("w1")!.state;
		expect(ctxAfterFinish).not.toContain("Round 2 focus: add edge-case comment");
		expect(ctxAfterFinish).not.toContain("Keep API backwards-compatible");
	});
});

describe("persistent note seated-member validation", () => {
	it("rejects unknown and off-duty targets without creating orphan note files, and keeps seated-member notes working", async () => {
		const h = makeHarness("ordon-note-seated-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);
		const memberEntries = () => (existsSync(h.paths.members) ? readdirSync(h.paths.members).sort() : []);

		// 1) Unknown target (no wfId) must fail before any path/write/emit.
		const ghostNotes = notesFile(h.paths, "typo-ghost", 1);
		const beforeGhost = memberEntries();
		expect(() => h.rt.writeNotes("typo-ghost", "hello")).toThrow(/Unknown or off-duty member "typo-ghost"/);
		expect(() => h.rt.prependNotes("typo-ghost", "hello")).toThrow(/Unknown or off-duty member "typo-ghost"/);
		expect(memberEntries(), "no orphan member directory may be created for an unknown target").toEqual(beforeGhost);
		expect(existsSync(ghostNotes), "no orphan notes.md may be written for an unknown target").toBe(false);

		// 2) Fired member (off-duty) is likewise rejected with no disk side effect.
		const firedNotes = notesFile(h.paths, "w2", 1);
		expect(existsSync(firedNotes)).toBe(false);
		const fired = await h.rt.fire(["w2"]);
		expect(fired.ok, fired.message).toBe(true);
		const beforeFired = memberEntries();
		expect(() => h.rt.writeNotes("w2", "hello")).toThrow(/Unknown or off-duty member "w2"/);
		expect(() => h.rt.prependNotes("Bob", "hello")).toThrow(/Unknown or off-duty member/);
		expect(memberEntries(), "an off-duty target must not create or modify member directories").toEqual(beforeFired);
		expect(existsSync(firedNotes), "an off-duty target must not get a notes.md").toBe(false);

		// 3) Seated member persistent notes still work (name and codename resolution).
		const replacePath = h.rt.writeNotes("Ada", "handover content");
		expect(existsSync(replacePath) && h.rt.readNotes("w1")?.includes("handover content")).toBe(true);
		const prependPath = h.rt.prependNotes("w1", "second note");
		expect(prependPath).toBe(replacePath);
		const notes = h.rt.readNotes("w1") ?? "";
		expect(notes.includes("handover content") && notes.includes("second note")).toBe(true);
	});
});

describe("workflow step auto-close outcome and FACTS", () => {
	it("does not record an undelivered workflow write step as done or write a completion FACT", async () => {
		const h = makeHarness("ordon-v3-undelivered-write-", [
			{ name: "w1", codename: "Ada", role: "worker" },
		]);
		const created = await h.rt.createWf("boss", {
			target: "w1",
			goal: "Edit a.ts without calling deliver",
			writeScope: ["a.ts"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");
		const stepTask = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.step!.taskId!;

		// Turn ends normally (status done, non-empty reply) but never calls deliver.
		h.failTurnAs("w1", undefined, "I edited a.ts but forgot to call deliver.");
		await waitFor(
			() => readWorkflowLedger(h.paths).workflows[wfId]?.status === "blocked",
			10_000,
			"blocked on undelivered write step",
		);
		expect(readWorkflowLedger(h.paths).workflows[wfId]!.nodes.step!.state).toBe("blocked");

		const hist = readTaskHistory(h.paths).find((r) => r.taskId === stepTask);
		expect(hist, "the auto-closed step must still be archived in task history").toBeTruthy();
		expect(hist?.outcome, "an undelivered write step must not be recorded as done").not.toBe("done");
		expect(
			readFacts(h.paths).some((f) => f.taskId === stepTask),
			"an undelivered write step must not write a completion FACT",
		).toBe(false);
		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("keeps implicit read-only/explorer deliveries recorded as done without writing facts.json", async () => {
		const h = makeHarness("ordon-v3-implicit-readonly-", [
			{ name: "r1", codename: "Chen", role: "reviewer" },
			{ name: "e1", codename: "Eli", role: "explorer" },
		]);

		for (const [member, goal, reply] of [
			["r1", "Audit a.ts read-only", "Audit passed: no issues in a.ts."],
			["e1", "Explore a.ts read-only", "Exploration complete: no follow-up needed."],
		] as const) {
			const created = await h.rt.createWf("boss", { target: member, goal });
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			await h.waitForMemberRunning(member);
			const stepTask = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.step!.taskId!;

			// A read-only/explorer turn may end with a reply only: engine treats it as an implicit delivery.
			h.failTurnAs(member, undefined, reply);
			await waitFor(() => !readWorkflowLedger(h.paths).workflows[wfId], 10_000, `${member} workflow auto-completed`);
			expect(readWorkflowHistory(h.paths).find((r) => r.id === wfId)?.status).toBe("completed");
			const hist = readTaskHistory(h.paths).find((r) => r.taskId === stepTask);
			expect(hist?.outcome, `${member} implicit read-only delivery must stay done`).toBe("done");
			expect(
				readFacts(h.paths),
				`${member} implicit read-only delivery must not write retired facts.json`,
			).toEqual([]);
		}
	});
});

describe("writable verdict gate routing", () => {
	it("blocks on fail when a writable gate node has only a pass edge, while pass still routes", async () => {
		const h = makeHarness("ordon-v3-write-gate-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "w2", codename: "Bob", role: "worker" },
		]);

		// 1) Writable gate node with explicit pass edge only: fail verdict must block the workflow (no fail edge handles it).
		const first = await h.rt.createWf("boss", {
			nodes: {
				fix: { target: "w1", goal: "Apply fix", writeScope: ["a.ts"] },
				after: { target: "w2", goal: "Follow-up after pass", writeScope: ["b.ts"] },
			},
			edges: ["fix -> after (pass)"],
		});
		expect(first.ok, first.message).toBe(true);
		const wfId = first.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId];
		await h.waitForMemberRunning("w1");
		const fixTask = wf()!.nodes.fix!.taskId!;
		const wtPath = h.rt.worktreeOf(wfId)!.path;
		expect(
			h.deliverAs("w1", fixTask, "Could not apply the fix", {
				verdict: "fail",
				onBeforeDeliver: () => writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n"),
			}).ok,
		).toBe(true);
		await waitFor(() => wf()?.status === "blocked", 10_000, "blocked on fail without a fail edge");
		expect(wf()!.nodes.fix!.state).toBe("blocked");
		expect(wf()!.nodes.fix!.blockReason).toMatch(/returned fail/);
		expect(h.runPrompts.filter((p) => p.member === "w2"), "the pass branch must not run on fail").toHaveLength(0);
		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);

		// 2) The same writable gate node still routes the pass edge on a pass verdict.
		const second = await h.rt.createWf("boss", {
			nodes: {
				fix: { target: "w1", goal: "Apply fix", writeScope: ["a.ts"] },
				after: { target: "w2", goal: "Follow-up after pass", writeScope: ["b.ts"] },
			},
			edges: ["fix -> after (pass)"],
		});
		expect(second.ok, second.message).toBe(true);
		const wfId2 = second.wfId!;
		const wf2 = () => readWorkflowLedger(h.paths).workflows[wfId2];
		await h.waitForMemberRunning("w1");
		const fixTask2 = wf2()!.nodes.fix!.taskId!;
		const wtPath2 = h.rt.worktreeOf(wfId2)!.path;
		expect(
			h.deliverAs("w1", fixTask2, "Fixed", {
				verdict: "pass",
				onBeforeDeliver: () => writeFileSync(join(wtPath2, "a.ts"), "export const a = 3;\n"),
			}).ok,
		).toBe(true);
		await h.waitForMemberRunning("w2");
		const afterTask = wf2()!.nodes.after!.taskId!;
		expect(
			h.deliverAs("w2", afterTask, "Followed up", {
				onBeforeDeliver: () => writeFileSync(join(wtPath2, "b.ts"), "export const b = 2;\n"),
			}).ok,
		).toBe(true);
		await waitFor(() => wf2()?.status === "awaiting_settlement", 10_000, "pass edge routed and workflow settled");
	});

	it("Target Trinity: create_wf routes department names (and dept:<name>) to sitting managers across Boss/Manager hierarchy, blocks vacant/cross-level departments, and routes pool names via pool scheduler", async () => {
		const h = makeHarness("wf-dept-pool-targets", [
			{ name: "m_eng", codename: "Mia", role: "manager", department: "eng" },
			{ name: "m_sub", codename: "Sam", role: "manager", department: "sub", parentDepartment: "eng" },
			{ name: "m_qa", codename: "Quinn", role: "manager", department: "qa" },
			{ name: "pw1", codename: "Ada", role: "worker", department: "" },
			{ name: "pw2", codename: "Bo", role: "worker", department: "" },
		]);
		const poolRes = await h.rt.handlePoolAction("boss", {
			action: "create",
			name: "fix-pool",
			role: "worker",
			members: ["pw1", "pw2"],
		});
		expect(poolRes.ok, poolRes.message).toBe(true);

		// 1) Boss dispatches by bare department name ("eng") -> routes directly to sitting manager m_eng.
		const bossEng = await h.rt.createWf("boss", { target: "eng", goal: "Coordinate eng milestone" });
		expect(bossEng.ok, bossEng.message).toBe(true);
		const engWf = readWorkflowLedger(h.paths).workflows[bossEng.wfId!]!;
		expect(engWf.nodes.step!.target).toBe("m_eng");
		await h.waitForMemberRunning("m_eng");
		expect((await h.rt.finishWf("boss", { wfId: bossEng.wfId!, outcome: "cancelled" })).ok).toBe(true);

		// 2) Boss dispatches by explicit dept: prefix inside graph nodes -> routes to m_eng.
		const bossPrefix = await h.rt.createWf("boss", {
			nodes: { lead: { target: "dept:eng", goal: "Lead eng stream" } },
		});
		expect(bossPrefix.ok, bossPrefix.message).toBe(true);
		expect(readWorkflowLedger(h.paths).workflows[bossPrefix.wfId!]!.nodes.lead!.target).toBe("m_eng");
		expect((await h.rt.finishWf("boss", { wfId: bossPrefix.wfId!, outcome: "cancelled" })).ok).toBe(true);

		// 3) Boss targeting L2 sub-department ("sub") under sitting L1 manager is blocked without overrideManager, allowed with overrideManager: true.
		const bossSkipBlocked = await h.rt.createWf("boss", { target: "sub", goal: "Skip level" });
		expect(bossSkipBlocked.ok).toBe(false);
		expect(bossSkipBlocked.message).toMatch(/overrideManager|sitting manager|eng/i);
		const bossSkipOverride = await h.rt.createWf("boss", { target: "sub", goal: "Urgent override", overrideManager: true });
		expect(bossSkipOverride.ok, bossSkipOverride.message).toBe(true);
		expect(readWorkflowLedger(h.paths).workflows[bossSkipOverride.wfId!]!.nodes.step!.target).toBe("m_sub");
		expect((await h.rt.finishWf("boss", { wfId: bossSkipOverride.wfId!, outcome: "cancelled" })).ok).toBe(true);

		// 4) L1 manager dispatches to direct sub-department ("sub") and sibling peer department ("qa") by name,
		// while self ("eng") and sub-manager upward ("eng") are refused by authorize().
		const mgrToSub = await h.rt.createWf("m_eng", { target: "sub", goal: "Sub-dept task" });
		expect(mgrToSub.ok, mgrToSub.message).toBe(true);
		expect(readWorkflowLedger(h.paths).workflows[mgrToSub.wfId!]!.nodes.step!.target).toBe("m_sub");
		expect((await h.rt.finishWf("m_eng", { wfId: mgrToSub.wfId!, outcome: "cancelled" })).ok).toBe(true);

		const mgrToSibling = await h.rt.createWf("m_eng", { target: "qa", goal: "Sibling dept check" });
		expect(mgrToSibling.ok, mgrToSibling.message).toBe(true);
		expect(readWorkflowLedger(h.paths).workflows[mgrToSibling.wfId!]!.nodes.step!.target).toBe("m_qa");
		expect((await h.rt.finishWf("m_eng", { wfId: mgrToSibling.wfId!, outcome: "cancelled" })).ok).toBe(true);

		const mgrToSelf = await h.rt.createWf("m_eng", { target: "eng", goal: "Self loop" });
		expect(mgrToSelf.ok).toBe(false);
		const subToParent = await h.rt.createWf("m_sub", { target: "eng", goal: "Upward dispatch" });
		expect(subToParent.ok).toBe(false);

		// 5) Boss dispatches by pool name ("fix-pool") -> scheduled via pool idle-claim to pw1 or pw2.
		const bossPool = await h.rt.createWf("boss", { target: "fix-pool", goal: "Pool item", writeScope: ["a.ts"] });
		expect(bossPool.ok, bossPool.message).toBe(true);
		const poolWf = readWorkflowLedger(h.paths).workflows[bossPool.wfId!]!;
		expect(poolWf.nodes.step!.target).toBe("fix-pool");
		expect(["pw1", "pw2"]).toContain(poolWf.nodes.step!.assignedMember);
		expect((await h.rt.finishWf("boss", { wfId: bossPool.wfId!, outcome: "cancelled" })).ok).toBe(true);

		// 6) Vacant department fails closed with actionable lead appointment hint.
		expect((await h.rt.fire(["m_qa"])).ok).toBe(true);
		const vacantRes = await h.rt.createWf("boss", { target: "qa", goal: "Vacant dept" });
		expect(vacantRes.ok).toBe(false);
		expect(vacantRes.message).toMatch(/vacant/i);
		expect(vacantRes.message).toContain('dept({ action: "lead"');
	});

	it("Pool rework affinity: rework rounds and inner fail-loops strictly route back to the original claimer (waiting if busy without blocking other pool work, and falling back if fired)", async () => {
		const h = makeHarness("wf-pool-rework-affinity", [
			{ name: "pw1", codename: "Ada", role: "worker", department: "" },
			{ name: "pw2", codename: "Bo", role: "worker", department: "" },
		]);
		h.rt.pool.releaseMemberDir = async () => {};
		h.rt.pool.setMemberWriteScope = async () => {};
		h.rt.start();
		expect(
			(
				await h.rt.handlePoolAction("boss", {
					action: "create",
					name: "fix-pool",
					role: "worker",
					members: ["pw1", "pw2"],
				})
			).ok,
		).toBe(true);

		// Round 1: launch wf1 on fix-pool -> one worker (original) claims it, writes a.ts, and delivers.
		const r1 = await h.rt.createWf("boss", {
			nodes: { fix: { target: "fix-pool", goal: "Implement v1", writeScope: ["a.ts"] } },
		});
		expect(r1.ok, r1.message).toBe(true);
		const wf1Id = r1.wfId!;
		const wf1 = () => readWorkflowLedger(h.paths).workflows[wf1Id]!;
		const original = wf1().nodes.fix!.assignedMember!;
		const other = original === "pw1" ? "pw2" : "pw1";
		expect(wf1().poolRoutes?.["fix-pool"]).toBe(original);
		expect(wf1().poolRoutes?.["fix-pool:fix"]).toBe(original);

		await h.waitForMemberRunning(original);
		const wt1 = h.rt.worktreeOf(wf1Id)!.path;
		expect(
			h.deliverAs(original, wf1().nodes.fix!.taskId!, "Implemented v1", {
				onBeforeDeliver: () => writeFileSync(join(wt1, "a.ts"), "export const a = 10;\n"),
			}).ok,
		).toBe(true);
		await waitFor(
			() => wf1().status === "awaiting_settlement" && h.rt.tracker.get(original)?.state === "idle",
			10_000,
			"wf1 awaiting settlement and original idle",
		);

		// Round 2 (both idle, original has newer lastEventAt): Boss reworks wf1 using shortcut `{ wfId, target: "fix-pool" }`
		// -> MUST route strictly back to `original`, NOT `other`!
		const r2 = await h.rt.createWf("boss", {
			wfId: wf1Id,
			target: "fix-pool",
			goal: "Rework v2: tighten edge case",
			writeScope: ["a.ts"],
		});
		expect(r2.ok, r2.message).toBe(true);
		expect(wf1().nodes.step!.assignedMember).toBe(original);
		await h.waitForMemberRunning(original);
		expect(
			h.deliverAs(original, wf1().nodes.step!.taskId!, "Fixed edge case", {
				onBeforeDeliver: () => writeFileSync(join(wt1, "a.ts"), "export const a = 20;\n"),
			}).ok,
		).toBe(true);
		await waitFor(() => wf1().status === "awaiting_settlement", 10_000, "wf1 round 2 awaiting settlement");

		// Round 3 (original is BUSY on an unrelated task, `other` is IDLE):
		// Put `original` busy via a direct workflow wfBusy.
		const busy = await h.rt.createWf("boss", { target: original, goal: "Busy task", writeScope: ["b.ts"] });
		expect(busy.ok, busy.message).toBe(true);
		const busyWfId = busy.wfId!;
		await h.waitForMemberRunning(original);

		// Boss reworks wf1 on fix-pool while `original` is busy and `other` is idle:
		// MUST wait pinned to `original` instead of letting `other` steal wf1!
		const r3 = await h.rt.createWf("boss", {
			wfId: wf1Id,
			target: "fix-pool",
			goal: "Rework v3 while original busy",
			writeScope: ["a.ts"],
		});
		expect(r3.ok, r3.message).toBe(true);
		expect(wf1().nodes.step!.assignedMember).toBeUndefined();

		// Meanwhile an unrelated brand-new pool task wfNew MUST still be claimed immediately by idle `other` (no head-of-line block).
		const wfNew = await h.rt.createWf("boss", { target: "fix-pool", goal: "Unrelated task", writeScope: ["c.ts"] });
		expect(wfNew.ok, wfNew.message).toBe(true);
		expect(readWorkflowLedger(h.paths).workflows[wfNew.wfId!]!.nodes.step!.assignedMember).toBe(other);
		await h.waitForMemberRunning(other);

		// Once `original` delivers its busy task, drainPoolQueue routes wf1 Round 3 straight back to `original`!
		const busyTaskId = readWorkflowLedger(h.paths).workflows[busyWfId]!.nodes.step!.taskId!;
		const busyWt = h.rt.worktreeOf(busyWfId)!.path;
		const busyDeliver = h.deliverAs(original, busyTaskId, "Done busy task", {
			onBeforeDeliver: () => writeFileSync(join(busyWt, "b.ts"), "export const b = 99;\n"),
		});
		expect(busyDeliver.ok).toBe(true);
		await waitFor(
			() => wf1().nodes.step?.assignedMember === original,
			10_000,
			"pinned rework claimed by original once idle",
		);
		await h.waitForMemberRunning(original);
		expect(
			h.deliverAs(original, wf1().nodes.step!.taskId!, "Completed v3", {
				onBeforeDeliver: () => writeFileSync(join(wt1, "a.ts"), "export const a = 30;\n"),
			}).ok,
		).toBe(true);
		await waitFor(() => wf1().status === "awaiting_settlement", 10_000, "wf1 round 3 awaiting settlement");

		// Clean up unrelated workflows so `other` becomes idle.
		const wfNewTaskId = readWorkflowLedger(h.paths).workflows[wfNew.wfId!]!.nodes.step!.taskId!;
		const wfNewWt = h.rt.worktreeOf(wfNew.wfId!)!.path;
		expect(
			h.deliverAs(other, wfNewTaskId, "Done unrelated task", {
				onBeforeDeliver: () => writeFileSync(join(wfNewWt, "c.ts"), "export const c = 1;\n"),
			}).ok,
		).toBe(true);
		await waitFor(
			() =>
				readWorkflowLedger(h.paths).workflows[wfNew.wfId!]?.status === "awaiting_settlement" &&
				h.rt.tracker.get(other)?.state === "idle",
			10_000,
			"wfNew awaiting settlement and other idle",
		);
		const cancelNew = await h.rt.finishWf("boss", { wfId: wfNew.wfId!, outcome: "cancelled" });
		expect(cancelNew.ok, cancelNew.message).toBe(true);
		const cancelBusy = await h.rt.finishWf("boss", { wfId: busyWfId, outcome: "cancelled" });
		expect(cancelBusy.ok, cancelBusy.message).toBe(true);

		// Inner fail-loop affinity: a fresh workflow `fix -> gate -> fix (fail, max=1)` routes the failed retry
		// strictly back to the original claimer even though `other` is also idle.
		const loopRes = await h.rt.createWf("boss", {
			nodes: {
				fix: { target: "fix-pool", goal: "Write ok.txt", writeScope: ["ok.txt"] },
				gate: { run: ["test -f ok.txt && grep -q PASS ok.txt"] },
			},
			edges: ["fix -> gate", "gate -> fix (fail, max=1)"],
		});
		expect(loopRes.ok, loopRes.message).toBe(true);
		const loopWfId = loopRes.wfId!;
		const loopWf = () => readWorkflowLedger(h.paths).workflows[loopWfId]!;
		const loopOriginal = loopWf().nodes.fix!.assignedMember!;
		await h.waitForMemberRunning(loopOriginal);
		const loopWt = h.rt.worktreeOf(loopWfId)!.path;
		expect(
			h.deliverAs(loopOriginal, loopWf().nodes.fix!.taskId!, "Attempt 1 (fails gate)", {
				onBeforeDeliver: () => writeFileSync(join(loopWt, "ok.txt"), "FAIL\n"),
			}).ok,
		).toBe(true);
		await waitFor(
			() => loopWf().nodes.fix?.activations === 2 && loopWf().nodes.fix?.assignedMember === loopOriginal,
			10_000,
			"inner fail-loop returned to original claimer",
		);
		await h.waitForMemberRunning(loopOriginal);
		expect(
			h.deliverAs(loopOriginal, loopWf().nodes.fix!.taskId!, "Attempt 2 (passes gate)", {
				onBeforeDeliver: () => writeFileSync(join(loopWt, "ok.txt"), "PASS\n"),
			}).ok,
		).toBe(true);
		await waitFor(
			() => loopWf().status === "awaiting_settlement" && h.rt.tracker.get(loopOriginal)?.state === "idle",
			10_000,
			"inner fail-loop settled and loopOriginal idle",
		);
		const cancelLoop = await h.rt.finishWf("boss", { wfId: loopWfId, outcome: "cancelled" });
		expect(cancelLoop.ok, cancelLoop.message).toBe(true);

		// Graceful fallback: if `original` is fired, Round 4 rework on fix-pool falls back cleanly to `other`.
		expect((await h.rt.fire([original])).ok).toBe(true);
		const r4 = await h.rt.createWf("boss", {
			wfId: wf1Id,
			target: "fix-pool",
			goal: "Rework v4 after original left",
			writeScope: ["a.ts"],
		});
		expect(r4.ok, r4.message).toBe(true);
		expect(wf1().nodes.step!.assignedMember).toBe(other);
		await h.waitForMemberRunning(other);
		expect(
			h.deliverAs(other, wf1().nodes.step!.taskId!, "Completed v4 fallback", {
				onBeforeDeliver: () => writeFileSync(join(wt1, "a.ts"), "export const a = 40;\n"),
			}).ok,
		).toBe(true);
		await waitFor(() => wf1().status === "awaiting_settlement", 10_000, "wf1 round 4 awaiting settlement");
		const cancelWf1 = await h.rt.finishWf("boss", { wfId: wf1Id, outcome: "cancelled" });
		expect(cancelWf1.ok, cancelWf1.message).toBe(true);
	});

	it("Parallel same-round pool shards run concurrently across idle pool members (never serialized by workflow-level poolRoutes) and (always) read-only fan-in delivers without verdict", async () => {
		const h = makeHarness("ordon-wf-parallel-shards-", [
			{ name: "r1", codename: "Rev1", role: "reviewer" },
			{ name: "r2", codename: "Rev2", role: "reviewer" },
			{ name: "r3", codename: "Rev3", role: "reviewer" },
			{ name: "w1", codename: "Synth", role: "worker" },
		]);
		h.rt.pool.releaseMemberDir = async () => {};
		h.rt.pool.setMemberWriteScope = async () => {};
		h.rt.start();

		expect(
			(
				await h.rt.handlePoolAction("boss", {
					action: "create",
					name: "rev-pool",
					role: "reviewer",
					members: ["r1", "r2", "r3"],
				})
			).ok,
		).toBe(true);

		// Three parallel read-only shards in ONE workflow all targeting `rev-pool` and joining unconditionally into `synth`.
		const res = await h.rt.createWf("boss", {
			nodes: {
				p1: { target: "rev-pool", goal: "Recon shard 1" },
				p2: { target: "rev-pool", goal: "Recon shard 2" },
				p3: { target: "rev-pool", goal: "Recon shard 3" },
				synth: { target: "w1", goal: "Synthesize all 3 shards", writeScope: ["a.ts"] },
			},
			edges: ["p1 -> synth (always)", "p2 -> synth (always)", "p3 -> synth (always)"],
		});
		expect(res.ok, res.message).toBe(true);
		const wfId = res.wfId!;
		const wf = () => readWorkflowLedger(h.paths).workflows[wfId]!;

		// All 3 shards MUST be claimed immediately by 3 DISTINCT pool members (zero serialization onto one member!).
		const assigned = [wf().nodes.p1!.assignedMember, wf().nodes.p2!.assignedMember, wf().nodes.p3!.assignedMember];
		expect(assigned.every(Boolean)).toBe(true);
		expect(new Set(assigned).size).toBe(3);
		await Promise.all([
			h.waitForMemberRunning("r1"),
			h.waitForMemberRunning("r2"),
			h.waitForMemberRunning("r3"),
		]);

		// All 3 unconditional `(always)` read-only shards deliver cleanly WITHOUT an explicit `verdict`!
		for (const nodeId of ["p1", "p2", "p3"] as const) {
			const node = wf().nodes[nodeId]!;
			const del = h.deliverAs(node.assignedMember!, node.taskId!, `Findings from ${nodeId}`);
			expect(del.ok, `${nodeId} deliver without verdict must succeed: ${del.text ?? ""}`).toBe(true);
		}

		// Once all 3 shards finish, the join barrier fires `synth` automatically with all 3 upstream outputs.
		await h.waitForMemberRunning("w1");
		const synthTaskId = wf().nodes.synth!.taskId!;
		const synthText = h.rt.assignedTasks.get(synthTaskId)?.text ?? "";
		expect(synthText).toContain("Findings from p1");
		expect(synthText).toContain("Findings from p2");
		expect(synthText).toContain("Findings from p3");

		const synthWt = h.rt.worktreeOf(wfId)!.path;
		expect(
			h.deliverAs("w1", synthTaskId, "Synthesized all 3 shards", {
				onBeforeDeliver: () => writeFileSync(join(synthWt, "a.ts"), "export const a = 123;\n"),
			}).ok,
		).toBe(true);
		await waitFor(() => wf().status === "awaiting_settlement", 10_000, "fan-in workflow awaiting settlement");
		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("update_wf graph edit supports top-level workflow title and shared goal/context on added/patched agent nodes (preserving independent isolation)", async () => {
		const h = makeHarness("ordon-v3-update-graph-shared-", [
			{ name: "w1", codename: "Ada", role: "worker" },
			{ name: "r1", codename: "Chen", role: "reviewer" },
			{ name: "e1", codename: "Eli", role: "explorer" },
		]);
		const created = await h.rt.createWf("boss", {
			title: "Initial title",
			nodes: {
				work: { target: "w1", goal: "Edit a.ts", writeScope: ["a.ts"] },
			},
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await h.waitForMemberRunning("w1");

		// Top-level goal/context without `nodes` must still be refused so nothing is silently dropped.
		const noNodes = await h.rt.updateWf("boss", {
			wfId,
			addEdges: ["work -> work"],
			goal: "Stray without nodes",
		});
		expect(noNodes.ok).toBe(false);
		expect(noNodes.message).toContain("single-node fields (goal)");

		// Graph edit with `nodes` + top-level `title`, `goal`, `context`:
		// - updates wf.name to "Renamed workflow";
		// - injects [WORKFLOW GOAL] into added/patched agent nodes (both `rev` and clean-room `blind`);
		// - injects shared `context` ONLY into non-independent `rev` (never `blind`);
		// - leaves `{ run }` node `gate` and untouched running node `work` alone.
		const patched = await h.rt.updateWf("boss", {
			wfId,
			title: "Renamed workflow",
			goal: "Ship safe a.ts fix with full verification",
			context: "Check edge cases in a.ts only",
			nodes: {
				gate: { run: ["node -e 'process.exit(0)'"], title: "Smoke gate" },
				rev: { target: "r1", goal: "Review a.ts diff", context: "Own review note" },
				blind: { target: "e1", independent: true },
			},
			addEdges: ["work -> gate", "gate -> rev", "rev -> blind"],
		});
		expect(patched.ok, patched.message).toBe(true);

		const wf = readWorkflowLedger(h.paths).workflows[wfId]!;
		expect(wf.name).toBe("Renamed workflow");
		expect(wf.nodes.work?.context).toBeUndefined();
		expect(wf.nodes.gate?.title).toBe("Smoke gate");
		expect(wf.nodes.rev?.context).toContain("[WORKFLOW GOAL — overall objective for reference; complete only your assigned step goal]");
		expect(wf.nodes.rev?.context).toContain("Ship safe a.ts fix with full verification");
		expect(wf.nodes.rev?.context).toContain("Check edge cases in a.ts only");
		expect(wf.nodes.rev?.context).toContain("Own review note");
		expect(wf.nodes.blind?.context).toContain("[WORKFLOW GOAL");
		expect(wf.nodes.blind?.context).toContain("Ship safe a.ts fix with full verification");
		expect(wf.nodes.blind?.context).not.toContain("Check edge cases in a.ts only");

		expect((await h.rt.finishWf("boss", { wfId, outcome: "cancelled" })).ok).toBe(true);
	});

	it("dispatches 60 concurrent parallel read-only pipelines across a 60-member pool with zero duplicate claims and fast board-cached context broadcast", async () => {
		const members = Array.from({ length: 60 }, (_, idx) => ({
			name: `e${idx + 1}`,
			codename: `Exp${idx + 1}`,
			role: "explorer" as const,
		}));
		const h = makeHarness("ordon-wf-60-concurrency-", members);
		const poolCreated = await h.rt.handlePoolAction("boss", {
			action: "create",
			name: "research-pool",
			role: "explorer",
			members: members.map((m) => m.name),
		});
		expect(poolCreated.ok, poolCreated.message).toBe(true);

		const nodes: Record<string, { target: string; goal: string; readOnly: boolean }> = {};
		for (let i = 1; i <= 60; i += 1) {
			nodes[`shard_${i}`] = {
				target: "research-pool",
				goal: `Investigate independent shard #${i}`,
				readOnly: true,
			};
		}

		const created = await h.rt.createWf("boss", {
			title: "60-shard parallel investigation",
			nodes,
		});
		expect(created.ok, created.message).toBe(true);
		expect(created.wfIds?.length).toBe(60);

		// Wait until all 60 distinct pool members have claimed and started their respective tasks in parallel.
		await waitFor(() => h.runPrompts.length === 60, 10_000, "all 60 pool members running");
		const claimedMembers = new Set(h.runPrompts.map((item) => item.member));
		expect(claimedMembers.size).toBe(60);

		// Verify context broadcast across 60 live members + 60 active workflows completes cleanly.
		h.rt.broadcastMemberContexts(false);

		const cancelItems = created.wfIds!.map((id) => ({ wfId: id, outcome: "cancelled" as const }));
		const settled = await h.rt.finishWf("boss", { items: cancelItems });
		expect(settled.ok, settled.message).toBe(true);
	});
});
