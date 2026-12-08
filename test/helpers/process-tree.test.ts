import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { childEnumMode, descendantPids, killDescendantTree } from "./process-tree.ts";

/**
 * 进程树 helper 的单测域。
 *
 * 正常形态：起一个 `sh` 及其后台孙进程 `sleep`，验证按父子关系图能找齐整棵后代、由深到浅 SIGKILL 后清空。
 * 串行中断收口的合成形态（`PI_UNIT_SIGNAL_FIXTURE_DIR`）归 runner 域，这里不掺和。
 */

/** 有界轮询等文件落盘（夹具握手，不是性能断言）。 */
async function waitForFile(path: string, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (!existsSync(path) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
	return existsSync(path);
}

/** 子进程是否已被收掉（僵尸态视同已退出：它只是在等父进程回收）。 */
function goneOrZombie(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch (error) {
		return (error as { code?: string } | undefined)?.code !== "EPERM";
	}
	if (process.platform !== "linux") return false;
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
		return state === "Z" || state === "X";
	} catch {
		return true;
	}
}

/** 有界轮询等 pid 真正消失，返回最终是否已收掉。 */
async function waitGone(pid: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (!goneOrZombie(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
	return goneOrZombie(pid);
}

it("process-tree helper：按父子图找齐直接子进程与孙进程，并由深到浅收净", async (ctx) => {
	const mode = childEnumMode();
	if (mode === "none") {
		ctx.skip(`当前平台无子进程枚举能力（${mode}），收树路径不启用`);
		return;
	}
	const dir = mkdtempSync(join(tmpdir(), "steward-pt-"));
	const pidFile = join(dir, "grandchild.pid");
	const shell = spawn("sh", ["-c", 'sleep 5 & echo $! > "$1"; wait', "--", pidFile], { stdio: "ignore" });
	const shellPid = shell.pid ?? 0;
	try {
		expect(await waitForFile(pidFile, 5_000), `孙进程 pid 未落盘，无法验证后代枚举：${pidFile}`).toBeTruthy();
		const raw = readFileSync(pidFile, "utf8");
		const grandchildPid = Number(raw.trim());
		expect(
			Number.isSafeInteger(grandchildPid) && grandchildPid > 0,
			`pid 文件应含正整数，实际 ${JSON.stringify(raw)}`,
		).toBeTruthy();
		const descendants = descendantPids(process.pid);
		expect(
			descendants.includes(shellPid),
			`直接子进程 ${shellPid} 应出现在后代树中：${descendants.join(",")}`,
		).toBeTruthy();
		expect(
			descendants.includes(grandchildPid),
			`孙进程 ${grandchildPid} 应出现在后代树中：${descendants.join(",")}`,
		).toBeTruthy();
		killDescendantTree(process.pid);
		expect(await waitGone(grandchildPid, 5_000), `孙进程 ${grandchildPid} 应被由深到浅的 SIGKILL 收掉`).toBeTruthy();
		expect(
			await waitGone(shellPid, 5_000),
			`中间层 sh ${shellPid} 也应被收掉（否则后代会被 init 收养）`,
		).toBeTruthy();
	} finally {
		try {
			process.kill(shellPid, "SIGKILL");
		} catch {
			// 已收掉。
		}
		try {
			const pid = Number(readFileSync(pidFile, "utf8").trim());
			if (Number.isSafeInteger(pid) && pid > 0) process.kill(pid, "SIGKILL");
		} catch {
			// 未写出或已退出。
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

it("process-tree helper：ps 模式下能枚举活子进程且不把自己拉起的已退出 ps 当成残留后代", async (ctx) => {
	if (process.platform === "win32") {
		ctx.skip("Windows 无 ps 子进程枚举模式");
		return;
	}
	const empty = descendantPids(process.pid, { mode: "ps" });
	expect(
		empty.length === 0,
		`无后台子进程时 ps 模式应返回空数组，不得把刚退出的 ps 自身记为后代：${empty.join(",")}`,
	).toBeTruthy();
	// 正向验证：真拉起一个活子进程，证明 ps 命令真实成功返回了子进程且剔除了自身 pid（避免 ps 报错返回空数组形成假绿）。
	const child = spawn("sleep", ["5"], { stdio: "ignore" });
	const childPid = child.pid ?? 0;
	try {
		expect(Number.isSafeInteger(childPid) && childPid > 0, "应拉起活子进程").toBeTruthy();
		const found = descendantPids(process.pid, { mode: "ps" });
		expect(
			found.length === 1 && found[0] === childPid,
			`ps 模式应精确返回唯一活子进程 [${childPid}]（不含 ps 自身），实际 [${found.join(",")}]`,
		).toBeTruthy();
	} finally {
		try {
			child.kill("SIGKILL");
		} catch {
			// 已退出。
		}
		await waitGone(childPid, 3_000);
	}
});
