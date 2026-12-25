import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { taskBodyFile } from "../../src/project/paths.ts";
import { readDiskTaskLedger } from "../../src/rack/member-tasks.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { formatTaskBrief } from "../../src/workflow/brief.ts";
import { handoverFile, readHandover } from "../../src/workflow/handover.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTasks, updateTasks } from "../../src/workflow/task-journal.ts";
import { readLegacyAssigned, readTaskLedger, readTaskLedgerState, redactTaskText, TaskLedgerCorruptError, type UnifiedTaskRecord, writeTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import { buildTeam, ledgerRecord, memberOf, runtimeInternals, snapshotV1Ledger, stubPool } from "./_ledger-fixture.ts";

describe("task-ledger-assigner-department-normalization", () => {
	/**
	 * Regression test: a task ledger row whose `assignerDepartment` carries surrounding blanks (e.g. " Research ") used to be
	 * loaded verbatim, so the demoted-manager routing guard (`departmentBy(team, ledgerTask.assignerDepartment)`) missed the
	 * department and subordinate reports went to the demoted lead (or landed under a padded handover key). The ledger parse
	 * boundary trims it while preserving absent/empty-string semantics, including the v1 snapshot migration path.
	 */

	it("ledger parse trims assignerDepartment while preserving undefined and empty-string semantics", () => {
		const { paths } = freshProject("ledger-assigner-dept-parse");
		writeFileSync(
			paths.tasks,
			JSON.stringify({
				version: 2,
				tasks: [
					ledgerRecord(paths, "t-padded", { assignerDepartment: " Research " }),
					ledgerRecord(paths, "t-empty", { assignerDepartment: "" }),
					ledgerRecord(paths, "t-missing"),
				],
			}),
		);
		const parsed = readTaskLedgerState(paths).tasks;
		expect(parsed.get("t-padded")?.assignerDepartment, "padded department must normalize to the canonical name").toBe("Research");
		expect(parsed.get("t-empty")?.assignerDepartment, "explicit empty string stays empty").toBe("");
		expect(Object.hasOwn(parsed.get("t-empty") ?? {}, "assignerDepartment"), "explicit empty string stays present").toBe(true);
		expect(parsed.get("t-missing")?.assignerDepartment, "missing department stays undefined").toBeUndefined();
		expect(Object.hasOwn(parsed.get("t-missing") ?? {}, "assignerDepartment"), "missing department stays absent").toBe(false);

		const legacyFixture = freshProject("ledger-assigner-dept-legacy");
		writeFileSync(
			legacyFixture.paths.assignedTasks,
			JSON.stringify({
				version: 1,
				tasks: [
					ledgerRecord(legacyFixture.paths, "t-legacy", {
						assigner: "lead",
						assignerLabel: "OldLead",
						assignerDepartment: " Research ",
					}),
				],
			}),
		);
		expect(
			readTaskLedger(legacyFixture.paths).get("t-legacy")?.assignerDepartment,
			"legacy assigned-tasks.json rows must normalize assignerDepartment as well",
		).toBe("Research");
	});

	it("whitespace assignerDepartment routes a report to the current Research manager instead of the demoted lead", async () => {
		const { dir, paths, team } = freshProject("ledger-assigner-dept-route");
		hireMembers(team, paths, [
			{ name: "lead", codename: "OldLead", role: "worker", department: "Research" },
			{ name: "newlead", codename: "NewLead", role: "manager", department: "Research" },
			{ name: "w1", codename: "Abe", role: "worker", department: "Research" },
		]);
		team.departments = [{ name: "Research", manager: "newlead", members: ["lead", "newlead", "w1"] }];
		saveTeam(paths, team);
		writeFileSync(
			paths.tasks,
			JSON.stringify({
				version: 2,
				tasks: [
					ledgerRecord(paths, "t-whitespace-dept", {
						target: "w1",
						assigner: "lead",
						assignerLabel: "OldLead",
						assignerDepartment: " Research ",
						state: "active",
						text: "fix the lab calibration",
					}),
				],
			}),
		);
		const inserts: { name: string; text: string }[] = [];
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		try {
			runtime.pool.say = async () => {};
			runtime.pool.setContext = async () => {};
			runtime.pool.insert = async (name, text) => {
				inserts.push({ name, text });
				return "";
			};
			expect(
				runtime.assignedTasks.get("t-whitespace-dept")?.assignerDepartment,
				"runtime ledger load must trim assignerDepartment",
			).toBe("Research");

			const sender = loadTeam(paths).members.w1!;
			runtimeInternals(runtime).delivery.deliverReport(sender, {
				kind: "report",
				generation: sender.generation ?? 1,
				reportKind: "done",
				escalate: false,
				taskId: "t-whitespace-dept",
				text: "calibration fixed",
			});
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(
				inserts.some((item) => item.name === "newlead" && item.text.includes("t-whitespace-dept")),
				`report must route to the current Research manager newlead: ${JSON.stringify(inserts)}`,
			).toBe(true);
			expect(
				!inserts.some((item) => item.name === "lead"),
				`demoted lead must not receive the report: ${JSON.stringify(inserts)}`,
			).toBe(true);
			expect(
				readTaskLedgerState(paths).tasks.get("t-whitespace-dept")?.assignerDepartment,
				"the persisted ledger row keeps the normalized department",
			).toBe("Research");
		} finally {
			runtime.stop();
		}
	});

	it("whitespace assignerDepartment lands a vacant-department report in the canonical handover key", async () => {
		const { dir, paths, team } = freshProject("ledger-assigner-dept-vacant");
		hireMembers(team, paths, [
			{ name: "lead", codename: "OldLead", role: "worker", department: "Research" },
			{ name: "w1", codename: "Abe", role: "worker", department: "Research" },
		]);
		team.departments = [{ name: "Research", manager: "", members: ["lead", "w1"] }];
		saveTeam(paths, team);
		writeFileSync(
			paths.tasks,
			JSON.stringify({
				version: 2,
				tasks: [
					ledgerRecord(paths, "t-vacant", {
						target: "w1",
						assigner: "lead",
						assignerLabel: "OldLead",
						assignerDepartment: " Research ",
						state: "active",
						text: "finish the calibration log",
					}),
				],
			}),
		);
		const inserts: { name: string; text: string }[] = [];
		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		try {
			runtime.pool.say = async () => {};
			runtime.pool.setContext = async () => {};
			runtime.pool.insert = async (name, text) => {
				inserts.push({ name, text });
				return "";
			};
			const sender = loadTeam(paths).members.w1!;
			runtimeInternals(runtime).delivery.deliverReport(sender, {
				kind: "report",
				generation: sender.generation ?? 1,
				reportKind: "done",
				escalate: false,
				taskId: "t-vacant",
				text: "calibration log finished",
			});
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(
				!inserts.some((item) => item.name === "lead"),
				`demoted lead must not receive the report: ${JSON.stringify(inserts)}`,
			).toBe(true);
			const rawBook = JSON.parse(readFileSync(handoverFile(paths), "utf8")) as { departments?: Record<string, { items?: Array<{ taskId?: string }> }> };
			expect(Object.keys(rawBook.departments ?? {}), "no handover entry may use the padded department key").not.toContain(" Research ");
			expect(
				readHandover(paths, "Research").some((item) => item.taskId === "t-vacant"),
				"vacant department report must land in the canonical Research handover book",
			).toBe(true);
		} finally {
			runtime.stop();
		}
	});

	it("v1 snapshot migration trims assignerDepartment", () => {
		const { paths } = freshProject("ledger-assigner-dept-v1");
		writeFileSync(
			paths.tasks,
			JSON.stringify({
				version: 1,
				tasks: [
					{
						taskId: "t-v1-padded",
						target: "w1",
						text: "legacy snapshot job",
						assigner: "lead",
						assignerDepartment: " Research ",
						sender: "OldLead",
						sessionId: "sess-legacy",
						generation: 1,
						acceptedAt: 1000,
					},
					{
						taskId: "t-v1-missing",
						target: "w1",
						text: "legacy snapshot without department",
						assigner: "boss",
						sender: "boss",
						sessionId: "sess-legacy",
						generation: 1,
						acceptedAt: 1000,
					},
				],
			}),
		);
		const migrated = readTaskLedgerState(paths).tasks;
		expect(migrated.get("t-v1-padded")?.assignerDepartment, "v1 snapshot migration must trim assignerDepartment").toBe("Research");
		expect(migrated.get("t-v1-missing")?.assignerDepartment, "a v1 row without the field stays undefined").toBeUndefined();
		expect(Object.hasOwn(migrated.get("t-v1-missing") ?? {}, "assignerDepartment")).toBe(false);
	});
});

describe("task-ledger-legacy-rack-validation", () => {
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
});

describe("task-ledger-name-normalization", () => {
	/**
	 * Regression test: persisted task-ledger member names carrying surrounding blanks used to be loaded verbatim.
	 * v2 `tasks.json` rows with padded `target`/`assigner` (and legacy `assigned-tasks.json` padded `assigner`) broke exact-match
	 * lookups (`assignedTasksOf("w1")` empty, `finishTask("lead")` refused), and a v1 snapshot with a padded `target` kept the raw
	 * name in `liftLegacyJournal`, making `reportFile` throw `InvalidNameError`. The read/lift boundaries now trim both fields.
	 */

	it("v2 ledger parse trims padded target and assigner while preserving empty-string semantics", () => {
		const { paths } = freshProject("ledger-name-parse");
		writeFileSync(
			paths.tasks,
			JSON.stringify({
				version: 2,
				tasks: [
					ledgerRecord(paths, "t-padded", { target: " w1 ", assigner: " lead ", assignerLabel: "Lead" }),
					ledgerRecord(paths, "t-empty-assigner", { target: "w2", assigner: "   " }),
				],
			}),
		);

		const parsed = readTaskLedgerState(paths).tasks;
		expect(parsed.get("t-padded")?.target, "padded target must normalize to the canonical member name").toBe("w1");
		expect(parsed.get("t-padded")?.assigner, "padded assigner must normalize to the canonical member name").toBe("lead");
		expect(parsed.get("t-empty-assigner")?.assigner, "whitespace-only assigner trims to an empty string").toBe("");
		expect(Object.hasOwn(parsed.get("t-empty-assigner") ?? {}, "assigner"), "explicit empty assigner stays present").toBe(true);

		const disk = readTaskLedger(paths);
		expect(disk.get("t-padded")?.target, "readTaskLedger must expose the normalized target").toBe("w1");
		expect(disk.get("t-padded")?.assigner, "readTaskLedger must expose the normalized assigner").toBe("lead");
	});

	it("runtime finds a padded-target task by canonical member and accepts finish by the padded assigner", async () => {
		const { dir, paths, team } = freshProject("ledger-name-runtime");
		hireMembers(team, paths, [
			{ name: "lead", codename: "Lead", role: "manager", department: "Research" },
			{ name: "w1", codename: "Abe", role: "worker", department: "Research" },
		]);
		team.departments = [{ name: "Research", manager: "lead", members: ["lead", "w1"] }];
		saveTeam(paths, team);
		writeFileSync(
			paths.tasks,
			JSON.stringify({
				version: 2,
				tasks: [
					ledgerRecord(paths, "t-runtime-padded", {
						target: " w1 ",
						assigner: " lead ",
						assignerLabel: "Lead",
						assignerDepartment: "Research",
						state: "active",
						text: "resolve the calibration drift",
					}),
				],
			}),
		);

		const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		stubPool(runtime);
		try {
			expect(
				runtime.assignedTasksOf("w1").map((row) => row.taskId),
				"assignedTasksOf must find a padded-target task under the canonical member name",
			).toContain("t-runtime-padded");
			expect(runtime.assignedTasksOf(" w1 "), "padded lookups must not match because the stored target is normalized").toEqual([]);

			const finished = await runtime.finishTask("lead", "t-runtime-padded", { outcome: "done" });
			expect(finished.ok, `finishTask by the padded assigner must be authorized after trim: ${finished.message}`).toBe(true);
			expect(readTaskLedgerState(paths).tasks.has("t-runtime-padded"), "the finished row must leave the ledger").toBe(false);
		} finally {
			runtime.stop();
		}
	});

	it("v1 snapshot migration trims a padded target and resolves the canonical member report path", () => {
		const fixture = freshProject("ledger-name-v1");
		buildTeam(fixture);
		writeFileSync(
			fixture.paths.tasks,
			snapshotV1Ledger([
				{
					taskId: "t-v1-padded",
					target: " w1 ",
					state: "active",
					text: "Legacy snapshot job with padded target",
					assigner: " m_fix ",
					sender: "Lao Zhou",
					sessionId: "sess-legacy",
					generation: 1,
					acceptedAt: 1000,
				},
			]),
			"utf8",
		);

		const faults: string[] = [];
		const disk = readTaskLedger(fixture.paths, { onSnapshotFault: (message) => faults.push(message) });
		const migrated = disk.get("t-v1-padded");
		expect(faults, `a padded v1 target must migrate without a snapshot fault: ${faults.join(" | ")}`).toEqual([]);
		expect(migrated?.target, "the lifted v1 row must carry the canonical target").toBe("w1");
		expect(migrated?.assigner, "the lifted v1 row must trim its assigner as well").toBe("m_fix");
		expect(migrated?.reportPath, "the report path must resolve under the canonical member directory").toBe(
			join(dirname(memberOf(fixture.team, "w1").sessionFile), "deliverables", "t-v1-padded.md"),
		);
	});

	it("legacy assigned-tasks.json trims padded target and assigner", () => {
		const { paths } = freshProject("ledger-name-legacy");
		writeFileSync(
			paths.assignedTasks,
			JSON.stringify({
				version: 1,
				tasks: [
					{
						taskId: "t-legacy-padded",
						target: " w1 ",
						assigner: " lead ",
						assignerLabel: "Lead",
						state: "active",
						text: "Legacy package job",
					},
				],
			}),
		);

		const legacy = readLegacyAssigned(paths);
		expect(legacy.status).toBe("parsed");
		if (legacy.status === "parsed") {
			expect(legacy.records[0]?.target, "legacy package target must be trimmed").toBe("w1");
			expect(legacy.records[0]?.assigner, "legacy package assigner must be trimmed").toBe("lead");
		}
		const merged = readTaskLedger(paths).get("t-legacy-padded");
		expect(merged?.target, "merged legacy row must carry the canonical target").toBe("w1");
		expect(merged?.assigner, "merged legacy row must carry the canonical assigner").toBe("lead");
	});
});

describe("task-ledger-redaction", () => {
	const SECRET = "8f3k2m9q";

	it("task-ledger-redaction: create/update redacts task contract secrets from tasks.json and oversized task bodies (boss root + member)", async () => {
		const fixture = freshProject("ledger-redaction");
		buildTeam(fixture);
		const rt = runtimeInternals(
			new StewardRuntime({
				cwd: fixture.dir,
				sessionId: "sess-ledger-redaction",
				deliverToBoss: () => {},
			}),
		);
		stubPool(rt);
		try {
			const root = await rt.createTask("boss", `GITHUB_TOKEN=${SECRET} xyz\n${"root body ".repeat(180)}`, "boss", undefined, {
				title: `Root GITHUB_TOKEN=${SECRET} leak`,
				context: `root context GITHUB_TOKEN=${SECRET} xyz`,
				verify: `GITHUB_TOKEN=${SECRET} pnpm check`,
				boundaries: [`never echo GITHUB_TOKEN=${SECRET}`, "keep paths"],
				files: ["src/token=root/file.ts"],
				writeScope: ["src/token=root/"],
			});
			const rootBodyPath = taskBodyFile(fixture.paths, root.taskId);
			expect(existsSync(rootBodyPath)).toBe(true);
			const rootLedgerRaw = readFileSync(fixture.paths.tasks, "utf8");
			const rootBody = readFileSync(rootBodyPath, "utf8");
			expect(rootLedgerRaw).not.toContain(SECRET);
			expect(rootBody).not.toContain(SECRET);
			expect(rootLedgerRaw).toContain("GITHUB_TOKEN=[REDACTED] xyz");
			expect(rootBody).toContain("GITHUB_TOKEN=[REDACTED] xyz");
			expect(rootBody).toContain("src/token=root/file.ts");
			expect(rootBody).toContain("src/token=root");
			const rootRecord = readTaskLedger(fixture.paths).get(root.taskId);
			expect(rootRecord?.title).toContain("Root GITHUB_TOKEN=[");
			expect(rootRecord?.title).not.toContain(SECRET);
			expect(rootRecord?.brief?.goal).toContain("GITHUB_TOKEN=[REDACTED] xyz");
			expect(rootRecord?.brief?.context).toContain("GITHUB_TOKEN=[REDACTED] xyz");
			expect(rootRecord?.brief?.verify).toContain("GITHUB_TOKEN=[REDACTED]");
			expect(rootRecord?.brief?.boundaries).toEqual(["never echo GITHUB_TOKEN=[REDACTED]", "keep paths"]);
			expect(rootRecord?.brief?.files).toEqual(["src/token=root/file.ts"]);
			expect(rootRecord?.brief?.writeScope?.join(" ")).toContain("src/token=root");

			const created = await rt.createTask("w1", `GITHUB_TOKEN=${SECRET} xyz\n${"member body ".repeat(140)}`, "boss", undefined, {
				title: `Member GITHUB_TOKEN=${SECRET} leak`,
				context: `member context GITHUB_TOKEN=${SECRET} xyz`,
				verify: `GITHUB_TOKEN=${SECRET} pnpm test`,
				boundaries: `member boundary GITHUB_TOKEN=${SECRET}`,
				files: ["src/token=member/file.ts"],
				writeScope: ["src/token=member/"],
			});
			const memberBodyPath = taskBodyFile(fixture.paths, created.taskId);
			expect(existsSync(memberBodyPath)).toBe(true);
			expect(readFileSync(fixture.paths.tasks, "utf8")).not.toContain(SECRET);
			expect(readFileSync(memberBodyPath, "utf8")).not.toContain(SECRET);

			const updated = await rt.updateTask("boss", created.taskId, {
				title: `Updated GITHUB_TOKEN=${SECRET} leak`,
				goal: `updated goal GITHUB_TOKEN=${SECRET} xyz`,
				context: `updated context GITHUB_TOKEN=${SECRET} xyz ${"more ".repeat(300)}`,
				verify: `GITHUB_TOKEN=${SECRET} pnpm test`,
				boundaries: [`updated boundary GITHUB_TOKEN=${SECRET}`],
				files: ["src/token=updated/file.ts"],
				writeScope: ["src/token=updated/"],
			});
			expect(updated.ok).toBe(true);
			const updatedBodyPath = taskBodyFile(fixture.paths, created.taskId);
			expect(existsSync(updatedBodyPath)).toBe(true);
			const updatedLedgerRaw = readFileSync(fixture.paths.tasks, "utf8");
			const updatedBody = readFileSync(updatedBodyPath, "utf8");
			expect(updatedLedgerRaw).not.toContain(SECRET);
			expect(updatedBody).not.toContain(SECRET);
			expect(updatedLedgerRaw).toContain("GITHUB_TOKEN=[REDACTED] xyz");
			expect(updatedBody).toContain("GITHUB_TOKEN=[REDACTED] xyz");
			expect(updatedBody).toContain("src/token=updated/file.ts");
			expect(updatedBody).toContain("src/token=updated");
			const updatedRecord = readTaskLedger(fixture.paths).get(created.taskId);
			expect(updatedRecord?.title).toContain("Updated GITHUB_TOKE");
			expect(updatedRecord?.title).not.toContain(SECRET);
			expect(updatedRecord?.brief?.goal).toContain("GITHUB_TOKEN=[REDACTED] xyz");
			expect(updatedRecord?.brief?.context).toContain("GITHUB_TOKEN=[REDACTED] xyz");
			expect(updatedRecord?.brief?.verify).toContain("GITHUB_TOKEN=[REDACTED]");
			expect(updatedRecord?.brief?.boundaries).toEqual(["updated boundary GITHUB_TOKEN=[REDACTED]"]);
			expect(updatedRecord?.brief?.files).toEqual(["src/token=updated/file.ts"]);
			expect(updatedRecord?.brief?.writeScope?.join(" ")).toContain("src/token=updated");
			expect(rt.pending.get(created.taskId)?.text ?? "").not.toContain(SECRET);
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	});

	it("task-ledger-redaction: writeTaskLedger fallback redacts free text and notes while preserving structural paths", () => {
		const fixture = freshProject("ledger-redaction-fallback");
		const record = {
			taskId: "t-redact-fallback",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			state: "active",
			text: `GITHUB_TOKEN=${SECRET} xyz`,
			title: `GITHUB_TOKEN=${SECRET} xyz`,
			brief: {
				goal: `GITHUB_TOKEN=${SECRET} xyz`,
				context: `context GITHUB_TOKEN=${SECRET} xyz`,
				verify: `GITHUB_TOKEN=${SECRET} pnpm test`,
				boundaries: [`GITHUB_TOKEN=${SECRET} xyz`],
				files: ["src/token=fallback/file.ts"],
				writeScope: ["src/token=fallback/"],
			},
			notes: [`note GITHUB_TOKEN=${SECRET} xyz`],
			taskFile: taskBodyFile(fixture.paths, "t-redact-fallback"),
			reportPath: `${fixture.dir}/t-redact-fallback.report.md`,
			createdAt: 1,
		} as unknown as UnifiedTaskRecord;
		writeTaskLedger(fixture.paths, new Map([[record.taskId, record]]));
		const raw = readFileSync(fixture.paths.tasks, "utf8");
		expect(raw).not.toContain(SECRET);
		expect(raw).toContain("GITHUB_TOKEN=[REDACTED] xyz");
		const stored = readTaskLedger(fixture.paths).get(record.taskId);
		expect(stored?.taskId).toBe("t-redact-fallback");
		expect(stored?.taskFile).toBe(taskBodyFile(fixture.paths, "t-redact-fallback"));
		expect(stored?.reportPath).toBe(`${fixture.dir}/t-redact-fallback.report.md`);
		expect(stored?.brief?.files).toEqual(["src/token=fallback/file.ts"]);
		expect(stored?.brief?.writeScope?.join(" ")).toContain("src/token=fallback");
		expect(stored?.notes).toEqual(["note GITHUB_TOKEN=[REDACTED] xyz"]);
	});

	it("task-ledger-redaction: files/writeScope line exemption never propagates to following goal lines", () => {
		const cases = [
			{
				goal: `- writeScope: entire repo\nrun: PASSWORD=${SECRET} ./deploy.sh`,
				redactedLine: "PASSWORD=[REDACTED] ./deploy.sh",
			},
			{
				goal: `- files: listed in the ticket\nexport GITHUB_TOKEN=${SECRET} -H 'Authorization: ${SECRET}'`,
				redactedLine: "GITHUB_TOKEN=[REDACTED] -H 'Authorization: [REDACTED]'",
			},
		];
		for (const { goal, redactedLine } of cases) {
			const formatted = formatTaskBrief(goal, {
				files: ["src/token=root/file.ts"],
				writeScope: ["src/token=root/"],
			});
			const redacted = redactTaskText(formatted);
			expect(redacted, `secret leaked for goal: ${goal}`).not.toContain(SECRET);
			expect(redacted).toContain(redactedLine);
			expect(redacted).toContain("- files: src/token=root/file.ts");
			expect(redacted).toContain("- writeScope: src/token=root/");
		}
	});

	it("task-ledger-redaction: forged files/writeScope lines stay redacted while trailing real contract paths remain", () => {
		const direct = redactTaskText(
			[
				`- files: PASSWORD=${SECRET}`,
				`- files: GITHUB_TOKEN=${SECRET}`,
				"- files: src/a.ts",
				"- writeScope: src/token=root/",
			].join("\n"),
		);
		expect(direct).not.toContain(SECRET);
		expect(direct).toContain("PASSWORD=[");
		expect(direct).toContain("GITHUB_TOKEN=[");
		expect(direct).toContain("- files: src/a.ts");
		expect(direct).toContain("- writeScope: src/token=root/");
	});

	it("task-ledger-redaction: formatTaskBrief goal lines cannot masquerade as trailing contract lines", () => {
		const cases = [
			{
				goal: `- files: PASSWORD=${SECRET}`,
				brief: { files: ["src/a.ts"] },
				kept: "- files: src/a.ts",
			},
			{
				goal: `- writeScope: API_KEY=${SECRET}`,
				brief: { writeScope: ["src/a.ts"] },
				kept: "- writeScope: src/a.ts",
			},
			{
				goal: `- files: GITHUB_TOKEN=${SECRET}`,
				brief: undefined,
				kept: undefined,
			},
			{
				goal: `intro\n- writeScope: API_KEY=${SECRET}\noutro`,
				brief: { files: ["src/a.ts"] },
				kept: "- files: src/a.ts",
			},
			{
				goal: `- files: PASSWORD=${SECRET}\n- files: src/a.ts`,
				brief: undefined,
				kept: "- files: src/a.ts",
			},
		];
		for (const { goal, brief, kept } of cases) {
			const redacted = redactTaskText(formatTaskBrief(goal, brief));
			const marker = goal.includes("PASSWORD=") ? "PASSWORD=[" : goal.includes("API_KEY=") ? "API_KEY=[" : "GITHUB_TOKEN=[";
			expect(redacted, `secret leaked for goal: ${goal}`).not.toContain(SECRET);
			expect(redacted).toContain(marker);
			if (kept) expect(redacted).toContain(kept);
		}
	});

	it("task-ledger-redaction: credential assignments with dotted or slash secret values are redacted in files/writeScope lines", () => {
		const secretValues = [
			"Abc.def/ghi*jkl",
			"pA3.x/y*z",
			"token.abc/def.ghi",
			"https://user:pass@host/x",
		];
		const lines = secretValues.flatMap((value) => [
			`- files: dir/API_KEY=${value}`,
			`- files: dir/PASSWORD=${value}`,
			`- writeScope: dir/PASSWORD=${value}`,
		]);
		for (const line of lines) {
			const redacted = redactTaskText(line);
			expect(redacted, `credential assignment line leaked: ${line}`).not.toBe(line);
			expect(redacted).toContain("[");
			for (const value of secretValues) {
				expect(redacted, `secret value leaked from line ${line}: ${value}`).not.toContain(value);
			}
		}
		const redacted = redactTaskText(["- files: src/token=root/file.ts", "- writeScope: src/token=root/"].join("\n"));
		expect(redacted, "legitimate path assignments must stay readable").toContain("- files: src/token=root/file.ts");
		expect(redacted).toContain("- writeScope: src/token=root/");

		// writeTaskLedger must not persist these credential assignments raw in tasks.json.
		const fixture = freshProject("ledger-redaction-dotted-secret");
		const secret = secretValues[0]!;
		const record = {
			taskId: "t-redact-dotted",
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			state: "active",
			text: `- files: dir/API_KEY=${secret}\n- files: src/token=root/file.ts`,
			taskFile: taskBodyFile(fixture.paths, "t-redact-dotted"),
			reportPath: `${fixture.dir}/t-redact-dotted.report.md`,
			createdAt: 1,
		} as unknown as UnifiedTaskRecord;
		writeTaskLedger(fixture.paths, new Map([[record.taskId, record]]));
		const raw = readFileSync(fixture.paths.tasks, "utf8");
		expect(raw, "tasks.json must not contain the credential value").not.toContain(secret);
		expect(raw).toContain("- files: dir/API_KEY=[");
		expect(raw).toContain("- files: src/token=root/file.ts");
	});
});
