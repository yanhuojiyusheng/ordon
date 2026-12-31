/**
 * CI workflow & repository hygiene contract tests:
 * pins third-party GitHub Actions to full 40-hex SHAs, guards least-privilege permissions,
 * concurrency, aggregate gate completeness, release-pack deduplication, macOS OS test list
 * integrity, and bare-checkout hygiene checks (`check-repo-hygiene.mjs`).
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkRepoHygiene, MAX_TRACKED_BLOB_BYTES } from "../../scripts/check-repo-hygiene.mjs";
import { classifyChanges, isDocsOnlyPath } from "../../scripts/ci/classify-changes.mjs";
import { evaluateRequiredResults } from "../../scripts/ci/required-results.mjs";
import { MACOS_OS_TEST_FILES } from "../../scripts/test-macos-os.mjs";
import { WINDOWS_OS_TEST_FILES } from "../../scripts/test-windows-os.mjs";
import { trackTempDir } from "../helpers/fixture.ts";

const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const workflowsDir = join(repoRoot, ".github", "workflows");
const actionsDir = join(repoRoot, ".github", "actions");

function listWorkflowFiles(): string[] {
	return readdirSync(workflowsDir)
		.filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
		.sort()
		.map((name) => join(workflowsDir, name));
}

function listActionFiles(): string[] {
	if (!existsSync(actionsDir)) return [];
	const out: string[] = [];
	for (const entry of readdirSync(actionsDir, { withFileTypes: true })) {
		if (!entry.isDirectory()) continue;
		for (const file of ["action.yml", "action.yaml"]) {
			const candidate = join(actionsDir, entry.name, file);
			if (existsSync(candidate)) out.push(candidate);
		}
	}
	return out.sort();
}

/** Extract top-level job IDs declared under `jobs:` in a workflow YAML file. */
function parseTopLevelJobIds(yaml: string): string[] {
	const lines = yaml.split(/\r?\n/);
	const jobsIdx = lines.findIndex((line) => /^jobs:\s*$/.test(line));
	if (jobsIdx === -1) return [];
	const ids: string[] = [];
	for (let i = jobsIdx + 1; i < lines.length; i += 1) {
		const line = lines[i]!;
		if (/^\S/.test(line) && !line.startsWith("#")) break;
		const match = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
		if (match) ids.push(match[1]!);
	}
	return ids;
}

