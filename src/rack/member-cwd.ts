/**
 * Member session cwd decoupling: move volatile worktree paths out of the top system prompt and carry them in the trailing `[ORDON ACTIVE]` block instead.
 *
 * Why `<cwd>` and absolute worktree paths must be pulled out of the system prompt:
 * - Pi puts `cwd` and `<project_instructions path=".../AGENTS.md">` near the top of the system prompt (around token 2,048);
 * - when a member switches isolation worktree (`.pi/ordon/worktrees/<taskId>`) between tasks, a change in either path triggers a `role: "system"` patch,
 *   and on providers without mid-convo system message support that patch collapses back into `message[0]`, dropping the whole history cache to ~2,048 tokens at once;
 * - once `cwd` moves into the `[CWD]` section of `[ORDON ACTIVE]` and joins the strictly consistent `scope`:
 *   1) the system prompt stays 100% byte-identical across the main directory and all worktrees, so neither the system prompt nor the conversation prefix cache before the old anchor is ever invalidated;
 *   2) tools (read/write/edit/bash/grep/find/ls/codemode) still bind for real to the current worktree, with zero behavior change;
 *   3) as soon as the working directory changes, `cwd=` in `scope` changes immediately and `LiveContext` re-anchors the trailing status block within the same turn, so members get the new path right away.
 */

import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import type { FreshBlock } from "../extension/retention.ts";

function canonicalPath(target: string): string {
	const abs = resolve(target);
	try {
		return realpathSync.native(abs);
	} catch {
		const suffix: string[] = [];
		let cur = abs;
		for (;;) {
			const parent = dirname(cur);
			if (parent === cur) return abs;
			suffix.unshift(basename(cur));
			cur = parent;
			try {
				return join(realpathSync.native(cur), ...suffix);
			} catch {
				// Keep walking up until an existing ancestor is found.
			}
		}
	}
}

export interface MutableMemberSystemPromptOptions {
	cwd: string;
	contextFiles?: Array<{ path: string; content: string }>;
	skills?: Array<{ filePath?: string }>;
}

/** Turn into a POSIX relative path only when `filePath` lies strictly inside `baseDir`; global paths (such as `~/.pi/...`) are kept as they are. */
export function toRelativeIfInside(filePath: string, baseDir: string): string {
	const rawFile = filePath.trim();
	const rawBase = baseDir.trim();
	if (!rawFile || !rawBase) return filePath;
	const rel = relative(canonicalPath(rawBase), canonicalPath(rawFile));
	if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) return filePath;
	return rel.replace(/\\/g, "/");
}

/** Derive the main project root from the ordon state directory (`.pi/ordon[/teams/<name>]` or `.ordon`). */
export function projectRootFromOrdonRoot(ordonRoot: string | undefined): string | undefined {
	const raw = ordonRoot?.trim();
	if (!raw) return undefined;
	const normalized = resolve(raw).replace(/\\/g, "/");
	const match = /^(.*?)\/(?:\.pi\/ordon|\.ordon)(?:\/|$)/.exec(normalized);
	if (!match) return undefined;
	return match[1] || "/";
}

/** Derive the team name from a ordon state directory (`.pi/ordon/teams/<name>` → `<name>`, flat `.pi/ordon` → `"default"`). */
export function teamNameFromOrdonRoot(ordonRoot: string | undefined): string | undefined {
	const raw = ordonRoot?.trim();
	if (!raw) return undefined;
	const normalized = resolve(raw).replace(/\\/g, "/");
	const teamMatch = /\/(?:\.pi\/ordon|\.ordon)\/teams\/([^/]+)(?:\/|$)/.exec(normalized);
	if (teamMatch?.[1]) return teamMatch[1];
	if (/\/(?:\.pi\/ordon|\.ordon)(?:\/|$)/.test(normalized)) return "default";
	return undefined;
}

/** Derive the main project root from a worktree working directory (`<root>/.pi/ordon/.../{worktrees/<id>,members/<dir>/worktrees/<id>,departments/<deptId>/worktree}`). */
export function inferWorktreeProjectRoot(cwd: string | undefined): string | undefined {
	const raw = cwd?.trim();
	if (!raw) return undefined;
	const normalized = resolve(raw).replace(/\\/g, "/");
	const match =
		/^(.*?)\/(?:\.pi\/ordon|\.ordon)(?:\/teams\/[^/]+)?\/(?:worktrees\/[^/]+|members\/[^/]+\/worktrees\/[^/]+|departments\/[^/]+\/worktree)(?:\/|$)/.exec(
			normalized,
		);
	if (!match) return undefined;
	return match[1] || "/";
}

