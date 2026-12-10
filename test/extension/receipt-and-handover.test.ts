import { expect, it } from "vitest";
import type { Team } from "../../src/team/types.js";
import * as __load1 from "../../src/extension/steward.js";
import * as __load3 from "../../src/project/crash-log.js";
import * as __load4 from "../../src/project/paths.js";
import { stewardPaths } from "../../src/project/paths.js";
import { alignDepartments } from "../../src/team/department.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import * as __load0 from "../../src/tools/member/report.js";
import * as __load2 from "../../src/workflow/followup-batch.js";
import * as handoverModule from "../../src/workflow/handover.js";
import * as runtimeModule from "../../src/workflow/runtime.js";
import { hireApproved } from "../helpers/team-factory.js";

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import {
	tmpdir,
} from "node:os";
import {
	join,
} from "node:path";


// 旧脚本用的 Promise.withResolvers 要 lib es2024，测试侧手写等价物（同 roster-concurrency/prompts-and-stops）。
const deferred = <T = void>() => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
};

// 旧 .mjs 是动态 JS：迁移期用结构化 loose 类型替代 any（biome 禁显式 any）。
function dev<T>(value: unknown): T {
	return value as unknown as T;
}

type LooseReport = {
	execute(id: string, params: Record<string, unknown>): Promise<{ isError?: boolean; content?: Array<{ text?: string }> }>;
};
type ReloadItem = { text: string; kind?: string; from?: string; to?: string; taskId?: string };
type Handler = (...args: unknown[]) => unknown;
interface LooseRuntime {
	config: { stallTimeoutMs: number; bossDelivery: string };
	options: { sessionId?: string; deliverToBoss?: (text: string, delivery?: string) => unknown };
	pool: {
		insert(name: string, text: string): Promise<string>;
		runTask(name: string, text: string): Promise<{ status: string; text: string }>;
		onMemberEvent(fn: (...args: unknown[]) => void): void;
		eventHandlers: Array<(...args: unknown[]) => unknown>;
		rebindRole(...args: unknown[]): unknown;
	};
	tracker: {
		get(name: string): { lastEventAt: number; taskId: string };
		begin(name: string, taskId: string): { lastEventAt: number };
		tick(at: number): void;
	};
	followUpBatcher: { enqueue(target: string, item: ReloadItem): void; count(target: string): number };
	steerBatcher: { count(target: string): number };
	delivery: { deliverBossDirect(text: string, urgent: boolean): void };
	members(): string[];
	fire(names: string[]): Promise<unknown>;
	start(): unknown;
	stop(): void;
	stopAndWait(): Promise<void>;
	settlePending(): Promise<unknown>;
	appointManager(department: string, name: string): Promise<{ ok: boolean; message: string }>;
	handoverBacklog(): Array<{ count: number; department?: string }>;
	departmentLines(): Array<{ name: string; vacancy?: boolean }>;
	memberContextOf(name: string): { state: string };
	flushFollowUps(target: string): boolean;
	flushSteers(target: string): boolean;
	setBossState(state: string): void;
	restoreBossBuffer(items: ReloadItem[]): void;
	restoreReplayedBoss(items: ReloadItem[]): void;
	takeReplayedBoss(): ReloadItem[];
	createTask(target: string, text: string, assigner?: string, source?: unknown, brief?: unknown): Promise<unknown>;
	handleDelegate(who: unknown, payload: unknown): Promise<unknown>;
	deliverReceipt(route: string, text: string, meta?: { from?: string; taskId?: string; department?: string }): void;
	executeTask(taskId: string, target: string, text: string, reportFile: string): Promise<unknown>;
}
// 扩展 reload handoff 挂在 globalThis 上；补一处局部类型声明，消掉无索引签名告警。
const reloadHandoff = globalThis as unknown as { __piStewardReload?: { sessionId?: string; bossBuffer?: ReloadItem[] } };
// 旧脚本是动态 JS：数组下标与 at(-1) 在 noUncheckedIndexedAccess 下收紧，这里统一取回。
const idx = <T,>(list: T[], i: number): T => dev<T>(list[i]);
const last = <T,>(list: T[]): T => dev<T>(list.at(-1));
const lastStarted = (list: LooseRuntime[]): LooseRuntime => last(list);
type HandoverBook = { departments: Record<string, { items: ReloadItem[]; vacated?: Record<string, unknown> }> };
const handoverOf = (paths: Parameters<typeof handoverModule.loadHandover>[0]): HandoverBook =>
	dev<HandoverBook>(handoverModule.loadHandover(paths));
// noUncheckedIndexedAccess 下 departments[...] 会带上 undefined；测试一律取已存在的部门。
const deptOf = (book: HandoverBook, name: string): { items: ReloadItem[]; vacated?: Record<string, unknown> } =>
	dev<{ items: ReloadItem[]; vacated?: Record<string, unknown> }>(book.departments[name]);
const reloadSnapshot = (): { sessionId?: string; bossBuffer?: ReloadItem[] } | undefined =>
	dev<{ sessionId?: string; bossBuffer?: ReloadItem[] } | undefined>(reloadHandoff.__piStewardReload);
// 假 pi 的钩子表：键为钩子名，值为可调用的 handler。
const H = (handlers: Map<string, Handler>, key: string): Handler => {
	const fn = handlers.get(key);
	if (!fn) throw new Error(`未注册的扩展钩子：${key}`);
	return fn;
};

// ---------------------------------------------------------------- 逐级回执：谁派的活先回给谁
it("回执路由：manager 派的回 manager，boss 派的回 boss，派活人没了退回 boss", () => {
	const { replyRoute } = runtimeModule;
	const team = dev<Team>({
		version: 1,
		createdAt: "",
		root: "/tmp",
		departments: [{ name: "docs", manager: "m1" }],
		members: {
			m1: { name: "m1", codename: "阿管", role: "manager", department: "docs" },
			w1: { name: "w1", codename: "阿一", role: "worker", department: "docs" },
		},
	});
	// boss 直接派的：没记派活人 / 明确记 boss。
	expect(replyRoute({ target: "w1", text: "a" }, team), "没记派活人时应回 boss").toBe("boss");
	expect(replyRoute({ target: "w1", text: "a", assigner: "boss" }, team), "boss 派的应回 boss").toBe("boss");
	// manager 派的：回 manager（name，不是代号）。
	expect(replyRoute({ target: "w1", text: "a", assigner: "m1" }, team), "manager 派的应回给该 manager").toBe("m1");
	// 派活人中途被开除：不留悬空回执。
	expect(replyRoute({ target: "w1", text: "a", assigner: "gone" }, team), "派活人不在花名册时应退回 boss").toBe("boss");
});

