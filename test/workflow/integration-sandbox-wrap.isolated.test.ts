import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reportFile, stewardPaths } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import type { DeliverableVerdict } from "../../src/workflow/deliverable.ts";
import {
	AcceptanceRunner,
	runIntegrationCandidateChecks,
	type RunAcceptanceChecksOptions,
} from "../../src/workflow/acceptance-runner.js";
import { readWorkflowHistory, readWorkflowLedger } from "../../src/workflow/graph-store.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { freshTemplateRepo, trackRuntime, } from "../helpers/fixture.ts";

const { sandboxState, sandboxCalls, readonlySandboxCalls } = vi.hoisted(() => ({
	sandboxState: { available: true },
	sandboxCalls: [] as Array<{ command: string; cwd: string }>,
	readonlySandboxCalls: [] as Array<{ command: string; cwd: string; cacheKey?: string }>,
}));

// Deterministic sandbox capability: the real bwrap probe depends on the host machine, but the
// sandbox-contract wiring must be verifiable everywhere. The wrap itself stays a pass-through so
// commands still run for real inside the candidate worktree.
vi.mock("../../src/workflow/readonly.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/workflow/readonly.js")>();
	return {
		...actual,
		sandboxAvailable: () => sandboxState.available,
		sandboxCommand: (command: string, cwd: string, options?: { cacheKey?: string }) => {
			readonlySandboxCalls.push({ command, cwd, ...(options?.cacheKey ? { cacheKey: options.cacheKey } : {}) });
			return ["bash", "-lc", command];
		},
		worktreeSandboxCommand: (command: string, cwd: string) => {
			sandboxCalls.push({ command, cwd });
			return ["bash", "-lc", command];
		},
	};
});

afterEach(() => {
	vi.restoreAllMocks();
	sandboxState.available = true;
	sandboxCalls.length = 0;
	readonlySandboxCalls.length = 0;
});

function gitIn(dir: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function freshGitRepo(prefix: string): string {
	return freshTemplateRepo(prefix.replace(/^steward-/, "").replace(/-+$/, "") || "git", { branch: "master", files: { "a.ts": "export const a = 1;\n" }, userName: "Test", userEmail: "test@example.com" });
}

function addWorkerWorktree(dir: string, name: string): string {
	const baseSha = gitIn(dir, "rev-parse", "HEAD");
	const wtDir = join(dir, ".pi", "steward", "worktrees", name);
	gitIn(dir, "worktree", "add", "-b", `steward/${name}`, wtDir, baseSha);
	return wtDir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

interface GraphHarness {
	dir: string;
	paths: ReturnType<typeof stewardPaths>;
	rt: StewardRuntime;
	deliverAs: (memberName: string, taskId: string, summary: string, onBeforeDeliver?: () => void) => void;
	waitForMemberRunning: (memberName: string) => Promise<void>;
}

function makeGraphHarness(prefix: string): GraphHarness {
	const dir = freshGitRepo(prefix);
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "Lin", role: "manager", department: "dev" },
		{ name: "w1", codename: "Ada", role: "worker", department: "dev" },
	]);
	saveTeam(paths, team);

	const rt = new StewardRuntime({
		cwd: dir,
		deliverToBoss: () => true,
		idleCoalesceMs: 0,
		useConfigNotifyCoalesce: false,
	});
	trackRuntime(rt);
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	rt.pool.setMemberDir = async () => {};
	rt.pool.resetExplorerContext = async () => ({ ok: true, chars: 0, fellBack: false, skipped: true });
	rt.pool.resetMemberContext = async () => ({ ok: true, mode: "fresh", chars: 0, skipped: true });

	const gates = new Map<string, (outcome: { status: "done" | "failed"; text: string }) => void>();
	rt.pool.runTask = async (member: string, _prompt: string, _timeoutMs?: number, signal?: AbortSignal) => {
		return await new Promise<{ status: "done" | "failed"; text: string }>((resolve) => {
			const gate = (outcome: { status: "done" | "failed"; text: string }) => {
				if (gates.get(member) === gate) gates.delete(member);
				resolve(outcome);
			};
			gates.set(member, gate);
			const onAbort = () => gate({ status: "failed", text: "aborted" });
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
		});
	};

	const deliverAs: GraphHarness["deliverAs"] = (memberName, taskId, summary, onBeforeDeliver) => {
		onBeforeDeliver?.();
		const sender = rt.reload().members[memberName]!;
		const nextVer = (rt.assignedTasks.get(taskId)?.deliverableVersion ?? 0) + 1;
		const out = (
			rt as unknown as {
				delivery: {
					deliverDeliverable: (
						m: typeof sender,
						ev: {
							kind: "deliver";
							generation: number;
							taskId: string;
							expectedVersion?: number;
							fields: { summary: string; verdict?: DeliverableVerdict };
						},
					) => { ok: boolean; version?: number; text?: string };
				};
			}
		).delivery.deliverDeliverable(sender, {
			kind: "deliver",
			generation: sender.generation ?? 1,
			taskId,
			expectedVersion: nextVer,
			fields: { summary },
		});
		if (!out.ok) throw new Error(`deliver failed: ${out.text ?? "unknown"}`);
		const done = gates.get(memberName);
		if (done) {
			gates.delete(memberName);
			done({ status: "done", text: summary });
		}
	};

	const waitForMemberRunning = (memberName: string) =>
		waitFor(() => gates.has(memberName), 10_000, `member ${memberName} running`);

	return { dir, paths, rt, deliverAs, waitForMemberRunning };
}

