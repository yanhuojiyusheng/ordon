import { expect, it } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RackPool } from "../../src/rack/host.ts";
import { trackTempDir } from "../helpers/fixture.ts";
import { poolState } from "./_rack-internals.ts";
import { sseReply, startStubModel } from "../workflow/_worktree-fixture.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait until `predicate()` is true, at most `timeoutMs`. */
async function until(predicate: () => boolean, timeoutMs: number, stepMs = 20): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await sleep(stepMs);
	}
	return predicate();
}

interface StubRequest {
	model?: string;
	texts: string[];
}

/** Read the model id and the plain text of every message in an OpenAI-compatible stub request. */
async function readStubRequest(request: IncomingMessage): Promise<StubRequest> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(chunk as Buffer);
	const parsed = JSON.parse(Buffer.concat(chunks).toString()) as {
		model?: unknown;
		messages?: Array<{ content?: unknown }>;
	};
	const texts = (parsed.messages ?? []).map((message) => {
		const content = message.content;
		if (typeof content === "string") return content;
		if (!Array.isArray(content)) return "";
		return content
			.map((part) => (typeof part === "object" && part !== null && "text" in part ? String((part as { text?: unknown }).text ?? "") : ""))
			.join("\n");
	});
	return { ...(typeof parsed.model === "string" ? { model: parsed.model } : {}), texts };
}

/** Shared real-rack fixture: isolated agent dir with two stub models, optional first-request gate and custom response script. */
async function bootGatedPool(
	tag: string,
	options?: {
		memberCompaction?: { bili?: boolean; triggerRatio?: number };
		role?: string;
		gate?: boolean;
		waitTimeoutMs?: number;
		memberRpc?: boolean;
		respond?: (request: StubRequest, index: number, response: ServerResponse) => Promise<void> | void;
	},
) {
	const dir = trackTempDir(mkdtempSync(join(tmpdir(), `steward-${tag}-`)));
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir, { recursive: true });
	if (options?.waitTimeoutMs !== undefined) {
		writeFileSync(join(dir, "config.json"), JSON.stringify({ waitTimeoutMs: options.waitTimeoutMs }));
	}
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const requests: StubRequest[] = [];
	let releaseFirst: (() => void) | undefined;
	let gateArmed = options?.gate !== false;
	const stub = await startStubModel(async (request, response) => {
		const parsed = await readStubRequest(request);
		requests.push(parsed);
		if (gateArmed && requests.length === 1) {
			await new Promise<void>((resolve) => {
				releaseFirst = resolve;
			});
		}
		if (options?.respond) {
			await options.respond(parsed, requests.length - 1, response);
			return;
		}
		sseReply(response, `busy-rebind-${requests.length}`, { content: `reply-${requests.length}` }, "stop");
	});
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				stub: {
					baseUrl: stub.baseUrl,
					api: "openai-completions",
					apiKey: "test",
					models: [
						{ id: "m1", reasoning: true },
						{ id: "m2", reasoning: true },
					],
				},
			},
		}),
	);
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const pool = new RackPool({
		cwd: dir,
		rackSize: 2,
		sessionsDir: join(dir, "sessions"),
		...(options?.memberCompaction ? { memberCompaction: options.memberCompaction } : {}),
	});
	pool.bindSession("w1", join(dir, "sessions", "w1.jsonl"));
	pool.bindRole("w1", options?.role ?? "worker", undefined, { codename: "Ari", model: "stub/m1", thinkingLevel: "low" });
	if (options?.memberRpc) {
		pool.onMemberRpc(async (_session, request) => ({ ok: true, text: `${request.kind} accepted` }));
	}
	const release = (): void => {
		gateArmed = false;
		const resolve = releaseFirst;
		releaseFirst = undefined;
		resolve?.();
	};
	const close = async (): Promise<void> => {
		release();
		await pool.abort("w1").catch(() => undefined);
		await pool.shutdownAndWait().catch(() => undefined);
		await stub.close().catch(() => undefined);
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	};
	return { dir, pool, requests, release, close };
}

