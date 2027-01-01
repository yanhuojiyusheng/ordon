/**
 * Pure, strip-types-safe member extension allowlist & Provider-extension auto-detection for headless rack sessions.
 *
 * Keeps background members lean by stripping foreground-only TUI/personal plugins (e.g. interactive prompt dialogs,
 * goal loops, session sync) BEFORE `jiti` compiles them, while automatically preserving:
 * - `billion-context` (`bili`) when `allowBili` is true;
 * - any extension that registers custom LLM providers (`pi.registerProvider` / `pi.registerNativeProvider`) so
 *   background members can use 100% of the models available to the foreground Boss;
 * - any extension explicitly named in `config.memberExtensions` (or `"*"` to opt back into all global extensions).
 */

import { closeSync, constants, existsSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PROVIDER_REGISTER_RE = /\bregister(?:Native)?Provider\s*\(/;
const THIN_REEXPORT_RE = /^\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)*export\s+(?:\*|\{[^}]*\})\s+from\s+["']([^"']+)["']/;
const PROVIDER_SCAN_MAX_BYTES = 65_536;
const PROVIDER_CACHE_LIMIT = 128;

const providerDetectCache = new Map<string, { stamp: string; isProvider: boolean }>();

export function clearProviderExtensionCache(): void {
	providerDetectCache.clear();
}

export function isValidMemberExtensionList(raw: unknown): raw is string[] {
	return Array.isArray(raw) && raw.every((item) => typeof item === "string");
}

export function normalizeMemberExtensionAllowlist(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const trimmed = item.trim();
		if (!trimmed) continue;
		if (trimmed === "*") return ["*"];
		const key = trimmed.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(trimmed);
	}
	return out;
}

function readRegularSnippet(filePath: string, maxBytes: number): { stamp: string; text: string } | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		const st = fstatSync(fd);
		if (!st.isFile()) return undefined;
		const toRead = Math.min(st.size, maxBytes);
		const buf = Buffer.allocUnsafe(toRead);
		let offset = 0;
		while (offset < toRead) {
			const n = readSync(fd, buf, offset, toRead - offset, offset);
			if (n <= 0) break;
			offset += n;
		}
		return {
			stamp: `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`,
			text: buf.subarray(0, offset).toString("utf8"),
		};
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close error.
			}
		}
	}
}

function resolveReexportTarget(fromFile: string, specifier: string): string | undefined {
	let candidate: string;
	if (specifier.startsWith("file://")) {
		try {
			candidate = fileURLToPath(specifier);
		} catch {
			return undefined;
		}
	} else if (specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("/")) {
		candidate = resolve(dirname(fromFile), specifier);
	} else {
		return undefined;
	}
	if (existsSync(candidate)) {
		try {
			if (statSync(candidate).isFile()) return candidate;
		} catch {
			return undefined;
		}
	}
	for (const suffix of [".ts", ".js", ".mjs", ".cjs"]) {
		const withExt = `${candidate}${suffix}`;
		if (existsSync(withExt)) return withExt;
	}
	return undefined;
}

/**
 * Inspect an extension entry file (following thin `export { default } from "..."` wrappers up to 2 hops)
 * to determine whether it registers custom LLM providers via `pi.registerProvider(...)`.
 *
 * Results are cached per file keyed by `(dev, ino, mtimeMs, size)` so edits on disk take effect immediately.
 */
