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

it("热切换：settings 摘要随 config.language 即时改变（en→zh→en 往返逐字）", async () => {
	const { run, setLang, cleanup } = fixture();
	setLang("en");
	const en = await run("settings list");
	expect(en, "en 表头").toContain("Steward Active Settings (default write target:");
	expect(CJK.test(en), `en 摘要不得残留中文：${en}`).toBe(false);

	// Mutate the language in place: no runtime rebuild, no config reload.
	setLang("zh");
	const zh = await run("settings list");
	expect(zh, "zh 表头逐字与迁移前一致").toContain("Steward 当前生效配置（默认写入：");
	expect(zh, "zh 取值逐字：无上限").toContain("不限");
	expect(zh, "zh 取值逐字：继承说明").toContain("全部默认继承");
	expect(zh, "zh 快捷修改提示逐字").toContain("快捷修改：/steward settings set <key> <value>");
	expect(zh, "热切换后 zh 回显必须与 en 不同").not.toBe(en);
	expect(zh.split("\n").length, "两语言行数应一致（只换文案不掉行）").toBe(en.split("\n").length);

	// Switch back to en in reverse: the same runtime returns to a verbatim-identical en echo.
	setLang("en");
	expect(await run("settings list"), "zh→en 往返应回到同一份 en 回显").toBe(en);
	cleanup();
});

it("热切换：dept 列表同一条命令 en/zh 回显不同且 zh 逐字", async () => {
	const { run, setLang, cleanup } = fixture();
	setLang("en");
	const en = await run("dept");
	expect(en, "en 部门行").toContain('"platform" (under engineering)· manager w1 · w1, w2');
	expect(en, "en boss 直属行").toContain("Boss direct · w3(w3)");
	expect(en, "en 无成员占位").toContain('"solo"· manager w2 · (no members)');
	expect(CJK.test(en), `en 部门列表不得残留中文：${en}`).toBe(false);

	setLang("zh");
	const zh = await run("dept");
	expect(zh, "zh 部门行逐字").toContain("「platform」（隶属 engineering）· 部长 w1 · w1、w2");
	expect(zh, "zh boss 直属行逐字").toContain("boss 直属 · w3");
	expect(zh, "zh 无成员占位").toContain("（无成员）");
	expect(zh, "热切换后 zh 回显必须与 en 不同").not.toBe(en);

	setLang("en");
	expect(await run("dept"), "zh→en 往返逐字一致").toBe(en);
	cleanup();
});

it("热切换：team 列表与 worktree 列表提示行随语言切换", async () => {
	const { run, setLang, cleanup } = fixture();
	setLang("en");
	const teamEn = await run("team list");
	expect(teamEn, "en team 提示行").toContain("Tip: /steward team create <name>");
	expect(CJK.test(teamEn), `en team 列表不得残留中文：${teamEn}`).toBe(false);

	setLang("zh");
	const teamZh = await run("team list");
	expect(teamZh, "zh team 提示行逐字").toContain("提示：/steward team create <名称>");
	expect(teamZh, "zh 人数单位逐字").toContain("0 人");
	expect(teamZh).not.toBe(teamEn);

	setLang("en");
	const wtEn = await run("worktree list");
	expect(wtEn, "en worktree 计数行").toContain("1 isolated worktree(s):");
	expect(wtEn, "en worktree 提示行").toContain("Tip: handle one with /steward worktree show|merge|drop <taskId>");
	expect(CJK.test(wtEn), `en worktree 列表不得残留中文：${wtEn}`).toBe(false);

	setLang("zh");
	const wtZh = await run("worktree list");
	expect(wtZh, "zh worktree 计数行逐字").toContain("共 1 个隔离目录：");
	expect(wtZh, "zh worktree 提示行逐字").toContain("提示：单条处理用 /steward worktree show|merge|drop <taskId>");
	expect(wtZh).not.toBe(wtEn);

	setLang("en");
	expect(await run("worktree list"), "zh→en 往返逐字一致").toBe(wtEn);
	cleanup();
});
