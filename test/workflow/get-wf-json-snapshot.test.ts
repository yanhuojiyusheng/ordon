/**
 * Tests for structured JSON querying via `get_wf({ format: "json" })` (Boss host-side & Member/Manager disk-side).
 *
 * Verifies:
 * 1. Codemode-style JS filtering over `pools`, `departments`, `workflows`, `members`, and `tasks`.
 * 2. Allocation × Execution consistency in `members[]` (`assigned`/`starting` vs `available`).
 * 3. Hierarchical direct-chain visibility isolation (Boss folds dept staff; Manager sees own dept only; Leaf sees self only).
 * 4. M13 secret redaction across JSON fields.
 * 5. Fail-closed `isError: true` on unknown/out-of-scope `wfId` and corrupt task ledger.
 */

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createGetWfTool } from "../../src/tools/boss/get-wf.ts";
import { createMemberGetWfTool } from "../../src/tools/member/get-wf.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import {
	serializeArchivedWorkflowForJson,
	serializeLiveWorkflowForJson,
	type GetWfJsonSnapshot,
} from "../../src/workflow/wf-snapshot.ts";
import type { GraphWorkflowHistoryRecord, GraphWorkflowRecord } from "../../src/workflow/graph-model.ts";
import { appendWorkflowHistory, mutateWorkflowLedger, readWorkflowLedger } from "../../src/workflow/graph-store.js";
import { normalizeDeliverableFields } from "../../src/workflow/deliverable.js";
import { createWorktree, mergeWorktree } from "../../src/workflow/worktree.ts";
import { freshTemplateRepo, trackRuntime, } from "../helpers/fixture.ts";

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(tag: string): string {
	return freshTemplateRepo(tag, { branch: "master", files: { "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

it("Boss get_wf({ format: 'json' }) returns scoped structured snapshot for pools, departments, workflows, members, and enforces hierarchical folding + M13 redaction", async () => {
	const dir = freshGitRepo("get-wf-json-boss");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "lin", codename: "Lin", role: "worker", department: "" },
		{ name: "mei", codename: "Mei", role: "worker", department: "" },
		{ name: "rmgr", codename: "RMgr", role: "manager", department: "runtime" },
		{ name: "rw1", codename: "RW1", role: "worker", department: "runtime" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-get-wf-json-boss",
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
	const holdGates: Array<() => void> = [];
	const started = new Set<string>();
	rt.pool.runTask = async (member) => {
		started.add(member);
		return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
			holdGates.push(() => resolve({ status: "done", text: "done" }));
		});
	};

	try {
		// Create a 1-member worker pool and queue 2 tasks on it (1 active, 1 queued).
		const hired = await rt.hireWithExistingMoves(
			[{ name: "pw1", codename: "PW1", role: "worker", department: "" }],
			[],
			undefined,
			undefined,
			[{ name: "fixers", role: "worker", temporary: false, hiredMembers: ["pw1"], existingMembers: [] }],
		);
		expect(hired.ok, hired.message).toBe(true);

		// Create a ready delivery unit on department `runtime` so departments[].readyOutputs === 1!
		const ensured = rt.ensureDepartmentWorktree("runtime");
		expect(ensured.ok, ensured.message).toBe(true);
		const deptWt = rt.departmentWorktreeOf("runtime")!;
		const subWt = createWorktree({
			root: dir,
			taskId: "wf-dept0001",
			owner: "rw1",
			department: "runtime",
			baseDir: deptWt.path,
			parentTaskId: deptWt.taskId,
		});
		writeFileSync(join(subWt.path, "a.ts"), "export const a = 2;\n", "utf8");
		gitIn(subWt.path, "add", "a.ts");
		gitIn(subWt.path, "commit", "-m", "Runtime ready output");
		expect(mergeWorktree(subWt, { targetDir: deptWt.path, strategy: "no-ff", message: "Runtime fix (wf-dept0001)" }).ok).toBe(true);

		// Dispatch 2 workflows to `fixers` pool + 1 direct workflow to `lin` with a secret token in its name (M13 redaction test).
		const poolWfs = await rt.createWf("boss", {
			nodes: {
				p1: { target: "fixers", goal: "Fix pool item 1", readOnly: true },
				p2: { target: "fixers", goal: "Fix pool item 2", readOnly: true },
			},
		});
		expect(poolWfs.ok, poolWfs.message).toBe(true);
		const linWf = await rt.createWf("boss", {
			target: "lin",
			name: "Check token sk-ant-secret123456789012345678",
			goal: "Inspect with Authorization: Bearer supersecretvalue12345",
			readOnly: true,
		});
		expect(linWf.ok, linWf.message).toBe(true);
		await waitFor(() => started.has("pw1") && started.has("lin"), 5_000, "pw1 and lin running");

		const bossTool = createGetWfTool(() => rt);
		expect(bossTool.outputSchema).toBeDefined();
		const res = await bossTool.execute(
			"tc-json-all",
			{ section: "all", format: "json" },
			undefined,
			undefined,
			{} as never,
		);
		expect(res.isError).toBeFalsy();
		const rawText = res.content[0]?.type === "text" ? res.content[0].text : "";
		// M13 redaction: raw secret must NEVER appear anywhere in JSON output!
		expect(rawText).not.toContain("sk-ant-secret123456789012345678");
		expect(rawText).not.toContain("supersecretvalue12345");

		const snapshot = JSON.parse(rawText) as GetWfJsonSnapshot;
		// Codemode programmatic callers receive `structuredContent` directly as a parsed object (no `JSON.parse` needed),
		// while `format: "text"` continues to resolve to a string and errors omit `structuredContent` so codemode rejects.
		expect(typeof res.structuredContent).toBe("object");
		expect(res.structuredContent).toEqual(snapshot);

		const textRes = await bossTool.execute("tc-text-default", {}, undefined, undefined, {} as never);
		expect(textRes.isError).toBeFalsy();
		expect(typeof textRes.structuredContent).toBe("string");
		expect(snapshot.schemaVersion).toBe(1);
		expect(snapshot.scope).toEqual({ actor: "boss", role: "boss", department: "" });

		// 1) Query queued pools (exact codemode pattern!)
		const queuedPools = (snapshot.pools ?? [])
			.filter((p) => p.queued > 0)
			.map((p) => ({ name: p.name, queued: p.queued, available: p.available }));
		expect(queuedPools).toEqual([{ name: "fixers", queued: 1, available: 0 }]);

		// 2) Query departments with ready outputs
		const deptsWithOutputs = (snapshot.departments ?? []).filter((d) => d.readyOutputs > 0);
		expect(deptsWithOutputs).toHaveLength(1);
		expect(deptsWithOutputs[0]).toMatchObject({
			name: "runtime",
			manager: "rmgr",
			readyOutputs: 1,
			readyUnitIds: ["wf-dept0001"],
		});

		// 3) Query available vs assigned members + verify hierarchical folding (rw1 hidden under sitting manager rmgr!)
		const memberNames = (snapshot.members ?? []).map((m) => m.name);
		expect(memberNames).toContain("lin");
		expect(memberNames).toContain("mei");
		expect(memberNames).toContain("rmgr");
		expect(memberNames, "leaf member under sitting manager must stay hierarchically folded").not.toContain("rw1");

		const linMember = snapshot.members!.find((m) => m.name === "lin")!;
		const meiMember = snapshot.members!.find((m) => m.name === "mei")!;
		expect(linMember.allocation).toBe("assigned");
		expect(meiMember.allocation).toBe("available");
		expect(meiMember.execution).toBe("idle");

		// 4) Single wfId JSON lookup + miss returns isError: true
		const singleRes = await bossTool.execute(
			"tc-json-one",
			{ wfId: linWf.wfId, format: "json" },
			undefined,
			undefined,
			{} as never,
		);
		expect(singleRes.isError).toBeFalsy();
		const singleSnap = JSON.parse(singleRes.content[0]?.type === "text" ? singleRes.content[0].text : "") as GetWfJsonSnapshot;
		expect(singleSnap.workflow?.id).toBe(linWf.wfId);
		expect(singleSnap.workflow?.status).toBe("running");

		const missRes = await bossTool.execute(
			"tc-json-miss",
			{ wfId: "wf-doesnotexist", format: "json" },
			undefined,
			undefined,
			{} as never,
		);
		expect(missRes.isError).toBe(true);
		expect(missRes.details).toMatchObject({ ok: false, format: "json" });
		expect(missRes.structuredContent).toBeUndefined();
	} finally {
		for (const fn of holdGates) fn();
	}
});

it("Member & Manager disk-side get_wf({ format: 'json' }) enforces hierarchical visibility and fails closed on corrupt ledger", async () => {
	const dir = freshGitRepo("get-wf-json-member");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "lin", codename: "Lin", role: "worker", department: "" },
		{ name: "rmgr", codename: "RMgr", role: "manager", department: "runtime" },
		{ name: "rw1", codename: "RW1", role: "worker", department: "runtime" },
		{ name: "qmgr", codename: "QMgr", role: "manager", department: "qa" },
		{ name: "qw1", codename: "QW1", role: "worker", department: "qa" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-get-wf-json-member",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	const holdGates: Array<() => void> = [];
	rt.pool.runTask = async () =>
		await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
			holdGates.push(() => resolve({ status: "done", text: "done" }));
		});

	try {
		const bossWf = await rt.createWf("boss", { target: "lin", goal: "Boss direct task", readOnly: true });
		expect(bossWf.ok, bossWf.message).toBe(true);
		const mgrWf = await rt.createWf("rmgr", { target: "rw1", goal: "Runtime dept task", readOnly: true });
		expect(mgrWf.ok, mgrWf.message).toBe(true);

		// 1) Manager `rmgr` via member get_wf tool (disk-side JSON): sees own dept member rw1 & own workflow, NOT lin/qmgr/qw1 or bossWf!
		const mgrTool = createMemberGetWfTool((wfId, section, filter, format) =>
			readMemberTasksFromDisk(paths.root, "rmgr", "manager", wfId, 1, section, filter, undefined, format),
		);
		expect(mgrTool.outputSchema).toBeDefined();
		const mgrRes = await mgrTool.execute("tc-mgr-json", { section: "all", format: "json" }, undefined, undefined, {} as never);
		expect(mgrRes.isError).toBeFalsy();
		const mgrSnap = JSON.parse(mgrRes.content[0]?.type === "text" ? mgrRes.content[0].text : "") as GetWfJsonSnapshot;
		expect(typeof mgrRes.structuredContent).toBe("object");
		expect(mgrRes.structuredContent).toEqual(mgrSnap);

		const mgrTextRes = await mgrTool.execute("tc-mgr-text", {}, undefined, undefined, {} as never);
		expect(mgrTextRes.isError).toBeFalsy();
		expect(typeof mgrTextRes.structuredContent).toBe("string");
		expect(mgrSnap.scope).toEqual({ actor: "rmgr", role: "manager", department: "runtime" });
		expect(mgrSnap.members?.map((m) => m.name)).toEqual(["rw1"]);
		expect(mgrSnap.workflows?.map((w) => w.id)).toEqual([mgrWf.wfId]);
		expect(mgrSnap.workflows?.some((w) => w.id === bossWf.wfId)).toBe(false);

		// 2) Leaf worker `rw1`: sees ONLY self, ONLY participating workflow, ZERO pools/departments, and out-of-scope wfId is refused!
		const leafTool = createMemberGetWfTool((wfId, section, filter, format) =>
			readMemberTasksFromDisk(paths.root, "rw1", "worker", wfId, 1, section, filter, undefined, format),
		);
		const leafRes = await leafTool.execute("tc-leaf-json", { section: "all", format: "json" }, undefined, undefined, {} as never);
		expect(leafRes.isError).toBeFalsy();
		const leafSnap = JSON.parse(leafRes.content[0]?.type === "text" ? leafRes.content[0].text : "") as GetWfJsonSnapshot;
		expect(leafSnap.members?.map((m) => m.name)).toEqual(["rw1"]);
		expect(leafSnap.pools).toEqual([]);
		expect(leafSnap.departments).toEqual([]);
		expect(leafSnap.workflows?.map((w) => w.id)).toEqual([mgrWf.wfId]);

		const leafOverreach = await leafTool.execute(
			"tc-leaf-overreach",
			{ wfId: bossWf.wfId, format: "json" },
			undefined,
			undefined,
			{} as never,
		);
		expect(leafOverreach.isError).toBe(true);
		expect(leafOverreach.details).toMatchObject({ ok: false, format: "json" });
		expect(leafOverreach.structuredContent).toBeUndefined();

		// 3) Corrupt tasks.json must fail closed with isError: true even for format: "json"
		writeFileSync(join(paths.root, "tasks.json"), "{corrupt json", "utf8");
		const corruptRes = await leafTool.execute("tc-corrupt", { section: "all", format: "json" }, undefined, undefined, {} as never);
		expect(corruptRes.isError).toBe(true);
		expect(corruptRes.details).toMatchObject({ ok: false });
	} finally {
		for (const fn of holdGates) fn();
	}
});

