import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import * as __load4 from "../../src/extension/ordon.js";
import * as __load3 from "../../src/project/lock.js";
import * as __load0 from "../../src/project/paths.js";
import { ordonPaths } from "../../src/project/paths.js";
import { hireMembers, loadTeam, saveTeam, saveTeamNow } from "../../src/team/team.js";
import * as __load1 from "../../src/workflow/handover.js";
import * as runtimeModule from "../../src/workflow/runtime.js";
import * as __load2 from "../../src/workflow/task-history.js";

/** Temp dir created by the case: even a mid-assertion throw must clean it up in afterEach, leaving no debris in /tmp. */
const leftoverDirs: string[] = [];
const trackTemp = (dir: string): string => {
	leftoverDirs.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of leftoverDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Repo root: assertions read the `src/extension/ordon.ts` source itself. */
const root = fileURLToPath(new URL("../../", import.meta.url));
/** Hand-rolled Pi API / ctx / runtime internals only loosen structural types; no assertion or case title changes. */
type Handler = (...args: unknown[]) => unknown;
type ExtensionApiStub = Record<string, unknown>;
type HookCtx = { cwd: string; hasUI: boolean; mode?: string; ui: Record<string, unknown>; sessionManager: Record<string, unknown> };
const asExtension = (api: ExtensionApiStub): Parameters<typeof __load4.default>[0] =>
	api as unknown as Parameters<typeof __load4.default>[0];
const hookOf = (handlers: Map<string, Handler>, name: string): Handler => handlers.get(name) ?? (() => undefined);
const must = <T>(value: T | undefined, message: string): T => {
	if (value === undefined) throw new Error(message);
	return value;
};
const followUpBatcherOf = (runtime: unknown): {
	enqueue(who: string, item: { text: string; kind: string; from: string; taskId: string }): void;
	count(who: string): number;
} => (runtime as {
	followUpBatcher: {
		enqueue(who: string, item: { text: string; kind: string; from: string; taskId: string }): void;
		count(who: string): number;
	};
}).followUpBatcher;
const waitBarriersOf = (runtime: unknown): {
	arm(who: string, ids: string[], opts?: { mode?: "any" | "all" }): void;
	intercept(who: string, item: { taskId: string; from: string; text: string; department?: string }): void;
	get(who: string): { remaining: Set<string>; collected: Array<{ text: string }> } | undefined;
} => (runtime as {
	waitBarriers: {
		arm(who: string, ids: string[], opts?: { mode?: "any" | "all" }): void;
		intercept(who: string, item: { taskId: string; from: string; text: string; department?: string }): void;
		get(who: string): { remaining: Set<string>; collected: Array<{ text: string }> } | undefined;
	};
}).waitBarriers;

/** Assert on comment-stripped source: comments mention strings like sendUserMessage or "already dispatched" that must not count as implementation. */
function stripComments(source: string): string {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.split("\n")
		.filter((line) => !line.trim().startsWith("//"))
		.join("\n");
}

// ---------------------------------------------------------------- H5: a receipt is not user input
it("H5: while /ordon is focused, receipts delivered by the extension are not treated as user input", async () => {
	const code = stripComments(readFileSync(join(root, "src/extension/ordon.ts"), "utf8"));
	// The input hook admits only interactive and RPC sources; drop this guard and extension/followUp receipts can enter the resume trigger.
	const sourceGuardAt = code.indexOf('pi.on("input"');
	expect(sourceGuardAt >= 0, "src/extension/ordon.ts should register the input hook").toBeTruthy();
	expect(
		/if \(event\.source !== "interactive" && event\.source !== "rpc"\) return;/.test(code.slice(sourceGuardAt)),
		"src/extension/ordon.ts input hook must admit exactly interactive and rpc sources (H5 recurs)",
	).toBeTruthy();
	const guardAt = code.indexOf('event.source !== "interactive" && event.source !== "rpc"', sourceGuardAt);
	const focusGuardAt = code.indexOf('event.source !== "interactive" || !ui?.inMode', guardAt);
	const focusAt = code.indexOf("const focus = runtime?.focus", guardAt);
	// RPC input resumes through the shared branch but is never redirected to a focused member or forwarded to boss.
	expect(guardAt > 0 && focusGuardAt > guardAt && focusAt > focusGuardAt, "the source guards must run before reading focus").toBeTruthy();
});

it("H5: rpc input can resume paused work like interactive input, but is never redirected to a focused member and internal sources are ignored", async () => {
	const { default: install } = __load4;
	const { pauseStateFile } = __load0;
	const { OrdonRuntime } = runtimeModule;
	const captured: Array<InstanceType<typeof OrdonRuntime>> = [];
	let resolveStarted: ((rt: InstanceType<typeof OrdonRuntime>) => void) | undefined;
	const runtimeStarted = new Promise<InstanceType<typeof OrdonRuntime>>((resolve) => {
		resolveStarted = resolve;
	});
	const origStart = OrdonRuntime.prototype.start;
	OrdonRuntime.prototype.start = function patchedStart(...args) {
		captured.push(this);
		const result = origStart.apply(this, args);
		resolveStarted?.(this);
		return result;
	};
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-input-sources-")));
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "core" }]);
		saveTeam(paths, team);
		const writePaused = (): void => {
			writeFileSync(
				pauseStateFile(paths),
				JSON.stringify({ version: 1, paused: true, reason: "paused", tasks: [], talkMembers: [], updatedAt: Date.now() }),
			);
		};
		const delivered: string[] = [];
		const sentToBoss: string[] = [];
		const handlers = new Map<string, Handler>();
		const commands = new Map<string, { handler: Handler }>();
		const pi: ExtensionApiStub = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: (name: string, def: { handler: Handler }) => {
				commands.set(name, def);
			},
			registerTool: () => {},
			appendEntry: () => {},
			sendUserMessage: (text: string) => {
				sentToBoss.push(text);
			},
			setActiveTools: () => {},
			getActiveTools: () => [],
		};
		install(asExtension(pi));
		const ctx = {
			cwd: dir,
			hasUI: true,
			ui: {
				notify: () => {},
				setStatus: () => {},
				setWidget: () => {},
				setFooter: () => {},
				setEditorComponent: () => {},
				setTitle: () => {},
			},
			sessionManager: {
				getSessionId: () => "sess-input-sources",
				getEntries: () => [],
				getBranch: () => [],
			},
		};

		writePaused();
		await hookOf(handlers, "session_start")({ reason: "startup" }, ctx);
		let startTimer: ReturnType<typeof setTimeout> | undefined;
		const rt = await Promise.race([
			runtimeStarted,
			new Promise<never>((_, reject) => {
				startTimer = setTimeout(() => reject(new Error("timed out waiting for OrdonRuntime.start")), 5_000);
			}),
		]).finally(() => {
			if (startTimer) clearTimeout(startTimer);
		});
		(rt as unknown as { sayFocused: (text: string) => Promise<{ taskId: string }> }).sayFocused = async (text) => {
			delivered.push(text);
			return { taskId: "t-input-source" };
		};
		await commands.get("ordon")?.handler("attach", ctx);
		rt.focusOn("w1");
		expect(rt.isPaused, "setup: the seeded pause state must load as paused").toBe(true);

		// Internal sources are dropped before the resume trigger, even when their text matches it.
		for (const source of ["extension", "followUp"]) {
			const ignored = (await hookOf(handlers, "input")({ source, text: "继续" }, ctx)) as { action?: string } | undefined;
			expect(ignored?.action, `${source} input must be ignored: ${JSON.stringify(ignored)}`).toBeUndefined();
			expect(rt.isPaused, `${source} input must not resume work`).toBe(true);
			expect(existsSync(pauseStateFile(paths)), `${source} input must not clear the pause state`).toBe(true);
		}

		// RPC input shares the resume trigger with interactive input.
		const rpcResume = (await hookOf(handlers, "input")({ source: "rpc", text: "继续" }, ctx)) as { action?: string; text?: string } | undefined;
		expect(rpcResume?.action, `rpc input should resume paused work: ${JSON.stringify(rpcResume)}`).toBe("transform");
		expect(rt.isPaused, "rpc resume must clear the runtime pause flag").toBe(false);
		expect(rt.focus, "rpc resume must clear focus").toBe(undefined);
		expect(existsSync(pauseStateFile(paths)), "rpc resume must delete the pause-state file").toBe(false);
		expect(delivered.length, "rpc input must never be delivered to a focused member").toBe(0);

		// Once resumed, ordinary RPC input is left to the host: neither redirected to focus nor forwarded to boss.
		rt.focusOn("w1");
		expect(rt.canTakeUserInput(), "setup: a live focused member takes interactive input").toBe(true);
		const rpcChat = (await hookOf(handlers, "input")({ source: "rpc", text: "please review the README" }, ctx)) as { action?: string } | undefined;
		await new Promise((r) => setTimeout(r, 0));
		expect(rpcChat?.action, `ordinary rpc input must not enter the focused member branch: ${JSON.stringify(rpcChat)}`).toBeUndefined();
		expect(delivered.length, "rpc input must not be delivered to the focused member").toBe(0);
		expect(sentToBoss.length, "rpc input must not fall back to boss as if it were interactive").toBe(0);
		expect(rt.focus, "rpc input must not clear focus").toBe("w1");
		await hookOf(handlers, "session_shutdown")({ reason: "exit" }, ctx);
	} finally {
		OrdonRuntime.prototype.start = origStart;
		for (const rt of captured) {
			try {
				await rt.stopAndWait();
			} catch {
				try {
					rt.stop();
				} catch {
					// Best-effort cleanup when a prior assertion failed before session_shutdown.
				}
			}
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

it("H5: with no member able to take work, the user's words fall back to the boss (never into a dead pocket)", async () => {
	const { OrdonRuntime } = runtimeModule;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-h5-")));
	const paths = ordonPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const delivered: string[] = [];
	const runtime = new OrdonRuntime({
		cwd: dir,
		deliverToBoss: (text: string) => {
			delivered.push(text);
		},
		onChange: () => {},
	});
	// With nobody focused, this user line must go to boss instead of being queued silently.
	expect(runtime.canTakeUserInput(), "with no focused target it should not take work").toBe(false);
	await runtime.forwardToBoss("take a look at README");
	expect(delivered.includes("[from user]\ntake a look at README"), `the boss did not receive this message with its source: ${JSON.stringify(delivered)}`).toBeTruthy();
	// Work is only accepted after focusing a live member.
	runtime.focusOn("w1");
	expect(runtime.canTakeUserInput(), "with a live member focused it should be able to take work").toBe(true);
	const prompts: string[] = [];
	const activeStates: string[] = [];
	const pool = runtime.pool as unknown as { runTask: (name: string, text: string) => Promise<unknown> };
	pool.runTask = async (name, text) => {
		prompts.push(text);
		activeStates.push(runtime.memberContextOf(name)?.state ?? "");
		return { status: "done", text: "completed" };
	};
	runtime.writeNotes("w1", "keep the existing heading");
	await runtime.sayFocused("take a look at README");
	await runtime.talk("w1", "check the doc links");
	await runtime.settlePending();
	expect(!(runtime.ordonState()?.state ?? "").includes("tasks="), "neither a direct chat nor a member dispatch may create a root task for the boss out of nowhere").toBeTruthy();
	expect(prompts[0]?.startsWith("[from user]\nNew task "), `the direct chat should open with the user and point at the state block: ${prompts[0]}`).toBeTruthy();
	expect(prompts[1]?.startsWith("[from boss]\nNew task "), `boss dispatch should open with the boss: ${prompts[1]}`).toBeTruthy();
	const w1Context = runtime.memberContextOf("w1");
	expect(w1Context, "member context should be readable").not.toBeNull();
	const w1State = must(w1Context ?? undefined, "member context should be readable").state;
	expect(w1State.includes("[NOTES]") && w1State.includes("keep the existing heading"), `handover notes should be written into the member state block [NOTES]: ${w1State}`).toBeTruthy();
	expect(activeStates.some((s) => s.includes("take a look at README")) && activeStates.some((s) => s.includes("check the doc links")), `both tasks should appear in the active member state block [TASKS]: ${JSON.stringify(activeStates)}`).toBeTruthy();
	const w1Tasks = runtime.assignedTasksOf("w1");
	expect(w1Tasks.length === 2 && w1Tasks.every((t) => w1State.includes(t.taskId)), `both settled tasks should remain listed as pending_review in [TASKS]: ${w1State}`).toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("P1 regression: boss-buffer is only cleared after a successful delivery to avoid crash loss, reload never redelivers, and a pause hands over silently without waking the boss", async () => {
	const { OrdonRuntime } = runtimeModule;
	const { bossBufferFile } = __load0;
	const { readHandover } = __load1;
	const { appendTaskHistory } = __load2;
	const { withPathLock } = __load3;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-buffer-pause-")));
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "core" },
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		// 1) After persistBossBuffer writes to disk, constructing a new runtime must not drop the file early; a failed delivery keeps it; reload merges without re-delivering; a successful delivery clears it
		const rt1 = new OrdonRuntime({ cwd: dir, deliverToBoss: () => false });
		rt1.restoreBossBuffer([{ text: "receipt A", kind: "receipt", from: "w1", taskId: "t-a" }]);
		expect(rt1.persistBossBuffer(), "it should persist 1 boss-buffer item").toBe(1);
		rt1.stop();
		const bufPath = bossBufferFile(paths);
		expect(existsSync(bufPath), "boss-buffer.json should be persisted").toBeTruthy();

		const rt2 = new OrdonRuntime({ cwd: dir, deliverToBoss: () => false });
		expect(existsSync(bufPath), "loading the buffer at construction must not delete boss-buffer.json early (no crash loss)").toBeTruthy();
		expect(rt2.flushReplayedBoss(), "delivery fails when deliverToBoss returns false").toBe(false);
		expect(existsSync(bufPath), "after a failed delivery boss-buffer.json must still be on disk").toBeTruthy();
		const handoffBuf = rt2.takeBossBuffer();
		rt2.stop();

		const delivered: string[] = [];
		const rt3 = new OrdonRuntime({
			cwd: dir,
			deliverToBoss: (text) => {
				delivered.push(text);
				return true;
			},
		});
		// Simulated reload: rt3 loaded from disk and restoreBossBuffer received the same handoff batch, so persistedId dedupe delivers exactly once
		rt3.restoreBossBuffer([...handoffBuf, { text: "receipt B", kind: "receipt", from: "w1", taskId: "t-b" }]);
		expect(rt3.flushReplayedBoss(), "the delivery should succeed").toBe(true);
		expect(delivered.length === 1 && must(delivered[0], "delivered is empty").includes("receipt A") && must(delivered[0], "delivered is empty").includes("receipt B"), `it should deliver once, merged: ${JSON.stringify(delivered)}`).toBeTruthy();
		expect(must(delivered[0], "delivered is empty").indexOf("receipt A"), `receipt A must not be delivered twice: ${delivered[0]}`).toBe(must(delivered[0], "delivered is empty").lastIndexOf("receipt A"));
		expect(!existsSync(bufPath), "after a successful delivery the acknowledged boss-buffer.json should be removed").toBeTruthy();
		rt3.stop();

		// 2) pauseWork: the boss barrier buffer is written synchronously to boss-buffer.json; member barriers go quietly into the handover ledger, never calling deliverToBoss or waking a manager
		const bossCalls: string[] = [];
		const memberInserts: Array<{ who: string; text: string }> = [];
		const rt4 = new OrdonRuntime({
			cwd: dir,
			deliverToBoss: (text) => {
				bossCalls.push(text);
				return true;
			},
		});
		rt4.pool.abort = async () => {};
		(rt4.pool as unknown as { insert: (who: string, text: string) => Promise<void> }).insert = async (who, text) => {
			memberInserts.push({ who, text });
		};
		rt4.tracker.begin("m1");
		waitBarriersOf(rt4).arm("boss", ["t-b1", "t-b2"]);
		waitBarriersOf(rt4).intercept("boss", { taskId: "t-b1", from: "w1", text: "boss barrier receipt" });
		waitBarriersOf(rt4).arm("m1", ["t-m1", "t-m2"]);
		waitBarriersOf(rt4).intercept("m1", { taskId: "t-m1", from: "w1", department: "core", text: "manager barrier receipt" });
		const paused = await rt4.pauseWork("team-switch pause");
		expect(paused.ok, `pauseWork should succeed: ${paused.message}`).toBeTruthy();
		expect(bossCalls.length, `a silent pause handover must not wake the boss (preventing team-switch leaks): ${JSON.stringify(bossCalls)}`).toBe(0);
		expect(memberInserts.length, `a silent pause handover must not wake the paused manager: ${JSON.stringify(memberInserts)}`).toBe(0);
		expect(existsSync(bufPath) && readFileSync(bufPath, "utf8").includes("boss barrier receipt"), "a boss barrier release receipt should persist to boss-buffer.json synchronously").toBeTruthy();
		expect(readHandover(paths, "core").some((h) => h.text.includes("manager barrier receipt")), "member barrier receipts should go silently into the handover book").toBeTruthy();
		rt4.stop();

		// 3) task-history.ts: while the lock is held externally, appendTaskHistory is not hit on top by the default 500ms lock timeout
		let elapsed = 0;
		withPathLock(paths, "task-history.lock", () => {
			const t0 = Date.now();
			try {
				appendTaskHistory(
					paths,
					{
						version: 1,
						taskId: "t-lock-budget",
						assigner: "boss",
						assignerLabel: "boss",
						target: "w1",
						targetLabel: "Alex",
						department: "core",
						text: "test",
						outcome: "done",
						createdAt: t0,
						finishedAt: t0,
						durationMs: 0,
						closedBy: "boss",
						closedByLabel: "boss",
					},
					{ retryBudgetMs: 30, retryIntervalMs: 10 },
				);
			} catch {
				// Expect a timeout throwing ProjectBusyError
			}
			elapsed = Date.now() - t0;
		});
		expect(elapsed, `a single appendTaskHistory lock should pass timeoutMs: 0 to avoid stacking with outer retries (took ${elapsed}ms)`).toBeLessThan(350);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

	it("P1 regression: a cold restart without a PlanEntry still loads pause-state/boss-buffer and answers 'continue'; switchTeam restores the target team's PlanEntry", async () => {
	const { default: install } = __load4;
	const { bossBufferFile, createTeamDir, pauseStateFile } = __load0;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-cold-switch-")));
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "core" }]);
		saveTeam(paths, team);
		createTeamDir(dir, "alpha");
		const alphaPaths = ordonPaths(dir, "alpha");
		const alphaTeam = loadTeam(alphaPaths);
		hireMembers(alphaTeam, alphaPaths, [{ name: "a1", codename: "Addy", role: "worker", department: "ops" }]);
		saveTeam(alphaPaths, alphaTeam);

		// Write the paused state plus an undelivered boss-buffer (no PlanEntry and no tasks.json on disk)
		writeFileSync(
			pauseStateFile(paths),
			JSON.stringify({ version: 1, paused: true, reason: "paused before restart", tasks: [], talkMembers: [], updatedAt: Date.now() }),
		);
		writeFileSync(
			bossBufferFile(paths),
			JSON.stringify({ version: 1, items: [{ text: "cold-restart pending receipt", kind: "receipt", persistedId: "cold-1" }], updatedAt: Date.now() }),
		);

		const handlers = new Map<string, Handler>();
		const commands = new Map<string, { handler: Handler }>();
		const tools = new Map<string, { execute: Handler }>();
		const sentUser: string[] = [];
		const notifies: Array<{ msg: string; level?: string }> = [];
		const pi: ExtensionApiStub = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: (name: string, def: { handler: Handler }) => {
				commands.set(name, def);
			},
			registerTool: (def: { name: string; execute: Handler }) => {
				tools.set(def.name, def);
			},
			appendEntry: () => {},
			sendUserMessage: (text: string) => {
				sentUser.push(text);
			},
			setActiveTools: () => {},
			getActiveTools: () => [],
		};
		install(asExtension(pi));

		const branchEntries = [
			{ type: "custom", customType: "ordon-plan", data: { version: 2, teamName: "default", task: "default team goal" } },
			{ type: "custom", customType: "ordon-plan", data: { version: 2, teamName: "alpha", task: "Alpha team goal" } },
		];
		const ctxCold = {
			cwd: dir,
			hasUI: true,
			ui: {
				notify: (msg: string, level?: string) => {
				notifies.push({ msg, level });
			},
				setStatus: () => {},
				setWidget: () => {},
				setFooter: () => {},
				setEditorComponent: () => {},
				setTitle: () => {},
			},
			sessionManager: {
				getSessionId: () => "sess-cold-1",
				getEntries: () => [],
				getBranch: () => [],
			},
		};

		// 1) Cold-restart session_start without a PlanEntry while paused: initialise the runtime, warn about paused tasks, and hold boss-buffer.json until resume
		await hookOf(handlers, "session_start")({ reason: "startup" }, ctxCold);
		await new Promise((r) => setTimeout(r, 20));
		expect(notifies.some((n) => n.msg.includes("paused work")), `a PlanEntry-less cold restart should still announce the paused state: ${JSON.stringify(notifies)}`).toBeTruthy();
		expect(sentUser.some((s) => s.includes("cold-restart pending receipt")), `a paused cold restart must NOT wake boss before resume: ${JSON.stringify(sentUser)}`).toBe(false);

		// 2) A bare resume-trigger input must recognise the talk-only paused state and take the resume branch (returning a transform);
		//    once that turn settles (agent_end), the held boss-buffer.json receipt is delivered exactly once.
		const resumed = (await hookOf(handlers, "input")({ source: "interactive", text: "继续" }, ctxCold)) as
		| { action?: string }
		| undefined;
		expect(resumed?.action, `in a pure-talk paused state without PlanEntry/tasks.json, typing the resume trigger should resume: ${JSON.stringify(resumed)}`).toBe("transform");
		await hookOf(handlers, "agent_settled")({}, ctxCold);
		expect(sentUser.filter((s) => s.includes("cold-restart pending receipt")).length, `after resuming, boss-buffer.json should replay exactly once: ${JSON.stringify(sentUser)}`).toBe(1);

		// 3) After switchTeam to alpha, alpha's PlanEntry must be restored automatically (verified through get_task)
		const ctxBranch = {
			...ctxCold,
			sessionManager: {
				getSessionId: () => "sess-cold-1",
				getEntries: () => branchEntries,
				getBranch: () => branchEntries,
			},
		};
		notifies.length = 0;
		await commands.get("ordon")?.handler("team switch alpha", ctxBranch);
		const alphaTasks = (await tools.get("get_wf")?.execute("gt-1", {}, undefined, undefined, ctxBranch)) as { content: Array<{ text: string }> };
		const alphaText = must(alphaTasks.content[0], "get_wf should return the body").text;
		expect(alphaText.includes("Alpha team goal"), `after switchTeam the target team alpha's PlanEntry should be restored: ${alphaText}`).toBeTruthy();

		await hookOf(handlers, "session_shutdown")({ reason: "exit" }, ctxBranch);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// The help text promises users may type "continue" to resume; the Chinese trigger must keep working too.
it("P1 regression: the English \"continue\" trigger resumes paused work exactly like its Chinese counterpart, while ordinary chat containing the word is never intercepted", async () => {
	const { default: install } = __load4;
	const { pauseStateFile } = __load0;
	const { OrdonRuntime } = runtimeModule;
	// Capture the runtimes the real input hook acts on, so the case can assert the pause state actually cleared (not just that a branch returned).
	const captured: Array<InstanceType<typeof OrdonRuntime>> = [];
	const origStart = OrdonRuntime.prototype.start;
	OrdonRuntime.prototype.start = function patchedStart(...args) {
		captured.push(this);
		return origStart.apply(this, args);
	};
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-continue-en-")));
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "core" }]);
		saveTeam(paths, team);
		const writePaused = (): void => {
			writeFileSync(
				pauseStateFile(paths),
				JSON.stringify({ version: 1, paused: true, reason: "paused", tasks: [], talkMembers: [], updatedAt: Date.now() }),
			);
		};

		const handlers = new Map<string, Handler>();
		const pi: ExtensionApiStub = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: () => {},
			registerTool: () => {},
			appendEntry: () => {},
			sendUserMessage: () => {},
			setActiveTools: () => {},
			getActiveTools: () => [],
		};
		install(asExtension(pi));
		const ctx = (sessionId: string): HookCtx & { cwd: string; hasUI: boolean } => ({
			cwd: dir,
			hasUI: true,
			ui: {
				notify: () => {},
				setStatus: () => {},
				setWidget: () => {},
				setFooter: () => {},
				setEditorComponent: () => {},
				setTitle: () => {},
			},
			sessionManager: {
				getSessionId: () => sessionId,
				getEntries: () => [],
				getBranch: () => [],
			},
		});

		// 1) A normal sentence that merely contains the trigger word must not be swallowed by the resume branch
		writePaused();
		const chatCtx = ctx("sess-en-chat");
		await hookOf(handlers, "session_start")({ reason: "startup" }, chatCtx);
		await new Promise((r) => setTimeout(r, 20));
		const chatRuntime = must(captured.at(-1), "the chat session should have created a runtime");
		expect(chatRuntime.isPaused, "a seeded pause-state file must load the runtime as paused").toBe(true);
		expect(existsSync(pauseStateFile(paths)), "the seeded pause state must still be persisted before the trigger").toBe(true);
		for (const text of ["continue the refactor", "继续吧", "please continue"]) {
			const result = (await hookOf(handlers, "input")({ source: "interactive", text }, chatCtx)) as { action?: string } | undefined;
			expect(
				result?.action,
				`ordinary chat ${JSON.stringify(text)} must not be intercepted by the resume trigger: ${JSON.stringify(result)}`,
			).toBeUndefined();
			expect(chatRuntime.isPaused, `ordinary chat ${JSON.stringify(text)} must not clear the pause state`).toBe(true);
		}
		expect(existsSync(pauseStateFile(paths)), "ordinary chat must leave the persisted pause state untouched").toBe(true);

		// 2) The Chinese trigger still resumes from a real paused state, clearing runtime and persisted pause state
		const chinese = (await hookOf(handlers, "input")({ source: "interactive", text: "继续" }, chatCtx)) as { action?: string } | undefined;
		expect(chinese?.action, `「继续」 should resume paused work: ${JSON.stringify(chinese)}`).toBe("transform");
		expect(chatRuntime.isPaused, "typing 「继续」 must clear the runtime pause flag").toBe(false);
		expect(chatRuntime.hasPausedTasks(), "typing 「继续」 must leave no work awaiting resume").toBe(false);
		expect(!existsSync(pauseStateFile(paths)), "typing 「继续」 must delete the persisted pause state").toBe(true);
		await hookOf(handlers, "session_shutdown")({ reason: "exit" }, chatCtx);

		// 3) A fresh session recognises the English trigger the help text advertises (case/whitespace tolerant), with the same real resume effect
		writePaused();
		const enCtx = ctx("sess-en-continue");
		await hookOf(handlers, "session_start")({ reason: "startup" }, enCtx);
		await new Promise((r) => setTimeout(r, 20));
		const enRuntime = must(captured.at(-1), "the English-trigger session should have created its own runtime");
		expect(enRuntime.isPaused, "the fresh session must load the seeded pause state").toBe(true);
		const english = (await hookOf(handlers, "input")({ source: "interactive", text: "  Continue\n" }, enCtx)) as { action?: string } | undefined;
		expect(english?.action, `typing "continue" should resume paused work: ${JSON.stringify(english)}`).toBe("transform");
		expect(enRuntime.isPaused, "typing \"continue\" must clear the runtime pause flag").toBe(false);
		expect(enRuntime.hasPausedTasks(), "typing \"continue\" must leave no work awaiting resume").toBe(false);
		expect(!existsSync(pauseStateFile(paths)), "typing \"continue\" must delete the persisted pause state").toBe(true);
		await hookOf(handlers, "session_shutdown")({ reason: "exit" }, enCtx);
	} finally {
		OrdonRuntime.prototype.start = origStart;
		rmSync(dir, { recursive: true, force: true });
	}
});

