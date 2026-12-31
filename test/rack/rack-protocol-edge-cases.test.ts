import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as hostModule from "../../src/rack/host.ts";
import { RackPool, RackProcess } from "../../src/rack/host.ts";
import {
	type ClosingTurnSeal,
	MAX_PROTOCOL_FRAME_CHARS,
	redactSessionMessageForPersistence,
	sealDeliveredTurn,
	shouldDeferAndSealDoneReport,
	shouldFinishTurnEarly,
} from "../../src/rack/rack-protocol.ts";
import { redactCommandSecrets } from "../../src/workflow/report.ts";
import { extractAssistantAction } from "../../src/rack/trace-extract.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { isProcessAlive } from "../helpers/process-tree.ts";
import { poolState, rackState } from "./_rack-internals.ts";

describe("host-setdir-registration", () => {
	const TIMEOUT = "timeout on setDir(cwd) after 30s";

	/** Private `send`/`dirs` handles of `RackProcess` this case drives (the receiver timeout cannot be produced without stubbing the writer). */
	interface RackProbe {
		send(frame: unknown, timeoutMs?: number, label?: string): Promise<unknown>;
		handleLine(line: string): void;
		failAll(reason: string): void;
		dirs: Map<string, { cwd: string; worktreeLock?: string }>;
		child: Partial<ChildProcess> | undefined;
	}

	it("setDir: waits on host while member is in an active turn, refreshes on activity, and issues cwd once idle", async () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-setdir-wait-idle-")));
		const rack = new RackProcess("rack-1", dir);
		const probe = rack as unknown as RackProbe;
		const wanted = join(dir, "worktrees", "t-rework");
		const lockFile = join(dir, "worktrees", "t-rework.json");
		rackState(rack).spawned.add("w1");
		probe.child = { exitCode: null, signalCode: null };
		const sent: Array<{ frame: unknown; timeoutMs?: number; label?: string }> = [];
		probe.send = async (frame, timeoutMs, label) => {
			sent.push({ frame, timeoutMs, label });
			return { ok: true };
		};
		try {
			// Member starts an untracked talk turn (e.g. an 80s bash investigation loop).
			probe.handleLine(JSON.stringify({ type: "event", name: "w1", event: { kind: "agent_start" } }));
			probe.handleLine(JSON.stringify({ type: "event", name: "w1", event: { kind: "tool_start", tool: "bash" } }));

			let resolved = false;
			const setDirPromise = rack.setDir("w1", wanted, lockFile).then(() => {
				resolved = true;
			});

			// Yield a few ticks: `cwd` must NOT be sent yet while w1 is actively running.
			await new Promise((r) => setTimeout(r, 25));
			expect(sent, "cwd frame must wait while the member turn is active").toHaveLength(0);
			expect(resolved).toBe(false);

			// Additional tool activity keeps w1 busy without dispatching cwd prematurely.
			probe.handleLine(JSON.stringify({ type: "event", name: "w1", event: { kind: "tool_end", tool: "bash" } }));
			await new Promise((r) => setTimeout(r, 15));
			expect(sent).toHaveLength(0);

			// Once the turn settles, setDir immediately dispatches cwd with the intact 30s timeout budget.
			probe.handleLine(JSON.stringify({ type: "event", name: "w1", event: { kind: "agent_end" } }));
			await setDirPromise;
			expect(resolved).toBe(true);
			expect(sent).toHaveLength(1);
			expect(sent[0]?.timeoutMs).toBe(30_000);
			expect(sent[0]?.label).toBe("setDir(cwd)");
			expect(probe.dirs.get("w1")).toEqual({ cwd: wanted, worktreeLock: lockFile });
		} finally {
			rack.shutdown();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("setDir: retry and compaction events refresh live activity and keep the member busy until agent_end", async () => {
		const dir = trackTempDir(
			mkdtempSync(join(tmpdir(), "ordon-setdir-wait-retry-compaction-")),
		);
		const rack = new RackProcess("rack-1", dir);
		const probe = rack as unknown as RackProbe;
		const wanted = join(dir, "worktrees", "t-compact");
		rackState(rack).spawned.add("w1");
		probe.child = { exitCode: null, signalCode: null };
		const sent: Array<{ frame: unknown; timeoutMs?: number; label?: string }> = [];
		probe.send = async (frame, timeoutMs, label) => {
			sent.push({ frame, timeoutMs, label });
			return { ok: true };
		};
		vi.useFakeTimers();
		try {
			probe.handleLine(JSON.stringify({ type: "event", name: "w1", event: { kind: "agent_start" } }));
			let resolved = false;
			const setDirPromise = rack.setDir("w1", wanted).then(() => {
				resolved = true;
			});

			await vi.advanceTimersByTimeAsync(100_000);
			expect(sent, "cwd frame must wait while the member is active").toHaveLength(0);

			// Compaction and retry events are live activity: each one must refresh the 180s inactivity timer so the
			// wait never trips while the member keeps making progress (700s elapsed across recurring events).
			for (const kind of [
				"compaction_start",
				"compaction_end",
				"retry_start",
				"retry_end",
				"compaction_start",
				"retry_start",
			]) {
				probe.handleLine(JSON.stringify({ type: "event", name: "w1", event: { kind } }));
				await vi.advanceTimersByTimeAsync(100_000);
				expect(sent, `cwd frame must not be sent on ${kind}`).toHaveLength(0);
				expect(resolved, `member must stay busy across ${kind}`).toBe(false);
			}

			probe.handleLine(JSON.stringify({ type: "event", name: "w1", event: { kind: "agent_end" } }));
			await setDirPromise;
			expect(resolved).toBe(true);
			expect(sent).toHaveLength(1);
			expect(sent[0]?.timeoutMs).toBe(30_000);
			expect(sent[0]?.label).toBe("setDir(cwd)");
			expect(probe.dirs.get("w1")?.cwd).toBe(wanted);
		} finally {
			vi.useRealTimers();
			rack.shutdown();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("setDir: waits for member_rpc turn (e.g. deferred worktree init) and unblocks cleanly on rack failure", async () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-setdir-wait-rpc-")));
		const rack = new RackProcess("rack-1", dir);
		const probe = rack as unknown as RackProbe;
		const wanted = join(dir, "worktrees", "dept-repair");
		rackState(rack).spawned.add("mira");
		probe.child = { exitCode: null, signalCode: null };
		let sentFrames = 0;
		probe.send = async () => {
			sentFrames += 1;
			return { ok: true };
		};
		try {
			// Manager fires a member_rpc (e.g. worktree init) inside its own turn without a preceding agent_start in this test.
			probe.handleLine(
				JSON.stringify({
					type: "member_rpc",
					rpcId: "rpc-1",
					name: "mira",
					request: { kind: "worktree", action: "init" },
				}),
			);
			const pending = rack.setDir("mira", wanted);
			await new Promise((r) => setTimeout(r, 20));
			expect(sentFrames, "deferred setDir must wait while manager is still inside its member_rpc turn").toBe(0);

			// Rack failure while waiting must wake the waiter cleanly rather than leaving it hanging.
			rackState(rack).spawned.clear();
			probe.failAll("rack died");
			await pending;
			expect(sentFrames, "cwd must not be sent after the session was cleared by a crash").toBe(0);
			expect(probe.dirs.get("mira")?.cwd).toBe(wanted);
		} finally {
			rack.shutdown();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("setDir: registers the wanted directory before the cwd frame, so a timeout keeps the ghost traceable", async () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-setdir-register-")));
		const rack = new RackProcess("rack-1", dir);
		const probe = rack as unknown as RackProbe;
		const wanted = join(dir, "worktrees", "t-ghost");
		const lockFile = join(dir, "worktrees", "t-ghost.json");
		rackState(rack).spawned.add("w1");
		let frames = 0;
		probe.send = async () => {
			frames += 1;
			throw new Error(TIMEOUT);
		};
		try {
			await expect(rack.setDir("w1", wanted, lockFile)).rejects.toThrow(TIMEOUT);
			expect(frames, "the cwd frame must actually be attempted").toBe(1);
			expect(probe.dirs.get("w1"), "a timed-out switch must still leave the wanted directory registered").toEqual({
				cwd: wanted,
				worktreeLock: lockFile,
			});
		} finally {
			rack.shutdown();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("setMemberDir: keeps the member registration across a timed-out cwd frame and releaseMemberDir clears it", async () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-memberdir-register-")));
		const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: join(dir, "sessions") });
		const wanted = join(dir, "worktrees", "t-ghost");
		let releaseDirCalls = 0;
		const fakeRack = {
			name: "rack-1",
			isUp: true,
			setDir: async () => {
				throw new Error(TIMEOUT);
			},
			releaseDir: async () => {
				releaseDirCalls += 1;
			},
			forgetDir: () => {},
			reportCrashBeforeDeath: async () => {},
		};
		poolState(pool).racks.set("rack-1", fakeRack as unknown as RackProcess);
		poolState(pool).memberRack.set("w1", "rack-1");
		try {
			await expect(pool.setMemberDir("w1", wanted, join(dir, "worktrees", "t-ghost.json"))).rejects.toThrow(TIMEOUT);
			expect(pool.memberDir("w1"), "a timed-out cwd switch must stay registered so a later merge can release the ghost lock").toBe(wanted);
			expect([...pool.memberDirRegistrations()], "the registration must be enumerable for the worktree coordinator").toContainEqual([
				"w1",
				wanted,
			]);

			const released = await pool.releaseMemberDir("w1", wanted);
			expect(released?.confirmed, `the fake child confirms the release: ${JSON.stringify(released)}`).toBe(true);
			expect(releaseDirCalls, "releaseMemberDir must actually send release-dir").toBe(1);
			expect(pool.memberDir("w1"), "a confirmed release clears the registration").toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("host-settled-removed", () => {
	/**
	 * #21: `Host.settled()` was a text-only wrapper (it collapsed "turn finished silently" into "", read the session's last
	 * assistant text and had no production caller), so it is removed rather than kept as a second, conflicting contract.
	 * The surviving text-only wrapper is `insertAndWait`, which stays honest by throwing on `failed` and never inventing
	 * text for `unknown`.
	 */
	it("Host.settled is removed and insertAndWait stays aligned with the TaskOutcome contract", async () => {
		expect("settled" in RackPool.prototype, "the dead text-only settled() wrapper must not come back").toBe(false);
		expect(typeof RackPool.prototype.runTask, "runTask remains the single outcome-bearing entry").toBe("function");
		expect(typeof RackPool.prototype.insertAndWait, "insertAndWait remains the text-only convenience wrapper").toBe("function");

		const insertAndWait = RackPool.prototype.insertAndWait;
		const fake = (outcomes: Array<{ status: "done" | "unknown" | "failed"; text: string; error?: string }>): RackPool =>
			({
				runTask: async () => outcomes.shift()!,
			}) as unknown as RackPool;

		await expect(insertAndWait.call(fake([{ status: "done", text: "real body" }]), "w1", "go")).resolves.toBe("real body");
		await expect(insertAndWait.call(fake([{ status: "unknown", text: "" }]), "w1", "go"), "a silent turn must not be reported as text").resolves.toBe("");
		await expect(
			insertAndWait.call(fake([{ status: "failed", text: "", error: "rack exploded" }]), "w1", "go"),
			"a failed turn must throw instead of collapsing into an empty string",
		).rejects.toThrow("rack exploded");
	});
});

describe("rack-frame-cap-shared", () => {
	const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

	async function until(predicate: () => boolean, timeoutMs: number, stepMs = 20): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return true;
			await sleep(stepMs);
		}
		return predicate();
	}

	it("rack frame cap: host re-exports the same single-frame limit the rack uses", () => {
		expect(hostModule.MAX_PROTOCOL_FRAME_CHARS).toBe(MAX_PROTOCOL_FRAME_CHARS);
	});

	it("rack frame cap: host rejects an over-cap outbound frame without writing it, leaving the rack and another member session alive", async () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-rack-cap-shared-")));
		const agentDir = join(dir, "agent");
		mkdirSync(agentDir);
		const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		const sessionsDir = join(dir, "sessions");
		// Two members share one rack process (rackSize 2), so a killed rack would take both sessions down.
		const pool = new RackPool({ cwd: dir, rackSize: 2, sessionsDir });
		pool.bindSession("w1", join(sessionsDir, "w1.jsonl"));
		pool.bindRole("w1", "worker", undefined, { codename: "Ari" });
		pool.bindSession("w2", join(sessionsDir, "w2.jsonl"));
		pool.bindRole("w2", "worker", undefined, { codename: "Bo" });
		let pid: number | undefined;
		try {
			const rack1 = await pool.ensureMember("w1");
			const rack2 = await pool.ensureMember("w2");
			expect(rack2, "both members must be hosted by the same rack process").toBe(rack1);
			pid = rackState(rack1).child?.pid;
			expect(typeof pid, "the rack child process must be up with a pid").toBe("number");

			const before = await rack1.send({ type: "status", name: "w1" }, 15_000);
			expect(before.busy, "the member starts idle").toBe(false);

			const rejected = await rack1
				.send(
					{
						type: "say",
						name: "w1",
						text: "x".repeat(MAX_PROTOCOL_FRAME_CHARS + 1_024),
					},
					20_000,
				)
				.then(
					() => null,
					(error: Error) => error,
				);
			expect(rejected, "the over-cap frame must be rejected explicitly").toBeInstanceOf(Error);
			expect(
				rejected?.message,
				`the rejection must name the shared cap: ${rejected?.message}`,
			).toContain(String(MAX_PROTOCOL_FRAME_CHARS));
			expect(
				rejected?.message,
				`the rejection must say the frame was not sent: ${rejected?.message}`,
			).toMatch(/not sent/);

			// The pipe must not have received the offending frame, so the same child process stays up and no crash is reported.
			expect(rack1.isUp, "the rack process must stay alive").toBe(true);
			expect(rackState(rack1).child?.pid, "the rack process must not be restarted").toBe(pid);
			expect(rackState(rack1).spawned.has("w1") && rackState(rack1).spawned.has("w2"), "both member sessions must stay spawned").toBe(true);

			// Another member session in the same rack still works normally.
			const other = await rack1.send({ type: "status", name: "w2" }, 15_000);
			expect(other.busy, "the other member session is unaffected").toBe(false);
			const receipt = await rack1.send({ type: "say", name: "w2", text: "[ordon-receipt] still alive" }, 15_000);
			expect(receipt.appended, "the other member session still accepts RPCs").toBe(true);
			const status = await rack1.send({ type: "status", name: "w1" }, 15_000);
			expect(status.busy, "the original member session is still idle and usable").toBe(false);
		} finally {
			await pool.abort("w1").catch(() => undefined);
			await pool.abort("w2").catch(() => undefined);
			await pool.shutdownAndWait().catch(() => undefined);
			if (pid !== undefined) {
				const childPid = pid;
				expect(await until(() => !isProcessAlive(childPid), 5_000), `the rack child ${childPid} must not outlive the case`).toBe(true);
			}
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
			rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		}
	});
});

describe("rack-protocol-seal", () => {
	it("rack-protocol seal: an active delivery still seals when a queued rework is waiting for activation", () => {
		const openTasks = [
			{ taskId: "t-active", state: "active" },
			{ taskId: "t-queued", state: "queued" },
		];
		expect(
			shouldDeferAndSealDoneReport({ busy: true, escalate: false, taskId: "t-active", openTasks }),
			"a queued rework is only activated after the turn settles, so report(done) must still defer and seal",
		).toBe(true);

		const seal: ClosingTurnSeal = { generation: 1 };
		expect(
			sealDeliveredTurn(seal, 1, "t-active", { busy: true, openTasks }),
			"a queued rework must not prevent the RPC deliver from sealing the closing turn",
		).toBe(true);
		expect(seal.doneSealedTaskId).toBe("t-active");
	});

	it("rack-protocol seal: another active or unstated-state task keeps the turn open", () => {
		expect(
			shouldDeferAndSealDoneReport({
				busy: true,
				escalate: false,
				taskId: "t-1",
				openTasks: [
					{ taskId: "t-1", state: "active" },
					{ taskId: "t-2", state: "active" },
				],
			}),
		).toBe(false);

		const seal: ClosingTurnSeal = { generation: 1 };
		expect(
			sealDeliveredTurn(seal, 1, "t-1", {
				busy: true,
				openTasks: [
					{ taskId: "t-1", state: "active" },
					{ taskId: "t-2" },
				],
			}),
		).toBe(false);
		expect(seal.doneSealedTaskId).toBeUndefined();
	});

	it("shouldFinishTurnEarly: ends turn after paired bookkeeping + wait() unless a sibling tool errored, and always ends after terminal deliver", () => {
		// Regression (context-loom 1227 fix-lead): pairing `plan` + `board` + `wait` in one assistant message must end
		// the turn via `finishTurn` instead of starting a stop-tail `turn_start` that wipes `entry.wait` and falsely
		// fails the manager's workflow step with "Step turn ended without calling deliver."
		expect(
			shouldFinishTurnEarly({
				doneSealedTaskId: undefined,
				hasPendingWait: true,
				toolResults: [{ isError: false }, { isError: false }, { isError: false }],
			}),
		).toBe(true);
		expect(
			shouldFinishTurnEarly({
				doneSealedTaskId: undefined,
				hasPendingWait: true,
				toolResults: undefined,
			}),
		).toBe(true);
		// If a sibling tool in the same batch errored, do NOT park silently — let the model see the error and recover.
		expect(
			shouldFinishTurnEarly({
				doneSealedTaskId: undefined,
				hasPendingWait: true,
				toolResults: [{ isError: true }, { isError: false }],
			}),
		).toBe(false);
		// Without pending wait or sealed deliver, normal continuation stays intact.
		expect(
			shouldFinishTurnEarly({
				doneSealedTaskId: undefined,
				hasPendingWait: false,
				toolResults: [{ isError: false }],
			}),
		).toBe(false);
		// Sealed terminal deliver still ends the turn regardless of earlier non-terminal tool results.
		expect(
			shouldFinishTurnEarly({
				doneSealedTaskId: "t-1",
				hasPendingWait: false,
				toolResults: [{ isError: true }, { isError: false }],
			}),
		).toBe(true);
	});
});

describe("rack-stale-stdout", () => {
	const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

	async function until(predicate: () => boolean, timeoutMs: number, stepMs = 20): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return true;
			await sleep(stepMs);
		}
		return predicate();
	}

	it("rack-host: late stdout bytes from a dead generation cannot pollute the respawned generation's first frame", async () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-rack-stale-stdout-")));
		const savedCrashLog = process.env.PI_ORDON_CRASH_LOG;
		process.env.PI_ORDON_CRASH_LOG = join(dir, "crash.log");
		const rack = new RackProcess("rack-stale-stdout", dir);
		let firstPid: number | undefined;
		let secondPid: number | undefined;
		try {
			const hello = await rack.send({ type: "hello" }, 20_000);
			expect(typeof hello.pid, `the first generation must start: ${JSON.stringify(hello)}`).toBe("number");
			const firstChild = rackState(rack).child as unknown as ChildProcess;
			firstPid = firstChild.pid;
			const oldStdout = firstChild.stdout;
			expect(oldStdout, "a real rack child must expose stdout").toBeTruthy();
			if (!oldStdout) throw new Error("the rack child has no stdout stream");

			// The first generation leaves an unterminated frame in the host buffer before dying.
			oldStdout.emit("data", '{"id":"stale","type":"reply","ok":true,"data":');
			expect(rackState(rack).buffer).toBe('{"id":"stale","type":"reply","ok":true,"data":');

			await rack.reportCrashBeforeDeath(rack.name);
			expect(rackState(rack).buffer, "reportCrashBeforeDeath must clear the old buffer").toBe("");
			expect(
				await until(() => {
					const child = rackState(rack).child;
					return child !== undefined && typeof child.pid === "number" && child.pid !== firstPid;
				}, 20_000),
				"the rack must respawn after reportCrashBeforeDeath",
			).toBe(true);
			const secondChild = rackState(rack).child as unknown as ChildProcess;
			secondPid = secondChild.pid;

			// A late data event from the dead generation's old pipe arrives after the new generation is already running.
			oldStdout.emit("data", '{"id":"late-stale","type":"reply"');
			expect(rackState(rack).buffer, "old-generation stdout bytes must not enter the new generation's buffer").toBe("");

			// The respawned generation is a fresh `node --experimental-strip-types rack.ts` cold start, exactly like the first hello above
			// (measured 1.5-2.0s idle and 4-5s+ with concurrent forks under load). Use the same 20s handshake budget as the first hello
			// and the other respawn cases (`_rack-routing-fixture.ts` RACK_HANDSHAKE_MS, `rack-protocol-bounds.test.ts`), so a loaded host cannot fake a hang.
			const next = await rack.send({ type: "hello" }, 20_000);
			expect(typeof next.pid, `the new generation must answer hello: ${JSON.stringify(next)}`).toBe("number");
			expect(next.pid, "hello must come from the new generation").toBe(secondPid);
			expect(next.pid).not.toBe(firstPid);
		} finally {
			await rack.shutdown().catch(() => undefined);
			for (const pid of [firstPid, secondPid]) {
				if (typeof pid === "number") {
					expect(await until(() => !isProcessAlive(pid), 5_000), `the rack child ${pid} must not outlive the case`).toBe(true);
				}
			}
			if (savedCrashLog === undefined) delete process.env.PI_ORDON_CRASH_LOG;
			else process.env.PI_ORDON_CRASH_LOG = savedCrashLog;
			rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		}
	});
});

describe("trace-extract-batch-task-id", () => {
	it("rack/trace-extract batch finish calls: finish_wf items, legacy finish_task items, and legacy id arrays all keep taskId", () => {
		const action = extractAssistantAction({
			role: "assistant",
			content: [
				{
					type: "toolCall",
					name: "finish_wf",
					arguments: { items: [{ wfId: "wf-1", summary: "secret-summary" }, { wfId: "wf-2", merge: true }], merge: true },
				},
				{
					type: "toolCall",
					name: "finish_task",
					arguments: { items: [{ taskId: "t-1", summary: "secret-legacy-body" }, { taskId: "t-2" }] },
				},
				{
					type: "toolCall",
					name: "finish_task",
					arguments: { items: [{ taskId: "t-3", merge: true }] },
				},
				{ type: "toolCall", name: "finish_task", arguments: { taskIds: ["t-4", "t-5"] } },
				{ type: "toolCall", name: "finish_wf", arguments: { wfIds: ["wf-3", "wf-4"] } },
				{ type: "toolCall", name: "finish_task", arguments: { taskId: "t-6" } },
			],
		});

		expect(action.toolCalls[0]).toMatchObject({ name: "finish_wf", subAction: "merge", taskId: "wf-1,wf-2" });
		expect(action.toolCalls[1]).toMatchObject({ name: "finish_task", subAction: "batch", taskId: "t-1,t-2" });
		expect(action.toolCalls[2]).toMatchObject({ name: "finish_task", subAction: "batch_merge", taskId: "t-3" });
		expect(action.toolCalls[3]).toMatchObject({ name: "finish_task", subAction: "batch", taskId: "t-4,t-5" });
		expect(action.toolCalls[4]).toMatchObject({ name: "finish_wf", subAction: "batch", taskId: "wf-3,wf-4" });
		expect(action.toolCalls[5]).toMatchObject({ name: "finish_task", taskId: "t-6" });

		// Only redacted ids/labels may be persisted: raw summaries and item payloads never leak into the trace.
		const serialized = JSON.stringify(action);
		expect(serialized).not.toContain("secret-summary");
		expect(serialized).not.toContain("secret-legacy-body");
	});
});

describe("rack-manager-worker-tier-isolation", () => {
	it("places managers into dedicated manager-tier racks isolated from worker/reviewer/explorer racks and migrates across promotions/demotions", async () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-rack-tier-")));
		const sessionsDir = join(dir, "sessions");
		const pool = new RackPool({ cwd: dir, rackSize: 6, sessionsDir, ordonRoot: join(dir, ".pi", "ordon") });
		const internal = pool as unknown as {
			racks: Map<string, RackProcess>;
			rackFor(name: string): RackProcess;
			ensureBoundMember(name: string): Promise<RackProcess>;
			hasPendingBindingWork(name: string): boolean;
		};
		try {
			pool.bindRole("w1", "worker", "worker prompt");
			pool.bindRole("r1", "reviewer", "reviewer prompt");
			pool.bindRole("m1", "manager", "manager prompt");
			pool.bindRole("m2", "manager", "manager prompt");
			pool.bindRole("e1", "explorer", "explorer prompt");

			const w1Rack = internal.rackFor("w1");
			const r1Rack = internal.rackFor("r1");
			const m1Rack = internal.rackFor("m1");
			const m2Rack = internal.rackFor("m2");
			const e1Rack = internal.rackFor("e1");

			expect(w1Rack.roleTier).toBe("worker");
			expect(r1Rack.name).toBe(w1Rack.name);
			expect(m1Rack.roleTier).toBe("manager");
			expect(m1Rack.name).toMatch(/^rack-mgr-/);
			expect(m1Rack.name).not.toBe(w1Rack.name);
			expect(m2Rack.name).toBe(m1Rack.name);
			expect(e1Rack.roleTier).toBe("worker");
			expect(e1Rack.allowBili).toBe(false);
			expect(e1Rack.name).not.toBe(m1Rack.name);
			expect(e1Rack.name).not.toBe(w1Rack.name);

			// bindSession before bindRole("manager") releases the provisional worker slot immediately while unspawned
			pool.bindSession("m3", join(sessionsDir, "m3", "session.jsonl"));
			expect(pool.rackOf("m3")).toBe(w1Rack.name);
			pool.bindRole("m3", "manager", "manager prompt");
			expect(pool.rackOf("m3")).toBeUndefined();
			const m3Rack = internal.rackFor("m3");
			expect(m3Rack.roleTier).toBe("manager");
			expect(m3Rack.name).toBe(m1Rack.name);

			// Promoting a live worker to manager migrates off the worker rack onto the manager rack once idle
			let droppedFromWorker = false;
			const liveWorkerInternals = w1Rack as unknown as {
				spawned: Set<string>;
				dropSession: (name: string) => Promise<boolean>;
				memberBindingReadiness: (name: string) => Promise<{ rebind: boolean; migrate: boolean }>;
			};
			liveWorkerInternals.spawned.add("w1");
			Object.defineProperty(w1Rack, "isUp", { configurable: true, get: () => true });
			liveWorkerInternals.memberBindingReadiness = async () => ({ rebind: true, migrate: true });
			liveWorkerInternals.dropSession = async (name: string) => {
				if (name === "w1") droppedFromWorker = true;
				liveWorkerInternals.spawned.delete(name);
				return true;
			};
			(m1Rack as unknown as { spawnMember: (name: string) => Promise<void> }).spawnMember = async () => {};

			pool.bindRole("w1", "manager", "promoted manager");
			expect(internal.hasPendingBindingWork("w1")).toBe(true);
			const migrated = await internal.ensureBoundMember("w1");
			expect(droppedFromWorker).toBe(true);
			expect(migrated.roleTier).toBe("manager");
			expect(migrated.name).toBe(m1Rack.name);
			expect(pool.rackOf("w1")).toBe(m1Rack.name);

			// Demoting a live manager back to worker while busy defers migration without aborting the live turn
			const liveMgrInternals = m1Rack as unknown as {
				spawned: Set<string>;
				memberBindingReadiness: (name: string) => Promise<{ rebind: boolean; migrate: boolean }>;
				updateBinding: (name: string) => Promise<boolean>;
			};
			liveMgrInternals.spawned.add("w1");
			Object.defineProperty(m1Rack, "isUp", { configurable: true, get: () => true });
			liveMgrInternals.memberBindingReadiness = async () => ({ rebind: false, migrate: false });
			liveMgrInternals.updateBinding = async () => true;

			pool.bindRole("w1", "worker", "demoted worker");
			expect(internal.hasPendingBindingWork("w1")).toBe(true);
			const deferred = await internal.ensureBoundMember("w1");
			expect(deferred.name).toBe(m1Rack.name);
			expect(internal.hasPendingBindingWork("w1")).toBe(true);
		} finally {
			await pool.shutdown();
		}
	});
});

describe("session-tool-result-persistence-redaction", () => {
	it("redacts secrets across toolResult, assistant (including toolCall.arguments), and user messages while preserving clean messages, image blocks, and opaque thinking signatures", () => {
		const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
		const ya29 = "ya29.a0AfH6SMBx1234567890_abcdef-xyz";
		const age = "AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ";
		const imgData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
		const toolResult = {
			role: "toolResult",
			toolName: "bash",
			content: [
				{ type: "text", text: `API_KEY="abc\\"def" ${jwt} ${ya29} ${age}` },
				{ type: "image", mimeType: "image/png", data: imgData },
			],
			details: { stderr: `Authorization: Bearer ${jwt}` },
			structuredContent: { nested: { secret: `token=${ya29}` } },
			errorMessage: `failed with ${age}`,
		};
		const redacted = redactSessionMessageForPersistence(toolResult, redactCommandSecrets);
		expect(redacted).not.toBe(toolResult);
		expect(redacted.content[0]?.text).toBe("API_KEY=[REDACTED] [REDACTED] [REDACTED] [REDACTED]");
		expect(redacted.content[1]).toBe(toolResult.content[1]);
		expect(redacted.details.stderr).toBe("Authorization: [REDACTED]");
		expect(redacted.structuredContent.nested.secret).toBe("token=[REDACTED]");
		expect(redacted.errorMessage).toBe("failed with [REDACTED]");

		// Assistant messages: redact toolCall.arguments, text, and thinking, while preserving thinkingSignature / toolCall id untouched.
		const assistantWithSecrets = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: `using token ${ya29}`, thinkingSignature: jwt },
				{ type: "text", text: `Running with ${age}` },
				{
					type: "toolCall",
					id: "call_123",
					name: "bash",
					arguments: { command: `curl -H "Authorization: Bearer ${jwt}" https://example.test`, env: { KEY: ya29 } },
				},
			],
		};
		const redactedAssistant = redactSessionMessageForPersistence(assistantWithSecrets, redactCommandSecrets);
		expect(redactedAssistant).not.toBe(assistantWithSecrets);
		expect(redactedAssistant.content[0]?.thinking).toBe("using token [REDACTED]");
		expect(redactedAssistant.content[0]?.thinkingSignature).toBe(jwt);
		expect(redactedAssistant.content[1]?.text).toBe("Running with [REDACTED]");
		const toolCall = redactedAssistant.content[2] as {
			id: string;
			name: string;
			arguments: { command: string; env: { KEY: string } };
		};
		expect(toolCall.id).toBe("call_123");
		expect(toolCall.name).toBe("bash");
		expect(toolCall.arguments.command).toBe('curl -H "Authorization: [REDACTED]" https://example.test');
		expect(toolCall.arguments.env.KEY).toBe("[REDACTED]");

		// User messages: redact inline secrets in both string and content-block forms.
		const userWithSecret = { role: "user", content: [{ type: "text", text: `Please check token=${ya29}` }] };
		const redactedUser = redactSessionMessageForPersistence(userWithSecret, redactCommandSecrets);
		expect(redactedUser).not.toBe(userWithSecret);
		expect(redactedUser.content[0]?.text).toBe("Please check token=[REDACTED]");

		// Clean messages across all roles return by exact reference (zero redundant cloning).
		const cleanToolResult = { role: "toolResult", content: [{ type: "text", text: "all tests passed" }] };
		const cleanAssistant = { role: "assistant", content: [{ type: "text", text: "Done." }] };
		const cleanUser = { role: "user", content: "Run tests" };
		expect(redactSessionMessageForPersistence(cleanToolResult, redactCommandSecrets)).toBe(cleanToolResult);
		expect(redactSessionMessageForPersistence(cleanAssistant, redactCommandSecrets)).toBe(cleanAssistant);
		expect(redactSessionMessageForPersistence(cleanUser, redactCommandSecrets)).toBe(cleanUser);
	});
});
