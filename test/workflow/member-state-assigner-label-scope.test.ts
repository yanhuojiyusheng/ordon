/**
 * Regression: the rendered `from=<assignerLabel>` on the Current/Next task lines must be part of the strongly
 * consistent scope and of the per-task fingerprint, otherwise a manager hand-over (which rewrites ordinary members'
 * task `assignerLabel`) leaves the frozen `[STEWARD ACTIVE]` block showing the old `from=` forever.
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
