import { existsSync, linkSync, lstatSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ProjectBusyError, WORKTREE_LOCK_REGISTRY_FILE } from "../../project/lock.js";
import { DEFAULT_TEAM, listTeamNames, ordonPaths } from "../../project/paths.js";
import { readRegularFileSync } from "../safe-read-file.js";
import { git, splitNul } from "../worktree-git-state.js";
import { candidateRoots, candidateStateDirs, currentBranch, probeRef, probeRepo } from "./git-ops.js";
import {
	acquireWorktreeLock,
	claimIdentity,
	claimIsNonRegular,
	claimVerdict,
	pauseAtTestGate,
	removeHeldLockFile,
	sameClaim,
} from "./locks.js";
import {
	hasCheckoutInState,
	hasCheckoutOrIndexForSlug,
	isClaimArtifactName,
	matchOwnedWorktreePath,
	pathWithinState,
	slug,
	teamBranchSegment,
	worktreeBranch,
	worktreeBranchPrefix,
} from "./paths.js";
import { loadWorktrees } from "./records.js";
import type {
	OrphanBranchPruneOptions,
	OrphanBranchPruneResult,
	WorktreeArtifactPruneResult,
	WorktreeProbeFailure,
} from "./types.js";

/**
 * Safely clean historical `worktree-*.sqlite` files with no matching worktree/index/in-flight task and no lock;
 * `state.sqlite`, `task-history.sqlite`, `session-*.sqlite` and the resident `worktree-locks.sqlite` registry are never touched.
 */
export function pruneStaleWorktreeLocks(
	dir: string,
	options: { activeTaskIds?: ReadonlySet<string>; teamName?: string } = {},
): string[] {
	const teamName = options.teamName ?? DEFAULT_TEAM;
	const roots = candidateRoots(dir);
	const states = candidateStateDirs(dir, teamName);

	const liveSlugs = new Set<string>();
	for (const rec of loadWorktrees(dir, teamName)) liveSlugs.add(slug(rec.taskId));
	if (options.activeTaskIds) {
		for (const taskId of options.activeTaskIds) liveSlugs.add(slug(taskId));
	}
	for (const state of states) {
		for (const sub of ["worktrees", "worktree-index"]) {
			const subDir = join(state, sub);
			if (!existsSync(subDir)) continue;
			for (const entry of readdirSync(subDir)) {
				const stem = sub === "worktree-index" && entry.endsWith(".json") ? entry.slice(0, -5) : entry;
				if (stem) liveSlugs.add(stem);
			}
		}
		const membersDir = join(state, "members");
		if (existsSync(membersDir)) {
			for (const memberEntry of readdirSync(membersDir, { withFileTypes: true })) {
				if (!memberEntry.isDirectory()) continue;
				const wtDir = join(membersDir, memberEntry.name, "worktrees");
				if (!existsSync(wtDir)) continue;
				for (const entry of readdirSync(wtDir)) {
					if (entry) liveSlugs.add(entry);
				}
			}
		}
		const deptsDir = join(state, "departments");
		if (existsSync(deptsDir)) {
			for (const deptEntry of readdirSync(deptsDir, { withFileTypes: true })) {
				if (!deptEntry.isDirectory()) continue;
				if (existsSync(join(deptsDir, deptEntry.name, "worktree"))) liveSlugs.add(deptEntry.name);
			}
		}
	}

	const removed: string[] = [];
	const seenLockDirs = new Set<string>();
	for (const r of roots) {
		const locksDir = ordonPaths(r, teamName).locks;
		if (seenLockDirs.has(locksDir) || !existsSync(locksDir)) continue;
		seenLockDirs.add(locksDir);
		for (const entry of readdirSync(locksDir).sort((a, b) => a.localeCompare(b))) {
			// The resident registry is not a per-task lock: feeding it into acquireWorktreeLock would contend with itself
			// through the same registry file and waste the registry timeout on every prune.
			if (entry === WORKTREE_LOCK_REGISTRY_FILE) continue;
			const match = /^worktree-(?:git-)?(.+)\.sqlite$/.exec(entry);
			if (!match?.[1]) continue;
			const lockSlug = match[1];
			if (liveSlugs.has(lockSlug)) continue;
			const lockPath = join(locksDir, entry);
			let release: (() => void) | undefined;
			try {
				release = acquireWorktreeLock(lockPath, "exclusive");
				if (roots.some((cand) => hasCheckoutOrIndexForSlug(cand, lockSlug, teamName))) {
					release();
					release = undefined;
					continue;
				}
				if (removeHeldLockFile(lockPath, release)) {
					removed.push(entry);
				}
				release = undefined;
			} catch (error) {
				if (!(error instanceof ProjectBusyError)) {
					// A single lock-cleanup exception does not affect other locks or the main cleanup flow.
				}
			} finally {
				release?.();
			}
		}
	}
	return removed;
}

