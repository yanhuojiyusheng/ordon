import { createHash, randomBytes } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { replaceFileAtomic } from "../project/atomic-file.ts";
import { normalizeStructuredDeliverableData } from "./output-schema.ts";
import { clipText, readRegularFileDetailedSync, readRegularFileSync, redactCommandSecrets } from "./report.ts";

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

/** Explicit structured verdict accepted by `deliver({ verdict: "pass" | "fail" })` for evaluation/check/review tasks. */
export const DELIVERABLE_VERDICTS = ["pass", "fail"] as const;
export type DeliverableVerdict = (typeof DELIVERABLE_VERDICTS)[number];

/** Normalize a raw verdict value (`"pass"` | `"fail"`), returning `undefined` if omitted or unrecognized. */
export function normalizeDeliverableVerdict(value: unknown): DeliverableVerdict | undefined {
	if (typeof value !== "string") return undefined;
	const lowered = value.trim().toLowerCase();
	if (lowered === "pass" || lowered === "fail") return lowered;
	return undefined;
}

/** Canonical parsed verdict from a linked `reviewOf` deliverable summary. */
export type ReviewVerdictStatus = "accepted" | "changes_required" | "gaps_found" | "reviewed";

/** Leading Markdown/emoji decoration tokens stripped before classifying a verdict line. */
const LEADING_VERDICT_DECORATION_RE =
	/^(?:>\s*|#{1,6}\s*|(?:[-*+•]\s+)|\d+[.)]\s+|[~*_`\[\]]+|[\p{Extended_Pictographic}\uFE0F\u200D\u2713\u2714\u2717\u2718]+\s*)/u;
/** Pure `Summary` / `Verdict` heading or label line that carries no verdict text of its own. */
const VERDICT_LABEL_ONLY_RE = /^(?:summary|verdict)\s*[*_`~]*\s*(?:[:：\-–—]\s*[*_`~]*)?\s*$/i;
/** Optional leading `Verdict:` / `Summary:` label (with Markdown emphasis around it). */
const VERDICT_LABEL_PREFIX_RE = /^(?:verdict|summary)(?:\s*[*_`~]+)?\s*[:：\-–—]\s*(?:[*_`~]+)?\s*/i;
/** Markdown ATX heading line (`#` … `######` followed by whitespace or end of line). */
const MARKDOWN_HEADING_RE = /^#{1,6}(?:\s+|$)/;
/** Pure Markdown thematic break / horizontal rule (`---`, `***`, `___`, optionally spaced). */
const HORIZONTAL_RULE_RE = /^([-*_])(?:[ \t]*\1){2,}$/;
/** Blockquote marker (`>` with optional following whitespace). */
const BLOCKQUOTE_PREFIX_RE = /^>\s*/;
/** Blockquote or list marker stripped before detecting an underlying structural Markdown line. */
const STRUCTURAL_PREFIX_RE = /^(?:>\s*|(?:[-*+•]\s+)|\d+[.)]\s+)/;
/** Closing Markdown emphasis runs that may wrap the verdict phrase. */
const TRAILING_VERDICT_DECORATION_RE = /[*_`~]+\s*$/;

/** Strip leading blockquote/list/heading/emphasis/bracket/emoji decoration from a verdict line. */
function stripVerdictDecorations(value: string): string {
	let line = value.trim();
	for (;;) {
		const match = LEADING_VERDICT_DECORATION_RE.exec(line);
		if (!match || match[0].length === 0) break;
		line = line.slice(match[0].length).trimStart();
	}
	return line;
}

/** Strip leading blockquote markers to expose an underlying structural Markdown line. */
function stripBlockquotePrefixes(value: string): string {
	let line = value.trim();
	while (BLOCKQUOTE_PREFIX_RE.test(line)) line = line.replace(BLOCKQUOTE_PREFIX_RE, "").trimStart();
	return line;
}

/** Strip leading blockquote and list markers to expose an underlying Markdown heading or rule. */
function stripStructuralPrefixes(value: string): string {
	let line = value.trim();
	for (;;) {
		const match = STRUCTURAL_PREFIX_RE.exec(line);
		if (!match || match[0].length === 0) break;
		line = line.slice(match[0].length).trimStart();
	}
	return line;
}

/** Normalize one raw line into the candidate verdict text (empty when the line is only a heading/label/decoration). */
function candidateVerdictText(rawLine: string): string {
	const trimmed = rawLine.trim();
	if (!trimmed) return "";
	let line = stripVerdictDecorations(trimmed);
	if (!line || VERDICT_LABEL_ONLY_RE.test(line)) return "";
	line = stripVerdictDecorations(line.replace(VERDICT_LABEL_PREFIX_RE, ""));
	line = line.replace(TRAILING_VERDICT_DECORATION_RE, "").trim();
	return line;
}

/**
 * Leading failure keyword (`fail` / `failed` / `failing` / `failure` / `failures`) that may be neutralized when the
 * same line reports the failure was resolved. Benign compound suffixes (`fail-free`, `fail-safe`, `failure-mode`,
 * `fail-tolerant`, …) name a quality property or category rather than a failure conclusion and never match here.
 */
const FAILURE_VERDICT_PREFIX_RE =
	/^(?:fail(?:ed|ing|ures?)?(?![A-Za-z0-9])(?![-_\s]*(?:free|safe(?:ty)?|proof|tolerant|tolerance|modes?)\b)|失败)/i;
/** Negated, partial, questioned, or still-failing recovery phrasing that must not count as "already fixed/passing". */
const NEGATED_RECOVERY_RE =
	/\b(?:not|never|isn't|wasn't|hasn't|haven't|didn't|has not|have not|did not)\b[^;,.!?]*(?:fixed|resolved|pass(?:ed|es|ing)?)\b|(?:cannot|can['’]t|unable to|not able to|未能|无法)[^;,.!?]*(?:be\s+)?(?:fixed|resolved|pass(?:ed|es|ing)?)\b|(?:未|尚未|没有|未能)(?:全部|均|都)?(?:修复|解决|通过)|(?:无法|不能)(?:修复|解决|通过)|\b(?:partially|partly|half)[\s_-]+(?:fixed|resolved)\b|部分(?:已)?(?:修复|解决)|(?:fixed|resolved|\ball\s+(?:checks?|tests?)\s+pass(?:ed)?|\bpass(?:ed)?\s+all\s+(?:checks?|tests?)|\bfix(?:es)?\s+(?:is|looks)\s+(?:correct|good|right)|已(?:全部|均|都)?(?:修复|解决|通过)|修复(?:并|且|后)(?:已)?通过)\s*[?？]\s*(?:no|not|nope|false|否|没有|未|不)|\bstill\s+(?:broken|failing|fails?|missing|present|unresolved|unfixed)\b|仍(?:然)?(?:失败|有|存在|需|未|不)/i;
/** Positive recovery phrasing on a failure-leading line (already fixed/resolved/passing). */
const RESOLVED_FAILURE_RE =
	/(?:\b(?:fixed|resolved)\b|\ball\s+(?:checks?|tests?)\s+pass(?:ed)?\b|\bpass(?:ed)?\s+all\s+(?:checks?|tests?)\b|\bnow\s+pass(?:es|ing)\b|\bpass(?:es|ing)\s+now\b|\bfix(?:es)?\s+(?:is|looks)\s+(?:correct|good|right)\b|(?:已|全部已|均已|都已)(?:全部|均|都)?(?:修复|解决|通过)|修复(?:并|且|后)(?:已)?通过)/i;
/** Residual failure nouns that keep a failure-leading line unresolved unless directly fixed/resolved. */
const RESIDUAL_FAILURE_NOUN_RE =
	/\b(?:failing|failed)\s+(?:assertions?|tests?|checks?|cases?)\b(?!\s*(?:all\s+)?(?:(?:was|were|is|are|has\s+been|have\s+been)\s+)?(?:all\s+)?(?:fixed|resolved|pass(?:ed)?|now\s+pass(?:es|ing)|pass(?:es|ing)\s+now)\b)/i;

/** Whether a failure-leading candidate line actually reports that the failure has been fixed or now passes. */
function isResolvedFailureLine(candidate: string): boolean {
	return (
		FAILURE_VERDICT_PREFIX_RE.test(candidate) &&
		!NEGATED_RECOVERY_RE.test(candidate) &&
		!RESIDUAL_FAILURE_NOUN_RE.test(candidate) &&
		RESOLVED_FAILURE_RE.test(candidate)
	);
}

/** Classify a stripped candidate line into a canonical verdict, or `null` when it has no leading verdict keyword. */
function classifyVerdictCandidate(candidate: string): ReviewVerdictStatus | null {
	if (
		!isResolvedFailureLine(candidate) &&
		(FAILURE_VERDICT_PREFIX_RE.test(candidate) ||
			/^(?:changes[\s_-]+(?:required|requested|needed)|needs[\s_-]+(?:changes|updates|work|revision|fix(?:es|ing)?)|requires[\s_-]+(?:changes|fix(?:es|ing)?)|request(?:ed)?[\s_-]+changes|rejected|not[\s_-]+(?:accepted|approved|ready|passing)|must[\s_-]+(?:fix|address|be[\s_-]+(?:fixed|addressed|resolved))|can(?:not|['’]t)[\s_-]+(?:be[\s_-]+)?(?:accept(?:ed)?|approve(?:d)?)|blocked|escalat(?:e|ed|ing))(?![A-Za-z0-9])/i.test(
				candidate,
			) ||
			/^(?:需修改|需要修改|待修改|有修改|需修复|需要修复|待修复|失败|未通过|未达标|不达标|不满足|未满足|存在问题|打回|不通过|拒绝|升级|未批准|未认可|不能接受|无法接受|必须修复|必须修改)/.test(
				candidate,
			))
	) {
		return "changes_required";
	}
	if (
		/^(?:gaps[\s_-]+found|missing[\s_-]+gaps|incomplete)(?![A-Za-z0-9])/i.test(candidate) ||
		/^(?:存在缺口|发现缺口|有缺口)/.test(candidate)
	) {
		return "gaps_found";
	}
	if (
		/^(?:accepted|approved|lgtm|pass(?:ed)?)(?![A-Za-z0-9])/i.test(candidate) ||
		/^(?:审查通过|验收通过|通过)/.test(candidate)
	) {
		return "accepted";
	}
	return null;
}

/**
 * Parse the leading verdict keyword from a reviewer/explorer deliverable `summary` or delivery text.
 * Skips blank lines, horizontal rules, `Summary` / `Verdict` label-only lines, and Markdown headings that do not
 * themselves start with a verdict keyword; tolerates common Markdown/emoji decoration around the verdict.
 * Checks rejection/changes-required before acceptance so phrases like `"Not Accepted"` never misclassify as accepted.
 */
export function parseReviewVerdict(raw: string | undefined): ReviewVerdictStatus {
	if (!raw) return "reviewed";
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const blockquoteStripped = stripBlockquotePrefixes(trimmed);
		const structural = stripStructuralPrefixes(trimmed);
		if (HORIZONTAL_RULE_RE.test(blockquoteStripped) || HORIZONTAL_RULE_RE.test(structural)) continue;
		const candidate = candidateVerdictText(trimmed);
		if (!candidate) continue;
		const verdict = classifyVerdictCandidate(candidate);
		if (MARKDOWN_HEADING_RE.test(structural) && verdict === null) continue;
		return verdict ?? "reviewed";
	}
	return "reviewed";
}

/**
 * Resolve a review/evaluation verdict, giving precedence to explicit structured `deliver({ verdict })`
 * before falling back to leading-keyword parsing on the summary text.
 */
export function resolveReviewVerdict(
	verdictSource: string | undefined,
	explicitVerdict?: DeliverableVerdict,
): ReviewVerdictStatus {
	if (explicitVerdict === "pass") return "accepted";
	if (explicitVerdict === "fail") return "changes_required";
	return parseReviewVerdict(verdictSource);
}

/** Structured verification entry accepted by `deliver({ verification: [...] })`. */
export type DeliverableVerificationResult = "passed" | "failed" | "skipped";

export interface DeliverableVerificationItem {
	name: string;
	result: DeliverableVerificationResult;
	reproducedBeforeFix?: boolean;
	detail?: string;
}

/** Valid identifier for a named addressable deliverable fragment (`wf-xxx#<id>` / `wf-xxx/<node>#<id>`). */
export const DELIVERABLE_ITEM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
/** Maximum addressable fragments allowed in a single deliverable submission. */
export const DELIVERABLE_MAX_ITEMS = 24;

/** Addressable named fragment inside a deliverable (finding, chapter, component, conclusion, result group, etc.). */
export interface DeliverableItemInput {
	id: string;
	title?: string;
	body: string;
}

export interface DeliverableItem {
	id: string;
	title?: string;
	body: string;
}

/** Compact persisted index entry for an addressable deliverable fragment (stored in `DeliverableDecisionBrief`). */
export interface DeliverableItemBrief {
	id: string;
	title?: string;
	summary: string;
}

/** Structured fields accepted by the `deliver` tool across all roles (optional fields may be omitted when not applicable). */
export interface DeliverableFields {
	summary: string;
	/** Optional explicit pass/fail verdict for evaluation/check/review tasks (drives workflow routing). */
	verdict?: DeliverableVerdict;
	rootCause?: string;
	/** Legacy alias for `rootCause` (kept for backward compatibility). */
	problem?: string;
	reworkResponse?: string;
	approach?: string;
	changes?: string;
	verification?: string;
	/** Preserved structured verification items when supplied via array input (carries `reproducedBeforeFix` signal). */
	verificationItems?: DeliverableVerificationItem[];
	risks?: string;
	/** True when caller explicitly passed `risks: []` to confirm no known residual risks. */
	noKnownRisks?: boolean;
	/** Non-blocking follow-ups or out-of-scope P2 items (`remainingIssues`). */
	remainingIssues?: string;
	/** Optional addressable named fragments referenceable individually via `refs` (`wf-xxx#<id>`). */
	items?: DeliverableItem[];
	/** Optional structured JSON object (validated against node `outputSchema` when declared). */
	data?: Record<string, unknown>;
}

/** Raw input accepted by `validateDeliverable` / `normalizeDeliverableFields` (supports both concise strings and structured arrays). */
export interface DeliverableInput {
	summary?: string;
	verdict?: DeliverableVerdict | string;
	rootCause?: string;
	problem?: string;
	reworkResponse?: string;
	approach?: string;
	changes?: string;
	verification?: string | readonly DeliverableVerificationItem[];
	verificationItems?: readonly DeliverableVerificationItem[];
	risks?: string | readonly string[];
	noKnownRisks?: boolean;
	remainingIssues?: string | readonly string[];
	items?: readonly DeliverableItemInput[];
	data?: Record<string, unknown>;
}

/** Compact, conclusion-first decision snapshot persisted on `AssignedTaskRecord` for zero-IO `[ACCEPT]` cards. */
export interface DeliverableDecisionBrief {
	summary: string;
	verdict?: DeliverableVerdict;
	rootCause?: string;
	changes?: string;
	verification?: DeliverableVerificationItem[];
	verificationSummary?: string;
	risks?: string[];
	noKnownRisks?: boolean;
	remainingIssues?: string[];
	/** Compact index of addressable fragments inside this deliverable (for `refs: ["wf-xxx#<id>"]`). */
	items?: DeliverableItemBrief[];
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
	/** Content digest of the persisted deliverable (`fields` + `body`), embedded in the document so the ledger pointer can be re-verified by reading the file back. */
	digest?: string;
}

export type DeliverableValidationResult =
	| { ok: true; fields: DeliverableFields; body: string; bodyChars: number; inline: boolean }
	| { ok: false; error: string };

function cleanVerificationItems(raw: unknown): DeliverableVerificationItem[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const items: DeliverableVerificationItem[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object") continue;
		const rec = entry as Record<string, unknown>;
		const name = cleanOptionalField(rec.name);
		if (!name) continue;
		const rawResult = typeof rec.result === "string" ? rec.result.trim().toLowerCase() : "";
		const result: DeliverableVerificationResult =
			rawResult === "failed" || rawResult === "fail"
				? "failed"
				: rawResult === "skipped" || rawResult === "skip"
					? "skipped"
					: "passed";
		const reproducedBeforeFix = rec.reproducedBeforeFix === true ? true : rec.reproducedBeforeFix === false ? false : undefined;
		const detail = cleanOptionalField(rec.detail);
		items.push({
			name,
			result,
			...(reproducedBeforeFix !== undefined ? { reproducedBeforeFix } : {}),
			...(detail !== undefined ? { detail } : {}),
		});
	}
	return items.length > 0 ? items : undefined;
}

export function formatVerificationItemLine(item: DeliverableVerificationItem): string {
	const icon = item.result === "passed" ? "✓" : item.result === "failed" ? "✗" : "○";
	const tags: string[] = [item.result];
	if (item.reproducedBeforeFix === true) tags.push("reproduced before fix");
	const detailPart = item.detail ? ` — ${item.detail}` : "";
	return `${icon} ${item.name} (${tags.join(", ")})${detailPart}`;
}

function cleanStringOrBulletList(raw: unknown): { text?: string; explicitEmptyArray: boolean } {
	if (Array.isArray(raw)) {
		const cleaned = raw
			.map((item) => cleanOptionalField(item))
			.filter((item): item is string => item !== undefined);
		if (cleaned.length === 0) return { explicitEmptyArray: true };
		return { text: cleaned.map((line) => `- ${line}`).join("\n"), explicitEmptyArray: false };
	}
	return { text: cleanOptionalField(raw), explicitEmptyArray: false };
}

function cleanDeliverableItemsStrict(
	raw: unknown,
): { ok: true; items?: DeliverableItem[] } | { ok: false; error: string } {
	if (raw === undefined) return { ok: true };
	if (!Array.isArray(raw)) {
		return { ok: false, error: "deliver `items` must be an array of { id, title?, body } entries." };
	}
	if (raw.length > DELIVERABLE_MAX_ITEMS) {
		return {
			ok: false,
			error: `deliver \`items\` has ${raw.length} entries, exceeding the maximum of ${DELIVERABLE_MAX_ITEMS}.`,
		};
	}
	const seen = new Set<string>();
	const items: DeliverableItem[] = [];
	for (let i = 0; i < raw.length; i += 1) {
		const entry = raw[i];
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			return { ok: false, error: `deliver \`items[${i}]\` must be an object with { id, title?, body }.` };
		}
		const rec = entry as Record<string, unknown>;
		const id = typeof rec.id === "string" ? rec.id.trim() : "";
		if (!id || !DELIVERABLE_ITEM_ID_RE.test(id)) {
			return {
				ok: false,
				error: `deliver \`items[${i}].id\` ("${id}") must match ${DELIVERABLE_ITEM_ID_RE.source} (e.g. "finding-a", "chapter-3").`,
			};
		}
		const lower = id.toLowerCase();
		if (seen.has(lower)) {
			return { ok: false, error: `deliver \`items\` contains duplicate fragment id "${id}".` };
		}
		seen.add(lower);
		const body = cleanOptionalField(rec.body);
		if (!body) {
			return { ok: false, error: `deliver \`items[${i}]\` ("${id}") requires a non-empty \`body\`.` };
		}
		const rawTitle = cleanOptionalField(rec.title);
		const title = rawTitle ? oneLine(rawTitle, 120) : undefined;
		items.push({
			id,
			...(title ? { title } : {}),
			body,
		});
	}
	return { ok: true, ...(items.length > 0 ? { items } : {}) };
}

