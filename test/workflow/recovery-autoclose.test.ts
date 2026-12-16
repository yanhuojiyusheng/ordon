/**
 * Restart recovery auto-close for delivered explorer / reviewOf tasks: the report is published before the ledger clears
 * the run (`settleDeliveredReport` crash window), so `resumeTasks` must auto-close them like live settlement, restore
 * the review verdict on the subject exactly once, and record close-out history/metrics once.
 */

import { existsSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { hireMembers, saveTeam } from "../../src/team/team.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskHistory } from "../../src/workflow/task-history.ts";
import { readTaskLedger, type UnifiedTaskRecord } from "../../src/workflow/task-store.ts";
import { freshProject } from "../helpers/fixture.ts";
import {
	breakLedgerWrite,
	expectDefined,
	observeDelivery,
	runtimeInternals,
	seedLedger,
	stubPool,
	tasksInternals,
} from "./_ledger-fixture.ts";

function makeRuntime(dir: string, sessionId: string) {
	return runtimeInternals(
		new StewardRuntime({
			cwd: dir,
			sessionId,
			deliverToBoss: () => {},
			onWarning: () => {},
		}),
	);
}

it("recovery/explorer delivered report in publish-before-ledger crash window auto-closes once on restart", async () => {
	const fixture = freshProject("recovery-explorer-autoclose");
	hireMembers(fixture.team, fixture.paths, [
		{ name: "m_fix", codename: "Lao Zhou", role: "manager", department: "Fix section" },
		{ name: "ex", codename: "Qing", role: "explorer", department: "Fix section" },
	]);
	saveTeam(fixture.paths, fixture.team);
	const rt = makeRuntime(fixture.dir, "sess-explorer-recovery");
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setContext = async () => {};
	let abort: (() => void) | undefined;
	const entered = Promise.withResolvers();
	rt.pool.runTask = async (_name, _prompt, _timeout, signal) => {
		entered.resolve();
		return new Promise((resolve) => {
			abort = () => resolve({ status: "failed", text: "aborted" });
			signal?.addEventListener("abort", abort, { once: true });
		});
	};
	try {
		const task = await rt.createTask("ex", "Explore the crash window");
		await entered.promise;
		const pending = expectDefined(rt.pending.get(task.taskId), "Precondition: pending must exist");
		const startedAt = expectDefined(pending.started, "Precondition: started must exist").at;
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			const rec = expectDefined(tasks.get(task.taskId), "Precondition: rec must exist");
			rec.reportedDone = true;
			rec.lastReportText = "Accepted: exploration complete";
			if (rec.run?.started) rec.run.started.at = startedAt - 1_000;
			markDirty();
			return true;
		});
		const reportPath = task.reportPath;
		rmSync(reportPath, { force: true });
		const restore = breakLedgerWrite(fixture.paths);
		try {
			tasksInternals(rt.tasks).settleDeliveredReport({
				taskId: task.taskId,
				pending,
				reportPath,
				startedAt,
				cleanupWarning: undefined,
			});
		} finally {
			restore();
		}
		expect(existsSync(reportPath), "report must be published before the failed ledger write").toBe(true);
		expect(readTaskLedger(fixture.paths).get(task.taskId)?.run, "row must still hold the run after failed clear").toBeTruthy();

		expect(rt.resumeTasks(), "published explorer report must not be re-dispatched").toBe(0);
		const ledger = readTaskLedger(fixture.paths);
		expect(ledger.get(task.taskId), "explorer task must be auto-closed and removed from the ledger").toBeUndefined();
		const historyAfterFirst = readTaskHistory(fixture.paths).filter((row) => row.taskId === task.taskId);
		expect(historyAfterFirst.length, "auto-close history must be recorded exactly once").toBe(1);
		expect(historyAfterFirst[0]?.outcome).toBe("done");

		// A second recovery pass must not re-consume the already closed task.
		expect(rt.resumeTasks()).toBe(0);
		expect(readTaskHistory(fixture.paths).filter((row) => row.taskId === task.taskId).length).toBe(1);
	} finally {
		abort?.();
		await rt.stopAndWait();
		rt.stop();
	}
});

const REVIEW_TEXT = "## Summary\nChanges Required: missing regression test";