/**
 * Clean up leftover worktree-index files that are corrupt or lost their checkout, plus orphan directories outside a git repo.
 *
 * Every failed Git probe keeps the affected artifact and is returned as a structured `probeFailures` entry: this function never deletes data it could not verify,
 * but it also does not abort here, so the coordinator can decide how to report the failure through its public result.
 */
export function pruneStaleWorktreeArtifactsDetailed(dir: string, teamName: string = DEFAULT_TEAM): WorktreeArtifactPruneResult {
	const repo = probeRepo(dir);
	if (repo.state === "unknown") {
		return {
			removed: 0,
			probeFailures: [
				{
					scope: "repository",
					detail: `cannot verify the Git state of ${dir}; keeping every worktree artifact (${repo.detail})`,
					detailZh: `无法确认 ${dir} 的 Git 状态，已保守保留全部工作树产物（${repo.detail}）`,
				},
			],
		};
	}
	const root = repo.state === "repo" ? repo.root : dir;
	const isGit = repo.state === "repo";
	let pruned = 0;
	const probeFailures: WorktreeProbeFailure[] = [];
	const states = candidateStateDirs(dir, teamName);
	for (const state of states) {
		const indexDir = join(state, "worktree-index");
		if (existsSync(indexDir)) {
			for (const entry of readdirSync(indexDir)) {
				const stem = entry.endsWith(".json") ? entry.slice(0, -5) : entry;
				let recordedCheckout: string | undefined;
				try {
					// Non-blocking read: a FIFO/special placeholder in the index directory is treated as a corrupt entry.
					const text = readRegularFileSync(join(indexDir, entry));
					if (text === undefined) continue;
					const parsed = JSON.parse(text) as { path?: unknown };
					if (typeof parsed.path === "string" && parsed.path.trim() && pathWithinState(state, parsed.path)) {
						recordedCheckout = parsed.path;
					}
				} catch {
					// Corrupt index falls back to filesystem scan by stem.
				}
				if ((recordedCheckout && existsSync(recordedCheckout)) || hasCheckoutInState(state, stem)) continue;
				// The checkout is gone but the temporary branch remains: the index is the only clue between taskId/baseline and the leftover branch, and deleting it turns
				// unmerged commits into orphan branches invisible to list/show/drop (and rebuilding the same name hits the branch again). Only once the branch is really deleted
				// (drop/merge wrap-up) does the next cleanup reclaim the index.
				if (isGit) {
					const refState = probeRef(root, `refs/heads/${worktreeBranch(stem, teamName)}`);
					// A failed query means the branch may still exist: keep the index (it is the only clue to the unmerged commits) and report, never delete it.
					if (refState === "unknown") {
						probeFailures.push({
							scope: "worktree-index",
							subject: stem,
							detail: `cannot verify refs/heads/${worktreeBranch(stem, teamName)}; kept its index because the Git query failed`,
							detailZh: `无法确认 refs/heads/${worktreeBranch(stem, teamName)}，Git 查询失败，已保守保留其索引`,
						});
						continue;
					}
					if (refState === "present") continue;
				}
				try {
					rmSync(join(indexDir, entry), { recursive: true, force: true });
					pruned += 1;
				} catch (error) {
					probeFailures.push({
						scope: "worktree-artifacts",
						subject: stem,
						detail: `cannot remove stale worktree index ${join(indexDir, entry)} (${(error as Error).message})`,
						detailZh: `无法删除陈旧工作树索引 ${join(indexDir, entry)}（${(error as Error).message}）`,
					});
				}
			}
		}
		const pruneWorktreeContainer = (containerDir: string, filterEntry?: (entry: string) => boolean) => {
			if (!existsSync(containerDir)) return;
			for (const entry of readdirSync(containerDir)) {
				if (filterEntry && !filterEntry(entry)) continue;
				const claim = isClaimArtifactName(entry);
				const target = join(containerDir, entry);
				// In a git repo, checkout directories are handled by the worktree registration logic;
				// reclaim placeholder leftovers and stray non-directory files (which loadWorktrees skips)
				// so they cannot deadlock worktreeArtifacts() during --force cleanup.
				if (isGit && !claim) {
					const stat = lstatSync(target, { throwIfNoEntry: false });
					if (!stat || stat.isDirectory()) continue;
					try {
						rmSync(target, { force: true });
						pruned += 1;
					} catch (error) {
						probeFailures.push({
							scope: "worktree-artifacts",
							subject: entry,
							detail: `cannot remove stale worktree artifact ${target} (${(error as Error).message})`,
							detailZh: `无法删除陈旧工作树产物 ${target}（${(error as Error).message}）`,
						});
					}
					continue;
				}
				// Live holders' placeholders are never touched; only stale/gone ones (crash leftovers, PID reuse, an EISDIR created as a directory) are reclaimed.
				// Judging itself may throw (EACCES): one unreadable entry must not abort the whole cleanup round, let alone leave drop --force /
				// the coordinator's wrap-up halfway; skip it and keep reclaiming the rest.
				if (claim) {
					// Judging and reclaiming must each be atomic: between judgement and rm the original holder may have released it and someone may have
					// created a live placeholder with `wx` immediately; a direct `rmSync` would delete the fresh live placeholder (both processes entering `git worktree add`).
					// This reuses claimWorktree's takeover steps: remember the fingerprint of the judged one, rename to an exclusive name,
					// and delete only if what was moved is still it; otherwise put it back atomically with a hard link (EEXIST yields it).
					let judged: { raw: string; ino: number } | null;
					let verdict: "live" | "stale" | "gone";
					try {
						judged = claimIdentity(target);
						verdict = claimVerdict(target);
					} catch {
						continue;
					}
					if (verdict === "live") continue;
					const seized = `${target}.pruned.${process.pid}`;
					// Unit tests use it to widen the "judged to act" window so a third party can rebuild a live placeholder meanwhile (see worktree.mjs).
					// Handshake (same pattern as the claim seize in locks.ts): signal "judged stale, not yet seized", then wait for the parent's confirmation.
					// `PI_ORDON_TEST_PRUNE_DELAY_MS` is the hard upper bound of the pause; without PI_ORDON_TEST_PRUNE_ACK_FILE the old fixed-window behavior is kept.
					// Production paths are unaffected because it only runs when the delay env var is set.
					const delayMs = Number(process.env.PI_ORDON_TEST_PRUNE_DELAY_MS ?? 0);
					if (delayMs > 0) {
						pauseAtTestGate(
							"PI_ORDON_TEST_PRUNE_SIGNAL_FILE",
							"PI_ORDON_TEST_PRUNE_ACK_FILE",
							delayMs,
						);
					}
					try {
						renameSync(target, seized);
					} catch {
						// Someone seized or deleted it first: do not touch, the round is over.
						continue;
					}
					// `judged` can only be null for a non-regular leftover (a directory or a FIFO created at the placeholder name); then claim by the entry itself.
					const stillOurs = judged === null ? claimIsNonRegular(seized) : sameClaim(seized, judged);
					if (!stillOurs) {
						try {
							linkSync(seized, target);
							rmSync(seized, { force: true });
						} catch {
							// A failed put-back leaves only a seized leftover (reclaimed by fingerprint on the next prune), never touching the third party's live placeholder.
						}
						continue;
					}
					try {
						rmSync(seized, { recursive: true, force: true });
						pruned += 1;
					} catch (error) {
						probeFailures.push({
							scope: "worktree-artifacts",
							subject: entry,
							detail: `cannot remove stale worktree claim ${seized} (${(error as Error).message})`,
							detailZh: `无法删除陈旧工作树占位 ${seized}（${(error as Error).message}）`,
						});
					}
					continue;
				}
				try {
					rmSync(target, { recursive: true, force: true });
					pruned += 1;
				} catch (error) {
					probeFailures.push({
						scope: "worktree-artifacts",
						subject: entry,
						detail: `cannot remove stale worktree directory ${target} (${(error as Error).message})`,
						detailZh: `无法删除陈旧工作树目录 ${target}（${(error as Error).message}）`,
					});
				}
			}
		};
		pruneWorktreeContainer(join(state, "worktrees"));
		const membersDir = join(state, "members");
		if (existsSync(membersDir)) {
			for (const memberEntry of readdirSync(membersDir, { withFileTypes: true })) {
				if (!memberEntry.isDirectory()) continue;
				pruneWorktreeContainer(join(membersDir, memberEntry.name, "worktrees"));
			}
		}
		const deptsDir = join(state, "departments");
		if (existsSync(deptsDir)) {
			for (const deptEntry of readdirSync(deptsDir, { withFileTypes: true })) {
				if (!deptEntry.isDirectory()) continue;
				pruneWorktreeContainer(
					join(deptsDir, deptEntry.name),
					(entry) => entry === "worktree" || isClaimArtifactName(entry),
				);
			}
		}
	}
	if (isGit) {
		// Clean only Ordon's own worktree registrations whose directory is missing. A repository-wide `git worktree prune` would also
		// clear registrations of ordinary worktrees the user moved away, and a public prune/clear must never cause that side effect.
		const listed = git(root, ["worktree", "list", "--porcelain", "-z"]);
		if (!listed.ok) {
			probeFailures.push({
				scope: "repository",
				subject: "worktree-list",
				detail: `cannot verify the registered worktrees while pruning stale artifacts (${listed.stderr || "git worktree list failed"})`,
				detailZh: `清理工作树产物时无法确认已注册的工作树（${listed.stderr || "git worktree list 失败"}）`,
			});
		} else {
			for (const entry of listed.stdout.split("\0\0")) {
				const line = entry.split("\0")[0] ?? "";
				if (!line.startsWith("worktree ")) continue;
				const checkout = line.slice("worktree ".length);
				if (existsSync(checkout) || !matchOwnedWorktreePath(states, checkout)) continue;
				git(root, ["worktree", "remove", "--force", checkout]);
			}
		}
	}
	return { removed: pruned, probeFailures };
}

