import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { readRegularFileDetailedSync } from "../safe-read-file.js";
import { git } from "../worktree-git-state.js";
import type { BrokenSymlinkInfo } from "./types.js";

function createSafeSymlink(target: string, linkPath: string): boolean {
	try {
		if (process.platform === "win32") {
			const isDir = statSync(target).isDirectory();
			symlinkSync(target, linkPath, isDir ? "junction" : "file");
		} else {
			symlinkSync(target, linkPath);
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * Fast spot-check of dangling symlinks in `node_modules`: covering the top level (including `@scope/*`), `.bin/*` and
 * `.pnpm/node_modules/*` (including `@scope/*`), doing only `lstat` + `existsSync` without descending into dependency internals.
 */
export function findBrokenNodeModulesSymlinks(
	nodeModulesDir: string,
	limit = 5,
	options: { includeTopLevel?: boolean; includeBin?: boolean } = {},
): { total: number; samples: BrokenSymlinkInfo[] } {
	let total = 0;
	const samples: BrokenSymlinkInfo[] = [];
	const inspectDir = (dirPath: string, descendScopes: boolean): void => {
		let entries: string[];
		try {
			entries = readdirSync(dirPath);
		} catch {
			return;
		}
		for (const name of entries) {
			if (name.startsWith(".")) continue;
			const full = join(dirPath, name);
			let stat;
			try {
				stat = lstatSync(full);
			} catch {
				continue;
			}
			if (stat.isSymbolicLink()) {
				if (!existsSync(full)) {
					total += 1;
					if (samples.length < limit) {
						let target = "?";
						try {
							target = readlinkSync(full);
						} catch {
							// Ignore unreadable link targets.
						}
						samples.push({ path: full, target });
					}
				}
				continue;
			}
			if (descendScopes && name.startsWith("@") && stat.isDirectory()) {
				inspectDir(full, false);
			}
		}
	};
	if (options.includeTopLevel !== false) inspectDir(nodeModulesDir, true);
	if (options.includeBin !== false) inspectDir(join(nodeModulesDir, ".bin"), false);
	inspectDir(join(nodeModulesDir, ".pnpm", "node_modules"), true);
	return { total, samples };
}

/**
 * Ephemeral writable cache subdirectories pre-created as real empty directories inside every projected worktree
 * `node_modules/` (matching `NODE_MODULES_EPHEMERAL_SUBDIRS` in `readonly.ts`), so both `--tmp-overlay` and degraded
 * `--tmpfs` bwrap sandboxes can isolate Vitest/Vite writes without hitting `EROFS` against the read-only main repo.
 */
const WORKTREE_EPHEMERAL_CACHE_DIRS = [".vite-temp", ".vite", ".cache"] as const;

/**
 * Decide whether a dot-prefixed entry under `node_modules/` should be skipped by the projection:
 * - Package-manager virtual store and metadata (`.pnpm`, `.yarn`, `.npm`, `.bun`, `.modules.yaml` etc.);
 * - Writable build/tool cache directories (`.cache`, `.vite`, `.vite-temp`, `.turbo`, `.next`, `.nuxt`, `.parcel-cache` etc.):
 *   these must never be symlinked back to the main repo, or parallel worktrees would corrupt each other's caches,
 *   pollute the main repo, and hit `EROFS` inside read-only bwrap sandboxes; let each worktree use its own real
 *   isolated cache directories under `node_modules/`.
 * - Other generated client directories (e.g. `.prisma`) stay projected so tests run without regenerating.
 */
function isExcludedNodeModulesDotEntry(name: string): boolean {
	if (!name.startsWith(".")) return false;
	return /^(?:\.pnpm(?:-|$|\.)|\.modules\.yaml$|\.package-lock\.json$|\.yarn(?:-|$|\.)|\.npm(?:-|$|\.)|\.bun(?:-|$|\.)|\.DS_Store$|\.ignored_|\.(?:cache|vite|turbo|next|nuxt|parcel-cache|svelte-kit|output|astro|webpack|rspack|rollup\.cache|esbuild|vitest|jest|eslintcache|tsbuildinfo|tmp|temp)(?:$|[.-]))$/i.test(
		name,
	);
}

/**
 * Ensure `WORKTREE_EPHEMERAL_CACHE_DIRS` exist as real directories (never symlinks) under a projected `node_modules/`
 * and unlink any leftover symlinks matching `isExcludedNodeModulesDotEntry` on reused worktrees.
 */
function ensureIsolatedWorktreeCacheDirs(dstNm: string, pruneExistingSymlinks = false): void {
	if (pruneExistingSymlinks) {
		try {
			for (const name of readdirSync(dstNm)) {
				if (!isExcludedNodeModulesDotEntry(name)) continue;
				const full = join(dstNm, name);
				try {
					if (lstatSync(full).isSymbolicLink()) {
						rmSync(full, { force: true });
					}
				} catch {
					// Ignore transient or unreadable entries.
				}
			}
		} catch {
			// Best-effort cleanup on existing projected directories.
		}
	}
	for (const sub of WORKTREE_EPHEMERAL_CACHE_DIRS) {
		const subPath = join(dstNm, sub);
		try {
			const st = lstatSync(subPath);
			if (st.isDirectory()) continue;
			if (!st.isSymbolicLink()) continue;
			rmSync(subPath, { force: true });
		} catch (error) {
			if ((error as { code?: string }).code !== "ENOENT") continue;
		}
		try {
			mkdirSync(subPath, { recursive: true });
		} catch {
			// Best-effort pre-creation; do not fail projection on read-only target edge cases.
		}
	}
}

/**
 * Resolve the projection target of an entry:
 * - If the entry is already a broken link in the main repo, return `undefined` (skip that entry only, without failing the whole projection);
 * - If the entry's real path falls under the main repo root or its source tree (and not under any `node_modules`), treat it as a monorepo `workspace:*` internal package
 *   (including a sub-package self-dependency on the root package, `rel === ""`) and remap it to the corresponding path in the current worktree, so isolated tests never silently read stale main-repo sources;
 * - Other external dependencies point straight at the main repo entry.
 */
function resolveProjectedTarget(srcEntry: string, repoReal: string, checkoutReal: string): string | undefined {
	if (!existsSync(srcEntry)) return undefined;
	try {
		const targetReal = realpathSync.native(srcEntry);
		const rel = relative(repoReal, targetReal);
		if (rel === "") {
			return checkoutReal;
		}
		if (!rel.startsWith("..") && !isAbsolute(rel)) {
			const segments = rel.split(/[\\/]+/);
			if (!segments.includes("node_modules")) {
				const wtTarget = join(checkoutReal, rel);
				return existsSync(wtTarget) ? wtTarget : undefined;
			}
		}
	} catch {
		// When realpath cannot be resolved, fall back to the original entry (it already passed existsSync).
	}
	return srcEntry;
}

/**
 * When copying `.bin` shims into the worktree, remap their relative paths pointing at the main repo's `.pnpm` virtual store:
 * the worktree `node_modules/` deliberately does not project `.pnpm`, so copying pnpm-generated `.cmd`/`.ps1`/sh shims directly
 * would make `%dp0%\..\.pnpm\...` or `$basedir/../.pnpm/...` point at a nonexistent worktree `.pnpm`.
 * They are rewritten to the main repo `.pnpm` path while keeping relative resolution for ordinary dependencies and workspace internal packages.
 */
export function rewriteCopiedBinShim(content: string, srcBinDir: string): string {
	const resolvePnpmTarget = (relPart: string): string => {
		const isWinStyle = relPart.includes("\\") || /^[a-zA-Z]:[\\/]/.test(srcBinDir);
		const rawBase = srcBinDir.replace(/\\/g, "/");
		let baseEnd = rawBase.length;
		while (baseEnd > 0 && rawBase.charCodeAt(baseEnd - 1) === 47) baseEnd -= 1;
		const normalizedBase = baseEnd === rawBase.length ? rawBase : rawBase.slice(0, baseEnd);
		const parts = normalizedBase.split("/");
		const relSegments = relPart.replace(/\\/g, "/").split("/").filter(Boolean);
		for (const seg of relSegments) {
			if (seg === "..") {
				if (parts.length > 1) parts.pop();
			} else if (seg !== ".") {
				parts.push(seg);
			}
		}
		const joined = parts.join("/");
		return isWinStyle ? joined.replace(/\//g, "\\") : joined;
	};
	return content
		.replace(
			/(?:%dp0%|%~dp0)([\\/]?(?:\.\.[\\/])+(?:node_modules[\\/])?\.pnpm)(?=[\\/;"'\s]|$)/gi,
			(_m, relPart: string) => resolvePnpmTarget(relPart),
		)
		.replace(
			/"\$(?:\{)?basedir(?:_abs|_win)?(?:\})?"\/'((?:\.\.\/)+(?:node_modules\/)?\.pnpm)(?=[/'\s]|$)/gi,
			(_m, relPart: string) => `'${resolvePnpmTarget(`/${relPart}`).replace(/'/g, "'\\''")}`,
		)
		.replace(
			/\$(?:\{)?basedir(?:\})?((?:[\\/]\.\.)+(?:[\\/]node_modules)?[\\/]\.pnpm)(?=[\\/;"'\s]|$)/gi,
			(_m, relPart: string) => resolvePnpmTarget(relPart),
		);
}

function copyBinShim(srcBin: string, resolved: string, dstBin: string): boolean {
	try {
		const st = statSync(resolved);
		if (!st.isFile()) return false;
		if (st.size <= 128 * 1024) {
			// Non-blocking read: a FIFO/special placeholder swapped in at the shim path reads as "not a regular file" and falls through to the plain copy.
			const read = readRegularFileDetailedSync(resolved);
			if (read.ok && !read.bytes.includes(0)) {
				const rewritten = rewriteCopiedBinShim(read.bytes.toString("utf8"), dirname(srcBin));
				writeFileSync(dstBin, rewritten, { encoding: "utf8", mode: st.mode });
				return true;
			}
		}
		copyFileSync(resolved, dstBin);
		return true;
	} catch {
		return false;
	}
}

const MAX_BIN_SHIM_CACHE = 512;
const relativeTextBinShimCache = new Map<string, { stamp: string; isRelativeShim: boolean }>();

/**
 * Whether a regular `.bin` entry is a small text shim whose resolution depends on its own location
 * (e.g. pnpm's POSIX `basedir=$(dirname ...)` shell shims referencing `../<workspace-pkg>` or `../.pnpm/...`).
 * Such shims must be copied into the worktree so `$0`/`$basedir` resolves inside the worktree's remapped
 * `node_modules` instead of following a symlink back into the main repo, whereas static binaries and
 * location-independent scripts can remain symlinks.
 *
 * Results are cached per `(dev, ino, mtimeNs, size)` so projecting 50+ parallel worktrees inspects each
 * main-repo `.bin` entry at most once instead of reading hundreds of files per worktree.
 */
function isRelativeTextBinShim(filePath: string): boolean {
	try {
		const st = statSync(filePath, { bigint: true });
		if (!st.isFile() || st.size === 0n || st.size > 128n * 1024n) return false;
		const stamp = `${st.dev}:${st.ino}:${st.mtimeNs}:${st.size}`;
		const cached = relativeTextBinShimCache.get(filePath);
		if (cached && cached.stamp === stamp) return cached.isRelativeShim;
		const read = readRegularFileDetailedSync(filePath);
		if (!read.ok || read.bytes.includes(0)) return false;
		const text = read.bytes.toString("utf8");
		const isRelativeShim =
			/\$\{?basedir\b/i.test(text) ||
			/\bdirname\b/.test(text) ||
			/BASH_SOURCE/.test(text) ||
			/%(?:~)?dp0%/i.test(text) ||
			/(?:^|["'\s/\\])\.\.[/\\]/.test(text);
		relativeTextBinShimCache.delete(filePath);
		relativeTextBinShimCache.set(filePath, { stamp, isRelativeShim });
		while (relativeTextBinShimCache.size > MAX_BIN_SHIM_CACHE) {
			const oldest = relativeTextBinShimCache.keys().next().value;
			if (oldest === undefined) break;
			relativeTextBinShimCache.delete(oldest);
		}
		return isRelativeShim;
	} catch {
		return false;
	}
}

/**
 * Project `.bin` entries:
 * - Relative-path text shim files (pnpm generates shell shims on POSIX and `.cmd`/`.ps1` shims on Windows as regular
 *   files, not symlinks): copy with `.pnpm` path remapping so `$basedir/../<workspace-pkg>` resolves inside the
 *   worktree's remapped workspace packages instead of following a symlink back into the main repo's stale sources.
 * - Symlinked `.bin` entries (npm/yarn/bun) and location-independent binaries/scripts: symlink directly to the
 *   workspace-remapped target.
 */
function projectBinEntry(srcBin: string, dstBin: string, binName: string, repoReal: string, checkoutReal: string): boolean {
	const resolved = resolveProjectedTarget(srcBin, repoReal, checkoutReal);
	if (!resolved) return false;
	let srcIsRegularFile = false;
	try {
		srcIsRegularFile = lstatSync(srcBin).isFile();
	} catch {
		srcIsRegularFile = false;
	}
	if (
		(process.platform === "win32" && /\.(?:cmd|ps1|bat)$/i.test(binName)) ||
		(srcIsRegularFile && isRelativeTextBinShim(resolved))
	) {
		if (copyBinShim(srcBin, resolved, dstBin)) return true;
	}
	if (createSafeSymlink(resolved, dstBin)) return true;
	// When Windows without developer mode cannot create file symlinks, fall back to copying small executable shims (with `.pnpm` path remapping).
	if (process.platform === "win32") {
		return copyBinShim(srcBin, resolved, dstBin);
	}
	return false;
}

function projectSingleNodeModulesDir(
	srcNm: string,
	dstNm: string,
	repoReal: string,
	checkoutReal: string,
	checkoutPath: string,
	gitIgnorePath: string,
): boolean {
	try {
		if (!statSync(srcNm).isDirectory()) return false;
	} catch {
		return false;
	}
	// Refuse to silently project a broken dependency tree when the main repo's `.pnpm/node_modules` has dangling symlinks;
	// orphaned broken links in the top level and `.bin` are skipped item by item below instead of failing everything.
	if (findBrokenNodeModulesSymlinks(srcNm, 1, { includeTopLevel: false, includeBin: false }).total > 0) return false;
	try {
		const existingStat = lstatSync(dstNm);
		// Target already exists (real directory or existing symlink): keep as is and never overwrite,
		// but self-heal any legacy symlinked excluded cache entries (such as `.vite-temp`) on real projected directories.
		if (existingStat.isDirectory() && !existingStat.isSymbolicLink()) {
			ensureIsolatedWorktreeCacheDirs(dstNm, true);
		}
		return false;
	} catch (error) {
		if ((error as { code?: string }).code !== "ENOENT") return false;
	}
	// The trailing slash is required: before the directory lands, `node_modules/` matches both `node_modules/` and `node_modules` in `.gitignore`.
	if (!git(checkoutPath, ["check-ignore", "-q", gitIgnorePath]).ok) return false;

	let created = false;
	let linked = 0;
	try {
		const entries = readdirSync(srcNm, { withFileTypes: true });
		mkdirSync(dstNm, { recursive: true });
		created = true;
		for (const entry of entries) {
			const name = entry.name;
			const srcEntry = join(srcNm, name);
			if (name === ".bin") {
				try {
					if (!statSync(srcEntry).isDirectory()) continue;
				} catch {
					continue;
				}
				const dstBin = join(dstNm, ".bin");
				mkdirSync(dstBin, { recursive: true });
				for (const binName of readdirSync(srcEntry)) {
					const srcBin = join(srcEntry, binName);
					if (projectBinEntry(srcBin, join(dstBin, binName), binName, repoReal, checkoutReal)) linked++;
				}
				continue;
			}
			if (name.startsWith(".")) {
				// Skip package-manager metadata, virtual stores and writable build caches (.vite/.cache/.turbo/.next/.nuxt etc.);
				// other generated client directories (e.g. `.prisma`) are projected as needed.
				if (isExcludedNodeModulesDotEntry(name)) continue;
				let isDotDir = false;
				try {
					isDotDir = statSync(srcEntry).isDirectory();
				} catch {
					continue;
				}
				if (!isDotDir) continue;
				const target = resolveProjectedTarget(srcEntry, repoReal, checkoutReal);
				if (target && createSafeSymlink(target, join(dstNm, name))) linked++;
				continue;
			}
			// `@scope` is created as a real directory with each package symlinked inside, preventing writes aimed at scoped entries from penetrating into the main repo while still supporting workspace internal remapping.
			if (name.startsWith("@")) {
				let isScopeDir = false;
				try {
					isScopeDir = statSync(srcEntry).isDirectory();
				} catch {
					continue;
				}
				if (isScopeDir) {
					const dstScope = join(dstNm, name);
					mkdirSync(dstScope, { recursive: true });
					let scopeLinked = 0;
					for (const subName of readdirSync(srcEntry)) {
						if (subName.startsWith(".")) continue;
						const srcSub = join(srcEntry, subName);
						const target = resolveProjectedTarget(srcSub, repoReal, checkoutReal);
						if (target && createSafeSymlink(target, join(dstScope, subName))) {
							linked++;
							scopeLinked++;
						}
					}
					if (scopeLinked === 0) {
						try {
							rmSync(dstScope, { recursive: true, force: true });
						} catch {
							// Failing to clean an empty scope directory does not affect the main flow.
						}
					}
					continue;
				}
			}
			const target = resolveProjectedTarget(srcEntry, repoReal, checkoutReal);
			if (target && createSafeSymlink(target, join(dstNm, name))) linked++;
		}
		if (linked === 0) {
			rmSync(dstNm, { recursive: true, force: true });
			return false;
		}
		ensureIsolatedWorktreeCacheDirs(dstNm);
		return true;
	} catch {
		if (created) {
			try {
				rmSync(dstNm, { recursive: true, force: true });
			} catch {
				// Cleanup failure does not block worktree creation either.
			}
		}
		return false;
	}
}

const WORKSPACE_SCAN_SKIP = new Set([
	"node_modules",
	".git",
	".pi",
	".ordon",
	"dist",
	"build",
	"out",
	"coverage",
	"tmp",
	"temp",
]);

/** Find monorepo sub-packages that carry their own `node_modules` by relative directory (up to 4 levels of nesting such as `packages/scope/pkg`, capped at 64). */
function discoverWorkspaceNodeModulesRelDirs(repo: string): string[] {
	const found: string[] = [];
	const walk = (relDir: string, depth: number): void => {
		if (found.length >= 64 || depth > 4) return;
		const abs = relDir ? join(repo, relDir) : repo;
		let entries;
		try {
			entries = readdirSync(abs, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (found.length >= 64) return;
			if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
			if (entry.name.startsWith(".") || WORKSPACE_SCAN_SKIP.has(entry.name)) continue;
			const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
			const childAbs = join(repo, childRel);
			if (existsSync(join(childAbs, "package.json")) && existsSync(join(childAbs, "node_modules"))) {
				found.push(childRel);
				continue;
			}
			if (depth < 4) walk(childRel, depth + 1);
		}
	};
	walk("", 1);
	return found;
}

/**
 * Map a shared symlink view of `node_modules` into the isolated worktree: create a real `worktree/node_modules/` (and real `.bin/` and `@scope/` directories)
 * and symlink each dependency package and executable entry to the main repo's `node_modules` item by item.
 *
 * Note: that mapping is not a filesystem-level read-only mount; write protection is provided by `rack/worktree-guard.ts`.
 *
 * Why not symlink the whole directory with `ln -s <main repo>/node_modules node_modules`:
 * package managers such as pnpm 12 validate `.pnpm-workspace-state-v1.json` before running scripts like `pnpm check`/`pnpm unit`,
 * and after finding the worktree path differs from the main repo they implicitly trigger an install that follows the directory symlink and rewrites the main repo's `node_modules`
 * symlink targets to the worktree's `.pnpm`; once the worktree is deleted the main repo is left with broken links everywhere.
 *
 * This deliberately skips all package-manager internal state — `.pnpm`, `.modules.yaml`, `.pnpm-workspace-state-v1.json` — and keeps only `.bin` among dot-prefixed entries, plus it requires git to already
 * ignore `node_modules/`, so no dirty workspace is created for non-JS repos or repos that do not ignore it.
 */
export function projectWorktreeNodeModules(repo: string, checkoutPath: string): boolean {
	// When the root repo's `.pnpm/node_modules` has dangling symlinks, abort the projection for all workspace sub-packages too,
	// so sub-packages pointing at a broken root `.pnpm` are not projected into the worktree after the root failed.
	const rootSrcNm = join(repo, "node_modules");
	if (
		existsSync(rootSrcNm) &&
		findBrokenNodeModulesSymlinks(rootSrcNm, 1, { includeTopLevel: false, includeBin: false }).total > 0
	) {
		return false;
	}
	let repoReal: string;
	let checkoutReal: string;
	try {
		repoReal = realpathSync.native(repo);
		checkoutReal = realpathSync.native(checkoutPath);
	} catch {
		repoReal = resolve(repo);
		checkoutReal = resolve(checkoutPath);
	}
	let projected = projectSingleNodeModulesDir(
		rootSrcNm,
		join(checkoutPath, "node_modules"),
		repoReal,
		checkoutReal,
		checkoutPath,
		"node_modules/",
	);
	for (const relPkg of discoverWorkspaceNodeModulesRelDirs(repo)) {
		const wtPkgDir = join(checkoutPath, relPkg);
		if (!existsSync(wtPkgDir)) continue;
		const subProjected = projectSingleNodeModulesDir(
			join(repo, relPkg, "node_modules"),
			join(wtPkgDir, "node_modules"),
			repoReal,
			checkoutReal,
			checkoutPath,
			`${relPkg}/node_modules/`,
		);
		if (subProjected) projected = true;
	}
	return projected;
}
