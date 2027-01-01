import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ordonPaths } from "../../src/project/paths.ts";
import { ensureDirs, fireMembers, hireMembers, loadTeam, saveTeam, saveTeamNow } from "../../src/team/team.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";

function makeRuntime(
	tag: string,
	members: Array<{ name: string; codename: string; role: "manager" | "worker"; department: string }>,
	onChange: () => void = () => {},
): { dir: string; paths: ReturnType<typeof ordonPaths>; runtime: OrdonRuntime } {
	const dir = mkdtempSync(join(tmpdir(), `ordon-focus-${tag}-`));
	const paths = ordonPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, members);
	saveTeam(paths, team);
	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {}, onChange });
	return { dir, paths, runtime };
}

function cleanup(entry: { dir: string; runtime: OrdonRuntime }): void {
	entry.runtime.stop();
	rmSync(entry.dir, { recursive: true, force: true });
}

it("firing a member clears focus on that member without disturbing focus on another member", async () => {
	const entry = makeRuntime("fire", [
		{ name: "w1", codename: "Ada", role: "worker", department: "core" },
		{ name: "w2", codename: "Ben", role: "worker", department: "core" },
	]);
	try {
		entry.runtime.focusOn("w1");
		expect(entry.runtime.focus).toBe("w1");

		const other = await entry.runtime.fire(["w2"]);
		expect(other.ok, other.message).toBe(true);
		expect(entry.runtime.focus, "firing an unrelated member must keep the current focus").toBe("w1");

		const fired = await entry.runtime.fire(["w1"]);
		expect(fired.ok, fired.message).toBe(true);
		expect(entry.runtime.focus, "a fired member must not remain the focus target").toBeUndefined();
		expect(entry.runtime.canTakeUserInput()).toBe(false);
	} finally {
		cleanup(entry);
	}
});

it("dissolving a department clears focus on a member who left with it", async () => {
	const entry = makeRuntime("dissolve", [
		{ name: "m1", codename: "Mina", role: "manager", department: "core" },
		{ name: "w1", codename: "Ada", role: "worker", department: "core" },
	]);
	try {
		entry.runtime.focusOn("w1");
		expect(entry.runtime.focus).toBe("w1");

		const dissolved = await entry.runtime.dissolveDepartment("core", "focus lifecycle test");
		expect(dissolved.ok, dissolved.message).toBe(true);
		expect(entry.runtime.focus, "a member departed with its dissolved department must lose focus").toBeUndefined();
	} finally {
		cleanup(entry);
	}
});

it("focus drops a member fired by another foreground as soon as the getter re-reads the roster", () => {
	const entry = makeRuntime("external-fire", [
		{ name: "w1", codename: "Ada", role: "worker", department: "core" },
		{ name: "w2", codename: "Ben", role: "worker", department: "core" },
	]);
	try {
		entry.runtime.focusOn("w1");
		expect(entry.runtime.focus).toBe("w1");

		const live = loadTeam(entry.paths);
		const members = Object.fromEntries(Object.entries(live.members).filter(([name]) => name !== "w1")) as typeof live.members;
		saveTeamNow(entry.paths, { ...live, members });

		expect(entry.runtime.focus, "a stale focus must not survive an external fire").toBeUndefined();
	} finally {
		cleanup(entry);
	}
});

it("same-name rehire with a new generation does not inherit the previous member's focus", () => {
	const entry = makeRuntime("rehire", [{ name: "w1", codename: "Ada", role: "worker", department: "core" }]);
	try {
		entry.runtime.focusOn("w1");
		expect(entry.runtime.focus).toBe("w1");

		const next = loadTeam(entry.paths);
		fireMembers(next, entry.paths, ["w1"]);
		hireMembers(next, entry.paths, [{ name: "w1", codename: "Ada", role: "worker", department: "core" }]);
		saveTeamNow(entry.paths, next);

		expect(entry.runtime.focus, "focus is bound to the selected generation, not just the member name").toBeUndefined();
		const reloaded = entry.runtime.reload();
		expect(reloaded.members.w1?.generation, "precondition: the replacement is generation 2").toBe(2);
		expect(entry.runtime.focus).toBeUndefined();
	} finally {
		cleanup(entry);
	}
});

it("an externally invalidated focus schedules a deferred change notification instead of notifying inside the getter", async () => {
	let changes = 0;
	const entry = makeRuntime("notify", [{ name: "w1", codename: "Ada", role: "worker", department: "core" }], () => {
		changes += 1;
	});
	try {
		entry.runtime.focusOn("w1");
		const live = loadTeam(entry.paths);
		const members = Object.fromEntries(Object.entries(live.members).filter(([name]) => name !== "w1")) as typeof live.members;
		saveTeamNow(entry.paths, { ...live, members });

		const before = changes;
		expect(entry.runtime.focus).toBeUndefined();
		expect(changes, "the getter must not re-enter onChange synchronously").toBe(before);
		await Promise.resolve();
		expect(changes, "the cleared focus must still refresh the UI once").toBe(before + 1);
		expect(entry.runtime.focus).toBeUndefined();
		await Promise.resolve();
		expect(changes, "an already-cleared focus must not notify again").toBe(before + 1);
	} finally {
		cleanup(entry);
	}
});

it("reading focus with an unreadable roster does not throw", () => {
	const entry = makeRuntime("corrupt", [{ name: "w1", codename: "Ada", role: "worker", department: "core" }]);
	try {
		entry.runtime.focusOn("w1");
		writeFileSync(entry.paths.team, "{ this is not a roster");
		expect(() => entry.runtime.focus, "focus is read during rendering/input routing and must stay non-throwing").not.toThrow();
		expect(entry.runtime.canTakeUserInput(), "availability still fails closed on an unreadable roster").toBe(false);
	} finally {
		cleanup(entry);
	}
});
