import { expect, it } from "vitest";
import * as __load0 from "../../src/extension/steward.ts";
import * as __load2 from "../../src/project/lock.ts";
import { stewardPaths } from "../../src/project/paths.ts";
import { RackPool } from "../../src/rack/host.ts";
import * as hostModule from "../../src/rack/host.ts";
import { hireMembers, loadTeam, saveTeam } from "../../src/team/team.ts";
import * as __load1 from "../../src/workflow/worktree-coordinator.ts";
import * as wt from "../../src/workflow/worktree.ts";
import {
	freshRepo,
	internals,
	poolInternals,
	rackInternals,
} from "./_worktree-fixture.ts";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, } from "node:fs";
import { join } from "node:path";


import * as runtimeModule from "../../src/workflow/runtime.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";

it("worktree：隔离目录停在未完成的 merge/rebase 时拒绝自动合并并给出收尾命令", () => {
	const dir = freshRepo("wt-inner-pending");
	try {
		// The member exits halfway through a merge in the isolated dir: the index holds UU and MERGE_HEAD is still there.
		const mergeRec = wt.createWorktree({ root: dir, taskId: "t-inner-merge" });
		wt.git(mergeRec.path, ["checkout", "-qb", "side-merge"], false);
		writeFileSync(join(mergeRec.path, "README.md"), "side\n");
		wt.git(mergeRec.path, ["commit", "-qam", "side"], false);
		wt.git(mergeRec.path, ["checkout", mergeRec.branch], false);
		writeFileSync(join(mergeRec.path, "README.md"), "worktree-change\n");
		wt.git(mergeRec.path, ["commit", "-qam", "worktree-change"], false);
		wt.git(mergeRec.path, ["merge", "side-merge"]);

		const mainHead = wt.git(dir, ["rev-parse", "HEAD"]).stdout;
		const merged = wt.mergeWorktree(mergeRec);
		expect(!merged.ok, `隔离目录停在合并现场时必须拒绝：${JSON.stringify(merged)}`).toBeTruthy();
		expect(merged.reason?.includes("the isolation directory") && merged.reason?.includes("git merge --abort"), `应指出隔离目录现场与收尾命令：${merged.reason}`).toBeTruthy();
		expect(wt.git(mergeRec.path, ["diff", "--name-only", "--diff-filter=U"]).stdout.includes("README.md"), "拒绝时不得替成员把冲突条目暂存掉").toBeTruthy();
		expect(readFileSync(join(mergeRec.path, "README.md"), "utf8").includes("<<<<<<<"), "冲突标记应原样保留").toBeTruthy();
		expect(wt.git(dir, ["rev-parse", "HEAD"]).stdout === mainHead && readFileSync(join(dir, "README.md"), "utf8") === "hello\n", "主目录不应被触碰").toBeTruthy();

		// The member exits halfway through a rebase in the isolated dir: HEAD is detached and REBASE_HEAD is still there.
		const rebaseRec = wt.createWorktree({ root: dir, taskId: "t-inner-rebase" });
		wt.git(rebaseRec.path, ["checkout", "-qb", "side-rebase"], false);
		writeFileSync(join(rebaseRec.path, "README.md"), "side\n");
		wt.git(rebaseRec.path, ["commit", "-qam", "side"], false);
		wt.git(rebaseRec.path, ["checkout", rebaseRec.branch], false);
		writeFileSync(join(rebaseRec.path, "README.md"), "worktree-change\n");
		wt.git(rebaseRec.path, ["commit", "-qam", "worktree-change"], false);
		wt.git(rebaseRec.path, ["rebase", "side-rebase"]);

		const rebased = wt.mergeWorktree(rebaseRec);
		expect(!rebased.ok, `隔离目录停在 rebase 现场时必须拒绝：${JSON.stringify(rebased)}`).toBeTruthy();
		expect(rebased.reason?.includes("the isolation directory") && rebased.reason?.includes("git rebase --abort"), `应给出 rebase 收尾命令：${rebased.reason}`).toBeTruthy();
		expect(!rebased.reason?.includes("does not match the record"), "rebase 现场不应退化成「分支不符」").toBeTruthy();
		expect(readFileSync(join(rebaseRec.path, "README.md"), "utf8").includes("<<<<<<<"), "rebase 冲突现场应原样保留").toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：预览所有改动，重启恢复索引并保护清理现场", async () => {
	const { StewardRuntime } = runtimeModule;
	const { runStewardCommand } = __load0;
	const dir = freshRepo("wt-restart");
	let runtime;
	try {
		const record = wt.createWorktree({ root: dir, taskId: "t-preview" });
		writeFileSync(join(record.path, "first.txt"), "committed marker\n");
		wt.git(record.path, ["add", "first.txt"], false);
		wt.git(record.path, ["commit", "-m", "member commit"], false);
		writeFileSync(join(record.path, "second.txt"), "staged marker\n");
		wt.git(record.path, ["add", "second.txt"], false);
		writeFileSync(join(record.path, "README.md"), "working marker\n");
		writeFileSync(join(record.path, "fourth.txt"), `untracked marker\n${"long".repeat(6000)}\n`);
		runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {} });
		expect(runtime.worktreeOf("t-preview")?.base, "重启后应按任务编号找到原基线").toBe("main");
		const preview = runtime.inspectWorktree("t-preview");
		for (const content of ["committed marker", "staged marker", "working marker", "untracked marker", "preview truncated"]) {
			expect(preview.diff?.includes(content), `预览应显示 ${content}`).toBeTruthy();
		}
		let reset = false;
		await runStewardCommand("clear", {
			runtime,
			ui: { enter: () => {}, attach: () => {}, exit: () => {}, refresh: () => {} },
			ctx: { cwd: dir, ui: { notify: () => {}, confirm: async () => true } },
			resetAll() {
				reset = true;
			},
			reviewPendingHire: async () => {},
		});
		expect(!reset && !runtime.isClosing && existsSync(join(record.path, "fourth.txt")), "清理应拒绝删除待验收 checkout").toBeTruthy();
		expect(runtime.mergeWorktree("t-preview").ok, "恢复的 worktree 应能在原基线验收").toBeTruthy();
		expect(existsSync(join(dir, "fourth.txt")) && !runtime.worktreeOf("t-preview"), "合并应收录未跟踪文件并清理索引").toBeTruthy();
	} finally {
		runtime?.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：runtime 只在并行写时建隔离，串行与非 git 都可回退主目录", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = freshRepo("wt-runtime");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿一", role: "worker", department: "docs" },
		{ name: "w2", codename: "阿二", role: "worker", department: "docs" },
	]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	// The first writing task: not isolated (no other writing task at this point).
	expect(!internals(runtime).isolateFor("t-solo", "w1").isolation, "单人写不该隔离").toBeTruthy();
	// Simulate another writing task in flight: dispatching now isolates.
	runtime.writers.set("t-other", "w2");
	const isolated = internals(runtime).isolateFor("t-par", "w1");
	const isolatedRec = isolated.isolation ? isolated.record : undefined;
	expect(isolated.isolation, `并行写应建隔离：${JSON.stringify(isolated.reason)}`).toBeTruthy();
	expect(isolatedRec?.taskId, "隔离记录应挂到任务上").toBe("t-par");
	expect(runtime.worktreeOf("t-par")?.path, "worktreeOf 应能查到").toBe(isolatedRec?.path);
	expect(/changes/.test(runtime.inspectWorktree("t-par").message), "验收应能给出改动摘要").toBeTruthy();
	await internals(runtime).worktrees.releaseWorktree("w1");
	const dropped = runtime.discardWorktree("t-par");
	expect(dropped.ok && runtime.worktreeList().length === 0, `丢弃后应清理干净：${dropped.message}`).toBeTruthy();
	// A non-git repo: fall back to the main dir without erroring.
	const plain = freshRepo("wt-runtime-plain", false);
	const plainRuntime = new StewardRuntime({ cwd: plain, deliverToBoss: () => {}, onChange: () => {} });
	plainRuntime.writers.set("t-other", "w1");
	const fallback = internals(plainRuntime).isolateFor("t-plain", "w1");
	expect(!fallback.isolation && /not a git repository/.test(fallback.reason), `非 git 仓库应回退：${fallback.reason}`).toBeTruthy();
	runtime.stop();
	plainRuntime.stop();
	rmSync(dir, { recursive: true, force: true });
	rmSync(plain, { recursive: true, force: true });
});

