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
// 旧脚本用裸字面量传 team/statuses，字段被放宽成 string；这里在测试侧收口成一次宽松转换。
const buildStewardState = (input: Record<string, unknown>) =>
	buildStewardStateImpl(input as unknown as Parameters<typeof buildStewardStateImpl>[0]);
const buildMemberState = (input: Record<string, unknown>) =>
	__load3.buildMemberState(input as unknown as Parameters<typeof __load3.buildMemberState>[0]);
const __ctx = { DEFAULT_CONFIG, freshProject, StewardRuntime, hireMembers, loadTeam, saveTeam, runStewardCommand };

import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";

// ---- 指标 / 用量 / 看板作用域 / 注入缓存（下半域） ----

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
	// 保持对 e2e-tui.py 正则 `(\S+)\((\S+)\)\s+(\d+) tok` 的兼容。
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

	// 回到已记录过的 A：只补 25 tok / $0.0025，而不是把 A 的 125 再整段计入。
	const revisitA = a.syncBossUsage("sess-a", snapshot(125));
	expect(revisitA?.usage.total === 325 && Math.abs(revisitA.cost - 0.0325) < 1e-9, `回访旧会话应只补增量（期望 325 tok / $0.0325）：${JSON.stringify(revisitA)}`).toBeTruthy();
	// 同会话统计无新增时不得重复计数。
	const sameA = a.syncBossUsage("sess-a", snapshot(125));
	expect(sameA?.usage.total === 325 && Math.abs(sameA.cost - 0.0325) < 1e-9, `同会话无新增不得重复计数：${JSON.stringify(sameA)}`).toBeTruthy();

	// 重载后（新 StewardRuntime）回访已记录会话仍只补增量。
	const reloaded = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	const reloadA = reloaded.syncBossUsage("sess-a", snapshot(125));
	expect(reloadA?.usage.total === 325 && Math.abs(reloadA.cost - 0.0325) < 1e-9, `重载后回访 A 不应重复累计：${JSON.stringify(reloadA)}`).toBeTruthy();
	const growB = reloaded.syncBossUsage("sess-b", snapshot(260));
	expect(growB?.usage.total === 385 && Math.abs(growB.cost - 0.0385) < 1e-9, `重载后 B 增长 60 应只补增量（期望 385 tok / $0.0385）：${JSON.stringify(growB)}`).toBeTruthy();

	// 兼容旧 team.json：直接写一份旧形态夹具（没有 bossSessions，只有最近一条 bossSession 水位线）。
	// 旧实现回到 sess-old 时会把它的 150 整段再加一遍（275），新实现只补 25。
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
	// 扩展内部的运行时只在命令/工具路径创建，patch start 抓实例。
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
	// 内存会话：有 getSessionId，没有 session file。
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
	// 模拟宿主：会话关闭/切换瞬间 getSessionId 直接抛，entries 还在。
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

		// 同一份快照回到身份缺失：旧实现会再记 100（累计 200），且写下 __default__ 水位线。
		sessionId = undefined;
		await endTurn();
		const savedIdless = readSaved();
		expect(savedIdless.bossUsage?.total, `缺 ID 的同快照不得再记一次：${JSON.stringify(savedIdless.bossUsage)}`).toBe(100);
		expect(!savedIdless.bossSessions?.["__default__"], `不得落身份不明的持久水位线：${JSON.stringify(savedIdless.bossSessions)}`).toBeTruthy();

		// 身份仍缺失、快照已增长：保留已有累计，不把这段用量记到任何会话上。
		entries = [{ type: "message", message: turnMessage(140) }];
		await endTurn();
		expect(readSaved().bossUsage?.total, `缺 ID 的增长不得记账：${JSON.stringify(readSaved().bossUsage)}`).toBe(100);

		// ID 恢复后按整段快照的老水位线只补一次增量。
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
	// 另一个 Steward 进程用 SQLite 独占锁占住 state.sqlite（同一进程内重入不会判忙，必须真起子进程）。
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
		// 先正常记 100。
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

		// 锁被外进程占住：message_end 不应抛、也不该把 125 记成成功。
		entries = [{ type: "message", message: turnMessage(125) }];
		await endTurn();
		expect(readSaved().bossUsage?.total, `锁争用的一轮不得虚增（期望仍是 100）：${JSON.stringify(readSaved().bossUsage)}`).toBe(100);

		holder.kill("SIGTERM");
		await new Promise<void>((resolve) => (holder.exitCode !== null ? resolve() : holder.once("exit", () => resolve())));
		// 释放后按旧水位线把这一轮的增量补上，再同步同一份快照不重复。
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

	// 1) 同一个 taskId 先 failed 后返工 done：只算 1 项任务，最终状态取最新轮次 done，耗时/用量/费用/重试累加。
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

	// 2) 成员通过 report(done) 交卷后本轮末段未额外吐字（outcome.status = "unknown"）：metrics.jsonl 仍应记为 done。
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

		// 场景 1：长任务尚未退出回合时，boss 提前调用 finishTask(done)。
		const task1 = await runtime.createTask("m1", "统筹方案设计", "boss");
		// 等任务真正进入 runTask。
		await new Promise((r) => setTimeout(r, 20));
		const fin1 = await runtime.finishTask("boss", task1.taskId, { outcome: "done", summary: "提前验收通过" });
		expect(fin1.ok, `提前结单应成功：${fin1.message}`).toBeTruthy();
		releaseM1!();
		await new Promise((r) => setTimeout(r, 30));
		const m1Metrics = runtime.taskMetrics().filter((m) => m.taskId === task1.taskId);
		expect(m1Metrics.length === 1 && m1Metrics[0]?.status === "done", `提前结单应补记恰好 1 条 done 指标，实际 ${JSON.stringify(m1Metrics)}`).toBeTruthy();
		expect(m1Metrics[0]?.usage.total === 520 && Math.abs((m1Metrics[0]?.cost ?? 0) - 0.04) < 1e-6, `提前结单应记录实际用量增量：${JSON.stringify(m1Metrics[0])}`).toBeTruthy();

		// 场景 2：正常由 settleTaskOutcome 写过 done 后再 finishTask，不得写第二条。
		mode = "normal-done";
		const task2 = await runtime.createTask("w1", "修复样式", "boss");
		await (runtime as unknown as { taskPromises: Map<string, Promise<unknown>> }).taskPromises.get(task2.taskId);
		const fin2 = await runtime.finishTask("boss", task2.taskId, { outcome: "done", summary: "验收" });
		expect(fin2.ok, "正常结单应成功").toBeTruthy();
		const t2Metrics = runtime.taskMetrics().filter((m) => m.taskId === task2.taskId);
		expect(t2Metrics.length === 1 && t2Metrics[0]?.status === "done", `已记 done 后再次 finishTask 不得重复写指标：${JSON.stringify(t2Metrics)}`).toBeTruthy();

		// 场景 3：先记为 failed，随后上级直接 finishTask(done) 结单，应补记零用量 done 修正聚合统计且不重复计费。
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

