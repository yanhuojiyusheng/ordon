/**
 * Probe fixture for the "stale saveTeam after `/steward team clear`" regression (t-20261211064047).
 *
 * Loads the roster once (the in-memory snapshot a live session holds), signals `ready`, waits for the parent's `go`
 * marker, then merge-saves that snapshot **without reloading** — exactly the stale writer the wipe guard has to stop.
 * Prints one JSON line: members before the wipe, members left in memory afterwards, members the caller sees on disk.
 */
import { existsSync, writeFileSync } from "node:fs";
import { stewardPaths } from "../../src/project/paths.ts";
import { loadTeam, saveTeam } from "../../src/team/team.ts";

const [root = "", readyFile = "", goFile = ""] = process.argv.slice(2);
if (!root || !readyFile || !goFile) throw new Error("usage: probe-roster-stale-save <root> <readyFile> <goFile>");
const paths = stewardPaths(root);
const snapshot = loadTeam(paths);
const before = Object.keys(snapshot.members).length;
writeFileSync(readyFile, "ready\n");
const deadline = Date.now() + 25_000;
while (!existsSync(goFile)) {
	if (Date.now() > deadline) throw new Error("probe waited too long for the go signal");
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
}
saveTeam(paths, snapshot);
console.log(
	JSON.stringify({ before, after: Object.keys(snapshot.members).length, disk: Object.keys(loadTeam(paths).members).length }),
);
