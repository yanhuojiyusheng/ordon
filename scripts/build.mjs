#!/usr/bin/env node
/**
 * Compile `src/` into `dist/` via `tsconfig.build.json` and copy non-TypeScript runtime prompt
 * templates (`src/prompts/*.md`) so compiled builds (including `dist/rack/rack.js` on non-Amaro
 * Node distributions) load prompt templates without ENOENT.
 */

import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = join(root, "dist");
const srcPrompts = join(root, "src", "prompts");
const distPrompts = join(distDir, "prompts");
const tscBin = join(root, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc");

rmSync(distDir, { recursive: true, force: true });
execFileSync(tscBin, ["-p", join(root, "tsconfig.build.json")], {
	cwd: root,
	stdio: "inherit",
});

mkdirSync(distPrompts, { recursive: true });
for (const entry of readdirSync(srcPrompts)) {
	if (!entry.endsWith(".md") || entry === "AGENTS.md") continue;
	copyFileSync(join(srcPrompts, entry), join(distPrompts, entry));
}
