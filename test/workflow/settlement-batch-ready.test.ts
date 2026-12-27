import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { bossWorktreeParametersSchema } from "../../src/tools/boss/worktree.js";
import {
	bossCreateWfParametersSchema,
	bossFinishWfParametersSchema,
	bossUpdateWfParametersSchema,
} from "../../src/tools/wf-schema.js";
import { computeWorktreeContentDigest, computeWorktreeContentFingerprint } from "../../src/workflow/acceptance-runner.js";
import { normalizeDeliverableFields } from "../../src/workflow/deliverable.js";
import {
	formatBlockedCard,
	formatCompletedOrSettlementCard,
} from "../../src/workflow/graph/context.js";
import {
	computeWorkflowContentDigest,
	evaluateNodeContentFreshness,
	recordWorkflowContentRevision,
	type GraphWorkflowRecord,
} from "../../src/workflow/graph-model.js";
import { renderWorkflowGraph } from "../../src/workflow/graph-render.js";
import { readWorkflowLedger } from "../../src/workflow/graph-store.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import type { RuntimeHost } from "../../src/workflow/runtime-types.js";
import { renderAwaitingSettlementWorkflowsBlock } from "../../src/workflow/settlement-summary.js";
import { readTaskVerification, recordTaskVerification } from "../../src/workflow/verification-store.js";
import {
	describeWorkflowSettlementMechanics,
	serializeLiveWorkflowForJson,
} from "../../src/workflow/wf-snapshot.js";
import { freshTemplateRepo } from "../helpers/fixture.ts";

