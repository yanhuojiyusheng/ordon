import { expect, it } from "vitest";
import { parseReviewVerdict } from "../../src/workflow/deliverable.ts";

it("parseReviewVerdict parses verdicts wrapped in Markdown decoration and labels", () => {
	expect(parseReviewVerdict("**Verdict:** Changes Required")).toBe("changes_required");
	expect(parseReviewVerdict("\u274c Changes Required: x")).toBe("changes_required");
	expect(parseReviewVerdict("> Gaps Found: x")).toBe("gaps_found");
	expect(parseReviewVerdict("## Verdict\nChanges Required: x")).toBe("changes_required");
	expect(parseReviewVerdict("__Changes Required__")).toBe("changes_required");
	expect(parseReviewVerdict("Verdict: Changes Required")).toBe("changes_required");
	expect(parseReviewVerdict("**Verdict:**\nChanges Required")).toBe("changes_required");
});

it("parseReviewVerdict skips pure Summary/Verdict label lines and handles multi-line summaries", () => {
	expect(parseReviewVerdict("## Summary\n\n**Verdict:** Changes Required\n\nDetails below")).toBe("changes_required");
	expect(parseReviewVerdict("## Summary\n**Verdict:**\nGaps Found: missing test\n\nDetails")).toBe("gaps_found");
	expect(parseReviewVerdict("## Verdict\n\nAccepted: verified diff")).toBe("accepted");
	expect(parseReviewVerdict("**Verdict:**\nAccepted: verified diff")).toBe("accepted");
	expect(parseReviewVerdict("Verdict:\nChanges Required")).toBe("changes_required");
});

it("parseReviewVerdict tolerates list, heading, emphasis, bracket, backtick, and emoji decorations", () => {
	expect(parseReviewVerdict("- \u2705 Accepted: verified")).toBe("accepted");
	expect(parseReviewVerdict("1. **Changes Required:** missing guard")).toBe("changes_required");
	expect(parseReviewVerdict("### __Gaps Found__")).toBe("gaps_found");
	expect(parseReviewVerdict("`Accepted` \u2014 clean fix")).toBe("accepted");
	expect(parseReviewVerdict("\u26a0\ufe0f Gaps Found: no regression test")).toBe("gaps_found");
	expect(parseReviewVerdict("> **Verdict:** __Changes Required__")).toBe("changes_required");
	expect(parseReviewVerdict("[Accepted] verified")).toBe("accepted");
});

it("parseReviewVerdict preserves existing canonical verdict behavior and priority", () => {
	expect(parseReviewVerdict("Accepted \u2014 clean fix, tests cover all branches")).toBe("accepted");
	expect(parseReviewVerdict("LGTM: looks great")).toBe("accepted");
	expect(parseReviewVerdict("## Summary\n\n**Accepted**: verified worktree diff")).toBe("accepted");
	expect(parseReviewVerdict("Changes Required: null check missing on line 42")).toBe("changes_required");
	expect(parseReviewVerdict("Not Accepted: leaks lock on error")).toBe("changes_required");
	expect(parseReviewVerdict("Gaps Found \u2014 missing regression test for timeout")).toBe("gaps_found");
	expect(parseReviewVerdict("Not Accepted")).toBe("changes_required");
	expect(parseReviewVerdict(undefined)).toBe("reviewed");
	expect(parseReviewVerdict("")).toBe("reviewed");
});