function cleanDeliverableItemsLenient(raw: unknown): DeliverableItem[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const seen = new Set<string>();
	const items: DeliverableItem[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const rec = entry as Record<string, unknown>;
		const id = typeof rec.id === "string" ? rec.id.trim() : "";
		if (!id || !DELIVERABLE_ITEM_ID_RE.test(id)) continue;
		const lower = id.toLowerCase();
		if (seen.has(lower)) continue;
		const body = cleanOptionalField(rec.body);
		if (!body) continue;
		seen.add(lower);
		const rawTitle = cleanOptionalField(rec.title);
		const title = rawTitle ? oneLine(rawTitle, 120) : undefined;
		items.push({ id, ...(title ? { title } : {}), body });
		if (items.length >= DELIVERABLE_MAX_ITEMS) break;
	}
	return items.length > 0 ? items : undefined;
}

function cleanDeliverableItemBriefs(raw: unknown): DeliverableItemBrief[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const seen = new Set<string>();
	const items: DeliverableItemBrief[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const rec = entry as Record<string, unknown>;
		const id = typeof rec.id === "string" ? rec.id.trim() : "";
		if (!id || !DELIVERABLE_ITEM_ID_RE.test(id)) continue;
		const lower = id.toLowerCase();
		if (seen.has(lower)) continue;
		const summary = cleanOptionalField(rec.summary);
		if (!summary) continue;
		seen.add(lower);
		const rawTitle = cleanOptionalField(rec.title);
		const title = rawTitle ? oneLine(rawTitle, 100) : undefined;
		items.push({ id, ...(title ? { title } : {}), summary: oneLine(summary, 140) });
		if (items.length >= DELIVERABLE_MAX_ITEMS) break;
	}
	return items.length > 0 ? items : undefined;
}

