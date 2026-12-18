/**
 * Regression test: a manager receipt must be stored under the canonical (trimmed) department key even when a legacy
 * roster member carries whitespace around `member.department` (e.g. " Research "). Otherwise the handover book key
 * diverges from the canonical department name and the receipt can never be read, replayed, or cleaned up.
 */

import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import {
	acknowledgeHandover,
	backlog,
	handoverFile,
	push as pushHandover,
	readHandover,
	removeHandoverByTaskId,
} from "../../src/workflow/handover.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject } from "../helpers/fixture.ts";
import { runtimeInternals } from "./_ledger-fixture.ts";

const tick = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

it("manager-receipt-department-normalization: a legacy whitespace department still lands in the canonical handover book", async () => {
	const { dir, paths, team } = freshProject("manager-receipt-dept-norm");
	hireMembers(team, paths, [
		{ name: "m1", codename: "Mia", role: "manager", department: "Research" },
		{ name: "w1", codename: "Alex", role: "worker", department: "Research" },
	]);
	// Legacy roster data: the department card is canonical "Research" while the member entry still carries padding.
	team.members.m1!.department = " Research ";
	saveTeam(paths, team);

	const inserts: { name: string; text: string }[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => {},
	});
	try {
		runtime.tracker.hydrate();
		runtime.pool.setMemberDir = async () => {};
		runtime.pool.releaseMemberDir = async () => {};
		runtime.pool.setContext = async () => {};
		runtime.pool.abort = async () => {};
		runtime.pool.say = async () => {};
		runtime.pool.insert = async (name, text) => {
			inserts.push({ name, text });
			return "";
		};

		// Loading normalizes the legacy whitespace department to the canonical name, so the paused replies land in the canonical book.
		const loaded = runtime.reload().members.m1!;
		expect(loaded.department, "loadTeam must normalize legacy member.department to the canonical department").toBe("Research");
		const generation = loaded.generation ?? 1;

		// Pause the manager so replyToManagerForHost takes the silent durable handover branch.
		runtime.tracker.begin("m1");
		await runtime.pauseWork();
		expect(runtime.tracker.get("m1")?.state, "m1 must be interrupted after pauseWork").toBe("interrupted");

		const delivery = runtimeInternals(runtime).delivery;
		await delivery.replyToManager({ name: "m1", generation }, "receipt: first paused reply");
		await delivery.replyToManager({ name: "m1", generation }, "receipt: second paused reply");

		// Backlog and read must find the receipts under the canonical department, never the raw whitespace key.
		expect(backlog(paths), "backlog must report only the canonical department key").toEqual([
			{ department: "Research", count: 2, vacated: [] },
		]);
		const persistedDepartments = Object.keys(
			(JSON.parse(readFileSync(handoverFile(paths), "utf8")) as { departments: Record<string, unknown> }).departments,
		);
		expect(persistedDepartments, "no handover entry may be written under the raw whitespace key").toEqual(["Research"]);

		const stored = readHandover(paths, "Research");
		expect(stored, "canonical read must return both pause-stored receipts").toHaveLength(2);
		expect(stored.map((item) => item.text).join("\n")).toContain("receipt: first paused reply");
		expect(stored.map((item) => item.text).join("\n")).toContain("receipt: second paused reply");
		expect(stored.every((item) => item.kind === "receipt" && item.from === "steward" && item.to === "m1")).toBe(true);

		// Explicit remove by canonical key: acknowledge one receipt, then remove a task-tagged stale entry by task id.
		const second = stored.find((item) => item.text.includes("receipt: second paused reply"))!;
		expect(acknowledgeHandover(paths, "Research", second.id), "acknowledge must remove by canonical department").toBe(true);
		expect(readHandover(paths, "Research"), "only the remaining receipt stays in the canonical book").toHaveLength(1);
		pushHandover(paths, "Research", {
			kind: "receipt",
			from: "w1",
			to: "m1",
			taskId: "task-stale-legacy",
			text: "receipt: stale task entry",
		});
		expect(removeHandoverByTaskId(paths, "Research", "task-stale-legacy"), "removeHandoverByTaskId must clean the canonical book").toBe(1);
		expect(readHandover(paths, "Research")).toHaveLength(1);

		// Replay: resume the paused manager; the remaining receipt must be delivered from the canonical book and then acked.
		const resumed = await runtime.resumeWork();
		expect(resumed.ok, "resumeWork must succeed").toBe(true);
		await tick();
		expect(
			inserts.some((item) => item.name === "m1" && item.text.includes("receipt: first paused reply")),
			`the paused receipt must replay to m1 after resume, actual inserts: ${JSON.stringify(inserts)}`,
		).toBe(true);
		expect(readHandover(paths, "Research"), "replay must acknowledge and clear the canonical handover entry").toHaveLength(0);
		expect(backlog(paths), "backlog must be empty after replay").toEqual([]);
	} finally {
		runtime.stop();
	}
});
