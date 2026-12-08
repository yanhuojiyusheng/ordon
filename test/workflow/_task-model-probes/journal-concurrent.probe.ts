/**
 * 并发写 journal 的探针：两个进程各追加 8 条不同工单，验证「读改写都在同一把锁内」。
 *
 * argv：`<cwd> <prefix> <count>`；由 `spawnProbe` 起，进程内失败即非零退出。
 */
import { stewardPaths } from "../../../src/project/paths.ts";
import { updateTasks } from "../../../src/workflow/task-journal.ts";

const [cwd, prefix, count] = process.argv.slice(2);
if (cwd === undefined || prefix === undefined || count === undefined) throw new Error("journal-concurrent.probe：缺 argv");
const paths = stewardPaths(cwd);
for (let i = 0; i < Number(count); i += 1) {
	updateTasks(paths, (tasks) => [
		...tasks,
		{
			taskId: `${prefix}-${i}`,
			target: "w1",
			text: `${prefix} ${i}`,
			sessionId: `sess-${prefix}`,
			sender: "阿岩",
			generation: 1,
			acceptedAt: 1000 + i,
		},
	]);
}
