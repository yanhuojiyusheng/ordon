// rack 进程的「下线 / 重拉」路由：spawn 失败也必须跟崩溃一样报死并退避重拉。
//
// 老陈实测的缺陷：以不存在的 cwd 调 `RackProcess.send()`，node 只发 error + close
// （exitCode=-2，从不发 exit），上层一次 crash 都收不到、child 还挂在池子里，重拉退避
// 也永远不生效（每次 send 重 spawn 一次）。这里把三种结局都钉住：
// 拉不起来、拉起来后被 SIGKILL、主动 shutdown。
import { existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, check, markManagedTempDir, hostModule } from "./lib/context.mjs";

const { RackProcess } = hostModule;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 等到 `predicate()` 为真，最多等 `timeoutMs`；返回是否等到。 */
async function until(predicate, timeoutMs, stepMs = 20) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await sleep(stepMs);
	}
	return predicate();
}

/** 每个用例各自一份崩溃日志，顺便隔离宿主机的 ~/.pi/steward。 */
function crashScope() {
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-routing-"));
	markManagedTempDir(dir);
	const file = join(dir, "crash.log");
	const saved = process.env.PI_STEWARD_CRASH_LOG;
	process.env.PI_STEWARD_CRASH_LOG = file;
	return {
		file,
		entries: (source) => {
			if (!existsSync(file)) return [];
			const lines = readFileSync(file, "utf8").split("\n").filter((line) => line.startsWith("====="));
			return source ? lines.filter((line) => line.includes(`[${source}]`)) : lines;
		},
		restore: () => {
			// 宿主可能压根没设过这个变量：用赋值会留下字符串 "undefined"。
			if (saved === undefined) delete process.env.PI_STEWARD_CRASH_LOG;
			else process.env.PI_STEWARD_CRASH_LOG = saved;
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

await check("rack-routing：spawn 失败（cwd 不存在）要报下线并退避重拉，一次失败只发一次事件", async () => {
	const scope = crashScope();
	const missing = join(tmpdir(), `steward-rack-missing-${process.pid}-${Date.now()}`);
	const rack = new RackProcess("rack-spawn-fail", missing);
	const crashes = [];
	rack.onCrash((reason, members) => crashes.push({ reason, members }));
	try {
		await rack.send({ type: "ping" }, 2000).catch(() => undefined);
		// 留够窗口观察后续重拉：一旦退避失效，这里会看到上百次而不是几次。
		await sleep(1400);
		assert(crashes.length >= 2, `spawn 失败必须报下线、并且真的重拉过：实际 ${crashes.length} 次`);
		assert(crashes.length <= 6, `重拉必须按退避走（200ms→5s 封顶、上限 5 次），1.4s 内不该打满：实际 ${crashes.length} 次`);
		assert(
			crashes.every(
				(item) => item.reason.includes("spawn failed") && item.reason.includes("ENOENT") && item.reason.includes(missing),
			),
			`下线原因要指到 spawn 失败本身并带上 cwd，而不是「exited (code=-2)」：${crashes[0]?.reason}`,
		);
		// 「一次失败只发一次事件」：spawn 失败的崩溃日志由 error 处理器写一份，
		// 结算处理器必须复用它；反过来若两个处理器各报一次，这里会翻倍。
		const spawnErrors = scope.entries("rack-spawn-error");
		assert(spawnErrors.length === crashes.length, `每次 spawn 失败应恰好一条日志与一次下线通知：日志 ${spawnErrors.length} 条 vs 通知 ${crashes.length} 次`);
		assert(scope.entries("rack-exit").length === 0, "spawn 失败不该被记成 rack-exit");
		const pool = rack;
		assert(pool.dead === true, "结算后必须对外报「本代已死」");
		assert(pool.child === undefined, "结算后池子里不能还挂着那个起不来的 child");
	} finally {
		await rack.shutdown().catch(() => undefined);
		scope.restore();
	}
});

await check("rack-routing：await 到失败后立即重试，两代各自都要报一次下线（临界）", async () => {
	const scope = crashScope();
	const missing = join(tmpdir(), `steward-rack-retry-${process.pid}-${Date.now()}`);
	const rack = new RackProcess("rack-retry", missing);
	const crashes = [];
	rack.onCrash((reason) => crashes.push(reason));
	try {
		// 第一代失败的 close 往往在「第二次 spawn 已换掉 this.child」之后才送达：
		// 若只在 close 结算，这条下线通知会被引用守卫当成旧进程直接去掉。
		await rack.send({ type: "ping" }, 2000).catch(() => undefined);
		// 关键：await 到拒绝的那一刻，下线通知就已经发出（结算在 error 里做完），
		// 不等那条可能被新一代抢先的 close。旧实现这里是 0 次。
		const afterFirst = crashes.length;
		assert(afterFirst >= 1, `await 到拒绝时下线通知应该已经发出（不等 close）：实际 ${afterFirst} 次`);
		await rack.send({ type: "ping" }, 2000).catch(() => undefined);
		await sleep(200);
		assert(crashes.length > afterFirst, `重试的那一代也要各报一次下线：${afterFirst} → ${crashes.length} 次`);
		// 后台退避还会再起几代，日志条数必须与通知次数一一对应（一次失败只发一次事件）。
		assert(
			scope.entries("rack-spawn-error").length === crashes.length,
			`每次失败应恰好一条日志与一次通知：日志 ${scope.entries("rack-spawn-error").length} 条 vs 通知 ${crashes.length} 次`,
		);
	} finally {
		await rack.shutdown().catch(() => undefined);
		scope.restore();
	}
});

await check("rack-routing：spawn 失败之后把 cwd 修好，下一次派活能重新上线", async () => {
	const scope = crashScope();
	const dir = join(tmpdir(), `steward-rack-recover-${process.pid}-${Date.now()}`);
	const rack = new RackProcess("rack-recover", dir);
	const crashes = [];
	rack.onCrash((reason) => crashes.push(reason));
	try {
		await rack.send({ type: "ping" }, 1500).catch(() => undefined);
		assert(await until(() => crashes.length > 0, 1500), "cwd 不存在时应当先报一次下线");
		assert(rack.isUp === false, "起不来的那几代都不该算在线");
		// 修好 cwd：上一代已死，真实派活不该被退避挡住（ensure 只作废旧定时器）。
		mkdirSync(dir, { recursive: true });
		const crashedBefore = crashes.length;
		// 不能只看 isUp：要拿到子进程真实回包才算「真的活了」。
		const hello = await rack.send({ type: "hello" }, 8000);
		assert(typeof hello.pid === "number", `修好 cwd 后 hello 应回真实 pid：${JSON.stringify(hello)}`);
		await sleep(300);
		assert(crashes.length === crashedBefore, `成功拉起后不该再报下线：${crashes.length - crashedBefore} 次多余`);
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});

await check("rack-routing：正常启动后被 SIGKILL 仍只报一次崩溃并重拉（exit 路径无回归）", async () => {
	const scope = crashScope();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-kill-"));
	markManagedTempDir(dir);
	const rack = new RackProcess("rack-kill", dir);
	const crashes = [];
	rack.onCrash((reason) => crashes.push(reason));
	try {
		void rack.send({ type: "hello" }, 8000).catch(() => undefined);
		assert(await until(() => rack.isUp, 8000), "rack 子进程应当能正常拉起");
		const pool = rack;
		const child = pool.child;
		child.kill("SIGKILL");
		assert(await until(() => crashes.length > 0, 4000), "被杀后要报下线");
		await sleep(300);
		assert(crashes.length === 1, `exit 与 close 都会送达，但只该结算一次：实际 ${crashes.length} 次`);
		assert(crashes[0].includes("signal=SIGKILL"), `下线原因要带上信号：${crashes[0]}`);
		assert(await until(() => rack.isUp, 8000), "第一次崩溃应当立刻重拉，不等退避");
		assert(scope.entries("rack-exit").length === 1, "正常退出的崩溃日志也只该写一条");
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});

await check("rack-routing：进程已在跑时收到的 error 不冒充 spawn 失败，随后的 exit 日志保持干净", async () => {
	const scope = crashScope();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-live-error-"));
	markManagedTempDir(dir);
	const rack = new RackProcess("rack-live-error", dir);
	const crashes = [];
	rack.onCrash((reason) => crashes.push(reason));
	try {
		const hello = await rack.send({ type: "hello" }, 8000);
		assert(typeof hello.pid === "number", "rack 应当先正常起来");
		// 进程有 pid 的 error（例如 kill 失败）不是「没起来」，不能改写结算原因。
		rack.child.emit("error", new Error("boom-while-running"));
		rack.child.kill("SIGKILL");
		assert(await until(() => crashes.length > 0, 4000), "被杀后仍要报下线");
		await sleep(200);
		assert(crashes.length === 1, `一次退出只报一次：实际 ${crashes.length} 次`);
		assert(!crashes[0].includes("spawn failed"), `有 pid 的 error 不能把退出写成 spawn failed：${crashes[0]}`);
		assert(crashes[0].includes("signal=SIGKILL"), `exit 结算要保留真实信号：${crashes[0]}`);
		assert(scope.entries("rack-exit").length === 1, `exit 应自己写一条崩溃日志：${scope.entries("rack-exit").length} 条`);
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});

await check("rack-routing：崩溃后重拉又遇 spawn 失败，也不能丢掉尚未接回的成员（真实回归）", async () => {
	const scope = crashScope();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-pending-"));
	markManagedTempDir(dir);
	const moved = `${dir}-moved`;
	const rack = new RackProcess("rack-pending", dir);
	const crashes = [];
	const recovered = [];
	rack.onCrash((reason) => crashes.push(reason));
	rack.onRecover((name) => recovered.push(name));
	// 冒充「这一代里跑过 w1」：exit 结算是按 spawned 记账的。
	rack.spawned.add("w1");
	rack.rememberSession("w1", join(dir, "w1.jsonl"));
	rack.rememberRole("w1", "worker", "你是工人");
	const sent = [];
	const originalSend = rack.send.bind(rack);
	rack.send = (cmd, timeoutMs) => {
		sent.push({ type: cmd.type, name: cmd.name });
		return originalSend(cmd, timeoutMs);
	};
	try {
		const hello = await rack.send({ type: "hello" }, 8000);
		assert(typeof hello.pid === "number", `rack 应当先正常起来：${JSON.stringify(hello)}`);
		const pool = rack;
		// 老陈的现场：rack 的 cwd 被重命名 → SIGKILL → 首次重拉 ENOENT → 再把目录改回来。
		renameSync(dir, moved);
		pool.child.kill("SIGKILL");
		assert(await until(() => crashes.length > 0, 4000), "被杀后要报下线");
		assert(
			await until(() => crashes.some((reason) => reason.includes("spawn failed")), 4000),
			"cwd 不可用时重拉本身就该失败并报 spawn failed",
		);
		// 关键：spawn 失败的那一代没 spawn 出任何人，不能用空名单覆盖「尚未接回的成员」。
		assert(pool.pendingRecover.has("w1"), "重拉遇 spawn 失败后，待恢复名单不能被清空");
		renameSync(moved, dir);
		const again = await rack.send({ type: "hello" }, 8000);
		assert(typeof again.pid === "number", `cwd 恢复后 hello 应正常：${JSON.stringify(again)}`);
		assert(
			await until(() => sent.some((frame) => frame.type === "spawn" && frame.name === "w1"), 5000),
			`恢复后必须重放 w1 的会话，否则成员停在「进程活了、会话没了」：${JSON.stringify(sent.slice(-6))}`,
		);
	} finally {
		await rack.shutdown().catch(() => undefined);
		rmSync(moved, { recursive: true, force: true });
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});

await check("rack-routing：主动 shutdown 不报崩溃、也不重拉", async () => {
	const scope = crashScope();
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-shutdown-"));
	markManagedTempDir(dir);
	const rack = new RackProcess("rack-shutdown", dir);
	const crashes = [];
	rack.onCrash((reason) => crashes.push(reason));
	try {
		void rack.send({ type: "hello" }, 8000).catch(() => undefined);
		assert(await until(() => rack.isUp, 8000), "rack 子进程应当能正常拉起");
		await rack.shutdown();
		await sleep(300);
		assert(crashes.length === 0, `主动关闭不算崩溃：实际报了 ${crashes.length} 次`);
		const pool = rack;
		assert(pool.child === undefined && pool.respawnTimer === undefined, "关闭后不该留着 child 或退避定时器");
		assert(rack.isUp === false, "关闭后必须报「不在线」");
	} finally {
		rmSync(dir, { recursive: true, force: true });
		scope.restore();
	}
});
