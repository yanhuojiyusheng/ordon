import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { withStateLock } from "../../src/project/lock.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import { appointManager } from "../../src/team/department.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam, saveTeamNow } from "../../src/team/team.ts";
import { mutateWorkflowLedger, readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject, freshTemplateRepo, trackRuntime } from "../helpers/fixture.ts";
import { runtimeInternals, stubPool } from "./_ledger-fixture.ts";

describe("finish-wf-batch-permission-refresh", () => {
	function seedAwaitingWorkflow(paths: Parameters<typeof mutateWorkflowLedger>[0], wfId: string): void {
		const now = Date.now();
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows[wfId] = {
				version: 3,
				id: wfId,
				owner: "m1",
				ownerDepartment: "docs",
				round: 1,
				reworkCount: 0,
				contributors: [],
				entryNodes: ["step"],
				outputNodes: ["step"],
				status: "awaiting_settlement",
				nodes: {
					step: {
						id: "step",
						kind: "agent",
						state: "done",
						pipe: "summary",
						target: "w1",
						assignedMember: "w1",
						activations: 1,
						updatedAt: now,
					},
				},
				nodeOrder: ["step"],
				edges: [],
				edgeStates: {},
				edgeSeq: 0,
				activitySeq: 1,
				createdAt: now,
				roundStartedAt: now,
				updatedAt: now,
			};
			markDirty();
		});
	}

	it("finish_wf batch re-checks same-generation permission changes before the next item", async () => {
		const { dir, paths, team } = freshProject("finish-batch-permission-refresh");
		hireMembers(team, paths, [
			{ name: "m1", codename: "Mia", role: "manager", department: "docs" },
			{ name: "m2", codename: "Milo", role: "worker", department: "docs" },
			{ name: "w1", codename: "Wendy", role: "worker", department: "docs" },
		]);
		saveTeam(paths, team);
		seedAwaitingWorkflow(paths, "wf-batch-1");
		seedAwaitingWorkflow(paths, "wf-batch-2");

		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-finish-batch-refresh", deliverToBoss: () => {} });
		trackRuntime(rt);
		stubPool(rt);
		runtimeInternals(rt).tasks.reloadAssignedTasks();

		// First item's closeout awaits the deferred-release sweep; inside that await, the sitting manager m1 is
		// replaced by m2 (same generation: m1 is demoted to worker, not fired/rehired).
		const roster = (rt as unknown as { roster: { sweepDeferredTemporaryReleases: (options?: unknown) => Promise<string[]> } }).roster;
		let mutated = false;
		roster.sweepDeferredTemporaryReleases = async () => {
			if (!mutated) {
				mutated = true;
				withStateLock(paths, () => {
					const disk = loadTeam(paths);
					const appointed = appointManager(disk, paths, "docs", "m2");
					expect(appointed.previous).toBe("m1");
					saveTeamNow(paths, disk);
				});
			}
			return [];
		};

		const result = await rt.finishWf("m1", {
			items: [{ wfId: "wf-batch-1" }, { wfId: "wf-batch-2" }],
			outcome: "done",
		});
		expect(mutated, "the first item's await must have applied the demotion").toBe(true);
		expect(result.results[0]?.ok, `first item should settle before the demotion: ${result.results[0]?.message}`).toBe(true);
		expect(result.results[1]?.ok, "the second item must be refused after the same-generation demotion").toBe(false);
		expect(result.results[1]?.message).toMatch(/not the serving department manager/);
		const remaining = readWorkflowLedger(paths).workflows["wf-batch-2"];
		expect(remaining?.status, "the second workflow must stay awaiting_settlement").toBe("awaiting_settlement");
		expect(readWorkflowHistory(paths).some((entry) => entry.id === "wf-batch-2")).toBe(false);
	});
});

