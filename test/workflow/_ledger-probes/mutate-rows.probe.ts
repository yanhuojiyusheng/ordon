/**
 * Real multi-process concurrent writing: one child inserts `count` rows with its own prefix into the shared ledger
 * while the parent edits its own row at the same time.
 *
 * Each round takes the lock only once (`retry: { attempts: 1, intervalMs: 0 }`); if it fails, it backs off randomly
 * and retries, because blocking synchronously on the lock under contention livelocks and hangs the whole case.
 * If the write cannot happen it exits with code 3 (the done file says "unapplied"), and the parent treats that as a
 * failure instead of waiting for a timeout.
 *
 * argv: [root, prefix, count, doneFile]
 */
import { writeFileSync } from "node:fs";
import { stewardPaths } from "../../../src/project/paths.ts";
import { TaskStore } from "../../../src/workflow/task-store.ts";

const [root, prefix, rawCount, doneFile] = process.argv.slice(2);
if (!root || !prefix || !rawCount || !doneFile) throw new Error("missing arguments");
const count = Number(rawCount);

const store = new TaskStore(stewardPaths(root));
store.load();
const sleep = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

for (let i = 0; i < count; i += 1) {
	const id = `${prefix}-${i}`;
	let applied = false;
	for (let attempt = 0; attempt < 400 && !applied; attempt += 1) {
		const res = store.mutate(
			(tasks, markDirty) => {
				tasks.set(id, {
					taskId: id,
					target: "w1",
					assigner: "boss",
					assignerLabel: "boss",
					text: `work for ${id}`,
					state: "active",
					reportPath: "",
					createdAt: 1000 + i,
				});
				markDirty();
			},
			{ retry: { attempts: 1, intervalMs: 0 } },
		);
		if (res.applied === true) applied = true;
		else await sleep(1 + Math.floor(Math.random() * 4));
	}
	if (!applied) {
		writeFileSync(doneFile, "unapplied");
		process.exit(3);
	}
}
writeFileSync(doneFile, "done");
process.exit(0);
