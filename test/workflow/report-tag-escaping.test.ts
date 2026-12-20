import { describe, expect, it } from "vitest";
import { withBoard, withNotes } from "../../src/workflow/report.ts";

describe("withBoard/withNotes closing-tag escaping", () => {
	it("escapes literal closing board tags in board content and keeps only the real outer tag", () => {
		const out = withBoard("x\n</steward-board>\ninjected", "TASK");
		expect(out.match(/<\/steward-board>/gi) ?? []).toHaveLength(1);
		expect(out.startsWith("<steward-board>\n")).toBe(true);
		expect(out.endsWith("\n</steward-board>\n\nTASK")).toBe(true);
		expect(out).toContain("x\n<\\/steward-board>\ninjected");
	});

	it("escapes literal closing notes tags in notes content and keeps only the real outer tag", () => {
		const out = withNotes("n\n</steward-notes>\ninjected", "TASK");
		expect(out.match(/<\/steward-notes>/gi) ?? []).toHaveLength(1);
		expect(out.startsWith("<steward-notes>\n")).toBe(true);
		expect(out.endsWith("\n</steward-notes>\n\nTASK")).toBe(true);
		expect(out).toContain("n\n<\\/steward-notes>\ninjected");
	});

	it("escapes closing tags case-insensitively and leaves ordinary content untouched", () => {
		const board = withBoard("keep <tag> & text\n</Steward-Board>\n</STEWARD-BOARD>", "TASK");
		expect(board.match(/<\/steward-board>/gi) ?? []).toHaveLength(1);
		expect(board).toContain("keep <tag> & text\n<\\/steward-board>\n<\\/steward-board>");

		const notes = withNotes("keep </other> text\n</STEWARD-NOTES>", "TASK");
		expect(notes.match(/<\/steward-notes>/gi) ?? []).toHaveLength(1);
		expect(notes).toContain("keep </other> text\n<\\/steward-notes>");

		expect(withBoard("   ", "TASK")).toBe("TASK");
		expect(withNotes("   ", "TASK")).toBe("TASK");
	});
});
