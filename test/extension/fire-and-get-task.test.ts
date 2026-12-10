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

/** pi-steward repo root (the command layer locates itself via cwd when the CLI has no UI). */
const root = fileURLToPath(new URL("../../", import.meta.url));

/** The minimal shape of a tool receipt (the production type has more fields; assertions only look at these). */
interface ToolResult {
	isError?: boolean;
	details?: { ok?: boolean };
	content: Array<{ type?: string; text?: string }>;
}

/** The minimal assertable shape of a command/tool entry (both boss's 5-parameter and member's 2-parameter forms fit). */
type Tool = {
	execute: (id: string, params: Record<string, unknown>, ...rest: unknown[]) => Promise<ToolResult>;
};

// ---------------------------------------------------------------- M7: batch firing is side-effect free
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
	// In the product, "fire" means a leave of absence: the message states that work stops, the archive path and the 30-minute recall window.
	expect(/on temporary leave/.test(dup.message), dup.message).toBeTruthy();
	expect(/Archived/.test(dup.message), `要说清归档在哪：${dup.message}`).toBeTruthy();
	expect(/Can be recalled within 30 min/.test(dup.message), `要给召回窗口：${dup.message}`).toBeTruthy();
	// With an unknown name in the batch: the whole batch is untouched, not even abort happens.
	hireMembers(loadTeam(paths), paths, []); // the empty batch only exists so the file is present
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

// ---------------------------------------------------------------- fire: unknown flags must be refused on the spot
// The old code `rest.filter((r) => !r.startsWith("--"))` silently swallowed any flag: `fire --force w1`
// ran as an ordinary leave of absence while the user believed "forced removal" had taken effect -- worst of all, people vanish for no reason.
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
	// The normal path is unaffected: multiple targets still go to the runtime as one batch.
	await runStewardCommand("fire w1 w2", deps as unknown as CommandDeps);
	expect(
		fired.length === 1 && fired[0]?.length === 2 && fired[0]?.[0] === "w1" && fired[0]?.[1] === "w2",
		`正常 fire 应原样传两个目标：${JSON.stringify(fired)}`,
	).toBeTruthy();
});

// ---------------------------------------------------------------- error marking for failed fire receipts
// The old code `fire({ names: ["missing"] })` only answered `details.ok=false`, and the tool layer had no isError:
// so both the model and the UI treated that failed receipt as a success. This pins the tool entry directly (including the success regression).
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

// ---------------------------------------------------------------- error marking for get_task misses
// The old code answered "task not found" / "no open task you can view" for a missing or someone else's taskId, with no isError:
// the model took the failure as a success. Both read-only entries must mark a failure on a miss while hits and lists stay successful.
it("M7c：get_task 未命中带 isError，命中与列表态不带", async () => {
	const { createGetTaskTool } = bossGetTask;
	const { createMemberGetTaskTool } = memberGetTask;
	// The prefix reuses the constant exported from production, so copy drift invalidates the case and the tool together instead of silently slipping through.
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
