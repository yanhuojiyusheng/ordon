import { randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { replaceFileAtomic } from "../project/atomic-file.ts";
import { clipText, redactCommandSecrets } from "./report.ts";

/** Hard character cap on the rendered Markdown body of a deliverable (excluding framework metadata header). */
export const DELIVERABLE_MAX_CHARS = 8_000;

/** Inline threshold: deliverables at or below this body length are displayed inline in the superior's receipt without a path pointer. */
export const DELIVERABLE_INLINE_MAX_CHARS = 1_000;

/** Compact summary budget when a deliverable exceeds the inline threshold and is sent as summary + file path. */
const RECEIPT_SUMMARY_MAX_CHARS = 420;
const RECEIPT_LINE_MAX_CHARS = 180;

/** Zero-width / invisible characters that must not count as real content. */
const INVISIBLE_RE = /[\s\u200B-\u200D\u2060\uFEFF]+/g;

function hasVisibleContent(text: string | undefined): boolean {
	if (typeof text !== "string") return false;
	return text.replace(INVISIBLE_RE, "").length > 0;
}

function cleanOptionalField(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = redactCommandSecrets(value.trim());
	return hasVisibleContent(trimmed) ? trimmed : undefined;
}

/** Structured fields accepted by the `deliver` tool across all roles (optional fields may be omitted when not applicable). */
export interface DeliverableFields {
	summary: string;
	problem?: string;
	reworkResponse?: string;
	approach?: string;
	changes?: string;
	verification?: string;
	risks?: string;
}

/** Framework-populated metadata header written above the deliverable body (does not count toward DELIVERABLE_MAX_CHARS). */
export interface DeliverableMeta {
	taskId: string;
	title?: string;
	version: number;
	previousVersion?: number;
	previousPath?: string;
	authorName: string;
	authorCodename: string;
	authorRole: string;
	worktreeBranch?: string;
	worktreePath?: string;
	planMarkdown?: string;
	createdAt?: string;
}

export type DeliverableValidationResult =
	| { ok: true; fields: DeliverableFields; body: string; bodyChars: number; inline: boolean }
	| { ok: false; error: string };

/** Trim, redact M13 secrets, and drop blank/invisible optional fields from raw deliverable input. */
export function normalizeDeliverableFields(raw: Partial<DeliverableFields>): DeliverableFields {
	const summary = typeof raw.summary === "string" ? redactCommandSecrets(raw.summary.trim()) : "";
	const problem = cleanOptionalField(raw.problem);
	const reworkResponse = cleanOptionalField(raw.reworkResponse);
	const approach = cleanOptionalField(raw.approach);
	const changes = cleanOptionalField(raw.changes);
	const verification = cleanOptionalField(raw.verification);
	const risks = cleanOptionalField(raw.risks);
	return {
		summary,
		...(problem !== undefined ? { problem } : {}),
		...(reworkResponse !== undefined ? { reworkResponse } : {}),
		...(approach !== undefined ? { approach } : {}),
		...(changes !== undefined ? { changes } : {}),
		...(verification !== undefined ? { verification } : {}),
		...(risks !== undefined ? { risks } : {}),
	};
}

/**
 * Render the structured deliverable body in canonical section order.
 * Omitted or blank optional fields are skipped so deliverables stay compact and never contain empty placeholder headings.
 */
export function renderDeliverableBody(rawFields: DeliverableFields): string {
	const fields = normalizeDeliverableFields(rawFields);
	const sections: Array<[string, string | undefined]> = [
		["Summary", fields.summary],
		["Rework Response", fields.reworkResponse],
		["Problem", fields.problem],
		["Approach", fields.approach],
		["Changes", fields.changes],
		["Verification", fields.verification],
		["Risks", fields.risks],
	];
	const parts: string[] = [];
	for (const [heading, content] of sections) {
		if (!content || !hasVisibleContent(content)) continue;
		parts.push(`## ${heading}\n\n${content.trim()}`);
	}
	return parts.join("\n\n");
}

/**
 * Validate deliverable fields and body length before persisting or notifying a superior.
 *
 * Rules:
 * - `summary` is always required and must contain visible text.
 * - `reworkResponse` is required on rework submissions (`version >= 2`).
 * - Other fields (`problem`, `approach`, `changes`, `verification`, `risks`) may be omitted when not applicable.
 * - The rendered body (excluding framework metadata header) must not exceed `DELIVERABLE_MAX_CHARS` (8,000 chars).
 */
export function validateDeliverable(
	raw: Partial<DeliverableFields>,
	options: { version?: number; requireReworkResponse?: boolean; maxChars?: number; inlineMaxChars?: number } = {},
): DeliverableValidationResult {
	const version = Math.max(1, Math.floor(options.version ?? 1));
	const needsReworkResponse = options.requireReworkResponse ?? version >= 2;
	const maxChars = options.maxChars ?? DELIVERABLE_MAX_CHARS;
	const inlineMaxChars = options.inlineMaxChars ?? DELIVERABLE_INLINE_MAX_CHARS;
	const fields = normalizeDeliverableFields(raw);

	if (!hasVisibleContent(fields.summary)) {
		return {
			ok: false,
			error: "deliver requires a non-empty `summary` (1–3 concise sentences stating the outcome or verdict).",
		};
	}
	if (needsReworkResponse && !hasVisibleContent(fields.reworkResponse)) {
		const label = version >= 2 ? `Rework deliverable v${version}` : "Rework deliverable";
		return {
			ok: false,
			error: `${label} requires \`reworkResponse\` addressing each item from the previous rework feedback.`,
		};
	}

	const body = renderDeliverableBody(fields);
	if (body.length > maxChars) {
		return {
			ok: false,
			error: `Deliverable body is ${body.length} chars, exceeding the ${maxChars}-char hard cap. Condense to high-signal bullet points (no raw logs, full git diffs, or task restatements) and call deliver again.`,
		};
	}

	return {
		ok: true,
		fields,
		body,
		bodyChars: body.length,
		inline: body.length <= inlineMaxChars,
	};
}

/** Render the full on-disk Markdown document (framework metadata header + structured body). */
export function renderDeliverableDocument(fields: DeliverableFields, meta: DeliverableMeta): string {
	const version = Math.max(1, Math.floor(meta.version));
	const safeTitle = meta.title ? redactCommandSecrets(meta.title) : undefined;
	const taskLine = safeTitle ? `${meta.taskId} (${safeTitle})` : meta.taskId;
	const versionLine =
		meta.previousVersion && meta.previousPath
			? `v${version} (supersedes v${meta.previousVersion}: ${meta.previousPath})`
			: meta.previousVersion
				? `v${version} (supersedes v${meta.previousVersion})`
				: `v${version}`;
	const authorLine =
		meta.authorCodename && meta.authorCodename !== meta.authorName
			? `${meta.authorCodename} (${meta.authorName}, ${meta.authorRole})`
			: `${meta.authorName} (${meta.authorRole})`;
	const headerLines = [
		`# Deliverable: ${meta.taskId} (v${version})`,
		"",
		`- Task: ${taskLine}`,
		`- Version: ${versionLine}`,
		`- Author: ${authorLine}`,
	];
	if (meta.worktreeBranch || meta.worktreePath) {
		const wt =
			meta.worktreeBranch && meta.worktreePath
				? `${meta.worktreeBranch} (${meta.worktreePath})`
				: (meta.worktreeBranch ?? meta.worktreePath);
		headerLines.push(`- Worktree / Branch: ${wt}`);
	}
	headerLines.push(`- Created: ${meta.createdAt ?? new Date().toISOString()}`);
	const safePlan = meta.planMarkdown?.trim() ? redactCommandSecrets(meta.planMarkdown.trim()) : "";
	const planBlock = safePlan ? `\n\n## Plan\n\n${safePlan}` : "";
	const body = renderDeliverableBody(fields);
	return `${headerLines.join("\n")}${planBlock}\n\n${body}\n`;
}

/** Escape regex metacharacters in a taskId when matching `<taskId>.v<N>.md`. */
function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** List all existing immutable deliverable versions (`<taskId>.v<N>.md`) in a member's deliverables directory, sorted ascending. */
export function listDeliverableVersions(
	deliverablesDir: string,
	taskId: string,
): Array<{ version: number; file: string }> {
	if (!existsSync(deliverablesDir)) return [];
	const pattern = new RegExp(`^${escapeRegExp(taskId)}\\.v([1-9]\\d*)\\.md$`);
	const found: Array<{ version: number; file: string }> = [];
	try {
		for (const entry of readdirSync(deliverablesDir, { withFileTypes: true })) {
			if (!entry.isFile()) continue;
			const match = pattern.exec(entry.name);
			if (!match?.[1]) continue;
			const version = Number(match[1]);
			if (!Number.isSafeInteger(version) || version < 1) continue;
			found.push({ version, file: join(deliverablesDir, entry.name) });
		}
	} catch {
		return [];
	}
	found.sort((a, b) => a.version - b.version);
	return found;
}

/** Compute the next immutable deliverable version (`v1`, `v2`, ...) without ever overwriting an existing version file. */
export function nextDeliverableVersion(deliverablesDir: string, taskId: string, knownVersion = 0): number {
	const existing = listDeliverableVersions(deliverablesDir, taskId);
	const highestOnDisk = existing.at(-1)?.version ?? 0;
	const baseline = Math.max(highestOnDisk, Math.max(0, Math.floor(knownVersion)));
	return baseline + 1;
}

/** Atomically write a versioned deliverable file (`tmp + rename`), ensuring parent directories exist. */
export function writeDeliverableAtomic(filePath: string, content: string, options?: { exclusive?: boolean }): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	if (!options?.exclusive) {
		replaceFileAtomic(tmp, filePath, (tmpPath) => {
			writeFileSync(tmpPath, content, "utf8");
		});
		return;
	}
	// Exclusive create: a pre-existing orphan or a concurrent writer's file at this version is **never overwritten**. `link` fails atomically
	// with EEXIST when the target exists, so exactly one writer wins and the caller can tell "created by me" from "someone else's file".
	writeFileSync(tmp, content, "utf8");
	try {
		linkSync(tmp, filePath);
	} finally {
		rmSync(tmp, { force: true });
	}
}

