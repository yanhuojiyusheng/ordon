import type { MemberStatus } from "../../src/team/types.js";
import type { StewardCommandDeps } from "../../src/extension/steward.js";
import { expect, it, vi } from "vitest";
import { runStewardCommand } from "../../src/index.js";
import * as __load0 from "../../src/project/config.js";
import * as __load1 from "../../src/project/paths.js";
import * as hostModule from "../../src/rack/host.js";
import { getStatus, hireMembers, loadTeam, saveTeam, setStatus } from "../../src/team/team.js";
import { DEFAULT_CONFIG } from "../../src/team/types.js";
import * as uiModule from "../../src/tui/ui.js";
import { buildStewardState } from "../../src/workflow/inject.js";
import * as runtimeModule from "../../src/workflow/runtime.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import * as statusModule from "../../src/workflow/status.js";
import { freshProject } from "../helpers/fixture.js";
import { hireApproved } from "../helpers/team-factory.js";

import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";

/**
 * The old `lifecycle-status.mjs` patched in place via `(await import("node:fs")).default` + `syncBuiltinESMExports()`
 * to inject read/stat failures. After the migration this is uniformly a file-local `vi.mock("node:fs")`:
 * only these few cases need failure injection, and the boundaries forbid touching shared helpers / vitest.config.ts, so it stays self-contained here.
 */
const fsFaults = vi.hoisted(() => ({
	reads: [] as string[],
	beforeRead: null as ((path: string) => void) | null,
	afterRead: null as ((path: string) => void) | null,
	statFault: null as ((path: string) => "ENOENT" | "EACCES" | undefined) | null,
}));

vi.mock("node:fs", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs")>();
	const fsError = (code: string) => Object.assign(new Error(code), { code });
	const fdPaths = new Map<number, string>();
	return {
		...real,
		openSync: ((target: string, ...rest: unknown[]) => {
			const path = String(target);
			fsFaults.reads.push(path);
			fsFaults.beforeRead?.(path);
			const fd = (real.openSync as (...args: unknown[]) => unknown)(target, ...rest);
			if (typeof fd === "number") fdPaths.set(fd, path);
			return fd;
		}) as unknown as typeof real.openSync,
		closeSync: ((fd: number) => {
			fdPaths.delete(fd);
			return real.closeSync(fd);
		}) as unknown as typeof real.closeSync,
		readFileSync: ((target: string | number, ...rest: unknown[]) => {
			if (typeof target === "number") {
				const result = (real.readFileSync as (...args: unknown[]) => unknown)(target, ...rest);
				const path = fdPaths.get(target);
				if (path !== undefined) fsFaults.afterRead?.(path);
				return result;
			}
			const path = String(target);
			fsFaults.reads.push(path);
			fsFaults.beforeRead?.(path);
			const result = (real.readFileSync as (...args: unknown[]) => unknown)(target, ...rest);
			fsFaults.afterRead?.(path);
			return result;
		}) as unknown as typeof real.readFileSync,
		statSync: ((target: string, ...rest: unknown[]) => {
			const fault = fsFaults.statFault?.(String(target));
			if (fault !== undefined) throw fsError(fault);
			return (real.statSync as (...args: unknown[]) => unknown)(target, ...rest);
		}) as unknown as typeof real.statSync,
	};
});

const requireOne = <T>(value: T | undefined, what: string): T => {
	if (value === undefined) throw new Error(`expected to exist: ${what}`);
	return value;
};
const deferred = <T>() => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
};

/** `rackFor()` is async in the real implementation and `send()` is an instance method; this only pins the structure the case actually uses. */
type LooseRack = {
	listeners: Array<(name: string, event: unknown) => void>;
	send: (cmd: { type?: string; promptId?: string }) => Promise<{ queued?: boolean; pid?: number }>;
};
const rackFor = (pool: unknown, name: string): Promise<LooseRack> => (pool as { rackFor(n: string): Promise<LooseRack> }).rackFor(name);

/** Count `readFileSync` calls on one specific file during `body` (replacing the old global `countReads` patch). */
const countReads = async (target: string, body: () => void | Promise<void>): Promise<number> => {
	const count = () => fsFaults.reads.filter((one) => one === target).length;
	const before = count();
	await body();
	return count() - before;
};


// ---- H4 / M2 / M3: terminal states and the lifecycle ----
it("H4: the three report states — failed carries an error, unknown does not write done, only done counts as complete", async () => {
	const { renderReport } = runtimeModule;
	expect(typeof renderReport, "the runtime should export renderReport").toBe("function");
	const base = {
		taskId: "t1",
		member: "w1",
		task: "do a little work",
		startedAt: 1_000,
		finishedAt: 2_000,
		sessionFile: "/tmp/x.jsonl",
		selfEdits: 0,
	};
	const failed = renderReport({ ...base, reply: "", error: "boom", outcome: { status: "failed", text: "", error: "boom" } });
	expect(/- status: failed/.test(failed), "a failure must write status: failed").toBeTruthy();
	expect(/error: boom/.test(failed), "a failure should carry the error text").toBeTruthy();
	expect(!/- status: done/.test(failed), "a failure must not be written as done").toBeTruthy();
	expect(!/\(no text returned\)/.test(failed), "a failure must not fall back to the legacy \"no text returned = success\" path").toBeTruthy();

	const unknown = renderReport({ ...base, reply: "", outcome: { status: "unknown", text: "" } });
	expect(/- status: unknown/.test(unknown), "finishing without any text should record unknown").toBeTruthy();
	expect(!/- status: done/.test(unknown), "unknown must not be written as done").toBeTruthy();

	const done = renderReport({ ...base, reply: "all good", outcome: { status: "done", text: "all good" } });
	expect(/- status: done/.test(done), "only text counts as done").toBeTruthy();
	expect(/all good/.test(done), "done must carry the text").toBeTruthy();
});

it("H4: the host maps timeout / error / no text into three distinct outcomes (they are not collapsed into done)", async () => {
	const { RackPool: Pool } = hostModule;
	expect(typeof Pool, "the host should export RackPool").toBe("function");
// No real process started: verify runTask's decision logic directly (ensureMember and prompt replaced).
	const pool = Object.create(Pool.prototype);
	pool.ensureMember = async () => ({ name: "rack-1", send: async () => ({}) });
	pool.nextPromptId = () => "p1";
	pool.waiterRack = new Map();
	pool.promptWaiters = new Map();
	pool.memberRole = new Map();
// (1) timeout
	pool.waitPrompt = async () => ({ timedOut: true });
	let out = await pool.runTask("w1", "x");
	expect(out.status, `a timeout should be judged failed, got ${out.status}`).toBe("failed");
	expect(/no settle/.test(out.error ?? ""), "a timeout should state the reason").toBeTruthy();
// (2) rack error
	pool.waitPrompt = async () => ({ error: "model exploded" });
	out = await pool.runTask("w1", "x");
	expect(out.status === "failed" && out.error === "model exploded", "a rack error should be surfaced as-is").toBeTruthy();
// (3) finished but no body
	pool.waitPrompt = async () => ({ text: "   " });
	out = await pool.runTask("w1", "x");
	expect(out.status, `no text should be judged unknown, got ${out.status}`).toBe("unknown");
	expect(out.text, "unknown carries no text").toBe("");
// (4) it really produced a body
	pool.waitPrompt = async () => ({ text: "all done" });
	out = await pool.runTask("w1", "x");
	expect(out.status === "done" && out.text === "all done", "only text counts as done").toBeTruthy();
});

