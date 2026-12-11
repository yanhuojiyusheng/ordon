import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { RackPool, RackProcess } from "../../src/rack/host.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { poolState, rackState } from "./_rack-internals.ts";

const TIMEOUT = "timeout on setDir(cwd) after 30s";

/** Private `send`/`dirs` handles of `RackProcess` this case drives (the receiver timeout cannot be produced without stubbing the writer). */
interface RackProbe {
	send(frame: unknown, timeoutMs?: number, label?: string): Promise<unknown>;
	dirs: Map<string, { cwd: string; worktreeLock?: string }>;
}

it("setDir: registers the wanted directory before the cwd frame, so a timeout keeps the ghost traceable", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-setdir-register-")));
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
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-memberdir-register-")));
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
