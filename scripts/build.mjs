#!/usr/bin/env node
/**
 * Compile `src/` into `dist/` via `tsconfig.build.json` and copy non-TypeScript runtime prompt
 * templates (`src/prompts/*.md`) so compiled builds (including `dist/rack/rack.js` on non-Amaro
 * Node distributions) load prompt templates without ENOENT.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = join(root, "dist");
const srcPrompts = join(root, "src", "prompts");
const distPrompts = join(distDir, "prompts");
const tscEntry = join(root, "node_modules", "typescript", "bin", "tsc");

rmSync(distDir, { recursive: true, force: true });
execFileSync(process.execPath, [tscEntry, "-p", join(root, "tsconfig.build.json")], {
	cwd: root,
	stdio: "inherit",
});

mkdirSync(distPrompts, { recursive: true });
for (const entry of readdirSync(srcPrompts)) {
	if (!entry.endsWith(".md") || entry === "AGENTS.md") continue;
	copyFileSync(join(srcPrompts, entry), join(distPrompts, entry));
}

// Stamp immutable build identity into `dist/project/build-meta.json` (no machine-local paths) so:
// 1. `captureLoadedRuntimeIdentity()` reports the exact Git commit compiled into `dist/` rather than a later lazy `HEAD`,
// 2. `index.js` detects when `pnpm build` updated `dist/` and stages a fresh native-ESM module graph on Pi `/reload`.
let loadedCommit;
let loadedDirty;
if (existsSync(join(root, ".git"))) {
	const headRes = spawnSync("git", ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
		cwd: root,
		encoding: "utf8",
		timeout: 3_000,
	});
	const sha = (headRes.stdout ?? "").trim();
	if (headRes.status === 0 && /^[0-9a-f]{40,64}$/i.test(sha)) {
		loadedCommit = sha;
		const dirtyRes = spawnSync("git", ["status", "--porcelain", "--untracked-files=no"], {
			cwd: root,
			encoding: "utf8",
			timeout: 3_000,
		});
		if (dirtyRes.status === 0) {
			loadedDirty = Boolean((dirtyRes.stdout ?? "").trim());
		}
	}
}
const buildMeta = {
	buildId: `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
	...(loadedCommit ? { loadedCommit } : {}),
	...(loadedDirty !== undefined ? { loadedDirty } : {}),
};
mkdirSync(join(distDir, "project"), { recursive: true });
writeFileSync(join(distDir, "project", "build-meta.json"), `${JSON.stringify(buildMeta, null, "\t")}\n`, "utf8");
