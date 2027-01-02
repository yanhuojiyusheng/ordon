/**
 * Pure, strip-types-safe member extension allowlist & Provider-extension auto-detection for headless rack sessions.
 *
 * Keeps background members lean by stripping foreground-only TUI/personal plugins (e.g. interactive prompt dialogs,
 * goal loops, session sync) BEFORE `jiti` compiles them, while automatically preserving:
 * - `billion-context` (`bili`) when `allowBili` is true;
 * - any extension that registers custom LLM providers (`pi.registerProvider` / `pi.registerNativeProvider`) —
 *   including large single-file bundles (up to 2 MiB) and multi-file local import graphs — so background members
 *   can use 100% of the models available to the foreground Boss;
 * - any extension explicitly named in `config.memberExtensions` (or `"*"` to opt back into all global extensions).
 */

import { closeSync, constants, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PROVIDER_REGISTER_RE = /\bregister(?:Native)?Provider\s*\(/;
const LOCAL_SPECIFIER_RE =
	/(?:\b(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?|\b(?:import|require)\s*\(\s*)["']([^"']+)["']/g;
const PROVIDER_SCAN_MAX_BYTES = 2 * 1024 * 1024;
const PROVIDER_MAX_DEPTH = 3;
const PROVIDER_MAX_VISITED_FILES = 24;
const PROVIDER_CACHE_LIMIT = 128;

interface CachedProviderDetection {
	/** Every inspected file path + exact nanosecond stat stamp so editing any local dependency invalidates the entry. */
	fileStamps: ReadonlyArray<{ path: string; stamp: string }>;
	isProvider: boolean;
}

const providerDetectCache = new Map<string, CachedProviderDetection>();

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

function statFileStampNs(filePath: string): string | undefined {
	try {
		const st = statSync(filePath, { bigint: true });
		if (!st.isFile()) return undefined;
		return `${st.dev}:${st.ino}:${st.mtimeNs}:${st.size}`;
	} catch {
		return undefined;
	}
}

function readRegularSnippet(filePath: string, maxBytes: number): { stamp: string; text: string } | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		const st = fstatSync(fd, { bigint: true });
		if (!st.isFile()) return undefined;
		const fileSize = Number(st.size);
		const toRead = Math.min(Number.isFinite(fileSize) && fileSize >= 0 ? fileSize : maxBytes, maxBytes);
		const buf = Buffer.allocUnsafe(toRead);
		let offset = 0;
		while (offset < toRead) {
			const n = readSync(fd, buf, offset, toRead - offset, offset);
			if (n <= 0) break;
			offset += n;
		}
		return {
			stamp: `${st.dev}:${st.ino}:${st.mtimeNs}:${st.size}`,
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

/** Find the package root directory containing `rootFile` (nearest ancestor with `package.json`, else `dirname(rootFile)`). */
function resolveExtensionPackageRoot(rootFile: string): string {
	let cur = dirname(rootFile);
	for (let hops = 0; hops < 6; hops += 1) {
		if (existsSync(join(cur, "package.json"))) return cur;
		const parent = dirname(cur);
		if (parent === cur) break;
		// Stop before escaping above a `node_modules` directory.
		if (basename(parent) === "node_modules" || basename(cur) === "node_modules") break;
		cur = parent;
	}
	return dirname(rootFile);
}

function resolveLocalModuleTarget(fromFile: string, specifier: string, extensionRootDir: string): string | undefined {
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
	// Never traverse into nested third-party `node_modules/` dependencies, while still allowing
	// `npm:`-installed extensions whose OWN root already lives under `.../node_modules/<pkg>/`.
	const relFromRoot = relative(extensionRootDir, candidate).replace(/\\/g, "/");
	if (
		relFromRoot === "node_modules" ||
		relFromRoot.startsWith("node_modules/") ||
		relFromRoot.includes("/node_modules/")
	) {
		return undefined;
	}

	const candidatesToTry: string[] = [candidate];
	// Handle TypeScript NodeNext `.js` specifiers pointing to `.ts` sibling sources.
	if (candidate.endsWith(".js") || candidate.endsWith(".mjs") || candidate.endsWith(".cjs")) {
		const stem = candidate.slice(0, -extname(candidate).length);
		candidatesToTry.push(`${stem}.ts`, `${stem}.mts`, `${stem}.cts`);
	}
	for (const suffix of [".ts", ".js", ".mjs", ".cjs"]) {
		candidatesToTry.push(`${candidate}${suffix}`);
	}
	for (const idxFile of ["index.ts", "index.js", "index.mjs", "index.cjs"]) {
		candidatesToTry.push(join(candidate, idxFile));
	}
	for (const target of candidatesToTry) {
		if (!existsSync(target)) continue;
		try {
			if (statSync(target).isFile()) return target;
		} catch {
			// Ignore unreadable candidate.
		}
	}
	return undefined;
}

function extractLocalImportTargets(fromFile: string, source: string, extensionRootDir: string): string[] {
	const targets: string[] = [];
	const seen = new Set<string>();
	LOCAL_SPECIFIER_RE.lastIndex = 0;
	let match = LOCAL_SPECIFIER_RE.exec(source);
	while (match !== null) {
		const spec = match[1];
		if (spec) {
			const resolved = resolveLocalModuleTarget(fromFile, spec, extensionRootDir);
			if (resolved && resolved !== fromFile && !seen.has(resolved)) {
				seen.add(resolved);
				targets.push(resolved);
			}
		}
		match = LOCAL_SPECIFIER_RE.exec(source);
	}
	return targets;
}

function isCacheEntryFresh(entry: CachedProviderDetection): boolean {
	for (const item of entry.fileStamps) {
		if (statFileStampNs(item.path) !== item.stamp) return false;
	}
	return entry.fileStamps.length > 0;
}

/**
 * Inspect an extension entry file (scanning up to 2 MiB and traversing bounded local relative/`file://`
 * imports up to depth 3 / 24 files) to determine whether it registers custom LLM providers via
 * `pi.registerProvider(...)` or `pi.registerNativeProvider(...)`.
 *
 * Results are cached per root file against nanosecond `(dev, ino, mtimeNs, size)` stamps of every
 * inspected file, so editing either the entry or any imported helper invalidates the cache immediately.
 */
export function detectProviderExtensionFile(filePath: string): boolean {
	if (!filePath) return false;
	const rootFile = resolve(filePath);
	const cached = providerDetectCache.get(rootFile);
	if (cached && isCacheEntryFresh(cached)) {
		return cached.isProvider;
	}
	const extensionRootDir = resolveExtensionPackageRoot(rootFile);
	const visited = new Set<string>();
	const fileStamps: Array<{ path: string; stamp: string }> = [];
	const queue: Array<{ path: string; depth: number }> = [{ path: rootFile, depth: 0 }];
	let isProvider = false;

	while (queue.length > 0 && visited.size < PROVIDER_MAX_VISITED_FILES) {
		const current = queue.shift()!;
		if (visited.has(current.path)) continue;
		visited.add(current.path);
		const snippet = readRegularSnippet(current.path, PROVIDER_SCAN_MAX_BYTES);
		if (!snippet) continue;
		fileStamps.push({ path: current.path, stamp: snippet.stamp });
		if (PROVIDER_REGISTER_RE.test(snippet.text)) {
			isProvider = true;
			break;
		}
		if (current.depth < PROVIDER_MAX_DEPTH) {
			for (const nextPath of extractLocalImportTargets(current.path, snippet.text, extensionRootDir)) {
				if (!visited.has(nextPath)) {
					queue.push({ path: nextPath, depth: current.depth + 1 });
				}
			}
		}
	}

	if (fileStamps.length > 0) {
		providerDetectCache.delete(rootFile);
		providerDetectCache.set(rootFile, { fileStamps, isProvider });
		while (providerDetectCache.size > PROVIDER_CACHE_LIMIT) {
			const oldest = providerDetectCache.keys().next().value;
			if (oldest === undefined) break;
			providerDetectCache.delete(oldest);
		}
	} else {
		providerDetectCache.delete(rootFile);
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

export interface DiscoveredExtensionOption {
	name: string;
	source?: string;
	kind: "provider" | "bili" | "extension";
}

function displayNameForExtensionSpec(raw: string): string {
	const cleaned = raw.trim().replace(/^npm:/i, "").replace(/^git:/i, "").replace(/\/+$/, "");
	if (!cleaned) return "";
	const norm = cleaned.replace(/\\/g, "/");
	const parts = norm.split("/").filter(Boolean);
	if (parts.length === 0) return "";
	let last = parts[parts.length - 1]!;
	// Strip npm version suffix (`@scope/ext@1.2.3` -> `ext`, `pkg@2.0.0` -> `pkg`) and git `.git` suffix (`repo.git` -> `repo`).
	const atIdx = last.indexOf("@");
	if (atIdx > 0) last = last.slice(0, atIdx);
	if (last.toLowerCase().endsWith(".git")) last = last.slice(0, -4);
	const ext = extname(last);
	if (ext === ".ts" || ext === ".js" || ext === ".mjs" || ext === ".cjs") {
		const stem = last.slice(0, -ext.length);
		if (stem === "index" && parts.length >= 2) return parts[parts.length - 2]!;
		return stem;
	}
	return last;
}

function resolvePackageEntryForProviderCheck(dirPath: string): string | undefined {
	const pkgJsonPath = join(dirPath, "package.json");
	if (existsSync(pkgJsonPath)) {
		try {
			const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
				pi?: { extensions?: unknown };
				main?: unknown;
			};
			if (Array.isArray(pkg.pi?.extensions)) {
				for (const rel of pkg.pi.extensions) {
					if (typeof rel !== "string") continue;
					const target = resolve(dirPath, rel);
					if (existsSync(target) && detectProviderExtensionFile(target)) return target;
				}
			}
			if (typeof pkg.main === "string") {
				const target = resolve(dirPath, pkg.main);
				if (existsSync(target)) return target;
			}
		} catch {
			// Ignore malformed package.json.
		}
	}
	for (const idx of ["index.ts", "index.js", "index.mjs"]) {
		const target = join(dirPath, idx);
		if (existsSync(target)) return target;
	}
	return undefined;
}

/**
 * Synchronously discover installed global/project Pi extensions & packages for `/ordon settings` display
 * (zero `jiti` compilation). Tags `bili` and auto-detected Provider extensions so the user can see what
 * runs automatically vs what can be toggled via `memberExtensions`.
 */
export function discoverGlobalExtensionOptions(
	agentDir: string,
	projectRoot?: string,
	isBiliSource?: (spec: string) => boolean,
): DiscoveredExtensionOption[] {
	const out: DiscoveredExtensionOption[] = [];
	const seen = new Set<string>();
	const add = (name: string, kind: DiscoveredExtensionOption["kind"], source?: string): void => {
		const trimmed = name.trim();
		if (!trimmed) return;
		const key = trimmed.toLowerCase();
		if (key === "ordon" || seen.has(key)) return;
		seen.add(key);
		out.push({ name: trimmed, kind, ...(source ? { source } : {}) });
	};

	const scanSettingsFile = (settingsPath: string, baseDir: string, scopeLabel: string): void => {
		if (!existsSync(settingsPath)) return;
		try {
			const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as {
				packages?: unknown;
				extensions?: unknown;
			};
			const rawEntries: string[] = [];
			if (Array.isArray(parsed.packages)) {
				for (const item of parsed.packages) {
					if (typeof item === "string") rawEntries.push(item);
					else if (item && typeof item === "object" && typeof (item as { source?: unknown }).source === "string") {
						rawEntries.push((item as { source: string }).source);
					}
				}
			}
			if (Array.isArray(parsed.extensions)) {
				for (const item of parsed.extensions) {
					if (typeof item === "string") rawEntries.push(item);
				}
			}
			for (const spec of rawEntries) {
				const name = displayNameForExtensionSpec(spec);
				if (!name) continue;
				if (isBiliSource?.(spec)) {
					add(name, "bili", scopeLabel);
					continue;
				}
				let isProvider = false;
				if (!spec.startsWith("npm:") && !spec.startsWith("git:") && !spec.startsWith("https://")) {
					const resolved = isAbsolute(spec) ? spec : resolve(baseDir, spec);
					try {
						const st = statSync(resolved);
						if (st.isFile()) isProvider = detectProviderExtensionFile(resolved);
						else if (st.isDirectory()) {
							const entry = resolvePackageEntryForProviderCheck(resolved);
							if (entry) isProvider = detectProviderExtensionFile(entry);
						}
					} catch {
						// Ignore missing local path.
					}
				}
				add(name, isProvider ? "provider" : "extension", scopeLabel);
			}
		} catch {
			// Ignore unreadable settings.json.
		}
	};

	const scanExtensionsDir = (extDir: string, scopeLabel: string): void => {
		if (!existsSync(extDir)) return;
		let entries: string[];
		try {
			entries = readdirSync(extDir).sort();
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.startsWith(".")) continue;
			const full = join(extDir, entry);
			let st: ReturnType<typeof statSync>;
			try {
				st = statSync(full);
			} catch {
				continue;
			}
			const name = displayNameForExtensionSpec(entry);
			if (!name) continue;
			if (isBiliSource?.(full) || isBiliSource?.(name)) {
				add(name, "bili", scopeLabel);
				continue;
			}
			let isProvider = false;
			if (st.isFile()) {
				isProvider = detectProviderExtensionFile(full);
			} else if (st.isDirectory()) {
				const target = resolvePackageEntryForProviderCheck(full);
				if (target) isProvider = detectProviderExtensionFile(target);
			}
			add(name, isProvider ? "provider" : "extension", scopeLabel);
		}
	};

	scanSettingsFile(join(agentDir, "settings.json"), agentDir, "global");
	scanExtensionsDir(join(agentDir, "extensions"), "global");
	if (projectRoot) {
		scanSettingsFile(join(projectRoot, ".pi", "settings.json"), join(projectRoot, ".pi"), "project");
		scanExtensionsDir(join(projectRoot, ".pi", "extensions"), "project");
	}
	return out;
}