it("M3: a leftover running marker after a restart becomes interrupted and is no longer judged stuck", async () => {
	const { StatusTracker } = statusModule;
	const { paths } = freshProject("interrupt");
	const team0 = loadTeam(paths);
	hireMembers(team0, paths, [{ name: "w1", codename: "Yan", role: "worker", department: "repair" }]);
	saveTeam(paths, team0); // hireMembers only touches memory; persisting is the caller's job
// Fake a "running" left behind by a previous generation's process.
	setStatus(paths, { name: "w1", state: "running", lastEventAt: Date.now() - 600_000, runStartedAt: Date.now() - 600_000, currentTool: "bash" });
	const tracker = new StatusTracker(
		paths,
		{ ...DEFAULT_CONFIG, rackSize: 1, maxTeamSize: 30, growthApprovalThreshold: 0.3, absoluteApprovalThreshold: 8, stallTimeoutMs: 60_000, bossDelivery: "steer" },
		() => {},
		() => {},
	);
	tracker.hydrate();
	const state = tracker.all().find((s) => s.name === "w1");
	expect(state?.state, `the leftover running marker should become interrupted, got ${state?.state}`).toBe("interrupted");
	expect((getStatus(paths, "w1")?.state ?? ""), "the corrected state should be written back to disk").toBe("interrupted");
// Run tick once more: an interrupted member must not be judged stuck (M3's acceptance point).
	const stuck = tracker.tick(Date.now() + 10_000_000);
	expect(stuck.length, `interrupted must not be reported as stuck, got ${stuck.map((s) => s.name).join(",")}`).toBe(0);
});

it("stuck: a request still open on a slow network is not stuck, only silence after the request ends is", () => {
	const { paths } = freshProject("stall-stream");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Yan", role: "worker", department: "repair" }]);
	saveTeam(paths, team);
	const warnings: unknown[] = [];
	const tracker = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, (status) => warnings.push(status));
	tracker.begin("w1", "t-slow");
	tracker.observe("w1", { kind: "request_start" });
	const start = requireOne(tracker.get("w1"), "w1").lastEventAt;
// A model request is still open (just sent, no first packet yet): exceeding the silence threshold still does not count as stuck.
	let stuck = tracker.tick(start + DEFAULT_CONFIG.stallTimeoutMs + 1);
	expect(stuck.length === 0 && warnings.length === 0, "an open request must not be reported as stuck").toBeTruthy();
	expect(requireOne(tracker.get("w1"), "w1").state, "with the request open the state should still be running").toBe("running");
	tracker.observe("w1", { kind: "text_delta", text: "let me think." });
// Only real silence after the request ends is handed to the silence clock.
	tracker.observe("w1", { kind: "request_end" });
	const done = requireOne(tracker.get("w1"), "w1").lastEventAt;
	stuck = tracker.tick(done + DEFAULT_CONFIG.stallTimeoutMs + 1);
	expect(stuck.length === 1 && warnings.length === 1, "silence after the request ends should be judged stuck and warned about").toBeTruthy();
	expect(requireOne(tracker.get("w1"), "w1").state, "after being judged stuck the state should be stuck").toBe("stuck");
});

it("tracker: a background session shows as working until the whole session settles", () => {
	const { paths } = freshProject("background-running");
	const tracker = new statusModule.StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	tracker.begin("w1", "t-previous");
	tracker.finish("w1");
	tracker.observe("w1", { kind: "agent_start" });
	expect(requireOne(tracker.get("w1"), "w1").state, "a background session started without a task id should also show as running").toBe("running");
	tracker.observe("w1", { kind: "text_delta", text: "receipt received" });
	tracker.observe("w1", { kind: "agent_end" });
	tracker.observe("w1", { kind: "settled", id: "earlier-prompt" });
	tracker.finish("w1");
	expect(requireOne(tracker.get("w1"), "w1").state, "one task ending must not override a session that is still running").toBe("running");
	tracker.observe("w1", { kind: "settled" });
	expect(requireOne(tracker.get("w1"), "w1").state, "only after the whole session settles does it show idle").toBe("idle");
});

it("M2: clear cancels running and queued tasks and waits for the rack to exit before cleaning up", async () => {
	const { paths, dir } = freshProject("clear-running");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Yan", role: "worker", department: "repair" }]);
	saveTeam(paths, team);
	const receipts: string[] = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: (text) => {
			receipts.push(text);
		} });
	const lateReply = deferred<void>();
	const allowExit = deferred<void>();
	const launch = deferred<AbortSignal | undefined>();
	const tasks: Array<Promise<unknown>> = [];
	let clear: Promise<unknown> | undefined;
	let launches = 0;
	let stopping = false;
	const closeRacks = runtime.pool.shutdownAndWait?.bind(runtime.pool);
	runtime.pool.shutdownAndWait = async () => {
		stopping = true;
		await allowExit.promise;
		await closeRacks?.();
	};
	runtime.pool.runTask = async (_name, _text, _timeout, signal) => {
		launches += 1;
		launch.resolve(signal);
		await lateReply.promise;
		return { status: "done", text: "late reply" };
	};
	try {
		runtime.start();
		const rack = await runtime.pool.ensureMember("w1");
		const { pid } = await rack.send({ type: "hello" });
		tasks.push(runtime.executeTask("t-running", "w1", "slow job", __load1.reportFile(paths, "t-running", "w1")));
		const signal = requireOne(await launch.promise, "abort signal");
		tasks.push(runtime.executeTask("t-queued", "w1", "queued job", __load1.reportFile(paths, "t-queued", "w1")));
		clear = runStewardCommand("team clear", {
			runtime,
			ctx: { cwd: dir, ui: { notify() {}, confirm: async () => true } },
			resetAll() {},
		} as unknown as StewardCommandDeps);
		await new Promise((resolve) => setImmediate(resolve));
		expect(stopping && signal.aborted && runtime.isClosing, "clear should cancel tasks immediately and start stopping the rack").toBeTruthy();
		expect(existsSync(paths.root), "while the rack has not exited the state directory must be kept").toBeTruthy();
		let refused = false;
		try {
			await runtime.talk("w1", "no more dispatch after the gate closes");
		} catch (error) {
			refused = /is clearing/.test((error as Error).message);
		}
		expect(refused, "no new work is accepted during cleanup").toBeTruthy();
		allowExit.resolve();
		await clear;
		expect(!existsSync(paths.root), "the state should be removed once the rack exits").toBeTruthy();
		let exited = false;
		try { process.kill(Number(pid), 0); } catch (error) { exited = (error as { code?: string }).code === "ESRCH"; }
		expect(exited, "when clear returns the real rack must already have exited").toBeTruthy();
		lateReply.resolve();
		await Promise.all(tasks);
		expect(launches === 1 && receipts.length === 0 && !existsSync(paths.root), "queued tasks and late replies must neither rebuild the directory nor deliver a receipt").toBeTruthy();
	} finally {
		allowExit.resolve();
		lateReply.resolve();
		await Promise.allSettled([...tasks, clear]);
		runtime.stop();
	}
});

/**
 * State semantics: a failure is "this round's business", dead means "this person is gone now".
 *
 * Both guard the same user-visible symptom: after repeated report-edit timeouts the panel keeps a red x,
 * work can no longer be dispatched (canTakeUserInput rejects dead) and a restart does not clear it either
 * (hydrate only rewrites running/stuck/waiting).
 */
