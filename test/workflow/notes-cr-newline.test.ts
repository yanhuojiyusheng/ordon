import { expect, it } from "vitest";
import { formatNumberedNotes, NOTES_TRIM_NOTICE, parseNoteEntries, prependBoundedNoteEntries } from "../../src/workflow/report.ts";

it("notes: lone CR and Unicode line separators round-trip through numbered formatting and parsing", () => {
	const single = prependBoundedNoteEntries([], "first\rsecond", 100);
	expect(single.text).toBe("1. first\n   second\n");
	expect(parseNoteEntries(single.text)).toEqual(["first\nsecond"]);

	expect(parseNoteEntries("1. a\r2. b")).toEqual(["a", "b"]);
	expect(parseNoteEntries("1. a\r\n2. b")).toEqual(["a", "b"]);
	expect(parseNoteEntries(formatNumberedNotes(["x\ry"]))).toEqual(["x\ny"]);

	const unicode = prependBoundedNoteEntries([], "a\u2028b\u2029c", 100);
	expect(unicode.text).toBe("1. a\n   b\n   c\n");
	expect(parseNoteEntries(unicode.text)).toEqual(["a\nb\nc"]);
});

it("notes: existing numbered notes keep prepending and trimming after lone CR input", () => {
	const firstOld = `first old ${"x".repeat(40)}`;
	const secondOld = `second old ${"x".repeat(40)}`;
	const thirdOld = `third old ${"x".repeat(40)}`;
	const existing = parseNoteEntries(`1. ${firstOld}\r2. ${secondOld}\r3. ${thirdOld}\r`);
	expect(existing).toEqual([firstOld, secondOld, thirdOld]);

	const kept = prependBoundedNoteEntries(existing, "new\rline", 1_000);
	expect(kept.trimmed).toBe(false);
	expect(kept.entries).toEqual(["new\nline", firstOld, secondOld, thirdOld]);
	expect(kept.text).toBe(`1. new\n   line\n2. ${firstOld}\n3. ${secondOld}\n4. ${thirdOld}\n`);
	expect(parseNoteEntries(kept.text)).toEqual(["new\nline", firstOld, secondOld, thirdOld]);

	const cap = `${formatNumberedNotes(["new\nline", firstOld], true)}\n`.length;
	const trimmed = prependBoundedNoteEntries(existing, "new\rline", cap);
	expect(trimmed.trimmed).toBe(true);
	expect(trimmed.entries).toEqual(["new\nline", firstOld]);
	expect(trimmed.text.length).toBeLessThanOrEqual(cap);
	expect(trimmed.text.includes(NOTES_TRIM_NOTICE)).toBe(true);
	expect(parseNoteEntries(trimmed.text)).toEqual(["new\nline", firstOld]);

	const legacy = prependBoundedNoteEntries(["old\rtext"], "new", 100);
	expect(legacy.entries).toEqual(["new", "old\ntext"]);
	expect(parseNoteEntries(legacy.text)).toEqual(["new", "old\ntext"]);
});

it("notes: plain text with CR stays a single unnumbered entry and is not misnumbered", () => {
	expect(parseNoteEntries("plain\rtext")).toEqual(["plain\ntext"]);
	expect(parseNoteEntries("a note mentions 2. items\rwith CR")).toEqual(["a note mentions 2. items\nwith CR"]);
	expect(parseNoteEntries("plain text")).toEqual(["plain text"]);
});
