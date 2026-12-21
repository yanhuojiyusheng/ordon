/**
 * Regression for Wade Bug1: after a `release-dir` timeout hard-kills the wedged rack, the automatic respawn replay
 * must not send a `spawn` frame with the already-released worktree as `cwd` (ghost shared lock + subsequent tasks
 * running in the old directory). The pool must clear the member directory registration BEFORE triggering the crash
 * respawn, and the pool/rack directory views must stay consistent afterwards.
 */
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { RackPool, RackProcess } from "../../src/rack/host.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { poolState, rackState } from "./_rack-internals.ts";

type Frame = { type?: string; name?: string; cwd?: string; worktreeLock?: string };

interface RackProbe {
	send(frame: Frame, timeoutMs?: number, label?: string): Promise<unknown>;
	ensure(): void;
	dirs: Map<string, { cwd: string; worktreeLock?: string }>;
}

class FakeChild extends EventEmitter {
	exitCode: number | null = null;
	signalCode: string | null = null;
	stdout = { destroy() {} };
	stderr = { destroy() {} };
	stdin = { write: () => true, end: () => undefined, writableEnded: false };
	kill(): boolean {
		this.emit("exit", null, "SIGKILL");
		return true;
	}
}

const flush = async (): Promise<void> => {
	for (let i = 0; i < 12; i++) await Promise.resolve();
	await new Promise((resolve) => setImmediate(resolve));
};

it("release-dir timeout: respawn replay sends the main cwd, never the released worktree", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-release-timeout-")));
	const wtOld = join(dir, "worktree-old");
	const lockFile = join(dir, "worktree-old.lock");
	const wtOther = join(dir, "worktree-other");
	const lockOther = join(dir, "worktree-other.lock");
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: join(dir, "sessions") });
	const rack = new RackProcess("rack-1", dir);
	const probe = rack as unknown as RackProbe;
	const frames: Frame[] = [];
	try {
		poolState(pool).racks.set("rack-1", rack);
		poolState(pool).memberRack.set("w1", "rack-1");
		poolState(pool).memberDirs.set("w1", { cwd: wtOld, worktreeLock: lockFile });
		rack.assign("w1");
		rack.rememberSession("w1", join(dir, "sessions", "w1.jsonl"));
		rack.assign("w2");
		rack.rememberSession("w2", join(dir, "sessions", "w2.jsonl"));
		rackState(rack).spawned.add("w1");
		rackState(rack).spawned.add("w2");
		probe.dirs.set("w1", { cwd: wtOld, worktreeLock: lockFile });
		probe.dirs.set("w2", { cwd: wtOther, worktreeLock: lockOther });
		rackState(rack).child = new FakeChild() as never;

		probe.send = async (frame) => {
			if (frame.type === "release-dir") {
				throw new Error("rack rack-1: timeout on release-dir after 15s");
			}
			frames.push(frame);
			return { ok: true };
		};
		// The respawn must not launch a real Node rack here: install a fresh fake generation so the replay path runs.
		probe.ensure = () => {
			rackState(rack).child = new FakeChild() as never;
			rackState(rack).dead = false;
		};

		const released = await pool.releaseMemberDir("w1", wtOld);
		await flush();

		expect(released?.confirmed, `a release-dir timeout must confirm the release: ${JSON.stringify(released)}`).toBe(true);
		expect(pool.memberDir("w1"), "the host registration must be cleared").toBeUndefined();
		expect(rack.dirOf("w1"), "the rack directory view must agree with the cleared host registration").toBe(dir);
		const spawnFrames = frames.filter((frame) => frame.type === "spawn" && frame.name === "w1");
		expect(spawnFrames.length, "the crash respawn must replay one spawn frame for the member").toBeGreaterThanOrEqual(1);
		for (const frame of spawnFrames) {
			expect(frame.cwd, "the respawned session must start in the main directory, not the released worktree").toBe(dir);
			expect(frame.worktreeLock, "the released worktree lock must not be replayed").toBeUndefined();
		}
		const otherFrames = frames.filter((frame) => frame.type === "spawn" && frame.name === "w2");
		expect(otherFrames.length, "the sibling member must still be replayed after the rack crash").toBe(1);
		expect(otherFrames[0]?.cwd, "the sibling member keeps its own directory registration").toBe(wtOther);
		expect(otherFrames[0]?.worktreeLock, "the sibling member keeps its own worktree lock").toBe(lockOther);
	} finally {
		rackState(rack).child = undefined;
		pool.shutdown();
		await pool.shutdownAndWait().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});