/**
 * Run a manager-owned pipeline whose run node has `integration: "always"` and whose base branch
 * advances while the agent step holds the workflow, so the engine reaches the trial-merge candidate run.
 */
async function runNonBossIntegrationPipeline(h: GraphHarness, runCommands: string[]) {
	const spy = vi.spyOn(AcceptanceRunner.prototype, "runChecks");
	const created = await h.rt.createWf("m1", {
		nodes: {
			step: { target: "w1", goal: "Prepare b.ts", writeScope: ["b.ts"] },
			check: { run: runCommands, integration: "always" },
		},
		edges: ["step -> check"],
	});
	expect(created.ok, created.message).toBe(true);
	const wfId = created.wfId!;
	await h.waitForMemberRunning("w1");

	// Advance the workflow's base branch (the department main branch) after the workflow worktree was cut.
	const deptWt = h.rt.departmentWorktreeOf("dev");
	expect(deptWt, "department worktree must exist").toBeTruthy();
	writeFileSync(join(deptWt!.path, "c.ts"), "export const c = 1;\n", "utf8");
	gitIn(deptWt!.path, "add", "c.ts");
	gitIn(deptWt!.path, "commit", "-m", "advance base");

	const stepTask = readWorkflowLedger(h.paths).workflows[wfId]!.nodes.step!.taskId!;
	const wtPath = h.rt.worktreeOf(wfId)!.path;
	h.deliverAs("w1", stepTask, "Step done", () => {
		writeFileSync(join(wtPath, "b.ts"), "export const b = 2;\n", "utf8");
	});

	await waitFor(
		() => readWorkflowLedger(h.paths).workflows[wfId]?.nodes.check?.state === "passed",
		15_000,
		`run node passed (${readWorkflowLedger(h.paths).workflows[wfId]?.nodes.check?.blockReason ?? ""})`,
	);
	return spy;
}

function runCheckOptions(spy: { mock: { calls: unknown[][] } }): RunAcceptanceChecksOptions[] {
	return spy.mock.calls.map((c) => c[0] as RunAcceptanceChecksOptions);
}

