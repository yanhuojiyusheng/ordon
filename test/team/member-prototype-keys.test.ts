import { expect, it } from "vitest";
import { actingVacantDeptsOf } from "../../src/rack/member-tasks.js";
import { addRecall, cloneTeam, dissolveDepartment, expireRecalls, fireMembers, hireMembers, loadTeam, mergeTeam, restoreMember, saveTeam, validateHireMembers } from "../../src/team/team.js";
import type { RecallEntry, Team } from "../../src/team/types.js";
import { ViewFeed } from "../../src/tui/view/index.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { freshProject, trackRuntime } from "../helpers/fixture.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Legal member names collide with inherited `Object.prototype` properties (`constructor`, `toString`, …): the name regex in
 * `src/project/paths.ts` accepts them, and the roster dictionaries are looked up by name. The default fix is "every name-keyed
 * dictionary keeps a null prototype in memory" (`bareRecord()` in `src/team/team.ts`), so these cases assert the empty-roster
 * tables, the whole-team clone, the merge, the fire/recall sweep, the UI accessors and the rack's raw-JSON view all keep it.
 * `__proto__` is not a legal member name (a leading `_` fails `NAME_RE`) and is covered by the department-keys suite.
 */
const PROTO_NAMES = ["prototype", "constructor", "toString", "toLocaleString", "valueOf", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable"];

// Strict null prototype: accepting `Object.prototype` here would make every "must stay null-prototype" assertion vacuous, and the
// inherited-key hole is exactly what a plain `{}` brings back.
const isLiteralNullPrototype = (value: unknown): boolean => Object.getPrototypeOf(value) === null;

// Reads a name-keyed table with a `string`-typed key: a `table["toString"]` literal would narrow to the prototype method's type.
const lookup = <T>(table: Record<string, T>, name: string): T | undefined =>
	(table as Record<string, T | undefined>)[name];

it("prototype keys: a fresh empty team hires each name at generation 1 and keeps it across a disk round-trip", () => {
	const { paths, team } = freshProject("proto-empty");
	expect(isLiteralNullPrototype(team.retired), "the empty roster's retired table must already be a null-prototype record").toBe(true);
	expect(isLiteralNullPrototype(team.tombstones), "the empty roster's tombstone table must already be a null-prototype record").toBe(true);
	const hired = hireMembers(team, paths, PROTO_NAMES.map((name) => ({ name, role: "worker" as const, department: "" })));
	expect(hired.length, "every legal prototype-key name must be hireable in one batch").toBe(PROTO_NAMES.length);
	for (const member of hired) {
		expect(member.generation, `first hire of ${member.name} must be generation 1, got ${JSON.stringify(member.generation)}`).toBe(1);
	}
	saveTeam(paths, team);
	const back = loadTeam(paths);
	expect(Object.keys(back.members).sort(), "no prototype-key member may be dropped on reload").toEqual([...PROTO_NAMES].sort());
	expect(lookup(back.members, "toString")!.generation, "the rehire generation must still be a number on disk").toBe(1);
	expect(back.members.constructor!.name, "the inherited key must read back as the hired member").toBe("constructor");
	expect(isLiteralNullPrototype(back.members), "members read from disk stay null-prototype").toBe(true);
});

it("prototype keys: a whole-team clone keeps the dictionaries null-prototype, so an absent name is not 'already hired'", () => {
	const { paths, team } = freshProject("proto-clone");
	hireMembers(team, paths, [{ name: "constructor", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const copy = cloneTeam(loadTeam(paths));
	expect(isLiteralNullPrototype(copy.members), "cloneTeam must not degrade the member table to Object.prototype").toBe(true);
	expect(isLiteralNullPrototype(copy.retired), "cloneTeam must keep the retired table null-prototype").toBe(true);
	expect(lookup(copy.members, "toString"), "an unhired prototype-key name must not resolve to an inherited function").toBe(undefined);
	validateHireMembers(copy, paths, [{ name: "toString", role: "worker" }]);
	hireMembers(copy, paths, [{ name: "toString", role: "worker", department: "" }]);
	expect(lookup(copy.members, "toString")!.generation, "hiring into a clone must start at generation 1").toBe(1);
	expect(lookup(copy.members, "constructor")!.name, "the pre-existing prototype-key member must survive the clone").toBe("constructor");
});

it("prototype keys: fire then rehire increments the generation and keeps both marker tables null-prototype", () => {
	const { paths, team } = freshProject("proto-fire");
	hireMembers(team, paths, [
		{ name: "valueOf", role: "worker", department: "" },
		{ name: "hasOwnProperty", role: "worker", department: "" },
	]);
	fireMembers(team, paths, ["valueOf"]);
	expect(isLiteralNullPrototype(team.retired), "fireMember must not spread the retired table back to Object.prototype").toBe(true);
	expect(isLiteralNullPrototype(team.tombstones), "fireMember must not spread the tombstone table back to Object.prototype").toBe(true);
	expect(Object.getOwnPropertyNames(team.tombstones), "only the fired name may be tombstoned").toEqual(["valueOf"]);
	const rehired = hireMembers(team, paths, [{ name: "valueOf", role: "worker", department: "" }]);
	expect(rehired[0]!.generation, `rehire must bump the generation to 2, got ${JSON.stringify(rehired[0]!.generation)}`).toBe(2);
	saveTeam(paths, team);
	const back = loadTeam(paths);
	expect(lookup(back.members, "valueOf")!.generation, "the number generation must round-trip through team.json").toBe(2);
	expect(lookup(back.members, "hasOwnProperty")!.name, "the untouched sibling must still be on the roster").toBe("hasOwnProperty");
});

it("prototype keys: mergeTeam keeps an older member whose name is inherited from Object.prototype even when the newer snapshot carries a plain tombstone map", () => {
	const { paths } = freshProject("proto-merge");
	const older = loadTeam(paths);
	hireMembers(older, paths, [{ name: "valueOf", role: "worker", department: "" }]);
	saveTeam(paths, older);
	const memory = loadTeam(paths);
	// A pre-fix in-memory snapshot: `fireMember` used to rebuild the table with an object spread, which resets the prototype.
	memory.tombstones = { w1: Date.now() };
	memory.revision = (older.revision ?? 0) + 1;
	const merged = mergeTeam(memory, older);
	expect(lookup(merged.members, "valueOf"), "an independently added member must not be dropped by an inherited tombstone key").toBeTruthy();
	expect(isLiteralNullPrototype(merged.tombstones), "mergeTeam must hand back a null-prototype tombstone table").toBe(true);
	expect(isLiteralNullPrototype(merged.members), "mergeTeam must hand back a null-prototype member table").toBe(true);
	expect(merged.members.toString, "no inherited key may leak into the merged roster").toBe(undefined);
});

it("prototype keys: mergeTeam returns null-prototype revival and dissolve tables even when the newer snapshot is plain", () => {
	const { paths, team } = freshProject("proto-merge-marks");
	hireMembers(team, paths, [{ name: "constructor", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const older = loadTeam(paths);
	const memory = loadTeam(paths);
	// A pre-fix in-memory snapshot: the marker tables were rebuilt with object spreads, so their prototype is `Object.prototype`.
	memory.revived = { constructor: Date.now() } as Record<string, number>;
	memory.dissolvedDep = { toString: Date.now() } as Record<string, number>;
	memory.revision = (older.revision ?? 0) + 1;
	const merged = mergeTeam(memory, older);
	expect(merged.revived, "the revival table must survive the merge").toBeTruthy();
	expect(isLiteralNullPrototype(merged.revived), "mergeTeam must hand back a null-prototype revival table").toBe(true);
	expect(isLiteralNullPrototype(merged.dissolvedDep), "mergeTeam must hand back a null-prototype dissolve table").toBe(true);
	expect(merged.revived!.valueOf, "an unhired name must not read as revived through the prototype chain").toBe(undefined);
	expect(Object.getOwnPropertyNames(merged.revived), "only the revived name may be present").toEqual(["constructor"]);
});

it("prototype keys: the recall sweep and dissolve marker keep null-prototype tables", () => {
	const { paths, team } = freshProject("proto-recall");
	hireMembers(team, paths, [{ name: "constructor", role: "worker", department: "" }, { name: "isPrototypeOf", role: "worker", department: "" }]);
	const fired = fireMembers(team, paths, ["constructor"]);
	const entry = addRecall(team, fired[0]!, "fire");
	expireRecalls(team, entry.deadline + 1);
	expect(Object.getOwnPropertyNames(team.archived ?? {}), "only the expired name may be archived").toEqual(["constructor"]);
	expect(isLiteralNullPrototype(team.archived), "expireRecalls must not spread the archive table back to Object.prototype").toBe(true);
	dissolveDepartment(team, "constructor");
	expect(isLiteralNullPrototype(team.dissolvedDep), "dissolveDepartment must keep the dissolve table null-prototype").toBe(true);
	expect(lookup(team.dissolvedDep!, "toString"), "an undissolved prototype-key department must not read as dissolved").toBe(undefined);
});

it("prototype keys: restoreMember does not mistake an inherited member for an active one", () => {
	const { paths, team } = freshProject("proto-recall-restore");
	hireMembers(team, paths, [{ name: "propertyIsEnumerable", role: "worker", department: "" }]);
	const fired = fireMembers(team, paths, ["propertyIsEnumerable"]);
	const entry: RecallEntry = addRecall(team, fired[0]!, "fire");
	// A snapshot whose member table lost the null prototype (the shape a pre-fix in-memory roster had after a clone).
	const plain: Team = { ...team, members: { ...team.members } };
	expect(plain.members.valueOf, "the fixture must really be a plain table").toBeTypeOf("function");
	expect(plain.members.constructor, "the inherited lookup must be observable").toBeTypeOf("function");
	const restored = restoreMember(plain, entry);
	expect(restored.name, "recall must succeed instead of throwing 'member already active'").toBe("propertyIsEnumerable");
	expect(lookup(plain.members, "propertyIsEnumerable")!.generation, "the recalled member keeps its generation").toBe(1);
});

it("prototype keys: a real runtime admits a prototype-key name into a fresh team only through approval, and persists it", async () => {
	const { dir } = freshProject("proto-runtime-first");
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	trackRuntime(runtime);
	const asked = await runtime.hire([{ name: "constructor", codename: "Ct", role: "worker" }]);
	expect(!asked.ok && asked.status === "pending", `the first hire still needs approval: ${asked.message}`).toBeTruthy();
	const approved = await runtime.approveHire();
	expect(approved.ok, `approval must admit the batch instead of rejecting it as 'already exists': ${approved.message}`).toBeTruthy();
	const back = loadTeam(runtime.paths);
	expect(lookup(back.members, "constructor")!.generation, "the admitted member must be on disk at a numeric generation").toBe(1);
});

it("prototype keys: a real runtime auto-admits a prototype-key name into an existing team", async () => {
	const { paths, team, dir } = freshProject("proto-runtime-join");
	hireMembers(team, paths, [
		{ name: "w1", codename: "Wu", role: "worker", department: "" },
		{ name: "w2", codename: "Vee", role: "worker", department: "" },
	]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	trackRuntime(runtime);
	const joined = await runtime.hire([{ name: "toString", codename: "Ts", role: "worker" }]);
	expect(joined.ok, `an existing team must join directly instead of failing the clone check: ${joined.message}`).toBeTruthy();
	const back = loadTeam(runtime.paths);
	expect(lookup(back.members, "toString")!.name, "the joined member must be on disk").toBe("toString");
	expect(back.members.w1!.name, "the pre-existing roster must survive").toBe("w1");
});

it("prototype keys: the TUI feed hands out null-prototype bubble and transition tables", () => {
	const feed = new ViewFeed();
	const now = Date.now();
	feed.triggerBubble({ id: "m1", ts: now, from: "boss", fromLabel: "Boss", to: "constructor", toLabel: "Ct", kind: "user", summary: "hi" }, now);
	feed.markDeadTransition("toString", now);
	const bubbles = feed.activeBubbles(now);
	const transitions = feed.activeTransitions(now);
	expect(isLiteralNullPrototype(bubbles), "activeBubbles must not return a plain object keyed by member name").toBe(true);
	expect(isLiteralNullPrototype(transitions), "activeTransitions must not return a plain object keyed by member name").toBe(true);
	expect(lookup(bubbles, "constructor")!.msg.to, "the hired bubble is reachable under its own key").toBe("constructor");
	expect(lookup(bubbles, "toString"), "an unannounced prototype-key name must not read as an inherited bubble").toBe(undefined);
	expect(lookup(transitions, "constructor"), "an unmarked prototype-key name must not read as an inherited transition").toBe(undefined);
	expect(lookup(transitions, "toString")!.kind, "the marked transition is reachable under its own key").toBe("dead");
});

it("prototype keys: the rack's raw-JSON roster view counts a seated manager named after an inherited property as in post", () => {
	const { paths } = freshProject("proto-member-tasks");
	const roster = {
		version: 1,
		departments: [
			{ name: "core", manager: "", members: ["constructor"] },
			{ name: "docs", manager: "constructor", members: [], parent: "core" },
			{ name: "qa", manager: "", members: [], parent: "docs" },
		],
		members: {
			constructor: { name: "constructor", codename: "Ct", role: "manager", department: "docs" },
		},
	};
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(join(paths.root, "team.json"), JSON.stringify(roster));
	const acting = actingVacantDeptsOf(paths.root, "constructor", "manager");
	expect(acting.has("qa"), `a seated manager backstops its vacant child department, got ${[...acting].join("/") || "none"}`).toBe(true);
});
