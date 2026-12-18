import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import {
	FooterDeltaTracker,
	planCapacityFooter,
	type RootExplorerOpportunityView,
} from "../../src/workflow/capacity.ts";
import { buildMemberState } from "../../src/workflow/inject.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { appendTaskHistory, readTaskHistory } from "../../src/workflow/task-history.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import { initGitRepo, deferred, rtOf } from "./_task-model-fixture.ts";

describe("explorer clean-room context: omits both [BOARD] and [FACTS]", () => {
	it("strips [BOARD] and [FACTS] for explorer while keeping them for worker and reviewer", () => {
		const proj = freshProject("explorer-clean-room");
		const team = loadTeam(proj.paths);
		hireMembers(team, proj.paths, [
			{ name: "qing", codename: "Qing", role: "explorer", department: "" },
			{ name: "bai", codename: "Bai", role: "worker", department: "" },
			{ name: "chen", codename: "Chen", role: "reviewer", department: "" },
		]);
		saveTeam(proj.paths, team);

		const activeTask = {
			taskId: "t-exp-clean",
			assigner: "boss",
			assignerLabel: "boss",
			text: "Verify workflow end-to-end",
			state: "active" as const,
		};
		const boardText = "Working board: bug #1 fixed by Bai, Chen approved v2";
		const factsText = "- Bai fixed auth.ts and Chen confirmed all checks pass";

		const exp1 = buildMemberState({
			member: team.members.qing!,
			team,
			statuses: [],
			tasks: [activeTask],
			board: boardText,
			facts: factsText,
		});
		const exp2 = buildMemberState({
			member: team.members.qing!,
			team,
			statuses: [],
			tasks: [activeTask],
			board: "Board updated with new rework conclusion",
			facts: "More shared conclusions",
		});

		expect(exp1.state).not.toContain("[BOARD]");
		expect(exp1.state).not.toContain("bug #1 fixed");
		expect(exp1.state).not.toContain("[FACTS]");
		expect(exp1.state).not.toContain("Chen confirmed");
		expect(exp1.scope, "board edits must not invalidate explorer prompt cache").toBe(exp2.scope);

		const workerState = buildMemberState({
			member: team.members.bai!,
			team,
			statuses: [],
			tasks: [activeTask],
			board: boardText,
			facts: factsText,
		});
		expect(workerState.state).toContain("[BOARD]");
		expect(workerState.state).toContain("[FACTS]");

		const reviewerState = buildMemberState({
			member: team.members.chen!,
			team,
			statuses: [],
			tasks: [activeTask],
			board: boardText,
			facts: factsText,
		});
		expect(reviewerState.state).toContain("[BOARD]");
		expect(reviewerState.state).toContain("[FACTS]");
	});
});

