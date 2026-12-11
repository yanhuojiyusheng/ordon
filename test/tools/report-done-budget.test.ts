import { expect, it } from "vitest";
import type { RackEvent } from "../../src/rack/rack-protocol.js";
import { createReportTool } from "../../src/tools/member/report.js";
import type { ReportEvent } from "../../src/workflow/runtime-types.js";
import { DONE_REPORT_MAX_CHARS, REVIEWER_DONE_REPORT_MAX_CHARS, doneReportMaxChars } from "../../src/workflow/report.js";

type Receipt = { isError?: boolean; content: Array<{ type: string; text?: string }> };

function textOf(result: Receipt): string {
	const first = result.content[0];
	return first?.type === "text" ? (first.text ?? "") : "";
}

async function call(tool: unknown, id: string, params: Record<string, unknown>): Promise<Receipt> {
	const execute = (
		tool as {
			execute: (
				id: string,
				params: Record<string, unknown>,
				signal: AbortSignal | undefined,
				onUpdate: undefined,
				ctx: unknown,
			) => Promise<Receipt>;
		}
	).execute;
	return execute(id, params, undefined, undefined, {});
}

function collector(emitted: ReportEvent[]): (event: RackEvent) => boolean {
	return (event: RackEvent) => {
		emitted.push(event as ReportEvent);
		return true;
	};
}

it("report(done): the role-aware budget is the single runtime source (reviewer 200, others 600)", () => {
	expect(DONE_REPORT_MAX_CHARS).toBe(600);
	expect(REVIEWER_DONE_REPORT_MAX_CHARS).toBe(200);
	expect(doneReportMaxChars("reviewer"), "a reviewer must get the tight budget").toBe(200);
	expect(doneReportMaxChars("worker") === 600 && doneReportMaxChars("manager") === 600 && doneReportMaxChars(undefined) === 600, "every other role must keep 600").toBe(true);
});

it("report(done): a reviewer is refused above 200 and accepted at the boundary", async () => {
	const emitted: ReportEvent[] = [];
	const reviewer = createReportTool(1, "reviewer", collector(emitted));
	const refused = await call(reviewer, "r-201", { kind: "done", taskId: "t-review", text: "x".repeat(201) });
	expect(refused.isError, "a 201-character reviewer done body must be refused at runtime").toBe(true);
	expect(textOf(refused)).toContain("200");
	expect(emitted.length, "a refused over-budget report must not be delivered").toBe(0);

	const accepted = await call(reviewer, "r-200", { kind: "done", taskId: "t-review", text: "x".repeat(200) });
	expect(accepted.isError).toBeFalsy();
	expect(emitted.length === 1 && emitted[0]!.reportKind === "done", "an exactly-200 reviewer done body must be delivered").toBe(true);
});

it("report(done): a worker keeps 600 and is refused above it, while progress/blocker are uncapped", async () => {
	const emitted: ReportEvent[] = [];
	const worker = createReportTool(1, "worker", "fix", collector(emitted));
	const refused = await call(worker, "w-601", { kind: "done", taskId: "t-work", text: "x".repeat(601) });
	expect(refused.isError, "a 601-character worker done body must be refused at runtime").toBe(true);
	expect(textOf(refused)).toContain("600");
	expect(emitted.length).toBe(0);

	const accepted = await call(worker, "w-600", { kind: "done", taskId: "t-work", text: "x".repeat(600) });
	expect(accepted.isError).toBeFalsy();
	expect(emitted.length === 1 && emitted[0]!.reportKind === "done").toBe(true);

	const progress = await call(worker, "w-p", { kind: "progress", text: "x".repeat(1200) });
	expect(progress.isError, "progress milestones must not inherit the done budget").toBeFalsy();
	const blocker = await call(worker, "w-b", { kind: "blocker", text: "x".repeat(1200) });
	expect(blocker.isError, "blocker alerts must not inherit the done budget").toBeFalsy();
	expect(emitted.length).toBe(3);
});
