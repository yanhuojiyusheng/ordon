/**
 * Regression: `pool remove` reported success even when the target pool vanished from the roster between the
 * lock-free entry read and the in-lock re-read (e.g. a concurrent process dissolved it or moved it out of scope).
 * The lock callback returned silently without recording an error, so the caller saw `ok: true` and a "Removed ..."
 * message for a mutation that never happened. Mirrors `add` / `dissolve`, which refuse with "no longer exists".
 */

import { expect, it } from "vitest";
import { alignPools, poolBy } from "../../src/team/pool.ts";
import { dissolvePoolRecord, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { Team } from "../../src/team/types.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject } from "../helpers/fixture.ts";

function makeRuntime(dir: string): StewardRuntime {
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: `sess-pool-remove-vanished-${Date.now().toString(36)}`,
		deliverToBoss: () => true,
		idleCoalesceMs: 0,
		onChange: () => {},
	});
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	return rt;
}

it("pool remove refuses instead of reporting success when the pool disappears inside the state lock", async () => {
	const fixture = freshProject("pool-remove-vanished");
	hireMembers(fixture.team, fixture.paths, [
		{ name: "w1", codename: "W1", role: "worker", department: "" },
		{ name: "w2", codename: "W2", role: "worker", department: "" },
	]);
	saveTeam(fixture.paths, fixture.team);
	const rt = makeRuntime(fixture.dir);
	const host = (rt as unknown as { host: { reload: () => Team } }).host;
	const originalReload = host.reload.bind(host);
	try {
		const created = await rt.handlePoolAction("boss", {
			action: "create",
			name: "vanished",
			role: "worker",
			members: ["w1", "w2"],
		});
		expect(created.ok, created.message).toBe(true);

		// Entry reload still sees the pool, while a concurrent process dissolves it on disk before the lock is taken.
		const staleTeam = loadTeam(fixture.paths);
		expect(poolBy(staleTeam, "vanished")).toBeDefined();
		const disk = loadTeam(fixture.paths);
		dissolvePoolRecord(disk, "vanished");
		alignPools(disk);
		saveTeam(fixture.paths, disk);

		host.reload = () => staleTeam;
		const removed = await rt.handlePoolAction("boss", {
			action: "remove",
			name: "vanished",
			members: ["w1"],
		});
		expect(
			removed.ok,
			`remove must not report success when the pool vanished inside the lock: ${removed.message}`,
		).toBe(false);
		expect(removed.message).toMatch(/no longer exists/);
		expect(poolBy(loadTeam(fixture.paths), "vanished"), "the vanished pool must not be resurrected").toBeUndefined();
	} finally {
		host.reload = originalReload;
		rt.stop();
	}
});