it("回执路由：manager 派出的活完工后回执进主管会话，不进 boss 对话", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-route-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
		{ name: "w1", codename: "阿一", role: "worker", department: "docs" },
	]);
	saveTeam(paths, team);
	const toBoss: string[] = [];
	const toMember: Array<{ name: string; text: string }> = [];
	const runtime = dev<LooseRuntime>(new StewardRuntime({
		cwd: dir,
		deliverToBoss: (text: string) => {
			toBoss.push(text);
		},
		onChange: () => {},
	}));
	const underway = deferred<string>();
	const completion = deferred<{ status: string; text: string }>();
	runtime.pool.runTask = async (_name: string, text: string) => {
		underway.resolve(text);
		return completion.promise;
	};
	// 回执走 insert（followUp，会让空闲主管醒来汇总），不是只写不醒的 say。
	runtime.pool.insert = async (name: string, text: string) => {
		toMember.push({ name, text });
		return "";
	};
	// manager 派活（handleDelegate 会给 createTask 带上派活人）。
	const sent: Array<{ target: string; assigner?: string }> = [];
	const originalCreateTask = runtime.createTask.bind(runtime);
	runtime.createTask = async (target: string, text: string, assigner: string, source: unknown, brief: unknown) => {
		sent.push({ target, assigner });
		return originalCreateTask(target, text, assigner, source, brief);
	};
	await dev<{ handleDelegate(who: unknown, payload: unknown): Promise<unknown> }>(runtime).handleDelegate({ name: "m1", generation: 1 }, { kind: "delegate", requestId: "create_task-7", target: "w1", task: "改 README" });
	expect(sent.length === 1 && idx(sent, 0).assigner === "m1", `manager 派活应带上派活人 m1：${JSON.stringify(sent)}`).toBeTruthy();

	const prompt = await underway.promise;
	const { lastEventAt, taskId } = runtime.tracker.get("w1");
	const checkAt = lastEventAt + runtime.config.stallTimeoutMs + 1;
	try {
		expect(prompt.startsWith(`[from 阿管]\nNew task ${taskId}`), `主管派活用主管的代号作消息前缀：${prompt}`).toBeTruthy();
		expect(runtime.memberContextOf("w1").state.includes("改 README"), "成员状态块应带上主管派活原文").toBeTruthy();
		runtime.tracker.tick(checkAt);
		runtime.tracker.tick(checkAt + 5_000);
		const alerts = toMember.filter((r) => r.name === "m1" && r.text.includes("may be stuck") && r.text.includes(taskId));
		expect(alerts.length, "卡住时应只发一条能唤醒派活主管的消息").toBe(1);
	} finally {
		completion.resolve({ status: "done", text: "改完了，diff 一行" });
		await runtime.settlePending();
	}
	expect(toBoss.length, `manager 派的活不该直报 boss：${JSON.stringify(toBoss)}`).toBe(0);
	const receipt = toMember.find((r) => r.name === "m1" && r.text.startsWith("[reply from 阿一]"));
	expect(receipt, `回执应进主管会话：${JSON.stringify(toMember)}`).toBeTruthy();
	expect(/summarize and report to boss/.test(dev<{ text: string }>(receipt).text), "回执头行要提醒主管汇总上报；不越过它").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("回执路由：boss 派的活走 boss 对话；收件人没了退回 boss", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-route2-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const toBoss: string[] = [];
	const toMember: Array<{ name: string; text: string }> = [];
	const runtime = dev<LooseRuntime>(new StewardRuntime({
		cwd: dir,
		deliverToBoss: (text: string) => {
			toBoss.push(text);
		},
		onChange: () => {},
	}));
	runtime.pool.runTask = async () => ({ status: "done", text: "做完了" });
	// 回执走 insert（followUp，会让空闲主管醒来汇总），不是只写不醒的 say。
	runtime.pool.insert = async (name: string, text: string) => {
		toMember.push({ name, text });
		return "";
	};
	await runtime.executeTask("t-boss-1", "w1", "查一下 README", join(paths.reports, "t-boss-1.md"));
	expect(toBoss.some((t) => /^\[reply from 阿一\] \(task t-boss-1, report /.test(t)), `boss 派的活应落在 boss 对话：${JSON.stringify(toBoss)}`).toBeTruthy();
	expect(toMember.length, "boss 派的活不该往成员会话里塞回执").toBe(0);
	toBoss.length = 0;
	const { lastEventAt } = runtime.tracker.begin("w1", "t-stuck-boss");
	runtime.tracker.tick(lastEventAt + runtime.config.stallTimeoutMs + 1);
	expect(toBoss.length === 1 && idx(toBoss, 0).includes("阿一") && idx(toBoss, 0).includes("t-stuck-boss"), "告警应作为消息推到 boss 对话").toBeTruthy();
	// 收件人（派活的主管）已经被开除：deliverReceipt 退回 boss，不静默丢掉。
	toBoss.length = 0;
	runtime.deliverReceipt("gone", "[reply from 阿一]\n做完了");
	expect(toBoss.length, `收件人不在且没有部门可交接时应退回 boss：${JSON.stringify(toBoss)}`).toBe(1);
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("越级上报：只有 reviewer / planner 能直达 boss，worker 填 to:\"boss\" 也照逐级走", async () => {
	const { createReportTool } = __load0;
	for (const role of ["manager", "worker", "reviewer", "planner"]) {
		const events: Array<{ escalate?: boolean }> = [];
		const report = createReportTool(1, role, (event) => {
			events.push(dev<{ escalate?: boolean }>(event));
			return true;
		});
		await dev<LooseReport>(report).execute("call", { text: "结果", kind: "blocker", to: "boss" });
		await dev<LooseReport>(report).execute("call", { text: "结果", kind: "blocker" });
		expect(idx(events, 0)?.escalate, `${role} 越级权限不符`).toBe((role === "reviewer" || role === "planner"));
		expect(idx(events, 1)?.escalate, `${role} 默认应逐级上报`).toBe(false);
	}
	// 带部门的部长传 to:"boss"：不经 serving 静默受理（既没有越级标，也没直投），必须显式拒绝并说清怎么发（R-11）。
	const managerEvents: Array<{ escalate?: boolean }> = [];
	const managerReport = dev<LooseReport>(createReportTool(1, "manager", "docs", (event) => {
		managerEvents.push(dev<{ escalate?: boolean }>(event));
		return true;
	}));
	const managerRes = await managerReport.execute("call", { text: "结果", kind: "blocker", to: "boss" });
	expect(managerEvents.length, `部长带 to:"boss" 不应落事件，实际 ${JSON.stringify(managerEvents)}`).toBe(0);
	expect(managerRes.isError, `部长带 to:"boss" 应拒绝，实际 ${JSON.stringify(managerRes)}`).toBe(true);
	expect(/need not pass/.test(managerRes.content?.[0]?.text ?? ""), `拒绝文案应指明怎么发，实际 ${JSON.stringify(managerRes.content)}`).toBeTruthy();
	const managerText = managerRes.content?.[0]?.text ?? "";
	// 本分支先 return：文案不能再承诺 severity/reason 路径，否则部长会带 critical 重试还是被拒。
	expect(!/severity|reason/.test(managerText), `部长拒绝文案不得承诺 severity/reason 路径，实际 ${JSON.stringify(managerText)}`).toBeTruthy();
	const managerRetry = await managerReport.execute("call", { text: "结果", kind: "blocker", to: "boss", severity: "critical", reason: "部长失联" });
	expect(managerRetry.isError === true && managerEvents.length === 0, "带 critical+reason 重试仍应被同一分支拒掉（文案不得误导）").toBeTruthy();
	const managerDefault = await managerReport.execute("call", { text: "结果", kind: "blocker" });
	expect(managerEvents.length === 1 && idx(managerEvents, 0)?.escalate === false, "部长不带 to 的常规汇报应照常逐级报送").toBeTruthy();
	expect(managerDefault.isError, "部长不带 to 的常规汇报不得被拒").not.toBe(true);
});

it("交接：部长离任后，发给它部门的回执与汇报先落盘，不丢", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-ho-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
			{ name: "w1", codename: "阿一", role: "worker", department: "docs" },
		],
	);
	alignDepartments(team);
	saveTeam(paths, team);
	const toBoss: string[] = [];
	const toMember: Array<{ name: string; text: string }> = [];
	const runtime = dev<LooseRuntime>(new StewardRuntime({
		cwd: dir,
		deliverToBoss: (t: string) => {
			toBoss.push(t);
		},
		onChange: () => {},
	}));
	runtime.pool.insert = async (name: string, text: string) => {
		toMember.push({ name, text });
		return "";
	};
	// 部长离任：交接本上记下 docs 部门的部长是 m1。
	await runtime.fire(["m1"]);
	expect(runtime.members().join(","), "部长应已离任").toBe("w1");
	const vacated = deptOf(handoverOf(paths), "docs");
	expect(vacated && Object.hasOwn(dev<Record<string, unknown>>(vacated.vacated), "m1"), `docs 应记下 m1 离任：${JSON.stringify(vacated)}`).toBeTruthy();
	// 发给原部长的回执：不丢，落进 docs 的交接档。
	runtime.deliverReceipt("m1", "[reply from 阿一] (task t-1, report t-1.md)\n改完了", { from: "阿一", taskId: "t-1", department: "docs" });
	const items = deptOf(handoverOf(paths), "docs").items;
	expect(items.length, `回执应落进交接档，实际 ${items.length} 条`).toBe(1);
	expect(idx(items, 0).kind === "receipt" && idx(items, 0).taskId === "t-1", "落盘内容应带 kind 与 taskId").toBeTruthy();
	expect(toBoss.some((t) => /handover/.test(t)), "boss 那边要收到「先存着」的说明，不能无声无息").toBeTruthy();
	// 成员主动汇报也一样。
	runtime.pool.onMemberEvent(() => {});
	expect(handoverModule.backlog(paths).some((b) => b.department === "docs" && b.count === 1), "积压统计应看到 1 条").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("交接：补任部长后按到达顺序交付，跨重启仍有效", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-ho2-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
			{ name: "w1", codename: "阿一", role: "worker", department: "docs" },
			{ name: "m2", codename: "阿贰", role: "manager", department: "docs" },
		],
	);
	alignDepartments(team);
	saveTeam(paths, team);
	// 第一条：模拟上一个进程里部长离任 + 攒下两条消息（时间戳手动错开，验证顺序）。
	handoverModule.vacate(paths, "docs", "m1");
	const first = handoverModule.push(paths, "docs", { kind: "report", from: "阿一", to: "m1", text: "第一件事做完了" });
	await new Promise((r) => setTimeout(r, 5));
	const second = handoverModule.push(paths, "docs", { kind: "receipt", from: "阿一", to: "m1", taskId: "t-2", text: "第二件事的回执" });
	expect(first && second && first.at <= second.at, "两条消息应有先后").toBeTruthy();
	// 「重启」：全新 runtime 读同一份状态。
	const toMember: Array<{ name: string; text: string }> = [];
	const runtime = dev<LooseRuntime>(new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} }));
	runtime.pool.insert = async (name: string, text: string) => {
		toMember.push({ name, text });
		return "";
	};
	// 补任：m2 接手，攒下的消息按序进它的会话。
	runtime.pool.rebindRole = async () => {};
	const deliver = runtime.pool.insert;
	runtime.pool.insert = async () => { throw new Error("rack 暂不可用"); };
	const firstAttempt = await runtime.appointManager("docs", "m2");
	expect(firstAttempt.ok && /pending handover/.test(firstAttempt.message), `应保留补任并报告仍待交接：${firstAttempt.message}`).toBeTruthy();
	expect(runtime.handoverBacklog()[0]?.count, "失败的投递必须留在交接簿").toBe(2);
	runtime.pool.insert = deliver;
	const result = await runtime.appointManager("docs", "m2");
	expect(result.ok, `补任应成功：${result.message}`).toBeTruthy();
	expect(/Handed over 2 item/.test(result.message), `回话要报数量：${result.message}`).toBeTruthy();
	expect(toMember.length, `两条都应交出去，实际 ${toMember.length}`).toBe(2);
	expect(toMember.every((m) => m.name === "m2"), "交给人应是新部长").toBeTruthy();
	expect(idx(toMember, 0).text.includes("第一件事做完了"), `顺序被打乱：${toMember.map((m) => m.text).join(" | ")}`).toBeTruthy();
	expect(idx(toMember, 1).text.includes("第二件事的回执"), "第二条顺序不对").toBeTruthy();
	expect(/\[Handover · previous manager departed/.test(idx(toMember, 0).text), "交接消息要说明它是补任交接来的").toBeTruthy();
	// 交完即清，不重复投递。
	expect(deptOf(handoverOf(paths), "docs").items.length, "交付后应清空").toBe(0);
	expect(runtime.handoverBacklog().length, "交付完不该还有积压").toBe(0);
	expect(runtime.departmentLines().find((d) => d.name === "docs")?.vacancy, "补任后不应再是空缺").toBe(false);
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("交接：部长离任后成员汇报进交接档，不是掉进空洞", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-ho3-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(
		team,
		paths,
		[
			{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
			{ name: "w1", codename: "阿一", role: "worker", department: "docs" },
		],
	);
	alignDepartments(team);
	saveTeam(paths, team);
	const toBoss: string[] = [];
	const runtime = dev<LooseRuntime>(new StewardRuntime({
		cwd: dir,
		deliverToBoss: (t: string) => {
			toBoss.push(t);
		},
		onChange: () => {},
	}));
	runtime.pool.insert = async () => "";
	await runtime.fire(["m1"]);
	runtime.start();
	// 走真事件通道：start() 里订阅了 pool 的事件（事件 → deliverReport）。
	const handler = dev<Handler>(runtime.pool.eventHandlers.find((fn) => typeof fn === "function" && fn.length >= 2));
	expect(handler, "runtime 应已订阅成员事件").toBeTruthy();
	handler("w1", { kind: "report", generation: 1, from: "阿一", to: "m1", text: "我这边卡住了", escalate: false, department: "docs" });
	await new Promise((r) => setTimeout(r, 20));
	const items = deptOf(handoverOf(paths), "docs").items;
	expect(items.length, `汇报应落进交接档，实际 ${items.length}：${JSON.stringify(items)}`).toBe(1);
	expect(idx(items, 0).kind, "类型应是 report").toBe("report");
	expect(toBoss.some((t) => /handover/.test(t)), "boss 那边也要看到「先存着」").toBeTruthy();
	const recipients: Array<{ name: string; text: string }> = [];
	runtime.pool.rebindRole = async () => {};
	runtime.pool.insert = async (name: string, text: string) => { recipients.push({ name, text }); return ""; };
	expect((await runtime.appointManager("docs", "w1")).ok, "补任应成功").toBeTruthy();
	expect((await hireApproved(dev<Parameters<typeof hireApproved>[0]>(runtime), [{ name: "w2", role: "worker", department: "docs" }])).ok, "应招入新成员").toBeTruthy();
	handler("w2", { kind: "report", generation: 1, from: "旧代号", to: "m1", text: "新的汇报", escalate: false });
	await new Promise((r) => setImmediate(r));
	expect(recipients.some(({ name, text }) => name === "w1" && text.includes("新的汇报")), "汇报去向应随现任部长变化").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 关机期 follow-up 缓冲：存储与回放分离（F 单）
it("F：关机时部长缓冲落进真部门交接簿，boss 缓冲只随同会话 reload 回放且不丢不重", async () => {
	const { StewardRuntime } = runtimeModule;
	const install = (__load1).default;
	// 重放与常规条目共用同一次合并交付，断言直接复用产品的合并函数（而不是手写拼接串）。
	const { mergeFollowUpTexts } = __load2;
	const dir = mkdtempSync(join(tmpdir(), "steward-f-buffer-"));
	try {
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(
			team,
			paths,
			[
				{ name: "m1", codename: "阿管", role: "manager", department: "docs" },
				{ name: "w1", codename: "阿一", role: "worker", department: "docs" },
			],
		);
		alignDepartments(team);
		saveTeam(paths, team);

		// 抓扩展内部造出来的运行时实例：ensureRuntime 只在命令/工具路径触发，光 session_start 拿不到。
		const started: LooseRuntime[] = [];
		const originalStart = StewardRuntime.prototype.start;
		StewardRuntime.prototype.start = function patched(...args) {
			started.push(dev<LooseRuntime>(this));
			return dev<Promise<void>>((originalStart as (...a: unknown[]) => unknown).apply(this, args));
		};

		const ctxFor = (sessionId: string) => ({
			cwd: dir,
			hasUI: false,
			ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {}, theme: { fg: (_c: unknown, t: string) => t } },
			sessionManager: { getEntries: () => [], getSessionId: () => sessionId, getSessionFile: () => join(dir, "s.jsonl") },
		});
		// 造一个只注册钩子的假 pi；`dead` 时 sendUserMessage 抛错 = 前台不可达。
		// 等待扩展自己排的两级 microtask 结算（`queueMicrotask` 里还会 await 投递）。
		const microtaskBoundary = async () => {
			for (let round = 0; round < 3; round += 1) await new Promise((r) => setImmediate(r));
		};
		const makePi = (sent: string[], dead: { value: boolean }) => {
			const handlers = new Map<string, Handler>();
			const pi = {
				on: (name: string, fn: Handler) => {
					handlers.set(name, fn);
				},
				registerCommand: (name: string, def: { handler: Handler }) => {
					handlers.set(`cmd:${name}`, def.handler);
				},
				registerTool: (def: { name: string }) => {
					handlers.set(`tool:${def.name}`, dev<Handler>(def));
				},
				registerShortcut: () => {},
				appendEntry: () => {},
				sendUserMessage: (text: string) => {
					if (dead.value) throw new Error("no active session");
					sent.push(text);
				},
			};
			return { handlers, pi };
		};

		try {
			// ---- 1) 部长缓冲：停机时原样落进 docs 交接簿，且不得趁机投递 ----
			// @segment-1
			const sent1: string[] = [];
			const { handlers: h1, pi: pi1 } = makePi(sent1, { value: false });
			install(dev<Parameters<typeof install>[0]>(pi1));
			await H(h1, "session_start")({ reason: "startup" }, ctxFor("sess-f"));
			await H(h1, "cmd:steward")("status", ctxFor("sess-f"));
			const rt1 = lastStarted(started);
			expect(rt1, "应能拿到扩展内部的运行时实例").toBeTruthy();
			rt1.followUpBatcher.enqueue("m1", { text: "给部长的待办回执", kind: "receipt", from: "阿一", to: "m1" });
			await H(h1, "session_shutdown")({ reason: "quit" }, ctxFor("sess-f"));
			const docsItems = deptOf(handoverOf(paths), "docs")?.items ?? [];
			expect(docsItems.length, `停机时部长缓冲必须落进 docs 交接簿，实际 ${docsItems.length}`).toBe(1);
			expect(idx(docsItems, 0).text, `落盘正文必须原样：${JSON.stringify(idx(docsItems, 0).text)}`).toBe("给部长的待办回执");
			expect(idx(docsItems, 0).to === "m1" && idx(docsItems, 0).from === "阿一", `落盘要保留收发双方：${JSON.stringify(idx(docsItems, 0))}`).toBeTruthy();
			expect(sent1.length, `落盘期间不得投递任何消息：${JSON.stringify(sent1)}`).toBe(0);

			// ---- 2) boss 缓冲：只随同会话 reload 走 handoff，不落交接簿 ----
			// @segment-2
			const sent2: string[] = [];
			const { handlers: h2, pi: pi2 } = makePi(sent2, { value: false });
			install(dev<Parameters<typeof install>[0]>(pi2));
			await H(h2, "session_start")({ reason: "startup" }, ctxFor("sess-f"));
			await H(h2, "cmd:steward")("status", ctxFor("sess-f"));
			const rt2 = lastStarted(started);
			rt2.followUpBatcher.enqueue("boss", { text: "待投回执：w1 已完成" });
			rt2.followUpBatcher.enqueue("boss", { text: "待投回执：w2 已完成" });
			expect(rt2.followUpBatcher.count("boss"), "boss 缓冲应先压着 2 条").toBe(2);
			await H(h2, "session_shutdown")({ reason: "reload" }, ctxFor("sess-f"));
			const handoff = reloadSnapshot();
			expect(handoff && Array.isArray(dev<{ bossBuffer: ReloadItem[] }>(handoff).bossBuffer) && dev<{ bossBuffer: ReloadItem[] }>(handoff).bossBuffer.length === 2, `reload handoff 应带上 boss 缓冲：${JSON.stringify(handoff?.bossBuffer)}`).toBeTruthy();
			expect(dev<{ bossBuffer: ReloadItem[] }>(handoff).bossBuffer.map((item) => item.text).join("|"), "handoff 里的正文必须原样且保序").toBe("待投回执：w1 已完成|待投回执：w2 已完成");
			expect(!(dev<{ items: ReloadItem[] } | undefined>(handoverOf(paths).departments["@boss"])?.items.length ?? 0), "boss 缓冲不得落进交接簿").toBeTruthy();

			// ---- 3) 同会话重建：只靠真实 reload，无任何后续事件也投出一次（B）----
			// @segment-3
			const sent3: string[] = [];
			const { handlers: h3, pi: pi3 } = makePi(sent3, { value: false });
			install(dev<Parameters<typeof install>[0]>(pi3));
			await H(h3, "session_start")({ reason: "reload" }, ctxFor("sess-f"));
			// 只等扩展自己排的那次 microtask 结算；**不**调 agent_settled、不喂任何 input。
			await microtaskBoundary();
			const rt3 = lastStarted(started);
			expect(sent3.length, `reload 后无后续事件也必须投出恰好一次，实际 ${sent3.length}：${JSON.stringify(sent3)}`).toBe(1);
			// 重放条目与常规条目走同一次合并交付（`followup-batch.ts` 的既有合并契约）。
			expect(idx(sent3, 0), `重放必须按合并契约投原文：${JSON.stringify(idx(sent3, 0))}`).toBe(mergeFollowUpTexts([{ text: "待投回执：w1 已完成" }, { text: "待投回执：w2 已完成" }]));
			expect(!/\[Handover|previous manager departed/.test(idx(sent3, 0)), "boss 回放不得套用交接渲染头行").toBeTruthy();
			expect(rt3.followUpBatcher.count("boss"), "投出后常规缓冲应清空").toBe(0);
			expect(rt3.takeReplayedBoss().length, "投出后重放队列应清空").toBe(0);
			// 再补一次真实结算：两支队列都空就必须返回 false，不得重复投第二遍。
			await H(h3, "agent_settled")({ aborted: false }, ctxFor("sess-f"));
			await microtaskBoundary();
			expect(sent3.length, `结算时两支队列皆空，不得重复投递，实际 ${sent3.length}`).toBe(1);

			// ---- 2b) 重放队列必须活到 `session_shutdown` 的 takeBossBuffer：不能被 stopScheduling 清掉 ----
			// @segment-2b
			const sent2b: string[] = [];
			const { handlers: h2b, pi: pi2b } = makePi(sent2b, { value: false });
			install(dev<Parameters<typeof install>[0]>(pi2b));
			await H(h2b, "session_start")({ reason: "startup" }, ctxFor("sess-f-2b"));
			await H(h2b, "cmd:steward")("status", ctxFor("sess-f-2b"));
			const rt2b = lastStarted(started);
			rt2b.followUpBatcher.enqueue("boss", { text: "常规待投甲" });
			rt2b.followUpBatcher.enqueue("boss", { text: "常规待投乙" });
			rt2b.restoreBossBuffer([{ text: "重放待投" }]);
			// 模拟「重放那次 queueMicrotask 还没跑 / 投递失败」：条目仍在重放队列里。
			expect(rt2b.takeReplayedBoss().length, "前置：重放队列应有 1 条").toBe(1);
			rt2b.restoreBossBuffer([{ text: "重放待投" }]);
			await H(h2b, "session_shutdown")({ reason: "reload" }, ctxFor("sess-f-2b"));
			const handoff2b = reloadSnapshot();
			expect(handoff2b && Array.isArray(dev<{ bossBuffer: ReloadItem[] }>(handoff2b).bossBuffer), `2b reload handoff 应带 bossBuffer：${JSON.stringify(handoff2b?.bossBuffer)}`).toBeTruthy();
			// 顺序：重放队列在时间上更早，`takeBossBuffer()` 把它排在常规缓冲之前。
			expect(dev<{ bossBuffer: ReloadItem[] }>(handoff2b).bossBuffer.map((item) => item.text).join("|"), `2b stopScheduling 不得清掉重放队列，实际 ${JSON.stringify(dev<{ bossBuffer: ReloadItem[] }>(handoff2b).bossBuffer.map((item) => item.text))}`).toBe("重放待投|常规待投甲|常规待投乙");
			expect(sent2b.length, `2b 停机期间不得投递：${JSON.stringify(sent2b)}`).toBe(0);
			delete reloadHandoff.__piStewardReload;

			// ---- 4) 前台不可达：条目必须退回缓冲等下次，不许静默丢弃 ----
			// @segment-4
			const dead = { value: true };
			const wait = () => new Promise((r) => setTimeout(r, 30));
			const { handlers: h5, pi: pi5 } = makePi(sent3, dead);
			install(dev<Parameters<typeof install>[0]>(pi5));
			await H(h5, "session_start")({ reason: "startup" }, ctxFor("sess-f"));
			await H(h5, "cmd:steward")("status", ctxFor("sess-f"));
			const rt5 = lastStarted(started);
			rt5.followUpBatcher.enqueue("boss", { text: "投不出去的回执" });
			await H(h5, "agent_settled")({ aborted: false }, ctxFor("sess-f"));
			await wait();
			expect(rt5.followUpBatcher.count("boss"), `投递失败时条目必须留在缓冲，实际 ${rt5.followUpBatcher.count("boss")}`).toBe(1);
			dead.value = false;
			await H(h5, "agent_settled")({ aborted: false }, ctxFor("sess-f"));
			await wait();
			// 第 3 段已投出 1 条（合并后），这里补投的那条是第 2 条。
			expect(rt5.followUpBatcher.count("boss") === 0 && sent3.length === 2, `恢复可达后应补投成功：缓冲 ${rt5.followUpBatcher.count("boss")} / 已收 ${sent3.length}`).toBeTruthy();

			// ---- 5) 异 session 的同 cwd reload 不得消费别人的缓冲 ----
			// @segment-5
			rt5.followUpBatcher.enqueue("boss", { text: "不该被别的会话吃掉" });
			await H(h5, "session_shutdown")({ reason: "reload" }, ctxFor("sess-f"));
			delete reloadHandoff.__piStewardReload;
			const sent4: string[] = [];
			const { handlers: h6, pi: pi6 } = makePi(sent4, { value: false });
			install(dev<Parameters<typeof install>[0]>(pi6));
			await H(h6, "session_start")({ reason: "reload" }, ctxFor("sess-f-other"));
			await H(h6, "cmd:steward")("status", ctxFor("sess-f-other"));
			const rt6 = lastStarted(started);
			await H(h6, "agent_settled")({ aborted: false }, ctxFor("sess-f-other"));
			await wait();
			expect(rt6.followUpBatcher.count("boss"), `异会话不得消费别人的缓冲，实际 ${rt6.followUpBatcher.count("boss")}`).toBe(0);
			expect(sent4.length, `异会话不该收到任何回放，实际 ${JSON.stringify(sent4)}`).toBe(0);

			// ---- 5b) 错配先 delete 的回归：别的会话先 start 不得吃掉 handoff，原会话回来仍要拿到 ----
			// @segment-5b
			const sentOwnerBefore: string[] = [];
			const { handlers: hA1, pi: piA1 } = makePi(sentOwnerBefore, { value: false });
			install(dev<Parameters<typeof install>[0]>(piA1));
			await H(hA1, "session_start")({ reason: "startup" }, ctxFor("sess-owner"));
			await H(hA1, "cmd:steward")("status", ctxFor("sess-owner"));
			const rtOwner = lastStarted(started);
			rtOwner.followUpBatcher.enqueue("boss", { text: "保序甲" });
			rtOwner.followUpBatcher.enqueue("boss", { text: "保序乙" });
			await H(hA1, "session_shutdown")({ reason: "reload" }, ctxFor("sess-owner"));
			expect(reloadSnapshot()?.sessionId, `前置：reload 必须写出本会话的 handoff，实际 ${JSON.stringify(reloadSnapshot()?.sessionId)}`).toBe("sess-owner");

			// 同 cwd、异 sessionId 的前台先 start：不得消费（修前这里会把整包删掉）。
			const sentIntruder: string[] = [];
			const { handlers: hB1, pi: piB1 } = makePi(sentIntruder, { value: false });
			install(dev<Parameters<typeof install>[0]>(piB1));
			await H(hB1, "session_start")({ reason: "reload" }, ctxFor("sess-intruder"));
			await H(hB1, "cmd:steward")("status", ctxFor("sess-intruder"));
			await microtaskBoundary();
			expect(reloadSnapshot()?.sessionId, `异会话 start 不得吃掉别人的 handoff（错配必须原样保留），实际 ${JSON.stringify(reloadSnapshot()?.sessionId)}`).toBe("sess-owner");
			expect(sentIntruder.length, `异会话不得收到回放，实际 ${JSON.stringify(sentIntruder)}`).toBe(0);

			// 原会话回来：恰好投一次，按合并契约且保序。
			const sentOwner: string[] = [];
			const { handlers: hA2, pi: piA2 } = makePi(sentOwner, { value: false });
			install(dev<Parameters<typeof install>[0]>(piA2));
			await H(hA2, "session_start")({ reason: "reload" }, ctxFor("sess-owner"));
			await microtaskBoundary();
			expect(sentOwner.length, `原会话回来必须恰好投一次，实际 ${sentOwner.length}：${JSON.stringify(sentOwner)}`).toBe(1);
			expect(idx(sentOwner, 0), `回放必须按合并契约保序：${JSON.stringify(idx(sentOwner, 0))}`).toBe(mergeFollowUpTexts([{ text: "保序甲" }, { text: "保序乙" }]));
			expect(reloadHandoff.__piStewardReload, "命中并投出后 handoff 必须被消费掉").toBe(undefined);

			// 再 start 一次（同会话）：不得双投。
			const sentOwnerAgain: string[] = [];
			const { handlers: hA3, pi: piA3 } = makePi(sentOwnerAgain, { value: false });
			install(dev<Parameters<typeof install>[0]>(piA3));
			await H(hA3, "session_start")({ reason: "reload" }, ctxFor("sess-owner"));
			await microtaskBoundary();
			expect(sentOwnerAgain.length, `handoff 已消费，重复 start 不得再投，实际 ${JSON.stringify(sentOwnerAgain)}`).toBe(0);

			// ---- 5c) 并发 start：两个实例同时收到同一会话的 reload ⇒ 合计只投一次 ----
			// @segment-5c
			const { handlers: hR0, pi: piR0 } = makePi([], { value: false });
			install(dev<Parameters<typeof install>[0]>(piR0));
			await H(hR0, "session_start")({ reason: "startup" }, ctxFor("sess-race"));
			await H(hR0, "cmd:steward")("status", ctxFor("sess-race"));
			lastStarted(started).followUpBatcher.enqueue("boss", { text: "并发只一次" });
			await H(hR0, "session_shutdown")({ reason: "reload" }, ctxFor("sess-race"));
			expect(reloadSnapshot()?.sessionId, "前置：race 场景的 handoff 应已写出").toBe("sess-race");
			const sentRaceX: string[] = [];
			const sentRaceY: string[] = [];
			const { handlers: hRX, pi: piRX } = makePi(sentRaceX, { value: false });
			const { handlers: hRY, pi: piRY } = makePi(sentRaceY, { value: false });
			install(dev<Parameters<typeof install>[0]>(piRX));
			install(dev<Parameters<typeof install>[0]>(piRY));
			// 两个实例同时收到同一会话的 reload：不 await 第一个，让它们真正交错。
			await Promise.all([
				H(hRX, "session_start")({ reason: "reload" }, ctxFor("sess-race")),
				H(hRY, "session_start")({ reason: "reload" }, ctxFor("sess-race")),
			]);
			await microtaskBoundary();
			expect(sentRaceX.length + sentRaceY.length, `并发 start 合计只许投一次，实际 ${sentRaceX.length + sentRaceY.length}：${JSON.stringify([...sentRaceX, ...sentRaceY])}`).toBe(1);
			delete reloadHandoff.__piStewardReload;
			// ---- 6) 重放条目必须并进常规队列的**同一次**合并交付，不得按条拆投 ----
			// @segment-6
			const sent6: string[] = [];
			const { handlers: h7, pi: pi7 } = makePi(sent6, { value: false });
			install(dev<Parameters<typeof install>[0]>(pi7));
			await H(h7, "session_start")({ reason: "startup" }, ctxFor("sess-f-merge"));
			await H(h7, "cmd:steward")("status", ctxFor("sess-f-merge"));
			const rt7 = lastStarted(started);
			rt7.restoreBossBuffer([{ text: "重放一" }, { text: "重放二" }]);
			rt7.followUpBatcher.enqueue("boss", { text: "常规三" });
			expect(rt7.flushFollowUps("boss"), "重放与常规都有条目时应投出并返回 true").toBe(true);
			await wait();
			expect(sent6.length, `重放与常规必须合成一次交付，实际 ${sent6.length}：${JSON.stringify(sent6)}`).toBe(1);
			expect(idx(sent6, 0), `必须按原序合并：${JSON.stringify(idx(sent6, 0))}`).toBe(mergeFollowUpTexts([{ text: "重放一" }, { text: "重放二" }, { text: "常规三" }]));
			expect(rt7.followUpBatcher.count("boss") === 0 && rt7.takeReplayedBoss().length === 0, "投出后两支队列都要清空").toBeTruthy();

			// 6b) 前台不可达时两支队列必须各自按原序回填，恢复后仍是一次合并交付。
			const deadMerge = { value: true };
			const { handlers: h8, pi: pi8 } = makePi(sent6, deadMerge);
			install(dev<Parameters<typeof install>[0]>(pi8));
			await H(h8, "session_start")({ reason: "startup" }, ctxFor("sess-f-merge"));
			await H(h8, "cmd:steward")("status", ctxFor("sess-f-merge"));
			const rt8 = lastStarted(started);
			rt8.restoreBossBuffer([{ text: "重放甲" }, { text: "重放乙" }]);
			rt8.followUpBatcher.enqueue("boss", { text: "常规丙" });
			expect(rt8.flushFollowUps("boss"), "前台不可达时必须返回 false").toBe(false);
			expect(rt8.takeReplayedBoss().length === 2 && rt8.followUpBatcher.count("boss") === 1, "失败后两支队列都要回填").toBeTruthy();
			rt8.restoreBossBuffer([{ text: "重放甲" }, { text: "重放乙" }]);
			deadMerge.value = false;
			const sent6Before = sent6.length;
			expect(rt8.flushFollowUps("boss"), "恢复可达后应投出").toBe(true);
			await wait();
			expect(sent6.length, `恢复可达后应只补投一次，实际 +${sent6.length - sent6Before}`).toBe(sent6Before + 1);
			expect(last(sent6), `回填后必须保序合并：${JSON.stringify(last(sent6))}`).toBe(mergeFollowUpTexts([{ text: "重放甲" }, { text: "重放乙" }, { text: "常规丙" }]));
			// ---- 7) 合并投递：常规 3 条 + 重放 2 条只投一次；失败重填不互相污染 ----
			// 用 `deliverToBoss` 桩计数真实调用，断言「只调一次」而不是只看正文。
			const delivered7: string[] = [];
			const sent7: string[] = [];
			const dead7 = { value: true };
			const { handlers: h9, pi: pi9 } = makePi(sent7, dead7);
			install(dev<Parameters<typeof install>[0]>(pi9));
			await H(h9, "session_start")({ reason: "startup" }, ctxFor("sess-f-ratio"));
			await H(h9, "cmd:steward")("status", ctxFor("sess-f-ratio"));
			const rt9 = lastStarted(started);
			const countDeliver = () => {
				const original = dev<(text: string, delivery?: string) => unknown>(rt9.options.deliverToBoss);
				let calls = 0;
				rt9.options.deliverToBoss = (text, delivery) => {
					calls += 1;
					delivered7.push(text);
					return dead7.value ? false : original.call(rt9.options, text, delivery);
				};
				return () => calls;
			};
			const readCalls = countDeliver();
			const regular7 = [{ text: "常规一" }, { text: "常规二" }, { text: "常规三" }];
			const replayed7 = [{ text: "重放一" }, { text: "重放二" }];
			rt9.restoreBossBuffer(replayed7);
			for (const item of regular7) rt9.followUpBatcher.enqueue("boss", item);
			const payload7 = mergeFollowUpTexts([...replayed7, ...regular7]);
			expect(rt9.flushFollowUps("boss"), "前台不可达时必须返回 false").toBe(false);
			expect(readCalls(), `两条来源必须只调一次 deliverToBoss，实际 ${readCalls()}`).toBe(1);
			expect(idx(delivered7, 0), `payload 必须重放在前、常规在后并按 --- 连接：${JSON.stringify(idx(delivered7, 0))}`).toBe(payload7);
			expect(idx(delivered7, 0).split("\n\n---\n\n").length, "payload 应是 5 条正文").toBe(5);
			// 失败重填：重放条回重放队列、常规条回常规队列，各自保序。
			// （`takeReplayedBoss` 会清空，所以只取一次存下来再断言。）
			const keptReplayed7 = rt9.takeReplayedBoss();
			expect(keptReplayed7.length === 2 && rt9.followUpBatcher.count("boss") === 3, `失败后两支队列必须各自回填：重放 ${keptReplayed7.length} / 常规 ${rt9.followUpBatcher.count("boss")}`).toBeTruthy();
			expect(keptReplayed7.map((item) => item.text).join("|"), `重放条必须原序回填：${JSON.stringify(keptReplayed7.map((item) => item.text))}`).toBe("重放一|重放二");
			rt9.restoreReplayedBoss(keptReplayed7);
			dead7.value = false;
			expect(rt9.flushFollowUps("boss"), "恢复可达后应投出").toBe(true);
			expect(readCalls(), `恢复后应只再调一次，实际 ${readCalls()}`).toBe(2);
			expect(idx(delivered7, 1), `重填后 payload 必须与失败那次逐字相同：${JSON.stringify(idx(delivered7, 1))}`).toBe(idx(delivered7, 0));
			expect(rt9.followUpBatcher.count("boss") === 0 && rt9.takeReplayedBoss().length === 0, "投出后两支队列都要清空").toBeTruthy();
		} finally {
			// 每个装出来的运行时都带定时器（状态心跳/poll），一个不停就会吊住整条单测进程不退。
			for (const rt of started) {
				try { rt.stop(); } catch { /* 已停过就算了 */ }
			}
			StewardRuntime.prototype.start = originalStart;
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- 损坏账本：reload 恢复只降级，不阻断缓冲回放
it("reload：账本损坏时中断恢复只告警，boss 缓冲回放照常完成", async () => {
	const { StewardRuntime } = runtimeModule;
	const registerSteward = (__load1).default;
	const { mergeFollowUpTexts } = __load2;
	const dir = mkdtempSync(join(tmpdir(), "steward-reload-corrupt-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "docs" }]);
	alignDepartments(team);
	saveTeam(paths, team);
	ensureDirs(paths);
	const notices: Array<{ text: string; level?: string }> = [];
	const started: LooseRuntime[] = [];
	const originalStart = StewardRuntime.prototype.start;
	StewardRuntime.prototype.start = function patched(this: unknown, ...args: unknown[]): Promise<void> {
		started.push(this as LooseRuntime);
		return dev<Promise<void>>((originalStart as (...a: unknown[]) => unknown).apply(this, args));
	};
	const ctxFor = (sessionId: string) => ({
		cwd: dir,
		hasUI: true,
		ui: {
			notify: (text: string, level: string) => {
					notices.push({ text, level });
				},
			setStatus: () => {},
			setWidget: () => {},
			theme: { fg: (_color: unknown, text: string) => text },
		},
		sessionManager: { getEntries: () => [], getSessionId: () => sessionId, getSessionFile: () => join(dir, "s.jsonl") },
	});
	const makePi = (sent: string[]) => {
		const handlers = new Map<string, Handler>();
		const pi = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: (name: string, def: { handler: Handler }) => {
				handlers.set(`cmd:${name}`, def.handler);
			},
			registerTool: (def: { name: string }) => {
				handlers.set(`tool:${def.name}`, dev<Handler>(def));
			},
			registerShortcut: () => {},
			appendEntry: () => {},
			sendUserMessage: (text: string) => {
				sent.push(text);
			},
		};
		return { handlers, pi };
	};
	const microtaskBoundary = async () => {
		for (let round = 0; round < 3; round += 1) await new Promise((resolve) => setImmediate(resolve));
	};
	try {
		const sent: string[] = [];
		const { handlers: h1, pi: pi1 } = makePi(sent);
		registerSteward(dev<Parameters<typeof registerSteward>[0]>(pi1));
		await H(h1, "session_start")({ reason: "startup" }, ctxFor("sess-corrupt-reload"));
		await H(h1, "cmd:steward")("status", ctxFor("sess-corrupt-reload"));
		const rt1 = lastStarted(started);
		expect(rt1, "应能拿到扩展内部的运行时实例").toBeTruthy();
		rt1.followUpBatcher.enqueue("boss", { text: "待投回执：账本坏了也要到达" });
		await H(h1, "session_shutdown")({ reason: "reload" }, ctxFor("sess-corrupt-reload"));
		const handoff = reloadSnapshot();
		expect(handoff && handoff.sessionId === "sess-corrupt-reload" && dev<{ bossBuffer: ReloadItem[] }>(handoff).bossBuffer?.length === 1, `reload handoff 应带本会话与 1 条 boss 缓冲：${JSON.stringify(handoff)}`).toBeTruthy();
		// 崩溃窗口：账本被写坏成 0 字节，旧码在 resumeTasks 里抛错 → 后面的缓冲回放整段断掉。
		writeFileSync(paths.tasks, "", "utf8");
		notices.length = 0;
		const { handlers: h2, pi: pi2 } = makePi(sent);
		registerSteward(dev<Parameters<typeof registerSteward>[0]>(pi2));
		await H(h2, "session_start")({ reason: "reload" }, ctxFor("sess-corrupt-reload"));
		await microtaskBoundary();
		expect(sent.length, `坏账本不得阻断 boss 缓冲回放，实际收到 ${sent.length} 条：${JSON.stringify(sent)}`).toBe(1);
		expect(idx(sent, 0), `回放正文必须原样：${JSON.stringify(idx(sent, 0))}`).toBe(mergeFollowUpTexts([{ text: "待投回执：账本坏了也要到达" }]));
		expect(notices.some((notice) => notice.level === "warning" && notice.text.includes("ledger") && (notice.text.includes("unreadable") || notice.text.includes("corrupt"))), `坏账本必须向用户告警恢复已降级：${JSON.stringify(notices)}`).toBeTruthy();
	} finally {
		for (const rt of started) {
			try {
				rt.stop();
			} catch {
				// 已停过就算了。
			}
		}
		StewardRuntime.prototype.start = originalStart;
		delete reloadHandoff.__piStewardReload;
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- headless：坏账本告警不依赖 UI
it("headless：坏账本 reload 告警必须落盘可查且脱敏，UI 只提示一次，缓冲仍回放一次", async () => {
	const { StewardRuntime } = runtimeModule;
	const extension = __load1;
	const registerSteward = extension.default;
	const { logRuntimeWarning } = extension;
	const { clearCrashLog } = __load3;
	const dir = mkdtempSync(join(tmpdir(), "steward-headless-warn-"));
	const paths = stewardPaths(dir);
	const crashFile = join(dir, "crash", "crash.log");
	// 单测默认把全局崩溃日志设为 none（见 lib/context.mjs）：这里显式指到临时目录，走生产同一条环境配置。
	const prevCrashEnv = process.env.PI_STEWARD_CRASH_LOG;
	process.env.PI_STEWARD_CRASH_LOG = crashFile;
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "docs" }]);
	alignDepartments(team);
	saveTeam(paths, team);
	ensureDirs(paths);
	const started: LooseRuntime[] = [];
	const originalStart = StewardRuntime.prototype.start;
	StewardRuntime.prototype.start = function patched(this: unknown, ...args: unknown[]): Promise<void> {
		started.push(this as LooseRuntime);
		return dev<Promise<void>>((originalStart as (...a: unknown[]) => unknown).apply(this, args));
	};
	const makePi = (sent: string[]) => {
		const handlers = new Map<string, Handler>();
		const pi = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: (name: string, def: { handler: Handler }) => {
				handlers.set(`cmd:${name}`, def.handler);
			},
			registerTool: (def: { name: string }) => {
				handlers.set(`tool:${def.name}`, dev<Handler>(def));
			},
			registerShortcut: () => {},
			appendEntry: () => {},
			sendUserMessage: (text: string) => {
				sent.push(text);
			},
		};
		return { handlers, pi };
	};
	const ctxFor = (sessionId: string, hasUI: boolean, notices: Array<{ text: string; level?: string }>) => ({
		cwd: dir,
		hasUI,
		ui: {
			notify: (text: string, level: string) => {
					notices.push({ text, level });
				},
			setStatus: () => {},
			setWidget: () => {},
			theme: { fg: (_color: unknown, text: string) => text },
		},
		sessionManager: { getEntries: () => [], getSessionId: () => sessionId, getSessionFile: () => join(dir, "s.jsonl") },
	});
	// 崩溃日志按 `===== <ts> [source]` 分块：只取本任务写的 runtime-warning 块，并解析出团队上下文。
	const warningBlocks = (file = crashFile) => {
		if (!existsSync(file)) return [];
		return readFileSync(file, "utf8")
			.split(/^===== /m)
			.filter((block) => block.includes("[runtime-warning]"))
			.map((block) => ({
				raw: `===== ${block}`,
				cwd: /^cwd: (.*)$/m.exec(block)?.[1] ?? "",
				summary: /^summary: (.*)$/m.exec(block)?.[1] ?? "",
			}));
	};
	const microtaskBoundary = async () => {
		for (let round = 0; round < 3; round += 1) await new Promise((resolve) => setImmediate(resolve));
	};
	try {
		// ---- 阶段 1：有 UI 的前台只 toast 一次，正文必须同时已经落盘 ----
		const uiNotices: Array<{ text: string; level?: string }> = [];
		const sent: string[] = [];
		const { handlers: h1, pi: pi1 } = makePi(sent);
		registerSteward(dev<Parameters<typeof registerSteward>[0]>(pi1));
		await H(h1, "session_start")({ reason: "startup" }, ctxFor("sess-headless-warn", true, uiNotices));
		await H(h1, "cmd:steward")("status", ctxFor("sess-headless-warn", true, uiNotices));
		const rt1 = lastStarted(started);
		expect(rt1, "应能拿到扩展内部的运行时实例").toBeTruthy();
		rt1.followUpBatcher.enqueue("boss", { text: "回放恰好一次" });
		await H(h1, "session_shutdown")({ reason: "reload" }, ctxFor("sess-headless-warn", true, uiNotices));
		writeFileSync(paths.tasks, "", "utf8");
		uiNotices.length = 0;
		const { handlers: h2, pi: pi2 } = makePi(sent);
		registerSteward(dev<Parameters<typeof registerSteward>[0]>(pi2));
		await H(h2, "session_start")({ reason: "reload" }, ctxFor("sess-headless-warn", true, uiNotices));
		await microtaskBoundary();
		expect(sent.length, `坏账本不得阻断回放，实际投出 ${sent.length} 条`).toBe(1);
		const uiLedger = uiNotices.filter((notice) => notice.text.includes("Task ledger"));
		const loggedLedger = warningBlocks().filter((block) => block.summary.includes("Task ledger"));
		expect(uiLedger.length, `坏账本必须先向 UI 告警：${JSON.stringify(uiNotices)}`).toBeGreaterThan(0);
		expect(loggedLedger.length, `每条 UI 告警恰好落盘一次、日志不得反过来增加 toast：ui=${uiLedger.length}, log=${loggedLedger.length}`).toBe(uiLedger.length);
		expect(uiLedger.length, `UI 不得重复弹同一告警：${JSON.stringify(uiNotices)}`).toBe(new Set(uiLedger.map((notice) => notice.text)).size);
		expect(loggedLedger.some((block) => block.summary.includes("skipping orphaned worktree claim cleanup") || block.summary.includes("skipping published-report reconciliation") || block.summary.includes("treating it as no tasks awaiting recovery")), `恢复入口的降级必须可在 logs 定位：${JSON.stringify(warningBlocks())}`).toBeTruthy();
		expect(loggedLedger.every((block) => block.cwd === dir && block.summary.startsWith("[team:default] ")), `告警必须带项目和团队上下文：${JSON.stringify(warningBlocks())}`).toBeTruthy();

		// ---- 阶段 2：同一恢复入口换成 headless 前台，只靠落盘可定位 ----
		lastStarted(started).followUpBatcher.enqueue("boss", { text: "headless 回放恰好一次" });
		await H(h2, "session_shutdown")({ reason: "reload" }, ctxFor("sess-headless-warn", true, uiNotices));
		sent.length = 0;
		const headlessNotices: Array<{ text: string; level?: string }> = [];
		const beforeHeadless = warningBlocks().length;
		const { handlers: h3, pi: pi3 } = makePi(sent);
		registerSteward(dev<Parameters<typeof registerSteward>[0]>(pi3));
		await H(h3, "session_start")({ reason: "reload" }, ctxFor("sess-headless-warn", false, headlessNotices));
		await microtaskBoundary();
		expect(sent.length, `headless 下缓冲仍必须恰好回放一次，实际 ${sent.length} 条`).toBe(1);
		expect(headlessNotices.length, `headless 不得尝试 toast：${JSON.stringify(headlessNotices)}`).toBe(0);
		const headlessBlocks = warningBlocks().slice(beforeHeadless);
		expect(headlessBlocks.some((block) => block.summary.includes("Task ledger")), `headless 的恢复告警必须能从 logs 读到：${JSON.stringify(warningBlocks())}`).toBeTruthy();
		expect(headlessBlocks.every((block) => block.cwd === dir && block.summary.startsWith("[team:default] ")), `headless 告警也必须可定位到项目与团队：${JSON.stringify(headlessBlocks)}`).toBeTruthy();

		// ---- 阶段 3：扭转到崩溃日志的既有轮转/清理，并验证脱敏与失败隔离 ----
		// 令牌在运行时拼接：源码里不存完整形态，避免测试桩自身成为泄漏点。
		const secret = ["sk", "abcdefgh", "12345678"].join("-");
		const rotating = join(dir, "rotating", "crash.log");
		const padding = "x".repeat(400);
		// 小阈值合成环境：第二条必须把第一条轮转到 `.1`（appendCrashLog 自带 2 MiB 轮转同一实现）。
		logRuntimeWarning(paths, `轮转甲 ${secret}`, { path: rotating, maxBytes: 300, detail: padding });
		logRuntimeWarning(paths, `轮转乙 ${secret}`, { path: rotating, maxBytes: 300, detail: padding });
		expect(existsSync(`${rotating}.1`), "超过 maxBytes 必须轮转出 .1，避免日志无界增长").toBeTruthy();
		for (const file of [rotating, `${rotating}.1`]) {
			const text = readFileSync(file, "utf8");
			expect(!text.includes(secret), `${file} 不得落盘原始令牌`).toBeTruthy();
			expect(text.includes("[REDACTED]"), `${file} 必须保留脱敏标记`).toBeTruthy();
		}
		// ---- 边界回归：脱敏必须先于限长，截断点落在凭据中间也不能漏前缀 ----
		const boundary = join(dir, "boundary", "crash.log");
		// summary 900：让截断边正好落在 URL 密码中段（clip-first 会留下 `https://user:s3`）。
		logRuntimeWarning(paths, `${"A".repeat(860)} https://user:s3cr3tpass@host/x`, {
			path: boundary,
			maxBytes: 64 * 1024 * 1024,
		});
		// detail 8000：让截断边落在 `token=` 赋值的中段（clip-first 会留下裸值片段）。
		logRuntimeWarning(paths, "边界 detail 脱敏", {
			path: boundary,
			maxBytes: 64 * 1024 * 1024,
			detail: `${"B".repeat(7980)} token=s3cr3tvalue1234567890 and more padding here`,
		});
		const boundaryText = readFileSync(boundary, "utf8");
		// 截断点落在凭据中段：只有「先脱敏」时，截出来的才是 [REDACTED] 的前缀而不是裸凭据。
		expect(boundaryText.includes("https://[REDACTED]@hos") && !boundaryText.includes("https://user:"), `URL 凭据截断处必须已替换成 [REDACTED]：${boundaryText.match(/https:\/\/[^…]*/) ?? "(无)"}`).toBeTruthy();
		expect(boundaryText.includes("token=[REDACTED] ") && !boundaryText.includes("token=s3cr3tvalue1234567890"), `token= 赋值截断处必须已替换成 [REDACTED]：${boundaryText.match(/token=[^ ]*/) ?? "(无)"}`).toBeTruthy();

		// 失败隔离：禁用（none）与路径不可写都只返回 undefined，绝不抛错。
		process.env.PI_STEWARD_CRASH_LOG = "none";
		expect(logRuntimeWarning(paths, `禁用配置 ${secret}`), "PI_STEWARD_CRASH_LOG=none 时必须静默跳过").toBe(undefined);
		process.env.PI_STEWARD_CRASH_LOG = crashFile;
		const blocked = join(dir, "blocked");
		mkdirSync(blocked, { recursive: true });
		// 把 path 指向目录：appendFileSync 必败（EISDIR），走既有异常隔离返回 undefined。
		expect(logRuntimeWarning(paths, "不可写路径", { path: blocked }), "日志落盘失败必须静默隔离").toBe(undefined);
		// 既有清理：/steward logs clear 同款 clearCrashLog 能清掉主文件与轮转备份。
		expect(clearCrashLog(crashFile), "既有清理入口应能清空崩溃日志").not.toBe(undefined);
		expect(!existsSync(crashFile), "清理后主日志必须消失").toBeTruthy();
	} finally {
		for (const rt of started) {
			try {
				rt.stop();
			} catch {
				// 已停过就算了。
			}
		}
		StewardRuntime.prototype.start = originalStart;
		delete reloadHandoff.__piStewardReload;
		if (prevCrashEnv === undefined) delete process.env.PI_STEWARD_CRASH_LOG;
		else process.env.PI_STEWARD_CRASH_LOG = prevCrashEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- stopAndWait：停机失败的告警缺口
it("stopAndWait：会话切换/切团队/关闭的停机失败必须留脱敏告警并继续收尾，正常启停不刷日志", async () => {
	const { StewardRuntime } = runtimeModule;
	const { createTeamDir, teamExists } = __load4;
	const extension = __load1;
	const registerSteward = extension.default;
	const dir = mkdtempSync(join(tmpdir(), "steward-stop-warn-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	saveTeam(paths, loadTeam(paths));
	const crashFile = join(dir, "crash", "crash.log");
	const prevCrashEnv = process.env.PI_STEWARD_CRASH_LOG;
	process.env.PI_STEWARD_CRASH_LOG = crashFile;
	// 令牌在运行时拼接：源码里不存完整形态，避免测试桩自身成为泄漏点。
	const leak = ["sk", "deadbeef", "cafe"].join("-");
	const originalStart = StewardRuntime.prototype.start;
	const originalStopAndWait = StewardRuntime.prototype.stopAndWait;
	const started: LooseRuntime[] = [];
	let rejectStop = false;
	StewardRuntime.prototype.start = function patched(this: unknown, ...args: unknown[]): Promise<void> {
		started.push(this as LooseRuntime);
		return dev<Promise<void>>((originalStart as (...a: unknown[]) => unknown).apply(this, args));
	};
	StewardRuntime.prototype.stopAndWait = function patched(this: unknown, ...args: unknown[]): Promise<void> {
		if (rejectStop) return Promise.reject(new Error(`rack 4s 未确认退出，残留 token=${leak}`));
		return dev<Promise<void>>((originalStopAndWait as (...a: unknown[]) => unknown).apply(this, args));
	};
	const makePi = (sent: string[]) => {
		const handlers = new Map<string, Handler>();
		const pi = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: (name: string, def: { handler: Handler }) => {
				handlers.set(`cmd:${name}`, def.handler);
			},
			registerTool: (def: { name: string }) => {
				handlers.set(`tool:${def.name}`, dev<Handler>(def));
			},
			registerShortcut: () => {},
			appendEntry: () => {},
			sendUserMessage: (text: string) => {
				sent.push(text);
			},
		};
		return { handlers, pi };
	};
	const notices: Array<{ text: string; level?: string }> = [];
	const ctxFor = (sessionId: string, reason = "startup") => ({
		reason,
		cwd: dir,
		hasUI: true,
		ui: {
			notify: (text: string, level: string) => {
					notices.push({ text, level });
				},
			setStatus: () => {},
			setWidget: () => {},
			theme: { fg: (_color: unknown, text: string) => text },
		},
		sessionManager: { getEntries: () => [], getSessionId: () => sessionId, getSessionFile: () => join(dir, "s.jsonl") },
	});
	const warningBlocks = () => {
		if (!existsSync(crashFile)) return [];
		return readFileSync(crashFile, "utf8")
			.split(/^===== /m)
			.filter((block) => block.includes("[runtime-warning]"));
	};
	try {
		const sent: string[] = [];
		const { handlers: h, pi } = makePi(sent);
		registerSteward(dev<Parameters<typeof registerSteward>[0]>(pi));
		await H(h, "session_start")({ reason: "startup" }, ctxFor("sess-stop-a"));
		await H(h, "cmd:steward")("status", ctxFor("sess-stop-a"));
		expect(lastStarted(started), "前置：应先启动实例").toBeTruthy();

		// ---- 1) session_start 摘旧实例（同 cwd 换 session）停机失败：继续恢复链路 ----
		rejectStop = true;
		await H(h, "session_start")({ reason: "startup" }, ctxFor("sess-stop-b"));
		const afterDetach = warningBlocks();
		expect(afterDetach.some((block) => block.includes("the old runtime on session/cwd switch")), `会话切换停机失败必须留告警：${JSON.stringify(afterDetach)}`).toBeTruthy();
		const detachBlock = afterDetach.find((block) => block.includes("the old runtime on session/cwd switch"));
		expect(detachBlock?.includes("Old session: sess-stop-a") && detachBlock?.includes("new session: sess-stop-b"), `告警必须带会话上下文：${detachBlock}`).toBeTruthy();
		expect(detachBlock?.includes("[REDACTED]") && !detachBlock?.includes(leak), `停机失败告警必须走 M13 脱敏：${detachBlock}`).toBeTruthy();

		// ---- 2) 切团队停机失败：切队照常完成 ----
		createTeamDir(dir, "beta");
		expect(teamExists(dir, "beta"), "前置：命名团队必须已建好").toBeTruthy();
		await H(h, "cmd:steward")("status", ctxFor("sess-stop-b"));
		notices.length = 0;
		await H(h, "cmd:steward")("team use beta", ctxFor("sess-stop-b"));
		expect(notices.some((notice) => notice.text.includes(`Switched to team "beta"`)), `停机失败不得阻断切团队：${JSON.stringify(notices)}`).toBeTruthy();
		const switchBlock = warningBlocks().find((block) => block.includes(`switching to team "beta" continues`));
		expect(switchBlock, `切团队停机失败必须留告警：${JSON.stringify(warningBlocks())}`).toBeTruthy();
		expect(dev<string>(switchBlock).includes("Team before switch: default") && dev<string>(switchBlock).includes("target team: beta"), `切团队告警必须带前后团队：${switchBlock}`).toBeTruthy();

		// ---- 3) 会话关闭停机失败：关闭与 reload 快照照常完成 ----
		rejectStop = true;
		const beforeClose = warningBlocks().length;
		await H(h, "session_shutdown")({ reason: "shutdown" }, ctxFor("sess-stop-b"));
		const closeBlock = warningBlocks().slice(beforeClose).find((block) => block.includes("session close and reload continue"));
		expect(closeBlock, `关闭期停机失败必须留告警：${JSON.stringify(warningBlocks().slice(beforeClose))}`).toBeTruthy();
		expect(dev<string>(closeBlock).includes("Close reason: shutdown") && dev<string>(closeBlock).includes("session: sess-stop-b"), `关闭告警必须带原因与会话：${closeBlock}`).toBeTruthy();

		// ---- 3b) detach 本身抛错（UI 清理异常）：必须留在保护域内，且旧实例仍要停机、后续恢复不被截断 ----
		// 测试桩的 ctx.ui 没有 setEditorComponent：attach 后 detachRuntime 的 ui.exit 必抛。
		rejectStop = false;
		await H(h, "cmd:steward")("attach", ctxFor("sess-stop-b"));
		const beforeDetachThrow = warningBlocks().length;
		await H(h, "session_start")({ reason: "startup" }, ctxFor("sess-stop-e"));
		const detachBlocks = warningBlocks().slice(beforeDetachThrow);
		const detachThrowBlock = detachBlocks.find((block) => block.includes("the old runtime's UI"));
		expect(detachThrowBlock, `detach 清理异常必须留告警：${JSON.stringify(detachBlocks)}`).toBeTruthy();
		expect(dev<string>(detachThrowBlock).includes("setEditorComponent") || dev<string>(detachThrowBlock).includes("is not a function"), `detach 异常必须带真实错误：${detachThrowBlock}`).toBeTruthy();
		expect(dev<string>(detachThrowBlock).includes("Old session: sess-stop-b") && dev<string>(detachThrowBlock).includes("old cwd:"), `界面清理告警必须带旧会话/旧目录：${detachThrowBlock}`).toBeTruthy();
		expect(!detachBlocks.some((block) => block.includes("the old runtime on session/cwd switch")), `停机本身成功时不得误报停机失败：${JSON.stringify(detachBlocks)}`).toBeTruthy();
		notices.length = 0;
		await H(h, "cmd:steward")("status", ctxFor("sess-stop-e"));
		expect(notices.some((notice) => notice.text.includes("Team is empty") || notice.text.includes("member(s) online") || notice.text.includes("steward")), `detach 抛错后恢复链路必须还能继续：${JSON.stringify(notices)}`).toBeTruthy();

		// ---- 4) 正常重复启停：不得平白刷告警（只有真实失败才落盘）----
		rejectStop = false;
		const beforeNormal = warningBlocks().length;
		await H(h, "session_start")({ reason: "startup" }, ctxFor("sess-stop-c"));
		await H(h, "session_shutdown")({ reason: "shutdown" }, ctxFor("sess-stop-c"));
		expect(warningBlocks().length, `正常启停不得新增停机告警：${JSON.stringify(warningBlocks().slice(beforeNormal))}`).toBe(beforeNormal);
	} finally {
		rejectStop = false;
		for (const rt of started) {
			try {
				rt.stop();
			} catch {
				// 已停过就算了。
			}
		}
		StewardRuntime.prototype.start = originalStart;
		StewardRuntime.prototype.stopAndWait = originalStopAndWait;
		delete reloadHandoff.__piStewardReload;
		if (prevCrashEnv === undefined) delete process.env.PI_STEWARD_CRASH_LOG;
		else process.env.PI_STEWARD_CRASH_LOG = prevCrashEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- detach 异常：界面清理抛错不能留下旧实例
it("detach 异常：界面清理抛错仍须释放旧实例、恰停机一次，交接后绑定新会话身份", async () => {
	const { StewardRuntime } = runtimeModule;
	const extension = __load1;
	const registerSteward = extension.default;
	const dir = mkdtempSync(join(tmpdir(), "steward-detach-ui-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	saveTeam(paths, loadTeam(paths));
	const crashFile = join(dir, "crash", "crash.log");
	const prevCrashEnv = process.env.PI_STEWARD_CRASH_LOG;
	process.env.PI_STEWARD_CRASH_LOG = crashFile;
	const originalStart = StewardRuntime.prototype.start;
	const originalStopAndWait = StewardRuntime.prototype.stopAndWait;
	const started: LooseRuntime[] = [];
	const stopped: LooseRuntime[] = [];
	let stopStub = "off";
	StewardRuntime.prototype.start = function patched(this: unknown, ...args: unknown[]): Promise<void> {
		started.push(this as LooseRuntime);
		return dev<Promise<void>>((originalStart as (...a: unknown[]) => unknown).apply(this, args));
	};
	StewardRuntime.prototype.stopAndWait = function patched(this: unknown, ...args: unknown[]): Promise<void> {
		if (stopStub !== "off") {
			stopped.push(dev<LooseRuntime>(this));
			return stopStub === "reject" ? Promise.reject(new Error("rack 未确认退出")) : Promise.resolve();
		}
		return dev<Promise<void>>((originalStopAndWait as (...a: unknown[]) => unknown).apply(this, args));
	};
	const makePi = (sent: string[]) => {
		const handlers = new Map<string, Handler>();
		const pi = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: (name: string, def: { handler: Handler }) => {
				handlers.set(`cmd:${name}`, def.handler);
			},
			registerTool: (def: { name: string }) => {
				handlers.set(`tool:${def.name}`, dev<Handler>(def));
			},
			registerShortcut: () => {},
			appendEntry: () => {},
			sendUserMessage: (text: string) => {
				sent.push(text);
			},
		};
		return { handlers, pi };
	};
	const notices: Array<{ text: string; level?: string }> = [];
	// 测试桩故意不带 setEditorComponent：attach 能进模式，ui.exit 还原编辑器时必抛。
	const ctxFor = (sessionId: string) => ({
		reason: "startup",
		cwd: dir,
		hasUI: true,
		ui: {
			notify: (text: string, level: string) => {
					notices.push({ text, level });
				},
			setStatus: () => {},
			setWidget: () => {},
			theme: { fg: (_color: unknown, text: string) => text },
		},
		sessionManager: { getEntries: () => [], getSessionId: () => sessionId, getSessionFile: () => join(dir, "s.jsonl") },
	});
	const warningBlocks = () => {
		if (!existsSync(crashFile)) return [];
		return readFileSync(crashFile, "utf8")
			.split(/^===== /m)
			.filter((block) => block.includes("[runtime-warning]"));
	};
	try {
		const sent: string[] = [];
		const { handlers: h, pi } = makePi(sent);
		registerSteward(dev<Parameters<typeof registerSteward>[0]>(pi));
		await H(h, "session_start")({ reason: "startup" }, ctxFor("sess-ui-old"));
		await H(h, "cmd:steward")("attach", ctxFor("sess-ui-old"));
		const old = lastStarted(started);
		expect(old, "前置：attach 应先启动旧实例").toBeTruthy();
		stopStub = "resolve";
		const before = warningBlocks().length;
		await H(h, "session_start")({ reason: "startup" }, ctxFor("sess-ui-new"));
		const blocks = warningBlocks().slice(before);
		expect(stopped.length === 1 && idx(stopped, 0) === old, `界面清理抛错后旧实例必须恰停一次：${stopped.length} 次`).toBeTruthy();
		const uiBlock = blocks.find((block) => block.includes("clean up the old runtime's UI"));
		expect(uiBlock, `界面清理异常必须单独留诊断：${JSON.stringify(blocks)}`).toBeTruthy();
		expect(dev<string>(uiBlock).includes("setEditorComponent") || dev<string>(uiBlock).includes("is not a function"), `界面诊断必须带真实错误：${uiBlock}`).toBeTruthy();
		expect(!blocks.some((block) => block.includes("the old runtime on session/cwd switch")), `停机成功时不得报停机失败：${JSON.stringify(blocks)}`).toBeTruthy();
		// 交接后必须绑新身份：旧实例不得被 ensureRuntime 复用。
		await H(h, "cmd:steward")("status", ctxFor("sess-ui-new"));
		expect(lastStarted(started), "旧实例被复用：交接后仍命中旧 runtime").not.toBe(old);
		expect(lastStarted(started).options.sessionId, `新实例必须绑新会话：${lastStarted(started).options.sessionId}`).toBe("sess-ui-new");
		expect(stopped.length, `交接后不得再停旧实例：${stopped.length} 次`).toBe(1);

		// 双失败：界面清理抛错 + stopAndWait 拒绝。两类诊断必须各一条，界面日志不得预告停机结果。
		await H(h, "cmd:steward")("attach", ctxFor("sess-ui-new"));
		const old2 = lastStarted(started);
		stopStub = "reject";
		const beforeDouble = warningBlocks().length;
		await H(h, "session_start")({ reason: "startup" }, ctxFor("sess-ui-new2"));
		const doubleBlocks = warningBlocks().slice(beforeDouble);
		const uiOnly = doubleBlocks.find((block) => block.includes("the old runtime's UI"));
		const stopOnly = doubleBlocks.find((block) => block.includes("the old runtime on session/cwd switch"));
		expect(uiOnly && stopOnly, `双失败必须两类诊断各一条：${JSON.stringify(doubleBlocks)}`).toBeTruthy();
		expect(!dev<string>(uiOnly).includes("stop") && !dev<string>(uiOnly).includes("停机"), `界面日志不得预告停机结果：${uiOnly}`).toBeTruthy();
		expect(dev<string>(stopOnly).includes("Old session: sess-ui-new") && dev<string>(stopOnly).includes("new session: sess-ui-new2"), `停机失败诊断必须带新旧会话：${stopOnly}`).toBeTruthy();
		expect(stopped.length === 2 && last(stopped) === old2, `双失败下旧实例仍须恰停一次：${stopped.length} 次`).toBeTruthy();
		await H(h, "cmd:steward")("status", ctxFor("sess-ui-new2"));
		expect(lastStarted(started).options.sessionId, `双失败后交接仍须绑新会话：${lastStarted(started)?.options.sessionId}`).toBe("sess-ui-new2");
	} finally {
		stopStub = "off";
		for (const rt of started) {
			try {
				rt.stop();
			} catch {
				// 已停过就算了。
			}
		}
		StewardRuntime.prototype.start = originalStart;
		StewardRuntime.prototype.stopAndWait = originalStopAndWait;
		delete reloadHandoff.__piStewardReload;
		if (prevCrashEnv === undefined) delete process.env.PI_STEWARD_CRASH_LOG;
		else process.env.PI_STEWARD_CRASH_LOG = prevCrashEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---------------------------------------------------------------- boss 直投失败：三处都不能吞掉回执
it("deliverBossDirect：前台投递失败时三处都必须把回执留在缓冲里，恢复后按原序合成一次投出", async () => {
	const { StewardRuntime } = runtimeModule;
	const { mergeFollowUpTexts } = __load2;
	const dir = mkdtempSync(join(tmpdir(), "steward-boss-direct-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	saveTeam(paths, loadTeam(paths));
	const sent: Array<{ text: string; delivery?: string }> = [];
	const dead = { value: false };
	const runtime = dev<LooseRuntime>(new StewardRuntime({
		cwd: dir,
		sessionId: "sess-boss-direct",
		deliverToBoss: (text, delivery) => {
			sent.push({ text, delivery });
			return dead.value ? false : true;
		},
	}));
	try {
		const segments = (text: string) => text.split("\n\n---\n\n");

		// A) boss 空闲 + 缓冲已有 2 条 + 投递失败：整段（含本次）留在缓冲里，顺序不变。
		runtime.config.bossDelivery = "queue";
		runtime.followUpBatcher.enqueue("boss", { text: "甲" });
		runtime.followUpBatcher.enqueue("boss", { text: "乙" });
		const mergedABC = mergeFollowUpTexts([{ text: "甲" }, { text: "乙" }, { text: "丙" }]);
		dead.value = true;
		runtime.delivery.deliverBossDirect("丙", false);
		expect(sent.length === 1 && last(sent).text === mergedABC, `失败那次应按「已有 + 本次」合并投一次：${JSON.stringify(sent)}`).toBeTruthy();
		expect(runtime.followUpBatcher.count("boss"), `失败后缓冲里应剩一条合成载荷，实际 ${runtime.followUpBatcher.count("boss")}`).toBe(1);

		// B) 恢复可达后 flush：一条合成载荷原样投出，且不会叠出双 `---`。
		dead.value = false;
		expect(runtime.flushFollowUps("boss"), "恢复可达后应投出并返回 true").toBe(true);
		expect(sent.length, `恢复后应只补投一次，实际 ${sent.length}：${JSON.stringify(sent)}`).toBe(2);
		expect(last(sent).text, `回填后正文必须与失败那次逐字相同：${JSON.stringify(last(sent).text)}`).toBe(mergedABC);
		expect(segments(last(sent).text).length, `回填不得叠出多余分隔符：${JSON.stringify(last(sent).text)}`).toBe(3);
		expect(runtime.followUpBatcher.count("boss"), "投出后缓冲应清空").toBe(0);

		// C-1) 配置成 steer 时投不出去：降级留在缓冲，不丢（宁可下轮走 queue）。
		runtime.config.bossDelivery = "steer";
		dead.value = true;
		runtime.delivery.deliverBossDirect("急件一", false);
		expect(last(sent).delivery, `应先按 steer 尝试：${JSON.stringify(last(sent))}`).toBe("steer");
		expect(runtime.followUpBatcher.count("boss"), `steer 失败后必须降级留在缓冲，实际 ${runtime.followUpBatcher.count("boss")}`).toBe(1);
		dead.value = false;
		expect(runtime.flushFollowUps("boss"), "降级条目恢复可达后应能投出").toBe(true);
		expect(last(sent).text === "急件一" && last(sent).delivery === "queue", `降级条目应走 queue 投原文：${JSON.stringify(last(sent))}`).toBeTruthy();
		expect(runtime.followUpBatcher.count("boss"), "降级条目投出后缓冲应清空").toBe(0);

		// C-2) boss 在跑 + 连发到阈值：`enqueue` 交出的整段转入 steerBatcher，turn_end 刷出时投不出去必须整段回填。
		runtime.config.bossDelivery = "auto";
		runtime.setBossState("running");
		dead.value = true;
		const five = ["凑数一", "凑数二", "凑数三", "凑数四", "凑数五"];
		for (const text of five.slice(0, 4)) runtime.delivery.deliverBossDirect(text, false);
		expect(runtime.followUpBatcher.count("boss"), `未到阈值应照常缓冲，实际 ${runtime.followUpBatcher.count("boss")}`).toBe(4);
		const mergedFive = mergeFollowUpTexts(five.map((text) => ({ text })));
		runtime.delivery.deliverBossDirect(last(five), false);
		expect(runtime.followUpBatcher.count("boss") === 0 && runtime.steerBatcher.count("boss") === 5, `第 5 条应整段转入 steerBatcher 待 turn_end 合并注入：fu=${runtime.followUpBatcher.count("boss")}, steer=${runtime.steerBatcher.count("boss")}`).toBeTruthy();
		expect(runtime.flushSteers("boss"), "前台不可达时 flushSteers 应返回 false").toBe(false);
		expect(last(sent).text === mergedFive && last(sent).delivery === "steer", `turn_end 应尝试一次 steer 投递：${JSON.stringify(last(sent))}`).toBeTruthy();
		expect(runtime.followUpBatcher.count("boss") === 1 && runtime.steerBatcher.count("boss") === 0, `steer 失败后必须整段回填一条至 followUpBatcher：fu=${runtime.followUpBatcher.count("boss")}, steer=${runtime.steerBatcher.count("boss")}`).toBeTruthy();
		dead.value = false;
		runtime.setBossState("idle");
		expect(runtime.flushFollowUps("boss"), "恢复可达后应投出").toBe(true);
		expect(last(sent).text, `回填后 5 条必须原序保真：${JSON.stringify(last(sent).text)}`).toBe(mergedFive);
		expect(segments(last(sent).text).length, "回填后仍是 5 条正文").toBe(5);
		expect(runtime.followUpBatcher.count("boss"), "投出后缓冲应清空").toBe(0);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

// ---- 暂离与召回：解雇 = 暂离，30 分钟窗口，整部门解散 ----
