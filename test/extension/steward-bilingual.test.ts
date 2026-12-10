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
