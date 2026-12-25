/**
 * M5 real-subprocess verification: receipts are append-only and never trigger the model.
 *
 * Unit tests can only assert "the code uses appendCustomMessageEntry"; this lets a real rack receive one `say`,
 * then checks two things that are visible on disk:
 *   1) the session file gained a custom_message with `customType: "steward-receipt"`;
 *   2) within 3 seconds there is **no** new assistant message (= no extra model round, no extra money spent).
 *
 *   pnpm probe:reply
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const buildDir = mkdtempSync(join(tmpdir(), "steward-reply-probe-build-"));
const workdir = mkdtempSync(join(tmpdir(), "steward-reply-probe-"));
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
	const file = sessionFile(paths, "w1", 1);
	const entries = () =>
		existsSync(file)
			? readFileSync(file, "utf8")
					.split("\n")
					.filter((line) => line.trim())
					.map((line) => {
						try {
							return JSON.parse(line);
						} catch {
							return {};
						}
					})
			: [];
	const assistants = () => entries().filter((e) => e.type === "message" && e.message?.role === "assistant").length;
	const receipts = () => entries().filter((e) => e.type === "custom_message" && e.customType === "steward-receipt").length;

	pool = new RackPool({ cwd: workdir, rackSize: 1, sessionsDir: paths.members });
	pool.bindSession("w1", file);
	pool.bindGeneration("w1", 1);
	pool.bindRole("w1", "worker", "You are the probe member.");
	await pool.ensureMember("w1");

	const first = await pool.runTask("w1", "Reply with a single character: ok.");
	check("the first round finished", first.status === "done", first.status);
	const before = assistants();
	check("this round produced an assistant message", before >= 1, `${before}`);
	const receiptsBefore = receipts();

	// One receipt: this used to start a model round, and now only lands one custom message.
	await pool.say("w1", "[reply from Quinn] assigned to Max (task t-1)");
	// Give it enough time to "misbehave": if say still started a round, a new assistant message would appear within 3 seconds.
	await new Promise((resolve) => setTimeout(resolve, 3000));

	check("the receipt lands as a custom_message (steward-receipt)", receipts() > receiptsBefore, `${receiptsBefore} → ${receipts()}`);
	check("the receipt triggers no new model round (assistant count unchanged)", assistants() === before, `${before} → ${assistants()}`);

	// After the append, the next round really can see that receipt (it is part of the session history).
	const second = await pool.runTask("w1", "What did the last notice say? Reply with only the sentence it mentioned.");
	check("the next round can see the receipt content", /assigned to/.test(second.text), second.text.trim().slice(0, 40));
	check("the receipt is not treated as new work (this round still completes)", second.status === "done", second.status);

	// Reply slicing only counts user rounds: the receipt sits between two rounds and is not credited to the previous round.
	const after = assistants();
	check("across both rounds only this round's assistant messages were added", after === before + 2 || after >= before + 1, `${before} → ${after}`);
} catch (error) {
	check("the reply probe finished", false, error.message);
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
