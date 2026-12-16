import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { sessionFile, stewardPaths } from "../../src/project/paths.js";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.js";
import {
	CONTEXT_RESET_TYPE,
	DEFAULT_ROLE_CONTEXT_MODE,
	parseContextModeStrict,
	resolveEffectiveContextMode,
} from "../../src/rack/rack-protocol.js";
import { saveTeam } from "../../src/team/team.js";
import type { Team } from "../../src/team/types.js";
import { formatAcceptanceCard } from "../../src/workflow/acceptance.js";
import {
	CLONE_SEED_TYPE,
	distillSessionFileForContextMode,
	parseSessionJsonlEntries,
	resetSessionFileFresh,
	resolveActiveBranchEntries,
} from "../../src/workflow/clone-seed.js";
import {
	evaluateDispatchContextHint,
	formatMemberProfilesView,
	inspectMemberSessionContext,
	profileStorageOf,
	recordMemberTaskCompletion,
} from "../../src/workflow/member-profile.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";

const runtimes: StewardRuntime[] = [];
const cleanups: Array<() => void> = [];
afterEach(async () => {
	while (runtimes.length > 0) {
		const rt = runtimes.pop()!;
		try {
			await rt.stopAndWait();
		} catch {
			// Ignore teardown errors.
		}
	}
	while (cleanups.length > 0) cleanups.pop()?.();
});

function deferred<T>() {
	let resolve!: (v: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

async function waitUntil(pred: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!pred()) {
		if (Date.now() > deadline) throw new Error(`waitUntil timed out: ${label}`);
		await new Promise((r) => setTimeout(r, 15));
	}
}

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function initGitRepo(cwd: string): void {
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd,
			stdio: "pipe",
			env: {
				...process.env,
				GIT_AUTHOR_NAME: "Test",
				GIT_AUTHOR_EMAIL: "test@example.com",
				GIT_COMMITTER_NAME: "Test",
				GIT_COMMITTER_EMAIL: "test@example.com",
			},
		});
	git("init", "-b", "main");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	mkdirSync(join(cwd, "src", "workflow"), { recursive: true });
	writeFileSync(join(cwd, "src", "workflow", "sample.ts"), "export const v = 1;\n", "utf8");
	git("add", ".");
	git("commit", "-m", "init");
}

function makeSampleSessionJsonl(sessionPath: string, opts?: { taskTurns?: number; compactions?: number; contextTokens?: number }): void {
	mkdirSync(join(sessionPath, ".."), { recursive: true });
	const lines: string[] = [
		JSON.stringify({
			type: "session",
			version: 3,
			id: "sess-1",
			timestamp: "2026-12-16T00:00:00.000Z",
			cwd: "/repo",
		}),
	];
	let prevId: string | null = null;
	const push = (entry: Record<string, unknown>) => {
		lines.push(JSON.stringify(entry));
		prevId = String(entry.id);
	};
	const taskTurns = opts?.taskTurns ?? 2;
	const compactions = opts?.compactions ?? 1;
	const finalTokens = opts?.contextTokens ?? 48_000;

	for (let i = 1; i <= taskTurns; i += 1) {
		if (i === 1 && compactions > 0) {
			for (let c = 1; c <= compactions; c += 1) {
				push({
					type: "compaction",
					id: `cmp${c}`,
					parentId: prevId,
					timestamp: `2026-12-16T00:00:1${c}.000Z`,
					summary: `Compaction summary #${c}`,
				});
			}
		}
		push({
			type: "message",
			id: `u${i}`,
			parentId: prevId,
			timestamp: `2026-12-16T00:0${i}:00.000Z`,
			message: {
				role: "user",
				content: `[from boss]\nNew task t-old-${i} (details in the latest [TASKS] state block below)`,
			},
		});
		push({
			type: "message",
			id: `a${i}-call`,
			parentId: prevId,
			timestamp: `2026-12-16T00:0${i}:05.000Z`,
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: `tc-${i}`, name: "read", arguments: { path: `src/workflow/mod${i}.ts` } }],
				usage: { input: 2_000 * i, output: 150, cacheRead: 10_000, cacheWrite: 0, totalTokens: 12_150 + 2_000 * i },
			},
		});
		push({
			type: "message",
			id: `tr${i}`,
			parentId: prevId,
			timestamp: `2026-12-16T00:0${i}:06.000Z`,
			message: {
				role: "toolResult",
				toolCallId: `tc-${i}`,
				toolName: "read",
				content: [{ type: "text", text: `export function mod${i}() { return ${i}; }\n` }],
				isError: false,
			},
		});
		push({
			type: "message",
			id: `a${i}`,
			parentId: prevId,
			timestamp: `2026-12-16T00:0${i}:10.000Z`,
			message: {
				role: "assistant",
				content: [{ type: "text", text: `Verified mod${i}.ts behavior and invariants.` }],
				usage: {
					input: i === taskTurns ? finalTokens - 500 : 10_000,
					output: 500,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: i === taskTurns ? finalTokens : 10_500,
				},
			},
		});
	}
	writeFileSync(sessionPath, `${lines.join("\n")}\n`, "utf8");
}

