import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import { hireMembers, saveTeam } from "../../src/team/team.js";
import {
	formatAcceptanceCard,
	formatIntegrationDriftBlock,
	normalizeTaskAcceptanceLenient,
	normalizeTaskAcceptanceStrict,
	resolveEffectiveIntegrationMode,
	shouldRunAcceptancePipeline,
	type AcceptancePolicyConfig,
} from "../../src/workflow/acceptance.js";
import {
	AcceptanceRunner,
	captureWorktreeFingerprint,
	computeIntegrationDrift,
	runIntegrationCandidateChecks,
} from "../../src/workflow/acceptance-runner.js";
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
	mkdirSync(join(dir, "src", "workflow"), { recursive: true });
	writeFileSync(join(dir, "README.md"), "# Demo\n", "utf8");
	writeFileSync(
		join(dir, "src", "workflow", "api.mjs"),
		'export function resolveTarget(host, taskId) {\n\treturn `${host}:${taskId}`;\n}\n',
		"utf8",
	);
	writeFileSync(
		join(dir, "src", "workflow", "caller.mjs"),
		'import { resolveTarget } from "./api.mjs";\nconst out = resolveTarget("root", "t-0");\nif (out !== "root:t-0") throw new Error(`unexpected: ${out}`);\n',
		"utf8",
	);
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

