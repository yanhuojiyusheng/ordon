#!/usr/bin/env node
/**
 * Fail-open CI change classifier.
 *
 * - Non-PR events (`push`, `workflow_dispatch`, etc.) always enable `code=true`.
 * - Empty or unavailable diffs fail open (`code=true`).
 * - Any changed file outside `docs/`, `README.md`, `README.zh-CN.md`, `CHANGELOG.md`, and `LICENSE`
 *   (including `.github/**`, `scripts/**`, `package.json`, `src/**`, `test/**`) enables `code=true`.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DOCS_ONLY_EXACT = new Set(["README.md", "README.zh-CN.md", "CHANGELOG.md", "LICENSE"]);

/** Whether `filePath` is strictly documentation/changelog/license metadata. */
export function isDocsOnlyPath(filePath) {
	const normalized = String(filePath ?? "")
		.replaceAll("\\", "/")
		.replace(/^\.\//, "");
	if (!normalized) return false;
	if (DOCS_ONLY_EXACT.has(normalized)) return true;
	return normalized.startsWith("docs/");
}

/**
 * Classify whether code/CI test lanes must run.
 * Always fails open (`code: true`) on non-PR events or missing diffs.
 */
export function classifyChanges({ eventName, changedFiles }) {
	if (eventName !== "pull_request") {
		return { code: true, reason: `non-PR event (${eventName || "unknown"})` };
	}
	if (!Array.isArray(changedFiles) || changedFiles.length === 0) {
		return { code: true, reason: "empty or unavailable diff (fail-open)" };
	}
	const nonDocs = changedFiles.filter((file) => !isDocsOnlyPath(file));
	if (nonDocs.length === 0) {
		return {
			code: false,
			reason: `docs-only diff (${changedFiles.length} file(s))`,
		};
	}
	return {
		code: true,
		reason: `${nonDocs.length}/${changedFiles.length} file(s) affect code/CI`,
	};
}

function readChangedFilesFromGit(baseSha, headSha) {
	try {
		const args =
			baseSha && headSha
				? ["diff", "--name-only", `${baseSha}...${headSha}`]
				: ["diff", "--name-only", "HEAD^1", "HEAD"];
		const raw = execFileSync("git", args, {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return raw
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean);
	} catch {
		return null;
	}
}

function canonical(file) {
	const abs = resolve(file);
	try {
		return realpathSync.native(abs);
	} catch {
		return abs;
	}
}

const isEntrypoint =
	process.argv[1] !== undefined && canonical(process.argv[1]) === canonical(fileURLToPath(import.meta.url));

if (isEntrypoint) {
	const eventName = process.env.GITHUB_EVENT_NAME ?? "";
	const baseSha = process.env.PR_BASE_SHA ?? "";
	const headSha = process.env.PR_HEAD_SHA ?? "";
	const changedFiles = eventName === "pull_request" ? readChangedFilesFromGit(baseSha, headSha) : null;
	const lanes = classifyChanges({ eventName, changedFiles });
	const outputPath = process.env.GITHUB_OUTPUT;
	if (outputPath) {
		appendFileSync(outputPath, `code=${lanes.code ? "true" : "false"}\n`, "utf8");
	}
	process.stdout.write(`detect: code=${lanes.code} (${lanes.reason})\n`);
}