it("serializeArchivedWorkflowForJson keeps the archived node target from topology and never fabricates it on legacy records", () => {
	const now = 1_700_000_000_000;
	const base: GraphWorkflowHistoryRecord = {
		version: 3,
		id: "wf-arch-target",
		name: "Archived pool work",
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 0,
		contributors: ["w1"],
		status: "completed",
		nodeCount: 1,
		edgeCount: 0,
		createdAt: now - 10_000,
		finishedAt: now - 1_000,
		nodeSummary: [
			{ id: "step", kind: "agent", state: "done", assignedMember: "w1", taskId: "t-step", activations: 1 },
		],
		topology: {
			entryNodes: ["step"],
			outputNodes: ["step"],
			nodes: { step: { target: "pool:workers", title: "Audit", readOnly: true } },
			edges: [],
		},
	};

	const archived = serializeArchivedWorkflowForJson(base, { now });
	expect(archived.archived).toBe(true);
	expect(archived.entryNodes).toEqual(["step"]);
	expect(archived.outputNodes).toEqual(["step"]);
	expect(archived.nodes).toEqual([
		{
			id: "step",
			kind: "agent",
			state: "done",
			target: "pool:workers",
			assignedMember: "w1",
			readOnly: true,
			taskId: "t-step",
			activations: 1,
			updatedAt: base.finishedAt,
		},
	]);

	// Legacy records without topology omit target (never fabricated).
	const { topology: _topology, ...legacy } = base;
	const legacySnap = serializeArchivedWorkflowForJson(legacy, { now });
	expect(legacySnap.nodes?.[0]?.target).toBeUndefined();
	expect(legacySnap.nodes?.[0]?.readOnly).toBe(false);
	expect(legacySnap.entryNodes).toEqual([]);
	expect(legacySnap.outputNodes).toEqual([]);
});

