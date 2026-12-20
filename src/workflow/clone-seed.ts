/**
 * Strict knowledge distillation and seed-session generation for clone hiring (`hire(..., { cloneFrom })`) — fully local, with
 * zero coupling to third-party compaction plugins.
 *
 * Note: `src/rack/rack.ts` value-imports this module directly under Node `--experimental-strip-types`, so no non-`node:*`
 * runtime dependency and no relative `.js` value import may be introduced.
 *
 * Scrubbing red lines:
 * - strip every `role === "user"` message, `thinking` block, all injection blocks (`steward-context` /
 *   `steward-staffing` / `steward-plan` / `steward-receipt` / `steward-handover` / `steward-wait` /
 *   `<system-reminder>` / `bili [ACP]`) as well as non-read-only/management/external tool history (`hire`/`fire`/`dept`/`talk`/
 *   `report`/`bash`/`write`/`edit`/`bili`/`mcp__*` etc.);
 * - extract strictly successful read-only tool results (`read`/`grep`/`find`/`ls`, deduped by target, with old reads superseded
 *   by later writes invalidated) plus the most recent 1–2 refined assistant conclusions of the source session (and, for
 *   chained clones, the existing `steward-clone-seed` and native `compaction` summaries);
 * - when the estimate is ≤ 50k tokens, write straight into the new member's session JSONL; above 50k, first write the 50k
 *   fallback seed with a `steward-clone-pending` marker, which `rack.ts` replaces on first start with a native Pi compaction run
 *   on the new member's own model.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { posix } from "node:path";
import { replaceFileAtomic } from "../project/atomic-file.ts";
import {
	buildExplorerDistillPrompt,
	CONTEXT_RESET_TYPE,
	EXPLORER_RESET_TYPE,
	EXPLORER_SEED_TYPE,
} from "../rack/rack-protocol.ts";
import { clipText, redactCommandSecrets } from "./report.ts";

/** Message type of the inherited-knowledge seed written into a new member's JSONL. */
export const CLONE_SEED_TYPE = "steward-clone-seed";
/** Empty reset marker appended at the end of the original JSONL as a fresh root branch when a role switch has no extracted knowledge to inherit (keeping all old billing entries). */
export const ROLE_RESET_TYPE = "steward-role-reset";
/** Pending-compaction marker attached after the seed when tokens exceed the threshold (`rack.ts` clears it after the first spawn consumes it). */
export const CLONE_PENDING_COMPACT_TYPE = "steward-clone-pending";
/** Default token ceiling for direct in-line inheritance without model compaction (aligned with Pi's `chars / 4` accounting; overridable via config.cloneInlineTokenLimit). */
export const CLONE_INLINE_TOKEN_LIMIT = 50_000;
/** Input token cap for oversized history (such as long bili sessions) before triggering Pi compaction (cut newest-first). */
export const CLONE_SUMMARY_INPUT_TOKEN_CAP = 120_000;

const READ_ONLY_CLONE_TOOLS = new Set(["read", "grep", "find", "ls"]);
const MUTATING_FILE_TOOLS = new Set(["write", "edit"]);
const MAX_RECENT_CONCLUSIONS = 2;
const MAX_CONCLUSION_TOTAL_CHARS = 2_000;
const MAX_PRIOR_SUMMARY_CHARS = 8_000;
const MAX_INHERITED_SEED_CHARS = 32_000;

export interface CloneSeedMeta {
	sourceName: string;
	sourceCodename: string;
	sourceRole: string;
	targetName: string;
	targetCodename: string;
	targetRole: string;
	cloneFocus?: string;
	/** `"clone"` (default, new hire clone) or `"role_switch"` (in-service member switching role). */
	mode?: "clone" | "role_switch";
	/** Effective inline token ceiling used to render the seed; preserved so later compaction output shares the same budget. */
	inlineTokenLimit?: number;
}

/** Return a shallow copy with every string field (notably `cloneFocus`) redacted; never mutate the caller's meta. */
function redactCloneSeedMeta(meta: CloneSeedMeta): CloneSeedMeta {
	const entries = Object.entries(meta).map(([key, value]) => [
		key,
		typeof value === "string" ? redactCommandSecrets(value) : value,
	]);
	return Object.fromEntries(entries) as unknown as CloneSeedMeta;
}

export interface CloneReadRecord {
	key: string;
	tool: string;
	label: string;
	/** Display spelling of the path (repo-relative inside the session base, absolute outside). */
	filePath?: string;
	/** Canonical absolute comparison key; `filePath` and `pairPath` are the same file when these match. */
	pairPath?: string;
	isFullFile?: boolean;
	content: string;
}

export interface ExtractedCloneKnowledge {
	empty: boolean;
	needsCompaction: boolean;
	estimatedTokens: number;
	readCount: number;
	conclusionCount: number;
	mutatedPaths: string[];
	overflowPaths: string[];
	/** When `<= 50k`, the final seed body; when `> 50k`, the safe fallback body cut newest-first down to 50k. */
	seedText: string;
	/** Present only when `needsCompaction === true`, for `rack.ts` to hand to the new member's model for Pi compaction. */
	compactionInputText?: string;
	/** Earlier consulted paths that exceeded `CLONE_SUMMARY_INPUT_TOKEN_CAP` and were not fed to compaction. */
	compactionOverflowPaths: string[];
	/** Effective inline token ceiling used for this extraction, carried into the pending-compaction marker. */
	inlineTokenLimit?: number;
}

export interface PendingCloneCompaction {
	meta: CloneSeedMeta;
	parentSession?: string;
	estimatedTokens: number;
	compactionInputText: string;
	overflowPaths: string[];
	/** True for in-place role-switch distillation: after compaction only append a new root branch, fully preserving historical billing entries without rewriting the file. */
	preserveHistory?: boolean;
}

/** Conservative estimate consistent with Pi's `estimateTokens` (`Math.ceil(chars / 4)`). */
export function estimateTextTokens(text: string): number {
	return text ? Math.ceil(text.length / 4) : 0;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function shortEntryId(): string {
	return randomBytes(4).toString("hex");
}

/**
 * Strip residual Steward injection blocks, `<system-reminder>` and `bili [ACP]` marker lines from the text.
 * The injection header is only recognized at a line start: a body that merely mentions `[STEWARD ACTIVE` inline must survive.
 */
export function scrubInjectedText(raw: string): string {
	let text = raw;
	text = text.replace(/^\[STEWARD ACTIVE[^\]]*\][\s\S]*?\[\/STEWARD ACTIVE\]/gim, "");
	text = text.replace(/^\[STEWARD ACTIVE[^\]]*\][\s\S]*$/gim, "");
	text = text.replace(/<steward-(?:active|context)\b[^>]*>[\s\S]*?<\/steward-(?:active|context)>/gi, "");
	text = text.replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, "");
	text = text.replace(/^(?:📦|🫧|🗄\uFE0F?|✂\uFE0F?)[ \t]?\[ACP\][^\n]*$/gmu, "");
	text = text.replace(/\n{3,}/g, "\n\n").trim();
	return text;
}

/** Read all parseable entries from an on-disk JSONL; missing files and bad lines are tolerated and skipped. */
export function parseSessionJsonlEntries(filePath: string): unknown[] {
	if (!filePath || !existsSync(filePath)) return [];
	let raw: string;
	try {
		raw = readFileSync(filePath, "utf8");
	} catch {
		return [];
	}
	const entries: unknown[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			entries.push(JSON.parse(trimmed));
		} catch {
			// Ignore a trailing half-line or bad line.
		}
	}
	return entries;
}

