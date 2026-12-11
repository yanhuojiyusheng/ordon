import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { getStatus, ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import { stewardPaths, type StewardPaths } from "../../src/project/paths.ts";
import { StatusTracker, safeStatusNote } from "../../src/workflow/status.ts";

const dirs: string[] = [];

function freshTracker(tag: string): { paths: StewardPaths; tracker: StatusTracker } {
	const dir = mkdtempSync(join(tmpdir(), `steward-idle-note-${tag}-`));
	dirs.push(dir);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const tracker = new StatusTracker(paths, DEFAULT_CONFIG, () => {}, () => {});
	return { paths, tracker };
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("status idle note: a stall warning from the finished round is cleared once the member goes idle", () => {
	let clock = 1_000_000;
	const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
	const { paths, tracker } = freshTracker("stall");
	try {
		tracker.begin("w1", "t-1");
		clock += DEFAULT_CONFIG.stallTimeoutMs + 5_000;
		const stuck = tracker.tick(clock);
		expect(stuck.map((s) => s.name), "a silent round is judged stuck first (the note comes from here)").toEqual(["w1"]);
		expect(tracker.get("w1")?.note, "the stuck note names the silence of the current round").toBe("no tokens or tools for 125s");

		tracker.finish("w1");
		clock += 1_000;
		const after = tracker.get("w1");
		expect(after?.state, "finish without an active session moves the member to idle").toBe("idle");
		// Red before the fix: the panel/status.json kept "idle · no tokens or tools for 125s", which reads as a live problem.
		expect(after?.note, "an idle member must not carry the previous round's stall warning").toBeUndefined();
		expect(getStatus(paths, "w1")?.note, "the persisted status file must agree with memory").toBeUndefined();
	} finally {
		nowSpy.mockRestore();
	}
});

it("status idle note: a final-state note handed to finish (task failure) is still kept on the idle member", () => {
	const { paths, tracker } = freshTracker("keep");
	tracker.begin("w1", "t-1");
	tracker.finish("w1", "last task failed: no settle within 30s");
	const after = tracker.get("w1");
	expect(after?.state).toBe("idle");
	expect(after?.note, "the final-state failure note stays visible on the idle member").toBe("last task failed: no settle within 30s");
	expect(getStatus(paths, "w1")?.note).toBe("last task failed: no settle within 30s");
});

it("status idle note: the stall pattern is written once and the allowlist reads it from that single source", () => {
	// Red before the fix: `safeStatusNote` re-spelled `/^(?:...|no tokens or tools for [0-9]+s)$/`, so the finish-path
	// pattern and the allowlist pattern were two copies that could drift apart (one clearing what the other rejects).
	const source = readFileSync(join(import.meta.dirname, "../../src/workflow/status.ts"), "utf8");
	// The pattern literal (not the producer template nor the comments) may be written once, inside `STALL_NOTE_RE`.
	expect((source.match(/no tokens or tools for \[0-9\]\+s/g) ?? []).length, "exactly one copy of the stall pattern").toBe(1);
	expect(source, "the source of truth is the named constant").toContain("const STALL_NOTE_RE = /^no tokens or tools for [0-9]+s$/;");
	expect(source, "the allowlist has to read that constant").toContain("STALL_NOTE_RE.test(note)");
	// Both note families must still pass: the finish path accepts them verbatim, stale or not.
	for (const note of ["no tokens or tools for 125s", "last task failed: no settle within 30s", "last task failed: no settle (idle 30s)"]) {
		expect(safeStatusNote(note), `${note} stays a legal note`).toBe(note);
	}
	expect(safeStatusNote("no tokens or tools for 0s"), "zero seconds still parses").toBe("no tokens or tools for 0s");
	expect(safeStatusNote("no tokens or tools"), "a note without a duration is not accepted").toBeUndefined();
	expect(safeStatusNote("no tokens or tools for 125s\nrm -rf /"), "multi-line notes stay rejected").toBeUndefined();
});