it("serializeLiveWorkflowForJson exposes unified provenance (observed/reported/unknown) and freshness (fresh/stale/mixed) on settlement data", () => {
	const now = 1_700_000_000_000;
	const wf: GraphWorkflowRecord = {
		version: 3,
		id: "wf-prov01",
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 0,
		status: "awaiting_settlement",
		worktreeId: "wf-prov01",
		nodeOrder: ["work", "rev"],
		entryNodes: ["work"],
		outputNodes: ["rev"],
		contributors: ["lin"],
		nodes: {
			work: {
				id: "work",
				kind: "agent",
				state: "done",
				pipe: "summary",
				target: "lin",
				assignedMember: "lin",
				activations: 1,
				selfVerifySummary: "✓ manual check",
				updatedAt: now,
			},
			rev: {
				id: "rev",
				kind: "agent",
				state: "passed",
				pipe: "summary",
				target: "mei",
				assignedMember: "mei",
				readOnly: true,
				verdict: "pass",
				activations: 1,
				updatedAt: now,
			},
		},
		edges: [{ id: "e1", from: "work", to: "rev", when: "always", pipe: "summary", back: false }],
		edgeStates: {},
		edgeSeq: 1,
		activitySeq: 0,
		createdAt: now,
		roundStartedAt: now,
		updatedAt: now,
	};

	// 1) Mixed fresh + stale observed checks + reported evaluation + observed diff/drift
	const mixed = serializeLiveWorkflowForJson(wf, {
		now,
		settlementInput: {
			wf,
			diff: { files: 1, added: 4, deleted: 1, touchedFiles: ["a.ts"] },
			drift: { aheadCommits: 0, diverged: false, overlappingFiles: [] },
			liveFingerprint: "fp-live",
			verificationEntries: [
				{
					command: "pnpm vitest run test/a.test.ts",
					normalizedCommand: "pnpm vitest run test/a.test.ts",
					relCwd: ".",
					fingerprint: "fp-live",
					ok: true,
					exitCode: 0,
					durationMs: 300,
					source: "worker",
					at: now,
				},
				{
					command: "pnpm typecheck",
					normalizedCommand: "pnpm typecheck",
					relCwd: ".",
					fingerprint: "fp-stale",
					ok: true,
					exitCode: 0,
					durationMs: 200,
					source: "worker",
					at: now - 1000,
				},
			],
		},
	});
	expect(mixed.settlement?.diff?.provenance).toBe("observed");
	expect(mixed.settlement?.drift?.provenance).toBe("observed");
	expect(mixed.settlement?.runtimeChecks).toEqual({
		passed: 1,
		failed: 0,
		stale: 1,
		provenance: "observed",
		freshness: "mixed",
	});
	expect(mixed.settlement?.evaluation).toEqual({ status: "pass", provenance: "reported" });
	expect(mixed.settlement?.selfReportedChecks).toBe("✓ manual check");

	// 2) Missing diff on a workflow that owns a worktree explicitly surfaces diffStatus: "unknown"
	const unreadable = serializeLiveWorkflowForJson(wf, {
		now,
		settlementInput: { wf },
	});
	expect(unreadable.settlement?.diff).toBeUndefined();
	expect(unreadable.settlement?.diffStatus).toBe("unknown");
});

