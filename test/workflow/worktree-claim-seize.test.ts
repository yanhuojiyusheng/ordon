import { expect, it } from "vitest";
import * as wt from "../../src/workflow/worktree.ts";
import {
	ackSeize,
	claimPath,
	freshRepo,
	SEIZE_GATE_BUDGET_MS,
	spawnGatedCreateWorktreeProbe,
	spawnSeizeChild,
	staleClaimTime,
	waitForChildFile,
} from "./_worktree-fixture.ts";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

interface SeizeResult {
	ok: boolean;
	message?: string;
	path?: string;
}

/** The result file the child process writes (JSON): the parent asserts on the payload instead of guessing from the exit code. */
const readJSON = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;

/** A genuinely dead pid: spawn an empty node and wait for it to exit, leaving a real leftover pid in the placeholder. */
const deadPid = async (): Promise<number> => {
	const dying = spawn(process.execPath, ["-e", ""]);
	const pid = dying.pid;
	if (pid === undefined) throw new Error("造不出死 pid 现场");
	await new Promise<void>((resolve) => dying.on("close", () => resolve()));
	return pid;
};

it("worktree：陈旧占位回收走原子夺权，败者不得回滚赢家 checkout（R-24）", async () => {
	// Two processes hit the same dead-pid debris at the same instant: if reclamation did rmSync then wx, both would delete each other's new placeholder and both would enter add,
	// and the loser, after hitting the ref lock and finding no path in stderr, would roll back the checkout the winner had just built.
	for (let round = 0; round < 6; round += 1) {
		const raceDir = freshRepo(`wt-seize-${round}`);
		try {
			const taskPath = wt.worktreePath(raceDir, "t-seize");
			mkdirSync(dirname(taskPath), { recursive: true });
			writeFileSync(claimPath(raceDir, "t-seize"), String(await deadPid()));
			const gated = (["a", "b"] as const).map((tag) => ({ tag, probe: spawnGatedCreateWorktreeProbe(raceDir, tag) }));
			await Promise.all(gated.map(({ tag, probe }) => waitForChildFile(join(raceDir, `ready-${tag}`), probe.child, { label: "起跑线信号" })));
			// Wait until both are on the starting line, then open the gate so the takeover windows really overlap.
			writeFileSync(join(raceDir, "go"), "");
			await Promise.all(gated.map(({ probe }) => probe.done));
			const results = ["a", "b"].map((tag) => readJSON<SeizeResult>(join(raceDir, `out-${tag}`)));
			const winners = results.filter((result) => result.ok);
			expect(winners.length, `双进程抢同一残骸只能有一个建树成功：${JSON.stringify(results)}`).toBe(1);
			const winnerPath = winners[0]?.path;
			if (winnerPath === undefined) throw new Error(`赢家必须给出 checkout 路径：${JSON.stringify(results)}`);
			expect(existsSync(winnerPath), "败者不得回滚赢家刚建好的 checkout").toBeTruthy();
			expect(wt.loadWorktrees(raceDir).length, "赢家的登记应恰好一份").toBe(1);
			const only = wt.loadWorktrees(raceDir)[0];
			if (only === undefined) throw new Error("赢家登记缺失");
			wt.removeWorktree(only, { force: true });
		} finally {
			rmSync(raceDir, { recursive: true, force: true });
		}
	}
});