async function waitFor(pred: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (pred()) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

const tempDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(async () => {
	while (runtimes.length) {
		try {
			await runtimes.pop()!.stop();
		} catch {
			// Best-effort cleanup.
		}
	}
	while (tempDirs.length) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function initGitRepo(): string {
	const dir = freshTemplateRepo("settlement-ready", { branch: "master", files: { "a.ts": "export const a = 1;\n", "b.ts": "export const b = 1;\n", "shared.ts": "export const shared = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
	tempDirs.push(dir);
	return dir;
}

function makeWorkflowRecord(overrides: Partial<GraphWorkflowRecord> & { id: string }): GraphWorkflowRecord {
	const now = Date.now();
	return {
		version: 3,
		owner: "boss",
		ownerDepartment: "",
		round: 1,
		reworkCount: 0,
		status: "awaiting_settlement",
		nodeOrder: ["work"],
		entryNodes: ["work"],
		outputNodes: ["work"],
		contributors: ["yan"],
		nodes: {
			work: {
				id: "work",
				kind: "agent",
				state: "done",
				pipe: "summary",
				target: "yan",
				assignedMember: "yan",
				activations: 1,
				outputSummary: "Done work",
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
		...overrides,
	};
}

describe("batch settlement dossier rendering (get_wf ready/decisions)", () => {
	it("separates runtime checks (fresh vs stale vs failed) from self-reported checks, surfaces evals, base drift, and sibling overlaps", () => {
		const now = 1_700_000_000_000;
		const wf1 = makeWorkflowRecord({
			id: "wf-001",
			name: "Fix cost report",
			contributors: ["yan"],
			nodeOrder: ["work", "gate", "rev"],
			outputNodes: ["work", "rev"],
			nodes: {
				work: {
					id: "work",
					kind: "agent",
					state: "done",
					pipe: "summary",
					target: "yan",
					assignedMember: "yan",
					activations: 1,
					outputSummary: "Aligned cost columns by display width",
					outputPath: "/repo/.pi/steward/teams/default/members/worker-yan/deliverables/t-1.v1.md",
					selfVerifySummary: "✓ pnpm vitest run cost.test.ts (12 passed)",
					updatedAt: now,
				},
				gate: {
					id: "gate",
					kind: "run",
					state: "passed",
					pipe: "summary",
					run: ["pnpm vitest run test/cost.test.ts"],
					activations: 1,
					gateResults: [
						{
							command: "pnpm vitest run test/cost.test.ts",
							ok: true,
							durationMs: 1200,
							summary: [{ name: "vitest", status: "12 passed" }],
						},
					],
					updatedAt: now,
				},
				rev: {
					id: "rev",
					kind: "agent",
					state: "passed",
					pipe: "summary",
					target: "r1",
					assignedMember: "r1",
					readOnly: true,
					verdict: "pass",
					activations: 1,
					outputSummary: "Looks clean",
					updatedAt: now,
				},
			},
		});

		const wf2 = makeWorkflowRecord({
			id: "wf-002",
			name: "Fix pool queue",
			round: 2,
			reworkCount: 1,
			contributors: ["kai"],
			nodes: {
				work: {
					id: "work",
					kind: "agent",
					state: "done",
					pipe: "summary",
					target: "kai",
					assignedMember: "kai",
					activations: 1,
					outputSummary: "Re-drain waiting pool on member leave",
					selfVerifySummary: "✓ pnpm vitest run pool.test.ts (18 passed)",
					risksCount: 2,
					updatedAt: now,
				},
			},
		});

		const wf3 = makeWorkflowRecord({
			id: "wf-003",
			name: "Fix workflow parser",
			contributors: ["chen"],
			nodeOrder: ["work", "rev"],
			nodes: {
				work: {
					id: "work",
					kind: "agent",
					state: "done",
					pipe: "summary",
					target: "chen",
					assignedMember: "chen",
					activations: 1,
					outputSummary: "Reject ignored run fields",
					updatedAt: now,
				},
				rev: {
					id: "rev",
					kind: "agent",
					state: "running",
					pipe: "summary",
					target: "r1",
					readOnly: true,
					activations: 1,
					updatedAt: now,
				},
			},
		});

		const text = renderAwaitingSettlementWorkflowsBlock([
			{
				wf: wf1,
				projectRoot: "/repo",
				diff: { files: 3, added: 42, deleted: 5, touchedFiles: ["src/metrics.ts", "test/cost.test.ts", "README.md"] },
				drift: { aheadCommits: 0, diverged: false, overlappingFiles: [] },
				verificationEntries: [
					{
						command: "pnpm vitest run test/cost.test.ts",
						normalizedCommand: "pnpm vitest run test/cost.test.ts",
						relCwd: ".",
						fingerprint: "fp-live-1",
						ok: true,
						exitCode: 0,
						durationMs: 1200,
						source: "worker",
						summary: [{ name: "vitest", status: "12 passed" }],
						at: now,
					},
				],
				liveFingerprint: "fp-live-1",
			},
			{
				wf: wf2,
				projectRoot: "/repo",
				diff: { files: 4, added: 83, deleted: 9, touchedFiles: ["README.md", "src/pool.ts", "test/pool.test.ts", "docs/DESIGN.md"] },
				drift: { aheadCommits: 2, diverged: false, overlappingFiles: ["README.md"] },
				verificationEntries: [
					{
						command: "pnpm vitest run test/pool.test.ts",
						normalizedCommand: "pnpm vitest run test/pool.test.ts",
						relCwd: ".",
						fingerprint: "fp-old-before-edit",
						ok: true,
						exitCode: 0,
						durationMs: 900,
						source: "worker",
						at: now - 5_000,
					},
				],
				liveFingerprint: "fp-live-2",
			},
			{
				wf: wf3,
				projectRoot: "/repo",
				diff: { files: 2, added: 21, deleted: 3, touchedFiles: ["src/graph-model.ts", "test/graph.test.ts"] },
				drift: { aheadCommits: 1, diverged: false, overlappingFiles: [], summary: "+1 commit on master (no overlap)" },
				verificationEntries: [
					{
						command: "pnpm vitest run test/graph.test.ts",
						normalizedCommand: "pnpm vitest run test/graph.test.ts",
						relCwd: ".",
						fingerprint: "fp-live-3",
						ok: false,
						exitCode: 1,
						durationMs: 800,
						source: "bg",
						summary: [{ name: "vitest", status: "1 failed" }],
						at: now,
					},
				],
				liveFingerprint: "fp-live-3",
			},
		]).join("\n");

		expect(text).toContain("AWAITING SETTLEMENT (3)");
		expect(text, "must stay neutral and not imply every awaiting output should be merged").not.toContain("MERGE READY");
		expect(text, "must not auto-suggest merge: true across mixed/competing outputs").not.toContain("merge: true");
		// wf-001: observed run gate pass (deduped against identical ledger command), self-reported separate, eval [reported], clean drift, sibling overlap [derived] with wf-002
		expect(text).toContain("wf-001 · Fix cost report");
		expect(text).toContain("Output: 3 files +42/-5 (src/metrics.ts, test/cost.test.ts, README.md)");
		expect(text).toContain("Observed: ✓ vitest: 12 passed [run] · Reported: ✓ pnpm vitest run cost.test.ts (12 passed)");
		expect(text).toContain("Evaluation [reported]: pass (r1) · Base drift: clean · Sibling overlap [derived]: wf-002 (README.md)");
		expect(text).toContain("Summary: Looks clean");

		// wf-002: stale observed check must NOT look like a live pass; self-report stays distinct; risks count surfaced; base + sibling overlap surfaced
		expect(text).toContain("wf-002 · Fix pool queue (r2)");
		expect(text).toContain("Output: 4 files +83/-9 (README.md, src/pool.ts, test/pool.test.ts, +1)");
		expect(text).toContain("Observed: stale (1 prior run) · Reported: ✓ pnpm vitest run pool.test.ts (18 passed)");
		expect(text).toContain("Evaluation: none · Base drift: OVERLAP (README.md) · Sibling overlap [derived]: wf-001 (README.md)");
		expect(text).toContain("Summary: Re-drain waiting pool on member leave (2 risks)");

		// wf-003: failed observed bg check surfaced clearly; self-report none; eval pending
		expect(text).toContain("Observed: ✗ vitest: 1 failed [bg] · Reported: none");
		expect(text).toContain("Evaluation: pending (rev) · Base drift: +1 commit on master (no overlap)");

		// wf with expected worktreeId whose diff could not be observed surfaces explicit `unknown` instead of silently hiding Output
		const unreadableWf = makeWorkflowRecord({ id: "wf-unreadable", worktreeId: "wf-unreadable" });
		const unreadableText = renderAwaitingSettlementWorkflowsBlock([{ wf: unreadableWf }]).join("\n");
		expect(unreadableText).toContain("Output: unknown (worktree unreadable)");
	});

	it("E2E: Boss get_wf({ section: 'ready' }) and Manager disk ready view surface runtime vs self-reported verification, stale invalidation, eval, drift, and sibling overlap", async () => {
		const dir = initGitRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Yan", role: "worker", department: "" },
			{ name: "w2", codename: "Kai", role: "worker", department: "" },
			{ name: "r1", codename: "Rev", role: "reviewer", department: "" },
		]);
		saveTeam(paths, team);

		const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string }) => void>();
		const rt = new StewardRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		runtimes.push(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => {};
		rt.pool.setMemberWriteScope = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		rt.pool.runTask = async (member: string) =>
			await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
				gates.set(member, resolve);
			});

		const deliver = async (
			memberName: string,
			taskId: string,
			fields: {
				summary: string;
				verdict?: "pass" | "fail";
				verification?: Array<{ name: string; result: "passed" | "failed" | "skipped"; detail?: string }>;
				risks?: string[];
			},
		) => {
			const sender = rt.reload().members[memberName]!;
			const res = await rt.handleMemberRpc(memberName, {
				kind: "deliver",
				requestId: `req-${taskId}-${memberName}`,
				generation: sender.generation ?? 1,
				taskId,
				expectedVersion: 1,
				fields: normalizeDeliverableFields(fields),
				body: `### Summary\n${fields.summary}`,
			});
			expect(res.ok, res.text).toBe(true);
			const done = gates.get(memberName);
			if (done) {
				gates.delete(memberName);
				done({ status: "done", text: fields.summary });
			}
		};

		// Launch 2 parallel workflows in one call:
		// 1) fixA -> revA (touches shared.ts + a.ts; has runtime verification pass + self-report + reviewer pass + 1 risk)
		// 2) fixB (touches shared.ts + b.ts; self-report ONLY, no runtime verification)
		const created = await rt.createWf("boss", {
			nodes: {
				fixA: { target: "w1", title: "Fix A", goal: "Update a.ts and shared.ts", writeScope: ["a.ts", "shared.ts"] },
				revA: { target: "r1", goal: "Verify Fix A" },
				fixB: { target: "w2", title: "Fix B", goal: "Update b.ts and shared.ts", writeScope: ["b.ts", "shared.ts"] },
			},
			edges: ["fixA -> revA"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfIds = created.wfIds!;
		expect(wfIds).toHaveLength(2);
		const ledger0 = readWorkflowLedger(paths).workflows;
		const wfAId = wfIds.find((id) => Boolean(ledger0[id]?.nodes.fixA))!;
		const wfBId = wfIds.find((id) => Boolean(ledger0[id]?.nodes.fixB))!;

		await waitFor(() => gates.has("w1") && gates.has("w2"), 10_000, "both workers running");

		const wtA = rt.worktreeOf(wfAId)!.path;
		const wtB = rt.worktreeOf(wfBId)!.path;
		writeFileSync(join(wtA, "a.ts"), "export const a = 10;\n");
		writeFileSync(join(wtA, "shared.ts"), "export const shared = 10;\n");
		writeFileSync(join(wtB, "b.ts"), "export const b = 20;\n");
		writeFileSync(join(wtB, "shared.ts"), "export const shared = 20;\n");

		const fixATaskId = readWorkflowLedger(paths).workflows[wfAId]!.nodes.fixA!.taskId!;
		const fixBTaskId = readWorkflowLedger(paths).workflows[wfBId]!.nodes.fixB!.taskId!;

		await deliver("w1", fixATaskId, {
			summary: "Updated a.ts and shared.ts",
			verification: [{ name: "pnpm vitest run a.test.ts", result: "passed", detail: "4 passed" }],
			risks: ["Check shared.ts conflict before batch merge"],
		});
		await deliver("w2", fixBTaskId, {
			summary: "Updated b.ts and shared.ts",
			verification: [{ name: "pnpm vitest run b.test.ts", result: "passed", detail: "3 passed" }],
		});

		// Record a genuine runtime verification pass on wfA's exact post-checkpoint worktree fingerprint.
		await waitFor(() => gates.has("r1"), 10_000, "revA running");
		const fpA = computeWorktreeContentFingerprint(wtA);
		expect(fpA).toBeTruthy();
		recordTaskVerification(paths, wfAId, {
			command: "pnpm vitest run a.test.ts",
			relCwd: ".",
			fingerprint: fpA!,
			ok: true,
			exitCode: 0,
			durationMs: 420,
			source: "worker",
			actor: "w1",
			summary: [{ name: "vitest", status: "4 passed" }],
			at: Date.now(),
		});

		const revATaskId = readWorkflowLedger(paths).workflows[wfAId]!.nodes.revA!.taskId!;
		await deliver("r1", revATaskId, { summary: "Verified Fix A cleanly", verdict: "pass" });

		await waitFor(
			() =>
				readWorkflowLedger(paths).workflows[wfAId]?.status === "awaiting_settlement" &&
				readWorkflowLedger(paths).workflows[wfBId]?.status === "awaiting_settlement",
			10_000,
			"both workflows awaiting settlement",
		);

		// Advance base branch touching b.ts so wfB shows Base drift: OVERLAP (b.ts).
		writeFileSync(join(dir, "b.ts"), "export const b = 999;\n");
		execFileSync("git", ["add", "b.ts"], { cwd: dir });
		execFileSync("git", ["commit", "-q", "-m", "main touches b.ts"], { cwd: dir });

		const ready = rt.getWfText("boss", { section: "ready" });
		expect(ready).toContain("[READY]");
		expect(ready).toContain("AWAITING SETTLEMENT (2)");
		expect(ready).not.toContain("MERGE READY");
		expect(ready).not.toContain("merge: true");
		// wfA: fresh observed check + separate self-report + eval [reported] pass + risk count + sibling overlap [derived] on shared.ts
		expect(ready).toContain(`${wfAId} · Fix A`);
		expect(ready).toContain("Writers: Yan(w1)");
		expect(ready).toContain(
			"Observed: ✓ review: Verified Fix A cleanly [reviewer] · ✓ vitest: 4 passed [worker] · Reported: ✓ pnpm vitest run a.test.ts (4 passed)",
		);
		expect(ready).toContain("Evaluation [reported]: pass (Rev(r1))");
		expect(ready).toContain(`Sibling overlap [derived]: ${wfBId} (shared.ts)`);
		expect(ready).toContain("(1 risk)");
		// wfB: NO observed check (clearly distinguished from member self-report!), eval none, base drift overlap on b.ts
		expect(ready).toContain(`${wfBId} · Fix B`);
		expect(ready).toContain("Writers: Kai(w2)");
		expect(ready).toContain("Observed: none · Reported: ✓ pnpm vitest run b.test.ts (3 passed)");
		expect(ready).toContain("Evaluation: none · Base drift: OVERLAP (b.ts)");
		expect(ready).toContain(`Sibling overlap [derived]: ${wfAId} (shared.ts)`);

		// Mutate wtA after the recorded runtime verification -> must flip from fresh PASS to STALE!
		writeFileSync(join(wtA, "a.ts"), "export const a = 11;\n");
		const staleReady = rt.getWfText("boss", { section: "ready" });
		expect(staleReady).toContain("Observed: stale (2 prior runs) · Reported: ✓ pnpm vitest run a.test.ts (4 passed)");

		// Manager-side disk reader (`readMemberTasksFromDisk`) uses the same shared dossier format when a manager owns workflows.
		const diskView = readMemberTasksFromDisk(paths.root, "boss", "manager", undefined, 1, "ready");
		expect(diskView).toContain("AWAITING SETTLEMENT (2)");
		expect(diskView).not.toContain("MERGE READY");
		expect(diskView).not.toContain("merge: true");
		expect(diskView).toContain("Observed: stale (2 prior runs) · Reported: ✓ pnpm vitest run a.test.ts (4 passed)");
		expect(diskView).toContain("Observed: none · Reported: ✓ pnpm vitest run b.test.ts (3 passed)");
	});

	it("E2E: stamps c1->c2 revisions across write -> check({run}) + eval -> polish, marks stale checks/evals across Host/Rack views, rebinds worker self-test across checkpoint, and appends stale audit note on finish_wf(merge: true)", async () => {
		const dir = initGitRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Yan", role: "worker", department: "" },
			{ name: "r1", codename: "Rev", role: "reviewer", department: "" },
		]);
		saveTeam(paths, team);

		const gates = new Map<string, (v: { status: "done" | "failed"; text: string }) => void>();
		const rt = new StewardRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		runtimes.push(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.releaseMemberDir = async () => {};
		rt.pool.setMemberWriteScope = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		rt.pool.runTask = async (member: string) =>
			await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
				gates.set(member, resolve);
			});

		const deliver = async (
			memberName: string,
			taskId: string,
			fields: { summary: string; verdict?: "pass" | "fail" },
		) => {
			const sender = rt.reload().members[memberName]!;
			const res = await rt.handleMemberRpc(memberName, {
				kind: "deliver",
				requestId: `req-${taskId}-${memberName}`,
				generation: sender.generation ?? 1,
				taskId,
				expectedVersion: 1,
				fields: normalizeDeliverableFields(fields),
				body: `## Summary\n${fields.summary}\n`,
			});
			expect(res.ok, res.text).toBe(true);
			const done = gates.get(memberName);
			if (done) {
				gates.delete(memberName);
				done({ status: "done", text: fields.summary });
			}
		};

		// Graph: write -> check ({ run }) -> eval (readOnly) -> polish (write)
		// `check` and `eval` both pass at c1; then `polish` modifies a file advancing content to c2!
		const created = await rt.createWf("boss", {
			name: "Content revision tracking",
			nodes: {
				write: { target: "w1", goal: "Initial implementation" },
				check: { run: ["node -e 'process.exit(0)'"] },
				eval: { target: "r1", goal: "Evaluate c1", readOnly: true },
				polish: { target: "w1", goal: "Post-eval polish edit" },
			},
			edges: ["write -> check", "check -> eval (pass)", "eval -> polish (pass)"],
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfIds?.[0]!;

		await waitFor(() => Boolean(readWorkflowLedger(paths).workflows[wfId]?.nodes.write?.taskId), 5_000, "write dispatched");
		const wtPath = rt.worktreeOf(wfId)!.path;
		const writeTaskId = readWorkflowLedger(paths).workflows[wfId]!.nodes.write!.taskId!;

		// Worker edits a.ts, runs a host-observed check BEFORE deliver (dirty working tree!),
		// then delivers WITHOUT further edits -> checkpoint rebind MUST preserve freshness!
		writeFileSync(join(wtPath, "a.ts"), "export const a = 100;\n");
		const preFp = computeWorktreeContentFingerprint(wtPath)!;
		const preDigest = computeWorktreeContentDigest(wtPath)!;
		expect(preDigest.startsWith("dirty:")).toBe(true);
		recordTaskVerification(paths, writeTaskId, {
			command: "pnpm vitest run test/a.test.ts",
			relCwd: ".",
			fingerprint: preFp,
			contentDigest: preDigest,
			ok: true,
			exitCode: 0,
			durationMs: 250,
			source: "worker",
			actor: "w1",
			summary: [{ name: "vitest", status: "5 passed" }],
			at: Date.now(),
		});

		await deliver("w1", writeTaskId, { summary: "Implemented a=100" });

		// Wait until `check` ({ run }) finishes and `eval` is dispatched.
		await waitFor(
			() => Boolean(readWorkflowLedger(paths).workflows[wfId]?.nodes.eval?.taskId),
			10_000,
			"check passed and eval dispatched",
		);
		const wfAtC1 = readWorkflowLedger(paths).workflows[wfId]!;
		expect(wfAtC1.nodes.write!.artifactRev).toBe(1);
		expect(wfAtC1.nodes.write!.artifactDigest?.startsWith("git:")).toBe(true);
		expect(wfAtC1.nodes.check!.artifactRev).toBe(1);
		expect(wfAtC1.nodes.check!.artifactDigest).toBe(wfAtC1.nodes.write!.artifactDigest);

		// Verify checkpoint rebound the worker's pre-deliver test pass onto the exact post-commit git tree digest!
		const reboundLedger = readTaskVerification(paths, writeTaskId);
		expect(reboundLedger.entries[0]?.contentDigest).toBe(wfAtC1.nodes.write!.artifactDigest);
		const singleAtC1Json = JSON.parse(rt.getWfText("boss", { wfId, format: "json", include: ["diff"] })) as {
			workflow: {
				currentRevision?: { rev?: string; digest: string };
				nodes: Array<{ id: string; artifactRev?: string; freshness?: string }>;
				settlement?: { runtimeChecks?: { passed: number; stale: number; freshness: string } };
			};
		};
		expect(singleAtC1Json.workflow.currentRevision).toEqual({
			rev: "c1",
			digest: wfAtC1.nodes.write!.artifactDigest,
		});
		expect(singleAtC1Json.workflow.nodes.find((n) => n.id === "check")?.freshness).toBe("fresh");
		// Worker's pre-deliver vitest pass survived checkpoint commit as FRESH (not falsely invalidated to stale)!
		expect(singleAtC1Json.workflow.settlement?.runtimeChecks?.stale).toBe(0);
		expect(singleAtC1Json.workflow.settlement?.runtimeChecks?.passed).toBeGreaterThanOrEqual(2);

		// Eval passes on c1 -> polish is dispatched.
		const evalTaskId = wfAtC1.nodes.eval!.taskId!;
		await deliver("r1", evalTaskId, { summary: "Looks good at c1", verdict: "pass" });
		await waitFor(
			() => Boolean(readWorkflowLedger(paths).workflows[wfId]?.nodes.polish?.taskId),
			5_000,
			"polish dispatched",
		);

		// Polish edits a.ts again and delivers -> advances content to c2!
		const polishTaskId = readWorkflowLedger(paths).workflows[wfId]!.nodes.polish!.taskId!;
		writeFileSync(join(wtPath, "a.ts"), "export const a = 200;\n");
		await deliver("w1", polishTaskId, { summary: "Polished to a=200" });

		await waitFor(
			() => readWorkflowLedger(paths).workflows[wfId]?.status === "awaiting_settlement",
			10_000,
			"workflow awaiting settlement at c2",
		);

		const wfAtC2 = readWorkflowLedger(paths).workflows[wfId]!;
		expect(wfAtC2.contentSeq).toBe(2);
		expect(wfAtC2.nodes.polish!.artifactRev).toBe(2);
		expect(wfAtC2.nodes.check!.artifactRev).toBe(1);
		expect(wfAtC2.nodes.eval!.artifactRev).toBe(1);

		// 1) Single-workflow ASCII topology view shows Content: c2 and flags check & eval as STALE!
		const singleText = rt.getWfText("boss", { wfId });
		expect(singleText).toContain("Content: c2 (");
		expect(singleText).toContain("@c1 · STALE (current c2)");

		// 2) Batch ready dossier flags BOTH Observed ({ run }) and Evaluation as STALE (no green check!).
		const readyText = rt.getWfText("boss", { section: "ready" });
		expect(readyText).toContain("Observed: stale (check @c1, current c2)");
		expect(readyText).toContain("Evaluation [reported]: pass (Rev(r1) @c1 · STALE, current c2)");

		// 3) Host JSON and Rack disk JSON emit identical currentRevision & stale freshness!
		const hostJson = JSON.parse(rt.getWfText("boss", { wfId, format: "json" })) as {
			workflow: {
				currentRevision?: { rev?: string; digest: string };
				nodes: Array<{ id: string; artifactRev?: string; artifactDigest?: string; freshness?: string }>;
				settlement?: {
					runtimeChecks?: { passed: number; failed: number; stale: number; freshness: string };
					evaluation?: { status: string; provenance: string; artifactRev?: string; freshness?: string };
				};
			};
		};
		const diskJson = JSON.parse(
			readMemberTasksFromDisk(paths.root, "boss", "manager", wfId, 1, undefined, undefined, undefined, "json"),
		) as typeof hostJson;

		for (const payload of [hostJson, diskJson]) {
			expect(payload.workflow.currentRevision).toEqual({
				rev: "c2",
				digest: wfAtC2.nodes.polish!.artifactDigest,
			});
			expect(payload.workflow.nodes.find((n) => n.id === "check")?.freshness).toBe("stale");
			expect(payload.workflow.nodes.find((n) => n.id === "eval")?.freshness).toBe("stale");
			expect(payload.workflow.settlement?.runtimeChecks?.freshness).toBe("stale");
			expect(payload.workflow.settlement?.runtimeChecks?.passed).toBe(0);
			expect(payload.workflow.settlement?.evaluation).toMatchObject({
				status: "pass",
				provenance: "reported",
				artifactRev: "c1",
				freshness: "stale",
			});
		}

		// 4) finish_wf({ merge: true }) does NOT hard-block on stale checks/evals,
		// but objectively appends the stale audit note to the merge receipt.
		const finished = await rt.finishWf("boss", { wfId, merge: true });
		expect(finished.ok, finished.message).toBe(true);
		expect(finished.message).toContain("Note: landed at c2 with stale check (check @c1) and stale evaluation (eval @c1)");
	});

	it("supports non-Git artifact revisions (c1 -> c2), exact-revert revision reuse, concurrent-mutation staleness, and Fail-Closed unknown on unreadable worktrees", () => {
		const tmpDir = mkdtempSync(join(tmpdir(), "steward-nongit-rev-"));
		tempDirs.push(tmpDir);
		const draftPath = join(tmpDir, "draft.v1.md");
		const polishPath = join(tmpDir, "polish.v1.md");
		writeFileSync(draftPath, "# Draft v1\nInitial chapter translation.\n");

		const now = Date.now();
		const wf: GraphWorkflowRecord = {
			version: 3,
			id: "wf-prose",
			name: "Book translation",
			owner: "boss",
			ownerDepartment: "",
			round: 1,
			reworkCount: 0,
			contributors: ["w1"],
			entryNodes: ["draft"],
			outputNodes: ["polish"],
			status: "awaiting_settlement",
			nodeOrder: ["draft", "eval", "polish"],
			nodes: {
				draft: {
					id: "draft",
					kind: "agent",
					state: "done",
					pipe: "summary",
					target: "w1",
					assignedMember: "w1",
					outputPath: draftPath,
					outputSummary: "Draft v1",
					activations: 1,
					updatedAt: now,
				},
				eval: {
					id: "eval",
					kind: "agent",
					state: "passed",
					pipe: "summary",
					target: "r1",
					assignedMember: "r1",
					readOnly: true,
					verdict: "pass",
					activations: 1,
					updatedAt: now,
				},
				polish: {
					id: "polish",
					kind: "agent",
					state: "waiting",
					pipe: "summary",
					target: "w1",
					activations: 0,
					updatedAt: now,
				},
			},
			edges: [
				{ id: "e1", from: "draft", to: "eval", when: "always", pipe: "summary", back: false },
				{ id: "e2", from: "eval", to: "polish", when: "pass", pipe: "summary", back: false },
			],
			edgeStates: {},
			edgeSeq: 2,
			activitySeq: 2,
			createdAt: now,
			roundStartedAt: now,
			updatedAt: now,
		};

		// c1: draft + eval pass at c1
		const d1 = computeWorkflowContentDigest(wf, { projectRoot: tmpDir, membersRoot: tmpDir })!;
		expect(d1.startsWith("artifact:")).toBe(true);
		const rev1 = recordWorkflowContentRevision(wf, d1, now)!;
		expect(rev1).toBe(1);
		wf.nodes.draft!.artifactDigest = d1;
		wf.nodes.draft!.artifactRev = rev1;
		wf.nodes.eval!.artifactDigest = d1;
		wf.nodes.eval!.artifactRev = rev1;
		expect(evaluateNodeContentFreshness(wf, wf.nodes.eval!, d1)).toBe("fresh");

		// c2: polish delivers refined chapter -> eval flips to STALE (current c2)
		writeFileSync(polishPath, "# Polished v2\nRefined terminology.\n");
		wf.nodes.polish!.state = "done";
		wf.nodes.polish!.outputPath = polishPath;
		wf.nodes.polish!.outputSummary = "Polished v2";
		const d2 = computeWorkflowContentDigest(wf, { projectRoot: tmpDir, membersRoot: tmpDir })!;
		expect(d2).not.toBe(d1);
		const rev2 = recordWorkflowContentRevision(wf, d2, now + 1000)!;
		expect(rev2).toBe(2);
		wf.nodes.polish!.artifactDigest = d2;
		wf.nodes.polish!.artifactRev = rev2;

		const graphText = renderWorkflowGraph(wf, { liveDigest: d2 });
		expect(graphText).toContain("Content: c2 (");
		expect(graphText).toContain("@c1 · STALE (current c2)");

		const readyText = renderAwaitingSettlementWorkflowsBlock([{ wf, liveContentDigest: d2 }]).join("\n");
		expect(readyText).toContain("Evaluation [reported]: pass (r1 @c1 · STALE, current c2)");

		// Exact revert to d1 reuses c1 (no duplicate c3!) and restores eval freshness.
		expect(recordWorkflowContentRevision(wf, d1, now + 2000)).toBe(1);
		expect(wf.contentSeq).toBe(2);
		expect(evaluateNodeContentFreshness(wf, wf.nodes.eval!, d1)).toBe("fresh");

		// Concurrent mutation during eval (`artifactStaleOnComplete: true`) stays STALE even when digest matches!
		wf.nodes.eval!.artifactStaleOnComplete = true;
		expect(evaluateNodeContentFreshness(wf, wf.nodes.eval!, d1)).toBe("stale");

		// Fail-Closed `unknown` when a worktree-backed workflow's directory is missing/unreadable!
		const unreadableWf: GraphWorkflowRecord = {
			...wf,
			id: "wf-unreadable-rev",
			worktreeId: "wf-unreadable-rev",
			nodes: {
				...wf.nodes,
				eval: { ...wf.nodes.eval!, artifactStaleOnComplete: false },
				check: {
					id: "check",
					kind: "run",
					state: "passed",
					pipe: "summary",
					run: ["pnpm test"],
					verdict: "pass",
					gateResults: [{ command: "pnpm test", ok: true, exitCode: 0, durationMs: 100 }],
					artifactDigest: "git:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					artifactRev: 1,
					activations: 1,
					updatedAt: now,
				},
			},
			nodeOrder: ["draft", "check", "eval"],
		};
		const unreadableSummary = renderAwaitingSettlementWorkflowsBlock([
			{ wf: unreadableWf, contentDigestUnreadable: true },
		]).join("\n");
		expect(unreadableSummary).toContain("Observed: unknown (1 run, content unreadable)");
		expect(unreadableSummary).toContain("Evaluation [reported]: pass (r1 @c1 · freshness unknown)");

		const unreadableGraph = renderWorkflowGraph(unreadableWf, { liveDigest: null });
		expect(unreadableGraph).toContain("Content: unknown");
		expect(unreadableGraph).toContain("@c1 · freshness unknown");

		const unreadableJson = serializeLiveWorkflowForJson(unreadableWf, {
			now,
			settlementInput: { wf: unreadableWf, contentDigestUnreadable: true },
		});
		expect(unreadableJson.contentFreshness).toBe("unknown");
		expect(unreadableJson.settlement?.runtimeChecks?.freshness).toBe("unknown");
		expect(unreadableJson.settlement?.evaluation?.freshness).toBe("unknown");
	});

	it("emits exact Schema-aligned settlement mechanics in JSON, [WF DONE]/[WF BLOCKED] [next], and neutral AWAITING SETTLEMENT dossiers", () => {
		const now = 1_700_000_000_000;
		const deptId = "dept-u-64f269d00dd8";

		const pipelineWf = makeWorkflowRecord({
			id: "wf-pipe1",
			worktreeId: "wf-pipe1",
			status: "awaiting_settlement",
		});
		const deptWf: GraphWorkflowRecord = {
			...makeWorkflowRecord({ id: "wf-dept1", status: "awaiting_settlement" }),
			workspace: {
				kind: "department",
				worktreeId: deptId,
				path: `/tmp/${deptId}`,
				branch: `steward/${deptId}`,
				commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			},
		};
		const plainWf = makeWorkflowRecord({ id: "wf-plain1", status: "awaiting_settlement" });
		const completedWf = makeWorkflowRecord({ id: "wf-auto1", status: "completed" });

		// 1) Pure mechanical descriptor covers awaiting_settlement, terminal, running (read-only & writable), and blocked workflows accurately
		expect(describeWorkflowSettlementMechanics(pipelineWf)).toEqual({
			automatic: false,
			readyToSettle: true,
			settlementMode: "manual",
			mergeMode: "finish_wf",
			mergeTool: "finish_wf",
			mergeId: "wf-pipe1",
			settleTool: "finish_wf",
			settleId: "wf-pipe1",
		});
		expect(describeWorkflowSettlementMechanics(deptWf)).toEqual({
			automatic: false,
			readyToSettle: true,
			settlementMode: "manual",
			mergeMode: "worktree_then_finish_wf",
			mergeTool: "worktree",
			mergeId: deptId,
			settleTool: "finish_wf",
			settleId: "wf-dept1",
		});
		expect(describeWorkflowSettlementMechanics(plainWf)).toEqual({
			automatic: false,
			readyToSettle: true,
			settlementMode: "manual",
			mergeMode: "none",
			settleTool: "finish_wf",
			settleId: "wf-plain1",
		});
		expect(describeWorkflowSettlementMechanics(completedWf)).toEqual({
			automatic: true,
			readyToSettle: false,
			settlementMode: "automatic",
			mergeMode: "none",
		});

		// Running read-only workflow: auto-completes on clean delivery, NOT readyToSettle, NO settleTool/mergeTool!
		const runningReadOnlyWf: GraphWorkflowRecord = {
			...makeWorkflowRecord({ id: "wf-ro-run", status: "running" }),
			nodeOrder: ["probe"],
			entryNodes: ["probe"],
			outputNodes: ["probe"],
			nodes: {
				probe: {
					id: "probe",
					kind: "agent",
					state: "running",
					target: "e1",
					readOnly: true,
					independent: true,
					pipe: "none",
					activations: 1,
					updatedAt: now,
				},
			},
		};
		expect(describeWorkflowSettlementMechanics(runningReadOnlyWf)).toEqual({
			automatic: true,
			readyToSettle: false,
			settlementMode: "automatic",
			mergeMode: "none",
		});
		// Even when `include: ["diff"]` supplies `settlementInput` on a running read-only workflow, JSON must never advertise `finish_wf`.
		const runningRoWithDiff = serializeLiveWorkflowForJson(runningReadOnlyWf, {
			now,
			settlementInput: { wf: runningReadOnlyWf },
		});
		expect(runningRoWithDiff.settlement).toMatchObject({
			automatic: true,
			readyToSettle: false,
			settlementMode: "automatic",
			mergeMode: "none",
		});
		expect(runningRoWithDiff.settlement?.settleTool).toBeUndefined();
		expect(runningRoWithDiff.settlement?.settleId).toBeUndefined();
		expect(runningRoWithDiff.settlement?.mergeTool).toBeUndefined();

		// Running write workflow (with wt/<wfId>): automatic=false, readyToSettle=false, settlementMode="manual", mergeMode="finish_wf", NO executable tool hints yet!
		const runningWriteWf = makeWorkflowRecord({ id: "wf-w-run", status: "running", worktreeId: "wf-w-run" });
		expect(describeWorkflowSettlementMechanics(runningWriteWf)).toEqual({
			automatic: false,
			readyToSettle: false,
			settlementMode: "manual",
			mergeMode: "finish_wf",
		});
		const runningWriteWithDiff = serializeLiveWorkflowForJson(runningWriteWf, {
			now,
			settlementInput: {
				wf: runningWriteWf,
				diff: { files: 1, added: 5, deleted: 1, binary: 0, touchedFiles: ["a.ts"] },
			},
		});
		expect(runningWriteWithDiff.settlement).toMatchObject({
			automatic: false,
			readyToSettle: false,
			settlementMode: "manual",
			mergeMode: "finish_wf",
			diff: { files: 1, added: 5, deleted: 1, touchedFiles: ["a.ts"], provenance: "observed" },
		});
		expect(runningWriteWithDiff.settlement?.settleTool).toBeUndefined();
		expect(runningWriteWithDiff.settlement?.mergeTool).toBeUndefined();

		// Running workflow with lazy writer (no worktree allocated yet): automatic=false, settlementMode="conditional", readyToSettle=false, NO executable tool hints!
		const runningLazyWriteWf: GraphWorkflowRecord = {
			...makeWorkflowRecord({ id: "wf-lazy-run", status: "running" }),
			nodeOrder: ["review", "fix"],
			entryNodes: ["review"],
			outputNodes: ["fix"],
			nodes: {
				review: {
					id: "review",
					kind: "agent",
					state: "running",
					target: "r1",
					readOnly: true,
					pipe: "summary",
					activations: 1,
					updatedAt: now,
				},
				fix: {
					id: "fix",
					kind: "agent",
					state: "waiting",
					target: "w1",
					pipe: "summary",
					activations: 0,
					updatedAt: now,
				},
			},
		};
		expect(describeWorkflowSettlementMechanics(runningLazyWriteWf)).toEqual({
			automatic: false,
			readyToSettle: false,
			settlementMode: "conditional",
			mergeMode: "none",
		});

		// Blocked workflow (even with worktree): readyToSettle=false, NO executable mergeTool/settleTool!
		const blockedWriteWf = makeWorkflowRecord({ id: "wf-blk1", status: "blocked", worktreeId: "wf-blk1" });
		expect(describeWorkflowSettlementMechanics(blockedWriteWf)).toEqual({
			automatic: false,
			readyToSettle: false,
			settlementMode: "manual",
			mergeMode: "finish_wf",
		});

		// 2) JSON serialization (both standard and compact) exposes settlement mechanics automatically
		const deptStdJson = serializeLiveWorkflowForJson(deptWf, { now });
		expect(deptStdJson.settlement).toEqual({
			automatic: false,
			readyToSettle: true,
			settlementMode: "manual",
			mergeMode: "worktree_then_finish_wf",
			mergeTool: "worktree",
			mergeId: deptId,
			settleTool: "finish_wf",
			settleId: "wf-dept1",
		});
		const deptCompactJson = serializeLiveWorkflowForJson(deptWf, { now, detail: "compact" });
		expect(deptCompactJson.settlement).toEqual(deptStdJson.settlement);

		const pipeCompactJson = serializeLiveWorkflowForJson(pipelineWf, { now, detail: "compact" });
		expect(pipeCompactJson.settlement).toEqual({
			automatic: false,
			readyToSettle: true,
			settlementMode: "manual",
			mergeMode: "finish_wf",
			mergeTool: "finish_wf",
			mergeId: "wf-pipe1",
			settleTool: "finish_wf",
			settleId: "wf-pipe1",
		});

		// 3) Neutral AWAITING SETTLEMENT dossier surfaces Workspace mechanics without prescriptive `merge: true`
		const dossier = renderAwaitingSettlementWorkflowsBlock([
			{ wf: deptWf },
			{ wf: pipelineWf },
		]).join("\n");
		expect(dossier).toContain(`Workspace: department ${deptId} (merge: worktree({ action: "merge", id: "${deptId}" }), settle: finish_wf({ wfId: "wf-dept1" }))`);
		expect(dossier).toContain('Workspace: pipeline wf-pipe1 (merge/settle: finish_wf({ wfId: "wf-pipe1" }))');
		expect(dossier).not.toContain("merge: true");

		// 4) [WF DONE] & [WF BLOCKED] cards emit exact Schema-validated tool calls in `[next]`
		const dir = initGitRepo();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
		saveTeam(paths, team);
		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true });
		runtimes.push(rt);
		const fakeHost = {
			paths,
			team,
			cwd: dir,
			codenameOf: (n: string) => team.members[n]?.codename ?? n,
			worktreeOf: () => undefined,
			departmentWorktreeOf: () => undefined,
		} as unknown as RuntimeHost;

		const deptDoneCard = formatCompletedOrSettlementCard(fakeHost, deptWf, true);
		expect(deptDoneCard).toContain(
			`[next] worktree({ action: "merge", id: "${deptId}" }) + finish_wf({ wfId: "wf-dept1" }) | create_wf({ wfId: "wf-dept1", ... }) | finish_wf({ wfId: "wf-dept1", outcome: "cancelled" })`,
		);
		const pipeDoneCard = formatCompletedOrSettlementCard(fakeHost, pipelineWf, true);
		expect(pipeDoneCard).toContain(
			'[next] finish_wf({ wfId: "wf-pipe1", merge: true }) | create_wf({ wfId: "wf-pipe1", ... }) | finish_wf({ wfId: "wf-pipe1", outcome: "cancelled" })',
		);

		const loopBlockedAgentWf: GraphWorkflowRecord = {
			...pipelineWf,
			id: "wf-blk-agent",
			status: "blocked",
			nodes: {
				...pipelineWf.nodes,
				work: { ...pipelineWf.nodes.work!, state: "blocked", blockedLoopEdges: ["e2"] },
			},
		};
		const loopAgentCard = formatBlockedCard(fakeHost, loopBlockedAgentWf, loopBlockedAgentWf.nodes.work!, "loop limit reached on eval -> work (2/2)");
		expect(loopAgentCard).toContain('update_wf({ wfId: "wf-blk-agent", extendCycles: 2 })');
		expect(loopAgentCard).toContain('update_wf({ wfId: "wf-blk-agent", nodeId: "work", target: "<executor>", extendCycles: 2 })');

		const nonLoopRunNode = {
			id: "checks",
			kind: "run" as const,
			run: ["pnpm test"],
			pipe: "summary" as const,
			state: "blocked" as const,
			activations: 1,
			updatedAt: now,
		};
		const runBlockedCard = formatBlockedCard(fakeHost, loopBlockedAgentWf, nonLoopRunNode, "Run command failed");
		expect(runBlockedCard).not.toContain("target:");

		// 5) Schema-parity guard: every `<tool>({ key: ... })` call emitted in [next] / dossier must use ONLY real TypeBox schema keys!
		const schemaKeysByTool: Record<string, Set<string>> = {
			worktree: new Set(Object.keys(bossWorktreeParametersSchema.properties)),
			finish_wf: new Set(Object.keys(bossFinishWfParametersSchema.properties)),
			update_wf: new Set(Object.keys(bossUpdateWfParametersSchema.properties)),
			create_wf: new Set(Object.keys(bossCreateWfParametersSchema.properties)),
		};
		const callRe = /\b(worktree|finish_wf|update_wf|create_wf)\(\{([^}]*)\}\)/g;
		const keyRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*:/g;
		const allEmittedText = [deptDoneCard, pipeDoneCard, loopAgentCard, runBlockedCard, dossier].join("\n");
		let matchedCalls = 0;
		for (const callMatch of allEmittedText.matchAll(callRe)) {
			matchedCalls += 1;
			const toolName = callMatch[1]!;
			const body = callMatch[2]!;
			const validKeys = schemaKeysByTool[toolName]!;
			for (const km of body.matchAll(keyRe)) {
				const key = km[1]!;
				expect(validKeys.has(key), `suggested ${toolName}({ ${key}: ... }) uses nonexistent schema parameter "${key}"`).toBe(true);
			}
		}
		expect(matchedCalls).toBeGreaterThanOrEqual(10);
	});

	it("aligns preview, Host JSON, Rack JSON, and runtime settlement across non-Git worker pipelines and Git Manager read-only -> mutating run pipelines", async () => {
		// Scenario 1: Non-Git project, ordinary Worker writes then runs check -> automatic in preview, Host JSON, Rack JSON, and actual runtime!
		const nonGitDir = mkdtempSync(join(tmpdir(), "steward-nongit-settlement-"));
		tempDirs.push(nonGitDir);
		writeFileSync(join(nonGitDir, "notes.txt"), "initial\n", "utf8");
		const nonGitPaths = stewardPaths(nonGitDir);
		ensureDirs(nonGitPaths);
		const nonGitTeam = loadTeam(nonGitPaths);
		hireMembers(nonGitTeam, nonGitPaths, [
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "mgr", codename: "Lead", role: "manager", department: "eng" },
		]);
		saveTeam(nonGitPaths, nonGitTeam);

		const nonGitRt = new StewardRuntime({ cwd: nonGitDir, deliverToBoss: () => true, idleCoalesceMs: 0 });
		runtimes.push(nonGitRt);
		const nonGitGates: Array<() => void> = [];
		nonGitRt.pool.say = async () => {};
		nonGitRt.pool.insert = async () => "";
		nonGitRt.pool.setMemberDir = async () => {};
		nonGitRt.pool.releaseMemberDir = async () => {};
		nonGitRt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		nonGitRt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		nonGitRt.pool.runTask = async () =>
			await new Promise<{ status: "done"; text: string }>((resolve) => {
				nonGitGates.push(() => resolve({ status: "done", text: "done" }));
			});

		try {
			// Preview for ordinary worker in non-Git repo: automatic, no worktree
			const nonGitPreview = await nonGitRt.createWf("boss", {
				preview: true,
				nodes: {
					edit: { target: "w1", goal: "Update notes.txt" },
					check: { run: ["echo ok"] },
				},
				edges: ["edit -> check"],
			});
			expect(nonGitPreview.ok, nonGitPreview.message).toBe(true);
			expect(nonGitPreview.message).toContain("Worktree: none");
			expect(nonGitPreview.message).toContain("Settlement: automatic (auto-completes without finish_wf)");

			// Preview for non-read-only manager in non-Git repo: still manual (manager requires finish_wf)
			const nonGitMgrPreview = await nonGitRt.createWf("boss", {
				preview: true,
				target: "eng",
				goal: "Deliver non-git milestone",
			});
			expect(nonGitMgrPreview.ok, nonGitMgrPreview.message).toBe(true);
			expect(nonGitMgrPreview.message).toContain("Settlement: manual (requires finish_wf)");

			// Launch worker -> check in non-Git repo and inspect running Host JSON + Rack JSON
			const started = await nonGitRt.createWf("boss", {
				nodes: {
					edit: { target: "w1", goal: "Update notes.txt" },
					check: { run: ["echo ok"] },
				},
				edges: ["edit -> check"],
			});
			expect(started.ok, started.message).toBe(true);
			const nonGitWfId = started.wfId!;
			const editTaskId = readWorkflowLedger(nonGitPaths).workflows[nonGitWfId]!.nodes.edit!.taskId!;

			const hostRunning = JSON.parse(
				nonGitRt.getWfText("boss", { wfId: nonGitWfId, format: "json", include: ["diff"] }),
			) as { workflow: { status: string; settlement?: Record<string, unknown> } };
			expect(hostRunning.workflow.status).toBe("running");
			expect(hostRunning.workflow.settlement).toMatchObject({
				automatic: true,
				readyToSettle: false,
				settlementMode: "automatic",
				mergeMode: "none",
			});

			const rackRunning = JSON.parse(
				readMemberTasksFromDisk(nonGitPaths.root, "w1", "worker", nonGitWfId, 1, undefined, undefined, undefined, "json", ["diff"]),
			) as { workflow: { status: string; settlement?: Record<string, unknown> } };
			expect(rackRunning.workflow.settlement).toMatchObject({
				automatic: true,
				readyToSettle: false,
				settlementMode: "automatic",
				mergeMode: "none",
			});

			// Deliver worker step -> check passes -> actual runtime auto-archives as completed!
			const w1Meta = nonGitRt.reload().members.w1!;
			const deliv = await nonGitRt.handleMemberRpc("w1", {
				kind: "deliver",
				requestId: "req-nongit-deliver",
				generation: w1Meta.generation ?? 1,
				taskId: editTaskId,
				expectedVersion: 1,
				fields: normalizeDeliverableFields({ summary: "Updated notes.txt" }),
				body: "## Summary\nUpdated notes.txt\n",
			});
			expect(deliv.ok, deliv.text).toBe(true);
			while (nonGitGates.length) nonGitGates.pop()!();
			await waitFor(() => !readWorkflowLedger(nonGitPaths).workflows[nonGitWfId], 10_000, "non-git workflow auto-archive");
			const afterDone = JSON.parse(nonGitRt.getWfText("boss", { wfId: nonGitWfId, format: "json" })) as {
				workflow: { status: string; archived?: boolean };
			};
			expect(afterDone.workflow.status).toBe("completed");
			expect(afterDone.workflow.archived).toBe(true);
		} finally {
			while (nonGitGates.length) nonGitGates.pop()!();
		}

		// Scenario 2: Git repo, Manager launches read-only Agent -> mutating `{ run }` node:
		// Preview & live running JSON (Host + Rack) MUST report conditional (`automatic: false`), and runtime stops at `awaiting_settlement`!
		const gitDir = initGitRepo();
		const gitPaths = stewardPaths(gitDir);
		ensureDirs(gitPaths);
		const gitTeam = loadTeam(gitPaths);
		hireMembers(gitTeam, gitPaths, [
			{ name: "mgr", codename: "Lead", role: "manager", department: "eng" },
			{ name: "e1", codename: "Nova", role: "explorer", department: "eng" },
		]);
		saveTeam(gitPaths, gitTeam);

		const gitRt = new StewardRuntime({ cwd: gitDir, deliverToBoss: () => true, idleCoalesceMs: 0 });
		runtimes.push(gitRt);
		const gitGates: Array<() => void> = [];
		gitRt.pool.say = async () => {};
		gitRt.pool.insert = async () => "";
		gitRt.pool.setMemberDir = async () => {};
		gitRt.pool.releaseMemberDir = async () => {};
		gitRt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		gitRt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		gitRt.pool.runTask = async () =>
			await new Promise<{ status: "done"; text: string }>((resolve) => {
				gitGates.push(() => resolve({ status: "done", text: "done" }));
			});

		try {
			const mgr = gitRt.reload().members.mgr!;
			const preview = await gitRt.handleMemberRpc("mgr", {
				kind: "create_wf",
				requestId: "req-mgr-ro-mut-preview",
				generation: mgr.generation ?? 1,
				preview: true,
				nodes: {
					probe: { target: "e1", goal: "Check prerequisites", readOnly: true },
					mutate: { run: ["printf 'generated\\n' > generated.txt"] },
				},
				edges: ["probe -> mutate (pass)"],
			});
			expect(preview.ok, preview.text).toBe(true);
			expect(preview.text).toContain("Worktree: lazy wt/<wfId> (for { run } gate)");
			expect(preview.text).toContain("Settlement: conditional (manual if a worktree is created, otherwise automatic)");

			const launched = await gitRt.handleMemberRpc("mgr", {
				kind: "create_wf",
				requestId: "req-mgr-ro-mut-live",
				generation: mgr.generation ?? 1,
				nodes: {
					probe: { target: "e1", goal: "Check prerequisites", readOnly: true },
					mutate: { run: ["printf 'generated\\n' > generated.txt"] },
				},
				edges: ["probe -> mutate (pass)"],
			});
			expect(launched.ok, launched.text).toBe(true);
			const gitWfId = (launched.details as { wfId?: string } | undefined)?.wfId;
			expect(gitWfId).toBeTruthy();
			const probeTaskId = readWorkflowLedger(gitPaths).workflows[gitWfId!]!.nodes.probe!.taskId!;

			// While read-only `probe` is running (before `wt/<wfId>` exists), BOTH Host and Rack JSON must report `automatic: false, settlementMode: "conditional"`.
			const hostRunning = JSON.parse(
				gitRt.getWfText("boss", { wfId: gitWfId!, format: "json", include: ["diff"] }),
			) as { workflow: { status: string; hasWorktree: boolean; settlement?: Record<string, unknown> } };
			expect(hostRunning.workflow.status).toBe("running");
			expect(hostRunning.workflow.hasWorktree).toBe(false);
			expect(hostRunning.workflow.settlement).toMatchObject({
				automatic: false,
				readyToSettle: false,
				settlementMode: "conditional",
				mergeMode: "none",
			});

			const rackRunning = JSON.parse(
				readMemberTasksFromDisk(gitPaths.root, "mgr", "manager", gitWfId!, 1, undefined, undefined, undefined, "json", ["diff"]),
			) as { workflow: { status: string; hasWorktree: boolean; settlement?: Record<string, unknown> } };
			expect(rackRunning.workflow.settlement).toMatchObject({
				automatic: false,
				readyToSettle: false,
				settlementMode: "conditional",
				mergeMode: "none",
			});

			// Deliver `probe` with `verdict: "pass"` -> `mutate` allocates `wt/<wfId>` -> workflow stops in `awaiting_settlement`!
			const e1Meta = gitRt.reload().members.e1!;
			const deliv = await gitRt.handleMemberRpc("e1", {
				kind: "deliver",
				requestId: "req-git-probe-deliver",
				generation: e1Meta.generation ?? 1,
				taskId: probeTaskId,
				expectedVersion: 1,
				fields: normalizeDeliverableFields({ summary: "Prerequisites ok", verdict: "pass" }),
				body: "## Summary\nPrerequisites ok\n",
			});
			expect(deliv.ok, deliv.text).toBe(true);
			while (gitGates.length) gitGates.pop()!();
			await waitFor(
				() => readWorkflowLedger(gitPaths).workflows[gitWfId!]?.status === "awaiting_settlement",
				10_000,
				"manager read-only -> mutating run awaiting_settlement",
			);

			const rackAwaiting = JSON.parse(
				readMemberTasksFromDisk(gitPaths.root, "mgr", "manager", gitWfId!, 1, undefined, undefined, undefined, "json"),
			) as { workflow: { status: string; hasWorktree: boolean; settlement?: Record<string, unknown> } };
			expect(rackAwaiting.workflow.status).toBe("awaiting_settlement");
			expect(rackAwaiting.workflow.hasWorktree).toBe(true);
			expect(rackAwaiting.workflow.settlement).toMatchObject({
				automatic: false,
				readyToSettle: true,
				settlementMode: "manual",
				mergeMode: "finish_wf",
				mergeTool: "finish_wf",
				mergeId: gitWfId!,
				settleTool: "finish_wf",
				settleId: gitWfId!,
			});
		} finally {
			while (gitGates.length) gitGates.pop()!();
		}
	});
});