describe("create_task({ independent: true }) clean-room acceptance mode", () => {
	it("restricts independent mode to explorer, auto-inherits unbiased root requirements, and rejects biased linkages", async () => {
		const dir = initGitRepo("steward-independent-mode-");
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "qing", codename: "Qing", role: "explorer", department: "" },
			{ name: "bai", codename: "Bai", role: "worker", department: "" },
			{ name: "chen", codename: "Chen", role: "reviewer", department: "" },
		]);
		saveTeam(paths, team);

		const rt = rtOf(
			new StewardRuntime({
				cwd: dir,
				deliverToBoss: () => {},
			}),
		);
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.runTask = async () => ({ status: "done", text: "Accepted: verified live behavior.", usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, total: 20 }, cost: 0.001 });

		try {
			const root = await rt.createTask("boss", "Build reliable session recovery across restarts", undefined, "user", {
				title: "Session recovery",
				verify: "pnpm vitest run test/workflow/recovery-autoclose.test.ts",
				boundaries: ["Keep tasks.json v2 schema backwards-compatible", "Never hold state lock across await"],
			});

			// Non-explorer targets are refused
			await expect(
				rt.createTask("bai", "Validate recovery", undefined, undefined, { independent: true }),
			).rejects.toThrow(/restricted to explorer/i);
			await expect(
				rt.createTask("chen", "Validate recovery", undefined, undefined, { independent: true }),
			).rejects.toThrow(/restricted to explorer/i);
			await expect(
				rt.createTask("boss", "Root", undefined, "user", { independent: true }),
			).rejects.toThrow(/cannot set independent: true when creating a boss root task/i);

			// Incompatible options are refused
			await expect(
				rt.createTask("qing", "Validate", undefined, undefined, { independent: true, isolate: true }),
			).rejects.toThrow(/always read-only/i);
			await expect(
				rt.createTask("qing", "Validate", undefined, undefined, { independent: true, writeScope: ["src/a.ts"] }),
			).rejects.toThrow(/always read-only/i);
			await expect(
				rt.createTask("qing", "Validate", undefined, undefined, { independent: true, reviewOf: "t-other" }),
			).rejects.toThrow(/cannot combine independent: true with reviewOf or followUpOf/i);
			await expect(
				rt.createTask("qing", "Validate", undefined, undefined, { independent: true, followUpOf: "t-other" }),
			).rejects.toThrow(/cannot combine independent: true with reviewOf or followUpOf/i);
			await expect(
				rt.createTask("qing", "Validate", undefined, undefined, { independent: true, acceptance: { review: "required" } }),
			).rejects.toThrow(/cannot combine independent: true with acceptance/i);
			await expect(
				rt.createTask("qing", "Validate", undefined, undefined, { independent: true, contextMode: "continue" }),
			).rejects.toThrow(/independent: true with contextMode: "continue"/i);

			// Valid independent dispatch with empty goal -> auto-derives goal & inherits clean root requirement/verify/boundaries
			const created = await rt.createTask("qing", "", undefined, undefined, {
				independent: true,
			});
			const ledger = readTaskLedger(paths);
			const rec = ledger.get(created.taskId);
			const hist = readTaskHistory(paths).find((h) => h.taskId === created.taskId);
			const text = rec?.text ?? hist?.text ?? "";

			expect(text).toContain("Independent fresh-eyes acceptance of Session recovery");
			expect(text).toContain("[Independent acceptance mode — clean-room verification]");
			expect(text).toContain(`Original requirement (root ${root.taskId}): Build reliable session recovery across restarts`);
			expect(text).toContain("Acceptance criteria: pnpm vitest run test/workflow/recovery-autoclose.test.ts");
			expect(text).toContain("Constraints: Keep tasks.json v2 schema backwards-compatible | Never hold state lock across await");
			expect(text).toContain("no prior review verdicts, fix suggestions, [BOARD], or [FACTS] are inherited");

			if (rec) {
				expect(rec.readOnly).toBe(true);
				expect(rec.independent).toBe(true);
			}
			// Wait briefly for auto-close history record and verify targetRole + independent persisted
			for (let i = 0; i < 30 && !readTaskHistory(paths).some((h) => h.taskId === created.taskId); i += 1) {
				await new Promise((r) => setTimeout(r, 20));
			}
			const closedHist = readTaskHistory(paths).find((h) => h.taskId === created.taskId);
			expect(closedHist?.targetRole).toBe("explorer");
			expect(closedHist?.independent).toBe(true);
		} finally {
			await rt.stopAndWait();
		}
	});

	it("traces historical parents and archived roots through task history without impersonating children", async () => {
		const dir = initGitRepo("steward-independent-lineage-");
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "qing", codename: "Qing", role: "explorer", department: "" },
			{ name: "bai", codename: "Bai", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const now = Date.now();
		appendTaskHistory(paths, {
			version: 1,
			taskId: "t-hist-root",
			assigner: "boss",
			assignerLabel: "boss",
			target: "boss",
			targetLabel: "boss",
			department: "",
			title: "Session recovery",
			rootTaskId: "t-hist-root",
			text: "Build reliable session recovery across restarts",
			outcome: "done",
			createdAt: now - 5000,
			finishedAt: now - 1000,
			durationMs: 4000,
			closedBy: "boss",
			closedByLabel: "boss",
		});

		const rt = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
		rt.config.agentFeedback = "normal";
		const baiGate = deferred<{
			status: "done";
			text: string;
			usage: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
			cost: number;
		}>();
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		rt.pool.runTask = async (name) => {
			if (name === "bai") return await baiGate.promise;
			return {
				status: "done",
				text: "Accepted: verified live behavior.",
				usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, total: 20 },
				cost: 0.001,
			};
		};
		const textOfTask = async (taskId: string): Promise<string> => {
			const rec = readTaskLedger(paths).get(taskId);
			if (rec?.text) return rec.text;
			for (let i = 0; i < 30; i += 1) {
				const hist = readTaskHistory(paths).find((h) => h.taskId === taskId);
				if (hist?.text) return hist.text;
				await new Promise((r) => setTimeout(r, 20));
			}
			return "";
		};
		try {
			// Live child attached under an archived root: its rootTaskId points at t-hist-root in task history.
			const child = await rt.createTask("bai", "Child: fix bug X in src/a.ts", undefined, undefined, {
				parentTaskId: "t-hist-root",
				readOnly: true,
			});

			const viaChild = await rt.createTask("qing", "", undefined, undefined, {
				independent: true,
				parentTaskId: child.taskId,
			});
			const viaChildText = await textOfTask(viaChild.taskId);
			expect(viaChildText).toContain("[Independent acceptance mode — clean-room verification]");
			expect(viaChildText).toContain("Original requirement (root t-hist-root): Build reliable session recovery across restarts");
			expect(viaChildText).toContain("Acceptance criteria: (not recorded on the root task)");
			expect(viaChildText).toContain("Constraints: (not recorded on the root task)");
			expect(viaChildText).not.toContain(`Original requirement (root ${child.taskId})`);
			expect(viaChildText).not.toContain("Child: fix bug X in src/a.ts");

			// Historical parent given explicitly resolves the same root requirement from history.
			const viaHistoryParent = await rt.createTask("qing", "", undefined, undefined, {
				independent: true,
				parentTaskId: "t-hist-root",
			});
			const viaHistoryParentText = await textOfTask(viaHistoryParent.taskId);
			expect(viaHistoryParentText).toContain("Original requirement (root t-hist-root): Build reliable session recovery across restarts");
			expect(viaHistoryParentText).toContain("Acceptance criteria: (not recorded on the root task)");
			expect(viaHistoryParentText).toContain("Constraints: (not recorded on the root task)");
		} finally {
			baiGate.resolve({ status: "done", text: "done", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 });
			await rt.stopAndWait();
		}
	});

	it("rejects independent: true combined with contextMode: continue on both create_task and rework_task", async () => {
		const dir = initGitRepo("steward-independent-continue-");
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "qing", codename: "Qing", role: "explorer", department: "" }]);
		saveTeam(paths, team);

		const rt = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
		rt.config.agentFeedback = "normal";
		const gate = deferred<{
			status: "done";
			text: string;
			usage: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
			cost: number;
		}>();
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
		rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });
		rt.pool.runTask = async () => await gate.promise;
		try {
			const created = await rt.createTask("qing", "", undefined, undefined, { independent: true });
			const rework = await rt.reworkTask("boss", created.taskId, "Re-run clean-room acceptance", undefined, undefined, {
				contextMode: "continue",
			});
			expect(rework.ok).toBe(false);
			expect(rework.message).toMatch(/independent/i);
		} finally {
			gate.resolve({ status: "done", text: "done", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 });
			await rt.stopAndWait();
		}
	});
});

