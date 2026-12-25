import { describe, expect, it } from "vitest";
import { parseReviewVerdict } from "../../src/workflow/deliverable.ts";
import { applyReviewVerdictToSubject } from "../../src/workflow/delivery/submission.ts";
import type { AssignedTaskRecord } from "../../src/workflow/runtime-types.ts";

describe("review-verdict-keywords", () => {
	function makeTasks(): Map<string, AssignedTaskRecord> {
		const now = Date.now();
		return new Map([
			[
				"subject",
				{
					taskId: "subject",
					target: "w1",
					assigner: "boss",
					state: "pending_review",
					text: "t",
					deliverableVersion: 1,
					createdAt: now,
				},
			],
			[
				"rev",
				{
					taskId: "rev",
					target: "chen",
					assigner: "boss",
					reviewOf: "subject",
					reviewOfVersion: 1,
					state: "pending_review",
					text: "r",
					createdAt: now,
				},
			],
		]) as unknown as Map<string, AssignedTaskRecord>;
	}

	it("parseReviewVerdict does not read benign fail-safe / failure-mode compounds as failures", () => {
		expect(parseReviewVerdict("Fail-safe fallback verified; no behavioral regressions found.")).toBe("reviewed");
		expect(parseReviewVerdict("Failure-mode handling verified; all error paths covered.")).toBe("reviewed");
		expect(parseReviewVerdict("Summary: Fail-safe verification passed.")).toBe("reviewed");
		expect(parseReviewVerdict("Verdict: Fail-safe fallback verified")).toBe("reviewed");
		expect(parseReviewVerdict("fail-safe path verified")).toBe("reviewed");
		expect(parseReviewVerdict("failure-tolerant parser verified")).toBe("reviewed");
	});

	it("parseReviewVerdict recognizes plural Failures and Failures headings as failure conclusions", () => {
		expect(parseReviewVerdict("Failures: 2 (null deref, leaked lock).")).toBe("changes_required");
		expect(parseReviewVerdict("# Failures\n\n2 tests still fail.")).toBe("changes_required");
		expect(parseReviewVerdict("## Failures\n\nlock leak on error path")).toBe("changes_required");
		expect(parseReviewVerdict("**Failures:** 3")).toBe("changes_required");
		expect(parseReviewVerdict("- Failures: 2")).toBe("changes_required");
		expect(parseReviewVerdict("Failures found: 3")).toBe("changes_required");
		expect(parseReviewVerdict("Verdict: Failures in the smoke suite")).toBe("changes_required");
	});

	it("parseReviewVerdict keeps existing failure keyword behavior without regression", () => {
		expect(parseReviewVerdict("Fail: guard leaks lock")).toBe("changes_required");
		expect(parseReviewVerdict("Failed: regression check")).toBe("changes_required");
		expect(parseReviewVerdict("Failing: smoke suite")).toBe("changes_required");
		expect(parseReviewVerdict("Failure: 2 tests")).toBe("changes_required");
		expect(parseReviewVerdict("fail-free path verified")).toBe("reviewed");
		expect(parseReviewVerdict("failure-free")).toBe("reviewed");
		expect(parseReviewVerdict("No failures")).toBe("reviewed");
		expect(parseReviewVerdict("0 failures")).toBe("reviewed");
		expect(parseReviewVerdict("All checks passed, 0 failures")).toBe("reviewed");
		expect(parseReviewVerdict("Failing test fixed; all checks pass")).toBe("reviewed");
		expect(parseReviewVerdict("Failed: regression check; not fixed")).toBe("changes_required");
		expect(parseReviewVerdict("Failsafe guard installed")).toBe("reviewed");
		expect(parseReviewVerdict("Failover path verified")).toBe("reviewed");
	});

	it("applyReviewVerdictToSubject does not record changes_required for a fail-safe pass conclusion", () => {
		const tasks = makeTasks();
		const status = applyReviewVerdictToSubject({
			tasks,
			reviewRec: tasks.get("rev")!,
			verdictSource: "Fail-safe fallback verified; no behavioral regressions found.",
			reviewerLabel: "Chen(chen)",
			reviewerGeneration: 1,
		});
		expect(status).toBe("reviewed");
		const subject = tasks.get("subject")!;
		expect(subject.reviewVerdict?.status).toBe("reviewed");
		expect(subject.reviewVerdict?.status).not.toBe("changes_required");
		expect(subject.reviewFinishedAt).toBeGreaterThan(0);
	});

	it("applyReviewVerdictToSubject records changes_required for plural Failures and honors explicit verdict precedence", () => {
		const failing = makeTasks();
		const failingStatus = applyReviewVerdictToSubject({
			tasks: failing,
			reviewRec: failing.get("rev")!,
			verdictSource: "Failures: 2 (null deref, leaked lock).",
			reviewerLabel: "Chen(chen)",
			reviewerGeneration: 1,
		});
		expect(failingStatus).toBe("changes_required");
		expect(failing.get("subject")!.reviewVerdict?.status).toBe("changes_required");

		const explicit = makeTasks();
		const explicitStatus = applyReviewVerdictToSubject({
			tasks: explicit,
			reviewRec: explicit.get("rev")!,
			verdictSource: "Fail-safe fallback verified; no behavioral regressions found.",
			explicitVerdict: "fail",
			reviewerLabel: "Chen(chen)",
			reviewerGeneration: 1,
		});
		expect(explicitStatus).toBe("changes_required");
		expect(explicit.get("subject")!.reviewVerdict?.status).toBe("changes_required");
	});
});

