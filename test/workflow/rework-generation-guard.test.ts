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
import { type PendingEntry, buildTeam, freshGitProject, runtimeInternals, seedLedger, stubPool } from "./_ledger-fixture.ts";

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

it("create_task: a same-name rehire inside the ledger write refuses the dispatch of the previous generation", async () => {
	const fixture = freshGitProject("gen-insert");
	buildTeam(fixture);
	const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-gen-insert", deliverToBoss: () => {} }));
	stubPool(rt);
	rt.tasks.reloadAssignedTasks();

	interposeFirstLedgerWrite(rt, () => rehireOnDisk(fixture.paths, "m_fix"));
	await expect(
		rt.tasks.insert("w2", "[from Lao Zhou] align the README with the code", { assigner: "m_fix", actorGeneration: 1, taskId: "t-gen-insert" }),
	).rejects.toThrow(/previous generation/);

	expect(readTaskLedger(fixture.paths).has("t-gen-insert"), "the refused dispatch must not write a ledger row").toBe(false);
	expect(rt.pending.has("t-gen-insert"), "the refused dispatch must not register a pending turn").toBe(false);
});

it("update_task: a same-name rehire inside the ledger lock refuses the edit of the previous generation", async () => {
	const fixture = freshGitProject("gen-update");
	buildTeam(fixture);
	seedLedger(fixture.paths, [
		{ taskId: "t-upd", target: "w1", assigner: "m_fix", assignerDepartment: "Fix section", state: "active", text: "original goal" },
	]);
	const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-gen-update", deliverToBoss: () => {} }));
	stubPool(rt);
	rt.tasks.reloadAssignedTasks();

	interposeFirstLedgerWrite(rt, () => rehireOnDisk(fixture.paths, "m_fix"));
	const result = await rt.tasks.updateTask("m_fix", "t-upd", { goal: "rewritten goal" }, 1);

	expect(result.ok, `a stale generation must not rewrite a ticket: ${JSON.stringify(result)}`).toBe(false);
	expect(result.ok === false && result.message).toMatch(/previous generation/);
	const row = readTaskLedger(fixture.paths).get("t-upd");
	expect(row?.text, "the refused edit must leave the requirement untouched").toBe("original goal");
});

it("finish_task: a stage-1 stale-generation refusal echoes the refusal instead of 'retry later'", async () => {
	const fixture = freshGitProject("gen-finish-wording");
	buildTeam(fixture);
	seedLedger(fixture.paths, [
		{ taskId: "t-fin-wording", target: "w1", assigner: "m_fix", assignerDepartment: "Fix section", state: "active", text: "delivered" },
	]);
	const rt = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-gen-finish-wording", deliverToBoss: () => {} }));
	stubPool(rt);
	rt.tasks.reloadAssignedTasks();
	// `cancelled` always walks the stage-1 abort probe (a ledger write before the row is deleted), which is where the in-lock generation recheck sits.
	const livePending: PendingEntry = {
		taskId: "t-fin-wording",
		target: "w1",
		assigner: "m_fix",
		text: "delivered",
		cancellation: new AbortController(),
		generation: 1,
		sender: "m_fix",
		acceptedAt: Date.now() - 2_000,
		started: { at: Date.now() - 1_000 },
		dirReady: true,
	};
	rt.pending.set("t-fin-wording", livePending);

	interposeFirstLedgerWrite(rt, () => rehireOnDisk(fixture.paths, "m_fix"));
	const result = await rt.finishTask("m_fix", "t-fin-wording", { outcome: "cancelled", actorGeneration: 1 });

	expect(result.ok, `a stale generation must not settle a ticket: ${JSON.stringify(result)}`).toBe(false);
	expect(result.ok === false && result.message).toMatch(/previous generation/);
	expect(result.ok === false && result.message, "a stale generation must not be told to retry a check it can never pass").not.toMatch(/retry later/);
	expect(result.ok === false && result.message).toMatch(/Settlement refused/);
	expect((result.ok === false ? result.messageZh : undefined) ?? "", "the Chinese original must ride along for a zh card").toContain("上一代");
	expect(readTaskLedger(fixture.paths).has("t-fin-wording"), "the refused settlement must leave the ledger row in place").toBe(true);
});
