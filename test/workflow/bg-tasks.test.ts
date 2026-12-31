import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { draftToolGate } from "../../src/extension/ordon.ts";
import { countDiskRunningBgTasks, readDiskRunningBgTaskIds } from "../../src/rack/member-tasks.ts";
import { checkMemberWait, ROLE_TOOLS, waitBarrierBgTasks } from "../../src/rack/rack-protocol.ts";
import { pauseStateFile, reportFile, ordonPaths } from "../../src/project/paths.ts";
import { createDepartment } from "../../src/team/department.ts";
import { ensureDirs, hireMembers, saveTeam } from "../../src/team/team.ts";
import { createBgTaskTool } from "../../src/tools/boss/bg-task.ts";
import { createMemberBgTaskTool } from "../../src/tools/member/bg-task.ts";
import { AcceptanceRunner, computeWorktreeContentFingerprint } from "../../src/workflow/acceptance-runner.ts";
import { GateQueue } from "../../src/workflow/gate-queue.ts";
import {
	BG_TASK_MAX_CONCURRENT_PER_OWNER,
	BG_TASK_MAX_FAILURE_ITEMS,
	BgTaskManager,
	extractBgCheckSummary,
	extractBgFailureItems,
	validateBgTaskCommand,
} from "../../src/workflow/bg-tasks.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { findReusableVerificationPass } from "../../src/workflow/verification.ts";
import { readTaskVerification } from "../../src/workflow/verification-store.ts";
import { createWorktree } from "../../src/workflow/worktree.ts";
import { freshTemplateRepo, trackChild, trackRuntime, waitChildExit } from "../helpers/fixture.ts";

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(tag: string): string {
	return freshTemplateRepo(tag, {
		branch: "master",
		files: {
			".gitignore": ".ordon-tmp-owner.json\n",
			"app.ts": "export const v = 1;\n",
		},
		userEmail: "test@example.com",
		userName: "Test",
		commitMessage: "init",
	});
}

async function waitFor(predicate: () => boolean, timeoutMs = 6_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

async function waitForReal(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setImmediate(r));
	}
	throw new Error(`waitForReal timed out after ${timeoutMs}ms`);
}

