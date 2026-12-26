import { expect, it } from "vitest";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import registerSteward from "../../src/extension/steward.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import * as hostModule from "../../src/rack/host.ts";
import {
	memberRpcTimeoutReply,
} from "../../src/rack/rack-protocol.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { dispatchMemberRequest } from "../../src/tools/member/request.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { spawnProbe } from "../helpers/child-probe.ts";
import { type FakeTimer, rackState, runtimeState } from "./_rack-internals.ts";
import { RACK_HANDSHAKE_MS, childOf, crashScope, flagHost, must, portOf, root, sleep, timerHost, until } from "./_rack-routing-fixture.ts";

const { RackProcess } = hostModule;

it("rack-routing: PI_STEWARD_IN_RACK blocks recursive loading, and a corrupt protocol frame writes a crash log instead of being swallowed silently", async () => {
	const { rackSpawnEnv } = hostModule;

	// 1) rackSpawnEnv injects PI_STEWARD_IN_RACK=1 automatically, and the extension entry point exits early on it instead of registering recursively
	const env = rackSpawnEnv(6, {});
	expect(env.PI_STEWARD_IN_RACK, `rackSpawnEnv must inject PI_STEWARD_IN_RACK=1: ${JSON.stringify(env)}`).toBe("1");
	const prev = process.env.PI_STEWARD_IN_RACK;
	let registered = 0;
	process.env.PI_STEWARD_IN_RACK = "1";
	try {
		const api = {
			registerCommand: () => { registered += 1; },
			registerTool: () => { registered += 1; },
			on: () => { registered += 1; },
		} as unknown as Parameters<typeof registerSteward>[0];
		registerSteward(api);
	} finally {
		if (prev === undefined) delete process.env.PI_STEWARD_IN_RACK;
		else process.env.PI_STEWARD_IN_RACK = prev;
	}
	expect(registered, `with PI_STEWARD_IN_RACK=1 the extension must not register any command/tool/hook recursively: ${registered} actually`).toBe(0);

	// 1a) At rack startup PI_STEWARD_IN_RACK is turned into the flagHost.__piStewardInRack flag and then cleared from process.env at once,
	//     which keeps blocking same-process recursive loading while preventing member bash children from inheriting a polluted variable
	const prevFlag = flagHost.__piStewardInRack;
	flagHost.__piStewardInRack = true;
	delete process.env.PI_STEWARD_IN_RACK;
	try {
		const api = {
			registerCommand: () => { registered += 1; },
			registerTool: () => { registered += 1; },
			on: () => { registered += 1; },
		} as unknown as Parameters<typeof registerSteward>[0];
		registerSteward(api);
	} finally {
		if (prevFlag === undefined) delete flagHost.__piStewardInRack;
		else flagHost.__piStewardInRack = prevFlag;
		if (prev !== undefined) process.env.PI_STEWARD_IN_RACK = prev;
	}
	expect(registered, `with __piStewardInRack=true (and process.env already cleaned) the extension must not register recursively either: ${registered} actually`).toBe(0);

	// 1b) When the outer process carries PI_STEWARD_IN_RACK=1 (a member running pnpm test inside a Rack),
	//     Vitest's global setup clears it before any case runs, so the extension entry point cannot exit early and cause a false red.
	expect(process.env.PI_STEWARD_IN_RACK, `the Vitest global setup must clear the inherited PI_STEWARD_IN_RACK before any case runs: ${process.env.PI_STEWARD_IN_RACK}`).toBe(undefined);
	const probeDir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-in-rack-probe-")));
	const probeScript = join(probeDir, "in-rack-probe.ts");
	const setupUrl = pathToFileURL(join(root, "test/helpers/setup.ts")).href;
	const stewardUrl = pathToFileURL(join(root, "src/extension/steward.ts")).href;
	writeFileSync(
		probeScript,
		[
			`import ${JSON.stringify(setupUrl)};`,
			`import registerSteward from ${JSON.stringify(stewardUrl)};`,
			"let registered = 0;",
			"const api = {",
			"\tregisterCommand: () => { registered += 1; },",
			"\tregisterTool: () => { registered += 1; },",
			"\ton: () => { registered += 1; },",
			"};",
			"registerSteward(api);",
			"process.stdout.write(JSON.stringify({ registered, inRack: process.env.PI_STEWARD_IN_RACK ?? null }));",
		].join("\n"),
	);
	const polluted = await spawnProbe(probeScript, { env: { PI_STEWARD_IN_RACK: "1" } }).done;
	expect(polluted.code, `the probe under a polluted environment must exit cleanly: ${polluted.stderr}`).toBe(0);
	const probeReport = JSON.parse(polluted.stdout || "{}");
	expect(probeReport.inRack, `setup must clear the inherited PI_STEWARD_IN_RACK: ${polluted.stdout}`).toBe(null);
	expect(probeReport.registered, `with PI_STEWARD_IN_RACK=1 the extension must still register as usual (otherwise a whole run turns falsely red): ${polluted.stdout}`).toBeGreaterThan(0);

	// 2) On a corrupt protocol frame RackProcess must write a rack-protocol-corrupt crash log instead of swallowing it silently
	const scope = crashScope();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-corrupt-"));
	trackTempDir(dir);
	const rack = new RackProcess("rack-corrupt", dir);
	try {
		const hello = await rack.send({ type: "hello" }, RACK_HANDSHAKE_MS);
		expect(hello.envClean, `a real rack child must clear PI_STEWARD_IN_RACK from process.env right after starting: ${JSON.stringify(hello)}`).toBe(true);
		rackState(rack).handleLine("not-valid-json-from-rogue-extension");
		const entries = scope.entries("rack-protocol-corrupt");
		expect(entries.length === 1 && readFileSync(scope.file, "utf8").includes("not-valid-json"), `a corrupt frame must be recorded in the crash log: ${JSON.stringify(entries)}`).toBeTruthy();
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});

it("P1 regression: cross-session rework from another process triggers the ownershipOfRow refusal, and deliverReport steers an urgent blocker into a running manager", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-g3-"));
	trackTempDir(dir);
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Alex", role: "manager", department: "core" },
			{ name: "w1", codename: "Sam", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-old", deliverToBoss: () => {} });
		const calls: Array<{ who: string; text: string; streaming?: string }> = [];
		try {
			const refused = runtimeState(rt).tasks.ownershipOfRow(
				{
					taskId: "t-x",
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					text: "x",
					state: "active",
					reportPath: join(paths.members, "w1", "deliverables", "t-x.md"),
					createdAt: 1,
					run: { sessionId: "sess-new", taskId: "t-x", target: "w1", text: "x", generation: 1, acceptedAt: 1, sender: "boss", started: { at: 200 } },
				},
				{ target: "w1", generation: 1, text: "x", sender: "boss", acceptedAt: 1, cancellation: new AbortController() },
				["active", "pending_review"],
				100,
			);
			expect(refused && refused.includes("sess-new"), `after another session takes over, ownershipOfRow must refuse the old session overwriting it: ${refused}`).toBeTruthy();

			rt.tracker.begin("m1", "t-m1-run");
			rt.pool.insert = async (
				who: string,
				text: string,
				_id?: string,
				streaming?: "steer" | "followUp",
			): Promise<string> => {
				calls.push({ who, text, streaming });
				return "";
			};
			runtimeState(rt).delivery.deliverReport(
				rt.team.members.w1!,
				{ kind: "report", generation: 1, reportKind: "blocker", text: "blocked on the database migration", escalate: false },
			);
			expect(calls.some((c) => c.who === "m1" && c.streaming === "steer" && c.text.includes("blocked on the database migration")), `an urgent blocker report to a running manager must be delivered as steer: ${JSON.stringify(calls)}`).toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing: RackProcess handles member_rpc frames both ways and writes member_rpc_reply back through stdin", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-mrpc-"));
	trackTempDir(dir);
	const rack = new RackProcess("rack-mrpc", dir);
	try {
		await rack.send({ type: "hello" }, RACK_HANDSHAKE_MS);
		const written: string[] = [];
		const child = childOf(rack);
		const origWrite = child.stdin.write.bind(child.stdin);
		(child.stdin as { write: (chunk: string, ...rest: unknown[]) => unknown }).write = (chunk: string, ...rest: unknown[]) => {
			written.push(String(chunk));
			return origWrite(chunk, ...rest);
		};
		rack.onMemberRpc(async (session, request) => ({
			ok: true,
			text: `handled:${session}:${request.kind}`,
			details: { taskId: "t-rpc-ok" },
		}));
		rackState(rack).handleLine(
			JSON.stringify({
				type: "member_rpc",
				rpcId: "mrpc-42",
				name: "m1",
				request: { kind: "board", requestId: "board-1", generation: 1 },
			}),
		);
		expect(await until(() => written.some((line) => line.includes('"member_rpc_reply"')), 2000), `RackProcess must write member_rpc_reply back to the child stdin: ${JSON.stringify(written)}`).toBeTruthy();
		const replyFrame = JSON.parse(written.find((line) => line.includes('"member_rpc_reply"'))?.trim() ?? "{}");
		expect(replyFrame.rpcId === "mrpc-42" &&
				replyFrame.ok === true &&
				replyFrame.text === "handled:m1:board" &&
				replyFrame.details?.taskId === "t-rpc-ok", `the written frame must match completely: ${JSON.stringify(replyFrame)}`).toBeTruthy();
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing: when an in-flight member refuses release-dir, the concrete reason is passed back to the host and the session and directory registration are kept", async () => {
	// Defect site: the rack used to stuff rejection reasons into `data.error` while the host only read `frame.error`,
	// so "the member still has an in-flight task" collapsed into `rack error` and the reset hint plus the report lost the reason entirely.
	const { RackPool } = hostModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-release-busy-"));
	trackTempDir(dir);
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	// The model request deliberately gets no reply: the member stays busy, so release-dir must refuse without touching the session or directory.
	const server = createServer(async (request, response) => {
		for await (const _chunk of request) {
			// Keep the connection open without responding after reading the request.
		}
		void response;
	});
	const workdir = join(dir, "wt-1");
	mkdirSync(workdir, { recursive: true });
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const pool = new RackPool({ cwd: dir, rackSize: 2, sessionsDir: join(dir, "sessions") });
	try {
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({
			providers: {
				stub: {
					baseUrl: `http://127.0.0.1:${portOf(server)}/v1`,
					api: "openai-completions",
					apiKey: "test",
					models: [{ id: "hang", reasoning: false }],
				},
			},
		}));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		pool.bindSession("w1", join(dir, "sessions", "w1.jsonl"));
		pool.bindRole("w1", "worker", undefined, { codename: "Ari", model: "stub/hang", thinkingLevel: "low" });
		await pool.setMemberDir("w1", workdir);
		const rack = await pool.ensureMember("w1");
		const ack = await rack.send({ type: "prompt", name: "w1", text: "long task", promptId: "busy-1" }, 10_000);
		expect(ack.queued, `tracked dispatch must acknowledge immediately: ${JSON.stringify(ack)}`).toBe(true);
		// Look directly at the failure frame the rack sent back: the reason must be in the protocol's `error` field, not `data.error`.
		let frameError: string | undefined;
		try {
			await rack.send({ type: "release-dir", name: "w1" }, 10_000);
		} catch (error) {
			frameError = (error as Error).message;
		}
		expect(frameError?.includes("refusing to release the directory") && frameError?.includes("in-flight tasks"), `the release-dir failure frame must carry the concrete reason: ${JSON.stringify(frameError)}`).toBeTruthy();
		const rel = await pool.releaseMemberDir("w1", workdir);
		expect(rel && rel.confirmed === false && /refusing to release the directory/.test(rel.reason ?? ""), `the refusal reason must reach the host verbatim: ${JSON.stringify(rel)}`).toBeTruthy();
		expect(rack.spawnedNames.includes("w1") && rack.dirOf("w1") === workdir, "a refusal keeps the member session and directory registration").toBeTruthy();
	} finally {
		await pool.abort("w1").catch(() => undefined);
		pool.shutdown();
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing: a failed stdin write drops the pending entry immediately and clears the timer, and a normal reply or a failure settles exactly once", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-write-"));
	trackTempDir(dir);
	const rack = new RackProcess("rack-write", dir);
	// dispatch only reads child.stdin and isUp only reads exitCode/signalCode: a fake child controls the write outcome precisely,
	// without starting a real process and gambling on pipe timing.
	const fakeChild = (write: (chunk: string, callback: (error?: Error | null) => void) => boolean | void) => ({
		exitCode: null,
		signalCode: null,
		kill: () => true,
		stdin: { write },
	});
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	const created: NodeJS.Timeout[] = [];
	const cleared: NodeJS.Timeout[] = [];
	timerHost.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]): NodeJS.Timeout => {
		const timer = realSetTimeout(fn, ms, ...rest);
		created.push(timer);
		return timer;
	}) as unknown;
	timerHost.clearTimeout = ((timer?: NodeJS.Timeout): void => {
		if (timer) cleared.push(timer);
		realClearTimeout(timer);
	}) as unknown;
	try {
		// 1) A synchronous throw (the stream is destroyed): write throws outright, so it must reject at once with the original error, unregister and clear the timer.
		const syncError = new Error("EPIPE (sync)");
		created.length = 0;
		cleared.length = 0;
		rackState(rack).child = fakeChild(() => {
			throw syncError;
		});
		const rejected = await rack.send({ type: "hello" }, 60_000).then(
			() => null,
			(error) => error,
		);
		expect(rejected, `a synchronous write error must reject verbatim: ${rejected} actually`).toBe(syncError);
		expect(rackState(rack).pending.size, `a failed synchronous write must leave no pending entry: ${rackState(rack).pending.size}`).toBe(0);
		expect(created.length > 0 && created.every((timer) => cleared.includes(timer)), `a failed synchronous write must clear the timeout timer: created=${created.length} cleared=${cleared.length}`).toBeTruthy();

		// 2) An async write error: an error delivered through the write callback must reject immediately too, never waiting out the timeout.
		const asyncError = new Error("EPIPE (async)");
		let asyncCallback: ((error?: Error | null) => void) | undefined;
		rackState(rack).child = fakeChild((_line, cb) => {
			asyncCallback = cb;
		});
		const writeError = rack.send({ type: "hello" }, 60_000);
		asyncCallback?.(asyncError);
		const asyncRejected = await writeError.then(
			() => null,
			(error) => error,
		);
		expect(asyncRejected, `an asynchronous write error must reject verbatim: ${asyncRejected} actually`).toBe(asyncError);
		expect(rackState(rack).pending.size, `an asynchronous write error must leave no pending entry: ${rackState(rack).pending.size}`).toBe(0);

		// 3) A normal reply arrives first: a late or duplicate write-failure callback must not reject an already successful request.
		let lateCallback: ((error?: Error | null) => void) | undefined;
		rackState(rack).child = fakeChild((_line, cb) => {
			lateCallback = cb;
		});
		const okPending = rack.send({ type: "hello" }, 60_000);
		const okId = [...rackState(rack).pending.keys()][0];
		rackState(rack).handleLine(JSON.stringify({ id: okId!, type: "reply", ok: true, data: { pid: 7 } }));
		expect((await okPending).pid, "a normal reply frame must settle success first").toBe(7);
		lateCallback?.(new Error("late EPIPE"));
		await sleep(10);
		expect(rackState(rack).pending.size, `a late write-failure callback must not recreate a pending entry: ${rackState(rack).pending.size}`).toBe(0);

		// 4) Concurrent requests: only the failed one is cleared, the other still gets its reply normally.
		const callbacks = new Map<string, (error?: Error | null) => void>();
		rackState(rack).child = fakeChild((line, cb) => {
			callbacks.set(JSON.parse(line).id, cb);
		});
		const first = rack.send({ type: "hello" }, 60_000);
		const second = rack.send({ type: "hello" }, 60_000);
		const ids = [...rackState(rack).pending.keys()];
		expect(ids.length, `both in-flight requests should be registered: ${ids.length}`).toBe(2);
		callbacks.get(ids[0]!)?.(new Error("first EPIPE"));
		const firstError = await first.then(
			() => null,
			(error) => error,
		);
		expect(firstError?.message, `the first should reject with its own write error: ${firstError?.message}`).toBe("first EPIPE");
		expect(rackState(rack).pending.size, `of concurrent requests only the failed one is cleared: ${rackState(rack).pending.size}`).toBe(1);
		rackState(rack).handleLine(JSON.stringify({ id: ids[1], type: "reply", ok: true, data: { pid: 8 } }));
		expect((await second).pid, "the other, un-failed request settles as usual").toBe(8);
	} finally {
		rackState(rack).child = undefined;
		rackState(rack).disposed = true;
		timerHost.setTimeout = realSetTimeout;
		timerHost.clearTimeout = realClearTimeout;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing: a member RPC wait timeout must reply status:unknown + requestId, distinct from an explicit refusal and a pre-send failure", async () => {
	// The timeout receipt's shape is produced uniformly by the protocol side: the host may still be running or may already have persisted after 30s, so it must never collapse into a plain error.
	expect(typeof memberRpcTimeoutReply, "the protocol side must export memberRpcTimeoutReply").toBe("function");
	const timeoutReply = memberRpcTimeoutReply(30_000, "board-timeout-1");
	expect(timeoutReply.ok, `the timeout receipt must be a failure state: ${JSON.stringify(timeoutReply)}`).toBe(false);
	expect(timeoutReply.details?.status, `a timeout must carry status:unknown: ${JSON.stringify(timeoutReply)}`).toBe("unknown");
	expect(timeoutReply.details?.timeoutMs, `the timeout receipt must keep the limit: ${JSON.stringify(timeoutReply)}`).toBe(30_000);
	expect(timeoutReply.text.includes("result unknown") && timeoutReply.text.includes("may still be running") && timeoutReply.text.includes("board-timeout-1"), `the timeout text must state the result is unknown and the host may still be running, and keep the original request id: ${timeoutReply.text}`).toBeTruthy();
	const fallback = {
		disconnectedText: "The front desk did not pick up this request (connection lost); try again when it is back.",
		submittedText: "Submitted.",
		submittedDetails: {},
	};
	const emit = () => false;
	const request = { kind: "board", requestId: "board-timeout-1", generation: 1 } as const;
	const timedOut = await dispatchMemberRequest(request, emit, async () => timeoutReply, fallback);
	expect(timedOut.isError, "a timeout is still an error receipt (it must not pretend success)").toBe(true);
	expect(timedOut.details?.status, `the tool result must keep the unknown-result semantics: ${JSON.stringify(timedOut.details)}`).toBe("unknown");
	expect(timedOut.details?.requestId, "the tool result must keep the request id").toBe("board-timeout-1");
	expect(timedOut.content[0]?.text.includes("result unknown") &&
			timedOut.content[0]?.text.includes("retrying") &&
			timedOut.content[0]?.text.includes("board-timeout-1"), `the timeout text must remind to check the status first instead of blindly retrying, and the model-visible text must keep the request id: ${timedOut.content[0]?.text}`).toBeTruthy();

	// An explicit rejection and a send-time failure keep the plain error receipt, so they are not confused with the unknown result a timeout implies.
	const refusedReply = await dispatchMemberRequest(request, emit, async () => ({ ok: false, text: "not allowed to perform this operation" }), fallback);
	expect(refusedReply.details?.status === "error" && refusedReply.isError === true, "an explicit refusal keeps status:error").toBeTruthy();
	expect(refusedReply.details?.requestId, "an explicit refusal keeps the request id").toBe("board-timeout-1");
	const unsent = await dispatchMemberRequest(request, emit, async () => ({ ok: false, text: "The front desk connection is closed; the request was not executed." }), fallback);
	expect(unsent.details?.status === "error" && unsent.isError === true, "a pre-send failure keeps status:error").toBeTruthy();

	// Still a pending success state while under review (subsequent approval receipts keep their semantics).
	const pendingReply = await dispatchMemberRequest(
		request,
		emit,
		async () => ({ ok: false, text: "Submitted for approval", details: { status: "pending", requestId: "appr-1" } }),
		fallback,
	);
	expect(pendingReply.details?.status === "pending" && pendingReply.details?.ok === true, "a pending approval keeps the pending success state").toBeTruthy();
	// Review in progress keeps the existing receipt semantics: details.requestId is the request id (reply.details overrides the fallback); do not change it.
	expect(pendingReply.details?.requestId, "a pending approval keeps the existing approval-id semantics").toBe("appr-1");
});

