import { expect, it } from "vitest";
import { pickLang } from "../../src/i18n/index.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import {
	formatSettingsSummary,
	followBossLabel,
	followLeaderLabel,
	languageDisplayLabel,
	ROLE_LABELS,
} from "../../src/tui/settings.ts";

/**
 * Bilingual-consistency gate after settings moved to the shared `pickLang`:
 * the same `BilingualText` key must resolve differently under en and zh, and the zh side must match, verbatim, the
 * literal used before the migration (before commit 04da1b4) — so that later copy edits cannot quietly turn Chinese
 * into English or the other way round.
 */
it("settings/i18n：角色标签 en/zh 取值不同且 zh 逐字保留", () => {
	const expectedZh: Record<string, string> = {
		manager: "部长 (manager)",
		worker: "执行者 (worker)",
		reviewer: "审查者 (reviewer)",
		planner: "规划者 (planner)",
	};
	const expectedEn: Record<string, string> = {
		manager: "Manager",
		worker: "Worker",
		reviewer: "Reviewer",
		planner: "Planner",
	};
	for (const role of ["manager", "worker", "reviewer", "planner"] as const) {
		const text = ROLE_LABELS[role];
		expect(pickLang("en", text), `${role} en`).toBe(expectedEn[role]);
		expect(pickLang("zh", text), `${role} zh 必须逐字保持迁移前文案`).toBe(
			expectedZh[role],
		);
		expect(pickLang("en", text), `${role} en/zh 不得取同值`).not.toBe(
			pickLang("zh", text),
		);
	}
});

it("settings/i18n：语言项与跟随/继承标签 en/zh 取值不同且 zh 逐字保留", () => {
	expect(languageDisplayLabel("en")).toBe("en (English)");
	expect(languageDisplayLabel("zh")).toBe("zh (中文)");

	expect(followBossLabel("en")).toBe("Follow Boss");
	expect(followBossLabel("zh")).toBe("跟随 boss");
	expect(followBossLabel("en")).not.toBe(followBossLabel("zh"));

	expect(followLeaderLabel(2, "en")).toBe("Follow L1");
	expect(followLeaderLabel(2, "zh")).toBe("继承 L1 部长");
	expect(followLeaderLabel(2, "en")).not.toBe(followLeaderLabel(2, "zh"));

	// No manager to inherit from at L1: both languages fall back to "follow boss".
	expect(followLeaderLabel(1, "en")).toBe(followBossLabel("en"));
	expect(followLeaderLabel(1, "zh")).toBe(followBossLabel("zh"));
});

it("settings/i18n：生效配置摘要随 cfg.language 切换，默认（未配置）走英文", () => {
	const zhSummary = formatSettingsSummary(
		{ ...DEFAULT_CONFIG, language: "zh" },
		"/tmp/config.json",
	);
	const enSummary = formatSettingsSummary(DEFAULT_CONFIG, "/tmp/config.json");
	expect(zhSummary, "zh 摘要应逐字保留中文表头").toContain(
		"Steward 当前生效配置（默认写入：/tmp/config.json）",
	);
	expect(zhSummary).toContain("zh (中文)");
	expect(enSummary, "未配置 language 时默认英文").toContain(
		"Steward Active Settings (default write target: /tmp/config.json)",
	);
	expect(enSummary).toContain("en (English)");
	expect(enSummary.includes("当前生效配置"), "en 摘要不得残留中文表头").toBe(
		false,
	);
});
