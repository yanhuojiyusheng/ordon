import { expect, it } from "vitest";
import type { PlanEntry } from "../../src/extension/plan-entry.ts";
import type { AssignedTaskRecord } from "../../src/workflow/runtime-types.ts";
import { buildSampleTeam, callTool, deferred, root, rtOf, textOf, waitForFile, type LedgerTask, type TestRuntime } from "./_task-model-fixture.ts";

/** The test stuffs old-package-shaped rows into the ledger: narrow the type once here so call sites stay as they are. */
function setLoose(tasks: Map<string, AssignedTaskRecord>, id: string, record: object): void {
	tasks.set(id, record as unknown as AssignedTaskRecord);
}

import { fileURLToPath } from "node:url";
import { spawnProbe } from "../helpers/child-probe.ts";
import { freshProject } from "../helpers/fixture.ts";
import { stewardPaths, notesFile, } from "../../src/project/paths.ts";
import { ensureDirs, hireMembers, loadTeam, saveTeam, } from "../../src/team/team.ts";
import * as __load4 from "../../src/tools/boss/finish-task.ts";
import * as __load5 from "../../src/tools/member/finish-task.ts";
import * as __load3 from "../../src/workflow/metrics.ts";
import * as __load2 from "../../src/workflow/report.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import * as __load6 from "../../src/workflow/status.ts";
import * as __load1 from "../../src/workflow/task-journal.ts";
import * as __load0 from "../../src/workflow/task-store.ts";

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