describe("finish-wf-drop-failure", () => {
	/**
	 * Regression: `finish_wf({ wfId })` (outcome done, non-merge) must not archive a workflow and report
	 * success when dropping its worktree fails (busy lock, dependent worktree, branch removal failure, ...).
	 * The workflow must stay awaiting_settlement so the operator can retry after the blocking condition clears.
	 */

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

	function makeHarness(prefix: string) {
		const dir = initGitRepo(prefix);
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string; error?: string }) => void>();
		const rt = new StewardRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		trackRuntime(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		rt.pool.runTask = async (member: string) =>
			await new Promise<{ status: "done" | "failed"; text: string; error?: string }>((resolve) => {
				gates.set(member, resolve);
			});

		const waitRunning = (member: string) => waitFor(() => gates.has(member), 10_000, `member ${member} running`);
		const deliverAs = (member: string, taskId: string, summary: string, edit: () => void) => {
			edit();
			const sender = rt.reload().members[member]!;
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
								fields: { summary: string };
							},
						) => { ok: boolean; text?: string; version?: number };
					};
				}
			).delivery.deliverDeliverable(sender, {
				kind: "deliver",
				generation: sender.generation ?? 1,
				taskId,
				expectedVersion: nextVer,
				fields: { summary },
			});
			if (out.ok) {
				const done = gates.get(member);
				if (done) {
					gates.delete(member);
					done({ status: "done", text: summary });
				}
			}
			return out;
		};

		return { dir, paths, rt, waitRunning, deliverAs };
	}

	describe("finish_wf(done) worktree drop failure", () => {
		it("refuses settlement when the worktree drop fails, keeps awaiting_settlement, and succeeds on retry", async () => {
			const h = makeHarness("steward-wf-drop-failure-");
			const created = await h.rt.createWf("boss", { target: "w1", goal: "No-op clean step" });
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId];
			await h.waitRunning("w1");
			const stepTask = wf()!.nodes.step!.taskId!;
			const wtPath = h.rt.worktreeOf(wfId)!.path;
			expect(h.deliverAs("w1", stepTask, "No changes needed", () => {}).ok).toBe(true);
			await waitFor(() => wf()?.status === "awaiting_settlement", 10_000, "workflow awaiting_settlement");

			// Simulate the worktree being busy / under review so the drop is refused.
			const originalSettle = h.rt.settleWorktree.bind(h.rt);
			let dropCalls = 0;
			(h.rt as unknown as { settleWorktree: typeof h.rt.settleWorktree }).settleWorktree = async (taskId, action, options) => {
				if (taskId === wfId && action === "drop") {
					dropCalls += 1;
					return { ok: false, message: `worktree ${wfId} is in use or under review` };
				}
				return await originalSettle(taskId, action, options);
			};

			const fin = await h.rt.finishWf("boss", { wfId });
			expect(dropCalls).toBe(1);
			expect(fin.ok, `a refused worktree drop must not report success: ${fin.message}`).toBe(false);
			expect(fin.results[0]?.ok).toBe(false);
			expect(fin.message).toContain("in use or under review");
			expect(fin.message).not.toContain("Settled workflow");
			expect(wf()?.status, "the workflow must stay awaiting_settlement").toBe("awaiting_settlement");
			expect(
				readWorkflowHistory(h.paths).find((r) => r.id === wfId),
				"no completed archive may be written",
			).toBeUndefined();
			expect(h.rt.worktreeOf(wfId), "the worktree record must stay tracked").toBeTruthy();
			expect(existsSync(wtPath), "the worktree directory must stay intact").toBe(true);

			// Once the blocker clears, retrying settles normally.
			(h.rt as unknown as { settleWorktree: typeof h.rt.settleWorktree }).settleWorktree = originalSettle;
			const retried = await h.rt.finishWf("boss", { wfId });
			expect(retried.ok, retried.message).toBe(true);
			expect(h.rt.worktreeOf(wfId)).toBeUndefined();
			expect(existsSync(wtPath)).toBe(false);
			expect(readWorkflowHistory(h.paths).find((r) => r.id === wfId)?.status).toBe("completed");
		});
	});
});

