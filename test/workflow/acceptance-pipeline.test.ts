import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { loadConfig, patchConfigFile } from "../../src/project/config.js";
import { stewardPaths } from "../../src/project/paths.js";
import { hireMembers, saveTeam } from "../../src/team/team.js";
import { DEFAULT_CONFIG } from "../../src/team/types.js";
import { createCreateTaskTool } from "../../src/tools/boss/create-task.js";
import { parseSettingCliAssignment } from "../../src/tui/settings.js";
import {
	evaluateReviewExemption,
	formatAcceptanceCard,
	isDocPath,
	normalizeTaskAcceptanceStrict,
	resolveEffectiveReviewMode,
	shouldRunAcceptancePipeline,
	type AcceptancePolicyConfig,
} from "../../src/workflow/acceptance.js";
import { captureWorktreeFingerprint, computeWorktreeDrift } from "../../src/workflow/acceptance-runner.js";
import { renderDeliverableBody } from "../../src/workflow/deliverable.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { readTaskLedger } from "../../src/workflow/task-store.js";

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
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop()!;
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Ignore cleanup errors.
		}
	}
});

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
}

function freshGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
	tmpDirs.push(dir);
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.name", "Test User");
	gitIn(dir, "config", "user.email", "test@example.com");
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "README.md"), "# Demo\n", "utf8");
	writeFileSync(join(dir, "src/store.ts"), "export const version = 1;\n", "utf8");
	gitIn(dir, "add", ".");
	gitIn(dir, "commit", "-m", "init");
	return dir;
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