// Mo audit: a bare "continue" ignored a resumeWork ok:false, silently keeping the team paused and forwarding "continue" to boss.
it("P1 regression: a failed resume on bare \"continue\" surfaces the backend reason and swallows the line instead of forwarding it to boss", async () => {
	const { default: install } = __load4;
	const { pauseStateFile } = __load0;
	const { OrdonRuntime } = runtimeModule;
	const captured: Array<InstanceType<typeof OrdonRuntime>> = [];
	const origStart = OrdonRuntime.prototype.start;
	OrdonRuntime.prototype.start = function patchedStart(...args) {
		captured.push(this);
		return origStart.apply(this, args);
	};
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-continue-resume-fail-")));
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "core" }]);
		saveTeam(paths, team);
		writeFileSync(
			pauseStateFile(paths),
			JSON.stringify({ version: 1, paused: true, reason: "paused", tasks: [], talkMembers: [], updatedAt: Date.now() }),
		);
		const notices: Array<{ text: string; level: string }> = [];
		const handlers = new Map<string, Handler>();
		const pi: ExtensionApiStub = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: () => {},
			registerTool: () => {},
			appendEntry: () => {},
			sendUserMessage: () => {},
			setActiveTools: () => {},
			getActiveTools: () => [],
		};
		install(asExtension(pi));
		const ctx = {
			cwd: dir,
			hasUI: true,
			ui: {
				notify: (text: string, level: string) => notices.push({ text, level }),
				setStatus: () => {},
				setWidget: () => {},
				setFooter: () => {},
				setEditorComponent: () => {},
				setTitle: () => {},
			},
			sessionManager: {
				getSessionId: () => "sess-continue-resume-fail",
				getEntries: () => [],
				getBranch: () => [],
			},
		};
		await hookOf(handlers, "session_start")({ reason: "startup" }, ctx);
		await new Promise((r) => setTimeout(r, 20));
		const rt = must(captured.at(-1), "the session should have created a runtime");
		expect(rt.isPaused, "setup: the seeded pause state must load the runtime as paused").toBe(true);
		const failMessage = "Could not resume: the shared pause file could not be removed (EACCES); the team stays paused and nothing was resumed.";
		rt.resumeWork = async () => ({
			ok: false,
			resumedTasks: 0,
			resumedMembers: [],
			message: failMessage,
			messageZh: "无法恢复：共享暂停文件删除失败（EACCES）；团队保持暂停，未恢复任何工作。",
		});
		const result = (await hookOf(handlers, "input")({ source: "interactive", text: "continue" }, ctx)) as { action?: string } | undefined;
		expect(result?.action, `a failed resume must swallow the line rather than forward it to boss: ${JSON.stringify(result)}`).toBe("handled");
		const errorNotice = notices.find((n) => n.level === "error");
		expect(errorNotice, "a failed resume must notify the user").toBeTruthy();
		expect(errorNotice?.text, "the notice must echo the backend failure reason").toContain(failMessage);
		expect(rt.isPaused, "a failed resume must leave the team paused").toBe(true);
		expect(existsSync(pauseStateFile(paths)), "the pause state file must survive a failed resume").toBe(true);
		await hookOf(handlers, "session_shutdown")({ reason: "exit" }, ctx);
	} finally {
		OrdonRuntime.prototype.start = origStart;
		rmSync(dir, { recursive: true, force: true });
	}
});