it("contextMode protocol defaults and strict validation", () => {
	expect(DEFAULT_ROLE_CONTEXT_MODE).toEqual({
		boss: "continue",
		worker: "continue",
		reviewer: "continue",
		explorer: "distilled",
		manager: "continue",
	});
	expect(resolveEffectiveContextMode(undefined, "worker")).toBe("continue");
	expect(resolveEffectiveContextMode(undefined, "explorer")).toBe("distilled");
	expect(resolveEffectiveContextMode("fresh", "worker")).toBe("fresh");
	expect(resolveEffectiveContextMode("continue", "explorer")).toBe("continue");

	expect(parseContextModeStrict(undefined)).toEqual({ ok: true, mode: undefined });
	expect(parseContextModeStrict(" FRESH ")).toEqual({ ok: true, mode: "fresh" });
	expect(parseContextModeStrict("distilled")).toEqual({ ok: true, mode: "distilled" });
	const bad = parseContextModeStrict("wipe");
	expect(bad.ok).toBe(false);
});

it("cold on-disk fresh & distilled resets switch to a parentless root branch while preserving 100% billing history", () => {
	const dir = makeTempDir("steward-ctx-disk-");
	const freshPath = join(dir, "fresh.jsonl");
	makeSampleSessionJsonl(freshPath, { taskTurns: 3, compactions: 2, contextTokens: 126_000 });

	const beforeEntries = parseSessionJsonlEntries(freshPath);
	const beforeTelemetry = inspectMemberSessionContext(freshPath, { contextWindow: 200_000 });
	expect(beforeTelemetry).toEqual({
		contextTokens: 126_000,
		contextWindow: 200_000,
		compactions: 2,
		tasksInSession: 3,
	});

	const freshRes = resetSessionFileFresh(freshPath, "rework:t-123");
	expect(freshRes.reset).toBe(true);
	const afterFreshAll = parseSessionJsonlEntries(freshPath);
	// Every prior billing entry remains in the JSONL file.
	expect(afterFreshAll.length).toBe(beforeEntries.length + 1);
	const activeAfterFresh = resolveActiveBranchEntries(afterFreshAll) as Array<Record<string, unknown>>;
	expect(activeAfterFresh.length).toBe(1);
	expect(activeAfterFresh[0]?.type).toBe("custom");
	expect(activeAfterFresh[0]?.customType).toBe(CONTEXT_RESET_TYPE);
	expect(activeAfterFresh[0]?.parentId).toBeNull();
	// Active-branch telemetry resets cleanly to 0 after root-branch switch.
	expect(inspectMemberSessionContext(freshPath, { contextWindow: 200_000 })).toEqual({
		contextTokens: 0,
		contextWindow: 200_000,
		compactions: 0,
		tasksInSession: 0,
	});

	// Distilled mode preserves verified read-only knowledge on a clean root branch with 0 extra LLM turns.
	const distillPath = join(dir, "distill.jsonl");
	makeSampleSessionJsonl(distillPath, { taskTurns: 2, compactions: 1, contextTokens: 64_000 });
	const beforeDistillAll = parseSessionJsonlEntries(distillPath);
	const knowledge = distillSessionFileForContextMode(
		distillPath,
		{
			sourceName: "hai",
			sourceCodename: "Hai",
			sourceRole: "worker",
			targetName: "hai",
			targetCodename: "Hai",
			targetRole: "worker",
		},
		{ reason: "task:t-456" },
	);
	expect(knowledge).toBeDefined();
	expect(knowledge?.empty).toBe(false);
	expect(knowledge?.readCount).toBe(2);
	const afterDistillAll = parseSessionJsonlEntries(distillPath);
	expect(afterDistillAll.length).toBe(beforeDistillAll.length + 1);
	const activeAfterDistill = resolveActiveBranchEntries(afterDistillAll) as Array<Record<string, unknown>>;
	expect(activeAfterDistill.length).toBe(1);
	expect(activeAfterDistill[0]?.type).toBe("custom_message");
	expect(activeAfterDistill[0]?.customType).toBe(CLONE_SEED_TYPE);
	expect(activeAfterDistill[0]?.parentId).toBeNull();
	expect(String(activeAfterDistill[0]?.content ?? "")).toContain("src/workflow/mod1.ts");
	expect(readFileSync(distillPath, "utf8")).toContain('"totalTokens":64000');
});

