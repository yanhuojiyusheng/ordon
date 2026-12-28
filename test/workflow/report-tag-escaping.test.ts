import { describe, expect, it } from "vitest";
import { withBoard, withNotes } from "../../src/workflow/report.ts";

describe("withBoard/withNotes closing-tag escaping", () => {
	it("escapes literal closing board tags in board content and keeps only the real outer tag", () => {
		const out = withBoard("x\n</ordon-board>\ninjected", "TASK");
		expect(out.match(/<\/ordon-board>/gi) ?? []).toHaveLength(1);
		expect(out.startsWith("<ordon-board>\n")).toBe(true);
		expect(out.endsWith("\n</ordon-board>\n\nTASK")).toBe(true);
		expect(out).toContain("x\n<\\/ordon-board>\ninjected");
	});

	it("escapes literal closing notes tags in notes content and keeps only the real outer tag", () => {
		const out = withNotes("n\n</ordon-notes>\ninjected", "TASK");
		expect(out.match(/<\/ordon-notes>/gi) ?? []).toHaveLength(1);
		expect(out.startsWith("<ordon-notes>\n")).toBe(true);
		expect(out.endsWith("\n</ordon-notes>\n\nTASK")).toBe(true);
		expect(out).toContain("n\n<\\/ordon-notes>\ninjected");
	});

	it("escapes closing tags case-insensitively and leaves ordinary content untouched", () => {
		const board = withBoard("keep <tag> & text\n</Ordon-Board>\n</ORDON-BOARD>", "TASK");
		expect(board.match(/<\/ordon-board>/gi) ?? []).toHaveLength(1);
		expect(board).toContain("keep <tag> & text\n<\\/ordon-board>\n<\\/ordon-board>");

		const notes = withNotes("keep </other> text\n</ORDON-NOTES>", "TASK");
		expect(notes.match(/<\/ordon-notes>/gi) ?? []).toHaveLength(1);
		expect(notes).toContain("keep </other> text\n<\\/ordon-notes>");

		expect(withBoard("   ", "TASK")).toBe("TASK");
		expect(withNotes("   ", "TASK")).toBe("TASK");
	});
});
