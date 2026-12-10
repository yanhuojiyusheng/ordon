import { expect, it } from "vitest";
import * as __load5 from "../../src/extension/retention.ts";
import { runStewardCommand } from "../../src/index.ts";
import * as __load6 from "../../src/rack/member-cwd.ts";
import * as __load0 from "../../src/team/team.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import * as __load3 from "../../src/workflow/inject.ts";
import { buildStewardState as buildStewardStateImpl } from "../../src/workflow/inject.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as __load12 from "../../src/workflow/suspend.ts";
import * as __load7 from "../../src/extension/steward.ts";
import * as __load10 from "../../src/workflow/metrics.ts";
import * as __load11 from "../../src/project/paths.ts";
import type { Team } from "../../src/team/types.ts";
import type { MemberTaskEntry, TaskLifecycleState } from "../../src/workflow/inject.ts";
import type { TaskMetricRecord } from "../../src/workflow/metrics.ts";
import { freshProject } from "../helpers/fixture.ts";
// The old script passed team/statuses as bare literals, so fields widened to string; this narrows them once on the test side.
const buildStewardState = (input: Record<string, unknown>) =>
	buildStewardStateImpl(input as unknown as Parameters<typeof buildStewardStateImpl>[0]);
const buildMemberState = (input: Record<string, unknown>) =>
	__load3.buildMemberState(input as unknown as Parameters<typeof __load3.buildMemberState>[0]);
const __ctx = { DEFAULT_CONFIG, freshProject, StewardRuntime, hireMembers, loadTeam, saveTeam, runStewardCommand };

import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";

// ---- metrics / usage / board scope / injection cache (second half) ----

it("指标：/steward cost 默认展示 boss 与成员缓存命中率并兼容 E2E 正则，cost detail 展示角色与任务明细", async () => {
	const { StewardRuntime, freshProject, hireMembers, loadTeam, runStewardCommand, saveTeam } = __ctx;
	const { appendTaskMetric, extractSessionUsage } = __load10;
	const { dir, paths } = freshProject("cost-cmd");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "docs", model: "stub/fast-worker" }]);
	team.members.w1!.usage = { input: 200, output: 100, cacheRead: 800, cacheWrite: 0, total: 1100 };
	team.members.w1!.cost = 0.015;
	saveTeam(paths, team);

	appendTaskMetric(paths, {
		version: 1,
		taskId: "t-cost-1",
		member: "w1",
		codename: "阿岩",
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
	expect(bossUsage && bossUsage.usage.total === 2200 && bossUsage.usage.cacheRead === 1500 && bossUsage.cost === 0.03, `boss 会话用量提取异常：${JSON.stringify(bossUsage)}`).toBeTruthy();

	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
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

	await runStewardCommand("cost", deps);
	const baseOut = notices.at(-1) ?? "";
	// Keep compatibility with the e2e-tui.py regex `(\S+)\((\S+)\)\s+(\d+) tok`.
	expect(/阿岩\(w1\)\s+1100 tok/.test(baseOut), `cost 输出必须兼容 E2E 正则：${baseOut}`).toBeTruthy();
	expect(baseOut.includes("boss(front desk)") && baseOut.includes("cache 75%"), `应展示 boss 用量与缓存命中率：${baseOut}`).toBeTruthy();
	expect(baseOut.includes("cache 80%") && baseOut.includes("Total") && baseOut.includes("Tasks:"), `应展示成员缓存命中率、合计与任务统计：${baseOut}`).toBeTruthy();

	await runStewardCommand("cost detail", deps);
	const detailOut = notices.at(-1) ?? "";
	expect(detailOut.includes("By role:") && detailOut.includes("Recent tasks (showing ") && detailOut.includes("t-cost-1") && detailOut.includes("worktree"), `cost detail 应展示角色与任务明细：${detailOut}`).toBeTruthy();
	runtime.stop();
});