describe("finish-wf-missing-worktree", () => {
	function git(cwd: string, args: string[]): string {
		return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	}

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

	function makeHarness(prefix: string) {
		const dir = initGitRepo(prefix);
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string }) => void>();
		const rt = new StewardRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		trackRuntime(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		rt.pool.runTask = async (member: string) =>
			await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
				gates.set(member, resolve);
			});

		const waitRunning = (member: string) => waitFor(() => gates.has(member), 10_000, `member ${member} running`);
		const deliverAs = (member: string, taskId: string, summary: string, edit: () => void) => {
			edit();
			const sender = rt.reload().members[member]!;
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
								fields: { summary: string };
							},
						) => { ok: boolean; text?: string; version?: number };
					};
				}
			).delivery.deliverDeliverable(sender, {
				kind: "deliver",
				generation: sender.generation ?? 1,
				taskId,
				expectedVersion: nextVer,
				fields: { summary },
			});
			if (out.ok) {
				const done = gates.get(member);
				if (done) {
					gates.delete(member);
					done({ status: "done", text: summary });
				}
			}
			return out;
		};

		return { dir, paths, rt, waitRunning, deliverAs };
	}

	describe("workflow settlement fails closed when the pipeline worktree is missing", () => {
		it("finish_wf(merge:true) refuses to complete and preserves the branch when the worktree directory vanished", async () => {
			const h = makeHarness("steward-wf-missing-wt-merge-");
			const created = await h.rt.createWf("boss", {
				nodes: { write: { target: "w1", goal: "Edit a.ts to 2", writeScope: ["a.ts"] } },
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId];

			await h.waitRunning("w1");
			const wt = h.rt.worktreeOf(wfId)!;
			const wtPath = wt.path;
			const branch = wt.branch!;
			const taskId = wf()!.nodes.write!.taskId!;
			expect(
				h.deliverAs("w1", taskId, "Edited a.ts", () =>
					writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8"),
				).ok,
			).toBe(true);
			await waitFor(() => wf()?.status === "awaiting_settlement", 10_000, "workflow awaiting_settlement");

			// The pipeline worktree directory disappears while its ledger record and unmerged branch stay behind.
			rmSync(wtPath, { recursive: true, force: true });
			const rootBefore = readFileSync(join(h.dir, "a.ts"), "utf8");

			const fin = await h.rt.finishWf("boss", { wfId, merge: true });
			expect(fin.ok, `merge on a missing worktree must fail closed: ${fin.message}`).toBe(false);
			expect(fin.results[0]?.ok).toBe(false);
			expect(fin.message).toMatch(/worktree/i);
			expect(fin.message).toMatch(/missing|gone|directory/i);
			expect(wf()?.status, "the workflow must stay awaiting_settlement").toBe("awaiting_settlement");
			expect(
				readWorkflowHistory(h.paths).find((r) => r.id === wfId),
				"no completed archive may be written",
			).toBeUndefined();
			expect(readFileSync(join(h.dir, "a.ts"), "utf8"), "the repository root keeps its original content").toBe(rootBefore);
			expect(git(h.dir, ["rev-parse", "--verify", `refs/heads/${branch}`]), "the unmerged branch must be preserved").toBeTruthy();
		});

		it("settleQuiescence does not auto-complete a pipeline whose worktree directory vanished before settlement", async () => {
			const h = makeHarness("steward-wf-missing-wt-quiesce-");
			const created = await h.rt.createWf("boss", {
				nodes: { write: { target: "w1", goal: "Edit a.ts to 2", writeScope: ["a.ts"] } },
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId];

			await h.waitRunning("w1");
			const wtPath = h.rt.worktreeOf(wfId)!.path;
			const taskId = wf()!.nodes.write!.taskId!;
			expect(
				h.deliverAs("w1", taskId, "Edited a.ts", () => {
					writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8");
					rmSync(wtPath, { recursive: true, force: true });
				}).ok,
			).toBe(true);

			// Pre-fix this auto-completes and archives immediately; fail-closed keeps it awaiting_settlement.
			await waitFor(() => wf()?.status === "awaiting_settlement", 10_000, "missing-worktree workflow kept awaiting settlement");
			expect(wf()?.status).toBe("awaiting_settlement");
			expect(
				readWorkflowHistory(h.paths).find((r) => r.id === wfId),
				"no automatic completed archive may be written",
			).toBeUndefined();
		});

		it("finish_wf(merge:true) still completes after a successful merge cleaned up the worktree before the ledger updated", async () => {
			const h = makeHarness("steward-wf-missing-wt-recover-");
			const created = await h.rt.createWf("boss", {
				nodes: { write: { target: "w1", goal: "Edit a.ts to 2", writeScope: ["a.ts"] } },
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId];

			await h.waitRunning("w1");
			const wtPath = h.rt.worktreeOf(wfId)!.path;
			const taskId = wf()!.nodes.write!.taskId!;
			expect(
				h.deliverAs("w1", taskId, "Edited a.ts", () =>
					writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8"),
				).ok,
			).toBe(true);
			await waitFor(() => wf()?.status === "awaiting_settlement", 10_000, "workflow awaiting_settlement");

			// Simulate a crash/lock-timeout window after the merge landed and cleaned up the worktree record, but before
			// the ledger row moved off awaiting_settlement.
			const mergedEarly = await h.rt.settleWorktree(wfId, "merge");
			expect(mergedEarly.ok, mergedEarly.message).toBe(true);
			expect(h.rt.worktreeOf(wfId), "successful merge must remove the worktree record").toBeUndefined();
			expect(readFileSync(join(h.dir, "a.ts"), "utf8")).toBe("export const a = 2;\n");

			const fin = await h.rt.finishWf("boss", { wfId, merge: true });
			expect(fin.ok, `retry after a cleaned-up merge must complete: ${fin.message}`).toBe(true);
			expect(fin.results[0]?.ok).toBe(true);
			expect(
				readWorkflowHistory(h.paths).find((r) => r.id === wfId)?.status,
				"the recovered workflow must be archived as completed",
			).toBe("completed");
		});
	});
});

describe("workflow-finish-ignored-deliverable", () => {
	function initGitRepo(prefix: string): string {
		return freshTemplateRepo(prefix.replace(/^steward-/, "").replace(/-+$/, "") || "git", { branch: "master", files: { ".gitignore": "dist/\n", "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
	}

	async function waitFor(
		predicate: () => boolean,
		timeoutMs = 10_000,
		label = "condition",
	): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		throw new Error(`Timed out waiting for: ${label}`);
	}

	function makeHarness(prefix: string) {
		const dir = initGitRepo(prefix);
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const gates = new Map<
			string,
			(outcome: {
				status: "done" | "failed";
				text: string;
				error?: string;
			}) => void
		>();
		const rt = new StewardRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		trackRuntime(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.resetExplorerContext = async () => ({
			ok: true,
			chars: 0,
			fellBack: false,
			skipped: true,
		});
		rt.pool.resetMemberContext = async () => ({
			ok: true,
			mode: "fresh",
			chars: 0,
			skipped: true,
		});
		rt.pool.runTask = async (member: string) =>
			await new Promise<{
				status: "done" | "failed";
				text: string;
				error?: string;
			}>((resolve) => {
				gates.set(member, resolve);
			});

		const waitRunning = (member: string) =>
			waitFor(() => gates.has(member), 10_000, `member ${member} running`);
		const deliverAs = (
			member: string,
			taskId: string,
			summary: string,
			edit: () => void,
		) => {
			edit();
			const sender = rt.reload().members[member]!;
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
								fields: { summary: string };
							},
						) => { ok: boolean; text?: string; version?: number };
					};
				}
			).delivery.deliverDeliverable(sender, {
				kind: "deliver",
				generation: sender.generation ?? 1,
				taskId,
				expectedVersion: nextVer,
				fields: { summary },
			});
			if (out.ok) {
				const done = gates.get(member);
				if (done) {
					gates.delete(member);
					done({ status: "done", text: summary });
				}
			}
			return out;
		};

		return { dir, paths, rt, waitRunning, deliverAs };
	}

	describe("finish_wf(done) ignored-deliverable protection", () => {
		it("refuses the non-merge drop when the worktree holds only ignored deliverables, keeps the scene, and still allows cancel", async () => {
			const h = makeHarness("steward-wf-ignored-deliverable-");
			const created = await h.rt.createWf("boss", {
				target: "w1",
				goal: "Write ignored deliverable",
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId];
			await h.waitRunning("w1");
			const wtPath = h.rt.worktreeOf(wfId)!.path;
			const stepTask = wf()!.nodes.step!.taskId!;
			expect(
				h.deliverAs("w1", stepTask, "Wrote dist/out.txt", () => {
					mkdirSync(join(wtPath, "dist"), { recursive: true });
					writeFileSync(join(wtPath, "dist", "out.txt"), "deliverable\n", "utf8");
				}).ok,
			).toBe(true);
			await waitFor(
				() => wf()?.status === "awaiting_settlement",
				10_000,
				"workflow awaiting_settlement",
			);

			// Worktree is git-clean (ignored files invisible to status), but dist/out.txt is an ignored deliverable.
			const fin = await h.rt.finishWf("boss", { wfId });
			expect(
				fin.ok,
				`ignored deliverables must not be silently dropped: ${fin.message}`,
			).toBe(false);
			expect(fin.message).toContain("ignored deliverables");
			expect(fin.message).toContain("merge: true");
			expect(fin.message).toContain('outcome: "cancelled"');
			expect(wf()?.status, "the workflow must stay awaiting_settlement").toBe(
				"awaiting_settlement",
			);
			expect(
				readWorkflowHistory(h.paths).find((r) => r.id === wfId),
				"no completed archive may be written",
			).toBeUndefined();
			expect(
				h.rt.worktreeOf(wfId),
				"the worktree record must stay tracked",
			).toBeTruthy();
			expect(existsSync(wtPath), "the worktree directory must stay intact").toBe(
				true,
			);
			expect(
				existsSync(join(wtPath, "dist", "out.txt")),
				"the ignored deliverable must remain on disk",
			).toBe(true);

			// Cancel remains the explicit discard path.
			const cancelled = await h.rt.finishWf("boss", {
				wfId,
				outcome: "cancelled",
			});
			expect(cancelled.ok, cancelled.message).toBe(true);
			expect(h.rt.worktreeOf(wfId)).toBeUndefined();
			expect(existsSync(wtPath)).toBe(false);
			expect(
				readWorkflowHistory(h.paths).find((r) => r.id === wfId)?.status,
			).toBe("cancelled");
		});

		it("still completes a genuinely clean workflow without merge:true", async () => {
			const h = makeHarness("steward-wf-clean-finish-");
			const created = await h.rt.createWf("boss", {
				target: "w1",
				goal: "No-op clean step",
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId];
			await h.waitRunning("w1");
			const stepTask = wf()!.nodes.step!.taskId!;
			expect(h.deliverAs("w1", stepTask, "No changes needed", () => {}).ok).toBe(
				true,
			);
			await waitFor(
				() => wf()?.status === "awaiting_settlement",
				10_000,
				"clean workflow awaiting_settlement",
			);

			const fin = await h.rt.finishWf("boss", { wfId });
			expect(fin.ok, fin.message).toBe(true);
			expect(h.rt.worktreeOf(wfId)).toBeUndefined();
			expect(
				readWorkflowHistory(h.paths).find((r) => r.id === wfId)?.status,
			).toBe("completed");
		});
	});
});

describe("workflow-finish-merge-kept-scene", () => {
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

	function makeHarness(prefix: string) {
		const dir = initGitRepo(prefix);
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "w2", codename: "Bob", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string; error?: string }) => void>();
		const rt = new StewardRuntime({
			cwd: dir,
			deliverToBoss: () => true,
			idleCoalesceMs: 0,
			useConfigNotifyCoalesce: false,
		});
		trackRuntime(rt);
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		rt.pool.runTask = async (member: string) =>
			await new Promise<{ status: "done" | "failed"; text: string; error?: string }>((resolve) => {
				gates.set(member, resolve);
			});

		const waitRunning = (member: string) => waitFor(() => gates.has(member), 10_000, `member ${member} running`);
		const deliverAs = (member: string, taskId: string, summary: string, edit: () => void) => {
			edit();
			const sender = rt.reload().members[member]!;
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
								fields: { summary: string };
							},
						) => { ok: boolean; text?: string; version?: number };
					};
				}
			).delivery.deliverDeliverable(sender, {
				kind: "deliver",
				generation: sender.generation ?? 1,
				taskId,
				expectedVersion: nextVer,
				fields: { summary },
			});
			if (out.ok) {
				const done = gates.get(member);
				if (done) {
					gates.delete(member);
					done({ status: "done", text: summary });
				}
			}
			return out;
		};

		return { dir, paths, rt, waitRunning, deliverAs };
	}

	describe("finish_wf(merge:true) kept worktree scene", () => {
		it("refuses completion when squash keeps the worktree for unmerged history, then succeeds with no-ff", async () => {
			const h = makeHarness("steward-wf-merge-kept-scene-");
			const created = await h.rt.createWf("boss", {
				nodes: {
					writeA: { target: "w1", goal: "Edit a.ts to 2", writeScope: ["a.ts"] },
					writeB: { target: "w2", goal: "Revert a.ts to 1", writeScope: ["a.ts"] },
				},
				edges: ["writeA -> writeB"],
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId];

			// Two-step write pipeline whose net tree diff is zero but whose branch has two unique commits.
			await h.waitRunning("w1");
			const wtPath = h.rt.worktreeOf(wfId)!.path;
			const taskA = wf()!.nodes.writeA!.taskId!;
			expect(
				h.deliverAs("w1", taskA, "Set a.ts to 2", () => writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8")).ok,
			).toBe(true);
			await h.waitRunning("w2");
			const taskB = wf()!.nodes.writeB!.taskId!;
			expect(
				h.deliverAs("w2", taskB, "Revert a.ts to 1", () => writeFileSync(join(wtPath, "a.ts"), "export const a = 1;\n", "utf8")).ok,
			).toBe(true);
			await waitFor(() => wf()?.status === "awaiting_settlement", 10_000, "net-zero workflow awaiting_settlement");

			// Squash merge creates no commit while the branch still carries 2 unmerged commits: the scene is kept.
			const fin = await h.rt.finishWf("boss", { wfId, merge: true });
			expect(fin.ok, `a kept-scene merge must not report success: ${fin.message}`).toBe(false);
			expect(fin.results[0]?.ok).toBe(false);
			expect(fin.message).toContain("still has 2 commits");
			expect(wf()?.status, "the workflow must stay awaiting_settlement").toBe("awaiting_settlement");
			expect(readWorkflowHistory(h.paths).find((r) => r.id === wfId), "no completed archive may be written").toBeUndefined();
			expect(h.rt.worktreeOf(wfId), "the worktree record must stay tracked").toBeTruthy();
			expect(existsSync(wtPath), "the worktree directory must stay intact").toBe(true);

			// Retry with --no-ff absorbs the branch history and settles normally.
			const retried = await h.rt.finishWf("boss", { wfId, merge: true, strategy: "no-ff" });
			expect(retried.ok, retried.message).toBe(true);
			expect(retried.results[0]?.merged).toBe(true);
			const hist = readWorkflowHistory(h.paths).find((r) => r.id === wfId);
			expect(hist?.status).toBe("completed");
			expect(hist?.mergedAt).toBeTypeOf("number");
			expect(h.rt.worktreeOf(wfId)).toBeUndefined();
		});

		it("still completes a normal squash merge and records mergedAt", async () => {
			const h = makeHarness("steward-wf-merge-normal-squash-");
			const created = await h.rt.createWf("boss", { target: "w1", goal: "Edit a.ts to 3", writeScope: ["a.ts"] });
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId];
			await h.waitRunning("w1");
			const wtPath = h.rt.worktreeOf(wfId)!.path;
			const task = wf()!.nodes.step!.taskId!;
			expect(
				h.deliverAs("w1", task, "Set a.ts to 3", () => writeFileSync(join(wtPath, "a.ts"), "export const a = 3;\n", "utf8")).ok,
			).toBe(true);
			await waitFor(() => wf()?.status === "awaiting_settlement", 10_000, "normal workflow awaiting_settlement");

			const fin = await h.rt.finishWf("boss", { wfId, merge: true });
			expect(fin.ok, fin.message).toBe(true);
			expect(fin.results[0]?.merged).toBe(true);
			const hist = readWorkflowHistory(h.paths).find((r) => r.id === wfId);
			expect(hist?.status).toBe("completed");
			expect(hist?.mergedAt).toBeTypeOf("number");
			expect(h.rt.worktreeOf(wfId)).toBeUndefined();
			expect(readFileSync(join(h.dir, "a.ts"), "utf8")).toContain("export const a = 3;");
		});
	});
});
