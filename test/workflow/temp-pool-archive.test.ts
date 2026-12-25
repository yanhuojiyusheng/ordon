/**
 * Regression tests for temporary-pool release archive semantics.
 *
 * Temporary pool auto-dissolution (`sweepTemporaryPoolsForHost`) and `pool dissolve releaseMembers`
 * release temporary members through `hooks.fireMembers(..., { archive: true })`. Like temporary
 * member auto-release and temporary department auto-dissolution, those members must be archived
 * (no 30-min recall window, not recallable), while an ordinary `fire` keeps its recall semantics.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { poolBy } from "../../src/team/pool.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createHireTool } from "../../src/tools/boss/hire.ts";
import type { VizEvent } from "../../src/tui/view/types.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";

const tmpDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(async () => {
	for (const rt of runtimes.splice(0)) {
		try {
			await rt.stopAndWait();
		} catch {
			// best effort
		}
	}
	for (const dir of tmpDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function initDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tmpDirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	saveTeam(paths, loadTeam(paths));
	return dir;
}

function newRuntime(dir: string, onViz?: (event: VizEvent) => void): StewardRuntime {
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => true, onChange: () => {}, ...(onViz ? { onViz } : {}) });
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => {};
	rt.pool.runTask = async () => ({ status: "done", text: "done" });
	return rt;
}

it("temporary pool auto-dissolution archives released members without a recall entry", async () => {
	const dir = initDir("steward-temp-pool-archive-sweep-");
	const paths = stewardPaths(dir);
	const vizEvents: VizEvent[] = [];
	const rt = newRuntime(dir, (ev) => vizEvents.push(ev));

	const hireTool = createHireTool(() => rt);
	const created = await hireTool.execute(
		"h-burst",
		{
			pools: [
				{
					name: "burst",
					role: "worker",
					temporary: true,
					members: [{ name: "tw1", codename: "TW1" }],
				},
			],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(created.isError, JSON.stringify(created.content)).not.toBe(true);

	const task = await rt.createTask("burst", "Quick read-only check", "boss", undefined, { readOnly: true });
	await rt.settlePending(5_000);
	const fin = await rt.finishTask("boss", task.taskId, { outcome: "done" });
	expect(fin.ok, fin.message).toBe(true);

	const after = loadTeam(paths);
	expect(poolBy(after, "burst")).toBeUndefined();
	expect(after.members.tw1).toBeUndefined();
	expect(after.archived?.tw1, "auto-released temporary pool member must be archived").toBeGreaterThan(0);
	expect(after.recalls ?? [], "auto-released temporary pool member must not leave a recall entry").toEqual([]);
	expect(rt.recalls().map((entry) => entry.name)).not.toContain("tw1");
	const recallAttempt = await rt.recall("tw1");
	expect(recallAttempt.ok, "archived temporary pool member must not be recallable").toBe(false);
	expect(loadTeam(paths).members.tw1).toBeUndefined();

	const autoFire = vizEvents.find(
		(ev): ev is Extract<VizEvent, { kind: "roster_event" }> =>
			ev.kind === "roster_event" && ev.action === "fired" && ev.names.includes("tw1"),
	);
	expect(autoFire, "temporary pool auto-dissolution must emit a roster_event(fired)").toBeDefined();
	expect(autoFire!.actor, "temporary pool auto-dissolution must attribute to system, not boss").toBe("system");
	expect(autoFire!.actorLabel).toBe("⚙ steward");
	expect(autoFire!.note).toBe('temporary pool "burst" auto-dissolved');
});

it("temporary pool dissolve with releaseMembers archives released members without a recall entry", async () => {
	const dir = initDir("steward-temp-pool-archive-dissolve-");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "tw2", codename: "TW2", role: "worker", department: "", temporary: true }]);
	saveTeam(paths, team);

	const vizEvents: VizEvent[] = [];
	const rt = newRuntime(dir, (ev) => vizEvents.push(ev));
	const created = await rt.handlePoolAction("boss", {
		action: "create",
		name: "burst2",
		role: "worker",
		temporary: true,
		members: ["tw2"],
	});
	expect(created.ok, created.message).toBe(true);

	const dissolved = await rt.handlePoolAction("boss", {
		action: "dissolve",
		name: "burst2",
		releaseMembers: true,
	});
	expect(dissolved.ok, dissolved.message).toBe(true);

	const after = loadTeam(paths);
	expect(poolBy(after, "burst2")).toBeUndefined();
	expect(after.members.tw2).toBeUndefined();
	expect(after.archived?.tw2, "dissolved temporary pool member must be archived").toBeGreaterThan(0);
	expect(after.recalls ?? [], "dissolved temporary pool member must not leave a recall entry").toEqual([]);
	expect(rt.recalls().map((entry) => entry.name)).not.toContain("tw2");
	const recallAttempt = await rt.recall("tw2");
	expect(recallAttempt.ok, "archived temporary pool member must not be recallable").toBe(false);
	expect(loadTeam(paths).members.tw2).toBeUndefined();

	const manualFire = vizEvents.find(
		(ev): ev is Extract<VizEvent, { kind: "roster_event" }> =>
			ev.kind === "roster_event" && ev.action === "fired" && ev.names.includes("tw2"),
	);
	expect(manualFire, "manual pool dissolve release must emit a roster_event(fired)").toBeDefined();
	expect(manualFire!.actor, "manual pool dissolve by boss must remain attributed to boss").toBe("boss");
	expect(manualFire!.actorLabel).toBe("boss");
});

it("standalone temporary member and temporary department auto-releases attribute roster_event to system", async () => {
	const dir = initDir("steward-temp-system-viz-");
	const paths = stewardPaths(dir);
	const vizEvents: VizEvent[] = [];
	const rt = newRuntime(dir, (ev) => vizEvents.push(ev));

	const hireTool = createHireTool(() => rt);
	const hired = await hireTool.execute(
		"h-temp-actors",
		{
			members: [{ name: "tw_solo", codename: "Solo", role: "worker", temporary: true }],
			departments: [
				{
					name: "strike",
					temporary: true,
					manager: { name: "tm_lead", codename: "Lead" },
					members: [{ name: "tw_dept", codename: "Staff", role: "worker" }],
				},
			],
		},
		undefined,
		undefined,
		{} as never,
	);
	expect(hired.isError, JSON.stringify(hired.content)).not.toBe(true);

	const soloTask = await rt.createTask("tw_solo", "One-off check", "boss", undefined, { readOnly: true });
	await rt.settlePending(5_000);
	const soloFin = await rt.finishTask("boss", soloTask.taskId, { outcome: "done" });
	expect(soloFin.ok, soloFin.message).toBe(true);

	const soloFire = vizEvents.find(
		(ev): ev is Extract<VizEvent, { kind: "roster_event" }> =>
			ev.kind === "roster_event" && ev.action === "fired" && ev.names.includes("tw_solo"),
	);
	expect(soloFire, "standalone temporary auto-release must emit roster_event(fired)").toBeDefined();
	expect(soloFire!.actor).toBe("system");
	expect(soloFire!.actorLabel).toBe("⚙ steward");
	expect(soloFire!.note).toBe("temporary auto-release");

	const deptTask = await rt.createTask("tm_lead", "One-off squad mission", "boss", undefined, { readOnly: true });
	await rt.settlePending(5_000);
	const deptFin = await rt.finishTask("boss", deptTask.taskId, { outcome: "done" });
	expect(deptFin.ok, deptFin.message).toBe(true);

	const deptFire = vizEvents.find(
		(ev): ev is Extract<VizEvent, { kind: "roster_event" }> =>
			ev.kind === "roster_event" && ev.action === "fired" && ev.names.includes("tm_lead"),
	);
	expect(deptFire, "temporary department auto-dissolve must emit roster_event(fired)").toBeDefined();
	expect(deptFire!.actor).toBe("system");
	expect(deptFire!.actorLabel).toBe("⚙ steward");
	expect(deptFire!.names).toEqual(expect.arrayContaining(["tm_lead", "tw_dept"]));
	expect(deptFire!.note).toBe('temporary department "strike" auto-dissolved');
	expect(loadTeam(paths).members.tw_solo).toBeUndefined();
	expect(loadTeam(paths).members.tm_lead).toBeUndefined();
});

it("ordinary fire keeps recall semantics (no archive entry, recallable within the window)", async () => {
	const dir = initDir("steward-temp-pool-archive-fire-");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w3", codename: "W3", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const rt = newRuntime(dir);
	const fired = await rt.fire(["w3"]);
	expect(fired.ok, fired.message).toBe(true);

	const after = loadTeam(paths);
	expect(after.members.w3).toBeUndefined();
	expect(after.archived?.w3, "ordinary fire must not archive the member").toBeUndefined();
	expect((after.recalls ?? []).map((entry) => entry.name)).toEqual(["w3"]);
	expect(rt.recalls().map((entry) => entry.name)).toContain("w3");
	const recalled = await rt.recall("w3");
	expect(recalled.ok, recalled.message).toBe(true);
	expect(loadTeam(paths).members.w3).toBeDefined();
});