async function waitUntil(pred: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (pred()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

function listIntegrationTmpDirs(dir: string): string[] {
	const tmpRoot = join(stewardPaths(dir).root, "tmp");
	if (!existsSync(tmpRoot)) return [];
	return readdirSync(tmpRoot).filter((name) => name.startsWith("integration-"));
}

it("pure acceptance integration helpers: normalization, defaults, and structured card formatting", () => {
	expect(
		normalizeTaskAcceptanceStrict({
			checks: ["node -e 1"],
			integration: "on-overlap",
		}),
	).toEqual({
		checks: ["node -e 1"],
		integration: "on-overlap",
	});
	expect(normalizeTaskAcceptanceStrict({ integration: "always" })).toEqual({ integration: "always" });
	expect(() => normalizeTaskAcceptanceStrict({ integration: "invalid" })).toThrow(/acceptance\.integration must be one of/);
	expect(normalizeTaskAcceptanceLenient({ integration: "never" })).toEqual({ integration: "never" });
	expect(normalizeTaskAcceptanceLenient({ integration: "bad" })).toBeUndefined();

	expect(resolveEffectiveIntegrationMode({ checks: ["echo ok"] }, { hasIsolatedWorktree: true })).toBe("on-overlap");
	expect(resolveEffectiveIntegrationMode({ checks: ["echo ok"] }, { hasIsolatedWorktree: false })).toBe("never");
	expect(resolveEffectiveIntegrationMode({ checks: ["echo ok"], integration: "never" }, { hasIsolatedWorktree: true })).toBe(
		"never",
	);
	expect(resolveEffectiveIntegrationMode({ integration: "always" }, { hasIsolatedWorktree: true })).toBe("always");

	const defaultPolicy: AcceptancePolicyConfig = {
		defaultReview: "optional",
		exemptDocsOnly: true,
		exemptMaxLines: 20,
		exemptMaxFiles: 2,
	};
	expect(
		shouldRunAcceptancePipeline({ integration: "on-overlap" }, defaultPolicy, {
			hasWorktree: true,
			isAutoCloseTask: false,
		}),
	).toBe(true);
	expect(
		shouldRunAcceptancePipeline({ integration: "never" }, defaultPolicy, {
			hasWorktree: true,
			isAutoCloseTask: false,
		}),
	).toBe(false);

	expect(
		formatIntegrationDriftBlock({
			summary: "none",
			aheadCommits: 0,
			diverged: false,
			worktreeModifiedAfterDeliver: false,
			overlappingFiles: [],
			relatedModuleFiles: [],
			affectedSymbols: [],
			verificationNotes: [],
		}),
	).toBe("");

	const card = formatAcceptanceCard({
		taskId: "t-drift",
		title: "Update caller",
		target: "hai",
		targetLabel: "hai",
		version: 1,
		hasWorktree: true,
		diffStat: { files: 1, added: 5, deleted: 2 },
		state: {
			forVersion: 1,
			stage: "blocked",
			checks: [{ command: "node src/workflow/caller.mjs", ok: true, exitCode: 0, durationMs: 20 }],
			reviewDecision: "skipped",
			integrationStatus: "failed",
			integrationBaseSha: "abcdef1234567890",
			integrationChecks: [
				{
					command: "node src/workflow/caller.mjs",
					ok: false,
					exitCode: 1,
					durationMs: 25,
					errorSnippet: "Error: invalid object signature",
					logPath: ".pi/steward/teams/default/logs/acceptance/t-drift-v1-integration-check1.log",
				},
			],
			blockReason: "integration check failed: node src/workflow/caller.mjs",
			startedAt: 1,
			updatedAt: 2,
		},
		driftText: "+2 commits on master (1 related module file)",
		driftReport: {
			summary: "+2 commits on master (1 related module file)",
			baseBranch: "master",
			aheadCommits: 2,
			diverged: false,
			worktreeModifiedAfterDeliver: false,
			overlappingFiles: [],
			relatedModuleFiles: ["src/workflow/api.mjs"],
			affectedSymbols: ["resolveTarget"],
			verificationNotes: ["Worker checks passed on old base", "Integrated checks failed on abcdef12"],
		},
	});
	expect(card).toContain("[ACCEPT BLOCKED] t-drift");
	expect(card).toContain("Integration");
	expect(card).toContain("FAIL");
	expect(card).toContain("[Integration Drift]");
	expect(card).toContain("Base advanced: 2 commits on master");
	expect(card).toContain("src/workflow/api.mjs");
	expect(card).toContain("resolveTarget");
	expect(card).toContain("Error: invalid object signature");
});

it("Layer 1: detects pre-deliver base commits via merge-base, overlapping files, related modules, and affected symbols", () => {
	const dir = freshGitRepo("steward-drift-l1");
	const baseC0 = gitIn(dir, "rev-parse", "HEAD");
	const wtDir = join(dir, ".pi", "steward", "worktrees", "wt-b");
	gitIn(dir, "worktree", "add", "-b", "steward/task-b", wtDir, baseC0);

	// Worker B edits caller.mjs (same module as api.mjs) while still on C0.
	writeFileSync(
		join(wtDir, "src", "workflow", "caller.mjs"),
		'import { resolveTarget } from "./api.mjs";\nconst out = resolveTarget("worker-b", "t-2");\nif (out !== "worker-b:t-2") throw new Error(out);\n',
		"utf8",
	);

	// Meanwhile Worker A merges a signature change to api.mjs onto master (C1).
	writeFileSync(
		join(dir, "src", "workflow", "api.mjs"),
		'export function resolveTarget({ host, taskId }) {\n\tif (!host || !taskId) throw new Error("object args required");\n\treturn `${host}:${taskId}`;\n}\n',
		"utf8",
	);
	gitIn(dir, "add", "src/workflow/api.mjs");
	gitIn(dir, "commit", "-m", "worker A: change resolveTarget signature");

	// Even when captureWorktreeFingerprint runs AFTER C1 landed on master, baseHeadSha uses true merge-base (C0).
	const snap = captureWorktreeFingerprint(wtDir, dir, "master");
	expect(snap.baseHeadSha).toBe(baseC0);

	const report = computeIntegrationDrift({
		worktreePath: wtDir,
		targetDir: dir,
		state: {
			...snap,
			checks: [{ command: "node src/workflow/caller.mjs", ok: true, exitCode: 0, durationMs: 10 }],
		},
		writeScope: [{ path: "src/workflow/caller.mjs", symbols: ["resolveTarget"] }],
	});
	expect(report.aheadCommits).toBe(1);
	expect(report.diverged).toBe(false);
	expect(report.overlappingFiles).toEqual([]);
	expect(report.relatedModuleFiles).toEqual(["src/workflow/api.mjs"]);
	expect(report.affectedSymbols).toContain("resolveTarget");
	expect(report.summary).toContain("+1 commit on master");
	expect(report.summary).toContain("1 related module file");
	expect(report.verificationNotes).toContain("Worker checks passed on old base");
	expect(report.verificationNotes).toContain("Integrated verification pending");

	const block = formatIntegrationDriftBlock(report);
	expect(block).toContain("[Integration Drift]");
	expect(block).toContain("src/workflow/api.mjs");
	expect(block).toContain("resolveTarget");

	// Direct file overlap case as well
	writeFileSync(
		join(wtDir, "src", "workflow", "api.mjs"),
		'export function resolveTarget(host, taskId) {\n\treturn `${host}/${taskId}`;\n}\n',
		"utf8",
	);
	const overlapReport = computeIntegrationDrift({
		worktreePath: wtDir,
		targetDir: dir,
		state: snap,
	});
	expect(overlapReport.overlappingFiles).toEqual(["src/workflow/api.mjs"]);
	expect(overlapReport.summary).toContain("1 overlapping file");
});

it("drift detects cross-directory base renames against the worker's old path and keeps deleted-file symbols", () => {
	const dir = freshGitRepo("steward-drift-rename");
	const baseC0 = gitIn(dir, "rev-parse", "HEAD");
	const wtDir = join(dir, ".pi", "steward", "worktrees", "wt-rename");
	gitIn(dir, "worktree", "add", "-b", "steward/wt-rename", wtDir, baseC0);

	writeFileSync(
		join(wtDir, "src", "workflow", "api.mjs"),
		'export function resolveTarget(host, taskId) {\n\treturn `${host}:${taskId}-worker`;\n}\n',
		"utf8",
	);
	const snap = captureWorktreeFingerprint(wtDir, dir, "master");

	// Base moves api.mjs to another directory while keeping high similarity so default git diff sees a rename.
	mkdirSync(join(dir, "src", "core"), { recursive: true });
	gitIn(dir, "mv", "src/workflow/api.mjs", "src/core/api.mjs");
	writeFileSync(
		join(dir, "src", "core", "api.mjs"),
		'export function resolveTarget(host, taskId) {\n\treturn `${host}:${taskId}`;\n}\n',
		"utf8",
	);
	gitIn(dir, "add", "-A");
	gitIn(dir, "commit", "-m", "move api to src/core");

	const report = computeIntegrationDrift({
		worktreePath: wtDir,
		targetDir: dir,
		state: snap,
		writeScope: [{ path: "src/workflow/api.mjs", symbols: ["resolveTarget"] }],
	});
	expect(report.aheadCommits).toBe(1);
	expect(report.overlappingFiles).toContain("src/workflow/api.mjs");
	expect(report.affectedSymbols).toContain("resolveTarget");
});

it("drift keeps directory writeScope entries from polluting related-module detection", () => {
	const dir = freshGitRepo("steward-drift-dirscope");
	writeFileSync(join(dir, "src", "root-helper.mjs"), "export const rootHelper = 1;\n", "utf8");
	gitIn(dir, "add", "src/root-helper.mjs");
	gitIn(dir, "commit", "-m", "add root helper");
	const baseC0 = gitIn(dir, "rev-parse", "HEAD");
	const wtDir = join(dir, ".pi", "steward", "worktrees", "wt-dirscope");
	gitIn(dir, "worktree", "add", "-b", "steward/wt-dirscope", wtDir, baseC0);
	const snap = captureWorktreeFingerprint(wtDir, dir, "master");

	writeFileSync(join(dir, "src", "root-helper.mjs"), "export const rootHelper = 2;\n", "utf8");
	writeFileSync(
		join(dir, "src", "workflow", "api.mjs"),
		'export function resolveTarget(host, taskId) {\n\treturn `${host}:${taskId}-base`;\n}\n',
		"utf8",
	);
	gitIn(dir, "add", "-A");
	gitIn(dir, "commit", "-m", "base edits root helper and api");

	const objectScope = computeIntegrationDrift({
		worktreePath: wtDir,
		targetDir: dir,
		state: snap,
		writeScope: [{ dir: "src/workflow" }],
	});
	expect(objectScope.aheadCommits).toBe(1);
	expect(objectScope.overlappingFiles).toEqual(["src/workflow/api.mjs"]);
	expect(objectScope.relatedModuleFiles).toEqual([]);

	const stringScope = computeIntegrationDrift({
		worktreePath: wtDir,
		targetDir: dir,
		state: snap,
		writeScope: ["src/workflow/"],
	});
	expect(stringScope.overlappingFiles).toEqual(["src/workflow/api.mjs"]);
	expect(stringScope.relatedModuleFiles).toEqual([]);
});

it("drift keeps overlap and symbol analysis on a diverged base", () => {
	const dir = freshGitRepo("steward-drift-diverged");
	const baseC0 = gitIn(dir, "rev-parse", "HEAD");
	const wtDir = join(dir, ".pi", "steward", "worktrees", "wt-diverged");
	gitIn(dir, "worktree", "add", "-b", "steward/wt-diverged", wtDir, baseC0);
	writeFileSync(
		join(wtDir, "src", "workflow", "api.mjs"),
		'export function resolveTarget(host, taskId) {\n\treturn `${host}:${taskId}-worker`;\n}\n',
		"utf8",
	);
	const snap = captureWorktreeFingerprint(wtDir, dir, "master");

	// Replace master with an unrelated root commit so merge-base disappears (diverged history).
	gitIn(dir, "checkout", "--orphan", "fresh-root");
	gitIn(dir, "rm", "-rf", ".");
	mkdirSync(join(dir, "src", "workflow"), { recursive: true });
	writeFileSync(
		join(dir, "src", "workflow", "api.mjs"),
		'export function resolveTarget(host, taskId) {\n\treturn `${host}:${taskId}-fresh`;\n}\n',
		"utf8",
	);
	gitIn(dir, "add", "src/workflow/api.mjs");
	gitIn(dir, "commit", "-m", "fresh root");
	gitIn(dir, "branch", "-f", "master", "fresh-root");
	gitIn(dir, "checkout", "master");

	const report = computeIntegrationDrift({
		worktreePath: wtDir,
		targetDir: dir,
		state: snap,
		writeScope: [{ path: "src/workflow/api.mjs", symbols: ["resolveTarget"] }],
	});
	expect(report.diverged).toBe(true);
	expect(report.overlappingFiles).toContain("src/workflow/api.mjs");
	expect(report.affectedSymbols).toContain("resolveTarget");
});

it("trial merge overlay includes non-ASCII untracked files and untracked symlinks", async () => {
	const dir = freshGitRepo("steward-drift-overlay");
	const paths = stewardPaths(dir);
	const runner = new AcceptanceRunner();
	const baseC0 = gitIn(dir, "rev-parse", "HEAD");
	const wtDir = join(dir, ".pi", "steward", "worktrees", "wt-overlay");
	gitIn(dir, "worktree", "add", "-b", "steward/wt-overlay", wtDir, baseC0);
	const unicodeName = "\u6587\u6863.txt";
	writeFileSync(join(wtDir, unicodeName), "worker-notes\n", "utf8");
	symlinkSync(unicodeName, join(wtDir, "notes-link.txt"));

	writeFileSync(join(dir, "README.md"), "# Demo\nOverlay base.\n", "utf8");
	gitIn(dir, "add", "README.md");
	gitIn(dir, "commit", "-m", "base update");

	const res = await runIntegrationCandidateChecks({
		paths,
		taskId: "t-overlay",
		version: 1,
		owner: "boss",
		worktreePath: wtDir,
		targetDir: dir,
		baseBranch: "master",
		checks: [
			`test -f '${unicodeName}' && grep -q worker-notes '${unicodeName}'`,
			`test -L notes-link.txt && test "$(readlink notes-link.txt)" = "${unicodeName}"`,
		],
		runner,
	});
	expect(res.aborted).toBe(false);
	expect(res.status).toBe("passed");
	expect(listIntegrationTmpDirs(dir)).toEqual([]);
});

function createTestRuntime(
	dir: string,
	sessionId: string,
	members: Array<{ name: string; codename: string; role: "worker" | "reviewer" }>,
) {
	const bossMessages: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId,
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossMessages.push(text);
			return true;
		},
	});
	runtimes.push(rt);
	hireMembers(
		rt.team,
		rt.paths,
		members.map((m) => ({ ...m, department: "" })),
	);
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
	return { rt, bossMessages, gates, boundDirs };
}