it("rack-routing: a throwing abort must reset busy first, so a member reconnecting after the failure is not misjudged in-flight (release-dir is allowed)", async () => {
	// Defect site: `abortMember` only set `entry.busy = false` after the await, so when abort itself threw (broken pipe,
	// session already released) the reset was skipped and deliveries to that member after a reconnect queued forever as "still has an in-flight task".
	const { RackPool } = hostModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-abort-broken-"));
	trackTempDir(dir);
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	// The model request deliberately gets no reply: the member is busy after dispatch, and only abort can take it down.
	const server = createServer(async (request, response) => {
		for await (const _chunk of request) {
			// Keep the connection open without responding after reading the request.
		}
		void response;
	});
	const workdir = join(dir, "wt-1");
	mkdirSync(workdir, { recursive: true });
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const savedAbortHook = process.env.PI_STEWARD_DEBUG_ABORT_BROKEN;
	const pool = new RackPool({ cwd: dir, rackSize: 2, sessionsDir: join(dir, "sessions") });
	try {
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({
			providers: {
				stub: {
					baseUrl: `http://127.0.0.1:${portOf(server)}/v1`,
					api: "openai-completions",
					apiKey: "test",
					models: [{ id: "hang", reasoning: false }],
				},
			},
		}));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		// Inject an abort failure: it must happen before ensureMember (children inherit the spawn-time environment).
		process.env.PI_STEWARD_DEBUG_ABORT_BROKEN = "1";
		pool.bindSession("w1", join(dir, "sessions", "w1.jsonl"));
		pool.bindRole("w1", "worker", undefined, { codename: "Ari", model: "stub/hang", thinkingLevel: "low" });
		await pool.setMemberDir("w1", workdir);
		const rack = await pool.ensureMember("w1");
		const ack = await rack.send({ type: "prompt", name: "w1", text: "long task", promptId: "abort-broken-1" }, 10_000);
		expect(ack.queued, `tracked dispatch must acknowledge immediately: ${JSON.stringify(ack)}`).toBe(true);

		let abortError: string | undefined;
		try {
			await rack.send({ type: "abort", name: "w1" }, 10_000);
		} catch (error) {
			abortError = (error as Error).message;
		}
		expect(abortError?.includes("simulated abort failure"), `a throwing abort must reach the host verbatim: ${abortError}`).toBeTruthy();

		// busy must be reset by now: otherwise release-dir refuses with "member w1 still has an in-flight task or awaits one".
		const rel = await pool.releaseMemberDir("w1", workdir);
		expect(rel?.confirmed, `after a failed abort busy must already be reset and release-dir must be allowed: ${JSON.stringify(rel)}`).toBe(true);
	} finally {
		// Remove the abort fault hook before wrapping up: otherwise the abort in finally throws too and the child never gets to exit.
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		if (savedAbortHook === undefined) delete process.env.PI_STEWARD_DEBUG_ABORT_BROKEN;
		else process.env.PI_STEWARD_DEBUG_ABORT_BROKEN = savedAbortHook;
		// Close the hanging stub HTTP connection first so the child session aborts immediately instead of waiting on a 15s shutdown timeout.
		server.closeAllConnections();
		await pool.abort("w1").catch(() => undefined);
		// The temp directory may only be removed once the child process really exited: `shutdown()` merely initiates closing, and while the child is still writing
		// `rmSync` intermittently hits ENOTEMPTY (which made this case flaky).
		await pool.shutdownAndWait().catch(() => undefined);
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});

