/**
 * Full bilingual gate for `command-help.ts`: `en` by default, `zh` preserved verbatim, both languages structurally aligned.
 *
 * Migration baseline = the untouched `command-help.ts` at department tip `9f37d3c`; the `zh` fingerprint was generated from the pre-migration
 * measured output, so any `zh` change must be intentional and update this file in the same commit.
 */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { formatAllCommandsHelp, formatSubcommandHelp, SUBCOMMAND_LIST } from "../../src/extension/command-help.js";
import { resolveCommandHelp } from "../../src/extension/steward.js";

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
	"pi-steward 专属命令总览（/steward <任务> 直接进入模式并派给 boss）",
	"",
	"[模式与会话]",
	"  /steward start      进入 steward 模式，可选同时给 boss 下达任务",
	"  /steward attach     挂上 steward 面板并保留当前任务标题",
	"  /steward exit       退出 steward 面板（后台任务继续运行）",
	"  /steward init       在当前团队生成可自定义的 boss 人设模板",
	"  /steward switch     切换当前直接对话对象（boss 或指定成员）",
	"  /steward settings   在会话窗口交互式修改 steward 配置并立即热生效（别名 setting）",
	"  /steward help       查看全部 /steward 命令总览或指定子命令帮助",
	"",
	"[团队与部门]",
	"  /steward status     查看当前团队花名册、状态与待处理雇佣审批",
	"  /steward hire       手动批量雇佣成员入册",
	"  /steward fire       暂离/解雇指定成员（30 分钟内可召回）",
	"  /steward dept       管理多级树形部门（列表、建部/子部门、调人、补任部长、整部门暂离）",
	"  /steward recall     查看待召回名单，或召回暂离成员/整部门",
	"",
	"[任务与控制]",
	"  /steward pause      暂停全部工作中的成员并保存断点（空闲成员不动）",
	"  /steward resume     恢复已暂停的成员与在途任务",
	"  /steward stop       强制停止指定成员或全员当前任务",
	"  /steward compact    手动压缩指定成员或全员的会话上下文",
	"  /steward delivery   查看或切换下级回执送达 boss 的策略",
	"",
	"[观测与隔离]",
	"  /steward view       打开终端全屏团队全景视图",
	"  /steward plan       查看 boss 与各成员的三态执行计划",
	"  /steward profile    查看或重置成员客观履历（熟悉模块、完成与返工记录）",
	"  /steward cost       打开成本与效能分析窗口或输出纯文本报表",
	"  /steward worktree   查看、验收合并或清理并行写任务的隔离 worktree",
	"  /steward logs       查看或清空用户级全局崩溃日志",
	"  /steward bg         查看运行中及近期的后台任务与实时命令输出",
	"  /steward doctor     检查跨账本状态一致性，并支持预览与安全幂等修复",
	"",
	"[多团队与清理]",
	"  /steward team       管理多个独立团队（列表、创建、切换、清空与删除，对 boss 透明）",
	"  /steward clear      清空项目临时目录 .pi/steward/tmp/（纯粹临时文件清理，不动任何团队数据）",
	"",
	"提示：任一子命令加 -h / --help 可查看详细用法与示例（如 /steward team -h、/steward worktree -h）。",
];

