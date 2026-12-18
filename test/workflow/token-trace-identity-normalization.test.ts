// Regression: token-trace identity fields persisted with padding in legacy logs must normalize on read and
// in aggregation, otherwise summarizeTokenTrace splits one agent into duplicate rows and
// aggregatePreCrashTraceUsage silently drops pre-crash usage.
import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { aggregatePreCrashTraceUsage } from "../../src/workflow/task-usage.js";
import {
	readTokenTrace,
	summarizeTokenTrace,
	type TokenTraceRecord,
} from "../../src/workflow/token-trace.js";
import { freshProject } from "../helpers/fixture.js";

const rawLine = (input: {
	ts: number;
	name: string;
	codename?: string;
	department?: string;
	role?: string;
	taskId?: string;
	total?: number;
	cost?: number;
	turnIndex?: number;
}): string =>
	JSON.stringify({
		version: 1,
		kind: "turn",
		ts: input.ts,
		agent: {
			name: input.name,
			codename: input.codename ?? input.name,
			role: input.role ?? "worker",
			department: input.department ?? "core",
			generation: 1,
		},
		...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
		turnIndex: input.turnIndex ?? 0,
		usage: {
			input: 10,
			cacheRead: 20,
			cacheWrite: 30,
			output: 40,
			total: input.total ?? 120,
			cost: input.cost ?? 0.1,
		},
	});

it("token trace identity: readTokenTrace trims padded agent fields and taskId, skips blank names, and falls back codename", () => {
	const { paths } = freshProject("token-trace-identity-read");
	writeFileSync(
		paths.tokenTrace,
		`${[
			rawLine({
				ts: 1,
				name: " boss ",
				codename: "  Boss Code  ",
				department: "  core  ",
				role: "boss",
				taskId: "  t-1  ",
			}),
			rawLine({
				ts: 2,
				name: "  w1  ",
				codename: "   ",
				department: "  ops  ",
				taskId: "   ",
			}),
			rawLine({ ts: 3, name: "   ", codename: "Ghost", taskId: "t-ghost" }),
			rawLine({ ts: 4, name: "", taskId: "t-empty" }),
		].join("\n")}\n`,
		"utf8",
	);

	const rows = readTokenTrace(paths);
	expect(rows.map((r) => r.ts), "blank agent names must be skipped").toEqual([1, 2]);
	expect(rows[0]).toMatchObject({
		agent: { name: "boss", codename: "Boss Code", role: "boss", department: "core" },
		taskId: "t-1",
	});
	expect(rows[1]).toMatchObject({
		agent: { name: "w1", codename: "w1", department: "ops" },
	});
	expect(rows[1]!.taskId, "whitespace-only taskId is dropped").toBeUndefined();
});

it("token trace identity: summarizeTokenTrace merges padded and clean rows into one agent row", () => {
	const { paths } = freshProject("token-trace-identity-summary");
	writeFileSync(
		paths.tokenTrace,
		`${[
			rawLine({
				ts: 1,
				name: " boss ",
				codename: "Boss",
				role: "boss",
				taskId: " t-1 ",
				total: 120,
				cost: 0.1,
				turnIndex: 0,
			}),
			rawLine({
				ts: 2,
				name: "boss",
				codename: "Boss",
				role: "boss",
				taskId: "t-1",
				total: 120,
				cost: 0.1,
				turnIndex: 1,
			}),
			rawLine({ ts: 3, name: " w1 ", taskId: " t-2 ", total: 50, cost: 0.05 }),
		].join("\n")}\n`,
		"utf8",
	);

	const summary = summarizeTokenTrace(readTokenTrace(paths));
	expect(summary.byAgent.map((a) => a.name).sort()).toEqual(["boss", "w1"]);
	const boss = summary.byAgent.find((a) => a.name === "boss");
	expect(boss?.turns, "padded row must not split into a duplicate agent row").toBe(2);
	expect(boss?.usage.total).toBe(240);
	const bossRole = summary.byRole.find((r) => r.role === "boss");
	expect(bossRole?.agents, "role agent count must not count the padded row twice").toBe(1);

	// Aggregation also normalizes raw records passed directly by callers.
	const base: TokenTraceRecord = {
		version: 1,
		kind: "turn",
		ts: 1,
		agent: { name: "boss", codename: "Boss", role: "boss", department: "core", generation: 1 },
		taskId: "t-1",
		turnIndex: 0,
		usage: { input: 10, cacheRead: 20, cacheWrite: 30, output: 40, total: 120, cost: 0.1 },
		trigger: { kind: "user" },
		action: { textChars: 0, thinkingChars: 0, toolCalls: [] },
		compression: { kind: "none" },
		durationMs: 0,
	};
	const direct = summarizeTokenTrace([
		{
			...base,
			agent: { ...base.agent, name: " boss ", codename: " Boss ", department: " core " },
			taskId: " t-1 ",
			turnIndex: 0,
		},
		{ ...base, turnIndex: 1 },
	]);
	expect(direct.byAgent, "raw padded records must merge into one agent row").toHaveLength(1);
	expect(direct.byAgent[0]!.name).toBe("boss");
	expect(direct.byAgent[0]!.codename).toBe("Boss");
	expect(direct.byAgent[0]!.turns).toBe(2);
});

it("token trace identity: aggregatePreCrashTraceUsage matches padded legacy records instead of dropping usage", () => {
	const { paths } = freshProject("token-trace-identity-aggregate");
	const base: TokenTraceRecord = {
		version: 1,
		kind: "turn",
		ts: 1_000,
		agent: { name: "boss", codename: "Boss", role: "boss", department: "core", generation: 1 },
		taskId: "t-1",
		turnIndex: 0,
		usage: { input: 10, cacheRead: 20, cacheWrite: 30, output: 40, total: 120, cost: 0.1 },
		trigger: { kind: "user" },
		action: { textChars: 0, thinkingChars: 0, toolCalls: [] },
		compression: { kind: "none" },
		durationMs: 10,
	};
	const paddedRecords: TokenTraceRecord[] = [
		{
			...base,
			ts: 1_000,
			agent: { ...base.agent, name: " boss ", codename: " Boss ", department: " core " },
			taskId: " t-1 ",
			turnIndex: 0,
		},
		{
			...base,
			ts: 2_000,
			agent: { ...base.agent },
			taskId: "t-1",
			turnIndex: 1,
		},
	];

	const fromRaw = aggregatePreCrashTraceUsage(paddedRecords, {
		member: " boss ",
		generation: 1,
		taskId: " t-1 ",
	});
	expect(fromRaw?.turns, "both padded and clean rows must count").toBe(2);
	expect(fromRaw?.usage.total).toBe(240);
	expect(fromRaw?.cost).toBeCloseTo(0.2, 6);

	// The persisted log path goes through normalizeRecord, so aggregation sees the same result.
	writeFileSync(
		paths.tokenTrace,
		`${[
			rawLine({ ts: 1_000, name: " boss ", codename: "Boss", role: "boss", taskId: " t-1 ", turnIndex: 0 }),
			rawLine({ ts: 2_000, name: "boss", codename: "Boss", role: "boss", taskId: "t-1", turnIndex: 1 }),
		].join("\n")}\n`,
		"utf8",
	);
	const fromRead = aggregatePreCrashTraceUsage(readTokenTrace(paths), {
		member: "boss",
		generation: 1,
		taskId: "t-1",
	});
	expect(fromRead?.turns).toBe(2);
	expect(fromRead?.usage.total).toBe(240);
});
