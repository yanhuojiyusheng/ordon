import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ROLE_TOOLS } from "../../src/rack/rack-protocol.ts";

const probePath = fileURLToPath(new URL("../../scripts/bili-probe.mjs", import.meta.url));
const probeSource = readFileSync(probePath, "utf8");

/** Read a top-level `const NAME = ["a", "b"];` string array declared by the probe script. */
function declaredStringArray(name: string): string[] {
	const match = new RegExp(`^const ${name} = \\[([^\\]]*)\\];`, "m").exec(probeSource);
	expect(match, `scripts/bili-probe.mjs must declare ${name}`).not.toBeNull();
	return [...(match?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((entry) => entry[1] ?? "");
}

const nonManagerTools = new Set([...ROLE_TOOLS.worker, ...ROLE_TOOLS.reviewer, ...ROLE_TOOLS.explorer]);
const restrictedToolRoles = new Set([...ROLE_TOOLS.reviewer, ...ROLE_TOOLS.explorer]);

describe("bili-probe role tool contract", () => {
	it("MANAGEMENT_TOOLS matches the v3 manager-only tool set from ROLE_TOOLS", () => {
		const managerOnly = ROLE_TOOLS.manager.filter((tool) => !nonManagerTools.has(tool));
		// Pin the v3 primitives so a regression to the retired v1 task tools cannot hide behind an empty diff.
		expect(managerOnly).toEqual(
			expect.arrayContaining([
				"board",
				"hire",
				"fire",
				"dept",
				"pool",
				"create_wf",
				"update_wf",
				"finish_wf",
				"bg_task",
				"note",
			]),
		);
		expect(declaredStringArray("MANAGEMENT_TOOLS")).toEqual(managerOnly);
	});

	it("MANAGER_WORKER_SHARED_TOOLS matches the tools manager and worker share but reviewer/explorer lack", () => {
		const shared = ROLE_TOOLS.manager.filter(
			(tool) => ROLE_TOOLS.worker.includes(tool) && !restrictedToolRoles.has(tool),
		);
		expect(declaredStringArray("MANAGER_WORKER_SHARED_TOOLS")).toEqual(shared);
	});

	it("the probe never references the retired v1 task tools", () => {
		expect(probeSource).not.toMatch(/\b(create_task|update_task|rework_task|finish_task|get_task)\b/);
	});
});