it("state: after a failed round the member returns to idle (not dead) and the failure reason stays in the note", async () => {
	const { StewardRuntime: Runtime } = runtimeModule;
	const { paths, dir } = freshProject("fail-idle");
	const team0 = loadTeam(paths);
	hireMembers(team0, paths, [{ name: "w1", codename: "Yan", role: "worker", department: "repair" }]);
	saveTeam(paths, team0);
	const runtime = new Runtime({ cwd: dir, deliverToBoss: () => {} });
// Timeouts and rack errors both take this path: runTask returns failed instead of throwing.
	runtime.pool.runTask = async () => ({ status: "failed", text: "", error: "no settle within 900s" });
// On the production path begin() is called by talk()/insert(); calling executeTask directly here means opening the round first.
	runtime.tracker.begin("w1", "t-fail");
	await runtime.executeTask("t-fail", "w1", "slow job", __load1.reportFile(paths, "t-fail", "w1"));
	const state = runtime.tracker.get("w1");
	expect(state?.state, `after a failure the member should return to idle, got ${state?.state}`).toBe("idle");
	expect(/last task failed: no settle within 900s/.test(state?.note ?? ""), `the failure reason should land in the note, got ${state?.note}`).toBeTruthy();
// A member that failed once can still take work (previously dead bounced the user's words back to boss).
	runtime.focusOn("w1");
	expect(runtime.canTakeUserInput(), "a member that failed once should still accept work (only dead should be refused)").toBeTruthy();

	const diagnostic = "raw diagnostic from the rack";
	runtime.pool.runTask = async () => ({ status: "failed", text: "", error: diagnostic });
	await runtime.executeTask("t-other-fail", "w1", "another task", __load1.reportFile(paths, "t-other-fail", "w1"));
	expect(!getStatus(paths, "w1")?.note?.includes(diagnostic), "the raw error text must not be written into the state file").toBeTruthy();
	expect(!runtime.tracker.get("w1")?.note?.includes(diagnostic), "the panel state should keep only a safe failure summary").toBeTruthy();
	expect(readFileSync(__load1.reportFile(paths, "t-other-fail", "w1"), "utf8").includes(diagnostic), "the report still keeps the diagnostic detail").toBeTruthy();
	const legacyStatus = { ...runtime.tracker.get("w1"), note: diagnostic };
	expect(!buildStewardState({ team: team0, statuses: [legacyStatus as unknown as MemberStatus] })?.state.includes(diagnostic), "the raw text of a legacy state must not enter the boss state block either").toBeTruthy();
	runtime.stop();
});

it("state: a leftover dead marker after a restart becomes interrupted and does not hang as × forever", async () => {
	const { StatusTracker } = statusModule;
	const { paths } = freshProject("dead-hydrate");
	const team0 = loadTeam(paths);
	hireMembers(team0, paths, [{ name: "w1", codename: "Yan", role: "worker", department: "repair" }]);
	saveTeam(paths, team0);
// Fake the x left behind when a previous generation's process died.
	setStatus(paths, { name: "w1", state: "dead", lastEventAt: Date.now() - 600_000, note: "rack rack-1 exited (code=null, signal=SIGKILL)" });
	const tracker = new StatusTracker(
		paths,
		{ ...DEFAULT_CONFIG, rackSize: 1, maxTeamSize: 30, growthApprovalThreshold: 0.3, absoluteApprovalThreshold: 8, stallTimeoutMs: 60_000, bossDelivery: "steer" },
		() => {},
		() => {},
	);
	tracker.hydrate();
	const state = tracker.all().find((s) => s.name === "w1");
	expect(state?.state, `the leftover dead marker should become interrupted, got ${state?.state}`).toBe("interrupted");
	expect((getStatus(paths, "w1")?.state ?? ""), "the corrected state should be written back to disk").toBe("interrupted");
});

it("timeout renewal: a member that keeps producing events refreshes the inactivity timer and is not killed for exceeding taskTimeoutMs", async () => {
	const { RackPool } = hostModule;
	const { dir } = freshProject("timeout-renew");
	const pool = new RackPool({ cwd: dir, rackSize: 4 } as unknown as hostModule.HostOptions);
	const rack = await rackFor(pool, "w1");
	const emit = (event: unknown) => {
		for (const listener of rack.listeners) listener("w1", event);
	};
	let lastPromptId = "";
	pool.ensureMember = async () => rack as unknown as Awaited<ReturnType<typeof pool.ensureMember>>;
	rack.send = async (cmd) => {
		if (cmd.type === "prompt") lastPromptId = String(cmd.promptId ?? "");
		return { queued: true };
	};
	try {
		const task = pool.runTask("w1", "long task", 120);
		for (const event of [
			{ kind: "agent_start" },
			{ kind: "text_delta", text: "thinking" },
			{ kind: "tool_start", tool: "bash" },
			{ kind: "tool_end", tool: "bash", isError: false },
			{ kind: "text_delta", text: "wrapping up" },
		]) {
			await new Promise((resolve) => setTimeout(resolve, 45));
			emit(event);
		}
// Running for ~225ms cumulatively, clearly above the 120ms single-idle threshold, but continuous activity means no timeout.
		emit({ kind: "settled", id: lastPromptId, text: "the long task finished successfully" });
		const outcome = await task;
		expect(outcome.status === "done" && outcome.text === "the long task finished successfully", `continuous activity must not be killed: ${JSON.stringify(outcome)}`).toBeTruthy();
	} finally {
		pool.shutdown();
	}
});

