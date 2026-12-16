import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { RackEvent } from "../../src/rack/rack-protocol.js";
import { stewardPaths } from "../../src/project/paths.js";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { renderDeliverableBody } from "../../src/workflow/deliverable.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { readTaskLedger } from "../../src/workflow/task-store.js";
import type { WaitBarrierManager } from "../../src/workflow/wait-barrier.js";

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
}

function freshGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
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

it("P0 regression: wait(mode=all) on a post-delivery acceptance task stays waiting without premature WAIT OVER", async () => {
	const dir = freshGitRepo("steward-wait-acc");
	const releaseFile = join(dir, "release-acceptance-check");
	const bossMessages: string[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "boss-wait-acc",
		idleCoalesceMs: 0,
		deliverToBoss: (text) => {
			bossMessages.push(text);
			return true;
		},
	});
	try {
		hireMembers(rt.team, rt.paths, [{ name: "hai", codename: "Hai", role: "worker", department: "" }]);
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
		const emit = rt.pool.eventHandlers[0] as (owner: string, event: RackEvent) => void;

		const workTask = await rt.createTask("hai", "Implement feature", undefined, undefined, {
			isolate: true,
			acceptance: {
				checks: [`while [ ! -f '${releaseFile}' ]; do sleep 0.05; done; echo "Tests 1 passed (1)"`],
				review: "none",
			},
		});
		await waitUntil(() => gates.has("hai"), 5_000, "hai start");
		writeFileSync(join(boundDirs.get("hai")!, "src/store.ts"), "export const version = 2;\n", "utf8");

		const armed = rt.armWaitBarrier("boss", { tasks: [workTask.taskId], mode: "all" });
		expect(armed.armed).toBe(true);
		rt.setBossState("waiting");

		const fields = { summary: "Implemented version 2" };
		const delRes = await rt.handleMemberRpc("hai", {
			kind: "deliver",
			requestId: "del-hai-wait-acc",
			generation: 1,
			taskId: workTask.taskId,
			fields,
			body: renderDeliverableBody(fields),
		});
		expect(delRes.ok).toBe(true);

		const gate = gates.get("hai")!;
		gate.resolve({ status: "done", text: "done" });
		await waitUntil(() => rt.tracker.get("hai")?.state === "idle", 5_000, "hai idle");
		emit("hai", { kind: "settled", generation: 1 });
		await waitUntil(
			() => readTaskLedger(rt.paths).get(workTask.taskId)?.acceptanceState?.stage === "verifying",
			5_000,
			"verifying stage",
		);

		expect(
			bossMessages.some((msg) => msg.includes("[steward WAIT OVER]")),
			`acceptance pipeline must keep the wait alive without a premature WAIT OVER: ${JSON.stringify(bossMessages)}`,
		).toBe(false);
		const barrier = (rt as unknown as { waitBarriers: WaitBarrierManager }).waitBarriers.get("boss");
		expect(barrier?.remaining.has(workTask.taskId)).toBe(true);

		writeFileSync(releaseFile, "release\n", "utf8");
		await waitUntil(() => bossMessages.some((msg) => msg.includes("[ACCEPT]")), 8_000, "[ACCEPT] card");
		expect(
			bossMessages.some((msg) => msg.includes("[steward WAIT OVER]")),
			`acceptance completion must not produce a bogus WAIT OVER: ${JSON.stringify(bossMessages)}`,
		).toBe(false);
	} finally {
		await rt.stopAndWait().catch(() => {});
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P0 regression: genuinely isolated idle waits still wake with WAIT OVER", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-wait-orphan-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "Al", role: "worker", department: "core" },
		{ name: "m1", codename: "Gus", role: "manager", department: "core" },
	]);
	saveTeam(paths, team);
	const inserts: { name: string; text: string }[] = [];
	const rt = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => {},
	});
	try {
		rt.pool.runTask = async () => ({ status: "done", text: "done" });
		rt.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			return "";
		};
		rt.pool.abort = async () => {};
		rt.pool.say = async () => {};
		rt.start();
		const emit = rt.pool.eventHandlers[0] as (owner: string, event: RackEvent) => void;

		emit("m1", { kind: "agent_start", generation: 1 });
		emit("w1", { kind: "agent_start", generation: 1 });
		await rt.sendTalk("w1", "m1", "how is this field defined?");
		emit("w1", { kind: "waiting", generation: 1 });
		emit("m1", { kind: "settled", generation: 1 });
		emit("m1", { kind: "agent_start", generation: 1 });
		emit("m1", { kind: "settled", generation: 1 });

		const w1Wakes = inserts.filter((item) => item.name === "w1");
		expect(
			w1Wakes.length === 1 && w1Wakes[0]!.text.includes("WAIT OVER"),
			`genuine isolated idle wait must still wake immediately: ${JSON.stringify(w1Wakes)}`,
		).toBe(true);
	} finally {
		await rt.stopAndWait().catch(() => {});
		rmSync(dir, { recursive: true, force: true });
	}
});
