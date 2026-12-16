import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadConfig, mergeRawConfigs, patchConfigFile } from "../../src/project/config.js";
import { stewardPaths } from "../../src/project/paths.js";

it("acceptance.exemptGlobs: an explicit null in a lower config layer clears the upper layer's exemption", () => {
	expect(
		mergeRawConfigs(
			{ acceptance: { exemptGlobs: ["docs/**"], defaultReview: "auto" } },
			{ acceptance: { exemptGlobs: null } },
		),
	).toEqual({ acceptance: { exemptGlobs: null, defaultReview: "auto" } });

	const dir = mkdtempSync(join(tmpdir(), "steward-exempt-globs-"));
	const globalDir = join(dir, "fake-global");
	mkdirSync(globalDir, { recursive: true });
	const globalCfg = join(globalDir, "config.json");
	writeFileSync(globalCfg, JSON.stringify({ acceptance: { exemptGlobs: ["docs/**"] } }));

	try {
		const paths = stewardPaths(dir);
		mkdirSync(join(dir, ".pi/steward"), { recursive: true });

		// Project layer clears the global exemption through the settings write path (clearWithNull preserves the null sentinel).
		patchConfigFile(paths.projectConfig, { acceptance: { exemptGlobs: null } }, { clearWithNull: true });
		expect(loadConfig(paths, globalCfg).acceptance.exemptGlobs).toBeUndefined();

		// A hand-written project config with {"acceptance":{"exemptGlobs":null}} behaves the same way.
		writeFileSync(paths.projectConfig, JSON.stringify({ acceptance: { exemptGlobs: null } }));
		expect(loadConfig(paths, globalCfg).acceptance.exemptGlobs).toBeUndefined();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
