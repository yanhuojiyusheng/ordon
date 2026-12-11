import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { isUserDirectDispatch, isUserOriginLabel } from "../../src/workflow/user-origin.ts";
import { seedLedger } from "./_ledger-fixture.ts";
import { buildSampleTeam, rtOf, type TestRuntime } from "./_task-model-fixture.ts";

/** The zh renderings of the user label, spelled as escapes so these fixtures never carry a CJK literal. */
const ZH_YOU = "\u4f60";
const ZH_USER = "\u7528\u6237";

/**
 * Regression for #17: the user-direct source predicate used to accept only the zh renderings plus "user" while `queueTask`
 * persists `"you"` for a foreground dispatch. A `"you"`-labelled legacy row without lineage was then treated as an
 * unsettled sub-task of the boss root ticket and blocked closing the root forever.
 */

it("user-origin helper: every sender label the ledger can carry counts as user-direct, nothing else does", () => {
	for (const label of ["you", "user", ZH_YOU, ZH_USER, " YOU ", "You"]) {
		expect(isUserOriginLabel(label), `label ${JSON.stringify(label)} must be user-origin`).toBe(true);
	}
	for (const label of [undefined, "", "boss", "Lao Zhou", "manager", "us er"]) {
		expect(isUserOriginLabel(label), `label ${JSON.stringify(label)} must not be user-origin`).toBe(false);
	}
	// The record predicate covers both encodings: `assigner: "user"` from createTask and the label literals from queueTask.
	for (const record of [
		{ assigner: "user" },
		{ assigner: "boss", assignerLabel: "you" },
		{ assigner: "boss", assignerLabel: ZH_YOU },
		{ assigner: "boss", assignerLabel: ZH_USER },
		{ assigner: "boss", assignerLabel: "user" },
	]) {
		expect(isUserDirectDispatch(record), `record ${JSON.stringify(record)} must be user-direct`).toBe(true);
	}
	for (const record of [
		{ assigner: "boss", assignerLabel: "boss" },
		{ assigner: "m_rev", assignerLabel: "Lin" },
		{},
	]) {
		expect(isUserDirectDispatch(record), `record ${JSON.stringify(record)} must not be user-direct`).toBe(false);
	}
});

/** Seed a boss root ticket plus one open ledger row that carries no rootTaskId/parentTaskId, then try to close the root. */
const closeRootWithLegacyRow = async (
	assigner: string,
	assignerLabel: string,
): Promise<{ ok: boolean; message: string }> => {
	const dir = mkdtempSync(join(tmpdir(), "steward-user-origin-"));
	try {
		const { paths } = buildSampleTeam(dir);
		seedLedger(paths, [
			{
				taskId: "t-root",
				target: "boss",
				assigner: "user",
				assignerLabel: "user",
				rootTaskId: "t-root",
				text: "root goal: user direct dispatch",
				state: "active",
			},
			// The bug shape: `queueTask`-created row, only the label says the user dispatched it, no lineage fields.
			{
				taskId: "t-legacy",
				target: "w1",
				assigner,
				assignerLabel,
				text: "foreground follow-up",
				state: "active",
			},
		]);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} }));
		rt.pool.runTask = async () => ({ status: "done", text: "Conclusion: delivered" });
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.setContext = async () => {};
		try {
			return await rt.finishTask("boss", "t-root", { outcome: "done", summary: "root delivered" });
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

it("closing the boss root is not blocked by a lineage-less row that the user dispatched (\"you\" included)", async () => {
	for (const label of ["you", "user", ZH_YOU, ZH_USER]) {
		const fin = await closeRootWithLegacyRow("boss", label);
		expect(fin.ok, `a user-direct legacy row labelled ${JSON.stringify(label)} must not block the root close: ${fin.message}`).toBe(true);
	}
});

it("the settled-child guard still intercepts a lineage-less row a member/boss dispatched (no over-permissive fix)", async () => {
	const fin = await closeRootWithLegacyRow("boss", "boss");
	expect(!fin.ok && fin.message.includes("unsettled"), `a boss-dispatched legacy row must still block the root close: ${JSON.stringify(fin)}`).toBe(true);
	expect(fin.ok === false && fin.message.includes("t-legacy"), "the block must name the still-open child row").toBe(true);
});
