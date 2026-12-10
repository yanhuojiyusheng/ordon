import { expect, it } from "vitest";
import * as __load8 from "../../src/extension/commands.js";
import * as __load6 from "../../src/extension/steward.js";
import * as __load11 from "../../src/project/paths.js";
import * as __load13 from "../../src/project/tmp-cleanup.js";
import * as __load10 from "../../src/team/team.js";
import * as __load12 from "../../src/tui/settings.js";
import * as runtimeModule from "../../src/workflow/runtime.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandDeps } from "./helpers/make-command-deps.js";


it("命令：/steward dept 支持 --parent 建子部门、move 调人与完整多级树形展示（含 renderRoster 缩进）", async () => {
	const { handleDeptCommand, renderRoster } = __load8;
	const calls: Array<{ op: string; name?: string; manager?: string; opts?: { parent?: string }; department?: string; members?: string[] }> = [];
	const notices: Array<{ msg: string; level?: string }> = [];
	const deps = {
		ctx: {
			ui: {
				notify: (msg: string, level?: string) => notices.push({ msg, level }),
				confirm: async () => true,
			},
		},
		runtime: {
			// Fixture pins zh explicitly: the Chinese tree rendering this case asserts is a verbatim regression (the en default is covered separately).
			config: { bossDelivery: "auto", language: "zh" },
			createDepartment: async (name: string, manager: string, opts?: { parent?: string }) => {
				calls.push({ op: "create", name, manager, opts });
				return { ok: true, message: `created ${name} parent=${opts?.parent ?? ""}` };
			},
			moveMembers: async (department: string, members: string[]) => {
				calls.push({ op: "move", department, members });
				return { ok: true, message: `moved ${members.join(",")}` };
			},
			appointManager: async (department: string, manager: string) => {
				calls.push({ op: "lead", department, manager });
				return { ok: true, message: "ok" };
			},
			departmentLines: () => [
				{ name: "eng", depth: 1, manager: "林舟", members: ["林舟(l1a)"], vacancy: false },
				{ name: "cache", parent: "eng", depth: 2, manager: "陈屿", members: ["陈屿(l2a)", "阿岩(w1)"], vacancy: false },
			],
			directMembers: () => ["d0"],
			codenameOf: (n: string) => (({ d0: "小直" }) as Record<string, string>)[n] ?? n,
		},
	};

	// 1) The full `/steward dept` tree listing
	await handleDeptCommand([], deps as unknown as CommandDeps);
	const listOut = notices.at(-1)?.msg ?? "";
	expect(listOut.includes("「eng」· 部长 林舟") && listOut.includes("  └─ 「cache」（隶属 eng）· 部长 陈屿") && listOut.includes("boss 直属 · 小直(d0)"), `dept 列表应按多级树形缩进展示：\n${listOut}`).toBeTruthy();

	// 2) /steward dept new cache l2a --parent "AI Infra"
	await handleDeptCommand(["new", "cache", "l2a", "--parent", '"AI', 'Infra"'], deps as unknown as CommandDeps);
	expect(calls.at(-1)?.op === "create" && calls.at(-1)?.name === "cache" && calls.at(-1)?.manager === "l2a" && calls.at(-1)?.opts?.parent === "AI Infra", `dept new --parent 应解析带空格引号父部门：${JSON.stringify(calls.at(-1))}`).toBeTruthy();

	// 3) /steward dept move cache w1 w2
	await handleDeptCommand(["move", "cache", "w1", "w2"], deps as unknown as CommandDeps);
	expect(calls.at(-1)?.op === "move" && calls.at(-1)?.department === "cache" && calls.at(-1)?.members?.join(",") === "w1,w2", `dept move 应解析目标部门与成员列表：${JSON.stringify(calls.at(-1))}`).toBeTruthy();

	// 4) renderRoster indents the tree and keeps the same order
	const rows = [
		{ name: "w1", codename: "阿岩", role: "worker", department: "cache", state: "idle" },
		{ name: "l1a", codename: "林舟", role: "manager", department: "eng", state: "running" },
		{ name: "d0", codename: "小直", role: "worker", department: "", state: "idle" },
	];
	const rendered = renderRoster(rows, "w1", deps.runtime.departmentLines(), "zh").join("\n");
	expect(rendered.indexOf("boss 直属") < rendered.indexOf("「eng」部门") &&
		rendered.indexOf("「eng」部门") < rendered.indexOf("  └─ 「cache」部门（隶属 eng）") &&
		rendered.includes("  ▸ 3. 阿岩(w1)"), `renderRoster 应按完整树序缩进并保留连续编号：\n${rendered}`).toBeTruthy();
});


