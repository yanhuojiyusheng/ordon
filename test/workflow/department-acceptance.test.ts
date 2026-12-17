import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createDepartment } from "../../src/team/department.js";
import { hireMembers, saveTeam } from "../../src/team/team.js";
import { DEFAULT_CONFIG, type Member } from "../../src/team/types.js";
import { computeWorktreeContentFingerprint } from "../../src/workflow/acceptance-runner.js";
import { renderDeliverableBody } from "../../src/workflow/deliverable.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { readTaskLedger } from "../../src/workflow/task-store.js";
import { recordTaskVerification, readTaskVerification } from "../../src/workflow/verification-store.js";
import { trackTempDir } from "../helpers/fixture.js";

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
});

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(tag: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.email", "test@example.com");
	gitIn(dir, "config", "user.name", "Test");
	writeFileSync(join(dir, "app.ts"), "export const version = 1;\n", "utf8");
	gitIn(dir, "add", "app.ts");
	gitIn(dir, "commit", "-m", "init app");
	return dir;
}

async function waitUntil(pred: () => boolean, timeoutMs = 8_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (pred()) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

it("department manager delivery runs checks, verification cache, and delivery stats against the real department worktree", async () => {
	const dir = freshGitRepo("steward-dept-acceptance");
	const bossMessages: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-dept-acceptance",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossMessages.push(text);
			return true;
		},
	});
	runtimes.push(rt);
	hireMembers(rt.team, rt.paths, [{ name: "m1", codename: "Leo", role: "manager", department: "" }]);
	createDepartment(rt.team, rt.paths, { name: "dev", manager: "m1" });
	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "dev", manager: "m1" },
		{ name: "r1", codename: "Cora", role: "reviewer", department: "" },
	]);
	saveTeam(rt.paths, rt.team);
	rt.reload();

	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.runTask = async () => ({ status: "done", text: "done" });

	const ensured = rt.ensureDepartmentWorktree("dev", { owner: "m1", assigner: "boss" });
	expect(ensured.ok).toBe(true);
	if (!ensured.ok) return;
	const deptPath = ensured.record.path;
	// Department-only file: missing from the root checkout, so a check running in the root would fail.
	writeFileSync(join(deptPath, "dept-only.ts"), "export const deptOnly = true;\n", "utf8");
	expect(existsSync(join(dir, "dept-only.ts"))).toBe(false);

	const check = `node -e "require('fs').readFileSync('dept-only.ts')"`;
	const deptFingerprint = computeWorktreeContentFingerprint(deptPath);
	expect(deptFingerprint).toBeTruthy();
	const rootFingerprint = computeWorktreeContentFingerprint(dir);
	expect(rootFingerprint).not.toBe(deptFingerprint);

	// Pre-record a passing verification bound to the department worktree's real content fingerprint.
	const tracked = await rt.createTask("m1", "Ship department change", "boss", undefined, {
		title: "Ship department change",
		acceptance: { checks: [check], review: "required" },
	});
	recordTaskVerification(rt.paths, tracked.taskId, {
		command: check,
		relCwd: ".",
		fingerprint: deptFingerprint!,
		ok: true,
		exitCode: 0,
		durationMs: 12,
		source: "worker",
		actor: "m1",
		summary: [{ name: "check", status: "PASS" }],
		at: Date.now(),
	});

	const fields = { summary: "Department change shipped on the department branch." };
	const delivered = await rt.handleMemberRpc("m1", {
		kind: "deliver",
		requestId: "del-dept-mgr",
		generation: 1,
		taskId: tracked.taskId,
		fields,
		body: renderDeliverableBody(fields),
		expectedVersion: 1,
	});
	expect(delivered.ok, delivered.text).toBe(true);

	await waitUntil(() => {
		const rec = readTaskLedger(rt.paths).get(tracked.taskId);
		return Boolean(rec?.acceptanceState?.reviewTaskId);
	}, 8_000, "department delivery to finish cached checks and dispatch reviewer");

	const rec = readTaskLedger(rt.paths).get(tracked.taskId);
	const state = rec?.acceptanceState;
	expect(state?.stage).toBe("reviewing");
	expect(state?.contentFingerprint).toBe(deptFingerprint);
	expect(state?.checks).toHaveLength(1);
	expect(state?.checks[0]?.ok).toBe(true);
	expect(state?.checks[0]?.cached).toBe(true);
	// Delivery stats come from the department worktree, not the untouched root checkout.
	expect(rec?.deliverableTouchedFiles).toContain("dept-only.ts");
	expect(rec?.deliverableDiffStat?.files).toBeGreaterThanOrEqual(1);

	// Reviewer context points at the department worktree and carries the department-bound verification cache.
	const reviewTaskId = state?.reviewTaskId;
	expect(reviewTaskId).toBeTruthy();
	const reviewRec = readTaskLedger(rt.paths).get(reviewTaskId!);
	const reviewContext = `${reviewRec?.brief?.context ?? ""}\n${reviewRec?.text ?? ""}`;
	const deptRel = relative(dir, deptPath);
	expect(reviewContext).toContain(deptRel);
	expect(reviewContext).toContain("dept-only.ts");
	expect(reviewContext).toContain("Automated acceptance checks already passed");
	expect(bossMessages.some((m) => m.includes("[deliver v1"))).toBe(false);
});