it("busy rebind: delivering to a member mid-turn keeps the pending rebind deferred, delivers the message, and applies the new binding only after idle", async () => {
	const { pool, requests, release, close } = await bootGatedPool("busy-rebind");
	const longTask = pool.runTask("w1", "long-turn-1", 30_000);
	void longTask.catch(() => undefined);
	try {
		expect(await until(() => requests.length === 1, 15_000), "the first turn must reach the stub and stay busy").toBe(true);
		const rack = await pool.ensureMember("w1");

		// Pending rebind while the member is mid-turn (model + thinking change).
		pool.bindRole("w1", "worker", undefined, { codename: "Ari", model: "stub/m2", thinkingLevel: "high" });

		const inserting = pool.insert("w1", "mid-turn-message", undefined, "followUp");
		void inserting.catch(() => undefined);
		const delivered = await Promise.race([
			inserting.then(() => true, () => false),
			sleep(4_000).then(() => false),
		]);
		expect(delivered, "inserting while busy must not block on the 15s rebind timeout").toBe(true);

		const during = await rack.send({ type: "status", name: "w1" }, 10_000);
		expect(during.busy, "the member is still executing the first turn").toBe(true);
		expect(String(during.model ?? "").includes("m1"), `the busy session must keep the old binding until idle: ${JSON.stringify(during)}`).toBe(true);

		release();
		const outcome = await longTask;
		expect(outcome.status, `the long turn must complete normally: ${JSON.stringify(outcome)}`).toBe("done");
		expect(await until(() => requests.length >= 2, 15_000), "the queued mid-turn message must run in the next round").toBe(true);
		expect(
			requests.some((request) => request.texts.some((text) => text.includes("mid-turn-message"))),
			"the message inserted while busy must be delivered, not dropped",
		).toBe(true);

		// The deferred rebind is flushed automatically on the idle/settled event, without another delivery calling ensureMember.
		let reflected: Record<string, unknown> | undefined;
		for (let i = 0; i < 150 && reflected === undefined; i += 1) {
			try {
				const status = await rack.send({ type: "status", name: "w1" }, 10_000);
				if (String(status.model ?? "").includes("m2") && status.thinkingLevel === "high") reflected = status;
				else await sleep(50);
			} catch {
				await sleep(50);
			}
		}
		expect(
			reflected !== undefined,
			`the deferred rebind must take effect after the member becomes idle: ${JSON.stringify(reflected)}`,
		).toBe(true);
	} finally {
		await close();
	}
});

it("busy bili migration: toggling memberCompaction.bili while a member is mid-turn defers the lane migration instead of aborting the turn", async () => {
	const { pool, requests, release, close } = await bootGatedPool("busy-bili-migration", {
		memberCompaction: { bili: true, triggerRatio: 0.7 },
	});
	const longTask = pool.runTask("w1", "long-turn-1", 30_000);
	void longTask.catch(() => undefined);
	try {
		expect(await until(() => requests.length === 1, 15_000), "the first turn must reach the stub and stay busy").toBe(true);
		const oldRackName = pool.rackOf("w1");
		const oldRack = oldRackName ? poolState(pool).racks.get(oldRackName) : undefined;
		expect(oldRack?.allowBili, "the worker starts in the bili-enabled lane").toBe(true);

		pool.updateRuntimeSettings({ memberCompaction: { bili: false, triggerRatio: 0.7 } });

		const inserting = pool.insert("w1", "mid-turn-message", undefined, "followUp");
		void inserting.catch(() => undefined);
		const delivered = await Promise.race([
			inserting.then(() => true, () => false),
			sleep(4_000).then(() => false),
		]);
		expect(delivered, "the delivery must land without disposing the busy session").toBe(true);
		expect(pool.rackOf("w1"), "the lane migration must be deferred while the member is busy").toBe(oldRackName);
		const during = await oldRack!.send({ type: "status", name: "w1" }, 10_000);
		expect(during.busy, "the in-flight turn must still be running after the delivery").toBe(true);

		release();
		const outcome = await longTask;
		expect(outcome.status, `toggling bili while busy must not abort the turn: ${JSON.stringify(outcome)}`).toBe("done");
		expect(await until(() => requests.length >= 2, 15_000), "the queued mid-turn message must also run").toBe(true);
		expect(
			requests.some((request) => request.texts.some((text) => text.includes("mid-turn-message"))),
			"the delivered message must reach the model",
		).toBe(true);

		// Once idle, the deferred reconcile migrates the member into the allowBili=false OS process.
		expect(
			await until(() => pool.rackOf("w1") !== oldRackName, 20_000),
			`after idle the member must migrate to the matching lane (still in ${pool.rackOf("w1")})`,
		).toBe(true);
		const migrated = poolState(pool).racks.get(pool.rackOf("w1") ?? "");
		expect(migrated?.allowBili, "the migrated member must live in an allowBili=false rack").toBe(false);

		// The migrated session stays usable and keeps its history.
		const next = await pool.runTask("w1", "after-migration", 30_000);
		expect(next.status, `the next task must run in the migrated rack: ${JSON.stringify(next)}`).toBe("done");
	} finally {
		await close();
	}
});

