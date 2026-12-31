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
import type { OrdonCommandDeps } from "../../src/extension/ordon.js";
import * as __load0 from "../../src/extension/ordon.js";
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

it("crash-log: appendCrashLog writes structured crash records, rotates when over the limit, and fails gracefully without throwing", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-crashlog-"));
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
			"the first write should create the directory automatically and persist crash.log",
		).toBeTruthy();
		const content = readFileSync(file, "utf8");
		expect(
			content.includes("[rack-exit]") &&
				content.includes("cwd: /tmp/demo-project") &&
				content.includes("rack: rack-1") &&
				content.includes("members: m_fix, w1") &&
				content.includes("exit: code=1 signal=null") &&
				content.includes("ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX"),
			`crash log format is missing key fields:\n${content}`,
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
			"should rotate out crash.log.1 after exceeding the limit",
		).toBeTruthy();
		expect(
			readFileSync(file, "utf8").includes("after-rotate") &&
				readFileSync(file, "utf8").includes("Error: boom"),
			"the new file should record the post-rotation crash and stack",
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
			expect(busy, "should still return the written path when the lock is busy").toBe(file);
			expect(
				readFileSync(`${file}.1`, "utf8"),
				"must not rotate over the .1 historical backup while the lock is busy",
			).toBe("OLDER\n");
			expect(
				readFileSync(file, "utf8").includes("busy-entry"),
				"the lock-busy degradation path must not drop this log entry",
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
			"should resume rotation after the lock is released and keep the previous main file contents",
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
			"head+tail clipping must not split a surrogate pair, and the elision count and middle marker stay unchanged (en by default)",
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
			"with lang=zh the elision marker must match the pre-migration Chinese copy verbatim",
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
			"should degrade to an unlocked append and persist normally when the lock path is a directory",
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
			"should degrade to an unlocked append and persist normally when the lock file holds non-sqlite content",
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
			"appendCrashLog must return undefined when the main file is a directory, never reporting false success",
		).toBe(undefined);

		// An unwritable path (parent is a regular file) must silently return undefined and never throw into a second crash.
		const blocker = join(dir, "not-a-dir");
		writeFileSync(blocker, "file", "utf8");
		const silent = appendCrashLog(
			{ source: "test", summary: "should-not-throw" },
			{ path: join(blocker, "crash.log") },
		);
		expect(silent, "an unwritable path should silently degrade and return undefined").toBe(undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
});

