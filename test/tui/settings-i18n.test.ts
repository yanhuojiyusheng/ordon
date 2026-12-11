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
it("settings/i18n: zh role labels differ from en and keep the legacy text verbatim", () => {
	const expectedZh: Record<string, string> = {
		manager: "部长 (manager)",
		worker: "执行者 (worker)",
		reviewer: "审查者 (reviewer)",
		explorer: "探索者 (explorer)",
	};
	const expectedEn: Record<string, string> = {
		manager: "Manager",
		worker: "Worker",
		reviewer: "Reviewer",
		explorer: "Explorer",
	};
	for (const role of ["manager", "worker", "reviewer", "explorer"] as const) {
		const text = ROLE_LABELS[role];
		expect(pickLang("en", text), `${role} en`).toBe(expectedEn[role]);
		expect(pickLang("zh", text), `${role} zh must keep the pre-migration text verbatim`).toBe(
			expectedZh[role],
		);
		expect(pickLang("en", text), `${role} en/zh must not share the same value`).not.toBe(
			pickLang("zh", text),
		);
	}
});

it("settings/i18n: language, follow and inherit labels differ between en/zh, with zh kept verbatim", () => {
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

it("settings/i18n: effective-config summary follows cfg.language and defaults to English when unset", () => {
	const zhSummary = formatSettingsSummary(
		{ ...DEFAULT_CONFIG, language: "zh" },
		"/tmp/config.json",
	);
	const enSummary = formatSettingsSummary(DEFAULT_CONFIG, "/tmp/config.json");
	expect(zhSummary, "zh summary keeps the Chinese header verbatim").toContain(
		"Steward 当前生效配置（默认写入：/tmp/config.json）",
	);
	expect(zhSummary).toContain("zh (中文)");
	expect(enSummary, "defaults to English when language is unset").toContain(
		"Steward Active Settings (default write target: /tmp/config.json)",
	);
	expect(enSummary).toContain("en (English)");
	expect(enSummary.includes("当前生效配置"), "en summary must not retain the Chinese header").toBe(
		false,
	);
});
