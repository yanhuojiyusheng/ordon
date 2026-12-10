import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import * as hostModule from "../../src/rack/host.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import * as statusModule from "../../src/workflow/status.ts";
import {
	RACK_FIXTURE_BUDGET_MS,
	RACK_FIXTURE_WATCHDOG_MS,
	freshRepo,
	lastMessage,
	rackInternals,
	spawnCheckoutHolder,
	sseFrame,
	startStubModel,
	waitForChildFile,
	waitForHolderFile,
} from "./_worktree-fixture.ts";
import { execFileSync, } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, } from "node:fs";
import { join } from "node:path";
import { StewardRuntime } from "../../src/workflow/runtime.ts";

/** What the checkout handoff ready signal writes (per the `_worktree-probes/checkout-holder.probe.ts` contract). */
interface HolderReady {
	taskId: string;
	path: string;
}

/** `RackProcess.send` takes a `Record<string, unknown>`; this file only cares about the cwd frame, so it is modelled field by field. */
interface CwdFrame {
	type: string;
	name: string;
	cwd: string;
	sessionFile?: string;
	codename?: string;
	up?: string;
}

/** The cwd frame `spawnFrame()` emits lives inside `Record<string, unknown>`; this only projects the shape, and a missing field is exposed by the case's assertion. */
const asCwdFrame = (cmd: Record<string, unknown>): CwdFrame => cmd as unknown as CwdFrame;

/** Only the plain text of the last message. */
const lastMessageText = async (request: import("node:http").IncomingMessage): Promise<string> =>
	(await lastMessage(request)).text;

/** Dispatch text -> the marker to write into who.txt (the stub model only understands these three instructions). */
const WRITE_TARGETS: Record<string, string> = { "write in worktree": "wt", "write in main": "main" };

/** The three dispatch texts that land sentinel.txt -> tool call ids (all three use the same write stimulus). */
const WRITE_SENTINEL_TARGETS: Record<string, string> = {
	"write in worktree": "stale-wt",
	"write after delete": "stale-after-delete",
	"write after rebind": "rebind-wt",
};

/** The stub model id for case 6. */
const STALE_PROBE_ID = "stale-dir-probe";

/** A hand-written stand-in for `Promise.withResolvers` (tsconfig's lib lacks es2024). */
const withResolvers = <T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void } => {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
};

it("worktree: another foreground cannot clean up an isolated directory in use by a running rack or one that has not exited yet", async () => {
	const dir = freshRepo("wt-process");
	const holder = await spawnCheckoutHolder(dir);
	const reviewer = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	let frozenRack: number | undefined;
	try {
		const { taskId, path } = JSON.parse(
			await waitForHolderFile(holder, holder.ready, "checkout handover ready signal (worktree-owner-ready)"),
		) as HolderReady;
			expect(!reviewer.mergeWorktree(taskId).ok && !reviewer.discardWorktree(taskId).ok && existsSync(path), "before the directory is handed to the rack, another foreground can neither accept nor discard it").toBeTruthy();
		writeFileSync(holder.startRack, "start");
			const rackPid = Number(await waitForHolderFile(holder, holder.rackReady, "rack ready signal (worktree-rack-ready)"));
			expect(Number.isFinite(rackPid) && rackPid > 0, `the rack ready signal should carry a process id: ${rackPid}`).toBeTruthy();
		if (process.platform === "win32") {
			holder.child.kill();
			await holder.exited;
		} else {
			// Freeze the rack and then kill the front end, so the rack keeps holding the checkout after the front end exits; the "still in use" assertion is a separate check right below.
			process.kill(rackPid, "SIGSTOP");
			frozenRack = rackPid;
			holder.child.kill("SIGKILL");
			await holder.exited;
			process.kill(rackPid, "SIGCONT");
			frozenRack = undefined;
		}
		const deadline = Date.now() + 5000;
		let discarded = reviewer.discardWorktree(taskId);
		while (!discarded.ok && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 25));
			discarded = reviewer.discardWorktree(taskId);
		}
			expect(discarded.ok && !existsSync(path) && !reviewer.worktreeOf(taskId), `after the rack leaves the result may be accepted or discarded: ${discarded.message}`).toBeTruthy();
	} finally {
		if (holder.child.exitCode === null && holder.child.signalCode === null) holder.child.kill();
		await holder.exited;
		if (frozenRack) {
			try { process.kill(frozenRack, "SIGCONT"); } catch { /* rack has exited */ }
		}
		reviewer.stop();
		rmSync(dir, { recursive: true, force: true });
	}
	// The watchdog must exceed the whole fixture budget: when the budget runs out the case itself must throw a precise diagnostic with pid/stderr,
	// not be cut off by the default 60s watchdog as a vague "test timed out" that disguises a slow fixture start as an infinite loop.
});

