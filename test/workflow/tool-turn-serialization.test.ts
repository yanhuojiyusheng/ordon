import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { registerBossTools } from "../../src/tools/boss/index.js";
import { createMemberTools } from "../../src/tools/member/index.js";
import { StewardRuntime } from "../../src/workflow/runtime.js";
import { git } from "../../src/workflow/worktree.js";
import { hireApproved } from "../helpers/team-factory.js";
import { freshRepo, internals } from "./_worktree-fixture.js";

it("execution-mode contract: stateful/mutex tools declare executionMode=sequential, while the pure dispatcher create_task keeps the default so batches stay parallel", () => {
	const bossTools = new Map<string, ToolDefinition>();
	const fakePi = {
		registerTool(tool: ToolDefinition) {
			bossTools.set(tool.name, tool);
		},
	} as unknown as ExtensionAPI;
	registerBossTools(
		fakePi,
		() => {
			throw new Error("unused");
		},
		() => {},
		() => {},
	);

	const bossSequential = [
		"worktree",
		"finish_task",
		"dept",
		"hire",
		"fire",
		"pause",
		"resume",
		"rework_task",
		"update_task",
		"wait",
	];
	for (const name of bossSequential) {
		expect(bossTools.get(name)?.executionMode, `Boss ${name} must declare executionMode: "sequential"`).toBe("sequential");
	}
	for (const name of ["create_task", "get_task", "board", "note", "plan", "talk"]) {
		expect(bossTools.get(name)?.executionMode, `Boss ${name} keeps the default concurrent mode`).toBeUndefined();
	}

	const memberTools = createMemberTools(
		[
			"worktree",
			"finish_task",
			"dept",
			"hire",
			"fire",
			"rework_task",
			"update_task",
			"report",
			"wait",
			"create_task",
			"get_task",
			"board",
			"note",
			"plan",
			"talk",
		],
		1,
		"manager",
		"Platform",
		() => true,
		() => {},
	);
	const memberByName = new Map(memberTools.map((tool) => [tool.name, tool] as const));
	for (const name of ["worktree", "finish_task", "dept", "hire", "fire", "rework_task", "update_task", "report", "wait"]) {
		expect(memberByName.get(name)?.executionMode, `Member ${name} must declare executionMode: "sequential"`).toBe("sequential");
	}
	for (const name of ["create_task", "get_task", "board", "note", "plan", "talk"]) {
		expect(memberByName.get(name)?.executionMode, `Member ${name} keeps the default concurrent mode`).toBeUndefined();
	}
});

it("in-flight settleWorktree serialization and new-task start waiting: a new task does not jump the queue before the merge finishes, starts from the latest HEAD after it, and two settles do not step on each other", async () => {
	const dir = freshRepo("settle-barrier");
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
	try {
		await hireApproved(runtime, [
			{ name: "m1", codename: "Manny", role: "manager", department: "Platform" },
			{ name: "w1", codename: "Ace", role: "worker", department: "" },
		]);

		const events: string[] = [];
		let releaseDirGate: (() => void) | undefined;
		let releaseDirEnteredResolve: (() => void) | undefined;
		const releaseDirEntered = new Promise<void>((resolve) => {
			releaseDirEnteredResolve = resolve;
		});

		const pool = runtime.pool as unknown as {
			setContext: () => Promise<void>;
			setMemberDir: (member: string, nextDir: string | undefined) => Promise<void>;
			releaseMemberDir: (member: string, expectedDir: string) => Promise<{ confirmed: boolean }>;
			runTask: (member: string) => Promise<{ status: "done"; text: string }>;
		};
		pool.setContext = async () => {};
		pool.setMemberDir = async () => {};
		pool.releaseMemberDir = async () => {
			events.push("settle1:release-enter");
			releaseDirEnteredResolve?.();
			await new Promise<void>((resolve) => {
				releaseDirGate = resolve;
			});
			events.push("settle1:release-exit");
			return { confirmed: true };
		};
		let observedHeadWhenTaskRan = "";
		pool.runTask = async (member: string) => {
			events.push(`task:${member}:start`);
			observedHeadWhenTaskRan = git(dir, ["rev-parse", "HEAD"]).stdout.trim();
			return { status: "done", text: "ok" };
		};

		// Prepare a department main-branch worktree with a resident manager, and commit one real change in it
		const initRes = await runtime.ensureDepartmentWorktree("Platform", { owner: "m1", assigner: "boss" });
		if (!initRes.ok) throw new Error(initRes.message);
		const deptWt = initRes.record;
		const bindWarn = await runtime.bindMemberWorktree("m1", deptWt);
		expect(bindWarn).toBeUndefined();
		const beforeMergeHead = git(dir, ["rev-parse", "HEAD"]).stdout.trim();
		writeFileSync(join(deptWt.path, "merged.txt"), "from dept branch\n");
		git(deptWt.path, ["add", "merged.txt"]);
		git(deptWt.path, ["commit", "-m", "feat: dept change"]);

		const { worktrees } = internals(runtime);

		// 1) start the first settleWorktree(merge), deliberately stuck in the releaseMemberDir async window
		const settle1Promise = runtime.settleWorktree(deptWt.taskId, "merge");
		await releaseDirEntered;
		expect(worktrees.isSettling()).toBe(true);

		// 2) while the merge is in flight, concurrently:
		//    - start a second settleWorktree (it must queue behind the first, not step on it)
		//    - dispatch a main-directory write task to w1 (it may only start after the merge completes, avoiding mainWriter conflict or a stale HEAD read)
		const settle2Promise = worktrees.settleWorktree("t-nonexistent", "drop", () => {
			events.push("settle2:run");
			return { ok: true, message: "noop" };
		});
		await runtime.createTask("w1", "new task after the merge");

		// Yield to microtasks and the event loop briefly: settle2 and w1 must not start before settle1 is released
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(events).toEqual(["settle1:release-enter"]);

		// 3) release settle1 to complete the merge
		releaseDirGate?.();
		const [res1, res2] = await Promise.all([settle1Promise, settle2Promise]);
		await runtime.settlePending(5_000);

		expect(res1.ok, res1.message).toBe(true);
		expect(res2.ok, res2.message).toBe(true);
		expect(worktrees.isSettling()).toBe(false);

		// Verify strict ordering: only after settle1 fully finishes (including git merge) do settle2 and the new task start, and the new task sees the post-merge HEAD
		const afterMergeHead = git(dir, ["rev-parse", "HEAD"]).stdout.trim();
		expect(afterMergeHead).not.toBe(beforeMergeHead);
		expect(observedHeadWhenTaskRan).toBe(afterMergeHead);
		expect(events.indexOf("settle1:release-exit")).toBeLessThan(events.indexOf("settle2:run"));
		expect(events.indexOf("settle1:release-exit")).toBeLessThan(events.indexOf("task:w1:start"));
	} finally {
		runtime.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
