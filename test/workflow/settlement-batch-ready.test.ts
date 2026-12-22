import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { computeWorktreeContentFingerprint } from "../../src/workflow/acceptance-runner.js";
import { normalizeDeliverableFields } from "../../src/workflow/deliverable.js";
import type { GraphWorkflowRecord } from "../../src/workflow/graph-model.js";
import { readWorkflowLedger } from "../../src/workflow/graph-store.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { renderAwaitingSettlementWorkflowsBlock } from "../../src/workflow/settlement-summary.js";
import { recordTaskVerification } from "../../src/workflow/verification-store.js";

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
	const dir = mkdtempSync(join(tmpdir(), "steward-settlement-ready-"));
	tempDirs.push(dir);
	execFileSync("git", ["init", "-q"], { cwd: dir });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
	writeFileSync(join(dir, "b.ts"), "export const b = 1;\n");
	writeFileSync(join(dir, "shared.ts"), "export const shared = 1;\n");
	execFileSync("git", ["add", "."], { cwd: dir });
	execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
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
		expect(ready).toContain("Observed: ✓ vitest: 4 passed [worker] · Reported: ✓ pnpm vitest run a.test.ts (4 passed)");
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
		expect(staleReady).toContain("Observed: stale (1 prior run) · Reported: ✓ pnpm vitest run a.test.ts (4 passed)");

		// Manager-side disk reader (`readMemberTasksFromDisk`) uses the same shared dossier format when a manager owns workflows.
		const diskView = readMemberTasksFromDisk(paths.root, "boss", "manager", undefined, 1, "ready");
		expect(diskView).toContain("AWAITING SETTLEMENT (2)");
		expect(diskView).not.toContain("MERGE READY");
		expect(diskView).not.toContain("merge: true");
		expect(diskView).toContain("Observed: stale (1 prior run) · Reported: ✓ pnpm vitest run a.test.ts (4 passed)");
		expect(diskView).toContain("Observed: none · Reported: ✓ pnpm vitest run b.test.ts (3 passed)");
	});
});
