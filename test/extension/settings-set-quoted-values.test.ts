import { expect, it } from "vitest";
import { runStewardCommand } from "../../src/index.js";
import { stewardPaths } from "../../src/project/paths.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type CommandDeps = Parameters<typeof runStewardCommand>[1];

it("command: /steward settings set strips a matching whole-value quote wrapper before persisting", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-settings-quotes-"));
	mkdirSync(join(dir, ".pi/steward/teams/default"), { recursive: true });
	const paths = stewardPaths(dir);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	runtime.pool.setContext = async () => {};
	const deps = {
		runtime,
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: { cwd: dir, hasUI: true, ui: { notify() {}, confirm: async () => true } },
		resetAll() {},
		reviewPendingHire: async () => {},
	} as unknown as CommandDeps;
	const disk = (): Record<string, unknown> => JSON.parse(readFileSync(paths.projectConfig, "utf8"));
	try {
		// Double-quoted values (also valid JSON string arguments): the wrapper must not land in config.json.
		await runStewardCommand('settings set language "zh"', deps);
		expect(runtime.config.language, "a quoted language must hot-apply as zh").toBe("zh");
		expect(disk().language, "config.json must store language without quotes").toBe("zh");
		await runStewardCommand("settings set language 'en'", deps);
		expect(disk().language, "a single-quoted value must be stripped too").toBe("en");

		await runStewardCommand('settings set roleModels.worker "anthropic/claude-sonnet-4-5"', deps);
		expect(runtime.config.roleModels?.worker, "a quoted model name must be stored unquoted").toBe("anthropic/claude-sonnet-4-5");
		expect((disk().roleModels as Record<string, string>).worker, "config.json must not keep wrapper quotes").toBe("anthropic/claude-sonnet-4-5");

		// Quoted value split across tokens by parseStewardCommand's whitespace split.
		await runStewardCommand('settings set roleSkills.worker "skill-a, skill-b"', deps);
		expect(runtime.config.roleSkills?.worker, "the rejoined quoted skill list must parse cleanly").toEqual(["skill-a", "skill-b"]);
		expect((disk().roleSkills as Record<string, unknown>).worker, "persisted skills must have no stray quotes").toEqual(["skill-a", "skill-b"]);

		// Bare values and inner-quote/array forms keep the existing parser behavior.
		await runStewardCommand("settings set maxTeamSize 42", deps);
		expect(runtime.config.maxTeamSize, "bare numeric values stay unchanged").toBe(42);
		await runStewardCommand('settings set roleSkills.worker ["skill-a","skill-b"]', deps);
		expect((disk().roleSkills as Record<string, unknown>).worker, "non-wrapper values stay untouched by the quote stripper").toEqual(['["skill-a"', '"skill-b"]']);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
