/** Regression pin for #25: no role may register a tool that `checkReadOnlyRoleToolCall` unconditionally blocks for that same role. */
import { expect, it } from "vitest";
import {
	BILI_TOOL_NAMES,
	ROLE_TOOLS,
	checkReadOnlyRoleToolCall,
	isBiliExtension,
	isBiliPackageSource,
	toolsForRole,
} from "../../src/rack/rack-protocol.js";

const KNOWN_ROLES = ["manager", "worker", "reviewer", "explorer"] as const;

it("role tool table: reviewer stays read-only with bash and never registers write/edit", () => {
	expect(ROLE_TOOLS.reviewer, "the reviewer allow list is the read-only review set with bash and bg_task").toStrictEqual(["read", "grep", "find", "ls", "bash", "codemode", "get_wf", "plan", "bg_task", "talk", "deliver", "report", "wait"]);
	expect(toolsForRole("reviewer"), "toolsForRole must hand rack exactly the same list the table declares").toStrictEqual([...ROLE_TOOLS.reviewer]);
	for (const tool of ["write", "edit"]) {
		expect(ROLE_TOOLS.reviewer.includes(tool), `reviewer must not register ${tool}`).toBe(false);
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

it("role tool table: reviewer and explorer write/edit/mcp guards stay as defense in depth while sandboxed bash stays allowed", () => {
	for (const role of ["reviewer", "explorer"] as const) {
		expect(ROLE_TOOLS[role], `${role} allow list is the read-only set with bash and bg_task`).toStrictEqual(["read", "grep", "find", "ls", "bash", "codemode", "get_wf", "plan", "bg_task", "talk", "deliver", "report", "wait"]);
		expect(toolsForRole(role), `toolsForRole(${role}) must match ROLE_TOOLS.${role}`).toStrictEqual([...ROLE_TOOLS[role]]);
		for (const tool of ["write", "edit", "mcp__demo__mutate"]) {
			expect(checkReadOnlyRoleToolCall(role, { toolName: tool })?.block, `${role} must be blocked from ${tool} if it ever reaches the tool_call boundary`).toBe(true);
		}
		expect(checkReadOnlyRoleToolCall(role, { toolName: "bash" }), `${role}'s read-only sandboxed bash must stay allowed`).toBeUndefined();
	}
});

it("role tool table: explorer blocks all bili tools and bili detectors cover renamed packages and minimal tool sets", () => {
	for (const tool of BILI_TOOL_NAMES) {
		expect(checkReadOnlyRoleToolCall("explorer", { toolName: tool })?.block, `explorer must block bili tool ${tool}`).toBe(true);
		expect(checkReadOnlyRoleToolCall("reviewer", { toolName: tool }), `reviewer keeps bili tool ${tool}`).toBeUndefined();
	}
	for (const src of [
		"/home/u/billion-context",
		"npm:pi-billion-context@1.0.0",
		"~/.pi/agent/extensions/bili.ts",
		{ source: "/opt/pi-bili/index.ts" },
	]) {
		expect(isBiliPackageSource(src), `isBiliPackageSource must match ${JSON.stringify(src)}`).toBe(true);
	}
	expect(isBiliPackageSource("ordon")).toBe(false);
	expect(isBiliExtension({ path: "/x/custom.js", tools: new Map([["compress", {}], ["decompress", {}]]) })).toBe(true);
	expect(isBiliExtension({ path: "/x/custom.js", tools: new Map([["acp_rule", {}]]) })).toBe(true);
	expect(isBiliExtension({ path: "/x/pi-bili/index.ts" })).toBe(true);
	expect(isBiliExtension({ path: "/x/other.js", tools: new Map([["read", {}]]) })).toBe(false);
});
