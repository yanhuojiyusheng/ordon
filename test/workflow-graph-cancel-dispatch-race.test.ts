import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { stewardPaths } from "../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../src/team/team.ts";
import { readWorkflowLedger } from "../src/workflow/graph-store.ts";
import { StewardRuntime } from "../src/workflow/runtime.ts";
import { readTaskHistory } from "../src/workflow/task-history.ts";

const tmpDirs: string[] = [];
const runtimes: StewardRuntime[] = [];

afterEach(async () => {
	for (const rt of runtimes.splice(0)) {
		try {
			await rt.stopAndWait();
		} catch {
			// best effort
		}
	}
	for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("cancels the task created by an in-flight dispatch when its workflow was cancelled before dispatch returned", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-wf-cancel-dispatch-race-"));
	tmpDirs.push(dir);
	execFileSync("git", ["init", "-b", "master"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
	writeFileSync(join(dir, "app.ts"), "export const v = 1;\n", "utf8");
	execFileSync("git", ["add", "."], { cwd: dir });
	execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });

	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", codename: "Ada", role: "worker", department: "" }]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => true,
		idleCoalesceMs: 0,
		useConfigNotifyCoalesce: false,
	});
	runtimes.push(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.runTask = async () => ({ status: "done", text: "ok" });

	let signalDispatchStarted!: () => void;
	const dispatchStarted = new Promise<void>((resolve) => {
		signalDispatchStarted = resolve;
	});
	let releaseDispatch!: () => void;
	const dispatchGate = new Promise<void>((resolve) => {
		releaseDispatch = resolve;
	});
	const originalCreateTask = rt.createTask.bind(rt);
	let intercepted = false;
	let createdTaskId: string | undefined;
	rt.createTask = (async (...args: Parameters<StewardRuntime["createTask"]>) => {
		if (!intercepted) {
			intercepted = true;
			signalDispatchStarted();
			await dispatchGate;
		}
		const res = await originalCreateTask(...args);
		createdTaskId = res.taskId;
		return res;
	}) as StewardRuntime["createTask"];

	const creating = rt.handleWorkflowAction("boss", {
		action: "create",
		name: "cancel-race",
		nodes: { work: { target: "w1", goal: "Race task" } },
	});
	await dispatchStarted;
	const wfId = Object.keys(readWorkflowLedger(paths).workflows)[0]!;
	expect(wfId).toBeTruthy();
	const cancelled = await rt.handleWorkflowAction("boss", { action: "cancel", workflowId: wfId });
	expect(cancelled.ok).toBe(true);
	expect(readWorkflowLedger(paths).workflows[wfId]).toBeUndefined();

	releaseDispatch();
	await creating;
	expect(createdTaskId).toBeTruthy();
	expect(rt.assignedTasks.has(createdTaskId!)).toBe(false);
	expect((rt as unknown as { pending: Set<string> }).pending.has(createdTaskId!)).toBe(false);
	expect(readTaskHistory(paths).find((h) => h.taskId === createdTaskId)?.outcome).toBe("cancelled");
});
