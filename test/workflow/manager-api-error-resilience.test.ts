import { rmSync } from "node:fs";
import { expect, it } from "vitest";
import { ZERO_USAGE, type MemberUsage } from "../../src/team/types.ts";
import { readTaskMetrics } from "../../src/workflow/metrics.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { isUpstreamApiOrPolicyError } from "../../src/workflow/runtime-tasks.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { buildSampleTeam, initGitRepo, rtOf, type TestRuntime, waitFor } from "./_task-model-fixture.ts";

function stubPoolBasics(rt: TestRuntime): void {
	rt.pool.setContext = async () => {};
	rt.pool.setMemberDir = async () => {};
	rt.pool.releaseMemberDir = async () => ({ confirmed: true });
	rt.pool.insert = async () => "";
	rt.pool.say = async () => {};
	rt.pool.abort = async () => {};
}

it("manager-api-error: classifier distinguishes upstream API/safety-filter errors from timeouts and local failures", () => {
	expect(
		isUpstreamApiOrPolicyError(
			'magpie API error (400): {"code":null,"message":"ChatGPT: This content was flagged for possible cybersecurity risk. (cyber_policy)"}',
		),
	).toBe(true);
	expect(
		isUpstreamApiOrPolicyError(
			"server_error: ChatGPT: This content was flagged for possible cybersecurity risk. (cyber_policy) magpie: gpt-6.1-terra refused this request (safety filter: cyber_policy)",
		),
	).toBe(true);
	expect(isUpstreamApiOrPolicyError("HTTP 529 overloaded_error")).toBe(true);
	expect(isUpstreamApiOrPolicyError("API error (429): rate_limit_exceeded")).toBe(true);
	expect(isUpstreamApiOrPolicyError("no settle (idle 900s)")).toBe(false);
	expect(isUpstreamApiOrPolicyError("cancelled")).toBe(false);
	expect(isUpstreamApiOrPolicyError("aborted by user")).toBe(false);
	expect(isUpstreamApiOrPolicyError("boom: unexpected tool crash")).toBe(false);
});

it("manager-api-error: manager coordination task stays active on cyber_policy / 400 error while recording failed round metrics and allowing talk/cancel without rework_task", async () => {
	const dir = initGitRepo("steward-mgr-api-error-");
	try {
		const { paths } = buildSampleTeam(dir);
		const bossReceipts: string[] = [];
		const rt: TestRuntime = rtOf(
			new StewardRuntime({
				cwd: dir,
				sessionId: "sess-mgr-api-error",
				deliverToBoss: (text) => {
					bossReceipts.push(text);
				},
			}),
		);
		let usage: MemberUsage = { ...ZERO_USAGE };
		let cost = 0;
		stubPoolBasics(rt);
		rt.usageOf = () => ({ usage: { ...usage }, cost });
		rt.pool.runTask = async (name) => {
			if (name === "m_fix") {
				usage = { input: 100_000, output: 10_000, cacheRead: 2_000_000, cacheWrite: 0, total: 2_110_000 };
				cost = 1.45;
				return {
					status: "failed",
					text: "",
					error: 'server_error: ChatGPT: This content was flagged for possible cybersecurity risk. (cyber_policy) magpie: gpt-6.1-terra refused this request',
				};
			}
			return {
				status: "failed",
				text: "",
				error: 'magpie API error (400): {"message":"flagged for possible cybersecurity risk (cyber_policy)"}',
			};
		};

		try {
			// 1) Manager task hits cyber_policy -> stays active (never dropped to pending_review), records failed round usage, sends urgent receipt.
			const mgrTask = await rt.createTask("m_fix", "Coordinate department security fixes", "boss");
			await waitFor(() => bossReceipts.some((r) => r.includes(mgrTask.taskId)));

			const mgrRow = readTaskLedger(paths).get(mgrTask.taskId);
			expect(mgrRow?.state, `manager task must stay active after cyber_policy error: ${JSON.stringify(mgrRow)}`).toBe("active");
			expect(mgrRow?.run, "errored turn run snapshot should be cleared").toBeUndefined();
			expect(mgrRow?.metricStatus, "metricStatus should remain unset so continued turns stay accountable").toBeUndefined();

			const receipt = bossReceipts.find((r) => r.includes(mgrTask.taskId)) ?? "";
			expect(receipt).toContain("stayed active");
			expect(receipt).toContain("resume Wade directly");
			expect(receipt).toContain(`finish_wf({ wfId: "${mgrTask.taskId}", outcome: "cancelled" })`);

			const failedMetrics = readTaskMetrics(paths).filter((m) => m.taskId === mgrTask.taskId);
			expect(failedMetrics.length).toBe(1);
			expect(failedMetrics[0]?.status).toBe("failed");
			expect(failedMetrics[0]?.usage.total).toBe(2_110_000);

			// 2) Subsequent talk resumes the manager while task is already active; later finish_task(cancelled) still works cleanly.
			const talkRes = await rt.sendTalk("boss", "m_fix", "Rephrase the audit summary and keep coordinating.", mgrTask.taskId);
			expect(talkRes.ok, `talk should succeed on active manager task: ${talkRes.message}`).toBe(true);
			expect(readTaskLedger(paths).get(mgrTask.taskId)?.state).toBe("active");

			const cancelled = await rt.finishTask("boss", mgrTask.taskId, { outcome: "cancelled", summary: "done for now" });
			expect(cancelled.ok).toBe(true);

			// 3) Leaf worker hitting the same cyber_policy error still enters pending_review as before (workers have no subordinate receipts to resume them).
			const workerTask = await rt.createTask("w1", "Audit bwrap sandbox", "boss");
			await waitFor(() => readTaskLedger(paths).get(workerTask.taskId)?.state === "pending_review");
			expect(readTaskLedger(paths).get(workerTask.taskId)?.state).toBe("pending_review");
		} finally {
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
