/**
 * Regression for Wade wave4 finding 1: a same-name rehire (`bindGeneration` bump) must fail closed while its dispose of the old
 * session is unverified. Before the fix `unverifiedDrops` was only recorded in the async `.then`, so an `ensureMember` racing the
 * drop passed the guard, and `spawnMember` -> `#spawnNow` returned resolved because the old session was still in `spawned`
 * (no spawn frame was sent). Prompts then ran on the previous generation's session. The fix records the pending drop guard
 * synchronously, waits/retries it before binding, refuses to treat the old `spawned` entry as the newcomer across a failed dispose,
 * and re-checks after `spawnMember`; a failed drop must either spawn the new generation or reject — never silently run on the old one.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { RackPool, RackProcess } from "../../src/rack/host.ts";
import { trackTempDir } from "../helpers/fixture.ts";

interface Held {
	resolve(value: unknown): void;
	reject(error: Error): void;
}

interface PoolProbe {
	racks: Map<string, RackProcess>;
	memberRack: Map<string, string>;
	unverifiedDrops: Map<string, string>;
	pendingDrops: Map<string, unknown>;
}

interface RackProbe {
	child?: unknown;
	spawned: Set<string>;
	dropping: Map<string, Promise<unknown>>;
	send(frame: Record<string, unknown>, timeoutMs?: number, label?: string): Promise<Record<string, unknown>>;
}

interface Fixture {
	readonly dir: string;
	readonly sessions: string;
	readonly sessionFile: string;
	readonly pool: RackPool;
	readonly rack: RackProcess;
	readonly poolProbe: PoolProbe;
	readonly rackProbe: RackProbe;
	readonly frames: string[];
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

const flush = async (): Promise<void> => {
	for (let i = 0; i < 8; i += 1) await Promise.resolve();
};

async function until(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error("Timed out waiting for condition");
}

/** One pool + one stubbed RackProcess with a live generation-1 member `w1` (spawned, assigned, one session file). */
function makeFixture(tag: string): Fixture {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	const sessions = join(dir, "sessions");
	mkdirSync(sessions, { recursive: true });
	const stewardRoot = join(dir, ".pi", "steward", "teams", "default");
	const sessionFile = join(sessions, "w1", "1.jsonl");
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: sessions, stewardRoot });
	const rack = new RackProcess("rack-1", dir, true, stewardRoot, true, { rackSize: 1, sessionsDir: sessions });
	const rackProbe = rack as unknown as RackProbe;
	// A fake live child makes `isUp` true without ever starting a subprocess (stubbed `send` handles every frame).
	rackProbe.child = {
		exitCode: null,
		signalCode: null,
		kill: () => true,
		stdin: { write: () => true },
	};
	const frames: string[] = [];
	rackProbe.send = (frame) => {
		frames.push(String(frame.type));
		return Promise.resolve({ ok: true });
	};
	const poolProbe = pool as unknown as PoolProbe;
	poolProbe.racks.set(rack.name, rack);
	poolProbe.memberRack.set("w1", rack.name);
	frames.length = 0;
	rack.assign("w1");
	rack.rememberSession("w1", sessionFile);
	rackProbe.spawned.add("w1");
	pool.bindSession("w1", sessionFile);
	pool.bindRole("w1", "worker", undefined, { codename: "Ari" });
	pool.bindGeneration("w1", 1);
	return { dir, sessions, sessionFile, pool, rack, poolProbe, rackProbe, frames };
}

async function cleanup(f: Fixture): Promise<void> {
	await f.rack.shutdown().catch(() => undefined);
	rmSync(f.dir, { recursive: true, force: true });
}

