import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertSafeName, type OrdonPaths } from "../project/paths.js";
import { replaceFileAtomic } from "../project/atomic-file.js";
import type { Member } from "../team/types.js";
import { clipText, redactCommandSecrets } from "./report.js";
import { readRegularFileSync } from "./safe-read-file.js";

/**
 * Archive of suspensions (dismissal / department dissolution).
 *
 * Product rule: dismissal is not "erasing" but **suspension**. The person leaves the roster and their work stops, but
 * within 30 minutes boss can recall them (same department, same codename, same session); only past the deadline is it
 * a real departure. Since it is "temporary", something must be handed over on the way out: how far the running work got,
 * what is still queued and unstarted, which reports have been produced. These are written per "member + message" into
 * one file, **and the dissolution operation returns the path to boss**, so a recalled member reads it first on takeover.
 *
 * Why one file per member instead of one big file per department: recall happens member by member / department by
 * department, so one file per member lets a "recall only three of them" hand over exactly those three; it also lets boss
 * `read` one person's scene directly instead of digging through hundreds of lines.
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
	reason: "fire" | "suspend";
	/** Suspension time and recall deadline (milliseconds). */
	firedAt: number;
	deadline: number;
	/** Session file (recall must restore the same person, not a new namesake). */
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

/** Temporary snapshot file for restoring a department board inside the recall window (lives in archive, never mixed into the active boards/). */
export function departmentBoardSnapshotFile(paths: Pick<OrdonPaths, "archive">, department: string): string {
	const key = createHash("sha256").update(department.trim(), "utf8").digest("hex").slice(0, 16);
	return join(paths.archive, `dept-board-${key}.json`);
}

/** Save the board snapshot of a dissolved department (shares the same recall deadline with member suspensions). */
export function saveDepartmentBoardSnapshot(
	paths: Pick<OrdonPaths, "archive">,
	department: string,
	content: string,
	deadline: number,
): string {
	mkdirSync(paths.archive, { recursive: true });
	const file = departmentBoardSnapshotFile(paths, department);
	const tmp = `${file}.${process.pid}.tmp`;
	// Boards are persisted state: like writeDepartmentBoard/writeDepartmentArchive, the snapshot must go through M13 redaction
	// so credentials from legacy or hand-edited boards never land unredacted in the archive JSON.
	const redacted = redactCommandSecrets(content);
	replaceFileAtomic(tmp, file, (tmpPath) => {
		writeFileSync(tmpPath, JSON.stringify({ department: department.trim(), content: redacted, deadline }), "utf8");
	});
	return file;
}

/**
 * Take and consume the department board snapshot inside the recall window:
 * the snapshot file is deleted whether expired or not; the original board body is returned only when it is unexpired and
 * the department name matches.
 */
export function takeDepartmentBoardSnapshot(
	paths: Pick<OrdonPaths, "archive">,
	department: string,
	now = Date.now(),
): string | undefined {
	const name = department.trim();
	if (!name) return undefined;
	const file = departmentBoardSnapshotFile(paths, name);
	const raw = readRegularFileSync(file);
	if (raw === undefined) return undefined;
	try {
		rmSync(file, { force: true });
	} catch {
		// Ignore concurrent cleanup
	}
	try {
		const parsed = JSON.parse(raw) as { department?: unknown; content?: unknown; deadline?: unknown };
		if (parsed.department !== name || typeof parsed.content !== "string" || typeof parsed.deadline !== "number") {
			return undefined;
		}
		// Redact on read too: a snapshot written by an older version may still carry an unredacted legacy board, and restoring it
		// must not reintroduce the credential into the live board (or into member contexts).
		return parsed.deadline >= now ? redactCommandSecrets(parsed.content) : undefined;
	} catch {
		return undefined;
	}
}

/** Remove a suspended department board snapshot that is no longer needed (called when an empty department is dissolved or no board content exists). */
export function removeDepartmentBoardSnapshot(paths: Pick<OrdonPaths, "archive">, department: string): void {
	const name = department.trim();
	if (!name) return;
	try {
		rmSync(departmentBoardSnapshotFile(paths, name), { force: true });
	} catch {
		// Ignore absent files or concurrently cleaned-up scenes.
	}
}

/**
 * Extract a handover trace from an existing report file (how far the suspended person's work got).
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
	lines.push(`# Suspension archive: ${file.codename} (${file.name})`);
	lines.push("");
	lines.push(
		`- Role: ${file.role} | Department: ${file.department || "boss direct"}`,
		`- Reason: ${file.reason === "suspend" ? "department dissolved" : "individual dismissal (suspended)"}`,
		`- Suspended at: ${new Date(file.firedAt).toLocaleString()}`,
		`- Recall deadline: ${new Date(file.deadline).toLocaleString()} (recallable within ${Math.round((file.deadline - file.firedAt) / 60000)} minutes; auto-departure after that)`,
		`- Session file: ${file.sessionFile} (reused after recall)`,
	);
	if (file.summary) {
		lines.push("", "## Handover notes", "", redactCommandSecrets(file.summary));
	}
	if (file.tasks.length > 0) {
		lines.push("", "## Work in hand at suspension", "");
		file.tasks.forEach((task, index) => lines.push(renderTask(task, index), ""));
	}
	if (file.reports.length > 0) {
		lines.push("## Reports produced", "");
		for (const report of file.reports) lines.push(`- ${report}`);
	}
	lines.push("");
	lines.push("> Recall: `/ordon recall " + file.name + "` (or whole department `/ordon recall --dept " + (file.department || "…") + "`).");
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
	lines.push("");
	lines.push(`> Recall whole department: \`/ordon recall --dept ${department}\``);
	replaceFileAtomic(`${path}.${process.pid}.tmp`, path, (tmpPath) => {
		writeFileSync(tmpPath, `${lines.join("\n")}\n`, "utf8");
	});
	return path;
}

/** Whether a member can still be recalled into a department (if the department still exists the member must be in it; if dissolved, restore the original department). */
export function recallTargetOf(member: Member): string {
	return member.department ?? "";
}
