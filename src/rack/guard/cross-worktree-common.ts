/**
 * Shared path/option helpers and nested-command callback contract for cross-worktree shell guards.
 *
 * Strictly strip-types safe (relative value imports keep the `.ts` suffix; zero heavy dependencies).
 */

import { isAbsolute } from "node:path";
import { isWorktreeOutOfBoundsWritePath, normalizePathSlashes } from "./path-policy.ts";
import {
	CWD_UNKNOWN,
	UNRESOLVED_PATH,
	resolveWordText,
	type InheritedGitConfig,
	type ResolvedOptionTarget,
	type ShellVarContext,
	type ShellWord,
} from "./shell-scan.ts";

export type CrossWorktreeNestedChecker = (
	command: string,
	baseCwd: string,
	repoRoot: string | undefined,
	depth: number,
	ownWorktreesDir: string | undefined,
	inherited?: InheritedGitConfig,
	inheritedEnv?: Map<string, string>,
	initialCwd?: string,
	initialHops?: number,
) => boolean;

export function isForeignRepoPath(
	rawPath: string | undefined,
	currentCwd: string,
	baseCwd: string,
	repoRoot?: string,
	ownWorktreesDir?: string,
): boolean {
	if (!rawPath || rawPath === CWD_UNKNOWN) return false;
	const trimmed = rawPath.trim();
	if (trimmed === UNRESOLVED_PATH) return true;
	if (!trimmed || trimmed === "/dev/null" || /^\/dev\/fd\/\d+$/.test(trimmed)) return false;
	const joined = isAbsolute(trimmed)
		? trimmed
		: `${normalizePathSlashes(currentCwd) || "/"}/${trimmed.replace(/^[\\/]+/, "")}`;
	return isWorktreeOutOfBoundsWritePath(joined, baseCwd, true, repoRoot, ownWorktreesDir);
}

export function hasUnresolvedOptionWord(
	rest: readonly string[],
	raw: readonly ShellWord[] | undefined,
	ctx: ShellVarContext | undefined,
): boolean {
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i]!;
		if (!arg || !arg.startsWith("-") || arg === "-" || arg === "--") continue;
		if (resolveWordText(raw?.[i], arg, ctx) === undefined) return true;
	}
	return false;
}

export function resolveOptionTarget(
	rawWord: ShellWord | undefined,
	fallback: string,
	ctx: ShellVarContext | undefined,
	prefixLength: number,
): ResolvedOptionTarget {
	const resolved = resolveWordText(rawWord, fallback, ctx);
	if (resolved === undefined) return { unresolved: true };
	return { unresolved: false, value: resolved.slice(prefixLength) };
}