async function waitUntil(pred: () => boolean, timeoutMs = 8_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (pred()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

it("acceptance pure helpers: strict normalization, review exemptions, and [ACCEPT] card rendering", () => {
	const norm = normalizeTaskAcceptanceStrict({
		checks: [" echo ok ", "echo ok", "echo two"],
		review: "auto",
		reviewer: " yu ",
	});
	expect(norm).toEqual({
		checks: ["echo ok", "echo two"],
		review: "auto",
		reviewer: "yu",
	});
	expect(normalizeTaskAcceptanceStrict({ reviewer: "yu" })).toEqual({
		review: "required",
		reviewer: "yu",
	});
	expect(() => normalizeTaskAcceptanceStrict({ checks: ["git push origin master"] })).toThrow(/git push/);
	expect(() => normalizeTaskAcceptanceStrict({ review: "none", reviewer: "yu" })).toThrow(/cannot set both/);
	expect(() => normalizeTaskAcceptanceStrict({ review: "bogus" })).toThrow(/must be one of/);

	const policy: AcceptancePolicyConfig = {
		defaultReview: "auto",
		exemptDocsOnly: true,
		exemptMaxLines: 20,
		exemptMaxFiles: 2,
		exemptGlobs: ["scripts/*.txt", "config/**/*.json"],
	};
	expect(evaluateReviewExemption(["README.md", "docs/TASK-MODEL.md"], { files: 2, added: 80, deleted: 10 }, policy)).toEqual({
		exempt: true,
		reason: "docs-only",
	});
	expect(evaluateReviewExemption(["config/app/prod.json"], { files: 1, added: 40, deleted: 5 }, policy)).toEqual({
		exempt: true,
		reason: "matches exemptGlobs",
	});
	expect(evaluateReviewExemption(["src/a.ts"], { files: 1, added: 10, deleted: 5 }, policy)).toEqual({
		exempt: true,
		reason: "small edit (15 lines, 1 file)",
	});
	expect(evaluateReviewExemption(["src/a.ts"], { files: 1, added: 1, deleted: 0, binary: 1 }, policy)).toEqual({
		exempt: false,
	});
	expect(evaluateReviewExemption(["src/a.ts", "src/b.ts", "src/c.ts"], { files: 3, added: 3, deleted: 0 }, policy)).toEqual({
		exempt: false,
	});

	expect(resolveEffectiveReviewMode(undefined, DEFAULT_CONFIG.acceptance)).toBe("optional");
	expect(shouldRunAcceptancePipeline(undefined, DEFAULT_CONFIG.acceptance, { hasWorktree: true, isAutoCloseTask: false })).toBe(false);
	expect(shouldRunAcceptancePipeline({ checks: ["echo ok"] }, DEFAULT_CONFIG.acceptance, { hasWorktree: false, isAutoCloseTask: false })).toBe(true);
	expect(shouldRunAcceptancePipeline(undefined, { ...DEFAULT_CONFIG.acceptance, defaultReview: "auto" }, { hasWorktree: true, isAutoCloseTask: false })).toBe(true);
	expect(shouldRunAcceptancePipeline(undefined, { ...DEFAULT_CONFIG.acceptance, defaultReview: "auto" }, { hasWorktree: false, isAutoCloseTask: false })).toBe(false);

	const card = formatAcceptanceCard({
		taskId: "t-108",
		title: "Fix member profile",
		target: "hai",
		targetLabel: "Hai",
		version: 1,
		hasWorktree: true,
		diffStat: { files: 3, added: 134, deleted: 22 },
		state: {
			forVersion: 1,
			stage: "ready",
			checks: [
				{
					command: "pnpm vitest run",
					ok: true,
					exitCode: 0,
					durationMs: 1200,
					summary: [{ name: "Vitest", status: "6/6" }],
				},
			],
			reviewDecision: "required",
			reviewer: "yu",
			startedAt: 1,
			updatedAt: 2,
		},
		driftText: "none",
		reviewerLabel: "Yu",
	});
	expect(card).toContain("[ACCEPT] t-108 · Fix member profile (Hai · v1)");
	expect(card).toContain("Diff");
	expect(card).toContain("3 files +134/-22");
	expect(card).toContain("Vitest");
	expect(card).toContain("6/6");
	expect(card).toContain("approved by Yu");
	expect(card).toContain("Drift");
	expect(card).toContain("none");
	expect(card).toContain("Ready to merge");
	expect(card).toContain('finish_task({ taskId: "t-108", merge: true })');
});

it("isDocPath and docs-only exemption match genuine documentation only, never code under docs/", () => {
	for (const docPath of [
		"README.md",
		"CHANGELOG",
		"LICENSE",
		"AGENTS.md",
		"docs/guide.md",
		"docs/notes.txt",
		"docs/images/arch.png",
		"docs\\diagram.svg",
	]) {
		expect(isDocPath(docPath), docPath).toBe(true);
	}
	for (const codePath of [
		"src/README.ts",
		"AGENTS.json",
		"LICENSE.sh",
		"docs/scripts/deploy.sh",
		"docs/config.json",
		"docs/tool.py",
		"README.ts",
		"nested/README",
	]) {
		expect(isDocPath(codePath), codePath).toBe(false);
	}

	const docsOnlyPolicy: AcceptancePolicyConfig = {
		defaultReview: "auto",
		exemptDocsOnly: true,
		exemptMaxLines: 0,
		exemptMaxFiles: 0,
	};
	expect(
		evaluateReviewExemption(["README.md", "docs/guide.md", "CHANGELOG", "docs/notes.txt"], { files: 4, added: 40, deleted: 5 }, docsOnlyPolicy),
	).toEqual({ exempt: true, reason: "docs-only" });
	for (const codeFiles of [["src/README.ts"], ["AGENTS.json"], ["LICENSE.sh"], ["docs/scripts/deploy.sh"], ["docs/guide.md", "docs/config.json"]]) {
		expect(
			evaluateReviewExemption(codeFiles, { files: codeFiles.length, added: 40, deleted: 5 }, docsOnlyPolicy),
			codeFiles.join(","),
		).toEqual({ exempt: false });
	}
});

it("config and settings CLI persist acceptance policy fields", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-acc-cfg-"));
	tmpDirs.push(dir);
	const prevGlobal = process.env.PI_STEWARD_GLOBAL_CONFIG;
	process.env.PI_STEWARD_GLOBAL_CONFIG = "none";
	try {
		const paths = stewardPaths(dir);
		expect(loadConfig(paths).acceptance).toEqual(DEFAULT_CONFIG.acceptance);

		const p1 = parseSettingCliAssignment("acceptance.defaultReview", "auto");
		expect(p1.ok).toBe(true);
		const p2 = parseSettingCliAssignment("acceptance.exemptDocsOnly", "off");
		expect(p2.ok).toBe(true);
		const p3 = parseSettingCliAssignment("acceptance.exemptMaxLines", "35");
		expect(p3.ok).toBe(true);
		const p4 = parseSettingCliAssignment("acceptance.exemptMaxFiles", "4");
		expect(p4.ok).toBe(true);
		const p5 = parseSettingCliAssignment("acceptance.exemptGlobs", "*.md,docs/**");
		expect(p5.ok).toBe(true);

		patchConfigFile(paths.projectConfig, {
			acceptance: {
				defaultReview: "auto",
				exemptDocsOnly: false,
				exemptMaxLines: 35,
				exemptMaxFiles: 4,
				exemptGlobs: ["*.md", "docs/**"],
			},
		});
		const reloaded = loadConfig(paths);
		expect(reloaded.acceptance).toEqual({
			defaultReview: "auto",
			exemptDocsOnly: false,
			exemptMaxLines: 35,
			exemptMaxFiles: 4,
			defaultAutoReworkMaxRounds: 2,
			exemptGlobs: ["*.md", "docs/**"],
		});
	} finally {
		if (prevGlobal === undefined) delete process.env.PI_STEWARD_GLOBAL_CONFIG;
		else process.env.PI_STEWARD_GLOBAL_CONFIG = prevGlobal;
	}
});

it("E2E happy path: deliver runs checks in frozen worktree, auto-dispatches idle reviewer, and emits one [ACCEPT] card with live Drift", async () => {
	const dir = freshGitRepo("steward-acc-happy");
	const bossMessages: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-acc-happy",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossMessages.push(text);
			return true;
		},
	});
	runtimes.push(rt);

	hireMembers(rt.team, rt.paths, [
		{ name: "hai", codename: "Hai", role: "worker", department: "" },
		{ name: "yu", codename: "Yu", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);
	rt.reload();

	const gates = new Map<string, ReturnType<typeof deferred<{ status: "done" | "failed"; text: string }>>>();
	const prompts = new Map<string, string>();
	const boundDirs = new Map<string, string>();

	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async (name, cwd) => {
		if (cwd) boundDirs.set(name, cwd);
	};
	rt.pool.runTask = async (name, prompt) => {
		prompts.set(name, prompt);
		const g = deferred<{ status: "done" | "failed"; text: string }>();
		gates.set(name, g);
		return await g.promise;
	};
	rt.start();

	const createTool = createCreateTaskTool(() => rt);
	const res = await createTool.execute(
		"acc-1",
		{
			target: "hai",
			title: "Fix store export",
			goal: "Update version in src/store.ts",
			isolate: true,
			acceptance: {
				checks: ["node -e 'console.log(\"Tests  6 passed (6)\")'"],
				review: "required",
			},
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(res.isError).toBeFalsy();
	const taskId = (res.details as { taskId: string }).taskId;

	await waitUntil(() => gates.has("hai"), 5_000, "hai start");
	const wtDir = boundDirs.get("hai")!;
	writeFileSync(join(wtDir, "src/store.ts"), "export const version = 2;\nexport const ok = true;\n", "utf8");

	const fields = { summary: "Updated store version to 2" };
	const delRes = await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "del-hai-1",
		generation: 1,
		taskId,
		fields,
		body: renderDeliverableBody(fields),
	});
	expect(delRes.ok).toBe(true);
	gates.get("hai")!.resolve({ status: "done", text: "done" });

	// Raw premature `[deliver v1]` receipt must NOT have woken Boss
	expect(bossMessages.some((m) => m.includes("[deliver v1"))).toBe(false);

	// Wait for check to pass and idle reviewer `yu` to be auto-dispatched!
	await waitUntil(() => gates.has("yu"), 8_000, "auto-dispatched reviewer yu");

	// While reviewer is reviewing, Boss can `wait()` and subject is in REVIEWING (not ACCEPT)
	expect(rt.checkBossWait({ tasks: [taskId], mode: "all" })).toEqual({ allowed: true });
	const ledgerWhileReviewing = readTaskLedger(rt.paths);
	const reviewTaskId = ledgerWhileReviewing.get(taskId)?.acceptanceState?.reviewTaskId;
	expect(reviewTaskId).toBeTruthy();

	// Reviewer task contract must tell `yu` that automated checks already passed
	const reviewBody = ledgerWhileReviewing.get(reviewTaskId!)?.text ?? "";
	expect(reviewBody).toContain("Automated acceptance checks already passed");
	expect(reviewBody).toContain("Vitest: 6/6");

	// Advance master by 1 commit while review is in flight to verify live Drift detection!
	writeFileSync(join(dir, "README.md"), "# Demo updated\n", "utf8");
	gitIn(dir, "add", "README.md");
	gitIn(dir, "commit", "-m", "docs: advance master");

	// Reviewer `yu` delivers `Accepted`
	const revFields = { summary: "Accepted: clean change and checks passed." };
	const revDel = await rt.handleMemberRpc("yu", {
		kind: "deliver",
		requestId: "del-yu-1",
		generation: 1,
		taskId: reviewTaskId!,
		fields: revFields,
		body: renderDeliverableBody(revFields),
	});
	expect(revDel.ok).toBe(true);
	gates.get("yu")!.resolve({ status: "done", text: "approved" });

	await waitUntil(() => bossMessages.some((m) => m.includes("[ACCEPT]")), 5_000, "[ACCEPT] card");
	const acceptMsg = bossMessages.find((m) => m.includes("[ACCEPT]"))!;
	expect(acceptMsg).toContain(`[ACCEPT] ${taskId}`);
	expect(acceptMsg).toContain("Vitest");
	expect(acceptMsg).toContain("6/6");
	expect(acceptMsg).toContain("approved by Yu");
	expect(acceptMsg).toContain("+1 commit on master");
	expect(acceptMsg).toContain("Ready to merge");
	expect(acceptMsg).toContain(`finish_task({ taskId: "${taskId}", merge: true })`);

	// Boss retains final merge authority
	const fin = await rt.finishTask("boss", taskId, { outcome: "done", merge: true, message: "feat: version 2" });
	expect(fin.ok, fin.message).toBe(true);
	expect(readFileSync(join(dir, "src/store.ts"), "utf8")).toContain("version = 2");
});

