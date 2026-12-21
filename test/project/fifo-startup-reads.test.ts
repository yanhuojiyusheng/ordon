/**
 * Regression test: startup/team/approval state reads must never block the foreground event loop when a state
 * path is occupied by a FIFO (writerless, so `readFileSync` / blocking `openSync` would hang forever).
 *
 * Covered reads: `readActiveTeam`, `rosterStampRevision`, `loadConfigForHost` (project config) and `loadApproval`.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, loadConfigForHost } from "../../src/project/config.ts";
import {
	activeTeamFile,
	createTeamDir,
	readActiveTeam,
	rosterStampFile,
	rosterStampRevision,
	writeActiveTeam,
} from "../../src/project/paths.ts";
import { loadApproval, saveApproval } from "../../src/team/approval.ts";
import { DEFAULT_CONFIG } from "../../src/team/types.ts";
import { freshProject } from "../helpers/fixture.ts";

function hasMkfifo(): boolean {
	if (process.platform === "win32") return false;
	try {
		execFileSync("mkfifo", ["--help"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

/** Replace the path with a writerless FIFO: an ordinary readFileSync on it would block forever. */
function installFifo(path: string): void {
	mkdirSync(dirname(path), { recursive: true });
	rmSync(path, { force: true });
	execFileSync("mkfifo", [path]);
}

const elapsedMs = (start: number): number => performance.now() - start;

describe("FIFO-safe startup/team/approval reads", () => {
	it("readActiveTeam degrades to the default team on an active-team FIFO and still reads a regular pointer", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const { dir } = freshProject("fifo-active-team");
		createTeamDir(dir, "alpha");
		writeActiveTeam(dir, "alpha");
		expect(readActiveTeam(dir), "a regular active-team pointer still resolves").toBe("alpha");

		installFifo(activeTeamFile(dir));
		const start = performance.now();
		expect(readActiveTeam(dir), "a FIFO active-team pointer degrades to the default team").toBe("default");
		expect(elapsedMs(start), "readActiveTeam must not block on the FIFO").toBeLessThan(1_000);
	});

	it("rosterStampRevision degrades to 0 on a stamp FIFO and still reads a regular stamp", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const { dir } = freshProject("fifo-roster-stamp");
		const stamp = rosterStampFile(dir, "default");
		mkdirSync(dirname(stamp), { recursive: true });
		writeFileSync(stamp, `${JSON.stringify({ revision: 7 })}\n`, "utf8");
		expect(rosterStampRevision(dir), "a regular stamp still reads its revision").toBe(7);

		installFifo(stamp);
		const start = performance.now();
		expect(rosterStampRevision(dir), "a FIFO stamp degrades to revision 0").toBe(0);
		expect(elapsedMs(start), "rosterStampRevision must not block on the FIFO").toBeLessThan(1_000);
	});

	it("loadConfigForHost degrades a project config FIFO to defaults without hanging, keeping regular parsing", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const { paths } = freshProject("fifo-project-config");
		mkdirSync(dirname(paths.projectConfig), { recursive: true });
		writeFileSync(paths.projectConfig, JSON.stringify({ maxTeamSize: 7 }), "utf8");
		expect(loadConfig(paths, "")?.maxTeamSize, "a regular project config still parses").toBe(7);

		installFifo(paths.projectConfig);
		const start = performance.now();
		expect(
			loadConfigForHost(paths, "").config.maxTeamSize,
			"a FIFO project config degrades to the default config",
		).toBe(DEFAULT_CONFIG.maxTeamSize);
		expect(elapsedMs(start), "loadConfigForHost must not block on the FIFO").toBeLessThan(1_000);
	});

	it("loadApproval returns undefined immediately on an approval FIFO and still reads a regular request", (ctx) => {
		if (!hasMkfifo()) return ctx.skip("mkfifo is not available");
		const { paths } = freshProject("fifo-approval");
		saveApproval(paths, {
			id: "req-1",
			kind: "hire",
			status: "pending",
			requestedAt: 1000,
			reason: "need hands",
			first: false,
			members: [{ name: "w1", codename: "Yan", role: "worker", department: "" }],
		});
		expect(loadApproval(paths)?.status, "a regular approval file still loads").toBe("pending");

		installFifo(paths.approval);
		const warnings: string[] = [];
		const start = performance.now();
		expect(loadApproval(paths, warnings), "a FIFO approval path reads as no approval").toBeUndefined();
		expect(elapsedMs(start), "loadApproval must not block on the FIFO").toBeLessThan(1_000);
		expect(warnings.join("\n"), "the unreadable FIFO placeholder is reported").toContain("not a regular file");
	});
});
