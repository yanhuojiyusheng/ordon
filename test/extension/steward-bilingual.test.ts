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
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import stewardExtension, { runStewardCommand } from "../../src/index.js";
import { formatAllCommandsHelp, formatSubcommandHelp } from "../../src/extension/command-help.js";
import { resolveCommandHelp } from "../../src/extension/steward.js";
import { stewardPaths } from "../../src/project/paths.js";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { createPauseTool } from "../../src/tools/boss/pause.js";
import { createResumeTool } from "../../src/tools/boss/resume.js";
import { TOOL_CTX, toolText } from "./_receipt-fixture.js";
import { readStewardSubcommands } from "../helpers/steward-subcommands.js";

/** Repository root (this file lives in `test/extension/`). */
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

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
	expect(notes.length, `${command} (${lang}) must produce a visible receipt`).toBeGreaterThan(0);
	return notes[notes.length - 1] as string;
}

const CASES: Array<{ command: string; zh: (dir: string) => string; prepare?: (dir: string) => void }> = [
	{
		command: "init",
		zh: (d) => `已存在 ${join(stewardPaths(d).agents, "boss.md")}，没有覆盖`,
		prepare: (d) => writeFileSync(join(stewardPaths(d).agents, "boss.md"), "custom template\n", "utf8"),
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

it("bilingual gate: every human-visible entry has no CJK in en, equals the pre-migration zh text verbatim in zh, and the two tracks differ", async () => {
	const problems: string[] = [];
	for (const entry of CASES) {
		const zh = await echo(entry.command, "zh", entry.prepare);
		const en = await echo(entry.command, "en", entry.prepare);
		if (CJK.test(en)) problems.push(`en leaks Chinese: ${entry.command} → ${JSON.stringify(en)}`);
		if (zh !== entry.zh(dir)) problems.push(`zh differs from the pre-migration text: ${entry.command} → ${JSON.stringify(zh)}`);
		if (zh === en) problems.push(`en/zh are not differentiated: ${entry.command}`);
	}
	expect(problems, problems.join("\n")).toEqual([]);
});

/**
 * Registry-derived coverage gate: the case list above is hand-maintained and does not grow with new subcommands. This
 * gate derives one bilingual case per `SUBCOMMANDS` entry (fail-closed extraction), so a newly registered subcommand
 * without a bilingual help entry, or one whose en copy leaks Chinese, turns red without anyone touching this test.
 */
it("bilingual gate: every registered subcommand has a bilingual -h entry (derived from the src registry)", () => {
	const subcommands = readStewardSubcommands(join(ROOT, "src"));
	const problems: string[] = [];
	for (const sub of subcommands) {
		const enHelp = formatSubcommandHelp(sub, "en");
		const zhHelp = formatSubcommandHelp(sub, "zh");
		if (!enHelp || !zhHelp) {
			problems.push(`/steward ${sub} is registered but has no help entry (expected bilingual -h copy)`);
			continue;
		}
		if (CJK.test(stripAllowedZH(enHelp))) problems.push(`/steward ${sub} -h leaks Chinese into en: ${CJK.exec(stripAllowedZH(enHelp))?.[0]}`);
		if (!CJK.test(zhHelp)) problems.push(`/steward ${sub} -h zh must contain the Chinese copy`);
		if (enHelp === zhHelp) problems.push(`/steward ${sub} -h en/zh are not differentiated`);
		// The real dispatch path must hand back the same registered detail body in both languages.
		if (resolveCommandHelp(`${sub} -h`, "en")?.text !== enHelp) problems.push(`/steward ${sub} -h en does not reach formatSubcommandHelp`);
		if (resolveCommandHelp(`${sub} -h`, "zh")?.text !== zhHelp) problems.push(`/steward ${sub} -h zh does not reach formatSubcommandHelp`);
	}
	expect(problems, problems.join("\n")).toEqual([]);
});

/** Real-entry gate: the registered handler answers `/steward -h` before the runtime exists, so the language must come from the on-disk config. */
it("registered path: /steward -h follows the on-disk config language (zh Chinese help / en zero CJK / the two tracks differ)", async () => {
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
	expect(spec, "the extension must register the /steward command").toBeTruthy();

	const run = async (language: Lang, args: string): Promise<string[]> => {
		writeFileSync(stewardPaths(dir).projectConfig, `${JSON.stringify({ language }, null, 2)}\n`, "utf8");
		const notes: string[] = [];
		const ctx = { cwd: dir, hasUI: true, ui: { notify: (text: string) => notes.push(text), confirm: async () => true }, sessionManager: { getSessionId: () => "sess-i18n" } };
		await spec?.handler(args, ctx);
		expect(notes.length, `/steward ${args} (${language}) must return one help notice`).toBe(1);
		return notes;
	};

	const zhHelp = (await run("zh", "-h"))[0] as string;
	const enHelp = (await run("en", "-h"))[0] as string;
	expect(CJK.test(zhHelp), `with a zh config /steward -h must return the Chinese help: ${zhHelp.slice(0, 80)}`).toBe(true);
	expect(CJK.test(enHelp), `with an en config /steward -h must not contain CJK: ${enHelp.slice(0, 80)}`).toBe(false);
	expect(zhHelp, "the en/zh help bodies must differ").not.toBe(enHelp);

	const zhUnknown = (await run("zh", "-h nope"))[0] as string;
	const enUnknown = (await run("en", "-h nope"))[0] as string;
	expect(zhUnknown.startsWith("未知子命令：nope"), `with a zh config the unknown-subcommand prefix must be verbatim "未知子命令：": ${zhUnknown.slice(0, 40)}`).toBe(true);
	expect(enUnknown.startsWith("Unknown subcommand: nope"), `with an en config the unknown-subcommand prefix must be English: ${enUnknown.slice(0, 40)}`).toBe(true);
	// Verbatim pin on the code site (steward.ts:418): the first line is prefix + target, and the body after it is the whole help text.
	expect(zhUnknown.split("\n")[0], `the zh first line must be verbatim "未知子命令：nope": ${zhUnknown.split("\n")[0]}`).toBe("未知子命令：nope");
	expect(enUnknown.split("\n")[0], `the en first line must be verbatim "Unknown subcommand: nope": ${enUnknown.split("\n")[0]}`).toBe("Unknown subcommand: nope");
	expect(enUnknown, "the en unknown-subcommand body must be verbatim prefix + target + full help").toBe(`Unknown subcommand: nope\n\n${formatAllCommandsHelp("en")}`);
	expect(zhUnknown, "the zh unknown-subcommand body must be verbatim prefix + target + full help").toBe(`未知子命令：nope\n\n${formatAllCommandsHelp("zh")}`);
	expect(CJK.test(enUnknown), "with an en config the unknown-subcommand body must not contain CJK").toBe(false);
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
it("7B: the language chain of the three -h entries (help -h / dept -h / unknown subcommand): en has no Chinese, zh equals the 7A frozen copy", async () => {
	// Entry 1: runStewardCommand("help -h")
	for (const language of ["en", "zh"] as const) {
		const notes: string[] = [];
		await runStewardCommand("help -h", makeDeps(dir, language, notes));
		expect(notes.length, `runStewardCommand("help -h") (${language}) must return one notice`).toBe(1);
		expect(
			notes[0],
			`help -h (${language}) must equal formatSubcommandHelp("help", "${language}") verbatim`,
		).toBe(formatSubcommandHelp("help", language));
		if (language === "en") expect(CJK.test(notes[0] as string), "help -h en must not contain CJK").toBe(false);
	}

	// Entry 2: resolveCommandHelp("dept -h", lang)
	const enDept = resolveCommandHelp("dept -h", "en");
	const zhDept = resolveCommandHelp("dept -h", "zh");
	expect(enDept?.text, "dept -h en equals formatSubcommandHelp(dept, en) verbatim").toBe(formatSubcommandHelp("dept", "en"));
	expect(zhDept?.text, "dept -h zh equals formatSubcommandHelp(dept, zh) verbatim").toBe(formatSubcommandHelp("dept", "zh"));
	expect(enDept?.level, "dept -h level").toBe("info");
	expect(
		CJK.test(stripAllowedZH(enDept?.text ?? "")),
		"dept -h en may only contain --部门 and the Chinese department-name samples",
	).toBe(false);

	// Unknown subcommand: the real outlet is a help request; both prefixes are verbatim per language, and the en body has no Chinese.
	for (const raw of ["help nosuch", "-h nosuch"]) {
		expect(resolveCommandHelp(raw, "en")?.text.startsWith("Unknown subcommand: nosuch"), `${raw} en prefix`).toBe(true);
		expect(resolveCommandHelp(raw, "zh")?.text.startsWith("未知子命令：nosuch"), `${raw} zh prefix`).toBe(true);
		expect(resolveCommandHelp(raw, "en")?.text, `${raw} en body must be verbatim prefix + target + full help`).toBe(`Unknown subcommand: nosuch\n\n${formatAllCommandsHelp("en")}`);
		expect(resolveCommandHelp(raw, "zh")?.text, `${raw} zh body must be verbatim prefix + target + full help`).toBe(`未知子命令：nosuch\n\n${formatAllCommandsHelp("zh")}`);
		expect(resolveCommandHelp(raw, "en")?.level, `${raw} unknown subcommand must answer at warning level`).toBe("warning");
		expect(CJK.test(resolveCommandHelp(raw, "en")?.text ?? ""), `${raw} en body must not contain CJK`).toBe(false);
	}

	// Entry 3: runStewardCommand("nosuch") returns no receipt (an unknown first word becomes a task, not an "unknown subcommand" hint).
	for (const language of ["en", "zh"] as const) {
		const notes: string[] = [];
		await runStewardCommand("nosuch", makeDeps(dir, language, notes));
		expect(notes, `runStewardCommand("nosuch") (${language}) is not an echo path and must return no copy`).toEqual([]);
	}
});

/**
 * 7B hot-switch gate: mutating `config.language` in place on the same runtime must change the `-h` echo (guards against a build-time static language).
 */
it("7B: an in-place config.language switch en↔zh on the same runtime changes the -h echo", async () => {
	for (const from of ["en", "zh"] as const) {
		const to: Lang = from === "en" ? "zh" : "en";
		const notes: string[] = [];
		const deps = makeDeps(dir, from, notes);
		await runStewardCommand("help -h", deps);
		const before = notes.at(-1) as string;
		expect(CJK.test(before), `initial language detection for ${from}`).toBe(from === "zh");
		// Change the language in place (no runtime rebuild, nothing written to disk), mimicking the hot apply of `/steward settings`.
		(deps.runtime.config as { language: Lang }).language = to;
		notes.length = 0;
		await runStewardCommand("help -h", deps);
		const after = notes.at(-1) as string;
		expect(after, `the help body must follow the language after an in-place ${from}→${to} switch`).not.toBe(before);
		expect(after, `after switching in place to ${to} the body must equal that language's frozen copy verbatim`).toBe(formatSubcommandHelp("help", to));
		expect(
			CJK.test(stripAllowedZH(after)),
			`after switching in place to ${to} no Chinese from the other language may leak`,
		).toBe(to === "zh");
		// The unknown-subcommand prefix and the overview follow the same runtime config.
		notes.length = 0;
		await runStewardCommand("help nosuch", deps);
		expect(
			notes.at(-1)?.startsWith(to === "zh" ? "未知子命令：" : "Unknown subcommand: "),
			`after switching to ${to} the unknown-subcommand prefix must follow`,
		).toBe(true);
		notes.length = 0;
		await runStewardCommand("-h", deps);
		expect(notes.at(-1), `after switching to ${to} the overview must follow`).toBe(formatAllCommandsHelp(to));
	}
});

/**
 * A real runtime over the shared temp project with the given members hired; `pool.compact` is stubbed to a fixed result.
 * Stop/compact are CLI-only receipts, so the test drives both the backend (`StewardRuntime`) and the `/steward` echo.
 */
function makeStopCompactRuntime(members: Array<{ name: string; codename: string; role: "worker" | "manager" }>): {
	runtime: StewardRuntime;
	compacted: Array<{ name: string; instructions?: string }>;
} {
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	if (members.length > 0) hireMembers(team, paths, members.map((member) => ({ ...member, department: "" })));
	saveTeam(paths, team);
	const compacted: Array<{ name: string; instructions?: string }> = [];
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.compact = async (name, instructions) => {
		compacted.push({ name, ...(instructions ? { instructions } : {}) });
		return { tokensBefore: 12345, summary: "compacted" };
	};
	return { runtime, compacted };
}

/** Run a `/steward` command against the real runtime and return the last human-visible notice. */
async function echoWith(runtime: StewardRuntime, language: Lang, command: string): Promise<string> {
	runtime.config.language = language;
	const notes: string[] = [];
	await runStewardCommand(command, {
		runtime,
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: { cwd: dir, hasUI: true, ui: { notify: (text: string) => notes.push(text), confirm: async () => true } },
		resetAll() {},
		reviewPendingHire: async () => {},
	} as unknown as Deps);
	expect(notes.length, `${command} (${language}) must produce a visible receipt`).toBeGreaterThan(0);
	return notes[notes.length - 1] as string;
}

/**
 * Stop/compact receipt gate: the roster backend keeps `messageZh` (the verbatim pre-migration Chinese original) on refusals,
 * empty rosters and per-member result lines; the `StewardRuntime` passthrough must not drop it, and the zh `/steward` echo
 * shows the Chinese copy while the en echo stays Chinese-free.
 */
it("stop receipts: refusals, empty roster, single member and 'all' keep messageZh and reach the zh CLI echo", async () => {
	// Empty roster (no members to stop): both languages are differentiated.
	{
		const { runtime } = makeStopCompactRuntime([]);
		try {
			const empty = await runtime.stopWork("all");
			expect(empty, `empty roster stop must succeed without work: ${JSON.stringify(empty)}`).toMatchObject({
				ok: true,
				message: "no member tasks to stop",
				messageZh: "没有成员任务可停止",
			});
			expect(await echoWith(runtime, "zh", "stop all")).toBe("没有成员任务可停止");
			expect(await echoWith(runtime, "en", "stop all")).toBe("no member tasks to stop");
		} finally {
			runtime.stop();
		}
	}

	const { runtime } = makeStopCompactRuntime([{ name: "w1", codename: "Alex", role: "worker" }]);
	try {
		// Unknown member refusal: the backend `memberTarget` messageZh must survive the runtime passthrough.
		const missing = await runtime.stopWork("nobody");
		expect(missing, `unknown member stop must be refused: ${JSON.stringify(missing)}`).toMatchObject({
			ok: false,
			message: "No such member: nobody (existing: w1)",
			messageZh: "没有这个成员：nobody（现有：w1）",
		});
		expect(await echoWith(runtime, "zh", "stop nobody")).toBe("没有这个成员：nobody（现有：w1）");
		expect(CJK.test(await echoWith(runtime, "en", "stop nobody")), "the en echo must not leak Chinese").toBe(false);

		// Single member success.
		const single = await runtime.stopWork("Alex");
		expect(single, `stopping a member must succeed: ${JSON.stringify(single)}`).toMatchObject({
			ok: true,
			message: "Stopped work of Alex (cancelled 0 task(s))",
			messageZh: "已停止Alex的工作（取消 0 条任务）",
		});
		expect(await echoWith(runtime, "zh", "stop Alex")).toBe("已停止Alex的工作（取消 0 条任务）");
		expect(await echoWith(runtime, "en", "stop Alex")).toBe("Stopped work of Alex (cancelled 0 task(s))");

		// Whole-team stop reports the all-members subject in both languages.
		const all = await runtime.stopWork("all");
		expect(all, `stopping all members must succeed: ${JSON.stringify(all)}`).toMatchObject({
			ok: true,
			message: "Stopped work of all members (cancelled 0 task(s))",
			messageZh: "已停止全体成员的工作（取消 0 条任务）",
		});
	} finally {
		runtime.stop();
	}
});

/**
 * Pause/resume receipt gate: the model-facing `message` stays English (the `pause`/`resume` tools read only that), while
 * the `/steward pause|resume` CLI echoes `messageZh` under a zh config and never leaks Chinese under an en config.
 */
it("pause/resume receipts: the model-facing message stays English while the zh CLI echo shows the Chinese copy", async () => {
	// 1) Idle team: both early-exit receipts carry both languages and follow the CLI language.
	{
		const idle = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		try {
			const paused = await idle.pauseWork();
			expect(paused, `an idle team pause must keep both languages: ${JSON.stringify(paused)}`).toMatchObject({
				ok: true,
				message: "No member work is running or waiting; all members are idle, so there is nothing to pause.",
				messageZh: "当前没有运行中或等待中的成员工作，所有成员均为空闲（idle），无需暂停。",
			});
			expect(CJK.test(paused.message), "the model-facing pause message must stay English").toBe(false);
			expect(await echoWith(idle, "zh", "pause")).toBe("当前没有运行中或等待中的成员工作，所有成员均为空闲（idle），无需暂停。");
			expect(await echoWith(idle, "en", "pause")).toBe("No member work is running or waiting; all members are idle, so there is nothing to pause.");
			const resumed = await idle.resumeWork();
			expect(resumed, `an idle team resume must keep both languages: ${JSON.stringify(resumed)}`).toMatchObject({
				ok: true,
				message: "Nothing paused needs resuming.",
				messageZh: "当前没有已暂停的工作需要恢复。",
			});
			expect(await echoWith(idle, "zh", "resume")).toBe("当前没有已暂停的工作需要恢复。");
			expect(await echoWith(idle, "en", "resume")).toBe("Nothing paused needs resuming.");
		} finally {
			idle.stop();
		}
	}

	// 2) Working member: the full pause summary, the "already paused" receipt and the resume summary all follow the language.
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		runtime.tracker.hydrate();
		runtime.tracker.begin("w1");
		runtime.pool.abort = async () => {};
		runtime.pool.setContext = async () => {};
		runtime.pool.insert = async () => "";

		const paused = await runtime.pauseWork("have a meeting first");
		expect(paused, `pausing the working member must keep both languages: ${JSON.stringify(paused)}`).toMatchObject({
			ok: true,
			pausedMembers: ["w1"],
			message:
				"Paused 1 working member(s) (Alex(w1)); kept 0 in-flight task(s) and the current state (reason: have a meeting first); idle members stay idle. Call resume (or /steward resume) to continue.",
			messageZh:
				"已暂停 1 名工作成员（Alex(w1)），保留 0 条在途任务与当前状态（原因：have a meeting first）；空闲成员保持 idle。恢复时请调用 resume 或 /steward resume。",
		});
		expect(CJK.test(paused.message), "the model-facing pause summary must stay English").toBe(false);

		// The model tool reads `message` only (English); the CLI echoes `messageZh` under zh and `message` under en.
		const pauseTool = createPauseTool(() => runtime);
		const pauseToolText = toolText(await pauseTool.execute("c-pause", {}, undefined, undefined, TOOL_CTX), "pause");
		expect(pauseToolText, "the pause tool must report the English receipt to the model").toBe(
			"The team is already paused (1 working member(s) saved, 0 in-flight task(s); idle members stay idle). Call resume (or /steward resume) to continue.",
		);
		expect(await echoWith(runtime, "zh", "pause")).toBe(
			"团队已处于暂停状态（已保存 1 名工作成员、0 条在途任务；空闲成员保持 idle）。需要恢复时请调用 resume 或 /steward resume。",
		);
		expect(await echoWith(runtime, "en", "pause")).toBe(
			"The team is already paused (1 working member(s) saved, 0 in-flight task(s); idle members stay idle). Call resume (or /steward resume) to continue.",
		);

		const resumeTool = createResumeTool(() => runtime);
		const resumeToolText = toolText(await resumeTool.execute("c-resume", {}, undefined, undefined, TOOL_CTX), "resume");
		expect(resumeToolText, "the resume tool must report the English receipt to the model").toBe(
			"Work resumed: re-injected the latest state block to wake 1 previously working member(s) (Alex(w1)); idle members stay idle.",
		);
		expect(await echoWith(runtime, "zh", "resume")).toBe("当前没有已暂停的工作需要恢复。");

		// A second round driven through the CLI: pause again while w1 is working, then read the zh resume receipt.
		const pausedAgain = await runtime.pauseWork();
		expect(pausedAgain.message, `the second pause must be the full summary: ${JSON.stringify(pausedAgain)}`).toBe(
			"Paused 1 working member(s) (Alex(w1)); kept 0 in-flight task(s) and the current state; idle members stay idle. Call resume (or /steward resume) to continue.",
		);
		expect(pausedAgain.messageZh).toBe(
			"已暂停 1 名工作成员（Alex(w1)），保留 0 条在途任务与当前状态；空闲成员保持 idle。恢复时请调用 resume 或 /steward resume。",
		);
		expect(await echoWith(runtime, "zh", "resume")).toBe(
			"已恢复工作：重新注入最新状态块唤醒 1 名原工作成员（Alex(w1)）；空闲成员保持 idle。",
		);
	} finally {
		runtime.stop();
	}
});

it("compact receipts: refusal, empty roster, success, busy and failure lines keep messageZh and reach the zh CLI echo", async () => {
	{
		const { runtime } = makeStopCompactRuntime([]);
		try {
			const empty = await runtime.compactWork("all");
			expect(empty, `empty roster compact must succeed without work: ${JSON.stringify(empty)}`).toMatchObject({
				ok: true,
				message: "team is empty; no member sessions to compress",
				messageZh: "团队为空，没有可压缩的成员会话",
			});
			expect(await echoWith(runtime, "zh", "compact all")).toBe("团队为空，没有可压缩的成员会话");
			expect(await echoWith(runtime, "en", "compact all")).toBe("team is empty; no member sessions to compress");
		} finally {
			runtime.stop();
		}
	}

	const { runtime, compacted } = makeStopCompactRuntime([
		{ name: "w1", codename: "Alex", role: "worker" },
		{ name: "w2", codename: "Sam", role: "worker" },
	]);
	try {
		const missing = await runtime.compactWork("nobody");
		expect(missing, `unknown member compact must be refused: ${JSON.stringify(missing)}`).toMatchObject({
			ok: false,
			message: "No such member: nobody (existing: w1, w2)",
			messageZh: "没有这个成员：nobody（现有：w1, w2）",
		});
		expect(await echoWith(runtime, "zh", "compact nobody")).toBe("没有这个成员：nobody（现有：w1, w2）");

		// A running member is refused: the per-member line carries its zh original; the idle one still compacts.
		runtime.tracker.begin("w1", "t-busy");
		const busy = await runtime.compactWork("all");
		runtime.tracker.finish("w1", "done", false);
		expect(compacted.length === 1 && compacted[0]?.name === "w2", `only the idle member may be compacted: ${JSON.stringify(compacted)}`).toBeTruthy();
		expect(busy, `busy + idle compact must report per-member lines: ${JSON.stringify(busy)}`).toMatchObject({
			ok: false,
			message: "Alex(w1): currently running; wait for completion or run /steward stop w1 first\nSam(w2): compressed (before 12345 tok)",
			messageZh: "Alex(w1)：正在 running，请等完工或先 /steward stop w1\nSam(w2)：已压缩（压缩前 12345 tok）",
		});

		// Idle single member through the CLI: zh shows the Chinese receipt verbatim, en stays Chinese-free.
		const zh = await echoWith(runtime, "zh", "compact Alex keep only interface changes");
		expect(zh, `zh compact echo must show the Chinese receipt: ${zh}`).toBe("Alex(w1)：已压缩（压缩前 12345 tok）");
		expect(compacted.at(-1), `instructions must still be forwarded: ${JSON.stringify(compacted)}`).toMatchObject({
			name: "w1",
			instructions: "keep only interface changes",
		});
		const en = await echoWith(runtime, "en", "compact Alex");
		expect(en, `en compact echo must be the English receipt: ${en}`).toBe("Alex(w1): compressed (before 12345 tok)");
		expect(CJK.test(en), "the en compact echo must not leak Chinese").toBe(false);

		// Compaction failure keeps the per-member zh original as well.
		runtime.pool.compact = async () => {
			throw new Error("boom");
		};
		const failed = await runtime.compactWork("w1");
		expect(failed, `a failing compaction must be reported: ${JSON.stringify(failed)}`).toMatchObject({
			ok: false,
			message: "Alex(w1): compression failed (boom)",
			messageZh: "Alex(w1)：压缩失败（boom）",
		});
	} finally {
		runtime.stop();
	}
});
