import { expect, it } from "vitest";
import type { ConfigPatch, ConfigScope } from "../../src/project/config.ts";
import { DEFAULT_CONFIG, type StewardConfig } from "../../src/team/types.ts";
import {
	parseSettingCliAssignment,
	StewardSettingsComponent,
	type StewardSettingsBridge,
} from "../../src/tui/settings.ts";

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

function createPanelHarness(initial: Partial<StewardConfig>) {
	let cfg: StewardConfig = {
		...DEFAULT_CONFIG,
		language: "en",
		...initial,
		memberCompaction: { ...DEFAULT_CONFIG.memberCompaction, ...(initial.memberCompaction ?? {}) },
	};
	const patches: ConfigPatch[] = [];
	const bridge: StewardSettingsBridge = {
		getConfig: () => cfg,
		getAvailableScopes: () => ["project"],
		getInitialScope: () => "project",
		describeScope: (scope: ConfigScope) => scope,
		getAvailableModels: () => [],
		applyPatch: (patch) => {
			patches.push(patch);
			cfg = {
				...cfg,
				...(patch.taskTimeoutMs !== undefined ? { taskTimeoutMs: patch.taskTimeoutMs } : {}),
				...(patch.maxTaskDurationMs !== undefined ? { maxTaskDurationMs: patch.maxTaskDurationMs } : {}),
				...(patch.stallTimeoutMs !== undefined ? { stallTimeoutMs: patch.stallTimeoutMs } : {}),
				...(patch.cloneInlineTokenLimit !== undefined ? { cloneInlineTokenLimit: patch.cloneInlineTokenLimit } : {}),
				...(patch.growthApprovalThreshold !== undefined ? { growthApprovalThreshold: patch.growthApprovalThreshold } : {}),
				memberCompaction: {
					...cfg.memberCompaction,
					...(patch.memberCompaction?.triggerRatio !== undefined
						? { triggerRatio: patch.memberCompaction.triggerRatio }
						: {}),
					...(patch.memberCompaction && "maxTokens" in patch.memberCompaction
						? { maxTokens: patch.memberCompaction.maxTokens === null ? undefined : patch.memberCompaction.maxTokens }
						: {}),
				},
			};
			return { ok: true, message: "saved", config: cfg };
		},
	};
	const panel = new StewardSettingsComponent(bridge, undefined, () => {});
	return {
		panel,
		getConfig: () => cfg,
		patches,
		selectByLabel(label: string) {
			for (let i = 0; i < 40; i += 1) {
				const lines = panel.render(120);
				if (lines.some((line) => line.startsWith("→ ") && line.includes(label))) return;
				panel.handleInput("\x1b[B");
			}
			throw new Error(`setting row not found: ${label}`);
		},
	};
}