/**
 * Walk the currently active branch through Pi v2/v3's `id` / `parentId` tree (automatically skipping dead branches switched away
 * via `/tree`); when the branch contains a native Pi `compaction` node, cut from the most recent `compaction`.
 */
export function resolveActiveBranchEntries(entries: readonly unknown[]): unknown[] {
	const nonHeaders = entries.filter((entry) => {
		const rec = asRecord(entry);
		return rec && rec.type !== "session";
	});
	if (nonHeaders.length === 0) return [];

	const byId = new Map<string, Record<string, unknown>>();
	let leaf: Record<string, unknown> | undefined;
	for (const item of nonHeaders) {
		const rec = asRecord(item);
		if (!rec) continue;
		if (typeof rec.id === "string" && rec.id) {
			byId.set(rec.id, rec);
			leaf = rec;
		}
	}

	let branch: unknown[];
	if (leaf && byId.size > 0) {
		const reversed: unknown[] = [];
		const visited = new Set<string>();
		let current: Record<string, unknown> | undefined = leaf;
		while (current) {
			const id = typeof current.id === "string" ? current.id : "";
			if (id) {
				if (visited.has(id)) break;
				visited.add(id);
			}
			reversed.push(current);
			const parentId: string = typeof current.parentId === "string" ? current.parentId : "";
			current = parentId ? byId.get(parentId) : undefined;
		}
		branch = reversed.reverse();
	} else {
		branch = [...nonHeaders];
	}

	let latestCompactionIdx = -1;
	for (let i = branch.length - 1; i >= 0; i -= 1) {
		const rec = asRecord(branch[i]);
		if (rec?.type === "compaction") {
			latestCompactionIdx = i;
			break;
		}
	}
	return latestCompactionIdx >= 0 ? branch.slice(latestCompactionIdx) : branch;
}

function contentToPlainText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		const rec = asRecord(block);
		if (rec?.type === "text" && typeof rec.text === "string") {
			parts.push(rec.text);
		}
	}
	return parts.join("\n");
}

/**
 * Canonicalize an absolute-ish spelling: normalize separators/`.`/`..`/trailing slash and keep the UNC marker `//host/...`
 * (posix.normalize would collapse it to `/host/...`, which would stop an UNC session from pairing with its own relative
 * paths). The same function is applied to the session base and to tool path arguments.
 */
function canonicalizePath(raw: string): string {
	const normalized = posix.normalize(raw.replaceAll("\\", "/"));
	if (normalized.length <= 1) return normalized;
	const trimmed = normalized.replace(/\/+$/, "");
	if (raw.startsWith("//") && trimmed.startsWith("/") && !trimmed.startsWith("//")) return `//${trimmed.slice(1)}`;
	return trimmed;
}

/** Join a relative path onto the base while preserving a UNC base marker across `posix.join`. */
function joinPathWithBase(base: string, relative: string): string {
	const joined = posix.join(base, relative);
	if (base.startsWith("//") && joined.startsWith("/") && !joined.startsWith("//")) return `//${joined.slice(1)}`;
	return joined;
}

/**
 * Base directory of the source session (its JSONL `session` header `cwd`).
 * Members spawned inside an isolated worktree carry that worktree directory as their cwd, so absolute paths under either the
 * repository or its worktree can be rewritten to the same repository-relative spelling.
 * Limitation: a source whose entries carry no `session` cwd header cannot be paired here at all (reads and writes stay
 * unnormalized and an old read may leak into the seed); such paths are left exactly as the source passed them.
 */
function sessionBaseFromCwd(rawCwd: unknown): string | undefined {
	if (typeof rawCwd !== "string" || !rawCwd.trim()) return undefined;
	const normalized = canonicalizePath(rawCwd.trim());
	return normalized;
}

/**
 * Base directory in effect for every record: each `session` header's `cwd` applies from that header onward, so a source that
 * was resumed under a different cwd (/a then /b) resolves each later read/write against its then-current base.
 */
function clonePathBases(rawEntries: readonly unknown[]): Map<Record<string, unknown>, string | undefined> {
	const bases = new Map<Record<string, unknown>, string | undefined>();
	let current: string | undefined;
	for (const item of rawEntries) {
		const rec = asRecord(item);
		if (!rec) continue;
		if (rec.type === "session") current = sessionBaseFromCwd(rec.cwd) ?? current;
		bases.set(rec, current);
	}
	return bases;
}

interface NormalizedToolPath {
	/** Repo-relative when the resolved path is inside the session base, absolute otherwise. */
	display: string;
	/** Canonical absolute comparison key: resolve against the base, normalize separators/`..`/trailing slash, fold drive case. */
	pairKey: string;
}

/** Raw path argument text, used for the human-readable `read <path>` label exactly as the source member passed it. */
function rawPathText(args: Record<string, unknown> | undefined): string {
	if (!args) return "";
	const raw = args.path ?? args.file ?? args.file_path ?? args.filePath ?? args.dir ?? "";
	return typeof raw === "string" ? raw.trim() : "";
}

function canonicalPairKey(collapsed: string, base?: string): string {
	const absolute = collapsed.startsWith("/") || /^[A-Za-z]:\//.test(collapsed);
	const resolved = !absolute && base ? joinPathWithBase(base, collapsed) : collapsed;
	let key = resolved.replace(/\/+$/, "") || "/";
	// Under a POSIX base, `//repo/src/a.ts` names the same file as `/repo/src/a.ts`; strip the doubled slash when it is
	// actually inside the base, so both spellings pair and share one display. Outside-base UNC stays marked `//host/...`.
	if (key.startsWith("//") && base && !base.startsWith("//")) {
		const stripped = key.slice(1);
		const inside = base === "/" ? stripped.startsWith("/") : stripped === base || stripped.startsWith(`${base}/`);
		if (inside) key = stripped;
	}
	// Windows drive-letter prefixes compare case-insensitively; POSIX paths stay case-sensitive.
	return /^[A-Za-z]:/.test(key) ? key.toLowerCase() : key;
}

/** Canonical display for a comparison key: repo-relative inside the base, normalized absolute outside it (same key, same label).
 * A path equal to the base itself falls back to the canonical absolute spelling so the display is never empty (a blank
 * `- ` seed line would say nothing). Windows drive-letter spellings are rendered lowercase because the comparison key folds
 * drive case by convention; POSIX display preserves case.
 */
function displayFromPairKey(pairKey: string, base?: string): string {
	if (!base) return pairKey;
	const caseFold = /^[A-Za-z]:/.test(pairKey) || /^[A-Za-z]:/.test(base);
	const candidate = caseFold ? pairKey.toLowerCase() : pairKey;
	const baseCandidate = caseFold ? base.toLowerCase() : base;
	if (candidate === baseCandidate) return pairKey;
	if (base === "/") {
		const relative = pairKey.startsWith("/") ? pairKey.slice(1) : pairKey;
		return relative || pairKey;
	}
	if (candidate.startsWith(`${baseCandidate}/`)) return pairKey.slice(base.length + 1);
	return pairKey;
}

/**
 * Normalize a tool path argument for pairing. The comparison key is always a canonical absolute path resolved against the
 * source session base, so `../other/x.ts`, `/other/x.ts` and absolute in-base spellings of the same file match on both the
 * read and the write side. The display spelling stays repo-relative inside the base (absolute outside it). Labels are
 * rendered from the raw argument separately, so an in-base absolute read keeps its original `### read /abs/...` text when
 * the seed is inherited by a member with a different cwd/worktree. `bash` is intentionally not a mutating tool here, so
 * writes made through it remain invisible.
 * Only paths under a known `session` cwd base are normalized; entries without any base keep their raw spelling and cannot
 * pair an old read with a later write (see `sessionBaseFromCwd`). UNC bases and paths keep their `//host/...` marker so a
 * UNC session's relative and absolute spellings share one canonical key; under a POSIX base a doubled-slash spelling that
 * is actually inside the base collapses to the single-slash key.
 */