function renderDeliverableItemsSection(items: readonly DeliverableItem[] | undefined): string | undefined {
	if (!items || items.length === 0) return undefined;
	return items
		.map((item) => {
			const heading = item.title ? `### [${item.id}] ${item.title}` : `### [${item.id}]`;
			return `${heading}\n\n${item.body.trim()}`;
		})
		.join("\n\n");
}

/** Trim, redact M13 secrets, and drop blank/invisible optional fields from raw deliverable input. */
export function normalizeDeliverableFields(raw: DeliverableInput): DeliverableFields {
	const summary = typeof raw.summary === "string" ? redactCommandSecrets(raw.summary.trim()) : "";
	const verdict = normalizeDeliverableVerdict(raw.verdict);
	const rootCause = cleanOptionalField(raw.rootCause);
	const problem = cleanOptionalField(raw.problem);
	const reworkResponse = cleanOptionalField(raw.reworkResponse);
	const approach = cleanOptionalField(raw.approach);
	const changes = cleanOptionalField(raw.changes);
	const verificationItems = Array.isArray(raw.verification)
		? cleanVerificationItems(raw.verification)
		: cleanVerificationItems(raw.verificationItems);
	const verification = Array.isArray(raw.verification)
		? verificationItems
			? verificationItems.map((item) => `- ${formatVerificationItemLine(item)}`).join("\n")
			: undefined
		: cleanOptionalField(raw.verification);
	const risksNorm = cleanStringOrBulletList(raw.risks);
	const risks = risksNorm.text;
	const noKnownRisks = !risks && (risksNorm.explicitEmptyArray || raw.noKnownRisks === true) ? true : undefined;
	const remainingIssues = cleanStringOrBulletList(raw.remainingIssues).text;
	const items = cleanDeliverableItemsLenient(raw.items);
	const dataRes = normalizeStructuredDeliverableData(raw.data);
	const data = dataRes.ok ? dataRes.data : undefined;
	return {
		summary,
		...(verdict !== undefined ? { verdict } : {}),
		...(rootCause !== undefined ? { rootCause } : {}),
		...(problem !== undefined && problem !== rootCause ? { problem } : {}),
		...(reworkResponse !== undefined ? { reworkResponse } : {}),
		...(approach !== undefined ? { approach } : {}),
		...(changes !== undefined ? { changes } : {}),
		...(verification !== undefined ? { verification } : {}),
		...(verificationItems !== undefined ? { verificationItems } : {}),
		...(risks !== undefined ? { risks } : {}),
		...(noKnownRisks ? { noKnownRisks: true } : {}),
		...(remainingIssues !== undefined ? { remainingIssues } : {}),
		...(items !== undefined ? { items } : {}),
		...(data !== undefined ? { data } : {}),
	};
}

