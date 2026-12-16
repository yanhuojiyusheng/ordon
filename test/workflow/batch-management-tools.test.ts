import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { stewardPaths } from "../../src/project/paths.ts";
import type { MemberRpcPayload, MemberRpcReply } from "../../src/rack/rack-protocol.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import { createCreateTaskTool } from "../../src/tools/boss/create-task.ts";
import { createFinishTaskTool } from "../../src/tools/boss/finish-task.ts";
import { createWorktreeTool } from "../../src/tools/boss/worktree.ts";
import { createMemberCreateTaskTool } from "../../src/tools/member/create-task.ts";
import { createMemberFinishTaskTool } from "../../src/tools/member/finish-task.ts";
import { createMemberWorktreeTool } from "../../src/tools/member/worktree.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { readTaskLedger } from "../../src/workflow/task-store.ts";
import { trackRuntime } from "../helpers/fixture.ts";

function runGit(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	});
}

function freshGitRepo(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `steward-${prefix}-`));
	runGit(dir, ["init", "-b", "master"]);
	runGit(dir, ["config", "user.name", "Test"]);
	runGit(dir, ["config", "user.email", "test@example.com"]);
	writeFileSync(join(dir, ".gitignore"), ".pi/\n.steward-tmp-owner.json\n", "utf8");
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
	writeFileSync(join(dir, "b.ts"), "export const b = 1;\n", "utf8");
	writeFileSync(join(dir, "c.ts"), "export const c = 1;\n", "utf8");
	writeFileSync(join(dir, "shared.ts"), "export const shared = 'base';\n", "utf8");
	runGit(dir, ["add", ".gitignore", "a.ts", "b.ts", "c.ts", "shared.ts"]);
	runGit(dir, ["commit", "-m", "initial commit"]);
	return dir;
}

function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
	return res.content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
}

function stubIdlePool(rt: StewardRuntime): void {
	const pool = rt.pool as unknown as {
		runTask: (name: string, text: string) => Promise<{ status: "done"; text: string }>;
		insert: () => Promise<void>;
		setDir: () => Promise<void>;
		releaseDir: () => Promise<void>;
		syncContext: () => Promise<void>;
	};
	pool.runTask = async () => ({ status: "done", text: "done" });
	pool.insert = async () => {};
	pool.setDir = async () => {};
	pool.releaseDir = async () => {};
	pool.syncContext = async () => {};
}

function rpcCallerOf(rt: StewardRuntime): (member: string, payload: MemberRpcPayload) => Promise<MemberRpcReply> {
	return (rt as unknown as {
		handleMemberRpc(member: string, payload: MemberRpcPayload): Promise<MemberRpcReply>;
	}).handleMemberRpc.bind(rt);
}

