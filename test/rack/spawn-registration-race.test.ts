import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { RackProcess } from "../../src/rack/host.ts";
import { trackTempDir } from "../helpers/fixture.ts";

/** Private handles this case drives: `send` is stubbed to keep spawn frames pending, `spawning` is the registration under test. */
interface RackProbe {
	send(frame: Record<string, unknown>): Promise<unknown>;
	spawning: Map<string, Promise<void>>;
	spawned: Set<string>;
}

/** A spawn frame whose receipt is held open by the test, so the old/new interleaving is deterministic instead of scheduler-dependent. */
type HeldFrame = { resolve(): void; reject(error: Error): void };

function holdFrames(rack: RackProcess, frames: string[]): HeldFrame[] {
	const probe = rack as unknown as RackProbe;
	const held: HeldFrame[] = [];
	probe.send = (frame) =>
		new Promise<unknown>((resolve, reject) => {
			frames.push(`${String(frame.type)}:${String(frame.name)}`);
			held.push({ resolve: () => resolve({ ok: true }), reject });
		});
	return held;
}

const flush = async (): Promise<void> => {
	for (let i = 0; i < 8; i++) await Promise.resolve();
};

it("a crashed spawn settling late must not delete the crash replay's new spawn registration", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-spawn-race-")));
	const rack = new RackProcess("rack-1", dir);
	const frames: string[] = [];
	const held = holdFrames(rack, frames);
	const probe = rack as unknown as RackProbe;
	try {
		// 1. The member spawns; its receipt stays pending.
		const crashed = rack.spawnMember("w1");
		void crashed.catch(() => undefined);
		expect(frames, "the first spawn frame is sent").toEqual(["spawn:w1"]);

		// 2. The child dies: `reportCrashBeforeDeath()` clears `spawning` synchronously while the old receipt is still open.
		probe.spawning.delete("w1");
		// 3. The crash replay registers a fresh spawn for the same member.
		const replay = rack.spawnMember("w1");
		void replay.catch(() => undefined);
		expect(frames, "the replay sends its own spawn frame").toEqual(["spawn:w1", "spawn:w1"]);

		// 4. The dying process's receipt settles late (`failAll()`), running the old task's `finally` **after** the replay registered.
		held[0]?.reject(new Error("rack rack-1 crashed"));
		await flush();

		// 5. A third `spawnMember()` must reuse the replay instead of sending a duplicate frame — otherwise the member receives
		//    one extra spawn (the fourth frame in the probe) and can bind a different `sessionFile`.
		const third = rack.spawnMember("w1");
		expect(third, "the replay registration must survive the old task's late settle").toBe(replay);
		expect(frames, "no duplicate spawn frame may be sent").toEqual(["spawn:w1", "spawn:w1"]);

		held[1]?.resolve();
		await replay;
		// After the replay finishes, its registration is gone, so a genuinely new round (the member left `spawned` as the child died)
		// sends exactly one more frame and re-registers.
		expect(probe.spawning.has("w1"), "a completed spawn must still unregister itself").toBe(false);
		probe.spawned.delete("w1");
		void rack.spawnMember("w1").catch(() => undefined);
		expect(frames).toEqual(["spawn:w1", "spawn:w1", "spawn:w1"]);
	} finally {
		rack.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("spawnMember identity-checked cleanup: one frame for concurrent calls, one more only after it completed", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-spawn-share-")));
	const rack = new RackProcess("rack-1", dir);
	const frames: string[] = [];
	const held = holdFrames(rack, frames);
	const probe = rack as unknown as RackProbe;
	try {
		const a = rack.spawnMember("w1");
		const b = rack.spawnMember("w1");
		expect(b, "concurrent spawns share one promise").toBe(a);
		expect(frames).toEqual(["spawn:w1"]);
		held[0]?.resolve();
		await a;
		expect(probe.spawning.has("w1"), "a completed spawn must unregister itself").toBe(false);
		expect(frames, "the completed spawn is not respawned again").toEqual(["spawn:w1"]);
	} finally {
		rack.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("a spawn that awaits the old session's dispose does not leave an unhandled rejection", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-spawn-drop-")));
	const rack = new RackProcess("rack-1", dir);
	const frames: string[] = [];
	const held = holdFrames(rack, frames);
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown): void => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	try {
		// The old session's dispose is still running (and fails): spawn waits for it, then sends its frame.
		const dropping = Promise.reject(new Error("dispose failed"));
		dropping.catch(() => undefined);
		rack.waitDropping("w1", dropping);
		await flush();
		const spawning = rack.spawnMember("w1");
		void spawning.catch(() => undefined);
		await flush();
		expect(frames, "the spawn waits for the dispose, then sends its frame").toEqual(["spawn:w1"]);
		held[0]?.reject(new Error("spawn refused"));
		await expect(spawning).rejects.toThrow("spawn refused");
		await new Promise((resolve) => setImmediate(resolve));
		await new Promise((resolve) => setImmediate(resolve));
		expect(unhandled, "the bookkeeping `finally` must not leak an unhandled rejection").toEqual([]);
	} finally {
		process.off("unhandledRejection", onUnhandled);
		rack.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});

/** A manually-settled promise: `waitDropping()` takes the promise, so the test decides when the old session's dispose lands. */
function defer(): { promise: Promise<void>; resolve(): void; reject(error: Error): void } {
	let resolve!: () => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<void>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

it("a spawn waiting on the old session's drop reuses the crash replay's registration instead of sending a duplicate frame", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-spawn-drop-race-")));
	const rack = new RackProcess("rack-1", dir);
	const frames: string[] = [];
	const held = holdFrames(rack, frames);
	const probe = rack as unknown as RackProbe;
	const drop = defer();
	try {
		// 1. The old session is being discarded: the spawn waits on it and registers itself as `spawning[w1]` (no frame yet).
		rack.waitDropping("w1", drop.promise);
		const legacy = rack.spawnMember("w1");
		void legacy.catch(() => undefined);
		expect(frames, "the spawn waits for the drop before sending").toEqual([]);

		// 2. The rack crashes meanwhile: `reportCrashBeforeDeath()` clears `spawning` and the replay registers a fresh spawn (frame 1).
		probe.spawning.clear();
		const replay = rack.spawnMember("w1");
		void replay.catch(() => undefined);
		expect(frames, "the replay sends its own spawn frame").toEqual(["spawn:w1"]);

		// 3. The old drop settles late: the legacy promise must attach to the replay, not launch a second spawn round.
		drop.resolve();
		await flush();
		expect(frames, "the legacy spawn must not send a duplicate frame").toEqual(["spawn:w1"]);

		held[0]?.resolve();
		await replay;
		await legacy;
		expect(frames, "both callers were served by the single replay frame").toEqual(["spawn:w1"]);
	} finally {
		drop.reject(new Error("cleanup"));
		rack.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("a spawn reusing the crash replay's registration rejects with the same failure and sends no duplicate frame", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-spawn-drop-reject-")));
	const rack = new RackProcess("rack-1", dir);
	const frames: string[] = [];
	const held = holdFrames(rack, frames);
	const probe = rack as unknown as RackProbe;
	const drop = defer();
	try {
		rack.waitDropping("w1", drop.promise);
		const legacy = rack.spawnMember("w1");
		const legacySettled = expect(legacy).rejects.toThrow("spawn refused");
		probe.spawning.clear();
		const replay = rack.spawnMember("w1");
		void replay.catch(() => undefined);
		expect(frames).toEqual(["spawn:w1"]);

		drop.resolve();
		await flush();
		expect(frames).toEqual(["spawn:w1"]);
		held[0]?.reject(new Error("spawn refused"));
		await expect(replay).rejects.toThrow("spawn refused");
		await legacySettled;
		expect(frames, "a failed replay must not be retried through the legacy spawn").toEqual(["spawn:w1"]);
	} finally {
		drop.reject(new Error("cleanup"));
		rack.shutdown();
		rmSync(dir, { recursive: true, force: true });
	}
});
