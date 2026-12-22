/**
 * Tests for read-only workflow compilation preview (`create_wf({ preview: true, ... })`).
 *
 * Verifies Boss & Manager isomorphism, all 8 factual compilation semantics (component split,
 * parallel waves, worktree ownership & auto-complete posture, external workflow deps,
 * explicit vs defaulted edge guards, verdict-required nodes, bounded loop limits, inferred vs
 * explicit outputs), rework preview, validation failures, and strict zero side effects.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createCreateWfTool } from "../../src/tools/boss/create-wf.ts";
import { readWorkflowLedger } from "../../src/workflow/graph-store.ts";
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

function makeRuntime(dir: string): { rt: StewardRuntime; runCalls: string[] } {
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: `sess-preview-${Date.now()}`,
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);
	const runCalls: string[] = [];
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
	rt.pool.runTask = async (member) => {
		runCalls.push(member);
		return { status: "done", text: "done" };
	};
	return { rt, runCalls };
}

it("previews multi-component compilation facts (parallel waves, pool/dept targets, worktrees, implicit guards, verdicts, loops, outputs) with zero side effects", async () => {
	const dir = freshGitRepo("wf-preview-complex");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "lin", codename: "Lin", role: "worker", department: "" },
		{ name: "mei", codename: "Mei", role: "reviewer", department: "" },
		{ name: "mgr", codename: "Lead", role: "manager", department: "eng" },
		{ name: "ew1", codename: "Ew1", role: "worker", department: "eng" },
	]);
	saveTeam(paths, team);

	const { rt, runCalls } = makeRuntime(dir);
	const hired = await rt.hireWithExistingMoves(
		[
			{ name: "e1", codename: "E1", role: "explorer", department: "", temporary: true },
			{ name: "e2", codename: "E2", role: "explorer", department: "", temporary: true },
		],
		[],
		undefined,
		undefined,
		[{ name: "research", role: "explorer", temporary: true, hiredMembers: ["e1", "e2"], existingMembers: [] }],
	);
	expect(hired.ok, hired.message).toBe(true);

	const bossTool = createCreateWfTool(() => rt);
	const res = await bossTool.execute(
		"tc-preview-1",
		{
			preview: true,
			nodes: {
				a: { target: "research", goal: "Investigate direction A" },
				b: { target: "research", goal: "Investigate direction B" },
				c: { target: "lin", goal: "Synthesize findings and implement", writeScope: ["a.ts"] },
				d: { target: "mei", goal: "Evaluate output", readOnly: true },
				recon: { target: "eng", goal: "Department read-only check", readOnly: true },
			},
			edges: [
				"a -> c (always)",
				"b -> c (always)",
				"c -> d",
				"d -> c (fail, max=2)",
			],
		},
		undefined,
		undefined,
		{} as never,
	);

	expect(res.isError).toBeFalsy();
	expect(res.details).toMatchObject({ ok: true, preview: true });
	const text = res.content[0]?.type === "text" ? res.content[0].text : "";

	expect(text).toContain("[WORKFLOW PREVIEW]");
	expect(text).toContain("Components: 2 (5 nodes) · Validation: OK · Side effects: none");

	// Component 1: write pipeline with parallel fan-in + bounded loop + verdict node
	expect(text).toContain("Component 1");
	expect(text).toContain("Worktree: lazy wt/<wfId> (shared writers: c; requires finish_wf)");
	expect(text).toContain("1: a, b [parallel]");
	expect(text).toContain("2: c");
	expect(text).toContain("3: d");
	expect(text).toContain("pool:research (explorer×2, temp)");
	expect(text).toContain("Lin(lin) (writer, writeScope:1)");
	expect(text).toContain("Mei(mei) (read-only, verdict required)");
	// Explicit `(always)` vs compiler-defaulted `c -> d (always [default])` vs cycle back-edge `[loop]`
	expect(text).toContain("a -> c (always, pipe=summary)");
	expect(text).toContain("b -> c (always, pipe=summary)");
	expect(text).toContain("c -> d (always [default], pipe=summary)");
	expect(text).toContain("d -> c (fail, max=2, pipe=summary) [loop]");
	expect(text).toContain("Loops: d -> c (fail, max=2)");
	expect(text).toContain("Outputs: d [inferred]");

	// Component 2: disconnected read-only component routed via department name -> manager
	expect(text).toContain("Component 2");
	expect(text).toContain("Worktree: none (read-only; auto-completes without finish_wf)");
	expect(text).toContain("dept:eng -> Lead(mgr) (read-only)");
	expect(text).toContain("Outputs: recon [inferred]");

	// Zero side effects: no ledger rows, no assigned tasks, no worktrees, no dispatched turns!
	expect(Object.keys(readWorkflowLedger(paths).workflows)).toHaveLength(0);
	expect(rt.assignedTasks.size).toBe(0);
	expect(rt.worktreeList()).toHaveLength(0);
	expect(runCalls).toHaveLength(0);
});

it("previews external upstream dependencies, explicit outputs, rework rounds, Manager RPC, and rejects invalid graphs without side effects", async () => {
	const dir = freshGitRepo("wf-preview-ext-rework");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "lin", codename: "Lin", role: "worker", department: "" },
		{ name: "mei", codename: "Mei", role: "reviewer", department: "" },
		{ name: "mgr", codename: "Lead", role: "manager", department: "eng" },
		{ name: "ew1", codename: "Ew1", role: "worker", department: "eng" },
	]);
	saveTeam(paths, team);

	const { rt, runCalls } = makeRuntime(dir);
	// Override runTask to hold lin so upstream workflow stays running for external edge preview
	const holdGates: Array<() => void> = [];
	rt.pool.runTask = async (member) => {
		runCalls.push(member);
		return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
			holdGates.push(() => resolve({ status: "done", text: "done" }));
		});
	};

	try {
		// Launch one real upstream workflow so external edge validation resolves it cleanly.
		const up = await rt.createWf("boss", { target: "lin", goal: "Upstream change", writeScope: ["a.ts"] });
		expect(up.ok, up.message).toBe(true);
		const upWfId = up.wfId!;
		const callsAfterUp = runCalls.length;
		const wtCountAfterUp = rt.worktreeList().length;

		// 1) Preview a downstream workflow referencing upWfId + explicit output
		const extPreview = await rt.createWf("boss", {
			preview: true,
			nodes: {
				check: { target: "mei", goal: "Check upstream result", readOnly: true },
			},
			edges: [`${upWfId} -> check`],
			output: "check",
		});
		expect(extPreview.ok, extPreview.message).toBe(true);
		expect(extPreview.preview).toBe(true);
		expect(extPreview.message).toContain(`External deps: ${upWfId}`);
		expect(extPreview.message).toContain(`${upWfId} -> check (always [default], pipe=summary) [external]`);
		expect(extPreview.message).toContain("Outputs: check [explicit]");

		// 2) Manager RPC preview works isomorphically with zero side effects
		const mgr = rt.reload().members.mgr!;
		const mgrPreview = await rt.handleMemberRpc("mgr", {
			kind: "create_wf",
			requestId: "req-mgr-preview",
			generation: mgr.generation ?? 1,
			preview: true,
			nodes: {
				work: { target: "ew1", goal: "Implement eng fix", writeScope: ["a.ts"] },
				gate: { run: ["echo ok"] },
			},
			edges: ["work -> gate", "gate -> work (fail, max=2)"],
		});
		expect(mgrPreview.ok, mgrPreview.text).toBe(true);
		expect(mgrPreview.details).toMatchObject({ preview: true });
		expect(mgrPreview.text).toContain("[WORKFLOW PREVIEW]");
		expect(mgrPreview.text).toContain("Ew1(ew1) (writer, writeScope:1)");
		expect(mgrPreview.text).toContain("run (1 cmd, 0-token host gate)");
		expect(mgrPreview.text).toContain("Loops: gate -> work (fail, max=2)");

		// 3) Invalid graph (unbounded cycle) fails closed with compiler error and zero side effects
		const badPreview = await rt.createWf("boss", {
			preview: true,
			nodes: {
				x: { target: "lin", goal: "X" },
				y: { target: "mei", goal: "Y" },
			},
			edges: ["x -> y", "y -> x (fail)"],
		});
		expect(badPreview.ok).toBe(false);
		expect(badPreview.message).toMatch(/Unbounded cycle/i);

		// Confirm zero new workflows/worktrees/runs were created by any preview call!
		expect(Object.keys(readWorkflowLedger(paths).workflows)).toEqual([upWfId]);
		expect(runCalls.length).toBe(callsAfterUp);
		expect(rt.worktreeList().length).toBe(wtCountAfterUp);

		// 4) Boss root preview creates no root task
		const rootPreview = await rt.createWf("boss", { preview: true, target: "boss", goal: "Root objective", title: "Root" });
		expect(rootPreview.ok, rootPreview.message).toBe(true);
		expect(rootPreview.preview).toBe(true);
		expect(rootPreview.message).toContain("Mode: boss root objective");
		expect([...rt.assignedTasks.values()].some((t) => t.target === "boss")).toBe(false);
	} finally {
		for (const fn of holdGates) fn();
	}
});
