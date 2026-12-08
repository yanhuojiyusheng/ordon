/**
 * 进程树 helper（`unit/lib/process-tree.mjs`）的单测域，同时兼作串行中断收口的合成域。
 *
 * 正常形态：起一个 `sh` 及其后台孙进程 `sleep`，验证按父子关系图能找齐整棵后代、由深到浅 SIGKILL 后清空。
 * 合成形态：设置 `PI_UNIT_SIGNAL_FIXTURE_DIR` 时改为「派生后台孙进程 → 落盘 pid 与就绪标记 → 永久挂住」，
 * 供 `subcommands.mjs` 走串行真实入口（`--serial` / `-j 1`）验证 runner 异常退出会连后代一起收；
 * 该形态只在测试显式注入时启用，不参与常规全量跑。
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { assert, check, skip } = await import("./lib/context.mjs");
const { childEnumMode, descendantPids, killDescendantTree } = await import("./lib/process-tree.mjs");

/** 有界轮询等文件落盘（夹具握手，不是性能断言）。 */
async function waitForFile(path, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (!existsSync(path) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
	return existsSync(path);
}

/** 子进程是否已被收掉（僵尸态视同已退出：它只是在等 runner 回收）。 */
function goneOrZombie(pid) {
	try {
		process.kill(pid, 0);
	} catch (error) {
		return error?.code !== "EPERM";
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
async function waitGone(pid, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (!goneOrZombie(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
	return goneOrZombie(pid);
}

const fixtureDir = process.env.PI_UNIT_SIGNAL_FIXTURE_DIR;
if (fixtureDir) {
	// 合成域：只派生「sh 后台 sleep」这一层孙进程 + 直系 sh，落盘 pid 与就绪标记后永久挂住。
	// runner 收到信号退出时必须把它们一起收掉；否则它们会被 init 收养并继续持住输出管道。
	mkdirSync(fixtureDir, { recursive: true });
	const shell = spawn("sh", ["-c", 'sleep 60 & echo $! > "$1"; wait', "--", join(fixtureDir, "grandchild.pid")], {
		stdio: "ignore",
	});
	writeFileSync(join(fixtureDir, "shell.pid"), String(shell.pid), "utf8");
	await waitForFile(join(fixtureDir, "grandchild.pid"), 5_000);
	writeFileSync(join(fixtureDir, "started"), "1", "utf8");
	await new Promise(() => {});
}

await check("process-tree helper：按父子图找齐直接子进程与孙进程，并由深到浅收净", async () => {
	const mode = childEnumMode();
	if (mode === "none") {
		skip(`当前平台无子进程枚举能力（${mode}），收树路径不启用`);
		return;
	}
	const dir = mkdtempSync(join(tmpdir(), "steward-pt-"));
	const pidFile = join(dir, "grandchild.pid");
	const shell = spawn("sh", ["-c", 'sleep 5 & echo $! > "$1"; wait', "--", pidFile], { stdio: "ignore" });
	try {
		assert(await waitForFile(pidFile, 5_000), `孙进程 pid 未落盘，无法验证后代枚举：${pidFile}`);
		const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
		assert(Number.isSafeInteger(grandchildPid) && grandchildPid > 0, `pid 文件应含正整数，实际 ${JSON.stringify(readFileSync(pidFile, "utf8"))}`);
		const descendants = descendantPids(process.pid);
		assert(descendants.includes(shell.pid), `直接子进程 ${shell.pid} 应出现在后代树中：${descendants.join(",")}`);
		assert(descendants.includes(grandchildPid), `孙进程 ${grandchildPid} 应出现在后代树中：${descendants.join(",")}`);
		killDescendantTree(process.pid);
		assert(await waitGone(grandchildPid, 5_000), `孙进程 ${grandchildPid} 应被由深到浅的 SIGKILL 收掉`);
		assert(await waitGone(shell.pid, 5_000), `中间层 sh ${shell.pid} 也应被收掉（否则后代会被 init 收养）`);
	} finally {
		for (const pid of [shell.pid]) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// 已收掉。
			}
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

await check("process-tree helper：ps 模式下能枚举活子进程且不把自己拉起的已退出 ps 当成残留后代", async () => {
	if (process.platform === "win32") {
		skip("Windows 无 ps 子进程枚举模式");
		return;
	}
	const empty = descendantPids(process.pid, { mode: "ps" });
	assert(
		empty.length === 0,
		`无后台子进程时 ps 模式应返回空数组，不得把刚退出的 ps 自身记为后代：${empty.join(",")}`,
	);
	// 正向验证：真拉起一个活子进程，证明 ps 命令真实成功返回了子进程且剔除了自身 pid（避免 ps 报错返回空数组形成假绿）。
	const child = spawn("sleep", ["5"], { stdio: "ignore" });
	try {
		assert(Number.isSafeInteger(child.pid) && child.pid > 0, "应拉起活子进程");
		const found = descendantPids(process.pid, { mode: "ps" });
		assert(
			found.length === 1 && found[0] === child.pid,
			`ps 模式应精确返回唯一活子进程 [${child.pid}]（不含 ps 自身），实际 [${found.join(",")}]`,
		);
	} finally {
		try {
			child.kill("SIGKILL");
		} catch {
			// 已退出。
		}
		await waitGone(child.pid, 3_000);
	}
});
