/**
 * Probe for concurrent receipt-routes / deferred-followups writers: takes the project state lock, snapshots both files,
 * signals the parent, holds the lock briefly, then writes back its stale snapshot plus its own entries. A parent that
 * read-modify-writes outside the same state lock overwrites these entries; a locked parent waits and merges on top.
 *
 * argv: <cwd>
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withStateLock } from "../../../src/project/lock.ts";
import { stewardPaths } from "../../../src/project/paths.ts";

const cwd = process.argv[2];
if (cwd === undefined) throw new Error("locked-writer.probe: missing argv <cwd>");
const paths = stewardPaths(cwd);
const routesFile = join(paths.root, "receipt-routes.json");
const deferredFile = join(paths.root, "deferred-followups.json");
const sleep = (ms: number): void => {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

withStateLock(paths, () => {
	const routes = existsSync(routesFile)
		? (JSON.parse(readFileSync(routesFile, "utf8")) as { routes?: unknown[] })
		: undefined;
	const deferred = existsSync(deferredFile)
		? (JSON.parse(readFileSync(deferredFile, "utf8")) as { entries?: unknown[] })
		: undefined;
	process.stdout.write("locked\n");
	// Hold the lock long enough for the parent to start its read-modify-write; the parent's state lock timeout is 500ms.
	sleep(300);
	writeFileSync(
		routesFile,
		JSON.stringify({ version: 1, routes: [...(routes?.routes ?? []), { taskId: "child-route", version: 1 }], updatedAt: Date.now() }),
		"utf8",
	);
	writeFileSync(
		deferredFile,
		JSON.stringify({ version: 1, entries: [...(deferred?.entries ?? []), { owner: "m1", item: { text: "child deferred" } }], updatedAt: Date.now() }),
		"utf8",
	);
});
