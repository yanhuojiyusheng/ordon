import { expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runStewardCommand } from "../../src/index.js";
import { stewardPaths } from "../../src/project/paths.js";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { makeCmdDeps } from "./helpers/make-command-deps.js";

it("/steward attach restores boss focus so its receipt matches input routing and keeps manual switch working", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-attach-focus-"));
	const paths = stewardPaths(dir);
	mkdirSync(join(dir, ".pi/steward/teams/default"), { recursive: true });
	writeFileSync(paths.config, JSON.stringify({ language: "en" }), "utf8");
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const { deps, calls } = makeCmdDeps(dir);
	deps.runtime = runtime;
	try {
		await runStewardCommand("switch Alex", deps);
		expect(runtime.focus, "setup: /steward switch should focus the member").toBe("w1");

		await runStewardCommand("attach", deps);
		expect(runtime.focus, "attach must restore boss focus so input no longer goes to the focused member").toBe(undefined);
		expect(calls.attached, "attach must still mount the panel exactly once").toBe(1);
		expect(calls.title.length, `attach must not touch the task title: ${JSON.stringify(calls.title)}`).toBe(0);
		expect(
			calls.notify.some((text) => text.includes("your input goes straight to boss")),
			`attach's receipt must state the input now goes to boss: ${JSON.stringify(calls.notify)}`,
		).toBeTruthy();

		await runStewardCommand("switch Alex", deps);
		expect(runtime.focus, "manual /steward switch must keep working after attach").toBe("w1");
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
