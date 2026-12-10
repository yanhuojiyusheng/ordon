/**
 * Crash-leftover probe: before the rename lands, `fs.renameSync` is swapped for "write ready, then wait for release",
 * so the parent can SIGKILL this process at the exact moment when the tmp file exists but was never published.
 *
 * The patch must be applied **before** importing the module under test: only then does `syncBuiltinESMExports()` sync
 * the override into the live bindings of the named imports inside `src/`. argv: `<cwd> <ready> <release>`.
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

const [cwd, ready, release] = process.argv.slice(2);
if (cwd === undefined || ready === undefined || release === undefined) throw new Error("journal-crash.probe: missing argv");
let armed = true;
const rename = fs.renameSync;
const patched = (source: string, target: string): void => {
	if (armed && basename(target) === "tasks.json") {
		armed = false;
		fs.writeFileSync(ready, "ready");
		const pause = new Int32Array(new SharedArrayBuffer(4));
		const deadline = Date.now() + 15_000;
		while (!fs.existsSync(release) && Date.now() < deadline) Atomics.wait(pause, 0, 0, 10);
		if (!fs.existsSync(release)) throw new Error("crash probe timed out waiting for release");
	}
	rename(source, target);
};
(fs as unknown as { renameSync: typeof patched }).renameSync = patched;
syncBuiltinESMExports();

const { updateTasks } = await import("../../../src/workflow/task-journal.ts");
const { stewardPaths } = await import("../../../src/project/paths.ts");
updateTasks(stewardPaths(cwd), (tasks) => [
	...tasks,
	{
		taskId: "crash-row",
		target: "w1",
		text: "crash",
		sessionId: "sess-crash",
		sender: "Sam",
		generation: 1,
		acceptedAt: 1001,
	},
]);