/**
 * Render the structured deliverable body in canonical section order.
 * Omitted or blank optional fields are skipped so deliverables stay compact and never contain empty placeholder headings.
 */
export function renderDeliverableBody(rawFields: DeliverableInput): string {
	const fields = normalizeDeliverableFields(rawFields);
	const sections: Array<[string, string | undefined]> = [
		["Summary", fields.summary],
		["Rework Response", fields.reworkResponse],
		["Root Cause", fields.rootCause],
		["Problem", fields.problem],
		["Approach", fields.approach],
		["Changes", fields.changes],
		["Verification", fields.verification],
		["Risks", fields.risks],
		["Remaining Issues", fields.remainingIssues],
		["Items", renderDeliverableItemsSection(fields.items)],
		["Data", fields.data ? `\`\`\`json\n${JSON.stringify(fields.data, null, 2)}\n\`\`\`` : undefined],
	];
	const parts: string[] = [];
	for (const [heading, content] of sections) {
		if (!content || !hasVisibleContent(content)) continue;
		parts.push(`## ${heading}\n\n${content.trim()}`);
	}
	return parts.join("\n\n");
}

function splitCompactBulletLines(raw: string | undefined, maxItems: number, maxLineChars: number): string[] | undefined {
	if (!raw) return undefined;
	const out: string[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const cleaned = line.replace(/^\s*(?:[-*+•]|\d+[.)])\s+/, "").trim();
		if (!hasVisibleContent(cleaned)) continue;
		out.push(oneLine(cleaned, maxLineChars));
		if (out.length >= maxItems) break;
	}
	return out.length > 0 ? out : undefined;
}

