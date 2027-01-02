/**
 * Process-level runtime version & source-checkout drift introspection.
 *
 * Strictly strip-types safe (zero heavy dependencies; relative value imports keep the `.ts` suffix)
 * so both Host (`src/workflow/graph-query.ts`) and Rack (`src/rack/member-tasks.ts`) report the exact
 * extension version and commit loaded into their own Node process, compared strictly against the
 * extension's own source checkout `HEAD` (never assuming the user's project workspace is the same repo).
 *
 * For packaged npm installs (no `.git` ancestor above the extension root), Git is never invoked and
 * `drifted` is always `false`.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sanitizedGitEnv } from "./git-env.ts";

const GIT_PROBE_TIMEOUT_MS = 3_000;
const LIVE_HEAD_CACHE_TTL_MS = 2_000;

export type RuntimeDriftState = "same" | "ahead" | "behind" | "diverged" | "unknown";

export interface LoadedRuntimeIdentity {
	packageVersion: string;
	loadedFrom: "src" | "dist";
	extensionRoot: string;
	extensionRepoRoot?: string;
	loadedCommit?: string;
	loadedDirty?: boolean;
}

export interface RuntimeVersionSnapshot {
	packageVersion: string;
	loadedFrom: "src" | "dist";
	loadedCommit?: string;
	loadedDirty?: boolean;
	sourceHead?: string;
	drifted: boolean;
	driftState?: RuntimeDriftState;
	aheadCommits?: number;
	behindCommits?: number;
	summary: string;
}

function runGitProbe(cwd: string, args: readonly string[]): string | undefined {
	try {
		const res = spawnSync("git", args, {
			cwd,
			env: sanitizedGitEnv(),
			encoding: "utf8",
			timeout: GIT_PROBE_TIMEOUT_MS,
		});
		if (res.status !== 0) return undefined;
		const out = (res.stdout ?? "").trim();
		return out || undefined;
	} catch {
		return undefined;
	}
}

function hasExtensionGitDir(extensionRoot: string): boolean {
	// Only treat the extension's own root as a source checkout (never walk upward into `$HOME/.git` dotfiles repos).
	return existsSync(join(resolve(extensionRoot), ".git"));
}

function readPackageVersion(extensionRoot: string): string {
	try {
		const raw = readFileSync(join(extensionRoot, "package.json"), "utf8");
		const parsed = JSON.parse(raw) as { version?: unknown };
		if (typeof parsed.version === "string" && parsed.version.trim()) {
			return parsed.version.trim();
		}
	} catch {
		// Fallback to unknown version.
	}
	return "unknown";
}

interface BuildMetaRecord {
	buildId?: string;
	loadedCommit?: string;
	loadedDirty?: boolean;
}

const hotReloadGlobal = globalThis as typeof globalThis & {
	__piOrdonCanonicalExtensionRoot?: string;
};

function readDistBuildMeta(candidatePaths: readonly string[]): BuildMetaRecord | undefined {
	for (const metaPath of candidatePaths) {
		if (!existsSync(metaPath)) continue;
		try {
			const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
			const loadedCommit =
				typeof parsed.loadedCommit === "string" && /^[0-9a-f]{40,64}$/i.test(parsed.loadedCommit.trim())
					? parsed.loadedCommit.trim()
					: undefined;
			const loadedDirty = typeof parsed.loadedDirty === "boolean" ? parsed.loadedDirty : undefined;
			const buildId = typeof parsed.buildId === "string" && parsed.buildId.trim() ? parsed.buildId.trim() : undefined;
			return {
				...(buildId ? { buildId } : {}),
				...(loadedCommit ? { loadedCommit } : {}),
				...(loadedDirty !== undefined ? { loadedDirty } : {}),
			};
		} catch {
			// Ignore malformed build metadata and fall back to git probe.
		}
	}
	return undefined;
}

/**
 * Capture the extension's loaded version and Git commit once from a module URL or directory.
 * Exported so unit tests can exercise arbitrary temporary repositories without mocking.
 */