describe("review-verdict-markdown-decorations", () => {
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

	it("parseReviewVerdict classifies additional negative verdict phrasings", () => {
		expect(parseReviewVerdict("Verdict: Not approved - the guard still leaks the lock")).toBe("changes_required");
		expect(parseReviewVerdict("Needs fixes: null check missing on line 42")).toBe("changes_required");
		expect(parseReviewVerdict("Not approved")).toBe("changes_required");
		expect(parseReviewVerdict("Not accepted")).toBe("changes_required");
		expect(parseReviewVerdict("Not ready: missing tests")).toBe("changes_required");
		expect(parseReviewVerdict("Must fix: null check")).toBe("changes_required");
		expect(parseReviewVerdict("Must be fixed")).toBe("changes_required");
		expect(parseReviewVerdict("Must address: lock leak")).toBe("changes_required");
		expect(parseReviewVerdict("Needs fix")).toBe("changes_required");
		expect(parseReviewVerdict("Needs fixing: guard")).toBe("changes_required");
		expect(parseReviewVerdict("Requires fixes: 2 items")).toBe("changes_required");
		expect(parseReviewVerdict("Cannot accept: lock leak")).toBe("changes_required");
		expect(parseReviewVerdict("Can't accept: lock leak")).toBe("changes_required");
		expect(parseReviewVerdict("Blocked: waiting on upstream")).toBe("changes_required");
		expect(parseReviewVerdict("\u672a\u6279\u51c6\uff1a\u4ecd\u6709\u7f3a\u9677")).toBe("changes_required");
		expect(parseReviewVerdict("\u672a\u8ba4\u53ef")).toBe("changes_required");
		expect(parseReviewVerdict("\u4e0d\u80fd\u63a5\u53d7\uff1a\u9501\u6cc4\u6f0f")).toBe("changes_required");
		expect(parseReviewVerdict("\u5fc5\u987b\u4fee\u590d\uff1a\u7a7a\u6307\u9488")).toBe("changes_required");
	});

	it("parseReviewVerdict downgrades failure-leading lines that report the issue is already fixed or passing", () => {
		expect(parseReviewVerdict("\u5931\u8d25\u7528\u4f8b\u5df2\u5168\u90e8\u4fee\u590d\u5e76\u901a\u8fc7")).toBe("reviewed");
		expect(parseReviewVerdict("Failing test fixed; all checks pass")).toBe("reviewed");
		expect(parseReviewVerdict("Failed to reproduce on master; fix is correct")).toBe("reviewed");
		expect(parseReviewVerdict("Failed: regression check; all checks pass")).toBe("reviewed");
		expect(parseReviewVerdict("Failing test resolved")).toBe("reviewed");
		expect(parseReviewVerdict("Failing tests fixed")).toBe("reviewed");
		expect(parseReviewVerdict("\u5931\u8d25\u5df2\u4fee\u590d")).toBe("reviewed");
		expect(parseReviewVerdict("\u5931\u8d25\u5df2\u89e3\u51b3")).toBe("reviewed");
		expect(parseReviewVerdict("\u5931\u8d25\u7528\u4f8b\u5df2\u901a\u8fc7")).toBe("reviewed");
		expect(parseReviewVerdict("Failing: smoke suite")).toBe("changes_required");
		expect(parseReviewVerdict("Failed: regression check")).toBe("changes_required");
		expect(parseReviewVerdict("\u5931\u8d25\uff1a3 \u4e2a\u95ee\u9898")).toBe("changes_required");
		expect(parseReviewVerdict("Failed: regression check; not fixed")).toBe("changes_required");
		expect(parseReviewVerdict("Failed: regression check; tests did not pass")).toBe("changes_required");
		expect(parseReviewVerdict("\u5931\u8d25\uff1a\u672a\u5168\u90e8\u4fee\u590d")).toBe("changes_required");
		expect(parseReviewVerdict("\u5931\u8d25\uff1a\u9700\u8981\u4fee\u590d")).toBe("changes_required");
	});

	it("parseReviewVerdict keeps partial, questioned, and still-failing lines as changes_required", () => {
		expect(parseReviewVerdict("Failed: 2 tests; partially fixed")).toBe("changes_required");
		expect(parseReviewVerdict("Failing test fixed? No, still broken")).toBe("changes_required");
		expect(parseReviewVerdict("\u5931\u8d25\uff1a\u5df2\u4fee\u590d? \u5426")).toBe("changes_required");
		expect(parseReviewVerdict("\u5931\u8d25\uff1a\u90e8\u5206\u4fee\u590d\uff0c\u4ecd\u5931\u8d25")).toBe("changes_required");
	});

	it("parseReviewVerdict keeps negated, questioned, and residual failure lines as changes_required", () => {
		expect(parseReviewVerdict("Failed: cannot be resolved by this patch")).toBe("changes_required");
		expect(parseReviewVerdict("Failed: can't be resolved")).toBe("changes_required");
		expect(parseReviewVerdict("Failed: unable to be fixed")).toBe("changes_required");
		expect(parseReviewVerdict("Failed: all checks pass? No")).toBe("changes_required");
		expect(parseReviewVerdict("Failed: all tests passed? No")).toBe("changes_required");
		expect(parseReviewVerdict("Failed: passed all checks? No")).toBe("changes_required");
		expect(parseReviewVerdict("Failed: fix looks correct? No")).toBe("changes_required");
		expect(parseReviewVerdict("Failed: fix is correct? No")).toBe("changes_required");
		expect(parseReviewVerdict("Failed: 2 failing assertions in a test that was fixed earlier")).toBe("changes_required");
		expect(parseReviewVerdict("Failed: 2 failed tests in a suite that was fixed earlier")).toBe("changes_required");
		expect(parseReviewVerdict("Failed: 2 failing tests in a suite that was fixed earlier")).toBe("changes_required");
		expect(parseReviewVerdict("\u5931\u8d25\uff1a\u65e0\u6cd5\u4fee\u590d")).toBe("changes_required");
		expect(parseReviewVerdict("\u5931\u8d25\uff1a\u4e0d\u80fd\u89e3\u51b3")).toBe("changes_required");
		expect(parseReviewVerdict("\u5931\u8d25\uff1a\u65e0\u6cd5\u901a\u8fc7")).toBe("changes_required");
		expect(parseReviewVerdict("\u5931\u8d25\uff1a\u5df2\u901a\u8fc7? \u5426")).toBe("changes_required");
	});

	it("parseReviewVerdict keeps Chinese verdict keywords and does not misclassify ordinary prose", () => {
		expect(parseReviewVerdict("**\u9700\u4fee\u6539**")).toBe("changes_required");
		expect(parseReviewVerdict("\u26a0\ufe0f \u5b58\u5728\u7f3a\u53e3\uff1a\u7f3a\u5c11\u6d4b\u8bd5")).toBe("gaps_found");
		expect(parseReviewVerdict("- \u5ba1\u67e5\u901a\u8fc7\uff1a\u4ee3\u7801\u5e72\u51c0")).toBe("accepted");
		expect(parseReviewVerdict("Checked the diff and left notes")).toBe("reviewed");
		expect(parseReviewVerdict("Verdict is still pending")).toBe("reviewed");
		expect(parseReviewVerdict("The accepted approach looks reasonable overall")).toBe("reviewed");
	});
});