/**
 * Stabilize paths that vary with the worktree inside the system prompt during `before_agent_start`:
 * - set `options.cwd` to a fixed empty string so `diffSystemPromptSections` never appends a `role: "system"` patch to the `.jsonl` when the directory changes;
 * - if `contextFiles[].path` or `skills[].filePath` sits under the current `cwd`, rewrite it as a relative path;
 *   if an untracked `AGENTS.md` in the main repo makes a worktree hit an ancestor file of the main repo, fall back to the same relative path computed from `projectRoot`,
 *   so path jumps between the main directory (`AGENTS.md`) and the worktree (`/repo/AGENTS.md`) never break the system prompt cache.
 */
export function stabilizeMemberSystemPromptOptions(
	options: MutableMemberSystemPromptOptions | undefined,
	fallbackCwd?: string,
	projectRoot?: string,
): void {
	if (!options) return;
	const baseDir = (fallbackCwd || options.cwd || "").trim();
	const rootDir = (projectRoot || inferWorktreeProjectRoot(baseDir) || "").trim();
	options.cwd = "";
	if (!baseDir && !rootDir) return;
	const normalizePath = (filePath: string): string => {
		if (baseDir) {
			const relToCwd = toRelativeIfInside(filePath, baseDir);
			if (relToCwd !== filePath) return relToCwd;
		}
		if (rootDir) {
			const relToRoot = toRelativeIfInside(filePath, rootDir);
			if (relToRoot !== filePath) return relToRoot;
		}
		return filePath;
	};
	if (Array.isArray(options.contextFiles)) {
		const isWorktree = Boolean(inferWorktreeProjectRoot(baseDir));
		const deduped: Array<{ path: string; content: string }> = [];
		const seenIndex = new Map<string, number>();
		for (const file of options.contextFiles) {
			if (typeof file?.path !== "string") {
				deduped.push(file);
				continue;
			}
			const relToCwd = baseDir ? toRelativeIfInside(file.path, baseDir) : file.path;
			let normalized = relToCwd;
			if (normalized === file.path && rootDir && isWorktree) {
				// Normalize untracked instruction files inherited from main-repo ancestors (e.g. untracked AGENTS.md / AGENTS.override.md)
				// to main-project-relative paths only inside an isolation worktree; plain subdirectory startup must not fold a parent AGENTS.md into a path named after the current subdirectory.
				const relToRoot = toRelativeIfInside(file.path, rootDir);
				if (relToRoot !== file.path) normalized = relToRoot;
			}
			file.path = normalized;
			const existingIdx = seenIndex.get(normalized);
			if (existingIdx !== undefined) {
				// When the same relative path hits both the ancestor main repo and a worktree-local file, let the latter (the closer worktree copy) override the former to avoid duplicates and cache churn.
				deduped[existingIdx] = file;
			} else {
				seenIndex.set(normalized, deduped.length);
				deduped.push(file);
			}
		}
		options.contextFiles.splice(0, options.contextFiles.length, ...deduped);
	}
	if (Array.isArray(options.skills)) {
		for (const skill of options.skills) {
			if (typeof skill?.filePath === "string") {
				skill.filePath = normalizePath(skill.filePath);
			}
		}
	}
}

/**
 * Remove `sections.cwd` from every `role: "system"` message during `context_with_system`,
 * so the system prompt sent to the model no longer contains a `<cwd>` section at all (the caller's original object is not mutated).
 */
export function stripSystemCwdSections<T extends Record<string, unknown>>(messages: T[]): T[] {
	let changed = false;
	const out = messages.map((msg) => {
		if (msg?.role !== "system") return msg;
		const sections = msg.sections;
		if (!sections || typeof sections !== "object" || Array.isArray(sections)) return msg;
		if (!("cwd" in sections)) return msg;
		changed = true;
		const { cwd: _dropped, ...restSections } = sections as Record<string, unknown>;
		return { ...msg, sections: restSections };
	});
	return changed ? out : messages;
}

/** Pi's default first-paragraph persona prefix: replace it with the role-specific persona only when `sections.preamble` is the host's default coding-assistant persona (never overriding an explicit user customPrompt). */
export const DEFAULT_PI_PREAMBLE_PREFIX = "You are a coding assistant running inside pi";

/** Role-specific `<preamble>` identity at Token 0 for each role (removing the top-level conflict between the default "hands-on coding assistant" and management/read-only roles). */
export const ROLE_PREAMBLES: Record<"boss" | "manager" | "worker" | "reviewer" | "explorer", string> = {
	boss: "You are the team boss in ordon, a hierarchical multi-agent harness inside pi. Set goals and boundaries, delegate execution and verification through your direct team, and guard final delivery quality.",
	manager:
		"You are a department manager in ordon, a hierarchical multi-agent harness inside pi. Decompose goals, build and steer your department's team and workspace, and deliver verified outcomes upstream.",
	worker:
		"You are an execution member in ordon, a hierarchical multi-agent harness inside pi. Inspect assigned entry files, make minimal clean changes within task boundaries, verify your work, and deliver verified results upstream.",
	reviewer:
		"You are an independent read-only context-aware evaluator in ordon. Inspect files and artifacts, run read-only verification checks, and deliver evidence-backed verdicts and findings without modifying project files.",
	explorer:
		"You are an independent fresh-eyes read-only investigator and acceptance verifier in ordon. Start from zero prior conclusions, inspect live files, state, and behavior, run targeted read-only probes, and deliver evidence-backed findings without modifying project files.",
};

