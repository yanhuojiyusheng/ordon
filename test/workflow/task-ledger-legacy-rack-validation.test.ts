import { readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { readDiskTaskLedger } from "../../src/rack/member-tasks.ts";
import { readTasks, updateTasks } from "../../src/workflow/task-journal.ts";
import {
	readLegacyAssigned,
	readTaskLedger,
	TaskLedgerCorruptError,
} from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import { ledgerRecord, snapshotV1Ledger } from "./_ledger-fixture.ts";

it("host legacy assigned-tasks skips unsafe taskId/target rows with diagnostics and never migrates them into v2", () => {
	const { paths } = freshProject("legacy-assigned-safe-validation");
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [
				{ taskId: "t-good-member", target: "w1", assigner: "boss", state: "active", text: "good member" },
				{ taskId: "t-good-boss", target: "boss", assigner: "boss", state: "active", text: "good boss" },
				{ taskId: "t-good-pool", target: "pool:reviewers", assigner: "boss", state: "queued", text: "good pool" },
				{ taskId: "../escape", target: "w1", assigner: "boss", state: "active", text: "unsafe id" },
				{ taskId: "t-bad-target", target: "../evil", assigner: "boss", state: "active", text: "unsafe target" },
				{ taskId: "t-bad-space", target: "a b", assigner: "boss", state: "active", text: "space target" },
				{ taskId: "t-bad-pool", target: "pool:../evil", assigner: "boss", state: "active", text: "unsafe pool" },
			],
		}),
		"utf8",
	);

	const parsed = readLegacyAssigned(paths);
	expect(parsed.status).toBe("parsed");
	if (parsed.status !== "parsed") return;
	expect(parsed.records.map((r) => r.taskId)).toEqual(["t-good-member", "t-good-boss", "t-good-pool"]);
	expect(parsed.invalid).toHaveLength(4);
	expect(parsed.invalid.join(" | ")).toMatch(/invalid taskId/i);
	expect(parsed.invalid.join(" | ")).toMatch(/invalid target/i);
	expect(parsed.invalid.join(" | ")).toContain("../escape");
	expect(parsed.invalid.join(" | ")).toContain("../evil");
	expect(parsed.invalid.join(" | ")).toContain("pool:../evil");

	const faults: string[] = [];
	const ledger = readTaskLedger(paths, { onLegacyFault: (m) => faults.push(m) });
	expect([...ledger.keys()].sort()).toEqual(["t-good-boss", "t-good-member", "t-good-pool"]);
	expect(faults).toHaveLength(1);
	expect(faults[0]).toMatch(/invalid taskId|invalid target/i);

	// A normal updateTasks write must not migrate the skipped unsafe rows into v2 or break the next read.
	expect(() => updateTasks(paths, (tasks) => tasks)).not.toThrow();
	const v2Raw = readFileSync(paths.tasks, "utf8");
	expect(v2Raw).not.toContain("../escape");
	expect(v2Raw).not.toContain("../evil");
	expect(() => readTaskLedger(paths, { onLegacyFault: () => {} })).not.toThrow();
	expect([...readTaskLedger(paths, { onLegacyFault: () => {} }).keys()].sort()).toEqual([
		"t-good-boss",
		"t-good-member",
		"t-good-pool",
	]);
});

it("rack v2 ledger fails closed on unsafe taskId/target like the host, while valid boss/member/pool targets load", () => {
	const cases: Array<{ taskId: string; target: string; valid: boolean; reason: RegExp }> = [
		{ taskId: "t-boss", target: "boss", valid: true, reason: /./ },
		{ taskId: "t-member", target: "w1", valid: true, reason: /./ },
		{ taskId: "t-pool", target: "pool:reviewers", valid: true, reason: /./ },
		{ taskId: "../escape", target: "w1", valid: false, reason: /invalid taskId/i },
		{ taskId: "t/bad", target: "w1", valid: false, reason: /invalid taskId/i },
		{ taskId: "t\u0001ctrl", target: "w1", valid: false, reason: /invalid taskId/i },
		{ taskId: "t-bad-target", target: "../evil", valid: false, reason: /invalid target/i },
		{ taskId: "t-bad-space", target: "a b", valid: false, reason: /invalid target/i },
		{ taskId: "t-bad-pool", target: "pool:../evil", valid: false, reason: /invalid target/i },
		{ taskId: "t-empty-pool", target: "pool:", valid: false, reason: /invalid target/i },
	];
	for (const c of cases) {
		const { paths } = freshProject("rack-v2-drift");
		const row = { ...ledgerRecord(paths, c.taskId), target: c.target };
		writeFileSync(paths.tasks, JSON.stringify({ version: 2, tasks: [row] }), "utf8");

		let hostError: unknown;
		let hostRow: ReturnType<typeof readTaskLedger> extends Map<string, infer V> ? V | undefined : never;
		try {
			hostRow = readTaskLedger(paths).get(c.taskId);
		} catch (error) {
			hostError = error;
		}
		const rack = readDiskTaskLedger(paths.root);
		if (c.valid) {
			expect(hostError, `host should accept ${c.taskId}/${c.target}`).toBeUndefined();
			expect(hostRow?.target).toBe(c.target);
			expect(rack.ok, `rack should accept ${c.taskId}/${c.target}: ${rack.ok ? "" : rack.reason}`).toBe(true);
			if (rack.ok) expect(rack.tasks[0]?.target).toBe(c.target);
		} else {
			expect(hostError instanceof TaskLedgerCorruptError, `host must fail closed for ${c.taskId}/${c.target}`).toBe(true);
			expect(rack.ok, `rack must fail closed for ${c.taskId}/${c.target}`).toBe(false);
			if (!rack.ok) {
				expect(rack.reason).toMatch(c.reason);
				expect(rack.reason).toContain("Record 1");
			}
		}
	}
});

