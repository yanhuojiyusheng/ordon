import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertSafeName, type OrdonPaths } from "../project/paths.js";
import { replaceFileAtomic } from "../project/atomic-file.js";
import { clipText, redactCommandSecrets } from "./report.js";
import { readRegularFileSync } from "./safe-read-file.js";

/**
 * Departure archive (individual dismissal / department dissolution).
 *
 * When a member is fired or a department is dissolved, their in-flight work stops and they leave the roster
 * permanently; a handover archive (`archive/<name>-<ts>.md`) records running/queued tasks and produced reports
 * so boss or the next assignee can inspect what was left behind.
 */

/** Shape of a single record in the archive file (written per task, read one by one). */
export interface ArchiveTask {
	taskId?: string;
	target?: string;
	text: string;
	status: "running" | "queued" | "done" | "failed";
	report?: string;
	note?: string;
}

export interface ArchiveFile {
	version: 1;
	/** Member name (same as the file name, already safety-validated). */
	name: string;
	codename: string;
	role: string;
	department: string;
	/** Why they left: individual dismissal / department dissolution. */
	reason: "fire" | "dissolve";
	/** Departure time (milliseconds). */
	firedAt: number;
	/** Session file preserved on disk for audit/reference. */
	sessionFile: string;
	/** Tasks that were running / queued (already stopped). */
	tasks: ArchiveTask[];
	/** Report file names already produced (names only; the content is in reports/ anyway). */
	reports: string[];
	/** Explanation handed to the next person (read by boss or the new manager). */
	summary: string;
}

/** Archive file name: `<name>-<timestamp>.md` (md is directly readable; good enough for machines too). */
export function archiveFile(paths: OrdonPaths, name: string, firedAt: number): string {
	const safe = assertSafeName(name, "member name");
	return join(paths.archive, `${safe}-${new Date(firedAt).toISOString().replace(/[:.]/g, "-")}.md`);
}

/** Archive of a department dissolution (one file per department; the path is returned to boss). */
export function departmentArchiveFile(paths: OrdonPaths, department: string, firedAt: number): string {
	const dashed = department.replace(/[^A-Za-z0-9]+/g, "-");
	let start = 0;
	while (start < dashed.length && dashed.charCodeAt(start) === 45) start += 1;
	let end = dashed.length;
	while (end > start && dashed.charCodeAt(end - 1) === 45) end -= 1;
	const label = dashed.slice(start, end).slice(0, 32);
	const key = createHash("sha256").update(department).digest("hex").slice(0, 16);
	return join(paths.archive, `dept-${label ? `${label}-` : ""}${key}-${new Date(firedAt).toISOString().replace(/[:.]/g, "-")}.md`);
}

/**
 * Extract a handover trace from an existing report file (how far the departed person's work got).
 *
 * Reads the file once (the handover trace is worth one read) but keeps only two derived fields: the `- status:` line and
 * at most the first 400 characters of the `## Result` section, so a large report never pours its body into the archive
 * (the archive is meant to be read by people).
 */
export function readReportDigest(path: string): { status?: string; result?: string } {
	const raw = readRegularFileSync(path);
	if (raw === undefined) return {};
	// Redact the whole report before extracting and clipping the digest window: a quoted credential whose closing
	// quote lies past the 400-char budget would otherwise be skipped by the quoted-value parser and leak a
	// plaintext prefix into the archive.
	const text = redactCommandSecrets(raw);
	const status = /^- status: (.+)$/m.exec(text)?.[1]?.trim();
	const result = /## Result\n([\s\S]{0,400})/.exec(text)?.[1]?.trim();
	if (status || result) {
		return { ...(status ? { status } : {}), ...(result ? { result } : {}) };
	}
	if (/^# Deliverable:\s+/m.test(text)) {
		const summary = /## Summary\r?\n+([\s\S]{0,400})/.exec(text)?.[1]?.split(/\r?\n## /)[0]?.trim();
		return { status: "done", ...(summary ? { result: summary } : {}) };
	}
	return {};
}

/** Render one message as a markdown section. */
function renderTask(task: ArchiveTask, index: number): string {
	const head = `### ${index + 1}. ${task.status === "running" ? "[stopped while running]" : task.status === "queued" ? "[queued, not started]" : task.status === "failed" ? "[failed]" : "[completed]"}${task.taskId ? ` \`${task.taskId}\`` : ""}`;
	const lines = [head, ""];
	// Redact before clipping so a credential straddling the 400-char budget cannot survive as a partial plaintext prefix.
	const taskText = redactCommandSecrets(task.text).replace(/\n/g, " ");
	lines.push(`- Task: ${clipText(taskText, 400, "")}`);
	if (task.report) lines.push(`- Report: ${redactCommandSecrets(task.report)}`);
	if (task.note) lines.push(`- Note: ${redactCommandSecrets(task.note)}`);
	return lines.join("\n");
}

/** Render an archive as markdown. */
export function renderArchive(file: ArchiveFile): string {
	const lines: string[] = [];
	lines.push(`# Departure archive: ${file.codename} (${file.name})`);
	lines.push("");
	lines.push(
		`- Role: ${file.role} | Department: ${file.department || "boss direct"}`,
		`- Reason: ${file.reason === "dissolve" ? "department dissolved" : "individual dismissal"}`,
		`- Departed at: ${new Date(file.firedAt).toLocaleString()}`,
		`- Session file: ${file.sessionFile}`,
	);
	if (file.summary) {
		lines.push("", "## Handover notes", "", redactCommandSecrets(file.summary));
	}
	if (file.tasks.length > 0) {
		lines.push("", "## Work in hand at departure", "");
		file.tasks.forEach((task, index) => lines.push(renderTask(task, index), ""));
	}
	if (file.reports.length > 0) {
		lines.push("## Reports produced", "");
		for (const report of file.reports) lines.push(`- ${report}`);
	}
	return lines.join("\n");
}

/** Write one archive and return its path (boss must be able to get the path). */
export function writeArchive(paths: OrdonPaths, file: ArchiveFile): string {
	mkdirSync(paths.archive, { recursive: true });
	const path = archiveFile(paths, file.name, file.firedAt);
	replaceFileAtomic(`${path}.${process.pid}.tmp`, path, (tmpPath) => {
		writeFileSync(tmpPath, `${renderArchive(file)}\n`, "utf8");
	});
	return path;
}

/** Department dissolution: one archive per department, combining everyone's scene in one file. */
export function writeDepartmentArchive(
	paths: OrdonPaths,
	department: string,
	entries: Array<{ file: ArchiveFile; path: string }>,
	reason: string,
	options?: { board?: string },
): string {
	mkdirSync(paths.archive, { recursive: true });
	const now = entries[0]?.file.firedAt ?? Date.now();
	const path = departmentArchiveFile(paths, department, now);
	const lines: string[] = [`# Department dissolution archive: ${department}`, ""];
	lines.push(`- Time: ${new Date(now).toLocaleString()}`);
	lines.push(`- Members: ${entries.length}`);
	if (reason) lines.push(`- Note: ${redactCommandSecrets(reason)}`);
	lines.push("", "## Member archives", "");
	for (const entry of entries) {
		lines.push(`- ${entry.file.codename} (${entry.file.name}) → ${entry.path}`);
	}
	const board = options?.board?.trim();
	if (board) {
		lines.push("", "## Department board snapshot", "", redactCommandSecrets(board));
	}
	replaceFileAtomic(`${path}.${process.pid}.tmp`, path, (tmpPath) => {
		writeFileSync(tmpPath, `${lines.join("\n")}\n`, "utf8");
	});
	return path;
}
