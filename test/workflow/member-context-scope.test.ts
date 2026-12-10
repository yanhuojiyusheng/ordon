import { expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiveContext, type FreshBlock } from "../../src/extension/retention.ts";
import { attachMemberCwdBlock } from "../../src/rack/member-cwd.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { buildSampleTeam, rtOf, type TestRuntime } from "./_task-model-fixture.ts";

const msg = (id: number) => ({ role: "user", content: `M${id}` });

/** The cache-preserving block lines returned by `apply()`: only the body of the tail-injected block matters. */
type BlockLine = { content?: unknown };

/**
 * Regression for the member task-drain cache-preserving chain: `buildMemberState` → `memberContextOf` → `attachMemberCwdBlock` → `isPureTaskDrain`.
 * The old implementation's repack in `memberContextOf` dropped `taskScopeBase` / `taskScopeEntries`, so in production `isPureTaskDrain`
 * was always false and every pure task convergence turn looked like a hard scope change and re-anchored the whole block, losing the whole prefix cache.
 */
it("workflow/member-context-scope: memberContextOf forwards the pure-task convergence fingerprint, and task drain does not re-anchor", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-member-scope-"));
	const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-member-scope", deliverToBoss: () => {} }));
	try {
		buildSampleTeam(dir);
		rt.pool.runTask = async () => ({ status: "done", text: "Conclusion: fix is complete" });
		const t1 = await rt.createTask("w1", "fix the interface boundary");

		const active = rt.memberContextOf("w1", false);
		expect(active, "w1 must have a status block").not.toBeNull();
		expect(typeof active!.taskScopeBase === "string" && active!.taskScopeBase.length > 0, "memberContextOf must forward taskScopeBase").toBeTruthy();
		expect(Object.keys(active!.taskScopeEntries ?? {}), "memberContextOf must forward the active-task fingerprint").toEqual([t1.taskId]);

		// After cwd injection both fields must survive (that function only rewrites base and must not drop the map).
		const withCwd = attachMemberCwdBlock(active, "/tmp/member-scope");
		expect(typeof withCwd?.taskScopeBase === "string" && withCwd.taskScopeBase.endsWith("|cwd=/tmp/member-scope"), "attachMemberCwdBlock must keep taskScopeBase and append the cwd").toBeTruthy();
		expect(Object.keys(withCwd?.taskScopeEntries ?? {})).toEqual([t1.taskId]);

		// Member report(done) → pending_review: the task leaves active/queued and its line disappears from the state block (scope changed), but the non-task baseline stays the same.
		await rt.settlePending(3000);
		const drained = rt.memberContextOf("w1", false);
		expect(drained, "a status block must still exist after completion").not.toBeNull();
		expect(rt.assignedTasksOf("w1")[0]?.state, "report(done) must move the task to pending_review").toBe("pending_review");
		expect(drained!.scope, "the strongly consistent scope must change once the task leaves active").not.toBe(active!.scope);
		expect(drained!.taskScopeBase, "the non-task baseline must not change during pure-task convergence").toBe(active!.taskScopeBase);
		expect(Object.keys(drained!.taskScopeEntries ?? {}), "completed tasks must no longer count toward the convergence fingerprint").toEqual([]);

		// The real cache-preserving verdict: anchor the "pending review" state first, then feed the "settled" state; it must mark dirty in place instead of resetting and re-anchoring.
		const live = new LiveContext();
		const base = [msg(1)];
		const firstAppend = live.apply("w1", base, attachMemberCwdBlock(active, "/tmp/member-scope") as FreshBlock);
		expect(firstAppend.length, "the first turn must pin the status block at the tail").toBeGreaterThan(base.length);
		const drainedAppend = live.apply("w1", [...base, msg(2)], attachMemberCwdBlock(drained, "/tmp/member-scope") as FreshBlock);
		expect(live.didReanchor("w1"), "pure-task convergence (removing only completed tasks) must not re-anchor and break the prefix cache").toBe(false);
		// During the cache-preserving window the injected block stays at the old anchor point, with the new turn's messages queued after it.
		expect((drainedAppend[1] as BlockLine).content, "without re-anchoring the old injected block must stay in place").toBe((firstAppend[1] as BlockLine).content);
		expect(drainedAppend.length).toBeGreaterThan(firstAppend.length - 1);

		// Reverse control ①: if the fingerprint is lost midway through the chain (the old bug's shape), the same convergence must be judged a hard scope change and re-anchor.
		const liveLost = new LiveContext();
		const fullActive = attachMemberCwdBlock(active, "/tmp/member-scope") as FreshBlock;
		const stripped: FreshBlock = { state: fullActive.state, scope: fullActive.scope, ...(fullActive.lazyScope !== undefined ? { lazyScope: fullActive.lazyScope } : {}) };
		liveLost.apply("w1", base, fullActive);
		liveLost.apply("w1", [...base, msg(2)], { ...stripped, state: drained!.state, scope: drained!.scope });
		expect(liveLost.didReanchor("w1"), "when the fingerprint is lost the same convergence is misjudged as a re-anchor (the old bug consequence)").toBe(true);

		// Reverse control ②: a non-task baseline change (switching boards) must re-anchor immediately, proving the "no re-anchor" above is not a vacuous always-false verdict.
		const changed = { ...attachMemberCwdBlock(drained, "/tmp/member-scope")!, scope: `${drained!.scope}|board=changed`, taskScopeBase: `${drained!.taskScopeBase}|board=changed` };
		const afterScope = live.apply("w1", [...base, msg(2), msg(3)], changed);
		expect(live.didReanchor("w1"), "a non-task baseline change must trigger a re-anchor").toBe(true);
		expect((afterScope.at(-1) as BlockLine).content, "after re-anchoring the injected block must land at the tail").toBe(changed.state);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
