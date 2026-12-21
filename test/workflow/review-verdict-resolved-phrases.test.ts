import { expect, it } from "vitest";
import { parseReviewVerdict } from "../../src/workflow/deliverable.ts";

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
