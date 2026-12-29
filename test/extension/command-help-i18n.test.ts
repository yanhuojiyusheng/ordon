/**
 * Full bilingual gate for `command-help.ts`: `en` by default, `zh` preserved verbatim, both languages structurally aligned.
 *
 * Migration baseline = the untouched `command-help.ts` at department tip `9f37d3c`; the `zh` fingerprint was generated from the pre-migration
 * measured output, so any `zh` change must be intentional and update this file in the same commit.
 */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { formatAllCommandsHelp, formatSubcommandHelp, SUBCOMMAND_LIST } from "../../src/extension/command-help.js";
import { resolveCommandHelp } from "../../src/extension/ordon.js";

/** Take the help text of one subcommand (defaults to `en` when lang is omitted). */
const helpOf = (name: string, lang?: "en" | "zh"): string => formatSubcommandHelp(name, lang) ?? "";
const cjk = /[\u4e00-\u9fff]/;
/**
 * Chinese tokens allowed on the `en` side:
 * - Chinese aliases such as `--dept` (the task requires spelling the alias out even in English, together with its English equivalent);
 * - department-name samples still use Chinese function names: the "department-name samples are all function names" gate in
 *   `scripts/check-docs.mjs` requires the samples after `--dept` / `dept new|move|lead|suspend` to contain Chinese and no technical nouns,
 *   so this file follows the gate.
 */
const ALLOWED_ZH_TOKENS: readonly string[] = ["--部门", "AI 平台部", "研发部", "平台组"];

const ZH_OVERVIEW_LINES: readonly string[] = [
	"ordon 专属命令总览（/ordon <任务> 直接进入模式并派给 boss）",
	"",
	"[模式与会话]",
	"  /ordon start      进入 ordon 模式，可选同时给 boss 下达任务",
	"  /ordon attach     挂上 ordon 面板并保留当前任务标题",
	"  /ordon exit       退出 ordon 面板（后台任务继续运行）",
	"  /ordon init       在当前团队生成可自定义的 boss 人设模板",
	"  /ordon switch     切换当前直接对话对象（boss 或指定成员）",
	"  /ordon settings   在会话窗口交互式修改 ordon 配置并立即热生效（别名 setting）",
	"  /ordon help       查看全部 /ordon 命令总览或指定子命令帮助",
	"",
	"[团队与部门]",
	"  /ordon status     查看当前团队花名册、状态与待处理雇佣审批",
	"  /ordon hire       手动批量雇佣成员入册",
	"  /ordon fire       暂离/解雇指定成员（30 分钟内可召回）",
	"  /ordon dept       管理多级树形部门（列表、建部/子部门、调人、补任部长、整部门暂离）",
	"  /ordon recall     查看待召回名单，或召回暂离成员/整部门",
	"",
	"[任务与控制]",
	"  /ordon pause      暂停全部工作中的成员并保存断点（空闲成员不动）",
	"  /ordon resume     恢复已暂停的成员与在途任务",
	"  /ordon stop       强制停止指定成员或全员当前任务",
	"  /ordon compact    手动压缩指定成员或全员的会话上下文",
	"  /ordon delivery   查看或切换下级回执送达 boss 的策略",
	"",
	"[观测与隔离]",
	"  /ordon view       打开终端全屏团队全景视图",
	"  /ordon plan       查看 boss 与各成员的三态执行计划",
	"  /ordon profile    查看或重置成员客观履历（熟悉模块、完成与返工记录）",
	"  /ordon cost       打开成本与效能分析窗口或输出纯文本报表",
	"  /ordon worktree   查看、验收合并或清理并行写任务的隔离 worktree",
	"  /ordon logs       查看或清空用户级全局崩溃日志",
	"  /ordon bg         查看运行中及近期的后台任务与实时命令输出",
	"  /ordon doctor     检查本地环境就绪状态与跨账本状态一致性（支持预览与安全幂等修复）",
	"",
	"[多团队与清理]",
	"  /ordon team       管理多个独立团队（列表、创建、切换、清空与删除，对 boss 透明）",
	"  /ordon clear      清空项目临时目录 .pi/ordon/tmp/（仍使用 legacy 项目状态目录的项目也清理 .ordon/tmp/；纯粹临时文件清理，不动任何团队数据）",
	"",
	"提示：任一子命令加 -h / --help 可查看详细用法与示例（如 /ordon team -h、/ordon worktree -h）。",
];

