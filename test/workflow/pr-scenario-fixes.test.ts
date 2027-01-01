import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { createDepartment } from "../../src/team/department.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { mutateWorkflowLedger, readWorkflowHistoryMap } from "../../src/workflow/graph-store.ts";
import { ephemeralNodeModulesMounts, sandboxAvailable, sandboxCommand } from "../../src/workflow/readonly.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { executeMemberNoteForHost, type RuntimeNotesHost } from "../../src/workflow/runtime-notes.ts";
import { computeActorReadScope } from "../../src/workflow/wf-read-model.ts";
import * as wt from "../../src/workflow/worktree.ts";
import { freshProject, freshTemplateRepo } from "../helpers/fixture.ts";

describe("PR multi-branch & monorepo scenario kernel fixes", () => {
	it("readonly bwrap: canonicalizes symlinked workspace node_modules paths so bwrap never crashes with ENOENT", () => {
		const { dir } = freshProject("bwrap-workspace-symlink-nm");
		const repoNm = join(dir, "node_modules");
		const kernelDir = join(dir, "kernel");
		const kernelNm = join(kernelDir, "node_modules");
		const wtDir = join(dir, ".pi/ordon/teams/pr/worktrees/wf-test");
		mkdirSync(repoNm, { recursive: true });
		mkdirSync(kernelNm, { recursive: true });
		mkdirSync(wtDir, { recursive: true });
		symlinkSync("../kernel", join(repoNm, "acp-kernel"));
		symlinkSync(repoNm, join(wtDir, "node_modules"));

		const cmd = "ls -la node_modules/acp-kernel";
		const mounts = ephemeralNodeModulesMounts(wtDir, cmd, {
			tmpfsCoversTmp: false,
			useTmpOverlay: true,
		});
		const realRepoNm = realpathSync(repoNm);
		const realKernelNm = realpathSync(kernelNm);
		expect(mounts).toContain(realRepoNm);
		expect(mounts).toContain(realKernelNm);
		for (const arg of mounts) {
			expect(arg).not.toContain("acp-kernel/node_modules");
		}

		// When bwrap user namespaces are available on this host, verify the wrapped command executes cleanly without ENOENT.
		if (sandboxAvailable(wtDir)) {
			const argv = sandboxCommand(cmd, wtDir, { projectRoot: dir, useTmpOverlay: true });
			if (argv && argv.length > 0) {
				const [bin, ...rest] = argv;
				const out = execFileSync(bin!, rest, { cwd: wtDir, encoding: "utf8" });
				expect(out).toContain("node_modules");
			}
		}
	});

	it("note & get_wf scope: allows assigned dept manager to save workflow notes and dept workers to inspect parent workflows", () => {
		const { dir, paths } = freshProject("note-and-parent-wf-scope");
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "lin", codename: "Lin", role: "manager", department: "" },
			{ name: "xia", codename: "Xia", role: "manager", department: "" },
		]);
		createDepartment(team, paths, { name: "config", manager: "lin" });
		createDepartment(team, paths, { name: "ui", manager: "xia" });
		hireMembers(team, paths, [
			{ name: "shen-dev", codename: "Shen", role: "worker", department: "config" },
			{ name: "dabai", codename: "Dabai", role: "worker", department: "ui" },
		]);
		saveTeam(paths, team);

		const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
		try {
			const now = Date.now();
			mutateWorkflowLedger(paths, (ledger, markDirty) => {
				ledger.workflows["wf-boss-parent"] = {
					version: 3,
					id: "wf-boss-parent",
					name: "Parent config fix",
					owner: "boss",
					ownerDepartment: "",
					status: "running",
					round: 1,
					reworkCount: 0,
					contributors: [],
					entryNodes: ["config"],
					createdAt: now,
					roundStartedAt: now,
					updatedAt: now,
					nodeOrder: ["config"],
					nodes: {
						config: {
							id: "config",
							kind: "agent",
							target: "lin",
							assignedMember: "lin",
							goal: "Coordinate config fix",
							pipe: "summary",
							state: "running",
							activations: 1,
							updatedAt: now,
						},
					},
					edges: [],
					edgeStates: {},
					edgeSeq: 0,
					activitySeq: 1,
					outputNodes: ["config"],
				};
				ledger.workflows["wf-lin-child"] = {
					version: 3,
					id: "wf-lin-child",
					name: "Implement config fix",
					owner: "lin",
					ownerDepartment: "config",
					parentWfId: "wf-boss-parent",
					status: "running",
					round: 1,
					reworkCount: 0,
					contributors: [],
					entryNodes: ["dev"],
					createdAt: now,
					roundStartedAt: now,
					updatedAt: now,
					nodeOrder: ["dev"],
					nodes: {
						dev: {
							id: "dev",
							kind: "agent",
							target: "shen-dev",
							assignedMember: "shen-dev",
							goal: "Implement fix",
							pipe: "summary",
							state: "running",
							activations: 1,
							updatedAt: now,
						},
					},
					edges: [],
					edgeStates: {},
					edgeSeq: 0,
					activitySeq: 1,
					outputNodes: ["dev"],
				};
				markDirty();
			});

			const notesHost: RuntimeNotesHost = {
				paths,
				get team() {
					return runtime.team;
				},
				assignedTasks: runtime.assignedTasks,
				reload: () => runtime.reload(),
				reloadAssignedTasks: () => {},
				mutateAssignedTasks: (fn) => ({ applied: true, value: fn(runtime.assignedTasks, () => {}) }),
				syncMemberContext: async () => {},
				emitViz: () => {},
				codenameOf: (name) => runtime.codenameOf(name),
			};

			// 1. Assigned department manager `lin` CAN save a workflow note on Boss-owned `wf-boss-parent` for her own worker `shen-dev`.
			const okNote = executeMemberNoteForHost(
				notesHost,
				{ name: "lin", generation: 1 },
				{ kind: "note", requestId: "r-1", generation: 1, target: "shen-dev", text: "Follow #9272 strict validation", wfId: "wf-boss-parent" },
			);
			expect(okNote.ok, `assigned dept manager should be able to save wf note: ${okNote.text}`).toBe(true);

			// 2. Unrelated manager `xia` is still refused, and `lin` targeting another department's worker `dabai` is refused.
			const crossMgr = executeMemberNoteForHost(
				notesHost,
				{ name: "xia", generation: 1 },
				{ kind: "note", requestId: "r-2", generation: 1, target: "dabai", text: "Unauthorized", wfId: "wf-boss-parent" },
			);
			expect(crossMgr.ok).toBe(false);
			expect(crossMgr.text).toContain("outside your department's scope");

			const crossTarget = executeMemberNoteForHost(
				notesHost,
				{ name: "lin", generation: 1 },
				{ kind: "note", requestId: "r-3", generation: 1, target: "dabai", text: "Wrong dept", wfId: "wf-boss-parent" },
			);
			expect(crossTarget.ok).toBe(false);

			// 3. Department worker `shen-dev` executing child workflow `wf-lin-child` CAN inspect parent `wf-boss-parent` on both Host and Rack.
			const hostView = runtime.getWfText("shen-dev", { wfId: "wf-boss-parent" });
			expect(hostView).toContain("wf-boss-parent");
			expect(hostView).not.toContain("outside your visibility scope");

			const rackView = readMemberTasksFromDisk(paths.root, "shen-dev", "worker", "wf-boss-parent", 1);
			expect(rackView).toContain("wf-boss-parent");
			expect(rackView).not.toContain("outside your visibility scope");

			// 4. Unrelated worker `dabai` still cannot view `wf-boss-parent`.
			const unrelatedScope = computeActorReadScope(runtime.team, "dabai", "worker", {
				liveWorkflows: runtime.liveWorkflows(),
			});
			expect(unrelatedScope.canViewWorkflow(runtime.liveWorkflows().find((w) => w.id === "wf-boss-parent")!)).toBe(false);
		} finally {
			runtime.stop();
		}
	});

	it("dropIgnored & cache exemptions: ignores tool caches automatically and lets finish_wf settle cleanly over ignored dist/ outputs", async () => {
		const dir = freshTemplateRepo("finish-drop-ignored");
		let runtime: OrdonRuntime | undefined;
		try {
			writeFileSync(join(dir, ".gitignore"), "dist/\n*.tsbuildinfo\n.eslintcache\n.vite-temp/\n");
			wt.git(dir, ["add", ".gitignore"], false);
			wt.git(dir, ["commit", "-m", "add gitignore"], false);

			runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
			const record = wt.createWorktree({ root: dir, taskId: "wf-drop-ign", teamName: runtime.paths.teamName });

			// Pure tool caches should never register as ignored deliverables.
			writeFileSync(join(record.path, "tsconfig.tsbuildinfo"), "{}");
			writeFileSync(join(record.path, ".eslintcache"), "{}");
			mkdirSync(join(record.path, ".vite-temp"), { recursive: true });
			writeFileSync(join(record.path, ".vite-temp/x.mjs"), "export {};");
			expect(wt.ignoredArtifacts(record.path).files).toEqual([]);

			// Real tracked change + ignored `dist/` build artifact.
			writeFileSync(join(record.path, "README.md"), "updated by worker\n");
			mkdirSync(join(record.path, "dist"), { recursive: true });
			writeFileSync(join(record.path, "dist/bundle.js"), "console.log(1);\n");
			wt.git(record.path, ["add", "README.md"], false);
			wt.git(record.path, ["commit", "-m", "worker fix"], false);

			const now = Date.now();
			mutateWorkflowLedger(runtime.paths, (ledger, markDirty) => {
				ledger.workflows["wf-drop-ign"] = {
					version: 3,
					id: "wf-drop-ign",
					name: "Build output settle",
					owner: "boss",
					ownerDepartment: "",
					worktreeId: "wf-drop-ign",
					status: "awaiting_settlement",
					round: 1,
					reworkCount: 0,
					contributors: [],
					entryNodes: ["fix"],
					createdAt: now,
					roundStartedAt: now,
					updatedAt: now,
					nodeOrder: ["fix"],
					nodes: {
						fix: { id: "fix", kind: "agent", target: "w1", goal: "Fix", pipe: "summary", state: "done", activations: 1, updatedAt: now },
					},
					edges: [],
					edgeStates: {},
					edgeSeq: 0,
					activitySeq: 1,
					outputNodes: ["fix"],
				};
				markDirty();
			});

			// Default merge:true lands the commit but keeps the worktree for dist/bundle.js and guides toward dropIgnored: true.
			const first = await runtime.finishWf("boss", { wfId: "wf-drop-ign", merge: true });
			expect(first.ok).toBe(false);
			expect(first.message).toContain("dist/bundle.js");
			expect(first.message).toContain("dropIgnored: true");
			expect(existsSync(record.path)).toBe(true);

			// Retrying with merge:true + dropIgnored:true recognizes the already-landed squash commit, drops the worktree, and archives as completed!
			const second = await runtime.finishWf("boss", {
				wfId: "wf-drop-ign",
				merge: true,
				dropIgnored: true,
				summary: "Landed with build outputs discarded",
			});
			expect(second.ok, `retry with dropIgnored: true should settle cleanly: ${second.message}`).toBe(true);
			expect(existsSync(record.path)).toBe(false);
			const hist = readWorkflowHistoryMap(runtime.paths).get("wf-drop-ign");
			expect(hist?.status).toBe("completed");
		} finally {
			runtime?.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("exportBranch: previews and exports a pipeline worktree to a standalone branch without modifying root master", async () => {
		const dir = freshTemplateRepo("finish-export-branch");
		let runtime: OrdonRuntime | undefined;
		try {
			writeFileSync(join(dir, ".gitignore"), "dist/\n");
			wt.git(dir, ["add", ".gitignore"], false);
			wt.git(dir, ["commit", "-m", "gitignore"], false);
			const rootHeadBefore = wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim();
			const rootBranchBefore = wt.currentBranch(dir);

			runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
			const record = wt.createWorktree({ root: dir, taskId: "wf-pr-1", teamName: runtime.paths.teamName });
			writeFileSync(join(record.path, "fix.txt"), "bugfix content\n");
			mkdirSync(join(record.path, "dist"), { recursive: true });
			writeFileSync(join(record.path, "dist/app.js"), "built\n");
			wt.git(record.path, ["add", "fix.txt"], false);
			wt.git(record.path, ["commit", "-m", "wip fix"], false);

			const now = Date.now();
			mutateWorkflowLedger(runtime.paths, (ledger, markDirty) => {
				ledger.workflows["wf-pr-1"] = {
					version: 3,
					id: "wf-pr-1",
					name: "Fix #9812",
					owner: "boss",
					ownerDepartment: "",
					worktreeId: "wf-pr-1",
					status: "awaiting_settlement",
					round: 1,
					reworkCount: 0,
					contributors: [],
					entryNodes: ["fix"],
					createdAt: now,
					roundStartedAt: now,
					updatedAt: now,
					nodeOrder: ["fix"],
					nodes: {
						fix: { id: "fix", kind: "agent", target: "w1", goal: "Fix #9812", pipe: "summary", state: "done", activations: 1, updatedAt: now },
					},
					edges: [],
					edgeStates: {},
					edgeSeq: 0,
					activitySeq: 1,
					outputNodes: ["fix"],
				};
				markDirty();
			});

			// 1. Mutually exclusive validation: merge:true + exportBranch refused.
			const badCombo = await runtime.finishWf("boss", {
				wfId: "wf-pr-1",
				merge: true,
				exportBranch: "2026-12-31_fix-9812",
			});
			expect(badCombo.ok).toBe(false);
			expect(badCombo.message).toContain("cannot combine merge: true and exportBranch");

			// 2. Preview without dropIgnored blocks on dist/app.js; with dropIgnored:true reports READY without creating the branch.
			const previewBlocked = await runtime.finishWf("boss", {
				wfId: "wf-pr-1",
				exportBranch: "2026-12-31_fix-9812",
				preview: true,
			});
			expect(previewBlocked.ok).toBe(false);
			expect(previewBlocked.message).toContain("dropIgnored: true");

			const previewReady = await runtime.finishWf("boss", {
				wfId: "wf-pr-1",
				exportBranch: "2026-12-31_fix-9812",
				dropIgnored: true,
				preview: true,
			});
			expect(previewReady.ok, `preview should be READY: ${previewReady.message}`).toBe(true);
			expect(previewReady.message).toContain("2026-12-31_fix-9812");
			expect(wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/2026-12-31_fix-9812"]).ok).toBe(false);

			// 3. Real export creates the standalone branch, leaves root master untouched, cleans up worktree, and archives as completed!
			const exported = await runtime.finishWf("boss", {
				wfId: "wf-pr-1",
				exportBranch: "2026-12-31_fix-9812",
				dropIgnored: true,
				message: "from ordon\n\nfix: sample issue (#9812)",
				summary: "Exported standalone PR branch",
			});
			expect(exported.ok, `exportBranch settlement failed: ${exported.message}`).toBe(true);
			expect(exported.message).toContain('exported to standalone branch "2026-12-31_fix-9812"');

			// Root checkout is 100% untouched.
			expect(wt.currentBranch(dir)).toBe(rootBranchBefore);
			expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout.trim()).toBe(rootHeadBefore);
			expect(existsSync(join(dir, "fix.txt"))).toBe(false);

			// Exported branch exists, is parented on rootHeadBefore, carries the custom message and fix.txt.
			expect(wt.git(dir, ["show-ref", "--verify", "--quiet", "refs/heads/2026-12-31_fix-9812"]).ok).toBe(true);
			expect(wt.git(dir, ["rev-parse", "2026-12-31_fix-9812^"]).stdout.trim()).toBe(rootHeadBefore);
			expect(wt.git(dir, ["log", "-1", "--format=%B", "2026-12-31_fix-9812"]).stdout.trim()).toBe(
				"from ordon\n\nfix: sample issue (#9812)",
			);
			expect(wt.git(dir, ["show", "2026-12-31_fix-9812:fix.txt"]).stdout.trim()).toBe("bugfix content");

			// Temporary worktree & branch cleaned up, and workflow archived as completed (NOT cancelled!).
			expect(existsSync(record.path)).toBe(false);
			expect(wt.git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${record.branch}`]).ok).toBe(false);
			const hist = readWorkflowHistoryMap(runtime.paths).get("wf-pr-1");
			expect(hist?.status).toBe("completed");
		} finally {
			runtime?.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