/** Verbatim fingerprint of `formatSubcommandHelp(name, "zh")` before the migration (department tip `9f37d3c` after `6A/6B/6C`): any change must be intentional. */
const ZH_GOLDEN_SHA: Record<string, string> = {
	start: "42c5f5e5907e7c6798729343005815d80a0d45414e34f7c3ce5e98d9aeb36710",
	attach: "b1898b2d5256ddffd7e09f969ad36ed5c4f6c7a57aac8aa6f53031821d828bd6",
	exit: "c5a1096e92857c390c3533725afa78686b954df833732c2141522f9e29bddf46",
	init: "a3a140f161a333beeaae33de821cbf18c637d10a5cb737076bf6401458c1a6cf",
	switch: "e4bf37701655cd7d1c309f146f972920fd66570994de1d79da35f647140664b2",
	status: "e91b0f1809c0ab246f6e73697c63b4db4b13824b4053b7d3359c0ab3029236c4",
	hire: "6e6826c4d7558fe10a9e6c0a7970986b22b2baba653a6f97cc396281424832e9",
	fire: "34ef2ed1549cfd106d9d073cfa05ee27d56e1befc22d2d6038f7bdc4bf428b7f",
	dept: "b93cee6e91517c086d049865dfacc03b74589182a6a4d5236ab631e3cb3b6828",
	recall: "99187eb829f17100ff60950f6dc4f15f23f18ccb7671d47e9efd8126e96321db",
	pause: "dc713b03b22b94bba7dfaa26c6aa63b0e0f469d135fd8254b0ad3d041d935827",
	resume: "27b704e892d84afeaa1c3cb0e9bbb3b49e4cfaca20daa4e525d21ece10229ad0",
	stop: "9a24c2e352a69294b06cb4ca436101c6b68230dae54094dd3ddfa6394d91a9c4",
	compact: "a9884801a998da0a1a8d7d3ce907bd43a9dc5ffa7b52feaa4033fd79922862d8",
	delivery: "0dc01f226811f3271ffdd4e8773f7511eb6238034e1a049312d06b7c91f93d3f",
	view: "7ac35074e8f24edf320fb547f697b942e18171cb90a4a4f7a44703bb7b67ddbd",
	plan: "90b4350dad60e8cbc9b71533ae946b05fe554c17ab386827b065cd6ffc4b520d",
	profile: "9061f912ea140aa02f0f28d3a29d5a88cdf998c0c696d008cc35e4272ecf6cae",
	cost: "188c7ebc2e07627ed49ccbd6515eb9e748e4fa5abbb148764c8899b81640f35c",
	worktree: "6e7970cac5974a4e0c5fb9185f61cba5949386496e1e4f694575a916430991a0",
	logs: "f98c52ae1180a06951bb543b78fc13320bebdbe4daa855d422c03fac1655952a",
	bg: "8a0ad9bde41969fc219384554edb00f42643bb1c566c423adc1af57ec8ca6871",
	doctor: "cff517f76a39add1307cf4af7ad55c59367cd9fb6e1c6a9367836f23f9872da7",
	reconcile: "069a3e8307022dcd3b5b8a04301429bacb89aa6030576546aac58508df592a7f",
	team: "666781925d7d1e32c9472b97f2d6508d3d7b1f2d6986b56f6ea334b351d16e88",
	clear: "673df4e24948cacb705824659fdcd50ec49d39a6ab4eb43781a10b8db4cbba16",
	wipe: "42c53a4c838ea7b44aeb5c156a19a2a459b4e79ee253a99fbc8aa231c3d8b9bb",
	reset: "c9dbbb1e47d3e1713a590071996349db037374b80bcefef8bdef13a10eaf5bf3",
	settings: "aed7d0e95ccf06db6b9e6cde3ca9e557fd8d57d94f279f70fcbc00901655b2d1",
	setting: "0c57f9e0a29c555aab50b101cc94369c8170ad6a4b723ecec0870244576e2557",
	help: "a32262d880ca3e4a415a6bd379b83c0ba51988a3886059bc22b76a5708c4e686",
};


/** After splitting on blank lines, the data-row count of each section (the first section is the title row and is excluded). */
const blockRows = (text: string): number[] => text.split("\n\n").slice(1).map((block) => block.split("\n").length - 1);

describe("command-help: bilingual help", () => {
	it("omitting lang outputs all-English, while `zh` matches the pre-migration copy verbatim", () => {
		const en = formatAllCommandsHelp();
		expect(cjk.test(en), `the default overview must not contain Chinese: ${en}`).toBe(false);
		expect(en.includes("pi-steward command overview") && en.includes("Hint: append -h / --help"), `the en overview is missing framework copy: ${en}`).toBe(true);
		expect(en.includes("[Session & modes]") && en.includes("[Teams & cleanup]"), `en section names: ${en}`).toBe(true);
		// The zh overview line-by-line snapshot: the pre-migration text, not one line of which may move.
		expect(formatAllCommandsHelp("zh").split("\n"), "the zh overview must equal the pre-migration lines, line by line").toEqual(ZH_OVERVIEW_LINES);
		for (const name of SUBCOMMAND_LIST) {
			const actual = helpOf(name, "zh");
			const sha = createHash("sha256").update(actual).digest("hex");
			expect(sha, `zh details changed (${name}):\n${actual}`).toBe(ZH_GOLDEN_SHA[name]);
		}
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
			expect(en.startsWith(`/steward ${name} —— `), `${name} en title line: ${en.split("\n")[0]}`).toBe(true);
			expect(zh.startsWith(`/steward ${name} —— `), `${name} zh title line: ${zh.split("\n")[0]}`).toBe(true);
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
