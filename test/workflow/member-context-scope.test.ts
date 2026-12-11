import { expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiveContext, type FreshBlock } from "../../src/extension/retention.ts";
import { attachMemberCwdBlock } from "../../src/rack/member-cwd.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { buildMemberState } from "../../src/workflow/inject.ts";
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

it("workflow/member-context-scope: visible project notes re-anchor immediately, cut-off-only edits stay lazy (no stale [NOTES])", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-member-notes-scope-"));
	try {
		const { team } = buildSampleTeam(dir);
		const member = team.members.w1!;
		const fullTask = {
			taskId: "t-notes-full",
			assigner: "boss",
			assignerLabel: "boss",
			state: "active" as const,
			text: "review the notes rendering limit",
			notes: ["N".repeat(900)],
		};
		const otherTask = {
			taskId: "t-notes-plain",
			assigner: "boss",
			assignerLabel: "boss",
			state: "active" as const,
			text: "run the second check",
		};

		// 1) The task notes already fill the [NOTES] budget: nothing of the project notes is rendered and nothing of the change is visible.
		const base = { member, team, statuses: [], tasks: [fullTask] };
		const hiddenA = buildMemberState({ ...base, notes: "project notes A" });
		const hiddenB = buildMemberState({ ...base, notes: "project notes B, different and entirely beyond the 800-char cut-off" });
		expect(hiddenA.state.includes("Project notes:"), "the project notes must be truncated away, not rendered").toBe(false);
		expect(hiddenB.notesSig ?? "", "an invisible project-notes fragment must collapse the fingerprint to empty").toBe(hiddenA.notesSig ?? "");
		expect(hiddenB.notesSig ?? "", "no visible project notes means no signature").toBe("");
		expect(hiddenB.scope, "an invisible project-notes change must not move the strongly consistent scope").toBe(hiddenA.scope);
		expect(hiddenB.state, "the rendered block must stay byte-identical").toBe(hiddenA.state);

		// 2) Same full-notes task, but now the notes only fill part of the budget: the edit is visible, so the block must re-anchor at once.
		//    This is the P1 the review reproduced: the change reaches `scope` via combinedNotesSig but leaves `taskScopeBase` unchanged,
		//    so without the notesSig comparison it would be mistaken for a pure task drain and keep the stale [NOTES] for up to 33 rounds.
		const shortTask = { ...fullTask, notes: ["short note"] };
		const visibleA = buildMemberState({ member, team, statuses: [], tasks: [shortTask], notes: "project notes A" });
		const visibleB = buildMemberState({ member, team, statuses: [], tasks: [shortTask], notes: "project notes B" });
		expect(visibleA.state.includes("Project notes:"), "combined notes under the budget must render the project notes").toBe(true);
		expect(visibleB.taskScopeBase, "a visible project-notes edit leaves taskScopeBase untouched (it only rides in combinedNotesSig)").toBe(visibleA.taskScopeBase);
		expect(visibleB.notesSig === visibleA.notesSig, "a visible project-notes edit must move notesSig").toBe(false);
		const liveVisible = new LiveContext();
		liveVisible.apply("w1", [msg(1)], { state: visibleA.state, scope: visibleA.scope, taskScopeBase: visibleA.taskScopeBase, taskScopeEntries: visibleA.taskScopeEntries, notesSig: visibleA.notesSig });
		liveVisible.apply("w1", [msg(1), msg(2)], { state: visibleB.state, scope: visibleB.scope, taskScopeBase: visibleB.taskScopeBase, taskScopeEntries: visibleB.taskScopeEntries, notesSig: visibleB.notesSig });
		expect(liveVisible.didReanchor("w1"), "a visible project-notes edit must re-anchor immediately instead of lying in wait as lazyDirty").toBe(true);

		// 3) No task notes at all: the project notes are rendered directly, a change is visible and must re-anchor.
		const plainA = buildMemberState({ member, team, statuses: [], tasks: [], notes: "project notes A" });
		const plainB = buildMemberState({ member, team, statuses: [], tasks: [], notes: "project notes B" });
		expect(plainB.scope === plainA.scope, "a visible project-notes change must move the scope").toBe(false);
		const livePlain = new LiveContext();
		livePlain.apply("w1", [msg(1)], { state: plainA.state, scope: plainA.scope, taskScopeBase: plainA.taskScopeBase, taskScopeEntries: plainA.taskScopeEntries });
		livePlain.apply("w1", [msg(1), msg(2)], { state: plainB.state, scope: plainB.scope, taskScopeBase: plainB.taskScopeBase, taskScopeEntries: plainB.taskScopeEntries });
		expect(livePlain.didReanchor("w1"), "a visible project-notes change without task notes must re-anchor").toBe(true);

		// 4) Hidden project-notes edit + a task purely draining: both fingerprints agree, so the cache stays and only lazyDirty is marked.
		const drainA = buildMemberState({ member, team, statuses: [], tasks: [fullTask, otherTask], notes: "project notes A" });
		const drainB = buildMemberState({ member, team, statuses: [], tasks: [fullTask], notes: "project notes B, different and entirely beyond the 800-char cut-off" });
		expect(drainB.taskScopeBase, "the non-task baseline must survive a pure drain").toBe(drainA.taskScopeBase);
		expect(drainB.notesSig ?? "", "the hidden project notes stay hidden across the drain").toBe(drainA.notesSig ?? "");
		const liveDrain = new LiveContext();
		liveDrain.apply("w1", [msg(1)], {
			state: drainA.state,
			scope: drainA.scope,
			taskScopeBase: drainA.taskScopeBase,
			taskScopeEntries: drainA.taskScopeEntries,
			notesSig: drainA.notesSig,
		});
		const same = liveDrain.apply("w1", [msg(1), msg(2)], {
			state: drainB.state,
			scope: drainB.scope,
			taskScopeBase: drainB.taskScopeBase,
			taskScopeEntries: drainB.taskScopeEntries,
			notesSig: drainB.notesSig,
		});
		// The frozen block stays where it is with the retained text: the refresh waits for a free ride instead of piercing the cache.
		expect(liveDrain.didReanchor("w1"), "a pure task drain with unchanged visible notes must stay lazy instead of breaking the cache").toBe(false);
		expect((same[1] as BlockLine | undefined)?.content, "the frozen block must still carry the retained [NOTES]").toBe(drainA.state);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
