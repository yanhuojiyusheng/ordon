/**
 * Generation (H3) real-subprocess verification: when a member is fired and rehired under the same name, the rack must really dispose the old session.
 *
 * Unit tests can only prove "the generation changed and the session file was swapped"; this proves the rack side
 * does the same: spawn the same name twice with different generations, and the second must report `resumed: false`
 * (= a new session, not a continuation of the old account).
 *
 *   pnpm probe:generation
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const buildDir = mkdtempSync(join(tmpdir(), "steward-generation-build-"));
const workdir = mkdtempSync(join(tmpdir(), "steward-generation-probe-"));
const cleanup = () => {
	rmSync(workdir, { recursive: true, force: true });
	rmSync(buildDir, { recursive: true, force: true });
};

let pool;
let failed = 0;
const check = (name, ok, detail) => {
	console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `：${detail}` : ""}`);
	if (!ok) failed++;
};

const timeout = setTimeout(() => {
	console.log("FAIL  the probe timed out (240s)");
	pool?.shutdown();
	cleanup();
	process.exit(1);
}, 240_000);
timeout.unref();

try {
	execFileSync(join(root, "node_modules/.bin/tsc"), ["--noEmit", "false", "--outDir", buildDir, "--declaration", "false"], {
		cwd: root,
		stdio: "inherit",
	});

	const { RackPool } = await import(pathToFileURL(join(buildDir, "rack/host.js")).href);
	const { stewardPaths, sessionFile } = await import(pathToFileURL(join(buildDir, "project/paths.js")).href);
	const paths = stewardPaths(workdir);
	pool = new RackPool({ cwd: workdir, rackSize: 1, sessionsDir: paths.members });
	// Generation 1: hire normally, say one sentence, and leave a trace in the session file.
	pool.bindSession("lin", sessionFile(paths, "lin", 1));
	pool.bindGeneration("lin", 1);
	pool.bindRole("lin", "worker", "You are the first-generation Lin. Remember this passphrase: apple.");
	await pool.prompt("lin", "Remember the passphrase, reply with a single character: ok.");
	const firstSession = pool.sessionOf("lin");
	check("the generation-1 session is established", Boolean(firstSession), firstSession ?? "(none)");

	// Fire -> rehire under the same name = generation 2: the session file is new, so the old session must be disposed.
	pool.forget("lin");
	pool.bindSession("lin", sessionFile(paths, "lin", 2));
	pool.bindGeneration("lin", 2);
	pool.bindRole("lin", "worker", "You are the second-generation Lin. You know no passphrase.");
	const reply = await pool.prompt("lin", "What is the passphrase? If you do not know, say `no idea`.");
	const secondSession = pool.sessionOf("lin");

	check("generation 2 switched to a freshly created session file", secondSession !== firstSession, `${firstSession} → ${secondSession}`);
	check(
		"the newcomer does not know the previous passphrase (context is not inherited)",
		!/apple/.test(reply),
		reply.trim().replace(/\s+/g, " ").slice(0, 60),
	);
	const firstPath = join(paths.members, "lin", "session.jsonl");
	const secondPath = join(paths.members, "lin-g2", "session.jsonl");
	check("each generation writes its own session file", firstPath !== secondPath && readFileSync(secondPath, "utf8").length > 0);

	// The extension must be bound: otherwise `session_start` never fires and any extension hanging off it
	// (Loom pointing the provider at its own proxy is one such case) is completely ineffective for members --
	// member requests go straight upstream and external observation records nothing at all.
	const info = readFileSync(secondPath, "utf8")
		.split("\n")
		.filter((line) => line.includes("session_info"))
		.at(-1);
	check(
		"the member session's session_info carries codename and generation (external observation identifies people by it)",
		Boolean(info && info.includes("lin#2")),
		(info ?? "(no session_info)").slice(0, 120),
	);
} catch (error) {
	check("the generation probe finished", false, error.message);
} finally {
	pool?.shutdown();
	cleanup();
}

console.log();
if (failed > 0) {
	console.log(`${failed} check(s) failed`);
	process.exit(1);
}
console.log("all checks passed");
