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
	expect(result.message.startsWith(enPrefix), `the English receipt should start with ${JSON.stringify(enPrefix)}: ${result.message}`).toBe(true);
	expect(/已建|已把|已调|已换|已解散|已召回|部长|暂离|召回/.test(result.message), `the English receipt must not contain Chinese copy: ${result.message}`).toBe(false);
	expect(result.messageZh?.startsWith(zhPrefix), `messageZh must keep the Chinese original verbatim (${zhPrefix}): ${result.messageZh}`).toBe(true);
}

it("Batch 3: department creation, member moves, appointments, department suspend and recall receipts are English-only; messageZh keeps the Chinese original verbatim and the model side strips it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-zh-roster-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Alex", role: "manager", department: "" },
		{ name: "w1", codename: "Sam", role: "worker", department: "" },
		{ name: "w2", codename: "Max", role: "worker", department: "" },
	]);
	saveTeam(paths, team);
	const rt = new runtimeModule.StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	try {
		const created = await rt.createDepartment("研发部", "m1", { members: ["w1"] });
		expect(created.ok, `department creation should succeed: ${created.message}`).toBe(true);
		expectBilingual(created, 'Created department "', "已建部门「研发部」");

		const moved = await rt.moveMembers("研发部", ["w2"]);
		expect(moved.ok, `moving members should succeed: ${moved.message}`).toBe(true);
		expectBilingual(moved, "Moved ", "已将 ");

		const appointed = await rt.appointManager("研发部", "w2");
		expect(appointed.ok, `replacing the manager should succeed: ${appointed.message}`).toBe(true);
		expectBilingual(appointed, 'Manager of "研发部" is now ', "「研发部」的部长已换成 ");

		const suspended = await rt.suspendDepartment("研发部");
		expect(suspended.ok, `suspending the whole department should succeed: ${suspended.message}`).toBe(true);
		expectBilingual(suspended, 'Dissolved "研发部"', "已解散「研发部」，");

		const recalled = await rt.recall("研发部", { department: true });
		expect(recalled.ok, `recall should succeed: ${recalled.message}`).toBe(true);
		expectBilingual(recalled, "Recalled ", "已召回 ");

		// Model-visible path: after stripping, no messageZh may remain, and the English receipt is kept as is.
		const seenByModel = stripMessageZh(created as { messageZh?: string }) as Record<string, unknown>;
		expect("messageZh" in seenByModel, "the model side must not see messageZh").toBe(false);
		expect(seenByModel.message, "the English receipt must not be altered").toBe(created.message);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