describe("Explorer Opportunity [Hint] in capacity footer", () => {
	it("emits a compact edge-deduplicated hint with idle explorer, suppresses on small tasks or once explorer runs, and suggests hiring when absent", () => {
		const proj = freshProject("explorer-hint-cap");
		const team = loadTeam(proj.paths);
		hireMembers(team, proj.paths, [
			{ name: "bai", codename: "Bai", role: "worker", department: "" },
			{ name: "qing", codename: "Qing", role: "explorer", department: "" },
		]);
		saveTeam(proj.paths, team);

		const delta = new FooterDeltaTracker();
		const oppSmall: RootExplorerOpportunityView = {
			rootTaskId: "t-root-small",
			completedStaffTasks: 2,
			completedReviews: 1,
			touchedModulesCount: 1,
			totalReworks: 0,
			maxSingleTaskReworks: 0,
			explorerTasksCount: 0,
			openStaffTasks: 0,
		};
		const smallPlan = planCapacityFooter({
			owner: "boss",
			team,
			tasks: [],
			explorerOpportunity: oppSmall,
			deltaTracker: delta,
			now: 10_000,
		});
		expect(smallPlan.footer).not.toContain("Fresh-eyes acceptance opportunity");
		smallPlan.commit();

		// Converged multi-module root with idle explorer -> fires once and commits edge
		const oppBig: RootExplorerOpportunityView = {
			rootTaskId: "t-root-big",
			completedStaffTasks: 6,
			completedReviews: 2,
			touchedModulesCount: 4,
			totalReworks: 2,
			maxSingleTaskReworks: 1,
			explorerTasksCount: 0,
			openStaffTasks: 0,
		};
		const first = planCapacityFooter({
			owner: "boss",
			team,
			tasks: [],
			explorerOpportunity: oppBig,
			deltaTracker: delta,
			now: 20_000,
		});
		expect(first.footer).toContain("[Hint] Fresh-eyes acceptance opportunity (root t-root-big: 6 done across 4 modules, 2 review(s), 2 reworks, 0 explorer)");
		expect(first.footer).toContain('idle explorer: qing; consider create_task({ target: "qing", options: { independent: true');

		// Releasing a refused send lets the retry emit the hint again
		first.release();
		const retry = planCapacityFooter({
			owner: "boss",
			team,
			tasks: [],
			explorerOpportunity: oppBig,
			deltaTracker: delta,
			now: 21_000,
		});
		expect(retry.footer).toContain("Fresh-eyes acceptance opportunity");
		retry.commit();

		// After commit, same (owner, rootTaskId, converged) edge never repeats
		const duplicate = planCapacityFooter({
			owner: "boss",
			team,
			tasks: [],
			explorerOpportunity: oppBig,
			deltaTracker: delta,
			now: 22_000,
		});
		expect(duplicate.footer).not.toContain("Fresh-eyes acceptance opportunity");

		// Permanently suppressed once explorerTasksCount > 0 (even without deltaTracker)
		const alreadyChecked = planCapacityFooter({
			owner: "boss",
			team,
			tasks: [],
			explorerOpportunity: { ...oppBig, explorerTasksCount: 1 },
			now: 23_000,
		});
		expect(alreadyChecked.footer).not.toContain("Fresh-eyes acceptance opportunity");

		// Mid-flight milestone with idle explorer
		const milestone = planCapacityFooter({
			owner: "boss",
			team,
			tasks: [],
			explorerOpportunity: { ...oppBig, rootTaskId: "t-root-mid", openStaffTasks: 1 },
			now: 24_000,
		});
		expect(milestone.footer).toContain("Fresh-eyes acceptance opportunity (root t-root-mid:");

		// Roster without any explorer -> suggests hiring a temporary explorer only when converged & qualifying
		const projNoExp = freshProject("explorer-hint-noexp");
		const teamNoExp = loadTeam(projNoExp.paths);
		hireMembers(teamNoExp, projNoExp.paths, [{ name: "bai", codename: "Bai", role: "worker", department: "" }]);
		saveTeam(projNoExp.paths, teamNoExp);

		const midNoExp = planCapacityFooter({
			owner: "boss",
			team: teamNoExp,
			tasks: [],
			explorerOpportunity: { ...oppBig, openStaffTasks: 1 },
			now: 25_000,
		});
		expect(midNoExp.footer).not.toContain("Fresh-eyes acceptance opportunity");

		const convergedNoExp = planCapacityFooter({
			owner: "boss",
			team: teamNoExp,
			tasks: [],
			explorerOpportunity: oppBig,
			now: 26_000,
		});
		expect(convergedNoExp.footer).toContain("no explorer on roster");
		expect(convergedNoExp.footer).toContain("hiring a temporary explorer");
	});

	it("runtime buildExplorerOpportunity aggregates task-history modules and suppresses hint after an auto-released temporary explorer", async () => {
		const dir = initGitRepo("steward-explorer-opp-rt-");
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "bai", codename: "Bai", role: "worker", department: "" },
			{ name: "qing", codename: "Qing", role: "explorer", department: "" },
		]);
		saveTeam(paths, team);

		const rt = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
		rt.config.agentFeedback = "normal";
		try {
			const root = await rt.createTask("boss", "Refactor workflow modules", undefined, "user", {
				title: "Workflow refactor",
			});
			const now = Date.now();
			const histBase = {
				version: 1 as const,
				assigner: "boss",
				assignerLabel: "boss",
				target: "bai",
				targetLabel: "Bai",
				targetRole: "worker" as const,
				department: "",
				rootTaskId: root.taskId,
				parentTaskId: root.taskId,
				text: "subtask",
				outcome: "done" as const,
				createdAt: now - 5000,
				finishedAt: now - 1000,
				durationMs: 4000,
				closedBy: "boss",
				closedByLabel: "boss",
			};
			appendTaskHistory(paths, { ...histBase, taskId: "t-s1", touchedFiles: ["src/workflow/runtime.ts"] });
			appendTaskHistory(paths, { ...histBase, taskId: "t-s2", touchedFiles: ["src/team/authz.ts"] });
			appendTaskHistory(paths, { ...histBase, taskId: "t-s3", touchedFiles: ["src/rack/rack.ts"] });

			const footerBefore = rt.formatCapacityFooter("boss", { forceFull: true });
			expect(footerBefore).toContain("Fresh-eyes acceptance opportunity");
			expect(footerBefore).toContain("3 done across 3 modules");
			expect(footerBefore).toContain("idle explorer: qing");

			// Record a completed task from a temporary explorer that has already been released (not in team.members)
			appendTaskHistory(paths, {
				...histBase,
				taskId: "t-exp-temp",
				target: "temp-exp-gone",
				targetLabel: "TempExp",
				targetRole: "explorer",
				independent: true,
			});
			// Reset delta tracker so suppression comes strictly from explorerTasksCount > 0
			rt.resetFooterDelta("boss");
			const footerAfter = rt.formatCapacityFooter("boss", { forceFull: true });
			expect(footerAfter).not.toContain("Fresh-eyes acceptance opportunity");
		} finally {
			await rt.stopAndWait();
		}
	});
});
