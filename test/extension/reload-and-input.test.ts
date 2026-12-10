import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import * as __load4 from "../../src/extension/steward.js";
import * as __load3 from "../../src/project/lock.js";
import * as __load0 from "../../src/project/paths.js";
import { stewardPaths } from "../../src/project/paths.js";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import * as __load1 from "../../src/workflow/handover.js";
import * as runtimeModule from "../../src/workflow/runtime.js";
import * as __load2 from "../../src/workflow/task-history.js";

/** 用例自建的临时目录：断言中途抛错时也能在 afterEach 里收干净，别把 /tmp 留给下一个人。 */
const leftoverDirs: string[] = [];
const trackTemp = (dir: string): string => {
	leftoverDirs.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of leftoverDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 仓库根：断言要读 `src/extension/steward.ts` 源码本身。 */
const root = fileURLToPath(new URL("../../", import.meta.url));
/** 手搓的 Pi API / ctx / runtime 内部件只放宽结构类型，不改任何断言与用例标题。 */
type Handler = (...args: unknown[]) => unknown;
type ExtensionApiStub = Record<string, unknown>;
type HookCtx = { cwd: string; hasUI: boolean; ui: Record<string, unknown>; sessionManager: Record<string, unknown> };
const asExtension = (api: ExtensionApiStub): Parameters<typeof __load4.default>[0] =>
	api as unknown as Parameters<typeof __load4.default>[0];
const hookOf = (handlers: Map<string, Handler>, name: string): Handler => handlers.get(name) ?? (() => undefined);
const must = <T>(value: T | undefined, message: string): T => {
	if (value === undefined) throw new Error(message);
	return value;
};
const followUpBatcherOf = (runtime: unknown): {
	enqueue(who: string, item: { text: string; kind: string; from: string; taskId: string }): void;
	count(who: string): number;
} => (runtime as {
	followUpBatcher: {
		enqueue(who: string, item: { text: string; kind: string; from: string; taskId: string }): void;
		count(who: string): number;
	};
}).followUpBatcher;
const waitBarriersOf = (runtime: unknown): {
	arm(who: string, ids: string[]): void;
	intercept(who: string, item: { taskId: string; from: string; text: string; department?: string }): void;
} => (runtime as { waitBarriers: { arm(who: string, ids: string[]): void; intercept(who: string, item: { taskId: string; from: string; text: string; department?: string }): void } }).waitBarriers;

/** 去掉注释后再断言：注释里会出现「sendUserMessage」「已派给」这类字样，不该算进实现。 */
function stripComments(source: string): string {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.split("\n")
		.filter((line) => !line.trim().startsWith("//"))
		.join("\n");
}

// ---------------------------------------------------------------- H5：回执不是用户输入
it("H5：/steward 聚焦时，扩展投递的回执不会被当成用户输入", async () => {
	const indexSource = readFileSync(join(root, "src/extension/steward.ts"), "utf8");
	// 断言的是「按来源放行」这一行本身：删掉它，回执就会重新走进 sayFocused。
	expect(/pi\.on\("input"[\s\S]{0,900}?event\.source !== "interactive"/.test(stripComments(indexSource)), "src/extension/steward.ts 的 input 钩子没有按 event.source 过滤（H5 会复发）").toBeTruthy();
	// 而且必须在「看焦点」之前就放行，否则聚焦成员时回执照样被派活。
	const filterAt = indexSource.indexOf('event.source !== "interactive"');
	const focusAt = indexSource.indexOf("const focus = runtime?.focus");
	expect(filterAt > 0 && focusAt > filterAt, "来源过滤要写在读取焦点之前").toBeTruthy();
});

it("H5：没有可接活的成员时，用户的话退回 boss（不扔进死口袋）", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-h5-")));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const delivered: string[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: (text: string) => {
			delivered.push(text);
		},
		onChange: () => {},
	});
	// 没聚焦任何人：用户这句话要转给 boss，而不是静默排队。
	expect(runtime.canTakeUserInput(), "没有聚焦对象时不该接活").toBe(false);
	await runtime.forwardToBoss("帮我看一下 README");
	expect(delivered.includes("[from user]\n帮我看一下 README"), `boss 没收到带来源的这条消息：${JSON.stringify(delivered)}`).toBeTruthy();
	// 聚焦一个活着的成员之后才允许接活。
	runtime.focusOn("w1");
	expect(runtime.canTakeUserInput(), "聚焦活成员后应当可以接活").toBe(true);
	const prompts: string[] = [];
	const pool = runtime.pool as unknown as { runTask: (name: string, text: string) => Promise<unknown> };
	pool.runTask = async (_name, text) => {
		prompts.push(text);
		return { status: "done", text: "已完成" };
	};
	runtime.writeNotes("w1", "保留现有标题");
	await runtime.sayFocused("帮我看一下 README");
	await runtime.talk("w1", "核对文档链接");
	await runtime.settlePending();
	expect(!(runtime.stewardState()?.state ?? "").includes("tasks="), "直聊和给成员派活都不能凭空给 boss 建根任务").toBeTruthy();
	expect(prompts[0]?.startsWith("[from user]\nNew task "), `直聊的首行写用户并指向状态块：${prompts[0]}`).toBeTruthy();
	expect(prompts[1]?.startsWith("[from boss]\nNew task "), `boss 派活的首行写 boss：${prompts[1]}`).toBeTruthy();
	const w1Context = runtime.memberContextOf("w1");
	expect(w1Context, "成员上下文应可读").not.toBeNull();
	const w1State = must(w1Context ?? undefined, "成员上下文应可读").state;
	expect(w1State.includes("[NOTES]") && w1State.includes("保留现有标题"), `交接笔记应写入成员状态块 [NOTES]：${w1State}`).toBeTruthy();
	expect(w1State.includes("帮我看一下 README") && w1State.includes("核对文档链接"), `两条任务均应出现在成员状态块 [TASKS]：${w1State}`).toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("P1 回归：boss-buffer 仅投递成功后清盘防崩溃丢件、reload 不重投、pause 静默交接不唤醒 Boss", async () => {
	const { StewardRuntime } = runtimeModule;
	const { bossBufferFile } = __load0;
	const { readHandover } = __load1;
	const { appendTaskHistory } = __load2;
	const { withPathLock } = __load3;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-buffer-pause-")));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "阿管", role: "manager", department: "core" },
			{ name: "w1", codename: "阿一", role: "worker", department: "core" },
		]);
		saveTeam(paths, team);

		// 1) persistBossBuffer 落盘后，构造新 runtime 不得提前删盘；投递失败留盘；reload 合并不重投；成功投递后清盘
		const rt1 = new StewardRuntime({ cwd: dir, deliverToBoss: () => false });
		rt1.restoreBossBuffer([{ text: "回执 A", kind: "receipt", from: "w1", taskId: "t-a" }]);
		expect(rt1.persistBossBuffer(), "应落盘 1 条 boss 缓冲").toBe(1);
		rt1.stop();
		const bufPath = bossBufferFile(paths);
		expect(existsSync(bufPath), "boss-buffer.json 应已落盘").toBeTruthy();

		const rt2 = new StewardRuntime({ cwd: dir, deliverToBoss: () => false });
		expect(existsSync(bufPath), "构造期加载缓冲不得提前删除 boss-buffer.json（防崩溃丢件）").toBeTruthy();
		expect(rt2.flushReplayedBoss(), "deliverToBoss 返回 false 时投递失败").toBe(false);
		expect(existsSync(bufPath), "投递失败后 boss-buffer.json 必须仍在盘上").toBeTruthy();
		const handoffBuf = rt2.takeBossBuffer();
		rt2.stop();

		const delivered: string[] = [];
		const rt3 = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text) => {
				delivered.push(text);
				return true;
			},
		});
		// 模拟 reload：rt3 已从盘加载 + restoreBossBuffer 收到 handoff 同批条目，按 persistedId 去重只投一次
		rt3.restoreBossBuffer([...handoffBuf, { text: "回执 B", kind: "receipt", from: "w1", taskId: "t-b" }]);
		expect(rt3.flushReplayedBoss(), "投递应成功").toBe(true);
		expect(delivered.length === 1 && must(delivered[0], "delivered 为空").includes("回执 A") && must(delivered[0], "delivered 为空").includes("回执 B"), `应合并投递一次：${JSON.stringify(delivered)}`).toBeTruthy();
		expect(must(delivered[0], "delivered 为空").indexOf("回执 A"), `回执 A 不得重复投递：${delivered[0]}`).toBe(must(delivered[0], "delivered 为空").lastIndexOf("回执 A"));
		expect(!existsSync(bufPath), "成功投递后应清除已确认的 boss-buffer.json").toBeTruthy();
		rt3.stop();

		// 2) pauseWork：boss 屏障缓冲同步落盘至 boss-buffer.json；成员屏障静默入库交接簿，绝不调用 deliverToBoss 或唤醒部长
		const bossCalls: string[] = [];
		const memberInserts: Array<{ who: string; text: string }> = [];
		const rt4 = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text) => {
				bossCalls.push(text);
				return true;
			},
		});
		rt4.pool.abort = async () => {};
		(rt4.pool as unknown as { insert: (who: string, text: string) => Promise<void> }).insert = async (who, text) => {
			memberInserts.push({ who, text });
		};
		rt4.tracker.begin("m1");
		waitBarriersOf(rt4).arm("boss", ["t-b1", "t-b2"]);
		waitBarriersOf(rt4).intercept("boss", { taskId: "t-b1", from: "w1", text: "boss 屏障回执" });
		waitBarriersOf(rt4).arm("m1", ["t-m1", "t-m2"]);
		waitBarriersOf(rt4).intercept("m1", { taskId: "t-m1", from: "w1", department: "core", text: "部长屏障回执" });
		const paused = await rt4.pauseWork("切队暂停");
		expect(paused.ok, `pauseWork 应成功：${paused.message}`).toBeTruthy();
		expect(bossCalls.length, `pauseWork 静默交接不得唤醒 Boss（防切团队泄漏）：${JSON.stringify(bossCalls)}`).toBe(0);
		expect(memberInserts.length, `pauseWork 静默交接不得唤醒暂停中的部长：${JSON.stringify(memberInserts)}`).toBe(0);
		expect(existsSync(bufPath) && readFileSync(bufPath, "utf8").includes("boss 屏障回执"), "boss 屏障释放回执应同步落盘至 boss-buffer.json").toBeTruthy();
		expect(readHandover(paths, "core").some((h) => h.text.includes("部长屏障回执")), "成员屏障回执应静默存入交接簿").toBeTruthy();
		rt4.stop();

		// 3) task-history.ts：外部持锁时 appendTaskHistory 不受默认 500ms 锁超时叠加影响
		let elapsed = 0;
		withPathLock(paths, "task-history.lock", () => {
			const t0 = Date.now();
			try {
				appendTaskHistory(
					paths,
					{
						version: 1,
						taskId: "t-lock-budget",
						assigner: "boss",
						assignerLabel: "boss",
						target: "w1",
						targetLabel: "阿一",
						department: "core",
						text: "test",
						outcome: "done",
						createdAt: t0,
						finishedAt: t0,
						durationMs: 0,
						closedBy: "boss",
						closedByLabel: "boss",
					},
					{ retryBudgetMs: 30, retryIntervalMs: 10 },
				);
			} catch {
				// 预期超时抛 ProjectBusyError
			}
			elapsed = Date.now() - t0;
		});
		expect(elapsed, `appendTaskHistory 单次加锁应传 timeoutMs: 0，避免与外层重试叠加（耗时 ${elapsed}ms）`).toBeLessThan(350);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1 回归：冷重启无 PlanEntry 时仍加载 pause-state/boss-buffer 并响应「继续」；switchTeam 恢复目标团队 PlanEntry", async () => {
	const { default: install } = __load4;
	const { bossBufferFile, createTeamDir, pauseStateFile } = __load0;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-cold-switch-")));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "core" }]);
		saveTeam(paths, team);
		createTeamDir(dir, "alpha");
		const alphaPaths = stewardPaths(dir, "alpha");
		const alphaTeam = loadTeam(alphaPaths);
		hireMembers(alphaTeam, alphaPaths, [{ name: "a1", codename: "甲一", role: "worker", department: "ops" }]);
		saveTeam(alphaPaths, alphaTeam);

		// 写入暂停态与未投出的 boss-buffer（磁盘无 PlanEntry、无 tasks.json）
		writeFileSync(
			pauseStateFile(paths),
			JSON.stringify({ version: 1, paused: true, reason: "重启前暂停", tasks: [], talkMembers: [], updatedAt: Date.now() }),
		);
		writeFileSync(
			bossBufferFile(paths),
			JSON.stringify({ version: 1, items: [{ text: "冷重启待投回执", kind: "receipt", persistedId: "cold-1" }], updatedAt: Date.now() }),
		);

		const handlers = new Map<string, Handler>();
		const commands = new Map<string, { handler: Handler }>();
		const tools = new Map<string, { execute: Handler }>();
		const sentUser: string[] = [];
		const notifies: Array<{ msg: string; level?: string }> = [];
		const pi: ExtensionApiStub = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: (name: string, def: { handler: Handler }) => {
				commands.set(name, def);
			},
			registerTool: (def: { name: string; execute: Handler }) => {
				tools.set(def.name, def);
			},
			appendEntry: () => {},
			sendUserMessage: (text: string) => {
				sentUser.push(text);
			},
			setActiveTools: () => {},
			getActiveTools: () => [],
		};
		install(asExtension(pi));

		const branchEntries = [
			{ type: "custom", customType: "steward-plan", data: { version: 2, teamName: "default", task: "默认团队目标" } },
			{ type: "custom", customType: "steward-plan", data: { version: 2, teamName: "alpha", task: "Alpha 团队目标" } },
		];
		const ctxCold = {
			cwd: dir,
			hasUI: true,
			ui: {
				notify: (msg: string, level?: string) => {
				notifies.push({ msg, level });
			},
				setStatus: () => {},
				setWidget: () => {},
				setFooter: () => {},
				setEditorComponent: () => {},
				setTitle: () => {},
			},
			sessionManager: {
				getSessionId: () => "sess-cold-1",
				getEntries: () => [],
				getBranch: () => [],
			},
		};

		// 1) 无 PlanEntry 冷重启 session_start：应初始化 runtime、提示有暂停任务，并在微任务刷出 boss-buffer.json
		await hookOf(handlers, "session_start")({ reason: "startup" }, ctxCold);
		await new Promise((r) => setTimeout(r, 20));
		expect(notifies.some((n) => n.msg.includes("paused work")), `无 PlanEntry 冷重启也应提示暂停状态：${JSON.stringify(notifies)}`).toBeTruthy();
		expect(sentUser.some((s) => s.includes("冷重启待投回执")), `无 PlanEntry 冷重启也应重放 boss-buffer.json：${JSON.stringify(sentUser)}`).toBeTruthy();

		// 2) 输入裸「继续」应识别纯 talk 暂停态并走恢复分支（返回 transform）
		const resumed = (await hookOf(handlers, "input")({ source: "interactive", text: "继续" }, ctxCold)) as
		| { action?: string }
		| undefined;
		expect(resumed?.action, `无 PlanEntry/tasks.json 的纯 talk 暂停态输入「继续」应恢复：${JSON.stringify(resumed)}`).toBe("transform");

		// 3) switchTeam 切到 alpha 后应自动恢复 alpha 的 PlanEntry（通过 get_task 验证当前目标已恢复）
		const ctxBranch = {
			...ctxCold,
			sessionManager: {
				getSessionId: () => "sess-cold-1",
				getEntries: () => branchEntries,
				getBranch: () => branchEntries,
			},
		};
		notifies.length = 0;
		await commands.get("steward")?.handler("team switch alpha", ctxBranch);
		const alphaTasks = (await tools.get("get_task")?.execute("gt-1", {}, undefined, undefined, ctxBranch)) as { content: Array<{ text: string }> };
		const alphaText = must(alphaTasks.content[0], "get_task 应返回正文").text;
		expect(alphaText.includes("Alpha 团队目标"), `switchTeam 后应恢复目标团队 alpha 的 PlanEntry：${alphaText}`).toBeTruthy();

		await hookOf(handlers, "session_shutdown")({ reason: "exit" }, ctxBranch);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1 回归：shutdown(new)→start 真实序列下旧会话未投回执只回原会话（不投新会话）", async () => {
	const { default: install } = __load4;
	const { StewardRuntime } = runtimeModule;
	const { bossBufferFile } = __load0;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-shutdown-receipt-")));
	const captured: Array<InstanceType<typeof StewardRuntime>> = [];
	const origStart = StewardRuntime.prototype.start;
	StewardRuntime.prototype.start = function patchedStart(...args) {
		captured.push(this);
		return origStart.apply(this, args);
	};
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "core" }]);
		saveTeam(paths, team);

		const handlers = new Map<string, Handler>();
		const sentUser: string[] = [];
		const pi: ExtensionApiStub = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: () => {},
			registerTool: () => {},
			appendEntry: () => {},
			sendUserMessage: (text: string) => {
				sentUser.push(text);
			},
			setActiveTools: () => {},
			getActiveTools: () => [],
		};
		install(asExtension(pi));

		const planEntries = [
			{ type: "custom", customType: "steward-plan", data: { version: 2, teamName: "default", task: "默认团队目标" } },
		];
		const makeCtx = (sessionId: string, entries: unknown[] = []): HookCtx & { cwd: string; hasUI: boolean } => ({
			cwd: dir,
			hasUI: true,
			ui: {
				notify: () => {},
				setStatus: () => {},
				setWidget: () => {},
				setFooter: () => {},
				setEditorComponent: () => {},
				setTitle: () => {},
			},
			sessionManager: {
				getSessionId: () => sessionId,
				getSessionFile: () => join(dir, `${sessionId}.jsonl`),
				getEntries: () => entries,
				getBranch: () => entries,
			},
		});
		const ctxOld = makeCtx("sess-old", planEntries);
		const ctxNew = makeCtx("sess-new");

		// 1) 旧会话启动，并缓冲一条尚未投出的 boss 回执（关闸后的常规状态）
		await hookOf(handlers, "session_start")({ reason: "startup" }, ctxOld);
		await new Promise((r) => setTimeout(r, 20));
		const oldSession = captured.at(-1);
		expect(oldSession, "旧会话应已创建 runtime").toBeTruthy();
		const rtOld = must(oldSession, "旧会话应已创建 runtime");
		followUpBatcherOf(rtOld).enqueue("boss", { text: "旧会话未投回执", kind: "receipt", from: "w1", taskId: "t-old-1" });
		expect(followUpBatcherOf(rtOld).count("boss"), "回执应进入旧会话缓冲").toBe(1);

		// 2) 真实切换序列：先 shutdown(reason=new)，再 start(新会话)
		await hookOf(handlers, "session_shutdown")({ reason: "new" }, ctxOld);
		await hookOf(handlers, "session_start")({ reason: "new" }, ctxNew);
		await new Promise((r) => setTimeout(r, 20));
		expect(!sentUser.some((s) => s.includes("旧会话未投回执")), `新会话不得收到旧会话的回执：${JSON.stringify(sentUser)}`).toBeTruthy();
		expect(!existsSync(bossBufferFile(paths)), "非 reload 停机不得把回执写进团队公共 boss-buffer.json（会被新会话冷启动投递）").toBeTruthy();

		// 3) 原会话回来（resume 同一 sessionId）：正好投一次
		await hookOf(handlers, "session_start")({ reason: "resume" }, ctxOld);
		await new Promise((r) => setTimeout(r, 30));
		const hits = sentUser.filter((s) => s.includes("旧会话未投回执")).length;
		expect(hits, `原会话命中时应恰好投一次，实际 ${hits} 次：${JSON.stringify(sentUser)}`).toBe(1);
		await new Promise((r) => setTimeout(r, 30));
		expect(sentUser.filter((s) => s.includes("旧会话未投回执")).length, "投递确认后不得重投").toBe(1);

		await hookOf(handlers, "session_shutdown")({ reason: "exit" }, ctxOld);
	} finally {
		StewardRuntime.prototype.start = origStart;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("P1 回归：pause 屏障回执按会话归属落盘，同团队新会话不投递、原会话（含无 PlanEntry 冷启动）恰好投一次", async () => {
	const { default: install } = __load4;
	const { StewardRuntime } = runtimeModule;
	const { bossBufferFile, bossBufferOwnerFile } = __load0;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-pause-owner-")));
	const captured: Array<InstanceType<typeof StewardRuntime>> = [];
	const origStart = StewardRuntime.prototype.start;
	StewardRuntime.prototype.start = function patchedStart(...args) {
		captured.push(this);
		return origStart.apply(this, args);
	};
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "core" }]);
		saveTeam(paths, team);

		const handlers = new Map<string, Handler>();
		const sentUser: string[] = [];
		const pi: ExtensionApiStub = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: () => {},
			registerTool: () => {},
			appendEntry: () => {},
			sendUserMessage: (text: string) => {
				sentUser.push(text);
			},
			setActiveTools: () => {},
			getActiveTools: () => [],
		};
		install(asExtension(pi));

		const planEntries = [
			{ type: "custom", customType: "steward-plan", data: { version: 2, teamName: "default", task: "默认团队目标" } },
		];
		const makeCtx = (sessionId: string, entries: unknown[] = []): HookCtx & { cwd: string; hasUI: boolean } => ({
			cwd: dir,
			hasUI: true,
			ui: {
				notify: () => {},
				setStatus: () => {},
				setWidget: () => {},
				setFooter: () => {},
				setEditorComponent: () => {},
				setTitle: () => {},
			},
			sessionManager: {
				getSessionId: () => sessionId,
				getSessionFile: () => join(dir, `${sessionId}.jsonl`),
				getEntries: () => entries,
				getBranch: () => entries,
			},
		});
		const ctxOld = makeCtx("sess-pause-old", planEntries);
		const ctxNew = makeCtx("sess-pause-new", planEntries);

		// 1) 原会话 pauseWork：boss 屏障回执按归属文件落盘，公共文件不产生
		await hookOf(handlers, "session_start")({ reason: "startup" }, ctxOld);
		await new Promise((r) => setTimeout(r, 20));
		const originalSession = captured.at(-1);
		expect(originalSession, "原会话应已创建 runtime").toBeTruthy();
		const rtOld = must(originalSession, "原会话应已创建 runtime");
		rtOld.pool.abort = async () => {};
		rtOld.tracker.begin("w1");
		waitBarriersOf(rtOld).arm("boss", ["t-b1", "t-b2"]);
		waitBarriersOf(rtOld).intercept("boss", { taskId: "t-b1", from: "w1", text: "暂停屏障回执" });
		const paused = await rtOld.pauseWork("切队暂停");
		expect(paused.ok, `pauseWork 应成功：${paused.message}`).toBeTruthy();
		const ownerPath = bossBufferOwnerFile(paths, "sess-pause-old");
		expect(existsSync(ownerPath) && readFileSync(ownerPath, "utf8").includes("暂停屏障回执"), "pause 的 boss 屏障回执应落进原会话归属文件").toBeTruthy();
		expect(!existsSync(bossBufferFile(paths)), "pause 不得把屏障回执写进团队公共 boss-buffer.json（会被同团队新会话投递）").toBeTruthy();

		// 2) 同团队 B 启动（有同团队 PlanEntry）：收不到原会话的屏障回执
		await hookOf(handlers, "session_shutdown")({ reason: "new" }, ctxOld);
		await hookOf(handlers, "session_start")({ reason: "startup" }, ctxNew);
		await new Promise((r) => setTimeout(r, 20));
		expect(!sentUser.some((s) => s.includes("暂停屏障回执")), `同团队新会话不得收到原会话的屏障回执：${JSON.stringify(sentUser)}`).toBeTruthy();
		await hookOf(handlers, "session_shutdown")({ reason: "new" }, ctxNew);

		// 3) 原会话重启且磁盘无 PlanEntry：走冷启动分支，恰好投一次且不重投
		const ctxOldNoPlan = makeCtx("sess-pause-old", []);
		await hookOf(handlers, "session_start")({ reason: "startup" }, ctxOldNoPlan);
		await new Promise((r) => setTimeout(r, 30));
		const hits = sentUser.filter((s) => s.includes("暂停屏障回执")).length;
		expect(hits, `原会话无 PlanEntry 冷启动也应恰好投一次，实际 ${hits} 次：${JSON.stringify(sentUser)}`).toBe(1);
		await new Promise((r) => setTimeout(r, 30));
		expect(sentUser.filter((s) => s.includes("暂停屏障回执")).length, "投递确认后不得重投").toBe(1);
		expect(!existsSync(ownerPath), "投递成功后应清除原会话归属文件").toBeTruthy();

		await hookOf(handlers, "session_shutdown")({ reason: "exit" }, ctxOldNoPlan);
	} finally {
		StewardRuntime.prototype.start = origStart;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("过期清扫：sweepStaleBossOwnerBuffers 仅清理超期废弃会话归属缓冲，保留当前会话、近期缓冲、公共文件、软链及持锁窗口", async () => {
	const { mkdirSync, symlinkSync, utimesSync } = await import("node:fs");
	const { DatabaseSync } = await import("node:sqlite");
	const { bossBufferFile, bossBufferOwnerFile } = __load0;
	const { DEFAULT_STALE_OWNER_BUFFER_MS, sweepStaleBossOwnerBuffers } = runtimeModule;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-sweep-owner-buf-")));
	try {
		const paths = stewardPaths(dir);
		mkdirSync(paths.root, { recursive: true });
		mkdirSync(paths.locks, { recursive: true });
		const now = Date.now();
		const oldMs = now - DEFAULT_STALE_OWNER_BUFFER_MS - 60_000;
		const recentMs = now - 60_000;
		const oldDate = new Date(oldMs);
		const recentDate = new Date(recentMs);

		const staleFile = bossBufferOwnerFile(paths, "sess-abandoned");
		const ownFile = bossBufferOwnerFile(paths, "sess-current");
		const recentFile = bossBufferOwnerFile(paths, "sess-recent");
		const freshJsonOldMtime = bossBufferOwnerFile(paths, "sess-fresh-json");
		const sharedFile = bossBufferFile(paths);
		const linkTarget = join(dir, "external.json");
		const linkFile = bossBufferOwnerFile(paths, "sess-symlink");

		writeFileSync(staleFile, JSON.stringify({ version: 1, items: [{ text: "old" }], updatedAt: oldMs }));
		utimesSync(staleFile, oldDate, oldDate);

		writeFileSync(ownFile, JSON.stringify({ version: 1, items: [{ text: "mine" }], updatedAt: oldMs }));
		utimesSync(ownFile, oldDate, oldDate);

		writeFileSync(recentFile, JSON.stringify({ version: 1, items: [{ text: "new" }], updatedAt: recentMs }));
		utimesSync(recentFile, recentDate, recentDate);

		writeFileSync(freshJsonOldMtime, JSON.stringify({ version: 1, items: [{ text: "fresh-json" }], updatedAt: recentMs }));
		utimesSync(freshJsonOldMtime, oldDate, oldDate);

		writeFileSync(sharedFile, JSON.stringify({ version: 1, items: [{ text: "shared" }], updatedAt: oldMs }));
		utimesSync(sharedFile, oldDate, oldDate);

		writeFileSync(linkTarget, "keep");
		symlinkSync(linkTarget, linkFile);

		// 1) state 锁被独立连接占用时非阻塞跳过，不阻塞也不删除
		const holder = new DatabaseSync(join(paths.locks, "state.sqlite"), { timeout: 0 });
		holder.exec("BEGIN EXCLUSIVE");
		let skippedLocked = [];
		try {
			skippedLocked = sweepStaleBossOwnerBuffers(paths, { keepSessionId: "sess-current", now });
		} finally {
			holder.exec("COMMIT");
			holder.close();
		}
		expect(skippedLocked.length === 0 && existsSync(staleFile), "state 锁忙时应保守跳过清扫").toBeTruthy();

		// 2) 锁释放后仅清掉超期废弃文件，其余全部保留
		const removed = sweepStaleBossOwnerBuffers(paths, { keepSessionId: "sess-current", now });
		expect(removed.length === 1 && removed[0] === staleFile, `应仅清扫废弃会话缓冲：${JSON.stringify(removed)}`).toBeTruthy();
		expect(!existsSync(staleFile), "超期废弃归属缓冲应已删除").toBeTruthy();
		expect(existsSync(ownFile), "当前活跃会话自身归属缓冲不得删除").toBeTruthy();
		expect(existsSync(recentFile), "7 天内近期会话缓冲不得删除").toBeTruthy();
		expect(existsSync(freshJsonOldMtime), "JSON updatedAt 仍在阈值内时不得删除").toBeTruthy();
		expect(existsSync(sharedFile), "团队公共 boss-buffer.json 不得被清扫").toBeTruthy();
		expect(existsSync(linkTarget), "符号链接及目标文件不得被删除").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("reload：handoff 恢复视图被宿主拒绝时保留旧提醒且只一条 warning", async () => {
	const { default: install } = __load4;
	const dir = trackTemp(mkdtempSync(join(tmpdir(), "steward-reload-view-")));
	try {
		const paths = stewardPaths(dir);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "core" }]);
		saveTeam(paths, team);

		const handlers = new Map<string, Handler>();
		const notifies: Array<{ msg: string; level?: string }> = [];
		const pi: ExtensionApiStub = {
			on: (name: string, fn: Handler) => {
				handlers.set(name, fn);
			},
			registerCommand: () => {},
			registerTool: () => {},
			appendEntry: () => {},
			sendUserMessage: () => {},
			setActiveTools: () => {},
			getActiveTools: () => [],
		};
		install(asExtension(pi));

		const ctx = {
			cwd: dir,
			hasUI: true,
			mode: "rpc", // 有通知能力但无全屏 custom：open() 必须返回 false
			ui: {
				notify: (msg: string, level?: string) => {
				notifies.push({ msg, level });
			},
				setStatus: () => {},
				setWidget: () => {},
				setFooter: () => {},
				setEditorComponent: () => {},
				setTitle: () => {},
			},
			sessionManager: {
				getSessionId: () => "sess-reload-view",
				getEntries: () => [],
				getBranch: () => [],
			},
		};
		(globalThis as { __piStewardReload?: Record<string, unknown> }).__piStewardReload = {
			cwd: dir,
			sessionId: "sess-reload-view",
			tasks: [],
			inMode: true,
			viewOpen: true,
			plan: { teamName: "default", task: "reload 目标" },
		};
		try {
			await hookOf(handlers, "session_start")({ reason: "reload" }, ctx);
		} finally {
			delete (globalThis as { __piStewardReload?: Record<string, unknown> }).__piStewardReload;
		}
		const warns = notifies.filter((n) => n.level === "warning" && n.msg.includes("The visual view needs an interactive terminal"));
		expect(warns.length, `reload 恢复视图被拒必须恰好提醒一次：${JSON.stringify(notifies)}`).toBe(1);
		await hookOf(handlers, "session_shutdown")?.({ reason: "exit" }, ctx);
	} finally {
		delete (globalThis as { __piStewardReload?: Record<string, unknown> }).__piStewardReload;
		rmSync(dir, { recursive: true, force: true });
	}
});
