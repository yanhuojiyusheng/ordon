import { expect, it } from "vitest";
import type { MemberRpcPayload, MemberRpcReply } from "../../src/rack/rack-protocol.ts";
import { createFinishTaskTool } from "../../src/tools/boss/finish-task.ts";
import { createMemberFinishTaskTool } from "../../src/tools/member/finish-task.ts";
import type { StewardRuntime } from "../../src/workflow/runtime.ts";
import type { FinishTaskOptions, FinishTasksBatchOptions } from "../../src/workflow/tasks/settlement.ts";

/**
 * Regression for BUG-19: the `taskId`/`taskIds` paths dropped the top-level `dismissedFindings`, so
 * `[FOLLOW-UP TRACKING]` silently lost them. Single-task calls must forward them; a multi-task batch has no single owning
 * task, so a top-level list is refused explicitly and the caller is pointed at `items[].dismissedFindings`.
 */

type ToolResult = {
	content: { type: "text"; text: string }[];
	details: Record<string, unknown>;
	isError?: boolean;
};
type Executable = { execute: (...args: unknown[]) => Promise<ToolResult> };

const TOOL_CTX = {} as never;
const textOf = (result: ToolResult): string => result.content.map((part) => part.text).join("\n");
const findings = [{ ref: "#3", reason: "Pre-existing, out of scope for this fix" }];

it("member finish_task single taskId forwards top-level dismissedFindings to the host", async () => {
	const payloads: MemberRpcPayload[] = [];
	const callHost = async (request: MemberRpcPayload): Promise<MemberRpcReply> => {
		payloads.push(request);
		return { ok: true, text: "Closed t-1", details: { taskId: "t-1", target: "w1", codename: "Al" } };
	};
	const tool = createMemberFinishTaskTool(1, () => true, callHost) as unknown as Executable;

	const result = await tool.execute("f1", { taskId: "t-1", dismissedFindings: findings }, undefined, undefined, TOOL_CTX);
	expect(result.isError, textOf(result)).not.toBe(true);
	expect(payloads).toHaveLength(1);
	expect(payloads[0], "the member request carries the dismissed findings").toMatchObject({
		kind: "finish_task",
		taskId: "t-1",
		dismissedFindings: findings,
	});
});

it("member finish_task refuses top-level dismissedFindings on a multi-task batch instead of dropping them", async () => {
	const payloads: MemberRpcPayload[] = [];
	const callHost = async (request: MemberRpcPayload): Promise<MemberRpcReply> => {
		payloads.push(request);
		return { ok: true, text: "unexpected" };
	};
	const tool = createMemberFinishTaskTool(1, () => true, callHost) as unknown as Executable;

	const taskIdsBatch = await tool.execute("f2", { taskIds: ["t-1", "t-2"], dismissedFindings: findings }, undefined, undefined, TOOL_CTX);
	expect(taskIdsBatch.isError).toBe(true);
	expect(textOf(taskIdsBatch)).toContain("items[].dismissedFindings");
	expect(payloads, "the ambiguous batch never reaches the host").toHaveLength(0);

	const itemsBatch = await tool.execute(
		"f3",
		{ items: [{ taskId: "t-1" }, { taskId: "t-2" }], dismissedFindings: findings },
		undefined,
		undefined,
		TOOL_CTX,
	);
	expect(itemsBatch.isError).toBe(true);
	expect(textOf(itemsBatch)).toContain("items[].dismissedFindings");
	expect(payloads).toHaveLength(0);
});

it("member finish_task items keep per-item dismissedFindings working", async () => {
	const payloads: MemberRpcPayload[] = [];
	const callHost = async (request: MemberRpcPayload): Promise<MemberRpcReply> => {
		payloads.push(request);
		return { ok: true, text: "Closed t-1", details: { taskId: "t-1", target: "w1", codename: "Al" } };
	};
	const tool = createMemberFinishTaskTool(1, () => true, callHost) as unknown as Executable;

	const result = await tool.execute(
		"f4",
		{ items: [{ taskId: "t-1", dismissedFindings: findings }] },
		undefined,
		undefined,
		TOOL_CTX,
	);
	expect(result.isError, textOf(result)).not.toBe(true);
	expect(payloads[0]).toMatchObject({ kind: "finish_task", items: [{ taskId: "t-1", dismissedFindings: findings }] });
});

it("boss finish_task forwards dismissedFindings on a single close and refuses them on a multi-task batch", async () => {
	const singleOptions: FinishTaskOptions[] = [];
	const batchOptions: FinishTasksBatchOptions[] = [];
	const runtime = {
		config: { language: "en" },
		currentTask: undefined,
		finishTask: async (_actor: string, taskId: string, options: FinishTaskOptions) => {
			singleOptions.push(options);
			return { ok: true as const, taskId, target: "w1", codename: "Al", outcome: "done" as const, message: "Closed t-1" };
		},
		finishTasks: async (_actor: string, _ids: readonly string[], options: FinishTasksBatchOptions) => {
			batchOptions.push(options);
			return { ok: true, outcome: "done" as const, results: [], succeeded: 0, failed: 0, message: "unexpected" };
		},
	} as unknown as StewardRuntime;
	const tool = createFinishTaskTool(() => runtime) as unknown as Executable;

	const single = await tool.execute("b1", { taskId: "t-1", dismissedFindings: findings }, undefined, undefined, TOOL_CTX);
	expect(single.isError, textOf(single)).not.toBe(true);
	expect(singleOptions[0], "single close forwards the top-level findings to finishTask").toMatchObject({
		dismissedFindings: findings,
	});

	const batch = await tool.execute("b2", { taskIds: ["t-1", "t-2"], dismissedFindings: findings }, undefined, undefined, TOOL_CTX);
	expect(batch.isError).toBe(true);
	expect(textOf(batch)).toContain("items[].dismissedFindings");
	expect(batchOptions, "the ambiguous batch never reaches finishTasks").toHaveLength(0);

	const itemsBatch = await tool.execute(
		"b3",
		{ items: [{ taskId: "t-1" }, { taskId: "t-2" }], dismissedFindings: findings },
		undefined,
		undefined,
		TOOL_CTX,
	);
	expect(itemsBatch.isError).toBe(true);
	expect(batchOptions).toHaveLength(0);
});