function normalizePathArg(args: Record<string, unknown> | undefined, base?: string): NormalizedToolPath | undefined {
	const raw = rawPathText(args).replaceAll("\\", "/");
	if (!raw) return undefined;
	const collapsed = canonicalizePath(raw);
	const pairKey = canonicalPairKey(collapsed, base);
	return { display: displayFromPairKey(pairKey, base), pairKey };
}

function extractReadDescriptor(
	tool: string,
	rawArgs: unknown,
	base?: string,
): { key: string; label: string; filePath?: string; pairPath?: string; isFullFile?: boolean } {
	const args = asRecord(rawArgs);
	if (tool === "read") {
		const pathInfo = normalizePathArg(args, base);
		const filePath = pathInfo?.display ?? "<unknown>";
		const pairPath = pathInfo?.pairKey ?? "<unknown>";
		const labelPath = rawPathText(args) || "<unknown>";
		const offset = typeof args?.offset === "number" && Number.isFinite(args.offset) ? args.offset : undefined;
		const limit = typeof args?.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined;
		const startLine = typeof args?.startLine === "number" && Number.isFinite(args.startLine) ? args.startLine : offset;
		const endLine = typeof args?.endLine === "number" && Number.isFinite(args.endLine)
			? args.endLine
			: startLine !== undefined && limit !== undefined
				? startLine + limit - 1
				: undefined;
		const range = startLine !== undefined
			? endLine !== undefined
				? ` (L${startLine}-L${endLine})`
				: ` (L${startLine}+)`
			: limit !== undefined
				? ` (1-${limit})`
				: "";
		const isFullFile = startLine === undefined && limit === undefined && endLine === undefined;
		return {
			key: `read:${pairPath}:${startLine ?? ""}:${endLine ?? limit ?? ""}`,
			label: `read ${labelPath}${range}`,
			filePath,
			pairPath,
			isFullFile,
		};
	}
	if (tool === "grep") {
		const pattern = typeof args?.pattern === "string" ? args.pattern : typeof args?.query === "string" ? args.query : "";
		const target = normalizePathArg(args, base)?.display ?? ".";
		const glob = typeof args?.glob === "string" ? args.glob : "";
		return {
			key: `grep:${pattern}:${target}:${glob}`,
			label: `grep ${JSON.stringify(pattern)} in ${target}${glob ? ` (${glob})` : ""}`,
		};
	}
	if (tool === "find") {
		const pattern = typeof args?.pattern === "string" ? args.pattern : "*";
		const target = normalizePathArg(args, base)?.display ?? ".";
		return {
			key: `find:${pattern}:${target}`,
			label: `find ${pattern} in ${target}`,
		};
	}
	const target = normalizePathArg(args, base)?.display ?? ".";
	return {
		key: `ls:${target}`,
		label: `ls ${target}`,
	};
}

function stripExistingSeedHeader(raw: string): string {
	const cleaned = scrubInjectedText(raw);
	const lines = cleaned.split("\n");
	let start = 0;
	while (start < lines.length) {
		const line = lines[start]!.trim();
		if (
			line === "" ||
			line.startsWith("[steward 继承认知快照") ||
			line.startsWith("[steward 角色切换认知快照") ||
			line.startsWith("说明：") ||
			line.startsWith("【独立审查要求】") ||
			line.startsWith("[steward inherited-context snapshot") ||
			line.startsWith("[steward role-switch snapshot") ||
			line.startsWith("Note:") ||
			line.startsWith("[Independent review requirement]") ||
			line.startsWith("Focus:")
		) {
			start += 1;
			continue;
		}
		break;
	}
	return lines.slice(start).join("\n").trim();
}

function buildSeedHeader(meta: CloneSeedMeta, compacted: boolean): string {
	const modeNote = compacted ? "a Pi-compacted inherited-context snapshot" : "strictly filtered read-only research facts and recent conclusions";
	const lines: string[] = [];
	if (meta.mode === "role_switch") {
		lines.push(
			`[steward role-switch snapshot · ${meta.targetCodename}(${meta.targetName}): ${meta.sourceRole} → ${meta.targetRole}]`,
			`Note: The following is ${modeNote} extracted only from the history session before your role switch, provided as reference to avoid re-reading; all old-role conversation, thinking, system-injected blocks and non-read-only/management tool history have been cleared. Work strictly per your new role (${meta.targetRole}) responsibilities and the latest dynamic state block; always trust the actual files in the current workspace.`,
		);
	} else {
		const sourceTag = meta.sourceName === "boss"
			? "boss"
			: `${meta.sourceCodename}(${meta.sourceName}, ${meta.sourceRole})`;
		const targetTag = `${meta.targetCodename}(${meta.targetName}, ${meta.targetRole})`;
		lines.push(
			`[steward inherited-context snapshot · source: ${sourceTag} → new member: ${targetTag}]`,
			`Note: The following is ${modeNote} extracted only from the source session, provided as reference to avoid re-reading; all user messages, thinking, system-injected blocks and non-read-only/management tool history have been removed. You do not inherit the source member's identity, permissions, old tasks or unmerged changes; always trust the actual files in the current workspace.`,
		);
	}
	if (meta.targetRole === "reviewer") {
		lines.push("[Independent review requirement] You are an independent reviewer; never trust any conclusion or judgment of the source member — every change and conclusion must be verified yourself.");
	}
	if (meta.cloneFocus?.trim()) {
		lines.push(`Focus: ${meta.cloneFocus.trim()}`);
	}
	return lines.join("\n");
}

/** Room reserved inside a snapshot budget for the folded-paths notice whenever at least one read is folded. */
const OVERFLOW_NOTICE_RESERVE_CHARS = 200;
/** Longest single path label rendered inside a folded-paths list. */
const MAX_OVERFLOW_PATH_LABEL_CHARS = 180;

/**
 * Render the folded-paths section within a hard `maxChars` ceiling. Lists as many one-line labels as fit, clips
 * oversized labels, and keeps the total count plus an omission line so the reader still knows what was folded.
 */
function renderFoldedPathsSection(overflowLabels: readonly string[], maxChars: number, reason: string): string | undefined {
	const total = overflowLabels.length;
	if (total === 0 || maxChars <= 0) return undefined;
	const heading = `## Earlier paths consulted (${total} ${reason}; read on demand)`;
	const clipped = overflowLabels.map((label) =>
		clipText(String(label).replace(/\s+/g, " ").trim(), MAX_OVERFLOW_PATH_LABEL_CHARS, "…"),
	);
	const full = `${heading}\n${clipped.map((label) => `- ${label}`).join("\n")}`;
	if (full.length <= maxChars) return full;

	const omission = (count: number): string => `- … and ${count} more paths not listed; read on demand`;
	const minimal = `${heading}\n${omission(total)}`;
	if (minimal.length > maxChars) return clipText(minimal, maxChars, "…");

	const lines: string[] = [];
	let used = heading.length;
	for (let i = 0; i < clipped.length; i += 1) {
		const omittedAfter = total - (i + 1);
		const tail = omittedAfter > 0 ? `\n${omission(omittedAfter)}` : "";
		const line = `- ${clipped[i]!}`;
		if (used + 1 + line.length + tail.length > maxChars) break;
		lines.push(line);
		used += 1 + line.length;
	}
	const omitted = total - lines.length;
	if (omitted > 0) lines.push(omission(omitted));
	return [heading, ...lines].join("\n");
}

