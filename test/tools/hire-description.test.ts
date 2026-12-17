import { describe, expect, it } from "vitest";
import { createHireTool as createBossHireTool } from "../../src/tools/boss/hire.js";
import { createHireTool as createMemberHireTool } from "../../src/tools/member/hire.js";

const bossHire = createBossHireTool(() => ({}) as never);
const memberHire = createMemberHireTool(1, () => true);

describe("hire tool descriptions present maxTeamSize cap without approval thresholds", () => {
	for (const [label, tool] of [
		["boss", bossHire],
		["member", memberHire],
	] as const) {
		it(`${label} hire description names maxTeamSize and states hires join directly with no approval`, () => {
			expect(tool.description).toContain("maxTeamSize");
			expect(tool.description).toContain("no approval needed");
			expect(tool.description).not.toContain("hireApprovalMinSize");
			expect(tool.description).not.toContain("growthApprovalThreshold");
		});

		it(`${label} hire description points at where maxTeamSize is configured`, () => {
			expect(tool.description).toContain(".pi/steward/config.json");
		});
	}
});
