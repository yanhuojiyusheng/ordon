import { expect, it } from "vitest";
import { applyReviewVerdictToSubject } from "../../src/workflow/delivery/submission.ts";
import { parseReviewVerdict } from "../../src/workflow/deliverable.ts";
import type { AssignedTaskRecord } from "../../src/workflow/runtime-types.ts";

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