it("rack v1 snapshot and legacy package skip unsafe rows with diagnostics matching host acceptance", () => {
	// v1 main snapshot: per-row leniency on both sides.
	const v1 = freshProject("rack-v1-safe-drift");
	const row = (taskId: string, target: string) => ({
		taskId,
		target,
		state: "active",
		text: `body ${taskId}`,
		sessionId: "sess-v1",
		sender: "boss",
		generation: 1,
		acceptedAt: 1,
	});
	writeFileSync(
		v1.paths.tasks,
		snapshotV1Ledger([
			row("t-good", "w1"),
			row("../escape", "w1"),
			row("t-bad-target", "../evil"),
			row("t-bad-pool", "pool:../evil"),
			row("t-good-pool", "pool:reviewers"),
		]),
		"utf8",
	);
	const hostFaults: string[] = [];
	const hostV1 = readTaskLedger(v1.paths, { onSnapshotFault: (m) => hostFaults.push(m) });
	const rackV1 = readDiskTaskLedger(v1.paths.root);
	expect([...hostV1.keys()].sort()).toEqual(["t-good", "t-good-pool"]);
	expect(rackV1.ok).toBe(true);
	if (rackV1.ok) {
		expect(rackV1.tasks.map((r) => r.taskId).sort()).toEqual(["t-good", "t-good-pool"]);
		expect(rackV1.diagnostics).toHaveLength(1);
		expect(rackV1.diagnostics[0]).toContain("../escape");
		expect(rackV1.diagnostics[0]).toContain("../evil");
		expect(rackV1.diagnostics[0]).toContain("pool:../evil");
		expect(rackV1.diagnostics[0]).toMatch(/invalid taskId|invalid target/i);
	}
	expect(hostFaults).toHaveLength(1);
	expect(hostFaults[0]).toMatch(/invalid taskId|invalid target/i);

	// Legacy assigned-tasks package: lenient skip + diagnostic on both sides.
	const legacy = freshProject("rack-legacy-safe-drift");
	writeFileSync(
		legacy.paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [
				{ taskId: "t-legacy-good", target: "w1", assigner: "boss", state: "active", text: "good" },
				{ taskId: "../escape", target: "w1", assigner: "boss", state: "active", text: "bad id" },
				{ taskId: "t-legacy-bad", target: "../evil", assigner: "boss", state: "active", text: "bad target" },
			],
		}),
		"utf8",
	);
	const legacyFaults: string[] = [];
	const hostLegacy = readTaskLedger(legacy.paths, { onLegacyFault: (m) => legacyFaults.push(m) });
	const rackLegacy = readDiskTaskLedger(legacy.paths.root);
	expect([...hostLegacy.keys()]).toEqual(["t-legacy-good"]);
	expect(rackLegacy.ok).toBe(true);
	if (rackLegacy.ok) {
		expect(rackLegacy.tasks.map((r) => r.taskId)).toEqual(["t-legacy-good"]);
		expect(rackLegacy.diagnostics).toHaveLength(1);
		expect(rackLegacy.diagnostics[0]).toContain("../escape");
		expect(rackLegacy.diagnostics[0]).toContain("../evil");
		expect(rackLegacy.diagnostics[0]).toMatch(/invalid taskId|invalid target/i);
	}
	expect(legacyFaults).toHaveLength(1);
	expect(legacyFaults[0]).toMatch(/invalid taskId|invalid target/i);
});