it("aligns Rack disk and Host get_wf JSON on ready ownership scope, settlement data, sub-dept ready outputs, and pool visibility", async () => {
	const dir = freshGitRepo("get-wf-json-parity");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "pmgr", codename: "PMgr", role: "manager", department: "eng" },
		{ name: "cmgr", codename: "CMgr", role: "manager", department: "eng/sub" },
		{ name: "cw1", codename: "CW1", role: "worker", department: "eng/sub" },
		{ name: "pw1", codename: "PW1", role: "worker", department: "" },
	]);
	const subDept = team.departments.find((d) => d.name === "eng/sub");
	if (subDept) subDept.parent = "eng";
	team.pools = [
		{
			name: "workers",
			role: "worker",
			department: "",
			members: ["pw1"],
			createdAt: new Date().toISOString(),
		},
	];
	saveTeam(paths, team);

	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-get-wf-json-parity",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);

	const now = Date.now();
	// 1) Set up standing parent dept `eng` and child dept `eng/sub` with 1 unlanded unit on `eng/sub`.
	const parentEnsured = rt.ensureDepartmentWorktree("eng");
	expect(parentEnsured.ok, parentEnsured.message).toBe(true);
	const parentDeptWt = rt.departmentWorktreeOf("eng")!;
	const subEnsured = rt.ensureDepartmentWorktree("eng/sub");
	expect(subEnsured.ok, subEnsured.message).toBe(true);
	const subDeptWt = rt.departmentWorktreeOf("eng/sub")!;
	const leafWt = createWorktree({
		root: dir,
		taskId: "wf-sub0001",
		owner: "cw1",
		department: "eng/sub",
		baseDir: subDeptWt.path,
		parentTaskId: subDeptWt.taskId,
	});
	writeFileSync(join(leafWt.path, "a.ts"), "export const a = 42;\n", "utf8");
	gitIn(leafWt.path, "add", "a.ts");
	gitIn(leafWt.path, "commit", "-m", "Sub-dept output");
	expect(
		mergeWorktree(leafWt, {
			targetDir: subDeptWt.path,
			strategy: "no-ff",
			message: "Sub-dept output\n\nSteward-Unit: wf-sub0001",
		}).ok,
	).toBe(true);
	// Make sure parentDeptWt exists in scope cleanly
	expect(parentDeptWt.path).toBeTruthy();

	// 2) Create a Boss-owned awaiting_settlement workflow where `pmgr` participates,
	//    plus a `pmgr`-owned awaiting_settlement workflow, and a pool-targeted running workflow.
	const bossWfWithMgr: GraphWorkflowRecord = {
		version: 3,
		id: "wf-boss-mgr",
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 0,
		status: "awaiting_settlement",
		worktreeId: "wf-boss-mgr",
		nodeOrder: ["step"],
		entryNodes: ["step"],
		outputNodes: ["step"],
		contributors: ["pmgr"],
		nodes: {
			step: {
				id: "step",
				kind: "agent",
				state: "done",
				pipe: "summary",
				target: "pmgr",
				assignedMember: "pmgr",
				activations: 1,
				updatedAt: now,
			},
		},
		edges: [],
		edgeStates: {},
		edgeSeq: 0,
		activitySeq: 0,
		createdAt: now,
		roundStartedAt: now,
		updatedAt: now,
	};
	const mgrOwnWf: GraphWorkflowRecord = {
		version: 3,
		id: "wf-mgr-own",
		owner: "pmgr",
		ownerDepartment: "eng",
		round: 1,
		reworkCount: 0,
		status: "awaiting_settlement",
		worktreeId: "wf-mgr-own",
		nodeOrder: ["work", "rev"],
		entryNodes: ["work"],
		outputNodes: ["rev"],
		contributors: ["cw1"],
		nodes: {
			work: {
				id: "work",
				kind: "agent",
				state: "done",
				pipe: "summary",
				target: "cw1",
				assignedMember: "cw1",
				activations: 1,
				selfVerifySummary: "✓ manual",
				updatedAt: now,
			},
			rev: {
				id: "rev",
				kind: "agent",
				state: "passed",
				pipe: "summary",
				target: "cw1",
				assignedMember: "cw1",
				readOnly: true,
				verdict: "pass",
				activations: 1,
				updatedAt: now,
			},
		},
		edges: [{ id: "e1", from: "work", to: "rev", when: "always", pipe: "summary", back: false }],
		edgeStates: {},
		edgeSeq: 1,
		activitySeq: 0,
		createdAt: now,
		roundStartedAt: now,
		updatedAt: now,
	};
	const poolWf: GraphWorkflowRecord = {
		version: 3,
		id: "wf-pool-vis",
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 0,
		status: "running",
		nodeOrder: ["q"],
		entryNodes: ["q"],
		outputNodes: ["q"],
		contributors: [],
		nodes: {
			q: {
				id: "q",
				kind: "agent",
				state: "running",
				pipe: "summary",
				target: "pool:workers",
				activations: 1,
				updatedAt: now,
			},
		},
		edges: [],
		edgeStates: {},
		edgeSeq: 0,
		activitySeq: 0,
		createdAt: now,
		roundStartedAt: now,
		updatedAt: now,
	};
	mutateWorkflowLedger(paths, (ledger, markDirty) => {
		ledger.workflows[bossWfWithMgr.id] = bossWfWithMgr;
		ledger.workflows[mgrOwnWf.id] = mgrOwnWf;
		ledger.workflows[poolWf.id] = poolWf;
		markDirty();
	});

	// A) Rack disk `ready` JSON for `pmgr`: MUST exclude Boss-owned `wf-boss-mgr`, include `wf-mgr-own` WITH `settlement`,
	//    and report real `readyOutputs: 1` / `readyUnitIds: ["wf-sub0001"]` for `eng/sub`!
	const diskReadyRaw = readMemberTasksFromDisk(paths.root, "pmgr", "manager", undefined, 1, "ready", undefined, undefined, "json");
	const diskReady = JSON.parse(diskReadyRaw) as GetWfJsonSnapshot;
	expect(diskReady.workflows?.map((w) => w.id)).toEqual(["wf-mgr-own"]);
	expect(diskReady.workflows?.[0]?.settlement).toBeDefined();
	expect(diskReady.workflows?.[0]?.settlement?.evaluation).toEqual({ status: "pass", provenance: "reported" });
	expect(diskReady.workflows?.[0]?.settlement?.selfReportedChecks).toBe("✓ manual");
	expect(diskReady.departments).toHaveLength(1);
	expect(diskReady.departments?.[0]).toMatchObject({
		name: "eng/sub",
		readyOutputs: 1,
		readyUnitIds: ["wf-sub0001"],
	});

	// Rack disk single-ID JSON lookup for `wf-mgr-own` also includes `settlement`.
	const diskSingleRaw = readMemberTasksFromDisk(paths.root, "pmgr", "manager", "wf-mgr-own", 1, "all", undefined, undefined, "json");
	const diskSingle = JSON.parse(diskSingleRaw) as GetWfJsonSnapshot;
	expect(diskSingle.workflow?.settlement?.evaluation).toEqual({ status: "pass", provenance: "reported" });

	// B) Host-side `get_wf` JSON `ready` for `pmgr`: MUST match Rack disk and exclude Boss-owned `wf-boss-mgr`.
	const hostReady = JSON.parse(rt.getWfText("pmgr", { section: "ready", format: "json" })) as GetWfJsonSnapshot;
	expect(hostReady.workflows?.map((w) => w.id)).toEqual(["wf-mgr-own"]);

	// C) Host-side `get_wf` JSON list for pool member `pw1`: MUST include `wf-pool-vis` targeting `pool:workers`!
	const poolMemberJson = JSON.parse(rt.getWfText("pw1", { section: "all", format: "json" })) as GetWfJsonSnapshot;
	expect(poolMemberJson.workflows?.map((w) => w.id)).toContain("wf-pool-vis");
});

