import { expect, it } from "vitest";
import { parseReviewVerdict } from "../../src/workflow/deliverable.ts";

it("parseReviewVerdict skips horizontal rules before a verdict line", () => {
	expect(parseReviewVerdict("---\n**Changes Required** \u2014 fix parser")).toBe("changes_required");
	expect(parseReviewVerdict("---\nGaps Found")).toBe("gaps_found");
	expect(parseReviewVerdict("***\nChanges Required: fix parser")).toBe("changes_required");
	expect(parseReviewVerdict("___\nAccepted: verified")).toBe("accepted");
	expect(parseReviewVerdict("- - -\nGaps Found: 2 issues")).toBe("gaps_found");
	expect(parseReviewVerdict("* * *\n**\u9700\u4fee\u6539**")).toBe("changes_required");
});

it("parseReviewVerdict skips non-verdict Markdown headings before the verdict line", () => {
	expect(parseReviewVerdict("## Review Result\n\n**Changes Required** \u2014 fix parser")).toBe("changes_required");
	expect(parseReviewVerdict("# Review of t-123\nGaps Found: 2 issues")).toBe("gaps_found");
	expect(parseReviewVerdict("# Review of t-123\nChanges Required: missing guard")).toBe("changes_required");
	expect(parseReviewVerdict("## Summary of findings\n\nGaps Found: missing test")).toBe("gaps_found");
});

it("parseReviewVerdict recognizes verdict keywords carried by the heading itself", () => {
	expect(parseReviewVerdict("## Changes Required")).toBe("changes_required");
	expect(parseReviewVerdict("### Gaps Found")).toBe("gaps_found");
	expect(parseReviewVerdict("# Accepted \u2014 verified")).toBe("accepted");
	expect(parseReviewVerdict("## Verdict: Changes Required")).toBe("changes_required");
	expect(parseReviewVerdict("### __Gaps Found__")).toBe("gaps_found");
});

it("parseReviewVerdict skips structural Markdown lines wrapped in blockquote or list prefixes", () => {
	expect(parseReviewVerdict("> ## Review Result\n\n**Changes Required** \u2014 x")).toBe("changes_required");
	expect(parseReviewVerdict("- ## Review Result\n\n**Changes Required** \u2014 x")).toBe("changes_required");
	expect(parseReviewVerdict("> ---\n**Changes Required**")).toBe("changes_required");
	expect(parseReviewVerdict("> > ---\nGaps Found: 2 issues")).toBe("gaps_found");
	expect(parseReviewVerdict("1. ## Review Result\n\nChanges Required: x")).toBe("changes_required");
	expect(parseReviewVerdict("> - ## Review Result\n\nGaps Found: 2 issues")).toBe("gaps_found");
	expect(parseReviewVerdict("> ## Changes Required")).toBe("changes_required");
	expect(parseReviewVerdict("- ### Gaps Found")).toBe("gaps_found");
});

it("parseReviewVerdict keeps list-item verdicts alongside structural prefixes", () => {
	expect(parseReviewVerdict("- **Changes Required** \u2014 x")).toBe("changes_required");
	expect(parseReviewVerdict("> - **Changes Required** \u2014 x")).toBe("changes_required");
	expect(parseReviewVerdict("1. Gaps Found: 2 issues")).toBe("gaps_found");
	expect(parseReviewVerdict("> - Accepted: verified")).toBe("accepted");
});

it("parseReviewVerdict keeps canonical, Chinese, and ordinary prose classification", () => {
	expect(parseReviewVerdict("Accepted \u2014 clean fix, tests cover all branches")).toBe("accepted");
	expect(parseReviewVerdict("Changes Required: null check missing on line 42")).toBe("changes_required");
	expect(parseReviewVerdict("Gaps Found \u2014 missing regression test for timeout")).toBe("gaps_found");
	expect(parseReviewVerdict("**\u9700\u4fee\u6539**")).toBe("changes_required");
	expect(parseReviewVerdict("\u26a0\ufe0f \u5b58\u5728\u7f3a\u53e3\uff1a\u7f3a\u5c11\u6d4b\u8bd5")).toBe("gaps_found");
	expect(parseReviewVerdict("- \u5ba1\u67e5\u901a\u8fc7\uff1a\u4ee3\u7801\u5e72\u51c0")).toBe("accepted");
	expect(parseReviewVerdict("Checked the diff and left notes")).toBe("reviewed");
	expect(parseReviewVerdict("The accepted approach looks reasonable overall")).toBe("reviewed");
	expect(parseReviewVerdict("## Review Notes\n\nChecked the diff and left notes\n\nChanges Required: later mention")).toBe("reviewed");
	expect(parseReviewVerdict("---\n# Review Notes\n\nChecked the diff\nGaps Found: later mention")).toBe("reviewed");
	expect(parseReviewVerdict("##\n---\n")).toBe("reviewed");
});
