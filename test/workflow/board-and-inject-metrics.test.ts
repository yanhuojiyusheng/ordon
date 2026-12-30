import { expect, it } from "vitest";
import * as __load5 from "../../src/extension/retention.ts";
import { runOrdonCommand } from "../../src/index.ts";
import * as __load6 from "../../src/rack/member-cwd.ts";
import * as __load0 from "../../src/team/team.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import * as __load3 from "../../src/workflow/inject.ts";
import { buildOrdonState as buildOrdonStateImpl } from "../../src/workflow/inject.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import * as __load12 from "../../src/workflow/suspend.ts";
import * as __load7 from "../../src/extension/ordon.ts";
import * as __load10 from "../../src/workflow/metrics.ts";
import * as __load11 from "../../src/project/paths.ts";
import type { Team } from "../../src/team/types.ts";
import type { MemberTaskEntry, TaskLifecycleState } from "../../src/workflow/inject.ts";
import type { TaskMetricRecord } from "../../src/workflow/metrics.ts";
import { freshProject } from "../helpers/fixture.ts";
// The old script passed team/statuses as bare literals, so fields widened to string; this narrows them once on the test side.
const buildOrdonState = (input: Record<string, unknown>) =>
	buildOrdonStateImpl(input as unknown as Parameters<typeof buildOrdonStateImpl>[0]);
const buildMemberState = (input: Record<string, unknown>) =>
	__load3.buildMemberState(input as unknown as Parameters<typeof __load3.buildMemberState>[0]);
const __ctx = { DEFAULT_CONFIG, freshProject, OrdonRuntime, hireMembers, loadTeam, saveTeam, runOrdonCommand };

import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";

// ---- metrics / usage / board scope / injection cache (second half) ----

it("metrics: /ordon cost shows boss and member cache hit rates by default and stays E2E-regex compatible, while cost detail shows role and task breakdowns", async () => {
	const { OrdonRuntime, freshProject, hireMembers, loadTeam, runOrdonCommand, saveTeam } = __ctx;
	const { appendTaskMetric, extractSessionUsage } = __load10;
	const { dir, paths } = freshProject("cost-cmd");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Rusty", role: "worker", department: "docs", model: "stub/fast-worker" }]);
	team.members.w1!.usage = { input: 200, output: 100, cacheRead: 800, cacheWrite: 0, total: 1100 };
	team.members.w1!.cost = 0.015;
	saveTeam(paths, team);

	appendTaskMetric(paths, {
		version: 1,
		taskId: "t-cost-1",
		member: "w1",
		codename: "Rusty",
		role: "worker",
		department: "docs",
		status: "done",
		startedAt: 1000,
		finishedAt: 3500,
		durationMs: 2500,
		usage: { input: 200, output: 100, cacheRead: 800, cacheWrite: 0, total: 1100 },
		cost: 0.015,
		worktree: true,
		retries: 0,
		model: "stub/fast-worker",
	});

	const bossEntries = [
		{
			type: "message",
			message: {
				role: "assistant",
				usage: { input: 500, output: 200, cacheRead: 1500, cacheWrite: 0, totalTokens: 2200, cost: { total: 0.03 } },
			},
		},
	];
	const bossUsage = extractSessionUsage(bossEntries);
	expect(bossUsage && bossUsage.usage.total === 2200 && bossUsage.usage.cacheRead === 1500 && bossUsage.cost === 0.03, `boss session usage extraction failed: ${JSON.stringify(bossUsage)}`).toBeTruthy();

	const runtime = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	const notices: string[] = [];
	const deps = {
		runtime,
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: {
			cwd: dir,
			ui: { notify: (text: string) => notices.push(text), confirm: async () => true },
			sessionManager: { getEntries: () => bossEntries },
		},
		resetAll() {},
		reviewPendingHire: async () => {},
	};

	await runOrdonCommand("cost", deps);
	const baseOut = notices.at(-1) ?? "";
	// Keep compatibility with the e2e-tui.py regex `(\S+)\((\S+)\)\s+(\d+) tok`.
	expect(/Rusty\(w1\)\s+1100 tok/.test(baseOut), `the cost output must stay E2E-regex compatible: ${baseOut}`).toBeTruthy();
	expect(baseOut.includes("boss(front desk)") && baseOut.includes("cache 75%"), `must show boss usage and the cache hit rate: ${baseOut}`).toBeTruthy();
	expect(baseOut.includes("cache 80%") && baseOut.includes("Total") && baseOut.includes("Tasks:"), `must show member cache hit rates, the total and task stats: ${baseOut}`).toBeTruthy();

	await runOrdonCommand("cost detail", deps);
	const detailOut = notices.at(-1) ?? "";
	expect(detailOut.includes("By role:") && detailOut.includes("Recent tasks (showing ") && detailOut.includes("t-cost-1") && detailOut.includes("worktree"), `cost detail must show the role and task breakdowns: ${detailOut}`).toBeTruthy();
	runtime.stop();
});

it("metrics: the plain-text cost view still shows stats and breakdowns with only historical task metrics", async () => {
	const { renderCostReport } = __load10;
	const record: TaskMetricRecord = {
		version: 1,
		taskId: "t-orphan",
		member: "w9",
		codename: "Nine",
		role: "worker",
		department: "",
		status: "done",
		startedAt: 1000,
		finishedAt: 3000,
		durationMs: 2000,
		usage: { input: 100, output: 50, cacheRead: 200, cacheWrite: 0, total: 350 },
		cost: 0.01,
		worktree: false,
		retries: 0,
	};
	const base = renderCostReport({ members: [], metrics: [record] });
	expect(base.length === 1 && base[0]!.includes("Tasks:") && base[0]!.includes("1 total"), `task stats must still be printed without boss/member rows when historical metrics exist: ${JSON.stringify(base)}`).toBeTruthy();
	const detail = renderCostReport({ members: [], metrics: [record], detail: true });
	const detailText = detail.join("\n");
	expect(detail.length > 1 && detailText.includes("By role:"), `detail must print the role summary: ${detailText}`).toBeTruthy();
	expect(detailText.includes("Recent tasks (showing ") && detailText.includes("t-orphan") && detailText.includes("350 tok"), `detail must print the task breakdown and tokens: ${detailText}`).toBeTruthy();
});

it("metrics: with an explicit lang=\"zh\" the cost report copy stays byte-identical to the pre-migration Chinese (legacy compatibility surface)", async () => {
	const { renderCostReport } = __load10;
	const record: TaskMetricRecord = {
		version: 1,
		taskId: "t-zh",
		member: "w1",
		codename: "Rusty",
		role: "worker",
		department: "docs",
		status: "done",
		startedAt: 1000,
		finishedAt: 3000,
		durationMs: 2000,
		usage: { input: 100, output: 50, cacheRead: 200, cacheWrite: 0, total: 350 },
		cost: 0.01,
		worktree: false,
		retries: 0,
	};
	const zhDetail = renderCostReport({
		boss: { usage: { input: 500, output: 200, cacheRead: 1500, cacheWrite: 0, total: 2200 }, cost: 0.03 },
		members: [],
		metrics: [record],
		detail: true,
		lang: "zh",
	}).join("\n");
	expect(
		zhDetail.includes("boss(前台)") &&
			zhDetail.includes("合计") &&
			zhDetail.includes("任务统计") &&
			zhDetail.includes("共 1 项") &&
			zhDetail.includes("按角色汇总：") &&
			zhDetail.includes("最近任务（显示 ") &&
			zhDetail.includes("项（成功 1/失败 0）"),
		`with lang=zh the copy must keep the legacy Chinese byte-for-byte: ${zhDetail}`,
	).toBeTruthy();
	const zhBase = renderCostReport({
		boss: { usage: { input: 500, output: 200, cacheRead: 1500, cacheWrite: 0, total: 2200 }, cost: 0.03 },
		members: [],
		metrics: [record],
		lang: "zh",
	}).join("\n");
	expect(zhBase.includes("（/ordon cost detail 看角色分布与任务明细）"), `with lang=zh the non-detail hint must be preserved byte-for-byte: ${zhBase}`).toBeTruthy();
	const zhWithCancelled = renderCostReport({
		members: [],
		metrics: [record, { ...record, taskId: "t-zh-cancelled", status: "cancelled" }],
		detail: true,
		lang: "zh",
	}).join("\n");
	expect(
		zhWithCancelled.includes("取消 1") && zhWithCancelled.includes("/取消 1"),
		`with lang=zh cancelled task counts must be rendered explicitly: ${zhWithCancelled}`,
	).toBeTruthy();
});

it("metrics: the total includes historical task cost of members who left", async () => {
	const { renderCostReport } = __load10;
	const base: TaskMetricRecord = {
		version: 1,
		taskId: "t-base",
		member: "w1",
		codename: "Rusty",
		role: "worker",
		department: "docs",
		status: "done",
		startedAt: 1000,
		finishedAt: 3000,
		durationMs: 2000,
		usage: { input: 200, output: 100, cacheRead: 800, cacheWrite: 0, total: 1100 },
		cost: 0.015,
		worktree: false,
		retries: 0,
	};
	const departed: TaskMetricRecord = {
		...base,
		version: 1,
		taskId: "t-departed",
		member: "w9",
		codename: "Nine",
		department: "",
		usage: { input: 100, output: 50, cacheRead: 200, cacheWrite: 0, total: 350 },
		cost: 0.01,
	};
	const lines = renderCostReport({
		boss: { usage: { input: 500, output: 200, cacheRead: 1500, cacheWrite: 0, total: 2200 }, cost: 0.03 },
		members: [{
			who: "Rusty(w1)",
			name: "w1",
			role: "worker",
			tokens: 1100,
			cost: 0.015,
			usage: { input: 200, output: 100, cacheRead: 800, cacheWrite: 0, total: 1100 },
		}],
		metrics: [{ ...base, taskId: "t-current" }, departed],
		detail: true,
	});
	const total = lines.find((line) => line.includes("Total")) ?? "";
	expect(total.includes("3650 tok") && total.includes("$0.0550"), `the total must include a departed member's historical cost: ${JSON.stringify(lines)}`).toBeTruthy();
});

it("metrics: a single on-duty member without a boss still renders the Total row when departed members' usage is folded in", async () => {
	const { renderCostReport } = __load10;
	const base: TaskMetricRecord = {
		version: 1,
		taskId: "t-base",
		member: "w1",
		codename: "Rusty",
		role: "worker",
		department: "docs",
		status: "done",
		startedAt: 1000,
		finishedAt: 3000,
		durationMs: 2000,
		usage: { input: 200, output: 100, cacheRead: 800, cacheWrite: 0, total: 1100 },
		cost: 0.015,
		worktree: false,
		retries: 0,
	};
	const departed: TaskMetricRecord = {
		...base,
		taskId: "t-departed",
		member: "w9",
		codename: "Nine",
		department: "",
		usage: { input: 100, output: 50, cacheRead: 200, cacheWrite: 0, total: 350 },
		cost: 0.01,
	};
	const members = [{
		who: "Rusty(w1)",
		name: "w1",
		role: "worker" as const,
		cost: 0.015,
		tokens: 1100,
		usage: { input: 200, output: 100, cacheRead: 800, cacheWrite: 0, total: 1100 },
	}];
	const lines = renderCostReport({
		members,
		metrics: [{ ...base, taskId: "t-current" }, departed],
	});
	const total = lines.find((line) => line.includes("Total")) ?? "";
	expect(total.includes("1450 tok") && total.includes("$0.0250"), `a lone member row must not hide folded departed usage: ${JSON.stringify(lines)}`).toBeTruthy();

	// Explicit expectation: a lone member row with no boss and no departed metrics keeps the existing compact output (no Total row),
	// and its single row already carries the whole usage.
	const lone = renderCostReport({ members, metrics: [{ ...base, taskId: "t-current" }] });
	expect(lone.some((line) => line.includes("Total")), `a lone row without departed usage keeps the compact output: ${JSON.stringify(lone)}`).toBe(false);
	expect(lone[0]?.includes("1100 tok") && lone[0]?.includes("$0.0150"), `the lone row keeps its usage: ${JSON.stringify(lone)}`).toBeTruthy();
});