// README: with a member selected every sentence goes straight to that person, while natural-language resume belongs to the boss focus.
it("P1 regression: while a focusable member owns the input box, a bare \"continue\" is delivered to that member and never triggers the boss resume branch", async () => {
	const { default: install } = __load4;
	const { pauseStateFile } = __load0;
	const { OrdonRuntime } = runtimeModule;
	const captured: Array<InstanceType<typeof OrdonRuntime>> = [];
	const origStart = OrdonRuntime.prototype.start;
	OrdonRuntime.prototype.start = function patchedStart(...args) {
		captured.push(this);
		return origStart.apply(this, args);
	};
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-focus-continue-")));
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "w1", codename: "Alex", role: "worker", department: "core" },
			{ name: "w2", codename: "Blair", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);
		// A resumable talk-only record for w2: `isPaused` stays false while `hasPausedTasks()` is true, the exact shape that used to steal the focused input.
		const writeResumable = (): void => {
			writeFileSync(
				pauseStateFile(paths),
				JSON.stringify({ version: 1, paused: false, reason: "talk-only", tasks: [], talkMembers: ["w2"], updatedAt: Date.now() }),
			);
		};

		const handlers = new Map<string, Handler>();
		const commands = new Map<string, { handler: Handler }>();
		const pi: ExtensionApiStub = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: (name: string, def: { handler: Handler }) => {
				commands.set(name, def);
			},
			registerTool: () => {},
			appendEntry: () => {},
			sendUserMessage: () => {},
			setActiveTools: () => {},
			getActiveTools: () => [],
		};
		install(asExtension(pi));
		const ctx = {
			cwd: dir,
			hasUI: true,
			mode: "tui",
			ui: {
				notify: () => {},
				setStatus: () => {},
				setWidget: () => {},
				setFooter: () => {},
				getEditorComponent: () => undefined,
				setEditorComponent: () => {},
				setTitle: () => {},
				theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
			},
			sessionManager: {
				getSessionId: () => "sess-focus-continue",
				getEntries: () => [],
				getBranch: () => [],
			},
		};

		writeResumable();
		await hookOf(handlers, "session_start")({ reason: "startup" }, ctx);
		await new Promise((r) => setTimeout(r, 20));
		const rt = must(captured.at(-1), "the session should have created a runtime");
		const delivered: string[] = [];
		(rt as unknown as { sayFocused: (text: string) => Promise<{ taskId: string }> }).sayFocused = async (text) => {
			delivered.push(text);
			return { taskId: "t-focus" };
		};
		await commands.get("ordon")?.handler("attach", ctx);
		rt.focusOn("w1");
		expect(rt.focus, "setup: w1 should own the input box").toBe("w1");
		expect(
			!rt.isPaused && rt.hasPausedTasks() && rt.canTakeUserInput(),
			"setup: a talk-only resumable record exists while the focused member can still take input",
		).toBe(true);

		for (const text of ["继续", "continue"]) {
			// Rewritten before each case: delivery must not be what clears it, and the file must survive the whole loop.
			writeResumable();
			const result = (await hookOf(handlers, "input")({ source: "interactive", text }, ctx)) as { action?: string } | undefined;
			await new Promise((r) => setTimeout(r, 0));
			expect(result?.action, `a focused member owns ${JSON.stringify(text)}: ${JSON.stringify(result)}`).toBe("handled");
			expect(delivered.includes(text), `the line must reach the focused member instead of the boss resume branch: ${JSON.stringify(delivered)}`).toBe(true);
			expect(rt.focus, `focus must stay on w1 after ${JSON.stringify(text)}`).toBe("w1");
			expect(!rt.isPaused, "the input must not enter the boss resume branch").toBe(true);
			expect(existsSync(pauseStateFile(paths)), "w2's resumable record must stay untouched").toBe(true);
		}
		await hookOf(handlers, "session_shutdown")({ reason: "exit" }, ctx);
	} finally {
		OrdonRuntime.prototype.start = origStart;
		rmSync(dir, { recursive: true, force: true });
	}
});

// The pause control must win over focus: a paused team cannot take work, so the resume trigger has to resume instead of being dispatched to an idle-looking member.
it("P1 regression: while the team is globally paused a focused member never swallows resume input, and other lines still reach the boss instead of vanishing", async () => {
	const { default: install } = __load4;
	const { pauseStateFile } = __load0;
	const { OrdonRuntime } = runtimeModule;
	const captured: Array<InstanceType<typeof OrdonRuntime>> = [];
	const origStart = OrdonRuntime.prototype.start;
	OrdonRuntime.prototype.start = function patchedStart(...args) {
		captured.push(this);
		return origStart.apply(this, args);
	};
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-paused-focus-")));
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "core" }]);
		saveTeam(paths, team);
		const writePaused = (): void => {
			writeFileSync(
				pauseStateFile(paths),
				JSON.stringify({ version: 1, paused: true, reason: "paused", tasks: [], talkMembers: [], updatedAt: Date.now() }),
			);
		};

		const delivered: string[] = [];
		const sentToBoss: string[] = [];
		const handlers = new Map<string, Handler>();
		const commands = new Map<string, { handler: Handler }>();
		const pi: ExtensionApiStub = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: (name: string, def: { handler: Handler }) => {
				commands.set(name, def);
			},
			registerTool: () => {},
			appendEntry: () => {},
			sendUserMessage: (text: string) => {
				sentToBoss.push(text);
			},
			setActiveTools: () => {},
			getActiveTools: () => [],
		};
		install(asExtension(pi));
		const ctxOf = (sessionId: string): HookCtx & { cwd: string } => ({
			cwd: dir,
			hasUI: true,
			mode: "tui",
			ui: {
				notify: () => {},
				setStatus: () => {},
				setWidget: () => {},
				setFooter: () => {},
				getEditorComponent: () => undefined,
				setEditorComponent: () => {},
				setTitle: () => {},
				theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
			},
			sessionManager: {
				getSessionId: () => sessionId,
				getEntries: () => [],
				getBranch: () => [],
			},
		});
		let sessionNo = 0;
		const openPausedSession = async (): Promise<{ ctx: HookCtx & { cwd: string }; rt: InstanceType<typeof OrdonRuntime> }> => {
			sessionNo += 1;
			const ctx = ctxOf(`sess-paused-focus-${sessionNo}`);
			// Written before every start: the case must observe the pause state loaded from disk, not a leftover in-memory flag.
			writePaused();
			await hookOf(handlers, "session_start")({ reason: "startup" }, ctx);
			await new Promise((r) => setTimeout(r, 20));
			const rt = must(captured.at(-1), "the session should have created a runtime");
			(rt as unknown as { sayFocused: (text: string) => Promise<{ taskId: string }> }).sayFocused = async (text) => {
				delivered.push(text);
				return { taskId: "t-focus" };
			};
			await commands.get("ordon")?.handler("attach", ctx);
			rt.focusOn("w1");
			expect(rt.isPaused, "setup: the seeded pause state must load as paused").toBe(true);
			expect(rt.focus, "setup: w1 should own the input box").toBe("w1");
			// A paused team cannot take work: the focused member must not look available merely because it is alive.
			expect(rt.canTakeUserInput(), "a paused team must not advertise its focused member as able to take input").toBe(false);
			return { ctx, rt };
		};

		// 1) Chinese trigger: it must resume the team, clear the focus and keep the user's line as the boss's input.
		const first = await openPausedSession();
		const firstResult = (await hookOf(handlers, "input")({ source: "interactive", text: "继续" }, first.ctx)) as
			| { action?: string; text?: string }
			| undefined;
		await new Promise((r) => setTimeout(r, 0));
		expect(firstResult?.action, `a paused team must resume instead of dispatching: ${JSON.stringify(firstResult)}`).toBe("transform");
		expect(String(firstResult?.text ?? "").startsWith("[from user]\n继续"), `the resumed line keeps the user text: ${JSON.stringify(firstResult)}`).toBe(true);
		expect(delivered.length, "the paused focused member must not receive the resume line").toBe(0);
		expect(!first.rt.isPaused, "the trigger must clear the paused state").toBe(true);
		expect(first.rt.focus, "the trigger must clear the focus").toBe(undefined);
		expect(existsSync(pauseStateFile(paths)), "a successful resume must delete the pause-state file").toBe(false);
		await hookOf(handlers, "session_shutdown")({ reason: "exit" }, first.ctx);

		// 2) English trigger and an ordinary line in a paused session.
		const second = await openPausedSession();
		const chat = (await hookOf(handlers, "input")({ source: "interactive", text: "please review the README" }, second.ctx)) as
			| { action?: string }
			| undefined;
		await new Promise((r) => setTimeout(r, 20));
		expect(chat?.action, `an ordinary paused line must not be dispatched: ${JSON.stringify(chat)}`).toBe("handled");
		expect(
			sentToBoss.some((text) => text.includes("[from user]\nplease review the README")),
			`an ordinary paused line must still reach the boss instead of vanishing: ${JSON.stringify(sentToBoss)}`,
		).toBe(true);
		expect(delivered.length, "no paused line may be dispatched to the focused member").toBe(0);
		expect(second.rt.isPaused, "an ordinary line must not silently resume the team").toBe(true);
		expect(second.rt.focus, "an ordinary line must not clear the focus").toBe("w1");
		expect(existsSync(pauseStateFile(paths)), "an ordinary line must not delete the pause state").toBe(true);

		const secondResult = (await hookOf(handlers, "input")({ source: "interactive", text: "continue" }, second.ctx)) as
			| { action?: string; text?: string }
			| undefined;
		await new Promise((r) => setTimeout(r, 0));
		expect(secondResult?.action, `a paused team must resume for "continue": ${JSON.stringify(secondResult)}`).toBe("transform");
		expect(String(secondResult?.text ?? "").startsWith("[from user]\ncontinue"), "the resumed line keeps the user text").toBe(true);
		expect(!second.rt.isPaused, "the trigger must clear the paused state").toBe(true);
		expect(second.rt.focus, "the trigger must clear the focus").toBe(undefined);
		expect(existsSync(pauseStateFile(paths)), "a successful resume must delete the pause-state file").toBe(false);
		await hookOf(handlers, "session_shutdown")({ reason: "exit" }, second.ctx);
	} finally {
		OrdonRuntime.prototype.start = origStart;
		rmSync(dir, { recursive: true, force: true });
	}
});