function seedLinkedReviewFixture(
	tag: string,
	subjectPatch: Partial<UnifiedTaskRecord> = {},
	reviewText = REVIEW_TEXT,
	options: { includeReviewRow?: boolean; reviewPatch?: Partial<UnifiedTaskRecord> } = {},
) {
	const fixture = freshProject(tag);
	hireMembers(fixture.team, fixture.paths, [
		{ name: "m_fix", codename: "Lao Zhou", role: "manager", department: "Fix section" },
		{ name: "w1", codename: "Ayan", role: "worker", department: "Fix section" },
		{ name: "rev", codename: "Yan", role: "reviewer", department: "Fix section" },
	]);
	saveTeam(fixture.paths, fixture.team);
	const startedAt = Date.now() - 5_000;
	const subjectId = "t-subject";
	const reviewId = "t-review";
	const subjectReport = `${fixture.paths.tasks}.subject-report`;
	const reviewReport = `${fixture.paths.tasks}.review-report`;
	writeFileSync(subjectReport, "delivered subject", "utf8");
	writeFileSync(reviewReport, reviewText, "utf8");
	const future = new Date(Date.now() + 2_000);
	utimesSync(reviewReport, future, future);
	const rows: Parameters<typeof seedLedger>[1][number][] = [
		{
			taskId: subjectId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			state: "pending_review",
			text: "Deliver subject",
			reportPath: subjectReport,
			deliverableVersion: 1,
			deliverablePath: subjectReport,
			createdAt: startedAt - 10_000,
			...(subjectPatch as object),
		},
	];
	if (options.includeReviewRow !== false) {
		rows.push({
			taskId: reviewId,
			target: "rev",
			assigner: "boss",
			assignerLabel: "boss",
			state: "active",
			text: "Review subject",
			reviewOf: subjectId,
			reviewOfVersion: 1,
			reportedDone: true,
			lastReportText: reviewText,
			reportPath: reviewReport,
			createdAt: startedAt,
			deliverableVersion: 1,
			deliverablePath: reviewReport,
			run: {
				sessionId: "sess-review-recovery",
				sender: "boss",
				generation: 1,
				acceptedAt: startedAt,
				started: { at: startedAt },
			},
			...(options.reviewPatch as object),
		});
	}
	seedLedger(fixture.paths, rows);
	return { fixture, subjectId, reviewId, reviewReport };
}

it("recovery/reviewOf delivered report auto-closes review task and restores subject verdict once", () => {
	const { fixture, subjectId, reviewId } = seedLinkedReviewFixture("recovery-review-verdict");
	const rt = makeRuntime(fixture.dir, "sess-review-recovery");
	stubPool(rt);
	try {
		expect(rt.resumeTasks()).toBe(0);
		const ledger = readTaskLedger(fixture.paths);
		expect(ledger.get(reviewId), "review task must be auto-closed and removed from the ledger").toBeUndefined();
		const subject = expectDefined(ledger.get(subjectId), "subject row must remain");
		expect(subject.state).toBe("pending_review");
		expect(subject.reviewVerdict?.status).toBe("changes_required");
		expect(subject.reviewVerdict?.reviewer).toBe("rev");
		expect(subject.reviewVerdict?.reviewTaskId).toBe(reviewId);
		expect(subject.reviewVerdict?.forVersion).toBe(1);
		expect(subject.reviewVerdict?.summary).toContain("Changes Required");
		expect(subject.reviewVerdict?.reportPath).toBeTruthy();
		expect(subject.reviewFinishedAt).toBe(subject.reviewVerdict?.at);
		const verdictAt = subject.reviewVerdict?.at;
		const historyAfterFirst = readTaskHistory(fixture.paths).filter((row) => row.taskId === reviewId);
		expect(historyAfterFirst.length, "review auto-close history must be recorded once").toBe(1);
		expect(historyAfterFirst[0]?.outcome).toBe("done");
		expect(historyAfterFirst[0]?.reviewOf).toBe(subjectId);

		// Second recovery pass: the review row is gone and the subject verdict is not re-consumed.
		expect(rt.resumeTasks()).toBe(0);
		const subjectAgain = expectDefined(readTaskLedger(fixture.paths).get(subjectId), "subject row must remain");
		expect(subjectAgain.reviewVerdict?.at).toBe(verdictAt);
		expect(readTaskHistory(fixture.paths).filter((row) => row.taskId === reviewId).length).toBe(1);
	} finally {
		rt.stop();
	}
});

function reviewingAcceptance() {
	const now = Date.now() - 2_000;
	return {
		acceptanceState: {
			forVersion: 1,
			stage: "reviewing" as const,
			checks: [],
			reviewDecision: "required" as const,
			reviewTaskId: "t-review",
			reviewer: "rev",
			startedAt: now,
			updatedAt: now,
		},
	};
}

it("recovery/reviewOf accepted review during acceptance settles subject to ready and emits card once", () => {
	const { fixture, subjectId, reviewId } = seedLinkedReviewFixture(
		"recovery-review-acceptance-accepted",
		{ ...reviewingAcceptance(), deliverableVersion: 1 },
		"## Summary\nAccepted: verified",
	);
	const rt = makeRuntime(fixture.dir, "sess-review-recovery");
	stubPool(rt);
	const observed = observeDelivery(rt);
	try {
		expect(rt.resumeTasks()).toBe(0);
		const ledger = readTaskLedger(fixture.paths);
		expect(ledger.get(reviewId), "review task must be auto-closed").toBeUndefined();
		const subject = expectDefined(ledger.get(subjectId), "subject row must remain");
		expect(subject.acceptanceState?.stage, "accepted review must finish acceptance as ready").toBe("ready");
		expect(subject.reviewVerdict?.status).toBe("accepted");
		const cards = observed.announced.filter((entry) => entry.text.includes("[ACCEPT]"));
		expect(cards.length, "accepted subject must emit one acceptance card").toBe(1);
		expect(cards[0]?.text).not.toContain("[ACCEPT BLOCKED]");
		expect(cards[0]?.opts?.settlesTask).toBe(true);

		// Restart again: the settled stage is not re-emitted.
		expect(rt.resumeTasks()).toBe(0);
		expect(observed.announced.filter((entry) => entry.text.includes("[ACCEPT]")).length).toBe(1);
	} finally {
		rt.stop();
	}
});

