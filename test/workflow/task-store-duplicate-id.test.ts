/**
 * Duplicate `taskId` in the ledger: read it as corruption, never as "last one wins".
 *
 * The Map keyed by `taskId` (`src/workflow/task-store.ts:readTaskLedgerState`) silently replaced an earlier row with a later one sharing the same id,
 * and the next write (which serialises that Map) dropped the earlier work order for good. Every case below stages that file by hand and asserts the
 * deterministic outcome: a named, refusing read (bytes untouched), or - for the retained legacy package - the first copy plus a diagnostic.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
	readLegacyAssigned,
	readTaskLedger,
	readTaskLedgerState,
	TaskStore,
	TaskLedgerCorruptError,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import { ledgerRecord, sha256 } from "./_ledger-fixture.ts";

it("v2 ledger: two rows sharing one taskId are refused as corruption instead of overwriting the first row", () => {
	const fixture = freshProject("dup-id-v2");
	const paths = fixture.paths;
	const bytes = JSON.stringify({
		version: 2,
		tasks: [
			{ ...ledgerRecord(paths, "t-dup"), text: "the earlier work order", target: "w1" },
			{ ...ledgerRecord(paths, " t-dup "), text: "the later work order", target: "w2" },
			ledgerRecord(paths, "t-ok"),
		],
	});
	writeFileSync(paths.tasks, bytes);
	const before = sha256(paths.tasks);

	let caught: unknown;
	expect(
		(() => {
			try {
				readTaskLedgerState(paths).tasks.size;
				return false;
			} catch (error) {
				caught = error;
				return true;
			}
		})(),
		"Precondition: the duplicate must not be readable as a one-row ledger",
	).toBe(true);
	expect(caught instanceof TaskLedgerCorruptError, `expected a TaskLedgerCorruptError, got ${String(caught)}`).toBe(true);
	const message = (caught as Error).message;
	expect(message).toMatch(/record #2/);
	expect(message).toMatch(/taskId=t-dup/);
	expect(message).toMatch(/duplicates the taskId of an earlier record/);
	expect(() => readTaskLedger(paths), "the public read must refuse the same file").toThrow(TaskLedgerCorruptError);
	expect(sha256(paths.tasks), "a refused read must leave the file byte-identical for manual repair").toBe(before);
});

it("ids that collide only after trimming the surrounding blanks are refused and the bytes are kept", () => {
	const fixture = freshProject("dup-id-blank");
	const paths = fixture.paths;
	writeFileSync(
		paths.tasks,
		JSON.stringify({
			version: 2,
			tasks: [
				{ ...ledgerRecord(paths, "t-1"), text: "earlier order", target: "w1" },
				{ ...ledgerRecord(paths, " t-1 "), text: "later order", target: "w2" },
			],
		}),
	);
	const before = sha256(paths.tasks);
	expect(() => readTaskLedger(paths), "` t-1 ` and `t-1` are the same work order").toThrow(TaskLedgerCorruptError);
	expect(() => readTaskLedger(paths)).toThrow(/record #2 \(taskId=t-1\) duplicates the taskId of an earlier record/);
	expect(sha256(paths.tasks), "a refused read keeps the original bytes").toBe(before);
	expect(readFileSync(paths.tasks, "utf8")).toMatch(/earlier order/);
	expect(readFileSync(paths.tasks, "utf8")).toMatch(/later order/);
});

it("a write through the store refuses the duplicate ledger instead of persisting the surviving rows", () => {
	const fixture = freshProject("dup-id-write");
	const paths = fixture.paths;
	writeFileSync(
		paths.tasks,
		JSON.stringify({
			version: 2,
			tasks: [
				{ ...ledgerRecord(paths, "t-dup"), text: "earlier", target: "w1" },
				{ ...ledgerRecord(paths, "t-dup"), text: "later", target: "w2" },
			],
		}),
	);
	const before = sha256(paths.tasks);
	const readFaults: string[] = [];
	const store = new TaskStore(paths, { onReadFault: (message: string) => readFaults.push(message) });
	store.load();

	let thrown: unknown;
	expect(
		(() => {
			try {
				store.mutate(
					(tasks, markDirty) => {
						tasks.delete("t-gone");
						markDirty();
					},
					{ strict: true },
				);
				return false;
			} catch (error) {
				thrown = error;
				return true;
			}
		})(),
		"a mutation on a corrupt ledger must fail closed rather than write the lossy map",
	).toBe(true);
	expect(String(thrown)).toMatch(/nothing was persisted this time/);
	expect(sha256(paths.tasks), "no row may be dropped by a write").toBe(before);
	expect(readFileSync(paths.tasks, "utf8")).toMatch(/earlier/);
	expect(readFileSync(paths.tasks, "utf8")).toMatch(/later/);
	expect(readFaults.join("\n"), "the refused read is reported, so the user sees why the team is stalled").toMatch(/duplicates the taskId/);
});

it("legacy v1 snapshot tasks.json: the duplicate is refused the same way", () => {
	const fixture = freshProject("dup-id-v1");
	const paths = fixture.paths;
	const legacyRow = (taskId: string, target: string) => ({ taskId, target, text: `${target} order` });
	writeFileSync(paths.tasks, JSON.stringify({ version: 1, tasks: [legacyRow("t-old", "w1"), legacyRow("t-old", "w2")] }));
	const before = sha256(paths.tasks);
	expect(() => readTaskLedgerState(paths), "a v1 snapshot with a duplicate id is data loss too").toThrow(TaskLedgerCorruptError);
	expect(() => readTaskLedgerState(paths)).toThrow(/legacy snapshot record #2/);
	expect(sha256(paths.tasks)).toBe(before);
});

it("retained legacy package assigned-tasks.json: the first copy is kept and the collision is reported, not overwritten", () => {
	const fixture = freshProject("dup-id-package");
	const paths = fixture.paths;
	const row = (taskId: string, target: string) => ({ taskId, target, text: `${target} order` });
	writeFileSync(paths.assignedTasks, JSON.stringify({ version: 1, tasks: [row("t-legacy", "w1"), row("t-legacy", "w2"), row("t-other", "w1")] }));
	writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [] }));
	const before = sha256(paths.assignedTasks);

	const faults: string[] = [];
	const read = readLegacyAssigned(paths);
	expect(read.status, "the package stays parsable; only the colliding row is skipped").toBe("parsed");
	expect(read.status === "parsed" && read.records.map((rec) => rec.taskId), "one row per taskId survives the package read").toEqual(["t-legacy", "t-other"]);
	expect(read.status === "parsed" && read.invalid.join("; ")).toMatch(/record #2 \(taskId=t-legacy\) duplicates the taskId of an earlier record/);

	const merged = readTaskLedger(paths, { onLegacyFault: (message: string) => faults.push(message) });
	expect(merged.get("t-legacy")?.target, "the first copy must not be replaced by the later one").toBe("w1");
	expect(merged.has("t-other")).toBe(true);
	expect(faults.join("\n")).toMatch(/could not be fully merged/);
	expect(faults.join("\n")).toMatch(/duplicates the taskId/);
	expect(sha256(paths.assignedTasks), "the only repair basis is the package bytes themselves, so they are kept").toBe(before);
});
