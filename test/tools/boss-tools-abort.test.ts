import { expect, it } from "vitest";
import { createDeptTool } from "../../src/tools/boss/dept.js";
import { createHireTool } from "../../src/tools/boss/hire.js";
import { createReworkTaskTool } from "../../src/tools/boss/rework-task.js";
import { createTalkTool } from "../../src/tools/boss/talk.js";
import type { StewardRuntime } from "../../src/workflow/runtime.js";

/**
 * Issue #4 (reviewer round 4, observations O1/O2): `hire` and `dept` used to call `signal.throwIfAborted()` at the top of
 * `execute`, so a user abort surfaced as an uncaught `AbortError` error card while `talk` / `rework_task` already returned a
 * clean `"<tool> cancelled."` result. These cases pin the shared cancelled shape and prove the guard is abort-only.
 */

type ToolResult = { content: { type: "text"; text: string }[]; details: Record<string, unknown>; isError?: boolean };
type Executable = { execute: (...args: unknown[]) => Promise<unknown> };

const abortedSignal = () => ({ aborted: true, throwIfAborted: () => undefined }) as unknown as AbortSignal;
const liveSignal = () => ({ aborted: false, throwIfAborted: () => undefined }) as unknown as AbortSignal;
const ctx = { cwd: "/tmp" } as never;

const call = async (tool: unknown, params: unknown, signal: AbortSignal): Promise<ToolResult> =>
	(await (tool as Executable).execute("call-1", params, signal, undefined, ctx)) as ToolResult;

/** `hireBlock()` is consulted before anything else on the live path, so a stub returning undefined keeps the tool inert. */
const idleRuntime = {
	config: { language: "en" },
	hireBlock: () => undefined,
} as unknown as StewardRuntime;
const getRuntime = () => idleRuntime;

const expectCancelled = (result: ToolResult, toolName: string): void => {
	expect(result.isError, `${toolName}: a user abort is reported through isError so the host card shows the cancelled reason`).toBe(true);
	expect(result.content.map((part) => part.text).join("\n"), `${toolName}: the cancelled text must name the tool`).toBe(`${toolName} cancelled.`);
	expect(result.details.status, `${toolName}: the shared cancelled shape carries status="blocked"`).toBe("blocked");
	expect(result.details.ok, `${toolName}: the shared cancelled shape carries ok=false`).toBe(false);
};

it("hire answers an aborted signal with the shared cancelled result instead of throwing AbortError", async () => {
	const result = await call(createHireTool(getRuntime), { members: [{ name: "n", codename: "c", persona: "p" }] }, abortedSignal());
	expectCancelled(result, "hire");
	// `HireDetails.status` allows "blocked" and `members` is required, so the cancelled shape must still carry the roster field.
	expect(result.details.members, "hire keeps its members field in the cancelled shape").toEqual([]);
});

it("dept answers an aborted signal with the shared cancelled result instead of throwing AbortError", async () => {
	const result = await call(createDeptTool(getRuntime), { action: "move", department: "d", members: ["m"] }, abortedSignal());
	expectCancelled(result, "dept");
});

it("talk / rework_task / hire / dept all abort into the same cancelled shape", async () => {
	const results = await Promise.all([
		call(createTalkTool(getRuntime), { target: "m", text: "t" }, abortedSignal()),
		call(createReworkTaskTool(getRuntime), { taskId: "t-1", text: "t" }, abortedSignal()),
		call(createHireTool(getRuntime), { members: [{ name: "n", codename: "c", persona: "p" }] }, abortedSignal()),
		call(createDeptTool(getRuntime), { action: "dissolve", department: "d" }, abortedSignal()),
	]);
	expect(results.map((result) => result.details.status), "every aborted Boss tool reports status=blocked").toEqual([
		"blocked",
		"blocked",
		"blocked",
		"blocked",
	]);
	expect(results.map((result) => result.isError), "every aborted Boss tool reports isError=true").toEqual([true, true, true, true]);
	expect(
		results.map((result) => Object.keys(result.details).sort()),
		"talk and dept expose exactly the shared {ok,status} keys; hire only adds its mandatory members field",
	).toEqual([["ok", "status"], ["ok", "status"], ["members", "ok", "status"], ["ok", "status"]]);
});

it("the cancellation guard only fires on abort, not on a live signal", async () => {
	const hire = await call(createHireTool(getRuntime), { members: [], departments: [] }, liveSignal());
	expect(hire.content.map((part) => part.text).join("\n"), "a live signal must reach the normal validation path").toBe(
		"hire requires at least one member in departments or members",
	);
	const dept = await call(createDeptTool(getRuntime), { action: "create" }, liveSignal());
	expect(dept.content.map((part) => part.text).join("\n"), "a live signal must reach the normal validation path").toBe(
		"dept create requires a department name and either an existing manager or hireManager.",
	);
});
