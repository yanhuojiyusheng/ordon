import { expect, it } from "vitest";
import { describeTool } from "../../src/workflow/status.ts";

it("describeTool(plan): recognizes advance instead of rendering cleared", () => {
	expect(describeTool("plan", { advance: true }), "advance: true must not render as cleared").toBe("plan advance");
	expect(describeTool("plan", { advance: true, note: "ship it" }), "advance true keeps the note").toBe("plan advance · ship it");
	expect(describeTool("plan", { advance: 2, note: "batch done" }), "numeric advance shows the count and note").toBe(
		"plan advance 2 · batch done",
	);
	expect(describeTool("plan", { advance: 8 }), "upper bound 8 is valid").toBe("plan advance 8");
});

it("describeTool(plan): preserves cleared and steps rendering regressions", () => {
	expect(describeTool("plan", {}), "empty args still render cleared").toBe("plan cleared");
	expect(describeTool("plan", { steps: [] }), "empty steps array still renders cleared").toBe("plan cleared");
	expect(describeTool("plan", { advance: 9 }), "out-of-range advance is not treated as advance").toBe("plan cleared");
	expect(describeTool("plan", { advance: false }), "advance: false is not treated as advance").toBe("plan cleared");
	expect(
		describeTool("plan", {
			advance: true,
			steps: [
				{ title: "Read code", status: "done" },
				{ title: "Edit logic", status: "in_progress" },
				{ title: "Run tests", status: "pending" },
			],
		}),
		"advance and steps are mutually exclusive; steps take precedence",
	).toBe("plan 1/3 · Edit logic");
	expect(
		describeTool("plan", {
			steps: [
				{ title: "Read code", status: "done" },
				{ title: "Edit logic", status: "in_progress" },
				{ title: "Run tests", status: "pending" },
			],
		}),
		"normal steps rendering regression",
	).toBe("plan 1/3 · Edit logic");
});