it("allows Managers to query their own archived workflow via Rack disk and Host get_wf({ wfId, format: 'json' }) while enforcing owner isolation", async () => {
	const dir = freshGitRepo("get-wf-json-archived");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "rmgr", codename: "RMgr", role: "manager", department: "runtime" },
		{ name: "rw1", codename: "RW1", role: "worker", department: "runtime" },
		{ name: "qmgr", codename: "QMgr", role: "manager", department: "qa" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "sess-get-wf-json-archived",
		idleCoalesceMs: 0,
		deliverToBoss: () => true,
	});
	trackRuntime(rt);

	const now = Date.now();
	appendWorkflowHistory(paths, {
		version: 3,
		id: "wf-mgr-arch1",
		name: "Runtime check",
		owner: "rmgr",
		ownerDepartment: "runtime",
		round: 1,
		reworkCount: 0,
		contributors: ["rw1"],
		status: "completed",
		nodeCount: 1,
		edgeCount: 0,
		createdAt: now - 10_000,
		finishedAt: now - 2_000,
		nodeSummary: [{ id: "step", kind: "agent", state: "done", activations: 1, outputSummary: "All green" }],
	});
	appendWorkflowHistory(paths, {
		version: 3,
		id: "wf-boss-arch1",
		name: "Boss audit",
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 0,
		contributors: [],
		status: "completed",
		nodeCount: 1,
		edgeCount: 0,
		createdAt: now - 10_000,
		finishedAt: now - 1_000,
		nodeSummary: [{ id: "step", kind: "agent", state: "done", activations: 1 }],
	});

	const rmgrTool = createMemberGetWfTool((wfId, section, filter, format) =>
		readMemberTasksFromDisk(paths.root, "rmgr", "manager", wfId, 1, section, filter, undefined, format),
	);
	// Manager reads own archived workflow via Rack disk JSON -> succeeds with archived: true
	const ownArchRes = await rmgrTool.execute(
		"tc-mgr-json-arch-own",
		{ wfId: "wf-mgr-arch1", format: "json" },
		undefined,
		undefined,
		{} as never,
	);
	expect(ownArchRes.isError).toBeFalsy();
	const ownArchSnap = JSON.parse(ownArchRes.content[0]?.type === "text" ? ownArchRes.content[0].text : "") as GetWfJsonSnapshot;
	expect(ownArchSnap.section).toBe("single");
	expect(ownArchSnap.workflow).toMatchObject({
		id: "wf-mgr-arch1",
		status: "completed",
		archived: true,
	});

	// Host-side JSON for Manager matches Rack disk JSON
	const hostArchSnap = JSON.parse(
		rt.getWfText("rmgr", { wfId: "wf-mgr-arch1", format: "json" }),
	) as GetWfJsonSnapshot;
	expect(hostArchSnap.workflow).toMatchObject({
		id: "wf-mgr-arch1",
		status: "completed",
		archived: true,
	});

	// Manager cannot read Boss's archived workflow via Rack disk JSON
	const bossArchDenied = await rmgrTool.execute(
		"tc-mgr-json-arch-boss",
		{ wfId: "wf-boss-arch1", format: "json" },
		undefined,
		undefined,
		{} as never,
	);
	expect(bossArchDenied.isError).toBe(true);

	// Other department Manager and leaf worker cannot read rmgr's archived workflow via Rack disk JSON
	const qmgrTool = createMemberGetWfTool((wfId, section, filter, format) =>
		readMemberTasksFromDisk(paths.root, "qmgr", "manager", wfId, 1, section, filter, undefined, format),
	);
	const otherMgrDenied = await qmgrTool.execute(
		"tc-qmgr-json-arch",
		{ wfId: "wf-mgr-arch1", format: "json" },
		undefined,
		undefined,
		{} as never,
	);
	expect(otherMgrDenied.isError).toBe(true);

	const leafTool = createMemberGetWfTool((wfId, section, filter, format) =>
		readMemberTasksFromDisk(paths.root, "rw1", "worker", wfId, 1, section, filter, undefined, format),
	);
	const leafDenied = await leafTool.execute(
		"tc-leaf-json-arch",
		{ wfId: "wf-mgr-arch1", format: "json" },
		undefined,
		undefined,
		{} as never,
	);
	expect(leafDenied.isError).toBe(true);
});

it("reports pipeline wt settlement instead of a dept-* merge for composite workflows whose manager node runs inside wt/<wfId> (Host and Rack JSON)", async () => {
	const dir = freshGitRepo("get-wf-json-composite-mgr");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "e1", codename: "Nova", role: "explorer", department: "" },
		{ name: "mgr", codename: "Lead", role: "manager", department: "eng" },
		{ name: "ew1", codename: "Owen", role: "worker", department: "eng" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: "[REDACTED]",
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
	const gates: Array<(result: { status: "done" | "failed"; text: string }) => void> = [];
	rt.pool.runTask = async () =>
		await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
			gates.push(resolve);
		});

	expect(rt.ensureDepartmentWorktree("eng").ok).toBe(true);
	expect(rt.departmentWorktreeOf("eng")?.taskId).toBe("dept-eng");

	const created = await rt.createWf("boss", {
		nodes: {
			probe: { target: "e1", goal: "Survey workspace", readOnly: true },
			mgrStep: { target: "eng", goal: "Implement inside pipeline", writeScope: ["a.ts"] },
		},
		edges: ["probe -> mgrStep"],
	});
	expect(created.ok, created.message).toBe(true);
	const wfId = created.wfId!;

	const readHost = (): GetWfJsonSnapshot =>
		JSON.parse(rt.getWfText("boss", { wfId, format: "json", include: ["diff"] })) as GetWfJsonSnapshot;
	const readRack = (): GetWfJsonSnapshot =>
		JSON.parse(
			readMemberTasksFromDisk(paths.root, "boss", "manager", wfId, 1, undefined, undefined, undefined, "json", ["diff"]),
		) as GetWfJsonSnapshot;
	const deliverStep = async (memberName: string, taskId: string, summary: string, verdict?: "pass" | "fail"): Promise<void> => {
		const sender = rt.reload().members[memberName]!;
		const res = await rt.handleMemberRpc(memberName, {
			kind: "deliver",
			requestId: `req-${taskId}-${memberName}`,
			generation: sender.generation ?? 1,
			taskId,
			expectedVersion: 1,
			fields: normalizeDeliverableFields({ summary, ...(verdict ? { verdict } : {}) }),
			body: `### Summary\n${summary}`,
		});
		expect(res.ok, res.text).toBe(true);
	};

	try {
		// 1) Probe running: conditional settlement with no worktree yet; the pending manager step will run in wt/<wfId>.
		await waitFor(() => Boolean(readWorkflowLedger(paths).workflows[wfId]?.nodes.probe?.taskId), 5_000, "probe dispatched");
		await waitFor(() => gates.length >= 1, 5_000, "probe gate");
		const atProbe = readWorkflowLedger(paths).workflows[wfId]!;
		expect(atProbe.status).toBe("running");
		expect(atProbe.worktreeId).toBeUndefined();
		expect(atProbe.nodes.probe?.state).toBe("running");
		expect(atProbe.nodes.mgrStep?.state).toBe("waiting");

		for (const snap of [readHost(), readRack()]) {
			expect(snap.workflow?.status).toBe("running");
			expect(snap.workflow?.settlement).toMatchObject({
				automatic: false,
				readyToSettle: false,
				settlementMode: "conditional",
				mergeMode: "none",
			});
			expect(snap.workflow?.settlement?.mergeId).toBeUndefined();
		}

		// 2) Probe done -> manager step starts inside the shared pipeline worktree (wt/<wfId>), never `dept-*`.
		const probeTaskId = atProbe.nodes.probe!.taskId!;
		await deliverStep("e1", probeTaskId, "probe done", "pass");
		gates[0]!({ status: "done", text: "probe done" });
		await waitFor(() => Boolean(readWorkflowLedger(paths).workflows[wfId]?.nodes.mgrStep?.taskId), 5_000, "mgrStep dispatched");
		await waitFor(() => readWorkflowLedger(paths).workflows[wfId]?.worktreeId === wfId, 5_000, "pipeline worktree allocated");
		await waitFor(() => gates.length >= 2, 5_000, "mgr gate");
		const atMgr = readWorkflowLedger(paths).workflows[wfId]!;
		expect(atMgr.worktreeId).toBe(wfId);
		expect(atMgr.nodes.mgrStep?.state).toBe("running");

		for (const snap of [readHost(), readRack()]) {
			expect(snap.workflow?.settlement).toMatchObject({
				automatic: false,
				readyToSettle: false,
				settlementMode: "manual",
				mergeMode: "finish_wf",
			});
			expect(snap.workflow?.settlement?.mergeId).toBeUndefined();
		}

		// 3) Manager step completes -> awaiting settlement merges via finish_wf on wt/<wfId>, not worktree(dept-eng).
		const mgrTaskId = atMgr.nodes.mgrStep!.taskId!;
		await deliverStep("mgr", mgrTaskId, "manager done");
		gates[1]!({ status: "done", text: "manager done" });
		await waitFor(() => readWorkflowLedger(paths).workflows[wfId]?.status === "awaiting_settlement", 5_000, "awaiting settlement");
		for (const snap of [readHost(), readRack()]) {
			expect(snap.workflow?.settlement).toMatchObject({
				automatic: false,
				readyToSettle: true,
				settlementMode: "manual",
				mergeMode: "finish_wf",
				mergeTool: "finish_wf",
				mergeId: wfId,
				settleTool: "finish_wf",
				settleId: wfId,
			});
			expect(snap.workflow?.settlement?.mergeId).not.toBe("dept-eng");
		}
	} finally {
		for (const resolve of gates) resolve({ status: "done", text: "cleanup" });
	}
});

