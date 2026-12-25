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

	it("clamps stallTimeoutMs to signed 32-bit timer max (2_147_483_647) alongside other timeout configs", () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-stall-clamp-"));
		tmpDirs.push(dir);
		const paths = stewardPaths(dir);
		const globalCfg = join(dir, "global-config.json");
		writeFileSync(
			globalCfg,
			JSON.stringify({
				stallTimeoutMs: 9_999_999_999,
				taskTimeoutMs: 9_999_999_999,
				maxTaskDurationMs: 9_999_999_999,
				waitTimeoutMs: 9_999_999_999,
			}),
			"utf8",
		);
		const loaded = loadConfig(paths, globalCfg);
		expect(loaded.stallTimeoutMs).toBe(2_147_483_647);
		expect(loaded.taskTimeoutMs).toBe(2_147_483_647);
		expect(loaded.maxTaskDurationMs).toBe(2_147_483_647);
		expect(loaded.waitTimeoutMs).toBe(2_147_483_647);
	});
});
