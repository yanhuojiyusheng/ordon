/**
 * Domain B (`task-ledger-persist`): read/write boundaries of the legacy package assigned-tasks.json.
 *
 * Split out of the former `scripts/unit/task-ledger-persist.mjs`; case titles are preserved verbatim.
 * Shared fixtures live in `_ledger-fixture.ts`, cross-process probes in `_ledger-probes/*.probe.ts`.
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { reportFile } from "../../src/project/paths.ts";
import type { DiskTaskRecord } from "../../src/rack/member-tasks.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import {
	readTaskLedger,
	TaskStore,
	writeTaskLedger,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	buildTeam,
	expectDefined,
	firstText,
	ledgerRecord,
	readLedgerOnBothSides,
	seedLedger,
	sha256,
	stubPool,
} from "./_ledger-fixture.ts";

/** The three "cannot parse a structure" classes for the legacy package: 0 bytes / broken JSON / wrong version (record-level invalidity is covered by L2). */
it("task-ledger-persist/L1-Old package 0 bytes: main ledger loads as usual, old package bytes untouched, diagnostic names reason and path", async () => {
	const fixture = freshProject("legacy-zero");
	const paths = fixture.paths;
	seedLedger(paths, [ledgerRecord(paths, "t-main")]);
	writeFileSync(paths.assignedTasks, "");
	const before = expectDefined(
		sha256(paths.assignedTasks),
		"Precondition: before must exist",
	);
	const faults: string[] = [];
	const map = readTaskLedger(paths, {
		onLegacyFault: (message) => faults.push(message),
	});
	expect(
		map.has("t-main"),
		`the main ledger must load as usual: ${JSON.stringify([...map.keys()])}`,
	).toBeTruthy();
	expect(
		map.size,
		`A corrupt old package must not create extra records out of thin air: ${JSON.stringify([...map.keys()])}`,
	).toBe(1);
	expect(
		sha256(paths.assignedTasks),
		"Bad old package bytes must not be rewritten",
	).toBe(before);
	expect(
		faults.length === 1 &&
			expectDefined(faults[0], "Precondition: faults[0] must exist").includes(
				"0 bytes",
			) &&
			expectDefined(faults[0], "Precondition: faults[0] must exist").includes(
				paths.assignedTasks,
			),
		`Diagnostics must name "0 bytes" and the old package path: ${JSON.stringify(faults)}`,
	).toBeTruthy();
});
it("task-ledger-persist/L1-Old package JSON parse failure: main ledger loads as usual, old package bytes untouched, diagnostic names reason and path", async () => {
	const fixture = freshProject("legacy-badjson");
	const paths = fixture.paths;
	seedLedger(paths, [ledgerRecord(paths, "t-main")]);
	writeFileSync(paths.assignedTasks, '{ "version": 1, "tasks": [');
	const before = sha256(paths.assignedTasks);
	const faults: string[] = [];
	const map = readTaskLedger(paths, {
		onLegacyFault: (message) => faults.push(message),
	});
	expect(
		map.has("t-main"),
		`the main ledger must load as usual: ${JSON.stringify([...map.keys()])}`,
	).toBeTruthy();
	expect(
		map.size,
		`A corrupt old package must not create extra records out of thin air: ${JSON.stringify([...map.keys()])}`,
	).toBe(1);
	expect(
		sha256(paths.assignedTasks),
		"Bad old package bytes must not be rewritten",
	).toBe(before);
	expect(
		faults.length === 1 &&
			expectDefined(faults[0], "Precondition: faults[0] must exist").includes(
				"JSON parse failed",
			) &&
			expectDefined(faults[0], "Precondition: faults[0] must exist").includes(
				paths.assignedTasks,
			),
		`Diagnostics must name "JSON parse failure" and the old package path: ${JSON.stringify(faults)}`,
	).toBeTruthy();
});
it("task-ledger-persist/L1-Old package version not 1: main ledger loads as usual, old package bytes untouched, diagnostic names reason and path", async () => {
	const fixture = freshProject("legacy-badversion");
	const paths = fixture.paths;
	seedLedger(paths, [ledgerRecord(paths, "t-main")]);
	writeFileSync(paths.assignedTasks, JSON.stringify({ version: 2, tasks: [] }));
	const before = sha256(paths.assignedTasks);
	const faults: string[] = [];
	const map = readTaskLedger(paths, {
		onLegacyFault: (message) => faults.push(message),
	});
	expect(
		map.has("t-main"),
		`the main ledger must load as usual: ${JSON.stringify([...map.keys()])}`,
	).toBeTruthy();
	expect(
		map.size,
		`A corrupt old package must not create extra records out of thin air: ${JSON.stringify([...map.keys()])}`,
	).toBe(1);
	expect(
		sha256(paths.assignedTasks),
		"Bad old package bytes must not be rewritten",
	).toBe(before);
	expect(
		faults.length === 1 &&
			expectDefined(faults[0], "Precondition: faults[0] must exist").includes(
				"version is not 1",
			) &&
			expectDefined(faults[0], "Precondition: faults[0] must exist").includes(
				paths.assignedTasks,
			),
		`Diagnostics must name "version is not 1" and the old package path: ${JSON.stringify(faults)}`,
	).toBeTruthy();
});
it("task-ledger-persist/L2-Old package record invalid (missing taskId/target): legal records merge as usual, diagnostic names which row, old package bytes preserved", async () => {
	const fixture = freshProject("legacy-bad-records");
	const paths = fixture.paths;
	seedLedger(paths, [ledgerRecord(paths, "t-main")]);
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [
				ledgerRecord(paths, "t-ok"),
				{ target: "w1", text: "No taskId" },
				{ taskId: "t-no-target" },
			],
		}),
	);
	const before = sha256(paths.assignedTasks);
	const faults: string[] = [];
	const map = readTaskLedger(paths, {
		onLegacyFault: (message) => faults.push(message),
	});
	expect(
		map.has("t-main") && map.has("t-ok"),
		`both the main ledger and valid legacy records must be present: ${JSON.stringify([...map.keys()])}`,
	).toBeTruthy();
	expect(
		map.get("t-ok")?.state,
		"Merged old records must enter the main table as usual",
	).toBe("active");
	expect(
		sha256(paths.assignedTasks),
		"An illegal record does not mean the whole package can be deleted; the bytes must be preserved",
	).toBe(before);
	expect(
		faults.length === 1 &&
			expectDefined(faults[0], "Precondition: faults[0] must exist").includes(
				"record #2 is missing taskId",
			) &&
			expectDefined(faults[0], "Precondition: faults[0] must exist").includes(
				"record #3 (taskId=t-no-target) is missing target",
			),
		`Diagnostics must name which entry is missing what: ${JSON.stringify(faults)}`,
	).toBeTruthy();
});
it("task-ledger-persist/L3-Write side: corrupt old package must not be deleted by rmSync (bytes preserved + alert), main ledger persists as usual", async () => {
	const fixture = freshProject("legacy-write-broken");
	const paths = fixture.paths;
	writeFileSync(paths.assignedTasks, '{ "version": 1, "tasks": [');
	const before = sha256(paths.assignedTasks);
	const faults: string[] = [];
	writeTaskLedger(paths, new Map([["t-main", ledgerRecord(paths, "t-main")]]), {
		onLegacyFault: (message) => faults.push(message),
	});
	expect(
		existsSync(paths.assignedTasks),
		"A legacy package that cannot be read must never be deleted: deleting it means the user's old tasks vanish forever",
	).toBeTruthy();
	expect(
		sha256(paths.assignedTasks),
		"Corrupt old package bytes must be preserved verbatim",
	).toBe(before);
	expect(
		faults.length === 1 &&
			expectDefined(faults[0], "Precondition: faults[0] must exist").includes(
				"JSON parse failed",
			),
		`the write side must also provide diagnostics: ${JSON.stringify(faults)}`,
	).toBeTruthy();
	const parsed = JSON.parse(readFileSync(paths.tasks, "utf8")) as {
		version?: number;
		tasks?: readonly DiskTaskRecord[];
	};
	expect(
		parsed.version === 2 &&
			(parsed.tasks ?? []).some((rec) => rec.taskId === "t-main"),
		"Main ledger must still be written as v2",
	).toBeTruthy();
});
it("task-ledger-persist/L4-Write side: legal old package but records not in this main table must not be deleted (incomplete merge)", async () => {
	const fixture = freshProject("legacy-write-unmerged");
	const paths = fixture.paths;
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-legacy")] }),
	);
	const before = sha256(paths.assignedTasks);
	const faults: string[] = [];
	writeTaskLedger(paths, new Map([["t-main", ledgerRecord(paths, "t-main")]]), {
		onLegacyFault: (message) => faults.push(message),
	});
	expect(
		existsSync(paths.assignedTasks),
		"Deleting the old package before its records enter the main table = losing work; it must be kept",
	).toBeTruthy();
	expect(
		sha256(paths.assignedTasks),
		"The retained old package bytes must not be modified",
	).toBe(before);
	expect(
		faults.length === 1 &&
			expectDefined(faults[0], "Precondition: faults[0] must exist").includes(
				"did not make it into the main ledger",
			) &&
			expectDefined(faults[0], "Precondition: faults[0] must exist").includes(
				"t-legacy",
			),
		`Diagnostics must name the records that were not merged: ${JSON.stringify(faults)}`,
	).toBeTruthy();
});
it("task-ledger-persist/L5-Legal old package: merges into main table as usual, no alert, and old file cleaned after write", async () => {
	const fixture = freshProject("legacy-write-ok");
	const paths = fixture.paths;
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-old")] }),
	);
	const faults: string[] = [];
	const map = readTaskLedger(paths, {
		onLegacyFault: (message) => faults.push(message),
	});
	expect(
		map.has("t-old"),
		`Valid legacy package must be merged: ${JSON.stringify([...map.keys()])}`,
	).toBeTruthy();
	expect(
		faults.length,
		`Valid legacy package must not warn: ${JSON.stringify(faults)}`,
	).toBe(0);
	writeTaskLedger(paths, map, {
		onLegacyFault: (message) => faults.push(message),
	});
	expect(
		!existsSync(paths.assignedTasks),
		"After successful parsing and complete merging, the old file must be cleaned up",
	).toBeTruthy();
	expect(
		faults.length,
		`Cleaning up legacy files must not produce warnings: ${JSON.stringify(faults)}`,
	).toBe(0);
});
it("task-ledger-persist/L6-v2 record missing default fields (no text/title/brief) is legal format: only normalize, no error or alert", async () => {
	const fixture = freshProject("ledger-v2-defaults");
	const paths = fixture.paths;
	const minimal = ledgerRecord(paths, "t-min");
	delete (minimal as { text?: string }).text;
	writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [minimal] }));
	const faults: string[] = [];
	const map = readTaskLedger(paths, {
		onLegacyFault: (message) => faults.push(message),
	});
	expect(
		map.get("t-min")?.text,
		`Missing text must be normalized to an empty string: ${JSON.stringify(map.get("t-min")?.text)}`,
	).toBe("");
	expect(
		faults.length,
		`Default fields are not corruption: ${JSON.stringify(faults)}`,
	).toBe(0);
});
it('task-ledger-persist/L7-TaskStore: corrupt old package alerts only once, does not rewrite bytes, and does not judge main ledger as "unreadable"', async () => {
	const fixture = freshProject("legacy-store-warn");
	const paths = fixture.paths;
	seedLedger(paths, [ledgerRecord(paths, "t-keep")]);
	writeFileSync(paths.assignedTasks, '{ "version": 1, "tasks": [');
	const before = sha256(paths.assignedTasks);
	const warnings: string[] = [];
	const store = new TaskStore(paths, {
		onReadFault: (message) => warnings.push(message),
	});
	store.load();
	store.reload(true);
	store.reload(true);
	expect(
		store.readFault,
		"A bad old package is not 'the whole ledger is unreadable': readFault must be empty",
	).toBe(undefined);
	expect(
		store.records.has("t-keep"),
		"Main ledger records must still enter memory",
	).toBeTruthy();
	expect(
		warnings.length,
		`The same corrupt old package must warn only once: ${JSON.stringify(warnings)}`,
	).toBe(1);
	expect(
		expectDefined(warnings[0], "Precondition: warnings[0] must exist").includes(
			"assigned-tasks.json",
		) &&
			expectDefined(
				warnings[0],
				"Precondition: warnings[0] must exist",
			).includes(paths.assignedTasks),
		`The warning must name the old package: ${warnings[0]}`,
	).toBeTruthy();
	expect(
		sha256(paths.assignedTasks),
		"The alert path likewise must not rewrite old package bytes",
	).toBe(before);
});
it("task-ledger-persist/L8-Intentional removal after read (stop/finish): when old record no longer in map, still clean old package as merged, no alert", async () => {
	const fixture = freshProject("legacy-after-read");
	const paths = fixture.paths;
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({ version: 1, tasks: [ledgerRecord(paths, "t-old")] }),
	);
	const warnings: string[] = [];
	const store = new TaskStore(paths, {
		onReadFault: (message) => warnings.push(message),
	});
	store.load();
	expect(
		store.records.has("t-old"),
		`Precondition: legacy package records must be merged into memory: ${JSON.stringify([...store.records.keys()])}`,
	).toBeTruthy();
	// The record obtained in this same read is deliberately deleted by the callback (equivalent to a whole-table write-back after a fire or settle).
	store.mutate((tasks, markDirty) => {
		tasks.delete("t-old");
		markDirty();
	});
	expect(
		!existsSync(paths.assignedTasks),
		"A legacy package that was read successfully should still be cleaned up after its records are intentionally removed",
	).toBeTruthy();
	expect(
		warnings.length,
		`Cleanup of valid old packages must not warn: ${JSON.stringify(warnings)}`,
	).toBe(0);
});
it("task-ledger-persist/G1-Corrupt ledger must be explicitly marked: cold state must not pretend idle, hot state marks old snapshot, after repair reverts to normal block and get_task still identifiable", async () => {
	const fixture = freshProject("ledger-corrupt-hint");
	buildTeam(fixture);
	const bossId = "t-boss-root";
	const memberId = "t-w1-live";
	seedLedger(fixture.paths, [
		{
			taskId: bossId,
			target: "boss",
			assigner: "boss",
			assignerLabel: "boss",
			text: "Root task: inventory the warehouse",
			state: "active",
			reportPath: reportFile(fixture.paths, bossId),
			createdAt: 1,
		},
		{
			taskId: memberId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "Member task: verify ledger",
			state: "active",
			reportPath: reportFile(fixture.paths, memberId),
			createdAt: 2,
		},
	]);
	const rt = new StewardRuntime({
		cwd: fixture.dir,
		sessionId: "sess-corrupt-hot",
		deliverToBoss: () => {},
	});
	stubPool(rt);
	let cold;
	try {
		// Hot-state baseline: the normal read branch is unchanged.
		const before = expectDefined(
			rt.stewardState(),
			"Precondition: before must exist",
		);
		expect(
			before?.state.includes(`[TASKS`),
			"Normal state should include task section",
		).toBeTruthy();
		expect(
			!expectDefined(before.state, "Precondition: before must exist").includes(
				"Ledger corrupted",
			) && !before.state.includes("ledger=corrupt"),
			"Normal state must not show corruption annotation",
		).toBeTruthy();
		expect(
			rt.memberContextOf("w1")?.state.includes("Member task: verify ledger"),
			"Normal-state member block should include the order",
		).toBeTruthy();
		// Hot-state corruption: the last successful snapshot is still in memory => mark it stale, and never claim idle/zero tasks.
		writeFileSync(fixture.paths.tasks, "");
		const hot = expectDefined(
			rt.stewardState(),
			"Precondition: hot must exist",
		);
		expect(
			hot?.state.includes("ledger=corrupt"),
			`The hot header must be annotated: ${hot?.state.split("\n")[0]}`,
		).toBeTruthy();
		expect(
			hot.state.includes("Task ledger is corrupt") &&
				hot.state.includes("possibly stale"),
			"Hot state must state it is an old snapshot",
		).toBeTruthy();
		expect(
			!hot.state.includes("No tasks for now"),
			"Hot state must not masquerade as idle",
		).toBeTruthy();
		const hotMember = expectDefined(
			rt.memberContextOf("w1"),
			"Precondition: hotMember must exist",
		);
		expect(
			hotMember?.state.includes("ledger=corrupt"),
			"Member block header must be annotated",
		).toBeTruthy();
		expect(
			hotMember.state.includes("Task ledger is corrupt") &&
				!hotMember.state.includes("No tasks for now"),
			"Member block in hot state must indicate ledger corruption and not masquerade as idle",
		).toBeTruthy();
		expect(
			rt.getTaskText({ taskId: bossId }).includes("Task ledger is corrupt"),
			"get_task must still clearly distinguish corruption",
		).toBeTruthy();
		// Repairing the ledger: the notice clears immediately and the normal block returns (the cache anchor re-anchors naturally as the scope changes).
		seedLedger(fixture.paths, [
			{
				taskId: bossId,
				target: "boss",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Root task: inventory the warehouse",
				state: "active",
				reportPath: reportFile(fixture.paths, bossId),
				createdAt: 1,
			},
			{
				taskId: memberId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Member task: verify ledger",
				state: "active",
				reportPath: reportFile(fixture.paths, memberId),
				createdAt: 2,
			},
		]);
		const repaired = expectDefined(
			rt.stewardState(),
			"Precondition: repaired must exist",
		);
		expect(
			!repaired?.state.includes("Ledger corrupted") &&
				!repaired.state.includes("ledger=corrupt"),
			"After fix, the hint must be cleared",
		).toBeTruthy();
		expect(
			!rt.memberContextOf("w1")?.state.includes("ledger=corrupt"),
			"After fix, the member block must clear the hint",
		).toBeTruthy();
		expect(
			!rt.getTaskText({ taskId: bossId }).includes("Task ledger is corrupt"),
			"After fix, get_task returns to the normal body",
		).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
	}
	// Cold state (another process, no successful snapshot at all): must not claim idle or zero tasks.
	writeFileSync(fixture.paths.tasks, "");
	cold = new StewardRuntime({
		cwd: fixture.dir,
		sessionId: "sess-corrupt-cold",
		deliverToBoss: () => {},
	});
	stubPool(cold);
	try {
		const state = expectDefined(
			cold.stewardState(),
			"Precondition: state must exist",
		);
		expect(
			state?.state.includes("ledger=corrupt"),
			"Cold-state header must be annotated",
		).toBeTruthy();
		expect(
			state.state.includes("Task ledger is corrupt") &&
				state.state.includes("zero tasks"),
			"Cold state must be explicitly unreadable",
		).toBeTruthy();
		expect(
			!state.state.includes("No tasks for now"),
			"Cold state must not masquerade as idle",
		).toBeTruthy();
		const member = expectDefined(
			cold.memberContextOf("w1"),
			"Precondition: member must exist",
		);
		expect(
			member?.state.includes("ledger=corrupt") &&
				member.state.includes("Task ledger is corrupt"),
			"Cold-state member block must be explicitly unreadable",
		).toBeTruthy();
		expect(
			!member.state.includes("No tasks for now"),
			"Cold-state member block must not masquerade as idle",
		).toBeTruthy();
	} finally {
		await cold.stopAndWait();
		cold.stop();
	}
});
it("task-ledger-persist/F6-Three file role scenarios: only main format / only old package (valid+invalid) / both coexist — valid single visible on both sides, invalid old package rows alert once per side", async () => {
	// (1) Main format `tasks.json` only: a normal ledger, both sides list it, and no legacy-package diagnostic appears.
	const mainOnly = await readLedgerOnBothSides("roles-main-only", {
		tasksText: `${JSON.stringify(
			{
				version: 2,
				tasks: [
					{
						taskId: "t-main",
						target: "w1",
						state: "active",
						text: "Main ledger order",
					},
				],
			},
			null,
			2,
		)}\n`,
	});
	expect(
		!mainOnly.rackText.startsWith(mainOnly.prefix),
		`Main-format-only rack side must not report bad: ${mainOnly.rackText}`,
	).toBeTruthy();
	expect(
		mainOnly.rackText.includes("- t-main [active]"),
		`the rack side must list main-ledger orders: ${mainOnly.rackText}`,
	).toBeTruthy();
	expect(
		firstText(mainOnly.bossRes.content).includes("t-main"),
		`Foreground must list main ledger tasks: ${firstText(mainOnly.bossRes.content)}`,
	).toBeTruthy();
	expect(
		mainOnly.warnings.every(
			(message) => !message.includes("assigned-tasks.json"),
		),
		`Main-format-only must not show legacy package diagnostics: ${JSON.stringify(mainOnly.warnings)}`,
	).toBeTruthy();

	// (2) Legacy package only: one valid row + two illegal rows. The legacy package is fault-tolerant: valid rows are visible, illegal rows go to diagnostics, the whole package is never reported broken.
	const legacyOnly = await readLedgerOnBothSides("roles-legacy-only", {
		assignedText: `${JSON.stringify(
			{
				version: 1,
				tasks: [
					{
						taskId: "t-legacy-ok",
						target: "w1",
						state: "active",
						text: "Legacy package valid order",
					},
					{
						taskId: "t-bad-target",
						state: "active",
						text: "Legacy package missing target",
					},
					{
						taskId: "t-bad-state",
						target: "w1",
						state: "donee",
						text: "Legacy package bad state",
					},
				],
			},
			null,
			2,
		)}\n`,
	});
	expect(
		!legacyOnly.rackText.startsWith(legacyOnly.prefix),
		`Legacy package record-level invalid must not mark the whole package bad: ${legacyOnly.rackText}`,
	).toBeTruthy();
	expect(
		legacyOnly.rackText.includes("- t-legacy-ok [active]"),
		`Valid old package rows must be visible on both sides (rack): ${legacyOnly.rackText}`,
	).toBeTruthy();
	expect(
		legacyOnly.rackText.includes("[LEDGER DIAGNOSTICS]") &&
			legacyOnly.rackText.includes("could not be fully merged") &&
			legacyOnly.rackText.includes("2 invalid record(s)") &&
			legacyOnly.rackText.includes("t-bad-target") &&
			legacyOnly.rackText.includes("t-bad-state"),
		`the rack side's legacy-package diagnostic must name both illegal lines in one entry: ${legacyOnly.rackText}`,
	).toBeTruthy();
	// Diagnostics are appended at the end only: valid orders must precede them and never be hidden.
	expect(
		legacyOnly.rackText.indexOf("- t-legacy-ok"),
		`Legacy package diagnostics must not hide valid tasks: ${legacyOnly.rackText}`,
	).toBeLessThan(legacyOnly.rackText.indexOf("[LEDGER DIAGNOSTICS]"));
	expect(
		legacyOnly.bossRes.isError,
		`Legacy package invalid rows must not make frontend get_task fail: ${JSON.stringify(legacyOnly.bossRes)}`,
	).not.toBe(true);
	expect(
		firstText(legacyOnly.bossRes.content).includes("t-legacy-ok"),
		`Legacy package valid rows must be visible on both sides (frontend): ${firstText(legacyOnly.bossRes.content)}`,
	).toBeTruthy();
	const legacyFaults = legacyOnly.warnings.filter((message) =>
		message.includes("assigned-tasks.json"),
	);
	expect(
		legacyFaults.length === 1 &&
			expectDefined(
				legacyFaults[0],
				"Precondition: legacyFaults[0] must exist",
			).includes("could not be fully merged") &&
			expectDefined(
				legacyFaults[0],
				"Precondition: legacyFaults[0] must exist",
			).includes("t-bad-target") &&
			expectDefined(
				legacyFaults[0],
				"Precondition: legacyFaults[0] must exist",
			).includes("t-bad-state"),
		`Foreground must name illegal lines in legacy package and warn only once (dedup): ${JSON.stringify(legacyOnly.warnings)}`,
	).toBeTruthy();

	// (3) Both present: main ledger v2 is the source of truth (not overridden by the legacy package), valid package-only rows still fill in visibly, and illegal rows stay in diagnostics.
	const both = await readLedgerOnBothSides("roles-both", {
		tasksText: `${JSON.stringify(
			{
				version: 2,
				tasks: [
					{
						taskId: "t-main",
						target: "w1",
						state: "active",
						text: "Main ledger body (source of truth)",
					},
				],
			},
			null,
			2,
		)}\n`,
		assignedText: `${JSON.stringify(
			{
				version: 1,
				tasks: [
					{
						taskId: "t-main",
						target: "w1",
						state: "active",
						text: "Legacy package residual body",
					},
					{
						taskId: "t-legacy-only",
						target: "w1",
						state: "active",
						text: "Legacy package unique order",
					},
					{
						taskId: "t-bad-target",
						state: "active",
						text: "Legacy package missing target",
					},
				],
			},
			null,
			2,
		)}\n`,
	});
	expect(
		!both.rackText.startsWith(both.prefix),
		`when both coexist, the rack side must not report corruption: ${both.rackText}`,
	).toBeTruthy();
	expect(
		both.rackText.includes("- t-main [active]"),
		`when both coexist, the rack side must list main-ledger tasks: ${both.rackText}`,
	).toBeTruthy();
	expect(
		both.rackText.includes("- t-legacy-only [active]"),
		`when both coexist, the rack side must list tasks unique to the old package: ${both.rackText}`,
	).toBeTruthy();
	expect(
		both.rackText.includes("could not be fully merged") &&
			both.rackText.includes("t-bad-target"),
		`when both coexist, the rack side must still diagnose invalid lines in the old package: ${both.rackText}`,
	).toBeTruthy();
	expect(
		both.bossRes.isError,
		`when both coexist, frontend get_task must not fail: ${JSON.stringify(both.bossRes)}`,
	).not.toBe(true);
	expect(
		firstText(both.bossRes.content).includes("t-main") &&
			firstText(both.bossRes.content).includes("t-legacy-only"),
		`when both coexist, the frontend must list both main-ledger and old-package-only tasks: ${firstText(both.bossRes.content)}`,
	).toBeTruthy();
	const bothFaults = both.warnings.filter((message) =>
		message.includes("assigned-tasks.json"),
	);
	expect(
		bothFaults.length === 1 &&
			expectDefined(
				bothFaults[0],
				"Precondition: bothFaults[0] must exist",
			).includes("t-bad-target"),
		`when both coexist, the frontend must still warn once about invalid lines in the old package: ${JSON.stringify(both.warnings)}`,
	).toBeTruthy();
	// Package-only rows must appear in both sides' receipts (v2's override precedence is covered by the write cases in E7/E8; this only locks read visibility).
	expect(
		both.rackText.includes("t-legacy-only"),
		`Legacy package unique rows must be inside the rack receipt: ${both.rackText}`,
	).toBeTruthy();
});
it("task-ledger-persist/G2-Corrupt ledger must be explicitly marked: cold state must not pretend idle, hot state marks old snapshot, previously read empty must not falsely report cold start, after repair reverts to normal block and get_task still identifiable", async () => {
	const fixture = freshProject("ledger-corrupt-hint");
	buildTeam(fixture);
	const bossId = "t-boss-root";
	const memberId = "t-w1-live";
	const seedTwo = () =>
		seedLedger(fixture.paths, [
			{
				taskId: bossId,
				target: "boss",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Root task: inventory the warehouse",
				state: "active",
				reportPath: reportFile(fixture.paths, bossId),
				createdAt: 1,
			},
			{
				taskId: memberId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Member task: verify ledger",
				state: "active",
				reportPath: reportFile(fixture.paths, memberId),
				createdAt: 2,
			},
		]);
	seedTwo();
	const rb = new StewardRuntime({
		cwd: fixture.dir,
		sessionId: "sess-corrupt-hot",
		deliverToBoss: () => {},
	});
	stubPool(rb);
	try {
		const before = expectDefined(
			rb.stewardState(),
			"Precondition: before must exist",
		);
		expect(
			before?.state.includes("[TASKS"),
			"Normal state should include task section",
		).toBeTruthy();
		expect(
			!expectDefined(before.state, "Precondition: before must exist").includes(
				"Ledger corrupted",
			) && !before.state.includes("ledger=corrupt"),
			"Normal state must not show corruption annotation",
		).toBeTruthy();
		expect(
			rb.memberContextOf("w1")?.state.includes("Member task: verify ledger"),
			"Normal-state member block should include the order",
		).toBeTruthy();
		writeFileSync(fixture.paths.tasks, "");
		const hot = expectDefined(
			rb.stewardState(),
			"Precondition: hot must exist",
		);
		expect(
			hot?.state.includes("ledger=corrupt"),
			`The hot header must be annotated: ${hot?.state.split("\n")[0]}`,
		).toBeTruthy();
		expect(
			expectDefined(hot.state, "Precondition: hot must exist").includes(
				"Task ledger is corrupt",
			) &&
				expectDefined(hot.state, "Precondition: hot must exist").includes(
					"possibly stale",
				),
			"Hot state must state it is an old snapshot",
		).toBeTruthy();
		expect(
			!expectDefined(hot.state, "Precondition: hot must exist").includes(
				"No tasks for now",
			),
			"Hot state must not masquerade as idle",
		).toBeTruthy();
		expect(
			!/\[STEWARD ACTIVE[^\]]*\btasks=\d/.test(
				expectDefined(hot, "Precondition: hot must exist").state,
			),
			"Faulty boss header must not give unreliable task counts",
		).toBeTruthy();
		const hotMember = expectDefined(
			rb.memberContextOf("w1"),
			"Precondition: hotMember must exist",
		);
		expect(
			hotMember?.state.includes("ledger=corrupt"),
			"Member block header must be annotated",
		).toBeTruthy();
		expect(
			!/\[TASKS[^\]]*\bactive=\d/.test(
				expectDefined(hotMember, "Precondition: hotMember must exist").state,
			),
			"Faulty member header must not give unreliable counts",
		).toBeTruthy();
		expect(
			expectDefined(
				hotMember.state,
				"Precondition: hotMember must exist",
			).includes("Task ledger is corrupt") &&
				!hotMember.state.includes("No tasks for now"),
			"Member block in hot state must indicate ledger corruption and not masquerade as idle",
		).toBeTruthy();
		let pushed: { name: string; ctx?: { state: string } | null } | undefined;
		rb.pool.setContext = async (name, ctx) => {
			pushed = { name, ctx };
		};
		await rb.syncMemberContext("w1");
		expect(
			pushed?.name === "w1" && pushed?.ctx?.state.includes("ledger=corrupt"),
			"rack setContext must receive the annotation block",
		).toBeTruthy();
		expect(
			rb.getTaskText({ taskId: bossId }).includes("Task ledger is corrupt"),
			"get_task must still clearly distinguish corruption",
		).toBeTruthy();
		const again = expectDefined(
			rb.stewardState(),
			"Precondition: again must exist",
		);
		expect(
			again?.scope,
			"scope must stay stable across consecutive failures",
		).toBe(expectDefined(hot, "Precondition: hot must exist").scope);
		expect(
			again.state,
			"state must stay stable across consecutive failures",
		).toBe(hot.state);
		expect(
			readFileSync(fixture.paths.tasks).length,
			"Displaying corruption must not modify the original ledger file",
		).toBe(0);
		// After a normal finish: the root order is settled and the ledger only holds member orders => the closing block; a later bad read must not be hidden by the closing early exit.
		seedLedger(fixture.paths, [
			{
				taskId: memberId,
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Member task: verify ledger",
				state: "active",
				reportPath: reportFile(fixture.paths, memberId),
				createdAt: 2,
			},
		]);
		rb.finish();
		expect(
			rb.stewardState()?.state.includes("WRAPPING UP"),
			"Precondition: after a normal finish it should enter the settle block",
		).toBeTruthy();
		writeFileSync(fixture.paths.tasks, "");
		const finishedFault = expectDefined(
			rb.stewardState(),
			"Precondition: finishedFault must exist",
		);
		expect(
			finishedFault?.state.includes("ledger=corrupt"),
			"corruption must still be flagged when read after finish",
		).toBeTruthy();
		expect(
			finishedFault.state.includes("Task ledger is corrupt") &&
				!finishedFault.state.includes("WRAPPING UP"),
			"Early settle exit must not mask the corruption warning",
		).toBeTruthy();
		expect(
			finishedFault.state.includes("the last successful read saw no tasks") ||
				finishedFault.state.includes("possibly stale"),
			"Reading corruption after settle must give a clear stale-state hint",
		).toBeTruthy();
		seedTwo();
		const repaired = expectDefined(
			rb.stewardState(),
			"Precondition: repaired must exist",
		);
		expect(
			!repaired?.state.includes("Ledger corrupted") &&
				!repaired.state.includes("ledger=corrupt"),
			"After fix, the hint must be cleared",
		).toBeTruthy();
		expect(
			!rb.memberContextOf("w1")?.state.includes("ledger=corrupt"),
			"After fix, the member block must clear the hint",
		).toBeTruthy();
		expect(
			!rb.getTaskText({ taskId: bossId }).includes("Task ledger is corrupt"),
			"After fix, get_task returns to the normal body",
		).toBeTruthy();
	} finally {
		await rb.stopAndWait();
		rb.stop();
	}
	const emptyFixture = freshProject("ledger-corrupt-hot-empty");
	buildTeam(emptyFixture);
	const re = new StewardRuntime({
		cwd: emptyFixture.dir,
		sessionId: "sess-corrupt-hot-empty",
		deliverToBoss: () => {},
	});
	stubPool(re);
	try {
		const baseline = re.stewardState();
		expect(
			baseline,
			"Precondition: empty ledger should still produce blocks normally",
		).not.toBe(undefined);
		writeFileSync(emptyFixture.paths.tasks, "");
		const hotEmpty = expectDefined(
			re.stewardState(),
			"Precondition: hotEmpty must exist",
		);
		expect(
			hotEmpty?.state.includes("ledger=corrupt"),
			"Previously read-empty/hot state must also be annotated",
		).toBeTruthy();
		expect(
			hotEmpty.state.includes("the last successful read saw no tasks") &&
				!hotEmpty.state.includes("no task can be read"),
			"Previously read-empty must not falsely report cold start",
		).toBeTruthy();
		expect(
			!hotEmpty.state.includes("No tasks for now"),
			"Previously read-empty must not masquerade as idle",
		).toBeTruthy();
		expect(
			!/\[STEWARD ACTIVE[^\]]*\btasks=\d/.test(hotEmpty.state),
			"A previously read-empty boss header must not yield a count of 0",
		).toBeTruthy();
		const hotEmptyMember = expectDefined(
			re.memberContextOf("w1"),
			"Precondition: hotEmptyMember must exist",
		);
		expect(
			hotEmptyMember?.state.includes("the last successful read saw no tasks"),
			"Member block that once read empty must not falsely report cold start",
		).toBeTruthy();
		expect(
			!/\[TASKS[^\]]*\bactive=\d/.test(hotEmptyMember.state),
			"Member block that once read empty must not report a count of 0",
		).toBeTruthy();
		rmSync(emptyFixture.paths.tasks, { force: true });
		expect(
			!re.stewardState()?.state.includes("Ledger corrupted"),
			"After fix, boss block clears the hint",
		).toBeTruthy();
		expect(
			re.memberContextOf("w1")?.state.includes("No tasks for now"),
			"After fix, the member block restores the idle hint",
		).toBeTruthy();
	} finally {
		await re.stopAndWait();
		re.stop();
	}
	const coldFixture = freshProject("ledger-corrupt-cold");
	buildTeam(coldFixture);
	writeFileSync(coldFixture.paths.tasks, "");
	const rc = new StewardRuntime({
		cwd: coldFixture.dir,
		sessionId: "sess-corrupt-cold",
		deliverToBoss: () => {},
	});
	stubPool(rc);
	try {
		const state = expectDefined(
			rc.stewardState(),
			"Precondition: state must exist",
		);
		expect(
			state?.state.includes("ledger=corrupt"),
			"Cold-state header must be annotated",
		).toBeTruthy();
		expect(
			expectDefined(state.state, "Precondition: state must exist").includes(
				"Task ledger is corrupt",
			) &&
				expectDefined(state.state, "Precondition: state must exist").includes(
					"zero tasks",
				),
			"Cold state must be explicitly unreadable",
		).toBeTruthy();
		expect(
			!state.state.includes("No tasks for now"),
			"Cold state must not masquerade as idle",
		).toBeTruthy();
		const member = expectDefined(
			rc.memberContextOf("w1"),
			"Precondition: member must exist",
		);
		expect(
			member?.state.includes("ledger=corrupt") &&
				member.state.includes("Task ledger is corrupt"),
			"Cold-state member block must be explicitly unreadable",
		).toBeTruthy();
		expect(
			!member.state.includes("No tasks for now"),
			"Cold-state member block must not masquerade as idle",
		).toBeTruthy();
	} finally {
		await rc.stopAndWait();
		rc.stop();
	}
});
it("task-ledger-persist/F7-Main ledger corrupt + old package valid: still report entire main ledger as corrupt (old package tolerance must not mask main format corruption)", async () => {
	const side = await readLedgerOnBothSides("roles-broken-main", {
		tasksText: `{ "version": 2, "tasks": [ { "taskId": "t-main", "target": "w1", } ] }\n`,
		assignedText: `${JSON.stringify(
			{
				version: 1,
				tasks: [
					{
						taskId: "t-legacy-ok",
						target: "w1",
						state: "active",
						text: "Legacy package valid order",
					},
				],
			},
			null,
			2,
		)}\n`,
	});
	// Main ledger is broken JSON => both sides must report the whole thing broken and name the reason; valid package rows must not mask the corruption as "usable".
	expect(
		side.warnings.some(
			(message) =>
				message.includes("Task ledger is corrupt") &&
				message.includes("JSON parse failed"),
		),
		`Foreground must report main ledger bad JSON: ${JSON.stringify(side.warnings)}`,
	).toBeTruthy();
	expect(
		side.bossRes.isError,
		`Foreground boss get_task must be marked failed: ${JSON.stringify(side.bossRes)}`,
	).toBe(true);
	expect(
		side.rackText.startsWith(side.prefix) &&
			side.rackText.includes("JSON parse failed"),
		`the rack side must report the main ledger's bad JSON as entirely bad: ${side.rackText}`,
	).toBeTruthy();
});