/** Extract a bounded, conclusion-first decision brief (omitting process/approach prose) for `[ACCEPT]` cards. */
export function extractDeliverableDecisionBrief(raw: DeliverableInput): DeliverableDecisionBrief | undefined {
	const fields = normalizeDeliverableFields(raw);
	if (!hasVisibleContent(fields.summary)) return undefined;
	const summary = oneLine(fields.summary, 240);
	const rootCauseRaw = fields.rootCause ?? fields.problem;
	const rootCause = rootCauseRaw ? oneLine(rootCauseRaw, 220) : undefined;
	const changes = fields.changes ? oneLine(fields.changes, 220) : undefined;
	const verification = fields.verificationItems?.slice(0, 6).map((item) => ({
		name: oneLine(item.name, 100),
		result: item.result,
		...(item.reproducedBeforeFix !== undefined ? { reproducedBeforeFix: item.reproducedBeforeFix } : {}),
		...(item.detail ? { detail: oneLine(item.detail, 80) } : {}),
	}));
	const verificationSummary = !verification && fields.verification ? oneLine(fields.verification, 180) : undefined;
	const risks = splitCompactBulletLines(fields.risks, 8, 200);
	const noKnownRisks = !risks && fields.noKnownRisks ? true : undefined;
	const remainingIssues = splitCompactBulletLines(fields.remainingIssues, 8, 200);
	const items = fields.items?.map((item) => ({
		id: item.id,
		...(item.title ? { title: oneLine(item.title, 100) } : {}),
		summary: oneLine(item.body, 140),
	}));
	return {
		summary,
		...(fields.verdict ? { verdict: fields.verdict } : {}),
		...(rootCause ? { rootCause } : {}),
		...(changes ? { changes } : {}),
		...(verification?.length ? { verification } : {}),
		...(verificationSummary ? { verificationSummary } : {}),
		...(risks?.length ? { risks } : {}),
		...(noKnownRisks ? { noKnownRisks: true } : {}),
		...(remainingIssues?.length ? { remainingIssues } : {}),
		...(items?.length ? { items } : {}),
	};
}

/** Validate, bound, and M13-redact a stored or caller-supplied `DeliverableDecisionBrief`. */
export function sanitizeDeliverableDecisionBrief(raw: unknown): DeliverableDecisionBrief | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const rec = raw as Partial<DeliverableDecisionBrief>;
	const summary = cleanOptionalField(rec.summary);
	if (!summary) return undefined;
	const verdict = normalizeDeliverableVerdict(rec.verdict);
	const rootCause = cleanOptionalField(rec.rootCause);
	const changes = cleanOptionalField(rec.changes);
	const verification = cleanVerificationItems(rec.verification)?.slice(0, 6);
	const verificationSummary = !verification ? cleanOptionalField(rec.verificationSummary) : undefined;
	const cleanList = (value: unknown): string[] | undefined => {
		if (!Array.isArray(value)) return undefined;
		const items = value
			.map((entry) => cleanOptionalField(entry))
			.filter((entry): entry is string => Boolean(entry))
			.slice(0, 8)
			.map((entry) => oneLine(entry, 200));
		return items.length > 0 ? items : undefined;
	};
	const risks = cleanList(rec.risks);
	const remainingIssues = cleanList(rec.remainingIssues);
	const noKnownRisks = !risks && rec.noKnownRisks === true ? true : undefined;
	const items = cleanDeliverableItemBriefs(rec.items);
	return {
		summary: oneLine(summary, 240),
		...(verdict ? { verdict } : {}),
		...(rootCause ? { rootCause: oneLine(rootCause, 220) } : {}),
		...(changes ? { changes: oneLine(changes, 220) } : {}),
		...(verification?.length ? { verification } : {}),
		...(verificationSummary ? { verificationSummary: oneLine(verificationSummary, 180) } : {}),
		...(risks?.length ? { risks } : {}),
		...(noKnownRisks ? { noKnownRisks: true } : {}),
		...(remainingIssues?.length ? { remainingIssues } : {}),
		...(items?.length ? { items } : {}),
	};
}