it("rack profile telemetry resolves the session model context window from the latest model_change", () => {
	const root = makeTempDir("steward-ctx-rack-telemetry-");
	const sessionPath = join(root, "sessions", "hai.jsonl");
	makeSampleSessionJsonl(sessionPath, { taskTurns: 1, compactions: 0, contextTokens: 48_000 });
	const lines = readFileSync(sessionPath, "utf8").split("\n");
	// Session model metadata is header-adjacent and not part of the active message branch.
	lines.splice(
		1,
		0,
		JSON.stringify({
			type: "model_change",
			id: "mc-1",
			parentId: null,
			timestamp: "2026-12-16T00:00:00.000Z",
			provider: "stub",
			modelId: "probe",
		}),
	);
	writeFileSync(sessionPath, lines.join("\n"), "utf8");
	writeFileSync(
		join(root, "team.json"),
		JSON.stringify({
			departments: [],
			members: { hai: { name: "hai", codename: "Hai", role: "worker", sessionFile: "sessions/hai.jsonl" } },
		}),
		"utf8",
	);

	const resolved: Array<[string, string]> = [];
	const view = readMemberTasksFromDisk(
		root,
		"hai",
		"worker",
		undefined,
		1,
		"profiles",
		{ member: "hai" },
		(provider, modelId) => {
			resolved.push([provider, modelId]);
			return provider === "stub" && modelId === "probe" ? 200_000 : undefined;
		},
	);
	expect(resolved).toEqual([["stub", "probe"]]);
	expect(view).toContain("context used: 48.0k / 200.0k (24%)");
});

