import { expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `ordon-rack-subprocess-${tag}-`)));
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

		const appended = await rack.send({ type: "say", name: "w1", text: "[ordon-receipt] subprocess say body" }, 15_000);
		// The child only reports `appended` after it appended a custom message: a receipt never enters the user-message ranges, so no
		// user/assistant turn is added and the JSONL still starts only once a real conversation exists (the live agent state now
		// carries the single custom message through Pi's sendCustomMessage, so `messages` counts it while `busy` stays false).
		expect(appended.appended, `say must append into the live session: ${JSON.stringify(appended)}`).toBe(true);
		expect(existsSync(sessionFile), "a receipt-only session must not materialize a transcript file").toBe(false);
		const after = await rack.send({ type: "status", name: "w1" }, 15_000);
		expect(after.busy, "`say` must not start a turn").toBe(false);
		expect(after.messages, "`say` must add only the one custom receipt message, never a user/assistant turn").toBe(1);

		// Aborting an idle member must ack without tearing the session down: the next receipt still lands in the same live session.
		await pool.abort("w1");
		const afterAbort = await rack.send({ type: "say", name: "w1", text: "[ordon-receipt] after idle abort" }, 15_000);
		expect(afterAbort.appended, "an idle abort must not dispose the session").toBe(true);
	} finally {
		await close();
	}
});

it("rack-subprocess: wait-settled on an idle member acknowledges at once and emits a settled event for the tracked prompt id", async () => {
	const { rack, close } = await bootMember("wait-settled");
	const events: Array<{ kind?: string; id?: string; generation?: number }> = [];
	rack.onEvent((_session, event) => {
		events.push(event as { kind?: string; id?: string; generation?: number });
	});
	try {
		const ack = await rack.send({ type: "wait-settled", name: "w1", promptId: "ws-sub-1" }, 15_000);
		expect(ack.settled, `an idle member is already settled: ${JSON.stringify(ack)}`).toBe(true);
		expect(
			await until(() => events.some((event) => event.kind === "settled" && event.id === "ws-sub-1"), 5_000),
			`the immediate-settle path must still emit the settled event: ${JSON.stringify(events)}`,
		).toBe(true);
		const settled = events.find((event) => event.kind === "settled" && event.id === "ws-sub-1");
		expect(settled?.generation, `the immediate settled event must carry the member generation: ${JSON.stringify(settled)}`).toBe(1);
	} finally {
		await close();
	}
});

it("rack-subprocess: release-dir detaches a real child's session so a later status finds no member, and the pool closes the process", async () => {
	const { pool, rack, close } = await bootMember("release-dir");
	try {
		const workdir = join(trackTempDir(mkdtempSync(join(tmpdir(), "ordon-rack-subprocess-workdir-"))), "wt");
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
		await pool.say("w1", "[ordon-receipt] after release", { spawn: false });
		expect(rackState(rack).child?.exitCode, "the released member must not spawn a second child").toBe(null);
	} finally {
		await close();
	}
});

it("rack-subprocess: SIGTERM releases the live session's worktree checkout lock and exits 0, a second SIGTERM changing nothing", async (ctx) => {
	if (process.platform === "win32") ctx.skip("win32 does not deliver catchable SIGTERM signals");
	const { pool, rack, close } = await bootMember("sigterm");
	// A real git worktree: `spawnSession` opens the checkout lock only when `<cwd>/.git` really exists, so a plain directory would pass the check vacuously.
	const repo = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-rack-subprocess-sigterm-repo-")));
	const git = (...args: string[]) =>
		spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: repo, encoding: "utf8" });
	expect(git("init", "-q", "-b", "main").status, "the temporary repo must init").toBe(0);
	expect(git("commit", "-q", "--allow-empty", "-m", "init").status, "the temporary repo needs one commit").toBe(0);
	const worktree = join(repo, "wt");
	expect(git("worktree", "add", "-q", "-b", "ordon/sigterm", worktree).status, "the isolated worktree must build").toBe(0);
	// The rack opens the checkout lock as SQLite, so the file must really be a database or the child's `new DatabaseSync` fails.
	const lockFile = join(
		trackTempDir(mkdtempSync(join(tmpdir(), "ordon-rack-subprocess-sigterm-lock-"))),
		"worktree-t-sigterm.sqlite",
	);
	new DatabaseSync(lockFile).close();
	/** Whether some process still holds a shared lock on the checkout file: an exclusive transaction on it must be refused (`BEGIN IMMEDIATE` would not conflict with a reader). */
	const lockStillHeld = (): boolean => {
		const db = new DatabaseSync(lockFile);
		try {
			db.exec("PRAGMA busy_timeout = 0");
			db.exec("BEGIN EXCLUSIVE");
			db.exec("ROLLBACK");
			return false;
		} catch {
			return true;
		} finally {
			db.close();
		}
	};
	try {
		await pool.setMemberDir("w1", worktree, lockFile);
		expect(await until(lockStillHeld, 15_000), "the spawned session must hold the checkout shared lock before SIGTERM").toBe(true);
		const child = rackState(rack).child;
		const pid = child?.pid;
		if (!child || typeof pid !== "number") throw new Error("the rack child process must be up with a pid");
		// The host treats an unsolicited child exit as a crash and relaunches it at once (`settle` → `respawn` in src/rack/host.ts):
		// mark this generation unsupervised so the assertions observe the SIGTERM outcome itself, not a freshly respawned child.
		rackState(rack).disposed = true;
		// Twice: a repeated SIGTERM must join the same close instead of opening a second exit path (idempotent handler).
		const signal = (): void => {
			try {
				process.kill(pid, "SIGTERM");
			} catch {
				// already gone: the second delivery raced a fully exited process
			}
		};
		signal();
		signal();
		expect(
			await until(() => child.exitCode !== null || child.signalCode !== null, 10_000),
			"SIGTERM must end the child on its own",
		).toBe(true);
		expect(child.exitCode, "the SIGTERM handler must exit with a clean 0").toBe(0);
		expect(child.signalCode, "the process must not die of the signal itself (that would mean no handler ran)").toBe(null);
		expect(await until(() => !lockStillHeld(), 5_000), "SIGTERM must release the worktree checkout shared lock").toBe(true);
	} finally {
		await close();
	}
});
