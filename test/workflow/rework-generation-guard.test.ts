/**
 * Session-generation guards for ledger writes made by a member session (`verifyActorGeneration`).
 *
 * The scenario every case stages is the same-name rehire: the roster replaces member `X` with a new generation while the previous session of `X`
 * is still issuing orders, and the roster change lands between the caller's lock-free check and the ledger write. Without the in-lock recheck the
 * old session keeps reworking / settling / dispatching for a member it no longer is.
 */

import { expect, it } from "vitest";
import { loadTeam, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { buildTeam, freshGitProject, runtimeInternals, seedLedger, stubPool } from "./_ledger-fixture.ts";

/** Replace the member with the next generation on disk (the roster keeps the same name and codename, exactly like a re-hire does). */
function rehireOnDisk(paths: Parameters<typeof loadTeam>[0], name: string): void {
	const team = loadTeam(paths);
	const member = team.members[name];
	if (!member) throw new Error(`precondition: ${name} must be on the roster`);
	member.generation = (member.generation ?? 1) + 1;
	saveTeam(paths, team);
}

/** Run `onWrite` once, right before the first ledger write of the runtime hands control to the real store. */
function interposeFirstLedgerWrite(
	runtime: ReturnType<typeof runtimeInternals>,
	onWrite: () => void,
): void {
	const store = runtime.taskStore;
	const original = store.mutate.bind(store);
	let armed = true;
	store.mutate = ((mutate, options) => {
		if (armed) {
			armed = false;
			onWrite();
		}
		return original(mutate, options);
	}) as typeof store.mutate;
}

it("rework_task: a same-name rehire inside the ledger lock refuses the rework of the previous generation", async () => {
	const fixture = freshGitProject("gen-rework");
	buildTeam(fixture);
	seedLedger(fixture.paths, [
		{ taskId: "t-rew", target: "w1", assigner: "m_fix", assignerDepartment: "Fix section", state: "pending_review", text: "first round" },
	]);
	const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-gen-rework", deliverToBoss: () => {} }));
	stubPool(rt);
	rt.tasks.reloadAssignedTasks();

	// The rehire lands in the window between the entry check and the ledger transaction (exactly the cross-process interleaving a real re-hire produces).
	interposeFirstLedgerWrite(rt, () => rehireOnDisk(fixture.paths, "m_fix"));
	const result = await rt.reworkTask("m_fix", "t-rew", "second round", undefined, 1);

	expect(result.ok, `a stale generation must not activate a rework: ${JSON.stringify(result)}`).toBe(false);
	expect(result.ok === false && result.message).toMatch(/previous generation/);
	const row = readTaskLedger(fixture.paths).get("t-rew");
	expect(row?.state, "the refused rework must leave the ledger row untouched").toBe("pending_review");
	expect(row?.lastReworkText ?? "", "the refused rework must not write the new requirement").toBe("");
});

it("finish_task: a same-name rehire inside the settlement lock refuses the settlement of the previous generation", async () => {
	const fixture = freshGitProject("gen-finish");
	buildTeam(fixture);
	seedLedger(fixture.paths, [
		{ taskId: "t-fin", target: "w1", assigner: "m_fix", assignerDepartment: "Fix section", state: "pending_review", reportedDone: true, text: "delivered" },
	]);
	const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-gen-finish", deliverToBoss: () => {} }));
	stubPool(rt);
	rt.tasks.reloadAssignedTasks();

	interposeFirstLedgerWrite(rt, () => rehireOnDisk(fixture.paths, "m_fix"));
	const result = await rt.finishTask("m_fix", "t-fin", { actorGeneration: 1 });

	expect(result.ok, `a stale generation must not settle a ticket: ${JSON.stringify(result)}`).toBe(false);
	expect(result.message).toMatch(/previous generation/);
	expect(readTaskLedger(fixture.paths).has("t-fin"), "the refused settlement must leave the ledger row in place").toBe(true);
});

it("wrap-up: a partial root cleanup never claims Auto-cleaned and reports the failures", async () => {
	const fixture = freshGitProject("gen-wrapup");
	buildTeam(fixture);
	const warnings: string[] = [];
	const rt = runtimeInternals(
		new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-gen-wrapup", deliverToBoss: () => {}, onWarning: (message: string) => warnings.push(message) }),
	);
	stubPool(rt);
	rt.pruneWorktrees = (() => ({
		ok: false,
		prunedIds: ["t-gone"],
		prunedBranches: [],
		prunedLocks: [],
		kept: [],
		keptOrphanBranches: [],
		failed: ["t-old: git log probe failed (the branch state cannot be confirmed)"],
		message: "partial",
	})) as typeof rt.pruneWorktrees;
	const root = await rt.createTask("boss", "root goal for the wrap-up receipt", undefined, "user");
	const result = await rt.finishTask("boss", root.taskId);

	expect(result.ok, `the root ticket itself must still settle: ${JSON.stringify(result)}`).toBe(true);
	expect(result.message, "a partial cleanup must never read as a completed auto-clean").not.toMatch(/Auto-cleaned/);
	expect(result.message).toMatch(/could not be completed/);
	expect(warnings.join("\n")).toMatch(/could not be completed/);
});