it("profile views display live session context telemetry and soft hints fire only when warranted", () => {
	const dir = makeTempDir("steward-ctx-prof-");
	const storage = {
		profilesPath: join(dir, "member-profiles.json"),
		lockDir: join(dir, "locks"),
	};
	recordMemberTaskCompletion(storage, {
		taskId: "t-1",
		target: "hai",
		generation: 1,
		role: "worker",
		title: "Fix workflow recovery",
		text: "Fix workflow recovery",
		finishedAt: Date.now() - 10_000,
		reworkCount: 0,
		touchedFiles: ["src/workflow/recovery.ts"],
	});
	const viewEn = formatMemberProfilesView(
		[
			{
				name: "hai",
				codename: "Hai",
				role: "worker",
				generation: 1,
				liveStatus: "idle",
				sessionContext: { contextTokens: 126_000, contextWindow: 200_000, compactions: 3, tasksInSession: 8 },
			},
		],
		JSON.parse(readFileSync(storage.profilesPath, "utf8")),
		{ detailed: true, lang: "en" },
	);
	expect(viewEn).toContain("session context:");
	expect(viewEn).toContain("context used: 126.0k / 200.0k (63%)");
	expect(viewEn).toContain("compactions: 3");
	expect(viewEn).toContain("tasks in session: 8");
	expect(viewEn).toContain("last module: workflow");

	// Soft dispatch context hint: fires on unrelated module + high session load, stays silent on same module or explicit fresh.
	const hint = evaluateDispatchContextHint({
		target: "Hai(hai)",
		role: "worker",
		sessionContext: { contextTokens: 150_000, contextWindow: 200_000, compactions: 1, tasksInSession: 8 },
		recentModules: ["workflow"],
		incomingModules: ["tui"],
	});
	expect(hint).toContain("8 tasks in session");
	expect(hint).toContain('contextMode: "fresh" or "distilled"');
	expect(
		evaluateDispatchContextHint({
			target: "Hai(hai)",
			role: "worker",
			sessionContext: { contextTokens: 150_000, contextWindow: 200_000, compactions: 1, tasksInSession: 8 },
			recentModules: ["workflow"],
			incomingModules: ["workflow"],
		}),
	).toBeUndefined();
	expect(
		evaluateDispatchContextHint({
			target: "Hai(hai)",
			role: "worker",
			explicitContextMode: "fresh",
			sessionContext: { contextTokens: 150_000, contextWindow: 200_000, compactions: 1, tasksInSession: 8 },
			recentModules: ["workflow"],
			incomingModules: ["tui"],
		}),
	).toBeUndefined();

	// [ACCEPT BLOCKED] card appends soft fresh-rework hint when reworkCount >= 2.
	const blockedCard = formatAcceptanceCard({
		taskId: "t-9",
		title: "Stuck patch",
		target: "hai",
		targetLabel: "Hai",
		version: 3,
		hasWorktree: true,
		state: {
			forVersion: 3,
			stage: "blocked",
			checks: [],
			reviewDecision: "required",
			startedAt: Date.now() - 5000,
			updatedAt: Date.now(),
			blockReason: "changes_required",
			autoReworkCount: 2,
		},
		driftText: "none",
		reworkCount: 2,
	});
	expect(blockedCard).toContain("[Context Hint]");
	expect(blockedCard).toContain('contextMode: "fresh"');
});