it("timeout fallback: inactivity or exceeding maxTaskDurationMs fails the task and actively aborts the background session; taskTimeoutMs=0 disables the idle timeout", async () => {
	const { RackPool } = hostModule;
	const { safeStatusNote } = statusModule;
	
	const { pickConfig } = __load0;
	const { dir } = freshProject("timeout-abort");
	const pool = new RackPool({ cwd: dir, rackSize: 4 } as unknown as hostModule.HostOptions);
	const rack = await rackFor(pool, "w1");
	const emit = (event: unknown) => {
		for (const listener of rack.listeners) listener("w1", event);
	};
	const aborted: string[] = [];
	let lastPromptId = "";
	pool.ensureMember = async () => rack as unknown as Awaited<ReturnType<typeof pool.ensureMember>>;
	pool.abort = async (name) => { aborted.push(name); };
	rack.send = async (cmd) => {
		if (cmd.type === "prompt") lastPromptId = String(cmd.promptId ?? "");
		return { queued: true };
	};
	try {
// 1. Truly no activity beyond the idle threshold -> judge an idle timeout and abort the background session proactively.
		const idleOut = await pool.runTask("w1", "stuck task", 70);
		expect(idleOut.status === "failed" && /no settle \(idle /.test(idleOut.error ?? ""), `an idle timeout should be reported: ${JSON.stringify(idleOut)}`).toBeTruthy();
		expect(aborted.length === 1 && aborted[0] === "w1", `a timeout must actively abort the background session: ${JSON.stringify(aborted)}`).toBeTruthy();

// 2. Continuous activity but past the maxTaskDurationMs hard cap -> judge a max-duration timeout and abort.
		const cappedTask = pool.runTask("w1", "endless loop task", 120, undefined, 150);
		const ticker = setInterval(() => emit({ kind: "text_delta", text: "loop" }), 35);
		let cappedOut;
		try {
			cappedOut = await cappedTask;
		} finally {
			clearInterval(ticker);
		}
		expect(cappedOut.status === "failed" && /no settle \(max duration /.test(cappedOut.error ?? ""), `the total duration cap should trigger: ${JSON.stringify(cappedOut)}`).toBeTruthy();
		expect(aborted.length, "exceeding the total duration cap should also abort the background session").toBe(2);

// 3. taskTimeoutMs=0 disables the idle timeout; config parsing also accepts 0 together with maxTaskDurationMs.
		const cfg = pickConfig({ taskTimeoutMs: 0, maxTaskDurationMs: 3_600_000 }, "config.json");
		expect(cfg.taskTimeoutMs === 0 && cfg.maxTaskDurationMs === 3_600_000, `the config should support 0 and maxTaskDurationMs: ${JSON.stringify(cfg)}`).toBeTruthy();
		const quietTask = pool.runTask("w1", "idle timeout disabled", 0);
		await new Promise((resolve) => setTimeout(resolve, 90));
		emit({ kind: "settled", id: lastPromptId, text: "slow but finished" });
		const quietOut = await quietTask;
		expect(quietOut.status === "done" && quietOut.text === "slow but finished", `taskTimeoutMs=0 must not trigger an idle timeout: ${JSON.stringify(quietOut)}`).toBeTruthy();

// 4. safeStatusNote lets both the new and old timeout summaries through.
		expect(safeStatusNote("last task failed: no settle (idle 900s)"), "an idle timeout summary should be allowed").toBe("last task failed: no settle (idle 900s)");
		expect(safeStatusNote("last task failed: no settle (max duration 3600s)"), "a total duration cap summary should be allowed").toBe("last task failed: no settle (max duration 3600s)");
		expect(safeStatusNote("last task failed: no settle within 900s"), "the legacy summary format should be accepted").toBe("last task failed: no settle within 900s");
	} finally {
		pool.shutdown();
	}
});

it("timeout scene: the stuck tool and redacted command are captured before abort, attached automatically to the failure receipt, the report and the next dispatch, and consumed only once per generation", async () => {
	const { RackPool, formatTimeoutDiagnostic, redactCommandSecrets } = hostModule;
	

// 1) Secret redaction keeps test paths and ordinary env vars while masking sensitive tokens, passwords and credentials.
	const redacted = redactCommandSecrets(
		"export API_TOKEN=sk-secret-999 PASSWORD='abc 123' STEWARD_UNIT_BUILD=/tmp/b26 && curl -H 'Authorization: Bearer eyJhbGci1234' https://alice:pass99@example.com/api && node scripts/unit.mjs worktree",
	);
	expect(!redacted.includes("sk-secret-999") && !redacted.includes("abc 123") && !redacted.includes("eyJhbGci1234") && !redacted.includes("pass99"), `keys/passwords/tokens must be redacted: ${redacted}`).toBeTruthy();
	expect(redacted.includes("STEWARD_UNIT_BUILD=/tmp/b26") && redacted.includes("node scripts/unit.mjs worktree"), `ordinary paths and test env vars should be kept: ${redacted}`).toBeTruthy();

// 2) RackPool snapshots the executing tool and command summary before abort() clears the state (stripping the worktree pnpm env prefix).
	const { dir: poolDir } = freshProject("timeout-diag-pool");
	const pool = new RackPool({ cwd: poolDir, rackSize: 4 } as unknown as hostModule.HostOptions);
	const rack = await rackFor(pool, "w1");
	const emit = (event: unknown) => {
		for (const listener of rack.listeners) listener("w1", event);
	};
	pool.ensureMember = async () => rack as unknown as Awaited<ReturnType<typeof pool.ensureMember>>;
	pool.abort = async () => {
// Simulate a real abort firing tool_end + settled immediately, clearing the running state.
		emit({ kind: "tool_end", tool: "bash" });
		emit({ kind: "settled", id: "aborted", text: "" });
	};
	rack.send = async () => ({ queued: true });
	try {
		const stuckCmd =
			"export pnpm_config_verify_deps_before_run=false\n" +
			"export PATH='/repo/.pi/steward/worktrees/t-1/node_modules/.bin':\"$PATH\"\n" +
			"export TOKEN=sk-secret-888 && cd /repo/.pi/steward/worktrees/t-1 && STEWARD_UNIT_BUILD=/tmp/b26 node scripts/unit.mjs worktree --skip-build 2>&1 | tail -30";
		const p1 = pool.runTask("w1", "run the unit tests", 80);
		setTimeout(() => emit({ kind: "tool_start", tool: "bash", args: { command: stuckCmd } }), 15);
		const out1 = await p1;
		expect(out1.status === "failed" && /no settle \(idle /.test(out1.error ?? ""), `an idle timeout should be reported: ${JSON.stringify(out1)}`).toBeTruthy();
		expect(out1.timeoutContext?.toolName === "bash" && out1.timeoutContext.toolActive === true, `the running tool should be captured before the timeout: ${JSON.stringify(out1.timeoutContext)}`).toBeTruthy();
		const summary1 = requireOne(out1.timeoutContext, "out1.timeoutContext").toolSummary ?? "";
		expect(summary1.includes("node scripts/unit.mjs worktree --skip-build") &&
				!summary1.includes("sk-secret-888") &&
				!summary1.includes("pnpm_config_verify_deps_before_run") &&
				!summary1.includes("export PATH=") &&
				summary1.includes("[REDACTED]"), `the command summary should keep the real command, strip the injected prefix and mask the key: ${summary1}`).toBeTruthy();
		const line1 = formatTimeoutDiagnostic(requireOne(out1.timeoutContext, "out1.timeoutContext"));
		expect(line1.includes("Timeout scene: stuck in bash:") && line1.includes("do not rerun the same command unchanged"), `the running-tool diagnostic wording does not match: ${line1}`).toBeTruthy();

// Idle timeout only after the tool ended: toolActive must be false and the note mentions the last executed tool.
		const p2 = pool.runTask("w1", "hangs after the tool", 80);
		setTimeout(() => {
			emit({ kind: "tool_start", tool: "read", args: { path: "src/workflow/worktree.ts" } });
			emit({ kind: "tool_end", tool: "read" });
		}, 10);
		const out2 = await p2;
		expect(out2.timeoutContext?.toolActive === false && out2.timeoutContext.toolName === "read", `a timeout after the tool ended should mark toolActive=false: ${JSON.stringify(out2.timeoutContext)}`).toBeTruthy();
		expect(formatTimeoutDiagnostic(requireOne(out2.timeoutContext, "out2.timeoutContext")).includes("Timeout scene: last executed tool was read: src/workflow/worktree.ts"), "the hang-after-tool wording does not match").toBeTruthy();

// Timeout without ever calling a tool: state explicitly that no tool was executing.
		const out3 = await pool.runTask("w1", "pure wait timeout", 60);
		expect(out3.timeoutContext && out3.timeoutContext.toolName === undefined, `a timeout without a tool must not fabricate a tool name: ${JSON.stringify(out3.timeoutContext)}`).toBeTruthy();
		expect(formatTimeoutDiagnostic(requireOne(out3.timeoutContext, "out3.timeoutContext")).includes("Timeout scene: no tool was running"), "the no-tool wording does not match").toBeTruthy();
	} finally {
		pool.shutdown();
	}

// 3) StewardRuntime end to end: failure receipts, reports and the next-round resume hints all carry the timeout scene, consumed once and never leaking across generations.
	const { dir } = freshProject("timeout-diag-rt");
	const delivered: string[] = [];
	const capturedPrompts: string[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: (text) => { delivered.push(text); },
	});
	try {
		await hireApproved(runtime, [{ name: "w1", codename: "Rex", role: "worker" }]);
		runtime.syncMemberContext = async () => {};
		let runSeq = 0;
		runtime.pool.runTask = async (_name, prompt) => {
			runSeq += 1;
			capturedPrompts.push(prompt);
			if (runSeq === 1 || runSeq === 4) {
				return {
					status: "failed",
					text: "",
					error: "no settle (idle 900s)",
					timeoutContext: {
						kind: "idle",
						elapsedSeconds: 900,
						toolName: "bash",
						toolSummary: "bash: STEWARD_UNIT_BUILD=/tmp/b26 node scripts/unit.mjs worktree --skip-build",
						toolActive: true,
						toolRunningSeconds: 900,
					},
				};
			}
			return { status: "done", text: `round ${runSeq} finished` };
		};

// First order times out: both the receipt and the report carry the stuck-command scene, and status.json still honours M13 (no bare commands).
		const t1 = await runtime.createTask("w1", "close out R-24/25");
		expect(t1.taskId, `dispatch 1 should succeed: ${JSON.stringify(t1)}`).toBeTruthy();
		await runtime.settlePending();
		const receipt1 = delivered.find((msg) => msg.includes(t1.taskId)) ?? "";
		expect(receipt1.includes(`[task ${t1.taskId} failed] no settle (idle 900s)`) &&
				receipt1.includes("Timeout scene: stuck in bash: STEWARD_UNIT_BUILD=/tmp/b26 node scripts/unit.mjs worktree --skip-build"), `the failure receipt must carry the timeout scene: ${receipt1}`).toBeTruthy();
		const report1 = readFileSync(t1.reportPath, "utf8");
		expect(report1.includes("error: no settle (idle 900s)") &&
				report1.includes("Timeout scene: stuck in bash: STEWARD_UNIT_BUILD=/tmp/b26 node scripts/unit.mjs worktree --skip-build"), `the task report must record the timeout scene: ${report1}`).toBeTruthy();
		const diskStatus = getStatus(runtime.paths, "w1");
		expect(diskStatus?.note === "last task failed: no settle (idle 900s)" && !diskStatus.currentTool, `the persisted status.json must still follow M13 redaction: ${JSON.stringify(diskStatus)}`).toBeTruthy();

// The second order resumes on the same member: the prompt automatically carries the previous timeout scene, preventing the same deadlocking command from being rerun blindly.
		const t2 = await runtime.createTask("w1", "close out the previous round's WIP");
		expect(t2.taskId, `dispatch 2 should succeed: ${JSON.stringify(t2)}`).toBeTruthy();
		await runtime.settlePending();
		expect(capturedPrompts[1]?.includes("[Previous-round timeout]") &&
				capturedPrompts[1]?.includes(t1.taskId) &&
				capturedPrompts[1]?.includes("node scripts/unit.mjs worktree --skip-build"), `continuing with dispatch 2 must automatically attach the previous round's timeout scene: ${capturedPrompts[1]}`).toBeTruthy();

// Third order (the previous one completed normally): the timeout reminder is consumed once and no longer pollutes later rounds.
		const t3 = await runtime.createTask("w1", "normal new task");
		expect(t3.taskId, `dispatch 3 should succeed: ${JSON.stringify(t3)}`).toBeTruthy();
		await runtime.settlePending();
		expect(!capturedPrompts[2]?.includes("[Previous-round timeout]"), `the timeout scene must not be injected again after being consumed once: ${capturedPrompts[2]}`).toBeTruthy();

// A fourth timeout, then the generation advances (simulating fire + rehire with generation+1): the newcomer must not inherit the old generation's timeout scene.
		const t4 = await runtime.createTask("w1", "timeout again");
		expect(t4.taskId, `dispatch 4 should succeed: ${JSON.stringify(t4)}`).toBeTruthy();
		await runtime.settlePending();
		requireOne(runtime.team.members.w1, "members.w1").generation = (requireOne(runtime.team.members.w1, "members.w1").generation ?? 1) + 1;
		saveTeam(runtime.paths, runtime.team);
		const t5 = await runtime.createTask("w1", "first dispatch of the new generation");
		expect(t5.taskId, `dispatch 5 should succeed: ${JSON.stringify(t5)}`).toBeTruthy();
		await runtime.settlePending();
		expect(!capturedPrompts[4]?.includes("[Previous-round timeout]"), `a new-generation member must not inherit the old generation's timeout scene: ${capturedPrompts[4]}`).toBeTruthy();
	} finally {
		await runtime.stop();
	}
});

/**
 * Members enrolled mid-session do **not** enter the local status table, and repeated panel renders must not re-read the status file.
 *
 * Symptom: `hydrate()` only runs once in `start()`, and `fire()` goes through `drop()` which removes the entry entirely, so a member
 * hired/recalled/written into the roster by another foreground mid-session has no in-memory entry -> `get()` falls back to `getStatus()`
 * every frame, reading `status/<name>.json` (measured: 100 renders right after `hire()` in this process meant 100 disk reads).
 *
 * Fix: the `get()` fallback branch reads a **remote display snapshot** invalidated by the status file's signature, kept strictly apart
 * from the local `states` (never enters the table, never ticks, never persists), leaving `markAlive()`/`ensureIdle()` semantics untouched.
 * This drives the **real entry points** (`start()` -> `hire()`/external roster write -> `lines()`/panel `render()`), counts reads of that
 * member's status file, and checks the boundary between the display snapshot and the local lifecycle.
 */
it("state: an idle member hired inside this session does not enter the local table, and repeated panel rendering no longer reads the status file", async () => {
	const { paths, dir } = freshProject("hire-status-cache");
// One member is in office before startup: `hydrate()` builds his entry, serving as the control group.
	const seeded = loadTeam(paths);
	hireMembers(seeded, paths, [{ name: "old", codename: "Owen", role: "worker", department: "review" }]);
	saveTeam(paths, seeded);

	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const { statusFile } = __load1;
	const { StewardPanel } = uiModule;
	const theme = { fg: (_c: string, text: string) => text, bold: (text: string) => text };

	try {
		runtime.start();
		const hired = await hireApproved(runtime, [{ name: "fresh", codename: "Kai", role: "worker", department: "review" }]);
		expect(hired.ok, `hiring should succeed: ${JSON.stringify(hired)}`).toBeTruthy();
// Enrolling in this process does not change `markAlive()`'s existing semantics (it only acts when an entry exists); here it only proves reads are stopped by the cache.
		expect(!runtime.tracker.all().some((s) => s.name === "fresh"), "hiring must not fabricate a local entry (markAlive semantics are preserved)").toBeTruthy();

		const freshFile = statusFile(runtime.paths, "fresh");
		const oldFile = statusFile(runtime.paths, "old");
// Take one snapshot on the first frame (afterwards invalidation follows the file signature, with no re-reads).
		runtime.lines();
		const freshHits = await countReads(freshFile, () => {
// The panel hangs off the per-frame render chain: `lines()` plus the real panel `render()` for 50 frames each.
			const panel = new StewardPanel(runtime, theme as unknown as ConstructorParameters<typeof StewardPanel>[1], () => false, () => "zh");
			for (let i = 0; i < 50; i += 1) {
				runtime.lines();
				panel.render(120);
			}
		});
		const oldHits = await countReads(oldFile, () => {
			for (let i = 0; i < 50; i += 1) runtime.lines();
		});
		expect(freshHits, `rendering 100 frames for the newly hired member must not read the state file, got ${freshHits} reads: ${freshFile}`).toBe(0);
		expect(oldHits, `members that existed before startup must likewise not be re-read, got ${oldHits} reads: ${oldFile}`).toBe(0);
// `markAlive()` keeps its semantics: enrolling in this process writes no status file (no entry means nothing is persisted),
// but the "file does not exist yet" case must be cached too, or every frame costs an empty read.
		expect(!existsSync(freshFile), "original semantics preserved: hiring in this process does not fabricate a file on disk").toBeTruthy();
		const row = runtime.lines().find((r) => r.name === "fresh");
		expect(row?.state, `the panel row should be idle, got ${JSON.stringify(row)}`).toBe("idle");
		expect(runtime.lines().find((r) => r.name === "fresh")?.codename, "the panel row must come from the current roster").toBe("Kai");

// ---- Rehire generation: after a recall, generation 2 of the same name must still enter the table immediately and not inherit traces of the previous generation ----
		const fired = await runtime.fire(["fresh"]);
		expect(fired.ok, `suspension should succeed: ${JSON.stringify(fired)}`).toBeTruthy();
		const rehired = await hireApproved(runtime, [{ name: "fresh", codename: "Kai", role: "worker", department: "review" }]);
		expect(rehired.ok, `the rehire should succeed: ${JSON.stringify(rehired)}`).toBeTruthy();
		expect((runtime.team.members.fresh?.generation ?? 0), "the rehire should be generation 2").toBe(2);
		const rehiredRow = runtime.lines().find((r) => r.name === "fresh");
		expect(rehiredRow?.state, `a rehired member should enter the table immediately and show idle, got ${JSON.stringify(rehiredRow)}`).toBe("idle");

// ---- Another foreground is running him: the on-disk running state must not be rewritten as idle by us ----
		setStatus(runtime.paths, { name: "fresh", state: "running", lastEventAt: Date.now(), runStartedAt: Date.now(), currentTool: "bash" }, 2);
		runtime.tracker.drop("fresh");
		runtime.tracker.markAlive("fresh");
		const adopted = runtime.lines().find((r) => r.name === "fresh");
		expect(adopted?.state, `a live running state on disk must not be rewritten to idle, got ${JSON.stringify(adopted)}`).toBe("running");
		expect(adopted?.currentTool, `a state read from disk must still be redacted (no currentTool), got ${JSON.stringify(adopted)}`).toBe(undefined);

// ---- Another foreground enrolls him mid-session: it only changes disk, never this process's memory ----
		const external = loadTeam(runtime.paths);
		hireMembers(external, runtime.paths, [{ name: "outside", codename: "Quinn", role: "worker", department: "review" }]);
		saveTeam(runtime.paths, external);
		runtime.lines();
		const outsideFile = statusFile(runtime.paths, "outside");
		const outsideHits = await countReads(outsideFile, () => {
			for (let i = 0; i < 50; i += 1) runtime.lines();
		});
		expect(outsideHits, `after the first frame an externally hired member must not be re-read, got ${outsideHits} reads: ${outsideFile}`).toBe(0);
		expect(runtime.lines().find((r) => r.name === "outside")?.codename, "an externally hired member must appear in the panel rows").toBe("Quinn");
// A display cache must not enter the local status table: once it does, tick treats it as work this process is running.
		expect(!runtime.tracker.all().some((s) => s.name === "outside"), "the remote display snapshot must not mix into the local state table").toBeTruthy();

// ---- Regression 1: an external member is idle first, then turns running on disk, and the panel must follow ----
		setStatus(runtime.paths, { name: "outside", state: "running", lastEventAt: Date.now(), runStartedAt: Date.now(), currentTool: "bash" });
		const busy = runtime.tracker.get("outside");
		expect(busy?.state, `after the state file turns running the panel must show running, got ${JSON.stringify(busy)}`).toBe("running");
		expect(busy?.currentTool, "the remote display snapshot must still be redacted (no raw currentTool)").toBe(undefined);
		expect(busy?.currentToolName, "the remote display snapshot must not carry tool argument detail").toBe(undefined);

// ---- Regression 2: an external snapshot is stale and the other side has resumed; tick must not raise a false alarm nor write stuck into shared state ----
		const staleAt = Date.now() - 600_000;
		const stale = { name: "outside", state: "running", lastEventAt: staleAt, runStartedAt: staleAt - 100_000 };
		setStatus(runtime.paths, stale as unknown as MemberStatus);
		const viewed = runtime.tracker.get("outside");
		expect(viewed?.state, "precondition: even a slightly stale snapshot should display as running").toBe("running");
// The panel must see the **new** snapshot in the file first: a display cache short-circuited by the local table would stay on the previous one.
		expect(viewed?.lastEventAt, `the panel must keep up with new state file content, got ${viewed?.lastEventAt}`).toBe(staleAt);
		const stuck = runtime.tracker.tick(Date.now());
		expect(!stuck.some((one) => one.name === "outside"), `a remote snapshot must not be judged stuck, got ${JSON.stringify(stuck)}`).toBeTruthy();
		const onDisk = getStatus(runtime.paths, "outside");
		expect(onDisk?.state, `the remote display cache must not write back to the shared state, got ${JSON.stringify(onDisk)}`).toBe("running");
		expect(onDisk?.lastEventAt, `the remote display cache must not touch the shared state timestamp, got ${onDisk?.lastEventAt}`).toBe(stale.lastEventAt);

// ---- Regression 3: a transient read failure must not pin this process into "invisible" forever ----
// Signing on ino/mtime/size alone means one failed read is reused indefinitely: the file did not change and the content is fine,
// yet the panel never sees the person again. This targets "read failure under an unchanged signature" directly: first make the read throw, then let it recover.
		const failReads = (on: boolean) => {
			fsFaults.beforeRead = on
				? (path) => {
						if (path === outsideFile) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
					}
				: null;
		};
// Drop the existing snapshot to simulate "the first read of this file at this moment".
		runtime.tracker.drop("outside");
		try {
			failReads(true);
// Neither the file nor the signature changed; only this read fails: it must fall back to no entry and not throw.
			expect(runtime.tracker.get("outside"), "when the state file cannot be read it should fall back to no entry instead of throwing").toBe(undefined);
		} finally {
			failReads(false);
		}
// Signature unchanged (inode/mtime/size all untouched) and reads recovered: running must be read again immediately.
		expect(runtime.tracker.get("outside")?.state, `after reads recover running must show again, got ${JSON.stringify(runtime.tracker.get("outside"))}`).toBe("running");
// Permission-bit changes are the same fault shape (only mode changes, inode/mtime/size do not):
// with a running snapshot already held and mode missing from the signature, it keeps being treated as "unchanged" and displayed.
		if (typeof process.getuid !== "function" || process.getuid() !== 0) {
			chmodSync(outsideFile, 0o000);
			try {
				expect(runtime.tracker.get("outside"), "when permission is withdrawn the stale snapshot must stop being displayed").toBe(undefined);
			} finally {
				chmodSync(outsideFile, 0o600);
			}
			expect(runtime.tracker.get("outside")?.state, "after permission is restored running must be read again").toBe("running");
		}

// ---- Regression 4: stat sees ENOENT first and another foreground then publishes content (read succeeds) — that must not poison the negative cache ----
// Interleaving detail: at this moment stat reports "file absent" while `getStatus()` does read running.
// Recording that running under the `missing` key means the signature stays missing after the file is really deleted,
// so the panel would forever show a running member that no longer exists.
		{
// Prepare the file and its content first, then install the stat fake covering only this `get()`.
			rmSync(outsideFile);
			setStatus(runtime.paths, { name: "outside", state: "running", lastEventAt: Date.now(), runStartedAt: Date.now() });
			runtime.tracker.drop("outside");
			let statMisses = 1;
			fsFaults.statFault = (path) => {
				if (path === outsideFile && statMisses > 0) {
					statMisses -= 1;
					return "ENOENT";
				}
				return undefined;
			};
			try {
// The file really exists and its content is running: one ENOENT must not make the person disappear.
				expect(runtime.tracker.get("outside")?.state, "when stat reports ENOENT but content is readable it must display normally").toBe("running");
			} finally {
				fsFaults.statFault = null;
			}
		}
// ---- Regression 5: a non-ENOENT stat error (e.g. EACCES) must not be cached as "file does not exist" ----
// One transient stat failure must not pin a member as invisible: the file is still there and must reappear once permissions recover.
		setStatus(runtime.paths, { name: "outside", state: "running", lastEventAt: Date.now(), runStartedAt: Date.now() });
		runtime.tracker.drop("outside");
		{
			fsFaults.statFault = (path) => (path === outsideFile ? "EACCES" : undefined);
			try {
// The content itself reads fine: display as usual, but "signature untrustworthy" must not be cached into any lasting verdict.
				expect(runtime.tracker.get("outside")?.state, "when stat reports EACCES but content is readable running must still show").toBe("running");
				const hits = await countReads(outsideFile, () => {
					for (let i = 0; i < 5; i += 1) runtime.lines();
				});
				expect(hits, `a stat fault must not be cached as a lasting verdict, got ${hits} reads`).toBeGreaterThanOrEqual(1);
			} finally {
				fsFaults.statFault = null;
			}
		}
		expect(runtime.tracker.get("outside")?.state, "after the stat fault recovers running must be read again").toBe("running");

// ---- Regression 6: after reading old-inode content, an atomic replacement to a new inode lands before the post-read stat ----
// The publish order is A (pre-read stat) -> read returns A's content -> B lands atomically -> post-read stat sees B.
// Checking only "the file still exists after the read" records A's content under B's key, and since B never changes again A's stale content is shown forever.
		{
			setStatus(runtime.paths, { name: "outside", state: "idle", lastEventAt: Date.now() });
			runtime.tracker.drop("outside");
			let replaced = false;
			fsFaults.afterRead = (path) => {
				if (path === outsideFile && !replaced) {
					replaced = true;
// The read already returned the old content; now another foreground publishes B atomically (a new inode).
// Go through the real atomic publish path (temp file + rename, yielding a new inode).
					setStatus(runtime.paths, { name: "outside", state: "running", lastEventAt: Date.now(), runStartedAt: Date.now() });
				}
			};
			let firstRead;
			try {
				firstRead = runtime.tracker.get("outside");
			} finally {
				fsFaults.afterRead = null;
			}
// This read returned A's content (the old inode's idle), which is allowed: callers only see what this read really got.
			expect(firstRead?.state, `during the A→B interleave the first call should return A's idle, got ${JSON.stringify(firstRead)}`).toBe("idle");
// But it must never be cached as B's content: the next get must see B.
			expect(replaced, "precondition: the A→B replacement must really happen during the read").toBeTruthy();
			const seen = runtime.tracker.get("outside");
			expect(seen?.state, `after the A→B interleave the old content must not be cached under the new signature; the next get must see B's running, got ${JSON.stringify(seen)}`).toBe("running");
		}

// Now the file is really deleted: the panel must stop showing that running state at once (no polluted snapshot reuse).
		rmSync(outsideFile);
		expect(runtime.tracker.get("outside"), `after the file is deleted the stale running must stop showing, got ${JSON.stringify(runtime.tracker.get("outside"))}`).toBe(undefined);

// ---- The negative cache for a genuinely missing file must still hit hot (see the 100-frame/0-read `fresh` case at the top) ----
// ---- The external state changes again (the other side finishes and goes idle), and the panel must follow as well ----
		setStatus(runtime.paths, { name: "outside", state: "idle", lastEventAt: Date.now() });
		expect(runtime.tracker.get("outside")?.state, `after the state file returns to idle the panel must show idle, got ${JSON.stringify(runtime.tracker.get("outside"))}`).toBe("idle");

// ---- Only once this process really starts running him does the local lifecycle take over ----
		runtime.tracker.begin("outside");
		expect(runtime.tracker.all().some((s) => s.name === "outside"), "after this process adopts it the member must enter the local state table").toBeTruthy();
		const afterOwn = runtime.tracker.tick(Date.now());
		expect(!afterOwn.some((one) => one.name === "outside"), "someone just adopted must not be judged stuck right now").toBeTruthy();

// ---- An existing entry is never overwritten: both the latest output and the current state are kept ----
		runtime.tracker.observe("old", { kind: "text_delta", text: "previous reply", generation: 1 });
		const beforeAlive = runtime.tracker.get("old");
		expect(beforeAlive?.lastText?.includes("previous reply"), "precondition: the event should land in the latest output").toBeTruthy();
		runtime.tracker.markAlive("old");
		const afterAlive = runtime.tracker.get("old");
		expect(afterAlive?.lastText?.includes("previous reply"), `an existing entry's latest output must not be cleared, got ${JSON.stringify(afterAlive)}`).toBeTruthy();
	} finally {
		runtime.stop();
	}
});

it("P1 regression: stop() settles and persists totalActiveMs for running members before shutting down, and a same-name cross-generation member is not polluted by the old generation's active time", async () => {
	const { dir, paths } = freshProject("stop-flush-activems");
	const team0 = loadTeam(paths);
	hireMembers(team0, paths, [{ name: "w1", codename: "Yan", role: "worker", department: "core" }]);
	saveTeam(paths, team0);

	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
// Put w1 into the running state and shift the start time 2 seconds earlier
	const st = runtime.tracker.begin("w1", "t-run");
	st.runStartedAt = Date.now() - 2_000;
	runtime.stop();

	const afterStop = loadTeam(paths);
	expect((afterStop.members.w1?.totalActiveMs ?? 0), `stop() should settle and persist totalActiveMs before closing is set, got ${afterStop.members.w1?.totalActiveMs}`).toBeGreaterThanOrEqual(1_500);

// Cross-generation check: if w1 on disk has been swapped to generation=2 (totalActiveMs=0), the old generation=1's delayed persist must not pollute the new one.
	const runtime2 = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		const diskTeam = loadTeam(paths);
		requireOne(diskTeam.members.w1, "members.w1").generation = 2;
		requireOne(diskTeam.members.w1, "members.w1").totalActiveMs = 0;
		saveTeam(paths, diskTeam);
// runtime2 still holds generation=1 in memory: persisting the old generation's high duration must be blocked by the generation guard.
		const st2 = runtime2.tracker.begin("w1", "t-stale");
		st2.runStartedAt = Date.now() - 5_000;
		runtime2.tracker.flushActiveDurations();
		const diskAfter = loadTeam(paths);
		expect((diskAfter.members.w1?.totalActiveMs ?? 0), `generation=1 must not pollute generation=2's totalActiveMs, got ${diskAfter.members.w1?.totalActiveMs}`).toBe(0);
	} finally {
		runtime2.stop();
	}
});

// Settling during closing (done / cancelled acceptance) must not report "settled/persisted" outwards:
// TaskStore's closing branch only changes memory without persisting, so reporting success as usual revives the task after a restart and tears reports/history away from the ledger.
async function closingFinishBody(outcome: "done" | "cancelled") {
	{
		const { dir, paths } = freshProject(`closing-finish-${outcome}`);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "Yan", role: "worker", department: "repair" }]);
		saveTeam(paths, team);
		const buildRuntime = () => {
			const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
			rt.pool.insert = async () => "";
			rt.pool.say = async () => {};
// Dispatch never settles: the order stays pending/active and finish_task works directly.
			rt.pool.runTask = async () => await new Promise(() => {});
			rt.start();
			return rt;
		};
		const ledgerRows = () => {
			try {
				const data = JSON.parse(readFileSync(paths.tasks, "utf8"));
				return (data.tasks ?? []).map((row: { taskId?: string }) => row.taskId);
			} catch {
				return [];
			}
		};
		const reports = () => {
			try {
				return readdirSync(__load1.memberDeliverablesDir(paths, "w1")).sort();
			} catch {
				return [];
			}
		};
		const rt = buildRuntime();
		try {
			const task = await rt.createTask("w1", "debounce the hooks");
			expect(ledgerRows().includes(task.taskId), `after creating a task there must be a live row on disk: ${JSON.stringify(ledgerRows())}`).toBeTruthy();
			const beforeReports = reports();
// Enter the exit window (equivalent to stop() setting the flag): nothing may be persisted from now on.
			(rt as unknown as { closing: boolean }).closing = true;
			const result = await rt.finishTask("boss", task.taskId, { outcome, summary: "close out in the exit window" });
			console.log(`[closing-finish ${outcome}] ok=${result.ok} ledger=${JSON.stringify(ledgerRows())} report=${existsSync(task.reportPath)} reports=${JSON.stringify(reports())}`);
			expect(!result.ok, `finishing during closing must not report success (the ledger was not persisted): ${JSON.stringify(result)}`).toBeTruthy();
			expect(result.message.includes("shutting down") || result.message.includes("not written"), `the receipt should say plainly that nothing was persisted during exit: ${result.message}`).toBeTruthy();
			expect(ledgerRows().includes(task.taskId), `finishing during closing must not change the on-disk ledger: ${JSON.stringify(ledgerRows())}`).toBeTruthy();
			expect(!existsSync(task.reportPath), `finishing during closing must not persist the final report: ${task.reportPath}`).toBeTruthy();
			expect(JSON.stringify(reports()), `finishing during closing must not leave residue in the report directory: ${JSON.stringify(beforeReports)} → ${JSON.stringify(reports())}`).toBe(JSON.stringify(beforeReports));
// Restart equivalence: a new runtime reading the same ledger still finds the task (no phantom settling).
			const rt2 = buildRuntime();
			try {
				expect(rt2.assignedTasks.get(task.taskId), `the task must still exist after a restart: ${JSON.stringify([...rt2.assignedTasks.keys()])}`).toBeTruthy();
			} finally {
				rt2.stop();
			}
		} finally {
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}
}