it("department manager delivery resumes interrupted checks in the department worktree after pause/resume", async () => {
	const dir = freshGitRepo("steward-dept-recovery");
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-dept-recovery",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	runtimes.push(rt);
	hireMembers(rt.team, rt.paths, [{ name: "m1", codename: "Leo", role: "manager", department: "" }]);
	createDepartment(rt.team, rt.paths, { name: "dev", manager: "m1" });
	hireMembers(rt.team, rt.paths, [
		{ name: "w1", codename: "Aria", role: "worker", department: "dev", manager: "m1" },
	]);
	saveTeam(rt.paths, rt.team);
	rt.reload();

	const gates = new Map<
		string,
		{ resolve: (value: { status: "done" | "failed"; text: string }) => void }
	>();
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.runTask = async (name) => {
		if (name === "w1" || name === "m1") {
			let resolve!: (value: { status: "done" | "failed"; text: string }) => void;
			const promise = new Promise<{ status: "done" | "failed"; text: string }>((r) => {
				resolve = r;
			});
			gates.set(name, { resolve });
			return await promise;
		}
		return { status: "done", text: "done" };
	};

	const ensured = rt.ensureDepartmentWorktree("dev", { owner: "m1", assigner: "boss" });
	expect(ensured.ok).toBe(true);
	if (!ensured.ok) return;
	const deptPath = ensured.record.path;
	writeFileSync(join(deptPath, "dept-only.ts"), "export const deptOnly = true;\n", "utf8");

	rt.start();
	const busy = await rt.createTask("w1", "Long unrelated work");
	await waitUntil(() => gates.has("w1"), 5_000, "w1 busy start");

	const check1 = `node -e "require('fs').readFileSync('dept-only.ts'); console.log('Tests  1 passed (1)')"`;
	const check2 = `node -e "const fs=require('node:fs'); if (!fs.existsSync('dept-only.ts')) { console.error('wrong cwd: '+process.cwd()); process.exit(1); } const done=()=>console.log('Tests  2 passed (2)'); const wait=()=>fs.existsSync('release.flag')?done():setTimeout(wait,25); fs.writeFileSync('check2.started','1'); wait();"`;
	const task = await rt.createTask("m1", "Ship department change", "boss", undefined, {
		title: "Ship department change",
		acceptance: { checks: [check1, check2], review: "none" },
	});
	await waitUntil(() => gates.has("m1"), 5_000, "m1 start");

	const fields = { summary: "Department change shipped on the department branch." };
	const delivered = await rt.handleMemberRpc("m1", {
		kind: "deliver",
		requestId: "del-dept-recovery",
		generation: 1,
		taskId: task.taskId,
		fields,
		body: renderDeliverableBody(fields),
		expectedVersion: 1,
	});
	expect(delivered.ok, delivered.text).toBe(true);
	gates.get("m1")!.resolve({ status: "done", text: "done" });

	await waitUntil(() => existsSync(join(deptPath, "check2.started")), 8_000, "check2 started in department worktree");
	const beforePause = readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState;
	expect(beforePause?.stage).toBe("verifying");
	expect(beforePause?.checks).toHaveLength(1);

	const paused = await rt.pauseWork("interrupt department manager acceptance checks");
	expect(paused.ok, paused.message).toBe(true);
	writeFileSync(join(deptPath, "release.flag"), "go", "utf8");
	const resumed = await rt.resumeWork();
	expect(resumed.ok, resumed.message).toBe(true);

	await waitUntil(
		() => {
			const stage = readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState?.stage;
			return stage === "ready" || stage === "blocked" || stage === "reviewing";
		},
		8_000,
		"department manager recovery checks to finish",
	);
	const state = readTaskLedger(rt.paths).get(task.taskId)?.acceptanceState;
	expect(state?.stage).toBe("ready");
	expect(state?.checks.map((c) => c.ok)).toEqual([true, true]);
	expect(existsSync(join(deptPath, "check2.started"))).toBe(true);
	expect(existsSync(join(dir, "check2.started"))).toBe(false);

	gates.get("w1")!.resolve({ status: "done", text: "done" });
	await rt.finishTask("boss", busy.taskId, { outcome: "done" });
}, 25_000);

it("department manager verification recorded inside the department worktree binds to the department fingerprint", async () => {
	const dir = freshGitRepo("steward-dept-observe");
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-dept-observe",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	runtimes.push(rt);
	hireMembers(rt.team, rt.paths, [{ name: "m1", codename: "Leo", role: "manager", department: "" }]);
	createDepartment(rt.team, rt.paths, { name: "dev", manager: "m1" });
	saveTeam(rt.paths, rt.team);
	rt.reload();
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.runTask = async () => ({ status: "done", text: "done" });

	const ensured = rt.ensureDepartmentWorktree("dev", { owner: "m1", assigner: "boss" });
	expect(ensured.ok).toBe(true);
	if (!ensured.ok) return;
	const deptPath = ensured.record.path;
	writeFileSync(join(deptPath, "dept-only.ts"), "export const deptOnly = true;\n", "utf8");

	const task = await rt.createTask("m1", "Ship department change", "boss");
	const deptFingerprint = computeWorktreeContentFingerprint(deptPath);
	const active: Member = rt.reload().members.m1!;
	(
		rt as unknown as {
			observeMemberVerification: (
				member: string,
				active: Member,
				event: { command: string; cwd: string; ok: boolean; durationMs: number; outputTail?: string },
			) => void;
		}
	).observeMemberVerification("m1", active, {
		command: "pnpm unit",
		cwd: deptPath,
		ok: true,
		durationMs: 40,
		outputTail: "Tests 2 passed (2)",
	});

	const ledger = readTaskLedger(rt.paths);
	expect(ledger.has(task.taskId)).toBe(true);
	const verification = readTaskVerification(rt.paths, task.taskId);
	expect(verification.entries).toHaveLength(1);
	expect(verification.entries[0]?.fingerprint).toBe(deptFingerprint);
	expect(verification.entries[0]?.relCwd).toBe(".");
	// The default acceptance policy remains untouched by this change.
	expect(DEFAULT_CONFIG.acceptance).toBeDefined();
});
