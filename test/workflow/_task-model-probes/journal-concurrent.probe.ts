/**
 * Probe for concurrent journal writes: two processes each append 8 rows for different tasks, verifying that
 * "reads and writes all happen inside the same lock".
 *
 * argv: `<cwd> <prefix> <count>`; started by `spawnProbe`, and any in-process failure exits non-zero.
 */
import { stewardPaths } from "../../../src/project/paths.ts";
import { updateTasks } from "../../../src/workflow/task-journal.ts";

const [cwd, prefix, count] = process.argv.slice(2);
if (cwd === undefined || prefix === undefined || count === undefined) throw new Error("journal-concurrent.probe: missing argv");
const paths = stewardPaths(cwd);
for (let i = 0; i < Number(count); i += 1) {
	updateTasks(paths, (tasks) => [
		...tasks,
		{
			taskId: `${prefix}-${i}`,
			target: "w1",
			text: `${prefix} ${i}`,
			sessionId: `sess-${prefix}`,
			sender: "Sam",
			generation: 1,
			acceptedAt: 1000 + i,
		},
	]);
}
