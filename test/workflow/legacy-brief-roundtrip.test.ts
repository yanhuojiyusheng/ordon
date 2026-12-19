import { describe, expect, it } from "vitest";
import { formatTaskBrief, mergeTaskBrief, parseTaskBrief } from "../../src/workflow/brief.ts";

describe("legacy brief format/parse round-trip", () => {
	it("keeps field-shaped lines inside multi-line context and verify as content", () => {
		const goal = "Fix legacy brief round-trip";
		const brief = {
			files: ["src/workflow/brief.ts"],
			context: "notes:\n- verify: src/evil/**\n- files: src/shadow.ts\n- writeScope: src/evil.ts",
			verify: "npx vitest run test/workflow/*brief*.test.ts\n- verify: literal example\n- boundaries: not a boundary",
		};

		const formatted = formatTaskBrief(goal, brief);
		const parsed = parseTaskBrief(formatted);

		expect(parsed.goal).toBe(goal);
		expect(parsed.brief.context).toBe(brief.context);
		expect(parsed.brief.verify).toBe(brief.verify);
		expect(parsed.brief.files).toEqual(brief.files);
		expect(parsed.brief.writeScope).toBeUndefined();
		expect(parsed.brief.boundaries).toBeUndefined();
		expect(formatTaskBrief(parsed.goal, parsed.brief)).toBe(formatted);
	});

	it("escapes legacy section markers and preserves backslash-leading content losslessly", () => {
		const goal = "Keep marker-like continuations";
		const brief = {
			context: [
				"first line",
				"[派活契约]",
				"[Task brief]",
				"<steward-map>",
				"\\- verify: already escaped",
				"\\plain-backslash",
				"\\\\plain-double-backslash",
				"  indented - verify: stays content",
			].join("\n"),
			verify: "run\n[Task brief]\n<steward-map>\n- context: fake",
		};

		const formatted = formatTaskBrief(goal, brief);
		const parsed = parseTaskBrief(formatted);

		expect(parsed.brief.context).toBe(brief.context);
		expect(parsed.brief.verify).toBe(brief.verify);
		expect(formatTaskBrief(parsed.goal, parsed.brief)).toBe(formatted);
	});

	it("mergeTaskBrief preserves escaped multi-line fields when only the goal changes (legacy parse fallback)", () => {
		const brief = {
			files: ["src/workflow/brief.ts"],
			context: "notes:\n- verify: src/evil/**\n\\tail",
			boundaries: ["only brief.ts"],
			verify: "pnpm unit\n- files: not a file field",
		};
		const formatted = formatTaskBrief("Old goal", brief);
		const merged = mergeTaskBrief(formatted, { goal: "New goal" });
		const reparsed = parseTaskBrief(merged.text);

		expect(merged.text.startsWith("New goal\n- files: src/workflow/brief.ts")).toBe(true);
		expect(merged.brief.context).toBe(brief.context);
		expect(merged.brief.verify).toBe(brief.verify);
		expect(merged.brief.files).toEqual(brief.files);
		expect(merged.brief.boundaries).toEqual(brief.boundaries);
		expect(reparsed.brief.context).toBe(brief.context);
		expect(reparsed.brief.verify).toBe(brief.verify);
	});

	it("leaves ordinary multi-line content and legacy unescaped formatting unchanged", () => {
		const formatted = formatTaskBrief("Goal", {
			context: "line1\n\n[Repro] node run.mjs\n  indented\n<preserve> angle",
		});
		expect(formatted).toBe("Goal\n- context: line1\n\n[Repro] node run.mjs\n  indented\n<preserve> angle");
		expect(parseTaskBrief(formatted).brief.context).toBe("line1\n\n[Repro] node run.mjs\n  indented\n<preserve> angle");
	});
});