/**
 * During `context_with_system`, replace the default `sections.preamble` of `role: "system"` messages with the role-specific opening persona:
 * - never touch a user-configured `customPrompt`, and never inject extra keys into mid-position system patches that lack `preamble`;
 * - never mutate the original message objects in place, so output stays 100% byte-identical across turns and the system prompt prefix cache stays stable.
 */
export function overrideSystemPreambleSections<T extends Record<string, unknown>>(
	messages: T[],
	preamble: string | undefined,
): T[] {
	if (!preamble) return messages;
	let changed = false;
	const out = messages.map((msg) => {
		if (msg?.role !== "system") return msg;
		const sections = msg.sections;
		if (!sections || typeof sections !== "object" || Array.isArray(sections)) return msg;
		const current = (sections as Record<string, unknown>).preamble;
		if (typeof current !== "string" || !current.startsWith(DEFAULT_PI_PREAMBLE_PREFIX) || current === preamble) {
			return msg;
		}
		changed = true;
		return { ...msg, sections: { ...(sections as Record<string, unknown>), preamble } };
	});
	return changed ? out : messages;
}

function normalizeDisplayCwd(cwd: string | undefined): string {
	if (!cwd) return "";
	return cwd.replace(/[\r\n]+/g, " ").trim().replace(/\\/g, "/");
}

/**
 * Inject the member session's real current `cwd` into the `[CWD]` section of the trailing `[ORDON ACTIVE]` status block,
 * and fold it into the strictly consistent `scope` — any working-directory change forces the next turn's `LiveContext.apply()` to re-anchor immediately.
 * Only the real top-level `[CWD]` section anchored directly after the header counts: a literal `[CWD]` line inside `[BOARD]` / `[NOTES]` payloads
 * must never short-circuit the real cwd injection. The operation is idempotent and updates the anchored section when the cwd changes.
 * If the current session has no Ordon status block (`fresh === null`), return `null` and do not invent a block.
 */
export function attachMemberCwdBlock(fresh: FreshBlock | null, cwd: string | undefined): FreshBlock | null {
	if (!fresh) return null;
	const normalizedCwd = normalizeDisplayCwd(cwd);
	if (!normalizedCwd) return fresh;
	const nl = fresh.state.indexOf("\n");
	const headerLine = nl >= 0 ? fresh.state.slice(0, nl) : fresh.state;
	const body = nl >= 0 ? fresh.state.slice(nl + 1) : "";
	let state = fresh.state;
	if (body === "[CWD]") {
		state = `${headerLine}\n[CWD]\n${normalizedCwd}`;
	} else if (body.startsWith("[CWD]\n")) {
		const afterHeading = body.slice("[CWD]\n".length);
		const nextNl = afterHeading.indexOf("\n");
		const cwdLine = nextNl >= 0 ? afterHeading.slice(0, nextNl) : afterHeading;
		const remainder = nextNl >= 0 ? afterHeading.slice(nextNl) : "";
		if (/^\[[A-Z][A-Z0-9 _-]*\]$/.test(cwdLine)) {
			// An empty [CWD] heading followed directly by another top-level section: keep that section and fill in the cwd line.
			state = `${headerLine}\n[CWD]\n${normalizedCwd}\n${afterHeading}`;
		} else if (cwdLine !== normalizedCwd) {
			state = `${headerLine}\n[CWD]\n${normalizedCwd}${remainder}`;
		}
	} else {
		const cwdSection = `[CWD]\n${normalizedCwd}`;
		state = body ? `${headerLine}\n${cwdSection}\n${body}` : `${headerLine}\n${cwdSection}`;
	}
	const appendCwd = (value: string): string => (value.endsWith(`|cwd=${normalizedCwd}`) ? value : `${value}|cwd=${normalizedCwd}`);
	return {
		state,
		scope: appendCwd(fresh.scope),
		...(fresh.lazyScope !== undefined ? { lazyScope: fresh.lazyScope } : {}),
		...(fresh.taskScopeBase !== undefined ? { taskScopeBase: appendCwd(fresh.taskScopeBase) } : {}),
		...(fresh.taskScopeEntries !== undefined ? { taskScopeEntries: fresh.taskScopeEntries } : {}),
		...(fresh.notesSig !== undefined ? { notesSig: fresh.notesSig } : {}),
		...(fresh.reanchor ? { reanchor: true } : {}),
	};
}
