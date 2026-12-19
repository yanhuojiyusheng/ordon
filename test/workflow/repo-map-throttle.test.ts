import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	DEFAULT_REPO_MAP_THROTTLE_MS,
	refreshRepoSkeleton,
	writeRepoSkeleton,
} from "../../src/workflow/repo-map.ts";
import { freshProject } from "../helpers/fixture.ts";

describe("repo-map throttle", () => {
	it("keeps oversized existing files on the throttle while deleting them still rebuilds immediately", () => {
		const { dir, paths } = freshProject("repo-map-oversized");
		const src = join(dir, "src");
		mkdirSync(src, { recursive: true });
		const small = join(src, "small.ts");
		const oversized = join(src, "oversized.ts");
		writeFileSync(small, "export function smallEntry() {}\n", "utf8");
		writeFileSync(oversized, `export function oversizedEntry() {}\n// ${"x".repeat(128 * 1024 + 64)}\n`, "utf8");

		const target = writeRepoSkeleton(paths);
		expect(target, "the first build must write map.md").toBeTruthy();
		expect(readFileSync(target as string, "utf8")).toContain("oversized.ts");
		const builtAt = Date.now();
		const mapBeforeHints = readFileSync(target as string, "utf8");
		const inodeBeforeHints = statSync(target as string).ino;

		// Existing oversized files make readTextBounded return undefined, but they are not structural changes:
		// repeated hints inside the throttle window must skip the full rebuild.
		for (const offset of [10, 20, 30]) {
			expect(
				refreshRepoSkeleton(paths, dir, { hintPath: oversized, now: builtAt + offset }),
				`oversized file hint at +${offset}ms must stay throttled`,
			).toBeUndefined();
			expect(statSync(target as string).ino, `map.md must stay untouched at +${offset}ms`).toBe(inodeBeforeHints);
			expect(readFileSync(target as string, "utf8"), `map content must stay untouched at +${offset}ms`).toBe(mapBeforeHints);
		}

		const rebuiltAt = Date.now();
		expect(
			refreshRepoSkeleton(paths, dir, { hintPath: oversized, now: builtAt + DEFAULT_REPO_MAP_THROTTLE_MS + 1 }),
			"once the throttle expires the oversized hint may rebuild",
		).toBe(target);
		const inodeAfterRebuild = statSync(target as string).ino;

		// A real deletion is structural and must rebuild immediately, even inside the new throttle window.
		unlinkSync(oversized);
		expect(
			refreshRepoSkeleton(paths, dir, { hintPath: oversized, now: rebuiltAt + 10 }),
			"a deleted cached file must rebuild immediately",
		).toBe(target);
		expect(statSync(target as string).ino, "the deletion rebuild must rewrite map.md").not.toBe(inodeAfterRebuild);
		expect(readFileSync(target as string, "utf8"), "the deleted file must disappear from the map").not.toContain("oversized.ts");
	});
});
