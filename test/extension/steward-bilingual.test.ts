/**
 * Phase4-P0 双语门禁：`/steward` 的人类可见回执必须「en 默认 / zh 逐字保留」两路。
 *
 * 同一入口用同一份 deps 只切 `runtime.config.language`：
 * - en：正文不得出现任何 CJK（禁止英文语种漏出中文）；
 * - zh：正文必须逐字等于迁移前的中文原文（迁移不得改写人类可见中文）；
 * - 两路必须不同（防止 pickLang 写反或两路同源）。
 *
 * 另有一条真实入口门禁：直接调 `pi.registerCommand("steward")` 的 handler（`/steward -h` 在 runtime
 * 建立前就回帮助，语种必须从盘上 config 取），而不是绕过入口只打 `runStewardCommand`。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import stewardExtension, { runStewardCommand } from "../../src/index.js";
import { formatAllCommandsHelp, formatSubcommandHelp } from "../../src/extension/command-help.js";
import { resolveCommandHelp } from "../../src/extension/steward.js";
import { stewardPaths } from "../../src/project/paths.js";

type Lang = "en" | "zh";
type Deps = Parameters<typeof runStewardCommand>[1];

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/** 造一份只够跑回执路径的 deps；`notes` 收集人类可见正文。 */
function makeDeps(dir: string, lang: Lang, notes: string[]): Deps {
	const runtime = {
		members: () => [] as unknown[],
		lines: () => [] as unknown[],
		costReport: () => [] as unknown[],
		pendingApproval: () => undefined,
		focus: undefined,
		planActive: false,
		getTaskText: () => undefined as string | undefined,
		// 未知首词按设计整串当任务交给 boss（`focusOn` + `setTask`）：本文件断言「
		// runStewardCommand("nosuch") 不是回显口」时不能让这条路抛。
		focusOn: () => {},
		setTask: () => {},
		paths: stewardPaths(dir),
		config: { bossDelivery: "steer", language: lang },
	};
	return {
		runtime,
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: {
			cwd: dir,
			hasUI: true,
			ui: { notify: (text: string) => notes.push(text), confirm: async () => true },
		},
		openView: () => false,
		resetAll() {},
		reviewPendingHire: async () => {},
	} as unknown as Deps;
}

let dir = "";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "steward-bilingual-"));
	mkdirSync(stewardPaths(dir).agents, { recursive: true });
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	delete process.env.PI_STEWARD_CRASH_LOG;
});

/** 一个可双语回显的入口：跑一次拿最后一条正文。 */
async function echo(command: string, lang: Lang, prepare: (dir: string) => void = () => {}): Promise<string> {
	const notes: string[] = [];
	prepare(dir);
	await runStewardCommand(command, makeDeps(dir, lang, notes));
	expect(notes.length, `${command}（${lang}）应给出可见回执`).toBeGreaterThan(0);
	return notes[notes.length - 1] as string;
}

const CASES: Array<{ command: string; zh: (dir: string) => string; prepare?: (dir: string) => void }> = [
	{
		command: "init",
		zh: (d) => `已存在 ${join(stewardPaths(d).agents, "boss.md")}，没有覆盖`,
		prepare: (d) => writeFileSync(join(stewardPaths(d).agents, "boss.md"), "自定义模板\n", "utf8"),
	},
	{ command: "status", zh: () => "团队为空" },
	{
		command: "logs",
		zh: (d) => `暂无崩溃日志（路径：${join(d, "crash.log")}）`,
		prepare: (d) => {
			process.env.PI_STEWARD_CRASH_LOG = join(d, "crash.log");
		},
	},
	{
		command: "logs clear",
		zh: () => "当前没有崩溃日志可清空",
		prepare: (d) => {
			process.env.PI_STEWARD_CRASH_LOG = join(d, "crash.log");
		},
	},
	{ command: "plan", zh: () => "当前没有活跃的执行计划。" },
	{ command: "view", zh: () => "可视化视图需要交互终端（去掉 -p）" },
	{ command: "fire --force w1", zh: () => "fire 不支持开关 --force，未改动任何成员。\n用法：/steward fire <name> [name ...]" },
	{ command: "pause", zh: () => "当前运行时不支持 pause" },
	{ command: "resume", zh: () => "当前运行时不支持 resume" },
];

