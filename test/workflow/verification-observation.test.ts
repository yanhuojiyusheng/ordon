
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskVerification, verificationFileOf } from "../../src/workflow/verification-store.ts";
import { freshTemplateRepo, trackRuntime, } from "../helpers/fixture.ts";

function initGitRepo(prefix: string): string {
	return freshTemplateRepo(prefix.replace(/^steward-/, "").replace(/-+$/, "") || "git", { branch: "master", files: { "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

it("workflow node verification is recorded under the step taskId and cleared with it", async () => {
	const dir = initGitRepo("steward-wf-verify-key-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string; error?: string }) => void>();
	const boundDirs = new Map<string, string>();
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-wf-verify-key",
		idleCoalesceMs: 0,
		useConfigNotifyCoalesce: false,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async (member, targetDir) => {
		if (targetDir !== undefined) boundDirs.set(member, targetDir);
	};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
	rt.pool.abort = async () => {};
	rt.pool.runTask = async (member) => {
		return await new Promise<{ status: "done" | "failed"; text: string; error?: string }>((resolve) => {
			gates.set(member, resolve);
		});
	};
	rt.start();

	const created = await rt.createWf("boss", { target: "w1", goal: "Update a.ts", writeScope: ["a.ts"] });
	expect(created.ok, created.message).toBe(true);
	const wfId = created.wfId!;
	await waitFor(() => gates.has("w1"), 10_000, "w1 running");

	const stepTaskId = readWorkflowLedger(paths).workflows[wfId]!.nodes.step!.taskId!;
	expect(stepTaskId).not.toBe(wfId);
	const wtPath = rt.worktreeOf(wfId)!.path;
	expect(boundDirs.get("w1")).toBe(wtPath);
	writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8");

	const observe = (
		rt as unknown as {
			observeMemberVerification: (
				member: string,
				active: (typeof rt.team.members)[string],
				event: { command: string; cwd: string; ok: boolean; durationMs: number; outputTail?: string },
			) => void;
		}
	).observeMemberVerification.bind(rt);
	observe("w1", rt.team.members.w1!, {
		command: "pnpm vitest run test/a.test.ts",
		cwd: wtPath,
		ok: true,
		durationMs: 420,
		outputTail: "Tests  12 passed (12)\n",
	});

	expect(readTaskVerification(paths, stepTaskId).entries).toHaveLength(1);
	expect(readTaskVerification(paths, stepTaskId).entries[0]?.command).toBe("pnpm vitest run test/a.test.ts");
	expect(readTaskVerification(paths, wfId).entries).toHaveLength(0);
	expect(existsSync(verificationFileOf(paths.root, wfId))).toBe(false);
	expect(existsSync(verificationFileOf(paths.root, stepTaskId))).toBe(true);

	const taskView = rt.getTaskText({ taskId: stepTaskId });
	expect(taskView).toContain("[Verification]");
	expect(taskView).toContain("Vitest");
	expect(taskView).toContain("worker:w1");

	const wtShow = rt.inspectWorktree(wfId, { detail: "summary" });
	expect(wtShow.ok).toBe(true);
	expect(wtShow.message).toContain("[Verification]");
	expect(wtShow.message).toContain("Vitest");
	expect(wtShow.message).toContain("worker:w1");

	const finPromise = rt.finishWf("boss", { wfId, outcome: "cancelled" });
	gates.get("w1")?.({ status: "done", text: "cancelled" });
	const fin = await finPromise;
	expect(fin.ok, fin.message).toBe(true);
	expect(readTaskVerification(paths, stepTaskId).entries).toHaveLength(0);
	expect(existsSync(verificationFileOf(paths.root, stepTaskId))).toBe(false);
	expect(existsSync(verificationFileOf(paths.root, wfId))).toBe(false);
});

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
}

it("worktree show reports stale provenance for a workflow step verification after the pipeline tree changes", async () => {
	const dir = initGitRepo("steward-wf-verify-stale-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string; error?: string }) => void>();
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "[REDACTED]",
		idleCoalesceMs: 0,
		useConfigNotifyCoalesce: false,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
	rt.pool.abort = async () => {};
	rt.pool.runTask = async (member) => {
		return await new Promise<{ status: "done" | "failed"; text: string; error?: string }>((resolve) => {
			gates.set(member, resolve);
		});
	};
	rt.start();

	const created = await rt.createWf("boss", { target: "w1", goal: "Update a.ts", writeScope: ["a.ts"] });
	expect(created.ok, created.message).toBe(true);
	const wfId = created.wfId!;
	await waitFor(() => gates.has("w1"), 10_000, "w1 running");
	const stepTaskId = readWorkflowLedger(paths).workflows[wfId]!.nodes.step!.taskId!;
	const wtPath = rt.worktreeOf(wfId)!.path;

	// Clean tree T1: member shell verification lands under the step taskId with a git:<T1> digest.
	writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8");
	gitIn(wtPath, "add", "a.ts");
	gitIn(wtPath, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "step 1");
	const observe = (
		rt as unknown as {
			observeMemberVerification: (
				member: string,
				active: (typeof rt.team.members)[string],
				event: { command: string; cwd: string; ok: boolean; durationMs: number; outputTail?: string },
			) => void;
		}
	).observeMemberVerification.bind(rt);
	observe("w1", rt.team.members.w1!, {
		command: "pnpm vitest run test/a.test.ts",
		cwd: wtPath,
		ok: true,
		durationMs: 420,
		outputTail: "Tests  12 passed (12)\n",
	});
	expect(readTaskVerification(paths, stepTaskId).entries[0]?.contentDigest).toMatch(/^git:/);

	const currentShow = rt.inspectWorktree(wfId, { detail: "summary" }) as {
		message: string;
		provenance?: { freshness?: string; verificationIds?: string[] };
	};
	expect(currentShow.provenance?.freshness).toBe("current");
	expect(currentShow.message).toContain("Verification: current");

	// Tree advances to T2: the step-keyed verification ledger must surface as stale, matching get_wf provenance.
	writeFileSync(join(wtPath, "a.ts"), "export const a = 3;\n", "utf8");
	gitIn(wtPath, "add", "a.ts");
	gitIn(wtPath, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "step 2");
	const staleShow = rt.inspectWorktree(wfId, { detail: "summary" }) as {
		message: string;
		provenance?: { freshness?: string; staleFrom?: { verificationIds?: string[] } };
	};
	expect(staleShow.provenance?.freshness).toBe("stale");
	expect(staleShow.provenance?.staleFrom?.verificationIds?.[0]).toContain(stepTaskId);
	expect(staleShow.message).toContain("Verification: stale — last verified tree");

	const json = JSON.parse(rt.getWfText("boss", { wfId, format: "json", include: ["diff"] })) as {
		workflow?: { settlement?: { provenance?: { freshness?: string } } };
	};
	expect(json.workflow?.settlement?.provenance?.freshness).toBe("stale");

	const finPromise = rt.finishWf("boss", { wfId, outcome: "cancelled" });
	gates.get("w1")?.({ status: "done", text: "cancelled" });
	const fin = await finPromise;
	expect(fin.ok, fin.message).toBe(true);
});
