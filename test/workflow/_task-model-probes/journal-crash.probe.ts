/**
 * 崩溃残骸探针：rename 落地前把 `fs.renameSync` 换成「写 ready 后等 release」，
 * 让父进程能在「已写 tmp、未发布」这一刻 SIGKILL 掉本进程。
 *
 * 补丁必须在 import 被测模块**之前**打上：`syncBuiltinESMExports()` 才会把覆写同步成
 * `src/` 里命名导入的活绑定。argv：`<cwd> <ready> <release>`。
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

const [cwd, ready, release] = process.argv.slice(2);
if (cwd === undefined || ready === undefined || release === undefined) throw new Error("journal-crash.probe：缺 argv");
let armed = true;
const rename = fs.renameSync;
const patched = (source: string, target: string): void => {
	if (armed && basename(target) === "tasks.json") {
		armed = false;
		fs.writeFileSync(ready, "ready");
		const pause = new Int32Array(new SharedArrayBuffer(4));
		const deadline = Date.now() + 15_000;
		while (!fs.existsSync(release) && Date.now() < deadline) Atomics.wait(pause, 0, 0, 10);
		if (!fs.existsSync(release)) throw new Error("crash 探针等待超时");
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
		sender: "阿岩",
		generation: 1,
		acceptedAt: 1001,
	},
]);
