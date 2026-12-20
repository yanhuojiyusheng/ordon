import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, mergeRawConfigs, patchConfigFile, pickConfig } from "../../src/project/config.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import { rackSpawnEnv } from "../../src/rack/host.ts";

const tmpDirs: string[] = [];

afterEach(() => {
	for (const dir of tmpDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("rack.env config mechanism", () => {
	it("merges global and project rack.env per key, keeps null unset sentinels, and drops protected or invalid keys", () => {
		const merged = mergeRawConfigs(
			{
				rack: {
					env: {
						RTK_DISABLED: "0",
						PYTHONDONTWRITEBYTECODE: "1",
						GLOBAL_ONLY: "keep",
					},
				},
			},
			{
				rack: {
					env: {
						RTK_DISABLED: "1",
						PYTHONDONTWRITEBYTECODE: null,
						PI_STEWARD_IN_RACK: "0",
						PI_STEWARD_HOST_SDK: "/tmp/evil.js",
						"BAD-KEY": "nope",
						BAD_VAL: 123,
						NUL_VAL: "a\0b",
					},
				},
			},
		);
		const cfg = pickConfig(merged, "/tmp/config.json");
		expect(cfg.rack?.env).toEqual({
			RTK_DISABLED: "1",
			PYTHONDONTWRITEBYTECODE: null,
			GLOBAL_ONLY: "keep",
		});
	});

	it("rackSpawnEnv injects configured values, unsets null keys, and enforces protected kernel invariants", () => {
		const baseEnv: NodeJS.ProcessEnv = {
			PATH: "/usr/bin",
			HOST_SHIM: "enabled",
			RTK_DISABLED: "0",
		};
		const env = rackSpawnEnv(4, baseEnv, undefined, {
			allowBili: true,
			rackEnv: {
				RTK_DISABLED: "1",
				CUSTOM_FLAG: "yes",
				HOST_SHIM: null,
				PI_STEWARD_IN_RACK: "0",
				PI_STEWARD_HOST_SDK: null,
				"INVALID=KEY": "x",
			},
		});
		expect(env.RTK_DISABLED).toBe("1");
		expect(env.CUSTOM_FLAG).toBe("yes");
		expect(env.HOST_SHIM).toBeUndefined();
		expect(env.PI_STEWARD_IN_RACK).toBe("1");
		expect(env["INVALID=KEY"]).toBeUndefined();
	});

	it("persists and reloads rack.env cleanly through patchConfigFile and loadConfig", () => {
		const dir = mkdtempSync(join(tmpdir(), "steward-rack-env-"));
		tmpDirs.push(dir);
		const paths = stewardPaths(dir);
		writeFileSync(join(dir, ".gitignore"), ".pi/\n", "utf8");
		patchConfigFile(paths.config, {
			rack: { env: { RTK_DISABLED: "1", HOST_SHIM: null, PI_STEWARD_IN_RACK: "0" } },
		});
		const loaded = loadConfig(paths, join(dir, "no-global.json"));
		expect(loaded.rack?.env).toEqual({
			RTK_DISABLED: "1",
			HOST_SHIM: null,
		});
	});
});
