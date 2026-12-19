import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs } from "../../src/team/team.ts";
import { buildSharedFact, formatFacts, readFacts, recordFact } from "../../src/workflow/facts.ts";

const SECRET = "{{SECRET_r3td7m4k}}";

function freshFactsPaths(tag: string) {
	const dir = mkdtempSync(join(tmpdir(), `steward-facts-redaction-${tag}-`));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	return { dir, paths };
}

it("buildSharedFact and recordFact redact credentials from task goals before persisting to facts.json", () => {
	const { dir, paths } = freshFactsPaths("build");
	try {
		const fact = buildSharedFact({
			taskId: "t-fact-1",
			member: "w1",
			codename: "Ada",
			taskText: `Deploy with --api-key ${SECRET} and Authorization: Bearer ${SECRET}`,
			reply: `Finished with --password ${SECRET}`,
			reportFileName: "report.md",
			at: 1,
		});
		expect(fact.goal, "normalizeGoal must redact credentials before clipping").not.toContain(SECRET);
		expect(fact.goal).toContain("[REDACTED]");
		expect(fact.summary, "summary redaction stays intact through buildSharedFact").not.toContain(SECRET);

		recordFact(paths, fact);
		const stored = readFileSync(paths.facts, "utf8");
		expect(stored, "facts.json must never persist raw credentials").not.toContain(SECRET);
		const injected = formatFacts(readFacts(paths));
		expect(injected, "formatFacts must not inject raw credentials").not.toContain(SECRET);
		expect(injected).toContain("[REDACTED]");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("recordFact, readFacts, and formatFacts redact direct and legacy stored fact credentials", () => {
	const { dir, paths } = freshFactsPaths("legacy");
	try {
		recordFact(paths, {
			taskId: "t-fact-2",
			member: "w1",
			codename: "Ada",
			goal: `Run --token ${SECRET}`,
			summary: `Leaked Authorization: Bearer ${SECRET}`,
			report: "report.md",
			at: 1,
		});
		expect(readFileSync(paths.facts, "utf8")).not.toContain(SECRET);
		expect(formatFacts(readFacts(paths))).not.toContain(SECRET);

		writeFileSync(
			paths.facts,
			JSON.stringify({
				version: 1,
				facts: [
					{
						taskId: "t-fact-3",
						member: "w1",
						codename: "Ada",
						goal: `Use --password ${SECRET}`,
						summary: `Call curl --user deploy:${SECRET} https://example.com`,
						report: "report.md",
						worktreeBranch: `feature-token=${SECRET}`,
						touchedFiles: [`src/token=${SECRET}/file.ts`],
						at: 1,
					},
				],
			}),
		);
		const legacy = readFacts(paths);
		expect(legacy[0]?.goal).not.toContain(SECRET);
		expect(legacy[0]?.summary).not.toContain(SECRET);
		expect(legacy[0]?.worktreeBranch).not.toContain(SECRET);
		expect(legacy[0]?.touchedFiles?.join(" ")).not.toContain(SECRET);
		const rendered = formatFacts(legacy);
		expect(rendered).not.toContain(SECRET);
		expect(formatFacts([{ ...legacy[0]!, goal: `Manual --api-key ${SECRET}` }])).not.toContain(SECRET);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
