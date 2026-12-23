import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { RackProcess } from "../../src/rack/host.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { isProcessAlive } from "../helpers/process-tree.ts";
import { rackState } from "./_rack-internals.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate: () => boolean, timeoutMs: number, stepMs = 20): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await sleep(stepMs);
	}
	return predicate();
}

it("rack-host: late stdout bytes from a dead generation cannot pollute the respawned generation's first frame", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-rack-stale-stdout-")));
	const savedCrashLog = process.env.PI_STEWARD_CRASH_LOG;
	process.env.PI_STEWARD_CRASH_LOG = join(dir, "crash.log");
	const rack = new RackProcess("rack-stale-stdout", dir);
	let firstPid: number | undefined;
	let secondPid: number | undefined;
	try {
		const hello = await rack.send({ type: "hello" }, 20_000);
		expect(typeof hello.pid, `the first generation must start: ${JSON.stringify(hello)}`).toBe("number");
		const firstChild = rackState(rack).child as unknown as ChildProcess;
		firstPid = firstChild.pid;
		const oldStdout = firstChild.stdout;
		expect(oldStdout, "a real rack child must expose stdout").toBeTruthy();
		if (!oldStdout) throw new Error("the rack child has no stdout stream");

		// The first generation leaves an unterminated frame in the host buffer before dying.
		oldStdout.emit("data", '{"id":"stale","type":"reply","ok":true,"data":');
		expect(rackState(rack).buffer).toBe('{"id":"stale","type":"reply","ok":true,"data":');

		await rack.reportCrashBeforeDeath(rack.name);
		expect(rackState(rack).buffer, "reportCrashBeforeDeath must clear the old buffer").toBe("");
		expect(
			await until(() => {
				const child = rackState(rack).child;
				return child !== undefined && typeof child.pid === "number" && child.pid !== firstPid;
			}, 20_000),
			"the rack must respawn after reportCrashBeforeDeath",
		).toBe(true);
		const secondChild = rackState(rack).child as unknown as ChildProcess;
		secondPid = secondChild.pid;

		// A late data event from the dead generation's old pipe arrives after the new generation is already running.
		oldStdout.emit("data", '{"id":"late-stale","type":"reply"');
		expect(rackState(rack).buffer, "old-generation stdout bytes must not enter the new generation's buffer").toBe("");

		// The respawned generation is a fresh `node --experimental-strip-types rack.ts` cold start, exactly like the first hello above
		// (measured 1.5-2.0s idle and 4-5s+ with concurrent forks under load). Use the same 20s handshake budget as the first hello
		// and the other respawn cases (`_rack-routing-fixture.ts` RACK_HANDSHAKE_MS, `rack-protocol-bounds.test.ts`), so a loaded host cannot fake a hang.
		const next = await rack.send({ type: "hello" }, 20_000);
		expect(typeof next.pid, `the new generation must answer hello: ${JSON.stringify(next)}`).toBe("number");
		expect(next.pid, "hello must come from the new generation").toBe(secondPid);
		expect(next.pid).not.toBe(firstPid);
	} finally {
		await rack.shutdown().catch(() => undefined);
		for (const pid of [firstPid, secondPid]) {
			if (typeof pid === "number") {
				expect(await until(() => !isProcessAlive(pid), 5_000), `the rack child ${pid} must not outlive the case`).toBe(true);
			}
		}
		if (savedCrashLog === undefined) delete process.env.PI_STEWARD_CRASH_LOG;
		else process.env.PI_STEWARD_CRASH_LOG = savedCrashLog;
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});