it("/steward settings：支持运行时原地热生效、CLI 快速读写、三层清除与 Pi 风格交互组件按键切换", async () => {
	
	const { StewardRuntime } = runtimeModule;
	const { ensureDirs, hireMembers, loadTeam, saveTeam } = __load10;
	const { stewardPaths } = __load11;
	const { parseStewardCommand, resolveCommandHelp, runStewardCommand } = __load6;
	const { StewardSettingsComponent } = __load12;
	const dir = mkdtempSync(join(tmpdir(), "steward-settings-hot-"));
	const globalDir = join(dir, "fake-global");
	mkdirSync(globalDir, { recursive: true });
	const globalCfg = join(globalDir, "config.json");
	writeFileSync(globalCfg, JSON.stringify({
		memberCompaction: { bili: true, triggerRatio: 0.7, maxTokens: 160_000 },
		roleModels: { worker: "openai/gpt-5-mini" },
	}));

	try {
		expect(parseStewardCommand("settings").sub, "settings 应识别为子命令").toBe("settings");
		expect(parseStewardCommand("setting").sub, "setting 别名应识别为子命令").toBe("setting");
		expect(resolveCommandHelp("settings -h")?.text.includes("/steward settings"), "settings -h 应返回帮助").toBeTruthy();
		expect(resolveCommandHelp("setting -h")?.text.includes("/steward setting"), "setting -h 应返回帮助").toBeTruthy();

		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
		const origConfigRef = rt.config;
		const poolUpdates: Array<{ memberCompaction?: { bili?: boolean } }> = [];
		const dirtyMarked: string[] = [];
		const origUpdatePool = rt.pool.updateRuntimeSettings.bind(rt.pool);
		rt.pool.updateRuntimeSettings = (next) => {
			poolUpdates.push(next);
			origUpdatePool(next);
		};
		const origMarkDirty = rt.pool.markRoleDirty.bind(rt.pool);
		rt.pool.markRoleDirty = (name, distill) => {
			dirtyMarked.push(name);
			origMarkDirty(name, distill);
		};
		rt.pool.setContext = async () => {};

		try {
			// 1) runtime.updateConfig hot-updates in place: keeps the config object reference, writes to disk, syncs the pool and marks on-roster members dirty
			const r1 = rt.updateConfig(
				{ memberCompaction: { bili: false, triggerRatio: 0.65, maxTokens: null }, stallTimeoutMs: 180_000 },
				{ scope: "project", globalConfigPath: globalCfg },
			);
			expect(rt.config, "updateConfig 必须原地更新 config 对象以保持 StatusTracker 引用一致").toBe(origConfigRef);
			expect(rt.config.memberCompaction.bili === false &&
				rt.config.memberCompaction.triggerRatio === 0.65 &&
				rt.config.memberCompaction.maxTokens === undefined &&
				rt.config.stallTimeoutMs === 180_000, `热更新后内存配置应立即可见并清除全局 maxTokens：${JSON.stringify(rt.config)}`).toBeTruthy();
			expect(r1.dirtyMembers === 1 && dirtyMarked.includes("w1"), `压缩配置变更应标脏在岗成员：${JSON.stringify({ r1, dirtyMarked })}`).toBeTruthy();
			expect(poolUpdates.at(-1)?.memberCompaction?.bili, "RackPool 应实时同步最新 memberCompaction").toBe(false);
			const diskCfg = JSON.parse(readFileSync(paths.projectConfig, "utf8"));
			expect(diskCfg.memberCompaction.bili === false && diskCfg.memberCompaction.maxTokens === null, `项目 config.json 应落盘 null 哨兵清除全局值：${JSON.stringify(diskCfg)}`).toBeTruthy();

			// 2) Run `/steward setting set ...` and `--plain` through runStewardCommand
			const notices: Array<{ msg: string; level?: string }> = [];
			const configEvents: Array<{ codemodeChanged?: boolean }> = [];
			const deps = {
				runtime: rt,
				ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
				ctx: {
					cwd: dir,
					hasUI: true,
					ui: {
						notify(msg: string, level?: string) { notices.push({ msg, level }); },
						confirm: async () => true,
					},
				},
				resetAll() {},
				reviewPendingHire: async () => {},
				onConfigUpdated: (info: { codemodeChanged?: boolean }) => configEvents.push(info),
			};

			await runStewardCommand("setting set codemode false", deps as unknown as CommandDeps);
			expect(rt.config.codemode, "CLI 修改 codemode 应立即热生效").toBe(false);
			expect(configEvents.at(-1)?.codemodeChanged, "codemode 变更必须通知宿主热切换 Boss 工具集").toBe(true);

			await runStewardCommand("settings set cloneInlineTokenLimit 80k", deps as unknown as CommandDeps);
			expect(rt.config.cloneInlineTokenLimit, `cloneInlineTokenLimit 应解析 80k：${rt.config.cloneInlineTokenLimit}`).toBe(80_000);

			await runStewardCommand("settings set roleModels.worker anthropic/claude-sonnet-4-5", deps as unknown as CommandDeps);
			expect(rt.config.roleModels?.worker, "roleModels.worker 应热更新").toBe("anthropic/claude-sonnet-4-5");

			await runStewardCommand("settings set roleModels.worker clear", deps as unknown as CommandDeps);
			expect(rt.config.roleModels?.worker, "roleModels.worker clear 应清除覆盖").toBe(undefined);

			await runStewardCommand("settings set roleThinking.reviewer high", deps as unknown as CommandDeps);
			expect(rt.config.roleThinking?.reviewer, "roleThinking.reviewer 应热更新").toBe("high");

			await runStewardCommand("settings set hireApprovalMinSize 15", deps as unknown as CommandDeps);
			expect(rt.config.hireApprovalMinSize, "hireApprovalMinSize 应热更新为 15").toBe(15);

			await runStewardCommand("settings set directSpanRemindThreshold 9", deps as unknown as CommandDeps);
			expect(rt.config.directSpanRemindThreshold, "directSpanRemindThreshold 应热更新为 9").toBe(9);

			await runStewardCommand("settings set directSpanRemindThreshold off", deps as unknown as CommandDeps);
			expect(rt.config.directSpanRemindThreshold, "directSpanRemindThreshold off 应置为 0").toBe(0);

			await runStewardCommand("settings set directSpanRemindThreshold 7", deps as unknown as CommandDeps);
			expect(rt.config.directSpanRemindThreshold, "directSpanRemindThreshold 应恢复为 7").toBe(7);

			await runStewardCommand("settings set managerModels.1 anthropic/claude-opus-4-6", deps as unknown as CommandDeps);
			await runStewardCommand("settings set managerModels.2 openai/gpt-5.3-codex", deps as unknown as CommandDeps);
			await runStewardCommand("settings set managerThinking.2 medium", deps as unknown as CommandDeps);
			expect(rt.config.managerModels?.["1"]).toBe("anthropic/claude-opus-4-6");
			expect(rt.config.managerModels?.["2"]).toBe("openai/gpt-5.3-codex");
			expect(rt.config.managerThinking?.["2"]).toBe("medium");

			await runStewardCommand("settings set managerModels.2 clear", deps as unknown as CommandDeps);
			expect(rt.config.managerModels?.["2"], "managerModels.2 clear 应清除二级部长覆盖").toBe(undefined);

			await runStewardCommand("settings set unknownKey foo", deps as unknown as CommandDeps);
			expect(
				notices.at(-1)?.level === "warning" && notices.at(-1)?.msg.includes("Unknown setting"),
				`默认英文模式下非法键名应英文告警：${notices.at(-1)?.msg}`,
			).toBeTruthy();

			await runStewardCommand("settings --plain", deps as unknown as CommandDeps);
			expect(
				notices.at(-1)?.msg.includes("Steward Active Settings") &&
					notices.at(-1)?.msg.includes("hireApprovalMinSize") &&
					notices.at(-1)?.msg.includes("directSpanRemindThreshold") &&
					notices.at(-1)?.msg.includes("memberCompaction.bili") &&
					notices.at(-1)?.msg.includes("cloneInlineTokenLimit"),
				`默认英文 plain 摘要应列出关键配置项：${notices.at(-1)?.msg}`,
			).toBeTruthy();

			// 3) The interactive StewardSettingsComponent: English by default, keeping all Chinese copy after the switch, left/right stepping, Enter numeric input and the tiered manager submenu
			let closed = false;
			const comp = new StewardSettingsComponent(
				{
					getConfig: () => rt.config,
					getAvailableScopes: () => ["project", "global"],
					getInitialScope: () => "project",
					describeScope: (s: string) => s,
					getAvailableModels: () => [
						{ provider: "openai", id: "gpt-5-mini" },
						{ provider: "anthropic", id: "claude-opus-4-6" },
					],
					applyPatch: (patch: Record<string, unknown>, scope: "project" | "global") => {
						const res = rt.updateConfig(patch, { scope });
						return { ok: true, message: `applied(${res.scope})`, config: rt.config };
					},
				},
				undefined,
				() => { closed = true; },
			);
			const initialScreen = comp.render(100).join("\n");
			expect(
				initialScreen.includes("Steward Settings") &&
					initialScreen.includes("Project Language") &&
					initialScreen.includes("Member Bili Extension") &&
					initialScreen.includes("Member Compaction Trigger Ratio (%)"),
				`默认设置面板应为英文：${initialScreen}`,
			).toBeTruthy();

			// Item 0 is scope; down to item 1 `language` (currently en) and right switches to zh: the panel re-renders with the preserved Chinese copy
			comp.handleInput("\x1b[B");
			comp.handleInput("\x1b[C");
			expect(rt.config.language, "language 应热切换为 zh").toBe("zh");
			const zhScreen = comp.render(100).join("\n");
			expect(
				zhScreen.includes("Steward 设置") &&
					zhScreen.includes("项目主体语言") &&
					zhScreen.includes("员工启用 Bili 扩展") &&
					zhScreen.includes("员工原生压缩触发比例"),
				`切至 zh 后应完整呈现中文文案：${zhScreen}`,
			).toBeTruthy();

			// Down again to item 2, the "member Bili extension" toggle (currently false); Enter switches it back to true
			comp.handleInput("\x1b[B");
			comp.handleInput("\r");
			expect(rt.config.memberCompaction.bili, "交互面板 Enter 切换 bili 应立刻热生效").toBe(true);
			expect(comp.render(100).join("\n").includes("✓ applied(project)"), "底部状态行应展示热生效反馈").toBeTruthy();

			// Back to English, then locate Hire Approval Min Team Size (currently 15) through search, clear the search first and exercise left/right stepping and Enter numeric input
			// Navigate straight down to hireApprovalMinSize (index 2 -> index 13, eleven down presses)
			for (let i = 0; i < 11; i += 1) comp.handleInput("\x1b[B");
			expect(comp.render(100).join("\n").includes("扩编审批起始人数"), "光标应落在扩编审批起始人数项").toBeTruthy();
			// Right steps +1 (15 -> 16), left steps -1 (16 -> 15)
			comp.handleInput("\x1b[C");
			expect(rt.config.hireApprovalMinSize, "右方向键应步进 +1").toBe(16);
			comp.handleInput("\x1b[D");
			expect(rt.config.hireApprovalMinSize, "左方向键应步进 -1").toBe(15);

			// Enter opens the numeric input: letters and symbols must be filtered out silently, only digits 0-9 are accepted
			comp.handleInput("\r");
			const numScreen = comp.render(100).join("\n");
			expect(numScreen.includes("仅限输入数字 0–9"), `Enter 应弹出纯数字输入框：${numScreen}`).toBeTruthy();
			comp.handleInput("\x15"); // Ctrl+U clears the current "15"
			comp.handleInput("a");
			comp.handleInput("-");
			comp.handleInput("2");
			comp.handleInput("x");
			comp.handleInput("4");
			comp.handleInput(".");
			comp.handleInput("\r");
			expect(rt.config.hireApprovalMinSize, "纯数字输入应过滤非数字字符并提交 24").toBe(24);

			// Two rows further down to the department-direct-report reminder count (index 13 -> index 15), then exercise left/right stepping
			comp.handleInput("\x1b[B");
			comp.handleInput("\x1b[B");
			expect(comp.render(100).join("\n").includes("划分部门直属提醒人数"), "光标应落在划分部门直属提醒人数项").toBeTruthy();
			comp.handleInput("\x1b[C");
			expect(rt.config.directSpanRemindThreshold, "右方向键应步进 +1 (7 -> 8)").toBe(8);
			comp.handleInput("\x1b[D");
			expect(rt.config.directSpanRemindThreshold, "左方向键应步进 -1 (8 -> 7)").toBe(7);

			// Up to the role and tiered-manager model (index 15 -> index 9, six up presses), Enter opens the multi-tier manager submenu
			for (let i = 0; i < 6; i += 1) comp.handleInput("\x1b[A");
			comp.handleInput("\r");
			const roleSubScreen = comp.render(100).join("\n");
			expect(
				roleSubScreen.includes("一级部长 (L1)") && roleSubScreen.includes("2 级部长 (L2)") && roleSubScreen.includes("继承 L1 部长"),
				`多级部长模型子菜单应展示 L1 / L2 部长与继承提示：${roleSubScreen}`,
			).toBeTruthy();
			comp.handleInput("\x1b"); // Leave the submenu

			// Esc closes the panel
			comp.handleInput("\x1b");
			expect(closed, "Esc 应触发关闭回调").toBe(true);
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});


it("/steward clear（纯 tmp 清理）与 /steward team clear（清空团队）职责分离 + 后台 TTL/体积清扫", async () => {
	
	const { createTeamDir, projectTmpDir, stewardPaths } = __load11;
	const { clearProjectTmpDir, sweepProjectTmpDir } = __load13;
	const { ensureDirs } = __load10;
	const { runStewardCommand } = __load6;
	const { readdirSync, symlinkSync, utimesSync } = await import("node:fs");
	const dir = mkdtempSync(join(tmpdir(), "steward-tmp-clear-split-"));

	try {
		const defPaths = stewardPaths(dir, "default");
		ensureDirs(defPaths);
		expect(existsSync(defPaths.tmp) && defPaths.tmp === projectTmpDir(dir), `ensureDirs 应自动创建项目 tmp 目录：${defPaths.tmp}`).toBeTruthy();

		// 1) Background sweep: TTL expiry deletes old files, active nested files are protected, an oversized dir evicts oldest while keeping entries active within 1h, and external symlinks are not followed
		const outside = join(dir, "outside-secret.txt");
		writeFileSync(outside, "KEEP_OUTSIDE", "utf8");
		const now = 2_000_000_000_000;
		const hour = 60 * 60 * 1000;

		const expiredDir = join(defPaths.tmp, "old-25h");
		mkdirSync(expiredDir, { recursive: true });
		writeFileSync(join(expiredDir, "a.log"), "expired-log");
		utimesSync(join(expiredDir, "a.log"), (now - 25 * hour) / 1000, (now - 25 * hour) / 1000);
		utimesSync(expiredDir, (now - 25 * hour) / 1000, (now - 25 * hour) / 1000);

		const nestedFreshDir = join(defPaths.tmp, "dir-old-child-fresh");
		mkdirSync(nestedFreshDir, { recursive: true });
		writeFileSync(join(nestedFreshDir, "live.log"), "x".repeat(500));
		utimesSync(nestedFreshDir, (now - 30 * hour) / 1000, (now - 30 * hour) / 1000);
		utimesSync(join(nestedFreshDir, "live.log"), (now - 10 * 60 * 1000) / 1000, (now - 10 * 60 * 1000) / 1000);

		const olderBig = join(defPaths.tmp, "mid-5h-big.log");
		writeFileSync(olderBig, "b".repeat(800));
		utimesSync(olderBig, (now - 5 * hour) / 1000, (now - 5 * hour) / 1000);

		const linkEntry = join(defPaths.tmp, "ext-link");
		symlinkSync(outside, linkEntry);
		const swept = sweepProjectTmpDir(defPaths.tmp, {
			now,
			maxAgeMs: 24 * hour,
			maxBytes: 600,
			activeProtectMs: hour,
		});
		expect(!existsSync(expiredDir), "超过 24h 的旧临时目录必须被 TTL 清扫").toBeTruthy();
		expect(!existsSync(olderBig), "超 600B 体积上限且超过 1h 保护窗的旧大文件应被淘汰").toBeTruthy();
		expect(existsSync(nestedFreshDir), "内部有 10 分钟前活跃文件的目录绝不可被误删").toBeTruthy();
		expect(swept.removed.length >= 2 && swept.freedBytes >= 800, `清扫统计应准确：${JSON.stringify(swept)}`).toBeTruthy();

		// 2) `/steward clear` empties `.pi/steward/tmp/` only and never touches team data; `--force` gives a migration hint
		writeFileSync(defPaths.team, JSON.stringify({ members: { w1: { name: "w1", role: "worker" } } }));
		const alphaPaths = createTeamDir(dir, "alpha");
		ensureDirs(alphaPaths);
		writeFileSync(alphaPaths.team, JSON.stringify({ members: { a1: { name: "a1", role: "worker" } } }));
		const notes: Array<{ text: string; level?: string }> = [];
		let resetCalls = 0;
		const deps = {
			runtime: {
				members: () => ["w1"],
				lines: () => [],
				costReport: () => [],
				focus: undefined,
				focusOn: () => ({ ok: true, who: "boss" }),
				config: { bossDelivery: "auto", language: "zh" },
				paths: defPaths,
				blockedByDraft: () => undefined,
				hireBlock: () => undefined,
				setTask: () => {},
				hire: async () => ({ ok: true, message: "" }),
				fire: async () => ({ ok: true, message: "" }),
				stopWork: async () => ({ ok: true, message: "" }),
				pendingApproval: () => undefined,
				createDepartment: async () => ({ ok: true, message: "" }),
				appointManager: async () => ({ ok: true, message: "" }),
				departmentLines: () => [],
				suspendDepartment: async () => ({ ok: true, message: "" }),
				recall: async () => ({ ok: true, message: "" }),
				recalls: () => [],
				directMembers: () => [],
				codenameOf: (n: string) => n,
				stopAndWait: async () => {},
				worktreeList: () => [],
				inspectWorktree: () => ({ ok: true, message: "" }),
				mergeWorktree: () => ({ ok: true, message: "" }),
				discardWorktree: () => ({ ok: true, message: "" }),
				discardAllWorktrees: () => ({ ok: true, dropped: 0, droppedIds: [], failed: [], message: "" }),
			},
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: {
				cwd: dir,
				ui: {
					notify: (text: string, level?: string) => notes.push({ text, level }),
					confirm: async () => true,
				},
			},
			resetAll: () => { resetCalls += 1; },
			reviewPendingHire: async () => {},
			currentTeam: () => "default",
		};

		await runStewardCommand("clear --force", deps as unknown as CommandDeps);
		expect(notes.at(-1)?.level === "warning" && notes.at(-1)?.text.includes("/steward team clear"), `clear --force 应指引改用 team clear：${JSON.stringify(notes.at(-1))}`).toBeTruthy();
		expect(existsSync(defPaths.team) && resetCalls === 0, "clear --force 不得触碰团队数据").toBeTruthy();

		await runStewardCommand("clear", deps as unknown as CommandDeps);
		expect(existsSync(defPaths.tmp) && readdirSync(defPaths.tmp).length === 0, "/steward clear 应清空 tmp 内全部条目并保留空 tmp 目录").toBeTruthy();
		expect(readFileSync(outside, "utf8"), "清理 tmp 里的符号链接绝不得删掉外部目标文件").toBe("KEEP_OUTSIDE");
		expect(existsSync(defPaths.team) && existsSync(alphaPaths.team) && resetCalls === 0, "/steward clear 绝不能触碰任何团队花名册或触发 resetAll").toBeTruthy();

		// A second clear reports nothing to clear
		await runStewardCommand("clear", deps as unknown as CommandDeps);
		expect(notes.at(-1)?.text.includes("已是空的"), `空目录 clear 应友好提示：${notes.at(-1)?.text}`).toBeTruthy();

		// 3) `/steward team clear alpha` empties a non-current team (without stopping the current team or triggering resetAll)
		await runStewardCommand("team clear alpha", deps as unknown as CommandDeps);
		expect(existsSync(alphaPaths.root) && !existsSync(alphaPaths.team), "team clear alpha 应清空 alpha 数据并保留空目录").toBeTruthy();
		expect(existsSync(defPaths.team) && resetCalls === 0, "清空非当前团队不应影响当前团队或触发 resetAll").toBeTruthy();

		// 4) `/steward team clear` empties the current team (triggering resetAll, keeping the tmp directory itself)
		await runStewardCommand("team clear", deps as unknown as CommandDeps);
		expect(!existsSync(defPaths.team) && resetCalls === 1, "team clear 应清空当前默认团队并复位").toBeTruthy();
		expect(existsSync(defPaths.tmp), "team clear 不应破坏项目 tmp 目录").toBeTruthy();
		void clearProjectTmpDir;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});


it("/steward dept / recall 回显接线：zh 逐字回显后端 messageZh、en 回显零 CJK", async () => {
	const { handleDeptCommand, handleRecallCommand } = __load8;
	// The backend receipt carries both an en `message` and a zh `messageZh` (same convention as the workflow layer); the command layer picks by UI language.
	const backend = {
		move: { en: "Moved w1 to eng.", zh: "已将 w1 调至 eng。" },
		dissolve: { en: "Disbanded empty department \"ops\"", zh: "已解散空部门「ops」" },
		create: { en: "Created department \"eng\" under l1", zh: "已建部门「eng」，部长 l1" },
		lead: { en: "Manager of \"eng\" is now l2", zh: "「eng」的部长已换成 l2" },
		recallDept: { en: "Recalled department \"eng\"", zh: "已整部门召回「eng」" },
		recallMember: { en: "Recalled w1", zh: "已召回 w1" },
	} as const;
	const makeDeps = (language: "en" | "zh") => {
		const notes: Array<{ msg: string; level?: string }> = [];
		const reply = (key: keyof typeof backend) => {
			const row = backend[key];
			return { ok: true, message: row.en, messageZh: row.zh };
		};
		const deps = {
			ctx: { ui: { notify: (msg: string, level?: string) => notes.push({ msg, level }), confirm: async () => true } },
			runtime: {
				config: { bossDelivery: "auto", language },
				moveMembers: async () => reply("move"),
				suspendDepartment: async () => reply("dissolve"),
				createDepartment: async () => reply("create"),
				appointManager: async () => reply("lead"),
				recall: async (_target: string, opts?: { department?: boolean }) => reply(opts?.department ? "recallDept" : "recallMember"),
				recalls: () => [],
			},
		};
		return { deps: deps as unknown as CommandDeps, notes };
	};
	const cases: Array<{ key: keyof typeof backend; run: (deps: CommandDeps) => Promise<void> }> = [
		{ key: "move", run: (d) => handleDeptCommand(["move", "eng", "w1"], d) },
		{ key: "dissolve", run: (d) => handleDeptCommand(["dissolve", "ops"], d) },
		{ key: "create", run: (d) => handleDeptCommand(["new", "eng", "l1"], d) },
		{ key: "lead", run: (d) => handleDeptCommand(["lead", "eng", "l2"], d) },
		{ key: "recallDept", run: (d) => handleRecallCommand(["--dept", "eng"], "", d) },
		{ key: "recallMember", run: (d) => handleRecallCommand([], "w1", d) },
	];
	const cjk = /[\u4e00-\u9fff]/;
	for (const language of ["zh", "en"] as const) {
		for (const item of cases) {
			const { deps, notes } = makeDeps(language);
			await item.run(deps);
			const out = notes.at(-1)?.msg ?? "";
			const expected = backend[item.key];
			if (language === "zh") {
				expect(out === expected.zh, `${item.key} 的 zh 回显必须是后端 messageZh 原文（不是 en message）：${out}`).toBeTruthy();
			} else {
				expect(out === expected.en && !cjk.test(out), `${item.key} 的 en 回显必须取 message 且零 CJK：${out}`).toBeTruthy();
			}
		}
	}
});