it("E2E check failure (A1): failing check skips reviewer, marks BLOCKED, logs redacted output, and rework v2 recovers cleanly", async () => {
	const dir = freshGitRepo("steward-acc-fail");
	const bossMessages: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-acc-fail",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossMessages.push(text);
			return true;
		},
	});
	runtimes.push(rt);

	hireMembers(rt.team, rt.paths, [
		{ name: "hai", codename: "Hai", role: "worker", department: "" },
		{ name: "yu", codename: "Yu", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);
	rt.reload();

	const gates = new Map<string, ReturnType<typeof deferred<{ status: "done" | "failed"; text: string }>>>();
	const startedMembers: string[] = [];
	const boundDirs = new Map<string, string>();
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async (name, cwd) => {
		if (cwd) boundDirs.set(name, cwd);
	};
	rt.pool.runTask = async (name) => {
		startedMembers.push(name);
		const g = deferred<{ status: "done" | "failed"; text: string }>();
		gates.set(name, g);
		return await g.promise;
	};
	rt.start();

	const task = await rt.createTask("hai", "Fix version check", undefined, undefined, {
		isolate: true,
		acceptance: {
			checks: [
				"node -e 'const fs = require(\"fs\"); if (!fs.readFileSync(\"src/store.ts\",\"utf8\").includes(\"version = 2\")) { console.error(\"AssertionError: token ghp_1234567890abcdef1234567890abcdef1234\"); process.exit(1); }'",
			],
			review: "none",
			autoRework: false,
		},
	});

	await waitUntil(() => gates.has("hai"), 5_000, "hai v1");
	const wtDir = boundDirs.get("hai")!;
	writeFileSync(join(wtDir, "src/store.ts"), "export const version = 999;\n", "utf8");

	const v1Fields = { summary: "First attempt" };
	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "del-v1",
		generation: 1,
		taskId: task.taskId,
		fields: v1Fields,
		body: renderDeliverableBody(v1Fields),
	});
	gates.get("hai")!.resolve({ status: "done", text: "v1" });

	await waitUntil(() => bossMessages.some((m) => m.includes("[ACCEPT BLOCKED]")), 8_000, "[ACCEPT BLOCKED]");
	// Reviewer must NOT have been dispatched on failing check
	expect(startedMembers).toEqual(["hai"]);
	const blockedMsg = bossMessages.find((m) => m.includes("[ACCEPT BLOCKED]"))!;
	expect(blockedMsg).toContain("FAIL");
	expect(blockedMsg).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");
	expect(blockedMsg).toContain(`rework_task({ taskId: "${task.taskId}"`);

	// Verify log file is M13-redacted and `[READY]` shows BLOCKED
	const accState = readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState;
	expect(accState?.stage).toBe("blocked");
	expect(accState?.checks[0]?.logPath).toBeTruthy();
	const logContent = readFileSync(join(dir, accState!.checks[0]!.logPath!), "utf8");
	expect(logContent).not.toContain("ghp_1234567890abcdef1234567890abcdef1234");
	expect(rt.formatReadyQueue("boss")).toContain("BLOCKED (1)");

	// Rework clears old acceptanceState and v2 passes cleanly!
	gates.delete("hai");
	const rw = await rt.reworkTask("boss", task.taskId, "Set version = 2");
	expect(rw.ok, rw.message).toBe(true);
	expect(readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState).toBeUndefined();

	await waitUntil(() => gates.has("hai"), 5_000, "hai v2");
	writeFileSync(join(wtDir, "src/store.ts"), "export const version = 2;\n", "utf8");
	const v2Fields = { summary: "Fixed version to 2", reworkResponse: "Updated version = 2" };
	const delV2 = await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "del-v2",
		generation: 1,
		taskId: task.taskId,
		expectedVersion: 2,
		fields: v2Fields,
		body: renderDeliverableBody(v2Fields),
	});
	expect(delV2.ok, delV2.text).toBe(true);
	gates.get("hai")!.resolve({ status: "done", text: "v2" });

	await waitUntil(
		() => bossMessages.some((m) => m.includes("[ACCEPT] ")),
		4_000,
		`[ACCEPT] v2 (msgs=${JSON.stringify(bossMessages)}, state=${JSON.stringify(readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState)})`,
	);
	const acceptV2 = bossMessages.find((m) => m.includes("[ACCEPT] "))!;
	expect(acceptV2).toContain("(Hai · v2)");
	expect(acceptV2).toContain("PASS");
	expect(acceptV2).toContain("Ready to merge");
});