it("Layer 2 E2E: catches silent semantic integration drift after clean git merge and cleans up ephemeral worktree", async () => {
	const dir = freshGitRepo("steward-drift-semantic");
	const paths = stewardPaths(dir);
	const { rt, bossMessages, gates, boundDirs } = createTestRuntime(dir, "boss-drift-semantic", [
		{ name: "hai", codename: "Hai", role: "worker" },
	]);

	const task = await rt.createTask("hai", "Update caller to pass task-42", undefined, undefined, {
		isolate: true,
		acceptance: {
			checks: ["node src/workflow/caller.mjs"],
			review: "none",
			integration: "on-overlap",
		},
	});
	await waitUntil(() => gates.has("hai"), 5_000, "hai start");
	const wtDir = boundDirs.get("hai")!;

	// Worker B modifies caller.mjs on old base C0 (works locally on C0!).
	writeFileSync(
		join(wtDir, "src", "workflow", "caller.mjs"),
		'import { resolveTarget } from "./api.mjs";\nconst out = resolveTarget("svc", "task-42");\nif (out !== "svc:task-42") throw new Error(`bad output: ${out}`);\n',
		"utf8",
	);

	// Meanwhile Worker A lands a breaking parameter signature change in src/workflow/api.mjs on master.
	writeFileSync(
		join(dir, "src", "workflow", "api.mjs"),
		'export function resolveTarget({ host, taskId }) {\n\tif (!host || !taskId) throw new Error("expected object signature");\n\treturn `${host}:${taskId}`;\n}\n',
		"utf8",
	);
	gitIn(dir, "add", "src/workflow/api.mjs");
	gitIn(dir, "commit", "-m", "worker A: switch resolveTarget to options object");
	const masterHeadBefore = gitIn(dir, "rev-parse", "HEAD");
	const wtContentBefore = readFileSync(join(wtDir, "src", "workflow", "caller.mjs"), "utf8");

	// worktree show also surfaces [Integration Drift] before acceptance!
	const showRes = rt.inspectWorktree(task.taskId, { detail: "summary" });
	expect(showRes.ok).toBe(true);
	expect(showRes.message).toContain("[Integration Drift]");
	expect(showRes.message).toContain("src/workflow/api.mjs");
	expect(showRes.message).toContain("resolveTarget");

	// Worker B delivers.
	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "del-sem-1",
		generation: 1,
		taskId: task.taskId,
		fields: { summary: "Updated caller for task-42" },
		body: renderDeliverableBody({ summary: "Updated caller for task-42" }),
	});
	gates.get("hai")!.resolve({ status: "done", text: "done" });

	await waitUntil(() => bossMessages.some((m) => m.includes("[ACCEPT BLOCKED]")), 8_000, "semantic [ACCEPT BLOCKED]");
	const card = bossMessages.find((m) => m.includes("[ACCEPT BLOCKED]"))!;
	expect(card).toContain("Integration");
	expect(card).toContain("FAIL");
	expect(card).toContain("[Integration Drift]");
	expect(card).toContain("src/workflow/api.mjs");
	expect(card).toContain("resolveTarget");
	expect(card).toContain("expected object signature");

	const ledgerRec = readTaskLedger(paths).get(task.taskId);
	expect(ledgerRec?.acceptanceState?.stage).toBe("blocked");
	expect(ledgerRec?.acceptanceState?.checks.every((c) => c.ok)).toBe(true);
	expect(ledgerRec?.acceptanceState?.integrationStatus).toBe("failed");
	expect(ledgerRec?.acceptanceState?.integrationBaseSha).toBe(masterHeadBefore);
	expect(ledgerRec?.acceptanceState?.integrationChecks?.[0]?.ok).toBe(false);

	// Main repo and worker worktree were never mutated, and temp integration worktree is completely cleaned up.
	expect(gitIn(dir, "rev-parse", "HEAD")).toBe(masterHeadBefore);
	expect(gitIn(dir, "status", "--porcelain", "--", ":(exclude).pi")).toBe("");
	expect(readFileSync(join(wtDir, "src", "workflow", "caller.mjs"), "utf8")).toBe(wtContentBefore);
	expect(listIntegrationTmpDirs(dir)).toEqual([]);
});

