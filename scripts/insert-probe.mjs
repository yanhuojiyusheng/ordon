/**
 * Real-subprocess verification of "insert mode": if one more message is pushed while a member is already busy, is it rejected?
 *
 * Unit tests can only prove we called `insertAndWait`; this proves pi really accepts
 * `streamingBehavior:"followUp"` and that both jobs run to completion.
 *
 *   node scripts/insert-probe.mjs
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const buildDir = mkdtempSync(join(tmpdir(), "steward-insert-build-"));
const workdir = mkdtempSync(join(tmpdir(), "steward-insert-probe-"));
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
	const { execFileSync } = await import("node:child_process");
	execFileSync(join(root, "node_modules/.bin/tsc"), ["--noEmit", "false", "--outDir", buildDir, "--declaration", "false"], {
		cwd: root,
		stdio: "inherit",
	});

	const { RackPool } = await import(pathToFileURL(join(buildDir, "rack/host.js")).href);
	const { stewardPaths } = await import(pathToFileURL(join(buildDir, "project/paths.js")).href);
	const paths = stewardPaths(workdir);
	pool = new RackPool({ cwd: workdir, rackSize: 1, sessionsDir: paths.members });
	// First job: slow work (count to 60); second: quick work. The second must be sent while the first is still running.
	const first = pool.insertAndWait("w1", "Count from 1 to 60, one number per line, nothing omitted.", 240_000);
	await new Promise((r) => setTimeout(r, 1500));
	const startedAt = Date.now();
	const second = pool.insertAndWait("w1", "Reply with two characters: ok.", 240_000);
	const secondReply = await second;
	const elapsed = Date.now() - startedAt;
	const firstReply = await first;

	check("inserting while busy raises no error", true, `the second message returned after ${(elapsed / 1000).toFixed(1)}s`);
	check("the second message got a reply", secondReply.trim().length > 0, secondReply.trim().slice(0, 40));
	check("the first message got a reply too", firstReply.trim().length > 0, firstReply.trim().slice(0, 40));
	check(
		"the first reply counts up to 60",
		/\b60\b/.test(firstReply),
		firstReply.trim().slice(-80).replace(/\s+/g, " "),
	);
} catch (error) {
	check("inserting while busy raises no error", false, error.message);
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
