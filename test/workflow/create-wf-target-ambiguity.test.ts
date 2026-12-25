/**
 * Regression for Rhea S6: create_wf target resolution must fail closed when a legacy roster holds
 * both a member and a pool under the same bare name (same rule as createTask), instead of writing a
 * workflow that only fails at dispatch time. The explicit `pool:` prefix must still resolve the pool.
 */

import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { MemberPool } from "../../src/team/types.ts";
import { readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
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

it("create_wf refuses a bare target matching both a member and a pool, while pool:<name> still resolves the pool", async () => {
	const dir = initGitRepo("steward-create-wf-ambiguous-");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "docs", codename: "Dana", role: "worker", department: "" },
	]);
	// Legacy roster: a pool shares the bare name of an existing member (normally rejected at hire/pool creation).
	const pool: MemberPool = {
		name: "docs",
		role: "worker",
		department: "",
		members: ["w1"],
		createdAt: new Date().toISOString(),
	};
	team.pools = [...(team.pools ?? []), pool];
	saveTeam(paths, team);

	const runPrompts: Array<{ member: string; prompt: string }> = [];
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, idleCoalesceMs: 0, useConfigNotifyCoalesce: false });
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
	rt.pool.runTask = async (member: string, prompt: string, _timeoutMs?: number, signal?: AbortSignal) => {
		runPrompts.push({ member, prompt });
		return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
			if (signal?.aborted) resolve({ status: "failed", text: "aborted" });
			else signal?.addEventListener("abort", () => resolve({ status: "failed", text: "aborted" }), { once: true });
		});
	};

	try {
		const ambiguous = await rt.createWf("boss", {
			nodes: { step: { target: "docs", goal: "Ambiguous target" } },
		});
		expect(ambiguous.ok).toBe(false);
		expect(ambiguous.message).toMatch(/matches both member Dana\(docs\) and pool "docs"/);
		expect(
			Object.keys(readWorkflowLedger(paths).workflows),
			"a refused create_wf must not write a blocked workflow into the ledger",
		).toHaveLength(0);

		const explicit = await rt.createWf("boss", {
			nodes: { step: { target: "pool:docs", goal: "Explicit pool target" } },
		});
		expect(explicit.ok, explicit.message).toBe(true);
		await waitFor(() => runPrompts.some((p) => p.member === "w1"), 10_000, "pool member w1 dispatched");
		expect(runPrompts.filter((p) => p.member === "w1")).toHaveLength(1);
		expect(runPrompts.some((p) => p.member === "docs")).toBe(false);
	} finally {
		rt.stop();
	}
});
