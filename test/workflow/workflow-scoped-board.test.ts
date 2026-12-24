import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { createBoardTool } from "../../src/tools/boss/board.js";
import { handleMemberBoardForHost } from "../../src/workflow/delivery/member-rpc.js";
import { mutateWorkflowLedger } from "../../src/workflow/graph-store.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";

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

function makeProject(): string {
	const dir = mkdtempSync(join(tmpdir(), "steward-wf-board-"));
	tempDirs.push(dir);
	return dir;
}

function fakeCtx(): ExtensionToolContext {
	return {} as ExtensionToolContext;
}

function createRuntime(dir: string): StewardRuntime {
	const rt = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => true,
		idleCoalesceMs: 0,
	});
	runtimes.push(rt);
	return rt;
}

describe("workflow-scoped board (board({ wfId }) lifecycle, inheritance, and shared budget)", () => {
	it("inherits Boss root workflow board across active descendants, stays clean-room for explorer, and auto-clears on finish_wf", async () => {
		const dir = makeProject();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "alice", role: "worker", department: "" },
			{ name: "bob", role: "worker", department: "" },
			{ name: "scout", role: "explorer", department: "" },
		]);
		saveTeam(paths, team);

		const rt = createRuntime(dir);
		const boardTool = createBoardTool(() => rt);

		// Persistent team-level board
		const teamWrite = await boardTool.execute(
			"b-team",
			{ content: "Team convention: keep commits atomic." },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(teamWrite.isError).toBeFalsy();

		// Create Boss root workflow
		const rootCreated = await rt.createWf("boss", {
			target: "boss",
			goal: "Full project multi-round audit",
		});
		expect(rootCreated.ok).toBe(true);
		const rootWfId = rootCreated.wfId!;

		// Write workflow-scoped board on Boss root workflow (with a secret to verify M13 redaction)
		const wfWrite = await boardTool.execute(
			"b-wf-1",
			{
				wfId: rootWfId,
				content: "Audit rule: one bug per fix. token=ghp_1234567890abcdefghijklmnop1234567890",
			},
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(wfWrite.isError).toBeFalsy();

		// Prepend & targeted edit work on wfId board
		const wfPrepend = await boardTool.execute(
			"b-wf-2",
			{ wfId: rootWfId, prepend: "Priority: verify trigger paths." },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(wfPrepend.isError).toBeFalsy();

		const wfRead = await boardTool.execute("b-wf-read", { wfId: rootWfId }, undefined, undefined, fakeCtx());
		expect(wfRead.isError).toBeFalsy();
		const readText = (wfRead.content[0] as { text: string }).text;
		expect(readText).toContain("Priority: verify trigger paths.");
		expect(readText).toContain("Audit rule: one bug per fix.");
		expect(readText).not.toContain("ghp_1234567890");

		// Seed an active child task for alice under rootWfId, an active task for explorer scout under rootWfId,
		// while bob remains idle.
		const host = (rt as unknown as {
			host: {
				mutateAssignedTasks: (
					fn: (tasks: Map<string, Record<string, unknown>>, markDirty: () => void) => void,
				) => void;
			};
		}).host;
		host.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-alice-child", {
				taskId: "t-alice-child",
				target: "alice",
				assigner: "boss",
				assignerLabel: "boss",
				parentTaskId: rootWfId,
				rootTaskId: rootWfId,
				text: "Fix issue A",
				state: "active",
				createdAt: Date.now(),
			});
			tasks.set("t-scout-child", {
				taskId: "t-scout-child",
				target: "scout",
				assigner: "boss",
				assignerLabel: "boss",
				parentTaskId: rootWfId,
				rootTaskId: rootWfId,
				text: "Investigate module X",
				state: "active",
				readOnly: true,
				createdAt: Date.now(),
			});
			markDirty();
		});

		// Boss state block shows Workflow board FIRST, then Team board, inside one [BOARD] section.
		const bossState = rt.stewardState()?.state ?? "";
		expect(bossState).toContain(`Workflow board (${rootWfId}):`);
		expect(bossState).toContain("Team board:");
		expect(bossState.indexOf(`Workflow board (${rootWfId}):`)).toBeLessThan(bossState.indexOf("Team board:"));

		// Active participant alice sees Workflow board (rootWfId) + Team board.
		const aliceCtx = rt.memberContextOf("alice")?.state ?? "";
		expect(aliceCtx).toContain(`Workflow board (${rootWfId}):`);
		expect(aliceCtx).toContain("Team board:");

		// Idle bob does NOT see rootWfId's workflow board (only persistent Team board).
		const bobCtx = rt.memberContextOf("bob")?.state ?? "";
		expect(bobCtx).not.toContain(`Workflow board (${rootWfId}):`);
		expect(bobCtx).toContain("Team convention: keep commits atomic.");

		// Explorer scout stays strictly clean-room (neither workflow nor persistent board).
		const scoutCtx = rt.memberContextOf("scout")?.state ?? "";
		expect(scoutCtx).not.toContain("[BOARD]");
		expect(scoutCtx).not.toContain("Audit rule: one bug per fix.");

		// Close alice's child task and finish Boss root workflow -> workflow board disappears cleanly!
		host.mutateAssignedTasks((tasks, markDirty) => {
			tasks.delete("t-alice-child");
			tasks.delete("t-scout-child");
			markDirty();
		});
		const finished = await rt.finishWf("boss", { wfId: rootWfId, outcome: "done", summary: "Audit complete" });
		expect(finished.ok).toBe(true);

		// Start a brand-new unrelated Boss root workflow: previous rootWfId board must be completely gone,
		// while long-term Team board persists cleanly.
		const nextRoot = await rt.createWf("boss", {
			target: "boss",
			goal: "Evaluate project from user perspective",
		});
		expect(nextRoot.ok).toBe(true);
		const bossAfter = rt.stewardState()?.state ?? "";
		expect(bossAfter).not.toContain(`Workflow board (${rootWfId}):`);
		expect(bossAfter).not.toContain("Audit rule: one bug per fix.");
		expect(bossAfter).toContain("Team convention: keep commits atomic.");

		// Reading finished workflow board fails cleanly.
		const afterRead = await boardTool.execute("b-wf-gone", { wfId: rootWfId }, undefined, undefined, fakeCtx());
		expect(afterRead.isError).toBe(true);
		expect((afterRead.content[0] as { text: string }).text).toMatch(/not found or already finished/i);
	});

	it("stores pipeline workflow board on workflows.json, renders it in get_wf, enforces 800-char shared budget, and keeps Boss state uncluttered", async () => {
		const dir = makeProject();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "alice", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const rt = createRuntime(dir);
		const boardTool = createBoardTool(() => rt);

		// Seed persistent root board (500 chars)
		const longTeamRule = `Persistent rule: ${"T".repeat(480)}`;
		await boardTool.execute("b-team", { content: longTeamRule }, undefined, undefined, fakeCtx());

		// Seed a live pipeline workflow wf-pipe in workflows.json + active step task for alice
		const wfId = "wf-pipe1234";
		const now = Date.now();
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows[wfId] = {
				version: 3,
				id: wfId,
				name: "Pipeline contract",
				owner: "boss",
				ownerDepartment: "",
				round: 1,
				reworkCount: 0,
				contributors: [],
				entryNodes: ["impl"],
				outputNodes: ["impl"],
				status: "running",
				nodes: {
					impl: {
						id: "impl",
						kind: "agent",
						target: "alice",
						goal: "Implement feature",
						state: "running",
						taskId: "t-pipe-step1",
						pipe: "summary",
						activations: 1,
						updatedAt: now,
					},
				},
				nodeOrder: ["impl"],
				edges: [],
				edgeStates: Object.create(null),
				edgeSeq: 0,
				activitySeq: 1,
				createdAt: now,
				roundStartedAt: now,
				updatedAt: now,
			};
			markDirty();
		});
		const host = (rt as unknown as {
			host: {
				mutateAssignedTasks: (
					fn: (tasks: Map<string, Record<string, unknown>>, markDirty: () => void) => void,
				) => void;
			};
		}).host;
		host.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-pipe-step1", {
				taskId: "t-pipe-step1",
				workflowId: wfId,
				workflowNodeId: "impl",
				target: "alice",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Implement feature",
				state: "active",
				createdAt: now,
			});
			markDirty();
		});

		// Write 500-char workflow board (together with 500-char team board -> > 800 chars, triggers shared-budget truncation)
		const longWfBoard = `Pipeline contract: ${"W".repeat(480)}`;
		const writeRes = await boardTool.execute("b-pipe", { wfId, content: longWfBoard }, undefined, undefined, fakeCtx());
		expect(writeRes.isError).toBeFalsy();

		// Boss state block does NOT dump child pipeline boards (only Boss root workflows appear there).
		const bossState = rt.stewardState()?.state ?? "";
		expect(bossState).not.toContain(`Workflow board (${wfId}):`);

		// Active worker alice sees workflow board prioritized within 800-char [BOARD] budget with get_wf truncation pointer.
		const aliceState = rt.memberContextOf("alice")?.state ?? "";
		const boardStart = aliceState.indexOf("[BOARD]\n");
		const boardEnd = aliceState.indexOf("\n[TASKS", boardStart);
		const boardSection = aliceState.slice(boardStart + "[BOARD]\n".length, boardEnd);
		expect(boardSection).toContain(`Workflow board (${wfId}):`);
		expect(boardSection).toContain("Pipeline contract:");
		expect(boardSection).toContain(`get_wf({ wfId: "${wfId}" })`);
		// Truncated body (excluding hint line) stays within 800 chars.
		const bodyBeforeHint = boardSection.split("\n… [truncated")[0]!;
		expect(bodyBeforeHint.length).toBeLessThanOrEqual(800);

		// Single-workflow get_wf folds long (>240-char) [WORKFLOW BOARD] in `standard`, and expands it on `detail: "full"`.
		const wfView = rt.getWfText("boss", { wfId });
		expect(wfView).toContain("[WORKFLOW BOARD]");
		expect(wfView).toContain('pass detail="full" to expand');
		const wfViewFull = rt.getWfText("boss", { wfId, detail: "full" });
		expect(wfViewFull).toContain("[WORKFLOW BOARD]");
		expect(wfViewFull).toContain("Pipeline contract:");

		// Reject combining department + wfId or whitespace-only wfId.
		const mutual = await boardTool.execute(
			"b-bad-1",
			{ wfId, department: "eng" },
			undefined,
			undefined,
			fakeCtx(),
		);
		expect(mutual.isError).toBe(true);
		const blankWf = await boardTool.execute("b-bad-2", { wfId: "   " }, undefined, undefined, fakeCtx());
		expect(blankWf.isError).toBe(true);
	});

	it("enforces manager-scoped board({ wfId }) permissions via member RPC", async () => {
		const dir = makeProject();
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", role: "manager", department: "eng" },
			{ name: "w1", role: "worker", department: "eng" },
			{ name: "boss_w", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const rt = createRuntime(dir);
		const rootCreated = await rt.createWf("boss", { target: "boss", goal: "Company initiative" });
		const rootWfId = rootCreated.wfId!;
		expect(rt.mutateWorkflowBoard(rootWfId, { content: "Boss root guidance" }, "boss").ok).toBe(true);

		const now = Date.now();
		const engWfId = "wf-eng12345";
		const otherWfId = "wf-boss9999";
		mutateWorkflowLedger(paths, (ledger, markDirty) => {
			ledger.workflows[engWfId] = {
				version: 3,
				id: engWfId,
				owner: "m1",
				ownerDepartment: "eng",
				round: 1,
				reworkCount: 0,
				contributors: [],
				entryNodes: ["s1"],
				outputNodes: ["s1"],
				status: "running",
				nodes: {
					s1: { id: "s1", kind: "agent", target: "w1", goal: "Eng task", state: "running", taskId: "t-eng-1", pipe: "summary", activations: 1, updatedAt: now },
				},
				nodeOrder: ["s1"],
				edges: [],
				edgeStates: Object.create(null),
				edgeSeq: 0,
				activitySeq: 1,
				createdAt: now,
				roundStartedAt: now,
				updatedAt: now,
			};
			ledger.workflows[otherWfId] = {
				version: 3,
				id: otherWfId,
				owner: "boss",
				ownerDepartment: "",
				round: 1,
				reworkCount: 0,
				contributors: [],
				entryNodes: ["s1"],
				outputNodes: ["s1"],
				status: "running",
				nodes: {
					s1: { id: "s1", kind: "agent", target: "boss_w", goal: "Boss task", state: "running", taskId: "t-boss-1", pipe: "summary", activations: 1, updatedAt: now },
				},
				nodeOrder: ["s1"],
				edges: [],
				edgeStates: Object.create(null),
				edgeSeq: 0,
				activitySeq: 1,
				createdAt: now,
				roundStartedAt: now,
				updatedAt: now,
			};
			markDirty();
		});
		const host = (rt as unknown as {
			host: Parameters<typeof handleMemberBoardForHost>[0] & {
				mutateAssignedTasks: (
					fn: (tasks: Map<string, Record<string, unknown>>, markDirty: () => void) => void,
				) => void;
			};
		}).host;
		host.mutateAssignedTasks((tasks, markDirty) => {
			// Manager m1 has an active task under rootWfId
			tasks.set("t-mgr-root", {
				taskId: "t-mgr-root",
				target: "m1",
				assigner: "boss",
				assignerLabel: "boss",
				parentTaskId: rootWfId,
				rootTaskId: rootWfId,
				text: "Lead eng stream",
				reportPath: "",
				state: "active",
				createdAt: now,
			});
			// Worker w1 has an active task in engWfId
			tasks.set("t-eng-1", {
				taskId: "t-eng-1",
				workflowId: engWfId,
				workflowNodeId: "s1",
				target: "w1",
				assigner: "m1",
				assignerLabel: "m1",
				parentTaskId: "t-mgr-root",
				rootTaskId: rootWfId,
				text: "Eng task",
				reportPath: "",
				state: "active",
				createdAt: now,
			});
			markDirty();
		});

		const replies: string[] = [];
		const hooks = {
			replyToManager: async (_actor: unknown, text: string) => {
				replies.push(text);
			},
		};
		const mgrActor = { name: "m1", generation: 1 };

		// 1) Manager writes its own eng workflow board -> allowed
		await handleMemberBoardForHost(host, hooks, mgrActor, {
			kind: "board",
			requestId: "b-1",
			generation: 1,
			wfId: engWfId,
			content: "Eng API contract v2",
		});
		expect(replies.at(-1)).toContain(`Updated workflow board (${engWfId})`);

		// Worker w1 sees engWfId board AND inherited rootWfId board!
		const w1State = rt.memberContextOf("w1")?.state ?? "";
		expect(w1State).toContain(`Workflow board (${engWfId}):`);
		expect(w1State).toContain("Eng API contract v2");
		expect(w1State).toContain(`Workflow board (${rootWfId}):`);
		expect(w1State).toContain("Boss root guidance");

		// 2) Manager can READ Boss's rootWfId board (since m1 participates in rootWfId)
		await handleMemberBoardForHost(host, hooks, mgrActor, {
			kind: "board",
			requestId: "b-2",
			generation: 1,
			wfId: rootWfId,
		});
		expect(replies.at(-1)).toContain("Boss root guidance");

		// 3) Manager CANNOT WRITE Boss's rootWfId board
		await handleMemberBoardForHost(host, hooks, mgrActor, {
			kind: "board",
			requestId: "b-3",
			generation: 1,
			wfId: rootWfId,
			content: "Unauthorized overwrite",
		});
		expect(replies.at(-1)).toMatch(/Refused/i);

		// 4) Manager CANNOT READ or WRITE unrelated Boss workflow otherWfId
		await handleMemberBoardForHost(host, hooks, mgrActor, {
			kind: "board",
			requestId: "b-4",
			generation: 1,
			wfId: otherWfId,
		});
		expect(replies.at(-1)).toMatch(/Refused/i);
	});
});
