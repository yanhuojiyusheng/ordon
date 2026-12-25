/**
 * Deterministic SHA-256 content fingerprinting for isolated Git worktrees.
 *
 * Strip-types safe (depends only on `node:*` built-ins and `../project/git-env.ts`) so both
 * host modules (`acceptance-runner.ts`, `graph-engine.ts`, `runtime.ts`) and rack disk readers
 * (`src/rack/member-tasks.ts`) compute the exact same live worktree fingerprint.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { SAFE_HOST_GIT_CONFIG_ARGS, sanitizedGitEnv } from "../project/git-env.ts";
import { markManagedTempDir } from "../project/tmp-owner.ts";
import { verifyLinkedWorktreeGitIntegrity } from "./worktree-git-state.ts";

const GIT_EXEC_TIMEOUT_MS = 10_000;
const FINGERPRINT_HASH_CHUNK_BYTES = 64 * 1024;
const MAX_LOCKFILE_HASH_BYTES = 2 * 1024 * 1024;

const LOCKFILE_CANDIDATES = [
	"package.json",
	"pnpm-lock.yaml",
	"package-lock.json",
	"yarn.lock",
	"bun.lock",
	"bun.lockb",
	"Cargo.lock",
	"go.sum",
	"poetry.lock",
	"uv.lock",
] as const;

const STATE_PATHSPECS = [
	":(exclude).pi/steward",
	":(exclude).pi/steward/**",
	":(exclude).pi/steward-locks",
	":(exclude).pi/steward-locks/**",
	":(exclude).steward",
	":(exclude).steward/**",
];

const WIN32_PATH_RE = /^(?:[A-Za-z]:|\\)/;

/**
 * Whether `candidate` is `root` itself or lies inside `root` (lexical containment check).
 *
 * Uses normalized `path.relative()` semantics instead of `${root}/` string prefix checks, which fail on
 * win32 where `resolve()` emits backslash-separated paths. Win32-shaped paths are detected explicitly so
 * the same helper can be exercised with win32 paths from POSIX test hosts.
 */
export function isPathWithinRoot(root: string, candidate: string): boolean {
	const useWin32 = WIN32_PATH_RE.test(root) || WIN32_PATH_RE.test(candidate) || root.includes("\\") || candidate.includes("\\");
	const rel = useWin32 ? win32.relative(root, candidate) : relative(root, candidate);
	if (rel === "") return true;
	if (useWin32 ? win32.isAbsolute(rel) : isAbsolute(rel)) return false;
	return rel !== ".." && !rel.startsWith(`..${useWin32 ? win32.sep : sep}`);
}

function runGitText(cwd: string, args: string[], maxBuffer = 8 * 1024 * 1024): string | undefined {
	if (!verifyLinkedWorktreeGitIntegrity(cwd).ok) return undefined;
	try {
		return execFileSync("git", [...SAFE_HOST_GIT_CONFIG_ARGS, "-c", "core.quotePath=false", ...args], {
			cwd,
			encoding: "utf8",
			timeout: GIT_EXEC_TIMEOUT_MS,
			maxBuffer,
			stdio: ["ignore", "pipe", "ignore"],
			env: sanitizedGitEnv(),
		});
	} catch {
		return undefined;
	}
}

function splitGitNulPaths(raw: string | undefined): string[] {
	if (!raw) return [];
	return raw.split("\0").filter((entry) => entry.length > 0);
}

function hashFileContentInto(hash: ReturnType<typeof createHash>, absPath: string): void {
	const fd = openSync(absPath, "r");
	try {
		const buffer = Buffer.allocUnsafe(FINGERPRINT_HASH_CHUNK_BYTES);
		while (true) {
			const read = readSync(fd, buffer, 0, buffer.length, null);
			if (read <= 0) break;
			hash.update(read === buffer.length ? buffer : buffer.subarray(0, read));
		}
	} finally {
		closeSync(fd);
	}
}

