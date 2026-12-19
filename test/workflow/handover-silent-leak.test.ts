/**
 * Regression test: queueHandover's silent mode (pause/team switch/shutdown persistence) must never copy a member's
 * buffered message into the boss replay queue. When silent persistence returns false, the caller keeps or re-enqueues
 * the item in the member's own buffer, so the message stays with its recipient and cannot leak to boss.
 */

import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { handoverFile } from "../../src/workflow/handover.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshProject } from "../helpers/fixture.ts";

const stubRuntimePool = (runtime: StewardRuntime): void => {
	runtime.tracker.hydrate();
	runtime.pool.setMemberDir = async () => {};
	runtime.pool.releaseMemberDir = async () => {};
	runtime.pool.setContext = async () => {};
	runtime.pool.abort = async () => {};
	runtime.pool.say = async () => {};
	runtime.pool.insert = async () => "";
};

const internalsOf = (runtime: StewardRuntime) =>
	runtime as unknown as {
		team: { members: Record<string, { department?: string }> };
		followUpBatcher: {
			enqueue(
				owner: string,
				item: { kind: "receipt"; from: string; taskId?: string; text: string },
				options?: { allowSteer?: boolean },
			): unknown;
			items(owner: string): readonly { text: string }[];
		};
		delivery: {
			handoverWaitBarrier(owner: string, department?: string, options?: { silent?: boolean }): void;
		};
	};

describe("silent handover never leaks member buffers to boss", () => {
	it("keeps a boss-direct member's buffered receipt out of replayedBoss and never delivers it to boss", () => {
		const { dir, paths, team } = freshProject("handover-silent-direct");
		hireMembers(team, paths, [{ name: "d1", codename: "Dana", role: "worker", department: "" }]);
		saveTeam(paths, team);

		const bossMsgs: string[] = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text) => {
				bossMsgs.push(text);
			},
		});
		try {
			stubRuntimePool(runtime);
			const internals = internalsOf(runtime);
			internals.followUpBatcher.enqueue(
				"d1",
				{ kind: "receipt", from: "Dana", taskId: "t-direct", text: "member-only receipt" },
				{ allowSteer: false },
			);

			internals.delivery.handoverWaitBarrier("d1", internals.team.members.d1?.department, { silent: true });

			expect(
				internals.followUpBatcher.items("d1").map((item) => item.text),
				"the boss-direct member keeps the undeliverable receipt in its own buffer",
			).toEqual(["member-only receipt"]);
			expect(runtime.peekReplayedBoss(), "silent handover must never copy the member receipt into the boss replay queue").toEqual([]);
			expect(runtime.flushFollowUps("boss"), "nothing should be left for boss to deliver").toBe(false);
			expect(bossMsgs, "the member-only receipt must never reach boss").toEqual([]);
		} finally {
			runtime.stop();
		}
	});

	it("keeps a departmental member's buffer when a silent handover write fails", () => {
		const { dir, paths, team } = freshProject("handover-silent-write-fail");
		hireMembers(team, paths, [
			{ name: "m1", codename: "Mia", role: "manager", department: "docs" },
			{ name: "w1", codename: "Wendy", role: "worker", department: "docs" },
		]);
		saveTeam(paths, team);

		const bossMsgs: string[] = [];
		const runtime = new StewardRuntime({
			cwd: dir,
			deliverToBoss: (text) => {
				bossMsgs.push(text);
			},
		});
		try {
			stubRuntimePool(runtime);
			const internals = internalsOf(runtime);
			// Corrupt the handover book so pushHandover throws inside queueHandover's silent error branch.
			writeFileSync(handoverFile(paths), "{broken");
			internals.followUpBatcher.enqueue(
				"w1",
				{ kind: "receipt", from: "Wendy", taskId: "t-docs", text: "departmental receipt" },
				{ allowSteer: false },
			);

			internals.delivery.handoverWaitBarrier("w1", internals.team.members.w1?.department, { silent: true });

			expect(
				internals.followUpBatcher.items("w1").map((item) => item.text),
				"a failed silent book write re-enqueues the receipt into the member's own buffer",
			).toEqual(["departmental receipt"]);
			expect(runtime.peekReplayedBoss(), "the failure path must not restore the member receipt into replayedBoss").toEqual([]);
			expect(runtime.flushFollowUps("boss"), "boss must have nothing to deliver after the failed silent write").toBe(false);
			expect(bossMsgs, "a failed silent write must not leak the receipt to boss").toEqual([]);
		} finally {
			writeFileSync(handoverFile(paths), JSON.stringify({ version: 1, departments: {} }));
			runtime.stop();
		}
	});
});
