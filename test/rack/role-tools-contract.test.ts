/** Regression pin for #25: no role may register a tool that `checkReadOnlyRoleToolCall` unconditionally blocks for that same role. */
import { expect, it } from "vitest";
import { ROLE_TOOLS, checkReadOnlyRoleToolCall, toolsForRole } from "../../src/rack/rack-protocol.js";

const KNOWN_ROLES = ["manager", "worker", "reviewer", "planner"] as const;

it("role tool table: planner stays purely read-only and never registers the blocked command tools", () => {
	expect(ROLE_TOOLS.planner, "the planner allow list is the read-only planning set; bash/powershell must never come back").toStrictEqual(["read", "grep", "find", "ls", "codemode", "get_task", "plan", "talk", "report", "wait"]);
	expect(toolsForRole("planner"), "toolsForRole must hand rack exactly the same list the table declares").toStrictEqual([...ROLE_TOOLS.planner]);
	for (const tool of ["bash", "powershell", "write", "edit"]) {
		expect(ROLE_TOOLS.planner.includes(tool), `planner must not register ${tool}`).toBe(false);
	}
});

it("role tool table: no role registers a tool its own runtime guard would block (a registered-but-always-blocked tool only burns a model turn)", () => {
	for (const role of KNOWN_ROLES) {
		for (const tool of ROLE_TOOLS[role]) {
			// `mcp__*` names are never registered (they arrive through lazy loading), so every registered name must pass the guard.
			expect(
				checkReadOnlyRoleToolCall(role, { toolName: tool }),
				`ROLE_TOOLS.${role} registers ${tool}, but the runtime guard always blocks it for that role`,
			).toBeUndefined();
		}
	}
});

it("role tool table: the planner command guard stays as defense in depth for a name smuggled in through codemode", () => {
	for (const tool of ["bash", "powershell"]) {
		expect(checkReadOnlyRoleToolCall("planner", { toolName: tool })?.block, `planner must still be blocked from ${tool} if it ever reaches the tool_call boundary`).toBe(true);
	}
	expect(checkReadOnlyRoleToolCall("reviewer", { toolName: "bash" }), "reviewer's read-only sandboxed bash must stay allowed").toBeUndefined();
});
