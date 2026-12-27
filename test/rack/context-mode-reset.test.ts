import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { RackPool } from "../../src/rack/host.ts";
import { trackTempDir } from "../helpers/fixture.ts";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
		await sleep(20);
	}
}

function seedSession(sessionPath: string, workdir: string, bigText: string): void {
	mkdirSync(join(sessionPath, ".."), { recursive: true });
	const entries: Array<Record<string, unknown>> = [
		{
			type: "session",
			version: 3,
			id: "ctx-reset-session",
			timestamp: "2026-12-16T00:00:00.000Z",
			cwd: workdir,
		},
		{
			type: "model_change",
			id: "mc1",
			parentId: null,
			timestamp: "2026-12-16T00:00:01.000Z",
			provider: "stub",
			modelId: "probe",
		},
		{
			type: "message",
			id: "u1",
			parentId: "mc1",
			timestamp: "2026-12-16T00:00:02.000Z",
			message: {
				role: "user",
				content: [{ type: "text", text: "[from boss]\nNew task t-old-1 (details in the latest [TASKS] state block below)" }],
				timestamp: 1,
			},
		},
		{
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: "2026-12-16T00:00:03.000Z",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "src/workflow/big.ts" } }],
				api: "openai-completions",
				provider: "stub",
				model: "probe",
				usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 },
				stopReason: "toolUse",
				timestamp: 2,
			},
		},
		{
			type: "message",
			id: "tr1",
			parentId: "a1",
			timestamp: "2026-12-16T00:00:04.000Z",
			message: {
				role: "toolResult",
				toolCallId: "tc1",
				toolName: "read",
				content: [{ type: "text", text: bigText }],
				isError: false,
				timestamp: 3,
			},
		},
		{
			type: "message",
			id: "a2",
			parentId: "tr1",
			timestamp: "2026-12-16T00:00:05.000Z",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "OLD-TASK-CONCLUSION: verified big module behavior and invariants." }],
				api: "openai-completions",
				provider: "stub",
				model: "probe",
				usage: { input: 200, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 230 },
				stopReason: "stop",
				timestamp: 4,
			},
		},
	];
	writeFileSync(sessionPath, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => (typeof part === "object" && part && "text" in part ? String((part as { text?: unknown }).text ?? "") : "")).join("\n");
}

