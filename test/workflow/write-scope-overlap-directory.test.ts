import { describe, expect, it } from "vitest";
import type { Member, Team } from "../../src/team/types.ts";
import {
	findWriteScopeOverlaps,
	matchesScopePattern,
	scopePatternsOverlap,
	type WriteScopeEntry,
} from "../../src/workflow/brief.ts";
import type { AssignedTaskRecord, RuntimeHost } from "../../src/workflow/runtime-types.ts";
import { collectWriteScopeOverlapWarningsForHost } from "../../src/workflow/tasks/dispatch.ts";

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

	it("classifies shared directory scopes and directory-vs-touched sibling files as directory_overlap instead of hard conflict", () => {
		const active = [
			{
				taskId: "t-dir",
				target: "w1",
				codename: "Ada",
				state: "active",
				writeScope: ["test/workflow/"],
				touchedFiles: ["test/workflow/foo.test.ts", "test/workflow/bar.test.ts"],
			},
		];
		const dirOnly = findWriteScopeOverlaps(["test/workflow/"], active, "w2");
		expect(dirOnly).toHaveLength(1);
		expect(dirOnly[0]!.severity).toBe("directory_overlap");
		expect(dirOnly[0]!.hits.every((h) => h.relation === "directory_overlap")).toBe(true);

		// Mixing an exact touched file with a shared directory keeps overall severity as hard `conflict`.
		const mixed = findWriteScopeOverlaps(["test/workflow/foo.test.ts", "test/workflow/"], active, "w2");
		expect(mixed).toHaveLength(1);
		expect(mixed[0]!.severity).toBe("conflict");
		expect(mixed[0]!.hits.some((h) => h.relation === "conflict" && h.otherPath === "test/workflow/foo.test.ts")).toBe(
			true,
		);
		expect(mixed[0]!.hits.some((h) => h.relation === "directory_overlap")).toBe(true);
	});

	it("folds directory-only warnings into one compact line per directory in dispatch overlap formatting", () => {
		const makeMember = (name: string, codename: string): Member => ({
			name,
			codename,
			role: "worker",
			department: "",
			hiredAt: "2026-01-01T00:00:00.000Z",
			sessionFile: `/tmp/${name}.jsonl`,
			generation: 1,
		});
		const team: Team = {
			version: 1,
			createdAt: "2026-01-01T00:00:00.000Z",
			root: "/tmp/repo",
			departments: [],
			members: {
				w1: makeMember("w1", "Ada"),
				w2: makeMember("w2", "Lin"),
				w3: makeMember("w3", "Kai"),
			},
		};
		const tasks = new Map<string, AssignedTaskRecord>([
			[
				"t-1",
				{
					taskId: "t-1",
					target: "w1",
					assigner: "boss",
					assignerLabel: "Boss",
					text: "add foo test",
					state: "pending_review",
					reportPath: "/tmp/t-1.md",
					createdAt: 1,
					brief: { writeScope: ["test/workflow/"] },
					deliverableTouchedFiles: ["test/workflow/foo.test.ts", "test/workflow/bar.test.ts"],
				},
			],
			[
				"t-2",
				{
					taskId: "t-2",
					target: "w2",
					assigner: "boss",
					assignerLabel: "Boss",
					text: "add baz test",
					state: "active",
					reportPath: "/tmp/t-2.md",
					createdAt: 2,
					brief: { writeScope: ["test/workflow/"] },
				},
			],
		]);
		const host = {
			team,
			assignedTasks: tasks,
			pending: new Map(),
			isWriteTask: () => true,
			codenameOf: (id: string) => team.members[id]?.codename ?? id,
			worktreeOf: (taskId: string) => (taskId === "t-1" ? { taskId, path: "/tmp/wt-1", branch: "steward/t-1" } : undefined),
		} as unknown as RuntimeHost;

		const { warnings, parallelNotes } = collectWriteScopeOverlapWarningsForHost(host, "boss", "w3", ["test/workflow/"]);
		expect(parallelNotes).toEqual([]);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("shared dir test/workflow/");
		expect(warnings[0]).toContain("+2 sibling files in test/workflow/");
		expect(warnings[0]).not.toContain("foo.test.ts");
		expect(warnings[0]).not.toContain("bar.test.ts");
	});
});