it("E2E: rework_task(contextMode) keeps taskId & worktree, refuses on streaming turn, and create_task queues context resets cleanly", async () => {
	const cwd = makeTempDir("steward-ctx-e2e-");
	initGitRepo(cwd);
	const paths = stewardPaths(cwd);
	const nowIso = new Date().toISOString();
	const team: Team = {
		version: 1,
		createdAt: nowIso,
		root: cwd,
		departments: [],
		members: {
			hai: {
				name: "hai",
				codename: "Hai",
				role: "worker",
				department: "",
				generation: 1,
				hiredAt: nowIso,
				sessionFile: "members/hai/session.jsonl",
			},
			lin: {
				name: "lin",
				codename: "Lin",
				role: "reviewer",
				department: "",
				generation: 1,
				hiredAt: nowIso,
				sessionFile: "members/lin/session.jsonl",
			},
			qing: {
				name: "qing",
				codename: "Qing",
				role: "explorer",
				department: "",
				generation: 1,
				hiredAt: nowIso,
				sessionFile: "members/qing/session.jsonl",
			},
		},
	};
	saveTeam(paths, team);

	// Seed hai's profile history; write hai's session JSONL once runtime has resolved/registered its session path.
	recordMemberTaskCompletion(profileStorageOf(paths), {
		taskId: "t-prev",
		target: "hai",
		generation: 1,
		role: "worker",
		title: "Workflow fix",
		text: "Workflow fix",
		finishedAt: Date.now() - 5_000,
		reworkCount: 0,
		touchedFiles: ["src/workflow/sample.ts"],
	});

	const rt = new StewardRuntime({
		cwd,
		sessionId: "boss-ctx-e2e",
		deliverToBoss: () => true,
		idleCoalesceMs: 0,
	});
	runtimes.push(rt);

	const resetCalls: Array<{ name: string; mode: string; reason?: string }> = [];
	const explorerResetCalls: string[] = [];
	const seenPrompts: Array<{ name: string; prompt: string }> = [];
	const gates = new Map<string, ReturnType<typeof deferred<{ status: "done" | "failed"; text: string }>>>();
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.resetMemberContext = async (name, mode, options) => {
		resetCalls.push({ name, mode, reason: options?.reason });
		return { ok: true, mode, chars: 0 };
	};
	rt.pool.resetExplorerContext = async (name) => {
		explorerResetCalls.push(name);
		return { ok: true, chars: 500, fellBack: false };
	};
	rt.pool.runTask = async (name, prompt) => {
		seenPrompts.push({ name, prompt });
		const g = deferred<{ status: "done" | "failed"; text: string }>();
		gates.set(name, g);
		return await g.promise;
	};
	rt.start();

	const haiSession =
		rt.pool.sessionOf("hai") ?? sessionFile(paths, "hai", 1, rt.team.members.hai?.sessionFile);
	makeSampleSessionJsonl(haiSession, { taskTurns: 7, compactions: 2, contextTokens: 118_000 });

	// Profile view for hai surfaces live session context telemetry from hai's session.jsonl.
	const haiProfile = rt.getTaskText({ section: "profiles", member: "hai" });
	expect(haiProfile).toContain("session context:");
	expect(haiProfile).toContain("compactions: 2");
	expect(haiProfile).toContain("tasks in session: 7");

	// 1) Dispatching hai onto an unrelated module (tui) without contextMode emits the soft [Context Hint].
	const t1 = await rt.createTask("hai", "Fix TUI layout", undefined, undefined, {
		isolate: true,
		files: ["src/tui/panel.ts"],
	});
	expect(t1.contextHint).toContain("7 tasks in session");
	expect(t1.contextHint).toContain('contextMode: "fresh" or "distilled"');
	await waitUntil(() => gates.has("hai"), 5_000, "hai t1 start");
	const originalWorktreePath = rt.worktreeOf(t1.taskId)?.path;
	expect(originalWorktreePath).toBeTruthy();

	// 2) While t1 is actively streaming, rework_task with contextMode="fresh" MUST be refused cleanly!
	const refusedStreaming = await rt.reworkTask("boss", t1.taskId, "Try fresh approach", undefined, undefined, {
		contextMode: "fresh",
	});
	expect(refusedStreaming.ok).toBe(false);
	expect(refusedStreaming.message).toContain("actively running");

	// Finish round 1 so t1 enters pending_review.
	gates.get("hai")!.resolve({ status: "done", text: "first attempt" });
	gates.delete("hai");
	await waitUntil(() => rt.assignedTasks.get(t1.taskId)?.state === "pending_review", 5_000, "t1 pending_review");

	// 3) Rework t1 with contextMode="fresh": keeps the exact same taskId and worktree, invokes resetMemberContext("fresh")!
	const rw1 = await rt.reworkTask("boss", t1.taskId, "Re-evaluate edge cases cleanly", undefined, undefined, {
		contextMode: "fresh",
	});
	expect(rw1.ok, rw1.message).toBe(true);
	expect(rw1.message).toContain("[contextMode: fresh]");
	await waitUntil(() => gates.has("hai"), 5_000, "hai t1 rework start");
	expect(rt.worktreeOf(t1.taskId)?.path).toBe(originalWorktreePath);
	expect(resetCalls).toContainEqual({ name: "hai", mode: "fresh", reason: `rework:${t1.taskId}` });
	expect(seenPrompts.at(-1)?.prompt).toContain("[Fresh context]");

	// Round 2 finishes -> rework a 2nd time WITHOUT contextMode -> soft [Context Hint] appears on receipt.
	gates.get("hai")!.resolve({ status: "done", text: "second attempt" });
	gates.delete("hai");
	await waitUntil(() => rt.assignedTasks.get(t1.taskId)?.state === "pending_review", 5_000, "t1 pending_review 2");
	const rw2 = await rt.reworkTask("boss", t1.taskId, "Still missing boundary check");
	expect(rw2.ok).toBe(true);
	expect(rw2.message).toContain("[Context Hint]");
	expect(rw2.message).toContain('contextMode: "fresh"');
	await waitUntil(() => gates.has("hai"), 5_000, "hai t1 rework 2 start");
	gates.get("hai")!.resolve({ status: "done", text: "third attempt" });
	gates.delete("hai");
	await waitUntil(() => rt.assignedTasks.get(t1.taskId)?.state === "pending_review", 5_000, "t1 pending_review 3");

	// 4) Non-write reviewer running a task: a second task with contextMode="distilled" queues until idle boundary instead of concurrent insert!
	await rt.createTask("lin", "Review patch A", undefined, undefined, { readOnly: true });
	await waitUntil(() => gates.has("lin"), 5_000, "lin rev1 start");
	const rev2 = await rt.createTask("lin", "Independent review of patch B", undefined, undefined, {
		readOnly: true,
		contextMode: "distilled",
	});
	expect(rt.assignedTasks.get(rev2.taskId)?.state).toBe("queued");
	expect(resetCalls.some((c) => c.name === "lin")).toBe(false);
	gates.get("lin")!.resolve({ status: "done", text: "Approved patch A" });
	gates.delete("lin");
	await waitUntil(() => resetCalls.some((c) => c.name === "lin" && c.mode === "distilled"), 5_000, "lin distilled reset at idle boundary");
	await waitUntil(() => gates.has("lin"), 5_000, "lin rev2 start");
	expect(seenPrompts.at(-1)?.prompt).toContain("[Distilled context]");
	gates.get("lin")!.resolve({ status: "done", text: "Approved patch B" });
	gates.delete("lin");

	// 5) Explorer with explicit contextMode="fresh" calls resetMemberContext("fresh") instead of resetExplorerContext;
	//    Explorer with contextMode="continue" skips pre-task resetExplorerContext.
	const expFresh = await rt.createTask("qing", "Blank-slate check", undefined, undefined, {
		contextMode: "fresh",
		readOnly: true,
	});
	await waitUntil(() => gates.has("qing"), 5_000, "qing fresh start");
	expect(resetCalls).toContainEqual({ name: "qing", mode: "fresh", reason: `task:${expFresh.taskId}` });
	expect(explorerResetCalls.length).toBe(0);
	gates.get("qing")!.resolve({ status: "done", text: "looks clean" });
	gates.delete("qing");
	await waitUntil(() => !rt.assignedTasks.has(expFresh.taskId), 5_000, "qing fresh auto-close");
	// Post-task explorer distillation runs once after expFresh completes.
	await waitUntil(() => explorerResetCalls.length === 1, 5_000, "qing post-task reset");

	const expCont = await rt.createTask("qing", "Continue check", undefined, undefined, {
		contextMode: "continue",
		readOnly: true,
	});
	await waitUntil(() => gates.has("qing"), 5_000, "qing continue start");
	// Pre-task resetExplorerContext was skipped for contextMode="continue" (still only 1 from prior post-task).
	expect(explorerResetCalls.length).toBe(1);
	gates.get("qing")!.resolve({ status: "done", text: "done" });
	gates.delete("qing");
	await waitUntil(() => !rt.assignedTasks.has(expCont.taskId), 5_000, "qing cont auto-close");
});
