import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import type { MemberStatus } from "../../src/team/types.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam, setStatus } from "../../src/team/team.ts";
import {
	LEGACY_NOTE_DEAD,
	LEGACY_NOTE_INTERRUPTED,
	LEGACY_NOTE_PAUSED,
	LEGACY_NOTE_STOPPED,
	NOTE_CANCELLED,
	NOTE_DEAD,
	NOTE_INTERRUPTED,
	NOTE_PAUSED,
	NOTE_EN_ALIASES,
	NOTE_STOPPED,
	StatusTracker,
	redactStatus,
	safeStatusNote,
} from "../../src/workflow/status.ts";

const NOTE_CASES: Array<[label: string, note: string]> = [
	["new English stopped", NOTE_STOPPED],
	["new English paused", NOTE_PAUSED],
	["new English interrupted", NOTE_INTERRUPTED],
	["new English dead", NOTE_DEAD],
	["new English cancelled", NOTE_CANCELLED],
	["legacy zh stopped", LEGACY_NOTE_STOPPED],
	["legacy zh paused", LEGACY_NOTE_PAUSED],
	["legacy zh interrupted", LEGACY_NOTE_INTERRUPTED],
	["legacy zh dead", LEGACY_NOTE_DEAD],
	...NOTE_EN_ALIASES.map((note): [string, string] => [`other English wording batch ${note}`, note]),
];

function freshTracker(tag: string, seed?: MemberStatus): { dir: string; tracker: StatusTracker } {
	const dir = mkdtempSync(join(tmpdir(), `steward-note-${tag}-`));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "" }]);
	saveTeam(paths, team);
	if (seed) setStatus(paths, seed);
	const tracker = new StatusTracker(
		paths,
		{ ...DEFAULT_CONFIG, stallTimeoutMs: 60_000 },
		() => {},
		() => {},
	);
	return { dir, tracker };
}

it("status-note whitelist keeps both directions: new English constants and pre-Phase5 legacy Chinese entries pass, and redactStatus never drops the note", () => {
	for (const [label, note] of NOTE_CASES) {
		expect(safeStatusNote(note), `${label} must still pass the whitelist`).toBe(note);
		const redacted = redactStatus({
			name: "w1",
			state: "idle",
			lastEventAt: 1,
			currentTool: "bash: export TOKEN=…",
			lastText: "raw model text",
			note,
		});
		expect(redacted.note, `${label} must not be silently dropped by redactStatus`).toBe(note);
		expect("currentTool" in redacted, `${label}: redaction must still drop currentTool`).toBe(false);
		expect("lastText" in redacted, `${label}: redaction must still drop lastText`).toBe(false);
	}
	expect(safeStatusNote("cancelled by user"), "unknown copy must still be rejected").toBeUndefined();
	expect(safeStatusNote("last task failed"), "the existing English summary keeps passing").toBe("last task failed");
	// The producer `runtime-tasks.ts:2149/:4776` writes the literal "cancelled"; this pins the literal once so the constant cannot drift from the producer.
	const cancelled = "cancelled";
	expect(safeStatusNote(cancelled), "the producer cancelled literal must pass (otherwise finish falls back to last task failed and loses the note)").toBe(cancelled);
	expect(redactStatus({ name: "w1", state: "idle", lastEventAt: 1, note: cancelled }).note, "cancelled must be kept verbatim through redactStatus").toBe(cancelled);
});

