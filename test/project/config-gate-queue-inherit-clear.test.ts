import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, patchConfigFile } from "../../src/project/config.ts";
import { stewardPaths } from "../../src/project/paths.ts";

const tmpDirs: string[] = [];

afterEach(() => {
	for (const dir of tmpDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("config gateQueue layer clearing", () => {
	it("clears a global gateQueue field when the project layer writes an explicit null", () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-gate-clear-"));
		tmpDirs.push(dir);
		const paths = stewardPaths(dir);
		const globalCfg = join(dir, "global-config.json");
		writeFileSync(globalCfg, JSON.stringify({ gateQueue: { maxConcurrency: 3, maxCpuRatio: 0.5 } }), "utf8");
		// The settings write path stores an explicit null in the project layer to override the global value.
		patchConfigFile(paths.projectConfig, { gateQueue: { maxConcurrency: null } }, { clearWithNull: true });

		const loaded = loadConfig(paths, globalCfg);
		expect(loaded.gateQueue).toEqual({ maxCpuRatio: 0.5 });
	});
});