it("E2E busy reviewer queueing and no-reviewer escalation (A2)", async () => {
	const dir = freshGitRepo("steward-acc-queue");
	const bossMessages: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-acc-queue",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossMessages.push(text);
			return true;
		},
	});
	runtimes.push(rt);

	hireMembers(rt.team, rt.paths, [
		{ name: "hai", codename: "Hai", role: "worker", department: "" },
		{ name: "yu", codename: "Yu", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);
	rt.reload();

	const gates = new Map<string, ReturnType<typeof deferred<{ status: "done" | "failed"; text: string }>>>();
	const sendCounts = new Map<string, number>();
	const boundDirs = new Map<string, string>();
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async (name, cwd) => {
		if (cwd) boundDirs.set(name, cwd);
	};
	rt.pool.runTask = async (name) => {
		sendCounts.set(name, (sendCounts.get(name) ?? 0) + 1);
		const g = deferred<{ status: "done" | "failed"; text: string }>();
		gates.set(name, g);
		return await g.promise;
	};
	rt.start();

	// Keep the sole reviewer `yu` busy with an unrelated task
	const busyTask = await rt.createTask("yu", "Audit unrelated module", undefined, undefined, { readOnly: true });
	await waitUntil(() => gates.has("yu"), 5_000, "yu busy task");

	const workTask = await rt.createTask("hai", "Implement feature", undefined, undefined, {
		isolate: true,
		acceptance: { review: "required" },
	});
	await waitUntil(() => gates.has("hai"), 5_000, "hai start");
	writeFileSync(join(boundDirs.get("hai")!, "src/store.ts"), "export const version = 3;\n", "utf8");

	const delFields = { summary: "Implemented version 3" };
	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "del-hai-q",
		generation: 1,
		taskId: workTask.taskId,
		fields: delFields,
		body: renderDeliverableBody(delFields),
	});
	gates.get("hai")!.resolve({ status: "done", text: "done" });

	// Should park in `waiting_reviewer` without waking Boss or escalating
	await waitUntil(
		() => readTaskLedger(rt.paths).get(workTask.taskId)?.acceptanceState?.stage === "waiting_reviewer",
		5_000,
		"waiting_reviewer stage",
	);
	expect(rt.formatReadyQueue("boss")).toContain("waiting reviewer");
	expect(rt.checkBossWait({ tasks: [workTask.taskId], mode: "all" })).toEqual({ allowed: true });

	// Finish `yu`'s busy task -> queued acceptance review auto-dispatches immediately!
	const yuGate1 = gates.get("yu")!;
	gates.delete("yu");
	yuGate1.resolve({ status: "done", text: "audit done" });
	const finYu = await rt.finishTask("boss", busyTask.taskId, { outcome: "done" });
	expect(finYu.ok, finYu.message).toBe(true);

	await waitUntil(
		() => readTaskLedger(rt.paths).get(workTask.taskId)?.acceptanceState?.stage === "reviewing",
		3_000,
		`auto-dispatched review (acc=${JSON.stringify(readTaskLedger(rt.paths).get(workTask.taskId)?.acceptanceState)}, yuState=${rt.tracker.get("yu")?.state}, assigned=${[...rt.assignedTasks.values()].map((t) => `${t.taskId}:${t.target}:${t.state}`).join(",")})`,
	);
	await waitUntil(() => (sendCounts.get("yu") ?? 0) === 2, 3_000, "yu second runTask");
	expect(sendCounts.get("yu")).toBe(2);

	// Now test 0-reviewer escalation in a separate fresh runtime with only a worker
	const dir2 = freshGitRepo("steward-acc-norev");
	const bossMsgs2: string[] = [];
	const rt2 = new StewardRuntime({
		cwd: dir2,
		sessionId: "boss-acc-norev",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossMsgs2.push(text);
			return true;
		},
	});
	runtimes.push(rt2);
	hireMembers(rt2.team, rt2.paths, [{ name: "hai", codename: "Hai", role: "worker", department: "" }]);
	saveTeam(rt2.paths, rt2.team);
	rt2.reload();
	const gate2 = deferred<{ status: "done" | "failed"; text: string }>();
	let dirHai2 = dir2;
	rt2.pool.say = async () => {};
	rt2.pool.insert = async () => "";
	rt2.pool.releaseMemberDir = async () => {};
	rt2.pool.setMemberDir = async (_n, cwd) => {
		if (cwd) dirHai2 = cwd;
	};
	rt2.pool.runTask = async () => await gate2.promise;
	rt2.start();

	const tNoRev = await rt2.createTask("hai", "Needs review with no reviewers", undefined, undefined, {
		isolate: true,
		acceptance: { review: "required" },
	});
	await waitUntil(() => dirHai2 !== dir2, 5_000, "hai2 worktree");
	writeFileSync(join(dirHai2, "src/store.ts"), "export const version = 4;\n", "utf8");
	await rt2.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "del-norev",
		generation: 1,
		taskId: tNoRev.taskId,
		fields: { summary: "Updated to 4" },
		body: renderDeliverableBody({ summary: "Updated to 4" }),
	});
	gate2.resolve({ status: "done", text: "done" });

	await waitUntil(() => bossMsgs2.some((m) => m.includes("[ACCEPT BLOCKED]")), 5_000, "no reviewer blocked card");
	expect(bossMsgs2.find((m) => m.includes("[ACCEPT BLOCKED]"))).toContain("no reviewer available in scope");
});

