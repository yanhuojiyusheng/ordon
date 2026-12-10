import { expect, it } from "vitest";
import type { StewardLanguage } from "../../src/i18n/index.js";
import { runStewardCommand } from "../../src/index.js";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeCmdDeps, type CommandDeps } from "./helpers/make-command-deps.js";

/**
 * Language hot-switch gate: run the same `/steward` subcommand on one runtime (whose `config` object
 * has `language` mutated in place, no rebuild, no reload); the echo must follow the language change,
 * proving the command layer reads config every frame instead of caching it at startup.
 *
 * zh-side assertions always compare verbatim against the Chinese literals from before the migration
 * (before the switch was introduced); en-side assertions must contain no Chinese other than real data.
 */
const CJK = /[\u4e00-\u9fff]/;

/** Add the minimal methods the dept / worktree listings need to the makeCmdDeps double (without touching the shared fixture). */
function withDeptAndWorktrees(deps: CommandDeps): CommandDeps {
	const rt = deps.runtime as unknown as Record<string, unknown>;
	rt.departmentLines = () => [
		{ name: "platform", depth: 2, parent: "engineering", manager: "w1", members: ["w1", "w2"], vacancy: false },
		{ name: "solo", depth: 1, parent: undefined, manager: "w2", members: [], vacancy: false },
	];
	rt.directMembers = () => ["w3"];
	rt.codenameOf = (name: string) => name;
	rt.worktreeList = () => [{ taskId: "t-1", branch: "b/u", base: "main", path: "/tmp/wt" }];
	return deps;
}

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "steward-lang-hot-"));
	mkdirSync(join(dir, ".pi/steward/teams/default"), { recursive: true });
	const { deps, calls } = makeCmdDeps(dir);
	withDeptAndWorktrees(deps);
	const setLang = (lang: StewardLanguage) => {
		(deps.runtime.config as { language?: StewardLanguage }).language = lang;
	};
	const run = async (cmd: string): Promise<string> => {
		calls.notify.length = 0;
		await runStewardCommand(cmd, deps);
		return calls.notify.join("\n");
	};
	return { dir, deps, run, setLang, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

it("hot switch: the settings summary follows config.language immediately (en→zh→en round trip is verbatim)", async () => {
	const { run, setLang, cleanup } = fixture();
	setLang("en");
	const en = await run("settings list");
	expect(en, "en header").toContain("Steward Active Settings (default write target:");
	expect(CJK.test(en), `the en summary must not keep Chinese: ${en}`).toBe(false);

	// Mutate the language in place: no runtime rebuild, no config reload.
	setLang("zh");
	const zh = await run("settings list");
	expect(zh, "the zh header is verbatim identical to the pre-migration copy").toContain("Steward 当前生效配置（默认写入：");
	expect(zh, "zh value verbatim: no cap").toContain("不限");
	expect(zh, "zh value verbatim: inheritance note").toContain("全部默认继承");
	expect(zh, "zh quick-edit hint verbatim").toContain("快捷修改：/steward settings set <key> <value>");
	expect(zh, "after the hot switch the zh echo must differ from en").not.toBe(en);
	expect(zh.split("\n").length, "both languages must have the same line count (copy swapped, nothing dropped)").toBe(en.split("\n").length);

	// Switch back to en in reverse: the same runtime returns to a verbatim-identical en echo.
	setLang("en");
	expect(await run("settings list"), "the zh→en round trip must return the same en echo").toBe(en);
	cleanup();
});

it("hot switch: the dept listing echoes differently in en/zh for the same command, with zh verbatim", async () => {
	const { run, setLang, cleanup } = fixture();
	setLang("en");
	const en = await run("dept");
	expect(en, "en department row").toContain('"platform" (under engineering)· manager w1 · w1, w2');
	expect(en, "en boss-direct row").toContain("Boss direct · w3(w3)");
	expect(en, "en empty-department placeholder").toContain('"solo"· manager w2 · (no members)');
	expect(CJK.test(en), `the en department listing must not keep Chinese: ${en}`).toBe(false);

	setLang("zh");
	const zh = await run("dept");
	expect(zh, "zh department row verbatim").toContain("「platform」（隶属 engineering）· 部长 w1 · w1、w2");
	expect(zh, "zh boss-direct row verbatim").toContain("boss 直属 · w3");
	expect(zh, "zh empty-department placeholder").toContain("（无成员）");
	expect(zh, "after the hot switch the zh echo must differ from en").not.toBe(en);

	setLang("en");
	expect(await run("dept"), "the zh→en round trip is verbatim identical").toBe(en);
	cleanup();
});

it("hot switch: the team and worktree listing hint lines follow the language", async () => {
	const { run, setLang, cleanup } = fixture();
	setLang("en");
	const teamEn = await run("team list");
	expect(teamEn, "en team hint line").toContain("Tip: /steward team create <name>");
	expect(CJK.test(teamEn), `the en team listing must not keep Chinese: ${teamEn}`).toBe(false);

	setLang("zh");
	const teamZh = await run("team list");
	expect(teamZh, "zh team hint line verbatim").toContain("提示：/steward team create <名称>");
	expect(teamZh, "zh member-count unit verbatim").toContain("0 人");
	expect(teamZh).not.toBe(teamEn);

	setLang("en");
	const wtEn = await run("worktree list");
	expect(wtEn, "en worktree count line").toContain("1 isolated worktree(s):");
	expect(wtEn, "en worktree hint line").toContain("Tip: handle one with /steward worktree show|merge|drop <taskId>");
	expect(CJK.test(wtEn), `the en worktree listing must not keep Chinese: ${wtEn}`).toBe(false);

	setLang("zh");
	const wtZh = await run("worktree list");
	expect(wtZh, "zh worktree count line verbatim").toContain("共 1 个隔离目录：");
	expect(wtZh, "zh worktree hint line verbatim").toContain("提示：单条处理用 /steward worktree show|merge|drop <taskId>");
	expect(wtZh).not.toBe(wtEn);

	setLang("en");
	expect(await run("worktree list"), "the zh→en round trip is verbatim identical").toBe(wtEn);
	cleanup();
});
