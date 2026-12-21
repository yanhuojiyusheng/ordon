/**
 * Regression for Wade wave-4 finding 4: `handlePoolActionForHost` accepted `options.actorGeneration` but never
 * read it, so a stale member session (same name rehired into a new generation) could still create / modify /
 * dissolve pools through the pool RPC and host paths.
 *
 * The fix verifies the actor generation at entry and re-verifies it against the roster loaded inside each
 * `withStateLock` callback before any pool mutation (same pattern as `updateTaskForHost`).
 */

import { expect, it } from "vitest";
import { poolBy } from "../../src/team/pool.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { Team } from "../../src/team/types.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject } from "../helpers/fixture.ts";

function makeRuntime(dir: string): StewardRuntime {
	const rt = new StewardRuntime({
		cwd: dir,
		sessionId: `sess-pool-gen-${Date.now().toString(36)}`,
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

function seedSquad(tag: string) {
	const fixture = freshProject(`pool-action-generation-${tag}`);
	hireMembers(fixture.team, fixture.paths, [
		{ name: "m_fix", codename: "Lead", role: "manager", department: "Fix section" },
		{ name: "w1", codename: "W1", role: "worker", department: "Fix section" },
		{ name: "w2", codename: "W2", role: "worker", department: "Fix section" },
		{ name: "w3", codename: "W3", role: "worker", department: "Fix section" },
	]);
	saveTeam(fixture.paths, fixture.team);
	const gen = fixture.team.members.m_fix?.generation ?? 1;
	return { ...fixture, gen };
}

it("rejects stale-generation pool create/add/remove/dissolve with no persisted change", async () => {
	const { dir, paths, gen } = seedSquad("entry");
	const rt = makeRuntime(dir);
	try {
		const created = await rt.handlePoolAction(
			"m_fix",
			{ action: "create", name: "gpool", role: "worker", members: ["w1", "w2"] },
			{ actorGeneration: gen },
		);
		expect(created.ok, created.message).toBe(true);
		expect(poolBy(loadTeam(paths), "gpool")?.members).toEqual(["w1", "w2"]);

		const stale = gen + 98;
		const staleCreate = await rt.handlePoolAction(
			"m_fix",
			{ action: "create", name: "gpool2", role: "worker", members: ["w3"] },
			{ actorGeneration: stale },
		);
		expect(staleCreate.ok, `stale create must be refused: ${staleCreate.message}`).toBe(false);
		expect(poolBy(loadTeam(paths), "gpool2"), "stale create must not persist a pool").toBeUndefined();

		const staleAdd = await rt.handlePoolAction(
			"m_fix",
			{ action: "add", name: "gpool", members: ["w3"] },
			{ actorGeneration: stale },
		);
		expect(staleAdd.ok, `stale add must be refused: ${staleAdd.message}`).toBe(false);
		expect(poolBy(loadTeam(paths), "gpool")?.members, "stale add must not change pool members").toEqual(["w1", "w2"]);

		const staleRemove = await rt.handlePoolAction(
			"m_fix",
			{ action: "remove", name: "gpool", members: ["w1"] },
			{ actorGeneration: stale },
		);
		expect(staleRemove.ok, `stale remove must be refused: ${staleRemove.message}`).toBe(false);
		expect(poolBy(loadTeam(paths), "gpool")?.members, "stale remove must not change pool members").toEqual(["w1", "w2"]);

		const staleDissolve = await rt.handlePoolAction(
			"m_fix",
			{ action: "dissolve", name: "gpool" },
			{ actorGeneration: stale },
		);
		expect(staleDissolve.ok, `stale dissolve must be refused: ${staleDissolve.message}`).toBe(false);
		expect(poolBy(loadTeam(paths), "gpool"), "stale dissolve must not remove the pool").toBeDefined();

		// The current generation still works after the stale attempts.
		const addOk = await rt.handlePoolAction(
			"m_fix",
			{ action: "add", name: "gpool", members: ["w3"] },
			{ actorGeneration: gen },
		);
		expect(addOk.ok, addOk.message).toBe(true);
		expect(poolBy(loadTeam(paths), "gpool")?.members).toEqual(["w1", "w2", "w3"]);
	} finally {
		rt.stop();
	}
});

it("re-verifies the actor generation inside the state lock when a rehire lands after the entry reload", async () => {
	const { dir, paths, gen } = seedSquad("inlock");
	const rt = makeRuntime(dir);
	const host = (rt as unknown as { host: { reload: () => Team } }).host;
	const originalReload = host.reload.bind(host);
	try {
		const createdByLead = await rt.handlePoolAction(
			"m_fix",
			{ action: "create", name: "lockpool", role: "worker", members: ["w1", "w2"] },
			{ actorGeneration: gen },
		);
		expect(createdByLead.ok, createdByLead.message).toBe(true);

		// Roster snapshot as it looked at entry (m_fix at the current generation).
		const staleTeam = loadTeam(paths);
		expect(staleTeam.members.m_fix?.generation ?? 1).toBe(gen);

		// A concurrent rehire of m_fix (generation N+1) lands on disk after the entry reload.
		const disk = loadTeam(paths);
		disk.members.m_fix = { ...disk.members.m_fix!, generation: gen + 1 };
		saveTeam(paths, disk);

		// Pin the entry reload to the stale snapshot so only the in-lock re-verification can catch the rehire.
		host.reload = () => staleTeam;
		const dissolveRefused = await rt.handlePoolAction(
			"m_fix",
			{ action: "dissolve", name: "lockpool" },
			{ actorGeneration: gen },
		);
		const createRefused = await rt.handlePoolAction(
			"m_fix",
			{ action: "create", name: "lockpool2", role: "worker", members: ["w3"] },
			{ actorGeneration: gen },
		);

		expect(dissolveRefused.ok, `in-lock recheck must refuse a stale dissolve: ${dissolveRefused.message}`).toBe(false);
		expect(poolBy(loadTeam(paths), "lockpool"), "the pool must survive a refused in-lock dissolve").toBeDefined();
		expect(createRefused.ok, `in-lock recheck must refuse a stale create: ${createRefused.message}`).toBe(false);
		expect(poolBy(loadTeam(paths), "lockpool2"), "a refused in-lock create must not persist").toBeUndefined();
	} finally {
		host.reload = originalReload;
		rt.stop();
	}
});
