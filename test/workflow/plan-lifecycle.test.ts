import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import * as __load0 from "../../src/extension/plan-entry.js";
import * as __load1 from "../../src/extension/steward.js";
import { runStewardCommand } from "../../src/index.js";
import { loadConfig } from "../../src/project/config.js";
import { stewardPaths } from "../../src/project/paths.js";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { DEFAULT_CONFIG } from "../../src/team/types.js";
import * as __load3 from "../../src/tools/member/index.js";
import * as __load2 from "../../src/tools/member/plan.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { freshProject } from "../helpers/fixture.js";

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

/** 旧 `.mjs` 域用手写假对象驱动扩展与工具；迁移期只放宽结构类型，断言与用例标题一律不放宽。 */
type Handler = (...args: unknown[]) => unknown;
type ToolResult = { isError?: boolean; content: Array<{ text?: string }>; details?: { taskId?: string; target?: string } };
type ToolLike = { name: string; parameters: { properties: Record<string, unknown> }; execute: (...args: unknown[]) => Promise<ToolResult> };
const asApi = (api: object): ExtensionAPI => api as unknown as ExtensionAPI;
const asCtx = (ctx: object): ExtensionContext => ctx as unknown as ExtensionContext;
const asTool = (tool: unknown): ToolLike => tool as ToolLike;
const hook = (handlers: Map<string, Handler>, name: string): Handler => handlers.get(name) ?? (() => undefined);
const deferred = <T>() => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
};