it('get_wf({ section: "templates" }) deduplicates topologies, prioritizes multi-node pipelines, flags stale targets, isolates dept scope across Host & Rack, and clones via fromWfId', async () => {
	const dir = freshGitRepo("get-wf-templates");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "alice", codename: "Ada", role: "worker", department: "" },
		{ name: "exp1", codename: "Lens", role: "explorer", department: "" },
		{ name: "mgr_eng", codename: "EngMgr", role: "manager", department: "eng" },
		{ name: "eng_w", codename: "EngW", role: "worker", department: "eng" },
		{ name: "eng_e", codename: "EngE", role: "explorer", department: "eng" },
		{ name: "mgr_ops", codename: "OpsMgr", role: "manager", department: "ops" },
		{ name: "ops_w", codename: "OpsW", role: "worker", department: "ops" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, idleCoalesceMs: 0 });
	trackRuntime(rt);

	const baseAt = Date.now() - 100_000;
	// 1) Two archived runs of the same 3-node loop topology (root Boss scope) -> should deduplicate with uses=2 & latest wfId
	const makeLoopHist = (id: string, finishedAt: number, name: string): GraphWorkflowHistoryRecord => ({
		version: 3,
		id,
		name,
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 0,
		contributors: ["alice"],
		status: "completed",
		nodeCount: 3,
		edgeCount: 3,
		createdAt: finishedAt - 5_000,
		finishedAt,
		nodeSummary: [
			{ id: "produce", kind: "agent", state: "done", activations: 1, assignedMember: "alice" },
			{ id: "check", kind: "run", state: "passed", activations: 1, verdict: "pass" },
			{ id: "evaluate", kind: "agent", state: "passed", activations: 1, assignedMember: "exp1", verdict: "pass" },
		],
		topology: {
			entryNodes: ["produce"],
			outputNodes: ["evaluate"],
			nodes: {
				produce: { target: "alice", goal: "Implement change" },
				check: { run: ["echo ok"] },
				evaluate: { target: "exp1", goal: "Independent verify", readOnly: true, independent: true },
			},
			edges: [
				{ from: "produce", to: "check", when: "always", back: false },
				{ from: "check", to: "evaluate", when: "pass", back: false },
				{ from: "evaluate", to: "produce", when: "fail", back: true, max: 2 },
			],
		},
	});
	appendWorkflowHistory(paths, makeLoopHist("wf-loop-old", baseAt + 1_000, "First loop run"));
	appendWorkflowHistory(paths, makeLoopHist("wf-loop-new", baseAt + 5_000, "Second loop run"));

	// 2) Archived 4-node parallel-join topology with stale temporary member + missing pool -> rebindNeeded flagged
	appendWorkflowHistory(paths, {
		version: 3,
		id: "wf-join-stale",
		name: "Parallel audit",
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 0,
		contributors: [],
		status: "completed",
		nodeCount: 4,
		edgeCount: 3,
		createdAt: baseAt + 2_000,
		finishedAt: baseAt + 4_000,
		nodeSummary: [
			{ id: "a", kind: "agent", state: "done", activations: 1 },
			{ id: "b", kind: "agent", state: "done", activations: 1 },
			{ id: "collect", kind: "join", state: "passed", activations: 1 },
			{ id: "review", kind: "agent", state: "passed", activations: 1 },
		],
		topology: {
			entryNodes: ["a", "b"],
			outputNodes: ["review"],
			nodes: {
				a: { target: "tmp_gone", goal: "Audit A", readOnly: true },
				b: { target: "pool:gone_pool", goal: "Audit B", readOnly: true },
				collect: { join: "all" },
				review: { target: "exp1", goal: "Synthesize", readOnly: true },
			},
			edges: [
				{ from: "a", to: "collect", when: "pass", back: false },
				{ from: "b", to: "collect", when: "pass", back: false },
				{ from: "collect", to: "review", when: "pass", back: false },
			],
		},
	});

	// 3) Archived 1-node shortcut (newer timestamp than multi-node, yet multi-node MUST rank first!)
	appendWorkflowHistory(paths, {
		version: 3,
		id: "wf-single-latest",
		name: "Quick fix",
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 0,
		contributors: ["alice"],
		status: "completed",
		nodeCount: 1,
		edgeCount: 0,
		createdAt: baseAt + 9_000,
		finishedAt: baseAt + 10_000,
		nodeSummary: [{ id: "step", kind: "agent", state: "done", activations: 1, assignedMember: "alice" }],
		topology: {
			entryNodes: ["step"],
			outputNodes: ["step"],
			nodes: { step: { target: "alice", goal: "Small tweak" } },
			edges: [],
		},
	});

	// 4) Department-scoped archived templates: one in `eng`, one in `ops` (isolation check)
	appendWorkflowHistory(paths, {
		version: 3,
		id: "wf-eng-pipe",
		name: "Eng pipeline",
		owner: "mgr_eng",
		ownerDepartment: "eng",
		round: 1,
		reworkCount: 0,
		contributors: ["eng_w"],
		status: "completed",
		nodeCount: 2,
		edgeCount: 1,
		createdAt: baseAt + 6_000,
		finishedAt: baseAt + 7_000,
		nodeSummary: [
			{ id: "build", kind: "agent", state: "done", activations: 1, assignedMember: "eng_w" },
			{ id: "verify", kind: "agent", state: "passed", activations: 1, assignedMember: "eng_e" },
		],
		topology: {
			entryNodes: ["build"],
			outputNodes: ["verify"],
			nodes: {
				build: { target: "eng_w", goal: "Build eng patch" },
				verify: { target: "eng_e", goal: "Verify eng patch", readOnly: true },
			},
			edges: [{ from: "build", to: "verify", when: "always", back: false }],
		},
	});
	appendWorkflowHistory(paths, {
		version: 3,
		id: "wf-ops-pipe",
		name: "Ops secret pipeline",
		owner: "mgr_ops",
		ownerDepartment: "ops",
		round: 1,
		reworkCount: 0,
		contributors: ["ops_w"],
		status: "completed",
		nodeCount: 2,
		edgeCount: 1,
		createdAt: baseAt + 8_000,
		finishedAt: baseAt + 9_000,
		nodeSummary: [{ id: "run_ops", kind: "agent", state: "done", activations: 1, assignedMember: "ops_w" }],
		topology: {
			entryNodes: ["run_ops"],
			outputNodes: ["gate_ops"],
			nodes: {
				run_ops: { target: "ops_w", goal: "Ops job" },
				gate_ops: { run: ["echo ops"] },
			},
			edges: [{ from: "run_ops", to: "gate_ops", when: "always", back: false }],
		},
	});

	// Boss JSON view: multi-node prioritized over newer single-node, loop deduped (uses=2 -> wf-loop-new), stale targets flagged
	const bossJson = JSON.parse(
		rt.getWfText("boss", { section: "templates", format: "json" }),
	) as GetWfJsonSnapshot;
	expect(bossJson.section).toBe("templates");
	const tpls = bossJson.templates ?? [];
	expect(tpls.length).toBe(5);
	// First 4 are multi-node (newest first), last is the 1-node shortcut despite having the newest timestamp!
	expect(tpls.slice(0, 4).every((t) => t.nodeCount > 1)).toBe(true);
	expect(tpls[4]!.wfId).toBe("wf-single-latest");
	expect(tpls[4]!.overrideMode).toBe("top_level_or_nodes");
	expect(tpls[4]!.soleEntryAgent).toBe("step");

	const loopTpl = tpls.find((t) => t.wfId === "wf-loop-new")!;
	expect(loopTpl).toBeDefined();
	expect(loopTpl.uses).toBe(2);
	expect(loopTpl.nodeCount).toBe(3);
	expect(loopTpl.edgeCount).toBe(3);
	expect(loopTpl.loopCount).toBe(1);
	expect(loopTpl.rebindNeeded).toBeUndefined();
	expect(loopTpl.flow).toContain("produce(alice)");
	expect(loopTpl.flow).toContain("check(run)");
	expect(loopTpl.flow).toContain("evaluate(exp1)");
	expect(loopTpl.flow).toContain("loop:");

	const joinTpl = tpls.find((t) => t.wfId === "wf-join-stale")!;
	expect(joinTpl).toBeDefined();
	expect(joinTpl.joinCount).toBe(1);
	expect(joinTpl.overrideMode).toBe("nodes");
	expect(joinTpl.rebindNeeded).toEqual([
		{ nodeId: "a", target: "tmp_gone", reason: "member_missing" },
		{ nodeId: "b", target: "pool:gone_pool", reason: "pool_missing" },
	]);

	// Boss text view renders compact readable summary with rebind & override guidance
	const bossText = rt.getWfText("boss", { section: "templates" });
	expect(bossText).toContain("[WORKFLOW TEMPLATES]");
	expect(bossText).toContain("wf-loop-new");
	expect(bossText).toContain("used 2×");
	expect(bossText).toContain("1 loop");
	expect(bossText).toContain("rebind: a (tmp_gone: member_missing), b (pool:gone_pool: pool_missing)");

	// Host & Rack Manager scope isolation: `mgr_eng` sees ONLY `wf-eng-pipe` (never root or `ops`)!
	const hostEngJson = JSON.parse(
		rt.getWfText("mgr_eng", { section: "templates", format: "json" }),
	) as GetWfJsonSnapshot;
	const rackEngJson = JSON.parse(
		readMemberTasksFromDisk(
			paths.root,
			"mgr_eng",
			"manager",
			undefined,
			undefined,
			"templates",
			undefined,
			undefined,
			"json",
		),
	) as GetWfJsonSnapshot;
	expect(hostEngJson.templates?.map((t) => t.wfId)).toEqual(["wf-eng-pipe"]);
	expect(rackEngJson.templates?.map((t) => t.wfId)).toEqual(["wf-eng-pipe"]);
	expect(rackEngJson.templates?.[0]?.rebindNeeded).toBeUndefined();

	const rackEngText = readMemberTasksFromDisk(
		paths.root,
		"mgr_eng",
		"manager",
		undefined,
		undefined,
		"templates",
	);
	expect(rackEngText).toContain("wf-eng-pipe");
	expect(rackEngText).not.toContain("wf-ops-pipe");
	expect(rackEngText).not.toContain("wf-loop-new");

	// Tight maxChars budget degrades cleanly to valid JSON
	const tight = JSON.parse(
		rt.getWfText("boss", { section: "templates", format: "json", maxChars: 420 }),
	) as GetWfJsonSnapshot;
	expect(tight.section).toBe("templates");
	expect(tight.truncated).toBe(true);

	// Direct round-trip: discovered wfId clones cleanly via `create_wf({ fromWfId, preview: true })`
	const clonedPreview = await rt.createWf("boss", {
		fromWfId: loopTpl.wfId,
		nodes: { produce: { goal: "New cloned task" } },
		preview: true,
	});
	expect(clonedPreview.ok, clonedPreview.message).toBe(true);
	expect(clonedPreview.message).toContain("produce");
	expect(clonedPreview.message).toContain("evaluate");

	// Boss viewing `wf-eng-pipe` (whose targets `eng_w`/`eng_e` sit behind `mgr_eng`) must flag `direct_chain_gated`
	// rather than claiming `targets: ok`, matching `create_wf`'s real direct-command gate!
	const bossEngTpl = tpls.find((t) => t.wfId === "wf-eng-pipe")!;
	expect(bossEngTpl.rebindNeeded).toEqual([
		{ nodeId: "build", target: "eng_w", reason: "direct_chain_gated" },
		{ nodeId: "verify", target: "eng_e", reason: "direct_chain_gated" },
	]);
});

