import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { AssignedTaskRecord } from "../../src/workflow/runtime-types.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { buildSampleTeam, rtOf, type TestRuntime } from "./_task-model-fixture.ts";

function seedPendingReview(rt: TestRuntime, record: Partial<AssignedTaskRecord> & { taskId: string }): void {
	rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
		tasks.set(record.taskId, {
			taskId: record.taskId,
			target: "w1",
			assigner: "boss",
			assignerLabel: "boss",
			text: "work awaiting settlement",
			state: "pending_review",
			reportPath: `/tmp/${record.taskId}.md`,
			createdAt: Date.now(),
			...record,
		});
		markDirty();
	});
}

async function withTalkRuntime(run: (rt: TestRuntime, inserts: Array<{ name: string; text: string }>) => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "steward-talk-"));
	buildSampleTeam(dir);
	const rt = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-talk", deliverToBoss: () => {} }));
	const inserts: Array<{ name: string; text: string }> = [];
	rt.pool.insert = async (name, text) => {
		inserts.push({ name, text });
		return "";
	};
	rt.pool.say = async () => {};
	try {
		rt.start();
		await run(rt, inserts);
	} finally {
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
}

it("talk pending_review notice uses workflowId instead of step taskId for create_wf", async () => {
	await withTalkRuntime(async (rt) => {
		seedPendingReview(rt, { taskId: "t-step-1", workflowId: "wf-root-1", workflowNodeId: "node-1" });
		const result = await rt.sendTalk("boss", "w1", "quick question about the review?");
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.message).toContain('create_wf({ wfId: "wf-root-1"');
		expect(result.message).toContain("(wf-root-1) awaiting settlement");
		expect(result.message).not.toContain("t-step-1");
	});
});

it("talk pending_review notice deduplicates shared workflowIds and falls back to taskId when workflowId is absent", async () => {
	await withTalkRuntime(async (rt) => {
		seedPendingReview(rt, { taskId: "t-step-1", workflowId: "wf-root-1" });
		seedPendingReview(rt, { taskId: "t-step-2", workflowId: "wf-root-1" });
		seedPendingReview(rt, { taskId: "t-legacy-1" });
		const result = await rt.sendTalk("boss", "w1", "quick question about the review?");
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.message).toContain("(wf-root-1, t-legacy-1) awaiting settlement");
		expect(result.message).toContain('create_wf({ wfId: "wf-root-1"');
		expect(result.message).not.toContain("t-step-1");
		expect(result.message).not.toContain("t-step-2");
	});
});

it("talk with explicit taskId resolves the linked pending_review task's workflowId", async () => {
	await withTalkRuntime(async (rt) => {
		seedPendingReview(rt, { taskId: "t-step-1", workflowId: "wf-root-1" });
		const result = await rt.sendTalk("boss", "w1", "quick question about the review?", "t-step-1");
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.message).toContain('create_wf({ wfId: "wf-root-1"');
		expect(result.message).not.toContain("t-step-1");
	});
});