it("closing-finish: a done finish during closing must not report success (ledger/report not persisted, the task still exists after a restart)", () => closingFinishBody("done"));
it("closing-finish: a cancelled finish during closing must not report success (ledger/report not persisted, the task still exists after a restart)", () => closingFinishBody("cancelled"));

// ---------------------------------------------------------------- startup directory degradation
it("startup-dirs: when status/reports are occupied by regular files construction reports the path and reason via onWarning, while normal directories do not warn", () => {
	const { dir, paths } = freshProject("startup-dirs-");
	const normal: string[] = [];
	const clean = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onWarning: (message) => normal.push(message) });
	try {
		expect(normal.length, `normal directories must not warn during construction: ${JSON.stringify(normal)}`).toBe(0);
	} finally {
		clean.stop();
	}
// Synthesize a broken environment: replace the members / departments directories with plain files to simulate a single component failing to initialize.
	for (const subdir of [paths.members, paths.departments]) {
		rmSync(subdir, { recursive: true, force: true });
		writeFileSync(subdir, "occupied", "utf8");
	}
	const degraded: string[] = [];
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onWarning: (message) => degraded.push(message) });
	try {
		expect(degraded.length, `both directory degradations must be reported: ${JSON.stringify(degraded)}`).toBeGreaterThanOrEqual(2);
		expect(degraded.some((message) => message.includes("member directories directory unusable") && message.includes(paths.members)), `the members directory warning must carry the path: ${JSON.stringify(degraded)}`).toBeTruthy();
		expect(degraded.some((message) => message.includes("department directories directory unusable") && message.includes(paths.departments)), `the departments directory warning must carry the path: ${JSON.stringify(degraded)}`).toBeTruthy();
	} finally {
		rt.stop();
	}
