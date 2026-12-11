import { expect, it } from "vitest";
import type { RackEvent } from "../../src/rack/rack-protocol.js";
import { createReportTool } from "../../src/tools/member/report.js";
import type { ReportEvent } from "../../src/workflow/runtime-types.js";
import { DONE_REPORT_MAX_CHARS, EXPLORER_DONE_REPORT_MAX_CHARS, doneReportMaxChars } from "../../src/workflow/report.js";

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

it("report(done): the unified 600-character budget and explorer 6000-character investigation budget are the single runtime source", () => {
	expect(DONE_REPORT_MAX_CHARS).toBe(600);
	expect(EXPLORER_DONE_REPORT_MAX_CHARS).toBe(6000);
	expect(doneReportMaxChars("worker")).toBe(600);
	expect(doneReportMaxChars("reviewer")).toBe(600);
	expect(doneReportMaxChars("manager")).toBe(600);
	expect(doneReportMaxChars("explorer")).toBe(6000);
});

it("report(done): a reviewer shares the unified 600-character budget (refused at 601, accepted at 600)", async () => {
	const emitted: ReportEvent[] = [];
	const reviewer = createReportTool(1, "reviewer", collector(emitted));
	const refused = await call(reviewer, "r-601", { kind: "done", taskId: "t-review", text: "x".repeat(601) });
	expect(refused.isError, "a 601-character reviewer done body must be refused at runtime").toBe(true);
	expect(textOf(refused)).toContain("600");
	expect(emitted.length, "a refused over-budget report must not be delivered").toBe(0);

	const accepted = await call(reviewer, "r-600", { kind: "done", taskId: "t-review", text: "x".repeat(600) });
	expect(accepted.isError).toBeFalsy();
	expect(emitted.length === 1 && emitted[0]!.reportKind === "done", "an exactly-600 reviewer done body must be delivered").toBe(true);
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

it("report(done): explorer gets a 6000-character investigation report budget (refused at 6001, accepted at 6000)", async () => {
	const emitted: ReportEvent[] = [];
	const explorer = createReportTool(1, "explorer", collector(emitted));
	const refused = await call(explorer, "e-6001", { kind: "done", taskId: "t-exp", text: "x".repeat(6001) });
	expect(refused.isError, "a 6001-character explorer done body must be refused at runtime").toBe(true);
	expect(textOf(refused)).toContain("6000");
	expect(emitted.length).toBe(0);

	const accepted = await call(explorer, "e-6000", { kind: "done", taskId: "t-exp", text: "x".repeat(6000) });
	expect(accepted.isError).toBeFalsy();
	expect(emitted.length === 1 && emitted[0]!.reportKind === "done", "an exactly-6000 explorer done body must be delivered").toBe(true);
});