it("rehire race: ensureMember racing an in-flight generation drop fails closed and never runs on the old session", async () => {
	const f = makeFixture("rack-rehire-drop-fail");
	try {
		const held: Held[] = [];
		f.rackProbe.send = (frame) => {
			f.frames.push(String(frame.type));
			if (frame.type === "dispose") {
				return new Promise<Record<string, unknown>>((resolve, reject) => {
					held.push({ resolve, reject });
				});
			}
			return Promise.resolve({ ok: true });
		};

		f.pool.bindGeneration("w1", 2);
		expect(f.frames, "the generation bump starts the dispose").toEqual(["dispose"]);
		const ensuring = f.pool.ensureMember("w1");
		await flush();
		expect(f.frames, "while the dispose is unverified no task-mode/spawn frame may go out").toEqual(["dispose"]);
		// The dispose times out (the old process may still own the session file).
		held[0]!.reject(new Error("dispose timed out"));
		await expect(ensuring, "a failed generation drop must fail closed").rejects.toThrow(/refusing to spawn a second writer/);
		expect(f.frames, "no spawn/task-mode frame may be sent to the never-disposed old session").toEqual(["dispose"]);
		expect(f.rackProbe.spawned.has("w1"), "the old session stays spawned until its dispose lands").toBe(true);
		expect(f.poolProbe.unverifiedDrops.get("w1"), "the failed drop stays recorded for a fail-closed retry").toBe("rack-1");

		// A later retry whose dispose really lands spawns the new generation.
		f.frames.length = 0;
		f.rackProbe.send = (frame) => {
			f.frames.push(String(frame.type));
			return Promise.resolve({ ok: true });
		};
		await expect(f.pool.ensureMember("w1"), "the retried dispose lands and the newcomer spawns").resolves.toBe(f.rack);
		expect(f.frames).toEqual(["dispose", "spawn"]);
		expect(f.poolProbe.unverifiedDrops.has("w1")).toBe(false);
		expect(f.rackProbe.spawned.has("w1")).toBe(true);
	} finally {
		await cleanup(f);
	}
});

it("rehire race: a generation change landing while ensureMember is awaiting a push still fails closed before spawn", async () => {
	const f = makeFixture("rack-rehire-mid-ensure");
	try {
		const taskModeGate = deferred<void>();
		let heldTaskMode = false;
		let rejectDispose: ((error: Error) => void) | undefined;
		f.rackProbe.send = (frame) => {
			f.frames.push(String(frame.type));
			if (frame.type === "task-mode" && !heldTaskMode) {
				heldTaskMode = true;
				return taskModeGate.promise.then(() => ({ ok: true }));
			}
			if (frame.type === "dispose") {
				return new Promise<Record<string, unknown>>((_resolve, reject) => {
					rejectDispose = reject;
				});
			}
			return Promise.resolve({ ok: true });
		};

		// The ensure has already passed its entry guard and is pushing task-mode to the live generation.
		const ensuring = f.pool.ensureMember("w1");
		await until(() => heldTaskMode);
		expect(f.frames).toEqual(["task-mode"]);
		// A same-name rehire lands while that push is in flight.
		f.pool.bindGeneration("w1", 2);
		expect(f.frames).toContain("dispose");
		rejectDispose!(new Error("dispose timed out"));
		taskModeGate.resolve();
		await expect(ensuring, "the in-flight ensure must fail closed across the failed dispose").rejects.toThrow(
			/refusing to spawn a second writer/,
		);
		expect(f.frames, "no spawn frame may be sent for the newcomer").not.toContain("spawn");
		expect(f.frames, "no prompt may be sent to the old session").not.toContain("prompt");
		expect(f.poolProbe.unverifiedDrops.get("w1")).toBe("rack-1");
	} finally {
		await cleanup(f);
	}
});

it("rack process: spawnMember refuses a failed generation-drop marker even though the old spawned entry is still present", async () => {
	const f = makeFixture("rack-rehire-spawn-refuse");
	try {
		f.frames.length = 0;
		f.rack.waitDropping("w1", Promise.resolve(false));
		await expect(f.rack.spawnMember("w1"), "a failed drop must not fall through to #spawnNow on the old session").rejects.toThrow(
			/refusing to spawn a second writer/,
		);
		expect(f.frames, "no spawn frame may be sent").toEqual([]);
		expect(f.rackProbe.spawned.has("w1"), "the old session is not mistaken for the newcomer's").toBe(true);
	} finally {
		await cleanup(f);
	}
});

it("pool prompt after a timed-out generation dispose rejects instead of sending a prompt to the old session", async () => {
	const f = makeFixture("rack-rehire-prompt");
	try {
		f.rackProbe.send = (frame) => {
			f.frames.push(String(frame.type));
			if (frame.type === "dispose") return Promise.reject(new Error("dispose timed out"));
			return Promise.resolve({ ok: true });
		};
		f.pool.bindGeneration("w1", 2);
		await flush();
		await expect(f.pool.prompt("w1", "new-generation task")).rejects.toThrow(/refusing to spawn a second writer/);
		expect(
			f.frames.every((type) => type === "dispose"),
			`only dispose retries may go out; the old session never receives a prompt/task-mode/spawn: ${JSON.stringify(f.frames)}`,
		).toBe(true);
		expect(f.frames.length, "at least the failed dispose and its fail-closed retry").toBeGreaterThanOrEqual(1);
	} finally {
		await cleanup(f);
	}
});
