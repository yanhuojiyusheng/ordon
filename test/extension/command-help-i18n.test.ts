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
	"  /steward dept       管理多级树形部门（列表、建部/子部门、调人、补任部长、解散）",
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
	"  /steward cost       打开 Token / 费用分析窗口或输出纯文本报表",
	"  /steward worktree   查看、验收合并或清理并行写任务的隔离 worktree",
	"  /steward logs       查看或清空用户级全局崩溃日志",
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
	hire: "365a3af808dd62c06dceac2e2f8c3c2ff4d5789e2d9df9b924d0ab17ad8f51f5",
	fire: "096b5f293cec6e6daa62b083318a1acbbbe64ee337f0af4c0b7e5a5601536c38",
	dept: "09374ca01b43806b128a5e2892d9d53713ff05f94043afa3a51759ac25275887",
	recall: "99187eb829f17100ff60950f6dc4f15f23f18ccb7671d47e9efd8126e96321db",
	pause: "dc713b03b22b94bba7dfaa26c6aa63b0e0f469d135fd8254b0ad3d041d935827",
	resume: "27b704e892d84afeaa1c3cb0e9bbb3b49e4cfaca20daa4e525d21ece10229ad0",
	stop: "9a24c2e352a69294b06cb4ca436101c6b68230dae54094dd3ddfa6394d91a9c4",
	compact: "6898211d8daf047a0356cc287e50cee9490c14864cbbd859a632b3b122e6574c",
	delivery: "0dc01f226811f3271ffdd4e8773f7511eb6238034e1a049312d06b7c91f93d3f",
	view: "3d449ef16db662d64d770199bc12572d650bb2cca81d6fd2885282292845d3e6",
	plan: "90b4350dad60e8cbc9b71533ae946b05fe554c17ab386827b065cd6ffc4b520d",
	cost: "a789760466508464e089c840c05bbc0df8511195d542a56b9d4d69d803b76cee",
	worktree: "6e7970cac5974a4e0c5fb9185f61cba5949386496e1e4f694575a916430991a0",
	logs: "f98c52ae1180a06951bb543b78fc13320bebdbe4daa855d422c03fac1655952a",
	team: "c790892b6b0df99c2c246eaea98176bd99cc323c1c93722eee05cbc4986605db",
	clear: "c69ed714e57e940e2e8a8a0fc6a2513922ee0339fd4617860216d017964ea022",
	wipe: "42c53a4c838ea7b44aeb5c156a19a2a459b4e79ee253a99fbc8aa231c3d8b9bb",
	reset: "c9dbbb1e47d3e1713a590071996349db037374b80bcefef8bdef13a10eaf5bf3",
	settings: "959777f10e36cc65453faf4db8b301d7accb76e7e9d1ffbce95e101c11a196a9",
	setting: "0c57f9e0a29c555aab50b101cc94369c8170ad6a4b723ecec0870244576e2557",
	help: "a32262d880ca3e4a415a6bd379b83c0ba51988a3886059bc22b76a5708c4e686",
};


/** After splitting on blank lines, the data-row count of each section (the first section is the title row and is excluded). */
const blockRows = (text: string): number[] => text.split("\n\n").slice(1).map((block) => block.split("\n").length - 1);