function hashGitOutputInto(cwd: string, args: string[], hash: ReturnType<typeof createHash>): boolean {
	let tempDir: string | undefined;
	let outFd: number | undefined;
	try {
		tempDir = mkdtempSync(join(tmpdir(), "steward-git-hash-"));
		// Stamp the ownership marker right after creation so a crash/SIGKILL leftover is reclaimable by
		// `sweepStaleTempDirs` once idle; an unmarked same-prefix directory is never swept. Best-effort:
		// a marker failure must not break fingerprinting (the unmarked leftover is kept, never mis-deleted).
		try {
			markManagedTempDir(tempDir);
		} catch {
			// Only automatic reclaim is forfeited.
		}
		const outPath = join(tempDir, "output");
		outFd = openSync(outPath, "w");
		const result = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
			cwd,
			timeout: GIT_EXEC_TIMEOUT_MS,
			stdio: ["ignore", outFd, "ignore"],
			env: sanitizedGitEnv(),
		});
		closeSync(outFd);
		outFd = undefined;
		if (result.error || result.status !== 0 || result.signal) return false;
		hashFileContentInto(hash, outPath);
		return true;
	} catch {
		return false;
	} finally {
		if (outFd !== undefined) {
			try {
				closeSync(outFd);
			} catch {
				// Ignore close failure while unwinding.
			}
		}
		if (tempDir !== undefined) {
			try {
				rmSync(tempDir, { recursive: true, force: true });
			} catch {
				// Ignore temp cleanup failure.
			}
		}
	}
}

const HEX_OID_RE = /^[0-9a-f]{40,64}$/;

export interface CleanWorktreeProbe {
	headSha: string;
	clean: boolean;
}

export interface WorktreeFingerprintOptions {
	/** Pre-probed `HEAD` commit SHA from `probeWorktreeCleanState` (skips redundant `rev-parse HEAD`). */
	headSha?: string;
	/** When `true`, caller already confirmed zero staged/unstaged/untracked changes under `STATE_PATHSPECS`. */
	clean?: boolean;
}

/**
 * Single-subprocess probe (`git status --porcelain=v2 --branch --untracked-files=all -- ...STATE_PATHSPECS`)
 * returning `{ headSha, clean: true }` when HEAD is a valid commit and zero project changes exist,
 * `{ headSha, clean: false }` when dirty, or `undefined` on error / unborn HEAD.
 */
export function probeWorktreeCleanState(worktreePath: string): CleanWorktreeProbe | undefined {
	if (!worktreePath || !existsSync(worktreePath)) return undefined;
	const raw = runGitText(worktreePath, [
		"status",
		"--porcelain=v2",
		"--branch",
		"--untracked-files=all",
		"--",
		...STATE_PATHSPECS,
	]);
	if (raw === undefined) return undefined;
	let headSha: string | undefined;
	let clean = true;
	for (const line of raw.split(/\r?\n/)) {
		if (!line) continue;
		if (line.startsWith("# ")) {
			if (line.startsWith("# branch.oid ")) {
				const oid = line.slice("# branch.oid ".length).trim();
				if (HEX_OID_RE.test(oid)) headSha = oid;
			}
			continue;
		}
		clean = false;
	}
	if (!headSha) return undefined;
	return { headSha, clean };
}

/**
 * Compute a deterministic SHA-256 fingerprint for a worktree binding:
 * 1) HEAD SHA
 * 2) Staged diff (`git diff --cached --full-index`), unstaged diff (`git diff --full-index`), and
 *    `git status --porcelain=v1`
 * 3) Untracked file contents (sorted, symlink-safe, streamed in full)
 * 4) Dependency lockfiles / package manifest present in the worktree
 * 5) Runtime environment signature (`node`, `platform`, `arch`)
 */
