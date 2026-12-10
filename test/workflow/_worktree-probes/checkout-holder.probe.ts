/**
 * Child process holding the checkout for the foreground session: it hands the member checkout to its rack, then stays put waiting for the parent to advance.
 *
 * The handoff goes through three files (the parent writes the next one only after staging the scenario):
 * `ready` (checkout record obtained) -> `startRack` -> `rackReady` (rack pid).
 * `PI_STEWARD_TEST_HOLDER_DEADLINE_AT` is the absolute deadline computed by the parent: the release gate only guards against a parent that never
 * writes `startRack`, sharing one budget with the parent's two waits.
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
	if (!record) throw new Error("checkout record expected but was empty");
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
