import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { VERSION } from "../../src/extension/steward.js";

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
});
