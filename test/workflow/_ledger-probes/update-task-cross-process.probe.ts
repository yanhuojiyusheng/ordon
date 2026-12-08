/**
 * 锁外合并的跨进程对手：先抢占 `state.sqlite` 独占锁并阻塞一段时间，再读账本、把**自己那一半**契约字段
 * 合并进账本写回。
 *
 * 父进程随后走 `updateTask`：若它拿陈旧快照在锁内盲写，子进程已写的 `context`/`files` 会被回写抹掉；
 * 正确实现（锁内重读 + 局部合并）必须保住两边各自的字段。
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
	throw new Error("参数不全");

const paths = stewardPaths(root);
const release = acquireProjectLock(
	join(paths.locks, "state.sqlite"),
	"exclusive",
);
try {
	writeFileSync(readyFile, "ready");
	const until = Date.now() + 150;
	while (Date.now() < until) {
		// 同步忙等：持锁期间不能被 await 让出事件循环（锁是同步 API，跨 await 持锁是红线）。
	}
	const ledger = readTaskLedger(paths);
	const rec = ledger.get(taskId);
	if (!rec) {
		writeFileSync(doneFile, "missing");
		process.exitCode = 1;
	} else {
		const patch =
			mode === "goal"
				? { context: "子进程补充的上下文" }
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