it("host and rack drop malformed optional string fields consistently across v2/v1/legacy rows", () => {
	const malformed = {
		reportPath: 123,
		lastReportText: 123,
		taskFile: 123,
		worktreeBranch: 123,
		assignerLabel: 123,
		assigner: 123,
		assignerDepartment: 123,
		reviewOf: 123,
	};
	const optionalKeys = Object.keys(malformed) as Array<keyof typeof malformed>;
	const v2 = freshProject("rack-optional-fields-drift-v2");
	writeFileSync(
		v2.paths.tasks,
		JSON.stringify({
			version: 2,
			tasks: [{ taskId: "t-opt", target: "w1", state: "active", text: "optional fields", ...malformed }],
		}),
		"utf8",
	);
	const hostV2 = readTaskLedger(v2.paths).get("t-opt");
	const rackV2 = readDiskTaskLedger(v2.paths.root);
	expect(rackV2.ok).toBe(true);
	const rackV2Row = rackV2.ok ? rackV2.tasks[0] : undefined;
	for (const key of optionalKeys) {
		expect(Object.hasOwn(hostV2 ?? {}, key), `host v2 must drop malformed ${key}`).toBe(false);
		expect(Object.hasOwn(rackV2Row ?? {}, key), `rack v2 must drop malformed ${key}`).toBe(false);
	}

	const v1 = freshProject("rack-optional-fields-drift-v1");
	writeFileSync(
		v1.paths.tasks,
		snapshotV1Ledger([
			{
				taskId: "t-v1-opt",
				target: "w1",
				state: "active",
				text: "v1 optional fields",
				sessionId: "sess-opt",
				sender: "boss",
				generation: 1,
				acceptedAt: 1,
				...malformed,
			},
		]),
		"utf8",
	);
	const hostV1 = readTaskLedger(v1.paths).get("t-v1-opt");
	const rackV1 = readDiskTaskLedger(v1.paths.root);
	expect(rackV1.ok).toBe(true);
	const rackV1Row = rackV1.ok ? rackV1.tasks[0] : undefined;
	for (const key of optionalKeys) {
		expect(hostV1?.[key], `host v1 must not carry malformed ${key}`).not.toBe(123);
		expect(rackV1Row?.[key], `rack v1 must not carry malformed ${key}`).toBeUndefined();
	}

	const legacy = freshProject("rack-optional-fields-drift-legacy");
	writeFileSync(
		legacy.paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [{ taskId: "t-legacy-opt", target: "w1", state: "active", text: "legacy optional fields", ...malformed }],
		}),
		"utf8",
	);
	const hostLegacy = readTaskLedger(legacy.paths, { onLegacyFault: () => {} }).get("t-legacy-opt");
	const rackLegacy = readDiskTaskLedger(legacy.paths.root);
	expect(rackLegacy.ok).toBe(true);
	const rackLegacyRow = rackLegacy.ok ? rackLegacy.tasks[0] : undefined;
	for (const key of optionalKeys) {
		expect(Object.hasOwn(hostLegacy ?? {}, key), `host legacy must drop malformed ${key}`).toBe(false);
		expect(Object.hasOwn(rackLegacyRow ?? {}, key), `rack legacy must drop malformed ${key}`).toBe(false);
	}

	// readTasks/updateTasks must not throw on the malformed optional fields after the fix.
	expect(() => readTasks(v2.paths)).not.toThrow();
	expect(() => updateTasks(v2.paths, (tasks) => tasks)).not.toThrow();
});

it("legacy assigned-tasks sanitizes non-string notes items and malformed reviewVerdict fields before redaction on write", () => {
	const { paths } = freshProject("legacy-notes-verdict-redact");
	writeFileSync(
		paths.assignedTasks,
		JSON.stringify({
			version: 1,
			tasks: [
				{
					taskId: "t-leg-1",
					target: "w1",
					state: "active",
					text: "legacy body",
					notes: [123, null, "   ", "keep this note"],
					reviewVerdict: {
						status: "reviewed",
						reviewer: "r1",
						reviewTaskId: "t-r1",
						at: 1_700_000_000_000,
						summary: 456,
						reportPath: 789,
					},
				},
			],
		}),
		"utf8",
	);
	expect(() => updateTasks(paths, (tasks) => tasks)).not.toThrow();
	const migrated = readTaskLedger(paths).get("t-leg-1");
	expect(migrated?.notes).toEqual(["keep this note"]);
	expect(migrated?.reviewVerdict).toMatchObject({
		status: "reviewed",
		reviewer: "r1",
		reviewTaskId: "t-r1",
	});
	expect(migrated?.reviewVerdict?.summary).toBeUndefined();
	expect(migrated?.reviewVerdict?.reportPath).toBeUndefined();
});
