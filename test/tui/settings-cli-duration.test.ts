import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { handleSettingsCommand } from "../../src/extension/commands.ts";
import type { OrdonCommandDeps } from "../../src/extension/ordon.ts";
import {
	loadConfig,
	loadConfigForScope,
	patchConfigFile,
	seedNewTeamConfig,
	type ConfigPatch,
	type ConfigScope,
} from "../../src/project/config.ts";
import { createTeamDir, ordonPaths } from "../../src/project/paths.ts";
import { memberWaitTimeoutMsOf } from "../../src/rack/rack-protocol.ts";
import { DEFAULT_CONFIG, type OrdonConfig } from "../../src/team/types.ts";
import { createWaitTool, type WaitRequest } from "../../src/tools/wait.ts";
import {
	formatSettingsSummary,
	parseSettingCliAssignment,
	OrdonSettingsComponent,
	type OrdonSettingsBridge,
} from "../../src/tui/settings.ts";
import { SETTINGS_SCOPE_COMPARE_KEYS } from "../../src/tui/settings/format.ts";
import { OrdonRuntime } from "../../src/workflow/runtime.ts";
import { resolveWaitSeconds } from "../../src/workflow/wait-barrier.ts";

/** Read only the duration field from the patch value (there is no patch when `ok:false`). */
function durationPatch(key: string, value: string): number | undefined {
	const res = parseSettingCliAssignment(key, value);
	if (!res.ok) return undefined;
	return (res.patch as Record<string, number | undefined>)[key];
}

const DURATION_KEYS = [
	"taskTimeoutMs",
	"maxTaskDurationMs",
	"lowConcurrencyAlertMs",
	"memberLongTaskAlertMs",
] as const;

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

