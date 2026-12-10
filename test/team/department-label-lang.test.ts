import { expect, it } from "vitest";
import { departmentLabel } from "../../src/team/department.ts";

it("departmentLabel：zh 两侧保持旧字面（含 lang 缺省）", () => {
	expect(departmentLabel({ department: "研发部" })).toBe("「研发部」部门");
	expect(departmentLabel({ department: "" })).toBe("boss 直属");
	expect(departmentLabel({ department: "研发部" }, "zh")).toBe("「研发部」部门");
	expect(departmentLabel({ department: "" }, "zh")).toBe("boss 直属");
});

it("departmentLabel：en 两侧输出英文归属，直属为 Boss direct", () => {
	expect(departmentLabel({ department: "研发部" }, "en")).toBe('Member of "研发部"');
	expect(departmentLabel({ department: "" }, "en")).toBe("Boss direct");
});