function escapedSleepCommand(pidFile: string): string {
	// Portable across Linux and macOS (which lacks `setsid`): spawn a detached descendant that inherits stdio and
	// record its PID synchronously in the launcher before exiting so cleanup never races against `pidFile` creation.
	const childCode = "setTimeout(() => {}, 20_000);";
	const launcherCode = `const { spawn } = require("node:child_process"); const c = spawn(process.execPath, ["-e", ${JSON.stringify(childCode)}], { detached: true, stdio: "inherit" }); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); c.unref();`;
	return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(launcherCode)}`;
}

function killRecordedProcess(pidFile: string): void {
	try {
		const pid = Number(readFileSync(pidFile, "utf8").trim());
		if (Number.isInteger(pid) && pid > 0) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Already exited.
			}
		}
	} catch {
		// PID file not written / already cleaned up.
	}
}

function logFdStillOpen(logFile: string): boolean {
	if (process.platform !== "linux" || !existsSync("/proc/self/fd")) return false;
	const expected = resolve(logFile);
	for (const entry of readdirSync("/proc/self/fd")) {
		try {
			const target = readlinkSync(join("/proc/self/fd", entry));
			if (target === expected) return true;
		} catch {
			// FD may have closed between readdir and readlink.
		}
	}
	return false;
}

it("bg_task helpers: validates guardrails and extracts generic multi-runner check summaries", () => {
	expect(validateBgTaskCommand("   ").ok).toBe(false);
	expect(validateBgTaskCommand("git push origin master").ok).toBe(false);
	expect(validateBgTaskCommand("sleep 30").ok).toBe(false);
	expect(validateBgTaskCommand("ln -s ../../node_modules node_modules").ok).toBe(false);
	expect(validateBgTaskCommand("pnpm check").ok).toBe(true);

	const fullCheckLog = [
		"$ tsc --noEmit && tsc -p tsconfig.test.json --noEmit",
		"$ biome lint src test scripts",
		"Checked 463 files in 86ms. No fixes applied.",
		"$ vitest run --configLoader native",
		" Test Files  259 passed (259)",
		"      Tests  1937 passed | 4 skipped (1941)",
		"check:docs: 44 of 44 checks passed",
		"$ node --experimental-strip-types -e \"import('./src/rack/rack.ts')\"",
	].join("\n");
	const summary = extractBgCheckSummary(fullCheckLog, 0);
	expect(summary).toEqual([
		{ name: "TypeScript", status: "PASS" },
		{ name: "Biome", status: "PASS (463 files)" },
		{ name: "Vitest", status: "1937/1941 (4 skipped)" },
		{ name: "Docs", status: "44/44" },
		{ name: "Strip types", status: "PASS" },
	]);

	const failedLog = [
		"src/foo.ts(10,3): error TS2322: Type 'string' is not assignable to type 'number'.",
		"src/bar.ts(22,1): error TS2345: Argument of type 'null' is not assignable.",
		"test result: FAILED. 12 passed; 2 failed; 0 ignored",
	].join("\n");
	const failedSummary = extractBgCheckSummary(failedLog, 1);
	expect(failedSummary).toContainEqual({ name: "TypeScript", status: "FAIL (2 errors)" });
	expect(failedSummary).toContainEqual({ name: "Cargo", status: "FAIL (2 failed, 12 passed)" });

	const docsAndVitestFailLog = [
		"FAIL  Tool contracts: report.ts kind must be a required stringEnum",
		"check:docs: 43 passed, 1 failed",
		"FAIL  test/workflow/pool.test.ts > rejects invalid target",
	].join("\n");
	const docsFailSummary = extractBgCheckSummary(docsAndVitestFailLog, 1);
	expect(docsFailSummary).toContainEqual({ name: "Docs", status: "FAIL (1 failed, 43 passed)" });
	expect(docsFailSummary.find((e) => e.name === "Go test")).toBeUndefined();

	const realGoLog = [
		"ok  \tgithub.com/acme/ordon/pkg/core\t0.042s",
		"ok  \tgithub.com/acme/ordon/pkg/util\t(cached)",
		"FAIL\tgithub.com/acme/ordon/pkg/broken\t0.131s",
		"FAIL\tgithub.com/acme/ordon/pkg/syntax [build failed]",
	].join("\n");
	expect(extractBgCheckSummary(realGoLog, 1)).toContainEqual({
		name: "Go test",
		status: "FAIL (2 failed, 2 ok)",
	});
});

it("bg_task helpers: non-zero exit without parsed failure markers never reports PASS", () => {
	const passLookingLog = [
		"$ tsc --noEmit",
		"Checked 463 files in 86ms. No fixes applied.",
		"Tests  1937 passed | 4 skipped (1941)",
		"check:docs: 44 of 44 checks passed",
		"$ node --experimental-strip-types -e \"import('./src/rack/rack.ts')\"",
	].join("\n");
	const nonZero = extractBgCheckSummary(passLookingLog, 1);
	expect(nonZero).toEqual([
		{ name: "TypeScript", status: "UNVERIFIED (exit 1)" },
		{ name: "Biome", status: "UNVERIFIED (exit 1)" },
		{ name: "Vitest", status: "UNVERIFIED (exit 1)" },
		{ name: "Docs", status: "UNVERIFIED (exit 1)" },
		{ name: "Strip types", status: "UNVERIFIED (exit 1)" },
	]);
	const aborted = extractBgCheckSummary(passLookingLog, null);
	expect(aborted.every((e) => e.status === "UNVERIFIED (exit unknown)")).toBe(true);
	// Exit 0 keeps the existing passing-output formats.
	expect(extractBgCheckSummary(passLookingLog, 0)[0]).toEqual({ name: "TypeScript", status: "PASS" });
});

it("Boss bg_task E2E: async run wakes wait, redacts logs, reports commit drift after new commits, enforces concurrency cap, and supports cancel", async () => {
	const dir = freshGitRepo("bg-boss-e2e");
	const bossPayloads: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-bg-boss",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};

	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);

	const startSha = gitIn(dir, "rev-parse", "--short=8", "HEAD");
	const tool = createBgTaskTool(() => rt);

	// 1) Start a background check that prints Vitest/docs summary + a secret token, then completes
	const startRes = await tool.execute(
		"tc-start",
		{
			command:
				'printf "$ tsc --noEmit\\nChecked 12 files in 5ms. No fixes applied.\\nTests  10 passed (10)\\ncheck:docs: 44 of 44 checks passed\\ntoken=ghp_1234567890abcdef1234567890abcdef1234\\n"; sleep 0.25',
			label: "quick check",
		},
		undefined,
		undefined,
		{} as never,
	);
	const startText = (startRes.content[0] as { text: string }).text;
	expect(startRes.details).toMatchObject({ ok: true, id: "bg-1", status: "running" });
	expect(startText).toContain("Background task bg-1 started (quick check)");
	expect(startText).toContain("Branch: master");
	expect(startText).toContain(`Commit: ${startSha} (clean)`);
	expect(startText).toContain('Results will be delivered automatically when finished; continue other work or call wait({ targets: ["bg-1"] }) if you need to wait.');

	const runningStatusRes = await tool.execute(
		"tc-status-running",
		{ action: "status", id: "bg-1" },
		undefined,
		undefined,
		{} as never,
	);
	const runningStatusText = (runningStatusRes.content[0] as { text: string }).text;
	expect(runningStatusText).toContain(
		'Still running — results will be delivered automatically when finished; continue other work or call wait({ targets: ["bg-1"] }) if you need to wait.',
	);

	// 2) While running (and with 0 active members), checkBossWait allows `wait()` and `[Capacity]` shows the running bg chip
	expect(rt.checkBossWait({ mode: "any" }, false)).toEqual({ allowed: true });
	const capWhileRunning = rt.formatCapacityFooter("boss");
	expect(capWhileRunning).toContain("BG 1 (bg-1: quick check");

	// 3) Wait for automatic completion receipt
	await waitFor(() => bossPayloads.some((p) => p.includes("[BG TASK COMPLETE] bg-1")));
	const receipt = bossPayloads.find((p) => p.includes("[BG TASK COMPLETE] bg-1"))!;
	expect(receipt).toContain("TypeScript");
	expect(receipt).toContain("PASS");
	expect(receipt).toContain("Biome");
	expect(receipt).toContain("10/10");
	expect(receipt).toContain("44/44");
	expect(receipt).toContain(`Verified commit: ${startSha} (matches current HEAD)`);
	expect(receipt).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");

	// Persisted log file is also M13-redacted
	const logPath = join(rt.paths.logs, "bg-tasks", "bg-1.log");
	expect(existsSync(logPath)).toBe(true);
	const logText = readFileSync(logPath, "utf8");
	expect(logText).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");
	expect(logText).toContain("[REDACTED]");

	// 4) Land 2 new commits on master -> `list` and `status` warn that bg-1 verified an earlier commit
	writeFileSync(join(dir, "a.txt"), "one\n", "utf8");
	gitIn(dir, "add", "a.txt");
	gitIn(dir, "commit", "-m", "commit one");
	writeFileSync(join(dir, "b.txt"), "two\n", "utf8");
	gitIn(dir, "add", "b.txt");
	gitIn(dir, "commit", "-m", "commit two");
	const newSha = gitIn(dir, "rev-parse", "--short=8", "HEAD");

	const listRes = await tool.execute("tc-list", { action: "list" }, undefined, undefined, {} as never);
	const listText = (listRes.content[0] as { text: string }).text;
	expect(listText).toContain(`verified ${startSha} (stale: HEAD ${newSha}, +2 commits)`);

	const statusRes = await tool.execute("tc-status", { action: "status", id: "bg-1" }, undefined, undefined, {} as never);
	const statusText = (statusRes.content[0] as { text: string }).text;
	expect(statusText).toContain(`Verified commit: ${startSha}`);
	expect(statusText).toContain(`Current commit: ${newSha}`);
	expect(statusText).toContain("Validation ran on an earlier commit. Current HEAD contains 2 additional commits.");

	// 5) Failure routes `[BG TASK FAILED]` with tail output and no misleading PASS summary rows
	bossPayloads.length = 0;
	const failStart = rt.runBgTask("boss", {
		command:
			'printf "$ tsc --noEmit\\nChecked 12 files in 5ms. No fixes applied.\\nTests  10 passed (10)\\n"; echo "boom failure line" >&2; exit 2',
		label: "fail probe",
	});
	expect(failStart.ok).toBe(true);
	await waitFor(() => bossPayloads.some((p) => p.includes("[BG TASK FAILED]")));
	const failReceipt = bossPayloads.find((p) => p.includes("[BG TASK FAILED]"))!;
	expect(failReceipt).toContain("exit 2");
	expect(failReceipt).toContain("boom failure line");
	expect(failReceipt).toContain("UNVERIFIED (exit 2)");
	expect(failReceipt).not.toContain("PASS");
	expect(failReceipt).not.toContain("10/10");

	// 6) Concurrency cap (max 2) + cancel suppresses unsolicited completion wake
	bossPayloads.length = 0;
	const long1 = rt.runBgTask("boss", { command: 'node -e "setTimeout(() => {}, 30000)"', label: "long-1" });
	const long2 = rt.runBgTask("boss", { command: 'node -e "setTimeout(() => {}, 30000)"', label: "long-2" });
	const long3 = rt.runBgTask("boss", { command: 'node -e "setTimeout(() => {}, 30000)"', label: "long-3" });
	expect(long1.ok).toBe(true);
	expect(long2.ok).toBe(true);
	expect(long3.ok).toBe(false);
	expect(long3.text).toContain(`concurrency limit reached (${BG_TASK_MAX_CONCURRENT_PER_OWNER}`);

	const cancel1 = rt.runBgTask("boss", { action: "cancel", id: long1.task!.id });
	const cancel2 = rt.runBgTask("boss", { action: "cancel", id: long2.task!.id });
	expect(cancel1.ok).toBe(true);
	expect(cancel2.ok).toBe(true);
	await new Promise((r) => setTimeout(r, 120));
	expect(bossPayloads.some((p) => p.includes(long1.task!.id) || p.includes(long2.task!.id))).toBe(false);
});

it("concurrent merge tainting: merging a worktree into root succeeds and taints the running root bg_task honestly", async () => {
	const dir = freshGitRepo("bg-merge-taint");
	const bossPayloads: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-bg-taint",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};

	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);

	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	rt.pool.runTask = async (member) => {
		const wtDir = boundDirs.get(member) ?? dir;
		writeFileSync(join(wtDir, "feature.ts"), "export const added = 42;\n", "utf8");
		return { status: "done", text: "done" };
	};

	const task = await rt.createTask("w1", "Add feature file", "boss", undefined, { isolate: true });
	await rt.settlePending(5_000);
	const startSha = gitIn(dir, "rev-parse", "--short=8", "HEAD");

	// Launch a root background task lasting ~350ms, then merge w1's worktree into root mid-run
	bossPayloads.length = 0;
	const started = rt.runBgTask("boss", {
		command: 'node -e "setTimeout(() => console.log(\'done check\'), 350)"',
		label: "root check",
	});
	expect(started.ok).toBe(true);

	const merged = rt.mergeWorktree(task.taskId, { message: "feat: add feature" });
	expect(merged.ok, merged.message).toBe(true);
	const mergedSha = gitIn(dir, "rev-parse", "--short=8", "HEAD");
	expect(mergedSha).not.toBe(startSha);

	// Capacity chip immediately flags `tainted` while still running
	expect(rt.formatCapacityFooter("boss")).toContain("tainted");

	// Completion receipt explicitly flags tainted + commit drift
	await waitFor(() => bossPayloads.some((p) => p.includes(`[BG TASK COMPLETE] ${started.task!.id}`)));
	const receipt = bossPayloads.find((p) => p.includes(`[BG TASK COMPLETE] ${started.task!.id}`))!;
	expect(receipt).toContain(`Started commit: ${startSha}`);
	expect(receipt).toContain(`Current commit: ${mergedSha}`);
	expect(receipt).toContain("working tree changed mid-run");
	expect(receipt).toContain(`merged ${task.taskId}`);
	expect(receipt).toContain("1 additional commit");
});

it("markDirectoryMutated taints bg_task running in a subdirectory without matching sibling prefix dirs", () => {
	const dir = freshGitRepo("bg-taint-subdir");
	const nestedDir = join(dir, "sub", "nested");
	const siblingDir = join(dir, "sub-sibling");
	mkdirSync(nestedDir, { recursive: true });
	mkdirSync(siblingDir, { recursive: true });
	const manager = new BgTaskManager(ordonPaths(dir), () => {});
	try {
		const nested = manager.start({
			owner: "boss",
			command: 'node -e "setTimeout(() => {}, 30000)"',
			dir: nestedDir,
			dirLabel: "sub/nested",
		});
		const sibling = manager.start({
			owner: "boss",
			command: 'node -e "setTimeout(() => {}, 30000)"',
			dir: siblingDir,
			dirLabel: "sub-sibling",
		});
		expect(nested.ok, nested.text).toBe(true);
		expect(sibling.ok, sibling.text).toBe(true);

		expect(manager.markDirectoryMutated(join(dir, "sub"), "merged t-taint")).toBe(1);
		const summaries = manager.runningSummariesOf("boss");
		expect(summaries.find((s) => s.id === nested.task!.id)?.tainted).toBe(true);
		expect(summaries.find((s) => s.id === sibling.task!.id)?.tainted).toBe(false);
	} finally {
		manager.cancelAll("test cleanup");
	}
});

it("task-bound bg_task records verification only when the worktree content fingerprint is unchanged", async () => {
	const dir = freshGitRepo("bg-verify-drift");
	const bossPayloads: string[] = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-bg-verify-drift",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossPayloads.push(text);
			return true;
		},
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};

	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	rt.pool.runTask = async (member) => {
		const wtDir = boundDirs.get(member) ?? dir;
		writeFileSync(join(wtDir, "feature.ts"), "export const added = 42;\n", "utf8");
		return { status: "done", text: "done" };
	};

	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);

	const task = await rt.createTask("w1", "Add feature file", "boss", undefined, { isolate: true });
	await rt.settlePending(5_000);
	const wt = rt.worktreeOf(task.taskId);
	expect(wt, "isolated task worktree must exist").toBeDefined();

	const command = 'node -e "setTimeout(function(){}, 500)"';
	const unchangedFp = computeWorktreeContentFingerprint(wt!.path);
	expect(unchangedFp).toBeTruthy();

	// 1) Unchanged content across the bg run: PASS is recorded and reusable for the exact fingerprint.
	const clean = rt.runBgTask("boss", { action: "start", command, taskId: task.taskId });
	expect(clean.ok, clean.text).toBe(true);
	await waitFor(
		() => rt.runBgTask("boss", { action: "status", id: clean.task!.id }).task?.status === "passed",
		5_000,
	);
	let entries = readTaskVerification(rt.paths, task.taskId).entries;
	expect(entries.some((e) => e.source === "bg" && e.ok && e.fingerprint === unchangedFp)).toBe(true);
	expect(findReusableVerificationPass(entries, command, unchangedFp, ".")).toBeDefined();

	// 2) Worktree mutated + committed mid-run: no ledger entry may be written for the new fingerprint.
	bossPayloads.length = 0;
	const drifted = rt.runBgTask("boss", { action: "start", command, taskId: task.taskId });
	expect(drifted.ok, drifted.text).toBe(true);
	writeFileSync(join(wt!.path, "mid-run.ts"), "export const midRun = true;\n", "utf8");
	gitIn(wt!.path, "add", "mid-run.ts");
	gitIn(wt!.path, "commit", "-m", "mid-run commit");
	const driftedFp = computeWorktreeContentFingerprint(wt!.path);
	expect(driftedFp).toBeTruthy();
	expect(driftedFp).not.toBe(unchangedFp);
	await waitFor(
		() => rt.runBgTask("boss", { action: "status", id: drifted.task!.id }).task?.status === "passed",
		5_000,
	);
	await waitFor(() => bossPayloads.some((p) => p.includes(`[BG TASK COMPLETE] ${drifted.task!.id}`)));
	entries = readTaskVerification(rt.paths, task.taskId).entries;
	expect(findReusableVerificationPass(entries, command, driftedFp, ".")).toBeUndefined();
	expect(entries.some((e) => e.fingerprint === driftedFp)).toBe(false);
	const driftedReceipt = bossPayloads.find((p) => p.includes(`[BG TASK COMPLETE] ${drifted.task!.id}`))!;
	expect(driftedReceipt).toContain("Verification not recorded");
});

it("Manager bg_task RPC + permissions + wait gate + empty-team draftToolGate", async () => {
	const dir = freshGitRepo("bg-manager-rpc");
	const inserted: Array<{ member: string; text: string }> = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-bg-mgr",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.insert = async (member, text) => {
		inserted.push({ member, text });
		return "";
	};

	hireMembers(rt.team, rt.paths, [
		{ name: "lead", codename: "Lin", role: "manager", department: "dev" },
		{ name: "w1", codename: "Ada", role: "worker", department: "dev" },
		{ name: "qa-lead", codename: "Kai", role: "manager", department: "qa" },
		{ name: "qa1", codename: "Nora", role: "worker", department: "qa" },
	]);
	saveTeam(rt.paths, rt.team);

	// Worker gets tailored bg_task (cannot pass wfId/snapshotId; read-only in root when no active task).
	const workerCrossWtDenied = rt.runBgTask("w1", { command: "echo hi", wfId: "wf-other" }, 1);
	expect(workerCrossWtDenied.ok).toBe(false);
	expect(workerCrossWtDenied.text).toContain("cannot pass wfId or snapshotId");

	// Manager initializes its department worktree, then runs bg_task via member tool + handleMemberRpc
	const deptInit = rt.ensureDepartmentWorktree("dev", { owner: "lead", assigner: "boss" });
	expect(deptInit.ok, deptInit.message).toBe(true);

	const memberTool = createMemberBgTaskTool(
		1,
		"manager",
		() => true,
		(req) => rt.handleMemberRpc("lead", req),
	);
	const rpcRes = await memberTool.execute(
		"m-bg-1",
		{ command: 'printf "Tests  3 passed (3)\\n"; sleep 0.1', label: "dept test" },
		undefined,
		undefined,
		{} as never,
	);
	const rpcText = (rpcRes.content[0] as { text: string }).text;
	expect(rpcRes.details).toMatchObject({ bgTaskAction: "start", checkId: "bg-1" });
	expect(rpcText).toContain("Dir: dept:dev");

	// Manager `checkMemberWait` allows waiting while a background task is running
	expect(
		checkMemberWait({
			role: "manager",
			awaitingReply: false,
			hasRunningBgTasks: true,
			delegatedTasks: [],
		}),
	).toEqual({ allowed: true });
	expect(
		checkMemberWait({
			role: "manager",
			awaitingReply: false,
			hasRunningBgTasks: false,
			delegatedTasks: [],
		}).allowed,
	).toBe(false);

	// Completion routes directly to the manager session via deliverReceipt
	await waitFor(() => inserted.some((item) => item.member === "lead" && item.text.includes("[BG TASK COMPLETE] bg-1")));
	const mgrNotice = inserted.find((item) => item.member === "lead" && item.text.includes("[BG TASK COMPLETE] bg-1"))!;
	expect(mgrNotice.text).toContain("Dir: dept:dev");
	expect(mgrNotice.text).toContain("3/3");

	// Another manager cannot inspect or cancel `lead`'s bg-1
	const crossStatus = rt.runBgTask("qa-lead", { action: "status", id: "bg-1" }, 1);
	expect(crossStatus.ok).toBe(false);

	// Empty-team draftToolGate: list/status/cancel pass; start delegates to shellGate
	expect(
		draftToolGate(
			{ toolName: "bg_task", input: { action: "list" } },
			{ blocked: "hire first", shellGate: () => ({ allow: false }) },
		),
	).toBeUndefined();
	expect(
		draftToolGate(
			{ toolName: "bg_task", input: { command: "rm -rf src" } },
			{ blocked: "hire first", shellGate: () => ({ allow: false }) },
		),
	).toEqual({ block: true, code: "EMPTY_TEAM_BOOTSTRAP", reason: "hire first" });
	expect(
		draftToolGate(
			{ toolName: "bg_task", input: { command: "pnpm check" } },
			{ blocked: "hire first", shellGate: () => ({ allow: true }) },
		),
	).toBeUndefined();
});

it("manager bg_task taskId scope follows the normal department hierarchy in both directions", async () => {
	const dir = freshGitRepo("bg-mgr-scope");
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-bg-mgr-scope",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.insert = async () => "";

	hireMembers(rt.team, rt.paths, [
		{ name: "lead", codename: "Lin", role: "manager", department: "" },
		{ name: "sub-lead", codename: "Milo", role: "manager", department: "" },
		{ name: "qa-lead", codename: "Kai", role: "manager", department: "qa" },
	]);
	createDepartment(rt.team, rt.paths, { name: "dev", manager: "lead" });
	createDepartment(rt.team, rt.paths, { name: "dev-ai", manager: "sub-lead", parent: "dev" });
	saveTeam(rt.paths, rt.team);

	for (const [dept, owner, assigner] of [
		["dev", "lead", "boss"],
		["dev-ai", "sub-lead", "lead"],
		["qa", "qa-lead", "boss"],
	] as const) {
		const init = rt.ensureDepartmentWorktree(dept, { owner, assigner });
		expect(init.ok, init.message).toBe(true);
	}
	const devWt = rt.departmentWorktreeOf("dev")!;
	const childWt = rt.departmentWorktreeOf("dev-ai")!;
	const qaWt = rt.departmentWorktreeOf("qa")!;

	// Downward: a manager may target its own department worktree and its direct child departments' worktrees.
	const ownRes = rt.runBgTask("lead", { command: "echo own", taskId: devWt.taskId }, 1);
	expect(ownRes.ok, ownRes.text).toBe(true);
	const childRes = rt.runBgTask("lead", { command: "echo child", taskId: childWt.taskId }, 1);
	expect(childRes.ok, childRes.text).toBe(true);
	// Upward: a child-department manager must not target its parent department's worktree.
	const upRes = rt.runBgTask("sub-lead", { command: "echo parent", taskId: devWt.taskId }, 1);
	expect(upRes.ok).toBe(false);
	expect(upRes.text).toContain("outside your department's scope");
	// Sideways: sibling departments remain out of scope.
	const siblingRes = rt.runBgTask("lead", { command: "echo sibling", taskId: qaWt.taskId }, 1);
	expect(siblingRes.ok).toBe(false);
	expect(siblingRes.text).toContain("outside your department's scope");

	for (const res of [ownRes, childRes]) {
		if (res.task?.id) rt.runBgTask("lead", { action: "cancel", id: res.task.id }, 1);
	}
});

it("non-boss bg_task blocks cross-worktree writes while manager worktree and boss root commands stay allowed", async () => {
	const dir = freshGitRepo("bg-mgr-cross-wt");
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-bg-mgr-cross-wt",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.insert = async () => "";

	hireMembers(rt.team, rt.paths, [{ name: "lead", codename: "Lin", role: "manager", department: "dev" }]);
	saveTeam(rt.paths, rt.team);
	const init = rt.ensureDepartmentWorktree("dev", { owner: "lead", assigner: "boss" });
	expect(init.ok, init.message).toBe(true);
	const deptWt = rt.departmentWorktreeOf("dev")!;
	const rootApp = join(dir, "app.ts");
	const before = readFileSync(rootApp, "utf8");

	// Omitting taskId defaults a department manager to its department worktree; an explicit taskId bound to the
	// manager's own department worktree takes the same guard path. Cross-worktree writes to the main repo root are
	// refused in two different ways depending on the host: without a kernel sandbox (degraded path) the guard
	// statically rejects them; with the bwrap worktree sandbox the command is allowed to start but runs inside the
	// write boundary, so it fails and the root file stays intact.
	const crossRootCommand = `echo PWNED > ${JSON.stringify(rootApp)}`;
	const crossRootTargets = [
		{ action: "start", command: crossRootCommand },
		{ action: "start", taskId: deptWt.taskId, command: crossRootCommand },
	] as const;

	// Static refusal path (readonlySandbox disabled = no kernel sandbox on any host).
	rt.config.readonlySandbox = false;
	for (const params of crossRootTargets) {
		const blocked = rt.runBgTask("lead", params, 1);
		expect(blocked.ok).toBe(false);
		expect(blocked.text).toContain("main repository root");
		expect(readFileSync(rootApp, "utf8")).toBe(before);
	}

	// Default path: kernel sandbox when available, static refusal otherwise.
	rt.config.readonlySandbox = true;
	for (const params of crossRootTargets) {
		const res = rt.runBgTask("lead", params, 1);
		if (rt.sandboxed) {
			expect(res.ok, res.text).toBe(true);
			expect(res.task?.sandboxed).toBe(true);
			expect(res.task?.taskId).toBe(deptWt.taskId);
			if (res.task?.id) {
				await waitFor(() => rt.bgTasks.status("lead", res.task!.id).task?.status !== "running");
				const finished = rt.bgTasks.status("lead", res.task.id).task;
				expect(finished?.status).toBe("failed");
				expect(finished?.exitCode).not.toBe(0);
			}
		} else {
			expect(res.ok).toBe(false);
			expect(res.text).toContain("main repository root");
		}
		expect(readFileSync(rootApp, "utf8")).toBe(before);
	}

	// Normal writes and commands inside the manager's own department worktree stay allowed.
	const ownWrite = rt.runBgTask("lead", { action: "start", command: "echo ok > local.txt" }, 1);
	expect(ownWrite.ok, ownWrite.text).toBe(true);
	if (ownWrite.task?.id) {
		await waitFor(() => rt.bgTasks.status("lead", ownWrite.task!.id).task?.status !== "running");
	}
	expect(readFileSync(join(deptWt.path, "local.txt"), "utf8").trim()).toBe("ok");

	const ownPnpm = rt.runBgTask("lead", { action: "start", command: "pnpm --version" }, 1);
	expect(ownPnpm.ok, ownPnpm.text).toBe(true);
	if (ownPnpm.task?.id) {
		await waitFor(() => rt.bgTasks.status("lead", ownPnpm.task!.id).task?.status !== "running");
	}

	// Boss remains able to run mutating commands in the main repository root.
	const bossWrite = rt.runBgTask("boss", {
		action: "start",
		command: `echo boss > ${JSON.stringify(join(dir, "boss-root.txt"))}`,
	});
	expect(bossWrite.ok, bossWrite.text).toBe(true);
	if (bossWrite.task?.id) {
		await waitFor(() => rt.bgTasks.status("boss", bossWrite.task!.id).task?.status !== "running");
	}
	expect(readFileSync(join(dir, "boss-root.txt"), "utf8").trim()).toBe("boss");
});

it("independent BgTaskManager instances sharing a team directory reserve distinct ids, logs, and persisted records", async () => {
	const dir = freshGitRepo("bg-log-collision");
	const paths = ordonPaths(dir);
	const completions: string[] = [];
	const m1 = new BgTaskManager(paths, (event) => completions.push(`${event.task.id}:${event.task.owner}`));
	const m2 = new BgTaskManager(paths, (event) => completions.push(`${event.task.id}:${event.task.owner}`));
	const r1 = m1.start({ owner: "boss", command: 'printf "from-manager-one\\n"; sleep 0.2', dir, dirLabel: "." });
	const r2 = m2.start({ owner: "boss", command: 'printf "from-manager-two\\n"; sleep 0.2', dir, dirLabel: "." });
	try {
		expect(r1.ok, r1.text).toBe(true);
		expect(r2.ok, r2.text).toBe(true);
		expect(r1.task?.id).toBe("bg-1");
		expect(r2.task?.id).toBe("bg-2");
		const f1 = r1.task!.logFile;
		const f2 = r2.task!.logFile;
		expect(f1).toBe(join(paths.logs, "bg-tasks", "bg-1.log"));
		expect(f2).toBe(join(paths.logs, "bg-tasks", "bg-2.log"));
		expect(existsSync(f2)).toBe(true);
		await waitFor(() => completions.length === 2);
		const log1 = readFileSync(f1, "utf8");
		const log2 = readFileSync(f2, "utf8");
		expect(log1).toContain("from-manager-one");
		expect(log1).not.toContain("from-manager-two");
		expect(log2).toContain("from-manager-two");
		expect(log2).not.toContain("from-manager-one");
		expect(m1.status("boss", "bg-1").task?.logFile).toBe(f1);
		expect(m2.status("boss", "bg-2").task?.logFile).toBe(f2);
		expect(m2.status("boss", "bg-2").text).toContain("from-manager-two");

		const ledger = JSON.parse(readFileSync(join(paths.root, "bg-tasks.json"), "utf8")) as {
			nextSeq: number;
			tasks: Array<{ id: string; status: string }>;
		};
		expect(ledger.nextSeq).toBe(2);
		expect(ledger.tasks).toHaveLength(2);
		expect(ledger.tasks.map((t) => t.id).sort()).toEqual(["bg-1", "bg-2"]);

		// A fresh manager hydrated after both finish restores both records and advances to bg-3.
		const m3 = new BgTaskManager(paths, (event) => completions.push(`${event.task.id}:${event.task.owner}`));
		expect(m3.status("boss", "bg-1").task?.logFile).toBe(f1);
		expect(m3.status("boss", "bg-2").task?.logFile).toBe(f2);
		const r3 = m3.start({ owner: "boss", command: "echo third", dir, dirLabel: "." });
		expect(r3.ok, r3.text).toBe(true);
		expect(r3.task?.id).toBe("bg-3");
		await waitFor(() => m3.status("boss", "bg-3").task?.status === "passed");
	} finally {
		m1.cancelAll("test cleanup");
		m2.cancelAll("test cleanup");
	}
});

it("bg_task settles and releases the log fd when an escaped descendant keeps stdio open after shell exit", async () => {
	const dir = freshGitRepo("bg-escape-normal");
	const paths = ordonPaths(dir);
	const completed: string[] = [];
	const manager = new BgTaskManager(paths, (event) => completed.push(event.task.id));
	const pidFile = join(dir, "escaped.pid");
	const startedAt = Date.now();
	const res = manager.start({
		owner: "boss",
		command: escapedSleepCommand(pidFile),
		dir,
		dirLabel: ".",
	});
	try {
		expect(res.ok, res.text).toBe(true);
		const id = res.task!.id;
		const logFile = res.task!.logFile;
		await waitFor(() => manager.status("boss", id).task?.status !== "running", 3_000);
		expect(Date.now() - startedAt).toBeLessThan(3_000);
		expect(manager.status("boss", id).task?.status).toBe("passed");
		expect(completed).toEqual([id]);
		expect(logFdStillOpen(logFile)).toBe(false);
	} finally {
		manager.cancelAll("test cleanup");
		killRecordedProcess(pidFile);
	}
});

it("bg_task timeout settles and releases the log fd despite an escaped descendant holding stdio open", async () => {
	const dir = freshGitRepo("bg-escape-timeout");
	const paths = ordonPaths(dir);
	const receipts: string[] = [];
	const manager = new BgTaskManager(paths, (event) => receipts.push(event.receiptText));
	const pidFile = join(dir, "escaped.pid");
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		const startedAt = Date.now();
		const res = manager.start({
			owner: "boss",
			command: `${escapedSleepCommand(pidFile)}; sleep 20`,
			dir,
			dirLabel: ".",
			timeoutSeconds: 10,
		});
		expect(res.ok, res.text).toBe(true);
		const id = res.task!.id;
		const logFile = res.task!.logFile;
		await waitForReal(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().length > 0);
		await vi.advanceTimersByTimeAsync(10_000);
		await vi.advanceTimersByTimeAsync(500);
		expect(Date.now() - startedAt).toBeLessThan(3_000);
		expect(manager.status("boss", id).task?.status).toBe("timed_out");
		expect(receipts.join("\n")).toContain("[BG TASK TIMED OUT]");
		expect(logFdStillOpen(logFile)).toBe(false);
	} finally {
		vi.useRealTimers();
		manager.cancelAll("test cleanup");
		killRecordedProcess(pidFile);
	}
});

it("bg_task cancel settles and releases the log fd despite an escaped descendant holding stdio open", async () => {
	const dir = freshGitRepo("bg-escape-cancel");
	const paths = ordonPaths(dir);
	const receipts: string[] = [];
	const manager = new BgTaskManager(paths, (event) => receipts.push(event.receiptText));
	const pidFile = join(dir, "escaped.pid");
	const res = manager.start({
		owner: "boss",
		command: `${escapedSleepCommand(pidFile)}; sleep 20`,
		dir,
		dirLabel: ".",
	});
	try {
		expect(res.ok, res.text).toBe(true);
		const id = res.task!.id;
		const logFile = res.task!.logFile;
		await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().length > 0, 2_000);
		const cancelledAt = Date.now();
		manager.cancel("boss", id, "test escape cancel");
		await waitFor(() => Boolean(manager.status("boss", id).task?.finishedAt), 3_000);
		expect(Date.now() - cancelledAt).toBeLessThan(3_000);
		expect(manager.status("boss", id).task?.status).toBe("cancelled");
		expect(receipts).toEqual([]);
		expect(logFdStillOpen(logFile)).toBe(false);
	} finally {
		manager.cancelAll("test cleanup");
		killRecordedProcess(pidFile);
	}
});

it("extractBgFailureItems collects deduplicated failing titles across runners, caps at 10, and redacts secrets", () => {
	const vitestColored = Array.from({ length: 12 }, (_, idx) =>
		`\x1b[31m FAIL \x1b[39m test/workflow/case-${idx + 1}.test.ts > suite > fails item ${idx + 1}`,
	);
	vitestColored.push(" FAIL  test/workflow/case-1.test.ts > suite > fails item 1"); // duplicate
	vitestColored.push(" FAIL  test/workflow/case-1.test.ts"); // coarse file banner suppressed by detail items
	const parsedVitest = extractBgFailureItems(vitestColored.join("\n"));
	expect(parsedVitest.total).toBe(12);
	expect(parsedVitest.items).toHaveLength(BG_TASK_MAX_FAILURE_ITEMS);
	expect(parsedVitest.items[0]).toBe("FAIL test/workflow/case-1.test.ts > suite > fails item 1");
	expect(parsedVitest.items[9]).toBe("FAIL test/workflow/case-10.test.ts > suite > fails item 10");

	const multiRunner = [
		"FAIL src/auth.test.ts",
		"  ● Auth > rejects expired token",
		"FAILED tests/test_auth.py::test_login - AssertionError: bad status",
		"--- FAIL: TestAuthLogin (0.01s)",
		"FAIL\tgithub.com/org/pkg\t0.012s",
		"test auth::tests::rejects_expired ... FAILED",
		"src/app.ts(14,5): error TS2322: Type 'string' is not assignable to type 'number'.",
		"FAIL  docs-contract: mismatch with token=ghp_1234567890abcdef1234567890abcdef1234",
	].join("\n");
	const parsedMulti = extractBgFailureItems(multiRunner);
	expect(parsedMulti.items).toEqual([
		"● Auth > rejects expired token",
		"FAILED tests/test_auth.py::test_login - AssertionError: bad status",
		"FAIL TestAuthLogin",
		"FAIL auth::tests::rejects_expired",
		"src/app.ts(14,5): error TS2322: Type 'string' is not assignable to type 'number'.",
		"FAIL docs-contract: mismatch with token=[REDACTED]",
	]);
	expect(parsedMulti.items.join("\n")).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");
});

it("manager bg_task blocks writes under an active readOnly task while read-only commands still pass", async () => {
	const dir = freshGitRepo("bg-readonly-task");
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-bg-readonly-task",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.insert = async () => "";

	hireMembers(rt.team, rt.paths, [{ name: "lead", codename: "Lin", role: "manager", department: "dev" }]);
	saveTeam(rt.paths, rt.team);
	const init = rt.ensureDepartmentWorktree("dev", { owner: "lead", assigner: "boss" });
	expect(init.ok, init.message).toBe(true);
	const deptWt = rt.departmentWorktreeOf("dev")!;

	(rt as unknown as {
		tasks: {
			mutateAssignedTasks: (
				mutate: (tasks: Map<string, Record<string, unknown>>, markDirty: () => void) => void,
			) => unknown;
		};
	}).tasks.mutateAssignedTasks((tasks, markDirty) => {
		tasks.set("t-readonly-bg", {
			taskId: "t-readonly-bg",
			target: "lead",
			assigner: "boss",
			assignerLabel: "boss",
			text: "Goal: read-only audit",
			state: "active",
			reportPath: reportFile(rt.paths, "t-readonly-bg"),
			readOnly: true,
			createdAt: Date.now(),
		});
		markDirty();
	});

	// With readonlySandbox disabled (degraded non-bwrap path), mutating commands are synchronously refused.
	rt.config.readonlySandbox = false;
	const blocked = rt.runBgTask("lead", { action: "start", command: "echo PWNED > local.txt" }, 1);
	expect(blocked.ok).toBe(false);
	expect(blocked.text).toContain("read-only analysis ticket");
	expect(existsSync(join(deptWt.path, "local.txt"))).toBe(false);

	// With default readonlySandbox enabled, if bwrap is available the command executes inside the read-only sandbox
	// (so local.txt still cannot be written); if bwrap is unavailable it falls back to static refusal.
	rt.config.readonlySandbox = true;
	const second = rt.runBgTask("lead", { action: "start", command: "echo PWNED > local.txt" }, 1);
	if (rt.sandboxed) {
		expect(second.ok, second.text).toBe(true);
		expect(second.task?.sandboxed).toBe(true);
		if (second.task?.id) {
			await waitFor(() => rt.bgTasks.status("lead", second.task!.id).task?.status !== "running");
			expect(rt.bgTasks.status("lead", second.task.id).task?.status).toBe("failed");
		}
	} else {
		expect(second.ok).toBe(false);
		expect(second.text).toContain("read-only analysis ticket");
	}
	expect(existsSync(join(deptWt.path, "local.txt"))).toBe(false);

	const allowed = rt.runBgTask("lead", { action: "start", command: "ls" }, 1);
	expect(allowed.ok, allowed.text).toBe(true);
	if (rt.sandboxed) expect(allowed.task?.sandboxed).toBe(true);
	if (allowed.task?.id) {
		await waitFor(() => rt.bgTasks.status("lead", allowed.task!.id).task?.status !== "running");
	}
});

it("manager bg_task blocks writes in a delivered pending_review worktree while read-only commands still pass", async () => {
	const dir = freshGitRepo("bg-frozen-wt");
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-bg-frozen-wt",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	const boundDirs = new Map<string, string>();
	rt.pool.setMemberDir = async (member, cwd) => {
		if (cwd) boundDirs.set(member, cwd);
	};
	rt.pool.runTask = async (member) => {
		const wtDir = boundDirs.get(member) ?? dir;
		writeFileSync(join(wtDir, "feature.ts"), "export const feature = true;\n", "utf8");
		return { status: "done", text: "done" };
	};

	hireMembers(rt.team, rt.paths, [
		{ name: "lead", codename: "Lin", role: "manager", department: "dev" },
		{ name: "w1", codename: "Ada", role: "worker", department: "dev" },
	]);
	saveTeam(rt.paths, rt.team);
	const init = rt.ensureDepartmentWorktree("dev", { owner: "lead", assigner: "boss" });
	expect(init.ok, init.message).toBe(true);

	const task = await rt.createTask("w1", "Deliver feature", "lead", undefined, { isolate: true });
	await rt.settlePending(5_000);
	const wt = rt.worktreeOf(task.taskId);
	expect(wt, "worker task worktree must exist").toBeTruthy();
	const delivered = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-frozen-wt",
		generation: 1,
		taskId: task.taskId,
		fields: { summary: "Done" },
		body: "## Summary\n\nDone",
		expectedVersion: 1,
	});
	expect(delivered.ok, delivered.text).toBe(true);

	const frozen = rt.runBgTask(
		"lead",
		{ action: "start", taskId: task.taskId, command: "echo PWNED > frozen.txt" },
		1,
	);
	expect(frozen.ok).toBe(false);
	expect(frozen.text).toContain("frozen after your delivery");
	expect(existsSync(join(wt!.path, "frozen.txt"))).toBe(false);

	for (const command of ["ls", "git status"]) {
		const allowed = rt.runBgTask("lead", { action: "start", taskId: task.taskId, command }, 1);
		expect(allowed.ok, allowed.text).toBe(true);
		if (allowed.task?.id) {
			await waitFor(() => rt.bgTasks.status("lead", allowed.task!.id).task?.status !== "running");
		}
	}
});

it("failed bg_task completion receipt and status list all failing test titles even when earlier failures scroll past tail output", async () => {
	const dir = freshGitRepo("bg-failure-titles");
	const paths = ordonPaths(dir);
	const receipts: string[] = [];
	const manager = new BgTaskManager(paths, (event) => receipts.push(event.receiptText));

	// Emit 5 Vitest-style failures with 30 lines of stack noise after each so failures #1..#4 scroll past the 25-line tail.
	const script = [
		"for (let i = 1; i <= 5; i++) {",
		'  console.log(" FAIL  test/workflow/mod-" + i + ".test.ts > suite " + i + " > fails case " + i);',
		'  for (let j = 0; j < 30; j++) console.log("    at stackFrame" + i + "_" + j + " (src/file.ts:" + j + ":1)");',
		"}",
		'console.log("Tests  5 failed | 100 passed (105)");',
		"process.exit(1);",
	].join(" ");
	const started = manager.start({
		owner: "boss",
		command: `node -e '${script}'`,
		label: "vitest multi-fail",
		dir,
		dirLabel: ".",
	});
	const passRes = manager.start({
		owner: "boss",
		command: 'node -e "console.log(\' FAIL  test/fixture.test.ts > literal log in passing test\')"',
		label: "pass with fail text",
		dir,
		dirLabel: ".",
	});
	try {
		expect(started.ok, started.text).toBe(true);
		expect(passRes.ok, passRes.text).toBe(true);
		await waitFor(() => receipts.length === 2);

		const failReceipt = receipts.find((r) => r.includes("[BG TASK FAILED]"))!;
		expect(failReceipt).toContain("[failures (5)]");
		for (let i = 1; i <= 5; i += 1) {
			expect(failReceipt).toContain(`- FAIL test/workflow/mod-${i}.test.ts > suite ${i} > fails case ${i}`);
		}
		const statusText = manager.status("boss", started.task!.id).text;
		expect(statusText).toContain("[failures (5)]");
		expect(statusText).toContain("- FAIL test/workflow/mod-1.test.ts > suite 1 > fails case 1");

		// Passing tasks never render a `[failures]` section even if stdout contains `FAIL ...` text.
		const passReceipt = receipts.find((r) => r.includes("[BG TASK COMPLETE]"))!;
		expect(passReceipt).not.toContain("[failures");
	} finally {
		manager.cancelAll("test cleanup");
	}
});

it("persists interrupted bg_task terminal records across runtime restart, delivers one-time [INTERRUPTED] notice, advances seq, and redacts secrets", async () => {
	const dir = freshGitRepo("bg-restart-persist");
	const startCommit = gitIn(dir, "rev-parse", "--short=8", "HEAD");
	const paths = ordonPaths(dir);
	const boss1: string[] = [];
	const rt1 = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-bg-restart-1",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			boss1.push(text);
			return true;
		},
	});
	trackRuntime(rt1);
	hireMembers(rt1.team, rt1.paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(rt1.paths, rt1.team);
	rt1.start();

	const started = rt1.runBgTask("boss", {
		action: "start",
		label: "full regression check",
		command: "echo sk-ant-secret123456789012345678 && sleep 20",
	});
	expect(started.ok, started.text).toBe(true);
	expect(started.task?.id).toBe("bg-1");
	await new Promise((r) => setTimeout(r, 80));

	// Simulate Pi `/reload`: stop old runtime immediately (before child `close` fires).
	rt1.stop();

	// Persisted ledger exists and is M13-redacted.
	const persistedRaw = readFileSync(join(paths.root, "bg-tasks.json"), "utf8");
	expect(persistedRaw).not.toContain("sk-ant-secret123456789012345678");
	expect(persistedRaw).toContain("runtime stopped");

	// Start new runtime on the same project directory.
	const boss2: string[] = [];
	const rt2 = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-bg-restart-2",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			boss2.push(text);
			return true;
		},
	});
	trackRuntime(rt2);
	rt2.start();

	// 1) One-time objective [INTERRUPTED] notice delivered to boss.
	const interrupted = boss2.find((m) => m.includes("[INTERRUPTED]"));
	expect(interrupted).toBeTruthy();
	expect(interrupted).toContain("1 background task was cancelled during runtime restart.");
	expect(interrupted).toContain("bg-1");
	expect(interrupted).toContain("full regression check");
	expect(interrupted).toContain("log available");

	// 2) `list` and `status` expose cancelled terminal metadata (Reason, Started, Stopped, Commit, Log).
	const listRes = rt2.runBgTask("boss", { action: "list" });
	expect(listRes.ok).toBe(true);
	expect(listRes.text).toContain("bg-1 [cancelled");
	expect(listRes.text).toContain("runtime stopped");

	const statusRes = rt2.runBgTask("boss", { action: "status", id: "bg-1" });
	expect(statusRes.ok, statusRes.text).toBe(true);
	expect(statusRes.text).toContain("status=cancelled");
	expect(statusRes.text).toContain("Reason: runtime stopped");
	expect(statusRes.text).toMatch(/^Started: \d{2}:\d{2}:\d{2}$/m);
	expect(statusRes.text).toMatch(/^Stopped: \d{2}:\d{2}:\d{2}$/m);
	expect(statusRes.text).toContain(`Commit: ${startCommit}`);
	expect(statusRes.text).not.toContain("Verified commit:");
	expect(statusRes.text).toContain("Log:");

	// 3) Next task after restart advances seq (bg-2, never overwrites bg-1).
	const after = rt2.runBgTask("boss", { action: "start", command: "echo ok" });
	expect(after.ok, after.text).toBe(true);
	expect(after.task?.id).toBe("bg-2");
	await waitFor(() => rt2.bgTasks.status("boss", "bg-2").task?.status === "passed");
	rt2.stop();

	// 4) Third restart does NOT re-emit [INTERRUPTED] for already-notified bg-1, yet keeps both records queryable.
	const boss3: string[] = [];
	const rt3 = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-bg-restart-3",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			boss3.push(text);
			return true;
		},
	});
	trackRuntime(rt3);
	rt3.start();
	expect(boss3.some((m) => m.includes("[INTERRUPTED]"))).toBe(false);
	expect(rt3.runBgTask("boss", { action: "status", id: "bg-1" }).ok).toBe(true);
	expect(rt3.runBgTask("boss", { action: "status", id: "bg-2" }).ok).toBe(true);
	rt3.stop();
});

it("stop({ persist: false }) suppresses late bg-task writes so a wiped team directory stays absent", async () => {
	const dir = freshGitRepo("bg-stop-no-persist");
	const paths = ordonPaths(dir);
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-bg-stop-no-persist",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);
	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);
	rt.start();
	const started = rt.runBgTask("boss", {
		action: "start",
		label: "slow teardown task",
		command: "echo hi && sleep 20",
	});
	expect(started.ok, started.text).toBe(true);
	await new Promise((r) => setTimeout(r, 80));
	expect(existsSync(join(paths.root, "bg-tasks.json")), "setup: the running task wrote its ledger").toBe(true);

	// Simulate a stale extension instance discarding its runtime after the team was wiped.
	rmSync(paths.root, { recursive: true, force: true });
	rt.stop({ persist: false });
	await new Promise((r) => setTimeout(r, 300));
	expect(existsSync(paths.root), "late child-close persistence must not recreate the deleted team directory").toBe(false);
});

it("acks a boss interrupted notice immediately even when notifyCoalesceMs is enabled", async () => {
	const dir = freshGitRepo("bg-interrupt-coalesce");
	const paths = ordonPaths(dir);
	const rt1 = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-bg-coalesce-1",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt1);
	hireMembers(rt1.team, rt1.paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(rt1.paths, rt1.team);
	rt1.start();
	const started = rt1.runBgTask("boss", { action: "start", command: "echo hi && sleep 20", label: "coalesce check" });
	expect(started.ok, started.text).toBe(true);
	await new Promise((r) => setTimeout(r, 80));
	rt1.stop();

	const boss2: string[] = [];
	const rt2 = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-bg-coalesce-2",
		idleCoalesceMs: 0,
		useConfigNotifyCoalesce: true,
		deliverToBoss: (text) => {
			boss2.push(text);
			return true;
		},
	});
	trackRuntime(rt2);
	rt2.start();
	expect(boss2.some((m) => m.includes("[INTERRUPTED]") && m.includes("bg-1"))).toBe(true);
	const cleared = JSON.parse(readFileSync(join(paths.root, "bg-tasks.json"), "utf8")) as {
		tasks: Array<{ id: string; interruptedPending?: boolean }>;
	};
	expect(cleared.tasks.find((t) => t.id === "bg-1")?.interruptedPending).toBeUndefined();
	rt2.stop();
});

it("acks a rerouted member interrupted notice immediately and does not re-emit it on the next restart", async () => {
	const dir = freshGitRepo("bg-interrupt-rerouted-coalesce");
	const paths = ordonPaths(dir);
	const rt1 = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-bg-rerouted-1",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt1);
	rt1.team.departments.push({ name: "ops", parent: "", manager: "w1", members: ["w1"] });
	hireMembers(rt1.team, rt1.paths, [{ name: "w1", codename: "Ada", role: "manager", department: "ops" }]);
	saveTeam(rt1.paths, rt1.team);
	expect(rt1.ensureDepartmentWorktree("ops", { owner: "w1", assigner: "boss" }).ok).toBe(true);
	rt1.start();
	const started = rt1.runBgTask("w1", { action: "start", command: "echo hi && sleep 20", label: "rerouted check" }, 1);
	expect(started.ok, started.text).toBe(true);
	await new Promise((r) => setTimeout(r, 80));
	rt1.stop();

	// The owner is gone before restart; the vacant L1 department falls back to boss, so the notice is rerouted to boss.
	const teamRaw = JSON.parse(readFileSync(paths.team, "utf8")) as { members: Record<string, unknown> };
	delete teamRaw.members.w1;
	writeFileSync(paths.team, JSON.stringify(teamRaw, null, 2), "utf8");

	const boss2: string[] = [];
	const rt2 = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-bg-rerouted-2",
		idleCoalesceMs: 0,
		useConfigNotifyCoalesce: true,
		deliverToBoss: (text) => {
			boss2.push(text);
			return true;
		},
	});
	trackRuntime(rt2);
	rt2.start();
	const firstNotice = boss2.find((m) => m.includes("[INTERRUPTED]") && m.includes("bg-1"));
	expect(firstNotice, "rerouted notice must reach boss immediately without waiting for coalescing").toBeTruthy();
	expect(firstNotice).toContain("original owner: w1");
	const cleared = JSON.parse(readFileSync(join(paths.root, "bg-tasks.json"), "utf8")) as {
		tasks: Array<{ id: string; interruptedPending?: boolean }>;
	};
	expect(cleared.tasks.find((t) => t.id === "bg-1")?.interruptedPending).toBeUndefined();
	rt2.stop();

	const boss3: string[] = [];
	const rt3 = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-bg-rerouted-3",
		idleCoalesceMs: 0,
		useConfigNotifyCoalesce: true,
		deliverToBoss: (text) => {
			boss3.push(text);
			return true;
		},
	});
	trackRuntime(rt3);
	rt3.start();
	expect(boss3.some((m) => m.includes("[INTERRUPTED]"))).toBe(false);
	rt3.stop();
});

it("keeps interruptedPending until delivery succeeds and routes removed manager notices to the acting superior", async () => {
	// Part A: refused boss delivery retains `interruptedPending` until a later restart delivers it.
	const dirA = freshGitRepo("bg-interrupt-retry");
	const pathsA = ordonPaths(dirA);
	const rtA1 = new OrdonRuntime({
		cwd: dirA,
		sessionId: "sess-bg-retry-1",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rtA1);
	hireMembers(rtA1.team, rtA1.paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(rtA1.paths, rtA1.team);
	rtA1.start();
	const sA = rtA1.runBgTask("boss", { action: "start", command: "echo hi && sleep 20", label: "retry check" });
	expect(sA.ok, sA.text).toBe(true);
	await new Promise((r) => setTimeout(r, 80));
	rtA1.stop();

	const rtA2 = new OrdonRuntime({
		cwd: dirA,
		sessionId: "sess-bg-retry-2",
		idleCoalesceMs: 0,
		deliverToBoss: () => false,
	});
	trackRuntime(rtA2);
	rtA2.start();
	const stillPending = JSON.parse(readFileSync(join(pathsA.root, "bg-tasks.json"), "utf8")) as {
		tasks: Array<{ id: string; interruptedPending?: boolean }>;
	};
	expect(stillPending.tasks.find((t) => t.id === "bg-1")?.interruptedPending).toBe(true);
	rtA2.stop();

	const deliveredA3: string[] = [];
	const rtA3 = new OrdonRuntime({
		cwd: dirA,
		sessionId: "sess-bg-retry-3",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			deliveredA3.push(text);
			return true;
		},
	});
	trackRuntime(rtA3);
	rtA3.start();
	expect(deliveredA3.some((m) => m.includes("[INTERRUPTED]") && m.includes("bg-1"))).toBe(true);
	const clearedA3 = JSON.parse(readFileSync(join(pathsA.root, "bg-tasks.json"), "utf8")) as {
		tasks: Array<{ id: string; interruptedPending?: boolean }>;
	};
	expect(clearedA3.tasks.find((t) => t.id === "bg-1")?.interruptedPending).toBeUndefined();
	rtA3.stop();

	// Part B: removed child-department manager's interrupted notice routes to the acting superior (never dropped or leaked).
	const dirB = freshGitRepo("bg-interrupt-removed-mgr");
	const pathsB = ordonPaths(dirB);
	const bossB: string[] = [];
	const rtB1 = new OrdonRuntime({
		cwd: dirB,
		sessionId: "sess-bg-rem-1",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossB.push(text);
			return true;
		},
	});
	trackRuntime(rtB1);
	rtB1.team.departments.push(
		{ name: "eng", parent: "", manager: "pmgr", members: ["pmgr"] },
		{ name: "dev", parent: "eng", manager: "lead", members: ["lead"] },
		{ name: "other", parent: "", manager: "omgr", members: ["omgr"] },
	);
	hireMembers(rtB1.team, rtB1.paths, [
		{ name: "pmgr", codename: "PM", role: "manager", department: "eng" },
		{ name: "lead", codename: "Lead", role: "manager", department: "dev" },
		{ name: "omgr", codename: "OM", role: "manager", department: "other" },
	]);
	saveTeam(rtB1.paths, rtB1.team);
	expect(rtB1.ensureDepartmentWorktree("dev", { owner: "lead", assigner: "boss" }).ok).toBe(true);
	rtB1.start();

	const sB = rtB1.runBgTask("lead", { action: "start", command: "echo dev && sleep 20", label: "dev build" }, 1);
	expect(sB.ok, sB.text).toBe(true);
	await new Promise((r) => setTimeout(r, 80));
	rtB1.stop();

	// Remove `lead` before restart so `dev` becomes vacant under `pmgr`.
	const teamRaw = JSON.parse(readFileSync(pathsB.team, "utf8")) as {
		members: Record<string, unknown>;
		departments: Array<{ name: string; manager?: string; members?: string[] }>;
	};
	delete teamRaw.members.lead;
	const devDept = teamRaw.departments.find((d) => d.name === "dev")!;
	devDept.manager = "";
	devDept.members = [];
	writeFileSync(pathsB.team, JSON.stringify(teamRaw, null, 2), "utf8");

	const routed: Array<{ member: string; text: string }> = [];
	const rtB2 = new OrdonRuntime({
		cwd: dirB,
		sessionId: "sess-bg-rem-2",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rtB2);
	rtB2.pool.insert = async (member, text) => {
		routed.push({ member, text });
		return "";
	};
	rtB2.start();
	rtB2.flushFollowUps("pmgr");
	rtB2.flushFollowUps("omgr");
	await waitFor(() => routed.some((r) => r.member === "pmgr" && r.text.includes("[INTERRUPTED]")));

	const pmgrMsg = routed.find((r) => r.member === "pmgr" && r.text.includes("[INTERRUPTED]"))!;
	expect(pmgrMsg.text).toContain("bg-1");
	expect(pmgrMsg.text).toContain("original owner: lead, department: dev");
	expect(routed.some((r) => r.member === "omgr")).toBe(false);

	const clearedB = JSON.parse(readFileSync(join(pathsB.root, "bg-tasks.json"), "utf8")) as {
		tasks: Array<{ id: string; interruptedPending?: boolean }>;
	};
	expect(clearedB.tasks.find((t) => t.id === "bg-1")?.interruptedPending).toBeUndefined();
	rtB2.stop();
});

it("backfills summary table, failure list, and redacted tail from log on restart without matching header lines", () => {
	const dir = freshGitRepo("bg-tail-backfill");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const logDir = join(paths.logs, "bg-tasks");
	mkdirSync(logDir, { recursive: true });
	const logFile = join(logDir, "bg-1.log");
	const padding = "x".repeat(80 * 1024);
	const now = Date.now();
	writeFileSync(
		logFile,
		[
			"# bg_task bg-1",
			"# command: pnpm exec tsc && vitest run",
			"# dir: .",
			`# started: ${new Date(now - 5_000).toISOString()}`,
			"",
			padding,
			"FAIL test/example.test.ts > fails cleanly",
			"Tests  1 failed | 9 passed (10)",
			"",
			"# finished: 2026-12-23T00:00:00.000Z status=failed exit=1 signal=",
		].join("\n"),
		"utf8",
	);

	// Empty-output passed task whose `# command:` mentions `tsc` must NOT falsely report `TypeScript  PASS`.
	const emptyLogFile = join(logDir, "bg-2.log");
	writeFileSync(
		emptyLogFile,
		[
			"# bg_task bg-2",
			"# command: pnpm exec tsc --noEmit",
			"# dir: .",
			`# started: ${new Date(now - 3_000).toISOString()}`,
			"",
			"# finished: 2026-12-23T00:00:00.000Z status=passed exit=0 signal=",
		].join("\n"),
		"utf8",
	);
	writeFileSync(
		join(paths.root, "bg-tasks.json"),
		JSON.stringify({
			version: 1,
			nextSeq: 2,
			tasks: [
				{
					id: "bg-1",
					owner: "boss",
					command: "pnpm exec tsc && vitest run",
					dir,
					dirLabel: ".",
					status: "failed",
					startedAt: now - 5_000,
					lastOutputAt: now - 1_000,
					finishedAt: now - 1_000,
					exitCode: 1,
					taintedByMerge: false,
					taintReasons: [],
					logFile,
					logTruncated: false,
				},
				{
					id: "bg-2",
					owner: "boss",
					command: "pnpm exec tsc --noEmit",
					dir,
					dirLabel: ".",
					status: "passed",
					startedAt: now - 3_000,
					lastOutputAt: now - 2_000,
					finishedAt: now - 2_000,
					exitCode: 0,
					taintedByMerge: false,
					taintReasons: [],
					logFile: emptyLogFile,
					logTruncated: false,
				},
			],
		}),
		"utf8",
	);

	const manager = new BgTaskManager(paths, () => {});
	const res = manager.status("boss", "bg-1");
	expect(res.ok).toBe(true);
	expect(res.text).toContain("Vitest");
	expect(res.text).toContain("FAIL (1 failed, 9/10 passed)");
	expect(res.text).toContain("[failures (1)]");
	expect(res.text).toContain("FAIL test/example.test.ts > fails cleanly");

	const emptyRes = manager.status("boss", "bg-2");
	expect(emptyRes.ok).toBe(true);
	expect(emptyRes.text).not.toContain("TypeScript");
});

