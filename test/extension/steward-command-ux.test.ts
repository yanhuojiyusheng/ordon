import { expect, it } from "vitest";
import * as __load7 from "../../src/extension/command-help.js";
import * as __load6 from "../../src/extension/steward.js";
import * as __load5 from "../../src/team/types.js";
import { runStewardCommand } from "../../src/index.js";
import { stewardPaths } from "../../src/project/paths.js";
import { formatAllCommandsHelp, formatSubcommandHelp } from "../../src/extension/command-help.js";
import { evaluateHire } from "../../src/team/hire.js";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeCmdDeps, type CommandDeps } from "./helpers/make-command-deps.js";

/** pi-steward repo root (tests read and write in-repo files such as README and scripts). */
const root = fileURLToPath(new URL("../../", import.meta.url));


it("M12：/steward attach 不动任务标题（也不再顺手清任务）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-m12-"));
	const { deps, calls } = makeCmdDeps(dir);
	await runStewardCommand("attach", deps);
	expect(calls.attached, `attach 应当挂上面板一次，实际 ${calls.attached}`).toBe(1);
	expect(calls.title.length, `attach 不该改标题，实际写了 ${JSON.stringify(calls.title)}`).toBe(0);
	// A bare /steward keeps the old "clear the title + attach the panel" semantics; this case must not be changed along with it.
	await runStewardCommand("", deps);
	expect(calls.title.length === 1 && calls.title[0] === undefined, `空的 /steward 应当清掉标题，实际 ${JSON.stringify(calls.title)}`).toBeTruthy();
	rmSync(dir, { recursive: true, force: true });
});


it("M12：/steward delivery 用解析后的模式（不是原串第 2 个字符）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-m12-"));
	const { deps, calls } = makeCmdDeps(dir);
	await runStewardCommand("delivery queue", deps);
	expect(deps.runtime.config.bossDelivery, `应当切成 queue，实际 ${deps.runtime.config.bossDelivery}`).toBe("queue");
	const saved = JSON.parse(readFileSync(deps.runtime.paths.config, "utf8"));
	expect(saved.bossDelivery, `配置也该落盘成 queue，实际 ${JSON.stringify(saved)}`).toBe("queue");
	// Invalid arguments: nothing is written, only the usage hint is emitted.
	await runStewardCommand("delivery 瞎写", deps);
	expect(deps.runtime.config.bossDelivery, `非法参数不该改配置，实际 ${deps.runtime.config.bossDelivery}`).toBe("queue");
	expect(JSON.parse(readFileSync(deps.runtime.paths.config, "utf8")).bossDelivery, "非法参数也不该写盘").toBe("queue");
	expect(calls.notify.some((t) => t.includes("不是合法模式") && t.includes("steer|queue")), `应当提示用法，实际：${calls.notify.join(" | ")}`).toBeTruthy();
	writeFileSync(deps.runtime.paths.config, "[]", "utf8");
	await runStewardCommand("delivery steer", deps);
	expect(readFileSync(deps.runtime.paths.config, "utf8"), "配置格式不合法时应保留原文件").toBe("[]");
	expect(deps.runtime.config.bossDelivery, "写盘失败时应保留原回执方式").toBe("queue");
	rmSync(dir, { recursive: true, force: true });
});


