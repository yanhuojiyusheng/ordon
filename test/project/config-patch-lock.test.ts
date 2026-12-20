/** Regression cover for `#24`: `patchConfigFile`'s read-merge-write must not lose a concurrent writer's key. */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { configLockPath, patchConfigFile } from "../../src/project/config.js";
import { withFileLock } from "../../src/project/lock.js";
import { spawnProbe } from "../helpers/child-probe.ts";
import { trackTempDir } from "../helpers/fixture.ts";

const HOLD_PROBE = fileURLToPath(new URL("./_config-patch-probes/hold-config-lock.probe.ts", import.meta.url));

/** A temp dir with an empty `config.json`; reclaimed by the fixture afterEach. */
function configFixture(tag: string): string {
	const file = join(trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`))), "config.json");
	writeFileSync(file, "{}\n", "utf8");
	return file;
}

function readConfig(file: string): Record<string, unknown> {
	return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

it("patchConfigFile waits for a peer writer's lock and merges into its snapshot instead of overwriting it", async () => {
	const file = configFixture("config-patch-lock");
	const readyFile = `${file}.ready`;
	const peer = spawnProbe(HOLD_PROBE, { args: [file, readyFile] });
	const deadline = Date.now() + 10_000;
	while (!existsSync(readyFile)) {
		if (Date.now() > deadline) throw new Error(`the probe did not take the config lock in time: ${peer.stderr()}`);
		await new Promise((settle) => setTimeout(settle, 10));
	}

	// The peer already read `{}` and holds the lock for ~400ms; a lock-free patch would write `{rackSize:3}` now and be
	// overwritten by the peer's `{peerProbe:true}` (the lost update).
	const started = Date.now();
	patchConfigFile(file, { rackSize: 3 });
	const elapsed = Date.now() - started;
	expect(elapsed, "the patch must wait for the peer's lock, not write straight away").toBeGreaterThanOrEqual(200);

	const result = await peer.done;
	expect(result.code, `the peer writer must exit cleanly: ${result.stderr}`).toBe(0);
	const merged = readConfig(file);
	expect(merged.peerProbe, "the peer's key must survive the patch").toBe(true);
	expect(merged.rackSize, "the patch must land in the peer's snapshot").toBe(3);
});

it("each config layer gets its own lock file under the permanent lock directory, so global/project/team writers never exclude each other", () => {
	const base = "/tmp/project/.pi/steward";
	const project = join(base, "config.json");
	const team = join(base, "teams", "default", "config.json");
	const global = join("/tmp/home/.pi/steward", "config.json");
	const legacyProject = "/tmp/project/.steward/config.json";
	const legacyTeam = "/tmp/project/.steward/teams/alpha/config.json";
	const locks = [project, team, global, legacyProject, legacyTeam].map((path) => configLockPath(path));
	expect(locks, `lock paths must stay out of the wipeable state dirs and distinct per layer: ${locks.join(", ")}`).toEqual([
		"/tmp/project/.pi/steward-locks/config.json.lock",
		"/tmp/project/.pi/steward-locks/teams/default/config.json.lock",
		"/tmp/home/.pi/steward-locks/config.json.lock",
		"/tmp/project/.pi/steward-locks/config.json.lock",
		"/tmp/project/.pi/steward-locks/teams/alpha/config.json.lock",
	]);
	expect(new Set(locks).size, "a shared lock path would serialize unrelated config layers").toBe(4);
});

it("patchConfigFile re-enters its own lock file safely (hot-reload settings writes run inside the same hold)", () => {
	const file = configFixture("config-patch-reentrant");
	const next = withFileLock(configLockPath(file), () => patchConfigFile(file, { language: "zh", maxTeamSize: 7 }));
	expect(next).toMatchObject({ language: "zh", maxTeamSize: 7 });
	expect(readConfig(file), "the patch must be on disk after the outer lock closes").toMatchObject({ language: "zh", maxTeamSize: 7 });
});
