import { expect, it } from "vitest";
import { assertDepartmentName } from "../../src/team/department.ts";

/**
 * Regression for BUG-18: `assertDepartmentName` only rejected `[\r\n\t]`, letting C0/C1 control characters (ESC, OSC,
 * DEL, ...) into department names that are later spliced into terminal notices — unlike `assertCodename`, which blocks them.
 */

it("assertDepartmentName rejects C0/C1 control characters such as ESC, OSC, BEL and DEL", () => {
	const cases = ["esc\u001b[2J", "osc\u009d0;title", "bell\u0007", "del\u007f", "nul\u0000", "c1\u0085"];
	for (const name of cases) {
		expect(() => assertDepartmentName(name), `control characters in ${JSON.stringify(name)} must be rejected`).toThrow(
			/control characters/,
		);
	}
});

it("assertDepartmentName still accepts printable non-ASCII and emoji department names", () => {
	expect(assertDepartmentName(" Café ")).toBe("Café");
	expect(assertDepartmentName("R&D 🚀")).toBe("R&D 🚀");
});