it("E2E exempt policy (review: auto): docs-only change skips review, emits exempt [ACCEPT] card, and detects post-deliver worktree tamper", async () => {
	const dir = freshGitRepo("steward-acc-exempt");
	const bossMessages: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-acc-exempt",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossMessages.push(text);
			return true;
		},
	});
	runtimes.push(rt);

	hireMembers(rt.team, rt.paths, [
		{ name: "hai", codename: "Hai", role: "worker", department: "" },
		{ name: "yu", codename: "Yu", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);
	rt.reload();

	const gates = new Map<string, ReturnType<typeof deferred<{ status: "done" | "failed"; text: string }>>>();
	const startedMembers: string[] = [];
	const boundDirs = new Map<string, string>();
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async (name, cwd) => {
		if (cwd) boundDirs.set(name, cwd);
	};
	rt.pool.runTask = async (name) => {
		startedMembers.push(name);
		const g = deferred<{ status: "done" | "failed"; text: string }>();
		gates.set(name, g);
		return await g.promise;
	};
	rt.start();

	const tDoc = await rt.createTask("hai", "Update README docs", undefined, undefined, {
		isolate: true,
		acceptance: { review: "auto" },
	});
	await waitUntil(() => gates.has("hai"), 5_000, "hai docs start");
	const wtDir = boundDirs.get("hai")!;
	writeFileSync(join(wtDir, "README.md"), "# Demo\n\nExpanded documentation.\n", "utf8");

	const snapBefore = captureWorktreeFingerprint(wtDir, dir, "master");
	expect(snapBefore.contentFingerprint).toBeTruthy();
	expect(computeWorktreeDrift(wtDir, dir, snapBefore)).toBe("none");

	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "del-doc-1",
		generation: 1,
		taskId: tDoc.taskId,
		fields: { summary: "Expanded README" },
		body: renderDeliverableBody({ summary: "Expanded README" }),
	});
	gates.get("hai")!.resolve({ status: "done", text: "done" });

	await waitUntil(() => bossMessages.some((m) => m.includes("[ACCEPT]")), 5_000, "exempt [ACCEPT] card");
	expect(startedMembers).toEqual(["hai"]);
	const msg = bossMessages.find((m) => m.includes("[ACCEPT]"))!;
	expect(msg).toContain("exempt (docs-only)");
	expect(msg).toContain("Drift");
	expect(msg).toContain("none");
	expect(msg).toContain("Ready to merge");
	// Idle reviewer `[Hint]` is suppressed for review-exempt tasks
	expect(rt.formatCapacityFooter("boss")).not.toContain("[Hint] Idle reviewer capacity");
	expect(existsSync(join(wtDir, "README.md"))).toBe(true);

	// Mutating the worktree after deliver triggers fingerprint drift detection
	writeFileSync(join(wtDir, "README.md"), "# Demo\n\nTampered.\n", "utf8");
	expect(computeWorktreeDrift(wtDir, dir, snapBefore)).toContain("worktree modified after deliver");
});

