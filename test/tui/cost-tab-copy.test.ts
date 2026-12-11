import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COST_TABS, tabIndexForDigit } from "../../src/tui/cost/model.ts";

const source = readFileSync(join(import.meta.dirname, "../../src/tui/cost/render.ts"), "utf8");

it("cost view copy: the tab-bar comment and the footer shortcut range follow the real tab count", () => {
	// Red before the fix: the comment said "5-tab switch bar" while `COST_TABS` already held 6 tabs.
	expect(source, "the tab-bar comment must not hardcode a stale tab count").not.toMatch(/\d+-tab switch bar/i);
	expect(
		(source.match(/one entry per COST_TABS/g) ?? []).length,
		"the tab-bar comment must point at COST_TABS as the count source",
	).toBe(1);
	// Red before the fix: every footer hint hardcoded `[1-6/Tab]`, so a future 7th tab would leave the copy lying.
	expect(source, "the footer range must be derived, never hardcoded").not.toContain("1-6/Tab");
	expect(source, "the footer range has to come from COST_TABS.length").toContain("`1-${COST_TABS.length}`");
	expect(COST_TABS.length, "the derived range must cover every tab").toBeGreaterThanOrEqual(6);
});

it("cost view digits: the hotkey range is derived from COST_TABS, so a new tab is reachable without another edit", () => {
	// Red before the fix: controller hardcoded `["1".."6"].indexOf(data)`, so a 7th tab would render a `[1-7/Tab]` hint
	// and then ignore the "7" key.
	COST_TABS.forEach((tab, idx) => {
		expect(tabIndexForDigit(tab.num), `tab ${tab.key} is reachable by its own digit`).toBe(idx);
	});
	expect(tabIndexForDigit("0"), "0 is not a tab digit").toBe(-1);
	expect(tabIndexForDigit("7"), "a digit past the last tab is ignored").toBe(-1);
	expect(tabIndexForDigit("a"), "non-digits are ignored").toBe(-1);
	expect(tabIndexForDigit(""), "an empty key is ignored").toBe(-1);
	// The added 7th tab would map by construction, which is exactly what a copied digit array could not do.
	const extended = [...COST_TABS, { key: "overview" as const, num: "7", label: { en: "Seventh", zh: "第七" }, shortLabel: { en: "7th", zh: "第七" } }];
	expect(tabIndexForDigit("7", extended), "a new tab's digit resolves without touching the handler").toBe(6);
	expect(tabIndexForDigit("7", COST_TABS), "...while the shipped tab set still stops at 6").toBe(-1);
});

it("cost view digits: the controller asks the derived helper instead of keeping a digit array", () => {
	const controller = readFileSync(join(import.meta.dirname, "../../src/tui/cost/controller.ts"), "utf8");
	// Red before the fix: `["1", "2", "3", "4", "5", "6"].indexOf(data)` duplicated the tab list inside the key handler.
	expect(controller, "no digit array may shadow COST_TABS").not.toMatch(/\[\s*"1",\s*"2"/);
	expect(controller, "the handler must go through the derived helper").toContain("tabIndexForDigit(data)");
});
