/**
 * Phase4-P0 bilingual gate: `/steward`'s human-visible receipts must be "English by default / Chinese preserved verbatim" on both tracks.
 *
 * One entry, one deps object, switching only `runtime.config.language`:
 * - en: the body must contain no CJK at all (an English locale must never leak Chinese);
 * - zh: the body must equal the pre-migration Chinese text verbatim (migration must not rewrite human-visible Chinese);
 * - the two tracks must differ (guards against a reversed pickLang or both sides sharing one source).
 *
 * One more gate hits the real entry: calling the `pi.registerCommand("steward")` handler directly (`/steward -h` answers before the
 * runtime exists, so the language must come from the on-disk config) instead of bypassing the entry with `runStewardCommand`.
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

/** Build a deps object just rich enough for the receipt path; `notes` collects the human-visible body. */
function makeDeps(dir: string, lang: Lang, notes: string[]): Deps {
	const runtime = {
		members: () => [] as unknown[],
		lines: () => [] as unknown[],
		costReport: () => [] as unknown[],
		pendingApproval: () => undefined,
		focus: undefined,
		planActive: false,
		getTaskText: () => undefined as string | undefined,
		// An unknown first word is by design handed to boss as a whole task (`focusOn` + `setTask`): while this file asserts
		// "runStewardCommand("nosuch") is not an echo path", that branch must not throw.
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

/** A bilingual-capable entry: run once and take the last body. */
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

/** Real-entry gate: the registered handler answers `/steward -h` before the runtime exists, so the language must come from the on-disk config. */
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
	// Verbatim pin on the code site (steward.ts:418): the first line is prefix + target, and the body after it is the whole help text.
	expect(zhUnknown.split("\n")[0], `zh 首行必须逐字为「未知子命令：nope」：${zhUnknown.split("\n")[0]}`).toBe("未知子命令：nope");
	expect(enUnknown.split("\n")[0], `en 首行必须逐字为「Unknown subcommand: nope」：${enUnknown.split("\n")[0]}`).toBe("Unknown subcommand: nope");
	expect(enUnknown, "en 未知子命令正文必须逐字为 前缀+目标+全量帮助").toBe(`Unknown subcommand: nope\n\n${formatAllCommandsHelp("en")}`);
	expect(zhUnknown, "zh 未知子命令正文必须逐字为 前缀+目标+全量帮助").toBe(`未知子命令：nope\n\n${formatAllCommandsHelp("zh")}`);
	expect(CJK.test(enUnknown), "en 配置下未知子命令正文不得含 CJK").toBe(false);
});

/** Chinese tokens allowed on the `en` side (same whitelist as `command-help-i18n.test.ts`): the `--dept` alias and the function-name department samples. */
const ALLOWED_ZH_TOKENS: readonly string[] = ["--部门", "AI 平台部", "研发部", "平台组"];
/** Strip the whitelisted tokens to still catch Chinese leaking into en (otherwise the English in `dept -h` would be misjudged by the sample names). */
const stripAllowedZH = (text: string): string =>
	ALLOWED_ZH_TOKENS.reduce((acc, token) => acc.split(token).join(""), text);

/**
 * 7B gate: the language chain of `/steward -h`'s three entries, measured for real.
 * - entry 1 `runStewardCommand("help -h")`: the echoed body equals `formatSubcommandHelp("help", lang)` verbatim;
 * - entry 2 `resolveCommandHelp("dept -h", lang)`: equals `formatSubcommandHelp("dept", lang)` verbatim, en keeps only whitelisted Chinese;
 * - entry 3 `runStewardCommand("nosuch")`: **not an echo path** -- an unknown first word is by design handed to boss as a whole task
 *   (`steward.ts:500-506`), hence no receipt; the real "unknown subcommand" prefix comes out of help requests
 *   (`help nosuch`/`-h nosuch`), verbatim per language.
 */
it("7B：-h 三入口语种链路（help -h / dept -h / 未知子命令）en 无中文、zh 逐字等于 7A 冻结文案", async () => {
	// Entry 1: runStewardCommand("help -h")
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

	// Entry 2: resolveCommandHelp("dept -h", lang)
	const enDept = resolveCommandHelp("dept -h", "en");
	const zhDept = resolveCommandHelp("dept -h", "zh");
	expect(enDept?.text, "dept -h en 逐字等于 formatSubcommandHelp(dept, en)").toBe(formatSubcommandHelp("dept", "en"));
	expect(zhDept?.text, "dept -h zh 逐字等于 formatSubcommandHelp(dept, zh)").toBe(formatSubcommandHelp("dept", "zh"));
	expect(enDept?.level, "dept -h 级别").toBe("info");
	expect(
		CJK.test(stripAllowedZH(enDept?.text ?? "")),
		"dept -h en 除 --部门与中文部门名示例外不得有中文",
	).toBe(false);

	// Unknown subcommand: the real outlet is a help request; both prefixes are verbatim per language, and the en body has no Chinese.
	for (const raw of ["help nosuch", "-h nosuch"]) {
		expect(resolveCommandHelp(raw, "en")?.text.startsWith("Unknown subcommand: nosuch"), `${raw} en 前缀`).toBe(true);
		expect(resolveCommandHelp(raw, "zh")?.text.startsWith("未知子命令：nosuch"), `${raw} zh 前缀`).toBe(true);
		expect(resolveCommandHelp(raw, "en")?.text, `${raw} en 正文必须逐字为 前缀+目标+全量帮助`).toBe(`Unknown subcommand: nosuch\n\n${formatAllCommandsHelp("en")}`);
		expect(resolveCommandHelp(raw, "zh")?.text, `${raw} zh 正文必须逐字为 前缀+目标+全量帮助`).toBe(`未知子命令：nosuch\n\n${formatAllCommandsHelp("zh")}`);
		expect(resolveCommandHelp(raw, "en")?.level, `${raw} 未知子命令必须按 warning 级别回执`).toBe("warning");
		expect(CJK.test(resolveCommandHelp(raw, "en")?.text ?? ""), `${raw} en 正文不得含 CJK`).toBe(false);
	}

	// Entry 3: runStewardCommand("nosuch") returns no receipt (an unknown first word becomes a task, not an "unknown subcommand" hint).
	for (const language of ["en", "zh"] as const) {
		const notes: string[] = [];
		await runStewardCommand("nosuch", makeDeps(dir, language, notes));
		expect(notes, `runStewardCommand("nosuch")（${language}）不是回显口，不得回任何文案`).toEqual([]);
	}
});

/**
 * 7B hot-switch gate: mutating `config.language` in place on the same runtime must change the `-h` echo (guards against a build-time static language).
 */
it("7B：同一 runtime 原地 config.language en↔zh 切换后 -h 回显随之改变", async () => {
	for (const from of ["en", "zh"] as const) {
		const to: Lang = from === "en" ? "zh" : "en";
		const notes: string[] = [];
		const deps = makeDeps(dir, from, notes);
		await runStewardCommand("help -h", deps);
		const before = notes.at(-1) as string;
		expect(CJK.test(before), `初始 ${from} 的语种判定`).toBe(from === "zh");
		// Change the language in place (no runtime rebuild, nothing written to disk), mimicking the hot apply of `/steward settings`.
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
		// The unknown-subcommand prefix and the overview follow the same runtime config.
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
