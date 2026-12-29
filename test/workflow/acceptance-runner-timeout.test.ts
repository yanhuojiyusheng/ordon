import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ordonPaths } from "../../src/project/paths.js";
import { AcceptanceRunner } from "../../src/workflow/acceptance-runner.js";

const tmpDirs: string[] = [];

afterEach(() => {
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop()!;
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Ignore cleanup errors.
		}
	}
});

function escapedSleepCommand(pidFile: string): string {
	// Spawn a detached descendant holding inherited stdio and record its PID synchronously in the launcher before
	// exiting so `killRecordedProcess(pidFile)` never races against PID-file creation and leaks a 20s orphan.
	const childCode = "setTimeout(() => {}, 20_000);";
	const launcherCode = `const { spawn } = require("node:child_process"); const c = spawn(process.execPath, ["-e", ${JSON.stringify(childCode)}], { detached: true, stdio: "inherit" }); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); c.unref();`;
	return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(launcherCode)}`;
}

function killRecordedProcess(pidFile: string): void {
	try {
		const pid = Number(readFileSync(pidFile, "utf8").trim());
		if (Number.isInteger(pid) && pid > 0) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// Already exited.
			}
		}
	} catch {
		// PID file not written / already cleaned up.
	}
}

it("settles with timeout when an escaped child keeps stdio pipes open after process-group kill", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-accept-timeout-escape-"));
	tmpDirs.push(dir);
	const pidFile = join(dir, "escaped.pid");
	const command = `${escapedSleepCommand(pidFile)}; sleep 20`;
	const runner = new AcceptanceRunner();

	try {
		const startedAt = Date.now();
		const result = await runner.runChecks({
			paths: ordonPaths(dir),
			taskId: "t-timeout-escape",
			version: 1,
			owner: "boss",
			cwd: dir,
			checks: [command],
			timeoutMs: 500,
		});
		const elapsedMs = Date.now() - startedAt;

		expect(elapsedMs, "escaped descendant must not hold the check open").toBeLessThan(3000);
		expect(result.aborted).toBe(false);
		expect(result.ok).toBe(false);
		expect(result.results).toHaveLength(1);
		expect(result.results[0]?.ok).toBe(false);
		expect(result.results[0]?.exitCode).toBeNull();
		expect(result.results[0]?.errorSnippet).toBe("check timed out");
		expect(result.firstFailure?.errorSnippet).toBe("check timed out");
		expect(runner.isRunning("t-timeout-escape")).toBe(false);
	} finally {
		killRecordedProcess(pidFile);
	}
});

it("settles after exit when an escaped child keeps stdio pipes open without a timeout", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-accept-exit-escape-"));
	tmpDirs.push(dir);
	const pidFile = join(dir, "escaped.pid");
	const command = escapedSleepCommand(pidFile);
	const runner = new AcceptanceRunner();

	try {
		const startedAt = Date.now();
		const result = await runner.runChecks({
			paths: ordonPaths(dir),
			taskId: "t-exit-escape",
			version: 1,
			owner: "boss",
			cwd: dir,
			checks: [command],
			timeoutMs: 5000,
		});
		const elapsedMs = Date.now() - startedAt;

		expect(elapsedMs, "exit should settle via the close fallback without waiting 20s").toBeLessThan(2500);
		expect(result.aborted).toBe(false);
		expect(result.ok).toBe(true);
		expect(result.results).toHaveLength(1);
		expect(result.results[0]?.ok).toBe(true);
		expect(result.results[0]?.exitCode).toBe(0);
		expect(result.results[0]?.errorSnippet).toBeUndefined();
		expect(runner.isRunning("t-exit-escape")).toBe(false);
	} finally {
		killRecordedProcess(pidFile);
	}
});

it("settles as aborted when cancelled while an escaped child keeps stdio pipes open", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-accept-cancel-escape-"));
	tmpDirs.push(dir);
	const pidFile = join(dir, "escaped.pid");
	const command = `${escapedSleepCommand(pidFile)}; sleep 20`;
	const runner = new AcceptanceRunner();

	try {
		const startedAt = Date.now();
		const pending = runner.runChecks({
			paths: ordonPaths(dir),
			taskId: "t-cancel-escape",
			version: 1,
			owner: "boss",
			cwd: dir,
			checks: [command],
			timeoutMs: 5000,
		});
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(runner.cancel("t-cancel-escape")).toBe(true);
		const result = await pending;
		const elapsedMs = Date.now() - startedAt;

		expect(elapsedMs, "cancel must settle without waiting for the escaped child").toBeLessThan(2500);
		expect(result.aborted).toBe(true);
		expect(result.ok).toBe(false);
		expect(runner.isRunning("t-cancel-escape")).toBe(false);
	} finally {
		killRecordedProcess(pidFile);
	}
});

it("AcceptanceRunner injects node_modules/.bin PATH and pnpm_config_verify_deps_before_run=false for isolated worktrees", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ordon-accept-env-"));
	tmpDirs.push(dir);
	const wt = join(dir, ".pi", "ordon", "teams", "default", "worktrees", "wf-env-test");
	const binDir = join(wt, "node_modules", ".bin");
	mkdirSync(binDir, { recursive: true });
	const fakeBin = join(binDir, "ordon-local-gate-tool");
	writeFileSync(fakeBin, "#!/usr/bin/env bash\necho \"LOCAL_OK:$pnpm_config_verify_deps_before_run\"\n", "utf8");
	chmodSync(fakeBin, 0o755);

	const runner = new AcceptanceRunner();
	const res = await runner.runChecks({
		paths: ordonPaths(dir),
		taskId: "wf-env-test",
		version: 1,
		owner: "boss",
		cwd: wt,
		checks: ["ordon-local-gate-tool"],
		timeoutMs: 5000,
	});
	expect(res.ok, res.firstFailure?.errorSnippet).toBe(true);
	const logContent = readFileSync(join(dir, res.results[0]!.logPath!), "utf8");
	expect(logContent).toContain("LOCAL_OK:false");
});
