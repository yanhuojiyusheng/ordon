import { describe, expect, it } from "vitest";
import { matchesScopePattern, scopePatternsOverlap } from "../../src/workflow/brief.ts";

const CANDIDATE_CHARS = [
	"/",
	"!",
	"0",
	"5",
	"9",
	"A",
	"Z",
	"a",
	"b",
	"x",
	"z",
	"α",
	"β",
	"γ",
	"ω",
	"Α",
	"Ω",
	"é",
];

function hasWitnessPath(a: string, b: string): boolean {
	return CANDIDATE_CHARS.some((ch) => {
		const path = `src/${ch}.ts`;
		return matchesScopePattern(path, a) && matchesScopePattern(path, b);
	});
}

describe("scopePatternsOverlap: Unicode and negated character classes", () => {
	it("detects overlap between Unicode range classes", () => {
		expect(scopePatternsOverlap("src/[α-ω].ts", "src/[β-δ].ts")).toBe(true);
		expect(scopePatternsOverlap("src/[β-δ].ts", "src/[α-ω].ts")).toBe(true);
		expect(scopePatternsOverlap("src/[α-ω].ts", "src/[ω].ts")).toBe(true);
		expect(scopePatternsOverlap("src/[α-ω].ts", "src/[Α-Ω].ts")).toBe(false);
		expect(scopePatternsOverlap("src/[α-ω].ts", "src/[a-z].ts")).toBe(false);
	});

	it("does not treat excluded negated-class chars as shared matches", () => {
		expect(scopePatternsOverlap("src/[!a].ts", "src/[a].ts")).toBe(false);
		expect(scopePatternsOverlap("src/[a].ts", "src/[!a].ts")).toBe(false);
		expect(scopePatternsOverlap("src/[^a].ts", "src/[a].ts")).toBe(false);
		expect(scopePatternsOverlap("src/[!a].ts", "src/[b].ts")).toBe(true);
		expect(scopePatternsOverlap("src/[!a].ts", "src/[!b].ts")).toBe(true);
		expect(scopePatternsOverlap("src/[!α-ω].ts", "src/[β].ts")).toBe(false);
		expect(scopePatternsOverlap("src/[!α-ω].ts", "src/[a].ts")).toBe(true);
		expect(scopePatternsOverlap("src/[!α-ω].ts", "src/[Α-Ω].ts")).toBe(true);
		expect(scopePatternsOverlap("src/a.ts", "src/[!a].ts")).toBe(false);
		expect(scopePatternsOverlap("src/b.ts", "src/[!a].ts")).toBe(true);
	});

	it("agrees with matchesScopePattern on concrete witness paths", () => {
		const cases: Array<[string, string, boolean]> = [
			["src/[α-ω].ts", "src/[β-δ].ts", true],
			["src/[α-ω].ts", "src/[Α-Ω].ts", false],
			["src/[!a].ts", "src/[a].ts", false],
			["src/[!a].ts", "src/[b].ts", true],
			["src/[!α-ω].ts", "src/[β-δ].ts", false],
			["src/[!α-ω].ts", "src/[Α-Ω].ts", true],
			["src/?.ts", "src/[!a].ts", true],
			["src/a.ts", "src/[!a].ts", false],
			["src/b.ts", "src/[!a].ts", true],
		];
		for (const [a, b, expected] of cases) {
			expect(hasWitnessPath(a, b), `${a} <-> ${b} witness`).toBe(expected);
			expect(scopePatternsOverlap(a, b), `${a} <-> ${b} overlap`).toBe(expected);
			expect(scopePatternsOverlap(b, a), `${b} <-> ${a} overlap`).toBe(expected);
		}
	});
});