function renderBoundedSnapshot(
	meta: CloneSeedMeta,
	parts: {
		priorSummary?: string;
		inheritedSeed?: string;
		conclusions: readonly string[];
		mutatedPaths: readonly string[];
		reads: readonly CloneReadRecord[];
	},
	tokenLimit: number,
): { text: string; overflowPaths: string[] } {
	const header = buildSeedHeader(meta, false);
	const prefixSections: string[] = [header];
	if (parts.priorSummary) {
		prefixSections.push(`## Prior summary of the source session\n${parts.priorSummary}`);
	}
	if (parts.inheritedSeed) {
		prefixSections.push(`## Upstream chained inheritance knowledge\n${parts.inheritedSeed}`);
	}
	if (parts.conclusions.length > 0) {
		prefixSections.push(
			`## Recent conclusions of the source member (reference only; not your statement or current task instruction)\n${parts.conclusions.map((c, idx) => `${idx + 1}. ${c}`).join("\n\n")}`,
		);
	}
	if (parts.mutatedPaths.length > 0) {
		prefixSections.push(
			`## Paths the source member modified (old reads are void; trust the current workspace)\n${parts.mutatedPaths.map((p) => `- ${p}`).join("\n")}`,
		);
	}

	const maxChars = Math.max(4_000, tokenLimit * 4);
	let prefixText = prefixSections.join("\n\n");
	if (prefixText.length > Math.floor(maxChars * 0.5)) {
		prefixText = `${prefixText.slice(0, Math.floor(maxChars * 0.5))}\n...(truncated)`;
	}

	// Pick reads that fit the budget newest-first (back to front), so the most recent research keeps its full body.
	const selectReads = (readBudget: number): { kept: CloneReadRecord[]; overflow: string[] } => {
		const kept: CloneReadRecord[] = [];
		const overflow: string[] = [];
		let usedChars = prefixText.length + 128;
		for (let i = parts.reads.length - 1; i >= 0; i -= 1) {
			const item = parts.reads[i]!;
			const block = `### ${item.label}\n${item.content}`;
			if (usedChars + block.length + 2 <= readBudget) {
				kept.push(item);
				usedChars += block.length + 2;
			} else {
				overflow.push(item.label);
			}
		}
		kept.reverse();
		overflow.reverse();
		return { kept, overflow };
	};
	let { kept: keptReads, overflow: overflowLabels } = selectReads(maxChars);
	if (overflowLabels.length > 0) {
		// Leave room inside the same ceiling for the folded-paths notice (count + as many labels as fit).
		({ kept: keptReads, overflow: overflowLabels } = selectReads(Math.max(1, maxChars - OVERFLOW_NOTICE_RESERVE_CHARS)));
	}

	const finalSections: string[] = [prefixText];
	if (keptReads.length > 0) {
		finalSections.push(
			`## Code and search results already read (deduplicated, newest first)\n\n${keptReads.map((item) => `### ${item.label}\n${item.content}`).join("\n\n")}`,
		);
	}
	let text = finalSections.join("\n\n");
	if (overflowLabels.length > 0) {
		const folded = renderFoldedPathsSection(overflowLabels, maxChars - text.length - 2, "folded for budget");
		if (folded) text = `${text}\n\n${folded}`;
	}
	return { text, overflowPaths: overflowLabels };
}

/**
 * Strictly distill read-only research knowledge and recent conclusions from source session entries, returning the seed and
 * compaction decision ready to write into JSONL.
 */