/** Verbatim fingerprint of `formatSubcommandHelp(name, "zh")` before the migration (department tip `9f37d3c` after `6A/6B/6C`): any change must be intentional. */
const ZH_GOLDEN_SHA: Record<string, string> = {
	start: "2b1f4a0acb9db9eae35895454c3d8c3e612786d6a42ba507c6cc04ea8ad46539",
	attach: "9b6709bb8daec38d931221ef73a6e285ac476653bc914ca336adc2bbf82a8d0c",
	exit: "acf1dd2dfab63166ff18f4b4a09a9b59ec664a617b684fa2d52a7e91b58a5951",
	init: "875368548cc4dc9c21a97433faa953bbb483e2f4ee09ad44b3a963138a9c66c3",
	switch: "35e90866e8030770b9105835d87149cf32cae09f8737e0559645ceb1278c76d4",
	status: "e4b70af6290dfb20f319628b5c5732dfa07329fd533b87c74f4155e7d0726a27",
	hire: "af93b947e7c455a07a4713f73535b68fd1ae4fbbdcf70828d25f8a56c8a9f557",
	fire: "492013d8dc9140ab03d676eb7f1d6d331cc959b9ee490367d221eb1671cb1b60",
	dept: "cd37de07813c69cc463db65246cb34e38324b14be84d75d06333b94b2faf7bc9",
	recall: "6ac8f3ea393c2d4423a8ebc1ae54374a093c08b0b62a374f947ecc5887705cce",
	pause: "49318e0df067214fa75d3cd86db7d1995e02bf0955ae2e6fbaa0e00542975a3b",
	resume: "53c07cb06489062ab5d77fd237c55970e358527d57081848f501b72a45057b3c",
	stop: "0261b244e04a8d864c17dc66fc04513d2cb68e7a075d463e53ad1b98c9990636",
	compact: "e5e5a648dfaec9933b828db9fa91165a038f009d2285415613174f8567e35f35",
	delivery: "bf98146af20f9fc318838eab77cdf2c3295c2c3f8f08614a5a53c5a756ef1c14",
	view: "e59dac2f00b9bd93e5b312a192c944f49896c8d24191617bc6d6b54e88ffd319",
	plan: "e5bd4c1af7653e2dcc5b1091990c853a837093d457f245a4b2ca0dcf716ad806",
	profile: "b517e1e18ff3e56725b75bb17b4d2c73f48ad6490039bb38f802a6ef0c0639d6",
	cost: "1607e71484bc256dd4f2f77c76b94e3f07de6be37ddd0ad7eae3eee543b547ca",
	worktree: "d0b335b5af3914eb7d8c52d8c51e6bd09ee58316eaa5630f3082f567ddf32df4",
	logs: "24b2ac91f4ed0aac7d8a50dbcb638acd397954a9f904fe85e216bbd19fde617e",
	bg: "8fdb2cf284e2eea81cbe75fff2960638cf1d49d7eb4273ce51cfe3a265270c29",
	doctor: "05748477649f664ba86c15303a42bff6dbbbc512922e080595b7037078eaaf32",
	reconcile: "12e459852180be07185e4f4005bcf9b0e17a71a9821e50650a7eee6adf202958",
	team: "1934715b3a80dfa23396effa65d247eb42f672d5934274e106e175958318c95b",
	clear: "44ab4ebe9cc1987d9a368e481a3e952fb557e9f5ed6785c56d816e53cfde302c",
	wipe: "a9aa01c4314d47495d9457d839538f84985fcf840707a244491842f86a133e4b",
	reset: "5f80859343cae30ac3e3b19bd7bea4dc38f1532bb8bdd7c642073049d3391dec",
	settings: "138d2d2424b2553c9ea27ba634f3acca09978328e6567ce87d4f117e2a3f3a6f",
	setting: "e9d6d584e0d05193e517f742a6a888e7df7b38053fbb4cce6c002ab513411c0b",
	help: "e83af0ed22f42fdb4b1f3d92e289735e10b38a86091d2a2e2eeb12cab2dfb90c",
};


/** After splitting on blank lines, the data-row count of each section (the first section is the title row and is excluded). */
const blockRows = (text: string): number[] => text.split("\n\n").slice(1).map((block) => block.split("\n").length - 1);

