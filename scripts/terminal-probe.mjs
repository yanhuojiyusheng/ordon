/**
 * H4 real-subprocess verification: when a member's round fails, the report must be failed, not done.
 *
 * Why unit tests are not enough: they can only prove "the host translates an error frame into failed", and that error frame
 * is sent by the rack side. Here session.prompt inside a real rack throws, and two things are checked:
 *   1) the terminal frame the rack emits carries error (not "finished but said nothing");
 *   2) the report the frontend writes out has `- status:` failed and carries the error text.
 *
 *   pnpm probe:terminal
 */

import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const buildDir = mkdtempSync(join(tmpdir(), "steward-terminal-probe-build-"));
const workdir = mkdtempSync(join(tmpdir(), "steward-terminal-probe-"));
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
	for (const name of readdirSync(join(root, "src/prompts"))) {
		if (name.endsWith(".md") && name !== "AGENTS.md") {
			cpSync(join(root, "src/prompts", name), join(buildDir, "prompts", name));
		}
	}

	const { RackPool } = await import(pathToFileURL(join(buildDir, "rack/host.js")).href);
	const { stewardPaths, sessionFile } = await import(pathToFileURL(join(buildDir, "project/paths.js")).href);
	const paths = stewardPaths(workdir);
	pool = new RackPool({ cwd: workdir, rackSize: 1, sessionsDir: paths.members });
	const wire = (p) => {
		p.bindSession("w1", sessionFile(paths, "w1", 1));
		p.bindGeneration("w1", 1);
		p.bindRole("w1", "worker", "You are the probe member.");
	};
	wire(pool);
	await pool.ensureMember("w1");

	// 1) Normal round: must be done.
	const ok = await pool.runTask("w1", "Reply with a single character: ok.");
	check("a normal round is judged done", ok.status === "done" && ok.text.trim().length > 0, `${ok.status} / ${ok.text.trim().slice(0, 20)}`);
	check("a normal round raises no error", ok.error === undefined, ok.error ?? "(none)");

	// 2) Make this round inside the rack really throw (PI_STEWARD_DEBUG_BROKEN=1 is the rack's debug hook),
	//    and the frontend must judge failed and carry the reason -- this path used to collapse into done (report H4).
	pool.shutdown();
	process.env.PI_STEWARD_DEBUG_BROKEN = "1";
	pool = new RackPool({ cwd: workdir, rackSize: 1, sessionsDir: paths.members });
	wire(pool);
	await pool.ensureMember("w1");
	const bad = await pool.runTask("w1", "This round must fail.", 60_000);
	check("a failing round is judged failed (not done/unknown)", bad.status === "failed", `${bad.status} / ${bad.text.slice(0, 20)}`);
	check("the failure carries an error reason", typeof bad.error === "string" && bad.error.length > 0, bad.error ?? "(none)");
	delete process.env.PI_STEWARD_DEBUG_BROKEN;

	// 3) At the report layer: neither failed nor unknown may be written as done.
	const { renderReport } = await import(pathToFileURL(join(buildDir, "workflow/runtime.js")).href);
	const md = renderReport({
		taskId: "t-probe-failed",
		member: "w1",
		task: "This round must fail.",
		reply: "",
		error: bad.error,
		startedAt: Date.now() - 1000,
		finishedAt: Date.now(),
		sessionFile: sessionFile(paths, "w1", 1),
		selfEdits: 0,
		outcome: bad,
	});
	check("the report writes status: failed", /- status: failed/.test(md), md.split("\n").find((l) => l.startsWith("- status:")) ?? "");
	check("the report carries the error text", /error: /.test(md), md.split("\n").find((l) => l.startsWith("error:")) ?? "");

	const mdUnknown = renderReport({
		taskId: "t-probe-unknown",
		member: "w1",
		task: "This round says nothing",
		reply: "",
		startedAt: Date.now() - 1000,
		finishedAt: Date.now(),
		sessionFile: sessionFile(paths, "w1", 1),
		selfEdits: 0,
		outcome: { status: "unknown", text: "" },
	});
	check("without body text the report writes status: unknown (not done)", /- status: unknown/.test(mdUnknown));
	check("without body text it does not write `done`", !/- status: done/.test(mdUnknown));
} catch (error) {
	check("the terminal probe finished", false, error.message);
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