export function extractCloneKnowledge(
	rawEntries: readonly unknown[],
	meta: CloneSeedMeta,
	options?: { inlineTokenLimit?: number; summaryInputTokenCap?: number },
): ExtractedCloneKnowledge {
	const inlineLimit = Math.max(1_000, options?.inlineTokenLimit ?? CLONE_INLINE_TOKEN_LIMIT);
	const summaryCap = Math.max(inlineLimit, options?.summaryInputTokenCap ?? CLONE_SUMMARY_INPUT_TOKEN_CAP);
	const branch = resolveActiveBranchEntries(rawEntries);
	// One canonical path spelling per record's then-current session base, so `/abs/src/a.ts`, `../repo/src/a.ts` and
	// `src/a.ts` all pair on the read and write side even when the source session was resumed under a different cwd.
	const pathBases = clonePathBases(rawEntries);
	const initialBase = pathBases.values().next().value as string | undefined;

	let priorSummary: string | undefined;
	let inheritedSeed: string | undefined;
	const pendingReads = new Map<string, { tool: string; args: unknown; base?: string }>();
	const pendingMutations = new Map<string, NormalizedToolPath>();
	const reads: CloneReadRecord[] = [];
	// Keyed by canonical path so an outside-base `../x.ts` read and an `/x.ts` write are the same file.
	const mutatedPaths = new Map<string, string>();
	const rawConclusions: string[] = [];

	const upsertRead = (record: CloneReadRecord): void => {
		const safeRecord: CloneReadRecord = { ...record, label: redactCommandSecrets(record.label) };
		for (let i = reads.length - 1; i >= 0; i -= 1) {
			const existing = reads[i]!;
			if (existing.key === safeRecord.key) {
				reads.splice(i, 1);
				continue;
			}
			// A whole-file re-read supersedes this file's earlier chunked reads.
			if (safeRecord.tool === "read" && safeRecord.isFullFile && safeRecord.pairPath && existing.tool === "read" && existing.pairPath === safeRecord.pairPath) {
				reads.splice(i, 1);
			}
		}
		if (safeRecord.pairPath) mutatedPaths.delete(safeRecord.pairPath);
		reads.push(safeRecord);
	};

	const invalidateReadsForPath = (pathInfo: NormalizedToolPath): void => {
		if (!pathInfo.pairKey) return;
		for (let i = reads.length - 1; i >= 0; i -= 1) {
			if (reads[i]!.tool === "read" && reads[i]!.pairPath === pathInfo.pairKey) {
				reads.splice(i, 1);
			}
		}
		mutatedPaths.set(pathInfo.pairKey, redactCommandSecrets(pathInfo.display));
	};

	for (const item of branch) {
		const entry = asRecord(item);
		if (!entry) continue;

		if (entry.type === "compaction") {
			const summary = typeof entry.summary === "string" ? redactCommandSecrets(scrubInjectedText(entry.summary)) : "";
			if (summary) priorSummary = summary.slice(0, MAX_PRIOR_SUMMARY_CHARS);
			continue;
		}

		if (entry.type === "custom_message") {
			if (entry.customType === CLONE_SEED_TYPE) {
				const body = redactCommandSecrets(stripExistingSeedHeader(contentToPlainText(entry.content)));
				if (body) inheritedSeed = body.slice(0, MAX_INHERITED_SEED_CHARS);
			}
			continue;
		}

		if (entry.type === "custom") {
			// Ignore all custom runtime entries such as steward-plan and bili-private entries.
			continue;
		}

		const message = entry.type === "message" ? asRecord(entry.message) : entry;
		if (!message) continue;
		const role = message.role;

		if (role === "user") {
			// Strictly strip all user messages and internal `[from ...]` deliveries.
			continue;
		}

		if (role === "custom") {
			if (message.customType === CLONE_SEED_TYPE) {
				const body = redactCommandSecrets(stripExistingSeedHeader(contentToPlainText(message.content)));
				if (body) inheritedSeed = body.slice(0, MAX_INHERITED_SEED_CHARS);
			}
			continue;
		}

		if (role === "assistant") {
			const content = message.content;
			if (typeof content === "string") {
				const clean = scrubInjectedText(content);
				if (clean.length >= 20) rawConclusions.push(redactCommandSecrets(clean));
				continue;
			}
			if (!Array.isArray(content)) continue;
			const textParts: string[] = [];
			for (const rawBlock of content) {
				const block = asRecord(rawBlock);
				if (!block) continue;
				if (block.type === "thinking") continue;
				if (block.type === "text" && typeof block.text === "string") {
					const clean = scrubInjectedText(block.text);
					if (clean) textParts.push(redactCommandSecrets(clean));
					continue;
				}
				if (block.type === "toolCall" || block.type === "tool_use") {
					const toolName = String(block.name ?? "").trim().toLowerCase();
					const callId = typeof block.id === "string" ? block.id : "";
					const args = block.arguments ?? block.input;
					if (!callId) continue;
					if (READ_ONLY_CLONE_TOOLS.has(toolName)) {
						pendingReads.set(callId, { tool: toolName, args, base: pathBases.get(entry) ?? initialBase });
					} else if (MUTATING_FILE_TOOLS.has(toolName)) {
						const path = normalizePathArg(asRecord(args), pathBases.get(entry) ?? initialBase);
						if (path) pendingMutations.set(callId, path);
					}
				}
			}
			const combined = textParts.join("\n").trim();
			if (combined.length >= 20) rawConclusions.push(combined);
			continue;
		}

		if (role === "toolResult") {
			const callId = typeof message.toolCallId === "string" ? message.toolCallId : "";
			const isError = message.isError === true;
			if (!callId) continue;

			const mutatedPath = pendingMutations.get(callId);
			if (mutatedPath !== undefined) {
				pendingMutations.delete(callId);
				if (!isError) invalidateReadsForPath(mutatedPath);
				continue;
			}

			const readCall = pendingReads.get(callId);
			if (!readCall) continue;
			pendingReads.delete(callId);
			if (isError) continue;

			const resultText = redactCommandSecrets(contentToPlainText(message.content).trim());
			if (!resultText) continue;
			const desc = extractReadDescriptor(readCall.tool, readCall.args, readCall.base);
			upsertRead({
				...desc,
				tool: readCall.tool,
				content: resultText,
			});
		}
	}

	// Take the most recent 1–2 refined conclusions, capped in total characters.
	const conclusions: string[] = [];
	let conclusionChars = 0;
	for (let i = rawConclusions.length - 1; i >= 0 && conclusions.length < MAX_RECENT_CONCLUSIONS; i -= 1) {
		const remain = MAX_CONCLUSION_TOTAL_CHARS - conclusionChars;
		if (remain <= 80) break;
		const text = rawConclusions[i]!;
		const clipped = text.length > remain ? `${text.slice(0, remain)}...` : text;
		conclusions.push(clipped);
		conclusionChars += clipped.length;
	}
	conclusions.reverse();

	const mutatedList = [...mutatedPaths.values()];
	if (!priorSummary && !inheritedSeed && conclusions.length === 0 && reads.length === 0 && mutatedList.length === 0) {
		return {
			empty: true,
			needsCompaction: false,
			estimatedTokens: 0,
			readCount: 0,
			conclusionCount: 0,
			mutatedPaths: [],
			overflowPaths: [],
			seedText: "",
			compactionOverflowPaths: [],
			inlineTokenLimit: inlineLimit,
		};
	}

	const snapshotParts = { priorSummary, inheritedSeed, conclusions, mutatedPaths: mutatedList, reads };
	// First compute the real total tokens with no cap, to decide whether the 50k threshold is exceeded.
	const full = renderBoundedSnapshot(meta, snapshotParts, Number.MAX_SAFE_INTEGER / 8);
	const fullText = redactCommandSecrets(full.text);
	const estimatedTokens = estimateTextTokens(fullText);

	if (estimatedTokens <= inlineLimit) {
		return {
			empty: false,
			needsCompaction: false,
			estimatedTokens,
			readCount: reads.length,
			conclusionCount: conclusions.length,
			mutatedPaths: mutatedList,
			overflowPaths: [],
			seedText: fullText,
			compactionOverflowPaths: [],
			inlineTokenLimit: inlineLimit,
		};
	}

	// Above 50k: produce both the 50k fallback seed (immediately usable if compaction fails) and the capped 120k compaction input.
	const fallback = renderBoundedSnapshot(meta, snapshotParts, inlineLimit);
	const compactionInput = renderBoundedSnapshot(meta, snapshotParts, summaryCap);
	return {
		empty: false,
		needsCompaction: true,
		estimatedTokens,
		readCount: reads.length,
		conclusionCount: conclusions.length,
		mutatedPaths: mutatedList,
		overflowPaths: fallback.overflowPaths,
		seedText: redactCommandSecrets(fallback.text),
		compactionInputText: redactCommandSecrets(compactionInput.text),
		compactionOverflowPaths: compactionInput.overflowPaths,
		inlineTokenLimit: inlineLimit,
	};
}

/** Build the final inherited seed body after Pi's native `generateSummary()` compaction. */
export function buildCompactedCloneSeed(
	summary: string,
	meta: CloneSeedMeta,
	overflowPaths: readonly string[] = [],
	options?: { inlineTokenLimit?: number },
): string {
	const cleaned = redactCommandSecrets(scrubInjectedText(summary));
	const baseText = [
		buildSeedHeader(meta, true),
		`## Inherited memory (Pi-compacted)\n${cleaned}`,
	].join("\n\n");
	if (overflowPaths.length === 0) return redactCommandSecrets(baseText);
	const tokenLimit = Math.max(1_000, options?.inlineTokenLimit ?? meta.inlineTokenLimit ?? CLONE_INLINE_TOKEN_LIMIT);
	const maxChars = Math.max(4_000, tokenLimit * 4);
	const safeOverflowPaths = overflowPaths.map((label) => redactCommandSecrets(String(label)));
	const folded = renderFoldedPathsSection(safeOverflowPaths, maxChars - baseText.length - 2, "not fed to compaction");
	return redactCommandSecrets(folded ? `${baseText}\n\n${folded}` : baseText);
}

function atomicWriteLines(filePath: string, lines: readonly string[]): void {
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	replaceFileAtomic(tmp, filePath, (tmpPath) => {
		writeFileSync(tmpPath, `${lines.join("\n")}\n`, "utf8");
	});
}

/** Write the extracted inherited knowledge into a brand-new Pi v3 JSONL session file (zero assistant usage, so cost is never double-counted). */
export function writeCloneSeedSessionFile(
	targetSessionFile: string,
	cwd: string,
	parentSession: string | undefined,
	knowledge: ExtractedCloneKnowledge,
	meta: CloneSeedMeta,
): void {
	if (knowledge.empty || !knowledge.seedText) return;
	const now = new Date().toISOString();
	const header = {
		type: "session",
		version: 3,
		id: randomUUID(),
		timestamp: now,
		cwd,
		...(parentSession ? { parentSession } : {}),
	};
	const seedId = shortEntryId();
	const safeSeedText = redactCommandSecrets(knowledge.seedText);
	const seedEntry = {
		type: "custom_message",
		id: seedId,
		parentId: null,
		timestamp: now,
		customType: CLONE_SEED_TYPE,
		content: safeSeedText,
		display: true,
		details: {
			clonedFrom: meta.sourceName,
			sourceRole: meta.sourceRole,
			targetRole: meta.targetRole,
			readCount: knowledge.readCount,
			conclusionCount: knowledge.conclusionCount,
			estimatedTokens: knowledge.estimatedTokens,
			compacted: false,
		},
	};
	const lines = [JSON.stringify(header), JSON.stringify(seedEntry)];
	if (knowledge.needsCompaction && knowledge.compactionInputText) {
		const pendingEntry = {
			type: "custom",
			id: shortEntryId(),
			parentId: seedId,
			timestamp: now,
			customType: CLONE_PENDING_COMPACT_TYPE,
			data: {
				meta: knowledge.inlineTokenLimit !== undefined
					? { ...redactCloneSeedMeta(meta), inlineTokenLimit: knowledge.inlineTokenLimit }
					: redactCloneSeedMeta(meta),
				...(parentSession ? { parentSession } : {}),
				estimatedTokens: knowledge.estimatedTokens,
				compactionInputText: redactCommandSecrets(knowledge.compactionInputText),
				overflowPaths: knowledge.compactionOverflowPaths.map((label) => redactCommandSecrets(String(label))),
			},
		};
		lines.push(JSON.stringify(pendingEntry));
	}
	atomicWriteLines(targetSessionFile, lines);
}