it("settings/cli-duration: removed hire approval threshold keys are rejected while maxTeamSize stays configurable", () => {
	for (const removed of ["growthApprovalThreshold", "hireApprovalMinSize"]) {
		const res = parseSettingCliAssignment(removed, "10");
		expect(res.ok, `${removed} is no longer exposed in settings CLI`).toBe(false);
	}
	const validMax = parseSettingCliAssignment("maxTeamSize", "40");
	expect(validMax.ok && validMax.patch.maxTeamSize === 40).toBe(true);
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

function createPanelHarness(initial: Partial<OrdonConfig>) {
	let cfg: OrdonConfig = {
		...DEFAULT_CONFIG,
		language: "en",
		...initial,
		memberCompaction: { ...DEFAULT_CONFIG.memberCompaction, ...(initial.memberCompaction ?? {}) },
	};
	const patches: ConfigPatch[] = [];
	const bridge: OrdonSettingsBridge = {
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
				...(patch.lowConcurrencyAlertMs !== undefined ? { lowConcurrencyAlertMs: patch.lowConcurrencyAlertMs } : {}),
				...(patch.memberLongTaskAlertMs !== undefined ? { memberLongTaskAlertMs: patch.memberLongTaskAlertMs } : {}),
				...(patch.waitTimeoutMs !== undefined ? { waitTimeoutMs: patch.waitTimeoutMs } : {}),
				...(patch.stallTimeoutMs !== undefined ? { stallTimeoutMs: patch.stallTimeoutMs } : {}),
				...(patch.notifyCoalesceMs !== undefined ? { notifyCoalesceMs: patch.notifyCoalesceMs } : {}),
				...(patch.cloneInlineTokenLimit !== undefined ? { cloneInlineTokenLimit: patch.cloneInlineTokenLimit } : {}),
				...(patch.maxDepartmentDepth !== undefined ? { maxDepartmentDepth: patch.maxDepartmentDepth } : {}),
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
	const panel = new OrdonSettingsComponent(bridge, undefined, () => {});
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

it("settings/maxDepartmentDepth: CLI preserves deep values while the panel enumerates only its supported levels", () => {
	for (const bad of ["0", "1.5"]) {
		expect(parseSettingCliAssignment("maxDepartmentDepth", bad).ok, `maxDepartmentDepth=${bad} must be rejected`).toBe(false);
	}
	for (const [value, expected] of [["6", 6], ["100000", 100_000]] as const) {
		const res = parseSettingCliAssignment("maxDepartmentDepth", value);
		expect(res.ok && res.patch.maxDepartmentDepth === expected, `maxDepartmentDepth=${value} must be accepted`).toBe(true);
	}

	const cfg = { ...DEFAULT_CONFIG, maxDepartmentDepth: 1_000_000 };
	expect(formatSettingsSummary(cfg, "config.json")).toMatch(/maxDepartmentDepth\s+1000000$/m);
	const display = createPanelHarness({ maxDepartmentDepth: 1_000_000 });
	display.selectByLabel("Max Department Depth");
	expect(display.panel.render(120).join("\n")).toContain("1000000");
	display.panel.handleInput("\r");
	expect(display.panel.render(120).join("\n"), "the editor must show the configured value unchanged").toContain("1000000");
	display.panel.handleInput("\r");
	expect(display.patches.length, "unchanged Enter must not rewrite a deep configured value").toBe(0);
	expect(display.getConfig().maxDepartmentDepth).toBe(1_000_000);

	for (const submenuLabel of ["Role & Manager Models", "Role & Manager Thinking", "Role & Manager Skills"] as const) {
		const h = createPanelHarness({ maxDepartmentDepth: 1_000_000 });
		h.selectByLabel(submenuLabel);
		h.panel.handleInput("\r");
		const screen = h.panel.render(120).join("\n");
		expect(screen, `${submenuLabel} must stop at the panel's supported depth`).toContain("Manager L6");
		expect(screen, `${submenuLabel} must never synchronously walk past the panel ceiling`).not.toContain("Manager L7");
	}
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

it("settings/tui-numeric: arrow stepping never resets out-of-range configured numeric and duration values", () => {
	const h = createPanelHarness({ maxDepartmentDepth: 1_000_000, stallTimeoutMs: 10_000_000 });

	// Numeric: above the panel ceiling (6) -> Right is a no-op and Left decrements from the real value,
	// never jumping back down to the panel max.
	h.selectByLabel("Max Department Depth");
	const beforeNumeric = h.patches.length;
	h.panel.handleInput("\x1b[C");
	expect(h.getConfig().maxDepartmentDepth, "Right must keep an over-ceiling numeric value").toBe(1_000_000);
	expect(h.patches.length, "Right on an over-ceiling value must not write a clamp").toBe(beforeNumeric);
	h.panel.handleInput("\x1b[D");
	expect(h.getConfig().maxDepartmentDepth, "Left must decrement the real value instead of clamping to max").toBe(999_999);

	// Duration: above the panel ceiling (3600s) -> Right is a no-op and Left decrements by stepMs.
	h.selectByLabel("Stall Alert Silence Timeout (s)");
	const beforeDuration = h.patches.length;
	h.panel.handleInput("\x1b[C");
	expect(h.getConfig().stallTimeoutMs, "Right must keep an over-ceiling duration value").toBe(10_000_000);
	expect(h.patches.length, "Right on an over-ceiling duration must not write a clamp").toBe(beforeDuration);
	h.panel.handleInput("\x1b[D");
	expect(h.getConfig().stallTimeoutMs, "Left must decrement the real duration instead of clamping to max").toBe(9_970_000);
});

it("settings/tui-duration: Left from 500ms turns notifyCoalesceMs off, while non-zero stallTimeoutMs stays put", () => {
	const h = createPanelHarness({ notifyCoalesceMs: 500, stallTimeoutMs: 500 });

	h.selectByLabel("Delivery Coalesce Window (s)");
	h.panel.handleInput("\x1b[D");
	expect(h.getConfig().notifyCoalesceMs, "allowZeroOff setting at minMs must step down to Off").toBe(0);
	expect(h.patches.at(-1)?.notifyCoalesceMs, "the patch must write 0/Off").toBe(0);

	h.selectByLabel("Stall Alert Silence Timeout (s)");
	const beforeStall = h.patches.length;
	h.panel.handleInput("\x1b[D");
	expect(h.getConfig().stallTimeoutMs, "non-zero setting at 500ms keeps its value").toBe(500);
	expect(h.patches.length, "non-zero setting must not write a patch on Left").toBe(beforeStall);
});

it("settings/waitTimeoutMs: supports CLI/TUI editing, config layering, member rack hot-read, and wait tool execution", async () => {
	// 1) CLI duration parser accepts m/h/s/ms and rejects < 1s or invalid input.
	for (const bad of ["0", "off", "none", "500ms", "999", "-5", "15min", "abc"]) {
		expect(parseSettingCliAssignment("waitTimeoutMs", bad).ok, `waitTimeoutMs=${bad} must be rejected`).toBe(false);
	}
	expect(durationPatch("waitTimeoutMs", "15m")).toBe(900_000);
	expect(durationPatch("waitTimeoutMs", "1h")).toBe(3_600_000);
	expect(durationPatch("waitTimeoutMs", "1.5h")).toBe(5_400_000);
	expect(durationPatch("waitTimeoutMs", "45s")).toBe(45_000);
	expect(durationPatch("waitTimeoutMs", "2000")).toBe(2_000);

	// 2) Summary output includes waitTimeoutMs.
	const summary = formatSettingsSummary({ ...DEFAULT_CONFIG, waitTimeoutMs: 20 * 60_000 }, "config.json");
	expect(summary).toContain("waitTimeoutMs");
	expect(summary).toContain("20m");

	// 3) TUI panel preserves sub-minute values, steps cleanly without hitting 0, and accepts `h`/`m`/`s` edits.
	const h = createPanelHarness({ waitTimeoutMs: 30_000 });
	h.selectByLabel("Wait Fallback Timeout (m)");
	h.panel.handleInput("\r");
	h.panel.handleInput("\r");
	expect(h.getConfig().waitTimeoutMs, "unchanged Enter must keep 30s").toBe(30_000);
	expect(h.patches.length).toBe(0);
	h.panel.handleInput("\x1b[D");
	expect(h.getConfig().waitTimeoutMs, "Left from 30s steps to 15s, never 0").toBe(15_000);
	// Reject 0 / 500ms in editor, accept 2h and bare integer minutes.
	h.panel.handleInput("\r");
	h.panel.handleInput("\x15");
	h.panel.handleInput("0");
	h.panel.handleInput("\r");
	expect(h.getConfig().waitTimeoutMs, "0 must be rejected for waitTimeoutMs").toBe(15_000);
	h.panel.handleInput("\x15");
	for (const ch of "2h") h.panel.handleInput(ch);
	h.panel.handleInput("\r");
	expect(h.getConfig().waitTimeoutMs).toBe(7_200_000);

	// 4) Three-layer config load + patchConfigFile + memberWaitTimeoutMsOf hot-read.
	const dir = mkdtempSync(join(tmpdir(), "ordon-wait-timeout-cfg-"));
	const prevGlobal = process.env.PI_ORDON_GLOBAL_CONFIG;
	const prevEnvWait = process.env.PI_ORDON_WAIT_SECONDS;
	try {
		const globalCfg = join(dir, "global-config.json");
		writeFileSync(globalCfg, JSON.stringify({ waitTimeoutMs: 45 * 60_000 }), "utf8");
		process.env.PI_ORDON_GLOBAL_CONFIG = globalCfg;
		delete process.env.PI_ORDON_WAIT_SECONDS;

		const teamPaths = ordonPaths(dir, "alpha");
		mkdirSync(teamPaths.root, { recursive: true });
		expect(loadConfig(teamPaths).waitTimeoutMs).toBe(45 * 60_000);
		expect(memberWaitTimeoutMsOf(teamPaths.root)).toBe(45 * 60_000);

		patchConfigFile(teamPaths.projectConfig, { waitTimeoutMs: 25 * 60_000 });
		expect(loadConfig(teamPaths).waitTimeoutMs).toBe(25 * 60_000);
		expect(memberWaitTimeoutMsOf(teamPaths.root)).toBe(25 * 60_000);

		patchConfigFile(teamPaths.config, { waitTimeoutMs: 10 * 60_000 });
		expect(loadConfig(teamPaths).waitTimeoutMs).toBe(10 * 60_000);
		expect(memberWaitTimeoutMsOf(teamPaths.root)).toBe(10 * 60_000);

		// 5) createWaitTool passes configured waitTimeoutMs to startWait and reflects it in the receipt; env override still wins for tests.
		let seen: WaitRequest | undefined;
		let dynamicWaitMs = 10 * 60_000;
		const tool = createWaitTool(
			"boss",
			(req) => {
				seen = req;
				return undefined;
			},
			() => dynamicWaitMs,
		);
		const res1 = await tool.execute("w1", {}, undefined, undefined, {} as ExtensionToolContext);
		expect(seen?.seconds).toBe(600);
		const text1 = res1.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
		expect(text1).toContain("10m fallback wake");

		dynamicWaitMs = 90_000;
		const res2 = await tool.execute("w2", { mode: "all" }, undefined, undefined, {} as ExtensionToolContext);
		expect(seen?.seconds).toBe(90);
		const text2 = res2.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
		expect(text2).toContain("90s fallback");

		process.env.PI_ORDON_WAIT_SECONDS = "7";
		expect(resolveWaitSeconds(dynamicWaitMs)).toBe(7);
	} finally {
		if (prevGlobal === undefined) delete process.env.PI_ORDON_GLOBAL_CONFIG;
		else process.env.PI_ORDON_GLOBAL_CONFIG = prevGlobal;
		if (prevEnvWait === undefined) delete process.env.PI_ORDON_WAIT_SECONDS;
		else process.env.PI_ORDON_WAIT_SECONDS = prevEnvWait;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("settings/scope copy: the panel states snapshot teams read only their own config instead of claiming reads always merge three layers", () => {
	const enScreen = createPanelHarness({ language: "en" }).panel.render(200).join("\n");
	const zhScreen = createPanelHarness({ language: "zh" }).panel.render(200).join("\n");
	expect(enScreen, "en scope description must mention the snapshot-team exception").toContain("read only their own snapshot");
	expect(enScreen, "en scope description must still describe the normal merge order").toContain("reads merge Global → Project → Team");
	expect(enScreen, "en scope description must not claim reads always merge").not.toContain("always merge");
	expect(zhScreen, "zh scope description must mention the snapshot-team exception").toContain("仅读自身快照");
	expect(zhScreen, "zh scope description must still describe the normal merge order").toContain("读取按 全局 → 项目 → 团队 合并");
	expect(zhScreen, "zh scope description must not claim reads always merge").not.toContain("始终");
});

it("settings/scope overrides: the panel header surfaces higher-layer shadows for the selected layer", () => {
	const cfg: OrdonConfig = { ...DEFAULT_CONFIG, language: "en" };
	const bridge: OrdonSettingsBridge = {
		getConfig: () => cfg,
		getAvailableScopes: () => ["team", "project"],
		getInitialScope: () => "project",
		describeScope: (scope: ConfigScope) => scope,
		describeOverrides: (scope: ConfigScope) =>
			scope === "project"
				? 'Overridden by Team layer: bossDelivery = steer, managerModels = {"1":"team/model"}, managerThinking = {"1":"high"}, managerSkills = {"1":["team-skill"]}'
				: "",
		getAvailableModels: () => [],
		applyPatch: () => ({ ok: true, message: "saved", config: cfg }),
	};
	const panel = new OrdonSettingsComponent(bridge, undefined, () => {});
	const projectScreen = panel.render(240).join("\n");
	expect(projectScreen, "project layer header warns about the team override").toContain("Overridden by Team layer: bossDelivery = steer");
	expect(projectScreen, "project layer header includes manager model/thinking/skills overrides").toContain(
		'managerModels = {"1":"team/model"}',
	);
	expect(projectScreen, "project layer header includes manager thinking overrides").toContain(
		'managerThinking = {"1":"high"}',
	);
	expect(projectScreen, "project layer header includes manager skill overrides").toContain(
		'managerSkills = {"1":["team-skill"]}',
	);
	// Switch the scope item from Project to Team: the header override note must disappear.
	panel.handleInput("\x1b[C");
	const teamScreen = panel.render(160).join("\n");
	expect(teamScreen, "team layer view has no higher-layer override note").not.toContain("Overridden by");
});

it("settings/scope overrides: manager-level model, thinking, and skills keys are included in the shadow comparison", () => {
	expect(SETTINGS_SCOPE_COMPARE_KEYS).toEqual(
		expect.arrayContaining(["managerModels", "managerThinking", "managerSkills"]),
	);
});

it("settings/scope overrides: formatShadowedConfigSummary bounds long multi-key override lists for TUI headers", async () => {
	const { formatShadowedConfigSummary } = await import("../../src/tui/settings/format.ts");
	const entries = [
		{ key: "bossDelivery", effectiveValue: "steer", source: "team" as const },
		{
			key: "roleModels",
			effectiveValue: {
				worker: "anthropic/claude-sonnet-4-5-very-long-model-identifier",
				reviewer: "openai/gpt-5-codex-very-long-model-identifier",
				explorer: "google/gemini-2.5-pro-very-long-model-identifier",
			},
			source: "team" as const,
		},
		{ key: "managerModels", effectiveValue: { "1": "anthropic/claude-opus-4-6" }, source: "team" as const },
		{ key: "managerThinking", effectiveValue: { "1": "high" }, source: "team" as const },
		{ key: "managerSkills", effectiveValue: { "1": ["skill-a", "skill-b"] }, source: "team" as const },
		{ key: "maxTeamSize", effectiveValue: 16, source: "team" as const },
		{ key: "rackSize", effectiveValue: 4, source: "team" as const },
	];
	const en = formatShadowedConfigSummary(entries, "en");
	expect(en.length, `bounded summary must stay compact (got ${en.length})`).toBeLessThanOrEqual(240);
	expect(en).toContain("Overridden by Team layer:");
	expect(en).toContain("(+2 more)");
	expect(en).toContain("…");
	const zh = formatShadowedConfigSummary(entries, "zh");
	expect(zh.length, `bounded zh summary must stay compact (got ${zh.length})`).toBeLessThanOrEqual(240);
	expect(zh).toContain("被当前团队层覆盖：");
	expect(zh).toContain("（另有 2 项）");
});

it("settings/long-tail reminders: lowConcurrencyAlertMs (default 30m) and memberLongTaskAlertMs (default 1h) work across summary, CLI, and TUI panel", () => {
	expect(DEFAULT_CONFIG.lowConcurrencyAlertMs).toBe(30 * 60_000);
	expect(DEFAULT_CONFIG.memberLongTaskAlertMs).toBe(60 * 60_000);

	const summary = formatSettingsSummary({ ...DEFAULT_CONFIG }, "config.json");
	expect(summary).toContain("lowConcurrencyAlertMs");
	expect(summary).toContain("30m");
	expect(summary).toContain("memberLongTaskAlertMs");
	expect(summary).toContain("60m");

	const h = createPanelHarness({});
	h.selectByLabel("Low-Concurrency Tail Alert (m)");
	h.panel.handleInput("\x1b[D"); // -5m -> 25m
	expect(h.getConfig().lowConcurrencyAlertMs).toBe(25 * 60_000);
	h.panel.handleInput("\r");
	h.panel.handleInput("\x15");
	h.panel.handleInput("0");
	h.panel.handleInput("\r");
	expect(h.getConfig().lowConcurrencyAlertMs).toBe(0);

	h.selectByLabel("Employee Long-Task Nudge (m)");
	h.panel.handleInput("\x1b[C"); // +10m -> 70m
	expect(h.getConfig().memberLongTaskAlertMs).toBe(70 * 60_000);
	h.panel.handleInput("\r");
	h.panel.handleInput("\x15");
	for (const ch of "45m") h.panel.handleInput(ch);
	h.panel.handleInput("\r");
	expect(h.getConfig().memberLongTaskAlertMs).toBe(45 * 60_000);
});

it("settings/scope isolation: switching Save Scope to Global or Project inside a snapshot team displays and edits that layer without snapping back to the team snapshot", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-settings-scope-snap-"));
	const globalDir = join(dir, "global");
	mkdirSync(globalDir, { recursive: true });
	const globalFile = join(globalDir, "config.json");
	const prevGlobal = process.env.PI_ORDON_GLOBAL_CONFIG;
	process.env.PI_ORDON_GLOBAL_CONFIG = globalFile;

	try {
		// Seed global config (maxTeamSize=20, codemode=true, worker model=openai/gpt-5-mini) and project override (maxTeamSize=25)
		patchConfigFile(globalFile, {
			maxTeamSize: 20,
			codemode: true,
			roleModels: { worker: "openai/gpt-5-mini" },
		});
		const defaultPaths = ordonPaths(dir);
		mkdirSync(join(dir, ".pi", "ordon"), { recursive: true });
		patchConfigFile(defaultPaths.projectConfig, { maxTeamSize: 25 });

		// Create a new named team ("alpha"): seeds a self-contained snapshot (maxTeamSize=25, codemode=true, worker=openai/gpt-5-mini)
		const alphaPaths = createTeamDir(dir, "alpha");
		seedNewTeamConfig(alphaPaths, globalFile);

		const rt = new OrdonRuntime({ cwd: dir, teamName: "alpha", deliverToBoss: () => {} });
		try {
			let capturedPanel: OrdonSettingsComponent | undefined;
			const notices: string[] = [];
			const deps = {
				runtime: rt,
				ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
				ctx: {
					cwd: dir,
					hasUI: true,
					modelRegistry: {
						getAvailable: () => [
							{ provider: "openai", id: "gpt-5-mini" },
							{ provider: "anthropic", id: "claude-sonnet-4-5" },
						],
					},
					ui: {
						notify: (msg: string) => notices.push(msg),
						custom: async (factory: (tui: { requestRender(): void }, theme: undefined, kb: undefined, done: () => void) => OrdonSettingsComponent) => {
							capturedPanel = factory({ requestRender() {} }, undefined, undefined, () => {});
						},
					},
				},
				resetAll() {},
				reviewPendingHire: async () => {},
			};

			await handleSettingsCommand([], deps as unknown as OrdonCommandDeps);
			expect(capturedPanel).toBeDefined();
			const panel = capturedPanel!;
			const renderPlain = () => panel.render(160).join("\n");

			// Initial scope is Team ("alpha"): maxTeamSize row displays 25
			expect(renderPlain()).toContain(`Team (${alphaPaths.config})`);
			expect(loadConfigForScope(rt.paths, "team", globalFile).config.maxTeamSize).toBe(25);

			// Row 0 is Config Save Scope: press Right twice (`team` -> `project` -> `global`)
			panel.handleInput("\x1b[C"); // -> Project (maxTeamSize=25)
			expect(renderPlain()).toContain(`Project (${defaultPaths.projectConfig})`);
			panel.handleInput("\x1b[C"); // -> Global (maxTeamSize=20)
			expect(renderPlain()).toContain(`Global (${globalFile})`);

			// Move down to Codemode Sandbox (row 0 -> 1 language -> 2 bili -> 3 ratio -> 4 maxTokens -> 5 clone -> 6 bossDelivery -> 7 codemode)
			for (let i = 0; i < 7; i += 1) panel.handleInput("\x1b[B");
			expect(renderPlain()).toContain("Codemode Sandbox");
			panel.handleInput("\x1b[C"); // toggle true -> false in Global
			expect(loadConfigForScope(rt.paths, "global", globalFile).config.codemode).toBe(false);
			// Active snapshot team stays isolated at codemode=true, while UI row in Global stays "false" (does NOT snap back to "true")!
			expect(rt.config.codemode).toBe(true);
			const codemodeLine = panel.render(160).find((ln) => ln.includes("Codemode Sandbox")) ?? "";
			expect(codemodeLine).toContain("false");
			// Toggling a second time flips false -> true cleanly (proving UI state was not snapped back)
			panel.handleInput("\x1b[C");
			expect(loadConfigForScope(rt.paths, "global", globalFile).config.codemode).toBe(true);
			panel.handleInput("\x1b[C"); // leave Global codemode=false
			expect(loadConfigForScope(rt.paths, "global", globalFile).config.codemode).toBe(false);

			// Move down to Role & Manager Models (7 -> 8 readonlySandbox -> 9 deptAutoCheckpoint -> 10 roleModels)
			for (let i = 0; i < 3; i += 1) panel.handleInput("\x1b[B");
			panel.handleInput("\r"); // enter RoleModelsSubmenu
			// L1 manager (0), L2 manager (1), Worker (2)
			panel.handleInput("\x1b[B");
			panel.handleInput("\x1b[B");
			panel.handleInput("\r"); // open Worker model picker (cursor starts on current "openai/gpt-5-mini" at index 1)
			// Options: 0=Clear override, 1=openai/gpt-5-mini (selected), 2=anthropic/claude-sonnet-4-5
			panel.handleInput("\x1b[B");
			panel.handleInput("\r"); // pick anthropic/claude-sonnet-4-5
			expect(loadConfigForScope(rt.paths, "global", globalFile).config.roleModels?.worker).toBe("anthropic/claude-sonnet-4-5");
			expect(renderPlain()).toContain("anthropic/claude-sonnet-4-5");
			expect(rt.config.roleModels?.worker).toBe("openai/gpt-5-mini");
			// Re-open Worker model picker (cursor starts on index 2) -> Down wraps to index 0 (Clear override)
			panel.handleInput("\r");
			panel.handleInput("\x1b[B");
			panel.handleInput("\r");
			expect(loadConfigForScope(rt.paths, "global", globalFile).config.roleModels?.worker).toBeUndefined();
			expect(rt.config.roleModels?.worker).toBe("openai/gpt-5-mini");
			panel.handleInput("\x1b"); // exit RoleModelsSubmenu

			// Move down to Max Team Size (10 -> 11 roleThinking -> 12 roleSkills -> 13 memberExtensions -> 14 maxTeamSize)
			for (let i = 0; i < 4; i += 1) panel.handleInput("\x1b[B");
			const beforeStepLine = panel.render(160).find((ln) => ln.includes("Max Team Size")) ?? "";
			expect(beforeStepLine).toContain("20");
			// Step Right twice: 20 -> 25 -> 30 (previously stuck because syncAllValues snapped back to team's 25!)
			panel.handleInput("\x1b[C");
			expect(loadConfigForScope(rt.paths, "global", globalFile).config.maxTeamSize).toBe(25);
			panel.handleInput("\x1b[C");
			expect(loadConfigForScope(rt.paths, "global", globalFile).config.maxTeamSize).toBe(30);
			const afterStepLine = panel.render(160).find((ln) => ln.includes("Max Team Size")) ?? "";
			expect(afterStepLine).toContain("30");
			expect(rt.config.maxTeamSize).toBe(25);

			// Also verify `--plain --global` shows the Global config (30 / false) rather than the team snapshot (25 / true)
			await handleSettingsCommand(["--plain", "--global"], deps as unknown as OrdonCommandDeps);
			expect(notices.at(-1)).toMatch(/maxTeamSize\s+30/);
			expect(notices.at(-1)).toMatch(/codemode\s+false/);
		} finally {
			rt.stop();
		}
	} finally {
		if (prevGlobal === undefined) delete process.env.PI_ORDON_GLOBAL_CONFIG;
		else process.env.PI_ORDON_GLOBAL_CONFIG = prevGlobal;
		rmSync(dir, { recursive: true, force: true });
	}
});
