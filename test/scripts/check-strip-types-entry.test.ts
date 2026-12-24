/**
 * Regression: the direct-run guard in `scripts/check-strip-types.mjs` compared `resolve(process.argv[1])` with
 * `fileURLToPath(import.meta.url)`. Node resolves the main module's real path, so starting the script through a
 * symlinked path (a linked checkout, `/tmp/link -> repo`, a symlinked bin) made the guard false: every module in
 * STRIP_TYPES_MODULES was skipped and the gate exited 0 in milliseconds.
 *
 * The guard now trusts Node's `import.meta.main` when the runtime provides it and otherwise compares canonical real
 * paths, so a symlinked entry still loads the whole warm-up list.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error ESM script without .d.ts declaration
import { STRIP_TYPES_MODULES } from "../../scripts/check-strip-types.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Preload that counts `.ts` module loads through a synchronous loader hook and writes the total on exit. */
const LOAD_COUNTER = `
import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
let count = 0;
registerHooks({
	load(url, context, nextLoad) {
		if (url.endsWith(".ts")) count += 1;
		return nextLoad(url, context);
	},
});
process.on("exit", () => writeFileSync(process.env.STRIP_TYPES_COUNT_FILE, String(count)));
`;

describe("check-strip-types direct-run guard", () => {
	it("loads the whole warm-up list when the script is started through a symlinked path", () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-strip-"));
		tempDirs.push(dir);
		const link = join(dir, "linked-repo");
		symlinkSync(root, link, "dir");
		const preload = join(dir, "count.mjs");
		const countFile = join(dir, "count");
		writeFileSync(preload, LOAD_COUNTER, "utf8");

		const res = spawnSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--import",
				pathToFileURL(preload).href,
				join(link, "scripts", "check-strip-types.mjs"),
			],
			{
				cwd: root,
				encoding: "utf8",
				env: { ...process.env, STRIP_TYPES_COUNT_FILE: countFile },
			},
		);
		expect(res.status, `a symlinked entry must succeed: ${res.stderr}`).toBe(0);
		expect(
			Number.parseInt(readFileSync(countFile, "utf8"), 10),
			"a symlinked entry point must load the warm-up list instead of silently skipping the gate",
		).toBe(STRIP_TYPES_MODULES.length);
	});
});
