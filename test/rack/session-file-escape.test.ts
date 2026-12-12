import { expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RackPool } from "../../src/rack/host.ts";
import { trackTempDir } from "../helpers/fixture.ts";

/**
 * The rack is the last gate before `mkdirSync` + `SessionManager.open`: a session path that reaches outside the team's storage through a symlink must be
 * refused there too, even if a stale roster, a clone-seed or a crafted frame hands it over. Two shapes are covered: the member's own directory
 * (`sessions/w1` → outside) and the sessions root itself (`sessions` → outside), which makes every path below it consistently "inside its own root" and
 * is therefore only caught by checking the root against the steward team root.
 *
 * Real child processes are spawned (no model provider is registered, so nothing can reach an external API): the guard throws before any session is
 * created, and the outside directory must stay empty.
 */

interface Scene {
	dir: string;
	stewardRoot: string;
	sessionsDir: string;
	outside: string;
	savedAgentDir: string | undefined;
}

/** Isolated pool scene: agent dir, team root, sessions root and an outside directory to watch. */
function scene(prefix: string): Scene {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), prefix)));
	const stewardRoot = join(dir, ".pi", "steward", "teams", "default");
	const sessionsDir = join(stewardRoot, "sessions");
	const outside = join(dir, "outside-sessions");
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(outside, { recursive: true });
	mkdirSync(stewardRoot, { recursive: true });
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	return { dir, stewardRoot, sessionsDir, outside, savedAgentDir };
}

async function withRack(
	current: Scene,
	sessions: boolean,
	run: (pool: RackPool) => Promise<void>,
	customSessionsDir?: string,
	refreshMemberAvailability?: (member: string) => { sessionFile?: string; unavailable?: string } | undefined,
): Promise<void> {
	const { dir, stewardRoot, sessionsDir, savedAgentDir } = current;
	const rootDir = customSessionsDir ?? sessionsDir;
	if (sessions || customSessionsDir) mkdirSync(rootDir, { recursive: true });
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: rootDir, stewardRoot, refreshMemberAvailability });
	try {
		await run(pool);
	} finally {
		await pool.shutdownAndWait().catch(() => undefined);
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
}

it("rack subprocess: a session file reached through an outside `sessions/<name>` symlink is refused before any outside write", async () => {
	const sceneHere = scene("steward-rack-member-link-");
	await withRack(sceneHere, true, async (pool) => {
		//  `sessions/w1` is a symlink pointing outside the team's storage: every path "inside" it really lands outside.
		symlinkSync(sceneHere.outside, join(sceneHere.sessionsDir, "w1"));
		pool.bindSession("w1", join(sceneHere.sessionsDir, "w1", "1.jsonl"));
		pool.bindRole("w1", "worker", undefined, { codename: "Ari" });
		await expect(pool.ensureMember("w1"), "the unsafe session file must be refused instead of opened").rejects.toThrow(/refusing session file/);
		expect(readdirSync(sceneHere.outside), "no session file may be created outside the sessions root").toEqual([]);
	});
});

it("rack subprocess: a `sessions` root symlinked outside the team root is refused (the root itself is checked, not only its children)", async () => {
	const sceneHere = scene("steward-rack-root-link-");
	await withRack(sceneHere, false, async (pool) => {
		//  Every path under this root resolves consistently inside *this* root, so only the team-root containment of the root itself can catch it.
		symlinkSync(sceneHere.outside, sceneHere.sessionsDir);
		pool.bindSession("w1", join(sceneHere.sessionsDir, "w1", "1.jsonl"));
		pool.bindRole("w1", "worker", undefined, { codename: "Ari" });
		await expect(pool.ensureMember("w1"), "a sessions root pointing outside must be refused").rejects.toThrow(/refusing session file/);
		expect(existsSync(join(sceneHere.outside, "w1")), "nothing may be created outside, not even the member directory").toBe(false);
		expect(readdirSync(sceneHere.outside)).toEqual([]);
	});
});

it("rack subprocess: a not-yet-created sessions root inside the team root still spawns and writes inside it", async () => {
	const sceneHere = scene("steward-rack-missing-root-");
	await withRack(sceneHere, false, async (pool) => {
		pool.bindSession("w1", join(sceneHere.sessionsDir, "w1", "1.jsonl"));
		pool.bindRole("w1", "worker", undefined, { codename: "Ari" });
		//  The sessions root does not exist yet: its deepest existing ancestor (the team root) must be verified, not trusted blindly.
		await expect(pool.ensureMember("w1"), "a missing sessions root inside the team root is the normal first-hire case").resolves.toBeDefined();
		expect(existsSync(join(sceneHere.stewardRoot, "sessions")), "the sessions root is created inside the team root").toBe(true);
		expect(readdirSync(sceneHere.outside), "nothing may be written outside").toEqual([]);
	});
});

