/**
 * 前台会话持有 checkout 的子进程：把成员 checkout 交给它的 rack，然后停在那里等父进程推进。
 *
 * 交接由三个文件推进（父进程摆好现场才写下一个）：
 * `ready`（已拿到 checkout 记录）→ `startRack` → `rackReady`（rack pid）。
 * `PI_STEWARD_TEST_HOLDER_DEADLINE_AT` 是父进程算好的绝对截止时间：放行门只防「父进程永远不写
 * startRack」的挂死，与父进程两段等待共享同一个预算。
 */
import { existsSync, renameSync, writeFileSync } from "node:fs";
import type { TaskOutcome } from "../../../src/rack/host.ts";
import { StewardRuntime } from "../../../src/workflow/runtime.ts";

const [cwd, ready, rackReady, startRack] = process.argv.slice(2) as [string, string, string, string];

function publish(path: string, text: string): void {
	writeFileSync(`${path}.tmp`, text);
	renameSync(`${path}.tmp`, path);
}

const runtime = new StewardRuntime({ cwd, deliverToBoss: () => {} });
runtime.writers.set("other-task", "w2");
runtime.pool.runTask = async (name: string): Promise<TaskOutcome> => {
	const record = runtime.worktreeList()[0];
	if (!record) throw new Error("拿去 checkout 记录却空了");
	publish(ready, JSON.stringify({ taskId: record.taskId, path: record.path }));
	const deadline = Number(process.env.PI_STEWARD_TEST_HOLDER_DEADLINE_AT);
	while (!existsSync(startRack) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
	if (!existsSync(startRack)) throw new Error("timed out waiting to start rack");
	const rack = await runtime.pool.ensureMember(name);
	const hello = await rack.send({ type: "hello" });
	publish(rackReady, String(hello.pid));
	return new Promise<TaskOutcome>(() => {});
};
await runtime.talk("w1", "hold checkout");
