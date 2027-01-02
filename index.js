import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import distDefault, { parseOrdonCommand, runOrdonCommand } from "./dist/index.js";

export { parseOrdonCommand, runOrdonCommand };

const EXTENSION_ROOT = dirname(fileURLToPath(import.meta.url));
const BUILD_META_PATH = join(EXTENSION_ROOT, "dist", "project", "build-meta.json");

function readCurrentBuildId(rootDir = EXTENSION_ROOT) {
	const metaPath = rootDir === EXTENSION_ROOT ? BUILD_META_PATH : join(rootDir, "dist", "project", "build-meta.json");
	try {
		if (!existsSync(metaPath)) return undefined;
		const parsed = JSON.parse(readFileSync(metaPath, "utf8"));
		return typeof parsed?.buildId === "string" && parsed.buildId.trim() ? parsed.buildId.trim() : undefined;
	} catch {
		return undefined;
	}
}

const INITIAL_BUILD_ID = readCurrentBuildId();
const HOT_STAGE_PARENT = join(tmpdir(), `ordon-hot-${process.pid}`);
let cleanupRegistered = false;
let lastStagedBuildId;
let lastStagedFactory;

function ensureExitCleanup() {
	if (cleanupRegistered) return;
	cleanupRegistered = true;
	process.once("exit", () => {
		try {
			rmSync(HOT_STAGE_PARENT, { recursive: true, force: true });
		} catch {
			// Best-effort temp cleanup on process exit.
		}
	});
}

/**
 * Stage a rebuilt `dist/` tree under a unique file URL so Node's immutable V8 native ESM module map
 * evaluates the entire updated Host + TUI module graph freshly on Pi `/reload` (instead of serving
 * stale in-memory `dist/*.js` modules while child `rack.js` processes run newer code).
 *
 * Zero overhead on normal startup or `/reload` without a rebuild (`currentBuildId === INITIAL_BUILD_ID`).
 */
export async function loadHotReloadableFactory(rootDir = EXTENSION_ROOT) {
	const currentBuildId = readCurrentBuildId(rootDir);
	if (rootDir === EXTENSION_ROOT && (!currentBuildId || currentBuildId === INITIAL_BUILD_ID)) {
		return distDefault;
	}
	const safeBuildId = (currentBuildId ?? `reload-${Date.now().toString(36)}`).replace(/[^a-zA-Z0-9._-]/g, "_");
	if (rootDir === EXTENSION_ROOT && lastStagedBuildId === safeBuildId && lastStagedFactory) {
		return lastStagedFactory;
	}
	ensureExitCleanup();
	const stageRoot = join(HOT_STAGE_PARENT, safeBuildId);
	if (!existsSync(join(stageRoot, "dist", "index.js"))) {
		mkdirSync(HOT_STAGE_PARENT, { recursive: true });
		for (const sibling of readdirSync(HOT_STAGE_PARENT)) {
			if (sibling === safeBuildId) continue;
			try {
				rmSync(join(HOT_STAGE_PARENT, sibling), { recursive: true, force: true });
			} catch {
				// Ignore busy older generation.
			}
		}
		mkdirSync(stageRoot, { recursive: true });
		cpSync(join(rootDir, "package.json"), join(stageRoot, "package.json"));
		cpSync(join(rootDir, "dist"), join(stageRoot, "dist"), { recursive: true });
		const srcNodeModules = join(rootDir, "node_modules");
		const dstNodeModules = join(stageRoot, "node_modules");
		if (existsSync(srcNodeModules) && !existsSync(dstNodeModules)) {
			symlinkSync(srcNodeModules, dstNodeModules, process.platform === "win32" ? "junction" : "dir");
		}
	}
	if (rootDir === EXTENSION_ROOT) {
		globalThis.__piOrdonCanonicalExtensionRoot = rootDir;
	}
	const mod = await import(pathToFileURL(join(stageRoot, "dist", "index.js")).href);
	const factory = typeof mod.default === "function" ? mod.default : distDefault;
	if (rootDir === EXTENSION_ROOT) {
		lastStagedBuildId = safeBuildId;
		lastStagedFactory = factory;
	}
	return factory;
}

export default async function ordonExtensionEntry(pi) {
	try {
		const factory = await loadHotReloadableFactory();
		return await factory(pi);
	} catch {
		return await distDefault(pi);
	}
}
