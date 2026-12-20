/**
 * Regression for S2-02: project/team config locks used to live next to `config.json` inside `.pi/steward/teams/<name>/`,
 * so `wipeStewardState` / `deleteTeamState` deleted a lock file that a live writer was still holding; the next writer
 * created a fresh inode and double-held the config lock. The lock now lives under the permanent `.pi/steward-locks/` tree.
 */
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { configLockPath } from "../../src/project/config.js";
import { acquireProjectLock, ProjectBusyError, withFileLock } from "../../src/project/lock.js";
import { createTeamDir, deleteTeamState, stewardPaths, wipeStewardState } from "../../src/project/paths.js";
import { freshProject, trackTempDir } from "../helpers/fixture.ts";

const seedConfig = (configPath: string): void => {
	writeFileSync(configPath, "{}\n", "utf8");
};

const expectStillHeld = (lockFile: string): void => {
	expect(existsSync(lockFile), "the config lock file must survive the wipe/delete").toBe(true);
	expect(
		() => acquireProjectLock(lockFile, "exclusive"),
		"a second holder must still be excluded after the wipe/delete (same inode, no double-hold)",
	).toThrow(ProjectBusyError);
};

it("wipeStewardState keeps the default team's config lock alive while it is held", () => {
	const { dir, paths } = freshProject("config-lock-wipe-default");
	seedConfig(paths.config);
	const lockFile = configLockPath(paths.config);
	expect(lockFile.startsWith(join(dir, ".pi", "steward-locks")), `lock must stay outside the wiped team dir: ${lockFile}`).toBe(true);

	withFileLock(lockFile, () => {
		wipeStewardState(dir);
		expectStillHeld(lockFile);
	});
	// Once the holder releases, the very same lock file is acquirable again (no leaked lock).
	acquireProjectLock(lockFile, "exclusive")();
});

it("wipeStewardState keeps a named team's config lock alive while it is held", () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-config-lock-wipe-named-")));
	const paths = createTeamDir(dir, "alpha");
	seedConfig(paths.config);
	const lockFile = configLockPath(paths.config);
	expect(lockFile.startsWith(join(dir, ".pi", "steward-locks")), `lock must stay outside the wiped team dir: ${lockFile}`).toBe(true);

	withFileLock(lockFile, () => {
		wipeStewardState(dir, "alpha");
		expect(existsSync(paths.root), "named-team wipe keeps the empty team directory").toBe(true);
		expectStillHeld(lockFile);
	});
	acquireProjectLock(lockFile, "exclusive")();
});

it("deleteTeamState keeps a named team's config lock alive while it is held", () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-config-lock-delete-")));
	const paths = createTeamDir(dir, "beta");
	seedConfig(paths.config);
	const lockFile = configLockPath(paths.config);

	withFileLock(lockFile, () => {
		deleteTeamState(dir, "beta");
		expect(existsSync(paths.root), "deleteTeamState removes the team state directory").toBe(false);
		expectStillHeld(lockFile);
	});
	acquireProjectLock(lockFile, "exclusive")();
});

it("a custom config path outside the state tree keeps the sibling <path>.lock", () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-config-lock-custom-")));
	const file = join(dir, "config.json");
	expect(configLockPath(file)).toBe(`${file}.lock`);
	expect(configLockPath(stewardPaths(dir).projectConfig)).toBe(join(dir, ".pi", "steward-locks", "config.json.lock"));
});