// win32 has no SIGSTOP, so the "front end killed, rack still holding the checkout" scene cannot be produced: skip explicitly rather than fake a PASS.
it("worktree: after the foreground exits, a rack that has not exited still holds the checkout (no SIGSTOP on win32)", async (ctx) => {
		if (process.platform === "win32") ctx.skip("win32 has no SIGSTOP, so no scene where the foreground exited while the rack stays alive can be constructed");
	const dir = freshRepo("wt-process-exit");
	const holder = await spawnCheckoutHolder(dir);
	const reviewer = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	let frozenRack: number | undefined;
	try {
		const { taskId, path } = JSON.parse(
			await waitForHolderFile(holder, holder.ready, "checkout handover ready signal (worktree-owner-ready)"),
		) as HolderReady;
		writeFileSync(holder.startRack, "start");
			const rackPid = Number(await waitForHolderFile(holder, holder.rackReady, "rack ready signal (worktree-rack-ready)"));
			expect(Number.isFinite(rackPid) && rackPid > 0, `the rack ready signal should carry a process id: ${rackPid}`).toBeTruthy();
		process.kill(rackPid, "SIGSTOP");
		frozenRack = rackPid;
		holder.child.kill("SIGKILL");
		await holder.exited;
			expect(!reviewer.mergeWorktree(taskId).ok && !reviewer.discardWorktree(taskId).ok && existsSync(path), "after the foreground exits, a rack that has not exited still uses the checkout").toBeTruthy();
	} finally {
		if (holder.child.exitCode === null && holder.child.signalCode === null) holder.child.kill();
		await holder.exited;
		if (frozenRack) {
			try { process.kill(frozenRack, "SIGCONT"); } catch { /* rack has exited */ }
		}
		reviewer.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree: a missing expected signal reports an exact timeout diagnosis, and the watchdog does not preempt it as a \"case timeout\" (handshake gate)", async () => {
		expect(RACK_FIXTURE_WATCHDOG_MS, `the watchdog must be longer than the fixture budget, otherwise the diagnosis gets truncated: watchdog=${RACK_FIXTURE_WATCHDOG_MS}ms budget=${RACK_FIXTURE_BUDGET_MS}ms`).toBeGreaterThan(RACK_FIXTURE_BUDGET_MS);
	const dir = freshRepo("wt-signal-blocked");
	// Determinism: ready waits out the budget but deliberately never writes startRack, so the child never reaches ensureMember and
	// rackReady cannot be written no matter how fast the machine is -- it is not betting on "the machine being slow enough".
	const holder = await spawnCheckoutHolder(dir);
	// The diagnostic copy claims to carry the stderr tail: stdin is ignored, stderr must be a pipe and be forwarded,
	// otherwise child.stderr is null and the diagnostic only ever writes "child stderr is empty" -- a claim that does not match reality.
	const stderr = holder.child.stderr;
		expect(stderr, "the holder's stderr must be a pipe so the diagnosis can actually read it").not.toBe(null);
		expect(stderr?.listenerCount("data"), "the holder's stderr needs a forwarding listener, otherwise its content neither reaches the diagnosis nor stays visible").toBeGreaterThan(0);
	// Collect existence before the cleanup and assert only those constants afterwards (assertions never run against deleted dirs).
	let readyWritten = false;
	let rackReadyWritten = false;
	let error: unknown;
	try {
			await waitForHolderFile(holder, holder.ready, "checkout handover ready signal (worktree-owner-ready)");
		readyWritten = existsSync(holder.ready);
		// This wait is the test's own short budget (independent of the whole fixture budget) and only verifies the diagnostic shape.
		await waitForChildFile(holder.rackReady, holder.child, {
			timeoutMs: 1_200,
				label: "rack ready signal (worktree-rack-ready)",
		});
	} catch (caught) {
		error = caught;
	} finally {
		rackReadyWritten = existsSync(holder.rackReady);
		if (holder.child.exitCode === null && holder.child.signalCode === null) holder.child.kill();
		await holder.exited;
		rmSync(dir, { recursive: true, force: true });
	}
	const message = error instanceof Error ? error.message : error ? String(error) : "";
	// Key property: the failure must come from "never getting that deliberately blocked signal" and carry the label/expected file/child scene,
	// instead of being cut off by the case-level watchdog as an incomprehensible "test timed out".
		expect(readyWritten, "ready should have been written (the child really ran)").toBeTruthy();
		expect(error, "when startRack is deliberately not written, waiting for rackReady must time out with an error").toBeTruthy();
		expect(/timed out waiting for rack ready signal \(/.test(message), `the diagnosis should carry the label and the budget, actual: ${message}`).toBeTruthy();
		expect(/expected file /.test(message), `the diagnosis must carry the expected file path, actual: ${message}`).toBeTruthy();
		expect(/still running \(pid=|exited \(code=/.test(message), `the diagnosis must carry the child scene, actual: ${message}`).toBeTruthy();
		expect(!/case timeout \(/.test(message), `it must not be preempted by the case-level watchdog, actual: ${message}`).toBeTruthy();
		expect(!rackReadyWritten, "startRack was never written, so rackReady cannot appear").toBeTruthy();
});

it("worktree: changing directory goes through a cwd frame (not repeated spawns), and the session is really rebuilt", async () => {
	const { RackProcess } = hostModule;
	const dir = freshRepo("wt-cwd");
	const rack = new RackProcess("rack-test", dir);
	// No child process: replace send with a recorder and only look at the frames it would emit.
	const frames: CwdFrame[] = [];
	rack.send = async (cmd) => {
		frames.push(asCwdFrame(cmd));
		return { ok: true };
	};
	// A member that has not spawned yet: only recorded in the Map, no frame sent (the dir is attached when it really spawns).
	await rack.setDir("w1", join(dir, "wt-a"));
		expect(frames.length, `no spawn yet means no cwd frame should be sent: ${JSON.stringify(frames)}`).toBe(0);
	// The port: fake the internal "already spawned" state (the real path is covered by the child-process cases below).
	rackInternals(rack).spawned.add("w1");
	rack.rememberSession("w1", join(dir, "s.json"));
	rack.rememberRole("w1", "worker", "You are a worker", { codename: "Yan", up: "Zhou" });
	await rack.setDir("w1", join(dir, "wt-b"));
		expect(frames.length, `a spawned member changing directory must send a frame: ${JSON.stringify(frames)}`).toBe(1);
	const frame = frames[0];
		expect(frame?.type, `it should be a cwd frame (a repeated spawn would be short-circuited by idempotency): ${JSON.stringify(frame)}`).toBe("cwd");
		expect(frame?.cwd === join(dir, "wt-b") && frame?.name === "w1", "the frame must carry the new directory and the member name").toBeTruthy();
		expect(frame?.sessionFile && frame?.codename === "Yan" && frame?.up === "Zhou", "rebuilding the session must carry the identity, otherwise context is lost").toBeTruthy();
		expect(rack.dirOf("w1"), "the host side must record the new directory too").toBe(join(dir, "wt-b"));
	await rack.setDir("w1", undefined);
		expect(frames[1]?.cwd, "on reset it should send back the main directory").toBe(dir);
		expect(rack.dirOf("w1"), "after reset the host side should return to the main directory").toBe(dir);
	rack.shutdown();
	rmSync(dir, { recursive: true, force: true });
});

it("worktree: after changing directory inside a real rack the member writes in the isolated directory and returns to the main directory on reset (end to end)", async () => {
	const { RackProcess } = hostModule;
	const dir = freshRepo("wt-e2e");
	const wt = join(dir, "wt-e2e-one");
	execFileSync("git", ["worktree", "add", "-q", "-b", "steward/e2e", wt, "main"], { cwd: dir });
	const rack = new RackProcess("rack-e2e", dir);
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	// Drive the real rack and bash tool without credentials or a remote model.
	const server = await startStubModel(async (request, response) => {
		const target = WRITE_TARGETS[await lastMessageText(request)];
		const delta = target
			? {
					tool_calls: [
						{
							index: 0,
							id: `cwd-${target}`,
							type: "function",
							function: { name: "bash", arguments: JSON.stringify({ command: `printf %s ${target} > who.txt` }) },
						},
					],
				}
			: { content: "write complete" };
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(
			sseFrame("cwd-probe", { role: "assistant", ...delta }, null) +
				sseFrame("cwd-probe", {}, target ? "tool_calls" : "stop") +
				"data: [DONE]\n\n",
		);
	});
	const events: string[] = [];
	const tracker = new statusModule.StatusTracker(stewardPaths(dir), DEFAULT_CONFIG, () => {}, () => {});
	const homeSettled = withResolvers<void>();
	let home = false;
	const homeStates: Array<[string, string | undefined]> = [];
	rack.onEvent((name, event) => {
		events.push(event.kind);
		tracker.observe(name, event);
		if (!home) return;
		homeStates.push([event.kind, tracker.get(name)?.state]);
		if (event.kind === "settled" && !event.id) homeSettled.resolve();
	});
	try {
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { stub: {
			baseUrl: server.baseUrl, api: "openai-completions", apiKey: "test", models: [{ id: "cwd-probe" }],
		} } }));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "cwd-probe" }));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		await rack.setDir("w1", wt);
		await rack.spawnMember("w1");
		// Write into the isolated dir first: the file must not land in the main dir.
		await rack.send({ type: "prompt", name: "w1", text: "write in worktree" }, 10_000);
		const firstRequest = events.indexOf("request_start");
		const firstTool = events.indexOf("tool_start");
		const firstDelta = events.indexOf("text_delta");
			expect(firstRequest >= 0 && firstRequest < firstTool && (firstDelta < 0 || firstRequest < firstDelta), `the rack must send request_start before model output and tool calls: ${events.join(", ")}`).toBeTruthy();
			expect(events.indexOf("request_end") > firstRequest && events.indexOf("request_end") < firstTool, "an assistant message closes the model request before the tool runs").toBeTruthy();
			expect(existsSync(join(wt, "who.txt")), "the member should land inside the worktree").toBeTruthy();
			expect(!existsSync(join(dir, "who.txt")), "it must not write into the main directory").toBeTruthy();
		// 2. Reset: the same member moves back to the main dir and the session is rebuilt (not reused with the old dir).
		await rack.setDir("w1", undefined);
		home = true;
		await rack.send({ type: "prompt", name: "w1", text: "write in main", streaming: "followUp" }, 10_000);
			const deadline = setTimeout(() => homeSettled.reject(new Error("the background session timed out")), 10_000);
		try {
			await homeSettled.promise;
		} finally {
			clearTimeout(deadline);
		}
			expect(homeStates.some(([kind, state]) => kind === "agent_start" && state === "running"), "a background followUp should show work before the first packet").toBeTruthy();
			expect(homeStates.some(([kind, state]) => kind === "tool_start" && state === "running") && tracker.get("w1")?.state === "idle", "it follows the actual tool and session settlement to show running or idle").toBeTruthy();
		// The rack really moved the session dir (not just recorded a Map on the host side).
		const status = await rack.send({ type: "status", name: "w1" }, 30_000);
			expect(status?.busy, "after changing directory the session should still be alive and idle").toBe(false);
			expect(existsSync(join(dir, "who.txt")), "after reset it should write back into the main directory").toBeTruthy();
			expect(readFileSync(join(wt, "who.txt"), "utf8").trim(), "inside the worktree it should be what the isolated round wrote").toBe("wt");
			expect(readFileSync(join(dir, "who.txt"), "utf8").trim(), "in the main directory it should be what the reset round wrote").toBe("main");
	} finally {
		try {
			await rack.shutdown();
		} finally {
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
			await server.close();
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

it("worktree: after a real rack discards the isolated directory, dispatching refuses to fall back to the main directory and recovers after rebinding", async () => {
	const dir = freshRepo("wt-stale-dir");
	const wt = join(dir, "wt-stale-one");
	mkdirSync(wt, { recursive: true });
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	const sessionsDir = join(dir, "sessions");
	mkdirSync(sessionsDir, { recursive: true });
	/** Every tool reply text recorded on this stub side (used to assert that the refusal happens before any tool runs). */
	const toolResults: string[] = [];
	const lastUserWrite = (text: string): Record<string, unknown> | undefined =>
		WRITE_SENTINEL_TARGETS[text] ? { tool_calls: [{ index: 0, id: WRITE_SENTINEL_TARGETS[text], type: "function", function: {
			name: "bash", arguments: JSON.stringify({ command: "printf %s wt > sentinel.txt" }),
		} }] } : undefined;
	const server = await startStubModel(async (request, response) => {
		const last = await lastMessage(request);
		if (last.role === "tool") toolResults.push(last.text);
		const delta = last.role === "user" ? lastUserWrite(last.text) : undefined;
		const finish = delta ? "tool_calls" : "stop";
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(
			sseFrame(STALE_PROBE_ID, { role: "assistant", ...(delta ?? { content: "write complete" }) }, null) +
				sseFrame(STALE_PROBE_ID, {}, finish) +
				"data: [DONE]\n\n",
		);
	});
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const warnings: string[] = [];
	const toolErrors: string[] = [];
	const pool = new hostModule.RackPool({
		cwd: dir,
		rackSize: 1,
		sessionsDir,
		onWarning: (message) => warnings.push(message),
	});
	pool.onMemberEvent((_name, event) => {
		if (event.kind === "tool_end" && event.isError) toolErrors.push(event.tool);
	});
	try {
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { stub: {
			baseUrl: server.baseUrl, api: "openai-completions", apiKey: "test", models: [{ id: STALE_PROBE_ID }],
		} } }));
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "stub", defaultModel: "stale-dir-probe" }));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		pool.bindSession("w1", join(sessionsDir, "w1.jsonl"));
		pool.bindRole("w1", "worker", undefined, { model: "stub/stale-dir-probe" });
		await pool.setMemberDir("w1", wt);
		const first = await pool.runTask("w1", "write in worktree", 20_000);
			expect(first.status === "done" && readFileSync(join(wt, "sentinel.txt"), "utf8").trim() === "wt", `precondition: the first round must really write successfully in the isolated directory: ${JSON.stringify(first)}`).toBeTruthy();
		rmSync(wt, { recursive: true, force: true });
		// No session may start once the registered dir is gone: without the block it would fall back to the root main dir (root main branch) and edit code there, only to be exposed at review time.
		const refusal: unknown = await pool.runTask("w1", "write after delete", 20_000).catch((error: unknown) => error);
		// The refusal means the second prompt never reached the rack at all: the same sentinel write stimulus will not land in the root dir. If the old fallback regressed, sentinel.txt would appear in the root dir first.
			expect(!existsSync(join(dir, "sentinel.txt")), `after the directory is invalidated it must not fall back to the main directory: ${toolResults.join("\n---\n")}`).toBeTruthy();
			if (!(refusal instanceof Error)) throw new Error(`dispatching after the directory was deleted must be refused: ${JSON.stringify(refusal)}`);
			expect(refusal.message.includes(wt) && refusal.message.includes("refusing to fall back"), `the refusal reason must name the invalidated directory: ${refusal.message}`).toBeTruthy();
			expect(toolErrors.length, `an unreachable directory must not start a session first and then report an invalid cwd: ${toolResults.join("\n---\n")}`).toBe(0);
		// The refusal happens before dispatch: only the first round's single tool execution should happen, and no further tool may run.
			expect(toolResults.length, `no tool may run after the directory becomes unreachable: ${toolResults.join("\n---\n")}`).toBe(1);
			expect(warnings.some((message) => message.includes(wt) && message.includes("refusing to fall back to the project root")), `an invalidated directory must raise an explicit warning: ${JSON.stringify(warnings)}`).toBeTruthy();
		// After rebuilding and re-registering the same path, dispatching must work again (without falling back to the main dir).
		mkdirSync(wt, { recursive: true });
		await pool.setMemberDir("w1", wt);
		const reborn = await pool.runTask("w1", "write after rebind", 20_000);
			expect(reborn.status, `after rebinding the dispatch should complete normally: ${JSON.stringify(reborn)}`).toBe("done");
			expect(readFileSync(join(wt, "sentinel.txt"), "utf8").trim(), `after rebinding it must write back into the isolated directory: ${existsSync(join(wt, "sentinel.txt"))}`).toBe("wt");
			expect(!existsSync(join(dir, "sentinel.txt")), `after rebinding writes may only land in the isolated directory: ${toolResults.join("\n---\n")}`).toBeTruthy();
	} finally {
		await pool.shutdownAndWait();
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