it("M4：先校验再落盘 —— 非法 plan 输入不污染账本，合法 plan 更新并随结单归档报告", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-m4-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		// 未建根任务前调 plan 直接报错，不产生脏记录
		const noRoot = runtime.updatePlan("boss", {
			steps: [
				{ title: "步骤一", status: "pending" },
				{ title: "步骤二", status: "pending" },
			],
		});
		expect(!noRoot.ok && /No active root task/.test(noRoot.message), `无根任务时应拒绝：${JSON.stringify(noRoot)}`).toBeTruthy();

		const rootTask = await runtime.createTask("boss", "重构计划系统", undefined, undefined, {
			files: ["src/workflow/task-plan.ts"],
			verify: "pnpm unit",
		});

		// 非法 plan（双 in_progress）不污染原快照
		const bad = runtime.updatePlan("boss", {
			steps: [
				{ title: "步骤一", status: "in_progress" },
				{ title: "步骤二", status: "in_progress" },
			],
		});
		expect(!bad.ok && runtime.bossActivePlan() === undefined, "非法 plan 不得污染账本").toBeTruthy();

		// 合法 plan 写入账本且不因漏打勾阻断结单，结单时自动将 ## Plan 写入报告
		const good = runtime.updatePlan("boss", {
			note: "核心改造完成",
			steps: [
				{ title: "梳理依赖", status: "done" },
				{ title: "迁移单测", status: "in_progress" },
			],
		});
		expect(good.ok && runtime.bossActivePlan()?.plan.steps.length === 2, `合法 plan 应生效：${JSON.stringify(good)}`).toBeTruthy();

		const closed = await runtime.finishTask("boss", rootTask.taskId, { outcome: "done", summary: "全量完成" });
		expect(closed.ok && runtime.bossActivePlan() === undefined, `根任务结单应清空活跃 Plan：${JSON.stringify(closed)}`).toBeTruthy();
		if (!closed.ok) throw new Error(`根任务结单应成功：${closed.message}`);
		const reportPath = closed.reportPath;
		if (reportPath === undefined) throw new Error("根任务结单应落盘报告");
		expect(existsSync(reportPath), "根任务结单应落盘报告").toBeTruthy();
		const reportText = readFileSync(reportPath, "utf8");
		expect(reportText.includes("## Plan") &&
				reportText.includes("- [x] 梳理依赖") &&
				reportText.includes("- [-] 迁移单测") &&
				reportText.indexOf("## Plan") < reportText.indexOf("## Result"), `报告应在 ## Result 前归档最终 Plan 快照：\n${reportText}`).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("M4：切树回退与 reload 恢复 Boss PlanEntry（兼容旧版 version:1 会话记录）", async () => {
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const { writePlanEntry, readPlanEntry } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-m4b-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		const sm = SessionManager.inMemory(dir);
		const fakePi = { appendEntry: (customType: string, data: unknown) => sm.appendCustomEntry(customType, data) };
		const fakeCtx = { sessionManager: sm };

		const rootTask = await runtime.createTask("boss", "分支回退测试");
		runtime.updatePlan("boss", {
			note: "初版",
			steps: [
				{ title: "第一步", status: "in_progress" },
				{ title: "第二步", status: "pending" },
			],
		});
		writePlanEntry(asApi(fakePi), {
			taskId: rootTask.taskId,
			task: runtime.currentTask,
			bossPlan: runtime.bossActivePlan()?.plan ?? null,
		});
		const leafV1 = sm.getLeafId();

		// 推进到第二步并记入新分支节点
		runtime.updatePlan("boss", {
			note: "二版",
			steps: [
				{ title: "第一步", status: "done" },
				{ title: "第二步", status: "in_progress" },
			],
		});
		writePlanEntry(asApi(fakePi), {
			taskId: rootTask.taskId,
			task: runtime.currentTask,
			bossPlan: runtime.bossActivePlan()?.plan ?? null,
		});
		expect(runtime.bossActivePlan()?.plan.steps[0]?.status, "新分支首步已 done").toBe("done");

		// /tree 切回旧叶子节点：Boss 的 Plan 快照随之回滚到初版
		if (leafV1 === null) throw new Error("会话已有叶子节点");
		sm.branch(leafV1);
		const restored = readPlanEntry(asCtx(fakeCtx));
		runtime.restoreBossBranchPlan(restored);
		const afterRollback = runtime.bossActivePlan()?.plan;
		expect(afterRollback?.note === "初版" && afterRollback.steps[0]?.status === "in_progress", `切树回滚后应恢复旧分支的 Plan 快照：${JSON.stringify(afterRollback)}`).toBeTruthy();

		// 兼容旧版 version:1 entry：只读提取 task，不抛错
		const smLegacy = SessionManager.inMemory(dir);
		smLegacy.appendCustomEntry("steward-plan", { version: 1, phase: "confirmed", draft: { task: "旧会话遗留任务" } });
		const legacyRestored = readPlanEntry(asCtx({ sessionManager: smLegacy }));
		expect(legacyRestored?.task === "旧会话遗留任务" && legacyRestored.bossPlan === undefined, `旧 version:1 应平滑提取 task：${JSON.stringify(legacyRestored)}`).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("M10：/steward plan 优先打开视图「执行计划」页签，非交互或 --plain 回退完整纯文本步骤树", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-m10-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		await runtime.createTask("boss", "多步架构升级");
		runtime.updatePlan("boss", {
			note: "推进中",
			steps: Array.from({ length: 8 }, (_, i) => ({
				title: `第 ${i + 1} 步关键动作`,
				status: i === 0 ? "done" : i === 1 ? "in_progress" : "pending",
			})),
		});

		const openedTabs: string[] = [];
		const notes: string[] = [];
		await runStewardCommand("plan", {
			runtime,
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: { cwd: dir, ui: { notify: (t: string) => notes.push(t), confirm: async () => true } },
			resetAll: () => {},
			reviewPendingHire: async () => {},
			openView: (tab?: string): boolean => {
				if (tab !== undefined) openedTabs.push(tab);
				return true;
			},
		});
		expect(openedTabs.length === 1 && openedTabs[0] === "plans" && notes.length === 0, `/steward plan 交互环境应直达视图 plans 页签：${JSON.stringify({ openedTabs, notes })}`).toBeTruthy();

		// 显式传 --plain 或非交互环境（openView 返回 false）输出完整步骤树文本
		await runStewardCommand("plan --plain", {
			runtime,
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: { cwd: dir, ui: { notify: (t: string) => notes.push(t), confirm: async () => true } },
			resetAll: () => {},
			reviewPendingHire: async () => {},
			openView: () => true,
		});
		expect(notes.length === 1 && notes[0]?.includes("1/8 steps · 推进中") && notes[0]?.includes("第 8 步关键动作"), `--plain 应输出完整 8 步计划树：\n${notes[0]}`).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("L2：旧配置里的 approvalTimeoutMs 仍能读，且不再出现在当前配置结构里", async () => {
	const { paths } = freshProject("config-legacy");
	mkdirSync(paths.root, { recursive: true });
	writeFileSync(paths.config, JSON.stringify({ approvalTimeoutMs: 1000, rackSize: 2 }), "utf8");
	expect(loadConfig(paths).rackSize, "旧配置里的有效字段仍要读出来").toBe(2);
	expect(!("approvalTimeoutMs" in DEFAULT_CONFIG), "审批没有时限，配置结构里不该再留这个字段").toBeTruthy();
});

it("真实扩展钩子：Boss create_task + plan + update_task + reload 后完整保留根任务与步骤树", async () => {
	const { default: install } = __load1;
	const handlers = new Map<string, Handler>();
	const branch: unknown[] = [];
	const notes: string[] = [];
	const fakePi = {
		on: (name: string, fn: Handler) => handlers.set(name, fn),
		registerCommand: (name: string, def: { handler: Handler }) => handlers.set(`cmd:${name}`, def.handler),
		registerTool: (def: { name: string } & Record<string, unknown>) => handlers.set(`tool:${def.name}`, def as unknown as Handler),
		appendEntry: (customType: string, data: unknown) => branch.push({ type: "custom", customType, data }),
		sendMessage: () => {},
		sendUserMessage: () => {},
	};
	install(asApi(fakePi));
	expect(!handlers.has("tool:propose_plan") && !handlers.has("tool:finish"), "已彻底移除 propose_plan 与 finish 工具").toBeTruthy();
	expect(handlers.has("tool:plan") && handlers.has("tool:update_task"), "应注册 plan 与 update_task 工具").toBeTruthy();

	const dir = mkdtempSync(join(tmpdir(), "steward-ext-plan-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const ctx = {
		cwd: dir,
		hasUI: false,
		ui: {
			confirm: async () => true,
			notify: (text: string) => notes.push(text),
			input: async () => undefined,
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			setEditorComponent: () => {},
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
		},
		sessionManager: { getBranch: () => branch, getSessionId: () => "sess-ext-plan", getEntries: () => branch },
	};
	try {
		await hook(handlers, "session_start")({ type: "session_start", reason: "startup" }, ctx);
		await hook(handlers, "cmd:steward")("start 登录改造", ctx);

		const createTaskTool = asTool(hook(handlers, "tool:create_task"));
		const planTool = asTool(hook(handlers, "tool:plan"));
		const updateTaskTool = asTool(hook(handlers, "tool:update_task"));
		const finishTaskTool = asTool(hook(handlers, "tool:finish_task"));

		const created = await createTaskTool.execute("c1", { target: "boss", goal: "完成登录改造 v1", verify: "pnpm unit" }, undefined, undefined, ctx);
		expect(!created.isError && created.details?.target === "boss", `Boss 自建根任务应成功：${JSON.stringify(created)}`).toBeTruthy();
		const rootId = String(created.details?.taskId);

		const planned = await planTool.execute("p1", {
			note: "先改后端鉴权",
			steps: [
				{ title: "核查鉴权中间件", status: "done" },
				{ title: "调整需求契约", status: "in_progress" },
				{ title: "验收收尾", status: "pending" },
			],
		}, undefined, undefined, ctx);
		expect(!planned.isError && planned.content[0]?.text === "Plan updated", `plan 工具应返回零 Token 常量回执：${JSON.stringify(planned)}`).toBeTruthy();

		const patched = await updateTaskTool.execute("u1", { taskId: rootId, goal: "完成登录改造 v2（支持 SSO）" }, undefined, undefined, ctx);
		expect(!patched.isError && /updated/.test(patched.content[0]?.text ?? ""), `update_task 应成功修订根任务：${JSON.stringify(patched)}`).toBeTruthy();

		// 触发 session reload：根任务与步骤树均不丢失
		await hook(handlers, "session_shutdown")({ type: "session_shutdown", reason: "reload" }, ctx);
		await hook(handlers, "session_start")({ type: "session_start", reason: "reload" }, ctx);
		notes.length = 0;
		await hook(handlers, "cmd:steward")("plan --plain", ctx);
		expect(notes[0]?.includes("完成登录改造 v2（支持 SSO）") && notes[0]?.includes("1/3 steps · 先改后端鉴权"), `reload 后应保留更新后的根任务标题与 Plan 树：\n${notes[0]}`).toBeTruthy();

		const finished = await finishTaskTool.execute("f1", { taskId: rootId, outcome: "done" }, undefined, undefined, ctx);
		expect(!finished.isError, `finish_task 应能结掉自身根任务：${JSON.stringify(finished)}`).toBeTruthy();
	} finally {
		await hook(handlers, "session_shutdown")({ type: "session_shutdown" }, ctx);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("M6：多条根任务时主计划只读 Current 的步骤，省略 taskId 的 plan 写 Current，结掉 A 后切到 B", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-m5-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		const a = await runtime.createTask("boss", "根任务 A：登录改造");
		const b = await runtime.createTask("boss", "根任务 B：导出重构");

		// 只有 B 有计划：Current 是 A，主计划必须留空，不能拿 B 的步骤树去配 A 的标题。
		const planB = runtime.updatePlan("boss", {
			taskId: b.taskId,
			steps: [
				{ title: "B-盘点导出点", status: "in_progress" },
				{ title: "B-补回归", status: "pending" },
			],
		});
		expect(planB.ok && planB.taskId === b.taskId, `显式 taskId 仍须能写非 Current 的根单：${JSON.stringify(planB)}`).toBeTruthy();
		expect(runtime.bossActivePlan(), `Current(A) 没有计划时不得借用 B 的步骤：${JSON.stringify(runtime.bossActivePlan())}`).toBe(undefined);

		// 省略 taskId：落点必须跟着界面 `[TASKS] Current`（先建的 A），而不是后建的 B。
		const planA = runtime.updatePlan("boss", {
			steps: [
				{ title: "A-定位旧回调", status: "in_progress" },
				{ title: "A-补回归", status: "pending" },
			],
		});
		expect(planA.ok && planA.taskId === a.taskId, `省略 taskId 的 plan 必须落在 Current(A)：${JSON.stringify(planA)}`).toBeTruthy();
		const main = runtime.bossActivePlan();
		expect(main?.taskId === a.taskId && main?.plan.steps[0]?.title === "A-定位旧回调", `主计划应与 Current 同一条根单：${JSON.stringify(main)}`).toBeTruthy();

		// 结掉 A：Current 与主计划一起切到 B，省略 taskId 的 plan 也跟着切。
		const closed = await runtime.finishTask("boss", a.taskId, { outcome: "done" });
		expect(closed.ok, `结掉 A 应成功：${JSON.stringify(closed)}`).toBeTruthy();
		const switched = runtime.bossActivePlan();
		expect(switched?.taskId === b.taskId && switched?.plan.steps[0]?.title === "B-盘点导出点", `结掉 A 后主计划必须切到 B 的步骤：${JSON.stringify(switched)}`).toBeTruthy();
		const planB2 = runtime.updatePlan("boss", {
			steps: [
				{ title: "B-盘点导出点", status: "done" },
				{ title: "B-补回归", status: "in_progress" },
			],
		});
		expect(planB2.ok && planB2.taskId === b.taskId, `结掉 A 后省略 taskId 的 plan 应落到 B：${JSON.stringify(planB2)}`).toBeTruthy();
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("真实扩展钩子：两条根任务时 plan 省略 taskId 跟着 [TASKS] Current 走，结掉 A 后切到 B", async () => {
	const { default: install } = __load1;
	const handlers = new Map<string, Handler>();
	const branch: unknown[] = [];
	const fakePi = {
		on: (name: string, fn: Handler) => handlers.set(name, fn),
		registerCommand: (name: string, def: { handler: Handler }) => handlers.set(`cmd:${name}`, def.handler),
		registerTool: (def: { name: string } & Record<string, unknown>) => handlers.set(`tool:${def.name}`, def as unknown as Handler),
		appendEntry: (customType: string, data: unknown) => branch.push({ type: "custom", customType, data }),
		sendMessage: () => {},
		sendUserMessage: () => {},
	};
	install(asApi(fakePi));
	const dir = mkdtempSync(join(tmpdir(), "steward-ext-multiroot-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const ctx = {
		cwd: dir,
		hasUI: false,
		ui: {
			inMode: true,
			confirm: async () => true,
			notify: () => {},
			input: async () => undefined,
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			setEditorComponent: () => {},
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
		},
		sessionManager: { getBranch: () => branch, getSessionId: () => "sess-ext-multiroot", getEntries: () => branch },
	};
	// 真实注入入口：`context_with_system` 返回的就是 boss 下一轮看到的动态状态块。
	const liveBlock = async (): Promise<string> => {
		const applied = (await hook(handlers, "context_with_system")({ messages: [{ role: "user", content: "继续" }] }, ctx)) as
			| { messages?: Array<{ content?: unknown }> }
			| undefined;
		const list = applied?.messages ?? [];
		const hit = list.find((m) => typeof m.content === "string" && m.content.includes("[STEWARD ACTIVE"));
		return typeof hit?.content === "string" ? hit.content : "";
	};
	const steps = (prefix: string) => [
		{ title: `${prefix}-定位`, status: "in_progress" },
		{ title: `${prefix}-收尾`, status: "pending" },
	];
	try {
		await hook(handlers, "session_start")({ type: "session_start", reason: "startup" }, ctx);
		await hook(handlers, "cmd:steward")("start 多根任务顺序", ctx);
		const create = asTool(hook(handlers, "tool:create_task"));
		const plan = asTool(hook(handlers, "tool:plan"));
		const finish = asTool(hook(handlers, "tool:finish_task"));
		const a = await create.execute("c1", { target: "boss", goal: "根任务 A：登录改造" }, undefined, undefined, ctx);
		const b = await create.execute("c2", { target: "boss", goal: "根任务 B：导出重构" }, undefined, undefined, ctx);
		const idA = a.details?.taskId ?? "";
		const idB = b.details?.taskId ?? "";
		expect(idA && idB && idA !== idB, `两条根任务都应建成：${JSON.stringify([a.details, b.details])}`).toBeTruthy();

		const p1 = await plan.execute("p1", { steps: steps("A") }, undefined, undefined, ctx);
		expect(!p1.isError && p1.details?.taskId === idA, `省略 taskId 的 plan 必须落到块里的 Current(A)：${JSON.stringify(p1.details)}`).toBeTruthy();
		const block1 = await liveBlock();
		expect(block1.includes(`Current: ${idA}`) && block1.includes("A-定位") && !block1.includes("B-"), `状态块应把 A 显示为 Current 并只带 A 的步骤：\n${block1}`).toBeTruthy();

		const closed = await finish.execute("f1", { taskId: idA, outcome: "done" }, undefined, undefined, ctx);
		expect(!closed.isError, `结掉 A 应成功：${JSON.stringify(closed)}`).toBeTruthy();
		const p2 = await plan.execute("p2", { steps: steps("B") }, undefined, undefined, ctx);
		expect(!p2.isError && p2.details?.taskId === idB, `结掉 A 后省略 taskId 的 plan 应切到 B：${JSON.stringify(p2.details)}`).toBeTruthy();
		// Boss 自身根单变更落入 lazyScope：当轮未搭上压缩/TTL 便车时继续原地冻结保缓存；触发压缩便车后重锚出最新 B。
		const frozen = await liveBlock();
		expect(frozen.includes(`Current: ${idA}`), `未到便车窗口时应继续原地冻结旧块保缓存：\n${frozen}`).toBeTruthy();
		await hook(handlers, "session_compact")({}, ctx);
		const block2 = await liveBlock();
		expect(block2.includes(`Current: ${idB}`) && block2.includes("B-定位") && !block2.includes("A-"), `结掉 A 后重锚的状态块应把 B 显示为 Current 并只带 B 的步骤：\n${block2}`).toBeTruthy();
	} finally {
		await hook(handlers, "session_shutdown")({ type: "session_shutdown" }, ctx);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("真实扩展钩子：create_task → 重载 → update_task 只改 goal，结构化契约无损（逗号+空格文件名、context 含字段前缀行）", async () => {
	const { default: install } = __load1;
	const handlers = new Map<string, Handler>();
	const branch: unknown[] = [];
	const fakePi = {
		on: (name: string, fn: Handler) => handlers.set(name, fn),
		registerCommand: (name: string, def: { handler: Handler }) => handlers.set(`cmd:${name}`, def.handler),
		registerTool: (def: { name: string } & Record<string, unknown>) => handlers.set(`tool:${def.name}`, def as unknown as Handler),
		appendEntry: (customType: string, data: unknown) => branch.push({ type: "custom", customType, data }),
		sendMessage: () => {},
		sendUserMessage: () => {},
	};
	install(asApi(fakePi));
	const dir = mkdtempSync(join(tmpdir(), "steward-ext-brief-"));
	const paths = stewardPaths(dir);
	const ctx = {
		cwd: dir,
		hasUI: false,
		ui: {
			confirm: async () => true,
			notify: () => {},
			input: async () => undefined,
			setStatus: () => {},
			setWidget: () => {},
			setFooter: () => {},
			setEditorComponent: () => {},
			theme: { fg: (_c: string, t: string) => t, bold: (t: string) => t },
		},
		sessionManager: { getBranch: () => branch, getSessionId: () => "sess-ext-brief", getEntries: () => branch },
	};
	const ledgerRecord = (taskId: string) => {
		const raw = JSON.parse(readFileSync(paths.tasks, "utf8"));
		return raw.tasks.find((task: { taskId?: string }) => task.taskId === taskId);
	};
	// 正文不可逆解析的两处硬伤：文件名自带「逗号+空格」会被当两个条目；context 里的 `- verify:` 行会被当新字段。
	const context = "Read this note\n- verify: literal example\nEnd of note";
	const files = ["src/part, draft.ts", "src/a.ts"];
	try {
		await hook(handlers, "session_start")({ type: "session_start", reason: "startup" }, ctx);
		await hook(handlers, "cmd:steward")("start 契约无损验证", ctx);
		const created = await asTool(hook(handlers, "tool:create_task")).execute(
			"c1",
			{ target: "boss", goal: "迁移导出流水线", files, context, boundaries: ["不改 src/tui"], verify: "pnpm unit" },
			undefined,
			undefined,
			ctx,
		);
		expect(!created.isError, `create_task 应成功：${JSON.stringify(created)}`).toBeTruthy();
		const rootId = String(created.details?.taskId);
		const createdRec = ledgerRecord(rootId);
		expect(JSON.stringify(createdRec?.brief), `新工单必须落盘结构化契约（含 goal 原文）：${JSON.stringify(createdRec?.brief)}`).toBe(JSON.stringify({ goal: "迁移导出流水线", files, context, boundaries: ["不改 src/tui"], verify: "pnpm unit" }));

		// 真重载：重启会话后从 tasks.json 重新读回账本。
		await hook(handlers, "session_shutdown")({ type: "session_shutdown", reason: "reload" }, ctx);
		await hook(handlers, "session_start")({ type: "session_start", reason: "reload" }, ctx);
		expect(JSON.stringify(ledgerRecord(rootId)?.brief?.files), "重载不得丢掉结构化契约").toBe(JSON.stringify(files));

		const updated = await asTool(hook(handlers, "tool:update_task")).execute(
			"u1",
			{ taskId: rootId, goal: "迁移导出流水线 v2" },
			undefined,
			undefined,
			ctx,
		);
		expect(!updated.isError && /updated/.test(updated.content[0]?.text ?? ""), `update_task 应成功：${JSON.stringify(updated)}`).toBeTruthy();
		const merged = ledgerRecord(rootId);
		expect(merged.text.startsWith("迁移导出流水线 v2\n"), `只改 goal：\n${merged.text}`).toBeTruthy();
		expect(JSON.stringify(merged.brief?.files), `文件名含「逗号+空格」不得被拆：${JSON.stringify(merged.brief?.files)}`).toBe(JSON.stringify(files));
		expect(merged.brief?.context, `context 含字段前缀行必须原样保留：${JSON.stringify(merged.brief?.context)}`).toBe(context);
		expect(merged.text.includes(`- context: ${context}`), `展示正文必须紧凑原样带着完整 context（含字段前缀行）：\n${merged.text}`).toBeTruthy();
		expect(JSON.stringify(merged.brief?.boundaries), "未改字段不得丢失").toBe(JSON.stringify(["不改 src/tui"]));

		// goal 自带换行 + `- verify:` 字段样式行、且没有任何选填项：正文解析只能截到第一行，
		// 局部改 context 时 goal 必须整段保留（这就是把 goal 也放进结构化契约的原因）。
		const trickyGoal = "迁移导出流水线（分两步）\n- verify: 手工核对导出样例";
		const tricky = await asTool(hook(handlers, "tool:create_task")).execute(
			"c2",
			{ target: "boss", goal: trickyGoal },
			undefined,
			undefined,
			ctx,
		);
		expect(!tricky.isError, `无选填项的 create_task 也应成功：${JSON.stringify(tricky)}`).toBeTruthy();
		const trickyId = String(tricky.details?.taskId);
		const trickyCreated = ledgerRecord(trickyId);
		expect(trickyCreated?.brief?.goal, `无选填项工单也要存 goal 原文：${JSON.stringify(trickyCreated?.brief)}`).toBe(trickyGoal);
		await hook(handlers, "session_shutdown")({ type: "session_shutdown", reason: "reload" }, ctx);
		await hook(handlers, "session_start")({ type: "session_start", reason: "reload" }, ctx);
		const trickyUpdated = await asTool(hook(handlers, "tool:update_task")).execute(
			"u2",
			{ taskId: trickyId, context: "补一条背景" },
			undefined,
			undefined,
			ctx,
		);
		expect(!trickyUpdated.isError, `update_task 应成功：${JSON.stringify(trickyUpdated)}`).toBeTruthy();
		const trickyRec = ledgerRecord(trickyId);
		expect(trickyRec.text.startsWith(`${trickyGoal}\n`), `只改 context 时 goal 的换行与字段样式行不得被截断：\n${trickyRec.text}`).toBeTruthy();
		expect(trickyRec.brief?.goal === trickyGoal && trickyRec.brief?.context === "补一条背景", "契约里 goal 与新字段都要在").toBeTruthy();
	} finally {
		await hook(handlers, "session_shutdown")({ type: "session_shutdown" }, ctx);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worker 多活跃 plan：非 git 重激活可达，显式 taskId 提示可执行且归属校验生效", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-worker-plan-probe-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	rt.pool.insert = async () => "";
	rt.pool.say = async () => {};
	const entered = deferred<void>();
	const hold = deferred<void>();
	let calls = 0;
	rt.pool.runTask = async () => {
		calls += 1;
		if (calls === 1) return { status: "done", text: "done" };
		entered.resolve();
		await hold.promise;
		return { status: "failed", text: "" };
	};
	try {
		const b = await rt.createTask("w1", "任务 B");
		await rt.settlePending(3000);
		expect(rt.assignedTasksOf("w1").find((r) => r.taskId === b.taskId)?.state, "B 应待验收").toBe("pending_review");
		const a = await rt.createTask("w1", "任务 A");
		await entered.promise;
		const upd = await rt.updateTask("boss", b.taskId, { goal: "改 B" });
		expect(upd.ok, `update 应成功：${JSON.stringify(upd)}`).toBeTruthy();
		const states = rt.assignedTasksOf("w1").filter((r) => r.taskId === a.taskId || r.taskId === b.taskId).map((r) => r.state);
		expect(states.filter((state) => state === "active").length, `非 git 重激活应形成两条 active：${states.join(",")}`).toBe(2);

		const { createMemberPlanTool } = __load2;
		const emitted: Array<{ taskId?: string }> = [];
		const tool = asTool(createMemberPlanTool(
			1,
			() => rt.assignedTasksOf("w1").map((r) => ({ taskId: r.taskId, ...(r.state ? { state: r.state } : {}) })),
			(event: unknown) => {
				emitted.push(event as { taskId?: string });
				return true;
			},
			"worker",
		));
		expect("taskId" in tool.parameters.properties, "worker 多活跃时 plan 必须暴露可选 taskId").toBeTruthy();

		const steps = [
			{ title: "拆解", status: "in_progress" },
			{ title: "汇总", status: "pending" },
		];
		const ambiguous = await tool.execute("p0", { steps });
		expect(ambiguous.isError && ambiguous.content[0]?.text?.includes(a.taskId) && ambiguous.content[0]?.text?.includes(b.taskId)
				&& ambiguous.content[0]?.text?.includes("taskId"), `省略 taskId 应拒绝并给出可执行的 taskId 提示：${JSON.stringify(ambiguous)}`).toBeTruthy();
		const chosen = await tool.execute("p1", { taskId: b.taskId, steps });
		expect(!chosen.isError && emitted.at(-1)?.taskId === b.taskId, `显式 taskId 应写到指定工单：${JSON.stringify(chosen)}`).toBeTruthy();
		const foreign = await tool.execute("p2", { taskId: "t-foreign", steps });
		expect(foreign.isError && foreign.content[0]?.text?.includes("No unfinished task of yours matches"), `跨归属 taskId 应拒绝：${JSON.stringify(foreign)}`).toBeTruthy();
		const foreignRuntime = rt.updatePlan("w1", { taskId: "t-foreign", steps });
		expect(!foreignRuntime.ok, "运行时入口同样不得为他人任务写 plan").toBeTruthy();
		const planB = rt.updatePlan("w1", { taskId: b.taskId, steps });
		expect(planB.ok && rt.getTaskText({ taskId: b.taskId }).includes("拆解"), "合法 taskId 应写入对应工单").toBeTruthy();
		hold.resolve();
		await rt.stopAndWait();
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("收尾防炸缓存：report(done) 后补调全 done plan 返回温和无错回执，且 finish_task(done) 不强制重锚、不 pool.insert 额外唤醒", async () => {
	const { createMemberTools } = __load3;
	const { dir, paths } = freshProject("post-report-plan-and-finish-done");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "r1", codename: "小满", role: "reviewer", department: "" }]);
	saveTeam(paths, team);

	// 1) 工具层：report(done) 回执明确提示no need to call plan again；即使惯性补调全 done plan（无论 pending_review 还是已被 finish_task 结单）
	//    也返回温和无错幂等回执，而外部/未知 taskId 仍严格拒绝。
	let openTasks: Array<{ taskId: string; state: string }> = [{ taskId: "t-rev-1", state: "active" }];
	const emitted: unknown[] = [];
	const tools = createMemberTools(
		["report", "plan"],
		1,
		"reviewer",
		"",
		(ev) => {
			emitted.push(ev);
			return true;
		},
		() => undefined,
		() => "",
		() => openTasks,
	);
	const reportTool = asTool(tools.find((t) => t.name === "report"));
	const planTool = asTool(tools.find((t) => t.name === "plan"));
	expect(reportTool && planTool, "reviewer 应同时拥有 report 与 plan 工具").toBeTruthy();

	const rptRes = await reportTool.execute("r-1", { kind: "done", taskId: "t-rev-1", text: "结论：可验收" });
	expect(!rptRes.isError && rptRes.content[0]?.text?.includes("no need to call plan again"), `report(done) 回执应提醒no need to call plan again：${rptRes.content[0]?.text}`).toBeTruthy();

	// 场景 A：刚交卷进入 pending_review，模型补调全 done plan → 温和无错
	openTasks = [{ taskId: "t-rev-1", state: "pending_review" }];
	const planPending = await planTool.execute("p-1", {
		taskId: "t-rev-1",
		steps: [
			{ title: "核查源码", status: "done" },
			{ title: "提交报告", status: "done" },
		],
	});
	expect(!planPending.isError && planPending.content[0]?.text === "Plan already archived on report(done)", `pending_review 后补勾全 done 应温和无错：${JSON.stringify(planPending)}`).toBeTruthy();

	// 场景 B：主管已秒调 finish_task(done) 移出账本，模型省略 taskId 补调全 done plan → 温和无错
	openTasks = [];
	const planClosed = await planTool.execute("p-2", {
		steps: [
			{ title: "核查源码", status: "done" },
			{ title: "提交报告", status: "done" },
		],
	});
	expect(!planClosed.isError && planClosed.content[0]?.text === "Plan already archived on report(done)", `已结单后省略 taskId 补勾全 done 应温和无错：${JSON.stringify(planClosed)}`).toBeTruthy();

	// 场景 C：未知/他人工单 taskId 仍严格拒绝（不破坏跨归属安全边界）
	const planForeign = await planTool.execute("p-3", {
		taskId: "t-other-999",
		steps: [
			{ title: "核查源码", status: "done" },
			{ title: "提交报告", status: "done" },
		],
	});
	expect(planForeign.isError, `非本人刚交卷的未知 taskId 仍必须拒绝：${JSON.stringify(planForeign)}`).toBe(true);

	// 2) 运行时层：report(done) 与 finish_task(done) 同步上下文时 reanchor=false，且 finish_task(done) 走静默 pool.say 不再用 pool.insert 唤醒成员
	const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	rt.start();
	const contextCalls: Array<{ name: string; reanchor: boolean; scope?: unknown }> = [];
	const insertCalls: Array<{ name: string; text: string }> = [];
	const sayCalls: Array<{ name: string; text: string }> = [];
	rt.pool.setContext = async (name, ctx) => {
		contextCalls.push({ name, reanchor: ctx?.reanchor === true, scope: ctx?.scope });
	};
	rt.pool.insert = async (name, text) => {
		insertCalls.push({ name, text });
		return "";
	};
	rt.pool.say = async (name, text) => {
		sayCalls.push({ name, text });
	};
	try {
		const now = Date.now();
		const rtInternals = rt as unknown as {
			tasks: { mutateAssignedTasks: (fn: (tasks: Map<string, Record<string, unknown>>, markDirty: () => void) => void, opts: { strict: boolean }) => void };
			delivery: { deliverReport: (member: unknown, report: Record<string, unknown>) => void };
		};
		rtInternals.tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-done-1", {
				taskId: "t-done-1",
				target: "r1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "复审任务 1",
				state: "active",
				reportPath: `${paths.reports}/t-done-1.md`,
				createdAt: now,
				generation: 1,
			});
			tasks.set("t-cancel-1", {
				taskId: "t-cancel-1",
				target: "r1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "待取消任务",
				state: "active",
				reportPath: `${paths.reports}/t-cancel-1.md`,
				createdAt: now,
				generation: 1,
			});
			markDirty();
		}, { strict: true });
		rt.tracker.begin("r1", "t-done-1");

		// 交卷 t-done-1：syncMemberContext 不应带 reanchor=true
		contextCalls.length = 0;
		rtInternals.delivery.deliverReport(rt.team.members.r1, { kind: "report", reportKind: "done", escalate: false, taskId: "t-done-1", text: "结论：可验收" });
		await new Promise((r) => setTimeout(r, 20));
		const reportCtx = contextCalls.filter((c) => c.name === "r1");
		expect(reportCtx.length > 0 && reportCtx.every((c) => !c.reanchor), `report(done) 不得强制 reanchor：${JSON.stringify(reportCtx)}`).toBeTruthy();

		// 主管秒调 finish_task(done)（此时 r1 仍在 running）：不强重锚，且走 pool.say 不走 pool.insert
		contextCalls.length = 0;
		insertCalls.length = 0;
		sayCalls.length = 0;
		const finDone = await rt.finishTask("boss", "t-done-1", { outcome: "done" });
		expect(finDone.ok, `finish_task(done) 应成功：${finDone.message}`).toBeTruthy();
		expect(contextCalls.filter((c) => c.name === "r1").every((c) => !c.reanchor), `finish_task(done) 不得强制 reanchor：${JSON.stringify(contextCalls)}`).toBeTruthy();
		expect(insertCalls.length, `finish_task(done) 不得用 pool.insert 唤醒成员多跑一轮：${JSON.stringify(insertCalls)}`).toBe(0);
		expect(sayCalls.some((c) => c.name === "r1" && c.text.includes("t-done-1")), `finish_task(done) 应走静默 pool.say：${JSON.stringify(sayCalls)}`).toBeTruthy();

		// 对照：finish_task(cancelled) 仍需强重锚 + 通知运行中成员停活
		contextCalls.length = 0;
		insertCalls.length = 0;
		const finCancel = await rt.finishTask("boss", "t-cancel-1", { outcome: "cancelled", summary: "需求作废" });
		expect(finCancel.ok, `finish_task(cancelled) 应成功：${finCancel.message}`).toBeTruthy();
		expect(contextCalls.some((c) => c.name === "r1" && c.reanchor === true), `finish_task(cancelled) 必须带 reanchor=true：${JSON.stringify(contextCalls)}`).toBeTruthy();
		expect(insertCalls.some((c) => c.name === "r1" && c.text.includes("t-cancel-1")), `finish_task(cancelled) 应唤醒运行中成员：${JSON.stringify(insertCalls)}`).toBeTruthy();
	} finally {
		await rt.stopAndWait();
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
