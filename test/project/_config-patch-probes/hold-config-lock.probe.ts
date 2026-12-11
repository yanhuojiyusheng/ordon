/**
 * Probe: a slow peer config writer that holds the config-layer lock across its whole read-merge-write, the way
 * `patchConfigFile` does.
 *
 * argv: `<configFile> <readyFile>`; the ready file is written only after the snapshot has been read and the lock is
 * held, so the parent can start its own patch from a state where the peer already read an older snapshot. The peer then
 * writes `{ peerProbe: true }` after a short hold: a parent patch that does not wait for the lock writes first and gets
 * silently overwritten (the lost-update bug), while one that waits merges into the peer's result.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { configLockPath } from "../../../src/project/config.ts";
import { withFileLock } from "../../../src/project/lock.ts";

const HOLD_MS = 400;
const [configFile, readyFile] = process.argv.slice(2);
if (configFile === undefined || readyFile === undefined) throw new Error("hold-config-lock.probe: missing argv");

withFileLock(configLockPath(configFile), () => {
	const snapshot = JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>;
	writeFileSync(readyFile, "ready", "utf8");
	const until = Date.now() + HOLD_MS;
	while (Date.now() < until) {
		// Deliberate synchronous hold: the lock must be released only after the merge-write below.
	}
	writeFileSync(configFile, `${JSON.stringify({ ...snapshot, peerProbe: true }, null, 2)}\n`, "utf8");
});
process.exit(0);