it("E2E review text without deliver settles acceptance (R1): Blocks subject and emits [ACCEPT BLOCKED]", async () => {
	const dir = freshGitRepo("steward-acc-r1");
	const bossMessages: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-acc-r1",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossMessages.push(text);
			return true;
		},
	});
	runtimes.push(rt);
	hireMembers(rt.team, rt.paths, [
		{ name: "hai", codename: "Hai", role: "worker", department: "" },
		{ name: "yu", codename: "Yu", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);
	rt.reload();

	const gates = new Map<string, ReturnType<typeof deferred<{ status: "done" | "failed"; text: string; error?: string }>>>();
	const boundDirs = new Map<string, string>();
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async (name, cwd) => {
		if (cwd) boundDirs.set(name, cwd);
	};
	rt.pool.runTask = async (name) => {
		const g = deferred<{ status: "done" | "failed"; text: string; error?: string }>();
		gates.set(name, g);
		return await g.promise;
	};
	rt.start();

	const task = await rt.createTask("hai", "Implement guarded feature", undefined, undefined, {
		isolate: true,
		acceptance: { review: "required", autoRework: false },
	});
	await waitUntil(() => gates.has("hai"), 5_000, "hai start");
	writeFileSync(join(boundDirs.get("hai")!, "src/store.ts"), "export const version = 7;\n", "utf8");
	const fields = { summary: "Added guarded feature" };
	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "del-r1",
		generation: 1,
		taskId: task.taskId,
		fields,
		body: renderDeliverableBody(fields),
	});
	gates.get("hai")!.resolve({ status: "done", text: "done" });
	await waitUntil(() => gates.has("yu"), 8_000, "yu review dispatched");
	const reviewTaskId = readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState?.reviewTaskId;
	expect(reviewTaskId).toBeTruthy();

	// Reviewer ends its turn with plain review text and never calls deliver.
	gates.get("yu")!.resolve({ status: "done", text: "Changes Required: add the missing guard" });

	await waitUntil(
		() => readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState?.stage === "blocked",
		8_000,
		"subject blocked after review text",
	);
	const subject = readTaskLedger(rt.paths).get(task.taskId)!;
	expect(subject.acceptanceState?.blockReason).toContain("changes_required by Yu");
	expect(subject.reviewVerdict?.status).toBe("changes_required");
	expect(subject.reviewFinishedAt).toBeGreaterThan(0);
	await waitUntil(() => bossMessages.some((m) => m.includes("[ACCEPT BLOCKED]")), 5_000, "[ACCEPT BLOCKED] card");
	const card = bossMessages.find((m) => m.includes("[ACCEPT BLOCKED]"))!;
	expect(card).toContain(`[ACCEPT BLOCKED] ${task.taskId}`);
	expect(card).toContain("changes_required by Yu");
});