export function computeWorktreeContentFingerprint(
	worktreePath: string,
	options?: WorktreeFingerprintOptions,
): string | undefined {
	if (!existsSync(worktreePath)) return undefined;
	let head = options?.headSha && HEX_OID_RE.test(options.headSha) ? options.headSha : undefined;
	let isKnownClean = options?.clean === true && head !== undefined;

	if (!isKnownClean) {
		const probe = probeWorktreeCleanState(worktreePath);
		if (probe) {
			head = probe.headSha;
			isKnownClean = probe.clean;
		}
	}

	let status: string;
	let untrackedRaw: string;
	if (isKnownClean && head) {
		status = "";
		untrackedRaw = "";
	} else {
		if (!head) {
			head = runGitText(worktreePath, ["rev-parse", "HEAD"])?.trim();
			if (!head) return undefined;
		}
		const statusRes = runGitText(worktreePath, ["status", "--porcelain=v1", "--untracked-files=all", "--", ...STATE_PATHSPECS]);
		if (statusRes === undefined) return undefined;
		status = statusRes;
		if (status === "") {
			isKnownClean = true;
			untrackedRaw = "";
		} else {
			const untrackedRes = runGitText(worktreePath, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...STATE_PATHSPECS]);
			if (untrackedRes === undefined) return undefined;
			untrackedRaw = untrackedRes;
		}
	}

	const hash = createHash("sha256");
	hash.update(`ENV:${process.version}:${process.platform}:${process.arch}\n`);
	hash.update(`HEAD:${head}\n`);
	hash.update(`STATUS:${status}\n`);
	hash.update("STAGED:");
	// `--full-index` keeps full blob OIDs in the diff header: binary diffs carry no content patch, so a repo
	// abbreviation (`core.abbrev`, or the 7-char default) is otherwise the only content signal they contribute.
	if (!isKnownClean && !hashGitOutputInto(worktreePath, ["diff", "--cached", "--full-index", "--", ...STATE_PATHSPECS], hash))
		return undefined;
	hash.update("\nUNSTAGED:");
	if (!isKnownClean && !hashGitOutputInto(worktreePath, ["diff", "--full-index", "--", ...STATE_PATHSPECS], hash)) return undefined;
	hash.update("\n");

	const canonicalRoot = resolve(worktreePath);
	for (const lockName of LOCKFILE_CANDIDATES) {
		const abs = resolve(canonicalRoot, lockName);
		if (!isPathWithinRoot(canonicalRoot, abs)) continue;
		try {
			const st = lstatSync(abs);
			if (st.isSymbolicLink() || !st.isFile()) continue;
			hash.update(`LOCK:${lockName}:${st.size}\n`);
			if (st.size > 0 && st.size <= MAX_LOCKFILE_HASH_BYTES) {
				hash.update(readFileSync(abs));
			} else if (st.size > MAX_LOCKFILE_HASH_BYTES) {
				hash.update(`MTIME:${Math.floor(st.mtimeMs)}\n`);
			}
		} catch {
			// Lockfile absent or unreadable.
		}
	}

	for (const rel of splitGitNulPaths(untrackedRaw).sort()) {
		hash.update(`UNTRACKED:${rel}\n`);
		const abs = resolve(canonicalRoot, rel);
		if (!isPathWithinRoot(canonicalRoot, abs)) continue;
		try {
			const st = lstatSync(abs);
			if (st.isSymbolicLink()) {
				let target: string | undefined;
				try {
					target = readlinkSync(abs);
				} catch {
					target = undefined;
				}
				hash.update(target === undefined ? "SYMLINK:unreadable\n" : `SYMLINK:${target.length}:${target}\n`);
				continue;
			}
			if (!st.isFile()) continue;
			hash.update(`SIZE:${st.size}\n`);
			if (st.size > 0) hashFileContentInto(hash, abs);
		} catch {
			// Best effort: skip unreadable ephemeral file.
		}
	}

	return hash.digest("hex");
}

/**
 * Strip the scheme prefix (`git:` / `dirty:` / `artifact:`) from a content digest and return
 * a compact 8-character identifier suitable for human-readable status headers.
 */
export function shortContentDigest(digest: string | undefined): string {
	if (!digest) return "";
	const colon = digest.indexOf(":");
	const raw = colon >= 0 ? digest.slice(colon + 1) : digest;
	return raw.slice(0, 8);
}

/**
 * Pure read-only content digest for a Git worktree (never writes `.git/objects` or mutates `.git/index`):
 * - Clean working tree: `git:<HEAD^{tree}>` (exact same Git Tree SHA surfaced in `[CONTENT IDENTITY]`).
 * - Dirty working tree: `dirty:<sha256>` covering `HEAD^{tree}`, porcelain status, staged/unstaged diffs,
 *   and untracked project files (excluding Steward state dirs and excluding runtime `ENV:` / lockfiles).
 * - Missing directory or failed Git probe: `undefined` (Fail-Closed).
 */