export function captureLoadedRuntimeIdentity(options?: {
	moduleUrl?: string;
	extensionRoot?: string;
	loadedFrom?: "src" | "dist";
}): LoadedRuntimeIdentity {
	let extensionRoot = options?.extensionRoot;
	let loadedFrom = options?.loadedFrom;
	const selfFilePath = fileURLToPath(options?.moduleUrl ?? import.meta.url);
	if (!extensionRoot) {
		// `<root>/src/project/runtime-version.ts` or `<root>/dist/project/runtime-version.js`
		const inferredRoot = resolve(dirname(selfFilePath), "..", "..");
		const canonicalOverride =
			options?.moduleUrl === undefined ? hotReloadGlobal.__piOrdonCanonicalExtensionRoot : undefined;
		extensionRoot =
			!hasExtensionGitDir(inferredRoot) && canonicalOverride && hasExtensionGitDir(canonicalOverride)
				? canonicalOverride
				: inferredRoot;
		if (!loadedFrom) {
			const normalized = selfFilePath.replace(/\\/g, "/");
			loadedFrom = normalized.includes("/dist/") ? "dist" : "src";
		}
	}
	const effectiveLoadedFrom: "src" | "dist" = loadedFrom ?? "src";
	const packageVersion = readPackageVersion(extensionRoot);
	if (!hasExtensionGitDir(extensionRoot)) {
		return { packageVersion, loadedFrom: effectiveLoadedFrom, extensionRoot };
	}
	const extensionRepoRoot = runGitProbe(extensionRoot, ["rev-parse", "--show-toplevel"]);
	if (!extensionRepoRoot) {
		return { packageVersion, loadedFrom: effectiveLoadedFrom, extensionRoot };
	}
	if (effectiveLoadedFrom === "dist") {
		const metaCandidates = options?.extensionRoot
			? [join(extensionRoot, "dist", "project", "build-meta.json")]
			: [join(dirname(selfFilePath), "build-meta.json"), join(extensionRoot, "dist", "project", "build-meta.json")];
		const stamped = readDistBuildMeta(metaCandidates);
		if (stamped?.loadedCommit) {
			return {
				packageVersion,
				loadedFrom: effectiveLoadedFrom,
				extensionRoot,
				extensionRepoRoot,
				loadedCommit: stamped.loadedCommit,
				...(stamped.loadedDirty !== undefined ? { loadedDirty: stamped.loadedDirty } : {}),
			};
		}
	}
	const loadedCommit = runGitProbe(extensionRepoRoot, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
	if (!loadedCommit) {
		return { packageVersion, loadedFrom: effectiveLoadedFrom, extensionRoot, extensionRepoRoot };
	}
	const dirtyCheck = spawnSync("git", ["status", "--porcelain", "--untracked-files=no"], {
		cwd: extensionRepoRoot,
		env: sanitizedGitEnv(),
		encoding: "utf8",
		timeout: GIT_PROBE_TIMEOUT_MS,
	});
	const loadedDirty = dirtyCheck.status === 0 ? Boolean((dirtyCheck.stdout ?? "").trim()) : undefined;
	return {
		packageVersion,
		loadedFrom: effectiveLoadedFrom,
		extensionRoot,
		extensionRepoRoot,
		loadedCommit,
		...(loadedDirty !== undefined ? { loadedDirty } : {}),
	};
}

let cachedLoadedRuntimeIdentity: LoadedRuntimeIdentity | undefined;

/** Lazily capture the process-wide loaded runtime identity on first inspection (zero Git probes at module import time). */
export function getLoadedRuntimeIdentity(): LoadedRuntimeIdentity {
	if (!cachedLoadedRuntimeIdentity) {
		cachedLoadedRuntimeIdentity = captureLoadedRuntimeIdentity();
	}
	return cachedLoadedRuntimeIdentity;
}

/** Lazy process-wide immutable identity proxy (zero work at import; materializes once on first property read). */
export const LOADED_RUNTIME_IDENTITY: LoadedRuntimeIdentity = new Proxy({} as LoadedRuntimeIdentity, {
	get(_target, prop, receiver) {
		return Reflect.get(getLoadedRuntimeIdentity(), prop, receiver);
	},
	has(_target, prop) {
		return Reflect.has(getLoadedRuntimeIdentity(), prop);
	},
	ownKeys() {
		return Reflect.ownKeys(getLoadedRuntimeIdentity());
	},
	getOwnPropertyDescriptor(_target, prop) {
		const desc = Object.getOwnPropertyDescriptor(getLoadedRuntimeIdentity(), prop);
		return desc ? { ...desc, configurable: true } : undefined;
	},
});

let cachedLiveInspect:
	| { key: string; at: number; snapshot: RuntimeVersionSnapshot }
	| undefined;

export function formatRuntimeDriftDelta(snap: Pick<RuntimeVersionSnapshot, "driftState" | "aheadCommits" | "behindCommits">): string {
	const ahead = snap.aheadCommits ?? 0;
	const behind = snap.behindCommits ?? 0;
	if (snap.driftState === "ahead") return `+${ahead} ${ahead === 1 ? "commit" : "commits"}`;
	if (snap.driftState === "behind") return `-${behind} ${behind === 1 ? "commit" : "commits"}`;
	if (snap.driftState === "diverged") return `+${ahead}/-${behind} commits`;
	if (snap.driftState === "same") return "0 commits";
	return "unknown";
}

/**
 * Compare the process's loaded runtime commit against the current `HEAD` of its own extension source repository.
 * Purely objective: never assumes the user's workspace is the extension repository, and never triggers reloads.
 */
export function inspectRuntimeVersion(
	identity: LoadedRuntimeIdentity = getLoadedRuntimeIdentity(),
	options: { fresh?: boolean } = {},
): RuntimeVersionSnapshot {
	const { packageVersion, loadedFrom, extensionRepoRoot, loadedCommit, loadedDirty } = identity;
	if (!extensionRepoRoot || !loadedCommit) {
		return {
			packageVersion,
			loadedFrom,
			drifted: false,
			summary: `v${packageVersion} (${loadedFrom})`,
		};
	}

	const cacheKey = `${extensionRepoRoot}\0${loadedCommit}\0${packageVersion}\0${loadedFrom}`;
	const now = Date.now();
	if (!options.fresh && cachedLiveInspect && cachedLiveInspect.key === cacheKey && now - cachedLiveInspect.at < LIVE_HEAD_CACHE_TTL_MS) {
		return cachedLiveInspect.snapshot;
	}

	const loadedShort = loadedCommit.slice(0, 8);
	const dirtyTag = loadedDirty ? ", dirty at load" : "";
	const sourceHead = runGitProbe(extensionRepoRoot, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
	let snapshot: RuntimeVersionSnapshot;
	if (!sourceHead) {
		snapshot = {
			packageVersion,
			loadedFrom,
			loadedCommit,
			...(loadedDirty !== undefined ? { loadedDirty } : {}),
			drifted: false,
			driftState: "unknown",
			summary: `loaded ${loadedShort} (v${packageVersion}, ${loadedFrom}${dirtyTag}; source HEAD unknown)`,
		};
	} else if (sourceHead === loadedCommit) {
		snapshot = {
			packageVersion,
			loadedFrom,
			loadedCommit,
			...(loadedDirty !== undefined ? { loadedDirty } : {}),
			sourceHead,
			drifted: false,
			driftState: "same",
			aheadCommits: 0,
			behindCommits: 0,
			summary: `${loadedShort} (v${packageVersion}, ${loadedFrom}${dirtyTag})`,
		};
	} else {
		const headShort = sourceHead.slice(0, 8);
		const countRaw = runGitProbe(extensionRepoRoot, ["rev-list", "--left-right", "--count", `${loadedCommit}...${sourceHead}`]);
		const parts = countRaw ? countRaw.split(/\s+/) : [];
		const behind = parts.length === 2 ? Number(parts[0]) : Number.NaN;
		const ahead = parts.length === 2 ? Number(parts[1]) : Number.NaN;
		let driftState: RuntimeDriftState = "unknown";
		let aheadCommits: number | undefined;
		let behindCommits: number | undefined;
		if (Number.isFinite(behind) && behind >= 0 && Number.isFinite(ahead) && ahead >= 0) {
			aheadCommits = ahead;
			behindCommits = behind;
			if (ahead > 0 && behind === 0) driftState = "ahead";
			else if (ahead === 0 && behind > 0) driftState = "behind";
			else if (ahead > 0 && behind > 0) driftState = "diverged";
		}
		const delta = formatRuntimeDriftDelta({ driftState, aheadCommits, behindCommits });
		snapshot = {
			packageVersion,
			loadedFrom,
			loadedCommit,
			...(loadedDirty !== undefined ? { loadedDirty } : {}),
			sourceHead,
			drifted: true,
			driftState,
			...(aheadCommits !== undefined ? { aheadCommits } : {}),
			...(behindCommits !== undefined ? { behindCommits } : {}),
			summary: `loaded ${loadedShort} (v${packageVersion}, ${loadedFrom}${dirtyTag}) · source HEAD ${headShort} · drift ${delta}`,
		};
	}

	cachedLiveInspect = { key: cacheKey, at: now, snapshot };
	return snapshot;
}

/** Single-line objective notice emitted on `get_wf` overview ONLY when `snap.drifted === true`. */
export function formatRuntimeDriftNotice(snap: RuntimeVersionSnapshot): string | undefined {
	if (!snap.drifted) return undefined;
	return `[RUNTIME] ${snap.summary}`;
}
