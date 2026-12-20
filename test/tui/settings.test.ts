import { expect, it } from "vitest";
import { parseSettingCliAssignment } from "../../src/tui/settings.ts";

it("settings: triggerRatio rejects empty or malformed percent values", () => {
	for (const bad of ["%", " %", "abc%", "%50", "50%%", "1e2%", ".5%", "-10%"]) {
		const res = parseSettingCliAssignment("memberCompaction.triggerRatio", bad);
		expect(res.ok, `${bad} must be rejected`).toBe(false);
		if (!res.ok) expect(res.message.length).toBeGreaterThan(0);
	}
});

it("settings: triggerRatio keeps valid percent and ratio semantics", () => {
	const cases: Array<[string, number]> = [
		["0%", 0],
		["50%", 0.5],
		["0.5", 0.5],
		["10%", 0.1],
		["99%", 0.99],
		[" 50 % ", 0.5],
	];
	for (const [value, expected] of cases) {
		const res = parseSettingCliAssignment("memberCompaction.triggerRatio", value);
		expect(res.ok, `${value} should be accepted`).toBe(true);
		if (res.ok) expect(res.patch.memberCompaction?.triggerRatio).toBe(expected);
	}
});