it("usage: alternating foreground sessions sync only their own deltas, and revisiting or reloading an old session never double-counts", async () => {
	const { OrdonRuntime, freshProject } = __ctx;
	const { readFileSync, writeFileSync, rmSync } = await import("node:fs");
	const { dir } = freshProject("boss-usage-alternate");
	const snapshot = (total: number) => ({
		usage: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
		cost: total / 10_000,
	});
	const a = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	const b = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });

	const firstA = a.syncBossUsage("sess-a", snapshot(100));
	expect(firstA?.usage.total === 100 && Math.abs(firstA.cost - 0.01) < 1e-9, `A must record 100 tok / $0.01 on the first sync: ${JSON.stringify(firstA)}`).toBeTruthy();
	const firstB = b.syncBossUsage("sess-b", snapshot(200));
	expect(firstB?.usage.total === 300 && Math.abs(firstB.cost - 0.03) < 1e-9, `B must accumulate to 300 tok / $0.03 on the first sync: ${JSON.stringify(firstB)}`).toBeTruthy();

	// Back to the already recorded A: only 25 tok / $0.0025 are added, instead of counting A's 125 in full again.
	const revisitA = a.syncBossUsage("sess-a", snapshot(125));
	expect(revisitA?.usage.total === 325 && Math.abs(revisitA.cost - 0.0325) < 1e-9, `revisiting an old session must only add the delta (expected 325 tok / $0.0325): ${JSON.stringify(revisitA)}`).toBeTruthy();
	// No repeated counting when the same session's totals did not grow.
	const sameA = a.syncBossUsage("sess-a", snapshot(125));
	expect(sameA?.usage.total === 325 && Math.abs(sameA.cost - 0.0325) < 1e-9, `an unchanged session must not be counted twice: ${JSON.stringify(sameA)}`).toBeTruthy();

	// After a reload (a new OrdonRuntime) revisiting a recorded session still adds only the delta.
	const reloaded = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {} });
	const reloadA = reloaded.syncBossUsage("sess-a", snapshot(125));
	expect(reloadA?.usage.total === 325 && Math.abs(reloadA.cost - 0.0325) < 1e-9, `revisiting A after a reload must not accumulate again: ${JSON.stringify(reloadA)}`).toBeTruthy();
	const growB = reloaded.syncBossUsage("sess-b", snapshot(260));
	expect(growB?.usage.total === 385 && Math.abs(growB.cost - 0.0385) < 1e-9, `B growing 60 after a reload must only add the delta (expected 385 tok / $0.0385): ${JSON.stringify(growB)}`).toBeTruthy();

	// Compatible with the old team.json: write a legacy-shaped fixture directly (no bossSessions, only the latest bossSession watermark).
	// The old implementation added sess-old's 150 in full again on return (275); the new one adds only 25.
	const legacyProject = freshProject("boss-usage-legacy");
	const legacyUsage = { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, total: 100 };
	writeFileSync(
		legacyProject.paths.team,
		JSON.stringify({
			version: 1,
			createdAt: new Date().toISOString(),
			root: legacyProject.dir,
			departments: [],
			members: {},
			bossUsage: legacyUsage,
			bossCost: 0.01,
			bossSession: { id: "sess-old", usage: legacyUsage, cost: 0.01 },
		}),
	);
	const legacyRuntime = new OrdonRuntime({ cwd: legacyProject.dir, deliverToBoss: () => {} });
	const oldSame = legacyRuntime.syncBossUsage("sess-old", snapshot(125));
	expect(oldSame?.usage.total === 125 && Math.abs(oldSame.cost - 0.0125) < 1e-9, `the same session on a legacy watermark only adds 25 (expected 125 tok / $0.0125): ${JSON.stringify(oldSame)}`).toBeTruthy();
	const oldOther = legacyRuntime.syncBossUsage("sess-new", snapshot(50));
	expect(oldOther?.usage.total === 175 && Math.abs(oldOther.cost - 0.0175) < 1e-9, `a new session on a legacy fixture counts in full (expected 175 tok / $0.0175): ${JSON.stringify(oldOther)}`).toBeTruthy();
	const oldBack = legacyRuntime.syncBossUsage("sess-old", snapshot(150));
	expect(oldBack?.usage.total === 200 && Math.abs(oldBack.cost - 0.02) < 1e-9, `revisiting sess-old in a legacy fixture only adds 25 (expected 200 tok / $0.02): ${JSON.stringify(oldBack)}`).toBeTruthy();
	const savedLegacy = JSON.parse(readFileSync(legacyProject.paths.team, "utf8"));
	expect(savedLegacy.bossSessions?.["sess-old"]?.usage.total === 150 && savedLegacy.bossSessions?.["sess-new"]?.usage.total === 50, `after upgrading a legacy fixture two session watermarks must be written: ${JSON.stringify(savedLegacy.bossSessions)}`).toBeTruthy();
	expect(savedLegacy.bossSession?.id === "sess-old" && savedLegacy.bossSession?.usage.total === 150, `the legacy bossSession field keeps the latest watermark so old versions read back faithfully: ${JSON.stringify(savedLegacy.bossSession)}`).toBeTruthy();

	a.stop();
	b.stop();
	reloaded.stop();
	legacyRuntime.stop();
	rmSync(legacyProject.dir, { recursive: true, force: true });
});

