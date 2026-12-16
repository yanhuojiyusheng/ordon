import { expect, it } from "vitest";
import { createWaitTool } from "../../src/tools/wait.ts";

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