/** Number-only compatibility wrapper; report probe failures through `pruneStaleWorktreeArtifactsDetailed`. */
export function pruneStaleWorktreeArtifacts(dir: string, teamName: string = DEFAULT_TEAM): number {
	return pruneStaleWorktreeArtifactsDetailed(dir, teamName).removed;
}

/** Collect every local branch currently checked out by a registered worktree (main repo included) in this repository, so orphan cleanup never touches an active branch. */
function checkedOutBranches(root: string): { branches: Set<string>; probeFailure?: WorktreeProbeFailure } {
	const out = new Set<string>();
	const head = currentBranch(root);
	if (head) out.add(head);
	const listed = git(root, ["worktree", "list", "--porcelain", "-z"]);
	if (!listed.ok) {
		return {
			branches: out,
			probeFailure: {
				scope: "repository",
				subject: "checked-out-branches",
				detail: `cannot verify which branches are checked out in registered worktrees (${listed.stderr || "git worktree list failed"})`,
				detailZh: `无法确认已注册工作树中检出了哪些分支（${listed.stderr || "git worktree list 失败"}）`,
			},
		};
	}
	if (!listed.stdout) return { branches: out };
	for (const entry of listed.stdout.split("\0\0")) {
		for (const field of entry.split("\0")) {
			if (field.startsWith("branch refs/heads/")) {
				const name = field.slice("branch refs/heads/".length).trim();
				if (name) out.add(name);
			}
		}
	}
	return { branches: out };
}