it("settings/tui-numeric: sub-minute taskTimeoutMs (30s) is never overwritten on unchanged Enter or zeroed on a single Left arrow", () => {
	const h = createPanelHarness({ taskTimeoutMs: 30_000 });
	h.selectByLabel("Task Inactivity Timeout (m)");
	// List shows 30s.
	expect(h.panel.render(120).some((l) => l.startsWith("→ ") && l.includes("30s"))).toBe(true);

	// Open numeric editor: must prefill "30s" (not rounded "1"), and pressing Enter unchanged must be a no-op.
	h.panel.handleInput("\r");
	const editorScreen = h.panel.render(120).join("\n");
	expect(editorScreen, "editor must preserve exact 30s label instead of rounding to 1").toContain("30s");
	h.panel.handleInput("\r");
	expect(h.patches.length, "unchanged Enter must not write any patch").toBe(0);
	expect(h.getConfig().taskTimeoutMs, "taskTimeoutMs must stay 30_000").toBe(30_000);

	// Pressing Left once from 30s must step down within sub-minute stops (15s), never jump straight to 0 (Off).
	h.panel.handleInput("\x1b[D");
	expect(h.getConfig().taskTimeoutMs, "Left from 30s must step to 15s, not disable timeout (0)").toBe(15_000);
	// Pressing Right returns to 30s, then 1m.
	h.panel.handleInput("\x1b[C");
	expect(h.getConfig().taskTimeoutMs).toBe(30_000);
	h.panel.handleInput("\x1b[C");
	expect(h.getConfig().taskTimeoutMs).toBe(60_000);

	// Deliberate edits in the editor still accept both unit durations ("45s", "0.5m") and bare integer minutes ("15", "0"),
	// while rejecting bare decimals ("0.5").
	h.panel.handleInput("\r");
	h.panel.handleInput("\x15"); // Ctrl+U clear
	for (const ch of "45s") h.panel.handleInput(ch);
	h.panel.handleInput("\r");
	expect(h.getConfig().taskTimeoutMs).toBe(45_000);

	h.panel.handleInput("\r");
	h.panel.handleInput("\x15");
	for (const ch of "0.5") h.panel.handleInput(ch);
	h.panel.handleInput("\r");
	expect(h.getConfig().taskTimeoutMs, "bare decimal without unit must be rejected").toBe(45_000);
	h.panel.handleInput("\x15");
	for (const ch of "15") h.panel.handleInput(ch);
	h.panel.handleInput("\r");
	expect(h.getConfig().taskTimeoutMs, "bare integer minutes still commit minutes * 60_000").toBe(900_000);

	h.panel.handleInput("\r");
	h.panel.handleInput("\x15");
	h.panel.handleInput("0");
	h.panel.handleInput("\r");
	expect(h.getConfig().taskTimeoutMs, "explicit 0 still disables timeout").toBe(0);
});

it("settings/tui-numeric: maxTaskDurationMs, stallTimeoutMs, and non-exact maxTokens never silently corrupt on unchanged Enter or Left", () => {
	const h = createPanelHarness({
		maxTaskDurationMs: 30_000,
		stallTimeoutMs: 500,
		memberCompaction: { ...DEFAULT_CONFIG.memberCompaction, maxTokens: 12_500 },
	});

	// maxTaskDurationMs = 30s
	h.selectByLabel("Max Active Task Duration (m)");
	h.panel.handleInput("\r");
	h.panel.handleInput("\r");
	expect(h.getConfig().maxTaskDurationMs).toBe(30_000);
	expect(h.patches.length).toBe(0);
	h.panel.handleInput("\x1b[D");
	expect(h.getConfig().maxTaskDurationMs, "Left from 30s must not jump to 0 (Unlimited)").toBe(15_000);

	// stallTimeoutMs = 500ms
	const patchesBeforeStall = h.patches.length;
	h.selectByLabel("Stall Alert Silence Timeout (s)");
	h.panel.handleInput("\r");
	expect(h.panel.render(120).join("\n")).toContain("500ms");
	h.panel.handleInput("\r");
	expect(h.getConfig().stallTimeoutMs).toBe(500);
	expect(h.patches.length).toBe(patchesBeforeStall);
	h.panel.handleInput("\x1b[D");
	expect(h.getConfig().stallTimeoutMs, "Left on 500ms must not bump upward to 1s or zero").toBe(500);
	// Attempting to enter 0 for stallTimeoutMs must be rejected.
	h.panel.handleInput("\r");
	h.panel.handleInput("\x15");
	h.panel.handleInput("0");
	h.panel.handleInput("\r");
	expect(h.getConfig().stallTimeoutMs).toBe(500);
	h.panel.handleInput("\x1b"); // Esc back to list

	// Non-duration lossy setting: memberCompaction.maxTokens = 12_500 (displays 12500, rounds to 13k)
	const patchesBeforeTokens = h.patches.length;
	h.selectByLabel("Member Compaction Max Tokens (k)");
	h.panel.handleInput("\r");
	h.panel.handleInput("\r");
	expect(h.getConfig().memberCompaction.maxTokens, "unchanged Enter must not silently round 12_500 to 13_000").toBe(12_500);
	expect(h.patches.length).toBe(patchesBeforeTokens);
});
