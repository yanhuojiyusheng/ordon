import { expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RackPool } from "../../src/rack/host.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { isProcessAlive } from "../helpers/process-tree.ts";
import { poolState, rackState } from "./_rack-internals.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait until `predicate()` holds, at most `timeoutMs`; returns whether it got there. */
async function until(predicate: () => boolean, timeoutMs: number, stepMs = 20): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await sleep(stepMs);
	}
	return predicate();
}

/**
 * Spawn a real rack child for one member in a throwaway project and return the pool plus a closer that guarantees a clean pid.
 *
 * No model provider is registered (`bindRole` gets no `model`), so nothing here can reach a real external model API: the cases
 * only drive receipt/`wait-settled`/`release-dir` frames, which must not start a turn in the first place.
 */
async function bootMember(tag: string) {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-rack-subprocess-${tag}-`)));
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	// Isolate the agent dir too: a real ~/.pi/agent would load the developer's models/extensions into the child.
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const sessionFile = join(dir, "sessions", "w1.jsonl");
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: join(dir, "sessions") });
	pool.bindSession("w1", sessionFile);
	pool.bindRole("w1", "worker", undefined, { codename: "Ari" });
	const rack = await pool.ensureMember("w1");
	const pid = rackState(rack).child?.pid;
	if (typeof pid !== "number") throw new Error("the rack child process must be up with a pid");
	/** Always close the real child before removing the temp dir, restore the agent dir, and fail loudly on a leaked process. */
	const close = async (): Promise<void> => {
		await pool.abort("w1").catch(() => undefined);
		// `shutdown()` only initiates closing; the directory may only be removed once the child really exited (`shutdownAndWait`).
		await pool.shutdownAndWait().catch(() => undefined);
		expect(await until(() => !isProcessAlive(pid), 5_000), `the rack child ${pid} must not outlive the case`).toBe(true);
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	};
	return { pool, rack, sessionFile, close };
}

it("rack-subprocess: say appends a receipt into a real child's session without starting a turn, and an idle abort does not disturb it", async () => {
	const { pool, rack, sessionFile, close } = await bootMember("say");
	try {
		// Nothing was prompted yet: the member must be idle, so `say` must append only (a receipt must never buy a model round).
		const before = await rack.send({ type: "status", name: "w1" }, 15_000);
		expect(before.busy, `a freshly spawned member must be idle: ${JSON.stringify(before)}`).toBe(false);
		expect(before.messages, "a fresh session starts empty").toBe(0);

		const appended = await rack.send({ type: "say", name: "w1", text: "[steward-receipt] subprocess say body" }, 15_000);
		// The child only reports `appended` after it appended a custom message: a receipt never enters the user-message ranges, so `messages`
		// (user/assistant only) stays 0 and the JSONL starts only once a real conversation exists.
		expect(appended.appended, `say must append into the live session: ${JSON.stringify(appended)}`).toBe(true);
		expect(existsSync(sessionFile), "a receipt-only session must not materialize a transcript file").toBe(false);
		const after = await rack.send({ type: "status", name: "w1" }, 15_000);
		expect(after.busy, "`say` must not start a turn").toBe(false);
		expect(after.messages, "`say` must not add a user/assistant message").toBe(0);

		// Aborting an idle member must ack without tearing the session down: the next receipt still lands in the same live session.
		await pool.abort("w1");
		const afterAbort = await rack.send({ type: "say", name: "w1", text: "[steward-receipt] after idle abort" }, 15_000);
		expect(afterAbort.appended, "an idle abort must not dispose the session").toBe(true);
	} finally {
		await close();
	}
});

it("rack-subprocess: wait-settled on an idle member acknowledges at once and emits a settled event for the tracked prompt id", async () => {
	const { rack, close } = await bootMember("wait-settled");
	const events: Array<{ kind?: string; id?: string }> = [];
	rack.onEvent((_session, event) => {
		events.push(event as { kind?: string; id?: string });
	});
	try {
		const ack = await rack.send({ type: "wait-settled", name: "w1", promptId: "ws-sub-1" }, 15_000);
		expect(ack.settled, `an idle member is already settled: ${JSON.stringify(ack)}`).toBe(true);
		expect(
			await until(() => events.some((event) => event.kind === "settled" && event.id === "ws-sub-1"), 5_000),
			`the immediate-settle path must still emit the settled event: ${JSON.stringify(events)}`,
		).toBe(true);
	} finally {
		await close();
	}
});

it("rack-subprocess: release-dir detaches a real child's session so a later status finds no member, and the pool closes the process", async () => {
	const { pool, rack, close } = await bootMember("release-dir");
	try {
		const workdir = join(trackTempDir(mkdtempSync(join(tmpdir(), "steward-rack-subprocess-workdir-"))), "wt");
		mkdirSync(workdir, { recursive: true });
		await pool.setMemberDir("w1", workdir);
		// Returning the member to the main directory goes through the rack's `release-dir`, which disposes the session and detaches it.
		await pool.setMemberDir("w1", undefined);
		expect(poolState(pool).memberDirs.has("w1"), "the host must forget the released directory").toBe(false);
		await expect(
			rack.send({ type: "status", name: "w1" }, 15_000),
			"the released session must really be gone inside the child process",
		).rejects.toThrow("unknown session: w1");
		// `spawn: false` must not resurrect a released member: it is a silent no-op instead of a spawn.
		await pool.say("w1", "[steward-receipt] after release", { spawn: false });
		expect(rackState(rack).child?.exitCode, "the released member must not spawn a second child").toBe(null);
	} finally {
		await close();
	}
});
