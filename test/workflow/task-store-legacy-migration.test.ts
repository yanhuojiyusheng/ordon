/**
 * Domain B (`task-ledger-persist`): the migration authority of the v2 header's legacyMigrated flag.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { expect, it } from "vitest";
import { readDiskTaskLedger } from "../../src/rack/member-tasks.ts";
import { appendTaskHistory } from "../../src/workflow/task-history.ts";
import * as journal from "../../src/workflow/task-journal.ts";
import {
	readTaskLedger,
	readTaskLedgerState,
	TaskStore,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	diskTasks,
	expectDefined,
	ledgerHeader,
	ledgerRecord,
	prunedHistoryRows,
	sha256,
	snapshotLegacyPackage,
	snapshotV2Ledger,
} from "./_ledger-fixture.ts";

it("task-ledger-persist/M1-Resurrection boundary: after A migrated to v2 then removed by finish, restart re-read must not resurrect A from retained old package; old package bytes preserved", async () => {
	const fixture = freshProject("legacy-no-resurrect");
	const paths = fixture.paths;
	// Legacy package: a valid task t-a plus an illegal line (missing taskId) — the illegal line keeps the legacy package around, which is what gives A's leftover line a chance to come back.
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [ledgerRecord(paths, "t-a"), { target: "w1", text: "非法行" }],
		}),
	);
	writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }));
	const before = sha256(paths.assignedTasks);
	const faults: string[] = [];
	const first = readTaskLedger(paths, { onLegacyFault: (m) => faults.push(m) });
	expect(
		first.has("t-a"),
		"Precondition: A must be migratable from the old package",
	).toBeTruthy();
	writeTaskLedger(paths, first, { onLegacyFault: (m) => faults.push(m) });
	expect(
		existsSync(paths.assignedTasks),
		"Old package containing illegal rows must be preserved",
	).toBeTruthy();
	expect(
		sha256(paths.assignedTasks),
		"The retained old package bytes must not be rewritten",
	).toBe(before);
	expect(
		ledgerHeader(paths).legacyMigrated?.includes("t-a"),
		"The migration fact must be persisted into the v2 header",
	).toBeTruthy();
	// A is closed by finish_task: removed from v2 (restart simulation)
	const finished = new Map(first);
	finished.delete("t-a");
	writeTaskLedger(paths, finished, { onLegacyFault: (m) => faults.push(m) });
	expect(
		!ledgerHeader(paths).tasks.some((rec) => rec.taskId === "t-a"),
		"Precondition: after finish, A should no longer exist in v2",
	).toBeTruthy();
	const restart = readTaskLedger(paths, {
		onLegacyFault: (m) => faults.push(m),
	});
	expect(
		!restart.has("t-a"),
		`A finished A must not be resurrected by a retained old package: ${JSON.stringify([...restart.keys()])}`,
	).toBeTruthy();
	expect(
		sha256(paths.assignedTasks),
		"A restart read must not rewrite a preserved legacy package",
	).toBe(before);
});
it("task-ledger-persist/M2-After repairing old package, re-read: after removing invalid rows old package parses normally, finished A still does not resurrect, then old package cleaned", async () => {
	const fixture = freshProject("legacy-fixed-pack");
	const paths = fixture.paths;
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [ledgerRecord(paths, "t-a"), { target: "w1", text: "非法行" }],
		}),
	);
	writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }));
	const first = readTaskLedger(paths);
	writeTaskLedger(paths, first);
	const finished = new Map(first);
	finished.delete("t-a");
	writeTaskLedger(paths, finished);
	// Someone repairs the legacy package by hand (only the legal row t-a remains) and reads again: even a successfully parsed package must not revive the settled A.
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-a")] }),
	);
	const faults: string[] = [];
	const repaired = readTaskLedger(paths, {
		onLegacyFault: (m) => faults.push(m),
	});
	expect(
		!repaired.has("t-a"),
		`after repairing the old package, A must still not revive: ${JSON.stringify([...repaired.keys()])}`,
	).toBeTruthy();
	expect(
		faults.length,
		`the repaired old package must not warn again: ${JSON.stringify(faults)}`,
	).toBe(0);
	writeTaskLedger(paths, repaired, { onLegacyFault: (m) => faults.push(m) });
	expect(
		!existsSync(paths.assignedTasks),
		"A successfully parsed legacy package whose every entry has been migrated should be cleaned up after being written to disk",
	).toBeTruthy();
	expect(
		!ledgerHeader(paths).tasks.some((rec) => rec.taskId === "t-a"),
		"Cleaning up the old package must not write A back to v2",
	).toBeTruthy();
});
it("task-ledger-persist/M3-Unmigrated rows still migrate: new rows in old package merge as usual, and after deletion do not resurrect", async () => {
	const fixture = freshProject("legacy-late-arrival");
	const paths = fixture.paths;
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [ledgerRecord(paths, "t-a"), { target: "w1", text: "非法行" }],
		}),
	);
	writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }));
	const first = readTaskLedger(paths);
	writeTaskLedger(paths, first);
	const finished = new Map(first);
	finished.delete("t-a");
	writeTaskLedger(paths, finished);
	// Later one more row never migrated, t-late, appears (the package keeps its illegal rows too)
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [
				ledgerRecord(paths, "t-a"),
				ledgerRecord(paths, "t-late"),
				{ target: "w1" },
			],
		}),
	);
	const second = readTaskLedger(paths);
	expect(
		second.has("t-late"),
		`rows never migrated must migrate as usual: ${JSON.stringify([...second.keys()])}`,
	).toBeTruthy();
	expect(
		!second.has("t-a"),
		"Closed A must not be revived together with a new row",
	).toBeTruthy();
	writeTaskLedger(paths, second);
	expect(
		ledgerHeader(paths).legacyMigrated?.includes("t-late"),
		"Newly migrated rows must be recorded in the migrated list",
	).toBeTruthy();
	const dropped = new Map(second);
	dropped.delete("t-late");
	writeTaskLedger(paths, dropped);
	const restart = readTaskLedger(paths);
	expect(
		!restart.has("t-late"),
		`Rows migrated in later and then deleted must likewise not be resurrected: ${JSON.stringify([...restart.keys()])}`,
	).toBeTruthy();
});
it("task-ledger-persist/M4-Write-side fingerprint gate: old package modified after read is not cleaned, diagnostic given, v2 still persists first", async () => {
	const fixture = freshProject("legacy-fingerprint");
	const paths = fixture.paths;
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-a")] }),
	);
	const faults: string[] = [];
	let legacyRead;
	const read = readTaskLedgerState(paths, {
		onLegacyFault: (m) => faults.push(m),
		onLegacyRead: (result) => {
			legacyRead = result;
		},
	});
	// After the read someone writes another row into the package: deleting it would lose that new row too.
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [ledgerRecord(paths, "t-a"), ledgerRecord(paths, "t-other")],
		}),
	);
	const changedBytes = sha256(paths.assignedTasks);
	writeTaskLedger(paths, read.tasks, {
		...(legacyRead ? { legacyRead } : {}),
		onLegacyFault: (m) => faults.push(m),
	});
	expect(
		existsSync(paths.assignedTasks),
		"A legacy package modified after being read must not be deleted",
	).toBeTruthy();
	expect(
		sha256(paths.assignedTasks),
		"The retained old package bytes must not be modified",
	).toBe(changedBytes);
	expect(
		faults.some((m) => m.includes("changed after this read")),
		`Must give "old package modified" diagnostic: ${JSON.stringify(faults)}`,
	).toBeTruthy();
	expect(
		ledgerHeader(paths).tasks.some((rec) => rec.taskId === "t-a"),
		"v2 must persist first (dirty changes must not be lost due to old package modification)",
	).toBeTruthy();
});
it("task-ledger-persist/M5-Second gate during closing: during closing must not delete retained old package, must not persist; after restart deleted orders do not resurrect", async () => {
	const fixture = freshProject("legacy-closing");
	const paths = fixture.paths;
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [ledgerRecord(paths, "t-a"), { target: "w1", text: "非法行" }],
		}),
	);
	writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }));
	const packBytes = sha256(paths.assignedTasks);
	const store = new TaskStore(paths);
	store.load();
	expect(
		store.records.has("t-a"),
		"Precondition: the old package record has been migrated into memory",
	).toBeTruthy();
	// Settling during closing (the process is exiting) only changes memory: it neither persists nor opportunistically cleans the package.
	const closing = store.mutate(
		(tasks, markDirty) => {
			tasks.delete("t-a");
			markDirty();
		},
		{ closing: true },
	);
	expect(
		closing.applied,
		"Changes during close still return applied per existing semantics (memory only)",
	).toBeTruthy();
	expect(
		existsSync(paths.assignedTasks),
		"Must not delete the old package during close",
	).toBeTruthy();
	expect(
		sha256(paths.assignedTasks),
		"Must not rewrite the old package bytes during close",
	).toBe(packBytes);
	expect(
		!ledgerHeader(paths).tasks.some((rec) => rec.taskId === "t-a"),
		"Must not persist during close (v2 stays as-is, A lives only in the old package)",
	).toBeTruthy();
	const restart = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		restart.has("t-a"),
		"Precondition: nothing was persisted during shutdown, so after restart A should still migrate back from the old package (this is 'not submitted', not 'resurrected')",
	).toBeTruthy();
	// Second gate: once a normal settle goes through TaskStore's same-lock read-modify-write (with read credentials) and persists, a restart must not revive it either.
	const normal = new TaskStore(paths, { onReadFault: () => {} });
	normal.load();
	expect(
		normal.records.has("t-a"),
		"Precondition: after restart, A must be migrated from the old package back into memory",
	).toBeTruthy();
	// The settle flow writes task history first and the ledger second: the terminal row in history is the evidence that "A was migrated".
	mkdirSync(dirname(paths.taskHistory), { recursive: true });
	writeFileSync(
		paths.taskHistory,
		`${JSON.stringify({
			version: 1,
			taskId: "t-a",
			assigner: "boss",
			assignerLabel: "boss",
			target: "w1",
			targetLabel: "w1",
			department: "研发部",
			text: "结单",
			outcome: "done",
			finishedAt: 1000,
		})}\n`,
		"utf8",
	);
	normal.mutate((tasks, markDirty) => {
		tasks.delete("t-a");
		markDirty();
	});
	expect(
		ledgerHeader(paths).legacyMigrated?.includes("t-a"),
		"Normal finish-and-persist must record A in the migrated list",
	).toBeTruthy();
	const afterRestart = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		!afterRestart.has("t-a"),
		`After normal persist and close, must not revive: ${JSON.stringify([...afterRestart.keys()])}`,
	).toBeTruthy();
});
it("task-ledger-persist/M6-Forged marker: caller-provided map first write must not mark unmigrated old rows as migrated (both sides migrate as usual, subsequent writes do not delete)", async () => {
	const fixture = freshProject("legacy-forged-marker");
	const paths = fixture.paths;
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-a")] }),
	);
	writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }));
	const packBytes = sha256(paths.assignedTasks);
	const faults: string[] = [];
	const selfMade = () => new Map([["t-main", ledgerRecord(paths, "t-main")]]);
	// The caller brings its own map (without t-a) and no read credentials: that map never merged the package.
	writeTaskLedger(paths, selfMade(), { onLegacyFault: (m) => faults.push(m) });
	expect(
		existsSync(paths.assignedTasks),
		"Old package that was never merged must be preserved on first write",
	).toBeTruthy();
	expect(
		sha256(paths.assignedTasks),
		"The retained old package bytes must not be modified",
	).toBe(packBytes);
	expect(
		faults.some(
			(m) =>
				m.includes("did not make it into the main ledger") && m.includes("t-a"),
		),
		`first write must name t-a as unmerged: ${JSON.stringify(faults)}`,
	).toBeTruthy();
	const header = ledgerHeader(paths);
	expect(
		!(header.legacyMigrated ?? []).includes("t-a"),
		`Unmigrated rows must not be recorded as migrated: ${JSON.stringify(header.legacyMigrated)}`,
	).toBeTruthy();
	// Both sides on the next read: t-a is still in the package and was never stamped as migrated => it must still migrate and be visible as usual.
	const sideRead = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		sideRead.has("t-a"),
		`Foreground read must migrate t-a as usual: ${JSON.stringify([...sideRead.keys()])}`,
	).toBeTruthy();
	const store = new TaskStore(paths, { onReadFault: () => {} });
	store.load();
	expect(
		store.records.has("t-a"),
		`Extension-side reads must migrate into t-a as usual: ${JSON.stringify([...store.records.keys()])}`,
	).toBeTruthy();
	// Write once more (again with a self-provided map and no credentials): t-a is still not in the main table, so the package must still exist — otherwise work is lost.
	writeTaskLedger(paths, selfMade(), { onLegacyFault: (m) => faults.push(m) });
	expect(
		existsSync(paths.assignedTasks),
		"The second write must still not delete an old package that was never merged",
	).toBeTruthy();
	expect(
		sha256(paths.assignedTasks),
		"The second write likewise must not rewrite the old package bytes",
	).toBe(packBytes);
	const again = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		again.has("t-a"),
		`After multiple writes, t-a must still be visible: ${JSON.stringify([...again.keys()])}`,
	).toBeTruthy();
});
it("task-ledger-persist/M7-journal same-lock read/write: after complete merge old package must be cleaned; rows deleted in same lock do not resurrect", async () => {
	const fixture = freshProject("legacy-journal-chain");
	const paths = fixture.paths;
	// Migration evidence comes from the main table itself: this row was already in v2 before the write (the package is only a leftover copy), so a complete same-lock merge must clean it up.
	// Orphans without migration evidence (absent from v2, no terminal history) are out of scope here — that is M7b's rule (the package must be kept).
	const oldRow = ledgerRecord(paths, "t-old");
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({ version: 1, tasks: [oldRow] }),
	);
	writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [oldRow] }));
	// The real journal chain (`updateTasks`): read the package, merge, persist, all inside the same lock. Credentials must be handed over with it,
	// or a "complete merge" never cleans the package.
	journal.updateTasks(paths, (tasks) => tasks);
	expect(
		!existsSync(paths.assignedTasks),
		"Old package must be cleaned up after a full merge (read-modify-write under the same lock)",
	).toBeTruthy();
	expect(
		readTaskLedger(paths).has("t-old"),
		"Old rows already in the main table must still be in v2 after persisting",
	).toBeTruthy();
	expect(
		ledgerHeader(paths).legacyMigrated?.includes("t-old"),
		`Old rows already in the main table must be recorded in the migrated list: ${JSON.stringify(ledgerHeader(paths))}`,
	).toBeTruthy();
	// Whole-row deletion as in fire/settle: the package is put back by hand (same row included), and this read-then-write deletes the row inside the lock — the package must not revive it.
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-old")] }),
	);
	writeFileSync(
		paths.tasks,
		JSON.stringify({
			version: 2,
			tasks: [
				{
					...ledgerRecord(paths, "t-old"),
					run: {
						sessionId: "s-legacy",
						sender: "boss",
						generation: 1,
						acceptedAt: 1000,
					},
				},
			],
		}),
	);
	journal.updateTasks(paths, () => []);
	expect(
		!ledgerHeader(paths).tasks.some((rec) => rec.taskId === "t-old"),
		"Deleting a row under the same lock must actually persist",
	).toBeTruthy();
	expect(
		!existsSync(paths.assignedTasks),
		"Intentional deletion of migrated rows does not block old package cleanup",
	).toBeTruthy();
	const restart = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		!restart.has("t-old"),
		`Rows deleted in the same lock chain must not be resurrected by old packages: ${JSON.stringify([...restart.keys()])}`,
	).toBeTruthy();
});
it("task-ledger-persist/M7b-journal same-lock read/write: orphan rows without migration evidence are not stamped, old package retained, rows still visible (roster not expanded)", async () => {
	const fixture = freshProject("legacy-journal-orphan");
	const paths = fixture.paths;
	// The package holds t-orphan, v2 is an empty table without legacyMigrated, and the settle history does not mention it: there is no migration evidence at all.
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-orphan")] }),
	);
	writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }));
	const packBytes = readFileSync(paths.assignedTasks);
	// The real journal chain (`updateTasks`): read the package, merge, persist, all inside the same lock. The unverified list judged by the read side must be handed back
	// to the write side along with the credentials (`39ebf0b` passes `state.legacyUnverified` through), or the first write here stamps and deletes the package.
	journal.updateTasks(paths, (tasks) => tasks);
	const header = ledgerHeader(paths);
	expect(
		existsSync(paths.assignedTasks),
		"Orphans without migration evidence must keep the old package (it is the only basis for repair)",
	).toBeTruthy();
	expect(
		packBytes.equals(readFileSync(paths.assignedTasks)),
		"The retained old package bytes must be byte-for-byte unchanged",
	).toBeTruthy();
	expect(
		!(header.legacyMigrated ?? []).includes("t-orphan"),
		`Orphan without evidence must not enter migrated list: ${JSON.stringify(header.legacyMigrated)}`,
	).toBeTruthy();
	expect(
		(header.legacyUnverified ?? []).includes("t-orphan"),
		`Orphan without evidence must land in legacyUnverified: ${JSON.stringify(header.legacyUnverified)}`,
	).toBeTruthy();
	expect(
		readTaskLedger(paths).has("t-orphan"),
		"Orphan rows must remain visible as usual (only restore, never hide)",
	).toBeTruthy();
	// Write another round: the list must not flip to migrated through "the unverified flag this round itself wrote into the header" (no list growth, no package deletion).
	journal.updateTasks(paths, (tasks) => tasks);
	const header2 = ledgerHeader(paths);
	expect(
		existsSync(paths.assignedTasks),
		"After the second round's same-lock write, the old package must still be retained",
	).toBeTruthy();
	expect(
		!(header2.legacyMigrated ?? []).includes("t-orphan"),
		`The second round must also not stamp unverified orphans: ${JSON.stringify(header2.legacyMigrated)}`,
	).toBeTruthy();
	const restart = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		restart.has("t-orphan"),
		`orphan must still be visible after restart: ${JSON.stringify([...restart.keys()])}`,
	).toBeTruthy();
	expect(
		existsSync(paths.assignedTasks),
		"A restart read must not clean up a legacy package with credential-less orphans",
	).toBeTruthy();
	// Once terminal evidence arrives (the settle history recognizes it and the main table has dropped the row per the settle), it naturally becomes migrated: only then may the package be cleaned.
	mkdirSync(paths.members, { recursive: true });
	appendTaskHistory(paths, {
		version: 1,
		taskId: "t-orphan",
		assigner: "boss",
		assignerLabel: "boss",
		target: "w1",
		targetLabel: "w1",
		department: "研发部",
		text: "孤儿单结单",
		outcome: "done",
		createdAt: 1000,
		finishedAt: 1001,
		durationMs: 1,
		closedBy: "boss",
		closedByLabel: "boss",
	});
	// Settle semantics = leave a history trace + remove from the main table (through the whole-row deletion path of settle/fire, which is what `finish_task` does):
	// writing history without removing it leaves an "unverified orphan still running", and the package must stay.
	let credential;
	const ledger = readTaskLedgerState(paths, {
		onLegacyRead: (read) => (credential = read),
	}).tasks;
	ledger.delete("t-orphan");
	writeTaskLedger(paths, ledger, {
		...(credential ? { legacyRead: credential } : {}),
		legacyMigrated: ledgerHeader(paths).legacyMigrated ?? [],
		legacyUnverified: ledgerHeader(paths).legacyUnverified ?? [],
	});
	expect(
		ledgerHeader(paths).tasks.every((rec) => rec.taskId !== "t-orphan"),
		"Prefix: t-orphan should no longer be in the main table after finish",
	).toBeTruthy();
	// The promotion happens on the **read** side: only when the main table no longer holds the row and history recognizes "migrated and terminated" does it become recorded.
	// The settle write itself still carries the previous round's legacyUnverified, so the package must stay for now.
	expect(
		existsSync(paths.assignedTasks),
		"The close's write still carries the old legacyUnverified; the old package should be retained until the read side upgrades it",
	).toBeTruthy();
	const promoted = readTaskLedgerState(paths, {
		onLegacyRead: (read) => (credential = read),
	});
	expect(
		!promoted.tasks.has("t-orphan"),
		`After promotion orphans must be hidden: ${JSON.stringify([...promoted.tasks.keys()])}`,
	).toBeTruthy();
	expect(
		promoted.legacyMigrated.includes("t-orphan"),
		`After promotion must be recorded in migrated list: ${JSON.stringify(promoted.legacyMigrated)}`,
	).toBeTruthy();
	expect(
		!promoted.legacyUnverified.includes("t-orphan"),
		`After promotion must no longer remain in unverified list: ${JSON.stringify(promoted.legacyUnverified)}`,
	).toBeTruthy();
	writeTaskLedger(paths, promoted.tasks, {
		...(credential ? { legacyRead: credential } : {}),
		legacyMigrated: promoted.legacyMigrated,
		legacyUnverified: promoted.legacyUnverified,
	});
	expect(
		!existsSync(paths.assignedTasks),
		"The old package must be cleaned up once terminal evidence is obtained",
	).toBeTruthy();
	expect(
		(ledgerHeader(paths).legacyMigrated ?? []).includes("t-orphan"),
		`After obtaining terminal evidence it must be recorded in the migrated list: ${JSON.stringify(ledgerHeader(paths).legacyMigrated)}`,
	).toBeTruthy();
});
it('task-ledger-persist/M8-Fingerprint byte-level: old package with same decoded string but different bytes must also count as "modified" (must not clean)', async () => {
	const fixture = freshProject("legacy-fingerprint-bytes");
	const paths = fixture.paths;
	// Two packages with different bytes that decode identically under `utf8` and are both legal JSON: the illegal byte 0xFF versus the replacement character U+FFFD.
	const packA = Buffer.concat([
		Buffer.from(`{"version":1,"tasks":[{"taskId":"t-a","target":"w1","text":"`),
		Buffer.from([0xff]),
		Buffer.from(`"}]}`),
	]);
	const packB = Buffer.from(
		`{"version":1,"tasks":[{"taskId":"t-a","target":"w1","text":"\ufffd"}]}`,
	);
	expect(
		packA.toString("utf8"),
		"Precondition: both byte sequences must decode to the same string (otherwise the byte gate is pointless)",
	).toBe(packB.toString("utf8"));
	writeFileSync(paths.assignedTasks, packA);
	const faults: string[] = [];
	let legacyRead;
	const read = readTaskLedgerState(paths, {
		onLegacyFault: (m) => faults.push(m),
		onLegacyRead: (result) => {
			legacyRead = result;
		},
	});
	expect(
		read.tasks.has("t-a"),
		"Precondition: a valid old package must be readable",
	).toBeTruthy();
	// The bytes are swapped after reading (the decoded string is unchanged): that counts as "modified", not as the same file.
	writeFileSync(paths.assignedTasks, packB);
	writeTaskLedger(paths, read.tasks, {
		...(legacyRead ? { legacyRead } : {}),
		legacyMigrated: read.legacyMigrated,
		onLegacyFault: (m) => faults.push(m),
	});
	expect(
		existsSync(paths.assignedTasks),
		"Old package with swapped bytes must not be cleaned up (string fingerprint would misjudge it as the same one)",
	).toBeTruthy();
	expect(
		sha256(paths.assignedTasks),
		"The retained old package bytes must not be modified",
	).toBe(createHash("sha256").update(packB).digest("hex"));
	expect(
		faults.some((m) => m.includes("changed after this read")),
		`Must give "old package modified" diagnostic: ${JSON.stringify(faults)}`,
	).toBeTruthy();
});
it("task-ledger-persist/M9-Upgrade first read no resurrection: when v2 header written by old version lacks legacyMigrated, old rows in finish history must not resurrect on first read", async () => {
	const fixture = freshProject("legacy-upgrade-first-read");
	const paths = fixture.paths;
	// Scene left by an older version: the v2 header has no legacyMigrated, and the retained package holds both the settled t-done and the never-migrated t-alive.
	writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }));
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [ledgerRecord(paths, "t-done"), ledgerRecord(paths, "t-alive")],
		}),
	);
	// Settle history is independent evidence: t-done was migrated and terminated (when the v2 header lacks the list, only history can identify it).
	writeFileSync(
		paths.taskHistory,
		`${JSON.stringify({
			version: 1,
			taskId: "t-done",
			assigner: "boss",
			assignerLabel: "boss",
			target: "w1",
			targetLabel: "w1",
			department: "研发部",
			text: "旧包已完成单",
			outcome: "done",
			finishedAt: 1000,
		})}\n`,
	);
	const first = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		first.has("t-alive"),
		`rows never migrated must migrate as usual: ${JSON.stringify([...first.keys()])}`,
	).toBeTruthy();
	expect(
		!first.has("t-done"),
		`A finished old row must not be resurrected on first read: ${JSON.stringify([...first.keys()])}`,
	).toBeTruthy();
	// Restart after the write: t-done has terminal evidence (it is in the list), t-alive is an unverified orphan (visible but never stamped).
	const store = new TaskStore(paths, { onReadFault: () => {} });
	store.load();
	store.mutate((tasks, markDirty) => {
		const rec = tasks.get("t-alive");
		if (rec) rec.title = "写侧改动";
		markDirty();
	});
	const restart = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		!restart.has("t-done") && restart.has("t-alive"),
		`semantics must be consistent after restart: ${JSON.stringify([...restart.keys()])}`,
	).toBeTruthy();
	expect(
		ledgerHeader(paths).legacyMigrated?.includes("t-done"),
		"Terminated rows recognized on the first read after upgrade must be recorded in the roster",
	).toBeTruthy();
	expect(
		existsSync(paths.assignedTasks),
		"Orphan rows without migration evidence must not trigger package deletion (old package is the only repair basis)",
	).toBeTruthy();
	expect(
		!ledgerHeader(paths).legacyMigrated?.includes("t-alive"),
		"Orphans without evidence must not be written into the migrated list",
	).toBeTruthy();
	expect(
		ledgerHeader(paths).legacyUnverified?.includes("t-alive"),
		"Orphans without evidence must be recorded in the no-evidence list (persisted across restarts)",
	).toBeTruthy();
});
it("task-ledger-persist/M10-Orphan without evidence does not write migrated, does not delete package: v2 header lacks legacyMigrated + old package t-pruned + 500-row history already trimmed it; first read → after self write old package bytes unchanged, roster not expanded, multiple writes do not delete, visible on rack side and not persisted", async () => {
	const fixture = freshProject("legacy-unverified-orphan");
	const paths = fixture.paths;
	const prunedId = "t-pruned";
	writeFileSync(paths.tasks, snapshotV2Ledger([]), "utf8");
	writeFileSync(
		paths.assignedTasks,
		snapshotLegacyPackage([ledgerRecord(paths, prunedId)]),
		"utf8",
	);
	writeFileSync(paths.taskHistory, prunedHistoryRows(500), "utf8");
	const packHash = () =>
		createHash("sha256")
			.update(readFileSync(paths.assignedTasks))
			.digest("hex");
	const before = packHash();
	const faults: string[] = [];
	// First read: the orphan stays visible as usual (P3 keeps the status quo), but must not enter the migrated list.
	const read1 = readTaskLedgerState(paths, { onLegacyFault: () => {} });
	expect(
		read1.tasks.has(prunedId),
		`Orphan without evidence must remain visible as usual: ${JSON.stringify([...read1.tasks.keys()])}`,
	).toBeTruthy();
	expect(
		!read1.legacyMigrated.includes(prunedId),
		`Orphan without evidence must not enter migrated list: ${JSON.stringify(read1.legacyMigrated)}`,
	).toBeTruthy();
	// First read -> self write (TaskStore same-lock read-modify-write): the package bytes stay verbatim, the list does not grow that id, and repeated writes never delete.
	const store = new TaskStore(paths, {
		onReadFault: (message) => faults.push(message),
	});
	store.load();
	for (const round of [1, 2]) {
		const mutation = store.mutate((tasks, markDirty) => {
			const rec = tasks.get(prunedId);
			if (rec) rec.title = `第 ${round} 次写`;
			markDirty();
		});
		expect(
			mutation.applied,
			`The ${round}th write must succeed: ${JSON.stringify(mutation)}`,
		).toBe(true);
		expect(
			existsSync(paths.assignedTasks),
			`After the ${round}th write, the legacy package must be retained (no migration evidence means no deletion)`,
		).toBeTruthy();
		expect(
			packHash(),
			`After the ${round}th write, the legacy package bytes must be byte-for-byte unchanged`,
		).toBe(before);
		expect(
			!ledgerHeader(paths).legacyMigrated?.includes(prunedId),
			`After the ${round}th write, the roster must not expand unverified orphans: ${JSON.stringify(ledgerHeader(paths).legacyMigrated)}`,
		).toBeTruthy();
	}
	expect(
		readTaskLedger(paths, { onLegacyFault: () => {} }).has(prunedId),
		"Orphans must remain visible after multiple writes (must not lose repair basis after the first write)",
	).toBeTruthy();
	expect(
		faults.some(
			(message) =>
				message.includes("migration evidence") && message.includes(prunedId),
		),
		`Must give "no migration evidence" diagnostic: ${JSON.stringify(faults)}`,
	).toBeTruthy();
	// Rack side (read-only consumer): visible under the same rule, and must not persist or delete the package.
	const rack = readDiskTaskLedger(paths.root);
	expect(
		rack.ok === true && diskTasks(rack).some((rec) => rec.taskId === prunedId),
		`the rack side must also see the orphan without credentials: ${JSON.stringify(rack)}`,
	).toBeTruthy();
	expect(
		existsSync(paths.assignedTasks) && packHash() === before,
		"rack read-only consumption must not persist/delete packages",
	).toBeTruthy();
});
it("task-ledger-persist/M11-With termination evidence, delete package as usual and no resurrection: history has t-done termination row, first read hides that row, after same-lock write old package cleaned, restart no resurrection", async () => {
	const fixture = freshProject("legacy-verified-orphan");
	const paths = fixture.paths;
	writeFileSync(paths.tasks, snapshotV2Ledger([]), "utf8");
	writeFileSync(
		paths.assignedTasks,
		snapshotLegacyPackage([ledgerRecord(paths, "t-done")]),
		"utf8",
	);
	writeFileSync(paths.taskHistory, prunedHistoryRows(500, ["t-done"]), "utf8");
	const first = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		!first.has("t-done"),
		`Legacy row with terminal evidence must not revive on first read: ${JSON.stringify([...first.keys()])}`,
	).toBeTruthy();
	const store = new TaskStore(paths, { onReadFault: () => {} });
	store.load();
	store.mutate((tasks, markDirty) => {
		tasks.set("t-new", { ...ledgerRecord(paths, "t-new"), title: "同锁新单" });
		markDirty();
	});
	expect(
		!existsSync(paths.assignedTasks),
		"Old package must still be cleaned up as usual when terminal evidence exists",
	).toBeTruthy();
	expect(
		ledgerHeader(paths).legacyMigrated?.includes("t-done"),
		"Terminal evidence must be recorded in the migrated list",
	).toBeTruthy();
	const restart = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		!restart.has("t-done"),
		`must not be revived after restart: ${JSON.stringify([...restart.keys()])}`,
	).toBeTruthy();
});
it('task-ledger-persist/M12-Mixed old package diagnostics do not lose categories: when invalid row + orphan without evidence coexist, write-side same diagnostic must name both "record invalid" and "no migration evidence" and old package path; old package bytes unchanged, roster not expanded, orphan visible on both sides', async () => {
	const fixture = freshProject("legacy-mixed-diag");
	const paths = fixture.paths;
	const orphanId = "t-orphan";
	const badId = "t-bad";
	writeFileSync(paths.tasks, snapshotV2Ledger([]), "utf8");
	// A mixed package: one legal row lacking migration evidence plus one illegal row missing target.
	writeFileSync(
		paths.assignedTasks,
		snapshotLegacyPackage([
			ledgerRecord(paths, orphanId),
			{ taskId: badId, state: "active", text: "缺 target 的非法行" },
		]),
		"utf8",
	);
	writeFileSync(paths.taskHistory, prunedHistoryRows(500), "utf8");
	const packHash = () =>
		createHash("sha256")
			.update(readFileSync(paths.assignedTasks))
			.digest("hex");
	const before = packHash();
	const faults: string[] = [];
	const store = new TaskStore(paths, {
		onReadFault: (message) => faults.push(message),
	});
	store.load();
	expect(
		store.records.has(orphanId),
		`Orphan without evidence must remain visible as usual: ${JSON.stringify([...store.records.keys()])}`,
	).toBeTruthy();
	store.mutate((tasks, markDirty) => {
		const rec = tasks.get(orphanId);
		if (rec) rec.title = "混合包写盘";
		markDirty();
	});
	const legacyFaults = faults.filter((message) =>
		message.includes("assigned-tasks.json"),
	);
	expect(
		legacyFaults.length,
		`The mixed legacy package should yield only one diagnostic (both problem types merged into the same one): ${JSON.stringify(faults)}`,
	).toBe(1);
	for (const fragment of [
		"could not be fully merged",
		"invalid record(s)",
		badId,
		"no migration evidence",
		orphanId,
		paths.assignedTasks,
	]) {
		expect(
			expectDefined(
				legacyFaults[0],
				"Precondition: legacyFaults[0] must exist",
			).includes(fragment),
			`Mixed package diagnostics must name "${fragment}": ${legacyFaults[0]}`,
		).toBeTruthy();
	}
	expect(
		existsSync(paths.assignedTasks) && packHash() === before,
		"Old package bytes must remain byte-for-byte unchanged after mixed old-package write",
	).toBeTruthy();
	expect(
		!ledgerHeader(paths).legacyMigrated?.includes(orphanId),
		`After writing the mixed legacy package, the roster must not expand unverified orphans: ${JSON.stringify(ledgerHeader(paths).legacyMigrated)}`,
	).toBeTruthy();
	expect(
		ledgerHeader(paths).legacyUnverified?.includes(orphanId),
		`After writing the mixed legacy package, orphans must enter the unverified roster: ${JSON.stringify(ledgerHeader(paths).legacyUnverified)}`,
	).toBeTruthy();
	const restart = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		restart.has(orphanId),
		`orphan must still be visible after restart: ${JSON.stringify([...restart.keys()])}`,
	).toBeTruthy();
	const rack = readDiskTaskLedger(paths.root);
	expect(
		rack.ok === true && diskTasks(rack).some((rec) => rec.taskId === orphanId),
		`the rack side must also see the orphan: ${JSON.stringify(rack)}`,
	).toBeTruthy();
	expect(
		existsSync(paths.assignedTasks) && packHash() === before,
		"rack read-only consumption must not persist/delete packages",
	).toBeTruthy();
});
it("task-ledger-persist/M13-Finish history with leading BOM is still termination evidence: finished rows do not resurrect, orphan without evidence visible as usual, old package retained, frontend and rack consistent", async () => {
	const fixture = freshProject("legacy-bom-history");
	const paths = fixture.paths;
	writeFileSync(paths.tasks, snapshotV2Ledger([]), "utf8");
	writeFileSync(
		paths.assignedTasks,
		snapshotLegacyPackage([
			ledgerRecord(paths, "t-done"),
			ledgerRecord(paths, "t-live"),
		]),
		"utf8",
	);
	// The only terminal evidence is the file's first line, and that line carries a BOM (left by an external editor): the old implementation failed to JSON.parse the line => evidence lost => t-done revived.
	const doneRow = JSON.stringify({
		version: 1,
		taskId: "t-done",
		assigner: "boss",
		assignerLabel: "boss",
		target: "w1",
		targetLabel: "w1",
		department: "研发部",
		text: "已结单的历史行",
		outcome: "done",
		finishedAt: 1000,
	});
	mkdirSync(dirname(paths.taskHistory), { recursive: true });
	writeFileSync(paths.taskHistory, `\uFEFF${doneRow}\n`, "utf8");
	const historyBytes = readFileSync(paths.taskHistory);
	const packBytes = readFileSync(paths.assignedTasks);
	const first = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		!first.has("t-done"),
		`The first-line termination evidence with a BOM must take effect (t-done must not be resurrected): ${JSON.stringify([...first.keys()])}`,
	).toBeTruthy();
	expect(
		first.has("t-live"),
		`Orphans without terminal evidence must remain visible as usual: ${JSON.stringify([...first.keys()])}`,
	).toBeTruthy();
	// The rack mirror follows the same rule: a first-line BOM must not bring a settled legacy row back on screen.
	const rack = readDiskTaskLedger(paths.root);
	expect(rack.ok, `rack read must succeed: ${JSON.stringify(rack)}`).toBe(true);
	expect(
		!diskTasks(rack).some((rec) => rec.taskId === "t-done"),
		`the rack side must likewise not revive t-done: ${JSON.stringify(diskTasks(rack).map((rec) => rec.taskId))}`,
	).toBeTruthy();
	expect(
		diskTasks(rack).some((rec) => rec.taskId === "t-live"),
		`the rack side must see t-live without termination evidence: ${JSON.stringify(diskTasks(rack).map((rec) => rec.taskId))}`,
	).toBeTruthy();
	// Write: t-done enters the migrated list; t-live has no evidence => the whole package is kept with unchanged bytes.
	const store = new TaskStore(paths, { onReadFault: () => {} });
	store.load();
	store.mutate((tasks, markDirty) => {
		const rec = tasks.get("t-live");
		if (rec) rec.title = "BOM 场景写盘";
		markDirty();
	});
	expect(
		ledgerHeader(paths).legacyMigrated?.includes("t-done"),
		`t-done must be recorded in the migrated list: ${JSON.stringify(ledgerHeader(paths))}`,
	).toBeTruthy();
	expect(
		ledgerHeader(paths).legacyUnverified?.includes("t-live"),
		`t-live without evidence must enter the no-credentials list: ${JSON.stringify(ledgerHeader(paths))}`,
	).toBeTruthy();
	expect(
		existsSync(paths.assignedTasks),
		"The legacy package must be preserved while credential-less orphans remain",
	).toBeTruthy();
	expect(
		packBytes.equals(readFileSync(paths.assignedTasks)),
		"The retained old package bytes must be byte-for-byte unchanged",
	).toBeTruthy();
	expect(
		historyBytes.equals(readFileSync(paths.taskHistory)),
		"Read-only path must not rewrite a single byte of finish history",
	).toBeTruthy();
	const restart = readTaskLedger(paths, { onLegacyFault: () => {} });
	expect(
		!restart.has("t-done"),
		`t-done must not be revived after restart: ${JSON.stringify([...restart.keys()])}`,
	).toBeTruthy();
	expect(
		restart.has("t-live"),
		`t-live must still be visible after restart: ${JSON.stringify([...restart.keys()])}`,
	).toBeTruthy();
});
