import { expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiveContext, type FreshBlock } from "../../src/extension/retention.ts";
import { attachMemberCwdBlock } from "../../src/rack/member-cwd.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { buildSampleTeam, rtOf, type TestRuntime } from "./_task-model-fixture.ts";

const msg = (id: number) => ({ role: "user", content: `M${id}` });

/** `apply()` 返回的保缓存块行：只关心尾部注入块的正文。 */
type BlockLine = { content?: unknown };

/**
 * 成员 task drain 保缓存链路回归：`buildMemberState` → `memberContextOf` → `attachMemberCwdBlock` → `isPureTaskDrain`。
 * 旧实现 `memberContextOf` 重打包时漏掉 `taskScopeBase` / `taskScopeEntries`，导致生产里 `isPureTaskDrain` 恒为 false，
 * 成员每轮纯任务收敛都被判成强 scope 变化而整段重锚，前缀缓存全丢。
 */
it("workflow/member-context-scope：memberContextOf 透传纯任务收敛指纹，task drain 不触发重锚", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-member-scope-"));
	const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-member-scope", deliverToBoss: () => {} }));
	try {
		buildSampleTeam(dir);
		rt.pool.runTask = async () => ({ status: "done", text: "结论：已修完" });
		const t1 = await rt.createTask("w1", "修复接口边界");

		const active = rt.memberContextOf("w1", false);
		expect(active, "w1 应有状态块").not.toBeNull();
		expect(typeof active!.taskScopeBase === "string" && active!.taskScopeBase.length > 0, "memberContextOf 必须透传 taskScopeBase").toBeTruthy();
		expect(Object.keys(active!.taskScopeEntries ?? {}), "memberContextOf 必须透传活跃任务指纹").toEqual([t1.taskId]);

		// 经 cwd 注入后两个字段仍须保留（该函数只改写 base，不该丢 map）。
		const withCwd = attachMemberCwdBlock(active, "/tmp/member-scope");
		expect(typeof withCwd?.taskScopeBase === "string" && withCwd.taskScopeBase.endsWith("|cwd=/tmp/member-scope"), "attachMemberCwdBlock 应保留并追加 cwd 的 taskScopeBase").toBeTruthy();
		expect(Object.keys(withCwd?.taskScopeEntries ?? {})).toEqual([t1.taskId]);

		// 成员 report(done) → pending_review：任务退出 active/queued，状态块里该行消失（scope 改变），但非任务基线不变。
		await rt.settlePending(3000);
		const drained = rt.memberContextOf("w1", false);
		expect(drained, "完成后仍应有状态块").not.toBeNull();
		expect(rt.assignedTasksOf("w1")[0]?.state, "report(done) 后应进入 pending_review").toBe("pending_review");
		expect(drained!.scope, "任务退出 active 后强一致 scope 应变化").not.toBe(active!.scope);
		expect(drained!.taskScopeBase, "非任务基线在纯任务收敛时不应改变").toBe(active!.taskScopeBase);
		expect(Object.keys(drained!.taskScopeEntries ?? {}), "已完成任务不应再计入收敛指纹").toEqual([]);

		// 真实保缓存判定：先锚定「待验收」态，再喂「结单」态，应当原地标脏而不 reset 重锚。
		const live = new LiveContext();
		const base = [msg(1)];
		const firstAppend = live.apply("w1", base, attachMemberCwdBlock(active, "/tmp/member-scope") as FreshBlock);
		expect(firstAppend.length, "首个回合应把状态块钉进尾部").toBeGreaterThan(base.length);
		const drainedAppend = live.apply("w1", [...base, msg(2)], attachMemberCwdBlock(drained, "/tmp/member-scope") as FreshBlock);
		expect(live.didReanchor("w1"), "纯任务收敛（仅移除已完成任务）不得重锚打穿前缀缓存").toBe(false);
		// 保缓存期注入块仍停留在旧锚点，新一轮消息已排在后面。
		expect((drainedAppend[1] as BlockLine).content, "未重锚时旧注入块应原地保留").toBe((firstAppend[1] as BlockLine).content);
		expect(drainedAppend.length).toBeGreaterThan(firstAppend.length - 1);

		// 反向对照①：若指纹在链路中途丢失（旧 bug 的形态），同一收敛必须被判为强 scope 变化并重锚。
		const liveLost = new LiveContext();
		const fullActive = attachMemberCwdBlock(active, "/tmp/member-scope") as FreshBlock;
		const stripped: FreshBlock = { state: fullActive.state, scope: fullActive.scope, ...(fullActive.lazyScope !== undefined ? { lazyScope: fullActive.lazyScope } : {}) };
		liveLost.apply("w1", base, fullActive);
		liveLost.apply("w1", [...base, msg(2)], { ...stripped, state: drained!.state, scope: drained!.scope });
		expect(liveLost.didReanchor("w1"), "指纹丢失时同一收敛会误判重锚（正是旧 bug 的后果）").toBe(true);

		// 反向对照②：非任务基线变化（换看板）必须立刻重锚，证明上述「不重锚」不是恒 false 的空判定。
		const changed = { ...attachMemberCwdBlock(drained, "/tmp/member-scope")!, scope: `${drained!.scope}|board=changed`, taskScopeBase: `${drained!.taskScopeBase}|board=changed` };
		const afterScope = live.apply("w1", [...base, msg(2), msg(3)], changed);
		expect(live.didReanchor("w1"), "非任务基线变化应触发重锚").toBe(true);
		expect((afterScope.at(-1) as BlockLine).content, "重锚后注入块应落到尾部").toBe(changed.state);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
