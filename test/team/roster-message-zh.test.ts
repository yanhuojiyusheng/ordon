import { expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import * as runtimeModule from "../../src/workflow/runtime.ts";
import { stripMessageZh } from "../../src/workflow/message-zh.ts";

/** Receipt = English only (may embed data such as Chinese person/department names) plus messageZh, the verbatim Chinese original. */
function expectBilingual(
	result: { message: string; messageZh?: string },
	enPrefix: string,
	zhPrefix: string,
): void {
	expect(result.message.startsWith(enPrefix), `英文回执应以 ${JSON.stringify(enPrefix)} 开头：${result.message}`).toBe(true);
	expect(/已建|已把|已调|已换|已解散|已召回|部长|暂离|召回/.test(result.message), `英文回执不得包含中文文案：${result.message}`).toBe(false);
	expect(result.messageZh?.startsWith(zhPrefix), `messageZh 应逐字保留中文原文（${zhPrefix}）：${result.messageZh}`).toBe(true);
}

it("批3：建部/调人/任免/整部门暂离/召回回执走英文单语，messageZh 逐字保留中文原文且模型侧剥离", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-zh-roster-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "林舟", role: "manager", department: "" },
		{ name: "w1", codename: "阿一", role: "worker", department: "" },
		{ name: "w2", codename: "阿二", role: "worker", department: "" },
	]);
	saveTeam(paths, team);
	const rt = new runtimeModule.StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		const created = await rt.createDepartment("研发部", "m1", { members: ["w1"] });
		expect(created.ok, `建部应成功：${created.message}`).toBe(true);
		expectBilingual(created, 'Created department "', "已建部门「研发部」");

		const moved = await rt.moveMembers("研发部", ["w2"]);
		expect(moved.ok, `调人应成功：${moved.message}`).toBe(true);
		expectBilingual(moved, "Moved ", "已将 ");

		const appointed = await rt.appointManager("研发部", "w2");
		expect(appointed.ok, `换部长应成功：${appointed.message}`).toBe(true);
		expectBilingual(appointed, 'Manager of "研发部" is now ', "「研发部」的部长已换成 ");

		const suspended = await rt.suspendDepartment("研发部");
		expect(suspended.ok, `整部门暂离应成功：${suspended.message}`).toBe(true);
		expectBilingual(suspended, 'Dissolved "研发部"', "已解散「研发部」，");

		const recalled = await rt.recall("研发部", { department: true });
		expect(recalled.ok, `召回应成功：${recalled.message}`).toBe(true);
		expectBilingual(recalled, "Recalled ", "已召回 ");

		// Model-visible path: after stripping, no messageZh may remain, and the English receipt is kept as is.
		const seenByModel = stripMessageZh(created as { messageZh?: string }) as Record<string, unknown>;
		expect("messageZh" in seenByModel, "模型侧不得看到 messageZh").toBe(false);
		expect(seenByModel.message, "英文回执不得被改动").toBe(created.message);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
