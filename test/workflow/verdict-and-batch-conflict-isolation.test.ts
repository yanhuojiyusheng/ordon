import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import {
	extractDeliverableDecisionBrief,
	renderDeliverableDocument,
	resolveReviewVerdict,
	validateDeliverable,
} from "../../src/workflow/deliverable.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { pendingGitState } from "../../src/workflow/worktree.ts";

const tmpDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(async () => {
	for (const rt of runtimes.splice(0)) {
		try {
			await rt.stopAndWait();
		} catch {
			// best effort
		}
	}
	for (const dir of tmpDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tmpDirs.push(dir);
	git(dir, ["init", "-b", "master"]);
	git(dir, ["config", "user.email", "test@example.com"]);
	git(dir, ["config", "user.name", "Test"]);
	writeFileSync(join(dir, "shared.ts"), "export const x = 1;\n", "utf8");
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
	writeFileSync(join(dir, "b.ts"), "export const b = 1;\n", "utf8");
	git(dir, ["add", "."]);
	git(dir, ["commit", "-m", "initial"]);
	return dir;
}

it("deliver verdict: validates pass/fail, embeds header, gives precedence over summary text, and persists on task ledger", async () => {
	const okPass = validateDeliverable({ summary: "Inspected token cache edge cases.", verdict: "pass" });
	expect(okPass.ok).toBe(true);
	if (okPass.ok) {
		expect(okPass.fields.verdict).toBe("pass");
		const doc = renderDeliverableDocument(okPass.fields, {
			taskId: "t-v1",
			version: 1,
			authorName: "chen",
			authorCodename: "Chen",
			authorRole: "reviewer",
		});
		expect(doc).toContain("- Verdict: pass");
		expect(extractDeliverableDecisionBrief(okPass.fields)?.verdict).toBe("pass");
	}

	const okFail = validateDeliverable({ summary: "Reviewed cache invalidation.", verdict: "fail" });
	expect(okFail.ok).toBe(true);
	expect(resolveReviewVerdict("Inspected token cache edge cases.", "pass")).toBe("accepted");
	expect(resolveReviewVerdict("Reviewed cache invalidation.", "fail")).toBe("changes_required");
	expect(resolveReviewVerdict("Approved: looks clean.", undefined)).toBe("accepted");

	const invalid = validateDeliverable({ summary: "Done", verdict: "maybe" });
	expect(invalid.ok).toBe(false);

	// Runtime E2E: explicit verdict persists on ledger and overrides neutral summary on linked reviewOf
	const dir = initGitRepo("steward-verdict-e2e-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "bai", codename: "Bai", role: "worker", department: "" },
		{ name: "chen", codename: "Chen", role: "reviewer", department: "" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.runTask = async () => ({ status: "done", text: "done" });

	const work = await rt.createTask("bai", "Update a.ts", "boss", undefined, { isolate: true });
	await rt.settlePending(5_000);
	const delWork = await rt.handleMemberRpc("bai", {
		kind: "deliver",
		requestId: "del-work",
		generation: 1,
		taskId: work.taskId,
		fields: { summary: "Updated a.ts.", verdict: "pass" },
		body: "## Summary\n\nUpdated a.ts.",
		expectedVersion: 1,
	});
	expect(delWork.ok, delWork.text).toBe(true);
	const afterWork = readTaskLedger(paths).get(work.taskId);
	expect(afterWork?.deliverableVerdict).toBe("pass");
	expect(afterWork?.deliverableDecision?.verdict).toBe("pass");

	// Review with neutral prose summary + explicit verdict: "fail" -> subject gets reviewVerdict.status = "changes_required"
	let releaseRev: (() => void) | undefined;
	rt.pool.runTask = async (member) => {
		if (member === "chen") {
			await new Promise<void>((resolve) => {
				releaseRev = resolve;
			});
		}
		return { status: "done", text: "done" };
	};
	const rev = await rt.createTask("chen", "Check work", "boss", undefined, { reviewOf: work.taskId, readOnly: true });
	await new Promise((r) => setTimeout(r, 20));
	const delRev = await rt.handleMemberRpc("chen", {
		kind: "deliver",
		requestId: "del-rev",
		generation: 1,
		taskId: rev.taskId,
		fields: { summary: "Found missing null guard on empty input.", verdict: "fail" },
		body: "## Summary\n\nFound missing null guard on empty input.",
		expectedVersion: 1,
	});
	releaseRev?.();
	await rt.settlePending(5_000);
	expect(delRev.ok, delRev.text).toBe(true);
	expect(readTaskLedger(paths).get(work.taskId)?.reviewVerdict?.status).toBe("changes_required");
});

it("batch finish_task({ merge: true }) isolates merge conflicts (squash and no-ff) so non-conflicting siblings still merge cleanly", async () => {
	for (const strategy of ["squash", "no-ff"] as const) {
		const dir = initGitRepo(`steward-batch-conflict-${strategy}-`);
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "W1", role: "worker", department: "" },
			{ name: "w2", codename: "W2", role: "worker", department: "" },
			{ name: "w3", codename: "W3", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true });
		runtimes.push(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.releaseMemberDir = async () => {};
		const boundDirs = new Map<string, string>();
		rt.pool.setMemberDir = async (member, cwd) => {
			if (cwd) boundDirs.set(member, cwd);
		};
		rt.pool.runTask = async (member) => {
			const wtDir = boundDirs.get(member) ?? dir;
			if (member === "w1") {
				writeFileSync(join(wtDir, "a.ts"), "export const a = 2;\n", "utf8");
				writeFileSync(join(wtDir, "shared.ts"), "export const x = 10;\n", "utf8");
			} else if (member === "w2") {
				// Conflicts with w1 on shared.ts once w1 merges first
				writeFileSync(join(wtDir, "shared.ts"), "export const x = 999;\n", "utf8");
			} else if (member === "w3") {
				// Independent non-conflicting sibling on b.ts
				writeFileSync(join(wtDir, "b.ts"), "export const b = 3;\n", "utf8");
			}
			return { status: "done", text: "done" };
		};

		const t1 = await rt.createTask("w1", "Update a + shared", "boss", undefined, { isolate: true });
		const t2 = await rt.createTask("w2", "Conflicting update on shared", "boss", undefined, { isolate: true });
		const t3 = await rt.createTask("w3", "Update b independently", "boss", undefined, { isolate: true });
		await rt.settlePending(10_000);

		const batch = await rt.finishTasks("boss", [t1.taskId, t2.taskId, t3.taskId], {
			outcome: "done",
			merge: true,
			strategy,
		});
		expect(batch.succeeded, batch.message).toBe(2);
		expect(batch.failed, batch.message).toBe(1);
		expect(batch.results.find((r) => r.taskId === t1.taskId)?.ok).toBe(true);
		expect(batch.results.find((r) => r.taskId === t2.taskId)?.ok).toBe(false);
		expect(batch.results.find((r) => r.taskId === t3.taskId)?.ok).toBe(true);

		// Root working tree must be clean (conflict was rolled back cleanly!) and contain BOTH t1 and t3 changes
		expect(pendingGitState(dir)).toBeUndefined();
		expect(readFileSync(join(dir, "a.ts"), "utf8")).toContain("export const a = 2;");
		expect(readFileSync(join(dir, "b.ts"), "utf8")).toContain("export const b = 3;");
		expect(readFileSync(join(dir, "shared.ts"), "utf8")).toContain("export const x = 10;");

		// Conflicting task t2 stays open with its isolated worktree intact
		expect(readTaskLedger(paths).has(t2.taskId)).toBe(true);
		expect(rt.worktreeOf(t2.taskId)).toBeDefined();

		// Single-task merge on t2 STILL preserves the conflict scene (non-batch behavior untouched)
		const single = await rt.finishTask("boss", t2.taskId, { outcome: "done", merge: true, strategy });
		expect(single.ok).toBe(false);
		expect(pendingGitState(dir)).toBeDefined();
	}
});