it("worktree：崩溃残骸撞 PID 复用不永久占住 taskId，prune 只回收 stale 占位（R-25）", () => {
	const dir = freshRepo("wt-pid-reuse");
	try {
		const old = staleClaimTime();
		const taskPath = wt.worktreePath(dir, "t-pid");
		mkdirSync(dirname(taskPath), { recursive: true });
		// The placeholder holds my own live pid, but really the debris of a crash whose PID was reused by another process: kill(pid,0) alone would call it live forever.
		writeFileSync(claimPath(dir, "t-pid"), String(process.pid));
		utimesSync(claimPath(dir, "t-pid"), old, old);
		const rebuilt = wt.createWorktree({ root: dir, taskId: "t-pid" });
		expect(existsSync(rebuilt.path), "超龄占位（PID 复用）应判陈旧，不得永久占住 taskId").toBeTruthy();
		wt.removeWorktree(rebuilt, { force: true });

		const stale = claimPath(dir, "t-prune");
		const live = claimPath(dir, "t-live");
		writeFileSync(stale, String(process.pid));
		utimesSync(stale, old, old);
		writeFileSync(live, String(process.pid));
		const pruned = wt.pruneStaleWorktreeArtifacts(dir);
		expect(pruned >= 1 && !existsSync(stale), "git 仓库下 prune 也要回收 stale 占位残骸").toBeTruthy();
		expect(existsSync(live), "活着持有者的占位一个都不许碰").toBeTruthy();
		rmSync(live, { force: true });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：判陈旧后占位被换手时，夺权者必须原样还回并认输（R-24）", async () => {
	const dir = freshRepo("wt-seize-handover");
	const claim = claimPath(dir, "t-handover");
	try {
		mkdirSync(dirname(claim), { recursive: true });
		writeFileSync(claim, String(await deadPid()));
		const outFile = join(dir, "out.json");
		const spawned = spawnSeizeChild(dir, { taskId: "t-handover", outFile });
		const done = new Promise<void>((resolve) => spawned.child.on("close", () => resolve()));
		// Wait for the child to report "judged stale, stopped inside the takeover window", then swap in a live pid:
		// the debris was just reclaimed and someone grabbed it at once -- the taker must not carry that new placeholder away with it.
		// Ack only after the hand-off is written, so the child never acts before the swap lands (a fixed sleep would miss the window when the parent is blocked).
		await waitForChildFile(spawned.signalFile, spawned.child, { timeoutMs: SEIZE_GATE_BUDGET_MS, label: "夺权窗口信号" });
		writeFileSync(claim, String(process.pid));
		ackSeize(spawned.ackFile);
		// Second window: the child has renamed away "the debris it judged" and stopped for confirmation. Nothing changes here
		// (the placeholder is already our live pid), so ack at once and let it hand it back -- handing back can only use linkSync, and it concedes on EEXIST.
		await waitForChildFile(spawned.restoreSignalFile, spawned.child, { timeoutMs: SEIZE_GATE_BUDGET_MS, label: "夺权还回窗口信号" });
		ackSeize(spawned.restoreAckFile);
		await done;
		const result = readJSON<SeizeResult>(outFile);
		expect(!result.ok, `占位已被别人换手，夺权者必须认输：${JSON.stringify(result)}`).toBeTruthy();
		expect(/already awaiting review/.test(result.message ?? ""), `认输要给出现场路径：${result.message}`).toBeTruthy();
		expect(existsSync(claim) && readFileSync(claim, "utf8").trim() === String(process.pid), "被换手后的活占位必须原样还回，不能被夺权者搬走删掉").toBeTruthy();
		expect(!existsSync(wt.worktreePath(dir, "t-handover")), "认输者不该给自己建出 checkout").toBeTruthy();
	} finally {
		rmSync(claim, { force: true });
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：超龄占位按 /proc 复核 PID 复用，真长期持有者绝不能被夺（R-24/R-25）", (ctx) => {
	if (!existsSync("/proc/self/stat")) ctx.skip("没有 /proc，无法复核 pid 是不是占位落盘之后才启动的");
	const dir = freshRepo("wt-pid-watchdog");
	try {
		const old = staleClaimTime();
		const oldMs = old * 1000;
		// Reuse scene: the live pid in the placeholder is the test process itself, but it was born after the placeholder -> it must not count as a live holder.
		const reuse = claimPath(dir, "t-reuse");
		mkdirSync(dirname(reuse), { recursive: true });
		writeFileSync(reuse, String(process.pid));
		utimesSync(reuse, old, old);
		// On containers / isolated PID namespaces or a freshly booted machine pid 1 may be younger than the age threshold (10 minutes),
		// so first check whether pid 1 started before the placeholder; when it did, test a real long-lived holder too, otherwise assert reuse reclamation first and then skip explicitly.
		let pid1OlderThanClaim = false;
		try {
			const stat = readFileSync("/proc/1/stat", "utf8");
			const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
			const uptimeSec = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]);
			if (Number.isFinite(ticks) && Number.isFinite(uptimeSec)) {
				const pid1StartMs = Date.now() - (uptimeSec - ticks / 100) * 1000;
				pid1OlderThanClaim = pid1StartMs < oldMs - 2_000;
			}
		} catch {
			pid1OlderThanClaim = false;
		}
		const keeper = claimPath(dir, "t-init");
		if (pid1OlderThanClaim) {
			writeFileSync(keeper, "1");
			utimesSync(keeper, old, old);
		}
		const pruned = wt.pruneStaleWorktreeArtifacts(dir);
		expect(!existsSync(reuse), "占位里的 pid 晚于占位落盘 → PID 复用，应判陈旧回收").toBeTruthy();
		expect(pruned, `应回收复用残骸：pruned=${pruned}`).toBeGreaterThanOrEqual(1);
		if (!pid1OlderThanClaim) ctx.skip("当前 PID 命名空间的 pid 1 存活不足 10 分钟，无法构造早于超龄占位的长期持有者");
		expect(existsSync(keeper), "真持有者（启动早于占位）再超龄也是活的，一个都不许夺").toBeTruthy();
		rmSync(keeper, { force: true });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：prune 遇 EACCES 占位跳过、目录残骸照常回收，都不中断整轮（R-24）", async () => {
	const dir = freshRepo("wt-prune-unreadable");
	const worktrees = join(dir, ".pi/steward/teams/default/worktrees");
	const denied = join(worktrees, "t-denied.claim");
	try {
		mkdirSync(worktrees, { recursive: true });
		// EACCES: a 000 mode is unreadable for a non-root user.
		writeFileSync(denied, "999999");
		chmodSync(denied, 0o000);
		// EISDIR: the placeholder name is occupied by a directory, so reading it fails with a directory error.
		const isDir = join(worktrees, "t-isdir.claim");
		mkdirSync(isDir, { recursive: true });
		const dead = join(worktrees, "t-dead.claim");
		writeFileSync(dead, String(await deadPid()));
		const old = Date.now() / 1000 - 11 * 60;
		utimesSync(dead, old, old);
		const pruned = wt.pruneStaleWorktreeArtifacts(dir);
		expect(!existsSync(dead), "读不动的占位不该拖住别的残骸回收").toBeTruthy();
		expect(existsSync(denied), "读不动的占位跳过即可，不该被删").toBeTruthy();
		expect(!existsSync(isDir), "占位名被占成目录时按残骸回收，别把 taskId 永久挡死").toBeTruthy();
		expect(pruned, `应回收其余残骸：pruned=${pruned}`).toBeGreaterThanOrEqual(1);
	} finally {
		chmodSync(denied, 0o600);
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：占位写 pid:starttimeTicks 指纹，读端直接比 ticks 判 PID 复用，旧格式纯 pid 仍可判读（R-24/25 收口）", (ctx) => {
	if (!existsSync("/proc/self/stat")) ctx.skip("没有 /proc，造不出 starttimeTicks 指纹");
	const ticksOf = (pid: number): number => {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const parts = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return Number(parts[19]);
	};
	const dir = freshRepo("wt-fingerprint");
	const claim = claimPath(dir, "t-fp");
	try {
		const mine = ticksOf(process.pid);
		expect(Number.isFinite(mine), "应能读到自己的 starttimeTicks").toBeTruthy();
		mkdirSync(dirname(claim), { recursive: true });
		// 1) Fingerprint matches: a live placeholder, no matter how fresh, must not be touched.
		writeFileSync(claim, `${process.pid}:${mine}`);
		let refused = "";
		try {
			wt.createWorktree({ root: dir, taskId: "t-fp" });
		} catch (error) {
			refused = (error as Error).message;
		}
		expect(/already awaiting review/.test(refused), `指纹匹配的活占位不该被夺：${refused}`).toBeTruthy();
		// 2) Fingerprint does not match: the pid was reused by the system for another process, so it is stale even under the age threshold.
		writeFileSync(claim, `${process.pid}:${mine + 999}`);
		const rec = wt.createWorktree({ root: dir, taskId: "t-fp" });
		expect(existsSync(rec.path), "指纹不符即 PID 复用，应判陈旧并重抢成功").toBeTruthy();
		expect(!existsSync(claim), "建树成功后自己写的指纹占位要回收").toBeTruthy();
		wt.removeWorktree(rec, { force: true });
		// 3) Old-format plain pid: nothing to compare fingerprints with, so a fresh and live pid must still read as a live placeholder.
		const legacy = claimPath(dir, "t-legacy");
		mkdirSync(dirname(legacy), { recursive: true });
		writeFileSync(legacy, String(process.pid));
		let legacyRefused = "";
		try {
			wt.createWorktree({ root: dir, taskId: "t-legacy" });
		} catch (error) {
			legacyRefused = (error as Error).message;
		}
		expect(/already awaiting review/.test(legacyRefused), `旧格式纯 pid 的活占位不该被夺：${legacyRefused}`).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：占位被建成目录（EISDIR）按残骸回收，下次仍能建树（R-24/25 收口）", () => {
	const dir = freshRepo("wt-claim-dir");
	try {
		const claim = claimPath(dir, "t-dir");
		mkdirSync(claim, { recursive: true });
		const rec = wt.createWorktree({ root: dir, taskId: "t-dir" });
		expect(existsSync(rec.path), "占位是目录也要能判陈旧清掉再建树").toBeTruthy();
		wt.removeWorktree(rec, { force: true });
		// prune side: directory-shaped debris must be reclaimed too, so a taskId is never blocked forever.
		const stray = claimPath(dir, "t-dir2");
		mkdirSync(stray, { recursive: true });
		const pruned = wt.pruneStaleWorktreeArtifacts(dir);
		expect(!existsSync(stray), `目录残骸应被 prune 回收：pruned=${pruned}`).toBeTruthy();
		expect(pruned, `应记一次回收：pruned=${pruned}`).toBeGreaterThanOrEqual(1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("worktree：夺权还回用 linkSync，第三方已重新占位时放弃而不覆盖（R-24/25 收口）", async () => {
	// Run both the normal start and the slow start: the wait must be driven by the child's signals, not by the luck of a fixed sleep.
	for (const [label, bootDelayMs] of [
		["正常启动", 0],
		["慢启动", 1800],
	] as const) {
		const dir = freshRepo(`wt-restore-eexist-${bootDelayMs}`);
		const claim = claimPath(dir, "t-restore");
		const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
		let child: ReturnType<typeof spawnSeizeChild>["child"] | undefined;
		try {
			mkdirSync(dirname(claim), { recursive: true });
			writeFileSync(claim, String(await deadPid()));
			const outFile = join(dir, "out.json");
			const spawned = spawnSeizeChild(dir, { bootDelayMs, taskId: "t-restore", outFile });
			child = spawned.child;
			const done = new Promise<void>((resolve) => child?.on("close", () => resolve()));
			// First window (handshake): the child has judged the placeholder stale and stopped, and here we ack only after a live pid has seized the placeholder.
			// With a bare signal plus a fixed sleep, a paused or loaded process would miss the window and the case would misread it as some other failure.
			await waitForChildFile(spawned.signalFile, spawned.child, { timeoutMs: SEIZE_GATE_BUDGET_MS, label: `${label}时的夺权窗口信号` });
			rmSync(claim, { force: true });
			writeFileSync(claim, String(process.pid));
			ackSeize(spawned.ackFile);
			// Second window (handshake): the child has renamed the placeholder away and stopped, and here we ack only after another live pid has taken it back.
			await waitForChildFile(spawned.restoreSignalFile, spawned.child, { timeoutMs: SEIZE_GATE_BUDGET_MS, label: `${label}时的夺权还回窗口信号` });
			writeFileSync(claim, String(sleeper.pid));
			ackSeize(spawned.restoreAckFile);
			await done;
			const result = readJSON<SeizeResult>(outFile);
			expect(!result.ok, `${label}：还回不成时必须认输：${JSON.stringify(result)}`).toBeTruthy();
			expect(/already awaiting review/.test(result.message ?? ""), `${label}：认输要给现场路径：${result.message}`).toBeTruthy();
			expect(readFileSync(claim, "utf8").trim(), `${label}：还回只能用 linkSync，第三方刚建的占位绝不能被 rename 覆盖`).toBe(String(sleeper.pid));
			expect(!existsSync(wt.worktreePath(dir, "t-restore")), `${label}：认输者不该给自己建出 checkout`).toBeTruthy();
		} finally {
			if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			sleeper.kill("SIGKILL");
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

it("worktree：夺权子进程早退时快速报错并带 stderr，不无限等信号文件", async () => {
	const dir = freshRepo("wt-seize-early-exit");
	try {
		const outFile = join(dir, "out.json");
		// The child blows up before reading the module (simulating a typo/import failure): the parent must get the diagnostic within a few hundred milliseconds,
		// not hang inside `while (!existsSync(...))` until the whole case times out.
		const spawned = spawnSeizeChild(dir, { bootDelayMs: 0, mode: "crash", outFile });
		const started = Date.now();
		let message = "";
		try {
			await waitForChildFile(spawned.signalFile, spawned.child, { timeoutMs: 20_000, label: "夺权窗口信号" });
		} catch (error) {
			message = (error as Error).message;
		}
		const elapsed = Date.now() - started;
		// The child may already have closed before waitForChildFile throws: check the exit scene first instead of blindly waiting for an exit event that already passed (which never comes).
		if (spawned.child.exitCode === null && spawned.child.signalCode === null) {
			await new Promise<void>((resolve) => spawned.child.once("close", () => resolve()));
		}
		expect(/子进程先退出/.test(message), `应直接报「子进程先退出」：${message}`).toBeTruthy();
		expect(/boom from seize child/.test(message), `诊断应带上子进程 stderr：${message}`).toBeTruthy();
		expect(elapsed, `早退必须在几秒内报错，实际等了 ${elapsed}ms：${message}`).toBeLessThan(5_000);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
