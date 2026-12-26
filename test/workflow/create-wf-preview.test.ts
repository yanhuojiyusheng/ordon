/**
 * Tests for read-only workflow compilation preview (`create_wf({ preview: true, ... })`).
 *
 * Verifies Boss & Manager isomorphism, all 8 factual compilation semantics (component split,
 * topological levels, worktree ownership & auto-complete posture, external workflow deps,
 * explicit vs defaulted edge guards, verdict-required nodes, bounded loop limits, inferred vs
 * explicit outputs), rework preview, validation failures, and strict zero side effects.
 */

import { existsSync, } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createCreateWfTool } from "../../src/tools/boss/create-wf.ts";
import { readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshTemplateRepo, trackRuntime, } from "../helpers/fixture.ts";

function freshGitRepo(tag: string): string {
	return freshTemplateRepo(tag, { branch: "master", files: { "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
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

it("previews multi-component compilation facts (topological levels, pool/dept targets, worktrees, implicit guards, verdicts, loops, outputs) with zero side effects", async () => {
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
	expect(text).toContain("Worktree: lazy wt/<wfId> (shared writers: c)");
	expect(text).toContain("Access: writable");
	// Entry nodes `a`/`b` are read-only explorers; downstream writer `c` only allocates a worktree when reached.
	expect(text).toContain("Settlement: conditional (manual if a worktree is created, otherwise automatic)");
	expect(text).toContain("Topological levels (ignoring loop back-edges):");
	expect(text).toContain("1: a, b");
	expect(text).not.toContain("[parallel]");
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
	expect(text).toContain("Worktree: none");
	expect(text).toContain("Access: read-only");
	expect(text).toContain("Settlement: automatic (auto-completes without finish_wf)");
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
		expect(mgrPreview.text).toContain("run (1 cmd, 0-token host gate, read-only)");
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

it("separates Worktree, Access, and Settlement accurately for non-isolated writers, mutating/read-only run nodes, and manager targets", async () => {
	const dir = freshGitRepo("wf-preview-axes");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "lin", codename: "Lin", role: "worker", department: "" },
		{ name: "mgr", codename: "Lead", role: "manager", department: "eng" },
	]);
	saveTeam(paths, team);

	const { rt, runCalls } = makeRuntime(dir);
	const bossTool = createCreateWfTool(() => rt);
	const textOf = (res: { content: Array<{ type: string; text?: string }> }) =>
		res.content[0]?.type === "text" ? (res.content[0].text ?? "") : "";

	// 1) Non-isolated writer (`isolate: false`): no pipeline worktree, still writable, automatic settlement
	const nonIsoRes = await bossTool.execute(
		"tc-preview-non-iso",
		{ preview: true, target: "lin", goal: "Organize research notes", isolate: false },
		undefined,
		undefined,
		{} as never,
	);
	expect(nonIsoRes.isError).toBeFalsy();
	const nonIsoText = textOf(nonIsoRes);
	expect(nonIsoText).toContain("Worktree: none");
	expect(nonIsoText).toContain("Access: writable");
	expect(nonIsoText).toContain("Settlement: automatic (auto-completes without finish_wf)");
	expect(nonIsoText).toContain("Lin(lin) (writer, isolate=false)");
	expect(nonIsoText).not.toContain("Access: read-only");

	// 2) Boss mutating `run` node: no pipeline worktree, still writable, automatic settlement, no file created
	const mutRunRes = await bossTool.execute(
		"tc-preview-mut-run",
		{
			preview: true,
			nodes: {
				produce: {
					run: "printf 'example' > sample-output.txt",
				},
			},
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(mutRunRes.isError).toBeFalsy();
	const mutRunText = textOf(mutRunRes);
	expect(mutRunText).toContain("Worktree: none");
	expect(mutRunText).toContain("Access: writable");
	expect(mutRunText).toContain("Settlement: automatic (auto-completes without finish_wf)");
	expect(mutRunText).toContain("run (1 cmd, 0-token host gate, writable)");
	expect(mutRunText).not.toContain("Access: read-only");
	expect(existsSync(join(dir, "sample-output.txt"))).toBe(false);

	// 3) Boss read-only `run` node
	const roRunRes = await bossTool.execute(
		"tc-preview-ro-run",
		{
			preview: true,
			nodes: {
				check: {
					run: "git status",
				},
			},
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(roRunRes.isError).toBeFalsy();
	const roRunText = textOf(roRunRes);
	expect(roRunText).toContain("Worktree: none");
	expect(roRunText).toContain("Access: read-only");
	expect(roRunText).toContain("Settlement: automatic (auto-completes without finish_wf)");
	expect(roRunText).toContain("run (1 cmd, 0-token host gate, read-only)");

	// 4) Writable manager target (no pipeline worktree, still writable, manual settlement so rework/acceptance stays open)
	const deptRes = await bossTool.execute(
		"tc-preview-dept-writer",
		{ preview: true, target: "eng", goal: "Deliver dept milestone" },
		undefined,
		undefined,
		{} as never,
	);
	expect(deptRes.isError).toBeFalsy();
	const deptText = textOf(deptRes);
	expect(deptText).toContain("Worktree: none");
	expect(deptText).toContain("Access: writable");
	expect(deptText).toContain("Settlement: manual (requires finish_wf)");
	expect(deptText).toContain("dept:eng -> Lead(mgr) (writer)");

	// 5) Manager mutating `run` node via RPC: allocates lazy pipeline worktree + manual settlement
	const mgr = rt.reload().members.mgr!;
	const mgrMutRun = await rt.handleMemberRpc("mgr", {
		kind: "create_wf",
		requestId: "req-mgr-mut-run",
		generation: mgr.generation ?? 1,
		preview: true,
		nodes: {
			produce: {
				run: "printf 'example' > sample-output.txt",
			},
		},
	});
	expect(mgrMutRun.ok, mgrMutRun.text).toBe(true);
	expect(mgrMutRun.text).toContain("Worktree: lazy wt/<wfId> (for { run } gate)");
	expect(mgrMutRun.text).toContain("Access: writable");
	expect(mgrMutRun.text).toContain("Settlement: manual (requires finish_wf)");
	expect(mgrMutRun.text).toContain("run (1 cmd, 0-token host gate, writable)");

	// 6) Mixed isolated + non-isolated writer graph: shared writers lists only `a`, not `b`
	const mixedRes = await bossTool.execute(
		"tc-preview-mixed",
		{
			preview: true,
			nodes: {
				a: { target: "lin", goal: "Isolated" },
				b: { target: "lin", goal: "Direct", isolate: false },
			},
			edges: ["a -> b"],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(mixedRes.isError).toBeFalsy();
	const mixedText = textOf(mixedRes);
	expect(mixedText).toContain("Worktree: lazy wt/<wfId> (shared writers: a)");
	expect(mixedText).not.toContain("shared writers: a, b");
	expect(mixedText).toContain("Access: writable");
	expect(mixedText).toContain("Settlement: manual (requires finish_wf)");
	expect(mixedText).toContain("Lin(lin) (writer, isolate=false)");

	// Zero side effects across all previews
	expect(Object.keys(readWorkflowLedger(paths).workflows)).toHaveLength(0);
	expect(rt.assignedTasks.size).toBe(0);
	expect(rt.worktreeList()).toHaveLength(0);
	expect(runCalls).toHaveLength(0);
	expect(existsSync(join(dir, "sample-output.txt"))).toBe(false);
});

it("reports conditional settlement when a read-only entry node guards a downstream writer", async () => {
	const dir = freshGitRepo("wf-preview-conditional-settlement");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "lin", codename: "Lin", role: "worker", department: "" },
		{ name: "mei", codename: "Mei", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-preview-conditional",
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

	const bossTool = createCreateWfTool(() => rt);
	const res = await bossTool.execute(
		"tc-preview-cond",
		{
			preview: true,
			nodes: {
				review: { target: "lin", readOnly: true, goal: "Evaluate" },
				fix: { target: "mei", goal: "Adjust if needed" },
			},
			edges: ["review -> fix (fail)"],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(res.isError).toBeFalsy();
	const text = res.content[0]?.type === "text" ? res.content[0].text : "";
	expect(text).toContain("Worktree: lazy wt/<wfId> (shared writers: fix)");
	expect(text).toContain("Access: writable");
	expect(text).toContain("Settlement: conditional (manual if a worktree is created, otherwise automatic)");
	expect(text).not.toContain("Settlement: manual (requires finish_wf)");

	// Zero side effects
	expect(Object.keys(readWorkflowLedger(paths).workflows)).toHaveLength(0);
	expect(rt.worktreeList()).toHaveLength(0);
});

it("surfaces [Potential write overlap] warnings in create_wf preview for cross-component and live-task collisions without intra-component false positives", async () => {
	const dir = freshGitRepo("wf-preview-overlap");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "lin", codename: "Lin", role: "worker", department: "" },
		{ name: "mei", codename: "Mei", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const { rt, runCalls } = makeRuntime(dir);
	const holdGates: Array<() => void> = [];
	rt.pool.runTask = async (member) => {
		runCalls.push(member);
		return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
			holdGates.push(() => resolve({ status: "done", text: "done" }));
		});
	};

	try {
		const bossTool = createCreateWfTool(() => rt);
		const textOf = (res: { content: Array<{ type: string; text?: string }> }) =>
			res.content[0]?.type === "text" ? (res.content[0].text ?? "") : "";

		// 1) Connected nodes in the SAME component share one pipeline worktree -> NO false intra-component overlap warning
		const sameComp = await bossTool.execute(
			"tc-preview-same-comp",
			{
				preview: true,
				nodes: {
					a: { target: "lin", goal: "Part 1", writeScope: ["a.ts"] },
					b: { target: "mei", goal: "Part 2", writeScope: ["a.ts"] },
				},
				edges: ["a -> b"],
			},
			undefined,
			undefined,
			{} as never,
		);
		expect(sameComp.isError).toBeFalsy();
		expect(textOf(sameComp)).not.toContain("[Potential write overlap]");

		// 2) Two disconnected parallel components sharing writeScope: ["a.ts"] -> emits [Potential write overlap]
		const crossComp = await bossTool.execute(
			"tc-preview-cross-comp",
			{
				preview: true,
				nodes: {
					a: { target: "lin", goal: "Parallel branch 1", writeScope: ["a.ts"] },
					b: { target: "mei", goal: "Parallel branch 2", writeScope: ["a.ts"] },
				},
			},
			undefined,
			undefined,
			{} as never,
		);
		expect(crossComp.isError).toBeFalsy();
		expect(textOf(crossComp)).toContain("[Potential write overlap]");
		expect(textOf(crossComp)).toContain("a.ts");
		expect(crossComp.details).toMatchObject({ ok: true, preview: true });
		expect((crossComp.details as { warnings?: string[] }).warnings?.length).toBeGreaterThan(0);

		// Confirm zero side effects so far
		expect(Object.keys(readWorkflowLedger(paths).workflows)).toHaveLength(0);
		expect(runCalls).toHaveLength(0);

		// 3) Live in-flight workflow holding writeScope: ["a.ts"] -> preview against it warns without launching
		const live = await rt.createWf("boss", { target: "lin", goal: "In-flight edit", writeScope: ["a.ts"] });
		expect(live.ok, live.message).toBe(true);
		const callsAfterLive = runCalls.length;
		const wtAfterLive = rt.worktreeList().length;

		const vsLive = await bossTool.execute(
			"tc-preview-vs-live",
			{ preview: true, target: "mei", goal: "Competing edit", writeScope: ["a.ts"] },
			undefined,
			undefined,
			{} as never,
		);
		expect(vsLive.isError).toBeFalsy();
		expect(textOf(vsLive)).toContain("[Potential write overlap]");
		expect(textOf(vsLive)).toContain("a.ts");
		expect(Object.keys(readWorkflowLedger(paths).workflows)).toEqual([live.wfId]);
		expect(runCalls).toHaveLength(callsAfterLive);
		expect(rt.worktreeList()).toHaveLength(wtAfterLive);
	} finally {
		for (const fn of holdGates) fn();
	}
});

it("reports topological levels without claiming parallel execution for mutually exclusive conditional branches", async () => {
	const dir = freshGitRepo("wf-preview-branches");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "lin", codename: "Lin", role: "worker", department: "" },
		{ name: "mei", codename: "Mei", role: "worker", department: "" },
		{ name: "yan", codename: "Yan", role: "worker", department: "" },
	]);
	saveTeam(paths, team);

	const { rt, runCalls } = makeRuntime(dir);
	const bossTool = createCreateWfTool(() => rt);
	const res = await bossTool.execute(
		"tc-preview-branches",
		{
			preview: true,
			nodes: {
				judge: { target: "lin", goal: "Evaluate condition", readOnly: true },
				yes: { target: "mei", goal: "Case one", readOnly: true },
				no: { target: "yan", goal: "Case two", readOnly: true },
			},
			edges: ["judge -> yes (pass)", "judge -> no (fail)"],
		},
		undefined,
		undefined,
		{} as never,
	);

	expect(res.isError).toBeFalsy();
	const text = res.content[0]?.type === "text" ? res.content[0].text : "";
	expect(text).toContain("Topological levels (ignoring loop back-edges):");
	expect(text).toContain("1: judge");
	expect(text).toContain("2: yes, no");
	expect(text).toContain("judge -> yes (pass, pipe=summary)");
	expect(text).toContain("judge -> no (fail, pipe=summary)");
	expect(text).toContain("Entry nodes: judge");
	expect(text).toContain("Concurrent nodes: (none)");
	expect(text).toContain("Failure destinations: judge -> no");
	expect(text).not.toContain("Waves (parallel within wave)");
	expect(text).not.toContain("[parallel]");

	expect(Object.keys(readWorkflowLedger(paths).workflows)).toHaveLength(0);
	expect(rt.assignedTasks.size).toBe(0);
	expect(rt.worktreeList()).toHaveLength(0);
	expect(runCalls).toHaveLength(0);
});

it("highlights entry nodes, genuine concurrency, back edges, shared loop budgets, failure destinations, shared workspace, and settlement owner in create_wf and update_wf previews", async () => {
	const dir = freshGitRepo("wf-preview-predictability");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "lin", codename: "Lin", role: "worker", department: "" },
		{ name: "r1", codename: "Mira", role: "reviewer", department: "" },
		{ name: "r2", codename: "Felix", role: "reviewer", department: "" },
		{ name: "e1", codename: "Nova", role: "explorer", department: "" },
		{ name: "mgr", codename: "Lead", role: "manager", department: "eng" },
		{ name: "ew1", codename: "Owen", role: "worker", department: "eng" },
	]);
	saveTeam(paths, team);

	const { rt, runCalls } = makeRuntime(dir);
	const bossTool = createCreateWfTool(() => rt);
	const textOf = (res: { content: Array<{ type: string; text?: string }> }) =>
		res.content[0]?.type === "text" ? (res.content[0].text ?? "") : "";

	// 1) Complex cyclic graph with shared drain loopGroup + terminal verdict without fail edge -> BLOCK workflow
	const complexRes = await bossTool.execute(
		"tc-preview-predict-complex",
		{
			preview: true,
			name: "Full Audit Loop",
			nodes: {
				fix: { target: "lin", goal: "Apply fix", writeScope: ["a.ts"] },
				checks: { run: ["node -e 'process.exit(0)'"] },
				revA: { target: "r1", goal: "Review A" },
				revB: { target: "r2", goal: "Review B" },
				finalEval: { target: "e1", goal: "Blind verify", independent: true },
			},
			edges: [
				"fix -> checks -> {revA, revB} -> finalEval",
				"{checks, revA, revB} -> fix (fail, max=2, drain)",
			],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(complexRes.isError).toBeFalsy();
	const complexText = textOf(complexRes);
	expect(complexText).toContain("Entry nodes: fix");
	expect(complexText).toContain("Concurrent nodes: level 3 (revA, revB)");
	expect(complexText).toContain("Shared workspace: pipeline wt/<wfId> (shared across stages)");
	expect(complexText).toContain("Settlement owner: boss · merge: finish_wf({ merge: true })");
	expect(complexText).toContain(
		"Back edges: checks -> fix (fail, max=2, drain, group=g1); revA -> fix (fail, max=2, drain, group=g1); revB -> fix (fail, max=2, drain, group=g1)",
	);
	expect(complexText).toContain("Loop budgets: g1 (shared max=2, drain): {checks, revA, revB} -> fix");
	expect(complexText).toContain(
		"Failure destinations: checks -> fix [loop, drain]; revA -> fix [loop, drain]; revB -> fix [loop, drain]; finalEval -> BLOCK workflow",
	);

	// 2) Standalone Manager delegation vs composite Manager pipeline node workspace & settlement owner contrast
	const standaloneMgr = await bossTool.execute(
		"tc-preview-predict-mgr-standalone",
		{ preview: true, target: "eng", goal: "Deliver eng milestone" },
		undefined,
		undefined,
		{} as never,
	);
	expect(standaloneMgr.isError).toBeFalsy();
	const standaloneText = textOf(standaloneMgr);
	expect(standaloneText).toContain("Shared workspace: standing dept:eng (dept-eng, lazy — separate from wt/<wfId>)");
	expect(standaloneText).toContain('Settlement owner: boss · merge: worktree({ action: "merge", id: "dept-eng" }) then finish_wf');

	const compositeMgr = await bossTool.execute(
		"tc-preview-predict-mgr-composite",
		{
			preview: true,
			nodes: {
				produce: { target: "eng", goal: "Build and integrate inside pipeline" },
				verify: { target: "e1", goal: "Blind verify", independent: true },
			},
			edges: ["produce -> verify", "verify -> produce (fail, max=2)"],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(compositeMgr.isError).toBeFalsy();
	const compositeText = textOf(compositeMgr);
	expect(compositeText).toContain("Shared workspace: pipeline wt/<wfId> (shared across stages; dept eng orchestrates inside wt/<wfId>)");
	expect(compositeText).toContain("Settlement owner: boss · merge: finish_wf({ merge: true })");
	expect(compositeText).toContain("Failure destinations: verify -> produce [loop]");

	// 3) Manager-owned workflow preview names the manager settlement owner & target dept branch
	const mgr = rt.reload().members.mgr!;
	const mgrPreview = await rt.handleMemberRpc("mgr", {
		kind: "create_wf",
		requestId: "req-mgr-predict",
		generation: mgr.generation ?? 1,
		preview: true,
		target: "ew1",
		goal: "Department isolated edit",
		writeScope: ["a.ts"],
	});
	expect(mgrPreview.ok, mgrPreview.text).toBe(true);
	expect(mgrPreview.text).toContain("Settlement owner: Lead(mgr) [dept eng] · merge: finish_wf({ merge: true }) into dept-eng");

	// Zero side effects before starting live workflow for `update_wf({ preview: true })`
	expect(Object.keys(readWorkflowLedger(paths).workflows)).toHaveLength(0);
	expect(runCalls).toHaveLength(0);

	// 4) `update_wf({ preview: true })` surfaces the same predictability summary without mutating the running workflow
	const holdGates: Array<() => void> = [];
	rt.pool.runTask = async (member) => {
		runCalls.push(member);
		return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
			holdGates.push(() => resolve({ status: "done", text: "done" }));
		});
	};
	try {
		const live = await rt.createWf("boss", {
			nodes: { fix: { target: "lin", goal: "Fix a.ts", writeScope: ["a.ts"] } },
		});
		expect(live.ok, live.message).toBe(true);
		const wfId = live.wfId!;

		const updPreview = await rt.updateWf("boss", {
			wfId,
			preview: true,
			nodes: {
				revA: { target: "r1", goal: "Review A" },
				revB: { target: "r2", goal: "Review B" },
			},
			addEdges: ["fix -> {revA, revB}", "{revA, revB} -> fix (fail, max=2, failFast)"],
		});
		expect(updPreview.ok, updPreview.message).toBe(true);
		expect(updPreview.message).toContain(`[PREVIEW] ${wfId} topology v2`);
		expect(updPreview.message).toContain("Entry nodes: fix");
		expect(updPreview.message).toContain("Concurrent nodes: level 2 (revA, revB)");
		expect(updPreview.message).toContain("Loop budgets: g1 (shared max=2, failFast): {revA, revB} -> fix");
		expect(updPreview.message).toContain("Failure destinations: revA -> fix [loop, failFast]; revB -> fix [loop, failFast]");
		expect(updPreview.message).toContain("Outputs: revA, revB [inferred]");
		// Confirm live workflow topology remained untouched (v1, 1 node)
		const after = readWorkflowLedger(paths).workflows[wfId]!;
		expect(after.nodeOrder).toEqual(["fix"]);
		expect(after.topologyVersion ?? 1).toBe(1);
	} finally {
		for (const fn of holdGates) fn();
	}
});

it("propagates ancestor pass/fail exclusivity across multi-hop branches and includes always edges alongside fail edges in Failure destinations", async () => {
	const dir = freshGitRepo("wf-preview-indirect-exclusivity");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "r1", codename: "Mira", role: "reviewer", department: "" }]);
	saveTeam(paths, team);

	const { rt } = makeRuntime(dir);
	const bossTool = createCreateWfTool(() => rt);
	const textOf = (res: { content: Array<{ type: string; text?: string }> }) =>
		res.content[0]?.type === "text" ? (res.content[0].text ?? "") : "";

	// 1) Indirectly mutually exclusive subtrees (`gate -> ok (pass) -> a` vs `gate -> bad (fail) -> b`) must NOT report `level 3 (a, b)` as concurrent!
	const indirect = await bossTool.execute(
		"tc-preview-indirect-excl",
		{
			preview: true,
			nodes: {
				gate: { run: "true" },
				ok: { run: "true" },
				bad: { run: "true" },
				a: { run: "true" },
				b: { run: "true" },
			},
			edges: ["gate -> ok (pass)", "gate -> bad (fail)", "ok -> a", "bad -> b"],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(indirect.isError).toBeFalsy();
	const indirectText = textOf(indirect);
	expect(indirectText).toContain("3: a, b");
	expect(indirectText).toContain("Concurrent nodes: (none)");

	// 2) Parallel nodes inside the SAME pass subtree (`gate -> ok (pass) -> {a1, a2}`) remain concurrent while opposing `bad -> b` stays excluded;
	//    and once branches converge through `join: "any"`, downstream parallel fan-out is concurrent again!
	const mixedExcl = await bossTool.execute(
		"tc-preview-mixed-excl",
		{
			preview: true,
			nodes: {
				gate: { run: "true" },
				ok: { run: "true" },
				bad: { run: "true" },
				a1: { run: "true" },
				a2: { run: "true" },
				b: { run: "true" },
				merge: { join: "any" },
				post1: { run: "true" },
				post2: { run: "true" },
			},
			edges: [
				"gate -> ok (pass)",
				"gate -> bad (fail)",
				"ok -> {a1, a2}",
				"bad -> b",
				"{a1, a2, b} -> merge (always)",
				"merge -> {post1, post2}",
			],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(mixedExcl.isError).toBeFalsy();
	const mixedExclText = textOf(mixedExcl);
	expect(mixedExclText).toContain("Concurrent nodes: level 3 (a1, a2); level 5 (post1, post2)");

	// 3) Failure destinations include BOTH `always` and `fail` edges with explicit condition labels when both exist on one verdict node.
	const alwaysAndFail = await bossTool.execute(
		"tc-preview-always-and-fail",
		{
			preview: true,
			nodes: {
				gate: { run: "false" },
				record: { run: "true" },
				failure: { run: "true" },
			},
			edges: ["gate -> record (always)", "gate -> failure (fail)"],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(alwaysAndFail.isError).toBeFalsy();
	const alwaysAndFailText = textOf(alwaysAndFail);
	expect(alwaysAndFailText).toContain("Failure destinations: gate -> record [always], failure [fail]; record -> BLOCK workflow; failure -> BLOCK workflow");
	// `record` (always) and `failure` (fail) CAN run concurrently when `gate` fails, so level 2 (record, failure) stays concurrent!
	expect(alwaysAndFailText).toContain("Concurrent nodes: level 2 (record, failure)");
});

it("reports writable agent verdict gates and read-only agent gates in Failure destinations consistently", async () => {
	const dir = freshGitRepo("wf-preview-write-agent-verdict-gate");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "lin", codename: "Lin", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const { rt } = makeRuntime(dir);
	const bossTool = createCreateWfTool(() => rt);
	const textOf = (res: { content: Array<{ type: string; text?: string }> }) =>
		res.content[0]?.type === "text" ? (res.content[0].text ?? "") : "";

	// 1) Writable agent with only a forward `pass` edge is still a runtime verdict gate: a `fail` verdict blocks the workflow.
	const writable = await bossTool.execute(
		"tc-preview-write-agent-gate",
		{
			preview: true,
			nodes: {
				work: { target: "lin", goal: "Do the work" },
				next: { run: "true" },
			},
			edges: ["work -> next (pass)"],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(writable.isError).toBeFalsy();
	expect(textOf(writable)).toContain("Failure destinations: work -> BLOCK workflow; next -> BLOCK workflow");

	// 2) Isomorphic read-only agent graph keeps reporting both gates.
	const readOnly = await bossTool.execute(
		"tc-preview-readonly-agent-gate",
		{
			preview: true,
			nodes: {
				probe: { target: "lin", goal: "Probe the state", readOnly: true },
				next: { run: "true" },
			},
			edges: ["probe -> next (pass)"],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(readOnly.isError).toBeFalsy();
	expect(textOf(readOnly)).toContain("Failure destinations: probe -> BLOCK workflow; next -> BLOCK workflow");

	// 3) Writable agent whose only outgoing edge is unconditional `always` is not a verdict gate in the preview.
	const alwaysOnly = await bossTool.execute(
		"tc-preview-write-agent-always",
		{
			preview: true,
			nodes: {
				work: { target: "lin", goal: "Do the work" },
				next: { run: "true" },
			},
			edges: ["work -> next (always)"],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(alwaysOnly.isError).toBeFalsy();
	expect(textOf(alwaysOnly)).toContain("Failure destinations: next -> BLOCK workflow");
	expect(textOf(alwaysOnly)).not.toContain("work -> BLOCK workflow");
});

it("accurately previews omitted-join concurrency, explicit join:all failure remediation concurrency, join-deferred failures, and loop-priority failure destinations", async () => {
	const dir = freshGitRepo("wf-preview-join-loop-parity");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "lin", codename: "Lin", role: "worker", department: "" },
		{ name: "r1", codename: "Mira", role: "reviewer", department: "" },
	]);
	saveTeam(paths, team);

	const { rt } = makeRuntime(dir);
	const bossTool = createCreateWfTool(() => rt);
	const textOf = (res: { content: Array<{ type: string; text?: string }> }) =>
		res.content[0]?.type === "text" ? (res.content[0].text ?? "") : "";

	// 1) Omitted `join` multi-input node (`a --pass--> merged`, `b --pass--> merged`, `a --fail--> fallback`):
	//    Runtime activates `merged` whenever at least 1 input fires, so `merged` and `fallback` run concurrently!
	const omittedJoin = await bossTool.execute(
		"tc-preview-omitted-join-conc",
		{
			preview: true,
			nodes: {
				a: { run: "false" },
				b: { run: "true" },
				merged: { run: "true" },
				fallback: { run: "true" },
			},
			edges: ["a -> merged (pass)", "b -> merged (pass)", "a -> fallback (fail)"],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(omittedJoin.isError).toBeFalsy();
	const omittedJoinText = textOf(omittedJoin);
	expect(omittedJoinText).toContain("Concurrent nodes: level 1 (a, b); level 2 (merged, fallback)");

	// 2a) Explicit `join: "all"` failing into a remediation branch (minimal cross-level case):
	//     When `a` fails, `fallback` (level 2) and `remediate` (level 3, via 0-ms join fail) run concurrently!
	const joinFailCross = await bossTool.execute(
		"tc-preview-join-fail-cross",
		{
			preview: true,
			nodes: {
				a: { run: "false" },
				b: { run: "true" },
				j: { join: "all" },
				fallback: { run: "true" },
				remediate: { run: "true" },
			},
			edges: ["a -> j (pass)", "b -> j (pass)", "a -> fallback (fail)", "j -> remediate (fail)"],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(joinFailCross.isError).toBeFalsy();
	const joinFailCrossText = textOf(joinFailCross);
	expect(joinFailCrossText).toContain("level 1 (a, b)");
	expect(joinFailCrossText).toContain("levels 2-3 (fallback, remediate)");

	// 2b) Explicit `join: "all"` failing into a remediation branch (same-level case):
	//     `remediate` does NOT inherit `j`'s pass-required `{a, b}` conditions, so `fallback` and `remediate` at level 3 are concurrent!
	const joinFailSame = await bossTool.execute(
		"tc-preview-join-fail-same",
		{
			preview: true,
			nodes: {
				a: { run: "false" },
				b: { run: "true" },
				j: { join: "all" },
				diag: { run: "true" },
				fallback: { run: "true" },
				remediate: { run: "true" },
			},
			edges: ["a -> j (pass)", "b -> j (pass)", "a -> diag (fail)", "diag -> fallback", "j -> remediate (fail)"],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(joinFailSame.isError).toBeFalsy();
	const joinFailSameText = textOf(joinFailSame);
	expect(joinFailSameText).toContain("level 3 (fallback, remediate)");

	// 2c) Explicit `join: "all"` completely inside an untaken ancestor subtree (`gate -> ok1, ok2 -> j -> remediate` vs `gate -> bad -> fallback`):
	//     When `gate` fails, `j` is skipped by the untaken-branch cascade, so `remediate` and `fallback` stay mutually exclusive!
	const joinGuarded = await bossTool.execute(
		"tc-preview-join-guarded",
		{
			preview: true,
			nodes: {
				gate: { run: "true" },
				ok1: { run: "true" },
				ok2: { run: "true" },
				bad: { run: "true" },
				j: { join: "all" },
				diag: { run: "true" },
				remediate: { run: "true" },
				fallback: { run: "true" },
			},
			edges: [
				"gate -> ok1 (pass)",
				"gate -> ok2 (pass)",
				"gate -> bad (fail)",
				"{ok1, ok2} -> j (pass)",
				"j -> remediate (fail)",
				"bad -> diag",
				"diag -> fallback",
			],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(joinGuarded.isError).toBeFalsy();
	const joinGuardedText = textOf(joinGuarded);
	expect(joinGuardedText).toContain("Concurrent nodes: level 2 (ok1, ok2)\n");

	// 3) Failure destinations: two checks feeding `join: "any"` defer failure judgment to the join gate (NOT `BLOCK workflow` on `a`/`b`)!
	const joinAnyFail = await bossTool.execute(
		"tc-preview-join-any-fail",
		{
			preview: true,
			nodes: {
				a: { run: "false" },
				b: { run: "true" },
				j: { join: "any" },
			},
			edges: ["{a, b} -> j (pass)"],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(joinAnyFail.isError).toBeFalsy();
	const joinAnyFailText = textOf(joinAnyFail);
	expect(joinAnyFailText).toContain(
		"Failure destinations: a -> deferred to j (join: any); b -> deferred to j (join: any); j -> BLOCK workflow",
	);
	expect(joinAnyFailText).not.toContain("a -> BLOCK workflow");
	expect(joinAnyFailText).not.toContain("b -> BLOCK workflow");

	// 4) Failure destinations: `fail` back-edge coexisting with a forward `always` edge prioritizes the back-edge
	//    and blocks on budget exhaustion without launching the forward `always` node!
	const loopVsAlways = await bossTool.execute(
		"tc-preview-loop-vs-always",
		{
			preview: true,
			nodes: {
				fix: { target: "lin", goal: "Apply fix", writeScope: ["a.ts"] },
				gate: { run: "false" },
				record: { run: "true" },
			},
			edges: ["fix -> gate", "gate -> fix (fail, max=2)", "gate -> record (always)"],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(loopVsAlways.isError).toBeFalsy();
	const loopVsAlwaysText = textOf(loopVsAlways);
	expect(loopVsAlwaysText).toContain(
		"Failure destinations: gate -> fix [loop] (loop priority; blocks on budget exhaustion — forward always -> record not run on fail); record -> BLOCK workflow",
	);
});

function waitUntilPreview(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
	return new Promise((resolve, reject) => {
		const started = Date.now();
		const tick = () => {
			if (predicate()) return resolve();
			if (Date.now() - started > timeoutMs) return reject(new Error(`Timed out waiting for ${label}`));
			setTimeout(tick, 10);
		};
		tick();
	});
}

it("previews the inherited parent pipeline worktree for Manager child workflows (create + rework) so preview matches real creation", async () => {
	const dir = freshGitRepo("wf-preview-inherited-parent-wt");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "mgr", codename: "Lead", role: "manager", department: "eng" },
		{ name: "smgr", codename: "Sub", role: "manager", department: "sub-eng", parentDepartment: "eng" },
		{ name: "rev1", codename: "Rev", role: "reviewer", department: "eng" },
	]);
	saveTeam(paths, team);

	const { rt } = makeRuntime(dir);
	const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string; error?: string }) => void>();
	rt.pool.runTask = async (member) =>
		await new Promise<{ status: "done" | "failed"; text: string; error?: string }>((resolve) => {
			const gate = (outcome: { status: "done" | "failed"; text: string; error?: string }) => {
				if (gates.get(member) === gate) gates.delete(member);
				resolve(outcome);
			};
			gates.set(member, gate);
		});
	const deliverAs = (memberName: string, taskId: string, summary: string, verdict?: "pass" | "fail") => {
		const sender = rt.reload().members[memberName]!;
		const nextVer = (rt.assignedTasks.get(taskId)?.deliverableVersion ?? 0) + 1;
		const out = (
			rt as unknown as {
				delivery: {
					deliverDeliverable: (
						m: typeof sender,
						ev: {
							kind: "deliver";
							generation: number;
							taskId: string;
							expectedVersion?: number;
							fields: { summary: string; verdict?: "pass" | "fail" };
						},
					) => { ok: boolean; version?: number; text?: string };
				};
			}
		).delivery.deliverDeliverable(sender, {
			kind: "deliver",
			generation: sender.generation ?? 1,
			taskId,
			expectedVersion: nextVer,
			fields: { summary, ...(verdict ? { verdict } : {}) },
		});
		if (out.ok) {
			const done = gates.get(memberName);
			if (done) {
				gates.delete(memberName);
				done({ status: "done", text: summary });
			}
		}
		return out;
	};

	try {
		// 1) Boss launches a multi-node pipeline whose first node is a Department Manager -> Manager runs inside wt/<parentWfId>.
		const parent = await rt.createWf("boss", {
			name: "parent-pipeline",
			nodes: {
				repair: { target: "mgr", goal: "Lead parent pipeline work" },
				gate: { run: "true" },
			},
			edges: ["repair -> gate"],
		});
		expect(parent.ok, parent.message).toBe(true);
		const parentWfId = parent.wfId!;
		expect(rt.worktreeOf(parentWfId)).toBeDefined();
		await waitUntilPreview(() => gates.has("mgr"), 10_000, "mgr running");

		// 2) Manager previews a single-node child delegation to its direct sub-department Manager:
		//    the preview must inherit wt/<parentWfId>, exactly like real creation does.
		const childReq = { nodes: { delegate: { target: "smgr", goal: "Sub-dept manager takes the follow-up" } } };
		const preview = await rt.createWf("mgr", { ...childReq, preview: true });
		expect(preview.ok, preview.message).toBe(true);
		expect(preview.preview).toBe(true);
		expect(preview.message).toContain("Worktree: lazy wt/<wfId> (shared writers: delegate)");
		expect(preview.message).toContain(
			"Shared workspace: pipeline wt/<wfId> (shared across stages; dept sub-eng orchestrates inside wt/<wfId>)",
		);
		expect(preview.message).toContain("Settlement: manual (requires finish_wf)");
		expect(preview.message).toContain(
			`Settlement owner: Lead(mgr) [dept eng] · merge: finish_wf({ merge: true }) into wt/${parentWfId}`,
		);
		expect(preview.message).not.toContain("into dept-eng");
		expect(preview.message).toContain("Sub(smgr) (writer)");
		expect(preview.message).not.toContain("Worktree: none");
		expect(preview.message).not.toContain("standing dept:");

		// 3) Real creation inherits the parent pipeline worktree and never touches the standing `dept-*` branch.
		const created = await rt.createWf("mgr", childReq);
		expect(created.ok, created.message).toBe(true);
		const childWfId = created.wfId!;
		expect(readWorkflowLedger(paths).workflows[childWfId]!.parentWorktreeId).toBe(parentWfId);
		expect(rt.departmentWorktreeOf("eng")).toBeUndefined();

		// 4) A blocked child workflow that inherited the parent worktree but owns no wt yet (`worktreeId` unset)
		//    must also preview its rework round against the inherited parent pipeline worktree.
		const roChild = await rt.createWf("mgr", {
			nodes: {
				review: { target: "rev1", goal: "Review the parent pipeline work", readOnly: true },
				record: { run: "true" },
			},
			edges: ["review -> record (pass)"],
		});
		expect(roChild.ok, roChild.message).toBe(true);
		const roWfId = roChild.wfId!;
		await waitUntilPreview(() => gates.has("rev1"), 10_000, "rev1 running");
		const roRecord = readWorkflowLedger(paths).workflows[roWfId]!;
		expect(roRecord.parentWorktreeId).toBe(parentWfId);
		expect(roRecord.worktreeId).toBeUndefined();
		const revTaskId = roRecord.nodes.review!.taskId!;
		expect(deliverAs("rev1", revTaskId, "Rejected: needs a real fix", "fail").ok).toBe(true);
		await waitUntilPreview(
			() => readWorkflowLedger(paths).workflows[roWfId]?.status === "blocked",
			10_000,
			"read-only child blocked",
		);

		const reworkPreview = await rt.createWf("mgr", {
			wfId: roWfId,
			preview: true,
			nodes: { delegate: { target: "smgr", goal: "Rework the review into a fix" } },
		});
		expect(reworkPreview.ok, reworkPreview.message).toBe(true);
		expect(reworkPreview.message).toContain(`Mode: rework round #2 on ${roWfId}`);
		expect(reworkPreview.message).toContain("Worktree: lazy wt/<wfId> (shared writers: delegate)");
		expect(reworkPreview.message).toContain(
			"Shared workspace: pipeline wt/<wfId> (shared across stages; dept sub-eng orchestrates inside wt/<wfId>)",
		);
		expect(reworkPreview.message).toContain("Settlement: manual (requires finish_wf)");
		expect(reworkPreview.message).toContain(
			`Settlement owner: Lead(mgr) [dept eng] · merge: finish_wf({ merge: true }) into wt/${parentWfId}`,
		);
		expect(reworkPreview.message).not.toContain("into dept-eng");
		expect(reworkPreview.message).not.toContain("Worktree: none");
	} finally {
		for (const done of [...gates.values()]) done({ status: "done", text: "done" });
	}
});
