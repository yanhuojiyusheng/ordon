import { describe, expect, it } from "vitest";
import { ENV_HINT_BUILD, HOST_HUMAN_TEXT } from "../../src/rack/host.ts";
import { ZH_ORIGINAL } from "./host-zh-original.ts";

const CJK = /[\u4e00-\u9fff]/;

interface Case {
	/** Must map one-to-one onto `HOST_HUMAN_TEXT`'s keys, or "covered entry by entry" does not hold. */
	name: keyof typeof HOST_HUMAN_TEXT;
	run: (lang: "en" | "zh") => string;
	/** The **static** Chinese fragments in the templates: each must exist verbatim in `ZH_ORIGINAL` and appear verbatim in the zh version. */
	static: readonly string[];
	/** A complete zh sentence with parameters (the parameters are supplied by the case and take no part in the original-text comparison). */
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

describe("host.ts human-visible copy is bilingual", () => {
	it("entry-by-entry coverage: every HOST_HUMAN_TEXT key has a case, zh matches e594474 verbatim, en has zero CJK", () => {
		// 1) Entry-by-entry coverage: the case set must match the copy table's key set exactly (forgetting to test a new line goes red here).
		expect(new Set(CASES.map((entry) => entry.name))).toEqual(new Set(Object.keys(HOST_HUMAN_TEXT)));

		// 2) The second wording of the build-time reason (`node_use_amaro=false`) must also exist verbatim in the original text.
		const buildReason = HOST_HUMAN_TEXT.typeScriptEnvironmentHint(ENV_HINT_BUILD, "zh");
		expect(buildReason.includes("在编译期没有启用 TypeScript 擦除支持（node_use_amaro=false）"), `build-time reason must use the original text: ${buildReason}`).toBe(true);
		expect(ZH_ORIGINAL.includes("在编译期没有启用 TypeScript 擦除支持（node_use_amaro=false）")).toBe(true);

		for (const entry of CASES) {
			const zh = entry.run("zh");
			const en = entry.run("en");
			for (const fragment of entry.static) {
				// A static fragment must first exist verbatim in the e594474 snapshot, then appear verbatim in the zh copy: both ends hold the criterion.
				expect(ZH_ORIGINAL.includes(fragment), `fragment is not in the e594474 original snapshot (so the zh copy would be self-invented): ${fragment}`).toBe(true);
				expect(zh, `the zh version of ${entry.name} lost the original fragment: ${fragment}`).includes(fragment);
			}
			for (const rendered of entry.render) {
				expect(zh, `the zh version of ${entry.name} does not match the original wording: ${rendered}`).toContain(rendered);
			}
			expect(CJK.test(en), `the en version of ${entry.name} must not contain Chinese: ${en}`).toBe(false);
			expect(zh, `the zh and en versions of ${entry.name} must really differ`).not.toBe(en);
		}

		// 3) The default language is en (with nothing configured the host shows English, not Chinese).
		expect(CJK.test(HOST_HUMAN_TEXT.cannotStart("w1", "boom"))).toBe(false);
		expect(HOST_HUMAN_TEXT.typeScriptEnvironmentHint(undefined)).toBe(HOST_HUMAN_TEXT.typeScriptEnvironmentHint(undefined, "en"));
	});
});
