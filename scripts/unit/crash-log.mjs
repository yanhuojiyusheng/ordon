import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, check, hostModule, load } from "./lib/context.mjs";

const {
	appendCrashLog,
	clearCrashLog,
	extractErrorHeadline,
	globalCrashLogPath,
	readCrashLogTail,
} = await load("project/crash-log.js");

await check("crash-log：appendCrashLog 写入结构化崩溃记录、超限自动轮转并容错不抛", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-crashlog-"));
	const file = join(dir, "logs", "crash.log");
	try {
		const written = appendCrashLog(
			{
				source: "rack-exit",
				cwd: "/tmp/demo-project",
				rack: "rack-1",
				members: ["m_fix", "w1"],
				exitCode: 1,
				signal: null,
				summary: "rack rack-1 exited (code=1)",
				detail: "SyntaxError [ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX]: parameter property\n    at retention.ts:80",
			},
			{ path: file, maxBytes: 400 },
		);
		assert(written === file && existsSync(file), "首次写入应自动建目录并落盘 crash.log");
		const content = readFileSync(file, "utf8");
		assert(
			content.includes("[rack-exit]")
			&& content.includes("cwd: /tmp/demo-project")
			&& content.includes("rack: rack-1")
			&& content.includes("members: m_fix, w1")
			&& content.includes("exit: code=1 signal=null")
			&& content.includes("ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX"),
			`崩溃日志格式缺关键字段：\n${content}`,
		);

		// 触发轮转（maxBytes=400，第二条写入时已有内容 > 400 或先写大 detail 再写下一条）。
		appendCrashLog({ source: "runtime", summary: "pad", detail: "X".repeat(500) }, { path: file, maxBytes: 400 });
		appendCrashLog({ source: "rack-uncaught", summary: "after-rotate", error: new Error("boom") }, { path: file, maxBytes: 400 });
		assert(existsSync(`${file}.1`), "超出上限后应轮转出 crash.log.1");
		assert(readFileSync(file, "utf8").includes("after-rotate") && readFileSync(file, "utf8").includes("Error: boom"), "新文件应记录轮转后的崩溃与堆栈");

		// 不可写路径（父路径是普通文件）必须静默返回 undefined，绝不抛出引发二次崩溃。
		const blocker = join(dir, "not-a-dir");
		writeFileSync(blocker, "file", "utf8");
		const silent = appendCrashLog({ source: "test", summary: "should-not-throw" }, { path: join(blocker, "crash.log") });
		assert(silent === undefined, "不可写路径应静默降级返回 undefined");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("crash-log：extractErrorHeadline 精准抽取报错首行，/steward logs 支持查看与清空", async () => {
	const { runStewardCommand } = await load("extension/steward.js");
	const sampleStderr = [
		"file:///home/user/pi-steward/src/extension/retention.ts:80",
		"        readonly length: number,",
		"        ^^^^^^^^",
		"",
		"SyntaxError [ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX]: TypeScript parameter property is not supported in strip-only mode",
		"    at stripTypeScriptTypes (node:internal/modules/typescript:123:5)",
		"",
		"Node.js v24.20.0",
	].join("\n");
	const headline = extractErrorHeadline(sampleStderr);
	assert(
		headline?.startsWith("SyntaxError [ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX]:"),
		`应精准抽取 SyntaxError 首行，实际：${headline}`,
	);
	assert(extractErrorHeadline("   \n  ") === undefined, "空 stderr 应返回 undefined");

	// 通过环境变量指向临时崩溃日志，验证 /steward logs 查看与 /steward logs clear 清空。
	const dir = mkdtempSync(join(tmpdir(), "steward-logs-cmd-"));
	const logPath = join(dir, "crash.log");
	const prevEnv = process.env.PI_STEWARD_CRASH_LOG;
	process.env.PI_STEWARD_CRASH_LOG = logPath;
	try {
		assert(globalCrashLogPath() === logPath, "PI_STEWARD_CRASH_LOG 应覆盖全局路径");
		const notices = [];
		const deps = {
			runtime: { paths: { projectRoot: dir } },
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: { cwd: dir, ui: { notify: (text, level) => notices.push({ text, level }), confirm: async () => true } },
			resetAll: () => {},
			reviewPendingHire: async () => {},
		};
		await runStewardCommand("logs", deps);
		assert(notices.at(-1)?.text.includes("暂无崩溃日志") && notices.at(-1)?.text.includes(logPath), `无日志时应提示路径：${notices.at(-1)?.text}`);

		appendCrashLog({ source: "rack-exit", summary: "demo crash", detail: sampleStderr });
		assert(readCrashLogTail(20).text.includes("ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX"), "readCrashLogTail 应读出最新崩溃记录");

		await runStewardCommand("logs 30", deps);
		assert(notices.at(-1)?.text.includes("demo crash") && notices.at(-1)?.text.includes("ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX"), `/steward logs 应输出崩溃详情：${notices.at(-1)?.text}`);

		await runStewardCommand("logs clear", deps);
		assert(!existsSync(logPath) && notices.at(-1)?.text.includes("已清空崩溃日志"), `/steward logs clear 应清空日志：${notices.at(-1)?.text}`);
		assert(clearCrashLog(logPath) === undefined, "重复清空应返回 undefined");
	} finally {
		if (prevEnv === undefined) delete process.env.PI_STEWARD_CRASH_LOG;
		else process.env.PI_STEWARD_CRASH_LOG = prevEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});

await check("crash-log：rack 子进程异常退出时捕获 stderr 落盘全局崩溃日志并清掉半行缓冲", async () => {
	const { RackPool } = hostModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-crashlog-"));
	const logPath = join(dir, "global-crash.log");
	const prevEnv = process.env.PI_STEWARD_CRASH_LOG;
	process.env.PI_STEWARD_CRASH_LOG = logPath;
	const pool = new RackPool({ cwd: dir, rackSize: 2, sessionsDir: join(dir, "sessions") });
	try {
		const crashes = [];
		pool.onRackCrash((members, reason) => crashes.push({ members, reason }));
		pool.bindRole("w1", "worker", "prompt", { codename: "阿岩", up: "boss", generation: 1 });
		// 拿到真实拉起的 rack 子进程（发 hello 确认进程已就绪）。
		const rack = pool.rackFor("w1");
		await rack.send({ type: "hello" });
		const stderrLine = "SyntaxError [ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX]: simulated strip-only crash\n    at file:///tmp/fake.ts:1:1\n";
		rack.child.stderr.emit("data", stderrLine);
		// R-03：上一代输出到一半就被 SIGKILL，buffer 里会留下没有换行的半行 JSON。
		rack.child.stdout.emit("data", '{"type":"reply","id":"trunc');
		assert(rack.buffer.length > 0, "半行帧应先留在 buffer 里");

		const exited = new Promise((resolve) => {
			rack.onCrash((reason, members) => resolve({ reason, members }));
		});
		// 模拟外部意外崩溃退出（不走 pool.killRack 的预先播报路径）。
		rack.child.kill("SIGKILL");
		const crash = await exited;
		assert(
			crash.reason.includes("SyntaxError [ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX]") && crash.reason.includes(logPath),
			`崩溃 reason 应包含抽取的错误首行与日志路径：${crash.reason}`,
		);
		assert(existsSync(logPath), "rack 异常退出后应自动写入全局崩溃日志");
		assert(
			rack.buffer === "",
			`结算后必须清空上一代缓冲，否则新代首帧会与半行拼坏并被 JSON.parse 静默丢弃：${JSON.stringify(rack.buffer)}`,
		);
		const logged = readFileSync(logPath, "utf8");
		assert(
			logged.includes("[rack-exit]")
			&& logged.includes("simulated strip-only crash")
			&& logged.includes(`cwd: ${dir}`),
			`全局崩溃日志应完整保留 stderr 与项目路径：\n${logged}`,
		);
	} finally {
		pool.shutdown();
		if (prevEnv === undefined) delete process.env.PI_STEWARD_CRASH_LOG;
		else process.env.PI_STEWARD_CRASH_LOG = prevEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});
