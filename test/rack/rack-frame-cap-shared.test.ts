import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import * as hostModule from "../../src/rack/host.ts";
import { RackPool } from "../../src/rack/host.ts";
import { MAX_PROTOCOL_FRAME_CHARS } from "../../src/rack/rack-protocol.ts";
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

it("rack frame cap: host re-exports the same single-frame limit the rack uses", () => {
	expect(hostModule.MAX_PROTOCOL_FRAME_CHARS).toBe(MAX_PROTOCOL_FRAME_CHARS);
});

it("rack frame cap: host rejects an over-cap outbound frame without writing it, leaving the rack and another member session alive", async () => {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), "steward-rack-cap-shared-")));
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const sessionsDir = join(dir, "sessions");
	// Two members share one rack process (rackSize 2), so a killed rack would take both sessions down.
	const pool = new RackPool({ cwd: dir, rackSize: 2, sessionsDir });
	pool.bindSession("w1", join(sessionsDir, "w1.jsonl"));
	pool.bindRole("w1", "worker", undefined, { codename: "Ari" });
	pool.bindSession("w2", join(sessionsDir, "w2.jsonl"));
	pool.bindRole("w2", "worker", undefined, { codename: "Bo" });
	let pid: number | undefined;
	try {
		const rack1 = await pool.ensureMember("w1");
		const rack2 = await pool.ensureMember("w2");
		expect(rack2, "both members must be hosted by the same rack process").toBe(rack1);
		pid = rackState(rack1).child?.pid;
		expect(typeof pid, "the rack child process must be up with a pid").toBe("number");

		const before = await rack1.send({ type: "status", name: "w1" }, 15_000);
		expect(before.busy, "the member starts idle").toBe(false);

		const rejected = await rack1
			.send(
				{
					type: "say",
					name: "w1",
					text: "x".repeat(MAX_PROTOCOL_FRAME_CHARS + 1_024),
				},
				20_000,
			)
			.then(
				() => null,
				(error: Error) => error,
			);
		expect(rejected, "the over-cap frame must be rejected explicitly").toBeInstanceOf(Error);
		expect(
			rejected?.message,
			`the rejection must name the shared cap: ${rejected?.message}`,
		).toContain(String(MAX_PROTOCOL_FRAME_CHARS));
		expect(
			rejected?.message,
			`the rejection must say the frame was not sent: ${rejected?.message}`,
		).toMatch(/not sent/);

		// The pipe must not have received the offending frame, so the same child process stays up and no crash is reported.
		expect(rack1.isUp, "the rack process must stay alive").toBe(true);
		expect(rackState(rack1).child?.pid, "the rack process must not be restarted").toBe(pid);
		expect(rackState(rack1).spawned.has("w1") && rackState(rack1).spawned.has("w2"), "both member sessions must stay spawned").toBe(true);

		// Another member session in the same rack still works normally.
		const other = await rack1.send({ type: "status", name: "w2" }, 15_000);
		expect(other.busy, "the other member session is unaffected").toBe(false);
		const receipt = await rack1.send({ type: "say", name: "w2", text: "[steward-receipt] still alive" }, 15_000);
		expect(receipt.appended, "the other member session still accepts RPCs").toBe(true);
		const status = await rack1.send({ type: "status", name: "w1" }, 15_000);
		expect(status.busy, "the original member session is still idle and usable").toBe(false);
	} finally {
		await pool.abort("w1").catch(() => undefined);
		await pool.abort("w2").catch(() => undefined);
		await pool.shutdownAndWait().catch(() => undefined);
		if (pid !== undefined) {
			const childPid = pid;
			expect(await until(() => !isProcessAlive(childPid), 5_000), `the rack child ${childPid} must not outlive the case`).toBe(true);
		}
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
});