it("worktree：并行写时成员真的被放进隔离目录，跑完放回主目录", async () => {
	const { StewardRuntime } = runtimeModule;
	const dir = freshRepo("wt-wire");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [
		{ name: "w1", codename: "阿一", role: "worker", department: "docs" },
		{ name: "w2", codename: "阿二", role: "worker", department: "docs" },
	]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	const seen: Array<{ name: string; dir: string | undefined }> = [];
	runtime.pool.runTask = async (name: string) => {
		seen.push({ name, dir: runtime.pool.memberDir(name) });
		// The member "edits files inside the isolated dir": only then does the merge have something to verify.
		const cwd = runtime.pool.memberDir(name);
		if (cwd) writeFileSync(join(cwd, "README.md"), `改自 ${name}\n`);
		return { status: "done", text: "ok" };
	};
	// Someone else is in flight: this writing task must be isolated (the verdict keys off "another member is writing too" or "one of my own tasks is still running").
	runtime.writers.set("t-busy", "w2");
	await runtime.executeTask("t-wire", "w1", "改 README", join(paths.reports, "t-wire.md"));
	expect(seen.length, "应只跑一轮").toBe(1);
	expect(seen[0]?.dir && seen[0].dir !== dir && seen[0].dir.includes("t-wire"), `并行写应指到 t-wire 的 worktree：${JSON.stringify(seen)}`).toBeTruthy();
	expect(runtime.pool.memberDir("w1"), "跑完应放回主目录").toBe(undefined);
	expect(runtime.writers.size === 0 || !runtime.writers.has("t-wire"), "写任务登记应清掉").toBeTruthy();
	const record = runtime.worktreeOf("t-wire");
	expect(record, "隔离记录应还在等验收").toBeTruthy();
	expect(readFileSync(join(dir, "README.md"), "utf8"), "验收前主目录不该变").toBe("hello\n");
	const merged = runtime.mergeWorktree("t-wire");
	expect(merged.ok, `验收合并应成功：${merged.message}`).toBeTruthy();
	expect(readFileSync(join(dir, "README.md"), "utf8"), "合并后主目录应是成员的改动").toBe("改自 w1\n");
	expect(runtime.worktreeList().length, "合并后不该留下挂在内存里的隔离记录").toBe(0);
	runtime.stop();
	rmSync(dir, { recursive: true, force: true });
});