it("双语门禁：每个人类可见入口 en 不含 CJK、zh 逐字等于迁移前原文、两路不同", async () => {
	const problems: string[] = [];
	for (const entry of CASES) {
		const zh = await echo(entry.command, "zh", entry.prepare);
		const en = await echo(entry.command, "en", entry.prepare);
		if (CJK.test(en)) problems.push(`en 漏出中文：${entry.command} → ${JSON.stringify(en)}`);
		if (zh !== entry.zh(dir)) problems.push(`zh 与迁移前原文不一致：${entry.command} → ${JSON.stringify(zh)}`);
		if (zh === en) problems.push(`en/zh 未分化：${entry.command}`);
	}
	expect(problems, problems.join("\n")).toEqual([]);
});

/** 真实入口门禁：注册 handler 先于 runtime 建立返回 `/steward -h`，语种必须按盘上 config 取。 */
it("注册路径：/steward -h 按盘上 config 语种回显（zh 中文帮助 / en 零 CJK / 两路不同）", async () => {
	type Handler = (args: string, ctx: unknown) => Promise<void>;
	const commands = new Map<string, { description: string; handler: Handler }>();
	const pi = {
		on: () => {},
		registerCommand: (name: string, spec: { description: string; handler: Handler }) => {
			commands.set(name, spec);
		},
		registerTool: () => {},
		appendEntry: () => {},
		sendUserMessage: () => {},
		setActiveTools: () => {},
		getActiveTools: () => [],
		registerMessageRenderer: () => {},
		registerEventRenderer: () => {},
	};
	stewardExtension(pi as unknown as Parameters<typeof stewardExtension>[0]);
	const spec = commands.get("steward");
	expect(spec, "扩展必须注册 /steward 命令").toBeTruthy();

	const run = async (language: Lang, args: string): Promise<string[]> => {
		writeFileSync(stewardPaths(dir).projectConfig, `${JSON.stringify({ language }, null, 2)}\n`, "utf8");
		const notes: string[] = [];
		const ctx = { cwd: dir, hasUI: true, ui: { notify: (text: string) => notes.push(text), confirm: async () => true }, sessionManager: { getSessionId: () => "sess-i18n" } };
		await spec?.handler(args, ctx);
		expect(notes.length, `/steward ${args}（${language}）应回一条帮助`).toBe(1);
		return notes;
	};

	const zhHelp = (await run("zh", "-h"))[0] as string;
	const enHelp = (await run("en", "-h"))[0] as string;
	expect(CJK.test(zhHelp), `zh 配置下 /steward -h 必须回中文帮助：${zhHelp.slice(0, 80)}`).toBe(true);
	expect(CJK.test(enHelp), `en 配置下 /steward -h 不得含 CJK：${enHelp.slice(0, 80)}`).toBe(false);
	expect(zhHelp, "en/zh 帮助正文必须不同").not.toBe(enHelp);

	const zhUnknown = (await run("zh", "-h nope"))[0] as string;
	const enUnknown = (await run("en", "-h nope"))[0] as string;
	expect(zhUnknown.startsWith("未知子命令：nope"), `zh 配置下未知子命令前缀必须逐字为「未知子命令：」：${zhUnknown.slice(0, 40)}`).toBe(true);
	expect(enUnknown.startsWith("Unknown subcommand: nope"), `en 配置下未知子命令前缀必须为英文：${enUnknown.slice(0, 40)}`).toBe(true);
	expect(CJK.test(enUnknown), "en 配置下未知子命令正文不得含 CJK").toBe(false);
});

/** `en` 侧允许保留的中文 token（与 `command-help-i18n.test.ts` 同一份白名单）：`--部门` 别名与中文职能名部门示例。 */
const ALLOWED_ZH_TOKENS: readonly string[] = ["--部门", "AI 平台部", "研发部", "平台组"];
/** 去掉白名单 token 后仍能看出 en 漏中文（否则 `dept -h` 的英文会被示例名误判）。 */
const stripAllowedZH = (text: string): string =>
	ALLOWED_ZH_TOKENS.reduce((acc, token) => acc.split(token).join(""), text);

/**
 * 7B 门禁：`/steward -h` 三入口的语种链路实测。
 * - 入口 1 `runStewardCommand("help -h")`：回显正文逐字等于 `formatSubcommandHelp("help", lang)`；
 * - 入口 2 `resolveCommandHelp("dept -h", lang)`：逐字等于 `formatSubcommandHelp("dept", lang)`，en 仅剩白名单中文；
 * - 入口 3 `runStewardCommand("nosuch")`：**不是回显口**——未知首词按设计整串当任务交给 boss（`steward.ts:500-506`），
 *   故零回执；真正的「未知子命令」前缀出口是 help 请求（`help nosuch`/`-h nosuch`），两语种各自逐字。
 */