it("指标：纯文本成本视图在只有历史任务指标时仍展示统计与明细", async () => {
	const { renderCostReport } = __load10;
	const record: TaskMetricRecord = {
		version: 1,
		taskId: "t-orphan",
		member: "w9",
		codename: "阿九",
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
	expect(base.length === 1 && base[0]!.includes("Tasks:") && base[0]!.includes("1 total"), `没有 boss / 成员行但有历史指标时仍应输出任务统计：${JSON.stringify(base)}`).toBeTruthy();
	const detail = renderCostReport({ members: [], metrics: [record], detail: true });
	const detailText = detail.join("\n");
	expect(detail.length > 1 && detailText.includes("By role:"), `detail 应输出角色汇总：${detailText}`).toBeTruthy();
	expect(detailText.includes("Recent tasks (showing ") && detailText.includes("t-orphan") && detailText.includes("350 tok"), `detail 应输出任务明细与 token：${detailText}`).toBeTruthy();
});

it("指标：显式 lang=\"zh\" 时成本报表文案与迁移前中文逐字一致（历史兼容面）", async () => {
	const { renderCostReport } = __load10;
	const record: TaskMetricRecord = {
		version: 1,
		taskId: "t-zh",
		member: "w1",
		codename: "阿岩",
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
		`lang=zh 时文案应逐字保留旧中文：${zhDetail}`,
	).toBeTruthy();
	const zhBase = renderCostReport({
		boss: { usage: { input: 500, output: 200, cacheRead: 1500, cacheWrite: 0, total: 2200 }, cost: 0.03 },
		members: [],
		metrics: [record],
		lang: "zh",
	}).join("\n");
	expect(zhBase.includes("（/steward cost detail 看角色分布与任务明细）"), `lang=zh 时非 detail 提示应逐字保留：${zhBase}`).toBeTruthy();
});

it("指标：合计包含已离队成员的历史任务成本", async () => {
	const { renderCostReport } = __load10;
	const base: TaskMetricRecord = {
		version: 1,
		taskId: "t-base",
		member: "w1",
		codename: "阿岩",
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
		codename: "阿九",
		department: "",
		usage: { input: 100, output: 50, cacheRead: 200, cacheWrite: 0, total: 350 },
		cost: 0.01,
	};
	const lines = renderCostReport({
		boss: { usage: { input: 500, output: 200, cacheRead: 1500, cacheWrite: 0, total: 2200 }, cost: 0.03 },
		members: [{
			who: "阿岩(w1)",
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
	expect(total.includes("3650 tok") && total.includes("$0.0550"), `合计应包含离队成员历史成本：${JSON.stringify(lines)}`).toBeTruthy();
});

it("用量：前台多会话交替同步只补各自增量，回访旧会话与重载不重复累计", async () => {
	const { StewardRuntime, freshProject } = __ctx;
	const { readFileSync, writeFileSync, rmSync } = await import("node:fs");
	const { dir } = freshProject("boss-usage-alternate");
	const snapshot = (total: number) => ({
		usage: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
		cost: total / 10_000,
	});
	const a = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const b = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });

	const firstA = a.syncBossUsage("sess-a", snapshot(100));
	expect(firstA?.usage.total === 100 && Math.abs(firstA.cost - 0.01) < 1e-9, `A 首次应记 100 tok / $0.01：${JSON.stringify(firstA)}`).toBeTruthy();
	const firstB = b.syncBossUsage("sess-b", snapshot(200));
	expect(firstB?.usage.total === 300 && Math.abs(firstB.cost - 0.03) < 1e-9, `B 首次应累计到 300 tok / $0.03：${JSON.stringify(firstB)}`).toBeTruthy();

	// Back to the already recorded A: only 25 tok / $0.0025 are added, instead of counting A's 125 in full again.
	const revisitA = a.syncBossUsage("sess-a", snapshot(125));
	expect(revisitA?.usage.total === 325 && Math.abs(revisitA.cost - 0.0325) < 1e-9, `回访旧会话应只补增量（期望 325 tok / $0.0325）：${JSON.stringify(revisitA)}`).toBeTruthy();
	// No repeated counting when the same session's totals did not grow.
	const sameA = a.syncBossUsage("sess-a", snapshot(125));
	expect(sameA?.usage.total === 325 && Math.abs(sameA.cost - 0.0325) < 1e-9, `同会话无新增不得重复计数：${JSON.stringify(sameA)}`).toBeTruthy();

	// After a reload (a new StewardRuntime) revisiting a recorded session still adds only the delta.
	const reloaded = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const reloadA = reloaded.syncBossUsage("sess-a", snapshot(125));
	expect(reloadA?.usage.total === 325 && Math.abs(reloadA.cost - 0.0325) < 1e-9, `重载后回访 A 不应重复累计：${JSON.stringify(reloadA)}`).toBeTruthy();
	const growB = reloaded.syncBossUsage("sess-b", snapshot(260));
	expect(growB?.usage.total === 385 && Math.abs(growB.cost - 0.0385) < 1e-9, `重载后 B 增长 60 应只补增量（期望 385 tok / $0.0385）：${JSON.stringify(growB)}`).toBeTruthy();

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
	const legacyRuntime = new StewardRuntime({ cwd: legacyProject.dir, deliverToBoss: () => {} });
	const oldSame = legacyRuntime.syncBossUsage("sess-old", snapshot(125));
	expect(oldSame?.usage.total === 125 && Math.abs(oldSame.cost - 0.0125) < 1e-9, `旧水位线上同会话只补 25（期望 125 tok / $0.0125）：${JSON.stringify(oldSame)}`).toBeTruthy();
	const oldOther = legacyRuntime.syncBossUsage("sess-new", snapshot(50));
	expect(oldOther?.usage.total === 175 && Math.abs(oldOther.cost - 0.0175) < 1e-9, `旧夹具上的新会话整段计入（期望 175 tok / $0.0175）：${JSON.stringify(oldOther)}`).toBeTruthy();
	const oldBack = legacyRuntime.syncBossUsage("sess-old", snapshot(150));
	expect(oldBack?.usage.total === 200 && Math.abs(oldBack.cost - 0.02) < 1e-9, `回访旧夹具里的 sess-old 只补 25（期望 200 tok / $0.02）：${JSON.stringify(oldBack)}`).toBeTruthy();
	const savedLegacy = JSON.parse(readFileSync(legacyProject.paths.team, "utf8"));
	expect(savedLegacy.bossSessions?.["sess-old"]?.usage.total === 150 && savedLegacy.bossSessions?.["sess-new"]?.usage.total === 50, `旧夹具升级后应写出两条会话水位线：${JSON.stringify(savedLegacy.bossSessions)}`).toBeTruthy();
	expect(savedLegacy.bossSession?.id === "sess-old" && savedLegacy.bossSession?.usage.total === 150, `旧字段 bossSession 继续保留最近水位线，旧版本回读不失真：${JSON.stringify(savedLegacy.bossSession)}`).toBeTruthy();

	a.stop();
	b.stop();
	reloaded.stop();
	legacyRuntime.stop();
	rmSync(legacyProject.dir, { recursive: true, force: true });
});

it("用量：扩展入口对没有 session file 的内存前台也按真实会话 ID 分账", async () => {
	const { StewardRuntime, freshProject } = __ctx;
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
	const originalStart = StewardRuntime.prototype.start;
	let started: StewardRuntime | undefined;
	StewardRuntime.prototype.start = function patched(...args) {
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
		await handlers.get("cmd:steward")("status", ctxFor("mem-a", 0));
		expect(started, "应能拿到扩展内部的运行时").toBeTruthy();
		await endTurn("mem-a", 100);
		await endTurn("mem-b", 200);
		await endTurn("mem-a", 125);
		await endTurn("mem-b", 260);
		const saved = JSON.parse(readFileSync(paths.team, "utf8"));
		expect(saved.bossUsage?.total === 385 && Math.abs((saved.bossCost ?? 0) - 0.0385) < 1e-9, `两段内存会话交替增长应累计到 385 tok / $0.0385：${JSON.stringify({ usage: saved.bossUsage, cost: saved.bossCost })}`).toBeTruthy();
		expect(saved.bossSessions?.["mem-a"]?.usage.total === 125 && saved.bossSessions?.["mem-b"]?.usage.total === 260, `内存会话应按真实 ID 分账：${JSON.stringify(saved.bossSessions)}`).toBeTruthy();
	} finally {
		StewardRuntime.prototype.start = originalStart;
		started?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("用量：会话 ID 暂时不可用时同一份快照不重复记账，也不落身份不明的水位线", async () => {
	const { StewardRuntime, freshProject } = __ctx;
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
	const originalStart = StewardRuntime.prototype.start;
	let started: StewardRuntime | undefined;
	StewardRuntime.prototype.start = function patched(...args) {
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
		await handlers.get("cmd:steward")("status", ctx());
		expect(started, "应能拿到扩展内部的运行时").toBeTruthy();
		await endTurn();
		expect(readSaved().bossUsage?.total, `真实 ID 首轮应记 100：${JSON.stringify(readSaved().bossUsage)}`).toBe(100);

		// The same snapshot returns with the identity missing: the old implementation recorded another 100 (200 total) and wrote a __default__ watermark.
		sessionId = undefined;
		await endTurn();
		const savedIdless = readSaved();
		expect(savedIdless.bossUsage?.total, `缺 ID 的同快照不得再记一次：${JSON.stringify(savedIdless.bossUsage)}`).toBe(100);
		expect(!savedIdless.bossSessions?.["__default__"], `不得落身份不明的持久水位线：${JSON.stringify(savedIdless.bossSessions)}`).toBeTruthy();

		// Identity still missing but the snapshot grew: keep the accumulated value and do not attribute this usage to any session.
		entries = [{ type: "message", message: turnMessage(140) }];
		await endTurn();
		expect(readSaved().bossUsage?.total, `缺 ID 的增长不得记账：${JSON.stringify(readSaved().bossUsage)}`).toBe(100);

		// After the ID comes back, only one delta is added against the whole-snapshot old watermark.
		sessionId = "live-a";
		await endTurn();
		expect(readSaved().bossUsage?.total, `ID 恢复后应只补 40（期望 140）：${JSON.stringify(readSaved().bossUsage)}`).toBe(140);
		await endTurn();
		expect(readSaved().bossUsage?.total, `同快照重复同步不得重计：${JSON.stringify(readSaved().bossUsage)}`).toBe(140);
	} finally {
		StewardRuntime.prototype.start = originalStart;
		started?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("用量：状态锁被别的 Steward 进程占住时丢一轮但不虚增，释放后补上增量且不打断消息回调", async () => {
	const { spawn } = await import("node:child_process");
	const { StewardRuntime, freshProject } = __ctx;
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
	const originalStart = StewardRuntime.prototype.start;
	let started: StewardRuntime | undefined;
	StewardRuntime.prototype.start = function patched(...args) {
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
	// Another Steward process holds state.sqlite with an exclusive SQLite lock (re-entering in the same process is never busy, so a real child process is required).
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
		await handlers.get("cmd:steward")("status", ctx());
		expect(started, "应能拿到扩展内部的运行时").toBeTruthy();
		// Record 100 normally first.
		entries = [{ type: "message", message: turnMessage(100) }];
		await endTurn();
		expect(readSaved().bossUsage?.total, `先记 100：${JSON.stringify(readSaved().bossUsage)}`).toBe(100);

		await new Promise((resolve, reject) => {
			let out = "";
			const timer = setTimeout(() => reject(new Error("锁占用进程未就绪")), 15_000);
			holder.stdout.on("data", (chunk) => {
				out += chunk;
				if (out.includes("LOCKED")) {
					clearTimeout(timer);
					resolve(undefined);
				}
			});
			holder.on("exit", () => {
				clearTimeout(timer);
				reject(new Error("锁占用进程提前退出"));
			});
		});

		// The lock is held by another process: message_end must not throw and must not record 125 as success.
		entries = [{ type: "message", message: turnMessage(125) }];
		await endTurn();
		expect(readSaved().bossUsage?.total, `锁争用的一轮不得虚增（期望仍是 100）：${JSON.stringify(readSaved().bossUsage)}`).toBe(100);

		holder.kill("SIGTERM");
		await new Promise<void>((resolve) => (holder.exitCode !== null ? resolve() : holder.once("exit", () => resolve())));
		// After release the delta for this round is added against the old watermark, and syncing the same snapshot again does not double count.
		await endTurn();
		expect(readSaved().bossUsage?.total, `释放后应补到 125：${JSON.stringify(readSaved().bossUsage)}`).toBe(125);
		await endTurn();
		expect(readSaved().bossUsage?.total, `同一份快照不得重计：${JSON.stringify(readSaved().bossUsage)}`).toBe(125);
	} finally {
		if (holder.exitCode === null) holder.kill("SIGKILL");
		StewardRuntime.prototype.start = originalStart;
		started?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("指标：summarizeTaskMetrics 按 taskId 聚合多次返工轮次，已 report(done) 的任务回退计为 done", async () => {
	const { StewardRuntime, freshProject, hireMembers, loadTeam, saveTeam } = __ctx;
	const { summarizeTaskMetrics } = __load10;
	const { rmSync } = await import("node:fs");

	// 1) The same taskId first failed then reworked to done: counts as 1 task, the final state comes from the latest round's done, and time/usage/cost/retries accumulate.
	const summary = summarizeTaskMetrics([
		{
			version: 1,
			taskId: "t-dup",
			member: "w1",
			codename: "阿岩",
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
			codename: "阿岩",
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
	expect(summary.totalTasks === 1 && summary.doneTasks === 1 && summary.failedTasks === 0, `同 taskId 应聚合成 1 项成功任务：${JSON.stringify(summary)}`).toBeTruthy();
	expect(summary.totalWorkMs === 5000 && summary.wallClockMs === 5000 && summary.totalRetries === 1, `耗时与重试应累加：${JSON.stringify(summary)}`).toBeTruthy();
	expect(summary.byRole[0]?.usage.total === 950 && Math.abs((summary.byRole[0]?.cost ?? 0) - 0.03) < 1e-6, `用量与费用应累加：${JSON.stringify(summary.byRole)}`).toBeTruthy();

	// 2) The member submitted via report(done) and did not emit anything extra at the end of the turn (outcome.status = "unknown"): metrics.jsonl must still record done.
	const { dir, paths } = freshProject("metrics-reported-done");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "m1", codename: "老周", role: "manager", department: "core" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, sessionId: "sess-m-done", deliverToBoss: () => {} });
	runtime.pool.insert = async () => "";
	runtime.pool.say = async () => {};
	runtime.pool.runTask = async () => {
		runtime.pool.eventHandlers[0]!("m1", {
			kind: "report",
			generation: 1,
			escalate: false,
			taskId: "t-mgr-done",
			reportKind: "done",
			text: "已汇总完成",
		});
		return { status: "unknown", text: "" };
	};
	try {
		runtime.start();
		await runtime.executeTask("t-mgr-done", "m1", "汇总进展", `${paths.reports}/t-mgr-done.md`);
		const rec = runtime.taskMetrics().find((m) => m.taskId === "t-mgr-done");
		expect(rec?.status, `已 report(done) 交卷的任务在 metrics.jsonl 中必须计为 done：${JSON.stringify(rec)}`).toBe("done");
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("指标：提前 finishTask(done) 补记 done 指标，二次 finishTask 不重复计数，failed 后结单修正汇总", async () => {
	const { StewardRuntime, freshProject, hireMembers, loadTeam, saveTeam } = __ctx;
	const { summarizeTaskMetrics } = __load10;
	const { rmSync } = await import("node:fs");

	const { dir, paths } = freshProject("metrics-finish-early");
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "老周", role: "manager", department: "core" },
		{ name: "w1", codename: "阿岩", role: "worker", department: "core" },
	]);
	saveTeam(paths, team);

	const runtime = new StewardRuntime({ cwd: dir, sessionId: "sess-early-done", deliverToBoss: () => {} });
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
			return { status: "done", text: "自然结束尾声" };
		}
		if (member === "w1" && mode === "normal-done") {
			return { status: "done", text: "正常完成" };
		}
		if (member === "w1" && mode === "fail-then-finish") {
			runtime.pool.eventHandlers[0]!("w1", {
				kind: "usage",
				generation: 1,
				usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, total: 150 },
				cost: 0.03,
			});
			return { status: "failed", text: "", error: "暂时失败" };
		}
		return { status: "done", text: "ok" };
	};

	try {
		runtime.start();

		// Case 1: boss calls finishTask(done) early, before the long task's turn has exited.
		const task1 = await runtime.createTask("m1", "统筹方案设计", "boss");
		// Wait until the task really enters runTask.
		await new Promise((r) => setTimeout(r, 20));
		const fin1 = await runtime.finishTask("boss", task1.taskId, { outcome: "done", summary: "提前验收通过" });
		expect(fin1.ok, `提前结单应成功：${fin1.message}`).toBeTruthy();
		releaseM1!();
		await new Promise((r) => setTimeout(r, 30));
		const m1Metrics = runtime.taskMetrics().filter((m) => m.taskId === task1.taskId);
		expect(m1Metrics.length === 1 && m1Metrics[0]?.status === "done", `提前结单应补记恰好 1 条 done 指标，实际 ${JSON.stringify(m1Metrics)}`).toBeTruthy();
		expect(m1Metrics[0]?.usage.total === 520 && Math.abs((m1Metrics[0]?.cost ?? 0) - 0.04) < 1e-6, `提前结单应记录实际用量增量：${JSON.stringify(m1Metrics[0])}`).toBeTruthy();

		// Case 2: a second finishTask after settleTaskOutcome already wrote done must not write a second entry.
		mode = "normal-done";
		const task2 = await runtime.createTask("w1", "修复样式", "boss");
		await (runtime as unknown as { taskPromises: Map<string, Promise<unknown>> }).taskPromises.get(task2.taskId);
		const fin2 = await runtime.finishTask("boss", task2.taskId, { outcome: "done", summary: "验收" });
		expect(fin2.ok, "正常结单应成功").toBeTruthy();
		const t2Metrics = runtime.taskMetrics().filter((m) => m.taskId === task2.taskId);
		expect(t2Metrics.length === 1 && t2Metrics[0]?.status === "done", `已记 done 后再次 finishTask 不得重复写指标：${JSON.stringify(t2Metrics)}`).toBeTruthy();

		// Case 3: recorded as failed first, then the supervisor closes it with finishTask(done); a zero-usage done must be appended to fix the aggregates without double billing.
		mode = "fail-then-finish";
		const task3 = await runtime.createTask("w1", "补充单测", "boss");
		await (runtime as unknown as { taskPromises: Map<string, Promise<unknown>> }).taskPromises.get(task3.taskId);
		const fin3 = await runtime.finishTask("boss", task3.taskId, { outcome: "done", summary: "确认已由其它方式满足" });
		expect(fin3.ok, "failed 后直接验收结单应成功").toBeTruthy();
		const t3Metrics = runtime.taskMetrics().filter((m) => m.taskId === task3.taskId);
		expect(t3Metrics.length === 2 && t3Metrics[0]?.status === "failed" && t3Metrics[1]?.status === "done" && t3Metrics[1]?.cost === 0, `failed 后 finishTask(done) 应追加零计费 done 记录：${JSON.stringify(t3Metrics)}`).toBeTruthy();
		const t3Summary = summarizeTaskMetrics(t3Metrics);
		expect(t3Summary.totalTasks === 1 && t3Summary.doneTasks === 1 && t3Summary.failedTasks === 0, `聚合结果应修正为 done：${JSON.stringify(t3Summary)}`).toBeTruthy();
	} finally {
		await runtime.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("scoped-board：分层看板读写、方案 A 注入（叶子无上级大纲；部长双栏：上级 800 强 scope + 本部 400 lazyScope）与精准同步扇出", async () => {
	const { departmentBoardFile } = __load11;
	const { loadTeam, saveTeam, hireMembers, readDepartmentBoard, writeDepartmentBoard, removeDepartmentBoard } = __load0;
	const { BOARD_MAX_CHARS, MANAGER_OWN_BOARD_MAX_CHARS } = __load3;

	expect(BOARD_MAX_CHARS, "上级/主看板截断上限应为 800 字").toBe(800);
	expect(MANAGER_OWN_BOARD_MAX_CHARS, "部长自看本部门看板截断上限应为 400 字").toBe(400);

	// 1) departmentBoardFile accepts non-ASCII names while blocking path traversal and collisions
	const { dir, paths } = freshProject("scoped-board");
	try {
		const zhFile = departmentBoardFile(paths, "研发部");
		expect(zhFile.endsWith("/boards/研发部.md") || zhFile.endsWith("\\boards\\研发部.md"), `中文部门名应保持可读：${zhFile}`).toBeTruthy();
		const evilFile = departmentBoardFile(paths, "../evil");
		expect(evilFile.startsWith(paths.boards) && !evilFile.includes("/../"), `非法字符应百分号转义防穿越：${evilFile}`).toBeTruthy();
		expect(departmentBoardFile(paths, "a/b"), "不同部门名编码不应碰撞").not.toBe(departmentBoardFile(paths, "a_b"));

		// 2) Department-level read/write and cleanup
		expect(readDepartmentBoard(paths, "研发部"), "未写入前部门看板应为空").toBe("");
		writeDepartmentBoard(paths, "研发部", "## 研发排期\n先修 A 模块");
		expect(readDepartmentBoard(paths, "研发部").includes("先修 A 模块"), "部门看板应原子落盘可读").toBeTruthy();
		removeDepartmentBoard(paths, "研发部");
		expect(readDepartmentBoard(paths, "研发部"), "清理后部门看板应为空").toBe("");

		// 3) Runtime graded injection (Scheme A):
		// - Boss-direct leaf (d0): sees root board (800 chars, strong scope)
		// - L1 manager (m1): sees root board (800 chars, strong scope) + own dept board (400 chars, lazyScope)
		// - L1 ordinary worker (w1): sees ONLY own dept board (800 chars, strong scope; NO root board / NO outline)
		// - L2 manager (m2): sees L1 dept board (800 chars, strong scope) + own dept board (400 chars, lazyScope; NO root board)
		// - L2 ordinary worker (w2): sees ONLY L2 dept board (800 chars, strong scope; NO L1 board / NO root board)
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "d0", codename: "直属小王", role: "worker", department: "" },
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
			{ name: "m2", codename: "何明", role: "manager", department: "前端组" },
			{ name: "w2", codename: "顾青", role: "worker", department: "前端组" },
			{ name: "m_qa", codename: "沈砚", role: "manager", department: "质量部" },
		]);
		team.departments = [
			{ name: "研发部", manager: "m1", members: ["m1", "w1"] },
			{ name: "前端组", parent: "研发部", manager: "m2", members: ["m2", "w2"] },
			{ name: "质量部", manager: "m_qa", members: ["m_qa"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const synced: Array<{ name: string; ctx: unknown }> = [];
		rt.pool.setContext = async (name, ctx) => {
			synced.push({ name, ctx });
		};
		try {
			rt.writeBoard("# 根目标\n根正文机密细节A\n## 根红线\n不主动 push");
			await new Promise((r) => setImmediate(r));
			// Root board changes sync ONLY Boss-direct reports (d0) and sitting L1 managers (m1, m_qa), NOT ordinary L1 workers (w1) or L2 (m2, w2)
			expect(synced.some((s) => s.name === "d0") && synced.some((s) => s.name === "m1") && synced.some((s) => s.name === "m_qa"), "根看板更新应同步直属与一级在任部长").toBeTruthy();
			expect(!synced.some((s) => s.name === "w1" || s.name === "m2" || s.name === "w2"), `根看板更新不应推送普通部门员工或 L2：${synced.map((s) => s.name)}`).toBeTruthy();

			// d0 (direct boss leaf) sees root board full text
			const d0Ctx = rt.memberContextOf("d0");
			expect(d0Ctx!.state.includes("根正文机密细节A"), `直属成员应看到根看板全文：${d0Ctx!.state}`).toBeTruthy();

			// m1 (L1 manager) sees root board full text in strong scope
			const m1BeforeRootEdit = rt.memberContextOf("m1");
			expect(m1BeforeRootEdit!.state.includes("Superior board (root board):") && m1BeforeRootEdit!.state.includes("根正文机密细节A"), `L1 部长应看到根看板全文：${m1BeforeRootEdit!.state}`).toBeTruthy();

			// w1 (L1 ordinary worker, own department board empty) sees NO [BOARD] and never falls back to root board
			const w1EmptyOwn = rt.memberContextOf("w1");
			expect(!w1EmptyOwn!.state.includes("[BOARD]") && !w1EmptyOwn!.state.includes("根目标") && !w1EmptyOwn!.state.includes("根正文机密细节A"), `L1 普通员工在部门看板为空时不应看到上级看板：${w1EmptyOwn!.state}`).toBeTruthy();

			// Editing root board body changes m1's strong scope immediately, while w1 is completely unaffected
			rt.writeBoard("# 根目标\n根正文改为细节B\n## 根红线\n依旧不主动 push");
			const m1AfterRootEdit = rt.memberContextOf("m1");
			const w1AfterRootEdit = rt.memberContextOf("w1");
			expect(m1AfterRootEdit!.scope, "根看板正文变更应立刻改变 L1 部长强 scope").not.toBe(m1BeforeRootEdit!.scope);
			expect(m1AfterRootEdit!.state.includes("根正文改为细节B"), `L1 部长应看到最新根看板正文：${m1AfterRootEdit!.state}`).toBeTruthy();
			expect(w1AfterRootEdit!.scope === w1EmptyOwn!.scope && w1AfterRootEdit!.lazyScope === w1EmptyOwn!.lazyScope, "根看板变更不得影响部门普通员工缓存").toBeTruthy();

			// Writing 研发部 board: syncs 研发部 members (m1, w1) and direct sub-department sitting manager (m2), NOT ordinary L2 worker (w2) or unrelated depts (m_qa, d0)
			synced.length = 0;
			const m2Before = rt.memberContextOf("m2");
			const w2Before = rt.memberContextOf("w2");
			rt.writeDepartmentBoard("研发部", "# 研发主线\n研发细节正文\n## 接口契约\n保持兼容");
			await new Promise((r) => setImmediate(r));
			expect(synced.some((s) => s.name === "m1") && synced.some((s) => s.name === "w1") && synced.some((s) => s.name === "m2"), "研发部看板变更应同步研发部成员及直属子部在任部长").toBeTruthy();
			expect(!synced.some((s) => s.name === "w2" || s.name === "m_qa" || s.name === "d0"), `研发部看板变更不应推送子部普通员工或无关部门：${synced.map((s) => s.name)}`).toBeTruthy();

			// m1 editing own board: m1's strong scope stays unchanged (only lazyScope changes), so m1's own cache survives; m1 sees BOTH superior board and own board
			const m1AfterOwnEdit = rt.memberContextOf("m1");
			expect(m1AfterOwnEdit!.scope, "部长修改本部门看板不得改变自身强 scope").toBe(m1AfterRootEdit!.scope);
			expect(m1AfterOwnEdit!.lazyScope, "部长修改本部门看板应进入自身 lazyScope").not.toBe(m1AfterRootEdit!.lazyScope);
			expect(m1AfterOwnEdit!.state.includes("Superior board (root board):") && m1AfterOwnEdit!.state.includes("This department board (研发部):") && m1AfterOwnEdit!.state.includes("研发细节正文"), `L1 部长应同时看到上级全文与本部门看板：${m1AfterOwnEdit!.state}`).toBeTruthy();

			// w1 (L1 ordinary worker): sees ONLY 研发部 board (no root board), strong scope changes immediately
			const w1AfterDeptEdit = rt.memberContextOf("w1");
			expect(w1AfterDeptEdit!.scope, "本部门看板变更应立刻改变本部门普通员工 scope").not.toBe(w1AfterRootEdit!.scope);
			expect(w1AfterDeptEdit!.state.includes("研发细节正文") && !w1AfterDeptEdit!.state.includes("根目标"), `L1 普通员工应只看本部门看板、不看根看板：${w1AfterDeptEdit!.state}`).toBeTruthy();

			// m2 (L2 sitting manager): sees 研发部 full text (strong scope changes), never sees root board; w2 (L2 ordinary worker) still sees nothing until 前端组 board is written
			const m2AfterL1Edit = rt.memberContextOf("m2");
			expect(m2AfterL1Edit!.scope, "L1 看板变更应立刻改变 L2 部长强 scope").not.toBe(m2Before!.scope);
			expect(m2AfterL1Edit!.state.includes('Superior board (superior "研发部" board):') && m2AfterL1Edit!.state.includes("研发细节正文") && !m2AfterL1Edit!.state.includes("根目标"), `L2 部长应看到 L1 全文而非根看板：${m2AfterL1Edit!.state}`).toBeTruthy();
			expect(!rt.memberContextOf("w2")!.state.includes("研发细节正文"), "L2 普通员工不应看到 L1 看板").toBeTruthy();

			// Writing 前端组 board: w2 sees ONLY 前端组 board (strong scope changes); m2 keeps strong scope and updates lazyScope
			rt.writeDepartmentBoard("前端组", "前端组本级正文：先做状态栏");
			const m2AfterOwnEdit = rt.memberContextOf("m2");
			const w2After = rt.memberContextOf("w2");
			expect(m2AfterOwnEdit!.scope, "L2 部长改本部门看板不破自身强 scope").toBe(m2AfterL1Edit!.scope);
			expect(m2AfterOwnEdit!.lazyScope, "L2 部长改本部门看板进入 lazyScope").not.toBe(m2AfterL1Edit!.lazyScope);
			expect(w2After!.state.includes("前端组本级正文：先做状态栏") && !w2After!.state.includes("研发细节正文") && !w2After!.state.includes("根目标"), `L2 普通员工应只看到本级看板：${w2After!.state}`).toBeTruthy();
			expect(w2After!.scope, "L2 本级看板写入后普通员工 scope 应改变").not.toBe(w2Before!.scope);

			// buildMemberState enforces leaf isolation even if a caller passes parentBoard for a non-manager worker
			const leafBuilt = buildMemberState({ member: team.members.w1!, team, statuses: [], board: "直接看板", parentBoard: "不该出现的上级看板", tasks: [] });
			expect(leafBuilt.state.includes("直接看板") && !leafBuilt.state.includes("不该出现的上级看板"), "普通成员即使传入 parentBoard 也不应渲染上级看板").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("状态块统一排布：Boss 与成员共享 [TEAM] -> [BOARD] -> [NOTES]/[FACTS] -> [TASKS] -> [PLAN] 顺序且 [PLAN] 不进 scope", () => {
	const team: Team = {
		version: 1,
		createdAt: "",
		root: "/tmp",
		departments: [{ name: "eng", manager: "m1", members: ["m1", "w1"] }],
		members: {
			m1: { name: "m1", codename: "老周", role: "manager", department: "eng", hiredAt: "", sessionFile: "", generation: 1 },
			w1: { name: "w1", codename: "阿岩", role: "worker", department: "eng", hiredAt: "", sessionFile: "", generation: 1 },
		},
	};
	const activePlan = {
		note: "阶段推进",
		steps: [
			{ title: "调研", status: "done" as const },
			{ title: "实现", status: "in_progress" as const },
			{ title: "验证", status: "pending" as const },
		],
		updatedAt: 1,
		revision: 1,
	};

	const bossState = buildStewardState({
		task: "统一排布",
		team,
		statuses: [],
		board: "根看板基线",
		paused: true,
		bossTasks: [{ taskId: "t-root", assigner: "user", assignerLabel: "用户", text: "重构看板", state: "active", plan: activePlan }],
	});
	expect(bossState, "Boss 状态块应生成").toBeTruthy();
	const bText = bossState!.state;
	const bTeam = bText.indexOf("[TEAM]");
	const bBoard = bText.indexOf("[BOARD]");
	const bTasks = bText.indexOf("[TASKS");
	const bPlan = bText.indexOf("[PLAN]");
	const bNow = bText.indexOf("[NOW]");
	expect(bTeam >= 0 && bTeam < bBoard && bBoard < bTasks && bTasks < bPlan && bPlan < bNow, `Boss 排布应为 [TEAM] -> [BOARD] -> [TASKS] -> [PLAN] -> [NOW]：\n${bText}`).toBeTruthy();

	const bossNoTask = buildStewardState({
		task: "待立项需求",
		team,
		statuses: [],
		board: "根看板基线",
		paused: true,
		bossTasks: [],
	});
	const bgText = bossNoTask!.state;
	expect(bgText.indexOf("[TEAM]") < bgText.indexOf("[BOARD]") && bgText.indexOf("[BOARD]") < bgText.indexOf("[GOAL]") && bgText.indexOf("[GOAL]") < bgText.indexOf("[NOW]"), `Boss 无根任务时排布应为 [TEAM] -> [BOARD] -> [GOAL] -> [NOW]：\n${bgText}`).toBeTruthy();

	const memberState = buildMemberState({
		member: team.members.m1!,
		team,
		statuses: [],
		parentBoard: "根看板基线",
		parentBoardLabel: "root board",
		board: "部门看板基线",
		notes: "交接笔记",
		facts: "- 已完成 A",
		tasks: [{ taskId: "t-m1", assigner: "boss", assignerLabel: "boss", text: "带队实现", state: "active", plan: activePlan }],
	});
	const mText = memberState.state;
	const mTeam = mText.indexOf("[TEAM]");
	const mBoard = mText.indexOf("[BOARD]");
	const mNotes = mText.indexOf("[NOTES]");
	const mFacts = mText.indexOf("[FACTS]");
	const mTasks = mText.indexOf("[TASKS");
	const mPlan = mText.indexOf("[PLAN]");
	expect(
		mTeam >= 0 && mTeam < mBoard && mBoard < mNotes && mNotes < mFacts && mFacts < mTasks && mTasks < mPlan,
		`成员排布应为 [TEAM] -> [BOARD] -> [NOTES] -> [FACTS] -> [TASKS] -> [PLAN]：\n${mText}`,
	).toBeTruthy();

	// Updating [PLAN] must not drift scope or lazyScope for Boss or Member
	const updatedPlan = { ...activePlan, steps: [{ title: "调研", status: "done" as const }, { title: "实现", status: "done" as const }, { title: "验证", status: "in_progress" as const }], revision: 2 };
	const bossUpdated = buildStewardState({
		task: "统一排布",
		team,
		statuses: [],
		board: "根看板基线",
		paused: true,
		bossTasks: [{ taskId: "t-root", assigner: "user", assignerLabel: "用户", text: "重构看板", state: "active", plan: updatedPlan }],
	});
	expect(bossUpdated!.scope === bossState!.scope && bossUpdated!.lazyScope === bossState!.lazyScope, "Boss 更新 [PLAN] 不得改变 scope/lazyScope").toBeTruthy();
	const memberUpdated = buildMemberState({
		member: team.members.m1!,
		team,
		statuses: [],
		parentBoard: "根看板基线",
		parentBoardLabel: "root board",
		board: "部门看板基线",
		notes: "交接笔记",
		facts: "- 已完成 A",
		tasks: [{ taskId: "t-m1", assigner: "boss", assignerLabel: "boss", text: "带队实现", state: "active", plan: updatedPlan }],
	});
	expect(memberUpdated.scope === memberState.scope && memberUpdated.lazyScope === memberState.lazyScope, "成员更新 [PLAN] 不得改变 scope/lazyScope").toBeTruthy();
});

it("部门看板解散与召回：有成员解散存档并随整部门召回恢复，空部门解散同样清理且不留给新建同名部门", async () => {
	const { loadTeam, saveTeam, hireMembers, readDepartmentBoard, writeDepartmentBoard } = __load0;
	const { saveDepartmentBoardSnapshot, takeDepartmentBoardSnapshot } = __load12;
	const { dir, paths } = freshProject("dept-board-dissolve-recall");
	try {
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "林舟", role: "manager", department: "研发部" },
			{ name: "w1", codename: "阿岩", role: "worker", department: "研发部" },
		]);
		team.departments = [
			{ name: "研发部", manager: "m1", members: ["m1", "w1"] },
			{ name: "空部门", manager: "", members: [] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		rt.pool.abort = async () => {};
		rt.pool.rebindRole = async () => true;
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		try {
			// 1) Dissolving an empty department must clean its board too, leaving nothing behind for a later same-named department
			writeDepartmentBoard(paths, "空部门", "# 旧空部门看板\n旧内容");
			const emptyRes = await rt.suspendDepartment("空部门");
			expect(emptyRes.ok, `解散空部门应成功：${emptyRes.message}`).toBeTruthy();
			expect(readDepartmentBoard(paths, "空部门"), "解散空部门后活跃看板应已清理").toBe("");

			// 2) Dissolving a department with members: the board is archived and the active file cleared, and recalling the whole department restores it automatically with members seeing it immediately
			const boardText = "# 研发排期\n先收口分形看板与嵌套工作树";
			writeDepartmentBoard(paths, "研发部", boardText);
			const dissolved = await rt.suspendDepartment("研发部", "暂离测试");
			expect(dissolved.ok && dissolved.archive, `解散研发部应成功并产出归档：${dissolved.message}`).toBeTruthy();
			expect(readFileSync(String(dissolved.archive), "utf8").includes("先收口分形看板与嵌套工作树"), "部门解散归档应包含部门看板快照").toBeTruthy();
			expect(readDepartmentBoard(paths, "研发部"), "解散后活跃部门看板应清理，新建同名部门不会误继承").toBe("");

			const recalled = await rt.recall("研发部", { department: true });
			expect(recalled.ok, `窗口内整部门召回应成功：${recalled.message}`).toBeTruthy();
			expect(readDepartmentBoard(paths, "研发部"), `整部门召回后应恢复原部门看板，实际：${readDepartmentBoard(paths, "研发部")}`).toBe(boardText);
			expect(rt.memberContextOf("w1")?.state.includes("先收口分形看板与嵌套工作树"), "召回后成员上下文应立即可见恢复后的部门看板").toBeTruthy();

			// 3) A stale snapshot must not be restored and should be cleaned up
			const now = Date.now();
			saveDepartmentBoardSnapshot(paths, "过期部", "旧内容", now - 1000);
			expect(takeDepartmentBoardSnapshot(paths, "过期部", now), "超过召回截止时间的看板快照不应恢复").toBe(undefined);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("suspend：部门快照 rename 失败只清理本次 tmp，旧目标与原始错误都保留", async () => {
	const { saveDepartmentBoardSnapshot, departmentBoardSnapshotFile } = __load12;
	const { dir, paths } = freshProject("suspend-snapshot-tmp");
	try {
		// Write a real file first to get its path, then replace the target with a directory: rename file->directory always fails, so the fault is reproducible.
		const file = saveDepartmentBoardSnapshot(paths, "qa", "旧快照", 1000);
		expect(readFileSync(file, "utf8").includes("旧快照"), "前置：快照应已落盘").toBeTruthy();
		expect(file, "前置：落盘路径应是登记的归档路径").toBe(departmentBoardSnapshotFile(paths, "qa"));
		rmSync(file);
		mkdirSync(file, { recursive: true });
		let failed;
		try {
			saveDepartmentBoardSnapshot(paths, "qa", "新快照", 2000);
		} catch (error) {
			failed = error;
		}
		expect(failed, "目标被目录占住时写入必须失败（旧码 rename 抛错但留下 tmp）").toBeTruthy();
		expect(statSync(file).isDirectory(), "写失败不得动旧目标").toBeTruthy();
		expect(!readdirSync(paths.archive).some((name) => name.endsWith(".tmp")), `rename 失败不得残留 tmp：${JSON.stringify(readdirSync(paths.archive))}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("注入缓存：截断线之后的正文改动不改变块内容，就不该漂移 scope/lazyScope（白丢前缀缓存）", async () => {
	buildMemberState
	// The injection block renders only the first N characters after truncation (board 600 / notes 800 / task body 1200). If the fingerprint used the untruncated text,
	// a change past the cut would make scope judge a "strongly consistent change" and LiveContext re-anchor at once, while not a single character of the block changed.
	const team: Team = {
		version: 1,
		createdAt: "",
		root: "/tmp",
		departments: [{ name: "fix", manager: "m1", members: ["w1"] }],
		members: {
			m1: { name: "m1", codename: "老周", role: "manager", department: "fix", hiredAt: "", sessionFile: "", generation: 1 },
			w1: { name: "w1", codename: "阿岩", role: "worker", department: "fix", hiredAt: "", sessionFile: "", generation: 1 },
		},
	};
	const statuses = [{ name: "w1", state: "running", lastEventAt: 1, taskId: "t-sub" }];

	// Same total length, different content past the cut: neither the visible prefix nor the "N chars total" hint in the block changes.
	const withTail = (prefixLen: number, total: number, ch: string) => "a".repeat(prefixLen) + ch.repeat(total - prefixLen);
	const plain = (text: string, cut: number) => text.slice(0, cut);

	// 1) Boss [BOARD]: truncated at 800 characters.
	const boardA = withTail(800, 900, "b");
	const boardB = withTail(800, 900, "c");
	expect(plain(boardA, 800) === plain(boardB, 800) && boardA.length === boardB.length, "前置：黑板可见前缀与总长一致").toBeTruthy();
	const bossA = buildStewardState({ task: "巡检", team, statuses, board: boardA, bossTasks: [{ taskId: "t-root", assigner: "user", assignerLabel: "用户", text: "巡检全仓", state: "active" }] });
	const bossB = buildStewardState({ task: "巡检", team, statuses, board: boardB, bossTasks: [{ taskId: "t-root", assigner: "user", assignerLabel: "用户", text: "巡检全仓", state: "active" }] });
	expect(bossA!.state, "前置：Boss 块内容应逐字相同").toBe(bossB!.state);
	expect(bossA!.scope, "Boss 强一致 scope 不该因黑板截断线后的改动而变").toBe(bossB!.scope);
	expect(bossA!.lazyScope, `Boss lazyScope 不该因黑板截断线后的改动而变：${bossA!.lazyScope} ≠ ${bossB!.lazyScope}`).toBe(bossB!.lazyScope);

	// 2) Leaf member [BOARD] / [NOTES] / Current body: truncated at 800 / 800 / 1200 characters.
	const memberInput = (over: { text?: string } & Record<string, unknown> = {}) => ({
		member: team.members.w1!,
		team,
		tasks: [{ taskId: "t-sub", assigner: "boss", assignerLabel: "boss", text: (over.text as string | undefined) ?? "改接口", state: "active" }],
		...over,
	});
	const memberA = buildMemberState(memberInput({ board: boardA }));
	const memberB = buildMemberState(memberInput({ board: boardB }));
	expect(memberA.state, "前置：成员块内容应逐字相同").toBe(memberB.state);
	expect(memberA.scope, "成员 scope 不该因黑板截断线后的改动而变").toBe(memberB.scope);
	expect(memberA.lazyScope, "成员 lazyScope 不该因黑板截断线后的改动而变").toBe(memberB.lazyScope);

	// 2b) Sitting manager dual [BOARD]: superior board truncated at 800 (strong scope), own department board truncated at 400 (lazyScope).
	const ownBoardA = withTail(400, 500, "x");
	const ownBoardB = withTail(400, 500, "y");
	const mgrBase = {
		member: team.members.m1!,
		team,
		statuses,
		tasks: [{ taskId: "t-mgr", assigner: "boss", assignerLabel: "boss", text: "统筹", state: "active" as const }],
	};
	const mgrSupA = buildMemberState({ ...mgrBase, parentBoard: boardA, parentBoardLabel: "root board", board: ownBoardA });
	const mgrSupB = buildMemberState({ ...mgrBase, parentBoard: boardB, parentBoardLabel: "root board", board: ownBoardB });
	expect(mgrSupA.state, "前置：部长双看板截断线后改动块内容应逐字相同").toBe(mgrSupB.state);
	expect(mgrSupA.scope, "部长上级看板 800 字截断线后改动不该漂移 scope").toBe(mgrSupB.scope);
	expect(mgrSupA.lazyScope, "部长本部门看板 400 字截断线后改动不该漂移 lazyScope").toBe(mgrSupB.lazyScope);
	expect(mgrSupA.state.includes("900 chars total") && mgrSupA.state.includes("500 chars total"), `部长双看板应分别按 800 / 400 字截断提示：\n${mgrSupA.state}`).toBeTruthy();

	const notesA = withTail(800, 900, "d");
	const notesB = withTail(800, 900, "e");
	const notesLeft = buildMemberState(memberInput({ notes: notesA }));
	const notesRight = buildMemberState(memberInput({ notes: notesB }));
	expect(notesLeft.state, "前置：成员笔记块内容应逐字相同").toBe(notesRight.state);
	expect(notesLeft.scope, "成员 scope 不该因笔记截断线后的改动而变").toBe(notesRight.scope);

	const textA = withTail(1200, 1300, "f");
	const textB = withTail(1200, 1300, "g");
	const taskLeft = buildMemberState(memberInput({ text: textA }));
	const taskRight = buildMemberState(memberInput({ text: textB }));
	expect(taskLeft.state, "前置：成员任务正文块内容应逐字相同").toBe(taskRight.state);
	expect(taskLeft.scope, "成员 scope 不该因任务正文截断线后的改动而变").toBe(taskRight.scope);
});

it("注入缓存：指纹只跟「真正渲染进块里」的字段走（Boss [TASKS] 1200 / 成员 Next 120 / 省略条目零渲染）", async () => {
	buildMemberState
	const team: Team = {
		version: 1,
		createdAt: "",
		root: "/tmp",
		departments: [{ name: "fix", manager: "m1", members: ["w1"] }],
		members: {
			m1: { name: "m1", codename: "老周", role: "manager", department: "fix", hiredAt: "", sessionFile: "", generation: 1 },
			w1: { name: "w1", codename: "阿岩", role: "worker", department: "fix", hiredAt: "", sessionFile: "", generation: 1 },
		},
	};
	const statuses = [{ name: "w1", state: "running", lastEventAt: 1, taskId: "t-sub" }];
	// Equal-length replacement in the tail: the length and the visible prefix stay the same (nor does the "N chars total" in the truncation hint).
	const swapTail = (text: string, at: number, ch: string) => text.slice(0, at) + ch.repeat(text.length - at);

	// 1) Boss [TASKS]: the body renders at 1200, and an equal-length replacement starting at byte 1201 of a 1252-byte body leaves the block identical and lazyScope unchanged.
	const bossTasksTextA = "a".repeat(1200) + "bbb".repeat(17) + "z";
	const bossTasksTextB = swapTail(bossTasksTextA, 1200, "y");
	expect(bossTasksTextA.length === bossTasksTextB.length && bossTasksTextA.slice(0, 1200) === bossTasksTextB.slice(0, 1200), "前置：Boss 任务正文可见前缀与总长一致").toBeTruthy();
	const bossTask = (text: string): MemberTaskEntry => ({ taskId: "t-root", assigner: "user", assignerLabel: "用户", text, state: "active" });
	const bossLeft = buildStewardState({ task: "巡检", team, statuses, bossTasks: [bossTask(bossTasksTextA)] });
	const bossRight = buildStewardState({ task: "巡检", team, statuses, bossTasks: [bossTask(bossTasksTextB)] });
	expect(bossLeft!.state, "前置：Boss [TASKS] 块内容应逐字相同").toBe(bossRight!.state);
	expect(bossLeft!.lazyScope, `Boss lazyScope 不该因 [TASKS] 截断线后的改动而变：${bossLeft!.lazyScope} ≠ ${bossRight!.lazyScope}`).toBe(bossRight!.lazyScope);

	// 2) Member Next: only the title or the first 120 characters of the goal are rendered; an equal-length replacement starting at byte 150 of the queued body leaves the block identical and scope unchanged.
	const queuedA = "b".repeat(300);
	const queuedB = swapTail(queuedA, 150, "c");
	const memberInput = (tasks: MemberTaskEntry[]) => ({ member: team.members.w1!, team, tasks });
	const memberTask = (id: string, text: string, state: TaskLifecycleState): MemberTaskEntry => ({ taskId: id, assigner: "boss", assignerLabel: "boss", text, state });
	const nextLeft = buildMemberState(
		memberInput([memberTask("t-cur", "改接口", "active"), memberTask("t-next", queuedA, "queued")]),
	);
	const nextRight = buildMemberState(
		memberInput([memberTask("t-cur", "改接口", "active"), memberTask("t-next", queuedB, "queued")]),
	);
	expect(nextLeft.state, "前置：成员 Next 行应逐字相同").toBe(nextRight.state);
	expect(nextLeft.scope, `成员 scope 不该因 Next 未渲染的正文改动而变：${nextLeft.scope} ≠ ${nextRight.scope}`).toBe(nextRight.scope);

	// 3) The omitted third entry: the block keeps only the "N other tasks omitted" count, so body/title changes must not drift.
	const omittedLeft = buildMemberState(
		memberInput([memberTask("t-cur", "改接口", "active"), memberTask("t-next", "补测试", "queued"), memberTask("t-3rd", queuedA, "queued")]),
	);
	const omittedRight = buildMemberState(
		memberInput([memberTask("t-cur", "改接口", "active"), memberTask("t-next", "补测试", "queued"), memberTask("t-3rd", queuedB, "queued")]),
	);
	expect(omittedLeft.state, "前置：省略条目行应逐字相同").toBe(omittedRight.state);
	expect(omittedLeft.scope, `成员 scope 不该因被省略条目的正文而变：${omittedLeft.scope} ≠ ${omittedRight.scope}`).toBe(omittedRight.scope);
});

it("注入缓存：槽位口径 = [...active, ...queued] 前两条（queued-only 与混合顺序）", async () => {
	buildMemberState
	const team: Team = {
		version: 1,
		createdAt: "",
		root: "/tmp",
		departments: [{ name: "fix", manager: "m1", members: ["w1"] }],
		members: {
			m1: { name: "m1", codename: "老周", role: "manager", department: "fix", hiredAt: "", sessionFile: "", generation: 1 },
			w1: { name: "w1", codename: "阿岩", role: "worker", department: "fix", hiredAt: "", sessionFile: "", generation: 1 },
		},
	};
	const statuses = [{ name: "w1", state: "running", lastEventAt: 1, taskId: "q1" }];
	const swapTail = (text: string, at: number, ch: string) => text.slice(0, at) + ch.repeat(text.length - at);
	const memberTask = (id: string, text: string, state: TaskLifecycleState, over: Record<string, unknown> = {}): MemberTaskEntry => ({ taskId: id, assigner: "boss", assignerLabel: "boss", text, state, ...over });
	const memberInput = (tasks: MemberTaskEntry[]) => ({ member: team.members.w1!, team, tasks });
	const bossTask = (id: string, text: string, state: TaskLifecycleState, over: Record<string, unknown> = {}): MemberTaskEntry => ({ taskId: id, assigner: "user", assignerLabel: "用户", text, state, ...over });
	const bossTasks = (tasks: MemberTaskEntry[]) => buildStewardState({ task: "巡检", team, statuses, bossTasks: tasks });

	// parentTaskId is rendered for Current only, not for Next: use it as the discriminator for "who occupies which slot".
	const long = "a".repeat(1300);

	// 1) Member queued-only [q1, q2]: Current=q1 (parentTaskId enters the fingerprint), Next=q2 (only the first 120 characters / the title are rendered).
	const memberQueuedOnly = (mutate: (tasks: MemberTaskEntry[]) => void) => {
		const tasks = [memberTask("q1", long, "queued"), memberTask("q2", long, "queued")];
		mutate(tasks);
		return buildMemberState(memberInput(tasks));
	};
	const q1Parent = memberQueuedOnly((tasks) => {
		tasks[0]!.parentTaskId! = "t-parent-1";
	});
	expect(memberQueuedOnly(() => {}).scope, "queued-only 时 q1 是 Current：改它的 parentTaskId 必须让 scope 失效").not.toBe(q1Parent.scope);
	const q2Parent = memberQueuedOnly((tasks) => {
		tasks[1]!.parentTaskId! = "t-parent-2";
	});
	expect(memberQueuedOnly(() => {}).scope, "queued-only 时 q2 是 Next：parentTaskId 不渲染，不该漂移 scope").toBe(q2Parent.scope);
	const q2Title = memberQueuedOnly((tasks) => {
		tasks[1]!.title! = "换个标题";
	});
	expect(memberQueuedOnly(() => {}).scope, "q2 的标题是 Next 的渲染物，改它必须失效").not.toBe(q2Title.scope);
	const q1Tail = memberQueuedOnly((tasks) => {
		tasks[0]!.text! = swapTail(long, 1200, "z");
	});
	expect(memberQueuedOnly(() => {}).scope, "q1 作 Current 时正文按 1200 渲染：截断线后改动不漂移").toBe(q1Tail.scope);

	// 2) Boss queued-only: same rule ([TASKS] and formatMemberTasks share the slots).
	const bossQueuedOnly = (mutate: (tasks: MemberTaskEntry[]) => void) => {
		const tasks = [bossTask("q1", long, "queued"), bossTask("q2", long, "queued")];
		mutate(tasks);
		return bossTasks(tasks);
	};
	expect(bossQueuedOnly(() => {})!.lazyScope!, "Boss queued-only 时 q1 是 Current：parentTaskId 必须入 lazyScope").not.toBe(bossQueuedOnly((tasks) => {
		tasks[0]!.parentTaskId! = "t-parent-1";
	})!.lazyScope!);
	expect(bossQueuedOnly(() => {})!.lazyScope!, "Boss queued-only 时 q2 是 Next：parentTaskId 不该入 lazyScope").toBe(bossQueuedOnly((tasks) => {
		tasks[1]!.parentTaskId! = "t-parent-2";
	})!.lazyScope!);

	// 3) Mixed order [q0 queued, a1 active, a2 active, q3 queued]: all actives first, Current=a1, Next=a2, and q0/q3 leave only the omitted count.
	const mixed = (mutate: (tasks: MemberTaskEntry[]) => void) => {
		const tasks = [
			bossTask("q0", long, "queued"),
			bossTask("a1", long, "active"),
			bossTask("a2", "补测试", "active"),
			bossTask("q3", long, "queued"),
		];
		mutate(tasks);
		return bossTasks(tasks);
	};
	const mixedBase = mixed(() => {});
	expect(mixedBase!.lazyScope, "混合顺序：active 排在 queued 前，a1 是 Current").not.toBe(mixed((tasks: MemberTaskEntry[]) => {
		tasks[1]!.parentTaskId = "t-parent-a1";
	})!.lazyScope!);
	expect(mixedBase!.lazyScope, "混合顺序：a2 是 Next，parentTaskId 不渲染").toBe(mixed((tasks: MemberTaskEntry[]) => {
		tasks[2]!.parentTaskId = "t-parent-a2";
	})!.lazyScope!);
	expect(mixedBase!.lazyScope, "混合顺序：q0/q3 被省略，正文与标题都不入 lazyScope").toBe(mixed((tasks: MemberTaskEntry[]) => {
		tasks[0]!.text = swapTail(long, 10, "y");
		tasks[3]!.title = "改个标题";
	})!.lazyScope!);
});

it("注入缓存：指纹与「实际渲染物」逐项对齐（Next 120 / 省略条目 / 返工与 GOAL/NOTES 无字数提示）", async () => {
	buildMemberState
	const team: Team = {
		version: 1,
		createdAt: "",
		root: "/tmp",
		departments: [{ name: "fix", manager: "m1", members: ["w1"] }],
		members: {
			m1: { name: "m1", codename: "老周", role: "manager", department: "fix", hiredAt: "", sessionFile: "", generation: 1 },
			w1: { name: "w1", codename: "阿岩", role: "worker", department: "fix", hiredAt: "", sessionFile: "", generation: 1 },
		},
	};
	const statuses = [{ name: "w1", state: "running", lastEventAt: 1, taskId: "t-cur" }];
	const swapTail = (text: string, at: number, ch: string) => text.slice(0, at) + ch.repeat(text.length - at);
	const samePrefix = (a: string, b: string, cut: number) => a.slice(0, cut) === b.slice(0, cut) && a.length === b.length;

	// 1) Boss Next: the first 120 characters of the goal are the whole visible content; an equal-length replacement starting at byte 150 leaves lazyScope unchanged.
	const bossNextA = "q".repeat(300);
	const bossNextB = swapTail(bossNextA, 150, "r");
	const bossTasks = (queuedText: string) => [
		{ taskId: "t-cur", assigner: "user", assignerLabel: "用户", text: "巡检全仓", state: "active" },
		{ taskId: "t-next", assigner: "user", assignerLabel: "用户", text: queuedText, state: "queued" },
	];
	const bossNextLeft = buildStewardState({ task: "巡检", team, statuses, bossTasks: bossTasks(bossNextA) });
	const bossNextRight = buildStewardState({ task: "巡检", team, statuses, bossTasks: bossTasks(bossNextB) });
	expect(samePrefix(bossNextA, bossNextB, 120), "前置：Next 可见首行同长同前缀").toBeTruthy();
	expect(bossNextLeft!.state, "前置：Boss 块内容应逐字相同").toBe(bossNextRight!.state);
	expect(bossNextLeft!.lazyScope, `Boss lazyScope 不该因 Next 未渲染的正文改动而变：${bossNextLeft!.lazyScope} ≠ ${bossNextRight!.lazyScope}`).toBe(bossNextRight!.lazyScope);

	// 2) Boss's omitted third entry: the block keeps only the omission line, so neither body nor title may enter lazyScope.
	const bossOmitted = (thirdText: string, thirdTitle: string) => [
		{ taskId: "t-cur", assigner: "user", assignerLabel: "用户", text: "巡检全仓", state: "active" },
		{ taskId: "t-next", assigner: "user", assignerLabel: "用户", text: "补测试", state: "queued" },
		{ taskId: "t-3rd", assigner: "user", assignerLabel: "用户", text: thirdText, state: "queued", ...(thirdTitle ? { title: thirdTitle } : {}) },
	];
	const bossOmittedLeft = buildStewardState({ task: "巡检", team, statuses, bossTasks: bossOmitted(bossNextA, "") });
	const bossOmittedRight = buildStewardState({ task: "巡检", team, statuses, bossTasks: bossOmitted(swapTail(bossNextA, 10, "s"), "改个标题") });
	expect(bossOmittedLeft!.state, "前置：省略行应逐字相同").toBe(bossOmittedRight!.state);
	expect(bossOmittedLeft!.lazyScope, `Boss lazyScope 不该因被省略条目的正文/标题而变：${bossOmittedLeft!.lazyScope} ≠ ${bossOmittedRight!.lazyScope}`).toBe(bossOmittedRight!.lazyScope);

	// 3) title / parentTaskId / parentTitle of entries omitted for a member: none of them appears in the block.
	const memberTask = (id: string, text: string, state: TaskLifecycleState, over: Record<string, unknown> = {}): MemberTaskEntry => ({ taskId: id, assigner: "boss", assignerLabel: "boss", text, state, ...over });
	const memberInput = (tasks: MemberTaskEntry[]) => ({ member: team.members.w1!, team, tasks });
	const omittedMember = (over: Record<string, unknown>) =>
		memberInput([memberTask("t-cur", "改接口", "active"), memberTask("t-next", "补测试", "queued"), memberTask("t-3rd", "跑迁移", "queued", over)]);
	const omittedLeft = buildMemberState(omittedMember({}));
	const omittedRight = buildMemberState(omittedMember({ title: "换个标题", parentTaskId: "t-parent-2", parentTitle: "上级二号" }));
	expect(omittedLeft.state, "前置：成员块内容应逐字相同（省略条目只剩计数）").toBe(omittedRight.state);
	expect(omittedLeft.scope, `成员 scope 不该因被省略条目的 title/parentTaskId 而变：${omittedLeft.scope} ≠ ${omittedRight.scope}`).toBe(omittedRight.scope);
	expect(omittedLeft.lazyScope, `成员 lazyScope 不该因被省略条目的 parentTitle 而变：${omittedLeft.lazyScope} ≠ ${omittedRight.lazyScope}`).toBe(omittedRight.lazyScope);

	// 4) Current's latest rework requirement: the truncation hint says only "truncated" plus a get_task pointer, no total count — same-side length changes are stable, cross-line visible changes still invalidate.
	const reworkState = (text: string) => buildMemberState(memberInput([memberTask("t-cur", "改接口", "active", { lastReworkText: text })]));
	const reworkA = "w".repeat(1252);
	const reworkLeft = reworkState(reworkA);
	const reworkRight = reworkState(`${reworkA}zzzz`);
	expect(reworkLeft.state, "前置：返工要求块内容应逐字相同（无字数提示、可见前缀同长）").toBe(reworkRight.state);
	expect(reworkLeft.scope, `成员 scope 不该因返工要求的总字数变化而变：${reworkLeft.scope} ≠ ${reworkRight.scope}`).toBe(reworkRight.scope);
	// Crossing the 1200 cut replaces the last character with "…" and adds a hint line, so the visible text changed and scope must invalidate.
	const reworkFull = reworkState("w".repeat(1200));
	const reworkOver = reworkState("w".repeat(1201));
	expect(reworkFull.state !== reworkOver.state && reworkFull.scope !== reworkOver.scope, "返工正文跨过 1200 截断线：末位换成「…」且多出截断提示，scope 必须失效").toBeTruthy();
	// A line boundary crossing the cut: a full 1200-character line is not truncated, but one extra line is dropped and a hint line added, so scope must invalidate too.
	const reworkLineUnder = reworkState("w".repeat(1200));
	const reworkLineOver = reworkState(`${"w".repeat(1200)}\nh`);
	expect(reworkLineUnder.scope, "行边界跨过 1200 截断线新增提示行，scope 必须失效").not.toBe(reworkLineOver.scope);

	// 5) A change in the visible truncation hint must still invalidate: the "N chars total" in the Current body is visible text.
	const bodyA = "x".repeat(1252);
	const bodyB = `${bodyA}yyyy`;
	const bodyLeft = buildMemberState(memberInput([memberTask("t-cur", bodyA, "active")]));
	const bodyRight = buildMemberState(memberInput([memberTask("t-cur", bodyB, "active")]));
	expect(bodyLeft.state !== bodyRight.state && bodyLeft.scope !== bodyRight.scope, "「共 N 字」提示变化必须让 scope 失效").toBeTruthy();

	// 6) Boss [GOAL]: the hint says only "truncated" without a count — invalidate when crossing the cut, and ignore only the total count when already truncated on the same side.
	const goalState = (text: string) => buildStewardState({ task: text, team, statuses, bossTasks: [] });
	const goalA = "g".repeat(302);
	const goalLeft = goalState(goalA);
	const goalRight = goalState(`${goalA}hh`);
	expect(goalLeft!.state, "前置：[GOAL] 截断后可见正文与「已截断」提示应逐字相同").toBe(goalRight!.state);
	expect(goalLeft!.lazyScope, `Boss lazyScope 不该因同侧目标总字数变化而变：${goalLeft!.lazyScope} ≠ ${goalRight!.lazyScope}`).toBe(goalRight!.lazyScope);
	// A line boundary crossing the cut: a full 300-character line is not truncated, but an extra line is dropped -> the visible body is identical and only the "truncated" hint line appears.
	const goalUnder = goalState("g".repeat(300));
	const goalOver = goalState(`${"g".repeat(300)}\nh`);
	expect(goalOver!.state.replace("… [truncated; full goal: get_task()]\n", ""), "前置：跨线只新增「已截断」提示行，可见正文不变").toBe(goalUnder!.state);
	expect(goalUnder!.lazyScope, "跨过截断线新增「已截断」提示行，lazyScope 必须失效").not.toBe(goalOver!.lazyScope);

	// 7) Member [NOTES]: the hint likewise says only "truncated"; invalidate across the cut and ignore only the total count on the same side.
	const notesState = (notes: string | undefined) => buildMemberState({ ...memberInput([memberTask("t-cur", "改接口", "active")]), notes });
	const notesLeft = notesState(undefined);
	const notesA = "n".repeat(802);
	const notesOne = notesState(notesA);
	const notesTwo = notesState(`${notesA}oo`);
	expect(notesOne.state, "前置：笔记可见内容应逐字相同").toBe(notesTwo.state);
	expect(notesOne.scope, `成员 scope 不该因同侧笔记总字数变化而变：${notesOne.scope} ≠ ${notesTwo.scope}`).toBe(notesTwo.scope);
	const notesUnder = notesState("n".repeat(800));
	const notesOver = notesState(`${"n".repeat(800)}\nz`);
	expect(notesOver.state.includes("[truncated") && !notesUnder.state.includes("[truncated"), "前置：跨线只新增「已截断」提示行").toBeTruthy();
	expect(notesOver.state.replace(/\n… \[truncated.*/, ""), "前置：跨线时笔记可见正文逐字相同").toBe(notesUnder.state);
	expect(notesUnder.scope, "跨过截断线新增「已截断」提示行，scope 必须失效").not.toBe(notesOver.scope);
	expect(notesLeft.scope, "前置：笔记正文本身必须仍在指纹里").not.toBe(notesOne.scope);
});

it("缓存：成员 report(done) 与 finish_task(done) 纯任务收敛原地保缓存不重锚；新单/改契约/返工/取消/切目录立刻重锚", async () => {
	buildMemberState
	const { LiveContext } = __load5;
	const { attachMemberCwdBlock } = __load6;

	const team: Team = {
		version: 1,
		createdAt: "",
		root: "/tmp/proj",
		departments: [{ name: "质量部", manager: "m1", members: ["m1", "r1"] }],
		members: {
			m1: { name: "m1", codename: "阿岚", role: "manager", department: "质量部", hiredAt: "", sessionFile: "", generation: 1 },
			r1: { name: "r1", codename: "小满", role: "reviewer", department: "质量部", hiredAt: "", sessionFile: "", generation: 1 },
		},
	};
	const mkTask = (taskId: string, state: TaskLifecycleState, text = `复审 ${taskId}`, extra: Record<string, unknown> = {}): MemberTaskEntry => ({
		taskId,
		assigner: "m1",
		assignerLabel: "阿岚",
		state,
		text,
		...extra,
	});
	const block = (tasks: MemberTaskEntry[], opts: { cwd?: string; reanchor?: boolean } & Record<string, unknown> = {}) =>
		attachMemberCwdBlock(
			buildMemberState({
				member: team.members.r1,
				team,
				board: "质量基线",
				tasks,
				...(opts.reanchor ? { reanchor: true } : {}),
			}),
			opts.cwd ?? "/tmp/proj",
		);

	const live = new LiveContext();
	const baseMsgs = [{ role: "user", content: "开始复审" }];
	// 1) Anchor 3 parallel review tasks in the first turn
	live.apply("r1", baseMsgs, block([mkTask("t1", "active"), mkTask("t2", "active"), mkTask("t3", "active")]));
	const afterReport1 = [...baseMsgs, { role: "assistant", content: "report done t1" }];
	// 2) Consecutive submissions t1 -> t2 -> t3 plus the supervisor closing instantly: pure task convergence must not re-anchor and break the cache
	live.apply("r1", afterReport1, block([mkTask("t1", "pending_review"), mkTask("t2", "active"), mkTask("t3", "active")]));
	expect(!live.didReanchor("r1"), "多单并行交卷 t1（进入 pending_review）不得触发重锚").toBeTruthy();

	const afterFinish1 = [...afterReport1, { role: "assistant", content: "continue t2" }];
	live.apply("r1", afterFinish1, block([mkTask("t2", "active"), mkTask("t3", "active")]));
	expect(!live.didReanchor("r1"), "主管 finish_task(done) 移除已交卷 t1 不得触发重锚").toBeTruthy();

	const afterReportAll = [...afterFinish1, { role: "assistant", content: "report done t2 & t3" }];
	live.apply("r1", afterReportAll, block([mkTask("t2", "pending_review"), mkTask("t3", "pending_review")]));
	expect(!live.didReanchor("r1"), "全部活跃单交卷收敛为空不得在收尾轮触发重锚").toBeTruthy();

	const afterFinishAll = [...afterReportAll, { role: "assistant", content: "closing sentence" }];
	live.apply("r1", afterFinishAll, block([]));
	expect(!live.didReanchor("r1"), "全部结单转空闲（无 reanchor）不得在收尾轮触发重锚").toBeTruthy();

	// 3) Dispatch a new task t4: the new taskId is not in the original set, so it must re-anchor immediately
	const afterNewTask = [...afterFinishAll, { role: "user", content: "新任务 t4" }];
	live.apply("r1", afterNewTask, block([mkTask("t4", "active")]));
	expect(live.didReanchor("r1"), "新派任务 t4 必须立刻重锚").toBeTruthy();

	// 4) Contract revision / rework: the contract fingerprint changes, so it must re-anchor immediately
	const afterRework = [...afterNewTask, { role: "user", content: "返工 t4" }];
	live.apply("r1", afterRework, block([mkTask("t4", "active", "复审 t4", { lastReworkText: "补查边界" })]));
	expect(live.didReanchor("r1"), "rework 写入 lastReworkText 必须立刻重锚").toBeTruthy();

	// 5) Cancellation (reanchor: true): it must re-anchor immediately even when the task set converges to empty
	const afterCancel = [...afterRework, { role: "user", content: "取消 t4" }];
	live.apply("r1", afterCancel, block([], { reanchor: true }));
	expect(live.didReanchor("r1"), "finish_task(cancelled) 带 reanchor:true 必须立刻重锚").toBeTruthy();

	// 6) Switching the working directory (worktree): a cwd change enters taskScopeBase, so it must re-anchor immediately
	live.apply("r1", afterCancel, block([mkTask("t5", "active")], { cwd: "/tmp/proj" }));
	const afterCwd = [...afterCancel, { role: "assistant", content: "working" }];
	live.apply("r1", afterCwd, block([mkTask("t5", "active")], { cwd: "/tmp/proj-wt" }));
	expect(live.didReanchor("r1"), "切换工作目录必须立刻重锚").toBeTruthy();
});