it("Layer 2 E2E: skips candidate checks on unrelated drift, passes compatible overlapping drift, and blocks merge conflicts", async () => {
	const dir = freshGitRepo("steward-drift-matrix");
	const paths = stewardPaths(dir);
	const runner = new AcceptanceRunner();
	const baseC0 = gitIn(dir, "rev-parse", "HEAD");

	// 1. Compatible overlapping drift: master adds a new export to src/workflow/api.mjs; worker edits caller.mjs.
	const wtPass = join(dir, ".pi", "steward", "worktrees", "wt-pass");
	gitIn(dir, "worktree", "add", "-b", "steward/wt-pass", wtPass, baseC0);
	writeFileSync(
		join(wtPass, "src", "workflow", "caller.mjs"),
		'import { resolveTarget } from "./api.mjs";\nconst out = resolveTarget("ok", "t-1");\nif (out !== "ok:t-1") throw new Error(out);\n',
		"utf8",
	);

	// 2. Conflicting drift: worker modifies line 1 of src/workflow/api.mjs incompatibly with master.
	const wtConflict = join(dir, ".pi", "steward", "worktrees", "wt-conflict");
	gitIn(dir, "worktree", "add", "-b", "steward/wt-conflict", wtConflict, baseC0);
	writeFileSync(
		join(wtConflict, "src", "workflow", "api.mjs"),
		'export function resolveTarget(host, taskId) {\n\treturn `${host}::${taskId}`;\n}\n',
		"utf8",
	);

	// Advance master on src/workflow/api.mjs (compatible with wtPass, conflicting with wtConflict).
	writeFileSync(
		join(dir, "src", "workflow", "api.mjs"),
		'export function resolveTarget(host, taskId) {\n\treturn `${host}:${taskId}`;\n}\nexport const helperVersion = 2;\n',
		"utf8",
	);
	gitIn(dir, "add", "src/workflow/api.mjs");
	gitIn(dir, "commit", "-m", "add helperVersion");

	const passRes = await runIntegrationCandidateChecks({
		paths,
		taskId: "t-pass",
		version: 1,
		owner: "boss",
		worktreePath: wtPass,
		targetDir: dir,
		baseBranch: "master",
		checks: ["node src/workflow/caller.mjs"],
		runner,
	});
	expect(passRes.aborted).toBe(false);
	expect(passRes.status).toBe("passed");
	expect(passRes.results).toHaveLength(1);
	expect(passRes.results[0]?.ok).toBe(true);
	expect(listIntegrationTmpDirs(dir)).toEqual([]);

	// Advance master on line 2 of api.mjs so wtConflict genuinely conflicts with master.
	writeFileSync(
		join(dir, "src", "workflow", "api.mjs"),
		'export function resolveTarget(host, taskId) {\n\treturn `${host}#${taskId}`;\n}\nexport const helperVersion = 2;\n',
		"utf8",
	);
	gitIn(dir, "add", "src/workflow/api.mjs");
	gitIn(dir, "commit", "-m", "change separator to #");

	const conflictRes = await runIntegrationCandidateChecks({
		paths,
		taskId: "t-conflict",
		version: 1,
		owner: "boss",
		worktreePath: wtConflict,
		targetDir: dir,
		baseBranch: "master",
		checks: ["node src/workflow/caller.mjs"],
		runner,
	});
	expect(conflictRes.aborted).toBe(false);
	expect(conflictRes.status).toBe("conflict");
	expect(conflictRes.conflictFiles).toContain("src/workflow/api.mjs");
	expect(listIntegrationTmpDirs(dir)).toEqual([]);

	// 3. E2E runtime check: non-overlapping drift (README.md only) skips candidate checks (`not_needed`),
	//    and `integration: "never"` skips candidate checks even on overlapping drift while surfacing `[Integration Drift]`.
	const { rt, bossMessages, gates, boundDirs } = createTestRuntime(dir, "boss-drift-matrix", [
		{ name: "hai", codename: "Hai", role: "worker" },
		{ name: "mu", codename: "Mu", role: "worker" },
	]);

	const tNoOverlap = await rt.createTask("hai", "Edit caller with unrelated base drift", undefined, undefined, {
		isolate: true,
		acceptance: {
			checks: ["node -e 'process.exit(0)'"],
			review: "none",
			integration: "on-overlap",
		},
	});
	await waitUntil(() => gates.has("hai"), 5_000, "hai start");
	writeFileSync(
		join(boundDirs.get("hai")!, "src", "workflow", "caller.mjs"),
		'import { resolveTarget } from "./api.mjs";\nresolveTarget("a", "b");\n',
		"utf8",
	);
	// Unrelated commit on README.md only
	writeFileSync(join(dir, "README.md"), "# Demo\nUnrelated note.\n", "utf8");
	gitIn(dir, "add", "README.md");
	gitIn(dir, "commit", "-m", "docs: unrelated readme update");

	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "del-no-overlap",
		generation: 1,
		taskId: tNoOverlap.taskId,
		fields: { summary: "Caller cleanup" },
		body: renderDeliverableBody({ summary: "Caller cleanup" }),
	});
	gates.get("hai")!.resolve({ status: "done", text: "done" });

	await waitUntil(() => bossMessages.some((m) => m.includes(tNoOverlap.taskId)), 8_000, "no-overlap [ACCEPT]");
	expect(readTaskLedger(paths).get(tNoOverlap.taskId)?.acceptanceState?.integrationStatus).toBe("not_needed");

	// Now test `integration: "never"` with real overlapping drift: must NOT run candidate check, MUST show `[Integration Drift]`.
	const tNever = await rt.createTask("mu", "Edit caller with integration never", undefined, undefined, {
		isolate: true,
		acceptance: {
			checks: ["node -e 'process.exit(0)'"],
			review: "none",
			integration: "never",
		},
	});
	await waitUntil(() => gates.has("mu"), 5_000, "mu start");
	writeFileSync(
		join(boundDirs.get("mu")!, "src", "workflow", "caller.mjs"),
		'import { resolveTarget } from "./api.mjs";\nresolveTarget("mu", "1");\n',
		"utf8",
	);
	writeFileSync(
		join(dir, "src", "workflow", "api.mjs"),
		'export function resolveTarget({ host, taskId }) {\n\treturn `${host}:${taskId}`;\n}\n',
		"utf8",
	);
	gitIn(dir, "add", "src/workflow/api.mjs");
	gitIn(dir, "commit", "-m", "breaking api change");

	await rt.handleMemberRpc("mu", {
		kind: "deliver",
		requestId: "del-never",
		generation: 1,
		taskId: tNever.taskId,
		fields: { summary: "Updated caller" },
		body: renderDeliverableBody({ summary: "Updated caller" }),
	});
	gates.get("mu")!.resolve({ status: "done", text: "done" });

	await waitUntil(() => bossMessages.some((m) => m.includes(tNever.taskId)), 8_000, "never [ACCEPT]");
	const neverCard = bossMessages.find((m) => m.includes(tNever.taskId))!;
	expect(neverCard).toContain("[ACCEPT]");
	expect(neverCard).toContain("[Integration Drift]");
	expect(neverCard).toContain("src/workflow/api.mjs");
	expect(neverCard).toContain("resolveTarget");
	expect(readTaskLedger(paths).get(tNever.taskId)?.acceptanceState?.integrationStatus).toBeUndefined();
});

