import { expect, it } from "vitest";
import { roleLabel } from "../../src/rack/rack-protocol.js";
import type { StewardLanguage } from "../../src/i18n/index.js";

const LANGUAGES: StewardLanguage[] = ["zh", "en"];

it("roleLabel: a missing lang and zh keep the old Chinese/lower-case literals", () => {
	expect(roleLabel("manager")).toBe("主管");
	expect(roleLabel("reviewer")).toBe("审查");
	expect(roleLabel("explorer")).toBe("探索");
	expect(roleLabel("boss")).toBe("boss");
	expect(roleLabel("worker")).toBe("成员");
	expect(roleLabel("anything-else")).toBe("成员");
	expect(LANGUAGES.map((lang) => roleLabel("manager", lang))).toEqual(["主管", "Manager"]);
});

it("roleLabel: lang=en outputs English role names, unknown roles fall back to Worker", () => {
	expect(roleLabel("manager", "en")).toBe("Manager");
	expect(roleLabel("reviewer", "en")).toBe("Reviewer");
	expect(roleLabel("explorer", "en")).toBe("Explorer");
	expect(roleLabel("boss", "en")).toBe("Boss");
	expect(roleLabel("worker", "en")).toBe("Worker");
	expect(roleLabel("anything-else", "en")).toBe("Worker");
});