it('get_wf({ section: "templates" }) distinguishes loop budgets (max=1 vs max=5) and edge failure modes (failFast vs drain)', () => {
	const dir = freshGitRepo("get-wf-templates-semantics");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "alice", codename: "Ada", role: "worker", department: "" },
		{ name: "exp1", codename: "Lens", role: "explorer", department: "" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, idleCoalesceMs: 0 });
	trackRuntime(rt);
	const baseAt = Date.now() - 50_000;

	const addVariant = (
		id: string,
		finishedAt: number,
		edgeOpts: { max: number; failFast?: boolean; drain?: boolean },
	) => {
		appendWorkflowHistory(paths, {
			version: 3,
			id,
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: ["alice"],
			status: "completed",
			nodeCount: 2,
			edgeCount: 2,
			createdAt: finishedAt - 2_000,
			finishedAt,
			nodeSummary: [
				{ id: "a", kind: "agent", state: "done", activations: 1 },
				{ id: "b", kind: "agent", state: "passed", activations: 1, verdict: "pass" },
			],
			topology: {
				entryNodes: ["a"],
				outputNodes: ["b"],
				nodes: {
					a: { target: "alice", goal: "Do work" },
					b: { target: "exp1", goal: "Check work", readOnly: true },
				},
				edges: [
					{ from: "a", to: "b", when: "always", back: false },
					{ from: "b", to: "a", when: "fail", back: true, ...edgeOpts },
				],
			},
		});
	};

	addVariant("wf-max1", baseAt + 1_000, { max: 1 });
	addVariant("wf-max5", baseAt + 2_000, { max: 5 });
	addVariant("wf-max5-ff", baseAt + 3_000, { max: 5, failFast: true });
	addVariant("wf-max5-drain", baseAt + 4_000, { max: 5, drain: true });

	const json = JSON.parse(
		rt.getWfText("boss", { section: "templates", format: "json" }),
	) as GetWfJsonSnapshot;
	const ids = (json.templates ?? []).map((t) => t.wfId);
	expect(ids).toEqual(["wf-max5-drain", "wf-max5-ff", "wf-max5", "wf-max1"]);
	expect(json.templates?.find((t) => t.wfId === "wf-max1")?.flow).toContain("max=1");
	expect(json.templates?.find((t) => t.wfId === "wf-max5-ff")?.flow).toContain("max=5,failFast");
	expect(json.templates?.find((t) => t.wfId === "wf-max5-drain")?.flow).toContain("max=5,drain");
});