/**
 * Validate deliverable fields and body length before persisting or notifying a superior.
 *
 * Rules:
 * - `summary` is always required and must contain visible text.
 * - `reworkResponse` is required on rework submissions (`version >= 2`).
 * - Other fields (`rootCause`/`problem`, `approach`, `changes`, `verification`, `risks`, `remainingIssues`) may be omitted when not applicable.
 * - The rendered body (excluding framework metadata header) must not exceed `DELIVERABLE_MAX_CHARS` (8,000 chars).
 */
export function validateDeliverable(
	raw: DeliverableInput,
	options: { version?: number; requireReworkResponse?: boolean; requireVerdict?: boolean; maxChars?: number; inlineMaxChars?: number } = {},
): DeliverableValidationResult {
	const version = Math.max(1, Math.floor(options.version ?? 1));
	const needsReworkResponse = options.requireReworkResponse ?? version >= 2;
	const needsVerdict = options.requireVerdict === true;
	const maxChars = options.maxChars ?? DELIVERABLE_MAX_CHARS;
	const inlineMaxChars = options.inlineMaxChars ?? DELIVERABLE_INLINE_MAX_CHARS;
	const itemsCheck = cleanDeliverableItemsStrict(raw.items);
	if (!itemsCheck.ok) {
		return itemsCheck;
	}
	const dataCheck = normalizeStructuredDeliverableData(raw.data);
	if (!dataCheck.ok) {
		return { ok: false, error: dataCheck.error };
	}
	const fields = normalizeDeliverableFields(raw);

	if (raw.verdict !== undefined && fields.verdict === undefined) {
		return {
			ok: false,
			error: 'deliver `verdict` must be "pass" or "fail" (omit when not applicable).',
		};
	}
	if (needsVerdict && fields.verdict === undefined) {
		return {
			ok: false,
			error: 'This evaluation/verdict task requires an explicit `verdict` ("pass" or "fail") in deliver to drive workflow routing.',
		};
	}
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
	if (fields.verdict) {
		headerLines.push(`- Verdict: ${fields.verdict}`);
	}
	if (meta.worktreeBranch || meta.worktreePath) {
		const wt =
			meta.worktreeBranch && meta.worktreePath
				? `${meta.worktreeBranch} (${meta.worktreePath})`
				: (meta.worktreeBranch ?? meta.worktreePath);
		headerLines.push(`- Worktree / Branch: ${wt}`);
	}
	headerLines.push(`- Created: ${meta.createdAt ?? new Date().toISOString()}`);
	if (meta.digest) headerLines.push(`- Digest: ${meta.digest}`);
	const safePlan = meta.planMarkdown?.trim() ? redactCommandSecrets(meta.planMarkdown.trim()) : "";
	const planBlock = safePlan ? `\n\n## Plan\n\n${safePlan}` : "";
	const body = renderDeliverableBody(fields);
	return `${headerLines.join("\n")}${planBlock}\n\n${body}\n`;
}

/** Re-read the persisted document of a committed version so a receipt recovered after a crash can carry its real body (redacted, bounded) instead of
 * a bare path pointer: the boss must not have to open a file to learn what was submitted. Secrets are re-redacted on read, and an unreadable file
 * yields `undefined` so the caller can say so honestly rather than pretend the body survived. */
export function readDeliverableDocumentBody(filePath: string, maxChars = 4_000): string | undefined {
	const raw = readRegularFileSync(filePath);
	if (raw === undefined) return undefined;
	const safe = redactCommandSecrets(raw).trim();
	if (!safe) return undefined;
	return safe.length <= maxChars ? safe : `${clipText(safe, maxChars)}\n(full text: the committed deliverable file)`;
}

/**
 * Safely read a persisted deliverable file only when it is a regular non-symlink file whose real path stays
 * strictly inside `membersRoot`. Used by opt-in `get_wf({ include: ["deliverables"] })` on both Host and Rack.
 */
export function readContainedDeliverableBody(
	membersRoot: string,
	filePath: string | undefined,
	maxChars = DELIVERABLE_MAX_CHARS + 1_500,
): string | undefined {
	const cleanPath = filePath?.trim();
	if (!cleanPath || !membersRoot) return undefined;
	try {
		const st = lstatSync(cleanPath);
		if (st.isSymbolicLink() || !st.isFile()) return undefined;
		const resolvedFile = realpathSync.native(cleanPath);
		const resolvedRoot = realpathSync.native(membersRoot);
		if (!resolvedFile.startsWith(`${resolvedRoot}${sep}`)) return undefined;
		return readDeliverableDocumentBody(resolvedFile, maxChars);
	} catch {
		return undefined;
	}
}