/**
 * Whether a non-ancestor orphan branch's non-empty net changes were merged into `HEAD` via squash:
 * - Take `base = merge-base(HEAD, branch)`; if `branch^{tree} === base^{tree}` (empty commit or net-zero change) return `false` directly, never a false positive;
 * - Compare the exact raw diff (blob SHAs, modes and paths) of `base..branch` against every non-merge commit diff in `base..HEAD`;
 *   `git cherry` is intentionally avoided because its patch-id comparison ignores whitespace-only differences and would misjudge
 *   branches with different content as squashed. The commit diffs for a base are read in a single `git log --raw -z` call and
 *   cached across branches; any failure, malformed output or output-limit overflow returns `false` (keep the branch).
 */
function isSquashMergedIntoHead(root: string, branch: string, cache: Map<string, Set<string> | undefined>): boolean {
	const baseRes = git(root, ["merge-base", "HEAD", `refs/heads/${branch}`]);
	const base = baseRes.ok ? baseRes.stdout.trim() : "";
	if (!base) return false;
	const treesRes = git(root, ["rev-parse", `refs/heads/${branch}^{tree}`, `${base}^{tree}`]);
	if (!treesRes.ok) return false;
	const trees = treesRes.stdout.split(/\r?\n/).map((line) => line.trim());
	const branchTree = trees[0] ?? "";
	const baseTree = trees[1] ?? "";
	if (!branchTree || !baseTree || branchTree === baseTree) return false;
	const branchDiff = rawDiff(root, base, branchTree);
	if (branchDiff === undefined) return false;
	const headDiffs = headCommitDiffs(root, base, cache);
	if (!headDiffs) return false;
	return headDiffs.has(branchDiff);
}

