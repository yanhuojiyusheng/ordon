import { describe, expect, it } from "vitest";
import { createHireTool as createBossHireTool } from "../../src/tools/boss/hire.js";
import { createHireTool as createMemberHireTool } from "../../src/tools/member/hire.js";

const bossHire = createBossHireTool(() => ({}) as never);
const memberHire = createMemberHireTool(1, () => true);

describe("hire tool descriptions present approval thresholds as configurable defaults", () => {
	for (const [label, tool] of [
		["boss", bossHire],
		["member", memberHire],
	] as const) {
		it(`${label} hire description names the default approval-start size and its config key`, () => {
			expect(tool.description).toContain("default 10");
			expect(tool.description).toContain("hireApprovalMinSize");
		});

		it(`${label} hire description names the default growth threshold and its config key`, () => {
			expect(tool.description).toContain("default 30%");
			expect(tool.description).toContain("growthApprovalThreshold");
		});

		it(`${label} hire description points at where the thresholds are configured`, () => {
			expect(tool.description).toContain(".pi/steward/config.json");
		});
	}
});