it("E2E reviewer turn failure settles acceptance (R2): Blocks subject and emits [ACCEPT BLOCKED]", async () => {
	const dir = freshGitRepo("steward-acc-r2");
	const bossMessages: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-acc-r2",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossMessages.push(text);
			return true;
		},
	});
	runtimes.push(rt);
	hireMembers(rt.team, rt.paths, [
		{ name: "hai", codename: "Hai", role: "worker", department: "" },
		{ name: "yu", codename: "Yu", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);
	rt.reload();

	const gates = new Map<string, ReturnType<typeof deferred<{ status: "done" | "failed"; text: string; error?: string }>>>();
	const boundDirs = new Map<string, string>();
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async (name, cwd) => {
		if (cwd) boundDirs.set(name, cwd);
	};
	rt.pool.runTask = async (name) => {
		const g = deferred<{ status: "done" | "failed"; text: string; error?: string }>();
		gates.set(name, g);
		return await g.promise as never;
	};
	rt.start();

	const task = await rt.createTask("hai", "Implement feature under failing review", undefined, undefined, {
		isolate: true,
		acceptance: { review: "required" },
	});
	await waitUntil(() => gates.has("hai"), 5_000, "hai start");
	writeFileSync(join(boundDirs.get("hai")!, "src/store.ts"), "export const version = 8;\n", "utf8");
	const fields = { summary: "Version 8" };
	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "del-r2",
		generation: 1,
		taskId: task.taskId,
		fields,
		body: renderDeliverableBody(fields),
	});
	gates.get("hai")!.resolve({ status: "done", text: "done" });
	await waitUntil(() => gates.has("yu"), 8_000, "yu review dispatched");

	gates.get("yu")!.resolve({ status: "failed", text: "", error: "reviewer provider crashed" });

	await waitUntil(
		() => readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState?.stage === "blocked",
		8_000,
		"subject blocked after reviewer failure",
	);
	const subject = readTaskLedger(rt.paths).get(task.taskId)!;
	expect(subject.acceptanceState?.blockReason).toContain("reviewer failed: reviewer provider crashed");
	await waitUntil(() => bossMessages.some((m) => m.includes("[ACCEPT BLOCKED]")), 5_000, "[ACCEPT BLOCKED] card");
	const card = bossMessages.find((m) => m.includes("[ACCEPT BLOCKED]"))!;
	expect(card).toContain(`[ACCEPT BLOCKED] ${task.taskId}`);
	expect(card).toContain("reviewer provider crashed");
});

it("E2E pause/resume recovery (R3): interrupted checks resume without re-running completed side-effecting checks", async () => {
	const dir = freshGitRepo("steward-acc-r3");
	const bossMessages: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-acc-r3",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossMessages.push(text);
			return true;
		},
	});
	runtimes.push(rt);
	hireMembers(rt.team, rt.paths, [
		{ name: "hai", codename: "Hai", role: "worker", department: "" },
		{ name: "min", codename: "Min", role: "worker", department: "" },
		{ name: "yu", codename: "Yu", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);
	rt.reload();

	const gates = new Map<string, ReturnType<typeof deferred<{ status: "done" | "failed"; text: string }>>>();
	const boundDirs = new Map<string, string>();
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async (name, cwd) => {
		if (cwd) boundDirs.set(name, cwd);
	};
	rt.pool.runTask = async (name) => {
		const g = deferred<{ status: "done" | "failed"; text: string }>();
		gates.set(name, g);
		return await g.promise;
	};
	rt.start();

	// Keep another member busy so pauseWork actually pauses (and cancels in-flight checks).
	const busy = await rt.createTask("min", "Long unrelated work");
	await waitUntil(() => gates.has("min"), 5_000, "min busy start");

	const check1 = `AUTH_TOKEN=supersecretvalue node -e "require('node:fs').appendFileSync('side-effect.log','x'); console.log('Tests  1 passed (1)')"`;
	const check2 = `node -e "const fs=require('node:fs');const done=()=>console.log('Tests  2 passed (2)');const wait=()=>fs.existsSync('release.flag')?done():setTimeout(wait,25);fs.writeFileSync('check2.started','1');wait();"`;
	const task = await rt.createTask("hai", "Run side-effecting checks", undefined, undefined, {
		isolate: true,
		acceptance: { checks: [check1, check2], review: "required" },
	});
	await waitUntil(() => gates.has("hai"), 5_000, "hai start");
	const wtDir = boundDirs.get("hai")!;
	writeFileSync(join(wtDir, "src/store.ts"), "export const version = 9;\n", "utf8");
	const fields = { summary: "Version 9" };
	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "del-r3",
		generation: 1,
		taskId: task.taskId,
		fields,
		body: renderDeliverableBody(fields),
	});
	gates.get("hai")!.resolve({ status: "done", text: "done" });

	await waitUntil(() => existsSync(join(wtDir, "check2.started")), 8_000, "check2 started");
	expect(readFileSync(join(wtDir, "side-effect.log"), "utf8")).toBe("x");
	expect(readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState?.stage).toBe("verifying");
	expect(readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState?.checks.length).toBe(1);
	expect(readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState?.checks[0]?.command).toContain("AUTH_TOKEN=[REDACTED]");

	const paused = await rt.pauseWork("interrupt acceptance checks");
	expect(paused.ok, paused.message).toBe(true);
	expect(readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState?.stage).toBe("verifying");
	// Release the blocked second check before resuming; recovery re-runs only check2.
	writeFileSync(join(wtDir, "release.flag"), "go", "utf8");
	const resumed = await rt.resumeWork();
	expect(resumed.ok, resumed.message).toBe(true);

	await waitUntil(
		() => readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState?.stage === "reviewing",
		8_000,
		"review dispatched after resume",
	);
	expect(readFileSync(join(wtDir, "side-effect.log"), "utf8")).toBe("x");
	const st = readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState;
	expect(st?.checks.map((c) => c.ok)).toEqual([true, true]);
	expect(st?.checks).toHaveLength(2);
	// Cleanup: let the busy member settle so teardown is orderly.
	gates.get("min")?.resolve({ status: "done", text: "done" });
	await rt.finishTask("boss", busy.taskId, { outcome: "done" });
}, 20_000);