// A throwing callback only loses its notification; the whole constructor must not fail (one bad callback would otherwise shut steward out entirely).
	const throwing = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => {},
		onWarning: () => {
			throw new Error("warning callback exploded");
		},
	});
	try {
		expect(throwing.paths.root, "construction must still complete when the callback throws").toBe(paths.root);
		expect(throwing.members().length, "roster reads must still work when the callback throws").toBe(0);
	} finally {
		throwing.stop();
	}
});

it("startup-dirs: when the root board is occupied by a directory construction reports the exact path and reason, and startup still works", () => {
	const { dir, paths } = freshProject("startup-board-dir-");
// Replace the empty board created at init with a directory to simulate something else occupying that path.
	rmSync(paths.board, { force: true });
	mkdirSync(paths.board, { recursive: true });
	const warned: string[] = [];
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onWarning: (message) => warned.push(message) });
	try {
		expect(warned.length, `an occupied board must report exactly one degradation: ${JSON.stringify(warned)}`).toBe(1);
		expect(warned[0]?.includes("shared board unusable") && warned[0]?.includes(paths.board) && warned[0]?.includes("directory"), `the warning must carry both "shared board unusable", the real path and the occupation reason: ${warned[0]}`).toBeTruthy();
// Degrade only: an occupied directory neither blocks startup nor roster reads, and must not be cleaned up either.
		expect(rt.paths.root, "construction must still complete when the board is degraded").toBe(paths.root);
		expect(rt.members().length, "roster reads must still work when the board is degraded").toBe(0);
		expect(lstatSync(paths.board).isDirectory(), "initialization must not delete or overwrite the directory occupying the board path").toBeTruthy();
	} finally {
		rt.stop();
	}
});