// A member can be paused without the team-wide pause: the team still refuses its work, so focus must not hide that.
it("P1 regression: a focused member with its own paused work (no team-wide pause) must not swallow the resume trigger", async () => {
	const { default: install } = __load4;
	const { pauseStateFile } = __load0;
	const { OrdonRuntime } = runtimeModule;
	const captured: Array<InstanceType<typeof OrdonRuntime>> = [];
	const origStart = OrdonRuntime.prototype.start;
	OrdonRuntime.prototype.start = function patchedStart(...args) {
		captured.push(this);
		return origStart.apply(this, args);
	};
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-member-paused-focus-")));
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w2", codename: "Bo", role: "worker", department: "core" }]);
		saveTeam(paths, team);
		// Team-wide pause stays off: only w2 is held, so a naive focus check would still dispatch to it.
		writeFileSync(
			pauseStateFile(paths),
			JSON.stringify({ version: 1, paused: false, reason: "member-pause", tasks: [], talkMembers: ["w2"], updatedAt: Date.now() }),
		);

		const delivered: string[] = [];
		const handlers = new Map<string, Handler>();
		const commands = new Map<string, { handler: Handler }>();
		const pi: ExtensionApiStub = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: (name: string, def: { handler: Handler }) => {
				commands.set(name, def);
			},
			registerTool: () => {},
			appendEntry: () => {},
			sendUserMessage: () => {},
			setActiveTools: () => {},
			getActiveTools: () => [],
		};
		install(asExtension(pi));
		const ctx = {
			cwd: dir,
			hasUI: true,
			ui: {
				notify: () => {},
				setStatus: () => {},
				setWidget: () => {},
				setFooter: () => {},
				setEditorComponent: () => {},
				setTitle: () => {},
			},
			sessionManager: {
				getSessionId: () => "sess-member-paused",
				getEntries: () => [],
				getBranch: () => [],
			},
		} as HookCtx & { cwd: string };

		await hookOf(handlers, "session_start")({ reason: "startup" }, ctx);
		await new Promise((r) => setTimeout(r, 20));
		const rt = must(captured.at(-1), "the session should have created a runtime");
		(rt as unknown as { sayFocused: (text: string) => Promise<{ taskId: string }> }).sayFocused = async (text) => {
			delivered.push(text);
			return { taskId: "t-member-paused" };
		};
		await commands.get("ordon")?.handler("attach", ctx);
		rt.focusOn("w2");
		expect(rt.isPaused, "setup: the team-wide pause stays off").toBe(false);
		expect(rt.hasPausedTasks(), "setup: w2's own pause record must load").toBe(true);
		expect(rt.focus, "setup: w2 should own the input box").toBe("w2");
		expect(rt.canTakeUserInput(), "a member with its own paused work must not take input just because it is alive").toBe(false);

		const result = (await hookOf(handlers, "input")({ source: "interactive", text: "继续" }, ctx)) as
			| { action?: string; text?: string }
			| undefined;
		await new Promise((r) => setTimeout(r, 0));
		expect(result?.action, `a member-paused team must resume instead of dispatching: ${JSON.stringify(result)}`).toBe("transform");
		expect(delivered.length, "the member-paused focused member must not receive the resume line").toBe(0);
		expect(rt.focus, "the resume trigger must clear the focus").toBe(undefined);
		expect(rt.hasPausedTasks(), "the resume trigger must clear w2's pause record").toBe(false);
		await hookOf(handlers, "session_shutdown")({ reason: "exit" }, ctx);
	} finally {
		OrdonRuntime.prototype.start = origStart;
		rmSync(dir, { recursive: true, force: true });
	}
});

// Another foreground may fire the focused member while this session still holds a stale roster copy.
it("P1 regression: a focused member fired by another foreground clears focus and the line follows the normal boss transform", async () => {
	const { default: install } = __load4;
	const { OrdonRuntime } = runtimeModule;
	const captured: Array<InstanceType<typeof OrdonRuntime>> = [];
	const origStart = OrdonRuntime.prototype.start;
	OrdonRuntime.prototype.start = function patchedStart(...args) {
		captured.push(this);
		return origStart.apply(this, args);
	};
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-fired-focus-")));
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "core" }]);
		saveTeam(paths, team);

		const delivered: string[] = [];
		const sentToBoss: string[] = [];
		const handlers = new Map<string, Handler>();
		const commands = new Map<string, { handler: Handler }>();
		const pi: ExtensionApiStub = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: (name: string, def: { handler: Handler }) => {
				commands.set(name, def);
			},
			registerTool: () => {},
			appendEntry: () => {},
			sendUserMessage: (text: string) => {
				sentToBoss.push(text);
			},
			setActiveTools: () => {},
			getActiveTools: () => [],
		};
		install(asExtension(pi));
		const ctx = {
			cwd: dir,
			hasUI: true,
			mode: "tui",
			ui: {
				notify: () => {},
				setStatus: () => {},
				setWidget: () => {},
				setFooter: () => {},
				getEditorComponent: () => undefined,
				setEditorComponent: () => {},
				setTitle: () => {},
				theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
			},
			sessionManager: {
				getSessionId: () => "sess-fired-focus",
				getEntries: () => [],
				getBranch: () => [],
			},
		} as HookCtx & { cwd: string };

		// A cold start only creates a runtime when some on-disk state exists; an empty pause record is enough and keeps the team unpaused.
		writeFileSync(
			__load0.pauseStateFile(paths),
			JSON.stringify({ version: 1, paused: false, reason: "", tasks: [], talkMembers: [], updatedAt: Date.now() }),
		);
		await hookOf(handlers, "session_start")({ reason: "startup" }, ctx);
		await new Promise((r) => setTimeout(r, 20));
		const rt = must(captured.at(-1), "the session should have created a runtime");
		(rt as unknown as { sayFocused: (text: string) => Promise<{ taskId: string }> }).sayFocused = async (text) => {
			delivered.push(text);
			return { taskId: "t-fired-focus" };
		};
		await commands.get("ordon")?.handler("attach", ctx);
		rt.focusOn("w1");
		expect(rt.canTakeUserInput(), "setup: a live focused member takes input").toBe(true);

		// Simulate another foreground firing w1: this session's copy still lists w1, so only a re-read can see it.
		const live = loadTeam(paths);
		const members = Object.fromEntries(Object.entries(live.members).filter(([name]) => name !== "w1")) as typeof live.members;
		// Fire commits the latest roster verbatim under the lock (`saveTeam` would merge the old copy back in).
		saveTeamNow(paths, { ...live, members });

		expect(rt.canTakeUserInput(), "a fired focused member must not take input from a stale roster copy").toBe(false);
		const result = (await hookOf(handlers, "input")({ source: "interactive", text: "please review the README" }, ctx)) as
			| { action?: string; text?: string }
			| undefined;
		await new Promise((r) => setTimeout(r, 20));
		expect(result?.action, `a stale focus must fall back to normal boss input: ${JSON.stringify(result)}`).toBe("transform");
		expect(String(result?.text ?? "").startsWith("[from user]\nplease review the README"), "the transformed line reaches the boss as a normal user turn").toBe(true);
		expect(delivered.length, "the fired member must not receive a dispatch").toBe(0);
		expect(
			sentToBoss.some((text) => text.includes("[from user]\nplease review the README")),
			"the line must not be forwarded as a disconnected boss message",
		).toBe(false);
		await hookOf(handlers, "session_shutdown")({ reason: "exit" }, ctx);
	} finally {
		OrdonRuntime.prototype.start = origStart;
		rmSync(dir, { recursive: true, force: true });
	}
});

// A roster that cannot be parsed must not crash the input hook: availability is unknown, so the answer is "no".
it("P1 regression: a corrupted roster fails canTakeUserInput closed instead of throwing", async () => {
	const { default: install } = __load4;
	const { pauseStateFile } = __load0;
	const { OrdonRuntime } = runtimeModule;
	const captured: Array<InstanceType<typeof OrdonRuntime>> = [];
	const origStart = OrdonRuntime.prototype.start;
	OrdonRuntime.prototype.start = function patchedStart(...args) {
		captured.push(this);
		return origStart.apply(this, args);
	};
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-corrupt-roster-")));
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "core" }]);
		saveTeam(paths, team);
		// A cold start only creates a runtime when some on-disk state exists; an empty pause record is enough and keeps the team unpaused.
		writeFileSync(
			pauseStateFile(paths),
			JSON.stringify({ version: 1, paused: false, reason: "", tasks: [], talkMembers: [], updatedAt: Date.now() }),
		);

		const handlers = new Map<string, Handler>();
		const commands = new Map<string, { handler: Handler }>();
		const pi: ExtensionApiStub = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: (name: string, def: { handler: Handler }) => {
				commands.set(name, def);
			},
			registerTool: () => {},
			appendEntry: () => {},
			sendUserMessage: () => {},
			setActiveTools: () => {},
			getActiveTools: () => [],
		};
		install(asExtension(pi));
		const ctx = {
			cwd: dir,
			hasUI: true,
			ui: {
				notify: () => {},
				setStatus: () => {},
				setWidget: () => {},
				setFooter: () => {},
				setEditorComponent: () => {},
				setTitle: () => {},
			},
			sessionManager: {
				getSessionId: () => "sess-corrupt-roster",
				getEntries: () => [],
				getBranch: () => [],
			},
		} as HookCtx & { cwd: string };

		await hookOf(handlers, "session_start")({ reason: "startup" }, ctx);
		await new Promise((r) => setTimeout(r, 20));
		const rt = must(captured.at(-1), "the session should have created a runtime");
		await commands.get("ordon")?.handler("attach", ctx);
		rt.focusOn("w1");
		expect(rt.canTakeUserInput(), "setup: a live focused member takes input").toBe(true);

		// Synchronously corrupt the roster: the next judgment must re-read it, fail closed and never throw into the input line.
		writeFileSync(paths.team, "{ this is not a roster");
		let available: boolean | undefined;
		expect(
			() => {
				available = rt.canTakeUserInput();
			},
			"a corrupted roster must not throw into the input hook",
		).not.toThrow();
		expect(available, "an unreadable roster must fail closed (no focused member takes input)").toBe(false);
		await hookOf(handlers, "session_shutdown")({ reason: "exit" }, ctx);
	} finally {
		OrdonRuntime.prototype.start = origStart;
		rmSync(dir, { recursive: true, force: true });
	}
});