export function computeWorktreeContentDigest(
	worktreePath: string,
	options?: WorktreeFingerprintOptions,
): string | undefined {
	if (!worktreePath || !existsSync(worktreePath)) return undefined;
	let head = options?.headSha && HEX_OID_RE.test(options.headSha) ? options.headSha : undefined;
	let isKnownClean = options?.clean === true && head !== undefined;

	if (!isKnownClean) {
		const probe = probeWorktreeCleanState(worktreePath);
		if (probe) {
			head = probe.headSha;
			isKnownClean = probe.clean;
		}
	}

	const treeSha = runGitText(worktreePath, ["rev-parse", "--verify", "--quiet", "HEAD^{tree}"])?.trim();
	if (!treeSha || !HEX_OID_RE.test(treeSha)) return undefined;

	if (isKnownClean) {
		return `git:${treeSha}`;
	}

	const statusRes = runGitText(worktreePath, ["status", "--porcelain=v1", "--untracked-files=all", "--", ...STATE_PATHSPECS]);
	if (statusRes === undefined) return undefined;
	if (statusRes === "") {
		return `git:${treeSha}`;
	}

	const untrackedRes = runGitText(worktreePath, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...STATE_PATHSPECS]);
	if (untrackedRes === undefined) return undefined;

	const hash = createHash("sha256");
	hash.update(`TREE:${treeSha}\n`);
	hash.update(`STATUS:${statusRes}\n`);
	hash.update("STAGED:");
	if (!hashGitOutputInto(worktreePath, ["diff", "--cached", "--full-index", "--", ...STATE_PATHSPECS], hash)) return undefined;
	hash.update("\nUNSTAGED:");
	if (!hashGitOutputInto(worktreePath, ["diff", "--full-index", "--", ...STATE_PATHSPECS], hash)) return undefined;
	hash.update("\n");

	const canonicalRoot = resolve(worktreePath);
	const untracked = splitGitNulPaths(untrackedRes).sort();
	for (const relPath of untracked) {
		const abs = resolve(canonicalRoot, relPath);
		if (!isPathWithinRoot(canonicalRoot, abs)) continue;
		try {
			const st = lstatSync(abs);
			if (st.isSymbolicLink()) {
				hash.update(`UNTRACKED_LINK:${relPath}\0${readlinkSync(abs)}\n`);
			} else if (st.isFile()) {
				hash.update(`UNTRACKED_FILE:${relPath}\0${st.size}\0`);
				hashFileContentInto(hash, abs);
				hash.update("\n");
			}
		} catch {
			return undefined;
		}
	}
	return `dirty:${hash.digest("hex")}`;
}

export interface NonGitArtifactDigestNode {
	nodeId: string;
	outputPath?: string;
	outputSummary?: string;
	targetFiles?: readonly string[];
}

/**
 * Pure read-only content digest for non-Git / worktree-less workflows (prose, translation,
 * research/design drafts) that have at least one write node.
 *
 * Aggregates every write node's persisted deliverable file bytes (or summary fallback) plus any
 * declared literal target files contained within `projectRoot` into a deterministic `artifact:<sha256>`.
 */
export function computeNonGitArtifactsDigest(
	nodes: readonly NonGitArtifactDigestNode[],
	options?: { projectRoot?: string; membersRoot?: string },
): string | undefined {
	if (nodes.length === 0) return undefined;
	const hash = createHash("sha256");
	let hasAnyContent = false;
	const canonicalProject = options?.projectRoot ? resolve(options.projectRoot) : undefined;
	const canonicalMembers = options?.membersRoot ? resolve(options.membersRoot) : undefined;

	for (const item of nodes) {
		hash.update(`NODE:${item.nodeId}\0`);
		if (item.outputPath) {
			const resolvedOut = resolve(item.outputPath);
			const allowed = !canonicalMembers || isPathWithinRoot(canonicalMembers, resolvedOut);
			if (allowed) {
				try {
					const st = lstatSync(resolvedOut);
					if (st.isFile()) {
						hash.update(`DELIV_FILE:${st.size}\0`);
						hashFileContentInto(hash, resolvedOut);
						hash.update("\n");
						hasAnyContent = true;
					} else if (item.outputSummary) {
						hash.update(`DELIV_SUMMARY:${item.outputSummary}\n`);
						hasAnyContent = true;
					}
				} catch {
					if (item.outputSummary) {
						hash.update(`DELIV_SUMMARY:${item.outputSummary}\n`);
						hasAnyContent = true;
					}
				}
			}
		} else if (item.outputSummary) {
			hash.update(`DELIV_SUMMARY:${item.outputSummary}\n`);
			hasAnyContent = true;
		}

		if (canonicalProject && item.targetFiles?.length) {
			const sortedFiles = [...new Set(item.targetFiles.map((f) => f.trim()).filter(Boolean))].sort();
			for (const rel of sortedFiles) {
				if (rel.includes("*") || rel.endsWith("/")) continue;
				const abs = resolve(canonicalProject, rel);
				if (!isPathWithinRoot(canonicalProject, abs)) continue;
				try {
					const st = lstatSync(abs);
					if (st.isFile()) {
						hash.update(`TARGET_FILE:${rel}\0${st.size}\0`);
						hashFileContentInto(hash, abs);
						hash.update("\n");
						hasAnyContent = true;
					} else if (st.isSymbolicLink()) {
						hash.update(`TARGET_LINK:${rel}\0${readlinkSync(abs)}\n`);
						hasAnyContent = true;
					}
				} catch {
					hash.update(`TARGET_MISSING:${rel}\n`);
				}
			}
		}
	}
	return hasAnyContent ? `artifact:${hash.digest("hex")}` : undefined;
}