it("live distilled reset with model compaction parks deliveries until the new root branch is final", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-ctx-reset-"));
	trackTempDir(dir);
	const agentDir = join(dir, "agent");
	const workdir = join(dir, "wt");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(workdir, { recursive: true });
	const sessionPath = join(dir, "sessions", "w1.jsonl");
	const bigText = Array.from({ length: 220 }, (_, i) => `export function bigFunction${i}() { return ${i}; }`).join("\n");
	seedSession(sessionPath, workdir, bigText);

	const requests: string[] = [];
	let holdCompaction = true;
	let markCompaction: (() => void) | undefined;
	const compactionReached = new Promise<void>((resolve) => {
		markCompaction = resolve;
	});
	let releaseCompaction: (() => void) | undefined;
	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString()) as {
			messages?: Array<{ role?: string; content?: unknown }>;
		};
		const transcript = (body.messages ?? []).map((message) => `${message.role}:${textOf(message.content)}`).join("\n");
		requests.push(transcript);
		if (holdCompaction && requests.length > 1) {
			markCompaction?.();
			await new Promise<void>((resolve) => {
				releaseCompaction = resolve;
			});
			holdCompaction = false;
			response.writeHead(200, { "Content-Type": "text/event-stream" });
			response.end(
				`data: ${JSON.stringify({
					id: "ctx-reset-probe",
					object: "chat.completion.chunk",
					model: "probe",
					choices: [{ index: 0, delta: { role: "assistant", content: "COMPACTED-SEED: concise knowledge" }, finish_reason: null }],
				})}\n\n` +
					`data: ${JSON.stringify({
						id: "ctx-reset-probe",
						object: "chat.completion.chunk",
						model: "probe",
						choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					})}\n\n` +
					"data: [DONE]\n\n",
			);
			return;
		}
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(
			`data: ${JSON.stringify({
				id: "ctx-reset-probe",
				object: "chat.completion.chunk",
				model: "probe",
				choices: [{ index: 0, delta: { role: "assistant", content: `turn reply #${requests.length}` }, finish_reason: null }],
			})}\n\n` +
				`data: ${JSON.stringify({
					id: "ctx-reset-probe",
					object: "chat.completion.chunk",
					model: "probe",
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				})}\n\n` +
				"data: [DONE]\n\n",
		);
	});

	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: join(dir, "sessions") });
	try {
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("stub server must listen on TCP");
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					stub: {
						baseUrl: `http://127.0.0.1:${address.port}/v1`,
						api: "openai-completions",
						apiKey: "test",
						models: [{ id: "probe", reasoning: false, contextWindow: 200_000, maxTokens: 8_000 }],
					},
				},
			}),
		);
		process.env.PI_CODING_AGENT_DIR = agentDir;
		pool.bindSession("w1", sessionPath);
		pool.bindRole("w1", "worker", undefined, { codename: "Wren", model: "stub/probe", thinkingLevel: "low" });
		await pool.setMemberDir("w1", workdir);

		const warm = await pool.runTask("w1", "warm the live session", 30_000);
		expect(warm.status, `warm-up must finish: ${JSON.stringify(warm)}`).toBe("done");
		expect(requests.length).toBe(1);

		const resetting = pool.resetMemberContext("w1", "distilled", { inlineTokenLimit: 1_000, reason: "reset:test" });
		await compactionReached;
		const compactionIndex = requests.length - 1;
		expect(requests[compactionIndex]).toContain("bigFunction0");

		// A follow-up prompt and a receipt arriving mid-compaction must park instead of touching the reset leaf.
		const insertPromise = pool.insert("w1", "[from boss]\nPARKED-FOLLOWUP: continue on the clean branch");
		const sayPromise = pool.say("w1", "PARKED-SAY: notification during reset");
		await sleep(200);
		expect(requests.length, "no model turn may start while the distilled reset is compacting").toBe(compactionIndex + 1);
		holdCompaction = false;
		releaseCompaction?.();
		const [resetResult] = await Promise.all([resetting, insertPromise, sayPromise]);
		expect(resetResult.ok, `distilled reset must succeed: ${JSON.stringify(resetResult)}`).toBe(true);

		await until(
			() => requests.some((transcript) => transcript.includes("PARKED-FOLLOWUP")),
			10_000,
			"parked follow-up replay after reset",
		);
		const replayIndex = requests.findIndex((transcript) => transcript.includes("PARKED-FOLLOWUP"));
		expect(replayIndex).toBeGreaterThan(compactionIndex);
		const replay = requests[replayIndex]!;
		expect(replay).toContain("COMPACTED-SEED: concise knowledge");
		expect(replay).toContain("PARKED-SAY: notification during reset");
		expect(replay).not.toContain("OLD-TASK-CONCLUSION");
		expect(replay).not.toContain("bigFunction0");
	} finally {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		holdCompaction = false;
		releaseCompaction?.();
		await pool.abort("w1").catch(() => undefined);
		await pool.shutdownAndWait().catch(() => undefined);
		server.close();
	}
}, 60_000);

interface CompactionStub {
	requests: string[];
	compactionReached: Promise<void>;
	releaseCompaction: () => void;
	baseUrl: string;
	close: () => Promise<void>;
}