/** Cache commit raw diffs for `base..HEAD` so a prune pass runs one `git log` per distinct merge-base, never per commit. */
function headCommitDiffs(root: string, base: string, cache: Map<string, Set<string> | undefined>): Set<string> | undefined {
	if (cache.has(base)) return cache.get(base);
	const res = git(root, [
		"log",
		"--raw",
		"--no-renames",
		"--no-abbrev",
		"--no-merges",
		"-z",
		"--format=COMMIT:%H",
		`${base}..HEAD`,
	]);
	const parsed = res.ok ? parseRawLogCommitDiffs(res.stdout) : undefined;
	cache.set(base, parsed);
	return parsed;
}

/**
 * Parse `git log --raw -z --format=COMMIT:%H` output into canonical per-commit diff strings.
 * Uses NUL-separated raw paths (no quoting/escaping), so spaces, quotes, newlines and non-ASCII names compare exactly.
 * Returns `undefined` for malformed or truncated output so callers stay conservative.
 * @internal Exported for squash-detection parser regression tests.
 */
export function parseRawLogCommitDiffs(stdout: string): Set<string> | undefined {
	const tokens = splitNul(stdout);
	const diffs = new Set<string>();
	let entries: string[] | undefined;
	let expectPath = false;
	for (const token of tokens) {
		if (expectPath) {
			if (!entries) return undefined;
			entries.push(token);
			expectPath = false;
			continue;
		}
		if (token.startsWith("COMMIT:")) {
			if (entries && entries.length > 0) diffs.add(entries.join("\0"));
			const sha = token.slice("COMMIT:".length).trim();
			if (!sha) return undefined;
			entries = [];
			continue;
		}
		const rawLine = token.startsWith("\n") ? token.slice(1) : token;
		if (!rawLine.startsWith(":") || !entries) return undefined;
		entries.push(rawLine);
		expectPath = true;
	}
	if (expectPath || !entries) return stdout ? undefined : new Set<string>();
	if (entries.length > 0) diffs.add(entries.join("\0"));
	return diffs;
}

