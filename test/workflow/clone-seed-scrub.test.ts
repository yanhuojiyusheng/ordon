import { expect, it } from "vitest";
import { scrubInjectedText } from "../../src/workflow/clone-seed.ts";

it("clone-seed/scrub: an inline mention of the injection header must not truncate the body", () => {
	// A session body may discuss the status block itself; the header only opens a real block when it starts a line.
	const raw = [
		"The tail block opens with [STEWARD ACTIVE role=worker] in prose, with no closing tag on this line.",
		"Important body line that must survive the scrub.",
		"Another important body line.",
	].join("\n");
	const out = scrubInjectedText(raw);
	expect(out.includes("The tail block opens with"), "the line that carries the inline mention must be kept").toBe(true);
	expect(out.includes("Important body line that must survive the scrub."), "text after the inline mention must not be truncated").toBe(true);
	expect(out.includes("Another important body line."), "the rest of the body must not be truncated").toBe(true);
});

it("clone-seed/scrub: an unterminated header line still opens a block only at line start", () => {
	const raw = "We only write [STEWARD ACTIVE without brackets in prose.\nBody after the bare mention must stay.\n";
	const out = scrubInjectedText(raw);
	expect(out.includes("Body after the bare mention must stay."), "a bare inline header fragment must not swallow the rest").toBe(true);

	// A genuine trailing block (header at line start, no closing tag) is stripped to end of text.
	const trailing = "Prefix body kept.\n[STEWARD ACTIVE team=2 tasks=1]\n[TEAM]\n[BOARD]\nleak";
	const scrubbed = scrubInjectedText(trailing);
	expect(scrubbed.includes("Prefix body kept."), "content before the trailing block must be kept").toBe(true);
	expect(scrubbed.includes("[STEWARD ACTIVE") || scrubbed.includes("[TEAM]"), `the trailing block must be stripped: ${JSON.stringify(scrubbed)}`).toBe(false);
});

it("clone-seed/scrub: a closed injection block at line start is stripped while text after it survives", () => {
	const raw = "Before block.\n[STEWARD ACTIVE paused=yes]\n[TEAM]\n[BOARD] hidden payload\n[/STEWARD ACTIVE]\nAfter block.";
	const out = scrubInjectedText(raw);
	expect(out.includes("Before block."), "text before the block must be kept").toBe(true);
	expect(out.includes("After block."), "text after the closing tag must be kept").toBe(true);
	expect(out.includes("hidden payload") || out.includes("[TEAM]"), `the block body must be stripped: ${JSON.stringify(out)}`).toBe(false);
});

it("clone-seed/scrub: a CRLF injection block is recognized at line start and stripped", () => {
	const raw = "Keep this.\r\n[STEWARD ACTIVE team=1]\r\n[TEAM] payload\r\n";
	const out = scrubInjectedText(raw);
	expect(out, `the CRLF block must be stripped to its prefix: ${JSON.stringify(out)}`).toBe("Keep this.");
});