it("bare deliver receipt (without acceptance pipeline) surfaces [Integration Drift] on overlapping base changes", async () => {
	const dir = freshGitRepo("steward-drift-bare");
	const { rt, bossMessages, gates, boundDirs } = createTestRuntime(dir, "boss-drift-bare", [
		{ name: "hai", codename: "Hai", role: "worker" },
	]);

	const task = await rt.createTask("hai", "Bare task updating caller", undefined, undefined, {
		isolate: true,
	});
	await waitUntil(() => gates.has("hai"), 5_000, "hai bare start");
	writeFileSync(
		join(boundDirs.get("hai")!, "src", "workflow", "caller.mjs"),
		'import { resolveTarget } from "./api.mjs";\nresolveTarget("bare", "1");\n',
		"utf8",
	);

	// Overlapping module commit lands on master while worker is coding.
	writeFileSync(
		join(dir, "src", "workflow", "api.mjs"),
		'export function resolveTarget(opts) {\n\treturn opts.host;\n}\n',
		"utf8",
	);
	gitIn(dir, "add", "src/workflow/api.mjs");
	gitIn(dir, "commit", "-m", "refactor resolveTarget");

	await rt.handleMemberRpc("hai", {
		kind: "deliver",
		requestId: "del-bare-1",
		generation: 1,
		taskId: task.taskId,
		fields: { summary: "Bare caller update" },
		body: renderDeliverableBody({ summary: "Bare caller update" }),
	});
	gates.get("hai")!.resolve({ status: "done", text: "done" });

	await waitUntil(() => bossMessages.some((m) => m.includes(task.taskId)), 8_000, "bare deliver receipt");
	const receipt = bossMessages.find((m) => m.includes(task.taskId))!;
	expect(receipt).toContain("[Integration Drift]");
	expect(receipt).toContain("src/workflow/api.mjs");
	expect(receipt).toContain("resolveTarget");
});