/** Exact raw diff between two tree-ish objects (whitespace, modes and blob contents all matter). */
function rawDiff(root: string, from: string, to: string): string | undefined {
	const res = git(root, ["diff-tree", "-r", "--raw", "--no-renames", "--no-abbrev", "--no-commit-id", "-z", from, to]);
	if (!res.ok) return undefined;
	return canonicalRawDiff(res.stdout);
}

/** Canonicalize NUL-separated `--raw -z` output into alternating raw-line/path tokens; reject malformed or truncated output. */
function canonicalRawDiff(stdout: string): string | undefined {
	const tokens = splitNul(stdout);
	if (tokens.length % 2 !== 0) return undefined;
	const entries: string[] = [];
	for (let i = 0; i < tokens.length; i += 2) {
		const rawLine = (tokens[i] ?? "").replace(/^\n/, "");
		const path = tokens[i + 1] ?? "";
		if (!rawLine.startsWith(":") || !path) return undefined;
		entries.push(rawLine, path);
	}
	return entries.join("\0");
}

/**
 * Scan and clean Ordon orphan temporary branches no longer associated with any active worktree.
 * - Strictly conservative by default: delete only branches that are true ancestors of `HEAD` (`git branch -d`), never unmerged or externally squashed ones;
 * - By default also reclaim merged orphan branches of deregistered named teams whose team directory no longer exists (`includeDeletedTeams: true`);
 * - Only with an explicit `includeSquashed: true` are orphan branches deleted whose non-empty net changes exactly match a squash commit in `HEAD`;
 * - Only with an explicit `force: true` (used solely by `--force` clear/delete team) are all unchecked-out orphan branches under that team force-deleted.
 */
