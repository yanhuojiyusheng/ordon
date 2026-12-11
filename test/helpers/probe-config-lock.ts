/**
 * Probe fixture for t-20261211071114: takes the very lock `/steward delivery` and `patchConfigFile` share
 * (`${configPath}.lock`), patches the config while holding it, then keeps holding for `holdMs`.
 *
 * The parent runs the delivery command during that window: if the command really uses the same lock it must wait, and
 * because it re-reads the file *inside* the lock it must merge the patch written here instead of overwriting it with a
 * stale snapshot. Prints one JSON line with the patched document size.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { withFileLock } from "../../src/project/lock.ts";

const [lockFile = "", configPath = "", holdMs = "0", patchJson = "{}"] = process.argv.slice(2);
if (!lockFile || !configPath) throw new Error("usage: probe-config-lock <lockFile> <configPath> [holdMs] [patchJson]");
const existing = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
const patch = JSON.parse(patchJson) as Record<string, unknown>;
withFileLock(lockFile, () => {
	// The patch lands first, then notify the parent so it starts waiting only once the lock is truly held.
	writeFileSync(configPath, JSON.stringify({ ...existing, ...patch }), "utf8");
	process.stdout.write("LOCKED\n");
	const end = Date.now() + Number(holdMs);
	while (Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
});
console.log(JSON.stringify({ patched: Object.keys(patch).length }));
