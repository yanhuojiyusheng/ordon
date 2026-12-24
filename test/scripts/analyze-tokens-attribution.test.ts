import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { classifyTriggerFromMessages } from "../../src/rack/trace-extract.ts";
import { INBOUND_TRIGGER_CASES } from "../helpers/inbound-trigger-cases.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const script = join(root, "scripts/analyze-tokens.mjs");

type Attributed = { name: string; codename: string; generation?: number };
type AttributedEdge = { from: string; to: string; kind: string; count: number };

/** One assistant turn: inbound user message followed by a single tool call with usage. */
function toolTurn(name: string, args: Record<string, unknown>): unknown[] {
	return [
		{
			type: "message",
			message: { role: "user", content: [{ type: "text", text: "[from boss]\nNew task t-1: run the requested work" }] },
		},
		{
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", name, arguments: args }],
				usage: { input: 100, output: 20, totalTokens: 120, cost: 0.01 },
			},
		},
	];
}

/** Real CLI run over fixtures with explicit session entries, returning the full parsed summary. */
function scanSummary(members: Record<string, unknown>, sessions: Record<string, unknown[]>) {
	const project = mkdtempSync(join(tmpdir(), "analyze-tokens-"));
	try {
		const teamDir = join(project, ".pi/steward/teams/t1");
		mkdirSync(join(teamDir, "members"), { recursive: true });
		writeFileSync(join(teamDir, "team.json"), JSON.stringify({ members }));
		for (const [dir, entries] of Object.entries(sessions)) {
			const memberDir = join(teamDir, "members", dir);
			mkdirSync(memberDir, { recursive: true });
			writeFileSync(join(memberDir, "session.jsonl"), `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
		}
		const out = execFileSync(
			"node",
			[script, "--cwd", project, "--team", "t1", "--sessions", join(teamDir, "members"), "--json"],
			{ cwd: root, encoding: "utf8" },
		);
		return JSON.parse(out).summary as {
			byEdge: AttributedEdge[];
			byTrigger: Array<{ triggerKey: string; turns: number }>;
		};
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
}

/** Real CLI run over fixtures with explicit session entries, returning the summary's edge attribution. */
function scanEdges(members: Record<string, unknown>, sessions: Record<string, unknown[]>): AttributedEdge[] {
	return scanSummary(members, sessions).byEdge;
}

/** Real CLI run: one fixture project with `team.json` plus one `members/<dir>/session.jsonl` per directory. */
function scan(members: Record<string, unknown>, dirs: string[]): Attributed[] {
	const project = mkdtempSync(join(tmpdir(), "analyze-tokens-"));
	try {
		const teamDir = join(project, ".pi/steward/teams/t1");
		mkdirSync(join(teamDir, "members"), { recursive: true });
		writeFileSync(join(teamDir, "team.json"), JSON.stringify({ members }));
		for (const dir of dirs) {
			const memberDir = join(teamDir, "members", dir);
			mkdirSync(memberDir, { recursive: true });
			writeFileSync(
				join(memberDir, "session.jsonl"),
				`${JSON.stringify({ type: "message", message: { role: "assistant", usage: { input: 10, output: 5 } } })}\n`,
			);
		}
		const out = execFileSync(
			"node",
			[script, "--cwd", project, "--team", "t1", "--sessions", join(teamDir, "members"), "--json"],
			{ cwd: root, encoding: "utf8" },
		);
		const summary = JSON.parse(out).summary as { byAgent: Attributed[] };
		return summary.byAgent;
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
}

describe("analyze-tokens session attribution", () => {
	it("a current-layout directory wins over a legacy recorded sessionFile", () => {
		const byAgent = scan(
			{ "audit-member": { codename: "Quinn", sessionFile: "members/audit-member/session.jsonl" } },
			["Quinn-audit-member"],
		);
		expect(byAgent).toEqual([expect.objectContaining({ name: "audit-member", codename: "Quinn" })]);
	});

	it("a directory whose codename prefix belongs to someone else stays a separate member", () => {
		// `delta-alpha` must never be folded into roster member `alpha` just because the suffix matches.
		const byAgent = scan({ alpha: { codename: "alpha" } }, ["delta-alpha"]);
		expect(byAgent).toEqual([expect.objectContaining({ name: "delta-alpha", codename: "delta-alpha" })]);
		expect(byAgent.some((entry) => entry.name === "alpha")).toBe(false);
	});

	it("a retired generation-1 directory is not merged into the active generation-2 member", () => {
		// The gen-1 directory (`<codename>-<name>`) was retired; the active gen 2 lives in `<codename>-<name>-g2`.
		const byAgent = scan({ w1: { codename: "ming", generation: 2 } }, ["ming-w1", "ming-w1-g2"]);
		expect(byAgent).toHaveLength(2);
		expect(byAgent).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ name: "ming-w1", codename: "ming-w1" }),
				expect.objectContaining({ name: "w1", codename: "ming" }),
			]),
		);
	});

	it("sanitizes spaces and path separators in department and codename during fallback directory attribution", () => {
		const byAgent = scan(
			{
				"fix-one": {
					codename: "Ada / Core",
					role: "worker",
					department: "platform / core",
					sessionFile: "members/fix-one/session.jsonl",
				},
			},
			["platform-core-worker-Ada-Core-fix-one"],
		);
		expect(byAgent).toEqual([expect.objectContaining({ name: "fix-one", codename: "Ada / Core" })]);
	});

	it("attributes legacy sessions/<name>/<generation>.jsonl files when scanning from the team root", () => {
		// Regression: `--sessions <teamDir>` yields `sessions/lin/2.jsonl`, whose numeric stem used to be mistaken for
		// the member name (`2`) instead of the directory member `lin` (generation 2).
		const project = mkdtempSync(join(tmpdir(), "analyze-tokens-"));
		try {
			const teamDir = join(project, ".pi/steward/teams/t1");
			const legacyDir = join(teamDir, "sessions", "lin");
			mkdirSync(legacyDir, { recursive: true });
			writeFileSync(
				join(teamDir, "team.json"),
				JSON.stringify({ members: { lin: { codename: "Lin", role: "worker", generation: 2 } } }),
			);
			writeFileSync(
				join(legacyDir, "2.jsonl"),
				`${JSON.stringify({ type: "message", message: { role: "assistant", usage: { input: 10, output: 5 } } })}\n`,
			);
			const out = execFileSync(
				"node",
				[script, "--cwd", project, "--team", "t1", "--sessions", teamDir, "--json"],
				{ cwd: root, encoding: "utf8" },
			);
			const summary = JSON.parse(out).summary as { byAgent: Attributed[] };
			expect(summary.byAgent).toEqual([expect.objectContaining({ name: "lin", codename: "Lin", role: "worker" })]);
			expect(summary.byAgent.some((entry) => entry.name === "2")).toBe(false);
		} finally {
			rmSync(project, { recursive: true, force: true });
		}
	});
});

describe("analyze-tokens offline communication edge attribution", () => {
	it("attributes v3 create_wf({ target }) turns to a communication edge like the live trace does", () => {
		const byEdge = scanEdges(
			{ lead1: { codename: "Leah", role: "boss" } },
			{ "Leah-lead1": toolTurn("create_wf", { target: "w1", goal: "ship the fix" }) },
		);
		expect(byEdge).toEqual([expect.objectContaining({ from: "lead1", to: "w1", kind: "create_wf", count: 1 })]);
	});

	it("keeps v1 create_task target attribution working offline", () => {
		const byEdge = scanEdges(
			{ lead1: { codename: "Leah", role: "boss" } },
			{ "Leah-lead1": toolTurn("create_task", { target: "w1", goal: "ship the fix" }) },
		);
		expect(byEdge).toEqual([expect.objectContaining({ from: "lead1", to: "w1", kind: "create_task", count: 1 })]);
	});

	it("attributes worker deliver turns to the department edge offline", () => {
		const byEdge = scanEdges(
			{ w9: { codename: "Wren", role: "worker", department: "core" } },
			{ "core-worker-Wren-w9": toolTurn("deliver", { summary: "done" }) },
		);
		expect(byEdge).toEqual([expect.objectContaining({ from: "w9", to: "dept-up", kind: "deliver", count: 1 })]);
	});
});

/** One assistant turn preceded by an arbitrary inbound user message. */
function userTurn(text: string): unknown[] {
	return [
		{ type: "message", message: { role: "user", content: [{ type: "text", text }] } },
		{
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				usage: { input: 100, output: 20, totalTokens: 120, cost: 0.01 },
			},
		},
	];
}

describe("analyze-tokens offline trigger attribution", () => {
	it("classifies status-injection wakes as receipt:tail_alert like the live trace", () => {
		const summary = scanSummary(
			{ lead1: { codename: "Leah", role: "boss" } },
			{
				"Leah-lead1": [
					...userTurn("[Capacity] 3 slots free\n[READY] 2 tasks waiting"),
					...userTurn("[Tail-alert] queue drained"),
					...userTurn("[READY] one task ready\n[Tail-alert] wake up"),
					...userTurn("plain human question"),
				],
			},
		);
		expect(summary.byTrigger).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ triggerKey: "receipt:tail_alert", turns: 3 }),
				expect.objectContaining({ triggerKey: "user:user", turns: 1 }),
			]),
		);
		expect(summary.byTrigger).toHaveLength(2);
	});

	it("attributes runtime system wake heads to receipt:system instead of user input", () => {
		const summary = scanSummary(
			{ lead1: { codename: "Leah", role: "boss" } },
			{
				"Leah-lead1": [
					...userTurn("[steward wait wake] awaited event arrived (delivering 1 receipts including buffered updates):\n\n[deliver v1 from w1] done"),
					...userTurn("[steward WAIT OVER] The tasks or conversation partners you were waiting for are no longer in flight."),
					...userTurn("[steward DEADLOCK WARNING] Circular wait detected (boss → w1 → boss); all parties are waiting."),
					...userTurn("[steward] Task t-1 was settled by boss. No tasks remain; you may stay idle."),
				],
			},
		);
		expect(summary.byTrigger).toEqual([expect.objectContaining({ triggerKey: "receipt:system", turns: 4 })]);
	});

	it("classifies every runtime wake head exactly like the live trace extractor", () => {
		const liveCounts = new Map<string, number>();
		for (const item of INBOUND_TRIGGER_CASES) {
			const live = classifyTriggerFromMessages([{ role: "user", content: item.text }]);
			const liveKey = live.from ? `${live.kind}:${live.from}` : live.kind;
			expect(liveKey, `${item.label} live classification`).toBe(item.from ? `${item.kind}:${item.from}` : item.kind);
			liveCounts.set(liveKey, (liveCounts.get(liveKey) ?? 0) + 1);
		}
		const summary = scanSummary(
			{ lead1: { codename: "Leah", role: "boss" } },
			{ "Leah-lead1": INBOUND_TRIGGER_CASES.flatMap((item) => userTurn(item.text)) },
		);
		const offlineCounts = new Map(summary.byTrigger.map((entry) => [entry.triggerKey, entry.turns]));
		expect(Object.fromEntries(offlineCounts)).toEqual(Object.fromEntries(liveCounts));
	});
});
