import type { ChildProcess } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import type { StewardCommandDeps } from "../../src/extension/steward.js";
import * as __load0 from "../../src/extension/steward.js";
import {
	appendCrashLog,
	clearCrashLog,
	extractErrorHeadline,
	globalCrashLogPath,
	readCrashLogTail,
} from "../../src/project/crash-log.js";
import * as hostModule from "../../src/rack/host.js";

/** `String.prototype.isWellFormed` is ES2024 and this repo's lib lacks it; judge lone surrogate pairs by the spec semantics. */
const wellFormed = (text: string): boolean => {
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = text.charCodeAt(i + 1);
			if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
			i += 1;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return false;
		}
	}
	return true;
};

/** `rackFor` / `child` / `buffer` are internals of RackPool/RackProcess that the cases observe, so they are exposed explicitly here. */
interface RackHandle {
	send(frame: unknown): Promise<unknown>;
	onCrash(handler: (reason: string, members: string[]) => void): void;
	reportCrashBeforeDeath(rackName: string): Promise<void>;
	child: ChildProcess | undefined;
	buffer: string;
	isUp: boolean;
	spawnedNames: string[];
}

it("crash-log：appendCrashLog 写入结构化崩溃记录、超限自动轮转并容错不抛", () => {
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
				detail:
					"SyntaxError [ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX]: parameter property\n    at retention.ts:80",
			},
			{ path: file, maxBytes: 400 },
		);
		expect(
			written === file && existsSync(file),
			"首次写入应自动建目录并落盘 crash.log",
		).toBeTruthy();
		const content = readFileSync(file, "utf8");
		expect(
			content.includes("[rack-exit]") &&
				content.includes("cwd: /tmp/demo-project") &&
				content.includes("rack: rack-1") &&
				content.includes("members: m_fix, w1") &&
				content.includes("exit: code=1 signal=null") &&
				content.includes("ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX"),
			`崩溃日志格式缺关键字段：\n${content}`,
		).toBeTruthy();

		// Trigger rotation (maxBytes=400: by the second write the file already exceeds 400, or write a large detail then one more line).
		appendCrashLog(
			{ source: "runtime", summary: "pad", detail: "X".repeat(500) },
			{ path: file, maxBytes: 400 },
		);
		appendCrashLog(
			{
				source: "rack-uncaught",
				summary: "after-rotate",
				error: new Error("boom"),
			},
			{ path: file, maxBytes: 400 },
		);
		expect(
			existsSync(`${file}.1`),
			"超出上限后应轮转出 crash.log.1",
		).toBeTruthy();
		expect(
			readFileSync(file, "utf8").includes("after-rotate") &&
				readFileSync(file, "utf8").includes("Error: boom"),
			"新文件应记录轮转后的崩溃与堆栈",
		).toBeTruthy();

		// R-14: rotation's stat/rename/append must hold one short lock throughout; when the other process holds it,
		// rotation must not overwrite the `.1` backup nor drop this log entry (it degrades to a direct append).
		writeFileSync(file, "OLD\n".repeat(600), "utf8");
		writeFileSync(`${file}.1`, "OLDER\n", "utf8");
		const held = new DatabaseSync(`${file}.lock`, { timeout: 0 });
		held.exec("BEGIN EXCLUSIVE");
		try {
			const busy = appendCrashLog(
				{ source: "lock-busy", summary: "busy-entry" },
				{ path: file, maxBytes: 400 },
			);
			expect(busy, "锁忙时仍应返回写入路径").toBe(file);
			expect(
				readFileSync(`${file}.1`, "utf8"),
				"锁忙时不得轮转覆盖 .1 历史备份",
			).toBe("OLDER\n");
			expect(
				readFileSync(file, "utf8").includes("busy-entry"),
				"锁忙退化路径不得丢弃本条日志",
			).toBeTruthy();
		} finally {
			held.close();
		}
		appendCrashLog(
			{ source: "after-lock", summary: "after-unlock" },
			{ path: file, maxBytes: 400 },
		);
		expect(
			readFileSync(`${file}.1`, "utf8").includes("busy-entry") &&
				readFileSync(file, "utf8").includes("after-unlock"),
			"释放锁后应恢复轮转并保留上一轮主文件内容",
		).toBeTruthy();

		// R-19: both cut points of detail's head+tail clipping can split a surrogate pair, and utf8 serialisation turns a lone surrogate into U+FFFD,
		// so the probe is "the replacement char is absent + the elision count/marker is unchanged".
		// The input puts a high half of 😀 at position 4095 and the low half of another 😀 at the tail's first char (total - tailLen).
		const clipFile = join(dir, "logs", "clip.log");
		const clipDetail = `${"x".repeat(4095)}😀${"y".repeat(3678)}😀${"z".repeat(12223)}`;
		appendCrashLog(
			{ source: "runtime", summary: "clip-detail", detail: clipDetail },
			{ path: clipFile, maxBytes: 2 * 1024 * 1024 },
		);
		const clipped = readFileSync(clipFile, "utf8");
		expect(
			wellFormed(clipped) &&
				!clipped.includes("\uFFFD") &&
				clipped.includes("... [3682 chars omitted] ..."),
			"head+tail 裁剪不得劈半个代理对，且省略计数与中间标记保持不变（默认 en）",
		).toBeTruthy();

		// Legacy-compat surface: with an explicit lang="zh" the elision marker keeps the old Chinese copy verbatim.
		const clipZhFile = join(dir, "logs", "clip-zh.log");
		appendCrashLog(
			{ source: "runtime", summary: "clip-detail-zh", detail: clipDetail, lang: "zh" },
			{ path: clipZhFile, maxBytes: 2 * 1024 * 1024 },
		);
		const clippedZh = readFileSync(clipZhFile, "utf8");
		expect(
			wellFormed(clippedZh) && !clippedZh.includes("\uFFFD") && clippedZh.includes("... [省略 3682 字符] ..."),
			"lang=zh 时省略标记应与迁移前中文逐字一致",
		).toBeTruthy();

		// R-20: when the lock path itself is unusable (a directory / leftover non-sqlite content) not a single log entry may be lost,
		// and nothing may throw into a second crash; the degradation is an unlocked append only, never bypassing the existing caps or .1 rotation.
		const dirLockFile = join(dir, "logs", "lock-dir.log");
		mkdirSync(`${dirLockFile}.lock`, { recursive: true });
		const dirLockWritten = appendCrashLog(
			{ source: "lock-dir", summary: "dir-lock-entry" },
			{ path: dirLockFile, maxBytes: 400 },
		);
		expect(
			dirLockWritten === dirLockFile &&
				readFileSync(dirLockFile, "utf8").includes("dir-lock-entry"),
			"锁路径是目录时应降级为无锁追加并照常落盘",
		).toBeTruthy();

		const garbageLockFile = join(dir, "logs", "lock-garbage.log");
		writeFileSync(`${garbageLockFile}.lock`, "not a sqlite database", "utf8");
		const garbageWritten = appendCrashLog(
			{ source: "lock-garbage", summary: "garbage-lock-entry" },
			{ path: garbageLockFile, maxBytes: 400 },
		);
		expect(
			garbageWritten === garbageLockFile &&
				readFileSync(garbageLockFile, "utf8").includes("garbage-lock-entry"),
			"锁文件残留非 sqlite 内容时应降级为无锁追加并照常落盘",
		).toBeTruthy();

		// R-20 closure: when the main file itself is a directory the append must throw (the budget defaults to 2 MiB so a dir's size
		// cannot trigger rotation); entering the callback = not written, so it must return undefined like the baseline and never let the host treat an unsaved entry as saved.
		const dirAsLog = join(dir, "logs", "is-dir.log");
		mkdirSync(dirAsLog, { recursive: true });
		expect(
			appendCrashLog(
				{ source: "dir-as-log", summary: "must-fail" },
				{ path: dirAsLog },
			),
			"主文件是目录时 appendCrashLog 必须返回 undefined，不得误报成功",
		).toBe(undefined);

		// An unwritable path (parent is a regular file) must silently return undefined and never throw into a second crash.
		const blocker = join(dir, "not-a-dir");
		writeFileSync(blocker, "file", "utf8");
		const silent = appendCrashLog(
			{ source: "test", summary: "should-not-throw" },
			{ path: join(blocker, "crash.log") },
		);
		expect(silent, "不可写路径应静默降级返回 undefined").toBe(undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("crash-log：extractErrorHeadline 精准抽取报错首行，/steward logs 支持查看与清空", async () => {
	const { runStewardCommand } = __load0;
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
	expect(
		headline?.startsWith("SyntaxError [ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX]:"),
		`应精准抽取 SyntaxError 首行，实际：${headline}`,
	).toBeTruthy();
	expect(extractErrorHeadline("   \n  "), "空 stderr 应返回 undefined").toBe(
		undefined,
	);
	// Cross-file regression: the leaderboard digest and the crash log's first line share report.ts's clipText, so a cut inside a surrogate pair must not leave half an emoji.
	const wideHeadline =
		extractErrorHeadline(`Error: ${"a".repeat(171)}😀tail`) ?? "";
	expect(
		wideHeadline.length <= 180 &&
			wellFormed(wideHeadline) &&
			wideHeadline.endsWith("…"),
		`崩溃首行按预算截断时不得劈半个 emoji，实际：${JSON.stringify(wideHeadline)}`,
	).toBeTruthy();

	// Point the crash log at a temp file through an env var to verify /steward logs viewing and /steward logs clear.
	const dir = mkdtempSync(join(tmpdir(), "steward-logs-cmd-"));
	const logPath = join(dir, "crash.log");
	const prevEnv = process.env.PI_STEWARD_CRASH_LOG;
	process.env.PI_STEWARD_CRASH_LOG = logPath;
	try {
		expect(globalCrashLogPath(), "PI_STEWARD_CRASH_LOG 应覆盖全局路径").toBe(
			logPath,
		);
		const notices: { text: string; level?: string }[] = [];
		const deps = {
			runtime: { paths: { projectRoot: dir } },
			ui: { enter() {}, attach() {}, exit() {}, refresh() {} },
			ctx: {
				cwd: dir,
				ui: {
					notify: (text: string, level?: string) =>
						notices.push({ text, level }),
					confirm: async () => true,
				},
			},
			resetAll: () => {},
			reviewPendingHire: async () => {},
		} as unknown as StewardCommandDeps;
		await runStewardCommand("logs", deps);
		expect(
			notices.at(-1)?.text.includes("No crash log yet") &&
				notices.at(-1)?.text.includes(logPath),
			`无日志时应提示路径：${notices.at(-1)?.text}`,
		).toBeTruthy();

		appendCrashLog({
			source: "rack-exit",
			summary: "demo crash",
			detail: sampleStderr,
		});
		expect(
			readCrashLogTail(20).text.includes("ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX"),
			"readCrashLogTail 应读出最新崩溃记录",
		).toBeTruthy();

		await runStewardCommand("logs 30", deps);
		expect(
			notices.at(-1)?.text.includes("demo crash") &&
				notices.at(-1)?.text.includes("ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX"),
			`/steward logs 应输出崩溃详情：${notices.at(-1)?.text}`,
		).toBeTruthy();

		await runStewardCommand("logs clear", deps);
		expect(
			!existsSync(logPath) && notices.at(-1)?.text.includes("Crash log cleared"),
			`/steward logs clear 应清空日志：${notices.at(-1)?.text}`,
		).toBeTruthy();
		expect(clearCrashLog(logPath), "重复清空应返回 undefined").toBe(undefined);
	} finally {
		if (prevEnv === undefined) delete process.env.PI_STEWARD_CRASH_LOG;
		else process.env.PI_STEWARD_CRASH_LOG = prevEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("crash-log：rack 子进程异常退出时捕获 stderr 落盘全局崩溃日志、清掉半行缓冲且不重复报死", async () => {
	const { RackPool, RackProcess } = hostModule;
	const dir = mkdtempSync(join(tmpdir(), "steward-rack-crashlog-"));
	const logPath = join(dir, "global-crash.log");
	const prevEnv = process.env.PI_STEWARD_CRASH_LOG;
	process.env.PI_STEWARD_CRASH_LOG = logPath;
	const pool = new RackPool({
		cwd: dir,
		rackSize: 2,
		sessionsDir: join(dir, "sessions"),
	});
	try {
		const crashes: { members: string[]; reason: string }[] = [];
		pool.onRackCrash((members, reason) => crashes.push({ members, reason }));
		pool.bindRole("w1", "worker", "prompt", { codename: "阿岩", up: "boss" });
		// Get the really spawned rack child (send hello to confirm it is ready).
		const rack = (
			pool as unknown as { rackFor(member: string): RackHandle }
		).rackFor("w1");
		await rack.send({ type: "hello" });
		const stderrLine =
			"SyntaxError [ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX]: simulated strip-only crash\n    at file:///tmp/fake.ts:1:1\n";
		rack.child!.stderr!.emit("data", stderrLine);
		// R-03: the previous generation was SIGKILLed mid-output, leaving a half JSON line without a trailing newline in the buffer.
		rack.child!.stdout!.emit("data", '{"type":"reply","id":"trunc');
		expect(rack.buffer.length, "半行帧应先留在 buffer 里").toBeGreaterThan(0);

		const exited = new Promise<{ reason: string; members: string[] }>(
			(resolve) => {
				rack.onCrash((reason, members) => resolve({ reason, members }));
			},
		);
		// Simulate an external crash exit (not going through pool.killRack's pre-announce path).
		rack.child!.kill("SIGKILL");
		const crash = await exited;
		expect(
			crash.reason.includes(
				"SyntaxError [ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX]",
			) && crash.reason.includes(logPath),
			`崩溃 reason 应包含抽取的错误首行与日志路径：${crash.reason}`,
		).toBeTruthy();
		expect(
			existsSync(logPath),
			"rack 异常退出后应自动写入全局崩溃日志",
		).toBeTruthy();
		expect(
			rack.buffer,
			`结算后必须清空上一代缓冲，否则新代首帧会与半行拼坏并被 JSON.parse 静默丢弃：${JSON.stringify(rack.buffer)}`,
		).toBe("");
		const logged = readFileSync(logPath, "utf8");
		expect(
			logged.includes("[rack-exit]") &&
				logged.includes("simulated strip-only crash") &&
				logged.includes(`cwd: ${dir}`),
			`全局崩溃日志应完整保留 stderr 与项目路径：\n${logged}`,
		).toBeTruthy();

		// R-04a: within one generation's lifetime, repeated "internal self-report of death" counts only the first time.
		const waitChildChange = async (
			prev: ChildProcess | undefined,
		): Promise<void> => {
			const deadline = Date.now() + 5_000;
			while (Date.now() < deadline) {
				if (rack.child && rack.child !== prev) return;
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			throw new Error("等待 rack 重拉超时");
		};
		const dedupeA: string[] = [];
		let stateDuringCrash:
			| { isUp: boolean; hasChild: boolean; spawnedCount: number }
			| undefined;
		rack.onCrash((reason) => {
			dedupeA.push(reason);
			if (!stateDuringCrash) {
				stateDuringCrash = {
					isUp: rack.isUp,
					hasChild: Boolean(rack.child),
					spawnedCount: rack.spawnedNames.length,
				};
			}
		});
		const dyingChild = rack.child!;
		const reaped = rack.reportCrashBeforeDeath("rack-dup");
		rack.reportCrashBeforeDeath("rack-dup");
		expect(
			dedupeA.length,
			`child 存活期重复报死只应报一次：${JSON.stringify(dedupeA)}`,
		).toBe(1);
		expect(
			stateDuringCrash &&
				stateDuringCrash.isUp === false &&
				stateDuringCrash.hasChild === false &&
				stateDuringCrash.spawnedCount === 0,
			`fireCrash 触发时旧垂死进程必须已被剥离（防同 rack 无辜成员往旧 stdin 写重跑 prompt）：${JSON.stringify(stateDuringCrash)}`,
		).toBeTruthy();
		await reaped;
		expect(
			dyingChild.exitCode !== null || dyingChild.signalCode !== null,
			"reportCrashBeforeDeath 返回的 Promise 应待 OS 回收进程后再 resolve",
		).toBeTruthy();
		const generationA = rack.child;
		await waitChildChange(generationA);
		// exit dispatched after that generation was killed: `announced` already covers it, so a second report must not be sent.
		expect(
			dedupeA.length,
			`exit 处理器不得为已报过的崩溃补报：${JSON.stringify(dedupeA)}`,
		).toBe(1);

		// R-04b: two consecutive killRack calls hitting the same generation still report a crash only once.
		const dedupeB: string[] = [];
		rack.onCrash((reason) => dedupeB.push(reason));
		const generationB = rack.child;
		pool.killRack("w1");
		pool.killRack("w1");
		expect(
			dedupeB.length,
			`连续两次 killRack 只应报一次崩溃：${JSON.stringify(dedupeB)}`,
		).toBe(1);
		await waitChildChange(generationB);
		expect(
			dedupeB.length,
			`同一代崩溃不得被 exit 处理器再报一次：${JSON.stringify(dedupeB)}`,
		).toBe(1);

		// R-04c: settle() already cleared child/announced (the process exited), so a later death report must not emit a crash notification.
		const settled = new RackProcess("rack-settled", dir);
		const settledCrashes: string[] = [];
		settled.onCrash((reason) => settledCrashes.push(reason));
		settled.reportCrashBeforeDeath("rack-settled");
		expect(
			settledCrashes.length,
			`进程已退出后再报死不该补发崩溃：${JSON.stringify(settledCrashes)}`,
		).toBe(0);
	} finally {
		pool.shutdown();
		if (prevEnv === undefined) delete process.env.PI_STEWARD_CRASH_LOG;
		else process.env.PI_STEWARD_CRASH_LOG = prevEnv;
		rmSync(dir, { recursive: true, force: true });
	}
});

it("crash-log：M13 —— summary/detail/error 里的凭据落盘前必须脱敏，栈与原因原样保留", () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-crashlog-m13-"));
	const file = join(dir, "crash.log");
	try {
		const bearer = "ghp_abcdefghij1234567890";
		const assigned = "AKIAFIXTUREEXAMPLE1234";
		const sessionToken = "abc123def456789";
		appendCrashLog(
			{
				source: "runtime",
				summary: `request failed: Authorization: Bearer ${bearer}`,
				detail: `api_key=${assigned}\n    at handler (/srv/app/handler.ts:42)`,
				error: new TypeError(
					`upstream rejected: session_token=${sessionToken}`,
				),
			},
			{ path: file },
		);
		const content = readFileSync(file, "utf8");
		for (const secret of [bearer, assigned, sessionToken]) {
			expect(
				!content.includes(secret),
				`崩溃日志不得出现未脱敏凭据 ${secret}：\n${content}`,
			).toBeTruthy();
		}
		expect(
			content.includes("[REDACTED]"),
			`凭据位置应留下脱敏标记而不是整段抹掉：\n${content}`,
		).toBeTruthy();
		// Keep the real reason and stack (M13 only masks credential values).
		expect(
			content.includes("TypeError") &&
				content.includes("at handler (/srv/app/handler.ts:42)") &&
				content.includes("request failed"),
			`错误原因与栈必须原样保留：\n${content}`,
		).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("crash-log/M13：extractErrorHeadline 出口也要脱敏——stderr 里的 Bearer 不得原样进 headline", () => {
	// headline is the upstream source of the "permanently persisted surface": host.ts builds the crash summary from it -> failAll(reason) -> the task failure body.
	const bearer = "ghp_abcdefghij1234567890";
	const stderr = [
		"node:internal warning: suppressed",
		`SyntaxError: bad manifest for Authorization: Bearer ${bearer}`,
		"    at parse (file:///app/parse.ts:12:9)",
	].join("\n");
	const headline = extractErrorHeadline(stderr) ?? "";
	expect(
		!headline.includes(bearer),
		`headline 不得带原文凭据：${headline}`,
	).toBeTruthy();
	expect(
		headline.includes("[REDACTED]"),
		`凭据位置应留脱敏标记而不是整段抹掉：${headline}`,
	).toBeTruthy();
	expect(
		headline.includes("SyntaxError") && headline.includes("bad manifest"),
		`真实错误原因必须原样保留：${headline}`,
	).toBeTruthy();
});
