import { describe, expect, it } from "vitest";
import { extractTaskGoal, formatTaskBrief, mergeTaskBrief, parseTaskBrief } from "../../src/workflow/brief.ts";

describe("goal continuation escaping", () => {
	it("round-trips field-shaped goal continuation lines without truncating the goal or shadowing real fields", () => {
		const goal = "Fix the login bug\n- context: see src/auth.ts\nAnd add tests";
		const brief = { files: ["src/auth.ts"], context: "real context" };
		const formatted = formatTaskBrief(goal, brief);

		expect(formatted).toContain("\\- context: see src/auth.ts");
		const parsed = parseTaskBrief(formatted);
		expect(parsed.goal).toBe(goal);
		expect(parsed.brief.files).toEqual(["src/auth.ts"]);
		expect(parsed.brief.context).toBe("real context");
		expect(extractTaskGoal(formatted)).toBe(goal);

		const merged = mergeTaskBrief(formatted, {});
		expect(merged.brief.goal).toBe(goal);
		expect(merged.brief.context).toBe("real context");
		const reparsed = parseTaskBrief(merged.text);
		expect(reparsed.goal).toBe(goal);
		expect(reparsed.brief.context).toBe("real context");
		expect(extractTaskGoal(merged.text)).toBe(goal);
	});

	it("escapes goal continuation lines even without a contract and decodes them on parse/extract", () => {
		const goal = "Fix the login bug\n- context: see src/auth.ts\nAnd add tests";
		const formatted = formatTaskBrief(goal, undefined);
		expect(formatted).toBe("Fix the login bug\n\\- context: see src/auth.ts\nAnd add tests");
		expect(extractTaskGoal(formatted)).toBe(goal);
		expect(parseTaskBrief(formatted).goal).toBe(goal);
	});

	it("preserves every contract-shaped continuation line and already-escaped goal content", () => {
		const goal = [
			"Goal first line",
			"- files: fake.ts",
			"- writeScope: fake/**",
			"- context: fake context",
			"- boundaries: fake boundary",
			"- verify: fake verify",
			"\\- context: literal escaped line",
			"And the tail",
		].join("\n");
		const formatted = formatTaskBrief(goal, { files: ["src/real.ts"], context: "real context" });
		expect(extractTaskGoal(formatted)).toBe(goal);
		expect(parseTaskBrief(formatted).goal).toBe(goal);
		const merged = mergeTaskBrief(formatted, { context: "updated context" });
		expect(merged.brief.goal).toBe(goal);
		expect(merged.brief.context).toBe("updated context");
		expect(parseTaskBrief(merged.text).goal).toBe(goal);
	});

	it("keeps legacy unescaped bodies compatible", () => {
		const legacy = "Legacy goal first line\nlegacy second line\n- files: src/a.ts\n- context: legacy context";
		const parsed = parseTaskBrief(legacy);
		expect(parsed.goal).toBe("Legacy goal first line\nlegacy second line");
		expect(parsed.brief.files).toEqual(["src/a.ts"]);
		expect(parsed.brief.context).toBe("legacy context");
		expect(extractTaskGoal(legacy)).toBe("Legacy goal first line\nlegacy second line");
	});

	it("round-trips legacy section markers with inner whitespace in goal continuation lines", () => {
		const goal = [
			"Goal first line",
			"[ Task brief]",
			"continuation after spaced marker",
			"[ 派活契约]",
			"And the tail",
		].join("\n");
		const brief = { files: ["src/a.ts"], context: "real context" };
		const formatted = formatTaskBrief(goal, brief);

		expect(formatted).toContain("\\[ Task brief]");
		expect(formatted).toContain("\\[ 派活契约]");
		expect(extractTaskGoal(formatted)).toBe(goal);
		expect(parseTaskBrief(formatted).goal).toBe(goal);
		expect(parseTaskBrief(formatted).brief).toEqual(brief);

		const merged = mergeTaskBrief(formatted, { context: "updated context" });
		expect(merged.brief.goal).toBe(goal);
		expect(merged.brief.context).toBe("updated context");
		expect(parseTaskBrief(merged.text).goal).toBe(goal);
		expect(extractTaskGoal(merged.text)).toBe(goal);

		for (const marker of ["[ Task brief]", "[ 派活契约]"]) {
			const legacy = `Legacy goal\n${marker}\n- files: src/legacy.ts`;
			expect(extractTaskGoal(legacy), marker).toBe("Legacy goal");
			expect(parseTaskBrief(legacy).brief.files, marker).toEqual(["src/legacy.ts"]);
		}
	});
});
