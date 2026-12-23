/**
 * M13 regression: the pause reason (user/model-supplied text) must be redacted before it is persisted to `pause.json`
 * and before it is injected into the `[STEWARD ACTIVE]` state block, including when an older build already wrote a
 * raw reason to disk.
 */

import { expect, it } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pauseStateFile } from "../../src/project/paths.ts";
import { redactCommandSecrets } from "../../src/workflow/report.ts";
import { StewardRuntime } from "../../src/workflow/runtime.ts";
import { buildTeam, freshGitProject, runtimeInternals, stubPool } from "./_ledger-fixture.ts";

const RAW_SECRET = "s3cr3t-pause-reason-value";

/** A runtime whose member turn stays "running" until `release()` is called, so the team has real work to pause. */
function makeBusyRuntime(dir: string, sessionId: string) {
	const runtime = runtimeInternals(new StewardRuntime({ cwd: dir, sessionId, deliverToBoss: () => {} }));
	stubPool(runtime);
	let release = () => {};
	const hold = new Promise<void>((resolve) => {
		release = resolve;
	});
	let startedRunTask = false;
	runtime.pool.abort = async () => {
		release();
	};
	runtime.pool.runTask = async (_target, _prompt, _timeoutMs, signal) => {
		startedRunTask = true;
		if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
		const onAbort = () => release();
		signal?.addEventListener("abort", onAbort, { once: true });
		await hold;
		signal?.removeEventListener("abort", onAbort);
		if (signal?.aborted) return { status: "failed", text: "", error: "aborted" };
		return { status: "done", text: "finished after the pause window" };
	};
	runtime.start();
	return { runtime, release: () => release(), started: () => startedRunTask };
}

async function busyTeam(dir: string, sessionId: string, prompt: string) {
	const entry = makeBusyRuntime(dir, sessionId);
	const runtime = entry.runtime;
	const task = await runtime.createTask("w1", prompt);
	for (let i = 0; i < 2_000 && !entry.started(); i += 1) await new Promise((r) => setImmediate(r));
	return { runtime, release: entry.release, taskId: task.taskId };
}

it("redacts a secret in the pause reason before persisting pause.json and injecting the state block", async () => {
	const fixture = freshGitProject("pause-reason-redaction");
	buildTeam(fixture);
	const busy = await busyTeam(fixture.dir, "sess-pause-redact", "long work to pause");
	const reason = `manual pause API_KEY=${RAW_SECRET}`;
	const paused = await busy.runtime.pauseWork(reason);
	expect(paused.ok, `precondition: pause succeeds: ${JSON.stringify(paused)}`).toBe(true);

	const expected = redactCommandSecrets(`manual pause API_KEY=${RAW_SECRET}`);
	expect(expected, "precondition: the helper recognizes the probe secret as credential-shaped").toContain("[REDACTED]");

	const fileText = readFileSync(pauseStateFile(fixture.paths), "utf8");
	expect(fileText, "pause.json must not persist the raw secret").not.toContain(RAW_SECRET);
	expect(JSON.parse(fileText).reason).toBe(expected);

	const block = busy.runtime.stewardState()?.state ?? "";
	expect(block, "the injected state block must carry the redacted reason").toContain(expected);
	expect(block, "the injected state block must not leak the raw secret").not.toContain(RAW_SECRET);
	expect(paused.message, "the pause summary must not echo the raw secret").not.toContain(RAW_SECRET);

	await busy.runtime.resumeWork();
	busy.release();
});

it("redacts a raw reason read from a legacy pause.json before injecting it, and keeps benign/empty reasons intact", async () => {
	const fixture = freshGitProject("pause-reason-legacy");
	buildTeam(fixture);
	const file = pauseStateFile(fixture.paths);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(
		file,
		JSON.stringify({
			version: 1,
			paused: true,
			reason: `legacy pause TOKEN=${RAW_SECRET}`,
			tasks: [],
			talkMembers: [],
			updatedAt: Date.now(),
		}),
		"utf8",
	);

	const runtime = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-pause-legacy", deliverToBoss: () => {} }));
	stubPool(runtime);
	runtime.start();
	expect(runtime.isPaused, "precondition: the legacy pause state is restored").toBe(true);
	const block = runtime.stewardState()?.state ?? "";
	expect(block, "a legacy raw reason must be redacted at injection").toContain(redactCommandSecrets(`legacy pause TOKEN=${RAW_SECRET}`));
	expect(block).not.toContain(RAW_SECRET);

	// A benign reason keeps its exact text; whitespace-only reasons still collapse to "no reason".
	const benign = runtimeInternals(new StewardRuntime({ cwd: fixture.dir, sessionId: "sess-pause-benign", deliverToBoss: () => {} }));
	stubPool(benign);
	benign.start();
	expect(benign.isPaused).toBe(true);
	writeFileSync(file, JSON.stringify({ version: 1, paused: true, reason: "  waiting for user input  ", tasks: [], talkMembers: [], updatedAt: Date.now() }), "utf8");
	benign.reload();
	const benignBlock = benign.stewardState()?.state ?? "";
	expect(benignBlock).toContain("reason: waiting for user input");
	expect(benignBlock).not.toContain("reason:  ");

	writeFileSync(file, JSON.stringify({ version: 1, paused: true, reason: "   ", tasks: [], talkMembers: [], updatedAt: Date.now() }), "utf8");
	benign.reload();
	const emptyBlock = benign.stewardState()?.state ?? "";
	expect(emptyBlock).toContain("Team work is paused");
	expect(emptyBlock).not.toContain("reason:");
});