export function detectProviderExtensionFile(filePath: string, depth = 0): boolean {
	if (!filePath || depth > 2) return false;
	const resolved = resolve(filePath);
	let currentStamp: string | undefined;
	try {
		const st = statSync(resolved);
		if (!st.isFile()) return false;
		currentStamp = `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`;
	} catch {
		return false;
	}
	const cached = providerDetectCache.get(resolved);
	if (cached && cached.stamp === currentStamp) {
		return cached.isProvider;
	}
	const snippet = readRegularSnippet(resolved, PROVIDER_SCAN_MAX_BYTES);
	if (!snippet) return false;
	let isProvider = PROVIDER_REGISTER_RE.test(snippet.text);
	if (!isProvider && depth < 2 && snippet.text.length <= 2048) {
		const reexport = THIN_REEXPORT_RE.exec(snippet.text);
		if (reexport?.[1]) {
			const target = resolveReexportTarget(resolved, reexport[1]);
			if (target && target !== resolved) {
				isProvider = detectProviderExtensionFile(target, depth + 1);
			}
		}
	}
	providerDetectCache.delete(resolved);
	providerDetectCache.set(resolved, { stamp: snippet.stamp, isProvider });
	while (providerDetectCache.size > PROVIDER_CACHE_LIMIT) {
		const oldest = providerDetectCache.keys().next().value;
		if (oldest === undefined) break;
		providerDetectCache.delete(oldest);
	}
	return isProvider;
}

function normalizePathSlashes(value: string): string {
	return value.replace(/\\/g, "/").toLowerCase();
}

function stemOf(filePath: string): string {
	const base = basename(filePath);
	const ext = extname(base);
	return ext ? base.slice(0, -ext.length) : base;
}

/** Check whether an extension entry path or package source matches any entry in `allowlist`. */
export function matchesMemberExtensionAllowlist(
	entryPath: string,
	source: string | undefined,
	allowlist: readonly string[],
): boolean {
	if (allowlist.length === 0) return false;
	const normPath = normalizePathSlashes(entryPath);
	const normBase = basename(normPath);
	const normStem = stemOf(normPath);
	const normSource = source ? normalizePathSlashes(source) : "";
	const normSourceBase = normSource ? basename(normSource) : "";
	for (const rawPattern of allowlist) {
		const pat = normalizePathSlashes(rawPattern.trim());
		if (!pat) continue;
		if (pat === "*") return true;
		if (normPath === pat || normBase === pat || normStem === pat) return true;
		if (normSource && (normSource === pat || normSourceBase === pat || normSource.endsWith(`/${pat}`))) {
			return true;
		}
		if (
			normPath.endsWith(`/${pat}`) ||
			normPath.includes(`/${pat}/`) ||
			normPath.endsWith(`/${pat}.ts`) ||
			normPath.endsWith(`/${pat}.js`) ||
			normPath.endsWith(`/${pat}.mjs`)
		) {
			return true;
		}
	}
	return false;
}

export interface ResolvedExtensionCandidate {
	path: string;
	enabled: boolean;
	metadata?: { source?: string };
}

/**
 * Partition resolved Pi extension candidates into either full loading (`loadAll: true` when `"*"` is configured)
 * or the exact minimal file path list that should be loaded via `DefaultResourceLoader({ noExtensions: true, additionalExtensionPaths })`.
 */
export function selectAllowedMemberExtensionPaths(
	candidates: readonly ResolvedExtensionCandidate[],
	options: {
		allowlist: readonly string[];
		allowBili: boolean;
		isBiliSource: (spec: string) => boolean;
	},
): { loadAll: boolean; paths: string[] } {
	if (options.allowlist.includes("*")) {
		return { loadAll: true, paths: [] };
	}
	const paths: string[] = [];
	const seen = new Set<string>();
	for (const item of candidates) {
		if (!item.enabled || !item.path || item.path.startsWith("builtin:")) continue;
		const source = item.metadata?.source;
		const isBili = options.isBiliSource(item.path) || (source ? options.isBiliSource(source) : false);
		let allowed = false;
		if (isBili) {
			allowed = options.allowBili;
		} else if (matchesMemberExtensionAllowlist(item.path, source, options.allowlist)) {
			allowed = true;
		} else if (detectProviderExtensionFile(item.path)) {
			allowed = true;
		}
		if (!allowed) continue;
		if (seen.has(item.path)) continue;
		seen.add(item.path);
		paths.push(item.path);
	}
	return { loadAll: false, paths };
}
