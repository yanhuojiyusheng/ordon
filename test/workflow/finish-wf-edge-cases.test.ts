import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { withStateLock } from "../../src/project/lock.ts";
import { ordonPaths } from "../../src/project/paths.ts";
import { appointManager, createDepartment } from "../../src/team/department.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam, saveTeamNow } from "../../src/team/team.ts";
import { mutateWorkflowLedger, readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { recordTaskVerification } from "../../src/workflow/verification-store.ts";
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

		const rt = new OrdonRuntime({ cwd: dir, sessionId: "sess-finish-batch-refresh", deliverToBoss: () => {} });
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
		return freshTemplateRepo(prefix.replace(/^ordon-/, "").replace(/-+$/, "") || "git", { branch: "master", files: { "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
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
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string; error?: string }) => void>();
		const rt = new OrdonRuntime({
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
			const h = makeHarness("ordon-wf-drop-failure-");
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
		return freshTemplateRepo(prefix.replace(/^ordon-/, "").replace(/-+$/, "") || "git", { branch: "master", files: { "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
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
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string }) => void>();
		const rt = new OrdonRuntime({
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
			const h = makeHarness("ordon-wf-missing-wt-merge-");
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

			const prev = await h.rt.finishWf("boss", { wfId, merge: true, preview: true });
			expect(prev.preview).toBe(true);
			expect(prev.ok, `preview on a missing worktree directory must fail closed: ${prev.message}`).toBe(false);
			expect(prev.message).toContain("BLOCKED");
			expect(prev.message).toContain("missing on disk");
			expect(prev.messageZh).toContain("磁盘目录缺失");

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
			const h = makeHarness("ordon-wf-missing-wt-quiesce-");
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
			const h = makeHarness("ordon-wf-missing-wt-recover-");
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

			const prev = await h.rt.finishWf("boss", { wfId, merge: true, preview: true });
			expect(prev.preview).toBe(true);
			expect(prev.ok, `preview must match the crash-recovery retry: ${prev.message}`).toBe(true);
			expect(prev.message).toContain("READY");
			expect(prev.message).toContain("Recovery");
			expect(prev.message).toContain("will not merge again");
			expect(prev.messageZh).toContain("不会再次合入");
			expect(h.rt.worktreeOf(wfId), "preview must not recreate the worktree record").toBeUndefined();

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
		return freshTemplateRepo(prefix.replace(/^ordon-/, "").replace(/-+$/, "") || "git", { branch: "master", files: { ".gitignore": "dist/\n", "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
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
		const paths = ordonPaths(dir);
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
		const rt = new OrdonRuntime({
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
			const h = makeHarness("ordon-wf-ignored-deliverable-");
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
			// Read-only preview must agree with the actual non-merge settlement refusal.
			const prev = await h.rt.finishWf("boss", { wfId, preview: true });
			expect(prev.preview).toBe(true);
			expect(prev.ok, `preview must block on ignored deliverables: ${prev.message}`).toBe(false);
			expect(prev.message).toContain("[FINISH PREVIEW]");
			expect(prev.message).toContain("BLOCKED");
			expect(prev.message).toContain("ignored deliverables");
			expect(prev.messageZh).toContain("被忽略");
			expect(wf()?.status, "preview must not modify the ledger").toBe("awaiting_settlement");
			expect(existsSync(join(wtPath, "dist", "out.txt")), "preview must not delete the deliverable").toBe(true);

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
			const h = makeHarness("ordon-wf-clean-finish-");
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

			const prev = await h.rt.finishWf("boss", { wfId, preview: true });
			expect(prev.preview).toBe(true);
			expect(prev.ok, `clean worktree preview must be READY: ${prev.message}`).toBe(true);
			expect(prev.message).toContain("READY");
			expect(prev.messageZh).toMatch(/[\u4e00-\u9fff]/);
			expect(wf()?.status, "preview must not modify the ledger").toBe("awaiting_settlement");
			expect(h.rt.worktreeOf(wfId)).toBeTruthy();

			const fin = await h.rt.finishWf("boss", { wfId });
			expect(fin.ok, fin.message).toBe(true);
			expect(h.rt.worktreeOf(wfId)).toBeUndefined();
			expect(
				readWorkflowHistory(h.paths).find((r) => r.id === wfId)?.status,
			).toBe("completed");
		});

		it("blocks preview and non-merge settlement on a dirty pipeline worktree, keeping the scene", async () => {
			const h = makeHarness("ordon-wf-dirty-preview-");
			const created = await h.rt.createWf("boss", {
				target: "w1",
				goal: "No-op clean step",
			});
			expect(created.ok, created.message).toBe(true);
			const wfId = created.wfId!;
			const wf = () => readWorkflowLedger(h.paths).workflows[wfId];
			await h.waitRunning("w1");
			const wtPath = h.rt.worktreeOf(wfId)!.path;
			const stepTask = wf()!.nodes.step!.taskId!;
			expect(h.deliverAs("w1", stepTask, "No changes needed", () => {}).ok).toBe(true);
			await waitFor(
				() => wf()?.status === "awaiting_settlement",
				10_000,
				"clean workflow awaiting_settlement",
			);

			// Leave an uncommitted change in the worktree; a non-merge settle must refuse it.
			writeFileSync(join(wtPath, "a.ts"), "export const a = 2;\n", "utf8");

			const prev = await h.rt.finishWf("boss", { wfId, preview: true });
			expect(prev.preview).toBe(true);
			expect(prev.ok, `dirty worktree preview must block: ${prev.message}`).toBe(false);
			expect(prev.message).toContain("BLOCKED");
			expect(prev.message).toContain("still has unmerged changes");
			expect(prev.messageZh).toContain("未合入的改动");
			expect(wf()?.status, "preview must not modify the ledger").toBe("awaiting_settlement");
			expect(h.rt.worktreeOf(wfId), "preview must not drop the worktree record").toBeTruthy();
			expect(existsSync(wtPath), "preview must not delete the worktree").toBe(true);

			const fin = await h.rt.finishWf("boss", { wfId });
			expect(fin.ok, `dirty worktree must be refused: ${fin.message}`).toBe(false);
			expect(fin.message).toContain("still has unmerged changes");
			expect(wf()?.status).toBe("awaiting_settlement");
			expect(existsSync(join(wtPath, "a.ts"))).toBe(true);
		});

		it("blocks merge:true preview when the pipeline worktree holds ignored deliverables the merge will keep", async () => {
			const h = makeHarness("ordon-wf-merge-ignored-preview-");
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

			const prev = await h.rt.finishWf("boss", { wfId, merge: true, preview: true });
			expect(prev.preview).toBe(true);
			expect(prev.ok, `merge preview must block on kept ignored deliverables: ${prev.message}`).toBe(false);
			expect(prev.message).toContain("BLOCKED");
			expect(prev.message).toContain("ignored deliverables");
			expect(prev.messageZh).toContain("被忽略");
			expect(wf()?.status, "preview must not modify the ledger").toBe("awaiting_settlement");
			expect(existsSync(join(wtPath, "dist", "out.txt"))).toBe(true);

			const fin = await h.rt.finishWf("boss", { wfId, merge: true });
			expect(fin.ok, `merge must keep the scene for ignored deliverables: ${fin.message}`).toBe(false);
			expect(fin.message).toContain("kept");
			expect(wf()?.status).toBe("awaiting_settlement");
			expect(existsSync(join(wtPath, "dist", "out.txt"))).toBe(true);
		});
	});
});

describe("workflow-finish-merge-kept-scene", () => {
	function initGitRepo(prefix: string): string {
		return freshTemplateRepo(prefix.replace(/^ordon-/, "").replace(/-+$/, "") || "git", { branch: "master", files: { "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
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
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Ada", role: "worker", department: "" },
			{ name: "w2", codename: "Bob", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string; error?: string }) => void>();
		const rt = new OrdonRuntime({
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
			const h = makeHarness("ordon-wf-merge-kept-scene-");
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
			const h = makeHarness("ordon-wf-merge-normal-squash-");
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

describe("finish-wf-department-one-shot-merge", () => {
	function runGit(cwd: string, args: string[]): string {
		return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
	}

	function seedDeptWorkflow(
		paths: Parameters<typeof mutateWorkflowLedger>[0],
		opts: {
			wfId: string;
			name?: string;
			owner?: string;
			ownerDepartment?: string;
			parentWfId?: string;
			manager: string;
			deptWorktreeId: string;
			deptPath: string;
			deptBranch: string;
			taskId?: string;
			status?: "awaiting_settlement" | "running";
		},
	): void {
		const now = Date.now();
		const taskId = opts.taskId ?? `${opts.wfId}-mgr`;
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows[opts.wfId] = {
				version: 3,
				id: opts.wfId,
				...(opts.name ? { name: opts.name } : {}),
				owner: opts.owner ?? "boss",
				ownerDepartment: opts.ownerDepartment ?? "root",
				...(opts.parentWfId ? { parentWfId: opts.parentWfId } : {}),
				round: 1,
				reworkCount: 0,
				contributors: [opts.manager],
				workspace: {
					kind: "department",
					worktreeId: opts.deptWorktreeId,
					path: opts.deptPath,
					branch: opts.deptBranch,
				},
				entryNodes: ["step"],
				outputNodes: ["step"],
				status: opts.status ?? "awaiting_settlement",
				nodes: {
					step: {
						id: "step",
						kind: "agent",
						state: "done",
						pipe: "summary",
						target: opts.manager,
						assignedMember: opts.manager,
						taskId,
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

	function setupDeptRepo(prefix: string, extraFiles?: Record<string, string>) {
		const dir = freshTemplateRepo(prefix, {
			branch: "master",
			files: { "editor.ts": "export const line0 = 0;\n", ...(extraFiles ?? {}) },
			userName: "Test",
			userEmail: "test@example.com",
			commitMessage: "init",
		});
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "mweb", codename: "WebLead", role: "manager", department: "web" },
			{ name: "wweb", codename: "WebDev", role: "worker", department: "web" },
		]);
		saveTeam(paths, team);
		const rt = new OrdonRuntime({ cwd: dir, sessionId: `sess-${prefix}`, deliverToBoss: () => {} });
		trackRuntime(rt);
		stubPool(rt);
		const deptRes = rt.ensureDepartmentWorktree("web", { owner: "mweb" });
		expect(deptRes.ok, deptRes.message).toBe(true);
		const deptWt = deptRes.ok ? deptRes.record : undefined;
		expect(deptWt).toBeDefined();
		return { dir, paths, rt, deptWt: deptWt! };
	}

	it("merges only the target department workflow (squash + custom message), excludes sibling deliveries, and keeps dept worktree open", async () => {
		const { dir, paths, rt, deptWt } = setupDeptRepo("dept-one-shot-isolated");
		const baseBefore = runGit(dir, ["rev-parse", "HEAD"]);

		// Two independent Boss -> web manager workflows coexist on dept-web.
		seedDeptWorkflow(paths, {
			wfId: "wf-a00001",
			name: "Fix editor cursor",
			manager: "mweb",
			deptWorktreeId: deptWt.taskId,
			deptPath: deptWt.path,
			deptBranch: deptWt.branch,
		});
		seedDeptWorkflow(paths, {
			wfId: "wf-b00002",
			name: "Add sidebar panel",
			manager: "mweb",
			deptWorktreeId: deptWt.taskId,
			deptPath: deptWt.path,
			deptBranch: deptWt.branch,
		});

		// Record child workflow lineage for wf-a00001 (2 commits on dept-web) and wf-b00002 (1 commit on dept-web).
		writeFileSync(join(deptWt.path, "cursor.ts"), "export const cursor = 1;\n", "utf8");
		runGit(deptWt.path, ["add", "cursor.ts"]);
		runGit(deptWt.path, ["commit", "-m", "fix(editor): cursor core\n\nOrdon-Unit: wf-a00001"]);

		writeFileSync(join(deptWt.path, "sidebar.ts"), "export const sidebar = true;\n", "utf8");
		runGit(deptWt.path, ["add", "sidebar.ts"]);
		runGit(deptWt.path, ["commit", "-m", "feat(sidebar): panel\n\nOrdon-Unit: wf-b00002"]);

		writeFileSync(join(deptWt.path, "cursor.ts"), "export const cursor = 2;\n", "utf8");
		runGit(deptWt.path, ["add", "cursor.ts"]);
		runGit(deptWt.path, ["commit", "-m", "fix(editor): cursor polish\n\nOrdon-Unit: wf-a00001"]);

		// strategy: "no-ff" must fail closed while sibling wf-b00002 is unaccepted.
		const noFfRefused = await rt.finishWf("boss", {
			wfId: "wf-a00001",
			outcome: "done",
			merge: true,
			strategy: "no-ff",
		});
		expect(noFfRefused.ok).toBe(false);
		expect(noFfRefused.message).toContain("no-ff");
		expect(runGit(dir, ["rev-parse", "HEAD"])).toBe(baseBefore);

		// One-shot squash merge of wf-a00001 only.
		const resA = await rt.finishWf("boss", {
			wfId: "wf-a00001",
			outcome: "done",
			merge: true,
			strategy: "squash",
			message: "fix(editor): stabilize cursor movement",
		});
		expect(resA.ok, resA.message).toBe(true);
		expect(resA.results[0]?.merged).toBe(true);
		expect(runGit(dir, ["rev-list", "--count", `${baseBefore}..HEAD`])).toBe("1");
		expect(runGit(dir, ["log", "-1", "--format=%s"])).toBe("fix(editor): stabilize cursor movement");
		expect(readFileSync(join(dir, "cursor.ts"), "utf8")).toContain("export const cursor = 2;");
		expect(existsSync(join(dir, "sidebar.ts")), "unaccepted sibling wf-b00002 MUST NOT land").toBe(false);
		// Standing dept worktree stays open!
		expect(rt.worktreeOf(deptWt.taskId)).toBeDefined();
		expect(existsSync(deptWt.path)).toBe(true);
		// wf-a00001 archived with mergedAt; wf-b00002 stays awaiting_settlement.
		const histA = readWorkflowHistory(paths).find((h) => h.id === "wf-a00001");
		expect(histA?.status).toBe("completed");
		expect(histA?.mergedAt).toBeTypeOf("number");
		expect(readWorkflowLedger(paths).workflows["wf-b00002"]?.status).toBe("awaiting_settlement");

		// Now accept and merge wf-b00002 cleanly; dept worktree still stays open per policy!
		const resB = await rt.finishWf("boss", {
			wfId: "wf-b00002",
			outcome: "done",
			merge: true,
			strategy: "squash",
			message: "feat(sidebar): add panel",
		});
		expect(resB.ok, resB.message).toBe(true);
		expect(existsSync(join(dir, "sidebar.ts"))).toBe(true);
		expect(rt.worktreeOf(deptWt.taskId)).toBeDefined();
	});

	it("fails closed when the department worktree is dirty or has ambiguous unattributed commits", async () => {
		const { dir, paths, rt, deptWt } = setupDeptRepo("dept-one-shot-failclosed");
		const baseBefore = runGit(dir, ["rev-parse", "HEAD"]);

		seedDeptWorkflow(paths, {
			wfId: "wf-dirty1",
			manager: "mweb",
			deptWorktreeId: deptWt.taskId,
			deptPath: deptWt.path,
			deptBranch: deptWt.branch,
		});
		seedDeptWorkflow(paths, {
			wfId: "wf-other1",
			manager: "mweb",
			deptWorktreeId: deptWt.taskId,
			deptPath: deptWt.path,
			deptBranch: deptWt.branch,
		});

		writeFileSync(join(deptWt.path, "owned.ts"), "export const x = 1;\n", "utf8");
		runGit(deptWt.path, ["add", "owned.ts"]);
		runGit(deptWt.path, ["commit", "-m", "feat: owned\n\nOrdon-Unit: wf-dirty1"]);

		// 1) Dirty file in dept worktree -> refused, master untouched, workflow still awaiting_settlement.
		writeFileSync(join(deptWt.path, "wip.ts"), "export const wip = true;\n", "utf8");
		const dirtyRes = await rt.finishWf("boss", { wfId: "wf-dirty1", outcome: "done", merge: true });
		expect(dirtyRes.ok).toBe(false);
		expect(dirtyRes.message).toContain("uncommitted changes");
		expect(runGit(dir, ["rev-parse", "HEAD"])).toBe(baseBefore);
		expect(readWorkflowLedger(paths).workflows["wf-dirty1"]?.status).toBe("awaiting_settlement");
		rmSync(join(deptWt.path, "wip.ts"));

		// 2) Unattributed manual commit while wf-other1 is open -> fail closed.
		writeFileSync(join(deptWt.path, "mystery.ts"), "export const m = 1;\n", "utf8");
		runGit(deptWt.path, ["add", "mystery.ts"]);
		runGit(deptWt.path, ["commit", "-m", "manual tweak without trailer"]);
		const ambigRes = await rt.finishWf("boss", { wfId: "wf-dirty1", outcome: "done", merge: true });
		expect(ambigRes.ok).toBe(false);
		expect(ambigRes.message).toContain("unattributed commit");
		expect(runGit(dir, ["rev-parse", "HEAD"])).toBe(baseBefore);
	});

	it("blocks merging a unit that depends on an unaccepted sibling unit and reports downstream dependents when the prerequisite merges", async () => {
		const { dir, paths, rt, deptWt } = setupDeptRepo("dept-one-shot-deps");

		seedDeptWorkflow(paths, {
			wfId: "wf-base01",
			manager: "mweb",
			deptWorktreeId: deptWt.taskId,
			deptPath: deptWt.path,
			deptBranch: deptWt.branch,
		});
		seedDeptWorkflow(paths, {
			wfId: "wf-dep002",
			manager: "mweb",
			deptWorktreeId: deptWt.taskId,
			deptPath: deptWt.path,
			deptBranch: deptWt.branch,
		});

		// wf-base01 creates shared.ts; wf-dep002 edits shared.ts (patch dependency!).
		writeFileSync(join(deptWt.path, "shared.ts"), "export const a = 1;\nexport const b = 2;\n", "utf8");
		runGit(deptWt.path, ["add", "shared.ts"]);
		runGit(deptWt.path, ["commit", "-m", "feat: base\n\nOrdon-Unit: wf-base01"]);

		writeFileSync(join(deptWt.path, "shared.ts"), "export const a = 1;\nexport const b = 20;\nexport const c = 3;\n", "utf8");
		runGit(deptWt.path, ["add", "shared.ts"]);
		runGit(deptWt.path, ["commit", "-m", "feat: dependent\n\nOrdon-Unit: wf-dep002"]);

		// Merging wf-dep002 alone MUST fail closed because wf-base01 is unaccepted.
		const blocked = await rt.finishWf("boss", { wfId: "wf-dep002", outcome: "done", merge: true });
		expect(blocked.ok).toBe(false);
		expect(blocked.message).toContain("wf-base01");
		expect(existsSync(join(dir, "shared.ts"))).toBe(false);

		// Merging wf-base01 succeeds and reports that wf-dep002 was unblocked!
		const mergedBase = await rt.finishWf("boss", { wfId: "wf-base01", outcome: "done", merge: true });
		expect(mergedBase.ok, mergedBase.message).toBe(true);
		expect(mergedBase.message).toContain("wf-dep002");
		expect(readFileSync(join(dir, "shared.ts"), "utf8")).toContain("export const b = 2;");

		// Now wf-dep002 merges cleanly!
		const mergedDep = await rt.finishWf("boss", { wfId: "wf-dep002", outcome: "done", merge: true });
		expect(mergedDep.ok, mergedDep.message).toBe(true);
		expect(readFileSync(join(dir, "shared.ts"), "utf8")).toContain("export const c = 3;");
	});

	it("handles nested departments (blocks until child dept merges into parent, then merges cleanly to root)", async () => {
		const dir = freshTemplateRepo("dept-one-shot-nested", {
			branch: "master",
			files: { "root.ts": "export const root = 1;\n" },
			userName: "Test",
			userEmail: "test@example.com",
			commitMessage: "init",
		});
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "meng", codename: "EngLead", role: "manager", department: "eng" },
			{ name: "mui", codename: "UiLead", role: "worker", department: "eng" },
		]);
		createDepartment(team, paths, { name: "ui", manager: "mui", parent: "eng" });
		saveTeam(paths, team);

		const rt = new OrdonRuntime({ cwd: dir, sessionId: "sess-nested-dept", deliverToBoss: () => {} });
		trackRuntime(rt);
		stubPool(rt);

		const parentRes = rt.ensureDepartmentWorktree("eng", { owner: "meng" });
		expect(parentRes.ok, parentRes.message).toBe(true);
		const parentWt = parentRes.ok ? parentRes.record : undefined;
		const childRes = rt.ensureDepartmentWorktree("ui", { owner: "mui" });
		expect(childRes.ok, childRes.message).toBe(true);
		const childWt = childRes.ok ? childRes.record : undefined;
		expect(parentWt && childWt).toBeTruthy();

		seedDeptWorkflow(paths, {
			wfId: "wf-eng001",
			name: "Ship UI feature",
			owner: "boss",
			ownerDepartment: "root",
			manager: "meng",
			deptWorktreeId: parentWt!.taskId,
			deptPath: parentWt!.path,
			deptBranch: parentWt!.branch,
			taskId: "wf-eng001-mgr",
		});
		seedDeptWorkflow(paths, {
			wfId: "wf-ui0002",
			name: "Build UI widget",
			owner: "meng",
			ownerDepartment: "eng",
			parentWfId: "wf-eng001-mgr",
			manager: "mui",
			deptWorktreeId: childWt!.taskId,
			deptPath: childWt!.path,
			deptBranch: childWt!.branch,
			taskId: "wf-ui0002-mgr",
		});

		writeFileSync(join(childWt!.path, "widget.ts"), "export const widget = 42;\n", "utf8");
		runGit(childWt!.path, ["add", "widget.ts"]);
		runGit(childWt!.path, ["commit", "-m", "feat(ui): widget\n\nOrdon-Unit: wf-ui0002"]);

		// Boss cannot merge wf-eng001 while child workflow wf-ui0002 is still open & unmerged.
		const blockedParent = await rt.finishWf("boss", { wfId: "wf-eng001", outcome: "done", merge: true });
		expect(blockedParent.ok).toBe(false);
		expect(blockedParent.message).toContain("wf-ui0002");

		// Parent manager `meng` merges nested child `wf-ui0002` into `dept-eng` via one-shot finish_wf!
		const mergedChild = await rt.finishWf("meng", { wfId: "wf-ui0002", outcome: "done", merge: true });
		expect(mergedChild.ok, mergedChild.message).toBe(true);
		expect(existsSync(join(parentWt!.path, "widget.ts"))).toBe(true);
		expect(existsSync(join(dir, "widget.ts"))).toBe(false);

		// Now Boss merges `wf-eng001` cleanly into root `master`!
		const mergedParent = await rt.finishWf("boss", {
			wfId: "wf-eng001",
			outcome: "done",
			merge: true,
			strategy: "squash",
			message: "feat(eng): ship UI widget",
		});
		expect(mergedParent.ok, mergedParent.message).toBe(true);
		expect(readFileSync(join(dir, "widget.ts"), "utf8")).toContain("export const widget = 42;");
	});

	it("auto-recognizes, CAS-verifies, and cleans up a matching verified integration snapshot on finish_wf({ merge: true })", async () => {
		const { dir, paths, rt, deptWt } = setupDeptRepo("dept-one-shot-snap");

		seedDeptWorkflow(paths, {
			wfId: "wf-snap01",
			name: "Verified editor fix",
			manager: "mweb",
			deptWorktreeId: deptWt.taskId,
			deptPath: deptWt.path,
			deptBranch: deptWt.branch,
		});
		writeFileSync(join(deptWt.path, "verified.ts"), "export const ok = true;\n", "utf8");
		runGit(deptWt.path, ["add", "verified.ts"]);
		runGit(deptWt.path, ["commit", "-m", "fix(editor): verified fix\n\nOrdon-Unit: wf-snap01"]);

		// Create an integration snapshot for wf-snap01 and attach a passing verification record on its exact tree.
		const snapRes = rt.createIntegrationSnapshot([deptWt.taskId], {
			owner: "boss",
			strategy: "linear",
			units: ["wf-snap01"],
		});
		expect(snapRes.ok, snapRes.message).toBe(true);
		const snapId = snapRes.record!.taskId;
		const snapTree = snapRes.record!.snapshotMeta!.treeSha!;
		recordTaskVerification(paths, snapId, {
			command: "pnpm test",
			normalizedCommand: "pnpm test",
			relCwd: ".",
			ok: true,
			exitCode: 0,
			durationMs: 120,
			source: "bg",
			fingerprint: `tree:${snapTree}`,
			contentDigest: `git:${snapTree}`,
			at: Date.now(),
		});

		const fin = await rt.finishWf("boss", {
			wfId: "wf-snap01",
			outcome: "done",
			merge: true,
			strategy: "squash",
			message: "fix(editor): verified via snapshot",
		});
		expect(fin.ok, fin.message).toBe(true);
		expect(fin.message).toContain(snapId);
		expect(rt.worktreeOf(snapId), "consumed verified snapshot must be cleaned up automatically").toBeUndefined();
		expect(readFileSync(join(dir, "verified.ts"), "utf8")).toContain("export const ok = true;");
	});

	it("previews and settles a department workflow WITHOUT merge even when the department worktree is dirty or other units are unlanded", async () => {
		const { paths, rt, deptWt } = setupDeptRepo("dept-nonmerge-preview-ready");
		seedDeptWorkflow(paths, {
			wfId: "wf-settle1",
			name: "Settle only",
			manager: "mweb",
			deptWorktreeId: deptWt.taskId,
			deptPath: deptWt.path,
			deptBranch: deptWt.branch,
		});
		seedDeptWorkflow(paths, {
			wfId: "wf-other9",
			name: "Other pending work",
			manager: "mweb",
			deptWorktreeId: deptWt.taskId,
			deptPath: deptWt.path,
			deptBranch: deptWt.branch,
		});
		// Unaccepted sibling unit AND uncommitted dept worktree file would block a merge, but a plain settle leaves the
		// standing department worktree untouched and must stay READY.
		writeFileSync(join(deptWt.path, "other.ts"), "export const other = 1;\n", "utf8");
		runGit(deptWt.path, ["add", "other.ts"]);
		runGit(deptWt.path, ["commit", "-m", "feat: other\n\nOrdon-Unit: wf-other9"]);
		writeFileSync(join(deptWt.path, "wip.ts"), "export const wip = true;\n", "utf8");

		const prev = await rt.finishWf("boss", { wfId: "wf-settle1", preview: true });
		expect(prev.preview).toBe(true);
		expect(prev.ok, `department non-merge preview must be READY: ${prev.message}`).toBe(true);
		expect(prev.message).toContain("READY");
		expect(prev.messageZh).toContain("直接结算");
		expect(readWorkflowLedger(paths).workflows["wf-settle1"]?.status).toBe("awaiting_settlement");
		expect(existsSync(join(deptWt.path, "wip.ts"))).toBe(true);

		const fin = await rt.finishWf("boss", { wfId: "wf-settle1", outcome: "done" });
		expect(fin.ok, `department non-merge settlement must succeed: ${fin.message}`).toBe(true);
		expect(readWorkflowHistory(paths).find((h) => h.id === "wf-settle1")?.status).toBe("completed");
		expect(rt.worktreeOf(deptWt.taskId), "standing dept worktree must stay open").toBeDefined();
		expect(existsSync(join(deptWt.path, "wip.ts")), "dept worktree uncommitted work must stay intact").toBe(true);
	});

	it("batch preview reports that items are evaluated independently against current state", async () => {
		const { paths, rt, deptWt } = setupDeptRepo("dept-batch-preview-note");
		seedDeptWorkflow(paths, {
			wfId: "wf-batch-a",
			manager: "mweb",
			deptWorktreeId: deptWt.taskId,
			deptPath: deptWt.path,
			deptBranch: deptWt.branch,
		});
		seedDeptWorkflow(paths, {
			wfId: "wf-batch-b",
			manager: "mweb",
			deptWorktreeId: deptWt.taskId,
			deptPath: deptWt.path,
			deptBranch: deptWt.branch,
		});
		const prev = await rt.finishWf("boss", {
			items: [{ wfId: "wf-batch-a" }, { wfId: "wf-batch-b" }],
			preview: true,
		});
		expect(prev.preview).toBe(true);
		expect(prev.results.length).toBe(2);
		expect(prev.message).toContain("independently");
		expect(prev.messageZh).toContain("独立判断");
		expect(prev.messageZh).toContain("先处理前置工作流，再处理依赖它的工作流");
	});

	it("supports read-only finish_wf({ merge: true, preview: true }) for department deliveries (diff breakdown, checks, reviewer, snapshot, excluded siblings) with zero side effects", async () => {
		const { dir, paths, rt, deptWt } = setupDeptRepo("dept-preview-ready");
		const baseHeadBefore = runGit(dir, ["rev-parse", "HEAD"]);

		seedDeptWorkflow(paths, {
			wfId: "wf-prev01",
			name: "Fix editor save",
			manager: "mweb",
			deptWorktreeId: deptWt.taskId,
			deptPath: deptWt.path,
			deptBranch: deptWt.branch,
		});
		seedDeptWorkflow(paths, {
			wfId: "wf-prev02",
			name: "Other pending work",
			manager: "mweb",
			deptWorktreeId: deptWt.taskId,
			deptPath: deptWt.path,
			deptBranch: deptWt.branch,
		});

		// Attach a reviewer pass verdict on an archived child workflow owned by wf-prev01.
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows["wf-prev01"]!.nodes.review = {
				id: "review",
				kind: "agent",
				state: "passed",
				verdict: "pass",
				pipe: "summary",
				target: "lu",
				assignedMember: "lu",
				activations: 1,
				updatedAt: Date.now(),
			};
			ledger.workflows["wf-prev01"]!.nodeOrder.push("review");
			markDirty();
		});

		// Source + test changes for wf-prev01, plus an unrelated sibling wf-prev02 commit.
		mkdirSync(join(deptWt.path, "src"), { recursive: true });
		mkdirSync(join(deptWt.path, "test"), { recursive: true });
		writeFileSync(join(deptWt.path, "src", "save.ts"), "export function save() {\n  return true;\n}\n", "utf8");
		writeFileSync(join(deptWt.path, "test", "save.test.ts"), "import { save } from '../src/save';\nconsole.log(save());\n", "utf8");
		runGit(deptWt.path, ["add", "src/save.ts", "test/save.test.ts"]);
		runGit(deptWt.path, ["commit", "-m", "fix(editor): save handler\n\nOrdon-Unit: wf-prev01"]);

		writeFileSync(join(deptWt.path, "src", "other.ts"), "export const other = 1;\n", "utf8");
		runGit(deptWt.path, ["add", "src/other.ts"]);
		runGit(deptWt.path, ["commit", "-m", "feat: unrelated\n\nOrdon-Unit: wf-prev02"]);

		recordTaskVerification(paths, "wf-prev01", {
			command: "pnpm check",
			normalizedCommand: "pnpm check",
			relCwd: ".",
			ok: true,
			exitCode: 0,
			durationMs: 250,
			source: "host",
			fingerprint: "fp-prev01",
			summary: [
				{ name: "typecheck", status: "pass" },
				{ name: "lint", status: "pass" },
				{ name: "tests", status: "167 passed" },
			],
			at: Date.now(),
		});

		const prev = await rt.finishWf("boss", {
			wfId: "wf-prev01",
			merge: true,
			preview: true,
		});
		expect(prev.ok, prev.message).toBe(true);
		expect(prev.preview).toBe(true);
		expect(prev.message).toContain("[FINISH PREVIEW]");
		expect(prev.message).toContain("Modified files");
		expect(prev.message).toContain("Source diff");
		expect(prev.message).toContain("Tests diff");
		expect(prev.message).toContain("✓ lu");
		expect(prev.message).toContain("Typecheck");
		expect(prev.message).toContain("Lint");
		expect(prev.message).toContain("167 passed");
		expect(prev.message).toContain("excluded (1 held on");
		expect(prev.message).toContain("wf-prev02");
		expect(prev.message).toContain("READY");
		expect(prev.messageZh).toBeTruthy();
		expect(prev.messageZh).toContain("web");
		expect(prev.messageZh).toContain("wf-prev02");
		expect(prev.messageZh).toMatch(/[\u4e00-\u9fff]/);

		// Zero side effects: master HEAD, dept worktree, and workflow ledger remain untouched!
		expect(runGit(dir, ["rev-parse", "HEAD"])).toBe(baseHeadBefore);
		expect(readWorkflowLedger(paths).workflows["wf-prev01"]?.status).toBe("awaiting_settlement");
		expect(readWorkflowHistory(paths).find((h) => h.id === "wf-prev01")).toBeUndefined();

		// Conflict preview: advance master on conflicting src/save.ts -> preview reports BLOCKED + CONFLICT without mutating anything.
		mkdirSync(join(dir, "src"), { recursive: true });
		writeFileSync(join(dir, "src", "save.ts"), "export function save() {\n  return 'conflict';\n}\n", "utf8");
		runGit(dir, ["add", "src/save.ts"]);
		runGit(dir, ["commit", "-m", "main conflicting edit"]);
		const headAfterConflictCommit = runGit(dir, ["rev-parse", "HEAD"]);

		const conflictPrev = await rt.finishWf("boss", {
			wfId: "wf-prev01",
			merge: true,
			preview: true,
		});
		expect(conflictPrev.ok).toBe(false);
		expect(conflictPrev.preview).toBe(true);
		expect(conflictPrev.message).toContain("CONFLICT");
		expect(conflictPrev.message).toContain("src/save.ts");
		expect(conflictPrev.message).toContain("BLOCKED");
		expect(conflictPrev.messageZh).toMatch(/[\u4e00-\u9fff]/);
		expect(conflictPrev.messageZh).toContain("src/save.ts");
		expect(runGit(dir, ["rev-parse", "HEAD"])).toBe(headAfterConflictCommit);
		expect(readWorkflowLedger(paths).workflows["wf-prev01"]?.status).toBe("awaiting_settlement");
	});

	it("blocks department merge preview and settlement when the main directory has uncommitted changes", async () => {
		const { dir, paths, rt, deptWt } = setupDeptRepo("dept-target-dirty");
		seedDeptWorkflow(paths, {
			wfId: "wf-depdirty",
			manager: "mweb",
			deptWorktreeId: deptWt.taskId,
			deptPath: deptWt.path,
			deptBranch: deptWt.branch,
		});
		writeFileSync(join(deptWt.path, "cursor.ts"), "export const cursor = 1;\n", "utf8");
		runGit(deptWt.path, ["add", "cursor.ts"]);
		runGit(deptWt.path, ["commit", "-m", "feat: cursor\n\nOrdon-Unit: wf-depdirty"]);
		writeFileSync(join(dir, "dirty-target.ts"), "export const dirty = 1;\n", "utf8");
		const baseBefore = runGit(dir, ["rev-parse", "HEAD"]);

		const prev = await rt.finishWf("boss", { wfId: "wf-depdirty", merge: true, preview: true });
		expect(prev.preview).toBe(true);
		expect(prev.ok, `department preview must block on dirty main directory: ${prev.message}`).toBe(false);
		expect(prev.message).toContain("BLOCKED");
		expect(prev.message).toContain("the main directory has uncommitted changes");
		expect(prev.messageZh).toContain("主目录存在未提交的改动");
		expect(runGit(dir, ["rev-parse", "HEAD"])).toBe(baseBefore);

		const fin = await rt.finishWf("boss", { wfId: "wf-depdirty", merge: true });
		expect(fin.ok, `department merge must refuse dirty main directory: ${fin.message}`).toBe(false);
		expect(fin.message).toContain("uncommitted changes");
		expect(readWorkflowLedger(paths).workflows["wf-depdirty"]?.status).toBe("awaiting_settlement");
	});

	it("blocks department no-ff preview and settlement when branch commits touch Ordon state, while squash replay stays allowed", async () => {
		const { dir, paths, rt, deptWt } = setupDeptRepo("dept-target-state-commit");
		seedDeptWorkflow(paths, {
			wfId: "wf-depstate",
			manager: "mweb",
			deptWorktreeId: deptWt.taskId,
			deptPath: deptWt.path,
			deptBranch: deptWt.branch,
		});
		mkdirSync(join(deptWt.path, ".pi", "ordon"), { recursive: true });
		writeFileSync(join(deptWt.path, ".pi", "ordon", "state.txt"), "state\n", "utf8");
		writeFileSync(join(deptWt.path, "cursor.ts"), "export const cursor = 2;\n", "utf8");
		runGit(deptWt.path, ["add", "cursor.ts"]);
		runGit(deptWt.path, ["add", "-f", ".pi/ordon/state.txt"]);
		runGit(deptWt.path, ["commit", "-m", "feat: cursor with state\n\nOrdon-Unit: wf-depstate"]);
		const baseBefore = runGit(dir, ["rev-parse", "HEAD"]);

		const noFfPrev = await rt.finishWf("boss", { wfId: "wf-depstate", merge: true, strategy: "no-ff", preview: true });
		expect(noFfPrev.preview).toBe(true);
		expect(noFfPrev.ok, `department no-ff preview must block state commits: ${noFfPrev.message}`).toBe(false);
		expect(noFfPrev.message).toContain("selected department commits touch Ordon state");
		expect(noFfPrev.messageZh).toContain("Ordon 状态文件");
		expect(runGit(dir, ["rev-parse", "HEAD"])).toBe(baseBefore);

		const noFfFin = await rt.finishWf("boss", { wfId: "wf-depstate", merge: true, strategy: "no-ff" });
		expect(noFfFin.ok, `department no-ff merge must refuse state commits: ${noFfFin.message}`).toBe(false);
		expect(noFfFin.message).toContain("touch Ordon state");
		expect(readWorkflowLedger(paths).workflows["wf-depstate"]?.status).toBe("awaiting_settlement");

		// Squash replays only selected units; it does not inspect whole-branch state history, so preview and merge stay allowed.
		const squashPrev = await rt.finishWf("boss", { wfId: "wf-depstate", merge: true, strategy: "squash", preview: true });
		expect(squashPrev.preview).toBe(true);
		expect(squashPrev.ok, `department squash preview must stay ready: ${squashPrev.message}`).toBe(true);
		expect(squashPrev.message).toContain("READY");
	});

	it("uses the department record baseline for preview target branch checks when the main directory is on another branch", async () => {
		const { dir, paths, rt, deptWt } = setupDeptRepo("dept-preview-record-baseline");
		seedDeptWorkflow(paths, {
			wfId: "wf-depbranch",
			manager: "mweb",
			deptWorktreeId: deptWt.taskId,
			deptPath: deptWt.path,
			deptBranch: deptWt.branch,
		});
		writeFileSync(join(deptWt.path, "cursor.ts"), "export const cursor = 3;\n", "utf8");
		runGit(deptWt.path, ["add", "cursor.ts"]);
		runGit(deptWt.path, ["commit", "-m", "feat: cursor\n\nOrdon-Unit: wf-depbranch"]);
		runGit(dir, ["checkout", "-b", "other"]);
		const baseBefore = runGit(dir, ["rev-parse", "HEAD"]);

		const prev = await rt.finishWf("boss", { wfId: "wf-depbranch", merge: true, preview: true });
		expect(prev.preview).toBe(true);
		expect(prev.ok, `department preview must use the record baseline: ${prev.message}`).toBe(false);
		expect(prev.message).toContain("BLOCKED");
		expect(prev.message).toContain(
			`the baseline is ${deptWt.base} but the main directory is on other`,
		);
		expect(prev.messageZh).toContain(`基线是 ${deptWt.base}`);
		expect(prev.messageZh).toContain("other");
		expect(runGit(dir, ["rev-parse", "HEAD"])).toBe(baseBefore);

		const fin = await rt.finishWf("boss", { wfId: "wf-depbranch", merge: true });
		expect(fin.ok, `department merge must refuse the wrong branch: ${fin.message}`).toBe(false);
		expect(fin.message).toContain(`the baseline is ${deptWt.base} but the main directory is on other`);
		expect(readWorkflowLedger(paths).workflows["wf-depbranch"]?.status).toBe("awaiting_settlement");
	});

	it("previews missing pipeline worktree record recovery instead of falling back to a dirty manager department", async () => {
		const { dir, paths, rt, deptWt } = setupDeptRepo("dept-recovery-missing-record");
		const wfId = "wf-dept-recovery";
		seedDeptWorkflow(paths, {
			wfId,
			manager: "mweb",
			deptWorktreeId: deptWt.taskId,
			deptPath: deptWt.path,
			deptBranch: deptWt.branch,
		});
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			const live = ledger.workflows[wfId]!;
			delete live.workspace;
			live.worktreeId = "wf-missing-record";
			markDirty();
		});
		writeFileSync(join(deptWt.path, "dirty-dept.ts"), "export const dirty = 1;\n", "utf8");
		const mainHeadBefore = runGit(dir, ["rev-parse", "HEAD"]);
		const deptHeadBefore = runGit(deptWt.path, ["rev-parse", "HEAD"]);

		const prev = await rt.finishWf("boss", { wfId, merge: true, preview: true });
		expect(prev.preview).toBe(true);
		expect(prev.ok, `missing-record recovery preview must not fall back to the dirty department: ${prev.message}`).toBe(true);
		expect(prev.message).toContain("READY");
		expect(prev.message).toContain("Recovery");
		expect(prev.message).toContain("will not merge again");
		expect(prev.message).not.toContain("uncommitted changes");
		expect(prev.messageZh).toContain("不会再次合入");
		expect(prev.messageZh).not.toContain("未提交改动");
		expect(readWorkflowLedger(paths).workflows[wfId]?.status).toBe("awaiting_settlement");
		expect(runGit(dir, ["rev-parse", "HEAD"])).toBe(mainHeadBefore);
		expect(runGit(deptWt.path, ["rev-parse", "HEAD"])).toBe(deptHeadBefore);
		expect(existsSync(join(deptWt.path, "dirty-dept.ts"))).toBe(true);

		const fin = await rt.finishWf("boss", { wfId, merge: true });
		expect(fin.ok, `missing-record recovery settle must archive without merging: ${fin.message}`).toBe(true);
		expect(readWorkflowHistory(paths).find((r) => r.id === wfId)?.status).toBe("completed");
		expect(runGit(dir, ["rev-parse", "HEAD"])).toBe(mainHeadBefore);
		expect(runGit(deptWt.path, ["rev-parse", "HEAD"])).toBe(deptHeadBefore);
		expect(existsSync(join(deptWt.path, "dirty-dept.ts"))).toBe(true);
	});

	it("supports read-only finish_wf({ merge: true, preview: true }) for ordinary isolated pipeline worktrees", async () => {
		const dir = freshTemplateRepo("pipe-preview-ready", {
			branch: "master",
			files: { "app.ts": "export const app = 1;\n" },
			userName: "Test",
			userEmail: "test@example.com",
			commitMessage: "init",
		});
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "root" }]);
		saveTeam(paths, team);

		const rt = new OrdonRuntime({ cwd: dir, sessionId: "sess-pipe-prev", deliverToBoss: () => {} });
		trackRuntime(rt);
		stubPool(rt);

		const wtRes = rt.ensureWorkflowWorktree("wf-pipep1", { owner: "boss" });
		expect(wtRes.ok, wtRes.ok ? undefined : wtRes.message).toBe(true);
		const wt = wtRes.ok ? wtRes.record : undefined;
		expect(wt).toBeDefined();
		writeFileSync(join(wt!.path, "app.ts"), "export const app = 2;\nexport const extra = 3;\n", "utf8");
		runGit(wt!.path, ["add", "app.ts"]);
		runGit(wt!.path, ["commit", "-m", "feat: bump app"]);

		const now = Date.now();
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows["wf-pipep1"] = {
				version: 3,
				id: "wf-pipep1",
				owner: "boss",
				ownerDepartment: "root",
				worktreeId: "wf-pipep1",
				round: 1,
				reworkCount: 0,
				contributors: ["w1"],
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

		const baseBefore = runGit(dir, ["rev-parse", "HEAD"]);
		const prev = await rt.finishWf("boss", { wfId: "wf-pipep1", merge: true, preview: true });
		expect(prev.ok, prev.message).toBe(true);
		expect(prev.preview).toBe(true);
		expect(prev.message).toContain("Modified files");
		expect(prev.message).toContain("Source diff");
		expect(prev.message).toContain("READY");
		expect(runGit(dir, ["rev-parse", "HEAD"])).toBe(baseBefore);
		expect(rt.worktreeOf("wf-pipep1")).toBeDefined();
		expect(readWorkflowLedger(paths).workflows["wf-pipep1"]?.status).toBe("awaiting_settlement");
	});
});

describe("finish-wf-squash-preview-unmerged-history", () => {
	function runGit(cwd: string, args: string[]): string {
		return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
	}

	function setup(name: string) {
		const dir = freshTemplateRepo(name, {
			branch: "master",
			files: { "app.ts": "export const app = 1;\n" },
			userName: "Test",
			userEmail: "test@example.com",
			commitMessage: "init",
		});
		const paths = ordonPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "root" }]);
		saveTeam(paths, team);

		const rt = new OrdonRuntime({ cwd: dir, sessionId: "[REDACTED]", deliverToBoss: () => {} });
		trackRuntime(rt);
		stubPool(rt);

		const wfId = "wf-squash-noop";
		const wtRes = rt.ensureWorkflowWorktree(wfId, { owner: "boss" });
		expect(wtRes.ok, wtRes.ok ? undefined : wtRes.message).toBe(true);
		const wt = wtRes.ok ? wtRes.record : undefined;
		expect(wt).toBeDefined();

		const now = Date.now();
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows[wfId] = {
				version: 3,
				id: wfId,
				owner: "boss",
				ownerDepartment: "root",
				worktreeId: wfId,
				round: 1,
				reworkCount: 0,
				contributors: ["w1"],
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
		return { dir, paths, rt, wfId, wt: wt! };
	}

	it("blocks squash preview and keeps the scene when only an empty commit remains unmerged", async () => {
		const h = setup("ordon-wf-squash-empty");
		runGit(h.wt.path, ["commit", "--allow-empty", "-m", "chore: empty"]);
		const baseBefore = runGit(h.dir, ["rev-parse", "HEAD"]);

		const prev = await h.rt.finishWf("boss", { wfId: h.wfId, merge: true, preview: true });
		expect(prev.preview).toBe(true);
		expect(prev.ok, `squash preview must block on unmerged empty commit: ${prev.message}`).toBe(false);
		expect(prev.message).toContain("BLOCKED");
		expect(prev.message).toContain("no project-file diff from a squash merge");
		expect(prev.message).toContain("1 commit(s) not in master");
		expect(prev.message).toContain("no-ff");
		expect(prev.messageZh).toContain("不会产生项目文件差异");
		expect(prev.messageZh).toContain("1 个提交");
		expect(prev.messageZh).toContain("no-ff");
		expect(runGit(h.dir, ["rev-parse", "HEAD"])).toBe(baseBefore);
		expect(h.rt.worktreeOf(h.wfId)).toBeDefined();
		expect(readWorkflowLedger(h.paths).workflows[h.wfId]?.status).toBe("awaiting_settlement");

		const fin = await h.rt.finishWf("boss", { wfId: h.wfId, merge: true });
		expect(fin.ok, `squash merge must keep the scene: ${fin.message}`).toBe(false);
		expect(fin.message).toContain("Merge kept the worktree");
		expect(runGit(h.dir, ["rev-parse", "HEAD"])).toBe(baseBefore);
		expect(h.rt.worktreeOf(h.wfId)).toBeDefined();
		expect(readWorkflowLedger(h.paths).workflows[h.wfId]?.status).toBe("awaiting_settlement");
		expect(runGit(h.dir, ["rev-list", "--count", `master..${runGit(h.wt.path, ["rev-parse", "HEAD"])}`])).toBe("1");
	});

	it("keeps no-ff preview ready and merges an empty-commit branch on settlement", async () => {
		const h = setup("ordon-wf-noff-empty");
		runGit(h.wt.path, ["commit", "--allow-empty", "-m", "chore: empty"]);
		const baseBefore = runGit(h.dir, ["rev-parse", "HEAD"]);

		const prev = await h.rt.finishWf("boss", { wfId: h.wfId, merge: true, strategy: "no-ff", preview: true });
		expect(prev.preview).toBe(true);
		expect(prev.ok, `no-ff preview must stay ready: ${prev.message}`).toBe(true);
		expect(prev.message).toContain("READY");
		expect(prev.messageZh).toMatch(/[\u4e00-\u9fff]/);

		const fin = await h.rt.finishWf("boss", { wfId: h.wfId, merge: true, strategy: "no-ff" });
		expect(fin.ok, `no-ff merge must settle: ${fin.message}`).toBe(true);
		expect(runGit(h.dir, ["rev-parse", "HEAD"])).not.toBe(baseBefore);
		expect(h.rt.worktreeOf(h.wfId)).toBeUndefined();
		expect(readWorkflowHistory(h.paths).find((r) => r.id === h.wfId)?.status).toBe("completed");
	});

	it("keeps an ancestor worktree ready and cleans it on squash settlement", async () => {
		const h = setup("ordon-wf-squash-ancestor");
		const baseBefore = runGit(h.dir, ["rev-parse", "HEAD"]);

		const prev = await h.rt.finishWf("boss", { wfId: h.wfId, merge: true, preview: true });
		expect(prev.preview).toBe(true);
		expect(prev.ok, `ancestor preview must stay ready: ${prev.message}`).toBe(true);
		expect(prev.message).toContain("READY");

		const fin = await h.rt.finishWf("boss", { wfId: h.wfId, merge: true });
		expect(fin.ok, `ancestor squash must settle: ${fin.message}`).toBe(true);
		expect(runGit(h.dir, ["rev-parse", "HEAD"])).toBe(baseBefore);
		expect(h.rt.worktreeOf(h.wfId)).toBeUndefined();
		expect(readWorkflowHistory(h.paths).find((r) => r.id === h.wfId)?.status).toBe("completed");
	});

	it("blocks pipeline merge preview and settlement when the main directory has uncommitted changes", async () => {
		const h = setup("ordon-wf-target-dirty");
		writeFileSync(join(h.wt.path, "app.ts"), "export const app = 4;\n", "utf8");
		runGit(h.wt.path, ["add", "app.ts"]);
		runGit(h.wt.path, ["commit", "-m", "feat: app 4"]);
		writeFileSync(join(h.dir, "app.ts"), "export const app = 99;\n", "utf8");
		const baseBefore = runGit(h.dir, ["rev-parse", "HEAD"]);

		const prev = await h.rt.finishWf("boss", { wfId: h.wfId, merge: true, preview: true });
		expect(prev.preview).toBe(true);
		expect(prev.ok, `pipeline preview must block on dirty main directory: ${prev.message}`).toBe(false);
		expect(prev.message).toContain("BLOCKED");
		expect(prev.message).toContain("the main directory has uncommitted changes");
		expect(prev.messageZh).toContain("主目录存在未提交的改动");
		expect(runGit(h.dir, ["rev-parse", "HEAD"])).toBe(baseBefore);

		const fin = await h.rt.finishWf("boss", { wfId: h.wfId, merge: true });
		expect(fin.ok, `pipeline merge must refuse dirty main directory: ${fin.message}`).toBe(false);
		expect(fin.message).toContain("uncommitted changes");
		expect(h.rt.worktreeOf(h.wfId)).toBeDefined();
		expect(readWorkflowLedger(h.paths).workflows[h.wfId]?.status).toBe("awaiting_settlement");
	});

	it("blocks pipeline merge preview and settlement when the main directory has an unfinished Git operation", async () => {
		const h = setup("ordon-wf-target-pending");
		writeFileSync(join(h.wt.path, "app.ts"), "export const app = 5;\n", "utf8");
		runGit(h.wt.path, ["add", "app.ts"]);
		runGit(h.wt.path, ["commit", "-m", "feat: app 5"]);
		const baseBefore = runGit(h.dir, ["rev-parse", "HEAD"]);
		writeFileSync(join(h.dir, ".git", "MERGE_HEAD"), `${baseBefore}\n`, "utf8");

		const prev = await h.rt.finishWf("boss", { wfId: h.wfId, merge: true, preview: true });
		expect(prev.preview).toBe(true);
		expect(prev.ok, `pipeline preview must block on pending Git operation: ${prev.message}`).toBe(false);
		expect(prev.message).toContain("BLOCKED");
		expect(prev.message).toContain("unfinished Git operation");
		expect(prev.messageZh).toContain("未完成的 Git 操作");

		const fin = await h.rt.finishWf("boss", { wfId: h.wfId, merge: true });
		expect(fin.ok, `pipeline merge must refuse pending Git operation: ${fin.message}`).toBe(false);
		expect(fin.message).toMatch(/unfinished/i);
		expect(h.rt.worktreeOf(h.wfId)).toBeDefined();
		expect(readWorkflowLedger(h.paths).workflows[h.wfId]?.status).toBe("awaiting_settlement");
	});

	it("blocks pipeline merge preview and settlement when the main directory is on another branch", async () => {
		const h = setup("ordon-wf-target-wrong-branch");
		writeFileSync(join(h.wt.path, "app.ts"), "export const app = 6;\n", "utf8");
		runGit(h.wt.path, ["add", "app.ts"]);
		runGit(h.wt.path, ["commit", "-m", "feat: app 6"]);
		runGit(h.dir, ["checkout", "-b", "other"]);
		const baseBefore = runGit(h.dir, ["rev-parse", "HEAD"]);

		const prev = await h.rt.finishWf("boss", { wfId: h.wfId, merge: true, preview: true });
		expect(prev.preview).toBe(true);
		expect(prev.ok, `pipeline preview must block on wrong target branch: ${prev.message}`).toBe(false);
		expect(prev.message).toContain("BLOCKED");
		expect(prev.message).toContain("switch back to master");
		expect(prev.messageZh).toContain("切回 master");
		expect(runGit(h.dir, ["rev-parse", "HEAD"])).toBe(baseBefore);

		const fin = await h.rt.finishWf("boss", { wfId: h.wfId, merge: true });
		expect(fin.ok, `pipeline merge must refuse wrong target branch: ${fin.message}`).toBe(false);
		expect(fin.message).toContain("master");
		expect(fin.message).toContain("other");
		expect(h.rt.worktreeOf(h.wfId)).toBeDefined();
		expect(readWorkflowLedger(h.paths).workflows[h.wfId]?.status).toBe("awaiting_settlement");
	});

	it("blocks pipeline merge preview and settlement when branch commits touch Ordon state", async () => {
		const h = setup("ordon-wf-state-commit");
		mkdirSync(join(h.wt.path, ".pi", "ordon"), { recursive: true });
		writeFileSync(join(h.wt.path, ".pi", "ordon", "state.txt"), "state\n", "utf8");
		writeFileSync(join(h.wt.path, "app.ts"), "export const app = 7;\n", "utf8");
		runGit(h.wt.path, ["add", "app.ts"]);
		runGit(h.wt.path, ["add", "-f", ".pi/ordon/state.txt"]);
		runGit(h.wt.path, ["commit", "-m", "chore: touch ordon state"]);
		const branchHead = runGit(h.wt.path, ["rev-parse", "HEAD"]);

		const prev = await h.rt.finishWf("boss", { wfId: h.wfId, merge: true, preview: true });
		expect(prev.preview).toBe(true);
		expect(prev.ok, `pipeline preview must block state commit: ${prev.message}`).toBe(false);
		expect(prev.message).toContain("BLOCKED");
		expect(prev.message).toContain("touch Ordon state");
		expect(prev.messageZh).toContain("Ordon 状态");
		expect(h.rt.worktreeOf(h.wfId)).toBeDefined();

		const fin = await h.rt.finishWf("boss", { wfId: h.wfId, merge: true });
		expect(fin.ok, `pipeline merge must refuse state commit: ${fin.message}`).toBe(false);
		expect(fin.message).toContain("touch Ordon state");
		expect(runGit(h.wt.path, ["rev-parse", "HEAD"])).toBe(branchHead);
		expect(h.rt.worktreeOf(h.wfId)).toBeDefined();
		expect(readWorkflowLedger(h.paths).workflows[h.wfId]?.status).toBe("awaiting_settlement");
	});

	it("keeps pipeline merge preview ready and merges a dirty source worktree", async () => {
		const h = setup("ordon-wf-source-dirty");
		writeFileSync(join(h.wt.path, "app.ts"), "export const app = 8;\n", "utf8");

		const prev = await h.rt.finishWf("boss", { wfId: h.wfId, merge: true, preview: true });
		expect(prev.preview).toBe(true);
		expect(prev.ok, `dirty source worktree merge preview must stay ready: ${prev.message}`).toBe(true);
		expect(prev.message).toContain("READY");
		expect(prev.message).not.toContain("BLOCKED");

		const fin = await h.rt.finishWf("boss", { wfId: h.wfId, merge: true });
		expect(fin.ok, `dirty source worktree merge must settle: ${fin.message}`).toBe(true);
		expect(readFileSync(join(h.dir, "app.ts"), "utf8")).toContain("export const app = 8;");
		expect(h.rt.worktreeOf(h.wfId)).toBeUndefined();
		expect(readWorkflowHistory(h.paths).find((r) => r.id === h.wfId)?.status).toBe("completed");
	});

	it("blocks pipeline merge preview and settlement when the source worktree has an unfinished Git operation", async () => {
		const h = setup("ordon-wf-source-pending");
		writeFileSync(join(h.wt.path, "app.ts"), "export const app = 9;\n", "utf8");
		runGit(h.wt.path, ["add", "app.ts"]);
		runGit(h.wt.path, ["commit", "-m", "feat: app 9"]);
		const sourceHead = runGit(h.wt.path, ["rev-parse", "HEAD"]);
		const sourceGitDir = runGit(h.wt.path, ["rev-parse", "--absolute-git-dir"]);
		const mainHead = runGit(h.dir, ["rev-parse", "HEAD"]);
		writeFileSync(join(sourceGitDir, "MERGE_HEAD"), `${sourceHead}\n`, "utf8");

		const prev = await h.rt.finishWf("boss", { wfId: h.wfId, merge: true, preview: true });
		expect(prev.preview).toBe(true);
		expect(prev.ok, `source pending preview must fail closed: ${prev.message}`).toBe(false);
		expect(prev.message).toContain("BLOCKED");
		expect(prev.message).toContain("the isolation directory has an unfinished Git operation");
		expect(prev.messageZh).toContain("隔离目录存在未完成的 Git 操作");
		expect(runGit(h.dir, ["rev-parse", "HEAD"])).toBe(mainHead);
		expect(h.rt.worktreeOf(h.wfId)).toBeDefined();

		const fin = await h.rt.finishWf("boss", { wfId: h.wfId, merge: true });
		expect(fin.ok, `source pending merge must fail closed: ${fin.message}`).toBe(false);
		expect(fin.message).toMatch(/unfinished|MERGE_HEAD/i);
		expect(runGit(h.dir, ["rev-parse", "HEAD"])).toBe(mainHead);
		expect(h.rt.worktreeOf(h.wfId)).toBeDefined();
		expect(readWorkflowLedger(h.paths).workflows[h.wfId]?.status).toBe("awaiting_settlement");
	});

	it("blocks pipeline merge preview and settlement when the source worktree is on a detached HEAD", async () => {
		const h = setup("ordon-wf-source-detached");
		writeFileSync(join(h.wt.path, "app.ts"), "export const app = 10;\n", "utf8");
		runGit(h.wt.path, ["add", "app.ts"]);
		runGit(h.wt.path, ["commit", "-m", "feat: app 10"]);
		runGit(h.wt.path, ["checkout", "--detach"]);
		const mainHead = runGit(h.dir, ["rev-parse", "HEAD"]);

		const prev = await h.rt.finishWf("boss", { wfId: h.wfId, merge: true, preview: true });
		expect(prev.preview).toBe(true);
		expect(prev.ok, `detached source preview must fail closed: ${prev.message}`).toBe(false);
		expect(prev.message).toContain("BLOCKED");
		expect(prev.message).toContain("the isolation directory branch is not mergeable");
		expect(prev.messageZh).toContain("隔离目录当前分支不可合入");
		expect(runGit(h.dir, ["rev-parse", "HEAD"])).toBe(mainHead);

		const fin = await h.rt.finishWf("boss", { wfId: h.wfId, merge: true });
		expect(fin.ok, `detached source merge must fail closed: ${fin.message}`).toBe(false);
		expect(fin.message).toContain("detached HEAD");
		expect(h.rt.worktreeOf(h.wfId)).toBeDefined();
		expect(readWorkflowLedger(h.paths).workflows[h.wfId]?.status).toBe("awaiting_settlement");
	});

	it("gives terminal row blockers precedence over outcome cancelled in preview", async () => {
		const h = setup("ordon-wf-terminal-cancelled");
		mutateWorkflowLedger(h.paths, (ledger, markDirty) => {
			const live = ledger.workflows[h.wfId];
			if (!live) throw new Error("workflow missing");
			live.status = "cancelled";
			live.updatedAt = Date.now();
			markDirty();
		});

		const prev = await h.rt.finishWf("boss", { wfId: h.wfId, outcome: "cancelled", preview: true });
		expect(prev.preview).toBe(true);
		expect(prev.ok, `terminal row preview must fail closed: ${prev.message}`).toBe(false);
		expect(prev.message).toContain("BLOCKED");
		expect(prev.message).toContain("terminal row cannot be archived yet");
		expect(prev.message).toContain(`its worktree ${h.wfId} is still present`);
		expect(prev.messageZh).toContain("暂不可归档");
		expect(prev.message).not.toContain("READY to cancel");
		expect(readWorkflowLedger(h.paths).workflows[h.wfId]?.status).toBe("cancelled");

		const fin = await h.rt.finishWf("boss", { wfId: h.wfId, outcome: "cancelled" });
		expect(fin.ok, `terminal row cancel must fail closed: ${fin.message}`).toBe(false);
		expect(fin.message).toContain("Cancel incomplete");
		expect(readWorkflowLedger(h.paths).workflows[h.wfId]?.status).toBe("awaiting_settlement");
		expect(h.rt.worktreeOf(h.wfId)).toBeDefined();
	});
});
