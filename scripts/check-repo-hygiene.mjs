#!/usr/bin/env node
/**
 * Bare-checkout repository hygiene guard (requires only Node + Git, no `node_modules`):
 * 1. Rejects case-colliding tracked paths (breaks clones on case-insensitive macOS/Windows filesystems).
 * 2. Rejects tracked text files stored with CRLF line endings (causes dirty worktrees on fresh checkouts).
 * 3. Rejects unexpectedly large tracked blobs (> 2 MiB) to stop accidental binary/log commits.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_TRACKED_BLOB_BYTES = 2 * 1024 * 1024;

export function checkRepoHygiene(rootDir) {
	const files = execFileSync("git", ["ls-files", "-z"], {
		cwd: rootDir,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	})
		.split("\0")
		.filter(Boolean);

	const lowerMap = new Map();
	const caseCollisions = [];
	const crlfFiles = [];
	const oversizedFiles = [];

	for (const rel of files) {
		const lower = rel.toLowerCase();
		const prev = lowerMap.get(lower);
		if (prev !== undefined) {
			caseCollisions.push([prev, rel]);
		} else {
			lowerMap.set(lower, rel);
		}

		const abs = resolve(rootDir, rel);
		if (!existsSync(abs)) continue;
		const st = statSync(abs);
		if (!st.isFile()) continue;
		if (st.size > MAX_TRACKED_BLOB_BYTES) {
			oversizedFiles.push({ file: rel, bytes: st.size });
		}
		const buf = readFileSync(abs);
		if (buf.includes(0)) continue; // Skip binary files.
		if (buf.includes("\r\n")) {
			crlfFiles.push(rel);
		}
	}

	return { totalFiles: files.length, caseCollisions, crlfFiles, oversizedFiles };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
	const rootDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
	const result = checkRepoHygiene(rootDir);
	const errors = [];
	if (result.caseCollisions.length > 0) {
		errors.push(
			`Case-colliding tracked paths (${result.caseCollisions.length}): ${result.caseCollisions.map(([a, b]) => `${a} <-> ${b}`).join(", ")}`,
		);
	}
	if (result.crlfFiles.length > 0) {
		errors.push(`Tracked text files with CRLF line endings (${result.crlfFiles.length}): ${result.crlfFiles.slice(0, 15).join(", ")}`);
	}
	if (result.oversizedFiles.length > 0) {
		errors.push(
			`Oversized tracked files > ${MAX_TRACKED_BLOB_BYTES} bytes: ${result.oversizedFiles.map((x) => `${x.file} (${x.bytes}B)`).join(", ")}`,
		);
	}
	if (errors.length > 0) {
		for (const msg of errors) console.error(`repo-hygiene: FAIL: ${msg}`);
		process.exit(1);
	}
	console.log(`repo-hygiene: ok (${result.totalFiles} tracked files: 0 case collisions, 0 CRLF, 0 oversized blobs)`);
}
