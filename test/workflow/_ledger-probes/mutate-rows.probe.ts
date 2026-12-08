/**
 * 真多进程并发写：一个子进程往统一账本里插 `count` 行自己的前缀，父进程同时在改自己那一行。
 *
 * 每次只抢一次锁（`retry: { attempts: 1, intervalMs: 0 }`），抢不到就随机退避再抢：同步等锁在多方争抢时
 * 会活锁，卡死整条用例。写不出就退出码 3（done 文件写 "unapplied"），父进程据此判失败而不是干等超时。
 *
 * argv: [root, prefix, count, doneFile]
 */
import { writeFileSync } from "node:fs";
import { stewardPaths } from "../../../src/project/paths.ts";
import { TaskStore } from "../../../src/workflow/task-store.ts";

const [root, prefix, rawCount, doneFile] = process.argv.slice(2);
if (!root || !prefix || !rawCount || !doneFile) throw new Error("参数不全");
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
					text: `${id} 的活`,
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
