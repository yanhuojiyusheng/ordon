import { expect, it } from "vitest";
import type { MemberRpcPayload, MemberRpcReply } from "../../src/rack/rack-protocol.ts";
import type { MemberActiveTaskRef } from "../../src/tools/member/plan.ts";
import { createMemberPlanTool } from "../../src/tools/member/plan.ts";

/**
 * A delivered (pending_review) task's plan is archived: the tool preflight must answer every write attempt with the
 * same gentle archived receipt the host returns (no isError, no host RPC, no emitted event), instead of rejecting
 * partial updates with "No unfinished task of yours matches …".
 */

type ToolResult = {
	content: { type: "text"; text: string }[];
	details: Record<string, unknown>;
	isError?: boolean;
};
type Executable = { execute: (...args: unknown[]) => Promise<ToolResult> };

const TOOL_CTX = {} as never;
const textOf = (result: ToolResult): string => result.content.map((part) => part.text).join("\n");
const partialSteps = [
	{ title: "rewrite step a", status: "in_progress" as const },
	{ title: "rewrite step b", status: "pending" as const },
];

function harness(
	tasks: MemberActiveTaskRef[],
	options: { recentlyDone?: boolean; hostReply?: MemberRpcReply } = {},
) {
	const hostCalls: MemberRpcPayload[] = [];
	const emitted: unknown[] = [];
	const tool = createMemberPlanTool(
		1,
		() => tasks,
		(event) => {
			emitted.push(event);
			return true;
		},
		"worker",
		() => options.recentlyDone === true,
		undefined,
		async (request) => {
			hostCalls.push(request);
			const taskId = request.kind === "plan" ? request.taskId : undefined;
			const steps = request.kind === "plan" ? (request.steps ?? []) : [];
			return (
				options.hostReply ?? {
					ok: true,
					text: "Plan updated",
					details: { planStatus: "updated", taskId, steps },
				}
			);
		},
	) as unknown as Executable;
	return { tool, hostCalls, emitted };
}

it("plan tool answers a partial steps update on a pending_review taskId with the gentle archived receipt", async () => {
	const { tool, hostCalls, emitted } = harness([{ taskId: "t-pending", state: "pending_review" }]);
	const result = await tool.execute("p1", { taskId: "t-pending", steps: partialSteps }, undefined, undefined, TOOL_CTX);
	expect(result.isError, `a pending_review partial update must not be an error: ${textOf(result)}`).toBeUndefined();
	expect(textOf(result)).toBe("Plan already archived on deliver");
	expect(result.details).toMatchObject({ status: "archived", taskId: "t-pending" });
	expect(hostCalls, "the archived preflight must not reach member_rpc").toEqual([]);
	expect(emitted, "the archived preflight must not emit a plan event").toEqual([]);
});

it("plan tool answers a partial steps update without taskId when the only own task is pending_review", async () => {
	const { tool, hostCalls, emitted } = harness([{ taskId: "t-pending-only", state: "pending_review" }]);
	const result = await tool.execute("p2", { steps: partialSteps }, undefined, undefined, TOOL_CTX);
	expect(result.isError, `a pending_review partial update must not be an error: ${textOf(result)}`).toBeUndefined();
	expect(textOf(result)).toBe("Plan already archived on deliver");
	expect(result.details).toMatchObject({ status: "archived" });
	expect(hostCalls).toEqual([]);
	expect(emitted).toEqual([]);
});

it("plan tool keeps the archived receipt for advance and clear on pending_review tasks", async () => {
	const { tool, hostCalls, emitted } = harness([{ taskId: "t-pending", state: "pending_review" }]);
	const advanced = await tool.execute("p3", { taskId: "t-pending", advance: true }, undefined, undefined, TOOL_CTX);
	expect(advanced.isError).toBeUndefined();
	expect(textOf(advanced)).toBe("Plan already archived on deliver");
	const cleared = await tool.execute("p4", { taskId: "t-pending", steps: [] }, undefined, undefined, TOOL_CTX);
	expect(cleared.isError).toBeUndefined();
	expect(textOf(cleared)).toBe("Plan already archived on deliver");
	expect(hostCalls).toEqual([]);
	expect(emitted).toEqual([]);
});

it("plan tool still writes an active task's partial steps through the host RPC", async () => {
	const { tool, hostCalls } = harness([{ taskId: "t-active", state: "active" }]);
	const result = await tool.execute("p5", { taskId: "t-active", steps: partialSteps }, undefined, undefined, TOOL_CTX);
	expect(result.isError, textOf(result)).toBeUndefined();
	expect(textOf(result)).toBe("Plan updated");
	expect(hostCalls).toHaveLength(1);
	expect(hostCalls[0]).toMatchObject({ kind: "plan", taskId: "t-active", steps: partialSteps });
});

it("plan tool keeps strict refusals for foreign taskIds and already-settled tickets", async () => {
	const foreign = harness([{ taskId: "t-pending", state: "pending_review" }]);
	const foreignResult = await foreign.tool.execute(
		"p6",
		{ taskId: "t-other", steps: partialSteps },
		undefined,
		undefined,
		TOOL_CTX,
	);
	expect(foreignResult.isError).toBe(true);
	expect(textOf(foreignResult)).toContain("No unfinished task of yours matches t-other");
	expect(foreign.hostCalls).toEqual([]);

	const settled = harness([], { recentlyDone: true });
	const settledResult = await settled.tool.execute("p7", { steps: partialSteps }, undefined, undefined, TOOL_CTX);
	expect(settledResult.isError).toBe(true);
	expect(settled.hostCalls).toEqual([]);
});
