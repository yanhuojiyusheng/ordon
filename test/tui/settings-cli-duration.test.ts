import { expect, it } from "vitest";
import { parseSettingCliAssignment } from "../../src/tui/settings.ts";

/** Read only the duration field from the patch value (there is no patch when `ok:false`). */
function durationPatch(key: string, value: string): number | undefined {
	const res = parseSettingCliAssignment(key, value);
	if (!res.ok) return undefined;
	return (res.patch as Record<string, number | undefined>)[key];
}

const DURATION_KEYS = ["taskTimeoutMs", "maxTaskDurationMs"] as const;

it("settings/cli-duration: illegal durations are always rejected for taskTimeoutMs/maxTaskDurationMs, never silently written as 0 or NaN", () => {
	for (const key of DURATION_KEYS) {
		for (const bad of ["15min", "abc", "0.5", "-5", "1.5m²", "NaN", "Infinity"]) {
			const res = parseSettingCliAssignment(key, bad);
			expect(res.ok, `${key}=${bad} must be rejected`).toBe(false);
			if (!res.ok) {
				expect(res.message.length, `${key}=${bad} should produce a readable error`).toBeGreaterThan(0);
			}
		}
		// An empty value goes to the usage hint and likewise must never be written.
		const empty = parseSettingCliAssignment(key, "");
		expect(empty.ok, `${key} empty value must be rejected`).toBe(false);

		// A legal spelling must still be writable, and NaN must never appear.
		const cases: Array<[string, number]> = [
			["15m", 900_000],
			["900s", 900_000],
			["900ms", 900],
			["0.5m", 30_000],
			["1234", 1_234],
			["0", 0],
			["off", 0],
			["none", 0],
			["unlimited", 0],
			["关闭", 0],
			["不限", 0],
		];
		for (const [value, expected] of cases) {
			const got = durationPatch(key, value);
			expect(Number.isNaN(got as number), `${key}=${value} must not write NaN`).toBe(false);
			expect(got, `${key}=${value} should parse to ${expected}`).toBe(expected);
		}
	}
});

it("settings/cli-duration: stallTimeoutMs reports illegal input (including a NaN escape) and still requires >= 1ms", () => {
	for (const bad of ["15min", "abc", "0.5", "-5", "0", "off", "none", "无"]) {
		const res = parseSettingCliAssignment("stallTimeoutMs", bad);
		expect(res.ok, `stallTimeoutMs=${bad} must be rejected`).toBe(false);
	}
	// The old code only checked `ms < 1`; when parseDurationLabel returned NaN, `NaN < 1 === false` let NaN into the config.
	const nanEscape = parseSettingCliAssignment("stallTimeoutMs", "abc");
	expect(nanEscape.ok, "NaN must never escape as valid config").toBe(false);

	expect(durationPatch("stallTimeoutMs", "120s"), "120s should parse to 120000").toBe(120_000);
	expect(durationPatch("stallTimeoutMs", "2m"), "2m should parse to 120000").toBe(120_000);
	expect(durationPatch("stallTimeoutMs", "900ms"), "900ms should parse to 900").toBe(900);
	expect(Number.isNaN(durationPatch("stallTimeoutMs", "120s") as number)).toBe(false);
});

it("settings/cli-duration: growthApprovalThreshold stays within the panel's 0–1 (0–100%) range so approval cannot be silently disabled", () => {
	// The panel caps this ratio at 100%; a CLI value above 1 never triggers the expansion-approval gate at all.
	for (const bad of ["1.5", "2", "101%", "150%", "-0.1", "-10%"]) {
		const res = parseSettingCliAssignment("growthApprovalThreshold", bad);
		expect(res.ok, `growthApprovalThreshold=${bad} must be rejected`).toBe(false);
	}
	for (const [value, expected] of [
		["0", 0],
		["0.3", 0.3],
		["30%", 0.3],
		["1", 1],
		["100%", 1],
	] as const) {
		const res = parseSettingCliAssignment("growthApprovalThreshold", value);
		expect(res.ok, `growthApprovalThreshold=${value} is in range and must be accepted`).toBe(true);
		if (res.ok) expect(res.patch.growthApprovalThreshold, `growthApprovalThreshold=${value} should parse to ${expected}`).toBe(expected);
	}
});

it("settings/cli-duration: other numeric branches likewise never let NaN through silently (regression guard)", () => {
	for (const [key, value] of [
		["growthApprovalThreshold", "abc"],
		["rackSize", "abc"],
		["maxTeamSize", "2.5"],
		["maxDepartmentDepth", "-1"],
		["hireApprovalMinSize", "abc"],
		["directSpanRemindThreshold", "abc"],
		["directSpanRemindThreshold", "-1"],
		["directSpanRemindThreshold", "3.5"],
		["memberCompaction.maxTokens", "abc"],
		["cloneInlineTokenLimit", "abc"],
	] as const) {
		const res = parseSettingCliAssignment(key, value);
		expect(res.ok, `${key}=${value} must be rejected`).toBe(false);
	}
	const validSpan = parseSettingCliAssignment("directSpanRemindThreshold", "9");
	expect(validSpan.ok && validSpan.patch.directSpanRemindThreshold === 9).toBe(true);
	const offSpan = parseSettingCliAssignment("directSpanRemindThreshold", "off");
	expect(offSpan.ok && offSpan.patch.directSpanRemindThreshold === 0).toBe(true);
});
