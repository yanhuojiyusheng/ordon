/**
 * Unit test domain for the shared fixtures: path validation and resource reclamation.
 *
 * `trackTempDir` must refuse a relative path, otherwise teardown's `rmSync` would target a same-named directory under
 * the test process cwd and the ownership marker would be stamped there instead of in the caller's temp dir.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { trackTempDir } from "./fixture.ts";

it("trackTempDir: rejects a non-absolute path instead of registering it", () => {
	expect(() => trackTempDir("steward-relative-prefix-"), "a relative path must fail loudly").toThrow(/requires an absolute path/);
});

it("trackTempDir: accepts an absolute temp dir and reclaims it after the test", () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-fixture-check-")));
	expect(dir.length > 0 && dir.startsWith(tmpdir())).toBe(true);
});