it("tolerates finite but out-of-range startedAt when stripping bg log framing", () => {
	const dir = freshGitRepo("bg-invalid-started");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const logDir = join(paths.logs, "bg-tasks");
	mkdirSync(logDir, { recursive: true });
	const logFile = join(logDir, "bg-1.log");
	writeFileSync(
		logFile,
		[
			"# bg_task bg-1",
			"# command: echo hi",
			"# dir: .",
			"# started: invalid",
			"",
			"hi",
			"",
			"# finished: 2026-12-23T00:00:00.000Z status=passed exit=0 signal=",
		].join("\n"),
		"utf8",
	);
	writeFileSync(
		join(paths.root, "bg-tasks.json"),
		JSON.stringify({
			version: 1,
			nextSeq: 1,
			tasks: [
				{
					id: "bg-1",
					owner: "boss",
					command: "echo hi",
					dir,
					dirLabel: ".",
					status: "passed",
					startedAt: 1e20,
					lastOutputAt: 1e20,
					finishedAt: 1e20,
					exitCode: 0,
					taintedByMerge: false,
					taintReasons: [],
					logFile,
					logTruncated: false,
				},
			],
		}),
		"utf8",
	);

	const manager = new BgTaskManager(paths, () => {});
	expect(() => manager.readOutputLines("bg-1", 100)).not.toThrow();
	expect(manager.readOutputLines("bg-1", 100).lines).toContain("hi");
	expect(() => manager.status("boss", "bg-1")).not.toThrow();
});

