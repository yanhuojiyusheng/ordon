import { describe, expect, it } from "vitest";
import { findOutOfScopePaths, findWriteScopeOverlaps, matchesWriteScope } from "../../src/workflow/brief.ts";

describe("writeScope steward tmp allowlist is anchored to the repository root", () => {
	it("allows rooted tmp and team tmp paths", () => {
		for (const path of [
			".pi/steward/tmp/note.md",
			".pi/steward/tmp/nested/note.md",
			".pi/steward/teams/fix/tmp/note.md",
			".steward/tmp/note.md",
			".steward/teams/fix/tmp/note.md",
		]) {
			expect(matchesWriteScope(path, []), path).toBe(true);
		}
		expect(matchesWriteScope(".pi/steward/patches/fix.patch", [])).toBe(false);
		expect(matchesWriteScope(".pi/steward/tmpx/note.md", [])).toBe(false);
	});

	it("rejects nested source-tree look-alike tmp paths unless explicitly in writeScope", () => {
		for (const path of [
			"src/x/.pi/steward/tmp/note.md",
			"src/x/.pi/steward/teams/fix/tmp/note.md",
			"pkg/src/.steward/tmp/note.md",
		]) {
			expect(matchesWriteScope(path, []), path).toBe(false);
			expect(matchesWriteScope(path, ["README.md"]), path).toBe(false);
		}
		expect(matchesWriteScope("src/x/.pi/steward/tmp/note.md", ["src/**"])).toBe(true);

		expect(
			findOutOfScopePaths(
				[
					"src/ok.ts",
					".pi/steward/tmp/note.md",
					".pi/steward/teams/fix/tmp/team-note.md",
					"src/x/.pi/steward/tmp/fake.md",
				],
				["src/ok.ts"],
			),
		).toEqual(["src/x/.pi/steward/tmp/fake.md"]);
	});

	it("keeps nested look-alike touched files in overlap detection while filtering rooted tmp files", () => {
		const overlaps = findWriteScopeOverlaps(
			["**/*.md"],
			[
				{
					taskId: "t-other",
					target: "worker-a",
					codename: "A",
					state: "running",
					writeScope: [],
					touchedFiles: [
						".pi/steward/tmp/note.md",
						".pi/steward/teams/fix/tmp/team-note.md",
						"src/x/.pi/steward/tmp/fake.md",
					],
				},
			],
			"worker-b",
		);
		expect(overlaps).toHaveLength(1);
		expect(overlaps[0]!.hits.map((hit) => [hit.source, hit.otherPath])).toEqual([
			["touched", "src/x/.pi/steward/tmp/fake.md"],
		]);
	});
});