it("scoped-board：分层看板读写、大纲抽取、二级隔离与缓存作用域（上级缩略走 lazyScope、本级全文走 scope）", async () => {
	const { departmentBoardFile } = __load11;
	const { loadTeam, saveTeam, hireMembers, readDepartmentBoard, writeDepartmentBoard, removeDepartmentBoard } = __load0;
	const { summarizeBoardOutline } = __load3;

	// 1) departmentBoardFile 支持中文名且阻止路径穿越、无碰撞
	const { dir, paths } = freshProject("scoped-board");
	try {
		const zhFile = departmentBoardFile(paths, "研发部");
		expect(zhFile.endsWith("/boards/研发部.md") || zhFile.endsWith("\\boards\\研发部.md"), `中文部门名应保持可读：${zhFile}`).toBeTruthy();
		const evilFile = departmentBoardFile(paths, "../evil");
		expect(evilFile.startsWith(paths.boards) && !evilFile.includes("/../"), `非法字符应百分号转义防穿越：${evilFile}`).toBeTruthy();
		expect(departmentBoardFile(paths, "a/b"), "不同部门名编码不应碰撞").not.toBe(departmentBoardFile(paths, "a_b"));

		// 2) summarizeBoardOutline：优先抽 Markdown 标题并忽略代码块内 `#`，无标题回退前 3 行
		const withHeadings = [
			"# 全局目标",
			"正文第一段（不应出现在大纲）",
			"```bash",
			"# 代码块注释不应抽成标题",
			"```",
			"## 架构约束",
			"- 细节条目",
			"### 交付标准",
		].join("\n");
		const outline = summarizeBoardOutline(withHeadings);
		expect(outline.includes("# 全局目标") && outline.includes("## 架构约束") && outline.includes("### 交付标准"), `应抽取 1-3 级标题：${outline}`).toBeTruthy();
		expect(!outline.includes("正文第一段") && !outline.includes("代码块注释"), `不应包含正文或代码块注释：${outline}`).toBeTruthy();

		const plainOutline = summarizeBoardOutline("第一行要点\n\n第二行要点\n第三行要点\n第四行应截掉");
		expect(plainOutline.includes("第一行要点") && plainOutline.includes("第三行要点") && !plainOutline.includes("第四行"), `无标题应回退前 3 非空行：${plainOutline}`).toBeTruthy();

		// 3) 部门级读写与清理
		expect(readDepartmentBoard(paths, "研发部"), "未写入前部门看板应为空").toBe("");
		writeDepartmentBoard(paths, "研发部", "## 研发排期\n先修 A 模块");
		expect(readDepartmentBoard(paths, "研发部").includes("先修 A 模块"), "部门看板应原子落盘可读").toBeTruthy();
		removeDepartmentBoard(paths, "研发部");
		expect(readDepartmentBoard(paths, "研发部"), "清理后部门看板应为空").toBe("");

		// 4) Runtime 分级注入：直属看根全文，L1 看根大纲 + L1 全文，L2 看 L1 大纲 + L2 全文（不直透根看板），空本级看板不回退上级全文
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
			// 根看板变更只应同步直属和 L1，不应推送 L2
			expect(synced.some((s) => s.name === "d0") && synced.some((s) => s.name === "m1") && synced.some((s) => s.name === "w1"), "根看板更新应同步直属与 L1").toBeTruthy();
			expect(!synced.some((s) => s.name === "m2" || s.name === "w2"), `根看板更新不应直推 L2：${synced.map((s) => s.name)}`).toBeTruthy();

			// d0（直属 boss）看根看板全文
			const d0Ctx = rt.memberContextOf("d0");
			expect(d0Ctx!.state.includes("根正文机密细节A"), `直属成员应看到根看板全文：${d0Ctx!.state}`).toBeTruthy();

			// w1（L1，本级部门看板为空）只看根看板大纲，不回退根看板正文
			const w1EmptyOwn = rt.memberContextOf("w1");
			expect(w1EmptyOwn!.state.includes("# 根目标") && w1EmptyOwn!.state.includes("## 根红线"), `L1 应看到根看板标题大纲：${w1EmptyOwn!.state}`).toBeTruthy();
			expect(!w1EmptyOwn!.state.includes("根正文机密细节A"), `L1 空本级看板不得回退上级正文：${w1EmptyOwn!.state}`).toBeTruthy();

			// 改根看板正文但不改标题：w1 的 scope 与 lazyScope 都保持不变（零缓存失效）
			rt.writeBoard("# 根目标\n根正文改为细节B\n## 根红线\n依旧不主动 push");
			const w1AfterRootBodyEdit = rt.memberContextOf("w1");
			expect(w1AfterRootBodyEdit!.scope === w1EmptyOwn!.scope && w1AfterRootBodyEdit!.lazyScope === w1EmptyOwn!.lazyScope, "修改上级看板正文但标题不变时，下级 scope 与 lazyScope 均不应改变").toBeTruthy();

			// 改根看板标题：w1 仅 lazyScope 变化，scope 不变
			rt.writeBoard("# 根目标 v2\n根正文改为细节B\n## 根红线\n依旧不主动 push");
			const w1AfterRootHeadingEdit = rt.memberContextOf("w1");
			expect(w1AfterRootHeadingEdit!.scope === w1EmptyOwn!.scope && w1AfterRootHeadingEdit!.lazyScope !== w1EmptyOwn!.lazyScope, "修改上级看板标题时，下级应仅改变 lazyScope 而不强制重锚").toBeTruthy();

			// 写入研发部看板：仅同步研发部（本级全文，scope 变化）和前端组（上级大纲，lazyScope 变化），不碰质量部和直属
			synced.length = 0;
			const w2Before = rt.memberContextOf("w2");
			rt.writeDepartmentBoard("研发部", "# 研发主线\n研发细节正文\n## 接口契约\n保持兼容");
			await new Promise((r) => setImmediate(r));
			expect(synced.some((s) => s.name === "w1") && synced.some((s) => s.name === "w2"), "研发部看板变更应同步研发部及直属子部前端组").toBeTruthy();
			expect(!synced.some((s) => s.name === "m_qa" || s.name === "d0"), `研发部看板变更不应推送无关部门：${synced.map((s) => s.name)}`).toBeTruthy();

			const w1AfterDeptEdit = rt.memberContextOf("w1");
			expect(w1AfterDeptEdit!.scope, "本部门看板变更应立刻改变本部门成员 scope").not.toBe(w1AfterRootHeadingEdit!.scope);
			expect(w1AfterDeptEdit!.state.includes("研发细节正文") && w1AfterDeptEdit!.state.includes("# 根目标 v2"), `L1 成员应同时看到根大纲与本部门全文：${w1AfterDeptEdit!.state}`).toBeTruthy();

			// L2 成员只看到 L1（研发部）大纲 + L2（前端组）全文，看不到根看板
			rt.writeDepartmentBoard("前端组", "前端组本级正文：先做状态栏");
			const w2After = rt.memberContextOf("w2");
			expect(w2After!.state.includes("# 研发主线") && w2After!.state.includes("## 接口契约"), `L2 成员应看到 L1 大纲：${w2After!.state}`).toBeTruthy();
			expect(!w2After!.state.includes("研发细节正文") && !w2After!.state.includes("根目标"), `L2 成员不应看到 L1 正文或根看板：${w2After!.state}`).toBeTruthy();
			expect(w2After!.state.includes("前端组本级正文：先做状态栏"), `L2 成员应看到本级看板全文：${w2After!.state}`).toBeTruthy();
			expect(w2After!.scope, "L2 本级看板写入后 scope 应改变").not.toBe(w2Before!.scope);

			// 直接调用 buildMemberState 不传 parentBoard 时保持向后兼容
			const legacyBuilt = buildMemberState({ member: team.members.w1, team, statuses: [], board: "直接看板", tasks: [] });
			expect(legacyBuilt.state.includes("直接看板") && !legacyBuilt.state.includes("上级大纲"), "兼容模式不应拼上级大纲").toBeTruthy();
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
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
			// 1) 空部门解散也必须清理部门看板，不能遗留给后续新建的同名部门
			writeDepartmentBoard(paths, "空部门", "# 旧空部门看板\n旧内容");
			const emptyRes = await rt.suspendDepartment("空部门");
			expect(emptyRes.ok, `解散空部门应成功：${emptyRes.message}`).toBeTruthy();
			expect(readDepartmentBoard(paths, "空部门"), "解散空部门后活跃看板应已清理").toBe("");

			// 2) 有成员部门解散：看板写入归档、清活跃文件，整部门召回后自动恢复且成员立即可见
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

			// 3) 过期快照不能恢复且应被清理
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
		// 先正常写一份拿到真实路径，再把目标换成目录：rename 文件→目录必失败，故障可重复。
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
	// 注入块只渲染截断后的前若干字（黑板 600 / 笔记 800 / 任务正文 1200）。若指纹取未截断全文，
	// 截断线之后的改动会让 scope 判定「强一致变更」→ LiveContext 立即重锚，可块里一个字都没变。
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

	// 总长相同、截断线后内容不同：块里可见的前缀与「共 N 字」提示都不变。
	const withTail = (prefixLen: number, total: number, ch: string) => "a".repeat(prefixLen) + ch.repeat(total - prefixLen);
	const plain = (text: string, cut: number) => text.slice(0, cut);

	// 1) Boss 的 [BOARD]：600 字截断。
	const boardA = withTail(600, 700, "b");
	const boardB = withTail(600, 700, "c");
	expect(plain(boardA, 600) === plain(boardB, 600) && boardA.length === boardB.length, "前置：黑板可见前缀与总长一致").toBeTruthy();
	const bossA = buildStewardState({ task: "巡检", team, statuses, board: boardA, bossTasks: [{ taskId: "t-root", assigner: "user", assignerLabel: "用户", text: "巡检全仓", state: "active" }] });
	const bossB = buildStewardState({ task: "巡检", team, statuses, board: boardB, bossTasks: [{ taskId: "t-root", assigner: "user", assignerLabel: "用户", text: "巡检全仓", state: "active" }] });
	expect(bossA!.state, "前置：Boss 块内容应逐字相同").toBe(bossB!.state);
	expect(bossA!.scope, "Boss 强一致 scope 不该因黑板截断线后的改动而变").toBe(bossB!.scope);
	expect(bossA!.lazyScope, `Boss lazyScope 不该因黑板截断线后的改动而变：${bossA!.lazyScope} ≠ ${bossB!.lazyScope}`).toBe(bossB!.lazyScope);

	// 2) 成员 [BOARD] / [NOTES] / Current 正文：600 / 800 / 1200 字截断。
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
	// 同长尾部替换：长度不变、可见前缀不变（截断提示里的「共 N 字」也不变）。
	const swapTail = (text: string, at: number, ch: string) => text.slice(0, at) + ch.repeat(text.length - at);

	// 1) Boss [TASKS]：正文按 1200 渲染，1252 字的第 1201 字节起同长替换 → 块逐字相同且 lazyScope 不变。
	const bossTasksTextA = "a".repeat(1200) + "bbb".repeat(17) + "z";
	const bossTasksTextB = swapTail(bossTasksTextA, 1200, "y");
	expect(bossTasksTextA.length === bossTasksTextB.length && bossTasksTextA.slice(0, 1200) === bossTasksTextB.slice(0, 1200), "前置：Boss 任务正文可见前缀与总长一致").toBeTruthy();
	const bossTask = (text: string): MemberTaskEntry => ({ taskId: "t-root", assigner: "user", assignerLabel: "用户", text, state: "active" });
	const bossLeft = buildStewardState({ task: "巡检", team, statuses, bossTasks: [bossTask(bossTasksTextA)] });
	const bossRight = buildStewardState({ task: "巡检", team, statuses, bossTasks: [bossTask(bossTasksTextB)] });
	expect(bossLeft!.state, "前置：Boss [TASKS] 块内容应逐字相同").toBe(bossRight!.state);
	expect(bossLeft!.lazyScope, `Boss lazyScope 不该因 [TASKS] 截断线后的改动而变：${bossLeft!.lazyScope} ≠ ${bossRight!.lazyScope}`).toBe(bossRight!.lazyScope);

	// 2) 成员 Next：只渲染 title 或目标首行 120 字；queued 正文第 150 字节起同长替换 → 块相同且 scope 不变。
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

	// 3) 省略的第 3 条：块里只剩「N other tasks omitted」计数，正文/标题变动都不该漂移。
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

	// parentTaskId 只有 Current 渲染、Next 不渲染：拿它当「谁占哪个槽」的判别器。
	const long = "a".repeat(1300);

	// 1) 成员 queued-only [q1, q2]：Current=q1（parentTaskId 入指纹）、Next=q2（只渲染 120 字首行/标题）。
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

	// 2) Boss queued-only：同一口径（[TASKS] 与 formatMemberTasks 共用槽位）。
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

	// 3) 混合顺序 [q0 queued, a1 active, a2 active, q3 queued]：active 全排前，Current=a1、Next=a2、q0/q3 只剩省略计数。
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

	// 1) Boss Next：120 字目标首行是全部可见内容；第 150 字节起同长替换 → lazyScope 不变。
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

	// 2) Boss 省略的第 3 条：块里只剩省略行，正文/标题都不该入 lazyScope。
	const bossOmitted = (thirdText: string, thirdTitle: string) => [
		{ taskId: "t-cur", assigner: "user", assignerLabel: "用户", text: "巡检全仓", state: "active" },
		{ taskId: "t-next", assigner: "user", assignerLabel: "用户", text: "补测试", state: "queued" },
		{ taskId: "t-3rd", assigner: "user", assignerLabel: "用户", text: thirdText, state: "queued", ...(thirdTitle ? { title: thirdTitle } : {}) },
	];
	const bossOmittedLeft = buildStewardState({ task: "巡检", team, statuses, bossTasks: bossOmitted(bossNextA, "") });
	const bossOmittedRight = buildStewardState({ task: "巡检", team, statuses, bossTasks: bossOmitted(swapTail(bossNextA, 10, "s"), "改个标题") });
	expect(bossOmittedLeft!.state, "前置：省略行应逐字相同").toBe(bossOmittedRight!.state);
	expect(bossOmittedLeft!.lazyScope, `Boss lazyScope 不该因被省略条目的正文/标题而变：${bossOmittedLeft!.lazyScope} ≠ ${bossOmittedRight!.lazyScope}`).toBe(bossOmittedRight!.lazyScope);

	// 3) 成员被省略条目的 title / parentTaskId / parentTitle：块里都不出现。
	const memberTask = (id: string, text: string, state: TaskLifecycleState, over: Record<string, unknown> = {}): MemberTaskEntry => ({ taskId: id, assigner: "boss", assignerLabel: "boss", text, state, ...over });
	const memberInput = (tasks: MemberTaskEntry[]) => ({ member: team.members.w1!, team, tasks });
	const omittedMember = (over: Record<string, unknown>) =>
		memberInput([memberTask("t-cur", "改接口", "active"), memberTask("t-next", "补测试", "queued"), memberTask("t-3rd", "跑迁移", "queued", over)]);
	const omittedLeft = buildMemberState(omittedMember({}));
	const omittedRight = buildMemberState(omittedMember({ title: "换个标题", parentTaskId: "t-parent-2", parentTitle: "上级二号" }));
	expect(omittedLeft.state, "前置：成员块内容应逐字相同（省略条目只剩计数）").toBe(omittedRight.state);
	expect(omittedLeft.scope, `成员 scope 不该因被省略条目的 title/parentTaskId 而变：${omittedLeft.scope} ≠ ${omittedRight.scope}`).toBe(omittedRight.scope);
	expect(omittedLeft.lazyScope, `成员 lazyScope 不该因被省略条目的 parentTitle 而变：${omittedLeft.lazyScope} ≠ ${omittedRight.lazyScope}`).toBe(omittedRight.lazyScope);

	// 4) Current 的最新返工要求：截断提示只写「已截断」+ get_task 指路、不写总字数——同侧长度变化稳，跨线可见变化仍失效。
	const reworkState = (text: string) => buildMemberState(memberInput([memberTask("t-cur", "改接口", "active", { lastReworkText: text })]));
	const reworkA = "w".repeat(1252);
	const reworkLeft = reworkState(reworkA);
	const reworkRight = reworkState(`${reworkA}zzzz`);
	expect(reworkLeft.state, "前置：返工要求块内容应逐字相同（无字数提示、可见前缀同长）").toBe(reworkRight.state);
	expect(reworkLeft.scope, `成员 scope 不该因返工要求的总字数变化而变：${reworkLeft.scope} ≠ ${reworkRight.scope}`).toBe(reworkRight.scope);
	// 跨过 1200 截断线时末位换成「…」且新增截断提示行，可见文本变了，scope 必须失效。
	const reworkFull = reworkState("w".repeat(1200));
	const reworkOver = reworkState("w".repeat(1201));
	expect(reworkFull.state !== reworkOver.state && reworkFull.scope !== reworkOver.scope, "返工正文跨过 1200 截断线：末位换成「…」且多出截断提示，scope 必须失效").toBeTruthy();
	// 行边界跨线：1200 字整行不截断，多出一行即丢弃并新增提示行，scope 也必须失效。
	const reworkLineUnder = reworkState("w".repeat(1200));
	const reworkLineOver = reworkState(`${"w".repeat(1200)}\nh`);
	expect(reworkLineUnder.scope, "行边界跨过 1200 截断线新增提示行，scope 必须失效").not.toBe(reworkLineOver.scope);

	// 5) 可见截断提示变化仍要失效：Current 正文的「共 N 字」是可见文案。
	const bodyA = "x".repeat(1252);
	const bodyB = `${bodyA}yyyy`;
	const bodyLeft = buildMemberState(memberInput([memberTask("t-cur", bodyA, "active")]));
	const bodyRight = buildMemberState(memberInput([memberTask("t-cur", bodyB, "active")]));
	expect(bodyLeft.state !== bodyRight.state && bodyLeft.scope !== bodyRight.scope, "「共 N 字」提示变化必须让 scope 失效").toBeTruthy();

	// 6) Boss [GOAL]：提示只写「已截断」不写字数——跨线时要失效，同侧已截断时只忽略总字数。
	const goalState = (text: string) => buildStewardState({ task: text, team, statuses, bossTasks: [] });
	const goalA = "g".repeat(302);
	const goalLeft = goalState(goalA);
	const goalRight = goalState(`${goalA}hh`);
	expect(goalLeft!.state, "前置：[GOAL] 截断后可见正文与「已截断」提示应逐字相同").toBe(goalRight!.state);
	expect(goalLeft!.lazyScope, `Boss lazyScope 不该因同侧目标总字数变化而变：${goalLeft!.lazyScope} ≠ ${goalRight!.lazyScope}`).toBe(goalRight!.lazyScope);
	// 行边界跨线：300 字整行不截断，多出一行即被丢弃 → 可见正文逐字相同、只多出「已截断」提示行。
	const goalUnder = goalState("g".repeat(300));
	const goalOver = goalState(`${"g".repeat(300)}\nh`);
	expect(goalOver!.state.replace("… [truncated; full goal: get_task()]\n", ""), "前置：跨线只新增「已截断」提示行，可见正文不变").toBe(goalUnder!.state);
	expect(goalUnder!.lazyScope, "跨过截断线新增「已截断」提示行，lazyScope 必须失效").not.toBe(goalOver!.lazyScope);

	// 7) 成员 [NOTES]：提示同样只写「已截断」，跨线失效、同侧只忽略总字数。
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
	// 1) 首轮锚定 3 条并行复审单
	live.apply("r1", baseMsgs, block([mkTask("t1", "active"), mkTask("t2", "active"), mkTask("t3", "active")]));
	const afterReport1 = [...baseMsgs, { role: "assistant", content: "report done t1" }];
	// 2) 连续交卷 t1 -> t2 -> t3 及主管秒结单：纯任务收敛不得重锚击穿缓存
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

	// 3) 派新任务 t4：新增 taskId 不在原集合，必须立刻重锚
	const afterNewTask = [...afterFinishAll, { role: "user", content: "新任务 t4" }];
	live.apply("r1", afterNewTask, block([mkTask("t4", "active")]));
	expect(live.didReanchor("r1"), "新派任务 t4 必须立刻重锚").toBeTruthy();

	// 4) 修订契约 / 返工：契约指纹变化，必须立刻重锚
	const afterRework = [...afterNewTask, { role: "user", content: "返工 t4" }];
	live.apply("r1", afterRework, block([mkTask("t4", "active", "复审 t4", { lastReworkText: "补查边界" })]));
	expect(live.didReanchor("r1"), "rework 写入 lastReworkText 必须立刻重锚").toBeTruthy();

	// 5) 取消作废（reanchor: true）：即使任务收敛为空也必须立刻重锚
	const afterCancel = [...afterRework, { role: "user", content: "取消 t4" }];
	live.apply("r1", afterCancel, block([], { reanchor: true }));
	expect(live.didReanchor("r1"), "finish_task(cancelled) 带 reanchor:true 必须立刻重锚").toBeTruthy();

	// 6) 切换工作目录（worktree）：cwd 变化进 taskScopeBase，必须立刻重锚
	live.apply("r1", afterCancel, block([mkTask("t5", "active")], { cwd: "/tmp/proj" }));
	const afterCwd = [...afterCancel, { role: "assistant", content: "working" }];
	live.apply("r1", afterCwd, block([mkTask("t5", "active")], { cwd: "/tmp/proj-wt" }));
	expect(live.didReanchor("r1"), "切换工作目录必须立刻重锚").toBeTruthy();
});