it("M12：/steward switch 认代号；代号重名时报错而不是猜人", async () => {
	// This case needs a real runtime: codename resolution happens inside runtime.focusOn, so a fake runtime could only prove
	// that the argument is forwarded, not whether it is recognised or resolves to the wrong member.
	const dir = mkdtempSync(join(tmpdir(), "steward-m12-"));
	const paths = stewardPaths(dir);
	// Verbatim Chinese regression: the real runtime reads config from disk, so write zh first (the default is en).
	mkdirSync(join(dir, ".pi/steward/teams/default"), { recursive: true });
	writeFileSync(paths.config, JSON.stringify({ language: "zh" }), "utf8");
	const team = loadTeam(paths);
	// Regular hiring rejects duplicate codenames (correctly), so the roster is written directly here to
	// simulate a duplicate left by legacy data or manual editing — the command layer still must not guess a member.
	hireMembers(team, paths, [{ name: "w1", codename: "阿岩", role: "worker", department: "docs" }]);
	const twin = { name: "w2", codename: "重名", role: "worker", department: "docs", hiredAt: "", sessionFile: "" };
	team.members["w2"] = { ...twin, department: "" } as unknown as (typeof team)["members"][string];
	team.members["w3"] = { ...twin, name: "w3" } as unknown as (typeof team)["members"][string];
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const { deps, calls } = makeCmdDeps(dir);
	deps.runtime = runtime;
	await runStewardCommand("switch 阿岩", deps);
	expect(runtime.focus, `代号「阿岩」应当切到 w1，实际 ${runtime.focus}`).toBe("w1");
	expect(calls.notify.some((t) => t.includes("阿岩")), `应当提示切到了阿岩，实际：${calls.notify.join(" | ")}`).toBeTruthy();
	await runStewardCommand("switch 重名", deps);
	expect(runtime.focus, `重名时不该换人（更不该猜），实际 ${runtime.focus}`).toBe("w1");
	expect(calls.notify.some((t) => t.includes("is used by 2 member(s)") && t.includes("switch w2")), `重名应当报错并指路，实际：${calls.notify.join(" | ")}`).toBeTruthy();
	// The internal name still works.
	await runStewardCommand("switch w3", deps);
	expect(runtime.focus, `内部 name 应当仍可用，实际 ${runtime.focus}`).toBe("w3");
	await runStewardCommand("switch", deps);
	expect(calls.notify.at(-1)?.includes("▸ 2. 重名(w3)"), "可切换列表按部门排列并高亮当前编号").toBeTruthy();
	await runStewardCommand("switch 3", deps);
	expect(runtime.focus, "编号 3 应指向分组后的第三位成员").toBe("w2");
	await runStewardCommand("switch 1", deps);
	expect(runtime.focus, "纯数字参数按编号切换").toBe("w1");
	team.members["1"] = { ...twin, name: "1", codename: "数字名字", department: "" } as unknown as (typeof team)["members"][string];
	saveTeam(paths, team);
	await runStewardCommand("switch name:1", deps);
	expect(runtime.focus, "旧名册的纯数字名字仍可显式切换").toBe("1");
	await runStewardCommand("switch 99", deps);
	expect(runtime.focus === "1" && calls.notify.at(-1)?.includes("没有编号 99"), "无效编号不应改动焦点").toBeTruthy();
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

// ================ Approval: first batch, expansion and hard cap ================
it("文档口径：审批阈值的三要素与 README 描述一致", async () => {
	const { DEFAULT_CONFIG: config } = __load5;
	const mk = (n: number) => {
		const team = { version: 1, createdAt: "", root: "/tmp", departments: [], members: {} } as unknown as Parameters<typeof evaluateHire>[0];
		for (let i = 0; i < n; i++) {
			(team.members as Record<string, unknown>)[`m${i}`] = { name: `m${i}`, codename: `m${i}`, role: "worker", department: "d", hiredAt: "", sessionFile: "" };
		}
		return team;
	};
	const rows: Array<[number, number, boolean]> = [
		[0, 1, true],
		[0, 3, true],
		[3, 1, false],
		[3, 6, false],
		[8, 1, false],
		[9, 1, false],
		[9, 2, false],
		[9, 3, true],
		[10, 1, false],
		[10, 2, false],
		[10, 3, true],
		[11, 3, false],
		[11, 4, true],
		[7, 4, true],
		[config.maxTeamSize - 1, 5, false],
	];
	for (const [current, batch, expectApproval] of rows) {
		const v = evaluateHire(mk(current), config, batch);
		if (current + batch > config.maxTeamSize) {
			expect(!v.allowed, `${current}+${batch} 超硬上限应当硬拒`).toBeTruthy();
			continue;
		}
		expect(v.allowed, `${current}+${batch} 应当允许（只是可能要审批）: ${v.reason}`).toBeTruthy();
		expect(v.needsApproval, `${current}+${batch} 应符合 README 的审批口径，实际 ${v.reason}`).toBe(expectApproval);
		expect(!(v.smallQuota && v.needsApproval), `${current}+${batch}：小额度与需要审批不能同时为真`).toBeTruthy();
	}
	const readme = readFileSync(join(root, "README.md"), "utf8");
	expect(/首批[^\n]*审批|first (?:team build|batch)[^\n]*approv/i.test(readme), "README 要写明首批雇佣必须审批").toBeTruthy();
	expect(/没有时限|等多久|无时限|no time limit/i.test(readme), "README 要写明审批没有时限").toBeTruthy();
});


it("专属命令帮助：/steward -h 与全部子命令 -h/--help 输出用法且无副作用，不误拦含 -h 的任务正文", async () => {
	const { SUBCOMMAND_LIST } = __load7;
	const { parseStewardCommand, runStewardCommand } = __load6;

	// 1) SUBCOMMANDS and the help list match exactly, so no help entry can be missing.
	const stewardSrc = readFileSync(join(root, "src/extension/steward.ts"), "utf8");
	const block = /const SUBCOMMANDS = new Set\(\[([\s\S]*?)\]\);/.exec(stewardSrc)?.[1] ?? "";
	const registeredSubs = [...block.matchAll(/"([a-z]+)"/g)].map((m) => m[1] ?? "");
	expect(registeredSubs.length === SUBCOMMAND_LIST.length && registeredSubs.every((s) => (SUBCOMMAND_LIST as readonly string[]).includes(s)), `SUBCOMMANDS 与 command-help.ts 清单必须一致：registered=${registeredSubs.join(",")} help=${SUBCOMMAND_LIST.join(",")}`).toBeTruthy();

	// 2) Build deps with side-effect probes: no -h/--help call may trigger real execution.
	const dir = mkdtempSync(join(tmpdir(), "steward-help-test-"));
	let sideEffects = 0;
	const notices: Array<{ text: string; level?: string }> = [];
	const deps = {
		runtime: {
			members: () => [],
			lines: () => [],
			costReport: () => [],
			focus: undefined,
			focusOn: () => { sideEffects++; return { ok: true, who: "boss" }; },
			config: { bossDelivery: "auto", language: "zh" },
			paths: { config: join(dir, "config.json"), plan: join(dir, "plan.md"), planDraft: join(dir, "plan.draft.md"), root: dir, teamName: "default" },
			blockedByDraft: () => undefined,
			hireBlock: () => undefined,
			setTask: () => { sideEffects++; },
			hire: async () => { sideEffects++; return { ok: true, message: "" }; },
			fire: async () => { sideEffects++; return { ok: true, message: "" }; },
			stopWork: async () => { sideEffects++; return { ok: true, message: "" }; },
			pauseWork: async () => { sideEffects++; return { ok: true, pausedTasks: 0, pausedMembers: [], message: "" }; },
			resumeWork: async () => { sideEffects++; return { ok: true, resumedTasks: 0, resumedMembers: [], message: "" }; },
			compactWork: async () => { sideEffects++; return { ok: true, message: "" }; },
			pendingApproval: () => undefined,
			createDepartment: async () => { sideEffects++; return { ok: true, message: "" }; },
			appointManager: async () => { sideEffects++; return { ok: true, message: "" }; },
			departmentLines: () => [],
			suspendDepartment: async () => { sideEffects++; return { ok: true, message: "" }; },
			recall: async () => { sideEffects++; return { ok: true, message: "" }; },
			recalls: () => [],
			directMembers: () => [],
			codenameOf: (n: string) => n,
			stopAndWait: async () => { sideEffects++; },
			worktreeList: () => [],
			inspectWorktree: () => { sideEffects++; return { ok: true, message: "" }; },
			mergeWorktree: () => { sideEffects++; return { ok: true, message: "" }; },
			discardWorktree: () => { sideEffects++; return { ok: true, message: "" }; },
			discardAllWorktrees: () => { sideEffects++; return { ok: true, dropped: 0, droppedIds: [], failed: [], message: "" }; },
		},
		ui: {
			enter: () => { sideEffects++; },
			attach: () => { sideEffects++; },
			exit: () => { sideEffects++; },
			refresh: () => { sideEffects++; },
		},
		ctx: {
			cwd: dir,
			ui: {
				notify: (text: string, level?: string) => notices.push({ text, level }),
				confirm: async () => { sideEffects++; return true; },
			},
		},
		resetAll: () => { sideEffects++; },
		reviewPendingHire: async () => { sideEffects++; },
		openView: () => { sideEffects++; return true; },
		openCost: () => { sideEffects++; return true; },
	};

	try {
		// Root-command overview: -h / --help / help
		for (const input of ["-h", "--help", "help"]) {
			notices.length = 0;
			await runStewardCommand(input, deps as unknown as CommandDeps);
			// Fixture config.language = "zh": the help entry emits Chinese via `currentLang`, keeping the pre-migration copy verbatim.
			expect(notices.length === 1 && notices[0]?.level === "info" && notices[0]?.text.includes("pi-steward 专属命令总览") && notices[0]?.text.includes("/steward team"), `/steward ${input} 应输出完整总览帮助：${JSON.stringify(notices)}`).toBeTruthy();
		}

		// Every registered subcommand supports -h and --help and produces no side effects.
		for (const sub of registeredSubs) {
			for (const flag of ["-h", "--help"]) {
				notices.length = 0;
				await runStewardCommand(`${sub} ${flag}`, deps as unknown as CommandDeps);
				expect(notices.length === 1 && notices[0]?.level === "info" && notices[0]?.text.includes(`/steward ${sub}`) && notices[0]?.text.includes("用法："), `/steward ${sub} ${flag} 应输出该命令详细用法：${JSON.stringify(notices)}`).toBeTruthy();
			}
		}

		// Multi-level subcommands followed by -h (such as team create -h, worktree drop -h) and help [subcommand]
		for (const input of ["team create -h", "worktree drop --help", "help hire", "-h clear"]) {
			notices.length = 0;
			await runStewardCommand(input, deps as unknown as CommandDeps);
			expect(notices.length === 1 && notices[0]?.level === "info" && notices[0]?.text.includes("用法："), `/steward ${input} 应展示对应帮助`).toBeTruthy();
		}
		expect(sideEffects, `所有 -h / --help / help 调用都不应触发任何副作用，实际触发 ${sideEffects} 次`).toBe(0);

		// Natural-language tasks containing -h must not be misread as help requests.
		const bareTask = parseStewardCommand("给脚本加上 -h 参数");
		expect(bareTask.sub === "" && bareTask.task === "给脚本加上 -h 参数", "自然语言任务含 -h 仍应作为任务交给 boss").toBeTruthy();
		notices.length = 0;
		await runStewardCommand("start 给脚本加上 -h 参数", deps as unknown as CommandDeps);
		expect(sideEffects > 0 && notices.length === 0, "start 后跟含 -h 的任务正文不应被误拦截为帮助").toBeTruthy();

		const docsHelp = execFileSync(process.execPath, [join(root, "scripts/check-docs.mjs"), "-h"], { cwd: root, encoding: "utf8" });
		expect(docsHelp.includes("Usage:") && docsHelp.includes("--verbose"), `check-docs.mjs -h 应输出用法：${docsHelp}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});


it("view：打开失败必须有可见回执（有通知能力走 notify、无 UI 走 stderr），成功不多提示", async () => {
	const notes: Array<{ text: string; level?: string }> = [];
	const base = {
		runtime: { members: () => [] },
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		resetAll() {},
		reviewPendingHire: async () => {},
	};
	const runView = async (hasUI: boolean, openView: () => boolean, lang?: "en" | "zh") => {
		notes.length = 0;
		await runStewardCommand("view", {
			...base,
			runtime: lang ? { members: () => [], config: { language: lang } } : base.runtime,
			ctx: {
				cwd: tmpdir(),
				hasUI,
				ui: { notify: (text: string, level?: string) => notes.push({ text, level }), confirm: async () => true },
			},
			openView,
		} as unknown as CommandDeps);
		return notes;
	};

	const okNotes = await runView(true, () => true);
	expect(okNotes.length, `成功打开视图不应有任何额外提示：${JSON.stringify(okNotes)}`).toBe(0);

	const rpcNotes = await runView(true, () => false);
	expect(rpcNotes.length === 1 && rpcNotes[0]?.level === "warning" && rpcNotes[0]?.text.includes("The visual view needs an interactive terminal"), `有通知能力但宿主拒绝打开时，命令必须给出 warning 回执：${JSON.stringify(rpcNotes)}`).toBeTruthy();
	// Two paths: switching the same entry to zh must return the pre-migration Chinese verbatim, never the en source.
	const zhNotes = await runView(true, () => false, "zh");
	expect(zhNotes.length === 1 && zhNotes[0]?.text === "可视化视图需要交互终端（去掉 -p）", `zh 夹具下 view 失败回执必须逐字保留中文：${JSON.stringify(zhNotes)}`).toBeTruthy();

	const stderr: string[] = [];
	const originalWrite = process.stderr.write;
	process.stderr.write = ((chunk: unknown) => {
		stderr.push(String(chunk));
		return true;
	}) as typeof process.stderr.write;
	try {
		const noUiNotes = await runView(false, () => false);
		expect(noUiNotes.length, `无 UI 时 notify 仍应被调用一次（真实宿主为 no-op）：${JSON.stringify(noUiNotes)}`).toBe(1);
	} finally {
		process.stderr.write = originalWrite;
	}
	expect(stderr.join("").includes("The visual view needs an interactive terminal"), `print/无 UI 模式下必须把失败写到 stderr：${JSON.stringify(stderr)}`).toBeTruthy();

	// plan's existing notice boundary: when the view refuses, keep one warning plus the text fallback (2 notices total, no duplicates).
	notes.length = 0;
	await runStewardCommand("plan", {
		...base,
		runtime: { ...base.runtime, getTaskText: () => "任务计划正文" },
		ctx: {
			cwd: tmpdir(),
			hasUI: true,
			ui: { notify: (text: string, level?: string) => notes.push({ text, level }), confirm: async () => true },
		},
		openView: () => false,
	} as unknown as CommandDeps);
	expect(notes.length === 2 && notes[0]?.level === "warning" && notes[0]?.text.includes("The visual view needs an interactive terminal") && notes[1]?.level === "info" && notes[1]?.text.includes("任务计划正文"), `plan 打开失败应保留一条 warning 并回退计划正文：${JSON.stringify(notes)}`).toBeTruthy();
});

// --------- M13: non-interactive (print/JSON) plain-text report output ---------
// In print (`-p`) and JSON modes Pi has `hasUI === false` and `ui.notify` is a no-op (the real host uses noOpUIContext),
// so the report body must go to stderr while stdout belongs to the host event stream. TUI/RPC still use notify only, never stderr.
it("M13：plan/cost 在无 UI 环境写 stderr，TUI/RPC 只 notify，stdout 零污染", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-m13-"));
	const { deps } = makeCmdDeps(dir);
	deps.runtime.costReport = () => [
		{ who: "阿岩", tokens: 1200, cost: 0.25, usage: { input: 600, output: 600, cacheRead: 0, cacheWrite: 0, total: 1200 } },
	];
	const stderr: string[] = [];
	const stdout: string[] = [];
	const exits: Array<number | undefined> = [];
	const notify: string[] = [];
	const original = { err: process.stderr.write, out: process.stdout.write, exit: process.exit, notify: deps.ctx.ui.notify };
	process.stderr.write = ((chunk: unknown) => { stderr.push(String(chunk)); return true; }) as typeof process.stderr.write;
	process.stdout.write = ((chunk: unknown) => { stdout.push(String(chunk)); return true; }) as typeof process.stdout.write;
	process.exit = ((code?: number) => { exits.push(code); throw new Error(`报表命令不应直接退出进程（code=${code}）`); }) as unknown as typeof process.exit;
	try {
		// print / JSON: real-host noOpUI with hasUI=false, so notify receives nothing
		deps.ctx.hasUI = false;
		deps.ctx.ui.notify = () => {};
		await runStewardCommand("plan", deps);
		await runStewardCommand("plan --plain", deps);
		await runStewardCommand("cost", deps);
		await runStewardCommand("cost --plain", deps);
		await runStewardCommand("cost detail --plain", deps);
		await runStewardCommand("cost goals", deps);
		expect(stderr.join("").includes("当前没有活跃的执行计划。") && stderr.join("").includes("阿岩"), `无 UI 时 plan/cost 必须把正文写 stderr：${stderr.join("")}`).toBeTruthy();
		expect(stderr.join("").includes("暂无可按目标树统计的任务记录"), `cost goals 也要写 stderr：${stderr.join("")}`).toBeTruthy();
		expect(stdout.length, `print/JSON 下扩展不得写 stdout（会污染事件流）：${stdout.join("")}`).toBe(0);

		// TUI / RPC: hasUI=true, notify only, stderr untouched
		const stderrBefore = stderr.length;
		deps.ctx.hasUI = true;
		deps.ctx.ui.notify = (text: string) => notify.push(text);
		await runStewardCommand("plan", deps);
		await runStewardCommand("cost --plain", deps);
		expect(notify.length === 2 && notify[0]?.includes("执行计划") && notify[1]?.includes("阿岩"), `TUI/RPC 必须保留 notify：${JSON.stringify(notify)}`).toBeTruthy();
		expect(stderr.length, `TUI/RPC 不得额外写 stderr：${stderr.slice(stderrBefore).join("")}`).toBe(stderrBefore);
	} finally {
		process.stderr.write = original.err;
		process.stdout.write = original.out;
		process.exit = original.exit;
		deps.ctx.ui.notify = original.notify;
	}
	expect(exits.length, `报表命令不应调用 process.exit：${JSON.stringify(exits)}`).toBe(0);
	rmSync(dir, { recursive: true, force: true });
});

it("i18n 门禁：命令总览与 help 详情两语言不同、en 零中文残留（细粒度逐行断言见 command-help-i18n.test.ts）", () => {
	const cjk = /[\u4e00-\u9fff]/;
	// Overview: en by default vs an explicit zh call — the two must really differ and only swap copy, not line counts.
	const en = formatAllCommandsHelp();
	const zh = formatAllCommandsHelp("zh");
	expect(en.includes("pi-steward command overview"), `en 总览标题：${en.split("\n")[0]}`).toBe(true);
	expect(zh.includes("pi-steward 专属命令总览"), `zh 总览标题：${zh.split("\n")[0]}`).toBe(true);
	expect(en === zh, "总览两语言不得是同一份文案（en 未迁移或 zh 被误改都会撞这条）").toBe(false);
	expect(en.split("\n").length, "总览两语言行数必须一致").toBe(zh.split("\n").length);
	expect(cjk.test(en), `en 总览残留中文：\n${en}`).toBe(false);

	// The `help` subcommand detail: equally self-consistent bilingual (no lang means en).
	const enHelp = formatSubcommandHelp("help") ?? "";
	const zhHelp = formatSubcommandHelp("help", "zh") ?? "";
	expect(enHelp.startsWith("/steward help —— ") && zhHelp.startsWith("/steward help —— "), `/steward help 详情标题：en=${enHelp.split("\n")[0]} / zh=${zhHelp.split("\n")[0]}`).toBe(true);
	expect(enHelp.includes("Usage:") && zhHelp.includes("用法："), "/steward help 详情的用法标签应随语言切换").toBe(true);
	expect(enHelp === zhHelp, "/steward help 详情两语言不得相同").toBe(false);
	expect(cjk.test(enHelp), `/steward help en 详情残留中文：\n${enHelp}`).toBe(false);
});

// Human-facing cost-report copy goes through `renderCostReport({ lang })`: it used to be en under a dirty config,
// so zh users never saw the Chinese total line. This case guards that the real entry forwards the language.
it("cost：报表语种跟随配置（zh 出「合计」、en 出 Total，两路不同）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-cost-lang-"));
	const report = async (language: "en" | "zh") => {
		const { deps } = makeCmdDeps(dir);
		deps.runtime.config = { bossDelivery: "auto", language };
		// The total line appears only with two or more member rows (metrics.ts: `lines.length > 1 || input.boss`); a single row prints just the member line.
		const usage = { input: 600, output: 600, cacheRead: 0, cacheWrite: 0, total: 1200 };
		deps.runtime.costReport = () => [
			{ who: "yan", name: "yan", tokens: 1200, cost: 0.25, usage },
			{ who: "shen", name: "shen", tokens: 800, cost: 0.1, usage: { ...usage, total: 800 } },
		];
		const notes: string[] = [];
		deps.ctx.hasUI = true;
		deps.ctx.ui.notify = (text: string) => notes.push(text);
		await runStewardCommand("cost", deps);
		return notes.join("\n");
	};
	const zh = await report("zh");
	const en = await report("en");
	expect(zh.includes("合计"), `zh 配置下成本报表要出中文合计行（说明 lang 没透传）：${zh}`).toBeTruthy();
	expect(en.includes("Total") && !en.includes("合计"), `en 配置下成本报表不得出中文：${en}`).toBeTruthy();
	expect(zh === en, "成本报表两语言不得是同一份文案").toBe(false);
});