it("crash-log: extractErrorHeadline accurately extracts the first error line, and /ordon logs supports viewing and clearing", async () => {
	const { runOrdonCommand } = __load0;
	const sampleStderr = [
		"file:///home/user/ordon/src/extension/retention.ts:80",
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
		`should accurately extract the SyntaxError first line, actual: ${headline}`,
	).toBeTruthy();
	expect(extractErrorHeadline("   \n  "), "empty stderr should return undefined").toBe(
		undefined,
	);
	// Cross-file regression: the leaderboard digest and the crash log's first line share report.ts's clipText, so a cut inside a surrogate pair must not leave half an emoji.
	const wideHeadline =
		extractErrorHeadline(`Error: ${"a".repeat(171)}😀tail`) ?? "";
	expect(
		wideHeadline.length <= 180 &&
			wellFormed(wideHeadline) &&
			wideHeadline.endsWith("…"),
		`the crash first line must not split an emoji when truncated to budget, actual: ${JSON.stringify(wideHeadline)}`,
	).toBeTruthy();

	// Point the crash log at a temp file through an env var to verify /ordon logs viewing and /ordon logs clear.
	const dir = mkdtempSync(join(tmpdir(), "ordon-logs-cmd-"));
	const logPath = join(dir, "crash.log");
	const prevEnv = process.env.PI_ORDON_CRASH_LOG;
	process.env.PI_ORDON_CRASH_LOG = logPath;
	try {
		expect(globalCrashLogPath(), "PI_ORDON_CRASH_LOG should override the global path").toBe(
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
		} as unknown as OrdonCommandDeps;
		await runOrdonCommand("logs", deps);
		expect(
			notices.at(-1)?.text.includes("No crash log yet") &&
				notices.at(-1)?.text.includes(logPath),
			`should mention the path when there is no log: ${notices.at(-1)?.text}`,
		).toBeTruthy();

		appendCrashLog({
			source: "rack-exit",
			summary: "demo crash",
			detail: sampleStderr,
		});
		expect(
			readCrashLogTail(20).text.includes("ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX"),
			"readCrashLogTail should read the latest crash record",
		).toBeTruthy();

		await runOrdonCommand("logs 30", deps);
		expect(
			notices.at(-1)?.text.includes("demo crash") &&
				notices.at(-1)?.text.includes("ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX"),
			`/ordon logs should print crash details: ${notices.at(-1)?.text}`,
		).toBeTruthy();

		await runOrdonCommand("logs clear", deps);
		expect(
			!existsSync(logPath) && notices.at(-1)?.text.includes("Crash log cleared"),
			`/ordon logs clear should empty the log: ${notices.at(-1)?.text}`,
		).toBeTruthy();
		expect(clearCrashLog(logPath), "clearing again should return undefined").toBe(undefined);
	} finally {
		if (prevEnv === undefined) delete process.env.PI_ORDON_CRASH_LOG;
		else process.env.PI_ORDON_CRASH_LOG = prevEnv;
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
});

it("crash-log: captures stderr into the global crash log when a rack child exits abnormally, clears the half-line buffer, and does not report death twice", async () => {
	const { RackPool, RackProcess } = hostModule;
	const dir = mkdtempSync(join(tmpdir(), "ordon-rack-crashlog-"));
	const logPath = join(dir, "global-crash.log");
	const prevEnv = process.env.PI_ORDON_CRASH_LOG;
	process.env.PI_ORDON_CRASH_LOG = logPath;
	const pool = new RackPool({
		cwd: dir,
		rackSize: 2,
		sessionsDir: join(dir, "sessions"),
	});
	try {
		const crashes: { members: string[]; reason: string }[] = [];
		pool.onRackCrash((members, reason) => crashes.push({ members, reason }));
		pool.bindRole("w1", "worker", "prompt", { codename: "Sam", up: "boss" });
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
		expect(rack.buffer.length, "the half-line frame should first remain in the buffer").toBeGreaterThan(0);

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
			`crash reason should include the extracted first error line and log path: ${crash.reason}`,
		).toBeTruthy();
		expect(
			existsSync(logPath),
			"should automatically write the global crash log after an abnormal rack exit",
		).toBeTruthy();
		expect(
			rack.buffer,
			`the previous generation buffer must be cleared after settling, otherwise the new generation's first frame gets spliced with the half-line and silently dropped by JSON.parse: ${JSON.stringify(rack.buffer)}`,
		).toBe("");
		const logged = readFileSync(logPath, "utf8");
		expect(
			logged.includes("[rack-exit]") &&
				logged.includes("simulated strip-only crash") &&
				logged.includes(`cwd: ${dir}`),
			`the global crash log should fully preserve stderr and the project path:\n${logged}`,
		).toBeTruthy();

		// R-04a: within one generation's lifetime, repeated "internal self-report of death" counts only the first time.
		const waitChildChange = async (
			prev: ChildProcess | undefined,
		): Promise<ChildProcess> => {
			const deadline = Date.now() + 20_000;
			while (Date.now() < deadline) {
				if (rack.child && rack.child !== prev) return rack.child;
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			throw new Error("timed out waiting for the rack to respawn");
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
			`repeated death reports during the child's lifetime should report only once: ${JSON.stringify(dedupeA)}`,
		).toBe(1);
		expect(
			stateDuringCrash &&
				stateDuringCrash.isUp === false &&
				stateDuringCrash.hasChild === false &&
				stateDuringCrash.spawnedCount === 0,
			`the old dying process must already be detached when fireCrash triggers (so innocent members of the same rack do not write a re-run prompt to the old stdin): ${JSON.stringify(stateDuringCrash)}`,
		).toBeTruthy();
		await reaped;
		expect(
			dyingChild.exitCode !== null || dyingChild.signalCode !== null,
			"the Promise returned by reportCrashBeforeDeath should resolve after the OS reaps the process",
		).toBeTruthy();
		// `reportCrashBeforeDeath` schedules the respawn on `exited`, so by the time `await reaped` resumes, `rack.child` may already be
		// the next generation; wait precisely for `dyingChild`'s successor instead of capturing the new child and waiting for yet another respawn.
		const generationA = await waitChildChange(dyingChild);
		expect(generationA !== dyingChild, "the respawned generation must replace the dying child").toBeTruthy();
		// exit dispatched after that generation was killed: `announced` already covers it, so a second report must not be sent.
		expect(
			dedupeA.length,
			`the exit handler must not re-report an already reported crash: ${JSON.stringify(dedupeA)}`,
		).toBe(1);

		// R-04b: two consecutive killRack calls hitting the same generation still report a crash only once.
		const dedupeB: string[] = [];
		rack.onCrash((reason) => dedupeB.push(reason));
		const generationB = rack.child;
		pool.killRack("w1");
		pool.killRack("w1");
		expect(
			dedupeB.length,
			`two consecutive killRack calls should report a crash only once: ${JSON.stringify(dedupeB)}`,
		).toBe(1);
		await waitChildChange(generationB);
		expect(
			dedupeB.length,
			`a same-generation crash must not be reported again by the exit handler: ${JSON.stringify(dedupeB)}`,
		).toBe(1);

		// R-04c: settle() already cleared child/announced (the process exited), so a later death report must not emit a crash notification.
		const settled = new RackProcess("rack-settled", dir);
		const settledCrashes: string[] = [];
		settled.onCrash((reason) => settledCrashes.push(reason));
		settled.reportCrashBeforeDeath("rack-settled");
		expect(
			settledCrashes.length,
			`a death report after the process already exited must not emit a crash: ${JSON.stringify(settledCrashes)}`,
		).toBe(0);
	} finally {
		pool.shutdown();
		if (prevEnv === undefined) delete process.env.PI_ORDON_CRASH_LOG;
		else process.env.PI_ORDON_CRASH_LOG = prevEnv;
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
});

it("crash-log: M13 - credentials in summary/detail/error must be redacted before persisting, while stack and reason stay intact", () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-crashlog-m13-"));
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
				`the crash log must not contain unredacted credentials ${secret}:\n${content}`,
			).toBeTruthy();
		}
		expect(
			content.includes("[REDACTED]"),
			`the credential position should leave a redaction marker instead of wiping the whole span:\n${content}`,
		).toBeTruthy();
		// Keep the real reason and stack (M13 only masks credential values).
		expect(
			content.includes("TypeError") &&
				content.includes("at handler (/srv/app/handler.ts:42)") &&
				content.includes("request failed"),
			`the error reason and stack must be preserved verbatim:\n${content}`,
		).toBeTruthy();
	} finally {
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
});

it("crash-log/M13: extractErrorHeadline must also redact on output - a Bearer token in stderr must not enter the headline verbatim", () => {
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
		`the headline must not carry raw credentials: ${headline}`,
	).toBeTruthy();
	expect(
		headline.includes("[REDACTED]"),
		`the credential position should leave a redaction marker instead of wiping the whole span: ${headline}`,
	).toBeTruthy();
	expect(
		headline.includes("SyntaxError") && headline.includes("bad manifest"),
		`the real error reason must be preserved verbatim: ${headline}`,
	).toBeTruthy();
});
