import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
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
