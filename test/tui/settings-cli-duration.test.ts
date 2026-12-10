import { expect, it } from "vitest";
import { parseSettingCliAssignment } from "../../src/tui/settings.ts";

/** Read only the duration field from the patch value (there is no patch when `ok:false`). */
function durationPatch(key: string, value: string): number | undefined {
	const res = parseSettingCliAssignment(key, value);
	if (!res.ok) return undefined;
	return (res.patch as Record<string, number | undefined>)[key];
}

const DURATION_KEYS = ["taskTimeoutMs", "maxTaskDurationMs"] as const;

it("settings/cli-duration：非法时长在 taskTimeoutMs/maxTaskDurationMs 下一律拒绝，绝不静默写 0 或 NaN", () => {
	for (const key of DURATION_KEYS) {
		for (const bad of ["15min", "abc", "0.5", "-5", "1.5m²", "NaN", "Infinity"]) {
			const res = parseSettingCliAssignment(key, bad);
			expect(res.ok, `${key}=${bad} 必须拒绝`).toBe(false);
			if (!res.ok) {
				expect(res.message.length, `${key}=${bad} 应给出可读报错`).toBeGreaterThan(0);
			}
		}
		// An empty value goes to the usage hint and likewise must never be written.
		const empty = parseSettingCliAssignment(key, "");
		expect(empty.ok, `${key} 空值必须拒绝`).toBe(false);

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
			expect(Number.isNaN(got as number), `${key}=${value} 不得写出 NaN`).toBe(false);
			expect(got, `${key}=${value} 应解析为 ${expected}`).toBe(expected);
		}
	}
});

it("settings/cli-duration：stallTimeoutMs 对非法输入（含 NaN 逃逸）报错，且仍要求 ≥ 1ms", () => {
	for (const bad of ["15min", "abc", "0.5", "-5", "0", "off", "none", "无"]) {
		const res = parseSettingCliAssignment("stallTimeoutMs", bad);
		expect(res.ok, `stallTimeoutMs=${bad} 必须拒绝`).toBe(false);
	}
	// The old code only checked `ms < 1`; when parseDurationLabel returned NaN, `NaN < 1 === false` let NaN into the config.
	const nanEscape = parseSettingCliAssignment("stallTimeoutMs", "abc");
	expect(nanEscape.ok, "NaN 绝不能逃逸为合法配置").toBe(false);

	expect(durationPatch("stallTimeoutMs", "120s"), "120s 应解析为 120000").toBe(120_000);
	expect(durationPatch("stallTimeoutMs", "2m"), "2m 应解析为 120000").toBe(120_000);
	expect(durationPatch("stallTimeoutMs", "900ms"), "900ms 应解析为 900").toBe(900);
	expect(Number.isNaN(durationPatch("stallTimeoutMs", "120s") as number)).toBe(false);
});

it("settings/cli-duration：其它数值分支同样不做 NaN 静默放行（回归护栏）", () => {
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
		expect(res.ok, `${key}=${value} 必须拒绝`).toBe(false);
	}
	const validSpan = parseSettingCliAssignment("directSpanRemindThreshold", "9");
	expect(validSpan.ok && validSpan.patch.directSpanRemindThreshold === 9).toBe(true);
	const offSpan = parseSettingCliAssignment("directSpanRemindThreshold", "off");
	expect(offSpan.ok && offSpan.patch.directSpanRemindThreshold === 0).toBe(true);
});