// The judgment runs inside the input hook, so cross-process contention must cheaply fail closed instead of stalling the line.
it("P1 regression: a state lock held by another writer fails the pause-state check closed within a short timeout instead of stalling the input line", async () => {
	const { default: install } = __load4;
	const { pauseStateFile } = __load0;
	const { OrdonRuntime } = runtimeModule;
	const captured: Array<InstanceType<typeof OrdonRuntime>> = [];
	const origStart = OrdonRuntime.prototype.start;
	OrdonRuntime.prototype.start = function patchedStart(...args) {
		captured.push(this);
		return origStart.apply(this, args);
	};
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-lock-stall-")));
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "core" }]);
		saveTeam(paths, team);
		// A cold start only creates a runtime when some on-disk state exists; an empty pause record is enough and keeps the team unpaused.
		writeFileSync(
			pauseStateFile(paths),
			JSON.stringify({ version: 1, paused: false, reason: "", tasks: [], talkMembers: [], updatedAt: Date.now() }),
		);

		const handlers = new Map<string, Handler>();
		const commands = new Map<string, { handler: Handler }>();
		const pi: ExtensionApiStub = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: (name: string, def: { handler: Handler }) => {
				commands.set(name, def);
			},
			registerTool: () => {},
			appendEntry: () => {},
			sendUserMessage: () => {},
			setActiveTools: () => {},
			getActiveTools: () => [],
		};
		install(asExtension(pi));
		const ctx = {
			cwd: dir,
			hasUI: true,
			ui: {
				notify: () => {},
				setStatus: () => {},
				setWidget: () => {},
				setFooter: () => {},
				setEditorComponent: () => {},
				setTitle: () => {},
			},
			sessionManager: {
				getSessionId: () => "sess-lock-stall",
				getEntries: () => [],
				getBranch: () => [],
			},
		} as HookCtx & { cwd: string };

		await hookOf(handlers, "session_start")({ reason: "startup" }, ctx);
		await new Promise((r) => setTimeout(r, 20));
		const rt = must(captured.at(-1), "the session should have created a runtime");
		await commands.get("ordon")?.handler("attach", ctx);
		rt.focusOn("w1");

		// A real SQLite exclusive lock from another connection: the input hook must observe genuine cross-process contention.
		mkdirSync(paths.locks, { recursive: true });
		const stateHolder = new DatabaseSync(join(paths.locks, "state.sqlite"), { timeout: 0 });
		stateHolder.exec("BEGIN EXCLUSIVE");
		try {
			const started = Date.now();
			let available: boolean | undefined;
			expect(
				() => {
					available = rt.canTakeUserInput();
				},
				"lock contention must be handled, not thrown into the input hook",
			).not.toThrow();
			const elapsed = Date.now() - started;
			expect(available, "an unreachable pause-state read must fail closed").toBe(false);
			const budgetMs = process.platform === "darwin" ? 1_000 : 250;
			expect(
				elapsed,
				`the input judgment must give up quickly under contention (actual ${elapsed}ms would stall the line)`,
			).toBeLessThan(budgetMs);
		} finally {
			stateHolder.exec("ROLLBACK");
			stateHolder.close();
		}
		await hookOf(handlers, "session_shutdown")({ reason: "exit" }, ctx);
	} finally {
		OrdonRuntime.prototype.start = origStart;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1 regression: under the real shutdown(new)→start sequence an undelivered old-session receipt returns to the original session only (never the new one)", async () => {
	const { default: install } = __load4;
	const { OrdonRuntime } = runtimeModule;
	const { bossBufferFile } = __load0;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-shutdown-receipt-")));
	const captured: Array<InstanceType<typeof OrdonRuntime>> = [];
	const origStart = OrdonRuntime.prototype.start;
	OrdonRuntime.prototype.start = function patchedStart(...args) {
		captured.push(this);
		return origStart.apply(this, args);
	};
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "core" }]);
		saveTeam(paths, team);

		const handlers = new Map<string, Handler>();
		const sentUser: string[] = [];
		const pi: ExtensionApiStub = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: () => {},
			registerTool: () => {},
			appendEntry: () => {},
			sendUserMessage: (text: string) => {
				sentUser.push(text);
			},
			setActiveTools: () => {},
			getActiveTools: () => [],
		};
		install(asExtension(pi));

		const planEntries = [
			{ type: "custom", customType: "ordon-plan", data: { version: 2, teamName: "default", task: "default team goal" } },
		];
		const makeCtx = (sessionId: string, entries: unknown[] = []): HookCtx & { cwd: string; hasUI: boolean } => ({
			cwd: dir,
			hasUI: true,
			ui: {
				notify: () => {},
				setStatus: () => {},
				setWidget: () => {},
				setFooter: () => {},
				setEditorComponent: () => {},
				setTitle: () => {},
			},
			sessionManager: {
				getSessionId: () => sessionId,
				getSessionFile: () => join(dir, `${sessionId}.jsonl`),
				getEntries: () => entries,
				getBranch: () => entries,
			},
		});
		const ctxOld = makeCtx("sess-old", planEntries);
		const ctxNew = makeCtx("sess-new");

		// 1) An old session starts and buffers one undelivered boss receipt (the normal state after the gate closes)
		await hookOf(handlers, "session_start")({ reason: "startup" }, ctxOld);
		await new Promise((r) => setTimeout(r, 20));
		const oldSession = captured.at(-1);
		expect(oldSession, "the old session should have created a runtime").toBeTruthy();
		const rtOld = must(oldSession, "the old session should have created a runtime");
		followUpBatcherOf(rtOld).enqueue("boss", { text: "old-session undelivered receipt", kind: "receipt", from: "w1", taskId: "t-old-1" });
		expect(followUpBatcherOf(rtOld).count("boss"), "the receipt should enter the old-session buffer").toBe(1);

		// 2) The real switch sequence: shutdown(reason=new) first, then start (new session)
		await hookOf(handlers, "session_shutdown")({ reason: "new" }, ctxOld);
		await hookOf(handlers, "session_start")({ reason: "new" }, ctxNew);
		await new Promise((r) => setTimeout(r, 20));
		expect(!sentUser.some((s) => s.includes("old-session undelivered receipt")), `the new session must not receive the old session's receipt: ${JSON.stringify(sentUser)}`).toBeTruthy();
		expect(!existsSync(bossBufferFile(paths)), "a non-reload shutdown must not write receipts into the team-shared boss-buffer.json (a new session's cold start would deliver them)").toBeTruthy();

		// 3) The original session returns (resume with the same sessionId): delivered exactly once
		await hookOf(handlers, "session_start")({ reason: "resume" }, ctxOld);
		await new Promise((r) => setTimeout(r, 30));
		const hits = sentUser.filter((s) => s.includes("old-session undelivered receipt")).length;
		expect(hits, `the original session should deliver exactly once on a hit, actual ${hits} times: ${JSON.stringify(sentUser)}`).toBe(1);
		await new Promise((r) => setTimeout(r, 30));
		expect(sentUser.filter((s) => s.includes("old-session undelivered receipt")).length, "after an acknowledged delivery nothing may be redelivered").toBe(1);

		await hookOf(handlers, "session_shutdown")({ reason: "exit" }, ctxOld);
	} finally {
		OrdonRuntime.prototype.start = origStart;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1 regression: pause barrier receipts persist per session owner, so a same-team new session never delivers them while the original session (including a cold start without a PlanEntry) delivers exactly once", async () => {
	const { default: install } = __load4;
	const { OrdonRuntime } = runtimeModule;
	const { bossBufferFile, bossBufferOwnerFile } = __load0;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-pause-owner-")));
	const captured: Array<InstanceType<typeof OrdonRuntime>> = [];
	const origStart = OrdonRuntime.prototype.start;
	OrdonRuntime.prototype.start = function patchedStart(...args) {
		captured.push(this);
		return origStart.apply(this, args);
	};
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "core" }]);
		saveTeam(paths, team);

		const handlers = new Map<string, Handler>();
		const sentUser: string[] = [];
		const pi: ExtensionApiStub = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: () => {},
			registerTool: () => {},
			appendEntry: () => {},
			sendUserMessage: (text: string) => {
				sentUser.push(text);
			},
			setActiveTools: () => {},
			getActiveTools: () => [],
		};
		install(asExtension(pi));

		const planEntries = [
			{ type: "custom", customType: "ordon-plan", data: { version: 2, teamName: "default", task: "default team goal" } },
		];
		const makeCtx = (sessionId: string, entries: unknown[] = []): HookCtx & { cwd: string; hasUI: boolean } => ({
			cwd: dir,
			hasUI: true,
			ui: {
				notify: () => {},
				setStatus: () => {},
				setWidget: () => {},
				setFooter: () => {},
				setEditorComponent: () => {},
				setTitle: () => {},
			},
			sessionManager: {
				getSessionId: () => sessionId,
				getSessionFile: () => join(dir, `${sessionId}.jsonl`),
				getEntries: () => entries,
				getBranch: () => entries,
			},
		});
		const ctxOld = makeCtx("sess-pause-old", planEntries);
		const ctxNew = makeCtx("sess-pause-new", planEntries);

		// 1) The original session calls pauseWork: the boss barrier receipt lands in the owner-specific file, the shared file stays untouched
		await hookOf(handlers, "session_start")({ reason: "startup" }, ctxOld);
		await new Promise((r) => setTimeout(r, 20));
		const originalSession = captured.at(-1);
		expect(originalSession, "the original session should have created a runtime").toBeTruthy();
		const rtOld = must(originalSession, "the original session should have created a runtime");
		rtOld.pool.abort = async () => {};
		rtOld.tracker.begin("w1");
		waitBarriersOf(rtOld).arm("boss", ["t-b1", "t-b2"]);
		waitBarriersOf(rtOld).intercept("boss", { taskId: "t-b1", from: "w1", text: "pause barrier receipt" });
		const paused = await rtOld.pauseWork("team-switch pause");
		expect(paused.ok, `pauseWork should succeed: ${paused.message}`).toBeTruthy();
		const ownerPath = bossBufferOwnerFile(paths, "sess-pause-old");
		expect(existsSync(ownerPath) && readFileSync(ownerPath, "utf8").includes("pause barrier receipt"), "the pause boss barrier receipt should land in the original session's owner file").toBeTruthy();
		expect(!existsSync(bossBufferFile(paths)), "pause must not write barrier receipts into the team-shared boss-buffer.json (a same-team new session would deliver them)").toBeTruthy();

		// 2) Team-mate B starts (a same-team PlanEntry exists): it must not receive the original session's barrier receipt
		await hookOf(handlers, "session_shutdown")({ reason: "new" }, ctxOld);
		await hookOf(handlers, "session_start")({ reason: "startup" }, ctxNew);
		await new Promise((r) => setTimeout(r, 20));
		expect(!sentUser.some((s) => s.includes("pause barrier receipt")), `a same-team new session must not receive the original session's barrier receipt: ${JSON.stringify(sentUser)}`).toBeTruthy();
		await hookOf(handlers, "session_shutdown")({ reason: "new" }, ctxNew);

		// 3) The original session restarts with no PlanEntry on disk while still paused:
		//    session_start must NOT wake Boss before resume; once resumed, the owner buffer delivers exactly once and is removed.
		const ctxOldNoPlan = makeCtx("sess-pause-old", []);
		await hookOf(handlers, "session_start")({ reason: "startup" }, ctxOldNoPlan);
		await new Promise((r) => setTimeout(r, 30));
		expect(sentUser.filter((s) => s.includes("pause barrier receipt")).length, `while still paused, cold start must not deliver before resume: ${JSON.stringify(sentUser)}`).toBe(0);
		expect(existsSync(ownerPath), "the owner buffer must remain on disk while still paused").toBe(true);

		const rtResumed = must(captured.at(-1), "cold start should have created a runtime");
		await rtResumed.resumeWork();
		expect(rtResumed.flushReplayedBoss(), "resuming should flush the held owner buffer").toBe(true);
		const hits = sentUser.filter((s) => s.includes("pause barrier receipt")).length;
		expect(hits, `after resume the original session should deliver exactly once, actual ${hits} times: ${JSON.stringify(sentUser)}`).toBe(1);
		expect(rtResumed.flushReplayedBoss(), "a second flush must not redeliver").toBe(false);
		expect(sentUser.filter((s) => s.includes("pause barrier receipt")).length, "after an acknowledged delivery nothing may be redelivered").toBe(1);
		expect(!existsSync(ownerPath), "after a successful delivery the original session's owner file should be removed").toBeTruthy();

		await hookOf(handlers, "session_shutdown")({ reason: "exit" }, ctxOldNoPlan);
	} finally {
		OrdonRuntime.prototype.start = origStart;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("regression: /reload while paused holds buffered member talk until /ordon resume (never wakes Boss before resume)", async () => {
	const { default: install } = __load4;
	const { OrdonRuntime } = runtimeModule;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-reload-paused-talk-")));
	const captured: Array<InstanceType<typeof OrdonRuntime>> = [];
	const origStart = OrdonRuntime.prototype.start;
	OrdonRuntime.prototype.start = function patchedStart(...args) {
		captured.push(this);
		return origStart.apply(this, args);
	};
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "core" }]);
		saveTeam(paths, team);

		const handlers = new Map<string, Handler>();
		const commands = new Map<string, { handler: Handler }>();
		const sentUser: string[] = [];
		const sentCustom: Array<{ content?: string }> = [];
		const pi: ExtensionApiStub = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: (name: string, def: { handler: Handler }) => {
				commands.set(name, def);
			},
			registerTool: () => {},
			appendEntry: () => {},
			sendUserMessage: (text: string) => {
				sentUser.push(text);
			},
			sendMessage: (msg: { content?: string }) => {
				sentCustom.push(msg);
			},
			setActiveTools: () => {},
			getActiveTools: () => [],
		};
		install(asExtension(pi));

		const ctx = {
			cwd: dir,
			hasUI: true,
			isIdle: () => true,
			hasPendingMessages: () => false,
			ui: {
				notify: () => {},
				setStatus: () => {},
				setWidget: () => {},
				setFooter: () => {},
				setEditorComponent: () => {},
				setTitle: () => {},
			},
			sessionManager: {
				getSessionId: () => "sess-reload-paused-talk",
				getSessionFile: () => join(dir, "sess-reload-paused-talk.jsonl"),
				getEntries: () => [{ type: "custom", customType: "ordon-plan", data: { version: 2, teamName: "default", task: "audit" } }],
				getBranch: () => [{ type: "custom", customType: "ordon-plan", data: { version: 2, teamName: "default", task: "audit" } }],
			},
		};

		await hookOf(handlers, "session_start")({ reason: "startup" }, ctx);
		await new Promise((r) => setTimeout(r, 20));
		const rt1 = must(captured.at(-1), "initial runtime");
		rt1.pool.abort = async () => {};
		rt1.tracker.begin("w1");
		rt1.setBossState("running");
		// Buffer a member talk for Boss right before pausing (as happens while Boss is running or inside idle coalesce).
		rt1.announceToBoss("[talk from Alex]\nI found a blocker in auth.ts", false, {
			eventType: "talk",
			guard: { category: "talk", emittedAt: Date.now() },
		});
		const pauseRes = await rt1.pauseWork("provider fault");
		expect(pauseRes.ok && rt1.isPaused, pauseRes.message).toBe(true);
		expect(sentUser, "pausing must not deliver buffered talk to Boss").toEqual([]);

		// Late delivery arriving while already paused must also stay buffered without waking Boss.
		expect(rt1.announceToBoss("[talk from Alex]\nfollow-up while paused", false, { eventType: "talk" })).toBe(false);
		expect(rt1.flushFollowUps("boss"), "flushFollowUps must stay blocked while paused").toBe(false);
		expect(rt1.flushSteers("boss"), "flushSteers must stay blocked while paused").toBe(false);
		expect(sentUser, "nothing may be delivered to Boss while paused").toEqual([]);

		// Reload once, then reload a second time before resuming: neither reload may wake Boss.
		for (let round = 1; round <= 2; round += 1) {
			await hookOf(handlers, "session_shutdown")({ reason: "reload" }, ctx);
			await hookOf(handlers, "session_start")({ reason: "reload" }, ctx);
			await new Promise((r) => setTimeout(r, 30));
			const reloaded = must(captured.at(-1), `runtime after reload #${round}`);
			expect(reloaded.isPaused, `reload #${round} must stay paused`).toBe(true);
			expect(sentUser, `reload #${round} must NOT deliver buffered member talk to Boss before resume`).toEqual([]);
		}

		// Now the user runs `/ordon resume`: the held member talk is delivered cleanly to Boss once.
		const beforeResume = must(captured.at(-1), "runtime before resume");
		beforeResume.pool.insert = async () => "";
		await commands.get("ordon")?.handler("resume", ctx);
		expect(beforeResume.isPaused, "/ordon resume must clear paused state").toBe(false);
		expect(sentUser.length, `buffered talk should flush once on /ordon resume: ${JSON.stringify(sentUser)}`).toBe(1);
		expect(sentUser[0]).toContain("[talk from Alex]\nI found a blocker in auth.ts");
		expect(sentUser[0]).toContain("follow-up while paused");
		expect(sentCustom, "onResume must not emit a duplicate generic wake when buffered talk already woke Boss").toEqual([]);

		await hookOf(handlers, "session_shutdown")({ reason: "exit" }, ctx);
	} finally {
		OrdonRuntime.prototype.start = origStart;
		delete (globalThis as { __piOrdonReload?: unknown }).__piOrdonReload;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("stale sweep: sweepStaleBossOwnerBuffers only removes expired abandoned session-owner buffers and keeps the current session, recent buffers, the shared file, symlinks and the lock window", async () => {
	const { mkdirSync, symlinkSync, utimesSync } = await import("node:fs");
	const { DatabaseSync } = await import("node:sqlite");
	const { bossBufferFile, bossBufferOwnerFile } = __load0;
	const { DEFAULT_STALE_OWNER_BUFFER_MS, sweepStaleBossOwnerBuffers } = runtimeModule;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-sweep-owner-buf-")));
	try {
		const paths = ordonPaths(dir);
		mkdirSync(paths.root, { recursive: true });
		mkdirSync(paths.locks, { recursive: true });
		const now = Date.now();
		const oldMs = now - DEFAULT_STALE_OWNER_BUFFER_MS - 60_000;
		const recentMs = now - 60_000;
		const oldDate = new Date(oldMs);
		const recentDate = new Date(recentMs);

		const staleFile = bossBufferOwnerFile(paths, "sess-abandoned");
		const ownFile = bossBufferOwnerFile(paths, "sess-current");
		const recentFile = bossBufferOwnerFile(paths, "sess-recent");
		const freshJsonOldMtime = bossBufferOwnerFile(paths, "sess-fresh-json");
		const sharedFile = bossBufferFile(paths);
		const linkTarget = join(dir, "external.json");
		const linkFile = bossBufferOwnerFile(paths, "sess-symlink");

		writeFileSync(staleFile, JSON.stringify({ version: 1, items: [{ text: "old" }], updatedAt: oldMs }));
		utimesSync(staleFile, oldDate, oldDate);

		writeFileSync(ownFile, JSON.stringify({ version: 1, items: [{ text: "mine" }], updatedAt: oldMs }));
		utimesSync(ownFile, oldDate, oldDate);

		writeFileSync(recentFile, JSON.stringify({ version: 1, items: [{ text: "new" }], updatedAt: recentMs }));
		utimesSync(recentFile, recentDate, recentDate);

		writeFileSync(freshJsonOldMtime, JSON.stringify({ version: 1, items: [{ text: "fresh-json" }], updatedAt: recentMs }));
		utimesSync(freshJsonOldMtime, oldDate, oldDate);

		writeFileSync(sharedFile, JSON.stringify({ version: 1, items: [{ text: "shared" }], updatedAt: oldMs }));
		utimesSync(sharedFile, oldDate, oldDate);

		writeFileSync(linkTarget, "keep");
		symlinkSync(linkTarget, linkFile);

		// 1) When an independent connection holds the state lock, skip without blocking and delete nothing
		const holder = new DatabaseSync(join(paths.locks, "state.sqlite"), { timeout: 0 });
		holder.exec("BEGIN EXCLUSIVE");
		let skippedLocked = [];
		try {
			skippedLocked = sweepStaleBossOwnerBuffers(paths, { keepSessionId: "sess-current", now });
		} finally {
			holder.exec("COMMIT");
			holder.close();
		}
		expect(skippedLocked.length === 0 && existsSync(staleFile), "when the state lock is busy the sweep should bail out conservatively").toBeTruthy();

		// 2) Once the lock is released only expired abandoned files are removed; everything else stays
		const removed = sweepStaleBossOwnerBuffers(paths, { keepSessionId: "sess-current", now });
		expect(removed.length === 1 && removed[0] === staleFile, `only the abandoned session buffer should be swept: ${JSON.stringify(removed)}`).toBeTruthy();
		expect(!existsSync(staleFile), "the expired abandoned owner buffer should be deleted").toBeTruthy();
		expect(existsSync(ownFile), "the current live session's own owner buffer must not be deleted").toBeTruthy();
		expect(existsSync(recentFile), "recent session buffers within 7 days must not be deleted").toBeTruthy();
		expect(existsSync(freshJsonOldMtime), "with a JSON updatedAt still inside the threshold nothing may be deleted").toBeTruthy();
		expect(existsSync(sharedFile), "the team-shared boss-buffer.json must not be swept").toBeTruthy();
		expect(existsSync(linkTarget), "symlinks and their target files must not be deleted").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("reload: when the host rejects the handoff restore view the old reminder is kept and only one warning is emitted", async () => {
	const { default: install } = __load4;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-reload-view-")));
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "core" }]);
		saveTeam(paths, team);

		const handlers = new Map<string, Handler>();
		const notifies: Array<{ msg: string; level?: string }> = [];
		const pi: ExtensionApiStub = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: () => {},
			registerTool: () => {},
			appendEntry: () => {},
			sendUserMessage: () => {},
			setActiveTools: () => {},
			getActiveTools: () => [],
		};
		install(asExtension(pi));

		const ctx = {
			cwd: dir,
			hasUI: true,
			mode: "rpc", // Notifications available but no full-screen custom component: open() must return false
			ui: {
				notify: (msg: string, level?: string) => {
				notifies.push({ msg, level });
			},
				setStatus: () => {},
				setWidget: () => {},
				setFooter: () => {},
				setEditorComponent: () => {},
				setTitle: () => {},
			},
			sessionManager: {
				getSessionId: () => "sess-reload-view",
				getEntries: () => [],
				getBranch: () => [],
			},
		};
		(globalThis as { __piOrdonReload?: Record<string, unknown> }).__piOrdonReload = {
			cwd: dir,
			sessionId: "sess-reload-view",
			tasks: [],
			inMode: true,
			viewOpen: true,
			plan: { teamName: "default", task: "reload target" },
		};
		try {
			await hookOf(handlers, "session_start")({ reason: "reload" }, ctx);
		} finally {
			delete (globalThis as { __piOrdonReload?: Record<string, unknown> }).__piOrdonReload;
		}
		const warns = notifies.filter((n) => n.level === "warning" && n.msg.includes("The visual view needs an interactive terminal"));
		expect(warns.length, `a rejected handoff restore view must notify exactly once: ${JSON.stringify(notifies)}`).toBe(1);
		await hookOf(handlers, "session_shutdown")?.({ reason: "exit" }, ctx);
	} finally {
		delete (globalThis as { __piOrdonReload?: Record<string, unknown> }).__piOrdonReload;
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- detach/switch cleanup diagnostics keep the configured language
it("cleanup diagnostics: UI-cleanup and stop-failure warnings must keep the configured zh language after detach", async () => {
	const { OrdonRuntime } = runtimeModule;
	const { default: install } = __load4;
	const { createTeamDir } = __load0;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-detach-lang-")));
	const paths = ordonPaths(dir);
	saveTeam(paths, loadTeam(paths));
	writeFileSync(paths.projectConfig, `${JSON.stringify({ language: "zh" }, null, 2)}\n`, "utf8");
	const crashFile = join(dir, "crash", "crash.log");
	const prevCrashEnv = process.env.PI_ORDON_CRASH_LOG;
	const prevGlobalEnv = process.env.PI_ORDON_GLOBAL_CONFIG;
	process.env.PI_ORDON_CRASH_LOG = crashFile;
	process.env.PI_ORDON_GLOBAL_CONFIG = "none";
	const origStart = OrdonRuntime.prototype.start;
	const origStopAndWait = OrdonRuntime.prototype.stopAndWait;
	const started: Array<InstanceType<typeof OrdonRuntime>> = [];
	let rejectStop = false;
	OrdonRuntime.prototype.start = function patchedStart(...args) {
		started.push(this);
		return origStart.apply(this, args);
	};
	OrdonRuntime.prototype.stopAndWait = function patchedStopAndWait(...args) {
		if (rejectStop) return Promise.reject(new Error("rack did not confirm exit within 4s"));
		return origStopAndWait.apply(this, args);
	};
	const handlers = new Map<string, Handler>();
	const commands = new Map<string, { handler: Handler }>();
	const pi: ExtensionApiStub = {
		on: (name: string, fn: Handler) => {
			handlers.set(name, fn);
		},
		registerCommand: (name: string, def: { handler: Handler }) => {
			commands.set(name, def);
		},
		registerTool: () => {},
		registerShortcut: () => {},
		appendEntry: () => {},
		sendUserMessage: () => {},
	};
	// The stub's setEditorComponent throws when restoring the previous editor: attach enters the mode and ui.exit throws,
	// so detachRuntime records a UI-cleanup diagnostic.
	const ctxFor = (sessionId: string) => ({
		reason: "startup",
		cwd: dir,
		hasUI: true,
		mode: "tui",
		ui: {
			notify: () => {},
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			getEditorComponent: () => undefined,
			setEditorComponent: (component: unknown) => {
				if (typeof component !== "function") throw new TypeError("setEditorComponent is not a function");
			},
			setTitle: () => {},
			theme: { fg: (_color: unknown, text: string) => text },
		},
		sessionManager: {
			getSessionId: () => sessionId,
			getEntries: () => [],
			getBranch: () => [],
			getSessionFile: () => join(dir, "s.jsonl"),
		},
	});
	const warningBlocks = () => {
		if (!existsSync(crashFile)) return [];
		return readFileSync(crashFile, "utf8")
			.split(/^===== /m)
			.filter((block) => block.includes("[runtime-warning]"));
	};
	try {
		install(asExtension(pi));
		await hookOf(handlers, "session_start")({ reason: "startup" }, ctxFor("sess-zh-a"));
		await commands.get("ordon")?.handler("attach", ctxFor("sess-zh-a"));
		expect(started.length, "setup: attach should start the zh instance first").toBe(1);
		rejectStop = true;
		const beforeSession = warningBlocks().length;
		await hookOf(handlers, "session_start")({ reason: "startup" }, ctxFor("sess-zh-b"));
		const sessionBlocks = warningBlocks().slice(beforeSession);
		expect(
			sessionBlocks.some((block) => block.includes("旧运行实例界面清理失败")),
			`a UI-cleanup failure under a zh config must keep the Chinese diagnostic: ${JSON.stringify(sessionBlocks)}`,
		).toBeTruthy();
		expect(
			sessionBlocks.some((block) => block.includes("切换会话或目录时清理旧运行实例失败")),
			`a session-switch stop failure under a zh config must keep the Chinese diagnostic: ${JSON.stringify(sessionBlocks)}`,
		).toBeTruthy();
		expect(
			!sessionBlocks.some((block) => block.includes("Failed to clean up the old runtime") || block.includes("Old session:")),
			`cleanup diagnostics under a zh config must not fall back to English: ${JSON.stringify(sessionBlocks)}`,
		).toBeTruthy();
		createTeamDir(dir, "beta");
		await commands.get("ordon")?.handler("status", ctxFor("sess-zh-b"));
		const beforeSwitch = warningBlocks().length;
		await commands.get("ordon")?.handler("team use beta", ctxFor("sess-zh-b"));
		const switchBlocks = warningBlocks().slice(beforeSwitch);
		expect(
			switchBlocks.some((block) => block.includes("旧运行实例停机失败，已继续切换团队「beta」")),
			`a team-switch stop failure under a zh config must keep the Chinese diagnostic: ${JSON.stringify(switchBlocks)}`,
		).toBeTruthy();
		expect(
			switchBlocks.some((block) => block.includes("切换前团队：default；目标团队：beta")),
			`the team-switch warning detail must stay Chinese: ${JSON.stringify(switchBlocks)}`,
		).toBeTruthy();
		const beforeClose = warningBlocks().length;
		await hookOf(handlers, "session_shutdown")({ reason: "shutdown" }, ctxFor("sess-zh-b"));
		const closeBlocks = warningBlocks().slice(beforeClose);
		expect(
			closeBlocks.some((block) => block.includes("运行实例停机失败，会话关闭与 reload 继续")),
			`a shutdown stop failure under a zh config must keep the Chinese diagnostic: ${JSON.stringify(closeBlocks)}`,
		).toBeTruthy();
		expect(
			closeBlocks.some((block) => block.includes("关闭原因：shutdown；会话：sess-zh-b")),
			`the shutdown warning detail must stay Chinese: ${JSON.stringify(closeBlocks)}`,
		).toBeTruthy();
	} finally {
		rejectStop = false;
		for (const rt of started) {
			try {
				rt.stop();
			} catch {
				// Stopping again is a no-op.
			}
		}
		OrdonRuntime.prototype.start = origStart;
		OrdonRuntime.prototype.stopAndWait = origStopAndWait;
		if (prevCrashEnv === undefined) delete process.env.PI_ORDON_CRASH_LOG;
		else process.env.PI_ORDON_CRASH_LOG = prevCrashEnv;
		if (prevGlobalEnv === undefined) delete process.env.PI_ORDON_GLOBAL_CONFIG;
		else process.env.PI_ORDON_GLOBAL_CONFIG = prevGlobalEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("/reload preserves waiting members and active wait barriers without waking them with a resume prompt", async () => {
	const { OrdonRuntime } = runtimeModule;
	const { readHandover } = __load1;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-reload-wait-member-")));
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Alan", role: "manager", department: "core" },
			{ name: "w1", codename: "Wen", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const rt1 = new OrdonRuntime({ cwd: dir, sessionId: "sess-wait-reload-1", deliverToBoss: () => true });
		rt1.pool.setMemberDir = async () => {};
		rt1.pool.runTask = () => new Promise(() => {});
		rt1.pool.abort = async () => {};
		rt1.pool.shutdownAndWait = async () => {};

		const mgrTask = await rt1.talk("m1", "coordinate core fixes", false, "boss");
		const workerTask = await rt1.talk("w1", "fix parser bug", false, "m1");
		await new Promise((r) => setTimeout(r, 20));

		// Put m1 into `waiting` state with an explicit deadline and a mode="all" wait barrier holding 1 buffered receipt.
		rt1.tracker.observe("m1", { kind: "waiting", generation: 1, deadlineAt: Date.now() + 90_000 });
		waitBarriersOf(rt1).arm("m1", [workerTask.taskId, "t-already-collected"], { mode: "all" });
		waitBarriersOf(rt1).intercept("m1", {
			taskId: "t-already-collected",
			from: "w2",
			department: "core",
			text: "w2 delivered before reload",
		});

		const reloadTasks = rt1.snapshotReloadTasks();
		const reloadWaitState = rt1.snapshotReloadWaitState();
		expect(reloadWaitState.members.map((m) => m.member)).toEqual(["m1"]);
		expect(reloadWaitState.members[0]!.remainingSeconds).toBeGreaterThan(30);
		expect(reloadWaitState.barriers.some((b) => b.owner === "m1")).toBe(true);

		await rt1.stopAndWait();
		// Preserved barrier receipts must NOT be dumped into the handover book during reload shutdown.
		expect(readHandover(paths, "core").some((h) => h.text.includes("w2 delivered before reload"))).toBe(false);

		// Post-reload runtime: running worker w1 resumes via runTask; waiting manager m1 holds via resumeWait (ZERO runTask wakeup!).
		const rt2 = new OrdonRuntime({ cwd: dir, sessionId: "sess-wait-reload-1", deliverToBoss: () => true });
		const runTaskCalls: string[] = [];
		const resumeWaitCalls: Array<{ name: string; seconds: number; notifyHost: boolean }> = [];
		rt2.pool.setMemberDir = async () => {};
		rt2.pool.runTask = (name) => {
			runTaskCalls.push(name);
			return new Promise(() => {});
		};
		rt2.pool.resumeWait = (name, seconds, notifyHost = false) => {
			resumeWaitCalls.push({ name, seconds, notifyHost });
			rt2.tracker.observe(name, { kind: "waiting", generation: 1, deadlineAt: Date.now() + seconds * 1000 });
			return new Promise(() => {});
		};
		rt2.pool.abort = async () => {};
		rt2.pool.shutdownAndWait = async () => {};

		rt2.resumeTasks(reloadTasks, reloadWaitState);
		await new Promise((r) => setTimeout(r, 30));

		expect(runTaskCalls).toEqual(["w1"]);
		expect(resumeWaitCalls.length).toBe(1);
		expect(resumeWaitCalls[0]!.name).toBe("m1");
		expect(resumeWaitCalls[0]!.notifyHost).toBe(true);
		expect(rt2.tracker.get("m1")?.state).toBe("waiting");

		const restoredBarrier = waitBarriersOf(rt2).get("m1");
		expect(restoredBarrier).toBeDefined();
		expect([...restoredBarrier!.remaining]).toEqual([workerTask.taskId]);
		expect(restoredBarrier!.collected.some((c) => c.text.includes("w2 delivered before reload"))).toBe(true);
		expect(mgrTask.taskId).toBeTruthy();

		await rt2.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("/reload preserves a multi-task waiting member: only the waiting task re-enters resumeWait while the queued sibling is delivered and settles done", async () => {
	const { OrdonRuntime } = runtimeModule;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-reload-wait-multi-")));
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "m1", codename: "Alan", role: "manager", department: "core" }]);
		saveTeam(paths, team);

		const rt1 = new OrdonRuntime({ cwd: dir, sessionId: "sess-reload-wait-multi", deliverToBoss: () => true });
		rt1.pool.setMemberDir = async () => {};
		rt1.pool.releaseMemberDir = async () => {};
		rt1.pool.setContext = async () => {};
		rt1.pool.say = async () => {};
		rt1.pool.abort = async () => {};
		rt1.pool.shutdownAndWait = async () => {};
		// Busy non-write dispatch falls back to queueing the second task behind the running one.
		rt1.pool.insert = async () => {
			throw new Error("member is busy; queue the sibling task");
		};
		let taskAPrompt = "";
		rt1.pool.runTask = async (name, prompt) => {
			taskAPrompt = prompt;
			// Simulate m1 entering wait() while running task A: member-level waiting state carrying A's taskId.
			rt1.tracker.observe(name, { kind: "waiting", generation: 1, deadlineAt: Date.now() + 90_000 });
			return await new Promise<{ status: "done"; text: string }>(() => {});
		};

		const a = await rt1.createTask("m1", "TASK A: coordinate core", "boss");
		const waitDeadline = Date.now() + 5_000;
		while (Date.now() < waitDeadline) {
			const st = rt1.tracker.get("m1");
			if (st?.state === "waiting" && st.taskId === a.taskId) break;
			await new Promise((r) => setTimeout(r, 10));
		}
		expect(rt1.tracker.get("m1")?.taskId, "task A must be the task the member is waiting on").toBe(a.taskId);
		const b = await rt1.createTask("m1", "TASK B: queued sibling", "boss");
		expect(taskAPrompt.includes(a.taskId), "task A prompt must carry its own id").toBe(true);

		const reloadTasks = rt1.snapshotReloadTasks();
		const reloadWaitState = rt1.snapshotReloadWaitState();
		expect(reloadWaitState.members.map((m) => m.member)).toEqual(["m1"]);
		expect(reloadWaitState.members[0]!.taskId, "the wait snapshot must name the waiting task").toBe(a.taskId);
		expect(reloadTasks.map((t) => t.taskId).sort()).toEqual([a.taskId, b.taskId].sort());

		await rt1.stopAndWait();

		const rt2 = new OrdonRuntime({ cwd: dir, sessionId: "sess-reload-wait-multi", deliverToBoss: () => true });
		const runTaskCalls: Array<{ name: string; prompt: string }> = [];
		const resumeWaitCalls: Array<{ name: string; seconds: number; notifyHost: boolean }> = [];
		let releaseResumeWait!: (outcome: { status: "done"; text: string }) => void;
		rt2.pool.setMemberDir = async () => {};
		rt2.pool.releaseMemberDir = async () => {};
		rt2.pool.setContext = async () => {};
		rt2.pool.say = async () => {};
		rt2.pool.abort = async () => {};
		rt2.pool.shutdownAndWait = async () => {};
		rt2.pool.runTask = async (name, prompt) => {
			runTaskCalls.push({ name, prompt });
			return { status: "done", text: `sibling task ran after wait: ${prompt.includes(b.taskId)}` };
		};
		rt2.pool.resumeWait = (name, seconds, notifyHost = false) => {
			resumeWaitCalls.push({ name, seconds, notifyHost });
			rt2.tracker.observe(name, { kind: "waiting", generation: 1, deadlineAt: Date.now() + seconds * 1000 });
			return new Promise((resolve) => {
				releaseResumeWait = resolve;
			});
		};

		rt2.resumeTasks(reloadTasks, reloadWaitState);
		const resumedDeadline = Date.now() + 5_000;
		while (resumeWaitCalls.length === 0 && Date.now() < resumedDeadline) await new Promise((r) => setTimeout(r, 10));
		expect(resumeWaitCalls, "only the waiting task A may re-enter resumeWait").toHaveLength(1);
		expect(resumeWaitCalls[0]!.name).toBe("m1");
		expect(runTaskCalls, "the queued sibling B must not start before A's wait finishes").toEqual([]);

		releaseResumeWait({ status: "done", text: "task A wait resumed and finished" });
		await rt2.settlePending(5_000);

		expect(resumeWaitCalls, "the queued sibling B must never call resumeWait").toHaveLength(1);
		expect(runTaskCalls, "the queued sibling B must be delivered through runTask once A finishes").toHaveLength(1);
		expect(runTaskCalls[0]!.prompt.includes(b.taskId), "B's delivery prompt must carry its own task id").toBe(true);
		expect(runTaskCalls[0]!.prompt.includes(a.taskId), "A must not be re-woken with a [TASK ...] prompt").toBe(false);
		const rowA = rt2.assignedTasks.get(a.taskId);
		const rowB = rt2.assignedTasks.get(b.taskId);
		expect(rowA?.state, "task A must settle into pending_review after its restored wait").toBe("pending_review");
		expect(rowA?.metricStatus, "task A must be recorded as done, never unknown").toBe("done");
		expect(rowA?.lastReportText ?? "", "task A must keep the reply from its restored wait").toContain("task A wait resumed and finished");
		expect(rowB?.state, "queued task B must settle into pending_review after normal delivery").toBe("pending_review");
		expect(rowB?.metricStatus, "queued task B must be recorded as done, never unknown").toBe("done");
		expect(rowB?.lastReportText ?? "", "queued task B must keep its own delivery reply").toContain("sibling task ran after wait");

		await rt2.stopAndWait();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("/reload preserves Boss foreground wait timer and barrier without waking Boss prematurely", async () => {
	const { OrdonRuntime } = runtimeModule;
	const { default: install } = __load4;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-reload-wait-boss-")));
	const started: Array<InstanceType<typeof OrdonRuntime>> = [];
	const origStart = OrdonRuntime.prototype.start;
	const origStopAndWait = OrdonRuntime.prototype.stopAndWait;
	OrdonRuntime.prototype.start = function patchedStart() {
		started.push(this);
		this.pool.setMemberDir = async () => {};
		this.pool.runTask = () => new Promise(() => {});
		this.pool.resumeWait = () => new Promise(() => {});
		this.pool.abort = async () => {};
		this.pool.shutdownAndWait = async () => {};
		return origStart.call(this);
	};
	OrdonRuntime.prototype.stopAndWait = async function patchedStopAndWait() {
		this.stop();
	};
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Wen", role: "worker", department: "core" }]);
		saveTeam(paths, team);

		const handlers = new Map<string, Handler>();
		const commands = new Map<string, { handler: Handler }>();
		const tools = new Map<string, { execute: Handler }>();
		const sentMessages: unknown[] = [];
		const sentUser: string[] = [];
		const pi: ExtensionApiStub = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: (name: string, def: { handler: Handler }) => {
				commands.set(name, def);
			},
			registerTool: (def: { name: string; execute: Handler }) => {
				tools.set(def.name, def);
			},
			appendEntry: () => {},
			sendUserMessage: (text: string) => {
				sentUser.push(text);
			},
			sendMessage: (msg: unknown) => {
				sentMessages.push(msg);
			},
			setActiveTools: () => {},
			getActiveTools: () => [],
		};
		install(asExtension(pi));

		const ctx = {
			cwd: dir,
			hasUI: false,
			isIdle: () => true,
			hasPendingMessages: () => false,
			ui: {
				notify: () => {},
				setStatus: () => {},
				setWidget: () => {},
				setFooter: () => {},
				setEditorComponent: () => {},
				setTitle: () => {},
			},
			sessionManager: {
				getSessionId: () => "sess-boss-wait-reload",
				getEntries: () => [],
				getBranch: () => [],
				getSessionFile: () => join(dir, "boss.jsonl"),
			},
		};

		await hookOf(handlers, "session_start")({ reason: "startup" }, ctx);
		await commands.get("ordon")?.handler("attach", ctx);
		expect(started.length).toBe(1);
		const rt1 = started[0]!;
		const dispatched = await rt1.talk("w1", "long running work", false, "boss");
		await new Promise((r) => setTimeout(r, 20));

		// Boss calls wait({ targets: [dispatched.taskId], mode: "all" }) and settles its turn.
		await tools.get("wait")!.execute("call-wait-1", { targets: [dispatched.taskId], mode: "all" }, undefined, undefined, ctx);
		await hookOf(handlers, "agent_settled")({}, ctx);
		expect(rt1.bossState).toBe("waiting");
		expect(rt1.hasWaitBarrier("boss")).toBe(true);

		// Simulate `/reload` (`session_shutdown` + `session_start` with `reason: "reload"`).
		await hookOf(handlers, "session_shutdown")({ reason: "reload" }, ctx);
		await hookOf(handlers, "session_start")({ reason: "reload" }, ctx);
		await new Promise((r) => setTimeout(r, 30));

		expect(started.length).toBe(2);
		const rt2 = started[1]!;
		expect(rt2.bossState).toBe("waiting");
		expect(rt2.hasWaitBarrier("boss")).toBe(true);
		expect(sentMessages.length).toBe(0);
		expect(sentUser.length).toBe(0);
	} finally {
		for (const rt of started) {
			try {
				rt.stop();
			} catch {
				// ignore
			}
		}
		OrdonRuntime.prototype.start = origStart;
		OrdonRuntime.prototype.stopAndWait = origStopAndWait;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("Boss bg-only wait with idleTimeoutMs ignores unrelated idle member tasks, and session_tree releases the Boss wait barrier", async () => {
	const { OrdonRuntime } = runtimeModule;
	const { default: install } = __load4;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-bg-wait-tree-")));
	const started: Array<InstanceType<typeof OrdonRuntime>> = [];
	const origStart = OrdonRuntime.prototype.start;
	const origStopAndWait = OrdonRuntime.prototype.stopAndWait;
	OrdonRuntime.prototype.start = function patchedStart() {
		started.push(this);
		this.pool.setMemberDir = async () => {};
		this.pool.runTask = () => new Promise(() => {});
		this.pool.resumeWait = () => new Promise(() => {});
		this.pool.abort = async () => {};
		this.pool.shutdownAndWait = async () => {};
		return origStart.call(this);
	};
	OrdonRuntime.prototype.stopAndWait = async function patchedStopAndWait() {
		this.stop();
	};
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Wen", role: "worker", department: "core" }]);
		saveTeam(paths, team);

		const handlers = new Map<string, Handler>();
		const commands = new Map<string, { handler: Handler }>();
		const tools = new Map<string, { execute: Handler }>();
		const sentUser: string[] = [];
		const pi: ExtensionApiStub = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: (name: string, def: { handler: Handler }) => {
				commands.set(name, def);
			},
			registerTool: (def: { name: string; execute: Handler }) => {
				tools.set(def.name, def);
			},
			appendEntry: () => {},
			sendUserMessage: (text: string) => {
				sentUser.push(text);
			},
			setActiveTools: () => {},
			getActiveTools: () => [],
		};
		install(asExtension(pi));

		const ctx = {
			cwd: dir,
			hasUI: false,
			isIdle: () => true,
			hasPendingMessages: () => false,
			ui: {
				notify: () => {},
				setStatus: () => {},
				setWidget: () => {},
				setFooter: () => {},
				setEditorComponent: () => {},
				setTitle: () => {},
			},
			sessionManager: {
				getSessionId: () => "sess-bg-wait-tree",
				getEntries: () => [],
				getBranch: () => [],
				getSessionFile: () => join(dir, "boss.jsonl"),
			},
		};

		await hookOf(handlers, "session_start")({ reason: "startup" }, ctx);
		await commands.get("ordon")?.handler("attach", ctx);
		const rt = started[0]!;

		// Start a running bg_task and also dispatch an unrelated worker task whose stall scan returns a stall if polled.
		const bg = rt.runBgTask("boss", { action: "start", command: "node -e 'setTimeout(() => {}, 30000)'" });
		expect(bg.ok, bg.text).toBe(true);
		const bgId = bg.task!.id;
		const unrelated = await rt.talk("w1", "unrelated long work", false, "boss");
		await new Promise((r) => setTimeout(r, 20));

		// Simulate findIdleStalledTargets reporting the unrelated member task if anyone polls with tasks=undefined.
		const origFindStalled = rt.findIdleStalledTargets.bind(rt);
		let stallPolls = 0;
		rt.findIdleStalledTargets = (owner, options) => {
			stallPolls += 1;
			if (!options.tasks) {
				return {
					targets: [
						{
							member: "w1",
							codename: "Wen",
							taskId: unrelated.taskId,
							silentMs: options.idleTimeoutMs + 1000,
							lastOperation: "idle",
							processAlive: true,
							requestOpen: false,
							compacting: false,
						},
					],
					text: "w1 stalled",
				};
			}
			return origFindStalled(owner, options);
		};

		// Boss waits ONLY on [bgId] with an aggressive idleTimeoutMs: stallTimer must NOT arm or wake on w1.
		await tools.get("wait")!.execute(
			"call-wait-bg",
			{ targets: [bgId], idleTimeoutMs: 1_000, seconds: 60 },
			undefined,
			undefined,
			ctx,
		);
		await hookOf(handlers, "agent_settled")({}, ctx);
		expect(rt.bossState).toBe("waiting");
		expect(rt.hasWaitBarrier("boss")).toBe(true);

		await new Promise((r) => setTimeout(r, 650));
		expect(stallPolls, "bg-only wait must not poll member-task stalls with tasks=undefined").toBe(0);
		expect(sentUser, "bg-only wait must not wake prematurely due to unrelated member task").toEqual([]);

		// Switching branches via /tree (`session_tree`) must cancel wait AND release the Boss wait barrier.
		await hookOf(handlers, "session_tree")({}, ctx);
		expect(rt.hasWaitBarrier("boss")).toBe(false);
		rt.bgTasks.cancel("boss", bgId, "test cleanup");
	} finally {
		for (const rt of started) {
			try {
				rt.stop();
			} catch {
				// ignore
			}
		}
		OrdonRuntime.prototype.start = origStart;
		OrdonRuntime.prototype.stopAndWait = origStopAndWait;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("/reload carries a failed talk-only wake retry across the handoff and retries only the failed member", async () => {
	const { OrdonRuntime } = runtimeModule;
	const { default: install } = __load4;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "ordon-reload-retry-talk-")));
	const started: Array<InstanceType<typeof OrdonRuntime>> = [];
	const insertCalls: string[] = [];
	const origStart = OrdonRuntime.prototype.start;
	const origStopAndWait = OrdonRuntime.prototype.stopAndWait;
	OrdonRuntime.prototype.start = function patchedStart() {
		started.push(this);
		this.pool.setMemberDir = async () => {};
		this.pool.releaseMemberDir = async () => {};
		this.pool.setContext = async () => {};
		this.pool.abort = async () => {};
		this.pool.runTask = async () => ({ status: "done", text: "completed" });
		this.pool.insert = async (name) => {
			insertCalls.push(name);
			if (started.length === 1 && name === "w2") throw new Error("temporary rack failure");
			return "";
		};
		this.pool.shutdownAndWait = async () => {};
		return origStart.call(this);
	};
	OrdonRuntime.prototype.stopAndWait = async function patchedStopAndWait() {
		this.stop();
	};
	try {
		const paths = ordonPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "core" },
			{ name: "w2", codename: "Ida", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);
		const w2Gen = must(team.members.w2, "w2 must exist").generation;
		// A cold startup only boots the runtime eagerly when pause state exists on disk; seed a paused team, then resume it before the reload scenario.
		writeFileSync(
			__load0.pauseStateFile(paths),
			JSON.stringify({ version: 1, paused: true, reason: "paused", tasks: [], talkMembers: [], updatedAt: Date.now() }),
		);

		const handlers = new Map<string, Handler>();
		const pi: ExtensionApiStub = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: () => {},
			registerTool: () => {},
			appendEntry: () => {},
			sendUserMessage: () => {},
			setActiveTools: () => {},
			getActiveTools: () => [],
		};
		install(asExtension(pi));
		const ctx = {
			cwd: dir,
			hasUI: false,
			isIdle: () => true,
			hasPendingMessages: () => false,
			ui: {
				notify: () => {},
				setStatus: () => {},
				setWidget: () => {},
				setFooter: () => {},
				setEditorComponent: () => {},
				setTitle: () => {},
			},
			sessionManager: {
				getSessionId: () => "sess-reload-retry-talk",
				getEntries: () => [],
				getBranch: () => [],
			},
		};

		await hookOf(handlers, "session_start")({ reason: "startup" }, ctx);
		await new Promise((r) => setTimeout(r, 20));
		expect(started.length === 1, `startup should create one runtime, got ${started.length}`).toBeTruthy();
		const rt1 = started[0]!;
		expect(rt1.isPaused, "setup: the seeded pause state should boot the runtime paused").toBe(true);
		await rt1.resumeWork();
		rt1.tracker.begin("m1");
		rt1.tracker.begin("w2");
		const paused = await rt1.pauseWork("reload retry");
		expect(paused.ok && paused.pausedMembers.length === 2, `setup: both talk-only members should pause: ${JSON.stringify(paused)}`).toBeTruthy();
		const first = await rt1.resumeWork();
		expect(first.resumedMembers.includes("m1") && !first.resumedMembers.includes("w2"), `only m1 should wake before reload: ${JSON.stringify(first)}`).toBeTruthy();
		expect(insertCalls.length === 2, `both members should be attempted once before reload: ${JSON.stringify(insertCalls)}`).toBeTruthy();
		insertCalls.length = 0;

		await hookOf(handlers, "session_shutdown")({ reason: "reload" }, ctx);
		const handoff = (globalThis as { __piOrdonReload?: { retryMembers?: Array<[string, number]> } }).__piOrdonReload;
		expect(handoff?.retryMembers?.length === 1 && handoff.retryMembers[0]?.[0] === "w2" && handoff.retryMembers[0]?.[1] === w2Gen, `reload handoff should carry only the failed w2 record: ${JSON.stringify(handoff?.retryMembers)}`).toBeTruthy();

		await hookOf(handlers, "session_start")({ reason: "reload" }, ctx);
		await new Promise((r) => setTimeout(r, 20));
		delete (globalThis as { __piOrdonReload?: unknown }).__piOrdonReload;
		expect(started.length === 2, `reload should create the replacement runtime, got ${started.length}`).toBeTruthy();
		const rt2 = started[1]!;
		const restoredRetry = rt2.snapshotReloadRetryMembers();
		expect(restoredRetry.length === 1 && restoredRetry[0]?.[0] === "w2", `the replacement runtime should restore only the w2 retry record: ${JSON.stringify(restoredRetry)}`).toBeTruthy();
		expect(insertCalls.length === 0, `reload itself must not re-wake members; only the next resume should: ${JSON.stringify(insertCalls)}`).toBeTruthy();
		const afterReload = await rt2.resumeWork();
		expect(insertCalls.length === 1 && insertCalls[0] === "w2", `after reload the next resume should retry only w2 and never re-wake m1: ${JSON.stringify(insertCalls)}`).toBeTruthy();
		expect(afterReload.resumedMembers.length === 1 && afterReload.resumedMembers[0] === "w2", `after reload resume should report w2: ${JSON.stringify(afterReload)}`).toBeTruthy();
		expect(rt2.snapshotReloadRetryMembers().length === 0, "a successful retry after reload should clear the pending record").toBeTruthy();
		expect(rt2.tracker.get("w2")?.state === "running", `w2 should be running after reload recovery: ${JSON.stringify(rt2.tracker.get("w2"))}`).toBeTruthy();
	} finally {
		for (const rt of started) {
			try {
				rt.stop();
			} catch {
				// ignore
			}
		}
		OrdonRuntime.prototype.start = origStart;
		OrdonRuntime.prototype.stopAndWait = origStopAndWait;
		delete (globalThis as { __piOrdonReload?: unknown }).__piOrdonReload;
	}
});