it("rack-routing: with a busy member's remaining round >60s the handover is not a false failure and persists exactly once; a real deadlock still fails at 900s", async () => {
	// Defect site: `receiveHandover` awaited `waitForIdle()` before persisting and only then acked, while the host only allows 60s; with a busy member holding >60s
	// the handover was misjudged as timed out, the message then persisted as usual, and the handover book re-delivered thinking it never arrived.
	const { RackPool } = hostModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-handover-budget-"));
	trackTempDir(dir);
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	const sessionFile = join(dir, "sessions", "w1.jsonl");
	const markerCount = (deliveryId: string): number => {
		if (!existsSync(sessionFile)) return 0;
		return (readFileSync(sessionFile, "utf8").match(new RegExp(`\\[steward-handover ${deliveryId}\\]`, "g")) ?? []).length;
	};
	// Model stub: gated by default with no reply, the turn ends only after `release()`, and the virtual clock treats it as "a slow round with >60s left".
	let holding = true;
	let waiters: Array<(value?: unknown) => void> = [];
	const requests: string[] = [];
	const server = createServer(async (request, response) => {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const body = JSON.parse(Buffer.concat(chunks).toString());
		const content = body.messages.at(-1)?.content as string | Array<{ text?: string }> | undefined;
		requests.push(typeof content === "string" ? content : (content ?? []).map((part) => part?.text ?? "").join("\n"));
		if (holding) await new Promise((resolve) => waiters.push(resolve));
		const frame = (data: Record<string, unknown>, finishReason: string | null): string => `data: ${JSON.stringify({ id: "handover-probe", object: "chat.completion.chunk", model: "handover-probe", choices: [{ index: 0, delta: data, finish_reason: finishReason }] })}\n\n`;
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(frame({ role: "assistant", content: "turn complete" }, null) + frame({}, "stop") + "data: [DONE]\n\n");
	});
	const release = () => {
		holding = false;
		const queued = waiters;
		waiters = [];
		for (const fn of queued) fn();
	};
	const workdir = join(dir, "wt-1");
	mkdirSync(workdir, { recursive: true });
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: join(dir, "sessions") });
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	try {
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		writeFileSync(join(agentDir, "models.json"), JSON.stringify({
			providers: { stub: { baseUrl: `http://127.0.0.1:${portOf(server)}/v1`, api: "openai-completions", apiKey: "test", models: [{ id: "gated", reasoning: false }] } },
		}));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		pool.bindSession("w1", sessionFile);
		pool.bindRole("w1", "worker", undefined, { codename: "Ari", model: "stub/gated", thinkingLevel: "low" });
		await pool.setMemberDir("w1", workdir);
		const rack = await pool.ensureMember("w1");
		const ack = await rack.send({ type: "prompt", name: "w1", text: "long task", promptId: "handover-slow-1" }, 10_000);
		expect(ack.queued, `tracked dispatch must acknowledge immediately: ${JSON.stringify(ack)}`).toBe(true);
		expect(await until(() => requests.length === 1, 10_000), "the model stub must have received the first turn request (the member is busy)").toBeTruthy();
		// Controllable clock: only RPC timers are recorded; advancing it 61 virtual seconds equals "the remaining round >60s and still not over".
		const timers: FakeTimer[] = [];
		timerHost.setTimeout = ((fn: (...args: unknown[]) => void, ms: number, ...args: unknown[]): FakeTimer => {
			const timer: FakeTimer = { fn, ms, args, cleared: false, unref: () => timer, hasRef: () => false, _idleTimeout: ms };
			timers.push(timer);
			return timer;
		}) as unknown;
		timerHost.clearTimeout = ((timer?: unknown): void => {
			if (timer && typeof timer === "object") (timer as FakeTimer).cleared = true;
			else realClearTimeout(timer as NodeJS.Timeout);
		}) as unknown;
		const tick = () => new Promise((resolve) => setImmediate(resolve));
		const advance = (ms: number): void => {
			for (const timer of timers) {
				if (timer.cleared || (timer.ms ?? 0) > ms) continue;
				timer.cleared = true;
				timer.fn?.(...(timer.args ?? []));
			}
		};
		// Real-time bounded poll (P1, review 7): the 900s write-budget timer only appears once the handover's IPC round-trip lands,
		// which under a 12-fork full `pnpm unit` run costs real milliseconds, while a bare `setImmediate` loop waits ≈0ms (run1/3 red
		// at the assertions below). Poll on the real clock with a ≤5s deadline and return as soon as the timer shows up (never sleeps
		// the whole budget, so the happy path stays fast), without weakening the assertion. `realSetTimeout` is the unpatched timer.
		const waitForHandoverTimer = async () => {
			const deadline = Date.now() + 5_000;
			for (;;) {
				const entry = [...rackState(rack).pending.values()].find((pending) => (pending.timer?.ms ?? pending.timer?._idleTimeout) === 900_000);
				if (entry) return entry;
				if (Date.now() >= deadline) return undefined;
				await new Promise((resolve) => realSetTimeout(resolve, 5));
			}
		};

		let outcome;
		const first = pool.insert("w1", "handover body one", "slow-d1");
		first.then(() => { outcome = "resolved"; }, (error) => { outcome = `rejected:${(error as Error).message}`; });
		expect(await waitForHandoverTimer(), "the handover must attach its own write-budget timer").toBeTruthy();
		advance(61_000);
		await tick();
		expect(outcome, `with a busy member's remaining round >60s the handover must not be a false failure: ${outcome}`).toBe(undefined);
		release();
		expect((await first), "the ack should return normally once the handover is persisted").toBe("");
		expect(outcome, "the handover ack must settle normally").toBe("resolved");
		expect(markerCount("slow-d1"), `a slow-round handover must persist exactly once: ${markerCount("slow-d1")} actually`).toBe(1);

		// The <60s idle path is unchanged: the member is idle, so the handover should persist quickly and still exactly once.
		expect((await pool.insert("w1", "handover body two", "slow-d2")), "an idle handover should acknowledge normally").toBe("");
		expect(markerCount("slow-d2"), `an idle handover must persist exactly once: ${markerCount("slow-d2")} actually`).toBe(1);

		// A real deadlock: gate one more round, run the virtual clock a full 900s, and the handover must fail on time with a receipt naming the entry and the cap.
		holding = true;
		const before = requests.length;
		const ack2 = await rack.send({ type: "prompt", name: "w1", text: "long task two", promptId: "handover-slow-2" }, 10_000);
		expect(ack2.queued, `the second dispatch must acknowledge immediately too: ${JSON.stringify(ack2)}`).toBe(true);
		for (let i = 0; i < 200 && requests.length === before; i += 1) {
			await new Promise((resolve) => realSetTimeout(resolve, 25));
		}
		expect(requests.length, "the second turn must have reached the model stub").toBeGreaterThan(before);
		const stuck = pool.insert("w1", "handover body three", "slow-d3");
		stuck.catch(() => undefined);
		expect(await waitForHandoverTimer(), "a deadlocked handover must attach its write-budget timer too").toBeTruthy();
		advance(900_000);
		const stuckError = await stuck.catch((error) => error);
		expect(stuckError instanceof Error, `a real deadlock must make the handover time out on schedule: ${stuckError}`).toBeTruthy();
		expect(stuckError.message.includes("timeout on sendPrompt(handover)"), `the timeout receipt must name the entry: ${stuckError.message}`).toBeTruthy();
		expect(stuckError.message.includes("after 900s"), `the timeout receipt must state the current limit: ${stuckError.message}`).toBeTruthy();
	} finally {
		timerHost.setTimeout = realSetTimeout;
		timerHost.clearTimeout = realClearTimeout;
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		release();
		await pool.abort("w1").catch(() => undefined);
		// The temp directory may only be removed once the child process really exited (`shutdown()` merely initiates closing).
		await pool.shutdownAndWait().catch(() => undefined);
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});

