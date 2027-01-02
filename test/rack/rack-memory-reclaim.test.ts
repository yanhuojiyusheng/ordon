import { describe, expect, it } from "vitest";
import { RackPool, type RackProcess } from "../../src/rack/host.js";

type FakeRack = {
	name: string;
	allowBili: boolean;
	roleTier: "manager" | "worker";
	isUp: boolean;
	assigned: Set<string>;
	busy: Set<string>;
	dropped: string[];
	shutdowns: number;
	waitDroppingCalls: string[];
	memberCount: number;
	assign(member: string): void;
	unassign(member: string): void;
	forgetDir(member: string): void;
	rememberSession(member: string, file: string): void;
	clearSessionUnavailable(member: string): void;
	rememberGeneration(member: string, gen: number): void;
	setPendingRoleDistill(): void;
	isMemberBusy(member: string): boolean;
	dropSession(member: string): Promise<boolean>;
	waitDropping(member: string, promise: Promise<boolean>): void;
	clearDropping(member: string): void;
	shutdown(): Promise<void>;
	onEvent(fn: (session: string, event: Record<string, unknown>) => void): void;
	emit(session: string, event: Record<string, unknown>): void;
};

function makeFakeRack(name: string, opts?: { dropImpl?: (member: string) => Promise<boolean> }): FakeRack {
	const listeners: Array<(session: string, event: Record<string, unknown>) => void> = [];
	const rack: FakeRack = {
		name,
		allowBili: true,
		roleTier: "worker",
		isUp: true,
		assigned: new Set(),
		busy: new Set(),
		dropped: [],
		shutdowns: 0,
		waitDroppingCalls: [],
		get memberCount() {
			return this.assigned.size;
		},
		assign(member: string) {
			this.assigned.add(member);
		},
		unassign(member: string) {
			this.assigned.delete(member);
			this.busy.delete(member);
		},
		forgetDir() {},
		rememberSession() {},
		clearSessionUnavailable() {},
		rememberGeneration() {},
		setPendingRoleDistill() {},
		isMemberBusy(member: string) {
			return this.busy.has(member);
		},
		async dropSession(member: string) {
			this.dropped.push(member);
			return opts?.dropImpl ? opts.dropImpl(member) : true;
		},
		waitDropping(member: string) {
			this.waitDroppingCalls.push(member);
		},
		clearDropping() {},
		async shutdown() {
			this.shutdowns += 1;
			this.isUp = false;
		},
		onEvent(fn) {
			listeners.push(fn);
		},
		emit(session, event) {
			for (const fn of listeners) fn(session, event);
		},
	};
	return rack;
}

function attachFakeRack(pool: RackPool, rack: FakeRack, members: string[]): void {
	const raw = pool as unknown as {
		racks: Map<string, RackProcess>;
		memberRack: Map<string, string>;
		place: (member: string) => RackProcess;
	};
	raw.racks.set(rack.name, rack as unknown as RackProcess);
	for (const m of members) {
		rack.assign(m);
		raw.memberRack.set(m, rack.name);
	}
}