describe("GitHub Actions workflow contracts", () => {
	it("pins every third-party Action to a 40-hex commit SHA and resolves every local composite action", () => {
		const allFiles = [...listWorkflowFiles(), ...listActionFiles()];
		expect(allFiles.length).toBeGreaterThanOrEqual(5);

		const usesRe = /^\s*(?:-\s*)?uses:\s*([^\s#]+)/;
		const shaPinRe = /^[^@]+@[0-9a-f]{40}$/;

		for (const file of allFiles) {
			const rel = file.slice(repoRoot.length + 1);
			const lines = readFileSync(file, "utf8").split(/\r?\n/);
			for (let i = 0; i < lines.length; i += 1) {
				const match = usesRe.exec(lines[i]!);
				if (!match) continue;
				const target = match[1]!;
				if (target.startsWith("./")) {
					const localPath = resolve(repoRoot, target);
					expect(existsSync(localPath), `${rel}:${i + 1} references missing local action ${target}`).toBe(true);
				} else {
					expect(
						shaPinRe.test(target),
						`${rel}:${i + 1} must pin third-party action to a 40-hex commit SHA, got: ${target}`,
					).toBe(true);
				}
			}
		}
	});

	it("declares explicit permissions, concurrency, and checkout persist-credentials: false across workflows", () => {
		for (const file of listWorkflowFiles()) {
			const rel = file.slice(repoRoot.length + 1);
			const content = readFileSync(file, "utf8");
			expect(/^permissions:/m.test(content), `${rel} must declare explicit top-level permissions`).toBe(true);
			expect(/^concurrency:/m.test(content), `${rel} must declare explicit top-level concurrency`).toBe(true);

			// Every actions/checkout step must disable persisted git credentials.
			const lines = content.split(/\r?\n/);
			for (let i = 0; i < lines.length; i += 1) {
				if (!/uses:\s*actions\/checkout@/.test(lines[i]!)) continue;
				const window = lines.slice(i + 1, i + 8).join("\n");
				expect(window, `${rel}:${i + 1} actions/checkout must set persist-credentials: false`).toContain(
					"persist-credentials: false",
				);
			}
		}
	});

	it("enforces ci.yml security boundaries, aggregate gate coverage, and shared release verification", () => {
		const ci = readFileSync(join(workflowsDir, "ci.yml"), "utf8");
		const macos = readFileSync(join(workflowsDir, "macos.yml"), "utf8");
		const publish = readFileSync(join(workflowsDir, "publish.yml"), "utf8");
		const osv = readFileSync(join(workflowsDir, "osv-scanner.yml"), "utf8");

		// PR-executing CI workflows must stay read-only and never inherit secrets (strip comment lines before checking).
		for (const [label, body] of [
			["ci.yml", ci],
			["macos.yml", macos],
		] as const) {
			const codeOnly = body
				.split(/\r?\n/)
				.filter((line) => !/^\s*#/.test(line))
				.join("\n");
			expect(codeOnly, `${label} must not inherit secrets`).not.toContain("secrets: inherit");
			expect(codeOnly, `${label} must keep read-only permissions`).not.toMatch(/:\s*write\b/);
			expect(body, `${label} must cancel superseded PR runs`).toContain(
				"cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
			);
		}

		// Single aggregate gate must cover every sibling job in ci.yml (macOS runs independently in macos.yml).
		const jobIds = parseTopLevelJobIds(ci);
		expect(jobIds).toContain("all-checks-pass");
		const requiredSiblings = jobIds.filter((id) => id !== "all-checks-pass");
		expect(requiredSiblings).toEqual(["detect", "static-and-build", "unit", "windows-os"]);
		const gateBlock = ci.slice(ci.indexOf("  all-checks-pass:"));
		expect(gateBlock).toContain("if: always()");
		expect(gateBlock).toContain("scripts/ci/required-results.mjs");
		for (const sibling of requiredSiblings) {
			expect(gateBlock, `all-checks-pass must depend on ${sibling}`).toContain(sibling);
		}
		expect(ci).toContain("scripts/ci/classify-changes.mjs");
		expect(ci).toContain("runs-on: windows-latest");
		expect(ci).toContain("pnpm test:windows-os");
		expect(ci).toContain("./.github/actions/check-clean-worktree");

		// Dedicated macOS portability workflow runs pnpm test:macos-os with retry on install and clean-worktree guard.
		expect(parseTopLevelJobIds(macos)).toEqual(["macos-os"]);
		expect(macos).toContain("runs-on: macos-latest");
		expect(macos).toContain("pnpm test:macos-os");
		expect(macos).toContain("./.github/actions/retry");
		expect(macos).toContain("./.github/actions/check-clean-worktree");

		// Both ci.yml and publish.yml delegate dist/rack + tarball verification to the single shared script.
		for (const [label, body] of [
			["ci.yml", ci],
			["publish.yml", publish],
		] as const) {
			expect(body, `${label} must invoke pnpm verify:pack`).toContain("pnpm verify:pack");
			expect(body, `${label} must not duplicate raw npm pack --dry-run logic`).not.toContain("npm pack --dry-run");
			expect(body, `${label} must run scripts/check-repo-hygiene.mjs`).toContain("scripts/check-repo-hygiene.mjs");
			expect(body, `${label} must wrap pnpm install with ./.github/actions/retry`).toContain("./.github/actions/retry");
		}

		// Scheduled lockfile vulnerability scanner scans pnpm-lock.yaml without blocking PRs.
		expect(osv).toContain("--lockfile=pnpm-lock.yaml");
		expect(osv).toContain("fail-on-vuln: false");
		expect(osv).not.toMatch(/^\s*pull_request:/m);

		// Composite action metadata (everything before `runs:`) must never contain `${{ ... }}` expressions:
		// GitHub Actions evaluates expressions inside `description:` where `inputs` is not in scope.
		for (const actionFile of listActionFiles()) {
			const rel = actionFile.slice(repoRoot.length + 1);
			const body = readFileSync(actionFile, "utf8");
			const runsIdx = body.search(/^runs:/m);
			expect(runsIdx, `${rel} must declare runs:`).toBeGreaterThan(0);
			const header = body.slice(0, runsIdx);
			expect(header, `${rel} metadata before runs: must not contain \${{ ... }} expressions`).not.toContain("${{");
		}
	});

	it("keeps the macOS and Windows OS portability suite lists non-empty, unique, and pointing to real test files", () => {
		expect(MACOS_OS_TEST_FILES.length).toBeGreaterThanOrEqual(20);
		expect(new Set(MACOS_OS_TEST_FILES).size).toBe(MACOS_OS_TEST_FILES.length);
		for (const rel of MACOS_OS_TEST_FILES) {
			expect(existsSync(resolve(repoRoot, rel)), `missing macOS OS test file: ${rel}`).toBe(true);
		}

		expect(WINDOWS_OS_TEST_FILES.length).toBeGreaterThanOrEqual(20);
		expect(new Set(WINDOWS_OS_TEST_FILES).size).toBe(WINDOWS_OS_TEST_FILES.length);
		for (const rel of WINDOWS_OS_TEST_FILES) {
			expect(existsSync(resolve(repoRoot, rel)), `missing Windows OS test file: ${rel}`).toBe(true);
		}
	});

	it("classifies docs-only PRs vs code/CI changes fail-open and evaluates aggregate gate results strictly", () => {
		expect(isDocsOnlyPath("README.md")).toBe(true);
		expect(isDocsOnlyPath("docs/guide.md")).toBe(true);
		expect(isDocsOnlyPath("CHANGELOG.md")).toBe(true);
		expect(isDocsOnlyPath("src/index.ts")).toBe(false);
		expect(isDocsOnlyPath(".github/workflows/ci.yml")).toBe(false);

		expect(classifyChanges({ eventName: "push", changedFiles: ["README.md"] }).code).toBe(true);
		expect(classifyChanges({ eventName: "pull_request", changedFiles: null }).code).toBe(true);
		expect(classifyChanges({ eventName: "pull_request", changedFiles: [] }).code).toBe(true);
		expect(classifyChanges({ eventName: "pull_request", changedFiles: ["README.md", "docs/arch.md"] }).code).toBe(false);
		expect(classifyChanges({ eventName: "pull_request", changedFiles: ["README.md", "scripts/build.mjs"] }).code).toBe(true);

		// Code lane requires every job to succeed (even skipped code jobs fail closed).
		expect(
			evaluateRequiredResults(
				{
					detect: { result: "success" },
					"static-and-build": { result: "success" },
					unit: { result: "success" },
					"windows-os": { result: "success" },
				},
				true,
			).ok,
		).toBe(true);
		expect(
			evaluateRequiredResults(
				{
					detect: { result: "success" },
					"static-and-build": { result: "success" },
					unit: { result: "success" },
					"windows-os": { result: "skipped" },
				},
				true,
			).ok,
		).toBe(false);

		// Docs-only lane allows skipped code jobs while still requiring detect + static-and-build and failing on any failure.
		expect(
			evaluateRequiredResults(
				{
					detect: { result: "success" },
					"static-and-build": { result: "success" },
					unit: { result: "skipped" },
					"windows-os": { result: "skipped" },
				},
				false,
			).ok,
		).toBe(true);
		expect(
			evaluateRequiredResults(
				{
					detect: { result: "success" },
					"static-and-build": { result: "failure" },
					unit: { result: "skipped" },
					"windows-os": { result: "skipped" },
				},
				false,
			).ok,
		).toBe(false);
	});
});

describe("repository hygiene guard", () => {
	it("passes on the live repository", () => {
		const res = checkRepoHygiene(repoRoot);
		expect(res.totalFiles).toBeGreaterThan(100);
		expect(res.caseCollisions).toEqual([]);
		expect(res.crlfFiles).toEqual([]);
		expect(res.oversizedFiles).toEqual([]);
	});

	it("catches CRLF text files and oversized blobs in a synthetic git repository", () => {
		const dir = trackTempDir(mkdtempSync(join(tmpdir(), "ordon-hygiene-")));
		execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
		mkdirSync(join(dir, "sub"), { recursive: true });
		writeFileSync(join(dir, "sub", "clean.txt"), "hello\nworld\n", "utf8");
		writeFileSync(join(dir, "sub", "crlf.txt"), "bad\r\nending\r\n", "utf8");
		// Binary file containing a NUL byte plus CRLF bytes must be skipped by the CRLF check.
		writeFileSync(join(dir, "sub", "bin.dat"), Buffer.from([0x00, 0x0d, 0x0a, 0x01]));
		// Oversized binary blob exceeding the 2 MiB cap must still be flagged.
		writeFileSync(join(dir, "sub", "huge.bin"), Buffer.alloc(MAX_TRACKED_BLOB_BYTES + 1, 0x41));
		execFileSync("git", ["add", "-A"], { cwd: dir });

		const res = checkRepoHygiene(dir);
		expect(res.crlfFiles).toEqual(["sub/crlf.txt"]);
		expect(res.oversizedFiles).toEqual([{ file: "sub/huge.bin", bytes: MAX_TRACKED_BLOB_BYTES + 1 }]);
	});
});
