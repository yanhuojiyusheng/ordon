/**
 * `approval` cross-process probe script (started by `approval.test.ts` through `spawnProbe`):
 * at the child's top level `fs.renameSync` is gated first (write `ready` then wait for `release`),
 * and only then is `workflow/runtime.ts` loaded dynamically to write the approval file — used to verify cross-process write serialization.
 *
 * Usage: approval-race.ts <cwd> <ready> <release> <submit|reject|approve>
 */
import fs from "node:fs";
import { basename } from "node:path";
import { syncBuiltinESMExports } from "node:module";

const [cwd, ready, release, action] = process.argv.slice(2) as [string, string, string, string];

const rename = fs.renameSync;
fs.renameSync = ((source: fs.PathLike, target: fs.PathLike) => {
	if (basename(String(target)) === "approval.json" && !fs.existsSync(ready)) {
		fs.writeFileSync(ready, "ready");
		const deadline = Date.now() + 10_000;
		const pause = new Int32Array(new SharedArrayBuffer(4));
		while (!fs.existsSync(release) && Date.now() < deadline) Atomics.wait(pause, 0, 0, 10);
		if (!fs.existsSync(release)) throw new Error("wait for approval race timed out");
	}
	rename(source, target);
}) as typeof fs.renameSync;
syncBuiltinESMExports();

const module = new URL("../../../src/workflow/runtime.ts", import.meta.url).href;
const { StewardRuntime } = await import(module);
const owner = new StewardRuntime({ cwd, deliverToBoss: () => {} });
try {
	if (action === "submit") await owner.hire([{ name: "first", role: "worker" }]);
	else if (action === "reject") {
		if (!owner.rejectHire().ok) throw new Error("rejection was not saved");
	} else if (!(await owner.approveHire()).ok) throw new Error("approval was not saved");
} finally {
	owner.stop();
}