const ITEM_HEADING_BRACKET_RE = /^(#{2,4})\s+\[([A-Za-z0-9][A-Za-z0-9._-]{0,47})\](?:\s+(.*))?$/;
const ITEM_HEADING_ANCHOR_RE = /^(#{2,4})\s+(.*?)\s*\{#([A-Za-z0-9][A-Za-z0-9._-]{0,47})\}\s*$/;
const ANY_ATX_HEADING_RE = /^(#{1,6})(?:\s+|$)/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * Extract addressable fragments (`### [<id>] <title>` or `### <title> {#<id>}`) from a Markdown deliverable
 * document while respecting fenced code blocks so headings inside code snippets never break fragment boundaries.
 */
export function extractDeliverableItemsFromMarkdown(markdown: string): DeliverableItem[] {
	const lines = markdown.split(/\r?\n/);
	const out: DeliverableItem[] = [];
	const seen = new Set<string>();
	let fenceChar: string | undefined;
	let fenceLen = 0;

	let active: { id: string; title?: string; level: number; bodyLines: string[] } | undefined;
	const flushActive = (): void => {
		if (!active) return;
		const body = redactCommandSecrets(active.bodyLines.join("\n").trim());
		if (hasVisibleContent(body)) {
			const lower = active.id.toLowerCase();
			if (!seen.has(lower)) {
				seen.add(lower);
				out.push({
					id: active.id,
					...(active.title ? { title: active.title } : {}),
					body,
				});
			}
		}
		active = undefined;
	};

	for (const line of lines) {
		const fenceMatch = FENCE_RE.exec(line);
		if (fenceMatch) {
			const marker = fenceMatch[1]!;
			const ch = marker[0]!;
			if (!fenceChar) {
				fenceChar = ch;
				fenceLen = marker.length;
			} else if (ch === fenceChar && marker.length >= fenceLen && line.trim().length === marker.length) {
				fenceChar = undefined;
				fenceLen = 0;
			}
			if (active) active.bodyLines.push(line);
			continue;
		}

		if (!fenceChar) {
			const bracketMatch = ITEM_HEADING_BRACKET_RE.exec(line);
			const anchorMatch = !bracketMatch ? ITEM_HEADING_ANCHOR_RE.exec(line) : null;
			if (bracketMatch) {
				flushActive();
				const level = bracketMatch[1]!.length;
				const id = bracketMatch[2]!.trim();
				const rawTitle = cleanOptionalField(bracketMatch[3]);
				active = { id, ...(rawTitle ? { title: oneLine(rawTitle, 120) } : {}), level, bodyLines: [] };
				continue;
			}
			if (anchorMatch) {
				flushActive();
				const level = anchorMatch[1]!.length;
				const rawTitle = cleanOptionalField(anchorMatch[2]);
				const id = anchorMatch[3]!.trim();
				active = { id, ...(rawTitle ? { title: oneLine(rawTitle, 120) } : {}), level, bodyLines: [] };
				continue;
			}
			if (active) {
				const anyHeading = ANY_ATX_HEADING_RE.exec(line);
				if (anyHeading && anyHeading[1]!.length <= active.level) {
					flushActive();
					continue;
				}
			}
		}

		if (active) active.bodyLines.push(line);
	}
	flushActive();
	return out;
}

/** Extract one addressable fragment by ID from a Markdown deliverable document. */
export function extractDeliverableItemFromMarkdown(markdown: string, itemId: string): DeliverableItem | undefined {
	const needle = itemId.trim();
	if (!needle) return undefined;
	const items = extractDeliverableItemsFromMarkdown(markdown);
	return items.find((item) => item.id === needle);
}

/**
 * Safely read one addressable fragment from a persisted deliverable file contained within `membersRoot`.
 */
export function readContainedDeliverableItem(
	membersRoot: string,
	filePath: string | undefined,
	itemId: string,
	maxChars = 3_000,
): DeliverableItem | undefined {
	const doc = readContainedDeliverableBody(membersRoot, filePath, DELIVERABLE_MAX_CHARS + 4_000);
	if (!doc) return undefined;
	const found = extractDeliverableItemFromMarkdown(doc, itemId);
	if (!found) return undefined;
	return {
		id: found.id,
		...(found.title ? { title: found.title } : {}),
		body: found.body.length <= maxChars ? found.body : clipText(found.body, maxChars, "\n… [fragment truncated]"),
	};
}

/** List all addressable fragment IDs contained in a persisted deliverable file inside `membersRoot`. */
export function listContainedDeliverableItemIds(membersRoot: string, filePath: string | undefined): string[] {
	const doc = readContainedDeliverableBody(membersRoot, filePath, DELIVERABLE_MAX_CHARS + 4_000);
	if (!doc) return [];
	return extractDeliverableItemsFromMarkdown(doc).map((item) => item.id);
}

/** Escape regex metacharacters in a taskId when matching `<taskId>.v<N>.md`. */
function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** List all existing immutable deliverable versions (`<taskId>.v<N>.md`) in a member's deliverables directory, sorted ascending.
 * Any entry with that name occupies its version (a directory or a dangling symlink squatting on `v1` must still advance the allocation to
 * `v2`, otherwise every retry would pick the same occupied path and fail with EEXIST forever); `isFile` tells which entries can serve as a
 * real previous-deliverable baseline. */
export function listDeliverableVersions(
	deliverablesDir: string,
	taskId: string,
): Array<{ version: number; file: string; isFile: boolean }> {
	if (!existsSync(deliverablesDir)) return [];
	const pattern = new RegExp(`^${escapeRegExp(taskId)}\\.v([1-9]\\d*)\\.md$`);
	const found: Array<{ version: number; file: string; isFile: boolean }> = [];
	try {
		for (const entry of readdirSync(deliverablesDir, { withFileTypes: true })) {
			const match = pattern.exec(entry.name);
			if (!match?.[1]) continue;
			const version = Number(match[1]);
			if (!Number.isSafeInteger(version) || version < 1) continue;
			found.push({ version, file: join(deliverablesDir, entry.name), isFile: entry.isFile() });
		}
	} catch {
		return [];
	}
	found.sort((a, b) => a.version - b.version);
	return found;
}

/**
 * * Content digest of a deliverable (`fields` + `body`, field order normalized), persisted next to the ledger pointer as the **durable**
 * * idempotency key: it survives host restarts and eviction of the in-memory reply cache, and any changed visible field or body yields a new
 * * digest — so a legitimate rework or a deliberate next submission can never be mistaken for an ambiguous retry.
 */
export function deliverableDigest(fields: DeliverableFields, body: string): string {
	const ordered = normalizeDeliverableFields(fields);
	return createHash("sha256").update(JSON.stringify({ fields: ordered, body }), "utf8").digest("hex");
}

/** SHA-256 of the whole persisted document: detects a file rewritten in place, which keeps the embedded digest line intact. */
export function deliverableFileHash(filePath: string): string | undefined {
	const result = readRegularFileDetailedSync(filePath);
	if (!result.ok) return undefined;
	return createHash("sha256").update(result.bytes).digest("hex");
}

/** The content digest embedded in a deliverable document (`- Digest: <hex>`); files written by earlier ordon versions carry none. */
export function deliverableFileDigest(filePath: string): string | undefined {
	const text = readRegularFileSync(filePath);
	if (text === undefined) return undefined;
	const match = /^- Digest: ([0-9a-f]{64})$/m.exec(text);
	return match?.[1];
}

export type DeliverableFileCheck = { ok: true; digest?: string; fileHash?: string } | { ok: false; reason: string };

/**
 * Verify that a versioned deliverable file really is the committed deliverable the ledger points at: a **regular file** (never a directory, never a
 * symbolic link — `lstat`, not `stat`), whose resolved directory is the member's own deliverables directory (a link that escapes it is not a
 * deliverable), named exactly `<taskId>.v<N>.md`. Both the embedded content digest and the SHA-256 of the whole file are returned, so the caller
 * can compare them with the committed ones: a file replaced wholesale keeps the old digest line, and only the file hash exposes the rewrite.
 */
export function verifyDeliverableFile(
	filePath: string,
	options: { membersRoot: string; taskId: string; version: number },
): DeliverableFileCheck {
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(filePath);
	} catch {
		return { ok: false, reason: "is missing" };
	}
	if (stat.isSymbolicLink()) return { ok: false, reason: "is a symbolic link, not a stored deliverable" };
	if (!stat.isFile()) return { ok: false, reason: "is not a regular file" };
	if (basename(filePath) !== `${options.taskId}.v${options.version}.md`) return { ok: false, reason: "does not carry the recorded version name" };
	// Containment is checked against the members root, not against today's `<member>/deliverables`: the recorded path may sit in a directory whose
	// name changed (a renamed codename, a migrated member dir) and still be the committed deliverable; anything resolving outside the members root is not.
	let resolvedFile: string;
	let resolvedRoot: string;
	try {
		resolvedFile = realpathSync.native(filePath);
		resolvedRoot = realpathSync.native(options.membersRoot);
	} catch {
		return { ok: false, reason: "cannot be resolved on disk" };
	}
	if (!resolvedFile.startsWith(`${resolvedRoot}${sep}`)) return { ok: false, reason: "resolves outside the members root" };
	const digest = deliverableFileDigest(filePath);
	const fileHash = deliverableFileHash(filePath);
	return { ok: true, ...(digest ? { digest } : {}), ...(fileHash ? { fileHash } : {}) };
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

/** Format a compact, M13-redacted index list of addressable deliverable items (`#id (Title), #id2`). */
export function formatDeliverableItemsIndex(
	items: readonly Pick<DeliverableItemBrief, "id" | "title">[] | undefined,
	maxShown = 8,
): string | undefined {
	if (!items || items.length === 0) return undefined;
	const cap = Math.max(1, Math.floor(maxShown));
	const sample = items
		.slice(0, cap)
		.map((item) => (item.title ? `#${item.id} (${redactCommandSecrets(item.title)})` : `#${item.id}`))
		.join(", ");
	const extra = items.length > cap ? `, +${items.length - cap} more` : "";
	return `${sample}${extra}`;
}

function oneLine(text: string, maxChars: number): string {
	const collapsed = text.replace(/\s+/g, " ").trim();
	return clipText(collapsed, maxChars);
}

/**
 * Format the body of the superior's delivery receipt:
 * - `body.length <= DELIVERABLE_INLINE_MAX_CHARS` (1,000): displays the full rendered deliverable inline with no path pointer.
 * - `body.length > DELIVERABLE_INLINE_MAX_CHARS`: displays a conclusion-first decision summary (outcome, root cause, verification,
 *   risks/remaining issues, rework response; omits verbose investigation/approach prose) + explicit version and file path.
 */
export function formatDeliverableReceiptBody(input: {
	fields: DeliverableInput;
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
	const rootCause = safeFields.rootCause ?? safeFields.problem;
	if (rootCause) {
		lines.push(`Root cause: ${oneLine(rootCause, RECEIPT_LINE_MAX_CHARS)}`);
	}
	if (safeFields.verificationItems?.length) {
		const reproCount = safeFields.verificationItems.filter((item) => item.reproducedBeforeFix === true).length;
		const summaryItems = safeFields.verificationItems.slice(0, 3).map(formatVerificationItemLine).join("; ");
		const reproTag = reproCount > 0 && !summaryItems.includes("reproduced before fix") ? " (reproduced before fix)" : "";
		lines.push(`Verification: ${oneLine(`${summaryItems}${reproTag}`, RECEIPT_LINE_MAX_CHARS)}`);
	} else if (safeFields.verification) {
		lines.push(`Verification: ${oneLine(safeFields.verification, RECEIPT_LINE_MAX_CHARS)}`);
	}
	if (safeFields.risks) {
		lines.push(`Risks: ${oneLine(safeFields.risks, RECEIPT_LINE_MAX_CHARS)}`);
	} else if (safeFields.noKnownRisks) {
		lines.push("Risks: None known");
	}
	if (safeFields.remainingIssues) {
		lines.push(`Remaining issues: ${oneLine(safeFields.remainingIssues, RECEIPT_LINE_MAX_CHARS)}`);
	}
	if (safeFields.items?.length) {
		const idx = formatDeliverableItemsIndex(safeFields.items, 8);
		if (idx) lines.push(`Items: ${oneLine(idx, RECEIPT_LINE_MAX_CHARS)}`);
	}
	if ((input.version >= 2 || Boolean(safeFields.reworkResponse)) && safeFields.reworkResponse) {
		lines.push(`Rework response: ${oneLine(safeFields.reworkResponse, RECEIPT_LINE_MAX_CHARS)}`);
	}
	lines.push(`Deliverable v${input.version}: ${input.displayPath} (read for full details)`);
	return { inline: false, text: lines.join("\n") };
}
