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

/** 子进程写出的结果文件（JSON）：父进程按 payload 断言，不靠退出码猜。 */
const readJSON = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;

/** 真死掉的 pid：spawn 一个空 node 等它退出，占位里就留下货真价实的残骸 pid。 */
const deadPid = async (): Promise<number> => {
	const dying = spawn(process.execPath, ["-e", ""]);
	const pid = dying.pid;
	if (pid === undefined) throw new Error("造不出死 pid 现场");
	await new Promise<void>((resolve) => dying.on("close", () => resolve()));
	return pid;
};

it("worktree：陈旧占位回收走原子夺权，败者不得回滚赢家 checkout（R-24）", async () => {
	// 双进程同一瞬间撞上同一个死 pid 残骸：回收若先 rmSync 再 wx，两边会互删对方的新占位、双双进 add，
	// 败者撞 ref 锁后发现 stderr 不含路径，还会把赢家刚建好的 checkout 一起回滚掉。
	for (let round = 0; round < 6; round += 1) {
		const raceDir = freshRepo(`wt-seize-${round}`);
		try {
			const taskPath = wt.worktreePath(raceDir, "t-seize");
			mkdirSync(dirname(taskPath), { recursive: true });
			writeFileSync(claimPath(raceDir, "t-seize"), String(await deadPid()));
			const gated = (["a", "b"] as const).map((tag) => ({ tag, probe: spawnGatedCreateWorktreeProbe(raceDir, tag) }));
			await Promise.all(gated.map(({ tag, probe }) => waitForChildFile(join(raceDir, `ready-${tag}`), probe.child, { label: "起跑线信号" })));
			// 先等两边都站到起跑线，再放闸，让夺权窗口真正重叠。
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
		// 占位里是我自己的活 pid，但其实是崩溃残骸被别的进程复用了 PID：只靠 kill(pid,0) 会永远判活。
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
		// 等子进程报「已判陈旧、停在夺权窗口里」，再用活 pid 换掉占位：
		// 残骸刚被回收、别人立刻抢到——夺权者不能把这份新占位一起搬走删掉。
		// 换手写完后才 ack，子进程不会在换手落盘之前就动手（固定 sleep 会因父进程被卡而错过窗口）。
		await waitForChildFile(spawned.signalFile, spawned.child, { timeoutMs: SEIZE_GATE_BUDGET_MS, label: "夺权窗口信号" });
		writeFileSync(claim, String(process.pid));
		ackSeize(spawned.ackFile);
		// 第二段窗口：子进程已把「它判过的那份残骸」rename 走，停住等确认。这里什么都不改
		// （占位已经是我们的活 pid），立即 ack 让它去还回——还回只能用 linkSync，撞 EEXIST 认输。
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
		// 复用现场：占位里的活 pid 是测试进程自己，但它比占位晚出生 → 不该算活持有者。
		const reuse = claimPath(dir, "t-reuse");
		mkdirSync(dirname(reuse), { recursive: true });
		writeFileSync(reuse, String(process.pid));
		utimesSync(reuse, old, old);
		// 容器/独立 PID 命名空间或刚开机的机器上 pid 1 可能比超龄阈值（10 分钟）更年轻，
		// 先核对 pid 1 启动时刻是否确实早于占位；早于占位时同时测真长期持有者，否则先断言复用回收再显式 skip。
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
		// EACCES：非 root 上 000 模式读不动。
		writeFileSync(denied, "999999");
		chmodSync(denied, 0o000);
		// EISDIR：占位名被占成目录，读出来是目录错误。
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
		// ① 指纹对得上：活占位，多新鲜都不许动。
		writeFileSync(claim, `${process.pid}:${mine}`);
		let refused = "";
		try {
			wt.createWorktree({ root: dir, taskId: "t-fp" });
		} catch (error) {
			refused = (error as Error).message;
		}
		expect(/already awaiting review/.test(refused), `指纹匹配的活占位不该被夺：${refused}`).toBeTruthy();
		// ② 指纹对不上：pid 已被系统复用给别的进程，没超龄也判陈旧。
		writeFileSync(claim, `${process.pid}:${mine + 999}`);
		const rec = wt.createWorktree({ root: dir, taskId: "t-fp" });
		expect(existsSync(rec.path), "指纹不符即 PID 复用，应判陈旧并重抢成功").toBeTruthy();
		expect(!existsSync(claim), "建树成功后自己写的指纹占位要回收").toBeTruthy();
		wt.removeWorktree(rec, { force: true });
		// ③ 旧格式纯 pid：没有指纹可比，活得新鲜就还得判读成活占位。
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
		// prune 侧：目录形态的残骸同样要被回收，别把 taskId 永久挡死。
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
	// 正常启动与慢启动各跑一遍：等待必须由子进程的信号驱动，而不是固定 sleep 的运气。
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
			// 第一段窗口（握手）：子进程已判陈旧并停住，这里用活 pid 抢到占位后才 ack 放行。
			// 只发信号再睡固定时长的话，本进程被暂停/负载卡住就会错过窗口，用例会误判成别的失败。
			await waitForChildFile(spawned.signalFile, spawned.child, { timeoutMs: SEIZE_GATE_BUDGET_MS, label: `${label}时的夺权窗口信号` });
			rmSync(claim, { force: true });
			writeFileSync(claim, String(process.pid));
			ackSeize(spawned.ackFile);
			// 第二段窗口（握手）：子进程已把占位 rename 走并停住，这里用另一个活 pid 重新占回来后才 ack。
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
		// 子进程在读模块前就炸（模拟脚本写错/import 失败）：父进程必须几百毫秒内就拿到诊断，
		// 而不是卡在 `while (!existsSync(...))` 里干等到整轮用例超时。
		const spawned = spawnSeizeChild(dir, { bootDelayMs: 0, mode: "crash", outFile });
		const started = Date.now();
		let message = "";
		try {
			await waitForChildFile(spawned.signalFile, spawned.child, { timeoutMs: 20_000, label: "夺权窗口信号" });
		} catch (error) {
			message = (error as Error).message;
		}
		const elapsed = Date.now() - started;
		// 子进程可能在 waitForChildFile 抛错前就已 close：先看退出现场，别盲目等一个已经过去的 close 事件（会永远等不到）。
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