it("reconciles stale running bg_task when runnerPid is alive but Linux startTicks indicate PID reuse", async () => {
	if (process.platform !== "linux") return;
	const dir = freshGitRepo("bg-pid-reuse");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const child = trackChild(spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore" }));
	try {
		await waitFor(() => typeof child.pid === "number" && child.pid > 0, 2_000);
		const now = Date.now();
		writeFileSync(
			join(paths.root, "bg-tasks.json"),
			JSON.stringify({
				version: 1,
				nextSeq: 1,
				tasks: [
					{
						id: "bg-1",
						owner: "boss",
						command: "long-running",
						dir,
						dirLabel: ".",
						status: "running",
						startedAt: now - 5_000,
						lastOutputAt: now - 5_000,
						taintedByMerge: false,
						taintReasons: [],
						logFile: join(paths.logs, "bg-tasks", "bg-1.log"),
						logTruncated: false,
						runnerPid: child.pid,
						runnerStartTicks: 1,
					},
				],
			}),
			"utf8",
		);
		const manager = new BgTaskManager(paths, () => {});
		const st = manager.status("boss", "bg-1");
		expect(st.ok).toBe(true);
		expect(st.task?.status).toBe("cancelled");
		expect(manager.peekInterruptedByOwner().get("boss")?.map((t) => t.id)).toEqual(["bg-1"]);
	} finally {
		child.kill("SIGKILL");
		await waitChildExit(child);
	}
});

it("skips a demoted former manager still listed on dept.manager and routes interrupted bg_task notice to acting superior", async () => {
	const dir = freshGitRepo("bg-demoted-mgr");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = {
		version: 1 as const,
		createdAt: new Date().toISOString(),
		root: dir,
		departments: [
			{ name: "eng", parent: "", manager: "pmgr", members: ["pmgr"] },
			{ name: "dev", parent: "eng", manager: "demoted", members: ["demoted"] },
		],
		members: {},
	};
	hireMembers(team, paths, [
		{ name: "pmgr", codename: "PMgr", role: "manager", department: "eng" },
		{ name: "demoted", codename: "Demoted", role: "worker", department: "dev" },
	]);
	saveTeam(paths, team);

	const now = Date.now();
	writeFileSync(
		join(paths.root, "bg-tasks.json"),
		JSON.stringify({
			version: 1,
			nextSeq: 1,
			tasks: [
				{
					id: "bg-1",
					owner: "gone",
					ownerDepartment: "dev",
					command: "pnpm test",
					dir,
					dirLabel: ".",
					status: "cancelled",
					cancelledReason: "runtime stopped",
					interruptedPending: true,
					startedAt: now - 5_000,
					lastOutputAt: now - 1_000,
					finishedAt: now - 1_000,
					taintedByMerge: false,
					taintReasons: [],
					logFile: join(paths.logs, "bg-tasks", "bg-1.log"),
					logTruncated: false,
				},
			],
		}),
		"utf8",
	);

	const routed: Array<{ member: string; text: string }> = [];
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-bg-demoted",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);
	rt.pool.insert = async (member, text) => {
		routed.push({ member, text });
		return "";
	};
	rt.start();
	rt.flushFollowUps("pmgr");
	rt.flushFollowUps("demoted");
	await waitFor(() => routed.some((r) => r.member === "pmgr" && r.text.includes("[INTERRUPTED]")));

	expect(routed.some((r) => r.member === "demoted")).toBe(false);
	expect(routed.find((r) => r.member === "pmgr")?.text).toContain("bg-1");
	rt.stop();
});

it("status log fallback reports the actual tail line count instead of the requested limit", async () => {
	const dir = freshGitRepo("bg-tail-fallback-count");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const manager = new BgTaskManager(paths, () => {});
	const started = manager.start({ owner: "boss", command: "node -e 'setTimeout(() => {}, 5000)'", dir, dirLabel: "." });
	expect(started.ok).toBe(true);
	const id = started.task!.id;
	try {
		writeFileSync(started.task!.logFile, "line one\nline two\n", "utf8");
		const res = manager.status("boss", id, 40);
		expect(res.ok).toBe(true);
		const match = /\[tail (\d+) line\(s\)\]\n([\s\S]*?)\nLog: /.exec(res.text);
		expect(match).toBeTruthy();
		const reported = Number(match![1]);
		const shownLines = match![2]!.split("\n").length;
		expect(reported).toBe(2);
		expect(reported).toBe(shownLines);
	} finally {
		manager.cancel("boss", id, "test cleanup");
		await waitFor(() => Boolean(manager.status("boss", id).task?.finishedAt), 2_000);
	}
});

it("status log fallback strips bg log framing so silent logs and tail=1 never report header/footer metadata as output", async () => {
	const dir = freshGitRepo("bg-tail-fallback-framing");
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const manager = new BgTaskManager(paths, () => {});
	const started = manager.start({ owner: "boss", command: "node -e 'setTimeout(() => {}, 5000)'", dir, dirLabel: "." });
	expect(started.ok).toBe(true);
	const id = started.task!.id;
	try {
		const header = [
			`# bg_task ${id}`,
			"# command: node -e 'setTimeout(() => {}, 5000)'",
			"# dir: .",
			`# started: ${new Date(started.task!.startedAt).toISOString()}`,
			"",
		];

		// Silent task: only Ordon framing in the log -> no tail block at all.
		writeFileSync(started.task!.logFile, header.join("\n"), "utf8");
		const silent = manager.status("boss", id);
		expect(silent.ok).toBe(true);
		expect(silent.text).not.toContain("[tail ");
		expect(silent.text).not.toContain("# bg_task");
		expect(silent.text).not.toContain("# started:");

		// tail=1 must return the last real output line, not the `# finished:` footer.
		writeFileSync(
			started.task!.logFile,
			[
				...header,
				"alpha output",
				"omega output",
				"# finished: 2026-12-23T00:00:00.000Z status=passed exit=0 signal=",
			].join("\n"),
			"utf8",
		);
		const one = manager.status("boss", id, 1);
		expect(one.ok).toBe(true);
		expect(one.text).toContain("[tail 1 line(s)]\nomega output\nLog: ");
		expect(one.text).not.toContain("# finished:");
	} finally {
		manager.cancel("boss", id, "test cleanup");
		await waitFor(() => Boolean(manager.status("boss", id).task?.finishedAt), 2_000);
	}
});

it("unsettled department manager bg_task passes through read-only bwrap sandbox without conflicting static-allowlist rejection", async (ctx) => {
	const dir = freshGitRepo("bg-mgr-unsettled-bwrap");
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-bg-mgr-unsettled-bwrap",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.insert = async () => "";

	hireMembers(rt.team, rt.paths, [{ name: "lead", codename: "Lin", role: "manager", department: "dev" }]);
	saveTeam(rt.paths, rt.team);
	rt.start();

	// Check whether bwrap read-only sandbox is active on this host; skip if unavailable.
	const probe = rt.shellGate("node -e 'console.log(1)'", true);
	if (!probe.allow || !probe.argv || !rt.sandboxed) {
		ctx.skip("Linux bwrap read-only sandbox unavailable in this environment");
	}

	// Manager has NOT called worktree init yet: running a test command outside the static allowlist
	// must be approved inside bwrap rather than rejected by the second execution-policy gate.
	const started = rt.runBgTask("lead", { action: "start", command: "node -e 'console.log(\"bwrap-ok\")'" }, 1);
	expect(started.ok, started.text).toBe(true);
	if (started.task?.id) {
		await waitFor(() => rt.bgTasks.status("lead", started.task!.id).task?.status !== "running");
		const st = rt.bgTasks.status("lead", started.task.id);
		expect(st.task?.status).toBe("passed");
	}
});

it("readDiskRunningBgTaskIds and countDiskRunningBgTasks read live running bg_tasks directly from bg-tasks.json", () => {
	const dir = freshGitRepo("bg-disk-reader");
	const paths = ordonPaths(dir);
	ensureDirs(paths);

	// Missing file degrades cleanly.
	expect([...readDiskRunningBgTaskIds(paths.root, "lead", 1)]).toEqual([]);
	expect(countDiskRunningBgTasks(paths.root)).toBe(0);

	// Corrupt JSON degrades cleanly.
	writeFileSync(join(paths.root, "bg-tasks.json"), "{broken", "utf8");
	expect([...readDiskRunningBgTaskIds(paths.root, "lead", 1)]).toEqual([]);
	expect(countDiskRunningBgTasks(paths.root)).toBe(0);

	// Mix of running, finished, other owner, and stale generation entries.
	writeFileSync(
		join(paths.root, "bg-tasks.json"),
		JSON.stringify({
			version: 1,
			nextSeq: 5,
			tasks: [
				{ id: "bg-1", owner: "lead", ownerGeneration: 2, status: "running" },
				{ id: "bg-2", owner: "lead", ownerGeneration: 1, status: "running" },
				{ id: "bg-3", owner: "lead", ownerGeneration: 2, status: "passed" },
				{ id: "bg-4", owner: "boss", status: "running" },
				{ id: "bg-5", owner: "qa-lead", ownerGeneration: 1, status: "running" },
			],
		}),
		"utf8",
	);

	expect([...readDiskRunningBgTaskIds(paths.root, "lead", 2)]).toEqual(["bg-1"]);
	expect([...readDiskRunningBgTaskIds(paths.root, "lead")]).toEqual(["bg-1", "bg-2"]);
	expect([...readDiskRunningBgTaskIds(paths.root, "boss")]).toEqual(["bg-4"]);
	expect(countDiskRunningBgTasks(paths.root)).toBe(4);
	expect(countDiskRunningBgTasks(paths.root, new Set(["lead", "boss"]))).toBe(3);
	expect(countDiskRunningBgTasks(paths.root, new Set(["qa-lead"]))).toBe(1);
});

it("createBgTaskTool only emits PAUSED / EMPTY_TEAM_BOOTSTRAP error codes when those guards actually refused the call", async () => {
	const dir = freshGitRepo("bg-tool-error-codes");
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-bg-tool-codes",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.insert = async () => "";
	rt.start();

	const tool = createBgTaskTool(() => rt);

	// During empty-team bootstrap: status on missing id is a normal validation error (NO EMPTY_TEAM_BOOTSTRAP code),
	// whereas a mutating start command is either refused with EMPTY_TEAM_BOOTSTRAP (no kernel sandbox) or allowed
	// to run read-only inside bwrap (the mutation fails and the file survives).
	const appPath = join(dir, "app.ts");
	const appBefore = readFileSync(appPath, "utf8");
	const missingStatus = await tool.execute("b1", { action: "status", id: "bg-999" }, undefined, undefined, {} as never);
	expect(missingStatus.isError).toBe(true);
	expect((missingStatus.details as { code?: string })?.code).toBeUndefined();

	// Degraded path (readonlySandbox disabled = no kernel sandbox on any host): static refusal carries the code.
	rt.config.readonlySandbox = false;
	const blockedStart = await tool.execute("b2", { command: "rm -rf app.ts" }, undefined, undefined, {} as never);
	expect(blockedStart.isError).toBe(true);
	expect((blockedStart.details as { code?: string })?.code).toBe("EMPTY_TEAM_BOOTSTRAP");
	expect(readFileSync(appPath, "utf8")).toBe(appBefore);

	// Default path: kernel sandbox when available, static refusal otherwise.
	rt.config.readonlySandbox = true;
	const sandboxedStart = await tool.execute("b2b", { command: "rm -rf app.ts" }, undefined, undefined, {} as never);
	const sandboxedDetails = sandboxedStart.details as { code?: string; ok?: boolean; id?: string };
	if (rt.sandboxed) {
		expect(sandboxedStart.isError).toBeUndefined();
		expect(sandboxedDetails.code).toBeUndefined();
		expect(sandboxedDetails.ok).toBe(true);
		expect(sandboxedDetails.id).toBeTruthy();
		await waitFor(() => rt.bgTasks.status("boss", sandboxedDetails.id!).task?.status !== "running");
		expect(rt.bgTasks.status("boss", sandboxedDetails.id!).task?.status).toBe("failed");
	} else {
		expect(sandboxedStart.isError).toBe(true);
		expect(sandboxedDetails.code).toBe("EMPTY_TEAM_BOOTSTRAP");
	}
	expect(existsSync(appPath)).toBe(true);
	expect(readFileSync(appPath, "utf8")).toBe(appBefore);

	// Hire a worker and pause: status on missing id must NOT carry PAUSED, while starting a new bg_task DOES carry PAUSED.
	hireMembers(rt.team, rt.paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);
	rt.reload();
	const pauseRes = await rt.pauseWork("paused for check", { pauseBoss: true });
	expect(pauseRes.ok, pauseRes.message).toBe(true);
	expect(rt.isPaused).toBe(true);

	const pausedStatusErr = await tool.execute("b3", { action: "status", id: "bg-999" }, undefined, undefined, {} as never);
	expect(pausedStatusErr.isError).toBe(true);
	expect((pausedStatusErr.details as { code?: string })?.code).toBeUndefined();

	const pausedStartErr = await tool.execute("b4", { command: "echo hi" }, undefined, undefined, {} as never);
	expect(pausedStartErr.isError).toBe(true);
	expect((pausedStartErr.details as { code?: string })?.code).toBe("PAUSED");
});

it("notesHost and bgTaskExecHost read live team and pause state after host.reload() refreshes disk state", async () => {
	const dir = freshGitRepo("bridge-live-getters");
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-bridge-getters",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.insert = async () => "";
	rt.start();

	// Externally hire a brand-new manager into `team.json` WITHOUT calling `rt.reload()` first:
	// both `prependNotes` (via WorkflowBoardService.notesHost()) and `runBgTask` (via bgTaskExecHost()) call
	// `host.reload()` internally and MUST read the freshly replaced `this.team` instead of a stale by-value copy!
	ensureDirs(rt.paths);
	const externalTeam = structuredClone(rt.team);
	hireMembers(externalTeam, rt.paths, [{ name: "extlead", codename: "Kai", role: "manager", department: "ops" }]);
	saveTeam(rt.paths, externalTeam);

	const notePath = rt.prependNotes("extlead", "Fresh handover after external hire");
	expect(existsSync(notePath)).toBe(true);
	expect(readFileSync(notePath, "utf8")).toContain("Fresh handover after external hire");

	// Externally write `pause.json` (simulating pause from another terminal) WITHOUT calling `rt.reload()` first:
	// `runBgTask` calls `host.reload()` (which updates `this.isPaused`) and MUST see the live `isPaused === true` getter!
	writeFileSync(
		pauseStateFile(rt.paths),
		JSON.stringify({ version: 1, paused: true, pausedAt: Date.now(), reason: "external terminal pause", tasks: [], talkMembers: [] }),
		"utf8",
	);
	const blockedByExternalPause = rt.runBgTask("boss", { action: "start", command: "echo should-block" });
	expect(blockedByExternalPause.ok).toBe(false);
	expect(blockedByExternalPause.text).toMatch(/paused/i);
});

it("shares one host GateQueue across { run } AcceptanceRunner and BgTaskManager: queues under load, runs on release, and cancels cleanly while queued", async () => {
	const dir = freshGitRepo("bg-shared-gate-queue");
	const paths = ordonPaths(dir);
	ensureDirs(paths);

	// High-CPU sampler so only 1 heavy task runs at a time (minConcurrency=1 floor; second must queue).
	let cpuRatio = 0.95;
	const queue = new GateQueue({
		config: { maxConcurrency: 2, maxCpuRatio: 0.85, minFreeMemRatio: 0.15, warmupMs: 50, pollMs: 50 },
		sampleLoad: () => ({
			cpuRatio,
			availableMemRatio: 0.5,
			availableMemBytes: 4 * 1024 * 1024 * 1024,
			totalMemBytes: 8 * 1024 * 1024 * 1024,
			cpuCount: 4,
		}),
	});
	const runner = new AcceptanceRunner({ gateQueue: queue });
	const completed: string[] = [];
	const manager = new BgTaskManager(paths, (ev) => completed.push(`${ev.task.id}:${ev.task.status}`), { gateQueue: queue });

	const gateMarker = join(dir, "gate-go");
	const bg2Ran = join(dir, "bg2-ran");
	const cancelledMarker = join(dir, "bg3-must-not-run");

	try {
		// 1) Start a { run } gate that holds the single active slot until `gateMarker` appears.
		const runPromise = runner.runChecks({
			paths,
			taskId: "wf:wf-shared:gate",
			version: 1,
			owner: "boss",
			cwd: dir,
			checks: [`node -e 'const fs=require("node:fs"); const t=setInterval(()=>{ if(fs.existsSync(${JSON.stringify(gateMarker)})){ clearInterval(t); process.exit(0); } }, 20);'`],
			timeoutMs: 10_000,
		});
		await waitFor(() => queue.snapshot().runningCount === 1, 3_000);

		// 2) Submit two bg_tasks while the { run } gate holds the queue under high CPU: both must enter `queued`.
		const bg1 = manager.start({
			owner: "boss",
			command: `node -e 'require("node:fs").writeFileSync(${JSON.stringify(bg2Ran)}, "ok")'`,
			dir,
			dirLabel: "root",
		});
		expect(bg1.ok, bg1.text).toBe(true);
		expect(bg1.task?.status).toBe("queued");
		expect(bg1.task?.queuePosition).toBe(1);
		expect(bg1.text).toContain("queued (#1 in host execution queue)");
		expect(manager.hasRunning("boss")).toBe(true);
		expect(manager.runningIdsOf("boss")).toEqual([bg1.task!.id]);
		expect(readDiskRunningBgTaskIds(paths.root, "boss").has(bg1.task!.id)).toBe(true);
		expect(countDiskRunningBgTasks(paths.root)).toBe(1);

		const bg2 = manager.start({
			owner: "m1",
			command: `node -e 'require("node:fs").writeFileSync(${JSON.stringify(cancelledMarker)}, "bad")'`,
			dir,
			dirLabel: "dept:eng",
		});
		expect(bg2.ok, bg2.text).toBe(true);
		expect(bg2.task?.status).toBe("queued");
		expect(bg2.task?.queuePosition).toBe(2);

		// 3) Cancel bg2 while still queued: immediately cancelled and NEVER spawns.
		const cancelRes = manager.cancel("m1", bg2.task!.id, "no longer needed");
		expect(cancelRes.ok, cancelRes.text).toBe(true);
		expect(cancelRes.task?.status).toBe("cancelled");
		expect(existsSync(cancelledMarker)).toBe(false);
		expect(manager.hasRunning("m1")).toBe(false);

		// 4) Release the { run } gate -> bg1 automatically advances from queued -> running -> passed.
		writeFileSync(gateMarker, "go", "utf8");
		const gateRes = await runPromise;
		expect(gateRes.ok).toBe(true);
		expect(gateRes.results[0]?.logPath).toMatch(/\/wf-shared-gate-v1-check1\.log$/);
		await waitFor(() => completed.includes(`${bg1.task!.id}:passed`), 5_000);
		expect(existsSync(bg2Ran)).toBe(true);
		expect(existsSync(cancelledMarker)).toBe(false);
		expect(queue.snapshot().runningCount).toBe(0);
		expect(queue.snapshot().queuedCount).toBe(0);

		// 5) With low host load (headroom available), two bg_tasks run concurrently after warmup.
		cpuRatio = 0.2;
		const releaseAll = join(dir, "release-concurrent");
		const holdCmd = `node -e 'const fs=require("node:fs"); const t=setInterval(()=>{ if(fs.existsSync(${JSON.stringify(releaseAll)})){ clearInterval(t); process.exit(0); } }, 20);'`;
		const c1 = manager.start({ owner: "boss", command: holdCmd, dir, dirLabel: "root" });
		const c2 = manager.start({ owner: "m1", command: holdCmd, dir, dirLabel: "dept:eng" });
		expect(c1.ok && c2.ok).toBe(true);
		await waitFor(() => queue.snapshot().runningCount === 2, 3_000);
		expect(manager.status("boss", c1.task!.id).task?.status).toBe("running");
		expect(manager.status("m1", c2.task!.id).task?.status).toBe("running");
		writeFileSync(releaseAll, "go", "utf8");
		await waitFor(() => completed.includes(`${c1.task!.id}:passed`) && completed.includes(`${c2.task!.id}:passed`), 5_000);
	} finally {
		runner.cancelAll();
		manager.cancelAll("test cleanup");
		queue.clear();
	}
});

it("exposes tailored leaf bg_task to worker/reviewer/explorer with cap=1 wait reminder, auto-bound status/cancel, read-only guards, and deliver() refusal while active", async () => {
	const dir = freshGitRepo("bg-leaf-roles");
	const rt = new OrdonRuntime({
		cwd: dir,
		sessionId: "sess-bg-leaf",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.insert = async () => "";
	ensureDirs(rt.paths);
	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "Kai", role: "worker", department: "" },
		{ name: "rev1", codename: "Lin", role: "reviewer", department: "" },
		{ name: "exp1", codename: "Zhou", role: "explorer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);
	rt.start();

	// 1) ROLE_TOOLS grants bg_task to all member roles, while leaf tool schema strips wfId/snapshotId.
	for (const role of ["manager", "worker", "reviewer", "explorer"] as const) {
		expect(ROLE_TOOLS[role]).toContain("bg_task");
	}
	const workerTool = createMemberBgTaskTool(1, "worker", () => true, (req) => rt.handleMemberRpc("w1", req));
	const managerTool = createMemberBgTaskTool(1, "manager", () => true);
	const workerProps = Object.keys((workerTool.parameters as { properties: Record<string, unknown> }).properties);
	const managerProps = Object.keys((managerTool.parameters as { properties: Record<string, unknown> }).properties);
	expect(workerProps).not.toContain("wfId");
	expect(workerProps).not.toContain("snapshotId");
	expect(managerProps).toContain("wfId");
	expect(managerProps).toContain("snapshotId");

	// 2) Assign an isolated task to worker w1 so w1 has a bound worktree to run heavy checks in.
	const wt = createWorktree({ root: dir, taskId: "t-leaf-1", owner: "w1", assigner: "boss" });
	const internalTasks = (rt as unknown as { tasks: { mutateAssignedTasks: (fn: (m: Map<string, Record<string, unknown>>, d: () => void) => boolean) => void } }).tasks;
	internalTasks.mutateAssignedTasks((tasks, markDirty) => {
		tasks.set("t-leaf-1", {
			taskId: "t-leaf-1",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			reportPath: reportFile(rt.paths, "t-leaf-1"),
			text: "Implement feature",
			state: "active",
			createdAt: Date.now(),
			worktreeId: wt.taskId,
			generation: 1,
		});
		markDirty();
		return true;
	});

	// 3) Worker starts a long-running bg_task via tailored tool; runs inside its bound worktree.
	const releaseFile = join(wt.path, "release-leaf");
	const holdCmd = `node -e 'const fs=require("node:fs"); const t=setInterval(()=>{ if(fs.existsSync(${JSON.stringify(releaseFile)})){ clearInterval(t); console.log("LEAF_DONE"); process.exit(0); } }, 20);'`;
	const startRes = await workerTool.execute("w-bg-1", { command: holdCmd, label: "worker check" }, undefined, undefined, {} as never);
	expect(startRes.isError).toBeFalsy();
	const bgId = (startRes.details as { checkId?: string })?.checkId;
	expect(bgId).toBe("bg-1");
	expect((startRes.content[0] as { text: string }).text).toContain("Dir: task:t-leaf-1");

	// 4) Second concurrent bg_task from the same leaf member is refused with explicit wait reminder.
	const secondRes = await workerTool.execute("w-bg-2", { command: "echo second" }, undefined, undefined, {} as never);
	expect(secondRes.isError).toBe(true);
	const secondText = (secondRes.content[0] as { text: string }).text;
	expect(secondText).toContain("concurrency limit reached (1 active bg_task");
	expect(secondText).toContain(`wait({ targets: ["${bgId}"] })`);

	// 5) Worker can omit `id` on status -> auto-binds to bg-1.
	const statusNoId = await workerTool.execute("w-bg-3", { action: "status" }, undefined, undefined, {} as never);
	expect(statusNoId.isError).toBeFalsy();
	expect((statusNoId.content[0] as { text: string }).text).toContain(`[BG TASK ${bgId}]`);

	// 6) Worker can wait() on its active bg_task, and waitBarrierBgTasks forwards it for leaf roles.
	expect(
		checkMemberWait({
			role: "worker",
			awaitingReply: false,
			hasRunningBgTasks: true,
			runningBgTaskIds: new Set([bgId!]),
			requestedBgTasks: [bgId!],
			delegatedTasks: [],
		}),
	).toEqual({ allowed: true });
	expect(waitBarrierBgTasks("worker", [bgId!])).toEqual([bgId!]);
	expect(waitBarrierBgTasks("reviewer", [bgId!])).toEqual([bgId!]);

	// 7) deliver() is REFUSED while worker's bg_task is active, reminding to wait or cancel first.
	const deliverBlocked = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-blocked",
		generation: 1,
		taskId: "t-leaf-1",
		body: "Finished feature early",
		fields: { summary: "Finished feature early" },
	});
	expect(deliverBlocked.ok).toBe(false);
	expect(deliverBlocked.text).toContain("Deliverable refused: you still have active background task(s)");
	expect(deliverBlocked.text).toContain(bgId!);
	expect(deliverBlocked.text).toContain(`wait({ targets: ["${bgId}"] })`);

	// 8) Auto-bound cancel (no `id` passed) cancels bg-1 cleanly, after which deliver() succeeds!
	const cancelNoId = await workerTool.execute("w-bg-4", { action: "cancel" }, undefined, undefined, {} as never);
	expect(cancelNoId.isError).toBeFalsy();
	expect((cancelNoId.content[0] as { text: string }).text).toContain(`Cancelled background task ${bgId}`);
	expect(rt.bgTasks.hasRunning("w1")).toBe(false);

	const deliverOk = await rt.handleMemberRpc("w1", {
		kind: "deliver",
		requestId: "del-ok",
		generation: 1,
		taskId: "t-leaf-1",
		body: "Finished feature after bg_task settled",
		fields: { summary: "Finished feature after bg_task settled" },
	});
	expect(deliverOk.ok, deliverOk.text).toBe(true);

	// 9) Reviewer / explorer remain strictly read-only when running bg_task (refused statically when unsandboxed, or blocked by read-only bwrap mount when sandboxed).
	const revMutate = rt.runBgTask("rev1", { command: "rm -rf app.ts" }, 1);
	if (revMutate.ok) {
		await waitFor(() => !rt.bgTasks.hasRunning("rev1"), 4_000);
		expect(rt.bgTasks.status("rev1", revMutate.task!.id).task?.status).toBe("failed");
	} else {
		expect(revMutate.ok).toBe(false);
	}
	expect(existsSync(join(dir, "app.ts")), "reviewer bg_task must never delete repo files").toBe(true);
	const expReadOnly = rt.runBgTask("exp1", { command: "git status --short" }, 1);
	expect(expReadOnly.ok, expReadOnly.text).toBe(true);
	await waitFor(() => !rt.bgTasks.hasRunning("exp1"), 4_000);
	expect(rt.bgTasks.status("exp1", expReadOnly.task!.id).task?.status).toBe("passed");
});

it("bg_task immediate spawn failure removes the orphan log file", () => {
	const dir = freshGitRepo("bg-spawn-throw-orphan-log");
	const paths = ordonPaths(dir);
	const manager = new BgTaskManager(paths, () => {});
	try {
		// A NUL byte makes Node's spawn() throw synchronously (ERR_INVALID_ARG_VALUE) on the immediate start path.
		const started = manager.start({
			owner: "boss",
			command: "echo\u0000hello",
			dir,
			dirLabel: "repo",
		});
		expect(started.ok).toBe(false);
		expect(started.text).toContain("Failed to start bg_task");
		const logDir = join(paths.logs, "bg-tasks");
		const leftoverLogs = existsSync(logDir) ? readdirSync(logDir).filter((name) => name.startsWith("bg-") && name.endsWith(".log")) : [];
		expect(leftoverLogs).toEqual([]);
	} finally {
		manager.cancelAll("test cleanup");
	}
});
