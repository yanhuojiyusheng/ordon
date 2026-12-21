import { expect, it } from "vitest";
import { createWaitTool, type WaitRequest } from "../../src/tools/wait.ts";
import { bossFinishWfParametersSchema, memberFinishWfParametersSchema } from "../../src/tools/wf-schema.ts";

/**
 * Regression for BUG-21: `wait` called `signal?.throwIfAborted()`, so a user abort surfaced as a bare `AbortError`
 * instead of the shared cancelled result (`"<tool> cancelled."` + `{ status: "blocked", ok: false }` + `isError: true`).
 */

type ToolResult = {
	content: { type: "text"; text: string }[];
	details: Record<string, unknown>;
	isError?: boolean;
	terminate?: boolean;
};
type Executable = { execute: (...args: unknown[]) => Promise<ToolResult> };

const TOOL_CTX = {} as never;
const textOf = (result: ToolResult): string => result.content.map((part) => part.text).join("\n");
const abortedSignal = () => ({ aborted: true }) as unknown as AbortSignal;
const liveSignal = () => ({ aborted: false }) as unknown as AbortSignal;

it("wait answers an aborted signal with the shared cancelled result instead of throwing AbortError", async () => {
	let started = false;
	const tool = createWaitTool("boss", () => {
		started = true;
	}) as unknown as Executable;
	const result = await tool.execute("w1", {}, abortedSignal(), undefined, TOOL_CTX);
	expect(result.isError).toBe(true);
	expect(textOf(result)).toBe("wait cancelled.");
	expect(result.details).toEqual({ status: "blocked", ok: false });
	expect(started, "a cancelled wait must not start the barrier").toBe(false);
});

it("wait reaches the normal path on a non-aborted signal", async () => {
	const requests: unknown[] = [];
	const tool = createWaitTool("boss", (request) => {
		requests.push(request);
		return { skipped: true, reason: "nothing in flight" };
	}) as unknown as Executable;
	const result = await tool.execute("w2", {}, liveSignal(), undefined, TOOL_CTX);
	expect(result.isError).not.toBe(true);
	expect(requests).toHaveLength(1);
	expect(result.details).toMatchObject({ skipped: true });
});

it("wait exposes unified targets schema, prefix-routes bg-* vs wf-*/t-*, and silently merges legacy fields", async () => {
	const received: WaitRequest[] = [];
	const tool = createWaitTool("boss", (request) => {
		received.push(request);
		return undefined;
	});
	const props = Object.keys((tool.parameters as { properties: Record<string, unknown> }).properties);
	expect(props.sort()).toEqual(["events", "idleTimeoutMs", "mode", "targets"]);
	expect(props).not.toContain("tasks");
	expect(props).not.toContain("bgTasks");
	expect(props).not.toContain("wfId");

	const exec = tool as unknown as Executable;
	await exec.execute("w3", { targets: ["wf-1", "bg-2", "wf-3", "bg-2", "  "], mode: "all" }, liveSignal(), undefined, TOOL_CTX);
	expect(received[0]).toMatchObject({
		tasks: ["wf-1", "wf-3"],
		bgTasks: ["bg-2"],
		mode: "all",
	});

	// Legacy undeclared tasks / bgTasks / wfId / workflowId still merge cleanly without throwing.
	await exec.execute(
		"w4",
		{ tasks: ["t-1"], bgTasks: ["bg-9"], wfId: "wf-7", workflowId: "wf-8", mode: "any" },
		liveSignal(),
		undefined,
		TOOL_CTX,
	);
	expect(received[1]).toMatchObject({
		tasks: ["t-1", "wf-7", "wf-8"],
		bgTasks: ["bg-9"],
		mode: "any",
	});
});

it("finish_wf schemas expose only wfId and items (no redundant wfIds)", () => {
	const bossProps = Object.keys((bossFinishWfParametersSchema as { properties: Record<string, unknown> }).properties);
	const memberProps = Object.keys((memberFinishWfParametersSchema as { properties: Record<string, unknown> }).properties);
	expect(bossProps).toContain("wfId");
	expect(bossProps).toContain("items");
	expect(bossProps).not.toContain("wfIds");
	expect(memberProps).toContain("wfId");
	expect(memberProps).toContain("items");
	expect(memberProps).not.toContain("wfIds");
});