function oneLine(text: string, maxChars: number): string {
	const collapsed = text.replace(/\s+/g, " ").trim();
	return clipText(collapsed, maxChars);
}

/**
 * Format the body of the superior's delivery receipt:
 * - `body.length <= DELIVERABLE_INLINE_MAX_CHARS` (1,000): displays the full rendered deliverable inline with no path pointer.
 * - `body.length > DELIVERABLE_INLINE_MAX_CHARS`: displays a compact summary + explicit version and file path to read on demand.
 */
export function formatDeliverableReceiptBody(input: {
	fields: DeliverableFields;
	body: string;
	version: number;
	displayPath: string;
	inlineMaxChars?: number;
}): { text: string; inline: boolean } {
	const inlineMaxChars = input.inlineMaxChars ?? DELIVERABLE_INLINE_MAX_CHARS;
	const safeFields = normalizeDeliverableFields(input.fields);
	const safeBody = redactCommandSecrets(input.body);
	if (safeBody.length <= inlineMaxChars) {
		return { inline: true, text: safeBody };
	}
	const lines: string[] = [`Summary: ${oneLine(safeFields.summary, RECEIPT_SUMMARY_MAX_CHARS)}`];
	if (safeFields.verification) {
		lines.push(`Verification: ${oneLine(safeFields.verification, RECEIPT_LINE_MAX_CHARS)}`);
	}
	if ((input.version >= 2 || Boolean(safeFields.reworkResponse)) && safeFields.reworkResponse) {
		lines.push(`Rework response: ${oneLine(safeFields.reworkResponse, RECEIPT_LINE_MAX_CHARS)}`);
	}
	lines.push(`Deliverable v${input.version}: ${input.displayPath} (read for full details)`);
	return { inline: false, text: lines.join("\n") };
}
