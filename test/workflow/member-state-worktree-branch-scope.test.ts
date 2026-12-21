/**
 * Regression: the rendered `worktree=<worktreeBranch>` on the Current task line must be part of the strongly
 * consistent scope (it was already in `taskScopeEntries` but missing from `renderedTaskSignature`), otherwise a
 * worktree re-attach that only changes `worktreeBranch` leaves the frozen `[STEWARD ACTIVE]` block showing the old
 * `worktree=` forever.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { LiveContext, type FreshBlock } from "../../src/extension/retention.ts";
import { buildMemberState } from "../../src/workflow/inject.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { buildSampleTeam } from "./_task-model-fixture.ts";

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
