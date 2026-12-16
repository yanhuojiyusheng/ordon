import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { RackPool, RackProcess } from "../../src/rack/host.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { poolState } from "./_rack-internals.ts";

/**
 * Regression: the task read-only guard must sync in both directions.
 *
 * The defect: `setMemberTaskReadOnly(member, false)` swallowed a failed push while the rack was respawning, leaving the
 * rack-side `memberReadOnlyTasks` stuck at `true`; `ensureBoundMember` only replayed `true` and `spawnFrame` omitted the
 * field when false, so the next write task stayed blocked by a stale read-only guard.
 */
it("task-readonly-sync: ensureMember replays the latest false state after a lost push, so the next write task is not blocked", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-readonly-sync-")));
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: join(dir, "sessions") });
	const pushes: Array<{ member: string; readOnly: boolean }> = [];
	let failNextFalse = false;
	const fakeRack = {
		name: "rack-1",
		dirOf: () => dir,
		hasMember: () => true,
		rememberSession: () => {},
		rememberRole: () => {},
		rememberGeneration: () => {},
		setPendingRoleDistill: () => {},
		spawnMember: async () => {},
		setDir: async () => {},
		shutdown: async () => {},
		pushTaskReadOnly: async (member: string, readOnly: boolean) => {
			pushes.push({ member, readOnly });
			if (!readOnly && failNextFalse) {
				failNextFalse = false;
				throw new Error("rack rack-1 is respawning");
			}
		},
	};
	poolState(pool).racks.set("rack-1", fakeRack as unknown as RackProcess);
	poolState(pool).memberRack.set("w1", "rack-1");
	try {
		// 1) Both directions are recorded in the pool, and ensureMember replays the current true state.
		await pool.setMemberTaskReadOnly("w1", true);
		const afterEnable = pushes.length;
		await pool.ensureMember("w1");
		expect(pushes.slice(afterEnable), "true must be replayed by ensureMember").toEqual([{ member: "w1", readOnly: true }]);

		// 2) The read-only task ends; its false push fails mid-respawn and is swallowed (no throw), leaving the rack stale-true.
		failNextFalse = true;
		await expect(pool.setMemberTaskReadOnly("w1", false)).resolves.toBeUndefined();
		expect(pushes.at(-1), "the false push itself was attempted").toEqual({ member: "w1", readOnly: false });
		expect(failNextFalse, "the failed false push must not escape setMemberTaskReadOnly").toBe(false);

		// 3) A later write task re-ensures the member: the pool's false must be replayed instead of being skipped.
		const afterLostPush = pushes.length;
		await pool.ensureMember("w1");
		expect(pushes.slice(afterLostPush), "a lost false push must be replayed by the next ensureMember").toEqual([
			{ member: "w1", readOnly: false },
		]);
	} finally {
		await pool.shutdownAndWait().catch(() => {});
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-readonly-sync: the spawn/rebind frame always carries an explicit readOnlyTask flag, including false", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-readonly-frame-")));
	const rack = new RackProcess("rack-frame", dir);
	const spawnFrame = (rack as unknown as { spawnFrame(name: string): Record<string, unknown> }).spawnFrame.bind(rack);
	try {
		await rack.pushTaskReadOnly("w1", true);
		expect(spawnFrame("w1").readOnlyTask, "a read-only member must spawn with readOnlyTask: true").toBe(true);

		// Releasing the guard must also be visible in the frame: an omitted field keeps the child side's stale `true`.
		await rack.pushTaskReadOnly("w1", false);
		const frame = spawnFrame("w1");
		expect("readOnlyTask" in frame, "the false state must be present, not omitted").toBe(true);
		expect(frame.readOnlyTask, "a released member must spawn with readOnlyTask: false").toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