describe("command-help: bilingual help", () => {
	it("omitting lang outputs all-English, while `zh` matches the pre-migration copy verbatim", () => {
		const en = formatAllCommandsHelp();
		expect(cjk.test(en), `the default overview must not contain Chinese: ${en}`).toBe(false);
		expect(en.includes("ordon command overview") && en.includes("Hint: append -h / --help"), `the en overview is missing framework copy: ${en}`).toBe(true);
		expect(en.includes("[Session & modes]") && en.includes("[Teams & cleanup]"), `en section names: ${en}`).toBe(true);
		// The zh overview line-by-line snapshot: the pre-migration text, not one line of which may move.
		expect(formatAllCommandsHelp("zh").split("\n"), "the zh overview must equal the pre-migration lines, line by line").toEqual(ZH_OVERVIEW_LINES);
		for (const name of SUBCOMMAND_LIST) {
			const actual = helpOf(name, "zh");
			const sha = createHash("sha256").update(actual).digest("hex");
			expect(sha, `zh details changed (${name}):\n${actual}`).toBe(ZH_GOLDEN_SHA[name]);
		}
	});

	it("clear help documents legacy .ordon/tmp cleanup without widening the new-project scope", () => {
		const en = helpOf("clear");
		const zh = helpOf("clear", "zh");
		expect(en, "en clear help must mention legacy .ordon/tmp cleanup").toContain("legacy projects also clear .ordon/tmp/");
		expect(en, "en clear help must state new-state projects never touch the old state directory").toContain("projects using the new state layout never touch the old state directory");
		expect(zh, "zh clear help must mention legacy .ordon/tmp cleanup").toContain("仍使用 legacy 项目状态目录的项目也清理 .ordon/tmp/");
		expect(zh, "zh clear help must state new-state projects never touch the old state directory").toContain("已使用新版状态目录的项目不会触碰旧状态目录");
		expect(en + zh, "clear help must not claim legacy cleanup goes beyond .ordon/tmp and .pi/ordon/tmp").not.toContain(".ordon/sandbox-cache");
	});

	it("profile help points at get_wf rather than the removed get_task in both languages", () => {
		for (const lang of ["en", "zh"] as const) {
			const text = helpOf("profile", lang);
			expect(text.includes('get_wf({ section: "profiles" })'), `${lang} profile help must point at get_wf: ${text}`).toBeTruthy();
			expect(!text.includes("get_task"), `${lang} profile help must not mention get_task: ${text}`).toBeTruthy();
		}
	});

	it("every subcommand has non-empty en/zh details; the en side has no Chinese beyond the alias and department-name samples", () => {
		for (const name of SUBCOMMAND_LIST) {
			const en = helpOf(name);
			const zh = helpOf(name, "zh");
			expect(en.length > 0 && zh.length > 0, `${name} must have details in both languages`).toBe(true);
			expect(en.startsWith(`/ordon ${name} —— `), `${name} en title line: ${en.split("\n")[0]}`).toBe(true);
			expect(zh.startsWith(`/ordon ${name} —— `), `${name} zh title line: ${zh.split("\n")[0]}`).toBe(true);
			expect(en.includes("Usage:") && zh.includes("用法："), `${name} usage label`).toBe(true);
			let stripped = en;
			for (const token of ALLOWED_ZH_TOKENS) stripped = stripped.split(token).join("");
			expect(cjk.test(stripped), `${name} en details still contain Chinese:\n${en}`).toBe(false);
		}
		// The Chinese alias must not be deleted in the name of "all English": the `--dept` flag must stay and note its English equivalent.
		expect(helpOf("hire").includes("--部门") && helpOf("hire").includes("--dept"), "en hire must keep `--部门` and mention `--dept`").toBe(true);
	});

	it("usage/description/examples line counts are strictly equal across languages (nothing dropped when joining)", () => {
		for (const name of SUBCOMMAND_LIST) {
			const en = blockRows(helpOf(name));
			const zh = blockRows(helpOf(name, "zh"));
			expect(en, `${name} section line counts must align:\nen=${JSON.stringify(en)}\nzh=${JSON.stringify(zh)}`).toEqual(zh);
		}
		// The overview also only swaps the copy, never the line count.
		expect(formatAllCommandsHelp().split("\n").length, "the en overview line count must match zh").toBe(ZH_OVERVIEW_LINES.length);
	});

	it("an unknown subcommand returns undefined in both languages", () => {
		expect(formatSubcommandHelp("nope"), "unknown subcommand en").toBe(undefined);
		expect(formatSubcommandHelp("nope", "zh"), "unknown subcommand zh").toBe(undefined);
	});

	it("view help documents the five-tab panel including the workflows tab", () => {
		const en = resolveCommandHelp("help view", "en")?.text ?? "";
		const zh = resolveCommandHelp("help view", "zh")?.text ?? "";
		expect(en, "en view help must describe five tabs").toContain("five-tab");
		expect(en, "en view help must list the 5th workflows tab").toContain("5 workflows");
		expect(en, "en view help must not still claim four tabs").not.toMatch(/four-tab/i);
		expect(zh, "zh view help must describe five tabs").toContain("五页签");
		expect(zh, "zh view help must list the 5th workflows tab").toContain("5 工作流");
		expect(zh, "zh view help must not still claim four tabs").not.toContain("四页签");
	});

	it("team help documents the self-contained configSnapshot isolation instead of claiming new teams keep merging project/global", () => {
		const en = helpOf("team");
		const zh = helpOf("team", "zh");
		expect(en, "en team help must name configSnapshot").toContain("configSnapshot");
		expect(en, "en team help must state snapshot teams stay isolated from later project/global edits").toContain("stays isolated from later project/global edits");
		expect(en, "en team help must keep the hand-written three-layer merge note").toContain("hand-written team configs keep the incremental three-layer merge");
		expect(en, "en team help must not claim reads always merge the three layers").not.toContain("always merge");
		expect(zh, "zh team help must name configSnapshot").toContain("configSnapshot");
		expect(zh, "zh team help must state snapshot teams stay isolated").toContain("不受后续项目/全局配置改动影响");
		expect(zh, "zh team help must keep the hand-written three-layer merge note").toContain("手写或无该标记的团队配置仍按原三层继承增量合并");
		expect(zh, "zh team help must not claim reads always merge").not.toContain("始终");
	});

	/**
	 * 7B gate: the `-h` outlet (`resolveCommandHelp`) must equal the help text body verbatim, each language taking its own copy.
	 * This case locks the "text body <-> echo outlet" single-source relation: copy is maintained only in `formatSubcommandHelp` /
	 * `formatAllCommandsHelp`, and any regression that re-assembles or re-translates at the outlet turns red.
	 */
	it("7B: the -h outlet text is verbatim identical to the help body (help -h / <sub> -h / unknown subcommand, both languages)", () => {
		expect(resolveCommandHelp("help -h", "en")?.text, "help -h en takes the help details").toBe(helpOf("help"));
		expect(resolveCommandHelp("help -h", "zh")?.text, "help -h zh takes the zh help details").toBe(helpOf("help", "zh"));
		for (const name of SUBCOMMAND_LIST) {
			expect(resolveCommandHelp(`${name} -h`, "en")?.text, `${name} -h must take that subcommand's en details`).toBe(helpOf(name));
			expect(resolveCommandHelp(`${name} -h`, "zh")?.text, `${name} -h must take that subcommand's zh details`).toBe(helpOf(name, "zh"));
		}
		// -h / help without a subcommand goes to the overview and is likewise verbatim from the same source.
		expect(resolveCommandHelp("-h", "en")?.text, "bare -h en takes the overview").toBe(formatAllCommandsHelp("en"));
		expect(resolveCommandHelp("help", "zh")?.text, "bare help zh takes the overview").toBe(formatAllCommandsHelp("zh"));
		// Unknown subcommand: both prefixes are verbatim per language and the body still appends the overview (the level is always warning).
		const enUnknown = resolveCommandHelp("help nosuch", "en");
		expect(enUnknown?.text, "en unknown subcommand = English prefix + blank line + en overview").toBe(
			`Unknown subcommand: nosuch\n\n${formatAllCommandsHelp("en")}`,
		);
		expect(enUnknown?.level, "unknown subcommand level").toBe("warning");
		expect(resolveCommandHelp("-h nosuch", "en")?.text, "-h nosuch and help nosuch produce the same text").toBe(enUnknown?.text);
		expect(resolveCommandHelp("help nosuch", "zh")?.text, "zh unknown subcommand = Chinese prefix + blank line + zh overview").toBe(
			`未知子命令：nosuch\n\n${formatAllCommandsHelp("zh")}`,
		);
	});
});
