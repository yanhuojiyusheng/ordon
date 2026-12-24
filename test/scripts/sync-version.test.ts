import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { VERSION } from "../../src/extension/steward.js";
// @ts-expect-error ESM script without .d.ts declaration
import { promoteChangelog, readRootVersion, SEMVER_RE, syncVersion } from "../../scripts/sync-version.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const syncScript = join(root, "scripts/sync-version.mjs");
const tmpDirs: string[] = [];

afterEach(() => {
	for (const dir of tmpDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function runSync(args: string[]): { ok: boolean; output: string } {
	try {
		const stdout = execFileSync(process.execPath, [syncScript, ...args], {
			cwd: root,
			encoding: "utf8",
			stdio: "pipe",
		});
		return { ok: true, output: stdout };
	} catch (error) {
		const failed = error as Error & { stdout?: string; stderr?: string };
		return { ok: false, output: `${failed.stdout ?? ""}${failed.stderr ?? ""}` };
	}
}

function makeFixture(pkgVersion: string, readmeEn: string, readmeZh: string): string {
	const dir = mkdtempSync(join(tmpdir(), "steward-sync-version-"));
	tmpDirs.push(dir);
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "pi-steward", version: pkgVersion }, null, 2));
	writeFileSync(join(dir, "README.md"), readmeEn, "utf8");
	writeFileSync(join(dir, "README.zh-CN.md"), readmeZh, "utf8");
	return dir;
}

