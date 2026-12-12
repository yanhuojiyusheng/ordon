/**
 * Regression cover for the project-level `.pi/steward/tmp` sweep: a scan cut short by the depth limit or the node budget
 * reports only a lower bound on the entry's age and size, so the entry must be kept instead of recursively deleted.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { projectTmpDir } from "../../src/project/paths.js";
import { sweepProjectTmpDir } from "../../src/project/tmp-cleanup.js";

const HOUR = 60 * 60 * 1000;
const NOW = 2_000_000_000_000;
const OLD = 48 * HOUR;
/** Long enough that the TTL branch never fires, so a test can isolate the size-eviction branch. */
const NEVER_STALE = 1000 * HOUR;

/** Stamp a path to `NOW - ageMs` so the sweep sees it as `ageMs` old. */
function age(path: string, ageMs: number): void {
	const seconds = (NOW - ageMs) / 1000;
	utimesSync(path, seconds, seconds);
}

it("project tmp sweep keeps a directory whose fresh file sits past the depth limit (the truncated scan cannot prove it stale)", () => {
	const root = mkdtempSync(join(tmpdir(), "project-tmp-scan-depth-"));
	try {
		const tmpDir = projectTmpDir(root);
		mkdirSync(tmpDir, { recursive: true });
		const entry = join(tmpDir, "steward-deep-fresh");
		mkdirSync(entry, { recursive: true });
		// The deepest directory the budgeted scan inspects is `entry/d0/.../d6`; the fresh file lives one level below it.
		let deepest = entry;
		for (let i = 0; i < 7; i++) {
			deepest = join(deepest, `d${i}`);
			mkdirSync(deepest, { recursive: true });
		}
		writeFileSync(join(deepest, "fresh.log"), "still being written\n", "utf8");
		// Everything the scan can see is old; only the unseen leaf is fresh.
		age(join(deepest, "fresh.log"), 0);
		for (let i = 6; i >= 0; i--) {
			const level = i === 0 ? entry : join(entry, ...Array.from({ length: i }, (_, k) => `d${k}`));
			age(level, OLD);
		}
		age(entry, OLD);
		const swept = sweepProjectTmpDir(tmpDir, { now: NOW, maxAgeMs: 24 * HOUR, maxBytes: 0 });
		expect(swept.removed, `an incomplete scan must never delete: ${JSON.stringify(swept)}`).toEqual([]);
		expect(existsSync(join(deepest, "fresh.log")), "the fresh file below the depth limit must survive").toBe(true);
		expect(swept.skippedActive, "the kept entry counts as active").toBeGreaterThanOrEqual(1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("project tmp sweep keeps a directory whose node budget ran out, under both TTL and size eviction", () => {
	const root = mkdtempSync(join(tmpdir(), "project-tmp-scan-budget-"));
	try {
		const tmpDir = projectTmpDir(root);
		mkdirSync(tmpDir, { recursive: true });
		const entry = join(tmpDir, "steward-wide-stale");
		mkdirSync(entry, { recursive: true });
		// 600 entries exceed the 500-node scan budget: the sweep stops before it has seen the whole directory.
		for (let i = 0; i < 600; i++) {
			const file = join(entry, `chunk-${String(i).padStart(3, "0")}.log`);
			writeFileSync(file, "old\n", "utf8");
			age(file, OLD);
		}
		age(entry, OLD);
		// TTL branch: everything visible is old, yet the entry must survive because the scan was truncated.
		const ttl = sweepProjectTmpDir(tmpDir, { now: NOW, maxAgeMs: 24 * HOUR, maxBytes: 0 });
		expect(ttl.removed, `a truncated TTL scan must never delete: ${JSON.stringify(ttl)}`).toEqual([]);
		expect(existsSync(entry), "the truncated entry must survive the TTL sweep").toBe(true);
		// Size branch: same rule, no eviction either.
		const sized = sweepProjectTmpDir(tmpDir, {
			now: NOW,
			maxAgeMs: NEVER_STALE,
			maxBytes: 1,
			activeProtectMs: 0,
		});
		expect(sized.removed, `a truncated size scan must never evict: ${JSON.stringify(sized)}`).toEqual([]);
		expect(existsSync(entry), "the truncated entry must survive the size sweep").toBe(true);
		expect(sized.skippedActive).toBeGreaterThanOrEqual(1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("project tmp sweep still deletes a fully scanned stale directory and still keeps a fully scanned fresh one", () => {
	const root = mkdtempSync(join(tmpdir(), "project-tmp-scan-complete-"));
	try {
		const tmpDir = projectTmpDir(root);
		mkdirSync(tmpDir, { recursive: true });
		const stale = join(tmpDir, "steward-stale-complete");
		writeFileSync(join(tmpDir, "steward-stale-file.log"), "old\n", "utf8");
		age(join(tmpDir, "steward-stale-file.log"), OLD);
		mkdirSync(join(stale, "nested"), { recursive: true });
		writeFileSync(join(stale, "nested", "old.log"), "old\n", "utf8");
		age(join(stale, "nested", "old.log"), OLD);
		age(join(stale, "nested"), OLD);
		age(stale, OLD);
		const fresh = join(tmpDir, "steward-fresh-complete");
		mkdirSync(fresh, { recursive: true });
		writeFileSync(join(fresh, "fresh.log"), "new\n", "utf8");
		age(join(fresh, "fresh.log"), 0);
		age(fresh, 0);
		const swept = sweepProjectTmpDir(tmpDir, { now: NOW, maxAgeMs: 24 * HOUR, maxBytes: 0 });
		expect([...swept.removed].sort(), `fully inspected stale entries must still be swept: ${JSON.stringify(swept)}`).toEqual(
			[join(tmpDir, "steward-stale-complete"), join(tmpDir, "steward-stale-file.log")].sort(),
		);
		expect(existsSync(fresh), "a fully inspected fresh entry must survive").toBe(true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("project tmp sweep counts a truncated entry into `skippedActive` exactly once across the TTL and size branches", () => {
	const root = mkdtempSync(join(tmpdir(), "project-tmp-scan-count-"));
	try {
		const tmpDir = projectTmpDir(root);
		mkdirSync(tmpDir, { recursive: true });
		const entry = join(tmpDir, "steward-deep-count");
		mkdirSync(entry, { recursive: true });
		// One directory below the deepest inspectable level is enough to mark the scan incomplete.
		let deepest = entry;
		for (let i = 0; i < 8; i++) {
			deepest = join(deepest, `d${i}`);
			mkdirSync(deepest, { recursive: true });
			age(deepest, OLD);
		}
		// A visible payload gives the entry a non-zero size, so the size branch really revisits it after the TTL branch.
		writeFileSync(join(entry, "d0", "visible.log"), "old payload\n", "utf8");
		age(join(entry, "d0", "visible.log"), OLD);
		age(entry, OLD);
		// TTL branch first (everything visible is old, yet incomplete), then the size branch protects it again.
		const swept = sweepProjectTmpDir(tmpDir, {
			now: NOW,
			maxAgeMs: 24 * HOUR,
			maxBytes: 1,
			activeProtectMs: 0,
		});
		expect(swept.removed, `an incomplete scan must never delete: ${JSON.stringify(swept)}`).toEqual([]);
		expect(swept.skippedActive, "one protected entry must not be counted twice").toBe(1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
