#!/usr/bin/env node
/**
 * Shared release artifact verification used by both CI and publish workflows:
 * 1. Smoke-test compiled `dist/rack` entries without `--experimental-strip-types`: syntax-check each entry,
 *    verify its relative import dependency closure, verify the worker export and bundled prompts before
 *    importing every entry in a bounded child process (stdin closed so the rack shuts down on EOF), and
 *    confirm the child reached the final completion marker.
 * 2. Run `npm pack --dry-run --ignore-scripts --json` and enforce required/forbidden tarball paths,
 *    including every file in the discovered Rack dependency closure.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { valueImportSpecifiers } from "./check-strip-types.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

export const REQUIRED_PROMPTS = [
	"dist/prompts/boss.md",
	"dist/prompts/member.md",
	"dist/prompts/manager.md",
	"dist/prompts/worker.md",
	"dist/prompts/reviewer.md",
	"dist/prompts/explorer.md",
	"dist/prompts/org-axioms.md",
	"dist/prompts/wf-controls.md",
];

/** Compiled Rack entry points: the spawned rack subprocess and its member-tasks worker thread. */
export const RACK_ENTRIES = ["dist/rack/rack.js", "dist/rack/member-tasks-worker.js"];

export const REQUIRED_TARBALL_FILES = [
	"package.json",
	"index.js",
	"LICENSE",
	"README.md",
	"README.zh-CN.md",
	"CHANGELOG.md",
	"dist/index.js",
	...RACK_ENTRIES,
	...REQUIRED_PROMPTS,
];

const FORBIDDEN_PREFIXES = [".pi/", ".env", "test/", "src/"];

/** Child-process smoke budget: the rack exits immediately because stdin is closed, never waiting on a foreground. */
const RACK_SMOKE_TIMEOUT_MS = 60_000;
const RACK_ENTRY_PROCESS = "dist/rack/rack.js";
const RACK_SMOKE_DONE_MARKER = "rack-smoke-ok";

function toPosix(path) {
	return path.replace(/\\/g, "/");
}

/**
 * Walk every Rack entry's relative import closure and report any missing file.
 * Bare specifiers (Node builtins / peer packages) are validated by the real import smoke below.
 */
export function discoverRackDependencyClosure(rootDir = root, entries = RACK_ENTRIES) {
	const seen = new Set();
	const queue = [];
	const missing = [];
	for (const entry of entries) {
		const abs = resolve(rootDir, entry);
		if (!existsSync(abs)) {
			missing.push(entry);
			continue;
		}
		if (!seen.has(abs)) {
			seen.add(abs);
			queue.push(abs);
		}
	}
	for (let idx = 0; idx < queue.length; idx += 1) {
		const file = queue[idx];
		const source = readFileSync(file, "utf8");
		for (const spec of valueImportSpecifiers(source)) {
			if (!spec.startsWith(".")) continue;
			const target = resolve(dirname(file), spec);
			if (!existsSync(target)) {
				missing.push(`${toPosix(relative(rootDir, file))} -> ${spec}`);
				continue;
			}
			if (!seen.has(target)) {
				seen.add(target);
				queue.push(target);
			}
		}
	}
	return { files: queue.map((file) => toPosix(relative(rootDir, file))), missing };
}

export function verifyCompiledRack(rootDir = root) {
	const entries = [...RACK_ENTRIES];
	for (const entry of ["index.js", "dist/index.js", ...entries]) {
		if (!existsSync(resolve(rootDir, entry))) {
			throw new Error(`missing compiled entry: ${entry}`);
		}
		execFileSync(process.execPath, ["--no-experimental-strip-types", "--check", entry], {
			cwd: rootDir,
			stdio: "inherit",
		});
	}
	const closure = discoverRackDependencyClosure(rootDir, entries);
	if (closure.missing.length > 0) {
		throw new Error(`rack entry dependency chain is missing files: ${closure.missing.join(", ")}`);
	}
	// Validate the worker export and bundled prompts BEFORE the rack entry: a rack that reacts to its closed stdin
	// with process.exit(0) during load must never skip the remaining checks.
	const importOtherEntries = entries
		.filter((entry) => entry !== RACK_ENTRY_PROCESS)
		.map((entry) => `await import(${JSON.stringify(`./${entry}`)});`)
		.join(" ");
	const smoke = [
		'import { existsSync } from "node:fs";',
		'const { runMemberTasksRequest } = await import("./dist/rack/member-tasks-worker.js");',
		'if (typeof runMemberTasksRequest !== "function") throw new Error("worker missing");',
		`for (const f of ${JSON.stringify(REQUIRED_PROMPTS)}) {`,
		'  if (!existsSync(f)) throw new Error("missing " + f);',
		"}",
		importOtherEntries,
		`await import(${JSON.stringify(`./${RACK_ENTRY_PROCESS}`)});`,
		`process.stderr.write(${JSON.stringify(`${RACK_SMOKE_DONE_MARKER}\n`)});`,
	].join(" ");
	const result = spawnSync(process.execPath, ["--no-experimental-strip-types", "-e", smoke], {
		cwd: rootDir,
		// Closed stdin makes a successfully imported rack shut down on EOF instead of waiting for foreground frames.
		stdio: ["ignore", "pipe", "pipe"],
		timeout: RACK_SMOKE_TIMEOUT_MS,
		encoding: "utf8",
	});
	if (result.error) throw result.error;
	const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
	if (result.status !== 0) {
		throw new Error(`dist/rack smoke failed (exit ${result.status ?? "null"}): ${output.trim()}`);
	}
	if (!output.includes(RACK_SMOKE_DONE_MARKER)) {
		throw new Error("dist/rack smoke exited before completing all checks");
	}
	console.log("dist/rack smoke ok");
}

/** Validate the packed file list against required/forbidden contracts and the Rack dependency closure. */
export function validateTarballPaths(paths, rootDir = root) {
	const pathSet = paths instanceof Set ? paths : new Set(paths);
	const missing = REQUIRED_TARBALL_FILES.filter((file) => !pathSet.has(file));
	if (missing.length > 0) {
		throw new Error(`missing required tarball files: ${missing.join(", ")}`);
	}
	const forbidden = [...pathSet].filter((file) => FORBIDDEN_PREFIXES.some((prefix) => file.startsWith(prefix)));
	if (forbidden.length > 0) {
		throw new Error(`unexpected tarball files: ${forbidden.slice(0, 10).join(", ")}`);
	}
	const closure = discoverRackDependencyClosure(rootDir, RACK_ENTRIES);
	if (closure.missing.length > 0) {
		throw new Error(`rack dependency chain is missing files: ${closure.missing.join(", ")}`);
	}
	const missingDependencies = closure.files.filter((file) => !pathSet.has(file));
	if (missingDependencies.length > 0) {
		throw new Error(`tarball is missing rack dependency files: ${missingDependencies.join(", ")}`);
	}
}

export function verifyTarball(rootDir = root) {
	const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
	const raw = execFileSync(npmCmd, ["pack", "--dry-run", "--ignore-scripts", "--json"], {
		cwd: rootDir,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "inherit"],
		...(process.platform === "win32" ? { shell: true } : {}),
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
	validateTarballPaths(paths, rootDir);
	console.log(`npm pack verified: ${pkg.files.length} files, ${pkg.size} bytes`);
}

const invokedPath = process.argv[1];
const isMain =
	import.meta.main ??
	(Boolean(invokedPath) && existsSync(invokedPath) && realpathSync(invokedPath) === fileURLToPath(import.meta.url));
if (isMain) {
	verifyCompiledRack();
	verifyTarball();
}