/**
 * Append role-switch distillation results at the end of an existing session JSONL as a "new root branch (`parentId: null`)"
 * (strictly append-only, never deleting old lines):
 * - the model's active context switches to the new root branch, fully excluding the old role's conversations, thinking,
 *   injection blocks and execution tool history;
 * - historical `usage` / `assistant` entries are 100% kept on the old branch, so `getSessionStats()` and the billing
 *   watermark stay monotonically increasing with no gap.
 */
export function distillRoleSwitchSessionFile(
	sessionFile: string,
	meta: CloneSeedMeta,
	options?: { inlineTokenLimit?: number; summaryInputTokenCap?: number },
): ExtractedCloneKnowledge | undefined {
	if (!sessionFile || !existsSync(sessionFile)) return undefined;
	const raw = readFileSync(sessionFile, "utf8");
	const existingLines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
	const entries = parseSessionJsonlEntries(sessionFile);
	const nonHeaders = entries.filter((entry) => asRecord(entry)?.type !== "session");
	if (nonHeaders.length === 0) return undefined;

	const roleMeta: CloneSeedMeta = { ...meta, mode: "role_switch" };
	const knowledge = extractCloneKnowledge(entries, roleMeta, options);
	const now = new Date().toISOString();
	const appended: string[] = [];

	if (knowledge.empty || !knowledge.seedText) {
		const resetEntry = {
			type: "custom",
			id: shortEntryId(),
			parentId: null,
			timestamp: now,
			customType: ROLE_RESET_TYPE,
			data: {
				fromRole: roleMeta.sourceRole,
				toRole: roleMeta.targetRole,
			},
		};
		appended.push(JSON.stringify(resetEntry));
	} else {
		const seedId = shortEntryId();
		const seedEntry = {
			type: "custom_message",
			id: seedId,
			parentId: null,
			timestamp: now,
			customType: CLONE_SEED_TYPE,
			content: redactCommandSecrets(knowledge.seedText),
			display: true,
			details: {
				roleSwitch: true,
				clonedFrom: roleMeta.sourceName,
				sourceRole: roleMeta.sourceRole,
				targetRole: roleMeta.targetRole,
				readCount: knowledge.readCount,
				conclusionCount: knowledge.conclusionCount,
				estimatedTokens: knowledge.estimatedTokens,
				compacted: false,
			},
		};
		appended.push(JSON.stringify(seedEntry));
		if (knowledge.needsCompaction && knowledge.compactionInputText) {
			const pendingEntry = {
				type: "custom",
				id: shortEntryId(),
				parentId: seedId,
				timestamp: now,
				customType: CLONE_PENDING_COMPACT_TYPE,
				data: {
					meta: knowledge.inlineTokenLimit !== undefined
						? { ...redactCloneSeedMeta(roleMeta), inlineTokenLimit: knowledge.inlineTokenLimit }
						: redactCloneSeedMeta(roleMeta),
					estimatedTokens: knowledge.estimatedTokens,
					compactionInputText: redactCommandSecrets(knowledge.compactionInputText),
					overflowPaths: knowledge.compactionOverflowPaths.map((label) => redactCommandSecrets(String(label))),
					preserveHistory: true,
				},
			};
			appended.push(JSON.stringify(pendingEntry));
		}
	}

	atomicWriteLines(sessionFile, [...existingLines, ...appended]);
	return knowledge;
}

/**
 * Cold/on-disk `contextMode: "fresh"` reset: appends a clean parentless root branch (`parentId: null`)
 * marked with `CONTEXT_RESET_TYPE` at the end of the member's existing session JSONL, dropping all prior
 * conversation history from the active branch while preserving 100% of historical billing/usage entries.
 */
export function resetSessionFileFresh(sessionFile: string, reason?: string): { reset: boolean } {
	if (!sessionFile || !existsSync(sessionFile)) return { reset: false };
	const raw = readFileSync(sessionFile, "utf8");
	const existingLines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
	const entries = parseSessionJsonlEntries(sessionFile);
	const nonHeaders = entries.filter((entry) => asRecord(entry)?.type !== "session");
	if (nonHeaders.length === 0) return { reset: false };
	const activeBranch = resolveActiveBranchEntries(entries);
	const hasConversation = activeBranch.some((entry) => {
		const rec = asRecord(entry);
		return rec?.type === "message" || rec?.type === "custom_message" || rec?.type === "compaction";
	});
	if (!hasConversation) return { reset: false };
	const resetEntry = {
		type: "custom",
		id: shortEntryId(),
		parentId: null,
		timestamp: new Date().toISOString(),
		customType: CONTEXT_RESET_TYPE,
		data: {
			mode: "fresh",
			...(reason ? { reason } : {}),
		},
	};
	atomicWriteLines(sessionFile, [...existingLines, JSON.stringify(resetEntry)]);
	return { reset: true };
}

/**
 * Cold/on-disk `contextMode: "distilled"` reset for non-explorer sessions: extracts verified read-only knowledge
 * and recent conclusions locally (zero extra LLM turns when ≤50k tokens; Pi compaction marker with `preserveHistory`
 * when >50k tokens) onto a new parentless root branch (`parentId: null`) while keeping 100% of billing history.
 */
export function distillSessionFileForContextMode(
	sessionFile: string,
	meta: CloneSeedMeta,
	options?: { inlineTokenLimit?: number; summaryInputTokenCap?: number; reason?: string },
): ExtractedCloneKnowledge | undefined {
	if (!sessionFile || !existsSync(sessionFile)) return undefined;
	const raw = readFileSync(sessionFile, "utf8");
	const existingLines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
	const entries = parseSessionJsonlEntries(sessionFile);
	const nonHeaders = entries.filter((entry) => asRecord(entry)?.type !== "session");
	if (nonHeaders.length === 0) return undefined;
	const activeBranch = resolveActiveBranchEntries(entries);
	const hasConversation = activeBranch.some((entry) => {
		const rec = asRecord(entry);
		return rec?.type === "message" || rec?.type === "custom_message" || rec?.type === "compaction";
	});
	if (!hasConversation) return undefined;

	const distillMeta: CloneSeedMeta = { ...meta, mode: "role_switch" };
	const knowledge = extractCloneKnowledge(entries, distillMeta, options);
	const now = new Date().toISOString();
	const appended: string[] = [];

	if (knowledge.empty || !knowledge.seedText) {
		const resetEntry = {
			type: "custom",
			id: shortEntryId(),
			parentId: null,
			timestamp: now,
			customType: CONTEXT_RESET_TYPE,
			data: {
				mode: "distilled",
				empty: true,
				...(options?.reason ? { reason: options.reason } : {}),
			},
		};
		appended.push(JSON.stringify(resetEntry));
	} else {
		const seedId = shortEntryId();
		const seedEntry = {
			type: "custom_message",
			id: seedId,
			parentId: null,
			timestamp: now,
			customType: CLONE_SEED_TYPE,
			content: redactCommandSecrets(knowledge.seedText),
			display: true,
			details: {
				contextDistill: true,
				mode: "distilled",
				clonedFrom: distillMeta.sourceName,
				sourceRole: distillMeta.sourceRole,
				targetRole: distillMeta.targetRole,
				readCount: knowledge.readCount,
				conclusionCount: knowledge.conclusionCount,
				estimatedTokens: knowledge.estimatedTokens,
				compacted: false,
			},
		};
		appended.push(JSON.stringify(seedEntry));
		if (knowledge.needsCompaction && knowledge.compactionInputText) {
			const pendingEntry = {
				type: "custom",
				id: shortEntryId(),
				parentId: seedId,
				timestamp: now,
				customType: CLONE_PENDING_COMPACT_TYPE,
				data: {
					meta: knowledge.inlineTokenLimit !== undefined
						? { ...redactCloneSeedMeta(distillMeta), inlineTokenLimit: knowledge.inlineTokenLimit }
						: redactCloneSeedMeta(distillMeta),
					estimatedTokens: knowledge.estimatedTokens,
					compactionInputText: redactCommandSecrets(knowledge.compactionInputText),
					overflowPaths: knowledge.compactionOverflowPaths.map((label) => redactCommandSecrets(String(label))),
					preserveHistory: true,
				},
			};
			appended.push(JSON.stringify(pendingEntry));
		}
	}

	atomicWriteLines(sessionFile, [...existingLines, ...appended]);
	return knowledge;
}

