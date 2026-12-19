import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import {
	type ArchiveFile,
	archiveFile,
	departmentArchiveFile,
	readReportDigest,
	renderArchive,
	writeArchive,
	writeDepartmentArchive,
} from "../../src/workflow/suspend.ts";
import { freshRepo } from "./_worktree-fixture.ts";

const SECRET_TASK = "{{SECRET_suspendTask01}}";
const SECRET_REPORT = "{{SECRET_suspendReport01}}";
const SECRET_NOTE = "{{SECRET_suspendNote01}}";
const SECRET_SUMMARY = "{{SECRET_suspendSummary01}}";
const SECRET_REASON = "{{SECRET_suspendReason01}}";
const SECRET_BOARD = "{{SECRET_suspendBoard01}}";

function archiveFixture(overrides?: Partial<ArchiveFile>): ArchiveFile {
	const firedAt = Date.UTC(2026, 11, 19, 8, 0, 0);
	return {
		version: 1,
		name: "alex",
		codename: "Alex",
		role: "worker",
		department: "docs",
		reason: "fire",
		firedAt,
		deadline: firedAt + 30 * 60_000,
		sessionFile: "sessions/alex.jsonl",
		tasks: [
			{
				taskId: "t-1",
				status: "running",
				text: `deploy service with password=${SECRET_TASK} and keep title`,
				report: `curl https://deploy:${SECRET_REPORT}@example.com/report`,
				note: `use token=${SECRET_NOTE} before retry\n- keep second line`,
			},
		],
		reports: ["t-1.v1.md"],
		summary: `Handover heading stays\n\napi_key=${SECRET_SUMMARY}\n- next step stays readable`,
		...overrides,
	};
}

describe("suspend archive redaction", () => {
	it("redacts task text, report, note and summary in rendered markdown without breaking structure", () => {
		const md = renderArchive(archiveFixture());
		for (const secret of [SECRET_TASK, SECRET_REPORT, SECRET_NOTE, SECRET_SUMMARY]) {
			expect(md, `secret ${secret} must not appear in rendered archive`).not.toContain(secret);
		}
		expect(md).toContain("# Suspension archive: Alex (alex)");
		expect(md).toContain("## Handover notes");
		expect(md).toContain("Handover heading stays");
		expect(md).toContain("- next step stays readable");
		expect(md).toContain("## Work in hand at suspension");
		expect(md).toContain("- Task: deploy service with password=[REDACTED] and keep title");
		expect(md).toContain("- Report: curl https://[REDACTED]@example.com/report");
		expect(md).toContain("- Note: use token=[REDACTED] before retry");
		expect(md).toContain("- keep second line");
		expect(md).toContain("> Recall: `/steward recall alex` (or whole department");
	});

	it("redacts before clipping the 400-char task line so a straddling credential cannot leak a prefix", () => {
		const secretAtEdge = "{{SECRET_suspendEdge01}}";
		const md = renderArchive(
			archiveFixture({
				tasks: [{ status: "queued", text: `${"x".repeat(380)} password=${secretAtEdge} tail` }],
			}),
		);
		const taskLine = md.split("\n").find((line) => line.startsWith("- Task: ")) ?? "";
		expect(taskLine).toContain("password=[REDACTED]");
		expect(taskLine).not.toContain("SECRET_suspendEdge01");
		expect(taskLine).not.toContain("{{SECRET");
	});

	it("redacts secrets before writeArchive persists the markdown file", () => {
		const dir = freshRepo("suspend-redaction-single", false);
		const paths = stewardPaths(dir);
		const file = archiveFixture();
		const path = writeArchive(paths, file);
		const written = readFileSync(path, "utf8");
		for (const secret of [SECRET_TASK, SECRET_REPORT, SECRET_NOTE, SECRET_SUMMARY]) {
			expect(written, `${secret} must not be written in plaintext to ${path}`).not.toContain(secret);
		}
		expect(written).toBe(`${renderArchive(file)}\n`);
		expect(path).toBe(archiveFile(paths, file.name, file.firedAt));
	});

	it("redacts the full report before clipping readReportDigest so a straddling quoted credential cannot leak", () => {
		const dir = freshRepo("suspend-digest-redaction", false);
		const longSecret = `s${"x".repeat(440)}tail`;
		const reportPath = `${dir}/report-digest.md`;
		writeFileSync(
			reportPath,
			["- status: done", "", "## Result", `PASSWORD: "${longSecret}"`, "- plain summary line"].join("\n"),
		);
		const digest = readReportDigest(reportPath);
		expect(digest.status).toBe("done");
		expect(digest.result).toContain("PASSWORD: \"[REDACTED]\"");
		expect(digest.result).not.toContain(longSecret.slice(0, 24));
		expect(digest.result).not.toContain("xxxx");
	});

	it("redacts before clipping the deliverable Summary digest branch", () => {
		const dir = freshRepo("suspend-digest-summary", false);
		const longSecret = `y${"z".repeat(440)}tail`;
		const reportPath = `${dir}/deliverable-digest.md`;
		writeFileSync(
			reportPath,
			["# Deliverable: t-1", "", "## Summary", `PASSWORD: "${longSecret}"`, "", "## Changes", "body"].join("\n"),
		);
		const digest = readReportDigest(reportPath);
		expect(digest.status).toBe("done");
		expect(digest.result).toContain("PASSWORD: \"[REDACTED]\"");
		expect(digest.result).not.toContain(longSecret.slice(0, 24));
		expect(digest.result).not.toContain("zzzz");
	});

	it("redacts reasons, board snapshots and nested archive references in department dissolve archives", () => {
		const dir = freshRepo("suspend-redaction-dept", false);
		const paths = stewardPaths(dir);
		const file = archiveFixture();
		const archivePath = archiveFile(paths, file.name, file.firedAt);
		const board = [
			"# Docs board",
			"",
			`- deploy token=${SECRET_BOARD} keep bullet tail`,
			"- ordinary note remains",
		].join("\n");
		const reason = `dissolved after password=${SECRET_REASON} with cleanup note`;
		const path = writeDepartmentArchive(paths, "docs", [{ file, path: archivePath }], reason, { board });
		const written = readFileSync(path, "utf8");
		expect(written).not.toContain(SECRET_REASON);
		expect(written).not.toContain(SECRET_BOARD);
		expect(written).toContain("- Note: dissolved after password=[REDACTED] with cleanup note");
		expect(written).toContain("## Department board snapshot");
		expect(written).toContain("# Docs board");
		expect(written).toContain("- deploy token=[REDACTED] keep bullet tail");
		expect(written).toContain("- ordinary note remains");
		expect(written).toContain(`Alex (alex) → ${archivePath}`);
		expect(path).toBe(departmentArchiveFile(paths, "docs", file.firedAt));
	});
});
