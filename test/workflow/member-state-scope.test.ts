import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type FreshBlock, LiveContext } from "../../src/extension/retention.ts";
import { attachMemberCwdBlock } from "../../src/rack/member-cwd.ts";
import { buildMemberState } from "../../src/workflow/inject.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { buildSampleTeam, rtOf, type TestRuntime } from "./_task-model-fixture.ts";

describe("member-state-assigner-label-scope", () => {
	/**
	 * Regression: the rendered `from=<assignerLabel>` on the Current/Next task lines must be part of the strongly
	 * consistent scope and of the per-task fingerprint, otherwise a manager hand-over (which rewrites ordinary members'
	 * task `assignerLabel`) leaves the frozen `[STEWARD ACTIVE]` block showing the old `from=` forever.
	 */

	const msg = (id: number) => ({ role: "user", content: `M${id}` });

	it("member state scope changes when only a task's assignerLabel changes (Current and Next slots)", () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-member-assigner-")));
		const { team } = buildSampleTeam(dir);
		const member = team.members.w1!;
		const base = { member, team, statuses: [] as never[] };

		const current = (assignerLabel: string) => ({
			taskId: "t-current",
			assigner: "m_old",
			assignerLabel,
			state: "active" as const,
			text: "finish the report",
		});
		const next = (assignerLabel: string) => ({
			taskId: "t-next",
			assigner: "m_old",
			assignerLabel,
			state: "queued" as const,
			text: "then verify the ledger",
		});

		// 1) Current slot: only assignerLabel differs -> scope changes and the block renders the new from=.
		const curOld = buildMemberState({ ...base, tasks: [current("OldManager")] });
		const curNew = buildMemberState({ ...base, tasks: [current("NewManager")] });
		expect(curOld.state, "the old block renders the old assigner label").toContain("from=OldManager");
		expect(curNew.state, "the new block renders the new assigner label").toContain("from=NewManager");
		expect(curNew.scope, "a Current-slot assignerLabel change must change the strong scope").not.toBe(curOld.scope);
		expect(curNew.taskScopeEntries?.["t-current"], "the per-task fingerprint must include assignerLabel").not.toBe(
			curOld.taskScopeEntries?.["t-current"],
		);

		// 2) Next slot: only the queued task's assignerLabel differs -> scope changes and the Next line renders it.
		const nextOld = buildMemberState({ ...base, tasks: [current("NewManager"), next("OldManager")] });
		const nextNew = buildMemberState({ ...base, tasks: [current("NewManager"), next("NewManager")] });
		expect(nextOld.state, "the Next line renders the old assigner label").toContain("Next: t-next [queued] from=OldManager");
		expect(nextNew.state, "the Next line renders the new assigner label").toContain("Next: t-next [queued] from=NewManager");
		expect(nextNew.scope, "a Next-slot assignerLabel change must change the strong scope").not.toBe(nextOld.scope);
		expect(nextNew.taskScopeEntries?.["t-next"], "the Next-slot fingerprint must include assignerLabel").not.toBe(
			nextOld.taskScopeEntries?.["t-next"],
		);

		// 3) Same assignerLabel rebuilt with a new object/array identity must keep the exact same scope (no churn).
		const curNewAgain = buildMemberState({ ...base, tasks: [current("NewManager")] });
		expect(curNewAgain.scope, "identical assignerLabel keeps the scope stable").toBe(curNew.scope);

		// 4) LiveContext treats the assignerLabel-only change as a strong scope change (re-anchors instead of freezing the old from=).
		const live = new LiveContext();
		const seed = [msg(1)];
		live.apply("w1", seed, { state: curOld.state, scope: curOld.scope } as FreshBlock);
		const applied = live.apply("w1", [...seed, msg(2)], { state: curNew.state, scope: curNew.scope } as FreshBlock);
		expect(live.didReanchor("w1"), "an assignerLabel-only change must re-anchor the frozen block").toBe(true);
		const tail = applied.at(-1) as { content?: unknown };
		expect(String(tail.content), "the re-anchored block renders the new from=").toContain("from=NewManager");
	});
});

describe("member-state-worktree-branch-scope", () => {
	/**
	 * Regression: the rendered `worktree=<worktreeBranch>` on the Current task line must be part of the strongly
	 * consistent scope (it was already in `taskScopeEntries` but missing from `renderedTaskSignature`), otherwise a
	 * worktree re-attach that only changes `worktreeBranch` leaves the frozen `[STEWARD ACTIVE]` block showing the old
	 * `worktree=` forever.
	 */

	const msg = (id: number) => ({ role: "user", content: `M${id}` });

	it("member state scope changes when only the Current task's worktreeBranch changes", () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-member-worktree-")));
		const { team } = buildSampleTeam(dir);
		const member = team.members.w1!;
		const base = { member, team, statuses: [] as never[] };

		const current = (worktreeBranch?: string) => ({
			taskId: "t-current",
			assigner: "boss",
			assignerLabel: "boss",
			state: "active" as const,
			text: "finish the report",
			...(worktreeBranch !== undefined ? { worktreeBranch } : {}),
		});

		// 1) Only worktreeBranch differs -> rendered state changes, strong scope changes, and the per-task fingerprint changes.
		const wtA = buildMemberState({ ...base, tasks: [current("worktree-a")] });
		const wtB = buildMemberState({ ...base, tasks: [current("worktree-b")] });
		expect(wtA.state, "the old block renders the old worktree branch").toContain("worktree=worktree-a");
		expect(wtB.state, "the new block renders the new worktree branch").toContain("worktree=worktree-b");
		expect(wtA.state, "the old branch must not leak into the new block").not.toContain("worktree-b");
		expect(wtB.scope, "a worktreeBranch-only change must change the strong scope").not.toBe(wtA.scope);
		expect(wtB.taskScopeEntries?.["t-current"], "the per-task fingerprint must include worktreeBranch").not.toBe(
			wtA.taskScopeEntries?.["t-current"],
		);

		// 2) Absent vs present worktreeBranch also changes the scope (the Current line gains/loses ` worktree=…`).
		const noWt = buildMemberState({ ...base, tasks: [current(undefined)] });
		expect(noWt.state, "without a branch the Current line carries no worktree= segment").not.toContain("worktree=");
		expect(noWt.scope, "dropping the worktreeBranch must change the strong scope").not.toBe(wtA.scope);

		// 3) Same value rebuilt with new object identity keeps the exact same scope (no churn).
		const wtBAgain = buildMemberState({ ...base, tasks: [current("worktree-b")] });
		expect(wtBAgain.scope, "identical worktreeBranch keeps the scope stable").toBe(wtB.scope);

		// 4) LiveContext treats the worktreeBranch-only change as a strong scope change and re-anchors with the new branch.
		const live = new LiveContext();
		const seed = [msg(1)];
		live.apply("w1", seed, { state: wtA.state, scope: wtA.scope } as FreshBlock);
		const applied = live.apply("w1", [...seed, msg(2)], { state: wtB.state, scope: wtB.scope } as FreshBlock);
		expect(live.didReanchor("w1"), "a worktreeBranch-only change must re-anchor the frozen block").toBe(true);
		const tail = applied.at(-1) as { content?: unknown };
		expect(String(tail.content), "the re-anchored block renders the new worktree branch").toContain("worktree=worktree-b");
	});
});

describe("member-context-scope", () => {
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
});
