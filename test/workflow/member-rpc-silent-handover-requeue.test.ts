/**
 * Regression test: a paused member's manager receipt must not be silently dropped when the silent handover book write
 * fails (queueHandover returns false). The receipt is re-queued in the member's own follow-up buffer for delivery after
 * resume and never leaks to boss.
 */

import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { handoverFile } from "../../src/workflow/handover.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject } from "../helpers/fixture.ts";
import { runtimeInternals } from "./_ledger-fixture.ts";

it("member-rpc-silent-requeue: paused manager receipt is re-queued in the member buffer when the silent handover fails", async () => {
	const { dir, paths, team } = freshProject("member-rpc-silent-requeue");
	hireMembers(team, paths, [
		{ name: "m1", codename: "Mia", role: "manager", department: "Research" },
		{ name: "w1", codename: "Alex", role: "worker", department: "Research" },
	]);
	saveTeam(paths, team);

	const warnings: string[] = [];
	const bossMsgs: string[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: (text) => {
			bossMsgs.push(text);
		},
		onWarning: (message) => {
			warnings.push(message);
		},
	});
	try {
		runtime.tracker.hydrate();
		runtime.pool.setMemberDir = async () => {};
		runtime.pool.releaseMemberDir = async () => {};
		runtime.pool.setContext = async () => {};
		runtime.pool.abort = async () => {};
		runtime.pool.say = async () => {};
		runtime.pool.insert = async () => "";

		const loaded = runtime.reload().members.m1!;
		const generation = loaded.generation ?? 1;
		runtime.tracker.begin("m1");
		await runtime.pauseWork();

		// Corrupt the handover book so the silent handover write fails and queueHandover returns false.
		writeFileSync(handoverFile(paths), "{broken");
		await runtimeInternals(runtime).delivery.replyToManager({ name: "m1", generation }, "receipt: paused write failure");

		const buffered = (
			runtime as unknown as {
				followUpBatcher: { items(owner: string): readonly { text?: string; kind?: string; from?: string }[] };
			}
		).followUpBatcher.items("m1");
		expect(buffered, "the failed silent handover must leave the receipt in the member's own buffer").toHaveLength(1);
		expect(buffered[0]?.kind).toBe("receipt");
		expect(buffered[0]?.from).toBe("steward");
		expect(buffered[0]?.text).toContain("receipt: paused write failure");
		expect(warnings.join("\n")).toContain("re-queued");
		expect(runtimeInternals(runtime).delivery.flushFollowUps("boss"), "boss must not receive the member's receipt").toBe(false);
		expect(bossMsgs).toEqual([]);
	} finally {
		writeFileSync(handoverFile(paths), JSON.stringify({ version: 1, departments: {} }));
		runtime.stop();
	}
});