describe("integration candidate sandbox wrap", () => {
	it("runs integration candidate checks through the supplied sandboxWrap", async () => {
		const dir = freshGitRepo("steward-integ-wrap-");
		const paths = stewardPaths(dir);
		const wtDir = addWorkerWorktree(dir, "wt-wrap");
		writeFileSync(join(wtDir, "a.ts"), "export const a = 2;\n", "utf8");
		gitIn(wtDir, "add", "a.ts");
		gitIn(wtDir, "commit", "-m", "worker change");

		const wrapped: Array<{ command: string; cwd: string }> = [];
		const res = await runIntegrationCandidateChecks({
			paths,
			taskId: "t-integ-wrap",
			version: 1,
			owner: "m1",
			worktreePath: wtDir,
			targetDir: dir,
			baseBranch: "master",
			checks: ["echo wrapped-check"],
			runner: new AcceptanceRunner(),
			sandboxWrap: (command, cwd) => {
				wrapped.push({ command, cwd });
				return ["bash", "-lc", `${command} && echo via-wrapper`];
			},
		});

		expect(res.status).toBe("passed");
		expect(wrapped.map((w) => w.command)).toEqual(["echo wrapped-check"]);
		expect(wrapped[0]!.cwd).toContain("integration-t-integ-wrap-");
	});

	it("still runs integration candidate checks normally without a sandboxWrap", async () => {
		const dir = freshGitRepo("steward-integ-wrap-plain-");
		const paths = stewardPaths(dir);
		const wtDir = addWorkerWorktree(dir, "wt-plain");
		writeFileSync(join(wtDir, "a.ts"), "export const a = 3;\n", "utf8");
		gitIn(wtDir, "add", "a.ts");
		gitIn(wtDir, "commit", "-m", "worker change");

		const res = await runIntegrationCandidateChecks({
			paths,
			taskId: "t-integ-plain",
			version: 1,
			owner: "boss",
			worktreePath: wtDir,
			targetDir: dir,
			baseBranch: "master",
			checks: ["echo plain-check"],
			runner: new AcceptanceRunner(),
		});

		expect(res.status).toBe("passed");
	});

	it("forwards the non-boss sandboxWrap into integration candidate checks from the workflow engine", async () => {
		sandboxState.available = true;
		const h = makeGraphHarness("steward-integ-graph-nonboss-");
		const spy = await runNonBossIntegrationPipeline(h, ["echo integ-ok"]);

		const calls = runCheckOptions(spy);
		const gate = calls.find((o) => o.logTag === "gate");
		const integration = calls.find((o) => o.logTag === "integration");
		expect(gate, "gate run must execute").toBeTruthy();
		expect(integration, "integration candidate run must execute").toBeTruthy();
		expect(typeof gate!.sandboxWrap).toBe("function");
		expect(typeof integration!.sandboxWrap).toBe("function");

		sandboxCalls.length = 0;
		const argv = integration!.sandboxWrap!("echo probe", "/tmp/integration-probe");
		expect(argv).toEqual(["bash", "-lc", "echo probe"]);
		expect(sandboxCalls).toEqual([{ command: "echo probe", cwd: "/tmp/integration-probe" }]);
	});

	it("keeps boss integration gate runs unsandboxed", async () => {
		sandboxState.available = true;
		const h = makeGraphHarness("steward-integ-graph-boss-");
		const spy = vi.spyOn(AcceptanceRunner.prototype, "runChecks");

		const created = await h.rt.createWf("boss", {
			nodes: { check: { run: ["echo boss-ok"], integration: "always" } },
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitFor(
			() =>
				readWorkflowLedger(h.paths).workflows[wfId]?.nodes.check?.state === "passed" ||
				readWorkflowHistory(h.paths).some((record) => record.id === wfId),
			15_000,
			"boss run node settled",
		);

		const calls = runCheckOptions(spy);
		expect(calls.length).toBeGreaterThan(0);
		for (const call of calls) expect(call.sandboxWrap).toBeUndefined();
	});

	it("omits sandboxWrap from both gate and integration runs when no sandbox is available", async () => {
		sandboxState.available = false;
		const h = makeGraphHarness("steward-integ-graph-nosandbox-");
		const spy = await runNonBossIntegrationPipeline(h, ["echo nosandbox-ok"]);

		const calls = runCheckOptions(spy);
		const gate = calls.find((o) => o.logTag === "gate");
		const integration = calls.find((o) => o.logTag === "integration");
		expect(gate, "gate run must execute").toBeTruthy();
		expect(integration, "integration candidate run must execute").toBeTruthy();
		expect(gate!.sandboxWrap?.("echo probe", "/tmp/probe")).toBeUndefined();
		expect(integration!.sandboxWrap?.("echo probe", "/tmp/probe")).toBeUndefined();
		expect(sandboxCalls).toEqual([]);
	});

	it("wraps non-isolated non-boss read-only { run } gates in read-only sandboxCommand", async () => {
		sandboxState.available = true;
		const h = makeGraphHarness("steward-ro-run-sandbox-");
		const init = h.rt.ensureDepartmentWorktree("dev", { owner: "m1", assigner: "boss" });
		expect(init.ok, init.message).toBe(true);
		const deptWt = h.rt.departmentWorktreeOf("dev")!;
		const spy = vi.spyOn(AcceptanceRunner.prototype, "runChecks");

		// Pure read-only workflow owned by manager m1 runs in the department worktree (`target.isolated === false`)
		// and MUST still wrap its `{ run }` gate through read-only `sandboxCommand`.
		const created = await h.rt.createWf("m1", {
			nodes: { check: { run: ["ls"] } },
		});
		expect(created.ok, created.message).toBe(true);
		const wfId = created.wfId!;
		await waitFor(
			() =>
				readWorkflowLedger(h.paths).workflows[wfId]?.nodes.check?.state === "passed" ||
				readWorkflowHistory(h.paths).some((record) => record.id === wfId),
			15_000,
			"non-isolated read-only manager run node settled",
		);

		const calls = runCheckOptions(spy);
		const gate = calls.find((o) => o.logTag === "gate");
		expect(gate, "gate run must execute").toBeTruthy();
		expect(typeof gate!.sandboxWrap).toBe("function");
		expect(readonlySandboxCalls.some((c) => c.command === "ls" && c.cwd === deptWt.path && c.cacheKey === "m1")).toBe(true);
		expect(sandboxCalls).toEqual([]);
	});

	it("prepends both node_modules/.bin and .venv/bin into AcceptanceRunner PATH", async () => {
		const dir = freshGitRepo("steward-venv-bin-");
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		const nmBin = join(dir, "node_modules", ".bin");
		const venvBin = join(dir, ".venv", "bin");
		mkdirSync(nmBin, { recursive: true });
		mkdirSync(venvBin, { recursive: true });
		const pyTool = join(venvBin, "fake-pytest-bin");
		writeFileSync(pyTool, "#!/usr/bin/env bash\necho fake-pytest-ok\n", "utf8");
		chmodSync(pyTool, 0o755);

		const runner = new AcceptanceRunner();
		const res = await runner.runChecks({
			paths,
			taskId: "t-venv-bin",
			version: 1,
			owner: "boss",
			cwd: dir,
			checks: ["fake-pytest-bin"],
			logTag: "gate",
		});
		expect(res.ok, res.firstFailure?.errorSnippet).toBe(true);
	});

	it("sandboxes manager bg_task under frozen worktrees and active readOnly tasks, and applies PATH env prefix on writable worktrees", async () => {
		sandboxState.available = true;
		const h = makeGraphHarness("steward-bg-sandbox-wire-");
		const nmBin = join(h.dir, "node_modules", ".bin");
		const venvBin = join(h.dir, ".venv", "bin");
		mkdirSync(nmBin, { recursive: true });
		mkdirSync(venvBin, { recursive: true });

		const init = h.rt.ensureDepartmentWorktree("dev", { owner: "m1", assigner: "boss" });
		expect(init.ok, init.message).toBe(true);
		const deptWt = h.rt.departmentWorktreeOf("dev")!;

		// 1. Writable department worktree bg_task must get worktreeSandboxCommand AND applyEnvPrefix (PATH includes node_modules/.bin & .venv/bin).
		sandboxCalls.length = 0;
		readonlySandboxCalls.length = 0;
		const writable = h.rt.runBgTask("m1", { action: "start", command: "ls" }, 1);
		expect(writable.ok, writable.text).toBe(true);
		expect(writable.task?.sandboxed).toBe(true);
		expect(sandboxCalls.some((c) => c.cwd === deptWt.path && c.command.includes(nmBin) && c.command.includes(venvBin))).toBe(true);
		if (writable.task?.id) {
			await waitFor(() => h.rt.bgTasks.status("m1", writable.task!.id).task?.status !== "running");
		}

		// 2. Delivered pending_review worktree (frozen) bg_task must wrap read-only test commands in read-only sandboxCommand.
		const task = await h.rt.createTask("w1", "Deliver frozen feature", "m1", undefined, { isolate: true });
		await h.waitForMemberRunning("w1");
		const wt = h.rt.worktreeOf(task.taskId)!;
		h.deliverAs("w1", task.taskId, "Done", () => {
			writeFileSync(join(wt.path, "feat.ts"), "export const feat = 1;\n", "utf8");
		});
		sandboxCalls.length = 0;
		readonlySandboxCalls.length = 0;
		const frozen = h.rt.runBgTask("m1", { action: "start", taskId: task.taskId, command: "git status" }, 1);
		expect(frozen.ok, frozen.text).toBe(true);
		expect(frozen.task?.sandboxed).toBe(true);
		expect(readonlySandboxCalls.some((c) => c.cwd === wt.path && c.command.includes("git status"))).toBe(true);
		expect(sandboxCalls).toEqual([]);
		if (frozen.task?.id) {
			await waitFor(() => h.rt.bgTasks.status("m1", frozen.task!.id).task?.status !== "running");
		}

		// 3. Manager holding an active readOnly task must wrap bg_task in read-only sandboxCommand (not unsandboxed on host).
		(h.rt as unknown as {
			tasks: {
				mutateAssignedTasks: (
					mutate: (tasks: Map<string, Record<string, unknown>>, markDirty: () => void) => void,
				) => unknown;
			};
		}).tasks.mutateAssignedTasks((tasks, markDirty) => {
			tasks.set("t-ro-mgr", {
				taskId: "t-ro-mgr",
				target: "m1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "Goal: read-only audit",
				state: "active",
				reportPath: reportFile(h.paths, "t-ro-mgr"),
				readOnly: true,
				createdAt: Date.now(),
			});
			markDirty();
		});
		sandboxCalls.length = 0;
		readonlySandboxCalls.length = 0;
		const roBg = h.rt.runBgTask("m1", { action: "start", command: "ls" }, 1);
		expect(roBg.ok, roBg.text).toBe(true);
		expect(roBg.task?.sandboxed).toBe(true);
		expect(readonlySandboxCalls.some((c) => c.cwd === deptWt.path && c.command.includes("ls"))).toBe(true);
		expect(sandboxCalls).toEqual([]);
		if (roBg.task?.id) {
			await waitFor(() => h.rt.bgTasks.status("m1", roBg.task!.id).task?.status !== "running");
		}
	});
});
