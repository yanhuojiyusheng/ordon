import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ENV_HINT_BUILD, HOST_HUMAN_TEXT } from "../../src/rack/host.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CJK = /[\u4e00-\u9fff]/;

/** 迁移前的原文：`host.ts` 人类可见中文的唯一真源（zh 必须逐字取它）。 */
const ORIGINAL = execFileSync("git", ["show", "e594474:src/rack/host.ts"], {
	cwd: ROOT,
	encoding: "utf8",
	maxBuffer: 8 * 1024 * 1024,
});

interface Case {
	/** 必须与 `HOST_HUMAN_TEXT` 的键一一对应，否则「逐条覆盖」不成立。 */
	name: keyof typeof HOST_HUMAN_TEXT;
	run: (lang: "en" | "zh") => string;
	/** 模板里的**静态**中文片段：既要在 `ORIGINAL` 里逐字存在，也要逐字出现在 zh 版里。 */
	static: readonly string[];
	/** 含参数的完整 zh 句式（参数由用例给定，不参与原文比对）。 */
	render: readonly string[];
}

const CASES: readonly Case[] = [
	{
		name: "typeScriptEnvironmentHint",
		run: (lang) => HOST_HUMAN_TEXT.typeScriptEnvironmentHint(undefined, lang),
		static: [
			"在编译期没有启用 TypeScript 擦除支持",
			"，无法直接运行 rack 源码；请改用官方 Node.js ≥22.19.0 / 24.x（或发行版的完整构建），或改用 tsc 编译后的 rack.js 运行",
		],
		render: [],
	},
	{
		name: "cannotStart",
		run: (lang) => HOST_HUMAN_TEXT.cannotStart("w1", "boom", lang),
		static: ["无法启动："],
		render: ["rack w1 无法启动：boom"],
	},
	{
		name: "crashLogNote",
		run: (lang) => HOST_HUMAN_TEXT.crashLogNote("rack w1 exited", "/tmp/crash.log", lang),
		static: ["（崩溃日志："],
		render: ["rack w1 exited（崩溃日志：/tmp/crash.log）"],
	},
	{
		name: "crashLogSuffix",
		run: (lang) => HOST_HUMAN_TEXT.crashLogSuffix("/tmp/crash.log", lang),
		static: ["（崩溃日志："],
		render: ["（崩溃日志：/tmp/crash.log）"],
	},
	{
		name: "cwdNote",
		run: (lang) => HOST_HUMAN_TEXT.cwdNote("/tmp/wt", lang),
		static: ["（cwd: "],
		render: ["（cwd: /tmp/wt）"],
	},
	{
		name: "respawnExhausted",
		run: (lang) => HOST_HUMAN_TEXT.respawnExhausted("w1", 3, "NEED_TYPESCRIPT", lang),
		static: ["次重拉失败，不再自动重试", "（"],
		render: ["rack w1: 连续 3 次重拉失败，不再自动重试（NEED_TYPESCRIPT）"],
	},
	{
		name: "protocolFrameCorrupt",
		run: (lang) => HOST_HUMAN_TEXT.protocolFrameCorrupt("w1", "Unexpected token", lang),
		static: ["收到无法解析的协议帧（"],
		render: ["rack w1 收到无法解析的协议帧（Unexpected token）"],
	},
	{
		name: "exitUnconfirmed",
		run: (lang) => HOST_HUMAN_TEXT.exitUnconfirmed("w1", lang),
		static: ["未确认退出"],
		render: ["rack w1 未确认退出"],
	},
	{
		name: "staleDirReleaseFailed",
		run: (lang) => HOST_HUMAN_TEXT.staleDirReleaseFailed("w1", "/tmp/wt", "EPERM", lang),
		static: ["的隔离目录 ", " 不可用，但旧会话释放失败："],
		render: ["成员 w1 的隔离目录 /tmp/wt 不可用，但旧会话释放失败：EPERM"],
	},
	{
		name: "staleDirWhy",
		run: (lang) =>
			`${HOST_HUMAN_TEXT.staleDirWhy(true, lang)}|${HOST_HUMAN_TEXT.staleDirWhy(false, lang)}`,
		static: ["存在但 git worktree 元数据已失效", "已不存在"],
		render: [],
	},
	{
		name: "staleDirRefusal",
		run: (lang) => HOST_HUMAN_TEXT.staleDirRefusal("w1", "/tmp/wt", "why", "/root", lang),
		static: ["：拒绝回落到项目主目录 ", " 启动会话（避免误写根主分支），请重建 worktree 后重新 setMemberDir 再派活"],
		render: [
			"成员 w1 的隔离目录 /tmp/wt why：拒绝回落到项目主目录 /root 启动会话（避免误写根主分支），请重建 worktree 后重新 setMemberDir 再派活",
		],
	},
	{
		name: "taskStopped",
		run: (lang) => HOST_HUMAN_TEXT.taskStopped("w1", lang),
		static: ["的任务已停止"],
		render: ["w1 的任务已停止"],
	},
];

describe("host.ts 人类可见文案双语", () => {
	it("逐条覆盖：每个 HOST_HUMAN_TEXT 键都有用例，zh 逐字取 e594474 原文，en 零 CJK", () => {
		// 1) 逐条覆盖：用例集合必须与文案表键集合完全一致（新增文案忘了测会在这里红）。
		expect(new Set(CASES.map((entry) => entry.name))).toEqual(new Set(Object.keys(HOST_HUMAN_TEXT)));

		// 2) 构建期原因的第二种说法（`node_use_amaro=false`）也必须在原文里逐字存在。
		const buildReason = HOST_HUMAN_TEXT.typeScriptEnvironmentHint(ENV_HINT_BUILD, "zh");
		expect(buildReason.includes("在编译期没有启用 TypeScript 擦除支持（node_use_amaro=false）"), `构建期原因须取原文：${buildReason}`).toBe(true);
		expect(ORIGINAL.includes("在编译期没有启用 TypeScript 擦除支持（node_use_amaro=false）")).toBe(true);

		for (const entry of CASES) {
			const zh = entry.run("zh");
			const en = entry.run("en");
			for (const fragment of entry.static) {
				// 静态片段先要在 e594474 原文里逐字存在，再逐字出现在 zh 版文案里：两头都咬住口径。
				expect(ORIGINAL.includes(fragment), `片段不在 e594474 原文里（说明 zh 是自创的）：${fragment}`).toBe(true);
				expect(zh, `${entry.name} 的 zh 版丢了原文片段：${fragment}`).includes(fragment);
			}
			for (const rendered of entry.render) {
				expect(zh, `${entry.name} 的 zh 版与原文口气不一致：${rendered}`).toContain(rendered);
			}
			expect(CJK.test(en), `${entry.name} 的 en 版不得含中文：${en}`).toBe(false);
			expect(zh, `${entry.name} 的 zh/en 两版必须真的不同`).not.toBe(en);
		}

		// 3) 缺省语种按 en（未配置语言时宿主看到的是英文，不是中文）。
		expect(CJK.test(HOST_HUMAN_TEXT.cannotStart("w1", "boom"))).toBe(false);
		expect(HOST_HUMAN_TEXT.typeScriptEnvironmentHint(undefined)).toBe(HOST_HUMAN_TEXT.typeScriptEnvironmentHint(undefined, "en"));
	});
});