it("E2E empty review turn does not approve (R1-empty): Blocks with no verdict", async () => {
	const dir = freshGitRepo("steward-acc-r1-empty");
	const bossMessages: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-acc-r1-empty",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossMessages.push(text);
			return true;
		},
	});
	runtimes.push(rt);
	hireMembers(rt.team, rt.paths, [
		{ name: "hai", codename: "Hai", role: "worker", department: "" },
		{ name: "yu", codename: "Yu", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);
	rt.reload();

	const gates = new Map<string, ReturnType<typeof deferred<{ status: "done" | "failed"; text: string }>>>();
	const boundDirs = new Map<string, string>();
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async (name, cwd) => {
		if (cwd) boundDirs.set(name, cwd);
	};
	rt.pool.runTask = async (name) => {
		const g = deferred<{ status: "done" | "failed"; text: string }>();
		gates.set(name, g);
		return await g.promise;
	};
	rt.start();

	const task = await rt.createTask("hai", "Implement feature with empty review", undefined, undefined, {
		isolate: true,
		acceptance: { review: "required" },
	});
	await waitUntil(() => gates.has("hai"), 5_000, "hai start");
	writeFileSync(join(boundDirs.get("hai")!, "src/store.ts"), "export const version = 10;\n", "utf8");
	const fields = { summary: "Version 10" };
	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "del-r1-empty",
		generation: 1,
		taskId: task.taskId,
		fields,
		body: renderDeliverableBody(fields),
	});
	gates.get("hai")!.resolve({ status: "done", text: "done" });
	await waitUntil(() => gates.has("yu"), 8_000, "yu review dispatched");

	gates.get("yu")!.resolve({ status: "done", text: "   " });
	await waitUntil(
		() => readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState?.stage === "blocked",
		8_000,
		"subject blocked after empty review",
	);
	const subject = readTaskLedger(rt.paths).get(task.taskId)!;
	expect(subject.acceptanceState?.blockReason).toContain("reviewer produced no verdict");
	await waitUntil(() => bossMessages.some((m) => m.includes("[ACCEPT BLOCKED]")), 5_000, "[ACCEPT BLOCKED] card");
	expect(bossMessages.some((m) => m.includes("[ACCEPT]"))).toBe(false);
});

it("E2E v1 multi-check partial failure records firstCheckPassed false", async () => {
	const dir = freshGitRepo("steward-acc-first-check");
	const bossMessages: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-acc-first-check",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossMessages.push(text);
			return true;
		},
	});
	runtimes.push(rt);
	hireMembers(rt.team, rt.paths, [{ name: "hai", codename: "Hai", role: "worker", department: "" }]);
	saveTeam(rt.paths, rt.team);
	rt.reload();

	const gates = new Map<string, ReturnType<typeof deferred<{ status: "done" | "failed"; text: string }>>>();
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.runTask = async (name) => {
		const g = deferred<{ status: "done" | "failed"; text: string }>();
		gates.set(name, g);
		return await g.promise;
	};
	rt.start();

	const task = await rt.createTask("hai", "Partial check failure", undefined, undefined, {
		isolate: true,
		acceptance: { checks: ["true", "false"], review: "none", autoRework: false },
	});
	await waitUntil(() => gates.has("hai"), 5_000, "hai start");
	const fields = { summary: "Partial failure" };
	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "del-first-check",
		generation: 1,
		taskId: task.taskId,
		fields,
		body: renderDeliverableBody(fields),
	});
	gates.get("hai")!.resolve({ status: "done", text: "done" });
	await waitUntil(
		() => readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState?.stage === "blocked",
		8_000,
		"subject blocked after partial failure",
	);
	const subject = readTaskLedger(rt.paths).get(task.taskId)!;
	expect(subject.acceptanceState?.checks.map((c) => c.ok)).toEqual([true, false]);
	expect(subject.firstCheckPassed).toBe(false);
}, 10_000);