it("usage: the extension entry also splits usage by real session ID for an in-memory foreground with no session file", async () => {
	const { OrdonRuntime, freshProject } = __ctx;
	const { readFileSync, rmSync } = await import("node:fs");
	const install = (__load7).default;
	const { dir, paths } = freshProject("boss-usage-memory");
	const handlers = new Map();
	const pi = {
		on: (name: string, fn: unknown) => handlers.set(name, fn),
		registerCommand: (name: string, def: { handler: unknown }) => handlers.set(`cmd:${name}`, def.handler),
		registerTool: () => {},
		registerShortcut: () => {},
		appendEntry: () => {},
		sendUserMessage: () => true,
	};
	// The extension builds its internal runtime only on command/tool paths; patch start to capture the instance.
	const originalStart = OrdonRuntime.prototype.start;
	let started: OrdonRuntime | undefined;
	OrdonRuntime.prototype.start = function patched(...args) {
		started = this;
		return originalStart.apply(this, args);
	};
	const turnMessage = (total: number) => ({
		role: "assistant",
		content: [{ type: "text", text: "hi" }],
		usage: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: total, cost: { total: total / 10_000 } },
	});
	// In-memory session: has getSessionId, no session file.
	const ctxFor = (sessionId: string, total: number) => ({
		cwd: dir,
		hasUI: false,
		ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {}, theme: { fg: (_c: string, t: string) => t } },
		sessionManager: { getEntries: () => [{ type: "message", message: turnMessage(total) }], getSessionId: () => sessionId, getSessionFile: () => undefined },
	});
	const endTurn = async (sessionId: string, total: number) => {
		await handlers.get("message_end")({ message: turnMessage(total) }, ctxFor(sessionId, total));
	};
	try {
		install(pi as unknown as Parameters<typeof install>[0]);
		await handlers.get("session_start")({ reason: "startup" }, ctxFor("mem-a", 0));
		await handlers.get("cmd:ordon")("status", ctxFor("mem-a", 0));
		expect(started, "the extension-internal runtime must be reachable").toBeTruthy();
		await endTurn("mem-a", 100);
		await endTurn("mem-b", 200);
		await endTurn("mem-a", 125);
		await endTurn("mem-b", 260);
		const saved = JSON.parse(readFileSync(paths.team, "utf8"));
		expect(saved.bossUsage?.total === 385 && Math.abs((saved.bossCost ?? 0) - 0.0385) < 1e-9, `two interleaved in-memory sessions must accumulate to 385 tok / $0.0385: ${JSON.stringify({ usage: saved.bossUsage, cost: saved.bossCost })}`).toBeTruthy();
		expect(saved.bossSessions?.["mem-a"]?.usage.total === 125 && saved.bossSessions?.["mem-b"]?.usage.total === 260, `in-memory sessions must be split by their real IDs: ${JSON.stringify(saved.bossSessions)}`).toBeTruthy();
	} finally {
		OrdonRuntime.prototype.start = originalStart;
		started?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("usage: switching teams charges each team only for what the foreground session produced on it", async () => {
	const { OrdonRuntime, freshProject } = __ctx;
	const { readFileSync, rmSync, mkdirSync } = await import("node:fs");
	const { DatabaseSync } = await import("node:sqlite");
	const { join } = await import("node:path");
	const install = (__load7).default;
	const { dir, paths } = freshProject("boss-usage-team-switch");
	const handlers = new Map();
	const notices: string[] = [];
	const pi = {
		on: (name: string, fn: unknown) => handlers.set(name, fn),
		registerCommand: (name: string, def: { handler: unknown }) => handlers.set(`cmd:${name}`, def.handler),
		registerTool: () => {},
		registerShortcut: () => {},
		appendEntry: () => {},
		sendUserMessage: () => true,
	};
	const originalStart = OrdonRuntime.prototype.start;
	let activeRuntime: OrdonRuntime | undefined;
	OrdonRuntime.prototype.start = function patched(...args) {
		activeRuntime = this;
		return originalStart.apply(this, args);
	};
	const turnMessage = (total: number) => ({
		role: "assistant",
		content: [{ type: "text", text: "hi" }],
		usage: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: total, cost: { total: total / 10_000 } },
	});
	const ctxFor = (sessionId: string, total: number) => ({
		cwd: dir,
		hasUI: false,
		ui: { notify: (message: unknown) => { if (typeof message === "string") notices.push(message); }, setStatus: () => {}, setWidget: () => {}, theme: { fg: (_c: string, t: string) => t } },
		sessionManager: { getEntries: () => [{ type: "message", message: turnMessage(total) }], getSessionId: () => sessionId, getSessionFile: () => undefined },
	});
	const endTurn = async (sessionId: string, total: number) => {
		await handlers.get("message_end")({ message: turnMessage(total) }, ctxFor(sessionId, total));
	};
	const ordon = (args: string, sessionId: string, total: number) => handlers.get("cmd:ordon")(args, ctxFor(sessionId, total));
	const betaPaths = __load11.ordonPaths(dir, "beta");
	const readTeam = (teamPaths: ReturnType<typeof __load11.ordonPaths>) => JSON.parse(readFileSync(teamPaths.team, "utf8"));
	const totals = (team: { bossUsage?: { total?: number }; bossCost?: number }) => ({
		total: team.bossUsage?.total ?? 0,
		cost: team.bossCost ?? 0,
	});
	const expectTotals = (team: { bossUsage?: { total?: number }; bossCost?: number }, expected: { total: number; cost: number }, message: string) => {
		const actual = totals(team);
		expect(actual.total, message).toBe(expected.total);
		expect(Math.abs(actual.cost - expected.cost) < 1e-9, `${message}: ${JSON.stringify(actual)}`).toBe(true);
	};
	try {
		install(pi as unknown as Parameters<typeof install>[0]);
		await handlers.get("session_start")({ reason: "startup" }, ctxFor("mem-switch", 0));
		await ordon("status", "mem-switch", 0);
		await endTurn("mem-switch", 100);
		await ordon("team create beta", "mem-switch", 100);
		expectTotals(readTeam(betaPaths), { total: 0, cost: 0 }, "the incoming team must start at zero instead of re-booking the whole session");
		await endTurn("mem-switch", 150);
		expectTotals(readTeam(betaPaths), { total: 50, cost: 0.005 }, "beta must only be charged the 50 tokens produced on it");
		await endTurn("mem-switch", 170);
		expectTotals(readTeam(betaPaths), { total: 70, cost: 0.007 }, "a second billing sync on beta must add only the 20-token delta");
		await ordon("team use default", "mem-switch", 170);
		expectTotals(readTeam(paths), { total: 100, cost: 0.01 }, "switching back must not re-book beta's usage on default");
		await endTurn("mem-switch", 190);
		expectTotals(readTeam(paths), { total: 120, cost: 0.012 }, "default resumes from its own watermark plus the 20 new tokens");
		await endTurn("mem-switch", 200);
		expectTotals(readTeam(paths), { total: 130, cost: 0.013 }, "a second billing sync on default must add only the 10-token delta");
		await ordon("team use beta", "mem-switch", 200);
		expectTotals(readTeam(betaPaths), { total: 70, cost: 0.007 }, "switching back to beta keeps its earlier total");
		await endTurn("mem-switch", 230);
		expectTotals(readTeam(betaPaths), { total: 100, cost: 0.01 }, "beta books only the 30 tokens after its seeded baseline");
		expectTotals(readTeam(paths), { total: 130, cost: 0.013 }, "default keeps its own total after beta's turn");
		await ordon("team use default", "mem-switch", 230);
		expectTotals(readTeam(paths), { total: 130, cost: 0.013 }, "switching to default seeds its watermark without re-booking");
		// Hold beta's state lock while switching in: the busy lock must abort the switch instead of silently dropping the baseline.
		mkdirSync(betaPaths.locks, { recursive: true });
		const lockDb = new DatabaseSync(join(betaPaths.locks, "state.sqlite"));
		lockDb.exec("BEGIN EXCLUSIVE");
		try {
			notices.length = 0;
			await ordon("team use beta", "mem-switch", 230);
			expect(__load11.readActiveTeam(dir), "a busy lock must refuse the switch").toBe("default");
			expect(notices.join("\n"), "the refusal must explain the busy state lock").toMatch(/busy|状态锁繁忙/i);
			expectTotals(readTeam(paths), { total: 130, cost: 0.013 }, "the outgoing team keeps its settled total");
			expectTotals(readTeam(betaPaths), { total: 100, cost: 0.01 }, "the incoming team is untouched when the switch is refused");
		} finally {
			lockDb.exec("ROLLBACK");
			lockDb.close();
		}
		await ordon("team use beta", "mem-switch", 230);
		expect(__load11.readActiveTeam(dir), "retry after lock release succeeds").toBe("beta");
		await endTurn("mem-switch", 260);
		expectTotals(readTeam(betaPaths), { total: 130, cost: 0.013 }, "beta books only the 30 tokens after its seeded baseline");
		const defaultFinal = totals(readTeam(paths));
		const betaFinal = totals(readTeam(betaPaths));
		expectTotals(readTeam(paths), { total: 130, cost: 0.013 }, "default stays at its own total");
		expect(defaultFinal.total + betaFinal.total, "team totals must conserve the session's cumulative 260 tokens").toBe(260);
	} finally {
		OrdonRuntime.prototype.start = originalStart;
		activeRuntime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("usage: a busy state lock refuses a team switch before pausing a bg-only team", async () => {
	const { OrdonRuntime, freshProject } = __ctx;
	const { existsSync, mkdirSync, rmSync } = await import("node:fs");
	const { DatabaseSync } = await import("node:sqlite");
	const { join } = await import("node:path");
	const install = (__load7).default;
	const { dir, paths } = freshProject("boss-usage-bg-only-busy");
	const handlers = new Map();
	const notices: string[] = [];
	const pi = {
		on: (name: string, fn: unknown) => handlers.set(name, fn),
		registerCommand: (name: string, def: { handler: unknown }) => handlers.set(`cmd:${name}`, def.handler),
		registerTool: () => {},
		registerShortcut: () => {},
		appendEntry: () => {},
		sendUserMessage: () => true,
	};
	const originalStart = OrdonRuntime.prototype.start;
	let activeRuntime: OrdonRuntime | undefined;
	OrdonRuntime.prototype.start = function patched(...args) {
		activeRuntime = this;
		return originalStart.apply(this, args);
	};
	const turnMessage = (total: number) => ({
		role: "assistant",
		content: [{ type: "text", text: "hi" }],
		usage: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: total, cost: { total: total / 10_000 } },
	});
	const ctxFor = (sessionId: string, total: number) => ({
		cwd: dir,
		hasUI: false,
		ui: { notify: (message: unknown) => { if (typeof message === "string") notices.push(message); }, setStatus: () => {}, setWidget: () => {}, theme: { fg: (_c: string, t: string) => t } },
		sessionManager: { getEntries: () => [{ type: "message", message: turnMessage(total) }], getSessionId: () => sessionId, getSessionFile: () => undefined },
	});
	const ordon = (args: string, sessionId: string, total: number) => handlers.get("cmd:ordon")(args, ctxFor(sessionId, total));
	const betaPaths = __load11.createTeamDir(dir, "beta");
	let lockDb: InstanceType<typeof DatabaseSync> | undefined;
	try {
		install(pi as unknown as Parameters<typeof install>[0]);
		await handlers.get("session_start")({ reason: "startup" }, ctxFor("mem-bg", 0));
		await ordon("status", "mem-bg", 0);
		expect(activeRuntime, "the extension-internal runtime must be reachable").toBeTruthy();
		// Give the session a non-zero snapshot so the incoming-team baseline write actually touches its state lock.
		await handlers.get("message_end")({ message: turnMessage(100) }, ctxFor("mem-bg", 100));
		const bg = activeRuntime!.bgTasks.start({ owner: "boss", command: 'node -e "setTimeout(() => {}, 60000)"', dir, dirLabel: "root" });
		expect(bg.ok, bg.text).toBe(true);
		expect(activeRuntime!.bgTasks.hasRunning("boss"), "the bg task must be running before the switch").toBe(true);
		mkdirSync(betaPaths.locks, { recursive: true });
		lockDb = new DatabaseSync(join(betaPaths.locks, "state.sqlite"));
		lockDb.exec("BEGIN EXCLUSIVE");
		notices.length = 0;
		await ordon("team use beta", "mem-bg", 100);
		expect(__load11.readActiveTeam(dir), "a busy lock must refuse the switch").toBe("default");
		expect(notices.join("\n"), "the refusal must explain the busy state lock").toMatch(/busy|状态锁繁忙/i);
		expect(activeRuntime!.isPaused, "the original team must not be paused when the switch is refused").toBe(false);
		expect(existsSync(__load11.pauseStateFile(paths)), "no auto-pause state may be persisted on a refused switch").toBe(false);
		expect(activeRuntime!.bgTasks.hasRunning("boss"), "the original team's bg task must stay alive").toBe(true);
		const bgView = activeRuntime!.bgTasks.allTasks().find((task) => task.id === bg.task?.id);
		expect(bgView?.status, "the bg task must not be cancelled by a refused switch").toBe("running");
	} finally {
		try {
			lockDb?.exec("ROLLBACK");
		} catch {
			// The lock may already be rolled back.
		}
		lockDb?.close();
		activeRuntime?.bgTasks.cancelOwner("boss", "test cleanup");
		OrdonRuntime.prototype.start = originalStart;
		activeRuntime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("usage: a restarted session binding to a team switched by another session seeds that team instead of recounting the whole session", async () => {
	const { OrdonRuntime, freshProject } = __ctx;
	const { readFileSync, rmSync } = await import("node:fs");
	const install = (__load7).default;
	const { dir, paths } = freshProject("boss-usage-cross-session-switch");
	const betaPaths = __load11.createTeamDir(dir, "beta");
	const turnMessage = (total: number) => ({
		role: "assistant",
		content: [{ type: "text", text: "hi" }],
		usage: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: total, cost: { total: total / 10_000 } },
	});
	const ctxFor = (sessionId: string, total: number) => ({
		cwd: dir,
		hasUI: false,
		ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {}, theme: { fg: (_c: string, t: string) => t } },
		sessionManager: { getEntries: () => [{ type: "message", message: turnMessage(total) }], getSessionId: () => sessionId, getSessionFile: () => undefined },
	});
	const mount = () => {
		const handlers = new Map();
		const pi = {
			on: (name: string, fn: unknown) => handlers.set(name, fn),
			registerCommand: (name: string, def: { handler: unknown }) => handlers.set(`cmd:${name}`, def.handler),
			registerTool: () => {},
			registerShortcut: () => {},
			appendEntry: () => {},
			sendUserMessage: () => true,
		};
		install(pi as unknown as Parameters<typeof install>[0]);
		return {
			handlers,
			ordon: (args: string, sessionId: string, total: number) => handlers.get("cmd:ordon")(args, ctxFor(sessionId, total)),
		};
	};
	const originalStart = OrdonRuntime.prototype.start;
	const runtimes: OrdonRuntime[] = [];
	OrdonRuntime.prototype.start = function patched(...args) {
		runtimes.push(this);
		return originalStart.apply(this, args);
	};
	try {
		const first = mount();
		await first.handlers.get("session_start")({ reason: "startup" }, ctxFor("mem-cross", 0));
		await first.ordon("status", "mem-cross", 0);
		await first.handlers.get("message_end")({ message: turnMessage(100) }, ctxFor("mem-cross", 100));
		expect(JSON.parse(readFileSync(paths.team, "utf8")).bossUsage?.total, "the original team bills the first 100").toBe(100);
		await first.handlers.get("session_shutdown")({ reason: "exit" }, ctxFor("mem-cross", 100));
		// Another foreground session switches the shared active team while this session is closed.
		__load11.writeActiveTeam(dir, "beta");
		const second = mount();
		await second.handlers.get("session_start")({ reason: "startup" }, ctxFor("mem-cross", 100));
		await second.ordon("status", "mem-cross", 100);
		await second.handlers.get("message_end")({ message: turnMessage(130) }, ctxFor("mem-cross", 130));
		const betaTeam = JSON.parse(readFileSync(betaPaths.team, "utf8"));
		expect(
			betaTeam.bossUsage?.total,
			"the incoming team bills only growth after the session bound, not the whole session",
		).toBe(30);
		expect(JSON.parse(readFileSync(paths.team, "utf8")).bossUsage?.total, "the outgoing team keeps its earlier 100").toBe(100);
	} finally {
		OrdonRuntime.prototype.start = originalStart;
		for (const rt of runtimes) rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("usage: switching teams with no active runtime lets the incoming team count the full session", async () => {
	const { OrdonRuntime, freshProject } = __ctx;
	const { readFileSync, rmSync, writeFileSync } = await import("node:fs");
	const install = (__load7).default;
	const { dir, paths } = freshProject("boss-usage-no-runtime-switch");
	const handlers = new Map();
	const pi = {
		on: (name: string, fn: unknown) => handlers.set(name, fn),
		registerCommand: (name: string, def: { handler: unknown }) => handlers.set(`cmd:${name}`, def.handler),
		registerTool: () => {},
		registerShortcut: () => {},
		appendEntry: () => {},
		sendUserMessage: () => true,
	};
	const originalStart = OrdonRuntime.prototype.start;
	let activeRuntime: OrdonRuntime | undefined;
	OrdonRuntime.prototype.start = function patched(...args) {
		activeRuntime = this;
		return originalStart.apply(this, args);
	};
	const turnMessage = (total: number) => ({
		role: "assistant",
		content: [{ type: "text", text: "hi" }],
		usage: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: total, cost: { total: total / 10_000 } },
	});
	const ctxFor = (sessionId: string, total: number) => ({
		cwd: dir,
		hasUI: false,
		ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {}, theme: { fg: (_c: string, t: string) => t } },
		sessionManager: { getEntries: () => [{ type: "message", message: turnMessage(total) }], getSessionId: () => sessionId, getSessionFile: () => undefined },
	});
	const ordon = (args: string, sessionId: string, total: number) => handlers.get("cmd:ordon")(args, ctxFor(sessionId, total));
	const betaPaths = __load11.ordonPaths(dir, "beta");
	try {
		install(pi as unknown as Parameters<typeof install>[0]);
		await handlers.get("session_start")({ reason: "startup" }, ctxFor("mem-no-runtime", 0));
		await ordon("status", "mem-no-runtime", 0);
		await ordon("team create beta", "mem-no-runtime", 0);
		await ordon("team use default", "mem-no-runtime", 0);
		await handlers.get("session_shutdown")({ reason: "exit" }, ctxFor("mem-no-runtime", 0));
		// Corrupt the default team so the switch enters the recovery lane with no active runtime to settle or seed from.
		writeFileSync(paths.team, "{broken", "utf8");
		await ordon("team use beta", "mem-no-runtime", 0);
		expect(__load11.readActiveTeam(dir), "the recovery switch reaches the healthy target team").toBe("beta");
		await handlers.get("message_end")({ message: turnMessage(120) }, ctxFor("mem-no-runtime", 120));
		const betaTeam = JSON.parse(readFileSync(betaPaths.team, "utf8"));
		expect(
			betaTeam.bossUsage?.total,
			"with no outgoing runtime, no team booked the session yet, so the incoming team counts it in full",
		).toBe(120);
	} finally {
		OrdonRuntime.prototype.start = originalStart;
		activeRuntime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("usage: while the session ID is temporarily unavailable the same snapshot is not charged twice and no unattributed watermark is persisted", async () => {
	const { OrdonRuntime, freshProject } = __ctx;
	const { readFileSync, rmSync } = await import("node:fs");
	const install = (__load7).default;
	const { dir, paths } = freshProject("boss-usage-idless");
	const handlers = new Map();
	const pi = {
		on: (name: string, fn: unknown) => handlers.set(name, fn),
		registerCommand: (name: string, def: { handler: unknown }) => handlers.set(`cmd:${name}`, def.handler),
		registerTool: () => {},
		registerShortcut: () => {},
		appendEntry: () => {},
		sendUserMessage: () => true,
	};
	const originalStart = OrdonRuntime.prototype.start;
	let started: OrdonRuntime | undefined;
	OrdonRuntime.prototype.start = function patched(...args) {
		started = this;
		return originalStart.apply(this, args);
	};
	const turnMessage = (total: number) => ({
		role: "assistant",
		content: [{ type: "text", text: "hi" }],
		usage: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: total, cost: { total: total / 10_000 } },
	});
	// Simulated host: getSessionId throws the moment the session closes or switches, while entries stay.
	let entries = [{ type: "message", message: turnMessage(100) }];
	let sessionId: string | undefined = "live-a";
	const ctx = () => ({
		cwd: dir,
		hasUI: false,
		ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {}, theme: { fg: (_c: string, t: string) => t } },
		sessionManager: {
			getEntries: () => entries,
			getSessionId: () => {
				if (sessionId === undefined) throw new Error("session closed");
				return sessionId;
			},
			getSessionFile: () => undefined,
		},
	});
	const endTurn = async () => {
		await handlers.get("message_end")({ message: turnMessage(0) }, ctx());
	};
	const readSaved = () => JSON.parse(readFileSync(paths.team, "utf8"));
	try {
		install(pi as unknown as Parameters<typeof install>[0]);
		await handlers.get("session_start")({ reason: "startup" }, ctx());
		await handlers.get("cmd:ordon")("status", ctx());
		expect(started, "the extension-internal runtime must be reachable").toBeTruthy();
		await endTurn();
		expect(readSaved().bossUsage?.total, `the first turn with a real ID must record 100: ${JSON.stringify(readSaved().bossUsage)}`).toBe(100);

		// The same snapshot returns with the identity missing: the old implementation recorded another 100 (200 total) and wrote a __default__ watermark.
		sessionId = undefined;
		await endTurn();
		const savedIdless = readSaved();
		expect(savedIdless.bossUsage?.total, `the same snapshot without an ID must not be charged again: ${JSON.stringify(savedIdless.bossUsage)}`).toBe(100);
		expect(!savedIdless.bossSessions?.["__default__"], `no unattributed persistent watermark may be written: ${JSON.stringify(savedIdless.bossSessions)}`).toBeTruthy();

		// Identity still missing but the snapshot grew: keep the accumulated value and do not attribute this usage to any session.
		entries = [{ type: "message", message: turnMessage(140) }];
		await endTurn();
		expect(readSaved().bossUsage?.total, `growth without an ID must not be charged: ${JSON.stringify(readSaved().bossUsage)}`).toBe(100);

		// After the ID comes back, only one delta is added against the whole-snapshot old watermark.
		sessionId = "live-a";
		await endTurn();
		expect(readSaved().bossUsage?.total, `once the ID is back only the 40 delta is added (expected 140): ${JSON.stringify(readSaved().bossUsage)}`).toBe(140);
		await endTurn();
		expect(readSaved().bossUsage?.total, `re-syncing the same snapshot must not recount: ${JSON.stringify(readSaved().bossUsage)}`).toBe(140);
	} finally {
		OrdonRuntime.prototype.start = originalStart;
		started?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("usage: a status lock held by another Ordon process drops one round without inflating, and once released the delta is caught up without breaking the message callback", async () => {
	const { spawn } = await import("node:child_process");
	const { OrdonRuntime, freshProject } = __ctx;
	const { readFileSync, rmSync } = await import("node:fs");
	const { join } = await import("node:path");
	const install = (__load7).default;
	const { dir, paths } = freshProject("boss-usage-lock-busy");
	const handlers = new Map();
	const pi = {
		on: (name: string, fn: unknown) => handlers.set(name, fn),
		registerCommand: (name: string, def: { handler: unknown }) => handlers.set(`cmd:${name}`, def.handler),
		registerTool: () => {},
		registerShortcut: () => {},
		appendEntry: () => {},
		sendUserMessage: () => true,
	};
	const originalStart = OrdonRuntime.prototype.start;
	let started: OrdonRuntime | undefined;
	OrdonRuntime.prototype.start = function patched(...args) {
		started = this;
		return originalStart.apply(this, args);
	};
	const turnMessage = (total: number) => ({
		role: "assistant",
		content: [{ type: "text", text: "hi" }],
		usage: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: total, cost: { total: total / 10_000 } },
	});
	let entries: unknown[] = [];
	const sessionId = "sess-busy";
	const ctx = () => ({
		cwd: dir,
		hasUI: false,
		ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {}, theme: { fg: (_c: string, t: string) => t } },
		sessionManager: {
			getEntries: () => entries,
			getSessionId: () => sessionId,
			getSessionFile: () => undefined,
		},
	});
	const endTurn = async () => {
		await handlers.get("message_end")({ message: turnMessage(0) }, ctx());
	};
	const readSaved = () => JSON.parse(readFileSync(paths.team, "utf8"));
	// Another Ordon process holds state.sqlite with an exclusive SQLite lock (re-entering in the same process is never busy, so a real child process is required).
	const holderScript = [
		"(async () => {",
		'  const { DatabaseSync } = await import("node:sqlite");',
		'  const { mkdirSync } = await import("node:fs");',
		'  const { dirname } = await import("node:path");',
		"  mkdirSync(dirname(process.argv[1]), { recursive: true });",
		'  const db = new DatabaseSync(process.argv[1], { timeout: 0 });',
		'  db.exec("BEGIN EXCLUSIVE");',
		'  process.stdout.write("LOCKED\\n");',
		"  const keep = setInterval(() => {}, 1000);",
		"  const bye = () => { clearInterval(keep); try { db.close(); } catch {} process.exit(0); };",
		'  process.on("SIGTERM", bye);',
		'  process.on("SIGINT", bye);',
		"})();",
	].join("\n");
	const holder = spawn(process.execPath, ["-e", holderScript, join(paths.locks, "state.sqlite")], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	try {
		install(pi as unknown as Parameters<typeof install>[0]);
		await handlers.get("session_start")({ reason: "startup" }, ctx());
		await handlers.get("cmd:ordon")("status", ctx());
		expect(started, "the extension-internal runtime must be reachable").toBeTruthy();
		// Record 100 normally first.
		entries = [{ type: "message", message: turnMessage(100) }];
		await endTurn();
		expect(readSaved().bossUsage?.total, `record 100 first: ${JSON.stringify(readSaved().bossUsage)}`).toBe(100);

		await new Promise((resolve, reject) => {
			let out = "";
			const timer = setTimeout(() => reject(new Error("the lock-holding process is not ready")), 15_000);
			holder.stdout.on("data", (chunk) => {
				out += chunk;
				if (out.includes("LOCKED")) {
					clearTimeout(timer);
					resolve(undefined);
				}
			});
			holder.on("exit", () => {
				clearTimeout(timer);
				reject(new Error("the lock-holding process exited early"));
			});
		});

		// The lock is held by another process: message_end must not throw and must not record 125 as success.
		entries = [{ type: "message", message: turnMessage(125) }];
		await endTurn();
		expect(readSaved().bossUsage?.total, `a contended round must not inflate (expected 100): ${JSON.stringify(readSaved().bossUsage)}`).toBe(100);

		holder.kill("SIGTERM");
		await new Promise<void>((resolve) => (holder.exitCode !== null ? resolve() : holder.once("exit", () => resolve())));
		// After release the delta for this round is added against the old watermark, and syncing the same snapshot again does not double count.
		await endTurn();
		expect(readSaved().bossUsage?.total, `after release it must catch up to 125: ${JSON.stringify(readSaved().bossUsage)}`).toBe(125);
		await endTurn();
		expect(readSaved().bossUsage?.total, `the same snapshot must not be recounted: ${JSON.stringify(readSaved().bossUsage)}`).toBe(125);
	} finally {
		if (holder.exitCode === null) holder.kill("SIGKILL");
		OrdonRuntime.prototype.start = originalStart;
		started?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("metrics: summarizeTaskMetrics aggregates rework rounds per taskId, and tasks already reported(done) fall back to done", async () => {
	const { OrdonRuntime, freshProject, hireMembers, loadTeam, saveTeam } = __ctx;
	const { summarizeTaskMetrics } = __load10;
	const { rmSync } = await import("node:fs");

	// 1) The same taskId first failed then reworked to done: counts as 1 task, the final state comes from the latest round's done, and time/usage/cost/retries accumulate.
	const summary = summarizeTaskMetrics([
		{
			version: 1,
			taskId: "t-dup",
			member: "w1",
			codename: "Rusty",
			role: "worker",
			department: "core",
			status: "failed",
			startedAt: 1000,
			finishedAt: 3000,
			durationMs: 2000,
			usage: { input: 100, output: 50, cacheRead: 200, cacheWrite: 0, total: 350 },
			cost: 0.01,
			worktree: false,
			retries: 1,
		},
		{
			version: 1,
			taskId: "t-dup",
			member: "w1",
			codename: "Rusty",
			role: "worker",
			department: "core",
			status: "done",
			startedAt: 10_000,
			finishedAt: 13_000,
			durationMs: 3000,
			usage: { input: 200, output: 100, cacheRead: 300, cacheWrite: 0, total: 600 },
			cost: 0.02,
			worktree: false,
			retries: 0,
		},
	]);
	expect(summary.totalTasks === 1 && summary.doneTasks === 1 && summary.failedTasks === 0, `the same taskId must aggregate into one successful task: ${JSON.stringify(summary)}`).toBeTruthy();
	expect(summary.totalWorkMs === 5000 && summary.wallClockMs === 5000 && summary.totalRetries === 1, `duration and retries must accumulate: ${JSON.stringify(summary)}`).toBeTruthy();
	expect(summary.byRole[0]?.usage.total === 950 && Math.abs((summary.byRole[0]?.cost ?? 0) - 0.03) < 1e-6, `usage and cost must accumulate: ${JSON.stringify(summary.byRole)}`).toBeTruthy();

	// 2) The member submitted via report(done) and did not emit anything extra at the end of the turn (outcome.status = "unknown"): metrics.jsonl must still record done.
	const { dir, paths } = freshProject("metrics-reported-done");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "m1", codename: "Owen", role: "manager", department: "core" }]);
	saveTeam(paths, team);
	const runtime = new OrdonRuntime({ cwd: dir, sessionId: "sess-m-done", deliverToBoss: () => {} });
	runtime.pool.insert = async () => "";
	runtime.pool.say = async () => {};
	runtime.pool.runTask = async () => {
		runtime.pool.eventHandlers[0]!("m1", {
			kind: "report",
			generation: 1,
			escalate: false,
			taskId: "t-mgr-done",
			reportKind: "done",
			text: "summary done",
		});
		return { status: "unknown", text: "" };
	};
	try {
		runtime.start();
		await runtime.executeTask("t-mgr-done", "m1", "aggregate progress", `${paths.members}/m1/deliverables/t-mgr-done.md`);
		const rec = runtime.taskMetrics().find((m) => m.taskId === "t-mgr-done");
		expect(rec?.status, `a task submitted with report(done) must be counted as done in metrics.jsonl: ${JSON.stringify(rec)}`).toBe("done");
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("metrics: an early finishTask(done) backfills a done metric, a second finishTask does not double-count, and closing after failed corrects the summary", async () => {
	const { OrdonRuntime, freshProject, hireMembers, loadTeam, saveTeam } = __ctx;
	const { summarizeTaskMetrics } = __load10;
	const { rmSync } = await import("node:fs");

	const { dir, paths } = freshProject("metrics-finish-early");
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Owen", role: "manager", department: "core" },
		{ name: "w1", codename: "Rusty", role: "worker", department: "core" },
	]);
	saveTeam(paths, team);

	const runtime = new OrdonRuntime({ cwd: dir, sessionId: "sess-early-done", deliverToBoss: () => {} });
	runtime.pool.insert = async () => "";
	runtime.pool.say = async () => {};

	let releaseM1: ((value?: unknown) => void) | undefined;
	const m1Gate = new Promise((resolve) => {
		releaseM1 = resolve;
	});

	let mode = "early";
	runtime.pool.runTask = async (member) => {
		if (member === "m1" && mode === "early") {
			runtime.pool.eventHandlers[0]!("m1", {
				kind: "usage",
				generation: 1,
				usage: { input: 300, output: 120, cacheRead: 100, cacheWrite: 0, total: 520 },
				cost: 0.04,
			});
			await m1Gate;
			return { status: "done", text: "natural ending" };
		}
		if (member === "w1" && mode === "normal-done") {
			return { status: "done", text: "finished normally" };
		}
		if (member === "w1" && mode === "fail-then-finish") {
			runtime.pool.eventHandlers[0]!("w1", {
				kind: "usage",
				generation: 1,
				usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, total: 150 },
				cost: 0.03,
			});
			return { status: "failed", text: "", error: "temporary failure" };
		}
		return { status: "done", text: "ok" };
	};

	try {
		runtime.start();

		// Case 1: boss calls finishTask(done) early, before the long task's turn has exited.
		const task1 = await runtime.createTask("m1", "coordinate the design plan", "boss");
		// Wait until the task really enters runTask.
		await new Promise((r) => setTimeout(r, 20));
		const fin1 = await runtime.finishTask("boss", task1.taskId, { outcome: "done", summary: "early acceptance passed" });
		expect(fin1.ok, `an early close must succeed: ${fin1.message}`).toBeTruthy();
		releaseM1!();
		await new Promise((r) => setTimeout(r, 30));
		const m1Metrics = runtime.taskMetrics().filter((m) => m.taskId === task1.taskId);
		expect(m1Metrics.length === 1 && m1Metrics[0]?.status === "done", `an early close must backfill exactly one done metric, actual ${JSON.stringify(m1Metrics)}`).toBeTruthy();
		expect(m1Metrics[0]?.usage.total === 520 && Math.abs((m1Metrics[0]?.cost ?? 0) - 0.04) < 1e-6, `an early close must record the actual usage delta: ${JSON.stringify(m1Metrics[0])}`).toBeTruthy();

		// Case 2: a second finishTask after settleTaskOutcome already wrote done must not write a second entry.
		mode = "normal-done";
		const task2 = await runtime.createTask("w1", "fix the styles", "boss");
		await (runtime as unknown as { taskPromises: Map<string, Promise<unknown>> }).taskPromises.get(task2.taskId);
		const fin2 = await runtime.finishTask("boss", task2.taskId, { outcome: "done", summary: "acceptance" });
		expect(fin2.ok, "a normal close must succeed").toBeTruthy();
		const t2Metrics = runtime.taskMetrics().filter((m) => m.taskId === task2.taskId);
		expect(t2Metrics.length === 1 && t2Metrics[0]?.status === "done", `a second finishTask after a done record must not write the metric again: ${JSON.stringify(t2Metrics)}`).toBeTruthy();

		// Case 3: recorded as failed first, then the supervisor closes it with finishTask(done); a zero-usage done must be appended to fix the aggregates without double billing.
		mode = "fail-then-finish";
		const task3 = await runtime.createTask("w1", "add unit tests", "boss");
		await (runtime as unknown as { taskPromises: Map<string, Promise<unknown>> }).taskPromises.get(task3.taskId);
		const fin3 = await runtime.finishTask("boss", task3.taskId, { outcome: "done", summary: "confirmed satisfied another way" });
		expect(fin3.ok, "closing after failed must succeed").toBeTruthy();
		const t3Metrics = runtime.taskMetrics().filter((m) => m.taskId === task3.taskId);
		expect(t3Metrics.length === 2 && t3Metrics[0]?.status === "failed" && t3Metrics[1]?.status === "done" && t3Metrics[1]?.cost === 0, `finishTask(done) after failed must append a zero-cost done record: ${JSON.stringify(t3Metrics)}`).toBeTruthy();
		const t3Summary = summarizeTaskMetrics(t3Metrics);
		expect(t3Summary.totalTasks === 1 && t3Summary.doneTasks === 1 && t3Summary.failedTasks === 0, `the aggregate must be corrected to done: ${JSON.stringify(t3Summary)}`).toBeTruthy();
	} finally {
		await runtime.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("scoped-board: layered board reads/writes, scheme A injection (leaves get no superior outline; managers get two panes: superior 800 strong scope + own dept 400 lazyScope) and precise sync fan-out", async () => {
	const { departmentBoardFile } = __load11;
	const { loadTeam, saveTeam, hireMembers, readDepartmentBoard, writeDepartmentBoard, removeDepartmentBoard } = __load0;
	const { BOARD_MAX_CHARS, MANAGER_OWN_BOARD_MAX_CHARS } = __load3;

	expect(BOARD_MAX_CHARS, "the superior/main board truncation budget must be 800 chars").toBe(800);
	expect(MANAGER_OWN_BOARD_MAX_CHARS, "the manager self-view department board budget must be 400 chars").toBe(400);

	// 1) departmentBoardFile accepts non-ASCII names while blocking path traversal and collisions
	const { dir, paths } = freshProject("scoped-board");
	try {
		const zhFile = departmentBoardFile(paths, "研发部");
		expect(zhFile.endsWith("/boards/研发部.md") || zhFile.endsWith("\\boards\\研发部.md"), `non-ASCII department names must stay readable: ${zhFile}`).toBeTruthy();
		const evilFile = departmentBoardFile(paths, "../evil");
		expect(evilFile.startsWith(paths.boards) && !evilFile.includes("/../"), `illegal characters must be percent-escaped to prevent traversal: ${evilFile}`).toBeTruthy();
		expect(departmentBoardFile(paths, "a/b"), "distinct department names must not collide when encoded").not.toBe(departmentBoardFile(paths, "a_b"));

		// 2) Department-level read/write and cleanup
		expect(readDepartmentBoard(paths, "研发部"), "the department board must be empty before the first write").toBe("");
		writeDepartmentBoard(paths, "研发部", "## dev schedule\nfix module A first");
		expect(readDepartmentBoard(paths, "研发部").includes("fix module A first"), "the department board must be written atomically and readable").toBeTruthy();
		removeDepartmentBoard(paths, "研发部");
		expect(readDepartmentBoard(paths, "研发部"), "the department board must be empty after removal").toBe("");

		// 3) Runtime graded injection (Scheme A):
		// - Boss-direct leaf (d0): sees root board (800 chars, strong scope)
		// - L1 manager (m1): sees root board (800 chars, strong scope) + own dept board (400 chars, lazyScope)
		// - L1 ordinary worker (w1): sees ONLY own dept board (800 chars, strong scope; NO root board / NO outline)
		// - L2 manager (m2): sees L1 dept board (800 chars, strong scope) + own dept board (400 chars, lazyScope; NO root board)
		// - L2 ordinary worker (w2): sees ONLY L2 dept board (800 chars, strong scope; NO L1 board / NO root board)
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "d0", codename: "Dee", role: "worker", department: "" },
			{ name: "m1", codename: "Lin", role: "manager", department: "研发部" },
			{ name: "w1", codename: "Rusty", role: "worker", department: "研发部" },
			{ name: "m2", codename: "Ming", role: "manager", department: "前端组" },
			{ name: "w2", codename: "Quinn", role: "worker", department: "前端组" },
			{ name: "m_qa", codename: "Shen", role: "manager", department: "质量部" },
		]);
		team.departments = [
			{ name: "研发部", manager: "m1", members: ["m1", "w1"] },
			{ name: "前端组", parent: "研发部", manager: "m2", members: ["m2", "w2"] },
			{ name: "质量部", manager: "m_qa", members: ["m_qa"] },
		];
		saveTeam(paths, team);

		const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const synced: Array<{ name: string; ctx: unknown }> = [];
		rt.pool.setContext = async (name, ctx) => {
			synced.push({ name, ctx });
		};
		try {
			rt.writeBoard("# root goal\nroot body secret detail A\n## root red line\nnever push on your own");
			await new Promise((r) => setImmediate(r));
			// Root board changes sync ONLY Boss-direct reports (d0) and sitting L1 managers (m1, m_qa), NOT ordinary L1 workers (w1) or L2 (m2, w2)
			expect(synced.some((s) => s.name === "d0") && synced.some((s) => s.name === "m1") && synced.some((s) => s.name === "m_qa"), "a root board update must sync direct reports and sitting L1 managers").toBeTruthy();
			expect(!synced.some((s) => s.name === "w1" || s.name === "m2" || s.name === "w2"), `a root board update must not fan out to ordinary department members or L2: ${synced.map((s) => s.name)}`).toBeTruthy();

			// d0 (direct boss leaf) sees root board full text
			const d0Ctx = rt.memberContextOf("d0");
			expect(d0Ctx!.state.includes("root body secret detail A"), `direct reports must see the full root board: ${d0Ctx!.state}`).toBeTruthy();

			// m1 (L1 manager) sees root board full text in strong scope
			const m1BeforeRootEdit = rt.memberContextOf("m1");
			expect(m1BeforeRootEdit!.state.includes("Superior board (root board):") && m1BeforeRootEdit!.state.includes("root body secret detail A"), `L1 managers must see the full root board: ${m1BeforeRootEdit!.state}`).toBeTruthy();

			// w1 (L1 ordinary worker, own department board empty) sees NO [BOARD] and never falls back to root board
			const w1EmptyOwn = rt.memberContextOf("w1");
			expect(!w1EmptyOwn!.state.includes("[BOARD]") && !w1EmptyOwn!.state.includes("root goal") && !w1EmptyOwn!.state.includes("root body secret detail A"), `an L1 ordinary member must not see the superior board while its department board is empty: ${w1EmptyOwn!.state}`).toBeTruthy();

			// Editing root board body changes m1's lazyScope (preserving hot prefix cache), while w1 is completely unaffected
			rt.writeBoard("# root goal\nroot body now detail B\n## root red line\nstill never push on your own");
			const m1AfterRootEdit = rt.memberContextOf("m1");
			const w1AfterRootEdit = rt.memberContextOf("w1");
			expect(m1AfterRootEdit!.scope, "a root board edit must keep the L1 manager strong scope intact (cache preserved)").toBe(m1BeforeRootEdit!.scope);
			expect(m1AfterRootEdit!.lazyScope, "a root board edit must land in the L1 manager lazyScope").not.toBe(m1BeforeRootEdit!.lazyScope);
			expect(m1AfterRootEdit!.state.includes("root body now detail B"), `L1 managers must see the latest root board body: ${m1AfterRootEdit!.state}`).toBeTruthy();
			expect(w1AfterRootEdit!.scope === w1EmptyOwn!.scope && w1AfterRootEdit!.lazyScope === w1EmptyOwn!.lazyScope, "a root board change must not affect ordinary department members' cache").toBeTruthy();

			// Writing the L1 department board: syncs its members (m1, w1) and the direct sub-department sitting manager (m2), NOT the ordinary L2 worker (w2) or unrelated depts (m_qa, d0)
			synced.length = 0;
			const m2Before = rt.memberContextOf("m2");
			const w2Before = rt.memberContextOf("w2");
			rt.writeDepartmentBoard("研发部", "# 研发 mainline\n研发 detail body\n## interface contract\nstay compatible");
			await new Promise((r) => setImmediate(r));
			expect(synced.some((s) => s.name === "m1") && synced.some((s) => s.name === "w1") && synced.some((s) => s.name === "m2"), "a 研发部 board change must sync its members and the sitting manager of direct sub-departments").toBeTruthy();
			expect(!synced.some((s) => s.name === "w2" || s.name === "m_qa" || s.name === "d0"), `a 研发部 board change must not fan out to sub-department ordinary members or unrelated depts: ${synced.map((s) => s.name)}`).toBeTruthy();

			// m1 editing own board: m1's strong scope stays unchanged (only lazyScope changes), so m1's own cache survives; m1 sees BOTH superior board and own board
			const m1AfterOwnEdit = rt.memberContextOf("m1");
			expect(m1AfterOwnEdit!.scope, "a manager editing its own department board must not change its own strong scope").toBe(m1AfterRootEdit!.scope);
			expect(m1AfterOwnEdit!.lazyScope, "a manager editing its own department board must land in its own lazyScope").not.toBe(m1AfterRootEdit!.lazyScope);
			expect(m1AfterOwnEdit!.state.includes("Superior board (root board):") && m1AfterOwnEdit!.state.includes("This department board (研发部):") && m1AfterOwnEdit!.state.includes("研发 detail body"), `an L1 manager must see both the full superior board and its own department board: ${m1AfterOwnEdit!.state}`).toBeTruthy();

			// w1 (L1 ordinary worker): sees ONLY the L1 department board (no root board); updates lazyScope without piercing hot prefix cache
			const w1AfterDeptEdit = rt.memberContextOf("w1");
			expect(w1AfterDeptEdit!.scope, "a department board edit must keep ordinary member strong scope intact (cache preserved)").toBe(w1AfterRootEdit!.scope);
			expect(w1AfterDeptEdit!.lazyScope, "a department board change must land in that department's ordinary member lazyScope").not.toBe(w1AfterRootEdit!.lazyScope);
			expect(w1AfterDeptEdit!.state.includes("研发 detail body") && !w1AfterDeptEdit!.state.includes("root goal"), `an L1 ordinary member must see only its department board, never the root board: ${w1AfterDeptEdit!.state}`).toBeTruthy();

			// m2 (L2 sitting manager): sees the L1 department full text (lazyScope changes), never the root board; w2 (L2 ordinary worker) still sees nothing until the L2 sub-department board is written
			const m2AfterL1Edit = rt.memberContextOf("m2");
			expect(m2AfterL1Edit!.scope, "an L1 board edit must keep the L2 manager strong scope intact").toBe(m2Before!.scope);
			expect(m2AfterL1Edit!.lazyScope, "an L1 board change must land in the L2 manager lazyScope").not.toBe(m2Before!.lazyScope);
			expect(m2AfterL1Edit!.state.includes('Superior board (superior "研发部" board):') && m2AfterL1Edit!.state.includes("研发 detail body") && !m2AfterL1Edit!.state.includes("root goal"), `an L2 manager must see the L1 full text, not the root board: ${m2AfterL1Edit!.state}`).toBeTruthy();
			expect(!rt.memberContextOf("w2")!.state.includes("研发 detail body"), "an L2 ordinary member must not see the L1 board").toBeTruthy();

			// Writing the L2 sub-department board: w2 sees ONLY the L2 sub-department board (lazyScope changes); m2 keeps its strong scope and updates lazyScope
			rt.writeDepartmentBoard("前端组", "前端组 own-level body: build the status bar first");
			const m2AfterOwnEdit = rt.memberContextOf("m2");
			const w2After = rt.memberContextOf("w2");
			expect(m2AfterOwnEdit!.scope, "an L2 manager editing its own department board must not break its own strong scope").toBe(m2AfterL1Edit!.scope);
			expect(m2AfterOwnEdit!.lazyScope, "an L2 manager editing its own department board lands in lazyScope").not.toBe(m2AfterL1Edit!.lazyScope);
			expect(w2After!.state.includes("前端组 own-level body: build the status bar first") && !w2After!.state.includes("研发 detail body") && !w2After!.state.includes("root goal"), `an L2 ordinary member must see only its own-level board: ${w2After!.state}`).toBeTruthy();
			expect(w2After!.scope, "an ordinary member's strong scope stays intact when its own-level board is written").toBe(w2Before!.scope);
			expect(w2After!.lazyScope, "an ordinary member's lazyScope must change once its own-level board is written").not.toBe(w2Before!.lazyScope);

			// buildMemberState enforces leaf isolation even if a caller passes parentBoard for a non-manager worker
			const leafBuilt = buildMemberState({ member: team.members.w1!, team, statuses: [], board: "direct board", parentBoard: "superior board that must never show up", tasks: [] });
			expect(leafBuilt.state.includes("direct board") && !leafBuilt.state.includes("superior board that must never show up"), "an ordinary member must not render the superior board even when parentBoard is passed").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("unified status-block ordering: Boss and members share [TEAM] -> [BOARD] -> [NOTES] -> [TASKS] -> [PLAN], and [PLAN] never enters scope", () => {
	const team: Team = {
		version: 1,
		createdAt: "",
		root: "/tmp",
		departments: [{ name: "eng", manager: "m1", members: ["m1", "w1"] }],
		members: {
			m1: { name: "m1", codename: "Owen", role: "manager", department: "eng", hiredAt: "", sessionFile: "", generation: 1 },
			w1: { name: "w1", codename: "Rusty", role: "worker", department: "eng", hiredAt: "", sessionFile: "", generation: 1 },
		},
	};
	const activePlan = {
		note: "phase progress",
		steps: [
			{ title: "research", status: "done" as const },
			{ title: "implement", status: "in_progress" as const },
			{ title: "verify", status: "pending" as const },
		],
		updatedAt: 1,
		revision: 1,
	};

	const bossState = buildOrdonState({
		task: "unified ordering",
		team,
		statuses: [],
		board: "root board baseline",
		paused: true,
		bossTasks: [{ taskId: "t-root", assigner: "user", assignerLabel: "user", text: "restructure the board", state: "active", plan: activePlan }],
	});
	expect(bossState, "the Boss state block must be produced").toBeTruthy();
	const bText = bossState!.state;
	const bTeam = bText.indexOf("[TEAM]");
	const bBoard = bText.indexOf("[BOARD]");
	const bTasks = bText.indexOf("[TASKS");
	const bPlan = bText.indexOf("[PLAN]");
	const bNow = bText.indexOf("[NOW]");
	expect(bTeam >= 0 && bTeam < bBoard && bBoard < bTasks && bTasks < bPlan && bPlan < bNow, `Boss ordering must be [TEAM] -> [BOARD] -> [TASKS] -> [PLAN] -> [NOW]:\n${bText}`).toBeTruthy();

	const bossNoTask = buildOrdonState({
		task: "pending intake request",
		team,
		statuses: [],
		board: "root board baseline",
		paused: true,
		bossTasks: [],
	});
	const bgText = bossNoTask!.state;
	expect(bgText.indexOf("[TEAM]") < bgText.indexOf("[BOARD]") && bgText.indexOf("[BOARD]") < bgText.indexOf("[GOAL]") && bgText.indexOf("[GOAL]") < bgText.indexOf("[NOW]"), `without a root task the Boss ordering must be [TEAM] -> [BOARD] -> [GOAL] -> [NOW]:\n${bgText}`).toBeTruthy();

	const memberState = buildMemberState({
		member: team.members.m1!,
		team,
		statuses: [],
		parentBoard: "root board baseline",
		parentBoardLabel: "root board",
		board: "department board baseline",
		notes: "handover notes",
		facts: "- finished A",
		tasks: [{ taskId: "t-m1", assigner: "boss", assignerLabel: "boss", text: "lead the implementation", state: "active", plan: activePlan }],
	});
	const mText = memberState.state;
	const mTeam = mText.indexOf("[TEAM]");
	const mBoard = mText.indexOf("[BOARD]");
	const mNotes = mText.indexOf("[NOTES]");
	const mTasks = mText.indexOf("[TASKS");
	const mPlan = mText.indexOf("[PLAN]");
	expect(mText.includes("[FACTS]"), `retired [FACTS] must not render in member state:\n${mText}`).toBe(false);
	expect(
		mTeam >= 0 && mTeam < mBoard && mBoard < mNotes && mNotes < mTasks && mTasks < mPlan,
		`member ordering must be [TEAM] -> [BOARD] -> [NOTES] -> [TASKS] -> [PLAN]:\n${mText}`,
	).toBeTruthy();

	// Updating [PLAN] must not drift scope or lazyScope for Boss or Member
	const updatedPlan = { ...activePlan, steps: [{ title: "research", status: "done" as const }, { title: "implement", status: "done" as const }, { title: "verify", status: "in_progress" as const }], revision: 2 };
	const bossUpdated = buildOrdonState({
		task: "unified ordering",
		team,
		statuses: [],
		board: "root board baseline",
		paused: true,
		bossTasks: [{ taskId: "t-root", assigner: "user", assignerLabel: "user", text: "restructure the board", state: "active", plan: updatedPlan }],
	});
	expect(bossUpdated!.scope === bossState!.scope && bossUpdated!.lazyScope === bossState!.lazyScope, "a Boss [PLAN] update must not change scope/lazyScope").toBeTruthy();
	const memberUpdated = buildMemberState({
		member: team.members.m1!,
		team,
		statuses: [],
		parentBoard: "root board baseline",
		parentBoardLabel: "root board",
		board: "department board baseline",
		notes: "handover notes",
		facts: "- finished A",
		tasks: [{ taskId: "t-m1", assigner: "boss", assignerLabel: "boss", text: "lead the implementation", state: "active", plan: updatedPlan }],
	});
	expect(memberUpdated.scope === memberState.scope && memberUpdated.lazyScope === memberState.lazyScope, "a member [PLAN] update must not change scope/lazyScope").toBeTruthy();
});

it("department board dissolve and recall: a dissolve with members archives and is restored by a whole-department recall; dissolving an empty department cleans up too and leaves nothing for a later same-named department", async () => {
	const { loadTeam, saveTeam, hireMembers, readDepartmentBoard, writeDepartmentBoard } = __load0;
	const { saveDepartmentBoardSnapshot, takeDepartmentBoardSnapshot } = __load12;
	const { dir, paths } = freshProject("dept-board-dissolve-recall");
	try {
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Lin", role: "manager", department: "研发部" },
			{ name: "w1", codename: "Rusty", role: "worker", department: "研发部" },
		]);
		team.departments = [
			{ name: "研发部", manager: "m1", members: ["m1", "w1"] },
			{ name: "空部门", manager: "", members: [] },
		];
		saveTeam(paths, team);

		const rt = new OrdonRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.abort = async () => {};
		rt.pool.rebindRole = async () => true;
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		try {
			// 1) Dissolving an empty department must clean its board too, leaving nothing behind for a later same-named department
			writeDepartmentBoard(paths, "空部门", "# old empty-department board\nold content");
			const emptyRes = await rt.suspendDepartment("空部门");
			expect(emptyRes.ok, `dissolving an empty department must succeed: ${emptyRes.message}`).toBeTruthy();
			expect(readDepartmentBoard(paths, "空部门"), "the live board must be cleaned up after dissolving an empty department").toBe("");

			// 2) Dissolving a department with members: the board is archived and the active file cleared, and recalling the whole department restores it automatically with members seeing it immediately
			const boardText = "# dev schedule\nclose out the fractal board and nested worktrees first";
			writeDepartmentBoard(paths, "研发部", boardText);
			const dissolved = await rt.suspendDepartment("研发部", "temporary-leave test");
			expect(dissolved.ok && dissolved.archive, `dissolving 研发部 must succeed and produce an archive: ${dissolved.message}`).toBeTruthy();
			expect(readFileSync(String(dissolved.archive), "utf8").includes("close out the fractal board and nested worktrees first"), "the dissolve archive must contain the department board snapshot").toBeTruthy();
			expect(readDepartmentBoard(paths, "研发部"), "after a dissolve the live department board must be cleaned up, so a later same-named department does not inherit it by mistake").toBe("");

			const recalled = await rt.recall("研发部", { department: true });
			expect(recalled.ok, `a whole-department recall within the window must succeed: ${recalled.message}`).toBeTruthy();
			expect(readDepartmentBoard(paths, "研发部"), `a whole-department recall must restore the original department board, actual: ${readDepartmentBoard(paths, "研发部")}`).toBe(boardText);
			expect(rt.memberContextOf("w1")?.state.includes("close out the fractal board and nested worktrees first"), "after a recall the restored department board must be visible in the member context immediately").toBeTruthy();

			// 3) A stale snapshot must not be restored and should be cleaned up
			const now = Date.now();
			saveDepartmentBoardSnapshot(paths, "过期部", "old content", now - 1000);
			expect(takeDepartmentBoardSnapshot(paths, "过期部", now), "a board snapshot past its recall deadline must not be restored").toBe(undefined);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("suspend: a department-snapshot rename failure cleans only this run's tmp, keeping the old target and the original error", async () => {
	const { saveDepartmentBoardSnapshot, departmentBoardSnapshotFile } = __load12;
	const { dir, paths } = freshProject("suspend-snapshot-tmp");
	try {
		// Write a real file first to get its path, then replace the target with a directory: rename file->directory always fails, so the fault is reproducible.
		const file = saveDepartmentBoardSnapshot(paths, "qa", "old snapshot", 1000);
		expect(readFileSync(file, "utf8").includes("old snapshot"), "precondition: the snapshot must already be on disk").toBeTruthy();
		expect(file, "precondition: the on-disk path must be the registered archive path").toBe(departmentBoardSnapshotFile(paths, "qa"));
		rmSync(file);
		mkdirSync(file, { recursive: true });
		let failed;
		try {
			saveDepartmentBoardSnapshot(paths, "qa", "new snapshot", 2000);
		} catch (error) {
			failed = error;
		}
		expect(failed, "the write must fail when the target is occupied by a directory (the old code threw on rename but left tmp behind)").toBeTruthy();
		expect(statSync(file).isDirectory(), "a failed write must not touch the old target").toBeTruthy();
		expect(!readdirSync(paths.archive).some((name) => name.endsWith(".tmp")), `a failed rename must not leave tmp behind: ${JSON.stringify(readdirSync(paths.archive))}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("injection cache: body edits past the truncation line that do not change the block content must not drift scope/lazyScope (and waste the prefix cache)", async () => {
	buildMemberState
	// The injection block renders only the first N characters after truncation (board 600 / notes 800 / task body 1200). If the fingerprint used the untruncated text,
	// a change past the cut would make scope judge a "strongly consistent change" and LiveContext re-anchor at once, while not a single character of the block changed.
	const team: Team = {
		version: 1,
		createdAt: "",
		root: "/tmp",
		departments: [{ name: "fix", manager: "m1", members: ["w1"] }],
		members: {
			m1: { name: "m1", codename: "Owen", role: "manager", department: "fix", hiredAt: "", sessionFile: "", generation: 1 },
			w1: { name: "w1", codename: "Rusty", role: "worker", department: "fix", hiredAt: "", sessionFile: "", generation: 1 },
		},
	};
	const statuses = [{ name: "w1", state: "running", lastEventAt: 1, taskId: "t-sub" }];

	// Same total length, different content past the cut: neither the visible prefix nor the "N chars total" hint in the block changes.
	const withTail = (prefixLen: number, total: number, ch: string) => "a".repeat(prefixLen) + ch.repeat(total - prefixLen);
	const plain = (text: string, cut: number) => text.slice(0, cut);

	// 1) Boss [BOARD]: truncated at 800 characters.
	const boardA = withTail(800, 900, "b");
	const boardB = withTail(800, 900, "c");
	expect(plain(boardA, 800) === plain(boardB, 800) && boardA.length === boardB.length, "precondition: the blackboard visible prefix and total length must match").toBeTruthy();
	const bossA = buildOrdonState({ task: "patrol", team, statuses, board: boardA, bossTasks: [{ taskId: "t-root", assigner: "user", assignerLabel: "user", text: "patrol the whole repo", state: "active" }] });
	const bossB = buildOrdonState({ task: "patrol", team, statuses, board: boardB, bossTasks: [{ taskId: "t-root", assigner: "user", assignerLabel: "user", text: "patrol the whole repo", state: "active" }] });
	expect(bossA!.state, "precondition: the Boss block content must be byte-identical").toBe(bossB!.state);
	expect(bossA!.scope, "the Boss strongly-consistent scope must not change because of edits past the blackboard truncation line").toBe(bossB!.scope);
	expect(bossA!.lazyScope, `the Boss lazyScope must not change because of edits past the blackboard truncation line: ${bossA!.lazyScope} ≠ ${bossB!.lazyScope}`).toBe(bossB!.lazyScope);

	// 2) Leaf member [BOARD] / [NOTES] / Current body: truncated at 800 / 800 / 1200 characters.
	const memberInput = (over: { text?: string } & Record<string, unknown> = {}) => ({
		member: team.members.w1!,
		team,
		tasks: [{ taskId: "t-sub", assigner: "boss", assignerLabel: "boss", text: (over.text as string | undefined) ?? "change the interface", state: "active" }],
		...over,
	});
	const memberA = buildMemberState(memberInput({ board: boardA }));
	const memberB = buildMemberState(memberInput({ board: boardB }));
	expect(memberA.state, "precondition: the member block content must be byte-identical").toBe(memberB.state);
	expect(memberA.scope, "the member scope must not change because of edits past the blackboard truncation line").toBe(memberB.scope);
	expect(memberA.lazyScope, "the member lazyScope must not change because of edits past the blackboard truncation line").toBe(memberB.lazyScope);

	// 2b) Sitting manager dual [BOARD]: superior board truncated at 800 (strong scope), own department board truncated at 400 (lazyScope).
	const ownBoardA = withTail(400, 500, "x");
	const ownBoardB = withTail(400, 500, "y");
	const mgrBase = {
		member: team.members.m1!,
		team,
		statuses,
		tasks: [{ taskId: "t-mgr", assigner: "boss", assignerLabel: "boss", text: "coordinate", state: "active" as const }],
	};
	const mgrSupA = buildMemberState({ ...mgrBase, parentBoard: boardA, parentBoardLabel: "root board", board: ownBoardA });
	const mgrSupB = buildMemberState({ ...mgrBase, parentBoard: boardB, parentBoardLabel: "root board", board: ownBoardB });
	expect(mgrSupA.state, "precondition: both manager panes must keep byte-identical block content after edits past the truncation line").toBe(mgrSupB.state);
	expect(mgrSupA.scope, "edits past the 800-char superior-board truncation line must not drift the manager scope").toBe(mgrSupB.scope);
	expect(mgrSupA.lazyScope, "edits past the 400-char own-department-board truncation line must not drift lazyScope").toBe(mgrSupB.lazyScope);
	expect(mgrSupA.state.includes("900 chars total") && mgrSupA.state.includes("500 chars total"), `the two manager panes must report truncation at 800 / 400 chars respectively:\n${mgrSupA.state}`).toBeTruthy();

	const notesA = withTail(800, 900, "d");
	const notesB = withTail(800, 900, "e");
	const notesLeft = buildMemberState(memberInput({ notes: notesA }));
	const notesRight = buildMemberState(memberInput({ notes: notesB }));
	expect(notesLeft.state, "precondition: the member notes block content must be byte-identical").toBe(notesRight.state);
	expect(notesLeft.scope, "the member scope must not change because of edits past the notes truncation line").toBe(notesRight.scope);

	const textA = withTail(1200, 1300, "f");
	const textB = withTail(1200, 1300, "g");
	const taskLeft = buildMemberState(memberInput({ text: textA }));
	const taskRight = buildMemberState(memberInput({ text: textB }));
	expect(taskLeft.state, "precondition: the member task-body block content must be byte-identical").toBe(taskRight.state);
	expect(taskLeft.scope, "the member scope must not change because of edits past the task-body truncation line").toBe(taskRight.scope);
});

it("injection cache: the fingerprint only tracks fields actually rendered into the block (Boss [TASKS] 1200 / member Next 120 / omitted entries render nothing)", async () => {
	buildMemberState
	const team: Team = {
		version: 1,
		createdAt: "",
		root: "/tmp",
		departments: [{ name: "fix", manager: "m1", members: ["w1"] }],
		members: {
			m1: { name: "m1", codename: "Owen", role: "manager", department: "fix", hiredAt: "", sessionFile: "", generation: 1 },
			w1: { name: "w1", codename: "Rusty", role: "worker", department: "fix", hiredAt: "", sessionFile: "", generation: 1 },
		},
	};
	const statuses = [{ name: "w1", state: "running", lastEventAt: 1, taskId: "t-sub" }];
	// Equal-length replacement in the tail: the length and the visible prefix stay the same (nor does the "N chars total" in the truncation hint).
	const swapTail = (text: string, at: number, ch: string) => text.slice(0, at) + ch.repeat(text.length - at);

	// 1) Boss [TASKS]: the body renders at 1200, and an equal-length replacement starting at byte 1201 of a 1252-byte body leaves the block identical and lazyScope unchanged.
	const bossTasksTextA = "a".repeat(1200) + "bbb".repeat(17) + "z";
	const bossTasksTextB = swapTail(bossTasksTextA, 1200, "y");
	expect(bossTasksTextA.length === bossTasksTextB.length && bossTasksTextA.slice(0, 1200) === bossTasksTextB.slice(0, 1200), "precondition: the Boss task-body visible prefix and total length must match").toBeTruthy();
	const bossTask = (text: string): MemberTaskEntry => ({ taskId: "t-root", assigner: "user", assignerLabel: "user", text, state: "active" });
	const bossLeft = buildOrdonState({ task: "patrol", team, statuses, bossTasks: [bossTask(bossTasksTextA)] });
	const bossRight = buildOrdonState({ task: "patrol", team, statuses, bossTasks: [bossTask(bossTasksTextB)] });
	expect(bossLeft!.state, "precondition: the Boss [TASKS] block content must be byte-identical").toBe(bossRight!.state);
	expect(bossLeft!.lazyScope, `the Boss lazyScope must not change because of edits past the [TASKS] truncation line: ${bossLeft!.lazyScope} ≠ ${bossRight!.lazyScope}`).toBe(bossRight!.lazyScope);

	// 2) Member Next: only the title or the first 120 characters of the goal are rendered; an equal-length replacement starting at byte 150 of the queued body leaves the block identical and scope unchanged.
	const queuedA = "b".repeat(300);
	const queuedB = swapTail(queuedA, 150, "c");
	const memberInput = (tasks: MemberTaskEntry[]) => ({ member: team.members.w1!, team, tasks });
	const memberTask = (id: string, text: string, state: TaskLifecycleState): MemberTaskEntry => ({ taskId: id, assigner: "boss", assignerLabel: "boss", text, state });
	const nextLeft = buildMemberState(
		memberInput([memberTask("t-cur", "change the interface", "active"), memberTask("t-next", queuedA, "queued")]),
	);
	const nextRight = buildMemberState(
		memberInput([memberTask("t-cur", "change the interface", "active"), memberTask("t-next", queuedB, "queued")]),
	);
	expect(nextLeft.state, "precondition: the member Next line must be byte-identical").toBe(nextRight.state);
	expect(nextLeft.scope, `the member scope must not change because of Next body edits that are never rendered: ${nextLeft.scope} ≠ ${nextRight.scope}`).toBe(nextRight.scope);

	// 3) The omitted third entry: the block keeps only the "N other tasks omitted" count, so body/title changes must not drift.
	const omittedLeft = buildMemberState(
		memberInput([memberTask("t-cur", "change the interface", "active"), memberTask("t-next", "add tests", "queued"), memberTask("t-3rd", queuedA, "queued")]),
	);
	const omittedRight = buildMemberState(
		memberInput([memberTask("t-cur", "change the interface", "active"), memberTask("t-next", "add tests", "queued"), memberTask("t-3rd", queuedB, "queued")]),
	);
	expect(omittedLeft.state, "precondition: the omitted-entry line must be byte-identical").toBe(omittedRight.state);
	expect(omittedLeft.scope, `the member scope must not change because of the body of an omitted entry: ${omittedLeft.scope} ≠ ${omittedRight.scope}`).toBe(omittedRight.scope);
});

it("injection cache: Current only takes active tasks; queued-only renders Next, and mixed order holds active then queued", async () => {
	buildMemberState
	const team: Team = {
		version: 1,
		createdAt: "",
		root: "/tmp",
		departments: [{ name: "fix", manager: "m1", members: ["w1"] }],
		members: {
			m1: { name: "m1", codename: "Owen", role: "manager", department: "fix", hiredAt: "", sessionFile: "", generation: 1 },
			w1: { name: "w1", codename: "Rusty", role: "worker", department: "fix", hiredAt: "", sessionFile: "", generation: 1 },
		},
	};
	const statuses = [{ name: "w1", state: "running", lastEventAt: 1, taskId: "q1" }];
	const swapTail = (text: string, at: number, ch: string) => text.slice(0, at) + ch.repeat(text.length - at);
	const memberTask = (id: string, text: string, state: TaskLifecycleState, over: Record<string, unknown> = {}): MemberTaskEntry => ({ taskId: id, assigner: "boss", assignerLabel: "boss", text, state, ...over });
	const memberInput = (tasks: MemberTaskEntry[]) => ({ member: team.members.w1!, team, tasks });
	const bossTask = (id: string, text: string, state: TaskLifecycleState, over: Record<string, unknown> = {}): MemberTaskEntry => ({ taskId: id, assigner: "user", assignerLabel: "user", text, state, ...over });
	const bossTasks = (tasks: MemberTaskEntry[]) => buildOrdonState({ task: "patrol", team, statuses, bossTasks: tasks });

	// parentTaskId is rendered for Current only, not for Next: use it as the discriminator for "who occupies which slot".
	const long = "a".repeat(1300);

	// 1) Member queued-only [q1, q2]: no Current; Next=q1 (only the title or the first 120 goal chars are rendered), q2 is omitted entirely.
	const memberQueuedOnly = (mutate: (tasks: MemberTaskEntry[]) => void) => {
		const tasks = [memberTask("q1", long, "queued"), memberTask("q2", long, "queued")];
		mutate(tasks);
		return buildMemberState(memberInput(tasks));
	};
	const q1Parent = memberQueuedOnly((tasks) => {
		tasks[0]!.parentTaskId! = "t-parent-1";
	});
	expect(memberQueuedOnly(() => {}).scope, "in queued-only mode q1 is Next (summary only): parentTaskId is not rendered, so the scope must not drift").toBe(q1Parent.scope);
	const q2Parent = memberQueuedOnly((tasks) => {
		tasks[1]!.parentTaskId! = "t-parent-2";
	});
	expect(memberQueuedOnly(() => {}).scope, "in queued-only mode q2 is omitted: parentTaskId is not rendered, so the scope must not drift").toBe(q2Parent.scope);
	const q2Title = memberQueuedOnly((tasks) => {
		tasks[1]!.title! = "change the title";
	});
	expect(memberQueuedOnly(() => {}).scope, "q2 is omitted, so changing its title must not invalidate").toBe(q2Title.scope);
	const q1Title = memberQueuedOnly((tasks) => {
		tasks[0]!.title! = "change the title";
	});
	expect(memberQueuedOnly(() => {}).scope, "q1's title is rendered into Next, so changing it must invalidate").not.toBe(q1Title.scope);
	const q1Inner = memberQueuedOnly((tasks) => {
		tasks[0]!.text! = `z${long.slice(1)}`;
	});
	expect(memberQueuedOnly(() => {}).scope, "q1's first 120 goal characters are rendered into Next, so changing them inside the budget must invalidate").not.toBe(q1Inner.scope);
	const q1Tail = memberQueuedOnly((tasks) => {
		tasks[0]!.text! = swapTail(long, 1200, "z");
	});
	expect(memberQueuedOnly(() => {}).scope, "with q1 as Next only the first 120 characters render: edits past that budget must not drift").toBe(q1Tail.scope);

	// 2) Boss queued-only: same rule ([TASKS] and formatMemberTasks share the slots).
	const bossQueuedOnly = (mutate: (tasks: MemberTaskEntry[]) => void) => {
		const tasks = [bossTask("q1", long, "queued"), bossTask("q2", long, "queued")];
		mutate(tasks);
		return bossTasks(tasks);
	};
	expect(bossQueuedOnly(() => {})!.lazyScope!, "in Boss queued-only mode q1 is Next (summary only): parentTaskId must not enter lazyScope").toBe(bossQueuedOnly((tasks) => {
		tasks[0]!.parentTaskId! = "t-parent-1";
	})!.lazyScope!);
	expect(bossQueuedOnly(() => {})!.lazyScope!, "in Boss queued-only mode q2 is omitted: parentTaskId must not enter lazyScope").toBe(bossQueuedOnly((tasks) => {
		tasks[1]!.parentTaskId! = "t-parent-2";
	})!.lazyScope!);
	expect(bossQueuedOnly(() => {})!.lazyScope!, "in Boss queued-only mode q2 is omitted: title must not enter lazyScope").toBe(bossQueuedOnly((tasks) => {
		tasks[1]!.title! = "change the title";
	})!.lazyScope!);

	// 3) Mixed order [q0 queued, a1 active, a2 active, q3 queued]: all actives first, Current=a1, Next=a2, and q0/q3 leave only the omitted count.
	const mixed = (mutate: (tasks: MemberTaskEntry[]) => void) => {
		const tasks = [
			bossTask("q0", long, "queued"),
			bossTask("a1", long, "active"),
			bossTask("a2", "add tests", "active"),
			bossTask("q3", long, "queued"),
		];
		mutate(tasks);
		return bossTasks(tasks);
	};
	const mixedBase = mixed(() => {});
	expect(mixedBase!.lazyScope, "mixed order: active comes before queued, so a1 is Current").not.toBe(mixed((tasks: MemberTaskEntry[]) => {
		tasks[1]!.parentTaskId = "t-parent-a1";
	})!.lazyScope!);
	expect(mixedBase!.lazyScope, "mixed order: a2 is Next, parentTaskId is not rendered").toBe(mixed((tasks: MemberTaskEntry[]) => {
		tasks[2]!.parentTaskId = "t-parent-a2";
	})!.lazyScope!);
	expect(mixedBase!.lazyScope, "mixed order: q0/q3 are omitted, so neither body nor title enters lazyScope").toBe(mixed((tasks: MemberTaskEntry[]) => {
		tasks[0]!.text = swapTail(long, 10, "y");
		tasks[3]!.title = "change the title";
	})!.lazyScope!);
});

it("inject: queued-only tasks render as compact Next [queued] summaries, never as Current with the full contract or rework body", () => {
	buildMemberState
	const team: Team = {
		version: 1,
		createdAt: "",
		root: "/tmp",
		departments: [{ name: "fix", manager: "m1", members: ["w1"] }],
		members: {
			w1: { name: "w1", codename: "Rusty", role: "worker", department: "fix", hiredAt: "", sessionFile: "", generation: 1 },
		},
	};
	const memberTask = (id: string, text: string, state: TaskLifecycleState, over: Record<string, unknown> = {}): MemberTaskEntry => ({ taskId: id, assigner: "boss", assignerLabel: "boss", text, state, ...over });
	const memberState = (tasks: MemberTaskEntry[]) => buildMemberState({ member: team.members.w1!, team, tasks }).state;
	const queuedContract = `FULL-QUEUED-CONTRACT-MARKER ${'x'.repeat(200)}`;
	const queuedRework = "QUEUED-REWORK-MARKER should stay out of the block";

	// 1) queued-only [q1, q2]: no Current line; q1 is only a Next summary and q2 is omitted entirely.
	const queuedOnly = memberState([
		memberTask("q1", queuedContract, "queued", { title: "fix the queued render", lastReworkText: queuedRework, parentTaskId: "t-parent" }),
		memberTask("q2", "SECOND-QUEUED-CONTRACT should stay out of the block", "queued"),
	]);
	expect(queuedOnly.includes("Current:"), `queued-only mode must not render a Current line: ${queuedOnly}`).toBe(false);
	expect(queuedOnly.includes("Next: q1 [queued] from=boss · fix the queued render"), `q1 must be rendered as a compact Next summary: ${queuedOnly}`).toBe(true);
	expect(queuedOnly.includes("FULL-QUEUED-CONTRACT-MARKER"), "the queued full contract must not be rendered").toBe(false);
	expect(queuedOnly.includes("QUEUED-REWORK-MARKER"), "the queued rework body must not be rendered").toBe(false);
	expect(queuedOnly.includes("SECOND-QUEUED-CONTRACT"), "omitted queued tasks must not render their body").toBe(false);
	expect(queuedOnly.includes("1 other tasks omitted"), `the omitted queued task must still be counted: ${queuedOnly}`).toBe(true);

	// 2) mixed [active, queued]: Current keeps the full active contract/rework, queued stays a Next summary.
	const mixed = memberState([
		memberTask("a1", "ACTIVE-CONTRACT", "active", { lastReworkText: "ACTIVE-REWORK" }),
		memberTask("q1", queuedContract, "queued", { title: "up next", lastReworkText: queuedRework }),
	]);
	expect(mixed.includes("Current: a1 [active]") && mixed.includes("ACTIVE-CONTRACT") && mixed.includes("ACTIVE-REWORK"), `the active task must still render Current with full body and rework: ${mixed}`).toBe(true);
	expect(mixed.includes("Next: q1 [queued] from=boss · up next"), `the queued task must render as Next summary: ${mixed}`).toBe(true);
	expect(mixed.includes("FULL-QUEUED-CONTRACT-MARKER") || mixed.includes("QUEUED-REWORK-MARKER"), "the queued contract/rework must not leak next to an active Current").toBe(false);

	// 3) untitled queued task: Next uses only the first 120 characters of the goal.
	const untitled = memberState([memberTask("q-only", `${'g'.repeat(120)}TAIL-HIDDEN-${'h'.repeat(50)}`, "queued")]);
	expect(untitled.includes(`Next: q-only [queued] from=boss · ${'g'.repeat(119)}…`), `untitled Next must render the 120-char goal prefix: ${untitled}`).toBe(true);
	expect(untitled.includes("TAIL-HIDDEN"), "characters past the Next budget must not be rendered").toBe(false);
});

it("injection cache: the fingerprint aligns item by item with what is actually rendered (Next 120 / omitted entries / rework and GOAL/NOTES with no char-count hints)", async () => {
	buildMemberState
	const team: Team = {
		version: 1,
		createdAt: "",
		root: "/tmp",
		departments: [{ name: "fix", manager: "m1", members: ["w1"] }],
		members: {
			m1: { name: "m1", codename: "Owen", role: "manager", department: "fix", hiredAt: "", sessionFile: "", generation: 1 },
			w1: { name: "w1", codename: "Rusty", role: "worker", department: "fix", hiredAt: "", sessionFile: "", generation: 1 },
		},
	};
	const statuses = [{ name: "w1", state: "running", lastEventAt: 1, taskId: "t-cur" }];
	const swapTail = (text: string, at: number, ch: string) => text.slice(0, at) + ch.repeat(text.length - at);
	const samePrefix = (a: string, b: string, cut: number) => a.slice(0, cut) === b.slice(0, cut) && a.length === b.length;

	// 1) Boss Next: the first 120 characters of the goal are the whole visible content; an equal-length replacement starting at byte 150 leaves lazyScope unchanged.
	const bossNextA = "q".repeat(300);
	const bossNextB = swapTail(bossNextA, 150, "r");
	const bossTasks = (queuedText: string) => [
		{ taskId: "t-cur", assigner: "user", assignerLabel: "user", text: "patrol the whole repo", state: "active" },
		{ taskId: "t-next", assigner: "user", assignerLabel: "user", text: queuedText, state: "queued" },
	];
	const bossNextLeft = buildOrdonState({ task: "patrol", team, statuses, bossTasks: bossTasks(bossNextA) });
	const bossNextRight = buildOrdonState({ task: "patrol", team, statuses, bossTasks: bossTasks(bossNextB) });
	expect(samePrefix(bossNextA, bossNextB, 120), "precondition: the Next visible first line must share the same length and prefix").toBeTruthy();
	expect(bossNextLeft!.state, "precondition: the Boss block content must be byte-identical").toBe(bossNextRight!.state);
	expect(bossNextLeft!.lazyScope, `the Boss lazyScope must not change because of Next body edits that are never rendered: ${bossNextLeft!.lazyScope} ≠ ${bossNextRight!.lazyScope}`).toBe(bossNextRight!.lazyScope);

	// 2) Boss's omitted third entry: the block keeps only the omission line, so neither body nor title may enter lazyScope.
	const bossOmitted = (thirdText: string, thirdTitle: string) => [
		{ taskId: "t-cur", assigner: "user", assignerLabel: "user", text: "patrol the whole repo", state: "active" },
		{ taskId: "t-next", assigner: "user", assignerLabel: "user", text: "add tests", state: "queued" },
		{ taskId: "t-3rd", assigner: "user", assignerLabel: "user", text: thirdText, state: "queued", ...(thirdTitle ? { title: thirdTitle } : {}) },
	];
	const bossOmittedLeft = buildOrdonState({ task: "patrol", team, statuses, bossTasks: bossOmitted(bossNextA, "") });
	const bossOmittedRight = buildOrdonState({ task: "patrol", team, statuses, bossTasks: bossOmitted(swapTail(bossNextA, 10, "s"), "change the title") });
	expect(bossOmittedLeft!.state, "precondition: the omitted line must be byte-identical").toBe(bossOmittedRight!.state);
	expect(bossOmittedLeft!.lazyScope, `the Boss lazyScope must not change because of the body/title of an omitted entry: ${bossOmittedLeft!.lazyScope} ≠ ${bossOmittedRight!.lazyScope}`).toBe(bossOmittedRight!.lazyScope);

	// 3) title / parentTaskId / parentTitle of entries omitted for a member: none of them appears in the block.
	const memberTask = (id: string, text: string, state: TaskLifecycleState, over: Record<string, unknown> = {}): MemberTaskEntry => ({ taskId: id, assigner: "boss", assignerLabel: "boss", text, state, ...over });
	const memberInput = (tasks: MemberTaskEntry[]) => ({ member: team.members.w1!, team, tasks });
	const omittedMember = (over: Record<string, unknown>) =>
		memberInput([memberTask("t-cur", "change the interface", "active"), memberTask("t-next", "add tests", "queued"), memberTask("t-3rd", "run the migration", "queued", over)]);
	const omittedLeft = buildMemberState(omittedMember({}));
	const omittedRight = buildMemberState(omittedMember({ title: "change the title", parentTaskId: "t-parent-2", parentTitle: "superior two" }));
	expect(omittedLeft.state, "precondition: the member block content must be byte-identical (an omitted entry leaves only a count)").toBe(omittedRight.state);
	expect(omittedLeft.scope, `the member scope must not change because of an omitted entry's title/parentTaskId: ${omittedLeft.scope} ≠ ${omittedRight.scope}`).toBe(omittedRight.scope);
	expect(omittedLeft.lazyScope, `the member lazyScope must not change because of an omitted entry's parentTitle: ${omittedLeft.lazyScope} ≠ ${omittedRight.lazyScope}`).toBe(omittedRight.lazyScope);

	// 4) Current's latest rework requirement: the truncation hint says only "truncated" plus a get_task pointer, no total count — same-side length changes are stable, cross-line visible changes still invalidate.
	const reworkState = (text: string) => buildMemberState(memberInput([memberTask("t-cur", "change the interface", "active", { lastReworkText: text })]));
	const reworkA = "w".repeat(1252);
	const reworkLeft = reworkState(reworkA);
	const reworkRight = reworkState(`${reworkA}zzzz`);
	expect(reworkLeft.state, "precondition: the rework-requirement block content must be byte-identical (no char-count hint, same visible prefix length)").toBe(reworkRight.state);
	expect(reworkLeft.scope, `the member scope must not change because of the rework requirement's total char count: ${reworkLeft.scope} ≠ ${reworkRight.scope}`).toBe(reworkRight.scope);
	// Crossing the 1200 cut replaces the last character with "…" and adds a hint line, so the visible text changed and scope must invalidate.
	const reworkFull = reworkState("w".repeat(1200));
	const reworkOver = reworkState("w".repeat(1201));
	expect(reworkFull.state !== reworkOver.state && reworkFull.scope !== reworkOver.scope, "the rework body crosses the 1200 truncation line: the tail becomes '…' and a truncation hint appears, so the scope must invalidate").toBeTruthy();
	// A line boundary crossing the cut: a full 1200-character line is not truncated, but one extra line is dropped and a hint line added, so scope must invalidate too.
	const reworkLineUnder = reworkState("w".repeat(1200));
	const reworkLineOver = reworkState(`${"w".repeat(1200)}\nh`);
	expect(reworkLineUnder.scope, "the line boundary crosses the 1200 truncation line and adds a hint line, so the scope must invalidate").not.toBe(reworkLineOver.scope);

	// 5) A change in the visible truncation hint must still invalidate: the "N chars total" in the Current body is visible text.
	const bodyA = "x".repeat(1252);
	const bodyB = `${bodyA}yyyy`;
	const bodyLeft = buildMemberState(memberInput([memberTask("t-cur", bodyA, "active")]));
	const bodyRight = buildMemberState(memberInput([memberTask("t-cur", bodyB, "active")]));
	expect(bodyLeft.state !== bodyRight.state && bodyLeft.scope !== bodyRight.scope, "a change in the 'N chars total' hint must invalidate the scope").toBeTruthy();

	// 6) Boss [GOAL]: the hint says only "truncated" without a count — invalidate when crossing the cut, and ignore only the total count when already truncated on the same side.
	const goalState = (text: string) => buildOrdonState({ task: text, team, statuses, bossTasks: [] });
	const goalA = "g".repeat(302);
	const goalLeft = goalState(goalA);
	const goalRight = goalState(`${goalA}hh`);
	expect(goalLeft!.state, "precondition: after [GOAL] truncation the visible body and the 'truncated' hint must be byte-identical").toBe(goalRight!.state);
	expect(goalLeft!.lazyScope, `the Boss lazyScope must not change because of the goal total char count on the same side: ${goalLeft!.lazyScope} ≠ ${goalRight!.lazyScope}`).toBe(goalRight!.lazyScope);
	// A line boundary crossing the cut: a full 300-character line is not truncated, but an extra line is dropped -> the visible body is identical and only the "truncated" hint line appears.
	const goalUnder = goalState("g".repeat(300));
	const goalOver = goalState(`${"g".repeat(300)}\nh`);
	expect(goalOver!.state.replace("… [truncated; full goal: get_wf()]\n", ""), "precondition: crossing the line only adds a 'truncated' hint line; the visible body is unchanged").toBe(goalUnder!.state);
	expect(goalUnder!.lazyScope, "crossing the truncation line adds a 'truncated' hint line, so lazyScope must invalidate").not.toBe(goalOver!.lazyScope);

	// 7) Member [NOTES]: the hint likewise says only "truncated"; invalidate across the cut and ignore only the total count on the same side.
	const notesState = (notes: string | undefined) => buildMemberState({ ...memberInput([memberTask("t-cur", "change the interface", "active")]), notes });
	const notesLeft = notesState(undefined);
	const notesA = "n".repeat(802);
	const notesOne = notesState(notesA);
	const notesTwo = notesState(`${notesA}oo`);
	expect(notesOne.state, "precondition: the visible notes content must be byte-identical").toBe(notesTwo.state);
	expect(notesOne.scope, `the member scope must not change because of the notes total char count on the same side: ${notesOne.scope} ≠ ${notesTwo.scope}`).toBe(notesTwo.scope);
	const notesUnder = notesState("n".repeat(800));
	const notesOver = notesState(`${"n".repeat(800)}\nz`);
	expect(notesOver.state.includes("[truncated") && !notesUnder.state.includes("[truncated"), "precondition: crossing the line only adds a 'truncated' hint line").toBeTruthy();
	expect(notesOver.state.replace(/\n… \[truncated.*/, ""), "precondition: when crossing the line the visible notes body stays byte-identical").toBe(notesUnder.state);
	expect(notesUnder.scope, "crossing the truncation line adds a \'truncated\' hint line, so the scope must invalidate").not.toBe(notesOver.scope);
	expect(notesLeft.scope, "precondition: the notes body itself must still be part of the fingerprint").not.toBe(notesOne.scope);
});

it("cache: a member report(done) and finish_task(done) converging tasks in place keep the cache without re-anchoring; a new task / contract change / rework / cancel / cwd switch re-anchors immediately", async () => {
	buildMemberState
	const { LiveContext } = __load5;
	const { attachMemberCwdBlock } = __load6;

	const team: Team = {
		version: 1,
		createdAt: "",
		root: "/tmp/proj",
		departments: [{ name: "质量部", manager: "m1", members: ["m1", "r1"] }],
		members: {
			m1: { name: "m1", codename: "Lan", role: "manager", department: "质量部", hiredAt: "", sessionFile: "", generation: 1 },
			r1: { name: "r1", codename: "Mae", role: "reviewer", department: "质量部", hiredAt: "", sessionFile: "", generation: 1 },
		},
	};
	const mkTask = (taskId: string, state: TaskLifecycleState, text = `review ${taskId}`, extra: Record<string, unknown> = {}): MemberTaskEntry => ({
		taskId,
		assigner: "m1",
		assignerLabel: "Lan",
		state,
		text,
		...extra,
	});
	const block = (tasks: MemberTaskEntry[], opts: { cwd?: string; reanchor?: boolean } & Record<string, unknown> = {}) =>
		attachMemberCwdBlock(
			buildMemberState({
				member: team.members.r1,
				team,
				board: "quality baseline",
				tasks,
				...(opts.reanchor ? { reanchor: true } : {}),
			}),
			opts.cwd ?? "/tmp/proj",
		);

	const live = new LiveContext();
	const baseMsgs = [{ role: "user", content: "start the review" }];
	// 1) Anchor 3 parallel review tasks in the first turn
	live.apply("r1", baseMsgs, block([mkTask("t1", "active"), mkTask("t2", "active"), mkTask("t3", "active")]));
	const afterReport1 = [...baseMsgs, { role: "assistant", content: "report done t1" }];
	// 2) Consecutive submissions t1 -> t2 -> t3 plus the supervisor closing instantly: pure task convergence must not re-anchor and break the cache
	live.apply("r1", afterReport1, block([mkTask("t1", "pending_review"), mkTask("t2", "active"), mkTask("t3", "active")]));
	expect(!live.didReanchor("r1"), "t1 reporting done among parallel tasks (entering pending_review) must not trigger re-anchoring").toBeTruthy();

	const afterFinish1 = [...afterReport1, { role: "assistant", content: "continue t2" }];
	live.apply("r1", afterFinish1, block([mkTask("t2", "active"), mkTask("t3", "active")]));
	expect(!live.didReanchor("r1"), "a manager finish_task(done) removing submitted t1 must not trigger re-anchoring").toBeTruthy();

	const afterReportAll = [...afterFinish1, { role: "assistant", content: "report done t2 & t3" }];
	live.apply("r1", afterReportAll, block([mkTask("t2", "pending_review"), mkTask("t3", "pending_review")]));
	expect(!live.didReanchor("r1"), "all active tasks converging to empty must not re-anchor on the wrap-up turn").toBeTruthy();

	const afterFinishAll = [...afterReportAll, { role: "assistant", content: "closing sentence" }];
	live.apply("r1", afterFinishAll, block([]));
	expect(!live.didReanchor("r1"), "all tasks closing into idle (no reanchor) must not re-anchor on the wrap-up turn").toBeTruthy();

	// 3) Dispatch a new task t4: the new taskId is not in the original set, so it must re-anchor immediately
	const afterNewTask = [...afterFinishAll, { role: "user", content: "new task t4" }];
	live.apply("r1", afterNewTask, block([mkTask("t4", "active")]));
	expect(live.didReanchor("r1"), "a newly dispatched task t4 must re-anchor immediately").toBeTruthy();

	// 4) Contract revision / rework: the contract fingerprint changes, so it must re-anchor immediately
	const afterRework = [...afterNewTask, { role: "user", content: "rework t4" }];
	live.apply("r1", afterRework, block([mkTask("t4", "active", "review t4", { lastReworkText: "check the boundaries again" })]));
	expect(live.didReanchor("r1"), "a rework writing lastReworkText must re-anchor immediately").toBeTruthy();

	// 5) Cancellation (reanchor: true): it must re-anchor immediately even when the task set converges to empty
	const afterCancel = [...afterRework, { role: "user", content: "cancel t4" }];
	live.apply("r1", afterCancel, block([], { reanchor: true }));
	expect(live.didReanchor("r1"), "finish_task(cancelled) with reanchor:true must re-anchor immediately").toBeTruthy();

	// 6) Switching the working directory (worktree): a cwd change enters taskScopeBase, so it must re-anchor immediately
	live.apply("r1", afterCancel, block([mkTask("t5", "active")], { cwd: "/tmp/proj" }));
	const afterCwd = [...afterCancel, { role: "assistant", content: "working" }];
	live.apply("r1", afterCwd, block([mkTask("t5", "active")], { cwd: "/tmp/proj-wt" }));
	expect(live.didReanchor("r1"), "a cwd switch must re-anchor immediately").toBeTruthy();
});