/** Read the not-yet-executed threshold-compaction marker of a new clone or role-switch session (valid only before the current active branch has started a real conversation). */
export function readPendingCloneCompaction(sessionFile: string | undefined): PendingCloneCompaction | undefined {
	if (!sessionFile || !existsSync(sessionFile)) return undefined;
	const entries = parseSessionJsonlEntries(sessionFile);
	if (entries.length === 0) return undefined;
	const activeBranch = resolveActiveBranchEntries(entries);
	if (activeBranch.length === 0) return undefined;
	// Check the active branch only: the old branch after a role switch necessarily holds historical messages and does not affect the pending marker on the new root branch.
	for (const raw of activeBranch) {
		const rec = asRecord(raw);
		if (rec?.type === "message") return undefined;
	}
	for (let i = activeBranch.length - 1; i >= 0; i -= 1) {
		const rec = asRecord(activeBranch[i]);
		if (rec?.type !== "custom" || rec.customType !== CLONE_PENDING_COMPACT_TYPE) continue;
		const data = asRecord(rec.data);
		const meta = asRecord(data?.meta);
		const rawCompactionInput = typeof data?.compactionInputText === "string" ? data.compactionInputText : "";
		const compactionInputText = rawCompactionInput ? redactCommandSecrets(rawCompactionInput) : "";
		if (!meta || !compactionInputText) return undefined;
		const restoredMeta: CloneSeedMeta = {
			sourceName: String(meta.sourceName ?? ""),
			sourceCodename: String(meta.sourceCodename ?? ""),
			sourceRole: String(meta.sourceRole ?? ""),
			targetName: String(meta.targetName ?? ""),
			targetCodename: String(meta.targetCodename ?? ""),
			targetRole: String(meta.targetRole ?? ""),
			...(typeof meta.cloneFocus === "string" && meta.cloneFocus ? { cloneFocus: meta.cloneFocus } : {}),
			...(meta.mode === "role_switch" ? { mode: "role_switch" } : {}),
			...(typeof meta.inlineTokenLimit === "number" && Number.isFinite(meta.inlineTokenLimit)
				? { inlineTokenLimit: meta.inlineTokenLimit }
				: {}),
		};
		return {
			meta: redactCloneSeedMeta(restoredMeta),
			...(typeof data?.parentSession === "string" && data.parentSession ? { parentSession: data.parentSession } : {}),
			estimatedTokens: typeof data?.estimatedTokens === "number" ? data.estimatedTokens : estimateTextTokens(compactionInputText),
			compactionInputText,
			overflowPaths: Array.isArray(data?.overflowPaths) ? data.overflowPaths.map(String) : [],
			...(data?.preserveHistory === true ? { preserveHistory: true } : {}),
		};
	}
	return undefined;
}

/**
 * Finish (or gracefully cancel) an oversized clone/role-switch compaction:
 * - ordinary clone (`preserveHistory !== true`): rewrite as a clean 2-line Pi v3 JSONL (removing the pending marker), keeping
 *   the original session UUID and `parentSession`;
 * - role switch (`preserveHistory === true`): append a new parentless (`parentId: null`) final seed root at the end of the
 *   original file, so the active branch skips the pending marker while 100% of historical billing entries are kept.
 */
export function finalizeCloneSeedSessionFile(
	sessionFile: string,
	cwd: string,
	seedText: string | undefined,
	meta: CloneSeedMeta,
	options: { compacted: boolean; estimatedTokens: number; parentSession?: string; preserveHistory?: boolean },
): void {
	const existing = parseSessionJsonlEntries(sessionFile);
	const activeBranch = resolveActiveBranchEntries(existing);
	const oldSeed =
		activeBranch.map(asRecord).find((rec) => rec?.type === "custom_message" && rec.customType === CLONE_SEED_TYPE) ??
		existing.map(asRecord).find((rec) => rec?.type === "custom_message" && rec.customType === CLONE_SEED_TYPE);
	const finalContent = redactCommandSecrets(seedText ?? (oldSeed ? contentToPlainText(oldSeed.content) : ""));
	const now = new Date().toISOString();

	if (options.preserveHistory) {
		const raw = existsSync(sessionFile) ? readFileSync(sessionFile, "utf8") : "";
		const existingLines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
		const seedEntry = {
			type: "custom_message",
			id: shortEntryId(),
			parentId: null,
			timestamp: now,
			customType: CLONE_SEED_TYPE,
			content: finalContent,
			display: true,
			details: {
				roleSwitch: true,
				clonedFrom: meta.sourceName,
				sourceRole: meta.sourceRole,
				targetRole: meta.targetRole,
				estimatedTokens: estimateTextTokens(finalContent),
				sourceEstimatedTokens: options.estimatedTokens,
				compacted: options.compacted,
			},
		};
		atomicWriteLines(sessionFile, [...existingLines, JSON.stringify(seedEntry)]);
		return;
	}

	const oldHeader = existing.map(asRecord).find((rec) => rec?.type === "session");
	const header = {
		type: "session",
		version: 3,
		id: typeof oldHeader?.id === "string" && oldHeader.id ? oldHeader.id : randomUUID(),
		timestamp: typeof oldHeader?.timestamp === "string" ? oldHeader.timestamp : now,
		cwd: typeof oldHeader?.cwd === "string" && oldHeader.cwd ? oldHeader.cwd : cwd,
		...(options.parentSession || typeof oldHeader?.parentSession === "string"
			? { parentSession: options.parentSession ?? String(oldHeader?.parentSession) }
			: {}),
	};
	const seedEntry = {
		type: "custom_message",
		id: typeof oldSeed?.id === "string" && oldSeed.id ? oldSeed.id : shortEntryId(),
		parentId: null,
		timestamp: now,
		customType: CLONE_SEED_TYPE,
		content: finalContent,
		display: true,
		details: {
			clonedFrom: meta.sourceName,
			sourceRole: meta.sourceRole,
			targetRole: meta.targetRole,
			estimatedTokens: estimateTextTokens(finalContent),
			sourceEstimatedTokens: options.estimatedTokens,
			compacted: options.compacted,
		},
	};
	atomicWriteLines(sessionFile, [JSON.stringify(header), JSON.stringify(seedEntry)]);
}