it("worktree：成员目录复位失败仍保留任务结果和隔离锁", async () => {
	const dir = freshRepo("wt-reset-failure");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const receipts: string[] = [];
	const runtime = new StewardRuntime({
		cwd: dir,
		deliverToBoss: (text) => {
			receipts.push(text);
		},
	});
	const releaseMemberDir = runtime.pool.releaseMemberDir.bind(runtime.pool);
	try {
		runtime.writers.set("other-writer", "w2");
		// Reset RPC timeout/failure: the process may still be alive, so it can only count as unconfirmed.
		runtime.pool.releaseMemberDir = async () => ({ confirmed: false, reason: "reset failed" });
		runtime.pool.runTask = async () => ({ status: "done", text: "已完成修改" });
		const task = await runtime.talk("w1", "核对工作区");
		await runtime.settlePending();
		const report = readFileSync(task.reportPath, "utf8");
		expect(report.includes("- status: done") && report.includes("已完成修改") && report.includes("reset failed"), "报告应保留原结果并记录复位失败").toBeTruthy();
		expect(receipts.some((text) => text.includes("已完成修改") && text.includes("reset failed")), "原回执应附上复位警告").toBeTruthy();
		expect(!runtime.discardWorktree(task.taskId).ok, "无法确认成员离开时不能清理隔离目录").toBeTruthy();
		runtime.pool.releaseMemberDir = releaseMemberDir;
		await internals(runtime).worktrees.releaseWorktree("w1");
		expect(runtime.discardWorktree(task.taskId).ok, "成员离开后可以清理").toBeTruthy();
	} finally {
		await runtime.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：releaseMemberDir 只把「进程已退出」当确认，RPC 超时保留登记", async () => {
	const { RackPool } = hostModule;
	const dir = freshRepo("wt-release-member-dir");
	const checkout = join(dir, "..", `wt-release-member-dir-checkout-${process.pid}`);
	const freshDir = join(dir, "..", `wt-release-member-dir-new-${process.pid}`);
	mkdirSync(checkout, { recursive: true });
	mkdirSync(freshDir, { recursive: true });
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: stewardPaths(dir).sessions });
	// The signature of RackPool.releaseMemberDir is `{confirmed, reason?} | void` (void means the registration verdict was never reached),
	// and the case asserts on the return value itself, so void blows up here as an implementation error instead of letting the assertion look green without running.
	const releaseMemberDir = async (member: string, expectedDir?: string) => {
		const result = await pool.releaseMemberDir(member, expectedDir);
		if (!result) throw new Error(`releaseMemberDir(${member}) 未返回确认结果`);
		return result;
	};
	try {
		const rack = poolInternals(pool).rackFor("w1");
		// Not spawned yet: there is no child, so the process has already exited.
		poolInternals(pool).memberDirs.set("w1", { cwd: checkout });
		rackInternals(rack).dirs.set("w1", { cwd: checkout });
		const exited = await releaseMemberDir("w1", checkout);
		expect(exited.confirmed, `进程已退出应算确认：${JSON.stringify(exited)}`).toBe(true);
		expect(pool.memberDir("w1"), "确认退场要清掉池里的目录登记").toBe(undefined);
		expect(rack.dirOf("w1"), "确认退场也要清掉 rack 侧登记，下次 spawn 才能回主目录").toBe(dir);

		// The registration was moved by a new binding: resetting the old checkout may only confirm and must not touch the new registration.
		poolInternals(pool).memberDirs.set("w1", { cwd: freshDir });
		rackInternals(rack).dirs.set("w1", { cwd: freshDir });
		const stale = await releaseMemberDir("w1", checkout);
		expect(stale.confirmed, "旧 checkout 已不在登记里也应算确认").toBe(true);
		expect(pool.memberDir("w1") === freshDir && rack.dirOf("w1") === freshDir, "不能把新绑定一起清掉").toBeTruthy();

		// The process is alive and only release-dir stayed silent: this must not count as dead.
		Object.defineProperty(rack, "isUp", { value: true, configurable: true });
		rack.releaseDir = async () => {
			throw new Error("release-dir timed out");
		};
		let releaseCalls = 0;
		rack.releaseDir = async () => {
			releaseCalls += 1;
		};
		// The process is alive and the registration points at a new checkout: the old reset must confirm and return directly without even sending the RPC.
		const newBinding = await releaseMemberDir("w1", checkout);
		expect(newBinding.confirmed === true && releaseCalls === 0, `新绑定不得为旧 checkout 发 release-dir：${JSON.stringify(newBinding)} calls=${releaseCalls}`).toBeTruthy();
		expect(pool.memberDir("w1") === freshDir && rack.dirOf("w1") === freshDir, "新绑定登记与 rack 账都必须原样保留").toBeTruthy();

		// Timeout: the process is alive, so keep the registration and wait for a retry.
		rack.releaseDir = async () => {
			throw new Error("release-dir timed out");
		};
		const timedOut = await releaseMemberDir("w1", freshDir);
		expect(timedOut.confirmed === false && timedOut.reason?.includes("timed out"), `RPC 超时必须算未确认：${JSON.stringify(timedOut)}`).toBeTruthy();
		expect(pool.memberDir("w1"), "未确认时目录登记必须原样保留").toBe(freshDir);

		// The process died during the RPC: after this failure nobody can write any more, so treat it as confirmed and clear the registration.
		rack.releaseDir = async () => {
			Object.defineProperty(rack, "isUp", { value: false, configurable: true });
			throw new Error("release-dir failed");
		};
		const diedMidRpc = await releaseMemberDir("w1", freshDir);
		expect(diedMidRpc.confirmed, `RPC 途中进程死亡应按确认处理：${JSON.stringify(diedMidRpc)}`).toBe(true);
		expect(pool.memberDir("w1") === undefined && rack.dirOf("w1") === dir, "确认退场必须清掉两侧登记").toBeTruthy();
	} finally {
		await pool.shutdown();
		rmSync(checkout, { recursive: true, force: true });
		rmSync(freshDir, { recursive: true, force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：真实 RuntimeHost 起跑前拒绝复位未确认的成员", async () => {
	const dir = freshRepo("wt-start-block");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	const runtime = new StewardRuntime({ cwd: dir, deliverToBoss: () => {}, onChange: () => {} });
	let runs = 0;
	try {
		runtime.writers.set("other-writer", "w2");
		// Simulate "process alive, reset silent": keep the lock and refuse to start.
		runtime.pool.releaseMemberDir = async () => ({ confirmed: false, reason: "release-dir timed out" });
		runtime.pool.runTask = async () => {
			runs += 1;
			return { status: "done", text: "已完成修改" };
		};
		const first = await runtime.talk("w1", "核对工作区");
		await runtime.settlePending();
		expect(readFileSync(first.reportPath, "utf8").includes("release-dir timed out"), "第一单报告应如实记录复位未确认").toBeTruthy();
		const second = await runtime.talk("w1", "继续核对");
		await runtime.settlePending();
		const secondReport = readFileSync(second.reportPath, "utf8");
		expect(runs, `复位未确认时第二单必须在起跑前被挡住，实际跑了 ${runs} 轮`).toBe(1);
		expect(secondReport.includes("release-dir timed out"), `第二单报告应写明起跑被拒的原因：${secondReport.slice(0, 200)}`).toBeTruthy();
	} finally {
		await runtime.stopAndWait();
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：复位失败与新建绑定交错时只释放自己的锁", async () => {
	const { WorktreeCoordinator } = __load1;
	const { acquireProjectLock, ProjectBusyError } = __load2;
	const dir = freshRepo("wt-release-interleave");
	const paths = stewardPaths(dir);
	const team = loadTeam(paths);
	hireMembers(team, paths, [{ name: "w1", role: "worker", department: "" }]);
	saveTeam(paths, team);
	/** A controllable suspension point for the reset RPC: the case decides between "exit confirmed" and "reset unconfirmed". */
	let settleRelease: (result: { confirmed: boolean; reason?: string }) => void = () => {};
	const pendingRelease = (): Promise<{ confirmed: boolean; reason?: string }> =>
		new Promise((resolve) => {
			settleRelease = resolve;
		});
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.sessions });
	pool.releaseMemberDir = () => pendingRelease();
	const coord = new WorktreeCoordinator(dir, paths, pool);
	const verdict = { isolation: true, reason: "", repo: dir, branch: "main" };
	const first = coord.isolateFor("t-first", "w1", team, verdict);
	expect(first.isolation, `第一单应隔离：${JSON.stringify(first)}`).toBeTruthy();
	const releasing = coord.releaseWorktree("w1");
	// The reset RPC has not landed yet while the same member was already bound to another checkout by a new task.
	const second = coord.isolateFor("t-second", "w1", team, verdict);
	expect(second.isolation && second.record.taskId === "t-second", `新绑定应换上新锁：${JSON.stringify(second)}`).toBeTruthy();
	settleRelease({ confirmed: false, reason: "release-dir timed out" });
	await releasing;
	expect(coord.isBound("w1"), "新绑定必须原样保留").toBeTruthy();

	const lockBusy = (taskId: string) => {
		try {
			acquireProjectLock(wt.worktreeLockFile(dir, taskId), "exclusive")();
			return false;
		} catch (error) {
			if (!(error instanceof ProjectBusyError)) throw error;
			return true;
		}
	};
	expect(lockBusy("t-second"), "错交错的复位绝不能释放新任务刚拿到的共享锁").toBeTruthy();
	expect(lockBusy("t-first"), "自己那份旧锁没确认前也先留着").toBeTruthy();

	coord.releaseAllLocks();
	expect(!lockBusy("t-second") && !lockBusy("t-first"), "停止时两把锁都要兜底释放，不能永久留在磁盘上").toBeTruthy();
	for (const taskId of ["t-first", "t-second"]) {
		const record = coord.worktreeOf(taskId);
		if (record) wt.removeWorktree(record, { force: true });
	}

	// Another interleaving: on a confirmed exit (the process is dead) the old failure releases only its own lock and the new binding stays as it is.
	const deadPool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: paths.sessions });
	deadPool.releaseMemberDir = () => pendingRelease();
	const dead = new WorktreeCoordinator(dir, paths, deadPool);
	expect(dead.isolateFor("t-third", "w1", team, verdict).isolation, "第三单应隔离").toBeTruthy();
	const releasingDead = dead.releaseWorktree("w1");
	expect(dead.isolateFor("t-fourth", "w1", team, verdict).isolation, "第四单应隔离").toBeTruthy();
	settleRelease({ confirmed: true });
	await releasingDead;
	expect(dead.isBound("w1"), "确认退场也不能动新绑定").toBeTruthy();
	expect(lockBusy("t-fourth"), "新绑定的共享锁必须还在").toBeTruthy();
	expect(!lockBusy("t-third"), "旧 checkout 已确认没人能写，旧锁应当释放").toBeTruthy();
	dead.releaseAllLocks();
	for (const taskId of ["t-third", "t-fourth"]) {
		const record = dead.worktreeOf(taskId);
		if (record) wt.removeWorktree(record, { force: true });
	}
	rmSync(dir, { recursive: true, force: true });
});
