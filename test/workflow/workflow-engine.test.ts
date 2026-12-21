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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { notesFile, stewardPaths } from "../../src/project/paths.ts";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { DeliverableVerdict } from "../../src/workflow/deliverable.ts";
import { readFacts } from "../../src/workflow/facts.ts";
import { readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskHistory } from "../../src/workflow/task-history.ts";
import { recordTaskVerification, verificationFileOf } from "../../src/workflow/verification-store.ts";
import { computeWorktreeContentFingerprint } from "../../src/workflow/worktree-fingerprint.ts";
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
	writeFileSync(join(dir, "b.ts"), "export const b = 1;\n", "utf8");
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

interface Harness {
	dir: string;
	paths: ReturnType<typeof stewardPaths>;
	rt: StewardRuntime;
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
	members: Array<{ name: string; codename: string; role: "worker" | "reviewer" | "explorer" | "manager"; department?: string }>,
): Harness {
	const dir = initGitRepo(prefix);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		members.map((m) => ({ name: m.name, codename: m.codename, role: m.role, department: m.department ?? "" })),
	);
	saveTeam(paths, team);

	const bossMessages: string[] = [];
	const runMemberDir = new Map<string, string>();
	const runPrompts: Array<{ member: string; prompt: string }> = [];
	const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string; error?: string }) => void>();

	const rt = new StewardRuntime({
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
	rt.pool.setMemberDir = async (member: string, targetDir: string) => {
		runMemberDir.set(member, targetDir);
	};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
	rt.pool.runTask = async (member: string, prompt: string) => {
		runPrompts.push({ member, prompt });
		return await new Promise<{ status: "done" | "failed"; text: string; error?: string }>((resolve) => {
			gates.set(member, resolve);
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
		const h = makeHarness("steward-v3-nested-loop-", [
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
		const h = makeHarness("steward-v3-bound-", [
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
		const h = makeHarness("steward-v3-ro-", [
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
		expect(h.bossMessages.some((m) => m.includes(`[WF COMPLETED] ${wfId}`))).toBe(true);
	});

	it("splits disjoint components into independent pipelines with component-level single shortcuts, distinct names, and immediate return", async () => {
		const h = makeHarness("steward-v3-disjoint-", [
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
		expect(h.bossMessages.some((m) => m.includes(`[WF COMPLETED] ${fastWfId}`))).toBe(true);

		// Now finish slow too
		const slowTaskId = readWorkflowLedger(h.paths).workflows[slowWfId!]!.nodes.slow!.taskId!;
		h.deliverAs("r2", slowTaskId, "Slow done", { verdict: "pass" });
		await waitFor(() => !readWorkflowLedger(h.paths).workflows[slowWfId!], 10_000, "slow archived");
	});

	it("shares one pipeline worktree across sequential writeA -> writeB with checkpoint commits and incremental writeScope enforcement", async () => {
		const h = makeHarness("steward-v3-seq-writes-", [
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

		// Step 1: writeA edits a.ts -> checkpoint commit lands on steward/<wfId>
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
		const h = makeHarness("steward-v3-rework-update-", [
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
		const h = makeHarness("steward-v3-root-fail-", [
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
		const h = makeHarness("steward-v3-wait-wf-barrier-", [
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
		const h = makeHarness("steward-v3-wf-notes-bg-", [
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

		// After Round 2 modifies a.ts, both host and disk-side get_wf({ wfId }) must retain Round 1 roundsHistory
		// verification entries AND mark them STALE against the live worktree fingerprint.
		const hostAfterRound2 = h.rt.getWfText("boss", { wfId });
		const diskAfterRound2 = readMemberTasksFromDisk(h.paths.root, "w1", "worker", wfId, 1);
		for (const view of [hostAfterRound2, diskAfterRound2]) {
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
		const h = makeHarness("steward-note-seated-", [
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
		const h = makeHarness("steward-v3-undelivered-write-", [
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

	it("keeps implicit read-only/explorer deliveries recorded as done with a completion FACT", async () => {
		const h = makeHarness("steward-v3-implicit-readonly-", [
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
				readFacts(h.paths).some((f) => f.taskId === stepTask),
				`${member} implicit read-only delivery must still write a completion FACT`,
			).toBe(true);
		}
	});
});

describe("writable verdict gate routing", () => {
	it("blocks on fail when a writable gate node has only a pass edge, while pass still routes", async () => {
		const h = makeHarness("steward-v3-write-gate-", [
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
});
