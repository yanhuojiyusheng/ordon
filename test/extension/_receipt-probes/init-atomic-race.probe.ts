/**
 * init concurrency probe: two child processes race for exclusive creation of the same target; only one can win.
 *
 * The start line is given by `PI_INIT_START` (a millisecond timestamp); both arms busy-wait until that same instant
 * before writing, so they can actually collide on `O_EXCL` inside the real concurrency window. The result is printed
 * to stdout (`true`/`false`) and the parent asserts on it.
 */
import { chmodSync } from "node:fs";
import { writeTextAtomicIfAbsent } from "../../../src/team/team.ts";

const target = process.env.PI_INIT_TARGET ?? "";
const data = process.env.PI_INIT_DATA ?? "";
const start = Number(process.env.PI_INIT_START ?? "0");

while (Date.now() < start) {
	// Busy-wait to align on the start line: the granularity of sleep (usually 1ms or coarser) is not tight enough for both arms to hit exclusive creation at the same instant.
}

const ok = writeTextAtomicIfAbsent(target, data);
if (ok && process.platform !== "win32") {
	// The winner chmods the target to 0400: a later arrival that tries to "rewrite if it already exists" still fails because it is read-only.
	chmodSync(target, 0o400);
}
process.stdout.write(ok ? "true" : "false");