it("status-note producers switched to English: markPaused/markDead/interrupt downgrade/stop all write English constants, while legacy Chinese can still be read and cleared", () => {
	const live = freshTracker("prod");
	try {
		const tracker = live.tracker;
		tracker.begin("w1");
		const paused = tracker.markPaused("w1");
		expect(paused.note, `markPaused must write the English constant, actual: ${JSON.stringify(paused.note)}`).toBe(NOTE_PAUSED);
		tracker.begin("w1");
		expect(tracker.get("w1")?.note, "begin must clear the old note").toBeUndefined();
		tracker.markDead("w1");
		expect(tracker.get("w1")?.note, `markDead must write the English constant, actual: ${JSON.stringify(tracker.get("w1")?.note)}`).toBe(NOTE_DEAD);
	} finally {
		rmSync(live.dir, { recursive: true, force: true });
	}

	// Interrupted discount: a legacy running entry becomes interrupted through hydrate, writing the English diagnostic copy.
	const legacyRunning = freshTracker("hydrate", {
		name: "w1",
		state: "running",
		lastEventAt: Date.now() - 600_000,
		runStartedAt: Date.now() - 600_000,
		currentTool: "bash",
	});
	try {
		const tracker = legacyRunning.tracker;
		const status = tracker.get("w1");
		expect(status?.state, "precondition: the stale running state on disk must be read back").toBe("running");
		tracker.hydrate();
		expect(tracker.get("w1")?.state, "the stale running state must become interrupted").toBe("interrupted");
		expect(tracker.get("w1")?.note, `the interrupt copy must use the English constant, actual: ${JSON.stringify(tracker.get("w1")?.note)}`).toBe(NOTE_INTERRUPTED);
	} finally {
		rmSync(legacyRunning.dir, { recursive: true, force: true });
	}

	// finish: an explicit note goes through the allowlist; the sessionStopped branch clears paused/interrupted/dead leftovers together (recognizing both old and new copy).
	const stops = freshTracker("stop");
	try {
		const tracker = stops.tracker;
		const paths = stewardPaths(stops.dir);
		for (const stale of [LEGACY_NOTE_PAUSED, LEGACY_NOTE_INTERRUPTED, LEGACY_NOTE_DEAD, NOTE_PAUSED, NOTE_INTERRUPTED, NOTE_DEAD]) {
			setStatus(paths, { name: "w1", state: "interrupted", lastEventAt: Date.now(), note: stale });
			tracker.drop("w1");
			tracker.hydrate();
			expect(tracker.get("w1")?.note, `precondition: the on-disk ${stale} must be read back`).toBe(stale);
			tracker.finish("w1", undefined, true);
			const after = tracker.get("w1");
			expect(after?.state, `${stale}: the sessionStopped branch must settle to idle`).toBe("idle");
			expect(after?.note, `${stale}: paused/interrupted/dead leftovers must be cleared (both old and new copy are recognised)`).toBeUndefined();
		}
		tracker.begin("w1");
		tracker.finish("w1", NOTE_CANCELLED, true);
		expect(tracker.get("w1")?.note, `cancelled must survive finish verbatim (no fallback to last task failed)`).toBe(NOTE_CANCELLED);
		tracker.begin("w1");
		tracker.finish("w1", NOTE_STOPPED, true);
		expect(tracker.get("w1")?.note, `the note after stop must be ${NOTE_STOPPED}`).toBe(NOTE_STOPPED);
		expect(tracker.get("w1")?.state, "the state after stop must be idle").toBe("idle");
	} finally {
		rmSync(stops.dir, { recursive: true, force: true });
	}
});

it("markAlive preserves the paused note on interrupted members and only clears notes when recovering from dead", () => {
	const live = freshTracker("recover-note");
	try {
		const tracker = live.tracker;
		tracker.begin("w1");
		tracker.markPaused("w1");
		tracker.markAlive("w1");
		expect(tracker.get("w1")?.state, "a paused member stays interrupted after recovery").toBe("interrupted");
		expect(tracker.get("w1")?.note, "markAlive must not wipe the paused note").toBe(NOTE_PAUSED);

		tracker.markDead("w1");
		tracker.markAlive("w1");
		const after = tracker.get("w1");
		expect(after?.state, "a dead member returns to idle after recovery").toBe("idle");
		expect(after?.note, "the dead note is cleared after recovery").toBeUndefined();
	} finally {
		rmSync(live.dir, { recursive: true, force: true });
	}
});
