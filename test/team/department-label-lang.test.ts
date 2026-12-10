import { expect, it } from "vitest";
import { departmentLabel } from "../../src/team/department.ts";

it("departmentLabel: zh keeps the legacy literal on both sides (including the default lang)", () => {
	expect(departmentLabel({ department: "研发部" })).toBe("「研发部」部门");
	expect(departmentLabel({ department: "" })).toBe("boss 直属");
	expect(departmentLabel({ department: "研发部" }, "zh")).toBe("「研发部」部门");
	expect(departmentLabel({ department: "" }, "zh")).toBe("boss 直属");
});

it("departmentLabel: en outputs English affinity on both sides, with Boss direct for no department", () => {
	expect(departmentLabel({ department: "研发部" }, "en")).toBe('Member of "研发部"');
	expect(departmentLabel({ department: "" }, "en")).toBe("Boss direct");
});