describe("single-source version management", () => {
	it("derives steward.ts VERSION directly from package.json", () => {
		const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
		expect(VERSION).toBe(pkg.version);
	});

	it("syncs README.md and README.zh-CN.md to package.json and stays idempotent", () => {
		const dir = makeFixture(
			"1.2.3-rc.1",
			"# pi-steward\n\nStatus: **v0.7.0** — English summary.\n",
			"# pi-steward\n\nStatus: **v0.6.9** — Localized summary.\n",
		);

		const drift = runSync(["--check", "--root", dir]);
		expect(drift.ok).toBe(false);
		expect(drift.output).toContain("README.md");
		expect(drift.output).toContain("README.zh-CN.md");

		const synced = runSync(["--root", dir]);
		expect(synced.ok).toBe(true);
		expect(synced.output).toContain("synced v1.2.3-rc.1");
		expect(readFileSync(join(dir, "README.md"), "utf8")).toContain("Status: **v1.2.3-rc.1** — English summary.");
		expect(readFileSync(join(dir, "README.zh-CN.md"), "utf8")).toContain("Status: **v1.2.3-rc.1** — Localized summary.");

		const checkAfter = runSync(["--check", "--root", dir]);
		expect(checkAfter.ok).toBe(true);
		expect(checkAfter.output).toContain("v1.2.3-rc.1");

		const secondSync = runSync(["--root", dir]);
		expect(secondSync.ok).toBe(true);
		expect(secondSync.output).toContain("already synced");

		const shownSynced = runSync(["--show", "--root", dir]);
		expect(shownSynced.ok).toBe(true);
		expect(shownSynced.output.trim()).toBe("v1.2.3-rc.1 (package.json, README.md, README.zh-CN.md in sync)");

		writeFileSync(join(dir, "README.md"), "# pi-steward\n\nStatus: **v0.7.0** — drifted.\n", "utf8");
		const shownDrifted = runSync(["--show", "--root", dir]);
		expect(shownDrifted.ok).toBe(true);
		expect(shownDrifted.output.trim()).toContain("v1.2.3-rc.1 (package.json; drift: README.md=v0.7.0");
	});

	it("fails closed when a README is missing its status version marker or package.json has an invalid version", () => {
		const missingMarker = makeFixture("0.7.2", "# pi-steward\n\nNo status badge here.\n", "Status: **v0.7.1**\n");
		const resMissing = runSync(["--root", missingMarker]);
		expect(resMissing.ok).toBe(false);
		expect(resMissing.output).toContain("README.md");

		const invalidPkg = makeFixture("not-a-semver", "Status: **v0.7.1**\n", "Status: **v0.7.1**\n");
		const resInvalid = runSync(["--root", invalidPkg]);
		expect(resInvalid.ok).toBe(false);
		expect(resInvalid.output).toContain("Invalid or missing semver");
	});

	it("accepts exactly SemVer 2.0.0 strings", () => {
		const valid = [
			"0.0.0",
			"1.2.3",
			"10.20.30",
			"1.2.3-0",
			"1.2.3-rc.1",
			"1.2.3-0.3.7",
			"1.2.3-x.7.z.92",
			"1.2.3-alpha-1",
			"1.2.3-01a",
			"1.2.3--",
			"1.2.3+20130313144700",
			"1.2.3+001",
			"1.2.3+build-a",
			"1.2.3-beta+exp.sha.5114f85",
			"1.0.0-rc.1+build.1",
		];
		for (const version of valid) {
			expect(SEMVER_RE.test(version), version).toBe(true);
		}
		const invalid = [
			"01.2.3",
			"1.02.3",
			"1.2.03",
			"1.2.3-01",
			"1.2.3-0.01",
			"1.2.3-01.2",
			"1.2.3+foo..bar",
			"1.2.3+foo.",
			"1.2.3+001..002",
			"1.2.3-.",
			"1.2.3-rc..1",
			"1.2.3-",
			"1.2.3+",
			"1.2.3-+build",
			"1.2",
			"1.2.3.4",
			"v1.2.3",
			"1.2.3 ",
			"1.2.3+a_b",
			"1.2.3-rc_1",
			"",
		];
		for (const version of invalid) {
			expect(SEMVER_RE.test(version), version).toBe(false);
		}
	});

	it("fails closed on non-SemVer package.json versions and README markers", () => {
		for (const bad of ["01.2.3", "1.2.3-01", "1.2.3+foo..bar", "1.2.3-."]) {
			const dir = makeFixture(bad, "Status: **v0.7.1**\n", "Status: **v0.7.1**\n");
			expect(() => readRootVersion(dir), bad).toThrow(/Invalid or missing semver/);
			const res = runSync(["--root", dir]);
			expect(res.ok, bad).toBe(false);
			expect(res.output, bad).toContain("Invalid or missing semver");
			// the README markers stay untouched when package.json is rejected
			expect(readFileSync(join(dir, "README.md"), "utf8"), bad).toContain("Status: **v0.7.1**");
		}

		// a README carrying a malformed marker is reported instead of silently rewritten
		const badMarker = makeFixture("0.7.2", "Status: **v1.2.3+foo..bar**\n", "Status: **v0.7.1**\n");
		expect(() => syncVersion({ root: badMarker })).toThrow(/README\.md is missing a "Status: \*\*v<semver>\*\*" version marker/);
	});

	it("promotes non-empty Unreleased entries in CHANGELOG.md on --changelog and stays idempotent", () => {
		const dir = makeFixture("0.8.8", "Status: **v0.8.7**\n", "Status: **v0.8.7**\n");
		writeFileSync(
			join(dir, "CHANGELOG.md"),
			[
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### New Features",
				"",
				"- **Pool queue view**: inspect FIFO queue order directly inside `/steward view`.",
				"",
				"## [0.8.7] - 2026-12-24",
				"",
				"### Fixed",
				"",
				"- Previous fix.",
				"",
			].join("\n"),
			"utf8",
		);

		const promoted = syncVersion({ root: dir, changelog: true, date: "2026-12-24" });
		expect(promoted.changelogStatus).toBe("promoted");
		expect(promoted.updated).toContain("CHANGELOG.md");

		const after = readFileSync(join(dir, "CHANGELOG.md"), "utf8");
		expect(after).toContain("# Changelog\n\n## [Unreleased]\n\n## [0.8.8] - 2026-12-24\n\n### New Features");
		expect(after).toContain("## [0.8.7] - 2026-12-24");

		// Re-running is idempotent when version heading already exists
		expect(promoteChangelog({ root: dir, version: "0.8.8", date: "2026-12-25" })).toBe("already-present");

		// Empty Unreleased section is left untouched
		const emptyDir = makeFixture("0.8.9", "Status: **v0.8.9**\n", "Status: **v0.8.9**\n");
		const emptyRaw = "# Changelog\n\n## [Unreleased]\n\n## [0.8.8] - 2026-12-24\n\n- Old\n";
		writeFileSync(join(emptyDir, "CHANGELOG.md"), emptyRaw, "utf8");
		expect(promoteChangelog({ root: emptyDir, version: "0.8.9", date: "2026-12-25" })).toBe("empty-unreleased");
		expect(readFileSync(join(emptyDir, "CHANGELOG.md"), "utf8")).toBe(emptyRaw);

		// Missing heading / missing file return explicit statuses
		const noHeadingDir = makeFixture("0.8.9", "Status: **v0.8.9**\n", "Status: **v0.8.9**\n");
		writeFileSync(join(noHeadingDir, "CHANGELOG.md"), "# Changelog\n\n## [0.8.8] - 2026-12-24\n", "utf8");
		expect(promoteChangelog({ root: noHeadingDir, version: "0.8.9", date: "2026-12-25" })).toBe("no-unreleased");

		const missingFileDir = makeFixture("0.8.9", "Status: **v0.8.9**\n", "Status: **v0.8.9**\n");
		expect(promoteChangelog({ root: missingFileDir, version: "0.8.9", date: "2026-12-25" })).toBe("missing");

		// CLI --changelog promotes and preserves CRLF line endings
		const cliDir = makeFixture("0.9.0", "Status: **v0.8.9**\n", "Status: **v0.8.9**\n");
		writeFileSync(
			join(cliDir, "CHANGELOG.md"),
			"# Changelog\r\n\r\n## [Unreleased]\r\n\r\n### Added\r\n\r\n- Added CLI test.\r\n",
			"utf8",
		);
		const cliRes = runSync(["--changelog", "--root", cliDir]);
		expect(cliRes.ok).toBe(true);
		expect(cliRes.output).toContain("CHANGELOG.md");
		const cliAfter = readFileSync(join(cliDir, "CHANGELOG.md"), "utf8");
		expect(cliAfter).toMatch(
			/^# Changelog\r\n\r\n## \[Unreleased\]\r\n\r\n## \[0\.9\.0\] - \d{4}-\d{2}-\d{2}\r\n\r\n### Added\r\n/,
		);
	});
});