describe("RackPool memory reclamation", () => {
	it("forget() disposes the departed session in the rack subprocess and reaps the empty rack after grace period", async () => {
		const pool = new RackPool({
			cwd: process.cwd(),
			rackSize: 6,
			sessionsDir: "/tmp/ordon-mem-test",
			emptyRackReapMs: 25,
			idleSessionEvictMs: 0,
		});
		const rack = makeFakeRack("rack-1");
		attachFakeRack(pool, rack, ["exp-1"]);
		pool.bindSession("exp-1", "/tmp/ordon-mem-test/exp-1.jsonl");
		pool.bindGeneration("exp-1", 1);

		pool.forget("exp-1");
		await new Promise((r) => setTimeout(r, 10));
		expect(rack.dropped, "forget() must dispose the departed member session in the rack").toEqual(["exp-1"]);
		expect(rack.waitDroppingCalls).toEqual(["exp-1"]);
		expect(rack.memberCount).toBe(0);

		await new Promise((r) => setTimeout(r, 45));
		expect(rack.shutdowns, "an empty rack must be shut down after emptyRackReapMs").toBe(1);
		const racksMap = (pool as unknown as { racks: Map<string, RackProcess> }).racks;
		expect(racksMap.has("rack-1"), "reaped rack must be removed from pool.racks").toBe(false);
		await pool.shutdownAndWait();
	});

	it("placing a new member on an empty rack cancels pending reaping", async () => {
		const pool = new RackPool({
			cwd: process.cwd(),
			rackSize: 6,
			sessionsDir: "/tmp/ordon-mem-test",
			emptyRackReapMs: 40,
			idleSessionEvictMs: 0,
		});
		const rack = makeFakeRack("rack-1");
		attachFakeRack(pool, rack, ["exp-1"]);

		pool.forget("exp-1");
		await new Promise((r) => setTimeout(r, 10));
		// Assign a new member onto the same warm rack before the 40ms grace window expires.
		const placed = (pool as unknown as { place: (m: string) => RackProcess }).place("exp-2");
		expect(placed.name).toBe("rack-1");

		await new Promise((r) => setTimeout(r, 60));
		expect(rack.shutdowns, "reassigned rack must NOT be reaped").toBe(0);
		expect(rack.memberCount).toBe(1);
		await pool.shutdownAndWait();
	});

	it("evicts long-idle standing sessions (including worktree-bound managers) while preserving host registrations and skipping busy members", async () => {
		const pool = new RackPool({
			cwd: process.cwd(),
			rackSize: 6,
			sessionsDir: "/tmp/ordon-mem-test",
			emptyRackReapMs: 25,
			idleSessionEvictMs: 30,
		});
		const rack = makeFakeRack("rack-1");
		attachFakeRack(pool, rack, ["idle-w", "busy-w", "wt-w"]);
		pool.bindSession("idle-w", "/tmp/ordon-mem-test/idle-w.jsonl");
		pool.bindGeneration("idle-w", 1);
		pool.bindSession("wt-w", "/tmp/ordon-mem-test/wt-w.jsonl");
		pool.bindGeneration("wt-w", 1);
		rack.busy.add("busy-w");
		(pool as unknown as { memberDirs: Map<string, { cwd: string }> }).memberDirs.set("wt-w", { cwd: "/tmp/wt" });

		const scheduleIdle = (pool as unknown as { scheduleIdleSessionEvict: (m: string) => void }).scheduleIdleSessionEvict.bind(pool);
		scheduleIdle("idle-w");
		scheduleIdle("busy-w");
		scheduleIdle("wt-w");

		await new Promise((r) => setTimeout(r, 60));
		expect(rack.dropped.sort(), "both idle non-worktree and idle worktree-bound members should be evicted").toEqual([
			"idle-w",
			"wt-w",
		]);
		expect(pool.sessionOf("idle-w"), "host-side session registration must survive idle eviction for transparent reopen").toBe(
			"/tmp/ordon-mem-test/idle-w.jsonl",
		);
		expect(pool.sessionOf("wt-w"), "worktree-bound member session registration must survive idle eviction").toBe(
			"/tmp/ordon-mem-test/wt-w.jsonl",
		);
		expect(pool.memberDir("wt-w"), "worktree-bound member directory registration must survive idle eviction").toBe("/tmp/wt");
		expect(rack.assigned.has("busy-w"), "busy member must stay assigned").toBe(true);
		expect(rack.assigned.has("wt-w"), "idle worktree-bound member should be unassigned from rack").toBe(false);
		expect(rack.shutdowns, "non-empty rack must stay alive").toBe(0);
		await pool.shutdownAndWait();
	});

	it("evicts sufficiently idle members early under memory pressure and waits for in-flight eviction dispose in releaseMemberDir", async () => {
		let resolveDrop!: (ok: boolean) => void;
		const dropGate = new Promise<boolean>((resolve) => {
			resolveDrop = resolve;
		});
		const pool = new RackPool({
			cwd: process.cwd(),
			rackSize: 6,
			sessionsDir: "/tmp/ordon-mem-test",
			emptyRackReapMs: 25,
			idleSessionEvictMs: 60_000,
		});
		const rack = makeFakeRack("rack-pressure", {
			dropImpl: (member) => (member === "mgr-1" ? dropGate : Promise.resolve(true)),
		});
		attachFakeRack(pool, rack, ["mgr-1", "fresh-w", "busy-w"]);
		rack.busy.add("busy-w");
		(pool as unknown as { memberDirs: Map<string, { cwd: string }> }).memberDirs.set("mgr-1", { cwd: "/tmp/dept-wt" });

		const scheduleIdle = (pool as unknown as { scheduleIdleSessionEvict: (m: string) => void }).scheduleIdleSessionEvict.bind(pool);
		scheduleIdle("mgr-1");
		scheduleIdle("fresh-w");
		scheduleIdle("busy-w");
		// Backdate mgr-1 so it exceeds the 60s pressure threshold while fresh-w remains recently idle.
		(pool as unknown as { memberIdleSince: Map<string, number> }).memberIdleSince.set("mgr-1", Date.now() - 120_000);

		const evicted = pool.evictIdleSessionsUnderPressure(60_000);
		expect(evicted).toBe(1);
		expect(rack.dropped).toEqual(["mgr-1"]);
		expect(rack.assigned.has("fresh-w")).toBe(true);
		expect(rack.assigned.has("busy-w")).toBe(true);

		// While mgr-1's dispose is still in flight, releaseMemberDir MUST wait for dispose confirmation instead of
		// returning confirmed:true before the child process closes its SQLite checkout lock.
		let released = false;
		const releasePromise = pool.releaseMemberDir("mgr-1", "/tmp/dept-wt").then((res) => {
			released = true;
			return res;
		});
		await new Promise((r) => setTimeout(r, 20));
		expect(released).toBe(false);

		resolveDrop(true);
		const res = await releasePromise;
		expect(res).toEqual({ confirmed: true });
		expect(pool.memberDir("mgr-1")).toBeUndefined();
		await pool.shutdownAndWait();
	});
});