it("parseReviewVerdict classifies common changes-requested and failure phrasings", () => {
	expect(parseReviewVerdict("Changes requested: 3 issues")).toBe("changes_required");
	expect(parseReviewVerdict("Changes needed")).toBe("changes_required");
	expect(parseReviewVerdict("Request changes: missing test")).toBe("changes_required");
	expect(parseReviewVerdict("Requested changes: 2 items")).toBe("changes_required");
	expect(parseReviewVerdict("Needs updates")).toBe("changes_required");
	expect(parseReviewVerdict("Needs work: error handling")).toBe("changes_required");
	expect(parseReviewVerdict("Needs revision")).toBe("changes_required");
	expect(parseReviewVerdict("Requires changes: 2 blockers")).toBe("changes_required");
	expect(parseReviewVerdict("Failure: 2 tests")).toBe("changes_required");
	expect(parseReviewVerdict("Failing: smoke suite")).toBe("changes_required");
	expect(parseReviewVerdict("Failed: regression check")).toBe("changes_required");
	expect(parseReviewVerdict("**Verdict:** Changes requested")).toBe("changes_required");
	expect(parseReviewVerdict("\u5931\u8d25\uff1a3 \u4e2a\u95ee\u9898")).toBe("changes_required");
	expect(parseReviewVerdict("\u672a\u901a\u8fc7\uff1a2\u9879")).toBe("changes_required");
	expect(parseReviewVerdict("\u672a\u8fbe\u6807")).toBe("changes_required");
	expect(parseReviewVerdict("\u4e0d\u8fbe\u6807\uff1a2 \u9879")).toBe("changes_required");
	expect(parseReviewVerdict("\u9700\u4fee\u6539")).toBe("changes_required");
	expect(parseReviewVerdict("\u9700\u8981\u4fee\u6539")).toBe("changes_required");
	expect(parseReviewVerdict("\u5f85\u4fee\u6539")).toBe("changes_required");
	expect(parseReviewVerdict("\u6709\u4fee\u6539\uff1a3 \u5904")).toBe("changes_required");
	expect(parseReviewVerdict("\u5b58\u5728\u95ee\u9898\uff1a\u7f3a\u5c11\u8fb9\u754c\u68c0\u67e5")).toBe("changes_required");
	expect(parseReviewVerdict("\u4e0d\u6ee1\u8db3\uff1a\u7f3a\u5c11\u56de\u5f52\u6d4b\u8bd5")).toBe("changes_required");
	expect(parseReviewVerdict("\u62d2\u7edd\uff1a\u65b9\u6848\u4e0d\u53ef\u884c")).toBe("changes_required");
});

it("parseReviewVerdict does not treat zero-failure or no-change controls as failures", () => {
	expect(parseReviewVerdict("All checks passed, 0 failures")).toBe("reviewed");
	expect(parseReviewVerdict("No changes required")).toBe("reviewed");
	expect(parseReviewVerdict("No changes needed")).toBe("reviewed");
	expect(parseReviewVerdict("No failures")).toBe("reviewed");
	expect(parseReviewVerdict("0 failures")).toBe("reviewed");
	expect(parseReviewVerdict("failure-free")).toBe("reviewed");
	expect(parseReviewVerdict("No issues")).toBe("reviewed");
	expect(parseReviewVerdict("passed with 0 failures")).toBe("accepted");
	expect(parseReviewVerdict("PASS")).toBe("accepted");
	expect(parseReviewVerdict("LGTM")).toBe("accepted");
	expect(parseReviewVerdict("approved")).toBe("accepted");
	expect(parseReviewVerdict("\u901a\u8fc7")).toBe("accepted");
	expect(parseReviewVerdict("reviewed")).toBe("reviewed");
	expect(parseReviewVerdict("OK")).toBe("reviewed");
});

it("parseReviewVerdict keeps Chinese verdict keywords and does not misclassify ordinary prose", () => {
	expect(parseReviewVerdict("**\u9700\u4fee\u6539**")).toBe("changes_required");
	expect(parseReviewVerdict("\u26a0\ufe0f \u5b58\u5728\u7f3a\u53e3\uff1a\u7f3a\u5c11\u6d4b\u8bd5")).toBe("gaps_found");
	expect(parseReviewVerdict("- \u5ba1\u67e5\u901a\u8fc7\uff1a\u4ee3\u7801\u5e72\u51c0")).toBe("accepted");
	expect(parseReviewVerdict("Checked the diff and left notes")).toBe("reviewed");
	expect(parseReviewVerdict("Verdict is still pending")).toBe("reviewed");
	expect(parseReviewVerdict("The accepted approach looks reasonable overall")).toBe("reviewed");
});