it("rack subprocess: a rebind onto an escaping session file is refused as well", async () => {
	const sceneHere = scene("steward-rack-rebind-link-");
	await withRack(sceneHere, true, async (pool) => {
		pool.bindSession("w1", join(sceneHere.sessionsDir, "w1", "1.jsonl"));
		pool.bindRole("w1", "worker", undefined, { codename: "Ari" });
		await pool.ensureMember("w1");
		//  Rebind: the member's next session file is re-registered through a fresh directory that is really an outside symlink (a rehire/clone-seed shape).
		symlinkSync(sceneHere.outside, join(sceneHere.sessionsDir, "w2"));
		//  A rehire under the same name (generation 2) disposes the old session; the rack process is also restarted so the replayed spawn frame
		//  re-opens the registered path through the same guard.
		pool.killRack("w1");
		pool.bindSession("w1", join(sceneHere.sessionsDir, "w2", "1.jsonl"));
		pool.bindGeneration("w1", 2);
		//  The respawn is lazy: the next prompt is what actually re-opens the (now escaping) session file, so it must fail the same way.
		await expect(pool.prompt("w1", "hello"), "a rebind onto an escaping path must be refused too").rejects.toThrow(/refusing session file/);
		expect(readdirSync(sceneHere.outside), "the rebind must not create anything outside").toEqual([]);
	});
});

it("rack subprocess: a member whose recorded session path is marked unavailable is refused instead of started on an empty in-memory session", async () => {
	const sceneHere = scene("steward-rack-unavailable-session-");
	await withRack(sceneHere, true, async (pool) => {
		//  The foreground marks the member in the roster (its path resolves outside the team's sessions root); the frame carries that marker.
		pool.bindSession("w1", join(sceneHere.sessionsDir, "w1", "1.jsonl"), 'roster member "w1": sessionFile marked unavailable (resolves outside the sessions root)');
		pool.bindRole("w1", "worker", undefined, { codename: "Ari" });
		await expect(pool.ensureMember("w1"), "an unavailable member must fail closed at dispatch").rejects.toThrow(/cannot start: its recorded session file is unavailable/);
		await expect(pool.ensureMember("w1")).rejects.toThrow(/fix the recorded session path or the team's sessions directory/);
		//  A repaired path (marker cleared) starts normally again.
		pool.bindSession("w1", join(sceneHere.sessionsDir, "w1", "1.jsonl"));
		await expect(pool.ensureMember("w1"), "clearing the marker restores the member").resolves.toBeDefined();
	});
});

it("rack pool: a repaired sessions link clears the in-process refusal at the next dispatch (no restart needed)", async () => {
	const sceneHere = scene("steward-rack-repaired-session-");
	//  The roster still says unavailable at bind time; the resolver answers from a fresh roster read on every start, exactly like the runtime does.
	let broken = true;
	await withRack(
		sceneHere,
		true,
		async (pool) => {
			pool.bindSession("w1", "", 'roster member "w1": sessionFile marked unavailable (resolves outside the sessions root)');
			pool.bindRole("w1", "worker", undefined, { codename: "Ari" });
			await expect(pool.ensureMember("w1"), "while the link is still broken the member stays refused").rejects.toThrow(/cannot start: its recorded session file is unavailable/);
			broken = false;
			await expect(pool.ensureMember("w1"), "once the link is repaired, dispatch succeeds in the same process").resolves.toBeDefined();
		},
		undefined,
		() => (broken ? { unavailable: "resolves outside the sessions root" } : { sessionFile: join(sceneHere.sessionsDir, "w1", "1.jsonl") }),
	);
});

it("rack subprocess: a custom sessions root that is not `<stewardRoot>/sessions` still spawns normally", async () => {
	const sceneHere = scene("steward-rack-custom-sessions-");
	//  A legal custom layout: the pool's sessionsDir is inside the team root but not the conventional `sessions` name.
	const custom = join(sceneHere.stewardRoot, "member-sessions");
	await withRack(sceneHere, false, async (pool) => {
		pool.bindSession("w1", join(custom, "w1", "1.jsonl"));
		pool.bindRole("w1", "worker", undefined, { codename: "Ari" });
		await expect(pool.ensureMember("w1"), "the frame carries the real sessions root, so a custom layout must not be refused").resolves.toBeDefined();
	}, custom);
});
