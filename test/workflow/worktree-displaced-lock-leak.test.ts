/**
 * Regression (Wade audit wave 4 Finding 2): a displaced checkout's shared worktree lock leaked whenever
 * `releaseWorktree` first took the `registered !== current.dir` branch (dropping the local binding) and a retry then
 * ran the ghost-registration path (`!current`).
 *
 * The second call confirmed the reset but returned early from the `!current` branch, skipping the
 * `confirmed && displaced` cleanup at the bottom: `displacedBindings` kept the old lock closure forever, so an
 * exclusive lock on the displaced checkout always answered ProjectBusyError ("in use or under review").
 */

import { expect, it } from "vitest";
import { acquireProjectLock } from "../../src/project/lock.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import type { RackPool } from "../../src/rack/host.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { WorktreeCoordinator } from "../../src/workflow/worktree-coordinator.ts";
import { needsIsolation, worktreeLockFile } from "../../src/workflow/worktree.ts";
import { freshRepo } from "./_worktree-fixture.ts";

it("release: a confirmed retry on the ghost path releases the displaced checkout's shared lock closure", async () => {
	const dir = freshRepo("wt-displaced-lock-leak");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);

	// Fake pool: the member registration stays on checkout A while the in-memory binding was already moved to B (the
	// cwd switch never landed). The first reset attempt is unconfirmed (process may still be running), the retry confirms.
	let memberDir: string | undefined;
	let releaseConfirmed = false;
	const pool = {
		memberDir: () => memberDir,
		releaseMemberDir: async (_member: string, resetDir: string) => {
			if (!releaseConfirmed) return { confirmed: false, reason: "the member session is still running" };
			if (memberDir === resetDir) memberDir = undefined;
			return { confirmed: true };
		},
		setMemberDir: async (_member: string, nextDir: string) => {
			memberDir = nextDir;
		},
	} as unknown as RackPool;
	const coord = new WorktreeCoordinator(dir, paths, pool);
	const verdict = () => needsIsolation({ root: dir, hasWriter: true });
	const lockBusy = (recordId: string, stateRoot: string): boolean => {
		try {
			acquireProjectLock(worktreeLockFile(stateRoot, recordId, paths.teamName), "exclusive")();
			return false;
		} catch {
			return true;
		}
	};
	const internalsOf = coord as unknown as {
		displacedBindings: Map<string, { release: () => void; dir: string }>;
		boundWorktrees: Map<string, { release: () => void; dir: string }>;
	};

	try {
		const first = coord.isolateFor("t-a", "w1", team, verdict());
		expect(first.isolation).toBe(true);
		if (!first.isolation) return;
		const a = first.record;
		// Pool registration points at A (the cwd switch for the first isolate landed).
		memberDir = a.path;

		const second = coord.isolateFor("t-b", "w1", team, verdict());
		expect(second.isolation).toBe(true);
		if (!second.isolation) return;
		const b = second.record;
		expect(coord.boundDirOf("w1"), "the new binding is B").toBe(b.path);
		expect(internalsOf.displacedBindings.get("w1")?.dir, "A is held as a displaced binding").toBe(a.path);
		expect(lockBusy(a.taskId, a.stateRoot ?? dir), "A's shared lock is still held by the displaced binding").toBe(true);

		// First release: pool registration still names A while the binding is B -> B is dropped and A's reset is unconfirmed.
		const firstWarn = await coord.releaseWorktree("w1");
		expect(firstWarn, "an unconfirmed release must warn instead of claiming success").toContain("could not be reset");
		expect(internalsOf.displacedBindings.get("w1")?.dir, "an unconfirmed reset keeps A's closure protected").toBe(a.path);
		expect(lockBusy(a.taskId, a.stateRoot ?? dir), "A's lock must stay held while the reset is unconfirmed").toBe(true);

		// Retry on the ghost path (no in-memory binding): the confirmed reset must now release A's displaced closure.
		releaseConfirmed = true;
		expect(await coord.releaseWorktree("w1"), "the confirmed ghost release settles").toBeUndefined();
		expect(internalsOf.displacedBindings.size, "the displaced binding must be cleared once its reset is confirmed").toBe(0);
		expect(lockBusy(a.taskId, a.stateRoot ?? dir), "A's shared lock must be acquirable after the confirmed release").toBe(false);
		expect(memberDir, "the confirmed release clears the pool registration").toBeUndefined();
	} finally {
		for (const id of ["t-a", "t-b"]) {
			if (coord.worktreeOf(id)) coord.discardWorktree(id, { force: true });
		}
		coord.releaseAllLocks();
	}
});
