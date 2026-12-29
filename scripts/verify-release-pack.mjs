#!/usr/bin/env node
/**
 * Shared release artifact verification used by both CI and publish workflows:
 * 1. Smoke-test compiled `dist/rack` without `--experimental-strip-types` and verify bundled prompts.
 * 2. Run `npm pack --dry-run --ignore-scripts --json` and enforce required/forbidden tarball paths.
 */

import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

const REQUIRED_PROMPTS = [
	"dist/prompts/boss.md",
	"dist/prompts/manager.md",
	"dist/prompts/worker.md",
	"dist/prompts/reviewer.md",
	"dist/prompts/explorer.md",
];

const REQUIRED_TARBALL_FILES = [
	"package.json",
	"LICENSE",
	"README.md",
	"README.zh-CN.md",
	"CHANGELOG.md",
	"src/index.ts",
	"dist/rack/rack.js",
	"dist/rack/member-tasks-worker.js",
	...REQUIRED_PROMPTS,
];

const FORBIDDEN_PREFIXES = [".pi/", ".env", "test/"];

function verifyCompiledRack() {
	execFileSync(process.execPath, ["--no-experimental-strip-types", "--check", "dist/rack/rack.js"], {
		cwd: root,
		stdio: "inherit",
	});
	const smoke = [
		'import { existsSync } from "node:fs";',
		'import { runMemberTasksRequest } from "./dist/rack/member-tasks-worker.js";',
		'if (typeof runMemberTasksRequest !== "function") throw new Error("worker missing");',
		`for (const f of ${JSON.stringify(REQUIRED_PROMPTS)}) {`,
		'  if (!existsSync(f)) throw new Error("missing " + f);',
		"}",
		'console.log("dist/rack smoke ok");',
	].join(" ");
	execFileSync(process.execPath, ["--no-experimental-strip-types", "-e", smoke], {
		cwd: root,
		stdio: "inherit",
	});
}

function verifyTarball() {
	const raw = execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {
		cwd: root,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "inherit"],
		env: {
			...process.env,
			npm_config_cache: process.env.npm_config_cache || join(tmpdir(), "ordon-npm-pack-cache"),
		},
	});
	const parsed = JSON.parse(raw);
	const pkg = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
	if (!pkg || !Array.isArray(pkg.files)) {
		throw new Error("unexpected npm pack --json output");
	}
	const paths = new Set(pkg.files.map((entry) => entry.path));
	const missing = REQUIRED_TARBALL_FILES.filter((file) => !paths.has(file));
	if (missing.length > 0) {
		throw new Error(`missing required tarball files: ${missing.join(", ")}`);
	}
	const forbidden = [...paths].filter((file) => FORBIDDEN_PREFIXES.some((prefix) => file.startsWith(prefix)));
	if (forbidden.length > 0) {
		throw new Error(`unexpected tarball files: ${forbidden.slice(0, 10).join(", ")}`);
	}
	console.log(`npm pack verified: ${pkg.files.length} files, ${pkg.size} bytes`);
}

verifyCompiledRack();
verifyTarball();