export function pruneOrphanOrdonBranches(
	dir: string,
	activeBranches: ReadonlySet<string>,
	teamName: string = DEFAULT_TEAM,
	options: OrphanBranchPruneOptions = {},
): OrphanBranchPruneResult {
	const empty: OrphanBranchPruneResult = { prunedMerged: [], prunedSquashed: [], prunedForced: [], kept: [], probeFailures: [] };
	const repo = probeRepo(dir);
	if (repo.state === "unknown") {
		return {
			...empty,
			probeFailures: [{
				scope: "repository",
				subject: "temporary-branch-list",
				detail: `cannot verify the Git state of ${dir}; refusing to treat the temporary-branch list as empty (${repo.detail})`,
				detailZh: `无法确认 ${dir} 的 Git 状态，拒绝把临时分支列表当作空结果（${repo.detail}）`,
			}],
		};
	}
	if (repo.state !== "repo") return empty;
	const root = repo.root;
	const checkedOut = checkedOutBranches(root);
	if (checkedOut.probeFailure) return { ...empty, probeFailures: [checkedOut.probeFailure] };
	const protectedBranches = new Set<string>([...activeBranches, ...checkedOut.branches]);
	const currentPrefix = worktreeBranchPrefix(teamName);
	const includeDeletedTeams = options.includeDeletedTeams ?? true;
	let canPruneDeletedTeams = includeDeletedTeams;
	// Map branches to teams through the same encoding used by worktreeBranchPrefix: hashed illegal team names cannot be
	// decoded back to a raw team name, so resolve against the encoded segments of teams that still exist.
	const existingTeamSegments = new Set<string>();
	if (includeDeletedTeams) {
		for (const base of new Set([dir, root])) {
			try {
				for (const name of listTeamNames(base)) {
					if (name === DEFAULT_TEAM) continue;
					existingTeamSegments.add(teamBranchSegment(name));
				}
			} catch {
				// Unreadable team directory: fail closed and keep other teams' branches instead of treating them as deleted.
				canPruneDeletedTeams = false;
			}
		}
	}
	const allTeams = options.allTeams ?? false;
	const includeSquashed = options.includeSquashed ?? false;
	const dryRun = options.dryRun ?? false;
	const force = options.force ?? false;

	const listed = git(root, ["for-each-ref", "--format=%(refname:short)", "refs/heads/ordon/", "refs/heads/ordon-team/"]);
	if (!listed.ok) {
		return {
			...empty,
			probeFailures: [{
				scope: "repository",
				subject: "temporary-branch-list",
				detail: `cannot verify the temporary-branch list (${listed.stderr || "git for-each-ref failed"})`,
				detailZh: `无法确认临时分支列表（${listed.stderr || "git for-each-ref 失败"}）`,
			}],
		};
	}
	if (!listed.stdout) return empty;

	const prunedMerged: string[] = [];
	const prunedSquashed: string[] = [];
	const prunedForced: string[] = [];
	const kept: Array<{ branch: string; squashed: boolean }> = [];
	const squashCache = new Map<string, Set<string> | undefined>();

	for (const line of listed.stdout.split(/\r?\n/)) {
		const branch = line.trim();
		if (!branch || protectedBranches.has(branch)) continue;
		let inScope = false;
		if (allTeams) {
			inScope = branch.startsWith("ordon/") || branch.startsWith("ordon-team/");
		} else if (branch.startsWith(currentPrefix)) {
			inScope = true;
		} else if (canPruneDeletedTeams && branch.startsWith("ordon-team/")) {
			const otherTeam = branch.slice("ordon-team/".length).split("/")[0]?.trim() ?? "";
			if (otherTeam && !existingTeamSegments.has(otherTeam)) {
				inScope = true;
			}
		}
		if (!inScope) continue;

		if (git(root, ["merge-base", "--is-ancestor", `refs/heads/${branch}`, "HEAD"]).ok) {
			if (dryRun) {
				prunedMerged.push(branch);
			} else if (git(root, ["branch", "-d", branch]).ok) {
				prunedMerged.push(branch);
			} else {
				kept.push({ branch, squashed: false });
			}
			continue;
		}

		const squashed = isSquashMergedIntoHead(root, branch, squashCache);
		if (squashed && includeSquashed) {
			if (dryRun) {
				prunedSquashed.push(branch);
			} else if (git(root, ["branch", "-D", branch]).ok) {
				prunedSquashed.push(branch);
			} else {
				kept.push({ branch, squashed: true });
			}
			continue;
		}
		if (force) {
			if (dryRun) {
				prunedForced.push(branch);
			} else if (git(root, ["branch", "-D", branch]).ok) {
				prunedForced.push(branch);
			} else {
				kept.push({ branch, squashed });
			}
			continue;
		}
		kept.push({ branch, squashed });
	}
	return { prunedMerged, prunedSquashed, prunedForced, kept, probeFailures: [] };
}

/** Clean orphan temporary branches merged into current HEAD and no longer associated with any active worktree (compatible with old callers: current team prefix only). */
export function pruneMergedOrphanBranches(
	dir: string,
	activeBranches: ReadonlySet<string>,
	teamName: string = DEFAULT_TEAM,
): string[] {
	return pruneOrphanOrdonBranches(dir, activeBranches, teamName, {
		includeDeletedTeams: false,
		allTeams: false,
		includeSquashed: false,
	}).prunedMerged;
}

/**
 * Clean the orphan temporary branches of a given team (cascaded reclaim by `/ordon team clear` and `/ordon team delete`):
 * - Default non-`--force` mode: reclaim merged branches and those whose net changes were squashed into HEAD, keeping branches with unmerged commits;
 * - `--force` mode: force-delete every unchecked-out temporary branch under that team prefix.
 */
export function pruneTeamOrphanBranches(
	dir: string,
	teamName: string,
	options: { force?: boolean; includeSquashed?: boolean; dryRun?: boolean } = {},
): OrphanBranchPruneResult {
	return pruneOrphanOrdonBranches(dir, new Set(), teamName, {
		includeDeletedTeams: false,
		allTeams: false,
		includeSquashed: options.includeSquashed ?? true,
		force: options.force ?? false,
		dryRun: options.dryRun ?? false,
	});
}