it("shared target-policy SSOT agrees identically across Host and Rack for nested sub-dept gates, vacant backstops, and pools", async () => {
	const dir = freshGitRepo("target-policy-ssot");
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m_eng", codename: "EngLead", role: "manager", department: "eng" },
		{ name: "m_sub", codename: "SubLead", role: "manager", department: "sub", parentDepartment: "eng" },
		{ name: "w_sub", codename: "SubW", role: "worker", department: "sub" },
	]);
	// Ensure nested parent link is persisted on the team fixture.
	const subDept = team.departments.find((d) => d.name === "sub");
	if (subDept) subDept.parent = "eng";
	saveTeam(paths, team);

	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, idleCoalesceMs: 0 });
	trackRuntime(rt);

	// Workflow historically owned by `m_eng` before `w_sub` moved under sitting sub-manager `m_sub`:
	// visible to `m_eng`, yet `m_eng` is now direct-chain gated from skipping `m_sub`!
	appendWorkflowHistory(paths, {
		version: 3,
		id: "wf-eng-legacy-sub",
		owner: "m_eng",
		ownerDepartment: "eng",
		round: 1,
		reworkCount: 0,
		contributors: ["w_sub"],
		status: "completed",
		nodeCount: 2,
		edgeCount: 1,
		createdAt: Date.now() - 6_000,
		finishedAt: Date.now() - 2_000,
		nodeSummary: [
			{ id: "work", kind: "agent", state: "done", activations: 1, assignedMember: "w_sub" },
			{ id: "gate", kind: "run", state: "passed", activations: 1, verdict: "pass" },
		],
		topology: {
			entryNodes: ["work"],
			outputNodes: ["gate"],
			nodes: {
				work: { target: "w_sub", goal: "Sub task" },
				gate: { run: ["echo ok"] },
			},
			edges: [{ from: "work", to: "gate", when: "always", back: false }],
		},
	});
	// Sub-department workflow owned by `m_sub` on `w_sub`: `m_sub` has direct authority (`targets: ok`),
	// while Boss sees `w_sub` as `direct_chain_gated`.
	appendWorkflowHistory(paths, {
		version: 3,
		id: "wf-sub-step",
		owner: "m_sub",
		ownerDepartment: "sub",
		round: 1,
		reworkCount: 0,
		contributors: ["w_sub"],
		status: "completed",
		nodeCount: 2,
		edgeCount: 1,
		createdAt: Date.now() - 5_000,
		finishedAt: Date.now() - 1_000,
		nodeSummary: [
			{ id: "work", kind: "agent", state: "done", activations: 1, assignedMember: "w_sub" },
			{ id: "gate", kind: "run", state: "passed", activations: 1, verdict: "pass" },
		],
		topology: {
			entryNodes: ["work"],
			outputNodes: ["gate"],
			nodes: {
				work: { target: "w_sub", goal: "Sub task" },
				gate: { run: ["echo ok"] },
			},
			edges: [{ from: "work", to: "gate", when: "always", back: false }],
		},
	});

	// Host and Rack views for `m_eng` agree identically: `w_sub` is `direct_chain_gated` behind `m_sub`.
	const hostEng = JSON.parse(rt.getWfText("m_eng", { section: "templates", format: "json" })) as GetWfJsonSnapshot;
	const rackEng = JSON.parse(
		readMemberTasksFromDisk(paths.root, "m_eng", "manager", undefined, undefined, "templates", undefined, undefined, "json"),
	) as GetWfJsonSnapshot;
	expect(hostEng.templates).toEqual(rackEng.templates);
	expect(hostEng.templates?.map((t) => t.wfId)).toEqual(["wf-eng-legacy-sub"]);
	expect(hostEng.templates?.[0]?.rebindNeeded).toEqual([
		{ nodeId: "work", target: "w_sub", reason: "direct_chain_gated" },
	]);

	// And `m_sub` (sitting manager of `sub`) sees `targets: ok` identically on Host and Rack.
	const hostSub = JSON.parse(rt.getWfText("m_sub", { section: "templates", format: "json" })) as GetWfJsonSnapshot;
	const rackSub = JSON.parse(
		readMemberTasksFromDisk(paths.root, "m_sub", "manager", undefined, undefined, "templates", undefined, undefined, "json"),
	) as GetWfJsonSnapshot;
	expect(hostSub.templates).toEqual(rackSub.templates);
	expect(hostSub.templates?.map((t) => t.wfId)).toEqual(["wf-sub-step"]);
	expect(hostSub.templates?.[0]?.rebindNeeded).toBeUndefined();
});