export const EXPLORER_SEED_HEADER =
	"[Project structure map carried across clean explorer sessions — structure only, zero prior verdicts; verify all behavior fresh against live files]";

export function extractExplorerMessageText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const rec = block as { type?: unknown; text?: unknown };
		if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
			parts.push(rec.text.trim());
		}
	}
	return parts.join("\n").trim();
}

export function stripExplorerSeedHeader(text: string): string {
	const trimmed = text.trim();
	if (!trimmed.startsWith(EXPLORER_SEED_HEADER)) return trimmed;
	return trimmed.slice(EXPLORER_SEED_HEADER.length).trim();
}

const EXPLORER_TRUNCATE_SUFFIX = "\n… [truncated]";

/**
 * Clip an explorer structure-map seed to `maxChars`, preferring a clean newline boundary in the latter half of the
 * budget so `path:line` entries and markdown sections are not severed mid-line; falls back to character clipping for
 * single oversized lines.
 */
export function clipExplorerSeed(text: string, maxChars: number): string {
	const trimmed = text.trim();
	if (!trimmed || trimmed.length <= maxChars) return trimmed;
	const budget = maxChars - EXPLORER_TRUNCATE_SUFFIX.length;
	if (budget <= 0) return clipText(trimmed, maxChars, EXPLORER_TRUNCATE_SUFFIX);
	const slice = trimmed.slice(0, budget);
	const lastNewline = slice.lastIndexOf("\n");
	if (lastNewline >= Math.floor(budget * 0.5)) {
		const clean = slice.slice(0, lastNewline).trimEnd();
		if (clean.length > 0) return `${clean}${EXPLORER_TRUNCATE_SUFFIX}`;
	}
	return clipText(trimmed, maxChars, EXPLORER_TRUNCATE_SUFFIX);
}

export interface ExplorerSessionManagerLike {
	buildSessionContext(): { messages: unknown[] };
	resetLeaf(): void;
	appendCustomMessageEntry(customType: string, content: string, display: boolean, details?: Record<string, unknown>): unknown;
	appendCustomEntry(customType: string, data?: Record<string, unknown>): unknown;
}

export interface ExplorerDistillResetInput {
	manager: ExplorerSessionManagerLike;
	getMessages: () => ReadonlyArray<unknown>;
	prompt: (text: string) => Promise<void>;
	abort: () => Promise<void>;
	syncMessages: (messages: unknown[]) => void;
	maxChars: number;
	timeoutMs: number;
	isCancelled?: () => boolean;
	onDistillStart?: () => void;
	onDistillEnd?: () => void;
}

export interface ExplorerDistillResetResult {
	ok: boolean;
	chars: number;
	fellBack: boolean;
	skipped?: boolean;
	reason?: string;
}

/**
 * Run one in-cache plain-text distillation turn on an explorer session while the prompt cache is still hot,
 * then reset the live `SessionManager` to a fresh root branch (`parentId: null`) seeded only with the distilled
 * reusable project understanding (<= `maxChars`). Prior branches — including every historical `usage`/`cost`
 * entry — stay intact in the same JSONL file.
 */
export async function runExplorerDistillReset(input: ExplorerDistillResetInput): Promise<ExplorerDistillResetResult> {
	const currentMessages = input.manager.buildSessionContext().messages as Array<Record<string, unknown>>;
	let priorSeed = "";
	let hasExploration = false;
	for (const msg of currentMessages) {
		if (msg.role === "custom" && msg.customType === EXPLORER_SEED_TYPE) {
			const raw = extractExplorerMessageText(msg.content);
			if (raw) priorSeed = redactCommandSecrets(stripExplorerSeedHeader(raw));
			continue;
		}
		if (msg.role === "assistant" || msg.role === "toolResult" || msg.role === "user") {
			hasExploration = true;
		}
	}
	if (!hasExploration) {
		// A model switch to a smaller context window (or an explicit smaller maxChars) shrinks the budget without any
		// new exploration: re-clip the carried seed so the skipped path can never leave an oversized seed in place.
		const clipped = priorSeed ? clipExplorerSeed(priorSeed, input.maxChars) : "";
		if (clipped !== priorSeed) {
			input.manager.resetLeaf();
			if (clipped) {
				input.manager.appendCustomMessageEntry(
					EXPLORER_SEED_TYPE,
					`${EXPLORER_SEED_HEADER}\n\n${clipped}`,
					true,
					{ explorerDistill: true, chars: clipped.length, fellBack: false, clippedFrom: priorSeed.length },
				);
			} else {
				input.manager.appendCustomEntry(EXPLORER_RESET_TYPE, { reason: "seed over budget", fellBack: false });
			}
			input.syncMessages(input.manager.buildSessionContext().messages);
		}
		return { ok: true, chars: clipped.length, fellBack: false, skipped: true };
	}

	let distilled = "";
	let distillError: string | undefined;
	const beforeCount = input.getMessages().length;
	input.onDistillStart?.();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const promptRun = input.prompt(buildExplorerDistillPrompt(input.maxChars));
		const timedOut = await Promise.race([
			promptRun.then(() => false),
			new Promise<boolean>((resolve) => {
				timer = setTimeout(() => resolve(true), input.timeoutMs);
				timer.unref?.();
			}),
		]);
		if (timedOut) {
			distillError = `distillation timed out after ${Math.round(input.timeoutMs / 1000)}s`;
			await input.abort().catch(() => {});
			await promptRun.catch(() => {});
		} else {
			const added = (input.getMessages() as Array<Record<string, unknown>>).slice(beforeCount);
			// Keep only the final assistant answer: earlier assistant messages in the same run are blocked tool-call
			// attempts or preambles, and concatenating them would leak "I cannot call tools" chatter into the seed.
			let finalText = "";
			for (const msg of added) {
				if (msg.role !== "assistant") continue;
				const stopReason = msg.stopReason;
				if (stopReason === "error" || stopReason === "aborted") {
					if (typeof msg.errorMessage === "string" && msg.errorMessage.trim()) {
						distillError = msg.errorMessage.trim();
					}
					continue;
				}
				const text = extractExplorerMessageText(msg.content);
				if (text) finalText = text;
			}
			distilled = redactCommandSecrets(stripExplorerSeedHeader(finalText));
		}
	} catch (error) {
		distillError = (error as Error).message;
	} finally {
		if (timer) clearTimeout(timer);
		input.onDistillEnd?.();
	}

	if (input.isCancelled?.()) {
		return { ok: false, chars: 0, fellBack: true, skipped: true, reason: "session stopped during distillation" };
	}

	const fellBack = !distilled;
	const rawSeed = redactCommandSecrets(distilled || priorSeed);
	const finalSeed = rawSeed ? clipExplorerSeed(rawSeed, input.maxChars) : "";
	const safeDistillError = distillError ? redactCommandSecrets(distillError) : undefined;

	input.manager.resetLeaf();
	if (finalSeed) {
		input.manager.appendCustomMessageEntry(
			EXPLORER_SEED_TYPE,
			`${EXPLORER_SEED_HEADER}\n\n${finalSeed}`,
			true,
			{ explorerDistill: true, chars: finalSeed.length, fellBack },
		);
	} else {
		input.manager.appendCustomEntry(EXPLORER_RESET_TYPE, { reason: safeDistillError ?? "empty", fellBack });
	}
	input.syncMessages(input.manager.buildSessionContext().messages);
	return { ok: true, chars: finalSeed.length, fellBack, ...(safeDistillError ? { reason: safeDistillError } : {}) };
}