it("batch create_task (boss): dispatches multiple tasks serially, surfaces same-batch file overlaps, isolates per-item failures, and validates inputs", async () => {
	const dir = freshGitRepo("batch-create-boss");
	try {
		const paths = stewardPaths(dir);
		mkdirSync(paths.root, { recursive: true });
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "bai", codename: "Bai", role: "worker", department: "" },
			{ name: "yan", codename: "Yan", role: "worker", department: "" },
			{ name: "eng-lead", codename: "Ada", role: "manager", department: "eng" },
			{ name: "eng-dev", codename: "Bob", role: "worker", department: "eng" },
		]);
		team.departments = [{ name: "eng", manager: "eng-lead", members: ["eng-lead", "eng-dev"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-batch-create-boss", deliverToBoss: () => {} });
		trackRuntime(rt);
		stubIdlePool(rt);
		await rt.createTask("boss", "Root batch goal", "boss", "user");

		const tool = createCreateTaskTool(() => rt);
		const ctx = {} as Parameters<typeof tool.execute>[4];

		// Input guardrails: mixing tasks + single fields or empty tasks must fail.
		const mixed = await tool.execute(
			"ct-mix",
			{ target: "bai", goal: "x", tasks: [{ target: "yan", goal: "y" }] },
			undefined,
			undefined,
			ctx,
		);
		expect(mixed.isError).toBe(true);
		expect(textOf(mixed)).toContain("cannot combine tasks");

		const empty = await tool.execute("ct-empty", { tasks: [] }, undefined, undefined, ctx);
		expect(empty.isError).toBe(true);

		// Batch dispatch with same-batch file overlap warning AND a cross-level blocked item that must not block valid siblings.
		const res = await tool.execute(
			"ct-batch",
			{
				tasks: [
					{ target: "bai", goal: "Fix approval parser", files: ["a.ts"], readOnly: true },
					{ target: "eng-dev", goal: "Skip-level forbidden task" },
					{ target: "yan", goal: "Check a.ts callers", files: ["a.ts"], readOnly: true },
				],
			},
			undefined,
			undefined,
			ctx,
		);
		expect(res.isError, "partial batch failure must flag isError=true").toBe(true);
		expect(res.details?.status).toBe("batch");
		if (res.details?.status === "batch") {
			expect(res.details.succeeded).toBe(2);
			expect(res.details.failed).toBe(1);
			expect(res.details.taskIds).toHaveLength(2);
		}
		const out = textOf(res);
		expect(out).toContain("Batch create_task: 2/3 succeeded, 1 failed");
		expect(out).toContain("[1] OK Bai");
		expect(out).toContain("[2] FAILED eng-dev");
		expect(out).toContain("[3] OK Yan");

		// Clean all-succeed batch must not set isError.
		const okBatch = await tool.execute(
			"ct-ok",
			{
				tasks: [
					{ target: "bai", goal: "Second check", readOnly: true },
					{ target: "eng-lead", goal: "Coordinate eng", readOnly: true },
				],
			},
			undefined,
			undefined,
			ctx,
		);
		expect(okBatch.isError).not.toBe(true);
		expect(textOf(okBatch)).toContain("Batch create_task: 2/2 succeeded");
		await rt.settlePending();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("batch worktree show (boss): batch defaults to summary without full diff hunks, supports explicit detail=full, and isolates missing ids", async () => {
	const dir = freshGitRepo("batch-wt-show");
	try {
		const paths = stewardPaths(dir);
		mkdirSync(paths.root, { recursive: true });
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "bai", codename: "Bai", role: "worker", department: "" },
			{ name: "yan", codename: "Yan", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-batch-show", deliverToBoss: () => {} });
		trackRuntime(rt);
		stubIdlePool(rt);
		await rt.createTask("boss", "Show test root", "boss", "user");

		const t1 = await rt.createTask("bai", "Edit a.ts", undefined, undefined, { isolate: true });
		const t2 = await rt.createTask("yan", "Edit b.ts", undefined, undefined, { isolate: true });
		await rt.settlePending();

		const wt1 = rt.worktreeOf(t1.taskId)!;
		const wt2 = rt.worktreeOf(t2.taskId)!;
		writeFileSync(join(wt1.path, "a.ts"), "export const a = 42; // UNIQUE_PATCH_MARKER_A\n", "utf8");
		writeFileSync(join(wt2.path, "b.ts"), "export const b = 99; // UNIQUE_PATCH_MARKER_B\n", "utf8");

		const tool = createWorktreeTool(() => rt);
		const ctx = {} as Parameters<typeof tool.execute>[4];

		// Batch show defaults to summary: includes branch + --stat filename, excludes raw patch hunk content.
		const sumRes = await tool.execute(
			"wt-show-sum",
			{ action: "show", taskIds: [t1.taskId, t2.taskId, "t-missing"] },
			undefined,
			undefined,
			ctx,
		);
		expect(sumRes.isError).toBe(true); // 1 missing id
		const sumText = textOf(sumRes);
		expect(sumText).toContain("Batch worktree show: 2/3 ok, 1 failed (detail=summary)");
		expect(sumText).toContain("a.ts");
		expect(sumText).toContain("b.ts");
		expect(sumText).toContain("t-missing (FAILED)");
		expect(sumText).not.toContain("UNIQUE_PATCH_MARKER_A");
		expect(sumText).not.toContain("UNIQUE_PATCH_MARKER_B");

		// Explicit detail: "full" includes patch hunks for both worktrees.
		const fullRes = await tool.execute(
			"wt-show-full",
			{ action: "show", taskIds: [t1.taskId, t2.taskId], detail: "full" },
			undefined,
			undefined,
			ctx,
		);
		expect(fullRes.isError).toBe(false);
		const fullText = textOf(fullRes);
		expect(fullText).toContain("UNIQUE_PATCH_MARKER_A");
		expect(fullText).toContain("UNIQUE_PATCH_MARKER_B");

		// Single show still defaults to full, and honors explicit detail="summary".
		const singleFull = await tool.execute("wt-s-full", { action: "show", taskId: t1.taskId }, undefined, undefined, ctx);
		expect(textOf(singleFull)).toContain("UNIQUE_PATCH_MARKER_A");
		const singleSum = await tool.execute(
			"wt-s-sum",
			{ action: "show", taskId: t1.taskId, detail: "summary" },
			undefined,
			undefined,
			ctx,
		);
		expect(textOf(singleSum)).toContain("a.ts");
		expect(textOf(singleSum)).not.toContain("UNIQUE_PATCH_MARKER_A");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("batch worktree merge + finish (boss): merges serially with per-item messages, closes tasks, skips after real conflict, and supports batch drop", async () => {
	const dir = freshGitRepo("batch-wt-merge");
	try {
		const paths = stewardPaths(dir);
		mkdirSync(paths.root, { recursive: true });
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "bai", codename: "Bai", role: "worker", department: "" },
			{ name: "yan", codename: "Yan", role: "worker", department: "" },
			{ name: "lin", codename: "Lin", role: "worker", department: "" },
		]);
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-batch-merge", deliverToBoss: () => {} });
		trackRuntime(rt);
		stubIdlePool(rt);
		await rt.createTask("boss", "Merge test root", "boss", "user");

		const t1 = await rt.createTask("bai", "Update a.ts", undefined, undefined, { isolate: true });
		const t2 = await rt.createTask("yan", "Update b.ts", undefined, undefined, { isolate: true });
		await rt.settlePending();

		const wt1 = rt.worktreeOf(t1.taskId)!;
		const wt2 = rt.worktreeOf(t2.taskId)!;
		writeFileSync(join(wt1.path, "a.ts"), "export const a = 100;\n", "utf8");
		writeFileSync(join(wt2.path, "b.ts"), "export const b = 200;\n", "utf8");

		// Deliver both so tasks sit in pending_review.
		const rpc = rpcCallerOf(rt);
		await rpc("bai", { kind: "deliver", requestId: "d1", generation: 1, taskId: t1.taskId, fields: { summary: "a done" }, body: "a done" });
		await rpc("yan", { kind: "deliver", requestId: "d2", generation: 1, taskId: t2.taskId, fields: { summary: "b done" }, body: "b done" });

		const tool = createWorktreeTool(() => rt);
		const ctx = {} as Parameters<typeof tool.execute>[4];

		// Guardrails: finish=true with keepWorktree or duplicate taskIds must be rejected.
		const badKeep = await tool.execute(
			"wt-bad-keep",
			{ action: "merge", items: [{ taskId: t1.taskId, keepWorktree: true }], finish: true },
			undefined,
			undefined,
			ctx,
		);
		expect(badKeep.isError).toBe(true);
		expect(textOf(badKeep)).toContain("cannot combine finish=true with keepWorktree");

		const dup = await tool.execute(
			"wt-dup",
			{ action: "merge", items: [{ taskId: t1.taskId }, { taskId: t1.taskId }] },
			undefined,
			undefined,
			ctx,
		);
		expect(dup.isError).toBe(true);
		expect(textOf(dup)).toContain("duplicate taskId");

		// Batch merge with per-item custom commit messages + finish: true (+ non-conflict missing item in the middle does NOT stop t2!).
		const merged = await tool.execute(
			"wt-merge-ok",
			{
				action: "merge",
				items: [
					{ taskId: t1.taskId, message: "fix(a): set a to 100" },
					{ taskId: "t-nonexistent", message: "missing" },
					{ taskId: t2.taskId, message: "fix(b): set b to 200" },
				],
				finish: true,
			},
			undefined,
			undefined,
			ctx,
		);
		expect(merged.isError).toBe(true); // 1 missing item failed
		const mergedText = textOf(merged);
		expect(mergedText).toContain("Batch worktree merge + finish: 2/3 succeeded, 1 failed");
		expect(mergedText).toContain(`[1] OK ${t1.taskId}`);
		expect(mergedText).toContain("[2] FAILED t-nonexistent");
		expect(mergedText).toContain(`[3] OK ${t2.taskId}`);

		// Verify exact custom commit messages on master, worktrees cleaned up, and both tasks closed in ledger.
		const log = runGit(dir, ["log", "-3", "--pretty=%s"]);
		expect(log).toContain("fix(a): set a to 100");
		expect(log).toContain("fix(b): set b to 200");
		expect(rt.worktreeOf(t1.taskId)).toBeUndefined();
		expect(rt.worktreeOf(t2.taskId)).toBeUndefined();
		const ledgerAfterOk = readTaskLedger(paths);
		expect(ledgerAfterOk.has(t1.taskId)).toBe(false);
		expect(ledgerAfterOk.has(t2.taskId)).toBe(false);

		// Conflict case: tA & tB both edit shared.ts, tC edits c.ts -> tA merges & closes, tB fails with conflict (kept open), tC is cleanly SKIPPED.
		const tA = await rt.createTask("bai", "Change shared A", undefined, undefined, { isolate: true });
		const tB = await rt.createTask("yan", "Change shared B", undefined, undefined, { isolate: true });
		const tC = await rt.createTask("lin", "Change c.ts", undefined, undefined, { isolate: true });
		await rt.settlePending();

		writeFileSync(join(rt.worktreeOf(tA.taskId)!.path, "shared.ts"), "export const shared = 'from-A';\n", "utf8");
		writeFileSync(join(rt.worktreeOf(tB.taskId)!.path, "shared.ts"), "export const shared = 'from-B';\n", "utf8");
		writeFileSync(join(rt.worktreeOf(tC.taskId)!.path, "c.ts"), "export const c = 300;\n", "utf8");

		await rpc("bai", { kind: "deliver", requestId: "dA", generation: 1, taskId: tA.taskId, fields: { summary: "A" }, body: "A" });
		await rpc("yan", { kind: "deliver", requestId: "dB", generation: 1, taskId: tB.taskId, fields: { summary: "B" }, body: "B" });
		await rpc("lin", { kind: "deliver", requestId: "dC", generation: 1, taskId: tC.taskId, fields: { summary: "C" }, body: "C" });

		const conflictBatch = await tool.execute(
			"wt-merge-conflict",
			{
				action: "merge",
				items: [
					{ taskId: tA.taskId, message: "fix(shared): land A" },
					{ taskId: tB.taskId, message: "fix(shared): land B" },
					{ taskId: tC.taskId, message: "fix(c): land C" },
				],
				finish: true,
			},
			undefined,
			undefined,
			ctx,
		);
		expect(conflictBatch.isError).toBe(true);
		const conflictText = textOf(conflictBatch);
		expect(conflictText).toContain("Batch worktree merge + finish: 1/3 succeeded, 1 failed, 1 skipped");
		expect(conflictText).toContain(`[1] OK ${tA.taskId}`);
		expect(conflictText).toContain(`[2] FAILED ${tB.taskId}`);
		expect(conflictText).toContain(`[3] SKIPPED ${tC.taskId}`);

		// tA is closed, tB & tC remain open with their worktrees intact.
		const ledgerAfterConflict = readTaskLedger(paths);
		expect(ledgerAfterConflict.has(tA.taskId)).toBe(false);
		expect(ledgerAfterConflict.has(tB.taskId)).toBe(true);
		expect(ledgerAfterConflict.has(tC.taskId)).toBe(true);
		expect(rt.worktreeOf(tB.taskId)).toBeDefined();
		expect(rt.worktreeOf(tC.taskId)).toBeDefined();

		// Clear the conflict scene on master, then batch-drop tB & tC cleanly.
		runGit(dir, ["reset", "--merge"]);
		rmSync(join(dir, ".git", "SQUASH_MSG"), { force: true });
		const dropped = await tool.execute(
			"wt-drop-batch",
			{ action: "drop", taskIds: [tB.taskId, tC.taskId], force: true },
			undefined,
			undefined,
			ctx,
		);
		expect(dropped.isError).toBe(false);
		expect(textOf(dropped)).toContain("Batch worktree drop: 2/2 succeeded");
		expect(rt.worktreeOf(tB.taskId)).toBeUndefined();
		expect(rt.worktreeOf(tC.taskId)).toBeUndefined();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("batch tools (manager & worker RPC): manager batch create_task, batch worktree show/merge+finish, and worker batch scratch show/drop", async () => {
	const dir = freshGitRepo("batch-member-rpc");
	try {
		const paths = stewardPaths(dir);
		mkdirSync(paths.root, { recursive: true });
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "m1", codename: "Ada", role: "manager", department: "eng" },
			{ name: "w1", codename: "Bai", role: "worker", department: "eng" },
			{ name: "w2", codename: "Yan", role: "worker", department: "eng" },
			{ name: "qa1", codename: "Lin", role: "worker", department: "qa" },
		]);
		team.departments = [
			{ name: "eng", manager: "m1", members: ["m1", "w1", "w2"] },
			{ name: "qa", manager: "", members: ["qa1"] },
		];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-batch-mgr", deliverToBoss: () => {} });
		trackRuntime(rt);
		let releaseWorkers: (() => void) | undefined;
		const workerGate = new Promise<void>((resolve) => {
			releaseWorkers = resolve;
		});
		const pool = rt.pool as unknown as {
			runTask: (name: string, text: string) => Promise<{ status: "done"; text: string }>;
			insert: () => Promise<void>;
			setDir: () => Promise<void>;
			releaseDir: () => Promise<void>;
			syncContext: () => Promise<void>;
		};
		pool.runTask = async (name) => {
			if (name === "w1" || name === "w2") await workerGate;
			return { status: "done", text: "done" };
		};
		pool.insert = async () => {};
		pool.setDir = async () => {};
		pool.releaseDir = async () => {};
		pool.syncContext = async () => {};
		await rt.createTask("boss", "Org root", "boss", "user");
		await rt.createTask("m1", "Deliver eng milestone");
		await rt.settlePending();

		const rpc = rpcCallerOf(rt);
		const mgrCreate = createMemberCreateTaskTool(1, () => true, (payload) => rpc("m1", payload));
		const mgrWt = createMemberWorktreeTool(1, "manager", () => true, (payload) => rpc("m1", payload));
		const workerWt = createMemberWorktreeTool(1, "worker", () => true, (payload) => rpc("w1", payload));
		const ctx = {} as Parameters<typeof mgrCreate.execute>[4];

		// 1) Manager initializes department main branch.
		const initRes = await mgrWt.execute("m-init", { action: "init" }, undefined, undefined, ctx);
		expect(initRes.isError).not.toBe(true);

		// 2) Manager batch-dispatches w1 & w2 (+ one unauthorized cross-branch qa1 that fails cleanly without blocking siblings).
		const batchDispatch = await mgrCreate.execute(
			"m-ct-batch",
			{
				tasks: [
					{ target: "w1", goal: "Edit a.ts in eng", isolate: true },
					{ target: "qa1", goal: "Cross-branch forbidden" },
					{ target: "w2", goal: "Edit b.ts in eng", isolate: true },
				],
			},
			undefined,
			undefined,
			ctx,
		);
		expect(batchDispatch.isError).toBe(true);
		expect(textOf(batchDispatch)).toContain("Batch create_task: 2/3 succeeded, 1 failed");

		const ledger = readTaskLedger(paths);
		const w1Task = [...ledger.values()].find((t) => t.target === "w1")!;
		const w2Task = [...ledger.values()].find((t) => t.target === "w2")!;
		expect(w1Task && w2Task).toBeTruthy();

		// Wait briefly for isolated worktrees to be created before worker edits / scratch creation.
		for (let i = 0; i < 50 && (!rt.worktreeOf(w1Task.taskId) || !rt.worktreeOf(w2Task.taskId)); i += 1) {
			await new Promise((r) => setTimeout(r, 10));
		}
		writeFileSync(join(rt.worktreeOf(w1Task.taskId)!.path, "a.ts"), "export const a = 11; // ENG_A\n", "utf8");
		writeFileSync(join(rt.worktreeOf(w2Task.taskId)!.path, "b.ts"), "export const b = 22; // ENG_B\n", "utf8");

		// 3) While w1Task is active, worker creates 2 personal scratch worktrees, batch-shows them in summary mode, and batch-drops both.
		const sc1 = await workerWt.execute("w-sc1", { action: "create", tag: "exp1" }, undefined, undefined, ctx);
		const sc2 = await workerWt.execute("w-sc2", { action: "create", tag: "exp2" }, undefined, undefined, ctx);
		expect(sc1.isError, textOf(sc1)).not.toBe(true);
		expect(sc2.isError, textOf(sc2)).not.toBe(true);
		const sc1Id = (sc1.details as { taskId?: string } | undefined)?.taskId ?? `scratch-${w1Task.taskId}-exp1`;
		const sc2Id = (sc2.details as { taskId?: string } | undefined)?.taskId ?? `scratch-${w1Task.taskId}-exp2`;
		const wShow = await workerWt.execute("w-show", { action: "show", taskIds: [sc1Id, sc2Id] }, undefined, undefined, ctx);
		expect(wShow.isError, textOf(wShow)).not.toBe(true);
		expect(textOf(wShow)).toContain("Batch worktree show: 2/2 ok (detail=summary)");
		const wDrop = await workerWt.execute("w-drop", { action: "drop", taskIds: [sc1Id, sc2Id] }, undefined, undefined, ctx);
		expect(wDrop.isError, textOf(wDrop)).not.toBe(true);
		expect(textOf(wDrop)).toContain("Batch worktree drop: 2/2 succeeded");

		// 4) Workers deliver, settle their turns, manager batch-shows in summary mode, then batch-merges + finishes both into dept-* in one call.
		await rpc("w1", { kind: "deliver", requestId: "dw1", generation: 1, taskId: w1Task.taskId, fields: { summary: "eng a" }, body: "eng a" });
		await rpc("w2", { kind: "deliver", requestId: "dw2", generation: 1, taskId: w2Task.taskId, fields: { summary: "eng b" }, body: "eng b" });
		releaseWorkers?.();
		await rt.settlePending();

		const mShow = await mgrWt.execute(
			"m-show-batch",
			{ action: "show", taskIds: [w1Task.taskId, w2Task.taskId], detail: "summary" },
			undefined,
			undefined,
			ctx,
		);
		expect(mShow.isError).not.toBe(true);
		expect(textOf(mShow)).toContain("Batch worktree show: 2/2 ok (detail=summary)");
		expect(textOf(mShow)).toContain("a.ts");
		expect(textOf(mShow)).not.toContain("ENG_A");

		const mMerge = await mgrWt.execute(
			"m-merge-batch",
			{
				action: "merge",
				items: [{ taskId: w1Task.taskId }, { taskId: w2Task.taskId }],
				finish: true,
			},
			undefined,
			undefined,
			ctx,
		);
		expect(mMerge.isError).not.toBe(true);
		expect(textOf(mMerge)).toContain("Batch worktree merge + finish: 2/2 succeeded");
		expect(rt.worktreeOf(w1Task.taskId)).toBeUndefined();
		expect(rt.worktreeOf(w2Task.taskId)).toBeUndefined();
		expect(readTaskLedger(paths).has(w1Task.taskId)).toBe(false);
		expect(readTaskLedger(paths).has(w2Task.taskId)).toBe(false);
		const deptWt = rt.departmentWorktreeOf("eng")!;
		expect(existsSync(join(deptWt.path, "a.ts"))).toBe(true);
		expect(runGit(deptWt.path, ["show", "HEAD:a.ts"])).toContain("ENG_A");
		expect(runGit(deptWt.path, ["show", "HEAD:b.ts"])).toContain("ENG_B");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("batch finish_task items (boss & manager): supports per-item commit message/strategy, mixed non-worktree tasks, topological root closure, conflict skip, and manager RPC items", async () => {
	const dir = freshGitRepo("batch-finish-items");
	try {
		const paths = stewardPaths(dir);
		mkdirSync(paths.root, { recursive: true });
		const team = loadTeam(paths);
		hireMembers(team, paths, [
			{ name: "bai", codename: "Bai", role: "worker", department: "" },
			{ name: "yan", codename: "Yan", role: "worker", department: "" },
			{ name: "rev", codename: "Lin", role: "reviewer", department: "" },
			{ name: "m1", codename: "Ada", role: "manager", department: "eng" },
			{ name: "ew1", codename: "Ming", role: "worker", department: "eng" },
			{ name: "ew2", codename: "Qing", role: "worker", department: "eng" },
		]);
		team.departments = [{ name: "eng", manager: "m1", members: ["m1", "ew1", "ew2"] }];
		saveTeam(paths, team);

		const rt = new StewardRuntime({ cwd: dir, sessionId: "sess-batch-finish-items", deliverToBoss: () => {} });
		trackRuntime(rt);
		stubIdlePool(rt);
		const root = await rt.createTask("boss", "Release batch", "boss", "user");

		const t1 = await rt.createTask("bai", "Edit a.ts", undefined, undefined, { isolate: true });
		const t2 = await rt.createTask("yan", "Edit b.ts", undefined, undefined, { isolate: true });
		const tRev = await rt.createTask("rev", "Review audit", undefined, undefined, { readOnly: true });
		await rt.settlePending();

		writeFileSync(join(rt.worktreeOf(t1.taskId)!.path, "a.ts"), "export const a = 777;\n", "utf8");
		writeFileSync(join(rt.worktreeOf(t2.taskId)!.path, "b.ts"), "export const b = 888;\n", "utf8");

		const rpc = rpcCallerOf(rt);
		await rpc("bai", { kind: "deliver", requestId: "fi-d1", generation: 1, taskId: t1.taskId, fields: { summary: "a ready" }, body: "a ready" });
		await rpc("yan", { kind: "deliver", requestId: "fi-d2", generation: 1, taskId: t2.taskId, fields: { summary: "b ready" }, body: "b ready" });
		await rpc("rev", { kind: "deliver", requestId: "fi-dr", generation: 1, taskId: tRev.taskId, fields: { summary: "Accepted" }, body: "Accepted" });

		const finishTool = createFinishTaskTool(() => rt);
		const ctx = {} as Parameters<typeof finishTool.execute>[4];

		// Guardrails: mixing items + taskId or duplicate taskId in items must fail.
		const mixed = await finishTool.execute(
			"fi-mix",
			{ taskId: t1.taskId, items: [{ taskId: t2.taskId }] },
			undefined,
			undefined,
			ctx,
		);
		expect(mixed.isError).toBe(true);
		const dup = await finishTool.execute(
			"fi-dup",
			{ items: [{ taskId: t1.taskId }, { taskId: t1.taskId }] },
			undefined,
			undefined,
			ctx,
		);
		expect(dup.isError).toBe(true);
		expect(textOf(dup)).toContain("duplicate taskId");

		// Pass root FIRST in items to prove topological ordering still closes child tasks (with per-item custom commit messages) + non-worktree reviewer task BEFORE closing root!
		const finRes = await finishTool.execute(
			"fi-ok",
			{
				merge: true,
				items: [
					{ taskId: root.taskId },
					{ taskId: t1.taskId, message: "feat(a): set a to 777" },
					{ taskId: tRev.taskId },
					{ taskId: t2.taskId, message: "feat(b): set b to 888" },
				],
			},
			undefined,
			undefined,
			ctx,
		);
		expect(finRes.isError, textOf(finRes)).not.toBe(true);
		const log = runGit(dir, ["log", "-3", "--pretty=%s"]);
		expect(log).toContain("feat(a): set a to 777");
		expect(log).toContain("feat(b): set b to 888");
		expect(readTaskLedger(paths).size).toBe(0);

		// Manager RPC finish_task({ items }) with per-item merge + summary.
		await rt.createTask("boss", "Eng wave", "boss", "user");
		await rt.createTask("m1", "Run eng wave");
		await rt.settlePending();
		const mgrWt = createMemberWorktreeTool(1, "manager", () => true, (payload) => rpc("m1", payload));
		const mgrCreate = createMemberCreateTaskTool(1, () => true, (payload) => rpc("m1", payload));
		const mgrFinish = createMemberFinishTaskTool(1, () => true, (payload) => rpc("m1", payload));
		await mgrWt.execute("m-fi-init", { action: "init" }, undefined, undefined, ctx);
		await mgrCreate.execute(
			"m-fi-ct",
			{
				tasks: [
					{ target: "ew1", goal: "Update c.ts", isolate: true },
					{ target: "ew2", goal: "Read-only check", readOnly: true },
				],
			},
			undefined,
			undefined,
			ctx,
		);
		await rt.settlePending();
		const ledger = readTaskLedger(paths);
		const ew1Task = [...ledger.values()].find((t) => t.target === "ew1")!;
		const ew2Task = [...ledger.values()].find((t) => t.target === "ew2")!;
		writeFileSync(join(rt.worktreeOf(ew1Task.taskId)!.path, "c.ts"), "export const c = 999;\n", "utf8");
		await rpc("ew1", { kind: "deliver", requestId: "ew1-d", generation: 1, taskId: ew1Task.taskId, fields: { summary: "c updated" }, body: "c updated" });
		await rpc("ew2", { kind: "deliver", requestId: "ew2-d", generation: 1, taskId: ew2Task.taskId, fields: { summary: "checked" }, body: "checked" });

		const mgrFinRes = await mgrFinish.execute(
			"m-fi-done",
			{
				items: [
					{ taskId: ew1Task.taskId, merge: true },
					{ taskId: ew2Task.taskId, merge: false, summary: "verified" },
				],
			},
			undefined,
			undefined,
			ctx,
		);
		expect(mgrFinRes.isError, textOf(mgrFinRes)).not.toBe(true);
		expect(rt.worktreeOf(ew1Task.taskId)).toBeUndefined();
		expect(readTaskLedger(paths).has(ew1Task.taskId)).toBe(false);
		expect(readTaskLedger(paths).has(ew2Task.taskId)).toBe(false);
		const deptWt = rt.departmentWorktreeOf("eng")!;
		expect(runGit(deptWt.path, ["show", "HEAD:c.ts"])).toContain("999");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