/** Stub model endpoint that holds the second request (the role-switch seed compaction) until released. */
async function startCompactionStub(): Promise<CompactionStub> {
	const requests: string[] = [];
	let holdCompaction = true;
	let markCompaction: (() => void) | undefined;
	const compactionReached = new Promise<void>((resolve) => {
		markCompaction = resolve;
	});
	let releaseCompaction: (() => void) | undefined;
	const server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const body = JSON.parse(Buffer.concat(chunks).toString()) as {
			messages?: Array<{ role?: string; content?: unknown }>;
		};
		const transcript = (body.messages ?? []).map((message) => `${message.role}:${textOf(message.content)}`).join("\n");
		requests.push(transcript);
		if (holdCompaction && requests.length > 1) {
			markCompaction?.();
			await new Promise<void>((resolve) => {
				releaseCompaction = resolve;
			});
			holdCompaction = false;
			response.writeHead(200, { "Content-Type": "text/event-stream" });
			response.end(
				`data: ${JSON.stringify({
					id: "ctx-reset-probe",
					object: "chat.completion.chunk",
					model: "probe",
					choices: [{ index: 0, delta: { role: "assistant", content: "COMPACTED-SEED: concise knowledge" }, finish_reason: null }],
				})}\n\n` +
					`data: ${JSON.stringify({
						id: "ctx-reset-probe",
						object: "chat.completion.chunk",
						model: "probe",
						choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					})}\n\n` +
					"data: [DONE]\n\n",
			);
			return;
		}
		response.writeHead(200, { "Content-Type": "text/event-stream" });
		response.end(
			`data: ${JSON.stringify({
				id: "ctx-reset-probe",
				object: "chat.completion.chunk",
				model: "probe",
				choices: [{ index: 0, delta: { role: "assistant", content: `turn reply #${requests.length}` }, finish_reason: null }],
			})}\n\n` +
				`data: ${JSON.stringify({
					id: "ctx-reset-probe",
					object: "chat.completion.chunk",
					model: "probe",
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				})}\n\n` +
				"data: [DONE]\n\n",
		);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("stub server must listen on TCP");
	return {
		requests,
		compactionReached,
		releaseCompaction: () => {
			holdCompaction = false;
			releaseCompaction?.();
		},
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		close: async () => {
			holdCompaction = false;
			releaseCompaction?.();
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

it("a handover arriving during distilled compaction lands after the parked steer replay without an already-processing failure", async () => {
	const dir = mkdtempSync(join(tmpdir(), "steward-ctx-reset-handover-"));
	trackTempDir(dir);
	const agentDir = join(dir, "agent");
	const workdir = join(dir, "wt");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(workdir, { recursive: true });
	const sessionPath = join(dir, "sessions", "w1.jsonl");
	const bigText = Array.from({ length: 220 }, (_, i) => `export function bigFunction${i}() { return ${i}; }`).join("\n");
	seedSession(sessionPath, workdir, bigText);

	const stub = await startCompactionStub();
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const pool = new RackPool({ cwd: dir, rackSize: 1, sessionsDir: join(dir, "sessions") });
	try {
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					stub: {
						baseUrl: stub.baseUrl,
						api: "openai-completions",
						apiKey: "test",
						models: [{ id: "probe", reasoning: false, contextWindow: 200_000, maxTokens: 8_000 }],
					},
				},
			}),
		);
		process.env.PI_CODING_AGENT_DIR = agentDir;
		pool.bindSession("w1", sessionPath);
		pool.bindRole("w1", "worker", undefined, { codename: "Wren", model: "stub/probe", thinkingLevel: "low" });
		await pool.setMemberDir("w1", workdir);

		const warm = await pool.runTask("w1", "warm the live session", 30_000);
		expect(warm.status, `warm-up must finish: ${JSON.stringify(warm)}`).toBe("done");

		const resetting = pool.resetMemberContext("w1", "distilled", { inlineTokenLimit: 1_000, reason: "reset:test" });
		await stub.compactionReached;
		const compactionIndex = stub.requests.length - 1;
		expect(stub.requests[compactionIndex]).toContain("bigFunction0");

		// Mid-compaction: a steer (prompt without promptId) parks in `pendingSteers`, and a handover waits on `distillDone`.
		const steerPromise = pool.insert("w1", "[from boss]\nPARKED-STEER: continue on the clean branch");
		const handoverPromise = pool.insert("w1", "HANDOVER-BODY: take over the clean branch", "handover-1");
		await sleep(200);
		expect(stub.requests.length, "no model turn may start while the distilled reset is compacting").toBe(compactionIndex + 1);
		stub.releaseCompaction();

		// Reset release rendezvous: while one steer is parked in `pendingSteers`, a handover waiting on `distillDone` must not
		// run ahead of the parked steer replay (reordering them can prompt a session the steer is about to start).
		const [resetResult] = await Promise.all([resetting, steerPromise, handoverPromise]);
		expect(resetResult.ok, `distilled reset must succeed: ${JSON.stringify(resetResult)}`).toBe(true);

		await until(
			() => readFileSync(sessionPath, "utf8").includes("[steward-handover handover-1]"),
			10_000,
			"handover written into the clean root branch",
		);
		await until(
			() => stub.requests.some((transcript) => transcript.includes("HANDOVER-BODY")),
			10_000,
			"handover turn reaching the model",
		);
		const steerIndex = stub.requests.findIndex((transcript) => transcript.includes("PARKED-STEER"));
		expect(steerIndex, "the parked steer must replay on the clean root branch").toBeGreaterThan(compactionIndex);
		expect(stub.requests[steerIndex]).toContain("COMPACTED-SEED: concise knowledge");
		const handoverIndex = stub.requests.findIndex((transcript) => transcript.includes("HANDOVER-BODY"));
		expect(handoverIndex, "the handover must land as its own turn after the parked steer replay").toBeGreaterThan(steerIndex);
		expect(stub.requests[handoverIndex]).toContain("COMPACTED-SEED: concise knowledge");
	} finally {
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		await pool.abort("w1").catch(() => undefined);
		await pool.shutdownAndWait().catch(() => undefined);
		await stub.close();
	}
}, 60_000);
