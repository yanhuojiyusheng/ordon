import { expect, it } from "vitest";
import type { MemberRpcPayload, MemberRpcReply } from "../../src/rack/rack-protocol.ts";
import type { MemberActiveTaskRef } from "../../src/tools/member/plan.ts";
import { createMemberPlanTool } from "../../src/tools/member/plan.ts";

/**
 * Regression for BUG-20: the RPC failure path flattened every `!reply.ok` into `refused(reply.text)`, dropping
 * `details.status` (`unknown`/`not-sent`) and `requestId`. An `advance` is not idempotent, so an aborted RPC whose
 * outcome is unknown must keep that status and warn against blindly resending the advance.
 */

type ToolResult = {
	content: { type: "text"; text: string }[];
	details: Record<string, unknown>;
	isError?: boolean;
};
type Executable = { execute: (...args: unknown[]) => Promise<ToolResult> };

const TOOL_CTX = {} as never;
const textOf = (result: ToolResult): string => result.content.map((part) => part.text).join("\n");
const openTasks: MemberActiveTaskRef[] = [{ taskId: "t-1", state: "active" }];

const makeTool = (callHost: (request: MemberRpcPayload) => Promise<MemberRpcReply>): Executable =>
	createMemberPlanTool(1, () => openTasks, () => true, "worker", undefined, undefined, callHost) as unknown as Executable;

it("plan keeps status=unknown and requestId when the host RPC outcome is unknown", async () => {
	const tool = makeTool(async () => ({
		ok: false,
		text: "The request had already been sent; the outcome is unknown.",
		details: { status: "unknown" },
	}));
	const result = await tool.execute("p1", { advance: true }, undefined, undefined, TOOL_CTX);
	expect(result.isError).toBe(true);
	expect(result.details).toMatchObject({ status: "unknown", ok: false });
	expect(typeof result.details.requestId, "the unknown result keeps the requestId for correlation").toBe("string");
	expect(String(result.details.requestId)).toMatch(/^plan-/);
	expect(textOf(result), "the reply text is preserved").toContain("outcome is unknown");
	expect(textOf(result), "and the model is told to verify before retrying an advance").toContain("may already have been applied");
	expect(textOf(result)).toContain("Check the current plan (get_wf) before retrying");
	expect(textOf(result), "plan recovery hints must not reference removed tools").not.toMatch(
		/\b(?:get_task|finish_task|create_task|update_task|rework_task|dispatch_task)\b/,
	);
});

it("plan preserves not-sent text and requestId as an explicit error", async () => {
	const tool = makeTool(async () => ({
		ok: false,
		text: "The foreground did not pick up this request; nothing was executed and retrying is safe.",
		details: { status: "not-sent" },
	}));
	const result = await tool.execute("p2", { advance: true }, undefined, undefined, TOOL_CTX);
	expect(result.isError).toBe(true);
	expect(result.details).toMatchObject({ status: "error", ok: false });
	expect(String(result.details.requestId)).toMatch(/^plan-/);
	expect(textOf(result)).toContain("retrying is safe");
});
