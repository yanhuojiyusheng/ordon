import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { runStewardCommand } from "../../src/index.js";
import { stewardPaths } from "../../src/project/paths.js";
import * as memberTasks from "../../src/rack/member-tasks.js";
import * as bossGetTask from "../../src/tools/boss/get-task.js";
import * as bossFire from "../../src/tools/boss/fire.js";
import * as memberGetTask from "../../src/tools/member/get-task.js";
import * as runtimeTasks from "../../src/workflow/runtime-tasks.js";
import * as runtimeModule from "../../src/workflow/runtime.js";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import type { CommandDeps } from "./helpers/make-command-deps.js";

/** pi-steward 仓库根（CLI 无 UI 时命令层用 cwd 定位）。 */
const root = fileURLToPath(new URL("../../", import.meta.url));

/** 工具回执的最小形状（生产类型含更多字段，断言只看这几项）。 */
interface ToolResult {
	isError?: boolean;
	details?: { ok?: boolean };
	content: Array<{ type?: string; text?: string }>;
}

/** 命令/工具入口的最小可断言形状（boss 5 参与 member 2 参都兼容）。 */
type Tool = {
	execute: (id: string, params: Record<string, unknown>, ...rest: unknown[]) => Promise<ToolResult>;
};

// ---------------------------------------------------------------- M7：批量解雇零副作用
it("M7：fire 目标重复时零副作用（不去重就只删一个 + 报错）", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-m7-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "阿一", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const aborted: string[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => {},
		onChange: () => {},
	});
	runtime.pool.abort = async (name: string) => {
		aborted.push(name);
	};
	const dup = await runtime.fire(["w1", "w1"]);
	expect(dup.ok, `重复目标应当去重后成功，实际：${dup.message}`).toBe(true);
	expect(aborted.length, `应当只 abort 一次，实际 ${aborted.length} 次`).toBe(1);
	expect(!loadTeam(paths).members["w1"], "w1 应当被删掉").toBeTruthy();
	// 产品上「解雇」= 暂离：消息说清停活、归档路径和 30 分钟召回窗口。
	expect(/on temporary leave/.test(dup.message), dup.message).toBeTruthy();
	expect(/Archived/.test(dup.message), `要说清归档在哪：${dup.message}`).toBeTruthy();
	expect(/Can be recalled within 30 min/.test(dup.message), `要给召回窗口：${dup.message}`).toBeTruthy();
	// 含未知名字时：整批不动，连 abort 都不发生。
	hireMembers(loadTeam(paths), paths, []); // 空批只是为了让文件存在
	const team2 = loadTeam(paths);
	hireMembers(team2, paths, [{ name: "w2", codename: "阿二", role: "worker", department: "docs" }]);
	saveTeam(paths, team2);
	aborted.length = 0;
	const bad = await runtime.fire(["w2", "nobody"]);
	expect(bad.ok, "含未知名字应当整批失败").toBe(false);
	expect(aborted.length, `预检失败时不该 abort 任何人，实际 abort 了 ${aborted.length} 个`).toBe(0);
	expect(loadTeam(paths).members["w2"], "预检失败时 w2 必须还在").not.toBe(undefined);
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- fire：未知开关必须当场拒绝
// 旧码 `rest.filter((r) => !r.startsWith("--"))` 把任何开关静默吃掉：`fire --force w1`
// 会当成普通暂离直接执行，用户以为「强制离职」已经生效——最坏的是丢人丢得莫名其妙。
it("M7c：/steward fire 未知开关当场拒绝且零副作用", async () => {
	const notes: Array<{ text: string; level?: string }> = [];
	const fired: string[][] = [];
	const deps = {
		runtime: {
			fire: async (names: string[]) => {
				fired.push(names);
				return { ok: true, message: "fired" };
			},
		},
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: { cwd: root, ui: { notify: (text: string, level?: string) => notes.push({ text, level }) } },
	};
	await runStewardCommand("fire --force w1", deps as unknown as CommandDeps);
	expect(fired.length, `未知开关必须在调 runtime.fire 之前拦下，实际调用了 ${JSON.stringify(fired)}`).toBe(0);
	expect(
		notes.length === 1 && notes[0]?.level === "warning" && notes[0]?.text.includes("fire does not accept flags") && notes[0]?.text.includes("Usage:") && notes[0]?.text.includes("--force"),
		`应提示不支持该开关并给出用法：${JSON.stringify(notes)}`,
	).toBeTruthy();
	// 正常路径不受影响：多目标照旧整批交给 runtime。
	await runStewardCommand("fire w1 w2", deps as unknown as CommandDeps);
	expect(
		fired.length === 1 && fired[0]?.length === 2 && fired[0]?.[0] === "w1" && fired[0]?.[1] === "w2",
		`正常 fire 应原样传两个目标：${JSON.stringify(fired)}`,
	).toBeTruthy();
});