it("journal：两个前台进程并发 updateTasks 追加不同工单，一条都不能丢（读改写都在同一把锁内）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-journal-concurrent-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const children = ["a", "b"].map((prefix) =>
		spawnProbe(fileURLToPath(new URL("_task-model-probes/journal-concurrent.probe.ts", import.meta.url)), {
			args: [dir, prefix, "8"],
		}),
	);
	try {
		const codes = await Promise.all(children.map((probe) => probe.done.then((result) => result.code)));
		expect(codes.every((code) => code === 0), `并发追加子进程必须全部成功：${JSON.stringify(codes)}`).toBeTruthy();
		const { readTaskLedger } = __load0;
		const ledger = readTaskLedger(paths);
		const ids = new Set([...ledger.keys()]);
		const expected = ["a", "b"].flatMap((prefix) => Array.from({ length: 8 }, (_, i) => `${prefix}-${i}`));
		const missing = expected.filter((id) => !ids.has(id));
		expect(missing.length, `并发读改写丢了 ${missing.length} 条工单（旧快照覆盖写）：${JSON.stringify(missing)}`).toBe(0);
		expect(ledger.size, `账本条数应为 ${expected.length}，实际 ${ledger.size}`).toBe(expected.length);
		expect(!readdirSync(dirname(paths.tasks)).some((name) => name.endsWith(".tmp")), "成功落盘不得残留半写 tmp").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("journal：落盘 rename 前被 SIGKILL，账本保持上一版可读、锁不粘死、重放幂等", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-journal-crash-"));
	const paths = stewardPaths(dir);
	ensureDirs(paths);
	const { updateTasks } = __load1;
	const { readTaskLedger } = __load0;
	try {
		updateTasks(paths, (tasks) => [...tasks, {
			...{
				taskId: "pre-1",
				target: "w1",
				text: "pre",
				sessionId: "sess-pre",
				sender: "阿岩",
				generation: 1,
				acceptedAt: 1000,
			},
		}]);
		const before = readFileSync(paths.tasks, "utf8");
		const ready = join(dir, "crash-ready");
		const release = join(dir, "crash-release");
		const probe = spawnProbe(fileURLToPath(new URL("_task-model-probes/journal-crash.probe.ts", import.meta.url)), {
			args: [dir, ready, release],
		});
		const child = probe.child;
		const exited = probe.done.then((result) => result.signal ?? result.code);
		await waitForFile(ready, { child });
		// Kill the process before the rename lands: simulate a crash at the "tmp written, not yet published" instant.
		child.kill("SIGKILL");
		expect(await exited, "崩溃探针应被 SIGKILL 终止").toBe("SIGKILL");
		expect(readFileSync(paths.tasks, "utf8"), "崩溃不得改变已提交的账本字节").toBe(before);
		const ledger = readTaskLedger(paths);
		expect(ledger.has("pre-1") && ledger.size === 1, `崩溃后账本应保持上一版可读（pre-1 单条），实际 ${[...ledger.keys()]}`).toBeTruthy();
		expect(!ledger.has("crash-row"), "未发布的写入不得出现在账本里").toBeTruthy();
		// After the crash the lock must already be released (the sqlite handle closes with the process), and replaying the same snapshot is idempotent.
		const replay = () => updateTasks(paths, (tasks) => tasks.map((task) => ({ ...task })));
		replay();
		const once = readFileSync(paths.tasks, "utf8");
		replay();
		expect(readFileSync(paths.tasks, "utf8"), "journal 重放必须幂等（两次回放字节一致）").toBe(once);
		expect(readTaskLedger(paths).size, "重放不得凭空长出工单").toBe(1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("journal：updateTasks 透传 legacyUnverified（无凭据孤儿不盖章、旧包不删，与 TaskStore 同口径）", async () => {
	const { readTaskLedgerState } = __load0;
	const { updateTasks } = __load1;
	const { TaskStore } = __load0;
	// Mixed old-package fixture: a v2 ledger already exists (even with a single row) plus an orphan row from the old package (absent from v2 and unrecognisable from settle history).
	// The migration evidence for such a row can only be "not unverified", so no write may ever mark it as migrated.
	const makeFixture = (label: string) => {
		const dir = mkdtempSync(join(tmpdir(), `steward-journal-unverified-${label}-`));
		const paths = stewardPaths(dir);
		ensureDirs(paths);
		writeFileSync(paths.tasks, `${JSON.stringify({
			version: 2,
			tasks: [{ taskId: "live-1", target: "w1", text: "live", state: "active", assigner: "boss", createdAt: 1000 }],
		}, null, 2)}\n`);
		writeFileSync(paths.assignedTasks, `${JSON.stringify({
			version: 1,
			tasks: [{ taskId: "orphan-1", target: "w1", text: "orphan" }],
		}, null, 2)}\n`);
		return { dir, paths };
	};
	const readHeader = (paths: { tasks: string }) => JSON.parse(readFileSync(paths.tasks, "utf8"));
	const assertUnproven = (paths: { tasks: string; assignedTasks: string }, label: string) => {
		const header = readHeader(paths);
		expect((header.legacyUnverified ?? []).includes("orphan-1"), `${label}：无凭据孤儿必须持久在 legacyUnverified（旧实现会变形）：${JSON.stringify({ legacyMigrated: header.legacyMigrated, legacyUnverified: header.legacyUnverified })}`).toBeTruthy();
		expect(!(header.legacyMigrated ?? []).includes("orphan-1"), `${label}：无凭据孤儿不得被盖章 legacyMigrated（盖章后下次写盘会删旧包、丢修复依据）`).toBeTruthy();
		expect(existsSync(paths.assignedTasks), `${label}：旧包必须保留（至少为了孤儿行）`).toBeTruthy();
	};
	const journalFixture = makeFixture("journal");
	try {
			const baseline = readTaskLedgerState(journalFixture.paths);
			expect(baseline.legacyUnverified.includes("orphan-1"), "前置：本次读应把 orphan-1 判为无凭据孤儿").toBeTruthy();
			updateTasks(journalFixture.paths, (tasks) => tasks.map((task) => ({ ...task })));
			assertUnproven(journalFixture.paths, "journal updateTasks");
			const reread = readTaskLedgerState(journalFixture.paths);
			expect(reread.legacyUnverified.includes("orphan-1"), "journal updateTasks：重读仍是无凭据孤儿").toBeTruthy();
			expect(reread.tasks.has("orphan-1") && reread.tasks.has("live-1"), "journal updateTasks：孤儿仍可见、活行不丢").toBeTruthy();
		} finally {
			rmSync(journalFixture.dir, { recursive: true, force: true });
		}
		// The same fixture through TaskStore (the other side already passes legacyUnverified): both paths must produce the same header and the same old-package verdict.
		const storeFixture = makeFixture("store");
		try {
			const store = new TaskStore(storeFixture.paths);
			const added = store.mutate((tasks) => {
				setLoose(tasks, "extra-1", { taskId: "extra-1", target: "w1", text: "extra", state: "active", assigner: "boss", createdAt: 1001 });
			}, { retry: { attempts: 0, intervalMs: 0 } });
			expect(added.applied, `前置：TaskStore 写盘应成功：${(added as { reason?: string }).reason ?? ""}`).toBeTruthy();
			assertUnproven(storeFixture.paths, "TaskStore");
		} finally {
			rmSync(storeFixture.dir, { recursive: true, force: true });
		}
});

it("lock：全仓 withStateLock 调用点不传 async 回调（跨 await 持锁）", async () => {
	const offenders: string[] = [];
	for (const file of readdirSync(join(root, "src"), { recursive: true })) {
		if (!String(file).endsWith(".ts")) continue;
		const text = readFileSync(join(root, "src", String(file)), "utf8");
		// Only `async` appearing in the arguments right after the lock call counts: a normal callback `() => {...}` and a sync block containing await never match.
		const pattern = /with(?:StateLock|PathLock|FileLock)\([^;]{0,200}?async\s*(?:\(|function|\w+\s*=>)/g;
		for (const match of text.matchAll(pattern)) {
			offenders.push(`${file}: ${(match[0] ?? "").split("\n")[0]?.trim().slice(0, 80)}`);
		}
	}
	expect(offenders.length, `锁回调不得是 async（finally 会在首个 await 处提前解锁）：${JSON.stringify(offenders)}`).toBe(0);
});

it("report：笔记原子写 rename 失败只清理本次 tmp，旧笔记与原始错误都保留", async () => {
	const { writeNoteFile } = __load2;
	const dir = mkdtempSync(join(tmpdir(), "steward-note-atomic-tmp-"));
	try {
		const file = notesFile(stewardPaths(dir), "w1");
		writeNoteFile(file, "旧笔记");
		// Aim the target at a dir: renaming a file onto a dir always fails, so the failure is reproducible.
		rmSync(file);
		mkdirSync(file, { recursive: true });
		let failed;
		try {
			writeNoteFile(file, "新笔记");
		} catch (error) {
			failed = error;
		}
		expect(failed, "目标被目录占住时写笔记必须失败（旧码 rename 抛错但留下 tmp）").toBeTruthy();
		expect(statSync(file).isDirectory(), "写失败不得动旧目标").toBeTruthy();
		expect(!readdirSync(join(stewardPaths(dir).notes)).some((name) => name.endsWith(".tmp")), `rename 失败不得残留 tmp：${JSON.stringify(readdirSync(join(stewardPaths(dir).notes)))}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/claim：跨进程 worktreeClaim 以 owner pid 判活——活进程保留、死进程与旧记录可清", async () => {
	const { readTaskLedger } = __load0;
	const { dir, paths } = freshProject("claim-liveness");
	const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
	// Dead process: prints its pid and exits normally, so the pid is released (ESRCH).
	const dead = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" });
	const deadPid = Number(String(dead.stdout).trim());
	expect(Number.isInteger(deadPid) && deadPid > 0, `应取到已退出子进程的 pid：${JSON.stringify(dead.stdout)}`).toBeTruthy();
	// Live process: the parent keeps holding the stdin pipe so the child's `process.stdin.resume()` stays alive (no wall clock, so it does not exit early on a slow machine).
	const alive = spawn(process.execPath, ["-e", "process.stdin.resume();"], { stdio: ["pipe", "ignore", "ignore"] });
	try {
		expect(Number.isInteger(alive.pid) && alive.pid !== undefined && alive.pid > 0, "应取到活子进程 pid").toBeTruthy();
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			const base = { target: "w1", assigner: "m_fix", text: "claim fixture", state: "active" };
			const claim = (path: string, ownerPid?: number) => ({ path, createdAt: Date.now(), ...(ownerPid ? { ownerPid } : {}) });
			setLoose(tasks, "t-claim-dead", { ...base, taskId: "t-claim-dead", worktreeClaim: claim("/claim/dead", deadPid) });
			setLoose(tasks, "t-claim-alive", { ...base, taskId: "t-claim-alive", worktreeClaim: claim("/claim/alive", alive.pid) });
			setLoose(tasks, "t-claim-legacy", { ...base, taskId: "t-claim-legacy", worktreeClaim: claim("/claim/legacy") });
			setLoose(tasks, "t-claim-self", { ...base, taskId: "t-claim-self", worktreeClaim: claim("/claim/self", process.pid) });
			markDirty();
			return true;
		});

		rt.resumeTasks();

		const ledger = readTaskLedger(paths);
		expect(!ledger.get("t-claim-dead")?.worktreeClaim, `拥有者已退出的 claim 必须被清理：${JSON.stringify(ledger.get("t-claim-dead"))}`).toBeTruthy();
		expect(ledger.get("t-claim-alive")?.worktreeClaim?.path, `活进程的 claim 严禁误清：${JSON.stringify(ledger.get("t-claim-alive"))}`).toBe("/claim/alive");
		expect(!ledger.get("t-claim-legacy")?.worktreeClaim, `无 owner 字段的旧记录按旧语义清理：${JSON.stringify(ledger.get("t-claim-legacy"))}`).toBeTruthy();
		expect(ledger.get("t-claim-self")?.worktreeClaim?.path, `本进程自己的 claim 必须保留：${JSON.stringify(ledger.get("t-claim-self"))}`).toBe("/claim/self");
		expect(ledger.get("t-claim-dead")?.state === "active" && ledger.get("t-claim-alive")?.state === "active", "清理只动 claim，不得改任务状态").toBeTruthy();
		// Compatibility: `ownerPid` must round-trip with the ledger on disk (reading passes unknown fields through untouched, no separate read/write path).
		const raw = readFileSync(paths.tasks, "utf8");
		expect(JSON.parse(raw).tasks.some((t: LedgerTask) => t.taskId === "t-claim-alive" && t.worktreeClaim?.ownerPid === alive.pid), `ownerPid 应原样落盘：${raw.slice(0, 200)}`).toBeTruthy();
		const rtAgain: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
		rtAgain.resumeTasks();
		expect(readTaskLedger(paths).get("t-claim-alive")?.worktreeClaim?.ownerPid, "重新起进程再扫一轮，活进程的 claim 仍必须留着").toBe(alive.pid);
		// Once a dead process's dir is released it must be claimable again (the new registration carries a new owner pid and is no longer swept by the next recovery).
		rtAgain.tasks.mutateAssignedTasks((tasks, markDirty) => {
			const rec = tasks.get("t-claim-dead") as unknown as { worktreeClaim?: object } | undefined;
			expect(rec, "清理只该删 claim，不得删任务行").not.toBe(undefined);
			if (rec) rec.worktreeClaim = { path: "/claim/dead", createdAt: Date.now(), ownerPid: process.pid };
			markDirty();
			return true;
		});
		rtAgain.resumeTasks();
		expect(readTaskLedger(paths).get("t-claim-dead")?.worktreeClaim?.path, "释放后的目录必须可被重新认领且不被清掉").toBe("/claim/dead");
	} finally {
		alive.stdin?.destroy();
		alive.kill("SIGKILL");
	}
});

it("task-model/claim-instance：同进程多实例按 ownerInstanceId 判活——停机主动释放，失活实例可清，活实例保留", async () => {
	const { readTaskLedger } = __load0;
	const { dir, paths } = freshProject("claim-instance-liveness");
	const rt1: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
	const rt2: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
	try {
		rt1.tasks.mutateAssignedTasks((tasks, markDirty) => {
			setLoose(tasks, "t-claim-rt1", {
				taskId: "t-claim-rt1",
				target: "w1",
				assigner: "boss",
				text: "同进程实例认领",
				state: "active",
				worktreeClaim: {
					path: "/claim/rt1",
					createdAt: Date.now(),
					ownerPid: process.pid,
					ownerInstanceId: rt1.instanceId,
				},
			});
			setLoose(tasks, "t-claim-dead-inst", {
				taskId: "t-claim-dead-inst",
				target: "w1",
				assigner: "boss",
				text: "已注销实例残留认领",
				state: "active",
				worktreeClaim: {
					path: "/claim/dead-inst",
					createdAt: Date.now(),
					ownerPid: process.pid,
					ownerInstanceId: "stopped-instance-id",
				},
			});
			markDirty();
			return true;
		});

		// While rt1 still runs, rt2's recovery must not clear rt1's claim, but it must clear residual claims of de-registered instances.
		rt2.resumeTasks();
		const during = readTaskLedger(paths);
		expect(during.get("t-claim-rt1")?.worktreeClaim?.ownerInstanceId, `同进程活实例的认领必须保留：${JSON.stringify(during.get("t-claim-rt1"))}`).toBe(rt1.instanceId);
		expect(!during.get("t-claim-dead-inst")?.worktreeClaim, `同进程已停机实例的残留认领必须清理：${JSON.stringify(during.get("t-claim-dead-inst"))}`).toBeTruthy();

		// After rt1 shuts down while not paused it must actively release its own runless claim.
		rt1.stop();
		const afterStop = readTaskLedger(paths);
		expect(!afterStop.get("t-claim-rt1")?.worktreeClaim, `实例非暂停停机时必须主动释放本实例 worktreeClaim：${JSON.stringify(afterStop.get("t-claim-rt1"))}`).toBeTruthy();

		// When a lost race / failed join calls releaseAbandonedPending, a live pending of the same instance still holding that taskId must keep its worktreeClaim.
		rt2.tasks.mutateAssignedTasks((tasks, markDirty) => {
			setLoose(tasks, "t-claim-rt2-live", {
				taskId: "t-claim-rt2-live",
				target: "w1",
				assigner: "boss",
				text: "活回合认领",
				state: "active",
				worktreeClaim: {
					path: "/claim/rt2-live",
					createdAt: Date.now(),
					ownerPid: process.pid,
					ownerInstanceId: rt2.instanceId,
				},
			});
			markDirty();
			return true;
		});
		const livePending = { target: "w1", assigner: "boss", text: "live", cancellation: new AbortController() };
		const loserPending = { target: "w1", assigner: "boss", text: "loser", cancellation: new AbortController() };
		rt2.pending.set("t-claim-rt2-live", livePending as unknown as Parameters<typeof rt2.pending.set>[1]);
		rt2.tasks.releaseAbandonedPending("t-claim-rt2-live", {
			pending: loserPending as unknown as Parameters<typeof rt2.tasks.releaseAbandonedPending>[1]["pending"],
			merge: false,
			wt: { path: "/claim/rt2-live", createdAt: Date.now() } as unknown as Parameters<typeof rt2.tasks.releaseAbandonedPending>[1]["wt"],
		});
		expect(readTaskLedger(paths).get("t-claim-rt2-live")?.worktreeClaim?.ownerInstanceId, "并发落败或 join 失败的 releaseAbandonedPending 不得误清同实例另一条活 pending 的 worktreeClaim").toBe(rt2.instanceId);
		rt2.pending.delete("t-claim-rt2-live");
	} finally {
		await rt1.stopAndWait();
		rt1.stop();
		await rt2.stopAndWait();
		rt2.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/idle-isolated-branch：空闲成员首次隔离任务也必须持久化 worktreeBranch 并在开跑前刷新状态块", async () => {
	const { readTaskLedger } = __load0;
	const dir = mkdtempSync(join(tmpdir(), "steward-idle-isolated-branch-"));
	try {
		buildSampleTeam(dir);
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-idle-wt", deliverToBoss: () => {} }));
		const seenContexts: string[] = [];
		let branchAtRunTime;
		let contextsBeforeRun: string[] = [];
		rt.pool.say = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.setMemberDir = async () => {};
		rt.pool.setContext = async (name, ctx) => {
			if (name === "w1" && ctx?.state) seenContexts.push(ctx.state);
		};
		rt.worktrees.isolationVerdict = () => ({ isolation: true, repo: dir, reason: "" });
		rt.worktrees.isolateFor = (taskId) => ({
			isolation: true,
			record: {
				taskId,
				root: dir,
				path: join(dir, ".fake-wt"),
				branch: `steward/${taskId}`,
				base: "main",
				createdAt: Date.now(),
			},
			lockFile: join(dir, ".fake-wt.lock"),
		});
		rt.pool.runTask = async () => {
			const ledger = readTaskLedger(rt.paths);
			branchAtRunTime = [...ledger.values()][0]?.worktreeBranch;
			contextsBeforeRun = [...seenContexts];
			return { status: "done", text: "ok" };
		};
		try {
			const created = await rt.createTask("w1", "空闲成员隔离写任务", undefined, undefined, { isolate: true });
			await rt.settlePending(5_000);
			expect(branchAtRunTime, `空闲成员首次隔离任务在开跑前必须已落盘 worktreeBranch：实际 ${JSON.stringify(branchAtRunTime)}`).toBe(`steward/${created.taskId}`);
			const savedBranch = readTaskLedger(rt.paths).get(created.taskId)?.worktreeBranch;
			expect(savedBranch, `落盘账本应保留 worktreeBranch：${JSON.stringify(savedBranch)}`).toBe(`steward/${created.taskId}`);
			const lastBeforeRun = contextsBeforeRun.at(-1) ?? "";
			expect(lastBeforeRun.includes(`steward/${created.taskId}`) && lastBeforeRun.includes("tasks=1"), `开跑前最后一次推送的状态块必须已包含最新 worktree 分支与 active 态：${JSON.stringify(contextsBeforeRun)}`).toBeTruthy();
		} finally {
			await rt.stopAndWait();
			rt.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("task-model/pause-resume-parallel-metrics：非写角色 4 条并行复审单跨 pause/resume 与重启后用量守恒、全员非零且不重跑已交卷单", async () => {
	const { readTaskMetrics } = __load3;
	const makeUsage = (total: number) => ({
		input: Math.floor(total * 0.2),
		output: Math.floor(total * 0.1),
		cacheRead: total - Math.floor(total * 0.2) - Math.floor(total * 0.1),
		cacheWrite: 0,
		total,
	});
	const setupReviewerProject = (prefix: string) => {
		const { dir, paths } = freshProject(prefix);
		const team = loadTeam(paths);
		hireMembers(team, paths, [{ name: "alan", codename: "阿岚", role: "reviewer", department: "" }]);
		saveTeam(paths, team);
		return { dir, paths };
	};

	// Scene 1: in one process 4 parallel review tasks burn 100k of usage before pause; after resume they burn another 300k and all report(done) + finish_task inside the recovery turn.
	{
		const { dir, paths } = setupReviewerProject("pause-resume-4-same-proc");
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-pr-4-same", deliverToBoss: () => {} }));
		let runCalls = 0;
		const t1Entered = deferred<void>();
		const holdFirst = deferred<void>();
		const resumedEntered = deferred<void>();
		const allowResumedExit = deferred<void>();
		rt.pool.setContext = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.abort = async () => {
			holdFirst.resolve();
		};
		rt.pool.runTask = async (_name, _prompt, _timeout, signal) => {
			runCalls += 1;
			if (runCalls === 1) {
				t1Entered.resolve();
				await holdFirst.promise;
				if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
				return { status: "done", text: "first" };
			}
			resumedEntered.resolve();
			await allowResumedExit.promise;
			return { status: "done", text: "resumed turn done" };
		};
		rt.start();
		const emit = rt.pool.eventHandlers[0];
		try {
			const t1 = await rt.createTask("alan", "复审单 fe9ec8");
			await t1Entered.promise;
			const t2 = await rt.createTask("alan", "复审单 76a2fe");
			const t3 = await rt.createTask("alan", "复审单 d8c059");
			const t4 = await rt.createTask("alan", "复审单 f329a1");
			const ids = [t1.taskId, t2.taskId, t3.taskId, t4.taskId];

			// 4 tasks active before the pause, consuming 100k / $0.20.
			emit?.("alan", { kind: "usage", generation: 1, usage: makeUsage(100_000), cost: 0.2 });

			const paused = await rt.pauseWork("临时暂停");
			expect(paused.ok && paused.pausedTasks === 4, `应暂停全部 4 条复审单：${JSON.stringify(paused)}`).toBeTruthy();

			const resumed = await rt.resumeWork();
			expect(resumed.ok && resumed.resumedTasks === 4, `应恢复全部 4 条复审单：${JSON.stringify(resumed)}`).toBeTruthy();
			await resumedEntered.promise;

			// After resume they consume up to 400k / $0.80 inside the head-of-queue turn (+300k / $0.60) and finish one after another.
			emit?.("alan", { kind: "usage", generation: 1, usage: makeUsage(400_000), cost: 0.8 });
			for (const id of ids) {
				emit?.("alan", { kind: "report", generation: 1, taskId: id, reportKind: "done", escalate: false, text: `复审完成 ${id}` });
				await new Promise((r) => setImmediate(r));
			}
			allowResumedExit.resolve();
			await rt.settlePending(5_000);

			for (const id of ids) {
				const fin = await rt.finishTask("boss", id, { outcome: "done", summary: "验收通过" });
				expect(fin.ok, `结单应成功：${id} -> ${JSON.stringify(fin)}`).toBeTruthy();
			}

			expect(runCalls, `已提前交卷的队尾恢复单不得再次触发 LLM 重跑：runCalls=${runCalls}`).toBe(2);
			const metrics = readTaskMetrics(paths).filter((m) => ids.includes(m.taskId));
			expect(metrics.length, `4 条复审单应各写恰 1 条指标记录：${JSON.stringify(metrics)}`).toBe(4);
			for (const id of ids) {
				const rec = metrics.find((m) => m.taskId === id);
				expect(rec && rec.usage.total > 0 && rec.cost > 0, `任务 ${id} 不得出现 0 用量/0 费用：${JSON.stringify(rec)}`).toBeTruthy();
			}
			const totalTokens = metrics.reduce((acc, m) => acc + m.usage.total, 0);
			const totalCost = metrics.reduce((acc, m) => acc + m.cost, 0);
			expect(totalTokens, `4 条复审单总 token 应守恒等于 400000，实际 ${totalTokens}`).toBe(400_000);
			expect(Math.abs(totalCost - 0.8), `4 条复审单总费用应守恒等于 0.8，实际 ${totalCost}`).toBeLessThan(1e-6);
		} finally {
			holdFirst.resolve();
			allowResumedExit.resolve();
			await rt.stopAndWait();
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}

	// Scene 2: /reload or a restart during pause (a new StewardRuntime instance) -- pause.json must restore the shared buckets losslessly and keep sharing post-resume consumption.
	{
		const { dir, paths } = setupReviewerProject("pause-resume-4-reload");
		const rt1: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-pr-4-reload", deliverToBoss: () => {} }));
		const t1Entered = deferred<void>();
		const holdFirst = deferred<void>();
		rt1.pool.setContext = async () => {};
		rt1.pool.insert = async () => "";
		rt1.pool.say = async () => {};
		rt1.pool.abort = async () => {
			holdFirst.resolve();
		};
		rt1.pool.runTask = async (_name, _prompt, _timeout, signal) => {
			t1Entered.resolve();
			await holdFirst.promise;
			if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
			return { status: "done", text: "first" };
		};
		rt1.start();
		const emit1 = rt1.pool.eventHandlers[0];
		let ids = [];
		try {
			const t1 = await rt1.createTask("alan", "跨重载复审 1");
			await t1Entered.promise;
			const t2 = await rt1.createTask("alan", "跨重载复审 2");
			const t3 = await rt1.createTask("alan", "跨重载复审 3");
			const t4 = await rt1.createTask("alan", "跨重载复审 4");
			ids = [t1.taskId, t2.taskId, t3.taskId, t4.taskId];
			emit1?.("alan", { kind: "usage", generation: 1, usage: makeUsage(200_000), cost: 0.4 });
			const paused = await rt1.pauseWork("重启前暂停");
			expect(paused.ok && paused.pausedTasks === 4, `重启前应暂停 4 条任务：${JSON.stringify(paused)}`).toBeTruthy();
		} finally {
			holdFirst.resolve();
			await rt1.stopAndWait();
			rt1.stop();
		}

		// Build a brand-new runtime to simulate /reload or a restart.
		const rt2: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-pr-4-reload", deliverToBoss: () => {} }));
		const resumedEntered = deferred<void>();
		const allowResumedExit = deferred<void>();
		rt2.pool.setContext = async () => {};
		rt2.pool.insert = async () => "";
		rt2.pool.say = async () => {};
		rt2.pool.runTask = async () => {
			resumedEntered.resolve();
			await allowResumedExit.promise;
			return { status: "done", text: "reloaded resume done" };
		};
		rt2.start();
		const emit2 = rt2.pool.eventHandlers[0];
		try {
			const resumed = await rt2.resumeWork();
			expect(resumed.ok && resumed.resumedTasks === 4, `重启后应恢复 4 条任务：${JSON.stringify(resumed)}`).toBeTruthy();
			await resumedEntered.promise;
			// After the restart another 200k / $0.40 (400k / $0.80 cumulative).
			emit2?.("alan", { kind: "usage", generation: 1, usage: makeUsage(400_000), cost: 0.8 });
			for (const id of ids) {
				emit2?.("alan", { kind: "report", generation: 1, taskId: id, reportKind: "done", escalate: false, text: `跨重载复审完成 ${id}` });
				await new Promise((r) => setImmediate(r));
			}
			allowResumedExit.resolve();
			await rt2.settlePending(5_000);
			for (const id of ids) {
				const fin = await rt2.finishTask("boss", id, { outcome: "done", summary: "验收通过" });
				expect(fin.ok, `重启后结单应成功：${id}`).toBeTruthy();
			}
			const metrics = readTaskMetrics(paths).filter((m) => ids.includes(m.taskId));
			expect(metrics.length, `重启恢复后 4 条复审单应各写恰 1 条指标：${JSON.stringify(metrics)}`).toBe(4);
			for (const id of ids) {
				const rec = metrics.find((m) => m.taskId === id);
				expect(rec && rec.usage.total === 100_000 && Math.abs(rec.cost - 0.2) < 1e-6, `任务 ${id} 应保留暂停前+恢复后完整分摊（100k / 0.2）：${JSON.stringify(rec)}`).toBeTruthy();
			}
		} finally {
			allowResumedExit.resolve();
			await rt2.stopAndWait();
			rt2.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}

	// Scene 3: a fresh process with no pause.json while the ledger already holds 4 active review tasks; when one newly dispatched / reactivated task starts,
	//         the 4 sibling review tasks must join the sharing set too instead of the single reactivated task swallowing it all and recording 0.
	{
		const { dir, paths } = setupReviewerProject("pause-resume-4-sibling-reactivate");
		const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, sessionId: "sess-pr-4-sibling", deliverToBoss: () => {} }));
		const ids = ["t-rev-fe9ec8", "t-rev-76a2fe", "t-rev-d8c059", "t-rev-f329a1"];
		const runEntered = deferred<void>();
		const allowExit = deferred<void>();
		rt.pool.setContext = async () => {};
		rt.pool.insert = async () => "";
		rt.pool.say = async () => {};
		rt.pool.runTask = async () => {
			runEntered.resolve();
			await allowExit.promise;
			return { status: "done", text: "done" };
		};
		rt.start();
		const emit = rt.pool.eventHandlers[0];
		try {
			rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
				for (const id of ids) {
					setLoose(tasks, id, {
						taskId: id,
						target: "alan",
						assigner: "boss",
						assignerLabel: "boss",
						text: `存量活跃复审 ${id}`,
						state: "active",
						reportPath: join(paths.reports, `${id}.md`),
						createdAt: Date.now() - 600_000,
						generation: 1,
					});
				}
				markDirty();
			});
			// The 5th newly dispatched task enters executeTaskBody: it must bring the 4 existing active review tasks into the sharing set as well.
			const t5 = await rt.createTask("alan", "第 5 条触发任务");
			await runEntered.promise;
			emit?.("alan", { kind: "usage", generation: 1, usage: makeUsage(500_000), cost: 1.0 });
			for (const id of ids) {
				emit?.("alan", { kind: "report", generation: 1, taskId: id, reportKind: "done", escalate: false, text: `复审结论 ${id}` });
				await new Promise((r) => setImmediate(r));
			}
			allowExit.resolve();
			await rt.settlePending(5_000);
			for (const id of [...ids, t5.taskId]) {
				const fin = await rt.finishTask("boss", id, { outcome: "done", summary: "验收" });
				expect(fin.ok, `结单应成功：${id}`).toBeTruthy();
			}
			const metrics = readTaskMetrics(paths);
			for (const id of ids) {
				const rec = metrics.find((m) => m.taskId === id);
				expect(rec && rec.usage.total === 100_000 && Math.abs(rec.cost - 0.2) < 1e-6, `存量活跃复审单 ${id} 不得被单条重激活任务独吞而记 0：${JSON.stringify(rec)}`).toBeTruthy();
			}
			const m5 = metrics.find((m) => m.taskId === t5.taskId);
			expect(m5 && m5.usage.total === 100_000, `第 5 条任务应拿到自身 1/5 份额：${JSON.stringify(m5)}`).toBeTruthy();
		} finally {
			allowExit.resolve();
			await rt.stopAndWait();
			rt.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

it("task-model/batch-finish-task：Boss 与部长 finish_task 支持 taskIds 一次批量结单（子单先于父/根单、部分失败逐项回报、RPC 与状态格式化）", async () => {
	const { createFinishTaskTool } = __load4;
	const { createMemberFinishTaskTool } = __load5;
	const { describeTool } = __load6;
	const { dir, paths } = freshProject("batch-finish-task");
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "m1", codename: "阿诚", role: "manager", department: "研发部" },
		{ name: "w1", codename: "阿宁", role: "worker", department: "研发部" },
		{ name: "w2", codename: "阿澄", role: "worker", department: "研发部" },
	]);
	team.departments = [{ name: "研发部", manager: "m1", members: ["m1", "w1", "w2"] }];
	saveTeam(paths, team);

	const rt: TestRuntime = rtOf(new StewardRuntime({ cwd: dir, deliverToBoss: () => {} }));
	rt.start();
	rt.pool.setContext = async () => {};
	rt.pool.say = async () => {};
	rt.pool.insert = async () => "";
	try {
		const now = Date.now();
		// 1) One boss batch finish: put root task t-root first and repeat t-sub1, so it must topologically sort, finishing sub-tasks before the root task
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			setLoose(tasks, "t-root", {
				taskId: "t-root",
				target: "boss",
				assigner: "boss",
				assignerLabel: "boss",
				text: "总目标根任务",
				state: "active",
				reportPath: `${paths.reports}/t-root.md`,
				createdAt: now,
			});
			setLoose(tasks, "t-sub1", {
				taskId: "t-sub1",
				target: "m1",
				assigner: "boss",
				assignerLabel: "boss",
				parentTaskId: "t-root",
				rootTaskId: "t-root",
				text: "子任务 1",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.reports}/t-sub1.md`,
				createdAt: now,
				generation: 1,
			});
			setLoose(tasks, "t-sub2", {
				taskId: "t-sub2",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				parentTaskId: "t-root",
				rootTaskId: "t-root",
				text: "子任务 2",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.reports}/t-sub2.md`,
				createdAt: now,
				generation: 1,
			});
			markDirty();
		}, { strict: true });

		const clearedPlans: PlanEntry[] = [];
		const bossTool = createFinishTaskTool(() => rt as unknown as StewardRuntime, (entry: PlanEntry) => clearedPlans.push(entry));
		const batchRes = await callTool(bossTool, "call-batch-1", { taskIds: ["t-root", "t-sub1", "t-sub2", "t-sub1"] });
		expect(!batchRes.isError, `乱序传入 [根单, 子单1, 子单2] 应一次批量结清：${textOf(batchRes)}`).toBeTruthy();
		expect(batchRes.details?.status === "batch" && batchRes.details.succeeded === 3 && batchRes.details.failed === 0, `回执明细应记 3 成功 0 失败：${JSON.stringify(batchRes.details)}`).toBeTruthy();
		expect(rt.assignedTasks.size, `批量结单后账本应清空，实际剩余：${[...rt.assignedTasks.keys()].join(",")}`).toBe(0);
		expect(clearedPlans.some((entry) => entry.taskId === "t-root" && entry.bossPlan === null), `批量结清含根单时应写入 bossPlan=null 快照：${JSON.stringify(clearedPlans)}`).toBeTruthy();

		// 2) Partial failure does not block: one pending-review success + one parent with unsettled children refusing done + one missing task
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			setLoose(tasks, "t-ok", {
				taskId: "t-ok",
				target: "w1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "可结单",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.reports}/t-ok.md`,
				createdAt: now,
				generation: 1,
			});
			setLoose(tasks, "t-parent-blocked", {
				taskId: "t-parent-blocked",
				target: "m1",
				assigner: "boss",
				assignerLabel: "boss",
				text: "还有未结子单的父任务",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.reports}/t-parent-blocked.md`,
				createdAt: now,
				generation: 1,
			});
			setLoose(tasks, "t-open-child", {
				taskId: "t-open-child",
				target: "w2",
				assigner: "m1",
				assignerLabel: "阿诚",
				assignerDepartment: "研发部",
				parentTaskId: "t-parent-blocked",
				text: "未在本次批次里的在途子单",
				state: "active",
				reportPath: `${paths.reports}/t-open-child.md`,
				createdAt: now,
				generation: 1,
			});
			markDirty();
		}, { strict: true });
		const partialRes = await callTool(bossTool, "call-batch-2", { taskIds: ["t-ok", "t-parent-blocked", "t-ghost"] });
		expect(partialRes.isError, `部分失败应标 isError=true 提醒模型：${JSON.stringify(partialRes)}`).toBe(true);
		expect(partialRes.details?.status === "batch" && partialRes.details.succeeded === 1 && partialRes.details.failed === 2, `应精确统计 1 成功 2 失败：${JSON.stringify(partialRes.details)}`).toBeTruthy();
		expect(!rt.assignedTasks.has("t-ok") && rt.assignedTasks.has("t-parent-blocked"), "成功的 t-ok 应已移除，失败的 t-parent-blocked 应保留").toBeTruthy();

		// 3) A manager finishing multiple subordinate tasks in one batch through member_rpc
		rt.tasks.mutateAssignedTasks((tasks, markDirty) => {
			setLoose(tasks, "t-m1", {
				taskId: "t-m1",
				target: "w1",
				assigner: "m1",
				assignerLabel: "阿诚",
				assignerDepartment: "研发部",
				assignerGeneration: 1,
				text: "研发任务 A",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.reports}/t-m1.md`,
				createdAt: now,
				generation: 1,
			});
			setLoose(tasks, "t-m2", {
				taskId: "t-m2",
				target: "w2",
				assigner: "m1",
				assignerLabel: "阿诚",
				assignerDepartment: "研发部",
				assignerGeneration: 1,
				text: "研发任务 B",
				state: "pending_review",
				reportedDone: true,
				reportPath: `${paths.reports}/t-m2.md`,
				createdAt: now,
				generation: 1,
			});
			markDirty();
		}, { strict: true });

		const memberTool = createMemberFinishTaskTool(
			1,
			() => true,
			async (event) => rt.delivery.handleMemberRpc({ name: "m1", generation: 1 }, event),
		);
		const emptyRefusal = await callTool(memberTool, "m-empty", {});
		expect(emptyRefusal.isError, "空 taskId/taskIds 应拒绝").toBe(true);

		const mgrBatch = await callTool(memberTool, "m-batch", { taskIds: ["t-m1", "t-m2"] });
		expect(!mgrBatch.isError, `部长经 member_rpc 批量结单应成功：${textOf(mgrBatch)}`).toBeTruthy();
		expect(!rt.assignedTasks.has("t-m1") && !rt.assignedTasks.has("t-m2"), "部长批量结单后两条下属工单均应移除").toBeTruthy();

		// 4) State formatting stays compatible with taskIds
		const detail = describeTool("finish_task", { taskIds: ["t-m1", "t-m2"], outcome: "done" });
		expect(detail, `describeTool 应展示批量任务号：${detail}`).toBe("finish_task t-m1、t-m2 done");
	} finally {
		await rt.stopAndWait();
		rt.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});
