/**
 * The cross-process counterpart of merging outside the lock: it first grabs the `state.sqlite` exclusive lock and
 * blocks for a while, then reads the ledger and merges **its own half** of the contract fields into it, writing back.
 *
 * The parent then runs `updateTask`: if it blind-writes inside the lock from a stale snapshot, the `context`/`files`
 * the child already wrote are wiped by that write-back; a correct implementation (re-read inside the lock + local
 * merge) must preserve each side's own fields.
 *
 * argv: [root, taskId, mode("goal"|"title"), readyFile, doneFile]
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { acquireProjectLock } from "../../../src/project/lock.ts";
import { stewardPaths } from "../../../src/project/paths.ts";
import { mergeTaskBrief } from "../../../src/workflow/brief.ts";
import {
	readTaskLedger,
	writeTaskLedger,
} from "../../../src/workflow/task-store.ts";

const [root, taskId, mode, readyFile, doneFile] = process.argv.slice(2);
if (!root || !taskId || !mode || !readyFile || !doneFile)
	throw new Error("missing arguments");

const paths = stewardPaths(root);
const release = acquireProjectLock(
	join(paths.locks, "state.sqlite"),
	"exclusive",
);
try {
	writeFileSync(readyFile, "ready");
	const until = Date.now() + 150;
	while (Date.now() < until) {
		// Synchronous busy-wait: the event loop must not be yielded to while holding the lock (the lock is a sync API, and holding it across an await is a red line).
	}
	const ledger = readTaskLedger(paths);
	const rec = ledger.get(taskId);
	if (!rec) {
		writeFileSync(doneFile, "missing");
		process.exitCode = 1;
	} else {
		const patch =
			mode === "goal"
				? { context: "context added by the child process" }
				: { files: ["src/child-file.ts"] };
		const merged = mergeTaskBrief(rec.text, patch, rec.brief);
		rec.text = merged.text;
		rec.brief = merged.brief;
		if (mode !== "goal" && rec.run) rec.run.files = merged.files;
		writeTaskLedger(paths, ledger);
		writeFileSync(doneFile, "done");
	}
} finally {
	release();
}
