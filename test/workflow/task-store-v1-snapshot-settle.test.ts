/**
 * Domain B (`task-ledger-persist`): the v1 legacy snapshot's state semantics and finish settlement.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import { readMemberTasksFromDisk } from "../../src/rack/member-tasks.ts";
import { loadTeam } from "../../src/team/team.ts";
import { buildMemberState } from "../../src/workflow/inject.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger, TaskStore } from "../../src/workflow/task-store.ts";
import { spawnProbe } from "../helpers/child-probe.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	buildTeam,
	expectDefined,
	firstText,
	ledgerHeader,
	memberOf,
	openSnapshotFront,
	probeScript,
	readLedgerOnBothSides,
	runtimeInternals,
	seedLedger,
	snapshotLegacyPackage,
	snapshotV1Ledger,
	snapshotV2Ledger,
	stopSnapshotFront,
	stubPool,
	tasksInternals,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/F8-Old package authority boundary four states: A deleted / old package repaired / old package new unmigrated rows / coexist diagnostics — each state asserts both frontend and rack; after write then read, no resurrection and no loss of unmigrated rows", async () => {
	const fixture = freshProject("legacy-authority");
	buildTeam(fixture);
	const rackView = () =>
		readMemberTasksFromDisk(fixture.paths.root, "w1", "worker");

	// Start of the same disk snapshot: the v2 main table holds only t-live, and the v2 header already records {t-del,t-live} (= the state after the foreground's finish removed t-del),
	// both t-del and t-live are still in the legacy package (= a retained legacy package that was never cleared).
	const deletedId = "t-del";
	const liveId = "t-live";
	const newId = "t-new";
	const liveTasks = [
		{
			taskId: liveId,
			target: "w1",
			state: "active",
			text: "Active task exists",
		},
	];
	const legacyPair = [
		{
			taskId: deletedId,
			target: "w1",
			state: "active",
			text: "Old package residue of a closed task",
		},
		{ taskId: liveId, target: "w1", state: "active", text: "Old package copy" },
	];
	writeFileSync(
		fixture.paths.tasks,
		snapshotV2Ledger(liveTasks, [deletedId, liveId]),
		"utf8",
	);
	writeFileSync(
		fixture.paths.assignedTasks,
		snapshotLegacyPackage(legacyPair),
		"utf8",
	);

	// ---- State 1: A(t-del) is deleted while the legacy package is still retained → the foreground must not list it and the rack must not resurrect it.
	const front1 = await openSnapshotFront(fixture.dir, "sess-auth-1");
	expect(
		!front1.text.includes(deletedId),
		`State ① frontend must not list finished t-del: ${front1.text}`,
	).toBeTruthy();
	expect(
		front1.text.includes(liveId),
		`State ① frontend must list active tasks: ${front1.text}`,
	).toBeTruthy();
	const rack1 = rackView();
	expect(
		rack1.includes(liveId),
		`State ① rack must list active tasks: ${rack1}`,
	).toBeTruthy();
	expect(
		!rack1.includes(deletedId),
		`State ① rack side must not resurrect deleted t-del from retained old package: ${rack1}`,
	).toBeTruthy();
	await stopSnapshotFront(front1);

	// ---- State (2): the legacy package breaks halfway through a read and is read again after the user fixed it => "cannot read" is reported once, and once fixed neither side revives t-del.
	writeFileSync(
		fixture.paths.assignedTasks,
		'{ "version": 1, "tasks": [ { "taskId": "t-del", "tar',
		"utf8",
	);
	const front2a = await openSnapshotFront(fixture.dir, "sess-auth-2a");
	expect(
		front2a.warnings.some(
			(message) =>
				message.includes("assigned-tasks.json") &&
				message.includes("cannot be read"),
		),
		`State ② must report "unreadable" diagnostic when old package broken: ${JSON.stringify(front2a.warnings)}`,
	).toBeTruthy();
	expect(
		!front2a.text.includes(deletedId),
		`State ② frontend must not list t-del when old package broken: ${front2a.text}`,
	).toBeTruthy();
	const rack2a = rackView();
	expect(
		!rack2a.includes(deletedId),
		`State ② rack must not list t-del when old package broken: ${rack2a}`,
	).toBeTruthy();
	expect(
		rack2a.includes("[LEDGER DIAGNOSTICS]") &&
			rack2a.includes("cannot be read"),
		`State ② rack side must still give broken old package diagnostic: ${rack2a}`,
	).toBeTruthy();
	await stopSnapshotFront(front2a);

	writeFileSync(
		fixture.paths.assignedTasks,
		snapshotLegacyPackage(legacyPair),
		"utf8",
	);
	const front2b = await openSnapshotFront(fixture.dir, "sess-auth-2b");
	expect(
		front2b.warnings.every((message) => !message.includes("cannot be read")),
		`State ② must not report unreadable after old package fixed: ${JSON.stringify(front2b.warnings)}`,
	).toBeTruthy();
	expect(
		!front2b.text.includes(deletedId),
		`State ② frontend must still not list t-del after old package fixed: ${front2b.text}`,
	).toBeTruthy();
	const rack2b = rackView();
	expect(
		!rack2b.includes(deletedId),
		`State ② rack must still not resurrect t-del after old package fixed: ${rack2b}`,
	).toBeTruthy();
	expect(
		rack2b.includes(liveId),
		`State ② rack must still list active tasks after old package fixed: ${rack2b}`,
	).toBeTruthy();
	await stopSnapshotFront(front2b);

	// ---- State (3): the legacy package gains one row never migrated, t-new => both sides must migrate it (the package only fills rows outside the known list).
	writeFileSync(
		fixture.paths.assignedTasks,
		snapshotLegacyPackage([
			...legacyPair,
			{
				taskId: newId,
				target: "w1",
				state: "active",
				text: "Not migrated into new row",
			},
		]),
		"utf8",
	);
	const front3 = await openSnapshotFront(fixture.dir, "sess-auth-3");
	expect(
		front3.text.includes(newId),
		`State ③ frontend must migrate in unrecorded t-new: ${front3.text}`,
	).toBeTruthy();
	expect(
		!front3.text.includes(deletedId),
		`State ③ frontend must still not list t-del: ${front3.text}`,
	).toBeTruthy();
	const rack3 = rackView();
	expect(
		rack3.includes(newId),
		`State ③ rack must migrate in unrecorded t-new: ${rack3}`,
	).toBeTruthy();
	expect(
		!rack3.includes(deletedId),
		`State ③ rack must still not resurrect t-del: ${rack3}`,
	).toBeTruthy();
	await stopSnapshotFront(front3);

	// ---- State (4): main format and legacy package coexist with illegal package rows => valid rows visible on both sides plus one diagnostic each, and t-del still does not revive.
	writeFileSync(
		fixture.paths.assignedTasks,
		snapshotLegacyPackage([
			...legacyPair,
			{
				taskId: newId,
				target: "w1",
				state: "active",
				text: "Not migrated into new row",
			},
			{ taskId: "t-bad", state: "active", text: "illegal row missing target" },
		]),
		"utf8",
	);
	const front4 = await openSnapshotFront(fixture.dir, "sess-auth-4");
	expect(
		front4.text.includes(newId),
		`State ④ frontend must list valid row t-new: ${front4.text}`,
	).toBeTruthy();
	expect(
		!front4.text.includes(deletedId),
		`State ④ frontend must still not list t-del: ${front4.text}`,
	).toBeTruthy();
	const legacyFaults = front4.warnings.filter((message) =>
		message.includes("assigned-tasks.json"),
	);
	expect(
		legacyFaults.length === 1 &&
			expectDefined(
				legacyFaults[0],
				"Precondition: legacyFaults[0] must exist",
			).includes("t-bad"),
		`State ④ frontend must name old package invalid row and warn only once: ${JSON.stringify(front4.warnings)}`,
	).toBeTruthy();
	const rack4 = rackView();
	expect(
		rack4.includes(newId),
		`State ④ rack must list valid row t-new: ${rack4}`,
	).toBeTruthy();
	expect(
		!rack4.includes(deletedId),
		`State ④ rack must still not resurrect t-del: ${rack4}`,
	).toBeTruthy();
	expect(
		rack4.includes("could not be fully merged") && rack4.includes("t-bad"),
		`State ④ rack side must still give old package invalid row diagnostic: ${rack4}`,
	).toBeTruthy();

	// ---- Read after the write side (simulating a restart): after the foreground persists (including the migrated list) the same legacy package is put back by hand,
	// and both the restarted foreground and the rack must "not revive t-del, not lose the just-migrated t-new".
	const mutation = front4.rt.taskStore.mutate((tasks, markDirty) => {
		const live = tasks.get(liveId);
		if (live) live.title = "Write-side change";
		markDirty();
	});
	expect(
		mutation.applied,
		`State ④ write side must persist successfully: ${JSON.stringify(mutation)}`,
	).toBe(true);
	const written = JSON.parse(readFileSync(fixture.paths.tasks, "utf8"));
	expect(
		Array.isArray(written.legacyMigrated) &&
			written.legacyMigrated.includes(deletedId),
		`the write side must put the evidenced deleted task t-del into the roster (t-new has no migration evidence and must not be stamped): ${JSON.stringify(written.legacyMigrated)}`,
	).toBeTruthy();
	expect(
		Array.isArray(written.legacyUnverified) &&
			written.legacyUnverified.includes(newId),
		`t-new without migration evidence must be recorded in the unverified list: ${JSON.stringify(written.legacyUnverified)}`,
	).toBeTruthy();
	expect(
		!written.legacyMigrated?.includes(newId),
		`Orphan without evidence must not enter migrated list: ${JSON.stringify(written.legacyMigrated)}`,
	).toBeTruthy();
	await stopSnapshotFront(front4);

	// Put the legacy package back by hand (simulating "the package was not cleaned up / was restored"): t-del on the migrated list still must not revive.
	writeFileSync(
		fixture.paths.assignedTasks,
		snapshotLegacyPackage([
			...legacyPair,
			{
				taskId: newId,
				target: "w1",
				state: "active",
				text: "Not migrated into new row",
			},
		]),
		"utf8",
	);
	const front5 = await openSnapshotFront(fixture.dir, "sess-auth-5");
	expect(
		!front5.text.includes(deletedId),
		`foreground must not revive t-del after restart: ${front5.text}`,
	).toBeTruthy();
	expect(
		front5.text.includes(newId),
		`foreground must not lose t-new after restart: ${front5.text}`,
	).toBeTruthy();
	const rack5 = rackView();
	expect(
		!rack5.includes(deletedId),
		`Rack must not revive t-del after restart: ${rack5}`,
	).toBeTruthy();
	expect(
		rack5.includes(newId),
		`Rack must not lose t-new after restart: ${rack5}`,
	).toBeTruthy();
	await stopSnapshotFront(front5);
});
it("task-ledger-persist/G1-v1 main snapshot with legal state (active/queued/pending_review): both sides must preserve as-is with same criteria; must not normalize to active", async () => {
	const side = await readLedgerOnBothSides("v1-legal-states", {
		tasksText: snapshotV1Ledger([
			{ taskId: "t-v1-active", target: "w1", state: "active", text: "Running" },
			{ taskId: "t-v1-queued", target: "w1", state: "queued", text: "Queued" },
			{
				taskId: "t-v1-review",
				target: "w1",
				state: "pending_review",
				text: "Pending acceptance",
			},
		]),
	});
	expect(
		!side.rackText.startsWith(side.prefix),
		`G1 valid v1 state must not be reported as broken: ${side.rackText}`,
	).toBeTruthy();
	expect(
		side.rackText.includes("- t-v1-queued [queued]"),
		`G1 rack must still keep queued: ${side.rackText}`,
	).toBeTruthy();
	expect(
		side.rackText.includes("- t-v1-review [pending_review]"),
		`G1 rack must retain pending_review as before: ${side.rackText}`,
	).toBeTruthy();
	expect(
		side.warnings.every((message) => !message.includes("tasks.json")),
		`G1 valid v1 snapshot must have no diagnostic warnings: ${JSON.stringify(side.warnings)}`,
	).toBeTruthy();
	expect(
		side.warnings.length,
		`G1 valid v1 snapshot must have no warnings: ${JSON.stringify(side.warnings)}`,
	).toBe(0);
	// Foreground: a v1 snapshot's queued / pending_review must appear exactly as the rack sees it (never lifted to active).
	expect(
		firstText(side.bossRes.content).includes("t-v1-queued") &&
			firstText(side.bossRes.content).includes("[queued]"),
		`G1 frontend must still keep queued: [${firstText(side.bossRes.content)}]`,
	).toBeTruthy();
	expect(
		firstText(side.bossRes.content).includes("t-v1-review") &&
			firstText(side.bossRes.content).includes("[pending_review]"),
		`G1 frontend must still keep pending_review: [${firstText(side.bossRes.content)}]`,
	).toBeTruthy();
	expect(
		side.bossRes.isError,
		`G1 frontend must not report broken: ${JSON.stringify(side.bossRes)}`,
	).not.toBe(true);
});
it("task-ledger-persist/G2-v1 main snapshot single record invalid state: per-row tolerance for migration compatibility (skip row + one diagnostic); must not report entire ledger corrupt, must not treat row as active", async () => {
	const side = await readLedgerOnBothSides("v1-bad-state", {
		tasksText: snapshotV1Ledger([
			{ taskId: "t-v1-good", target: "w1", state: "active", text: "Good row" },
			{
				taskId: "t-v1-bad",
				target: "w1",
				state: "donee",
				text: "Manually corrupted status",
			},
			{
				taskId: "t-v1-num",
				target: "w1",
				state: 3,
				text: "Status written as a number",
			},
		]),
	});
	expect(
		!side.rackText.startsWith(side.prefix),
		`G2 v1 single invalid state must not report the whole file as broken: ${side.rackText}`,
	).toBeTruthy();
	expect(
		side.rackText.includes("- t-v1-good [active]"),
		`G2 rack must still list valid rows: ${side.rackText}`,
	).toBeTruthy();
	expect(
		!side.rackText.includes("- t-v1-bad ["),
		`G2 rack must not list invalid state rows as active: ${side.rackText}`,
	).toBeTruthy();
	expect(
		!side.rackText.includes("- t-v1-num ["),
		`G2 rack must not list non-string state rows: ${side.rackText}`,
	).toBeTruthy();
	expect(
		side.rackText.includes("2 record(s)") &&
			side.rackText.includes("t-v1-bad") &&
			side.rackText.includes("t-v1-num"),
		`G2 rack diagnostics must name two invalid rows in one entry: ${side.rackText}`,
	).toBeTruthy();
	const faults = side.warnings.filter((message) =>
		message.includes("tasks.json"),
	);
	expect(
		faults.length === 1 &&
			expectDefined(faults[0], "Precondition: faults[0] must exist").includes(
				"t-v1-bad",
			) &&
			expectDefined(faults[0], "Precondition: faults[0] must exist").includes(
				"t-v1-num",
			),
		`G2 frontend must name two invalid rows and warn only once: ${JSON.stringify(side.warnings)}`,
	).toBeTruthy();
	expect(
		side.bossRes.isError,
		`G2 frontend must not report the whole file as broken: ${JSON.stringify(side.bossRes)}`,
	).not.toBe(true);
	expect(
		firstText(side.bossRes.content).includes("t-v1-good"),
		`G2 frontend must list valid rows: ${firstText(side.bossRes.content)}`,
	).toBeTruthy();
	expect(
		!firstText(side.bossRes.content).includes("t-v1-bad") &&
			!firstText(side.bossRes.content).includes("t-v1-num"),
		`G2 frontend must not list invalid state rows: ${firstText(side.bossRes.content)}`,
	).toBeTruthy();
});
it("task-ledger-persist/G3-v1 main snapshot missing state: both sides normalize to active and visible", async () => {
	const side = await readLedgerOnBothSides("v1-missing-state", {
		tasksText: snapshotV1Ledger([
			{
				taskId: "t-v1-nostate",
				target: "w1",
				text: "Old snapshot has no state",
			},
		]),
	});
	expect(
		!side.rackText.startsWith(side.prefix),
		`G3 v1 missing state must not be reported as broken: ${side.rackText}`,
	).toBeTruthy();
	expect(
		side.rackText.includes("- t-v1-nostate [active]"),
		`G3 rack must normalize to active: ${side.rackText}`,
	).toBeTruthy();
	expect(
		side.bossRes.isError,
		`G3 frontend must not report broken: ${JSON.stringify(side.bossRes)}`,
	).not.toBe(true);
	expect(
		firstText(side.bossRes.content).includes("t-v1-nostate"),
		`G3 frontend must list that row: ${firstText(side.bossRes.content)}`,
	).toBeTruthy();
	expect(
		side.warnings.length,
		`G3 missing state is compatible, must not warn: ${JSON.stringify(side.warnings)}`,
	).toBe(0);
});
// ---------------------------------------------------------------- F9/F9b: assertions on both sides for review P2 (foreground `settledTaskIds` + rack mirror)

// Review P2 (owned by Xiao Xi: `settledTaskIds` prevents resurrection on the read side; this case adds the rack mirror and a post-write re-read): assertions independent of the implementer's M9 cases.
// This case is red at baseline 3933738 (both sides list `t-closed` again) and green on P2 (1ab6111 + rack mirror).
it("task-ledger-persist/F9-Review P2 headless upgrade: when v2 header lacks legacyMigrated, old package remnants in finish/stop history must not resurrect on first read; legal rows migrate as usual, main ledger authoritative; after write then read both sides consistent (frontend+rack)", async () => {
	const fixture = freshProject("legacy-headless");
	buildTeam(fixture);
	const rackView = () =>
		readMemberTasksFromDisk(fixture.paths.root, "w1", "worker");
	// Synthesized scene of the old normal path: main ledger v2 written successfully, the legacy cleanup failure swallowed, history recorded settle/fire, and the v2 header does **not** carry legacyMigrated.
	const closedId = "t-closed";
	const stoppedId = "t-stopped";
	const liveId = "t-live";
	const legitId = "t-legit";
	const noCreatedId = "t-nocreated";
	const closedAt = 1_712_000_000_000;
	const stoppedAt = 1_713_000_000_000;
	const liveAt = 1_711_000_000_000;
	const legitAt = 1_714_000_000_000;

	writeFileSync(
		fixture.paths.tasks,
		snapshotV2Ledger([
			{
				taskId: liveId,
				target: "w1",
				state: "active",
				text: "Active task exists",
				createdAt: liveAt,
			},
		]),
		"utf8",
	);
	writeFileSync(
		fixture.paths.assignedTasks,
		snapshotLegacyPackage([
			{
				taskId: closedId,
				target: "w1",
				state: "active",
				text: "Old package residue of a closed task",
				createdAt: closedAt,
			},
			{
				taskId: stoppedId,
				target: "w1",
				state: "active",
				text: "Old package residue of a stopped task",
				createdAt: stoppedAt,
			},
			{
				taskId: liveId,
				target: "w1",
				state: "active",
				text: "Old package copy",
				createdAt: liveAt,
			},
			{
				taskId: legitId,
				target: "w1",
				state: "active",
				text: "A legitimate new row that was never migrated",
				createdAt: legitAt,
			},
			{
				taskId: noCreatedId,
				target: "w1",
				state: "active",
				text: "stamp missing createdAt",
			},
		]),
		"utf8",
	);
	// History: `t-closed` (done), `t-stopped` (stopped), the old done of `t-live` (the main ledger is still authoritative),
	// plus `t-legit`'s `outcome:"active"` and `t-nocreated`'s row missing outcome (non-terminal/malformed, no evidence).
	mkdirSync(dirname(fixture.paths.taskHistory), { recursive: true });
	const historyLine = (rec: Record<string, unknown>) =>
		`${JSON.stringify({ version: 1, assigner: "boss", assignerLabel: "boss", target: "w1", targetLabel: "Ayan", department: "Repair Dept", text: "", durationMs: 1, closedBy: "boss", closedByLabel: "boss", ...rec })}\n`;
	writeFileSync(
		fixture.paths.taskHistory,
		historyLine({
			taskId: closedId,
			outcome: "done",
			createdAt: closedAt,
			finishedAt: closedAt + 60_000,
		}) +
			historyLine({
				taskId: stoppedId,
				outcome: "stopped",
				createdAt: stoppedAt,
				finishedAt: stoppedAt + 60_000,
			}) +
			historyLine({
				taskId: liveId,
				outcome: "done",
				createdAt: liveAt,
				finishedAt: liveAt + 60_000,
			}) +
			// Non-terminal/malformed history rows (`t-legit` outcome:"active", `t-nocreated` missing outcome) must not hide a valid legacy order.
			historyLine({
				taskId: legitId,
				outcome: "active",
				createdAt: legitAt,
				finishedAt: legitAt + 60_000,
			}) +
			historyLine({ taskId: noCreatedId }),
		"utf8",
	);

	const assertBothSides = async (sessionId: string, label: string) => {
		const front = await openSnapshotFront(fixture.dir, sessionId);
		try {
			for (const id of [closedId, stoppedId]) {
				expect(
					!front.text.includes(id),
					`${label}frontend must not revive historically finished/stopped ${id}: ${front.text}`,
				).toBeTruthy();
				expect(
					!rackView().includes(id),
					`${label}rack must not revive historically finished/stopped ${id}: ${rackView()}`,
				).toBeTruthy();
			}
			for (const id of [liveId, legitId, noCreatedId]) {
				expect(
					front.text.includes(id),
					`${label}frontend must not hide valid row ${id}: ${front.text}`,
				).toBeTruthy();
				expect(
					rackView().includes(id),
					`${label}rack must not hide valid row ${id}: ${rackView()}`,
				).toBeTruthy();
			}
		} finally {
			await stopSnapshotFront(front);
		}
	};

	// (c) First read, no foreground write has happened yet: neither side may revive.
	await assertBothSides("sess-headless-1", "First read");
	// The read side only interprets, never deletes the package: the legacy bytes must stay verbatim for the write side to clean up in one go.
	expect(
		existsSync(fixture.paths.assignedTasks),
		"First read must not delete retained old package",
	).toBeTruthy();
	// (c) One foreground write (carrying read credentials) on the same snapshot, then read again: neither side revives, unmigrated rows still migrate and are recorded as migrated.
	const store = new TaskStore(fixture.paths);
	store.load();
	store.mutate((tasks, markDirty) => {
		const rec = tasks.get(liveId);
		if (rec) rec.title = "Re-read after write";
		markDirty();
	});
	expect(
		existsSync(fixture.paths.assignedTasks),
		"When the old package still has legitimate old rows without migration evidence (t-legit/t-nocreated), the old package must be kept (the only basis for repair)",
	).toBeTruthy();
	expect(
		ledgerHeader(fixture.paths).legacyMigrated?.includes(closedId),
		"Terminated old rows must be recorded in the migrated list after persisting",
	).toBeTruthy();
	expect(
		ledgerHeader(fixture.paths).legacyUnverified?.includes(legitId),
		`t-legit without migration evidence must be recorded in unverified list: ${JSON.stringify(ledgerHeader(fixture.paths).legacyUnverified)}`,
	).toBeTruthy();
	await assertBothSides("sess-headless-2", "After write");
});
// The 500-line compaction blind spot: once the settle record has been trimmed from history the read side has no recognizable evidence left — the only behaviour is "fall back to never-migrated, visible",
// neither hiding it nor deleting the package (losing work is worse than listing one extra row). P2's comment and implementation follow that rule, and this case locks it as the contract.
it("task-ledger-persist/F9b-Review P2 500-row compression blind spot: after finish records are compressed away, both sides revert to visible; neither hide nor delete old package", async () => {
	const fixture = freshProject("legacy-trimmed");
	buildTeam(fixture);
	const trimmedId = "t-trimmed";
	writeFileSync(fixture.paths.tasks, snapshotV2Ledger([]), "utf8");
	writeFileSync(
		fixture.paths.assignedTasks,
		snapshotLegacyPackage([
			{
				taskId: trimmedId,
				target: "w1",
				state: "active",
				text: "Finished-order residue whose history was trimmed away",
				createdAt: 1_710_000_000_000,
			},
		]),
		"utf8",
	);
	// History holds only 600 unrelated rows: `t-trimmed`'s settle record was trimmed by `MAX_TASK_HISTORY` long ago.
	mkdirSync(dirname(fixture.paths.taskHistory), { recursive: true });
	const fillers = [];
	for (let i = 0; i < 600; i += 1) {
		fillers.push(
			`${JSON.stringify({ version: 1, taskId: "t-filler-${i}", assigner: "boss", assignerLabel: "boss", target: "w1", targetLabel: "Ayan", department: "Repair Dept", text: "", outcome: "done", createdAt: i, finishedAt: i + 1, durationMs: 1, closedBy: "boss", closedByLabel: "boss" })}\n`,
		);
	}
	writeFileSync(fixture.paths.taskHistory, fillers.join(""), "utf8");

	const front = await openSnapshotFront(fixture.dir, "sess-headless-2");
	try {
		expect(
			front.text.includes(trimmedId),
			`Frontend must fall back to visible when no evidence: ${front.text}`,
		).toBeTruthy();
		expect(
			readMemberTasksFromDisk(fixture.paths.root, "w1", "worker").includes(
				trimmedId,
			),
			"Without evidence, rack must fall back to visible",
		).toBeTruthy();
	} finally {
		await stopSnapshotFront(front);
	}
	expect(
		existsSync(fixture.paths.assignedTasks),
		"The blind-spot path must not delete the old package",
	).toBeTruthy();
});
it("task-ledger-persist/S1-True multi-process concurrent write: 3 processes each TaskStore.mutate insert 8 rows, parent process simultaneously reads and modifies its own rows; all three prefixes on disk, no overwrite, no resurrection", async () => {
	const fixture = freshProject("cross-process-mutate");
	buildTeam(fixture);
	const paths = fixture.paths;
	const baseId = "t-base";
	const store = new TaskStore(paths);
	store.mutate((tasks, markDirty) => {
		tasks.set(baseId, {
			taskId: baseId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "Parent process's baseline order",
			state: "active",
			reportPath: reportFile(paths, baseId),
			createdAt: 1000,
		});
		markDirty();
	});
	const prefixes = ["p1", "p2", "p3"];
	const count = 8;
	const doneFiles = prefixes.map((prefix) =>
		join(fixture.dir, `done-${prefix}`),
	);
	// The probe is started via spawnProbe (running src sources under strip-types); the child is registered with the fixture's afterEach cleanup.
	const children = prefixes.map((prefix, index) => {
		const probe = spawnProbe(probeScript("mutate-rows.probe.ts"), {
			args: [
				fixture.dir,
				prefix,
				String(count),
				expectDefined(
					doneFiles[index],
					"Precondition: done file path must exist",
				),
			],
			cwd: fixture.dir,
		});
		const exit = probe.done.then(
			(result) => result.code ?? `signal:${result.signal}`,
		);
		return { child: probe.child, exit };
	});
	// The parent repeatedly reads and rewrites its own row in the same window: every write must rest on the latest state inside the lock and never overwrite a row the child just inserted.
	for (let round = 0; round < 12; round += 1) {
		store.mutate((tasks, markDirty) => {
			const rec = tasks.get(baseId);
			if (rec) rec.title = `Parent process round ${round}`;
			markDirty();
		});
		await new Promise((resolve) => setTimeout(resolve, 3));
	}
	// The child must exit within the time limit: it retries when the lock is unavailable, and hanging would drag the whole domain to the case timeout.
	const exits = (await Promise.race([
		Promise.all(children.map((entry) => entry.exit)),
		new Promise((resolve) => setTimeout(() => resolve("timeout"), 40_000)),
	])) as (number | string)[] | "timeout";
	if (exits === "timeout") {
		for (const entry of children) entry.child.kill("SIGKILL");
		expect(
			false,
			"Child process did not exit within 40s (lock retry stuck or child process leaked)",
		).toBeTruthy();
	}
	const exitCodes: (number | string)[] = exits === "timeout" ? [] : exits;
	expect(
		exitCodes.every((code) => code === 0),
		`All child processes must exit successfully: ${JSON.stringify(exitCodes)}`,
	).toBeTruthy();
	const final = readTaskLedger(paths);
	for (const prefix of prefixes) {
		const rows = [...final.keys()].filter((taskId) =>
			taskId.startsWith(`${prefix}-`),
		);
		expect(
			rows.length,
			`The ${count} lines from child process ${prefix} must not lose a single line: ${JSON.stringify(rows)}`,
		).toBe(count);
	}
	expect(
		final.has(baseId),
		"Parent process's row must not be overwritten by the child process",
	).toBeTruthy();
	expect(
		final.size,
		`There must be only ${count * prefixes.length + 1} lines on disk: ${final.size}`,
	).toBe(count * prefixes.length + 1);
});
it("task-ledger-persist/L1-Unstarted old submit must not mistakenly clear new round queue or already-started run", async () => {
	const fixture = freshProject("ledger-settle-unstarted-guard");
	buildTeam(fixture);
	const taskId = "t-20261208010000-unstarted-guard";
	const reportPath = reportFile(fixture.paths, taskId);
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "In a new queuing round",
			state: "active",
			reportPath,
			createdAt: 1,
			generation: 1,
			reportedDone: true,
			lastReportText: "Old round submission",
			run: {
				sessionId: "sess-unstarted-guard",
				sender: "boss",
				generation: 1,
				acceptedAt: 200,
			},
		},
	]);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-unstarted-guard",
			deliverToBoss: () => {},
		}),
	);
	stubPool(rt);
	const stalePending = {
		taskId,
		target: "w1",
		assigner: "boss",
		text: "Old queuing round",
		generation: 1,
		acceptedAt: 100,
		cancellation: new AbortController(),
	};
	const newerQueuedPending = {
		taskId,
		target: "w1",
		assigner: "boss",
		text: "New queuing round",
		generation: 1,
		acceptedAt: 200,
		cancellation: new AbortController(),
	};
	try {
		rt.pending.set(taskId, newerQueuedPending);
		tasksInternals(rt.tasks).settleDeliveredReport({
			taskId,
			pending: stalePending,
			reportPath,
			startedAt: 100,
			cleanupWarning: undefined,
		});
		const afterQueued = readTaskLedger(fixture.paths).get(taskId);
		expect(
			afterQueued?.run?.acceptedAt,
			`Legacy not-started round settle must not clear the run of a same-name task's new queued round: ${JSON.stringify(afterQueued?.run)}`,
		).toBe(200);

		// If the new round has already started (run.started written), an old unstarted round certainly must not clear it.
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			const rec = tasks.get(taskId);
			if (rec?.run) rec.run.started = { at: 300 };
			markDirty();
		});
		rt.pending.delete(taskId);
		tasksInternals(rt.tasks).settleDeliveredReport({
			taskId,
			pending: stalePending,
			reportPath,
			startedAt: 100,
			cleanupWarning: undefined,
		});
		const afterStarted = readTaskLedger(fixture.paths).get(taskId);
		expect(
			afterStarted?.run?.started?.at,
			`Legacy not-started round settle must not clear the run of a started new round: ${JSON.stringify(afterStarted?.run)}`,
		).toBe(300);
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/L2-reconcilePublishedRuns must not prematurely push unfinished or other-session in-flight tasks to pending_review", async () => {
	const fixture = freshProject("ledger-reconcile-guard");
	buildTeam(fixture);
	const tUnreported = "t-20261208010001-unreported";
	const tOtherSession = "t-20261208010002-other-sess";
	const r1 = reportFile(fixture.paths, tUnreported);
	const r2 = reportFile(fixture.paths, tOtherSession);
	const oldStart = Date.now() - 10_000;
	seedLedger(fixture.paths, [
		{
			taskId: tUnreported,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "In-flight orders that have not yet report(done)",
			state: "active",
			reportPath: r1,
			createdAt: 1,
			generation: 1,
			reportedDone: false,
			run: {
				sessionId: "sess-a",
				sender: "boss",
				generation: 1,
				acceptedAt: oldStart - 100,
				started: { at: oldStart },
			},
		},
		{
			taskId: tOtherSession,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "Order being settled by another session",
			state: "active",
			reportPath: r2,
			createdAt: 1,
			generation: 1,
			reportedDone: true,
			run: {
				sessionId: "sess-b",
				sender: "boss",
				generation: 1,
				acceptedAt: oldStart - 100,
				started: { at: oldStart },
			},
		},
	]);
	mkdirSync(dirname(r1), { recursive: true });
	writeFileSync(r1, "# stale/manual report\n", "utf8");
	writeFileSync(r2, "# other session report\n", "utf8");
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-a",
			deliverToBoss: () => {},
			onWarning: () => {},
		}),
	);
	stubPool(rt);
	try {
		rt.resumeTasks();
		const after = readTaskLedger(fixture.paths);
		expect(
			after.get(tUnreported)?.state === "active" &&
				Boolean(after.get(tUnreported)?.run),
			`Row not reportedDone must not be prematurely pushed to pending_review or have run cleared: ${JSON.stringify(after.get(tUnreported))}`,
		).toBeTruthy();
		expect(
			after.get(tOtherSession)?.state === "active" &&
				after.get(tOtherSession)?.run?.sessionId === "sess-b",
			`Another session's run must not be cleared by this session's resumeTasks: ${JSON.stringify(after.get(tOtherSession))}`,
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it('task-ledger-persist/L3-After update_task rework lands, ledger read corrupt: recognize TaskStore.readFault and report "ledger re-read failed"', async () => {
	const fixture = freshProject("ledger-update-reload-fault");
	buildTeam(fixture);
	const taskId = "t-20261208010003-reload-fault";
	seedLedger(fixture.paths, [
		{
			taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "Pending acceptance old contract",
			state: "pending_review",
			reportPath: reportFile(fixture.paths, taskId),
			createdAt: 1,
			generation: 1,
			reportedDone: true,
		},
	]);
	const rt = runtimeInternals(
		new StewardRuntime({
			cwd: fixture.dir,
			sessionId: "sess-update-fault",
			deliverToBoss: () => {},
			onWarning: () => {},
		}),
	);
	stubPool(rt);
	// Break tasks.json right after reworkTask has just settled, verifying updateTask is no longer fooled by the swallowing reloadAssignedTasks.
	const origRework = rt.tasks.reworkTask.bind(rt.tasks);
	rt.tasks.reworkTask = async (...args) => {
		const res = await origRework(...args);
		writeFileSync(fixture.paths.tasks, "{broken", "utf8");
		return res;
	};
	try {
		const updated = await rt.updateTask("boss", taskId, {
			goal: "Revised contract",
		});
		expect(
			updated.ok && updated.message.includes("ledger re-read failed"),
			`Ledger corruption after rework must explicitly report ledger reread failure: ${JSON.stringify(updated)}`,
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
});
it("task-ledger-persist/L4-Member status block when ledger corrupt only marks ledger=corrupt, no stale queued/review counts", async () => {
	const fixture = freshProject("member-state-corrupt-header");
	buildTeam(fixture);
	const team = loadTeam(fixture.paths);
	const res = buildMemberState({
		team,
		member: memberOf(team, "w1"),
		statuses: [],
		tasks: [
			{
				taskId: "t-stale-queued",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Queued task",
				state: "queued",
			},
			{
				taskId: "t-stale-review",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Pending acceptance task",
				state: "pending_review",
			},
		],
		tasksReadFault: true,
		ledgerLoadedOnce: true,
	});
	const header = res.state.split("\n")[0] ?? "";
	expect(
		header.includes("ledger=corrupt"),
		`Ledger corruption must mark ledger=corrupt: ${header}`,
	).toBeTruthy();
	expect(
		!header.includes("queued=") && !header.includes("review="),
		`Header must not keep stale queued/review counts when ledger is corrupt: ${header}`,
	).toBeTruthy();
});
