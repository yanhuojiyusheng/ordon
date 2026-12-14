import { join } from "node:path";
import { stewardPaths } from "../../../src/project/paths.ts";
import { alignDepartments } from "../../../src/team/department.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../../src/team/team.ts";

import { StewardRuntime } from "../../../src/workflow/runtime.ts";
import { readTaskLedger, writeTaskLedger, type UnifiedTaskRecord } from "../../../src/workflow/task-store.ts";

/**
 * A real crash window, not a simulation: this process delivers to a boss barrier (the receipt is parked in memory only), commits its deliverable file
 * on disk, then SIGKILLs itself so the next process finds the ledger marker set with the body nowhere in memory. Whatever the restarted process
 * announces must therefore come from the durable copy alone.
 */
export const CRASH_PROBE_TASK_ID = "t-crash-kill";
export const CRASH_PROBE_SIBLING_ID = "t-crash-kill-b";
export const CRASH_PROBE_BODY = "Recovered body: the real submission text, not a bare path pointer.";

const dir = process.env.STEWARD_PROBE_DIR;
if (!dir) {
	console.error("STEWARD_PROBE_DIR missing");
	process.exit(2);
}
const paths = stewardPaths(dir);
ensureDirs(paths);
const team = loadTeam(paths);
hireMembers(team, paths, [{ name: "w1", codename: "Alex", role: "worker", department: "core" }]);
alignDepartments(team);
saveTeam(paths, team);

const record: UnifiedTaskRecord = {
	assignerLabel: "boss",
	text: "crash window deliver",
	state: "active",
	createdAt: Date.now(),
	generation: 1,
	reportPath: join(paths.projectRoot, ".pi/steward", "crash-report.md"),
	taskId: CRASH_PROBE_TASK_ID,
	target: "w1",
	assigner: "boss",
} as UnifiedTaskRecord;
const sibling = { ...record, taskId: CRASH_PROBE_SIBLING_ID } as UnifiedTaskRecord;
const ledger = readTaskLedger(paths);
ledger.set(record.taskId, record);
ledger.set(sibling.taskId, sibling);
writeTaskLedger(paths, ledger);

const bossMsgs: string[] = [];
const rt = new StewardRuntime({
	cwd: dir,
	sessionId: "sess-crash-probe",
	deliverToBoss: (text: string) => {
		bossMsgs.push(text);
	},
	idleCoalesceMs: 0,
});
rt.tracker.hydrate();
rt.pool.setContext = async () => {};
rt.pool.insert = async () => "";
rt.start();
const barriers = (rt as unknown as { waitBarriers: { arm(owner: string, ids: string[]): unknown } }).waitBarriers;
barriers.arm("boss", [CRASH_PROBE_TASK_ID, CRASH_PROBE_SIBLING_ID]);
const fields = { summary: CRASH_PROBE_BODY };
const delivered = await rt.handleMemberRpc("w1", {
	kind: "deliver",
	generation: 1,
	taskId: CRASH_PROBE_TASK_ID,
	fields,
	body: CRASH_PROBE_BODY,
});
if (!delivered.ok) {
	console.error(`deliver failed: ${delivered.text}`);
	rt.stop();
	process.exit(3);
}
// The receipt is held by the in-memory barrier only, so the kill below loses it while the ledger marker and the committed file stay.
process.stdout.write(
	`CRASH-READY bossMsgs=${bossMsgs.length} marker=${readTaskLedger(paths).get(CRASH_PROBE_TASK_ID)?.deliverableReceiptPending === true}\n`,
);
// No orderly stop: a SIGKILL is the window itself, so nothing in-memory gets a chance to persist or route.
process.kill(process.pid, "SIGKILL");