it("waiting rebind: a non-lane binding change applies on the wake delivery so the next turn uses the new model while the inflight task survives", async () => {
	const { pool, requests, close } = await bootGatedPool("waiting-rebind", {
		role: "manager",
		waitTimeoutMs: 5_000,
		gate: false,
		memberRpc: true,
		respond: (_request, index, response) => {
			if (index === 0) {
				sseReply(
					response,
					"waiting-rebind-0",
					{
						tool_calls: [
							{
								index: 0,
								id: "waiting-rebind-talk",
								type: "function",
								function: { name: "talk", arguments: JSON.stringify({ target: "boss", text: "status?" }) },
							},
						],
					},
					"tool_calls",
				);
				return;
			}
			if (index === 1) {
				sseReply(
					response,
					"waiting-rebind-1",
					{
						tool_calls: [
							{
								index: 0,
								id: "waiting-rebind-wait",
								type: "function",
								function: { name: "wait", arguments: JSON.stringify({}) },
							},
						],
					},
					"tool_calls",
				);
				return;
			}
			sseReply(response, `waiting-rebind-${index}`, { content: "woke-up-reply" }, "stop");
		},
	});
	try {
		let markWaiting: (() => void) | undefined;
		const waiting = new Promise<void>((resolve) => {
			markWaiting = resolve;
		});
		pool.onMemberEvent((member, event) => {
			if (member === "w1" && event.kind === "waiting") markWaiting?.();
		});
		const task = pool.runTask("w1", "wait-task", 30_000);
		void task.catch(() => undefined);
		expect(await until(() => requests.length >= 2, 15_000), "the manager must issue talk and then wait").toBe(true);
		expect(
			await Promise.race([waiting.then(() => true), sleep(10_000).then(() => false)]),
			"the manager must enter the waiting state",
		).toBe(true);

		pool.bindRole("w1", "manager", undefined, { codename: "Ari", model: "stub/m2", thinkingLevel: "high" });
		const inserting = pool.insert("w1", "WAKE-UP", undefined, "followUp");
		void inserting.catch(() => undefined);
		const delivered = await Promise.race([
			inserting.then(() => true, () => false),
			sleep(4_000).then(() => false),
		]);
		expect(delivered, "the wake delivery must apply the pending rebind while the member waits").toBe(true);

		const outcome = await task;
		expect(
			outcome.status,
			`the waiting inflight task must survive the in-place rebind: ${JSON.stringify(outcome)}`,
		).not.toBe("failed");
		const wakeRequest = requests.find((request) => request.texts.some((text) => text.includes("WAKE-UP")));
		expect(
			String(wakeRequest?.model ?? "").includes("m2"),
			`the next waking turn must use the new model after the waiting rebind: ${JSON.stringify(requests)}`,
		).toBe(true);
	} finally {
		await close();
	}
});