describe("review-verdict-resolved-phrases", () => {
	/**
	 * Regression: a failure-leading review line that reports the failure was resolved with "now passes" /
	 * "passing now" phrasing must classify as `reviewed`, not `changes_required` (which would trigger rework).
	 */
	it("parseReviewVerdict reads recovered failure lines with now-passes phrasing as reviewed", () => {
		for (const text of [
			"Failed initially but now passes",
			"Failed initially but now passing",
			"Failed at first; now passing",
			"Failing test now passes",
			"Failed: 1 test now passes",
			"Failed: 1 test, now passes",
			"Failed initially; it passes now",
			"Failed initially, passing now",
		]) {
			expect(parseReviewVerdict(text), `recovered line must be reviewed: ${text}`).toBe("reviewed");
		}
	});

	it("parseReviewVerdict keeps pure failure statements as changes_required", () => {
		for (const text of [
			"Failures: 2 (null deref, leaked lock).",
			"# Failures\n\n2 tests still fail.",
			"Failed: 2 tests",
			"Failed: regression check",
			"Failed: regression check; not fixed",
			"Failed initially; not passing now",
			"Failed initially; still failing",
			"Failures found: 3",
			"Verdict: Failures in the smoke suite",
		]) {
			expect(parseReviewVerdict(text), `failure conclusion must stay changes_required: ${text}`).toBe("changes_required");
		}
	});

	it("parseReviewVerdict does not regress fail-safe / failure-mode compounds", () => {
		for (const text of [
			"Fail-safe fallback verified; no behavioral regressions found.",
			"Failure-mode handling verified; all error paths covered.",
			"Summary: Fail-safe verification passed.",
			"fail-safe path verified",
			"failure-tolerant parser verified",
			"Failures: 2; Fail-safe path verified",
		]) {
			if (text.startsWith("Failures: 2")) {
				expect(parseReviewVerdict(text), `plural Failures still wins: ${text}`).toBe("changes_required");
			} else {
				expect(parseReviewVerdict(text), `benign compound must stay reviewed: ${text}`).toBe("reviewed");
			}
		}
	});
});

describe("review-verdict-structural-headings", () => {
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
});
