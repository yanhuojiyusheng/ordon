/**
 * Regression cover for a child `lstat` that fails transiently during the project temp sweep (ESTALE here, EACCES/EIO in
 * the field): the subtree was never inspected, so its age and size are only a lower bound and the entry must be kept for
 * the next sweep instead of being recursively deleted.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { projectTmpDir } from "../../src/project/paths.js";
import { sweepProjectTmpDir } from "../../src/project/tmp-cleanup.js";

const HOUR = 60 * 60 * 1000;
const NOW = 2_000_000_000_000;
const OLD = 48 * HOUR;

/** The single child path whose `lstat` throws, so only the fault injection is mocked (setup keeps the real filesystem). */
const faults = vi.hoisted(() => ({ estalePath: "" }));

vi.mock("node:fs", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs")>();
	return {
		...real,
		lstatSync: ((target: string, ...rest: unknown[]) => {
			if (faults.estalePath !== "" && String(target) === faults.estalePath) {
				throw Object.assign(new Error("ESTALE: stale file handle"), { code: "ESTALE" });
			}
			return (real.lstatSync as (...args: unknown[]) => unknown)(target, ...rest);
		}) as unknown as typeof real.lstatSync,
	};
});

/** Stamp a path to `NOW - ageMs` so the sweep sees it as `ageMs` old. */
function age(path: string, ageMs: number): void {
	const seconds = (NOW - ageMs) / 1000;
	utimesSync(path, seconds, seconds);
}

it("project tmp sweep keeps a directory whose child cannot be stat'ed (ESTALE) instead of deleting unseen fresh files", () => {
	const root = mkdtempSync(join(tmpdir(), "project-tmp-estale-"));
	try {
		const tmpDir = projectTmpDir(root);
		mkdirSync(tmpDir, { recursive: true });
		const entry = join(tmpDir, "steward-estale");
		mkdirSync(join(entry, "nested"), { recursive: true });
		writeFileSync(join(entry, "old.log"), "old\n", "utf8");
		writeFileSync(join(entry, "nested", "fresh.log"), "still being written\n", "utf8");
		// Everything the scan can reach is old; only the unreadable subtree holds a fresh file.
		age(join(entry, "nested", "fresh.log"), 0);
		age(join(entry, "nested"), OLD);
		age(join(entry, "old.log"), OLD);
		age(entry, OLD);
		faults.estalePath = join(entry, "nested");
		const swept = sweepProjectTmpDir(tmpDir, { now: NOW, maxAgeMs: 24 * HOUR, maxBytes: 0 });
		expect(swept.removed, `a failed child stat must never delete: ${JSON.stringify(swept)}`).toEqual([]);
		expect(existsSync(join(entry, "nested", "fresh.log")), "the fresh file behind the failed stat must survive").toBe(true);
		expect(swept.skippedActive, "the unreadable entry counts as active exactly once").toBe(1);
	} finally {
		faults.estalePath = "";
		rmSync(root, { recursive: true, force: true });
	}
});