it("busy bili migration: the wait_timeout window with an inflight task defers lane migration instead of aborting the task", async () => {
	const { pool, requests, close } = await bootGatedPool("busy-wait-timeout-migration", {
		memberCompaction: { bili: true, triggerRatio: 0.7 },
		role: "manager",
		waitTimeoutMs: 1_000,
		gate: false,
		memberRpc: true,
		respond: (request, index, response) => {
			if (index === 0) {
				sseReply(
					response,
					"wait-timeout-0",
					{
						tool_calls: [
							{
								index: 0,
								id: "wait-timeout-talk",
								type: "function",
								function: { name: "talk", arguments: JSON.stringify({ target: "boss", text: "status?" }) },
							},
						],
					},
					"tool_calls",
				);
				return;
			}
			if (index === 1) {
				sseReply(
					response,
					"wait-timeout-1",
					{
						tool_calls: [
							{
								index: 0,
								id: "wait-timeout-wait",
								type: "function",
								function: { name: "wait", arguments: JSON.stringify({}) },
							},
						],
					},
					"tool_calls",
				);
				return;
			}
			void request;
			sseReply(response, `wait-timeout-${index}`, { content: "woke-up-reply" }, "stop");
		},
	});
	try {
		let markWaiting: (() => void) | undefined;
		let markTimeout: (() => void) | undefined;
		const waiting = new Promise<void>((resolve) => {
			markWaiting = resolve;
		});
		const timedOut = new Promise<void>((resolve) => {
			markTimeout = resolve;
		});
		pool.onMemberEvent((member, event) => {
			if (member !== "w1") return;
			if (event.kind === "waiting") markWaiting?.();
			if (event.kind === "wait_timeout") markTimeout?.();
		});

		const task = pool.runTask("w1", "wait-task", 30_000);
		void task.catch(() => undefined);
		expect(await until(() => requests.length >= 2, 15_000), "the manager must issue talk and then wait").toBe(true);
		expect(
			await Promise.race([waiting.then(() => true), sleep(10_000).then(() => false)]),
			"the manager must enter the waiting state (prompt id remains inflight)",
		).toBe(true);

		pool.updateRuntimeSettings({ memberCompaction: { bili: false, triggerRatio: 0.7 } });
		expect(
			await Promise.race([timedOut.then(() => true), sleep(10_000).then(() => false)]),
			"the configured waitTimeoutMs must fire a wait_timeout event",
		).toBe(true);

		const oldRackName = pool.rackOf("w1");
		const oldRack = oldRackName ? poolState(pool).racks.get(oldRackName) : undefined;
		const status = await oldRack!.send({ type: "status", name: "w1" }, 10_000);
		expect(
			Boolean(status.busy === false && status.waiting === false),
			`the wait_timeout window reports busy=false/waiting=false while the task is still inflight: ${JSON.stringify(status)}`,
		).toBe(true);
		expect(status.inflight, `the prompt id must still be inflight in that window: ${JSON.stringify(status)}`).toBeGreaterThan(0);
		expect(status.canMigrate, "the rack must report the window as unsafe for lane migration").toBe(false);

		const inserting = pool.insert("w1", "WAKE-UP", undefined, "followUp");
		void inserting.catch(() => undefined);
		const delivered = await Promise.race([
			inserting.then(() => true, () => false),
			sleep(4_000).then(() => false),
		]);
		expect(delivered, "the wake-up delivery must land immediately in the wait_timeout window").toBe(true);
		expect(pool.rackOf("w1"), "lane migration must stay deferred while the inflight task exists").toBe(oldRackName);

		const outcome = await task;
		expect(
			outcome.status,
			`the inflight task must not be aborted by a wait_timeout migration: ${JSON.stringify(outcome)}`,
		).not.toBe("failed");
		expect(outcome.error ?? "", "the inflight task must not fail with task stopped").not.toContain("task stopped");
		expect(
			requests.some((request) => request.texts.some((text) => text.includes("WAKE-UP"))),
			"the wake-up message must be delivered to the member",
		).toBe(true);

		expect(
			await until(() => pool.rackOf("w1") !== oldRackName, 20_000),
			"after the inflight task settles, the deferred lane migration must apply",
		).toBe(true);
		const migrated = poolState(pool).racks.get(pool.rackOf("w1") ?? "");
		expect(migrated?.allowBili, "the migrated member must live in an allowBili=false rack").toBe(false);
	} finally {
		await close();
	}
});