it("7B：-h 三入口语种链路（help -h / dept -h / 未知子命令）en 无中文、zh 逐字等于 7A 冻结文案", async () => {
	// 入口 1：runStewardCommand("help -h")
	for (const language of ["en", "zh"] as const) {
		const notes: string[] = [];
		await runStewardCommand("help -h", makeDeps(dir, language, notes));
		expect(notes.length, `runStewardCommand("help -h")（${language}）应回一条`).toBe(1);
		expect(
			notes[0],
			`help -h（${language}）必须逐字等于 formatSubcommandHelp("help", "${language}")`,
		).toBe(formatSubcommandHelp("help", language));
		if (language === "en") expect(CJK.test(notes[0] as string), "help -h en 不得含 CJK").toBe(false);
	}

	// 入口 2：resolveCommandHelp("dept -h", lang)
	const enDept = resolveCommandHelp("dept -h", "en");
	const zhDept = resolveCommandHelp("dept -h", "zh");
	expect(enDept?.text, "dept -h en 逐字等于 formatSubcommandHelp(dept, en)").toBe(formatSubcommandHelp("dept", "en"));
	expect(zhDept?.text, "dept -h zh 逐字等于 formatSubcommandHelp(dept, zh)").toBe(formatSubcommandHelp("dept", "zh"));
	expect(enDept?.level, "dept -h 级别").toBe("info");
	expect(
		CJK.test(stripAllowedZH(enDept?.text ?? "")),
		"dept -h en 除 --部门与中文部门名示例外不得有中文",
	).toBe(false);

	// 未知子命令：真实出口是 help 请求；前缀两语种各自逐字，en 正文零中文。
	for (const raw of ["help nosuch", "-h nosuch"]) {
		expect(resolveCommandHelp(raw, "en")?.text.startsWith("Unknown subcommand: nosuch"), `${raw} en 前缀`).toBe(true);
		expect(resolveCommandHelp(raw, "zh")?.text.startsWith("未知子命令：nosuch"), `${raw} zh 前缀`).toBe(true);
		expect(CJK.test(resolveCommandHelp(raw, "en")?.text ?? ""), `${raw} en 正文不得含 CJK`).toBe(false);
	}

	// 入口 3：runStewardCommand("nosuch") 零回执（未知首词整串当任务，不是「未知子命令」提示）。
	for (const language of ["en", "zh"] as const) {
		const notes: string[] = [];
		await runStewardCommand("nosuch", makeDeps(dir, language, notes));
		expect(notes, `runStewardCommand("nosuch")（${language}）不是回显口，不得回任何文案`).toEqual([]);
	}
});

/**
 * 7B 热切换门禁：同一 runtime 原地改 `config.language`，`-h` 回显必须跟着变（防回归到构建期静态语种）。
 */
it("7B：同一 runtime 原地 config.language en↔zh 切换后 -h 回显随之改变", async () => {
	for (const from of ["en", "zh"] as const) {
		const to: Lang = from === "en" ? "zh" : "en";
		const notes: string[] = [];
		const deps = makeDeps(dir, from, notes);
		await runStewardCommand("help -h", deps);
		const before = notes.at(-1) as string;
		expect(CJK.test(before), `初始 ${from} 的语种判定`).toBe(from === "zh");
		// 就地改语种（不重建 runtime、不落盘），模拟 `/steward settings` 的热生效。
		(deps.runtime.config as { language: Lang }).language = to;
		notes.length = 0;
		await runStewardCommand("help -h", deps);
		const after = notes.at(-1) as string;
		expect(after, `原地 ${from}→${to} 后帮助正文必须随语种改变`).not.toBe(before);
		expect(after, `原地切到 ${to} 后正文必须逐字等于该语种冻结文案`).toBe(formatSubcommandHelp("help", to));
		expect(
			CJK.test(stripAllowedZH(after)),
			`原地切到 ${to} 后不得漏出另一语种中文`,
		).toBe(to === "zh");
		// 未知子命令前缀与总览同样跟随同一份 runtime 配置。
		notes.length = 0;
		await runStewardCommand("help nosuch", deps);
		expect(
			notes.at(-1)?.startsWith(to === "zh" ? "未知子命令：" : "Unknown subcommand: "),
			`切到 ${to} 后未知子命令前缀必须跟随`,
		).toBe(true);
		notes.length = 0;
		await runStewardCommand("-h", deps);
		expect(notes.at(-1), `切到 ${to} 后总览必须跟随`).toBe(formatAllCommandsHelp(to));
	}
});
