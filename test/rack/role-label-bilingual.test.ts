import { expect, it } from "vitest";
import { roleLabel } from "../../src/rack/rack-protocol.js";
import type { StewardLanguage } from "../../src/i18n/index.js";

const LANGUAGES: StewardLanguage[] = ["zh", "en"];

it("roleLabel：lang 缺省与 zh 保持旧中文/小写字面", () => {
	expect(roleLabel("manager")).toBe("主管");
	expect(roleLabel("reviewer")).toBe("审查");
	expect(roleLabel("planner")).toBe("规划");
	expect(roleLabel("boss")).toBe("boss");
	expect(roleLabel("worker")).toBe("成员");
	expect(roleLabel("anything-else")).toBe("成员");
	expect(LANGUAGES.map((lang) => roleLabel("manager", lang))).toEqual(["主管", "Manager"]);
});

it("roleLabel：lang=en 输出英文角色名，未知角色归为 Worker", () => {
	expect(roleLabel("manager", "en")).toBe("Manager");
	expect(roleLabel("reviewer", "en")).toBe("Reviewer");
	expect(roleLabel("planner", "en")).toBe("Planner");
	expect(roleLabel("boss", "en")).toBe("Boss");
	expect(roleLabel("worker", "en")).toBe("Worker");
	expect(roleLabel("anything-else", "en")).toBe("Worker");
});