it("recovery/reviewOf changes-required review during acceptance settles subject to blocked and emits blocked card", () => {
	const { fixture, subjectId, reviewId } = seedLinkedReviewFixture(
		"recovery-review-acceptance-blocked",
		{ ...reviewingAcceptance(), deliverableVersion: 1 },
	);
	const rt = makeRuntime(fixture.dir, "sess-review-recovery");
	stubPool(rt);
	const observed = observeDelivery(rt);
	try {
		expect(rt.resumeTasks()).toBe(0);
		const ledger = readTaskLedger(fixture.paths);
		expect(ledger.get(reviewId), "review task must be auto-closed").toBeUndefined();
		const subject = expectDefined(ledger.get(subjectId), "subject row must remain");
		expect(subject.acceptanceState?.stage, "changes_required review must finish acceptance as blocked").toBe("blocked");
		expect(subject.acceptanceState?.blockReason).toContain("changes_required by Yan");
		const blockedCards = observed.announced.filter((entry) => entry.text.includes("[ACCEPT BLOCKED]"));
		expect(blockedCards.length, "blocked subject must emit one acceptance blocked card").toBe(1);
		const blockedOpts = blockedCards[0]?.opts as { eventType?: string } | undefined;
		expect(blockedOpts?.eventType, "blocked card must be a blocker event").toBe("blocker");
	} finally {
		rt.stop();
	}
});

it("recovery/stranded acceptance reviewing with review row gone settles and emits card", () => {
	const verdict = {
		status: "accepted" as const,
		reviewer: "rev",
		reviewerLabel: "Yan",
		reviewTaskId: "t-review",
		forVersion: 1,
		summary: "verified",
		at: 1234,
	};
	const { fixture, subjectId } = seedLinkedReviewFixture(
		"recovery-acceptance-orphan",
		{
			...reviewingAcceptance(),
			deliverableVersion: 1,
			reviewVerdict: verdict,
			reviewFinishedAt: 1234,
		},
		"## Summary\nAccepted: verified",
		{ includeReviewRow: false },
	);
	const rt = makeRuntime(fixture.dir, "sess-review-recovery");
	stubPool(rt);
	const observed = observeDelivery(rt);
	try {
		expect(rt.resumeTasks()).toBe(0);
		const subject = expectDefined(readTaskLedger(fixture.paths).get(subjectId), "subject row must remain");
		expect(subject.acceptanceState?.stage).toBe("ready");
		expect(observed.announced.some((entry) => entry.text.includes("[ACCEPT]"))).toBe(true);
	} finally {
		rt.stop();
	}
});

it("recovery/reviewOf with verdict already written by report registration does not re-consume or overwrite it", () => {
	const preexistingVerdict = {
		status: "changes_required" as const,
		reviewer: "rev",
		reviewerLabel: "Yan",
		reviewTaskId: "t-review",
		forVersion: 1,
		summary: "original verdict written at report time",
		at: 1234,
	};
	const { fixture, subjectId, reviewId } = seedLinkedReviewFixture("recovery-review-no-reconsume", {
		reviewVerdict: preexistingVerdict,
		reviewFinishedAt: 1234,
	});
	const rt = makeRuntime(fixture.dir, "sess-review-recovery");
	stubPool(rt);
	try {
		expect(rt.resumeTasks()).toBe(0);
		const ledger = readTaskLedger(fixture.paths);
		expect(ledger.get(reviewId), "review task must still auto-close after crash").toBeUndefined();
		const subject = expectDefined(ledger.get(subjectId), "subject row must remain");
		expect(subject.reviewVerdict).toEqual(preexistingVerdict);
		expect(subject.reviewFinishedAt).toBe(1234);
	} finally {
		rt.stop();
	}
});

it("recovery/auto-closed review keeps assignerDepartment separate from target department in history", () => {
	const { fixture, reviewId } = seedLinkedReviewFixture("recovery-assigner-dept", {}, REVIEW_TEXT, {
		reviewPatch: { assigner: "m_other", assignerLabel: "Other Lead", assignerDepartment: "Other dept" },
	});
	const rt = makeRuntime(fixture.dir, "sess-review-recovery");
	stubPool(rt);
	try {
		expect(rt.resumeTasks()).toBe(0);
		expect(readTaskLedger(fixture.paths).get(reviewId), "review task must be auto-closed").toBeUndefined();
		const row = expectDefined(
			readTaskHistory(fixture.paths).find((entry) => entry.taskId === reviewId),
			"auto-close history row must exist",
		);
		expect(row.department, "target member department stays on department").toBe("Fix section");
		expect(row.assignerDepartment, "assigner department must be persisted separately").toBe("Other dept");
	} finally {
		rt.stop();
	}
});