it("M13: the error section of a failed round's reportMd must be redacted before it is persisted (idempotently), keeping the real reason and stack", () => {
	const { renderReport } = runtimeModule;
	const bearer = "ghp_abcdefghij1234567890";
	const err = `upstream failed: Authorization: Bearer ${bearer}\n    at fetchUpstream (/srv/app/x.ts:12)`;
	const base = { taskId: "t-redact", member: "w1", task: "debug the upstream", startedAt: 1_000, finishedAt: 2_000, sessionFile: "/tmp/x.jsonl", selfEdits: 0 };
	const md = renderReport({ ...base, reply: "", error: err, outcome: { status: "failed", text: "", error: err } });
	expect(!md.includes(bearer), `the report error section must not carry raw credentials: ${md}`).toBeTruthy();
	expect(md.includes("[REDACTED]"), `the credential position should keep a redaction marker: ${md}`).toBeTruthy();
	expect(md.includes("upstream failed") && md.includes("at fetchUpstream (/srv/app/x.ts:12)"), `the real reason and stack must be kept as-is: ${md}`).toBeTruthy();
// Idempotent: an already-redacted text must not be transformed twice.
	const twice = renderReport({ ...base, reply: "", error: md.match(/error: .*$/m)?.[0] ?? err, outcome: { status: "failed", text: "", error: md.match(/error: .*$/m)?.[0] ?? err } });
	expect(twice.includes("[REDACTED]") && !twice.includes("[[REDACTED]]"), `a second redaction pass should be a no-op: ${twice}`).toBeTruthy();
});