// P3: session entry RPCs no longer share the 900s default limit, a timeout receipt must name the entry and the current cap, and RPC timeout timers must not hold the process open.
/** A fake child: reads stdin only, never replies, and exits when it sees `shutdown`. */
const silentEntry = "process.stdin.setEncoding('utf8');\nprocess.stdin.on('data', (chunk) => { if (chunk.includes('shutdown')) process.exit(0); });\nprocess.stdin.resume();\n";

async function silentRack(label: string) {
	const dir = mkdtempSync(join(tmpdir(), `steward-${label}-`));
	trackTempDir(dir);
	const driver = join(dir, "entry-stub.mjs");
	writeFileSync(driver, silentEntry);
	const rack = new RackProcess(`rack-${label}`, dir, true, undefined, true, { execPath: process.execPath, entry: driver });
	return { rack, dir };
}

it("rack-routing: setDir/updateBinding/spawn each tighten their own limit, and a timeout receipt names the entry with the current cap", async () => {
	const { rack, dir } = await silentRack("entry-timeouts");
	const seen: Array<{ type?: string; timeoutMs?: number; timeoutLabel?: string }> = [];
	const realSend = rack.send.bind(rack);
	// Only the delivery arguments are hijacked; no frame is really sent, since all three entries' limits and labels are fixed in `send`'s arguments.
	rack.send = ((cmd: { type: string }, timeoutMs?: number, timeoutLabel?: string) => {
		seen.push({ type: cmd.type, timeoutMs, timeoutLabel });
		return Promise.resolve({});
	}) as unknown as typeof rack.send;
	try {
		await rack.spawnMember("m-entry");
		await rack.setDir("m-entry", join(dir, "wt"));
		await rack.updateBinding("m-entry");
		const pick = (type: string) => seen.find((entry) => entry.type === type);
		const spawn = must(pick("spawn"), "spawn frame");
		const cwd = must(pick("cwd"), "cwd frame");
		const rebind = must(pick("rebind"), "rebind frame");
		expect(spawn, "the spawn frame must be sent").toBeTruthy();
		expect(spawn.timeoutLabel, `a spawn timeout receipt must identify the entry: ${spawn.timeoutLabel}`).toBe("spawnMember(spawn)");
		expect(typeof spawn.timeoutMs === "number" && spawn.timeoutMs <= 60_000, `the spawn limit must be tightened to ≤60s: ${spawn.timeoutMs}`).toBeTruthy();
		expect(cwd.timeoutLabel, `a cwd timeout receipt must identify the entry: ${cwd.timeoutLabel}`).toBe("setDir(cwd)");
		expect(typeof cwd.timeoutMs === "number" && cwd.timeoutMs <= 30_000, `the setDir limit must be tightened to ≤30s: ${cwd.timeoutMs}`).toBeTruthy();
		expect(rebind.timeoutLabel, `a rebind timeout receipt must identify the entry: ${rebind.timeoutLabel}`).toBe("updateBinding(rebind)");
		expect(typeof rebind.timeoutMs === "number" && rebind.timeoutMs <= 15_000, `the updateBinding limit must be tightened to ≤15s: ${rebind.timeoutMs}`).toBeTruthy();
	} finally {
		rack.send = realSend;
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing: a sendPrompt delivery timeout receipt names the entry and states the current limit", async () => {
	const { rack, dir } = await silentRack("prompt-timeout");
	try {
		const error = await rack.send({ type: "hello" }, 1200, "sendPrompt(prompt result)").catch((err) => err);
		expect(error instanceof Error, `a fake child that never replies must time out: ${error}`).toBeTruthy();
		expect((error as Error).message.includes("timeout on sendPrompt(prompt result)"), `the receipt must name the entry: ${(error as Error).message}`).toBeTruthy();
		expect((error as Error).message.includes("(limit 1200ms)"), `the receipt must state the current limit: ${(error as Error).message}`).toBeTruthy();
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing: an ordinary prompt keeps the result budget, insert keeps the short budget, and the handover gives its write-through a separate long budget", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-prompt-budget-"));
	trackTempDir(dir);
	const { RackPool } = hostModule;
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: join(dir, "sessions") });
	const seen: Array<{ type?: string; timeoutMs?: number; timeoutLabel?: string }> = [];
	// Only the delivery arguments are captured; no frame is really sent, since all three entries' limits and labels are fixed in the send arguments.
	pool.ensureMember = (async () => ({
		send: (cmd: { type: string }, timeoutMs?: number, timeoutLabel?: string) => {
			seen.push({ type: cmd.type, timeoutMs, timeoutLabel });
			return Promise.resolve({ text: `${cmd.type}-ok` });
		},
	})) as unknown as typeof pool.ensureMember;
	try {
		expect((await pool.prompt("m", "await the result")), "an ordinary prompt should return the whole turn text").toBe("prompt-ok");
		expect((await pool.insert("m", "insert", undefined)), "insert should return the delivery acknowledge receipt").toBe("prompt-ok");
		expect((await pool.insert("m", "handover", "d1")), "the handover should return the ack").toBe("handover-ok");
		const result = must(seen.find((entry) => entry.type === "prompt" && entry.timeoutLabel === "sendPrompt(prompt result)"), "prompt result-budget frame");
		expect(result, `an ordinary prompt must carry the result-budget label: ${JSON.stringify(seen)}`).toBeTruthy();
		expect(result.timeoutMs, `the ordinary prompt result budget must stay 900s: ${result.timeoutMs}`).toBe(900_000);
		const insert = must(seen.find((entry) => entry.type === "prompt" && entry.timeoutLabel === "sendPrompt(insert)"), "insert delivery-ack frame");
		expect(insert, `insert must carry the delivery-ack label: ${JSON.stringify(seen)}`).toBeTruthy();
		expect(insert.timeoutMs, `the insert delivery ack must still be 60s: ${insert.timeoutMs}`).toBe(60_000);
		const handover = must(seen.find((entry) => entry.type === "handover"), "handover frame");
		expect(handover?.timeoutLabel, `the handover must carry the write-through label: ${JSON.stringify(handover)}`).toBe("sendPrompt(handover)");
		// The handover ack waits for the member to go idle before persisting, and a busy member's remaining round can exceed 60s: 60s would misjudge a legitimate handover as a false failure.
		expect(handover.timeoutMs, `the handover write budget must be on the same 900s scale as the insertAndWait wait: ${handover.timeoutMs}`).toBe(900_000);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing: an ordinary prompt still gets the whole turn result after 90 virtual seconds", async () => {
	const { rack, dir } = await silentRack("prompt-long-turn");
	const { RackPool } = hostModule;
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: join(dir, "sessions") });
	pool.ensureMember = async () => rack;
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	const timers: FakeTimer[] = [];
	try {
		// Controllable clock: only RPC timers are recorded and it never advances with real time; the budget is checked with a virtual 90s since the last call.
		timerHost.setTimeout = ((fn: (...args: unknown[]) => void, ms: number, ...args: unknown[]): FakeTimer => {
			const timer: FakeTimer = { fn, ms, args, cleared: false, unref: () => timer, hasRef: () => false, _idleTimeout: ms };
			timers.push(timer);
			return timer;
		}) as unknown;
		timerHost.clearTimeout = ((timer?: unknown): void => {
			if (timer && typeof timer === "object") (timer as FakeTimer).cleared = true;
			else realClearTimeout(timer as NodeJS.Timeout);
		}) as unknown;
		const promise = pool.prompt("m", "long turn");
		// With the red proof (the old 60s budget) this rejects; catch it first so shutdown does not surface it as an unhandled rejection masking the assertion.
		promise.catch(() => undefined);
		// ensure() starts the child only in send's microtask: let the delivery really attach to the RPC first, then inspect the timer.
		for (let tick = 0; tick < 20 && rackState(rack).pending.size === 0; tick += 1) await new Promise((resolve) => setImmediate(resolve));
		const promptEntry = [...rackState(rack).pending.entries()].find(([, pending]) => pending.timer?.ms === 900_000 || pending.timer?._idleTimeout === 900_000);
		if (!promptEntry) throw new Error("an ordinary prompt must attach the 900s result timer");
		const [promptId, promptPending] = promptEntry;
		const promptBudget = promptPending.timer?.ms ?? promptPending.timer?._idleTimeout ?? 0;
		expect(promptEntry, `an ordinary prompt must attach the 900s result timer: ${JSON.stringify([...rackState(rack).pending.values()].map((p) => p.timer?.ms ?? p.timer?._idleTimeout))}`).toBeTruthy();
		expect(promptBudget, "an ordinary prompt must not be judged by the 60s delivery budget: it must not expire within 90 virtual seconds").toBeGreaterThan(90_000);
		// The virtual clock does not follow real time: run the recorded time budget past 90 seconds before delivering one more frame.
		const elapsedVirtual = 90_000;
		for (const timer of timers) {
			if (timer.cleared || (timer.ms ?? 0) > elapsedVirtual) continue;
			// Settle only this round's prompt timer; the spawn RPC timer from the same send stays untouched so spawn is not judged timed out early.
			if (timer.ms !== promptBudget) continue;
			timer.fn?.(...(timer.args ?? []));
		}
		expect(rackState(rack).pending.has(promptId), "after 90 virtual seconds the ordinary prompt RPC must not be judged timed out").toBeTruthy();
		rackState(rack).handleLine(JSON.stringify({ type: "reply", id: promptId, ok: true, data: { text: "late but valid" } }));
		expect((await promise), `a long-turn result should come back verbatim: ${await promise}`).toBe("late but valid");
	} finally {
		timerHost.setTimeout = realSetTimeout;
		timerHost.clearTimeout = realClearTimeout;
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing: an explorer prompt queued behind distillation survives the 60s ack cap (virtual clock)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-explorer-prompt-ack-"));
	trackTempDir(dir);
	const { RackPool } = hostModule;
	const pool = new RackPool({ cwd: dir, rackSize: 2, sessionsDir: join(dir, "sessions") });
	pool.bindRole("e1", "explorer", undefined, { codename: "Echo" });
	pool.bindRole("w1", "worker", undefined, { codename: "Ada" });
	const rackFor = (member: string) =>
		(pool as unknown as { rackFor(m: string): InstanceType<typeof hostModule.RackProcess> }).rackFor(member);
	const explorerRack = rackFor("e1");
	const workerRack = rackFor("w1");
	const framesOf = (rack: InstanceType<typeof hostModule.RackProcess>): Array<Record<string, unknown>> => {
		const frames: Array<Record<string, unknown>> = [];
		rackState(rack).child = {
			exitCode: null,
			signalCode: null,
			kill: () => true,
			stdin: {
				write: (chunk: string) => {
					for (const line of String(chunk).split("\n").filter(Boolean)) {
						try {
							frames.push(JSON.parse(line) as Record<string, unknown>);
						} catch {
							// Only complete JSON frames matter for this case.
						}
					}
					return true;
				},
			},
		};
		return frames;
	};
	const explorerFrames = framesOf(explorerRack);
	const workerFrames = framesOf(workerRack);
	pool.ensureMember = (async (name: string) => (name === "e1" ? explorerRack : workerRack)) as unknown as typeof pool.ensureMember;

	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	const timers: FakeTimer[] = [];
	try {
		// Controllable clock: only RPC/wait timers are recorded and never advance with real time.
		timerHost.setTimeout = ((fn: (...args: unknown[]) => void, ms: number, ...args: unknown[]): FakeTimer => {
			const timer: FakeTimer = { fn, ms, args, cleared: false, unref: () => timer, hasRef: () => false, _idleTimeout: ms };
			timers.push(timer);
			return timer;
		}) as unknown;
		timerHost.clearTimeout = ((timer?: unknown): void => {
			if (timer && typeof timer === "object") (timer as FakeTimer).cleared = true;
			else realClearTimeout(timer as NodeJS.Timeout);
		}) as unknown;

		const runExplorer = pool.runTask("e1", "queued behind distillation", 300_000);
		runExplorer.catch(() => undefined);
		for (let tick = 0; tick < 20 && rackState(explorerRack).pending.size === 0; tick += 1) {
			await new Promise((resolve) => setImmediate(resolve));
		}
		const promptEntry = [...rackState(explorerRack).pending.entries()][0];
		expect(promptEntry, "the explorer prompt RPC must be attached").toBeTruthy();
		const [promptRpcId, promptPending] = promptEntry!;
		const promptBudget = promptPending.timer?.ms ?? promptPending.timer?._idleTimeout ?? 0;
		// Explorer distillation may hold the prompt ack for its extended 120s budget; the old 60s cap must not apply.
		expect(promptBudget, `an explorer prompt ack must cover the extended distillation budget: ${promptBudget}`).toBeGreaterThan(120_000);

		// Drive 90 virtual seconds: the old 60s cap would time out and fail the queued prompt while the rack still executes it.
		for (const timer of timers) {
			if (timer.cleared || (timer.ms ?? 0) > 90_000) continue;
			timer.fn?.(...(timer.args ?? []));
		}
		expect(rackState(explorerRack).pending.has(promptRpcId), "after 90 virtual seconds the queued explorer prompt must still be pending").toBe(true);
		const promptFrame = explorerFrames.find((frame) => frame.type === "prompt");
		expect(promptFrame?.promptId, "the explorer prompt frame must carry a promptId").toBeTruthy();
		rackState(explorerRack).handleLine(JSON.stringify({ type: "reply", id: promptRpcId, ok: true, data: { queued: true } }));
		rackState(explorerRack).handleLine(
			JSON.stringify({
				type: "event",
				name: "e1",
				event: { kind: "settled", id: promptFrame!.promptId, generation: 1, text: "done-after-distill" },
			}),
		);
		const explorerOutcome = await runExplorer;
		expect(explorerOutcome.status, `the queued explorer prompt must settle normally: ${JSON.stringify(explorerOutcome)}`).toBe("done");
		expect(explorerOutcome.text).toBe("done-after-distill");

		// Non-explorer tracked prompts keep the original 60s delivery cap (no unrelated timeout changed).
		timers.length = 0;
		const runWorker = pool.runTask("w1", "ordinary worker task", 300_000);
		runWorker.catch(() => undefined);
		for (let tick = 0; tick < 20 && rackState(workerRack).pending.size === 0; tick += 1) {
			await new Promise((resolve) => setImmediate(resolve));
		}
		const workerEntry = [...rackState(workerRack).pending.entries()][0];
		expect(workerEntry, "the worker prompt RPC must be attached").toBeTruthy();
		const workerBudget = workerEntry![1].timer?.ms ?? workerEntry![1].timer?._idleTimeout ?? 0;
		expect(workerBudget, `a non-explorer prompt ack must stay at 60s: ${workerBudget}`).toBe(60_000);
		const workerFrame = workerFrames.find((frame) => frame.type === "prompt");
		rackState(workerRack).handleLine(JSON.stringify({ type: "reply", id: workerEntry![0], ok: true, data: { queued: true } }));
		rackState(workerRack).handleLine(
			JSON.stringify({
				type: "event",
				name: "w1",
				event: { kind: "settled", id: workerFrame!.promptId, generation: 1, text: "worker-done" },
			}),
		);
		const workerOutcome = await runWorker;
		expect(workerOutcome.status).toBe("done");
	} finally {
		timerHost.setTimeout = realSetTimeout;
		timerHost.clearTimeout = realClearTimeout;
		rackState(explorerRack).child = undefined;
		rackState(workerRack).child = undefined;
		await pool.shutdownAndWait().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("rack-routing: the RPC timeout timer is unref'd so it no longer keeps the process alive for a dispatch", async () => {
	const { rack, dir } = await silentRack("timer-unref");
	try {
		// A 900s dispatch: under the old code this timer was ref'd, so the process could not exit until it fired.
		const send = rack.send({ type: "hello" }, 900_000, "sendPrompt(prompt)");
		// Attach a handler for the possible rejection first: shutdown -> failAll rejects it synchronously, and an unhandled one would become an unhandled rejection.
		const settled = send.catch(() => undefined);
		const pending = [...rackState(rack).pending.values()].at(-1);
		expect(pending, "send must leave one pending entry").toBeTruthy();
		expect(pending?.timer?.hasRef?.(), "the RPC timeout timer must be unref'd, otherwise a dispatch nobody answers drags the foreground process to its timeout").toBe(false);
		await rack.shutdown();
		await settled;
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