// ---------------------------------------------------------------- fire 失败回执的错误标记
// 旧码 `fire({ names: ["不存在"] })` 只回 `details.ok=false`，工具层没有 isError：
// 模型与界面会把这次失败回执当成成功回执。这里直接钉工具入口（含成功态回归）。
it("M7b：fire 失败回执带 isError，成功态不带", async () => {
	const { createFireTool } = bossFire;
	let seen: string[] = [];
	const host = (() => ({
		async fire(names: string[]) {
			seen = names;
			return names.includes("nobody")
				? { ok: false, message: "unknown member: nobody" }
				: { ok: true, message: "已暂离 w1" };
		},
	})) as unknown as Parameters<typeof createFireTool>[0];
	const tool = createFireTool(host) as unknown as Tool;
	const failed = await tool.execute("fire-fail", { names: ["nobody"] }, undefined, undefined, {});
	expect(seen.join(), `fire 应把 names 原样交给 runtime，实际 ${seen.join()}`).toBe("nobody");
	expect(failed.details?.ok, "失败回执 details.ok 应为 false").toBe(false);
	expect(failed.isError, `失败回执必须带 isError（旧码为 ${failed.isError}）`).toBe(true);
	expect(failed.content[0]?.text, "失败文案不变").toBe("unknown member: nobody");
	const okRes = await tool.execute("fire-ok", { names: ["w1"] }, undefined, undefined, {});
	expect(okRes.details?.ok, "成功回执 details.ok 应为 true").toBe(true);
	expect(!okRes.isError, `成功回执不应带 isError，实际 ${okRes.isError}`).toBeTruthy();
	expect(okRes.content[0]?.text, "成功文案不变").toBe("已暂离 w1");
});

// ---------------------------------------------------------------- get_task 未命中的错误标记
// 旧码传不存在/他人 taskId 只回「找不到任务：…」/「找不到你可以查看的未结单任务：…」，没有 isError：
// 模型会把失败当成功。两侧只读入口都必须在未命中时标失败态，命中与列表态保持成功。
it("M7c：get_task 未命中带 isError，命中与列表态不带", async () => {
	const { createGetTaskTool } = bossGetTask;
	const { createMemberGetTaskTool } = memberGetTask;
	// 前缀取生产端导出的同一常量，文案漂移时用例与工具同步失效，而不是静默漏判。
	const { TASK_NOT_FOUND_PREFIX } = runtimeTasks;
	const { MEMBER_TASK_NOT_FOUND_PREFIX } = memberTasks;
	const bossMiss = `${TASK_NOT_FOUND_PREFIX}t-missing`;
	const memberMiss = `${MEMBER_TASK_NOT_FOUND_PREFIX}t-missing`;
	const boss = createGetTaskTool(
		(() => ({
			getTaskText: (options: { taskId?: string } = {}) =>
				options.taskId === "t-live" ? "[TASK t-live]\n状态：active" : bossMiss,
		})) as unknown as Parameters<typeof createGetTaskTool>[0],
	) as unknown as Tool;
	const member = createMemberGetTaskTool(
		((taskId?: string) =>
			taskId === undefined
				? "[MY TASKS]\n暂时无未结单任务。"
				: taskId === "t-live"
					? "[TASK t-live]\n状态：queued"
					: memberMiss) as unknown as Parameters<typeof createMemberGetTaskTool>[0],
	) as unknown as Tool;
	const bossMissing = await boss.execute("boss-miss", { taskId: "t-missing" }, undefined, undefined, {});
	expect(bossMissing.isError, `boss 未命中必须带 isError（旧码为 ${bossMissing.isError}）`).toBe(true);
	expect(bossMissing.details?.ok, "boss 未命中 details.ok 应为 false").toBe(false);
	expect(bossMissing.content[0]?.text, "boss 失败文案不变").toBe(bossMiss);
	const bossHit = await boss.execute("boss-hit", { taskId: "t-live" }, undefined, undefined, {});
	expect(!bossHit.isError && bossHit.details?.ok === true, `boss 命中应为成功，实际 isError=${bossHit.isError}`).toBeTruthy();
	const memberMissing = await member.execute("member-miss", { taskId: "t-missing" });
	expect(memberMissing.isError, `成员未命中必须带 isError（旧码为 ${memberMissing.isError}）`).toBe(true);
	expect(memberMissing.details?.ok, "成员未命中 details.ok 应为 false").toBe(false);
	expect(memberMissing.content[0]?.text, "成员失败文案不变").toBe(memberMiss);
	const memberHit = await member.execute("member-hit", { taskId: "t-live" });
	expect(!memberHit.isError && memberHit.details?.ok === true, `成员命中应为成功，实际 isError=${memberHit.isError}`).toBeTruthy();
	const memberList = await member.execute("member-list", {});
	expect(!memberList.isError, `不传 taskId 的列表态不应带 isError，实际 ${memberList.isError}`).toBeTruthy();
});
