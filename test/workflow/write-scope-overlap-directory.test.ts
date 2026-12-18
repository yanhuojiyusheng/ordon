import { describe, expect, it } from "vitest";
import {
	findWriteScopeOverlaps,
	matchesScopePattern,
	scopePatternsOverlap,
	type WriteScopeEntry,
} from "../../src/workflow/brief.ts";

function expectBothWays(a: WriteScopeEntry, b: WriteScopeEntry, expected: boolean): void {
	expect(scopePatternsOverlap(a, b), `${JSON.stringify(a)} <-> ${JSON.stringify(b)}`).toBe(expected);
	expect(scopePatternsOverlap(b, a), `${JSON.stringify(b)} <-> ${JSON.stringify(a)}`).toBe(expected);
}

describe("scopePatternsOverlap: auto entries with file-like final segments", () => {
	it("treats a bare literal path as both file and directory, matching matchesScopePattern", () => {
		const witness = "docs/release.beta/index.md";
		expect(matchesScopePattern(witness, "docs/release.beta")).toBe(true);
		expect(matchesScopePattern(witness, "docs/**/index.md")).toBe(true);
		expectBothWays("docs/release.beta", "docs/**/index.md", true);
	});

	it("detects dotted directory names such as example.com against globs under them", () => {
		expect(matchesScopePattern("docs/example.com/readme.md", "docs/example.com")).toBe(true);
		expectBothWays("docs/example.com", "docs/example.com/*.md", true);
		expectBothWays("docs/example.com", "docs/**/readme.md", true);
	});

	it("keeps explicit file entries file-only and explicit dir entries directory-wide", () => {
		expectBothWays({ file: "docs/release.beta" }, "docs/**/index.md", false);
		expectBothWays({ dir: "docs/release.beta" }, "docs/**/index.md", true);
		expectBothWays({ file: "docs/release.beta" }, { file: "docs/release.beta/index.md" }, false);
		expectBothWays({ file: "docs/release.beta" }, { file: "docs/release.beta" }, true);
		expectBothWays({ dir: "docs/release.beta" }, "docs/release.beta/index.md", true);
	});

	it("does not report overlaps for file-vs-file or sibling paths", () => {
		expectBothWays("src/team/a.ts", "src/team/b.ts", false);
		expectBothWays("docs/release.beta", "docs/release.other/index.md", false);
		expectBothWays("docs/release.beta", "docs/release.beta2/index.md", false);
		expectBothWays("docs/release.beta/index.md", "docs/release.beta/other.md", false);
		expectBothWays("docs/release.beta", "docs/release.beta/**", true);
		expectBothWays("docs/release.beta", "docs/**/other.md", true);
		expect(scopePatternsOverlap("docs/release.beta", "test/**/*.md")).toBe(false);
	});

	it("findWriteScopeOverlaps reports the auto literal vs glob conflict in both directions", () => {
		const active = [
			{
				taskId: "t-active",
				target: "w1",
				codename: "Ada",
				state: "active",
				writeScope: ["docs/**/index.md"],
			},
		];
		const overlaps = findWriteScopeOverlaps(["docs/release.beta"], active, "w2");
		expect(overlaps).toHaveLength(1);
		expect(overlaps[0]!.severity).toBe("conflict");
		expect(overlaps[0]!.hits[0]!.incomingPattern).toBe("docs/release.beta");
		expect(overlaps[0]!.hits[0]!.otherPath).toBe("docs/**/index.md");

		const reverse = findWriteScopeOverlaps(
			["docs/**/index.md"],
			[{ ...active[0]!, writeScope: ["docs/release.beta"] }],
			"w2",
		);
		expect(reverse).toHaveLength(1);
		expect(reverse[0]!.severity).toBe("conflict");
		expect(reverse[0]!.hits[0]!.incomingPattern).toBe("docs/**/index.md");
		expect(reverse[0]!.hits[0]!.otherPath).toBe("docs/release.beta");
	});
});
