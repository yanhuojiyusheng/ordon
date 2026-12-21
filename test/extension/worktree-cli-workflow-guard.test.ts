import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { runStewardCommand } from "../../src/index.js";
import { stewardPaths, type StewardPaths } from "../../src/project/paths.js";
import { freshProject } from "../helpers/fixture.js";
import type { CommandDeps } from "./helpers/make-command-deps.js";

type Notice = { text: string; level?: string };

function seedWorkflows(paths: StewardPaths, workflows: Record<string, unknown>): void {
	mkdirSync(dirname(paths.workflows), { recursive: true });
	writeFileSync(paths.workflows, JSON.stringify({ version: 3, workflows }), "utf8");
}

function workflowRecord(id: string, status: string, worktreeId?: string): Record<string, unknown> {
	return {
		version: 3,
		id,
		owner: "boss",
		status,
		...(worktreeId ? { worktreeId } : {}),
		nodes: { step: { id: "step", kind: "agent", state: "waiting" } },
		nodeOrder: ["step"],
		edges: [],
	};
}

function makeDeps(dir: string, records: Array<{ taskId: string }>) {
	const notes: Notice[] = [];
	const confirms: Array<{ title: string; body: string }> = [];
	const settles: Array<{ taskId: string; action: string }> = [];
	const batchSettles: Array<{ force?: boolean }> = [];
	const batchDiscards: Array<{ force?: boolean }> = [];
	const deps = {
		runtime: {
			config: { bossDelivery: "auto", language: "en" },
			paths: stewardPaths(dir),
			worktreeList: () =>
				records.map((r) => ({
					...r,
					branch: `steward/${r.taskId}`,
					base: "main",
					path: join(dir, "worktrees", r.taskId),
					root: dir,
				})),
			settleWorktree: async (taskId: string, action: string) => {
				settles.push({ taskId, action });
				return { ok: true, message: `settled ${taskId}` };
			},
			mergeWorktree: (taskId: string) => {
				settles.push({ taskId, action: "merge" });
				return { ok: true, message: "merged" };
			},
			discardWorktree: (taskId: string) => {
				settles.push({ taskId, action: "drop" });
				return { ok: true, message: "dropped" };
			},
			settleAllWorktrees: async (options?: { force?: boolean }) => {
				batchSettles.push(options ?? {});
				return { ok: true, dropped: records.length, failed: [], message: "all dropped" };
			},
			discardAllWorktrees: (options?: { force?: boolean }) => {
				batchDiscards.push(options ?? {});
				return { ok: true, dropped: records.length, droppedIds: records.map((r) => r.taskId), failed: [], message: "all dropped" };
			},
		},
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: {
			cwd: dir,
			ui: {
				notify: (text: string, level?: string) => notes.push({ text, level }),
				confirm: async (title: string, body: string) => {
					confirms.push({ title, body });
					return true;
				},
			},
		},
		currentTeam: () => "default",
		resetAll: () => {},
		reviewPendingHire: async () => {},
	} as unknown as CommandDeps;
	return { deps, notes, confirms, settles, batchSettles, batchDiscards };
}

it("/steward worktree merge|drop refuses active/unsettled workflow-owned worktrees before confirm and settle", async () => {
	const { dir, paths } = freshProject("cli-wf-guard");
	seedWorkflows(paths, {
		"wf-owned": workflowRecord("wf-owned", "running"),
		"wf-settling": workflowRecord("wf-settling", "awaiting_settlement", "wt-alias"),
	});
	const { deps, notes, confirms, settles } = makeDeps(dir, [
		{ taskId: "wf-owned" },
		{ taskId: "wt-alias" },
		{ taskId: "t-plain" },
	]);

	for (const cmd of ["worktree merge wf-owned", "worktree drop wf-owned", "worktree merge wt-alias", "worktree drop wt-alias"]) {
		notes.length = 0;
		confirms.length = 0;
		settles.length = 0;
		await runStewardCommand(cmd, deps);
		expect(confirms.length, `${cmd} must not prompt for confirmation`).toBe(0);
		expect(settles.length, `${cmd} must not call settle/merge/discard`).toBe(0);
		expect(
			notes.some(
				(n) => n.level === "warning" && n.text.includes("active/unsettled workflow") && n.text.includes("finish_wf"),
			),
			`${cmd} must refuse with the ownership guard: ${JSON.stringify(notes)}`,
		).toBe(true);
	}

	// Non-workflow worktrees keep the existing confirm + settle flow.
	notes.length = 0;
	confirms.length = 0;
	settles.length = 0;
	await runStewardCommand("worktree merge t-plain", deps);
	expect(confirms.length, "a non-workflow merge still confirms").toBe(1);
	expect(settles.length === 1 && settles[0]?.taskId === "t-plain" && settles[0]?.action === "merge").toBe(true);

	notes.length = 0;
	confirms.length = 0;
	settles.length = 0;
	await runStewardCommand("worktree drop t-plain", deps);
	expect(confirms.length, "a non-workflow drop still confirms").toBe(1);
	expect(settles.length === 1 && settles[0]?.taskId === "t-plain" && settles[0]?.action === "drop").toBe(true);
});

it("/steward worktree drop --all refuses when an active/unsettled workflow worktree exists, and still drops non-workflow worktrees", async () => {
	const { dir, paths } = freshProject("cli-wf-guard-all");
	seedWorkflows(paths, { "wf-owned": workflowRecord("wf-owned", "blocked") });

	const blocked = makeDeps(dir, [{ taskId: "wf-owned" }, { taskId: "t-plain" }]);
	await runStewardCommand("worktree drop --all", blocked.deps);
	expect(blocked.confirms.length, "drop --all must refuse before confirmation").toBe(0);
	expect(blocked.batchSettles.length + blocked.batchDiscards.length, "drop --all must not invoke the bulk drop").toBe(0);
	expect(
		blocked.notes.some(
			(n) => n.level === "warning" && n.text.includes("wf-owned") && n.text.includes("finish_wf"),
		),
		`drop --all must name the protected workflow worktree: ${JSON.stringify(blocked.notes)}`,
	).toBe(true);

	const plain = makeDeps(dir, [{ taskId: "t-plain" }]);
	await runStewardCommand("worktree drop --all", plain.deps);
	expect(plain.confirms.length, "drop --all with no workflow-owned records still confirms").toBe(1);
	expect(plain.batchSettles.length, "settleAllWorktrees path preserved").toBe(1);
	expect(plain.batchDiscards.length).toBe(0);
});

it("/steward worktree guard still resolves workflows.json when runtime.paths is narrowed (no workflows field)", async () => {
	const { dir, paths } = freshProject("cli-wf-guard-narrowed-paths");
	seedWorkflows(paths, { "wf-narrow": workflowRecord("wf-narrow", "awaiting_settlement") });
	const { deps, notes, confirms, settles } = makeDeps(dir, [{ taskId: "wf-narrow" }]);
	// Narrow runtime.paths to the StewardCommandDeps surface (team state root only, without `.workflows`).
	deps.runtime.paths = {
		config: paths.config,
		plan: paths.plan,
		planDraft: paths.planDraft,
		root: paths.root,
		teamName: paths.teamName,
	};
	await runStewardCommand("worktree drop wf-narrow", deps);
	expect(confirms.length).toBe(0);
	expect(settles.length).toBe(0);
	expect(
		notes.some((n) => n.level === "warning" && n.text.includes("wf-narrow") && n.text.includes("finish_wf")),
		`narrowed paths fallback must still resolve ${paths.workflows}: ${JSON.stringify(notes)}`,
	).toBe(true);
});