describe("command-help：双语帮助", () => {
	it("默认不传 lang 输出全英文，`zh` 与迁移前逐字一致", () => {
		const en = formatAllCommandsHelp();
		expect(cjk.test(en), `默认总览不得含中文：${en}`).toBe(false);
		expect(en.includes("pi-steward command overview") && en.includes("Hint: append -h / --help"), `en 总览缺框架文案：${en}`).toBe(true);
		expect(en.includes("[Session & modes]") && en.includes("[Teams & cleanup]"), `en 分组名：${en}`).toBe(true);
		// The zh overview line-by-line snapshot: the pre-migration text, not one line of which may move.
		expect(formatAllCommandsHelp("zh").split("\n"), "zh 总览必须逐行等于迁移前").toEqual(ZH_OVERVIEW_LINES);
		for (const name of SUBCOMMAND_LIST) {
			const actual = helpOf(name, "zh");
			const sha = createHash("sha256").update(actual).digest("hex");
			expect(sha, `zh 详情被改动（${name}）：\n${actual}`).toBe(ZH_GOLDEN_SHA[name]);
		}
	});

	it("每个子命令 en/zh 详情都非空；en 侧除中文别名与部门名示例外零中文", () => {
		for (const name of SUBCOMMAND_LIST) {
			const en = helpOf(name);
			const zh = helpOf(name, "zh");
			expect(en.length > 0 && zh.length > 0, `${name} 两种语言都要有详情`).toBe(true);
			expect(en.startsWith(`/steward ${name} —— `), `${name} en 标题行：${en.split("\n")[0]}`).toBe(true);
			expect(zh.startsWith(`/steward ${name} —— `), `${name} zh 标题行：${zh.split("\n")[0]}`).toBe(true);
			expect(en.includes("Usage:") && zh.includes("用法："), `${name} 用法标签`).toBe(true);
			let stripped = en;
			for (const token of ALLOWED_ZH_TOKENS) stripped = stripped.split(token).join("");
			expect(cjk.test(stripped), `${name} 的 en 详情残留中文：\n${en}`).toBe(false);
		}
		// The Chinese alias must not be deleted in the name of "all English": the `--dept` flag must stay and note its English equivalent.
		expect(helpOf("hire").includes("--部门") && helpOf("hire").includes("--dept"), "en hire 必须保留 `--部门` 并注明 `--dept`").toBe(true);
	});

	it("用法/说明/示例的行数两语言严格一致（拼接不掉行）", () => {
		for (const name of SUBCOMMAND_LIST) {
			const en = blockRows(helpOf(name));
			const zh = blockRows(helpOf(name, "zh"));
			expect(en, `${name} 各段行数必须对齐：\nen=${JSON.stringify(en)}\nzh=${JSON.stringify(zh)}`).toEqual(zh);
		}
		// The overview also only swaps the copy, never the line count.
		expect(formatAllCommandsHelp().split("\n").length, "en 总览行数应与 zh 一致").toBe(ZH_OVERVIEW_LINES.length);
	});

	it("未知子命令两种语言都返回 undefined", () => {
		expect(formatSubcommandHelp("nope"), "未知子命令 en").toBe(undefined);
		expect(formatSubcommandHelp("nope", "zh"), "未知子命令 zh").toBe(undefined);
	});

	/**
	 * 7B gate: the `-h` outlet (`resolveCommandHelp`) must equal the help text body verbatim, each language taking its own copy.
	 * This case locks the "text body <-> echo outlet" single-source relation: copy is maintained only in `formatSubcommandHelp` /
	 * `formatAllCommandsHelp`, and any regression that re-assembles or re-translates at the outlet turns red.
	 */
	it("7B：-h 出口文本与帮助文本本体逐字同源（help -h / <sub> -h / 未知子命令，两语种）", () => {
		expect(resolveCommandHelp("help -h", "en")?.text, "help -h en 取 help 详情").toBe(helpOf("help"));
		expect(resolveCommandHelp("help -h", "zh")?.text, "help -h zh 取 help 详情 zh").toBe(helpOf("help", "zh"));
		for (const name of SUBCOMMAND_LIST) {
			expect(resolveCommandHelp(`${name} -h`, "en")?.text, `${name} -h 应取该子命令 en 详情`).toBe(helpOf(name));
			expect(resolveCommandHelp(`${name} -h`, "zh")?.text, `${name} -h 应取该子命令 zh 详情`).toBe(helpOf(name, "zh"));
		}
		// -h / help without a subcommand goes to the overview and is likewise verbatim from the same source.
		expect(resolveCommandHelp("-h", "en")?.text, "裸 -h en 取总览").toBe(formatAllCommandsHelp("en"));
		expect(resolveCommandHelp("help", "zh")?.text, "裸 help zh 取总览").toBe(formatAllCommandsHelp("zh"));
		// Unknown subcommand: both prefixes are verbatim per language and the body still appends the overview (the level is always warning).
		const enUnknown = resolveCommandHelp("help nosuch", "en");
		expect(enUnknown?.text, "en 未知子命令 = 英文前缀 + 空行 + en 总览").toBe(
			`Unknown subcommand: nosuch\n\n${formatAllCommandsHelp("en")}`,
		);
		expect(enUnknown?.level, "未知子命令级别").toBe("warning");
		expect(resolveCommandHelp("-h nosuch", "en")?.text, "-h nosuch 与 help nosuch 同文").toBe(enUnknown?.text);
		expect(resolveCommandHelp("help nosuch", "zh")?.text, "zh 未知子命令 = 中文前缀 + 空行 + zh 总览").toBe(
			`未知子命令：nosuch\n\n${formatAllCommandsHelp("zh")}`,
		);
	});
});
