/**
 * Read-path degradation for the three derived lookups that still resolved a member report/notes path eagerly:
 * the worktree department resolver, the roster archive, and the injected `[NOTES]` truncation pointer. Each used to
 * throw `MemberPathEscapeError` when `members/<dir>` was an outside symlink, aborting the surrounding operation (worktree
 * department resolution, a member's firing/leave, and the whole member context injection). Reads degrade; writes stay strict.
 */

import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

import type { RackPool } from "../../src/rack/host.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { buildMemberState } from "../../src/workflow/inject.ts";
import { WorktreeCoordinator } from "../../src/workflow/worktree-coordinator.ts";
import type { WorktreeRecord } from "../../src/workflow/worktree.ts";
import { freshProject, trackTempDir } from "../helpers/fixture.ts";
import { buildTeam, memberOf } from "./_ledger-fixture.ts";
import { buildSampleTeam, rtOf, type TestRuntime } from "./_task-model-fixture.ts";

/** Replace `members/<dir>` with a symlink to an outside directory, so every derived artifact of that member escapes `members/`. */
function escapeDirAt(memberDir: string): void {
	const victim = trackTempDir(mkdtempSync(join(tmpdir(), "steward-member-escape-")));
	rmSync(memberDir, { recursive: true, force: true });
	symlinkSync(victim, memberDir);
}

function escapeMemberDir(team: { members: Record<string, { sessionFile: string }> }, member: string): void {
	escapeDirAt(dirname(team.members[member]!.sessionFile));
}

it("workflow/read-path-escape: worktree department resolution degrades to \"unknown\" instead of aborting", () => {
	const fixture = freshProject("read-escape-dept");
	buildTeam(fixture);
	const coordinator = new WorktreeCoordinator(fixture.dir, fixture.paths, {
		releaseMemberDir: async () => ({ confirmed: true }),
	} as unknown as RackPool);
	// The owner is unknown to the roster (neither active nor recalled), so the resolver has to fall back to the report file.
	escapeDirAt(join(fixture.paths.members, "ghost"));

	const record: WorktreeRecord = {
		taskId: "t-escaped-dept",
		root: fixture.dir,
		path: join(fixture.dir, "escaped-worktree"),
		branch: "steward/t-escaped-dept",
		base: "main",
		createdAt: 1,
		owner: "ghost",
		ownerGeneration: 1,
	};
	expect(
		coordinator.resolveWorktreeDepartment(record, fixture.team),
		"an escaped member dir must read as \"ownership unknown\" instead of throwing out of department resolution",
	).toBe(undefined);
});

it("workflow/read-path-escape: the injected [NOTES] pointer is dropped instead of failing the whole member context", () => {
	const fixture = freshProject("read-escape-inject");
	buildTeam(fixture);
	escapeMemberDir(fixture.team, "w1");
	// Truncated project notes reach the "full notes: read <path>" pointer branch.
	const notes = Array.from({ length: 60 }, (_, i) => `note line ${i} with enough words to exceed the budget`).join("\n");

	const built = buildMemberState({
		member: memberOf(fixture.team, "w1"),
		team: fixture.team,
		statuses: [],
		paths: fixture.paths,
		board: "board",
		notes,
		tasks: [],
	});

	expect(built, "member context must still build").not.toBeNull();
	expect(built.state).toContain("[NOTES]");
	expect(built.state, "no read pointer may aim at an escaped member directory").not.toContain(join(fixture.paths.members, "w1"));
});

it("workflow/read-path-escape: firing a member whose archive needs an escaped report path still succeeds", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-read-escape-roster-"));
	const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-read-escape", deliverToBoss: () => {} }));
	try {
		const { paths, team } = buildSampleTeam(dir);
		// An old row without `reportPath`: the archive has to resolve it from the escaped member directory.
		writeFileSync(
			paths.tasks,
			JSON.stringify({
				version: 2,
				tasks: [
					{
						taskId: "t-escaped-roster",
						target: "w1",
						assigner: "boss",
						assignerLabel: "boss",
						text: "Task body for t-escaped-roster",
						state: "active",
						createdAt: 1,
						generation: 1,
						sender: "boss",
						run: { sessionId: "sess-old-row", sender: "boss", generation: 1, acceptedAt: 1 },
					},
				],
			}),
			"utf8",
		);
		escapeMemberDir(team, "w1");

		const result = await rt.fire(["w1"]);
		expect(result.ok, `the archive path must degrade instead of aborting the firing: ${result.message}`).toBe(true);
		expect(existsSync(join(dir, "archive")), "no archive is expected here; the firing only needs to survive").toBe(false);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
