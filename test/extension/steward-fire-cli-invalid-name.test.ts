import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { runStewardCommand } from "../../src/index.js";
import { stewardPaths } from "../../src/project/paths.js";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import type { CommandDeps } from "./helpers/make-command-deps.js";

/** pi-steward repo root (the command layer locates itself via cwd when the CLI has no UI). */
const root = fileURLToPath(new URL("../../", import.meta.url));

it("/steward fire rejects single-dash flags and invalid names with a warning instead of throwing or changing the roster", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-fire-cli-invalid-"));
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "docs" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const notes: Array<{ text: string; level?: string }> = [];
	const deps = {
		runtime,
		ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
		ctx: {
			cwd: root,
			ui: {
				notify: (text: string, level?: string) => notes.push({ text, level }),
				confirm: async () => true,
			},
		},
	};
	try {
		const cases: Array<[string, string]> = [
			["fire -f w1", "does not accept flags -f"],
			["fire -x", "does not accept flags -x"],
			["fire bad/name", "fire rejected an invalid member name"],
		];
		for (const [command, expected] of cases) {
			notes.length = 0;
			await expect(runStewardCommand(command, deps as unknown as CommandDeps), `${command} must resolve instead of throwing`).resolves.toBeUndefined();
			expect(notes.length, `${command} must notify exactly once: ${JSON.stringify(notes)}`).toBe(1);
			expect(notes[0]?.level, `${command} must report a warning: ${JSON.stringify(notes)}`).toBe("warning");
			expect(notes[0]?.text, `${command} warning should explain the rejection: ${notes[0]?.text}`).toContain(expected);
		}

		const after = loadTeam(paths);
		expect(Object.keys(after.members), "no member may be removed by the rejected fire commands").toEqual(["w1"]);
		expect(after.members.w1?.codename, "w1 stays intact").toBe("Alex");
		expect(after.recalls, "no recall entry may be created").toBe(undefined);
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
