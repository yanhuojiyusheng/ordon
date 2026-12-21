import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackRuntime, trackTempDir } from "../helpers/fixture.ts";

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(tag: string): string {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	gitIn(dir, "init", "-b", "master");
	gitIn(dir, "config", "user.email", "test@example.com");
	gitIn(dir, "config", "user.name", "Test");
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
	gitIn(dir, "add", "a.ts");
	gitIn(dir, "commit", "-m", "init");
	return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

it("get_wf({ section: 'ready' | 'decisions' }) keeps the task-level queue alongside the workflow summary", async () => {
	const dir = freshGitRepo("get-wf-ready-task-queue");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Ada", role: "worker", department: "" },
		{ name: "w2", codename: "Bob", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-get-wf-ready-task-queue",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
	const started = new Set<string>();
	const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string }) => void>();
	rt.pool.runTask = async (member, _prompt, _timeoutMs, signal) => {
		started.add(member);
		return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
			const gate = (outcome: { status: "done" | "failed"; text: string }) => {
				if (gates.get(member) === gate) gates.delete(member);
				resolve(outcome);
			};
			gates.set(member, gate);
			const onAbort = () => gate({ status: "failed", text: "aborted" });
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
		});
	};

	try {
		// Direct (non-workflow) task delivered into pending_review.
		const direct = await rt.createTask("w2", "Deliver direct task for the ready queue", "boss", undefined, {
			title: "direct fix",
			readOnly: true,
		});
		await waitFor(() => started.has("w2"), 5_000, "w2 running");
		const sender = rt.reload().members.w2!;
		const delivered = await rt.handleMemberRpc("w2", {
			kind: "deliver",
			requestId: "req-direct-deliver",
			generation: sender.generation ?? 1,
			taskId: direct.taskId,
			fields: { summary: "Direct task ready for acceptance." },
			body: "### Summary\nDirect task ready for acceptance.",
			expectedVersion: 1,
		});
		expect(delivered.ok, delivered.text).toBe(true);

		// Without any workflow, both sections return the untouched task-level queue.
		expect(rt.getWfText("boss", { section: "ready" })).toBe(rt.getTaskText({ section: "ready" }));
		expect(rt.getWfText("boss", { section: "decisions" })).toBe(rt.getTaskText({ section: "decisions" }));

		// A running workflow coexists with the direct pending_review task.
		const wf = await rt.createWf("boss", { target: "w1", goal: "Keep the workflow running" });
		expect(wf.ok, wf.message).toBe(true);
		const wfId = wf.wfId!;
		await waitFor(() => started.has("w1"), 5_000, "w1 running");

		const ready = rt.getWfText("boss", { section: "ready" });
		expect(ready).toContain("[READY]");
		expect(ready).toContain("ACCEPT (1)");
		expect(ready).toContain(direct.taskId);
		expect(ready).toContain("IN PROGRESS (1)");
		expect(ready).toContain(wfId);
		expect(ready.match(/\[READY\]/g)?.length, "single [READY] header").toBe(1);
		expect(ready.match(/\[Capacity\]/g)?.length, "single [Capacity] footer").toBe(1);

		const decisions = rt.getWfText("boss", { section: "decisions" });
		expect(decisions).toContain("[DECISIONS]");
		expect(decisions).toContain("MERGE READY (1)");
		expect(decisions).toContain(direct.taskId);
		expect(decisions).toContain("IN PROGRESS (1)");
		expect(decisions).toContain(wfId);
		expect(decisions.match(/\[DECISIONS\]/g)?.length, "single [DECISIONS] header").toBe(1);
		expect(decisions.match(/\[Capacity\]/g)?.length, "single [Capacity] footer").toBe(1);
	} finally {
		for (const gate of [...gates.values()]) gate({ status: "done", text: "done" });
	}
});