it("keeps directory-only writeScope sibling files out of overlappingFiles and folds multiple siblings per directory", () => {
	const dir = freshGitRepo("steward-drift-dir-fold");
	const baseC0 = gitIn(dir, "rev-parse", "HEAD");
	const wtDir = join(dir, ".pi", "steward", "worktrees", "wt-dir");
	gitIn(dir, "worktree", "add", "-b", "steward/task-dir", wtDir, baseC0);

	// Worker adds its own file inside `test/workflow/` while declaring directory writeScope `test/workflow/`.
	mkdirSync(join(wtDir, "test", "workflow"), { recursive: true });
	writeFileSync(join(wtDir, "test", "workflow", "mine.test.ts"), "export const mine = 1;\n", "utf8");

	// Meanwhile base lands three unrelated sibling test files in `test/workflow/` and one change in `src/workflow/api.mjs`.
	mkdirSync(join(dir, "test", "workflow"), { recursive: true });
	writeFileSync(join(dir, "test", "workflow", "other1.test.ts"), "export const a = 1;\n", "utf8");
	writeFileSync(join(dir, "test", "workflow", "other2.test.ts"), "export const b = 2;\n", "utf8");
	writeFileSync(join(dir, "test", "workflow", "other3.test.ts"), "export const c = 3;\n", "utf8");
	gitIn(dir, "add", "test/workflow");
	gitIn(dir, "commit", "-m", "add unrelated sibling tests");

	const snap = captureWorktreeFingerprint(wtDir, dir, "master");
	const report = computeIntegrationDrift({
		worktreePath: wtDir,
		targetDir: dir,
		state: snap,
		writeScope: ["test/workflow/"],
	});
	// Unrelated sibling files in a directory writeScope are relatedModuleFiles, NOT overlappingFiles.
	expect(report.overlappingFiles).toEqual([]);
	expect(report.relatedModuleFiles).toEqual([
		"test/workflow/other1.test.ts",
		"test/workflow/other2.test.ts",
		"test/workflow/other3.test.ts",
	]);

	// Multiple siblings in the same directory collapse into one compact count line in the rendered block.
	const block = formatIntegrationDriftBlock(report);
	expect(block).toContain("test/workflow/ (+3 sibling files)");
	expect(block).not.toContain("other1.test.ts");
	expect(block).not.toContain("other2.test.ts");
});
