/**
 * Path domain: reading a v1 legacy run snapshot must isolate a single member whose directory escapes `members/`.
 *
 * `liftLegacyJournal` used to compute the deliverable report path eagerly, so one `members/<dir>` symlink pointing outside
 * made the whole snapshot read throw (`MemberPathEscapeError`): every other live row looked like "the ledger is corrupt".
 * The read now succeeds, the other rows stay readable, and exactly one diagnostic names the skipped report path.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { freshProject, trackTempDir } from "../helpers/fixture.ts";
import { buildTeam, memberOf, snapshotV1Ledger } from "./_ledger-fixture.ts";

it("task-store: one member dir behind an outside symlink does not collapse the v1 legacy snapshot read", () => {
	const fixture = freshProject("v1-member-escape");
	buildTeam(fixture);

	const victim = trackTempDir(mkdtempSync(join(tmpdir(), "steward-v1-victim-")));
	writeFileSync(join(victim, "keep.txt"), "must survive\n");
	const normal = ["w1", "m_fix"] as const;
	for (const name of normal) {
		mkdirSync(dirname(memberOf(fixture.team, name).sessionFile), { recursive: true });
	}
	const badDir = dirname(memberOf(fixture.team, "w2").sessionFile);
	rmSync(badDir, { recursive: true, force: true });
	symlinkSync(victim, badDir);

	const row = (taskId: string, target: string) => ({
		taskId,
		target,
		state: "active",
		text: `Task body for ${taskId}`,
		acceptedAt: 1,
		generation: 1,
		sender: "boss",
	});
	writeFileSync(
		fixture.paths.tasks,
		snapshotV1Ledger([row("t-good-one", "w1"), row("t-bad-dir", "w2"), row("t-good-two", "m_fix")]),
		"utf8",
	);

	const faults: string[] = [];
	const disk = readTaskLedger(fixture.paths, { onSnapshotFault: (message) => faults.push(message) });

	expect(disk.get("t-good-one")?.text, "the first normal row must stay readable").toBe("Task body for t-good-one");
	expect(disk.get("t-good-two")?.text, "the second normal row must stay readable").toBe("Task body for t-good-two");
	expect(disk.get("t-good-one")?.reportPath, "normal rows still carry their deliverable path").toBe(
		join(dirname(memberOf(fixture.team, "w1").sessionFile), "deliverables", "t-good-one.md"),
	);
	expect(disk.get("t-bad-dir"), "the escaped row is skipped instead of taking the whole snapshot down").toBe(undefined);
	expect(faults.length, `exactly one diagnostic for the escaped member dir, got: ${faults.join(" | ")}`).toBe(1);
	expect(faults[0]).toContain("t-bad-dir");
	expect(faults[0]).toMatch(/members root/i);
	expect(faults[0], "the diagnostic must name the bad member directory, not claim the ledger is corrupt").toContain("w2");
	expect(faults[0]).not.toMatch(/corrupt|assigned-tasks\.json changed/i);

	// Repairing the directory must bring the skipped row back on the next read (nothing was dropped from disk).
	rmSync(badDir, { force: true });
	mkdirSync(badDir, { recursive: true });
	const reloaded = readTaskLedger(fixture.paths);
	expect(reloaded.get("t-bad-dir")?.text, "a later read after the repair restores the full row set").toBe("Task body for t-bad-dir");
	expect(reloaded.get("t-bad-dir")?.reportPath, "the repaired row resolves its deliverable path again").toBe(
		join(badDir, "deliverables", "t-bad-dir.md"),
	);
	expect(existsSync(join(victim, "keep.txt")), "the outside target must be untouched").toBe(true);
});
